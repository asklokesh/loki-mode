#!/usr/bin/env bash
# The repository record (loki-ts/src/util/repo_record.ts, plan 2026-12-09 section 5): ~/.loki/repos/<host>/<owner>/<name>/ keyed by the remote's
# identity. Driver tests/min/fixtures/repo-record.ts runs every leg against throwaway git repositories under this suite's throwaway HOME (lib.sh);
# gh is a stub on PATH and the only remotes are fake hosts, so nothing reaches the network. Then the CLI: `loki status` names a live run of this
# repository in another folder, and `loki doctor` prints the record section without creating a record.
#   identity  A1-A3 one key from ssh/https/git:///scp, case, .git, userinfo, port; bad segments, 1 or 5 segments, path remotes, host "local" refused
#   local     B1-B2 clones with no remote unify by root commit; no-commit local/path-* links to local/<root> after the first commit
#   record    C1-C6 fields, no token in record.json, upstream remote, checkout registered, modes 0700/0600, corrupt record rebuilt, gh node_id alias
#   import    D1 legacy card and improve copied once (binary safe), legacy left in place, import.done makes a second call a no-op
#   stores    J1-J3 repomemory cardDir and improve improveDir: legacy-only machine still reads; two clones share one card and improve dir
#             through the record; after the import the record copy is read first
#   runs      E1-E2 start/end pairing, corrupt line skipped, two processes appending 300 lines each keep all 600 intact
#   findRun   F1-F3 checkout, managed worktree and no-remote (local/<root>) runs found; unregistered folder and forged source refused
#   issues    G1; leases H1-H7 (exclusive, live holder refused, dead or reused pid taken, other host by expiry, holder-only release and beat,
#             corrupt lease, two racing takers: exactly one wins, three rounds); I1-I6 limits, mirror lock, batch, no directory deletion,
#             read-only doctorLines, otherLiveRuns
#   claims    K1-K15 (ADR-0007 items 1 and 2, issues_run.ts THE CLAIM, engine10-push.sh against a local bare origin): K1 two processes race to
#             claim one issue, exactly one wins (three rounds), and the claim is in no branch; K2 the pull request holds no commit of Loki's; K4 going
#             on with a pull request is leased on its head and never written over; K5 any pull request names its run; K6 a claim that cannot be
#             taken stops the start, a user with no write access goes on towards a fork; K7 a claim lives by its heartbeat; K8 it goes away with
#             its run; K11 loki claim list and --takeover: the run opens no pull request, and the issue is free only once it is gone; K13 a fresh start closes the pull
#             request it replaces; K14 the heartbeat runs beside the run; K15 a run handed to a runner keeps its claim and carries its proof encrypted; K9 merges pass the head sha
#   outcomes  O1-O11 (#772, util/receipt_record.ts and repo_record.ts outcomes.jsonl; gh is a fixture function, every call checked to be a GET to the
#             record's host): O1 merged as delivered with check counts; O2 edited after delivery (files and line counts, base merges apart); O3 revert
#             found by the merge sha or "Reverts owner/repo#N", an unrelated one not; O4 gh cannot answer: the reading names the pull request it stopped at, nothing stored; O5 delivered
#             commit from the record's run copy, one row per pull request, another repository or host never read, outcomes.jsonl 0600; O6 final
#             outcomes not re-read; O7 loki runs --outcomes table, --json, --no-refresh makes no call; O8 the implement brief block from the stored outcomes and the judge,
#             none when not relevant, failed or LOKI_OUTCOMES=off; O9 a rewritten branch reads unknown, a full page of base commits with no
#             revert reads not read, hidden Unicode stripped from file names; O10 an unreadable pull request stops the reading there, the ones before it
#             kept and the ones after it not tried; O11 per label, pull requests counted not runs (merged, closed, open, reverted, unread apart)
#   grades    G10 (receipt_record.ts landedOf): a repair of a line that an earlier commit of a rebase merge added is seen, and commits that were not read are never a no
#   compare   CM1-CM4 (#773/#772, metrics/compare_arms.ts over run copies written through EventLog): CM1 too few runs said plainly with the minimum
#             and why (an older run's knowledge.pack with kept facts counts as with); CM2 finish rate, median cost with unpriced apart, median time,
#             mean fix rounds, without = off + nothing to read, unknown and no-copy counted apart; CM3 LOKI_COMPARE_ID pairs; CM4 the outcomes arm
#             from outcomes-brief.json with merged as delivered from outcomes.jsonl, loki runs --compare table, a bad name exits 1
#   contracts W1-W12 (util/work_record.ts): one key per change, a stopped, crashed, older or behind-a-refusal run continued, an open pull request continued
#             ready or draft, merged with items, closed, --fresh, a person's items, a live and a dead claim, stored 0600 and rebuilt; W9 W10 a crash
#             after it was stored is seen, the same request reads as the same text; TR1 (safe_git.ts
#             resultTree) one tree id before and after the commit; TR3 (safe_git.ts sameLook) a ref, file or HEAD moved in the middle of a look makes it say no; CK1 (check_result.ts findCheck) a result by tree and command, no value stored; RR1
#             (hold_labels.ts runResultOf) how a run ended and the cause of each item; RP1 loki-ts/scripts/replay.ts (no network, key or write)
#
# Planted defects used to prove this suite can fail (2026-12-09, each planted alone in repo_record.ts, run, restored, rerun green):
#   P1 parseRemote: host not lower-cased                         -> A1 red
#   P2 leaseLive: a same-host holder always reads as dead          -> H1, H2, H7 red (lease taken while its holder pid is alive)
#   P3 writeAtomic: mode 0644 instead of 0600                      -> C3, D1, I3 red
#   P4 copyTree: the legacy file is moved (renameSync) not copied  -> D1 red
#   P5 repoRecord: remote stored with its userinfo                 -> C1 red
#   P6 findRun: the registered-or-worktree folder check dropped    -> F2 red
#   P7 listRecords: a record needs 3 path parts (skips local/<root>) -> F3 red
#   P8 storeDir: always the legacy dir                             -> J2, J3 red
#   P9 storeDir: the record dir even when no record exists        -> J1, J2 red
# Claims (2026-12-10, each planted alone, run, restored with git checkout from the commit, rerun green):
#   P10 takeClaim: a lost create read as taken                     -> K1, K7 red
#   P11 engine10-push.sh _e10_local_push: no fast-forward check    -> K4 red
#   P12 takeClaim: the heartbeat's age not read (never expires)    -> K7 red
#   P13 takeClaim: an error goes on as if there were no claim      -> K6 red
#   P14 continueClaim: a moved branch not checked                  -> K4 red
#   P15 bodyRunId: the AI marker line not read                     -> K5 red
#   P16 claimKeeper held: always true                              -> K11 red
#   P17 dropClaim: the claim that a late heartbeat wrote is left   -> K8 red
#   P18 engine10-push.sh pr-close --ready: drafts only             -> K13 red
#   P20 loadWorkRecord: a stored record is never built again       -> W9 red
#   P21 nextStep: an edited issue still waits for the answer       -> W6 red
#   P22 workOf: the request compared by the issue file's bytes     -> W10 red
#   P35 readOpenPr: only the issue's number is looked for          -> CA8 red
#   P37 claimKeeper beat: a claim that is another run's is not said  -> K14 red
#   P38 otherLiveRuns: a run with an end line is never live        -> I6 red
#   P39 withOpenPr: what a reviewer asked is dropped               -> CA6 red
#   P36 listRuns: the first end line of a run is kept              -> E1 red
#   P19 autonomy/loki: the merge call without --match-head-commit  -> K9 red
# Contracts (2026-12-20, each planted alone in a copy of the tree; the copy with no plant is green):
#   P23 nextStep: an edited issue still goes on with its stopped run -> W2 red
#   P40 nextStep: movedOn always false                             -> W11 red
#   P41 nextStep: the question asked before the stopped run        -> W12 red
#   P42 loadWorkRecord: events.jsonl not among the files looked at -> W9, W12 red
#   P43 runClaim: free said without asking for the lease           -> K11 red
#   P44 readOpenPr: statedVerdict not read                         -> CA9 red
#   P45 draftHolds: every line under Not proven is a hold          -> CA4 red
#   P46 withOpenPr: no item for an unread result                   -> CA6 red
#   P24 unfinishedAttempt: only the newest attempt is read         -> W2 red
#   P25 nextStep: a claim never expires                            -> W7 red
#   P26 nextStep: a ready pull request is not continued            -> W4 red
#   P27 nextStep: a closed pull request is continued               -> W5 red
#   P28 nextStep: what a merged pull request left open is ignored  -> W5 red
#   P29 findCheck: the tree is not compared                        -> CK1 red
#   P30 findCheck: a pass hides a fail                             -> CK1 red
#   P31 resultTree: .loki dropped, as treeSnapshot does            -> TR1 red
#   P32 runEndedOf: a stop reads finished                          -> W2, RR1 red
#   P33 replay.ts: the function gets the real run folder           -> RP1 red
#   P34 replay.ts: the network is left open                        -> RP1 red
# Outcomes (2026-12-10, written, not yet run in this suite; each planted alone in receipt_record.ts against the O legs run directly, restored, cmp):
#   Q2 outcomeRows: no own-repository and own-host check           -> O5 red
#   Q3 refreshOutcomes: final outcomes read again                  -> O6 red
#   Q4 readPrOutcome: delivered == head not taken as as-delivered  -> O1, O5 red
#   Q5 outcomesBrief: the relevant flag ignored                    -> O8 red
#   Q6 readPrOutcome: "Reverts owner/repo#N" not matched           -> O3 red
#   Q7 readPrOutcome: a diverged or behind head measured as edits   -> O9 red
#   Q8 readPrOutcome: a full page with no revert read as "no"      -> O9 red
#   Q9 readPrOutcome: file names kept with hidden Unicode          -> O9 red
# After the pull request (2026-12-20, each planted alone and the legs run, restored):
#   Q10 refreshOutcomes: stops at the first unreadable pull request  -> O10 red
#   Q11 refreshPr: an unfinished look read as complete               -> O16 red
#   Q12 refreshPr: held and stopped items left out                   -> O17 red
#   Q13 followPr: the look applied over a newer pull request         -> O19 red
#   Q14 baseMoved: equal with fetching off read as false             -> O15 red
#   Q15 refreshPr: a reverted merge not an item                      -> O12 red
#   Q16 noteEnded: no look at a number that left the open list       -> O20 red
#   Q17 outcomesBrief: the note without how many were unread         -> O18 red
# Compare (2026-12-11, written, not yet run in this suite; each planted alone in compare_arms.ts against the legs run directly, restored, cmp):
#   C1 MIN_PER_ARM and MIN_PAIRS 1                                 -> CM1, CM4 red
#   C2 a pair's better side inverted                               -> CM3 red
#   C3 a switched-off run not read as off                          -> CM2, CM4 red
#   C4 an older run's knowledge.pack kept facts not read as with   -> CM1 red
#   C5 a pair counted across two different issues                 -> CM3 red
#   C6 an unpriced run given a cost                                -> CM2 red

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need jq
[ -d "$ROOT/loki-ts/node_modules" ] || { echo "repo-record: run 'bun install --cwd loki-ts --frozen-lockfile' first" >&2; exit 2; }
umask 022 # a file written without an explicit mode would come out 0644 and fail the mode leg

