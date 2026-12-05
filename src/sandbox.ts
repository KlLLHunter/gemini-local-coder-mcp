import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ShellConfig } from "./config.js";

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  "target",
  "bin",
  "obj",
]);

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(targetPath: string, canonicalRoot: string): boolean {
  const t = normalizeForCompare(targetPath);
  const r = normalizeForCompare(canonicalRoot);
  return t === r || t.startsWith(r + path.sep.toLowerCase());
}

export class WorkspaceSandbox {
  public readonly roots: string[];

  constructor(allowedRoots: string[]) {
    const resolved: string[] = [];
    for (const root of allowedRoots) {
      const abs = path.resolve(root);
      if (!fs.existsSync(abs)) {
        throw new Error(`Allowed root does not exist: ${abs}`);
      }
      const stat = fs.statSync(abs);
      if (!stat.isDirectory()) {
        throw new Error(`Allowed root is not a directory: ${abs}`);
      }
      resolved.push(fs.realpathSync(abs));
    }
    if (resolved.length === 0) {
      throw new Error("At least one valid allowedRoot must be configured.");
    }
    this.roots = resolved;
  }

  public isRoot(targetPath: string): boolean {
    const norm = normalizeForCompare(targetPath);
    return this.roots.some((r) => normalizeForCompare(r) === norm);
  }

