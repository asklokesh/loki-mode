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
if _min_offline; then
    [ -r "$APP/node_modules/octokit/package.json" ] ||
        { echo "FAIL: github-app requires staged GitHub App dependencies" >&2; exit 2; }
elif [ ! -d "$APP/node_modules" ]; then
    bun install --cwd "$APP" --frozen-lockfile --ignore-scripts >/dev/null 2>&1 || { echo "github-app: bun install failed in packages/github-app" >&2; exit 2; }
fi

# Inject only metadata readers. No startup pass, installation grant, webhook or external request.
if (
    # Nested Darwin test roots can exceed sockaddr_un. Use an owned short
    # root only when necessary and validate cleanup inside this subshell.
    export INCIDENT_FIXTURE="$T/i"
    socket="$INCIDENT_FIXTURE/incident.sock"
    if [ "${#socket}" -gt 103 ]; then
        . <(sed -n '/^<!-- BEGIN LOKI_RUN_TMP_HELPERS -->$/,/^<!-- END LOKI_RUN_TMP_HELPERS -->$/p' CLAUDE.md | sed '1,2d; /^```/,$d')
        export TMPDIR=/tmp
        loki_run_tmp_create || exit 2
        trap 'rc=$?; loki_run_tmp_cleanup || rc=1; exit "$rc"' EXIT
        export INCIDENT_FIXTURE="$LOKI_RUN_TMP"
    else
        mkdir -m 700 "$INCIDENT_FIXTURE" || exit 2
    fi
    bun --no-install --no-env-file - <<'INCIDENT'
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostInfo } from "./packages/github-app/src/config.ts";
import { incidentIdentityProvider, listenForIncidentReads } from "./packages/github-app/src/service.ts";
import { currentIncidentProvider } from "./loki-ts/src/util/code_host.ts";
import { incidentReaderOptions, openIncidentAuthority } from "./loki-ts/src/util/incident_connector.ts";
import { signDeployRecord } from "./loki-ts/src/util/receipt_signer.ts";
const pin = {host:"ghe.example.test:8443",app_id:12,installation_id:34,account_id:56,repository_id:78,repo:"acme/pay"};
const cfg = {appId:12,hostInfo:hostInfo(pin.host)}, {api,web} = cfg.hostInfo;
const account = {id:56,login:"Acme"}, membership = {id:34,app_id:12,account,target_id:56,target_type:"Organization",
  repository_selection:"selected",updated_at:"2026-01-01T12:00:00Z",suspended_at:null,suspended_by:null};
const repository = {id:78,owner:account,name:"Pay",full_name:"Acme/Pay",html_url:web+"/Acme/Pay",archived:false,disabled:false};
const calls = [];
function readers({before,repo,after,origin=api,metadata={},offline=false}={}) {
  let n=0;
  const reader = (app) => Object.assign(async (route,opts) => {
    calls.push(route);
    assert.equal(opts.owner,"acme"); assert.equal(opts.repo,"pay"); assert.equal(opts.baseUrl,api);
    assert.equal(opts.request.redirect,"error"); assert.equal(opts.request.signal.aborted,false);
    if (offline) throw Error("provider unavailable");
    return {status:200,headers:{date:new Date().toUTCString()},url:api+"/repos/acme/pay"+(app?"/installation":""),
      data:app?{...membership,...(n++===0?before:after)}:{...repository,...repo},...metadata};
  }, {endpoint:{DEFAULTS:{baseUrl:origin}}});
  return [cfg,{request:reader(true)},{installationId:34,request:reader(false)}];
}
const provider = options => incidentIdentityProvider(...readers(options));
const check = (reader,scope=pin) => currentIncidentProvider(reader,scope);
assert.deepEqual(await check(provider()),pin);
const route="GET /repos/{owner}/{repo}";
assert.deepEqual(calls,[route+"/installation",route,route+"/installation"]);
calls.length=0;
for(const diff of [{host:"ghe.example.test"},{host:"https://"+pin.host},{app_id:13},{installation_id:35},{repository_id:0},{repo:"acme/.."}])
  assert.equal(await check(provider(),{...pin,...diff}),null);
