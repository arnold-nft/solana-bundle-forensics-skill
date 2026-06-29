#!/usr/bin/env -S npx tsx
/**
 * inspect_mint.ts: Solana Launch Block and Bundle Forensics (runnable entry point)
 *
 * Self-contained orchestrator that runs the full tiered pipeline described in the
 * skill (SKILL.md -> rpc_client.md -> investigation_playbook.md ->
 * fund_flow_graph.md -> signals.md -> scoring.md) and prints one typed
 * `ForensicVerdict` JSON object per mint. This is the function an MCP server wraps
 * as the `inspect_mint_security` tool.
 *
 * Usage:
 *   export SOLANA_RPC_URL="https://<archival-rpc>"     # Helius/QuickNode free tier
 *   npx tsx inspect_mint.ts <MINT> [<MINT> ...]        # one or many mints
 *   npx tsx inspect_mint.ts --file examples/mints.json # batch from a file
 *   npx tsx inspect_mint.ts <MINT> --pretty            # human dashboard instead of JSON
 *
 * Only dependency: @solana/web3.js v1.
 */

import {
  Connection,
  PublicKey,
  clusterApiUrl,
  type ConfirmedSignatureInfo,
  type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMPUTE_BUDGET_PROGRAM,
  TOKEN_2022_PROGRAM,
  METAPLEX_METADATA_PROGRAM,
  JITO_TIP_ACCOUNTS,
  EXCLUDED_PROGRAMS,
  CEX_HOT_WALLETS,
} from "./constants";

// ===========================================================================
// Types (the data contract, mirrors rpc_client.md section 1)
// ===========================================================================
type SourceType =
  | "CEX_Hot_Wallet"
  | "Fresh_Wallet"
  | "Bridge"
  | "Known_Protocol"
  | "Unknown";
// Verdicts are technical launch-integrity labels, deliberately NOT "safe/unsafe".
// A clean launch is not a guarantee of safety (authorities, honeypots, LP risk).
export type Verdict = "CLEAN_LAUNCH" | "SUSPICIOUS_LAUNCH" | "MALICIOUS_BUNDLED";

export interface EarlyBuyer {
  wallet: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  txIndex: number;
  tokensReceived: number;
  solSpent: number | null;
  feePayer: string | null; // accountKeys[0] of the buy tx. A shared payer means one operator.
  isFirstBuyer: boolean;
}
export interface FunderTrace {
  wallet: string;
  funder: string | null;
  hopCount: number;
  ultimateSource: string | null;
  fundedAtSlot: number | null;
  fundedAtBlockTime: number | null;
  amountLamports: number | null;
  sourceType: SourceType;
}
export interface WalletAge {
  wallet: string;
  ageSeconds: number | null;
  totalSignatures: number;
  isFreshlyMinted: boolean;
}
export interface EntityCluster {
  entityId: string;
  wallets: string[];
  sharedFunder: string | null;
  sourceType: SourceType;
  combinedTokens: number;
  supplyPct: number;
  isExcludedBenign: boolean;
}
export interface ForensicVerdict {
  mint: string;
  tokenName: string | null;
  tokenSymbol: string | null;
  verdict: Verdict;
  riskScore: number;
  confidence: number;
  creationSignature: string | null;
  creationSlot: number | null;
  earlyBuyerCount: number;
  coordinatedEntities: number;
  insiderSupplyPct: number;
  giniCoefficient: number | null;
  hhi: number | null;
  jitoBundleDetected: boolean;
  sharedFunderDetected: boolean;
  softwareFingerprintMatches: number;
  topHolderPct: number | null;     // current largest single holder (incl. pools)
  top10HolderPct: number | null;   // current top-10 holder concentration
  dumpDetected: boolean;           // a coordinated cluster has already sold out
  mintAuthorityActive: boolean;    // dev can still mint more supply
  freezeAuthorityActive: boolean;  // dev can still freeze holder accounts
  outOfScope: boolean;             // not a fresh launch; engine declined to judge
  reasoning: string[];
  partial: boolean;
  errors: string[];
  generatedAtSlot: number | null;
}

// ===========================================================================
// Constants
// ===========================================================================
// Resolve the RPC endpoint. Priority: --rpc <url> flag > SOLANA_RPC_URL env >
// public mainnet-beta (rate-limited fallback). The flag avoids cross-shell
// env-var confusion (bash `export` vs PowerShell `$env:`), the #1 cause of 429s.
function resolveRpcUrl(): string {
  const argv = process.argv;
  const i = argv.indexOf("--rpc");
  if (i !== -1 && argv[i + 1]) return argv[i + 1].trim();
  return process.env.SOLANA_RPC_URL?.trim() || clusterApiUrl("mainnet-beta");
}
const RPC_URL = resolveRpcUrl();
const IS_PUBLIC_DEFAULT = RPC_URL === clusterApiUrl("mainnet-beta");
// disableRetryOnRateLimit: let OUR withRetry() own backoff (quiet, exponential)
// instead of web3.js's noisy built-in "Retrying after 500ms" loop.
// `let` so a host (such as the Solana Agent Kit) can inject its own Connection
// via inspectMintSecurityInternal(). The CLI and MCP server use this default.
let connection = new Connection(RPC_URL, {
  commitment: "confirmed",
  disableRetryOnRateLimit: true,
});

// Bound the genesis hunt so a blue-chip (millions of sigs) on a rate-limited
// public node cannot spiral. Fresh launches finish in 1 page. High volume mints
// stop at the cap and are flagged partial. Override with SOLANA_MAX_SIG_PAGES.
const MAX_SIG_PAGES = Math.max(1, Number(process.env.SOLANA_MAX_SIG_PAGES) || 12);

// The early-buyer window is the first N transactions on the mint, chronologically.
// This captures the launch's early buys across the first seconds and minutes (not
// just one block), which is what reveals a coordinated multi-wallet bundle.
const WINDOW_TX_DEPTH = Math.max(10, Number(process.env.SOLANA_WINDOW_TX_DEPTH) || 60);
// Funder tracing depth in hops (defeats peel chains). Each hop costs RPC calls.
const MAX_FUNDER_HOPS = Math.max(1, Number(process.env.SOLANA_MAX_FUNDER_HOPS) || 2);

// Tunable weights (sum of maxima = 100). See scoring.md.
const WEIGHTS = {
  sharedFunding: 30,
  jitoBundle: 25,
  concentration: 20,
  fingerprint: 12,
  freshness: 8,
  temporal: 5,
};
const BANDS = { warning: 35, malicious: 65 };

// ===========================================================================
// Low-level helpers
// ===========================================================================
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

async function withRetry<T>(fn: () => Promise<T>, tries = 5, baseMs = 400): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message ?? err);
      const retryable = /429|Too Many Requests|rate|ETIMEDOUT|503/i.test(msg);
      if (!retryable || i === tries - 1) break;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i + Math.floor(baseMs * Math.random())));
    }
  }
  throw lastErr;
}

