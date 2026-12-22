#!/usr/bin/env bash
# Safe at scale (13.3.0): runs one fixture per lane. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for k in netlog watch grants identity trust trace hub; do
    f="$ROOT/tests/min/fixtures/safe-$k.ts"
    if [ ! -f "$f" ]; then
        echo "skipped: safe-$k (no fixture)"
        continue
    fi
    if HOME="$T/home-$k" bun "$f" "$ROOT" >"$T/out-$k.txt" 2>&1; then
        ok "safe-$k"
    else
        sed 's/^/    /' "$T/out-$k.txt" | tail -20
        bad "safe-$k"
    fi
done
finish
