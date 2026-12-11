# Bundled tools

`tools/` holds 22 standalone scripts that ship with loki-mode. They read
artifacts a run leaves behind and answer one question each. None of them starts
a build or spends money on inference.

Two qualifications to that, because "read-only" is not true of all of them:
`probe-model-catalog.py` makes network requests to provider documentation pages,
and `index-codebase.py` writes the codebase index. Where a
tool asserts read-only in its own help, this page repeats the assertion;
`preflight.sh`, `cost-attribute.py` and `run-replay.py` do.

Every command and every output on this page was executed against loki-mode
9.8.1 before being written down. Where a tool reports UNKNOWN or refuses to
answer, that real output is shown rather than a prettier invented one.

## Running them

Most of these files are not marked executable, so invoke them through the
interpreter rather than as `./tools/x.py`:

```
python3 tools/<name>.py [args]
bash    tools/<name>.sh [args]
```

Installed from npm, they live under the package root. `python3 tools/tool-index.py`
lists what shipped.

Tools that take a workspace as a positional argument and read nothing relative
to cwd (`cost-attribute.py`, `run-replay.py`, `estimate-run.py`,
`model-advisor.py`, `preflight.sh`) can be run from anywhere.

The receipt and merge-gate tools (`receipt-*`, `ci-gate.py`, `gate-*`,
`policy-*`, `baseline-pin.py`, `cost-guard.py`, `cost-history.py`,
`cost-per-outcome.py`, `verification-tax.py`, `verify-demo.sh`) read the legacy
loop's `.loki/proofs/<id>/proof.json` and were removed with it. A Loki 10
run's receipt is checked with `loki verify <run id>`; see `loki receipt --help`.

## The exit-code convention

The tools that compose in CI share one convention.

The convention covers the CI-composable tools and excludes six by name. The
shell tool `preflight.sh` is never globbed by it; it follows the convention by
observation here, not by enforcement.

| Code | Meaning |
|---|---|
| 0 | Checked, and it passed |
| 1 | Checked, and it FAILED |
| 2 | Could NOT be checked; no policy configured, or no measurement exists |
| 3 | Nothing to check (empty) |
| 64 | Usage error |
| 66 | Input missing (the path does not exist) |

Two properties are worth knowing before you build a gate on these.

**2 is not a pass.** A gate that cannot evaluate its axis exits 2, never 0. If
tokens were never measured, `token-guard.py` refuses to say the run was within
budget, because it does not know. Treat any code `>= 2` as "do not merge on
this axis".

**Gates and advisors differ deliberately.** A tool named `*-guard` is
a gate: its exit code is a verdict a machine branches on, and it may never exit
0 while its own output says it could not evaluate. An advisor such as
`model-advisor.py` answering "NO BASIS" has answered the question honestly and
exits 0. Forcing advisors non-zero would train operators to ignore them.