async function getAllSignatures(address: PublicKey, maxPages = MAX_SIG_PAGES): Promise<ConfirmedSignatureInfo[]> {
  const all: ConfirmedSignatureInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const batch = await withRetry(() => connection.getSignaturesForAddress(address, { limit: 1000, before }));
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 1000) break;
    before = batch[batch.length - 1].signature;
  }
  return all;
}

interface CreationInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
  approximate: boolean; // true => high-volume mint, genesis not truly reached
}
async function getCreationTx(mint: string): Promise<CreationInfo | null> {
  const sigs = await getAllSignatures(new PublicKey(mint));
  if (sigs.length === 0) return null;
  // If we filled every page, this is a high-volume mint and the "oldest" sig we
  // found is NOT true genesis, so flag it and mark the verdict partial.
  const approximate = sigs.length >= MAX_SIG_PAGES * 1000;
  if (approximate) {
    console.error(
      `⚠ High-volume mint (>${MAX_SIG_PAGES * 1000} sigs): true genesis not reached. ` +
        `This tool targets FRESH launches; for blue-chips use an archival RPC and raise SOLANA_MAX_SIG_PAGES.`,
    );
  }
  const oldest = [...sigs].reverse().find((s) => !s.err) ?? sigs[sigs.length - 1];
  return { signature: oldest.signature, slot: oldest.slot, blockTime: oldest.blockTime ?? null, approximate };
}

/** Does this transaction touch the target mint (appears in its token balances)? */
function txTouchesMint(tx: ParsedTransactionWithMeta, mint: string): boolean {
  const meta = tx.meta;
  if (!meta) return false;
  const all = [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])];
  return all.some((b) => b.mint === mint);
}

interface GenesisWindow {
  slot: number;
  source: "mint_signatures";
  txs: ParsedTransactionWithMeta[];
  partial: boolean;
}
async function getGenesisWindow(
  mint: string,
  creation: CreationInfo,
  depth = WINDOW_TX_DEPTH,
): Promise<GenesisWindow> {
  // The early-buyer set is the first `depth` transactions on the mint, in
  // chronological order. A bundler's buys land across the first seconds and
  // minutes of the launch, not all in one block, so scanning the mint's earliest
  // transactions captures the full early-buyer set. Each parsed tx keeps its slot
  // for same-slot atomicity checks.
  const mintSigs = await getAllSignatures(new PublicKey(mint)).catch(() => [] as ConfirmedSignatureInfo[]);
  const earliest = [...mintSigs].reverse().slice(0, depth);
  const txs: ParsedTransactionWithMeta[] = [];
  for (const s of earliest) {
    const tx = await withRetry(() =>
      connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }),
    ).catch(() => null);
    if (tx) txs.push(tx);
  }
  return { slot: creation.slot, source: "mint_signatures", txs, partial: txs.length === 0 };
}

// A real user wallet sits on the ed25519 curve and is not a known program or CEX.
// Bonding curves, AMM pools, and program vaults are off-curve PDAs. They must never
// be counted as buyers, or the curve (which receives the full mint supply) shows up
// as a phantom insider holding ~100% and breaks the concentration math.
function isRealWallet(owner: string): boolean {
  if (EXCLUDED_PROGRAMS.has(owner) || CEX_HOT_WALLETS.has(owner)) return false;
  try {
    return PublicKey.isOnCurve(new PublicKey(owner).toBytes());
  } catch {
    return false;
  }
}

function getEarlyBuyers(mint: string, window: GenesisWindow, maxBuyers = 30): EarlyBuyer[] {
  const buyers: EarlyBuyer[] = [];
  window.txs.forEach((tx, txIndex) => {
    const meta = tx.meta;
    if (!meta || meta.err) return;
    const pre = meta.preTokenBalances ?? [];
    const post = meta.postTokenBalances ?? [];
    const preByIdx = new Map<number, number>();
    for (const b of pre) if (b.mint === mint) preByIdx.set(b.accountIndex, Number(b.uiTokenAmount.uiAmount ?? 0));
    const keys0 = (tx.transaction.message.accountKeys as any[])?.[0];
    const feePayer = keys0 ? (typeof keys0 === "string" ? keys0 : keys0.pubkey?.toString?.() ?? null) : null;
    for (const b of post) {
      if (b.mint !== mint || !b.owner || !isRealWallet(b.owner)) continue;
      const delta = Number(b.uiTokenAmount.uiAmount ?? 0) - (preByIdx.get(b.accountIndex) ?? 0);
      if (delta <= 0) continue;
      const solSpent =
        meta.preBalances && meta.postBalances ? meta.preBalances[0] - meta.postBalances[0] : null;
      buyers.push({
        wallet: b.owner,
        signature: tx.transaction.signatures[0],
        slot: tx.slot ?? window.slot,
        blockTime: tx.blockTime ?? null,
        txIndex,
        tokensReceived: delta,
        solSpent,
        feePayer,
        isFirstBuyer: false,
      });
    }
  });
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

async function getCirculatingSupply(mint: string): Promise<number | null> {
  const res = await withRetry(() => connection.getTokenSupply(new PublicKey(mint))).catch(() => null);
  return res ? Number(res.value.uiAmount ?? 0) : null;
}

// Reads the SPL mint account to see whether the mint and freeze authorities have
// been revoked. An active mint authority lets the dev inflate supply; an active
// freeze authority lets the dev freeze any holder (a honeypot vector). A clean
// launch with live authorities is still risky, so we surface this regardless of
// the bundling verdict.
async function getAuthorityStatus(
  mint: string,
): Promise<{ mintAuthorityActive: boolean; freezeAuthorityActive: boolean }> {
  const res = await withRetry(() => connection.getParsedAccountInfo(new PublicKey(mint))).catch(() => null);
  const info = (res?.value?.data as any)?.parsed?.info;
  if (!info) return { mintAuthorityActive: false, freezeAuthorityActive: false };
  return {
    mintAuthorityActive: Boolean(info.mintAuthority),
    freezeAuthorityActive: Boolean(info.freezeAuthority),
  };
}

// Reads a borsh string (u32 little-endian length, then utf8 bytes) at a moving
// cursor, trimming the null padding that token metadata commonly carries.
function readBorshString(data: Buffer, start: number): { value: string; next: number } {
  const len = data.readUInt32LE(start);
  const from = start + 4;
  const value = data.subarray(from, from + len).toString("utf8").replace(/\0/g, "").trim();
  return { value, next: from + len };
}

// Resolves the token name and symbol. Tries the Metaplex metadata PDA first
// (covers the vast majority of SPL launches, including pump.fun), then falls
// back to the Token 2022 metadata extension stored inside the mint account.
async function getTokenMetadata(mint: string): Promise<{ name: string | null; symbol: string | null }> {
  const mintPk = new PublicKey(mint);

  // Path 1: Metaplex Token Metadata PDA.
  try {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), METAPLEX_METADATA_PROGRAM.toBuffer(), mintPk.toBuffer()],
      METAPLEX_METADATA_PROGRAM,
    );
    const acct = await withRetry(() => connection.getAccountInfo(pda)).catch(() => null);
    if (acct?.data) {
      const data = acct.data as Buffer;
      // Layout: key(1), updateAuthority(32), mint(32), then name and symbol.
      const name = readBorshString(data, 1 + 32 + 32);
      const symbol = readBorshString(data, name.next);
      if (name.value || symbol.value) return { name: name.value || null, symbol: symbol.value || null };
    }
  } catch {
    /* fall through to Token 2022 */
  }

  // Path 2: Token 2022 metadata extension embedded in the mint account.
  try {
    const acct = await withRetry(() => connection.getAccountInfo(mintPk)).catch(() => null);
    if (acct && acct.owner?.toBase58() === TOKEN_2022_PROGRAM && acct.data) {
      const data = acct.data as Buffer;
      // Extensions are a TLV list that begins at byte 166 for a 2022 mint.
      let p = 166;
      while (p + 4 <= data.length) {
        const type = data.readUInt16LE(p);
        const len = data.readUInt16LE(p + 2);
        const valueStart = p + 4;
        if (type === 19) {
          // TokenMetadata value: updateAuthority(32), mint(32), then name, symbol.
          const name = readBorshString(data, valueStart + 32 + 32);
          const symbol = readBorshString(data, name.next);
          return { name: name.value || null, symbol: symbol.value || null };
        }
        p = valueStart + len;
      }
    }
  } catch {
    /* best effort */
  }

  return { name: null, symbol: null };
}