assert.equal(await check(provider({origin:"https://ghe.example.test/api/v3"})),null);
assert.equal(calls.length,0);
for(const change of [
  {before:{app_id:13}},{before:{account:{...account,id:57}}},{before:{suspended_at:undefined}},
  {after:{suspended_at:"2026-01-02T00:00:00Z"}},{after:{id:35}},{after:{repository_selection:"all"}},
  {after:{updated_at:"2026-01-02T00:00:00Z"}},{repo:{id:79}},{repo:{full_name:"Acme/Other"}},
  {repo:{owner:{...account,id:57}}},{repo:{archived:true}},{repo:{disabled:true}},
  {metadata:{status:304}},{metadata:{url:"https://other.example.test/api/v3/repos/acme/pay/installation"}},
  {metadata:{headers:{date:new Date(Date.now()-120000).toUTCString()}}},{metadata:{headers:{date:new Date().toUTCString(),age:"3"}}},
  {offline:true}
]) assert.equal(await check(provider(change)),null);
assert.equal(await check(undefined),null);
assert.equal(await check(async p=>({...p,org:"wrong"})),null);
assert.equal(await check(async p=>({...p,repository_id:79})),null);
assert.deepEqual(await check(async p=>p,{...pin,org:"private",user:"operator"}),pin);
const dir = process.env.INCIDENT_FIXTURE, file = join(dir,"enrollment.json"), socket = join(dir,"incident.sock");
const {privateKey,publicKey} = generateKeyPairSync("ed25519");
const pem = publicKey.export({type:"spki",format:"pem"}), keyPin = createHash("sha256").update(pem).digest("hex");
const scope = {...pin,org:"acme",project:"payments",team:"checkout",enrollment_id:"enroll-01"};
const enroll = (viewers) => writeFileSync(file, JSON.stringify(signDeployRecord({
  schema:"loki.incident-enrollment/1",scope,viewers,issued_at:new Date(Date.now()-1000).toISOString(),
  expires_at:new Date(Date.now()+60000).toISOString()},privateKey)),{mode:0o600});
writeFileSync(join(dir,"operator.pem"),pem,{flag:"wx",mode:0o600});
enroll(["owner"]);
const authority = openIncidentAuthority(dir,keyPin);
assert.equal(authority.socket,socket);
const {incidentProvider:read,incidentEnrollment} = incidentReaderOptions(authority);
const owner = {org:null,user:null,host:pin.host,repo:pin.repo};
assert.deepEqual(incidentEnrollment(owner),scope);
assert.equal(incidentEnrollment({...owner,org:"acme",user:"other"}),null);
assert.equal(incidentEnrollment({...owner,host:"ghe.example.test"}),null);
calls.length=0;
assert.equal(await check(read),null);
const [settings,app,client] = readers();
const listen = () => listenForIncidentReads(dir,keyPin,settings,app,client);
const tooLong=join(dir,"a".repeat(105));
mkdirSync(tooLong,{mode:0o700});
for (const name of ["operator.pem","enrollment.json"])
  writeFileSync(join(tooLong,name),readFileSync(join(dir,name)),{flag:"wx",mode:0o600});
