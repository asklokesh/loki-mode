#!/usr/bin/env bash
# F1 triage router: every work item gets a class (implement, spec, human) and a one-line reason before
# a run is spent. Offline: a stub gh serves tests/min/fixtures/triage/issues.json (8 issues: 3 clear,
# 2 vague, 1 UI-only, 1 production secret rotation, 1 epic) and the stub claude stands in for every
# model call. Asserts, on throwaway repos:
#   classifier:      `loki internal triage` gives the expected class for each fixture issue; the epic
#                    (issue 8) is large and runs as one whole-issue run instead of getting a drafted spec
#                    (LOKI_ISSUE_WHOLE_FIRST=0: it says it runs split into slices, and the dry run counts it).
#   one large rule:  triage decides large only through features/decompose.ts deliverables, the rule
#                    engine10/sizing.ts sizeTask uses: they agree on every case, and the old triage-only
#                    rules (more than 3 checklist items, a body over 4000 characters) no longer exist.
#   overrides:       a loki:implement label forces implement; LOKI_TRIAGE=0 turns the router off.
#   backlog dry run: one class + reason line per issue, nothing launched, nothing drafted.
#   backlog run:     only implement issues launch (each child gets LOKI_TRIAGE_CLASS/REASON), every
#                    spec issue gets .loki/specs/<slug>.md plus the exact `loki start --spec` command,
#                    human issues are listed with the reason; --issues fetches bodies with gh issue view.
#   many at once:    one row per issue (cost, time, result, its one PR or its PR count and why), one Total line (done,
#                    not done, PRs, cost, time), child output only in the per-issue log, receipts kept (a rerun moves the
#                    earlier ones aside), --slots never sets a split's slice parallelism, SIGTERM still prints the rows (exit 130)
#                    and a child that finished before it keeps its result, a local bare origin only by opt-in.
#                    The large epic launches like any implement issue (the engine splits it: see
#                    tests/min/decompose-and-intake.sh); only the vague issues get a drafted spec.
#   jira:            `loki backlog jira:PROJ` (or jira:proj) lists a project's open items from an offline Jira stand-in
#                    (tests/min/fixtures/triage/jira_server.py, no real credentials), triages them like
#                    GitHub issues, launches `loki jira:PROJ-N` for implement items and drafts a spec for
#                    the vague one; a large Jira item runs as one run (the engine splits only GitHub). A key
#                    that is not PROJ-<number> is refused before it names a path; a child keeps only its own
#                    tracker's token (GitHub children get none).
#   linear:          the Linear listing (features/tracker_intake.ts listTrackerIssues, fetch injected with
#                    tests/min/fixtures/triage/linear-issues.json) asks for one team's open items and its
#                    items triage the same way; `loki backlog linear:TEAM` names LINEAR_API_KEY when unset.
#   direct run:      triage never stops or refuses `loki "<goal>"`: when the rules read it as spec or human, a
#                    spec-class and a human-class goal both RUN to the end (NOT PROVEN: the stub adds multiply(), which neither names) and carry the triage block in
#                    the receipt; a backlog child's class lands in the signed receipt, the run events and
#                    the PR line; a clear goal is untouched (no triage key, receipt shape unchanged).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/src/features/triage.ts SECRET_OP_RE: replace the verb list with a word no issue uses
#      (`never_matches`): issue 7 (rotate the production secret) classifies as implement and the
#      classifier, backlog run and direct human-goal receipt checks fail.
#   2. loki-ts/src/features/triage.ts triageItem: return class "implement" instead of "spec" for the
#      vague rule: issues 4 and 5 classify as implement and are launched.
#   3. loki-ts/src/features/triage.ts triageOfTask, stages/intake.ts: stop a spec-class direct run (as an
#      early draft of this feature did): the direct spec goal exits 1 and its run checks fail.
#   4. loki-ts/src/features/triage.ts triageItem: put a triage-only size rule back beside deliverables
#      (`size.large || (body.match(/^\s*[-*]\s+\[[ xX]\]/gm) ?? []).length > 3`): the one-large-rule
#      checks fail (checklist4 is large to triage but not to deliverables).
#   5. loki-ts/src/features/triage.ts triageItem: route large to class "spec" again: issue 8 is drafted
#      instead of launched and the classifier, dry run and backlog run checks fail.
#   6. autonomy/lib/backlog.py pr_urls: return only the first PR url and no count (the old first-PR-line read): the
#      8 PRs row and the Total PR count fail.
#   7. autonomy/lib/backlog.py main: make the SIGTERM handler sys.exit(130) (the old behavior): the interrupt rows and Total fail.
#   8. autonomy/lib/backlog.py finish: drop keep_receipts: the receipts check fails.
#   9. autonomy/lib/backlog.py keep_receipts: rmtree the earlier copy instead of moving it aside: the rerun receipts check fails.
#  10. autonomy/lib/backlog.py stop path: finish every running child with stopped=True: the finished-before-the-signal check fails.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: triage router (backlog and one-line goal)"

FIX="$ROOT/tests/min/fixtures"
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" LOKI_NO_COMPLETIONS=1
export PATH="$FIX/triage/bin:$FIX/e2e/bin:$PATH" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/e2e/bin/claude"
unset LOKI_PROVIDER GH_TOKEN GITHUB_TOKEN LOKI_TRIAGE LOKI_TRIAGE_CLASS LOKI_TRIAGE_REASON LOKI_E10_ASSUME
mkdir -p "$T/ghcfg"; export GH_CONFIG_DIR="$T/ghcfg"
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 120)

# mkrepo <name> -> REPO (calc fixture with a bun test, origin github.com/example/calc)
mkrepo() {
    REPO="$T/$1"; mkdir -p "$REPO"
    cp -R "$FIX/e2e/repo/." "$REPO/"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e; git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    git -C "$REPO" remote add origin https://github.com/example/calc.git
}
mkrepo base

# 1. classifier: expected class per fixture issue
EXPECT="1:implement 2:implement 3:implement 4:spec 5:spec 6:implement 7:human 8:implement"
items="$(python3 -I -c 'import json,sys; print(json.dumps([{"id": i["number"], "title": i["title"], "body": i["body"], "labels": i["labels"]} for i in json.load(open(sys.argv[1]))]))' "$FIX/triage/issues.json")"
got="$(printf '%s' "$items" | bash "$ROOT/bin/loki" internal triage --repo-dir "$REPO" 2>&1)"
classes="$(printf '%s' "$got" | python3 -I -c 'import json,sys; print(" ".join("%s:%s" % (r["id"], r["class"]) for r in json.load(sys.stdin)))' 2>/dev/null)"
for want in $EXPECT; do
    case " $classes " in *" $want "*) ok "classifier: issue ${want%%:*} is ${want#*:}" ;; *) bad "classifier: issue ${want%%:*} expected ${want#*:}, got: $classes" ;; esac