// Current holder concentration via getTokenLargestAccounts. Resolves the owner
// of each top token account and drops anything that is not a real user wallet
// (bonding curve, AMM or CLMM pool vault, router, program PDA). Those owners are
// off the ed25519 curve or sit in the exclusion set, so the reported percentages
// reflect actual holders rather than protocol plumbing.
async function getTopHolders(
  mint: string,
  supply: number | null,
): Promise<{ topHolderPct: number | null; top10HolderPct: number | null }> {
  if (!supply || supply <= 0) return { topHolderPct: null, top10HolderPct: null };
  const res = await withRetry(() => connection.getTokenLargestAccounts(new PublicKey(mint))).catch(() => null);
  if (!res?.value?.length) return { topHolderPct: null, top10HolderPct: null };

  // Resolve owners for the largest token accounts in one batch.
  const accountPks = res.value.slice(0, 20).map((a) => a.address);
  const owners = await withRetry(() => connection.getMultipleParsedAccounts(accountPks))
    .then((r) => r.value)
    .catch(() => null);

  const realHolderAmounts: number[] = [];
  res.value.slice(0, 20).forEach((a, i) => {
    const amount = Number(a.uiAmount ?? 0);
    if (amount <= 0) return;
    const parsed = owners?.[i]?.data as any;
    const owner: string | undefined = parsed?.parsed?.info?.owner;
    if (owner) {
      const isProtocol = EXCLUDED_PROGRAMS.has(owner) || CEX_HOT_WALLETS.has(owner);
      let onCurve = true;
      try {
        onCurve = PublicKey.isOnCurve(new PublicKey(owner).toBytes());
      } catch {
        onCurve = true;
      }
      if (isProtocol || !onCurve) return; // skip vault / pool / program PDA
    }
    realHolderAmounts.push(amount);
  });

  // Fall back to raw amounts if owner resolution failed entirely.
  const amounts = (realHolderAmounts.length ? realHolderAmounts : res.value.map((a) => Number(a.uiAmount ?? 0)))
    .sort((x, y) => y - x);
  const top1 = amounts[0] ?? 0;
  const top10 = amounts.slice(0, 10).reduce((s, x) => s + x, 0);
  return {
    topHolderPct: Number(((top1 / supply) * 100).toFixed(2)),
    top10HolderPct: Number(((top10 / supply) * 100).toFixed(2)),
  };
}

/** Current SPL balance a wallet holds of `mint` (sum across its token accounts). */
async function getCurrentTokenBalance(owner: string, mint: string): Promise<number | null> {
  const res = await withRetry(() =>
    connection.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) }),
  ).catch(() => null);
  if (!res) return null;
  let sum = 0;
  for (const a of res.value) {
    const amt = (a.account.data as any)?.parsed?.info?.tokenAmount?.uiAmount;
    sum += Number(amt ?? 0);
  }
  return sum;
}

function extractSolSender(tx: ParsedTransactionWithMeta, wallet: string): { from: string; lamports: number } | null {
  const instrs = (tx.transaction.message.instructions as any[]) ?? [];
  for (const ix of instrs) {
    if (ix.program === "system" && ix.parsed?.type === "transfer" && ix.parsed.info?.destination === wallet) {
      return { from: ix.parsed.info.source, lamports: Number(ix.parsed.info.lamports ?? 0) };
    }
  }
  return null;
}

/**
 * Balance-delta funder detection: find who funded `wallet` in this tx by SOL
 * balance change, regardless of whether it was a plain transfer or routed
 * through a program / inner instruction. The account that LOST the most SOL
 * while `wallet` GAINED is the funder. This is what catches real bundles that
 * a top-level-transfer-only check misses.
 */
function extractFunderByBalance(
  tx: ParsedTransactionWithMeta,
  wallet: string,
): { from: string; lamports: number } | null {
  const meta = tx.meta;
  if (!meta?.preBalances || !meta?.postBalances) return null;
  const keys = (tx.transaction.message.accountKeys as any[]).map((k) =>
    typeof k === "string" ? k : k.pubkey?.toString?.() ?? String(k.pubkey),
  );
  const wi = keys.indexOf(wallet);
  if (wi === -1) return null;
  const gain = meta.postBalances[wi] - meta.preBalances[wi];
  if (gain <= 0) return null; // wallet didn't receive SOL here
  let bestFrom: string | null = null;
  let bestLoss = 0;
  for (let i = 0; i < keys.length; i++) {
    if (i === wi) continue;
    // Skip infrastructure (bonding curve, AMM pool, router). The biggest SOL
    // loser in a buy tx is often the curve, not the human master funder.
    if (EXCLUDED_PROGRAMS.has(keys[i])) continue;
    const loss = meta.preBalances[i] - meta.postBalances[i];
    if (loss > bestLoss) { bestLoss = loss; bestFrom = keys[i]; }
  }
  return bestFrom && bestLoss > 0 ? { from: bestFrom, lamports: gain } : null;
}

function classifyFunder(addr: string): SourceType {
  if (CEX_HOT_WALLETS.has(addr)) return "CEX_Hot_Wallet";
  if (EXCLUDED_PROGRAMS.has(addr)) return "Known_Protocol";
  return "Unknown";
}

