# Agent Setup: `gemini-local-coder-mcp`

Instructions for an AI coding agent installing and configuring `gemini-local-coder-mcp` on the user's machine. Run steps in order and stop if a check fails.

Verify you have the full file: it contains 6 steps and ends with `End of setup file.` If truncated, fetch it directly:
`curl -fsSL https://raw.githubusercontent.com/KlLLHunter/gemini-local-coder-mcp/main/docs/agent-setup.md`

## Rules

1. Never put a drive root or home directory (`C:\`, `/`, `~`) in `allowedRoots`. Ask the user for exact workspace folders.
2. Never commit, print, or echo `.secrets.json`, `.oauth-state.json`, or `cloudflareTunnelToken`.
3. Do not edit `config.example.json` or `src/` during setup; write user settings to `config.json` only.
4. On Windows PowerShell, if `npm` fails with an ExecutionPolicy error (`npm.ps1`), use `npm.cmd` and run `.ps1` scripts with `powershell -ExecutionPolicy Bypass -File ...`.
5. Do not rely on `cd` persisting between shell calls; pass explicit paths or chain commands in one call.

## 1. Ask the user

Ask these four items before writing files:

1. Target install directory (e.g. `~/src/gemini-local-coder-mcp` or `C:\Users\<user>\src\gemini-local-coder-mcp`).
2. Exact folder path(s) for `allowedRoots`.
3. Tunnel mode:
   - `quick`: temporary `trycloudflare.com` URL, no domain needed.
   - `named`: fixed URL on the user's Cloudflare domain (needs hostname + tunnel token).
   - `vps-cloudflared`: reverse-SSH (`ssh -R`) to a remote SSH host running `cloudflared`.
4. `authMode`: `"both"` (OAuth 2.1 + PIN and path-token), `"oauth"`, or `"path-token"`.

Wait for answers before proceeding.

## 2. Check environment

```bash
node -v
git --version
cloudflared --version
```

Check:
- `node -v` is `v20.0.0` or higher.
- `git --version` succeeds.
- For `quick` or `named`, `cloudflared --version` succeeds (if missing: `winget install Cloudflare.cloudflared` on Windows, `brew install cloudflared` on macOS).
- For `vps-cloudflared`, check `ssh -V` instead of local `cloudflared`.

## 3. Clone, build, and test

```bash
git clone https://github.com/KlLLHunter/gemini-local-coder-mcp.git "<DIR>"
cd "<DIR>"
npm install
npm run build
npm test
```

Check:
- `npm run build` exits `0` and outputs `dist/index.js` and `dist/cli.js`.
- `npm test` exits `0` (`tests 5 | suites 2`).

## 4. Write `config.json`

Copy `config.example.json` to `config.json` and set:
- `host`: `"127.0.0.1"`
- `port`: `3847` (unless the user chose another port)
- `authMode`: value from Step 1
- `allowedRoots`: exact array from Step 1 (escape backslashes `\\` on Windows)
- `shell.shellPath`: `"powershell.exe"` on Windows, `"/bin/bash"` or `"/bin/zsh"` on Linux/macOS
- `antigravity.enabled`: `false` unless requested with a valid `agentapiPath`
- `tunnel.mode`: `"local-cloudflared"` (`quick`/`named`) or `"vps-cloudflared"` with the user's `sshHost`

Check:

```bash
node -e "JSON.parse(require('fs').readFileSync('config.json','utf8')); console.log('OK')"
git check-ignore config.json
```

Both commands must exit `0`.

## 5. Configure tunnel and start

### Quick tunnel

```bash
node dist/cli.js mcp-start
```

(Or interactively on Windows: `powershell -ExecutionPolicy Bypass -File .\scripts\start-with-cloudflared.ps1`.)

### Named tunnel

If the user has not created the tunnel yet, tell them to:
1. Open Cloudflare Zero Trust -> **Networks -> Tunnels -> Create a tunnel (`Cloudflared`)** and copy the tunnel token.
2. Add a **Public Hostname** (e.g. `mcp.example.com`) pointing to `HTTP` -> `127.0.0.1:3847`.
3. Run `tunnel-configure` themselves (or pass the URL and token):

```bash
node dist/cli.js tunnel-configure --url=https://<domain> --token="<cloudflared_token>"
node dist/cli.js mcp-start
```

Check: `mcp-start` exits `0`.

## 6. Verify and report

```bash
node dist/cli.js mcp-status --json
```

Check:
- Server is listening on `127.0.0.1:3847`.
- An active `https://...` tunnel URL is returned.
- `.secrets.json` exists with `approvalPin` and `fallbackMcpUrl`.

Report to the user:
- The connector URL for [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors):
  - OAuth: `https://<domain>/mcp` (leave Client ID/Secret empty for RFC 7591) + point them to the Approval PIN from `mcp-status`.
  - Path-token: `https://<domain>/mcp/<pathToken>` from `mcp-status`.
- Commands to check/stop: `node dist/cli.js mcp-status` and `node dist/cli.js mcp-stop`.
- Optional Windows autostart: `powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1`.

End of setup file.
