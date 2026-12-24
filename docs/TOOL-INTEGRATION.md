# Loki Mode Tool Integration

This document shows how all Loki Mode tools work together to create a unified autonomous development experience.

## Tool Overview

| Tool | Entry Point | Purpose | Communication |
|------|-------------|---------|---------------|
| **CLI** | `loki` | User interface for all operations | File-based state |
| **Hub API** | `loki control serve` (`loki api start`) | Runs, start, stop, events, metrics (the Control Plane) | HTTP `/v1/*` |
| **MCP** | Claude tools | Claude Code integration | STDIO/MCP protocol |
| **SKILL** | SKILL.md | Autonomy rules and behavior | File reads |
| **Memory** | `loki memory`, the MCP memory tools | Cross-session learning | File storage |
| **Events** | `events/` | Cross-tool communication | File pub/sub |

## Data Flow Architecture

```
                    +-----------------+
                    |     User        |
                    +--------+--------+
                             |
         +-------------------+-------------------+
         |         |         |         |         |
         v         v         v         v         v
     +------+  +------+  +------+  +------+  +------+
     | CLI  |  | Hub  |  | API  |  | MCP  |  |SKILL |
     +--+---+  +--+---+  +--+---+  +--+---+  +--+---+
        |         |         |         |         |
        |         +---------+---------+---------+
        |                   |
        v                   v
    +---+---+         +-----+-----+
    |engine |         | Event Bus |
    +---+---+         +-----+-----+
        |                   |
        +-------------------+
                |
        +-------+-------+
        |               |
        v               v
    +---+---+     +-----+-----+
    | State |     |  Memory   |
    +-------+     +-----------+
        |               |
        +-------+-------+
                |
                v
           +----+----+
           | .loki/  |
           +---------+
```

## Integration Points

### 1. CLI -> Everything

The CLI (`autonomy/loki`) is the primary entry point and can:

```bash
# Start autonomous execution (runs the Loki 10 engine)
loki start ./prd.md

# Control session (triggers Events)
loki pause
loki resume
loki stop

# Access memory directly
loki memory list
loki memory search "authentication"

# Start or reuse the Control Plane, the one dashboard and API server (port 47821 by default)
loki api start

# View the Control Plane UI
loki dashboard open
```

### 2. Hub API -> runs

The Control Plane (`loki control serve`, also started by `loki dashboard` and
`loki api start`) serves the HTTP API under `/v1/*`: runs and their events,
`POST /v1/start` to start a run, stop and steer, `/v1/audit` and `/v1/metrics`.
See docs/control-plane-migration.md. The older Deno API server (`api/`,
`serve.sh`) was removed: nothing started it, and the Hub covers what
it offered.

### 4. MCP -> State

MCP Server exposes Loki Mode capabilities to Claude Code:

```python
# Claude calls this tool
@mcp.tool()
async def loki_state_get() -> str:
    # Reads the newest run (.loki/runs/<id>/events.jsonl)
    return json.dumps(state)
```

**Tools Available to Claude:**
- `loki_task_queue_list` - View tasks
- `loki_state_get` - The newest run (stage, verdict, times)

### 5. Event Bus -> All Tools

The Event Bus enables real-time communication:

```python
# CLI emits event
bus.emit_simple(EventType.SESSION, EventSource.CLI, 'start', provider='claude')

# API receives it
for event in bus.subscribe(types=[EventType.SESSION]):
    broadcast_to_sse_clients(event)

# VS Code sees it via SSE
eventSource.onmessage = (e) => updateUI(JSON.parse(e.data))
```

**Event Flow Example:**

1. User runs `loki start ./prd.md`
2. CLI emits `session:start` event
3. API server picks up event, broadcasts via SSE
4. VS Code extension receives SSE, updates status bar
5. Dashboard receives SSE, adds session to list
6. MCP can query state to see session is active

### 6. Memory -> Every Session

What Loki remembers about a repository is the folder `.loki-knowledge/` in the checkout, small Markdown files a session reads and searches like any other file (`skills/memory.md`). A session leaves a note there; a person reads, corrects and deletes the files in the Hub, on the Knowledge tab of a repository.

## State File Ownership

| File | Primary Writer | Readers |
|------|---------------|---------|
| `.loki/queue/*.json` | SKILL | All |
| `.loki/CONTINUITY.md` | SKILL | SKILL, MCP |
| `.loki-knowledge/*` | Loki; a session under `notes/` | Every session, Hub |
| `.loki/events/*` | Event Bus | All |

## Synergy Examples

## Configuration Files

| File | Purpose | Used By |
|------|---------|---------|
| `.mcp.json` | MCP server config | Claude Code |
| `.claude/settings.json` | Hook configuration | Claude Code |
| `.loki/config/` | Provider settings | CLI |

---

*Document Version: 1.1*
*Last Updated: 2026-02-06*
