# Getting Started

Get Loki Mode running in under 5 minutes.

---

## Prerequisites

- **Bun**, **Node.js 20+** or **Homebrew** (macOS/Linux)
- **Claude Code CLI** installed and authenticated
- A spec describing what to build -- a PRD markdown file, GitHub issue, YAML feature brief, or any natural-language description

---

## Quick start (Loki 10 engine)

```bash
loki doctor
loki "fix the login redirect loop" --no-pr   # a task
loki owner/repo#123                          # a GitHub, GitLab or Jira issue to a pull request
loki verify                                  # re-check the newest signed receipt
```

The legacy engine was removed; the walkthrough below was written for it and may not match what `loki start` does now. See [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

---

## Installation

### Option 1: Bun (recommended) or npm

```bash
bun install -g loki-mode
npm install -g loki-mode   # brings Bun as an optional dependency; loki start needs Bun
```

### Option 2: Homebrew (macOS/Linux)

```bash
brew install asklokesh/tap/loki-mode
```

### Option 3: Docker

```bash
docker pull asklokesh/loki-mode
```

### Verify Installation

```bash
loki --version
# Output: Loki Mode v<installed version>
```

---

## Your First Session

### Step 1: Create a spec

A spec can be a PRD markdown file, a GitHub issue, or a YAML brief. The simplest is a markdown PRD. Create a file called `my-app.md`:

```markdown
# My Todo App

## Overview
Build a simple todo application with React and localStorage.

## Requirements
- [ ] Add new todos with a text input
- [ ] Mark todos as complete
- [ ] Delete todos
- [ ] Persist todos in localStorage
- [ ] Responsive design

## Tech Stack
- React 18
- TypeScript
- TailwindCSS
```

### Step 2: Start Loki Mode

```bash
# Launch Claude with autonomous permissions
claude --dangerously-skip-permissions

# In Claude, invoke:
# "Loki Mode with spec at my-app.md"
# (also accepts: "with PRD at my-app.md", "from issue #42", etc.)
```

Or use the CLI directly:

```bash
loki start my-app.md
```

### Step 3: Monitor Progress

Open the dashboard:

```bash
loki dashboard open
```

Or check status via CLI:

```bash
loki status
loki status --follow
```

---

## Quick Examples

### Start from GitHub Issue

```bash
# Use a GitHub issue as the spec
loki start https://github.com/owner/repo/issues/123
```

### Run in Background

```bash
loki start my-app.md --background
loki status --follow  # Monitor progress
```

### Use Different Provider

```bash
# opencode with an OpenRouter model (needs OPENROUTER_API_KEY)
loki start my-app.md --provider opencode --model openrouter/deepseek/deepseek-v3.2
```

### Run Several Issues at Once

```bash
loki start owner/repo --label bug --parallel 2
```

---

## Session Control

| Command | Description |
|---------|-------------|
| `loki status` | Check current session status |
| `loki pause` | Pause at the next stage boundary |
| `loki resume` | Resume paused session |
| `loki stop` | Stop the current folder's session (use `--all` for all folders) |
| `loki status --follow` | Follow run events in real time |

---

## Configuration (Optional)

Create `loki.yaml` in your project:

```yaml
budgets:
  per_run: 5   # USD spend cap for one run
```

Or set environment variables:

```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/..."
```

---

## Next Steps

- [[CLI Reference]] - Full command documentation
- [[Configuration]] - All configuration options
- [[Use Cases]] - Real-world examples
- [[Enterprise Features]] - Auth, audit, sandbox
