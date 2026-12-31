# Dashboard

> Removed engine: this page documents the legacy engine (`run.sh`), which was removed after 11.231.0. The Overview, Design and Dashboard Views sections describe the removed classic dashboard and are kept as history only. The commands, settings and API sections describe the current Control Plane. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Web-based dashboard for monitoring and managing Loki Mode sessions.

---

## Overview

The Loki Mode dashboard features a dark Vercel/Linear-inspired design with purple accents and provides:

- Real-time session monitoring with overview cards
- Sidebar navigation for all views
- Kanban-style task management
- Cross-project learnings view
- Log streaming with filtering
- Agent management (pause, resume, kill)
- Prometheus/OpenMetrics endpoint for monitoring systems
- TLS/HTTPS encrypted connections

---

## Starting the Dashboard

```bash
# Start dashboard server
loki dashboard start

# With custom port
loki dashboard start --port 8080

# Open in browser
loki dashboard open
```

Default URL: `http://127.0.0.1:47821`

The Control Plane (`loki dashboard` with no flags, port 47821) also comes up with `loki start`, restarts itself after a crash, and stays down after `loki dashboard stop` until the next `loki start`. Its Settings page has Restart and Stop. This browser stays signed in in every tab and after a restart. `loki dashboard share` opens the Hub to your network (a sign-in page at a second address, `share off` closes it), `loki dashboard service install` keeps it running all the time, `loki dashboard connect ADDRESS` makes a computer use a shared Hub, and `loki dashboard link` prints a new one-time owner link. See [docs/DEPLOYMENT.md](https://github.com/asklokesh/loki-mode/blob/main/docs/DEPLOYMENT.md#the-hub-as-a-service). See [docs/control-plane-migration.md](https://github.com/asklokesh/loki-mode/blob/main/docs/control-plane-migration.md).

---

## Design

The dashboard uses a dark theme inspired by Vercel and Linear:

- Dark background (`#0a0a0b`) with subtle borders (`#1a1a2e`)
- Purple accent color (`#7c3aed`) for active states and highlights
- Sidebar navigation on the left for all views
- Overview cards at the top showing session state, phase, iteration count, and agent status
- Responsive layout that works on desktop and tablet screens

---

## Dashboard Views

### Overview

Top-level overview with status cards:

| Card | Description |
|------|-------------|
| Session Status | Running, paused, stopped with color indicator |
| Current Phase | Active SDLC phase |
| Iteration | Current iteration number |
| Agents | Active agent count |

### Task Queue

Visual task management:

| Column | Description |
|--------|-------------|
| Pending | Tasks waiting to execute |
| In Progress | Active tasks |
| Done | Completed tasks |

### Logs

Real-time log streaming with filtering options.

### Memory / Learnings

Browse cross-project learnings:

- Filter by type (patterns, mistakes, successes)
- Search learnings
- View statistics

### Context Window (v5.40.0)

Real-time context window monitoring with three tabs:

| Tab | Description |
|-----|-------------|
| **Gauge** | SVG circular progress showing context usage percentage. Green (<60%), yellow (60-80%), red (>80%). Stats: total tokens, cost, compaction count. |
| **Timeline** | Per-iteration bar chart of token usage. Compaction events shown as dashed separators. |
| **Breakdown** | Per-iteration input/output/cache stacked bars with cost breakdown. |

Provider-agnostic: works with Claude (session JSONL parsing) and opencode.

Keyboard shortcut: `Cmd+9`

### Notification Center (v5.40.0)

Dashboard-integrated notification system with two tabs:

| Tab | Description |
|-----|-------------|
| **Feed** | Chronological notification list with severity dots (red/yellow/blue), timestamps, messages, and acknowledge buttons. |
| **Triggers** | 6 configurable triggers with enable/disable toggles: budget threshold, context limits, sensitive file access, quality gate failures, stagnation detection, compaction frequency. |

Keyboard shortcut: `Cmd+0`

### Prometheus Metrics

The dashboard exposes a `/v1/metrics` endpoint compatible with Prometheus, Grafana, and other monitoring systems. It reports 4 metrics: whether a run is active, sealed runs, runs by verdict, and cost.

```bash
# Fetch metrics
curl -H "Authorization: Bearer $(cat ~/.loki/control/token)" http://127.0.0.1:47821/v1/metrics

# Or via CLI
loki metrics prometheus
```

See [[Prometheus Metrics]] for the metrics.

---

## Dashboard CLI Commands

### `loki dashboard start`

Start the dashboard server.

```bash
loki dashboard start [OPTIONS]
```

**Options:**
| Option | Default | Description |
|--------|---------|-------------|
| `--port` | 47821 | Server port |
| `--host` | 127.0.0.1 | A non-loopback host exits with code 2; use `LOKI_CONTROL_HOST` plus `LOKI_CONTROL_TOKEN` with `loki control serve` |
| `--no-open` | off | Print the URL instead of opening a browser |
| `--from-source` | off | From a source checkout: run a Hub even when this machine's belongs to another installed Loki |

### `loki dashboard stop`

Stop the dashboard server.

```bash
loki dashboard stop
```

### `loki dashboard status`

Check if dashboard is running.

```bash
loki dashboard status
```

### `loki dashboard url`

Get the dashboard URL.

```bash
loki dashboard url
loki dashboard url --format json
```

### `loki dashboard open`

Open dashboard in default browser.

```bash
loki dashboard open
```

---

## Configuration

### Dashboard Settings

`dashboard.port` in `.loki/config.yaml` sets `LOKI_DASHBOARD_PORT`, which the Control Plane does not use. Set its port with `--port` (default 47821).

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_CONTROL_HOST` | 127.0.0.1 | Bind address of the Control Plane (needs `LOKI_CONTROL_TOKEN` when not loopback) |
| `LOKI_CONTROL_TOKEN` | the token in `~/.loki/control/token` | Owner token; every `/v1/*` request needs `Authorization: Bearer <token>` |

`LOKI_TLS_CERT`, `LOKI_TLS_KEY` and `LOKI_DASHBOARD_CORS` belonged to the removed classic server and the Control Plane does not read them. On a non-loopback bind the Control Plane serves https when `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` name a certificate and its key; on a loopback bind it serves plain http.

---

## API Integration

The dashboard reads the Control Plane's `/v1/*` API on the same port (47821 by default). Every call needs your token, which is in `~/.loki/control/token`:

```javascript
const token = (await readFile(`${homedir()}/.loki/control/token`, 'utf8')).trim(); // node:fs/promises, node:os
const runs = await fetch('http://127.0.0.1:47821/v1/runs', { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
```

Live updates come over Server-Sent Events at `GET /v1/stream`; there is no WebSocket at `/ws` any more.

---

## Troubleshooting

### Dashboard Won't Start

```bash
# Check if port is in use
lsof -i :47821

# Stop the dashboard
loki dashboard stop

# Use different port
loki dashboard start --port 8080
```

### Dashboard Shows No Data

```bash
# Verify dashboard server is running
loki dashboard status

# Start dashboard server
loki dashboard start

# Check status endpoint
curl -H "Authorization: Bearer $(cat ~/.loki/control/token)" http://127.0.0.1:47821/v1/runs
```

### Connection Refused

```bash
# Check dashboard status
loki dashboard status

# Restart dashboard
loki dashboard stop
loki dashboard start
```

---

## See Also

- [[API Reference]] - HTTP API documentation
- [[CLI Reference]] - Dashboard CLI commands
- [[Cross-Project Learning]] - Learnings system
- [[Enterprise Features]] - sign-in, roles, tokens, monitoring
