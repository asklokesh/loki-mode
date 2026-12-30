#!/usr/bin/env bash
# Runtime 2: runs one fixture per lane, then the stop drill. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
# The enterprise supplement reuses these fixtures outside the historical suite roster.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for k in session checkpoint endings worker ledger checks; do
    if [ "${1:-}" = --enterprise-supplement ]; then
        case "$k" in
            session) _min_supplement_case runtime2-session 'folder|ok folder: no path under .loki-knowledge/ reaches the work change' ;;
            checkpoint) _min_supplement_case runtime2-checkpoint 'torn|ok a torn last line is skipped' 'held|ok sentence: held' ;;
            # The unconditional unhold message in endings is not an assertion.
            # The actual refusal and scoped unhold are exercised in ledger.
            endings) _min_supplement_case runtime2-endings 'reset|ok a usage limit still waits to its reset' ;;
            worker) _min_supplement_case runtime2-worker 'login|ok queue run ends at a lost sign-in' ;;
            ledger) _min_supplement_case runtime2-ledger 'unhold|ok unhold: a service login, another organisation and an item that is not held are refused; a person of the organisation puts it back' ;;
            checks) _min_supplement_case runtime2-checks 'events|ok a reader with only events (the Hub) shows the same line' ;;
            *) bad "unclassified runtime2-$k" ;;
        esac
        continue
    fi
    f="$ROOT/tests/min/fixtures/runtime2-$k.ts"
    if [ ! -f "$f" ]; then
        echo "skipped: runtime2-$k (no fixture)"
        continue
    fi
    mkdir -p "$T/home-$k"
    if HOME="$T/home-$k" bun "$f" "$ROOT" >"$T/out-$k.txt" 2>&1; then
        ok "runtime2-$k"
    else
        sed 's/^/    /' "$T/out-$k.txt" | tail -20
        bad "runtime2-$k"
    fi
done

if [ "${1:-}" = --enterprise-supplement ]; then
    _min_supplement_case stop-drill 'bytes|ok last byte within 30 s of the stop' 'boxes|ok last box gone within 2 min of the stop' \
        'cancelled|ok the three leased items were cancelled and nothing was left unreached'
    finish
    exit $?
fi
mkdir -p "$T/home-drill"
if HOME="$T/home-drill" bun "$ROOT/tests/min/fixtures/stop-drill.ts" "$ROOT" >"$T/out-drill.txt" 2>&1; then
    grep '^stop drill' "$T/out-drill.txt"
    ok "stop-drill"
else
    sed 's/^/    /' "$T/out-drill.txt" | tail -20
    bad "stop-drill"
fi
finish
