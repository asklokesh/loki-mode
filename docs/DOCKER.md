# Loki Mode

**Multi-agent autonomous development system. Takes a spec to a deployed product with minimal human intervention.**

Transform your spec into a fully built, production-ready product. Built on 2025 research from OpenAI, Google DeepMind, and Anthropic. Source-available under BUSL-1.1.

The image ships the Claude Code CLI pre-installed, so it can run real builds out of the box. Just supply credentials (see Authentication below).

Docker is where sandboxes and runs happen. `loki docker` gives you the full local experience in one command (including `.loki/` state, resume, and continuity), so start there. The raw `docker run` and `docker compose` methods below remain available as alternatives.

## Quick Start (loki docker, easiest)

If you already have loki installed on the host (npm/brew/bun) plus Docker, `loki docker` is the simplest way to run loki in a container. It is a thin host wrapper around the published image: it runs any loki command inside `asklokesh/loki-mode` with zero config.

```bash
# Run a build against a spec in the current directory
loki docker start prd.md

# Any loki command works
loki docker status

# Print the docker command it would run, without running it (docker must still be installed)
loki docker --dry-run start prd.md
```

For a container that stays on and takes work while your machine is closed, see [runner.md](runner.md).

What it does for you automatically:

- Bind-mounts the current folder to `/workspace`, so `.loki/` state (memory, session, queue, checkpoints) persists on the host. Resume and continuity behave exactly like the local `loki` CLI. Stop a build and run `loki docker start prd.md` again later and it resumes with full memory and session continuity.
- Auto-detects auth, in this order:
  1. `ANTHROPIC_API_KEY` if set in your environment (explicit), else
  2. your host's existing Claude Code login (macOS Keychain, or `~/.claude/.credentials.json` on Linux), extracted to a private temp file and mounted read-write so the in-container claude can refresh the short-lived token. A Claude Code Max/Pro subscriber needs no API key; it just reuses the login. Else
  3. an honest error with setup guidance.
- Forwards `~/.gitconfig` and `~/.config/gh` (read-only) plus `GITHUB_TOKEN`/`GH_TOKEN` if set, so commits and PRs work like local.
- Registers the project with the host dashboard, so one host `loki dashboard` shows all your `loki docker` and local `loki start` projects in a single unified view (see "Run loki in multiple repos" below). Builds run with the dashboard off. `loki start` refuses `--api` (exit 2), so use the host `loki dashboard` to watch them.

Flags:

| Flag | Description |
|------|-------------|
| `--image IMG` | Override the image (default `asklokesh/loki-mode:latest`) |
| `--dry-run` | Print the docker command that would run, then exit |

The credentials temp file used for Auth method 2 is created with `0600` permissions and wiped on exit. It is never written into the project, never committed, never logged.

Requirements: loki installed on the host (npm/brew/bun) plus Docker. `loki docker` is a host wrapper; it does not bundle the image, it pulls/runs the published one.

### Run loki in multiple repos (unified dashboard)

`loki docker` is a first-class multi-repo surface, just like the host CLI. You can run `loki docker start` in several different folders at once:

```bash
cd ~/work/api      && loki docker start prd.md
cd ~/work/frontend && loki docker start prd.md
cd ~/work/cli      && loki docker start prd.md
```

Each repo gets its own container (deterministic name `loki-<hash-of-path>`), its own bind-mounted `/workspace`, and its own `.loki/` state on the host, so two repos run as two concurrent containers without colliding on a shared port.

Every `loki docker` project registers on the host (with its real folder path) into the same machine-global registry the host dashboard reads. So one host dashboard shows them all:

```bash
loki dashboard      # on the host -- lists ALL projects
```

The host `loki dashboard` lists every project whether it runs via local `loki start` or via `loki docker start`, and reads each project's runs from its bind-mounted `.loki/`. One dashboard, all repos, same as the local CLI experience.

Note: `loki docker` builds run with the dashboard off by default (so concurrent runs never fight over one port). The unified view is the host `loki dashboard`.

Stopping a containerized build: `loki stop` in the project folder stops its container (`docker stop loki-<hash-of-path>`, the same thing you can run yourself). The run inside the container is not stopped through a file in the workspace: the Loki 10 engine reads no `.loki/STOP`.

## Quick Start (docker compose)

If you prefer not to install loki on the host, `docker compose` builds the image from the repo and runs Loki in it. You set credentials once in a `.env` file and never retype long flags.

