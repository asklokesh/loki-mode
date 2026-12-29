#!/usr/bin/env bash
# packages/github-app: the "Loki verify" GitHub App service (webhook in, one pull request per picked repository out) and its manifest registration.
# New suite: nothing tested this service. Hermetic: a fake GitHub API (tests/min/fixtures/github-app-fake.ts, a GitHub Enterprise Server layout under
# /api/v3) on a random 127.0.0.1 port, the real service and register script run as bun processes against it, no network, no model, no docker.
# STATUS: written, not yet run (the founder ordered development only for this release; testing is the following week).
#   start     G1 a missing WEBHOOK_SECRET, APP_ID or key refuses to start (exit 2, names the variable, never a value), G1c a *.ghe.com host is refused;
#             G3 a runner label the generator refuses stops the service at start;
#             G2 /healthz, the install page (the server-form install link from the App's own address, what it can touch, the no-write-access alternative), unknown routes, GET on /webhook
#   webhook   S1-S3 a missing, wrong or other-secret signature is refused with 401 and makes no GitHub call; S4 a signed ping is accepted (202),
#             bad JSON is 400
#   open      W1 installation.created with a list: exactly one pull request in each fresh repository and none anywhere a skip rule applies (file on
#             the default branch, our branch, a closed pull request, an open one, archived, disabled, fork, empty, a branch created in the race);
#             W1b every write is our branch, our one file on it, our pull request or the removal of our own branch: never the default branch;
#             the file is the generator's text for this host; W1c a pull request that fails to open leaves no branch behind;
#             W1d a branch or pull request created but answered 502 is kept and the pull request stays open (Q1 queue drop and stop)
#   replay    W2 the same webhook again opens nothing new; W3 installation_repositories.added on an "all" install pages through every repository
#             (page 9 is requested) and opens the rest once; W4 SIGTERM stops cleanly
#   startup   W5 a restarted service reads every installation, opens only the missing pull requests (installation 22), leaves a suspended one alone
#   logs      L1 no token, key, secret, signature or payload field in any log line
#   register  R1 the page posts the manifest (exact permissions, no events, our webhook and callback addresses, a state value); R2 a wrong state is
#             refused and writes nothing; R3 the right state writes the credentials file with mode 600 and prints no secret; R4 an existing file is
#             never overwritten; R6 an unwritable --out fails before the page opens; R5 a foreign Host header is refused;
#             R7 a stopped registration removes its empty file
#   static    D1 Dockerfile: exact tag, non-root, --check; D2 packages/github-app is not in the npm package's "files"
#
# Planted defects to prove this suite can fail (each alone, run, restore): sign check skipped in server.ts handler (S1-S3 red); the PR-ever check
# removed from repos.ts (W1 closedpr/openpr red); the archived/fork check removed (W1); createOrUpdateFileContents given branch: base (W1b red);
# the cleanup deleteRef removed (W1c red); the Set dedupe in queue.ts removed and a webhook sent twice while queued (no leg: replay is covered by
# the idempotent checks, W2); a missing page loop (iterator replaced by one request: W3 page 9 red); file mode 0o644 in register.ts (R3 red);
# the state check removed (R2 red); the Host check removed (R5 red); the logger given the payload (L1 red).
source "$(dirname "$0")/lib.sh"
need bun
need python3
need openssl
need curl
cd "$ROOT" || exit 2
APP="$ROOT/packages/github-app"
echo "TEST: loki verify github app"
[ -d "$APP/node_modules" ] || bun install --cwd "$APP" --frozen-lockfile --ignore-scripts >/dev/null 2>&1 || { echo "github-app: bun install failed in packages/github-app" >&2; exit 2; }

