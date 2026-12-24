#!/usr/bin/env bash
# Runtime (13.4.0): runs one fixture per lane. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for k in keep hub store box kube charts stop ledger; do
    f="$ROOT/tests/min/fixtures/runtime-$k.ts"
    if [ ! -f "$f" ]; then
        echo "skipped: runtime-$k (no fixture)"
        continue
    fi
    mkdir -p "$T/home-$k"
    if HOME="$T/home-$k" bun "$f" "$ROOT" >"$T/out-$k.txt" 2>&1; then
        ok "runtime-$k"
    else
        { grep '^bad' "$T/out-$k.txt"; tail -8 "$T/out-$k.txt"; } | sed 's/^/    /' # the red lines first: the last lines alone hid them
        bad "runtime-$k"
    fi
done
finish
