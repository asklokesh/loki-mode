#!/usr/bin/env bash
# `loki modernize`: an old system is read, cut into slices, recorded, rebuilt, proven equal and switched over (loki-ts/src/transform/,
# autonomy/lib/transform/py_calls.py). New file: no suite owned this command; scope-and-fix.sh held four legs on its limits and nothing ran it.
# Hermetic: made-up systems in a temp dir, stand-in builders or the stub engine, a stub vercel, a health page on a loopback port, no model.
#   TF1 inventory   TF2 slices   TF3 recording   TF4 the switch   TF5 the proof   TF6 the loop   TF7 the statement   TF8 cut-over and rollback
#   TF9 a person's own code      (tests/min/fixtures/transform.ts)
#   TF10 the command from start to rollback: the real bin/loki, a real engine run on the stub, a signed statement that `loki verify` checks, and the
#        real deploy step: refused without its yes, healthy, not healthy and put back, back to the old code.
#   TF14 a shell program: its recorded test file is written like a call slice's, lands with the stub engine, and fails on a missing,
#        not executable or differing new program. (Runs after TF10 in the file, before TF11.) The new program is Python: one in shell is held,
#        because Loki can put no mark in its branches, and so is one with a branch no recorded run enters.
#   TF11 the words of the command: what it refuses and why, and heal and migrate still reach the bash command.
#   TF12 one slice of a GitHub repository, as a trigger server starts it.
#   TF13 every capability of the code this replaced is in the guide with the leg that covers it, and that code is gone.
#   TF15 a service recorded at its HTTP edge and replayed on a second one: the difference is shown and no secret is kept.
#   TF16 the same service asked twice: a field it changes by itself is named and left out, every other change still counts.
#   TF17 old and new code compared in a test region: production and unknown are never run in  (tests/min/fixtures/estate-region.ts)
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. inventory.ts takeInventory(dir, commit): read o.repoDir instead of the checkout of the commit: TF1 "it reads the commit, not the folder".
#   2. inventory.ts dataStores: record the line instead of its place: TF1 "never the connection string".
#   3. capture.ts sealTests: drop the `early` test: TF3 "tests are refused when the new code is already there".
#   4. capture.ts recordBehaviour: keep an input whose second run differs: TF3 "a result that changes".
#   5. prove.ts proveSlice: do not delete the old files: TF5 "new code that runs the old code is refused".
#   6. replay.ts difference: compare only "return": TF5 the exit code, file and changed-in-place legs.
#   7. prove.ts proveSlice: drop the guarded paths: TF5 the four "a change that edits" legs.
#   8. run.ts capture: hand the held-out tests to commitPreparation as visible: TF4 "the held-out tests are not in the repository".
#   9. run.ts buildOne: land without the VERIFIED test: TF6 "did not end VERIFIED is held".
#  10. cutover.ts switchSlice: record ok on any exit: TF8 "a refused deploy changes no state".
#  11. cutover.ts: send only the switched slice's setting: TF8 "another slice's cut-over keeps the first one on".
#  12. cli.ts confirmer: accept any --yes: TF10 "a yes for another target".
#  13. record.ts newestTransform: pick by the id's name again: the last two TF9 legs (and TF10 now and then: a dry run in the same second).
#  14. prove.ts sideDifferences: put held-out differences into `diffs`: TF5 "reaches neither the next run's task nor the log".
#  15. capture.ts recordBehaviour: leave namesInputs out: TF3 "the public names of a file", TF5 the missing class and the other value.
#  16. capture.ts readInputs: read no program input for a file with functions: TF3 "also a program", TF5 "no longer runs as a program".
#  17. py_calls.py child: look at `args` only, and drop exc["v"]: TF5 the named argument and the error's code.
#  18. prove.ts proveSlice: skip neighboursChanged: TF5 "alters another slice that was proven before".
#  19. cutover.ts switchSlice: a rollback takes the branch's commit: TF8 "a rollback works while a run is at work".
#      and a cut-over takes the branch's head: TF8 "while the next slice is built".
#  20. record.ts casesPath: leave the hash out of the name: TF12 "recorded again under the same id".
#  21. slices.ts cutSlices: never set `twin`: TF2 "differ only in their extension".
#  23. build.ts sliceTask: give the recorded test as a module, not as a path, or its names without code marks: TF10 "the run's label rests on the recorded test".
#  24. prepare.ts testText: write no test file for a command slice (or run the old program through the switch): TF14 every leg.
#  25. prepare.ts recordedAsksMore: always false: TF10 and TF14 from "the run" on. seal.ts measuredOutside: `unentered: []` for a recorded test: both "a branch no recorded".
#  26. base_stubs.ts markFile: do not read a program's first line: TF14 "the run" on.
#  22. inventory.ts: keep `how` and `version` as they are written: TF1 "a password in a start line".

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
need perl
need ruby
need node
cd "$ROOT" || exit 2
FIX="$ROOT/tests/min/fixtures/e2e"
export LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem"
unset LOKI_MOD_OLD_RUNTIME VIRTUAL_ENV LOKI_PROVIDER
git config --global user.name t
git config --global user.email t@example.invalid

