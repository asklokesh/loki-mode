#!/usr/bin/env bash
# Safe at scale (13.3.0): runs one fixture per lane. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# netlog reads what a container run's record says: a stand-in docker answers for the daemon and the image, so no row hangs on Docker running here
mkdir -p "$T/docker-bin" && printf '#!/bin/sh\necho 1.0\n' > "$T/docker-bin/docker" && chmod 755 "$T/docker-bin/docker"
for k in netlog watch grants identity trust; do # safe-trace runs in traces.sh, safe-hub in decompose-and-intake.sh
    if [ "${1:-}" = --enterprise-supplement ]; then
        case "$k" in
            netlog)
                [ -x "$T/docker-bin/docker" ] || { bad "safe-netlog Docker stand-in missing"; continue; }
                PATH="$T/docker-bin:$PATH" _min_supplement_case safe-netlog 'hosts|ok a fix round asks again which hosts are allowed' ;;
            watch) _min_supplement_case safe-watch 'stop|ok the run is held before the Hub is asked, and the stop says why' ;;
            grants) _min_supplement_case safe-grants 'lift|ok after the lift the leave counts again' 'pr|ok pr.open detail is unchanged' ;;
            identity) _min_supplement_case safe-identity "revoked|ok the Hub refuses the ended session's token" 'trailer|ok a name cannot open a second trailer' ;;
            trust) _min_supplement_case safe-trust 'labels|ok nothing that gives a label reads it' ;;
            *) bad "unclassified safe-$k" ;;
        esac
        continue
    fi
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
# The Hub's "this check was wrong" on the trust route. Not part of the enterprise supplement.
if [ "${1:-}" != --enterprise-supplement ]; then
    if HOME="$T/home-hub-recall" bun "$ROOT/tests/min/fixtures/hub-recall.ts" "$ROOT" >"$T/out-hub-recall.txt" 2>&1; then
        ok "hub-recall"
    else
        sed 's/^/    /' "$T/out-hub-recall.txt" | tail -20
        bad "hub-recall"
    fi
    if HOME="$T/home-newer-store" bun "$ROOT/tests/min/fixtures/hub-newer-store.ts" >"$T/out-newer-store.txt" 2>&1; then
        ok "hub-newer-store"
    else
        sed 's/^/    /' "$T/out-newer-store.txt" | tail -20
        bad "hub-newer-store"
    fi
    # The same question at the command line: loki undo --distrust --check.
    mkdir -p "$T/home-recall"
    if HOME="$T/home-recall" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/recall.ts" >"$T/out-recall.txt" 2>&1 && grep -q '^ok ' "$T/out-recall.txt"; then
        ok "recall"
    else
        sed 's/^/    /' "$T/out-recall.txt" | tail -20
        bad "recall"
    fi
fi
finish
