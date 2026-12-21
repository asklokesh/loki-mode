#!/usr/bin/env bash
# The Loki MCP server in TypeScript (loki-ts/src/mcp, started by `loki mcp`): its tool list equals server.json and docs/dev/mcp-capabilities.md, the result
# contract (errors with a code and a hint, stored text under untrusted_content, results cut to the byte cap), paths held inside the project, every tool group on made-up
# projects, read-only mode, the loopback HTTP transport with its bearer token, `loki mcp install`, and the language-server proxy (`loki mcp lsp`) on a stand-in
# language server. New file: no tests/min file owns the MCP server (cli-entrypoints.sh only checks that `loki mcp --help` answers).
# Offline and hermetic: stand-ins for bin/loki, ChromaDB, the Hub, graphify, the managed-memory client and the language servers; no model runs.
#
# Planted defects used to prove this test can fail (each committed first, then reverted by file):
#   1. server.json: drop one name from _meta tools: the tool-count leg fails.
#   2. loki-ts/src/mcp/registry.ts: drop ...MAGIC_TOOLS: the tool-count leg fails.
#   3. loki-ts/src/mcp/contract.ts markUntrusted: return text unchanged: the contract leg (untrusted_content) fails.
#   4. loki-ts/src/mcp/contract.ts capResult: return text unchanged: the contract leg (byte cap) fails.
#   5. loki-ts/src/mcp/contract.ts validatePath: skip the symlink check: the paths leg fails (the tool writes through a symlinked .loki).
#   6. loki-ts/src/mcp/tools_cp.ts defaultTransport: redirect "follow": the control plane leg fails (a redirect carries the token to another host).
#   7. loki-ts/src/mcp/server.ts buildServer: do not filter by readOnly: the read-only leg fails.
#   8. loki-ts/src/mcp/server.ts serveHttp: skip the bearer check: the http leg fails.
#   9. loki-ts/src/mcp/tools_magic.ts PLACEMENT_RE: accept anything: the magic leg fails (a bad placement reaches loki).
#  10. loki-ts/src/mcp/tools_memory.ts: capture without scrub: the memory leg fails (a secret reaches the episode).
#  11. loki-ts/src/mcp/lsp.ts (document sync): never send didChange: the lsp leg's edited-file diagnostics check fails.
#  12. loki-ts/src/mcp/lsp.ts (framing): wrong Content-Length: every lsp leg fails.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need node
need python3
need git
cd "$ROOT" || exit 2

echo "TEST: MCP server (loki mcp), offline, hermetic HOME"

mkdir -p "$T/mcp-work"
res="$(HOME="$T/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/mcp-server.ts" "$ROOT" "$T/mcp-work" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS\ *) ;; *) bad "the MCP fixture printed no result: ${res:0:400}" ;; esac

if [ -f "$ROOT/tests/min/fixtures/mcp-lsp.ts" ]; then
    mkdir -p "$T/lsp-work"
    res="$(HOME="$T/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/mcp-lsp.ts" "$ROOT" "$T/lsp-work" 2>&1)"
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "lsp: ${l#PASS }" ;; FAIL\ *) bad "lsp: ${l#FAIL }" ;; esac
    done <<< "$res"
    case "$res" in *PASS\ *) ;; *) bad "the lsp fixture printed no result: ${res:0:400}" ;; esac
fi

finish
