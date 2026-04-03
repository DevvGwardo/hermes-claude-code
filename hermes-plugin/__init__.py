"""
Hermes Plugin: Claude Code Delegation
======================================

Registers tools that let Hermes delegate coding tasks to Claude Code CLI.
Each task spawns `claude -p` in a subprocess and returns the result.

Tools:
  claude_code_delegate  – Autonomous coding task (read + write)
  claude_code_research  – Read-only exploration / analysis
  claude_code_batch     – Run multiple tasks in parallel
"""

import json
import logging
import os
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = 600  # 10 minutes
MAX_BATCH_SIZE = 5
CLAUDE_BIN = os.environ.get("CLAUDE_CODE_BIN", "claude")


def _find_claude():
    """Find the claude CLI binary."""
    path = shutil.which(CLAUDE_BIN)
    if not path:
        path = shutil.which("claude")
    return path


def _run_claude_code(
    prompt,
    work_dir=None,
    model=None,
    system_prompt=None,
    permission_mode="bypassPermissions",
    session_id=None,
    max_budget=None,
    allowed_tools=None,
    add_dirs=None,
    timeout=DEFAULT_TIMEOUT,
):
    """Run Claude Code CLI in print mode and return the output."""
    claude_path = _find_claude()
    if not claude_path:
        return {
            "text": "Error: Claude Code CLI ('claude') not found in PATH. Install it from https://claude.ai/download",
            "exit_code": 1,
        }

    args = [claude_path, "-p", prompt]

    if permission_mode:
        args.extend(["--permission-mode", permission_mode])

    if model:
        args.extend(["--model", model])

    if system_prompt:
        args.extend(["--system-prompt", system_prompt])

    if session_id:
        args.extend(["--session-id", session_id])

    if max_budget:
        args.extend(["--max-budget-usd", str(max_budget)])

    if allowed_tools:
        args.extend(["--tools"] + list(allowed_tools))

    if add_dirs:
        args.extend(["--add-dir"] + list(add_dirs))

    args.extend(["--verbose", "0"])

    effective_cwd = work_dir or os.getcwd()

    try:
        result = subprocess.run(
            args,
            cwd=effective_cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
        )

        output = result.stdout.strip() or "(Claude Code completed with no output)"
        if result.returncode != 0 and result.stderr.strip():
            output += f"\n\nstderr:\n{result.stderr.strip()}"

        return {"text": output, "exit_code": result.returncode}

    except subprocess.TimeoutExpired:
        return {
            "text": f"Error: Claude Code timed out after {timeout}s",
            "exit_code": 1,
        }
    except Exception as exc:
        return {
            "text": f"Error running Claude Code: {exc}",
            "exit_code": 1,
        }


# ---------------------------------------------------------------------------
# Tool handlers
# ---------------------------------------------------------------------------


def handle_delegate(args, **kwargs):
    """Handle claude_code_delegate tool calls."""
    task = args.get("task", "")
    if not task.strip():
        return json.dumps({"error": "No task provided"})

    result = _run_claude_code(
        prompt=task,
        work_dir=args.get("work_dir"),
        model=args.get("model"),
        system_prompt=args.get("system_prompt"),
        session_id=args.get("session_id"),
        max_budget=args.get("max_budget_usd"),
        allowed_tools=args.get("allowed_tools"),
        add_dirs=args.get("add_dirs"),
    )

    return json.dumps(
        {
            "status": "completed" if result["exit_code"] == 0 else "failed",
            "output": result["text"],
            "exit_code": result["exit_code"],
        },
        ensure_ascii=False,
    )


def handle_research(args, **kwargs):
    """Handle claude_code_research tool calls."""
    question = args.get("question", "")
    if not question.strip():
        return json.dumps({"error": "No question provided"})

    prompt = (
        "IMPORTANT: This is a READ-ONLY research task. "
        "Do NOT create, edit, or delete any files. "
        "Do NOT run any commands that modify state. "
        "Only read, search, and analyze.\n\n"
        f"{question}"
    )

    result = _run_claude_code(
        prompt=prompt,
        work_dir=args.get("work_dir"),
        model=args.get("model"),
        allowed_tools=["Read", "Glob", "Grep", "Bash", "Agent"],
    )

    return json.dumps(
        {
            "status": "completed" if result["exit_code"] == 0 else "failed",
            "output": result["text"],
            "exit_code": result["exit_code"],
        },
        ensure_ascii=False,
    )


def handle_batch(args, **kwargs):
    """Handle claude_code_batch tool calls."""
    tasks = args.get("tasks", [])
    if not tasks:
        return json.dumps({"error": "No tasks provided"})

    tasks = tasks[:MAX_BATCH_SIZE]
    overall_start = time.monotonic()
    results = []

    def run_one(index, task_spec):
        task_start = time.monotonic()
        prompt = task_spec.get("task", "")
        if task_spec.get("read_only"):
            prompt = (
                "IMPORTANT: READ-ONLY task. Do NOT create, edit, or delete files.\n\n"
                + prompt
            )

        opts = {
            "prompt": prompt,
            "work_dir": task_spec.get("work_dir"),
            "model": task_spec.get("model"),
            "system_prompt": task_spec.get("system_prompt"),
            "max_budget": task_spec.get("max_budget_usd"),
        }

        if task_spec.get("read_only"):
            opts["allowed_tools"] = ["Read", "Glob", "Grep", "Bash", "Agent"]

        result = _run_claude_code(**opts)
        duration = round(time.monotonic() - task_start, 2)

        return {
            "task_index": index,
            "status": "completed" if result["exit_code"] == 0 else "failed",
            "output": result["text"],
            "duration_seconds": duration,
        }

    with ThreadPoolExecutor(max_workers=min(len(tasks), MAX_BATCH_SIZE)) as executor:
        futures = {
            executor.submit(run_one, i, t): i for i, t in enumerate(tasks)
        }
        for future in as_completed(futures):
            try:
                results.append(future.result())
            except Exception as exc:
                idx = futures[future]
                results.append(
                    {
                        "task_index": idx,
                        "status": "error",
                        "output": str(exc),
                        "duration_seconds": 0,
                    }
                )

    results.sort(key=lambda r: r["task_index"])
    total_duration = round(time.monotonic() - overall_start, 2)

    return json.dumps(
        {"results": results, "total_duration_seconds": total_duration},
        ensure_ascii=False,
    )


