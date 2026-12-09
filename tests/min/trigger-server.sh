#!/usr/bin/env bash
# autonomy/trigger-server.py: one trigger registry, per-source health and auto-pause, red CI
# repair briefs, trusted review responses. No tests/min file covered this server before (the
# old tests/test_trigger*.py files were deleted in v11.102.0). A stub `loki` on PATH records
# each launch, so no model runs. Python loads the module with importlib (hyphenated filename)
# and calls dispatch_event directly; the last section drives the real HTTP server.
#
# Planted defects used to prove each assertion can fail (revert after each):
#   ci-brief          restore `args = ["start"]` in handle_workflow_run_event
#   ci-branch-gate    delete the `branch != default` check
#   ci-dedup          drop workflow_run from Dispatcher.seen_intake
#   autopause         change `>=` to `>` in TriggerHealth.record
#   reset             skip the consecutive_failures reset on exit 0
#   detached-outcome  do not call on_exit in _reap_child
#   jobs-source       drop the AUTOPAUSE_EXEMPT check
#   review            remove the TRUSTED_ASSOCIATIONS check; make _remove_review_clone a no-op
#   R1h address-optin drop the _address_post_on() check in _address_on_clone (the opt-in-off cell runs address)
#   R1i reply-skip    drop the in_reply_to_id skip in handle_pull_request_review_comment_event (the reply cell runs address)
#   R1j live-release  drop release() from done() in _address_on_clone (the live-mark-released cell and every later review fail)
#   R1k loki-branch   drop the LOKI_RUN_BRANCH_RE check (the feature-x review runs address)
#   R1l sync-loop     drop the loki/ head ref skip in handle_pull_request_event (a synchronize on a Loki branch runs start)
#   R1m empty-review  drop the empty commented review skip (the empty commented review cell runs address)
#   R1ad live-skip    drop the `pr_ref in _ADDRESS_LIVE` check in _address_on_clone (the already-running cell runs address)
#   R1ae keep-record  make _keep_address_record return True without copying (the keep-record cells fail)
#   R1af keep-clone   remove the clone in done() whatever the exit code (the failed-run keep cell fails)
#   R1ag root-release move root.mkdir back above its try in _address_on_clone (the unusable review root cell raises, the mark stays)
#   cli               make --resume leave paused true
#   http-e2e          route workflow_run to handle_issues_event in TRIGGERS
#   B1 restart        (lane B1, LOKI_QUEUE=control) submit always keeps jobs in memory (drop the cpq branch in Dispatcher.submit): the
#                     job is gone after the restart; job_status returns None: the restarted server's /jobs/<id> is 404
#   B1 fail-open      ControlQueue.submit returns False on "error" (no in-memory fallback): the fail-open cell sees a 429
#   B1 consumer       drop the LOKI_QUEUE check in queue-consumer.sh main: the switch-off consumer cell runs loki queue work

. "$(dirname "$0")/lib.sh"
need python3
need git
need curl

SRV="$ROOT/autonomy/trigger-server.py"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

# Fixture: bare origin with main, feature-x and the Loki run branch loki/e10-r1 (same commit), a clone, and a stub loki.
mkdir -p "$T/bin" "$T/seed"
git init -q -b main "$T/seed"
printf 'one\n' > "$T/seed/a.txt"
git -C "$T/seed" add a.txt && git -C "$T/seed" commit -q -m init
git -C "$T/seed" checkout -q -b feature-x
printf 'two\n' > "$T/seed/b.txt"
git -C "$T/seed" add b.txt && git -C "$T/seed" commit -q -m feat
git -C "$T/seed" branch loki/e10-r1
git clone -q --bare "$T/seed" "$T/origin.git"
git clone -q "$T/origin.git" "$T/repo"
FX_SHA="$(git -C "$T/origin.git" rev-parse feature-x)"
MAIN_SHA="$(git -C "$T/origin.git" rev-parse main)"
cat > "$T/bin/loki" <<'EOF'
#!/usr/bin/env bash
printf '%s|%s|%s\n' "$PWD" "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" "$*" >> "$STUB_DIR/calls.log"
if [ "${1:-}" = "address" ] && [ -f "$STUB_DIR/address_write" ]; then
    # keep-record cells: what a real address run leaves in its clone (a run dir, the replies, a run branch with a commit)
    id="$(cat "$STUB_DIR/address_write")" b="$(git rev-parse --abbrev-ref HEAD)"
    mkdir -p ".loki/runs/$id" ".loki/address/acme-calc-5"
    printf '{"run_id":"%s"}\n' "$id" > ".loki/runs/$id/receipt.json"
    printf '{"entries":[]}\n' > ".loki/address/acme-calc-5/replies.json"
    git checkout -q -b "loki/$id" && printf 'fix\n' > fix.txt && git add fix.txt && git -c user.name=t -c user.email=t@example.com commit -q -m fix && git checkout -q "$b"
