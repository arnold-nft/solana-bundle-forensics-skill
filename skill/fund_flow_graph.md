# Entity Resolution

> Note: the code below illustrates the method. The authoritative, tested implementation is scripts/inspect_mint.ts (with shared constants in scripts/constants.ts).

> The centerpiece of the skill. This is what defeats wallet-splitting: instead of
> counting wallets, we trace their **money** and collapse them into the handful of
> real operators who control them. Read this when Tier 1 of the
> [playbook](./investigation_playbook.md) escalates.

## Why this beats counting

A bundler who learns the rule "flag ≥5 wallets buying ≥30%" simply uses 50
wallets at 1% each. But all 50 wallets had to be **funded**, and that funding
leaves a graph. Trace inbound SOL, and 50 leaves collapse to one root. The
*entity* count (1) and *entity* supply % (50%) are the numbers that matter, and
they are robust to splitting.

This is the on-chain analogue of Bitcoin's common-input-ownership heuristic:
**addresses funded by a common source, in a coordinated window, are presumed to
be one operator**, unless that source is a benign protocol (handled by the
exclusion set in [signals.md](./signals.md)).

## Inputs / outputs

- **Input:** the top-N `EarlyBuyer[]` (default 10), each buyer's `FunderTrace`
  and `WalletAge` (from `getFunder` / `getWalletAge` in
  [rpc_client.md](./rpc_client.md)), circulating supply.
- **Output:** `EntityCluster[]`, wallets grouped by controlling entity, each
  with combined tokens, supply %, provenance, and a `isExcludedBenign` flag.

---

## Step 1: Multi-hop funder tracing

`getFunder` gives the *immediate* funder. Bundlers often insert one or two
intermediary "peel" wallets between the master wallet and the snipers to break
naive 1-hop analysis. Follow the chain back up to `maxHops`.

```ts
import { getFunder, type FunderTrace } from "./rpc_client";

export async function traceToSource(
  wallet: string,
  { maxHops = 4 }: { maxHops?: number } = {},
): Promise<FunderTrace> {
  let current = wallet;
  let hop = 0;
  let last: FunderTrace | null = null;
  const seen = new Set<string>([wallet]);

  while (hop < maxHops) {
    const trace = await getFunder(current);
    if (!trace.funder) break;
    last = trace;
    hop++;

    // Stop at a benign protocol or a CEX, that IS the ultimate source.
    if (trace.sourceType === "Known_Protocol" || trace.sourceType === "CEX_Hot_Wallet") {
      return { ...trace, wallet, hopCount: hop, ultimateSource: trace.funder };
    }
    if (seen.has(trace.funder)) break; // cycle guard
    seen.add(trace.funder);
    current = trace.funder;
  }

  return last
    ? { ...last, wallet, hopCount: hop, ultimateSource: current }
    : {
        wallet, funder: null, hopCount: 0, ultimateSource: null,
        fundedAtSlot: null, fundedAtBlockTime: null, amountLamports: null,
        sourceType: "Unknown",
      };
}
```

### Funding-structure detectors

While tracing, classify the topology, these are strong bundle tells:

- **Fan-out funding:** one source funds **many** sniper wallets in a tight window
  (1 -> N). The single strongest funding signal.
- **Peel chain:** source -> A -> B -> sniper, small amounts hopping linearly to
  obscure the origin. `hopCount > 1` with near-equal amounts.
- **Star + reconvergence:** wallets funded separately but later sweep proceeds
  back to one collector (visible post-launch).

```ts
export interface FundingTopology {
  fanOut: { source: string; fundedWallets: string[] }[]; // 1 -> N detections
  peelChains: string[][];                                 // ordered hop paths
  maxFanOut: number;
}

export function detectTopology(traces: FunderTrace[]): FundingTopology {
  const bySource = new Map<string, string[]>();
  for (const t of traces) {
    const key = t.ultimateSource ?? t.funder;
    if (!key) continue;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key)!.push(t.wallet);
  }
  const fanOut = [...bySource.entries()]
    .filter(([, w]) => w.length >= 2)
    .map(([source, fundedWallets]) => ({ source, fundedWallets }));
  const peelChains = traces.filter((t) => t.hopCount > 1).map((t) => [t.ultimateSource ?? "", t.wallet]);
  const maxFanOut = fanOut.reduce((m, f) => Math.max(m, f.fundedWallets.length), 0);
  return { fanOut, peelChains, maxFanOut };
}
```

---

## Step 2: Cluster wallets into entities

Union-find (disjoint set) over the funding graph. Two wallets join the same
entity if they share an `ultimateSource` (or one funded the other). The result
is the set of controlling entities.