await assert.rejects(listenForIncidentReads(tooLong,keyPin,settings,app,client));
assert.equal(lstatSync(join(tooLong,"incident.sock"),{throwIfNoEntry:false}),undefined);
await assert.rejects(listenForIncidentReads(dir,"a".repeat(64),settings,app,client));
await assert.rejects(listenForIncidentReads(dir,keyPin,settings,app,{...client,installationId:35}));
await assert.rejects(listenForIncidentReads(dir,keyPin,...readers({origin:"https://other.example.test/api/v3"})));
assert.equal(lstatSync(socket,{throwIfNoEntry:false}),undefined);
writeFileSync(socket,"occupied",{flag:"wx",mode:0o600});
await assert.rejects(listen());
assert.equal(readFileSync(socket,"utf8"),"occupied");
unlinkSync(socket);
const server = await listen();
try {
  assert.ok(lstatSync(socket).isSocket());
  await assert.rejects(listen());
  assert.equal(await check(read,{...pin,repository_id:79}),null);
  assert.equal(calls.length,0,"listening requires no provider calls");
  assert.deepEqual(await check(read),pin);
  assert.deepEqual(calls,[route+"/installation",route,route+"/installation"]);
  const active = membership.suspended_at;
  membership.suspended_at=new Date().toISOString();
  assert.equal(await check(read),null);
  membership.suspended_at=active;
  const count = calls.length;
  enroll(["owner","other"]);
  assert.equal(authority.current(),undefined);
  assert.equal(incidentEnrollment(owner),null);
  const next = openIncidentAuthority(dir,keyPin);
  assert.ok(next?.current());
  const changed = incidentReaderOptions(next);
  assert.deepEqual(changed.incidentEnrollment({...owner,org:"acme",user:"other"}),scope);
  assert.equal(changed.incidentEnrollment({...owner,org:"other",user:"other"}),null);
  assert.equal(await check(changed.incidentProvider),null,
    "a fresh enrollment cannot reuse a listener opened for the old one");
  assert.equal(calls.length,count);
} finally { await new Promise(resolve => server.close(resolve)); }
INCIDENT
)
then ok "G1d passive incident identity requires current App, installation and repository on the exact host"
else bad "G1d passive incident identity"; fi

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
hook() { # hook <event> <body> [signature] [delivery]: prints the HTTP status
    local sig="${3:-$(sign "$2")}"
    curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$SVC_PORT/webhook" -H "x-github-event: $1" -H "x-github-delivery: ${4:-d-$RANDOM}" -H "x-hub-signature-256: $sig" -H 'content-type: application/json' --data-binary "$2"
}
idle_ge() { [ "$(idles "$1")" -ge "$2" ]; }
idles() { grep -c '"evt":"idle"' "$1" 2>/dev/null || true; }
state() { curl -s "http://127.0.0.1:$FAKE_PORT/__state"; }
pyj() { python3 -I -c "$@"; } # ordinary state on stdin, enterprise evidence paths in argv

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
q.push(1, [{ name: "a" }, { name: "b" }, { name: "c" }]);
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

# W6 the suspension ends: without a handler for it the repositories of that installation get no pull request until the next restart
hook installation '{"action":"unsuspend","installation":{"id":33},"sender":{"login":"someone"}}' >/dev/null
wait_for idle_ge "$T/svc2.log" 2 || bad "W6 nothing was queued after unsuspend"
res="$(state | pyj '
import json,sys
r=[r for r in json.load(sys.stdin) if r["name"]=="never"][0]
print("OK" if len([p for p in r["prs"] if p["number"]>=100])==1 and r["created"]==1 else str(r["prs"]))
')"
[ "$res" = OK ] && ok "W6 an unsuspended installation gets its pull request without a restart" || bad "W6 $res"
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
# A new child may not have opened its output yet when the parent first checks readiness.
for sig in INT TERM; do
    stop_log="$T/stop-$sig.out"
    stop_file="$T/stop-$sig.env"
    env GH_HOST="$HOST_URL" python3 -I -c 'import os,signal,sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' bun "$APP/src/register.ts" --url https://svc.example --out "$stop_file" >"$stop_log" 2>&1 & # a background job starts with SIGINT ignored
    SP=$!; PIDS+=("$SP")
    if ! wait_for grep -q 'Open http://127.0.0.1:' "$stop_log"; then
        bad "R7 registration did not become ready for SIG$sig"
        _min_signal_job "$SP" || :
        _min_reap_stopped "$SP"
        finish; exit 1
    fi
    was=no; [ -e "$stop_file" ] && was=yes
    _min_signal_job "$SP" "$sig" && wait_for _min_job_done "$SP" || { bad "R7 could not stop registration with SIG$sig"; finish; exit 1; }
    wait "$SP"; rc=$?
    [ "$rc" -eq 130 ] && [ "$was" = yes ] && [ ! -e "$stop_file" ] && ok "R7 SIG$sig: exit 130 and the empty credentials file is removed" || bad "R7 SIG$sig: exit $rc, file made $was, left $([ -e "$stop_file" ] && echo yes || echo no)"
    rm -f "$stop_file"
done
cp "$T/creds.env" "$T/creds.before"
env GH_HOST="$HOST_URL" bun "$APP/src/register.ts" --url https://svc.example --out "$T/creds.env" >/dev/null 2>"$T/reg2.err"; rc=$?
[ "$rc" -eq 2 ] && cmp -s "$T/creds.env" "$T/creds.before" && ok "R4 an existing file is refused and unchanged" || bad "R4 exit $rc or the file changed"