fi
echo "$$" >> "$STUB_DIR/stub-pids"
sleep "${STUB_SLEEP:-0}"
exit "$(cat "$STUB_DIR/rc" 2>/dev/null || echo 0)"
EOF
chmod +x "$T/bin/loki"
export STUB_DIR="$T" PATH="$T/bin:$PATH"
echo 0 > "$T/rc"

# --- Python driver: in-process dispatch_event scenarios ---
cat > "$T/driver.py" <<'PYEOF'
import importlib.util, json, os, pathlib, sys, time
spec = importlib.util.spec_from_file_location("trigger_server", os.environ["SRV"])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
T = pathlib.Path(os.environ["STUB_DIR"])
calls = T / "calls.log"
health = pathlib.Path(".loki/triggers/health.json")

def reset(rc=0, pause_after=None):
    calls.write_text("")
    (T / "rc").write_text("%d\n" % rc)
    health.unlink() if health.exists() else None
    os.environ.pop("LOKI_TRIGGER_PAUSE_AFTER", None)
    if pause_after is not None:
        os.environ["LOKI_TRIGGER_PAUSE_AFTER"] = str(pause_after)

def run_calls():
    out = []
    for l in calls.read_text().splitlines():
        parts = l.split("|", 2)
        if len(parts) == 3 and parts[2].startswith(("start ", "verify-pr ", "address ")):
            out.append(l)
    return out

def hj():
    return json.loads(health.read_text()) if health.exists() else {}

def check(desc, cond):
    print(("ok " if cond else "bad ") + desc)

def ci(sha, branch="main", name="CI", default="main", run_id=123):
    repo = {"full_name": "acme/calc"}
    if default:
        repo["default_branch"] = default
    return {"action": "completed", "repository": repo,
            "workflow_run": {"id": run_id, "name": name, "conclusion": "failure", "head_branch": branch,
                             "head_sha": sha, "html_url": "https://github.com/acme/calc/actions/runs/%d" % run_id}}

S1, S2, S3 = "a" * 40, "b" * 40, "c" * 40

# ci-brief
reset()
summary, status = mod.dispatch_event("workflow_run", ci(S1))
rc = run_calls()
check("ci-brief: one start call", len(rc) == 1)
line = rc[0] if rc else ""
check("ci-brief: start --brief ... --pr shape", "|start --brief CI is red" in line and line.endswith(" --pr"))
check("ci-brief: names workflow, run id, log command and sha7",
      "workflow 'CI'" in line and "gh run view 123 --repo acme/calc --log-failed" in line and "aaaaaaa" in line)

# ci-branch-gate
reset()
for br, df in (("feature-x", "main"), ("loki/fix-1", "loki/fix-1"), ("main", "")):
    s, st = mod.dispatch_event("workflow_run", ci(S1, branch=br, default=df))
    check("ci-branch-gate: %s/%s skipped" % (br, df or "none"), st.startswith("skipped (") and (
        "failure on branch" in st if df else "no default_branch" in st))
check("ci-branch-gate: no loki call", len(run_calls()) == 0)

# ci-dedup
d = mod.Dispatcher(workers=1, dry_run=True)
check("ci-dedup: first sighting is new", d.seen_intake("workflow_run", ci(S1)) is False)
check("ci-dedup: same sha, other workflow is a duplicate", d.seen_intake("workflow_run", ci(S1, name="Lint")) is True)
check("ci-dedup: other sha is new", d.seen_intake("workflow_run", ci(S2)) is False)
green = ci(S3); green["workflow_run"]["conclusion"] = "success"
d.seen_intake("workflow_run", green)
check("ci-dedup: a green run does not mask a later red one", d.seen_intake("workflow_run", ci(S3)) is False)

# autopause
reset(rc=1, pause_after=2)
mod.dispatch_event("workflow_run", ci(S1))
mod.dispatch_event("workflow_run", ci(S2))
check("autopause: two start calls", len(run_calls()) == 2)
check("autopause: ci paused with 2 consecutive failures",
      hj().get("ci", {}).get("paused") is True and hj()["ci"]["consecutive_failures"] == 2)
s, st = mod.dispatch_event("workflow_run", ci(S3))
check("autopause: third event reports paused", st == "paused")
check("autopause: no third start call", len(run_calls()) == 2)
ev = pathlib.Path(".loki/triggers/events.log")
check("autopause: events.log has an auto-paused line", ev.exists() and "auto-paused" in ev.read_text())

