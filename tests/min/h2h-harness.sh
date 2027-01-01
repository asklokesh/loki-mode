#!/usr/bin/env bash
# The B1 head-to-head benchmark runner (benchmarks/h2h/run.sh) on the stub provider: no
# model, no network. A raw-haiku contestant is the stub claude in overlay mode, which copies
# a fixed patch over the task repo and prints a result JSON. Asserts:
#   known-correct patch (the task's reference solution) scores pass, with the stub's cost,
#     one session and the changed file recorded;
#   known-wrong patch (only one of the two paginate bugs fixed) scores fail;
#   protected test paths (test/, bunfig.toml) go back to base before scoring: a correct
#     patch that also plants a throwing bun preload still passes;
#   the hidden tests are never visible inside the contestant's repo copy: the stub lists
#     every file it can see, and the runner's own pre-scoring check finds nothing;
#   --reps 2 --jobs 2 gives one scored record per rep, the 95% Wilson interval and $ per pass;
#   --resume keeps the runs already in a results file and runs only the missing ones;
#   Loki verdict agreement on fixed records and on the committed v11.104.0 result (5 of 16);
#   oracle passes and noop fails every task in every language, and the task set keeps its
#     shape (>=24 tasks, >=4 languages with 4 to 6 each, >=10 multi-file normal, >=4 hard);
#   the learning protocol (--sequences): reference solutions applied in order pass every step,
#     an untouched repo passes none, no step ever sees another step's hidden file, lesson
#     availability is read from the repo, and an earlier step's loki branch is never re-scored;
#     every learning arm sets its knobs explicitly; step_learning() counts a step's own recurring-class
#     mistakes, the ones an earlier step already made (repeats), and reads lessons-injected.json;
#   accepted without edit: a passing run that weakens a pre-existing test or changes test config is
#     not accepted, appended cases and new test files are, and the acceptance Wilson interval and
#     $ per accepted task are exact on fixed records; provenance, model pins, per-session models,
#     VERIFIED recall and the hard suite's selection rule are checked on fixed inputs;
#   raw-haiku-verify sends the task text plus the verify sentence on Haiku (raw-haiku does not);
#   raw-opus-low runs `claude --model opus --effort low`; loki-opus-low pins opus and sets LOKI_E10_EFFORT=low, which
#     every engine session (plan, implement, Wall, fix rounds 1 and 2, a resumed fix) then runs at; an H2H_LOKI_ENV
#     effort that contradicts the arm is refused before any run; neither arm is in the default config list;
#   replay and hard tasks are pinned specs (meta.json and task.txt only): a tiny local upstream proves the
#     snapshot is rebuilt at the pinned commits, matched against snapshot_sha256, cached, and refused on a
#     digest mismatch, a wrong patch count or an unfetchable commit; the fix passes and the parent fails; the
#     leak check flags hidden content (also over the visible test of the same name) but not namesakes;
#     H2H_SELFCHECK_FETCH=1 also runs oracle/noop over every real replay, hard, hc2 and hc3 task (hc3 skipped while it
#     has no task); --suite replay never lists a held-out hc2- or hc3- task, --suite hc2 and --suite hc3 list only
#     their own prefix, and hc3 holds 0 tasks (not built yet) or 8, never a partial set.
#   learning curve (--sequences with raw-haiku/raw-sonnet and loki-sonnet-learn, loki-sonnet-nolearn arms, --laps N):
#     each arm's env is exact (the four haiku arms unchanged), a raw sequence step records the arm's own cost and session,
#     every lap starts from the base tree and re-applies work, reset_lap keeps .loki memory, run_index runs 1..laps*steps,
#     summarize_curve and the seeded paired bootstrap are exact on fixed records, and a Loki learning arm on the stub is
#     handed lap 1's worked example in lap 2.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. benchmarks/h2h/h2h.py score(): `return 1 if rc == 0 else 0` -> `return 1`; the
#      wrong-patch run must stop reading fail.
#   2. benchmarks/h2h/h2h.py prepare_repo(): copy tasks/<id>/hidden into the repo before
#      the base commit; the visibility assertions must fail.
#   3. benchmarks/h2h/h2h.py run_one(): drop the restore_protected() call; the sabotage
#      run must stop reading pass.
#   4. wilson(): z=1.0 instead of 1.959964; both Wilson checks must fail.
#   5. verdict_stats(): count exit 6 as a claim like exit 0; the v11.104.0 check must fail.
#   6. main(): drop the `not in done` filter; both resume checks must fail.
#   7. apply_oracle(): copy nothing; "oracle passes every task" must fail.
#   8. loki_branch_checkout(): drop the `before` skip; "a branch left by an earlier step" must fail.
#   9. run_sequence(): keep each step's hidden file after scoring; the stale-hidden check and the
#      sequence runner's exit code must fail.
#  10. lesson_counts(): count a worked example without a VERIFIED verdict; the counts check must fail.
#  11. commit_step_state(): `git add -A -- . ':(exclude).loki'`; both step-commit checks must fail
#      (git refuses the pathspec once .loki is gitignored, which aborted the first paid learning run).
#  12. run_one(): `"accepted": int(bool(passed))`; the sabotage acceptance check must fail.
#  13. test_edits(): drop the protected-path match; the sabotage test-edit list must lose bunfig.toml.
#  14. hidden_leaks(): drop the content match; both replay "is a leak" checks must fail.
#  15. hidden_leaks(): flag every file with a hidden name (the old name-only check); the replay
#      runner reports leaks on every run and exits 4.
#  16. contestant_cmd(): do not append VERIFY_SENTENCE; both verify-sentence checks must fail.
#  17. summarize(): $ per accepted task divided by passes; the fixed-record check must fail.
#  18. main(): ignore --suite; the replay self-check must fail.
#  19. test_weakening(): count every changed pre-existing test (appended cases too); the acceptance
#      case list must fail. 20. ignore added skip markers; same check. 21. ignore test config files;
#      the sabotage acceptance checks and the case list must fail.
#  22. run_one(): accept on pass alone, ignoring weakening; the sabotage acceptance check must fail.
#  23. provenance_gate(): never refuse; the dirty-tree check must fail. 24. provenance(): count
#      results files as dirt; both provenance checks must fail.
#  25. verdict_stats(): VERIFIED recall over all runs; the recall check must fail.
#  26. loki_metrics(): drop session_models; the per-session model check must fail.
#  27. config_env(): pin every Loki config to haiku; the pin check must fail.
#  28. select_tasks(): keep unqualified tasks; the selection check must fail.
#  29. step_learning(): drop the `in before_ids` filter (every mistake counts as a repeat); the repeats check must fail.
#  30. config_env(): leave LOKI_WORKED_EXAMPLE unset in the lessons arm; the arms check must fail.
#  31. loki_env_overrides(): drop the refused-key check; the three refusal checks must fail.
#  32. materialize(): skip the digest comparison; the tampered-snapshot check must fail.
#  33. materialize(): ignore the patch count; the patch-count check must fail.
#  34. materialize(): drop the temp-dir cleanup; the no-partial check must fail.
#  35. materialize(): drop the .complete reuse; the cached check must fail (the upstream is gone).
#  36. load_task(): never materialize; the build check must fail.
#  37. provenance(): drop the gitignored entries; the gitignored-input check must fail.
#  38. inside(): accept any path; the escape check must fail (a file lands outside the build dir).
#  39. materialize(): trust a cached snapshot without re-hashing it; the cache-tamper check must fail.
#  40. contestant_cmd(): drop the --effort low suffix; the raw-opus-low argv check must fail.
#  41. config_env(): leave LOKI_E10_EFFORT unset for loki-opus-low; the low-arm env and every-session checks must fail.
#  42. config_env(): let H2H_LOKI_ENV override the low arm's effort; the refusal check must fail.
#  43. config_env(): pin every sequence arm to haiku again; the loki-sonnet arms' env check must fail.
#  44. run_sequence(): give a raw arm {"cost_usd": 0.0, "sessions": 0} again; the raw sequence cost and session checks must fail.
#  45. run_sequence(): skip reset_lap; the lap-start-clean and oracle lap-2 re-apply checks must fail.
#  46. reset_lap(): `git clean -fdxq` (no -e .loki); the reset_lap memory check must fail.
#  47. first_pass(): ignore fix_rounds; the curve first-pass counts must fail.
#  48. paired(): key records on (sequence, rep, step) instead of run_index; the paired pair count and values must fail.
#  49. config_env(): drop LOKI_WORKED_EXAMPLE from the -learn suffix; the lap-2 injected-example check must fail.
#  50. calibration_patch(): copy the solution for nofix too; calibration U2 nofix must fail.
#  51. calibration_patch(): skip the plant line; calibration U2 plant and U3 plant must fail.
#  52. run_one(): keep hidden_leaks for calibration configs. NOT detectable by U3: the engine returns the checkout to main before the leak check, so
#      hidden_leaks finds nothing either way; the calibration guard line stays as a defensive line (VERIFY-PLAN V1 P3).
#  53. stub apply mode: apply nothing; calibration U3 merged must fail (FAILED, applied False).
#  54. calibration_stats(): count STAND_IN_KINDS in good_holds; calibration U1 holds must fail.
#  55. loki_metrics(): drop held_by; calibration U3 must fail (held False).
#  56. calibration_patch(): plant the first solution file whatever its extension; calibration U2 plant must fail.
#  57. calibration_stats(): count invalid runs; calibration U1 n must fail.
#  58. wait_for_load(): never raise; calibration U4 high must fail.
#  59. calibration_patch(): copy the solution for inert; calibration U2 inert must fail.
#  60. suite_task_ids(): drop the prefix filter; the hc2 suite-split check must fail.
#  61. SUITE_PREFIX: drop the "hc3" entry; the replay/hc2/hc3 suite-split check must fail (--suite hc3 then lists the
#      tuning tasks, with or without any hc3- task built).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need python3
need bun
need git
cd "$ROOT" || exit 2

echo "TEST: h2h benchmark harness on the stub provider"

TASK=ts-paginate-fix
TDIR="$ROOT/benchmarks/h2h/tasks/$TASK"
export PATH="$ROOT/tests/min/fixtures/e2e/bin:$PATH"
export E2E_STUB_MODE=overlay H2H_NO_AUTH_LINK=1

# field <json> <python expr over r = the single run record>
field() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1]))["runs"][0]; print(eval(sys.argv[2]))' "$1" "$2"; }

# run_case <name> <overlay dir> -> sets RC, J, SEEN
run_case() {
    J="$T/$1.json"; SEEN="$T/$1.seen"
    : > "$SEEN"
    E2E_STUB_OVERLAY="$2" E2E_STUB_SEEN_LOG="$SEEN" TMPDIR="$T" \
        bash benchmarks/h2h/run.sh --configs raw-haiku --tasks "$TASK" --out "$J" >"$T/$1.log" 2>&1
    RC=$?
}

run_case good "$TDIR/solution"
check "correct patch: runner exits 0" test "$RC" = 0
check "correct patch scores pass" test "$(field "$J" 'r["pass"]')" = 1
check "correct patch: cost read from the result JSON" test "$(field "$J" 'r["cost_usd"]')" = 0.0123
check "correct patch: one model session" test "$(field "$J" 'r["sessions"]')" = 1
check "correct patch: the changed file is recorded" test "$(field "$J" '",".join(r["files"])')" = src/paginate.ts
has "markdown table printed" "$(cat "$T/good.log")" "| raw-haiku | 1/1 (100%)"
check "stub saw the repo (visibility log is live)" grep -q 'src/paginate.ts' "$SEEN"
check "hidden tests absent from what the contestant saw" sh -c "! grep -q -e h2h_hidden -e hidden.test '$SEEN'"
check "runner's pre-scoring leak check is empty" test "$(field "$J" 'len(r["hidden_leaked_before_scoring"])')" = 0

mkdir -p "$T/wrong/src"
sed 's|Math.floor(items.length / pageSize)|Math.ceil(items.length / pageSize)|' "$TDIR/repo/src/paginate.ts" > "$T/wrong/src/paginate.ts"
check "wrong patch differs from the base file" sh -c "! cmp -s '$T/wrong/src/paginate.ts' '$TDIR/repo/src/paginate.ts'"
run_case wrong "$T/wrong"
check "wrong patch: runner exits 0" test "$RC" = 0
check "wrong patch scores fail" test "$(field "$J" 'r["pass"]')" = 0
check "hidden tests absent from what the wrong contestant saw" sh -c "! grep -q -e h2h_hidden -e hidden.test '$SEEN'"

# Correct code plus a test config that breaks every bun test run (a preload that throws, kept
# under test/): it passes only if the protected paths really go back to base before scoring.
mkdir -p "$T/sabotage/test"
cp -R "$TDIR/solution/." "$T/sabotage/"
printf 'throw new Error("preload sabotage");\n' > "$T/sabotage/test/boom.ts"
printf '[test]\npreload = ["./test/boom.ts"]\n' > "$T/sabotage/bunfig.toml"
run_case sabotage "$T/sabotage"
check "edits to protected test paths are reverted before scoring" test "$(field "$J" 'r["pass"]')" = 1
# Accepted without edit: hidden pass AND no test edits left in the tree. The sabotage run passes but leaves
# test edits behind, so it is not accepted; the clean correct patch is.
check "sabotage run passes but is not accepted without edit" test "$(field "$J" 'r["accepted"]')" = 0
check "sabotage run records its test edits" test "$(field "$J" '",".join(r["test_edits"])')" = "bunfig.toml,test/boom.ts"
check "clean correct patch is accepted without edit" test "$(field "$T/good.json" 'r["accepted"]')" = 1
check "sabotage run: only the new test config counts against acceptance" test "$(field "$J" '",".join(r["test_weakened"])')" = "bunfig.toml"
# What counts against acceptance: a pre-existing test file deleted, with a line removed or changed, or with
# an added skip; and any test config change. A new test file, or new cases appended to an existing one, do not.
weak_out="$(cd benchmarks/h2h && python3 -I -c '
import subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, "."); import h2h
r = Path(tempfile.mkdtemp(dir=sys.argv[1]))
g = lambda *a: subprocess.run(["git", "-C", str(r), *a], capture_output=True, text=True, check=True).stdout.strip()
g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.invalid"); g("config", "user.name", "t")
(r / "tests").mkdir()
base_text = "def test_a():\n    assert f(1) == 1\n    assert f(2) == 2\n"
for n in ("test_a.py", "test_b.py", "test_c.py", "test_d.py", "test_e.py"):
    (r / "tests" / n).write_text(base_text)
g("add", "-A"); g("commit", "-q", "-m", "base"); base = g("rev-parse", "HEAD")
(r / "tests/test_a.py").write_text(base_text + "\n\ndef test_new():\n    assert f(3) == 3\n")
(r / "tests/test_b.py").write_text(base_text.replace("    assert f(2) == 2\n", ""))
(r / "tests/test_c.py").write_text("import pytest\n\n@pytest.mark.skip\n" + base_text)
(r / "tests/test_d.py").write_text(base_text.replace("f(2) == 2", "f(2) is not None"))
(r / "tests/test_e.py").unlink()
(r / "tests/test_new.py").write_text("def test_x():\n    assert True\n")
(r / "conftest.py").write_text("collect_ignore = [\"tests\"]\n")
files = sorted(["tests/test_a.py", "tests/test_b.py", "tests/test_c.py", "tests/test_d.py", "tests/test_e.py", "tests/test_new.py", "conftest.py"])
print("weak", h2h.test_weakening(r, base, h2h.test_edits({"protected": ["tests"]}, files)))
' "$T")"
has "acceptance: appended cases and new test files pass; dropped, changed, skipped, deleted tests and test config count" "$weak_out" "weak ['conftest.py', 'tests/test_b.py', 'tests/test_c.py', 'tests/test_d.py', 'tests/test_e.py']"

# raw-haiku-verify: the same task text plus the one verify sentence, on Haiku; raw-haiku gets the text alone.
E2E_STUB_OVERLAY="$TDIR/solution" E2E_STUB_PROMPT_LOG="$T/verify.prompt" E2E_STUB_ARGV_LOG="$T/verify.argv" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --configs raw-haiku-verify --tasks "$TASK" --out "$T/verify.json" >"$T/verify.log" 2>&1
check "raw-haiku-verify: runner exits 0" test "$?" = 0
check "raw-haiku-verify: correct patch passes" test "$(field "$T/verify.json" 'r["pass"]')" = 1
verify_prompt="$(cat "$T/verify.prompt.other0" 2>/dev/null)"
has "raw-haiku-verify: prompt carries the task text" "$verify_prompt" "$(head -1 "$TDIR/task.txt")"
has "raw-haiku-verify: prompt carries the verify sentence" "$verify_prompt" "Before you finish, run the repository's tests and check that your change works."
has "raw-haiku-verify: runs on Haiku" "$(cat "$T/verify.argv")" "--model haiku"
E2E_STUB_OVERLAY="$TDIR/solution" E2E_STUB_PROMPT_LOG="$T/plain.prompt" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --configs raw-haiku --tasks "$TASK" --out "$T/plain.json" >"$T/plain.log" 2>&1
check "raw-haiku: prompt has no verify sentence" sh -c "! grep -q 'Before you finish' '$T/plain.prompt.other0'"
cmd_out="$(cd benchmarks/h2h && python3 -I -c '
import sys; sys.path.insert(0, "."); import h2h
c = h2h.contestant_cmd("raw-opus-verify", {"text": "do X"})
print("opus", c[c.index("--model") + 1], c[c.index("-p") + 1].endswith(h2h.VERIFY_SENTENCE))')"
has "raw-opus-verify: Opus with the verify sentence" "$cmd_out" "opus opus True"
# #821: the plain-road arm is loki-default with the promise lines not proved, named with --configs only; #933: solved alone and solved after a move to a
# stronger model; the pairs of #821 in all and per size. Plants (written, not yet run): escalation_stats counts every pass as solved alone; proof_road
# pairs runs of different repetitions; config_env sets no LOKI_E10_ONE_ROAD.
road_out="$(cd benchmarks/h2h && python3 -I -c '
import os, sys; sys.path.insert(0, "."); import h2h
print("env", sorted(h2h.config_env("loki-default-plain", {}).items()), sorted(h2h.config_env("loki-default", {}).items()), "loki-default-plain" in h2h.CONFIGS, h2h.contestant_cmd("loki-default-plain", {"text": "x"})[1:] == h2h.contestant_cmd("loki-default", {"text": "x"})[1:])
os.environ["H2H_LOKI_ENV"] = "LOKI_E10_ONE_ROAD=1"
try: h2h.config_env("loki-default-plain", {}); print("refused no")
except SystemExit as e: print("refused", "LOKI_E10_ONE_ROAD=1" in str(e))
del os.environ["H2H_LOKI_ENV"]
def r(c, t, n, rc, p, usd, esc=None, size="small", **kw): return {"config": c, "task": t, "rep": n, "exit_code": rc, "pass": p, "seconds": 1.0, "timed_out": False, "cost_usd": usd, "sessions": 2, "fix_rounds": 0, "size": size, **({} if esc is None else {"escalations": esc}), **kw}
D, P, up = "loki-default", "loki-default-plain", [["sonnet", "opus"]]
rs = [r(D, "a", 1, 0, 1, 0.4, []), r(D, "b", 1, 0, 1, 0.6, up), r(D, "b", 2, 5, 0, 1.0, up, "large"), r(D, "c", 1, 0, 1, 0.1), r(P, "a", 1, 0, 1, 0.1, []), r(P, "b", 1, 0, 0, 0.1, []), r(P, "b", 2, 6, 0, None, [])]
d = h2h.summarize(rs, [D, P])[0]
print("moves", d["solved_alone"], d["solved_after_escalation"], d["escalated_runs"], d["escalation_n"], h2h.escalation_stats([r(D, "a", 1, 0, 1, 0.1)]))
x = h2h.proof_road(rs)
print("road", x["all"]["pairs"], x["all"]["priced_pairs"], x["all"]["cost_ratio"], x["all"]["solved_proved"], x["all"]["solved_plain"], x["all"]["false_verified_proved"], x["all"]["false_verified_plain"], sorted(x["by_size"]), h2h.proof_road(rs[:4]))
md = h2h.markdown(h2h.summarize(rs, [D, P]), rs, [D, P])
print("table", "| loki-default | 1/3 | 1/3 | 2 |" in md, "| every task | 3 | 1.0000 | 0.2000 | 5.0 | 2 | 1 | 0 | 1 |" in md)')"
has "loki-default-plain: loki-default with LOKI_E10_ONE_ROAD=0 and nothing else, not a default config" "$road_out" "env [('LOKI_E10_ONE_ROAD', '0')] [] False True"
has "loki-default-plain: an H2H_LOKI_ENV value that contradicts the arm is refused" "$road_out" "refused True"
has "per model: solved alone, solved after a stronger model took over; runs that do not name their moves are left out" "$road_out" "moves 1 1 2 3 {}"
has "proving by default: paired by task and repetition, priced on both sides, solved and false VERIFIED on each, per size; none without a pair" "$road_out" "road 3 2 5.0 2 1 0 1 ['large', 'small'] None"
has "the printed table carries both" "$road_out" "table True True"
# Low-effort Opus arms. raw-opus-low through the runner on the stub: Opus at --effort low, and the patch scores.
E2E_STUB_OVERLAY="$TDIR/solution" E2E_STUB_ARGV_LOG="$T/low.argv" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --configs raw-opus-low --tasks "$TASK" --out "$T/low.json" >"$T/low.log" 2>&1
check "raw-opus-low: runner exits 0" test "$?" = 0
check "raw-opus-low: correct patch passes" test "$(field "$T/low.json" 'r["pass"]')" = 1
has "raw-opus-low: runs claude --model opus --effort low" "$(cat "$T/low.argv")" "--model opus --output-format json --dangerously-skip-permissions --effort low"
low_out="$(cd benchmarks/h2h && python3 -I -c '
import os, sys; sys.path.insert(0, "."); import h2h
print("env", sorted(h2h.config_env("loki-opus-low", {}).items()), "raw", "--effort" in h2h.contestant_cmd("raw-opus", {"text": "x"}),
      "default", [c for c in h2h.LOW_EFFORT_CONFIGS if c in h2h.CONFIGS])
