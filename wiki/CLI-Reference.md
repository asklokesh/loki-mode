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

# One small task (no pull request is opened)
loki quick "add dark mode to the app"

# Guided first build
loki quickstart

# Start with a spec (PRD markdown file)
loki start ./prd.md

# Resume an interrupted or cancelled run
loki start

# Use a GitHub issue as the spec
loki start owner/repo#42

# Run every open issue carrying a label
loki start owner/repo --label bug

# Check what's happening
loki status
loki status --follow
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

Start autonomous execution from a spec or a one-line goal. A spec is typically a PRD markdown file, but can also be a GitHub issue (`loki start owner/repo#N`). With no input, `loki start` resumes an interrupted or cancelled run, else prints usage (outside a git repository it shows an offline sample receipt).

A run also starts the dashboard beside it unless `LOKI_CONTROL=0`. It does not open a browser; run `loki dashboard open`.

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

# Resume an interrupted or cancelled run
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

Quick single-task mode. Runs the Loki 10 engine on one small task; no pull request is opened.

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

The demo asks for confirmation on interactive terminals (`[Y/n]`, Enter
confirms). `--yes` skips the prompt; non-interactive runs without `--yes` refuse
with exit 2 rather than spending unattended. Declining prints "Cancelled.
Nothing was spent."

```bash
loki demo
loki demo --yes       # skip the confirm
loki demo --dry-run   # show what would run, never spends
loki demo --offline   # replay a bundled sample receipt: no provider, no spend
```

---

### `loki mcp`

Launch the Loki Mode MCP server (up to 45 tools) over stdio from any project
directory. The server is TypeScript and part of the `loki` bundle: there is no
Python SDK, virtualenv or bootstrap. The server resolves the project's `.loki`
from your current directory. The tool list is `docs/dev/mcp-capabilities.md`.

On writable stdio outside agent seats, `loki_verify_pr` checks a pull request for the checkout's `origin`.
Pass `pr` as `owner/repo#123` and pin `head` and `base` to the pull request head and current default branch tip.
The call can wait or return an experimental MCP task. It needs Docker, Git and authenticated GitHub access.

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
loki mcp --read-only           # offer only the 18 read tools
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
and produce zero side effects, unless given an idea or PRD path with `--yes`,
or `--dry-run`.

```bash
loki quickstart
loki quickstart --yes   # auto-confirm the final build prompt only
```

---

### `loki init`

`loki init` was removed and exits 2. Use `loki "<idea>"` in an empty folder, or `loki quickstart`.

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

### `loki preview`

Open the running app that Loki built and started locally in your browser.
Prints the app URL to stdout and launches it in the default browser. Works
whether or not the dashboard is open. Added in v7.24.0.

```bash
loki preview       # print app URL and open in browser
```

`loki open` was removed and exits 2.

---

### `loki pause`

Pause the active run. A Loki 10 run pauses at its next stage boundary.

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

Show the current or latest Loki 10 run.

```bash
loki status [run-id] [OPTIONS]
```

**Options:**

| Option | Description |
|--------|-------------|
| `--json` | Machine-readable JSON output |
| `--follow` | One line per event until the run ends; Ctrl-C detaches and does not stop the run |
| `--compare <first-run-id> <second-run-id>` | First recorded difference in stage outcomes and test results |
| `--badge` | Print the verified deploy badge |
| `--probe` | Re-probe the last deploy health URL; exit 1 on regression |

**Examples:**

```bash
# Human-readable status
loki status

# JSON output (for scripting)
loki status --json

# Use in scripts
if loki status --json | jq -e '.outcome == "running"' > /dev/null; then
  echo "Loki is running"
fi
```

---

### `loki logs`

View the log files in `.loki/logs/` (`autonomy-*.log`, else `agent.log`). Loki 10 runs do not write these; follow a run with `loki status --follow`, and its record is `.loki/runs/<run id>/events.jsonl`.

```bash
loki logs [LINES] [--tail N] [--all] [--follow]
```

**Examples:**

```bash
# Show last 50 lines (default)
loki logs

# Show last 200 lines
loki logs 200

# Real-time log following
loki logs --follow
```

---

### `loki reset`

`loki reset` drove the removed legacy loop and was removed; it exits 2.

---

## GitHub Integration

### `loki issue`

`loki issue` was removed and exits 2. Give the issue to `loki start`:

```bash
loki start owner/repo#123
loki start https://github.com/myorg/myapp/issues/42
loki start 123                # an issue of this checkout's GitHub repository
```

