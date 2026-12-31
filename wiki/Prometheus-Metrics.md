# Prometheus Metrics

The Control Plane (the Hub) serves Prometheus text metrics for one
repository's Loki runs at `GET /v1/metrics` (`/metrics` is gone).
`loki metrics prometheus` prints the same text.

Send the owner token as a bearer token: `LOKI_CONTROL_TOKEN` when you set it,
else the token the Control Plane keeps in `~/.loki/control/token`.

## Available metrics

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `loki_run_active` | gauge | - | `1` while the newest run (`.loki/runs/e10-*`) is running, else `0` |
| `loki_runs_total` | gauge | - | Runs with a sealed receipt (`.loki/runs/*/receipt.json`) |
| `loki_runs_by_verdict` | gauge | `verdict` | Sealed receipts by verdict (`verified`, `not_proven`, `failed`, ...) |
| `loki_cost_usd` | gauge | - | Estimated total cost in USD from the per-session efficiency records |

A metric with no source prints a `not measured` comment instead of a sample.

Removed because nothing writes their sources since the legacy loop
was removed: `loki_session_status`, `loki_iteration_current`,
`loki_iteration_max`, `loki_tasks_total`, `loki_agents_active`,
`loki_agents_total`, `loki_events_total`, `loki_uptime_seconds`,
`loki_receipts_total`, `loki_receipts_by_verdict`,
`loki_receipts_with_provenance`. A dashboard or alert that names one of them
needs the new names above.

## Prometheus configuration

```yaml
scrape_configs:
  - job_name: 'loki-mode'
    scrape_interval: 30s
    static_configs:
      - targets: ['localhost:47821']
    authorization:
      credentials: '<the owner token>'
```

## Example queries

```
loki_run_active == 1
1 - (loki_runs_by_verdict{verdict="verified"} / loki_runs_total)
rate(loki_cost_usd[1h]) * 3600
```

More: [docs/metrics.md](https://github.com/asklokesh/loki-mode/blob/main/docs/metrics.md).

## See Also

- [[API Reference]]
- [[Enterprise Features]]
- [[CLI Reference]]