echo "TEST: loki modernize, by module"
mkdir -p "$T/units"
out="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/transform.ts" "$ROOT" "$T/units" 2>&1; echo "EXIT $?")"
while IFS= read -r line; do
    case "$line" in "OK "*) ok "${line#OK }" ;; "NO "*) bad "${line#NO }" ;; esac
done <<< "$out"
grep -q '^EXIT 0$' <<< "$out" || bad "the module legs crashed: $(tail -12 <<< "$out")"
legs="$(grep -c '^\(OK\|NO\) ' <<< "$out")"
[ "$legs" -ge 105 ] && ok "all $legs module legs ran" || bad "only $legs module legs ran, want 105 or more"

echo "TEST: loki modernize, comparing old and new code in a test region"
out="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/estate-region.ts" "$ROOT" "$T/region" 2>&1; echo "EXIT $?")"
while IFS= read -r line; do
    case "$line" in "OK "*) ok "TF17 ${line#OK }" ;; "NO "*) bad "TF17 ${line#NO }" ;; esac
done <<< "$out"
grep -q '^EXIT 0$' <<< "$out" || bad "TF17 the region legs crashed: $(tail -12 <<< "$out")"
legs="$(grep -c '^\(OK\|NO\) ' <<< "$out")"
[ "$legs" -ge 8 ] && ok "TF17 all $legs region legs ran" || bad "TF17 only $legs region legs ran, want 8 or more"

echo "TEST: loki modernize, from start to rollback"
R="$T/app"
mkdir -p "$R/tests" "$T/bin"
printf '_RATES = {"ca": 0.0725, "ny": 0.04}\n\n\ndef rate(state):\n    if state not in _RATES:\n        raise KeyError(state)\n    return _RATES[state]\n' > "$R/rates.py"
printf 'import rates\n\n\ndef test_rate():\n    assert rates.rate("ny") == 0.04\n' > "$R/tests/test_rates.py"
printf '[pytest]\npythonpath = .\n' > "$R/pytest.ini"
printf '{"name":"x","dependencies":{"next":"1"}}\n' > "$R/package.json"
git -C "$R" init -q -b main && git -C "$R" add -A && git -C "$R" commit -q -m base
git clone -q --bare "$R" "$T/origin.git"
git -C "$R" remote add origin "$T/origin.git"
for s in ca ny zz ""; do printf '{"entry":"rates.py:rate","args":["%s"]}\n' "$s"; done > "$T/cases.jsonl"
cat > "$T/new.patch" <<'P'
diff --git a/rates__new.py b/rates__new.py
new file mode 100644
--- /dev/null
+++ b/rates__new.py
@@ -0,0 +1,8 @@
+_TABLE = [("ca", 0.0725), ("ny", 0.04)]
+
+
+def rate(state):
+    for name, value in _TABLE:
+        if name == state:
+            return value
+    raise KeyError(state)
P
printf '#!/bin/sh\necho "$*" >> "%s/vercel.log"\necho "https://app.example.invalid"\n' "$T" > "$T/bin/vercel"
chmod +x "$T/bin/vercel"
: > "$T/vercel.log"
# What a session that knows only the slice's request checks of the new file: it asks the old file's answers, and one the table does not hold.
cat > "$T/rates-prover.sh" <<'P'
#!/bin/bash
. "$LOKI_SCRATCH/loki-check.sh"
loki_cmd 1 'the new rate gives what the old one gave' python3 -c 'import importlib.util, sys
if importlib.util.find_spec("rates__new") is None: print("no rates__new"); sys.exit(1)
from rates__new import rate
def ask(s):
    try: return rate(s)
    except KeyError as e: return "KeyError " + str(e.args[0])
got = [ask("ca"), ask("ny"), ask("tx")]
print("rate gives", got)
sys.exit(0 if got == [0.0725, 0.04, "KeyError tx"] else 1)'
P
loki() {
    (cd "${LR:-$R}" && env LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" LOKI_DEPLOY_HEALTH_ATTEMPTS=1 LOKI_DEPLOY_HEALTH_INTERVAL=0 \
        LOKI_E10_ONE_ROAD=0 LOKI_E10_PLAN=0 E2E_STUB_MODE=apply E2E_STUB_PROVER=all E2E_STUB_PROVER_FILE="${LV:-$T/rates-prover.sh}" E2E_STUB_APPLY_PATCH="${LP:-$T/new.patch}" E2E_STUB_APPLY_MARK="${LM:-$T/applied}" bash "$ROOT/bin/loki" "$@" 2>&1 < /dev/null)
}
has() { case "$2" in *"$3"*) ok "$1" ;; *) bad "$1: no '$3' in: $(tail -c 900 <<< "$2")" ;; esac; }

