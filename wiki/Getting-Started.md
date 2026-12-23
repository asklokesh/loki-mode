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
npm install -g loki-mode   # works without Bun (bash fallback)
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
loki logs --follow
```

---

## Quick Examples

### Start from GitHub Issue

```bash
# Use a GitHub issue as the spec (converts issue body to a PRD and starts)
loki issue https://github.com/owner/repo/issues/123 --start
```

### Run in Background

```bash
loki start my-app.md --background
loki logs --follow  # Monitor progress
```

### Use Different Provider

```bash
# opencode with an OpenRouter model (needs OPENROUTER_API_KEY)
loki start my-app.md --provider opencode --model openrouter/deepseek/deepseek-v3.2
```

### Enable Parallel Mode

```bash
loki start my-app.md --parallel
```

---

## Session Control

| Command | Description |
|---------|-------------|
| `loki status` | Check current session status |
| `loki pause` | Pause after current phase |
| `loki resume` | Resume paused session |
| `loki stop` | Stop the current folder's session (use `--all` for all folders) |
| `loki logs` | View recent output |
| `loki logs -f` | Follow logs in real-time |

---

## Configuration (Optional)

Create `.loki/config.yaml` in your project:

```yaml
core:
  max_retries: 50

dashboard:
  enabled: true
  port: 57374   # LOKI_DASHBOARD_PORT; the Control Plane ignores it and uses 47821

notifications:
  enabled: true
```

Or set environment variables:

```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/..."
export LOKI_MAX_RETRIES=100
```

---

## Next Steps

- [[CLI Reference]] - Full command documentation
- [[Configuration]] - All configuration options
- [[Use Cases]] - Real-world examples
- [[Enterprise Features]] - Auth, audit, sandbox
