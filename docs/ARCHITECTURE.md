# Architecture

Loki Mode is the flagship product of [Autonomi](https://www.autonomi.dev/): an
autonomous spec-to-product system. It accepts any spec source (a PRD, a GitHub
issue, an OpenAPI/JSON/YAML document, or a one-line brief) and drives it to a
verified, deployable product through the RARV-C closure loop, with minimal human
intervention. This document describes the system at a level above the code: how
the major pieces fit together, how data flows through a build, and the design
decisions that shaped the current structure.


## System Overview

At its core, Loki Mode is an autonomous orchestration engine wrapped in a trust
layer. The Loki 10 engine runs a fixed stage order (intake, plan, implement,
verify, seal, pull request) against a provider CLI or the Agent SDK, and the
seal refuses to declare work "done" until deterministic evidence supports the
claim. Verify
checks, an agent-independent proof, a cross-review of the committed diff where
the risk tier calls for it, and the seal stand between an in-progress build and
a VERIFIED label (`skills/quality-gates.md`).

The system is built around a few load-bearing principles:

- **Verified completion over claimed completion.** A build is not done because
  the model says so. It is done when the git diff is non-empty against the
  run-start commit, tests recorded a real command and exited zero, and no gate
  was skipped. Every build emits an Evidence Receipt that a skeptic can
  re-derive independently.
- **Provider-agnostic execution.** The same workflow runs on Claude Code (the
  CLI, or the Anthropic Agent SDK with an API key) and opencode (any model,
  including OpenRouter), with automatic failover. Feature richness degrades
  gracefully by provider rather than failing.
- **Filesystem as the system bus.** Components do not share memory. They
  communicate through `.loki/` state files (session, queue, checkpoints,
  findings, memory), which makes the system inspectable, resumable, and
  crash-tolerant.
- **Progressive disclosure.** A slim core skill loads on-demand modules and
  detailed references only when a task needs them, keeping the working context
  small.
- **One engine.** The Bun/TypeScript engine (Loki 10) runs every task; the
  previous Bash loop was removed. The Bash CLI (`autonomy/loki`) keeps the
  commands that have not moved to TypeScript.

## High-Level Design

A build proceeds through these stages:

1. **Intake.** A task (a goal, a PRD or an issue ref) enters via `loki start`.
   Intake (`stages/intake.ts`) refuses a dirty tree, creates the run branch,
   checks whether an issue is already done, and builds the repo map and test
   map. The stage order is `FLOW` in `loki-ts/src/engine10/machine.ts`.
2. **Plan, and the Wall.** A fast-tier session writes a plan from the task and
   the most relevant files (`stages/plan.ts`). When the Wall is on
   (`LOKI_E10_WALL`), a session that never sees the code writes tests from the
   task in parallel (`stages/wall.ts`).
3. **Implement, verify, fix.** One session makes the change
   (`stages/implement.ts`); the proof road runs where it applies; verify
   (`stages/verify.ts`) runs the touched tests, static checks of changed files,
   the full suite and, on the high risk tier, a secret scan. After a verify
   with failures, a fix session runs and verify runs again, for as long as the
   rounds make progress. Then the change is committed.
4. **Review.** Where the risk tier or settings call for it, one reviewer reads
   the committed diff read-only (`stages/xreview.ts`). A BLOCK caps the label at
   PARTIAL; a review can only lower the label.
5. **Close (the "C").** Before seal, open items are judged and the ones marked
   fix get a fix round (`machine.ts` closeOpenItems, when `LOKI_VERIFIED=1` or
   the judge is on). What still holds the label is listed in
   `.loki/review/HANDOFF.md`.
6. **Seal.** `stages/seal.ts` labels the run VERIFIED only when every check
   passed, an agent-independent check ran and passed, and nothing is open;
   otherwise PARTIAL or FAILED. It writes and signs the receipt.
7. **Deliver.** The output is a Git repository with source, tests and configs,
   the run's event log (`.loki/runs/<id>/events.jsonl`), and a re-checkable
   Evidence Receipt.

The orchestration logic lives in one implementation, the Loki 10 engine
(`loki-ts/src/engine10/`), reached through `bin/loki` and `autonomy/route.sh`.
The previous Bash loop (`autonomy/run.sh`) was removed.

## Component Diagram

```
                            +------------------------------+
                            |   User / CI / MCP client     |
                            |  spec: PRD | issue | OpenAPI |
                            +---------------+--------------+
                                            |
                    +-----------------------+-----------------------+
                    |                       |                       |
              loki CLI                 MCP server               REST API
          (autonomy/loki)            (mcp/server.py)         (api/server.ts)
                    |                       |                       |
                    +-----------+-----------+-----------+-----------+
                                |                       |
                                v                       v
                   +---------------------------+   +-------------------+
                   |     Orchestration Engine  |   |    Dashboard      |
                   |                           |   | (dashboard/       |
                   |  loki-ts/src/engine10     |   |  server.py +      |
                   |                           |   |  API only)         |
                   |                           |   +---------+---------+
                   |  stages:                  |             |
                   |   intake -> plan -> impl. |             |
                   |   -> verify -> commit     |             |
                   |   -> seal -> pr           |             |
                   +-----+-------+-------+-----+             |
                         |       |       |                   |
            +------------+   +---+---+   +--------+          |
            |                |       |            |          |
            v                v       v            v          |
    +---------------+  +-----------+ +---------+ +----------+ |
    |   Providers   |  |  Verify   | | Memory  | |  Events  | |
    | claude/       |  |  checks,  | | engine  | |   bus    |<+
    | opencode      |  |  proof,   | | (RAG,   | | (py/ts/  |
    | (failover)    |  |  review,  | | vector) | |   sh)    |
    +-------+-------+  |   seal    | +----+----+ +----------+
            |          +-----------+     |
            |                            |
            v                            v
    +---------------+            +-----------------+
    | Provider CLI  |            |   .loki/ state  |
    | (model calls) |            | session, queue, |
    +---------------+            | checkpoints,    |
                                 | memory, findings|
                                 | (system bus)    |
                                 +-----------------+
```

All long-lived coordination flows through `.loki/` on the filesystem. The three
entry surfaces (CLI, MCP, REST API) and the dashboard all read and write the
same state, which is what makes runs resumable and independently verifiable.

## Data Flow

A representative end-to-end flow:

1. **Entry.** `loki start ./prd.md` (`bin/loki`, which asks `autonomy/route.sh`
   for the route) runs the Loki 10 engine (`loki-ts/src/engine10/supervisor.ts`).
   `--engine legacy` is refused with one line; a PRD of any size runs, one over
   100000 bytes handed over as its file.
2. **Intake and plan.** The engine reads the task (a goal, a PRD or an issue),
   writes its acceptance lines and sizes the work.
3. **Implement.** A provider session (`loki-ts/src/runner/providers.ts`) makes
   the change: Claude Code with subagents and MCP, or opencode.
4. **Verify and prove.** The repository's own checks run, and the change's own
   proof is run against the old and the new code.
5. **Review.** Reviewer sessions read the diff; open findings hold the label.
6. **Seal and deliver.** The run seals a signed receipt and opens a pull
   request (`--no-pr` keeps it local).
7. **Persistence and events.** Every stage writes `.loki/runs/<run id>/events.jsonl`;
   the Hub (`loki control`) reads those runs.

Crash recovery and resume work because every meaningful step lands in `.loki/`.
A killed run can be resumed from its last checkpoint; durable-state mode
(`LOKI_DURABLE_STATE=1`) extends this to run-to-completion k8s Jobs with
crash-resume and an exit-code contract.

## Directory Structure

```
autonomy/                  Bash CLI and shared shell helpers
  loki                     CLI: command dispatch, ~100 cmd_ functions
  app-runner.sh            Builds, runs, and health-checks the generated app
  hooks/                   Lifecycle hooks (quality gate, healing, episode store)
  lib/                     Shared helpers: proof generation/verify, crash
                           capture/redact, launch-kit, secure-scan, trust metrics,
                           wiki generation, MCP config

loki-ts/                   Default Bun/TypeScript runtime
  src/cli.ts               TS CLI entry
  src/runner/              Session runners and run state: providers, state,
                           checkpoint
  src/council/             Voter agents and finding schema
  src/providers/           Provider flag/config helpers (claude, mcp config)
  src/commands/            Subcommands: doctor, status, memory, trust, wiki, ...
  src/metrics/             Efficiency and reward metrics

providers/                 Provider configs (shell-sourceable)
  claude.sh                Claude Code - Tier 1 (full features)
  opencode.sh              opencode - model-agnostic (OpenRouter, sequential)
  loader.sh / models.sh    Provider loader and model registry
  model_catalog.json       Model catalog (probed)

memory/                    Memory system (Python package, ~19 modules)
  engine.py                Memory orchestrator
  schemas.py / storage.py  Pydantic schemas; file-based backend
  retrieval.py             Task-aware retrieval
  consolidation.py         Episodic-to-semantic pipeline
  embeddings.py            Vector embeddings (optional)
  vector_index.py          Vector search index
  cross_project.py         Cross-project knowledge transfer
  knowledge_graph.py       Knowledge graph over memories
  layers/                  Progressive-disclosure loading

mcp/                       Model Context Protocol server
  server.py                MCP server (tools + resources + prompts)
  magic_tools.py / managed_tools.py  Tool registries
  lsp_proxy.py             LSP proxy (references, definitions, symbols)

dashboard/                 Python library modules the CLI imports (registry, releases,
                           migrate, rigour scan); audit.py only verifies audit logs
                           older installs wrote (the FastAPI server was removed)
packages/control-plane/    Control Plane: browser UI and service (Bun)

api/                       REST API (TypeScript/Deno-style)
  server.ts / mod.ts       Server entry and module map
  routes/                  events, health, learning, memory, sessions, tasks
  services/                cli-bridge, event-bus, learning-collector, state-*
  middleware/              auth, cors, error, timing

events/                    Unified event bus (py + ts + sh emitter)

skills/                    On-demand skill modules (progressive disclosure)
  quality-gates.md         What a Loki 10 run checks, what decides the label
  healing.md / testing.md / production.md / providers.md / agents.md / ...

references/                Detailed documentation (~24 files): research patterns,
                           agent types, SDLC phases, deployment, MCP, memory

templates/                 21 PRD templates (saas, cli, discord-bot, ...)
agents/                    Agent registry: types.json, hub install, managed registry
benchmarks/                benchmark harnesses
plugins/                   Claude Code plugin packaging
.github/workflows/         release.yml, converge-dist-tags.yml
                           (distribution only; tests run locally)
SKILL.md                   Slim core skill (progressive disclosure entry)
CLAUDE.md                  Project + agent operating instructions
VERSION / package.json     Single source of version truth
docker/                            Container distribution (Dockerfiles, compose)
```

## Key Design Decisions

- **Verified completion as the product, not a feature.** The Evidence Receipt
  splits deterministic *facts* (diff, test/build exit codes, gate verdicts) from
  AI *assessments* (review and judge notes) and computes the green/amber/red headline
  from facts alone. This is a deliberate stance against transcript-narrated
  "done." It guarantees a "complete" verdict is independently re-checkable, not a
  promise.

- **Filesystem state bus over in-process coupling.** Coordination through
  `.loki/` files (rather than shared memory or a message broker) buys
  inspectability, crash-resume, and the ability for three independent entry
  surfaces (CLI, MCP, REST) plus the dashboard to observe and drive the same run.

- **Provider tiering with graceful degradation.** Provider capability is encoded
  as tiers (full -> reduced -> sequential) instead of hard requirements. A weaker
  provider loses parallelism and the Task tool but still completes the workflow,
  preserving "no vendor lock-in" as a real property.

- **Model-tier selection by task, not by knob.** Opus is reserved for planning
  and architecture, Sonnet for implementation, Haiku for cheap parallel work.
  The tier is auto-selected from task signals; explicit knobs exist only as
  opt-out escape hatches.

- **Review can only lower the label.** The cross-review reads the committed
  diff read-only; a BLOCK caps the label at PARTIAL and a FLAG's reasons go on
  the receipt's NOT PROVEN list. No review can raise a label, so a
  confident-but-wrong reviewer cannot ship a change.

- **Progressive disclosure of instructions.** A slim `SKILL.md` plus on-demand
  `skills/` modules and `references/` keeps the orchestrator's working context
  focused, loading deep documentation only when a task requires it.

- **Memory as a cross-project asset.** Episodic, semantic, and procedural memory
  with optional vector search and RAG injection means lessons learned on one
  build surface on the next, with token-economics tracking to keep retrieval
  cheap.

## Technology Choices

- **Bun + TypeScript** for the default runtime (`loki-ts/`). Fast startup, a
  single bundled binary path, and strong typing for the orchestration core.
- **Bash** for the CLI (`autonomy/loki`, `bin/loki`) and shared shell helpers.
- **Python** for the memory system, the MCP server, the dashboard backend, and
  numerous lib helpers (proof generation/verification, crash capture/redaction,
  secure scanning, wiki generation). Chosen for its data and ML ecosystem
  (Pydantic schemas, optional sentence-transformers embeddings, FastAPI).
- **FastAPI** for the dashboard control plane and web surface, with a WebSocket
  event stream for live run telemetry.
- **Vite + Playwright** for the Control Plane UI (`packages/control-plane/ui`): a
  lightweight build and end-to-end browser tests.
- **Model Context Protocol (MCP)** as a first-class integration surface
  (`mcp/server.py`): tools, resources, and prompts, plus an LSP proxy for
  code intelligence (references, definitions, symbols).
- **Provider CLIs** (Claude Code, opencode) and the Anthropic Agent SDK as the model
  execution layer, abstracted behind shell-sourceable provider configs and the
  TS providers module.
- **Docker / Docker Compose** for distribution and for the multi-service,
  12-factor stacks Loki generates (web + database + cache with healthchecks).
- **GitHub Actions** (`.github/workflows/`): distribution only, `release.yml`
  (multi-channel release) and `converge-dist-tags.yml`. The hermetic tests
  (`scripts/local-ci.sh`) run locally.

---

For deeper detail, see `SKILL.md` (core skill), `skills/quality-gates.md` (what
a Loki 10 run checks and what decides the label), and the `references/` directory.
