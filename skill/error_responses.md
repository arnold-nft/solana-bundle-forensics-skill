# Output Templates & Diagnostics

> How to present a `ForensicVerdict` to a human, and how to fail gracefully. The
> dashboard is a *rendering* of the verdict object from
> [scoring.md](./scoring.md), never invent fields the object does not contain.
> When data is missing, return a standardized error/partial block, not a guess.

## 1. The diagnostic dashboard (primary output)

This is the exact layout `renderDashboard()` produces (one field per line, plain
rules). Fill every field from the `ForensicVerdict` and use the verdict's banner.

```
──────────────────────────────────────────────────────────
        SOLANA LAUNCH BUNDLE FORENSICS REPORT
──────────────────────────────────────────────────────────
Token          : {tokenName} (${tokenSymbol})
Mint           : {mint}
Creation Slot  : {creationSlot}
Early Buyers   : {earlyBuyerCount}
Coordinated    : {coordinatedEntities} ENTITIES (post-resolve)
Insider Supply : {insiderSupplyPct}%
Concentration  : HHI {hhi} | Gini {giniCoefficient}
Shared Funder  : {YES/NO}
Jito Bundle    : {YES/NO}
SW Fingerprint : {softwareFingerprintMatches} matching wallets
Top Holders    : top-1 {topHolderPct}% | top-10 {top10HolderPct}%
Cluster Dumped : {YES/NO}
Mint Authority : {revoked | ACTIVE (can inflate supply)}
Freeze Auth    : {revoked | ACTIVE (can freeze wallets)}
RISK SCORE     : {riskScore}/100
CONFIDENCE     : {confidence}
VERDICT        : {VERDICT_BANNER}
EVIDENCE:
  1. {reasoning[0]}
  2. {reasoning[1]}
  ...
⚠ Heuristic analysis, not financial advice. Verify independently.
──────────────────────────────────────────────────────────
```

### Verdict banners

| `verdict` | Banner to render |
| --- | --- |
| `CLEAN_LAUNCH` | `🟢 CLEAN LAUNCH: no coordinated bundling detected` |
| `SUSPICIOUS_LAUNCH` | `🟡 SUSPICIOUS LAUNCH: partial coordination or contract risk` |
| `MALICIOUS_BUNDLED` | `🔴 MALICIOUS BUNDLED: engineered launch detected` |

### Filled example (MALICIOUS, real captured output)

```
──────────────────────────────────────────────────────────
        SOLANA LAUNCH BUNDLE FORENSICS REPORT
──────────────────────────────────────────────────────────
Token          : MR.Peanut ($peanut)
Mint           : BbCf5XdAHW8cXXC3VuQgB2o3GpxQQ7RaH2EsMmDrpump
Creation Slot  : 427805246
Early Buyers   : 3
Coordinated    : 1 ENTITIES (post-resolve)
Insider Supply : 100%
Concentration  : HHI 1 | Gini 0
Shared Funder  : YES
Jito Bundle    : NO
SW Fingerprint : 1 matching wallets
Top Holders    : top-1 n/a% | top-10 n/a%
Cluster Dumped : NO
Mint Authority : revoked
Freeze Auth    : revoked
RISK SCORE     : 73/100
CONFIDENCE     : 0.65
VERDICT        : 🔴 MALICIOUS BUNDLED: engineered launch detected
EVIDENCE:
  1. Coordinated control: a single entity (9obNtb5G...uWQkE) controls 3 early wallets holding 100.0% of supply.
  2. Entity-resolved insider supply 100.0% across 1 entity (HHI 1, Gini 0).
  3. Inter-buy gap CV=0.000 (low => machine-regular). Abnormally synchronized.
⚠ Heuristic analysis, not financial advice. Verify independently.
──────────────────────────────────────────────────────────
```

### Filled example (CLEAN_LAUNCH, real captured output)

```
Token          : Unlocky.fun ($UNLOCKY)
Early Buyers   : 4
Coordinated    : 0 ENTITIES (post-resolve)
Insider Supply : 100%
Shared Funder  : NO
Jito Bundle    : NO
Mint Authority : revoked
Freeze Auth    : revoked
RISK SCORE     : 31/100
VERDICT        : 🟢 CLEAN LAUNCH: no coordinated bundling detected
EVIDENCE:
  1. No Jito tip among mint buys; atomic run 3.
  2. Entity-resolved insider supply 100.0% across 4 entities; buyers independently funded, no shared funder.
```

---

## 2. Machine output (default for MCP / piping)

When invoked as a tool (or with no `--pretty`), emit the **raw `ForensicVerdict`
JSON** to stdout and nothing else, so it can be piped into `jq` or ingested by an
agent. One object per mint; for batch, emit a JSON array.

