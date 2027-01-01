#!/usr/bin/env bash
# Real CLI, Git and model-call boundary. The fake model receives only this fixture.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need python3
need git
mkdir -p "$T/bin" "$T/project/tests"
cd "$T/project" || exit 2
git init -q -b main
printf 'number=1\n' > a.py
printf 'other=2' > b.py
printf 'assert True\n' > tests/test_a.py
git add .
git -c user.name=fixture -c user.email=test@example.org commit -qm initial
cat > "$T/bin/claude" <<'FAKE'
#!/bin/bash
[ "$1" = --version ] && { echo 2.1.358; exit; }
python3 -IB -c '
import json,os,sys
args=sys.argv
assert args[args.index("--tools")+1]=="" and "--strict-mcp-config" in args
d=json.load(sys.stdin)
assert d["files"]["a.py"]=="number=1\n"
if d["request"]=="competing": open(d["create"],"w").write("prior")
if d["request"]=="race": open("b.py","w").write("someone else")
print(json.dumps({"total_cost_usd":0.01,"modelUsage":{"fake":{}},"result":os.environ["ANSWER"]}))
' "$@"
FAKE
chmod +x "$T/bin/claude"
export PATH="$T/bin:$PATH"
unset LOKI_PROVIDER
invoke(){ bash "$ROOT/bin/loki" edit --bounded --json "$1" >"$T/result" 2>"$T/error"; }
export ANSWER='[{"path":"a.py","old":"number=1","new":"number=3"},{"path":"b.py","old":"2","new":"4"}]'
if ! invoke "gh""p_$(printf 'aB2%.0s' {1..12})" && grep -q 'input would be masked' "$T/error" && git diff --quiet; then ok 'Claude refuses a masked edit before sending'; else bad 'masked Claude edit'; fi
if invoke change && grep -q PATCH_APPLIED_UNVERIFIED "$T/result" && [ "$(cat a.py)" = number=3 ] && [ "$(cat b.py)" = other=4 ]; then ok 'applies both original spans with no final newline'; else bad 'multi-file edit'; fi
git restore -- a.py b.py
mkdir -p .loki/state
printf 'pi\n' >.loki/state/provider
if ! invoke change && grep -q 'Claude Code adapter' "$T/result"; then ok 'honors a different saved provider'; else bad 'provider mismatch'; fi
export LOKI_PROVIDER=claude
printf '.loki/\n' >>.git/info/exclude
for edit in '{"path":"tests/test_a.py","old":"True","new":"False"}' '{"path":"../a.py","old":"1","new":"2"}' '{"path":"b.py","old":"missing","new":"0"}' '{"path":"a.py","old":"1","new":"0"}'; do
    ANSWER="[{\"path\":\"a.py\",\"old\":\"number=1\",\"new\":\"number=3\"},$edit]"
    if ! invoke change && grep -q '0.01' "$T/result" && git diff --quiet; then ok "refuses whole batch and keeps price $edit"; else bad "invalid edit $edit"; fi
done
create_one(){ bash "$ROOT/bin/loki" edit --bounded --json --create "$1" "$2" >"$T/result" 2>"$T/error"; }
ANSWER=$'answer = "one\ftwo"'
if create_one result.py create && grep -q PATCH_APPLIED_UNVERIFIED "$T/result" &&
    [ "$(cat result.py)" = "$ANSWER" ] && git diff --cached --quiet &&
    [ "$(git ls-files --others --exclude-standard)" = result.py ]; then ok 'creates one named file without staging'; else bad 'create one source'; fi
rm -f result.py
printf 'ignored.py\n' >>.git/info/exclude
for target in a.py A.py tests/new.py nested/new.py ../escape.py ignored.py credentials.py; do
    if ! create_one "$target" create && grep -q '"usd": null' "$T/result" && git diff --quiet; then
        ok "refuses $target before the model call"
    else bad "unsafe target $target"; fi
done
if ! create_one result.py competing && [ "$(cat result.py)" = 'prior' ]; then ok 'does not overwrite concurrent file'; else bad 'create race'; fi
rm -f result.py
if ! ANSWER='```python' create_one result.py create && [ ! -e result.py ]; then ok 'rejects fenced response'; else bad 'unexpected source'; fi
if ANSWER=$'```python\nanswer = 42\n```' create_one result.py create &&
    [ "$(cat result.py)" = 'answer = 42' ]; then ok 'one complete code fence'; else bad 'complete source wrapper'; fi
rm -f result.py
if ! ANSWER=$'```python\nwrong\n```\n```python\nother\n```' create_one result.py create && [ ! -e result.py ]; then ok 'no ambiguous multiple blocks'; else bad 'multiple blocks'; fi
ANSWER='[{"path":"a.py","old":"1","new":"2"}]'
if ! invoke race && [ "$(cat b.py)" = 'someone else' ] && git diff --quiet -- a.py; then ok 'preserves concurrent edits'; else bad 'checkout changed'; fi
if ! invoke dirty && grep -q 'clean Git' "$T/result"; then ok 'dirty checkout rejected'; else bad 'dirty checkout'; fi
# A normal edit may create a module. The summary must include new untracked
# files without staging them, counting prior work, or guessing a model.
git restore -- b.py
printf 'prior\n' > prior.py
printf 'ignored.py\n' >> .git/info/exclude
cat > "$T/bin/claude" <<'MODEL'
#!/bin/bash
[ "$1" = --version ] && { echo 2.1.358; exit; }
[ "$1" = -p ] || exit 1
if [ "${NO_PRICE:-0}" = 1 ]; then
    printf 'new work\n' > new.py
    echo '{"result":"created"}'