PIDS=()
stop_all() { local p; for p in "${PIDS[@]:-}"; do _min_signal_job "$p" || :; done; }
trap 'stop_all; _min_cleanup' EXIT
_min_check_job_control || exit 2
unset APP_ID PRIVATE_KEY PRIVATE_KEY_FILE WEBHOOK_SECRET GH_HOST RUNS_ON PORT APP_SLUG PACE_MS REGISTER_PORT
mkdir -p "$T/w"
SECRET="whsec-test-$(openssl rand -hex 8)"
openssl genrsa -out "$T/key.pem" 2048 2>/dev/null || { echo "github-app: openssl cannot make a key" >&2; exit 2; }

wait_for() { local n=0; while [ "$n" -lt 150 ]; do "$@" >/dev/null 2>&1 && return 0; sleep 0.2; n=$((n + 1)); done; return 1; }
sign() { printf '%s' "$1" | openssl dgst -sha256 -hmac "${2:-$SECRET}" | sed 's/^.*= *//; s/^/sha256=/'; }
hook() { # hook <event> <body> [signature]: prints the HTTP status
    local sig="${3:-$(sign "$2")}"
    curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$SVC_PORT/webhook" -H "x-github-event: $1" -H "x-github-delivery: d-$RANDOM" -H "x-hub-signature-256: $sig" -H 'content-type: application/json' --data-binary "$2"
}
idle_ge() { [ "$(idles "$1")" -ge "$2" ]; }
idles() { grep -c '"evt":"idle"' "$1" 2>/dev/null || true; }
state() { curl -s "http://127.0.0.1:$FAKE_PORT/__state"; }
pyj() { python3 -I -c "$1"; } # reads JSON state on stdin as S

# fake GitHub
bun "$ROOT/tests/min/fixtures/github-app-fake.ts" "$T/fake.port" "$T/req.log" >"$T/fake.out" 2>&1 &
PIDS+=("$!")
wait_for test -s "$T/fake.port" || { bad "the fake GitHub did not start: $(head -3 "$T/fake.out")"; finish; exit 1; }
FAKE_PORT="$(cat "$T/fake.port")"
: > "$T/req.log"
HOST_URL="http://127.0.0.1:$FAKE_PORT"
svc_env() { echo "APP_ID=123 PRIVATE_KEY_FILE=$T/key.pem WEBHOOK_SECRET=$SECRET GH_HOST=$HOST_URL PORT=0 PACE_MS=0 RUNS_ON=ci-runner"; }
start_svc() { # start_svc <log file>: sets SVC_PID and SVC_PORT
    env $(svc_env) bun "$APP/src/server.ts" >"$1" 2>"$1.err" &
    SVC_PID=$!; PIDS+=("$SVC_PID")
    wait_for grep -q '"evt":"listening"' "$1" || return 1
    SVC_PORT="$(sed -n 's/.*"evt":"listening".*"port":\([0-9]*\).*/\1/p' "$1" | head -1)"
    [ -n "$SVC_PORT" ]
}

# G1 refuses to start
for miss in WEBHOOK_SECRET APP_ID PRIVATE_KEY_FILE; do
    out="$(env $(svc_env | tr ' ' '\n' | grep -v "^$miss=" | tr '\n' ' ') bun "$APP/src/server.ts" 2>&1 >/dev/null)"; rc=$?
    [ "$rc" -eq 2 ] && ok "G1 no $miss: exit 2" || bad "G1 no $miss: exit $rc"
    case "$out" in *"cannot start"*) case "$miss" in PRIVATE_KEY_FILE) has "G1 names the key" "$out" "PRIVATE_KEY" ;; *) has "G1 names $miss" "$out" "$miss" ;; esac ;; *) bad "G1 no $miss: no refusal message ($out)" ;; esac
    case "$out" in *"$SECRET"*) bad "G1 the secret is printed" ;; *) ok "G1 $miss: no secret printed" ;; esac
done
out="$(env $(svc_env) PRIVATE_KEY=not-a-key PRIVATE_KEY_FILE= bun "$APP/src/server.ts" 2>&1 >/dev/null)"; rc=$?
[ "$rc" -eq 2 ] && ok "G1 a key that is not a PEM: exit 2" || bad "G1 bad key: exit $rc ($out)"

