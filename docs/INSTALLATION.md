# Loki Mode Installation Guide

Loki Mode, by [Autonomi](https://www.autonomi.dev/), turns a spec or an issue into a verified pull request with a receipt you can check. This page covers installing it, a first run, and the options around it.

**Version:** v13.143.0

For a first look without an account, [review an archive offline](#review-an-archive-offline). Before upgrading a delivery target, [check its rollback baseline](DEPLOYMENT.md#recover-after-an-upgrade-or-target-change).

**Engine note:** `loki start` is the primary command. `loki start`, `loki "<task>"` and `loki owner/repo#N` all run the Loki 10 engine, whatever the flag order or input form (PRD file, issue ref, task or one-word brief). The previous loop was removed: `--engine legacy` and `LOKI_ENGINE=legacy` are refused with one line. See the [user guide](v10/GUIDE.md) and the [first-hour page](QUICKSTART.md).

---

## Upgrading to 12.0.0

What changes for a person, and the one thing to do for each.

Starting work:

- Starting an issue again, or a goal in the same words, goes on with the stopped run or the open pull request by itself. To begin from nothing, add `--fresh`; it closes the pull request it replaces, once the new one is open.
- Starting an issue with nothing left to do ends with exit code 0. It was 2. Change a script that tests for 2.
- An issue whose work is already on the branch ends without a build. To build it anyway, use `--fresh`.
- Large issues no longer start many agents by themselves. Set `LOKI_E10_ULTRACODE=1` when you want that.
- A start stops when Loki cannot reserve the issue on GitHub. Add `--no-pr` to skip opening a pull request. Network access and provider charges are still possible.
- Going on with a stopped run is `loki start` again, and its exit code is the run's.

What Loki publishes:

- A commit hook that refuses Loki's commit is obeyed. If Loki cannot satisfy it, the work stays in your folder and the end says so. `LOKI_E10_COMMIT_HOOK_BYPASS=1` commits past the hook.
- The pull request opens when the work is done, not as an empty draft at the start. Its branch is `loki/<run id>`.
- `loki/receipt` is the one status Loki sets. If your branch rules require `loki/deep-verify`, require `loki/receipt` instead.
- Loki no longer adds `.loki-knowledge` files or lines in `AGENTS.md` and `CLAUDE.md` to your pull requests.
- Tests that Loki runs do not see your shell's `DATABASE_URL` or `REDIS_URL`. Loki starts a throwaway PostgreSQL or Redis when a test asks for one and the program is installed.
- A code change whose proof showed nothing is never VERIFIED. The two settings that turned this off are gone.

The Hub and the command line:

- Needs you lists only work that waits for a person. A failed run with no pull request is under History.

- The dashboard asks for a token. Loki keeps its own in `~/.loki/control/token`, and `loki control open` opens a private page that signs your browser in. An old bookmark of the dashboard address asks you to sign in: open it with `loki control open` instead.
- A script that calls the Hub with curl now gets 401 without the token. Send `Authorization: Bearer $(cat ~/.loki/control/token)`. `loki`, `loki mcp` and the SDKs do this for you.
- The old `/api/*` paths and `/metrics` are gone. Use the `/v1` routes in [control-plane-migration.md](control-plane-migration.md); Prometheus text is `GET /v1/metrics` or `loki metrics prometheus`.
- Usage and run reports are on by default. Set `DO_NOT_TRACK=1` before first use or run `loki telemetry off` first. See [privacy](PRIVACY.md) for upgrade details.
- Actions you take in the Hub are recorded under a name. Under a token you set in `LOKI_CONTROL_TOKEN` the name is `owner`; set `LOKI_ACTOR` to your own name to have it recorded instead ([authentication.md](authentication.md)).
- Some older commands were folded into others or removed, and settings that nothing read are gone. A removed command exits 2 and names its replacement, `loki help renamed` lists them, and [environment-variables.md](environment-variables.md) lists the settings that exist. Change any script that still uses one, then run `loki doctor --fix`.

---

## Review an archive offline

You can check a trusted npm archive without installing it or signing in. On macOS or Linux, use a trusted `PATH` with Bash, Bun, Git, Node.js 20+, Python 3, `tar` and `shasum`. Block external network access and allow loopback for the store example. Use a private temporary location that permits running scripts.

Follow the [archive commands](DEPLOYMENT.md#check-an-extracted-archive) to compare the digest, verify the bundled sample and run the store example under a fresh home. Skip the global installation commands below for this review.

The sample must return `VERIFIED` and exit 0. Keep `events.jsonl` beside the receipt. This checks a practice run with its bundled public key. For your own run, name the receipt and use a key you trust independently. Bare `loki verify` can check the current project instead. An intact signature can accompany a failed outcome. See [exit codes](exit-codes.md#loki-verify).

The [store example](DEPLOYMENT.md#try-the-whole-flow-locally) uses disposable projects. Look for `"ok":true` and a final `complete` event with 45 health checks. Keep the output if you need it. Review [LICENSE](../LICENSE) and [COMMERCIAL-TERMS.md](../COMMERCIAL-TERMS.md) in the extracted package.

## Install

The following commands install the CLI globally and can contact a package registry.

```bash
npm install -g loki-mode                          # Node.js 20+ (Node 22 LTS is the CI target)
bun install -g loki-mode                          # Bun 1.3+
brew tap asklokesh/tap && brew install loki-mode  # Homebrew
```

The CLI looks for a working Bun on `PATH` first. npm normally installs a platform-specific Bun as an optional dependency on macOS and Linux (x64 and arm64). The archive itself contains no Bun executable. Homebrew depends on Bun.

The npm postinstall step can repair existing Loki skill links and install shell completions. CI or `LOKI_NO_COMPLETIONS=1` skips completions only. A successful install does not confirm either step worked. To set up the Loki skill for detected provider CLIs, review the proposed fixes with `loki doctor`, then run

```bash
loki doctor --fix
```

### Slim install (bring your own Bun)

```bash
npm install -g loki-mode --omit=optional
```

This skips the optional Bun packages. Supply a working Bun on `PATH`. A version check alone can succeed without Bun. Verify a signed receipt to check the runtime.

### Python SDK

`pip install loki-mode-sdk` installs only the Python REST client. The `loki` CLI is not on PyPI.

### Docker and other methods

See [alternative-installations.md](alternative-installations.md) for Docker and a git clone install.

---

## Verify the install

```bash
loki --version    # prints the installed version
loki doctor       # checks providers, Bun, skill links and prerequisites
```

## Prerequisites

Required (`loki doctor` fails without them):

| Tool | Minimum |
|------|---------|
| Node.js | 20+ (22 LTS is the CI target) |
| git | any recent version |
| curl | any |

For issue refs and pull requests you also need the GitHub CLI (`gh`), logged in with `gh auth login`.

A live `loki start` needs a model. It can fetch from Git, install project dependencies, run repository code, contact a provider and push a branch or open a pull request. `--no-pr` skips the pull request. Use a network boundary for offline work. Review [cost controls](cost-controls.md) before starting.

Claude Code (`claude`) is the default provider. `loki chat` calls its CLI directly. With only `ANTHROPIC_API_KEY` set, a build can use the Claude Agent SDK. Loki includes the SDK code. Without a compatible installed executable, first use can fetch a pinned platform binary through npm (about 400 MB), even after a slim install.

The other providers are `loki` (Loki's own loop: any model behind an API, your own server included, with no agent program; in a container, not yet proven on a real model: [coding-agents.md](coding-agents.md)), `codex` and `gemini` (optional, in a container, no case run on either yet: [coding-agents.md](coding-agents.md)) and `opencode` (optional and unproven: no opencode run has been finished and priced yet; any model, including OpenRouter via `OPENROUTER_API_KEY`). cline and aider were removed and exit 2 with a migration line.

Use Bun 1.3+ and Bash (4+ recommended). Python 3.8+ supports deep scans, Python projects, group runs and the delivery tour. A single brief can run without Python. Some status and fallback commands use `jq`.

One command checks and configures all of this:

```bash
loki doctor           # report only; fails on a missing Bun, git, curl or provider
loki doctor --fix     # apply safe fixes; prints exact commands for the rest
loki config list      # show settings; also: loki config get|set|path
loki doctor --json    # machine-readable
```

`loki doctor --fix` creates state directories and a default config. It never installs system packages or runs sudo; it prints those commands instead.

### Tests Loki can run

Loki detects pytest, unittest, vitest, jest, bun, node, npm, go, cargo, maven, gradle, javac and dotnet tests from the repo's own files, with no environment variable and no config. JVM and .NET repos need `mvn`, `gradle` or `dotnet` on PATH, or a committed `mvnw` or `gradlew` wrapper. A committed `verify.test_command` in `loki.yaml` overrides the detected command. In a repository of several packages, verify tests the packages the change is in and the ones that depend on them, and the receipt lists the packages it left out; `verify.scope: all` in `loki.yaml` tests every package every time. `loki doctor --repo` shows the command Loki will run.

When no test can run on this machine (the build tool is missing and there is no wrapper, or the stack has no runner Loki supports, such as Ruby), `loki start` prints `loki: cannot run this repo's tests on this machine: <reason>` before any model session. The run continues, but it cannot end VERIFIED. Not covered yet: Kotlin tests are not detected, and a Python interpreter without pytest is not flagged up front.

---

## IDE and MCP client install

Loki Mode ships an MCP server (`npx -y loki-mode mcp`, stdio). Register it in your editor with one click or one command.

- Cursor: [install link](cursor://anysphere.cursor-deeplink/mcp/install?name=loki-mode&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxva2ktbW9kZSIsIm1jcCJdfQ==)
- VS Code: [install link](vscode:mcp/install?%7B%22name%22%3A%22loki-mode%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loki-mode%22%2C%22mcp%22%5D%7D)
- Command line, any supported client: `loki mcp install --client claude`, `--client cursor`, `--client vscode` or `--client windsurf`. Add `--project` or `--global` to pick the config scope, or `--print` to show the config and write nothing.

For VS Code, `loki mcp install --client vscode --project` writes `.vscode/mcp.json` in the current folder (VS Code supports the workspace scope only). The file it writes:

```json
{
  "servers": {
    "loki-mode": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "loki-mode",
        "mcp"
      ]
    }
  }
}
```

Existing servers in that file are kept, and the old file is saved as `.vscode/mcp.json.bak`. The server lists `loki_v10_run`, `loki_v10_status` and `loki_v10_verify` among its tools.

---

## First run

```bash
loki doctor --fix                  # check and prepare
loki start "add a /health route"   # the primary path: build, verify, seal a receipt
loki start prd.md                  # same, from a PRD file
loki start owner/repo#42           # same, from a GitHub, GitLab or Jira issue
loki chat                          # interactive alternative (Plan/Build modes)
```

The shorter forms `loki "<task>"` and `loki owner/repo#42` run the same engine. There is no default spend cap, with an API key or on a subscription login: a run stops when it is done or makes no progress. Set one with `--max-cost <usd>`, `budgets.per_run` in `loki.yaml`. The first-hour page is [QUICKSTART.md](QUICKSTART.md).

Every finished run leaves a receipt. Check a branch the same way CI does:

```bash
loki verify          # deterministic verification of HEAD against the base branch
```

Exit codes are listed in [exit-codes.md](exit-codes.md). Receipt signing and third-party checking are covered in [SIGNED-RECEIPTS.md](SIGNED-RECEIPTS.md).

---

## Control Plane

Loki Hub is the browser interface for the Control Plane. It needs Bun. Run `loki control open` to start it and sign in, or use `serve` to keep the server in the foreground.

```bash
loki control serve   # 127.0.0.1:47821 by default
loki control open   # reuse a running Control Plane, or start one, and open it
```

**Home** opens first. If you can start work, enter a task in the empty Hub or select **Create** to open the task box. With work recorded, use **Focus** to review the next decision and **Metrics** to open the lists behind the counts. In **Workstream**, choose **Recent**, **In progress**, **Needs you** or **Merged**. **Pipeline** shows the distribution by state.

On a wide screen, **Work**, **Repositories**, **Metrics**, **Live** and **Settings** are in the top bar. **More** offers recent work and compact navigation. On a phone, use **More** for repositories, metrics, deployments, settings and theme. Opening the Hub locally does not grant network access.

See [control-plane-migration.md](control-plane-migration.md) and [control-plane-container.md](control-plane-container.md).

---

## Providers

| Provider | Notes |
|----------|-------|
| `claude` | Default (Tier 1). Full feature set. |
| `opencode` | Sequential only. Supported in engine10 (`--provider opencode`); cost estimated from the tokens it reports. Install with `npm install -g opencode-ai`; model via `LOKI_OPENCODE_MODEL=provider/model` or `--model`; OpenRouter models are `openrouter/<vendor>/<model>` with `OPENROUTER_API_KEY` set. |

When `LOKI_PROVIDER` is unset, a run uses the provider saved with `loki config set provider`, else `claude`. An explicit `LOKI_PROVIDER` or `--provider NAME` always wins.

### Model routes and local models

Run OpenRouter or a local model through the Claude harness with `LOKI_MODEL_ROUTE=<kind>/<id>`, where kind is `openrouter`, `ollama`, `lmstudio`, `llamacpp`, `vllm` or `custom` (custom needs `LOKI_MODEL_BASE_URL`):

```bash
LOKI_MODEL_ROUTE=ollama/qwen3-coder loki start prd.md
```

OpenRouter reads `OPENROUTER_API_KEY`. The route applies to the Claude child process only and every Loki control (cost, kill blocking, receipts) still applies. Details: [user guide](v10/GUIDE.md).

---

## Configuration

Loki runs with zero configuration. To set options in one place, use a config file:

```bash
loki config example > loki.yaml   # annotated starter; edit it (it names example repositories)
loki config validate loki.yaml    # rejects raw secrets and bad keys; needs PyYAML (pip install pyyaml) or yq
loki start ./prd.md               # reads loki.yaml from the repository; --config was removed
```

A CLI flag beats an environment variable, which beats the config file, which beats the defaults. A credential key in `loki.yaml` holds the name of an environment variable, never the value. A project's provider is saved with `loki config set provider <name>`. The settings Loki supports are in [environment-variables.md](environment-variables.md); a name a feature page describes is on that page.

---

## Privacy

Usage and run reports are on by default, including in CI and containers. `loki telemetry off` or `DO_NOT_TRACK=1` disables them. Interactive update checks can contact the npm registry separately. `LOKI_NO_UPDATE_CHECK=1` disables those checks. `LOKI_AIRGAP=true` suppresses both, but cannot prevent network access by providers, package managers or project scripts. See [privacy](PRIVACY.md).

---

## Shell completions

If automatic setup was skipped, install completions by hand.

```bash
loki completions install          # detects bash or zsh
loki completions bash > ~/.loki-completion.bash   # or print the script
```

`install` writes the completion file where your shell loads it. It no longer adds a line to your rc file; a line an older version added keeps working.

---

## Update and uninstall

| Method | Update | Uninstall |
|--------|--------|-----------|
| npm | `npm update -g loki-mode` | `npm uninstall -g loki-mode` |
| Bun | `bun update -g loki-mode` | `bun remove -g loki-mode` |
| Homebrew | `brew upgrade loki-mode` | `brew uninstall loki-mode` |

Run state lives in `.loki/` inside each project and in `~/.loki/`. Uninstalling the CLI does not delete those directories. Receipts stay yours. Remove `.loki/` and `~/.loki/` yourself only when you want the history gone.

`--session-model haiku` starts the build on Haiku. Use `--max-cost` or `budgets.per_run` to limit further work. A provider may still charge for a request in progress. See [cost controls](cost-controls.md).

There is no importer that copies a Claude Code or OpenCode transcript into a Loki run. Inside one Loki run, the plan session resumes into implement unless `LOKI_E10_FIX_RESUME=0`. A rate limit stays a retry; a hard billing failure does not (`loki-ts/src/runner/retry_class.ts`). A stopped run continues with `loki start`. The handoff from another tool is the repo plus the task: `loki start --provider opencode` or the default Claude path, then `loki chat --attach` to watch. The MCP server and the Claude plugin return the same receipt-capable results as the CLI.

---

## Troubleshooting

- `loki: command not found`: the global bin directory of your package manager is not on `PATH` (`npm prefix -g` shows where npm installs).
- `the Loki 10 engine cannot run on this machine: no working bun` (exit 2, nothing runs): install Bun (`curl -fsSL https://bun.sh/install | bash`), or reinstall without `--omit=optional`.
- A provider is missing: `loki doctor` names it and prints the install command.
- Anything else: `loki doctor --json`, then [KNOWN-ISSUES.md](KNOWN-ISSUES.md), then `loki crash` to file a report.
