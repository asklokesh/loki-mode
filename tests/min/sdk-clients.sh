#!/usr/bin/env bash
# The Python and TypeScript SDKs (sdk/python, sdk/typescript/dist, published by release.yml) against the real Control Plane app on a free
# loopback port: they default to the Control Plane (LOKI_CONTROL_URL, else 127.0.0.1:47821, LOKI_CONTROL_TOKEN), read runs, events, tasks and
# the audit log through routes it serves, and refuse before any request what it has no equivalent for, naming what to use instead.
# New file: no tests/min file owns the SDKs (none imported them before the classic server's removal left them on a dead port).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. sdk/python/loki_mode_sdk/client.py: DEFAULT_BASE_URL back to http://localhost:57374: the py defaults leg fails.
#   2. sdk/python/loki_mode_sdk/client.py list_projects: call self._get("/api/projects") again: the py projects leg and
#      "refused methods send no request" fail.
#   3. sdk/typescript/src/client.ts queryAudit: back to GET /api/v2/audit (dist rebuilt): the ts audit leg and "audit goes to /v1/audit" fail.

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

finish
