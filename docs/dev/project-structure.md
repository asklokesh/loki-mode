# Project structure and codebase knowledge graph

## Project Structure

```
SKILL.md                    # Skill stub: asks `loki help skill` (loki-ts/data/skill-guide.md)
providers/                  # Providers (claude, opencode)
  claude.sh                 # Claude Code - full features (Tier 1)
  opencode.sh               # opencode - model-agnostic mode
  loader.sh                 # Provider loader utility
  models.sh                 # Model name registry
skills/                     # On-demand skill modules (v3.0 architecture)
  model-selection.md        # Task tool, parallelization, thinking modes
  providers.md              # Multi-provider documentation
  quality-gates.md          # What a Loki 10 run checks, what decides the label
  healing.md                # Legacy system healing (Amazon AGI Lab patterns)
  testing.md                # Playwright, E2E, property-based testing
  production.md             # HN patterns, CI/CD, context management
  troubleshooting.md        # Common issues, red flags, fallbacks
  agents.md                 # Agent types, structured prompting
  artifacts.md              # Generation, code transformation
  patterns-advanced.md      # OptiMind, k8s-valkey, Constitutional AI
  parallel-workflows.md     # Git worktrees, parallel streams, auto-merge
  github-integration.md     # GitHub issue import, PR creation, notifications
references/                 # Detailed documentation (21 files)
  legacy-healing-patterns.md # Amazon AGI Lab: friction, adapters, archaeology
  openai-patterns.md        # OpenAI Agents SDK: guardrails, tripwires, handoffs
  lab-research-patterns.md  # DeepMind + Anthropic: Constitutional AI, debate
  advanced-patterns.md      # 2025 research patterns (MAR, Iter-VF, GoalAct)
  tool-orchestration.md     # ToolOrchestra-inspired efficiency & rewards
  memory-system.md          # What Loki keeps between tasks
  quality-control.md        # Code review, anti-sycophancy, guardrails
  agent-types.md            # Specialized agent role definitions by domain
  sdlc-phases.md            # Full SDLC workflow
  task-queue.md             # Queue system, circuit breakers
  core-workflow.md          # RARV cycle, autonomy rules
  deployment.md             # Cloud deployment instructions
  business-ops.md           # Business operation workflows
  mcp-integration.md        # MCP server capabilities
  confidence-routing.md     # Model selection by confidence
  cursor-learnings.md       # Cursor scaling patterns
  prompt-repetition.md      # Haiku prompt optimization
  agents.md                 # Agent dispatch patterns
events/                     # Event files
  emit.sh                   # Bash helper for emitting events
docs/                       # Architecture documentation
  CLI-INVENTORY.md          # Generated command inventory (from loki-ts/src/cli/registry.ts)
  v10/                      # User guides: GUIDE.md, GUIDE-MODERNIZE.md, DEPS.md
  dev/                      # Developer reference docs (this file and its siblings)
autonomy/                   # Bash CLI (loki), the route decision (route.sh) and shared shell helpers
templates/                  # 21 PRD templates (saas, cli, discord-bot, etc.)
benchmarks/                 # benchmark harnesses
```

## Codebase Knowledge Graph (Quick Reference)

### Top-Level File Map

Line counts approximate; re-run `wc -l` for exact.

| File | Lines | Role |
|---|---|---|
| `autonomy/loki` | `wc -l` | The commands that still run in bash (dispatch at `loki:main`) |
| `autonomy/lib/project_registry.py` | `wc -l` | The project list the bash CLI writes (`~/.loki/dashboard/projects.json`) |
| `loki-ts/src/mcp/server.ts` | `wc -l` | MCP server with up to 46 tools, 2 resources and 2 prompts. See [MCP capabilities](mcp-capabilities.md). |
| `providers/loader.sh` | ~185 | Provider loader |

### Key Function Lookup

Verified against v7.5.13 source on 2026-04-29. Line numbers drift; re-verify with `grep -n` before relying on them.

| Function | Location | Purpose |
|---|---|---|
| `cmd_start()` | `autonomy/loki` | Start autonomous execution |
| `main()` (CLI) | `autonomy/loki` | CLI dispatch |
| `cmd_heal()` | `autonomy/loki` | Legacy system healing |
| `hook_healing_phase_gate()` | `autonomy/hooks/migration-hooks.sh` | Healing phase transition gate |

### `loki modernize` modules (moving an existing system)

One way in (`transform/cli.ts`), one state (the event log under `.loki/transform/<id>/`); [guide](../v10/GUIDE-MODERNIZE.md).