echo "TEST: repository record (identity, record, import, runs, issues, leases, claims)"
res="$(bun "$ROOT/tests/min/fixtures/repo-record.ts" "$ROOT" "$T" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

echo "TEST: loki status and loki doctor read the record"
gx() { git -c user.name=t -c user.email=t@e "$@" >/dev/null 2>&1; }
A="$T/cli-a"; B="$T/cli-b"
mkdir -p "$A" && gx -C "$A" init -q && echo a > "$A/f" && gx -C "$A" add f && gx -C "$A" commit -qm init
gx -C "$A" remote add origin https://ghe.example.com/team/cli.git
gx clone -q "$A" "$B" && gx -C "$B" remote set-url origin git@ghe.example.com:Team/CLI.git
rec="$HOME/.loki/repos/ghe.example.com/team/cli"

out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" doctor 2>&1)"
has "doctor prints the record section" "$out" "Repository record:"
has "doctor says the record is not created yet" "$out" "not created yet"
[ ! -e "$rec" ] && ok "doctor created no record" || bad "doctor created $rec"

sleep 30 & live=$!
start="$(LC_ALL=C ps -o lstart= -p "$live" | awk '{$1=$1};1')"
(cd "$A" && bun -e "
const rr = await import('$ROOT/loki-ts/src/util/repo_record.ts');
const { rawHostId } = await import('$ROOT/loki-ts/src/util/outbox.ts');
const { sourceId } = await import('$ROOT/packages/control-plane/src/shipper/ship.ts');
const r = rr.repoRecord('$B');
rr.appendRun(r.dir, { ev: 'start', run_id: 'e10-live', host_id: rawHostId(), source_id: sourceId('$B'), path: '$B', kind: 'user', issue: 5, branch: 'loki/e10-live', started_at: new Date().toISOString() });
") || bad "could not seed the record"
mkdir -p "$B/.loki"
printf '{"pid":%s,"start":"%s","argv":[],"run_id":"e10-live"}\n' "$live" "$start" > "$B/.loki/run.lock"
out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" status 2>&1)"
has "status in folder A names the live run in folder B" "$out" "Other folders: 1 live run of this repository: $B (run e10-live, issue #5)"
out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" status --json 2>/dev/null)"
jq -e . <<< "$out" >/dev/null 2>&1 && [ "$(wc -l <<< "$out" | tr -d ' ')" = 1 ] && ok "status --json stays one JSON line while another folder runs" || bad "status --json with a live run elsewhere: $out"
out="$(cd "$B" && bun "$ROOT/loki-ts/src/cli.ts" status 2>&1)"
case "$out" in *"Other folders:"*) bad "status in folder B lists its own run as another folder's" ;; *) ok "status in the run's own folder adds no line" ;; esac
kill "$live" 2>/dev/null; wait "$live" 2>/dev/null
out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" status 2>&1)"
case "$out" in *"Other folders:"*) bad "status names a run whose process is gone" ;; *) ok "status drops the run once its process is gone" ;; esac
out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" doctor 2>&1)"
has "doctor shows the record path once it exists" "$out" "record: $rec"
has "doctor reports the legacy import" "$out" "legacy import: done"
out="$(cd "$A" && bun "$ROOT/loki-ts/src/cli.ts" doctor --json 2>/dev/null)"
jq -e '.summary' <<< "$out" >/dev/null 2>&1 && ok "doctor --json is still valid JSON inside a recorded repository" || bad "doctor --json: $(head -c 200 <<< "$out")"

