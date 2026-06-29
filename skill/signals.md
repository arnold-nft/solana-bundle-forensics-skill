# Forensic Signal Catalog & Exclusion Set

> Note: the code below illustrates the method. The authoritative, tested implementation is scripts/inspect_mint.ts (with shared constants in scripts/constants.ts).

> Read this in Tier 2 of the [playbook](./investigation_playbook.md), once you
> have resolved entities. Each signal is an **independent** line of evidence; the
> weighted combination happens in [scoring.md](./scoring.md). This file also
> hosts the **benign-actor exclusion set**, run it *before* any signal so you
> never flag normal protocol plumbing.

Each signal returns a normalized score in `[0, 1]` plus the raw evidence used to
justify it. Higher = more bundled/coordinated.

---

## 0. The exclusion set (`constants`), run this FIRST

These program IDs and owners are **benign by construction**. A buyer/holder that
is one of them (or is funded by one) is excluded from clustering and
concentration. This is the single most important guard against false positives.

```ts
// constants.ts , imported by fund_flow_graph.md and the orchestrator

// --- DEX / AMM / CLMM program ids (liquidity vaults live under these) -------
export const EXCLUDED_PROGRAMS = new Set<string>([
  // Raydium
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM (graduations)
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM (concentrated)
  // Meteora
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",  // Meteora DLMM
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora Dynamic AMM pools
  // Phoenix (market-maker order book)
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY",  // Phoenix v1
  // Pump.fun + PumpSwap (launchpad + its native AMM / migration target)
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",  // Pump.fun bonding curve
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",  // PumpSwap AMM
  // Aggregators / routers (swaps route THROUGH these; not holders)
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",  // Jupiter Aggregator v6
]);

// --- Known CEX hot wallets (extend as needed; treated as funding origins) ---
export const CEX_HOT_WALLETS = new Set<string>([
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", // Binance
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", // Binance 2
  "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS", // Coinbase
  "2AQdpHJ2JpcEgPiATUXjQxA8QmafFegfQwSLWSprPicm", // Coinbase 2
]);

// Owners we always treat as benign (programs + their PDAs + known vaults).
export const EXCLUDED_PROGRAMS = new Set<string>([...EXCLUDED_PROGRAMS]);

export function isExcludedBenign(
  addr: string | null,
  sourceType: string,
): boolean {
  if (sourceType === "Known_Protocol") return true;
  if (!addr) return false;
  return EXCLUDED_PROGRAMS.has(addr) || EXCLUDED_PROGRAMS.has(addr);
}
```

> Funding from a **CEX hot wallet** is NOT auto-benign for the buyer (retail buys
> from exchanges too), but a *shared* CEX funder across many wallets is weak
> evidence, exchanges fund millions of addresses. Weight it low (see scoring).
> A migration **vault/router** holding supply *is* benign and fully excluded.

---

## Signal 1: Jito bundle atomicity (strongest direct tell)

A "bundled launch" is literally a Jito bundle: multiple buys landing **atomically
in one slot** with a **tip to a Jito tip account**. This is near-definitive.

**Inputs:** genesis-window txs, `getJitoTip(tx)` from [rpc_client.md](./rpc_client.md).

**Formula:**
```
tipCount        = # genesis buys with a Jito tip
atomicRun       = max # of buys in the creation slot with consecutive txIndex
jitoScore = clamp01( 0.6 * (tipCount  >= 1 ? 1 : 0)
                   + 0.4 * min(atomicRun / 5, 1) )   // Jito bundles ≤ 5 txs
```

```ts
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { getJitoTip } from "./rpc_client";

export function jitoAtomicitySignal(txs: ParsedTransactionWithMeta[], creationSlot: number) {
  const tips = txs.map(getJitoTip).filter((t) => t.hasJitoTip);
  // consecutive-txIndex run within the creation slot
  let atomicRun = 0, run = 0, lastIdx = -2;
  txs.forEach((_, i) => {
    if (i === lastIdx + 1) run++; else run = 1;
    atomicRun = Math.max(atomicRun, run);
    lastIdx = i;
  });
  const score = Math.min(1, 0.6 * (tips.length >= 1 ? 1 : 0) + 0.4 * Math.min(atomicRun / 5, 1));
  return {
    score,
    tipCount: tips.length,
    atomicRun,
    tipAccounts: tips.map((t) => t.tipAccount),
    evidence: tips.length
      ? `${tips.length} genesis buy(s) tipped Jito (${tips[0].tipAccount}); atomic run of ${atomicRun} in slot ${creationSlot}.`
      : `No Jito tip; atomic run ${atomicRun}.`,
  };
}
```

**False-positive caveat:** a *single* Jito tip can be an honest user buying via a
MEV-protected RPC. Require a tip **plus** an atomic run **or** corroborating
shared funding before treating it as decisive.

---

## Signal 2: Software fingerprint (same bot, many wallets)

The same bundler software emits byte-similar transactions: identical compute-unit
limit, identical priority fee, identical instruction layout. Wallets sharing a
`ComputeFingerprint.fingerprintHash` are almost certainly one operator.

**Inputs:** `getComputeBudget(tx)` per genesis buy.

**Formula:**
```
groups          = buys grouped by fingerprintHash
maxGroup        = size of the largest identical-fingerprint group
fingerprintScore = clamp01( (maxGroup - 1) / max(buyerCount - 1, 1) )
```

