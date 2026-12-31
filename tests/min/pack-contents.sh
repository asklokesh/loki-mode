#!/usr/bin/env bash
# npm tarball contents: `npm pack --dry-run --json --ignore-scripts` (no lifecycle
# hooks, so nothing is built or rewritten). Asserts every package.json "files" entry
# resolves to something on disk (paths produced only at publish time are listed in
# BUILT_AT_PUBLISH), the runtime-critical entries are packed, and no test code,
# bytecode, cache directory or stale doc tree is packed.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. add "tests/test-server-json-current.sh" to package.json "files": the
#      forbidden-entry check must fail.
#   2. remove "tests/detect-mock-problems.sh" from package.json "files": the
#      required-entry check must fail.
#   3. create docs/SYNERGY-ROADMAP.md: the internal-doc check must fail.
#   4. mkdir web-app (nothing tracked in it): the Purple Lab removal check must fail, naming web-app/ as an untracked local folder.
#   4b. track a file under web-app/: the same check must fail as a product fault (the folder is part of the checkout).
#   6. add "mcp/" to package.json "files" and create mcp/server.py: the Python MCP server check must fail (#970).
#   5. touch dashboard/server.py: the classic dashboard removal check must fail.
#   6. add "@anthropic-ai/claude-agent-sdk": "0.3.336" under optionalDependencies in package.json: the agent binary check must fail (#901).
#   8. git checkout v13.0.1 -- autonomy/verify.sh: the old verifiers check must fail (#947).
#   7. blank one "integrity" in loki-ts/data/agent-sdk/package-lock.json: the fetch pin check must fail (#901).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need npm
need python3
cd "$ROOT" || exit 2

echo "TEST: npm pack contents"

# Exercise the file list with real local debris, without creating it in the checkout.
cache_case="$T/cache-case"
mkdir -p "$cache_case/autonomy/lib/__pycache__" "$cache_case/tools"
cp package.json "$cache_case/"
for f in autonomy/lib/source.py autonomy/lib/old.pyc tools/old.pyo autonomy/lib/__pycache__/interrupted; do
    printf 'fixture\n' > "$cache_case/$f"
done
if (cd "$cache_case" && npm pack --offline --dry-run --json --ignore-scripts > "$T/cache.json") &&
   python3 -I -c 'import json, sys; sys.exit({f["path"] for f in json.load(open(sys.argv[1]))[0]["files"]} != {"package.json", "autonomy/lib/source.py"})' "$T/cache.json" &&
   [ -s "$cache_case/autonomy/lib/old.pyc" ]; then
    ok "npm excludes bytecode and interrupted caches without deleting local files"
else bad "npm must keep Python sources and exclude generated caches without lifecycle scripts"; fi

npm pack --dry-run --json --ignore-scripts > "$T/pack.json" 2> "$T/pack.err" \
    || { bad "npm pack --dry-run failed: $(head -3 "$T/pack.err")"; finish; exit $?; }

out="$(python3 -I - "$T/pack.json" "$ROOT" <<'PY'
import glob, json, os, re, sys
pack, root = sys.argv[1:3]
entries = {f["path"]: f["size"] for f in json.load(open(pack))[0]["files"]}
pkg = json.load(open(os.path.join(root, "package.json")))
os.chdir(root)

# Produced by `npm run prepublishOnly` in release.yml, absent from a source checkout.
# loki-ts/dist is not committed: scripts/local-ci.sh builds it before this test, so it must be
# present on disk and in the tarball here (a missing build fails the required-entry check below).
BUILT_AT_PUBLISH = {
    "packages/control-plane/dist/server.js",
    "packages/control-plane/dist/pg-worker.js",
    "packages/control-plane/ui/dist/",
}

def res(label, ok, detail=""):
    print(("OK " if ok else "NO ") + label + ((" :: " + detail) if detail else ""))

missing = []
for f in pkg["files"]:
    if f in BUILT_AT_PUBLISH or f.startswith("!"):
        continue
    if any(c in f for c in "*?["):
        hit = glob.glob(f, recursive=True)
    else:
        hit = [f] if os.path.exists(f) else []
    if not hit:
        missing.append(f)
res("every package.json files entry resolves on disk", not missing, " ".join(missing))

