#!/usr/bin/env bash
# Learn from runs on the stub provider (tests/min/fixtures/e2e/bin/claude): the real bin/loki -> committed Bun bundle ->
# engine10, several runs in ONE throwaway repo so each run reads what the earlier ones wrote to
# .loki/memory/semantic/pr-lessons.json (util/pr_lessons.ts learnFromRun, retrieveLessons, formatRunLessons).
# Asserts:
#   learn:     run 1 (wrong multiply(), a fix round that changes nothing, a deleted assertion in the pre-existing calc.test.ts)
#              ends STALLED and writes a check-failed lesson whose sub-lesson carries the first error line and run 1's
#              id, plus an edited-existing-test lesson naming calc.test.ts.
#   related:   run 2 on a related task gets those lessons (LOKI_PR_LESSONS=1), one imperative line each led by
#              the file it is about, no run ids, and <runDir>/lessons-injected.json records the ids and bytes.
#   merge:     run 2 repeats both mistakes (then its fix round turns the check green); each class stays ONE lesson
#              with two sub-lessons, the check-failed one records the fix-round change, and run 2 is marked
#              recurred.
#   unrelated: run 3 on an unrelated task gets no run-lessons block.
#   cap:       with 12 long seeded lessons, `loki memory brief` keeps the run-lessons block within 400 bytes.
#   precise:   a stage-time-limit or out-of-scope lesson on the task's file is never injected; a check-failed lesson on
#              another file is never injected however many words it shares; a receipt fact never reaches a brief;
#              a spec conflict is injected by the symbols its reason names, never by its fixed boilerplate (review
#              probe); with LOKI_PR_LESSONS unset (the default) nothing is injected.
#   stop:      a check that blocked the session stop (runner/stop_checks.ts) is written, redacted and tagged with its run
#              id, to .loki/state/stop-blocks.jsonl and becomes a check-failed lesson at that run's end; only that run's
#              lines are consumed (another run's stay, stale ones go), LOKI_RUN_LESSONS=0 and a cancel still consume
#              them, nothing is written with recording off, and the file is size-capped.
#   list:      `loki memory lessons` shows the category and sub-lessons.
#   store:     the store subcommands of `loki memory` run in TypeScript on the files on disk; the removed ones exit 2; with no engine they say so.
# Reuse past runs (same store, util/pr_lessons.ts knownVerdict, replayKnownVerdict, workedExampleFor):
#   replay:    receipt.json carries loki_version; an identical rerun of a SPEC_CONFLICT task exits 4 in under 10s with
#              0 sessions and no new run, prints the prior run id, its reason, `loki answer` and --fresh, and records a
#              run.replayed event; --fresh, a changed task and a changed base sha each run the full pipeline.
#   unit:      split history (SC, SC, AS, SC) never replays; ALREADY_SATISFIED replays (exit 0) only after 2 unanimous
#              runs; NOT PROVEN, FAILED, an altered receipt and a changed task, base, loki_version or provider never replay;
#              a 40-file VERIFIED run's exemplar stays within 2048 bytes.
#   example:   a near-duplicate task (>= 3 shared identifier keywords AND Jaccard >= 0.5) gets exactly one worked-example
#              block within 1200 bytes and the exemplar's files in Relevant files (brief bytes with and without printed);
#              fewer shared keywords, or many shared but a low Jaccard, gets none.
#   org:       what is known across repositories reaches the implement brief of a run on a connected repository (callers, decisions), its size is in the
#              run's record, LOKI_KNOWLEDGE=0 turns it off, nothing connected writes nothing, and a broken index leaves the run as it was.
#   weakened:  a run whose existing test lost an assertion is NOT PROVEN and writes the edited-existing-test lesson; the next
#              related run carries it in its brief and its use tag is marked recurred.
#   setup:     (repo card, e10ext/repomemory.ts) a setup stored from a run whose change fixed something the setup needs: on the
#              clean base Loki's own run of it stops; the one small edit that gets it through is found by trying each stored
#              one-file edit alone, the tree is left exactly as it was, and the brief carries the checked fact and the patch
#              file. A test edit, a large edit and a credential are never stored as an edit; the committed card never
#              carries one. A checkout that already has the fix passes with no trial; two edits that only work together give
#              no patch; LOKI_REPO_CARD=0 runs nothing. No services: the setup is plain bash.
#   default:   with neither LOKI_PR_LESSONS nor LOKI_WORKED_EXAMPLE set (the default, rule 6), the same similar task gets
#              no worked example and no run-lessons block, and the run still records its lesson. Every other leg opts in.
#   loop:      (loki improve loop, metrics/improve_loop.ts) the driver tests/min/fixtures/improve/loop.ts holds C1 to C18 on fixture runs (propose,
#              count, step cost, modes, keep and roll back, the text, the brief, advice only, history, never breaks a run, secrets) in its own
#              HOME. Then on real stub runs with LOKI_PR_LESSONS unset: with nobody starting it, the run ends make the ledger and apply nothing;
#              `loki improve loop` shows the one lesson from two failed runs on two tasks; a watched lesson is recorded as observe and never shown;
#              each run end steps the loop by itself (ready after two matched runs); `promote` puts it on trial; the next brief carries that one
#              line, records it as applied, and the run end counts it in the trial tally.
#   recall, compare-lessons, replace, expire, label: at their own headings below (is the right lesson picked, the with and without arms, what a person said with a yes,
#              and that no lesson changes a label).
#   approval:  (R3, LOKI_PR_LESSONS_APPROVAL default on) a lesson `memory learn` stores from a merged PR is proposed, bound to its text by
#              sha256; a human comment worth keeping carries a proposed AGENTS.md line (one marker, its own) or, for "do not use `x`" on
#              a file, a .loki-checklist.json item (escaped forbid_added, `**/*.<ext>`, the lesson id), never for "do not remove `x`"; LGTM and a bot
#              comment carry none.
#              Runs read a lesson stored before (no approval field) as before and a proposed one only once approved: `loki lessons
#              approve` (an unknown id is refused, an edited text is held until approved again) or the base commit's guidance holding
#              it (the applied edit uncommitted, or an older base, approves nothing; `apply` twice writes once; an invalid checklist is
#              refused, never overwritten). lessons-injected.json counts held lessons. LOKI_PR_LESSONS_APPROVAL=0 is today's behaviour.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   W1. pr_lessons.ts learnFromRun: skip the edited-existing-test add (the weakened legs find no lesson and no injected line).
#   W2. pr_lessons.ts runLessonLine: render the edited-existing-test line as the old "do not edit" wording (the weakened brief leg fails).
#   1. loki-ts/src/util/pr_lessons.ts learnFromRun: hash the run id into the lesson id (a repeat duplicates the class).
#   2. loki-ts/src/util/pr_lessons.ts retrieveLessons: score a run lesson `runScore(...) || 1` (an unrelated run gets them).
#   3. pr_lessons.ts REPLAY_MIN: ALREADY_SATISFIED 1 instead of 2 (one success replays).
#   4. pr_lessons.ts replayKnownVerdict: ignore o.fresh (--fresh replays).
#   5. pr_lessons.ts workedExampleFor: require 1 shared keyword instead of EXAMPLE_MIN_SHARED (an unrelated task gets one).
#   6. pr_lessons.ts exampleFiles: return [] (the exemplar's files never reach Relevant files).
#   7. pr_lessons.ts lessonsInjected/workedExampleInjected: return true (the default legs get lessons and an example).
#   8. pr_lessons.ts runScore: drop the RECURRING category check (the stage-time-limit lesson is injected).
#   9. pr_lessons.ts runScore: return the shared-word score without a file overlap (the other-file lesson is injected).
#  10. pr_lessons.ts retrieveLessons: drop `l.kind !== "receipt"` (the receipt fact reaches the brief).
#  11. pr_lessons.ts RUN_LESSON_CAP: 1200 (the 400-byte cap check fails).
#  12. runner/stop_checks.ts createStopChecksHook: drop the recordStopBlock call (no stop lesson); drop its maskOutbound (told false);
#      stopGate hands the same hook to every other provider (agent_adapter.ts runTurn).
#  13. pr_lessons.ts workedExampleFor: drop the EXAMPLE_MIN_JACCARD test (the low-Jaccard task gets an example).
#  14. pr_lessons.ts runScore: score a spec conflict on its fixed text plus its reasons (the boilerplate probe gets it).
#  15. pr_lessons.ts takeStopBlocks: take every line, not only this run's (another run's line is consumed).
#  16. implement.ts: drop orgKnowledgeBlock from repoMap (org-inject).
#  17. knowledge.ts orgKnowledgeBlock: ignore knowledgeOn (org-off).
#  R3-1. pr_lessons.ts readForRuns: return true (approval-held fails).
#  R3-2. pr_lessons.ts approvedOnBase: read the working-tree file instead of git show <base>:<file> (approval-base uncommitted fails).
#  R3-3. pr_lessons.ts readForRuns: drop the text_sha256 comparison (approval-edited fails).
#  R3-4. pr_lessons.ts learnFromPr: never attach the approval field (approval-learn fails).
#  R3-5. pr_lessons.ts approvalOn: default off (approval-learn and approval-held fail).
#  R3-6. pr_lessons.ts proposalFor: forbid_added without escapeRegex (approval-learn checklist item fails).
#  R3-7. cli.ts: drop the `lessons` case (approval-cli fails).
#  R3-8. pr_lessons.ts guideText: keep "loki-lesson:" in the text (approval-marker fails).
#  R3-9. pr_lessons.ts FORBID_RE: put `remove` back in the leading words (approval-negated fails: it proposes forbidding validateInput).
#  R3-10. pr_lessons.ts FORBID_RE: put `leave|leaving|keep` back in the leading words (approval-negated fails: "do not leave/keep `validateInput`" proposes forbidding it).
#  L1. (loop) improve_loop.ts proposals: drop the distinct-task test (C1 same task five times fails).
#  L3. (loop) improve_loop.ts transitions: let observe mode move ready to trial by itself (C3 observe fails).
#  L4. (loop) improve_loop.ts holdsUp: drop the came-back-less-often test (C4 rolled back legs fail).
#  L4b. (loop) improve_loop.ts holdsUp: ignore the pull request results (C12 and C14 fail).
#  L5. (loop) improve_loop.ts liveLessonCandidates: ignore mode off (C3 off fails).
#  L8. (loop) improve_loop.ts transitions: let an advice candidate become ready (C6 fails).
#  L12. (loop) pr_lessons.ts loopLessons and improve_loop.ts liveLessonCandidates: drop the guards (C9 a throwing loop fails).
#  L15. (loop) pr_lessons.ts lessonsForBrief: call recordUse for an observe match (C5 observe fails).
#  L16. (loop) pr_lessons.ts retrieve: step the loop from the brief path (C2b no loop.json fails).
#  L17. (loop) improve_loop.ts usable: ignore a wrong mark (C1 marked wrong fails).
# LOKI_TS_ENTRY set before running is honoured so the legs can run against loki-ts/src/cli.ts before a dist rebuild.
_ENTRY_IN="${LOKI_TS_ENTRY:-}"

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: learn from runs on the stub provider"

FIX="$ROOT/tests/min/fixtures/e2e"
export LOKI_TS_ENTRY="${_ENTRY_IN:-$ROOT/loki-ts/dist/loki.js}"
unset LOKI_NO_PR_LESSONS
export LOKI_PR_LESSONS=1 LOKI_WORKED_EXAMPLE=1 # lesson injection is opt-in; these legs test it on, the default legs unset both
export LOKI_E10_COVERAGE_RESUME=0 # the coverage turn (default on) is a second implement brief; these legs count briefs and sessions, scope-and-fix owns the coverage legs
UNSET=()
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 120)

new_repo() {
    REPO="$1"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
}
# The notes file of $REPO, asked at the time of use: it lives in the repository's own store (util/pr_lessons.ts lessonsPath).
lessons_file() { bun -e 'const L = await import(process.argv[1]); process.stdout.write(L.lessonsPath(process.argv[2]))' "$ROOT/loki-ts/src/util/pr_lessons.ts" "$REPO"; }

# run_engine <n> <task> <env assignments...> -> RC, OUT, RID, PROMPTS (all prompts the stub classed as implement), ITERS. Extra loki args: XARGS array.
run_engine() {
    local n="$1" task="$2"; shift 2
    PROMPTS="$T/prompt$n"; ITERS="$T/iters$n.log"; : > "$ITERS"
    git -C "$REPO" checkout -q -- . 2>/dev/null; git -C "$REPO" clean -qfd -e .loki 2>/dev/null
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY ${UNSET[@]+"${UNSET[@]}"} \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" LOKI_NO_COMPLETIONS=1 \
        E2E_STUB_PROMPT_LOG="$PROMPTS" E2E_STUB_ITER_LOG="$ITERS" LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
        "$@" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$task" --no-pr ${XARGS[@]+"${XARGS[@]}"} 2>&1)"
    RC=$?
    RID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
}
outcome() { printf '%s\n' "$OUT" | outcome_of; }
# The signed verdict: a NOT PROVEN whose only holds are items for a person prints TESTED on the console (hold_labels.ts).
verdict() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["verdict"])' "$REPO/.loki/runs/$RID/receipt.json" 2>/dev/null; }
dump() { printf '%s\n' "$OUT" | tail -15 | sed 's/^/    | /'; }
# lq <python expression over L (the run lessons list)>
lq() {
    python3 -I -c 'import json,sys
L=[l for l in json.load(open(sys.argv[1]))["lessons"] if l.get("kind")=="run"]
print(eval(sys.argv[2]))' "$(lessons_file)" "$1" 2>/dev/null
}
# block <file>: the run-lessons block of the first implement brief in the file, empty when there is none
block() {
    [ -f "$1" ] || return 0
    python3 -I -c 'import sys
s=open(sys.argv[1]).read(); a=s.find("\n\nLessons from earlier runs here"); b=s.find("</untrusted-run-lessons>\n", a)
print(s[a:b+len("</untrusted-run-lessons>\n")] if a>=0 and b>=0 else "", end="")' "$1"
}
impl_bytes() { awk '$1=="implement"{print $3; exit}' "$ITERS"; }

# Baseline: run 2's exact task and stub behaviour in a repo with no history, for the before byte count.
new_repo "$T/repo0"
run_engine 0 "add a divide(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=fixit E2E_STUB_TEST_EDIT=delete
BEFORE="$(impl_bytes)"

# Run 1: fails in a specific way.
new_repo "$T/repo"
run_engine 1 "add a multiply(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress E2E_STUB_TEST_EDIT=delete
RID1="$RID"
[ "$(outcome)" = "STALLED" ] && ok "learn: run 1 ends STALLED" || { bad "learn: run 1 outcome is '$(outcome)', not STALLED"; dump; }
[ -z "$(block "$PROMPTS.implement0")" ] && ok "learn: run 1 brief had no run lessons (nothing learned yet)" || bad "learn: run 1 brief already carried run lessons"
cf="$(lq '[l for l in L if l["category"]=="check-failed"]')"
has "learn: a check-failed lesson was written" "$cf" "'category': 'check-failed'"
has "learn: its sub-lesson carries the first error line" "$cf" "first error: "
has "learn: its sub-lesson carries run 1's id" "$cf" "'run_id': '$RID1'"
has "learn: the lesson names the failing test file" "$cf" "calc.test.ts"
et="$(lq '[l for l in L if l["category"]=="edited-existing-test"]')"
has "learn: an edited-existing-test lesson was written" "$et" "weakened calc.test.ts"
echo "    run 1 ($RID1): $(lq 'len(L)') run lessons: $(lq '", ".join(l["category"]+" x"+str(l["seen"]) for l in L)')"

# Run 2: a related task reads them, then repeats both mistakes (its fix round turns the check green).
run_engine 2 "add a divide(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=fixit E2E_STUB_TEST_EDIT=delete
RID2="$RID"; B2="$(block "$PROMPTS.implement0")"
printf '%s\n' "$B2" | sed 's/^/    | /'
has "related: run 2 brief carries the run-lessons block" "$B2" "<untrusted-run-lessons>"
has "related: run 2 brief carries the check-failed lesson as one imperative line" "$B2" "pass; it failed last run"
case "$B2" in *"run $RID1"*) bad "related: run 2 brief still carries run ids" ;; *) ok "related: no run ids in the block" ;; esac
nonline="$(printf '%s\n' "$B2" | sed '1,4d;$d' | grep -vc '^- ')"
[ "$nonline" = "0" ] && ok "related: every lesson is one line starting with '- '" || bad "related: $nonline body lines are not one-line lessons"
inj="$REPO/.loki/runs/$RID2/lessons-injected.json"
injb="$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["run_bytes"], len(d["run_ids"]))' "$inj" 2>/dev/null)"
[ "${injb%% *}" = "$(block "$PROMPTS.implement0" | wc -c | tr -d ' ')" ] && [ "${injb#* }" -ge 2 ] && ok "related: lessons-injected.json records $injb (run-lesson bytes, ids) matching the brief" || bad "related: lessons-injected.json '$injb' vs block $(block "$PROMPTS.implement0" | wc -c | tr -d ' ') bytes"
echo "    run 2 ($RID2): implement brief $(impl_bytes) bytes (same task with no history: $BEFORE bytes), run-lessons block $(block "$PROMPTS.implement0" | wc -c | tr -d ' ') bytes"
[ "$(block "$PROMPTS.implement0" | wc -c)" -le 400 ] && ok "cap: run 2's injected run-lessons block is within 400 bytes" || bad "cap: run 2's run-lessons block is over 400 bytes"
[ "$(outcome)" = "NOT_PROVEN" ] && ok "merge: run 2 ends NOT PROVEN after its fix round (its weakened test caps it)" || { bad "merge: run 2 outcome is '$(outcome)', not NOT PROVEN"; dump; }
[ "$(lq 'sum(1 for l in L if l["category"]=="edited-existing-test")')" = "1" ] && ok "merge: one edited-existing-test lesson, not a duplicate" || bad "merge: edited-existing-test lessons: $(lq 'sum(1 for l in L if l["category"]=="edited-existing-test")')"
[ "$(lq '[len(l["subs"]) for l in L if l["category"]=="edited-existing-test"]')" = "[2]" ] && ok "merge: it holds two sub-lessons (runs 1 and 2)" || bad "merge: sub-lessons: $(lq '[len(l["subs"]) for l in L if l["category"]=="edited-existing-test"]')"
CF='[l for l in L if l["category"]=="check-failed" and "calc.test.ts" in l["text"]]'
[ "$(lq "[len(l['subs']) for l in $CF]")" = "[2]" ] && ok "merge: one check-failed lesson for the repeated calc.test.ts failure, two sub-lessons" || bad "merge: calc.test.ts check-failed lessons and their sub counts: $(lq "[len(l['subs']) for l in $CF]")"
has "merge: the check-failed lesson records the fix-round change that turned it green" "$(lq "[s['text'] for l in $CF for s in l['subs']]")" "a fix round turned it green by changing calc.ts (+1 -1)"
has "merge: recurred flag set" "$(lq '[u.get("recurred") for l in L for u in l["uses"] if u["run_id"]=="'"$RID2"'"]')" "True"