done
printf '%s' "$got" | python3 -I -c 'import json,sys; sys.exit(0 if all(r["reason"] and "\n" not in r["reason"] for r in json.load(sys.stdin)) else 1)' 2>/dev/null \
    && ok "classifier: every item has a one-line reason" || bad "classifier: a reason is empty or multi-line"
has "classifier: the epic (issue 8) is large and runs as one run (whole-issue first)" "$got" '"id":8,"class":"implement","reason":"large (label epic); runs as one run","rule":"large"'
got0="$(printf '%s' "$items" | LOKI_ISSUE_WHOLE_FIRST=0 bash "$ROOT/bin/loki" internal triage --repo-dir "$REPO" 2>&1)"
has "classifier: LOKI_ISSUE_WHOLE_FIRST=0: the epic (issue 8) is large and runs split into slices" "$got0" '"id":8,"class":"implement","reason":"large (label epic); runs split into slices","rule":"large"'

# 1b. one large rule: triage, sizing and deliverables agree on every case
LARGE="$(ROOT="$ROOT" FIXTURE="$FIX/triage/issues.json" bun --no-env-file --config=/dev/null -e '
const r = process.env.ROOT + "/loki-ts/src/";
const { triageItem } = await import(r + "features/triage.ts");
const { deliverables } = await import(r + "features/decompose.ts");
const { sizeTask } = await import(r + "engine10/sizing.ts");
const fx = JSON.parse(await Bun.file(process.env.FIXTURE).text());
const cases = fx.map((i) => ["issue" + i.number, i.title, i.body, i.labels.map((l) => l.name)]);
cases.push(["multipart", "Search", "## Solution\n1. index\n2. search API route\n3. React page\n4. saved searches\n\n## Acceptance Criteria\n- [ ] ranked\n- [ ] filters\n- [ ] saved\n- [ ] empty state", []]);
cases.push(["checklist4", "Add helpers to calc.ts", "- [ ] add divide(a, b)\n- [ ] add power(a, b)\n- [ ] add mod(a, b)\n- [ ] add neg(a)", []]);
cases.push(["long", "Fix add() in calc.ts", "add(1, 2) returns 12; expected 3.\n" + "log: add called\n".repeat(400), []]);
for (const [k, title, body, labels] of cases) {
  const text = title + "\n\n" + body, t = triageItem({ title, body, labels });
  if (["label", "secrets", "prod"].includes(t.rule)) continue;
  console.log(k + " triage=" + (t.rule === "large") + " deliverables=" + deliverables(text, labels).large + " sized=" + (sizeTask(text, null, null).size === "large") + " text_only=" + deliverables(text).large + " class=" + t.class);
}' 2>&1)"
printf '%s
' "$LARGE" | sed 's/^/    large: /'
printf '%s
' "$LARGE" | python3 -I -c '
import sys
rows = [dict(kv.split("=", 1) for kv in l.split()[1:]) for l in sys.stdin if "triage=" in l]
sys.exit(0 if len(rows) >= 9 and all(r["triage"] == r["deliverables"] and r["sized"] == r["text_only"] for r in rows) else 1)' \
    && ok "one large rule: triage and sizing both decide large through deliverables, on every case" || bad "one large rule: triage, sizing and deliverables disagree"
printf '%s
' "$LARGE" | grep -q '^multipart triage=true deliverables=true sized=true' && ok "one large rule: a multi-part issue is large to triage and to sizing" || bad "one large rule: the multi-part issue is not large everywhere"
printf '%s
' "$LARGE" | grep -q '^checklist4 triage=false .* class=implement$' && printf '%s
' "$LARGE" | grep -q '^long triage=false .* class=implement$' \
    && ok "one large rule: 4 checklist items or a 4000+ character body alone is no longer large (runs)" || bad "one large rule: a triage-only size rule is still in effect"