# ---------------------------------------------------------------------------
# Check function
# ---------------------------------------------------------------------------


def check_claude_code():
    """Check if Claude Code CLI is available."""
    return _find_claude() is not None


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

DELEGATE_SCHEMA = {
    "name": "claude_code_delegate",
    "description": (
        "Delegate a coding task to Claude Code CLI, an AI coding agent with full tool access. "
        "Claude Code will autonomously execute the task — reading/writing files, running terminal "
        "commands, searching code, making git commits — and return the result.\n\n"
        "Use this to offload implementation sub-tasks: writing functions, creating files, "
        "fixing bugs, refactoring, running tests, creating commits, etc.\n\n"
        "IMPORTANT: Provide ALL context the sub-agent needs — it has no memory of your conversation. "
        "Include file paths, error messages, expected behavior, constraints, and relevant code snippets."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "task": {
                "type": "string",
                "description": "Clear, detailed description of the coding task.",
            },
            "work_dir": {
                "type": "string",
                "description": "Working directory (absolute path). Defaults to current directory.",
            },
            "model": {
                "type": "string",
                "enum": ["sonnet", "opus", "haiku"],
                "description": "Model to use. opus=complex, sonnet=standard, haiku=simple.",
            },
            "system_prompt": {
                "type": "string",
                "description": "Custom system prompt for the sub-agent.",
            },
            "session_id": {
                "type": "string",
                "description": "Resume a previous session for multi-turn workflows.",
            },
            "max_budget_usd": {
                "type": "number",
                "description": "Maximum budget in USD.",
            },
            "allowed_tools": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Restrict to specific tools (e.g., ['Read', 'Write', 'Edit', 'Bash']).",
            },
            "add_dirs": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Additional directories to grant access to.",
            },
        },
        "required": ["task"],
    },
}

RESEARCH_SCHEMA = {
    "name": "claude_code_research",
    "description": (
        "Ask Claude Code to research or explore a codebase question WITHOUT making changes. "
        "Claude Code will read files, search code, analyze architecture, and report findings. "
        "It will NOT write, edit, or delete any files.\n\n"
        "Use for: understanding code, finding patterns, analyzing dependencies, "
        "reading documentation, tracing call chains, reviewing code quality."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "question": {
                "type": "string",
                "description": "The research question or exploration task.",
            },
            "work_dir": {
                "type": "string",
                "description": "Working directory to explore (absolute path).",
            },
            "model": {
                "type": "string",
                "enum": ["sonnet", "opus", "haiku"],
                "description": "Model to use.",
            },
        },
        "required": ["question"],
    },
}

BATCH_SCHEMA = {
    "name": "claude_code_batch",
    "description": (
        f"Run up to {MAX_BATCH_SIZE} Claude Code tasks in PARALLEL. "
        "Each task gets its own isolated session. Results are returned together.\n\n"
        "Use for independent sub-tasks that can run concurrently: "
        "implementing multiple features, researching multiple codebases, "
        "running tests while implementing fixes, parallel code review."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "tasks": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "task": {"type": "string", "description": "Task description"},
                        "work_dir": {"type": "string", "description": "Working directory"},
                        "model": {
                            "type": "string",
                            "enum": ["sonnet", "opus", "haiku"],
                        },
                        "system_prompt": {"type": "string"},
                        "read_only": {
                            "type": "boolean",
                            "description": "If true, restrict to read-only tools",
                        },
                        "max_budget_usd": {"type": "number"},
                    },
                    "required": ["task"],
                },
                "maxItems": MAX_BATCH_SIZE,
                "description": f"Array of 1-{MAX_BATCH_SIZE} tasks to run in parallel.",
            },
        },
        "required": ["tasks"],
    },
}


# ---------------------------------------------------------------------------
# Plugin entry point
# ---------------------------------------------------------------------------


def register(ctx):
    """Register Claude Code delegation tools with Hermes."""
    ctx.register_tool(
        name="claude_code_delegate",
        toolset="claude_code",
        schema=DELEGATE_SCHEMA,
        handler=handle_delegate,
        check_fn=check_claude_code,
        description="Delegate coding task to Claude Code CLI",
        emoji="\U0001f916",  # 🤖
    )

    ctx.register_tool(
        name="claude_code_research",
        toolset="claude_code",
        schema=RESEARCH_SCHEMA,
        handler=handle_research,
        check_fn=check_claude_code,
        description="Research codebase via Claude Code CLI",
        emoji="\U0001f50d",  # 🔍
    )

    ctx.register_tool(
        name="claude_code_batch",
        toolset="claude_code",
        schema=BATCH_SCHEMA,
        handler=handle_batch,
        check_fn=check_claude_code,
        description="Run parallel Claude Code tasks",
        emoji="\u26a1",  # ⚡
    )

    logger.info("Claude Code delegation plugin loaded (3 tools registered)")