# reset on success
reset(rc=1, pause_after=5)
mod.dispatch_event("workflow_run", ci(S1))
(T / "rc").write_text("0\n")
mod.dispatch_event("workflow_run", ci(S2))
e = hj().get("ci", {})
check("reset: exit 0 clears consecutive failures", e.get("consecutive_failures") == 0)
check("reset: passed 1 of 2 runs, one duration kept", e.get("passed") == 1 and e.get("runs") == 2 and len(e.get("durations_s", [])) == 1)

# cancelled runs are ignored, 0 disables pausing
reset(rc=143, pause_after=1)
mod.dispatch_event("workflow_run", ci(S1))
check("cancel: exit 143 is not counted", hj().get("ci", {}).get("runs", 0) == 0)
reset(rc=1, pause_after=0)
for i in range(4):
    mod.dispatch_event("workflow_run", ci(chr(97 + i) * 40))
check("pause-after 0: counts but never pauses", hj()["ci"]["runs"] == 4 and hj()["ci"]["paused"] is False)

# detached outcome: past the wait window the reaper records the real exit code
reset(rc=1, pause_after=5)
os.environ["STUB_SLEEP"] = "1"
old_wait = mod.DISPATCH_WAIT_SECONDS
mod.DISPATCH_WAIT_SECONDS = 0.3
s, st = mod.dispatch_event("workflow_run", ci(S1))
mod.DISPATCH_WAIT_SECONDS = old_wait
os.environ.pop("STUB_SLEEP")
check("detached-outcome: dispatch reports fired", st == "fired")
for _ in range(50):
    if hj().get("ci", {}).get("runs") == 1:
        break
    time.sleep(0.1)
check("detached-outcome: reaper recorded 1 run, 1 failure",
      hj().get("ci", {}).get("runs") == 1 and hj()["ci"]["consecutive_failures"] == 1)

# jobs-source
reset(rc=1, pause_after=2)
job = {"spec": "fix the login redirect bug", "job_id": "j1", "source": "slack"}
mod.dispatch_event(mod.JOB_EVENT, dict(job))
check("jobs-source: slack job recorded under slack", hj().get("slack", {}).get("runs") == 1)
reset(rc=1, pause_after=2)
for i in range(4):
    mod.dispatch_event(mod.JOB_EVENT, dict(job, source="jobs", job_id="j%d" % i))
check("jobs-source: direct jobs never auto-pause",
      hj()["jobs"]["runs"] == 4 and hj()["jobs"]["paused"] is False)
reset(rc=1, pause_after=2)
mod.dispatch_event(mod.JOB_EVENT, dict(job, source="evil"))
check("jobs-source: unknown source falls back to jobs", "evil" not in hj() and hj().get("jobs", {}).get("runs") == 1)
mod.HEALTH.set_paused("slack", True)
s, st = mod.dispatch_event(mod.JOB_EVENT, dict(job))
check("jobs-source: a paused source fails the job with a terminal status", st == mod.JOB_STATUS_FAILED)

# review (R1 review loop): a trusted review or new inline comment on a Loki PR runs `loki address o/r#N --post` on a fresh clone,
# only with LOKI_TRIGGER_ADDRESS_POST=1 in the server environment
def pr_payload(p, kw):
    p.update({"repository": {"full_name": "acme/calc"},
              "pull_request": {"number": 5, "state": "open",
                               "head": {"ref": "loki/e10-r1", "sha": os.environ["FX_SHA"],
                                        "repo": {"full_name": "acme/calc"}}}})
    for k, v in kw.items():
        cur = p
        parts = k.split("__")
        for part in parts[:-1]:
            cur = cur[part]
        cur[parts[-1]] = v
    return p

def review(**kw):
    return pr_payload({"action": "submitted",
                       "review": {"state": "changes_requested", "author_association": "MEMBER", "body": "please fix",
                                  "user": {"login": "rev", "type": "User"}}}, kw)

def review_comment(**kw):
    return pr_payload({"action": "created",
                       "comment": {"id": 9, "author_association": "MEMBER", "body": "rename x", "path": "b.txt",
                                   "user": {"login": "rev", "type": "User"}}}, kw)

os.environ["LOKI_TRIGGER_ADDRESS_POST"] = "1"
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review", review())
rc = run_calls()
check("review: fired", st == "fired")
check("review: one address call with --post", len(rc) == 1 and rc[0].endswith("|address acme/calc#5 --post"))
cwd_part, branch_part = (rc[0].split("|")[0], rc[0].split("|")[1]) if rc else ("", "")
check("review: ran in a clone under .loki/triggers/review on loki/e10-r1",
      "/.loki/triggers/review/pr-5-" in cwd_part and branch_part == "loki/e10-r1")
