# CLI Reference

Complete reference for all Loki Mode CLI commands with copy-paste examples.

---

## Installation

```bash
# npm (recommended)
npm install -g loki-mode

# Homebrew
brew install asklokesh/tap/loki-mode

# Verify installation
loki version
loki doctor
```

---

## Quick Start Examples

```bash
# Build a sample todo app end to end to see Loki Mode in action (real run)
loki demo

# Quick single-task mode (lightweight, 3 iterations max)
loki quick "add dark mode to the app"

# Build a spec (PRD markdown) interactively from templates
loki init

# Start from a template
loki init -t saas-starter

# Start with a spec (PRD markdown file)
loki start ./prd.md

# Start without a spec (analyzes existing codebase)
loki start

# Use a GitHub issue as the spec
loki issue 42 --start

# Import all open GitHub issues and work on them
LOKI_GITHUB_IMPORT=true loki start --github

# Check what's happening
loki status
loki logs
loki dashboard open
```

---

## Global Options

```bash
loki [command] [options]

Options:
  --version, -v    Show version number
  --help, -h       Show help
```

---

## Core Commands

### `loki start`

Start autonomous execution from a spec. Works with or without one -- if no spec is provided, Loki analyzes the existing codebase and generates one. A spec is typically a PRD markdown file, but can also be sourced from a GitHub issue (`loki issue`).

**v7.25.0 behaviors:** For interactive foreground sessions, `loki start` automatically opens the dashboard in the default browser after the run starts (cross-platform: macOS `open`, Linux `xdg-open`/`wslview`, Windows `start`). Automatically skipped in CI (`CI=true`), with `--detach`/`--background`, over SSH without a TTY, or with piped stdin. Set `LOKI_NO_AUTO_OPEN=1` to opt out. The run completion summary (`.loki/COMPLETION.txt`) now includes "Your app is live at <url>" plus the dashboard URL when the built app is running.

```bash
loki start [SPEC_FILE] [OPTIONS]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--provider {claude\|opencode\|codex\|gemini\|loki}` | Select AI provider (default: claude). codex and gemini run in a container and are limited. loki is Loki's own loop, on any model behind an API, in a container. cline and aider were removed and exit 2 |
| `--parallel K` | With `--label` or several issue refs: K issues at once (a bare `--parallel` is refused) |
| `--bg, --background` | Run in background (same as `--detach`) |
| `--github` | With `--deploy`: run `loki github publish` after a good deploy (refused without `--deploy`) |
| `--no-dashboard` | Accepted and ignored |
| `--yes, -y` | Accepted and ignored |
| `--budget AMOUNT` | Cost budget limit in USD |

`--simple`, `--complex`, `--sandbox`, `--skip-memory`, `--max-iterations`, `--allow-haiku` and `--ship` belonged to the removed legacy loop: a plain `loki start` refuses them with exit 2.

**Examples:**

```bash
# Start with a spec (PRD markdown file)
loki start ./my-app-prd.md

# Analyze existing codebase (no spec needed)
loki start

# Use opencode with an OpenRouter model (needs OPENROUTER_API_KEY)
loki start ./prd.md --provider opencode --model openrouter/deepseek/deepseek-v3.2

# Run in the background
loki start ./prd.md --background

# Work in this checkout (the default is a git worktree of the run's own)
loki start ./prd.md --isolation checkout

# Set a $5 budget limit
loki start ./prd.md --budget 5.00

# Work on a GitHub issue
loki start owner/repo#123

# Every open issue labelled bug, three at a time, with a budget
loki start owner/repo --label bug --parallel 3 --budget 10.00
```

---

### `loki quick`

Quick single-task mode. Lightweight execution with a maximum of 3 iterations.

```bash
loki quick "TASK_DESCRIPTION"
```

**Examples:**

```bash
# Add a feature
loki quick "add a dark mode toggle to the settings page"

# Fix a bug
loki quick "fix the login form validation error on empty email"

# Add tests
loki quick "add unit tests for the user authentication module"

# Refactor
loki quick "refactor the database connection pool to use async/await"
```

---

### `loki demo`

Build a sample todo app end to end in a temporary directory to see Loki Mode in action. This is a real autonomous run (it drives the provider and builds actual code), not a simulation. It works in a temp dir, so it does not touch your current project.

Since v7.29.0 the demo prints the real cost/time/iteration estimate before
spending anything and asks for confirmation on interactive terminals
(`[Y/n]`, Enter confirms). `--yes` skips the prompt but still shows the
estimate; non-interactive runs without `--yes` refuse with exit 2 rather
than spending unattended. Declining prints "Cancelled. Nothing was spent."

```bash
loki demo
loki demo --yes       # skip the confirm, still shows the estimate
loki demo --dry-run   # estimate only, never spends
```

---

### `loki mcp`

Launch the Loki Mode MCP server (43 tools) over stdio from any project
directory. The server is TypeScript and part of the `loki` bundle: there is no
Python SDK, virtualenv or bootstrap. The server resolves the project's `.loki`
from your current directory. The tool list is `docs/dev/mcp-capabilities.md`.

Engine tools for v10 runs: `loki_v10_run(ref, repo_path)` starts a Loki 10 run in the
background and returns `run_id`, `pid` and `log_path` without blocking (`ref` may be a task, an issue
reference, or a `jira:` or `linear:` ref; a ref starting with `-` is rejected). The child runs headless
with `LOKI_NO_BROWSER=1` and without `LOKI_CONTROL_TOKEN` or the Slack secrets;
`loki_v10_status(repo_path, run_id?)` reports the run's phase, verdict (once
done) and cost from `.loki/runs/<run-id>/events.jsonl`, plus `blocked_question` when the verdict
is BLOCKED;
`loki_v10_verify(receipt_path | repo_path)` runs `loki verify` and returns its
exit code and output summary. Paths must be inside the project root.

```bash
loki mcp                       # launch over stdio (default)
loki mcp --transport http      # launch over HTTP, bound to 127.0.0.1:8421
loki mcp --read-only           # offer only the 20 read tools
loki mcp lsp                   # language-server proxy (symbols, references, diagnostics)
loki mcp install --client cursor --print
loki mcp --help
```