# Run 3: an unrelated task gets nothing.
run_engine 3 "document the install steps in README.md" E2E_STUB_MODE=done
[ -z "$(block "$PROMPTS.implement0")" ] && ok "unrelated: run 3 brief has no run-lessons block" || bad "unrelated: run 3 brief carries run lessons: $(block "$PROMPTS.implement0" | head -3)"
grep -q "untrusted-run-lessons" "$PROMPTS.implement0" 2>/dev/null && bad "unrelated: the fence tag appears in run 3's prompts" || ok "unrelated: no run-lessons fence anywhere in run 3's prompts"
echo "    run 3 ($RID): implement brief $(impl_bytes) bytes"

# Cap: many long lessons, one block within the cap.
python3 -I -c 'import json,sys
p=sys.argv[1]; j=json.load(open(p))
for i in range(12):
    j["lessons"].append({"id":"run-seed%02d"%i,"kind":"run","category":"check-failed","text":"Check test:calc.test.ts failed: "+("long error text "*20),
      "source":{"pr":"run:seed","pr_url":"","comment_url":"","kind":"run","author":"loki"},"learned_at":"2026-01-01T00:00:00Z","uses":[],
      "subs":[{"run_id":"seed-%d-%d"%(i,k),"text":"first error: "+("x"*300),"files":["calc.ts"],"at":"2026-01-01T00:00:00Z"} for k in range(5)],
      "seen":5,"files":["calc.ts","calc.test.ts"],"terms":["multiply","calc"]})
json.dump(j,open(p,"w"))' "$(lessons_file)"
(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "add a modulo(a, b) function to calc.ts" > "$T/cap.txt" 2>&1)
# `memory brief` trims the leading blank lines, so the two the brief carries are added back before counting.
capblk="$(python3 -I -c 'import sys
s=open(sys.argv[1]).read(); a=s.find("Lessons from earlier runs here"); t="</untrusted-run-lessons>\n"; b=s.find(t, a)
print(len(("\n\n"+s[a:b+len(t)]).encode()) if a>=0 and b>=0 else -1)' "$T/cap.txt")"
if [ "$capblk" -gt 0 ] && [ "$capblk" -le 400 ]; then ok "cap: run-lessons block is $capblk bytes with $(lq 'len(L)') run lessons stored (cap 400)"; else bad "cap: run-lessons block is $capblk bytes (want 1..400)"; fi

# Precise: only a recurring class on a file this run will touch reaches the brief; receipts never do.
python3 -I -c 'import json,sys
p=sys.argv[1]; j=json.load(open(p)); j["lessons"]=[l for l in j["lessons"] if not l["id"].startswith("run-seed")]
src={"pr":"run:seed","pr_url":"","comment_url":"","kind":"run","author":"loki"}
def run(i,cat,text,files,sub="first error: boom"): return {"id":i,"kind":"run","category":cat,"text":text,"source":src,"learned_at":"2026-01-01T00:00:00Z","uses":[],"subs":[{"run_id":"seed","text":sub,"files":files,"at":"2026-01-01T00:00:00Z"}],"seen":1,"files":files,"terms":[]}
j["lessons"]+= [run("run-plant-limit","stage-time-limit","The implement stage hit its time limit; PLANTLIMIT",["power.ts"]),
  run("run-plant-scope","out-of-scope-edit","Edits outside the stated scope were flagged; PLANTSCOPE",["power.ts"]),
  run("run-plant-other","check-failed","Check bun:other.test.ts failed: power exponent calc modulo PLANTOTHER",["other.ts","other.test.ts"]),
  run("run-plant-spec","spec-conflict","A run here stopped on a spec conflict; check the requirement against the existing tests before editing",[],"reason: squareRoot of negativeInput must throw RangeError PLANTSPEC"),
  {"id":"rcp-plant","kind":"receipt","text":"Run e10-x sealed VERIFIED: add power(a, b) to power.ts PLANTRECEIPT","source":{"pr":"run:x","pr_url":"","comment_url":"","kind":"receipt","author":"loki"},"learned_at":"2026-01-01T00:00:00Z","uses":[],"justified_by":{"run_id":"e10-x","receipt_sha256":None,"verdict":"unverified"}}]
json.dump(j,open(p,"w"))' "$(lessons_file)"
pb="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "add a power(base, exponent) function to power.ts" 2>&1)"
case "$pb" in *boom*|*PLANTLIMIT*|*PLANTSCOPE*) bad "precise: a stage-time-limit or out-of-scope lesson reached the brief" ;; *) ok "precise: stage-time-limit and out-of-scope lessons on the task's own file are not injected" ;; esac
case "$pb" in *PLANTOTHER*) bad "precise: a check-failed lesson on another file reached the brief" ;; *) ok "precise: a check-failed lesson on another file is not injected despite shared words" ;; esac
case "$pb" in *PLANTRECEIPT*) bad "precise: a receipt fact reached the brief" ;; *) ok "precise: a receipt fact never reaches the brief" ;; esac
sb="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "make squareRoot reject negativeInput values" 2>&1)"
has "precise: a spec conflict is injected by the symbols its reason names" "$sb" "a run stopped on a spec conflict (squareRoot of negativeInput"
# Review probe: the spec-conflict lesson's fixed sentence shares "check", "requirement", "existing", "tests", "before", "editing"
# with this unrelated task; only its recorded reason may count, so it must not be injected.
qb="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "check the requirement against the existing tests before editing the changelog" 2>&1)"
case "$qb" in *PLANTSPEC*|*"spec conflict"*) bad "precise: a spec conflict matched an unrelated task on its boilerplate words" ;; *) ok "precise: a spec conflict never matches on its fixed boilerplate text" ;; esac
ob="$(cd "$REPO" && env -u LOKI_PR_LESSONS LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "add a modulo(a, b) function to calc.ts" 2>&1)"
case "$ob" in *untrusted-run-lessons*) bad "default: run lessons injected with LOKI_PR_LESSONS unset" ;; *) ok "default: no run lessons with LOKI_PR_LESSONS unset, though related lessons exist" ;; esac

# Stop: a blocked stop is recorded by the real hook under its run id, redacted, and learned at that run's end only; another
# run's recent line survives, a stale one is dropped, LOKI_RUN_LESSONS=0 and a cancelled run still consume their lines, the size is capped.
S="$(cd "$ROOT/loki-ts" && SRC="$ROOT/loki-ts/src" SD="$T/stop" bun -e '
const src = process.env.SRC, d = process.env.SD, fs = await import("node:fs"), { join } = await import("node:path");
fs.mkdirSync(d, { recursive: true });
const SC = await import(src + "/runner/stop_checks.ts"), L = await import(src + "/util/pr_lessons.ts");
const p = SC.stopBlocksPath(d), lines = () => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : []);
fs.mkdirSync(join(d, ".loki", "state"), { recursive: true });
fs.writeFileSync(p, [{ at: "2000-01-01T00:00:00.000Z", run_id: "e10-dead", name: "pytest:tests/stale_test.py", first_error: "STALE" },
  { at: new Date().toISOString(), run_id: "e10-other", name: "pytest:tests/other_test.py", first_error: "OTHERRUN" }].map((o) => JSON.stringify(o)).join("\n") + "\n");
process.env.LOKI_E10_RUN_ID = "e10-stop-1";
const hook = SC.createStopChecksHook({ checks: [{ cwd: d, cmd: "sh", args: ["-c", "echo FAILED tests/test_conventions.py::test_registered - AssertionError: key AKIAABCDEFGHIJKLMNOP; exit 1"], name: "pytest:tests/test_conventions.py" }], rounds: 1, budgetS: 20, repoDir: d, baseSha: "HEAD" });
const r = await hook({}, undefined, {});
console.log("stop decision", r.decision ?? "none", "| file lines", lines().length, "| redacted", !fs.readFileSync(p, "utf8").includes("AKIAABCDEFGHIJKLMNOP"), "| told", String(r.reason).includes("key [REDACTED:AWS_KEY]") && !String(r.reason).includes("AKIAABCDEFGHIJKLMNOP"));
L.learnFromRun(d, "e10-stop-1", [{ type: "run.started", stage: null, data: {}, ts: new Date().toISOString() }], "VERIFIED");
const ls = L.loadLessons(d).filter((l) => l.kind === "run");
console.log("stop lessons", JSON.stringify(ls.map((l) => [l.category, l.text, l.subs.map((s) => s.text), l.files])));
console.log("stop left", JSON.stringify(lines().map((x) => JSON.parse(x).run_id)), "| learned other or stale", ls.some((l) => /STALE|OTHERRUN/.test(JSON.stringify(l))));
process.env.LOKI_E10_RUN_ID = "e10-off"; SC.recordStopBlock(d, "pytest:tests/a_test.py", "x", { LOKI_E10_RUN_ID: "e10-off" });
process.env.LOKI_RUN_LESSONS = "0"; L.learnFromRun(d, "e10-off", [], "FAILED"); delete process.env.LOKI_RUN_LESSONS;
SC.recordStopBlock(d, "pytest:tests/a_test.py", "x", { LOKI_E10_RUN_ID: "e10-cancel" }); L.takeStopBlocks(d, "e10-cancel");
console.log("stop after off and cancel", JSON.stringify(lines().map((x) => JSON.parse(x).run_id)));
SC.recordStopBlock(d, "pytest:tests/a_test.py", "x", { LOKI_E10_RUN_ID: "e10-noisy", LOKI_RUN_LESSONS: "0" });
for (let i = 0; i < 400; i++) SC.recordStopBlock(d, "pytest:tests/a_test.py", "y".repeat(290), { LOKI_E10_RUN_ID: "e10-big" });
console.log("stop capped", fs.statSync(p).size <= SC.STOP_BLOCKS_MAX_BYTES + 512, "| recording off wrote", lines().some((x) => x.includes("e10-noisy")));
' 2>&1)"
printf '%s\n' "$S" | sed 's/^/    /' | cut -c1-260
has "stop: a failing stop check blocks the stop and is recorded next to the other runs' lines; the session is told what the check printed without the key in it (#741)" "$S" "stop decision block | file lines 3 | redacted true | told true"
has "stop: the blocked check becomes a check-failed lesson named by its verify check name" "$S" '"check-failed","Check pytest:tests/test_conventions.py failed'
has "stop: its sub-lesson says it blocked the session stop" "$S" "blocked the session stop: "
has "stop: only this run's lines are taken; another run's recent line stays, a stale one is dropped" "$S" 'stop left ["e10-other"] | learned other or stale false'
has "stop: LOKI_RUN_LESSONS=0 and a cancelled run still consume their own lines" "$S" 'stop after off and cancel ["e10-other"]'
has "stop: the file is size-capped and nothing is written with recording off" "$S" "stop capped true | recording off wrote false"

lst="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory lessons 2>&1)"
has "list: loki memory lessons shows the category" "$lst" "category edited-existing-test, seen 2x"
has "list: loki memory lessons shows a sub-lesson" "$lst" "- run $RID1: weakened calc.test.ts"

# ---- Reuse past runs (L007 replay, L043 worked example) ----
nruns() { find "$REPO/.loki/runs" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' '; }
sessions() { wc -l < "$ITERS" | tr -d ' '; }

# replay: an identical SPEC_CONFLICT rerun returns the known verdict with no session.
new_repo "$T/repo-replay"
TASK_SC="add a multiply(a, b) function to calc.ts"
run_engine 10 "$TASK_SC" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_OPUS_CONSULT=0 LOKI_E10_MEASURED_LABELS=0 # the legacy stop (opt-out); never-stop runs never replay a stop; =0: the stub's claim is unmeasured, and this leg is about replaying a SPEC_CONFLICT
RIDSC="$RID"; S10="$(sessions)"
[ "$(outcome)" = "BLOCKED" ] && [ "$RC" -eq 4 ] && ok "replay: run 1 ends BLOCKED (SPEC_CONFLICT), exit 4, $S10 sessions" || { bad "replay: run 1 outcome '$(outcome)' rc $RC"; dump; }
lv="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("loki_version"))' "$REPO/.loki/runs/$RIDSC/receipt.json" 2>/dev/null)"
[ "$lv" = "$VERSION_NOW" ] && ok "replay: receipt.json records loki_version $lv" || bad "replay: receipt loki_version is '$lv', want $VERSION_NOW"
before_runs="$(nruns)"; t0="$(date +%s)"
run_engine 11 "$TASK_SC" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_OPUS_CONSULT=0
dt=$(( $(date +%s) - t0 ))
[ "$RC" -eq 4 ] && ok "replay: run 2 exits 4" || { bad "replay: run 2 exit $RC, want 4"; dump; }
[ "$(sessions)" = "0" ] && [ "$(nruns)" = "$before_runs" ] && ok "replay: run 2 started 0 sessions and wrote no run (no session.started anywhere)" || bad "replay: run 2 sessions $(sessions), runs $before_runs -> $(nruns)"
[ "$dt" -lt 10 ] && ok "replay: run 2 took ${dt}s (< 10s)" || bad "replay: run 2 took ${dt}s"
has "replay: prints the prior run id" "$OUT" "Prior run:  $RIDSC"
has "replay: prints the prior spec_conflict_reason" "$OUT" "Reason:     calc.test.ts:7 expects multiply(3, 4) to be 12"
has "replay: offers loki answer" "$OUT" "loki answer $RIDSC --text"
has "replay: offers --fresh" "$OUT" "rerun with --fresh"
rep="$(tail -1 "$REPO/.loki/memory/replays.jsonl" 2>/dev/null)"
has "replay: a run.replayed event is recorded" "$rep" '"type":"run.replayed"'
has "replay: run.replayed names the prior run id" "$rep" "\"prior_run_id\":\"$RIDSC\""
has "replay: run.replayed names the receipt sha256" "$rep" "\"receipt_sha256\":\"$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["receipt_sha256"])' "$REPO/.loki/runs/$RIDSC/receipt.json")\""
echo "    replay: identical rerun $S10 sessions -> $(sessions) sessions"
# Negative cases on the same history: each runs the full pipeline.
XARGS=(--fresh); run_engine 12 "$TASK_SC" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict; XARGS=()
[ "$(sessions)" -ge 1 ] && ok "replay: --fresh runs the full pipeline ($(sessions) sessions)" || bad "replay: --fresh started no session"
run_engine 13 "add a multiply(x, y) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict
[ "$(sessions)" -ge 1 ] && ok "replay: a changed task runs the full pipeline ($(sessions) sessions)" || bad "replay: a changed task started no session"
printf 'export const VERSION = 1;\n' > "$REPO/version.ts"; git -C "$REPO" add version.ts; git -C "$REPO" commit -q -m "new base"
run_engine 14 "$TASK_SC" E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict
[ "$(sessions)" -ge 1 ] && ok "replay: a changed base sha runs the full pipeline ($(sessions) sessions)" || bad "replay: a changed base started no session"

