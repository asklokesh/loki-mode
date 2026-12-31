#!/usr/bin/env bash
# The system readers (loki-ts/src/estate/): the one entry to them and what the inventory shows of them. New file: no suite owned that folder.
# Hermetic: made-up files in a temp dir, no model, nothing run from them. Each fixtures/estate*.ts prints "OK <leg>" or "NO <leg>".
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
cd "$ROOT" || exit 2

for f in "$ROOT"/tests/min/fixtures/estate*.ts; do
    name="$(basename "$f" .ts)"
    [ "$name" != estate-region ] || continue # transform.sh runs it (TF17)
    echo "TEST: $name"
    mkdir -p "$T/$name"
    out="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null "$f" "$ROOT" "$T/$name" 2>&1; echo "EXIT $?")"
    while IFS= read -r line; do
        case "$line" in "OK "*) ok "${line#OK }" ;; "NO "*) bad "${line#NO }" ;; esac
    done <<< "$out"
    grep -q '^EXIT 0$' <<< "$out" || bad "$name crashed: $(tail -12 <<< "$out")"
    grep -q '^OK ' <<< "$out" || bad "$name passed no leg"
done
finish
