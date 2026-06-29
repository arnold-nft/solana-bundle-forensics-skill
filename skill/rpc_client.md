# Raw Chain Data Gathering (web3.js v1)

> Note: the code below illustrates the method. The authoritative, tested implementation is scripts/inspect_mint.ts (with shared constants in scripts/constants.ts).

> Read this first in any investigation. It defines the **shared TypeScript
> interfaces** every other module consumes, the RPC connection conventions, and
> the recipes that turn a mint address into structured, machine-parseable
> evidence. Everything returns **typed JSON objects, never text logs**, so a
> downstream LLM can ingest results without regex guessing.

All code targets **`@solana/web3.js` v1** (the `Connection` API). It uses only
methods reachable on a standard public or free archival RPC:
`getSignaturesForAddress`, `getBlock`, `getParsedTransaction`/`getTransaction`,
`getTokenSupply`, `getTokenLargestAccounts`, `getAccountInfo`.

---

## 0. Connection setup

Public `api.mainnet-beta.solana.com` aggressively rate-limits and truncates
`getBlock`, and only retains recent history. Prefer a **free-tier archival
endpoint** (Helius / QuickNode) via `SOLANA_RPC_URL`. The code degrades
gracefully to the public node + the R1 fallback (§2) if no key is set.

```ts
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";

export const RPC_URL =
  process.env.SOLANA_RPC_URL?.trim() || clusterApiUrl("mainnet-beta");

// `confirmed` is enough for historical forensics and is cheaper/faster than
// `finalized`. We pass maxSupportedTransactionVersion everywhere (v0 txs).
export const connection = new Connection(RPC_URL, {
  commitment: "confirmed",
  disableRetryOnRateLimit: false,
});
```

### Rate-limit safe wrapper (used by every call below)

```ts
/** Exponential-backoff wrapper for HTTP 429 / transient RPC errors. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { tries = 5, baseMs = 400 }: { tries?: number; baseMs?: number } = {},
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message ?? err);
      const retryable =
        msg.includes("429") ||
        msg.includes("Too Many Requests") ||
        msg.includes("rate") ||
        msg.includes("ETIMEDOUT") ||
        msg.includes("503");
      if (!retryable || i === tries - 1) break;
      const wait = baseMs * 2 ** i + Math.floor(baseMs * Math.random());
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}
```

---

## 1. Shared TypeScript interfaces (the data contract)

Every module imports these. **Do not redefine them per file**, consistency is
what lets the orchestrator and the MCP tool emit a stable schema.