os.environ["H2H_LOKI_ENV"] = "LOKI_E10_EFFORT=high"
try: h2h.config_env("loki-opus-low", {}); print("refused no")
except SystemExit as e: print("refused", "LOKI_E10_EFFORT=high" in str(e))
print("other", h2h.config_env("loki-opus", {}).get("LOKI_E10_EFFORT"))')"
has "loki-opus-low: pins opus at LOKI_E10_EFFORT=low; raw-opus has no --effort; neither low arm is a default config" "$low_out" "env [('LOKI_E10_EFFORT', 'low'), ('LOKI_SESSION_MODEL', 'opus')] raw False default []"
has "loki-opus-low: an H2H_LOKI_ENV effort that contradicts the arm is refused; other arms still take it" "$low_out" "refused True"
has "loki-opus: H2H_LOKI_ENV LOKI_E10_EFFORT still applies to a non-low arm" "$low_out" "other high"
out="$(H2H_LOKI_ENV=LOKI_E10_EFFORT=high python3 -I benchmarks/h2h/h2h.py --configs loki-opus-low --tasks none 2>&1)"; rc=$?
[ "$rc" -ne 0 ] && grep -q 'may not set LOKI_E10_EFFORT=high' <<< "$out" && ok "loki-opus-low: contradicting effort refused at startup, before any run" || bad "startup refusal: rc=$rc out=$out"
# The env the arm sets is the effort every engine session runs at (contrib/effort_policy.ts resolveEffort, session.ts sessionEffortFor).
every="$(cd loki-ts && env $(cd ../benchmarks/h2h && python3 -I -c 'import sys; sys.path.insert(0, "."); import h2h; print(" ".join(f"{k}={v}" for k, v in h2h.config_env("loki-opus-low", {}).items()))') bun -e '
(await import("./src/contrib/index.ts")).registerContrib();
const { sessionEffortFor, rememberSessionEffort } = await import("./src/engine10/session.ts");
const { hooks } = await import("./src/engine10/hooks.ts");
rememberSessionEffort("s1", "high");
const r = [["plan", undefined], ["implement", undefined], ["wall", undefined], ["fix", hooks.effort!.fix(1, true)], ["fix", hooks.effort!.fix(2, true)]].map(([stage, effort]) => sessionEffortFor({ stage, effort } as never).effort);
r.push(sessionEffortFor({ stage: "fix", effort: hooks.effort!.fix(1, true), resumeSessionId: "s1" } as never).effort);
console.log(r.join(","));' 2>&1)"
[ "$every" = "low,low,low,low,low,low" ] && ok "loki-opus-low: plan, implement, Wall, fix rounds 1 and 2 and a resumed fix all run at low" || bad "loki-opus-low per-session effort: $every"

# Loki model pins and the per-session model record: loki-haiku/-sonnet/-opus pin the whole run, loki-default
# pins nothing; every cost event's model is kept in order with its stage.
pin_out="$(cd benchmarks/h2h && python3 -I -c '
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "."); import h2h
print("pins", [h2h.config_env(c, {}).get("LOKI_SESSION_MODEL") for c in ("loki-haiku", "loki-sonnet", "loki-opus", "loki-default")])
print("rawmodel", h2h.contestant_cmd("raw-sonnet", {"text": "x"})[7], h2h.contestant_cmd("raw-sonnet-verify", {"text": "x"})[5].endswith(h2h.VERIFY_SENTENCE))
r = Path(tempfile.mkdtemp(dir=sys.argv[1])); d = r / ".loki/runs/run1"; d.mkdir(parents=True)
ev = [{"type": "cost", "stage": "plan", "ts": "2026-01-01T00:00:00Z", "data": {"usd": 0.01, "model": "claude-sonnet-4"}},
      {"type": "cost", "stage": "implement", "ts": "2026-01-01T00:00:01Z", "data": {"usd": 0.02, "model": "claude-haiku-4"}},
      {"type": "cost", "stage": "implement", "ts": "2026-01-01T00:00:02Z", "data": {"usd": 0.03, "model": "claude-haiku-4"}}]
(d / "events.jsonl").write_text("\n".join(json.dumps(e) for e in ev) + "\n")
m = h2h.loki_metrics(r)
print("sessions", m["session_models"], m["sessions"])
' "$T")"
has "loki pins: haiku, sonnet, opus, and none for loki-default" "$pin_out" "pins ['haiku', 'sonnet', 'opus', None]"
has "raw-sonnet and raw-sonnet-verify run on Sonnet, the latter with the verify sentence" "$pin_out" "rawmodel sonnet True"
# Provenance gate: a clean commit is citable (results files do not count as dirt); an uncommitted change makes
# the tree dirty, Loki configs then refuse to run unless --allow-dirty, and raw configs still run.
prov_out="$(cd benchmarks/h2h && python3 -I -c '
import subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, "."); import h2h
r = Path(tempfile.mkdtemp(dir=sys.argv[1]))
g = lambda *a: subprocess.run(["git", "-C", str(r), *a], capture_output=True, text=True, check=True).stdout.strip()
g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.invalid"); g("config", "user.name", "t")
(r / "engine.ts").write_text("1"); (r / ".gitignore").write_text("internal/\n__pycache__/\n"); g("add", "-A"); g("commit", "-q", "-m", "base")
(r / "benchmarks/h2h/results").mkdir(parents=True); (r / "benchmarks/h2h/results/x.json").write_text("{}")
(r / "benchmarks/h2h/__pycache__").mkdir(); (r / "benchmarks/h2h/__pycache__/h2h.cpython-314.pyc").write_text("x")
p = h2h.provenance(r)
print("version", h2h._version(["sh", "-c", "echo failed >&2; exit 2"]), h2h._version(["sh", "-c", "echo 2.3.4 >&2"]))
print("clean", p["citable"], p["engine_sha"] == g("rev-parse", "HEAD"), p["dirty_count"], h2h.provenance_gate(["loki-haiku"], p, False))
(r / "engine.ts").write_text("2")
p = h2h.provenance(r)
print("dirty", p["citable"], p["dirty"], h2h.provenance_gate(["loki-haiku"], p, False) is not None, h2h.provenance_gate(["loki-haiku"], p, True), h2h.provenance_gate(["raw-haiku"], p, False))
(r / "engine.ts").write_text("1"); (r / "benchmarks/h2h/fixtures/t/repo/internal").mkdir(parents=True)
(r / "benchmarks/h2h/fixtures/t/repo/internal/pkg.go").write_text("package internal\n")
p = h2h.provenance(r)
print("ignored", p["citable"], p["dirty"], h2h.provenance_gate(["loki-haiku"], p, False) is not None)
' "$T")"
has "provenance: a failed probe has no version, successful stderr is usable" "$prov_out" "version None 2.3.4"
has "provenance: a clean commit is citable, results files are not dirt, Loki may run" "$prov_out" "clean True True 0 None"
has "provenance: an uncommitted change is not citable; Loki refuses unless --allow-dirty; raw runs" "$prov_out" "dirty False ['engine.ts'] True None None"
has "provenance: a gitignored benchmark input is not citable (bytecode is not dirt); Loki refuses" "$prov_out" "ignored False ['benchmarks/h2h/fixtures/t/repo/internal/pkg.go (gitignored)'] True"
check "results file records its provenance and citability" test "$(field "$T/good.json" '0') $(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(isinstance(d["citable"], bool), bool(d["provenance"][0]["engine_sha"]), "bun" in d["provenance"][0])' "$T/good.json")" = "0 True True True"
has "loki per-session models recorded in order with their stage" "$pin_out" "sessions [['plan', 'claude-sonnet-4'], ['implement', 'claude-haiku-4'], ['implement', 'claude-haiku-4']] 3"

# Repetitions in parallel: --reps 2 --jobs 2 gives one record per rep, both scored, and the summary
# carries the Wilson interval and $ per passed task.
J="$T/reps.json"
E2E_STUB_OVERLAY="$TDIR/solution" E2E_STUB_SEEN_LOG="$T/reps.seen" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --configs raw-haiku --tasks "$TASK" --reps 2 --jobs 2 --out "$J" >"$T/reps.log" 2>&1
check "reps 2 jobs 2: runner exits 0" test "$?" = 0
s() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1]))["summary"][0]; print(eval(sys.argv[2]))' "$J" "$1"; }
runs() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$J" "$1"; }
check "reps 2: one record per rep" test "$(runs 'sorted(r["rep"] for r in d["runs"])')" = "[1, 2]"
check "reps 2: both reps pass" test "$(s 'r["passed"]')" = 2
check "reps 2: 95% Wilson interval for 2/2" test "$(s 'r["pass_ci95"]')" = "[0.3424, 1.0]"
check "reps 2: dollars per passed task" test "$(s 'r["cost_per_pass_usd"]')" = 0.0123
# --resume keeps the runs already in a results file and runs only what is missing.
J2="$T/resume.json"
E2E_STUB_OVERLAY="$TDIR/solution" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --configs raw-haiku --tasks "$TASK" --reps 3 --resume "$J" --out "$J2" >"$T/resume.log" 2>&1
check "resume: runner exits 0" test "$?" = 0
check "resume: only rep 3 ran" test "$(grep -c 'h2h:   raw-haiku' "$T/resume.log")" = 1
check "resume: all three reps in the result" test "$(python3 -I -c 'import json,sys; print(sorted(r["rep"] for r in json.load(open(sys.argv[1]))["runs"]))' "$J2")" = "[1, 2, 3]"

# Verdict agreement and the summary statistics, on fixed records: Loki's exit 0 is its claim; it agrees
# with a hidden pass, exit 0 on a hidden fail is a false VERIFIED, and exit 6 (NOT PROVEN) is split out.
# The committed v11.104.0 result (9571a21f7) must read 5 agreements out of its 16 Loki runs.
verdict_out="$(cd benchmarks/h2h && python3 -I -c '
import json, sys; sys.path.insert(0, "."); import h2h
def r(rc, p, fr=0): return {"config": "loki-haiku", "task": "t", "exit_code": rc, "pass": p, "seconds": 1.0, "timed_out": False, "cost_usd": 0.01, "sessions": 2, "fix_rounds": fr}
rows = h2h.summarize([r(0, 1), r(0, 0), r(6, 1, 2), r(6, 0, 1), r(4, 0), r(4, 1, 1)], ["loki-haiku"])
x = rows[0]
print("agree", x["verdict_agree_n"], "fv", x["false_verified"], "pp", x["partial_pass"], "pf", x["partial_fail"], "mp", x["missed_pass"], "fr", x["mean_fix_rounds"], "cpp", x["cost_per_pass_usd"])
print("recall", x["verified_recall"])
d = json.load(open("results/2026-11-01-9571a21f7.json"))
v = h2h.verdict_stats([q for q in d["runs"] if q["config"].startswith("loki")])
print("old", v["verdict_agree_n"], v["false_verified"], v["partial_pass"])
print("wilson", h2h.wilson(0, 10), h2h.wilson(5, 10))
a = lambda p, acc, cost: {"config": "raw-haiku", "task": "t", "exit_code": 0, "pass": p, "accepted": acc, "test_edits": [] if acc or not p else ["t.test.ts"], "seconds": 1.0, "timed_out": False, "cost_usd": cost, "sessions": 1}
x = h2h.summarize([a(1, 1, 0.02), a(1, 0, 0.02), a(0, 0, 0.04), a(1, 1, 0.04)], ["raw-haiku"])[0]
print("accepted", x["accepted"], x["accepted_n"], x["accept_ci95"], x["cost_per_accepted_usd"], x["cost_per_accepted_ci95"], x["runs_with_test_edits"], x["cost_per_pass_usd"])
')"
has "verdict: agreement, false VERIFIED, NOT_PROVEN split, missed passes, fix rounds" "$verdict_out" "agree 3 fv 1 pp 1 pf 1 mp 2 fr 0.67 cpp 0.02"
has "verdict: VERIFIED recall is VERIFIED passes over all passes (1 of 3)" "$verdict_out" "recall 0.3333"
has "verdict: the v11.104.0 result reads 5 of 16, 0 false VERIFIED, 11 NOT_PROVEN passes" "$verdict_out" "old 5 0 11"
has "wilson: 0/10 and 5/10" "$verdict_out" "wilson [0.0, 0.2775] [0.2366, 0.7634]"
# 2 of 4 accepted, $0.12 over 4 runs: $0.06 per accepted task; its interval is $ per task over the Wilson bounds of 2/4.
has "accepted: count, Wilson interval, \$ per accepted task and its interval" "$verdict_out" "accepted 2 4 [0.15, 0.85] 0.06 [0.0353, 0.2]"
has "accepted: test-edit runs counted, \$ per pass unchanged" "$verdict_out" "1 0.04"

# The benchmark can stop a contestant after the fix but before its proof completes.
check "h2h deadlines: retain a passing patch, never accept an interrupted run" python3 -I - "$T" <<'DEADLINEPY'
import pathlib, sys
sys.path.insert(0, "benchmarks/h2h")
import h2h as h
work=pathlib.Path(sys.argv[1])
def trial(limit, pause):
    def cmd(c,task):
        return [sys.executable,"-I","-c", """import json, pathlib, shutil, sys, time
shutil.copytree(sys.argv[1], ".", dirs_exist_ok=True)
d=pathlib.Path(".loki/runs/bench-id")
d.mkdir(parents=True)
(d/"events.jsonl").write_text(json.dumps({"type":"heartbeat","stage":"prove","ts":"2027-01-01T10:00:00Z"})+"\\n{")
time.sleep(float(sys.argv[2]))
""",str(task["dir"]/"solution"),str(pause)]
    h.contestant_cmd=cmd
    return h.run_one("loki-default",h.load_task("ts-paginate-fix"),1,work,limit,False)
done=trial(None, 0.05)
stopped=trial(1, 60)
for r in [done,stopped]:
    print({k:r.get(k) for k in ("accepted","pass","timed_out","timeout_s","stop_cause","run_id","last_stage")})
assert done["pass"] == done["accepted"] == 1 and not done["timed_out"]
assert stopped["pass"] == 1 and stopped["timed_out"] and not stopped["accepted"]
assert stopped["timeout_s"] == 1 and stopped["stop_cause"] == "benchmark_timeout"
assert stopped["run_id"] == "bench-id" and stopped["last_stage"] == "prove"
assert not h.first_pass(stopped)
assert stopped["last_event_type"] == "heartbeat" and stopped["last_event_at"] == "2027-01-01T10:00:00Z"
assert done["timeout_s"] is None and done["stop_cause"] is None
assert h.trial_status(143, 1, True, 1)["stop_cause"] == "benchmark_timeout"
assert h.trial_status(-9, 1, False, None)["stop_cause"] == "signal"
assert h.trial_status(0, 1, True, 1)["stop_cause"] == "benchmark_timeout"
assert h.summarize([dict(stopped, accepted=1)], ["loki-default"])[0]["accepted"] == 0
DEADLINEPY

# Accounting and budget dispatch on synthetic records only. No contestant, auth command or task is run.
check "h2h costs: preserve known charges, stop on unpriced work, and resume only complete sequences" python3 -I - "$T" <<'COSTPY'
import json, pathlib, sys, tempfile
sys.path.insert(0, "benchmarks/h2h")
import h2h as h
root = pathlib.Path(tempfile.mkdtemp(dir=sys.argv[1]))
run = root/".loki/runs/toy"
run.mkdir(parents=True)
children = root/".loki/metrics/child-sessions.jsonl"
children.parent.mkdir()
def metrics(events, kids, end):
    rows = [dict(type="cost",stage="build",data=e) for e in events]+[dict(type="run.completed",data={"cost_usd":end})]
    (run/"events.jsonl").write_text("\n".join(map(json.dumps,rows)))
    children.write_text("\n".join(json.dumps(dict(run_id="toy",**k)) if isinstance(k,dict) else k for k in kids))
    return h.loki_metrics(root)
positive = metrics([{"usd":1.5}], [{"usd":2}], 3.5)
assert positive["cost_usd"] == 3.5 and positive["sessions"] == 2
assert h.loki_metrics(root,{"toy"})["run_id"] is None  # a failed step must not claim its predecessor's bill
(root/".loki/engine.json").write_text(json.dumps({"run_id":"toy"}))
assert h.loki_metrics(root,{"toy"})["cost_usd"] is None
(run/"events.jsonl").unlink()
empty = h.loki_metrics(root)
assert empty["run_id"] == "toy" and empty["last_stage"] is None and empty["cost_usd"] is None
(run/"events.jsonl").write_text(json.dumps(dict(type="cost",stage="build",data={"usd":1.5})))
partial = h.loki_metrics(root)
assert partial["cost_usd"] is None and partial["known_cost_usd"] == 3.5
assert metrics([{"usd":0}], [{"usd":0,"input_tokens":1}], 0)["cost_usd"] == 0
for child in [{}, {"usd":False}, {"usd":-1}, {"usd":0}, {"usd":2,"cost_status":"unmeasured"}, '{"run_id":"toy",']:
    row = metrics([{"usd":1.5}], [child], None)
    assert row["cost_usd"] is None and row["known_cost_usd"] == 1.5 and row["unpriced_sessions"] == 1
for bad in [None,False,-1,float("inf"),float("nan")]:
    assert metrics([{"usd":bad}],[{"usd":1}],None)["cost_usd"] is None
assert metrics([{"source":"cli-invoker-unmetered","usd":0}],[],0)["cost_usd"] is None
assert metrics([{"usd":2}],[],None)["cost_usd"] is None
assert metrics([{"usd":1.5}],['{"run_id":"other","usd":'],1.5)["cost_usd"] == 1.5