elif [ "${NO_CHANGE:-0}" = 1 ]; then
    echo '{"modelUsage":[],"result":"nothing"}'
else
    printf 'one\ntwo\n' > $'-new name\n.py'
    printf '\0' > blob.bin
    printf 'ignored\n' > ignored.py
    printf 'number=1\ntracked\n' > a.py
    echo '{"total_cost_usd":0.03,"modelUsage":{"model-b":{},"model-a":{}},"result":"created"}'
fi
MODEL
if bash "$ROOT/bin/loki" edit --json 'create module' >"$T/result" 2>"$T/error" &&
    git diff --cached --quiet && python3 -IB -c '
import json, sys
d=json.load(sys.stdin)
assert (d["files_changed"],d["insertions"],d["deletions"])==(3,3,0), d
assert d["models"]==["model-a","model-b"] and d["cost_usd"]==0.03 and not d["cost_estimated"]
' <"$T/result"; then ok 'regular edit counts new files and reports actual model IDs'; else bad 'new files or usage missing'; fi
git restore -- a.py
if NO_CHANGE=1 bash "$ROOT/bin/loki" edit --json 'nothing' >"$T/result" 2>"$T/error" &&
    python3 -IB -c '
import json, sys
d=json.load(sys.stdin)
assert d["files_changed"]==0 and d["models"] is None and d["cost_usd"] is None, d
' <"$T/result"; then ok 'prior untracked files excluded and model unknown'; else bad 'prior files or model guessed'; fi
if NO_PRICE=1 bash "$ROOT/bin/loki" edit --receipt 'new module' >"$T/result" 2>"$T/error" &&
    grep -q 'cost unknown' "$T/result" &&
    python3 -IB -c 'import json,sys; assert json.load(open(sys.argv[1]))["cost_usd"] is None' .loki/edit-receipts/edit-*.json
then ok 'missing price stays unknown on screen and in receipt'; else bad 'receipt invented a price'; fi
# The real Pi SDK against a loopback stream. No credentials or live model needed.
if python3 -IB - "$ROOT" "$T" <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os, pathlib, subprocess, sys, threading
root, tmp = map(pathlib.Path, sys.argv[1:])
repo = tmp / "local-pi"
repo.mkdir()
def run(*cmd, **env):
    return subprocess.run(cmd, cwd=repo, capture_output=True, text=True, env={**os.environ, **env})
run("git", "init", "-q", "-b", "main").check_returncode()
src = repo / "a.py"
src.write_text("a=1\n")
run("git", "add", "a.py").check_returncode()
run("git", "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "init").check_returncode()
calls = []
class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append((body, self.headers.get("Authorization")))
        name = body["model"]
        if name == "redirect":
            self.send_response(307)
            self.send_header("Location", url + "/other")
            self.end_headers()
            return
        text = '[{"path":"a.py","old":"a=1","new":"a=2"}]'
        finish = "length" if name == "cut" else "stop"
        chunk = dict(id="fixture", choices=[dict(index=0, delta=dict(role="assistant", content=text), finish_reason=finish)])
        if name != "missing": chunk["model"] = "unexpected" if name == "wrong" else name
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode())
with HTTPServer(("127.0.0.1", 0), Stub) as server:
    url = "http://127.0.0.1:%d/v1" % server.server_port
    threading.Thread(target=server.serve_forever, daemon=True).start()
    token = "gh" + "p_" + "aB2" * 12
    def edit(model, base=url, policy="", prompt="Change a to 2"):
        return run("bash", str(root/"bin/loki"), "edit", "--bounded", "--json", prompt,
                   LOKI_PROVIDER="pi", OPENAI_BASE_URL=base, LOKI_EDIT_MODEL=model,
                   HTTP_PROXY="http://127.0.0.1:1", http_proxy="http://127.0.0.1:1", NO_PROXY="", no_proxy="",
                   OPENAI_API_KEY="stand-in", _LOKI_COMPANY_ENDPOINTS=policy)
    for bad in ("https://example.invalid/v1", url.replace("127.0.0.1", "test@127.0.0.1"), url+"/extra"):
        assert edit("small", bad).returncode != 0
    assert edit("small", policy='{"org":"test","hosts":["example.invalid"],"checkers":[]}').returncode != 0
    assert edit("small", prompt="Remove "+token).returncode != 0
    direct = subprocess.run(["bash", str(root/"autonomy/lib/bun-entry.sh"), "internal", "model-call", "pi", "--bounded", "small", "test"],
                            input="example", capture_output=True, text=True, cwd=repo,
                            env={**os.environ, "OPENAI_BASE_URL":url, "HTTP_PROXY":url})
    assert direct.returncode == 2 and not calls, direct
    for i, name in enumerate(("wrong", "missing", "cut", "redirect"), 1):
        out = edit(name)
        assert out.returncode != 0 and len(calls) == i and src.read_text() == "a=1\n", (name, out.stdout, out.stderr, len(calls))
    result = edit("small")
    assert result.returncode == 0 and src.read_text() == "a=2\n", result
    data = json.loads(result.stdout)
    assert data["models"] == ["small"] and data["usd"] is None and data["outcome"] == "PATCH_APPLIED_UNVERIFIED"
    assert len(calls) == 5 and all(not key and not msg.get("tools") and token not in json.dumps(msg) for msg, key in calls)
    server.shutdown()
PY
then ok 'Pi local edit checks endpoint, masking, identity and completion'; else bad 'Pi bounded edit'; fi
finish
