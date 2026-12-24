# Diet ledger: shipped Python

One row for each folder of shipped Python that a release removes, moves or keeps. A row names the lines, the action and the reason, and the reason is a command anyone can run.
Counts are `wc -l` of the files named, taken from the commit before the change.

## 13.0 (MCP server in TypeScript, #969 #979 #970)

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `mcp/*.py` (`server.py` 3341, `lsp_proxy.py` 1700, `learning_collector.py` 660, `magic_tools.py` 496, `cp_tools.py` 384, `v10_tools.py` 307, `managed_tools.py` 249, `_sdk_loader.py` 157, `__init__.py` 78) | 7,372 | deleted | Replaced by `loki-ts/src/mcp/` (`loki mcp`, `loki mcp lsp`). `tests/min/mcp-server.sh` starts the server and compares its tool list to `server.json` and `docs/dev/mcp-capabilities.md`; `tests/min/pack-contents.sh` asserts no `mcp/` path is packed. |
| `mcp/requirements.txt` | 10 | deleted | It pinned the Python MCP SDK; the server now bundles the TypeScript SDK (`loki-ts/package.json`). The Docker images no longer run `pip install -r mcp/requirements.txt`. |
| `mcp-launch.sh` (in autonomy) | 559 | deleted | The venv bootstrap for the Python SDK. `loki mcp` is routed by `bin/loki` to bun; without bun `cmd_mcp` says so. |
| `state/manager.py` | 1,921 | deleted | Its one shipped caller was `mcp/server.py`: `grep -rIn "state.manager\|state/manager" --include=*.py --include=*.sh --include=*.ts . ` finds nothing else outside `state/`. The TypeScript tools read and write `.loki/state` files directly. |
| `state/manager.ts`, `state/index.ts` | 1,835 | deleted | The TypeScript twin of the same manager; nothing in `loki-ts/src`, `packages` or `autonomy` imports it. |
| `state/sqlite_backend.py` (188) and `state/__init__.py` (3) | 191 | deleted | 13.47. `loki state`, their one reader, was removed; nothing writes the store. `__init__.py` no longer imported the manager. |
| `magic/` | 3,316 | kept | `loki magic generate`, `update` and `debate` (bash, class HIDE, `autonomy/loki` `cmd_magic`) run on it, and the MCP tools `loki_magic_generate`, `loki_magic_update` and `loki_magic_debate` call that command (`docs/dev/mcp-capabilities.md`). The four other `loki_magic_*` tools are TypeScript. If the lead removes the legacy UI generator, the command, these three tools and `magic/` go together. |
| `memory/` (Python 15,667) and `learning/` (Python 3,254, bash 1,061, `signals.ts` 759) | 20,741 | deleted | The slimming release. A TypeScript store in the MCP server took over the same files until the folder `.loki-knowledge/` replaced it. Run `git grep -nE "import memory|from memory|memory/|learning/" -- autonomy loki-ts/src packages bin` to see what still names the folders. |
| `verify.sh` (in autonomy, 3,271), `proof-verify.py` (1,794) and `fast_verify.py` (488), both in autonomy/lib | 5,553 | deleted | 13.1. Every form of `loki verify` runs in `loki-ts/src/verify/`, and so do the MCP tool `loki_verify_fast` and `loki edit --verify`. The list of what they did is in `docs/dev/diet-capability-lists.md`; `tests/min/pack-contents.sh` asserts none is packed or called. They stay runnable from the v13.0.1 tag. |
| `no_mock_scan.py` (813), `tree_digest.py` (266) and `workspace_diff.py` (265), in autonomy/lib | 1,344 | deleted | 13.1. Only the three files above used them. |

## The slimming release

