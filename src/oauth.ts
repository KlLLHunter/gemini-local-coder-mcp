import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { AppConfig, Secrets } from "./config.js";
import { timingSafeEqualStr } from "./config.js";

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  expiresAt: number;
}

interface TokenRecord {
  token: string;
  clientId: string;
  scope: string;
  expiresAt: number;
}

interface PersistedOAuthState {
  clients: RegisteredClient[];
  accessTokens: TokenRecord[];
  refreshTokens: TokenRecord[];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 65_536): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

export class LocalOAuthServer {
  private readonly cfg: AppConfig;
  private readonly secrets: Secrets;
  private readonly statePath: string;
  private clients = new Map<string, RegisteredClient>();
  private authCodes = new Map<string, AuthCodeRecord>();
  private accessTokens = new Map<string, TokenRecord>();
  private refreshTokens = new Map<string, TokenRecord>();

  constructor(cfg: AppConfig, secrets: Secrets) {
    this.cfg = cfg;
    this.secrets = secrets;
    this.statePath = path.join(cfg.configDir, ".oauth-state.json");
    this.loadState();

    // Always keep the pre-generated static client registered for manual OAuth UI fallback.
    if (!this.clients.has(secrets.staticClientId)) {
      this.clients.set(secrets.staticClientId, {
        clientId: secrets.staticClientId,
        clientSecret: secrets.staticClientSecret,
        clientName: "Static Gemini Client",
        redirectUris: [
          "https://vertexaisearch.cloud.google.com/oauth-redirect",
          "https://gemini.google.com/oauth-redirect",
        ],
        createdAt: Date.now(),
      });
      this.saveState();
    }
  }

