#!/usr/bin/env bash
# Runtime 2 (13.6.0): runs one fixture per lane, then the stop drill. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
# A new suite beside runtime.sh; it is not in scripts/local-ci.sh.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for k in session checkpoint endings worker ledger checks; do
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

mkdir -p "$T/home-drill"
if HOME="$T/home-drill" bun "$ROOT/tests/min/fixtures/stop-drill.ts" "$ROOT" >"$T/out-drill.txt" 2>&1; then
    grep '^stop drill' "$T/out-drill.txt"
    ok "stop-drill"
else
    sed 's/^/    /' "$T/out-drill.txt" | tail -20
    bad "stop-drill"
fi
finish