out="$(env $(svc_env) GH_HOST=acme.ghe.com bun "$APP/src/server.ts" 2>&1 >/dev/null)"; rc=$?
[ "$rc" -eq 2 ] && ok "G1c a *.ghe.com host is refused (exit 2)" || bad "G1c ghe.com: exit $rc"
has "G1c names GH_HOST" "$out" "GH_HOST"

# G3 a runner label the generator refuses stops the service at start
out="$(env $(svc_env) RUNS_ON='a;b' bun "$APP/src/server.ts" 2>&1 >/dev/null)"; rc=$?
[ "$rc" -eq 2 ] && ok "G3 a bad RUNS_ON: exit 2" || bad "G3 exit $rc"
has "G3 names RUNS_ON" "$out" "RUNS_ON"

# the service
start_svc "$T/svc1.log" || { bad "the service did not start: $(head -5 "$T/svc1.log.err")"; finish; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$SVC_PORT/healthz")" = 200 ] && ok "G2 /healthz is 200" || bad "G2 /healthz"
page="$(curl -s "http://127.0.0.1:$SVC_PORT/")"
has "G2 install link is the server form from the App's own address" "$page" "$HOST_URL/github-apps/loki-verify-test/installations/new"
has "G2 page names the file" "$page" ".github/workflows/loki-verify.yml"
has "G2 page says what it can touch" "$page" "write access to the contents"
has "G2 page says it reads no other code" "$page" "reads no other code"
has "G2 page offers the alternative" "$page" "loki verify-pr init --link"
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$SVC_PORT/nope")" = 404 ] && ok "G2 unknown route is 404" || bad "G2 unknown route"
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$SVC_PORT/webhook")" = 405 ] && ok "G2 GET /webhook is 405" || bad "G2 GET /webhook"

# S signature
before="$(wc -l < "$T/req.log")"
body='{"action":"created","installation":{"id":11,"repository_selection":"selected"},"repositories":[{"full_name":"acme/fresh"}],"sender":{"login":"someone"}}'
c1="$(hook installation "$body" sha256=0000000000000000000000000000000000000000000000000000000000000000)"
c2="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$SVC_PORT/webhook" -H 'x-github-event: installation' --data-binary "$body")"
c3="$(hook installation "$body" "$(sign "$body" some-other-secret)")"
[ "$c1" = 401 ] && ok "S1 a wrong signature is 401" || bad "S1 got $c1"
[ "$c2" = 401 ] && ok "S2 a missing signature is 401" || bad "S2 got $c2"
[ "$c3" = 401 ] && ok "S3 a signature made with another secret is 401" || bad "S3 got $c3"
sleep 0.5
[ "$(wc -l < "$T/req.log")" = "$before" ] && ok "S1-S3 no GitHub call was made" || bad "S1-S3 the service called GitHub after a refused webhook"
[ "$(hook ping '{"zen":"x"}')" = 202 ] && ok "S4 a signed ping is 202" || bad "S4 ping"
[ "$(hook installation 'not json')" = 400 ] && ok "S4 signed bad JSON is 400" || bad "S4 bad json"

# W1 installation.created with a list
names='"fresh","fresh2","hasfile","hasbranch","closedpr","openpr","archived","disabled","fork","empty","race","boom"'
list="$(python3 -I -c "import json,sys;print(','.join(json.dumps({'full_name':'acme/'+n}) for n in [$names]))")"
body="{\"action\":\"created\",\"installation\":{\"id\":11,\"repository_selection\":\"selected\"},\"repositories\":[$list],\"sender\":{\"login\":\"someone\"}}"
[ "$(hook installation "$body")" = 202 ] && ok "W1 installation.created is answered 202" || bad "W1 not 202"
wait_for idle_ge "$T/svc1.log" 1 || bad "W1 the queue never went idle"
S="$(state)"
res="$(printf '%s' "$S" | pyj '
import json,sys
S={r["name"]:r for r in json.load(sys.stdin)}
mine=lambda r:[p for p in r["prs"] if p["number"]>=100]
bad=[]
for n in ["fresh","fresh2"]:
    if len(mine(S[n]))!=1 or S[n]["created"]!=1 or len(S[n]["written"])!=1: bad.append("not opened once: "+n)