  private loadState(): void {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<PersistedOAuthState>;
      const now = Date.now();
      for (const c of parsed.clients || []) {
        this.clients.set(c.clientId, c);
      }
      for (const t of parsed.accessTokens || []) {
        if (t.expiresAt > now) this.accessTokens.set(t.token, t);
      }
      for (const r of parsed.refreshTokens || []) {
        if (r.expiresAt > now) this.refreshTokens.set(r.token, r);
      }
    } catch {
      // Ignore corrupt state file; start fresh.
    }
  }

  private saveState(): void {
    const now = Date.now();
    const state: PersistedOAuthState = {
      clients: [...this.clients.values()],
      accessTokens: [...this.accessTokens.values()].filter((t) => t.expiresAt > now),
      refreshTokens: [...this.refreshTokens.values()].filter((t) => t.expiresAt > now),
    };
    fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  public getPublicBaseUrl(req: http.IncomingMessage): string {
    if (this.cfg.publicBaseUrl) {
      return this.cfg.publicBaseUrl;
    }
    const protoHeader = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim();
    const hostHeader = (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0]?.trim() || req.headers.host;
    const proto = protoHeader || (hostHeader?.startsWith("127.0.0.1") || hostHeader?.startsWith("localhost") ? "http" : "https");
    return `${proto}://${hostHeader || `${this.cfg.host}:${this.cfg.port}`}`;
  }

  public isAllowedRedirectUri(uriStr: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(uriStr);
    } catch {
      return false;
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "localhost" || host === "127.0.0.1";

    if (parsed.protocol === "http:") {
      return isLoopback;
    }
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (this.cfg.oauth.allowAnyHttpsRedirect) {
      return true;
    }

    return this.cfg.oauth.allowedRedirectHosts.some((allowed) => {
      const a = allowed.toLowerCase();
      return host === a || host.endsWith(`.${a}`);
    });
  }

  public verifyBearerToken(authHeader: string | undefined): boolean {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return false;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return false;

    const now = Date.now();
    for (const [storedToken, rec] of this.accessTokens.entries()) {
      if (rec.expiresAt <= now) {
        this.accessTokens.delete(storedToken);
        continue;
      }
      if (timingSafeEqualStr(storedToken, token)) {
        return true;
      }
    }
    return false;
  }

  public async handleRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    const baseUrl = this.getPublicBaseUrl(req);

    // RFC 9728 Protected Resource Metadata
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname.startsWith("/.well-known/oauth-protected-resource/"))
    ) {
      // If a client queries /.well-known/oauth-protected-resource/mcp/<pathToken>, return 404
      // so secret-path No-Auth mode does not force OAuth discovery.
      if (pathname.startsWith("/.well-known/oauth-protected-resource/mcp/")) {
        return false;
      }
      sendJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
      });
      return true;
    }

    // RFC 8414 Authorization Server Metadata
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" ||
        pathname === "/.well-known/openid-configuration")
    ) {
      sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp"],
      });
      return true;
    }

    // RFC 7591 Dynamic Client Registration
    if (req.method === "POST" && pathname === "/oauth/register") {
      try {
        const rawReg = await readRequestBody(req);
        console.log(`[oauth/register] raw=${rawReg.slice(0, 1000)}`);
        const body = JSON.parse(rawReg) as {
          client_name?: string;
          redirect_uris?: string[];
          token_endpoint_auth_method?: string;
        };

        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        if (redirectUris.length === 0 || redirectUris.length > 30) {
          console.log(`[oauth/register] REJECTED count=${redirectUris.length}`);
          sendJson(res, 400, {
            error: "invalid_redirect_uri",
            error_description: "redirect_uris must contain between 1 and 30 valid URIs.",
          });
          return true;
        }
        for (const u of redirectUris) {
          if (typeof u !== "string" || !this.isAllowedRedirectUri(u)) {
            console.log(`[oauth/register] REJECTED redirect_uri=${u}`);
            sendJson(res, 400, {
              error: "invalid_redirect_uri",
              error_description: `Redirect URI not allowed: ${u}`,
            });
            return true;
          }
        }
        console.log(`[oauth/register] ACCEPTED client=${body.client_name || "MCP Client"} redirects=${redirectUris.join(",")}`);

        const clientId = `dcr-${crypto.randomBytes(12).toString("hex")}`;
        const authMethod = body.token_endpoint_auth_method || "client_secret_post";
        const clientSecret = authMethod === "none" ? undefined : crypto.randomBytes(24).toString("base64url");
        const client: RegisteredClient = {
          clientId,
          clientSecret,
          clientName: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "MCP Client",
          redirectUris,
          createdAt: Date.now(),
        };

        this.clients.set(clientId, client);
        this.saveState();

        sendJson(res, 201, {
          client_id: client.clientId,
          ...(client.clientSecret ? { client_secret: client.clientSecret, client_secret_expires_at: 0 } : {}),
          client_id_issued_at: Math.floor(client.createdAt / 1000),
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: authMethod,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        });
      } catch (err) {
        console.log(`[oauth/register] ERROR ${err instanceof Error ? err.message : String(err)}`);
        sendJson(res, 400, {
          error: "invalid_client_metadata",
          error_description: err instanceof Error ? err.message : "Bad registration payload",
        });
      }
      return true;
    }

    // OAuth 2.1 Authorization Consent UI
    if (req.method === "GET" && pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const responseType = url.searchParams.get("response_type") || "";
      const state = url.searchParams.get("state") || "";
      const scope = url.searchParams.get("scope") || "mcp";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";

      const client = this.clients.get(clientId);
      if (!client) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unknown client_id.");
        return true;
      }
      if (responseType !== "code") {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Only response_type=code is supported.");
        return true;
      }
      if (!this.isAllowedRedirectUri(redirectUri)) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("redirect_uri is not allowed.");
        return true;
      }

      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize Gemini Local Coder MCP</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px; max-width: 460px; width: 92%; box-shadow: 0 12px 32px rgba(0,0,0,.45); }
  h1 { font-size: 1.2rem; margin: 0 0 12px; }
  p { color: #9da7b3; font-size: 0.92rem; line-height: 1.45; }
  code { background: #0d1117; padding: 2px 6px; border-radius: 4px; color: #79c0ff; word-break: break-all; }
  label { display: block; margin-top: 16px; font-size: 0.9rem; font-weight: 600; }
  input[type=password] { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 1rem; }
  button { margin-top: 16px; width: 100%; padding: 10px 14px; border-radius: 8px; border: 0; background: #238636; color: #fff; font-weight: 600; font-size: 0.98rem; cursor: pointer; }
  button:hover { background: #2ea043; }
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Local Code Access</h1>
    <p>Client <code>${escapeHtml(client.clientName)}</code> wants access to your local coding MCP server.</p>
    <p>Redirect URI: <code>${escapeHtml(redirectUri)}</code></p>
    <p>Allowed roots: <code>${escapeHtml(this.cfg.allowedRoots.join(", "))}</code></p>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
      <label for="pin">Local Approval PIN (from server terminal):</label>
      <input id="pin" name="pin" type="password" autocomplete="off" required autofocus />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return true;
    }

    if (req.method === "POST" && pathname === "/oauth/authorize") {
      const form = new URLSearchParams(await readRequestBody(req));
      const pin = (form.get("pin") || "").trim();
      const clientId = form.get("client_id") || "";
      const redirectUri = form.get("redirect_uri") || "";
      const state = form.get("state") || "";
      const scope = form.get("scope") || "mcp";
      const codeChallenge = form.get("code_challenge") || "";
      const codeChallengeMethod = form.get("code_challenge_method") || "";

      if (!this.clients.has(clientId) || !this.isAllowedRedirectUri(redirectUri)) {
        console.log(`[oauth/authorize POST] 400 unknown client=${clientId} redirect=${redirectUri}`);
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid authorization request.");
        return true;
      }

      if (!timingSafeEqualStr(pin.toUpperCase(), this.secrets.approvalPin.toUpperCase())) {
        console.log(`[oauth/authorize POST] 403 wrong PIN`);
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid Approval PIN. Check the server terminal and try again.");
        return true;
      }

      const code = crypto.randomBytes(24).toString("base64url");
      this.authCodes.set(code, {
        code,
        clientId,
        redirectUri,
        codeChallenge: codeChallenge || undefined,
        codeChallengeMethod: codeChallengeMethod || undefined,
        scope,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);

      console.log(`[oauth/authorize POST] 303 redirect -> ${target.origin}${target.pathname}`);
      res.writeHead(303, { Location: target.toString(), "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    // OAuth 2.1 Token Endpoint
    if (req.method === "POST" && pathname === "/oauth/token") {
      const rawBody = await readRequestBody(req);
      const contentType = (req.headers["content-type"] || "").toLowerCase();
      let params: URLSearchParams;
      if (contentType.includes("application/json")) {
        const obj = JSON.parse(rawBody) as Record<string, string>;
        params = new URLSearchParams(obj);
      } else {
        params = new URLSearchParams(rawBody);
      }

      // Support HTTP Basic client auth in addition to form client_id/client_secret.
      let clientId = params.get("client_id") || "";
      let clientSecret = params.get("client_secret") || "";
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Basic ")) {
        const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        if (sep >= 0) {
          clientId = clientId || decoded.slice(0, sep);
          clientSecret = clientSecret || decoded.slice(sep + 1);
        }
      }

      const grantType = params.get("grant_type") || "";
      if (grantType === "authorization_code") {
        const code = params.get("code") || "";
        const redirectUri = params.get("redirect_uri") || "";
        const codeVerifier = params.get("code_verifier") || "";

        const record = this.authCodes.get(code);
        this.authCodes.delete(code);

        if (!record || record.expiresAt < Date.now()) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code expired or invalid." });
          return true;
        }
        if (clientId && record.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch." });
          return true;
        }
        if (redirectUri && record.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch." });
          return true;
        }

        const client = this.clients.get(record.clientId);
        if (client?.clientSecret) {
          if (!clientSecret || !timingSafeEqualStr(clientSecret, client.clientSecret)) {
            sendJson(res, 401, { error: "invalid_client", error_description: "Invalid client_secret." });
            return true;
          }
        }

        if (record.codeChallenge) {
          if (!codeVerifier) {
            sendJson(res, 400, { error: "invalid_grant", error_description: "Missing PKCE code_verifier." });
            return true;
          }
          const expected =
            record.codeChallengeMethod === "plain"
              ? codeVerifier
              : crypto.createHash("sha256").update(codeVerifier).digest("base64url");
          if (!timingSafeEqualStr(expected, record.codeChallenge)) {
            sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid PKCE code_verifier." });
            return true;
          }
        }

        const accessToken = crypto.randomBytes(32).toString("base64url");
        const refreshToken = crypto.randomBytes(32).toString("base64url");
        const now = Date.now();
        this.accessTokens.set(accessToken, {
          token: accessToken,
          clientId: record.clientId,
          scope: record.scope,
          expiresAt: now + this.cfg.oauth.accessTokenTtlSec * 1000,
        });
        this.refreshTokens.set(refreshToken, {
          token: refreshToken,
          clientId: record.clientId,
          scope: record.scope,
          expiresAt: now + this.cfg.oauth.refreshTokenTtlSec * 1000,
        });
        this.saveState();

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: this.cfg.oauth.accessTokenTtlSec,
          refresh_token: refreshToken,
          scope: record.scope,
        });
        return true;
      }

      if (grantType === "refresh_token") {
        const refreshToken = params.get("refresh_token") || "";
        const rec = this.refreshTokens.get(refreshToken);
        if (!rec || rec.expiresAt < Date.now()) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
          return true;
        }
        const accessToken = crypto.randomBytes(32).toString("base64url");
        this.accessTokens.set(accessToken, {
          token: accessToken,
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: Date.now() + this.cfg.oauth.accessTokenTtlSec * 1000,
        });
        this.saveState();

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: this.cfg.oauth.accessTokenTtlSec,
          refresh_token: refreshToken,
          scope: rec.scope,
        });
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    return false;
  }
}
