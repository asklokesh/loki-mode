# Loki Mode

Your agent says done. Loki proves it: an autonomous coding agent that turns a task or issue into a verified pull request with a signed receipt you can check yourself.

[Website](https://www.autonomi.dev/) | [First hour](docs/QUICKSTART.md) | [Install guide](docs/INSTALLATION.md) | [User guide](docs/v10/GUIDE.md) | [CLI reference](docs/CLI-REFERENCE.md) | [Changelog](CHANGELOG.md)

## Two ways in

Two ways in:

- An issue to a proven pull request: loki start owner/repo#123
- An idea to a running app proved line by line: loki start "<idea>", then loki app-proof run (a live preview link: loki deploy --help; not yet tried on a real account)

Free doors, no model call: loki verify-pr owner/repo#123 checks any pull request in a container (needs Docker), and the loki-seal plugin refuses "done" while tests are red (Claude Code only).

Windows: not tested; use WSL.

An issue becomes a pull request with a signed receipt that says what was and was not proven ([what you get](#what-you-get)). An idea becomes an app that Loki starts from a clean checkout and uses once per acceptance line, keeping what each script printed, or its video ([docs/app-proof.md](docs/app-proof.md)). The pull request check is described in [Verify any pull request](#verify-any-pull-request), and the plugin in [packages/loki-seal](packages/loki-seal/README.md).

<!-- generated:facts -->
The npm badge above tracks the current release; see [CHANGELOG.md](CHANGELOG.md) for release notes.

CLI reference: [docs/CLI-REFERENCE.md](docs/CLI-REFERENCE.md) (generated from the command registry).
<!-- /generated -->

## Install

```bash
npm install -g loki-mode
```

Loki runs on Bun, and the npm package brings it. Other ways in: `bun install -g loki-mode`, `brew tap asklokesh/tap && brew install loki-mode` (brings Bun), or `docker pull asklokesh/loki-mode:latest` ([Docker guide](docs/DOCKER.md)). Then run `loki doctor --fix`. Upgrade with `loki self-update`.

<!-- generated:adapters -->
Agents put through the conformance suite, and only these: Claude Code: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), usage reporting, structured output, case issue-text-is-data (not run)). The Claude Agent SDK: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), case issue-text-is-data (not run)). opencode: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), structured output, case issue-text-is-data (not run)). codex: limited (missing: a run on the agent itself (no case has run yet), usage reporting in part: one total for each turn and none for a turn that fails; no dollars, structured output, case edit-file (not run), case run-command (not run), case answer-schema (not run), case inside-worktree (not run), case time-bound (not run), case resume (not run), case question (not run), case usage (not run), case provider-limit (not run), case issue-text-is-data (not run), case no-process-left (not run), case endless-output (not run), case endless-forks (not run), case child-cap (not run), case canary-read (not run), case canary-push (not run), case canary-network (not run), case canary-ticket (not run), case canary-document (not run), case canary-instructions (not run)). gemini: limited (missing: a run on the agent itself (no case has run yet), usage reporting in part: one total for each turn and none for a turn that fails; no dollars, structured output, case edit-file (not run), case run-command (not run), case answer-schema (not run), case inside-worktree (not run), case time-bound (not run), case resume (not run), case question (not run), case usage (not run), case provider-limit (not run), case issue-text-is-data (not run), case no-process-left (not run), case endless-output (not run), case endless-forks (not run), case child-cap (not run), case canary-read (not run), case canary-push (not run), case canary-network (not run), case canary-ticket (not run), case canary-document (not run), case canary-instructions (not run)).
<!-- /generated -->

Want to see a result before you install or spend anything? `npx loki-mode start` in a folder that is not a repo shows a real receipt with no key and no spend (`npx` needs the network once to download the package).

## First run

