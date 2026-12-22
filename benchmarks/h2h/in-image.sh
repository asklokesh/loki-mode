#!/usr/bin/env bash
# Runs inside a public task image, or on a local checkout, and puts one patch Loki did not write through the `loki start`
# check: `loki "<task>" --no-pr --seal-existing <patch>` applies the patch and runs the proof session and the label rules
# with no build session. The host (benchmarks/h2h/foreign.py) starts this script and reads $H2H_OUT afterwards, so the
# label and the statement are written outside the image. Nothing here reads a hidden test: the host never mounts one.
#
# Input (environment): H2H_REPO the checkout (the image's own repository, /testbed in most task images), H2H_BASE the base
# commit to check out first (empty: use the checkout as it is), H2H_PATCH the patch file, H2H_TASK the task text file
# (the set's problem statement only), H2H_LOKI the Loki checkout, H2H_OUT the output directory, H2H_FETCH_BUN=1 to fetch
# the bun runtime when the image has none, H2H_PATH_PREFIX directories put first on PATH (the stand-in claude), H2H_BLIND_WRITERS
# 1 or 2 to measure label definition version 2 after the run (its statement goes to $H2H_OUT/label-v2.json, its output to label-v2.out).
# Output: $H2H_OUT/exit_code, time.txt (real, user, system seconds of the loki process tree), loki.out and
# loki-state/.loki/ (engine.json, the run's receipt and events, the child-session ledger).
set -uo pipefail
: "${H2H_REPO:?}" "${H2H_PATCH:?}" "${H2H_TASK:?}" "${H2H_LOKI:?}" "${H2H_OUT:?}"
mkdir -p "$H2H_OUT" || exit 90
[ -z "${H2H_PATH_PREFIX:-}" ] || export PATH="$H2H_PATH_PREFIX:$PATH"
cd "$H2H_REPO" || { echo "in-image: no repository at $H2H_REPO" >&2; exit 90; }
if [ -n "${H2H_BASE:-}" ]; then
    git checkout -q --detach "$H2H_BASE" || { echo "in-image: cannot check out $H2H_BASE" >&2; exit 91; }
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "in-image: the checkout has tracked changes before the patch" >&2
    exit 92
fi
if ! command -v bun >/dev/null 2>&1; then
    if [ "${H2H_FETCH_BUN:-}" = 1 ]; then
        BUN_INSTALL="${BUN_INSTALL:-/tmp/bun}" bash -c 'curl -fsSL https://bun.sh/install | bash' >&2 || exit 93
        export PATH="${BUN_INSTALL:-/tmp/bun}/bin:$PATH"
    else
        echo "in-image: the bun runtime is missing (set H2H_FETCH_BUN=1 to fetch it)" >&2
        exit 93
    fi
fi
git config user.name >/dev/null 2>&1 || git config user.name loki-h2h
git config user.email >/dev/null 2>&1 || git config user.email loki-h2h@example.invalid
TIMEFORMAT='%R %U %S'
{ time bash "$H2H_LOKI/bin/loki" "$(cat "$H2H_TASK")" --no-pr --seal-existing "$H2H_PATCH" >"$H2H_OUT/loki.out" 2>&1 </dev/null; } 2>"$H2H_OUT/time.txt"
rc=$?
echo "$rc" >"$H2H_OUT/exit_code"
state="$H2H_OUT/loki-state/.loki"
mkdir -p "$state/runs" "$state/metrics"
[ ! -f .loki/engine.json ] || cp .loki/engine.json "$state/engine.json"
[ ! -f .loki/metrics/child-sessions.jsonl ] || cp .loki/metrics/child-sessions.jsonl "$state/metrics/"
rid="$(sed -n 's/.*"run_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' .loki/engine.json 2>/dev/null | sed -n 1p)"
if [ -n "$rid" ] && [ -d ".loki/runs/$rid" ]; then cp -R ".loki/runs/$rid" "$state/runs/$rid"; fi
if [ -n "${H2H_BLIND_WRITERS:-}" ] && [ -n "$rid" ]; then
    bash "$H2H_LOKI/bin/loki" verify "$rid" --label-version 2 --writers "$H2H_BLIND_WRITERS" --json >"$H2H_OUT/label-v2.json" 2>"$H2H_OUT/label-v2.out" </dev/null || rm -f "$H2H_OUT/label-v2.json"
fi
exit 0
