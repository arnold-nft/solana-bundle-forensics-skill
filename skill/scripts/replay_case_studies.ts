#!/usr/bin/env -S npx tsx
/**
 * replay_case_studies.ts: render the frozen case-study verdicts, fully offline.
 *
 * The engine targets fresh launches (under 48h), so the real example mints age
 * out of scope over time and cannot be re-run live later. To keep the examples
 * reproducible with zero RPC and no API keys, the actual ForensicVerdict output
 * for each case was captured live (while fresh) into examples/case_study_outputs/
 * and is replayed here through the same renderer the live engine uses.
 *
 * Run:
 *   npm run case-studies
 *
 * To produce a fresh live verdict instead, use:  npm run demo
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderDashboard, type ForensicVerdict } from "./inspect_mint";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "examples", "case_study_outputs");

function main() {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    console.error(`No case-study outputs found in ${dir}.`);
    process.exit(1);
  }
  if (files.length === 0) {
    console.error("No frozen case studies to replay.");
    process.exit(1);
  }

  console.log("Replaying frozen case-study verdicts (offline, no RPC).");
  console.log("These are real captured outputs; for a live run use: npm run demo\n");

  for (const f of files) {
    const v = JSON.parse(readFileSync(join(dir, f), "utf8")) as ForensicVerdict;
    console.log(`# case: ${f.replace(/\.json$/, "")}`);
    console.log(renderDashboard(v));
    console.log("");
  }
}

main();