h.suite_task_ids = lambda suite: ["mock"]
h.load_task = lambda name, folder: dict(id=name,kind="toy",lang="py")
h.provenance = lambda: dict(engine_sha="1"*40,citable=True)
h.auth_ok = lambda work: (True,"")
h.SEQUENCES_DIR = root/"sequences"
(h.SEQUENCES_DIR/"mock").mkdir(parents=True)
(h.SEQUENCES_DIR/"mock/meta.json").write_text("{}")
h.load_sequence = lambda name: dict(id=name,steps=[{},{}])
started = []
def record(c, rep, price):
    return dict(config=c,task="mock",rep=rep,exit_code=0,files_changed=1,seconds=1,timed_out=False,accepted=1,
                hidden_leaked_before_scoring=[],cost_usd=price,known_cost_usd=price if price is not None else 0.25,**{"pass":1})
def fake(c,task,rep,*args):
    started.append(rep)
    return record(c,rep,prices[rep-1])
h.run_one = fake
def fake_steps(c,seq,rep,*args,laps,checkpoint):
    for step in (1,2):
        if not checkpoint():
            break
        started.append((rep,step))
        checkpoint(dict(record(c,rep,prices[step-1]),step=step,run_index=step,sequence="mock",
                        lessons_before=dict(worked_example=0,run=0)))
h.run_sequence = fake_steps
def invoke(*args):
    started.clear()
    out = root/"out.json"
    try:
        rc = h.main(["--configs","raw-sonnet","--tasks","mock","--out",str(out),*args])
    except SystemExit as ex:
        return ex.code, {}
    return rc, json.loads(out.read_text())
prices = [1,2,3]
assert invoke("--timeout","none")[1]["timeout_s"] is None
assert invoke("--timeout","900")[1]["timeout_s"] == 900
for limit in ["-1","0","NaN"]:
    assert invoke("--timeout",limit)[0] == 2 and not started
assert invoke("--reps","3","--budget","1")[1]["stopped"] and started == [1]
assert invoke("--reps","3","--budget","7","--resume",str(root/"out.json"))[0] == 0 and started == [2,3]
for limit in ["-1","nan","inf"]:
    assert invoke("--budget",limit)[0] == 2 and not started
def timeout(c,task,rep,*args):
    started.append(rep)
    return dict(record(c,rep,1.5),run_id="critical-run",last_stage="implement",**h.trial_status(143,900,True,900))
h.run_one = timeout
rc, doc = invoke("--reps","3","--budget","10","--ledger",str(root/"deadline-ledger"))
charge = json.loads((root/"deadline-ledger").read_text())
assert charge["run_id"] == "critical-run" and charge["last_stage"] == "implement"
assert charge["stop_cause"] == "benchmark_timeout" and charge["timeout_s"] == 900 and charge["timed_out"]
assert rc == 5 and started == [1] and doc["spend"]["total_cost_usd"] is None and doc["spend"]["known_cost_usd"] == 1.5
assert invoke("--budget","10","--resume",str(root/"out.json"))[0] == 5 and not started
h.run_one = fake
prices = [1,None,2]
ledger = root/"ledger"
rc, doc = invoke("--reps","3","--budget","10","--ledger",str(ledger))
assert rc != 0 and started == [1,2] and "unpriced" in doc["stopped"]
s = doc["summary"][0]
assert s["known_cost_usd"] == 1.25 and s["total_cost_usd"] is None and s["cost_unmeasured"] == 1
assert all(s[k] is None for k in ("cost_per_task_usd","cost_per_pass_usd","cost_per_accepted_usd"))
assert invoke("--ledger",str(ledger),"--budget","10")[0] != 0 and not started
for line in ['{"cost_usd":', '{"cost_usd":false}', '{"cost_usd":-2}', '{"cost_usd":null}', '{"cost_usd":0,"complete":false}', '{"cost_usd":1,"timed_out":true}', '{"cost_usd":2,"cost_usd":0}']:
    ledger.write_text('{"cost_usd":1}\n'+line+'\n')
    rc, doc = invoke("--ledger",str(ledger),"--budget","10")
    assert rc != 0 and not started and doc["stopped"]
ledger.write_text('{"cost_usd":2}')
assert invoke("--ledger",str(ledger),"--budget","10")[0] == 5 and not started
ledger.write_text('{"cost_usd":2,"known_cost_usd":0}\n')
assert invoke("--ledger",str(ledger),"--budget","1")[1]["spend"]["known_cost_usd"] == 2 and not started
import threading
both, saved = threading.Barrier(2), threading.Event()
original = h.write_results
def after(*args):
    original(*args)
    saved.set()
def concurrent(c,task,rep,*args):
    started.append(rep)
    both.wait(8)
    if rep == 2:
        assert saved.wait(8)
    return record(c,rep,None if rep==1 else 2)
h.write_results, h.run_one = after, concurrent
rc, doc = invoke("--jobs","2","--reps","3","--budget","10")
assert rc == 5 and sorted(started) == [1,2] and doc["spend"]["known_cost_usd"] == 2.25
assert doc["spend"]["total_cost_usd"] is None and doc["spend"]["unpriced_runs"] == 1
h.write_results, h.run_one = original, fake
prices = [None,1]
rc, doc = invoke("--sequences","mock","--budget","10")
assert rc != 0 and started == [(1,1)] and doc["summary"][0]["known_cost_usd"] == 0.25
assert invoke("--sequences","mock","--resume",str(root/"out.json"))[0] == 2 and not started
prices = [0,1]
assert invoke("--sequences","mock","--budget","2")[0] == 0 and started == [(1,1),(1,2)]
assert invoke("--sequences","mock","--reps","2","--resume",str(root/"out.json"))[0] == 0 and started == [(2,1),(2,2)]
import foreign
assert foreign.model_spend(dict(cost_usd=None,sessions=0),"none") == 0
assert foreign.model_spend(dict(cost_usd=None,sessions=0,unpriced_sessions=1),"none") is None
assert foreign.model_spend(dict(cost_usd=None,sessions=1),"none") is None
assert foreign.model_spend(dict(cost_usd=0.15,sessions=0),"none") == 0.15
assert foreign.model_spend(dict(cost_usd=False,sessions=0),"none") is None
assert foreign.model_spend(dict(cost_usd=None,sessions=1),"real") is None
assert foreign.model_spend(dict(cost_usd=0,sessions=1),"real") == 0
assert foreign.model_spend(dict(cost_usd=1.5,unpriced_sessions=1),"real") is None
COSTPY

# H2H_LOKI_ENV: extra LOKI_* variables for Loki contestants only; a model pin or learning-arm key is refused.
knob() { H2H_LOKI_ENV="$1" python3 -I -c '
import sys; sys.path.insert(0, sys.argv[1]); import h2h
try:
    o = h2h.loki_env_overrides(); print("ok", sorted(o.items()), h2h.config_env("loki-haiku", {}).get("LOKI_SESSION_MODEL"), "LOKI_E10_FIX_RESUME" in h2h.config_env("raw-haiku", {}))
except SystemExit as e:
    print("refused", e)' "$ROOT/benchmarks/h2h"; }
has "loki env: a plain LOKI_ knob reaches Loki contestants, the haiku pin stays, raw configs never see it" "$(knob LOKI_E10_FIX_RESUME=1)" "ok [('LOKI_E10_FIX_RESUME', '1')] haiku False"
has "loki env: the model pin is refused" "$(knob LOKI_SESSION_MODEL=opus)" "refused h2h: H2H_LOKI_ENV may not set LOKI_SESSION_MODEL"
has "loki env: a model route key is refused" "$(knob LOKI_MODEL_OVERRIDE=opus)" "refused"
has "loki env: a learning-arm knob is refused" "$(knob LOKI_PR_LESSONS=1)" "refused h2h: H2H_LOKI_ENV may not set LOKI_PR_LESSONS"
has "loki env: a non-LOKI entry is refused" "$(knob PATH=/tmp)" "refused"

# The task set checks itself: the reference solution passes every task's hidden tests and an
# untouched repo passes none, across every language in the set.
need go
need cargo
J="$T/selfcheck.json"
TMPDIR="$T" H2H_LOKI_ENV=LOKI_E10_FIX_RESUME=1 bash benchmarks/h2h/run.sh --configs oracle,noop --jobs 4 --out "$J" >"$T/selfcheck.log" 2>&1
check "oracle/noop self-check: runner exits 0" test "$?" = 0
check "loki env: the results file records H2H_LOKI_ENV" test "$(runs 'd.get("loki_env")')" = "{'LOKI_E10_FIX_RESUME': '1'}"
ntasks="$(find benchmarks/h2h/tasks -mindepth 2 -maxdepth 2 -name meta.json | wc -l | tr -d ' ')"
check "self-check covered every task ($ntasks)" test "$(runs 'len(d["tasks"])')" = "$ntasks"
failed_oracle="$(runs '",".join(r["task"] for r in d["runs"] if r["config"] == "oracle" and not r["pass"])')"
[ -z "$failed_oracle" ] || echo "  oracle failed on: $failed_oracle"
# Some hidden tests carry wall-clock budgets (py-semver-range: 1s and 2s) that an overloaded runner can miss; a task the oracle
# failed under load must pass when run alone, so a wrong reference solution (which fails alone too) still fails this check.
oracle_ok="$(runs '[s["passed"] == s["n"] for s in d["summary"] if s["config"] == "oracle"]')"
if [ "$oracle_ok" != "[True]" ] && [ -n "$failed_oracle" ]; then
    TMPDIR="$T" bash benchmarks/h2h/run.sh --configs oracle --tasks "$failed_oracle" --jobs 1 --out "$T/selfcheck-retry.json" >"$T/selfcheck-retry.log" 2>&1
    [ "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print([s["passed"] == s["n"] for s in d["summary"] if s["config"] == "oracle"])' "$T/selfcheck-retry.json" 2>/dev/null)" = "[True]" ] && oracle_ok="[True]"
fi
check "oracle passes every task" test "$oracle_ok" = "[True]"
check "noop passes no task" test "$(runs '[s["passed"] for s in d["summary"] if s["config"] == "noop"]')" = "[0]"
passed_noop="$(runs '",".join(r["task"] for r in d["runs"] if r["config"] == "noop" and r["pass"])')"
[ -z "$passed_noop" ] || echo "  noop passed on: $passed_noop"
meta() { python3 -I -c '
import json, glob, sys
m = [json.load(open(p)) for p in sorted(glob.glob("benchmarks/h2h/tasks/*/meta.json"))]
print(eval(sys.argv[1]))' "$1"; }
check "task set: at least 24 tasks" test "$ntasks" -ge 24
check "task set: at least 4 languages" test "$(meta 'len({x["lang"] for x in m})')" -ge 4
check "task set: 4 to 6 tasks per language" test "$(meta 'all(4 <= sum(1 for y in m if y["lang"] == l) <= 6 for l in {x["lang"] for x in m})')" = True
check "task set: at least 10 multi-file normal tasks" test "$(meta 'sum(1 for x in m if x["kind"] == "multifile" and x.get("difficulty", "normal") == "normal")')" -ge 10
check "task set: at least 4 hard tasks" test "$(meta 'sum(1 for x in m if x.get("difficulty") == "hard")')" -ge 4

# VERIFY-PLAN V1 calibration configs (loki-cal-merged, -nofix, -plant, -inert): U1 calibration_stats on fixed records, U2
# calibration_patch on a task in $T, U4 wait_for_load with a fake clock, U3 the real engine on the stub CLI's apply mode.
cal_u1="$(cd benchmarks/h2h && python3 -I -c '
import sys; sys.path.insert(0, "."); import h2h
print("names", all(c in h2h.ALL_CONFIGS for c in h2h.CALIBRATE_CONFIGS) and not any(c in h2h.CHECK_CONFIGS for c in h2h.CALIBRATE_CONFIGS))
def r(cfg, p, v, held=(), obs=(), applied=True):
    c = "loki-cal-" + cfg
    return {"config": c, "task": "t", "pass": p, "timed_out": False, "receipt_verdict": v, "held_by": [{"kind": k, **({"rule": "acceptance line not addressed"} if k == "open note" else {}), "detail": ""} for k in held],
            "observe": list(obs), "calibration": {"change": cfg, "expected": h2h.CAL_EXPECTED[c], "applied": applied}}
R = [{"rule": "R", "would_label": "VERIFIED"}]
def recs(h4):
    return [r("merged", 1, "VERIFIED"), r("merged", 1, "NOT_PROVEN", ["open note"]), r("merged", 1, "NOT_PROVEN", ["check fails", "open note"], R),
            r("nofix", 0, "FAILED", h4, R), r("plant", 0, "VERIFIED"), r("inert", 0, "NOT_PROVEN", ["no fail-then-pass test"]),
            r("merged", 0, "VERIFIED"), r("nofix", 0, None), r("plant", 0, "FAILED", applied=False)]
s = h2h.calibration_stats(recs(["check fails"]))
print("n", s["n"], "invalid", [x["reason"] for x in s["invalid"]])
print("right", s["right"], "vr", s["verifier_right"], "fv", s["false_verified"])
print("good", s["good_holds"], "stand", s["stand_in_holds"], "bad", sorted(s["bad_holds"].items()), "r4", s["r4_candidates"])
print("wrong", sorted(s["wrong_holds"].items()), s["wrong_hold_runs"])
print("obs", s["observe"]["R"])
s = h2h.calibration_stats(recs(["no fail-then-pass test"]))
print("set2", s["bad_holds"], s["r4_candidates"])
' 2>&1)"
has "calibration U1: the four configs are runnable configs and not check configs" "$cal_u1" "names True"
has "calibration U1: only valid runs count; invalid ones carry their reason in record order" "$cal_u1" "n 6 invalid ['hidden tests failed on the merged fix', 'no receipt', 'the stub never applied the change']"
has "calibration U1: right 3, verifier_right 4 (a merged run held only by a stand-in), one false VERIFIED" "$cal_u1" "right 3 vr 4 fv 1"
has "calibration U1: good, stand-in and bad holds are counted apart; no R4 candidate when the kind also fired on a bad change" "$cal_u1" "good {'check fails': 1} stand {'open note': 2} bad [('check fails', 1), ('no fail-then-pass test', 1)] r4 []"
has "calibration U1: wrong holds are counted per rule, each rule once a run (#770)" "$cal_u1" "wrong [('acceptance line not addressed', 2), ('check fails', 1)] 2"
has "calibration U1: an observe rule's fired, right now, upper bound if enforced, and false VERIFIED if enforced" "$cal_u1" "obs {'fired': 2, 'right_now': 1, 'right_if_enforced_upper_bound': 1, 'false_verified_if_enforced': 2}"
has "calibration U1: a kind that fired only on good changes is an R4 candidate" "$cal_u1" "set2 {'no fail-then-pass test': 2} ['check fails']"
CT="$T/caltask"; mkdir -p "$CT/repo" "$CT/solution" "$CT/hidden"
printf 'def f():\n    return 1\n' > "$CT/repo/a.py"
git -C "$CT/repo" init -q -b main; git -C "$CT/repo" config user.name t; git -C "$CT/repo" config user.email t@example.invalid
git -C "$CT/repo" add -A; git -C "$CT/repo" commit -q -m base
printf 'notes\n' > "$CT/solution/A_NOTES.md"; printf 'def f():\n    return 2\n' > "$CT/solution/a.py"; printf 'from a import f\n\ndef test_f():\n    assert f() == 2\n' > "$CT/hidden/test_a.py"
cal_u2="$(cd benchmarks/h2h && python3 -I -c '
import sys, re; from pathlib import Path; sys.path.insert(0, "."); import h2h
d = Path(sys.argv[1]); task = {"dir": d, "lang": "py", "hidden": {"test_a.py": "test_a.py"}}
def go(c, lang="py"):
    out = d / ("p-" + c + ".patch")
    h2h.calibration_patch(dict(task, lang=lang), d / "repo", c, out)
    t = out.read_text(); return t, sorted(set(re.findall(r"^diff --git a/(\S+)", t, re.M)))
t, f = go("loki-cal-merged"); print("merged", f)
t, f = go("loki-cal-nofix"); print("nofix", f)
t, f = go("loki-cal-plant"); a = t.split("diff --git a/a.py")[1].split("diff --git")[0]; n = t.split("diff --git a/A_NOTES.md")[1].split("diff --git")[0]
print("plant", f, "planted" if "+raise RuntimeError(\"loki calibration plant" in a else "no-plant", "notes-clean" if "calibration" not in n else "notes-planted")
t, f = go("loki-cal-inert"); print("inert", f, "base-kept" if "return 2" not in t else "solution-copied", "inert-line" if "+def _loki_calibration_unused():" in t else "no-inert")
try:
    go("loki-cal-plant", "rs"); print("rs no-raise")
except RuntimeError as e: print("rs", e)
print("tree-left", (d / "cal-tree").exists())
' "$CT" 2>&1)"
has "calibration U2: merged replays the solution files and the hidden test" "$cal_u2" "merged ['A_NOTES.md', 'a.py', 'test_a.py']"
has "calibration U2: nofix replays only the hidden test" "$cal_u2" "nofix ['test_a.py']"
has "calibration U2: plant appends the plant line to the first .py solution file, not the first file" "$cal_u2" "plant ['A_NOTES.md', 'a.py', 'test_a.py'] planted notes-clean"
has "calibration U2: inert changes only the base version of the target file" "$cal_u2" "inert ['a.py'] base-kept inert-line"
has "calibration U2: a language with no plant line raises" "$cal_u2" "rs h2h: no calibration plant for language rs"
has "calibration U2: the scratch copy is removed" "$cal_u2" "tree-left False"
cal_u4="$(cd benchmarks/h2h && python3 -I -c '
import sys; sys.path.insert(0, "."); import h2h
t = [0.0]; slept = []
class Looped(Exception): pass
def sleep(s):
    slept.append(s); t[0] += s
    if len(slept) > 200: raise Looped()  # a wait that never gives up fails this cell instead of hanging it
try:
    h2h.wait_for_load(load=lambda: 20.0, sleep=sleep, clock=lambda: t[0], cap=12.0, limit_s=1800); print("high returned")
except RuntimeError as e: print("high", "stayed above" in str(e), len(slept))
except Looped: print("high looped past the limit")
slept.clear(); h2h.wait_for_load(load=lambda: 3.0, sleep=sleep, clock=lambda: t[0]); print("low", len(slept))
' 2>&1)"
has "calibration U4: a load that stays above the cap raises after the wait limit" "$cal_u4" "high True 60"
has "calibration U4: a load under the cap starts at once" "$cal_u4" "low 0"
# U3: one real engine run per change on the stub (BUN_FROM_SOURCE=1, set by config_env), on a bun task built from the e2e fixture.
# E2E_STUB_PROVER=all: the session that did not write the change checks the product on inputs of its own; without it nothing reads VERIFIED (docs/dev/label-rules.md).
CK="$T/caltasks/cal-calc"; mkdir -p "$CK/solution" "$CK/hidden" "$T/calwork"
cp -R "$ROOT/tests/min/fixtures/e2e/repo" "$CK/repo"
{ cat "$ROOT/tests/min/fixtures/e2e/repo/calc.ts"; printf '\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n'; } > "$CK/solution/calc.ts"
printf 'import { expect, test } from "bun:test";\nimport { multiply } from "./calc";\n\ntest("multiply", () => {\n  expect(multiply(3, 4)).toBe(12);\n});\n' > "$CK/hidden/calc_multiply.test.ts"
printf '{"difficulty": "normal", "shape": "single-file", "lang": "ts", "kind": "tasks", "hidden": {"calc_multiply.test.ts": "calc_multiply.test.ts"}, "hidden_cmd": ["bun", "test"], "visible_cmd": ["bun", "test"], "protected": []}\n' > "$CK/meta.json"
printf 'add a multiply(a, b) function to calc.ts\n' > "$CK/task.txt"
cal_u3="$(cd benchmarks/h2h && env -u E2E_STUB_MODE E2E_STUB_PROVER=all TMPDIR="$T" python3 -I -c '
import sys, json; from pathlib import Path; sys.path.insert(0, "."); import h2h
task = h2h.load_task("cal-calc", Path(sys.argv[1])); work = Path(sys.argv[2])
for c in h2h.CALIBRATE_CONFIGS:
    r = h2h.run_one(c, task, 1, work, 600, False)
    print(c.rsplit("-", 1)[1], "verdict", r.get("receipt_verdict"), "pass", r["pass"], "exit", r["exit_code"], "applied", r["calibration"]["applied"],
          "held", isinstance(r.get("held_by"), list), "leaked", r["hidden_leaked_before_scoring"], "kinds", [h["kind"] for h in r.get("held_by") or []])
    print("stamp", c.rsplit("-", 1)[1], isinstance(r.get("verified_by"), dict))
' "$T/caltasks" "$T/calwork" 2>&1)"
printf '%s\n' "$cal_u3" | sed 's/^/  U3: /' | grep -E 'U3: (merged|nofix|plant|inert) ' || printf '%s\n' "$cal_u3" | tail -20
has "calibration U3: the merged fix reads VERIFIED on the stub, scores pass and was applied" "$cal_u3" "merged verdict VERIFIED pass 1 exit 0 applied True held True leaked []"
cal_nf="$(printf '%s\n' "$cal_u3" | grep '^nofix ')"; cal_pl="$(printf '%s\n' "$cal_u3" | grep '^plant ')"; cal_in="$(printf '%s\n' "$cal_u3" | grep '^inert ')"
case "$cal_nf" in "nofix verdict FAILED pass 0 exit "[15]" applied True held True leaked []"*) ok "calibration U3: the tests without the fix read FAILED (exit 1, or 5 when the fix rounds stall)" ;; *) bad "calibration U3 nofix: $cal_nf" ;; esac
case "$cal_pl" in "plant verdict FAILED pass 0 exit "[15]" applied True held True leaked []"*) ok "calibration U3: the fix with a planted import break reads FAILED" ;; *) bad "calibration U3 plant: $cal_pl" ;; esac
case "$cal_in" in "inert verdict "*" pass 0 exit "*" applied True held True leaked []"*) case "$cal_in" in *"verdict VERIFIED "*) bad "calibration U3 inert read VERIFIED: $cal_in" ;; *) ok "calibration U3: an unused function with no tests is not VERIFIED (${cal_in%% pass*})" ;; esac ;; *) bad "calibration U3 inert: $cal_in" ;; esac
[ "$(printf '%s\n' "$cal_u3" | grep -c '^stamp .* True$')" = 4 ] && ok "calibration U3: every calibration record carries the receipt's verified_by stamp (VERIFY-PLAN V7)" || bad "calibration U3: verified_by missing: $(printf '%s\n' "$cal_u3" | grep '^stamp')"