# Opt-in enterprise-shaped provisioning with real App handlers and loopback HTTP only.
if [ "${LOKI_ENTERPRISE_SIMULATION:-}" = 1 ]; then
    stage="${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}"
    [[ "$stage" = /* && "$stage" != "$ROOT" ]] || { bad "EAPP needs the detached build"; finish; exit 1; }
    app_bundle="$stage/packages/github-app/dist/server.js"
    bundle_pin="$(pyj '
import hashlib,pathlib,sys
path = pathlib.Path(sys.argv[1])
if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_file() or not path.stat().st_size:
    raise SystemExit("missing or linked detached App bundle")
print(hashlib.sha256(path.read_bytes()).hexdigest())
' "$app_bundle")" || { bad "EAPP detached bundle unavailable"; finish; exit 1; }
    cat > "$T/enterprise-preload.ts" <<'TS' || exit 1
import { readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const entry = process.argv[1];
if (!entry || realpathSync(entry) !== process.env.ENTERPRISE_APP_ENTRY ||
    realpathSync(process.execPath) !== realpathSync(process.env.LOKI_EXERCISE_BUN_EXE!)) throw new Error("Unexpected App executable");
const bundle = digest(entry);
if (bundle !== process.env.ENTERPRISE_APP_PIN) throw new Error("App bundle changed");
console.log("APP_RUNTIME " + JSON.stringify({bundle, bun:{version:Bun.version, sha256:digest(process.execPath)}}));
// This fixture has no external listener or GitHub service. Route both sides
// through local sockets and refuse a redirect outside the stand-in.
const listen = Bun.serve.bind(Bun);
Object.assign(Bun, {serve(options: Parameters<typeof Bun.serve>[0]) {
  return listen({...options, hostname:"127.0.0.1"});
}});
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://github.enterprise.test") throw new Error("Unexpected enterprise fixture destination");
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("x-fixture-origin", url.origin);
  const target = new URL(url.pathname + url.search, process.env.ENTERPRISE_LOOPBACK);
  if (target.origin !== process.env.ENTERPRISE_LOOPBACK || target.hostname !== "127.0.0.1") throw new Error("Unexpected loopback target");
  return realFetch(target, { ...init, headers, redirect: "error" });
}, { preconnect() {} }) as typeof fetch;
TS
    app_command=(GH_HOST=https://github.enterprise.test ENTERPRISE_LOOPBACK="$HOST_URL"
        ENTERPRISE_APP_ENTRY="$app_bundle" ENTERPRISE_APP_PIN="$bundle_pin"
        bun --no-install --no-env-file --preload "$T/enterprise-preload.ts" "$app_bundle")
    if ! env "${app_command[@]}" --check >"$T/enterprise-check.log" 2>&1 ||
        ! grep -qx 'loki-verify-app: --check ok' "$T/enterprise-check.log"; then
        bad "EAPP local App bundle --check failed"; finish; exit 1
    fi
    start_enterprise() {
        env $(svc_env) "${app_command[@]}" >"$1" 2>"$1.err" &
        SVC_PID=$!; PIDS+=("$SVC_PID")
        wait_for grep -q '"evt":"listening"' "$1" || return 1
        SVC_PORT="$(sed -n 's/.*"evt":"listening".*"port":\([0-9]*\).*/\1/p' "$1" | head -1)"
        [ -n "$SVC_PORT" ]
    }
    enterprise_edit() {
        curl -fsS -X POST "$HOST_URL/__enterprise" -H 'Content-Type: application/json' --data-binary "$1" >/dev/null
    }
    enterprise_repo_writes() {
        pyj 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if (r := json.loads(l)).get("origin") == "https://github.enterprise.test" and r["p"].startswith("/api/v3/repos/") and r["m"] in ("POST","PUT","DELETE")))' "$T/req.log"
    }
    enterprise_ready() {
        grep -q '"evt":"startup-pass","installations":24' "$1" &&
            [ "$(grep -c '"evt":"enumerated"' "$1")" = 24 ] &&
            grep -q '"evt":"idle"' "$1"
    }

    ids="$(python3 -I -c 'print(",".join(map(str, range(1001, 1025))))')"
    curl -fsS "$HOST_URL/__list?ids=$ids" >/dev/null
    elog="$T/enterprise-app.log"
    start_enterprise "$elog" && wait_for enterprise_ready "$elog" || { bad "EAPP startup did not finish all 24 installations"; finish; exit 1; }
    state >"$T/enterprise-app-before.json"
    if pyj '