out="$(loki modernize . --to "a table" --dry-run)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$T/applied" ] && ok "TF10 --dry-run exits 0 and starts no run" || bad "TF10 --dry-run: rc $rc: $out"
has "TF10 --dry-run prints the inventory with its commit" "$out" "Inventory of commit $(git -C "$R" rev-parse --short=12 HEAD)"
has "TF10 --dry-run prints the slices" "$out" "rates: rates.py (5 lines, 1 function(s))"
out="$(loki modernize . --to "a table" --cases "$T/cases.jsonl")"; rc=$?
[ "$rc" = 0 ] && ok "TF10 a real engine run on the stub writes the slice, and the command exits 0" || bad "TF10 the run: rc $rc: $(tail -25 <<< "$out")"
has "TF10 it says the slice is proven equal and how many tests say so" "$out" "rates: proven equal: 5 of 5 recorded tests, old code deleted"
by="$(python3 -I -c 'import glob,json,sys; print(*[json.load(open(f)).get("proof",{}).get("by") for f in glob.glob(sys.argv[1]+"/.loki/transform/mod-*/tree/.loki/runs/*/receipt.json")])' "$R")"
case "$by" in "loki_transform/rates/test_behaviour.py > "*) ok "TF10 the run's label rests on the recorded test of the old code, which fails without the new code" ;; *) bad "TF10 the run's label rests on: $by" ;; esac
has "TF10 one pull request is opened for the branch" "$out" "Pull request: local://$T/origin.git#loki/transform-"
[ "$(git -C "$T/origin.git" for-each-ref --format='%(refname)' 'refs/heads/loki/*' | wc -l | tr -d ' ')" = 1 ] && ok "TF10 and only the transformation's branch was pushed" || bad "TF10 pushed: $(git -C "$T/origin.git" for-each-ref --format='%(refname)')"
grep -q '| rates | proven equal | 5 |' "$R"/.loki/transform/mod-*/pull-request.md && ok "TF10 its text gives each slice, the result and the number of tests" || bad "TF10 pull request text: $(cat "$R"/.loki/transform/mod-*/pull-request.md)"
# Plants: run.ts publish without its third and fourth argument (this row); leftText naming only slices that are not proven (the row below).
grep -q '^\*\*Not compared\*\*' "$R"/.loki/transform/mod-*/pull-request.md && grep -qx -- '- speed and memory use' "$R"/.loki/transform/mod-*/pull-request.md && ok "TF10 its text says what the signed statement did not compare" || bad "TF10 not compared: $(cat "$R"/.loki/transform/mod-*/pull-request.md)"
left="$(cd "$ROOT" && bun -e '
const { pullRequestText } = await import("./loki-ts/src/transform/run.ts");
const s = (slice) => ({ slice, step: "proven", held: null, captured: { tests: 5 } });
console.log(pullRequestText({ to: "python3", old_commit: "c", slices: [s("a"), s("b")] }, "mod-1", [{ files: ["x.cbl"], why: "no way yet to <address>" }, { files: ["y.cbl"], why: "no way yet to <address>" }, { files: ["z.py"], why: "no public function" }], { a: ["speed", "the methods of K"], b: ["speed"] }));
console.log(pullRequestText({ to: "python3", old_commit: "c", slices: [s("a")] }, "mod-1", [], {}).includes("**Not") ? "EMPTY PART" : "no empty part");
' 2>&1)"
has "TF10 every file that no slice holds is named with its reason" "$left" "**Not moved:** 3 code file(s) are in no slice and stay as they are.
- x.cbl, y.cbl: no way yet to"
has "TF10 a point that holds for one slice only names it" "$left" "- speed
- the methods of K (a)"
has "TF10 with nothing left there is no such part" "$left" "no empty part"
TREE="$(ls -d "$R"/.loki/transform/mod-*/tree 2>/dev/null | tail -1)"
ST="$TREE/.loki/transform/rates.json"
v="$(loki verify "$ST")"; rc=$?
[ "$rc" = 0 ] && grep -q '^verdict: VERIFIED$' <<< "$v" && ok "TF10 loki verify checks the slice's statement, signature and run receipt" || bad "TF10 verify: rc $rc: $v"
sed 's/"tests": 5/"tests": 50/' "$ST" > "$TREE/.loki/transform/changed.json"
v="$(loki verify "$TREE/.loki/transform/changed.json")"; rc=$?
[ "$rc" = 1 ] && grep -q '^verdict: TAMPERED$' <<< "$v" && ok "TF10 a changed statement reads TAMPERED" || bad "TF10 changed statement: rc $rc: $v"
rm -f "$TREE/.loki/transform/changed.json"
if python3 -c 'import pytest' 2>/dev/null; then
    p="$(cd "$TREE" && python3 -m pytest -q 2>&1)" && ok "TF10 the repository's own suite passes on the branch, the recorded tests with it" || bad "TF10 suite on the branch: $(tail -8 <<< "$p")"
fi