echo "TEST: loki runs --export / --import: the record as one file, loaded under another HOME"
CLI="$ROOT/loki-ts/src/cli.ts"
X="$T/rec-x"; HX="$T/home-x"; HY="$T/home-y"; mkdir -p "$X" "$HX" "$HY"
gx -C "$X" init -q && echo x > "$X/f" && gx -C "$X" add f && gx -C "$X" commit -qm init && gx -C "$X" remote add origin https://ghe.example.com/team/moved.git
gx clone -q "$X" "$T/rec-y" && gx -C "$T/rec-y" remote set-url origin git@ghe.example.com:team/moved.git
Y="$T/rec-y"
HOME="$HX" bun -e "
const { receiptSha256, signReceipt } = await import('$ROOT/loki-ts/src/engine10/stages/seal.ts');
const fs = require('node:fs');
const seal = (id, extra) => { const b = { schema: 'loki.v10.receipt/1', run_id: id, verdict: 'VERIFIED', not_proven: [], checks: [], ran_under: { model: 'claude-test-model' }, ...extra }; const h = receiptSha256(b); const d = '$X/.loki/runs/' + id; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/receipt.json', JSON.stringify({ ...b, receipt_sha256: h, verification: signReceipt(id, h) }, null, 2)); };
seal('e10-20261225-000001-aa', { cost: { usd: 1.25 } });
seal('e10-20261225-000002-bb', { cost: { usd: 0, source: 'cli-invoker-unmetered' }, not_proven: ['token=ghp_' + 'a1'.repeat(18) + ' under $HX/work'] });
" || bad "could not seed the two receipts"
HOME="$HX" bun "$CLI" receipt key > "$T/x.pub" 2>/dev/null
jq -e .x "$T/x.pub" >/dev/null 2>&1 || bad "no public key from loki receipt key"
runs_at() { local home="$1" dir="$2"; shift 2; (cd "$dir" && HOME="$home" bun "$CLI" runs "$@" 2>&1); }
F="$T/record.jsonl"
out="$(runs_at "$HX" "$X" --export "$F")"; rc=$?
[ "$rc" = 0 ] && ok "export writes one file" || bad "export rc $rc: $out"
has "export names the receipt it had to leave out" "$out" "Receipt left out, e10-20261225-000002-bb"
if grep -qE "ghp_a1|$HX|$T" "$F"; then bad "the export holds a token or a local path"; else ok "no token and no home or local path in the export"; fi
has "unmeasured cost is null in the file" "$(grep '000002-bb' "$F")" '"cost_usd":null'
out="$(runs_at "$HX" "$X" --export "$F")"; rc=$?
[ "$rc" = 1 ] && has "export does not overwrite a file" "$out" "was not overwritten"

ry="$HY/.loki/repos/ghe.example.com/team/moved"
refused() { # name, file, words the refusal holds
    local out rc; out="$(runs_at "$HY" "$Y" --import "$2")"; rc=$?
    { [ "$rc" = 1 ] && case "$out" in *"$3"*"Nothing was written."*) true ;; *) false ;; esac; } && [ ! -e "$ry" ] && ok "import refuses $1" || bad "import of $1: rc $rc: $out"
}
sed 's/claude-test-model","result/other-model","result/' "$F" > "$T/changed.jsonl"
refused "a changed run, naming it" "$T/changed.jsonl" "(run e10-20261225-000001-aa): it was changed"
head -n 2 "$F" > "$T/cut.jsonl"; refused "a file cut between lines" "$T/cut.jsonl" "it is cut"
head -c 300 "$F" > "$T/cut2.jsonl"; refused "a file cut inside a line" "$T/cut2.jsonl" "it is cut"
awk 'NR==2{print "{not json"; next} {print}' "$F" > "$T/bad.jsonl"; refused "a malformed line" "$T/bad.jsonl" "line 2: it is not a run entry"
# every hash made right again, so only the named check can refuse
reseal() { bun -e "
const fs = require('node:fs'), h = (s) => require('node:crypto').createHash('sha256').update(s).digest('hex');
const l = fs.readFileSync('$F', 'utf8').trim().split('\n'), e = JSON.parse(l[1]);
$1
e.sha256 = h(JSON.stringify([e.run, e.receipt, e.receipt_left_out])); l[1] = JSON.stringify(e);
const body = l.slice(0, -1).join('\n') + '\n';
fs.writeFileSync('$2', body + JSON.stringify({ end: true, runs: l.length - 2, sha256: h(body) }) + '\n');
"; }
reseal "e.run.run_id = '../../../../escape';" "$T/escape.jsonl"; refused "a run id that is a path" "$T/escape.jsonl" "is not a plain name"
reseal "e.receipt = e.receipt.replace('1.25', '0.01');" "$T/forged.jsonl"; refused "a receipt changed with the file's hashes redone" "$T/forged.jsonl" "receipt was changed after it was sealed"
reseal "const r = JSON.parse(e.receipt), j = r.verification.jwt.split('.'); j[2] = (j[2][0] === 'A' ? 'B' : 'A') + j[2].slice(1); r.verification.jwt = j.join('.'); e.receipt = JSON.stringify(r);" "$T/sig.jsonl"
out="$(runs_at "$HY" "$Y" --import "$T/sig.jsonl" --pubkey "$T/x.pub")"; has "a bad signature under a known key is refused" "$out" "signature of its receipt does not hold"
out="$(runs_at "$HY" "$A" --import "$F")"; has "a record of another repository is refused" "$out" "run this inside a checkout of that repository"

out="$(runs_at "$HY" "$Y" --import "$F")"
has "import under another HOME adds both runs" "$out" "2 added, 0 already imported"
before="$(cat "$ry/imported/"*.json | shasum)"
out="$(runs_at "$HY" "$Y" --import "$F")"
has "a second import adds nothing" "$out" "0 added, 2 already imported"
reseal "e.run.asked = 'something else';" "$T/other.jsonl"; out="$(runs_at "$HY" "$Y" --import "$T/other.jsonl")"
has "other content for an imported run is said, not written" "$out" "Not written: e10-20261225-000001-aa"
[ "$(cat "$ry/imported/"*.json | shasum)" = "$before" ] && ok "the imported entries are as first written" || bad "a later import changed an entry"
out="$(runs_at "$HY" "$Y" --imported)"
has "an imported VERIFIED reads as imported" "$out" "IMPORTED (said"
has "where it came from is shown" "$out" "file record.jsonl"
has "the signature is not called good with no trusted key" "$out" "signature not checked"
has "unmeasured cost reads not measured" "$out" "cost not measured"
case "$out" in *"signature checked"*) bad "a signature read as checked with no trusted key" ;; *) ok "no signature reads as checked without a key" ;; esac
out="$(runs_at "$HY" "$Y" --imported --pubkey "$T/x.pub")"; has "with the source's public key the signature is checked" "$out" "signature checked (key "
out="$(cd "$Y" && HOME="$HY" bun "$CLI" receipt list 2>&1)"; has "an imported run is no receipt of this machine" "$out" "No receipts found"
[ ! -e "$ry/runs.jsonl" ] && [ -z "$(ls "$ry/runs")" ] && ok "the run index of this machine is untouched" || bad "import wrote into this machine's runs"
out="$(runs_at "$HX" "$X" --import "$F")"; has "the source machine keeps its own runs" "$out" "0 added, 0 already imported, 2 are this machine's own"

