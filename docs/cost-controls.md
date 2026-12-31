# Cost controls

Loki can limit further work using the prices reported by your provider. Your provider bills you directly. Treat a local limit as a spending control. In-flight work and missing prices can leave the eventual invoice above the amount shown.

## Require evidence for a model suggestion

Set `LOKI_MODEL_COHORT` to a local JSON comparison to limit which Hub suggestions can replace the usual model. Use version 1, the repository and task kind, observation and expiry times, and two model records named `baseline` and `peer`. Match at least ten distinct tasks by revision and coverage, including repairs and retries in the cost. The peer must build at least as many tasks, require no more repairs and cost less per successful build. Existing model restrictions still apply.

The operator supplies and validates the observations. An incomplete, expired or mismatched comparison leaves the usual model in place. This feature does not buy model runs or upload the comparison.

## The caps

There are two, and neither is set by default:

| Cap | Bounds | Set with |
|---|---|---|
| Cost | Total spend, in USD | `--max-cost USD` (`--budget` and `--budget-limit` are accepted), `LOKI_BUDGET_LIMIT`, `budgets.per_run` in loki.yaml |
| Time | Wall-clock time | `--max-time 90m` (an outer limit the run finishes inside), `--max-duration`, `LOKI_E10_CAP_S`, `budgets.run_cap_s` |

```sh
loki start ./prd.md --max-cost 25
loki start ./prd.md --max-time 90m
```

There is no iteration cap: `LOKI_MAX_ITERATIONS` belonged to the removed legacy
loop and is read by nothing. Without a cap, a Loki 10 run ends on its verdict or
on the no-progress guards below.

## Time and progress (Loki 10 engine)

There is no default time limit. `--max-time 90m` (or `LOKI_RUN_DEADLINE_S`) sets an outer limit the run finishes
inside; `--max-duration`, `LOKI_E10_CAP_S` and `budgets.run_cap_s` set a run cap. `--verify-max-time` (or
`LOKI_E10_VERIFY_MAX_S`) limits one verify stage. With `--max-time` or a run cap the engine budgets
every stage as before. With none, the run stops on no progress:

| Guard | Ends | Default |
|---|---|---|
| No-progress rounds | fix rounds, proof re-runs, continues that do not improve on the best round | 2 in a row (`LOKI_E10_NO_PROGRESS_ROUNDS`) |
| Silent session | a session with no output and no tree change | 1800 s (`LOKI_E10_STALL_KILL_S`) |
| Looping session | a session that prints but changes nothing in the tree | 3600 s (`LOKI_E10_LOOP_KILL_S`) |
| Silent command | a test or check with no output | 1800 s (`LOKI_E10_CMD_SILENCE_S`) |
| Hung worker | no event and no running process | 1800 s (`LOKI_E10_HANG_SILENCE_S`) |

Each ends the run with commit, seal and a draft PR of what is done. `LOKI_E10_DEFAULT_BUDGETS=1` restores the old
default budgets.

### Proof commands that stop making progress

A proof command needs a continuous period of inactivity before Loki can report a hang.
The default observation window is 120 seconds (`LOKI_E10_HANG_WATCH_S`). A missing
or incomplete process reading resets that window. If the runner cannot inspect the
process group, the watch alone cannot stop a stuck command. Set `LOKI_STEP_MAX_S`
to a positive limit in seconds when your environment requires a deadline. A command
stopped at that limit exits 124. A command stopped for a detected hang exits 125.

## Budget contract

The per-run spend cap: its default, how it is chosen, what it covers, where it is
enforced, how far a run can overshoot, what happens when a price is missing, and
what happens when a run is cancelled. The CLI help, the run-start line and this
section must agree; tests pin them.

### Default

**Loki 10 engine (the default route): no default cap.** Since the no-default-budget change (founder, 2026-11-18), the
engine sets no dollar cap, with an API key or on a subscription, and no time, round, turn or test-count budget either. A
run ends when it is done or makes no progress (see "Time and progress" below), always with a draft PR of what is done.
An API-key run prints, with `--verbose`: "no cost limit is set: the run stops when it is done or makes no progress (--max-cost <usd> sets
one)". A limit you set (`--max-cost`, `LOKI_BUDGET_LIMIT`, `budgets.per_run`) is enforced exactly as before, and an
unusable value fails closed.

