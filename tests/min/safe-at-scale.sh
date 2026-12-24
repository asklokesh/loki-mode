#!/usr/bin/env bash
# Safe at scale (13.3.0): runs one fixture per lane. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# netlog reads what a container run's record says: a stand-in docker answers for the daemon and the image, so no row hangs on Docker running here
mkdir -p "$T/docker-bin" && printf '#!/bin/sh\necho 1.0\n' > "$T/docker-bin/docker" && chmod 755 "$T/docker-bin/docker"
for k in netlog watch grants identity trust trace hub; do
    f="$ROOT/tests/min/fixtures/safe-$k.ts"
    if [ ! -f "$f" ]; then
        echo "skipped: safe-$k (no fixture)"
        continue
    fi
    path="$PATH"; [ "$k" = netlog ] && path="$T/docker-bin:$PATH"
    if HOME="$T/home-$k" PATH="$path" bun "$f" "$ROOT" >"$T/out-$k.txt" 2>&1; then
        ok "safe-$k"
    else
        sed 's/^/    /' "$T/out-$k.txt" | tail -20
        bad "safe-$k"
    fi
done
finish