import json,sys
rows = [r for r in json.load(open(sys.argv[1])) if r["owner"].startswith("enterprise-")]
assert len(rows) == 300 and len({r["owner"] for r in rows}) == 24
assert sum(len(r["prs"]) for r in rows) == 132
for r in rows:
    n = int(r["name"][5:])
    if n == 1 or n >= 9:
        assert len(r["prs"]) == r["created"] == len(r["written"]) == 1 and r["prs"][0]["state"] == "open", r["name"]
        workflow = r["written"][0]["content"]
        assert "github.enterprise.test" in workflow and "ubuntu-latest" not in workflow, workflow[:300]
    else:
        assert not r["prs"] and not r["branch"], r["name"]
        assert r["created"] == r["deleted"] == (1 if n in (3,4) else 0), r["name"]
        assert len(r["written"]) == (1 if n == 4 else 0), r["name"]
requests = [json.loads(l) for l in open(sys.argv[2])]
trunk = [r for r in requests if r.get("origin") == "https://github.enterprise.test" and r["m"] == "POST" and r["p"] == "/api/v3/repos/enterprise-04/repo-001/pulls"]
assert len(trunk) == 1 and trunk[0]["base"] == "trunk"
' "$T/enterprise-app-before.json" "$T/req.log"; then
        ok "EAPP 24 installations and 300 repositories: 132 setup PRs and 168 permission or eligibility skips"
    else
        bad "EAPP initial inventory or permission boundaries"
    fi

    if [ -n "${LOKI_ENTERPRISE_INSTALLATION_REPORT:-}" ]; then
        # Use the authenticated API pages that the real App consumed, not the seeded repository registry.
        pyj '
import hashlib,json,sys
entries = [json.loads(line) for line in open(sys.argv[1])]
seen = [r for r in entries if r.get("m") == "EVIDENCE" and r.get("origin") == "https://github.enterprise.test"]
installations = [i for r in seen for i in r.get("installations", [])]
accounts = {i["id"]: i["account"] for i in installations if i["suspended_at"] is None and not i.get("revoked")}
assert len(installations) == len(accounts) == 24
rows = []
for page in (r for r in seen if "repositories" in r):
    for repo in page["repositories"]:
        assert accounts[page["installation"]] == repo["owner"]
        rows.append(dict(installation_id=page["installation"], repository_id=repo["id"],
            owner_id=repo["owner"]["id"], owner=repo["owner"]["login"], repository=repo["full_name"],
            installation_state="active", state="disabled" if repo["disabled"] else "archived" if repo["archived"] else "fork" if repo["fork"] else "active"))
rows.sort(key=lambda row: row["repository"])
assert len(rows) == len({r["repository"] for r in rows}) == len({r["repository_id"] for r in rows}) == 300
assert {r["installation_id"] for r in rows} == set(accounts)
wire = json.dumps(rows, separators=(",", ":"))
json.dump(dict(schema="loki.enterprise-installation/1", evidence="offline_synthetic_app_fixture",
               host="github.enterprise.test", inventory_sha256=hashlib.sha256(wire.encode()).hexdigest(),
               repository_names_sha256=hashlib.sha256("\n".join(r["repository"] for r in rows).encode()).hexdigest(),
               repositories=rows), open(sys.argv[2], "x"), separators=(",", ":"))
' "$T/req.log" "$T/enterprise-installation-rows.json" || { bad "EAPP exact installation inventory missing"; finish; exit 1; }
        linked_body="$(pyj '
import json,sys
r, = [r for r in json.load(open(sys.argv[1]))["repositories"] if r["repository"] == "enterprise-01/repo-001"]
assert r["state"] == r["installation_state"] == "active"
print(json.dumps(dict(action="created", installation=dict(id=r["installation_id"], repository_selection="selected"),
                      repositories=[dict(id=r["repository_id"], full_name=r["repository"])]), separators=(",", ":")))
' "$T/enterprise-installation-rows.json")" || { bad "EAPP linked repository selection"; finish; exit 1; }
        linked_delivery="enterprise-link-$(openssl rand -hex 12)"
        app_offset="$(wc -l < "$elog")"
        req_offset="$(wc -l < "$T/req.log")"
        idle_before="$(idles "$elog")"
        invalid_status="$(hook installation "$linked_body" "sha256=$(printf '%064d' 0)" "$linked_delivery-invalid")"
        linked_status="$(hook installation "$linked_body" "" "$linked_delivery")"
        if [ "$invalid_status" != 401 ] || [ "$linked_status" != 202 ] || ! wait_for idle_ge "$elog" "$((idle_before + 1))"; then
            bad "EAPP linked signed event was not handled"; finish; exit 1
        fi
        pyj '