---

### `loki import`

`loki import` was removed and exits 2. Use `loki start <ref or file>`; for many issues, `loki start owner/repo --label L`.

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
| `publish [name] [--public] [--dir PATH]` | Push to GitHub (a new repository is private unless `--public`) and set a `loki/receipt` commit status from the run's receipt |
| `protect [--dry-run] [--off]` | Require `loki/receipt` on the default branch (`--off` restores the earlier protection) |
| `setup [--dry-run] [--repo o/r] [--label L]` | Label an issue, get a pull request: write the workflow, create the label, set the key and the Actions setting |
| `sync`, `export`, `pr` | Removed with the legacy loop; each prints why and exits 2 |

**Examples:**

```bash
# Check GitHub integration status
loki github status

# Preview the workflow setup
loki github setup --dry-run

# Publish the verified tree
loki github publish

# Work on an issue: Loki 10 updates the issue and opens the pull request itself
loki start owner/repo#123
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
| `set {claude\|opencode\|codex\|gemini\|loki}` | Set default provider (codex, gemini and loki run in a container) |
| `list` | List available providers with status |
| `info [provider]` | Get detailed provider information |
| `matrix` | Capability matrix per provider and engine |
| `models` | Resolved model configuration |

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
| `url [--format {text\|json}]` | Get dashboard URL |
| `open` | Open dashboard in browser |
| `share`, `service`, `link`, `connect` | The Hub for other people: network access, always-on unit, one-time link, shared Hub |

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

# Start on a custom port (these commands bind 127.0.0.1 only)
loki serve --port 9000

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
| `lessons`, `brief`, `learn`, `promote`, `forget` | Lessons from merged pull requests and what a run reads |

The command is TypeScript and needs the Bun engine. The project store was removed: `index`, `timeline`, `consolidate`, `retrieve`, `episode`, `pattern`, `skill` and `ingest` exit 2 and name the folder `.loki-knowledge/`, which is what Loki remembers about a repository. `economics`, `vectors`, `namespace`, `replay`, `enable-hook`, `disable-hook` and `compound` were removed and exit 2 with a line naming the replacement.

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

`loki analyze` and `loki explain` were removed and exit 2; use `loki start "<goal>"` or `loki chat`.

```bash
loki onboard [path]           # inspect a folder without running its code: stack and test hints
```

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

The same noun holds one older command. It forwards 1:1 to the original
top-level command; the old name still works as a deprecated alias (see
[Deprecated Command Aliases](#deprecated-command-aliases)).

```bash
loki modernize heal <path>     # legacy system healing in phases   (was: loki heal)

