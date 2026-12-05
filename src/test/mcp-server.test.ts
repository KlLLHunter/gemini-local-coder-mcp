import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AppConfig, Secrets } from "../config.js";
import { loadOrCreateSecrets } from "../config.js";
import { WorkspaceSandbox } from "../sandbox.js";
import type { RunningServer } from "../server.js";
import { startMcpHttpServer } from "../server.js";

async function mcpPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
}

describe("WorkspaceSandbox", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-sandbox-"));
  const sandbox = new WorkspaceSandbox([tmpDir]);

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks path traversal outside allowedRoots", () => {
    assert.throws(() => sandbox.resolvePath("..\\outside.txt", { allowMissingLeaf: true }), /Access denied/);
    assert.throws(() => sandbox.resolvePath(path.dirname(tmpDir)), /Access denied/);
  });

  it("writes, reads, edits, searches, and deletes files inside allowedRoots", () => {
    const w = sandbox.writeFile("hello/app.ts", "export const x = 1;\nexport const y = 2;\n", { createOnly: true });
    assert.equal(w.created, true);

    assert.throws(() => sandbox.writeFile("hello/app.ts", "dup", { createOnly: true }), /already exists/);

    const r = sandbox.readFile("hello/app.ts");
    assert.equal(r.totalLines, 3);
    assert.match(r.content, /1: export const x = 1;/);

    const e = sandbox.editFile("hello/app.ts", "export const x = 1;", "export const x = 42;");
    assert.equal(e.replacements, 1);

    const s = sandbox.searchFiles(".", "x = 42");
    assert.equal(s.matches.length, 1);
    assert.match(s.matches[0], /hello\/app\.ts:1:/);

    sandbox.deleteFile("hello/app.ts");
    assert.equal(fs.existsSync(w.path), false);
  });
});

describe("Streamable HTTP MCP + OAuth 2.1 end-to-end", () => {
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-e2e-work-"));
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-e2e-cfg-"));
  let running: RunningServer;
  let secrets: Secrets;
  let baseUrl: string;

  before(async () => {
    secrets = loadOrCreateSecrets(tmpCfg);
    const cfg: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "",
      authMode: "both",
      allowedRoots: [tmpWork],
      shell: {
        enabled: true,
        defaultTimeoutMs: 15_000,
        maxTimeoutMs: 30_000,
        maxOutputBytes: 32_768,
        shellPath: process.platform === "win32" ? "powershell.exe" : "/bin/sh",
      },
      antigravity: {
        enabled: false,
        agentapiPath: "",
      },
      oauth: {
        allowedRedirectHosts: ["gemini.google.com", "vertexaisearch.cloud.google.com", "localhost", "127.0.0.1"],
        allowAnyHttpsRedirect: false,
        accessTokenTtlSec: 3600,
        refreshTokenTtlSec: 7200,
      },
      tunnel: {
        mode: "none",
        sshHost: "",
        remoteCloudflaredPath: "",
      },
      configDir: tmpCfg,
    };
    running = await startMcpHttpServer(cfg, secrets);
    baseUrl = `http://127.0.0.1:${running.port}`;
  });

  after(async () => {
    await running.close();
    fs.rmSync(tmpWork, { recursive: true, force: true });
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  });

  it("exposes /health and challenges unauthenticated /mcp with RFC 9728 WWW-Authenticate", async () => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    const unauth = await mcpPost(`${baseUrl}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get("www-authenticate") || "";
    assert.match(wwwAuth, /resource_metadata=/);

    const badPath = await mcpPost(`${baseUrl}/mcp/wrong-token`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(badPath.status, 404);
  });

  it("completes OAuth 2.1 DCR + PKCE flow and runs MCP tools over Streamable HTTP", async () => {
    // 1. Metadata discovery
    const prm = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json() as {
      authorization_servers: string[];
    };
    assert.equal(prm.authorization_servers[0], baseUrl);

    const asMeta = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json() as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    assert.equal(asMeta.registration_endpoint, `${baseUrl}/oauth/register`);

    // 2. Dynamic Client Registration
    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = (await regRes.json()) as { client_id: string };
    assert.ok(reg.client_id.startsWith("dcr-"));

    // 3. PKCE challenge + wrong PIN rejection + valid PIN approval
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

    const badPinRes = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        state: "st-1",
        scope: "mcp",
        code_challenge: challenge,
        code_challenge_method: "S256",
        pin: "WRONG-PIN",
      }),
    });
    assert.equal(badPinRes.status, 403);

    const authRes = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        state: "st-1",
        scope: "mcp",
        code_challenge: challenge,
        code_challenge_method: "S256",
        pin: secrets.approvalPin,
      }),
    });
    assert.equal(authRes.status, 303);
    const loc = new URL(authRes.headers.get("location") || "");
    assert.equal(loc.searchParams.get("state"), "st-1");
    const code = loc.searchParams.get("code") || "";
    assert.ok(code.length > 10);

    // 4. Token exchange
    const tokRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
    assert.ok(tok.access_token.length > 20);

    // 5. MCP initialize + tools/list + tools/call using Bearer token
    const authHeaders = { Authorization: `Bearer ${tok.access_token}` };
    const init = await mcpPost(
      `${baseUrl}/mcp`,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      authHeaders,
    );
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, "gemini-local-coder-mcp");

    const list = await mcpPost(`${baseUrl}/mcp`, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, authHeaders);
    assert.equal(list.status, 200);
    const toolNames = (list.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    assert.ok(toolNames.includes("write_file"));
    assert.ok(toolNames.includes("edit_file"));
    assert.ok(toolNames.includes("run_command"));
    assert.ok(toolNames.includes("antigravity_new_session"));

    const writeCall = await mcpPost(
      `${baseUrl}/mcp`,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "write_file",
          arguments: { path: "demo.txt", content: "hello from gemini\n" },
        },
      },
      authHeaders,
    );
    assert.equal(writeCall.status, 200);
    assert.equal(writeCall.json.result.isError, undefined);

    const shellCall = await mcpPost(
      `${baseUrl}/mcp`,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "run_command",
          arguments: { command: "Write-Output 'ok-shell'" },
        },
      },
      authHeaders,
    );
    assert.equal(shellCall.status, 200);
    assert.match(shellCall.json.result.content[0].text, /ok-shell/);
  });

  it("supports secret-path fallback endpoint /mcp/<pathToken>", async () => {
    const res = await mcpPost(`${baseUrl}/mcp/${secrets.pathToken}`, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "list_roots", arguments: {} },
    });
    assert.equal(res.status, 200);
    assert.match(res.json.result.content[0].text, /allowedRoots/);
  });
});
