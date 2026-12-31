# Alternative Installation Methods

The recommended installation is via npm or Homebrew (see [INSTALLATION.md](INSTALLATION.md)). These alternatives serve specific use cases.

---

## Git Clone (Manual)

Best for: contributors, development, or environments without npm/brew.

```bash
# Clone to Claude Code skills directory
git clone https://github.com/asklokesh/loki-mode.git ~/.claude/skills/loki-mode

# Optionally add CLI to PATH:
ln -sf ~/.claude/skills/loki-mode/bin/loki /usr/local/bin/loki
```

**Update:** `cd ~/.claude/skills/loki-mode && git pull`

**Limitation:** Does not install the `loki` CLI to PATH automatically. You must symlink or add to PATH manually.

A clone anywhere else is a source checkout: it leaves the Hub of another installed Loki on this machine alone. Add `--from-source` to `loki control serve`, `stop` or `open` to use that Hub from the clone.

---

## Docker

**Status:** Image exists on Docker Hub. Tags: `latest`, one per release version (for example `X.Y.Z`, matching the npm version).

```bash
docker pull asklokesh/loki-mode:latest
```

**Limitation:** The image ships the Claude Code CLI. Docker is useful for:

- CI/CD sandbox execution (running `loki` in isolated environments)
- Testing Loki Mode without modifying your local system
- Air-gapped environments with pre-built images

`loki docker <command>` runs any loki command in the image with the current folder mounted, so `.loki/` state and resume behave like the local CLI.

See [DOCKER.md](DOCKER.md) for Docker-specific usage instructions.

---

## GitHub Action