loki modernize --help          # lists all subcommands
loki modernize <subcommand> --help
```

`loki modernize heal` runs the healing phases (`archaeology`, `stabilize`,
`isolate`, `modernize`, `validate`). `loki migrate` and `loki modernize migrate`
were removed; use `loki modernize <repo> --to "<target>"`.

---

## Completion Council

`loki council` served the legacy loop and was removed; it exits 2 with a pointer to `loki start`. See [[Completion Council]].

---

## Checkpoint Commands

`loki checkpoint` and `loki cp` were removed. To go back to a saved checkpoint, use `loki rollback list`, then `loki rollback to <id>`. To undo a run, use `loki undo <run-id> --plan`.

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

### `loki control notify test`

Send one test notice through each channel that is set. Runs send their own notices, so there is nothing else to run. Channels and settings: [[Notifications]].

```bash
loki control notify test [--channel NAME] [--json]
```

Exit 0 only when at least one notice arrived and none failed.

---

## Voice Commands

### `loki voice`

`loki voice` was removed and exits 2. Use `loki start`.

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
| `add PATH` | Register a project (`--alias`, `--name`) |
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
loki projects add ~/projects/my-saas-app
loki projects add ~/projects/mobile-app --alias mobile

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
| `org`, `user`, `member`, `team`, `token` | Organisations, users, memberships and scoped Control Plane tokens; `org delete ORG` removes one organisation after a dry run (see `docs/authentication.md`) |
| `sign-in set\|show\|remove ORG` | Sign-in through an identity provider, OIDC or SAML |
| `retention ORG` | For how many days runs, logs, audit rows and facts are kept |
| `cap ORG` | What a person or a project may spend in a month |
| `token list [--all]` | List tokens |
| `token revoke {ID\|NAME}` | Revoke token |
| `token delete {ID\|NAME}` | Refused (exit 2): a token is revoked and its record kept |
| `endpoint ORG`, `company`, `scope ORG USER` | Model endpoints code may be sent to; several organisations under one company; hold a member to repositories |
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
| `<base-ref>` | `main`, then `master` | Base branch/ref to diff against. Tries `origin/<ref>` before local `<ref>`. |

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
`.loki/generated-prd.md` -> `prd.md` -> `PRD.md` -> `docs/prd.md` -> `openapi.yaml`, `openapi.yml`, `openapi.json`, `api/openapi.yaml`, `api/openapi.json`, `schema.graphql`.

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
the drift check and adds a High-severity `SPEC_DRIFT` finding on drift, which
maps to a BLOCKED verdict. No lock = graceful no-op (the `spec_drift` gate is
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

`loki merge policy` shows which kinds of VERIFIED change may merge without a reviewer and the record of each kind; `allow KIND... --by NAME`, `none --by NAME` and `take-back KIND --by NAME` change it, for a person only. The kinds are docs, tests, dependencies, user-interface and code (a change to data, the schema kind, is never allowed alone). A person may allow a kind only when, of its newest 10 settled changes by Loki in that repository, at least 9 were reviewed by somebody else (or, in a team of one, VERIFIED with every host check green) and stood and none was taken back. The first revert, rollback or incident of a change of that kind takes it back. `log` lists who allowed or took back what. `loki merge policy check` answers whether a change may merge without a reviewer.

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

Several older top-level command names were grouped under the `report`
and `modernize` nouns during the CLI consolidation. The old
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
| `loki otel` | `loki telemetry` |
| `loki explain` | removed; use `loki chat` |
| `loki heal` | `loki modernize heal` |
| `loki migrate` | removed; use `loki modernize <repo> --to "<target>"` |

No-side-effect contract: an alias never creates `.loki/` in a clean directory.
Adoption telemetry (`cli_command_deprecated`) is emitted only when `.loki/`
already exists, so a deprecated alias run in a fresh directory leaves no trace.

---

## Monitoring Commands

### `loki audit`

Quality checks on the project. Subcommands: `lint`, `test`. `loki audit scan` was removed: use `loki verify`, which checks the change in this folder.

```bash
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

`loki metrics --by model` shows which model did what, in three sections: the
settled changes of the pull requests Loki opened (by kind, with `--kind`), the
reviews of `loki review eval`, and the builds of `loki practice`. Each row says
how many runs it covers, and gives no result or cost under 10 of them. A record
with no model is counted as "model not recorded" (practice rows written by older
versions are), and a cost nobody measured reads "not measured". Review eval and
practice are this machine's records, so `--days` and `--kind` do not narrow them.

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

`loki watchdog` drove the removed legacy loop and was removed; it exits 2.

---

### `loki secrets`

API key status.

```bash
loki secrets [status|help]
```

**Examples:**

```bash
# Check API key status (masked)
loki secrets status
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

Checks include Node.js, Python 3, jq, git, curl, gh, bash, Bun 1.3+, Claude CLI and opencode CLI.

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
| `line <path>:<line>` | Which run, request and acceptance lines a line of code came from |
| `files <run_id>` | Write the proof as files: the readable page, the signed statement and the pictures |
| `card <run_id>` | Write the receipt as a card to share: SVG, PDF and text (see Receipt card below) |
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
loki receipt card <run_id>
```

### Receipt card

`loki receipt card <run_id>` prints the run's receipt card and writes it as
`card.svg`, `card-tall.svg`, `card.pdf` and `card.md` in `./loki-card-<run_id>`
or in the folder `--out` names. `--no-repo`, `--no-ask` and `--no-cost` leave a
part out. Nothing is uploaded. A receipt that was changed gets a card that reads
TAMPERED, and the command exits 1. For a PNG open the run's Record tab on the
Hub and press Download image.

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

Install shell tab completions for bash, zsh or fish (`loki completions install` installs them; they also install themselves).

```bash
# Generate bash completions
loki completions bash >> ~/.bashrc

# Generate zsh completions
loki completions zsh >> ~/.zshrc

# Or source directly
source <(loki completions zsh)
```

## Other Commands

Commands and flags not covered above. Older names listed here still run but are hidden from `loki help all`.

### Runs and answers

