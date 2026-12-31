# Loki Mode Components

This document maps the major components of the loki-mode codebase: each one's
purpose, key files, public interface, and dependencies on other components.

Loki Mode is an autonomous spec-to-product system. It takes a spec (PRD, GitHub
issue, OpenAPI/JSON/YAML, or one-line brief) to a deployed product through the
RARV-C closure loop (Reason - Act - Reflect - Verify - Close), with verify
checks, proof, cross-review and a seal deciding the label. It runs on Claude Code (CLI or Anthropic Agent SDK) and opencode (any model, including OpenRouter).

## Component Map

| Component | Language | Role |
|---|---|---|
| `autonomy/` | Bash + Python | Bash CLI, start routing and shared helpers |
| `loki-ts/` | TypeScript (Bun) | Modern runner: CLI, runner, council, providers, metrics |
| `providers/` | Bash + Python | Multi-provider config and model registry |
| `packages/control-plane/` | TypeScript | Control Plane (browser UI and service) |
| `loki-ts/src/mcp/` | TypeScript | MCP server (`loki mcp`: tools, resources, prompts) and the language-server proxy (`loki mcp lsp`) |
| `events/` | Bash | Event files |
| `agents/` | Python + JSON | Agent type registry and hub install |
| `skills/` | Markdown | On-demand skill modules (progressive disclosure) |
| `references/` | Markdown | Detailed documentation |
| `templates/` | Markdown | PRD templates per project archetype |
| `benchmarks/` | Python | Seeded-defect corpus behind the receipt |
| `plugins/` | JSON + Markdown | Claude Code plugin packaging |

---

## autonomy/

The Bash CLI and shell helpers. It keeps the commands that have not moved to
TypeScript, such as healing; runs go to the Loki 10 engine.

**Purpose:** Command dispatch and support scripts around the engine.

**Key files:**
- `loki` - Bash CLI (~15K lines, ~80 `cmd_` functions, dispatch in `main()`).
- `route.sh` - The one route decision for `loki start`, `loki quick` and `loki "<task>"` (the Loki 10 engine; the previous bash loop, `run.sh`, was removed).
- `app-runner.sh` - Manages the generated app's run/healthcheck lifecycle.
- `crash.sh`, `grill.sh`, `docker-run.sh` - Crash capture, spec interrogation
  and containerized runs.
- `hooks/` - Lifecycle hooks: `migration-hooks.sh` (healing safety gates),
  `validate-bash.sh`, `child-cap.sh`.
- `lib/` - Helper library: proof redaction (`proof_redact.py`), crash redaction (`crash_capture.py`, `crash_redact.py`),
  claude flags and MCP config.
- `issue-providers.sh` - Issue fetching and normalization (GitHub, Sentry and others).
- `CONSTITUTION.md` - Behavioral constitution for the autonomous agent.

**Public interface:**
- CLI commands: `loki start`, `loki verify`, `loki spec`, `loki grill`,
  `loki heal` / `loki modernize heal`, `loki preview` / `loki dashboard open`,
  `loki deploy`, `loki docker`, `loki mcp`, `loki memory`, `loki plan`,
  `loki quickstart`, `loki demo`, `loki status`, `loki stop`, `loki doctor`.
- `.loki/` filesystem state files (session, queue, memory, checkpoints,
  findings, healing artifacts) that all other components read and write.

**Dependencies:**
- `providers/` for provider-aware invocation and model selection.
- `events/` for event emission.
- `loki-ts/` as the default modern runner (`LOKI_LEGACY_BASH=1`
  sends the commands bash still answers to bash).

---

## loki-ts/

The modern Bun/TypeScript runner. Default execution path, holding the Loki 10
engine (`src/engine10/`).

**Purpose:** Fast, typed implementation of the runner, CLI, council,
provider abstraction, and metrics.

**Key files:**
- `src/cli.ts` - CLI entry.
- `src/version.ts` - Version reporting.
- `src/runner/` - Provider invocation, budget, state and the attempts runner used by the Loki 10 engine.
- `src/runner/providers.ts` - Provider abstraction; failover is in `src/runner/provider_failover.ts`, and a new host waits for a person's yes.
- `src/runner/retry_class.ts` - Failure classification (v8.0.0). Separates transient failures from positively-identified permanent ones; unrecognized failures stay transient.
- `src/council/` - Reviewer finding schema and custom council/reviewer role agents.
- `src/commands/` - Command implementations.
- `src/metrics/` - `loki improve`, run comparison and the scorecard.
- `src/util/` - Shared utilities.