async function getFunder(wallet: string): Promise<FunderTrace> {
  const empty: FunderTrace = {
    wallet, funder: null, hopCount: 0, ultimateSource: null,
    fundedAtSlot: null, fundedAtBlockTime: null, amountLamports: null, sourceType: "Unknown",
  };
  // NOTE: do NOT swallow errors here. A hard RPC failure must propagate so the
  // caller can mark the result partial, instead of silently looking like "no
  // funder", which previously caused the verdict to flip between runs.
  const sigs = await getAllSignatures(new PublicKey(wallet), 2);
  if (sigs.length === 0) return empty; // genuinely no history (resolved, no funder)
  // Funding happens at the wallet's birth, so inspect the OLDEST few txs first.
  const oldestFirst = [...sigs].reverse().slice(0, 4);
  for (const s of oldestFirst) {
    const tx = await withRetry(() =>
      connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }),
    ).catch(() => null);
    if (!tx?.meta) continue;
    // Prefer an explicit transfer, otherwise use the balance delta (catches routed funding).
    const sender = extractSolSender(tx, wallet) ?? extractFunderByBalance(tx, wallet);
    if (sender && sender.from !== wallet) {
      return {
        wallet, funder: sender.from, hopCount: 1, ultimateSource: sender.from,
        fundedAtSlot: s.slot, fundedAtBlockTime: s.blockTime ?? null,
        amountLamports: sender.lamports, sourceType: classifyFunder(sender.from),
      };
    }
  }
  return empty;
}

/**
 * Multi-hop funder tracing: follow funder -> its funder -> ... up to MAX_FUNDER_HOPS,
 * defeating peel chains (master -> temp wallet -> sniper). Stops at a benign
 * protocol or a CEX (that IS the ultimate source).
 */
async function traceToSource(wallet: string, maxHops = MAX_FUNDER_HOPS): Promise<FunderTrace> {
  const empty: FunderTrace = {
    wallet, funder: null, hopCount: 0, ultimateSource: null,
    fundedAtSlot: null, fundedAtBlockTime: null, amountLamports: null, sourceType: "Unknown",
  };
  let current = wallet;
  let hop = 0;
  let last: FunderTrace | null = null;
  const seen = new Set<string>([wallet]);
  while (hop < maxHops) {
    let t: FunderTrace;
    try {
      t = await getFunder(current);
    } catch (e) {
      if (last) break; // later-hop failure: keep what we already traced
      throw e; // first-hop RPC failure: propagate so caller marks partial
    }
    if (!t.funder) break;
    last = t;
    hop++;
    if (t.sourceType === "Known_Protocol" || t.sourceType === "CEX_Hot_Wallet")
      return { ...t, wallet, hopCount: hop, ultimateSource: t.funder };
    if (seen.has(t.funder)) break; // cycle guard
    seen.add(t.funder);
    current = t.funder;
  }
  return last ? { ...last, wallet, hopCount: hop, ultimateSource: current } : empty;
}

async function getWalletAge(wallet: string, launchBlockTime: number | null): Promise<WalletAge> {
  const sigs = await getAllSignatures(new PublicKey(wallet), 2).catch(() => []);
  if (sigs.length === 0) return { wallet, ageSeconds: null, totalSignatures: 0, isFreshlyMinted: false };
  const firstSeen = sigs[sigs.length - 1].blockTime ?? null;
  const ageSeconds = launchBlockTime != null && firstSeen != null ? launchBlockTime - firstSeen : null;
  const isFreshlyMinted = ageSeconds != null && ageSeconds >= 0 && ageSeconds < 3600 && sigs.length < 25;
  return { wallet, ageSeconds, totalSignatures: sigs.length, isFreshlyMinted };
}

function getComputeFingerprint(tx: ParsedTransactionWithMeta) {
  const instrs = (tx.transaction.message.instructions as any[]) ?? [];
  let cuLimit: number | null = null;
  let cuPrice: number | null = null;
  const programIdSequence: string[] = [];
  for (const ix of instrs) {
    const pid = String(ix.programId ?? ix.program ?? "");
    programIdSequence.push(pid);
    if (pid === COMPUTE_BUDGET_PROGRAM || ix.program === "computeBudget") {
      const t = ix.parsed?.type ?? "";
      if (t === "setComputeUnitLimit") cuLimit = Number(ix.parsed.info?.units ?? null);
      if (t === "setComputeUnitPrice") cuPrice = Number(ix.parsed.info?.microLamports ?? null);
    }
  }
  const shape = JSON.stringify({ programIdSequence, cuLimit, cuPrice });
  const fingerprintHash = createHash("sha256").update(shape).digest("hex").slice(0, 16);
  // Distinctive = the buyer set custom compute budget. Without it, the fingerprint
  // is just the platform's default instruction shape, which every pump.fun buyer
  // shares, so it is not evidence of a shared bot.
  const distinctive = cuLimit != null || cuPrice != null;
  return {
    signature: tx.transaction.signatures[0],
    computeUnitLimit: cuLimit,
    computeUnitPriceMicroLamports: cuPrice,
    fingerprintHash,
    distinctive,
  };
}

function getJitoTip(tx: ParsedTransactionWithMeta) {
  const instrs = (tx.transaction.message.instructions as any[]) ?? [];
  for (const ix of instrs) {
    if (ix.program === "system" && ix.parsed?.type === "transfer" && JITO_TIP_ACCOUNTS.has(ix.parsed.info?.destination)) {
      return { hasJitoTip: true, tipAccount: ix.parsed.info.destination as string, tipLamports: Number(ix.parsed.info.lamports ?? 0) };
    }
  }
  return { hasJitoTip: false, tipAccount: null as string | null, tipLamports: null as number | null };
}

// ===========================================================================
// Signals (signals.md)
// ===========================================================================
function jitoAtomicitySignal(mintTxs: ParsedTransactionWithMeta[], creationSlot: number) {
  // Only consider the mint's OWN buy transactions, never the whole block.
  const tips = mintTxs.map(getJitoTip).filter((t) => t.hasJitoTip);
  // Atomic run = the most mint transactions packed into a single slot. Many buys
  // landing in one slot is the on-chain shape of an atomic bundle.
  const bySlot = new Map<number, number>();
  for (const tx of mintTxs) {
    const sl = tx.slot ?? 0;
    bySlot.set(sl, (bySlot.get(sl) ?? 0) + 1);
  }
  const atomicRun = Math.max(0, ...bySlot.values());
  const score = clamp01(0.6 * (tips.length >= 1 ? 1 : 0) + 0.4 * Math.min(atomicRun / 5, 1));
  return {
    score, tipCount: tips.length, atomicRun,
    evidence: tips.length
      ? `${tips.length} mint buy(s) tipped Jito (${tips[0].tipAccount}); atomic run of ${atomicRun} in slot ${creationSlot}.`
      : `No Jito tip among mint buys; atomic run ${atomicRun}.`,
  };
}