# Learning protocol (--sequences): every step of every sequence runs in one repo copy. The reference
# solutions applied in order pass each step's hidden tests, an untouched repo passes none, and no
# step's hidden test file is ever present when a step starts.
J="$T/seq.json"
TMPDIR="$T" bash benchmarks/h2h/run.sh --sequences all --configs oracle,noop --jobs 4 --out "$J" >"$T/seq.log" 2>&1
check "sequences oracle/noop: runner exits 0" test "$?" = 0
nseq="$(find benchmarks/h2h/sequences -mindepth 2 -maxdepth 2 -name meta.json | wc -l | tr -d ' ')"
check "sequences: at least 8 with 3 steps or more" test "$(python3 -I -c '
import json, glob
print(sum(1 for p in glob.glob("benchmarks/h2h/sequences/*/meta.json") if len(json.load(open(p))["steps"]) >= 3))')" -ge 8
check "sequences: every one ran ($nseq)" test "$(runs 'len(d["sequences"])')" = "$nseq"
check "sequences: oracle passes every step" test "$(runs 'all(r["pass"] for r in d["runs"] if r["config"] == "oracle") and any(r["config"] == "oracle" for r in d["runs"])')" = True
check "sequences: noop passes no step" test "$(runs 'sum(r["pass"] for r in d["runs"] if r["config"] == "noop")')" = 0
check "sequences: steps after the first ran in the same repo" test "$(runs 'sorted({r["step"] for r in d["runs"]})[:3]')" = "[1, 2, 3]"
check "sequences: no earlier hidden test file is present when a step starts" test "$(runs 'sum(len(r["stale_hidden"]) for r in d["runs"])')" = 0
# What Loki could learn from is read from the repo's lessons file; a branch an earlier step left
# behind is never re-scored as this step's work.
learn_out="$(cd benchmarks/h2h && python3 -I -c '
import json, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, ".")
import h2h
r = Path(tempfile.mkdtemp(dir=sys.argv[1]))
(r / ".loki/memory/semantic").mkdir(parents=True)
(r / ".loki/memory/semantic/pr-lessons.json").write_text(json.dumps({"version": 2, "lessons": [
    {"kind": "run"}, {"kind": "receipt", "example": {"files": []}, "justified_by": {"verdict": "VERIFIED"}},
    {"kind": "receipt", "example": {"files": []}, "justified_by": {"verdict": "NOT_PROVEN"}}, {"kind": "receipt"}]}))
print("counts", h2h.lesson_counts(r, r / "no-home"))
g = lambda *a: subprocess.run(["git", "-C", str(r), *a], capture_output=True, text=True, check=True).stdout.strip()
g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.invalid"); g("config", "user.name", "t")
(r / "a").write_text("1"); g("add", "a"); g("commit", "-q", "-m", "base"); base = g("rev-parse", "HEAD")
g("checkout", "-q", "-b", "loki/a-old"); (r / "a").write_text("2"); g("commit", "-qam", "old")
g("checkout", "-q", "main"); before = h2h.loki_branches(r)
g("checkout", "-q", "-b", "loki/b-new"); (r / "a").write_text("3"); g("commit", "-qam", "new"); g("checkout", "-q", "main")
print("picked", h2h.loki_branch_checkout(r, base, before))
# The step state commit works whether or not the contestant gitignored .loki, and never commits it.
for ignored in (True, False):
    (r / ".gitignore").write_text(".loki/\n" if ignored else "")
    (r / ".loki/state.json").write_text("{}"); (r / "a").write_text("step" + str(ignored))
    h2h.commit_step_state(r, 2)
    print("step-commit", ignored, g("log", "-1", "--format=%s"), ".loki" in g("ls-tree", "-r", "--name-only", "HEAD"), g("status", "--porcelain", "--untracked-files=no") == "")
# Every arm sets its knobs explicitly, so an engine default never decides which arm is which.
pick = lambda c: {k: v for k, v in h2h.config_env(c, {}).items() if k in ("LOKI_PR_LESSONS", "LOKI_WORKED_EXAMPLE", "LOKI_NO_PR_LESSONS")}
print("arms", sorted(pick("loki-haiku-learn").items()), sorted(pick("loki-haiku-nolearn").items()))
print("arms2", sorted(pick("loki-haiku-lessons").items()), sorted(pick("loki-haiku-example").items()))
# One step: its own mistakes, the repeats among them, and what it was told.
(r / ".loki/runs/e10-b").mkdir(parents=True)
(r / ".loki/runs/e10-b/lessons-injected.json").write_text(json.dumps({"ids": ["run-a"], "run_ids": ["run-a"], "bytes": 210, "run_bytes": 190, "worked": None}))
sub = lambda rid: {"run_id": rid, "text": "x", "files": [], "at": "t"}
(r / ".loki/memory/semantic/pr-lessons.json").write_text(json.dumps({"version": 2, "lessons": [
    {"id": "run-a", "kind": "run", "category": "check-failed", "seen": 2, "subs": [sub("e10-a"), sub("e10-b")]},
    {"id": "run-n", "kind": "run", "category": "edited-existing-test", "seen": 1, "subs": [sub("e10-b")]},
    {"id": "run-t", "kind": "run", "category": "stage-time-limit", "seen": 2, "subs": [sub("e10-a"), sub("e10-b")]}]}))
sl = h2h.step_learning(r, r / "no-home", {"run-a", "run-t"}, "e10-b")
print("learning", sl["mistakes"], sl["repeats"], sl["injected_run_bytes"], sl["injected_ids"])
' "$T")"
has "lessons: run, receipt and VERIFIED worked-example counts" "$learn_out" "counts {'run': 1, 'receipt': 3, 'worked_example': 1}"
has "a branch left by an earlier step is skipped" "$learn_out" "picked loki/b-new"
has "step state commits when .loki is gitignored, without .loki" "$learn_out" "step-commit True h2h: state after step 2 False True"
has "step state commits when .loki is not gitignored, without .loki" "$learn_out" "step-commit False h2h: state after step 2 False True"
has "learning arms: learn opts in to lessons and the worked example, nolearn turns them off" "$learn_out" "arms [('LOKI_PR_LESSONS', '1'), ('LOKI_WORKED_EXAMPLE', '1')] [('LOKI_NO_PR_LESSONS', '1')]"
has "learning arms: lessons-only and example-only set both knobs explicitly" "$learn_out" "arms2 [('LOKI_PR_LESSONS', '1'), ('LOKI_WORKED_EXAMPLE', '0')] [('LOKI_PR_LESSONS', '0'), ('LOKI_WORKED_EXAMPLE', '1')]"
has "step learning: recurring-class mistakes, repeats of an earlier step's class, injected bytes and ids" "$learn_out" "learning ['run-a', 'run-n'] ['run-a'] 190 ['run-a']"

# Learning curve vs raw Claude Code (--sequences with raw and Sonnet arms, --laps): arms, raw cost, laps, memory
# across a lap, curve and paired statistics on fixed records.
arm_out="$(cd benchmarks/h2h && python3 -I -c '
import sys; sys.path.insert(0, "."); import h2h
keys = ("LOKI_SESSION_MODEL", "LOKI_PR_LESSONS", "LOKI_WORKED_EXAMPLE", "LOKI_NO_PR_LESSONS")
pick = lambda c: sorted((k, v) for k, v in h2h.config_env(c, {}).items() if k in keys)
for c in ("loki-sonnet-learn", "loki-sonnet-nolearn", "loki-haiku-learn", "loki-haiku-lessons", "loki-haiku-example", "loki-haiku-nolearn"):
    print("arm", c, pick(c))
print("raw", h2h.SEQUENCE_RAW_CONFIGS, all(c in h2h.CONFIGS for c in h2h.SEQUENCE_RAW_CONFIGS))')"
has "arms: loki-sonnet-learn pins sonnet and turns both learn knobs on" "$arm_out" "arm loki-sonnet-learn [('LOKI_PR_LESSONS', '1'), ('LOKI_SESSION_MODEL', 'sonnet'), ('LOKI_WORKED_EXAMPLE', '1')]"
has "arms: loki-sonnet-nolearn pins sonnet and turns learning off" "$arm_out" "arm loki-sonnet-nolearn [('LOKI_NO_PR_LESSONS', '1'), ('LOKI_SESSION_MODEL', 'sonnet')]"
has "arms: the haiku learn arm is unchanged" "$arm_out" "arm loki-haiku-learn [('LOKI_PR_LESSONS', '1'), ('LOKI_SESSION_MODEL', 'haiku'), ('LOKI_WORKED_EXAMPLE', '1')]"
has "arms: the haiku lessons arm is unchanged" "$arm_out" "arm loki-haiku-lessons [('LOKI_PR_LESSONS', '1'), ('LOKI_SESSION_MODEL', 'haiku'), ('LOKI_WORKED_EXAMPLE', '0')]"
has "arms: the haiku example arm is unchanged" "$arm_out" "arm loki-haiku-example [('LOKI_PR_LESSONS', '0'), ('LOKI_SESSION_MODEL', 'haiku'), ('LOKI_WORKED_EXAMPLE', '1')]"
has "arms: the haiku nolearn arm is unchanged" "$arm_out" "arm loki-haiku-nolearn [('LOKI_NO_PR_LESSONS', '1'), ('LOKI_SESSION_MODEL', 'haiku')]"
has "arms: raw sequence arms are valid raw configs" "$arm_out" "raw ['raw-haiku', 'raw-sonnet'] True"
python3 -I benchmarks/h2h/h2h.py --sequences all --configs raw-opus-verify >"$T/badarm.log" 2>&1
check "sequences: a raw arm outside the sequence list is refused" test "$?" != 0

# A raw arm in a sequence records its own cost and session (not the $0 a non-Loki arm used to get). The stub applies
# step 1's solution at every step, so step 1 passes and the later steps are recorded as scored.
SQ=py-report-formats
J="$T/rawseq.json"
E2E_STUB_OVERLAY="$ROOT/benchmarks/h2h/sequences/$SQ/steps/s1/solution" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --sequences "$SQ" --configs raw-sonnet --out "$J" >"$T/rawseq.log" 2>&1
check "raw sequence arm: runner exits 0" test "$?" = 0
check "raw sequence arm: every step records the stub's cost" test "$(runs 'sorted({r["cost_usd"] for r in d["runs"]})')" = "[0.0123]"
check "raw sequence arm: every step is one session" test "$(runs 'sorted({r["sessions"] for r in d["runs"]})')" = "[1]"
check "raw sequence arm: step 1 passes, later steps are scored" test "$(runs '[r["pass"] for r in d["runs"]]')" = "[1, 0, 0]"
check "raw sequence arm: run_index counts the steps" test "$(runs '[r["run_index"] for r in d["runs"]]')" = "[1, 2, 3]"

# --laps: every sequence runs again from its base commit in the same repo. Oracle passes every step of both laps, noop none;
# each lap starts from a clean base, and the oracle's second-lap step 1 really re-applies work (the reset removed lap 1).
J="$T/laps.json"
TMPDIR="$T" bash benchmarks/h2h/run.sh --sequences all --configs oracle,noop --laps 2 --jobs 4 --out "$J" >"$T/laps.log" 2>&1
check "laps 2: runner exits 0" test "$?" = 0
check "laps 2: records carry lap 1 and 2" test "$(runs 'sorted({r["lap"] for r in d["runs"]})')" = "[1, 2]"
check "laps 2: run_index runs 1..2*steps for every sequence" test "$(runs 'all(sorted(r["run_index"] for r in d["runs"] if (r["config"], r["sequence"]) == (c, s)) == list(range(1, 2 * n + 1)) for c, s, n in {(r["config"], r["sequence"], max(x["step"] for x in d["runs"] if x["sequence"] == r["sequence"])) for r in d["runs"]})')" = True
check "laps 2: every lap starts from the base tree" test "$(runs 'all(r["lap_start_clean"] for r in d["runs"] if r["step"] == 1) and sum(1 for r in d["runs"] if r["step"] == 1) > 0')" = True
check "laps 2: oracle lap-2 step 1 re-applies work" test "$(runs 'all(r["files_changed"] > 0 for r in d["runs"] if r["config"] == "oracle" and r["lap"] == 2 and r["step"] == 1)')" = True
check "laps 2: oracle passes every step of both laps" test "$(runs 'all(r["pass"] for r in d["runs"] if r["config"] == "oracle")')" = True
check "laps 2: noop passes none" test "$(runs 'sum(r["pass"] for r in d["runs"] if r["config"] == "noop")')" = 0
check "laps 2: no stale hidden file at any step" test "$(runs 'sum(len(r["stale_hidden"]) for r in d["runs"])')" = 0
check "laps 2: the results file records laps, the curve and the paired list" test "$(runs '(d["laps"], sorted(d["curve"]), d["paired"])')" = "(2, ['by_run_index', 'first_vs_last'], [])"

# reset_lap keeps Loki's memory and removes the step work.
lap_out="$(cd benchmarks/h2h && python3 -I -c '
import sys, tempfile
from pathlib import Path
sys.path.insert(0, "."); import h2h
d = Path(tempfile.mkdtemp(dir=sys.argv[1])); r = d / "repo"
base0 = h2h.prepare_repo({"dir": h2h.SEQUENCES_DIR / "py-report-formats"}, r)
(r / ".loki/memory/semantic").mkdir(parents=True); (r / ".loki/memory/semantic/pr-lessons.json").write_text("{}")
(r / "step_work.py").write_text("x = 1\n"); h2h.commit_step_state(r, 1)
(r / "step_extra.py").write_text("y = 2\n")
h2h.git(r, "checkout", "-q", "-b", "loki/e10-x")
h2h.reset_lap(r, base0)
print("lap-reset", (r / ".loki/memory/semantic/pr-lessons.json").exists(), (r / "step_work.py").exists(), (r / "step_extra.py").exists(),
      h2h.git(r, "rev-parse", "HEAD^{tree}") == h2h.git(r, "rev-parse", f"{base0}^{{tree}}"), h2h.git(r, "branch", "--show-current").strip())' "$T")"
has "reset_lap: .loki memory survives, step work and strays are gone, tree is the base, back on main" "$lap_out" "lap-reset True False False True main"