# 1c. INTAKE JOB (#971): the understand answer carries the job kind and size, checked by code; the size is the run's size, and the word rule stands in only when
#     no model answered. The model is a stub in this process. Planted: hold sizeOfJob at "normal" for S, IJ1 and IJ3 fail; let startIssueEpic read the rule, IJ4 fails.
JOB="$(ROOT="$ROOT" PT="$T/job" LOKI_JUDGE=on bun --no-env-file --config=/dev/null -e '
const r = process.env.ROOT + "/loki-ts/src/", PT = process.env.PT, fs = require("node:fs"), j = (v) => JSON.stringify(v);
const ic = await import(r + "util/intent_card.ts"), sz = await import(r + "engine10/sizing.ts"), pl = await import(r + "engine10/stages/plan.ts"), oc = await import(r + "features/opus_consult.ts"), ir = await import(r + "commands/issues_run.ts");
const U = (more) => ({ size: "small", title: "t", acceptance: [{ line: "a", source: "stated" }], assumptions: [], contradictions: [], questions: [], not_here: null, ...more });
const job = (kind, size, reason = "it moves every service") => ({ kind, size, reason });
const read = (x) => { const u = ic.understandOf(U(x ? { job: x } : {})); return u.size + ":" + (u.job ? u.job.kind + "/" + u.job.size : "none"); };
console.log("IJ1 " + [read(job("transformation", "XL")), read(job("change", "S")), read(job("change", "M")), read(job("change", "L")), read(job("epic", "L")), read(job("change", "XXL")), read({ kind: "change", size: "L" }), read(null)].join(" "));
const J = (size, more = {}) => sz.judgedSizeOf({ size, plan_or_skip: "plan", reason: "r", ...more });
console.log("IJ2 " + [/Start it with --program/.test(sz.splitSuggestion(J("large", { program: true, job: job("transformation", "XL") }))), /Start it with --split/.test(sz.splitSuggestion(J("large", { job: job("change", "L") })))].join(" "));
// IJ3: one call asks the measured question and the job together; a short request read as XL is large, though the word rule says small
fs.mkdirSync(PT + "/repo", { recursive: true }); const g = (...a) => require("node:child_process").execFileSync("git", ["-C", PT + "/repo", ...a], { stdio: "ignore" });
g("init", "-q"); fs.writeFileSync(PT + "/repo/a.ts", "export const a = 1;\n"); g("add", "a.ts"); g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "b");
let prompts = [], say = null; oc.__setJudgeCallForTests(async (_s, p) => { prompts.push(p); return say ? { text: j(say), usd: 0.01, outcome: "ok" } : { text: null, usd: 0, outcome: "error" }; });
const TASK = "Move the billing service to Go"; say = U({ job: job("transformation", "XL") });
const got = await pl.understandAtStart({ runDir: PT + "/run1", repoDir: PT + "/repo", runId: "e10-x" }, TASK);
console.log("IJ3 " + [prompts.length, prompts[0].includes(ic.UNDERSTAND_QUESTION) && prompts[0].includes(ic.JOB_ASK), got.answer.size, got.answer.job.kind, sz.sizeTask(TASK, { files: ["a.ts"], entries: [], truncated: false }, { runners: ["bun"], tests: [] }).size].join(" "));
// IJ4: an issue split up front is decided by the model: a plain sentence read as L is split; a list the word rule calls large and the model reads as S is not; no answer falls back to the rule
const listed = "## Solution\n1. a\n2. b\n3. c\n4. d\n\n## Acceptance Criteria\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d", outc = [];
for (const [k, title, body, ans] of [["plain", "Move billing to Go", "", U({ job: job("transformation", "L") })], ["list", "Tidy", listed, U({ job: job("change", "S") })], ["norule", "Tidy", "", null], ["rule", "Tidy", listed, null]]) {
  const runDir = PT + "/ep-" + k; fs.mkdirSync(runDir, { recursive: true }); fs.writeFileSync(runDir + "/issue.json", j({ provider: "github", repo: "acme/x", number: 3, title, body, labels: [] })); say = ans; let asked = 0;
  const rc = await ir.startIssueEpic({ repoDir: PT + "/repo", runDir, noPr: true, provider: "claude", env: { LOKI_DIR: PT + "/repo/.loki" }, inject: { decompose: async () => { asked++; return "no"; }, out: () => {}, err: () => {} } });
  outc.push(k + ":" + (asked > 0 ? "split-asked" : "whole") + ":" + rc);
}
console.log("IJ4 " + outc.join(" "));
// IJ5: what the stored runs say: the size read before the build, and the word rule, against the files the change touched
const runs = PT + "/runs", put = (id, size, task, files) => { fs.mkdirSync(runs + "/" + id, { recursive: true }); fs.writeFileSync(runs + "/" + id + "/judged-size.json", j({ size, plan_or_skip: "skip", reason: "r" })); fs.writeFileSync(runs + "/" + id + "/repomap.json", j({ files: ["a.ts"], entries: [], truncated: false })); fs.writeFileSync(runs + "/" + id + "/receipt.json", j({ context: { changed_files: files } })); new ev.EventLog(runs + "/" + id + "/events.jsonl", id).append("stage.completed", "intake", { task }); };
const ev = await import(r + "engine10/events.ts"); put("e1", "large", "Move billing to Go", 14); put("e2", "small", "Fix a.ts", 1); put("e3", "small", "x", 0);
const { runDirsIn } = await import(r + "util/repo_record.ts"); const a = sz.sizingAgreement(runDirsIn(runs)); console.log("IJ5 " + [a.runs, a.model_agrees, a.rule_agrees].join(" "));
' 2>&1)"
printf '%s\n' "$JOB" | sed 's/^/    job: /'
grep -qxF 'IJ1 large:transformation/XL small:change/S normal:change/M large:change/L small:none small:none small:none small:none' <<< "$JOB" \
    && ok "job IJ1: the job answer is checked (kind, size S to XL, a reason) and its size is the run's; an answer outside the lists is no answer" || bad "job IJ1: $(grep '^IJ1' <<< "$JOB")"
grep -qxF 'IJ2 true true' <<< "$JOB" && ok "job IJ2: an XL text goal is pointed at --program and an L one at --split" || bad "job IJ2: $(grep '^IJ2' <<< "$JOB")"
grep -qxF 'IJ3 1 true large transformation normal' <<< "$JOB" && ok "job IJ3: one call asks the measured question and the job; a six-word request for a big change is large where the word rule says normal" || bad "job IJ3: $(grep '^IJ3' <<< "$JOB")"
grep -qxF 'IJ4 plain:split-asked:null list:whole:null norule:whole:null rule:split-asked:null' <<< "$JOB" && ok "job IJ4: whether an issue is split up front follows the model's reading; the word rule decides only when no answer came" || bad "job IJ4: $(grep '^IJ4' <<< "$JOB")"
grep -qxF 'IJ5 2 2 0' <<< "$JOB" && ok "job IJ5: the stored-run measure counts a run only when its receipt names changed files, and scores the model's size and the word rule against them" || bad "job IJ5: $(grep '^IJ5' <<< "$JOB")"

# 2. overrides
ov="$(printf '[{"id":1,"title":"Make onboarding better","labels":["loki:implement"]},{"id":2,"title":"Add multiply(a, b) to calc.ts","labels":[{"name":"loki:human"}]}]' | bash "$ROOT/bin/loki" internal triage --repo-dir "$REPO" 2>&1)"
has "override: loki:implement label forces implement" "$ov" '"id":1,"class":"implement","reason":"label loki:implement"'
has "override: loki:human label forces human" "$ov" '"id":2,"class":"human"'
off="$(cd "$REPO" && LOKI_TRIAGE=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --all --dry-run 2>&1)"
[ "$(printf '%s\n' "$off" | grep -c 'implement .*LOKI_TRIAGE=0: router off')" -eq 8 ] && ok "override: LOKI_TRIAGE=0 runs every issue untriaged" || bad "override: LOKI_TRIAGE=0 did not mark all 8 implement"

# 3. backlog --dry-run: class and reason per issue, nothing launched or drafted
cat > "$T/launcher" <<'EOF'
#!/usr/bin/env bash
echo "$1 class=${LOKI_TRIAGE_CLASS:-} reason=${LOKI_TRIAGE_REASON:-}" >> "$LAUNCH_LOG"
echo "$1 jira_token=${JIRA_API_TOKEN:+set}${JIRA_TOKEN:+alias}${LOKI_JIRA_TOKEN:+alias} linear_key=${LINEAR_API_KEY:+set}${LOKI_LINEAR_TOKEN:+alias}" >> "$LAUNCH_LOG.env"
echo "Outcome: VERIFIED"
EOF
chmod +x "$T/launcher"
export LOKI_BACKLOG_LAUNCHER="$T/launcher" LAUNCH_LOG="$T/launch.log"
dry="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --all --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "dry run: exit 0" || bad "dry run: exit $rc"
for want in $EXPECT; do
    grep -Eq "^backlog: #${want%%:*} ${want#*:} +.+ \| .+" <<< "$dry" && ok "dry run: #${want%%:*} printed as ${want#*:} with a reason" || bad "dry run: #${want%%:*} not printed as ${want#*:}"