check("review: clone removed afterwards", not os.path.exists(cwd_part))
check("review: the per-PR live mark is released when the run ends", "acme/calc#5" not in mod._ADDRESS_LIVE)
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review", review(review__state="commented"))
check("review: a commented review fires too", st == "fired" and len(run_calls()) == 1)
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review", review(review__state="commented", review__body=""))
check("review: an empty commented review (how a lone inline comment or a Loki reply can arrive) is not run",
      st.startswith("skipped") and len(run_calls()) == 0)
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review_comment", review_comment())
rc = run_calls()
check("review comment: a new trusted inline comment fires the same address call",
      st == "fired" and len(rc) == 1 and rc[0].endswith("|address acme/calc#5 --post"))
for desc, kw in (("author NONE", {"review__author_association": "NONE"}),
                 ("state approved", {"review__state": "approved"}),
                 ("fork head", {"pull_request__head__repo": {"full_name": "evil/calc"}}),
                 ("moved head sha", {"pull_request__head__sha": "d" * 40}),
                 ("bot reviewer", {"review__user": {"login": "x[bot]", "type": "Bot"}}),
                 ("closed PR", {"pull_request__state": "closed"}),
                 ("bad ref", {"pull_request__head__ref": "../x"}),
                 ("not a Loki branch", {"pull_request__head__ref": "feature-x"})):
    reset(rc=0)
    s, st = mod.dispatch_event("pull_request_review", review(**kw))
    check("review: %s is not run" % desc, st.startswith(("skipped", "rejected")) and len(run_calls()) == 0)
for desc, kw in (("a reply in a thread", {"comment__in_reply_to_id": 3}),
                 ("a Loki reply", {"comment__body": "Addressed in abc.\n<!-- loki-respond -->"}),
                 ("a bot comment", {"comment__user": {"login": "x[bot]", "type": "Bot"}}),
                 ("an edited comment", {"action": "edited"})):
    reset(rc=0)
    s, st = mod.dispatch_event("pull_request_review_comment", review_comment(**kw))
    check("review comment: %s is not run" % desc, st.startswith("skipped") and len(run_calls()) == 0)
reset(rc=0)
mod._ADDRESS_LIVE.add("acme/calc#5")
s, st = mod.dispatch_event("pull_request_review", review())
check("review: a second event while an address runs for the PR is skipped",
      "already running" in str(st) and len(run_calls()) == 0)
mod._ADDRESS_LIVE.discard("acme/calc#5")
os.environ.pop("LOKI_TRIGGER_ADDRESS_POST", None)
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review", review())
check("review: without LOKI_TRIGGER_ADDRESS_POST=1 nothing runs (the loop pushes and replies only on the server's opt-in)",
      "LOKI_TRIGGER_ADDRESS_POST" in str(st) and len(run_calls()) == 0)
os.environ["LOKI_TRIGGER_ADDRESS_POST"] = "1"
reset(rc=0)
sync = {"action": "synchronize", "repository": {"full_name": "acme/calc"},
        "pull_request": {"number": 5, "head": {"ref": "loki/e10-r1", "sha": os.environ["FX_SHA"]}}}
s, st = mod.dispatch_event("pull_request", sync)
check("synchronize: a push to a Loki branch (the review loop's own push) starts no run", st.startswith("skipped") and len(run_calls()) == 0)
reset(rc=0)
sync["pull_request"]["head"]["ref"] = "feature-x"
s, st = mod.dispatch_event("pull_request", sync)
check("synchronize: a push to any other PR branch still runs start", st == "fired" and len(run_calls()) == 1)
# keep-record (B2): what only the clone holds (receipts the replies name, the replies, unpushed commits) outlives the clone
(T / "address_write").write_text("e10-k1\n")
reset(rc=0)
s, st = mod.dispatch_event("pull_request_review", review())
rc = run_calls()
cwd_part = rc[0].split("|")[0] if rc else ""
kept = pathlib.Path(".loki/triggers/address") / os.path.basename(cwd_part) if cwd_part else T / "none"
check("keep-record: the run's receipt is kept under .loki/triggers/address/<clone>/runs/<run> and then the clone is removed",
      st == "fired" and (kept / "runs/e10-k1/receipt.json").is_file() and not os.path.exists(cwd_part))
