# Weighted Evidence Aggregation & Verdict

> Note: the code below illustrates the method. The authoritative, tested implementation is scripts/inspect_mint.ts (with shared constants in scripts/constants.ts).

> The final step. Combine the entity-resolution result
> ([fund_flow_graph.md](./fund_flow_graph.md)) and the signal bundle
> ([signals.md](./signals.md)) into one calibrated `ForensicVerdict`: a 0 to 100
> risk score, a CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED band, a confidence, and an
> auditable `reasoning[]` chain. **Never** emit a verdict without the reasoning.

## Philosophy

No single signal is a verdict. We aggregate **weighted, independent evidence**.
The two pillars that carry the most weight are the ones robust to gaming:
**shared funding (entity resolution)** and **Jito atomicity**. Behavioral and
temporal signals corroborate; they do not convict alone.

---

## Step 1: Concentration math (entity-resolved)

Compute concentration over **resolved entity clusters** (suspect, non-benign),
not raw wallets. Use both Gini (inequality shape) and HHI (dominance).

```ts
import type { EntityCluster } from "./rpc_client";

/** Gini coefficient of supply across suspect entity clusters. 0=equal,1=monopoly. */
export function gini(values: number[]): number | null {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return null;
  const sum = v.reduce((s, x) => s + x, 0);
  if (sum === 0) return 0;
  let cum = 0;
  for (let i = 0; i < n; i++) cum += (2 * (i + 1) - n - 1) * v[i];
  return cum / (n * sum);
}

/** Herfindahl-Hirschman Index over supply shares (0..1). >0.25 = concentrated. */
export function hhi(supplyPcts: number[]): number | null {
  const shares = supplyPcts.map((p) => p / 100);
  if (shares.length === 0) return null;
  return shares.reduce((s, x) => s + x * x, 0);
}

export function concentration(suspect: EntityCluster[]) {
  const supplies = suspect.map((c) => c.combinedTokens);
  const pcts = suspect.map((c) => c.supplyPct);
  const insiderSupplyPct = pcts.reduce((s, p) => s + p, 0);
  return {
    insiderSupplyPct,
    largestEntitySupplyPct: Math.max(0, ...pcts),
    giniCoefficient: gini(supplies),
    hhi: hhi(pcts),
  };
}
```

---

## Step 2: Weighted risk score

Each component contributes points to a 0 to 100 score. Weights are **tunable
constants**, keep them in one place so they can be re-calibrated against the
`examples/mints.json` ground-truth set.

```ts
import type { SignalBundle } from "./signals";

// ---- TUNABLE WEIGHTS (sum of maxima = 100) -------------------------------
export const WEIGHTS = {
  sharedFunding: 30,   // ≥3 top buyers share an ultimate source  (robust pillar)
  jitoBundle:    25,   // atomic same-slot buys + Jito tip          (robust pillar)
  concentration: 20,   // entity-resolved insider supply %
  fingerprint:   12,   // identical bundler software across wallets
  freshness:      8,   // freshly-minted sniper wallets
  temporal:       5,   // synchronized inter-buy timing
} as const;

export interface ScoreInputs {
  sharedFunderEntities: number;      // # suspect clusters with shared funder & >1 wallet
  maxFanOut: number;                 // largest 1->N funding fan-out
  insiderSupplyPct: number;          // from concentration()
  hhi: number | null;
  signals: SignalBundle;
}

export function riskScore(inp: ScoreInputs): number {
  let s = 0;

  // Pillar 1, shared funding (saturating at a strong fan-out)
  if (inp.sharedFunderEntities >= 1 || inp.maxFanOut >= 3) {
    const fanFactor = Math.min(1, inp.maxFanOut / 5);
    s += WEIGHTS.sharedFunding * Math.max(inp.sharedFunderEntities >= 1 ? 0.7 : 0, fanFactor);
  }

  // Pillar 2, Jito atomicity
  s += WEIGHTS.jitoBundle * inp.signals.jito.score;

  // Concentration, scale insider supply %, emphasise via HHI
  const concScore = Math.min(1, inp.insiderSupplyPct / 40) * (inp.hhi && inp.hhi > 0.2 ? 1 : 0.7);
  s += WEIGHTS.concentration * concScore;

  // Corroborating signals
  s += WEIGHTS.fingerprint * inp.signals.fingerprint.score;
  s += WEIGHTS.freshness   * inp.signals.freshness.score;
  s += WEIGHTS.temporal    * inp.signals.temporal.score;

  return Math.round(Math.max(0, Math.min(100, s)));
}
```

---

## Step 3: Verdict bands + confidence

```ts
import type { Verdict } from "./rpc_client";

export const BANDS = { warning: 35, malicious: 65 } as const;

export function toVerdict(score: number): Verdict {
  if (score >= BANDS.malicious) return "MALICIOUS_BUNDLED";
  if (score >= BANDS.warning) return "SUSPICIOUS_LAUNCH";
  return "CLEAN_LAUNCH";
}

/**
 * Confidence reflects DATA COMPLETENESS and signal AGREEMENT, not the score.
 * Partial data (RPC fallback) and contradictory signals lower it.
 */
export function confidence(opts: {
  partial: boolean;
  signalsAgreeing: number; // how many of the 4 signals fired same direction
  buyerCount: number;
}): number {
  let c = 0.9;
  if (opts.partial) c -= 0.3;
  if (opts.buyerCount < 5) c -= 0.2;
  c += (opts.signalsAgreeing - 2) * 0.05; // bonus/penalty around neutral
  return Math.max(0.1, Math.min(0.99, c));
}
```

**Band meanings:**