Lines are `wc -l` at the base commit. The net line is filled from `python3 scripts/diet-ledger.py` at release.

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `memory/` (Python) | 15,667 | deleted | `git grep -nE "(import|from) memory" -- '*.py' '*.sh' autonomy bin` finds only the folder itself, the deleted twin and `memory_bridge.py` (in magic/core) (deleted with it); `loki memory` and the MCP tools moved to a TypeScript store, later replaced by the folder `.loki-knowledge/`. |
| `learning/` (Python 3,254, bash 1,061, `signals.ts` 759) | 5,074 | deleted | `loki improve` and `loki memory lessons` replace it; the only caller was `emit_learning_signal` in `autonomy/loki`, removed with it. |
| `store-episode.sh` (in autonomy/hooks) | 54 | deleted | `git grep -n store-episode -- autonomy bin loki-ts/src` finds no caller after `cmd_memory` goes. |
| `managed.py` (in providers) | 940 | deleted | `git grep -n "providers.managed" -- autonomy bin loki-ts/src` finds nothing outside the files deleted with it. |
| `managed_registry.py` (in agents) | 247 | deleted | It imports only `managed.py` (in providers) and `memory.managed_memory`. |
| `memory_bridge.py` (in magic/core) | 220 | deleted | It only wrapped the Python memory engine; `git grep -n memory_bridge` finds no caller. |
| `hybrid_search.py` (in tools) | 455 | deleted | Run by hand only (`docs/TOOLS.md`); `git grep -n hybrid_search -- autonomy bin loki-ts/src` finds no caller. |
| `bench_memory_retrieval.py` (in tools) | 157 | deleted | It measured the deleted engine; no caller. |
| `failure_extractor.py` (in dashboard) | 230 | deleted | It served `loki optimize`, refused since 11.130.0 (`optimize` in `_loki_removed_suffix`, `bin/loki`). |
| `prompt_optimizer.py` (in dashboard) | 303 | deleted | Same; `tests/min/cli-entrypoints.sh:377` no longer imports it. |
| `audit-docs.py` (in tools) | 488 | deleted | `git grep -n audit-docs` finds no caller and no document. |
| `tier.ts` (in loki-ts/src/util) | 61 | deleted | `git grep -n "util/tier"` finds no importer. |
| `OPEN-CORE-BOUNDARY.md` (in docs) | 59 | deleted | It described the allow-all seam in `tier.ts` and `loki_tier_gate`, both deleted. |
| `registry.py` (in dashboard) | 880 | kept | `loki stop`, `loki projects` and `loki docker` write `~/.loki/dashboard/projects.json` through it, the Hub reads that file, and no TypeScript writer exists. |
| `audit.py` (in dashboard) | 456 | kept | Nothing imports it; `docs/audit-logging.md` tells people to run it on old audit logs, and it is not a `loki` command that could name a replacement. |
| `api_releases.py` (in dashboard) | 242 | deleted | Only `loki proof releases` imported it; that command now exits 2 and names `git tag --sort=-v:refname`. |
| `rigour_integration.py` (in dashboard) | 341 | deleted | Only `loki audit scan` imported it; that command now exits 2 and names `loki verify`. |
| `migration_engine.py` (in dashboard) | 1,265 | deleted | `loki migrate` was removed; `git grep -n migration_engine -- autonomy bin loki-ts/src` finds no caller. |
| `index-codebase.py` (in tools) | 786 | deleted | Only the two code-search MCP tools ran it; both were removed. |
| `autonomy/trigger-server.py` | 3,660 | kept | `autonomy/loki` `loki trigger` starts it (line 9281); TypeScript comments name it as the shared steering rule. |
| `trigger-schedule.py` (in autonomy) | 374 | deleted | Replaced by recurring jobs (`loki-ts/src/lines/`); `loki trigger list`, `add`, `remove` and `daemon` now name `loki control jobs` and exit 2. |

Net, from the commit before #969 to the end of #970 (`git diff --numstat <before> HEAD`): Python lines deleted 9,293 (`mcp/*.py` 7,372 and `state/manager.py` 1,921),
TypeScript lines deleted 1,835 (`state/manager.ts`, `state/index.ts`), bash lines deleted 559 (`mcp-launch.sh`); TypeScript added in `loki-ts/src/mcp` and
`loki-ts/src/commands/mcp.ts`: see the `### Diet` section of the release notes, which `scripts/diet-ledger.py` counts from git.

