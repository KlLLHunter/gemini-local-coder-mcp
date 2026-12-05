import { spawn } from "node:child_process";
import fs from "node:fs";
import type { AntigravityConfig } from "./config.js";

export interface AgentApiResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function resolveAgentApiInvocation(agentapiPath: string): { exe: string; prefixArgs: string[] } {
  if (process.platform === "win32" && agentapiPath.toLowerCase().endsWith(".bat") && fs.existsSync(agentapiPath)) {
    const content = fs.readFileSync(agentapiPath, "utf8");
    const match = content.match(/"([^"]+language_server\.exe)"\s+agentapi/i);
    if (match && fs.existsSync(match[1])) {
      return { exe: match[1], prefixArgs: ["agentapi"] };
    }
    return { exe: "cmd.exe", prefixArgs: ["/c", agentapiPath] };
  }
  return { exe: agentapiPath, prefixArgs: [] };
}

export class AntigravityBridge {
  private readonly cfg: AntigravityConfig;

  constructor(cfg: AntigravityConfig) {
    this.cfg = cfg;
  }

  private run(args: string[], timeoutMs = 30_000): Promise<AgentApiResult> {
    if (!this.cfg.enabled) {
      return Promise.reject(new Error("Antigravity bridge is disabled in config.json."));
    }
    if (process.platform === "win32" && !fs.existsSync(this.cfg.agentapiPath)) {
      return Promise.reject(new Error(`agentapi binary not found at: ${this.cfg.agentapiPath}`));
    }

    const { exe, prefixArgs } = resolveAgentApiInvocation(this.cfg.agentapiPath);

    return new Promise((resolve, reject) => {
      const child = spawn(exe, [...prefixArgs, ...args], {
        windowsHide: true,
        shell: false,
      });

      const out: Buffer[] = [];
      const err: Buffer[] = [];

      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, timeoutMs);

      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: code,
          stdout: Buffer.concat(out).toString("utf8").trim(),
          stderr: Buffer.concat(err).toString("utf8").trim(),
        });
      });
    });
  }

  public async newConversation(opts: {
    prompt: string;
    model?: string;
    title?: string;
    profile?: string;
  }): Promise<AgentApiResult> {
    const args = ["new-conversation"];
    if (opts.model) args.push(`--model=${opts.model}`);
    if (opts.title) args.push(`--title=${opts.title}`);
    if (opts.profile) args.push(`--profile=${opts.profile}`);
    args.push(opts.prompt);
    return this.run(args, 45_000);
  }

  public async getConversationMetadata(conversationId: string): Promise<AgentApiResult> {
    return this.run(["get-conversation-metadata", conversationId], 20_000);
  }

  public async sendMessage(opts: {
    recipientId: string;
    content: string;
    title?: string;
  }): Promise<AgentApiResult> {
    const args = ["send-message"];
    if (opts.title) args.push(`--title=${opts.title}`);
    args.push(opts.recipientId, opts.content);
    return this.run(args, 30_000);
  }
}
