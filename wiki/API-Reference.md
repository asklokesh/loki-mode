# API Reference

The Loki Hub (the Control Plane) is the only HTTP API server. The classic FastAPI server on port 57374 was removed (#677): its `/api/*`, `/ws` and `/metrics` paths are no longer answered. See [docs/control-plane-migration.md](https://github.com/asklokesh/loki-mode/blob/main/docs/control-plane-migration.md).

## Start it

```bash
loki dashboard start      # serves http://127.0.0.1:47821
loki dashboard status
loki dashboard stop
```

## Sign in

Every `/v1/*` request needs `Authorization: Bearer <token>`. `GET /health` needs none. The owner token is `LOKI_CONTROL_TOKEN` when set, else the one in `~/.loki/control/token`.

```bash
curl http://127.0.0.1:47821/health
curl -H "Authorization: Bearer $(cat ~/.loki/control/token)" http://127.0.0.1:47821/v1/runs
```

`/health` reports, among other fields:

```json
{
  "service": "loki-control",
  "version": "13.126.0",
  "supervised": true
}
```

## Common routes

| Route | Who may call it | Returns |
|-------|-----------------|---------|
| `GET /health` | anyone | that the Hub is up, and its version |
| `GET /v1/runs` | `runs:read` | the runs |
| `GET /v1/runs/:source/:run` | `runs:read` | one run |
| `GET /v1/runs/:source/:run/events` | `runs:read` | the run's events |
| `POST /v1/runs/:source/:run/answer` | `runs:write` | answers a blocked question |
| `GET /v1/audit`, `GET /v1/audit/summary` | `org:admin` | actions taken through the Hub |
| `GET /v1/metrics` | owner only | Prometheus text, see [[Prometheus Metrics]] |
| `GET /v1/memory/patterns` (and `episodes`, `skills`, `economics`) | owner only | the repository's memory |

The full list of routes and the permission each one asks for is in `packages/control-plane/src/server/auth.ts`.

## Tokens

Scoped tokens live in the Hub's store. `LOKI_ENTERPRISE_AUTH` enables no login. `--org` is required; every Hub has the `main` organisation.

```bash
# give --user USER or --role ROLE
loki enterprise token create my-token --org main --role viewer --expires 30
```

Use the printed token as `Authorization: Bearer lkt_...`. It is shown once. See [[Enterprise Features]].

## See Also

- [[Dashboard]]
- [[CLI Reference]]