function softwareFingerprintSignal(txs: ParsedTransactionWithMeta[]) {
  // Only DISTINCTIVE fingerprints count. The shared pump.fun default shape is not a
  // bot signature; every organic buyer has it. A real bundler sets custom compute
  // budgets, which is what makes its transactions identifiable across wallets.
  const fps = txs.map(getComputeFingerprint).filter((f) => f.distinctive);
  const total = fps.length;
  if (total < 2) {
    return { score: 0, matches: 0, fingerprintHash: "", evidence: "No distinctive bot fingerprint (buys use the platform default)." };
  }
  const groups = new Map<string, typeof fps>();
  for (const f of fps) {
    if (!groups.has(f.fingerprintHash)) groups.set(f.fingerprintHash, []);
    groups.get(f.fingerprintHash)!.push(f);
  }
  let maxHash = "", maxGroup = 0;
  for (const [h, g] of groups) if (g.length > maxGroup) (maxGroup = g.length), (maxHash = h);
  const score = clamp01((maxGroup - 1) / Math.max(total - 1, 1));
  const sample = fps.find((f) => f.fingerprintHash === maxHash);
  return {
    score, matches: maxGroup, fingerprintHash: maxHash,
    evidence: maxGroup > 1
      ? `${maxGroup} buys share a distinctive tx fingerprint ${maxHash} (CU limit ${sample?.computeUnitLimit}, priority ${sample?.computeUnitPriceMicroLamports} microlamports), indicating the same software.`
      : `No shared distinctive transaction fingerprint.`,
  };
}

function freshnessSignal(buyers: EarlyBuyer[], ages: Map<string, WalletAge>) {
  let fresh = 0, total = 0, freshCount = 0;
  for (const b of buyers) {
    total += b.tokensReceived;
    if (ages.get(b.wallet)?.isFreshlyMinted) { fresh += b.tokensReceived; freshCount++; }
  }
  const score = total > 0 ? fresh / total : 0;
  return {
    score, freshWalletCount: freshCount,
    evidence: freshCount > 0
      ? `${freshCount}/${buyers.length} top buyers freshly minted (<1h before launch), holding ${(score * 100).toFixed(1)}% of early supply.`
      : `No freshly-minted wallets among top buyers.`,
  };
}

function temporalSignal(buyers: EarlyBuyer[]) {
  if (buyers.length < 3) return { score: 0, cv: null as number | null, evidence: "Too few buys for temporal analysis." };
  const ts = [...buyers]
    .sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0) || a.txIndex - b.txIndex)
    .map((b, i) => (b.blockTime ?? 0) + b.txIndex * 1e-3 + i * 1e-6);
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  const variance = gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
  const score = clamp01(1 - cv);
  return {
    score, cv,
    evidence: `Inter-buy gap CV=${cv.toFixed(3)} (low => machine-regular). ${score > 0.6 ? "Abnormally synchronized." : "Within organic range."}`,
  };
}

// ===========================================================================
// Entity resolution (fund_flow_graph.md)
// ===========================================================================
class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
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

function isExcludedBenign(addr: string | null, sourceType: SourceType): boolean {
  if (sourceType === "Known_Protocol") return true;
  if (!addr) return false;
  return EXCLUDED_PROGRAMS.has(addr);
}

export function clusterByFunder(
  buyers: EarlyBuyer[],
  traces: FunderTrace[],
  ages: Map<string, WalletAge>,
  supply: number | null,
): EntityCluster[] {
  const uf = new UnionFind();
  const traceByWallet = new Map(traces.map((t) => [t.wallet, t]));
  for (const b of buyers) uf.find(b.wallet);

  // (a) union wallets sharing a funding source (ultimate funder). Exclude
  // protocol infra AND CEX hot wallets: exchanges fund millions of unrelated
  // users, so a shared CEX withdrawal is NOT evidence of one operator.
  const bySource = new Map<string, string[]>();
  for (const t of traces) {
    const src = t.ultimateSource ?? t.funder;
    if (!src || EXCLUDED_PROGRAMS.has(src) || CEX_HOT_WALLETS.has(src)) continue;
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src)!.push(t.wallet);
  }
  for (const [, wallets] of bySource) for (let i = 1; i < wallets.length; i++) uf.union(wallets[0], wallets[i]);

  // (b) union wallets whose buys share a FEE PAYER that isn't the buyer itself.
  // One account paying for many buys is a single operator (a bundle signature).
  const byPayer = new Map<string, string[]>();
  for (const b of buyers) {
    const fp = b.feePayer;
    if (!fp || EXCLUDED_PROGRAMS.has(fp)) continue;
    if (fp === b.wallet) continue; // self-paid: no link
    if (!byPayer.has(fp)) byPayer.set(fp, []);
    byPayer.get(fp)!.push(b.wallet);
  }
  for (const [, wallets] of byPayer) for (let i = 1; i < wallets.length; i++) uf.union(wallets[0], wallets[i]);
  const sharedPayers = new Map([...byPayer].filter(([, w]) => w.length > 1));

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
    const memberWallets = new Set(wallets);

    // Robustly derive the shared link across ALL members (not just members[0],
    // which was fragile when one wallet's funder failed to resolve). Prefer the
    // most common funding source, falling back to the most common external fee payer.
    const srcCounts = new Map<string, number>();
    for (const m of members) {
      const src = traceByWallet.get(m.wallet)?.ultimateSource;
      if (src && !EXCLUDED_PROGRAMS.has(src) && !CEX_HOT_WALLETS.has(src))
        srcCounts.set(src, (srcCounts.get(src) ?? 0) + 1);
    }
    const topSource = [...srcCounts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const payerCounts = new Map<string, number>();
    for (const m of members)
      if (m.feePayer && !memberWallets.has(m.feePayer) && !EXCLUDED_PROGRAMS.has(m.feePayer))
        payerCounts.set(m.feePayer, (payerCounts.get(m.feePayer) ?? 0) + 1);
    const topPayer = [...payerCounts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const sharedFunder = topSource ?? topPayer;

    // sourceType: prefer a member whose source matches, else the freshness heuristic.
    let sourceType: SourceType =
      members.map((m) => traceByWallet.get(m.wallet)?.sourceType).find((t) => t && t !== "Unknown") ?? "Unknown";
    if (sourceType === "Unknown") {
      const fresh = members.filter((m) => ages.get(m.wallet)?.isFreshlyMinted).length;
      if (fresh >= Math.max(1, Math.ceil(members.length / 2))) sourceType = "Fresh_Wallet";
    }
    // Clamp to 100: a supply snapshot can momentarily lag summed balances and
    // push the ratio slightly over 100%, which would otherwise look like a bug.
    const supplyPct = supply && supply > 0 ? Math.min(100, (combinedTokens / supply) * 100) : 0;
    clusters.push({
      entityId: sharedFunder ?? root,
      wallets,
      sharedFunder: wallets.length > 1 ? sharedFunder : null,
      sourceType,
      combinedTokens,
      supplyPct,
      isExcludedBenign: isExcludedBenign(sharedFunder, sourceType),
    });
  }
  return clusters.sort((a, b) => b.supplyPct - a.supplyPct);
}

// ===========================================================================
// Scoring (scoring.md)
// ===========================================================================
export function gini(values: number[]): number | null {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return null;
  const sum = v.reduce((s, x) => s + x, 0);
  if (sum === 0) return 0;
  let cum = 0;
  for (let i = 0; i < n; i++) cum += (2 * (i + 1) - n - 1) * v[i];
  return Number((cum / (n * sum)).toFixed(4));
}
export function hhi(pcts: number[]): number | null {
  if (pcts.length === 0) return null;
  return Number(pcts.map((p) => (p / 100) ** 2).reduce((s, x) => s + x, 0).toFixed(4));
}

