# Agent Setup Runbook — `gemini-local-coder-mcp`

You are a coding agent with shell access helping the user install, configure, and verify `gemini-local-coder-mcp` (a local Streamable HTTP MCP server for cloud AI agents such as Google Gemini Custom Connectors).

Follow the steps below **in exact order**. Do not skip checks, do not invent flags or domains, and do not proceed past a failed check.

**Completeness check:** This file has **6 numbered steps** and ends with `End of setup file.` If your copy is truncated, stop and fetch the full file first:
`curl -fsSL https://raw.githubusercontent.com/KlLLHunter/gemini-local-coder-mcp/main/docs/agent-setup.md`

---

## Hard Rules (Read Before Running Any Command)

1. **Never expose an entire drive or home root** (never put `C:\`, `/`, or `~` in `allowedRoots`). Always ask the user for the exact workspace folder paths.
2. **Never commit, print, or echo secrets** (`.secrets.json`, `.oauth-state.json`, `cloudflareTunnelToken`). When the user provides a Cloudflare tunnel token, pass it only to `tunnel-configure` and never log it back into chat or git.
3. **Never modify `config.example.json` or `src/`** during setup; all user settings go into `config.json` (which is gitignored).
4. **Windows PowerShell tip:** If `npm` is blocked by ExecutionPolicy (`npm.ps1 cannot be loaded`), use `npm.cmd` and invoke scripts with `powershell -ExecutionPolicy Bypass -File ...`.
5. **Do not assume `cd` persists across shell calls:** pass explicit paths or chain commands inside one invocation.

---

## Step 1. Ask the User Four Questions (All at Once)

Before cloning or writing config files, ask the user:

1. **Install directory:** Where should the repo be cloned? (Default suggestion: `~/src/gemini-local-coder-mcp` or `C:\Users\<user>\src\gemini-local-coder-mcp`)
2. **Allowed workspaces (`allowedRoots`):** Which exact local folder(s) should the cloud AI agent be allowed to read/edit?
3. **Tunnel mode:**
   - **Option A — Quick Tunnel (fastest, no domain needed):** temporary `https://<random>.trycloudflare.com` URL.
   - **Option B — Permanent Named Tunnel (recommended):** requires the user's own domain on Cloudflare Zero Trust + a Cloudflare Tunnel Token.
   - **Option C — Reverse-SSH relay (`vps-cloudflared`):** if direct `cloudflared` is blocked on the local network and the user has an SSH host running `cloudflared`.
4. **Auth mode (`authMode`):** `"both"` (recommended: OAuth 2.1 + Approval PIN and secret path-token fallback), `"oauth"`, or `"path-token"`.

Wait for the user's answers before continuing.

---

## Step 2. Check Prerequisites

Run a read-only check for Node.js (`>= 20`), Git, and `cloudflared`:

```bash
node -v
git --version
cloudflared --version
```

**Check:**
- `node -v` must be `v20.0.0` or newer. If missing or older, stop and ask the user to install Node.js 20+ before continuing.
- `git --version` must succeed.
- For **Option A / B (local tunnel)**, `cloudflared --version` must succeed. If missing, tell the user how to install it (Windows: `winget install Cloudflare.cloudflared`, macOS: `brew install cloudflared`) and wait for confirmation.
- For **Option C (`vps-cloudflared`)**, local `cloudflared` is not required; check `ssh -V` instead.

---

## Step 3. Clone, Install, Build, and Run Tests

Replace `<DIR>` with the install directory chosen in Step 1:

```bash
git clone https://github.com/KlLLHunter/gemini-local-coder-mcp.git "<DIR>"
cd "<DIR>"
npm install
npm run build
npm test
```

*(On Windows PowerShell with restricted ExecutionPolicy, use `npm.cmd install`, `npm.cmd run build`, `npm.cmd test`.)*

**Check:**
- `npm run build` exits with code `0` and creates `dist/index.js` and `dist/cli.js`.
- `npm test` exits with code `0` and reports all tests passing (`tests 5 | suites 2`).
- If either command fails, stop and show the exact error output.

---

## Step 4. Create `config.json`

Copy `config.example.json` to `config.json` and update it with the user's answers from Step 1:

- `host`: keep `"127.0.0.1"` (never `"0.0.0.0"`).
- `port`: keep `3847` (unless the user requests another free port).
- `authMode`: set to `"both"`, `"oauth"`, or `"path-token"` from Step 1.
- `allowedRoots`: set to the exact array of paths confirmed by the user (use escaped backslashes `\\` on Windows).
- `shell.shellPath`: `"powershell.exe"` on Windows, `"/bin/bash"` or `"/bin/zsh"` on Linux/macOS.
- `antigravity.enabled`: set to `false` unless the user explicitly wants local `agentapi` session bridging and provides the valid path.
- `tunnel.mode`: `"local-cloudflared"` for Option A/B, or `"vps-cloudflared"` (with their `sshHost`) for Option C.

**Check:** Verify `config.json` is valid JSON and is ignored by git:

```bash
node -e "JSON.parse(require('fs').readFileSync('config.json','utf8')); console.log('config.json OK')"
git check-ignore config.json
```

Both commands must exit with code `0`.

---

## Step 5. Configure Tunnel and Start the Server

### Branch A — Quick Tunnel (No Domain)

Start the server and temporary Cloudflare Quick Tunnel:

```bash
node dist/cli.js mcp-start
```

*(Or interactively on Windows: `powershell -ExecutionPolicy Bypass -File .\scripts\start-with-cloudflared.ps1`.)*

### Branch B — Permanent Named Tunnel (With User's Domain)

If the user has not yet created the tunnel in Cloudflare, give them these 3 steps and wait for their `publicUrl` and `token`:
1. Open **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel (`Cloudflared`)** and copy the tunnel token.
2. Add a **Public Hostname** (e.g. `mcp.yourdomain.com`) pointing to **`HTTP`** → **`127.0.0.1:3847`**.
3. Share the hostname (`https://mcp.yourdomain.com`) and tunnel token (or run the command below themselves so the token never enters chat).

Save the permanent tunnel config and start the server:

```bash
node dist/cli.js tunnel-configure --url=https://<user-domain> --token="<cloudflared_token>"
node dist/cli.js mcp-start
```

**Check:** `mcp-start` exits with code `0`.

---

## Step 6. Verify End-to-End & Hand Off to the User

Run:

```bash
node dist/cli.js mcp-status --json
```

**Check:**
1. The local server is running on `127.0.0.1:3847`.
2. A live `https://...` tunnel URL is present (either `trycloudflare.com` or the user's custom domain).
3. An `approvalPin` and `fallbackMcpUrl` were generated in `.secrets.json`.

Then give the user a short final summary with:
- Their exact connector URL for [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors):
  - **OAuth mode:** `https://<domain>/mcp` (leave Client ID & Client Secret blank — RFC 7591 Dynamic Client Registration is automatic) + their **Approval PIN** (tell them to read it from `mcp-status` or the terminal).
  - **Path-token mode:** `https://<domain>/mcp/<pathToken>` (tell them to copy it from `mcp-status`).
- Management commands: `node dist/cli.js mcp-status` and `node dist/cli.js mcp-stop`.
- Ask if they want optional Windows logon autostart registered (`powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1`).

End of setup file.