```ts
// ---- provenance / classification enums -----------------------------------
export type SourceType =
  | "CEX_Hot_Wallet"   // funded from a known exchange hot wallet
  | "Fresh_Wallet"     // wallet whose first-ever signature is its funding tx
  | "Bridge"           // funded via a known bridge program
  | "Known_Protocol"   // migration vault / AMM / router (benign, excluded)
  | "Unknown";

export type Verdict = "CLEAN_LAUNCH" | "SUSPICIOUS_LAUNCH" | "MALICIOUS_BUNDLED";

// ---- a single early buyer in the genesis window --------------------------
export interface EarlyBuyer {
  wallet: string;            // owner of the destination token account
  signature: string;        // the buy transaction signature
  slot: number;
  blockTime: number | null; // unix seconds
  txIndex: number;          // position of the tx inside its slot/block
  tokensReceived: number;   // ui amount (post - pre) for THIS mint
  solSpent: number | null;  // lamports spent, if derivable
  isFirstBuyer: boolean;
}

// ---- funding trace for one wallet ----------------------------------------
export interface FunderTrace {
  wallet: string;
  funder: string | null;    // immediate funder (first inbound SOL transfer)
  hopCount: number;         // hops back to the ultimate source (1 = direct)
  ultimateSource: string | null;
  fundedAtSlot: number | null;
  fundedAtBlockTime: number | null;
  amountLamports: number | null;
  sourceType: SourceType;
}

// ---- wallet age / ontogeny -----------------------------------------------
export interface WalletAge {
  wallet: string;
  firstSignature: string | null;
  firstSeenSlot: number | null;
  firstSeenBlockTime: number | null;
  ageSeconds: number | null;       // launch time minus first-seen time
  totalSignatures: number;         // capped sample (see note)
  isFreshlyMinted: boolean;        // first sig == funding, just before launch
}

// ---- compute-budget fingerprint of a transaction -------------------------
export interface ComputeFingerprint {
  signature: string;
  computeUnitLimit: number | null; // from ComputeBudget SetComputeUnitLimit
  computeUnitPriceMicroLamports: number | null; // SetComputeUnitPrice
  instructionCount: number;
  programIdSequence: string[];     // ordered top-level program ids
  fingerprintHash: string;         // stable hash of the structural shape
}

// ---- Jito tip detection --------------------------------------------------
export interface JitoTipInfo {
  signature: string;
  hasJitoTip: boolean;
  tipAccount: string | null;
  tipLamports: number | null;
}

// ---- resolved controlling entity (produced by fund_flow_graph.md) --------
export interface EntityCluster {
  entityId: string;            // deterministic id (e.g. ultimate source addr)
  wallets: string[];
  sharedFunder: string | null;
  sourceType: SourceType;
  combinedTokens: number;
  supplyPct: number;           // % of circulating supply held by this entity
  isExcludedBenign: boolean;   // true => migration vault / router / CEX
}

// ---- the final output object (the skill's contract) ----------------------
export interface ForensicVerdict {
  mint: string;
  tokenName: string | null;
  tokenSymbol: string | null;
  verdict: Verdict;
  riskScore: number;           // 0 to 100
  confidence: number;          // 0 to 1
  creationSignature: string | null;
  creationSlot: number | null;
  earlyBuyerCount: number;
  coordinatedEntities: number; // entities AFTER resolution (not raw wallets)
  insiderSupplyPct: number;    // supply held by creator-linked clusters
  giniCoefficient: number | null;
  hhi: number | null;          // Herfindahl-Hirschman Index of holdings
  jitoBundleDetected: boolean;
  sharedFunderDetected: boolean;
  softwareFingerprintMatches: number;
  topHolderPct: number | null;     // current largest real holder (pools excluded)
  top10HolderPct: number | null;   // current top-10 holder concentration
  dumpDetected: boolean;           // a coordinated cluster has already sold out
  mintAuthorityActive: boolean;    // dev can still mint more supply
  freezeAuthorityActive: boolean;  // dev can still freeze holder accounts
  outOfScope: boolean;             // not a fresh launch; engine declined to judge
  reasoning: string[];         // ordered, human-readable evidence chain
  partial: boolean;            // true => incomplete data (RPC limits etc.)
  errors: string[];
  generatedAtSlot: number | null;
}
```

---

## 2. Constants: known programs, Jito tips, exclusion anchors

```ts
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

// Jito mainnet tip accounts (a tip to one of these == part of a Jito bundle).
export const JITO_TIP_ACCOUNTS = new Set<string>([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLhNdXx1",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

// The full benign-actor exclusion set (program ids + vault detectors) lives in
// signals.md as EXCLUDED_PROGRAMS / EXCLUDED_PROGRAMS. Import it there.
```

---

## 3. Step 1: locate the creation transaction (oldest signature)

`getSignaturesForAddress` returns newest-first, capped at 1000 per call.
Paginate with `before` until the page is short, the **last** signature of the
final page is the oldest, i.e. the mint/creation transaction.

```ts
import type { ConfirmedSignatureInfo } from "@solana/web3.js";

export async function getAllSignatures(
  address: PublicKey,
  { maxPages = 25 }: { maxPages?: number } = {},
): Promise<ConfirmedSignatureInfo[]> {
  const all: ConfirmedSignatureInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const batch = await withRetry(() =>
      connection.getSignaturesForAddress(address, { limit: 1000, before }),
    );
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 1000) break; // reached the genesis end
    before = batch[batch.length - 1].signature;
  }
  return all;
}

export interface CreationInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
}

/** The oldest successful signature on the mint == its creation tx. */
export async function getCreationTx(mint: string): Promise<CreationInfo | null> {
  const sigs = await getAllSignatures(new PublicKey(mint));
  if (sigs.length === 0) return null;
  // Newest-first; the genesis tx is the last non-error entry.
  const oldest = [...sigs].reverse().find((s) => !s.err) ?? sigs[sigs.length - 1];
  return {
    signature: oldest.signature,
    slot: oldest.slot,
    blockTime: oldest.blockTime ?? null,
  };
}
```

> **Pagination note:** very old mints can exceed `maxPages * 1000` signatures. We
> only need the *oldest* page, so if you hit the cap, increase `maxPages` or use
> `until` to walk forward, but for forensics the launch window is what matters,
> and that is always at the tail.

---

## 4. Step 2: scrape the genesis window (R1 dual-path fallback)

Pull every transaction in the creation slot. On a throttled/public node
`getBlock` frequently returns `429` or a stripped payload, so we **fall back**
to `getParsedTransaction` over the first N signatures around the creation tx.
The skill must never hard-crash here.