## Kept for now: the workspace runner (#965)

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `loki-ts/src/workspace/` | see `wc -l loki-ts/src/workspace/*.ts` | kept | `loki-ts/src/workspace/run.ts:1` to `5` runs one issue as a separate engine run in each repository of a `loki.yaml` workspace, with one integration command and its own signed composite. It is reached from `loki workspace` (`loki-ts/src/cli.ts:419`) and from `loki start --workspace` (`loki-ts/src/ship/front.ts:147`), and it has its own suite, `tests/min/workspace.sh`. `plan/` delivers one goal in change order and already reads the same repository list (`workspaceOf`, `loki-ts/src/plan/orders.ts:215`). It goes when a workspace start is planned as work orders by `plan/` and `tests/min/workspace.sh` passes on that path; the two signed composites then become one. |

## 13.43

| File (was in autonomy/lib) | Lines | Action | Reason |
|---|---|---|---|
| `workspace.py` | 1,029 | deleted | `git grep -nE "workspace\.py\|workspace_comment\|outcome_contract"` finds no line that runs or imports it. |
| `workspace_comment.py` | 120 | deleted | Only `workspace.py` imported it. |
| `outcome_contract.py` | 128 | deleted | Its last importer, `proof-passport.py`, is gone. |

## 13.47

| File | Lines | Action | Reason |
|---|---|---|---|
| `voice.sh` (in autonomy) | 501 | deleted | `git grep -nE "voice\.sh" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `migration-agents.sh` (in autonomy) | 500 | deleted | `git grep -nE "migration-agents" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `issue-parser.sh` (in autonomy) | 772 | deleted | `git grep -nE "issue-parser" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `quality-gate.sh` (in autonomy/hooks) | 51 | deleted | `git grep -nE "quality-gate\.sh" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `track-metrics.sh` (in autonomy/hooks) | 18 | deleted | `git grep -nE "track-metrics" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `openspec-adapter.py` (in autonomy) | 836 | deleted | `git grep -nE "openspec-adapter" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `openspec-integration.md` (in skills) | 208 | deleted | `git grep -nE "openspec-integration" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `events/bus.py` | 621 | deleted | `git grep -nE "bus\.py" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `events/bus.ts` | 480 | deleted | `git grep -nE "bus\.ts" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `events/__init__.py` | 25 | deleted | `git grep -nE "from events\|import events" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `tui.sh` (in autonomy) | 382 | deleted | `git grep -nE "tui\.sh\|context_gauge" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `completions/_loki` | 591 | deleted | `git grep -nE "completions/" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `completions/loki.bash` | 453 | deleted | `git grep -nE "loki\.bash" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `state/sqlite_backend.py` | 188 | deleted | `git grep -nE "SqliteStateBackend" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |
| `state/__init__.py` | 3 | deleted | `git grep -nE "state\.sqlite_backend\|from state" -- . ':!graphify-out' ':!CHANGELOG.md'` finds no line that runs or imports it. |

## slim

Every command `autonomy/loki` carried, who answers it, and what happens to it. The registry holds 149 top level commands.

| Group | Commands | TypeScript road | Stored runs or machine callers | Fate |
|---|---|---|---|---|
| Bun list of the launcher (`_loki_bun_command`) | version status stats metrics doctor provider memory lessons knowledge ask rollback internal estimate proof receipt wiki crash control contract slack queue runner outbox issues claim answer address app-proof undo runs verify verify-pr improve completion completions __complete onboard deploy workspace wide mcp acp | yes | the GitHub action and workflows call verify-pr and start | answered by Bun; the bash copies of receipt, proof and wiki are removed, the rest already say they need Bun |
| Bun list, bash copy kept | version, doctor, provider | yes | `doctor --airgap` goes to bash; `provider set` stays in bash | kept: they tell a machine with no Bun what to do |
| Bun list, bash answers some words | receipt (proof), wiki | most words | `proof.ts` hands `releases`, `passport`, `chain` and unknown words to bash; `wiki.ts` hands `generate` and `ask` | kept |
| Hand over only | keys, journeys, deliver, merge policy | yes (`engine10 keys`, `internal journeys`, `internal deliver`, `internal merge-policy`) | none found | straight to Bun from `bin/loki` |
| Removed in this release | migrate, docs, checkpoint, cp | migrate: modernize; docs: wiki; checkpoint: undo | none (`git grep`) | exit 2 with one line |
| Already removed | analyze assets backup bench cleanup cluster cockpit code compound context council dogfood explain failover import init issue kpis legacy monitor next notify open optimize remote reset restore secure sentrux ship state syslog template test trust trust-metrics try ultracode voice watch watchdog web why worktree | none | none | answered by `_loki_removed_suffix` in `bin/loki` |
| Run control | start, run, quick, stop, pause, resume, cancel, steer | start, pause, resume, cancel: both; stop hands Loki 10 runs to `internal stop-run` | the Hub and chat send steer | kept |
| Kept, bash only, used most | chat, config, stop | no | not listed | kept |
| Kept because something runs them | projects, plan, agent, agents, backlog | `plan --spec` only | `loki runs` names projects, the backlog runs plan, the Hub installs agents | kept |
| First run | demo, wow, tour, welcome, quickstart, setup, setup-skill, factory | no | `tests/min/newcomer-path.sh` | not touched |
| Integration, hidden | ci, github, trigger, docker, sandbox, review, merge, policy, audit, compliance, enterprise, secrets, telemetry, self-update, magic, outcomes, cost, report, heal | review queue and eval, report scorecard | the Helm chart starts `trigger-server.py`; the action reads `issue-providers.sh`; a workflow reads `engine10-push.sh` | kept |
| Old Hub names | dashboard, api, serve, preview, logs, diff, models, export, share, own, spec, grill, intent, edit | `intent show` | not listed | kept; the registry names each replacement |

