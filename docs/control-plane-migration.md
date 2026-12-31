# Migrating from the classic dashboard to the Control Plane

Loki Mode 10.8 removes the classic dashboard UI (`dashboard-ui/`, `dashboard/static/`, and the UI served on port 57374). The Control Plane (`packages/control-plane`, UI in `packages/control-plane/ui`) is the only UI. Deploy files (Helm, compose, ECS) and the clients (SDKs, VS Code) already point at it.

The classic API server that remained (FastAPI on port 57374, `server.py` in `dashboard/`) is removed too (#677). The Control Plane is the only dashboard and API server. `loki dashboard`, `loki api start`, `loki serve`, `loki start --api` and `loki docker start` start or reuse it; none of them starts a Python server. `dashboard/` keeps only library modules the CLI imports (project registry, and `dashboard.audit.verify_log_integrity` for audit logs written by older installs).

## What changed

| Before | Now |
| --- | --- |
| UI and API on port 57374 (FastAPI, `server.py` in `dashboard/`, removed) | Control Plane on port 47821 by default (`loki control serve`) |
| `loki dashboard start` serves the classic UI | `loki dashboard`, `loki dashboard start` and `loki dashboard open` open the Control Plane |
| `dashboard-ui` build (`npm run build:all`) | `cd packages/control-plane && bun run build:all` (UI plus bundled server) |
| REST under `/api/*` | REST under `/v1/*`, plus `/health` and `/ready`. The Control Plane does not answer `/api/*` or `/metrics` any more |
| Token management through the dashboard | One bearer token on `/v1/*`: `LOKI_CONTROL_TOKEN` when you set it, else the token the Control Plane keeps for itself in `~/.loki/control/token` |

## Start the Control Plane

```bash
loki control serve                 # 127.0.0.1:47821, database ~/.loki/control/control.db
loki control serve --port 0        # any free port; the printed URL is the real one
loki control status                # reachable? how many runs held?
loki dashboard                     # reuse a running Control Plane, or start one, and open it
```

Notes:

- Bun is required (https://bun.sh). Without it `loki dashboard` says so and does not start a server.
- The Hub has one fixed port, 47821, and never moves to another port by itself. There is one Hub per database: when one is already running on `~/.loki/control/control.db`, `loki control serve` prints its URL and exits 0, and `loki start` and `loki dashboard` use it. A Hub of another version that is provably yours (it reports this database, or this machine's record or `~/.loki/control/serve.log` names it) is stopped first, and the new one takes 47821. When 47821 is held by anything else, it says which process holds it and how to pick another port (`loki control serve --port N` or `LOKI_CONTROL_PORT=N`); `loki start` still runs and says once that the dashboard did not start. An explicit `--port` or `LOKI_CONTROL_PORT` (0 = any free port) or another `--db` is used as given.
- While `loki control serve` runs, runs on this machine ship to it automatically through `~/.loki/control/instance.json`.
- `loki start` brings the dashboard up when none is running and checks it once a minute while the run lasts. It reuses a dashboard another install started and never stops it. It does nothing under `LOKI_CONTROL=0` or `LOKI_CONTROL_AUTOSTART=0`, from a throwaway (temp) install, in a temp or fixture repository, or under CI or a test runner.
- `loki control serve` keeps its server up: a server that exits on its own is started again on the same port after 1, 2, 4, 8 and 16 seconds. After 5 crashes in 10 minutes (or 20 in a day) it stays down, and `loki control status` prints the reason, for example `down: stopped after 5 restarts in 10 minutes (last exit 1)`. Each restart is a line in `~/.loki/control/serve.log`.
- A stop is kept. `loki control stop`, `loki dashboard stop`, Stop in Settings, or a SIGTERM or Ctrl-C to `loki control serve` writes the stop to `~/.loki/control/service.json` first. Nothing brings the dashboard back until the next `loki start`, `loki dashboard` or `loki control open`. `loki control status` then says `stopped by you (cli) at <time>`.
- Settings (the gear, `#settings`) shows the version, PID and restarts, with Restart and Stop. Restart starts a new server on the same address and runs keep going. A server not started by `loki control serve` (for example, the container image) cannot restart itself, so Restart is disabled there.
- Still open: after a reboot, or when `loki control serve` itself is killed with SIGKILL and no run is alive, the dashboard stays down until the next `loki start` or `loki dashboard`.
- Import runs that finished before the server existed: `loki control backfill [DIR]`.
- Remove runs: `loki control prune --repo OWNER/NAME` or `--before ISO_DATE`, with `--dry-run` to preview.
- `loki dashboard` and `loki control open` open a private sign-in page, so the browser is signed in without a token in the address. `LOKI_HEADLESS=1`, `LOKI_NO_BROWSER=1` or `--no-open` print the URL and a one-time sign-in link instead of opening a browser.
- `LOKI_CONTROL=0` turns the Control Plane off.
- `loki dashboard start --port N`, `loki api start --port N` and `loki serve --port N` start it on port N (the same as `LOKI_CONTROL_PORT`). `--host` with a non-loopback address, `--tls-cert`, `--tls-key` and `LOKI_LEGACY_DASHBOARD=1` belonged to the classic server and now exit 2. To serve other machines use `LOKI_CONTROL_HOST` plus `LOKI_CONTROL_TOKEN` with `loki control serve`; for TLS set `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` on that bind, or put a proxy in front.
- `loki dashboard stop` and `loki api stop` also stop a classic server an older install recorded in `~/.loki/dashboard/dashboard.pid`.

Environment variables:

| Variable | Meaning |
| --- | --- |
| `LOKI_CONTROL_PORT` | listen port for `loki control serve`, and the port clients assume (default 47821) |
| `LOKI_CONTROL_URL` | where clients and the shipper send runs (overrides discovery) |
| `LOKI_CONTROL_DB` | SQLite path (default `~/.loki/control/control.db`), or `postgres://user@host/database` for a team ([control-plane-container.md](control-plane-container.md#a-database-for-a-team)). A database that does not answer is refused at start with one line |
| `LOKI_CONTROL_HOST` | bind address (default 127.0.0.1) |
| `LOKI_CONTROL_TOKEN` | bearer token for `/v1/*`. Unset, the Control Plane makes one and keeps it in `~/.loki/control/token` (mode 0600). Required for any non-loopback bind, otherwise the server exits 2 |
| `LOKI_CONTROL_TLS_CERT`, `LOKI_CONTROL_TLS_KEY` | paths of a certificate and its key (both, PEM): on a non-loopback bind the server speaks https |
| `LOKI_CONTROL_ANSWER_DIR` | where BLOCKED-run answers are written |
| `LOKI_CONTROL_AUTOSTART` | `0`: `loki start` neither starts nor revives the dashboard (`loki dashboard` still does) |
| `LOKI_CONTROL_RESTART_MAX` | crashes allowed in 10 minutes before `loki control serve` gives up (default 5; `0` never restarts) |
| `LOKI_CONTROL_RESTART_BACKOFF_MS` | first restart delay, doubled each time up to 30 s (default 1000) |

Send `Authorization: Bearer <token>` on every `/v1/*` call. `loki`, `loki mcp` and the SDKs do it for you on the Control Plane you started on this machine, and send the token to no other address. Import, delete and config exist only on a loopback-bound server. With the work queue on, a Hub other machines reach also takes start, stop and retry, through the queue. These actions need a JSON content type.

## Route mapping

The old routes came from the removed classic server (`server.py` in `dashboard/`) and are no longer answered. Rows marked "no direct legacy route" are Control Plane routes that did not exist in the classic server.

| Old route (gone) | Control Plane |
| --- | --- |
| `GET /api/status` | `GET /v1/runs` (list, filters `verdict`, `repo`, `since`, `until`, `group_id`, `limit`, `cursor`), `GET /v1/runs/<source>/<run>` (detail), `GET /v1/stats` |
| `GET /api/cost` | `GET /v1/stats/cost` |
| `GET /api/cost/timeline` | `GET /v1/cost/timeline` |
| `POST /api/control/start` | `POST /v1/start` (alias `POST /v1/runs`) |
| `POST /api/control/stop` | `POST /v1/runs/<source>/<run>/stop` |
| `POST /api/control/resume` | `POST /v1/runs/<source>/<run>/resume` |
| `POST /api/control/pause` | `POST /v1/control/pause` with `{"run_id": "<run>"}` for this repository's live run (loopback only; `resume` and `stop` work the same way) |
| (none) | `POST /v1/runs/<source>/<run>/retry`, `POST /v1/runs/<source>/<run>/verify`, `POST /v1/runs/<source>/<run>/answer` |
| log streaming | `GET /v1/runs/<source>/<run>/events`, `GET /v1/runs/<source>/<run>/stream`, `GET /v1/stream`, `GET /v1/runs/<source>/<run>/artifact/<path>` |
| `GET /api/audit` | `GET /v1/audit` |
| `GET /api/audit/summary` | `GET /v1/audit/summary` (counts run removals only) |
| `GET /api/health` family | `GET /live` (liveness), `GET /health` (status), `GET /ready` (database check) |
| (no direct legacy route) | `GET /v1/config`, `PUT /v1/config` |
| (no direct legacy route) | `GET /v1/providers`, `GET /v1/connections` |
| (no direct legacy route) | `GET /v1/notices/choice`, `PUT /v1/notices/choice`, `POST /v1/notices/test` |
| (no direct legacy route) | `GET /v1/keys` (public key only, loopback only) |
| (no direct legacy route) | `GET /v1/repos` (names only, loopback only) |
| (no direct legacy route) | `POST /v1/ingest`, `POST /v1/import`, `DELETE /v1/runs/<source>/<run>` |

## Not yet available in the Control Plane

These classic features have no Control Plane route today:

- `POST /api/control/app-restart` and `/api/control/app-stop`.
- `GET /api/audit/verify`.
- `GET /api/health/processes`.
- API key creation, rotation and revocation over HTTP (`/api/keys` POST routes, `loki dashboard token`). The Control Plane uses `LOKI_CONTROL_TOKEN`, sign-ins through an identity provider, and scoped tokens made with `loki enterprise token create`, with the roles and scopes in [authorization.md](authorization.md). There is no key rotation.
- The `/lab/` web app and the memory browser.
- Classic-server options: `loki dashboard --host` (non-loopback), `--tls-cert`, `--tls-key`, `LOKI_DASHBOARD_CORS`, `LOKI_DASHBOARD_PORT`. They refuse or do nothing now.
- `~/.loki/dashboard/tokens.json`, which only the removed classic server read, is no longer written: `loki enterprise token` creates scoped tokens in the Control Plane store.
- The migration routes (`/api/migration/*`): use `loki modernize status` for a system you move with `loki modernize <repo> --to "<target>"`.

## Deploy

- Container, Helm and ECS overview: [control-plane-container.md](control-plane-container.md).
- Docker Compose: `deploy/docker-compose/README.md`. The UI is on host port 47821 by default (`LOKI_DASHBOARD_PORT`), mapped to the Control Plane on container port 47821. `LOKI_CONTROL_TOKEN` is required in `.env`; open the UI with `#token=<token>` appended.
- Helm: `deploy/helm/README.md` (chart at `deploy/helm/autonomi`, Control Plane deployment in `templates/deployment-controlplane.yaml`).
- ECS: `deploy/ecs/README.md` and `deploy/ecs/control-plane-task.json` (several tasks on one Postgres database, or one task on a SQLite file).

## Clients

SDKs and the VS Code extension talk to the Control Plane. They read the token the Control Plane keeps on this machine by themselves. To point them at a remote instance, set `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN`.

## Building from source

```bash
cd packages/control-plane && bun run build:all   # UI plus dist/server.js
```