```ts
import type {
  VersionedBlockResponse,
  ParsedTransactionWithMeta,
} from "@solana/web3.js";

export interface GenesisWindow {
  slot: number;
  source: "getBlock" | "fallback_getTransaction";
  txs: ParsedTransactionWithMeta[];
  partial: boolean;          // true when we used the fallback / got < full set
  note?: string;
}

const BLOCK_OPTS = {
  maxSupportedTransactionVersion: 0 as const,
  transactionDetails: "full" as const,
  rewards: false,
};

export async function getGenesisWindow(
  creation: CreationInfo,
  { fallbackDepth = 40 }: { fallbackDepth?: number } = {},
): Promise<GenesisWindow> {
  // --- Path A: getBlock (complete, preferred) ------------------------------
  try {
    const block = (await withRetry(() =>
      connection.getParsedBlock(creation.slot, BLOCK_OPTS),
    )) as unknown as VersionedBlockResponse & {
      transactions: ParsedTransactionWithMeta[];
    };
    if (block?.transactions?.length) {
      return {
        slot: creation.slot,
        source: "getBlock",
        txs: block.transactions as ParsedTransactionWithMeta[],
        partial: false,
      };
    }
  } catch (err: any) {
    // fall through to Path B
  }

  // --- Path B (R1 fallback): scrape sigs around the creation tx ------------
  // Walk forward from the creation signature on the MINT itself; these are the
  // earliest interactions and contain the genesis-window buys.
  const sigs = await getAllSignatures(new PublicKey(creation.signature)).catch(
    () => [] as ConfirmedSignatureInfo[],
  );
  // If we cannot enumerate from the signature (it is a tx, not an address),
  // re-derive from the mint and take the earliest `fallbackDepth`.
  let candidateSigs = sigs.map((s) => s.signature);
  if (candidateSigs.length === 0) {
    const mintSigs = await getAllSignatures(
      new PublicKey((await getMintFromCreation(creation)) ?? creation.signature),
    ).catch(() => []);
    candidateSigs = [...mintSigs].reverse().slice(0, fallbackDepth).map((s) => s.signature);
  }
  candidateSigs = candidateSigs.slice(0, fallbackDepth);

  const txs: ParsedTransactionWithMeta[] = [];
  for (const sig of candidateSigs) {
    const tx = await withRetry(() =>
      connection.getParsedTransaction(sig, {
        maxSupportedTransactionVersion: 0,
      }),
    ).catch(() => null);
    if (tx) txs.push(tx);
  }

  return {
    slot: creation.slot,
    source: "fallback_getTransaction",
    txs,
    partial: true,
    note: "getBlock unavailable (rate-limited / pruned); used per-signature fallback.",
  };
}

// Helper used only by the fallback path; the mint is the caller's input, so in
// practice you pass it through. Kept defensive for standalone use.
async function getMintFromCreation(_c: CreationInfo): Promise<string | null> {
  return null;
}
```

> **In the orchestrator** (`scripts/inspect_mint.ts`) the mint is always known,
> so the fallback simply does `getAllSignatures(mintPubkey)` -> take earliest
> `fallbackDepth` -> `getParsedTransaction` each. The standalone signature above
> keeps the recipe self-contained for the docs.

---

## 5. Step 3: extract the early buyers (`getEarlyBuyers`)

A "buy" is any transaction in the genesis window where a wallet's token balance
for **this mint** increases (post − pre > 0). We read `preTokenBalances` /
`postTokenBalances` (authoritative for SPL deltas) and map account indices to
owners.