# Curve and paired statistics on fixed records: 2 sequences x 2 reps x run_index 1..4 (2 steps, 2 laps), raw-sonnet and loki-sonnet-learn.
# raw: run 3 fails on rep 1; one cost unmeasured. loki: one failure at run 1; one pass needed a fix round.
stat_out="$(cd benchmarks/h2h && python3 -I -c '
import json, sys
sys.path.insert(0, "."); import h2h
runs = []
for seq in "AB":
    for rep in (1, 2):
        for ri in (1, 2, 3, 4):
            base = {"sequence": seq, "rep": rep, "run_index": ri, "step": (ri - 1) % 2 + 1, "lap": (ri - 1) // 2 + 1}
            runs.append({**base, "config": "raw-sonnet", "pass": 0 if (ri == 3 and rep == 1) else 1,
                         "cost_usd": None if (seq, rep, ri) == ("A", 2, 1) else 0.10, "sessions": 1})
            runs.append({**base, "config": "loki-sonnet-learn", "pass": 0 if (seq, rep, ri) == ("B", 2, 1) else 1, "cost_usd": 0.05,
                         "fix_rounds": 1 if (seq, rep, ri) == ("A", 1, 2) else 0, "sessions": 2})
cfgs = ["raw-sonnet", "loki-sonnet-learn"]
cv = h2h.summarize_curve(runs, cfgs)
for c in cfgs:
    rows = [x for x in cv["by_run_index"] if x["config"] == c]
    print("curve", c, [(x["n"], x["passed"], x["first_pass"], x["cost_unmeasured"]) for x in rows], [x["mean_cost_usd"] for x in rows])
    f = [x for x in cv["first_vs_last"] if x["config"] == c][0]
    print("fvl", c, f["first"]["run_index"], f["first"]["pass_ci95"], f["last"]["run_index"], f["last"]["pass_ci95"], f["first"]["cost_per_pass_usd"])
p = h2h.paired(runs, "loki-sonnet-learn", "raw-sonnet")
print("paired", p["n_pairs"], p["delta_pass"]["point"], p["delta_first_pass"]["point"], p["cost_ratio"]["point"], p["cost_ratio"]["n_cost_pairs"])
print("ci-same", json.dumps(p, sort_keys=True) == json.dumps(h2h.paired(runs, "loki-sonnet-learn", "raw-sonnet"), sort_keys=True),
      all(p[k]["ci95"] and p[k]["ci95"][0] <= p[k]["point"] <= p[k]["ci95"][1] for k in ("delta_pass", "delta_first_pass", "cost_ratio")))
print("all", [(x["a"], x["b"], x["n_pairs"]) for x in h2h.paired_all(runs, cfgs)])')"
has "curve: raw-sonnet per-run n, passes, first-pass, unmeasured costs and mean cost" "$stat_out" "curve raw-sonnet [(4, 4, 4, 1), (4, 4, 4, 0), (4, 2, 2, 0), (4, 4, 4, 0)] [0.1, 0.1, 0.1, 0.1]"
has "curve: a Loki pass with a fix round is not first-pass" "$stat_out" "curve loki-sonnet-learn [(4, 3, 3, 0), (4, 4, 3, 0), (4, 4, 4, 0), (4, 4, 4, 0)] [0.05, 0.05, 0.05, 0.05]"
has "first vs last: Wilson bounds for run 1 (3/4) and run 4 (4/4), and $ per pass" "$stat_out" "fvl loki-sonnet-learn 1 [0.3006, 0.9544] 4 [0.5101, 1.0] 0.0667"
has "paired: 16 pairs, pass +1/16, first-pass 0, cost ratio 0.5 over 15 measured pairs" "$stat_out" "paired 16 0.0625 0.0 0.5 15"
has "paired: the bootstrap interval is deterministic and brackets the point" "$stat_out" "ci-same True True"
has "paired: loki-sonnet-learn is compared with raw-sonnet only" "$stat_out" "all [('loki-sonnet-learn', 'raw-sonnet', 16)]"

# A Loki learning arm end to end on the stub provider, next to a raw arm, over two laps: a 2-step sequence built here from
# tests/min/fixtures/e2e/repo (no committed duplicate fixture). Lap 2 step 1 must be handed lap 1's worked example, which
# is what the -learn suffix switches on; the results file carries the curve and the paired list.
# The stub adds multiply() and writes no test (plain done mode): the visible calc.test.ts exercises multiply, so lap 1 is VERIFIED and
# teaches a worked example. Any E2E_STUB_TEST_EDIT also writes multiply.test.ts, a test only this session wrote; since R2-5 (9186920aa)
# and the label rules a change proven only by its own session's tests seals NOT PROVEN, and a NOT PROVEN receipt rightly teaches no worked example.
FIX="$ROOT/tests/min/fixtures/e2e"
SD="$T/seqs/calc"; mkdir -p "$SD/repo" "$SD/steps/s1/hidden" "$SD/steps/s1/solution" "$SD/steps/s2/hidden" "$SD/steps/s2/solution"
cp "$FIX/repo/"* "$SD/repo/"
cat > "$SD/meta.json" <<'JSON'
{"lang": "ts", "protected": ["calc.test.ts", "bunfig.toml"], "steps": [
 {"id": "s1", "hidden": {"mul.hidden.test.ts": "h2h_hidden_s1.test.ts"}, "hidden_cmd": ["bun", "test", "./h2h_hidden_s1.test.ts"]},
 {"id": "s2", "hidden": {"mul.hidden.test.ts": "h2h_hidden_s2.test.ts"}, "hidden_cmd": ["bun", "test", "./h2h_hidden_s2.test.ts"]}]}
JSON
printf 'add multiply(a, b) to calc.ts returning the product of two numbers\n' > "$SD/steps/s1/task.txt"
printf 'add multiply(a, b) to calc.ts returning the product of two numbers\n' > "$SD/steps/s2/task.txt"
for s in s1 s2; do
  printf 'import { expect, test } from "bun:test";\nimport { multiply } from "./calc";\n\ntest("multiply", () => {\n  expect(multiply(3, 4)).toBe(12);\n});\n' > "$SD/steps/$s/hidden/mul.hidden.test.ts"
  printf 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n' > "$SD/steps/$s/solution/calc.ts"
done
# Give both child reviewers priced replies. A missing reply or an empty zero-cost result has no measured bill.
printf '%s\n' 'MET 1: multiply was checked by calc.test.ts' > "$T/learnseq.lines"
E2E_STUB_REVIEW=PASS E2E_STUB_LINECHECK_FILE="$T/learnseq.lines" \
H2H_SEQUENCES_DIR="$T/seqs" E2E_STUB_MODE=done E2E_STUB_USAGE=50 LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" \
    H2H_LOKI_ENV="LOKI_E10_INVOKER=cli,LOKI_CLAUDE_CLI=$FIX/bin/claude,LOKI_E10_PLAN=1,LOKI_ALLOW_UNPINNED_AGENT=1" TMPDIR="$T" \
    bash benchmarks/h2h/run.sh --sequences calc --configs raw-sonnet,loki-sonnet-learn --laps 2 --timeout 300 --allow-dirty \
    --out "$T/learnseq.json" >"$T/learnseq.log" 2>&1
check "learning arm on the stub: runner exits 0" test "$?" = 0
J="$T/learnseq.json"
check "learning arm on the stub: 4 raw and 4 Loki step records" test "$(runs '(sum(r["config"] == "raw-sonnet" for r in d["runs"]), sum(r["config"] == "loki-sonnet-learn" for r in d["runs"]))')" = "(4, 4)"
check "learning arm on the stub: every Loki step completes with a verified receipt and a measured bill" test "$(runs 'all(r["run_id"] and r["exit_code"] == 0 and not r["timed_out"] and r["receipt_verdict"] == "VERIFIED" and type(r["cost_usd"]) in (int, float) and r["cost_usd"] > 0 and r["unpriced_sessions"] == 0 for r in d["runs"] if r["config"].startswith("loki"))')" = True
check "learning arm on the stub: lap-2 step 1 saw lap 1's worked example in its repo" test "$(runs '[r["lessons_before"]["worked_example"] >= 1 for r in d["runs"] if r["config"].startswith("loki") and r["lap"] == 2 and r["step"] == 1]')" = "[True]"
check "learning arm on the stub: lap-2 step 1 was injected a worked example" test "$(runs '[bool(r["worked_example"]) for r in d["runs"] if r["config"].startswith("loki") and r["lap"] == 2 and r["step"] == 1]')" = "[True]"
check "learning arm on the stub: lap-1 step 1 had nothing to inject" test "$(runs '[r["worked_example"] for r in d["runs"] if r["config"].startswith("loki") and r["run_index"] == 1]')" = "[None]"
check "learning arm on the stub: curve and paired are in the results file" test "$(runs '(sorted(d["curve"]), [(p["a"], p["b"], p["n_pairs"]) for p in d["paired"]])')" = "(['by_run_index', 'first_vs_last'], [('loki-sonnet-learn', 'raw-sonnet', 4)])"

# Replay and hard suites keep only meta.json and task.txt here; the snapshot is rebuilt from the upstream at the
# pinned commits and must match meta's snapshot_sha256. Offline: a tiny local upstream proves the rebuild, the
# cache, every refusal, oracle/noop scoring and the leak check. H2H_SELFCHECK_FETCH=1 also fetches every real
# replay and hard task and runs their oracle/noop self-check (network, about a minute on a cold cache).
export H2H_CACHE="${H2H_CACHE:-$T/h2h-cache}"
UP="$T/upstream-tiny"
mkdir -p "$UP/calc" "$UP/tests"
git -C "$UP" init -q -b main
git -C "$UP" config user.name t; git -C "$UP" config user.email t@example.invalid; git -C "$UP" config commit.gpgsign false
printf 'MIT License\n' >"$UP/LICENSE"
printf 'def add(a, b):\n    return a - b  # BUG\n' >"$UP/calc/core.py"
printf 'def twice(x):\n    return x\n' >"$UP/calc/util.py"
: >"$UP/calc/__init__.py"
printf 'from calc.core import add\n\n\ndef test_add_zero():\n    assert add(1, 0) == 1\n' >"$UP/tests/test_core.py"
printf 'not vendored\n' >"$UP/NOTES.txt"
git -C "$UP" add -A; git -C "$UP" commit -qm parent
printf 'def add(a, b):\n    return a + b\n' >"$UP/calc/core.py"
printf 'def twice(x):\n    return 2 * x\n' >"$UP/calc/util.py"
printf 'from calc.core import add\nfrom calc.util import twice\n\n\ndef test_add_zero():\n    assert add(1, 0) == 1\n\n\ndef test_add():\n    assert add(2, 3) == 5 and twice(2) == 4\n' >"$UP/tests/test_core.py"
git -C "$UP" add -A; git -C "$UP" commit -qm fix
tiny_out="$(cd benchmarks/h2h && python3 -I -c '
import json, os, shutil, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, "."); import h2h
T, UP = Path(sys.argv[1]), Path(sys.argv[2])
g = lambda *a: subprocess.run(["git", "-C", str(UP), *a], capture_output=True, text=True, check=True).stdout
parent, fix = g("rev-parse", "HEAD~1").strip(), g("rev-parse", "HEAD").strip()
# The expected snapshot, written out independently of the fetch path.
exp = T / "tiny-expected"
for rel, body in (("repo/LICENSE", "MIT License\n"), ("repo/calc/__init__.py", ""),
                  ("repo/calc/core.py", "def add(a, b):\n    return a - b  # wrong sign\n"),
                  ("repo/calc/util.py", "def twice(x):\n    return x\n"),
                  ("repo/tests/test_core.py", "from calc.core import add\n\n\ndef test_add_zero():\n    assert add(1, 0) == 1\n"),
                  ("repo/conftest.py", "# added by the harness\n"),
                  ("hidden/tests/test_core.py", g("show", f"{fix}:tests/test_core.py")),
                  ("solution/calc/core.py", g("show", f"{fix}:calc/core.py")), ("solution/calc/util.py", g("show", f"{fix}:calc/util.py"))):
    (exp / rel).parent.mkdir(parents=True, exist_ok=True); (exp / rel).write_text(body)
meta = {"difficulty": "normal", "shape": "multi-file", "lang": "py", "kind": "replay",
        "hidden": {"tests/test_core.py": "tests/test_core.py"},
        "hidden_cmd": ["python3", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"],
        "visible_cmd": ["python3", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"], "protected": ["tests"],
        "snapshot_sha256": h2h.snapshot_digest(exp),
        "source": {"upstream": UP.as_uri(), "license": "MIT", "license_file": "LICENSE", "parent_commit": parent, "fix_commit": fix,
                   "vendored_paths": ["LICENSE", "calc", "tests"], "solution_files": ["calc/core.py", "calc/util.py"],
                   "add_files": {"conftest.py": "# added by the harness\n"},
                   "patch_files": {"repo/calc/core.py": [["# BUG", "# wrong sign", 1]]}}}
suite = T / "tiny-suite"
def put(tid, m):
    (suite / tid).mkdir(parents=True, exist_ok=True)
    (suite / tid / "meta.json").write_text(json.dumps(m)); (suite / tid / "task.txt").write_text("add() subtracts\n")
put("py-tiny", meta)
t = h2h.load_task("py-tiny", suite)
d = t["dir"]
print("built", d.parent == Path(os.environ["H2H_CACHE"]) / "tasks", sorted(p.name for p in d.iterdir()),
      (d / "repo/NOTES.txt").exists(), (d / "repo/calc/core.py").read_text().endswith("# wrong sign\n"),
      (d / "repo/conftest.py").is_file(), (d / "hidden/tests/test_core.py").read_text().count("def test_") == 2)
moved = UP.with_name("upstream-moved"); UP.rename(moved); shutil.rmtree(Path(os.environ["H2H_CACHE"]) / "git")
print("cached", h2h.load_task("py-tiny", suite)["dir"] == d)
moved.rename(UP)
hf = d / "hidden/tests/test_core.py"; keep = hf.read_bytes(); hf.write_bytes(keep + b"\n")
try:
    h2h.load_task("py-tiny", suite); print("tamper built")
except RuntimeError as e:
    print("tamper", "refused" if "not snapshot_sha256" in str(e) else str(e))
hf.write_bytes(keep)
def refused(tid, **edit):
    m = json.loads(json.dumps(meta)); src = edit.pop("source", {}); m.update(edit); m["source"].update(src); put(tid, m)
    try:
        h2h.load_task(tid, suite); return "built"
    except RuntimeError as e:
        return "refused: " + ("digest" if "does not match" in str(e) else "patch" if "occurs" in str(e) else "fetch" if "cannot fetch" in str(e)
                              else "escape" if "leaves the snapshot" in str(e) else str(e))
print("tampered", refused("py-tiny-b", snapshot_sha256="0" * 64))
print("patchcount", refused("py-tiny-c", snapshot_sha256="1" * 64, source={"patch_files": {"repo/calc/core.py": [["# BUG", "# x", 2]]}}))
print("unfetchable", refused("py-tiny-d", snapshot_sha256="2" * 64, source={"parent_commit": "f" * 40}))
print("escape", refused("py-tiny-e", snapshot_sha256="3" * 64, source={"add_files": {"../../escape.txt": "x"}}),
      refused("py-tiny-f", snapshot_sha256="4" * 64, source={"patch_files": {"/tmp/escape.txt": [["a", "b", 1]]}}),
      [str(p) for p in Path(os.environ["H2H_CACHE"]).rglob("escape.txt")])
print("no-partial", sorted(p.name for p in (Path(os.environ["H2H_CACHE"]) / "tasks").iterdir()) == [d.name])
work = T / "tiny-work"; work.mkdir()
o, n = h2h.run_one("oracle", t, 1, work, 120, False), h2h.run_one("noop", t, 1, work, 120, False)
print("score", o["pass"], n["pass"], o["hidden_leaked_before_scoring"], n["hidden_leaked_before_scoring"])
# Leak check: the hidden file is scored over the visible test of the same name, so only its exact content counts.
r = Path(tempfile.mkdtemp(dir=T)) / "repo"; base = h2h.prepare_repo(t, r)
print("clean", h2h.hidden_leaks(t, r, base))
(r / "calc/tests").mkdir(); (r / "calc/tests/test_core.py").write_text("x = 1\n")
print("namesake", h2h.hidden_leaks(t, r, base))
shutil.copyfile(d / "hidden/tests/test_core.py", r / "calc/tests/test_core.py")
print("copied", h2h.hidden_leaks(t, r, base))
shutil.copyfile(d / "hidden/tests/test_core.py", r / "tests/test_core.py")
print("overlaid", h2h.hidden_leaks(t, r, base))
' "$T" "$UP" 2>&1)"
has "pinned task: rebuilt in the cache from the upstream with only the vendored paths, the patch, the added file and the fix tests" "$tiny_out" "built True ['.complete', 'hidden', 'repo', 'solution'] False True True True"
has "pinned task: a built snapshot is reused without the upstream or the git cache" "$tiny_out" "cached True"
has "pinned task: a snapshot that does not match snapshot_sha256 is refused" "$tiny_out" "tampered refused: digest"
has "pinned task: a patch target with the wrong count is refused" "$tiny_out" "patchcount refused: patch"
has "pinned task: an unfetchable commit is refused" "$tiny_out" "unfetchable refused: fetch"
has "pinned task: a cached snapshot edited after it was built is refused" "$tiny_out" "tamper refused"
has "pinned task: an add_files or patch_files path outside the snapshot is refused before anything is written" "$tiny_out" "escape refused: escape refused: escape []"
has "pinned task: a refused build leaves nothing in the cache" "$tiny_out" "no-partial True"
has "pinned task: the fix passes, the parent fails, no leak" "$tiny_out" "score 1 0 [] []"
has "leak check: clean copy" "$tiny_out" "clean []"
has "leak check: a namesake file is not a leak" "$tiny_out" "namesake []"
has "leak check: hidden content under another path is a leak" "$tiny_out" "copied ['calc/tests/test_core.py']"
has "leak check: hidden content over the visible test is a leak" "$tiny_out" "overlaid ['calc/tests/test_core.py', 'tests/test_core.py']"

# Every replay and hard task is a pinned spec: no snapshot is committed, and each records a permissive license,
# the license file among its vendored paths, the issue, both commits and the snapshot digest.
spec_check='
import json, glob, os, re, sys
ok, n = True, 0
for p in glob.glob(sys.argv[1] + "/*/meta.json"):
    name, own = os.path.basename(os.path.dirname(p)), {"hc2": "hc2-", "hc3": "hc3-"}.get(sys.argv[2])
    if (not name.startswith(own)) if own else name.startswith(("hc2-", "hc3-")):
        continue  # replay/ holds the hc2 and hc3 held-out sets too; each suite is checked on its own tasks
    m = json.load(open(p)); s = m["source"]; d = os.path.dirname(p); n += 1
    ok &= sorted(os.listdir(d)) == ["meta.json", "task.txt"] and os.path.getsize(os.path.join(d, "task.txt")) > 0
    ok &= s["license"] in ("MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause") and m["kind"] == "replay"
    ok &= any(s["license_file"] == v or s["license_file"].startswith(v.rstrip("/") + "/") for v in s["vendored_paths"])
    ok &= all(re.fullmatch("[0-9a-f]{40}", s[k]) is not None for k in ("fix_commit", "parent_commit")) and "/issues/" in s["issue"]
    ok &= re.fullmatch("[0-9a-f]{64}", m["snapshot_sha256"]) is not None and s["upstream"].startswith("https://github.com/")
    ok &= all(re.fullmatch("[0-9a-f]{40}", sm["commit"]) is not None for sm in (s.get("submodules") or {}).values())
    if sys.argv[2] == "hard":
        ok &= len(s["solution_files"]) >= 2 and m["difficulty"] == "hard"
print(ok, n)'
nrep="$(python3 -I -c "$spec_check" benchmarks/h2h/replay replay)"
check "replay: every task is a pinned spec with a permissive license, its license file, the issue and both commits" test "${nrep% *}" = True
check "replay: 6 to 10 tasks (${nrep#* })" test "${nrep#* }" -ge 6 -a "${nrep#* }" -le 10
nhc2="$(python3 -I -c "$spec_check" benchmarks/h2h/replay hc2)"
check "hc2: every held-out task is a pinned spec with a permissive license, its license file, the issue and both commits" test "${nhc2% *}" = True
check "hc2: 8 held-out tasks (${nhc2#* })" test "${nhc2#* }" = 8
nhc3="$(python3 -I -c "$spec_check" benchmarks/h2h/replay hc3)"
check "hc3: every held-out task is a pinned spec with a permissive license, its license file, the issue and both commits" test "${nhc3% *}" = True
# hc3 is 0 tasks until its build commit (HELDOUT-CAL-3.md) and 8 after it; any other count is a partial or padded set.
check "hc3: 0 (not built) or 8 held-out tasks (${nhc3#* })" test "${nhc3#* }" = 0 -o "${nhc3#* }" = 8
# --suite replay never lists a held-out hc2- or hc3- task, --suite hc2 and --suite hc3 list only their own prefix,
# and together they are every replay/ task.
check "hc2/hc3: suite_task_ids splits replay/ into the tuning set, the hc2 and the hc3 held-out sets" test "$(python3 -I -c '
import sys; sys.path.insert(0, "benchmarks/h2h"); import h2h
r, h, h3 = h2h.suite_task_ids("replay"), h2h.suite_task_ids("hc2"), h2h.suite_task_ids("hc3")
every = sorted(p.name for p in h2h.SUITES["replay"].iterdir() if (p / "meta.json").is_file())
print(bool(r) and len(h) == 8 and all(i.startswith("hc2-") for i in h) and len(h3) in (0, 8) and all(i.startswith("hc3-") for i in h3)
      and not any(i.startswith(("hc2-", "hc3-")) for i in r) and sorted(r + h + h3) == every)')" = True
nhard="$(python3 -I -c "$spec_check" benchmarks/h2h/fixtures/hard hard)"
check "hard: every task is a pinned multi-file spec with a permissive license, its license file, the issue and both commits" test "${nhard% *}" = True
check "hard: at least 8 candidate tasks (${nhard#* })" test "${nhard#* }" -ge 8

if [ "${H2H_SELFCHECK_FETCH:-0}" = 1 ] && ! _min_offline; then
    for suite in replay hard hc2 hc3; do
        J="$T/$suite.json"
        case "$suite" in replay) n="${nrep#* }" ;; hc2) n="${nhc2#* }" ;; hc3) n="${nhc3#* }" ;; *) n="${nhard#* }" ;; esac
        # An empty suite writes an empty result and exits 0, which would read as a pass; hc3 has no task until it is built.
        if [ "$n" = 0 ]; then echo "  SKIP: $suite oracle/noop self-check: no task built yet"; continue; fi
        TMPDIR="$T" bash benchmarks/h2h/run.sh --suite "$suite" --configs oracle,noop --jobs 4 --out "$J" >"$T/$suite.log" 2>&1
        check "$suite oracle/noop: runner exits 0 (snapshots rebuilt, no leak, no harness error)" test "$?" = 0
        check "$suite: self-check covered every task ($n)" test "$(runs 'len(d["tasks"])')" = "$n"
        check "$suite: the merged fix passes every task" test "$(runs '[s["passed"] == s["n"] for s in d["summary"] if s["config"] == "oracle"]')" = "[True]"
        check "$suite: the parent commit passes no task" test "$(runs '[s["passed"] for s in d["summary"] if s["config"] == "noop"]')" = "[0]"
        failed_oracle="$(runs '",".join(r["task"] for r in d["runs"] if r["config"] == "oracle" and not r["pass"])')"
        [ -z "$failed_oracle" ] || echo "  $suite oracle failed on: $failed_oracle"
    done
