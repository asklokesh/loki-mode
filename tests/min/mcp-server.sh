#!/usr/bin/env bash
# The Loki MCP server in TypeScript (loki-ts/src/mcp, started by `loki mcp`): its tool list equals server.json and docs/dev/mcp-capabilities.md, the result
# contract (errors with a code and a hint, stored text under untrusted_content, results cut to the byte cap), paths held inside the project, every tool group on made-up
# projects, read-only mode, the loopback HTTP transport with its bearer token, `loki mcp install`, and the language-server proxy (`loki mcp lsp`) on a stand-in
# language server. New file: no tests/min file owns the MCP server (cli-entrypoints.sh only checks that `loki mcp --help` answers).
# Offline and hermetic: stand-ins for bin/loki, the Hub, graphify, the managed-memory client and the language servers; no model runs.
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
#  11. loki-ts/src/mcp/lsp.ts (document sync): never send didChange: the lsp leg's edited-file diagnostics check fails.
#  12. loki-ts/src/mcp/lsp.ts (framing): wrong Content-Length: every lsp leg fails.
#  13. .mcp.json: command python3, args -m mcp.server (#970): the entry-point leg fails.
#  14. loki-ts/src/providers/mcp_config.ts buildBundle: command python3 again: the bundle leg fails (the bash helper's bundle is checked the same way).
#  16. loki-ts/src/mcp/tools_run.ts runLokiBin: spawnSync again (the server stands still and 1 MB of output stops the run): the run leg fails.
#  17. tools_run.ts git helper: drop maxBuffer (a diff over 1 MB is not read): the run leg fails. 18. DROPPED_ENV without LOKI_MCP_AUTH_TOKEN: the run leg fails.
#  19. server.ts serveHttp: skip loopbackRequest: the http leg fails (a page of another site is served).
#  20. tools_code.ts CODE_TOOLS: add a tool that server.json does not name: the tool-count leg fails.
#  23. server.ts serveStdio: do not wait for inFlight: the upgrade leg fails. 24. commands/mcp.ts: refuse --yes: the upgrade leg fails.
#  25. lsp.ts dispatchLsp: wait for the request before it: the lsp concurrency leg fails.
#  15. docker/Dockerfile: add back `COPY --chown=loki:loki mcp/ ./mcp/`: the entry-point leg fails.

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

# ---- Every entry point starts the TypeScript server (#970) ----
echo "TEST: MCP entry points"
ep_bad=""
for f in .mcp.json plugins/loki-mode/.mcp.json; do
    grep -qiE 'python|mcp\.server|lsp_proxy|BOOTSTRAP' "$ROOT/$f" && ep_bad="$ep_bad $f"
    python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1]))["mcpServers"]; assert all(v["command"]=="loki" and v["args"][0]=="mcp" for v in d.values())' "$ROOT/$f" 2>/dev/null || ep_bad="$ep_bad $f(command)"
done
[ -z "$ep_bad" ] && ok ".mcp.json and the plugin's .mcp.json start loki mcp, no Python and no bootstrap flag" || bad "an MCP config does not start the TypeScript server:$ep_bad"
ep_bad=""
for f in docker/Dockerfile docker/Dockerfile.sandbox; do
    grep -qE 'mcp/|requirements\.txt' "$ROOT/$f" && ep_bad="$ep_bad $f"
done
[ -z "$ep_bad" ] && ok "the Docker images copy no mcp/ folder and install no Python MCP requirements" || bad "a Dockerfile still carries the Python MCP server:$ep_bad"
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); a=d["packages"][0]["packageArguments"]; assert d["packages"][0]["runtimeHint"]=="npx" and a==[{"type":"positional","value":"mcp"}]' "$ROOT/server.json" 2>/dev/null \
    && ok "server.json starts the package with npx loki-mode mcp" || bad "server.json packageArguments are not 'mcp'"
mkdir -p "$T/bundle-ts" "$T/bundle-sh"
ts_cfg="$(cd "$ROOT/loki-ts" && bun -e 'import { mcpConfigPath } from "./src/providers/mcp_config.ts"; console.log(mcpConfigPath(process.argv[1]))' "$T/bundle-ts" 2>&1)"
sh_cfg="$(cd "$T/bundle-sh" && TARGET_DIR="$T/bundle-sh" bash -c '. "$1/autonomy/lib/mcp-config.sh" && loki_mcp_config_path' _ "$ROOT" 2>&1)"
for cfg in "$ts_cfg" "$sh_cfg"; do
    python3 -I -c 'import json,sys,os; d=json.load(open(sys.argv[1]))["mcpServers"]; r=sys.argv[2]; b=os.path.join(r,"bin","loki"); assert d["loki-mode"]=={"command":b,"args":["mcp"]}, d; assert all(v["command"]==b and v["args"][0]=="mcp" for v in d.values()), d' "$cfg" "$ROOT" 2>/dev/null \
        && ok "the per-run MCP bundle ($(basename "$(dirname "$(dirname "$cfg")")")) starts bin/loki mcp" || bad "the per-run MCP bundle does not start bin/loki mcp: $cfg"
done
! grep -q 'MCP SDK' "$ROOT/loki-ts/src/commands/doctor.ts" && ok "loki doctor does not look for a Python MCP SDK" || bad "loki doctor still reports the Python MCP SDK"
no_py="$(cd "$ROOT" && git ls-files 'mcp/*' autonomy/mcp-launch.sh | head -3 | tr '\n' ' ')"
[ -z "$no_py" ] && ok "no Python MCP server file is tracked (mcp/, autonomy/mcp-launch.sh)" || bad "tracked Python MCP files remain: $no_py"
bun_less="$(PATH=/usr/bin:/bin "$ROOT/autonomy/loki" mcp 2>&1 </dev/null)"; bun_rc=$?
{ [ "$bun_rc" = 2 ] && case "$bun_less" in *"needs bun"*) true ;; *) false ;; esac; } && ok "without bun the bash fallback of loki mcp says it needs bun and exits 2" || bad "bash cmd_mcp without bun: rc $bun_rc: $bun_less"

# ---- The dropped code search and its scripts ----
gone="$(cd "$ROOT" && git ls-files tools/index-codebase.py tools/token-guard.py tools/estimate-run.py tools/model-advisor.py tools/calibration-audit.py tools/preflight.sh | tr '\n' ' ')"
[ -z "$gone" ] && ok "the six dropped scripts are not tracked" || bad "tracked again: $gone"
! grep -qiE 'chroma|python3|index-codebase|loki_code_search' "$ROOT/loki-ts/src/mcp/tools_code.ts" && ok "no code tool needs a container or Python" || bad "tools_code.ts names ChromaDB, python3 or a dropped tool"
! grep -q 'adapters/index' "$ROOT/loki-ts/src/ship/credentials.ts" && ok "credentials.ts reads the names from their owners" || bad "credentials.ts imports adapters/index.ts again (the import circle)"
# The two files that could not be loaded first while that circle stood. Plant: credentials.ts with isAdapterCredential from ./adapters/index.ts.
first_bad=""; for f in ship/pipeline.ts ship/adapters/host_cli.ts; do bun -e 'await import(process.argv[1])' "$ROOT/loki-ts/src/$f" >/dev/null 2>&1 </dev/null || first_bad="$first_bad $f"; done
[ -z "$first_bad" ] && ok "the deploy pipeline and the host tools each load on their own" || bad "cannot be loaded first (an import circle):$first_bad"

finish
