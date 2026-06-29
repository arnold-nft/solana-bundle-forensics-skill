/**
 * Unit tests for the deterministic core of the forensics engine.
 * Run:  npm test         (node --test via tsx)
 *
 * These cover the pure functions (no network): concentration math, verdict
 * banding, entity clustering, and the risk-score escalation logic.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  gini,
  hhi,
  toVerdict,
  riskScore,
  clusterByFunder,
  type EarlyBuyer,
  type FunderTrace,
  type WalletAge,
  type SignalBundle,
} from "./inspect_mint";

// ---- helpers ---------------------------------------------------------------
const buyer = (wallet: string, tokens: number, feePayer: string | null = wallet): EarlyBuyer => ({
  wallet, signature: `sig_${wallet}`, slot: 1, blockTime: 1000, txIndex: 0,
  tokensReceived: tokens, solSpent: null, feePayer, isFirstBuyer: false,
});
const trace = (wallet: string, source: string | null): FunderTrace => ({
  wallet, funder: source, hopCount: source ? 1 : 0, ultimateSource: source,
  fundedAtSlot: null, fundedAtBlockTime: null, amountLamports: null,
  sourceType: "Unknown",
});
const ages = new Map<string, WalletAge>();
const zeroSignals: SignalBundle = {
  jito: { score: 0, tipCount: 0, atomicRun: 0, evidence: "" },
  fingerprint: { score: 0, matches: 0, fingerprintHash: "", evidence: "" },
  freshness: { score: 0, freshWalletCount: 0, evidence: "" },
  temporal: { score: 0, cv: null, evidence: "" },
};

// ---- concentration math ----------------------------------------------------
test("gini: perfectly equal distribution ~ 0", () => {
  const g = gini([10, 10, 10, 10]);
  assert.ok(g !== null && Math.abs(g) < 0.01);
});

test("gini: monopoly approaches high inequality", () => {
  const g = gini([100, 1, 1, 1]);
  assert.ok(g !== null && g > 0.6);
});

test("gini: empty -> null", () => {
  assert.equal(gini([]), null);
});

test("hhi: single holder == 1, many small holders -> low", () => {
  assert.equal(hhi([100]), 1);
  const h = hhi([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);
  assert.ok(h !== null && h < 0.2);
});

// ---- verdict banding -------------------------------------------------------
test("toVerdict: band boundaries", () => {
  assert.equal(toVerdict(0), "CLEAN_LAUNCH");
  assert.equal(toVerdict(34), "CLEAN_LAUNCH");
  assert.equal(toVerdict(35), "SUSPICIOUS_LAUNCH");
  assert.equal(toVerdict(64), "SUSPICIOUS_LAUNCH");
  assert.equal(toVerdict(65), "MALICIOUS_BUNDLED");
  assert.equal(toVerdict(100), "MALICIOUS_BUNDLED");
});

// ---- entity clustering -----------------------------------------------------
test("clusterByFunder: shared funder collapses many wallets into one entity", () => {
  const buyers = [buyer("A", 30), buyer("B", 30), buyer("C", 40)];
  const traces = [trace("A", "MASTER"), trace("B", "MASTER"), trace("C", "MASTER")];
  const clusters = clusterByFunder(buyers, traces, ages, 100);
  assert.equal(clusters.length, 1, "3 wallets sharing a funder => 1 entity");
  assert.equal(clusters[0].wallets.length, 3);
  assert.equal(clusters[0].sharedFunder, "MASTER");
  assert.ok(Math.abs(clusters[0].supplyPct - 100) < 0.01);
});

test("clusterByFunder: independent funders stay separate", () => {
  const buyers = [buyer("A", 30), buyer("B", 30), buyer("C", 40)];
  const traces = [trace("A", "X"), trace("B", "Y"), trace("C", "Z")];
  const clusters = clusterByFunder(buyers, traces, ages, 100);
  assert.equal(clusters.length, 3, "distinct funders => 3 entities");
});

test("clusterByFunder: shared FEE PAYER links wallets even without funder", () => {
  // each wallet self-funded (no shared source) but one payer pays for all buys
  const buyers = [buyer("A", 50, "DEV"), buyer("B", 50, "DEV")];
  const traces = [trace("A", null), trace("B", null)];
  const clusters = clusterByFunder(buyers, traces, ages, 100);
  assert.equal(clusters.length, 1, "shared fee payer => 1 entity");
  assert.equal(clusters[0].sharedFunder, "DEV");
});

// ---- risk scoring & escalation --------------------------------------------
test("riskScore: clean independent launch scores low (CLEAN_LAUNCH band)", () => {
  const s = riskScore({
    sharedFunderEntities: 0, maxFanOut: 0, insiderSupplyPct: 5,
    largestEntitySupplyPct: 5, hhiVal: 0.05, signals: zeroSignals,
  });
  assert.ok(s < 35, `expected SAFE band, got ${s}`);
});

test("riskScore: shared funder controlling ~all supply + synchronized => MALICIOUS", () => {
  const signals: SignalBundle = {
    ...zeroSignals,
    temporal: { score: 1, cv: 0, evidence: "synced" },
  };
  const s = riskScore({
    sharedFunderEntities: 1, maxFanOut: 4, insiderSupplyPct: 98,
    largestEntitySupplyPct: 98, hhiVal: 0.95, signals,
  });
  assert.ok(s >= 65, `expected MALICIOUS band, got ${s}`);
});

test("riskScore: shared funder + dominance but NO corroboration stays in SUSPICIOUS band", () => {
  const s = riskScore({
    sharedFunderEntities: 1, maxFanOut: 2, insiderSupplyPct: 95,
    largestEntitySupplyPct: 95, hhiVal: 0.9, signals: zeroSignals,
  });
  assert.ok(s >= 35 && s < 65, `expected WARNING band, got ${s}`);
});
