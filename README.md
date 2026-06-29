# Solana Launch Block & Bundle Forensics Skill

> An **agent skill** for the [Solana AI Kit](https://github.com/sendaifun/solana-agent-kit)
> that teaches a coding agent (Claude Code, or any Agent-Skills / MCP runtime) to
> inspect a token **mint address** and decide, *with evidence*, whether its
> launch was an engineered **bundled / sniped rug** or an organic distribution.

[![Skill](https://img.shields.io/badge/type-agent--skill-6366F1)](#)
[![Solana](https://img.shields.io/badge/chain-Solana-14F195)](#)
[![web3.js](https://img.shields.io/badge/lib-%40solana%2Fweb3.js%20v1-512BD4)](#)
[![License](https://img.shields.io/badge/license-MIT-green)](#)

---

## The problem

On Solana, launches on pump.fun / Raydium are routinely **bundled**: a malicious
creator uses automation to buy 30 to 60% of supply across 5 to 20 freshly-generated
wallets in the **same block** (or within milliseconds), all funded from one
master wallet moments earlier so it *looks* like organic community distribution.
Once retail buys in, every wallet dumps at once, a coordinated rug.

**Naive detectors count wallets and supply %.** That is trivially gamed: split
into 40 wallets at 1% each, or buy 14% to duck a 15% threshold. A counting check
flags whales and normal migration vaults (false positives) while missing the real
bundles (false negatives).

## The approach, *stop counting wallets, start resolving entities*

This skill makes the agent reason like an on-chain forensic investigator. The
wallets are a disguise; the **money flow and transaction structure** are not.

| Forensic component | What it catches |
| --- | --- |
| **Fund-flow graph + entity resolution** | Collapses N wallets into the 2 to 3 real operators by tracing shared funders (multi-hop, fan-out, peel chains). Robust to wallet-splitting. |
| **Jito bundle / atomicity** | Same-slot atomic buys + tip to a Jito tip account = a literal bundle. The strongest direct tell. |
| **Software fingerprinting** | Identical compute-unit limit / priority fee / instruction layout = one bundler bot driving many wallets. |
| **Wallet ontogeny (freshness)** | Wallets minted minutes before launch with no history = manufactured snipers. |
| **Temporal microstructure** | Abnormally low variance in inter-buy timing = machine coordination. |
| **Entity-resolved concentration** | Gini + HHI over *clustered* holdings, plus creator-cluster insider supply, a distribution shape, not a flat line. |
| **Weighted, explainable verdict** | All signals -> a 0 to 100 risk score with a cited reasoning chain. |
| **Multi-hop funder tracing** | Follows funding through peel chains (master -> temp wallet -> sniper), not just one hop. |
| **Shared fee-payer clustering** | One account paying for many buys = one operator, a bundle signature, caught with zero extra RPC. |
| **Current holder + dump analysis** | `getTokenLargestAccounts` concentration, plus a coordinated-exit check (did the cluster already sell?). |
| **On-chain token identity** | Resolves real name/ticker from Metaplex metadata (e.g. -> `dogwifhat / $WIF`). |
| **Benign-actor exclusion set** | Migration vaults (Meteora DLMM, Raydium CPMM, Phoenix...), aggregator routers, and CEX hot wallets are *excluded*, so normal plumbing is never flagged. |

Output is always a calibrated verdict, **🟢 CLEAN_LAUNCH / 🟡 SUSPICIOUS_LAUNCH /
🔴 MALICIOUS_BUNDLED**, with the evidence behind it, never a bare boolean.

---

## Where it fits in the Solana AI Kit

Most agent tooling targets **execution**: landing transactions faster, retrying
RPC, bundling for inclusion. This skill targets **judgment**.

- Execution skills answer: "how do I land this trade?"
- This skill answers: "should I touch this token at all?"

It composes with the rest of the kit. The output is a structured
`ForensicVerdict`, so an agent or another skill can branch on it: pair this
security gate with a transaction-landing skill to build an agent that buys not
just faster, but only into launches that pass an integrity check.

```ts
const verdict = await agent.methods.inspectMint(agent, mint);
if (verdict.verdict === "MALICIOUS_BUNDLED") return; // refuse to deploy capital
// otherwise proceed to your execution / landing skill
```

---

## Design notes (why this architecture)

The skill is split into two layers on purpose:

- A **deterministic TypeScript engine** does the heavy lifting (RPC, entity
  clustering, scoring). It is reproducible and unit-tested, so the metrics that
  matter never depend on an LLM guessing or recomputing on-chain data.
- The **markdown skill layer** handles routing and plain-language reporting, and
  is instructed to call the engine first rather than reconstruct the analysis
  itself.

Two consequences that matter for an agent kit:

- **Near-zero hallucination on the numbers.** Entity counts, supply shares, and
  authority status come from code, not from the model.
- **Token efficiency.** Progressive disclosure loads a sub-file only when it is
  needed, and the 48-hour out-of-scope guardrail stops the agent from spending
  RPC calls and context on historic tokens it cannot judge reliably.

---

## Architecture (progressive disclosure)

The skill uses a thin **router** (`SKILL.md`) that loads focused sub-files only
when the agent reaches that step, keeping context token-efficient.

```
solana-bundle-forensics-skill/
├── README.md                      # ← you are here
├── install.sh                     # installer + registry append + MCP snippet
└── skill/
    ├── SKILL.md                   # router / master index (read first)
    ├── rpc_client.md              # web3.js v1 data-gathering recipes + shared types
    ├── investigation_playbook.md  # the tiered, hypothesis-driven method
    ├── fund_flow_graph.md         # entity resolution (the centerpiece)
    ├── signals.md                 # signal catalog + benign-actor exclusion set
    ├── scoring.md                 # weighted aggregation -> verdict
    ├── error_responses.md         # diagnostic dashboard + error templates
    ├── plugin/
    │   └── bundleForensicsPlugin.ts  # native Solana Agent Kit v2 plugin (.use())
    └── scripts/                   # runnable reference implementation
        ├── inspect_mint.ts        # orchestrator -> emits ForensicVerdict JSON
        ├── constants.ts           # isolated program IDs / Jito tips / CEX wallets
        ├── find_fresh_mint.ts     # finds live fresh pump.fun launches to inspect
        ├── mcp_server.ts          # turnkey MCP server (npm run mcp)
        ├── agent_kit_action.ts    # tool/action adapters (inspect_mint_security)
        ├── replay_case_studies.ts # offline replay of frozen case studies
        ├── inspect_mint.test.ts   # unit tests (npm test)
        ├── examples/mints.json    # demo input (fresh-launch placeholders)
        ├── examples/case_studies.json        # empirical suite metadata
        ├── examples/case_study_outputs/      # frozen real verdicts (offline replay)
        ├── package.json
        └── tsconfig.json
```

---

## Installation

### Option A, installer script

```bash
# from the repo root
bash install.sh                          # installs into ./agent-skills-solana-ai
# or target an existing kit:
SOLANA_AI_KIT_DIR=~/my-solana-ai-kit bash install.sh
bash install.sh --dry-run                # preview, change nothing
```

The installer copies the skill, appends an idempotent route to a `SKILLS.md`
registry, and prints the MCP tool snippet.

### Option B, run the engine directly

```bash
cd skill/scripts
npm install

# Easiest: one-command LIVE demo, finds fresh pump.fun launches and inspects them.
# Uses a free keyless RPC (PublicNode); no setup required.
npm run scan                               # sweep many live launches, rank by risk, surface the bundles
npm run demo                               # find fresh mints + full forensic dashboards
npm run find                               # just list fresh candidate mints

# Inspect a specific mint (use --rpc to avoid the rate-limited public node):
npx tsx inspect_mint.ts <MINT> --rpc https://solana-rpc.publicnode.com --pretty
npm run inspect -- <MINT_A> <MINT_B>       # batch (JSON array)
```

> **Why `find` / `demo` matter:** the engine targets **fresh launches**, where true
> genesis is reachable and a bundle is still visible. Blue-chips (WIF, BONK...) have
> millions of signatures, so their genesis can't be reached over vanilla RPC and the
> tool correctly returns `partial`. `find_fresh_mint.ts` surfaces live, recent
> pump.fun mints so you always have a valid target.

### RPC: use `--rpc` to avoid 429s

The default public endpoint (`api.mainnet-beta.solana.com`) rate-limits almost
immediately. Pass `--rpc` (beats env-var/shell confusion), the script prints the
endpoint it's using so there's no ambiguity:

```bash
# free, keyless (good for fresh mints):
npx tsx inspect_mint.ts <MINT> --rpc https://solana-rpc.publicnode.com --pretty
# archival key (needed for high-volume mints):
npx tsx inspect_mint.ts <MINT> --rpc "https://mainnet.helius-rpc.com/?api-key=KEY" --pretty
```

### RPC endpoint (important for the demo)

Public `api.mainnet-beta.solana.com` rate-limits and prunes `getBlock`, so it
often returns no genesis-window data. Use a **free-tier archival** endpoint:

- Helius, <https://helius.dev> (free key) -> `https://mainnet.helius-rpc.com/?api-key=...`
- QuickNode, <https://quicknode.com> (free endpoint)

```bash
export SOLANA_RPC_URL="https://mainnet.helius-rpc.com/?api-key=YOUR_KEY"
```

If unset, the engine still runs against the public node and triggers its built-in
fallback (per-signature scraping), marking results `partial: true`.

---

## Using it with an agent

Once installed, prompt your coding agent naturally, the router activates on
launch-integrity questions:

```
"Run bundle forensics on mint 9xQe...J7kp and give me the verdict + reasoning."
"Is <MINT> a bundled launch or organic? Resolve the entities behind the buyers."
"Check whether <MINT> was sniped in block 0, who funded the early wallets?"
"Batch-scan these 5 mints and tell me which are MALICIOUS_BUNDLED."
```

The agent will read `SKILL.md`, follow the tiered playbook, and return the
diagnostic dashboard.

### MCP integration (`inspect_mint_security`)

A **turnkey MCP server** ships in `skill/scripts/mcp_server.ts`. Start it with:

```bash
cd skill/scripts && npm install && npm run mcp     # serves inspect_mint_security on stdio
```

Register it with Claude Desktop / Cursor / the Solana AI Kit's MCP integration:

```jsonc
{
  "mcpServers": {
    "solana-bundle-forensics": {
      "command": "npx",
      "args": ["tsx", "/abs/path/to/skill/scripts/mcp_server.ts"],
      "env": { "SOLANA_RPC_URL": "https://mainnet.helius-rpc.com/?api-key=KEY" }
    }
  }
}
```

The agent can then call `inspect_mint_security` with a `mint` and receive the
`ForensicVerdict` JSON. (Verified: an MCP client can spawn the server, complete
the handshake, and list the tool.)

Prefer to wrap the raw script yourself instead of running the server? Map it
directly to a tool definition:

```jsonc
{
  "name": "inspect_mint_security",
  "description": "Forensic analysis of a Solana token launch. Returns a ForensicVerdict JSON (CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED) with a 0-100 risk score and a cited reasoning chain.",
  "command": "npx",
  "args": ["tsx", "/abs/path/to/skill/scripts/inspect_mint.ts"],
  "inputSchema": {
    "type": "object",
    "properties": {
      "mint": { "type": "string", "description": "SPL token mint address to inspect" }
    },
    "required": ["mint"]
  }
}
```

`inspect_mint.ts` reads the mint from argv and prints the `ForensicVerdict`
object as JSON on stdout, so any MCP runtime can ingest it directly. The same
function is exported as `inspectMint(mint)` for in-process use.

### Native Solana Agent Kit plugin

For SendAI's Solana Agent Kit (v2), a native plugin ships in
[`skill/plugin/bundleForensicsPlugin.ts`](./skill/plugin/bundleForensicsPlugin.ts).
Register it with `.use()` and the agent gets the `inspect_mint_security` action:

```ts
import { SolanaAgentKit } from "solana-agent-kit";
import { SolanaBundleForensicsPlugin } from "./skill/plugin/bundleForensicsPlugin";

const agent = new SolanaAgentKit(wallet, RPC_URL, {}).use(SolanaBundleForensicsPlugin);
// agent can now call the inspect_mint_security action, or methods.inspectMint(mint)
```

The plugin handler passes the kit's own `agent.connection` into the engine, so it
uses whatever RPC the kit is configured with. `solana-agent-kit` and `zod` are
peer dependencies provided by the host kit; the engine itself only needs
`@solana/web3.js`.

---

## Example output

This is the real, frozen verdict for `$BRUH`, reproducible offline with
`npm run case-studies` (which also prints a CLEAN launch next to it for contrast):

```
──────────────────────────────────────────────────────────
        SOLANA LAUNCH BUNDLE FORENSICS REPORT
──────────────────────────────────────────────────────────
Token          : BRUH ($BRUH)
Mint           : AtA3db7YATJrabK4ytgTsU3c5hZasUrQpf1JtyeFpump
Creation Slot  : 428232677
Early Buyers   : 8
Coordinated    : 1 ENTITIES (post-resolve)
Insider Supply : 57.25%
Concentration  : HHI 0.404 | Gini 0.6534
Shared Funder  : YES
Jito Bundle    : NO
SW Fingerprint : 0 matching wallets
Top Holders    : top-1 n/a% | top-10 n/a%
Cluster Dumped : NO
Mint Authority : revoked
Freeze Auth    : revoked
RISK SCORE     : 76/100
CONFIDENCE     : 0.8
VERDICT        : 🔴 MALICIOUS BUNDLED: engineered launch detected
EVIDENCE:
  1. Coordinated control: a single entity (igb6kvB6...) controls 2 early wallets holding 57.3% of the early float.
  2. No Jito tip among mint buys; atomic run 25.
  3. Coordinated insiders control 57.3% of the early float across 1 entity (holder HHI 0.404, Gini 0.6534).
⚠ Heuristic analysis, not financial advice. Verify independently.
──────────────────────────────────────────────────────────
```

This launch flagged on shared funding plus float dominance (two wallets, one funder,
57% of the early float), not on Jito or fingerprint, which is why those rows read
NO/0. The engine convicts on the signals that actually fired. `Top Holders` reads
`n/a` here because this run was frozen on a free node; an archival RPC populates it.

Machine mode (default, no `--pretty`) emits the raw `ForensicVerdict` JSON.
Pipe it into `jq` or feed it straight to an agent.

---

## Empirical heuristic suite (calibration)

The clustering weights and verdict bands were calibrated against real mainnet
mints, recorded in [`skill/scripts/examples/case_studies.json`](./skill/scripts/examples/case_studies.json).
Each is a real pump.fun launch analyzed live during development:

| Token | Verdict | Score | What it demonstrates |
| --- | --- | --- | --- |
| BRUH (`AtA3db7...pump`) | `MALICIOUS_BUNDLED` | 76 | Of 8 real early buyers, two trace to one shared funder and control 57% of the early float. Confirmed coordinated dominance. Deterministic (in-block linkage). |
| Pip the Baby Squirrel (`4Pfz2mG...pump`) | `CLEAN_LAUNCH` | 10 | Early buyers independently funded, no shared funder or fee payer, authorities revoked. Cleared with a low score. |

Funder-based coordination is most reliable on an archival RPC. On a rate-limited
free node a run may come back `partial` (the engine flags this and lowers
confidence rather than guessing). To extend the suite, re-freeze on an archival
RPC and add a suspicious-band example.

### Reproduce it offline (no RPC, no keys)

The full output for each case was captured while the launch was fresh and frozen
into `examples/case_study_outputs/`. Because the engine targets fresh launches
(under 48h), these mints age out of scope over time, so the frozen outputs are
the reproducible record. Clone the repo and render them instantly:

```bash
cd skill/scripts && npm install
npm run case-studies     # renders the frozen verdicts offline (MALICIOUS + CLEAN)
```

For a fresh live run on a current launch, use `npm run scan` or `npm run demo`.

---

## How it decides (at a glance)

```
Tier 0  Triage     -> creation tx, genesis window, quick Jito/atomic scan
Tier 1  Resolve    -> trace funders, cluster wallets into entities, exclude benign
Tier 2  Forensics  -> Jito / fingerprint / freshness / temporal signals
Verdict            -> weighted 0 to 100 score -> CLEAN_LAUNCH / SUSPICIOUS_LAUNCH / MALICIOUS_BUNDLED
```

Two robust pillars dominate the score, **shared funding** and **Jito
atomicity**, because they survive wallet-splitting. Behavioral and temporal
signals corroborate but never convict alone. Weights and bands are tunable
constants in [`skill/scoring.md`](./skill/scoring.md).

---

## Scope & limitations

- **Launch integrity, not a safety guarantee.** A `CLEAN_LAUNCH` means no
  coordinated bundling was detected. It does **not** prove the token is safe: the
  engine also reports mint/freeze authority status (an active authority lets the
  dev inflate supply or freeze wallets), but it does not yet test sellability
  (honeypots) or LP-pull risk. Treat verdicts as launch forensics, not a buy signal.
- **Fresh launches only (by design).** The engine targets the genesis window
  (creation block plus a couple of slots). Tokens older than 48h, or high-volume
  tokens whose genesis is beyond RPC history, return `OUT_OF_SCOPE` rather than a
  guess. This also keeps free public nodes from choking on deep histories.
- **Conservative genesis window.** Strictly evaluating the genesis window avoids
  false positives from high-frequency MEV routers (Jupiter, Raydium) that touch a
  new pool seconds after launch. The trade-off is that bundles which drip buys
  over many minutes can be missed.
- **Probabilistic heuristics.** A `SUSPICIOUS_LAUNCH` means "investigate", not
  "rug". Thresholds are calibrated against the empirical suite above, not a large
  labeled dataset.
- **Maintained constants.** Jito tip accounts, DEX program IDs, and CEX wallets
  live in [`skill/scripts/constants.ts`](./skill/scripts/constants.ts); update
  them as the ecosystem changes.
- **Not financial advice.** This is a forensic aid. Verify independently before acting.

## License

MIT.
