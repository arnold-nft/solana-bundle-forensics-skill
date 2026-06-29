#!/usr/bin/env -S npx tsx
/**
 * mcp_server.ts: Model Context Protocol server exposing the forensics engine.
 *
 * Registers a single tool, `inspect_mint_security`, that any MCP client
 * (Claude Desktop, Cursor, the Solana AI Kit's MCP integration, etc.) can call
 * with a mint address to get a ForensicVerdict.
 *
 * Run:
 *   npx tsx mcp_server.ts            # serves on stdio
 *   SOLANA_RPC_URL=... npx tsx mcp_server.ts
 *
 * Register with Claude Desktop (claude_desktop_config.json):
 *   {
 *     "mcpServers": {
 *       "solana-bundle-forensics": {
 *         "command": "npx",
 *         "args": ["tsx", "/abs/path/to/skill/scripts/mcp_server.ts"],
 *         "env": { "SOLANA_RPC_URL": "https://mainnet.helius-rpc.com/?api-key=KEY" }
 *       }
 *     }
 *   }
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { inspectMint } from "./inspect_mint";
import { TOOL_NAME, TOOL_DESCRIPTION, TOOL_PARAMETERS } from "./agent_kit_action";

export function createServer(): Server {
  const server = new Server(
    { name: "solana-bundle-forensics", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        inputSchema: TOOL_PARAMETERS as unknown as { type: "object" },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name !== TOOL_NAME) {
      throw new Error(`Unknown tool: ${req.params.name}`);
    }
    const mint = String((req.params.arguments as { mint?: unknown })?.mint ?? "").trim();
    if (!mint) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing required argument: mint" }],
      };
    }
    const verdict = await inspectMint(mint);
    return {
      content: [{ type: "text", text: JSON.stringify(verdict, null, 2) }],
      // also expose the structured object for clients that read structuredContent
      structuredContent: verdict as unknown as Record<string, unknown>,
    };
  });

  return server;
}

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("solana-bundle-forensics MCP server running on stdio (tool: inspect_mint_security)");
}

// Only auto-start when run directly (so tests can import createServer()).
const invokedDirectly =
  typeof process !== "undefined" && process.argv[1] && /mcp_server\.(ts|js)$/.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
}