```ts
class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    // path compression
    let cur = x;
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a: string, b: string) {
    this.parent.set(this.find(a), this.find(b));
  }
}

import type { EarlyBuyer, EntityCluster, FunderTrace, WalletAge } from "./rpc_client";
import { EXCLUDED_PROGRAMS, CEX_HOT_WALLETS, isExcludedBenign } from "./constants";

export function clusterByFunder(
  buyers: EarlyBuyer[],
  traces: FunderTrace[],
  ages: Map<string, WalletAge>,
  circulatingSupply: number | null,
): EntityCluster[] {
  const uf = new UnionFind();
  const traceByWallet = new Map(traces.map((t) => [t.wallet, t]));

  // 1) seed every buyer as its own node
  for (const b of buyers) uf.find(b.wallet);

  // 2) union wallets that share an ultimate source
  const bySource = new Map<string, string[]>();
  for (const t of traces) {
    const src = t.ultimateSource ?? t.funder;
    if (!src) continue;
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src)!.push(t.wallet);
  }
  for (const [, wallets] of bySource) {
    for (let i = 1; i < wallets.length; i++) uf.union(wallets[0], wallets[i]);
  }

  // 3) collapse into clusters
  const groups = new Map<string, EarlyBuyer[]>();
  for (const b of buyers) {
    const root = uf.find(b.wallet);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(b);
  }

  const clusters: EntityCluster[] = [];
  for (const [root, members] of groups) {
    const wallets = members.map((m) => m.wallet);
    const combinedTokens = members.reduce((s, m) => s + m.tokensReceived, 0);
    const sharedFunder = traceByWallet.get(members[0].wallet)?.ultimateSource ?? null;
    const sourceType = traceByWallet.get(members[0].wallet)?.sourceType ?? "Unknown";
    const supplyPct =
      circulatingSupply && circulatingSupply > 0
        ? (combinedTokens / circulatingSupply) * 100
        : 0;
    clusters.push({
      entityId: sharedFunder ?? root,
      wallets,
      sharedFunder,
      sourceType: upgradeSourceType(sourceType, members, ages),
      combinedTokens,
      supplyPct,
      isExcludedBenign: isExcludedBenign(sharedFunder, sourceType),
    });
  }

  return clusters.sort((a, b) => b.supplyPct - a.supplyPct);
}

/** If a cluster's wallets are all freshly minted, label provenance Fresh_Wallet. */
function upgradeSourceType(
  base: EntityCluster["sourceType"],
  members: EarlyBuyer[],
  ages: Map<string, WalletAge>,
): EntityCluster["sourceType"] {
  if (base !== "Unknown") return base;
  const fresh = members.filter((m) => ages.get(m.wallet)?.isFreshlyMinted).length;
  return fresh >= Math.max(1, Math.ceil(members.length / 2)) ? "Fresh_Wallet" : base;
}
```

---

## Step 3: Apply the exclusion set BEFORE judging

A cluster whose shared funder/source is a **migration vault, AMM/CLMM program,
aggregator router, or CEX hot wallet** is *not* a sniper ring, it is normal
plumbing. Drop these before any concentration verdict. The actual address/program
sets live in [signals.md](./signals.md) (`EXCLUDED_PROGRAMS`, `EXCLUDED_PROGRAMS`,
`CEX_HOT_WALLETS`) and are imported here as `constants`.

```ts
export function splitBenign(clusters: EntityCluster[]) {
  const benign = clusters.filter((c) => c.isExcludedBenign);
  const suspect = clusters.filter((c) => !c.isExcludedBenign);
  return { benign, suspect };
}
```

> **Why this matters:** post-2025 pump.fun graduations land liquidity directly in
> Meteora DLMM / Raydium CPMM vaults. Those vaults legitimately hold a large
> supply slice. Skipping exclusion makes the skill scream "MALICIOUS" at every
> normal migration, the #1 way a forensics tool loses credibility.

---

## Step 4: Entity-level outputs handed to scoring

After exclusion you hand [scoring.md](./scoring.md):

```ts
export interface EntityResolutionResult {
  clusters: EntityCluster[];      // suspect (non-benign) only
  benignExcluded: EntityCluster[];
  topology: FundingTopology;
  coordinatedEntities: number;    // clusters with >1 wallet OR shared funder
  largestEntitySupplyPct: number;
  insiderSupplyPct: number;       // sum of suspect-cluster supply %
}
```

The headline transformation this module delivers:

```
RAW VIEW:      14 wallets bought 47% of supply  (looks like "distribution")
RESOLVED VIEW: 2 entities control 44% of supply via shared funder 7xKQ...9fA2
               (11 of 14 wallets freshly minted < 20 min before launch)
```

That second line is the verdict-grade evidence. Counting never produces it.

Next: compute the per-signal scores in [signals.md](./signals.md), then
aggregate in [scoring.md](./scoring.md).
