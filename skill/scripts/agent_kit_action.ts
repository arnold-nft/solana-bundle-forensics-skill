/**
 * agent_kit_action.ts: adapters that expose the forensics engine as a TOOL/ACTION
 * for the Solana AI Kit and other agent frameworks.
 *
 * The core (`inspectMint`) is framework agnostic. This file wraps it as:
 *   1. A generic tool descriptor (name, JSON schema, execute) usable by MCP,
 *      Vercel AI SDK, OpenAI tools, and similar.
 *   2. A `solana-agent-kit` Action factory (see the commented zod example).
 *
 * No extra dependencies. `inspectMint` only needs @solana/web3.js.
 */
import { inspectMint, type ForensicVerdict } from "./inspect_mint";

export const TOOL_NAME = "inspect_mint_security";
export const TOOL_DESCRIPTION =
  "Forensic analysis of a Solana token launch to detect bundled / sniped rug setups. " +
  "Resolves the controlling entity behind early wallets (shared funder / fee payer), " +
  "checks Jito bundles, wallet freshness, software fingerprints, supply concentration, " +
  "and current holder distribution. Returns a ForensicVerdict (SAFE / WARNING / " +
  "MALICIOUS_BUNDLED) with a 0-100 risk score and a cited reasoning chain.";

/** JSON-Schema for the tool input (MCP / OpenAI / generic). */
export const TOOL_PARAMETERS = {
  type: "object",
  properties: {
    mint: { type: "string", description: "SPL token mint address to inspect" },
  },
  required: ["mint"],
  additionalProperties: false,
} as const;

/** The handler every adapter calls. */
export async function runInspectMintSecurity(input: { mint: string }): Promise<ForensicVerdict> {
  return inspectMint(input.mint);
}

/** Generic tool descriptor (MCP server / function-calling). */
export const inspectMintSecurityTool = {
  name: TOOL_NAME,
  description: TOOL_DESCRIPTION,
  parameters: TOOL_PARAMETERS,
  execute: runInspectMintSecurity,
};

/**
 * Vercel AI SDK adapter shape (used by Solana Agent Kit's createVercelAITools).
 * Returns a plain object so callers can spread it into their tool map.
 */
export function asVercelAITool() {
  return {
    [TOOL_NAME]: {
      description: TOOL_DESCRIPTION,
      parameters: TOOL_PARAMETERS,
      execute: runInspectMintSecurity,
    },
  };
}

/* ---------------------------------------------------------------------------
 * solana-agent-kit (SendAI) Action. Uncomment when wiring into a kit that has
 * `solana-agent-kit` + `zod` installed. Mirrors their Action interface:
 *
 *   import { z } from "zod";
 *   import type { Action } from "solana-agent-kit";
 *
 *   export const inspectMintSecurityAction: Action = {
 *     name: "INSPECT_MINT_SECURITY",
 *     similes: ["check if token is bundled", "rug check", "is this mint safe",
 *               "bundle forensics", "who controls the supply"],
 *     description: TOOL_DESCRIPTION,
 *     examples: [[{
 *       input: { mint: "BbCf5XdAHW8cXXC3VuQgB2o3GpxQQ7RaH2EsMmDrpump" },
 *       output: { status: "success", verdict: "WARNING", riskScore: 48 },
 *       explanation: "Detect a coordinated launch and explain the evidence.",
 *     }]],
 *     schema: z.object({ mint: z.string().describe("SPL token mint address") }),
 *     handler: async (_agent, input) => {
 *       const verdict = await inspectMint(input.mint);
 *       return { status: "success", ...verdict };
 *     },
 *   };
 *
 * Register it:  new SolanaAgentKit(...).use(myPluginExposing(inspectMintSecurityAction))
 * ------------------------------------------------------------------------- */