Line counts at commit fed4afecf and after the parts of this release were joined: `wc -l` for `autonomy/loki`, a count of the `package.json` "files" list against the files in git for the other two.

| Files | Before | After |
|---|---|---|
| `autonomy/loki` | 17,185 | 14,732 |
| Shipped bash, 51 files | 42,111 | 39,688 |
| Shipped Python, 64 files before, 60 after | 26,285 | 24,365 |

Files nobody calls:

| File | Lines | Fate | Why |
|---|---|---|---|
| `prd_scanner.py` (in magic/core) | 265 | deleted | `git grep -n prd_scanner` finds no line that runs or imports it. |
| `tool-index.py` (in tools) | 206 | deleted | `git grep -n tool-index` finds no line that runs it. |
| `regen-state-machine-refs.py` (in tools) | 179 | deleted | `git grep -n regen-state-machine-refs` finds no line that runs it. |
| `dogfood-stats.sh` (in scripts) | 144 | deleted | Not shipped; `git grep -n dogfood-stats` finds no line that runs it. |
| `magic/core/freshness.py` | 86 | kept | `magic/core/generator.py` uses it for `loki magic update`. |
| `autonomy/lib/workspace_metrics.py` | 85 | kept | `docs/WORKSPACES.md` tells a person to run it. |
| `autonomy/mobile-verify.sh` | 66 | kept | `docs/mobile-verify.md` tells a person to run it. |
| `token-guard.py` (in tools) | 236 | deleted | Nothing ran it but a person by hand; its section of `docs/TOOLS.md` went with it. |
| `cost-attribute.py` (in tools) | 394 | deleted | `git grep -n cost-attribute` finds no line that runs it. |
| `run-replay.py` (in tools) | 412 | deleted | `git grep -n run-replay` finds no line that runs it. |
| `loki_get_doc_coverage` (MCP tool, in tools_project.ts) | 16 | deleted | Its manifest has no writer since `loki docs` was removed. |

## cedar

Rows of this release. Where a row here and an older row name the same file, this one is the newer.

| File | Lines | Action | Reason |
|---|---|---|---|
| `outcome-router.py` (in tools) | 80 | deleted | `git grep -n outcome-router` finds only the file, CHANGELOG.md and a report name in `tools/outcome-canary.py`, no import. |
| `registry.py` (in dashboard) | 880 | moved | Now `autonomy/lib/project_registry.py`, same content; `loki stop`, `loki projects` and `loki docker` import it from there. |
| `audit.py` (in dashboard) | 456 | moved | Now `autonomy/lib/audit_verify.py`; it still only checks audit logs older installs wrote. Its `__init__.py` (14) and the folder are deleted. |
| `autonomy/trigger-server.py` | 3,660 | kept | The Hub has `/v1/jobs/:id/fire` for a webhook job and no route named linear, jira, teams or pagerduty; the chart's receiver starts this server for the GitHub issue webhook, PagerDuty, Linear, Jira, Teams, and the old `/sentry` and `/slack` doors `docs/sentry-intake.md` names. |