Six Python tools are excluded from the convention by name, and are described
under [Internal and maintenance](#internal-and-maintenance) below. They are
benchmark harnesses and repo-maintenance scripts that predate it. One of the six,
`hybrid_search.py`, is genuinely user-facing and is documented under
[Diagnose a run](#diagnose-a-run) instead.

For the exit codes of the `loki` CLI itself (`loki start`, `loki verify`,
`loki ci`, `loki doctor`), see [exit-codes.md](./exit-codes.md). That is a
separate contract; this page does not restate it.

---

## Govern cost

Every tool here reports UNKNOWN when cost was not measured. None of them
substitutes zero for an absent measurement.

### `preflight.sh`

**Answers:** will this run succeed, and what will it cost? Answered BEFORE the
run. Read-only.

```
$ bash tools/preflight.sh /tmp/ws
Loki preflight -- /tmp/ws
Read-only: starts nothing, spends nothing, contacts no provider.

Provider
  OK    auto-detection would select: claude

Environment
  OK    doctor: 12 checks passed, 1 warning(s)

Saved state
  no resumable run found

Projected cost
  UNKNOWN  no measured, priced iteration in this workspace
           no iteration records found in this workspace: there is NO history to project from, so no cost is estimated (not $0.00)

========================================
VERDICT: READY
```
`--iterations N` projects over N iterations; without it the total reads UNKNOWN
rather than being guessed.

### `token-guard.py`

**Answers:** did token usage regress? A provider-independent work ceiling, for
when you want a limit that does not move with pricing.

```
$ python3 tools/token-guard.py /tmp/ws --max-output-tokens 100000
CANNOT EVALUATE: tokens are UNMEASURED for /tmp/ws -- no efficiency record carried an observed token count. Unmeasured is not within budget: this gate cannot say whether the run complied, so it reports no verdict rather than a green one.
```
Exit 2. `--max-output-tokens` bounds output alone (the work signal);
`--max-total-tokens` bounds input + output + cache reads, which cache reads
dominate.

### `estimate-run.py`

**Answers:** what is this run likely to cost, and on what basis? Projects from
measured history only.

```
$ python3 tools/estimate-run.py /tmp/ws --iterations 5
Run cost ESTIMATE -- /tmp/ws

  NO BASIS: no measured, priced iteration to project from.
  Cost per iteration:  UNKNOWN
  Projected cost:      UNKNOWN
  Records found: 0  measured: 0  priced: 0
  Basis model(s):      not recorded
  Model now:           not pinned

  - no iteration records found in this workspace: there is NO history to project from, so no cost is estimated (not $0.00)
```
Exit 0: "no basis" is an honest answer to the question asked, and no gate
consumes this exit code.

### `cost-attribute.py`

**Answers:** where did a run's cost and time actually GO, stage by stage?

```
$ python3 tools/cost-attribute.py /tmp/ws
NO DATA: no events at /tmp/ws/.loki/events.jsonl -- pass the workspace directory of a completed run
```
Exit 66. Needs `.loki/events.jsonl` from a completed run.

### `model-advisor.py`

**Answers:** would a cheaper model have done this job, and what would it have
saved? An advisor, deliberately not a gate.

```
$ python3 tools/model-advisor.py /tmp/ws
Model cost advisor -- /tmp/ws

  NO BASIS: no measured, priced iteration in this workspace.
  Model used:          UNKNOWN
  Measured cost:       UNKNOWN
  Recommendation:      NONE -- there is no measured basis
  Projected saving:    UNKNOWN
  Records found: 0  measured: 0  priced: 0

  Cited external benchmark -- NOT a measurement of your workload:
    MiniMax M2.5 (open weights)    score 75.8   cost $36.64
    Claude Opus 4.6                score 75.6   cost $275.76
    the harness itself was worth about 3.4 points on an identical model
    equal-or-better score at roughly 7.5x lower cost ON THAT BENCHMARK. It is not
    a measurement of your workload and does not predict that a cheaper model would
    complete YOUR task
```
Exit 0 with no basis, by design. This is a deliberate judgement: forcing an advisor non-zero
trains operators to ignore a failing advisor.

---

## Diagnose a run

### `run-replay.py`

**Answers:** what did a completed run actually do, iteration by iteration?
Reconstructs from artifacts; starts nothing, spends nothing.

```
$ python3 tools/run-replay.py /tmp/ws
no events at /tmp/ws/.loki/events.jsonl -- pass the workspace directory of a completed run
```
Exit 66. Point it at the workspace of a run that finished.

### `tool-index.py`

**Answers:** what tools shipped, and which can a user reach?

```
$ python3 tools/tool-index.py
loki tools

        cost-attribute.py            Where did a run's cost and time actually GO, stage by stage.
        ...
```
`--json` adds a `shipped` flag per tool. `--tools-dir` points at a different
directory.

### `hybrid_search.py`

**Answers:** where in this codebase is X? Merges lexical (grep/ripgrep) and
semantic search under a token budget.

```
$ python3 tools/hybrid_search.py council_should_stop --grep-only --top 3
hybrid search: 'council_should_stop' [grep-only] (ripgrep not found, using grep)
budget: 3000 tokens, 3 result(s)

[1] autonomy/completion-council.sh:223  (match: grep, score: 0.016393)
    # The HARD floor in council_should_stop (ITERATION_COUNT < floor -> not allowed to
```
`--semantic-only` requires the codebase index (see `index-codebase.py` below,
which currently does not run on Python 3.14). `--grep-only` needs nothing.

---

## Internal and maintenance

Five of the tools below are excluded from the exit-code convention **by name** in
the convention (the sixth named exclusion, `hybrid_search.py`,
is user-facing and appears under [Diagnose a run](#diagnose-a-run)). They are
benchmark harnesses and repo maintenance scripts, not CI-composable gates.

Several of these carry version-stamped internal release notes as their
docstrings rather than user-facing descriptions, so what follows is a description
of observed behaviour, not a quoted one.

### `bench_memory_retrieval.py`

Memory retrieval cold-start benchmark. Seeds N episodes, performs cold
retrievals, reports percentiles against a threshold.

```
$ python3 tools/bench_memory_retrieval.py --episodes 50 --runs 5 --json
{
  "episodes_seeded": 50,
  "runs": 5,
  "seed_ms": 47.5,
  "p50_ms": 4.7,
  "p95_ms": 5.2,
  "p99_ms": 5.2,
  "threshold_ms": 500.0,
  "p95_under_threshold": true,
  "generated_at": "2026-08-03T02:38:51.517506+00:00"
}
```
Defaults are 1000 episodes, 100 runs, 500ms threshold. Its own `--help` notes
that 10000 episodes does NOT meet the 500ms bar with file-based storage.

### `bench_cross_project_lift.py`

Measures how much retrieval coverage a project gains from sibling projects'
memory. The `method` field names its own limitation.

```
$ python3 tools/bench_cross_project_lift.py --json
{
  "goals": 6,
  "baseline_covered": 0,
  "cross_covered": 3,
  "lift_absolute": 3,
  "lift_pct_points": 50.0,
  "net_new_from_siblings": 3,
  "top_k": 5,
  "method": "retrieval-coverage (keyword-overlap relevance proxy), NOT task-success"
}
```

### `probe-model-catalog.py`

Fetches provider documentation pages, extracts model IDs by regex, and compares
them against `providers/model_catalog.json`. It reports and never auto-rewrites
the catalog.

```
$ python3 tools/probe-model-catalog.py
== claude ==
   known in catalog: 4
   found in docs:    14
   NEW CANDIDATES:   claude-haiku-4-5-20251001, claude-opus-4-1, ...

To adopt a new model: edit providers/model_catalog.json -> bump latest_<tier>
and add to models[]. Then re-run this script to confirm it disappears from new_candidates.
```
`--strict` exits nonzero when new models are found. Note it may still probe
sections for removed providers; Loki supports only claude and opencode, so
those candidates are not adoptable.

### `regen-state-machine-refs.py`

Verifies that every `file:line (function)` reference in
the state-machine reference doc still points at that function's definition.
`--fix` rewrites stale numbers in place, `--strict` exits nonzero on drift (for
CI).

### `index-codebase.py`

Builds the semantic index that `hybrid_search.py --semantic-only` consumes.

**This does not currently run on this machine.** It imports `chromadb`, which
fails on Python 3.14:

```
$ python3 tools/index-codebase.py --help
Traceback (most recent call last):
  File ".../tools/index-codebase.py", line 41, in <module>
    import chromadb
  ...
UserWarning: Core Pydantic V1 functionality isn't compatible with Python 3.14 or greater.
```
Exit 1 even for `--help`. Use `hybrid_search.py --grep-only` until the
dependency supports your interpreter. No usage example is given here because
none could be executed.