check("keep-record: the run branch's commits are bundled in its kept run dir", (kept / "runs/e10-k1/branch.bundle").is_file())
check("keep-record: the address replies are kept beside them", (kept / "address/acme-calc-5/replies.json").is_file())
check("keep-record: nothing is copied into the server checkout's own .loki/runs", not pathlib.Path(".loki/runs/e10-k1").exists())
(T / "address_write").write_text("e10-k2\n")
reset(rc=1)
s, st = mod.dispatch_event("pull_request_review", review())
rc = run_calls()
cwd_part = rc[0].split("|")[0] if rc else ""
check("keep-record: a failed address run keeps its whole clone (and its record)",
      cwd_part != "" and os.path.isdir(cwd_part) and "acme/calc#5" not in mod._ADDRESS_LIVE
      and (pathlib.Path(".loki/triggers/address") / os.path.basename(cwd_part) / "runs/e10-k2/receipt.json").is_file())
(T / "address_write").unlink()
# review root (N5): a review root that cannot be made is an error that still releases the per-PR live mark
blocker = T / "not-a-dir"
blocker.write_text("x\n")
orig_root = mod._review_root
mod._review_root = lambda: blocker / "review"
reset(rc=0)
try:
    s, st = mod.dispatch_event("pull_request_review", review())
except Exception as e:  # the plant raises here
    st = "raised %s" % e
mod._review_root = orig_root
check("review root: an unusable review root is an error and releases the per-PR live mark",
      st == "error" and "acme/calc#5" not in mod._ADDRESS_LIVE and len(run_calls()) == 0)
reset(rc=1, pause_after=1)
mod.dispatch_event("pull_request_review", review())
check("review: a failed address run pauses the review source", hj().get("review", {}).get("paused") is True)
PYEOF

out="$(cd "$T/repo" && SRV="$SRV" FX_SHA="$FX_SHA" python3 -I "$T/driver.py" 2>&1)"
rcode=$?
printf '%s\n' "$out" | while IFS= read -r l; do
    case "$l" in
        "ok "*) printf '  PASS: %s\n' "${l#ok }" ;;
        "bad "*) printf '  FAIL: %s\n' "${l#bad }" ;;
        ERROR:root:*|INFO:root:*|WARNING:root:*) ;;
        *) printf '  note: %s\n' "$l" ;;
    esac
done
# the loop above ran in a subshell, so count from the captured text
_min_pass=$((_min_pass + $(printf '%s\n' "$out" | grep -c '^ok ')))
_min_fail=$((_min_fail + $(printf '%s\n' "$out" | grep -c '^bad ')))
[ "$rcode" -eq 0 ] && ok "driver exited 0" || bad "driver exited $rcode"

# --- CLI: loki trigger status / resume ---
cd "$T/repo" || exit 2
# state from the last driver scenario leaves review paused; make ci paused explicitly
python3 -I - <<'EOF'
import json, pathlib
p = pathlib.Path(".loki/triggers/health.json")
d = json.loads(p.read_text())
d["ci"] = {"runs": 3, "passed": 0, "consecutive_failures": 3, "paused": True, "paused_at": "2026-11-04T00:00:00Z", "durations_s": []}
p.write_text(json.dumps(d))
EOF
st_out="$(bash "$ROOT/autonomy/loki" trigger status 2>&1)"
has "cli: status prints the ci line" "$st_out" "ci: runs 3"
has "cli: status shows PAUSED" "$st_out" "PAUSED"
bash "$ROOT/autonomy/loki" trigger resume ci >/dev/null 2>&1
rc_resume=$?
[ "$rc_resume" -eq 0 ] && ok "cli: resume ci exits 0" || bad "cli: resume ci exits $rc_resume"
state="$(python3 -I -c 'import json;e=json.load(open(".loki/triggers/health.json"))["ci"];print(e["paused"],e["consecutive_failures"])')"
[ "$state" = "False 0" ] && ok "cli: resume clears paused and the failure count" || bad "cli: resume left '$state'"
nosuch="$(bash "$ROOT/autonomy/loki" trigger resume nosuch 2>&1)"; rc_no=$?
[ "$rc_no" -ne 0 ] && ok "cli: unknown source exits non-zero" || bad "cli: unknown source exited 0"
has "cli: unknown source names the known ones" "$nosuch" "known: "
bash "$ROOT/autonomy/loki" trigger resume >/dev/null 2>&1 && bad "cli: resume without a source must fail" || ok "cli: resume without a source fails"
bash "$ROOT/autonomy/loki" trigger pause ci >/dev/null 2>&1 && bad "cli: no manual pause subcommand (auto-pause only)" || ok "cli: no manual pause subcommand (auto-pause only)"