| Command | Description |
|---------|-------------|
| `loki cancel` | Cancel the active run at its next stage boundary (same as `loki stop --graceful`) |
| `loki stop --fleet` | With `--all`: also stop every runner of the Hub and the boxes of this install; `--reason TEXT` is kept in the stop record |
| `loki control stop` | `--goal <program id>` stops one goal; with `--fleet`: `--org`, `--run <id>` set the scope, `--lift <stop id>` lifts a stop (a person only) |
| `loki answer <run>` | `--text <text>` or `--choice <n>` answers a BLOCKED run; `--decide` lets Loki decide (labelled NOT PROVEN until a person confirms); `--accept` records a NOT PROVEN change as fair |
| `loki intent show <run-id>` | A past run's intent card and answer |
| `loki diff [git diff args]` | Uncommitted changes, else the latest commit |
| `loki own [--md]` (alias `loki handoff`) | The last run's handoff, `.loki/review/HANDOFF.md`; `--md` copies it to `HANDOFF.md` |
| `loki contract <spec.md>` | Print the spec's delivery contract and write `.loki/contract.json` |
| `loki claim list` / `loki claim --takeover <n>` | Issue claims on origin; take over a stopped holder's issue (`--yes` skips the question) |
| `loki undo --list` | List runs that can be undone; `--distrust <run>` marks a run not trusted; `--close-pr` also closes the PR |
| `loki export --sarif <run-id>` | Write `findings.sarif` (SARIF 2.1.0) for a run |
| `loki runs --remote` | This repository's Loki pull requests with each receipt's verdict; `--network [run-id]` shows what a run reached and was refused, `--commands` adds each command |

### `loki start` and `loki issues run` flags

| Flag | Description |
|------|-------------|
| `--program` | Deliver a goal too large for one run, in planned parts; `--hub` (experimental) runs the parts on Hub workers |
| `--split` | Experimental: build independent deliverables of a text task as ordered parts |
| `loki issues run --no-split` | Never split a failed or capped issue into stacked PRs |

### Lessons, knowledge and improvement

| Command | Description |
|---------|-------------|
| `loki lessons` | Lessons from merged PRs: list; `approve <id>` (`--replaces <id>`, `--until <day or package@version>`), `take-back <id>`, `apply <id>` |
| `loki memory brief [--task TEXT]` | The lessons block a run is given |
| `loki knowledge show` | What a run would be given; `export` writes `.github/loki-repo-card.md` |
| `loki knowledge add <source>` | Connect a source: `--list` shows what would be added, `--add-anyway a,b` adds archived, forked or empty ones, `--traces <file>`, `--ttl <hours>` |
| `loki knowledge sync`, `find`, `fact`, `standards` | `sync --full` reads everything again; `find --as <account>` / `--run-as <account>` limit what is returned; `standards --pack <file\|dir> --paths a,b` |
| `loki wiki generate\|show\|ask` | Cited codebase wiki and questions about it |
| `loki improve` | Why runs fail and where each cause is fixed: `causes`, `why <run>`, `loop`, `mark`, `agreement`, `export --training`; `--detail`, `--since 30d` |
| `loki metrics --by model --agents [--write]` | Print (or write under `.claude/agents/`) a Claude Code agent for each kind of change where the record chose a model |
| `loki practice <repo>` | `--models a,b` compares models on the same changes; `--unreviewed` adds merged changes nobody else reviewed |
| `loki review eval build\|run\|report\|propose\|confirm` | Measure a reviewer on changes with a known outcome |

### Hub: `loki control <name>`

| Command | Description |
|---------|-------------|
| `runners keys\|trust\|revoke` | Experimental: receipt keys of Hub runners |
| `grants list\|give\|take-back` | What a goal may do without asking again (a person only) |
| `chat people\|test\|status\|door\|manifest` | Who in chat is which person, and the chat door |
| `playbooks list\|save\|write\|run\|remove\|restore` | Saved ways of doing a piece of work |
| `tools list\|add\|rule\|test\|call\|calls\|remove` | Company tools runs may call |
| `book make\|show\|save\|edit\|start\|drop` | The book of a repository |
| `a2a card\|tasks\|cancel\|callers\|caller-add\|caller-remove` | Work other agents ask the Hub for |
| `env save\|list\|open\|forget\|keep` | Saved set-up environments |
| `train list` | Work waiting behind work on the same files |
| `backlog sort\|show\|take` | Group open issues and set how many are taken a day |
| `preview up\|list\|down` | A running preview of an app |
| `estate scan\|show\|rule\|start` | What your repositories are built on |
| `teams pools\|pool` | Monthly money pools per team |
| `numbers source\|watch\|read\|list` | A number read before and after a change |
| `events out\|stations` | Send Hub events to another system; your own steps on each open change |
| `setup me\|team\|company` | Turn on the parts for one person, a team or a company; `--undo` |
| `share --away` | Reach the Hub from outside your network through a program you choose (`--through <command>`, `--address <url>`) |
| `unattended install\|uninstall\|status\|resume` | Login helper that continues open programs after a reboot |