```ts
export async function getEarlyBuyers(
  mint: string,
  window: GenesisWindow,
  { maxBuyers = 30 }: { maxBuyers?: number } = {},
): Promise<EarlyBuyer[]> {
  const buyers: EarlyBuyer[] = [];

  window.txs.forEach((tx, txIndex) => {
    const meta = tx.meta;
    if (!meta || meta.err) return;

    const pre = meta.preTokenBalances ?? [];
    const post = meta.postTokenBalances ?? [];

    // index pre balances by accountIndex for this mint
    const preByIdx = new Map<number, number>();
    for (const b of pre) {
      if (b.mint !== mint) continue;
      preByIdx.set(b.accountIndex, Number(b.uiTokenAmount.uiAmount ?? 0));
    }

    for (const b of post) {
      if (b.mint !== mint) continue;
      const owner = b.owner;
      if (!owner) continue;
      const postAmt = Number(b.uiTokenAmount.uiAmount ?? 0);
      const preAmt = preByIdx.get(b.accountIndex) ?? 0;
      const delta = postAmt - preAmt;
      if (delta <= 0) continue; // not a buy / receive

      // best-effort SOL spent: net negative lamport change for fee payer
      const solSpent =
        meta.preBalances && meta.postBalances
          ? meta.preBalances[0] - meta.postBalances[0]
          : null;

      buyers.push({
        wallet: owner,
        signature: tx.transaction.signatures[0],
        slot: window.slot,
        blockTime: tx.blockTime ?? null,
        txIndex,
        tokensReceived: delta,
        solSpent,
        isFirstBuyer: false, // set below
      });
    }
  });

  // de-dupe by wallet keeping the largest single receive, order by txIndex
  const byWallet = new Map<string, EarlyBuyer>();
  for (const b of buyers) {
    const cur = byWallet.get(b.wallet);
    if (!cur || b.tokensReceived > cur.tokensReceived) byWallet.set(b.wallet, b);
  }
  const ordered = [...byWallet.values()]
    .sort((a, b) => a.txIndex - b.txIndex || b.tokensReceived - a.tokensReceived)
    .slice(0, maxBuyers);

  if (ordered[0]) ordered[0].isFirstBuyer = true;
  return ordered;
}
```

---

## 6. Step 4: the reusable forensic helpers

These are imported by `fund_flow_graph.md`, `signals.md`, and the orchestrator.
Each returns one of the typed interfaces from §1.

### 6.1 `getFunder`, first inbound SOL transfer (provenance)

```ts
import { EXCLUDED_PROGRAMS, CEX_HOT_WALLETS } from "./constants"; // see signals.md

export async function getFunder(wallet: string): Promise<FunderTrace> {
  const pk = new PublicKey(wallet);
  const sigs = await getAllSignatures(pk, { maxPages: 5 }).catch(() => []);
  // oldest-first: the first inbound SOL transfer is the funding event
  const ordered = [...sigs].reverse();

  for (const s of ordered) {
    const tx = await withRetry(() =>
      connection.getParsedTransaction(s.signature, {
        maxSupportedTransactionVersion: 0,
      }),
    ).catch(() => null);
    if (!tx?.meta) continue;

    const funder = extractSolSender(tx, wallet);
    if (funder) {
      return {
        wallet,
        funder: funder.from,
        hopCount: 1,
        ultimateSource: funder.from,
        fundedAtSlot: s.slot,
        fundedAtBlockTime: s.blockTime ?? null,
        amountLamports: funder.lamports,
        sourceType: classifyFunder(funder.from),
      };
    }
  }
  return {
    wallet,
    funder: null,
    hopCount: 0,
    ultimateSource: null,
    fundedAtSlot: null,
    fundedAtBlockTime: null,
    amountLamports: null,
    sourceType: "Unknown",
  };
}

/** Find the account that sent SOL TO `wallet` via a System Program transfer. */
function extractSolSender(
  tx: ParsedTransactionWithMeta,
  wallet: string,
): { from: string; lamports: number } | null {
  const instrs = tx.transaction.message.instructions as any[];
  for (const ix of instrs) {
    if (
      ix.program === "system" &&
      ix.parsed?.type === "transfer" &&
      ix.parsed.info?.destination === wallet
    ) {
      return {
        from: ix.parsed.info.source,
        lamports: Number(ix.parsed.info.lamports ?? 0),
      };
    }
  }
  return null;
}

function classifyFunder(addr: string): SourceType {
  if (CEX_HOT_WALLETS.has(addr)) return "CEX_Hot_Wallet";
  if (EXCLUDED_PROGRAMS.has(addr)) return "Known_Protocol";
  return "Unknown"; // upgraded to Fresh_Wallet by getWalletAge in the graph step
}
```

> Multi-hop tracing (following `funder` -> its own funder, detecting peel chains
> and fan-out) is built on top of `getFunder` in
> [fund_flow_graph.md](./fund_flow_graph.md).

### 6.2 `getWalletAge`, ontogeny / freshness

```ts
export async function getWalletAge(
  wallet: string,
  launchBlockTime: number | null,
): Promise<WalletAge> {
  const pk = new PublicKey(wallet);
  const sigs = await getAllSignatures(pk, { maxPages: 5 }).catch(() => []);
  if (sigs.length === 0) {
    return {
      wallet, firstSignature: null, firstSeenSlot: null,
      firstSeenBlockTime: null, ageSeconds: null, totalSignatures: 0,
      isFreshlyMinted: false,
    };
  }
  const oldest = sigs[sigs.length - 1];
  const firstSeen = oldest.blockTime ?? null;
  const ageSeconds =
    launchBlockTime != null && firstSeen != null
      ? launchBlockTime - firstSeen
      : null;
  // freshly minted: created within ~1h before launch AND few lifetime sigs
  const isFreshlyMinted =
    ageSeconds != null && ageSeconds >= 0 && ageSeconds < 3600 && sigs.length < 25;
  return {
    wallet,
    firstSignature: oldest.signature,
    firstSeenSlot: oldest.slot,
    firstSeenBlockTime: firstSeen,
    ageSeconds,
    totalSignatures: sigs.length,
    isFreshlyMinted,
  };
}
```