`loki-ts/data/model-pricing.json` (`default_max_cost_usd`) holds 100 USD: `loki-ts/src/e10ext/budget_cap.ts` reads it into
`DEFAULT_MAX_COST_USD`; `resolveCap` returns no cap when none is set, and `runnerBudget` uses the number only as the
fail-closed fallback for a limit that is set but unusable. (The previous bash loop, which applied it as a default cap, was removed.)

Where the default applies:

| Route | Default applies | What the cap does |
| --- | --- | --- |
| engine10 (`loki "<task>"`, the Loki 10 engine) | Never: no default dollar cap, with or without an API key. A cap you set stops starting stages and seals what exists. | Stops starting stages and seals what exists (see "What you keep at the cap"). |

The README and the engine guide have shown different figures in the past (100 and
20). The figure above is the code's, and the two guides follow it.

### Precedence

Highest first. The first one set wins.

1. `--max-cost USD`. `loki start --budget` is forwarded to engine10 as `--max-cost`.
2. The environment variable `LOKI_BUDGET_LIMIT`.
3. Config file: `budgets.per_run` in `loki.yaml`.
4. The default above (subject to the API-key rule for engine10).

### Run-start line

A start with a cap prints it and where it came from.

- engine10: the start lines carry `cap $X.XX (SOURCE)` where SOURCE is `--max-cost`,
  `env` or `loki.yaml`. With no cap, `--verbose` prints the no-limit line above, or
  `no dollar cap (subscription)`.

### Scope

- **Per run.** The cap covers one run, not a day or a repository.
- **Retries.** Every session counts, including retried stages and sessions started
  after a provider failover. Each session writes its own cost record, and the run
  total is the sum over every session started, so a retry adds to the total.
- **Child work.** Subagents and tool calls made inside a provider session are part of
  that session's reported cost. Sessions run in a temporary directory (the Wall stage)
  have their cost record copied into the run before the directory is removed.
- **Not counted.** The detached deep verify that may start after a PR opens is a
  separate process and is not counted against the run cap. Sessions with no known
  price are not counted either (see "Missing prices").

### Enforcement point and overshoot

Loki checks the cost recorded before each stage. It passes the remaining allowance to the session when the provider supports that control. The planner and the independent test writer can run at the same time. Both can incur costs before Loki receives their prices. Missing prices also limit what Loki can detect. Time and progress controls still apply.

