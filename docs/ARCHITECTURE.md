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
  including OpenRouter), with failover: an agent on another host takes over only
  after a person says yes to that host. Feature richness degrades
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
   NOT PROVEN; a review can only lower the label.
5. **Close (the "C").** Before seal, open items are judged and the ones marked
   fix get a fix round (`machine.ts` closeOpenItems, when `LOKI_VERIFIED=1` or
   the judge is on). What still holds the label is listed in
   `.loki/review/HANDOFF.md`.
6. **Seal.** `stages/seal.ts` labels the run VERIFIED only when every check
   passed, an agent-independent check ran and passed, and nothing is open;
   otherwise NOT PROVEN or FAILED. It writes and signs the receipt.
7. **Deliver.** The output is a Git repository with source, tests and configs,
   the run's event log (`.loki/runs/<id>/events.jsonl`), and a re-checkable
   Evidence Receipt.

The orchestration logic lives in one implementation, the Loki 10 engine
(`loki-ts/src/engine10/`), reached through `bin/loki` and `autonomy/route.sh`.
The previous Bash loop (`run.sh`) was removed.

## Component Diagram

```
                            +------------------------------+
                            |   User / CI / MCP client     |
                            |  spec: PRD | issue | OpenAPI |
                            +---------------+--------------+
                                            |
                    +-----------------------+-----------------------+
                    |                       |                       |
              loki CLI                 MCP server               Hub API
          (autonomy/loki)           (loki-ts/src/mcp)   (packages/control-plane)
                    |                       |                       |
                    +-----------+-----------+-----------+-----------+
                                |                       |
                                v                       v
                   +---------------------------+   +-------------------+
                   |     Orchestration Engine  |   |    Dashboard      |
                   |                           |   | (the Hub:         |
                   |  loki-ts/src/engine10     |   |  packages/        |
                   |                           |   |  control-plane)   |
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

loki-ts/src/mcp/           Model Context Protocol server (TypeScript; `loki mcp`)
  server.ts                MCP server (tools + resources + prompts)
  tools_*.ts               Tool groups (memory, project, runs, code, magic, control plane)
  lsp.ts                   LSP proxy (references, definitions, symbols; `loki mcp lsp`)

autonomy/lib/              project_registry.py (the project list the CLI writes) and
                           audit_verify.py (only verifies audit logs older installs
                           wrote); the dashboard folder is gone
packages/control-plane/    Control Plane: browser UI and service (Bun)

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

## Organisation Knowledge

`loki-ts/src/knowledge/` answers one kind of question across every repository a
person connects: where a symbol is defined, who refers to it, where a text
occurs, and what issues, tickets, documents and rules say about it. Loki does
not build a retrieval engine. It adopts two open parts and keeps only the
joins, the facts and the permissions.

**Service dependencies.** `loki knowledge sources --json`, the Hub's
`/v1/knowledge` response and the `knowledge_map` tool expose the same graph for
the permitted sources. `edges` links a caller or consumer to a provider and
identifies the declaration or observed trace. `unresolved` lists observations
that need review. A missing endpoint can be empty. When a configured file
cannot be read, the record names the checkout it belongs to. A zero line
number means no particular line could be identified.

The reader keeps package ecosystems apart and matches catalogue references
by kind, namespace and name. A short trace service name shared by two
repositories cannot select either one. Each distinct connected trace file
contributes evidence. Repeated calls in one file count once. The graph
describes the indexed sources and connected traces. Check `behind` and run
`loki knowledge sync <source>` before relying on a changed declaration.
Missing repositories and runtime-only interactions can leave gaps.

**The engine.** Code symbols and references come from SCIP indexers, one per
language, each writing the same open index format. Text search is built in: a SQLite FTS5 trigram index in the code
database, filled for the changed files only and asked in one query over every repository the asker may read (`knowledge/text_search.ts`). zoekt, a trigram
index for source code, answers instead when it is on the PATH; both sit behind one contract with a conformance check. Documents, tickets and facts use
full-text search in the Hub's own SQLite database. Measured on 2026-12-21, on
this repository (2,374 tracked files; 129,231 lines of TypeScript, 82,915 of
Python), on one Apple laptop, one process at a time:

| Part | Licence, read in its own repository | Languages | Index time, peak memory, index size | How it is queried | On one modest server |
|---|---|---|---|---|---|
| Built-in text index (SQLite FTS5, trigram) | SQLite, public domain | Any text, files up to 512 KB, binary files skipped | Measured on made-up repositories, below | One SQL query over all allowed repositories | Nothing to install |
| zoekt (`sourcegraph/zoekt`), optional | Apache-2.0 | Any text | 1.7 s, 342 MB, 102 MB for all 2,374 files | A command that prints JSON lines; 0.03 s once the index is in the file cache | Three static Go binaries; no server process is needed, a web server is optional |
| scip-typescript 0.6.2 | Apache-2.0 | TypeScript, JavaScript | 8.3 s, 1.07 GB, 41 MB for `loki-ts/` | An index file, read by Loki | A Node command; needs the repository's own dependencies installed |
| scip-python 0.6.8 | MIT | Python | 6.1 s, 376 MB, 0.7 MB for `mcp/` | The same index file | A Node command |
| scip-go | Apache-2.0 | Go | Not measured (no Go repository at hand) | The same index file | A Go binary |
| scip-java, scip-clang, scip-ruby, scip-dotnet | Apache-2.0 | Java, Kotlin and Scala; C and C++; Ruby; C# and Visual Basic | Not measured | The same index file | Run in the project's own build; give Loki the file with `--scip` |

**Why these.** Every licence above allows shipping, changing and selling. The
index format is one file with one schema, so a language is added by naming its
indexer, never by writing a parser. zoekt needs no service. The indexers are not bundled: they run when they are on
the PATH, and `loki knowledge sources` prints the one install command for each
that is missing. Without them the answer still comes, from the built-in text index, and says
that it is a text match and not a symbol index. The weak point is memory: the
TypeScript indexer holds a whole project, so a server that indexes large
TypeScript projects needs 2 GB free for it.

Question time with the built-in text index, from `benchmarks/results/knowledge-index-200.json` (`bun loki-ts/scripts/measure-index.ts --made 200`; 200 made-up
repositories in seven languages, no zoekt and no symbol indexer on the PATH, Apple M4 Pro, 14 cores, 24 GB). This is a stand-in on this machine, not the public
measurement: the public 200 and 1,000 repository runs are still owed. Before the change the same script on 60 made-up repositories gave a 95th percentile
of 4.3 s for a question (text 2.2 s, symbol 2.0 s, references 4.8 s), because git read one repository after the other.

| Kind of question | 95th percentile, measured by the script | 95th percentile, from the `took_ms` of the audit rows |
|---|---|---|
| text | 0.006 s | 0.001 s |
| symbol | 0.006 s | below 0.001 s |
| references | 0.007 s | 0.002 s |
| facts | 0.006 s | below 0.001 s |

Indexing one made-up repository took 0.41 to 0.44 s on average in each of the seven languages, including the Hub's own read; 200 took 84.6 s. A symbol
indexer that is not installed is printed as not measured, never as a time.

The same script on 1,000 made-up repositories, twice on the same machine (`benchmarks/results/knowledge-index-1000.json`, a stand-in again): a question had a
95th percentile of 0.019 s and 0.015 s, a push was answered from after 25.7 s and 24.2 s (95th percentile, 20 pushes), all 1,000 were indexed in 384.0 s
and 367.3 s, none of 20 planted old facts was served as current, and none of 12 askers without the right got an answer.

A sync of all of this repository, with both indexers and zoekt, took 33.5 s; a
reference question then took 0.09 s. The vector search in `tools/` is not part
of this layer and is off unless asked for (`--semantic`): nothing has shown that
it finds more.

**Facts and rights.** A fact is one row with a source, a date and a commit; it is
stale from the moment its file changes (`facts.ts`). Who can read a source is a
snapshot with a time to live (`access.ts`): the asker, and the account a run
acts as, must both be in it, and an old one refuses. `knowledge.ts` is the only
way in for the command line, the Hub's routes, its MCP service and a run's
brief, so each read is checked, marked and put on record in one place.

**Over the network.** A Hub on one machine answers that machine's owner. A Hub
other machines reach serves the same questions, at `/v1/knowledge` and over MCP
at `/v1/knowledge/mcp`, only with organisations on and once the asker's
organisation has a sign-in set up. The asker is a signed-in person with their
own token; a service token and the Hub's own token are refused. Each person
reads the tenant of their organisation and no other.

A checkout on the Hub's machine has no readers of its own, so nobody else reads
it until an admin says who: `loki knowledge share <name> --with org`, a team or
a person. A code host, a tracker or a document store says itself who may read
what; an admin says which account a person has there with `loki knowledge link`.
An engineer's agent uses it through `loki knowledge mcp`, with
`LOKI_CONTROL_URL` and their own `LOKI_CONTROL_TOKEN` set. Tested with two
made-up organisations; no team has used it over a network yet.

**Kept fresh by push events.** `loki knowledge add https://HOST/owner/repo`
makes a clone that Loki keeps for itself. After that, a push event says that the
repository moved, and the Hub reads it again in a process of its own:

- only that repository, and in it only what changed: an indexer runs when a file
  of its language changed, and only the rows of files whose symbols differ are
  written;
- until that read has ended, nothing known about the repository is served as
  current: its facts read stale and say why, and a run's brief leaves them out;
- a push that comes while an older one is being read waits its turn, and one that
  failed is tried again after ten minutes.

An event comes from the webhook receiver (`autonomy/trigger-server.py` passes
GitHub's `push` on when `LOKI_CONTROL_URL` is set), or from a step of the
repository's own pipeline. The token needs the role `intake`, which can say that
its organisation's repositories moved and read nothing:

```bash
curl -fsS -X POST "$LOKI_CONTROL_URL/v1/knowledge/push" -H "authorization: Bearer $LOKI_INTAKE" \
  -H 'content-type: application/json' -d '{"repo":"owner/repo","branch":"main","commit":"<full id>"}'
```

A push nobody told Loki about is found by asking. Every fifteen minutes the Hub
asks each repository it has not looked at in that time which commit its branch is
at, and reads the ones that moved, as if the push had been reported. A checkout a
person works in is compared with the commit it is at, and read again only when it
has no edits and holds what was read before; until then `loki knowledge sources`
says that it moved. Without a Hub, `loki knowledge index` does the same once and
`--watch` goes on. A host that does not answer is named beside its repositories.
The index is files on the machine of the Hub, so a second Hub needs its
own. With many repositories install the search index: without it git reads one
after the other for three seconds, and the answer says how many it reached.

The bars for a thousand public repositories were written down before any run, in
`benchmarks/predictions/knowledge-index-1000.json`, and `loki-ts/scripts/measure-index.ts`
measures against them. That measurement has not been run yet.

**A company that already runs a context product over MCP** does not need this
layer. Its server goes in `~/.claude/mcp.json`, which Loki already hands to every
Claude Code session of a run (`loki-ts/src/providers/mcp_config.ts`
`userMcpConfigPath`), with that product's own permissions.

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
  diff read-only; a BLOCK caps the label at NOT PROVEN and a FLAG's reasons go on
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
- **Python** for the memory system, the dashboard backend, and
  numerous lib helpers (proof generation/verification, crash capture/redaction,
  secure scanning, wiki generation). Chosen for its data and ML ecosystem
  (Pydantic schemas, optional sentence-transformers embeddings, FastAPI).
- **FastAPI** for the dashboard control plane and web surface, with a WebSocket
  event stream for live run telemetry.
- **Vite + Playwright** for the Control Plane UI (`packages/control-plane/ui`): a
  lightweight build and end-to-end browser tests.
- **Model Context Protocol (MCP)** as a first-class integration surface
  (`loki-ts/src/mcp`, `loki mcp`): tools, resources, and prompts, plus an LSP proxy (`loki mcp lsp`) for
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
