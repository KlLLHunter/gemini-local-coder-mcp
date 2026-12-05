import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityBridge } from "./antigravity.js";
import { loadConfig, loadOrCreateSecrets, saveSecrets } from "./config.js";

interface RuntimeState {
  serverPid?: number;
  tunnelPid?: number;
  localUrl: string;
  tunnelUrl?: string;
  startedAt: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "..");
const STATE_PATH = path.join(PROJECT_DIR, "runtime-state.json");
const SERVER_LOG_PATH = path.join(PROJECT_DIR, "server.log");
const TUNNEL_LOG_PATH = path.join(PROJECT_DIR, "cloudflared.log");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function loadState(): RuntimeState | null {
  if (!fs.existsSync(STATE_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as RuntimeState;
  } catch {
    return null;
  }
}

function saveState(state: RuntimeState): void {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function killPid(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // Process already exited.
  }
}

async function checkHealth(baseUrl: string, timeoutMs = 4000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/health`, { signal: controller.signal });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function findCloudflared(): string | null {
  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["cloudflared"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (probe.status === 0 && probe.stdout.trim()) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  }

  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "cloudflared", "cloudflared.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "cloudflared.exe"),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }

    const wingetPkgDir = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
    if (fs.existsSync(wingetPkgDir)) {
      for (const entry of fs.readdirSync(wingetPkgDir)) {
        if (entry.toLowerCase().startsWith("cloudflare.cloudflared")) {
          const direct = path.join(wingetPkgDir, entry, "cloudflared.exe");
          if (fs.existsSync(direct)) return direct;
        }
      }
    }
  }
  return null;
}

function extractTryCloudflareUrl(logPath: string): string | null {
  if (!fs.existsSync(logPath)) return null;
  const text = fs.readFileSync(logPath, "utf8");
  const matches = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi);
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1];
}

async function cmdMcpStart(args: string[]): Promise<void> {
  const noTunnel = args.includes("--no-tunnel");
  const jsonOut = args.includes("--json");

  const cfg = loadConfig(path.join(PROJECT_DIR, "config.json"));
  const secrets = loadOrCreateSecrets(cfg.configDir);
  const localUrl = `http://${cfg.host}:${cfg.port}`;
  const state: RuntimeState = loadState() || { localUrl, startedAt: new Date().toISOString() };
  state.localUrl = localUrl;

  // 1. Ensure local MCP server is running
  if (!(await checkHealth(localUrl, 2000))) {
    killPid(state.serverPid);
    const outFd = fs.openSync(SERVER_LOG_PATH, "w");
    const serverChild = spawn(process.execPath, [path.join(PROJECT_DIR, "dist", "index.js")], {
      cwd: PROJECT_DIR,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: { ...process.env, MCP_CONFIG_PATH: path.join(PROJECT_DIR, "config.json") },
    });
    serverChild.unref();
    fs.closeSync(outFd);
    state.serverPid = serverChild.pid;

    let ready = false;
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      if (await checkHealth(localUrl, 1500)) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      throw new Error(`Local MCP server did not become healthy on ${localUrl}. Check ${SERVER_LOG_PATH}`);
    }
  }

  // 2. Ensure HTTPS tunnel is running (unless --no-tunnel)
  const namedToken = secrets.cloudflareTunnelToken || "";
  let publicBase = cfg.publicBaseUrl || "";
  if (!noTunnel && cfg.tunnel.mode !== "none") {
    const checkTarget = publicBase || state.tunnelUrl || "";
    const existingTunnelOk = checkTarget ? await checkHealth(checkTarget, 4000) : false;
    if (existingTunnelOk && checkTarget) {
      publicBase = checkTarget;
    } else if (namedToken) {
      killPid(state.tunnelPid);
      const tunnelFd = fs.openSync(TUNNEL_LOG_PATH, "w");
      let tunnelChild;
      if (cfg.tunnel.mode === "vps-cloudflared") {
        const sshExe = process.platform === "win32" ? "ssh.exe" : "ssh";
        const remoteCmd = `IFS= read -r TUNNEL_TOKEN; export TUNNEL_TOKEN; exec ${cfg.tunnel.remoteCloudflaredPath} tunnel --no-autoupdate run`;
        tunnelChild = spawn(
          sshExe,
          [
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-R",
            `${cfg.port}:127.0.0.1:${cfg.port}`,
            cfg.tunnel.sshHost,
            remoteCmd,
          ],
          {
            cwd: PROJECT_DIR,
            detached: true,
            windowsHide: true,
            stdio: ["pipe", tunnelFd, tunnelFd],
          },
        );
        tunnelChild.stdin?.end(`${namedToken}\n`);
      } else {
        const cfExe = findCloudflared();
        if (!cfExe) {
          fs.closeSync(tunnelFd);
          throw new Error("cloudflared.exe not found.");
        }
        tunnelChild = spawn(cfExe, ["tunnel", "--no-autoupdate", "run"], {
          cwd: PROJECT_DIR,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", tunnelFd, tunnelFd],
          env: { ...process.env, TUNNEL_TOKEN: namedToken },
        });
      }
      tunnelChild.unref();
      fs.closeSync(tunnelFd);
      state.tunnelPid = tunnelChild.pid;
      state.tunnelUrl = publicBase || undefined;
      state.startedAt = new Date().toISOString();

      if (publicBase) {
        for (let i = 0; i < 20; i++) {
          if (await checkHealth(publicBase, 3000)) break;
          await sleep(1000);
        }
      }
    } else if (!publicBase) {
      killPid(state.tunnelPid);
      const tunnelFd = fs.openSync(TUNNEL_LOG_PATH, "w");
      let tunnelChild;

      if (cfg.tunnel.mode === "vps-cloudflared") {
        const sshExe = process.platform === "win32" ? "ssh.exe" : "ssh";
        const remoteCmd = `${cfg.tunnel.remoteCloudflaredPath} tunnel --no-autoupdate --url http://127.0.0.1:${cfg.port}`;
        tunnelChild = spawn(
          sshExe,
          [
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-R",
            `${cfg.port}:127.0.0.1:${cfg.port}`,
            cfg.tunnel.sshHost,
            remoteCmd,
          ],
          {
            cwd: PROJECT_DIR,
            detached: true,
            windowsHide: true,
            stdio: ["ignore", tunnelFd, tunnelFd],
          },
        );
      } else {
        const cfExe = findCloudflared();
        if (!cfExe) {
          fs.closeSync(tunnelFd);
          throw new Error(
            "cloudflared.exe not found. Install it via `winget install --id Cloudflare.cloudflared` or switch config.json tunnel.mode to 'vps-cloudflared'.",
          );
        }
        tunnelChild = spawn(cfExe, ["tunnel", "--no-autoupdate", "--url", localUrl], {
          cwd: PROJECT_DIR,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", tunnelFd, tunnelFd],
        });
      }

      tunnelChild.unref();
      fs.closeSync(tunnelFd);
      state.tunnelPid = tunnelChild.pid;

      let tunnelUrl: string | null = null;
      for (let i = 0; i < 45; i++) {
        await sleep(500);
        tunnelUrl = extractTryCloudflareUrl(TUNNEL_LOG_PATH);
        if (tunnelUrl) break;
      }
      if (!tunnelUrl) {
        throw new Error(`Tunnel did not publish a trycloudflare.com URL in time. Check ${TUNNEL_LOG_PATH}`);
      }

      // Wait for DNS/edge propagation so Google can reach it immediately.
      let tunnelHealthy = false;
      for (let i = 0; i < 20; i++) {
        if (await checkHealth(tunnelUrl, 3000)) {
          tunnelHealthy = true;
          break;
        }
        await sleep(1000);
      }
      state.tunnelUrl = tunnelUrl;
      state.startedAt = new Date().toISOString();
      publicBase = tunnelUrl;

      if (!tunnelHealthy) {
        console.error(
          `Warning: tunnel URL ${tunnelUrl} was issued, but external /health probe did not pass yet (DNS may still be propagating).`,
        );
      }
    }
  }

  saveState(state);

  const effectiveBase = publicBase || localUrl;
  const info = {
    localHealthy: true,
    tunnelHealthy: publicBase ? await checkHealth(publicBase, 4000) : false,
    localUrl,
    publicBaseUrl: publicBase || null,
    oauthMcpUrl: `${effectiveBase}/mcp`,
    fallbackMcpUrl: `${effectiveBase}/mcp/${secrets.pathToken}`,
    approvalPin: secrets.approvalPin,
    staticClientId: secrets.staticClientId,
    staticClientSecret: secrets.staticClientSecret,
    allowedRoots: cfg.allowedRoots,
    serverPid: state.serverPid ?? null,
    tunnelPid: state.tunnelPid ?? null,
  };

  if (jsonOut) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  console.log("gemini-local-coder-mcp is RUNNING");
  console.log(`  Local health:      ${info.localUrl}/health (OK)`);
  if (info.publicBaseUrl) {
    console.log(`  Public HTTPS:      ${info.publicBaseUrl} (${info.tunnelHealthy ? "VERIFIED 200 OK" : "pending DNS"})`);
  }
  console.log(`  OAuth MCP URL:     ${info.oauthMcpUrl}`);
  console.log(`  Approval PIN:      ${info.approvalPin}`);
  console.log(`  No-Auth Fallback:  ${info.fallbackMcpUrl}`);
  console.log(`  Allowed roots:     ${info.allowedRoots.join(" | ")}`);
}