# Unit: the verdict rules on synthetic signed-shape receipts (history of task 231ec8a5ea41 on base dd6bee3845 included).
U="$(cd "$ROOT/loki-ts" && SRC="$ROOT/loki-ts/src" UT="$T/unit" bun -e '
const src = process.env.SRC, ut = process.env.UT;
const L = await import(src + "/util/pr_lessons.ts"), { canonicalJson } = await import(src + "/util/receipt_signer.ts");
const { createHash } = await import("node:crypto"), fs = await import("node:fs"), { join } = await import("node:path"), { execFileSync } = await import("node:child_process");
const h = (s) => createHash("sha256").update(s).digest("hex"), V = (await import(src + "/version.ts")).getVersion();
const TASK = "add the hosted feature", BASE = "dd6bee3845".padEnd(40, "0");
let n = 0;
const seal = (repo, verdict, o = {}) => {
  const runId = `e10-unit-${++n}`, body = { schema: "loki.v10.receipt/1", run_id: runId, task: { source: "text", sha256: h(o.task ?? TASK) }, base_sha: o.base ?? BASE, head_sha: o.head ?? o.base ?? BASE,
    checks: o.checks ?? [], verdict, loki_version: o.version ?? V, provider: "claude", model: "m", ...(verdict === "SPEC_CONFLICT" ? { spec_conflict_reason: "built in a hosted service, not in this repo" } : {}) };
  const sha = h(canonicalJson(body)); fs.mkdirSync(join(repo, ".loki", "runs", runId), { recursive: true });
  fs.writeFileSync(join(repo, ".loki", "runs", runId, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: sha, verification: { jwt: "x", kid: "k" } }));
  L.appendReceiptFact(repo, { runId, verdict, receiptSha256: sha, title: o.task ?? TASK, receipt: body, task: o.task ?? TASK }); return runId;
};
const key = (o = {}) => ({ task_sha256: h(o.task ?? TASK), base_sha: o.base ?? BASE, loki_version: o.version ?? V, provider: o.provider ?? "claude", model: "m" });
const repo = (name) => { const d = join(ut, name); fs.mkdirSync(d, { recursive: true }); return d; };
const show = (r) => (r ? `${r.verdict} x${r.runs}` : "full pipeline");
let d = repo("dd6bee"); for (const v of ["SPEC_CONFLICT", "SPEC_CONFLICT", "ALREADY_SATISFIED", "SPEC_CONFLICT"]) seal(d, v);
console.log("unit dd6bee SC,SC,AS,SC ->", show(L.knownVerdict(d, key())));
d = repo("sc1"); seal(d, "SPEC_CONFLICT"); console.log("unit SC x1 ->", show(L.knownVerdict(d, key())));
console.log("unit SC x1 changed task ->", show(L.knownVerdict(d, key({ task: "add the hosted feature now" }))));
console.log("unit SC x1 changed base ->", show(L.knownVerdict(d, key({ base: "980a166236".padEnd(40, "0") }))));
console.log("unit SC x1 changed loki_version ->", show(L.knownVerdict(d, key({ version: "0.0.1" }))));
console.log("unit SC x1 changed provider ->", show(L.knownVerdict(d, key({ provider: "opencode" }))));
d = repo("as"); seal(d, "ALREADY_SATISFIED"); console.log("unit AS x1 ->", show(L.knownVerdict(d, key())));
seal(d, "ALREADY_SATISFIED"); console.log("unit AS x2 ->", show(L.knownVerdict(d, key())));
d = repo("partial"); for (let i = 0; i < 3; i++) seal(d, "NOT_PROVEN"); console.log("unit NOT_PROVEN x3 ->", show(L.knownVerdict(d, key())));
d = repo("failed"); for (let i = 0; i < 3; i++) seal(d, "FAILED"); console.log("unit FAILED x3 ->", show(L.knownVerdict(d, key())));
d = repo("altered"); const ar = seal(d, "SPEC_CONFLICT"), rp = join(d, ".loki", "runs", ar, "receipt.json");
fs.writeFileSync(rp, fs.readFileSync(rp, "utf8").replace("hosted service", "hosted servicf")); console.log("unit altered receipt ->", show(L.knownVerdict(d, key())));
// replayKnownVerdict on a real repo: ALREADY_SATISFIED x2 at HEAD exits 0 with no session; --fresh does not replay.
const g = repo("git"), git = (...a) => execFileSync("git", ["-C", g, ...a], { encoding: "utf8" }).trim();
git("init", "-q", "-b", "main"); fs.writeFileSync(join(g, "a.ts"), "export const a = 1;\n"); git("add", "a.ts"); git("-c", "user.name=u", "-c", "user.email=u@e.x", "commit", "-q", "-m", "base");
const head = git("rev-parse", "HEAD"); seal(g, "ALREADY_SATISFIED", { base: head }); seal(g, "ALREADY_SATISFIED", { base: head });
const out = process.stdout.write.bind(process.stdout); let printed = ""; process.stdout.write = (s) => { printed += s; return true; };
const rc = await L.replayKnownVerdict(g, TASK, { fresh: false, json: false, skip: false, provider: "claude", model: "m" }), rcf = await L.replayKnownVerdict(g, TASK, { fresh: true, json: false, skip: false, provider: "claude", model: "m" });
process.stdout.write = out;
console.log("unit replay AS x2 exit ->", rc, "| --fresh ->", rcf === null ? "full pipeline" : rcf, "|", printed.split("\n")[0]);
// Exemplar byte cap: 40 long changed files and 40 long passing checks still store <= 2KB.
const e = repo("exemplar"), ge = (...a) => execFileSync("git", ["-C", e, ...a], { encoding: "utf8" }).trim();
ge("init", "-q", "-b", "main"); fs.writeFileSync(join(e, "seed.ts"), "x\n"); ge("add", "seed.ts"); ge("-c", "user.name=u", "-c", "user.email=u@e.x", "commit", "-q", "-m", "base"); const eb = ge("rev-parse", "HEAD");
for (let i = 0; i < 40; i++) fs.writeFileSync(join(e, `module_with_a_rather_long_descriptive_name_number_${i}.ts`), "export const v = 1;\n".repeat(i + 1));
ge("add", "."); ge("-c", "user.name=u", "-c", "user.email=u@e.x", "commit", "-q", "-m", "work"); const eh = ge("rev-parse", "HEAD");
seal(e, "VERIFIED", { base: eb, head: eh, task: "add forty descriptive modules alpha beta gamma delta", checks: Array.from({ length: 40 }, (_, i) => ({ name: `test:tests/some/deeply/nested/directory/module_${i}.test.ts`, cmd: "bun test", result: "pass", duration_s: 1 })) });
const ex = L.loadLessons(e).find((l) => l.example)?.example;
console.log("unit exemplar bytes ->", ex ? Buffer.byteLength(JSON.stringify(ex)) : -1, "files", ex?.files.length, "tests", ex?.tests.length, "cap", L.EXEMPLAR_CAP);
' 2>&1)"
printf '%s\n' "$U" | sed 's/^/    /'
has "unit: a split history (SC, SC, AS, SC on dd6bee3845) never replays" "$U" "unit dd6bee SC,SC,AS,SC -> full pipeline"
has "unit: one SPEC_CONFLICT replays" "$U" "unit SC x1 -> SPEC_CONFLICT x1"
has "unit: a changed task does not replay" "$U" "unit SC x1 changed task -> full pipeline"
has "unit: a changed base sha does not replay" "$U" "unit SC x1 changed base -> full pipeline"
has "unit: a changed loki_version does not replay" "$U" "unit SC x1 changed loki_version -> full pipeline"
has "unit: a changed provider does not replay" "$U" "unit SC x1 changed provider -> full pipeline"
has "unit: one ALREADY_SATISFIED does not replay" "$U" "unit AS x1 -> full pipeline"
has "unit: two unanimous ALREADY_SATISFIED replay" "$U" "unit AS x2 -> ALREADY_SATISFIED x2"
has "unit: NOT_PROVEN never replays" "$U" "unit NOT_PROVEN x3 -> full pipeline"
has "unit: FAILED never replays" "$U" "unit FAILED x3 -> full pipeline"
has "unit: an altered receipt never replays" "$U" "unit altered receipt -> full pipeline"
has "unit: ALREADY_SATISFIED replay exits 0, --fresh runs the pipeline" "$U" "unit replay AS x2 exit -> 0 | --fresh -> full pipeline"
exb="$(printf '%s\n' "$U" | sed -n 's/^unit exemplar bytes -> \([0-9-]*\) .*/\1/p')"
[ -n "$exb" ] && [ "$exb" -gt 0 ] && [ "$exb" -le 2048 ] && ok "unit: the exemplar of a 40-file VERIFIED run stores $exb bytes (<= 2048)" || bad "unit: exemplar bytes '$exb'"

# worked example: a VERIFIED run leaves an exemplar; a similar task gets it in its brief and Relevant files.
new_repo "$T/repo-example"
TASK_V="add multiply(a, b) to calc.ts returning the product of two numbers"
TASK_S="add multiplyAll(numbers) to calc.ts returning the product of all numbers"
run_engine 20 "$TASK_V"
RIDV="$RID"
[ "$(outcome)" = "VERIFIED" ] && ok "example: run V ends VERIFIED" || { bad "example: run V outcome '$(outcome)'"; dump; }
exv="$(python3 -I -c 'import json,sys
L=[l for l in json.load(open(sys.argv[1]))["lessons"] if l.get("example") and l["justified_by"]["run_id"]==sys.argv[2]]
print(len(json.dumps(L[0]["example"],separators=(",",":"),ensure_ascii=False).encode()) if L else -1, " ".join(f["path"] for f in L[0]["example"]["files"]) if L else "")' "$(lessons_file)" "$RIDV")"
exvb="${exv%% *}"; EXFILES="${exv#* }"
[ "$exvb" -gt 0 ] && [ "$exvb" -le 2048 ] && ok "example: run V stored an exemplar of $exvb bytes (<= 2048): $EXFILES" || bad "example: exemplar of run V: '$exv'"
git -C "$REPO" checkout -q main && git -C "$REPO" merge -q --ff-only "loki/$RIDV" # V's work accepted, as after its PR merges: its files are on the base
cp -R "$REPO" "$T/repo-example-off"
cp -R "$REPO" "$T/repo-example-default"
run_engine 21 "$TASK_S"
B21="$(impl_bytes)"; P21="$PROMPTS.implement0"
# the first implement call only: the prompt log appends every implement call, and a resume with no session id (the SR review "-rv", the stub's case) re-sends the brief
n_ex="$(head -c "${B21:-0}" "$P21" 2>/dev/null | grep -c "^Worked example from run ")"
[ "$n_ex" = "1" ] && grep -q "^Worked example from run $RIDV " "$P21" && ok "example: the similar task's brief has exactly one worked example, from run V" || bad "example: worked example blocks in the similar task's brief: $n_ex"
exblk="$(python3 -I -c 'import sys
s=open(sys.argv[1]).read(); a=s.find("\n\nWorked example from run "); t="</untrusted-worked-example>\n"; b=s.find(t, a)
print(len(s[a:b+len(t)].encode()) if a>=0 and b>=0 else -1)' "$P21")"
[ "$exblk" -gt 0 ] && [ "$exblk" -le 1200 ] && ok "example: the worked example block is $exblk bytes (<= 1200)" || bad "example: worked example block bytes $exblk"
relf="$(python3 -I -c 'import sys
s=open(sys.argv[1]).read(); a=s.find("Relevant files:\n"); print(s[a:s.find("\n\n", a)] if a>=0 else "")' "$P21")"
for f in $EXFILES; do grep -qx "$f" <<< "$relf" && ok "example: exemplar file $f is in Relevant files" || bad "example: exemplar file $f missing from Relevant files"; done
REPO="$T/repo-example-off"
run_engine 22 "$TASK_S" LOKI_WORKED_EXAMPLE=0
B22="$(impl_bytes)"
grep -q "Worked example from run" "$PROMPTS.implement0" 2>/dev/null && bad "example: LOKI_WORKED_EXAMPLE=0 still injected a worked example" || ok "example: LOKI_WORKED_EXAMPLE=0 injects none"
echo "    example: similar task implement brief $B21 bytes with the worked example, $B22 bytes without (same repo and history)"
REPO="$T/repo-example-default"
nles0="$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["lessons"]))' "$(lessons_file)" 2>/dev/null)"
UNSET=(-u LOKI_PR_LESSONS -u LOKI_WORKED_EXAMPLE); run_engine 23 "$TASK_S"; UNSET=()
grep -q "Worked example from run" "$PROMPTS.implement0" 2>/dev/null && bad "default: a worked example was injected with nothing opted in" || ok "default: no worked example in the brief by default"
grep -q "untrusted-run-lessons\|untrusted-worked-example" "$PROMPTS.implement0" 2>/dev/null && bad "default: a lessons block was injected with nothing opted in" || ok "default: no lessons block in the brief by default"
nles1="$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["lessons"]))' "$(lessons_file)" 2>/dev/null)"
[ -n "$nles0" ] && [ -n "$nles1" ] && [ "$nles1" -gt "$nles0" ] && ok "default: the run still recorded its lesson ($nles0 -> $nles1)" || bad "default: lessons before $nles0, after $nles1 (recording must stay on)"
REPO="$T/repo-example"
for tk in "add a divide(a, b) function to calc.ts" "document the install steps in README.md" "add multiply(a, b) to calc.ts returning the product of two numbers, with overflow checks, logging, metrics and validation of inputs"; do
    br="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "$tk" 2>&1)"
    case "$br" in *"Worked example from run"*) bad "example: '$tk' (not a near-duplicate) got a worked example" ;; *) ok "example: '$tk' (not a near-duplicate) gets none" ;; esac
done
br="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory brief --task "$TASK_S" 2>&1)"
has "example: loki memory brief shows the worked example for the similar task" "$br" "Worked example from run"
lst="$(cd "$REPO" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" memory lessons 2>&1)"
has "example: loki memory lessons shows the exemplar" "$lst" "worked example: "
has "example: loki memory lessons shows the replay key" "$lst" "replay key: task "

# weakened test: a run whose existing test lost an assertion is capped NOT PROVEN, writes the edited-existing-test lesson, and the next
# related run carries that lesson in its brief and its use tag is marked recurred (a fixture with no failing check, so no check-failed lesson outranks it).
new_repo "$T/repo-weak"
TASK_W="add a divide(a, b) function to calc.ts"
run_engine 30 "$TASK_W" E2E_STUB_MODE=done E2E_STUB_TEST_EDIT=delete
[ "$(verdict)" = "NOT_PROVEN" ] && ok "weakened: run 1 is capped NOT_PROVEN" || { bad "weakened: run 1 verdict is '$(verdict)', not NOT PROVEN"; dump; }
has "weakened: run 1 wrote an edited-existing-test lesson naming calc.test.ts" "$(lq '[(l["category"], l["files"]) for l in L]')" "('edited-existing-test', ['calc.test.ts'])"
RIDW1="$RID"
run_engine 31 "$TASK_W" E2E_STUB_MODE=done E2E_STUB_TEST_EDIT=delete
RIDW2="$RID"; BW="$(block "$PROMPTS.implement0")"
has "weakened: run 2 brief carries the edited-existing-test lesson led by the test file" "$BW" "- calc.test.ts: do not weaken this existing test"
has "weakened: run 2's use tag on the lesson is marked recurred" "$(lq '[(u["run_id"], u.get("recurred")) for l in L if l["category"]=="edited-existing-test" for u in l["uses"]]')" "('$RIDW2', True)"

# org: what is known across repositories (loki-ts/src/knowledge/, its own cells in context-pack.sh) reaches the brief of a run on a connected repository.
org_commit() { git -C "$1" add -A && git -C "$1" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m "$2"; }
mkdir -p "$T/org"
new_repo "$T/org/calc"; ORGCALC="$T/org/calc"
mkdir -p "$ORGCALC/docs/adr"
printf '{\n  "name": "@acme/calc",\n  "version": "1.0.0"\n}\n' > "$ORGCALC/package.json"
printf '# 3. Use integer cents for money\n\nStatus: Accepted\n\n## Decision\n\nAll money amounts are integer cents, never floats.\n' > "$ORGCALC/docs/adr/0003-integer-cents.md"
org_commit "$ORGCALC" org
mkdir -p "$T/org/web"; ORGWEB="$T/org/web"; git -C "$ORGWEB" init -q -b main
printf '{\n  "name": "@acme/web",\n  "dependencies": {\n    "left-pad": "1",\n    "@acme/calc": "^1"\n  }\n}\n' > "$ORGWEB/package.json"
org_commit "$ORGWEB" web
lk() { (cd "$1" && shift && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" "$@" 2>&1); }
bo="$(lk "$ORGCALC" memory brief --task "change add() in calc.ts")"
case "$bo" in *untrusted-org-knowledge*) bad "org: a block appeared with nothing connected" ;; *) ok "org: with nothing connected memory brief has no org block" ;; esac
[ -e "$HOME/.loki/knowledge" ] && bad "org: a plain brief made a knowledge folder" || ok "org: a plain brief makes no knowledge folder"
ing="$(lk "$T" knowledge add "$ORGWEB" && lk "$T" knowledge add "$ORGCALC")"; irc=$?
[ "$irc" = 0 ] && ok "org: loki knowledge add connects two repositories" || bad "org: add exit $irc: $ing"
# Plants: knowledge.ts add without its next line; ask.ts saying "no passage" where nothing was read.
has "org: loki knowledge add says how to ask" "$ing" "Next: loki knowledge find text <words> --source"
mkdir -p "$T/nodocs" && git -C "$T/nodocs" init -q -b main
has "ask: a folder with no document says none was read, and what reads code" "$(lk "$T/nodocs" ask "where is the total rounded")" "No document was found here to read"
b1="$(lk "$ORGCALC" memory brief --task "store cents in calc.ts")"
has "org: the brief names the caller and the line that declares it" "$b1" "caller: web uses @acme/calc of this repository [web package.json:5]"
has "org: the brief carries the decision that matches the task" "$b1" "3. Use integer cents for money (Accepted)"
gone="$(lk "$ORGCALC" memory graph ask 'who consumes @acme/calc')"; grc=$?
[ "$grc" = 2 ] && case "$gone" in *"loki knowledge sources"*) true ;; *) false ;; esac && ok "org: loki memory graph names its replacement and exits 2" || bad "org: memory graph exit $grc: $gone"
cpids=""; for i in 1 2 3 4; do (lk "$ORGCALC" memory brief --task "store cents in calc.ts" >/dev/null; echo $? > "$T/cc.$i") & cpids="$cpids $!"; done
wait $cpids
ccbad=0; for i in 1 2 3 4; do [ "$(cat "$T/cc.$i" 2>/dev/null)" = "0" ] || ccbad=$((ccbad+1)); done
[ "$ccbad" = "0" ] && ok "org: four briefs at once all exit 0" || bad "org: $ccbad briefs failed"
REPO="$ORGCALC"
run_engine 31 "add a divide(a, b) function to calc.ts"
O31="$(outcome)"; P31="$PROMPTS.implement0"
grep -q "caller: web uses @acme/calc" "$P31" 2>/dev/null && ok "org-inject: the implement prompt carries the org block" || { bad "org-inject: no org block in the implement prompt"; dump; }
ob="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("org_bytes",0))' "$REPO/.loki/runs/$RID/lessons-injected.json" 2>/dev/null)"
[ -n "$ob" ] && [ "$ob" -gt 0 ] && ok "org-inject: lessons-injected.json records org_bytes=$ob" || bad "org-inject: org_bytes '$ob'"
run_engine 32 "add a divide(a, b) function to calc.ts" LOKI_KNOWLEDGE=0
grep -q "untrusted-org-knowledge" "$PROMPTS.implement0" 2>/dev/null && bad "org-off: LOKI_KNOWLEDGE=0 still sent the block" || ok "org-off: LOKI_KNOWLEDGE=0 sends no block"
[ "$(outcome)" = "$O31" ] && ok "org-off: same outcome as the run with the block ($O31)" || bad "org-off: outcome '$(outcome)' vs '$O31'"
printf 'not a database' > "$HOME/.loki/knowledge/code.db"; rm -f "$HOME/.loki/knowledge/code.db-wal" "$HOME/.loki/knowledge/code.db-shm"
run_engine 33 "add a divide(a, b) function to calc.ts"
[ "$(outcome)" = "$O31" ] && ok "org-failsafe: a run over a broken index ends $O31 like the clean run" || bad "org-failsafe: outcome '$(outcome)' vs '$O31'"
has "org-failsafe: the run's record says why there was no block" "$(cat "$REPO/.loki/runs/$RID/lessons-injected.json" 2>/dev/null)" "org_refused"
rm -rf "$HOME/.loki/knowledge"