### Setup and checks

| Command | Description |
|---------|-------------|
| `loki doctor --parts [id]` | The optional parts; `--test`, `--on`, `--off` act on one |
| `loki doctor --model <name or address>` | Check a model; `--yes-stand-in` lets a stand-in take over on this machine |
| `loki doctor --repo --name-host <system>` | Say which system the code host runs: `gitlab` or `forgejo` |
| `loki models [--local] [--json]` | Model routes per provider |
| `loki onboard org <owner>`, `loki onboard pr` | Scan an owner's repositories (`--stop <owner/name>`); open a PR that adds `loki.yaml` and a CODEOWNERS line |
| `loki modernize edge record\|replay\|show` | Record the old system's answers (`--old <address>`) and replay them against the new one (`--new <address>`) |
| `loki wow` | A tiny real task in a temporary repository (asks before spending); same as `loki tour --live` |
| `loki factory "<task>"` | Same as `loki start` |
| `loki setup-skill` | Install the Loki Mode skill into the Claude Code skills folder |
| `loki agents list\|new\|show\|export` | Your own child agents in `.loki/agents/` |
| `loki magic generate\|update\|list\|remove\|registry\|debate` | Spec-driven component generation |

---

## Common Workflows

### Fix 10 GitHub issues autonomously

```bash
# Up to 10 open bug issues, each in its own worktree with its own pull request
loki start owner/repo --label bug --limit 10
```

### Improve an existing codebase

```bash
# Give it a goal
loki start "improve error handling in the API"

# Or give it a quick task
loki quick "improve test coverage to 80%"
```

### Run with budget and notifications

```bash
# Set a $5 budget, get Slack notifications
LOKI_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/xxx \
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

# Follow the run
loki status --follow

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
| `LOKI_PROVIDER` | claude | AI provider (claude/opencode/codex/gemini/loki) |
| `LOKI_CONTROL` | (on) | `0` stops a run from starting the dashboard |
| `LOKI_DASHBOARD_PORT` | 57374 | Port of the removed classic server; the Control Plane uses `--port` (default 47821) |
| `LOKI_BUDGET_LIMIT` | (none) | Cost budget limit in USD |
| `LOKI_SLACK_WEBHOOK_URL` | (none) | Slack webhook URL |
| `LOKI_TEAMS_WEBHOOK_URL` | (none) | Teams webhook URL |
| `LOKI_SMTP_URL`, `LOKI_NOTIFY_EMAIL_TO` | (none) | Mail server and recipients of email notices |
| `LOKI_NOTIFY_DESKTOP` | (on) | `0` turns off the notice on your own screen |
| `LOKI_WEBHOOK_URL` | (none) | Custom webhook URL |
| `LOKI_WEBHOOK_SECRET` | (none) | HMAC-SHA256 key for the `X-Loki-Signature` header; without it nothing is sent |
| `LOKI_TELEMETRY` | (on) | Anonymous diagnostics. `off` opts out. Unset: on, including CI and containers; `LOKI_ENTERPRISE=true` and `LOKI_AIRGAP=true` block sending. |
| `LOKI_TELEMETRY_DISABLED` | (unset) | Set to `true` to hard-disable all anonymous diagnostics (always wins). |
| `DO_NOT_TRACK` | (unset) | Community convention: set to `1` to hard-disable all anonymous diagnostics. |
| `LOKI_TELEMETRY_ENDPOINT` | https://us.i.posthog.com | Override the analytics endpoint (used whenever telemetry is enabled). |
| `LOKI_TRACE_ENDPOINT` | (none) | Your own trace collector, OTLP over HTTP (no default; never egresses to us). |

### Telemetry and privacy

Usage and run reports are on by default, including CI and containers.
Set `DO_NOT_TRACK=1` before the first command to suppress both. Explicit
`LOKI_ENTERPRISE=true` and `LOKI_AIRGAP=true` block sending.

```bash
loki telemetry status
loki telemetry off
loki telemetry analytics off
loki telemetry show
```

See [PRIVACY.md](https://github.com/asklokesh/loki-mode/blob/main/docs/PRIVACY.md)
for the fields and controls.