async function cmdMcpStatus(args: string[]): Promise<void> {
  const jsonOut = args.includes("--json");
  const cfg = loadConfig(path.join(PROJECT_DIR, "config.json"));
  const secrets = loadOrCreateSecrets(cfg.configDir);
  const localUrl = `http://${cfg.host}:${cfg.port}`;
  const state = loadState();
  const publicBase = cfg.publicBaseUrl || state?.tunnelUrl || "";

  const localHealthy = await checkHealth(localUrl, 2500);
  const tunnelHealthy = publicBase ? await checkHealth(publicBase, 4000) : false;
  const effectiveBase = publicBase || localUrl;

  const info = {
    localHealthy,
    tunnelHealthy,
    localUrl,
    publicBaseUrl: publicBase || null,
    oauthMcpUrl: `${effectiveBase}/mcp`,
    fallbackMcpUrl: `${effectiveBase}/mcp/${secrets.pathToken}`,
    approvalPin: secrets.approvalPin,
    allowedRoots: cfg.allowedRoots,
    serverPid: state?.serverPid ?? null,
    tunnelPid: state?.tunnelPid ?? null,
  };

  if (jsonOut) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  console.log(`Local MCP (${localUrl}): ${localHealthy ? "RUNNING" : "STOPPED"}`);
  console.log(`HTTPS Tunnel (${publicBase || "none"}): ${tunnelHealthy ? "ONLINE" : "OFFLINE"}`);
  if (localHealthy) {
    console.log(`  OAuth MCP URL:     ${info.oauthMcpUrl}`);
    console.log(`  Approval PIN:      ${info.approvalPin}`);
    console.log(`  No-Auth Fallback:  ${info.fallbackMcpUrl}`);
    console.log(`  Allowed roots:     ${info.allowedRoots.join(" | ")}`);
  }
}

