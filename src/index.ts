import { loadConfig, loadOrCreateSecrets } from "./config.js";
import { startMcpHttpServer } from "./server.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const secrets = loadOrCreateSecrets(cfg.configDir);
  const running = await startMcpHttpServer(cfg, secrets);

  const localUrl = `http://${running.host}:${running.port}`;
  const displayBase = cfg.publicBaseUrl || localUrl;

  console.log("==============================================================");
  console.log("  gemini-local-coder-mcp (Streamable HTTP MCP Server)");
  console.log("==============================================================");
  console.log(`Listening on:        ${localUrl}`);
  console.log(`Auth mode:           ${cfg.authMode}`);
  console.log(`Allowed roots:       ${running.sandbox.roots.join(" | ")}`);
  console.log(`Shell enabled:       ${cfg.shell.enabled}`);
  console.log(`Antigravity bridge:  ${cfg.antigravity.enabled}`);
  console.log("");

  if (cfg.authMode === "oauth" || cfg.authMode === "both") {
    console.log("[OAuth 2.1 + PKCE + Dynamic Client Registration]");
    console.log(`  MCP Endpoint URL:  ${displayBase}/mcp`);
    console.log(`  Approval PIN:      ${secrets.approvalPin}`);
    console.log(`  Static Client ID:  ${secrets.staticClientId}`);
    console.log(`  Static Secret:     ${secrets.staticClientSecret}`);
    console.log("");
  }

  if (cfg.authMode === "path-token" || cfg.authMode === "both") {
    console.log("[Secret-Path Fallback (Gemini 'No Auth' connector option)]");
    console.log(`  MCP Endpoint URL:  ${displayBase}/mcp/${secrets.pathToken}`);
    console.log("");
  }

  console.log("Expose via HTTPS tunnel (e.g. cloudflared or VPS reverse SSH) before adding to gemini.google.com.");

  const shutdown = async () => {
    console.log("\nShutting down gemini-local-coder-mcp...");
    await running.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
