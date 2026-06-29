/**
 * bundleForensicsPlugin.ts: native Solana Agent Kit (v2) plugin.
 *
 * Registers the forensics engine as an Action and a callable method so it drops
 * straight into a SolanaAgentKit instance via `.use(SolanaBundleForensicsPlugin)`.
 *
 * Requires the host project to provide `solana-agent-kit` and `zod` (peer deps).
 * The engine itself only needs @solana/web3.js, so it is excluded from this
 * package's typecheck and runs without the kit for the CLI and MCP server.
 *
 * Usage in a kit project:
 *   import { SolanaAgentKit } from "solana-agent-kit";
 *   import { SolanaBundleForensicsPlugin } from "./plugin/bundleForensicsPlugin";
 *   const agent = new SolanaAgentKit(wallet, RPC_URL, {}).use(SolanaBundleForensicsPlugin);
 */
// @ts-nocheck  (host provides solana-agent-kit + zod; not installed in this package)
import { type Plugin } from "solana-agent-kit";
import { z } from "zod";
import { inspectMintSecurityInternal } from "../scripts/inspect_mint";

export const SolanaBundleForensicsPlugin: Plugin = {
  name: "solana-bundle-forensics",
  description:
    "Forensic analysis of Solana token launches to detect bundled or sniped rug setups.",
  actions: [
    {
      name: "inspect_mint_security",
      description:
        "Analyze a token mint address to verify launch integrity and cluster entity risks. " +
        "Returns a ForensicVerdict (CLEAN_LAUNCH, SUSPICIOUS_LAUNCH, MALICIOUS_BUNDLED) with " +
        "a 0 to 100 risk score, mint and freeze authority status, and a cited reasoning chain.",
      schema: z.object({
        mintAddress: z.string().describe("The base58 SPL token mint address to analyze"),
      }),
      handler: async (agent, args) => {
        const result = await inspectMintSecurityInternal(agent.connection, args.mintAddress);
        return JSON.stringify(result);
      },
    },
  ],
  methods: {
    inspectMint: async (agent, mintAddress: string) => {
      return await inspectMintSecurityInternal(agent.connection, mintAddress);
    },
  },
};

export default SolanaBundleForensicsPlugin;