The `http` transport binds `127.0.0.1` (loopback only) explicitly, never
`0.0.0.0`. It is unauthenticated by default. Set `LOKI_MCP_AUTH_TOKEN` to
require a bearer token on every HTTP request (`Authorization: Bearer <token>`);
requests without a matching token are rejected with `401`. The default stdio
transport is unaffected by this variable.

| Environment variable | Effect |
|----------------------|--------|
| `LOKI_MCP_AUTH_TOKEN=<token>` | Optional; `--transport http` only. When set, every HTTP request must send `Authorization: Bearer <token>` or gets `401`. When unset, the HTTP server is loopback-only and unauthenticated (unchanged). No effect on stdio. |

---

### `loki quickstart` (v7.29.0)

A guided first build: four quick questions, then the build starts. Pressing
Enter at every step builds the sample Todo app.

1. Setup check: detects an AI provider CLI; if none is installed, offers to
   install Claude Code (consent-gated, interactive terminals only; the only
   install command it ever runs is `npm install -g @anthropic-ai/claude-code`,
   printed before execution; auth via `claude auth login`).
2. What to build: one line, or a path to an existing PRD file.
3. Template pick: the closest 3 of the bundled templates, matched by a
   deterministic offline keyword scorer (no LLM, no network).
4. Plan review: the real estimator's tier/cost/time/iterations, labeled as
   an estimate, then a final `[Y/n]` confirm before any spend.

The PRD lands at `./prd.md`; existing files are never silently overwritten
(declining the overwrite walks to `prd-quickstart.md`, `prd-quickstart-2.md`,
and so on). Non-interactive/CI invocations exit 2 with an automation hint
and produce zero side effects.

```bash
loki quickstart
loki quickstart --yes   # auto-confirm the final build prompt only
```

---

### `loki init`

Build a PRD markdown spec interactively or from one of 12 built-in templates. Output is a `.md` file you can pass to `loki start`.

```bash
loki init [OPTIONS]
```

**Options:**

| Option | Description |
|--------|-------------|
| `-t, --template NAME` | Start from a template |
| `-l, --list` | List available templates |

**Examples:**

```bash
# Interactive PRD spec builder
loki init

# List available templates
loki init --list

# Start from a template
loki init -t saas-starter
loki init -t cli-tool
loki init -t discord-bot
loki init -t landing-page
loki init -t api-service
```

---

### `loki stop`

Stop a running session. As of v7.7.30 this is FOLDER-SCOPED by default: it
stops only the session in the current directory and leaves Loki sessions in
other folders running. The shared dashboard stays up while any other project
is still running, and is stopped only when no project remains.

```bash
loki stop          # stop ONLY the current folder's session
loki stop 52       # stop only session #52 in this folder
loki stop --all    # the kill switch (same as loki control stop --all): mark open programs stopped, stop every live Loki 10 run you own
```

`loki stop --all` stops each run through the pid its supervisor recorded
(`.loki/runs/<id>/run.pid`), never by process name, and also stops loki-mode
Docker containers on this machine.

---

### `loki preview` / `loki open`

Open the running app that Loki built and started locally in your browser.
Prints the app URL to stdout and launches it in the default browser. Works
whether or not the dashboard is open. Added in v7.24.0.

```bash
loki preview       # print app URL and open in browser
loki open          # alias for loki preview
```

For interactive foreground runs, `loki start` (v7.25.0+) automatically opens
the dashboard in the browser on startup. Use `loki preview` any time you want
to re-open the running app URL explicitly.

---

### `loki pause`

Pause after current session completes. The agent finishes its current iteration before stopping.

```bash
loki pause
```

---

### `loki resume`

Resume paused execution.

```bash
loki resume
```

---

### `loki status`

Show current session status including phase, iteration count, active agents, and task queue.

```bash
loki status [OPTIONS]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--json` | Machine-readable JSON output |

**Examples:**

```bash
# Human-readable status
loki status

# JSON output (for scripting)
loki status --json

# Use in scripts
if loki status --json | jq -e '.running' > /dev/null; then
  echo "Loki is running"
fi
```

---

### `loki logs`

View session logs.

```bash
loki logs [LINES]
```

**Examples:**

```bash
# Show last 50 lines (default)
loki logs

# Show last 200 lines
loki logs 200

# Real-time log following (use tail directly)
tail -f .loki/logs/session.log
```

---

### `loki reset`

Reset session state.

```bash
loki reset [TYPE]
```

**Types:**

| Type | Description |
|------|-------------|
| `all` | Reset all state (default) |
| `retries` | Reset only retry counter |
| `failed` | Clear failed task queue |

**Examples:**

```bash
# Reset everything
loki reset

# Just reset retry counter (after fixing an issue)
loki reset retries

# Clear failed tasks to retry them
loki reset failed
```

---

## GitHub Integration

### `loki issue`

Use a GitHub issue as a spec -- converts the issue body to a PRD markdown file and optionally starts working on it.

```bash
loki issue [URL|NUMBER] [OPTIONS]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--repo OWNER/REPO` | Specify repository (default: auto-detect) |
| `--number NUM` | Specify issue number |
| `--start` | Start Loki Mode after generating the PRD spec |
| `--dry-run` | Preview without saving |
| `--output FILE` | Custom output path |

**Examples:**

```bash
# Generate a spec from a GitHub issue number (auto-detects repo from git remote)
loki issue 123

# Generate a spec from a full GitHub issue URL
loki issue https://github.com/myorg/myapp/issues/42

# Generate and immediately start working
loki issue 123 --start

# Preview the generated spec (PRD markdown) without saving
loki issue 123 --dry-run

# Save to custom path
loki issue 123 --output ./docs/feature-prd.md

# Specify a different repo
loki issue 42 --repo myorg/other-repo

# Parse issue details only
loki issue parse 123

# View issue in terminal
loki issue view 123
```

---

### `loki import`

Import GitHub issues as tasks into the Loki queue.

```bash
loki import
```

**Examples:**

```bash
# Import all open issues
loki import

# Import with filters (via environment variables)
LOKI_GITHUB_LABELS=bug loki import
LOKI_GITHUB_MILESTONE=v2.0 loki import
LOKI_GITHUB_ASSIGNEE=@me loki import
LOKI_GITHUB_LIMIT=10 loki import

# Import and start working
LOKI_GITHUB_IMPORT=true loki start --github
```

---

### `loki github`

Full GitHub integration management (v5.41.0).