# a health page: 200 while $T/healthy exists, else 503
python3 -I - "$T" > "$T/port" <<'P' &
import http.server, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if os.path.exists(sys.argv[1] + "/healthy") else 503)
        self.end_headers()
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
P
HP=$!
trap 'kill "$HP" 2>/dev/null; _min_cleanup' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
URL="http://127.0.0.1:$(cat "$T/port")/"
sent() { grep -c . "$T/vercel.log"; }
loki policy approve deploy:vercel-staging --by tester >/dev/null # the person's one yes to the host (#915); each cut-over still asks for its own
out="$(loki modernize cutover rates --target staging)"; rc=$?
[ "$rc" = 1 ] && [ "$(sent)" = 0 ] && ok "TF10 a cut-over with no yes deploys nothing" || bad "TF10 no yes: rc $rc, $(sent) deploys: $out"
out="$(loki modernize cutover rates --target staging --yes production)"; rc=$?
[ "$rc" = 1 ] && [ "$(sent)" = 0 ] && ok "TF10 a yes for another target deploys nothing" || bad "TF10 wrong yes: rc $rc, $(sent) deploys: $out"
out="$(loki modernize cutover rates --target staging --yes staging --health-url "$URL")"; rc=$?
[ "$rc" = 1 ] && [ "$(tr '\n' ';' < "$T/vercel.log")" = "-e SLICE_RATES=new;-e SLICE_RATES=old;" ] && ok "TF10 not healthy after the switch: the deploy step runs again with the old side" || bad "TF10 unhealthy: rc $rc: $(cat "$T/vercel.log"): $(tail -5 <<< "$out")"
has "TF10 and it says the slice was put back" "$out" "so rates was put back on its old code"
touch "$T/healthy"
: > "$T/vercel.log"
out="$(loki modernize cutover rates --target staging --yes staging --health-url "$URL")"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$T/vercel.log")" = "-e SLICE_RATES=new" ] && ok "TF10 a healthy cut-over goes through loki deploy, its receipt gate included" || bad "TF10 cut-over: rc $rc: $(tail -12 <<< "$out")"
has "TF10 the deploy step's own gate passed on the run's receipt" "$out" "Evidence gate PASSED"
has "TF10 status names the target and the side it runs" "$(loki modernize status)" "staging runs the new code since"
rec="$(loki modernize status --json | python3 -I -c 'import json,sys; t=json.load(sys.stdin)["slices"][0]["targets"]["staging"]; r=json.load(open(t["deploy_record"])); print(t["side"], r["destination"], r["anchor_sha"] == t["commit"], r["health_status"], ",".join(r["env_keys"]))' 2>&1)"
[ "$rec" = "new staging True healthy SLICE_RATES" ] && ok "TF10 the recorded state points at the signed deploy record of the same commit" || bad "TF10 deploy record: $rec"
out="$(loki modernize rollback rates --target staging --yes staging --health-url "$URL")"; rc=$?
[ "$rc" = 0 ] && [ "$(tail -1 "$T/vercel.log")" = "-e SLICE_RATES=old" ] && ok "TF10 rollback returns the slice to the old code" || bad "TF10 rollback: rc $rc: $(tail -5 <<< "$out")"
has "TF10 status names it" "$(loki modernize status)" "staging runs the old code since"
[ -z "$(git -C "$R" status --porcelain)" ] && [ "$(git -C "$R" symbolic-ref --short HEAD)" = main ] && ok "TF10 the person's checkout was never changed" || bad "TF10 checkout: $(git -C "$R" status --porcelain)"

