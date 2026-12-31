# Frequently Asked Questions

---

## General

### What is Loki Mode?

Loki Mode is an autonomous AI development orchestrator that transforms a spec -- a PRD markdown file, GitHub issue, YAML brief, or any natural-language description of what to build -- into a fully deployed application with minimal human intervention. It manages multiple AI agents, runs comprehensive SDLC phases, and learns from every session.

### Why is it called "Loki Mode"?

Named after the Norse god of mischief, Loki Mode operates autonomously and can surprise you with what it accomplishes. Like its namesake, it's clever, persistent, and gets things done through unconventional means.

### Is Loki Mode free?

Yes, Loki Mode is entirely free. It is source-available under the BUSL-1.1 license. You can provide your own API keys for Claude or OpenRouter (or use free local models through opencode), which may have their own pricing, but Loki Mode itself costs nothing.

### What AI providers are supported?

- **Claude Code** (Full features - recommended)
- **Anthropic API key through the Agent SDK** (same claude provider, no CLI login)
- **opencode** (any model, including OpenRouter; sequential)
- **Codex** and **Gemini CLI** (in a container, limited)
- **Loki's own loop** (any model behind an API, in a container)

cline and aider were removed; selecting one exits 2 with a line naming the ones Loki supports.

---

## Getting Started

### How do I install Loki Mode?

```bash
# npm (recommended)
npm install -g loki-mode

# Homebrew
brew install asklokesh/tap/loki-mode

# Docker
docker pull asklokesh/loki-mode
```

### What are the prerequisites?

- Node.js 20+ (for npm install)
- Claude Code CLI installed and authenticated
- A spec describing what you want to build (PRD markdown file, GitHub issue, or YAML feature brief)

### How do I write a good spec?

A spec is any clear description of what to build. The most common format is a markdown PRD. Include:
- Clear overview of what to build
- Requirements as checkboxes `- [ ]`
- Tech stack preferences
- Any constraints or special requirements

Example:
```markdown
# My App

## Overview
Build a todo app with React.

## Requirements
- [ ] Add/edit/delete todos
- [ ] Mark as complete
- [ ] Persist in localStorage

## Tech Stack
- React 18
- TypeScript
- TailwindCSS
```

---

## Usage

### How do I start a session?

```bash
# Option 1: CLI with a PRD markdown file
loki start ./my-prd.md

# Option 2: CLI with a GitHub issue as the spec
loki start owner/repo#123

# Option 3: In Claude
# "Loki Mode with spec at ./my-prd.md"
```

### How do I stop a session?

```bash
loki stop
```

### Can I pause and resume?

Yes:
```bash
loki pause   # Pause at the next stage boundary
loki resume  # Continue
```

### How do I monitor progress?

```bash
# Dashboard (web UI)
loki dashboard open

# CLI
loki status
loki status --follow
```

### What if something goes wrong?

```bash
loki stop          # Stop execution
loki status        # See how the run ended
loki start ./prd.md  # Try again
```

---

## Features

### Can it work on several things at once?

Yes, several issues at once, each in its own worktree:
```bash
loki start owner/repo --label L --parallel K
```

### What is cross-project learning?

Loki Mode keeps lessons learned from merged pull request reviews (`loki memory learn <owner/repo#PR>`) and injects them into later runs. View them with:

```bash
loki memory list
loki memory search "authentication"
```

### How do notifications work?

Set a channel once (webhook, email, Slack or Teams) and runs tell you when they need an answer or finish. A run in a terminal also shows the notice on your own screen (`LOKI_NOTIFY_DESKTOP=0` turns that off). See [[Notifications]].

```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/..."
loki control notify test
```

### What enterprise features are available?

- Token-based API authentication
- A per-run event log and signed receipt (`.loki/runs/<run id>/`, checked with `loki verify`), and a record of actions taken through the Control Plane (`GET /v1/audit`); see [[Audit Logging]]
- Container isolation (`--isolation container`)
- Project registry for multi-project management
- Staged autonomy for approval gates

The run records need no setup. API authentication is opt-in on the Control Plane:
```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # owner token
```

---

## Providers

### Which provider should I use?

**Claude Code** (recommended) for:
- Complex projects
- Task tool subagents needed
- Best quality results

**opencode** for:
- OpenRouter or other non-Claude models
- Local models
- Cost optimization

### What does opencode not support?

With opencode, some features aren't available:
- No parallel agents (sequential only)
- No Task tool (subagents)

Loki Mode automatically adjusts to work within these limitations.

### Can I switch providers mid-session?

No, provider is set at session start. To change:

```bash
loki stop
loki start ./prd.md --provider opencode
```

---

## Configuration

### Where is the config file?

- `loki.yaml` in the repository root, then `~/.loki/loki.yaml`

`.loki/config.yaml` and `~/.config/loki-mode/config.yaml` are not read by a `loki start` run.

### Do I need a config file?

No, defaults work great. Config is only needed for customization.

### Can I use environment variables?

Yes. The supported settings are listed in [docs/environment-variables.md](https://github.com/asklokesh/loki-mode/blob/main/docs/environment-variables.md), for example:

```bash
export LOKI_PROVIDER=opencode
export LOKI_BUDGET_LIMIT=5
```

---

## Troubleshooting

### Why did my session fail?

Check the run's status and its event log:
```bash
loki status
ls .loki/runs/<run id>/   # events.jsonl and receipt.json
```

Common causes:
- A provider usage limit (the run waits for it to reset)
- Spec too vague (PRD or issue lacks acceptance criteria)
- Missing dependencies
- Authentication expired

### How do I reset everything?

```bash
loki stop
rm -rf .loki/  # Removes this project's run records and saved state
```

### Why is it slow?

Run `loki status --follow` to see which stage the time goes to.

---

## Security

### Is my code safe?

Loki Mode runs locally and doesn't send your code to external servers (except the AI provider you're using).

### What about API keys?

- Claude: Uses your authenticated CLI
- Notice channels: addresses and keys are read from environment variables
- Tokens: only the SHA-256 of a scoped API token is stored; the Control Plane's own owner token is kept in `~/.loki/control/token`

### Should I use sandbox mode?

For untrusted code or CI/CD, yes:
```bash
loki start ./prd.md --isolation container
```

This runs the sessions and checks in Docker containers.

---

## Enterprise

### Is there an enterprise version?

Loki Mode is entirely free, including all enterprise features. The CLI is source-available (BUSL-1.1). Enterprise features like workspaces, signed run receipts, Helm and ECS deployment, budget limits, and Slack integration ship in the free CLI and are enabled via configuration, for example the Control Plane owner token:

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
```

### How do I get support?

- GitHub Issues: Bug reports and feature requests
- GitHub Discussions: Community Q&A

### Can I use this commercially?

Loki Mode is source-available under BUSL-1.1, not MIT. The Additional Use Grant covers individual, non-commercial, internal-business (as a tool, not as a product offered to third parties), academic, and evaluation use. Other commercial use requires a separate license, contact founder@autonomi.dev. The license converts to Apache 2.0 on March 19, 2030.

---

## Contributing

### How do I contribute?

1. Fork the repository
2. Create a feature branch
3. Make changes
4. Submit a pull request

### Where do I report bugs?

[GitHub Issues](https://github.com/asklokesh/loki-mode/issues)

### Is there a roadmap?

Check [GitHub Projects](https://github.com/asklokesh/loki-mode/projects) for planned features.
