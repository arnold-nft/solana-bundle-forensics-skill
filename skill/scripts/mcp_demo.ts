#!/usr/bin/env -S npx tsx
/**
 * mcp_demo.ts: proof the MCP server actually works.
 *
 * Spawns mcp_server.ts, connects to it as a real MCP client, lists the tool, and
 * calls inspect_mint_security on a mint. Everything happens over the real MCP
 * protocol, so it demonstrates end to end that any MCP client (Claude, Copilot,
 * Cursor) can reach the skill. Great for a recorded demo: one command, visible
 * proof on screen.
 *
 * Run:
 *   npx tsx mcp_demo.ts <MINT> [--rpc <url>]
 *   npm run mcp:demo -- <MINT>
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

function parseArgs(): { mint: string | undefined; rpc: string } {
  const a = process.argv.slice(2);
  let mint: string | undefined;
  let rpc = process.env.SOLANA_RPC_URL;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--rpc") rpc = a[++i];
    else if (!a[i].startsWith("--") && !mint) mint = a[i];
  }
  return { mint, rpc: rpc || "https://solana-rpc.publicnode.com" };
}

async function main() {
  const { mint, rpc } = parseArgs();
  if (!mint) {
    console.error("Usage: npx tsx mcp_demo.ts <MINT> [--rpc <url>]");
    process.exit(1);
  }

  console.log("1) Spawning the MCP server and connecting as a client...");
  const transport = new StdioClientTransport({
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["tsx", "mcp_server.ts"],
    env: { ...(process.env as Record<string, string>), SOLANA_RPC_URL: rpc },
  });
  const client = new Client({ name: "mcp-demo", version: "1.0.0" });
  await client.connect(transport);

  console.log("2) Tools the server exposes:");
  const tools = await client.listTools();
  for (const t of tools.tools) console.log("   - " + t.name);

  console.log(`3) Calling inspect_mint_security for ${mint} ...`);
  // The forensic pipeline can take a while on a free RPC, so raise the request
  // timeout well above the SDK's 60s default (an archival RPC finishes far sooner).
  const res = (await client.callTool(
    { name: "inspect_mint_security", arguments: { mint } },
    CallToolResultSchema,
    { timeout: 240000 },
  )) as { content?: Array<{ type: string; text?: string }> };
  const text = res.content?.find((c) => c.type === "text")?.text ?? "{}";
  const v = JSON.parse(text);

  console.log("4) Verdict returned over MCP:");
  console.log(
    `   ${v.verdict}  |  score ${v.riskScore}/100  |  ` +
      `sharedFunder=${v.sharedFunderDetected}  entities=${v.coordinatedEntities}`,
  );

  await client.close();
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
