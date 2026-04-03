#!/usr/bin/env node

/**
 * hermes-claude-code MCP Server
 *
 * Exposes Claude Code CLI as MCP tools so Hermes (or any MCP client)
 * can delegate coding tasks to Claude Code sub-agents.
 *
 * Tools:
 *   claude_code_delegate  – Autonomous coding task (read + write)
 *   claude_code_research  – Read-only exploration / analysis
 *   claude_code_batch     – Run multiple tasks in parallel
 *
 * Claude Code is invoked in print mode (`-p`) with JSON output for
 * structured results and automatic permission handling.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "child_process";
import { randomUUID } from "crypto";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 600_000; // 10 minutes
const MAX_BATCH_SIZE = 5;
const CLAUDE_BIN = process.env.CLAUDE_CODE_BIN || "claude";

// ---------------------------------------------------------------------------
// Core runner
// ---------------------------------------------------------------------------

/**
 * Run Claude Code CLI in print mode with the given prompt.
 *
 * @param {object} opts
 * @param {string} opts.prompt        – The task / question for Claude Code
 * @param {string} [opts.workDir]     – Working directory
 * @param {string} [opts.model]       – Model override (sonnet, opus, haiku)
 * @param {string} [opts.systemPrompt] – Custom system prompt
 * @param {string} [opts.permissionMode] – Permission mode (default: bypassPermissions)
 * @param {string} [opts.sessionId]   – Session ID for continuity
 * @param {boolean} [opts.continueSession] – Continue most recent session
 * @param {number} [opts.maxBudget]   – Max budget in USD
 * @param {string[]} [opts.allowedTools] – Restrict tool access
 * @param {string[]} [opts.addDirs]   – Additional directories to grant access
 * @param {boolean} [opts.jsonOutput] – Return structured JSON output
 * @param {number} [opts.timeout]     – Timeout in ms
 * @returns {Promise<{text: string, sessionId?: string, exitCode: number}>}
 */
function runClaudeCode(opts) {
  return new Promise((resolve, reject) => {
    const {
      prompt,
      workDir,
      model,
      systemPrompt,
      permissionMode = "bypassPermissions",
      sessionId,
      continueSession = false,
      maxBudget,
      allowedTools,
      addDirs,
      jsonOutput = false,
      timeout = DEFAULT_TIMEOUT_MS,
    } = opts;

    const args = ["-p", prompt];

    // Output format
    if (jsonOutput) {
      args.push("--output-format", "json");
    }

    // Permission handling – bypassPermissions lets Claude Code work autonomously
    if (permissionMode) {
      args.push("--permission-mode", permissionMode);
    }

    // Model selection
    if (model) {
      args.push("--model", model);
    }

    // System prompt override
    if (systemPrompt) {
      args.push("--system-prompt", systemPrompt);
    }

    // Session management
    if (sessionId) {
      args.push("--session-id", sessionId);
    } else if (continueSession) {
      args.push("--continue");
    }

    // Budget control
    if (maxBudget) {
      args.push("--max-budget-usd", String(maxBudget));
    }

    // Tool restrictions
    if (allowedTools && allowedTools.length > 0) {
      args.push("--tools", ...allowedTools);
    }

    // Additional directory access
    if (addDirs && addDirs.length > 0) {
      args.push("--add-dir", ...addDirs);
    }

    // Verbose 0 to suppress progress output
    args.push("--verbose", "0");

    const effectiveWorkDir = workDir || process.cwd();

    const proc = spawn(CLAUDE_BIN, args, {
      cwd: effectiveWorkDir,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
      timeout,
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      const result = {
        text: stdout.trim() || "(Claude Code completed with no output)",
        exitCode: code ?? 0,
      };

      // Try to extract session ID from JSON output for continuity
      if (jsonOutput) {
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed.session_id) {
            result.sessionId = parsed.session_id;
          }
          // For JSON mode, return the full parsed result as text
          result.text = JSON.stringify(parsed, null, 2);
        } catch {
          // Not valid JSON, return raw output
        }
      }

      if (code !== 0 && stderr.trim()) {
        result.text += `\n\nstderr:\n${stderr.trim()}`;
      }

      resolve(result);
    });

    proc.on("error", (err) => {
      reject(new Error(`Failed to spawn Claude Code CLI ('${CLAUDE_BIN}'): ${err.message}`));
    });

    // Close stdin so Claude Code doesn't wait for interactive input
    proc.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "hermes-claude-code",
  version: "1.0.0",
});