# --- HTTP end to end: signed workflow_run reaches the stub loki; /status has triggers ---
rm -rf "$T/repo/.loki"; : > "$T/calls.log"; echo 0 > "$T/rc"
PORT="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
SECRET="test-secret-$$"; export SECRET
python3 "$SRV" --port "$PORT" --secret "$SECRET" > "$T/server.log" 2>&1 &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null; _min_cleanup' EXIT
up=0
for _ in $(seq 1 50); do
    curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && { up=1; break; }
    curl -s -o /dev/null "http://127.0.0.1:$PORT/status" 2>/dev/null && { up=1; break; }
    sleep 0.1
done
[ "$up" -eq 1 ] && ok "http: server is up" || bad "http: server did not start"
body="$(python3 -I -c '
import json
print(json.dumps({"action":"completed","repository":{"full_name":"acme/calc","default_branch":"main"},
 "workflow_run":{"id":777,"name":"CI","conclusion":"failure","head_branch":"main","head_sha":"e"*40,
 "html_url":"https://github.com/acme/calc/actions/runs/777"}}))')"
sig="sha256=$(printf '%s' "$body" | python3 -I -c 'import hmac,hashlib,sys,os;print(hmac.new(os.environ["SECRET"].encode(),sys.stdin.buffer.read(),hashlib.sha256).hexdigest())')"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/webhook" \
    -H "X-GitHub-Event: workflow_run" -H "X-GitHub-Delivery: d-$$-1" -H "X-Hub-Signature-256: $sig" \
    -H 'Content-Type: application/json' --data-binary "$body")"
[ "$code" = "202" ] && ok "http: signed workflow_run accepted (202)" || bad "http: workflow_run returned $code"
seen=0
for _ in $(seq 1 50); do
    grep -q '|start --brief CI is red .* --pr$' "$T/calls.log" && { seen=1; break; }
    sleep 0.1
done
[ "$seen" -eq 1 ] && ok "http: stub loki got start --brief ... --pr" || bad "http: no start call reached the stub"
status_json="$(curl -s "http://127.0.0.1:$PORT/status")"
has "http: /status has triggers" "$status_json" '"triggers"'
case "$status_json" in *enabled_events*) bad "http: /status still has enabled_events" ;; *) ok "http: /status has no enabled_events" ;; esac
kill "$SRV_PID" 2>/dev/null
trap _min_cleanup EXIT

# --- B1 work queue (LOKI_QUEUE=control): a job accepted before a restart runs after it. A Control Plane with the queue on; trigger server 1 with
# one worker busy on job A (the stub sleeps), job B waits in the store; server 1 is killed (SIGKILL); server 2 leases B, and A once its lease expires.
CPD="$T/tq"; mkdir -p "$CPD"; : > "$T/calls.log"; : > "$T/stub-pids"
(cd "$CPD" && exec env LOKI_QUEUE=control LOKI_CONTROL_DB="$CPD/control.db" PORT=0 bun "$ROOT/packages/control-plane/src/server/serve.ts" >"$CPD/cp.log" 2>&1) &
CP_PID=$!
for _ in $(seq 1 100); do grep -q 'listening on' "$CPD/cp.log" 2>/dev/null && break; sleep 0.1; done
CPU="$(sed -n 's/^loki-control listening on \(http:[^ ]*\)/\1/p' "$CPD/cp.log" | head -1 | sed 's:/*$::')"
tsrv() { env LOKI_QUEUE=control LOKI_CONTROL_URL="$CPU" LOKI_API_TOKEN=tq-token LOKI_QUEUE_POLL_SEC=0.1 LOKI_QUEUE_LEASE_SEC=10 STUB_SLEEP="$2" \
    python3 "$SRV" --port "$1" --workers 1 >>"$CPD/trigger.log" 2>&1 & TQ_PID=$!
    for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$1/status" 2>/dev/null && break; sleep 0.1; done; }
job() { curl -s -X POST -H 'Authorization: Bearer tq-token' -H 'Content-Type: application/json' --data "{\"spec\":\"$2\"}" "http://127.0.0.1:$1/jobs" | python3 -I -c 'import json,sys;print(json.load(sys.stdin).get("id",""))'; }
cpstate() { curl -s "$CPU/v1/queue/items?limit=10" | python3 -I -c 'import json,sys;print(" ".join("%s=%s/%d" % (i["ref"], i["state"], i["attempts"]) for i in sorted(json.load(sys.stdin)["items"], key=lambda i: i["ref"])))'; }
TQ_PID=""
trap 'kill "$CP_PID" ${TQ_PID:+"$TQ_PID"} 2>/dev/null; _min_cleanup' EXIT
if [ -z "$CPU" ]; then bad "B1 restart: the Control Plane did not start: $(head -c 300 "$CPD/cp.log")"; else
    P1="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
    tsrv "$P1" 60; T1="$TQ_PID"
    JA="$(job "$P1" acme/calc#1)"
    for _ in $(seq 1 50); do grep -q 'start acme/calc#1' "$T/calls.log" && break; sleep 0.1; done
    JB="$(job "$P1" acme/calc#2)"
    sleep 0.5
    before="$(cpstate)"
    kill -9 "$T1" 2>/dev/null; wait "$T1" 2>/dev/null
    [ "$before" = "acme/calc#1=leased/0 acme/calc#2=queued/0" ] && [ -n "$JA" ] && [ -n "$JB" ] \
        && ok "B1 restart: with LOKI_QUEUE=control job A is leased and job B waits in the store, not in memory" || bad "B1 restart: before the kill: '$before' (ids '$JA' '$JB')"
    P2="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
    tsrv "$P2" 0; T2="$TQ_PID"
    after=""; for _ in $(seq 1 250); do after="$(cpstate)"; [ "$after" = "acme/calc#1=done/1 acme/calc#2=done/0" ] && break; sleep 0.1; done
    nb="$(grep -c 'start acme/calc#2$' "$T/calls.log")"
    [ "$after" = "acme/calc#1=done/1 acme/calc#2=done/0" ] && [ "$nb" = 1 ] \
        && ok "B1 restart: the restarted server ran job B once, and job A again after its lease expired (attempts 1)" || bad "B1 restart: after: '$after', job B started $nb time(s)"
    kill "$T2" 2>/dev/null; wait "$T2" 2>/dev/null
    # a third server never saw job B in memory: its /jobs/<id> answer can only come from the store
    P3="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
    tsrv "$P3" 0; T3="$TQ_PID"
    st="$(curl -s -H 'Authorization: Bearer tq-token' "http://127.0.0.1:$P3/jobs/$JB")"
    case "$st" in *'"status": "passed"'*|*'"status":"passed"'*) ok "B1 restart: GET /jobs/<id> on a server that never ran the job answers from the store" ;; *) bad "B1 restart: /jobs/$JB on a fresh server: $st" ;; esac
    kill "$T3" 2>/dev/null; wait "$T3" 2>/dev/null