Claude Code checks a client-side estimate. In print mode `--max-budget-usd` can stop a session, and the Agent SDK exposes `maxBudgetUsd` for a query. The estimate can pass the threshold and differ from the invoice. Leave room for charges in progress. Check the [CLI reference](https://code.claude.com/docs/en/cli-reference) for version requirements and the [SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) for what counts after a restart.

### Shared workspace budgets

A workspace applies one limit to the whole goal. The planner and parallel workers share what remains. Workers receive shares of the available amount. A retry still counts the recorded cost of earlier attempts. A capped workspace stops assigning new work if the shared spending record is lost, goes down unexpectedly, or cannot account for a charge. A provider that cannot enforce a requested limit can be refused before a workspace starts. The operator can review the saved record before deciding whether to start a fresh period with `--fresh`.

### Limits kept across restarts

- A goal (`--program`) keeps the limit you set for it. A bare start, a restart and
  the Hub's Continue go on under it. `--max-cost` sets another one and
  `LOKI_BUDGET_LIMIT=0` lifts it. A standing limit can only lower it. A workspace
  goal keeps the limit it started with.
- A stopped run that goes on keeps its own limit. A lower one you give then holds
  from that point. A higher one needs a new run.
- `loki modernize` keeps `--budget` and what was spent under it when you `--resume`.

### What you keep at the cap

At a limit, the engine stops starting more development work. It can still commit
and seal partial work. The outcome depends on the evidence it could keep.

- With a partial change, look for the saved branch `loki/<runId>` and a
  `NOT_PROVEN` result (exit 6). The original branch is unchanged.
- A failed attempt can exit 1. A stop without a sealed receipt can end in
  `BUDGET_STOP` (exit 3). Inspect the reason before making a new spending decision.
- A worker that uses its share can stop while the whole goal still has funds.
  Review the allocation. If charges are missing or the shared record cannot
  be verified, reconcile the charges first. Increasing the limit cannot
  recover missing prices.
- For a measured dollar stop, a rerun counts the charges already recorded,
  including when a partial change was sealed. See [retry behavior](#a-budget-stop-survives-a-rerun).

### Missing prices

Cost is never reported as 0 when it was not measured. A run that called no model, such as
one that only ran the open checks again, did cost nothing: it reads `$0.00 (no model was used)`.

- A session with no dollar figure records `usd: null` in its cost event. Token counts
  are kept when the provider reported them.
- A model with no entry in the price table (`loki-ts/src/providers/price_table.ts`)
  is not priced with a default guess. The cost record carries `total_cost_usd: null`,
  `cost_basis: "unpriced"` and an `unmeasured_reason` naming the model.
- The bash iteration record omits `cost_usd` and writes `cost_unmeasured_reason`
  instead of `"cost_usd": 0`.
- With a mixture of known and unknown prices, `partial_usd` is the sum of the known charges. Read it alongside `measured_sessions` and `total_sessions`. The issue summary shows a lower bound, preserving small amounts and rounding down when necessary. A measured zero is different from a missing price.
- An unpriced session provides no dollar amount to count against a normal run's limit. A capped workspace takes the additional precautions described above. Compare the recorded charges to provider billing before treating them as a final cost.

### Cancellation

SIGINT or SIGTERM during an engine10 run:

1. The supervisor forwards SIGTERM to the worker process group and keeps reading its
   output.
2. The worker stops every live provider session. All providers share one spawn path
   (`createSessionRunner`), so one rule covers them all: SIGTERM to the session's
   process group, then SIGKILL after 2 seconds. No new session starts.
3. Each stopped session records the usage measured so far, with its unmeasured flag
   when no dollar figure exists (`usd: null`).
4. If the worker has not exited after the cancel grace (10 seconds, set with
   `LOKI_E10_CANCEL_GRACE_MS`), the supervisor SIGKILLs the group. A second signal
   escalates immediately.
5. The supervisor opens no PR and makes no backstop commit, restores the branch the
   run started on, and appends `run.completed` with `cancelled: true`,
   `outcome: "CANCELLED"` and the cost folded from the events. `loki status` shows the
   run as `cancelled`, distinct from `FAILED`.
6. The run summary is printed with `Outcome: Stopped` and the process exits **130**.

This is driven with a stub
provider that sleeps.

## Hitting a cap is not a success

Reaching a limit does not satisfy an acceptance check. An unsealed budget
stop exits 3 in the default CLI. A saved partial result can exit 6. A job
using durable state can remap unsuccessful exits. Inspect the actual
outcome when deciding whether a change may proceed.

See [exit codes](./exit-codes.md) for the full contract.

## Preview the cost before spending anything

A run says what runs in this repository have really cost before it builds anything: one line, once it knows the size of the work (example figures):

```
estimate: large runs here cost $1.00 to $12.00, typically $2.00, in 5 to 60 min, typically 10 (3 finished runs, failed and stopped ones included)
```

`loki estimate` prints the same without starting a run (`--provider P` and `--json` are accepted).

- **The runs counted** are the newest 50 that finished in this repository with a measured cost, those that failed and those you
  stopped included, because they cost money too. Runs in managed worktrees count as well. A run with a session nobody priced is left
  out rather than counted low, and so is a run that found the work already there, because it built nothing.
- **The size.** The run quotes runs of its own size when 3 of that size have finished, else every run here. A run that goes on with a
  pull request has the size of what is open there. When only a check is open, no session builds, so there is nothing to quote.
- **No history.** With no finished run, or none with a measured cost, the line says which: `estimate: no history here: ...`. Loki shows
  no number it did not measure.
- **Subscription runs.** The dollars are what the same usage would cost at API prices, not an amount billed to you.

The quote is not a cap. `--max-cost` sets one, and the line warns when the highest run here cost more than it.
`LOKI_COST_PREVIEW=0` turns the quote off, and `LOKI_COST_CONFIRM=1` asks y/N before a run starts.

`loki stats --outcomes` prints how often the quote held: how many of the last 50 sealed runs cost what was quoted, and the median
error against the quoted middle (`quote_accuracy` in `--json`).

## What the run is spending now

Every 30 seconds a running session records the run's dollars so far, its own included (event `spend.now`). When they pass twice the
highest amount quoted, Loki says so once and goes on. Only a cap you set stops a run; `loki stop` ends it and keeps the work.

## What decides how much a run may spend

- **What is left to do.** Before it builds, Loki reads the request and the code. On an issue that looks done it opens the files,
  asks what is missing and runs the tests of what it found. Nothing missing ends the run there, with the evidence and the command
  that builds it anyway. A little missing means only that is built. A failing test means the whole request is built. With the
  judges off (`LOKI_JUDGE=off`) nothing is looked for first and the whole request is built.
- **One size.** The same reading gives the run its size. The size no longer comes from words in the request.
- **Plain sessions.** A run uses one session at a time for the build, whatever its size. `LOKI_E10_ULTRACODE=1` lets a session start
  its own agents; their cost is part of the run's.

For the older loop, `loki plan ./prd.md --json` reports complexity, estimated iterations,
token usage and cost without executing. No provider call, no spend.
`loki start ./prd.md --dry-run` runs the preflight, prints the provider, model and cost cap
(from the flag, `LOKI_BUDGET_LIMIT` or loki.yaml) and starts nothing.

## What you are charged for, stated plainly

A model request counts even if Loki's own checks led to the retry. Repeating a local check without a model call incurs no model charge. Receipts distinguish measured spend from missing prices and record the reason when a run stops. Before raising a limit, check whether the next attempt needs a narrower task, a repaired test or an accounting correction.

If a run cost more than you expected, `loki receipt show <run id> --json` prints
its `cost` block (dollars, tokens and measured sessions).

## Backend capability contract (LM-004)

One table in `loki-ts/src/providers/provider_guard.ts` (`CAPABILITIES`) records what each provider guarantees on engine10. `loki provider matrix` prints it, `loki provider info <name> --json` prints one provider's rows with the source files each value was read from, and `loki start` prints one disclosure line before the run when the provider falls short of Claude. Claude prints nothing extra.

- cost: `measured` = provider-reported; `estimated` = parsed or size-based and flagged estimated; `none` = reported as not measured.
- budget kill: `post-iteration` = no further stage starts once priced cost reaches the cap; `none` = no cap applies.
- cancel (pgroup): the session child is killed as a whole process group.
- guard scan: `native` = the provider's own hooks gate each call; `post-iteration` = diff scan after each iteration, reverting destructive changes.
- kill blocking: `native` = enforced; `none` = receipts list `kill blocking not enforced`.

| provider | engine | cost | budget kill | cancel (pgroup) | sandbox flags | receipt | resume | guard scan | kill blocking |
|---|---|---|---|---|---|---|---|---|---|
| claude | engine10 | measured | post-iteration | yes | none | yes | yes | native | native |
| opencode | engine10 | estimated | none | yes | none | yes | no | post-iteration | none |
| codex | engine10 | estimated | none | yes | none | yes | no | post-iteration | none |
| gemini | engine10 | estimated | none | yes | none | yes | no | post-iteration | none |
| loki | engine10 | estimated | none | yes | none | yes | yes | post-iteration | none |

### Parallel units and groups

A decomposed run (`loki backlog --dag`, or a spec that splits into a unit group) shares one
total. The resolved cap is exported to every unit as `LOKI_BUDGET_LIMIT`, and the backlog
runner stops launching pending units with `BUDGET_STOP` once the summed measured cost of
finished units reaches that cap. Units already running when the cap is crossed finish, so
the total can overshoot by at most the in-flight units. The `loki.yaml` key is
`budgets.per_run`; the older `budgets.per_run_usd` is still read.

## A budget stop survives a rerun

When the engine records that a run reached its dollar limit, it saves
`.loki/runs/<id>/budget.json` with the task, cap, recorded spend, source and
`budget_stopped` outcome. When only part of the bill is available, the
recorded spend is a lower bound. An unreported session never adds an invented charge.

The supervisor uses the latest matching record for the same task text in
the same checkout. With a dollar limit set, the next worker counts that
earlier spend through `LOKI_E10_SPENT_USD`. If the limit is already exhausted,
the worker starts no new paid session. This relies on intact local records.
A different checkout or changed task text may have no matching history.
Workspace programs also retain the shared spending record described above.

When a dollar cap is set but the provider reports no cost, the start output
adds a warning: the cap cannot be enforced, because unmeasured sessions never
count toward it.
