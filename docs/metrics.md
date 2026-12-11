# Metrics Guide

Prometheus text metrics for one repository's Loki runs, served by the Control
Plane (the Hub).

## Endpoint

```bash
loki control serve                        # or loki dashboard
curl http://127.0.0.1:47821/v1/metrics   # loki metrics prometheus prints the same
```

`GET /v1/metrics` (and `/metrics` for older scrapers) returns
`text/plain; version=0.0.4`. Without `LOKI_CONTROL_TOKEN` it answers loopback
requests only (403 otherwise); with a token set, send it as a bearer token. A
directory with no `.loki/` answers the single line `# loki_up 0`.

## Metrics

| Metric | Type | Labels | Meaning | Read from |
|---|---|---|---|---|
| `loki_run_active` | gauge | - | `1` while the newest run is running, else `0` | the newest `.loki/runs/e10-*/events.jsonl` has no `run.completed` and the process in its `run.pid` is alive |
| `loki_runs_total` | gauge | - | Runs with a sealed receipt | `.loki/runs/*/receipt.json` |
| `loki_runs_by_verdict` | gauge | `verdict` | Sealed receipts by verdict (`verified`, `partial`, `failed`, `already_satisfied`, `spec_conflict`, ...; `unknown` when the field is unreadable) | the receipt's `verdict` |
| `loki_cost_usd` | gauge | - | Estimated total cost in USD | `.loki/metrics/efficiency/iteration-*.json`, one record per session (written by `engine10/session.ts`) |

A gauge whose source is missing prints only its HELP and TYPE lines and a
`not measured` comment, never a made-up `0`. `loki_runs_by_verdict` prints one
series per verdict that occurs.

### Removed metrics

These read files only the removed legacy loop wrote, so they reported nothing
or a constant: `loki_session_status`, `loki_iteration_current`,
`loki_iteration_max`, `loki_tasks_total`, `loki_agents_active`,
`loki_agents_total`, `loki_events_total`, `loki_uptime_seconds`,
`loki_receipts_total`, `loki_receipts_by_verdict` and
`loki_receipts_with_provenance`. Use `loki_run_active`, `loki_runs_total` and
`loki_runs_by_verdict` instead.

## Prometheus

```yaml
scrape_configs:
  - job_name: 'loki-mode'
    scrape_interval: 30s
    static_configs:
      - targets: ['127.0.0.1:47821']
```

Behind a token, add `authorization: {credentials: '<LOKI_CONTROL_TOKEN>'}` (or
`bearer_token_file`).

Example queries:

```
# a run is going
loki_run_active == 1

# share of runs that were not VERIFIED
1 - (loki_runs_by_verdict{verdict="verified"} / loki_runs_total)

# no new sealed receipt for a day while runs are expected
increase(loki_runs_total[24h]) == 0

# cost growth per hour
rate(loki_cost_usd[1h]) * 3600
```

## Environment variables

None specific to metrics. The endpoint follows the Control Plane port
(`LOKI_CONTROL_PORT`, default 47821) and its token (`LOKI_CONTROL_TOKEN`).

## See also

- [Control Plane](control-plane-migration.md): the local UI and `/v1/*` API
- [Prometheus Metrics](../wiki/Prometheus-Metrics.md)
