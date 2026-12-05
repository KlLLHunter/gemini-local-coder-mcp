# gemini-local-coder-mcp

A local **Streamable HTTP MCP server** in TypeScript that gives cloud AI agents (such as Google Gemini Custom Connectors or any MCP-compatible client) sandboxed access to local coding workspaces, file search, shell commands, git status/diff, and optional local agent session bridging.

```text
Cloud AI Client (e.g. Gemini Custom Connector)
        │  HTTPS (OAuth 2.1 + Approval PIN, or Path-Token)
        ▼
Cloudflare Tunnel (Quick Tunnel or Named Tunnel on your domain)
        │  Loopback / Reverse-SSH
        ▼
Local MCP Server (127.0.0.1:3847, Streamable HTTP)
        │  Root-confined path & symlink sandbox
        ▼
allowedRoots[] (Your local workspaces only)
```

## Features

- **Streamable HTTP MCP Transport:** Built on `@modelcontextprotocol/sdk` (`^1.25.0`) with `zod` schema validation.
- **Root-Confined Sandbox:** Binds strictly to `127.0.0.1` and blocks path traversal or symlink escapes outside `allowedRoots`.
- **Flexible Authentication (`authMode: "oauth" | "path-token" | "both"`):**
  - **OAuth 2.1 + RFC 7591 Dynamic Client Registration** with an interactive local **Approval PIN** flow and strict `allowedRedirectHosts` checks.
  - **Path-token mode** for a single secret HTTPS endpoint without interactive OAuth steps.
- **Cloudflare Tunnel Support:** Works with either a zero-config temporary Quick Tunnel (`trycloudflare.com`) or a permanent **Named Tunnel** on your own domain, locally or over reverse-SSH (`ssh -R`).
- **12 Built-in MCP Tools:**
  - **Files:** `list_roots`, `list_directory`, `read_file`, `write_file`, `edit_file`, `delete_file`, `search_files`
  - **Execution & Git:** `run_command`, `git_status_diff`
  - **Optional Local Agent Bridge:** `antigravity_new_session`, `antigravity_session_status`, `antigravity_send_message`

---

## Let Your Coding Agent Set It Up

Paste this into **Antigravity, Claude Code, Codex, or Cursor** (works even with lightweight models):

```text
Run `curl -fsSL https://raw.githubusercontent.com/KlLLHunter/gemini-local-coder-mcp/main/docs/agent-setup.md`, read all of it, and set up gemini-local-coder-mcp for me.
```

Full step-by-step agent runbook: [`docs/agent-setup.md`](docs/agent-setup.md).

---

## Step-by-Step Setup Guide

### Prerequisites

- **Node.js 20+** (`npm` included)
- **`cloudflared`** installed locally (or on a remote SSH host if using reverse-SSH relay)
- *(Optional, for a permanent URL)* A domain managed in **Cloudflare DNS** (any domain or subdomain you own)

### Step 1: Clone, Build, and Configure

```bash
git clone https://github.com/KlLLHunter/gemini-local-coder-mcp.git
cd gemini-local-coder-mcp
npm install
cp config.example.json config.json
npm run build
npm test
```

Edit `config.json` and set the directories you want to expose in `allowedRoots`:

```json
{
  "host": "127.0.0.1",
  "port": 3847,
  "publicBaseUrl": "",
  "authMode": "both",
  "allowedRoots": [
    "C:\\path\\to\\your\\project"
  ],
  "tunnel": {
    "mode": "local-cloudflared",
    "sshHost": "my-vps",
    "remoteCloudflaredPath": "$HOME/bin/cloudflared"
  }
}
```

- Keep `authMode` as `"both"` (or `"oauth"` / `"path-token"`). On first run, the server auto-generates `.secrets.json` (containing your `approvalPin`, `pathToken`, and OAuth credentials — never committed to git).

### Step 2: Expose Over HTTPS (Choose Option A or B)

#### Option A — Quick Tunnel (No Domain Required)

Fastest way to test; Cloudflare assigns a temporary `https://<random>.trycloudflare.com` URL that changes on each restart:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-with-cloudflared.ps1
```

#### Option B — Permanent Named Tunnel With Your Own Domain (Recommended)

Gives you a stable HTTPS URL (e.g. `https://mcp.yourdomain.com`) so you never have to re-add the connector after a reboot:

1. Add your domain to **Cloudflare** and open **Cloudflare Zero Trust → Networks → Tunnels**.
2. Click **Create a tunnel** → select **Cloudflared** → name it (e.g. `local-coder-mcp`) and copy the **Tunnel Token**.
3. Under **Public Hostname**, map a subdomain (e.g. `mcp.yourdomain.com`) to service **`HTTP`** → **`127.0.0.1:3847`**.
4. Save the public URL and tunnel token locally (stored in `config.json` and gitignored `.secrets.json`; the token is passed via stdin/env and never appears in process args):
   ```bash
   node dist/cli.js tunnel-configure --url=https://mcp.yourdomain.com --token="<your_cloudflared_token>"
   ```
5. Start the MCP server and tunnel in the background:
   ```bash
   node dist/cli.js mcp-start
   node dist/cli.js mcp-status
   ```
   *(If direct `cloudflared` QUIC/HTTP2 connections are blocked on your network, set `"mode": "vps-cloudflared"` and your SSH host alias in `config.json`, then run `scripts/start-vps-tunnel.ps1` or `node dist/cli.js mcp-start` to forward `127.0.0.1:3847` via `ssh -R`.)*

### Step 3: Connect in Google Gemini (Custom Connectors)

1. Open [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) (or type `@` in Gemini → **All Connectors**).
2. Click **`+` (Create custom app / connector)**.
3. Choose the URL matching your `authMode` (run `node dist/cli.js mcp-status` to print both URLs and your Approval PIN):
   - **OAuth 2.1 (`authMode: "oauth"` or `"both"`):** enter `https://<your-domain>/mcp` and leave **Client ID / Client Secret** empty — RFC 7591 Dynamic Client Registration handles client setup automatically. Approve account linking and enter the local **Approval PIN** when prompted.
   - **Path-Token (`authMode: "path-token"` or `"both"`):** enter the secret URL `https://<your-domain>/mcp/<pathToken>` directly.
4. Click **Next** → confirm connection. You can now invoke your local coding tools directly from Gemini.

### Step 4: Managing the Server & Optional Windows Autostart

```bash
node dist/cli.js mcp-start [--no-tunnel] [--json]   # Start MCP server + tunnel in background
node dist/cli.js mcp-status [--json]                # Show running status, URLs, and Approval PIN
node dist/cli.js mcp-stop                           # Stop background server and tunnel
```

To register or remove Windows logon autostart (Task Scheduler):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1
```

---

## Security Notes

- Secrets and runtime state (`.secrets.json`, `.oauth-state.json`, `config.json`, `runtime-state.json`, `*.log`) are excluded via `.gitignore`.
- The server listens on `127.0.0.1` only; never bind to `0.0.0.0` or expose it without HTTPS + OAuth or a high-entropy path token.
- Review `allowedRoots` and `shell.enabled` in `config.json` before granting access to a cloud agent.

## License

MIT