fi
kill "$CP_PID" 2>/dev/null; wait "$CP_PID" 2>/dev/null
# job A's stub (orphaned by the SIGKILL) still sleeps: stop it by its recorded PID, only while that PID is still the stub
while read -r sp; do [ -n "$sp" ] && ps -p "$sp" -o command= 2>/dev/null | grep -qF "$T/bin/loki" && kill "$sp" 2>/dev/null; done < "$T/stub-pids"

# B1 fail open: with the switch on and nothing answering at LOKI_CONTROL_URL, a job is kept in memory and runs as before.
: > "$T/calls.log"
DEADP="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
P4="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
CPU="http://127.0.0.1:$DEADP" tsrv "$P4" 0; T4="$TQ_PID"
JC="$(job "$P4" acme/calc#9)"; ran=0
for _ in $(seq 1 50); do grep -q 'start acme/calc#9$' "$T/calls.log" && { ran=1; break; }; sleep 0.1; done
kill "$T4" 2>/dev/null; wait "$T4" 2>/dev/null; TQ_PID=""
[ -n "$JC" ] && [ "$ran" = 1 ] && grep -q 'keeping it in memory' "$CPD/trigger.log" \
    && ok "B1 fail open: the store does not answer, the job is kept in memory and runs, and the log says so" || bad "B1 fail open: id '$JC', ran $ran, log: $(tail -c 300 "$CPD/trigger.log")"
trap _min_cleanup EXIT

# B1 review M3c: a store that committed the job but answered after the timeout (no answer) is asked by the job's key before the job is kept in
# memory, so it never runs from both; when the store does not have it, the job stays in memory as before.
m3c="$(python3 -I - "$SRV" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ts", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def mk(has):
    q = m.ControlQueue("http://127.0.0.1:9")
    q._call = lambda method, path, body=None: (0, {}) if method == "POST" else (200, {"items": [{"id": "q-1"}] if has else []})
    return q
print(mk(True).enqueue({"spec": "acme/calc#1", "job_id": "j1"}), mk(False).enqueue({"spec": "acme/calc#1", "job_id": "j2"}))
PY
)"
[ "$m3c" = "ok error" ] && ok "B1 review M3c: a lost answer is checked by key: stored means not kept in memory; not stored means kept in memory" || bad "B1 review M3c: $m3c"

