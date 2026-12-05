import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AntigravityBridge } from "./antigravity.js";
import type { AppConfig } from "./config.js";
import type { WorkspaceSandbox } from "./sandbox.js";

function ok(data: unknown) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text }],
  };
}

function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

export function createLocalCoderMcpServer(
  cfg: AppConfig,
  sandbox: WorkspaceSandbox,
  antigravity: AntigravityBridge,
): McpServer {
  const server = new McpServer({
    name: "gemini-local-coder-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "list_roots",
    {
      title: "List Allowed Workspace Roots",
      description:
        "Returns the local directories that this MCP server is allowed to access, plus enabled capabilities (shell, Antigravity bridge). Call this first to know valid base paths.",
      inputSchema: {},
    },
    async () =>
      ok({
        allowedRoots: sandbox.roots,
        shellEnabled: cfg.shell.enabled,
        antigravityEnabled: cfg.antigravity.enabled,
        platform: process.platform,
      }),
  );

  server.registerTool(
    "list_directory",
    {
      title: "List Directory Tree",
      description:
        "Lists files and subdirectories inside an allowed directory (skips .git, node_modules, dist, build, .venv by default).",
      inputSchema: {
        path: z.string().describe("Absolute path or path relative to the first allowed root."),
        max_depth: z.number().int().min(1).max(5).optional().describe("Tree recursion depth (1..5, default 2)."),
        max_entries: z.number().int().min(1).max(1000).optional().describe("Maximum entries to return (default 250)."),
        include_hidden: z.boolean().optional().describe("Include dot-files/dot-directories (default false)."),
      },
    },
    async ({ path: dirPath, max_depth, max_entries, include_hidden }) => {
      try {
        return ok(
          sandbox.listDirectory(dirPath, {
            maxDepth: max_depth,
            maxEntries: max_entries,
            includeHidden: include_hidden,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "read_file",
    {
      title: "Read Text File",
      description:
        "Reads a UTF-8 text file with 1-based line numbers. Supports line ranges so large files can be inspected incrementally.",
      inputSchema: {
        path: z.string().describe("Absolute path or path relative to the first allowed root."),
        start_line: z.number().int().min(1).optional().describe("First line to read (1-based, default 1)."),
        end_line: z.number().int().min(1).optional().describe("Last line to read (inclusive, default start_line + 399)."),
      },
    },
    async ({ path: filePath, start_line, end_line }) => {
      try {
        const res = sandbox.readFile(filePath, {
          startLine: start_line,
          endLine: end_line,
        });
        const header = `File: ${res.path} (lines ${res.startLine}-${res.endLine} of ${res.totalLines}${res.truncated ? ", truncated" : ""})`;
        return ok(`${header}\n${res.content}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "write_file",
    {
      title: "Write or Create File",
      description:
        "Creates a new text file or overwrites an existing file inside allowedRoots. Automatically creates missing parent directories.",
      inputSchema: {
        path: z.string().describe("Target file path inside allowedRoots."),
        content: z.string().describe("Full UTF-8 text content to write."),
        create_only: z
          .boolean()
          .optional()
          .describe("If true, fails if the file already exists (default false)."),
      },
    },
    async ({ path: filePath, content, create_only }) => {
      try {
        return ok(sandbox.writeFile(filePath, content, { createOnly: create_only }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "edit_file",
    {
      title: "Surgical Text Replace in File",
      description:
        "Replaces an exact text block in an existing file. Safer than rewriting whole files. Errors if old_text is missing or ambiguous unless replace_all=true.",
      inputSchema: {
        path: z.string().describe("Target file path inside allowedRoots."),
        old_text: z.string().describe("Exact text to find (including indentation/newlines)."),
        new_text: z.string().describe("Replacement text."),
        replace_all: z.boolean().optional().describe("Replace all occurrences instead of requiring a unique match."),
      },
    },
    async ({ path: filePath, old_text, new_text, replace_all }) => {
      try {
        return ok(sandbox.editFile(filePath, old_text, new_text, { replaceAll: replace_all }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "delete_file",
    {
      title: "Delete File",
      description: "Deletes a single regular file inside allowedRoots (cannot delete directories or root folders).",
      inputSchema: {
        path: z.string().describe("File path to delete."),
      },
    },
    async ({ path: filePath }) => {
      try {
        return ok(sandbox.deleteFile(filePath));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "search_files",
    {
      title: "Search Text Across Files",
      description:
        "Recursively searches text files in a directory for a literal string or regex, returning relative file:line:text matches.",
      inputSchema: {
        path: z.string().describe("Directory or file path inside allowedRoots."),
        query: z.string().describe("Literal text or regex pattern to search for."),
        regex: z.boolean().optional().describe("Treat query as a regular expression (default false)."),
        case_sensitive: z.boolean().optional().describe("Case-sensitive search (default false)."),
        file_ext: z.string().optional().describe("Optional extension filter, e.g. '.ts' or 'py'."),
        max_results: z.number().int().min(1).max(300).optional().describe("Maximum matching lines (default 80)."),
      },
    },
    async ({ path: targetPath, query, regex, case_sensitive, file_ext, max_results }) => {
      try {
        return ok(
          sandbox.searchFiles(targetPath, query, {
            regex,
            caseSensitive: case_sensitive,
            fileExt: file_ext,
            maxResults: max_results,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "run_command",
    {
      title: "Run Local Shell Command",
      description:
        "Runs a non-interactive shell command (PowerShell on Windows) inside a directory within allowedRoots for building, linting, running tests, or git commands.",
      inputSchema: {
        command: z.string().describe("Command line to execute."),
        cwd: z.string().optional().describe("Working directory inside allowedRoots (defaults to first allowed root)."),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(300_000)
          .optional()
          .describe("Timeout in milliseconds (default 60000, max 300000)."),
      },
    },
    async ({ command, cwd, timeout_ms }) => {
      try {
        return ok(await sandbox.runShell(command, cwd, cfg.shell, timeout_ms));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "git_status_diff",
    {
      title: "Git Status and Diff",
      description:
        "Returns git status (--short --branch), optional diff (unstaged or staged), and recent commits for a repository inside allowedRoots.",
      inputSchema: {
        cwd: z.string().describe("Repository directory inside allowedRoots."),
        include_diff: z.boolean().optional().describe("Include `git diff` output (default true)."),
        staged: z.boolean().optional().describe("Show staged diff (`git diff --cached`) instead of unstaged."),
        recent_commits: z.number().int().min(0).max(20).optional().describe("Include last N commit summaries (default 5)."),
      },
    },
    async ({ cwd, include_diff = true, staged = false, recent_commits = 5 }) => {
      try {
        const parts = ["git status --short --branch"];
        if (recent_commits > 0) {
          parts.push(`Write-Output '--- LOG ---'; git log -n ${recent_commits} --oneline`);
        }
        if (include_diff) {
          parts.push(`Write-Output '--- DIFF ---'; git diff ${staged ? "--cached" : ""}`);
        }
        return ok(await sandbox.runShell(parts.join("; "), cwd, cfg.shell, 30_000));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "antigravity_new_session",
    {
      title: "Start Antigravity Session",
      description:
        "Creates a new Antigravity conversation session via local `agentapi new-conversation` and returns its conversation ID / output.",
      inputSchema: {
        prompt: z.string().describe("Initial prompt to send to the new Antigravity session."),
        title: z.string().optional().describe("Optional human-readable title for the session."),
        model: z
          .string()
          .optional()
          .describe("Optional model alias or ID (e.g. 'flash', 'pro', 'gemini-4-neon-medium')."),
        profile: z.string().optional().describe("Optional Antigravity profile name."),
      },
    },
    async ({ prompt, title, model, profile }) => {
      try {
        return ok(await antigravity.newConversation({ prompt, title, model, profile }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "antigravity_session_status",
    {
      title: "Get Antigravity Session Metadata",
      description: "Reads metadata and run state for an existing Antigravity conversation ID via `agentapi`.",
      inputSchema: {
        conversation_id: z.string().describe("Antigravity conversation ID."),
      },
    },
    async ({ conversation_id }) => {
      try {
        return ok(await antigravity.getConversationMetadata(conversation_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "antigravity_send_message",
    {
      title: "Send Message to Antigravity Session",
      description: "Sends a follow-up message to an existing Antigravity conversation ID via `agentapi send-message`.",
      inputSchema: {
        conversation_id: z.string().describe("Target Antigravity conversation ID."),
        content: z.string().describe("Message text to send."),
        title: z.string().optional().describe("Optional message/session title."),
      },
    },
    async ({ conversation_id, content, title }) => {
      try {
        return ok(await antigravity.sendMessage({ recipientId: conversation_id, content, title }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