import hashlib,json,sys
artifact = json.load(open(sys.argv[1]))
app = [json.loads(line) for line in list(open(sys.argv[2]))[int(sys.argv[3]):]]
api = [json.loads(line) for line in list(open(sys.argv[4]))[int(sys.argv[5]):]]
sent = json.loads(sys.argv[7])
anchor, = [r for r in artifact["repositories"] if (r["installation_id"], r["repository_id"], r["repository"]) ==
    (sent["installation"]["id"], sent["repositories"][0]["id"], sent["repositories"][0]["full_name"])]
handled, = [r for r in app if r.get("evt") == "webhook" and r.get("event") == "installation.created"]
assert (handled["installation"], handled["selection"], handled["repositories"]) == (anchor["installation_id"], "selected", 1)
assert any(r.get("evt") == "webhook-refused" and r.get("reason") == "bad signature" for r in app)
detail, = [r["repository"] for r in api if r.get("m") == "EVIDENCE" and r.get("installation") == anchor["installation_id"]
           and r.get("origin") == "https://" + artifact["host"] and r.get("p") == "/api/v3/repos/" + anchor["repository"]]
assert (detail["id"], detail["owner"]["id"], detail["full_name"]) == (anchor["repository_id"], anchor["owner_id"], anchor["repository"])
artifact["signed_delivery"] = dict(**anchor, delivery_id=sys.argv[6], event=handled["event"],
    status=int(sys.argv[8]), invalid_signature_status=int(sys.argv[9]), payload_sha256=hashlib.sha256(sys.argv[7].encode()).hexdigest())
json.dump(artifact, open(sys.argv[10], "x"), separators=(",", ":"))
' "$T/enterprise-installation-rows.json" "$elog" "$app_offset" "$T/req.log" "$req_offset" "$linked_delivery" "$linked_body" "$linked_status" "$invalid_status" "$T/enterprise-installation-linked.json" ||
            { bad "EAPP signed delivery was not linked to the authenticated repository ID"; finish; exit 1; }
    fi

    enterprise_edit '{"action":"close","repo":"enterprise-01/repo-001"}' &&
        enterprise_edit '{"action":"merge","repo":"enterprise-01/repo-009"}' || bad "EAPP synthetic PR transitions"
    selected='{"action":"created","installation":{"id":1001,"repository_selection":"selected"},"repositories":[{"full_name":"enterprise-01/repo-001"},{"full_name":"enterprise-01/repo-009"},{"full_name":"enterprise-02/repo-001"}]}'
    writes_before="$(enterprise_repo_writes)"
    for replay in 1 2; do
        idle_before="$(idles "$elog")"
        [ "$(hook installation "$selected" "" simulation-duplicate-1)" = 202 ] &&
            wait_for idle_ge "$elog" "$((idle_before + 1))" || bad "EAPP duplicate delivery $replay"
    done
    [ "$(enterprise_repo_writes)" = "$writes_before" ] && ok "EAPP duplicate deliveries leave closed, merged and cross-installation repositories untouched" || bad "EAPP replay caused a write"

    enterprise_edit '{"action":"revoke","installation":1024}' || bad "EAPP revoke injection"
    revoke='{"action":"deleted","installation":{"id":1024,"repository_selection":"selected"}}'
    stale='{"action":"created","installation":{"id":1024,"repository_selection":"selected"},"repositories":[{"full_name":"enterprise-24/repo-003"}]}'
    idle_before="$(idles "$elog")"
    if [ "$(hook installation "$revoke")" = 202 ] && [ "$(hook installation "$stale")" = 202 ] &&
        wait_for idle_ge "$elog" "$((idle_before + 1))" && [ "$(enterprise_repo_writes)" = "$writes_before" ]; then
        ok "EAPP revoked installation cannot write after stale delivery"
    else
        bad "EAPP revoked installation still has access"
    fi
    _min_signal_job "$SVC_PID" && wait_for grep -q '"evt":"stopped"' "$elog" || bad "EAPP old App process did not stop"
    enterprise_edit '{"action":"refresh","installation":1024}' &&
        enterprise_edit '{"action":"grant_workflow_write","repo":"enterprise-24/repo-003"}' &&
        curl -fsS "$HOST_URL/__list?ids=1024" >/dev/null || bad "EAPP refresh injection"
    refreshed="$T/enterprise-app-refresh.log"
    start_enterprise "$refreshed" && wait_for idle_ge "$refreshed" 1 || { bad "EAPP refreshed installation did not finish"; finish; exit 1; }
    state >"$T/enterprise-app-after.json"
    _min_signal_job "$SVC_PID" && wait_for grep -q '"evt":"stopped"' "$refreshed" || bad "EAPP refreshed App process did not stop"
    if pyj '