  public resolvePath(inputPath: string, opts: { allowMissingLeaf?: boolean; baseRoot?: string } = {}): string {
    if (!inputPath || inputPath.includes("\0")) {
      throw new Error("Invalid path.");
    }

    const base = opts.baseRoot ? this.resolvePath(opts.baseRoot, { allowMissingLeaf: false }) : this.roots[0];
    const candidate = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(base, inputPath);

    // Reject Windows trailing dots/spaces on path segments (Win32 namespace pitfall).
    if (process.platform === "win32") {
      const parsed = path.parse(candidate);
      const rel = candidate.slice(parsed.root.length);
      for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
        if (seg.endsWith(".") || seg.endsWith(" ")) {
          throw new Error(`Invalid Windows path segment "${seg}" (cannot end with dot or space).`);
        }
      }
    }

    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (!this.roots.some((root) => isInsideRoot(real, root))) {
        throw new Error(`Access denied: path "${inputPath}" resolves outside allowedRoots.`);
      }
      return real;
    }

    if (!opts.allowMissingLeaf) {
      throw new Error(`Path does not exist: ${inputPath}`);
    }

    // Walk up to the nearest existing ancestor and validate it against realpath.
    let probe = path.dirname(candidate);
    const missingSegments: string[] = [path.basename(candidate)];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error(`Access denied: no existing ancestor inside allowedRoots for "${inputPath}".`);
      }
      missingSegments.unshift(path.basename(probe));
      probe = parent;
    }

    const realAncestor = fs.realpathSync(probe);
    if (!this.roots.some((root) => isInsideRoot(realAncestor, root))) {
      throw new Error(`Access denied: ancestor of "${inputPath}" is outside allowedRoots.`);
    }

    const finalPath = path.join(realAncestor, ...missingSegments);
    if (!this.roots.some((root) => isInsideRoot(finalPath, root))) {
      throw new Error(`Access denied: target "${inputPath}" escapes allowedRoots.`);
    }

    return finalPath;
  }

  public listDirectory(
    dirPath: string,
    opts: { maxDepth?: number; maxEntries?: number; includeHidden?: boolean } = {},
  ): { root: string; entries: string[]; truncated: boolean } {
    const resolved = this.resolvePath(dirPath);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${dirPath}`);
    }

    const maxDepth = Math.min(Math.max(opts.maxDepth ?? 2, 1), 5);
    const maxEntries = Math.min(Math.max(opts.maxEntries ?? 250, 1), 1000);
    const includeHidden = opts.includeHidden ?? false;

    const entries: string[] = [];
    let truncated = false;

    const walk = (currentDir: string, relPrefix: string, depth: number): void => {
      if (truncated) return;
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      items.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (const item of items) {
        if (!includeHidden && item.name.startsWith(".")) continue;
        if (item.isDirectory() && DEFAULT_IGNORE_DIRS.has(item.name)) continue;

        const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(item.isDirectory() ? `${rel}/` : rel);

        if (item.isDirectory() && depth < maxDepth) {
          walk(path.join(currentDir, item.name), rel, depth + 1);
        }
      }
    };

    walk(resolved, "", 1);
    return { root: resolved, entries, truncated };
  }

  public readFile(
    filePath: string,
    opts: { startLine?: number; endLine?: number; maxChars?: number } = {},
  ): {
    path: string;
    totalLines: number;
    startLine: number;
    endLine: number;
    truncated: boolean;
    content: string;
  } {
    const resolved = this.resolvePath(filePath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    if (stat.size > 5 * 1024 * 1024) {
      throw new Error(`File too large (${stat.size} bytes, limit 5 MB).`);
    }

    const buf = fs.readFileSync(resolved);
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        throw new Error(`Refusing to read binary file: ${filePath}`);
      }
    }

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.min(Math.max(opts.startLine ?? 1, 1), Math.max(totalLines, 1));
    const endLine = Math.min(Math.max(opts.endLine ?? Math.min(startLine + 399, totalLines), startLine), totalLines);
    const maxChars = Math.min(Math.max(opts.maxChars ?? 40_000, 500), 100_000);

    const outLines: string[] = [];
    let chars = 0;
    let truncated = false;
    let actualEnd = startLine - 1;

    for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
      const formatted = `${lineNo}: ${lines[lineNo - 1]}`;
      if (chars + formatted.length + 1 > maxChars && outLines.length > 0) {
        truncated = true;
        break;
      }
      outLines.push(formatted);
      chars += formatted.length + 1;
      actualEnd = lineNo;
    }

    return {
      path: resolved,
      totalLines,
      startLine,
      endLine: actualEnd,
      truncated: truncated || actualEnd < totalLines,
      content: outLines.join("\n"),
    };
  }

  public writeFile(
    filePath: string,
    content: string,
    opts: { createOnly?: boolean } = {},
  ): { path: string; bytesWritten: number; created: boolean } {
    const resolved = this.resolvePath(filePath, { allowMissingLeaf: true });
    const existed = fs.existsSync(resolved);
    if (opts.createOnly && existed) {
      throw new Error(`File already exists and create_only=true: ${resolved}`);
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const buf = Buffer.from(content, "utf8");
    fs.writeFileSync(resolved, buf);
    return { path: resolved, bytesWritten: buf.length, created: !existed };
  }

  public editFile(
    filePath: string,
    oldText: string,
    newText: string,
    opts: { replaceAll?: boolean } = {},
  ): { path: string; replacements: number } {
    if (!oldText) {
      throw new Error("old_text must be non-empty.");
    }
    const resolved = this.resolvePath(filePath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }

    const original = fs.readFileSync(resolved, "utf8");
    const occurrences = original.split(oldText).length - 1;
    if (occurrences === 0) {
      throw new Error(`old_text not found in ${resolved}. Re-read the file to verify exact whitespace.`);
    }
    if (occurrences > 1 && !opts.replaceAll) {
      throw new Error(
        `old_text matched ${occurrences} times in ${resolved}. Provide more surrounding context or set replace_all=true.`,
      );
    }

    const updated = opts.replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, newText);
    fs.writeFileSync(resolved, updated, "utf8");
    return { path: resolved, replacements: opts.replaceAll ? occurrences : 1 };
  }

  public deleteFile(filePath: string): { path: string } {
    const resolved = this.resolvePath(filePath);
    if (this.isRoot(resolved)) {
      throw new Error("Refusing to delete an allowedRoot directory.");
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`delete_file only deletes regular files, not directories: ${resolved}`);
    }
    fs.unlinkSync(resolved);
    return { path: resolved };
  }

  public searchFiles(
    dirPath: string,
    query: string,
    opts: { regex?: boolean; caseSensitive?: boolean; maxResults?: number; fileExt?: string } = {},
  ): { root: string; matches: string[]; truncated: boolean } {
    if (!query) {
      throw new Error("query must be non-empty.");
    }
    const resolved = this.resolvePath(dirPath);
    const maxResults = Math.min(Math.max(opts.maxResults ?? 80, 1), 300);
    const caseSensitive = opts.caseSensitive ?? false;
    const matcher = opts.regex
      ? new RegExp(query, caseSensitive ? "" : "i")
      : null;
    const needle = caseSensitive ? query : query.toLowerCase();
    const extFilter = opts.fileExt ? (opts.fileExt.startsWith(".") ? opts.fileExt.toLowerCase() : `.${opts.fileExt.toLowerCase()}`) : null;

    const matches: string[] = [];
    let truncated = false;

    const walk = (currentDir: string): void => {
      if (truncated) return;
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const item of items) {
        if (truncated) return;
        const full = path.join(currentDir, item.name);
        if (item.isDirectory()) {
          if (DEFAULT_IGNORE_DIRS.has(item.name)) continue;
          walk(full);
          continue;
        }
        if (!item.isFile()) continue;
        if (extFilter && path.extname(item.name).toLowerCase() !== extFilter) continue;

        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 1024 * 1024) continue;

        let buf: Buffer;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        const probe = Math.min(buf.length, 4096);
        let isBinary = false;
        for (let i = 0; i < probe; i++) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }
        if (isBinary) continue;

        const lines = buf.toString("utf8").split(/\r?\n/);
        const rel = path.relative(resolved, full).replace(/\\/g, "/");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hit = matcher
            ? matcher.test(line)
            : (caseSensitive ? line : line.toLowerCase()).includes(needle);
          if (hit) {
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
            const snippet = line.length > 240 ? `${line.slice(0, 240)}...` : line;
            matches.push(`${rel}:${i + 1}: ${snippet}`);
          }
        }
      }
    };

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      walk(resolved);
    } else if (stat.isFile()) {
      const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hit = matcher
          ? matcher.test(line)
          : (caseSensitive ? line : line.toLowerCase()).includes(needle);
        if (hit) {
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
          matches.push(`${path.basename(resolved)}:${i + 1}: ${line.slice(0, 240)}`);
        }
      }
    }

    return { root: resolved, matches, truncated };
  }

  public async runShell(
    command: string,
    cwdInput: string | undefined,
    shellCfg: ShellConfig,
    timeoutMsInput?: number,
  ): Promise<{
    cwd: string;
    exitCode: number | null;
    timedOut: boolean;
    truncated: boolean;
    durationMs: number;
    stdout: string;
    stderr: string;
  }> {
    if (!shellCfg.enabled) {
      throw new Error("Shell execution is disabled in config.json (shell.enabled=false).");
    }

    const cwd = cwdInput ? this.resolvePath(cwdInput) : this.roots[0];
    if (!fs.statSync(cwd).isDirectory()) {
      throw new Error(`cwd is not a directory: ${cwd}`);
    }

    const timeoutMs = Math.min(
      Math.max(timeoutMsInput ?? shellCfg.defaultTimeoutMs, 1000),
      shellCfg.maxTimeoutMs,
    );
    const maxBytes = shellCfg.maxOutputBytes;
    const startedAt = Date.now();

    const isWin = process.platform === "win32";
    const exe = shellCfg.shellPath || (isWin ? "powershell.exe" : "/bin/sh");
    const args = isWin
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`,
        ]
      : ["-c", command];

    return new Promise((resolve, reject) => {
      const child = spawn(exe, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const appendChunk = (target: Buffer[], chunk: Buffer): void => {
        if (totalBytes >= maxBytes) {
          truncated = true;
          return;
        }
        const remaining = maxBytes - totalBytes;
        if (chunk.length > remaining) {
          target.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
        } else {
          target.push(chunk);
          totalBytes += chunk.length;
        }
      };

      child.stdout.on("data", (d: Buffer) => appendChunk(outChunks, d));
      child.stderr.on("data", (d: Buffer) => appendChunk(errChunks, d));

      const timer = setTimeout(() => {
        timedOut = true;
        if (isWin && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          cwd,
          exitCode: code,
          timedOut,
          truncated,
          durationMs: Date.now() - startedAt,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
    });
  }
}