**Public interface:**
- The `loki` binary behavior (with `bin/loki` and the bash CLI).
- Provider invocation contract consumed by the orchestration layer.

**Dependencies:**
- `providers/` (shared model catalog and provider semantics).
- `.loki/` state (shared with the bash CLI).

---

## providers/

Multi-provider support. Shell-sourceable provider configs and a model registry
shared by both the bash route and loki-ts.

**Purpose:** Abstract over Claude Code and opencode.

**Key files:**
- `claude.sh` - Claude Code (Tier 1: full features).
- `opencode.sh` - opencode (model-agnostic, sequential; OpenRouter via `OPENROUTER_API_KEY`).
- Non-Claude engine10 sessions run under `loki-ts/src/providers/provider_guard.ts` (timeout, budget stop, post-iteration diff scan with revert).
- `loader.sh` - Provider loader utility.
- `models.sh`, `model_catalog.json` - Model name registry and catalog.

Note: cline and aider were removed; selecting one exits 2 with a
one-line migration message (`loki_removed_provider_message` in `loader.sh`).

**Public interface:**
- `--provider <name>` flag, `LOKI_PROVIDER` env var.
- Sourceable shell functions.

**Dependencies:**
- Consumed by `autonomy/` and `loki-ts/src/runner/providers.ts`.

---

## packages/control-plane/

The Control Plane (the Hub): a Bun service and browser UI for runs.

**Purpose:** Visualize and control autonomous runs from the browser.

**Key files:**
- `src/server/` - HTTP service and `/v1/*` routes, including a server-sent event stream.
- `src/db/` - Persistence.
- `src/shipper/` - Sends run data to the Hub.
- `ui/` - React and Vite browser UI.

**Public interface:**
- `/v1/*` HTTP endpoints, `/health` and `/ready`.
- Served by `loki control serve`, also started by `loki dashboard` and `loki api start`.

**Dependencies:**
- `.loki/` run records.

---

## Removed: legacy dashboard UI