```json
{
  "mint": "9xQe...J7kp",
  "tokenName": "PepeRocket",
  "tokenSymbol": "PROCKET",
  "verdict": "MALICIOUS_BUNDLED",
  "riskScore": 87,
  "confidence": 0.9,
  "creationSignature": "4mKs...Qa1z",
  "creationSlot": 301442119,
  "earlyBuyerCount": 14,
  "coordinatedEntities": 2,
  "insiderSupplyPct": 44.0,
  "giniCoefficient": 0.69,
  "hhi": 0.31,
  "jitoBundleDetected": true,
  "sharedFunderDetected": true,
  "softwareFingerprintMatches": 9,
  "reasoning": [
    "Shared funding: entity 7xKQ...9fA2 controls 11 early wallets holding 44.0% of supply.",
    "5 genesis buys tipped Jito (96gY...rZU5); atomic run of 5 in slot 301442119."
  ],
  "partial": false,
  "errors": [],
  "generatedAtSlot": 301442750
}
```

---

## 3. Standardized error / partial responses

Always return a *valid* `ForensicVerdict` shape even on failure, set `errors[]`,
`partial: true`, `confidence` low, and a CLEAN-but-uncertain stance. Never crash,
never fabricate a verdict from missing data.

| Code | Trigger | Response template |
| --- | --- | --- |
| `INVALID_MINT` | input is not a base58 32-byte pubkey | `errors:["INVALID_MINT: '<x>' is not a valid mint address"]`, refuse to score. |
| `NO_CREATION_TX` | `getCreationTx` returns null | `errors:["NO_CREATION_TX: no signatures for mint; cannot establish launch window"]`, `partial:true`. |
| `RPC_RATE_LIMITED` | 429s exhaust `withRetry` | `errors:["RPC_RATE_LIMITED: provider throttled; set SOLANA_RPC_URL to an archival endpoint"]`, `partial:true`. |
| `BLOCK_UNAVAILABLE` | getBlock pruned + fallback thin | `partial:true`, note fallback used, lower confidence; still report what was found. |
| `MINT_NOT_FOUND` | account does not exist | `errors:["MINT_NOT_FOUND: account not found on this cluster"]`. |
| `PARTIAL_DATA` | any helper degraded | append the specific gap to `errors[]`, keep `partial:true`. |

### Error block (rendered)

```
╔══════════════════════════════════════════════════════════════════╗
║                  FORENSICS, INCOMPLETE ANALYSIS                 ║
╠══════════════════════════════════════════════════════════════════╣
║ Mint    : {mint}                                                 ║
║ Status  : ⚠ PARTIAL / ERROR                                     ║
║ Reason  : {errors[0]}                                            ║
╟──────────────────────────────────────────────────────────────────╢
║ What ran: creation tx ✔ | genesis window ✘ (pruned) | signals ✘  ║
║ Fix     : export SOLANA_RPC_URL=<archival RPC> and retry         ║
╚══════════════════════════════════════════════════════════════════╝
```

---

## 4. Rendering helper (used by the orchestrator's `--pretty`)

```ts
import type { ForensicVerdict } from "./rpc_client";

const BANNER: Record<ForensicVerdict["verdict"], string> = {
  CLEAN_LAUNCH: "🟢 CLEAN LAUNCH: no coordinated bundling detected",
  SUSPICIOUS_LAUNCH: "🟡 SUSPICIOUS LAUNCH: partial coordination signals, investigate",
  MALICIOUS_BUNDLED: "🔴 MALICIOUS BUNDLED: engineered launch detected",
};

export function renderDashboard(v: ForensicVerdict): string {
  const yn = (b: boolean) => (b ? "YES" : "NO");
  const lines = [
    "SOLANA LAUNCH BUNDLE FORENSICS REPORT",
    `Token          : ${v.tokenName ?? "?"} ($${v.tokenSymbol ?? "?"})`,
    `Mint           : ${v.mint}`,
    `Creation Slot  : ${v.creationSlot ?? "n/a"}`,
    `Early Buyers   : ${v.earlyBuyerCount}`,
    `Coordinated    : ${v.coordinatedEntities} ENTITIES (post-resolve)`,
    `Insider Supply : ${v.insiderSupplyPct}%`,
    `Concentration  : HHI ${v.hhi?.toFixed(3) ?? "n/a"} | Gini ${v.giniCoefficient?.toFixed(3) ?? "n/a"}`,
    `Shared Funder  : ${yn(v.sharedFunderDetected)}`,
    `Jito Bundle    : ${yn(v.jitoBundleDetected)}`,
    `SW Fingerprint : ${v.softwareFingerprintMatches} matching wallets`,
    `RISK SCORE     : ${v.riskScore}/100`,
    `CONFIDENCE     : ${v.confidence.toFixed(2)}`,
    `VERDICT        : ${BANNER[v.verdict]}`,
    v.partial ? "STATUS         : ⚠ PARTIAL DATA" : "",
    "",
    "EVIDENCE:",
    ...v.reasoning.map((r, i) => `  ${i + 1}. ${r}`),
    "",
    "⚠ Heuristic analysis, not financial advice. Verify independently.",
  ].filter(Boolean);
  return lines.join("\n");
}
```

This is the last step. The full pipeline is wired end-to-end in
[scripts/inspect_mint.ts](./scripts/inspect_mint.ts).