for n in ["hasfile","hasbranch","closedpr","openpr","archived","disabled","fork","empty","race"]:
    r=S[n]
    if mine(r) or r["written"] or r["created"]: bad.append("touched: "+n)
if not S["hasbranch"]["branch"]: bad.append("hasbranch branch gone")
if [p["number"] for p in S["closedpr"]["prs"]]!=[7] or [p["number"] for p in S["openpr"]["prs"]]!=[8]: bad.append("existing PRs changed")
b=S["boom"]
if mine(b) or b["branch"] or b["deleted"]!=1: bad.append("boom left state: branch=%s deleted=%s"%(b["branch"],b["deleted"]))
for n in ["p1","p2","p3","p4","p5"]:
    if S[n]["prs"] or S[n]["written"]: bad.append("not in the list but touched: "+n)
print("OK" if not bad else "; ".join(bad))
')"
[ "$res" = OK ] && ok "W1 one PR in each fresh repository, none where a skip rule applies, boom cleaned up (W1c)" || bad "W1 $res"
has "W1 the pull request says how to decline" "$(printf '%s' "$S" | pyj 'import json,sys;print([r for r in json.load(sys.stdin) if r["name"]=="fresh"][0]["prs"][0]["body"])')" "close this pull request"
# W1b every write
wr="$(python3 -I - "$T/req.log" <<'PY'
import json,sys,re
bad=[]
for l in open(sys.argv[1]):
    e=json.loads(l)
    if e["m"] in ("GET","HEAD"): continue
    p=e["p"]
    if re.search(r"/app/installations/\d+/access_tokens$",p): continue
    ok=False
    if e["m"]=="POST" and p.endswith("/git/refs") and e.get("branch")=="refs/heads/loki/add-verify": ok=True
    if e["m"]=="PUT" and p.endswith("/contents/.github/workflows/loki-verify.yml") and e.get("branch")=="loki/add-verify": ok=True
    if e["m"]=="POST" and p.endswith("/pulls") and e.get("head")=="loki/add-verify": ok=True
    if e["m"]=="DELETE" and p.endswith("/git/refs/heads/loki/add-verify"): ok=True
    if e["m"]=="POST" and p.startswith("/api/v3/app-manifests/"): ok=True
    if not ok: bad.append(e["m"]+" "+p)
print("OK" if not bad else "; ".join(bad[:5]))
PY
)"
[ "$wr" = OK ] && ok "W1b every write is our branch, our one file, our pull request or removing our branch" || bad "W1b $wr"
exp="$(cd "$APP" && HU="127.0.0.1:$FAKE_PORT" bun -e 'import {workflowText} from "./src/workflow.ts"; process.stdout.write(workflowText({host: process.env.HU, runsOn: "ci-runner"}))')"
got="$(printf '%s' "$S" | pyj 'import json,sys;print([r for r in json.load(sys.stdin) if r["name"]=="fresh"][0]["written"][0]["content"],end="")')"
[ -n "$exp" ] && [ "$exp" = "$got" ] && ok "W1b the file is the generator's text for this host" || bad "W1b the file differs from the generator output"
# the generator contract for a server that is not github.com
case "$got" in *asklokesh/loki-mode*) bad "W1b the GHES file references asklokesh/loki-mode" ;; *) ok "W1b the GHES file references no github.com action or workflow" ;; esac
case "$got" in *ubuntu-latest*) bad "W1b the GHES file uses ubuntu-latest" ;; *) ok "W1b the GHES file does not use ubuntu-latest" ;; esac
case "$got" in *upload-artifact@v4*|*download-artifact@v4*) bad "W1b the GHES file uses artifact v4" ;; *) ok "W1b the GHES file uses no artifact v4 action" ;; esac
has "W1b RUNS_ON reaches the file" "$got" "ci-runner"