# a right answer to every recorded call, and a wrong one to a call nobody recorded: the branch that gives it is entered by no check
R3="$T/app-branch"
git clone -q "$T/origin.git" "$R3" && git -C "$R3" checkout -q main
sed -e 's/+1,8 @@/+1,10 @@/' -e 's/^+    for name, value in _TABLE:/+    if state == "tx":\n+        return 0.5\n&/' "$T/new.patch" > "$T/branch.patch"
sed -e 's/, ask("tx")//' -e 's/, "KeyError tx"//' "$T/rates-prover.sh" > "$T/two-rates-prover.sh"
out="$(LR="$R3" LP="$T/branch.patch" LM="$T/branch-applied" LV="$T/two-rates-prover.sh" loki modernize . --to "a table" --cases "$T/cases.jsonl" --no-pr)"; rc=$?
[ "$rc" != 0 ] && grep -qF 'enters rates__new.py:5 if state == \"tx\"' "$R3"/.loki/transform/mod-*/tree/.loki/runs/*/receipt.json && case "$out" in *"proven equal: "*) false ;; *) true ;; esac \
    && ok "TF10 a slice with a branch no recorded call enters is held, and the receipt names the branch" || bad "TF10 the unentered branch: rc $rc: $(tail -8 <<< "$out")"

echo "TEST: loki modernize, a shell program from start to finish"
# A program has no test file of the repository's own: Loki writes the recorded test of a command slice like a call slice's (TF14).
S="$T/shell"
mkdir -p "$S"
printf '#!/bin/sh\nif [ $# -eq 0 ]; then echo "usage: greet.sh NAME..."; exit 2; fi\nfor n in "$@"; do echo "hello $n"; done > greeted.txt\necho "$# greeted"\n' > "$S/greet.sh"
chmod +x "$S/greet.sh"
git -C "$S" init -q -b main && git -C "$S" add -A && git -C "$S" commit -q -m base
for a in '["a"]' '["a","b c"]' '[]' '["x"]' '["Z","z"]' '["q","r","s"]'; do printf '{"slice":"greet","args":%s}\n' "$a"; done > "$T/shell-cases.jsonl"
shell_patch() { # $1: the line the new program prints for no arguments
    cat > "$2" <<P
diff --git a/greet__new b/greet__new
new file mode 100755
--- /dev/null
+++ b/greet__new
@@ -0,0 +1,6 @@
+#!/bin/sh
+if [ \$# -eq 0 ]; then echo "$1"; exit 2; fi
+: > greeted.txt
+for n in "\$@"; do echo "hello \$n" >> greeted.txt; done
+cat greeted.txt > /dev/null
+echo "\$# greeted"
P
}
cat > "$T/python-equal.patch" <<'P'
diff --git a/greet__new b/greet__new
new file mode 100755
--- /dev/null
+++ b/greet__new
@@ -0,0 +1,9 @@
+#!/usr/bin/env python3
+import sys
+names = sys.argv[1:]
+if not names:
+    print("usage: greet.sh NAME...")
+    sys.exit(2)
+with open("greeted.txt", "w") as out:
+    out.writelines("hello " + n + "\n" for n in names)
+print(len(names), "greeted")
P
out="$(LR="$S" LP="$T/python-equal.patch" LM="$T/shell-applied" loki modernize . --to "a plain Python program" --cases "$T/shell-cases.jsonl" --no-pr)"; rc=$?
[ "$rc" = 0 ] && ok "TF14 a shell program: a real engine run on the stub writes the new program, and the command exits 0" || bad "TF14 the run: rc $rc: $(tail -25 <<< "$out")"
has "TF14 it says the program is proven equal" "$out" "greet: proven equal: 6 of 6 recorded tests, old code deleted"
SB="$(ls -d "$S"/.loki/transform/mod-*/tree 2>/dev/null | tail -1)"
by="$(python3 -I -c 'import glob,json,sys; print(*[json.load(open(f)).get("proof",{}).get("by") for f in glob.glob(sys.argv[1]+"/.loki/runs/*/receipt.json")])' "$SB")"
case "$by" in "loki_transform/greet/test_behaviour.py > "*) ok "TF14 the run's label rests on the recorded test file of the program, which fails without the new program" ;; *) bad "TF14 the run's label rests on: $by" ;; esac
[ -f "$SB/loki_transform/greet/test_behaviour.py" ] && [ -f "$SB/loki_transform/py_calls.py" ] && ok "TF14 the test file and the runner it uses are in the repository" || bad "TF14 no test file in $SB"
grep -q '"want"' "$SB/loki_transform/greet/cases.jsonl" && ok "TF14 the recorded inputs are in the repository" || bad "TF14 no cases.jsonl"
case "$(cat "$SB/loki_transform/greet/test_behaviour.py")" in *'SLICE_GREET="new"'*) ok "TF14 the test always runs the new side" ;; *) bad "TF14 the test does not set the new side" ;; esac
# the test, on the branch: passes with the new program, and fails when it is gone, not executable, or answers one case another way
ut() { (cd "$1" && python3 -m unittest loki_transform.greet.test_behaviour 2>&1); }
if [ -x "$SB/greet__new" ]; then
    ut "$SB" > /dev/null && ok "TF14 the recorded test passes on the new program" || bad "TF14 the recorded test on the branch: $(ut "$SB" | tail -5)"
    W="$T/shell-work"
    rm -rf "$W" && git clone -q "$SB" "$W"
    rm -f "$W/greet__new"
    o="$(ut "$W")" && bad "TF14 the test passed with no new program" || case "$o" in *"greet__new is missing"*) ok "TF14 the recorded test fails when the new program is missing, and the old one does not stand in" ;; *) bad "TF14 missing: $o" ;; esac
    git -C "$W" checkout -q -- . && chmod -x "$W/greet__new"
    o="$(ut "$W")" && bad "TF14 the test passed with a program that cannot be executed" || case "$o" in *"cannot be executed"*) ok "TF14 the recorded test fails when the new program cannot be executed" ;; *) bad "TF14 not executable: $o" ;; esac
    chmod +x "$W/greet__new"
    sed -i.bak 's/"hello "/"hi "/' "$W/greet__new" && rm -f "$W/greet__new.bak"
    o="$(ut "$W")" && bad "TF14 the test passed with a file written another way" || case "$o" in *"the old program gave"*) ok "TF14 the recorded test fails when one answer differs (a file)" ;; *) bad "TF14 differs: $o" ;; esac
    git -C "$W" checkout -q -- . && sed -i.bak 's/exit(2)/exit(3)/' "$W/greet__new" && rm -f "$W/greet__new.bak"
    o="$(ut "$W")" && bad "TF14 the test passed with another exit code" || case "$o" in *"the old program gave"*) ok "TF14 the recorded test fails when the exit code differs" ;; *) bad "TF14 exit code: $o" ;; esac
else
    bad "TF14 no new program on the branch: $(ls "$SB")"
fi
# the same program with a branch no recorded run enters, and one in a language Loki puts no mark in (docs/dev/label-rules.md): equal on every recorded run, and held
copy_of_shell() { rm -rf "$1" && git clone -q "$S" "$1" 2>/dev/null && git -C "$1" checkout -q main && rm -rf "$1/.loki"; }
held_on_branches() { # $1: folder, $2: patch, $3: what the receipt says
    copy_of_shell "$1"
    o="$(LR="$1" LP="$2" LM="$1.applied" loki modernize . --to "a plain program" --cases "$T/shell-cases.jsonl" --no-pr)"; r=$?
    [ "$r" != 0 ] && case "$o" in *"proven equal: "*) false ;; *"greet: held at build: all 6 recorded tests are equal, but the run that wrote the code ended NOT PROVEN"*) true ;; *) false ;; esac \
        && grep -qF "$3" "$1"/.loki/transform/mod-*/tree/.loki/runs/*/receipt.json
}
python3 -I - "$T/python-equal.patch" "$T/python-branch.patch" <<'P'
import sys
t = open(sys.argv[1]).read().replace("+1,9 @@", "+1,11 @@").replace("+with open(", '+if names == ["root"]:\n+    names = []\n+with open(')
open(sys.argv[2], "w").write(t)
P
held_on_branches "$T/shell-branch" "$T/python-branch.patch" 'enters greet__new:7 if names == [\"root\"]' && ok "TF14 a new program with a branch no recorded run enters is held, and the receipt names the branch" || bad "TF14 the unentered branch: rc $r: $(tail -8 <<< "$o")"
shell_patch "usage: greet.sh NAME..." "$T/shell-equal.patch"
held_on_branches "$T/shell-shell" "$T/shell-equal.patch" 'but Loki could not measure whether it enters every branch the change adds' && ok "TF14 a new shell program is held: Loki cannot measure its branches, and the receipt says so" || bad "TF14 the shell program: rc $r: $(tail -8 <<< "$o")"
# one case answered another way: held, and the slice is not landed
S2="$T/shell2"
copy_of_shell "$S2"
shell_patch "usage: greet NAME..." "$T/shell-differs.patch"
out="$(LR="$S2" LP="$T/shell-differs.patch" LM="$T/shell-applied2" loki modernize . --to "a plain shell loop" --cases "$T/shell-cases.jsonl" --no-pr)"; rc=$?
[ "$rc" != 0 ] && ok "TF14 a program that differs in one case: the command exits with a failure" || bad "TF14 the differing program was accepted: $(tail -12 <<< "$out")"
has "TF14 and the slice is held, not proven" "$out" "greet: "
case "$out" in *"proven equal: "*) bad "TF14 a differing program was called proven: $(tail -12 <<< "$out")" ;; *) ok "TF14 it is never called proven equal" ;; esac
has "TF14 the hold names the case that differs" "$out" "usage: greet NAME..."

echo "TEST: loki modernize, its words"
no() { local name="$1" want="$2" o r; shift 2; o="$(loki "$@")"; r=$?; [ "$r" = 2 ] && case "$o" in *"$want"*) true ;; *) false ;; esac && ok "$name" || bad "$name: rc $r: $(head -c 400 <<< "$o")"; }
no "TF11 a flag that was dropped says why" "each commit that is deployed has its own receipt" modernize . --to x --workers 4
no "TF11 an unknown flag is refused" "unknown flag: --bogus" modernize . --to x --bogus
no "TF11 an agent Loki does not run is refused before anything starts" "nosuch" modernize . --to x --provider nosuch
no "TF11 a folder that is not there is refused" "not a folder" modernize ./nowhere --to x
no "TF11 a target that is not one is refused" "--target must be one of preview, staging, production, live" modernize cutover rates --target moon
no "TF11 a slice's name is needed" "name the slice" modernize prove
mkdir -p "$T/plain"
o="$(cd "$T/plain" && bash "$ROOT/bin/loki" modernize . --to x 2>&1)"; r=$?
[ "$r" = 2 ] && has "TF11 a folder outside git is refused, with the reason" "$o" "the inventory is tied to a commit" || bad "TF11 outside git: rc $r: $o"
o="$(loki modernize --help)"
has "TF11 --help lists the new words" "$o" "cutover <slice>"
# Every word the command's own usage names must reach it through bin/loki: the launcher keeps its own list of them.
words="$(sed -n 's/^  loki modernize \([a-z][a-z]*\) .*/\1/p' "$ROOT/loki-ts/src/transform/cli.ts" | sort -u)"
[ "$(grep -c . <<< "$words")" -ge 9 ] && ok "TF11 the usage names its words" || bad "TF11 words read from the usage: $words"
for w in $words; do
    has "TF11 $w reaches the command" "$(loki modernize "$w" --help)" "loki modernize <repo> --assess"
    has "TF11 --help lists $w" "$o" "  $w "