# B1 review S3: the trigger server sends the repository normalized, and a job naming none under its own checkout key (capped per checkout).
s3="$(python3 -I - "$SRV" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ts", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
sent = []
q = m.ControlQueue("http://127.0.0.1:9"); q._call = lambda method, path, body=None: (sent.append(body), (201, {}))[1]
q.enqueue({"spec": "ACME/Calc.git#4", "job_id": "a"}); q.enqueue({"spec": "fix the login page", "job_id": "b"})
print(sent[0]["repo"], sent[1]["repo"].startswith("checkout.local/") and len(sent[1]["repo"]) == 39)
PY
)"
[ "$s3" = "acme/calc True" ] && ok "B1 review S3: the trigger server normalizes the repository and keys a job naming none by its checkout" || bad "B1 review S3: $s3"

# B1 review N4: a store that did not answer a job lookup is not asked again for 30 s.
n4="$(python3 -I - "$SRV" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ts", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls = []
q = m.ControlQueue("http://127.0.0.1:9"); q._call = lambda method, path, body=None: (calls.append(path), (0, {}))[1]
print(q.job_status("a"), q.job_status("b"), q.job_status("c"), len(calls))
PY
)"
[ "$n4" = "None None None 1" ] && ok "B1 review N4: after one unanswered job lookup the store is not asked again for 30 s" || bad "B1 review N4: $n4"

# B1 queue consumer: LOKI_QUEUE_BACKEND=control hands over to `loki queue work` only with LOKI_QUEUE=control; without it, the old error.
: > "$T/calls.log"
co="$(env -u LOKI_QUEUE LOKI_QUEUE_BACKEND=control LOKI_QUEUE_ONESHOT=1 LOKI_BIN="$T/bin/loki" bash "$ROOT/autonomy/queue-consumer.sh" 2>&1)"; co_rc=$?
[ "$co_rc" = 2 ] && [ "$co" = "[queue-consumer] ERROR: unknown LOKI_QUEUE_BACKEND='control' (supported: redis, file)" ] && [ ! -s "$T/calls.log" ] \
    && ok "B1 consumer: switch off, the control backend is unknown exactly as before (exit 2, same line, nothing run)" || bad "B1 consumer off: rc $co_rc: $co"
env LOKI_QUEUE=control LOKI_QUEUE_BACKEND=control LOKI_QUEUE_ONESHOT=1 LOKI_BIN="$T/bin/loki" bash "$ROOT/autonomy/queue-consumer.sh" >/dev/null 2>&1; c1=$?
env LOKI_QUEUE=control LOKI_QUEUE_BACKEND=control LOKI_BIN="$T/bin/loki" bash "$ROOT/autonomy/queue-consumer.sh" >/dev/null 2>&1; c2=$?
calls="$(cut -d'|' -f3 "$T/calls.log" | tr '\n' ';')"
[ "$c1" = 0 ] && [ "$c2" = 0 ] && [ "$calls" = "queue work --once;queue work;" ] \
    && ok "B1 consumer: switch on, one-shot runs loki queue work --once and loop mode loki queue work" || bad "B1 consumer on: rc $c1/$c2, calls '$calls'"

# R1 D1: every git call in a review clone goes through _clone_git (fsmonitor, hooks and ssh command off), because a fix run had exec in that
# clone and the trigger server holds the credentials. Plant: write one clone call as plain ["git", "-C", str(clone), ...] and this cell reads 1.
raw="$(grep -c '"git", "-C", str(clone)' "$ROOT/autonomy/trigger-server.py")"
hard="$(grep -c 'core.fsmonitor=' "$ROOT/autonomy/trigger-server.py")"
[ "$raw" = 0 ] && [ "$hard" -ge 1 ] && ok "review clone: every git call is hardened (fsmonitor, hooks, ssh command off)" || bad "review clone: $raw unhardened git call(s), hardening lines $hard"

# --- CODEQL: the two classes with a generic fix shape stay fixed -------------------------------------------------------------------------------
TS="$ROOT/autonomy/trigger-server.py"
grep -q 'str(activity.get("text") or "")\[:20000\]' "$TS" && ! grep -q 'loki merge watch' "$TS" \
    && ok "trigger server: chat text is cut before the tag substitutions run on it, and a red pull request branch is pointed at loki address" \
    || bad "trigger server: the text cut or the loki address pointer is missing"
PARTIAL_ESC="$(grep -rn 'new RegExp(' "$ROOT/loki-ts/src" | grep -F '.replace(/[$]/g, "\\$")' | head -5)"
[ -z "$PARTIAL_ESC" ] && ok "no string reaches new RegExp after escaping the dollar sign only" || bad "a partial regex escape is back: $PARTIAL_ESC"

finish