# setup: the stored setup is run on the clean checkout; the one-file edit it needs is found by trial and handed over as a checked fact
SC="$(cd "$ROOT/loki-ts" && SRC="$ROOT/loki-ts/src" SR="$T/setuprepo" bun -e '
const fs = await import("node:fs"), cp = await import("node:child_process"), path = await import("node:path");
const rm = await import(process.env.SRC + "/e10ext/repomemory.ts"), pr = await import(process.env.SRC + "/engine10/proof_rerun.ts");
const R = process.env.SR, out = {};
const git = (...a) => cp.execFileSync("git", ["-C", R, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
const w = (f, c) => { fs.mkdirSync(path.dirname(path.join(R, f)), { recursive: true }); fs.writeFileSync(path.join(R, f), c); };
fs.mkdirSync(R, { recursive: true }); cp.execFileSync("git", ["init", "-q", "-b", "main", R]);
w("flag.conf", "state=broken\n"); w("other.conf", "one\n"); w("tests/a.test.js", "old\n"); w("big.conf", Array.from({ length: 80 }, (_, i) => "l" + i).join("\n") + "\n"); w("key.conf", "none\n"); w("package.json", "{}\n");
git("add", "-A"); git("commit", "-q", "-m", "base"); const base = git("rev-parse", "HEAD");
w("flag.conf", "state=ok\n"); w("other.conf", "one\ntwo\n"); w("tests/a.test.js", "new\n"); w("big.conf", Array.from({ length: 80 }, (_, i) => "m" + i).join("\n") + "\n"); w("key.conf", "ghp_" + "a".repeat(30) + "\n"); w("feature.conf", "added\n");
git("add", "-A"); git("commit", "-q", "-m", "change"); const head = git("rev-parse", "HEAD");
const script = ["#!/bin/bash", "set -u", "D=\"$1\"", "mkdir -p \"$D/data\"", "grep -q state=ok flag.conf || { echo \"flag.conf is not ok\"; exit 1; }", "echo ready > \"$D/data/state\"", "loki_cmd 1 \"it runs\" true", ""].join("\n");
const upd = rm.updateRepoCard({ repoDir: R, runId: "run-1", baseSha: base, headSha: head, script, proof: { exit: 0, proved: 1, failed: 0 }, checks: [], needs: [] });
const card = rm.readLocalCard(R);
out.stored = upd?.setup; out.patches = card.facts.filter((f) => f.kind === "patch").map((f) => f.key).sort();
out.exported_has_patch = rm.renderCardFile(card).includes("+state=ok"); out.reads_back_patch = (rm.parseCardFile(rm.renderCardFile(card))?.facts ?? []).some((f) => f.kind === "patch");
const run = (s) => pr.runSetupScript(R, s), st = () => git("status", "--porcelain", "--untracked-files=no"), rd = (n) => { const d = path.join(R, "..", n); fs.mkdirSync(d, { recursive: true }); return d; };
git("checkout", "-q", "--detach", base);
const c1 = await rm.settleSetupCheck(R, rd("rd1"), run); out.base = c1 && { result: c1.result, file: c1.file, trials: c1.trials, tail: /flag\.conf is not ok/.test(c1.tail ?? "") }; out.base_tree = st(); out.base_flag = fs.readFileSync(path.join(R, "flag.conf"), "utf8").trim();
const b1 = rm.repoCardBrief(R, rd("sc1"), process.env, c1); out.brief = { check: b1?.record.check, fact: /Setup check: .*runs to its end with it/.test(b1?.text ?? ""), diff: (b1?.text ?? "").includes("+state=ok"), untried: /other\.conf/.test(b1?.text ?? ""), file: fs.existsSync(path.join(R, "..", "sc1", rm.SETUP_FIX_FILE)) };
try { cp.execFileSync("git", ["-C", R, "apply", "--check", path.join(R, "..", "sc1", rm.SETUP_FIX_FILE)], { stdio: "ignore" }); out.patch_applies = true; } catch { out.patch_applies = false; }
git("checkout", "-q", "--detach", head);
const c2 = await rm.settleSetupCheck(R, rd("rd2"), run); out.fixed = c2 && { result: c2.result, trials: c2.trials }; out.fixed_brief = /ran to its end\. Use it as it is/.test(rm.repoCardBrief(R, rd("sc2"), process.env, c2)?.text ?? "");
git("checkout", "-q", "--detach", base);
const two = script.replace("grep -q state=ok flag.conf", "grep -q state=ok flag.conf && grep -q two other.conf"), kept = rm.readLocalCard(R);
fs.writeFileSync(path.join(rm.cardDir(R), "card.json"), JSON.stringify({ ...kept, facts: kept.facts.map((f) => (f.kind === "setup" ? { ...f, text: rm.extractSetup(two, R).text } : f)) }));
const c3 = await rm.settleSetupCheck(R, rd("rd3"), run); out.two = c3 && { result: c3.result, trials: c3.trials, patch: c3.patch ?? null }; out.two_tree = st();
w("other.conf", "dirty\n"); const c4 = await rm.settleSetupCheck(R, rd("rd4"), run); out.dirty = c4; git("checkout", "-q", "--", "other.conf");
let ran = 0; const c5 = await rm.settleSetupCheck(R, rd("rd5"), (s) => { ran++; return run(s); }, { ...process.env, LOKI_REPO_CARD: "0" }); out.off = { check: c5, ran };
const left = rd("rd6"), note = path.join(left, "setup-trial.patch"); fs.writeFileSync(note, c1.patch); git("apply", path.join(R, "..", "sc1", rm.SETUP_FIX_FILE));
await rm.settleSetupCheck(R, left, run, { ...process.env, LOKI_REPO_CARD: "0" }); out.killed = { tree: st(), note: fs.existsSync(note) }; git("checkout", "-q", "--", ".");
const d7 = rd("rd7"), noted = []; await rm.settleSetupCheck(R, d7, (s) => { if (st()) noted.push(fs.existsSync(path.join(d7, "setup-trial.patch"))); return run(s); }); out.noted = { during: noted.length > 0 && noted.every(Boolean), after: fs.existsSync(path.join(d7, "setup-trial.patch")) };
const wr = rm.extractSetup(["set -u", "D=\"$1\"", "mkdir -p \"$D\"", "chk() { loki_cmd \"$@\" || FAIL=1; }", "printf a > \"$D/x\"", "printf b > \"$D/y\"", "chk 1 \"it runs\" true", "chk 2 \"again\" true", ""].join("\n"), R); out.wrapped = "text" in wr ? { keeps_setup: wr.text.includes("printf b"), drops_checks: !wr.text.includes("it runs") } : wr.refused;
const sd = rd("sd"), kd = rd("kd"); fs.writeFileSync(path.join(sd, "loki-setup.sh"), "true\n"); fs.writeFileSync(path.join(sd, rm.SETUP_FIX_FILE), c1.patch);
fs.writeFileSync(path.join(sd, "loki-proof.sh"), ["#!/bin/bash", ". \"$LOKI_SCRATCH/loki-check.sh\"", ". \"$LOKI_SCRATCH/loki-setup.sh\" || exit 9", "loki_cmd 1 \"the handed fix is here and applies\" git apply --check \"$LOKI_SCRATCH/" + rm.SETUP_FIX_FILE + "\"", ""].join("\n"));
pr.keepProofScript(sd, kd); const rr = await pr.rerunProof(R, kd); out.rerun = rr && { exit: rr.exit, proved: rr.proved, failed: rr.failed };
console.log(JSON.stringify(out));' 2>&1)"
sj() { printf '%s' "$SC" | tail -n 1 | python3 -I -c 'import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d[k]
print(json.dumps(d,sort_keys=True))' "$1" 2>/dev/null; }
[ "$(sj stored)" = '"stored"' ] && ok "setup: the run stores the setup" || bad "setup: store was $(sj stored): $(printf '%s' "$SC" | tail -n 3 | cut -c1-400)"
[ "$(sj patches)" = '["flag.conf", "other.conf"]' ] && ok "setup: the two small edits to existing files are kept; the test, the large edit, the credential and the added file are not" || bad "setup: kept edits were $(sj patches)"
[ "$(sj exported_has_patch)" = "false" ] && [ "$(sj reads_back_patch)" = "false" ] && ok "setup: the committed card neither carries nor reads back an edit" || bad "setup: an edit reached the committed card"
[ "$(sj base)" = '{"file": "flag.conf", "result": "patch", "tail": true, "trials": 2}' ] && ok "setup: on the clean base the setup stops; the smaller edit is tried and taken out, then flag.conf alone gets it to its end" || bad "setup: base check was $(sj base)"
[ "$(sj base_tree)" = '""' ] && [ "$(sj base_flag)" = '"state=broken"' ] && ok "setup: the tree is exactly as it was after the trial" || bad "setup: tree after the trial: $(sj base_tree) $(sj base_flag)"
[ "$(sj brief)" = '{"check": "patch", "diff": true, "fact": true, "file": true, "untried": false}' ] && [ "$(sj patch_applies)" = "true" ] && ok "setup: the brief carries the checked fact, the diff and an applicable patch file, and not the edit that did not help" || bad "setup: brief was $(sj brief)"
[ "$(sj fixed)" = '{"result": "pass", "trials": 0}' ] && [ "$(sj fixed_brief)" = "true" ] && ok "setup: a checkout that already has the fix passes with no trial" || bad "setup: fixed checkout gave $(sj fixed)"
[ "$(sj two)" = '{"patch": null, "result": "stopped", "trials": 2}' ] && [ "$(sj two_tree)" = '""' ] && ok "setup: two edits that only work together give no patch, and the tree is clean" || bad "setup: two-edit case gave $(sj two) tree $(sj two_tree)"
[ "$(sj dirty)" = "null" ] && ok "setup: a checkout with uncommitted edits is not checked" || bad "setup: dirty checkout gave $(sj dirty)"
[ "$(sj off)" = '{"check": null, "ran": 0}' ] && ok "setup: LOKI_REPO_CARD=0 runs nothing" || bad "setup: off gave $(sj off)"
[ "$(sj killed)" = '{"note": false, "tree": ""}' ] && ok "setup: a trial edit a killed run left in the tree is taken out at the next check" || bad "setup: left-over trial edit gave $(sj killed)"
[ "$(sj noted)" = '{"after": false, "during": true}' ] && ok "setup: a trial edit is noted in the run folder while it is in the tree, and the note goes with it" || bad "setup: trial note was $(sj noted)"
[ "$(sj wrapped)" = '{"drops_checks": true, "keeps_setup": true}' ] && ok "setup: a script that calls the checks only through its own one-line wrapper still gives a setup, cut at the first wrapped check" || bad "setup: wrapped checks gave $(sj wrapped)"
[ "$(sj rerun)" = '{"exit": 0, "failed": 0, "proved": 1}' ] && ok "setup: a proof script that names the handed setup and fix files still runs in Loki's own re-run (both are put back in its new scratch)" || bad "setup: Loki's re-run of a script that names the handed files gave $(sj rerun)"

# ---- R3 approved learning (util/pr_lessons.ts learnFromPr, readForRuns, approvedOnBase, approveLesson, applyProposal) ----
AP="$T/approval"
AR="$(cd "$ROOT/loki-ts" && SRC="$ROOT/loki-ts/src" AP="$AP" LOKI_PROMOTED_DIR="$T/promoted" bun -e '
const src = process.env.SRC, R = process.env.AP, fs = await import("node:fs"), { join } = await import("node:path"), { execFileSync } = await import("node:child_process"), { createHash } = await import("node:crypto");
const L = await import(src + "/util/pr_lessons.ts"), C = await import(src + "/features/checklist.ts");
const git = (...a) => execFileSync("git", ["-C", R, "-c", "user.name=u", "-c", "user.email=u@e.x", ...a], { encoding: "utf8" }).trim(), sha = (s) => createHash("sha256").update(s).digest("hex");
fs.mkdirSync(R, { recursive: true }); git("init", "-q", "-b", "main"); fs.writeFileSync(join(R, "calc.ts"), "export const divide = (a: number, b: number) => a / b;\n"); git("add", "calc.ts"); git("commit", "-q", "-m", "base");
const base0 = git("rev-parse", "HEAD"), out = {};
const comments = (n) => [
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r1`, body: "Please validate the divide input before dividing; a zero divisor must throw a RangeError", user: { login: "alice" }, path: "calc.ts" },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r2`, body: "LGTM", user: { login: "alice" } },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r3`, body: "Consider adding more tests for the divide function in this file", user: { login: "dave" } },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r9`, body: "Consider adding more tests for the divide function in this module", user: { login: "coder[bot]", type: "Bot" } },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r4`, body: "Please do not use `console.log` in library code; use the logger instead", user: { login: "alice" }, path: "src/a.ts" },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r5`, body: "Same as loki-lesson:prl-000000000000 here, keep the divide guard strict", user: { login: "bob" } },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r6`, body: "Please do not remove `validateInput` here, it guards the divide path", user: { login: "alice" }, path: "calc.ts" },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r7`, body: "Please do not leave `validateInput` out of this path, it guards the divide", user: { login: "alice" }, path: "calc.ts" },
  { html_url: `https://github.com/o/r/pull/${n}#discussion_r8`, body: "Do not keep `validateInput` commented out, restore the call here please", user: { login: "alice" }, path: "calc.ts" },
].map((c) => ({ ...c, created_at: "2026-10-01T00:00:00Z" }));
const gh = async (args) => { const u = args[args.length - 1], n = Number(/pulls\/(\d+)/.exec(u)?.[1] ?? 0), j = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  return u.endsWith("/comments") ? j(comments(n)) : u.endsWith("/reviews") ? j(n === 9 || n === 10 ? [{ user: { login: "bob" }, state: "APPROVED" }] : []) : u.endsWith("/commits") ? j([{ sha: "c1", parents: [], commit: { committer: { date: "2026-10-02T00:00:00Z" } } }]) : j({ merged_at: "2026-11-01T00:00:00Z", html_url: `https://github.com/o/r/pull/${n}`, body: "", user: { login: "carol" }, merge_commit_sha: mergedAs ?? git("rev-parse", "HEAD") }); };
let mergedAs = null;
git("remote", "add", "origin", "https://github.com/o/r.git");
delete process.env.LOKI_PR_LESSONS_APPROVAL; process.env.LOKI_PR_LESSONS = "1";
const r = await L.learnFromPr(R, "o/r#7", gh);
const lessons = () => L.loadLessons(R), by = (k, n = 7) => lessons().find((l) => l.source.comment_url === `https://github.com/o/r/pull/${n}#discussion_r${k}`);
const l1 = by(1), l4 = by(4), l5 = by(5), p4 = l4.approval?.proposal;
out.learn = { added: r.added, proposed: r.proposed, state: l1.approval?.state ?? null, bound: l1.approval?.text_sha256 === sha(l1.text), file: l1.approval?.proposal?.file ?? null, own_marker: !!l1.approval?.proposal?.line?.includes("loki-lesson:" + l1.id),
  lgtm: !!by(2).approval?.proposal, bot: !!by(9), item: p4?.item ? { file: p4.file, forbid: p4.item.check.forbid_added, paths: p4.item.trigger.paths, id: p4.item.id === l4.id } : null };
out.negated = { item: [6, 7, 8].some((k) => !!by(k).approval?.proposal?.item), line: [6, 7, 8].every((k) => !!by(k).approval?.proposal?.line) };
out.marker = (l5.approval.proposal.line.match(/loki-lesson:prl-[0-9a-f]{12}/g) ?? []).join(" ") === "loki-lesson:" + l5.id;
// A lesson stored before R3 (no approval field) in the same store.
const f = L.lessonsPath(R), doc = JSON.parse(fs.readFileSync(f, "utf8"));
doc.lessons.push({ id: "prl-0123456789ab", text: "Guard the divide input; an older lesson about the divide function", source: { pr: "o/r#1", pr_url: "", comment_url: "https://github.com/o/r/pull/1#discussion_r9", kind: "review_comment", author: "carol" }, learned_at: "2026-10-01T00:00:00Z", uses: [] });
fs.writeFileSync(f, JSON.stringify(doc));
const TASK = "make divide validate its input and throw for a zero divisor, keep the guard strict", got = (b, task = TASK) => L.retrieveLessons(R, task, 20, [], b).map((l) => l.id);
let ids = got(base0); out.held = { legacy: ids.includes("prl-0123456789ab"), proposed: ids.includes(l1.id) };
out.approve = { unknown: L.approveLesson(R, "prl-ffffffffffff") === null, by: L.approveLesson(R, l1.id)?.approval?.by ?? null, read: got(base0).includes(l1.id) };
const d2 = JSON.parse(fs.readFileSync(f, "utf8")); d2.lessons.find((l) => l.id === l1.id).text += " (edited)"; fs.writeFileSync(f, JSON.stringify(d2));
out.edited = { held: !got(base0).includes(l1.id) }; L.approveLesson(R, l1.id); out.edited.reapproved = got(base0).includes(l1.id);
const a5 = L.applyProposal(R, l5.id), agents = fs.readFileSync(join(R, "AGENTS.md"), "utf8");
out.base = { wrote: a5.wrote, file: a5.file, section: agents.includes("## Review lessons\n"), uncommitted: got(null).includes(l5.id) };
git("add", "AGENTS.md"); git("commit", "-q", "-m", "guidance (#9)"); const base1 = git("rev-parse", "HEAD");
out.unread_line = !L.approvedOnBase(R, base1).has(l5.id);
mergedAs = "0".repeat(40); await L.readGuideMerges(R, gh); out.named_line = !L.approvedOnBase(R, base1).has(l5.id); mergedAs = null; // plant: readGuideMerges without the merge_commit_sha test
await L.readGuideMerges(R, gh);
out.base.merged = got(base1).includes(l5.id); out.base.older = got(base0).includes(l5.id); out.base.twice = L.applyProposal(R, l5.id).wrote;
const CT = "stop adding console logging to the library code, use the logger";
const a4 = L.applyProposal(R, l4.id), cl = JSON.parse(fs.readFileSync(join(R, ".loki-checklist.json"), "utf8"));
out.check = { wrote: a4.wrote, valid: C.checklistProblem(cl) === null, uncommitted: got(base1, CT).includes(l4.id) };
git("add", ".loki-checklist.json"); git("commit", "-q", "-m", "checklist (#10)"); const base2 = git("rev-parse", "HEAD"); await L.readGuideMerges(R, gh);
out.check.read_back = C.readChecklist(R, base2).items.map((i) => i.id).includes(l4.id); out.check.merged = got(base2, CT).includes(l4.id);
fs.writeFileSync(join(R, ".loki-checklist.json"), "{bad"); let refused = false; try { L.applyProposal(R, l4.id); } catch { refused = true; }
out.check.invalid_refused = refused && fs.readFileSync(join(R, ".loki-checklist.json"), "utf8") === "{bad"; git("checkout", "-q", "--", ".loki-checklist.json");
const rd = join(R, ".loki", "runs", "r3"); fs.mkdirSync(rd, { recursive: true }); L.lessonsForBrief(R, "r3", TASK, [], rd, base0);
out.record = JSON.parse(fs.readFileSync(join(rd, "lessons-injected.json"), "utf8")).held_unapproved ?? 0;
process.env.LOKI_PR_LESSONS_APPROVAL = "0"; await L.learnFromPr(R, "o/r#8", gh);
out.off = { stored_plain: by(1, 8)?.approval === undefined, reads_proposed: got(base0).includes(by(3).id) }; delete process.env.LOKI_PR_LESSONS_APPROVAL;
const tb = (n) => L.proposeFromTakenBack(R, { run_id: "r1", pr: `o/r#${n}`, pr_url: `https://github.com/o/r/pull/${n}`, how: "reverted", title: "Guard divide", files: ["calc.ts"] }).added, one = tb(9), two = tb(9), note = lessons().find((l) => l.id.startsWith("tb-"));
process.env.LOKI_PR_LESSONS_APPROVAL = "0"; const plain = tb(10); delete process.env.LOKI_PR_LESSONS_APPROVAL;
const listed = L.formatLessonList([note]);
out.back = { once: one && !two, held: !got(base0).includes(note.id), state: note.approval.state, off_adds: plain, says: listed.includes("TAKEN BACK") && !listed.includes("closed without merge") };
out.ids = { cli_approve: by(3).id };
console.log(JSON.stringify(out));' 2>&1)"
aj() { printf '%s' "$AR" | tail -n 1 | python3 -I -c 'import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d[k]
print(json.dumps(d,sort_keys=True))' "$1" 2>/dev/null; }
[ "$(aj learn)" = '{"added": 8, "bot": false, "bound": true, "file": "AGENTS.md", "item": {"file": ".loki-checklist.json", "forbid": "console\\.log", "id": true, "paths": ["**/*.ts"]}, "lgtm": false, "own_marker": true, "proposed": 8, "state": "proposed"}' ] \
    && ok "approval-learn: every learned lesson is proposed and bound to its text; a worth-keeping comment proposes an AGENTS.md line, a do-not-use comment a checklist item; LGTM and a bot get none" \
    || bad "approval-learn: $(aj learn) | $(printf '%s' "$AR" | tail -n 3 | cut -c1-400)"
[ "$(aj negated)" = '{"item": false, "line": true}' ] && ok "approval-negated: \"do not remove \`x\`\", \"do not leave \`x\` out\" and \"do not keep \`x\` commented out\" each propose a guide line, never a checklist item forbidding x" || bad "approval-negated: $(aj negated)"
[ "$(aj unread_line)" = "true" ] && ok "approval-unread: a guide line waits for a yes until the merge that brought it is read as reviewed" || bad "approval-unread: $(aj unread_line)"
[ "$(aj named_line)" = "true" ] && ok "approval-named: a commit message that names a reviewed pull request the host merged as another commit approves nothing" || bad "approval-named: $(aj named_line)"
[ "$(aj marker)" = "true" ] && ok "approval-marker: a comment quoting another lesson's marker yields a guide line with only its own" || bad "approval-marker: $(aj marker)"
[ "$(aj held)" = '{"legacy": true, "proposed": false}' ] && ok "approval-held: a lesson stored before is read as before; a proposed one is not" || bad "approval-held: $(aj held)"
[ "$(aj approve)" = '{"by": "engineer", "read": true, "unknown": true}' ] && ok "approval-engineer: loki lessons approve makes it read; an unknown id is refused" || bad "approval-engineer: $(aj approve)"
[ "$(aj edited)" = '{"held": true, "reapproved": true}' ] && ok "approval-edited: a lesson whose text changed after approval is held until approved again" || bad "approval-edited: $(aj edited)"
[ "$(aj base)" = '{"file": "AGENTS.md", "merged": true, "older": false, "section": true, "twice": false, "uncommitted": false, "wrote": true}' ] \
    && ok "approval-base: the applied AGENTS.md line approves nothing until committed, then only from that base on; apply twice writes once" || bad "approval-base: $(aj base)"
[ "$(aj check)" = '{"invalid_refused": true, "merged": true, "read_back": true, "uncommitted": false, "valid": true, "wrote": true}' ] \
    && ok "approval-checklist: the applied item keeps the checklist valid, approves once merged, and an invalid checklist is refused, not overwritten" || bad "approval-checklist: $(aj check)"
[ "$(aj record)" -ge 1 ] 2>/dev/null && ok "approval-record: lessons-injected.json counts the held lessons ($(aj record))" || bad "approval-record: held_unapproved was $(aj record)"
[ "$(aj off)" = '{"reads_proposed": true, "stored_plain": true}' ] && ok "approval-off: LOKI_PR_LESSONS_APPROVAL=0 stores no approval and reads proposed lessons (today's behaviour)" || bad "approval-off: $(aj off)"
# plants: pr_lessons.ts proposeFromTakenBack without its approvalOn() line -> off_adds; without the id test -> once; formatLessonList without the tb- case -> says
[ "$(aj back)" = '{"held": true, "off_adds": false, "once": true, "says": true, "state": "proposed"}' ] && ok "taken-back: a reverted change leaves one proposed note that no run reads, none with approval off, and the list says it was merged and taken back" || bad "taken-back: $(aj back)"
CID="$(aj ids.cli_approve | tr -d '"')"
c_out="$(cd "$AP" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" lessons 2>&1)"
case "$c_out" in *"proposed: later runs do not read it"*"approve: loki lessons approve"*) ok "approval-cli: loki lessons lists a proposed lesson with how to approve it" ;; *) bad "approval-cli: list was: ${c_out:0:400}" ;; esac
# red when memory.ts drops the agentSeated test
a_out="$(cd "$AP" && LOKI_AGENT_ROLE=builder LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" lessons approve "$CID" 2>&1)"; a_rc=$?
[ "$a_rc" = 1 ] && case "$a_out" in *"only a person can approve a lesson"*) true ;; *) false ;; esac && ok "approval-cli: an agent's session cannot approve a lesson" || bad "approval-cli: an agent's approve rc=$a_rc ($a_out)"
c_out="$(cd "$AP" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" lessons approve "$CID" 2>&1)"; c_rc=$?
u_out="$(cd "$AP" && LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" lessons approve prl-ffffffffffff 2>&1)"; u_rc=$?
[ "$c_rc" -eq 0 ] && [ "$u_rc" -eq 1 ] && case "$c_out" in *"Approved $CID"*) true ;; *) false ;; esac \
    && ok "approval-cli: loki lessons approve exits 0 for a stored id and 1 for an unknown one" || bad "approval-cli: approve rc=$c_rc ($c_out), unknown rc=$u_rc ($u_out)"

