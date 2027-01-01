#!/usr/bin/env bash
# B1 head-to-head benchmark: raw Claude Code vs Loki on hidden-test coding tasks in 4 languages.
# Protocol and latest numbers: benchmarks/h2h/RESULTS.md.
#
#   bash benchmarks/h2h/run.sh                                  all 4 configs x every task x 1 rep
#   bash benchmarks/h2h/run.sh --reps 3 --jobs 4 --budget 38 --ledger spend.jsonl   the published protocol
#   bash benchmarks/h2h/run.sh --resume results/<file>.json ... finish an interrupted invocation
#   bash benchmarks/h2h/run.sh --configs raw-haiku,loki-haiku --tasks py-csv-quotes --reps 3
#   bash benchmarks/h2h/run.sh --configs oracle,noop            offline task self-check (no model)
#   bash benchmarks/h2h/run.sh --budget 25 --ledger spend.jsonl stop before a run once spend reaches $25
#   bash benchmarks/h2h/run.sh --suite replay --configs oracle,noop    replay suite self-check
#   bash benchmarks/h2h/run.sh --suite hard --configs oracle,noop      hard suite self-check
#   bash benchmarks/h2h/run.sh foreign run --set S.json --task ID --patch P --patch-source TEXT [--image IMG | --repo DIR]
#       a patch someone else wrote through the `loki start` check (no build session); `foreign times DIR...` tabulates timings
#       --blind-writers 1|2 also measures label definition version 2; `foreign score --cases cases.json DIR...` counts each way of counting
#   bash benchmarks/h2h/run.sh --sequences all --configs raw-sonnet,loki-sonnet-learn --laps 2   learning curve: raw arms
#       (raw-haiku, raw-sonnet) run the sequences beside the Loki arms; --laps N repeats each sequence N times in one repo
#       (reset to base between laps, Loki memory kept), with a per-run curve and a paired table in the output
#
# Configs: raw-haiku, raw-sonnet, raw-opus (`command claude -p <task> --model M --output-format json
# --dangerously-skip-permissions`), raw-<model>-verify (the same, with one sentence appended asking
# it to run the repo's tests and check its change), loki-haiku, loki-sonnet, loki-opus (bin/loki
# <task> --no-pr with LOKI_SESSION_MODEL pinned to that model), loki-default (bin/loki with no
# model setting: it starts on Sonnet and may move to a stronger model). The table counts what each solved alone and after such a move.
#   bash benchmarks/h2h/run.sh --suite <the blind suite> --configs loki-default,loki-default-plain --reps 3
#       what proving the promise lines of a short task by default costs and changes: loki-default-plain is loki-default with
#       LOKI_E10_ONE_ROAD=0; the result pairs the two per task and repetition, in all and per task size. This is a paid run.
# Suites: tasks/ (synthetic, the default), replay/ (--suite replay: real closed issues from
# permissively licensed projects, replayed at the fix's parent commit and scored by the fix's own
# test files; meta.json "source" records license, issue, fix PR and commits) and fixtures/hard/
# (--suite hard: the same format, multi-file fixes in larger projects). Replay and hard tasks keep
# only meta.json and task.txt here; repo/, hidden/ and solution/ are fetched from the upstream at
# the pinned commits on first use, checked against meta.json snapshot_sha256 and cached in
# $H2H_CACHE (default ${XDG_CACHE_HOME:-~/.cache}/loki-h2h).
# Tasks live in <suite>/<id>/: repo/ (the snapshot, visible tests included), task.txt
# (what the user types), hidden/ (acceptance tests, copied in only after the contestant
# exits), solution/ (a reference overlay used by the oracle config) and meta.json.
# Every contestant gets a fresh git copy, a throwaway HOME (only the Claude credential
# store is linked) and a 600s benchmark timeout. Pass --timeout none for long runs.
# Hidden tests still grade interrupted patches, which cannot count as accepted.
# Results: results/<date>-<shortsha>.json plus a
# markdown table on stdout. Needs python3, git, bun, pytest, go and cargo; real configs need
# a logged-in claude CLI; replay and hard tasks need network on first use (to github.com).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if [ "${1:-}" = foreign ]; then
    shift
    exec python3 -I "$here/foreign.py" "$@"
fi
exec python3 -I "$here/h2h.py" "$@"
