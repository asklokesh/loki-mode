# Project structure and codebase knowledge graph

## Project Structure

```
SKILL.md                    # Slim core skill (~410 lines) - progressive disclosure
providers/                  # Multi-provider support (5 providers)
  claude.sh                 # Claude Code - full features (Tier 1)
  opencode.sh               # opencode - model-agnostic mode
  loader.sh                 # Provider loader utility
  models.sh                 # Model name registry
memory/                     # Memory system (core v5.15.0; cross-project + RAG injector v7.1.0+; 15 modules)
  engine.py                 # Core memory engine
  schemas.py                # Pydantic schemas
  storage.py                # Storage backend
  retrieval.py              # Task-aware retrieval
  consolidation.py          # Episodic-to-semantic pipeline
  token_economics.py        # Token usage tracking
  embeddings.py             # Vector embeddings (optional)
  vector_index.py           # Vector search index
  layers/                   # Progressive disclosure implementation
skills/                     # On-demand skill modules (v3.0 architecture)
  model-selection.md        # Task tool, parallelization, thinking modes
  providers.md              # Multi-provider documentation
  quality-gates.md          # 8-gate system, velocity-quality balance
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
  memory-system.md          # Episodic/semantic memory architecture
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
events/                     # Unified Event Bus (v5.17.0)
  bus.py                    # Python event bus
  bus.ts                    # TypeScript event bus
  emit.sh                   # Bash helper for emitting events
docs/                       # Architecture documentation
  CLI-INVENTORY.md          # Generated command inventory (from loki-ts/src/cli/registry.ts)
  v10/                      # User guides: GUIDE.md, GUIDE-MODERNIZE.md, DEPS.md
  dev/                      # Developer reference docs (this file and its siblings)
autonomy/                   # Runtime and autonomous execution
  context-tracker.py        # Context window usage tracking
  notification-checker.py   # Notification trigger evaluation
templates/                  # 21 PRD templates (saas, cli, discord-bot, etc.)
benchmarks/                 # benchmark harnesses
```

## Codebase Knowledge Graph (Quick Reference)

### Top-Level File Map

Line counts approximate; re-run `wc -l` for exact.

| File | Lines | Role |
|---|---|---|
| `autonomy/loki` | ~32,700 | CLI (102 cmd_ functions, dispatch at `loki:main`) |
| `autonomy/run.sh` | ~20,400 | Orchestration engine (RARV loop) |
| `autonomy/completion-council.sh` | ~3,800 | Completion detection (council voting) |
| `dashboard/` | library | CLI-side Python helpers (registry, migration, phases, releases); the FastAPI server was removed (#677) |
| `memory/retrieval.py` | ~2,100 | Task-aware memory retrieval |
| `memory/storage.py` | ~2,000 | File-based memory backend |
| `memory/engine.py` | ~1,600 | Memory orchestrator |
| `memory/consolidation.py` | ~1,100 | Episodic-to-semantic pipeline |
| `mcp/server.py` | ~2,700 | MCP server (39 tools: 31 in-file + 7 magic + 1 gated managed; +3 resources, 2 prompts) |
| `providers/loader.sh` | ~185 | Provider loader |

### Key Function Lookup

Verified against v7.5.13 source on 2026-04-29. Line numbers drift; re-verify with `grep -n` before relying on them.

| Function | Location | Purpose |
|---|---|---|
| `cmd_start()` | `autonomy/loki` | Start autonomous execution |
| `main()` (CLI) | `autonomy/loki` | CLI dispatch |
| `main()` (runner) | `autonomy/run.sh` | Runner entry point |
| `run_autonomous()` | `autonomy/run.sh` | Main iteration loop |
| `build_prompt()` | `autonomy/run.sh` | Prompt construction |
| `save_state()` | `autonomy/run.sh` | Persist state |
| `council_should_stop()` | `autonomy/completion-council.sh` | Completion decision |
| `run_code_review()` | `autonomy/run.sh` | 3-reviewer code review |
| `create_checkpoint()` | `autonomy/run.sh` | Snapshot state |
| `store_episode_trace()` | `autonomy/run.sh` | Memory storage bridge |
| `check_human_intervention()` | `autonomy/run.sh` | PAUSE/STOP/INPUT signals |
| `detect_complexity()` | `autonomy/run.sh` | Auto-detect project complexity |
| `get_rarv_tier()` | `autonomy/run.sh` | Map iteration to model tier |
| `check_budget_limit()` | `autonomy/run.sh` | Budget circuit breaker |
| `is_rate_limited()` | `autonomy/run.sh` | Rate limit detection |
| `cmd_heal()` | `autonomy/loki` | Legacy system healing |
| `hook_pre_healing_modify()` | `autonomy/hooks/migration-hooks.sh` | Friction safety gate |
| `hook_post_healing_modify()` | `autonomy/hooks/migration-hooks.sh` | Characterization test verification |
| `hook_healing_phase_gate()` | `autonomy/hooks/migration-hooks.sh` | Healing phase transition gate |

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
| `packages/control-plane/src/server/routes/improve.ts` | `GET /v1/improve/causes` for the dashboard |
| `packages/control-plane/ui/src/components/Causes.tsx` | The dashboard page "Why runs fail" (`#causes`) |
| `tests/min/fixtures/improve/` | Drivers: `core.ts` (engine10-e2e-stub), `causes.ts` (outcome-metrics), `loop.ts` (learn-from-runs), `data.ts` (redaction), shared `runs.ts` |

### Critical Data Flow

A PRD enters via `loki start` (`autonomy/loki:622`), which execs `run.sh`. The `run_autonomous()` loop (`autonomy/run.sh:10253`) builds prompts via `build_prompt()` (`autonomy/run.sh:8987`) injecting RARV instructions, SDLC phases, memory context, queue tasks, and checklist status. The provider is invoked (Claude via `-p` flag, opencode via `run --auto -m <provider/model>`). Post-iteration, the system runs checklist verification, app runner management, playwright smoke tests, and code review. Completion is determined by a council vote (`council_should_stop` at `autonomy/completion-council.sh:1605`), completion promise text, or max iterations. All components communicate through `.loki/` filesystem state files.

**Deprecated entrypoints:**
- `loki run <issue-ref>` is a deprecated alias for `loki start <issue-ref>` since v6.84.0. Emits a `cli_command_deprecated` telemetry event. See `autonomy/loki:4436-4456`. Prefer `loki start`.

The fuller codebase knowledge graph lives in local Claude project memory
(`~/.claude/projects/<sanitized-repo-path>/memory/CODEBASE-KNOWLEDGE-GRAPH.md`),
not in this repository. It is not tracked in git and is not shipped in the npm
package, so it resolves only on a machine where that memory exists. The tables
above are the in-repo reference and are the authority for anyone else.