# --- ADDRESS-ITEMS: plain comments, failing checks and a conflict are items; every read is tolerant; marks settle them ---------------------------
# Planted defects: openPrItems takes a comment written before the receipt (1st field 2); a comment from a reader (2nd field 0); a Loki status as a
# failing check (3rd field 2); ignores the held mark at this head (4th field 1); a third fix on a check that already had two (5th field 0);
# throws when gh cannot answer (6th field not "0/0"); linkedIssue reads another repository's link (7th field 9); takes Loki's own deep verify comment as an item
# (11th field 1).
AI="$(cd "$ROOT/loki-ts" && bun -e '
import { openPrItems, linkedIssue, itemMark, heldItemMark, checkKey, addressTask, renderAddressReply, CHECK_ATTEMPTS } from "./src/util/pr_lessons.ts";
const H = "b".repeat(40), J = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" }), no = { code: 1, stdout: "", stderr: "x" };
const receipt = { id: 1, created_at: "2026-01-01T00:00:10Z", user: { login: "me", type: "User" }, body: "<!-- loki-receipt -->" };
const cm = (id, at, login, body = "please rename x") => ({ id, created_at: at, user: { login, type: "User" }, body, html_url: `https://github.com/acme/calc/pull/5#issuecomment-${id}` });
const ghOf = (runs, statuses) => async (a) => { const s = a.join(" "); if (s.includes("/check-runs")) return runs ? J({ check_runs: runs }) : no; if (s.endsWith("/status")) return statuses ? J({ statuses }) : no; return no; };
const run = (comments, o = {}) => openPrItems(ghOf(o.runs, o.statuses), "acme/calc", 5, { pr: { created_at: "2026-01-01T00:00:00Z", body: "", mergeable: o.mergeable, base: { ref: "main" } }, issueComments: [receipt, ...comments], canWrite: async (l) => l === "alice", head: H, seen: new Set(o.seen ?? []) });
const a = await run([cm(2, "2026-01-01T00:00:05Z", "alice"), cm(3, "2026-01-01T00:01:00Z", "alice"), cm(4, "2026-01-01T00:02:00Z", "mallory")]);
const failing = [{ id: 7, name: "ci", status: "completed", conclusion: "failure", output: { title: "1 failed" } }];
const b = await run([], { runs: failing, statuses: [{ context: "loki/receipt", state: "failure" }, { context: "lint", state: "error", description: "bad" }], mergeable: false });
const k = checkKey("ci"), held = await run([{ id: 9, created_at: "2026-01-01T00:03:00Z", user: { login: "me" }, body: `x\n${heldItemMark(k, H)}` }], { runs: failing });
const twice = await run([8, 9].map((id) => ({ id, created_at: "2026-01-01T00:03:00Z", user: { login: "me" }, body: `x\n<!-- loki-respond -->\n${itemMark(k)}` })), { runs: failing });
const dead = await run([]);
const own = await run([cm(5, "2026-01-01T00:04:00Z", "alice", "## Loki deep verify: success\n\n### Checks\n- none\n")]);
const conflict = b.open.find((x) => x.kind === "conflict");
console.log([a.open.map((x) => x.id).join("+"), a.denied, b.open.filter((x) => x.kind === "check").length, held.open.length, `${twice.open.length}/${twice.stopped.length}`.replace("0/1", String(CHECK_ATTEMPTS)), `${dead.open.length}/${dead.stopped.length}`,
  `${linkedIssue("acme/calc", "x\nRefs other/repo#9\n")}|${linkedIssue("acme/calc", "x\nCloses Acme/Calc#3\n")}`, addressTask(conflict, "loki/e10-a").includes("Merge origin/main into the current branch"),
  renderAddressReply(a.open[0], { ok: false, reason: "r", runId: null, at: H }).includes(heldItemMark("comment:3", H)), (await run([cm(3, "2026-01-01T00:01:00Z", "alice")], { seen: ["comment:3"] })).open.length, own.open.length].join(","));' 2>&1)"
[ "$AI" = "3,1,2,0,2,0/0,null|3,true,true,0,0" ] \
    && ok "address items: a comment counts only after the receipt and from a writer; a failed check run and a failed status are items and Loki's own status is not; a held mark at this head and the seen file settle an item; a check fixed twice goes to a person; unreadable answers give no item; the linked issue is read only for this repository; the conflict task merges the base and the held reply carries the item mark; Loki's own deep verify comment is never an item and now carries a Loki marker" \
    || bad "address items gave: $AI"
# Planted defects: parsePages joins pages by replacing every "][", also inside a comment's text (1st field false); openPrItems reads only the first
# page of commit statuses (2nd field 0) or says nothing when checks are left unread (3rd and 4th fields false).
PG2="$(cd "$ROOT/loki-ts" && bun -e '
import { openPrItems, openReviewComments } from "./src/util/pr_lessons.ts";
const J = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" }), no = { code: 1, stdout: "", stderr: "x" }, text = "use a[i][j] and [x] [y]";
const c = (id, body) => ({ id, body, user: { login: "alice" }, path: "a.ts" });
const paged = async (a) => a.includes("graphql") ? J({}) : { code: 0, stdout: `${JSON.stringify([c(1, text)])}\n${JSON.stringify([c(2, "two")])}`, stderr: "" };
const r = await openReviewComments(paged, "acme/calc", 5);
const green = { context: "a", state: "success" }, red = { context: "lint", state: "error" };
const gh = (runs, first, all) => async (a) => { const s = a.join(" "); if (s.includes("/check-runs")) return J(runs); if (s.endsWith("/status")) return J(first); if (s.endsWith("/status?per_page=100")) return all ? J(all) : no; return no; };
const run = (g) => openPrItems(g, "acme/calc", 5, { pr: { created_at: "2026-01-01T00:00:00Z", body: "", base: { ref: "main" } }, issueComments: [], canWrite: async () => true, head: "b".repeat(40), seen: new Set() });
const two = await run(gh({ check_runs: [] }, { total_count: 2, statuses: [green] }, { total_count: 2, statuses: [green, red] }));
const cut = await run(gh({ check_runs: [] }, { total_count: 2, statuses: [green] }, null));
const many = await run(gh({ total_count: 101, check_runs: [] }, { statuses: [] }, null));
const said = (x) => x.incomplete.includes("not every check could be read");
console.log([r.open.map((x) => x.body).join("|") === `${text}|two`, two.open.filter((x) => x.kind === "check").length, said(cut), said(many), said(two)].join(","));' 2>&1)"
[ "$PG2" = "true,1,true,true,false" ] \
    && ok "paged reads: brackets inside a comment survive the page join; a failing status past the first page is an item; checks left unread are said" \
    || bad "paged reads gave: $PG2"
AW="$ROOT/autonomy/loki"
! grep -q 'LOKI_PR_REPAIR' "$AW" && ! grep -q 'git push origin "HEAD:refs/heads/\$branch"' "$AW" && grep -q "Loki no longer repairs a failing check here" "$AW" \
    && ok "merge watch: no repair session and no ungated push remain; a red check names loki address" || bad "merge watch still repairs or pushes without a verdict"

# --- ONCE: a note a person agreed to is a file every session finds (util/pr_lessons.ts learnedHere, e10ext/knowledge_facts.ts drawReviews).
# Each row and the one edit that turns it red:
#   once-said      openFolder: drop the drawReviews call (moveOver still draws the first ones: once-later stays red).
#   once-later     drawReviews: only at the first open.
#   once-back-out  drawReviews: drop the loop over what was drawn before.
#   once-proposed  learnedHere: drop the approved-or-on-base test.
#   once-gone      learnedHere: drop the inTree test.
#   once-back      isDemoted: give every kind the run lesson's `verified === 0` condition.
#   once-old       loadLessons: drop the fallback to .loki/memory/semantic/pr-lessons.json.
#   once-committed loadLessons: drop the oldIsCommitted test (a pull request that adds the file would bring its own approvals).
mkdir -p "$T/once/repo" "$T/once/home"
git -C "$T/once/repo" init -q -b main
printf 'export const a = 1;\n' > "$T/once/repo/calc.ts"
git -C "$T/once/repo" add calc.ts
git -C "$T/once/repo" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m base
cat > "$T/once/legs.ts" <<'LEGS'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, R] = process.argv.slice(2) as [string, string];
const L = await import(`${root}/loki-ts/src/util/pr_lessons.ts`), K = await import(`${root}/loki-ts/src/e10ext/knowledge_facts.ts`);
const git = (...a: string[]): string => Bun.spawnSync(["git", "-C", R, ...a]).stdout.toString().trim();
const note = (id: string, text: string, state: string, path: string, uses: unknown[] = []) => ({ id, text, source: { pr: "o/r#1", pr_url: "", comment_url: id, kind: "review_comment", author: "c", path }, learned_at: "2026-10-01T00:00:00Z", uses, approval: { state, text_sha256: L.textSha(text) } });
const back = [1, 2].map((n) => ({ run_id: `r${n}`, verdict: "VERIFIED", at: "2026-10-01T00:00:00Z", recurred: true }));
mkdirSync(join(R, ".loki/memory/semantic"), { recursive: true });
writeFileSync(join(R, ".loki/memory/semantic/pr-lessons.json"), JSON.stringify({ version: 2, lessons: [
  note("prl-000000000001", "Guard the divide input", "approved", "calc.ts"), note("prl-000000000002", "Proposed words only", "proposed", "calc.ts"),
  note("prl-000000000003", "About a removed file", "approved", "gone.ts"), note("prl-000000000004", "Sent back twice", "approved", "calc.ts", back) ] }));