function cmdMcpStop(): void {
  const state = loadState();
  if (!state) {
    console.log("No runtime-state.json found; nothing to stop.");
    return;
  }
  killPid(state.tunnelPid);
  killPid(state.serverPid);
  fs.rmSync(STATE_PATH, { force: true });
  console.log("Stopped gemini-local-coder-mcp and tunnel.");
}

async function cmdAsk(args: string[]): Promise<void> {
  let taskMode = false;
  let model = "flash";
  let title = "";
  let connector = "";
  const promptParts: string[] = [];

  for (const a of args) {
    if (a === "--task") {
      taskMode = true;
    } else if (a.startsWith("--model=")) {
      model = a.slice("--model=".length);
    } else if (a.startsWith("--title=")) {
      title = a.slice("--title=".length);
    } else if (a.startsWith("--connector=")) {
      connector = a.slice("--connector=".length);
    } else {
      promptParts.push(a);
    }
  }

  const userPrompt = promptParts.join(" ").trim();
  if (!userPrompt) {
    throw new Error('Usage: gemini-chatbot ask [--task] [--model=flash] [--title="..."] [--connector=name] "<prompt>"');
  }

  const cfg = loadConfig(path.join(PROJECT_DIR, "config.json"));
  const bridge = new AntigravityBridge(cfg.antigravity);

  const modeLabel = taskMode ? "Task mode (Задача)" : "Chat mode (Чат)";
  const connectorLine = connector ? `\nAttach connector via @: ${connector}` : "";
  const sessionTitle = title || `Gemini Chatbot: ${userPrompt.slice(0, 48)}`;

  const fullPrompt = [
    "Follow the `gemini-chat` skill to send the following request to https://gemini.google.com/app via the built-in browser subagent.",
    `Mode: ${modeLabel}.${connectorLine}`,
    "Keep the browser subagent idle after receiving the answer so follow-up messages to this session continue in the same Gemini thread.",
    "Return the complete Gemini response and thread URL.",
    "",
    "--- PROMPT FOR GEMINI ---",
    userPrompt,
  ].join("\n");

  const res = await bridge.newConversation({ prompt: fullPrompt, model, title: sessionTitle });
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode ?? 0;
}

