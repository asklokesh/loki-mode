# Loki Mode - OpenClaw Integration

Run Loki Mode autonomous SDLC sessions from any OpenClaw channel (Slack, Discord, Teams, web).

## Status

This integration is a skill package plus a bridge skeleton. It is not a Loki CLI feature.

An earlier doc described an OpenClaw coordination protocol that was never implemented and has been removed. None of these exist in the source (`autonomy/` and `loki-ts/src/` contain no OpenClaw command or flag):

- an OpenClaw subcommand in the `loki` CLI dispatch
- `/api/openclaw/*` REST endpoints in the dashboard
- `LOKI_OPENCLAW_*` environment variables
- a `.loki/config.yaml` `openclaw:` block
- `loki_openclaw_*` Prometheus metrics

What does exist: the skill package in this directory (the agent calls the ordinary `loki start` and `loki status --json`) and the bridge skeleton in `bridge/` (see Phase 2 below). The bridge has no WebSocket client yet and prints mapped events to stdout. Run it directly, not through `loki`.

For real multi-agent coordination today, use implemented surfaces:

- The MCP server (`loki mcp`) exposes Loki's tools to any MCP client.
- `.loki/runs/<run-id>/events.jsonl` is a run's event log; anything that can tail a JSONL file can consume it. The bridge does not read it: it polls `.loki/events/pending/` and `.loki/dashboard-state.json`.
- `loki status --json` is the supported programmatic status surface.

## Installation

1. Install Loki Mode CLI:
   ```bash
   npm install -g loki-mode
   # or
   brew install asklokesh/tap/loki-mode
   ```

2. Copy skill to OpenClaw workspace:
   ```bash
   cp -r integrations/openclaw/ ~/.openclaw/workspace/skills/loki-mode-openclaw/
   ```

3. Configure API keys in the OpenClaw environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_API_KEY).

## Usage

From any connected channel, the agent will invoke Loki Mode when:
- You ask it to "build" or "implement" something from a PRD
- You say "loki mode" with a project reference
- You provide requirements for autonomous development

## Architecture

```
Channel (Slack/Discord/Web)
    |
    v
OpenClaw Gateway --> Agent routes to loki-mode-openclaw skill
    |
    v
loki start --detach <prd>  (background process)
    |
    v
Poll loop: loki status --json (every 30s)
    |
    v
Progress messages back to channel
```

## Helper Scripts

Two helper scripts are provided in `scripts/` for structured status polling and formatting:

- `poll-status.sh [workdir]` -- Calls `loki status --json` and prints its JSON object, or an error object if the command fails.
- `format-progress.sh` -- Reads the JSON output from `poll-status.sh` via stdin and produces a human-readable multi-line progress message suitable for channel posting.

Example pipeline:
```bash
./scripts/poll-status.sh /path/to/project | ./scripts/format-progress.sh
```

## Configuration

| Env Var | Description | Default |
|---------|-------------|---------|
| LOKI_PROVIDER | AI provider (claude/opencode) | claude |
| LOKI_BUDGET_LIMIT | Cost limit in USD | unlimited |
| LOKI_COMPLEXITY | Force complexity tier (simple/standard/complex) | auto |
| LOKI_DASHBOARD_PORT | Dashboard HTTP port (Docker) | 47822 |

## Phase 2: Bridge Daemon (Foundation)

The bridge daemon watches Loki's `.loki/` flat-file events in real time and translates them into OpenClaw gateway messages. This replaces the polling-based approach (Phase 1) with event-driven communication.

### What exists now

| Component | Path | Status |
|-----------|------|--------|
| Event schema mapping | `bridge/schema_map.py` | Implemented -- maps 15 Loki event types to OpenClaw `sessions_send` messages |
| File watcher | `bridge/watcher.py` | Implemented -- polls `events/pending/` and `dashboard-state.json` |
| CLI entry point | `bridge/__main__.py` | Implemented -- prints mapped events as JSON to stdout |

### Running the bridge (stdout mode)

```bash
# From the project root where .loki/ exists
python -m integrations.openclaw.bridge --loki-dir .loki

# With custom poll interval
python -m integrations.openclaw.bridge --loki-dir .loki --poll-interval 0.5

# The --gateway flag is accepted but not yet functional
python -m integrations.openclaw.bridge --loki-dir .loki --gateway ws://127.0.0.1:18789
```

Events are printed to stdout as JSON, one per line:
```json
{"method": "sessions_send", "params": {"message": "Loki Mode started. Provider: claude. PRD: my-app.md", "source": "loki-bridge", "event_type": "session.start", "timestamp": "2026-02-12T00:00:00Z", "loki_event_id": "a1b2c3d4"}}
```

### What is NOT yet implemented

- **WebSocket gateway client** -- the `--gateway` flag is parsed but the actual WebSocket connection to OpenClaw is not built yet. Events go to stdout only.
- **Reconnection logic** -- automatic reconnect on gateway disconnect.
- **Event filtering** -- ability to select which event types to forward.
- **Authentication** -- token-based auth for the OpenClaw gateway.
- **Backpressure** -- buffering when the gateway is slow or unavailable.
- **Async I/O** -- the watcher uses synchronous polling; a future version may use asyncio or inotify/kqueue for lower latency.
- **Two-way communication** -- sending OpenClaw commands back to Loki (pause, stop, etc.).

### Event schema mapping

The bridge normalizes two Loki event formats into a canonical dot-notation key:

1. **Individual JSON files** (`events/pending/*.json` from `events/emit.sh`): `type` + `payload.action` -> `"session.start"`
2. **JSONL entries** (`events.jsonl` from `emit_event_json`): underscore-compound `type` -> `"session_start"` -> `"session.start"`

Currently mapped event types: `session.start`, `session.stop`, `session.end`, `phase.change`, `iteration.start`, `iteration.complete`, `task.complete`, `error.failed`, `council.vote`, `council.verdict`, `budget.exceeded`, `budget.warning`, `code_review.start`, `code_review.complete`, `watchdog.alert`.

---

## Status JSON Schema

`poll-status.sh` returns the `loki status --json` object unchanged. The fields `format-progress.sh` reads:

| Field | Type | Description |
|-------|------|-------------|
| run_id | string/null | Run id; null means no run is recorded |
| state | string/null | received, prepared, planned, executing, validating, ready_to_ship, delivering, observing, completed, waiting_for_input, budget_stopped, failed, cancelled, stalled |
| stage | string/null | Stage now running |
| blockers | array | Blocker strings |
| elapsed_s | number/null | Seconds since the run started |
| usd_so_far | number/null | Measured USD; null means not measured |
| outcome | string/null | The run's verdict or what it is doing |
| result | object | Present once the run has ended: `label`, `next.say` |
| pr_url | string/null | Pull request URL |

A completed run is not necessarily verified; read `result.label` or `outcome`.
