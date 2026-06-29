#!/usr/bin/env -S npx tsx
/**
 * find_fresh_mint.ts: surface RECENT pump.fun token mints to feed inspect_mint.ts.
 *
 * Blue-chips (WIF, BONK, ...) have millions of signatures, so their true genesis
 * is unreachable over vanilla RPC and inspect_mint.ts correctly reports PARTIAL.
 * The forensics engine is built for FRESH launches, and this helper finds some.
 *
 * Strategy: read recent signatures of the pump.fun program, scan each tx's token
 * balances for mints (pump.fun mints conventionally end in "pump"), then keep the
 * ones with few lifetime signatures (i.e. genuinely new) and newest creation time.
 *
 * Usage:
 *   npx tsx find_fresh_mint.ts --rpc https://solana-rpc.publicnode.com
 *   npx tsx find_fresh_mint.ts --rpc <url> --limit 60 --max 5
 */

import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import { inspectMint, renderDashboard } from "./inspect_mint";
import { PUMP_FUN_PROGRAM } from "./constants";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const hasFlag = (name: string) => process.argv.includes(name);

const RPC_URL = arg("--rpc") || process.env.SOLANA_RPC_URL?.trim() || clusterApiUrl("mainnet-beta");
const SCAN_LIMIT = Number(arg("--limit", "60"));
const MAX_RESULTS = Number(arg("--max", "5"));
// Target a maturity SWEET SPOT: old enough that the launch bundle has executed
// (enough early buyers to analyze), young enough that true genesis is reachable.
const MIN_SIGS = Number(arg("--min", "40"));
const FRESH_SIG_CEILING = Number(arg("--max-sigs", "900"));
// A mint can be TRADED today yet CREATED days ago. The forensics engine only judges
// launches under 48h, so only surface mints whose creation is within this window
// (default 40h, a safety margin so it is still in scope by the time you inspect it).
const MAX_AGE_HOURS = Number(arg("--max-age-hours", "40"));

const connection = new Connection(RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });

async function withRetry<T>(fn: () => Promise<T>, tries = 5, baseMs = 400): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      if (!/429|rate|ETIMEDOUT|503/i.test(String(err?.message ?? err)) || i === tries - 1) break;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i));
    }
  }
  throw lastErr;
}

async function main() {
  console.error(`-> RPC endpoint: ${(() => { try { return new URL(RPC_URL).host; } catch { return RPC_URL; } })()}`);
  console.error(`Scanning last ${SCAN_LIMIT} pump.fun program txs for fresh mints...`);

  const sigs = await withRetry(() =>
    connection.getSignaturesForAddress(new PublicKey(PUMP_FUN_PROGRAM), { limit: SCAN_LIMIT }),
  );

  const candidates = new Set<string>();
  for (const s of sigs) {
    if (candidates.size >= MAX_RESULTS * 12) break;
    const tx = await withRetry(() =>
      connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }),
    ).catch(() => null);
    if (!tx?.meta) continue;
    const balances = [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])];
    for (const b of balances) if (b.mint && b.mint.toLowerCase().endsWith("pump")) candidates.add(b.mint);
  }

  // rank by freshness: fewest lifetime signatures, newest creation time
  const ranked: { mint: string; sigCount: number; oldestBlockTime: number | null }[] = [];
  for (const mint of candidates) {
    if (ranked.length >= MAX_RESULTS * 10) break;
    const ms = await withRetry(() =>
      connection.getSignaturesForAddress(new PublicKey(mint), { limit: 1000 }),
    ).catch(() => []);
    if (ms.length === 0 || ms.length >= 1000) continue; // empty or too busy
    ranked.push({ mint, sigCount: ms.length, oldestBlockTime: ms[ms.length - 1].blockTime ?? null });
  }

  // Within the sweet-spot band, prefer MORE activity (more early buyers to judge),
  // then more recent. These are the launches where a bundle is actually visible.
  const nowSec = Date.now() / 1000;
  const band = ranked.filter(
    (r) =>
      r.sigCount >= MIN_SIGS &&
      r.sigCount < FRESH_SIG_CEILING &&
      r.oldestBlockTime != null &&
      nowSec - r.oldestBlockTime < MAX_AGE_HOURS * 3600,
  );
  band.sort((a, b) => b.sigCount - a.sigCount || (b.oldestBlockTime ?? 0) - (a.oldestBlockTime ?? 0));
  const top = band.slice(0, MAX_RESULTS);

  if (top.length === 0) {
    console.error("No fresh candidates found in this scan. Try a larger --limit or rerun.");
    process.exit(1);
  }

  console.error(`\nFound ${top.length} fresh pump.fun mint(s) (newest first):\n`);
  for (const r of top) {
    const when = r.oldestBlockTime ? new Date(r.oldestBlockTime * 1000).toISOString() : "?";
    console.error(`  ${r.mint}   (${r.sigCount} sigs, created ~${when})`);
  }

  // --scan: inspect every fresh mint and print a risk-ranked table (worst first),
  // so the flagged bundles surface in one command. The best demo and the way to
  // find malicious examples on demand.
  if (hasFlag("--scan")) {
    console.error(`\nScanning ${top.length} fresh launches for bundles...\n`);
    const results = [];
    for (const r of top) results.push(await inspectMint(r.mint));
    results.sort((a, b) => b.riskScore - a.riskScore);
    for (const v of results) {
      const tag = v.verdict === "MALICIOUS_BUNDLED" ? "🔴" : v.verdict === "SUSPICIOUS_LAUNCH" ? "🟡" : "🟢";
      const name = v.tokenSymbol ? "$" + v.tokenSymbol : v.mint.slice(0, 8);
      console.log(
        `${tag} ${String(v.riskScore).padStart(3)}/100  ${v.verdict.padEnd(18)} ` +
          `coord=${v.coordinatedEntities} buyers=${String(v.earlyBuyerCount).padStart(2)}` +
          `${v.partial ? " (partial)" : ""}  ${name.padEnd(12)} ${v.mint}`,
      );
    }
    const flagged = results.filter((v) => v.verdict !== "CLEAN_LAUNCH");
    console.log(`\n${flagged.length}/${results.length} flagged. ${flagged[0] ? "Worst: " + flagged[0].mint : "(none flagged)"}`);
    return;
  }

  // --inspect: print the full forensic dashboard for each fresh mint.
  if (hasFlag("--inspect")) {
    console.error(`\nRunning forensics on ${top.length} fresh mint(s)...\n`);
    for (const r of top) {
      const verdict = await inspectMint(r.mint);
      console.log(renderDashboard(verdict));
      console.log("");
    }
    return;
  }

  console.error(`\nInspect one with:\n  npx tsx inspect_mint.ts ${top[0].mint} --rpc ${RPC_URL} --pretty`);

  // machine output: the mint list on stdout (one per line) for piping
  console.log(top.map((r) => r.mint).join("\n"));
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
