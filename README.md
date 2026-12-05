# gemini-local-coder-mcp

A local **Streamable HTTP MCP server** in TypeScript that gives cloud AI agents (such as Google Gemini Custom Connectors or any MCP-compatible client) sandboxed access to local coding workspaces, search, shell commands, git status/diff, and optional local agent session bridging.

## Features

- **Streamable HTTP MCP Transport:** Built on `@modelcontextprotocol/sdk` (`^1.25.0`) with `zod` schema validation.
- **Root-Confined Sandbox:** Binds strictly to `127.0.0.1` and blocks path traversal or symlink escapes outside `allowedRoots`.
- **Flexible Authentication (`authMode: "oauth" | "path-token" | "both"`):**
  - **OAuth 2.1 + RFC 7591 Dynamic Client Registration** with an interactive local **Approval PIN** flow and strict `allowedRedirectHosts` validation.
  - **Path-token fallback** for clients that connect via a secret HTTPS endpoint.
- **Cloudflare Tunnel Support:** Works with local `cloudflared` or reverse-SSH relay (`ssh -R`) to a remote `cloudflared` instance.
- **12 Built-in MCP Tools:**
  - **Files:** `list_roots`, `list_directory`, `read_file`, `write_file`, `edit_file`, `delete_file`, `search_files`
  - **Execution & Git:** `run_command`, `git_status_diff`
  - **Optional Local Agent Bridge:** `antigravity_new_session`, `antigravity_session_status`, `antigravity_send_message`

## Quickstart

```bash
npm install
cp config.example.json config.json
# Edit config.json to set your allowedRoots
npm run build
npm test
npm start
```

### Connecting via HTTPS Tunnel

Expose the local loopback port (`127.0.0.1:3847`) through a Cloudflare Tunnel (quick tunnel or named tunnel):

```powershell
# Local cloudflared
powershell -ExecutionPolicy Bypass -File .\scripts\start-with-cloudflared.ps1

# Or via reverse-SSH to a remote host running cloudflared
powershell -ExecutionPolicy Bypass -File .\scripts\start-vps-tunnel.ps1
```

Then register `https://<your-tunnel-domain>/mcp` in your MCP client (for example, Gemini Custom Connectors at `gemini.google.com/customize/connectors`), confirm account linking, and enter the Approval PIN printed by the local server.

## Security Notes

- Secrets (`.secrets.json`, `.oauth-state.json`, `config.json`, `runtime-state.json`) are generated locally and excluded via `.gitignore`.
- Never expose `127.0.0.1:3847` directly to the public internet without OAuth or a high-entropy path token over HTTPS.

## License

MIT
