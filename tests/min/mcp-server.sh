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
# Every file bin/loki's TypeScript side starts a command from, and the two that once closed an import circle, loads first in its own process.
# Plant: DEPLOY_ADAPTERS as a plain object in ship/adapters/index.ts, which ended loki rollback and loki deploy before they began.
first_bad="$(cd "$ROOT/loki-ts/src" && { grep -oE 'import\("\./[^"]+\.ts"\)' cli.ts | sed -E 's/^import\("\.\/(.*)"\)$/\1/'; printf '%s\n' ship/pipeline.ts ship/adapters/host_cli.ts; } | sort -u >"$T/loads-first" \
  && xargs -P 6 -I{} sh -c 'bun -e "await import(process.argv[1]); process.exit(0)" "$PWD/{}" >/dev/null 2>&1 </dev/null || echo "{}"' <"$T/loads-first" | sort | tr '\n' ' ')"
[ "$(wc -l <"$T/loads-first")" -gt 20 ] && [ -z "$first_bad" ] && ok "every command's file loads on its own" || bad "cannot be loaded first (an import circle): $first_bad"

# ---- The Magic Modules Python package behind `loki magic` (stand-in model, no model runs) ----
echo "TEST: magic generate, update, spec and debate"
mkdir -p "$T/magic-py/bin" "$T/magic-py/proj"
printf '#!/bin/sh\necho "quota exceeded"\nexit 1\n' > "$T/magic-py/bin/claude"; chmod +x "$T/magic-py/bin/claude"
cat > "$T/magic-py/drive.py" <<'PY'
import os, sys
from pathlib import Path
root, work = sys.argv[1], Path(sys.argv[2])
sys.path.insert(0, root)
os.environ.pop("LOKI_PROVIDER", None)
from magic.core import generator as G, spec as S, debate as D
from magic.core.freshness import needs_regen

def leg(label, fn):
    try:
        print(("PASS " if fn() else "FAIL ") + label)
    except Exception as exc:
        print(f"FAIL {label}: {type(exc).__name__}: {exc}"[:300])

def raises(kind, fn):
    try:
        fn()
    except kind:
        return True
    return False

proj = work / "proj"
specs, gen = proj / ".loki/magic/specs", proj / ".loki/magic/generated"
specs.mkdir(parents=True)
card, react, wc = specs / "Card.md", gen / "react/Card.tsx", gen / "webcomponent/Card.js"
card.write_text("# Card\nfirst\n")
real = G.ComponentGenerator._invoke_provider
G.ComponentGenerator._invoke_provider = lambda self, prompt: "export const Card = 1;"
update = lambda **kw: G.update_components(project_dir=str(proj), **kw)

def fresh():
    G.generate_component("Card", str(card), target="react", react_out=str(react), project_dir=str(proj))
    return not needs_regen(card, react) and update() == [] and not wc.exists()
leg("a generated component carries the spec hash, so update leaves it alone", fresh)

def stale():
    card.write_text("# Card\nsecond\n")
    return update() == ["Card"] and not needs_regen(card, react) and not wc.exists()
leg("update regenerates a changed spec for the existing target only", stale)
leg("update of an unknown name fails", lambda: raises(ValueError, lambda: update(name="Nope")))

def keep():
    before = card.read_text()
    S.generate_spec("Card", str(card))
    S.generate_spec("Card", str(card), description="other")
    return card.read_text() == before
leg("generate keeps an existing spec", keep)

G.ComponentGenerator._invoke_provider = real
G._model_command = lambda argv, prompt, project_dir: [*argv, prompt]
path0 = os.environ["PATH"]
os.environ["PATH"] = f"{work / 'bin'}:{path0}"
leg("a model CLI that exits non-zero fails generate", lambda: raises(RuntimeError, lambda: G.generate_component("Bad", str(card), react_out=str(work / "Bad.tsx"), project_dir=str(proj))) and not (work / "Bad.tsx").exists())
shot = work / "shot.png"
shot.write_bytes(b"png")
leg("a model CLI that exits non-zero fails the screenshot spec", lambda: raises(RuntimeError, lambda: S.generate_spec("Shot", str(work / "Shot.md"), from_screenshot=str(shot))) and not (work / "Shot.md").exists())

os.environ["PATH"] = str(work / "empty")
def template():
    G.generate_component("Tpl", str(card), react_out=str(work / "Tpl.tsx"), project_dir=str(proj))
    return "LOKI-MAGIC-HASH" in react.read_text() and "LOKI-MAGIC-HASH" not in (work / "Tpl.tsx").read_text()
leg("only a model-written component carries the spec hash, not a template", template)
os.environ["PATH"] = path0

def debate(answer):
    D.DebateRunner._invoke_provider = lambda self, prompt: answer(self)
    return D.run_debate("Card", spec_path=str(card), rounds=1, project_dir=str(proj))

def prose():
    r = debate(lambda self: "I cannot review this.")
    return r["consensus"] is False and bool(r.get("error"))
leg("a debate with no readable review is an error, not consensus", prose)
leg("a review with neither approves nor severity does not approve", lambda: debate(lambda self: '{"issues": []}')["consensus"] is False)

def provider():
    os.environ["LOKI_PROVIDER"] = "opencode"
    seen = []
    debate(lambda self: seen.append(self.provider) or '{"severity": "info", "approves": true}')
    return set(seen) == {"opencode"}
leg("the debate asks the provider of LOKI_PROVIDER", provider)
PY
res="$(HOME="$T/home" python3 -I -B "$T/magic-py/drive.py" "$ROOT" "$T/magic-py" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "magic: ${l#PASS }" ;; FAIL\ *) bad "magic: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS\ *) ;; *) bad "the magic driver printed no result: ${res:0:400}" ;; esac

finish