delete process.env.LOKI_NO_PR_LESSONS; delete process.env.LOKI_KNOWLEDGE;
const sha = git("rev-parse", "HEAD"), old = L.loadLessons(R).length, dir = join(R, ".loki-knowledge/reviews");
const words = (run: string): string => { K.openFolder(R, run, sha); try { return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n"); } catch { return ""; } };
const text = words("e10-one");
L.approveLesson(R, "prl-000000000002");
const later = words("e10-two").includes("Proposed words");
L.removeLesson(R, "prl-000000000002");
const out = words("e10-three").includes("Proposed words");
console.log(JSON.stringify({ said: text.includes("Guard the divide input") && text.startsWith("review\n"), proposed: text.includes("Proposed words"), gone: text.includes("removed file"), back: text.includes("Sent back twice"), later, out, old }));
LEGS
once="$(HOME="$T/once/home" bun "$T/once/legs.ts" "$ROOT" "$T/once/repo" 2>&1)"
[ "$once" = '{"said":true,"proposed":false,"gone":false,"back":false,"later":true,"out":false,"old":4}' ] \
    && ok "once: an agreed note is a review file with no switch; a proposed, a gone-file and a twice-returned note are not; one agreed later is added, one dropped goes; the old file is read" \
    || bad "once: $(printf '%s' "$once" | tail -n 3 | cut -c1-400)"
git -C "$T/once/repo" add -f .loki/memory/semantic/pr-lessons.json # read with a HOME of its own: the legs above left this machine's own notes in theirs
mkdir -p "$T/once/home2"
once="$(HOME="$T/once/home2" bun -e 'const L = await import(process.argv[1]); process.stdout.write(String(L.loadLessons(process.argv[2]).length))' "$ROOT/loki-ts/src/util/pr_lessons.ts" "$T/once/repo" 2>&1)"
[ "$once" = 0 ] && ok "once-committed: notes that came with the repository's own commits are not read" || bad "once-committed: $(printf '%s' "$once" | cut -c1-300)"

# --- RECALL: is the right lesson picked? A small seeded set through the real retrieve() (retrieveLessons, limit 3) and the real brief text. The words are
# matched exactly, so a task that says it in other words is expected to miss: that is the printed number, never a red row. Red only when a task that uses
# the lesson's own words loses its lesson (plant: retrieve sorts by a.n - b.n), or when the set itself was not scored in full.
mkdir -p "$T/recall/home" "$T/recall/repo/.loki/memory/semantic"
git -C "$T/recall/repo" init -q -b main
cat > "$T/recall/legs.ts" <<'LEGS'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, R] = process.argv.slice(2) as [string, string];
const L = await import(`${root}/loki-ts/src/util/pr_lessons.ts`);
const stored: Record<string, [text: string, path?: string]> = {
  a1: ["Round money to cents only when printing an invoice, never while adding the lines up", "src/billing/invoice.ts"],
  a2: ["Every database migration needs a down step that was run once", "db/migrations/0042_add_index.sql"],
  a3: ["Read the clock through the injected timer in tests, a real sleep makes the suite flaky", "test/scheduler.test.ts"],
  a4: ["Escape the search term before it goes into the regular expression", "src/search/query.ts"],
  a5: ["Return 404 and not 403 for a project of another tenant, so its name does not leak", "src/api/projects.ts"],
  a6: ["Keep the retry count in the job record, a restart must not start the count again", "src/queue/worker.ts"],
  a7: ["Close the file handle in a finally block, the export left descriptors open", "src/export/csv.ts"],
  a8: ["Dates in the API are UTC with a trailing Z, the page turns them into local time", "src/api/format.ts"],
  a9: ["Do not log the authorization header, mask it before the request is written down", "src/http/client.ts"],
  a10: ["A new environment variable goes into the example file and the setup guide in the same change", ".env.example"],
};
const set: { how: "same" | "other" | "none"; task: string; want: string[] }[] = [
  { how: "same", task: "Print the invoice total in cents without a rounding error", want: ["a1"] },
  { how: "same", task: "Add a database migration for the archived column", want: ["a2"] },
  { how: "same", task: "The scheduler suite is flaky, make its tests stable", want: ["a3"] },
  { how: "same", task: "Search breaks when the term has a bracket in it", want: ["a4"] },
  { how: "same", task: "Add a tenant check to the project endpoint", want: ["a5"] },
  { how: "same", task: "Limit the retry count of a failing job", want: ["a6"] },
  { how: "other", task: "Totals on bills are off by a penny", want: ["a1"] },
  { how: "other", task: "Drop the legacy customers table", want: ["a2"] },
  { how: "other", task: "Users typing a parenthesis in the filter box see a crash", want: ["a4"] },
  { how: "other", task: "Downloading many spreadsheets ends in EMFILE", want: ["a7"] },
  { how: "other", task: "Appointments show up an hour late for people in Berlin", want: ["a8"] },
  { how: "other", task: "Tokens show up in our debug output", want: ["a9"] },
  { how: "none", task: "Fix the spelling of the word receive on the about page", want: [] },
  { how: "none", task: "Make the sidebar narrower on phones", want: [] },
  { how: "none", task: "Upgrade the linter and fix what it reports", want: [] },
  { how: "none", task: "Add a dark theme to the settings page", want: [] },
];
writeFileSync(join(R, ".loki/memory/semantic/pr-lessons.json"), JSON.stringify({ version: 2, lessons: Object.entries(stored).map(([id, [text, path]], i) => ({ id, text, source: { pr: `o/r#${i + 1}`, pr_url: "", comment_url: `https://github.com/o/r/pull/${i + 1}#r1`, kind: "review_comment", author: "c", path }, learned_at: "2026-10-01T00:00:00Z", uses: [], approval: { state: "approved", text_sha256: L.textSha(text) } })) }));
process.env.LOKI_PR_LESSONS = "1";
const sum: Record<string, { tasks: number; want: number; got: number; wrong: number; bytes: number }> = {};
for (const x of set) {
  const got = L.retrieveLessons(R, x.task), ids = got.map((l: { id: string }) => l.id), hit = x.want.filter((w) => ids.includes(w)).length;
  const s = (sum[x.how] ??= { tasks: 0, want: 0, got: 0, wrong: 0, bytes: 0 });
  s.tasks++; s.want += x.want.length; s.got += hit; s.wrong += ids.length - hit; s.bytes += Buffer.byteLength(L.formatLessonsForBrief(got));
}
const said = (k: string): string => { const s = sum[k]!; return `${s.want ? `${s.got} of ${s.want} expected lessons picked, ` : ""}${s.wrong} wrong ones, ${s.bytes} bytes over ${s.tasks} tasks`; };
const all = Object.values(sum).reduce((a, s) => ({ tasks: a.tasks + s.tasks, want: a.want + s.want, got: a.got + s.got, wrong: a.wrong + s.wrong, bytes: a.bytes + s.bytes }));
console.log(`all: ${all.got} of ${all.want} expected lessons picked, ${all.wrong} wrong ones, ${all.bytes} bytes over ${all.tasks} tasks`);
console.log(`the task uses the lesson's words: ${said("same")}\nthe task says it in other words: ${said("other")}\nno lesson fits the task: ${said("none")}`);
console.log(JSON.stringify([all.tasks === set.length, sum.same!.got === sum.same!.want]));
LEGS
recall="$(HOME="$T/recall/home" bun "$T/recall/legs.ts" "$ROOT" "$T/recall/repo" 2>&1)"
printf '%s\n' "$recall" | sed '$d' | sed 's/^/    recall, /'
[ "$(printf '%s\n' "$recall" | tail -n 1)" = '[true,true]' ] && ok "recall: every task of the set is scored through retrieve, and a task that uses the lesson's words gets its lesson" || bad "recall: $(printf '%s' "$recall" | tail -n 3 | cut -c1-400)"

# --- COMPARE LESSONS: the record a brief leaves (lessonsForBrief) is what loki runs --compare lessons reads (metrics/compare_arms.ts armOf).
# Plants: lessonsForBrief without `switch` (none and off read unknown); armOf without the worked test (an example alone reads with).
cmpl="$(HOME="$T/recall/home" bun -e '
const [root, R] = process.argv.slice(1), fs = await import("node:fs"), { join } = await import("node:path");
const L = await import(root + "/loki-ts/src/util/pr_lessons.ts"), C = await import(root + "/loki-ts/src/metrics/compare_arms.ts");
const at = (name) => { const d = join(R, ".loki/runs", name); fs.mkdirSync(d, { recursive: true }); return d; };
const run = (name, task, on, pair) => { if (on) process.env.LOKI_PR_LESSONS = "1"; else delete process.env.LOKI_PR_LESSONS; if (pair) process.env.LOKI_COMPARE_ID = pair; else delete process.env.LOKI_COMPARE_ID;
  L.lessonsForBrief(R, name, task, [], at(name)); const a = C.armOf("lessons", at(name)); return a.arm + (a.comparison ? " " + a.comparison : ""); };
const put = (name, o) => { fs.writeFileSync(join(at(name), "lessons-injected.json"), JSON.stringify(o)); return C.armOf("lessons", at(name)).arm; };
const T1 = "Print the invoice total in cents";
let said = ""; const rc = [C.runCompare("lessons", false, { repoDir: R, out: (s) => { said += s; } }), C.runCompare("toString", false, { repoDir: R, out: () => {} })];
console.log([run("c1", T1, true, "p1"), run("c2", T1, false, "p1"), run("c3", "zzz", true), put("c4", { ids: [], bytes: 0, worked: null }), put("c5", { ids: ["x"], bytes: 9, worked: null }), put("c6", { ids: ["x"], bytes: 9, worked: "r1", switch: "off" }), rc.join("/"), said.includes("about lessons in the brief: 0 with and 0 without")].join(","));' "$ROOT" "$T/recall/repo" 2>/dev/null)"
[ "$cmpl" = "with p1,off p1,none,unknown,with,off,0/1,true" ] && ok "compare-lessons: a run's own record puts it in the with, off or none arm with its pair id; an older empty record is unknown, a worked example alone is no lesson" || bad "compare-lessons: $cmpl"

# --- REPLACE: a person says with a yes which older lessons the new one replaces (util/pr_lessons.ts replacedIn, lessonStanding, takeBackApproval).
# Plants: retrieve or learnedHere without `said(l).stopped` (brief, folder); replaceProblem returns null (ring); takeBackApproval keeps `replaces` (back);
# markPromoted returns at once (promoted). Both ways a run reads a lesson are looked at: the brief block and the files of .loki-knowledge/reviews/.
mkdir -p "$T/said/home" "$T/said/repo/.loki/memory/semantic" "$T/said/other"
for d in repo other; do git -C "$T/said/$d" init -q -b main; printf 'export const a = 1;\n' > "$T/said/$d/calc.ts"; git -C "$T/said/$d" add calc.ts; git -C "$T/said/$d" -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m base; done
cat > "$T/said/lib.ts" <<'LEGS'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const [root, R, OTHER] = process.argv.slice(2) as [string, string, string];
export const L = await import(`${root}/loki-ts/src/util/pr_lessons.ts`), K = await import(`${root}/loki-ts/src/e10ext/knowledge_facts.ts`);
process.env.LOKI_PR_LESSONS = "1"; delete process.env.LOKI_NO_PR_LESSONS; delete process.env.LOKI_KNOWLEDGE;
export const OLD = "prl-00000000000a", NEW = "prl-00000000000b", THIRD = "prl-00000000000c";
export const note = (id: string, text: string, state = "approved") => ({ id, text, source: { pr: `o/r#${parseInt(id.slice(-1), 16)}`, pr_url: "", comment_url: id, kind: "review_comment", author: "c" }, learned_at: "2026-10-01T00:00:00Z", uses: [], approval: { state, text_sha256: L.textSha(text) } });
export const put = (...lessons: unknown[]): void => { const p = L.lessonsPath(R); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify({ version: 2, lessons })); };
export const TASK = "Return the divide error as a value or throw it";
const ids = (ls: { id: string }[]): string => ls.map((l) => l.id.slice(-1)).sort().join("");
export const brief = (dir = R): string => ids(L.retrieveLessons(dir, TASK, 20));
let n = 0;
/** The lessons whose files the next session of a run finds. */
export const folder = (): string => { K.openFolder(R, `e10-s${n++}`, Bun.spawnSync(["git", "-C", R, "rev-parse", "HEAD"]).stdout.toString().trim()); let t = ""; try { const d = join(R, ".loki-knowledge/reviews"); t = readdirSync(d).map((f) => readFileSync(join(d, f), "utf8")).join("\n"); } catch { /* none */ } return ids(L.loadLessons(R).filter((l: { text: string }) => t.includes(l.text))); };
export const refused = (f: () => unknown): string => { const was = readFileSync(L.lessonsPath(R), "utf8"); try { f(); return "taken"; } catch (e) { return readFileSync(L.lessonsPath(R), "utf8") === was ? (e as Error).message : "changed"; } };
export { rmSync, writeFileSync, join };
LEGS
cat > "$T/said/replace.ts" <<'LEGS'
import { brief, folder, L, NEW, note, OLD, OTHER, put, R, refused, THIRD } from "./lib.ts";
const out: Record<string, unknown> = {}, now = (): Date => new Date();
put(note(OLD, "Return the divide error as a value"), note(NEW, "Throw the divide error, never return it", "proposed"), note(THIRD, "Name the divide error after its input", "proposed"));
L.promoteLesson(R, OLD);
L.approveLesson(R, NEW);
out.both = [brief(), folder()]; // two that contradict: nobody said one replaces the other, so both are given
L.approveLesson(R, NEW, now, { replaces: [OLD] });
out.replaced = [brief(), folder(), L.loadLessons(R).length];
out.promoted = brief(OTHER);
out.edited = (() => { const ls = L.loadLessons(R); ls[1].text += "."; put(...ls); const got = brief(); ls[1].text = ls[1].text.slice(0, -1); put(...ls); return got; })(); // a yes held by an edit does not bring the older one back by itself
out.said = L.formatLessonList(L.loadLessons(R), undefined, undefined, L.lessonStanding?.(R)).split("\n").filter((l: string) => /replace/.test(l)).map((l: string) => l.trim());
out.ring = [refused(() => L.approveLesson(R, OLD, now, { replaces: [NEW] })), refused(() => L.approveLesson(R, NEW, now, { replaces: [NEW] })), refused(() => L.approveLesson(R, NEW, now, { replaces: ["prl-ffffffffffff"] }))];
L.approveLesson(R, THIRD, now, { replaces: [NEW] });
out.chain = [brief(), refused(() => L.approveLesson(R, OLD, now, { replaces: [THIRD] })) !== "taken"];
out.back = [L.takeBackApproval?.(R, THIRD)?.back, brief(), L.takeBackApproval?.(R, NEW)?.back, brief(), folder(), brief(OTHER), L.takeBackApproval?.(R, NEW)];
L.approveLesson(R, NEW, now, { replaces: [OLD] }); L.removeLesson(R, NEW);
out.forgot = [brief(), brief(OTHER)];
console.log(JSON.stringify(out));
LEGS
said() { HOME="$T/said/home" LOKI_PROMOTED_DIR="$T/said/promoted" bun "$T/said/$1.ts" "$ROOT" "$T/said/repo" "$T/said/other" 2>&1 | tail -n 1; }
sj2() { printf '%s' "$SAID" | python3 -I -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1])))' "$1" 2>/dev/null; }
is2() { [ "$(sj2 "$2")" = "$3" ] && ok "$1" || bad "$1: got $(sj2 "$2" | cut -c1-700) $([ -n "$(sj2 "$2")" ] || printf '%s' "$SAID" | cut -c1-300)"; }
SAID="$(said replace)"
is2 "replace: two approved lessons that contradict each other are both given until a person says one replaces the other" both '["ab", "ab"]'
is2 "replace: the replaced one is kept and reaches no run, not in the brief and not in the folder" replaced '["b", "b", 3]'
is2 "replace: its promoted copy reaches no run of another repository either" promoted '""'
is2 "replace: a newer lesson held by an edit does not bring the older one back" edited '""'
is2 "replace: the list says replaced and by which" said '["replaced by prl-00000000000b: kept, and no run reads it; loki lessons take-back prl-00000000000b brings it back", "replaces prl-00000000000a"]'
is2 "replace: a ring, itself and an unknown id are refused and nothing is changed" ring '["prl-00000000000b already replaces prl-00000000000a; take that yes back first: loki lessons take-back prl-00000000000b", "a lesson cannot replace itself", "no such lesson '"'prl-ffffffffffff'"' to replace"]'
is2 "replace: a replaced lesson still replaces its own older one, and a longer ring is refused" chain '["c", true]'
is2 "replace: a yes taken back brings the older one back, here, in the folder and in the promoted copy; a second time there is none" back '[["prl-00000000000b"], "b", ["prl-00000000000a"], "a", "a", "a", null]'
is2 "replace: forgetting the newer one brings the older one back" forgot '["a", "a"]'
printf 'import { put, note, OLD, NEW } from "./lib.ts";\nput(note(OLD, "Return the divide error as a value"), note(NEW, "Throw the divide error, never return it", "proposed"));\n' > "$T/said/seed.ts"; said seed
lk_said() { (cd "$T/said/repo" && HOME="$T/said/home" LOKI_PROMOTED_DIR="$T/said/promoted" LOKI_NO_COMPLETIONS=1 bash "$ROOT/bin/loki" "$@" 2>&1); }
c1="$(lk_said lessons approve prl-00000000000b --replaces prl-00000000000a)"; r1=$?
j1="$(lk_said lessons --json | python3 -I -c 'import json,sys; print([(x["id"][-1], x.get("replaced_by"), x["approval"]["read_by_runs"]) for x in json.load(sys.stdin)])' 2>&1)"
c2="$(LOKI_AGENT_ROLE=builder lk_said lessons take-back prl-00000000000b)"; r2=$?
c3="$(lk_said memory lessons take-back prl-00000000000b)"; r3=$?
c4="$(lk_said lessons approve prl-00000000000b --replace prl-00000000000a)"; r4=$?
[ "$r1$r2$r3$r4" = 0102 ] && [ "$j1" = "[('a', 'prl-00000000000b', False), ('b', None, True)]" ] \
    && case "$c1|$c2|$c3|$c4" in *"It replaces prl-00000000000a: kept, and no run reads it."*"|only a person can take back a yes"*"|Taken back: prl-00000000000b waits for a yes again"*"prl-00000000000a is not replaced any more."*"|Usage: loki lessons"*) true ;; *) false ;; esac \
    && ok "replace-cli: approve --replaces and take-back, in loki lessons and loki memory lessons; an agent cannot take a yes back; an unknown flag changes nothing" || bad "replace-cli: rc $r1$r2$r3$r4, $j1, $c1 | $c2 | $c3 | ${c4:0:200}"

# --- EXPIRE: a yes may carry an end, a last day or the version of a package at which the lesson no longer holds (util/pr_lessons.ts parseEnd, endOf).
# Plants: endOf reads the working tree in place of git show (base); an unread version counts as past (unread); lessonStanding ignores end.state (day, version);
# approveLesson keeps an end that has passed (again).
cat > "$T/said/expire.ts" <<'LEGS'
import { brief, folder, join, L, NEW, note, OLD, put, R, refused, TASK, writeFileSync } from "./lib.ts";
const out: Record<string, unknown> = {}, git = (...a: string[]): string => Bun.spawnSync(["git", "-C", R, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...a]).stdout.toString().trim();
const has = (file: string, text: string): void => { writeFileSync(join(R, file), text); git("add", file); git("commit", "-q", "-m", file); };
const pkg = (asks: string): string => JSON.stringify({ name: "x", devDependencies: { widget: asks } });
const A = { ...note(OLD, "Return the divide error as a value") }, early = (): Date => new Date("2026-01-01T12:00:00Z"), at = (iso: string) => L.lessonStanding?.(R, null, new Date(iso))(L.loadLessons(R)[0]).stopped;
const says = (): string => L.formatLessonList(L.loadLessons(R).slice(0, 1), undefined, undefined, L.lessonStanding?.(R)).split("\n").filter((l: string) => /ended|approved by|end/.test(l)).map((l: string) => l.trim().replace(/ at 20[^;]*/, ""))[0];
put(A); L.approveLesson(R, OLD, early, { until: { date: "2026-01-31" } });
out.day = [brief(), folder(), at("2026-01-31T23:59:59Z"), at("2026-02-01T00:00:00Z"), L.loadLessons(R).length, says()];
L.approveLesson(R, OLD); out.again = [brief(), L.loadLessons(R)[0].approval.until ?? null];
has("package.json", pkg("^18.2.0")); const base18 = git("rev-parse", "HEAD");
put(A); L.approveLesson(R, OLD, undefined, { until: { package: "widget", version: "19" } });
out.ahead = [brief(), folder(), says()];
writeFileSync(join(R, "package.json"), pkg("^19.0.0")); out.base = [brief()];
git("commit", "-qam", "up"); out.version = [brief(), folder(), L.retrieveLessons(R, TASK, 20, [], base18).length, says()];
has("package.json", pkg(">=18 <20")); out.unread = [brief(), folder(), says()];
has("package.json", "{}"); out.nowhere = [brief(), says()];
const ends = (file: string, text: string, version: string): string => { has(file, text); put(A); let r = "read"; try { L.approveLesson(R, OLD, undefined, { until: { package: "widget", version } }); } catch { r = "past"; } git("rm", "-q", file); git("commit", "-qm", "gone"); return r; };
out.others = [ends("requirements.txt", "Widget[extra]==4.2.*  # why\n", "4.2"), ends("pyproject.toml", '[project]\ndependencies = ["widget~=3.1"]\n', "4"), ends("go.mod", "module x\n\nrequire (\n\twidget v1.9.0\n)\n", "1.8"), ends("Cargo.toml", '[dependencies]\nwidget = { version = "0.9" }\n', "0.9")];
out.typed = ["2026-02-30", "react", "react@", "react@^19", "soon"].map((t) => L.parseEnd?.(t) ?? null).concat([L.parseEnd?.("@scope/ui@2.1"), L.parseEnd?.("2027-03-31")]);
out.over = refused(() => L.approveLesson(R, OLD, undefined, { until: { date: "2026-01-31" } })); // a yes that would be over at once
put(A, note(NEW, "Throw the divide error, never return it", "proposed")); L.approveLesson(R, NEW, early, { replaces: [OLD], until: { date: "2026-01-31" } });
out.both = brief(); // the newer one ended: a person said the older one is replaced, so it does not come back by itself
console.log(JSON.stringify(out));
LEGS
SAID="$(said expire)"
is2 "expire: a lesson is read through its last day and not after it, in the brief and in the folder; it is kept and the list says why" day '["", "", false, true, 1, "ended: its last day was 2026-01-31; kept, and no run reads it"]'
is2 "expire: a new yes with no end lifts one that has passed" again '["a", null]'
is2 "expire: before the named version the lesson is read and the list says when it ends" ahead '["a", "a", "approved by an engineer; it ends at widget@19; package.json asks for ^18.2.0"]'
is2 "expire: the manifest is read at the commit a run starts from, never from the working tree" base '["a"]'
is2 "expire: at the named version no run reads it, a run from an older commit still does, and the list says why" version '["", "", 1, "ended: it held until widget@19, and package.json asks for ^19.0.0; kept, and no run reads it"]'
is2 "expire: a version that cannot be read leaves the lesson read, and the list says so" unread '["a", "a", "approved by an engineer; its end, widget@19, cannot be read (package.json asks for >=18 <20, which names no one version), so runs still read it"]'
is2 "expire: a package no manifest names leaves the lesson read, and the list says so" nowhere '["a", "approved by an engineer; its end, widget@19, cannot be read (no manifest at the root of this project names the package), so runs still read it"]'
is2 "expire: the manifests of Python, Go and Rust are read too" others '["past", "read", "past", "past"]'
is2 "expire: an end is a real day or a package with a version, nothing else" typed '[null, null, null, null, null, {"package": "@scope/ui", "version": "2.1"}, {"date": "2027-03-31"}]'
is2 "expire: an end that has passed already is refused and nothing is changed" over '"that end has passed already: its last day was 2026-01-31"'
is2 "expire: the older lesson does not come back by itself when the newer one ends" both '""'
said seed
e1="$(lk_said lessons approve prl-00000000000b --until 2999-01-31 --replaces prl-00000000000a)"; r1=$?
e2="$(lk_said lessons approve prl-00000000000b --until soon)"; r2=$?
e3="$(lk_said memory lessons)"; r3=$?
[ "$r1$r2$r3" = 020 ] && case "$e1|$e2|$e3" in *"Its last day is 2999-01-31."*"|Error: an end is a day (2027-03-31"*"|"*"replaced by prl-00000000000b"*"approved by an engineer at "*"; its last day is 2999-01-31"*) true ;; *) false ;; esac \
    && ok "expire-cli: approve --until takes an end, refuses what is none, and the list shows it" || bad "expire-cli: rc $r1$r2$r3, ${e1:0:300} | ${e2:0:200} | ${e3:0:600}"