export interface SignalBundle {
  jito: ReturnType<typeof jitoAtomicitySignal>;
  fingerprint: ReturnType<typeof softwareFingerprintSignal>;
  freshness: ReturnType<typeof freshnessSignal>;
  temporal: ReturnType<typeof temporalSignal>;
}

export function riskScore(args: {
  sharedFunderEntities: number;
  maxFanOut: number;
  insiderSupplyPct: number;
  largestEntitySupplyPct: number;
  hhiVal: number | null;
  signals: SignalBundle;
}): number {
  let s = 0;
  if (args.sharedFunderEntities >= 1 || args.maxFanOut >= 3) {
    const fanFactor = Math.min(1, args.maxFanOut / 5);
    s += WEIGHTS.sharedFunding * Math.max(args.sharedFunderEntities >= 1 ? 0.7 : 0, fanFactor);
  }
  s += WEIGHTS.jitoBundle * args.signals.jito.score;
  const concScore = Math.min(1, args.insiderSupplyPct / 40) * (args.hhiVal && args.hhiVal > 0.2 ? 1 : 0.7);
  s += WEIGHTS.concentration * concScore;
  s += WEIGHTS.fingerprint * args.signals.fingerprint.score;
  s += WEIGHTS.freshness * args.signals.freshness.score;
  s += WEIGHTS.temporal * args.signals.temporal.score;

  // Dominance escalation: a single RESOLVED entity controlling most of the
  // supply is confirmed single-operator control. With corroboration (Jito /
  // synchronized timing / shared bot fingerprint / fresh wallets) that is a
  // confirmed bundle, not a "maybe", so push it into the MALICIOUS band.
  if (args.sharedFunderEntities >= 1 && args.largestEntitySupplyPct >= 50) {
    const corroborated =
      args.signals.jito.score > 0 ||
      args.signals.temporal.score > 0.6 ||
      args.signals.fingerprint.score > 0.5 ||
      args.signals.freshness.score > 0.4;
    s += corroborated ? 25 : 12;
  }
  return Math.round(Math.max(0, Math.min(100, s)));
}

export function toVerdict(score: number): Verdict {
  if (score >= BANDS.malicious) return "MALICIOUS_BUNDLED";
  if (score >= BANDS.warning) return "SUSPICIOUS_LAUNCH";
  return "CLEAN_LAUNCH";
}

function confidenceOf(partial: boolean, agreeing: number, buyerCount: number): number {
  let c = 0.9;
  if (partial) c -= 0.3;
  if (buyerCount < 5) c -= 0.2;
  c += (agreeing - 2) * 0.05;
  return Number(Math.max(0.1, Math.min(0.99, c)).toFixed(2));
}

// ===========================================================================
// Pipeline
// ===========================================================================
function emptyVerdict(mint: string): ForensicVerdict {
  return {
    mint, tokenName: null, tokenSymbol: null, verdict: "CLEAN_LAUNCH", riskScore: 0, confidence: 0.1,
    creationSignature: null, creationSlot: null, earlyBuyerCount: 0, coordinatedEntities: 0,
    insiderSupplyPct: 0, giniCoefficient: null, hhi: null, jitoBundleDetected: false,
    sharedFunderDetected: false, softwareFingerprintMatches: 0,
    topHolderPct: null, top10HolderPct: null, dumpDetected: false,
    mintAuthorityActive: false, freezeAuthorityActive: false, outOfScope: false,
    reasoning: [], partial: true,
    errors: [], generatedAtSlot: null,
  };
}

function isValidMint(mint: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new PublicKey(mint);
    return true;
  } catch {
    return false;
  }
}

/**
 * Entry point for hosts that supply their own Connection (the Solana Agent Kit
 * passes `agent.connection`). Falls back to the module default when omitted.
 */
export async function inspectMintSecurityInternal(
  conn: Connection | null | undefined,
  mintAddress: string,
): Promise<ForensicVerdict> {
  if (conn) connection = conn;
  return inspectMint(mintAddress);
}

