import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type AuthMode = "oauth" | "path-token" | "both";

export interface ShellConfig {
  enabled: boolean;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  shellPath: string;
}

export interface AntigravityConfig {
  enabled: boolean;
  agentapiPath: string;
}

export interface OAuthConfig {
  allowedRedirectHosts: string[];
  allowAnyHttpsRedirect: boolean;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
}

export interface TunnelConfig {
  mode: "local-cloudflared" | "vps-cloudflared" | "none";
  sshHost: string;
  remoteCloudflaredPath: string;
}

export interface AppConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  authMode: AuthMode;
  allowedRoots: string[];
  shell: ShellConfig;
  antigravity: AntigravityConfig;
  oauth: OAuthConfig;
  tunnel: TunnelConfig;
  configDir: string;
}

export interface Secrets {
  approvalPin: string;
  pathToken: string;
  staticClientId: string;
  staticClientSecret: string;
  cloudflareTunnelToken?: string;
  createdAt: string;
}

const DEFAULT_CONFIG: Omit<AppConfig, "configDir"> = {
  host: "127.0.0.1",
  port: 3847,
  publicBaseUrl: "",
  authMode: "both",
  allowedRoots: [process.cwd()],
  shell: {
    enabled: true,
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 300_000,
    maxOutputBytes: 65_536,
    shellPath: process.platform === "win32" ? "powershell.exe" : "/bin/sh",
  },
  antigravity: {
    enabled: true,
    agentapiPath:
      process.platform === "win32"
        ? path.join(process.env.USERPROFILE || "", ".gemini", "antigravity", "bin", "agentapi.bat")
        : "agentapi",
  },
  oauth: {
    allowedRedirectHosts: [
      "google.com",
      "googleusercontent.com",
      "googleapis.com",
      "localhost",
      "127.0.0.1",
    ],
    allowAnyHttpsRedirect: false,
    accessTokenTtlSec: 86_400,
    refreshTokenTtlSec: 2_592_000,
  },
  tunnel: {
    mode: "local-cloudflared",
    sshHost: "my-vps",
    remoteCloudflaredPath: "$HOME/bin/cloudflared",
  },
};

export function loadConfig(configPathArg?: string): AppConfig {
  const configPath = path.resolve(
    configPathArg || process.env.MCP_CONFIG_PATH || path.join(process.cwd(), "config.json"),
  );
  const configDir = path.dirname(configPath);

  if (!fs.existsSync(configPath)) {
    const examplePath = path.join(configDir, "config.example.json");
    if (fs.existsSync(examplePath)) {
      fs.copyFileSync(examplePath, configPath);
    } else {
      fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
    }
  }

  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<AppConfig>;

  const authModeRaw = (process.env.MCP_AUTH_MODE || raw.authMode || DEFAULT_CONFIG.authMode) as string;
  if (authModeRaw !== "oauth" && authModeRaw !== "path-token" && authModeRaw !== "both") {
    throw new Error(`Invalid authMode "${authModeRaw}". Expected "oauth", "path-token", or "both".`);
  }

  const portRaw = process.env.MCP_PORT ? Number(process.env.MCP_PORT) : raw.port ?? DEFAULT_CONFIG.port;
  if (!Number.isInteger(portRaw) || portRaw < 0 || portRaw > 65535) {
    throw new Error(`Invalid port "${portRaw}".`);
  }

  const allowedRoots = Array.isArray(raw.allowedRoots) && raw.allowedRoots.length > 0
    ? raw.allowedRoots
    : DEFAULT_CONFIG.allowedRoots;

  const publicBaseUrl = (process.env.MCP_PUBLIC_BASE_URL ?? raw.publicBaseUrl ?? "").replace(/\/+$/, "");

  return {
    host: process.env.MCP_HOST || raw.host || DEFAULT_CONFIG.host,
    port: portRaw,
    publicBaseUrl,
    authMode: authModeRaw,
    allowedRoots,
    shell: {
      ...DEFAULT_CONFIG.shell,
      ...(raw.shell || {}),
    },
    antigravity: {
      ...DEFAULT_CONFIG.antigravity,
      ...(raw.antigravity || {}),
    },
    oauth: {
      ...DEFAULT_CONFIG.oauth,
      ...(raw.oauth || {}),
    },
    tunnel: {
      ...DEFAULT_CONFIG.tunnel,
      ...(raw.tunnel || {}),
    },
    configDir,
  };
}

function randomAlnum(length: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function loadOrCreateSecrets(configDir: string): Secrets {
  const secretsPath = path.join(configDir, ".secrets.json");
  if (fs.existsSync(secretsPath)) {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, "utf8")) as Partial<Secrets>;
    if (
      typeof parsed.approvalPin === "string" &&
      typeof parsed.pathToken === "string" &&
      typeof parsed.staticClientId === "string" &&
      typeof parsed.staticClientSecret === "string"
    ) {
      return parsed as Secrets;
    }
  }

  const secrets: Secrets = {
    approvalPin: `${randomAlnum(4)}-${randomAlnum(4)}-${randomAlnum(4)}`,
    pathToken: crypto.randomBytes(24).toString("hex"),
    staticClientId: `gemini-local-${crypto.randomBytes(8).toString("hex")}`,
    staticClientSecret: crypto.randomBytes(24).toString("base64url"),
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });

  return secrets;
}

export function saveSecrets(configDir: string, secrets: Secrets): void {
  const secretsPath = path.join(configDir, ".secrets.json");
  fs.writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