done
has "dry run: summary counts" "$dry" "dry run: 5 would run, 2 would get a drafted spec, 1 need a human; nothing launched"
has "dry run: the large epic is shown running as one run" "$dry" "| large (label epic); runs as one run"
dry0="$(cd "$REPO" && LOKI_ISSUE_WHOLE_FIRST=0 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --all --dry-run 2>&1)"
has "dry run: LOKI_ISSUE_WHOLE_FIRST=0: summary counts the split" "$dry0" "dry run: 5 would run (1 split into slices), 2 would get a drafted spec, 1 need a human; nothing launched"
has "dry run: LOKI_ISSUE_WHOLE_FIRST=0: the large epic is shown running split into slices" "$dry0" "| large (label epic); runs split into slices"
[ ! -e "$T/launch.log" ] && [ ! -d "$REPO/.loki/specs" ] && ok "dry run: nothing launched, no spec drafted" || bad "dry run: launched or drafted something"

# 4. backlog run: implement runs, spec drafts, human is listed
run="$(cd "$REPO" && E2E_STUB_LOG="$T/stub-backlog.log" JIRA_API_TOKEN=jira_other JIRA_TOKEN=j2 LOKI_JIRA_TOKEN=j3 LINEAR_API_KEY=lin_other LOKI_LINEAR_TOKEN=l2 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --all 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "backlog run: exit 0" || { bad "backlog run: exit $rc"; printf '%s\n' "$run" | tail -12 | sed 's/^/    | /'; }
launched="$(sed 's/ .*//' "$T/launch.log" 2>/dev/null | sort | tr '\n' ' ')"
[ "$launched" = "example/calc#1 example/calc#2 example/calc#3 example/calc#6 example/calc#8 " ] && ok "backlog run: only implement issues launched (#1 #2 #3 #6 and the large #8)" || bad "backlog run: launched: ${launched:-nothing}"
[ "$(grep -c ' class=implement reason=concrete target' "$T/launch.log" 2>/dev/null)" = 4 ] && ok "backlog run: each child gets LOKI_TRIAGE_CLASS and LOKI_TRIAGE_REASON" || bad "backlog run: child env lacks the triage class or reason"
grep -q '^example/calc#8 class=implement reason=large (label epic); runs as one run$' "$T/launch.log" 2>/dev/null && ok "backlog run: the large epic runs (as one whole-issue run) instead of drafting a spec" || bad "backlog run: the large epic was not launched as one run"
nspec="$(find "$REPO/.loki/specs" -name '*.md' 2>/dev/null | wc -l | tr -d ' ')"
[ "$nspec" = 2 ] && ok "backlog run: only the 2 vague issues drafted a spec under .loki/specs" || bad "backlog run: $nspec spec file(s) drafted, want 2"
for n in 4 5; do
    line="$(printf '%s\n' "$run" | grep "^#$n " | head -1)"
    f="$(printf '%s\n' "$line" | sed -n 's/.*loki start --spec \([^ ]*\).*/\1/p')"
    [ -n "$f" ] && [ -f "$REPO/$f" ] && head -1 "$REPO/$f" | grep -q 'loki-spec v1' && ok "backlog run: #$n prints the exact command for its drafted spec" || bad "backlog run: #$n has no runnable spec command: $line"
done
for n in 7; do
    grep -Eq "^#$n +- +- +HUMAN: .+" <<< "$run" && ok "backlog run: #$n listed as HUMAN with its reason" || bad "backlog run: #$n not listed as HUMAN"
done
sel="$(cd "$REPO" && TRIAGE_GH_LOG="$T/gh.log" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 4,7 --dry-run 2>&1)"
grep -q 'gh issue view 4' "$T/gh.log" 2>/dev/null && grep -q '^backlog: #4 spec ' <<< "$sel" && grep -q '^backlog: #7 human ' <<< "$sel" \
    && ok "backlog --issues: bodies fetched with gh issue view and triaged" || bad "backlog --issues: not triaged from fetched bodies"

# 4a. many issues at once: one row per issue (cost, time, result, its PR or PR count), one Total line, quiet output,
#     receipts kept, --slots leaves a split's slices alone, an interrupt still prints the rows, a local bare origin by opt-in
mkrepo many
cat > "$T/many-launcher" <<'EOF'
#!/usr/bin/env bash
n="${1##*#}"
echo "$n epic_parallel=${LOKI_EPIC_PARALLEL:-unset}" >> "$LAUNCH_LOG"
echo "NOISE from run $n"
mkdir -p ".loki/runs/r$n" && echo '{"verdict":"x"}' > ".loki/runs/r$n/receipt.json"
case "$n" in
  1) printf 'Outcome:    VERIFIED\nPR:         local:///o.git#loki/1\nCost:       $0.50 (claude)\n' ;;
  2) printf 'Outcome:    NOT PROVEN\n'; for k in 1 2 3 4 5; do printf 'PR:         https://github.com/example/calc/pull/%s\n' "$k"; done
     printf 'PR:         (+3 more, one per slice; listed in the epic tree above)\nCombined:   no combined PR: combined PR not opened (push refused); opened one PR per slice\nCost:       $1.00 (claude)\n'; exit 6 ;;
  3) printf 'Outcome:    FAILED\nReason:     boom\n'; exit 1 ;;
  *) printf 'Outcome:    VERIFIED\n' ;;
esac
EOF
chmod +x "$T/many-launcher"
many="$(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/many-launcher" LAUNCH_LOG="$T/many.log" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1,2,3,6 --concurrency 2 2>&1)"; rc=$?
printf '%s\n' "$many" | sed -n '/^Summary:/,$p' | sed 's/^/    many: /'
[ "$rc" -eq 1 ] && ok "many: exit 1 when one of four issues failed" || bad "many: exit $rc, want 1"
grep -Eq '^#1 +\$0\.50 +[0-9]+s +PR local:///o\.git#loki/1$' <<< "$many" && ok "many: an issue that ended in one PR prints one row: cost, time and that PR" || bad "many: #1 row: $(printf '%s\n' "$many" | grep '^#1 ')"
grep -Eq '^#2 +\$1\.00 +[0-9]+s +NOT PROVEN, 8 PRs \(no combined PR: combined PR not opened \(push refused\); opened one PR per slice\), first https://github.com/example/calc/pull/1$' <<< "$many" \
    && ok "many: an issue that fell back to one PR per slice says 8 PRs and why, never one PR" || bad "many: #2 row: $(printf '%s\n' "$many" | grep '^#2 ')"
grep -Eq '^#3 +unmeasured +[0-9]+s +FAILED: boom$' <<< "$many" && grep -Eq '^#6 +unmeasured +[0-9]+s +VERIFIED$' <<< "$many" && ok "many: a failed and a PR-less row each print their result" || bad "many: #3 or #6 row wrong"
grep -Eq '^Total: 3 done, 1 not done; 9 PR\(s\); cost \$1\.50 \(2 run\(s\) unmeasured, not counted as \$0\); time [0-9]+s$' <<< "$many" \
    && ok "many: one Total line: done, not done, PRs, cost, time" || bad "many: total: $(printf '%s\n' "$many" | grep '^Total')"