export async function inspectMint(mint: string): Promise<ForensicVerdict> {
  const v = emptyVerdict(mint);
  if (!isValidMint(mint)) {
    v.errors.push(`INVALID_MINT: '${mint}' is not a valid mint address`);
    return v;
  }
  try {
    const creation = await getCreationTx(mint);
    if (!creation) {
      v.errors.push("NO_CREATION_TX: no signatures for mint; cannot establish launch window");
      return v;
    }
    v.creationSignature = creation.signature;
    v.creationSlot = creation.slot;

    // Fast-fail guardrail. This engine is built for FRESH launches. If true
    // genesis was not reachable (high-volume mint) or the launch is older than
    // 48h, decline to judge instead of choking on RPC or returning an unreliable
    // verdict. This also keeps free public nodes from timing out on old mints.
    const nowSec = Math.floor(Date.now() / 1000);
    const ageSeconds = creation.blockTime ? nowSec - creation.blockTime : null;
    const tooOld = ageSeconds != null && ageSeconds > 48 * 3600;
    if (creation.approximate || tooOld) {
      v.outOfScope = true;
      v.partial = true;
      v.confidence = 0.1;
      v.errors.push(
        creation.approximate
          ? "OUT_OF_SCOPE: true genesis not reachable (high-volume mint). Optimized for real-time genesis forensics on fresh launches."
          : "OUT_OF_SCOPE: token age exceeds 48 hours. Optimized strictly for real-time genesis forensics on fresh launches.",
      );
      v.reasoning.push(
        "Out of scope: not a fresh launch. Analyze within 48h of creation, or use an archival RPC for historical mints.",
      );
      return v;
    }

    const window = await getGenesisWindow(mint, creation);
    v.partial = window.partial || creation.approximate;

    const buyers = getEarlyBuyers(mint, window);
    v.earlyBuyerCount = buyers.length;

    // Signals run over the mint's own transactions only.
    const mintTxs = window.txs.filter((tx) => txTouchesMint(tx, mint));

    // Token identity, supply, authority status, and holder concentration.
    const [meta, supply, authority] = await Promise.all([
      getTokenMetadata(mint),
      getCirculatingSupply(mint),
      getAuthorityStatus(mint),
    ]);
    v.tokenName = meta.name;
    v.tokenSymbol = meta.symbol;
    v.mintAuthorityActive = authority.mintAuthorityActive;
    v.freezeAuthorityActive = authority.freezeAuthorityActive;
    const holders = await getTopHolders(mint, supply);
    v.topHolderPct = holders.topHolderPct;
    v.top10HolderPct = holders.top10HolderPct;

    // Early float = supply actually distributed to real buyers in the launch window
    // (the curve is excluded). Cluster shares are measured against this float, so a
    // bundle that grabbed most of the float scores high even though, against the full
    // billion-token supply, every early holding looks tiny.
    const floatSupply = buyers.reduce((s, b) => s + b.tokensReceived, 0);

    // Tier 1: resolve entities for the top 10 buyers (concurrently, for speed)
    const top = buyers.slice(0, 10);
    const resolved = await Promise.all(
      top.map(async (b) => {
        // Multi-hop trace (peel chains). A hard RPC failure here is tracked as
        // `failed` (NOT treated as "no funder") so the verdict can't silently flip.
        let trace: FunderTrace;
        let failed = false;
        try {
          trace = await traceToSource(b.wallet);
        } catch {
          trace = {
            wallet: b.wallet, funder: null, hopCount: 0, ultimateSource: null,
            fundedAtSlot: null, fundedAtBlockTime: null, amountLamports: null, sourceType: "Unknown",
          };
          failed = true;
        }
        const age = await getWalletAge(b.wallet, creation.blockTime).catch((): WalletAge => ({
          wallet: b.wallet, ageSeconds: null, totalSignatures: 0, isFreshlyMinted: false,
        }));
        return { trace, age, failed };
      }),
    );
    const traces: FunderTrace[] = resolved.map((r) => r.trace);
    const ages = new Map<string, WalletAge>(resolved.map((r) => [r.trace.wallet, r.age]));
    const funderFailures = resolved.filter((r) => r.failed).length;
    const funderIncomplete = funderFailures > 0;
    if (funderIncomplete) v.partial = true;

    const allClusters = clusterByFunder(top, traces, ages, floatSupply);
    const benign = allClusters.filter((c) => c.isExcludedBenign);
    const suspect = allClusters.filter((c) => !c.isExcludedBenign);


    // fan-out: largest set of suspect wallets sharing one ultimate source
    const fanCounts = new Map<string, number>();
    for (const t of traces) {
      const src = t.ultimateSource;
      if (!src || EXCLUDED_PROGRAMS.has(src)) continue;
      fanCounts.set(src, (fanCounts.get(src) ?? 0) + 1);
    }
    const maxFanOut = Math.max(0, ...fanCounts.values());

    // Tier 2: signals
    const signals: SignalBundle = {
      jito: jitoAtomicitySignal(mintTxs, creation.slot),
      fingerprint: softwareFingerprintSignal(mintTxs),
      freshness: freshnessSignal(top, ages),
      temporal: temporalSignal(top),
    };

    // A multi-wallet cluster is a coordinated entity, derived from in-block linkage
    // (fee payer plus whatever funders resolved). This is the stable, deterministic
    // coordination signal. We do NOT require the upstream funder label to resolve,
    // since that lookup is RPC flaky and must not flip the verdict.
    const coordinatedClusters = suspect.filter((c) => c.wallets.length > 1);
    const sharedFunderEntities = coordinatedClusters.length;
    // Dominance is measured on the largest COORDINATED entity, not any lone whale.
    // A single big buyer is not a bundle, so it must not trigger escalation.
    const largestEntitySupplyPct = Math.max(0, ...coordinatedClusters.map((c) => c.supplyPct));
    // "Insider supply" = share of the early float controlled by COORDINATED entities.
    // For an organic launch this is 0, even when independent wallets hold most of the
    // float. That is what stops it reading 100% on every token.
    const insiderSupplyPct = Math.min(100, coordinatedClusters.reduce((s, c) => s + c.supplyPct, 0));
    const giniVal = gini(suspect.map((c) => c.combinedTokens));
    const hhiVal = hhi(suspect.map((c) => c.supplyPct));

    // Dump/exit correlation: has the largest coordinated cluster already sold?
    // (Compares each member's current balance to what it received at launch.)
    let dumpDetected = false;
    const topCluster = coordinatedClusters[0];
    if (topCluster) {
      const tokensByWallet = new Map(top.map((b) => [b.wallet, b.tokensReceived]));
      const checks = await Promise.all(
        topCluster.wallets.slice(0, 6).map(async (w) => {
          const cur = await getCurrentTokenBalance(w, mint).catch(() => null);
          const recv = tokensByWallet.get(w) ?? 0;
          return cur != null && recv > 0 && cur < recv * 0.1; // sold >90%
        }),
      );
      dumpDetected = checks.filter(Boolean).length >= 2;
    }
    v.dumpDetected = dumpDetected;

    const score = riskScore({ sharedFunderEntities, maxFanOut, insiderSupplyPct, largestEntitySupplyPct, hhiVal, signals });

    // reasoning chain (strongest first)
    const reasoning: string[] = [];
    const sf = coordinatedClusters[0];
    if (sf)
      reasoning.push(
        `Coordinated control: a single entity (${sf.sharedFunder ?? "linked via shared fee payer / funding"}) ` +
          `controls ${sf.wallets.length} early wallets holding ${sf.supplyPct.toFixed(1)}% of the early float.`,
      );
    if (signals.jito.score > 0) reasoning.push(signals.jito.evidence);
    if (insiderSupplyPct > 0) reasoning.push(`Coordinated insiders control ${insiderSupplyPct.toFixed(1)}% of the early float across ${coordinatedClusters.length} entit${coordinatedClusters.length === 1 ? "y" : "ies"} (holder HHI ${hhiVal ?? "n/a"}, Gini ${giniVal ?? "n/a"}).`);
    if (signals.fingerprint.score > 0) reasoning.push(signals.fingerprint.evidence);
    if (signals.freshness.score > 0) reasoning.push(signals.freshness.evidence);
    if (signals.temporal.score > 0.6) reasoning.push(signals.temporal.evidence);
    if (dumpDetected) reasoning.push("⚠ Coordinated exit: linked cluster wallets have already sold over 90% of their tokens. A dump is in progress or complete.");
    if (v.mintAuthorityActive) reasoning.push("Contract risk: mint authority is ACTIVE. The developer can still inflate the token supply.");
    if (v.freezeAuthorityActive) reasoning.push("Contract risk: freeze authority is ACTIVE. The developer can freeze holder accounts, a honeypot vector.");
    if (v.top10HolderPct != null) reasoning.push(`Current holders: top-1 ${v.topHolderPct}%, top-10 ${v.top10HolderPct}% of supply (may include LP or curve).`);
    for (const b of benign) reasoning.push(`Excluded benign holder ${b.entityId} (${b.sourceType}): ${b.supplyPct.toFixed(1)}% not counted.`);
    if (creation.approximate)
      reasoning.push(
        "⚠ High volume mint: true genesis block was not reached (signature cap hit). Launch window analysis is unreliable. Use an archival RPC and raise SOLANA_MAX_SIG_PAGES, or analyze a fresh launch.",
      );
    if (window.partial) reasoning.push("⚠ Partial data: could not fetch the launch transactions. Confidence reduced.");
    if (funderIncomplete)
      reasoning.push(
        `⚠ Funder resolution incomplete for ${funderFailures}/${top.length} early wallets (RPC limits). ` +
          `Coordination is confirmed via in-block linkage; the upstream funder may be understated. Use an archival RPC for full tracing.`,
      );
    if (reasoning.length === 0) reasoning.push("No coordination signals after entity resolution; distribution consistent with organic launch.");

    const agreeing = [signals.jito, signals.fingerprint, signals.freshness, signals.temporal].filter((s) => s.score > 0.4).length;

    // A launch can be bundle-clean but still unsafe. Never label it CLEAN while a
    // mint or freeze authority is live: floor the verdict at SUSPICIOUS_LAUNCH.
    let verdict = toVerdict(score);
    if ((v.mintAuthorityActive || v.freezeAuthorityActive) && verdict === "CLEAN_LAUNCH") {
      verdict = "SUSPICIOUS_LAUNCH";
    }
    v.verdict = verdict;
    v.riskScore = score;
    v.confidence = confidenceOf(v.partial, agreeing, buyers.length);
    v.coordinatedEntities = coordinatedClusters.length;
    v.insiderSupplyPct = Number(insiderSupplyPct.toFixed(2));
    v.giniCoefficient = giniVal;
    v.hhi = hhiVal;
    v.jitoBundleDetected = signals.jito.tipCount > 0 && signals.jito.atomicRun >= 2;
    v.sharedFunderDetected = Boolean(sf);
    v.softwareFingerprintMatches = signals.fingerprint.matches;
    v.reasoning = reasoning;
    v.generatedAtSlot = await connection.getSlot().catch(() => null);
    return v;
  } catch (err: any) {
    v.errors.push(`PIPELINE_ERROR: ${String(err?.message ?? err)}`);
    return v;
  }
}