| Band | Score | Meaning |
| --- | --- | --- |
| `CLEAN_LAUNCH` | 0 to 34 | No robust coordination evidence after entity resolution. |
| `SUSPICIOUS_LAUNCH` | 35 to 64 | Some coordination signals, but mixed/inconclusive, investigate before trusting. |
| `MALICIOUS_BUNDLED` | 65 to 100 | Robust, corroborated evidence of an engineered bundled launch. |

---

## Step 4: Build the reasoning chain & final object

The `reasoning[]` array is the product. Each line is a cited fact pulled from the
signals/clusters. Order: strongest evidence first.

```ts
import type { ForensicVerdict, EntityCluster } from "./rpc_client";

export function buildVerdict(ctx: {
  mint: string;
  tokenName: string | null;
  tokenSymbol: string | null;
  creationSignature: string | null;
  creationSlot: number | null;
  buyerCount: number;
  suspect: EntityCluster[];
  benignExcluded: EntityCluster[];
  conc: ReturnType<typeof concentration>;
  signals: SignalBundle;
  score: number;
  partial: boolean;
  errors: string[];
  generatedAtSlot: number | null;
}): ForensicVerdict {
  const reasoning: string[] = [];

  // strongest first
  const sharedFunder = ctx.suspect.find((c) => c.wallets.length > 1 && c.sharedFunder);
  if (sharedFunder)
    reasoning.push(
      `Shared funding: entity ${sharedFunder.sharedFunder} controls ${sharedFunder.wallets.length} early wallets holding ${sharedFunder.supplyPct.toFixed(1)}% of supply.`,
    );
  if (ctx.signals.jito.score > 0) reasoning.push(ctx.signals.jito.evidence);
  if (ctx.conc.insiderSupplyPct > 0)
    reasoning.push(
      `Entity-resolved insider supply ${ctx.conc.insiderSupplyPct.toFixed(1)}% across ${ctx.suspect.length} entit${ctx.suspect.length === 1 ? "y" : "ies"} (HHI ${ctx.conc.hhi?.toFixed(3) ?? "n/a"}, Gini ${ctx.conc.giniCoefficient?.toFixed(3) ?? "n/a"}).`,
    );
  if (ctx.signals.fingerprint.score > 0) reasoning.push(ctx.signals.fingerprint.evidence);
  if (ctx.signals.freshness.score > 0) reasoning.push(ctx.signals.freshness.evidence);
  if (ctx.signals.temporal.score > 0.6) reasoning.push(ctx.signals.temporal.evidence);
  for (const b of ctx.benignExcluded)
    reasoning.push(`Excluded benign holder ${b.entityId} (${b.sourceType}), ${b.supplyPct.toFixed(1)}% not counted.`);
  if (ctx.partial) reasoning.push("⚠ Partial data: getBlock unavailable; used per-signature fallback. Confidence reduced.");
  if (reasoning.length === 0) reasoning.push("No coordination signals after entity resolution; distribution consistent with organic launch.");

  const verdict = toVerdict(ctx.score);
  const agreeing = [ctx.signals.jito, ctx.signals.fingerprint, ctx.signals.freshness, ctx.signals.temporal]
    .filter((s) => s.score > 0.4).length;

  return {
    mint: ctx.mint,
    tokenName: ctx.tokenName,
    tokenSymbol: ctx.tokenSymbol,
    verdict,
    riskScore: ctx.score,
    confidence: confidence({ partial: ctx.partial, signalsAgreeing: agreeing, buyerCount: ctx.buyerCount }),
    creationSignature: ctx.creationSignature,
    creationSlot: ctx.creationSlot,
    earlyBuyerCount: ctx.buyerCount,
    coordinatedEntities: ctx.suspect.filter((c) => c.wallets.length > 1 || c.sharedFunder).length,
    insiderSupplyPct: Number(ctx.conc.insiderSupplyPct.toFixed(2)),
    giniCoefficient: ctx.conc.giniCoefficient,
    hhi: ctx.conc.hhi,
    jitoBundleDetected: ctx.signals.jito.tipCount > 0 && ctx.signals.jito.atomicRun >= 2,
    sharedFunderDetected: Boolean(sharedFunder),
    softwareFingerprintMatches: ctx.signals.fingerprint.matches,
    reasoning,
    partial: ctx.partial,
    errors: ctx.errors,
    generatedAtSlot: ctx.generatedAtSlot,
  };
}
```

---

## Worked example (what good output looks like)

```
score = 30 (shared funding, fanOut 4)
      + 25 (jito 1.0)
      + 14 (concentration: 44% insider, HHI 0.31)
      + 9  (fingerprint 0.75)
      + 6  (freshness 0.78)
      + 3  (temporal 0.62)
      = 87  -> MALICIOUS_BUNDLED, confidence 0.9
```

Reasoning chain emitted:
1. Shared funding: entity `7xKQ...9fA2` controls 11 early wallets holding 44.0% of supply.
2. 5 genesis buys tipped Jito (`96gY...rZU5`); atomic run of 5 in slot 301442119.
3. Entity-resolved insider supply 44.0% across 2 entities (HHI 0.310, Gini 0.690).
4. 9 buys share tx fingerprint `a1b2...` (CU limit 250000, priority 1000000 microlamports), same software.
5. 11/14 top buyers freshly minted (<1h before launch), holding 78.0% of early supply.

## Calibration guidance

- Re-run the full pipeline over `scripts/examples/mints.json` after any weight
  change. Known-bundled mints must land ≥65; known-organic must land <35.
- If an organic token scores ≥35, check the exclusion set first (a missed vault
  is the usual culprit), then soften `concentration`/`freshness` weights.
- Keep the two robust pillars (`sharedFunding`, `jitoBundle`) dominant; if
  corroborating signals start driving verdicts alone, you will get false
  positives.

Render the result with [error_responses.md](./error_responses.md).