gc="$(printf '%s\n' "$many" | bun --no-env-file --config=/dev/null -e 'const m = await import(process.argv[1]); console.log(JSON.stringify(m.parseGroupCost(await Bun.stdin.text())));' "$ROOT/loki-ts/src/features/speed/run_group.ts" 2>&1)"
[ "$gc" = '{"usd":1.5,"measured":2,"unmeasured":2}' ] && ok "many: the group runner's cost reader (run_group.ts parseGroupCost) still reads the rows with the TIME column and ignores the Total line" || bad "many: parseGroupCost reads the new summary as: $gc"
[ "$(printf '%s\n' "$many" | grep -c NOISE)" = 0 ] && grep -q 'NOISE from run 2' "$REPO-backlog/logs/issue-2.log" && grep -Fq "backlog: #2 running (log: $REPO-backlog/logs/issue-2.log)" <<< "$many" \
    && ok "many: child output stays in the per-issue log, and the running line names that log" || bad "many: child output leaked or the log path is not printed"
[ -f "$REPO-backlog/receipts/issue-1/r1/receipt.json" ] && [ ! -d "$REPO-backlog/issue-1" ] && [ -f "$REPO-backlog/receipts/issue-3/r3/receipt.json" ] && [ -d "$REPO-backlog/issue-3" ] \
    && ok "many: a finished run's receipts are kept after its worktree is removed (a failed run keeps both)" || bad "many: receipts not kept under $REPO-backlog/receipts"