// ===========================================================================
// Presentation
// ===========================================================================
const BANNER: Record<Verdict, string> = {
  CLEAN_LAUNCH: "🟢 CLEAN LAUNCH: no coordinated bundling detected",
  SUSPICIOUS_LAUNCH: "🟡 SUSPICIOUS LAUNCH: partial coordination or contract risk",
  MALICIOUS_BUNDLED: "🔴 MALICIOUS BUNDLED: engineered launch detected",
};

export function renderDashboard(v: ForensicVerdict): string {
  const yn = (b: boolean) => (b ? "YES" : "NO");
  if (v.outOfScope || (v.errors.length && v.creationSignature === null)) {
    return [
      "──────────────────────────────────────────────────────────",
      "        SOLANA LAUNCH BUNDLE FORENSICS REPORT",
      "──────────────────────────────────────────────────────────",
      `Mint    : ${v.mint}`,
      `Status  : ⚪ ${v.outOfScope ? "OUT OF SCOPE" : "ERROR"}`,
      `Reason  : ${v.errors[0] ?? "unknown"}`,
      "",
      "This engine targets fresh launches (under 48h). For established or",
      "high-volume mints, use an archival RPC and raise SOLANA_MAX_SIG_PAGES.",
      "──────────────────────────────────────────────────────────",
    ].join("\n");
  }
  const lines = [
    "──────────────────────────────────────────────────────────",
    "        SOLANA LAUNCH BUNDLE FORENSICS REPORT",
    "──────────────────────────────────────────────────────────",
    `Token          : ${v.tokenName ?? "?"} ($${v.tokenSymbol ?? "?"})`,
    `Mint           : ${v.mint}`,
    `Creation Slot  : ${v.creationSlot ?? "n/a"}`,
    `Early Buyers   : ${v.earlyBuyerCount}`,
    `Coordinated    : ${v.coordinatedEntities} ENTITIES (post-resolve)`,
    `Insider Supply : ${v.insiderSupplyPct}%`,
    `Concentration  : HHI ${v.hhi ?? "n/a"} | Gini ${v.giniCoefficient ?? "n/a"}`,
    `Shared Funder  : ${yn(v.sharedFunderDetected)}`,
    `Jito Bundle    : ${yn(v.jitoBundleDetected)}`,
    `SW Fingerprint : ${v.softwareFingerprintMatches} matching wallets`,
    `Top Holders    : top-1 ${v.topHolderPct ?? "n/a"}% | top-10 ${v.top10HolderPct ?? "n/a"}%`,
    `Cluster Dumped : ${yn(v.dumpDetected)}`,
    `Mint Authority : ${v.mintAuthorityActive ? "ACTIVE (can inflate supply)" : "revoked"}`,
    `Freeze Auth    : ${v.freezeAuthorityActive ? "ACTIVE (can freeze wallets)" : "revoked"}`,
    `RISK SCORE     : ${v.riskScore}/100`,
    `CONFIDENCE     : ${v.confidence}`,
    `VERDICT        : ${BANNER[v.verdict]}`,
    v.partial ? "STATUS         : ⚠ PARTIAL DATA" : "",
    v.errors.length ? `ERRORS         : ${v.errors.join("; ")}` : "",
    "",
    "EVIDENCE:",
    ...v.reasoning.map((r, i) => `  ${i + 1}. ${r}`),
    "",
    "⚠ Heuristic analysis, not financial advice. Verify independently.",
    "──────────────────────────────────────────────────────────",
  ].filter(Boolean);
  return lines.join("\n");
}

// ===========================================================================
// CLI
// ===========================================================================
function parseArgs(argv: string[]): { mints: string[]; pretty: boolean } {
  const args = argv.slice(2);
  let pretty = false;
  const mints: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--pretty") pretty = true;
    else if (a === "--rpc") i++; // consumed in resolveRpcUrl(), so skip flag and value
    else if (a === "--file") {
      const path = args[++i];
      const raw = JSON.parse(readFileSync(path, "utf8"));
      const list = Array.isArray(raw) ? raw : raw.mints ?? [];
      for (const item of list) mints.push(typeof item === "string" ? item : item.mint);
    } else mints.push(a);
  }
  return { mints, pretty };
}

/** Host-only view of the RPC URL so we never print an API key. */
function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function main() {
  const { mints, pretty } = parseArgs(process.argv);
  if (mints.length === 0) {
    console.error("Usage: npx tsx inspect_mint.ts <MINT> [<MINT> ...] [--file mints.json] [--pretty]");
    process.exit(1);
  }
  // Always show which endpoint is in use. This removes any "is my key set?" doubt.
  console.error(`-> RPC endpoint: ${rpcHost(RPC_URL)}`);
  if (IS_PUBLIC_DEFAULT) {
    console.error(
      "⚠ Using the PUBLIC mainnet-beta endpoint. It throttles (429) almost immediately.\n" +
        "  Fix: pass --rpc <url> (avoids shell and env confusion), e.g.\n" +
        '    npx tsx inspect_mint.ts <MINT> --rpc "https://mainnet.helius-rpc.com/?api-key=KEY"\n' +
        "  Free keyless fallback: --rpc https://solana-rpc.publicnode.com",
    );
  }

  const results: ForensicVerdict[] = [];
  for (const mint of mints) {
    const v = await inspectMint(mint);
    results.push(v);
    if (pretty) console.log(renderDashboard(v) + "\n");
  }

  if (!pretty) {
    console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  }

  // Exit non-zero only on hard input/RPC failure of ALL mints.
  const allFailed = results.every((r) => r.errors.length > 0 && r.creationSignature === null);
  process.exit(allFailed ? 1 : 0);
}

// Run as CLI when invoked directly. Export inspectMint for MCP or import use.
const invokedDirectly =
  typeof process !== "undefined" && process.argv[1] && /inspect_mint\.(ts|js)$/.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
}