required = [
    "bin/loki", "bin/loki-mode.js", "SKILL.md", "VERSION", "package.json",
    "LICENSE", "COMMERCIAL-TERMS.md",  # LICENSE incorporates these terms by reference.
    "loki-ts/dist/loki.js", "providers/model_catalog.json", "autonomy/loki",
    "skills/fixtures/demo-receipt/receipt.json", "skills/fixtures/demo-receipt/events.jsonl",
    "skills/fixtures/demo-receipt/pubkey.jwk",
    "benchmarks/seeded-defects/manifest.json",
    "scripts/verify-pr-sandbox.sh",
    "docs/loki.yaml.example",  # printed by `loki config example`
    "scripts/sync-to-vibe-kanban.sh",  # run by path by `loki export vibe-kanban`
    "tests/detect-mock-problems.sh", "tests/detect-test-mutations.sh",
    "tests/detect-semantic-test-problems.sh", "tests/detect-invariant-violations.sh",
    "tests/detect-hallucinated-deps.sh",
]
# Purple Lab (web-app/, `loki web`) was removed in 11.178.0: the folder must stay gone and unlisted. A web-app/ folder with no tracked
# file is a leftover in this checkout (an old build, a local copy), not the product: the failure says so, so it is not read as a regression (#797).
import subprocess
webapp_files = [f for f in pkg["files"] if f.startswith("web-app")]
webapp_tracked = subprocess.run(["git", "ls-files", "--", "web-app"], capture_output=True, text=True).stdout.split()
webapp_packed = [e for e in entries if e.startswith("web-app/")]
webapp_detail = " ".join(webapp_files)
if os.path.exists("web-app") and not webapp_tracked and not webapp_files and not webapp_packed:
    webapp_detail = "environment, not the product: web-app/ is an untracked local folder in this checkout (git tracks no file in it); remove it and run again"
elif webapp_tracked:
    webapp_detail = ("product: web-app/ has %d tracked file(s), e.g. %s " % (len(webapp_tracked), webapp_tracked[0]) + webapp_detail).strip()
res("Purple Lab is removed: no web-app/ folder and no web-app entry in package.json files",
    not os.path.exists("web-app") and not webapp_files and not webapp_packed, webapp_detail)

# The classic Python dashboard server was removed (#677): the tarball has no dashboard/ folder.
classic = [e for e in entries if e in ("dashboard/server.py", "dashboard/requirements.txt", "dashboard/Dockerfile", "dashboard/auth.py") or e.startswith("collab/")]
classic_listed = [f for f in pkg["files"] if f in ("dashboard/requirements.txt",) or f.startswith("collab")]
res("the classic dashboard server is removed: no dashboard/server.py, requirements.txt, auth.py or collab/ packed or listed",
    not classic and not classic_listed and not os.path.exists("dashboard/server.py") and "autonomy/lib/project_registry.py" in entries and "autonomy/lib/audit_verify.py" in entries,
    " ".join(classic + classic_listed))

# The slimming release: memory/ and learning/ ship in no channel, and dead modules are gone.
GONE = ["dashboard/failure_extractor.py", "dashboard/prompt_optimizer.py", "tools/audit-docs.py",
        "providers/managed.py", "agents/managed_registry.py", "tools/hybrid_search.py", "tools/bench_memory_retrieval.py", "autonomy/hooks/store-episode.sh",
        "magic/core/memory_bridge.py",
        "autonomy/voice.sh", "autonomy/migration-agents.sh", "autonomy/issue-parser.sh", "autonomy/hooks/quality-gate.sh",
        "autonomy/hooks/track-metrics.sh", "autonomy/openspec-adapter.py", "skills/openspec-integration.md",
        "events/bus.py", "events/bus.ts", "events/__init__.py",
        "completions/_loki", "completions/loki.bash", "state/sqlite_backend.py", "state/__init__.py", "autonomy/tui.sh",
        "dashboard/migration_engine.py", "magic/core/prd_scanner.py", "tools/tool-index.py", "tools/regen-state-machine-refs.py",
        "scripts/dogfood-stats.sh", "tools/cost-attribute.py", "tools/run-replay.py",
        "tools/index-codebase.py", "tools/token-guard.py", "tools/estimate-run.py", "tools/model-advisor.py", "tools/calibration-audit.py", "tools/preflight.sh",
        "dashboard/api_releases.py", "dashboard/rigour_integration.py",
        "dashboard/__init__.py", "dashboard/registry.py", "dashboard/audit.py", "tools/outcome-router.py"]
gone_packed = [e for e in entries if e.startswith(("memory/", "learning/")) or e in GONE]
gone_listed = [f for f in pkg["files"] if f.startswith(("memory", "learning", "state", "completions")) or f in GONE]
res("memory/, learning/ and the removed modules are not packed or listed (%d files packed)" % len(entries),
    not gone_packed and not gone_listed and not any(os.path.exists(f) for f in GONE),
    " ".join(gone_packed + gone_listed))

have = set(entries)
missing_or_empty = [r for r in required if entries.get(r, 0) <= 0]
res("required files are packed and nonempty", not missing_or_empty, " ".join(missing_or_empty))
chunks = {n for e in have if re.match(r"loki-ts/dist/[^/]+\.js$", e) for n in re.findall(r"loki-[0-9a-f]{16}\.js", open(e, encoding="utf-8").read())}
lost = sorted(n for n in chunks if "loki-ts/dist/" + n not in have)
res("every chunk the packed dist names is packed (%d)" % len(chunks), chunks and not lost, " ".join(lost[:8]))