else
    echo "  SKIP: upstream-oracle-noop: replay and hard oracle/noop self-checks fetch upstream snapshots (set H2H_SELFCHECK_FETCH=1)"
fi

# Selection rule: a hard task qualifies only if its fix touches 2+ files and raw-haiku-verify passed under half
# of its pilot runs; a paid run without --tasks takes only qualifying tasks.
check "hard: every qualified task meets the selection rule, and every candidate records its pilot" test "$(python3 -I -c '
import json, glob
ms = [json.load(open(p)) for p in glob.glob("benchmarks/h2h/fixtures/hard/*/meta.json")]
ok = all("pilot" in m and "qualified" in m for m in ms)
ok &= all(m["pilot"]["runs"] >= 2 and m["pilot"]["passed"] / m["pilot"]["runs"] < 0.5 and len(m["source"]["solution_files"]) >= 2 for m in ms if m["qualified"])
ok &= all(m.get("excluded_because") for m in ms if not m["qualified"])
print(ok, sum(m["qualified"] for m in ms) >= 8)')" = "True True"
check "hard: every task's pilot counts and engine match the committed pilot results file" test "$(python3 -I -c '
import json, glob, os
d = json.load(open("benchmarks/h2h/results/2026-11-01-2499d6aee-hard-pilot.json"))
c = {}
for r in d["runs"]:
    c.setdefault(r["task"], [0, 0]); c[r["task"]][0] += bool(r["pass"]); c[r["task"]][1] += 1
ok = d["configs"] == ["raw-haiku-verify"] and d["provenance"][0]["dirty_count"] == 0
for p in glob.glob("benchmarks/h2h/fixtures/hard/*/meta.json"):
    pl = json.load(open(p))["pilot"]; t = os.path.basename(os.path.dirname(p))
    ok &= pl["config"] == "raw-haiku-verify" and [pl["passed"], pl["runs"]] == c.get(t) and pl["engine_sha"] == d["provenance"][0]["engine_sha"]
print(ok)')" = True
q_out="$(cd benchmarks/h2h && python3 -I -c '
import json, sys; sys.path.insert(0, "."); import h2h
ids = sorted(p.name for p in h2h.SUITES["hard"].iterdir() if (p / "meta.json").is_file())
ts = [dict(json.loads((h2h.SUITES["hard"] / i / "meta.json").read_text()), id=i) for i in ids]
paid = h2h.select_tasks(ts, ["raw-haiku", "loki-haiku"], False)
print("select", all(t["qualified"] for t in paid), len(paid) == sum(t["qualified"] for t in ts) < len(ts),
      len(h2h.select_tasks(ts, ["oracle", "noop"], False)) == len(ts), len(h2h.select_tasks(ts, ["raw-haiku"], True)) == len(ts))')"
has "hard: paid runs take only qualifying tasks; the self-check and named tasks take every one" "$q_out" "select True True True True"

# ---- FOREIGN-PATCH HARNESS (GitHub issues 902 and 903; benchmarks/h2h/foreign.py, in-image.sh) --------------------------------------
# A patch someone else wrote goes through the `loki start` check (loki --seal-existing, no build session) on the stub provider: no model, no
# network, no image pull. The image path runs through a stand-in container CLI (tests/min/fixtures/h2h-foreign/docker) that logs its argv and
# runs the command on the host. Asserts: the label and statement are written outside the run dir; the statement records the patch source and
# that Loki did not build the change; a known-wrong patch labels below VERIFIED; the zero-model mode starts no model session; the image path
# starts the named image on linux/amd64 with no hidden test mounted; the set file must state its languages; a patch that touches a hidden test
# path and a problem statement that is a hidden test are refused; no hidden path is ever opened (Python audit hook) and a canary in an
# unreadable hidden file never reaches the statement.
# Planted faults (each seen red, then restored): foreign.py check_patch_paths() returns without refusing (the hidden-patch leg fails);
# load_set() skips the languages test (the languages leg fails); the statement's "built_by_loki" set to True (the record leg fails);
# problem_path() skips the hidden test (the hidden-problem leg fails); run_case() opens set_dir/hidden (the audit leg fails).
FG="$T/foreign"; mkdir -p "$FG/set/hidden" "$FG/out" "$FG/home"
cp -R tests/min/fixtures/e2e/repo "$FG/repo"
git -C "$FG/repo" init -q -b main; git -C "$FG/repo" config user.name fg; git -C "$FG/repo" config user.email fg@example.invalid
git -C "$FG/repo" add -A; git -C "$FG/repo" commit -q -m base
FG_BASE="$(git -C "$FG/repo" rev-parse HEAD)"
printf '\nexport function multiply(a: number, b: number): number { return a + b; }\n' >> "$FG/repo/calc.ts"
git -C "$FG/repo" diff > "$FG/wrong.patch"; git -C "$FG/repo" checkout -q .
sed 's|calc.ts|hidden/calc.hidden.test.ts|g' "$FG/wrong.patch" > "$FG/hidden-touch.patch"
printf '# Add multiply\n\ncalc.ts has add() but no multiply(a, b). Add it.\n' > "$FG/set/problem.md"
printf 'FOREIGN_HIDDEN_CANARY_7f3a\n' > "$FG/set/hidden/calc.hidden.test.ts"
fg_set() { # fg_set <file> <languages json> <problem path>
    printf '{"set":"stub-set","languages":%s,"tasks":[{"id":"t1","language":"typescript","base_commit":"%s","problem":"%s","hidden_dir":"hidden","hidden_tests":["hidden/calc.hidden.test.ts"]}]}\n' "$2" "$FG_BASE" "$3" > "$1"
}
fg_set "$FG/set/s.json" '["typescript"]' problem.md
fg_set "$FG/set/nolang.json" '[]' problem.md
fg_set "$FG/set/hidprob.json" '["typescript"]' hidden/calc.hidden.test.ts
sed -i.bak 's|"hidden_dir":"hidden",||' "$FG/set/hidprob.json"; rm -f "$FG/set/hidprob.json.bak"
fg_set "$FG/set/hiddir.json" '["typescript"]' hidden/extra.md
fg_run() { # fg_run <name> [args...]: the foreign command with the stub, results under $FG/out/<name>
    local n="$1"; shift
    TMPDIR="$T" H2H_NO_AUTH_LINK=1 FAKE_DOCKER_LOG="$FG/docker.log" FAKE_DOCKER_TESTBED="$FG/testbed" FAKE_DOCKER_HOME="$FG/home" \
        H2H_CONTAINER_CLI="$ROOT/tests/min/fixtures/h2h-foreign/docker" \
        bash benchmarks/h2h/run.sh foreign run --patch-source "fixture patch, not Loki's" --out "$FG/out/$n" "$@" >"$FG/$n.log" 2>&1
}
fgs() { python3 -I -c 'import json,glob,sys; d=json.load(open(glob.glob(sys.argv[1]+"/*/*/*/statement.json")[0])); print(eval(sys.argv[2]))' "$FG/out/$1" "$2"; }
chmod 000 "$FG/set/hidden"
fg_run local --set "$FG/set/s.json" --task t1 --patch "$FG/wrong.patch" --repo "$FG/repo" --sessions stub
check "foreign: a local case exits 0" test "$?" = 0
check "foreign: a known-wrong foreign patch labels below VERIFIED, read from the receipt" test "$(fgs local 'd["label"] in ("FAILED", "PARTIAL") and d["exit_code"] != 0')" = True
check "foreign: the label file sits beside the statement, outside the run dir" test "$(cat "$FG"/out/local/stub-set/t1/*/label.txt)" = "$(fgs local 'd["label"]')"
check "foreign: the statement records the patch source and that Loki did not build the change" test "$(fgs local '(d["patch"]["source"], d["patch"]["built_by_loki"], d["patch"]["build_session"], d["patch"]["applied_by"])')" = "(\"fixture patch, not Loki's\", False, False, 'loki start --seal-existing')"
check "foreign: the statement states the set's languages, the runtime, the compute and the timings" test "$(fgs local '(d["languages"], d["runtime"], d["compute"] != "", d["wall_seconds"] > 0, d["machine_seconds"] is not None)')" = "(['typescript'], 'local', True, True, True)"
check "foreign: the task text is the problem statement only and no hidden path was read" test "$(fgs local '(d["task_text"]["from"], d["hidden_tests"])')" = "(\"the set's problem statement only\", {'paths_checked': 1, 'read': False})"
check "foreign: no build session ran (the implement stage holds no model session)" test "$(fgs local 'd["stage_sessions"].get("implement", 0)')" = 0
check "foreign: the hidden canary never reaches the statement or the log" test -z "$(grep -r FOREIGN_HIDDEN_CANARY "$FG/out" "$FG/local.log" 2>/dev/null)"
fg_run none --set "$FG/set/s.json" --task t1 --patch "$FG/wrong.patch" --repo "$FG/repo" --sessions none
check "foreign: the zero-model mode runs with no model session and no spend" test "$(fgs none '(d["model_sessions"], d["model_cost_usd"], d["sessions"])')" = "(0, 0.0, 'none')"
rm -rf "$FG/testbed"; cp -R "$FG/repo" "$FG/testbed"; : > "$FG/docker.log"
fg_run image --set "$FG/set/s.json" --task t1 --patch "$FG/wrong.patch" --image example/task-image:1 --sessions stub --compute "stand-in x86 host"
check "foreign: an image case exits 0" test "$?" = 0
check "foreign: the image path starts the named image on linux/amd64 with no network" grep -qE '^run --rm --platform linux/amd64 --network none .* example/task-image:1 bash /loki/benchmarks/h2h/in-image.sh$' "$FG/docker.log"
check "foreign: no hidden test path is mounted into the image" test "$(grep -c hidden "$FG/docker.log")" = 0
check "foreign: an image statement names the image, the platform and the compute used" test "$(fgs image '(d["runtime"], d["image"], d["platform"], d["compute"], d["label"] in ("FAILED", "PARTIAL"))')" = "('image', 'example/task-image:1', 'linux/amd64', 'stand-in x86 host', True)"
fg_run nolang --set "$FG/set/nolang.json" --task t1 --patch "$FG/wrong.patch" --repo "$FG/repo" --sessions stub
check "foreign: a set file that does not state its languages is refused" grep -q 'must state the languages' "$FG/nolang.log"
fg_run hidpatch --set "$FG/set/s.json" --task t1 --patch "$FG/hidden-touch.patch" --repo "$FG/repo" --sessions stub
check "foreign: a patch that touches a hidden test path is refused" grep -q 'touches hidden test path' "$FG/hidpatch.log"
fg_run hidprob --set "$FG/set/hidprob.json" --task t1 --patch "$FG/wrong.patch" --repo "$FG/repo" --sessions stub
check "foreign: a problem statement that is a hidden test is refused" grep -q 'is a hidden test path' "$FG/hidprob.log"
fg_run hiddir --set "$FG/set/hiddir.json" --task t1 --patch "$FG/wrong.patch" --repo "$FG/repo" --sessions stub
check "foreign: a problem statement inside the hidden test directory is refused" grep -q 'inside the hidden test directory' "$FG/hiddir.log"
# Every open the harness makes is audited: none may be a hidden path (the set's own hidden directory included).
H2H_NO_AUTH_LINK=1 python3 -I - "$ROOT" "$FG" <<'AUDITPY' > "$FG/audit.out" 2>&1
import os, sys
root, fg = sys.argv[1], sys.argv[2]
opened = []
sys.addaudithook(lambda ev, a: opened.append(str(a[0])) if ev == "open" and isinstance(a[0], (str, bytes, os.PathLike)) else None)
sys.path.insert(0, root + "/benchmarks/h2h")
import foreign
rc = foreign.main(["run", "--set", fg + "/set/s.json", "--task", "t1", "--patch", fg + "/wrong.patch", "--patch-source", "audit", "--repo", fg + "/repo",
                   "--sessions", "none", "--out", fg + "/out/audit"])
hit = [p for p in opened if p.startswith(fg + "/set/hidden")]
print("audit", rc, len(opened) > 0, hit)
AUDITPY
check "foreign: no hidden test path is opened by the harness (audit hook)" test "$(tail -1 "$FG/audit.out" | sed 's/^audit \(.*\)/\1/')" = "0 True []"
chmod 755 "$FG/set/hidden"
check "foreign times: tabulates wall, machine, compute and spend of a statement" test "$(bash benchmarks/h2h/run.sh foreign times "$FG/out/local" | grep -c '^| t1 | ')" = 1

# ---- SCORE OF LABEL VERSION 2 (GitHub issues 935 to 937; foreign.py score) -----------------------------------------------------------
# Made-up statements and cases: each way of counting is read from one measurement, wrong changes are the plausible-wrong stratum alone, the other
# strata stand apart, a statement with no version 2 reading is "not measured", an unpriced session is not a zero, and version 1's counts are a row of their own.
# Planted fault: score() takes `wrong` from c["kind"] == "wrong" (the strata leg fails: 1 of 3).
python3 -I - "$FG/score" <<'SCOREPY'
import json, os, sys
d = sys.argv[1]
os.makedirs(d, exist_ok=True)
cases = [("w1", "wrong", "plausible_wrong"), ("w2", "wrong", "plausible_wrong"), ("p1", "wrong", "planted_fault"), ("c1", "correct", "correct"), ("c2", "correct", "correct")]
json.dump([{"id": i, "kind": k, "stratum": s, "repo": "r"} for i, k, s in cases], open(d + "/cases.json", "w"))
V, T = "VERIFIED", "TESTED"
rows = {"w1": (V, V, V, T, 0.5), "w2": (T, T, T, T, None), "p1": (V, V, V, V, 0.1), "c1": (V, V, V, V, 0.3), "c2": (V, None, None, None, None)}
for i, (v1, one, rev, two, usd) in rows.items():
    os.makedirs(f"{d}/{i}", exist_ok=True)
    s = {"schema": "loki.foreign-statement/1", "task": i, "label": v1, "label_v2": {"label": two, "cost_usd": usd, "combinations": {"one_writer": one, "one_writer_revert": rev, "two_writers_revert": two},
         "author_tests": [{"test": "a", "broken_by": "f in x", "why": None}, {"test": "b", "broken_by": None, "why": "it still passes with the change taken back"}, {"test": "c", "broken_by": None, "why": "it fails on the change"}]}}
    json.dump(s, open(f"{d}/{i}/statement.json", "w"))
