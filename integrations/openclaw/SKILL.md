---
name: loki-mode-openclaw
description: "Launch Loki Mode autonomous SDLC agent. Handles PRD-to-deployment with minimal human intervention. Invoke for multi-phase development tasks, bug fixing campaigns, or full product builds."
---

# Loki Mode - OpenClaw Skill

## When to use
- User asks to "build", "implement", or "develop" a feature from a PRD
- User provides a requirements document and wants autonomous execution
- User says "loki mode" or references autonomous development
- User wants to run a full SDLC cycle on a codebase

## Prerequisites
- `loki` CLI installed on the host (via `npm install -g loki-mode` or Homebrew)
- One of: Claude Code or opencode installed
- Corresponding API key set (ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_API_KEY)

## How to invoke

### Start a session
Use the bash tool with background mode:
```
bash(command: "loki start <prd-path> --detach", pty: true, background: true, workdir: "<project-dir>")
```

Key flags:
- `--detach` (alias `--bg`): Background run (outlives the tool call); output goes to `.loki/logs/detached-*.log`
- `--provider <claude|opencode>`: Select AI provider (default: claude)
- `--budget <amount>`: Cost cap in USD for the run

### Monitor progress
Poll status every 30 seconds:
```
bash(command: "loki status --json", workdir: "<project-dir>")
```

The JSON output contains, among others:
- `run_id`: Run id; null means no run is recorded here
- `ref`: Issue ref, or null for a text or file task
- `state`: received, prepared, planned, executing, validating, ready_to_ship, delivering, observing, completed, waiting_for_input, budget_stopped, failed, cancelled, stalled
- `stage`: Stage now running, or null
- `blockers`: List of blocker strings
- `elapsed_s`: Seconds since the run started
- `usd_so_far` / `cost_usd`: Measured cost in USD; null means not measured
- `outcome`: The run's verdict or what it is doing
- `pr_url`: Pull request URL, or null
- `result`: Present once the run has ended; `result.label` is how it ended and `result.next.say` what to do next

A null or missing value is unknown, not zero. `completed` does not mean verified: report it as verified only when `result.label` (or `outcome`) says VERIFIED.

### Report progress to channel
After each poll, summarize changes:
- State and stage changes ("executing, stage implement")
- Cost and elapsed time ("$4.50, running for 45 minutes"; say unknown when null)
- Anything that needs attention: stalled, failed, budget_stopped, waiting_for_input

### Control commands
- Pause: `bash(command: "loki pause", workdir: "<project-dir>")`
- Resume: `bash(command: "loki resume", workdir: "<project-dir>")`
- Stop: `bash(command: "loki stop", workdir: "<project-dir>")`
- Status: `bash(command: "loki status", workdir: "<project-dir>")`
- Follow events: `bash(command: "loki status --follow", workdir: "<project-dir>")`

### Session complete
When `state` is completed, failed, cancelled, budget_stopped or waiting_for_input:
1. Run `loki status --json` for the final summary
2. Run `git log --oneline -20` to show commits made
3. Report `result.label` (or `outcome`), the PR URL, cost and elapsed time

## Critical rules
- ALWAYS use --detach (the run must outlive the tool call)
- NEVER run loki in the OpenClaw workspace directory itself
- Poll status rather than watching stdout (a detached run writes to its log)
- If a run fails or stalls, read `.loki/logs/detached-*.log` and `loki status` before restarting
- Include cost in every progress update; say unknown when it is not measured