done
no "TF11 --assess reaches the command" "--assess takes only --json" modernize . --assess --no-pr
has "TF11 and still heal and migrate" "$o" "heal <path>"
has "TF11 heal still reaches the bash command" "$(loki modernize heal --help)" "loki heal"
o="$(loki modernize bogus)"; r=$?
[ "$r" = 1 ] && has "TF11 an unknown word keeps its message" "$o" "Unknown modernize command: bogus" || bad "TF11 bogus: rc $r: $o"

echo "TEST: loki modernize unit"
git config --global url."$T/github/".insteadOf "https://github.com/"
mkdir -p "$T/github/acme"
git clone -q --bare "$R" "$T/github/acme/rates.git"
git -C "$T/github/acme/rates.git" config uploadpack.allowAnySHA1InWant true
rm -f "$T/applied"
o="$(LOKI_RUN_TMP="" TMPDIR="$T" loki modernize unit --repo acme/rates --ref main --unit nothing.py)"; r=$?
[ "$r" = 1 ] && has "TF12 a unit that is no slice exits 1 with the reason" "$o" "no slice is or holds nothing.py" || bad "TF12 no such unit: rc $r: $o"
[ -z "$(find "$T" -maxdepth 1 -name 'loki-unit-*')" ] && ok "TF12 and its checkout is removed" || bad "TF12 a checkout was left"
no "TF12 a repository that is not owner/name is refused" "invalid --repo" modernize unit --repo ../x --ref main --unit a
o="$(cd "$ROOT" && python3 -I - "$ROOT" <<'P'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ts", sys.argv[1] + "/autonomy/trigger-server.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
job, err = m.validate_unit_job({"kind": "unit", "repo": "acme/rates", "ref": "main", "unit": "rates.py", "mid": "mod-20261221T000000Z-abcdef", "target": "python3"})
print(err or " ".join(m.unit_start_args(job)))
P
)"
# shellcheck disable=SC2086
o2="$(TMPDIR="$T" loki ${o/rates.py/nothing.py})"
has "TF12 the trigger server's own command line is understood" "$o2" "no slice is or holds nothing.py"