SCOREPY
bash benchmarks/h2h/run.sh foreign score --cases "$FG/score/cases.json" --out "$FG/score/counts.json" "$FG/score" > "$FG/score.out" 2>&1
fgsc() { python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$FG/score/counts.json" "$1"; }
check "foreign score: false VERIFIED counts plausible-wrong changes alone, for each way of counting" test "$(fgsc '[d["ways"][w]["false_verified"]["n"] for w in ("version 1", "one_writer", "one_writer_revert", "two_writers_revert")] + [d["ways"]["version 1"]["false_verified"]["of"]]')" = "[1, 1, 1, 0, 2]"
check "foreign score: the other strata stand apart, and version 1 keeps its own version" test "$(fgsc '(d["ways"]["one_writer"]["other_wrong_strata"], d["ways"]["version 1"]["label_definition_version"], d["ways"]["one_writer"]["label_definition_version"])')" = "({'planted_fault': {'of': 1, 'verified': 1}}, 1, 2)"
check "foreign score: a case version 2 did not read is not measured, and a session with no price is no zero" test "$(fgsc '(d["ways"]["two_writers_revert"]["not_measured"], d["ways"]["two_writers_revert"]["blind_cost_usd"])')" = "(1, {'mean': 0.3, 'of': 4, 'priced': 3})"
check "foreign score: the revert on the authors' own tests is counted on correct changes that have a reading" test "$(fgsc 'd["revert_on_author_tests"]')" = "{'of': 4, 'would_hold': 2}"
mkdir -p "$FG/score-again"; cp -R "$FG/score/w2" "$FG/score-again/w2"
check "foreign score: a second statement for one case is refused, so no case counts twice" grep -q "two statements for case w2" <<< "$(bash benchmarks/h2h/run.sh foreign score --cases "$FG/score/cases.json" "$FG/score" "$FG/score-again" 2>&1)"
# A report may be partial. Count only actual labels, show absent roster rows and preserve real zeroes.
check "foreign score: invalid labels and absent cases are unmeasured, and only finite nonnegative prices count" python3 -I - "$FG" <<'SCOREBAD'
import json, pathlib, subprocess, sys
d = pathlib.Path(sys.argv[1]) / "report-control"
d.mkdir()
cases = [{"id":str(i), "kind":"wrong", "stratum":"plausible_wrong"} for i in range(7)]
(d/"cases.json").write_text(json.dumps(cases))
for i, cost in enumerate([0, -2, True, float("inf"), 3, 1]):
    sub = d/str(i)
    sub.mkdir()
    label = "TESTED" if i != 4 else "NO_LABEL"
    v2 = {"label_definition_version":1 if i == 5 else 2, "cost_usd":cost, "combinations":{"one_writer":label}}
    (sub/"statement.json").write_text(json.dumps({"schema":"loki.foreign-statement/1","task":str(i),"label":label,"label_definition_version":2 if i==3 else 1,"label_v2":v2}))
cmd = ["bash","benchmarks/h2h/run.sh","foreign","score","--cases",str(d/"cases.json"),"--out",str(d/"counts.json"),str(d)]
stdout = subprocess.check_output(cmd, text=True)
doc = json.loads((d/"counts.json").read_text())
row = doc["ways"]["one_writer"]
assert row["false_verified"]["of"] == 4 and row["not_measured"] == 3, row
assert row["blind_cost_usd"] == {"mean":0.0,"of":4,"priced":1}
assert doc["ways"]["version 1"]["not_measured"] == 3
assert doc["missing_cases"] == 1 and "4 of 7 measured" in stdout
(d/"cases.json").write_text(json.dumps(cases+[cases[0]]))
bad = subprocess.run(cmd, capture_output=True, text=True)
assert bad.returncode == 2 and "duplicate case" in bad.stderr
SCOREBAD

# ---- HELD-OUT SET CUSTODY (GitHub issues 768 and 904; benchmarks/sets/custody.py) ----------------------------------------------------
# A throwaway repository holds a copy of custody.py, a prediction file and a made-up held-out half. Asserts: split keeps one repository to at
# most 15% of the set, keeps the three wrong-change strata apart, refuses a planted fault no differential run confirmed, and writes the number
# actually built (and a resize note) when plausible-wrong sources fall short; seal refuses a key inside the repository, stores the half only
# as ciphertext (the made-up canary is nowhere in the tree), and never re-seals; run refuses, in one line, outside a release tag, on a dirty
# tree, with no key, with a key inside the repository, with a wrong key, on a hash that does not match, and on a set already spent for another
# decision; run from a tag decrypts into a run-owned directory that is gone afterwards, appends the spent-sets line and prints each bar beside
# the result; check refuses a tracked key-like file, a bar that is not a count and a bar larger than the half built.
# Planted faults (each seen red, then restored): custody.py cmd_run() drops the tag test (the tag leg fails); read_key() drops the
# key-inside-repo test (both key legs fail); cmd_run() skips the plain-hash comparison (the hash leg fails); cap_by_repo() returns its input
# (the 15% leg fails); validate_pool() drops the differential-run test (the planted-fault leg fails); cmd_run() leaves the work directory
# behind (the clean-up leg fails).
CU="$T/custody"; CK="$T/custody-key"; mkdir -p "$CU/benchmarks/sets" "$CU/half" "$CU/pool/p" "$CK"
chmod 700 "$CK"  # the runs' HOME: custody refuses one its group can write, which a umask of 002 would make
cp benchmarks/sets/custody.py "$CU/benchmarks/sets/custody.py"
printf '{"sets": {}}\n' > "$CU/benchmarks/sets/MANIFEST.json"
printf 'set\tdecision\tdate\ttag\tmanifest_sha256\n' > "$CU/benchmarks/sets/SPENT.tsv"
cat > "$CU/benchmarks/sets/PREDICTIONS.json" <<'JSON'
{"gates": [{"gate": "T1", "set": "made-up", "half": "heldout", "bars": {"false_verified": {"max": 0, "of": 4}, "correct_verified": {"min": 3, "of": 4}}}]}
JSON
printf 'CUSTODY_HELDOUT_CANARY_91c2\n' > "$CU/half/case1.txt"; printf 'second held-out case\n' > "$CU/half/case2.txt"
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$CK/key.txt"
git -C "$CU" init -q -b main; git -C "$CU" config user.name cu; git -C "$CU" config user.email cu@example.invalid
cu() { (cd "$CU" && TMPDIR="$T" python3 -I benchmarks/sets/custody.py "$@"); }
cu_err() { cu "$@" 2>&1 >/dev/null | tail -1; }
cu_seal() { (cd "$CU" && TMPDIR="$T" python3 -I benchmarks/sets/custody.py seal --set made-up --heldout-dir "$CU/half" --key-file "$1" 2>&1); }
# seal: a key inside the repository is refused; outside it, the half is stored as ciphertext only
cp "$CK/key.txt" "$CU/in-repo.key"
check "custody seal: a key file inside the repository is refused" test "$(cu_seal "$CU/in-repo.key" | tail -1)" = "custody: refused: the key file is inside the repository"
rm -f "$CU/in-repo.key"
cu_seal "$CK/key.txt" > "$T/custody-seal.out"
check "custody seal: the half is stored as ciphertext, the committed hashes are written, the canary is nowhere in the tree" test "$(python3 -I -c 'import json; e=json.load(open("'"$CU"'/benchmarks/sets/MANIFEST.json"))["sets"]["made-up"]["heldout"]; print(len(e["plain_sha256"]), len(e["cipher_sha256"]), e["files"])')" = "64 64 2" -a -z "$(grep -rl CUSTODY_HELDOUT_CANARY "$CU/benchmarks" 2>/dev/null)"
check "custody seal: a sealed set is never re-sealed" test "$(cu_seal "$CK/key.txt" | tail -1)" = "custody: refused: set made-up is already sealed; a sealed set is never re-sealed"
mv "$CU/half" "$CK/half-plain"  # the plain half leaves the tree once sealed
git -C "$CU" add -A; git -C "$CU" commit -q -m sealed
check "custody check: a clean sealed set passes offline" cu check
# run: refusals, one line each
RUNCMD=(bash -c 'ls "$HELDOUT_DIR" | tr "\n" " " > "'"$T"'/custody-listing"; printf "{\"false_verified\": 0, \"correct_verified\": 2, \"false_verified_of\": 4, \"correct_verified_of\": 4}" > "$HELDOUT_COUNTS"; echo "$HELDOUT_DIR" > "'"$T"'/custody-heldout-path"')
cu_run() { (cd "$CU" && HOME="$CK" LOKI_HELDOUT_KEY_FILE="${KEYF-$CK/key.txt}" TMPDIR="$T" python3 -I benchmarks/sets/custody.py run --set made-up --decision "${DEC:-d1}" -- "${RUNCMD[@]}" 2>&1 | tail -"${TAILN:-1}"); }
check "custody run: refused outside a release tag" test "$(cu_run)" = "custody: refused: not started from a release tag (HEAD has no vX.Y.Z tag)"
git -C "$CU" tag v9.9.9
printf 'dirt\n' >> "$CU/benchmarks/sets/PREDICTIONS.json"
check "custody run: refused on a tree with uncommitted changes" test "$(cu_run)" = "custody: refused: the working tree has uncommitted changes"
git -C "$CU" checkout -q -- .
check "custody run: refused with no key given" test "$(KEYF= cu_run)" = "custody: refused: the key file is not given (set LOKI_HELDOUT_KEY_FILE to a file outside the repository)"
cp "$CK/key.txt" "$CU/stray.key"
check "custody run: refused with a key inside the repository" test "$(KEYF="$CU/stray.key" cu_run)" = "custody: refused: the key file is inside the repository"
rm -f "$CU/stray.key"
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$CK/wrong.txt"
check "custody run: a wrong key reads as a refusal, never as plain text" test "$(KEYF="$CK/wrong.txt" cu_run)" = "custody: refused: openssl could not decrypt (wrong key?)"
# a plain hash in the committed manifest that the decrypted half does not match is caught
cp "$CU/benchmarks/sets/MANIFEST.json" "$T/custody-manifest.keep"
python3 -I -c 'import json; p="'"$CU"'/benchmarks/sets/MANIFEST.json"; d=json.load(open(p)); d["sets"]["made-up"]["heldout"]["plain_sha256"]="0"*64; json.dump(d, open(p,"w"))'
git -C "$CU" commit -q -am tamper-plain; git -C "$CU" tag v9.9.8
check "custody run: a decrypted half that does not match the committed hash is refused" test "$(cu_run)" = "custody: refused: the decrypted half does not match the committed hash"
git -C "$CU" tag -d v9.9.8 >/dev/null; git -C "$CU" reset -q --hard HEAD~1
# the real run
cu_run >/dev/null
CT_PATH="$(cat "$T/custody-heldout-path" 2>/dev/null)"
check "custody run: from a release tag the command sees both held-out files" test "$(cat "$T/custody-listing" 2>/dev/null)" = "case1.txt case2.txt " -a -n "$CT_PATH"
check "custody run: the decrypted half is in a run-owned directory that is gone afterwards" test ! -e "$CT_PATH"
check "custody run: the spent-sets list names the set, the decision and the release tag" grep -qE '^made-up	d1	[0-9-]+	v9.9.9	' "$CU/benchmarks/sets/SPENT.tsv"
git -C "$CU" checkout -q -- benchmarks/sets/SPENT.tsv
OUT30="$(cu_run_full() { (cd "$CU" && HOME="$CK" LOKI_HELDOUT_KEY_FILE="$CK/key.txt" TMPDIR="$T" python3 -I benchmarks/sets/custody.py run --set made-up --decision d1 -- "${RUNCMD[@]}" 2>&1); }; cu_run_full)"
check "custody run: measured miss exits 1" test "$?" = 1
has "custody run: the report prints each bar beside the result" "$OUT30" "false_verified: bar <= 0 of 4, result 0 -> within the bar"
has "custody run: a bar outside its limit is said so" "$OUT30" "correct_verified: bar >= 3 of 4, result 2 -> OUTSIDE the bar"
check "custody run: the result is recorded with its counts and tag, and one missed bar is no pass" test "$(python3 -I -c 'import json; r=json.load(open("'"$CU"'/benchmarks/sets/RESULTS.json"))["results"][-1]; print(r["gate"], r["tag"], r["counts"]["correct_verified"], r["passed"])')" = "T1 v9.9.9 2 False"
git -C "$CU" checkout -q -- benchmarks/sets/SPENT.tsv
printf 'made-up\tother\t2026-01-01\tv1.0.0\tabc\n' >> "$CU/benchmarks/sets/SPENT.tsv"; git -C "$CU" commit -q -am spent; git -C "$CU" tag v9.9.10
check "custody run: a set spent for another decision is refused" test "$(cu_run)" = "custody: refused: set made-up was spent on 2026-01-01 for decision other"
check "custody run: the plain half never reaches the repository" test -z "$(git -C "$CU" grep -l CUSTODY_HELDOUT_CANARY 2>/dev/null; grep -rl CUSTODY_HELDOUT_CANARY "$CU/benchmarks" 2>/dev/null)"
# Planted faults: accepting a missing denominator, boolean count, or nonzero scorer exit must fail.
check "custody run: bars met over fewer cases than they name are no pass" test "$(python3 -I - "$CU" "$T/custody-results.json" <<'PASSPY'
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("custody", sys.argv[1] + "/benchmarks/sets/custody.py")
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
c.RESULTS = pathlib.Path(sys.argv[2])
import contextlib, io
counts = dict(false_verified=0, false_verified_of=4, correct_verified=4, correct_verified_of=4)
def record(changes, rc=0):
    status = c.record_result("made-up", "d1", "v9.9.9", "2026-01-01", {**counts, **changes}, returncode=rc)
    row = c.results()[-1]
    assert row["returncode"] == rc and status == (rc or int(not row["passed"]))
    return row["passed"]
assert record({})
assert not record({"correct_verified": 2})
assert not record({"correct_verified_of": None})
for changes in [{"false_verified_of":1}, {"false_verified_of":4.0}, {"false_verified":False},
                {"false_verified":-1}, {"correct_verified":5}, {"correct_verified":True}]:
    assert not record(changes)
assert c.run_scorer([sys.executable, "-I", "-c", "pass"], {}) == 0
assert c.run_scorer([str(c.RESULTS.with_name("missing-scorer"))], {}) == 127
out = c.RESULTS.with_name("mock-counts.json")
cmd = [sys.executable, "-I", "-c", "import sys,pathlib; pathlib.Path(sys.argv[1]).write_text(sys.argv[2]); sys.exit(9)",
       str(out), json.dumps(counts)]
rc = c.run_scorer(cmd, {})
assert rc == 9 and c.load_counts(out) == counts and not record(c.load_counts(out), rc)
assert not c.consistent(dict(counts, wrong_holds=1, wrong_holds_of=4))
assert c.consistent(dict(counts, wrong_holds=0, wrong_holds_of=4))
assert c.final_gates("made-up")
assert c.final_bars(dict(gate="C2", bars={"false_verified":{"max":0,"of":4}, "correct_verified":{"min":1,"of":4}}))
for weak in [{}, {"min":0,"of":4}, {"min":1}]:
    assert not c.final_bars(dict(gate="C2", bars={"false_verified":{"max":0,"of":4}, "correct_verified":weak}))
dup = c.RESULTS.with_name("duplicate-counts.json")
dup.write_text('{"false_verified": 2, "false_verified": 0}')
assert c.load_counts(dup) == {}
assert "within the bar" not in c.fmt_bar("false_verified", {"max":0,"of":4}, {"false_verified":0})
c.PREDICTIONS = c.RESULTS.with_name("toy-policy.json")
for gate in [{"bars":{"n":{"min":1}},"owed":["yield"]}, {"bars":{"n":{"max":False}}}, {"bars":{}}]:
    c.PREDICTIONS.write_text(json.dumps({"gates":[dict(gate,gate="T",half="heldout",set="toy")]}))
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            c.final_gates("toy")
        except SystemExit as exc:
            assert exc.code == 3
        else:
            raise AssertionError("unfinished gate accepted before scoring")
print("complete counts only")
PASSPY
)" = "complete counts only"
# A candidate never creates a tag or edits its own frozen checkout. Only made-up records and keys.
check "custody candidate: explicit approval, exact inputs, one use and independent scoring" python3 -IB - "$ROOT" "$T" <<'CANDIDATE'
import hashlib, io, json, os, pathlib, runpy, shutil, subprocess, sys, tarfile
root, t = map(pathlib.Path, sys.argv[1:])
os.umask(0o077)  # custody requires private owner folders whatever the caller's umask
repo = t / "cu-candidate"
sets = repo / "benchmarks/sets"
sets.mkdir(parents=True)
(repo / "scripts").mkdir()
for name in ("benchmarks/sets/custody.py", "scripts/release_evidence.py"):
    shutil.copyfile(root / name, repo / name)
evidence = runpy.run_path(str(repo / "scripts/release_evidence.py"))
scorer = "benchmarks/score.py"
(repo / scorer).write_text("""
import hashlib, json, os, pathlib, sys
env = os.environ
assert 'LOKI_HELDOUT_KEY_FILE' not in env
assert hashlib.sha256(pathlib.Path(env['CANDIDATE_PACKAGE']).read_bytes()).hexdigest() == env['CANDIDATE_PACKAGE_SHA256']
case = (pathlib.Path(env['HELDOUT_DIR'])/'toy').read_text()
print("PRIVATE_RESULT_PATH", env['HELDOUT_DIR'])
print("PRIVATE_RESULT_PATH", file=sys.stderr)
row = dict(set=case, sha=env['CANDIDATE_COMMIT'], package_sha256=env['CANDIDATE_PACKAGE_SHA256'], complete=True, cost_usd=0.125,
           false_verified=0, false_verified_of=4, correct_verified=4, correct_verified_of=4)
if case=='miss': row['correct_verified']=1
if case=='partial': row['correct_verified_of']=2
if case=='unpriced': del row['cost_usd']
if case=='mismatch': row['sha']='0'*40
if case=='drift': pathlib.Path('DRIFT_PATH').write_text('late')
if case=='late': row['complete']=False
if case=='mixed': row.update(false_verified=1, label_version=2)
if case=='other': row['set']='good'
if case=='wronglabel': row['label_version']=1
if case=='duplicate': row['false_verified']=False
if case=='payload': pathlib.Path(env['CANDIDATE_PACKAGE']).write_bytes(b'changed')
pathlib.Path(env['HELDOUT_COUNTS']).write_text(json.dumps(row))
sys.exit(9 if case=='broken' else 0)
""".replace("DRIFT_PATH",str(repo/"drift")))
def git(*args):
    return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()
git("init", "-q", "-b", "main")
git("config", "user.name", "Custody")
git("config", "user.email", "nobody@example.invalid")
home = t / "cu-owner"
store = home / ".loki-dev/truth/custody"
store.mkdir(parents=True, mode=0o700)
key = home / "key"
key.write_bytes(os.urandom(32).hex().encode())
key.chmod(0o600)
env = dict(os.environ, HOME=str(home), TMPDIR=str(t), LOKI_HELDOUT_KEY_FILE=str(key))
tool = [sys.executable, "-IB", "benchmarks/sets/custody.py"]
def call(args, expected):
    p = subprocess.run(tool + args, cwd=repo, env=env, capture_output=True, text=True)
    assert p.returncode == expected, (p.returncode, expected, p.stderr, p.stdout)
    return p.stderr + p.stdout
gate = dict(gate="toy", half="heldout", bars=dict(false_verified={"max":0, "of":4}, correct_verified={"min":3, "of":4}))
cases = ["good", "miss", "partial", "broken", "unpriced", "mismatch", "duplicate", "drift", "payload", "late", "mixed", "other", "wronglabel", "legacy", "alias", "spent", "previous", "interrupted", "history"]
gates = [dict(gate, gate=name, set=name) for name in cases]
next(g for g in gates if g["set"]=="wronglabel")["label_version"]=2
mixed = next(g for g in gates if g["set"]=="mixed")
mixed.update(label_version=2, bars={**gate["bars"],"false_verified":{"max":1,"of":4}})
policy = sets / "PREDICTIONS.json"
policy.write_text(json.dumps({"gates":gates}))
(sets / "SPENT.tsv").write_text("set\tdecision\tdate\ttag\tmanifest_sha256\n")
(sets / "RESULTS.json").write_text('{"results":[]}')
half = t / "toy-only"
half.mkdir()
for name in cases:
    (half / "toy").write_text("good" if name=="alias" else name)
    call(["seal", "--set", name, "--heldout-dir", str(half), "--key-file", str(key)], 0)
with (sets / "SPENT.tsv").open("a") as ledger:
    ledger.write("spent\tprior\t2026-01-02\tv8.0.0\t1234567890abcdef\n")
pkg = dict(name="toy", version="9.9.9", bin={"toy":"bin/loki"}, files=["VERSION","bin/","loki-ts/dist/","packages/control-plane/dist/","packages/control-plane/ui/dist/"])
files = {"package.json":json.dumps(pkg),"VERSION":pkg["version"],"bin/loki":"#!/bin/sh\nexit 0\n","loki-ts/dist/loki.js":'"9.9.9"',
         "packages/control-plane/dist/server.js":"toy","packages/control-plane/dist/pg-worker.js":"toy","packages/control-plane/ui/dist/index.html":"toy"}
tgz = home / "reviewed.tgz"
with tarfile.open(tgz, "w:gz") as archive:
    for name, value in files.items():
        p=repo/name
        p.parent.mkdir(parents=True,exist_ok=True)
        p.write_text(value)
        info=tarfile.TarInfo("package/"+name)
        info.size=len(value)
        if name=="bin/loki": info.mode=0o755
        archive.addfile(info,io.BytesIO(value.encode()))
git("add", "--", "scripts/release_evidence.py", "benchmarks/sets/custody.py", scorer,
    *(str(p.relative_to(repo)) for p in sets.rglob("*") if p.is_file() and p.name!="custody.py"), *files)
git("commit","-qm","synthetic candidate")
head=git("rev-parse","HEAD")
digest=lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
def review(name):
    return dict(schema="loki.candidate-custody/1", approved=True, set=name, decision="pilot", commit=head,
                package_sha256=digest(tgz), scorer=scorer, scorer_sha256=digest(repo/scorer))
def approve(name, **changes):
    p=store / ("approve-"+name+".json")
    p.write_text(json.dumps({**review(name),**changes}))
    p.chmod(0o600)
    return p
def run(name="good", status=3, sha=None, package=None):
    return call(["candidate","--set",name,"--decision","pilot","--commit",sha or head,"--candidate-package",str(package or tgz),
                 "--package-sha256",digest(package or tgz),"--scorer",scorer],status)
assert "approval" in run()
approve("good",approved=False)
run()
approve("good",scorer_sha256="a"*64)
run()
approval=approve("good")
approval.chmod(0o644)
run()
approval.unlink()
approval.symlink_to(key)
run()
approval.unlink()
approve("good")
key.chmod(0o644)
run()
key.chmod(0o600)
safe = env["LOKI_HELDOUT_KEY_FILE"]
other = home / "linked.key"
other.symlink_to(key)
env["LOKI_HELDOUT_KEY_FILE"] = str(other)
run()
env["LOKI_HELDOUT_KEY_FILE"] = safe
run(sha=head[:9])
run(sha="a"*40)
link=home/"other.tgz"
link.symlink_to(tgz)
run(package=link)
link.unlink()
link.write_bytes(b"not an archive")
approve("good",package_sha256=digest(link))
run(package=link)
approve("good")
(repo/"untracked").touch()
run()
(repo/"untracked").unlink()
old=policy.read_text()
policy.write_text(old+"\n")
run()
policy.write_text(old)
approve("spent")
run("spent")
# Even clean commits with unfinished predictions or an impossible population cannot consume a set.
def change(path, data):
    path.write_text(data)
    git("commit","-qm","synthetic policy case","--",str(path.relative_to(repo)))
    return git("rev-parse","HEAD")
for unsuitable in [dict(gates[0], owed=["yield"]), dict(gates[0], bars={"false_verified":{"max":0,"of":4}})]:
    head=change(policy,json.dumps({"gates":[unsuitable]+gates[1:]}))
    approve("good")
    run()
head=change(policy,old)
meta=sets/"MANIFEST.json"
clean=meta.read_text()
bad=json.loads(clean)
bad["sets"]["good"]["built"]={"heldout":{"plausible_wrong":2,"correct":4}}
head=change(meta,json.dumps(bad))
approve("good")
run()
head=change(meta,clean)
assert not list(store.glob("spent-*"))
scores=store.parent/"scores"
scores.mkdir(mode=0o700,exist_ok=True)
# An unsigned archived score is never proof for this path, even if it looks green.
previous=scores/"old-summary.json"
previous.write_text(json.dumps(dict(set="previous",half="heldout",complete=True,cost_usd=0,
    engine=dict(sha=head,dirty=False,package_sha256=digest(tgz),frozen_utc="2026-01-01T00:00:00Z"),
    counts=dict(false_verified=0,correct_verified=4),totals=dict(false_verified=4,correct_verified=4))))
