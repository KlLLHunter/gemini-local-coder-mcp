import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AntigravityBridge } from "./antigravity.js";
import type { AppConfig, Secrets } from "./config.js";
import { timingSafeEqualStr } from "./config.js";
import { LocalOAuthServer } from "./oauth.js";
import { WorkspaceSandbox } from "./sandbox.js";
import { createLocalCoderMcpServer } from "./tools.js";

const ALLOWED_CORS_ORIGINS = new Set([
  "https://gemini.google.com",
  "https://business.gemini.google.com",
]);

function applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_CORS_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
}

export interface RunningServer {
  server: http.Server;
  port: number;
  host: string;
  oauth: LocalOAuthServer;
  sandbox: WorkspaceSandbox;
  close: () => Promise<void>;
}

export async function startMcpHttpServer(cfg: AppConfig, secrets: Secrets): Promise<RunningServer> {
  const sandbox = new WorkspaceSandbox(cfg.allowedRoots);
  const antigravity = new AntigravityBridge(cfg.antigravity);
  const oauth = new LocalOAuthServer(cfg, secrets);

  const handleMcp = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const mcpServer = createLocalCoderMcpServer(cfg, sandbox, antigravity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : "Internal MCP server error",
            },
            id: null,
          }),
        );
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    applyCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const base = oauth.getPublicBaseUrl(req);
    let url: URL;
    try {
      url = new URL(req.url || "/", base);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Malformed URL");
      return;
    }

    const safePath = url.pathname.startsWith("/mcp/") ? "/mcp/<redacted>" : url.pathname;
    res.on("finish", () => {
      console.log(`[http] ${req.method} ${safePath} -> ${res.statusCode} host=${req.headers.host || ""}`);
    });

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          name: "gemini-local-coder-mcp",
          authMode: cfg.authMode,
          rootsCount: sandbox.roots.length,
          shellEnabled: cfg.shell.enabled,
          antigravityEnabled: cfg.antigravity.enabled,
        }),
      );
      return;
    }

    // OAuth 2.1 metadata, DCR, consent UI, and token endpoints
    if (cfg.authMode === "oauth" || cfg.authMode === "both") {
      const handled = await oauth.handleRequest(req, res, url);
      if (handled) return;
    }

    // Primary OAuth-protected Streamable HTTP MCP endpoint: /mcp
    if (url.pathname === "/mcp") {
      if (cfg.authMode === "path-token") {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }

      if (!oauth.verifyBearerToken(req.headers.authorization)) {
        const metadataUrl = `${base}/.well-known/oauth-protected-resource`;
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", scope="mcp"`,
        });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Valid Bearer token required." }));
        return;
      }

      await handleMcp(req, res);
      return;
    }

    // Optional secret-path fallback endpoint for Gemini "No Auth" connector mode: /mcp/<pathToken>
    if (url.pathname.startsWith("/mcp/")) {
      if (cfg.authMode === "oauth") {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }

      const providedToken = url.pathname.slice("/mcp/".length);
      if (!providedToken || !timingSafeEqualStr(providedToken, secrets.pathToken)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }

      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end();
        return;
      }

      await handleMcp(req, res);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : cfg.port;

  return {
    server,
    port: boundPort,
    host: cfg.host,
    oauth,
    sandbox,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