echo "TEST: what the old code did"
G="$ROOT/docs/v10/GUIDE-MODERNIZE.md"
# TF15: two made-up services on loopback ports the system picks; the test ends only the processes it started.
out="$(cd "$ROOT" && bun -e '
import { readFileSync } from "node:fs";
import { recordEdge, replayEdge } from "./loki-ts/src/transform/edge.ts";
const serve = (status) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ n: 1 }, { status }) });
const old = serve(200), next = serve(500), stop = new AbortController(), file = process.argv[1];
const free = serve(200), port = free.port;
free.stop(true);
const done = recordEdge({ old: `http://127.0.0.1:${old.port}`, port, out: file, signal: stop.signal });
await Bun.sleep(200);
await fetch(`http://127.0.0.1:${port}/orders/7?password=hunter2hunter2`, { headers: { cookie: "s=topsecretcookie" } });
stop.abort();
const n = await done;
const r = await replayEdge({ cases: file, next: `http://127.0.0.1:${next.port}` });
console.log(n, r.same, r.differ, r.first_diff);
console.log(/hunter2|topsecretcookie/.test(readFileSync(file, "utf8")) ? "SECRET KEPT" : "no secret");
old.stop(true);
next.stop(true);
' "$(mktemp -d "$T/edge.XXXXXX")/cases.jsonl" 2>&1)"
has "TF15 one exchange is recorded and the changed status is the difference" "$out" "1 0 1 GET /orders/7"
has "TF15 the difference is one plain line" "$out" "status 200 became 500"
has "TF15 no secret is in the cases file" "$out" "no secret"
# TF16: the old service is asked twice. Plants: pass() without the second fetch (the first row); sameValue returning true for a field both old answers agree on (the second);
# the second ask for a POST too (the count); a plain text body left out as a whole (the text row).
out="$(cd "$ROOT" && bun -e '
import { readFileSync, writeFileSync } from "node:fs";
import { recordEdge, replayEdge } from "./loki-ts/src/transform/edge.ts";
let n = 0, posts = 0;
const row = (o) => Response.json({ id: 7, at: `t${++n}`, items: [{ sku: "a", seen: n }], ...o });
const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (q) => { if (q.method === "POST") { posts++; return row({}); } return new URL(q.url).pathname === "/text" ? new Response(`now ${++n}`) : row({}); } });
let mode = {}, auth = "";
const next = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (q) => { auth = q.headers.get("authorization") ?? ""; return new URL(q.url).pathname === "/text" ? new Response(`now ${++n}`) : row(mode); } });
const serve = async (file, send) => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") }), port = free.port, stop = new AbortController();
  free.stop(true);
  const done = recordEdge({ old: `http://127.0.0.1:${old.port}`, port, out: file, signal: stop.signal });
  await Bun.sleep(200);
  await send(`http://127.0.0.1:${port}`);
  stop.abort();
  return done;
};
const dir = process.argv[1], play = (file, headers) => replayEdge({ cases: file, next: `http://127.0.0.1:${next.port}`, headers });
await serve(`${dir}/get`, (u) => fetch(`${u}/orders/7`));
const a = await play(`${dir}/get`, { authorization: "Bearer not-a-real-one" });
console.log("volatile", a.same, a.differ, (a.varied ?? []).join("; "), auth === "Bearer not-a-real-one" && !readFileSync(`${dir}/get`, "utf8").includes("not-a-real-one"));
const tries = [];
for (mode of [{ id: 8 }, { at: undefined }, { at: 5 }, { extra: 1 }, { items: [] }, { items: [{ sku: "b", seen: 1 }] }]) tries.push((await play(`${dir}/get`)).differ);
console.log("real", tries.join(""));
mode = {};
await serve(`${dir}/text`, (u) => fetch(`${u}/text`));
const t = await play(`${dir}/text`);
console.log("text", t.differ, t.first_diff);
await serve(`${dir}/post`, (u) => fetch(`${u}/orders`, { method: "POST", body: "{}" }));
console.log("posts", posts, (await play(`${dir}/post`)).differ);
const wide = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{\"id\":90071992547409930001}") });
writeFileSync(`${dir}/wide`, JSON.stringify({ method: "GET", path: "/", body: "", status: 200, answer: "{\"id\":90071992547409930002}" }));
console.log("wide", (await replayEdge({ cases: `${dir}/wide`, next: `http://127.0.0.1:${wide.port}` })).differ);
wide.stop(true);
old.stop(true);
next.stop(true);
' "$(mktemp -d "$T/edge.XXXXXX")" 2>&1)"
has "TF16 a field the old service changes by itself is named and not counted as a difference; a header is sent and not kept" "$out" "volatile 1 0 GET /orders/7 at; GET /orders/7 items[].seen true"
has "TF16 every other change is still a difference: a value, a field gone, another kind, a field added, a shorter list, a value beside a changing one" "$out" "real 111111"
has "TF16 a text that changes each time is never called the same" "$out" "text 1 GET /text"
has "TF16 two large integers that round to one number are still a difference" "$out" "wide 1"
has "TF16 a request that is not a read is sent to the old service once" "$out" "posts 1 1"
E16="$(cd "$(mktemp -d "$T/edge.XXXXXX")" && pwd -P)"
edge16() { (cd "$E16" && HOME="$E16" LOKI_DATA_DIR="$E16/data" bash "$ROOT/bin/loki" modernize edge "$@" 2>&1 < /dev/null); }
out="$(edge16 replay --new http://127.0.0.1:9 --header not-a-real-secret)"
case "$out" in *not-a-real-secret*) bad "TF16 a header that cannot be read is repeated: $out" ;; *) has "TF16 a header that cannot be read is refused and not repeated on the screen" "$out" '--header must be "Name: value"' ;; esac
D16="$E16/data/transform/edge/$(printf '%s' "$E16" | python3 -I -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest()[:16])')"
mkdir -p "$D16" && printf '%s' '{"old":"http://old.invalid","next":"http://new.invalid","id":"x","at":"now","result":{"cases":1,"same":1,"differ":0,"first_diff":null,"varied":["GET /orders/7 at"]}}' > "$D16/edge.json"
out="$(edge16 show)"
has "TF16 the command lists what was not compared, under the count" "$out" "1 of 1 answers the same
Not compared, because the old service changes them by itself. Look at these yourself:
  GET /orders/7 at"