async function cmdSend(args: string[]): Promise<void> {
  const [conversationId, ...rest] = args;
  const content = rest.join(" ").trim();
  if (!conversationId || !content) {
    throw new Error('Usage: gemini-chatbot send <conversation_id> "<message>"');
  }
  const cfg = loadConfig(path.join(PROJECT_DIR, "config.json"));
  const bridge = new AntigravityBridge(cfg.antigravity);
  const res = await bridge.sendMessage({
    recipientId: conversationId,
    content: `Follow up in the SAME open Gemini browser subagent session (via send_message, do not open a new tab):\n\n${content}`,
  });
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode ?? 0;
}

async function cmdStatus(args: string[]): Promise<void> {
  const [conversationId] = args;
  if (!conversationId) {
    throw new Error("Usage: gemini-chatbot status <conversation_id>");
  }
  const cfg = loadConfig(path.join(PROJECT_DIR, "config.json"));
  const bridge = new AntigravityBridge(cfg.antigravity);
  const res = await bridge.getConversationMetadata(conversationId);
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode ?? 0;
}

function cmdTunnelConfigure(args: string[]): void {
  let publicUrl = "";
  let token = "";
  for (const a of args) {
    if (a.startsWith("--url=")) {
      publicUrl = a.slice("--url=".length).trim().replace(/\/+$/, "");
    } else if (a.startsWith("--token=")) {
      token = a.slice("--token=".length).trim();
    }
  }
  if (!publicUrl || !publicUrl.startsWith("https://") || !token) {
    throw new Error('Usage: gemini-chatbot tunnel-configure --url=https://mcp.example.com --token="<cloudflared_token>"');
  }

  const configPath = path.join(PROJECT_DIR, "config.json");
  const cfg = loadConfig(configPath);
  const secrets = loadOrCreateSecrets(cfg.configDir);

  secrets.cloudflareTunnelToken = token;
  saveSecrets(cfg.configDir, secrets);

  const rawCfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  rawCfg.publicBaseUrl = publicUrl;
  fs.writeFileSync(configPath, JSON.stringify(rawCfg, null, 2) + "\n", "utf8");

  console.log("Saved permanent Cloudflare Named Tunnel configuration.");
  console.log(`  Public Base URL:          ${publicUrl}`);
  console.log(`  Permanent Gemini MCP URL: ${publicUrl}/mcp/${secrets.pathToken}`);
}

function printHelp(): void {
  console.log(`gemini-chatbot — Global CLI for Gemini Chatbot Bridge & Local Coder MCP

Commands:
  mcp-start [--no-tunnel] [--json]   Start local MCP server + HTTPS tunnel in background
  mcp-status [--json]                Check local MCP server + HTTPS tunnel status, URLs, and PIN
  mcp-stop                           Stop background MCP server and tunnel
  tunnel-configure --url=https://... --token=<token>
                                     Save permanent Cloudflare Named Tunnel URL and token
  ask [--task] [--model=flash] [--title="..."] [--connector=name] "<prompt>"
                                     Spawn an Antigravity session that talks to gemini.google.com
  send <conversation_id> "<msg>"     Send a follow-up to an existing Gemini bridge session
  status <conversation_id>           Read Antigravity session metadata/status
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "mcp-start":
      await cmdMcpStart(rest);
      break;
    case "mcp-status":
      await cmdMcpStatus(rest);
      break;
    case "mcp-stop":
      cmdMcpStop();
      break;
    case "tunnel-configure":
      cmdTunnelConfigure(rest);
      break;
    case "ask":
      await cmdAsk(rest);
      break;
    case "send":
      await cmdSend(rest);
      break;
    case "status":
      await cmdStatus(rest);
      break;
    default:
      printHelp();
      if (cmd && cmd !== "-h" && cmd !== "--help") {
        process.exitCode = 1;
      }
      break;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