```bash
loki github [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `status` | Show GitHub integration status and config |
| `sync` | Sync completed task statuses back to GitHub issues |
| `export` | Export local tasks as new GitHub issues |
| `pr [name]` | Create pull request from completed work |

**Examples:**

```bash
# Check GitHub integration status
loki github status

# Sync completed tasks back to GitHub issues
loki github sync

# Export local tasks as GitHub issues
loki github export

# Create PR from completed work
loki github pr "Add user authentication"

# Full workflow: import issues, work on them, sync status, create PR
LOKI_GITHUB_IMPORT=true \
LOKI_GITHUB_SYNC=true \
LOKI_GITHUB_PR=true \
loki start --github
```

**Environment Variables:**

```bash
LOKI_GITHUB_IMPORT=true        # Import open issues as tasks on start
LOKI_GITHUB_SYNC=true          # Sync status back to issues during session
LOKI_GITHUB_PR=true            # Create PR when session completes
LOKI_GITHUB_LABELS=bug,task    # Filter issues by labels
LOKI_GITHUB_MILESTONE=v2.0     # Filter by milestone
LOKI_GITHUB_ASSIGNEE=@me       # Filter by assignee
LOKI_GITHUB_LIMIT=50           # Max issues to import (default: 100)
LOKI_GITHUB_REPO=owner/repo    # Override auto-detected repo
LOKI_GITHUB_PR_LABEL=automated # Label for created PRs
```

---

## Provider Commands

### `loki provider`

Manage AI providers (Claude, opencode).

```bash
loki provider [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `show` | Display current provider |
| `set {claude\|opencode}` | Set default provider |
| `list` | List available providers with status |
| `info [provider]` | Get detailed provider information |

**Examples:**

```bash
# Show current provider
loki provider show

# Switch to opencode
loki provider set opencode

# List all providers and their CLI status
loki provider list

# Get detailed info about a provider
loki provider info opencode
```

---

## Dashboard Commands

### `loki dashboard`

Manage the web dashboard for real-time monitoring.

```bash
loki dashboard [SUBCOMMAND] [OPTIONS]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `start [--port PORT]` | Start dashboard server |
| `stop` | Stop dashboard server |
| `status` | Get dashboard status |
| `url [--format {url\|json}]` | Get dashboard URL |
| `open` | Open dashboard in browser |

**Examples:**

```bash
# Start dashboard
loki dashboard start

# Start on custom port
loki dashboard start --port 8080

# Open in browser
loki dashboard open

# Check if dashboard is running
loki dashboard status

# Get URL for sharing
loki dashboard url
```

---

### `loki serve` / `loki api`

Manage the HTTP API server (alias for dashboard).

```bash
loki serve [OPTIONS]
loki api [SUBCOMMAND] [OPTIONS]
```

**Examples:**

```bash
# Start API server
loki serve
loki api start

# Start on custom host/port
loki serve --port 9000 --host 0.0.0.0

# Stop API server
loki api stop

# Check status
loki api status
```

---

## Memory Commands

### `loki memory`

Manage cross-project learnings that persist across sessions.

```bash
loki memory [SUBCOMMAND] [OPTIONS]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `list` | List all learnings |
| `show {patterns\|mistakes\|successes}` | Display specific type |
| `search QUERY` | Search learnings |
| `stats` | Show statistics |
| `export [FILE]` | Export learnings to JSON |
| `clear [patterns\|mistakes\|successes]` | Delete one type of learnings; with no type, all of them (needs `LOKI_AUTO_CONFIRM=true`) |
| `dedupe` | Remove duplicate entries |
| `index [rebuild]` | Show or rebuild the memory index |
| `timeline` | Show the memory timeline |
| `consolidate [--since-hours N]` | Fold recent episodes into patterns |
| `retrieve TEXT [--top N]` | Task-aware retrieval |
| `episode ID`, `pattern [ID]`, `skill [ID]` | Show one stored item; `pattern` and `skill` with no ID list them |
| `ingest --from-stdin` | Store a session summary |
| `lessons`, `brief`, `learn`, `promote`, `forget` | Lessons from merged pull requests and what a run reads |

The command is TypeScript and works on the store files on disk; it needs the Bun engine. `economics`, `vectors`, `namespace`, `replay`, `enable-hook`, `disable-hook` and `compound` were removed and exit 2 with a line naming the replacement.

**Examples:**

```bash
# List all learnings
loki memory list

# Show only error patterns
loki memory show mistakes

# Show success patterns
loki memory show successes

# Search for specific topics
loki memory search "authentication"
loki memory search "docker"
loki memory search "rate limit"

# View statistics
loki memory stats

# Export for backup
loki memory export ./learnings-backup.json

# Clean up duplicates
loki memory dedupe

# Clear old mistakes
loki memory clear mistakes
```

---

## Knowledge Commands (grouped surface)

The CLI consolidation (Phase B) groups the repo-intelligence commands under a
single `loki analyze` noun. Each subcommand forwards 1:1 to the original
top-level command; the old names still work as deprecated aliases (see
[Deprecated Command Aliases](#deprecated-command-aliases)).

```bash
loki analyze explain [path]   # explain a codebase architecture in prose (was: loki explain)
loki analyze onboard [path]   # analyze a repo and generate CLAUDE.md      (was: loki onboard)

loki analyze --help           # lists all subcommands
loki analyze <subcommand> --help
```

`loki analyze` is a thin dispatcher: no handler logic moved during the
consolidation, so each subcommand behaves exactly like its former top-level
command.

---

## Modernization Commands (grouped surface)

`loki modernize <repo> --to "<target>"` moves an existing system in slices, each
proven equal to what the old code did before it is switched over
([guide](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE-MODERNIZE.md)).
No real system has been moved with it yet.

```bash
loki modernize . --to "Python 3.12" --dry-run   # inventory and slices; runs and changes nothing
loki modernize . --to "Python 3.12"             # record, build, prove; one pull request
loki modernize status                           # each slice: tests, result, where its new code runs
loki modernize cutover <slice> --target staging # switch one proven slice over; asks for a yes
loki modernize rollback <slice> --target staging
```

The same noun holds two older commands. Each one forwards 1:1 to the original
top-level command; the old names still work as deprecated aliases (see
[Deprecated Command Aliases](#deprecated-command-aliases)).

```bash
loki modernize heal <path>     # legacy system healing in phases   (was: loki heal)
loki modernize migrate <path>  # codebase migration in phases       (was: loki migrate)

loki modernize --help          # lists all subcommands
loki modernize <subcommand> --help
```

`loki modernize heal` runs the Amazon AGI Lab-inspired healing phases
(`archaeology`, `stabilize`, `isolate`, `modernize`, `validate`); `loki modernize
migrate` runs the phased codebase-migration workflow. Both are thin forwarders:
no handler logic moved during the consolidation.

---

## Completion Council

`loki council` served the legacy loop and was removed; it exits 2 with a pointer to `loki start`. See [[Completion Council]].

---

## Checkpoint Commands

### `loki checkpoint` (alias: `loki cp`)

Save and restore session checkpoints (v5.34.0).

```bash
loki checkpoint [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `create [MESSAGE]` | Create a new checkpoint |
| `list` | List recent checkpoints |
| `show ID` | Show checkpoint details |

**Examples:**

```bash
# Create a checkpoint before risky changes
loki checkpoint create "before refactoring auth module"

# Create with short alias
loki cp create "stable state"

# List all checkpoints
loki checkpoint list

# Show details of a specific checkpoint
loki checkpoint show 3
```

---

## Sandbox Commands

### `loki sandbox`

Run Loki Mode in an isolated Docker container.

```bash
loki sandbox [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `start` | Start sandbox container |
| `stop` | Stop sandbox |
| `status` | Check status |
| `logs [--follow]` | View logs |
| `shell` | Open interactive shell |
| `build` | Build sandbox image |

**Examples:**

```bash
# Build the sandbox image
loki sandbox build

# Start sandbox
loki sandbox start

# Check sandbox status
loki sandbox status

# View logs (follow mode)
loki sandbox logs --follow

# Open shell into the container
loki sandbox shell

# Stop sandbox
loki sandbox stop
```

---

## Notification Commands

### `loki backlog`

Run a v10 issue-mode run for every matching open issue, several in parallel, each in its own git worktree and branch (`loki/backlog-N`). Run it from a checkout of the repo.

```bash
loki backlog owner/repo --all | --label X | --issues 1,2,3 [--concurrency N] [--dry-run]
```

- Prints one line per issue as it changes (`queued`, `running`, `PR <url>`, `VERIFIED`, `BLOCKED: <question>`, `FAILED: <reason>`, `BUDGET_STOP: ...`), then a summary table.
- Exit 0 only if every issue ended VERIFIED or with a PR. Exit 3 if the only failures are budget stops, 1 for other failures, 2 for usage or config errors.
- Stops launching new runs once `budgets.per_day_usd` is spent (tracked in `~/.loki/backlog-spend.json`).
- Configured by `loki.yaml` (repo root, then `~/.loki/loki.yaml`); see `docs/loki.yaml.example` and `schemas/loki-yaml.schema.json`. Check it with `loki config validate`.

### `loki notify`

Send notifications via Slack, Discord, or webhooks.

```bash
loki notify [SUBCOMMAND] [MESSAGE]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `test [MESSAGE]` | Test all configured channels |
| `slack MESSAGE` | Send to Slack |
| `discord MESSAGE` | Send to Discord |
| `webhook MESSAGE` | Send to webhook |
| `status` | Show notification config |

**Examples:**

```bash
# Check notification config
loki notify status

# Test all channels
loki notify test "Hello from Loki!"

# Send to Slack
loki notify slack "Build complete - all tests passing"

# Send to Discord
loki notify discord "Deployment successful"

# Send to custom webhook
loki notify webhook "Session finished"
```

**Environment Variables:**

```bash
LOKI_SLACK_WEBHOOK=https://hooks.slack.com/services/...
LOKI_DISCORD_WEBHOOK=https://discord.com/api/webhooks/...
LOKI_WEBHOOK_URL=https://your-server.com/webhook
LOKI_WEBHOOK_SECRET=a-long-random-string   # required: webhooks are signed, no secret means nothing is sent
```

---

## Voice Commands

### `loki voice`

Voice input for spec creation -- dictate a PRD markdown file by speaking (v5.36.0).

```bash
loki voice [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `status` | Check voice input availability |
| `listen` | Start listening for voice input |
| `dictate` | Dictate a PRD markdown spec |
| `speak TEXT` | Text-to-speech output |
| `start` | Start voice-driven session |

**Examples:**

```bash
# Check if voice input is available
loki voice status

# Dictate a PRD spec
loki voice dictate

# Start voice-driven session
loki voice start
```

---

## Project Registry

### `loki projects`

Manage multi-project registry for cross-project learnings and monitoring.

```bash
loki projects [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `list` | List registered projects |
| `show PROJECT` | Show project details |
| `register PROJECT` | Register new project |
| `add PROJECT` | Alias for register |
| `remove PROJECT` | Unregister a project |
| `discover` | Auto-discover projects |
| `sync` | Sync project data |
| `health` | Check project health |

**Examples:**

```bash
# List all registered projects
loki projects list

# Auto-discover projects in common locations
loki projects discover

# Register a project
loki projects register ~/projects/my-saas-app
loki projects add ~/projects/mobile-app

# Check project health
loki projects health

# Sync project data
loki projects sync

# Remove a project
loki projects remove my-saas-app
```

---

## Enterprise Commands

### `loki enterprise`

Organisations, people, roles, sign-in through an identity provider, scoped API tokens, retention and spend caps of the Hub.

```bash
loki enterprise [SUBCOMMAND]
```

**Subcommands:**

| Command | Description |
|---------|-------------|
| `status` | Show enterprise status |
| `org`, `user`, `member`, `team`, `token` | Organisations, users, memberships and scoped Control Plane tokens (see `docs/authentication.md`) |
| `sign-in set\|show\|remove ORG` | Sign-in through an identity provider, OIDC or SAML |
| `retention ORG` | For how many days runs, logs, audit rows and facts are kept |
| `cap ORG` | What a person or a project may spend in a month |
| `token list [--all]` | List tokens |
| `token revoke {ID\|NAME}` | Revoke token |
| `token delete {ID\|NAME}` | Delete token |
| `audit` | Removed; prints where the audit records are now and exits 2 |

**Examples:**

```bash
# Check enterprise feature status
loki enterprise status

# A read-only service token for one organisation (expires in 30 days)
loki enterprise token create ci-bot --org acme --role viewer --expires 30

# List all tokens
loki enterprise token list
loki enterprise token list --all

# Revoke a token
loki enterprise token revoke ci-bot
```

`loki enterprise audit` was removed (it read the dashboard audit log, which nothing writes any more); it prints a pointer and exits 2. A run's record is `.loki/runs/<run id>/events.jsonl` and its receipt (`loki verify <run id>`); actions taken through the Control Plane are at `GET /v1/audit`. See [[Audit Logging]].

---

## Verification Commands

### `loki keys export` and `loki verify --pubkey`

`loki keys export` prints the receipt-signing public key as a JWK with its kid (never the private key). A third party holding only that file verifies a v10 receipt on another machine, with no `~/.loki`:

```bash
loki keys export > pub.json
loki verify --pubkey pub.json ./receipt.json   # or a run id
```

Exit: 0 VERIFIED, 1 TAMPERED (body or signature changed), 2 UNCHECKED (kid does not match the given key, or the key file is unusable), 3 UNSIGNED (no signature: refused under `--pubkey` even with `--allow-unsigned`), 4 run outcome not verified.

### `loki verify`

Deterministic PR verification (Autonomi Verify MVP). Verifies the current
working tree (HEAD) against a base ref by computing the PR-style delta,
`merge-base(base, HEAD)..HEAD`, then running deterministic quality gates on
that change set. Emits a single verdict plus a machine-readable evidence
document. Designed as a CI gate: the exit code maps to the verdict.

The verdict comes from programs only. A model may read the diff beside them; what
it says is recorded and never changes the verdict or the exit code.

```bash
loki verify [<base-ref>] [options]
```

**Arguments:**

| Argument | Default | Description |
|----------|---------|-------------|
| `<base-ref>` | `origin/main`, then `main` | Base branch/ref to diff against. Tries `origin/<ref>` before local `<ref>`. |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--base <ref>` | -- | Explicit form of the positional base-ref. |
| `--out <dir>` | `.loki/verify` | Output directory for `evidence.json` and `report.md`. |
| `--block-on <list>` | `critical,high` | Comma list of severities that BLOCK the verdict. |
| `--no-llm` | -- | Do not ask a model to read the diff. The verdict is the same either way. |
| `--json` | -- | Print the evidence document on stdout; the lines for people go to stderr. |
| `--fast` | -- | Only the checks that need no model and no network, in milliseconds. |
| `--explain` | -- | Print every gate, what ran it and how it ended before the verdict. |
| `--check-fresh` | -- | Check nothing again: does the earlier evidence still hold for this commit and tree? |
| `-h, --help` | -- | Show help. |

**Deterministic gates (reproducible by construction):**

| Gate | What it runs |
|------|--------------|
| `build` | runs when a build command is detectable (npm/go/cargo) |
| `tests` | vitest / jest / mocha / pytest / go test / cargo test |
| `static_analysis` | syntax check of changed files (node / tsc or bun / python / bash -n) |
| `nomock` | finds a rendered list or table whose rows are made up in the source |
| `secret_scan` | gitleaks if installed, else a high-confidence regex fallback over the diff |
| `dependency_audit` | npm audit / pip-audit when a lockfile exists |
| `runtime` | starts a project that serves HTTP, asks for a page and stops it (`LOKI_RUNTIME_GATE=0` leaves it out) |
| `spec_drift` | runs when a spec lock exists (`.loki/spec/spec.lock`); a drifted spec yields a High `SPEC_DRIFT` finding (BLOCKED). See `loki spec`. Graceful no-op (skipped) when there is no lock. |

**Verdict model:**

| Verdict | Meaning |
|---------|---------|
| VERIFIED | zero findings, diff non-empty, all gates conclusive |
| CONCERNS | below-threshold findings, OR inconclusive evidence (never upgraded to VERIFIED) |
| BLOCKED | one or more findings at/above the block threshold (default Critical/High) |

A gate that is not applicable (for example, no lockfile so no dependency audit)
is recorded as `skipped` and does not affect the verdict. A gate that is
applicable but cannot run (for example, a Python project where `pytest` is not
on PATH) is recorded as `inconclusive` and forces at-least-CONCERNS.

**Exit codes (this implementation):**

| Code | Verdict |
|------|---------|
| 0 | VERIFIED |
| 1 | CONCERNS |
| 2 | BLOCKED |
| 3 | verifier error (could not complete; never silently passes) |

Severity rises with the code, so `[ $rc -ge 2 ]` means "at least blocked".
An early draft spec listed `1=BLOCKED, 2=CONCERNS`; that ordering was rejected
and is used nowhere. See `docs/exit-codes.md` for every command's codes. The
divergence is documented here and in `loki verify --help` so it can be
reconciled before the GitHub App phase consumes these codes.

**Output:**

| File | Contents |
|------|----------|
| `<out>/evidence.json` | consolidated machine-readable evidence (schema 1.0): gates run, results, diff stats, timestamps, tool version |
| `<out>/report.md` | human-readable verdict and findings table |

**Examples:**

```bash
# Verify the current branch against main, default output dir
loki verify main

# Verify against origin/develop, custom output dir
loki verify --base develop --out .autonomi-verify

# Stricter: also block on Medium findings
loki verify main --block-on critical,high,medium

# Use as a CI gate (fails the job on BLOCKED)
loki verify "$GITHUB_BASE_REF" || exit $?
```

**Reference GitHub Actions integration:**

```yaml
name: verify
on: pull_request
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # full history so merge-base resolves
      - run: npm install -g loki-mode
      - run: loki verify "origin/${{ github.base_ref }}"
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: verify-evidence
          path: .loki/verify/
```

**Notes and limitations:**

- The diff is the COMMITTED delta `merge-base(base, HEAD)..HEAD` (PR semantics).
  Uncommitted working-tree changes are not verified; commit them first.
- An empty diff yields CONCERNS (nothing to verify, exit 3), never VERIFIED.
- It needs bun, as every Loki 10 command does.

### `loki spec`

The living spec: the spec is the contract; Loki keeps it true. Binds a spec
(PRD) to content hashes so drift between the spec and the code is detectable
cheaply and deterministically, with no LLM pass required to ask "has the spec
gone stale". The lock and the drift report are auditable trust artifacts that
feed `loki verify`.

```bash
loki spec <lock|status|sync> [<spec-path>] [options]
```

**Subcommands:**

| Subcommand | Description |
|------------|-------------|
| `lock` | Build `.loki/spec/spec.lock`: a deterministic map of spec requirements (checklist items and headings) to content hashes, plus repo HEAD at lock time. |
| `status` | Cheap drift detection: compare current spec hashes vs the lock, report ADDED / REMOVED / CHANGED requirements and whether code changed since the locked HEAD. Emits `.loki/spec/drift-report.json` and a human table. Exit 0 in sync, 1 on drift. |
| `sync` | Refresh the lock after a human review (explicit action). This MVP never auto-rewrites the spec itself. |

**Spec resolution** (when `<spec-path>` is omitted, first match wins):
`.loki/generated-prd.md` -> `prd.md` -> `PRD.md` -> `docs/prd.md`.

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--out <dir>` | `.loki/spec` | Output directory for the lock and report. |
| `--json` | -- | (status only) Emit the full drift report JSON to stdout. |
| `-h, --help` | -- | Show help. |

**Requirement model:** a "requirement" is a markdown checklist item
(`- [ ]` / `- [x]`) or a section heading. Each gets a stable id from its
normalized text and a content hash over the requirement line plus the body
beneath it up to the next same-or-shallower requirement, so a CHANGED verdict
fires when the prose under a heading is edited, not only when the heading text
moves.

**Exit codes:**

| Code | Meaning |
|------|---------|
| 0 | in sync (status) / lock written (lock, sync) |
| 1 | drift detected (status) |
| 2 | usage error (spec or lock not found) |
| 3 | internal error |

**Verify integration:** when `.loki/spec/spec.lock` exists, `loki verify` runs
the drift check and adds a Medium-severity `SPEC_DRIFT` finding on drift, which
maps to a CONCERNS verdict. No lock = graceful no-op (the `spec_drift` gate is
recorded as `skipped`).

**Examples:**

```bash
# Lock the current spec to its code
loki spec lock prd.md

# Has the spec drifted? (CI-gate: exit 1 on drift)
loki spec status

# Machine-readable drift report
loki spec status --json

# After reviewing and updating the spec, re-lock it
loki spec sync prd.md
```

### `loki grill`

Interrogate a spec with the hardest questions before you build it. Invokes the
provider once with a Devil's-Advocate prompt to produce the 10-15 hardest
questions exposing ambiguities, missing acceptance criteria, unstated
assumptions, and security/scale blind spots. Writes a structured markdown
report to `.loki/grill/report.md`. A grilled spec is a better Reason input to
the RARV-C loop.

This requires a provider CLI and fails cleanly (exit 3) when none is available:
it never fabricates questions and never silently succeeds.

```bash
loki grill [<spec-path>] [options]
```

**Spec resolution** (when `<spec-path>` is omitted, first match wins):
`prd.md` -> `.loki/generated-prd.md` -> `PRD.md` -> `docs/prd.md`.

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--apply` | -- | Append the "Grill findings" section to the spec file itself. |
| `--out <dir>` | `.loki/grill` | Output directory for the report. |
| `-h, --help` | -- | Show help. |

**Environment:**

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_PROVIDER` | `claude` | Provider to use (`claude` or `opencode`). |
| `LOKI_GRILL_MODEL` | `sonnet` | Claude model for the interrogation. |
| `LOKI_GRILL_TIMEOUT` | `180` | Per-invocation timeout in seconds. |

**Exit codes:**

| Code | Meaning |
|------|---------|
| 0 | report written |
| 2 | usage error (spec not found) |
| 3 | provider unavailable or interrogation failed (never silent) |

**Examples:**

```bash
# Grill the default spec, write .loki/grill/report.md
loki grill

# Grill a specific spec
loki grill docs/prd.md

# Grill and append the findings to the spec for the record
loki grill --apply prd.md
```

### `loki trust-metrics` (removed)

`loki trust-metrics` read the event log the legacy loop wrote (`.loki/metrics/trust-events.jsonl`). Nothing writes it since that loop was removed, so the command was removed too and exits 2 with a pointer to `loki status --json`. `loki trust` and its grouped form `loki trust detail` are gone too: `loki trust` exits 2 and points to `loki merge policy`.

### `loki merge policy`

`loki merge policy` shows which kinds of VERIFIED change may merge without a reviewer and the record of each kind; `allow KIND... --by NAME`, `none --by NAME` and `take-back KIND --by NAME` change it, for a person only. The kinds are docs, tests, dependencies, user-interface and code (a change to data, the schema kind, is never allowed alone). A person may allow a kind only when, of its newest 10 settled changes by Loki in that repository, at least 9 merged as delivered and stayed and none was taken back. The first revert, rollback or incident of a change of that kind takes it back. `log` lists who allowed or took back what. With `LOKI_EARNED_MERGE=1`, `loki merge pr` merges only what `loki merge policy check` allows; `LOKI_EARNED_MERGE_MIN_VERIFIED` and `LOKI_EARNED_MERGE_PROTECTED` are not read any more.

---

## Reporting Commands (grouped surface, v7.31)

The CLI consolidation (Phase A) groups the read-only reporting commands under a
single `loki report` noun. Each subcommand forwards 1:1 to the original
top-level command; the old names still work (see [Deprecated Command
Aliases](#deprecated-command-aliases)).

```bash
loki report scorecard        # what became of the changes Loki labelled, by kind
loki report metrics          # the same as loki metrics
loki report cost             # token cost breakdown     (was: loki cost)
loki report export json      # export session data      (was: loki export)

loki report --help           # lists all subcommands
loki report <subcommand> --help
```

`loki report export` accepts the positional formats `json`, `markdown`, `csv`,
and `timeline`. For the machine-readable formats (`json`, `csv`, `timeline`),
the deprecation pointer is suppressed so a combined `2>&1` capture stays a clean
machine stream.

---

## report scorecard

`loki report scorecard` shows, for each kind of change, what became of the pull requests Loki opened and labelled, beside the changes people merged in
the same repository over the same time. `--all` covers every repository on this machine, `--sample N` lists closed changes to check by hand. What it
counts and which four reports it replaces: `docs/metrics.md`. `loki kpis`, `loki report kpis` and `loki report session` were removed and exit 2 with a
pointer here.

```bash
loki report scorecard
loki report scorecard --all --json
```

---

## Deprecated Command Aliases

Several older top-level command names were grouped under the `report`, `trust`,
`analyze`, `modernize`, and `memory` nouns during the CLI consolidation. The old
names remain as deprecated aliases: each forwards 1:1 to its canonical command
and prints exactly one pointer line to STDERR. The pointer is suppressed under `--json`, `-q`, `--quiet`, and for the
positional machine-output formats (`json`, `csv`, `timeline`), so machine
consumers and combined-`2>&1` captures stay clean. Run `loki help aliases` for
the live table.

| Deprecated form | Canonical form |
|---|---|
| `loki cost` | `loki report cost` |
| `loki export` | `loki report export` |
| `loki share` | `loki receipt share <run id>` (the session report it shared was removed) |
| `loki run` | `loki start <issue-ref>` |
| `loki serve` | `loki api start` |
| `loki cp` | `loki checkpoint` |
| `loki otel` | `loki telemetry` |
| `loki explain` | `loki analyze explain` |
| `loki onboard` | `loki analyze onboard` |
| `loki heal` | `loki modernize heal` |
| `loki migrate` | `loki modernize migrate` |

No-side-effect contract: an alias never creates `.loki/` in a clean directory.
Adoption telemetry (`cli_command_deprecated`) is emitted only when `.loki/`
already exists, so a deprecated alias run in a fresh directory leaves no trace.

---

## Monitoring Commands

### `loki audit`

Quality checks on the project. Subcommands: `scan`, `lint`, `test`.

```bash
loki audit scan [--preset default|healthcare|fintech|government] [--export]   # quality scan
loki audit lint                                                                # static analysis
loki audit test                                                                # test coverage check
```

`loki audit log`, `loki audit count`, `loki audit link-manifest` and `loki audit verify-manifest` were removed: the files they read (`.loki/logs/agent-audit.jsonl`, `.loki/loki-run.json`) have no writer. A run's record is `.loki/runs/<run id>/events.jsonl` and its signed receipt; check both with `loki verify <run id>`. See [[Audit Logging]].

---

### `loki metrics`

`loki metrics` prints the six numbers of the Montrics page: from the Hub when
one is set or running, else from this checkout's own runs, saying which numbers
need the Hub. `--days`, `--from`, `--to` and `--repo` narrow it; `--json` and
`--csv` change the form. `loki metrics prometheus` prints the Hub's Prometheus
text (`/v1/metrics`).

**Examples:**

```bash
# Prometheus text from the running Control Plane
loki metrics prometheus

# Filter one metric
loki metrics prometheus | grep loki_runs_by_verdict

# Use with Prometheus (add to prometheus.yml)
# - job_name: 'loki-mode'
#   static_configs:
#     - targets: ['localhost:47821']
#   metrics_path: '/v1/metrics'
```

**Available Metrics:**

| Metric | Type | Description |
|--------|------|-------------|
| `loki_run_active` | gauge | 1 while the newest run is running, else 0 |
| `loki_runs_total` | gauge | Runs with a sealed receipt |
| `loki_runs_by_verdict{verdict}` | gauge | Sealed receipts by verdict |
| `loki_cost_usd` | gauge | Estimated total cost in USD |

---

### `loki watchdog`

Process supervision and health monitoring.

```bash
loki watchdog [SUBCOMMAND]
```

**Examples:**

```bash
# Check watchdog status
loki watchdog status
```

---

### `loki secrets`

API key status and validation.

```bash
loki secrets [SUBCOMMAND]
```

**Examples:**

```bash
# Check API key status (masked)
loki secrets status

# Validate all configured keys
loki secrets validate
```

---

## Configuration

### `loki config`

Manage configuration.

```bash
loki config [SUBCOMMAND]
```

**Examples:**

```bash
# Show current config
loki config show

# Initialize config file
loki config init

# Edit in your default editor
loki config edit

# Show config file path
loki config path
```

---

### `loki doctor`

Check system prerequisites and installation health.

```bash
loki doctor [OPTIONS]
```

**Examples:**

```bash
# Interactive health check
loki doctor

# JSON output (for CI/CD)
loki doctor --json

# Network egress audit: the egress points this engine configures, REQUIRED or
# optional, and how to disable each. Exits non-zero while a required egress
# remains. Combine with --json for scripts. See docs/air-gapped.md.
loki doctor --airgap
```

Checks: Node.js, Python 3, jq, git, curl, Claude CLI, opencode CLI, bash 4.0+

---

## Receipts

Every `loki start` run seals a signed receipt at
`.loki/runs/<run_id>/receipt.json`, beside the run's event log
(`events.jsonl`). The receipt names the base and head commits, every check
and its result, what was not proven, the cost and the run's verdict. Every
`loki receipt` subcommand takes that run id. (`loki proof` is the old name and
still works.)

### `loki receipt`

```bash
loki receipt <subcommand> [args]
```

**Subcommands:**

| Subcommand | Description |
|-----------|-------------|
| `key` | Print the public key that signs receipts (same as `loki keys export`) |
| `list [--json]` | List the sealed receipts in `.loki/runs/` (run id, sealed time, verdict, cost) |
| `show <run_id> [--json]` | Check the receipt as `loki verify <run_id>` does; `--json` prints it as stored |
| `verify <run_id> [options]` | `loki verify <run_id>`, with its options (`--pubkey <file>`, `--explain`, `--json`, `--max-age`, `--allow-unsigned`) and exit codes |
| `open <run_id>` | Open the receipt file |
| `share <run_id>` | Publish the receipt bundle (receipt, event log, public key, VERIFY.md) as a GitHub Gist after a secret scan |
| `md <run_id>` | Paste-able Markdown summary for a PR comment or Slack |
| `badge <run_id>` | Print a copy-paste markdown badge with the receipt's label |
| `bundle <run_id>` | Write a portable receipt bundle for offline verification |

An id that has no receipt (for example a proof id from a release before
Loki 10) prints one line saying receipts are named by run id and how to list
them.

**Options for `share`:**

| Option | Description |
|--------|-------------|
| `--yes` | Skip the confirmation prompt |
| `--public` | Create a PUBLIC gist, visible to anyone with the URL |
| `--private` | Create a secret gist (default: secret; accepted for compatibility) |
| `--dry-run` | Run the secret scan and list what would be published; publish nothing |

**Examples:**

```bash
loki receipt list
loki receipt verify <run_id>
loki receipt md <run_id>
loki receipt share <run_id>
loki receipt share --public --yes <run_id>
loki receipt badge <run_id>
```

### Shareable badge

`loki receipt badge <run_id>` prints a copy-paste markdown badge, and
`loki receipt share <run_id>` and `loki receipt md <run_id>` print the same
badge, linked to the gist after a share. The badge is printed only when the
receipt's signature verifies and its verdict is `VERIFIED` (green "VERIFIED")
or `ALREADY_SATISFIED` (blue "ALREADY DONE"); for anything else
`badge` prints why and exits 1.

The badge uses a shields.io static-badge image URL
(`https://img.shields.io/badge/...`), so rendering it fetches the image from
`img.shields.io`.

---

## Utility Commands

### `loki version`

```bash
loki version
loki --version
loki -v
```

### `loki help`

```bash
loki help
loki --help
loki -h

# List every deprecated command alias and its canonical replacement (v7.31)
loki help aliases
```

When stdout is piped or redirected, `loki help` and `loki help aliases` emit
plain text with no ANSI color sequences (matching the bare `loki` welcome), so
captured output stays clean.

### `loki completions`

Install shell tab completions for bash or zsh.

```bash
# Generate bash completions
loki completions bash >> ~/.bashrc

# Generate zsh completions
loki completions zsh >> ~/.zshrc

# Or source directly
source <(loki completions zsh)
```

## Common Workflows

### Fix 10 GitHub issues autonomously

```bash
# Import bugs, work on them, sync status back, create PR
LOKI_GITHUB_IMPORT=true \
LOKI_GITHUB_SYNC=true \
LOKI_GITHUB_PR=true \
LOKI_GITHUB_LABELS=bug \
LOKI_GITHUB_LIMIT=10 \
loki start --github
```

### Improve an existing codebase

```bash
# No spec needed -- Loki analyzes the code and generates improvements
loki start

# Or give it a quick task
loki quick "improve test coverage to 80%"
```

### Run with budget and notifications

```bash
# Set a $5 budget, get Slack notifications
LOKI_SLACK_WEBHOOK=https://hooks.slack.com/services/xxx \
loki start ./prd.md --budget 5.00
```

### Background mode with monitoring

```bash
# Start in background
loki start ./prd.md --bg

# Monitor from dashboard
loki dashboard open

# Check status anytime
loki status

# View logs
loki logs 100

# Pause when needed
loki pause

# Resume later
loki resume
```

### Multi-provider comparison

```bash
# Run the same spec with different providers
loki start ./prd.md --provider claude
loki start ./prd.md --provider opencode --model openrouter/deepseek/deepseek-v3.2
```

---

## Environment Variables Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_MAX_ITERATIONS` | 1000 | Max loop iterations before exit |
| `LOKI_PROVIDER` | claude | AI provider (claude/opencode) |
| `LOKI_DASHBOARD` | true | Enable web dashboard |
| `LOKI_DASHBOARD_PORT` | 57374 | Port of the removed classic server; the Control Plane uses `--port` (default 47821) |
| `LOKI_BUDGET_LIMIT` | (none) | Cost budget limit in USD |
| `LOKI_GITHUB_IMPORT` | false | Import GitHub issues on start |
| `LOKI_GITHUB_SYNC` | false | Sync status back to issues |
| `LOKI_GITHUB_PR` | false | Create PR on completion |
| `LOKI_GITHUB_LABELS` | (all) | Filter issues by labels |
| `LOKI_GITHUB_MILESTONE` | (all) | Filter by milestone |
| `LOKI_GITHUB_ASSIGNEE` | (all) | Filter by assignee |
| `LOKI_GITHUB_LIMIT` | 100 | Max issues to import |
| `LOKI_GITHUB_REPO` | (auto) | Override repo detection |
| `LOKI_GITHUB_PR_LABEL` | (none) | Label for created PRs |
| `LOKI_SLACK_WEBHOOK` | (none) | Slack webhook URL |
| `LOKI_DISCORD_WEBHOOK` | (none) | Discord webhook URL |
| `LOKI_WEBHOOK_URL` | (none) | Custom webhook URL |
| `LOKI_WEBHOOK_SECRET` | (none) | HMAC-SHA256 key for the `X-Loki-Signature` header; without it nothing is sent |
| `LOKI_COMPLETION_PROMISE` | (none) | Explicit stop condition text |
| `LOKI_TELEMETRY` | (unset) | Anonymous diagnostics. `on` opts in; `off` opts out (opt-out wins). Unset: ON for an individual interactive install, auto-off in CI / non-interactive / `LOKI_ENTERPRISE=true` / `LOKI_AIRGAP=true`. |
| `LOKI_TELEMETRY_DISABLED` | (unset) | Set to `true` to hard-disable all anonymous diagnostics (always wins). |
| `DO_NOT_TRACK` | (unset) | Community convention: set to `1` to hard-disable all anonymous diagnostics. |
| `LOKI_TELEMETRY_ENDPOINT` | https://us.i.posthog.com | Override the analytics endpoint (used whenever telemetry is enabled). |
| `LOKI_TRACE_ENDPOINT` | (none) | Your own trace collector, OTLP over HTTP (no default; never egresses to us). |

### Telemetry and privacy

Anonymous diagnostics are ON by default for an individual interactive install
(disclosed once on first use) and auto-off in CI, non-interactive sessions, and
when `LOKI_ENTERPRISE=true` or `LOKI_AIRGAP=true` is set. `loki doctor --airgap`
shows the current state.

```bash
loki telemetry status   # show current collection state
loki telemetry on       # opt in (writes TELEMETRY_ENABLED=true to ~/.loki/config)
loki telemetry off      # opt out (always wins; writes TELEMETRY_DISABLED=true)
```

Precedence: any opt-out flag wins; else any opt-in flag enables; else OFF in
CI / non-interactive / enterprise / `LOKI_AIRGAP=true` contexts; else ON. See
[PRIVACY.md](https://github.com/asklokesh/loki-mode/blob/main/docs/PRIVACY.md)
for the exact data sent (os, arch, version, channel, anonymous distinct id; no
code, prompts, paths, keys, repo names, or emails; the payload has no IP field,
but the analytics service sees each request's source address).