Loki no longer ships a pull request review action (removed in the release after 11.178.0). For review on pull requests use Claude Code itself: `anthropics/claude-code-action@v1`, `/code-review --comment` from a terminal, or Code Review on Team and Enterprise plans. A workflow pinned to an older tag (`asklokesh/loki-mode@v5` and the like) keeps working. To turn a labelled issue into a verified pull request in GitHub Actions, see [Triggers without a cloud](v10/GUIDE.md#triggers-without-a-cloud).

---

## GitHub Release Download

**Status:** Working. Release assets available for each version.

```bash
# Download the latest release and extract to the skills directory
VERSION=$(npm view loki-mode version)
curl -sL https://github.com/asklokesh/loki-mode/archive/refs/tags/v${VERSION}.tar.gz | tar xz
mv loki-mode-${VERSION} ~/.claude/skills/loki-mode
```

**Best for:** Offline or air-gapped environments, pinned version deployments.

---

## Setup requirements (LM-001)

This is the authoritative statement of what Loki Mode needs to run a first task. It mirrors one shared table, `autonomy/lib/setup-requirements.json`. `loki doctor`, `loki doctor --requirements`, `loki doctor --json` (key `requirements`), `loki setup`, and the runtime "provider CLI missing" errors all read that table, so wording and fixes match.

Normal repository build dependencies (the toolchain of the project you point Loki at) are not Loki overhead and are not listed.

### How to read your machine

```
loki doctor --requirements   # per path: ready or not ready, each item required or optional, present or missing, one-line fix
loki doctor --json           # same data under "requirements", plus "first_task_ready"
```

A first task is ready when every required "All paths" item is present and at least one execution path is ready. `first_task_ready` in the JSON reports exactly that. It checks presence on this machine; it does not prove that a provider login is valid or that an API key is accepted.

### Execution paths

- Claude Code CLI path: the default. `loki start` runs the `claude` binary you installed and logged in with `claude auth login`. `loki chat` (with the claude provider) and `loki edit` call the `claude` CLI directly.
- Anthropic API-key path (Agent SDK, no `claude` CLI): `loki "<goal>"` needs only Anthropic credentials (for example `ANTHROPIC_API_KEY`), the `@anthropic-ai/claude-agent-sdk` package with its platform binary (not installed with Loki: fetched once on first use, see [The Agent SDK is fetched on first use](#the-agent-sdk-is-fetched-on-first-use)), and Bun. No `claude` CLI and no extra setting: the engine runs every session on the bundled SDK unless `LOKI_E10_INVOKER=cli`. `loki start ./prd.md` runs the same engine for a PRD of any size (one over 100000 bytes is handed over as its file, and the sessions read it from there). A provider CLI on PATH is still needed by `loki demo` and `loki quickstart` (their provider check runs before the run starts), and by the `--workspace` / `--deploy` front end. `--engine legacy` is refused in one line: the bash loop was removed.
- opencode CLI path: `opencode` replaces the `claude` CLI for `loki start --provider opencode` and reaches any model, including OpenRouter (see [opencode with OpenRouter](#opencode-with-openrouter)). Loki never silently substitutes a different provider than the one requested.
- Removed: cline and aider. Selecting one exits 2 with one line naming the ones Loki supports.

### The Agent SDK is fetched on first use

Loki's default install carries neither the Claude Agent SDK nor its 391 MB platform binary; a packed global install is under 200 MB. The first time the API-key path needs the SDK, Loki runs `npm ci` over a pinned lock (`loki-ts/data/agent-sdk/package-lock.json`, every package by version and sha512, so npm refuses a tarball that does not match) into `~/.loki/agent-sdk/<version>/`, prints what it fetched and the binary's size, and uses that copy from then on. `loki doctor --fetch-agent` does the same on demand. With no network the path refuses with one line that says to run it again when connected; the Claude Code CLI path never needs the download. A source checkout, or an image that installed the SDK itself, uses that copy and fetches nothing.

What the bundled SDK path does today, written before it stopped being bundled and unchanged by it (read from `loki-ts/src/runner/providers.ts` and `loki-ts/src/runner/sdk_invoker.ts`):

- Runs every engine10 session of `loki "<goal>"` and `loki start` through the SDK's `query()` instead of the `claude` binary, unless `LOKI_E10_INVOKER=cli`.
- Streams partial messages and hook events into the run's events, and resumes a session by its id.
- Applies the permission policy, the disallowed tool list, the host command guard, the config fence and the OS sandbox settings the run asks for.
- Sends the project's instruction files at the front of the prompt, a session title (so the SDK makes no title call), effort, a dollar budget, a fallback model and the model route environment.
- Passes the OpenTelemetry and cache-lifetime settings through to the child session and keeps the Hub owner token out of it.
- Answers the one-turn judge calls with no tools, no saved session, one turn, the thinking and effort the call names, and a dollar cap, and records their usage in the run's child ledger.
- Takes credentials from `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN` or an `ANTHROPIC_BASE_URL` gateway.

### Install methods

| Install method | What it provides | What you still need |
| --- | --- | --- |
| `npm install -g loki-mode` | Loki, a bundled Bun binary and the Claude Agent SDK as npm optional dependencies | Node 20+, git, curl, and one execution path above (python3 and jq are optional) |
| `npm install -g loki-mode --omit=optional` (slim) | Loki only; no bundled Bun, no Agent SDK | Everything above, plus Bun from https://bun.sh for the Bun route. Without Bun, `bin/loki` falls back to the bash CLI, but `loki start` does not run. The API-key path is unavailable |
| Homebrew (`brew install loki-mode`) | Loki | Same as npm, and install Bun yourself if you want the Bun route |
| git clone | Loki sources | Same as npm; see the Git Clone section above for the clone steps |

Supported platforms are the `os` entries in `package.json` (darwin, linux).

### Requirements by path

The tables below are generated from the shared requirements source. Do not edit between the markers.

<!-- BEGIN GENERATED REQUIREMENTS -->

### All paths

Needed by every Loki command.

| Requirement | Level | Check | Fix |
| --- | --- | --- | --- |
| Node.js 20 or newer | required | `node` on PATH, version 20.0 or newer | install Node 20+ from https://nodejs.org |
| Python 3.8 or newer (deep scans, Python repos, group runs; loki "<goal>" runs without it) | optional | `python3` on PATH, version 3.8 or newer | install python3 with your package manager (brew install python3) |
| jq (loki status and the bash fallback CLI; loki "<goal>" runs without it) | optional | `jq` on PATH | install jq with your package manager (brew install jq) |
| git | required | `git` on PATH | install git with your package manager (brew install git) |
| curl | required | `curl` on PATH | install curl with your package manager (brew install curl) |
| bash 4.0 or newer | optional | `bash` on PATH, version 4.0 or newer | install a newer bash (brew install bash); macOS ships 3.2 |
| Bun 1.3 or newer (bundled by npm install) | optional | `bun` on PATH, version 1.3 or newer | reinstall without --no-optional (npm bundles @oven/bun-*) or install from https://bun.sh; without it loki falls back to the slower bash CLI |

### Claude Code CLI path (default, loki start)

Loki drives the claude binary you installed and logged in.

| Requirement | Level | Check | Fix |
| --- | --- | --- | --- |
| claude CLI on PATH (then log in: claude auth login) | required | `claude` on PATH | npm install -g @anthropic-ai/claude-code |

### Anthropic API-key path (Agent SDK, no claude CLI)

loki "<goal>" runs on the Agent SDK over HTTPS with only a key; no claude CLI and no extra setting. The SDK is fetched once on first use.

| Requirement | Level | Check | Fix |
| --- | --- | --- | --- |
| Anthropic credentials (API key, OAuth token, auth token or gateway URL) | required | one of `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` is set | export ANTHROPIC_API_KEY=<your key> |
| Claude Agent SDK and its platform binary (fetched once on first use, about 400 MB; needs npm and a network that first time) | required | executable `@anthropic-ai/claude-agent-sdk-<platform>/claude` in an installed node_modules or in `~/.loki/agent-sdk/<version>/node_modules`, or npm on PATH to fetch it | install npm, then run: loki doctor --fetch-agent |
| Bun runtime (the SDK loop runs only on the Bun route) | required | `bun` on PATH, version 1.3 or newer | reinstall without --no-optional (npm bundles @oven/bun-*) or install from https://bun.sh |

### Other provider CLIs

opencode: replaces the claude CLI and reaches any model, including OpenRouter.

| Requirement | Level | Check | Fix |
| --- | --- | --- | --- |
| opencode CLI | optional | `opencode` on PATH | npm install -g opencode-ai |

### When an optional dependency is missing

| Missing | Effect |
| --- | --- |
| @anthropic-ai/claude-agent-sdk and its platform binary (fetched on first use, not installed with Loki) | The api-key-sdk path is unavailable until it is fetched: with no network it refuses in one line that says to run loki doctor --fetch-agent. The claude-cli path and all other providers are unaffected. |
| @oven/bun-* (Bun) | bin/loki falls back to the bash CLI (slower). The api-key-sdk path is unavailable because the SDK loop runs only on Bun. |

<!-- END GENERATED REQUIREMENTS -->

### opencode with OpenRouter

Supported providers are Claude Code (`--provider claude`, the default; API-key users run it through the Anthropic Agent SDK with no CLI) and opencode (`--provider opencode`). opencode reaches OpenRouter directly:

```bash
npm install -g opencode-ai
export OPENROUTER_API_KEY=sk-or-...        # or: opencode auth login, then choose OpenRouter
opencode models openrouter | head           # lists openrouter/<vendor>/<model> ids
loki start --provider opencode --model openrouter/deepseek/deepseek-v3.2 ./prd.md
```

Docker must be running: each opencode session runs in a container that sees the repository and reaches only its model's endpoint and the public package registries. Without it the run is refused with one line.

Without the key, `opencode models openrouter` reports `Provider not found: openrouter`. `LOKI_OPENCODE_MODEL=openrouter/<vendor>/<model>` sets the model without the flag. Loki passes `OPENROUTER_API_KEY` through unchanged and runs `opencode run --auto -m <model> <prompt>`.

The Claude path can reach OpenRouter too, through a model route: `loki start --model openrouter/<id> ./prd.md` with `--provider claude` (or `LOKI_MODEL_ROUTE=openrouter/<id>`) points the claude CLI at OpenRouter with `OPENROUTER_API_KEY`.

### Install smoke test

`scripts/smoke-install.sh` packs the repository, installs the tarball into a temporary prefix, and runs `loki --version`, `loki doctor --json` and `loki route "add a health endpoint" --json`. It then repeats with Bun and the optional Agent SDK hidden. It is run by hand, is not part of CI, and writes a reproducible log. A run on one machine is evidence for that machine and OS only; it is not an OS matrix.

### Known behaviors

- Bun-less fallback: when Bun is absent, `loki doctor --json` runs a minimal bash evaluator (`loki_requirements_json` in `autonomy/provider-offer.sh`) over the same table. It checks presence only and does not compare versions, so the Node minimum is enforced only by the Bun doctor.
- `first_task_ready` does not verify that `claude auth login` was done or that an API key is valid.
- Observed once, with npm 11.17.0 on macOS arm64 and a local tarball: `npm install -g --omit=optional` still installed `@oven/bun-*` and the Claude Agent SDK packages. The smoke test removes them after install so the second case models a machine without them. This was not checked on other npm versions or from the registry.