forbidden = []
for e in entries:
    if e.endswith((".pyc", ".pyo")) or "__pycache__" in e:
        forbidden.append(e)
        continue
    if re.search(r"(^|/)tests?/", e) and not re.match(r"tests/detect-[a-z-]+\.sh$", e):
        forbidden.append(e); continue
    if re.search(r"(\.test\.|\.spec\.|_test\.)(js|ts|py)$", e) or re.search(r"(^|/)test_[^/]+\.py$", e):
        forbidden.append(e); continue
    if e.startswith(("docs/v11/", "docs/certification/", "eval/", "demo/", "examples/", "vscode-extension/", "node_modules/")):
        forbidden.append(e)
res("no test code, bytecode, cache or stale doc tree is packed", not forbidden, " ".join(forbidden[:8]))

py_mcp = [e for e in entries if e.startswith("mcp/")]
res("no Python MCP server is packed: the MCP server is TypeScript, in loki-ts/dist", not py_mcp, " ".join(py_mcp[:8]))

# #946, #947: one verifier. The old shell and Python ones and what only they used are neither packed nor named by anything that ships.
old_verifiers = ["autonomy/verify.sh"] + ["autonomy/lib/%s.py" % n for n in ("proof-verify", "fast_verify", "no_mock_scan", "tree_digest", "workspace_diff")]
packed = [e for e in entries if e in old_verifiers]
named = re.compile(r"autonomy/verify\.sh|(?<![\w-])(?:proof-verify|fast_verify|no_mock_scan)\b")
callers = []
for e in entries:
    if not (e.endswith((".sh", ".py", ".ts", ".js", ".json", ".yml")) or e in ("autonomy/loki", "bin/loki")) or e.startswith("loki-ts/dist/"):
        continue
    with open(e, encoding="utf-8", errors="replace") as fh:
        if named.search(fh.read()):
            callers.append(e)
res("the old verifiers are gone: not in the checkout, not packed, and no shipped file names one", not packed and not callers and not any(os.path.exists(f) for f in old_verifiers), " ".join(packed + callers))

# One workspace runner: the first one and what only it used are neither packed nor named by anything that ships.
old_runner = ["autonomy/lib/%s.py" % n for n in ("workspace", "workspace_comment", "outcome_contract")]
named_runner = re.compile(r"autonomy/lib/workspace\.py|(?<![\w-])(?:workspace_comment|outcome_contract)\b")
found = [e for e in entries if e in old_runner or os.path.exists(e) and e.endswith((".sh", ".py", ".ts", ".js", ".json", ".yml")) and not e.startswith("loki-ts/dist/") and named_runner.search(open(e, encoding="utf-8", errors="replace").read())]
res("the first workspace runner is gone: not in the checkout, not packed, and no shipped file names it", not found and not any(os.path.exists(f) for f in old_runner), " ".join(found))

internal = [e for e in entries if e.startswith("internal/")
            or re.search(r"(ROADMAP|BACKLOG|STRATEGY|MOAT|COMPETITIVE|SCORECARD)[^/]*\.(md|html|txt|json)$", e.split("/")[-1], re.I)]
res("no internal roadmap, moat, strategy or competitor doc is packed", not internal, " ".join(internal[:8]))

# #901: the agent binary (391 MB) is fetched on first use, so no package that carries it is in the install's dependency set, and the pin that fetches it is packed.
dep_set = {}
for kind in ("dependencies", "optionalDependencies", "peerDependencies"):
    dep_set.update(pkg.get(kind) or {})
carriers = sorted(d for d in dep_set if d.startswith("@anthropic-ai/claude-agent-sdk"))
locked = sorted(k for k in json.load(open("package-lock.json"))["packages"] if "claude-agent-sdk" in k)
res("the agent binary is not in the packed install's dependency set or its lock", not carriers and not locked, " ".join(carriers + locked))
pin_lock = json.load(open("loki-ts/data/agent-sdk/package-lock.json"))["packages"]
pins = [k for k in pin_lock if "claude-agent-sdk-" in k]
res("the fetch pin is packed, and every platform package in it has a version and a sha512",
    "loki-ts/data/agent-sdk/package-lock.json" in have and "loki-ts/data/agent-sdk/package.json" in have and len(pins) >= 6
    and all(str(pin_lock[k].get("integrity", "")).startswith("sha512-") and pin_lock[k].get("version") for k in pins), " ".join(pins))

