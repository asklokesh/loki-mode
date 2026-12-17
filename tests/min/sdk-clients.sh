#!/usr/bin/env bash
# The Python and TypeScript SDKs (sdk/python, sdk/typescript/dist, published by release.yml) against the real Control Plane app on a free
# loopback port: they default to the Control Plane (LOKI_CONTROL_URL, else 127.0.0.1:47821, LOKI_CONTROL_TOKEN), read runs, events and
# the audit log through routes it serves, and refuse before any request what it has no equivalent for, naming what to use instead.
# New file: no tests/min file owns the SDKs (none imported them before the classic server's removal left them on a dead port).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. sdk/python/loki_mode_sdk/client.py: DEFAULT_BASE_URL back to http://localhost:57374: the py defaults leg fails.
#   2. sdk/python/loki_mode_sdk/client.py list_projects: call self._get("/api/projects") again: the py projects leg and
#      "refused methods send no request" fail.
#   3. sdk/typescript/src/client.ts queryAudit: back to GET /api/v2/audit (dist rebuilt): the ts audit leg and "audit goes to /v1/audit" fail.
#   4. sdk/typescript/src/client.ts: change any string or signature without rebuilding dist: "dist matches a fresh compile of src" fails and names the file.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need node
need python3
[ -d "$ROOT/packages/control-plane/node_modules" ] || { echo "sdk-clients: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }

echo "TEST: Python and TypeScript SDKs against the Control Plane"

mkdir -p "$T/sdk"
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/sdk-clients.ts" "$ROOT" "$T/sdk" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# The tracked TypeScript dist is what npm users get between releases: it must say what src says (release.yml rebuilds it from src).
if grep -q "57374" "$ROOT/sdk/typescript/dist/client.js" "$ROOT/sdk/python/loki_mode_sdk/client.py" 2>/dev/null && grep -q "DEFAULT_BASE_URL = .http://localhost:57374" "$ROOT/sdk/typescript/dist/client.js" "$ROOT/sdk/python/loki_mode_sdk/client.py" 2>/dev/null; then
    bad "an SDK still defaults to port 57374"
else
    ok "no SDK defaults to port 57374"
fi

# dist is committed and release.yml rebuilds it, so a src change that skips the rebuild leaves npm users on the old behaviour. Compile src into a
# temp folder with the compiler installed under loki-ts (its own lockfile decides the version, not sdk/typescript/package-lock.json, which only
# pins the version the release workflow uses) and compare the emitted .js and .d.ts. A different compiler version can emit different code, so
# the failure message prints both versions. The .map files hold paths relative to the output folder, so only the code is compared.
TSC="$ROOT/loki-ts/node_modules/.bin/tsc"
pin="$(sed -n '/"node_modules\/typescript": {/,/}/s/.*"version": "\([^"]*\)".*/\1/p' "$ROOT/sdk/typescript/package-lock.json")"; pin="${pin%%$'\n'*}"
if [ -x "$TSC" ]; then
    have="$("$TSC" -v 2>/dev/null)"; have="${have#Version }"
    mkdir -p "$T/sdk-dist"
    if (cd "$ROOT/sdk/typescript" && "$TSC" -p tsconfig.json --outDir "$T/sdk-dist") > "$T/sdk-dist.log" 2>&1; then
        stale=""
        for f in "$T/sdk-dist"/*.js "$T/sdk-dist"/*.d.ts; do
            cmp -s "$f" "$ROOT/sdk/typescript/dist/${f##*/}" || stale="$stale ${f##*/}"
        done
        for f in "$ROOT/sdk/typescript/dist"/*.js "$ROOT/sdk/typescript/dist"/*.d.ts; do
            [ -e "$T/sdk-dist/${f##*/}" ] || stale="$stale ${f##*/}(no longer in src)"
        done
        if [ -z "$stale" ]; then ok "sdk/typescript/dist matches a fresh compile of src"
        else bad "sdk/typescript/dist is older than src in:$stale (loki-ts compiler $have, sdk lockfile ${pin:-unknown}); run tsc in sdk/typescript"; fi
    else
        bad "sdk/typescript does not compile with $have: $(tail -3 "$T/sdk-dist.log" | tr '\n' ' ')"
    fi
else
    bad "no TypeScript compiler at loki-ts/node_modules/.bin/tsc (sdk lockfile pins ${pin:-unknown}); run 'bun install --cwd loki-ts --frozen-lockfile'"
fi

finish