// --- Tool: claude_code_delegate -------------------------------------------

server.tool(
  "claude_code_delegate",
  `Delegate a coding task to Claude Code CLI, an AI coding agent with full tool access.
Claude Code will autonomously execute the task — reading/writing files, running terminal commands,
searching code, making git commits — and return the result.

Use this to offload implementation sub-tasks: writing functions, creating files, fixing bugs,
refactoring, running tests, creating commits, etc.

Claude Code runs with full permissions (bypassPermissions mode) and works in the specified directory.
Best for self-contained tasks with clear instructions. Each task gets its own isolated session.

IMPORTANT: Provide ALL context the sub-agent needs — it has no memory of your conversation.
Include file paths, error messages, expected behavior, constraints, and any relevant code snippets.`,
  {
    task: z
      .string()
      .describe(
        "Clear, detailed description of the coding task. Be specific about what files to create/edit, what the code should do, and any constraints. Include all necessary context."
      ),
    work_dir: z
      .string()
      .optional()
      .describe(
        "Working directory for Claude Code to operate in. Must be an absolute path. Defaults to the current directory."
      ),
    model: z
      .enum(["sonnet", "opus", "haiku"])
      .optional()
      .describe(
        "Model to use. 'opus' for complex tasks, 'sonnet' for standard work, 'haiku' for simple tasks. Defaults to the user's configured default."
      ),
    system_prompt: z
      .string()
      .optional()
      .describe(
        "Custom system prompt to prepend. Use this to set specific behavior, constraints, or persona for the sub-agent."
      ),
    session_id: z
      .string()
      .optional()
      .describe(
        "Session ID to resume a previous Claude Code session. Enables multi-turn workflows where a sub-agent continues previous work."
      ),
    max_budget_usd: z
      .number()
      .optional()
      .describe(
        "Maximum budget in USD for this task. Claude Code will stop if the budget is exceeded."
      ),
    allowed_tools: z
      .array(z.string())
      .optional()
      .describe(
        "Restrict Claude Code to specific tools (e.g., ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob']). By default, all tools are available."
      ),
    add_dirs: z
      .array(z.string())
      .optional()
      .describe(
        "Additional directories to grant Claude Code access to. Useful for multi-repo tasks."
      ),
  },
  async ({ task, work_dir, model, system_prompt, session_id, max_budget_usd, allowed_tools, add_dirs }) => {
    try {
      const result = await runClaudeCode({
        prompt: task,
        workDir: work_dir,
        model,
        systemPrompt: system_prompt,
        sessionId: session_id,
        maxBudget: max_budget_usd,
        allowedTools: allowed_tools,
        addDirs: add_dirs,
      });

      let responseText = result.text;
      if (result.sessionId) {
        responseText += `\n\n[Session ID: ${result.sessionId} — use this to continue this session]`;
      }

      return {
        content: [{ type: "text", text: responseText }],
        isError: result.exitCode !== 0,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error delegating to Claude Code: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tool: claude_code_research -------------------------------------------

server.tool(
  "claude_code_research",
  `Ask Claude Code to research or explore a codebase question WITHOUT making any changes.
Claude Code will read files, search code, analyze architecture, and report findings.
It will NOT write, edit, or delete any files.

Use this for investigation tasks: understanding code, finding patterns, analyzing dependencies,
reading documentation, tracing call chains, reviewing code quality.`,
  {
    question: z
      .string()
      .describe(
        "The research question or exploration task. Be specific about what you want to understand, which files/directories to look at, and what kind of analysis you need."
      ),
    work_dir: z
      .string()
      .optional()
      .describe("Working directory to explore. Must be an absolute path."),
    model: z
      .enum(["sonnet", "opus", "haiku"])
      .optional()
      .describe("Model to use. Defaults to the user's configured default."),
  },
  async ({ question, work_dir, model }) => {
    const prompt = `IMPORTANT: This is a READ-ONLY research task. Do NOT create, edit, or delete any files. Do NOT run any commands that modify state. Only read, search, and analyze.\n\n${question}`;
    try {
      const result = await runClaudeCode({
        prompt,
        workDir: work_dir,
        model,
        allowedTools: ["Read", "Glob", "Grep", "Bash", "Agent"],
      });

      return {
        content: [{ type: "text", text: result.text }],
        isError: result.exitCode !== 0,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tool: claude_code_batch ----------------------------------------------

server.tool(
  "claude_code_batch",
  `Run multiple Claude Code tasks in PARALLEL. Each task gets its own isolated Claude Code session.
Results are returned together once all tasks complete.

Use this when you have 2-5 independent sub-tasks that can run concurrently:
- Implement multiple features simultaneously
- Research multiple codebases at once
- Run tests while implementing fixes
- Parallel code review across different files

Each task is fully independent — they don't share state or context.
Maximum ${MAX_BATCH_SIZE} tasks per batch.`,
  {
    tasks: z
      .array(
        z.object({
          task: z.string().describe("The coding task description"),
          work_dir: z.string().optional().describe("Working directory for this task"),
          model: z.enum(["sonnet", "opus", "haiku"]).optional().describe("Model for this task"),
          system_prompt: z.string().optional().describe("Custom system prompt for this task"),
          read_only: z.boolean().optional().describe("If true, restrict to read-only tools"),
          max_budget_usd: z.number().optional().describe("Budget limit for this task"),
        })
      )
      .min(1)
      .max(MAX_BATCH_SIZE)
      .describe(`Array of 1-${MAX_BATCH_SIZE} tasks to run in parallel.`),
  },
  async ({ tasks }) => {
    const startTime = Date.now();

    const promises = tasks.map(async (t, index) => {
      const taskStart = Date.now();
      try {
        const opts = {
          prompt: t.read_only
            ? `IMPORTANT: READ-ONLY task. Do NOT create, edit, or delete files.\n\n${t.task}`
            : t.task,
          workDir: t.work_dir,
          model: t.model,
          systemPrompt: t.system_prompt,
          maxBudget: t.max_budget_usd,
        };

        if (t.read_only) {
          opts.allowedTools = ["Read", "Glob", "Grep", "Bash", "Agent"];
        }

        const result = await runClaudeCode(opts);
        const duration = ((Date.now() - taskStart) / 1000).toFixed(1);

        return {
          index,
          status: result.exitCode === 0 ? "completed" : "failed",
          result: result.text,
          duration_seconds: parseFloat(duration),
          session_id: result.sessionId,
        };
      } catch (err) {
        const duration = ((Date.now() - taskStart) / 1000).toFixed(1);
        return {
          index,
          status: "error",
          result: `Error: ${err.message}`,
          duration_seconds: parseFloat(duration),
        };
      }
    });

    const results = await Promise.all(promises);
    const totalDuration = ((Date.now() - startTime) / 1000).toFixed(1);

    // Format results
    const lines = [`Batch complete: ${results.length} tasks in ${totalDuration}s\n`];

    for (const r of results) {
      const icon = r.status === "completed" ? "✓" : "✗";
      const taskDesc = tasks[r.index].task.substring(0, 60);
      lines.push(`--- [${icon}] Task ${r.index + 1}: ${taskDesc}${tasks[r.index].task.length > 60 ? "..." : ""} (${r.duration_seconds}s) ---`);
      lines.push(r.result);
      if (r.session_id) {
        lines.push(`[Session: ${r.session_id}]`);
      }
      lines.push("");
    }

    const completedCount = results.filter((r) => r.status === "completed").length;
    const allSuccess = completedCount === results.length;

    return {
      content: [{ type: "text", text: lines.join("\n") }],
      isError: !allSuccess,
    };
  }
);

// --- Tool: claude_code_continue -------------------------------------------

server.tool(
  "claude_code_continue",
  `Continue a previous Claude Code session with a follow-up message.
Use this to send additional instructions to a Claude Code session that was started
with claude_code_delegate. The session retains all context from previous turns.

Useful for iterative workflows:
1. Delegate initial task → get session_id
2. Review results
3. Continue with "now add tests" or "fix the error in line 42"`,
  {
    message: z
      .string()
      .describe("Follow-up message or additional instructions for the existing session."),
    session_id: z
      .string()
      .describe("Session ID from a previous claude_code_delegate call."),
    work_dir: z
      .string()
      .optional()
      .describe("Working directory (should match the original session)."),
    model: z
      .enum(["sonnet", "opus", "haiku"])
      .optional()
      .describe("Model override for this continuation."),
  },
  async ({ message, session_id, work_dir, model }) => {
    try {
      const result = await runClaudeCode({
        prompt: message,
        workDir: work_dir,
        model,
        sessionId: session_id,
      });

      let responseText = result.text;
      if (result.sessionId) {
        responseText += `\n\n[Session ID: ${result.sessionId}]`;
      }

      return {
        content: [{ type: "text", text: responseText }],
        isError: result.exitCode !== 0,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error continuing session: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