rows="$(sed -n '/^## What it did before/,/^## /p' "$G" | grep '^| [A-Z]' | grep -vc '^| Before')"
[ "$rows" -ge 15 ] && ok "TF13 the guide lists $rows capabilities of the code this replaced" || bad "TF13 only $rows capabilities listed"
gone=""
for leg in $(sed -n '/^## What it did before/,/^## /p' "$G" | grep -o 'TF[0-9]*' | sort -u); do grep -q "[\"\`]$leg " "$ROOT/tests/min/transform.sh" "$ROOT/tests/min/fixtures/transform.ts" || gone="$gone $leg"; done
[ -z "$gone" ] && ok "TF13 every leg the list names is in this suite" || bad "TF13 legs named but not here:$gone"
open_rows="$(sed -n '/^## What it did before/,/^## /p' "$G" | grep '^| [A-Z]' | grep -v '^| Before' | grep -vc 'TF[0-9]\|Dropped')"
[ "$open_rows" = 0 ] && ok "TF13 each capability is covered by a leg or says it was dropped" || bad "TF13 $open_rows rows say neither"
old_dir="engine10/modernize"
[ ! -e "$ROOT/loki-ts/src/$old_dir" ] && [ ! -e "$ROOT/autonomy/lib/modernize" ] && ! ls "$ROOT"/loki-ts/src/util/modernize_* > /dev/null 2>&1 && ok "TF13 the old code is gone" || bad "TF13 old code is still in the tree"
tag="$(sed -n 's/.*git worktree add [^ ]* \(v[0-9.]*\).*/\1/p' "$G" | head -1)"
if [ -n "$tag" ] && git -C "$ROOT" rev-parse -q --verify "refs/tags/$tag" > /dev/null 2>&1; then
    git -C "$ROOT" cat-file -e "$tag:loki-ts/src/$old_dir/cli.ts" 2>/dev/null && ok "TF13 the guide's tag $tag still holds the old code" || bad "TF13 $tag does not hold the old code"
else
    [ -n "$tag" ] && ok "TF13 the guide names $tag for the old code (no tags in this checkout to look at)" || bad "TF13 the guide names no tag for the old code"
fi
finish