echo "TEST: local status comparison (recording order only)"
compare_root="$T/compare"
mkdir -p "$compare_root/.loki/runs"
python3 - "$compare_root/.loki/runs" <<'PY'
import json, os, pathlib, sys
root = pathlib.Path(sys.argv[1])
private = "private-marker"
for run in ("first", "same", "changed", "reordered", "longer", "wrong", "gap", "active", "torn", "hidden", "invalid", "open", "tampered"):
    folder = root / run
    folder.mkdir()
    events = []
    def emit(kind, stage=None, **data):
        events.append(dict(v=1, seq=len(events), ts="2026-01-01T00:00:00Z", run=run, type=kind, stage=stage, data=data))
    emit("run.started", task=private)
    if run != "first": emit("heartbeat")
    emit("stage.completed", "intake", duration_s=len(events))
    emit("stage.started", "verify")
    emit("test.result", "verify", name=private, cmd=private, result="fail", reason=private)
    emit("test.result", "verify", name={"hidden": "holdout", "reordered": "other"}.get(run, private),
         cmd="holdout" if run == "hidden" else private, result="fail" if run == "changed" else "pass")
    if run != "open": emit("stage.failed" if run == "changed" else "stage.completed", "verify")
    if run == "longer": emit("stage.skipped", "pr")
    if run == "tampered": emit("tamper.detected")
    if run != "active": emit("run.completed", verdict="VERIFIED")
    if run == "wrong": events[1]["run"] = private
    if run == "gap": del events[1]
    if run == "invalid": events[2]["stage"] = private
    (folder / "events.jsonl").write_text("".join(json.dumps(e)+"\n" for e in events) + ("{" if run == "torn" else ""))