# W2 replay
n_put="$(grep -c '"m":"PUT"' "$T/req.log")"
[ "$(hook installation "$body")" = 202 ] && ok "W2 the same webhook again is 202" || bad "W2 replay not 202"
wait_for idle_ge "$T/svc1.log" 2 || bad "W2 the queue never went idle"
S="$(state)"
res="$(printf '%s' "$S" | pyj '
import json,sys
S={r["name"]:r for r in json.load(sys.stdin)}
mine=lambda r:[p for p in r["prs"] if p["number"]>=100]
print("OK" if all(len(mine(S[n]))==1 and S[n]["created"]==1 for n in ["fresh","fresh2"]) and not mine(S["boom"]) else "a replay opened or lost a pull request")
')"
[ "$res" = OK ] && ok "W2 a replayed webhook opens nothing new" || bad "W2 $res"
[ "$(grep -c '"m":"PUT"' "$T/req.log")" = "$((n_put + 1))" ] && ok "W2 only the always-failing repository was tried again (one more file write)" || bad "W2 more file writes than expected after a replay"

# W3 all repositories, paginated
all='{"action":"added","installation":{"id":11,"repository_selection":"all"},"repository_selection":"all","repositories_added":[],"repositories_removed":[],"sender":{"login":"someone"}}'
[ "$(hook installation_repositories "$all")" = 202 ] && ok "W3 installation_repositories.added is 202" || bad "W3 not 202"
wait_for idle_ge "$T/svc1.log" 3 || bad "W3 the queue never went idle"
S="$(state)"
res="$(printf '%s' "$S" | pyj '
import json,sys
S={r["name"]:r for r in json.load(sys.stdin)}
mine=lambda r:[p for p in r["prs"] if p["number"]>=100]
bad=[n for n in ["p1","p2","p3","p4","p5","fresh","fresh2"] if len(mine(S[n]))!=1]
print("OK" if not bad else "not exactly one PR: "+",".join(bad))
')"
[ "$res" = OK ] && ok "W3 the rest opened once each, the earlier ones not again" || bad "W3 $res"
grep -q 'installation/repositories.*"q":"[^"]*page=9' "$T/req.log" && ok "W3 every page was read (page 9 requested)" || bad "W3 the last page was never requested"
grep -q '"evt":"enumerated".*"repositories":17' "$T/svc1.log" && ok "W3 17 repositories enumerated" || bad "W3 enumeration count"

# W1d a request that made its branch or pull request and then answered 502 must not be undone
n0="$(idles "$T/svc1.log")"
amb='{"action":"created","installation":{"id":44,"repository_selection":"selected"},"repositories":[{"full_name":"ambig/ambigpr"},{"full_name":"ambig/ambigref"}],"sender":{"login":"someone"}}'
[ "$(hook installation "$amb")" = 202 ] && ok "W1d installation.created for the 502 cases is 202" || bad "W1d not 202"
wait_for idle_ge "$T/svc1.log" "$((n0 + 1))" || bad "W1d the queue never went idle"
res="$(state | pyj '
import json,sys
S={r["name"]:r for r in json.load(sys.stdin)}
bad=[]
for n in ["ambigpr","ambigref"]:
    r=S[n]; op=[p for p in r["prs"] if p["number"]>=100 and p["state"]=="open"]
    if len(op)!=1: bad.append(n+" has %d open pull requests"%len(op))
    if not r["branch"] or r["deleted"]!=0: bad.append(n+" lost its branch")
if len(S["ambigref"]["written"])!=1: bad.append("ambigref file not written once")
print("OK" if not bad else "; ".join(bad))
')"
[ "$res" = OK ] && ok "W1d a created-then-502 branch or pull request is kept and the pull request stays open" || bad "W1d $res"
grep -q '"evt":"opened".*ambigpr' "$T/svc1.log" && ok "W1d the lost-answer pull request is reported as opened" || bad "W1d ambigpr not reported opened"

