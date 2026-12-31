# Metrics Guide

## Scorecard

```bash
loki report scorecard                 # this repository
loki report scorecard --all --json    # every repository on this machine that Loki worked in
loki report scorecard --sample 40     # 40 closed changes with their links, to check by hand
loki report scorecard --out page.md   # one markdown page to hand to somebody outside
loki report scorecard --no-refresh    # show what is stored, without reading the code host first
```

One unit: a pull request Loki opened and labelled, and that has closed. For all changes and for each kind (documents, tests, dependencies, schema, user
interface, code) it shows:

- per label: merged as delivered, edited first, not merged, reverted, checks that failed after the merge, rolled back or linked to an incident;
- how many stayed: merged, and 14 days passed with no revert, rollback or incident. Younger ones are "too early to say";
- kept: merged as delivered, reviewed by somebody else (or VERIFIED with every host check green), not repaired later on the same
  lines, and still standing after 14 days; beside it the number merged and not reviewed, and the number whose reviews could not be read;
- wrong holds: a change held below VERIFIED that somebody else reviewed, that was merged as delivered, not repaired later, and that stayed;
- cost per kept change, questions per change and minutes to an answer. For all changes, and for those whose kind could not be read, the cost includes runs
  that delivered nothing. It is not given when one of those runs has no measured cost, or when the rows came from an older version that did not send it;
- the revert rate with its upper 95% bound, beside the revert rate of the changes people merged in the same repository over the same time. Both
  count changes at least 14 days old and, for people, reverts within those 14 days.

"Not shown worse than the human baseline" is written only when that upper bound is at or below the human rate, and the human rate comes from at least 100
changes. With a human rate of 2%, that takes about 150 changes with no revert. How many outcomes could be read is always shown.

### A page for somebody outside

`--out FILE` (with `--all` for every repository) writes the same figures as `--json` as a markdown page: kept, reverted, rolled back and cost per kept
change by repository and kind, the period, each definition, and what could not be read or was too little to say. A kind with fewer than 10 settled
changes reads "too few to say", and the comparison with people appears only from 100 changes by people. The page holds repository names (with their
owner and host) but no local path, pull request link or issue text. Before writing, the command prints the repositories the page names. It never
overwrites a file.

### Across organisations

```bash
loki report scorecard --all --send    # send the rows of these repositories to a Hub on another machine; a Hub reads its own machine's every 6 hours
```

The Hub adds the rows up for each organisation and for the company they are in, with the definitions above: it runs the same code over more rows. They
feed "Kept: reviewed or checked, and still standing" on the Hub's **Montrics** page, beside what was delivered, what waits, what was not delivered and what it cost. Open **Montrics** in the
Hub, run `loki metrics`, or ask `GET /v1/montrics`. Every figure in the answer has `rows`, the address that lists exactly what it counts, and
[montrics.md](montrics.md) says how each one is counted.

People with a role in the company see it (`loki enterprise company member`, see [authorization.md](authorization.md)); a member of one organisation can ask
for their own with `?org=<id>`. The names of the files a person edited are not sent. A repository that sent nothing is not in these figures, and the page says
from how many repositories they come and how old the oldest answer is.

### What it replaces

Four reports counted different things (iterations, runs, receipts, commits) and gave different answers to how much was verified. Each thing a person could
read from them, and where it is now:

| Report, removed | What it showed | Now |
|---|---|---|
| `loki report kpis` | approval and unanimous rates of a review council; iterations, tokens and cost of the current folder | nothing writes council votes any more; cost per change is in the scorecard, tokens per run in `loki stats --outcomes` |
| `loki report session` (`loki stats`) | gates passed, reviews approved, tokens and cost of a session | nothing writes gate or review files any more; per run in `loki stats --outcomes` |
| `loki trust` (the trajectory) | labels over time, VERIFIED rate, check pass rate, cost | labels and what became of them in the scorecard; `loki trust` is gone and `loki merge policy` shows the record of each kind of change |
| `loki outcomes` (the local ledger) | reverts, surviving lines and a change-failure rate from local commits | reverts, rollbacks and incidents per label in the scorecard; the Control Plane ledger stays under `LOKI_OUTCOMES_SOURCE=control` |

## One rule for settled and kept

The Hub, `loki metrics`, the scorecard and the merge policy count a settled change and a kept one (reviewed or checked, and still standing) by one rule, in `loki-ts/src/measures/kept.ts`.

## Prometheus metrics

Prometheus text metrics for one repository's Loki runs, served by the Control
Plane (the Hub).

## Endpoint

```bash
loki control serve                        # or loki dashboard
curl -H "Authorization: Bearer $(cat ~/.loki/control/token)" http://127.0.0.1:47821/v1/metrics   # loki metrics prometheus prints the same
```

`GET /v1/metrics` returns `text/plain; version=0.0.4`. Point a scraper at that
path (`/metrics` is gone) and give it the token as a bearer token. A directory with no `.loki/` answers the single line `# loki_up 0`.

## Metrics

| Metric | Type | Labels | Meaning | Read from |
|---|---|---|---|---|
| `loki_run_active` | gauge | - | `1` while the newest run is running, else `0` | the newest `.loki/runs/e10-*/events.jsonl` has no `run.completed` and the process in its `run.pid` is alive |
| `loki_runs_total` | gauge | - | Runs with a sealed receipt | `.loki/runs/*/receipt.json` |
| `loki_runs_by_verdict` | gauge | `verdict` | Sealed receipts by verdict (`verified`, `not_proven`, `failed`, `already_satisfied`, `spec_conflict`, ...; `unknown` when the field is unreadable) | the receipt's `verdict` |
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