import hashlib,json,os,pathlib,sys
rows = {r["owner"] + "/" + r["name"]: r for r in json.load(open(sys.argv[1])) if r["owner"].startswith("enterprise-")}
assert len(rows) == 300 and sum(len(r["prs"]) for r in rows.values()) == 133
assert rows["enterprise-24/repo-003"]["prs"][0]["state"] == "open"
assert rows["enterprise-01/repo-001"]["prs"][0]["merged"] is False
assert rows["enterprise-01/repo-009"]["prs"][0]["merged"] is True
inventory = hashlib.sha256("\n".join(sorted(rows)).encode()).hexdigest()
def tool(name):
    key = "LOKI_EXERCISE_" + name.upper()
    h = hashlib.sha256()
    with open(os.environ[key + "_EXE"], "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return dict(version=os.environ[key + "_VERSION"], sha256=h.hexdigest())
tools = {name:tool(name) for name in ("bun","node")}
bundle = pathlib.Path(sys.argv[2])
assert bundle.resolve(strict=True) == bundle
runtime = dict(tools=tools, before=sys.argv[3], after=hashlib.sha256(bundle.read_bytes()).hexdigest())
assert runtime["before"] == runtime["after"]
for phase, log in zip(("check","first","restart"),sys.argv[4:]):
    stamp, = [json.loads(line.split(" ",1)[1]) for line in open(log) if line.startswith("APP_RUNTIME ")]
    assert stamp == dict(bundle=runtime["before"], bun=tools["bun"])
    runtime[phase] = stamp["bundle"]
print("ENTERPRISE_GITHUB_APP " + json.dumps(dict(inventory_sha256=inventory,host="github.enterprise.test", installations=24, repositories=300, initial_setup_prs=132, after_refresh_setup_prs=133, runtime=runtime), separators=(",",":")))
' "$T/enterprise-app-after.json" "$app_bundle" "$bundle_pin" "$T/enterprise-check.log" "$elog" "$refreshed"; then
        ok "EAPP refreshed installation opened one newly writable setup PR"
    else
        bad "EAPP refresh lost lifecycle state or duplicated setup"
    fi
    if [ -n "${LOKI_ENTERPRISE_INSTALLATION_REPORT:-}" ] && [ "$_min_fail" -eq 0 ]; then
        pyj '
import pathlib,sys
evidence = pathlib.Path(sys.argv[1]).read_bytes()
with open(sys.argv[2], "xb") as out:
    out.write(evidence + b"\n")
' "$T/enterprise-installation-linked.json" "$LOKI_ENTERPRISE_INSTALLATION_REPORT" || bad "EAPP linked installation evidence could not be written"
    fi
fi

# D static
df="$APP/Dockerfile"
grep -q '^FROM ' "$df" && ! grep '^FROM ' "$df" | grep -qvE '^FROM oven/bun:[0-9]+\.[0-9]+\.[0-9]+' && ok "D1 base image pinned by exact tag" || bad "D1 base image not pinned by an exact tag"
grep -q '^USER ' "$df" && ! grep -Eq '^USER (root|0)$' "$df" && ok "D1 runs as a non-root user" || bad "D1 no non-root USER"
grep -q -- '--check' "$df" && ok "D1 the image build runs the bundle's --check" || bad "D1 no --check"
python3 -I -c 'import json,sys;f=json.load(open(sys.argv[1]))["files"];sys.exit(1 if any(x.startswith("packages/github-app") or x=="packages/" or x=="packages" for x in f) else 0)' "$ROOT/package.json" && ok "D2 packages/github-app is not in the npm package files" || bad "D2 packages/github-app is in files"

finish