# Q1 the queue drops a gone installation and says when it is stopping
res="$(cd "$APP" && bun -e '
import { InstallQueue } from "./src/queue.ts";
const ran: string[] = [];
const q = new InstallQueue(async (_i, it) => { ran.push(it.name); await new Promise((r) => setTimeout(r, 40)); }, { max: 10, parallel: 1, log: () => {} });
q.push(1, [{ name: "a", info: null }, { name: "b", info: null }, { name: "c", info: null }]);
await new Promise((r) => setTimeout(r, 10));
q.drop(1); await q.idle();
let woke = false; void q.whenStopped.then(() => { woke = true; });
const before = q.stopping; await q.stop(); await Promise.resolve();
process.stdout.write(ran.join(",") === "a" && q.waiting === 0 && !before && q.stopping && woke ? "OK" : "BAD " + ran.join(",") + " " + q.waiting + " " + before + " " + q.stopping + " " + woke);
' 2>&1)"
[ "$res" = OK ] && ok "Q1 drop() ends an installation's queue after the running item; stop() sets stopping and wakes waits" || bad "Q1 $res"

# Q2 the startup pass is tried again until it succeeds; a 429 is left to the service's own wait, which honours Retry-After
res="$(cd "$APP" && bun -e '
import { startupUntilDone } from "./src/server.ts";
let calls = 0; const waits: number[] = [], logged: string[] = [];
const queue = { stopping: false, whenStopped: new Promise<void>(() => {}) };
await startupUntilDone({ queue, startupPass: async () => { if (++calls < 8) throw new Error("no network yet"); } } as never, (e, f) => { logged.push(`${e}:${f?.retry_in_ms}`); }, async (ms) => { waits.push(ms); });
const ok = calls === 8 && waits.join(",") === "30000,60000,120000,240000,480000,600000,600000" && logged.length === 7 && logged[0] === "error:30000";
process.stdout.write(ok ? "OK" : `BAD ${calls} ${waits.join(",")} ${logged.join(",")}`);
' 2>&1)"
[ "$res" = OK ] && ok "Q2 a failed startup pass is tried again after 30 s, then at growing intervals up to 10 minutes" || bad "Q2 $res"
grep -q 'doNotRetry: \[.*\b429\b' "$APP/src/service.ts" && ok "Q2b the retry plugin leaves a 429 to the service's own wait" || bad "Q2b 429 is retried by the plugin"

# W4 stop
_min_signal_job "$SVC_PID" && wait_for grep -q '"evt":"stopped"' "$T/svc1.log" && ok "W4 SIGTERM stops cleanly" || bad "W4 could not stop the service cleanly"

# W5 startup pass
curl -s "http://127.0.0.1:$FAKE_PORT/__list?ids=11,22,33" >/dev/null
puts="$(grep -c '"m":"PUT"' "$T/req.log")"
start_svc "$T/svc2.log" || { bad "W5 the service did not restart"; finish; exit 1; }
wait_for idle_ge "$T/svc2.log" 1 || bad "W5 the startup pass never finished"
S="$(state)"
res="$(printf '%s' "$S" | pyj '
import json,sys
S={r["name"]:r for r in json.load(sys.stdin)}
mine=lambda r:[p for p in r["prs"] if p["number"]>=100]
bad=[]
if len(mine(S["late"]))!=1: bad.append("late not opened once")
if S["never"]["prs"] or S["never"]["written"]: bad.append("suspended installation touched")
for n in ["fresh","fresh2","p1","p5"]:
    if len(mine(S[n]))!=1 or S[n]["created"]!=1: bad.append("reopened "+n)