The legacy browser UI source and its bundle were deleted in CPE-24. The browser UI is the Control Plane (`packages/control-plane`). The classic API server that remained was removed too (#677); the Control Plane answers `/v1/*` only.

---

## loki-ts/src/mcp/

The Model Context Protocol server, TypeScript, started by `loki mcp`. Exposes Loki
capabilities (project state, runs, code search, Control Plane data) to MCP
clients. The full tool list is `docs/dev/mcp-capabilities.md`.

**Purpose:** Make Loki's tools and search available over MCP. The former memory
tools are removed; their names remain and answer with one line naming `.loki-knowledge/`.

**Key files:**
- `server.ts` - the server (up to 41 tools, 2 resources, 2 prompts), stdio and loopback HTTP. Pull request verification requires writable stdio outside agent seats.
- `contract.ts` - the result contract and path containment every tool runs under.
- `registry.ts` - the one tool list; `server.json` carries the same names.
- `tools_project.ts`, `tools_run.ts`, `tools_code.ts`, `tools_magic.ts` - project state, runs
  and receipts, code search and graph query, Magic Modules.
- `tools_cp.ts` - Read-only Control Plane data tools (`cp_*`, GET only; the Hub URL
  and token come from the server's env and are never returned).
- `lsp.ts`, `lsp_server.ts` - the language-server proxy (`loki mcp lsp`).
- `telemetry.ts` - the tool-call event and learning signals each call leaves behind.

**Public interface:**
- MCP tools, resources, and prompts. Launched via `loki mcp`; registered in a client with `loki mcp install`.

**Dependencies:**
- `bun` (the server is part of the `loki` bundle; nothing else to install).
- On-PATH language servers for the LSP proxy.

---

## events/

**Purpose:** Decouple components via a shared event stream.

**Key files:**
- `emit.sh` - Bash helper for emitting events.

**Dependencies:**
- Consumed by `autonomy/`.

---

## agents/

The agent type registry and installation tooling.

**Purpose:** Define the specialized agent roles the orchestrator adopts per
phase.

**Key files:**
- `agents/types.json` - Agent type definitions (agent types across 8 domains).
- `hub_install.py` - Agent hub install.

**Public interface:**
- Agent type definitions consumed during prompt construction.

**Dependencies:**
- Consumed by `autonomy/` (prompt building) and `loki-ts/`.

---

## skills/

On-demand skill modules following the progressive-disclosure architecture
(v3.0). Loaded selectively by the orchestrator.

**Purpose:** Provide modular operational knowledge without bloating the core
skill file.

**Key files:**
- `quality-gates.md` - What a Loki 10 run checks (verify, proof road,
  cross-review, seal, deep verify) and what decides the label.
- `model-selection.md`, `providers.md`, `healing.md`, `testing.md`,
  `production.md`, `troubleshooting.md`, `agents.md`, `artifacts.md`,
  `patterns-advanced.md`, `parallel-workflows.md`, `github-integration.md`,
  `memory.md`, `documentation.md`, `compound-learning.md`,
  `magic-modules.md`, `mirofish-integration.md`.

**Dependencies:**
- Referenced by `SKILL.md` and read at runtime by the orchestrator.

---

## references/

Detailed reference documentation backing the slim skill modules.

**Purpose:** Deep-dive docs for patterns, research foundations, and subsystems.

**Key files:**
- `core-workflow.md`, `sdlc-phases.md`, `task-queue.md`, `deployment.md`.
- `legacy-healing-patterns.md`, `quality-control.md`, `confidence-routing.md`.
- `memory-system.md`, `mcp-integration.md`.
- `openai-patterns.md`, `lab-research-patterns.md`, `advanced-patterns.md`,
  `tool-orchestration.md`, `agent-types.md`,
  `cursor-learnings.md`, `prompt-repetition.md`, `business-ops.md`,
  `invariant-checks.md`, `magic-modules-patterns.md`,
  `magic-rarv-integration.md`.

**Dependencies:**
- Linked from `skills/` and `CLAUDE.md`.

---

## templates/

PRD templates per project archetype. Used to bootstrap specs.

**Purpose:** Give users a starting PRD shaped to their project type.

**Key files:**
- One template per archetype: `saas-starter.md`, `cli-tool.md`,
  `discord-bot.md`, `slack-bot.md`, `rest-api.md`, `rest-api-auth.md`,
  `api-only.md`, `microservice.md`, `e-commerce.md`, `blog-platform.md`,
  `ai-chatbot.md`, `chrome-extension.md`, `mobile-app.md`, `game.md`,
  `data-pipeline.md`, `web-scraper.md`, `dashboard.md`, `npm-library.md`,
  `static-landing-page.md`, `simple-todo-app.md`, `full-stack-demo.md`.
- `clusters/` - Grouped template clusters.

**Dependencies:**
- Consumed by `loki quickstart` and `loki start`.

---

## benchmarks/

The seeded-defect corpus the signed receipt cites.

**Purpose:** `benchmarks/seeded-defects/` holds the cases, `manifest.json` (its sha256 is the corpus version in a receipt) and `results/*.json` that `loki-ts/src/util/run_outputs.ts` reads to fill the receipt's `seeded_corpus` block.

**Key files:**
- `seeded-defects/manifest.json`, `seeded-defects/results/` - Read at run time.
- `seeded-defects/cases/`, `generate.py`, `measure.py` - The corpus and how it is built and measured.

---

## plugins/

Claude Code plugin packaging and marketplace metadata.

**Purpose:** Distribute Loki Mode as a Claude Code plugin.

**Key files:**
- `loki-mode/.claude-plugin/plugin.json` - Plugin manifest (version pinned to
  `VERSION`).
- `.claude-plugin/marketplace.json` (repo root) - Marketplace entry.

**Dependencies:**
- Ships slash commands, hooks, scripts and an MCP server entry.

---

## Cross-cutting state: `.loki/`

Not a source directory, but the integration substrate. The orchestrator,
Control Plane and MCP server all communicate through filesystem
state under `.loki/` (session, queue, runs, checkpoints, findings, metrics,
healing artifacts, verify evidence). The bash CLI and loki-ts share this
file-based contract.