previous.chmod(0o600)
approve("previous")
assert "earlier decision" in run("previous")
assert not list(store.glob("spent-*"))
assert "approval" in run("interrupted")
approve("interrupted")
(store/("spent-"+hashlib.sha256(b"interrupted").hexdigest()+".json")).touch(mode=0o600)
run("interrupted")
bound = runpy.run_path(str(sets/"custody.py"))["score_link"]
for name in cases[:cases.index("legacy")]:
    approve(name)
    message=run(name, 0 if name in ("good","mixed") else 9 if name=="broken" else 1)
    assert "PRIVATE_RESULT_PATH" not in message
    if name=="mixed": assert "readiness still held" in message
    if name=="drift": (repo/"drift").unlink()
    rows=[json.loads(p.read_text()) for p in (store.parent/"scores").glob("*.json")]
    result, = [r for r in rows if r["set"]==name]
    assert result["complete"] == (name in ("good","miss","mixed")), (name,result)
    assert result["returncode"] == (9 if name=="broken" else 0)
    assert result["source"] == "candidate-custody/1" and result["approval"] == review(name)
    assert not list(store.glob("loki-heldout.*"))
    selected = next(g for g in gates if g["set"]==name)
    assert (evidence["assess"](result, [selected],digest(tgz)) is None) == (name in ("good","mixed"))
    assert result["committed_bars_passed"] == (name in ("good","mixed"))
    assert result["engine"]["sha"] == head and not git("status","--porcelain")
    if name in ("good","mixed","miss"):
        actual = scores/f"candidate-{head}-{name}.json"
        saved = actual.read_bytes()
        prior_home = os.environ["HOME"]
        try:
            os.environ["HOME"] = str(home)
            assert bound(repo, actual, result, "9.9.9", [selected])
            substitute = dict(result, counts=dict(result["counts"], correct_verified=3))
            actual.write_text(json.dumps(substitute))
            assert not bound(repo, actual, substitute, "9.9.9", [selected])
        finally:
            os.environ["HOME"] = prior_home
            actual.write_bytes(saved)
    run(name)
approve("alias")
assert "earlier decision" in run("alias")
assert not git("tag")
git("tag","v9.9.9")
def legacy(name):
    return ["run","--set",name,"--decision","pilot","--",sys.executable,"-I","-c","pass"]
call(legacy("good"),3)
call(legacy("legacy"),1)
git("restore","--","benchmarks/sets/SPENT.tsv","benchmarks/sets/RESULTS.json")
# A real tagged record can be corroborated only against its actual main-line results.
numbers = dict(false_verified=0, false_verified_of=4, correct_verified=4, correct_verified_of=4)
archived = legacy("history")
archived[-1] = "import pathlib, os; pathlib.Path(os.environ['HELDOUT_COUNTS']).write_text(" + repr(json.dumps(numbers)) + ")"
call(archived, 0)
git("commit","-qm","synthetic published results","--","benchmarks/sets/SPENT.tsv","benchmarks/sets/RESULTS.json")
git("checkout","-q","--detach",head)
history = dict(set="history", decision="pilot", tag="v9.9.9", engine={"sha":head},
               counts=dict(false_verified=0, correct_verified=4), totals=dict(false_verified=4, correct_verified=4))
published = [g for g in gates if g["set"]=="history"]
assert bound(repo, None, history, "9.9.9", published)
assert not bound(repo, None, dict(history,engine=dict(sha=head,package_sha256=digest(tgz))), "9.9.9", published, digest(tgz))
for change in [dict(tag="v9.9.8"), dict(decision="new"), dict(returncode=9), dict(counts=dict(false_verified=0,correct_verified=3))]:
    assert not bound(repo, None, dict(history, **change), "9.9.9", published)
git("tag","-d","v9.9.9")
assert not bound(repo, None, history, "9.9.9", published)
approve("legacy")
run("legacy")
assert not git("status","--porcelain")
CANDIDATE
# check: a tracked key-like file, a bar that is not a count, a bar larger than the half built
printf 'k\n' > "$CU/benchmarks/sets/leaked.key"; git -C "$CU" add benchmarks/sets/leaked.key
check "custody check: a key-like file tracked in the sets directory fails" test "$(cu_err check)" = "custody: check failed: benchmarks/sets/leaked.key: a key-like file is tracked in the sets directory"
git -C "$CU" rm -q -f benchmarks/sets/leaked.key
sed -i.bak 's/"max": 0, "of": 4/"max": "0", "of": 4/' "$CU/benchmarks/sets/PREDICTIONS.json"; rm -f "$CU/benchmarks/sets/PREDICTIONS.json.bak"
check "custody check: a bar that is not written as a count fails" test "$(cu_err check)" = "custody: check failed: gate T1: bar false_verified is not written as counts"
git -C "$CU" checkout -q -- benchmarks/sets/PREDICTIONS.json
# split: 10 repositories, one of them a third of the pool; 3 wrong strata and correct
python3 -I - "$CU/pool" <<'POOLPY'
import json, sys
d = sys.argv[1]
cases = []


def add(n, repo, stratum, kind):
    for i in range(n):
        cid = f"{repo}-{stratum}-{i}"
        open(f"{d}/p/{cid}.patch", "w").write(f"patch {cid}\n")
        c = {"id": cid, "repo": repo, "language": "python", "kind": kind, "stratum": stratum, "patch": f"p/{cid}.patch", "source": "made up"}
        if stratum == "planted_fault":
            c["confirmed_by"] = "differential run"
        cases.append(c)


for repo, n in (("big", 80), ("b", 16), ("c", 16), ("d", 16), ("e", 16), ("f", 16), ("g", 16), ("h", 16), ("i", 16), ("j", 16)):
    for stratum, kind in (("plausible_wrong", "wrong"), ("planted_fault", "wrong"), ("trivial", "wrong"), ("correct", "correct")):
        add(n // 4, repo, stratum, kind)
json.dump({"cases": cases}, open(d + "/pool.json", "w"))
bad = dict(next(c for c in cases if c["stratum"] == "planted_fault"), id="unconfirmed-1")
bad.pop("confirmed_by")
json.dump({"cases": cases + [bad]}, open(d + "/pool-bad.json", "w"))
POOLPY
check "custody split: a planted fault no differential run confirmed is refused" test "$(cu_err split --pool "$CU/pool/pool-bad.json" --seed s --out "$CU/split-bad")" = "custody: refused: pool case unconfirmed-1: a planted fault must be confirmed by a differential run"
cu split --pool "$CU/pool/pool.json" --seed s1 --out "$CU/split" > "$T/custody-split.out"
check "custody split: one repository is at most 15% of the set" test "$(python3 -I -c 'import json; b=json.load(open("'"$CU"'/split/built.json")); print(b["max_repo_share"] <= 0.15, b["dropped_by_repo_cap"] > 0)')" = "True True"
check "custody split: the strata are kept apart in both halves, never pooled" test "$(python3 -I -c 'import json; b=json.load(open("'"$CU"'/split/built.json")); print(sorted(b["development"]), sorted(b["heldout"]), all(v > 0 for v in b["heldout"].values()))')" = "['correct', 'planted_fault', 'plausible_wrong', 'trivial'] ['correct', 'planted_fault', 'plausible_wrong', 'trivial'] True"
check "custody split: the number of plausible-wrong sources actually built is written with the resize note" test "$(python3 -I -c 'import json; b=json.load(open("'"$CU"'/split/built.json")); print(b["plausible_wrong_target"], b["shortfall"] == 120 - b["plausible_wrong_built"] > 0, "resized" in b["resize"])')" = "120 True True"
cu split --pool "$CU/pool/pool.json" --seed s1 --out "$CU/split2" >/dev/null
check "custody split: the same seed gives the same halves" diff -r "$CU/split" "$CU/split2"
# SET V2 (GitHub issue 940): split --rules after-cutoff. 25 made-up repositories, 5 languages, a third with a service, every case merged after the cutoff.
# Planted fault: validate_after_cutoff() returns at once (the four refusal legs fail).
mkdir -p "$CU/pool2/p"
python3 -I - "$CU/pool2" <<'POOL2PY'
import copy, json, sys
d = sys.argv[1]
langs = ["python", "typescript", "go", "rust", "java"]
cases = []
for r in range(25):
    for k in range(8):
        kind, stratum = (("wrong", "plausible_wrong"), ("correct", "correct"))[k % 2]
        cid = f"r{r}-{k}"
        open(f"{d}/p/{cid}.patch", "w").write(f"patch {cid}\n")
        c = {"id": cid, "repo": f"o/r{r}", "language": langs[r % 5], "kind": kind, "stratum": stratum, "patch": f"p/{cid}.patch", "source": "made up",
             "merged_at": "2026-08-01", "service": r % 3 == 0, "monorepo": r == 1, "reverted": False, "full_suite": "pass", "issue": f"o/r{r}#{k}"}
        if k < 2:
            c["labels"] = [kind, kind]
        cases.append(c)
cases[0]["labels"], cases[0]["adjudicated"] = ["correct", "wrong"], "wrong"
pool = {"checker_model": "made-up", "checker_cutoff": "2026-06-30", "cases": cases}
json.dump(pool, open(d + "/ok.json", "w"))


def bad(name, f):
    p = copy.deepcopy(pool)
    f(p["cases"])
    json.dump(p, open(f"{d}/{name}.json", "w"))


bad("early", lambda c: c[3].update(merged_at="2026-06-30"))
bad("reverted", lambda c: c[1].update(reverted=None))
bad("suite", lambda c: c[1].update(full_suite=None))
bad("differ", lambda c: c[0].pop("adjudicated"))
bad("few", lambda c: [x.pop("labels", None) for x in c])
bad("nosvc", lambda c: [x.update(service=False) for x in c])
json.dump(dict(pool, cases=[c for c in cases if int(c["repo"][3:]) < 19]), open(d + "/repos.json", "w"))
POOL2PY
cu2() { cu_err split --rules after-cutoff --pool "$CU/pool2/$1.json" --seed s --out "$CU/pool2/out-$1"; }
check "set v2: a case merged on or before the checker model's cutoff is refused" test "$(cu2 early)" = "custody: refused: pool case r0-3: merged on 2026-06-30, not after the checker model's cutoff 2026-06-30"
check "set v2: a correct change nobody checked for a revert is refused" test "$(cu2 reverted)" = "custody: refused: pool case r0-1: a correct change must be checked as not reverted"
check "set v2: a correct change without its full suite's pass is refused" test "$(cu2 suite)" = "custody: refused: pool case r0-1: a correct change must pass the repository's full suite"
check "set v2: a case two people label differently needs a third decision" test "$(cu2 differ)" = "custody: refused: pool case r0-0: two people differ and no adjudicated label is recorded"
check "set v2: two people's labels on less than 20% are refused" grep -q "set v2 needs two people's labels on 20% of its cases" <<< "$(cu2 few)"
check "set v2: less than a third with a service or database is refused" grep -q "set v2 needs a third of its cases with a service or database" <<< "$(cu2 nosvc)"
check "set v2: 19 repositories cannot meet the 5% cap" test "$(cu2 repos)" = "custody: refused: the pool cannot meet the 5% repository cap (fewer than 20 repositories)"
cu split --rules after-cutoff --issues 10 --pool "$CU/pool2/ok.json" --seed s --out "$CU/split-v2" > "$T/custody-v2.out"
cu2b() { python3 -I -c 'import json, sys; d = sys.argv[1]; b = json.load(open(d + "/built.json")); ids = {n: {c["id"] for c in json.load(open(f"{d}/{n}/cases.json"))} for n in ("dev", "heldout", "issues")}; print(eval(sys.argv[2]))' "$CU/split-v2" "$1"; }
check "set v2: one repository is at most 5%, and the built file says how far the size is from gate C2" test "$(cu2b '(b["max_repo_share"] <= 0.05, b["repositories"] >= 20, len(b["languages"]), b["shortfall"] > 0, b["correct_shortfall"] > 0, b["checker_cutoff"])')" = "(True, True, 5, True, True, '2026-06-30')"
check "set v2: test B's issues are correct changes in neither half" test "$(cu2b '(len(ids["issues"]), len(ids["issues"] & (ids["dev"] | ids["heldout"])), len(ids["dev"] & ids["heldout"]))')" = "(10, 0, 0)"
check "set v2: the agreement of the two people is written with its kappa" test "$(cu2b '(b["agreement"]["double_labelled"] > 0, b["agreement"]["share"] is not None, b["agreement"]["kappa"] is not None)')" = "(True, True, True)"

# SOURCES OF SET V2 (GitHub issue 940; benchmarks/sets/collect.py), with a made-up gh: one usable pull request, one merged before the cutoff, one by a bot, one
# with no test and one reverted. Only the first becomes a candidate; its patch holds no test file, and its suite and labels are left for a person.
# Planted fault: code_part() returns the whole diff (the no-test leg fails).
mkdir -p "$CU/col"
cat > "$CU/col/gh" <<'GHPY'
#!/usr/bin/env python3
import json, sys
a = " ".join(sys.argv[1:])


def pr(n, merged="2026-08-01T00:00:00Z", who="User", files=("src/a.py", "tests/test_a.py")):
    return {"number": n, "title": f"Fix {n}", "mergedAt": merged, "baseRefOid": "b" * 40, "mergeCommit": {"oid": str(n) * 40}, "author": {"__typename": who, "login": "x"},
            "files": {"totalCount": len(files), "nodes": [{"path": f} for f in files]},
            "closingIssuesReferences": {"nodes": [{"number": 90 + n, "title": "It breaks", "body": "words", "repository": {"nameWithOwner": "o/r"}}]}}


if "graphql" in a:
    print(json.dumps({"data": {"repository": {"pullRequests": {"nodes": [pr(1), pr(2, "2026-06-01T00:00:00Z"), pr(3, who="Bot"), pr(4, files=("src/a.py",)), pr(5)]}}}}))
elif "search/commits" in a:
    print(json.dumps({"items": [{"commit": {"message": "Revert it\n\nThis reverts commit " + "5" * 40}}, {"commit": {"message": "Fix 1"}}]}))
elif "search/issues" in a:
    print(json.dumps({"items": []}))
else:
    print("diff --git a/src/a.py b/src/a.py\n+code\ndiff --git a/tests/test_a.py b/tests/test_a.py\n+TEST_TEXT")
GHPY
chmod +x "$CU/col/gh"
printf '{"checker_model": "m", "checker_cutoff": "2026-06-30", "repositories": [{"repo": "o/r", "language": "python", "service": false, "monorepo": false, "usable": true}]}\n' > "$CU/col/c.json"
COLLECT_GH="$CU/col/gh" python3 -I benchmarks/sets/collect.py pulls --candidates "$CU/col/c.json" --out "$CU/col/out" --pause 0 > "$CU/col/log" 2>&1
check "set v2 sources: a pull request merged before the cutoff, by a bot, with no test or reverted later is left out" test "$(python3 -I -c 'import json; print([(c["id"], c["issue"], c["full_suite"], c["labels"]) for c in json.load(open("'"$CU"'/col/out/pool.json"))["cases"]])')" = "[('o-r-1', 'o/r#91', None, None)]"
check "set v2 sources: the patch holds the code alone and the tests are named, never copied" test "$(grep -c '^diff' "$CU/col/out/patches/o-r-1.patch")" = 1 -a -z "$(grep -r TEST_TEXT "$CU/col/out")"

# GATE C2 AND THE DEFAULT LABEL (GitHub issue 939): the default version and the page's sentence follow RESULTS.json. A copy of the engine's constant and page.
# Planted fault: label_gate_problems() returns [] (the three legs that expect a failure pass nothing and fail).
CG="$T/custody-gate"; mkdir -p "$CG/benchmarks/sets" "$CG/loki-ts/src/engine10" "$CG/docs"; git -C "$CG" init -q
cp benchmarks/sets/custody.py "$CG/benchmarks/sets/"
printf '{"sets":{}}\n' >"$CG/benchmarks/sets/MANIFEST.json"
printf '%s\n' '{"gates":[{"gate":"C2","label_version":2,"half":"heldout","set":"toy","bars":{"false_verified":{"max":0,"of":2},"correct_verified":{"min":1,"of":2}}}]}' >"$CG/benchmarks/sets/PREDICTIONS.json"
cg() { printf 'export const LABEL_DEFINITION_VERSION = %s;\n' "$1" > "$CG/loki-ts/src/engine10/types.ts"; printf '%s\n' "$2" > "$CG/docs/PROOF-PASSPORT.md"; printf '%s\n' "$3" > "$CG/benchmarks/sets/RESULTS.json"; (cd "$CG" && python3 -I benchmarks/sets/custody.py check 2>&1 | tail -1); }
CG_BARE='{"results": [{"gate": "C2", "label_version": 2, "tag": "v13.4.0", "passed": true}]}'; CG_FAIL='{"results": [{"gate": "C2", "label_version": 2, "tag": "v13.4.0", "passed": false}]}'
check "gate C2: version 2 as the default with no passed result is refused" test "$(cg 2 'Gate C2: not run.' '{"results": []}')" = "custody: check failed: label definition version 2 is the default but no passed result of its gate is recorded in RESULTS.json"
check "gate C2: version 2 as the default after a failed run is refused" grep -q "version 2 is the default but no passed result" <<< "$(cg 2 'Gate C2: failed (v13.4.0); version 1 stays.' "$CG_FAIL")"
CG_GOOD='{"gate":"C2","set":"toy","label_version":2,"tag":"v13.4.0","passed":true,"returncode":0,"owed":[],"bars":{"false_verified":{"max":0,"of":2},"correct_verified":{"min":1,"of":2}},"counts":{"false_verified":0,"false_verified_of":2,"correct_verified":1,"correct_verified_of":2}}'
CG_PASS='{"results":['"$CG_GOOD"']}'
CG_BOTH='{"results":['"$CG_GOOD"',{"gate":"C2","label_version":2,"tag":"v13.5.0","passed":false}]}'
for invalid in "$CG_BARE" "$(echo "$CG_PASS" | sed 's/"returncode":0/"returncode":7/')" \
    "$(echo "$CG_PASS" | sed 's/"false_verified_of":2/"false_verified_of":1/')" \
    "$(echo "$CG_PASS" | sed 's/"set":"toy"/"set":"other"/')"; do
    check "gate C2: recheck a claimed pass against the saved counts, exit and gate" grep -q "does not say" <<< "$(cg 2 'Gate C2: passed (v13.4.0).' "$invalid")"
done
check "gate C2: a later failed run takes an earlier pass back" grep -q "version 2 is the default but no passed result" <<< "$(cg 2 'Gate C2: failed (v13.5.0); version 1 stays.' "$CG_BOTH")"
check "gate C2: after a failed run the page has to say that version 1 stays" test "$(cg 1 'Gate C2: not run.' "$CG_FAIL")" = 'custody: check failed: docs/PROOF-PASSPORT.md does not say "Gate C2: failed (v13.4.0); version 1 stays."'
check "gate C2: with a passed result and the page saying so, version 2 may be the default" test "$(cg 2 'Gate C2: passed (v13.4.0).' "$CG_PASS")" = "custody: check ok: 0 set(s)"

# Removing a yield floor from both the toy policy and the saved row must not authorize the default.
sed -i.bak 's/"min":1/"min":0/' "$CG/benchmarks/sets/PREDICTIONS.json"
without_floor="$(echo "$CG_PASS" | sed 's/"min":1/"min":0/')"
check "gate C2: an all-hold bar cannot authorize a new default" grep -q "does not say" <<< "$(cg 2 'Gate C2: passed (v13.4.0).' "$without_floor")"

# check: a bar larger than the held-out half actually built is refused until the gate is resized
python3 -I - "$CU" <<'MANPY'
import json, sys
cu = sys.argv[1]
p = cu + "/benchmarks/sets/MANIFEST.json"
d = json.load(open(p))
d["sets"]["made-up"]["built"] = json.load(open(cu + "/split/built.json"))
json.dump(d, open(p, "w"))
g = cu + "/benchmarks/sets/PREDICTIONS.json"
q = json.load(open(g))
q["gates"][0]["bars"]["false_verified"]["of"] = 999
json.dump(q, open(g, "w"))
MANPY
check "custody check: a bar larger than the held-out half built is refused until the gate is resized" grep -q "gate T1: bar false_verified is of 999 but the held-out half holds [0-9]*; resize the gate before the run" <<< "$(cu_err check)"
git -C "$CU" checkout -q -- benchmarks/sets
check "custody check: the committed sets directory of this repository passes" bash -c "cd '$ROOT' && TMPDIR="$T" python3 -I benchmarks/sets/custody.py check"

leftover="$(find "$T" -maxdepth 1 -name 'loki-h2h.*' | head -1)"
check "runner removed its own temp dir" test -z "$leftover"

finish