### 6.3 `getComputeBudget`, software fingerprint inputs

```ts
import { createHash } from "node:crypto";

export function getComputeBudget(
  tx: ParsedTransactionWithMeta,
): ComputeFingerprint {
  const sig = tx.transaction.signatures[0];
  const instrs = tx.transaction.message.instructions as any[];
  let cuLimit: number | null = null;
  let cuPrice: number | null = null;
  const programIdSequence: string[] = [];

  for (const ix of instrs) {
    const pid = String(ix.programId ?? ix.program ?? "");
    programIdSequence.push(pid);
    if (pid === COMPUTE_BUDGET_PROGRAM || ix.program === "computeBudget") {
      const t = ix.parsed?.type ?? "";
      if (t === "setComputeUnitLimit")
        cuLimit = Number(ix.parsed.info?.units ?? null);
      if (t === "setComputeUnitPrice")
        cuPrice = Number(ix.parsed.info?.microLamports ?? null);
    }
  }

  // Structural shape hash: ordered program ids + cu limit + cu price.
  const shape = JSON.stringify({ programIdSequence, cuLimit, cuPrice });
  const fingerprintHash = createHash("sha256").update(shape).digest("hex").slice(0, 16);

  return {
    signature: sig,
    computeUnitLimit: cuLimit,
    computeUnitPriceMicroLamports: cuPrice,
    instructionCount: instrs.length,
    programIdSequence,
    fingerprintHash,
  };
}
```

### 6.4 `getJitoTip`, atomic-bundle evidence

```ts
export function getJitoTip(tx: ParsedTransactionWithMeta): JitoTipInfo {
  const sig = tx.transaction.signatures[0];
  const instrs = tx.transaction.message.instructions as any[];
  for (const ix of instrs) {
    if (
      ix.program === "system" &&
      ix.parsed?.type === "transfer" &&
      JITO_TIP_ACCOUNTS.has(ix.parsed.info?.destination)
    ) {
      return {
        signature: sig,
        hasJitoTip: true,
        tipAccount: ix.parsed.info.destination,
        tipLamports: Number(ix.parsed.info.lamports ?? 0),
      };
    }
  }
  return { signature: sig, hasJitoTip: false, tipAccount: null, tipLamports: null };
}
```

### 6.5 Token supply + metadata (for concentration math)

```ts
export async function getCirculatingSupply(mint: string): Promise<number | null> {
  const res = await withRetry(() =>
    connection.getTokenSupply(new PublicKey(mint)),
  ).catch(() => null);
  return res ? Number(res.value.uiAmount ?? 0) : null;
}
```

---

## 7. Gotchas (do not skip)

- **Always pass `maxSupportedTransactionVersion: 0`.** Omitting it throws on any
  block/tx that contains a versioned (v0) transaction, which is nearly all
  modern launches.
- **Owners come from token balances, not account keys.** A wallet's *token
  account* is a PDA; the human owner is `tokenBalance.owner`. Cluster on the
  owner, never the token account address.
- **`getSignaturesForAddress` is newest-first and capped at 1000.** The creation
  tx is at the *tail*, reverse, then take the first non-error entry.
- **The fallback is lossy.** When `GenesisWindow.source === "fallback_getTransaction"`
  set `partial: true` on the final `ForensicVerdict`; lower confidence and say so
  in the reasoning chain.
- **Rate limits compound across helpers.** `getFunder` + `getWalletAge` each
  enumerate signatures per wallet, for 30 buyers that is many calls. Cap buyers
  (default 30), use `withRetry`, and prefer an archival RPC for the demo.
- **Token-2022 mints exist.** Check both `TOKEN_PROGRAM` and `TOKEN_2022_PROGRAM`
  when interpreting token instructions; balance deltas via
  `pre/postTokenBalances` work for both.

Next: with `EarlyBuyer[]` + the helpers in hand, follow
[investigation_playbook.md](./investigation_playbook.md) to decide how deep to
go, then [fund_flow_graph.md](./fund_flow_graph.md) to resolve entities.