```ts
import { getComputeBudget } from "./rpc_client";

export function softwareFingerprintSignal(txs: ParsedTransactionWithMeta[]) {
  const fps = txs.map(getComputeBudget);
  const groups = new Map<string, string[]>();
  for (const f of fps) {
    if (!groups.has(f.fingerprintHash)) groups.set(f.fingerprintHash, []);
    groups.get(f.fingerprintHash)!.push(f.signature);
  }
  let maxHash = "", maxGroup = 0;
  for (const [h, sigs] of groups) if (sigs.length > maxGroup) (maxGroup = sigs.length), (maxHash = h);
  const buyerCount = Math.max(fps.length, 1);
  const score = Math.min(1, (maxGroup - 1) / Math.max(buyerCount - 1, 1));
  const sample = fps.find((f) => f.fingerprintHash === maxHash);
  return {
    score,
    matches: maxGroup,
    fingerprintHash: maxHash,
    evidence:
      maxGroup > 1
        ? `${maxGroup} buys share tx fingerprint ${maxHash} (CU limit ${sample?.computeUnitLimit}, priority ${sample?.computeUnitPriceMicroLamports} microlamports), same software.`
        : `No shared transaction fingerprint.`,
  };
}
```

**False-positive caveat:** popular trading bots (BullX/Axiom, Trojan, etc.) are
used by *independent* retail snipers and can share defaults. A shared fingerprint
is strong only **with** shared funding or entity clustering, alone it proves
"same tool", not "same owner".

---

## Signal 3: Wallet freshness / ontogeny

Manufactured sniper wallets are minted minutes before launch and have almost no
history. Score the share of *insider* supply held by freshly-minted wallets.

**Inputs:** `getWalletAge(wallet, launchBlockTime)` per top buyer.

**Formula:**
```
freshSupply  = Σ tokens held by wallets with isFreshlyMinted == true
freshScore   = freshSupply / insiderSupply      // 0..1
```

```ts
import type { EarlyBuyer, WalletAge } from "./rpc_client";

export function freshnessSignal(buyers: EarlyBuyer[], ages: Map<string, WalletAge>) {
  let fresh = 0, total = 0;
  let freshCount = 0;
  for (const b of buyers) {
    total += b.tokensReceived;
    if (ages.get(b.wallet)?.isFreshlyMinted) {
      fresh += b.tokensReceived;
      freshCount++;
    }
  }
  const score = total > 0 ? fresh / total : 0;
  return {
    score,
    freshWalletCount: freshCount,
    evidence:
      freshCount > 0
        ? `${freshCount}/${buyers.length} top buyers freshly minted (<1h before launch, <25 lifetime sigs), holding ${(score * 100).toFixed(1)}% of early supply.`
        : `No freshly-minted wallets among top buyers.`,
  };
}
```

**False-positive caveat:** legitimate new users exist. Freshness matters in
*aggregate* (many fresh wallets, coordinated), a single new wallet is noise.

---

## Signal 4: Temporal microstructure

Coordinated buys cluster abnormally tightly in time. Model the inter-buy timing
and compare its dispersion to an organic baseline. Low variance / low entropy =
machine coordination.

**Inputs:** `blockTime` (and `slot`/`txIndex` for sub-second resolution) of each
genesis buy.

**Formula (coefficient of variation of inter-arrival gaps):**
```
gaps   = consecutive differences of buy timestamps (slot-index when same blockTime)
cv     = stdev(gaps) / mean(gaps)
temporalScore = clamp01( 1 - cv )      // cv->0 (perfectly regular/atomic) => score->1
```

```ts
import type { EarlyBuyer } from "./rpc_client";

export function temporalSignal(buyers: EarlyBuyer[]) {
  if (buyers.length < 3) return { score: 0, cv: null, evidence: "Too few buys for temporal analysis." };
  // Use blockTime; tie-break with txIndex for same-slot ordering granularity.
  const ts = [...buyers]
    .sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0) || a.txIndex - b.txIndex)
    .map((b, i) => (b.blockTime ?? 0) + b.txIndex * 1e-3 + i * 1e-6);
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  const variance = gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
  const score = Math.max(0, Math.min(1, 1 - cv));
  return {
    score,
    cv,
    evidence: `Inter-buy gap CV=${cv.toFixed(3)} (low => machine-regular). ${
      score > 0.6 ? "Abnormally synchronized." : "Within organic range."
    }`,
  };
}
```

**False-positive caveat:** very low-liquidity launches can look bursty without
coordination. Temporal evidence supports, never decides, on its own.

---

## Signal summary object (handed to scoring)

```ts
export interface SignalBundle {
  jito: ReturnType<typeof jitoAtomicitySignal>;
  fingerprint: ReturnType<typeof softwareFingerprintSignal>;
  freshness: ReturnType<typeof freshnessSignal>;
  temporal: ReturnType<typeof temporalSignal>;
}
```

| Signal | Strength alone | Decisive only with... |
| --- | --- | --- |
| Jito atomicity | High | atomic run **or** shared funder |
| Software fingerprint | Medium | shared funder / entity cluster |
| Wallet freshness | Medium | aggregate count + concentration |
| Temporal microstructure | Low | any of the above |
| **Shared funding (graph)** | **High** | stands largely on its own |

Combine these with the entity-resolution result in
[scoring.md](./scoring.md).