| File | Role |
|---|---|
| `loki-ts/src/transform/run.ts` | The order of the whole move, what holds a slice, the budget, going on after a stop, the pull request |
| `loki-ts/src/transform/inventory.ts`, `cluster.ts`, `slices.ts` | What the old system is made of at one commit, and how it is cut |
| `loki-ts/src/transform/capture.ts`, `propose.ts`, `replay.ts` | Recording the old behaviour: inputs, running them, comparing two results, the seal |
| `loki-ts/src/transform/prepare.ts` | The commit before the new code: the switch between old and new, and the recorded tests |
| `loki-ts/src/transform/build.ts`, `prove.ts` | The `loki start` run that writes a slice, the proof with the old code deleted, the signed statement (`loki.transform/1`) |
| `loki-ts/src/transform/cutover.ts` | Switching a slice on one deploy target, and back, through `loki deploy --execute` |
| `loki-ts/src/transform/record.ts`, `tree.ts` | Paths, the log and the status read from it; the worktree and throwaway checkouts |
| `autonomy/lib/transform/py_calls.py` | Calls Python functions with recorded inputs, on Python 2.7 and 3; copied into a repository beside a slice's tests |

### Estate readers (what a large old system is made of)

Each reader gives the units, links, record fields and unread parts of one kind of source, in the shape of `loki-ts/src/estate/types.ts`. The inventory of `loki modernize` reads them through `loki-ts/src/estate/index.ts`; reading only.

| File | Role |
|---|---|
| `loki-ts/src/estate/cobol.ts` | COBOL programs, copybooks, JCL and procs: finds the files and joins what the parts below read |
| `loki-ts/src/estate/cobol/source.ts`, `layout.ts` | COBOL text to words with COPY and REPLACE; the byte layout of records |
| `loki-ts/src/estate/cobol/program.ts`, `exec.ts`, `jcl.ts` | COBOL statements; embedded Db2 SQL and CICS; jobs, procs and their datasets |

### The brief of a request

Written before anything is built, from the plan stage's one understand call (`loki-ts/src/engine10/stages/plan.ts` understandAnswer, understandFor).

| File | Role |
|---|---|
| `loki-ts/src/brief/sources.ts` | What a claim can be checked against, each with an id: code lines, commits, past pull requests, linked tickets, trusted comments, repository rules, knowledge |
| `loki-ts/src/brief/brief.ts` | The question (BRIEF_ASK), the marks said, found and assumed, the check of the stated lines, the one question a person is asked, and the text for the card, `brief.md`, the sessions and the pull request |

### `loki improve` modules (why runs fail)

Read and advise only; see `docs/dev/architecture-reference.md` "Why runs fail" for the rules.

| File | Role |
|---|---|
| `loki-ts/src/commands/improve.ts` | `loki improve` help, argument parsing, `why <run>`, dispatch to the modules below |
| `loki-ts/src/metrics/blame.ts` | Pure per-run blame: seven layers, rules B01 to B13 and B99, each step citing its event or receipt field |
| `loki-ts/src/metrics/improve.ts` | The run record (recordOf, readRunDir), fix places, loop mode switch, marks reader, `~/.loki/improve/<repo key>/` paths |
| `loki-ts/src/metrics/improve_causes.ts` | Causes across runs: grouping, ranking, plain text, `--detail`, `--json` |
| `loki-ts/src/metrics/improve_loop.ts` | The counted loop: candidates, tallies, states, `loop.json` and `history.jsonl`, `loki improve loop` |
| `loki-ts/src/metrics/improve_data.ts` | Marks, agreement, export allow and the opt-in redacted training export |
| `loki-ts/src/util/pr_lessons.ts` | Puts a trial or kept loop lesson in the brief; learnFromRun steps the loop at run end |
| `packages/control-plane/src/server/routes/improve.ts` | `GET /v1/learning` and its acts (try or take back a note, allow or take back a kind of change, approve or drop a review note) |
| `packages/control-plane/ui/src/components/Montrics.tsx` | The dashboard page Montrics (`#montrics`; the old `#causes`, `#spend` and `#results` open it at their figure) |
| `tests/min/fixtures/improve/` | Drivers: `core.ts` (engine10-e2e-stub), `causes.ts` (outcome-metrics), `loop.ts` (learn-from-runs), `data.ts` (redaction), shared `runs.ts` |

### Critical Data Flow

A task (a goal, a PRD file or an issue ref) enters through `bin/loki`, which sources `autonomy/route.sh` to decide the route and hands the run to the Loki 10 engine (`loki-ts/src/engine10/supervisor.ts`): intake, plan, implement, verify, review, seal and pull request, each stage writing its events to `.loki/runs/<run id>/events.jsonl` and the run sealing a signed receipt. The previous bash loop (`run.sh`) was removed; `--engine legacy` is refused in one line by `route.sh`, and a PRD of any size runs (one over 100000 bytes is handed to the engine as its file, `--prd PATH`).

**Deprecated entrypoints:**
- `loki run <issue-ref>` is a deprecated alias for `loki start <issue-ref>` since v6.84.0. Emits a `cli_command_deprecated` telemetry event. See `autonomy/loki:4436-4456`. Prefer `loki start`.

The fuller codebase knowledge graph lives in local Claude project memory
(`~/.claude/projects/<sanitized-repo-path>/memory/CODEBASE-KNOWLEDGE-GRAPH.md`),
not in this repository. It is not tracked in git and is not shipped in the npm
package, so it resolves only on a machine where that memory exists. The tables
above are the in-repo reference and are the authority for anyone else.