[ "$(grep -c 'epic_parallel=unset' "$T/many.log")" = 4 ] && ok "many: without --slots a child keeps the engine's slice parallelism" || bad "many: LOKI_EPIC_PARALLEL set without --slots: $(tr '\n' ';' < "$T/many.log")"
: > "$T/many.log"
echo first > "$REPO-backlog/receipts/issue-1/first-run.txt"
(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/many-launcher" LAUNCH_LOG="$T/many.log" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1,6 --concurrency 2 --slots 4 >/dev/null 2>&1)
kept="$(find "$REPO-backlog/receipts" -maxdepth 2 -path "$REPO-backlog/receipts/issue-1.*/first-run.txt" 2>/dev/null | wc -l | tr -d ' ')"
[ "$kept" = 1 ] && [ -f "$REPO-backlog/receipts/issue-1/r1/receipt.json" ] && [ ! -f "$REPO-backlog/receipts/issue-1/first-run.txt" ] \
    && ok "many: a rerun of the same issue moves the earlier kept receipts aside under a dated name, never deletes them" || bad "many: earlier receipts of issue 1 not kept on a rerun ($kept dated copies): $(ls "$REPO-backlog/receipts" | tr '\n' ' ')"
[ "$(sort "$T/many.log" | tr '\n' ';')" = "1 epic_parallel=unset;6 epic_parallel=unset;" ] && ok "many: --slots 4 at concurrency 2 leaves LOKI_EPIC_PARALLEL unset, so a split keeps the engine's slice parallelism" || bad "many: --slots set LOKI_EPIC_PARALLEL: $(sort "$T/many.log" | tr '\n' ';')"
# interrupt: SIGTERM stops the running child, never starts the queued one, and still prints the rows and the Total
cat > "$T/slow-launcher" <<'EOF'
#!/usr/bin/env bash
echo $$ > "$SLOW_PID"
printf 'PR:         local:///o.git#loki/early\n'
exec sleep 300
EOF
chmod +x "$T/slow-launcher"
(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/slow-launcher" SLOW_PID="$T/slow.pid" LOKI_BACKLOG_HEARTBEAT_S=1 LOKI_BACKLOG_STOP_GRACE_S=5 exec python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 1,2 --concurrency 1 > "$T/stop.out" 2>&1) & BPID=$!
for _ in $(seq 1 600); do grep -q '^backlog: 1 running' "$T/stop.out" 2>/dev/null && break; python3 -I -c 'import time; time.sleep(0.1)'; done
kill -TERM "$BPID" 2>/dev/null; wait "$BPID"; rc=$?
sed -n '/interrupted (signal/,$p' "$T/stop.out" | sed 's/^/    stop: /'
grep -Eq '^backlog: 1 running \(#1 [0-9]+s\), 1 queued, 0 finished, [0-9]+s elapsed$' "$T/stop.out" && ok "many: a heartbeat line names what still runs, what is queued and the time" || bad "many: no heartbeat line"
[ "$rc" -eq 130 ] && grep -Eq '^#1 +unmeasured +[0-9]+s +STOPPED: interrupted, PR local:///o\.git#loki/early; worktree kept at ' "$T/stop.out" && grep -Eq '^#2 +- +- +NOT STARTED: interrupted$' "$T/stop.out" \
    && grep -Eq '^Total: 0 done, 2 not done; 1 PR\(s\); cost \$0\.00 \(1 run\(s\) unmeasured, not counted as \$0\); time [0-9]+s$' "$T/stop.out" \
    && ok "many: an interrupted backlog exits 130 and still prints every row and the Total" || bad "many: interrupt: exit $rc: $(tail -4 "$T/stop.out" | tr '\n' ';')"
spid="$(cat "$T/slow.pid" 2>/dev/null)"
[ -n "$spid" ] && ! kill -0 "$spid" 2>/dev/null && ok "many: the interrupted child is stopped, not orphaned" || { bad "many: child ${spid:-unknown} still runs after the interrupt"; kill "$spid" 2>/dev/null; }
# a child that already exited before the signal keeps its real result: #1 exits VERIFIED with a PR, then #6 (still running)
# sends SIGTERM to backlog before backlog's next 0.2 s poll could reap #1
cat > "$T/race-launcher" <<'EOF'
#!/usr/bin/env bash
n="${1##*#}"
if [ "$n" = 1 ]; then
  printf 'Outcome:    VERIFIED\nPR:         local:///o.git#loki/race\nCost:       $0.25 (claude)\n'
  echo $$ > "$RACE_DIR/1.pid"; exit 0
fi
echo $$ > "$SLOW_PID"
for _ in $(seq 1 500); do
  p1="$(cat "$RACE_DIR/1.pid" 2>/dev/null)"
  if [ -n "$p1" ]; then st="$(ps -o stat= -p "$p1" 2>/dev/null)"; case "$st" in Z*|'') break ;; esac; fi
  sleep 0.01
done
kill -TERM "$PPID"
exec sleep 300
EOF
chmod +x "$T/race-launcher"; mkdir -p "$T/race"
(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/race-launcher" RACE_DIR="$T/race" SLOW_PID="$T/race.pid" LOKI_BACKLOG_HEARTBEAT_S=0 LOKI_BACKLOG_STOP_GRACE_S=5 \
    python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 1,6 --concurrency 2 > "$T/race.out" 2>&1); rc=$?
[ "$rc" -eq 130 ] && grep -Eq '^#1 +\$0\.25 +[0-9]+s +PR local:///o\.git#loki/race$' "$T/race.out" && grep -Eq '^#6 +unmeasured +[0-9]+s +STOPPED: interrupted; worktree kept at ' "$T/race.out" \
    && grep -Eq '^Total: 1 done, 1 not done; 1 PR\(s\); cost \$0\.25' "$T/race.out" \
    && ok "many: a child that finished before the interrupt keeps its real result; only the running one is STOPPED" || bad "many: race: exit $rc: $(sed -n '/^Summary:/,$p' "$T/race.out" | tr '\n' ';')"
rpid="$(cat "$T/race.pid" 2>/dev/null)"; [ -n "$rpid" ] && kill "$rpid" 2>/dev/null
# two backlog runs on one issue: the second one must not remove the first one's live worktree
mkdir -p "$T/hold"
cat > "$T/hold-launcher" <<'EOF'
#!/usr/bin/env bash
[ -e "$HOLD/started" ] && exit 0
echo keep > marker; touch "$HOLD/started"
for _ in $(seq 1 1200); do [ -e "$HOLD/go" ] && break; sleep 0.05; done
[ -f marker ] || exit 1
printf 'Outcome:    VERIFIED\n'
EOF
chmod +x "$T/hold-launcher"
(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/hold-launcher" HOLD="$T/hold" python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 6 > "$T/hold.out" 2>&1) & BPID=$!
for _ in $(seq 1 600); do [ -e "$T/hold/started" ] && break; sleep 0.1; done
second="$(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/hold-launcher" HOLD="$T/hold" python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 6 2>&1)"; rc2=$?
touch "$T/hold/go"; wait "$BPID"; rc=$?
[ "$rc2" -eq 1 ] && grep -q '^backlog: #6 FAILED: already running' <<< "$second" && [ "$rc" -eq 0 ] \
    && ok "many: a second run of a running issue says already running and leaves the first run's worktree" || bad "many: second run exit $rc2, first exit $rc: $(printf '%s\n' "$second" | tail -4 | tr '\n' ';')"
# a receipt copy that fails keeps the worktree
base_repo="$REPO"; mkrepo copyfail
mkdir -p "$REPO-backlog"; : > "$REPO-backlog/receipts"
cf="$(cd "$REPO" && LOKI_BACKLOG_LAUNCHER="$T/many-launcher" LAUNCH_LOG="$T/copyfail.log" python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 1 2>&1)"
[ -f "$REPO-backlog/issue-1/.loki/runs/r1/receipt.json" ] && grep -q '^backlog: #1 receipts could not be copied; worktree kept at ' <<< "$cf" \
    && ok "many: when the receipts cannot be copied the worktree is kept and the run says so" || bad "many: failed receipt copy: $(printf '%s\n' "$cf" | tail -6 | tr '\n' ';')"
REPO="$base_repo"
# the issue list is cut at 200 out loud, and --concurrency 0 is refused
mkdir -p "$T/bigbin"
cat > "$T/bigbin/gh" <<'EOF'
#!/usr/bin/env python3
import json, sys
n = int(sys.argv[sys.argv.index("--limit") + 1])
print(json.dumps([{"number": i, "title": "t", "labels": [], "body": ""} for i in range(1, min(n, 250) + 1)]))
EOF
chmod +x "$T/bigbin/gh"
big="$(cd "$REPO" && PATH="$T/bigbin:$PATH" LOKI_TRIAGE=0 python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --all --dry-run 2>&1)"
grep -q 'the issue list was cut: only 200' <<< "$big" && grep -q ', 200 issue(s)' <<< "$big" \
    && ok "many: more than 200 open issues: 200 are taken and the run says the list was cut" || bad "many: cut list not reported: $(printf '%s\n' "$big" | head -3 | tr '\n' ';')"
zc="$(cd "$REPO" && python3 -I "$ROOT/autonomy/lib/backlog.py" example/calc --issues 1 --concurrency 0 --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && has "many: --concurrency 0 is refused, not replaced by the default" "$zc" "--concurrency must be >= 1" || bad "many: --concurrency 0: exit $rc"
# two runs adding spend at once: neither amount is lost
mkdir -p "$T/ledger-home/.loki"
python3 -I -c 'import datetime,json,sys; json.dump({datetime.date.today().isoformat(): 0}, open(sys.argv[1], "w"))' "$T/ledger-home/.loki/backlog-spend.json"
slow_add='import sys,time,json; sys.path.insert(0, sys.argv[1]); import backlog
real = json.load
def slow(f):
    d = real(f); time.sleep(1); return d
json.load = slow
backlog.add_spend(1.0)'
HOME="$T/ledger-home" python3 -I -c "$slow_add" "$ROOT/autonomy/lib" & a1=$!
HOME="$T/ledger-home" python3 -I -c "$slow_add" "$ROOT/autonomy/lib" & a2=$!
wait "$a1"; wait "$a2"
total="$(HOME="$T/ledger-home" python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import backlog; print(backlog.spent_today())' "$ROOT/autonomy/lib")"
[ "$total" = "2.0" ] && ok "many: two runs adding spend at the same time both count" || bad "many: day ledger holds $total after two adds of 1.0"
# local bare origin: refused by default, accepted with LOKI_BACKLOG_LOCAL_ORIGIN=1, and only when origin really is a bare repo
git init -q --bare "$T/many-origin.git"
git -C "$REPO" remote set-url origin "$T/many-origin.git"
lo="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1 --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && has "many: a local bare origin is refused by default" "$lo" "this checkout's origin is 'unknown', not example/calc" || bad "many: local origin without the opt-in: exit $rc: $lo"
lo="$(cd "$REPO" && LOKI_BACKLOG_LOCAL_ORIGIN=1 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1 --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && has "many: LOKI_BACKLOG_LOCAL_ORIGIN=1 accepts a checkout whose origin is a local bare repository" "$lo" "backlog: #1 implement" || bad "many: local origin with the opt-in: exit $rc: $lo"
git -C "$REPO" remote set-url origin "$T/base"
lo="$(cd "$REPO" && LOKI_BACKLOG_LOCAL_ORIGIN=1 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1 --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && ok "many: the opt-in still refuses an origin that is not a bare repository" || bad "many: a non-bare local origin was accepted (exit $rc)"
for u in "file://$T/many-origin.git" "https://github.com/other/calc.git" "git@github.com:other/calc.git" "many-origin.git" "localhost:$T/many-origin.git"; do
    git -C "$REPO" remote set-url origin "$u"
    lo="$(cd "$REPO" && LOKI_BACKLOG_LOCAL_ORIGIN=1 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1 --dry-run 2>&1)"; rc=$?
    [ "$rc" -eq 2 ] && has "many: the opt-in refuses origin ${u%%"$T"*}... (only an absolute path to a bare repository is accepted)" "$lo" "not example/calc; cd into a checkout of example/calc" || bad "many: origin $u was accepted with the opt-in (exit $rc)"
done
git -C "$REPO" remote set-url origin https://github.com/example/calc.git
lo="$(cd "$REPO" && LOKI_BACKLOG_LOCAL_ORIGIN=1 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --issues 1 --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "many: with the opt-in a GitHub origin of the named repo still works as before" || bad "many: GitHub origin with the opt-in: exit $rc"

# 4b. Jira: list, triage and run a project's items from an offline Jira stand-in (no real credentials)
mkrepo jira
python3 -I "$FIX/triage/jira_server.py" "$T/jira.port" "$T/jira.req" & JPID=$!
trap 'kill "$JPID" 2>/dev/null; _min_cleanup' EXIT
for _ in $(seq 1 50); do [ -s "$T/jira.port" ] && break; python3 -I -c 'import time; time.sleep(0.1)'; done
export JIRA_BASE_URL="http://127.0.0.1:$(cat "$T/jira.port" 2>/dev/null)" JIRA_EMAIL=bot@example.invalid JIRA_API_TOKEN=fixture-token
jdry="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog jira:PROJ --all --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "jira dry run: exit 0" || { bad "jira dry run: exit $rc"; printf '%s\n' "$jdry" | tail -5 | sed 's/^/    | /'; }
grep -qF 'project = "PROJ" AND statusCategory != Done ORDER BY key ASC' "$T/jira.req" 2>/dev/null && ok "jira: listed the project's open items (JQL statusCategory != Done)" || bad "jira: no open-items search: $(head -2 "$T/jira.req" 2>/dev/null)"
grep -Eq '^backlog: PROJ-1 implement +Add multiply\(a, b\) to calc.ts \| concrete target' <<< "$jdry" && ok "jira: PROJ-1 (concrete, ADF body) triaged implement" || bad "jira: PROJ-1 not implement"
grep -Eq '^backlog: PROJ-2 spec +.+ \| (vague|ambiguous)' <<< "$jdry" && ok "jira: PROJ-2 (vague) triaged spec" || bad "jira: PROJ-2 not spec"
has "jira: PROJ-3 (epic label) is large and runs as one run" "$jdry" "backlog: PROJ-3 implement Calculator v2 umbrella | large (label epic); runs as one run, Jira and Linear items do not split yet"
has "jira dry run: summary counts" "$jdry" "dry run: 2 would run, 1 would get a drafted spec, 0 need a human; nothing launched"
jrun="$(cd "$REPO" && LAUNCH_LOG="$T/jira-launch.log" LINEAR_API_KEY=lin_other LOKI_LINEAR_TOKEN=l2 ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog jira:PROJ --all 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "jira run: exit 0" || { bad "jira run: exit $rc"; printf '%s\n' "$jrun" | tail -8 | sed 's/^/    | /'; }
jl="$(sed 's/ .*//' "$T/jira-launch.log" 2>/dev/null | sort | tr '\n' ' ')"
[ "$jl" = "jira:PROJ-1 jira:PROJ-3 " ] && ok "jira run: implement items launched as loki jira:PROJ-N (PROJ-1, PROJ-3)" || bad "jira run: launched: ${jl:-nothing}"
jline="$(printf '%s\n' "$jrun" | grep '^PROJ-2 ' | head -1)"; jf="$(printf '%s\n' "$jline" | sed -n 's/.*loki start --spec \([^ ]*\).*/\1/p')"
[ -n "$jf" ] && [ -f "$REPO/$jf" ] && ok "jira run: the vague PROJ-2 got a drafted spec and its run command" || bad "jira run: PROJ-2 has no drafted spec: $jline"
[ "$(sort "$T/jira-launch.log.env" 2>/dev/null | tr '\n' ';')" = "jira:PROJ-1 jira_token=set linear_key=;jira:PROJ-3 jira_token=set linear_key=;" ] \
    && ok "jira run: a Jira child keeps JIRA_API_TOKEN (intake, writeback) and never gets LINEAR_API_KEY" || bad "jira run: child tokens: $(tr '\n' ';' < "$T/jira-launch.log.env" 2>/dev/null)"
[ "$(grep -c 'jira_token= linear_key=$' "$T/launch.log.env" 2>/dev/null)" = 5 ] && ok "backlog run: GitHub children get no tracker token or alias (JIRA_TOKEN, LOKI_JIRA_TOKEN, LOKI_LINEAR_TOKEN)" || bad "backlog run: GitHub child tokens: $(tr '\n' ';' < "$T/launch.log.env" 2>/dev/null)"
printf '{"group":"g1","units":[{"id":"u1","items":["add a multiply(a, b) function to calc.ts"],"writeSet":["calc.ts"]}],"edges":[]}\n' > "$T/dag.json"
dagout="$(cd "$REPO" && LAUNCH_LOG="$T/dag-launch.log" JIRA_API_TOKEN=x JIRA_TOKEN=x LOKI_JIRA_TOKEN=x LINEAR_API_KEY=x LOKI_LINEAR_TOKEN=x ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog example/calc --dag "$T/dag.json" 2>&1)"
[ "$(cat "$T/dag-launch.log.env" 2>/dev/null)" = "add a multiply(a, b) function to calc.ts jira_token= linear_key=" ] && ok "backlog --dag: a unit child gets no tracker token or alias" || bad "backlog --dag: unit child tokens: $(cat "$T/dag-launch.log.env" 2>/dev/null) $(printf '%s\n' "$dagout" | tail -2)"
jlow="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog jira:proj --all --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && grep -q '^backlog: jira:PROJ concurrency' <<< "$jlow" && grep -q '^backlog: PROJ-1 implement' <<< "$jlow" \
    && ok "jira: lowercase jira:proj is the PROJ project" || bad "jira: jira:proj gave exit $rc: $(printf '%s\n' "$jlow" | tail -1)"
jbad="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog jira:PROJ --label badkey 2>&1)"; rc=$?
[ "$rc" -eq 1 ] && has "jira: an item key that is not PROJ-<number> is refused before any path uses it" "$jbad" 'unexpected issue key "../PROJ-9"' || bad "jira: bad key accepted (exit $rc): $(printf '%s\n' "$jbad" | tail -1)"
[ -z "$(find "$T" -name '*PROJ-9*' 2>/dev/null)" ] && ok "jira: no worktree, branch dir or log made for the bad key" || bad "jira: a path was made for the bad key: $(find "$T" -name '*PROJ-9*' | head -1)"
jsel="$(cd "$REPO" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog jira:PROJ --issues 1 --dry-run 2>&1)"
grep -qF 'key in (PROJ-1) ORDER BY key ASC' "$T/jira.req" 2>/dev/null && ok "jira --issues 1: asks for exactly PROJ-1" || bad "jira --issues 1: wrong search: $(tail -1 "$T/jira.req" 2>/dev/null)"
kill "$JPID" 2>/dev/null; wait "$JPID" 2>/dev/null; trap _min_cleanup EXIT
unset JIRA_BASE_URL JIRA_EMAIL JIRA_API_TOKEN

# 4c. Linear: the listing asks for one team's open items; its items triage the same way (fetch injected, offline)
LIN="$(ROOT="$ROOT" FIXTURE="$FIX/triage/linear-issues.json" bun --no-env-file --config=/dev/null -e '
const r = process.env.ROOT + "/loki-ts/src/";
const { listTrackerIssues, parseTrackerProject } = await import(r + "features/tracker_intake.ts");
const { triageItem } = await import(r + "features/triage.ts");
let seen = {};
const f = async (url, init) => { seen = { url, auth: init.headers.Authorization, vars: JSON.parse(init.body).variables }; return new Response(await Bun.file(process.env.FIXTURE).text(), { status: 200 }); };
const items = await listTrackerIssues(parseTrackerProject("linear:eng"), {}, f, { LINEAR_API_KEY: "lin_fixture" });
console.log("request " + seen.url + " auth=" + seen.auth + " filter=" + JSON.stringify(seen.vars.filter));
for (const i of items) { const t = triageItem({ title: i.title, body: i.body, labels: i.labels, split: false }); console.log(i.key + " " + t.class + " | " + t.reason); }' 2>&1)"
printf '%s\n' "$LIN" | sed 's/^/    linear: /'
has "linear: lists one team's open items" "$LIN" 'request https://api.linear.app/graphql auth=lin_fixture filter={"team":{"key":{"eq":"ENG"}},"state":{"type":{"nin":["completed","canceled"]}}}'
[ "$(printf '%s\n' "$LIN" | grep -E '^ENG-[0-9]+ ' | cut -d' ' -f1-2 | tr '\n' ' ')" = "ENG-4 implement ENG-5 spec ENG-7 implement " ] && ok "linear: items ordered by number and triaged (ENG-4 implement, ENG-5 spec, ENG-7 implement)" || bad "linear: triage gave: $(printf '%s\n' "$LIN" | grep -E '^ENG-' | tr '\n' ';')"
grep -q '^ENG-7 implement | large (structure: 4 solution part(s), 4 acceptance criteria); runs as one run, Jira and Linear items do not split yet$' <<< "$LIN" \
    && ok "linear: the multi-part ENG-7 is large by the same rule and runs as one run" || bad "linear: ENG-7 not large by structure"
lnokey="$(cd "$REPO" && env -u LINEAR_API_KEY ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" backlog linear:ENG --all --dry-run 2>&1)"; rc=$?
[ "$rc" -eq 1 ] && has "linear backlog without LINEAR_API_KEY: exit 1 naming the variable" "$lnokey" "LINEAR_API_KEY is not set" || bad "linear backlog without LINEAR_API_KEY: exit $rc: $lnokey"

# 5. direct runs through the engine (stub provider, headless): triage records, never stops
goal() { # goal <repo-name> <text> -> OUT, RC, REPO
    mkrepo "$1"; git -C "$REPO" remote remove origin
    OUT="$(cd "$REPO" && E2E_STUB_MODE=done E2E_STUB_TEST_EDIT=update E2E_STUB_LOG="$T/stub-$1.log" LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$2" </dev/null 2>&1)"; RC=$?
}
receipt_key() { python3 -I -c 'import glob,json,sys; r=[json.load(open(f)) for f in glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")]; print(json.dumps(r[0].get("triage")) if r else "NO_RECEIPT")' "$1"; }
receipt_class() { python3 -I -c 'import glob,json,sys; r=[json.load(open(f)) for f in glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")]; t=(r[0].get("triage") or {}) if r else {}; print("%s:%s" % (t.get("class"), "reason" if t.get("reason") else "noreason") if r else "NO_RECEIPT")' "$1"; }
direct() { # direct <name> <class> <goal>: the direct run must not stop, must implement, and must record the class
    goal "$1" "$3"
    [ "$RC" -eq 6 ] && grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$OUT" && ok "direct $2 goal: runs to its end, not stopped by triage, and a change that adds a function the goal never names is NOT PROVEN by its own test (exit 6)" || { bad "direct $2 goal: exit $RC, want 6 and NOT PROVEN"; printf '%s\n' "$OUT" | grep -E '^(Outcome|Reason)' | sed 's/^/    | /'; }
    grep -q implement "$T/stub-$1.log" 2>/dev/null && ok "direct $2 goal: the implement session ran" || bad "direct $2 goal: no implement session"
    [ -z "$(find "$REPO/.loki/specs" -name '*.md' 2>/dev/null)" ] && ok "direct $2 goal: no spec drafted" || bad "direct $2 goal: drafted a spec"
    [ "$(receipt_class "$REPO")" = "$2:reason" ] && ok "direct $2 goal: receipt carries triage class $2 with a reason" || bad "direct $2 goal: receipt triage is $(receipt_class "$REPO")"
}
direct amb spec "Make the calc module fast and robust somehow. TBD which functions. Maybe add caching or something?"
direct hum human "Rotate the production API key somehow, TBD. Maybe whatever works? Should it be weekly or monthly?"
LOKI_TRIAGE_CLASS=implement LOKI_TRIAGE_REASON="concrete target (call)" goal child "add a multiply(a, b) function to calc.ts"
[ "$RC" -eq 0 ] && [ "$(receipt_key "$REPO")" = '{"class": "implement", "reason": "concrete target (call)"}' ] && ok "backlog child: class and reason sealed in the receipt" || bad "backlog child: receipt triage is $(receipt_key "$REPO") (exit $RC)"
grep -q '"triage":{"class":"implement"' "$REPO"/.loki/runs/*/events.jsonl 2>/dev/null && ok "backlog child: class recorded in the run events" || bad "backlog child: no triage in events.jsonl"
goal clear "add a multiply(a, b) function to calc.ts"
[ "$RC" -eq 0 ] && [ "$(receipt_key "$REPO")" = "null" ] && ok "clear goal: runs as before, no triage key in the receipt" || bad "clear goal: exit $RC, receipt triage $(receipt_key "$REPO")"

finish
