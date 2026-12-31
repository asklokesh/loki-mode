# Capability lists for the 12.1 and 12.2 deletions

Rule (plan section 6): write what users can do through the code today; delete only when the new path covers the list; deleted code stays
runnable from a tag for one release. These lists are written before the deletions merge. Each line says how it was learned: "read in code"
means the code was read and not run on the date written (2026-12-21), the same words the release notes use for a claim that was never run.
New file because no existing doc holds a capability list; the fates and target releases of the code that is ported or deleted live in
`docs/dev/release-checklist.md`, and `scripts/diet-ledger.py` prints the line counts.

## 12.1 Base: the 391 MB bundled agent binary (from the default install)

What it is. `package.json` lists `@anthropic-ai/claude-agent-sdk` (0.3.336) as an optional dependency. npm installs its platform package, which holds the
`claude` native binary. Measured on this checkout with `du -sh` on the two installed folders: the platform package `claude-agent-sdk-darwin-arm64` is 392 MB on disk, the
SDK's own package folder 5.1 MB.

What a user can do through it today (all read in code, none run for this list):

- Run every model session with an API key and no separately installed Claude Code CLI: the engine's default invoker is the Agent SDK, which runs the
  platform binary (`loki-ts/src/runner/providers.ts`, the `query()` call; `pathToClaudeCodeExecutable` is set from `sdkBinaryPath` when a test names a
  node_modules).
- Run the tool-less judge and prover calls the same way (`loki-ts/src/runner/sdk_invoker.ts`).
- See, in `loki doctor`, whether the binary is present and which version answers (`loki-ts/src/commands/doctor.ts`: `sdkBinaryPath`, `sdkBinaryPresent`).
- Run with no network for the binary after the install: it is already on disk.
- Get the one version `package.json` pins, so the version a session ran is the version recorded.
- Tests point the SDK at a fixture node_modules (`LOKI_SDK_NODE_MODULES`), so the preflight, doctor and the invoker agree on one binary.

What the on-demand fetch must still do before the binary leaves the default install: fetch the same pinned version for the user's platform, check it
against a published checksum, keep it in one cache location the invoker, doctor and preflight all read, say in one line what it is fetching and how large
it is before the first fetch, fail with one plain line when offline (and name the command that fetches it), keep the test seam, and leave a user who has
the Claude Code CLI installed on that CLI with nothing fetched.

## 12.1 Base: the retired label words

Not done. No label word was retired: VERIFIED, NOT_PROVEN, FAILED, ALREADY_SATISFIED, BUDGET_STOP, BLOCKED, STALLED and CANCELLED are still printed by
`loki-ts/src/engine10/output.ts` and read by `LOKI_EXIT` in `benchmarks/h2h/h2h.py`. The words TAMPERED, UNSIGNED, UNCHECKED, TESTED and NOT PROVEN of
`loki verify` and `loki verify-pr` are still in the code too. Nothing was deleted for this item.

## 12.2 Launch: hidden and folded commands with no stored run (except `acp`)