# The marks of the VERIFIED label come from a syntax tree: the grammar files are packed, are the ones their maintainers published, and give a tree; an install without them gives the reason and no tree.
import hashlib, tempfile
grammars = re.findall(r'\["([\w-]+\.wasm)", "([0-9a-f]{64})"\]', open("loki-ts/src/util/syntax_tree.ts", encoding="utf-8").read())
def node(script, *args):  # the grammar files are kept brotli-compressed; python has no brotli of its own
    return subprocess.run(["node", "-e", script, *args], capture_output=True, check=True).stdout
def published(n):
    return node('process.stdout.write(require("zlib").brotliDecompressSync(require("fs").readFileSync(process.argv[1])))', "loki-ts/data/grammars/" + n + ".br")
off = [n for n, h in grammars if "loki-ts/data/grammars/" + n + ".br" not in have or hashlib.sha256(published(n)).hexdigest() != h]
res("the grammar files are packed with their licences, each with its published SHA-256 (%d)" % len(grammars), len(grammars) >= 4 and not off and "loki-ts/data/grammars/LICENSE.txt" in have, " ".join(off))
def trees(extra):
    ask = 'const { treeOf } = await import(process.argv[1]); for (const p of ["a.mjs", "a.ts", "a.tsx", "a.zig"]) { const t = await treeOf(p, "const a = 1;"); console.log("root" in t ? t.root.type : t.why); }'
    return subprocess.run(["bun", "-e", ask, os.path.abspath("loki-ts/src/util/syntax_tree.ts")], capture_output=True, text=True, env={**os.environ, **extra}).stdout.strip().split("\n")
none = "Loki has no grammar for its language"
got = trees({})
res("a JavaScript, a TypeScript and a TSX file give a tree, another language the reason", got == ["program"] * 3 + [none], " | ".join(got))
with tempfile.TemporaryDirectory() as d:
    got = trees({"LOKI_GRAMMARS_DIR": d})
    res("without the grammar files there is no tree, and the reason names the file", got == ["the grammar file web-tree-sitter.wasm is missing from this install"] * 3 + [none], " | ".join(got))
    for n, _ in grammars:
        if "javascript" in n:  # a readable stream of other bytes
            node('const fs = require("fs"), z = require("zlib"); fs.writeFileSync(process.argv[2], z.brotliCompressSync(Buffer.concat([z.brotliDecompressSync(fs.readFileSync(process.argv[1])), Buffer.from("x")])))', "loki-ts/data/grammars/" + n + ".br", os.path.join(d, n + ".br"))
        else:
            open(os.path.join(d, n + ".br"), "wb").write(open("loki-ts/data/grammars/" + n + ".br", "rb").read())
    got = trees({"LOKI_GRAMMARS_DIR": d})
    res("a grammar file that is not the published one gives no tree", got == ["the grammar file tree-sitter-javascript.wasm is not the one Loki was built with", "program", "program", none], " | ".join(got))

res("no ask-tools-server.js in the tarball", not any(e.endswith("ask-tools-server.js") for e in entries))
res("build:server bundles the server once", "ask-tools-server" not in open("packages/control-plane/package.json").read() and "ask-tools-server" not in open("package.json").read())
if os.path.exists("packages/control-plane/dist/server.js"):
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        db = os.path.join(d, "control.db")
        open(db, "w").close()
        env = {k: v for k, v in os.environ.items() if k not in ("PORT", "LOKI_CONTROL_DB_URL")}
        env.update(LOKI_CONTROL_DB=db, HOME=d)
        p = subprocess.Popen(["bun", os.path.abspath("packages/control-plane/dist/server.js"), "--ask-tools"], cwd=d, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        init = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "guard", "version": "0"}}}) + "\n"
        try:
            out, err = p.communicate(init, timeout=30)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
        try:
            name = json.loads(out.split("\n")[0])["result"]["serverInfo"]["name"]
        except Exception:
            name = None
        res("dist/server.js --ask-tools answers initialize and starts no Hub", name == "loki-ask" and "loki-control listening" not in out and p.returncode == 0, (err or out)[:200])

size = json.load(open(pack))[0]["size"]
# 12 MB since the Ask tools start from the Hub server file: company sign-in, the signer and the protocol client are bundled into the Hub server and the engine (11086809 bytes measured 2026-12-24)
res("tarball is under 12 MB (%d bytes)" % size, size < 12 * 1024 * 1024)
PY
)" || { bad "could not check the npm package contents"; finish; exit $?; }
printf '%s\n' "$out" | while IFS= read -r l; do
    case "$l" in
        "OK "*) ok "${l#OK }" ;;
        "NO "*) bad "${l#NO }" ;;
    esac
done
# the loop above runs in a subshell, so count again here for the exit status
nok="$(printf '%s\n' "$out" | grep -c '^OK ')"
nno="$(printf '%s\n' "$out" | grep -c '^NO ')"
_min_pass=$((_min_pass + nok)); _min_fail=$((_min_fail + nno))

finish