print("OK" if not bad else "; ".join(bad))
')"
[ "$res" = OK ] && ok "W5 the startup pass opened only the missing pull request" || bad "W5 $res"
[ "$(grep -c '"m":"PUT"' "$T/req.log")" -le "$((puts + 2))" ] && ok "W5 no other file was written (late, plus the always-failing one)" || bad "W5 too many file writes"
grep -q '/app/installations/33/access_tokens' "$T/req.log" && bad "W5 a token was requested for the suspended installation" || ok "W5 the suspended installation was left alone"
_min_signal_job "$SVC_PID" 2>/dev/null

# L1 logs
leak=""
for pat in "$SECRET" "BEGIN" "ghs_" "eyJ" "sha256=" "someone" "Bearer"; do
    grep -qF -- "$pat" "$T/svc1.log" "$T/svc2.log" "$T/svc1.log.err" "$T/svc2.log.err" 2>/dev/null && leak="$leak $pat"
done
[ -z "$leak" ] && ok "L1 no token, key, secret, signature or payload field in any log" || bad "L1 found in logs:$leak"

# R register
rm -f "$T/creds.env"
env GH_HOST="$HOST_URL" bun "$APP/src/register.ts" --url https://svc.example --out "$T/creds.env" >"$T/reg.out" 2>"$T/reg.err" &
REG=$!; PIDS+=("$REG")
wait_for grep -q 'Open http://127.0.0.1:' "$T/reg.out" || bad "R1 the register page never opened: $(head -3 "$T/reg.err")"
RP="$(sed -n 's/.*Open http:\/\/127.0.0.1:\([0-9]*\)\/.*/\1/p' "$T/reg.out" | head -1)"
rp="$(curl -s "http://127.0.0.1:$RP/")"
res="$(printf '%s' "$rp" | python3 -I -c '
import sys,re,html,json
t=sys.stdin.read()
m=re.search(r"name=\"manifest\" value=\"([^\"]*)\"",t); a=re.search(r"action=\"([^\"]*)\"",t)
mf=json.loads(html.unescape(m.group(1))); act=html.unescape(a.group(1))
bad=[]
if mf["default_permissions"]!={"contents":"write","workflows":"write","pull_requests":"write","metadata":"read"}: bad.append("permissions")
if mf["default_events"]!=[]: bad.append("events")
if mf["hook_attributes"]["url"]!="https://svc.example/webhook": bad.append("webhook url")
if not mf["redirect_url"].endswith("/callback") or "127.0.0.1" not in mf["redirect_url"]: bad.append("redirect")
if not re.search(r"/settings/apps/new\?state=[0-9a-f]{32}$",act): bad.append("action "+act)
print("OK|"+act.rsplit("=",1)[1] if not bad else "BAD "+",".join(bad))
')"
case "$res" in OK\|*) ok "R1 the page posts the manifest: exact permissions, no events, our webhook and callback"; STATE="${res#OK|}" ;; *) bad "R1 $res"; STATE=x ;; esac
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$RP/callback?code=c1&state=wrong")" = 400 ] && ok "R2 a wrong state is refused" || bad "R2 wrong state accepted"
[ ! -s "$T/creds.env" ] && ok "R2 nothing was written" || bad "R2 a file was written for a wrong state"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "http://127.0.0.1:$RP/")" = 400 ] && ok "R5 a foreign Host header is refused" || bad "R5 foreign host accepted"
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$RP/callback?code=c1&state=$STATE")" = 200 ] && ok "R3 the right state is accepted" || bad "R3 right state refused"
wait_for _min_job_done "$REG" || { bad "R3 registration did not exit"; finish; exit 1; }
wait "$REG"; rc=$?
[ "$rc" -eq 0 ] && ok "R3 register exits 0" || bad "R3 register exit $rc"
mode="$(python3 -I -c 'import os,sys;print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$T/creds.env" 2>/dev/null)"
[ "$mode" = 0o600 ] && ok "R3 the credentials file has mode 600" || bad "R3 mode is $mode"
creds="$(cat "$T/creds.env" 2>/dev/null)"
has "R3 APP_ID" "$creds" "APP_ID=4242"
has "R3 WEBHOOK_SECRET" "$creds" "WEBHOOK_SECRET=whsec-fake-0123456789"
has "R3 PRIVATE_KEY on one line with escaped newlines" "$creds" 'PRIVATE_KEY=-----BEGIN RSA PRIVATE KEY-----\nFAKEKEYBODYFAKEKEYBODY\n-----END RSA PRIVATE KEY-----'
has "R3 GH_HOST for a company server keeps its scheme" "$creds" "GH_HOST=http://127.0.0.1:$FAKE_PORT"
case "$creds" in *cs-fake*) bad "R3 the client secret was stored" ;; *) ok "R3 no client secret stored" ;; esac
printed="$(cat "$T/reg.out" "$T/reg.err")"
case "$printed" in *whsec-fake*|*FAKEKEY*|*cs-fake*) bad "R3 register printed a secret" ;; *) ok "R3 register printed no secret" ;; esac
has "R3 the printed install link is the server form" "$printed" "$HOST_URL/github-apps/loki-verify-test/installations/new"
# R6 an unwritable path fails before anything is registered
out="$(env GH_HOST="$HOST_URL" bun "$APP/src/register.ts" --url https://svc.example --out "$T/no-such-dir/c.env" 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && ok "R6 an unwritable --out is refused (exit 2) before the page opens" || bad "R6 exit $rc"
case "$out" in *"Open http://"*) bad "R6 the page opened anyway" ;; *) ok "R6 no page was served" ;; esac
# R7 stopping the script before GitHub answered leaves no empty file behind
for sig in INT TERM; do
    env GH_HOST="$HOST_URL" python3 -I -c 'import os,signal,sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' bun "$APP/src/register.ts" --url https://svc.example --out "$T/stop.env" >"$T/stop.out" 2>&1 & # a background job starts with SIGINT ignored
    SP=$!; PIDS+=("$SP"); wait_for grep -q 'Open http://127.0.0.1:' "$T/stop.out"; was=no; [ -e "$T/stop.env" ] && was=yes
    _min_signal_job "$SP" "$sig" && wait_for _min_job_done "$SP" || { bad "R7 could not stop registration with SIG$sig"; finish; exit 1; }
    wait "$SP"; rc=$?
    [ "$rc" -eq 130 ] && [ "$was" = yes ] && [ ! -e "$T/stop.env" ] && ok "R7 SIG$sig: exit 130 and the empty credentials file is removed" || bad "R7 SIG$sig: exit $rc, file made $was, left $([ -e "$T/stop.env" ] && echo yes || echo no)"
    rm -f "$T/stop.env"
