# The Adaptive Method

> This file is what makes the skill an *investigator*, not a script. It tells you
> **what to do next** based on what you have found so far, so you spend tokens and
> RPC calls only where the evidence warrants. Read it at the start of any
> non-trivial mint analysis.

## The investigator's mindset

Adopt a **null hypothesis**: *"This launch is organic until the evidence refutes
it."* Your job is to gather evidence that would *disprove* organic-ness. This
discipline prevents the classic failure mode, pattern-matching a whale or a
migration vault into a "rug" and crying wolf.

Three rules:

1. **Cheap before expensive.** A single Jito-tip scan can settle a case in one
   read. Do not build a full funding graph until triage says it is warranted.
2. **Entities, not wallets.** Any count of *wallets* is provisional. The number
   that matters is the count of *controlling entities* after resolution.
3. **Every claim cites evidence.** A line in `reasoning[]` without a signature,
   address, slot, or number behind it is not allowed.

---

## Tier 0: Triage (always run, cheap)

Goal: cheaply decide whether this needs a deep look at all.

```
1. getCreationTx(mint)                 -> creation signature + slot + blockTime
   └─ if null  -> ERROR "no creation tx" (see error_responses.md). STOP.
2. getGenesisWindow(creation)          -> txs in the launch slot (R1 fallback ok)
3. getEarlyBuyers(mint, window)        -> EarlyBuyer[]
4. Quick signals over the early buyers:
     • getJitoTip(tx)        for each genesis tx   -> any tip? how many?
     • same-slot atomic?     >= 3 buys in creation slot in tight txIndex order?
     • headline concentration: top buyer + top-5 raw supply %
```

**Tier 0 decision:**

| Observation | Action |
| --- | --- |
| 0 Jito tips, buys spread over many slots, top-5 raw < ~10% | Likely **CLEAN_LAUNCH**. Skip to scoring with low risk; note "no triage red flags". |
| Any Jito tip **or** ≥3 atomic same-slot buys **or** top-5 raw > ~25% | **Escalate to Tier 1.** Something coordinated may be here. |
| Could not build the genesis window (RPC) | Mark `partial`, lower confidence, still run what you can; say so. |

> Tier 0 alone is enough to clear obviously-organic tokens fast. Do not over-investigate a clean launch.

---

## Tier 1: Entity resolution (run if Tier 0 escalated)

Goal: collapse the early-buyer wallets into the real operators behind them.

```
For the top N early buyers (default 10, by tokensReceived):
  • getFunder(wallet)            -> immediate funder + provenance
  • getWalletAge(wallet, launchBlockTime) -> freshness
Then in fund_flow_graph.md:
  • multi-hop trace each funder back to an ultimate source
  • cluster wallets that share a funder / ultimate source
  • tag each cluster's sourceType (Fresh / CEX / Bridge / Known_Protocol)
  • run the EXCLUSION SET first, drop benign clusters before judging
  • recompute supply % PER ENTITY CLUSTER
```

**Tier 1 decision:**

| Observation | Meaning | Action |
| --- | --- | --- |
| ≥3 of the top buyers share one funder within a tight window | Shared-funding bundle | Escalate to Tier 2 to quantify; set `sharedFunderDetected`. |
| Wallets collapse into 1 to 2 entities holding a large % | Concentrated insider control | Escalate to Tier 2. |
| Buyers are independently funded, aged, varied | Organic | De-escalate; proceed to scoring with low risk. |
| Top cluster is a `Known_Protocol` (migration vault/router) | **Benign** | Exclude it; re-evaluate the remainder. Do **not** flag. |

---

## Tier 2: Deep forensics (run to confirm & quantify)

Goal: turn suspicion into a defensible, weighted verdict. Compute the full
signal set from [signals.md](./signals.md) over the resolved entities:

```
• Jito atomicity score     (how many buys landed in one atomic bundle + tip)
• Software fingerprint      (cluster the ComputeFingerprint hashes, identical
                             CU limit / priority fee / instruction shape == same bot)
• Freshness score           (share of insider supply held by freshly-minted wallets)
• Temporal microstructure   (variance / entropy of inter-buy timing vs organic baseline)
• Entity-resolved concentration: Gini + HHI + creator-cluster insider %
```

Then hand everything to [scoring.md](./scoring.md) for aggregation.

**When to stop:** stop escalating as soon as the verdict is unambiguous, e.g. a
confirmed Jito bundle + a single shared funder + 60% insider supply needs no
further digging. Conversely, if every signal is negative after Tier 1, stop and
return CLEAN_LAUNCH. Do not grind RPC for marginal certainty.

---

## End-to-end pseudo-flow (what the orchestrator encodes)

```ts
const creation = await getCreationTx(mint);
if (!creation) return errorVerdict(mint, "NO_CREATION_TX");

const window  = await getGenesisWindow(creation);          // R1 fallback inside
const buyers  = await getEarlyBuyers(mint, window);
const supply  = await getCirculatingSupply(mint);

const triage  = quickTriage(window, buyers);               // Tier 0
if (triage.clean) return scoreVerdict({ mint, creation, buyers, triage, supply });

const traces  = await resolveEntities(buyers.slice(0, 10), creation.blockTime); // Tier 1
const clusters = clusterByFunder(traces, buyers, supply);  // fund_flow_graph.md
const kept     = clusters.filter(c => !c.isExcludedBenign); // exclusion set

const signals  = await computeSignals(window, buyers, kept, creation);          // Tier 2
return scoreVerdict({ mint, creation, buyers, clusters: kept, signals, supply });
```

This is exactly the pipeline implemented in
[scripts/inspect_mint.ts](./scripts/inspect_mint.ts). The markdown tiers and the
code share the same helper names so reasoning and execution stay in lock-step.

## Hypothesis-to-evidence mapping (fill `reasoning[]` from this)

| Hypothesis you are testing | Evidence that confirms it |
| --- | --- |
| "Wallets are one operator" | Shared funder address X funded ≥3 of them at slots S₁...Sₙ |
| "Launch was a literal bundle" | ≥2 buys atomic in slot S with a tip to Jito tip account Y |
| "Bots, not humans" | k wallets share ComputeFingerprint hash H (same CU limit + priority fee) |
| "Snipers, not community" | m of the top buyers are freshly-minted (age < 1h, < 25 lifetime sigs) |
| "Insider-controlled supply" | resolved clusters hold P% of circulating supply (Gini = g, HHI = h) |
| "Actually benign" | top holder is `Known_Protocol` Z (migration vault/router), excluded |

Proceed to [fund_flow_graph.md](./fund_flow_graph.md) for the entity-resolution
mechanics, then [signals.md](./signals.md) and [scoring.md](./scoring.md).