The rows are every command the registry (`loki-ts/src/cli/registry.ts`) marked HIDE or FOLD when the table was generated from its descriptions on
2026-12-21, with later commands added. The registry now marks 50 hidden and 41 folded, 91 in all. "Route" is the engine the registry names.
The last column is what was done. The stored-run check (run the command once and read whether it leaves a receipt or a record in the Hub's work list)
was not run for any row, and nothing was deleted for it. A row that reads removed was removed for another reason, named in its row.

| Command | Registry class | Route | What a user does through it today | Call |
| --- | --- | --- | --- | --- |
| `version` | HIDE | bun | Show version | kept: infrastructure, not a command a person runs |
| `stats` | HIDE | bun | Session statistics (alias of report session) | kept; stored-run check not run, nothing deleted for it |
| `provider` | FOLD | both | Show, list or set the AI provider | kept; stored-run check not run, nothing deleted for it |
| `memory` | HIDE | both | Cross-project learnings | TypeScript only; the bash twin is deleted |
| `lessons` | HIDE | bun | Review lessons learned from merged PRs: list them, approve one so later runs read it, or write its proposed guidance edit | kept; stored-run check not run, nothing deleted for it |
| `knowledge` | HIDE | bun | What Loki has verified about this repository (the repo card); export writes it for a team to commit | kept; stored-run check not run, nothing deleted for it |
| `ask` | HIDE | bun | Cited answer from the project's docs, decision records and workspace repositories (no model call) | kept; stored-run check not run, nothing deleted for it |
| `rollback` | FOLD | both | Restore .loki/ state from a checkpoint | TypeScript only; the bash twin is deleted |
| `backup` | HIDE | bash | Back up dashboard state (audit log, checkpoint) with a sha256 manifest | removed in the slimming release, exit 2 with a migration line |
| `restore` | HIDE | bash | Restore dashboard state from a verified backup archive | removed in the slimming release, exit 2 with a migration line |
| `wiki` | FOLD | both | Cited codebase wiki and Q&A | kept; stored-run check not run, nothing deleted for it |
| `runs` | HIDE | bun | List runs across registered projects; --remote lists this repository's Loki pull requests with each receipt's verdict and trust | kept; stored-run check not run, nothing deleted for it |
| `intent` | FOLD | bun | Show a past run's intent card | kept; stored-run check not run, nothing deleted for it |
| `kpis` | HIDE | bun | KPI snapshot (alias of report kpis) | removed, exit 2 with one line (`Use: loki report scorecard`); not removed for the stored-run check, which was not run |
| `improve` | HIDE | bun | Why runs fail, where each cause is fixed, and a counted improvement loop (causes, why, loop, mark, agreement, export) | kept; stored-run check not run, nothing deleted for it |
| `report` | HIDE | both | Reporting: kpis, session, metrics, cost, export, dogfood, release-notes | kept; stored-run check not run, nothing deleted for it |
| `trust` | FOLD | both | Trust trajectory from run receipts: labels over time, VERIFIED rate, check pass rate, cost | removed, exit 2 with one line (`Use: loki merge policy, which shows the record of each kind of change`); not removed for the stored-run check, which was not run |
| `crash` | HIDE | both | Inspect or submit scrubbed crash reports | TypeScript only; the bash twin is deleted |
| `contract` | HIDE | bun | Print the spec delivery contract | kept; stored-run check not run, nothing deleted for it |
| `slack` | HIDE | bun | Slack inbound handler | kept; stored-run check not run, nothing deleted for it |
| `queue` | FOLD | bun | Overnight issue queue with a morning digest | kept; stored-run check not run, nothing deleted for it |
| `outbox` | HIDE | bun | Inspect and drain the outbound spool (LOKI_OUTBOX=1) | kept; stored-run check not run, nothing deleted for it |
| `issues` | FOLD | bun | Run every open issue in a repo and open PRs | kept; stored-run check not run, nothing deleted for it |
| `claim` | HIDE | bun | List the issue claims on origin (loki/issue-N branches) or take a stopped holder's issue over | kept; stored-run check not run, nothing deleted for it |
| `verify-pr` | HIDE | bun | Run a PR's checks on base and head in a container | kept; stored-run check not run, nothing deleted for it |
| `compare-fixes` | HIDE | bun | Compare two or more fixes on one base commit with the same checks | kept; new, not run against a real repository yet |
| `address` | HIDE | bun | Answer review comments on a Loki pull request | kept; stored-run check not run, nothing deleted for it |
| `runner` | HIDE | bun | Run Loki on a machine that is always on: it takes work from the Hub and goes on after a restart | kept: new in 13.0 |
| `app-proof` | HIDE | bun | Show that an app does what its acceptance lines say, by using the running app; the safety list before a publish | kept: new in 13.0 |
| `answer` | HIDE | bun | Answer a BLOCKED run (it continues under the same run id), or a review question on a NOT_PROVEN run | kept; stored-run check not run, nothing deleted for it |
| `engine10` | HIDE | bun | v10 engine router | kept; stored-run check not run, nothing deleted for it |
| `internal` | HIDE | bun | Internal plumbing for the bash CLI | kept: infrastructure, not a command a person runs |
| `completion` | HIDE | bun | Generate shell completions | kept: infrastructure, not a command a person runs |
| `__complete` | HIDE | bun | Dynamic completion values | kept: infrastructure, not a command a person runs |
| `help` | HIDE | bash | Show help | kept: infrastructure, not a command a person runs |
| `edit` | FOLD | bash | Make one small scoped edit | kept; stored-run check not run, nothing deleted for it |
| `diff` | FOLD | bash | Show what the last run changed | kept; stored-run check not run, nothing deleted for it |
| `models` | FOLD | bash | Show per-provider model routes | kept; stored-run check not run, nothing deleted for it |
| `setup` | FOLD | bash | Guided first-run setup wizard | kept; stored-run check not run, nothing deleted for it |
| `quick` | FOLD | bash | One small task | kept; stored-run check not run, nothing deleted for it |
| `quickstart` | FOLD | bash | Guided first build | kept; stored-run check not run, nothing deleted for it |
| `keys` | FOLD | bun | Receipt-signing keys | kept; stored-run check not run, nothing deleted for it |
| `review` | HIDE | bash | Standalone code review with quality gates | kept; stored-run check not run, nothing deleted for it |
| `dashboard` | FOLD | bash | Operations UI server | kept; stored-run check not run, nothing deleted for it |
| `mcp` | HIDE | bash | Launch the MCP server (stdio) | kept; stored-run check not run, nothing deleted for it |
| `acp` | HIDE | bun | Run Loki as an ACP agent | kept: the one exception (plan 8.2); ported in 13.0 Core (`loki-ts/src/commands/acp.ts`; the Python agent stays runnable from the v12.1.0 tag) |
| `pause` | HIDE | both | Pause after the current session | kept; stored-run check not run, nothing deleted for it |
| `resume` | FOLD | both | Resume a paused or interrupted run | kept; stored-run check not run, nothing deleted for it |
| `cancel` | FOLD | both | Cancel the active Loki 10 run at the next stage boundary | kept; stored-run check not run, nothing deleted for it |
| `why` | FOLD | bash | Explain how the last run ended | removed in the slimming release, exit 2 with a migration line |
| `next` | FOLD | bash | Run the right next step | removed in the slimming release, exit 2 with a migration line |
| `logs` | FOLD | bash | Tail recent log output | kept; stored-run check not run, nothing deleted for it |
| `github` | HIDE | bash | GitHub integration | kept; stored-run check not run, nothing deleted for it |
| `ci` | HIDE | bash | CI helpers | kept; stored-run check not run, nothing deleted for it |
| `modernize` | HIDE | both | Code modernization | kept; stored-run check not run, nothing deleted for it |
| `share` | REMOVED | bash | Share a run | removed, exit 2 with a migration line |
| `export` | FOLD | bash | Export session data | kept; stored-run check not run, nothing deleted for it |
| `notify` | FOLD | bash | Notifications | removed, exit 2 with one line (`Notices of a run need no command; loki doctor --parts names the channels, loki control notify test sends a test notice`); not removed for the stored-run check, which was not run |
| `tour` | HIDE | bash | See a sample result | kept; stored-run check not run, nothing deleted for it |
| `wow` | FOLD | bash | Tiny real task, or the offline sample | kept; stored-run check not run, nothing deleted for it |
| `factory` | REMOVED | bash | loki start with the autonomy policy printed | removed, exit 2 with a migration line |
| `welcome` | FOLD | bash | First-run opener | kept; stored-run check not run, nothing deleted for it |
| `onboard` | HIDE | both | onboard pr opens one pull request that sets up loki.yaml and CODEOWNERS for Loki | kept; stored-run check not run, nothing deleted for it |
| `setup-skill` | FOLD | bash | Install the skill symlinks | kept; stored-run check not run, nothing deleted for it |
| `self-update` | HIDE | bash | Update Loki | kept; stored-run check not run, nothing deleted for it |
| `secrets` | HIDE | bash | Secrets handling | kept; stored-run check not run, nothing deleted for it |
| `api` | REMOVED | bash | Dashboard HTTP API | removed, exit 2 with a migration line |
| `sandbox` | HIDE | bash | Docker sandbox | kept; stored-run check not run, nothing deleted for it |
| `docker` | HIDE | bash | Docker helpers | kept; stored-run check not run, nothing deleted for it |
| `preview` | FOLD | bash | Preview the built app | kept; stored-run check not run, nothing deleted for it |
| `telemetry` | HIDE | bash | Telemetry controls | kept; stored-run check not run, nothing deleted for it |
| `docs` | FOLD | bash | Open docs | removed, exit 2 with one line (`Use: loki wiki generate, or loki start "write the docs for <path>"`); not removed for the stored-run check, which was not run |
| `test` | HIDE | bash | Run project tests | removed in the slimming release, exit 2 with a migration line |
| `own` | FOLD | bash | Hand off ownership | kept; stored-run check not run, nothing deleted for it |
| `compliance` | HIDE | bash | Compliance reports | kept; stored-run check not run, nothing deleted for it |
| `enterprise` | HIDE | bash | Enterprise features | kept; stored-run check not run, nothing deleted for it |
| `projects` | FOLD | bash | Project registry | kept; stored-run check not run, nothing deleted for it |
| `audit` | HIDE | bash | Audit log | kept; stored-run check not run, nothing deleted for it |
| `cost` | HIDE | bash | Cost report | kept; stored-run check not run, nothing deleted for it |
| `metrics` | HIDE | bash | Metrics | kept; stored-run check not run, nothing deleted for it |
| `magic` | HIDE | bash | Magic modules | kept; stored-run check not run, nothing deleted for it |
| `estimate` | FOLD | bash | Cost estimate for a PRD | kept; stored-run check not run, nothing deleted for it |
| `plan` | FOLD | bash | Dry-run PRD analysis | kept; stored-run check not run, nothing deleted for it |
| `grill` | FOLD | bash | Spec interrogation | kept; stored-run check not run, nothing deleted for it |
| `spec` | FOLD | bash | Living-spec drift | kept; stored-run check not run, nothing deleted for it |
| `backlog` | FOLD | bash | Run matching issues in parallel | kept; stored-run check not run, nothing deleted for it |
| `workspace` | HIDE | bash | Multi-repo workspace runs | kept; stored-run check not run, nothing deleted for it |
| `wide` | HIDE | bun | One change in every repository it applies to: scope, pilot, the approved way, waves, undo | kept (new in 13.17.0; the Hub page and this command share one record) |
| `journeys` | HIDE | bun | The journeys of this repository that a person confirmed: list, propose, confirm, remove, check | kept (new in 13.23.0; the Hub and this command share one record) |
| `deliver` | HIDE | bun | Carry this repository's changes from pull request to live: on, off, status, step, undo, wrong-call | kept (new in 13.23.0; the Hub and this command share one record) |
| `state` | FOLD | bash | Legacy state store | removed, exit 2 with one line (`It read a store that nothing writes; use: loki status`); not removed for the stored-run check, which was not run |
| `agent` | FOLD | bash | Legacy agent types | kept; stored-run check not run, nothing deleted for it |
| `agents` | HIDE | bash | User-configurable child agents (.loki/agents) | kept; stored-run check not run, nothing deleted for it |
| `trigger` | HIDE | bash | Event triggers | kept: it starts `autonomy/trigger-server.py`, the receiver for the GitHub issue webhook, PagerDuty, Linear, Jira and Teams; stored-run check not run |
| `failover` | FOLD | bash | Provider failover | removed in the slimming release, exit 2 with a migration line |
| `merge` | HIDE | bash | Gated PR merge queue (pr, watch, run); also merges parallel worktrees | kept; stored-run check not run, nothing deleted for it |
| `policy` | HIDE | bash | Policy decisions: check an action, approve a decision that requires approval, list approvals and decisions | kept; stored-run check not run, nothing deleted for it |
| `heal` | HIDE | bash | Legacy healing | kept; stored-run check not run, nothing deleted for it |
| `migrate` | REMOVED | bash | Legacy migration | removed in slim, exit 2 with a migration line |
| `steer` | HIDE | bash | Nudge a running build | kept; stored-run check not run, nothing deleted for it |
| `outcomes` | HIDE | bash | Outcome analytics: revert, survival and change-failure per receipt; canary {plan,record,evaluate,receipt,verify} | kept; stored-run check not run, nothing deleted for it |
| `checkpoint` | REMOVED | bash | Legacy checkpoints | removed in slim, exit 2 with a migration line |
| `demo` | FOLD | bash | Build the sample todo app | kept; stored-run check not run, nothing deleted for it |
| `run` | REMOVED | bash | Deprecated alias of start | removed, exit 2 with a migration line |
| `serve` | REMOVED | bash | Deprecated alias of api start | removed, exit 2 with a migration line |

## 13.1: the old verifiers (`verify.sh` in autonomy, `proof-verify.py` and `fast_verify.py` in autonomy/lib)

Written before the deletion, from the code, on 2026-12-21. "Now" names the TypeScript file that does it (`loki-ts/src/verify/` unless another path is given).
The two verdicts, the evidence document, the report, the scan note, the setup recipe and `--fast --json` were compared field by field, old against new, on two
small made-up repositories (one with a planted key, a made-up order list, broken Python and shell and a failing test; one with an app that is booted) and, for
`--fast`, on this repository. No real project was compared.

### `loki verify [<base>]` on a change

| What a user can do | Now |
| --- | --- |
| Name the base as an argument or with `--base`; without one, `main` then `master`, `origin/` first; the change is merge-base..HEAD | `change.ts` |
| `--out`, `--block-on`, `--no-llm`, `--json`, `--explain`, `--check-fresh`, `--hosted`, `--allow-unsigned` (accepted, no effect), `--`, `-h` | `change.ts`, `help.ts` |
| Exit 0 VERIFIED, 1 CONCERNS, 2 BLOCKED or not a repository, 3 not completed or an empty change, 64 usage | `change.ts` `verdictOf` |
| Read `evidence.json` (schema 1.0: subject, produced_by, deterministic_gates, llm_review, findings, suppressed, scope, verification, and hosted) and `report.md` | `change.ts` |
| Build gate: npm `build`, go, cargo | `gates.ts` `buildGate` |
| Test gate: vitest, jest, mocha, any other `npm test`, pytest, unittest, go test, cargo test, node --test; a suite that ran no test and a timeout are inconclusive | `gates.ts` `testsGate`, `ranNoTests` |
| Syntax of the changed JavaScript, TypeScript, Python and shell files | `gates.ts` `staticGate` |
| Made-up data rendered as real, with its note in `.loki/verification/nomock-scan.json`; `LOKI_PROOF_NOMOCK=0` | `mock_scan.ts` |
| Secrets in the changed files: gitleaks, else the built-in patterns | `gates.ts` `secretGate`, on `autonomy/lib/secret-scan.sh`, the matcher the push gate uses |
| `npm audit` and `pip-audit`, with what is shipped told apart from what is for development | `gates.ts` `dependencyGate` |
| Boot an HTTP app, ask for a page, take a picture when the project has playwright, stop it, a hidden daemon included; `LOKI_RUNTIME_GATE`, `LOKI_RUNTIME_BOOT_TIMEOUT`, `LOKI_RUNTIME_HEALTH_PATH`, `LOKI_APP_COMMAND`, `LOKI_APP_PORT`; `.loki/setup-recipe.json`, `runtime/runtime.json`, `runtime/boot.log` | `boot_gate.ts` |
| The spec against its lock | `gates.ts` `specGate`, on the hook in `autonomy/spec.sh` |
| How large the change is, as advice: `LOKI_SCOPE_SOFT_FILES`, `LOKI_SCOPE_SOFT_NET_LINES`, `LOKI_SCOPE_MAX_FILES`, `LOKI_SCOPE_MAX_NET_LINES` | `change.ts` `scopeOf` |
| A model's reading that decides nothing: `LOKI_VERIFY_LLM_MODEL`, `LOKI_VERIFY_LLM_DIFF_BYTES`, `LOKI_VERIFY_LLM_TIMEOUT_S`; the whole answer in `llm-review.json` | `change.ts` `review` |
| The verification record: commit and tree the checks ran on, each check's state, requirement coverage, modified tests, the scoped label and the lines under it | `record.ts`, `tree_digest.ts` |
| Time limit of a build or a suite: `LOKI_GATE_TIMEOUT` | `gate_run.ts` |
| A receipt, a composite, a deploy record or an attestation given to the same command | `command.ts` hands it to `loki-ts/src/engine10/verify_cmd.ts`, as before |

### `loki verify --fast`, the `loki_verify_fast` MCP tool, `loki edit --verify`

| What a user can do | Now |
| --- | --- |
| Check every tracked file, a folder (`ROOT` or `--path`) or only what differs from a ref (`--diff-base`), with no model and no network | `fast.ts` |
| Rules: a made-up list rendered with no data source in the file; a skipped test; a test with no assertion | `fast.ts` |
| Exit 0 PASS, 1 FAIL, 2 no such folder, 3 INCONCLUSIVE, 64 unknown option; the same JSON fields | `fast.ts` |
| Kept answers in `~/.loki/cache/fast-verify` (`LOKI_FAST_VERIFY_CACHE_DIR`), signed with a secret of the user; `--no-cache` | `fast.ts` |

### `proof-verify.py` run by hand

`python3 proof-verify.py <proof.json> [repo]` (in autonomy/lib) checked a `proof.json` of the previous engine (hash, gpg signature, headline, cost, drift against git), and
`label`, `summary` and `json` printed its record. No command, hook, plugin, package or workflow called these (`git grep` on the day of the deletion), and the
engine has written `receipt.json` since 11.0. Not ported: it stays runnable from the v13.0.1 tag, with `tree_digest.py` and `workspace_diff.py` beside it.

### What is different on purpose

- With no working bun, `loki verify` says so and exits 2. The shell verifier could check a change without one.
- The gates no longer need `timeout` (coreutils): the boot check used to be inconclusive without it, and `npm run build` failed.
- The built-in secret patterns are the push gate's, so Hugging Face, SendGrid, Twilio and Azure storage keys are found too.
- A changed file with an accent in its name is checked; git used to hand its name over in quotes, and no gate found the file.
- Typed in a folder further down, the changed files of the whole repository are read; the secret check used to find none of them and pass.
- An audit whose answer holds no count (no network, a registry error) is inconclusive; it used to pass with 0.
- When another program already listens on the app's port, the boot check is inconclusive; that program's answer used to count as the app's.
- The Python syntax check writes no `__pycache__` into the project.
- With `--json`, the lines of `--explain` and `--hosted` go to stderr; they used to land in the middle of the JSON.
- `--base`, `--out` or `--block-on` with no value is a usage error (64); it used to loop forever.

## The slimming release

Written before the deletions, from the code. Every line below is read in code, not run. Each table gives what a person could do, the new way, and the leg
(the test that covers the new way).

### F1: Python `memory/`, `learning/` and `store-episode.sh` (in autonomy/hooks)

Sizes: `memory/` Python 15,667 (12,938 in the folder, 1,069 in `layers/`, 1,660 in `managed_memory/`), `learning/` Python 3,254 and bash 1,061, `store-episode.sh` 54.

| What a person could do | The new way | Leg |
| --- | --- | --- |
| Store, list and read episodes, patterns and skills; task-aware retrieval; timeline; consolidation; session summary | Removed: what Loki remembers is the folder `.loki-knowledge/` (`loki-ts/src/e10ext/knowledge_facts.ts`). The 8 MCP tool names and the `loki memory` store subcommands answer one line that says so | `tests/min/mcp-server.sh` |
| Lessons from merged pull requests, the brief a run reads | `loki memory lessons`, `loki memory brief` | `tests/min/learn-from-runs.sh` |
| The Hub's memory page | `packages/control-plane/src/server/routes/memory.ts` reads the same files, no Python | `tests/min/control-ui.sh` |
| Embeddings and vector index, namespaces, token economics, replay, the episode hook | Not carried: no stage of the engine, no MCP tool and no Hub page called them (at the base commit only `cmd_memory` in `autonomy/loki`, the hook and `memory_bridge.py` (in magic/core), which nothing called, did). `loki memory` prints one line for each saying what to use | none |
| Store a whole Claude Code transcript: `loki memory ingest --from-claude-transcript`, and the SessionEnd hook that ran it on `/clear` | Not carried. A session leaves a note as a file under `.loki-knowledge/notes/`. `claude/hooks/loki-session-end.sh` stays as a file that does nothing, because older installs wrote its path into `~/.claude/settings.json` | none |
| Learning signals aggregate and suggestions (`learning/aggregate.sh`, `suggest.sh` by hand) | `loki improve` (causes, why, loop) and `loki memory lessons` | `tests/min/learn-from-runs.sh` |
| Managed memory client (`managed.py` (in providers), 940, `managed_registry.py` (in agents), 247, `memory/managed_memory`) | No command, hook or tool calls them (the two files import only each other and `memory.managed_memory`); the MCP tool `loki_memory_redact` was removed too, its name answers one line | `tests/min/mcp-server.sh` |
| `hybrid_search.py` (in tools) (455) and `bench_memory_retrieval.py` (in tools) (157), run by hand only (`docs/TOOLS.md`) | Search is `loki ask` and `loki memory search`; the bench measured the deleted engine | none |

### F2: the six removed commands

| What a person could do | The new way | Leg |
| --- | --- | --- |
| `loki backup` and `loki restore`: a tar archive of `~/.loki/dashboard` with a sha256 manifest (that folder's audit log is no longer written, `docs/audit-logging.md:18`) | `tar` and `shasum` by hand; old logs are still checked by `autonomy/lib/audit_verify.py` (moved, kept) | `tests/min/cli-entrypoints.sh` |
| `loki next` and `loki why` | `loki status` prints how the run ended and the next step | `tests/min/cli-entrypoints.sh` |
| `loki next --suggest`: up to 3 small tasks from open issues, TODO lines and the last failing tests | Not carried; `loki status` does not suggest tasks | none |
| `loki failover` | The provider is set per run: `loki start --provider`, `loki config set provider` | `tests/min/cli-entrypoints.sh` |
| `loki test` | `loki start "add tests for <path>"`; `loki verify` runs the project's suite | `tests/min/cli-entrypoints.sh` |

The legs for all six: the registry REMOVED rows equal the `bin/loki` table, each exits 2 and creates no `.loki` (lines 241 and 349 of the suite).

### F3: bash twins of `memory`, `rollback`, `crash`, `trust`

| What a person could do | The new way | Leg |
| --- | --- | --- |
| Everything the four bash functions did | The TypeScript command of the same name (`loki-ts/src/commands/memory.ts`, `rollback.ts`, `crash.ts`, `trust.ts`), which `bin/loki:1028` already runs first; with no bun the command says so and exits 1 | `tests/min/cli-entrypoints.sh`; memory also `tests/min/learn-from-runs.sh` |

### F4: the paid plan seams

| What a person could do | The new way | Leg |
| --- | --- | --- |
| `LOKI_TIER`, `LOKI_LICENSE_KEY`, `loki_tier_gate` and `tierGate` let nobody do anything: allow-all, no caller (`git grep -n "tierGate\|loki_tier_gate"` found only the two definitions and the doc) | Nothing to carry | `tests/min/typecheck.sh` |

### F5: Python with no caller

| What a person could do | The new way | Leg |
| --- | --- | --- |
| `failure_extractor.py` (in dashboard) (230) and `prompt_optimizer.py` (303) served `loki optimize`, which `bin/loki` has refused since 11.130.0 (`optimize` in `_loki_removed_suffix`, `bin/loki`); no caller | Nothing to carry | `tests/min/pack-contents.sh` |
| `audit-docs.py` (in tools) (488): no caller and no document | Nothing to carry | `tests/min/pack-contents.sh` |

### F6: goal planner and landing code, listed only, nothing deleted this release

| File | Lines | What it does | Why it stays (imported by) | Leg |
| --- | ---: | --- | --- | --- |
| `loki-ts/src/commands/issues_epic.ts` | 401 | Split parsing, slice order, epic outcome | `plan/ledger.ts:7`, `plan/orders.ts:7`, `plan/planner.ts:4`, `issues_run.ts:22` | `tests/min/decompose-and-intake.sh` |
| `loki-ts/src/engine10/integrate.ts` | 106 | Merges group branches | `run_group.ts:14`, `fix_units.ts:7` | `tests/min/scope-and-fix.sh` |
| `loki-ts/src/util/group_integrate.ts` | 175 | Integration order, wall rerun, fetch attempt | `queue.ts:912` and `948`, `runner.ts:186`, `plan/driver.ts:191`, `runner_work.ts:220`, `issues_combine.ts:25` | `tests/min/decompose-and-intake.sh` |

## 13.43: the first workspace runner

| What `workspace.py` did | Where it is now |
| --- | --- |
| `list`, `show`, `infer`, `run`, `status`, the off switch and `loki.yaml` errors | `runWorkspaceCli` (`loki-ts/src/workspace/index.ts`) |
| Order of repositories | `orderRepos` (`loki-ts/src/workspace/select.ts`) |
| Integration command | `runWorkspaceCheck` (`loki-ts/src/plan/integrate.ts`), one row of the goal's closing check |
| Signed composite, plan file | the goal's own receipt and plan (`loki-ts/src/plan/`); the workspace ones went with `workspace/run.ts` |
| Pull request comment | The pull request text of the goal: `repoAccount` (`loki-ts/src/plan/driver.ts`) names every repository, its pull request and the merge order |
| `affected <name> <goal>` | No command since 177a6758f; ask `loki wide` which repositories a goal touches |

## 13.47: files with no caller, completions, the state store

Files nothing could start:

| What the file did | Where it is now |
| --- | --- |
| `voice.sh`: voice dictation | Nowhere, the command was removed |
| `issue-parser.sh`: read an issue | `fetchIssue` (`loki-ts/src/engine10/fetch_issue.ts`) |
| `migration-agents.sh`: migration helpers | `loki-ts/src/transform` |
| `quality-gate.sh`, `track-metrics.sh`: session hooks | Nowhere, no hook list started them |
| `openspec-adapter.py`, `openspec-integration.md`: OpenSpec input | Nowhere, `loki start` refuses `--openspec` |
| `events/bus.py`, `bus.ts`, `__init__.py`: event bus | The Hub's `events` table |

Completions:

| What the files did | Where it is now |
| --- | --- |
| `completions/_loki`, `completions/loki.bash`: hand-written shell completion | `generate` (`loki-ts/src/commands/completion.ts`) |

State store:

| What the files did | Where it is now |
| --- | --- |
| `state/sqlite_backend.py`: query a local state database | Nowhere, the store has no writer |