```bash
# 1. Get the repo (provides docker/docker-compose.yml and docker/.env.example)
git clone https://github.com/asklokesh/loki-mode.git
cd loki-mode

# 2. Copy the env template and set your key
cp docker/.env.example .env
# edit .env, set ANTHROPIC_API_KEY=sk-ant-...

# The image build copies loki-ts/dist, which is not committed: build it first
(cd loki-ts && bun install && bun run build)

# 3. Run a build against a spec in the repo root (mounted as /workspace)
docker compose -f docker/docker-compose.yml run loki start prd.md
```

To change anything (budget, provider), edit `.env` and run the command again. No flags to retype.

Loki reads `loki.yaml` from the mounted repository; `loki start --config` was removed. See [Configuration](INSTALLATION.md#configuration).

With the dashboard UI:

```bash
docker compose -f docker/docker-compose.yml run --service-ports loki start prd.md    # the compose file sets LOKI_DASHBOARD=true
# Dashboard at http://localhost:47822/#token=<token> (token: LOKI_CONTROL_TOKEN, else ./.loki/dashboard/control-token)
```

## Quick Start (docker run)

If you prefer `docker run`, pass the key as an environment variable:

```bash
# Pull the latest image
docker pull asklokesh/loki-mode:latest

# Show help
docker run --rm asklokesh/loki-mode

# Start autonomous mode with a spec
docker run -it \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md

# With dashboard UI (up while the run's container is up)
docker run -it \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -e LOKI_DASHBOARD=true \
  -p 127.0.0.1:47821:47821 \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md
# Dashboard at http://localhost:47821/#token=<token> (token: ./.loki/dashboard/control-token, or pass -e LOKI_CONTROL_TOKEN)
```

## Authentication

Loki uses Claude (the only provider pre-installed in the image). There are two ways to authenticate.

### Method 1: API key (default, recommended)

Set `ANTHROPIC_API_KEY`. Get a key from https://console.anthropic.com/settings/keys.

With compose, put it in `.env`:

```bash
# .env
ANTHROPIC_API_KEY=sk-ant-...
```

With `docker run`, pass it directly:

```bash
docker run -it \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md
```

### Method 2: Mount host OAuth credentials (Claude Max/Pro subscribers, no API key)

If you have a Claude Code Max or Pro subscription and no API key, mount your host login credentials into the container.

macOS (credentials live in the Keychain, export them to a file first):

```bash
security find-generic-password -s "Claude Code-credentials" -w \
  | jq '{claudeAiOauth}' > .loki-oauth-credentials.json

docker run -it \
  -v "$(pwd)/.loki-oauth-credentials.json:/home/loki/.claude/.credentials.json:rw" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md
```

Linux (credentials are already a file at `~/.claude/.credentials.json`, mount it directly):

```bash
docker run -it \
  -v ~/.claude/.credentials.json:/home/loki/.claude/.credentials.json:rw \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md
```

For compose, uncomment the OAuth-mount volume line in `docker/docker-compose.yml`.

Notes for Method 2:
- The mount must be `rw` so refreshed tokens persist back to the host file.
- Never commit `.loki-oauth-credentials.json`. It contains a live token.
- Tokens are short-lived (hours). If a container sits idle past expiry, re-export the file before the next run.

## State and Memory Persistence

Loki writes its state to `.loki/` inside `/workspace` (memory, session, queue, checkpoints). Because the project directory is bind-mounted to `/workspace`, that state lives on your host and persists across runs. Stop a build and start it again later and it resumes with full memory and session continuity.

## Image Details

| Property | Value |
|----------|-------|
| Base | Ubuntu 24.04 |
| User | `loki` (UID 1000, non-root) |
| Workdir | `/workspace` |
| CMD | `loki help` |
| Exposed Port | `47821` (Control Plane: dashboard and API; token required when published) |
| Node.js | 24 LTS |
| Python | 3.x |
| GitHub CLI | v2.65.0 |
| Claude Code CLI | pre-installed |

## Usage Examples

```bash
# Interactive shell
docker run -it --entrypoint bash -v "$(pwd)":/workspace asklokesh/loki-mode

# Background autonomous mode (docker -d backgrounds it; do not add --bg)
docker run -d \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start prd.md

# Quick single-task mode
docker run -it \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode quick "add login page"

# Check status
docker run -it -v "$(pwd)":/workspace asklokesh/loki-mode status

# Build a GitHub issue (init and issue were removed; start takes the issue)
docker run -it \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  -v "$(pwd)":/workspace \
  asklokesh/loki-mode start https://github.com/org/repo/issues/42
```

## Providers

Claude is the default provider and the only CLI pre-installed in this image.

| Provider | Tier | In this image | Notes |
|----------|------|---------------|-------|
| Claude Code | Tier 1 (default) | Yes | Full feature support (subagents, parallel, Task tool, MCP) |
| opencode | Model-agnostic | No | Any model, including OpenRouter. Install the CLI in a derived image. |
| Pi | Model-agnostic | Sandbox image | Build the sandbox with `loki sandbox build` on the worker. Pi needs no separate CLI. See [coding agents](coding-agents.md). |

Setting `LOKI_PROVIDER` to a retired provider (`cline`, `aider`, `codex`, `gemini` or `loki`) exits 2 with migration instructions.

To use opencode, build a derived image that installs its CLI, then set `LOKI_PROVIDER` and the relevant API key. Example skeleton:

```dockerfile
FROM asklokesh/loki-mode:latest
USER root
RUN npm install -g opencode-ai
USER loki
```

```bash
docker run -it \
  -e LOKI_PROVIDER=opencode \
  -e LOKI_OPENCODE_MODEL=openrouter/deepseek/deepseek-v3.2 \
  -e OPENROUTER_API_KEY="$OPENROUTER_API_KEY" \
  -v "$(pwd)":/workspace \
  your-derived-image start prd.md
```

## Volume Mounts

| Host Path | Container Path | Mode | Purpose |
|-----------|---------------|------|---------|
| Project dir | `/workspace` | `rw` | Source code, PRD files, and persisted `.loki/` state |
| OAuth credentials | `/home/loki/.claude/.credentials.json` | `rw` | Claude Max/Pro login (Auth Method 2) |
| `~/.gitconfig` | `/home/loki/.gitconfig` | `ro` | Git configuration |
| `~/.ssh` | `/home/loki/.ssh` | `ro` | Git SSH authentication |
| `~/.config/gh` | `/home/loki/.config/gh` | `ro` | GitHub CLI authentication |

```bash
# Full setup with Git and GitHub access
docker run -it \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  -v "$(pwd)":/workspace \
  -v ~/.gitconfig:/home/loki/.gitconfig:ro \
  -v ~/.ssh:/home/loki/.ssh:ro \
  -v ~/.config/gh:/home/loki/.config/gh:ro \
  -e LOKI_DASHBOARD=true \
  -p 127.0.0.1:47821:47821 \
  asklokesh/loki-mode start prd.md
```

> **SSH Note**: Prefer SSH agent forwarding over mounting private keys. Mount only `known_hosts` and public keys when possible.

## Environment Variables

### Credentials

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key (Auth Method 1, default for Claude provider) |
| `OPENROUTER_API_KEY` | OpenRouter key for Pi or opencode with an `openrouter/...` model |
| `GITHUB_TOKEN` | GitHub personal access token |

### Settings the image reads

| Variable | Description | Default |
|----------|-------------|---------|
| `LOKI_PROVIDER` | Coding provider (`claude`, `opencode` or `pi`) | `claude` |
| `LOKI_PI_MODEL` | Model ID for Pi, for example `openrouter/deepseek/deepseek-v3.2` | See [coding agents](coding-agents.md) |
| `LOKI_BUDGET_LIMIT` | Per-run limit on reported spend in USD. Active calls can exceed it. `--max-cost` takes precedence. | unset (no cap) |
| `LOKI_DASHBOARD` | `true` asks for the dashboard and its API (the container wrappers set it) | unset |
| `LOKI_DASHBOARD_PORT` | Host port for a container's dashboard (`loki docker`, compose); the Control Plane listens on 47821 inside | `47822` |
| `LOKI_CONTROL_TOKEN` | Dashboard/API bearer token; unset: one is written to `.loki/dashboard/control-token` (0600) | unset |

### Sandbox (`loki sandbox`)

| Variable | Description | Default |
|----------|-------------|---------|
| `LOKI_SANDBOX_MODE` | Set inside the sandbox image | set by the image |
| `LOKI_ALLOWED_PATHS` | Host paths the sandbox may mount writable (does NOT restrict agent writes) | all |
| `LOKI_BLOCKED_COMMANDS` | Blocked `loki sandbox run` argv (does NOT filter agent commands) | `rm -rf /,dd if=,mkfs,...` |

The legacy loop's settings that earlier versions of this page listed
(`LOKI_MAX_ITERATIONS`, `LOKI_MAX_RETRIES`, `LOKI_AUTONOMY_MODE`,
`LOKI_COMPLETION_PROMISE`, `LOKI_PARALLEL_MODE`, `LOKI_MAX_PARALLEL_AGENTS`,
`LOKI_SKIP_MEMORY`, `LOKI_SKIP_PREREQS`, `LOKI_STAGED_AUTONOMY`,
`LOKI_AUDIT_LOG`, the `LOKI_PHASE_*` switches and `LOKI_TLS_CERT` /
`LOKI_TLS_KEY`) change nothing in a Loki 10 run: the engine does not read
them. The settings Loki supports are in
[docs/environment-variables.md](environment-variables.md).

## CLI Commands

| Command | Description |
|---------|-------------|
| `start [PRD]` | Start autonomous execution |
| `quick "task"` | Quick single-task mode |
| `stop` | Stop execution |
| `pause` / `resume` | Pause/resume execution |
| `status [--json]` | Show current status |
| `logs` | Show a legacy log file (a Loki 10 run writes none; use `status --follow`) |
| `dashboard <cmd>` | Dashboard server: start, stop, status, url, open |
| `provider <cmd>` | Manage provider: show, set, list, info |
| `memory <cmd>` | Cross-project learnings |
| `config <cmd>` | Configuration: show, init, edit, path |
| `docker <cmd>` | Run any loki command inside the published image (host wrapper, zero config) |
| `sandbox <cmd>` | Docker sandbox: start, stop, status, logs, shell |
| `version` | Show version |
| `help` | Show help |

### Start Options

```
--provider NAME     AI provider: claude (default), opencode or pi
--parallel K        With --label or several issue refs: K issues at once
--bg, --background  Run in background (same as --detach)
--budget USD        Set cost budget limit
--max-cost USD      Spend cap in USD
--no-pr             Build and verify without opening a pull request
--dry-run           Print the provider, model and cap; spend nothing
--yes, -y           Accepted and ignored
```

## Docker Compose Reference

The repo ships a ready-to-use `docker/docker-compose.yml` with an `env_file: .env` and an `ANTHROPIC_API_KEY` passthrough, plus a commented OAuth-mount volume for Auth Method 2. Copy `.env.example` to `.env`, set your key, and run. For reference, the service looks like this (abridged):

```yaml
services:
  loki:
    build:
      context: ..
      dockerfile: docker/Dockerfile
    image: loki-mode:latest
    env_file:
      - path: ../.env
        required: false
    volumes:
      - ..:/workspace:rw
      - ~/.gitconfig:/home/loki/.gitconfig:ro
      - ~/.ssh:/home/loki/.ssh:ro
      - ~/.config/gh:/home/loki/.config/gh:ro
      # Auth Method 2 (Claude Max/Pro): uncomment to mount host OAuth credentials
      # - ../.loki-oauth-credentials.json:/home/loki/.claude/.credentials.json:rw
    environment:
      - ANTHROPIC_API_KEY
    ports:
      - "127.0.0.1:${LOKI_DASHBOARD_PORT:-47822}:47821"
    working_dir: /workspace
    stdin_open: true
    tty: true
```

```bash
cp docker/.env.example .env       # then edit .env and set ANTHROPIC_API_KEY
docker compose -f docker/docker-compose.yml run loki start prd.md
```

## Security-Hardened Sandbox

For untrusted PRDs, enterprise, or CI/CD environments:

```bash
# Build sandbox image (first build loki-ts/dist: cd loki-ts && bun install && bun run build)
docker build -t loki-mode:sandbox -f docker/Dockerfile.sandbox .

# Run with resource limits and security controls
docker run -it \
  --cpus=2 --memory=4g --pids-limit=256 \
  --security-opt=no-new-privileges:true \
  --cap-drop=ALL --cap-add=CHOWN \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -v "$(pwd)":/workspace \
  loki-mode:sandbox start prd.md

# Or use the built-in sandbox launcher
./autonomy/sandbox.sh start prd.md
```

Sandbox features: seccomp profile, capability dropping, resource limits, network isolation, optional read-only workspace.

## Healthcheck

The image includes a built-in healthcheck that verifies `loki version` responds correctly. Check container health with:

```bash
docker inspect --format='{{.State.Health.Status}}' <container-id>
```

## Tags

| Tag | Description |
|-----|-------------|
| `latest` | Latest stable release |
| `X.Y.Z` | One per release version |
| `sandbox` | Security-hardened image (Debian slim); not published by the release workflow, build it locally |

## Links

- [GitHub Repository](https://github.com/asklokesh/loki-mode)
- [Installation Guide](https://github.com/asklokesh/loki-mode/blob/main/docs/INSTALLATION.md)
- [Documentation](https://asklokesh.github.io/loki-mode)
- [PRD Templates](https://github.com/asklokesh/loki-mode/tree/main/templates)

## License

Business Source License 1.1 (BUSL-1.1). Source-available, not open source. See [LICENSE](https://github.com/asklokesh/loki-mode/blob/main/LICENSE) and [docs/LICENSE-CHANGE-NOTICE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/LICENSE-CHANGE-NOTICE.md). Converts to Apache 2.0 on March 19, 2030.

## Support

- [GitHub Issues](https://github.com/asklokesh/loki-mode/issues)
- [Documentation Wiki](https://github.com/asklokesh/loki-mode/wiki)

## Always running: one container that works tagged issues

`loki issues watch owner/repo` is the always-on form of Loki. It keeps its own checkout of the repository current, and every interval it works each open issue that carries the label (default `loki`) and has no Loki pull request yet, one pull request per issue. The image's entrypoint is `loki`, so the container command is just the arguments:

```bash
docker run -d --name loki-watch \
  -e GH_TOKEN -e ANTHROPIC_API_KEY -e LOKI_WATCH_SETUP_GIT=1 \
  asklokesh/loki-mode:latest issues watch OWNER/REPO --label loki --interval 300 --parallel 2
```

With Docker Compose it is two steps: write a `.env` file with `LOKI_WATCH_REPO=owner/repo`, `GH_TOKEN` and `ANTHROPIC_API_KEY` beside `deploy/docker-compose/loki-watch.yml`, then run `docker compose -f deploy/docker-compose/loki-watch.yml up -d`.

- Credentials come from the environment only: `GH_TOKEN` (a token that can read issues and push branches and open pull requests on that repository) and `ANTHROPIC_API_KEY`. `LOKI_WATCH_SETUP_GIT=1` lets git push over https with that token.
- One container per repository. Two on the same repository would pick up the same issue.
- Nothing on its disk needs to survive a restart: the checkout is rebuilt from GitHub, and an issue that already has an open Loki pull request goes on in it, unless nothing moved there since the last try. With an empty disk that last try is not known, so an unfinished one is tried once more.
- An issue whose runs end with no pull request is tried twice (`LOKI_WATCH_ATTEMPTS`), then held back; the log names it and the file to delete to try again. This keeps a failing issue from being rerun, and paid for, every interval.
- Stop it with SIGTERM (docker stop): the pass in flight is interrupted and the loop ends.
- Manifests: `deploy/docker-compose/loki-watch.yml` (Compose), `deploy/kubernetes/loki-watch.yaml` (Deployment) and `deploy/ecs/loki-watch-task.json` (Fargate task). Options: `--label`, `--interval` (seconds, 30 or more), `--parallel`, `--limit`, `--draft`, `--no-follow-up`, `--once` (one pass, then exit), `--dir` (where checkouts live; `LOKI_WATCH_DIR`).
- Follow-ups: after each pickup pass the loop runs `loki address --post` for every open Loki pull request whose head, conversation, checks or mergeable state changed. A review comment, a plain comment from a user with write access, a failing check and a conflict with the base branch each get one run on the branch, and a change lands only with its own VERIFIED receipt. `--no-follow-up` turns this off.
- PR Steward: a pull request that carries the label `claude-pr-steward-watching` is left to PR Steward and named in the log. Two agents never push to one branch.
- The board is GitHub. At start the loop prints three links: issues waiting (the label), pull requests labelled `loki: checks passed, please review` (the link also lists the older `loki: safe to merge`, which Loki replaces when it next labels that pull request), and pull requests labelled `loki: needs you`. Each Loki pull request head also carries the commit status `loki/receipt`.
- Replies, run receipts and a bundle of each run branch are kept under `<watch dir>/<owner>__<repo>.address/kept` before a follow-up clone is removed.