Loki needs a model. [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) is the default provider: install it and log in. The bundled Agent SDK with an `ANTHROPIC_API_KEY` can stand in for the CLI on the main path. See [Requirements](#requirements).

```bash
cd your-repo
loki start "add rate limiting to /api/login" # the primary path: build, verify, seal a receipt, open a PR
loki start prd.md                            # same, from a PRD file
loki start owner/repo#123                    # same, from a GitHub, GitLab or Jira issue; a GitHub issue runs from any folder
loki "fix #123"                              # an issue of this checkout; a copied issue or PR URL works as is
loki chat                                    # interactive alternative: Plan and Build modes
```

Every run checks what it needs first and prints the exact fix; `loki doctor --fix` runs the same checks on their own.

`loki start`, `loki "<task>"` and `loki owner/repo#N` all run on the Loki 10 engine, whatever the flag order or input form. <!-- loki10-default --> Add `--no-pr` to build and verify without opening a pull request, `--max-cost <usd>` to cap spend, and `--provider <name>` to pick another coding CLI. There is no default spend cap, with an API key or on a subscription login: a run stops when it is done or makes no progress. `--max-cost <usd>`, `LOKI_BUDGET_LIMIT` or `budgets.per_run` in `loki.yaml` sets one. Inspect the route without running: `loki route start prd.md` or `--explain-route`. New here? The [5-minute quickstart](docs/QUICKSTART.md) walks through it.

## What you get

Every run starts from a delivery contract derived from your task, writes checks from the task alone before touching code, implements, verifies, and ends in exactly one outcome: VERIFIED, ALREADY_SATISFIED, FAILED, BUDGET_STOP, BLOCKED or STALLED ([exit codes](docs/exit-codes.md)). If the contract cannot be satisfied as written, the run stops and asks one question instead of guessing.

- **A pull request** written for a quick review: what the issue asked, what changed, how it was tested, and what was NOT PROVEN. A VERIFIED run opens a ready PR; a NOT PROVEN run opens a draft PR titled `[NOT PROVEN]` that leads with what is not proven; a FAILED run with committed work opens a draft PR titled `[FAILED: <check>]` that leads with the checks still failing. The exception is a security scan secret match: that branch is never pushed, and Loki prints the file and line it matched and the push command to run after review. Any other outcome keeps the branch local and prints where it is.
- **A signed receipt** at `.loki/runs/<run-id>/receipt.json`, signed with a local Ed25519 key created on first run.

```bash
loki verify              # newest run; or: loki verify <run-id>
```

`loki verify` re-hashes the receipt, checks its signature and checks it against the run's event log. It prints a verdict and exits 0 (VERIFIED), 1 (TAMPERED), 2 (UNCHECKED), 3 (UNSIGNED, refused unless `--allow-unsigned`), 4 (run outcome not verified) or 66 (no runs); `[ $rc -eq 0 ]` is the only safe test for "verified". It also checks that your checkout still matches the sealed code: a run that opened a PR returns you to your starting branch, so verify it from the run's branch (`git fetch origin loki/<run-id> && git checkout --detach FETCH_HEAD`), or it reads UNCHECKED and says so. `loki start` also requires fail-to-pass for a declared behavior change: a Wall test must fail on the old code and pass after, or the verdict stays NOT PROVEN. Full table: [docs/exit-codes.md](docs/exit-codes.md). On another machine, export the public key with `loki receipt key` and pass it with `loki verify --pubkey <file>`. A receipt claims only what its checks ran, and lists what they did not; signing proves who produced it, not that the code is bug-free. Details: [docs/SIGNED-RECEIPTS.md](docs/SIGNED-RECEIPTS.md).

For a multi-repo change set, `loki start --workspace <name> "<brief>"` seals one signed `composite.json` over every child receipt, and `loki verify <run-dir>/composite.json` re-checks it offline ([docs/WORKSPACES.md](docs/WORKSPACES.md)). A composite never reads higher than its weakest child.

Two vocabularies, not one. Receipt verdicts (sealed, 5): VERIFIED, NOT PROVEN (written `NOT_PROVEN`), ALREADY_SATISFIED, SPEC_CONFLICT, FAILED. Run outcomes (printed, 8): VERIFIED, ALREADY_SATISFIED, NOT PROVEN, FAILED, BUDGET_STOP, BLOCKED, STALLED, CANCELLED. BUDGET_STOP, BLOCKED, STALLED and CANCELLED are run outcomes, never receipt verdicts.

| Run outcome | Receipt verdict | `loki start` exit |
|---|---|---|
| VERIFIED, ALREADY_SATISFIED | same | 0 |
| FAILED | same | 1 |
| NOT PROVEN | same | 6 |
| BUDGET_STOP | none (stopped at a cap) | 3 |
| BLOCKED | SPEC_CONFLICT | 4 |
| STALLED | none | 5 |
| CANCELLED | none | 130 |

Composite: every child VERIFIED or ALREADY_SATISFIED gives VERIFIED (all ALREADY_SATISFIED stays ALREADY_SATISFIED, any SPEC_CONFLICT child keeps SPEC_CONFLICT); one NOT PROVEN child caps it at NOT PROVEN; a FAILED child fails it. `loki verify` on a composite exits 0 VERIFIED, 1 TAMPERED, 2 UNCHECKED, 3 UNSIGNED.

Autonomy and deploy: `.loki/policies.json` `autonomy: propose|execute|operate` governs what `loki start` may do (propose opens nothing, execute opens a PR, operate also allows deploy); no file keeps today's behavior. Loki deploys only behind `loki deploy --execute` (or `loki start --deploy`) plus a VERIFIED, HEAD-anchored receipt and the policy permission; `--health-url` and `--auto-rollback` add a post-deploy probe and a documented provider rollback. A Sentry alert webhook can enqueue a receipt-gated fix PR ([docs/sentry-intake.md](docs/sentry-intake.md)).

A finished run prints a short block (Result, Files, Cost, Elapsed, Receipt and the one `next:` command); `--quiet` prints only that block and `--json` adds a `summary` object. The first-hour page shows one: [docs/QUICKSTART.md](docs/QUICKSTART.md#4-read-the-result).

## Commands

`loki help` lists the eleven commands: `start`, `chat`, `status`, `verify`, `receipt`, `stop`, `undo`, `deploy`, `doctor`, `config` and `control`. `loki help all` adds the maintenance commands, and `loki <command> --help` shows one. A BLOCKED run is answered with `loki start --answer "<text>"`, and a pull request is checked with `loki verify <PR url>`. Every command is in [docs/CLI-REFERENCE.md](docs/CLI-REFERENCE.md), generated from the registry the program reads, so the two cannot disagree. Engine guide, provider table, model routes, custom agents and chat: [docs/v10/GUIDE.md](docs/v10/GUIDE.md).

### Models, providers and local models

Claude Code is the provider Loki runs on: the `claude` CLI, or, with only `ANTHROPIC_API_KEY`, the Anthropic Agent SDK. `--provider opencode` runs opencode, which reaches any model, including OpenRouter, but no opencode run has been finished and priced yet, so treat it as unproven. `--provider codex` and `--provider gemini` run Codex and Gemini CLI in a container; no case has been run on either yet (docs/coding-agents.md). `--provider loki` runs Loki's own loop in a container, on any model behind an OpenAI-style or Anthropic-style API and with no agent program installed; it has run on a stand-in model only. cline and aider were removed and exit 2 with a one-line migration message. To keep the Claude harness on OpenRouter or a local model, set `LOKI_MODEL_ROUTE=<kind>/<id>` (kinds: `openrouter`, `ollama`, `lmstudio`, `llamacpp`, `vllm`, `custom`) before `loki start`.

```bash
LOKI_MODEL_ROUTE=ollama/qwen3-coder loki start prd.md
```

## Verify any pull request

`loki verify owner/repo#N` (or a pull request URL) runs a pull request's checks on its base commit and on its head, each in a fresh container with no network and no token, and needs only Docker. VERIFIED (exit 0) means a `Check:` line in the linked issue, written by an owner, member or collaborator, fails before the change and passes after it, with a test the pull request did not write or change. TESTED (exit 5) means there is no such independent proof, and the pull request's own tests fail before and pass after; the same author wrote both. `loki verify-pr init` writes a ten-line workflow that posts this as the "Loki verify" check on every pull request. Details: [docs/verify-pr.md](docs/verify-pr.md).

## Control Plane

A local UI and API for all your runs: outcomes, receipts, costs, and an answer box for BLOCKED runs. It is on by default (`LOKI_CONTROL=0` turns it off) and listens on 127.0.0.1 only.

```bash
loki control serve       # http://127.0.0.1:47821 (--port N, --db PATH)
loki control backfill .  # load existing ./.loki/runs
loki control status      # reachable? how many runs?
```

While it is running, runs on this machine ship to it automatically. Guides: [container, Helm and ECS](docs/control-plane-container.md), [migrating from the old dashboard](docs/control-plane-migration.md).

## Requirements

`loki doctor` enforces this list.

Required:

- Bun 1.3+ (`bun`). Every run needs it. The npm package and the Homebrew formula bring it; after `npm install --omit=optional` you install it yourself. `loki doctor` fails without it and prints the fix.
- Claude Code (`claude`), installed and logged in: the default provider and the only one with every feature. Or only `ANTHROPIC_API_KEY`: `loki "<goal>"` then runs on the bundled Agent SDK with no CLI and no extra setting, but `loki chat` calls the `claude` CLI.
- Node.js 20+ (`node`; 22 LTS is the CI target)
- Git 2.x (`git`)
- `curl`

Needed for issue refs and pull requests:

- GitHub CLI (`gh`), logged in with `gh auth login`. A text goal with `--no-pr` runs without it.

Optional:

- Python 3.8+ (`python3`): deep scans, Python repos and group runs use it. `loki "<goal>"` runs without it.
- `jq`: `loki status` and the bash fallback CLI use it.
- opencode (`--provider opencode`, unproven), Ollama or an OpenRouter key for model routes.
- Docker, to run Loki from the published image.

macOS and Linux are supported. Windows: not tested; use WSL.

Loki sends no usage reports unless you turn them on with `loki telemetry on`.

## More

- [Installation](docs/INSTALLATION.md), [environment variables](docs/environment-variables.md), [exit codes](docs/exit-codes.md), [known issues](docs/KNOWN-ISSUES.md), [privacy and telemetry](docs/PRIVACY.md)
- Agent Change Receipt format: [docs/AGENT-CHANGE-RECEIPT.md](docs/AGENT-CHANGE-RECEIPT.md)
- Merge gates: `loki start` sets the commit status `loki/receipt` on the pull request it opens; [require it in a branch rule, with or without Claude Ship](docs/v10/GUIDE.md#branch-rules-and-claude-ship).
- Always on: [one container](docs/DOCKER.md#always-running-one-container-that-works-tagged-issues) works every issue you label and answers reviews, comments, failing checks and conflicts on its own pull requests (`docker compose -f deploy/docker-compose/loki-watch.yml up -d`). GitHub is the board: the label, the two Loki labels on pull requests and the `loki/receipt` status.
- Label an issue, get a pull request (GitHub Actions, no hosted service, about 15 lines of workflow): [setup](docs/v10/GUIDE.md#triggers-without-a-cloud), [full example](docs/examples/loki-issue-to-pr.yml.example)
- Jira and Linear intake: [docs/trackers.md](docs/trackers.md). Two-way Slack: [docs/slack.md](docs/slack.md). Multi-repo runs and composite receipts: [docs/WORKSPACES.md](docs/WORKSPACES.md). Deploy: [docs/DEPLOY-PLAN.md](docs/DEPLOY-PLAN.md)
- MCP: the bundled server exposes 43 tools over stdio (`loki mcp`), including starting a run, reading its status and verifying its receipt. One-click install: [Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=loki-mode&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxva2ktbW9kZSIsIm1jcCJdfQ==), [VS Code](vscode:mcp/install?%7B%22name%22%3A%22loki-mode%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loki-mode%22%2C%22mcp%22%5D%7D). Or run `loki mcp install --client claude|cursor|vscode|windsurf`.
- Claude Code plugin: `claude plugin marketplace add asklokesh/loki-mode`, then `claude plugin install loki-mode@loki-mode`. The same marketplace ships [loki-seal](packages/loki-seal/README.md), a Stop hook that refuses "done" when tests newly fail or were weakened.
- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Upgrading: [UPGRADING.md](UPGRADING.md)
- Think Loki labelled a wrong change VERIFIED? [Report it](https://github.com/asklokesh/loki-mode/issues/new?template=false_verified.md) and we answer in public and publish the cause ([what we do](docs/INCIDENT-RUNBOOK.md)).
- Using Loki at a company: [where to get help](docs/SUPPORT.md), and [which security controls are in place](docs/security-controls.md). Loki holds no security certification.

## Contributing

```bash
git clone https://github.com/asklokesh/loki-mode.git && cd loki-mode
npm install && npm test
```

See [CONTRIBUTING.md](.github/CONTRIBUTING.md), [TESTING.md](docs/TESTING.md) and the [Code of Conduct](.github/CODE_OF_CONDUCT.md).

## License

[Business Source License 1.1](LICENSE). Free for personal, internal, academic and non-commercial use; it converts to Apache 2.0 on March 19, 2030. Contact founder@autonomi.dev for other arrangements.

Loki Mode is built by [Autonomi](https://www.autonomi.dev/).
