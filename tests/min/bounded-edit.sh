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
if d["request"]=="race": open("b.py","w").write("someone else")
print(json.dumps({"total_cost_usd":0.01,"modelUsage":{"fake":{}},"result":os.environ["ANSWER"]}))
' "$@"
FAKE
chmod +x "$T/bin/claude"
export PATH="$T/bin:$PATH"
unset LOKI_PROVIDER
invoke(){ bash "$ROOT/bin/loki" edit --bounded --json "$1" >"$T/result" 2>"$T/error"; }
export ANSWER='[{"path":"a.py","old":"number=1","new":"number=3"},{"path":"b.py","old":"2","new":"4"}]'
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
ANSWER='[{"path":"a.py","old":"1","new":"2"}]'
if ! invoke race && [ "$(cat b.py)" = 'someone else' ] && git diff --quiet -- a.py; then ok 'preserves concurrent edits'; else bad 'checkout changed'; fi
if ! invoke dirty && grep -q 'clean Git' "$T/result"; then ok 'dirty checkout rejected'; else bad 'dirty checkout'; fi
finish
