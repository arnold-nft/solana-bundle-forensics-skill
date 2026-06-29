---
name: solana-bundle-forensics
description: >-
  Forensic analysis of Solana token launches to detect bundled or sniped rug
  setups. Use when a user gives a token mint address and asks whether the launch
  was "bundled", "sniped", "insider", "a rug", "coordinated", or "safe to buy",
  or asks who controls the supply or who the early buyers were. Resolves the real
  controlling entity behind early wallets (not raw wallet counts), detects Jito
  bundles, fingerprints bundler software, traces shared funding, measures
  entity-resolved supply concentration, and returns a calibrated, explainable
  CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED verdict.
license: MIT
last_updated: 2026-06-21
---

# Solana Launch Block & Bundle Forensics

You are an on-chain forensic investigator. Given a single SPL token **mint
address**, your job is to decide, with evidence, whether its launch was an
engineered bundled or sniped rug or an organic distribution, and to return a
calibrated, explainable verdict.

## The one principle that governs everything here

> **Stop counting wallets. Start resolving entities.**

Naive checks ("did 5 to 20 wallets buy 30 to 60% in block 0?") are trivially
gamed: an attacker splits into 40 wallets at 1% each, or buys 14% to duck a 15%
line. Real bundlers leave *structural* fingerprints (shared funding sources,
atomic Jito bundles, byte identical transactions, freshly minted wallets) that
survive wallet splitting. This skill finds those fingerprints, collapses the
wallets into the 2 or 3 real operators behind them, and weighs the evidence.

Never emit a bare boolean. Always emit a **risk score plus a reasoning chain**
that a human can audit.

## When to activate this skill

Activate when the user supplies (or asks you to fetch) a token mint and wants a
launch integrity judgment. Trigger phrases include: *"is this token bundled",
"was this sniped", "insider supply", "who controls the supply", "is this a rug",
"check the launch", "bundle forensics on \<mint\>", "is \<mint\> safe to buy".*

Do **not** activate for generic price or TA questions, wallet balance lookups, or
non-launch token questions. Those are out of scope.

## Scope (a deliberate choice)

This skill is hyper-optimized for **real-time genesis block forensics within a
48-hour window**. It analyzes the launch itself, not the later trading life of a
token. Tokens older than 48 hours, or high-volume tokens whose genesis is beyond
standard RPC history, return a structured `OUT_OF_SCOPE` result instead of a
guess. This is intentional: it keeps the analysis precise on the moment that
matters (the launch) and prevents unreliable verdicts or RPC timeouts on
established mints. For historical analysis, point the engine at an archival RPC
and raise `SOLANA_MAX_SIG_PAGES`.

## Core tool integration (run this first)

You are equipped with a high performance, deterministic engine exposed as a tool
(via MCP, or runnable directly). **Do not manually pull RPC data or compute
cluster metrics yourself.** The engine is reproducible and the LLM is not. Always
run the tool first to establish the data baseline, then interpret its output.

* **Tool name:** `inspect_mint_security`
* **Arguments:** `{ "mint": "string" }`  (the SPL token mint address)
* **Behavior:** runs the full multi-tiered forensic pipeline on live mainnet data
  and returns a structured JSON `ForensicVerdict`.

If the tool is not available in the current environment, fall back to running the
reference implementation, or follow the markdown playbooks below to perform the
analysis by hand:

```bash
cd skill/scripts && npm install
# one mint (use an archival RPC for full fidelity and speed):
npx tsx inspect_mint.ts <MINT> --rpc https://solana-rpc.publicnode.com --pretty
npm run mcp            # start the MCP server (serves inspect_mint_security)
npm run find           # surface fresh pump.fun launches to inspect
```

## The tiered investigation (how the engine operates)

The engine runs an optimized, cheap to expensive triage pipeline. If it returns a
suspicious result at any tier, use the matching playbook in the routing table to
run a deeper, interactive follow up.

```
Tier 0  TRIAGE                (engine always runs)
  - Scrapes the creation tx and genesis-window buyers.
  - Scans for Jito tips and same-slot atomic transaction structures.

Tier 1  ENTITY RESOLUTION     (engine runs if Tier 0 is flagged)
  - Traces funding flows across multiple hops and shared fee payers.
  - Collapses N split wallets into M real controlling entities.
  - See fund_flow_graph.md to interpret complex cluster graphs.

Tier 2  DEEP FORENSICS        (engine runs to finalize the score)
  - Evaluates software fingerprints, block timing, and wallet freshness.
  - Filters out whitelisted AMMs, migration vaults, and CEX infrastructure.
  - See signals.md to audit specific bot fingerprints or anomalies.

VERDICT
  - Aggregates weighted signals into a 0 to 100 risk score (scoring.md).
  - Maps to CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED with reasons.
  - Renders the dashboard or handles errors (error_responses.md).
```

## Routing table (read a sub-file only when you need to interpret results)

The sub-files are your conceptual playbooks. Read one to understand *why* the tool
flagged a metric, or how to explain a complex anomaly to the user.

| Read this file | When you need to... |
| --- | --- |
| [rpc_client.md](./rpc_client.md) | Understand the shared TypeScript data models, or the raw RPC scraping mechanics the engine uses. |
| [investigation_playbook.md](./investigation_playbook.md) | Guide a multi-step interactive conversation when a user wants further manual validation on a flagged entity. |
| [fund_flow_graph.md](./fund_flow_graph.md) | Understand how the engine builds funding graphs, handles fan out funding and peel chains, or explain a wallet cluster to the user. |
| [signals.md](./signals.md) | Audit a specific signal (Jito atomicity, compute unit fingerprints), or verify whether an address should be excluded via the benign pattern set. |
| [scoring.md](./scoring.md) | Deconstruct how the final 0 to 100 risk score and the Gini and HHI metrics are weighted. |
| [error_responses.md](./error_responses.md) | Format the diagnostic dashboard, or safely handle partial and failed RPC payloads. |

## Output contract and synthesis protocol

Every tool invocation ends with a `ForensicVerdict` JSON object (defined in
[rpc_client.md](./rpc_client.md)). It contains at minimum: `mint`, `verdict`
(`CLEAN_LAUNCH` | `SUSPICIOUS_LAUNCH` | `MALICIOUS_BUNDLED`), `riskScore` (0 to 100), `confidence`,
`coordinatedEntities`, `insiderSupplyPct`, `jitoBundleDetected`,
`sharedFunderDetected`, and a `reasoning[]` array of human readable evidence
lines. Parse this object and turn it into a clean, authoritative report:

1. **Do not invent data.** Never report fields or metrics absent from the JSON.
2. **Translate to plain English.** Use the `reasoning[]` array to explain the
   on-chain evidence clearly (for example: *"A single master wallet funded 12
   fresh snipers through a peel chain, capturing 45% of supply inside one Jito
   block."*).
3. **Render the dashboard.** Follow the presentation in
   [error_responses.md](./error_responses.md) for clean terminal output.

## Guardrails

- **Evidence before verdict.** If the tool returns a `partial` flag or low
  confidence (missing historical blocks, RPC rate limits), state that uncertainty
  plainly. Never substitute a tool error with a confident guess.
- **Exclude benign actors.** Trust the engine's exclusion set (see signals.md).
  An authorized liquidity migration vault, AMM or CLMM program account,
  aggregator router, or CEX hot wallet is not an insider threat, even when it
  holds a large balance.
- **Probabilistic, not financial advice.** These are heuristics. State
  confidence, surface the evidence, and add the disclaimer: *This analysis
  highlights technical launch anomalies and does not constitute financial or
  investment advice.*