# --- LABEL: a remembered lesson earns no label and holds none. The same two tasks, one that ends well and one that does not, with an approved lesson in the
# brief and without any: the label, what held it and each check result are the same. Plant: seal.ts adds a held item when lessons-injected.json has ids.
label_of() { python3 -I -c 'import json,sys
r=json.load(open(sys.argv[1])); print(json.dumps([r["verdict"], sorted(json.dumps(h, sort_keys=True) for h in r.get("held_by") or []), r.get("not_proven"), sorted([c["name"], c["result"]] for c in r.get("checks") or [])]))' "$REPO/.loki/runs/$RID/receipt.json" 2>/dev/null; }
for leg in done wrong; do
    labels=()
    for with in no yes; do
        new_repo "$T/repo-label-$leg-$with"
        [ "$with" = no ] || (cd "$REPO" && bun -e 'const [root, R] = process.argv.slice(1), fs = await import("node:fs"), { dirname } = await import("node:path"), L = await import(root + "/loki-ts/src/util/pr_lessons.ts"), text = "Keep the multiply function in calc.ts free of rounding";
const p = L.lessonsPath(R); fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify({ version: 2, lessons: [{ id: "prl-0000000000aa", text, source: { pr: "o/r#1", pr_url: "", comment_url: "x", kind: "review_comment", author: "c", path: "calc.ts" }, learned_at: "2026-10-01T00:00:00Z", uses: [], approval: { state: "approved", text_sha256: L.textSha(text) } }] }));' "$ROOT" "$REPO")
        run_engine "label-$leg-$with" "add a multiply(a, b) function to calc.ts" "E2E_STUB_MODE=$leg" E2E_STUB_FIX=noprogress
        labels+=("$(label_of)"); given="$(grep -c "free of rounding" "$PROMPTS.implement0" 2>/dev/null)"
    done
    [ -n "${labels[0]}" ] && [ "${labels[0]}" = "${labels[1]}" ] && [ "${given:-0}" -ge 1 ] && ok "label: with an approved lesson in the brief and with none, the run ends the same: ${labels[0]:0:60}" || bad "label ($leg): given $given, without ${labels[0]:0:400} | with ${labels[1]:0:400}"
done

# --- LOOP: loki improve loop (metrics/improve_loop.ts). Real stub runs first (every run above used this HOME with no loop started), then the
# driver in a HOME of its own. The ledger lives in the repository record (~/.loki/repos/<key>/improve/loop.json, storeDir in util/repo_record.ts)
# once the first run has created that record; ~/.loki/improve/<sha>/ is the place before a repository has a record: notes are kept there too since 13.46.0, a ledger never here.
LOOPJ() { python3 -I -c 'import json,sys,glob,os
p=glob.glob(sys.argv[1]+"/.loki/repos/**/improve/loop.json",recursive=True)
p+=glob.glob(sys.argv[1]+"/.loki/improve/*/loop.json")
d=json.load(open(p[0])) if len(p)==1 else None
print(eval(sys.argv[2]) if d is not None else "no-ledger:%d %s" % (len(p), " ".join(x.replace(sys.argv[1], "~") for x in p)))' "$HOME" "$1" 2>&1; }
lk_loop() { (cd "$REPO" && LOKI_NO_COMPLETIONS=1 LOKI_IMPROVE_MIN_OBSERVE=2 env -u LOKI_PR_LESSONS -u LOKI_WORKED_EXAMPLE bash "$ROOT/bin/loki" improve loop "$@" 2>&1); }
UNSET=(-u LOKI_PR_LESSONS -u LOKI_WORKED_EXAMPLE)
# Earlier legs' repositories have ledgers of their own by now; LOOPJ reads the one ledger of this HOME, so start it from none.
find "$T" "$HOME/.loki/repos" -type f \( -name loop.json -o -name history.jsonl \) -path '*/improve/*' -delete 2>/dev/null
find "$HOME/.loki/improve" -depth -type d -empty -delete 2>/dev/null # an earlier leg leaves the folder empty; one that holds anything still reads as the legacy store
new_repo "$T/repo-loop"
run_engine L1 "add a multiply(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress LOKI_IMPROVE_MIN_OBSERVE=2
echo "    L1 $RID $(outcome)"
run_engine L2 "add a divide(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress LOKI_IMPROVE_MIN_OBSERVE=2
echo "    L2 $RID $(outcome)"
# The loop starts by itself at a run end: the ledger is there before any command, it has moved nothing past observe, and the legacy store stays absent.
LDEF="$(LOOPJ 'sorted(set(c["state"] for c in d["candidates"]))')"
[ "$LDEF" = "['observe']" ] && ok "loop-default: two runs with nobody starting the loop make the ledger, and nothing is past observe" || bad "loop-default: ledger states before any loki improve loop: $LDEF"
LO="$(lk_loop)"; printf '%s\n' "$LO" | sed 's/^/    | /'
CID="$(LOOPJ '[c["id"] for c in d["candidates"] if c["kind"]=="lesson" and c["state"]=="observe"][0] if [c for c in d["candidates"] if c["kind"]=="lesson"] else "none"')"
case "$CID" in c-*) ok "loop-start: two failed runs give one lesson candidate ($CID)" ;; *) bad "loop-start: no lesson candidate: $CID" ;; esac
run_engine L3 "add a subtract(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress LOKI_IMPROVE_MIN_OBSERVE=2
R3="$RID"; B3="$(block "$PROMPTS.implement0")"
OBS3="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("improve"))' "$REPO/.loki/runs/$R3/lessons-injected.json" 2>&1)"
[ -z "$B3" ] && case "$OBS3" in *"'mode': 'observe'"*) true ;; *) false ;; esac && ok "loop-observe: a watched lesson is not in the brief and the run records it as observe" || bad "loop-observe: block '${B3:0:200}', record $OBS3"
run_engine L4 "add a power(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress LOKI_IMPROVE_MIN_OBSERVE=2
ST="$(LOOPJ '[(c["state"], c["observe"]["n"], c["observe"]["recurred"], len(d["recent"])) for c in d["candidates"] if c["id"]=="'"$CID"'"]')"
[ "$ST" = "[('ready', 2, 2, 4)]" ] && ok "loop-runend: each run end stepped the loop by itself; after two matched runs the candidate is ready ($ST)" || bad "loop-runend: candidate after runs 3 and 4: $ST"
PR="$(lk_loop promote "$CID")"; PRC=$?
[ "$PRC" = 0 ] && ok "loop-promote: loki improve loop promote puts it on trial" || bad "loop-promote: rc $PRC: $PR"
run_engine L5 "add a modulo(a, b) function to calc.ts" E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress LOKI_IMPROVE_MIN_OBSERVE=2
B5="$(block "$PROMPTS.implement0")"; printf '%s\n' "$B5" | sed 's/^/    | /'
AP5="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("improve"))' "$REPO/.loki/runs/$RID/lessons-injected.json" 2>&1)"
n5="$(printf '%s\n' "$B5" | grep -c '^- ')"
[ "$n5" = 1 ] && case "$AP5" in *"'mode': 'applied'"*) true ;; *) false ;; esac && ok "loop-trial: with LOKI_PR_LESSONS unset, the next run's brief carries the one lesson on trial and records it as applied" || bad "loop-trial: $n5 lesson lines, record $AP5"
TR="$(LOOPJ '[(c["state"], c["trial"]["n"]) for c in d["candidates"] if c["id"]=="'"$CID"'"]')"
[ "$TR" = "[('trial', 1)]" ] && ok "loop-trial: the run end counted that run in the trial tally ($TR)" || bad "loop-trial: tally after run 5: $TR"
UNSET=()
mkdir -p "$T/home-loop"
res="$(HOME="$T/home-loop" bun "$ROOT/tests/min/fixtures/improve/loop.ts" "$T/improve-loop" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "loop ${l#PASS }" ;; FAIL\ *) bad "loop ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "loop driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# KNOWLEDGE (ADR-0007 sections 3 to 5): committed repository knowledge, e10ext/knowledge_facts.ts, through fixtures/knowledge/facts.ts from source (each
# leg names its planted defect): write: false and a run with no pull request write nothing; a run delivers one new .loki-knowledge/checked/ file per fact; an uncited fact is rejected; a gone symbol is dropped at read; the run branch is never read; bidi stripped; a secret dropped; two runs
# never share a file; compaction is lossless and skips issue-text facts; LOKI_KNOWLEDGE=off; separate-pr held out of the work commit and opened alone; show and compact from the CLI.
# KNOWLEDGE.md (on by default): no loki.yaml writes a run file and the page; the first run fills setup and test from the card; a second run adds one
# line; two run files in any order give a byte-identical page; a stale page is regenerated; the AGENTS.md pointer is added once; pointer: false adds
# none; the 11.214.0 flat layout is still read; the pointer and knowledge files add no scope note; loki knowledge on|off edits loki.yaml.
# #796 and #773 (written 2026-12-11, not yet run in this suite; each plant tried once against the legs run directly): the card's setup script becomes
# numbered cited steps (plant K1: the squashed script as one fact); the first page carries the Project Model's test command (plant K2: initialFacts skips
# commands.test); knowledge-read.json is written with or without files in the folder, with LOKI_COMPARE_ID (plant K3: written only
# when files were found); a proof-harness setup script gives only the steps a person runs, cited, and a (cd x && cmd) card command reaches the page
# (plants K4: citeStep without the cd chain; K5: no heredoc skip; K6: no manifest-script citation).
# READ PATH (same driver): CLAUDE.md, rules and AGENTS.md come from the base commit, never the run branch; symlink refused; cut recorded; bidi
# stripped by the one shared function; opencode base copy; host kind per remote; rungs L0/L1/L2 with reasons through a fake exec (no network).
mkdir -p "$T/home-know"
res="$(HOME="$T/home-know" bun "$ROOT/tests/min/fixtures/knowledge/facts.ts" "$T/know-legs" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "knowledge ${l#PASS }" ;; FAIL\ *) bad "knowledge ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "knowledge driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# REVIEW THREAD OPENED AGAIN (#875): a person's reply in a thread Loki could not settle is judged like a plain comment before any run starts, and the answer
# "asks for nothing" is remembered until someone writes again; a reply that asks for something runs, a call that failed waits. No model call, no network. Planted
# faults (each seen red, then restored): pr_lessons.ts respondToReview asks for kind "comment" only (r1 runs a fix); openReviewComments ignores `seen` (r2 asks again), or reads only
# replies held at the current head (r4 and r5 run a fix for work the person has done). Comments 9 and 10 are Loki's own: LOKI_TEXT that misses either mark asks about it in every row.
cat > "$T/again.ts" <<'EOF'
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const root = process.env.T_AGAIN!, m = await import(`${process.env.ROOT}/loki-ts/src/util/pr_lessons.ts`);
const dir = `${root}/repo`, env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
mkdirSync(dir, { recursive: true });
const g = (...a: string[]): string => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", env }).trim();
g("init", "-q", "-b", "main"); writeFileSync(`${dir}/a.ts`, "export const a = 1;\n"); g("add", "a.ts"); g("commit", "-q", "-m", "base"); g("checkout", "-q", "-b", "loki/e10-orig"); g("remote", "add", "origin", "https://github.com/acme/calc.git");
let head = g("rev-parse", "HEAD"); const tried = head, seenFile = `${root}/seen.json`;
type C = { id: number; body: string; user: { login: string }; in_reply_to_id?: number; path?: string; html_url?: string };
let later: C[] = [];
const gh = async (args: string[]) => {
  const a = args.join(" "), J = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  if (a === "api repos/acme/calc/pulls/5") return J({ head: { ref: "loki/e10-orig", sha: head }, state: "open", user: { login: "lokibot" }, mergeable: true });
  if (a === "api --paginate repos/acme/calc/issues/5/comments") return J([{ id: 1, user: { login: "lokibot" }, body: "<!-- loki-receipt -->\n- Verify: `loki verify e10-orig`\n" }]);
  if (a === "api --paginate repos/acme/calc/pulls/5/comments") return J([{ id: 9, body: "<!-- loki-finding:d1 -->\nA reviewer found a fault.", path: "a.ts", user: { login: "alice" } }, { id: 10, body: "<!-- loki:deliver -->\nLoki did not merge this.", path: "a.ts", user: { login: "alice" } }, { id: 11, body: "rename x to y", path: "a.ts", user: { login: "alice" } }, { id: 12, in_reply_to_id: 11, body: `Loki could not finish.\n${m.heldMark(tried)}${m.readMark(11)}`, user: { login: "lokibot" } }, ...later]);
  if (a.startsWith("api graphql")) return J({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
  if (a === "api --paginate repos/acme/calc/pulls/5/reviews") return J([]);
  if (a === "api repos/acme/calc/collaborators/alice/permission") return J({ permission: "write" });
  return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
};
const go = async (answer: "change" | "none" | null): Promise<string> => {
  const asked: string[] = []; let fixes = 0;
  const r = await m.respondToReview(dir, "acme/calc#5", { gh, seenFile, originUrl: () => "https://github.com/acme/calc.git", fix: async () => { fixes++; return null; }, wants: async (c: { body: string }) => { asked.push(c.body); return answer; } });
  return [`asked=${asked.length}`, `fixes=${fixes}`, `unjudged=${r.unjudged}`, asked.length ? `reads=${asked[0]!.includes("The thread asked: rename x to y") && asked[0]!.endsWith(later[later.length - 1]!.body)}` : "reads=-"].join(" ");
};
const out: Record<string, string> = {};
out.r0 = await go("change"); // nothing new in the thread: it stays held at this head
later = [{ id: 13, in_reply_to_id: 11, body: "never mind, I will do this myself", user: { login: "alice" } }];
out.rx = await go(null); // the call failed: no run, asked again next time
out.r1 = await go("none"); out.r2 = await go("change"); // remembered: not asked again
const all = await m.openReviewComments(gh, "acme/calc", 5, { head, canWrite: async () => true, seen: new Set(JSON.parse(readFileSync(seenFile, "utf8")).none) });
out.left = `open=${all.open.length} held=${all.held.map((c: { id: number }) => c.id).join()}`; // still undone, and a person's to do
const push = (n: number): void => { writeFileSync(`${dir}/b.ts`, `export const b = ${n};\n`); g("add", "b.ts"); g("commit", "-q", "-m", `by hand ${n}`); head = g("rev-parse", "HEAD"); };
push(1); out.r4 = await go("change"); // the person pushed what they said they would do: the answer still stands
writeFileSync(seenFile, "{}"); push(2); out.r5 = await go("none"); // pushed before Loki looked: the reply is judged first, no run
later.push({ id: 14, in_reply_to_id: 11, body: "actually, please rename it to total", user: { login: "alice" } });
out.r3 = await go("change");
console.log(JSON.stringify(out));
EOF
mkdir -p "$T/again"; r="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" T_AGAIN="$T/again" bun "$T/again.ts" 2>&1 | tail -1)"
want='{"r0":"asked=0 fixes=0 unjudged=0 reads=-","rx":"asked=1 fixes=0 unjudged=1 reads=true","r1":"asked=1 fixes=0 unjudged=0 reads=true","r2":"asked=0 fixes=0 unjudged=0 reads=-","left":"open=0 held=11","r4":"asked=0 fixes=0 unjudged=0 reads=-","r5":"asked=1 fixes=0 unjudged=0 reads=true","r3":"asked=1 fixes=1 unjudged=0 reads=true"}'
[ "$r" = "$want" ] && ok "review thread opened again: a reply that asks for nothing starts no run and is remembered, also after the person pushes, one that asks runs, a failed judgment waits" || bad "review thread opened again gave: $r"

# store: `loki memory` with no Python: the project store subcommands are gone and say where memory is now, the learnings ones work, the removed names, no bun.
MS="$T/memstore"; mkdir -p "$MS/home" "$MS/repo"
ms() { (cd "$MS/repo" && HOME="$MS/home" LOKI_NO_COMPLETIONS=1 LOKI_TELEMETRY_DISABLED=true bash "$ROOT/bin/loki" memory "$@" 2>&1); }
for s in index timeline consolidate retrieve episode pattern skill ingest; do
    out="$(ms "$s" </dev/null)"; rc=$?
    [ "$rc" = 2 ] && grep -qF "the project store was removed; what Loki remembers is the folder .loki-knowledge/ in the checkout" <<< "$out" && ok "store: memory $s says the store is gone and where memory is" || bad "store: memory $s gave $rc: $out"
done
mkdir -p "$MS/home/.loki/learnings"; printf '{"description":"Use X"}\n{"description":"use x "}\n' > "$MS/home/.loki/learnings/patterns.jsonl"
has "store: dedupe folds the same learning" "$(ms dedupe)" "patterns: kept 1, removed 1 duplicates"
out="$(cd "$MS/repo" && env -u CI -u LOKI_AUTO_CONFIRM HOME="$MS/home" bash "$ROOT/bin/loki" memory clear 2>&1)"; rc=$?
[ "$rc" = 1 ] && grep -q "Use X" "$MS/home/.loki/learnings/patterns.jsonl" && ok "store: clear with no type deletes nothing without LOKI_AUTO_CONFIRM" || bad "store: clear gave $rc: $out"
for s in economics vectors namespace replay enable-hook disable-hook; do
    out="$(ms "$s")"; rc=$?
    [ "$rc" = 2 ] && grep -q "'loki memory $s' was removed" <<< "$out" && ok "store: memory $s exits 2 and says what to use" || bad "store: memory $s gave $rc: $out"
done
for c in memory rollback crash; do
    out="$(cd "$MS/repo" && env -i HOME="$MS/home" PATH=/usr/bin:/bin LOKI_TELEMETRY_DISABLED=true LOKI_TS_ENTRY="$T/none.js" bash "$ROOT/autonomy/loki" "$c" list </dev/null 2>&1)"; rc=$?
    [ "$rc" = 1 ] && grep -q "loki $c: needs the Bun engine" <<< "$out" && ok "store: with no engine loki $c says so and exits 1" || bad "store: no engine, loki $c gave $rc: $out"
done
# loki trust is retired: with or without the engine it exits 2 and names what replaced it, and starts nothing.
out="$(cd "$MS/repo" && env -i HOME="$MS/home" PATH=/usr/bin:/bin LOKI_TELEMETRY_DISABLED=true LOKI_CONTROL=0 bash "$ROOT/bin/loki" trust list </dev/null 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "'loki trust' was removed. Use: loki merge policy, which shows the record of each kind of change" <<< "$out" && ok "store: loki trust exits 2 and names loki merge policy" || bad "store: loki trust gave $rc: $out"

# Reviewed learning: a self-closed, a superseded and a bot-closed pull request give no rejected lesson; an unread merge gives none; a round gives one with its source.
RL="$(cd "$ROOT/loki-ts" && SRC="$ROOT/loki-ts/src" R="$T/reviewed" LOKI_PROMOTED_DIR="$T/promoted-rl" bun -e '
const L = await import(process.env.SRC + "/util/pr_lessons.ts"), fs = await import("node:fs"), { execFileSync } = await import("node:child_process"), R = process.env.R;
fs.mkdirSync(R, { recursive: true }); execFileSync("git", ["-C", R, "init", "-q"]); fs.writeFileSync(R + "/AGENTS.md", "x\n");
const ask = { user: { login: "dana" }, state: "CHANGES_REQUESTED", submitted_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/o/r/pull/1#r1", body: "Please validate the input before using it here" };
const seen = [], reviews = { 1: [ask], 2: [ask], 3: [ask], 4: [ask], 5: [], 6: [{ ...ask, html_url: "https://github.com/o/r/pull/6#r1" }], 11: [ask], 12: [{ ...ask, state: "APPROVED" }], 13: [] };
const closedBy = { 1: { login: "author" }, 2: { login: "dana" }, 3: { login: "x[bot]", type: "Bot" }, 4: { login: "dana" } };
const gh = async (args) => { const u = args[args.length - 1], n = Number(/(?:pulls|issues)\/(\d+)/.exec(u)?.[1] ?? 0), j = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" }); seen.push(u);
  if (u.includes("?state=closed")) return j([13, 12, 11].map((k) => ({ number: k, merged_at: `2026-02-${k}T00:00:00Z`, user: { login: "author" } })));
  if (u.includes("/issues/")) return j(u.endsWith("/comments") ? (n === 2 ? [{ body: "Closing in favor of #9" }] : []) : { closed_by: closedBy[n] });
  if (u.endsWith("/reviews")) return j(reviews[n]);
  if (u.endsWith("/comments")) return j([]);
  if (u.endsWith("/commits")) return j(n === 6 ? [{ sha: "c", parents: [], commit: { committer: { date: "2026-01-03T00:00:00Z" } } }] : n <= 4 ? [{ sha: "c", parents: [], commit: { message: "x\n\nLoki-Run: r1", committer: { date: "2026-01-01T00:00:00Z" } } }] : []);
  return j({ merged_at: n <= 4 ? null : "2026-02-01T00:00:00Z", state: "closed", body: "", user: { login: "author" } }); };
const out = [];
for (const n of [1, 2, 3, 4, 5, 6]) { const r = await L.learnFromPr(R, `o/r#${n}`, gh); out.push([r.added, r.unread ?? false, (r.reason ?? "").split("merge ")[1] ?? ""]); }
const l = L.loadLessons(R), met = l.find((x) => x.source.pr === "o/r#6");
seen.length = 0; const rec = await L.learnRecent(R, "o/r", 2, gh);
console.log(JSON.stringify([out.map((x) => x[0]), out[4][1], l.find((x) => x.source.pr === "o/r#4")?.kind, out[0][2], out[1][2], out[2][2], met?.source.how, !!met?.approval?.proposal?.line?.includes("asked and met in review"), rec.unread, seen.includes("repos/o/r/pulls/13/comments")]));' 2>&1)"
want='[[0,0,0,1,0,1],true,"rejected","by its author; no lesson.","and names a newer pull request; no lesson.","by a bot; no lesson.","asked_and_met",true,1,false]'
[ "$(printf '%s' "$RL" | tail -n 1)" = "$want" ] && ok "reviewed learning: closed in silence or as a duplicate teaches no rejection, an unread merge teaches nothing, a met ask says so" || bad "reviewed learning: $(printf '%s' "$RL" | tail -n 3 | cut -c1-400)"

# memory learn --recent: the pull request list is read but the calls for each one fail, so the command fails.
LR="$T/learn-unread"; mkdir -p "$LR/bin" "$LR/home" "$LR/repo"; git -C "$LR/repo" init -q
cat > "$LR/bin/gh" <<'EOF'
#!/bin/sh
case "$*" in *"?state=closed"*) echo '[{"number":1,"merged_at":"2026-02-01T00:00:00Z","user":{"login":"author"}}]' ;; *) echo "HTTP 502" >&2; exit 1 ;; esac
EOF
chmod +x "$LR/bin/gh"
out="$(cd "$LR/repo" && HOME="$LR/home" PATH="$LR/bin:$PATH" LOKI_PROMOTED_DIR="$LR/promoted" SRC="$ROOT/loki-ts/src" bun -e '
const m = await import(process.env.SRC + "/commands/memory.ts");
process.exit(await m.runMemory(["learn", "--recent", "1", "--repo", "o/r"]));' 2>&1)"; rc=$?
[ "$rc" = 1 ] && grep -qF "o/r#1: error:" <<< "$out" && ok "memory learn --recent: a pull request that could not be read exits 1" || bad "memory learn --recent with unreadable pull requests gave $rc: $out"

# Update and check again (fixtures/update-head.ts): a pull request behind its target, against a local bare repository and a stub run.
mkdir -p "$T/update-head/home"
res="$(HOME="$T/update-head/home" bun "$ROOT/tests/min/fixtures/update-head.ts" "$ROOT" "$T/update-head" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "update: ${l#PASS }" ;; FAIL\ *) bad "update: ${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 25 ] || bad "update: expected 25 legs: $(tail -5 <<< "$res")"

# Why and how questions (fixtures/address-answer.ts): answered from the run's record, with no run.
mkdir -p "$T/address-answer/home"
res="$(HOME="$T/address-answer/home" bun "$ROOT/tests/min/fixtures/address-answer.ts" "$ROOT" "$T/address-answer" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "answer: ${l#PASS }" ;; FAIL\ *) bad "answer: ${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 11 ] || bad "answer: expected 11 legs: $(tail -5 <<< "$res")"

# MERGED-IN (util/base_guard.ts mergedIn): the real engine on a pull request branch, started as `loki address` starts it. The branch adds multiply() with a test. Main
# gains a file with a test, a CI file, a test setting and a dropped assertion, all of them holds when they are read as the run's own. mi <name> <main also changes calc.ts: 1 or 0>
# <what the session does after its git merge> -> the receipt's verdict | own files | what holds it; MI_REC is the receipt.
MI="$T/merged-in"; mkdir -p "$MI"
mig() { git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main "$@"; }
MI_BOTH='export function multiply(a: number, b: number): number {\n  return a * b;\n}\nexport function divide(a: number, b: number): number {\n  return a / b;\n}\n'
mi() {
    local d="$MI/$1" fn
    mkdir -p "$d/home"; mig init -q --bare "$d/o.git"; mig clone -q "$d/o.git" "$d/w" 2>/dev/null
    git -C "$d/w" config user.name t; git -C "$d/w" config user.email t@example.invalid
    (   cd "$d/w" || exit 1; mig checkout -q -B main; cp "$FIX/repo/bunfig.toml" .
        printf 'export function add(a: number, b: number): number {\n  return a + b;\n}\n' > calc.ts
        printf 'import { expect, test } from "bun:test";\nimport { add } from "./calc";\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n  expect(add(0, 0)).toBe(0);\n});\n' > calc.test.ts
        printf '.loki/\n' > .gitignore; mig add -A; mig commit -qm first; mig push -q origin main; mig checkout -q -b pr
        printf 'export function multiply(a: number, b: number): number {\n  return a * b;\n}\n' >> calc.ts
        printf 'import { expect, test } from "bun:test";\nimport { multiply } from "./calc";\ntest("multiply", () => { expect(multiply(3, 4)).toBe(12); });\n' > multiply.test.ts
        [ -z "${MI_BRANCH:-}" ] || eval "$MI_BRANCH"
        mig add -A; mig commit -qm "the change"; mig push -q origin pr; mig checkout -q main
        printf 'export const twice = (n: number): number => n * 2;\n' > twice.ts
        printf 'import { expect, test } from "bun:test";\nimport { twice } from "./twice";\ntest("twice", () => { expect(twice(2)).toBe(4); });\n' > twice.test.ts
        mkdir -p .github/workflows; printf 'on: push\n' > .github/workflows/ci.yml; printf '\n[test]\ncoverage = false\n' >> bunfig.toml
        sed -i.bak '/add(0, 0)/d' calc.test.ts; rm -f calc.test.ts.bak
        if [ "$2" = 1 ]; then printf 'export function divide(a: number, b: number): number {\n  return a / b;\n}\n' >> calc.ts
            printf 'import { expect, test } from "bun:test";\nimport { divide } from "./calc";\ntest("divide", () => { expect(divide(8, 2)).toBe(4); });\n' > divide.test.ts; fi
        mig add -A; mig commit -qm "main moves"; mig push -q origin main; mig checkout -q pr; mig fetch -q origin ) || { bad "merged in $1: the repository could not be made"; return; }
    [ -z "${MI_SIDE:-}" ] || (cd "$d/w" && eval "$MI_SIDE")
    MI_OUT="$(cd "$d/w" && env -u LOKI_PROVIDER HOME="$d/home" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" LOKI_NO_COMPLETIONS=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$d/k.pem" LOKI_PR_BASE=pr LOKI_ADDRESS_BASE="${MI_TARGET:-main}" LOKI_CONTROL=0 \
        E2E_STUB_MODE=merge E2E_STUB_MERGE_DO="$3" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "The branch pr is behind main. Merge origin/main into the current branch with git merge, change nothing else, and keep every test passing." --no-pr </dev/null 2>&1)"
    MI_REC="$(ls "$d"/w/.loki/runs/e10-*/receipt.json 2>/dev/null | head -1)"
    MI_GOT="$(python3 -I - "$MI_REC" <<'PY' 2>&1 | tail -1
import json, sys
r = json.load(open(sys.argv[1])); j = r.get("judged_from")
print("%s | %s | %s" % (r["verdict"], ",".join(j["own_files"]) if j else "whole", "; ".join(sorted("%s=%s" % (h.get("rule") or h["kind"], h["detail"]) for h in r.get("held_by", [])))))
PY
)"
}

MI_ADD='export function add(a: number, b: number): number {\n  return a + b;\n}\n'
MI_GIT='g() { git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }; '
mi_said() { bad "$1: $MI_GOT"; printf '%s\n' "$MI_OUT" | tail -12; }
# the target alone. Plants: seal.ts mergedIn given null (the whole of base..head: main's files are held); seal.ts mergeOnly note left out (nothing says why it is not VERIFIED)
mi plain 0 ""
[ "$MI_GOT" = "NOT_PROVEN |  | target merged in=the target merged in, and nothing in it is this run's" ] && grep -q '^Outcome:    TESTED$' <<< "$MI_OUT" \
    && ok "merged in: a merge of the target alone proves nothing and holds nothing of main's; it reads TESTED, never VERIFIED or FAILED" || mi_said "merged in, plain"
[ "$(python3 -I -c 'import json,hashlib,subprocess,sys; r=json.load(open(sys.argv[1])); d=subprocess.run(["git","-C",sys.argv[2],"diff-tree","-r","-z","--raw","--no-renames","--no-abbrev","-O/dev/null",r["base_sha"],r["head_sha"],"--",".",":(exclude).loki"],capture_output=True).stdout; print(r["judged_from"]["ours"]==r["base_sha"] and hashlib.sha256(d).hexdigest()==r["diff_sha256"] and b"twice.ts" in d)' "$MI_REC" "$MI/plain/w")" = True ] \
    && ok "merged in: the receipt's base and diff hash are still the whole of base..head, and judged_from names the branch" || mi_said "merged in, hash"
# a test that failed on the branch before the merge fails after it: the merge is not blamed, and nothing says every check passes. Plant: hold_labels.ts displayFactsOf without mergeAlone (TESTED)
MI_BRANCH='sed -i.bak "s/a + b/a - b/" calc.ts; rm -f calc.ts.bak' mi old 0 ""
[ "$MI_GOT" = "NOT_PROVEN |  | target merged in=the target merged in, and nothing in it is this run's" ] && grep -q '^Outcome:    NOT PROVEN$' <<< "$MI_OUT" && ! grep -q 'every check that ran passes' <<< "$MI_OUT" \
    && ok "merged in: a merge of the target alone with an older failure is not blamed for it and does not read TESTED" || mi_said "merged in, older failure"
# a conflict resolved with both sides kept: only the conflicted file is the run's
mi both 1 "$MI_GIT printf '$MI_ADD$MI_BOTH' > calc.ts; g add -A; g commit -qm merged"
[[ "$MI_GOT" == "NOT_PROVEN | calc.ts | "* || "$MI_GOT" == "VERIFIED | calc.ts | "* ]] && ! grep -Eq 'conflict resolution|ci\.yml|bunfig|weakened|configuration' <<< "$MI_GOT" \
    && ok "merged in: a conflict resolved with both sides kept is judged on that file alone" || mi_said "merged in, both kept"
# a resolution that leaves the branch's function out: its test fails; with the test taken out too no check fails. Plant: resolutionLost returns [] (the second is held by nothing that names it)
mi drop 1 "$MI_GIT g checkout -q --theirs calc.ts; g add -A; g commit -qm merged"
[[ "$MI_GOT" == "FAILED | calc.ts | "* ]] && ok "merged in: a resolution that drops the branch's function is FAILED" || mi_said "merged in, dropped"
mi quiet 1 "$MI_GIT g checkout -q --theirs calc.ts; g rm -qf multiply.test.ts; g add -A; g commit -qm merged"
[[ "$MI_GOT" == "NOT_PROVEN | calc.ts,multiply.test.ts | "*"calc.ts does not hold all that the branch added there: multiply"* ]] && ok "merged in: a resolution that drops the function and its test is held by name" || mi_said "merged in, dropped with its test"
mi ours 1 "$MI_GIT g checkout -q --ours calc.ts; g rm -qf divide.test.ts; g add -A; g commit -qm merged"
[[ "$MI_GOT" == "NOT_PROVEN | "*"calc.ts is as the branch had it, so what the target changed there is left out"* ]] && ok "merged in: a resolution that leaves the target's side out is held by name" || mi_said "merged in, target dropped"
# one side deleted the file and the run kept the other's as it was: git's own tree reads the same, and it is still the run's choice. Plant: base_guard.ts mergedIn without `settled`
MI_BRANCH='rm calc.test.ts' mi settled 0 "$MI_GIT g add -A; g commit -qm merged"
[[ "$MI_GOT" == "NOT_PROVEN | calc.test.ts | "* ]] && ! grep -q 'target merged in' <<< "$MI_GOT" && ok "merged in: a conflict settled as one side had it is the run's own" || mi_said "merged in, settled as one side"
# the target cannot be read: the merge is held by name and all of it is judged. Plant: seal.ts unread left out of verifyNotProven
MI_TARGET=gone mi unread 0 ""
[[ "$MI_GOT" == "NOT_PROVEN | whole | "*"merge not read=the run's own part of a merge could not be read: origin/gone"* ]] && ok "merged in: a merge that cannot be told apart is held, never VERIFIED" || mi_said "merged in, not read"
# work beside the merge, and a side branch that is not on the target. Plant: base_guard.ts mergedIn takes every parent for the target (the side branch reads as nothing of the run's)
mi extra 0 "$MI_GIT printf 'export const spare = (n: number): number => n + 7;\n' > spare.ts; g add -A; g commit -q --amend --no-edit"
[[ "$MI_GOT" == "NOT_PROVEN | spare.ts | "* ]] && ! grep -q 'target merged in' <<< "$MI_GOT" && grep -q spare <<< "${MI_GOT##* | }" && ok "merged in: an edit slipped into the merge commit is the run's own" || mi_said "merged in, extra edit"
MI_SIDE='mig checkout -q -b side; printf "export const hid = (n: number): number => n + 9;\n" > hid.ts; mig add -A; mig commit -qm side; mig checkout -q pr' mi side 0 "$MI_GIT g merge -q --no-edit side"
[[ "$MI_GOT" == "NOT_PROVEN | hid.ts | "* ]] && ! grep -q 'target merged in' <<< "$MI_GOT" && ok "merged in: a side branch the target does not have is the run's own" || mi_said "merged in, side branch"
# a test that failed on the branch already and passes on the target: the resolution kept the wrong side. Plant: seal.ts fineThere is [] (the failure is excused as old)
MI_BRANCH='sed -i.bak -e "s/a + b/a - b/" -e "s:^}\$:} // done:" calc.ts; rm -f calc.ts.bak' mi wrong 1 "$MI_GIT printf 'export function add(a: number, b: number): number {\n  return a - b;\n}\n$MI_BOTH' > calc.ts; g add -A; g commit -qm merged"
[[ "$MI_GOT" == "FAILED | calc.ts | "* ]] && ok "merged in: a check the target passes and the resolved merge fails is not an old failure" || mi_said "merged in, wrong side"

# Outside results against hold kinds, and how far a run's record is trusted (metrics/improve_causes.ts), in a HOME of its own.
mkdir -p "$T/home-held" "$T/held"
res="$(HOME="$T/home-held" bun "$ROOT/tests/min/fixtures/contradicted-holds.ts" "$T/held" 2>&1)"
[ "$(grep -c '^PASS ' <<<"$res")" = 3 ] && ! grep -q '^FAIL ' <<<"$res" && ok "contradicted holds: ranking follows the outside results, events give the receipt's kinds, a forged, swapped or broken record reads broken" || bad "contradicted holds: $res"

# Connect many repositories at once (loki knowledge add on a company): the command's stand-in cases and the Hub routes behind it.
mkdir -p "$T/connect-many/home" "$T/connect-hub/home"
res="$(HOME="$T/connect-many/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/connect-many.ts" "$T/connect-many" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in OK\ *) ok "connect many: ${l#OK }" ;; NO\ *) bad "connect many: ${l#NO }" ;; esac; done <<< "$res"
{ [ "$rc" = 0 ] && grep -q '^OK ' <<< "$res"; } || bad "connect many: the driver did not finish (rc $rc): $(tail -3 <<< "$res")"
res="$(HOME="$T/connect-hub/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/connect-hub.ts" "$ROOT" "$T/connect-hub" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in PASS\ *) ok "connect on the Hub: ${l#PASS }" ;; FAIL\ *) bad "connect on the Hub: ${l#FAIL }" ;; esac; done <<< "$res"
{ [ "$rc" = 0 ] && grep -q '^PASS ' <<< "$res"; } || bad "connect on the Hub: the driver did not finish (rc $rc): $(tail -3 <<< "$res")"

finish