done
cp "$T/creds.env" "$T/creds.before"
env GH_HOST="$HOST_URL" bun "$APP/src/register.ts" --url https://svc.example --out "$T/creds.env" >/dev/null 2>"$T/reg2.err"; rc=$?
[ "$rc" -eq 2 ] && cmp -s "$T/creds.env" "$T/creds.before" && ok "R4 an existing file is refused and unchanged" || bad "R4 exit $rc or the file changed"

# D static
df="$APP/Dockerfile"
grep -q '^FROM ' "$df" && ! grep '^FROM ' "$df" | grep -qvE '^FROM oven/bun:[0-9]+\.[0-9]+\.[0-9]+' && ok "D1 base image pinned by exact tag" || bad "D1 base image not pinned by an exact tag"
grep -q '^USER ' "$df" && ! grep -Eq '^USER (root|0)$' "$df" && ok "D1 runs as a non-root user" || bad "D1 no non-root USER"
grep -q -- '--check' "$df" && ok "D1 the image build runs the bundle's --check" || bad "D1 no --check"
python3 -I -c 'import json,sys;f=json.load(open(sys.argv[1]))["files"];sys.exit(1 if any(x.startswith("packages/github-app") or x=="packages/" or x=="packages" for x in f) else 0)' "$ROOT/package.json" && ok "D2 packages/github-app is not in the npm package files" || bad "D2 packages/github-app is in files"

finish