(root / "linked").symlink_to(root / "first")
for run in ("linkfile", "pipe", "oversize"): (root / run).mkdir()
(root / "linkfile/events.jsonl").symlink_to(root / "first/events.jsonl")
os.mkfifo(root / "pipe/events.jsonl")
with (root / "oversize/events.jsonl").open("wb") as out: out.truncate(8*1024*1024+1)
PY
compare_status() { (cd "$compare_root" && bun "$ROOT/loki-ts/src/cli.ts" status --compare first "$@" 2>&1); }
out="$(compare_status changed --json)"
jq -e '.comparison=="different" and .kind=="outcome" and .step==3 and .left.seq==4 and .right.seq==5 and .left.outcome=="pass" and .right.outcome=="fail"' <<< "$out" >/dev/null && ok "first changed result survives retries and heartbeat noise" || bad "wrong first difference"
case "$out$(compare_status changed)" in *private-marker*|*VERIFIED*) bad "comparison exposed raw data or a verdict" ;; *) ok "comparison withholds payloads and verdicts" ;; esac
has "same observations despite noise" "$(compare_status same --json)" '"comparison":"no_difference"'
has "distinct checks are not treated as a result change" "$(compare_status reordered --json)" '"kind":"check_identity"'
has "extra recorded step" "$(compare_status longer --json)" '"kind":"length"'
for run in active torn hidden wrong gap invalid open tampered linked linkfile pipe oversize missing; do
    out="$(compare_status "$run" --json)"; rc=$?
    [ "$rc" = 1 ] && jq -e '.comparison=="incomplete" and .right!=null and .left==null' <<< "$out" >/dev/null && ok "incomplete comparison for $run" || bad "unexpected comparison for $run"
done
for arg in ../first --probe --badge --follow; do
    out="$(compare_status "$arg")"; rc=$?
    [ "$rc" = 2 ] && ok "reject compare with $arg" || bad "unsafe argument accepted by compare"
done
finish
