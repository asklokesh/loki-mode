#!/usr/bin/env bash
# Engine end to end on the stub provider: the real bin/loki -> committed Bun
# bundle -> engine10 pipeline on a throwaway repo, with a stub `claude` that adds
# multiply() to calc.ts. No network, no model, no real key (a throwaway signing
# key lives in the temp dir). Asserts:
#   done run:   exit 0, "Receipt: VERIFIED", `loki verify` says VERIFIED, and the
#               stub session never saw the canary GH_TOKEN (Rule of Two).
#   tamper run: the stub forges an event mid-run; the run must end TAMPERED and
#               exit non-zero, never VERIFIED.
#   after the fact: one appended line in events.jsonl turns VERIFIED into TAMPERED.
#   high tier:  LOKI_RISK_TIER=high through the committed bundle: the security scan finds its script
#               (from the package root, not relative to the bundle file), passes, and the run is VERIFIED.
#   python legs (need pytest on the system interpreter; SKIP without it, a failure when CI=true):
#     a correct change on a repo with no venv and no dependency manifest, whose impacted pytest
#     passes, seals VERIFIED with the system-interpreter note kept as informational (no Playwright,
#     no UI); the same repo with a requirements.txt still caps (the system interpreter may not be
#     the project's); a change to a module no test imports, or to calc.py whose passing test never
#     calls the new function, still caps (nothing exercised it; the stub replaces a comment line
#     below add(), which must not credit add() as changed).
#   PR runs (L003, local bare origin, deep worker awaited): with LOKI_REVIEW_DEFAULT=1, one review session per
#               medium run (the pre-seal cross-review), no -council iteration anywhere,
#               BLOCK caps at PARTIAL, a FLAG lands on the receipt, result-cost sum
#               equals receipt cost on 3 draft runs, a full suite red only on base
#               ids is status success and a new failing id stays failure.
#   FAILED-PR / SECRET-PUSH (local bare origin): a FAILED run with committed work opens a draft PR (branch pushed, body led by
#               "## Failing checks", no deep verify, no pending deep-verify status); a run whose security scan matched a secret in an
#               added line (stub E2E_STUB_SECRET, calc.ts:5) pushes nothing, keeps its branch, prints one line naming calc.ts:5 and the
#               push command, never the matched text, and the receipt carries push_refused plus the NOT PROVEN line. Unit: the
#               bisection line finder, -U0 hunk line numbers, the refusal's fail-safe rules, the FAILED title and body, the writeback text.
#   PUSH-SCAN (local bare origin): a low risk run that adds the same secret is refused at the push by the scan made there, a clean one is pushed, and an
#               unfinished scan opens a draft with the reason first. A new .npmrc with no secret in it opens a draft, shown as one. Unit: scanBeforePush on a
#               branch that is not checked out (its earlier commits included), the modernize scan base, and every push route.
#
#   capped run (FR09): a metered stub run capped between implement's start and end exits 6 with Outcome: PARTIAL and Reason: cost/time
#               cap reached, the start line carries "cap $X (--max-cost)" and the quote, main is untouched and
#               implement's edit is committed on loki/<run>.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   F2 (#760, display label; each turned its leg red on the final F2 commit): hold_labels.ts displayLabel drops the acceptance clause (the unmet
#   leg reads READY); drops the failing-check clause (fails leg); MAX_READY_ITEMS 99 (six leg); ignores branchMerges (merge leg); stops listing a
#   "verify not proven" line no rule knows (#760 f leg); HOLD_CLASS "weakened or changed tests" to "work" (the real run reads PARTIAL); pr.ts
#   receiptStatusOf returns success for READY FOR REVIEW (status leg); output.ts passes the display label for VERIFIED (verified leg); the
#   "(draft)" fix reverted (draft leg); model.ts imports displayLabel into a gate-free file not on the list (no-gate leg).
#   1. tests/min/fixtures/e2e/bin/claude: in the done branch print LOKI_DONE
#      without appending multiply() (the run must stop reading VERIFIED).
#   2. this script: pass LOKI_ALLOW_AGENT_GITHUB_TOKEN=1 to the engine (the
#      opt-out that hands the token to the agent); the canary assertion must fail.
#   3. loki-ts/dist/loki.js: the pre-L003 bundle with the post-PR council (the
#      council, one-review, cost and base-red assertions must fail).
#   4. stages/deep.ts: drop the base_red exclusion from status_state (the
#      base-red assertion must fail).
#   5. stages/xreview.ts: default reviewer on medium only (the unit line must fail).
#   6. loki-ts/src/engine10/stages/seal.ts: sysInfo always null (the no-manifest leg reads PARTIAL).
#   7. loki-ts/src/util/python.ts: declaresPythonEnv always false (the requirements.txt leg reads VERIFIED).
#   7b. loki-ts/src/util/python.ts: pyprojectDeclaresDeps counts [build-system] requires again (the BUILD-REQUIRES cell reads true for build_only).
#   7c. loki-ts/src/util/python.ts: declaresPythonEnv's MANIFEST counts setup.py with LOKI_E10_SETUP_DEPS on (drop the `!on &&`; the SETUP-DEPS tenacity-repo cell reads true before requirements.txt).
#   7d. loki-ts/src/util/python.ts: setupCfgDeclaresDeps back to the key-only regex /^\s*install_requires\s*=/m (the SETUP-DEPS tenacity cfg cell reads true).
#   7e. loki-ts/src/util/python.ts: setupPyDeclaresDeps reads a non-literal install_requires as empty (the install_requires=reqs cell reads false: false VERIFIED direction),
#       or drops the `(?:[,)}]|$)` tail of the empty-literal test (the `[] + reqs` and `[] if x else` cells read false).
#   7f. loki-ts/src/engine10/stages/verify.ts fullSuiteKey: build the key from paths only, no content hash (the G6 relief unit's changed-content cell reads the same key:
#       a stale pass would be reused after a fix round edits a file).
#   7g. verify.ts deferFullSuite: defer at low tier whatever is red (drop the keep/changed test; the unit's lint-only cell reads true and K5 reads PARTIAL instead of FAILED).
#   7h. verify.ts: drop the `if (deferSuite) notProven.push(FULL_SUITE_DEFERRED_NOTE)` line (K2's first-verify assertion fails; a deferred verify could back VERIFIED).
#   7i. verify.ts reusableRun: drop the pass-or-fail test (the unit's not_run record cell is reused: a timed-out suite would never run again).
#   7i2. deep.ts runFullSuite: add a reuse line to notProven instead of relying on the check's reused field (the unit's runFullSuite cell reads np.size 1: every reused run held).
#   7j. loki-ts/src/util/python.ts PY_SATISFIES: every entry counted as met (markers and versions ignored); the SYSTEM-PROVIDES-DEPS ">=9999" cell reads true.
#   7k. loki-ts/src/util/python.ts declaredRuntimeRequirements: requirements and lock files not checked (PY_MANIFEST); the SYSTEM-PROVIDES-DEPS requirements.txt cell reads true.
#   7l. loki-ts/src/util/python.ts setupPyRuntimeRequirements: drop the (?=\s*[,)]) end-of-argument check; the `+ extra` and conditional reader cells read ["a"] (false VERIFIED).
#   7m. loki-ts/src/engine10/stages/seal.ts sysProvided: return true always (rebuild dist); the pip>=9999 python leg reads VERIFIED.
#   7n. loki-ts/src/util/python.ts interpreterSatisfies: spawn with cwd: tmpdir() again; the SYSTEM-PROVIDES-DEPS .python-version shim cell reads true (the probe asks another interpreter than the tests).
#   7o. loki-ts/src/util/python.ts PY_SATISFIES: read only sys.path (md.version(r.name)); the PYTHONPATH pip 0.0.1 cell reads true (the tests import that copy).
#   7p. loki-ts/src/util/python.ts setupPyRuntimeRequirements: drop the `**` unpacking test; the SPR setup(**kw) cell reads [].
#   7q. setupPyRuntimeRequirements: drop the distutils `requires=` test; the SPR setup(requires=["a"]) cell reads [].
#   7r. pyprojectRuntimeRequirements: drop the [tool.flit.metadata] requires and [tool.pdm] dependencies test; the SPR flit and pdm cells read [].
#   7s. setupCfgRuntimeRequirements: drop the file:/attr: test; the SPR file: and attr: cells read the directive as a requirement.
#   7t. setupCfgRuntimeRequirements: drop the `%(` test; the SPR interpolation cell reads ["a%(x)s"].
#   7u. PY_SATISFIES: drop the `r.url or r.extras` test; the SYSTEM-PROVIDES-DEPS extras and URL cells read true.
#   7v. declaredRuntimeRequirements: drop the requirements/ directory test; the SPR requirements/ cell reads ["pip>=1"] and the reqdir interpreter cell reads true.
#   7w. setupCfgRuntimeRequirements: match only the exact key install_requires again; the SPR install-requires, Install_Requires and two-manifest cells
#       read [] and ["pip>=1"] (the reader sees nothing, so a met second manifest lifts unchecked, and setupCfgDeclaresDeps, derived from the reader, reads no environment).
#   7x. python.ts stripPyComments: not triple-quote aware; the SPR triple-quote cell reads [] (a `#` in a URL then hides install_requires).
#   7o2. loki-ts/src/util/python.ts PY_SATISFIES: drop the user-site term from path; the SYSTEM-PROVIDES-DEPS PYTHONUSERBASE pip 0.0.1 cell reads true.
#   7o3. PY_SATISFIES: drop the `[os.getcwd()]` term from path; the SYSTEM-PROVIDES-DEPS repo-root pip 0.0.1 cell reads true (the tests import that copy).
#   7o4. PY_SATISFIES: `outside` back to `path` in the existence test; the SYSTEM-PROVIDES-DEPS root-only lokiabsentdist cell reads true (a dist-info
#       in the repo root is not an installed distribution).
#   7o5. PY_SATISFIES: `outside` back to `path[1:]`; the PYTHONPATH=. lokiabsentdist cell reads true (a vendored copy on PYTHONPATH satisfies again).
#   7y. python.ts setupPyDeclaresDeps or setupPyRuntimeRequirements: drop `(` or `{` from the class after `**` ([A-Za-z_({]); the SETUP-DEPS
#       setup(**(cfg)) or setup(**{k: v ...}) cell reads false, or the same SPR cell reads [] (a met second manifest then lifts unchecked).
#   7z. python.ts setupCfgRuntimeRequirements: skip only indented comment lines (/^\s+[#;]/), so a column-0 comment ends the key; the SETUP-DEPS
#       column-0 comment cell reads false (sysCase "none": the hold lifts with no check).
#   7z2. python.ts setupCfgDeclaresDeps: drop the `r === null ||` half; the SETUP-DEPS `file: r.txt` cell reads false.
#   7z3. python.ts setupCfgRuntimeRequirements: `opt && indent > level` back to `indent > 0`; the SPR indented-key cell reads [] and the SETUP-DEPS indented-key value reads false (a met second manifest then lifts unchecked).
#   8. loki-ts/src/engine10/stages/seal.ts: drop leanHold from verdictOf (the never-calls-multiply leg reads VERIFIED).
#   9. loki-ts/src/util/check_result.ts: changedSymbols counts any removed line as removed code (the
#      never-calls-multiply leg reads VERIFIED: the replaced comment credits add()).
#   10. loki-ts/src/engine10/stages/deep.ts: DEFAULT_SECRET_SCAN_SH back to new URL("../../../../autonomy/...",
#      import.meta.url) (rebuild dist); the high-tier leg reads "secret-scan.sh not found" and PARTIAL.
#   11. loki-ts/src/engine10/stages/xreview.ts: reviewDefaultOn returns true (the default unit line reads medium=1), or false
#       for high (it reads high=0).
#   12. loki-ts/src/engine10/stages/xreview.ts: drop the run-model pin for the default review (the high-tier leg reads no --model haiku).
#   13. loki-ts/src/engine10/machine.ts capReached: return false always (the capped run completes and reads VERIFIED, exit 0).
#   14. loki-ts/src/util/check_result.ts changedSymbols: drop the ENCLOSING-DECL fallback (the enclosing-declaration unit line reads method=[]).
#   30. machine.ts: cascadeNow ignores wallFailedOf (the lint-only leg cascades).
#   31. machine.ts: drop the Wall tail from the cascade brief (the brief leg finds no Wall failure).
#   32. wall.ts wallRoute: drop the !wallEnabled() lean override (the lean-path leg reads the Wall skipped).
#   33. machine.ts: never set fresh (the snapshot fallback leg reads stage.failed).
#   15. claude_model.ts chooseSessionModel: ignore EXPLICIT_MODEL_ENV (the env leg reads sonnet, source default).
#   16. supervisor.ts: do not export the default pin (the default leg reads the provider default and no --model).
#   17. seal.ts: drop model_source (every default-model leg reads absent).
#   18. claude_model.ts chooseSessionModel: ignore LOKI_DEFAULT_SESSION_MODEL=provider (the provider leg reads sonnet).
#   24. verify.ts: drop the ntf condition (the no-test fallback leg reads no full suite).
#   25. verify.ts: skip the envCrash conversion (the base crash leg reads STALLED, no base-crash line).
#   19. claude_model.ts DEFAULT_SESSION_MODEL changed to haiku without autonomy/route.sh (the newcomer-path acc-156 route leg reads ts haiku, route sonnet).
#   20. claude_model.ts chooseSessionModel: drop the LOKI_ROUTER check (the router leg reads source default; auto-route.sh's small, hard, wall legs run on sonnet).
#   21. seal.ts commitStage and machine.ts: the plants are at the commit hook legs (C1 to C3).
#   22. seal.ts commitStage: skip the read-tree/checkout-index restore (the delivered commit holds "hook was here").
#   23. machine.ts: return before seal on a failed commit (the signing leg reads no-receipt).
#   34. loki-ts/src/util/receipt_surface.ts proofCardOf: go green on verdict VERIFIED instead of mutation_outcome "yes" (the never-green and states proof card unit lines fail).
#   35. loki-ts/src/e10ext/liveline.ts CandidateView: clear the pending flag on the first test.result instead of on verify's stage.completed (the diff-early, label-until-verify and stopped-verify unit lines fail).
#   36. loki-ts/src/e10ext/liveline.ts CandidateView: clear the pending flag on a failed verify too (the stopped-verify unit line fails).
#   66. secret-scan.sh and verify.sh tier2: `[:=]` in place of `(:=|[:=])`; the F1 Go short-declaration leg reads no/no.
#   65. stages/seal.ts scanWhy: return {} (rebuild dist); the SCAN-WHY leg reads null None.
#   61. autonomy/lib/secret-scan.sh: chain_filter stays `cat` for source files (drop the case); the F1 step.ts and auth.py legs read hit.
#   62. _secret_scan_drop_member_chain in both files: drop every unquoted value (the 459fddf4b rule, `grep -E '[:=][[:space:]]*[\"'\'']'`); the F1 deploy.py, envstr.ts, tpl.js, doc.py and digit.ts legs read no.
#   63. autonomy/verify.sh only: drop the source-file case (the lockstep break); the F1 step.ts and auth.py legs read no/hit.
#   64. _secret_scan_drop_member_chain in both files: allow digits in a segment (`[A-Za-z0-9_]`); the F1 digit.ts leg reads no.
#   37. loki-ts/src/engine10/supervisor.ts: drop failedPr from the push condition (rebuild dist); the FAILED-run legs read no PR, no pushed branch and no failing-checks body.
#   38. loki-ts/src/engine10/supervisor.ts: drop !refusal from the push condition (rebuild dist); the secret-match legs read a PR and a pushed branch.
#   39. loki-ts/src/engine10/stages/deep.ts runSecretScan: skip locate() (rebuild dist); every match reads "file name looks like a secret file", never calc.ts:5.
#   40. loki-ts/src/util/receipt_surface.ts proofCardOf: drop the ownSteps return (the ONE-PROOF-LINE cell reads "false not run" first).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset LOKI_CHANGE_ID LOKI_CHANGE_LINK # A1: a change id set in the calling shell would change every run.started this suite reads
need bun
need git
cd "$ROOT" || exit 2

# ---- RW-03 HONEST REASONS (wording only; no verdict, outcome word or exit code moves) ----
# Unit, from source. A cause of Loki's own reads "Loki could not finish checking: <cause>" in the outcome line's reason: a failed checking or delivery
# stage (commit here), a stage's time limit, a run that ended with no receipt. A failing check still wins the reason, the cap reason and a session
# stage's own reason (implement) are unchanged, the next-step hint is picked from the cause as before, the outcome word and exit code for a FAILED and
# a capped sealed run are what they were, and openItems names each item that held a receipt with its class.
# Planted defects (each reverted): closure.ts ownReason returns the reason unchanged (commit and limit read without the lead); output.ts drops the
# lead from the no-receipt reason; run_summary.ts nextOf matches the raw reason (the no-receipt hint is no longer "loki doctor"); closure.ts RULES:
# class of "no fail-then-pass test" set to "a" (the items line reads a); seal.ts: drop the lead from either receipt line (the source pin fails).
RW3="$(cd "$ROOT/loki-ts" && bun -e '
const o = await import("./src/engine10/output.ts"), s = await import("./src/util/run_summary.ts"), c = await import("./src/engine10/closure.ts"), fs = await import("node:fs");
const ev = (type, stage, data) => ({ v: 1, seq: 0, ts: "2026-01-01T00:00:00Z", run: "r", type, stage, data });
const failChk = ev("stage.completed", "verify", { checks: [{ name: "bun:calc.test.ts", result: "fail", first_error: "expected 6" }] });
const out = [
  "commit=" + o.reasonOf([ev("stage.failed", "commit", { reason: "git commit failed" })], false, "commit failed", "FAILED"),
  "limit=" + o.reasonOf([ev("stage.failed", "verify", { reason: "limit" })], false, null, "PARTIAL"),
  "noreceipt=" + o.reasonOf([], false, null, "FAILED"),
  "session=" + o.reasonOf([ev("stage.failed", "implement", { reason: "session exited 1" })], false, null, "FAILED"),
  "check=" + o.reasonOf([failChk, ev("stage.failed", "commit", { reason: "git commit failed" })], false, null, "FAILED"),
  "cap=" + o.reasonOf([ev("cap.hit", "implement", {}), ev("stage.failed", "verify", { reason: "cap" })], false, null, "PARTIAL"),
  "words=" + [o.outcomeOf("FAILED", false, "commit failed", false, true), o.outcomeOf("PARTIAL", true, null, false, true), o.outcomeOf("FAILED", true, null, false, false)].join(","),
  "exit=" + [o.EXIT.FAILED, o.EXIT.PARTIAL, o.EXIT.BUDGET_STOP, o.EXIT.VERIFIED].join(","),
  "next=" + s.nextOf("failed", 0, c.LOKI_OWN_LEAD + "engine ended before sealing a receipt") + "|" + (s.nextOf("failed", 1, c.LOKI_OWN_LEAD + "git commit failed") === s.nextOf("failed", 1, "git commit failed")),
  "items=" + c.openItems({ checks: [{ name: "bun:a.test.ts", result: "fail" }, { name: "bun:b.test.ts", result: "fail", pre_red: true }], cost: { fix_rounds: [{}, {}] }, not_proven: ["no test shown to fail on the base commit and pass on the change", "verify stopped at its time limit before all checks ran", c.LOKI_OWN_LEAD + "git commit failed: gpg failed", "pre red: x", "something new"] }).map((i) => `${i.class}:${i.kind}${i.tried ? `(${i.tried})` : ""}`).join(";"),
  "seal=" + ["${LOKI_OWN_LEAD}diff not computed (git diff-tree failed)", "${LOKI_OWN_LEAD}git commit failed: "].map((t) => fs.readFileSync("./src/engine10/stages/seal.ts", "utf8").includes(t)).join(","),
];
console.log(out.join("\n"));
' 2>&1)"
RW3_WANT='commit=Loki could not finish checking: git commit failed
limit=Loki could not finish checking: the verify stage reached its time limit
noreceipt=Loki could not finish checking: engine ended before sealing a receipt
session=session exited 1
check=bun:calc.test.ts failed: expected 6
cap=cost/time cap reached
words=FAILED,PARTIAL,BUDGET_STOP
exit=1,6,3,0
next=loki doctor|true
items=b:a check fails(2 fix round(s));b:no fail-then-pass test;a:verify stopped at its time limit;c:Loki could not finish checking;c:other: something new
seal=true,true'
[ "$RW3" = "$RW3_WANT" ] && ok "rw-03 unit: Loki's own causes read 'Loki could not finish checking', a failing check and the cap keep their reason, no outcome word or exit code moved, open items carry their class" || bad "rw-03 unit gave: $RW3"
# ---- end RW-03 ----

# ---- RW-03 VERIFIED FLAG AND REVIEWER FLAG COUNT (unit 2 step 2) ----
# Unit, from source. The reviewer's findings on a receipt are counted beside the label and read first in NOT PROVEN; a summary with none is byte for byte
# what it was. LOKI_VERIFIED turns verified mode on, its bounds have defaults and overrides, the header says what this build does, and the receipt block
# exists only when the mode is on.
# Planted defects (each reverted): closure.ts reviewerFlagsSuffix returns "" (the count leaves the label); output.ts drops flagsFirst (the finding is no
# longer first); closure.ts verifiedReceiptBlock returns the block always (off reads a block); closure.ts verifiedOn accepts any value (off reads on).
RW3B="$(cd "$ROOT/loki-ts" && bun -e '
const o = await import("./src/engine10/output.ts"), c = await import("./src/engine10/closure.ts");
const base = { pr: null, verdict: "VERIFIED", flaky: [], cost: { usd: 1, provider: "claude", tokens: 10 }, wallS: 10, stages: [{ label: "implement", seconds: 10 }] };
const np = ["kill switch not checked", "cross-review flag (claude): bulk status has no transition rules", "cross-review flag (claude): delete orphans rows"];
const withFlags = o.formatSummary({ ...base, notProven: np }).split("\n"), plain = o.formatSummary({ ...base, notProven: ["kill switch not checked"] }).split("\n");
console.log([
  "label=" + withFlags[0].replace(/\s+/g, " "),
  "first=" + withFlags.find((l) => l.startsWith("NOT PROVEN")).replace(/^NOT PROVEN:\s+/, "").slice(0, 34),
  "plain=" + plain[0].replace(/\s+/g, " ") + "|" + plain.find((l) => l.startsWith("NOT PROVEN")).replace(/^NOT PROVEN:\s+/, ""),
  "one=" + c.reviewerFlagsSuffix(["cross-review block (claude): x"]) + "|none=" + JSON.stringify(c.reviewerFlagsSuffix(["cross-review not run: claude exited 1", "cross-review skipped: low risk (claude not run)"])),
  "on=" + [c.verifiedOn({ LOKI_VERIFIED: "1" }), c.verifiedOn({}), c.verifiedOn({ LOKI_VERIFIED: "0" })].join(","),
  "bounds=" + JSON.stringify(c.verifiedBounds({})) + JSON.stringify(c.verifiedBounds({ LOKI_VERIFIED_ROUNDS: "2", LOKI_VERIFIED_MAX_S: "600", LOKI_VERIFIED_MAX_USD: "1.5", LOKI_VERIFIED_MAX_TOKENS: "bad" })) + JSON.stringify(c.verifiedBounds({ LOKI_E10_DEFAULT_BUDGETS: "1" })) + JSON.stringify(c.verifiedBounds({ LOKI_VERIFIED_ROUNDS: "50" }).rounds), // NO-DEFAULT-BUDGET: no bound unless set (null), never clamped; the knob restores the old bounds
  "block=" + JSON.stringify(c.verifiedReceiptBlock({})) + (c.verifiedReceiptBlock({ LOKI_VERIFIED: "1" }).verified_mode ? "+on" : "+missing"),
  "header=" + (c.verifiedHeader({}).startsWith("verified mode: ") && (c.CLOSURE_ROUNDS_BUILT || /not in this build/.test(c.verifiedHeader({})))),
].join("\n"));
' 2>&1)"
RW3B_WANT='label=Outcome: VERIFIED, 2 reviewer flags open
first=cross-review flag (claude): bulk s
plain=Outcome: VERIFIED|kill switch not checked
one=, 1 reviewer flag open|none=""
on=true,false,false
bounds={"rounds":null,"wall_s":null,"usd":null,"tokens":null}{"rounds":2,"wall_s":600,"usd":1.5,"tokens":null}{"rounds":3,"wall_s":7200,"usd":5,"tokens":3000000}50
block={}+on
header=true'
[ "$RW3B" = "$RW3B_WANT" ] && ok "rw-03 unit: reviewer findings are counted beside the label and read first; no finding leaves the summary as it was; verified mode has its switch, bounds and receipt block" || bad "rw-03 step 2 unit gave: $RW3B"
# ---- end RW-03 step 2 unit ----

# ---- NOT PROVEN ONCE (FireLater#101 on 11.208.0) ----
# Unit, from source. The terminal printed the whole not-proven list twice (on the "ended FAILED with no PR" line and after NOT PROVEN:) and a
# changed-symbol line with 99 names on one line. Now the items that hold the label print first, one per line (at most 5, then a count), the rest
# on one "also:" line (at most 5, then a count); a list of code names keeps 5 and says how many more; the FAILED line points at the summary unless it is the only place
# (--json, --quiet); a run where nothing holds prints the one line it always did. Display only: the caller's array is not changed.
# Planted defects (each fails this unit, run 2026-12-08): shortenNameList returns its input (names=); notProvenForDisplay puts every line in rest
# (failed=, many=); ALSO_ITEMS 50 (also=); failedNoPrLine always appends the reason (stderr=).
NP1="$(cd "$ROOT/loki-ts" && bun -e '
const o = await import("./src/engine10/output.ts"), t = await import("./src/util/term_width.ts");
const syms = Array.from({ length: 12 }, (_, i) => `sym${i + 1}`);
const np = ["full suite", "one reviewer", `no passing check references a changed symbol and no Wall file ran: ${syms.join(", ")}`, "weakened test: a.test.ts", "quick re-verify only: the complete verify did not run after the last fix round"];
const kept = JSON.stringify(np);
const base = { pr: null, flaky: [], cost: { usd: 1, provider: "claude", tokens: 10 }, wallS: 10, stages: [{ label: "implement", seconds: 10 }] };
const failed = o.formatSummary({ ...base, verdict: "FAILED", notProven: np }).split("\n").filter((l) => /^(NOT PROVEN:| {12})/.test(l));
const many = o.formatSummary({ ...base, verdict: "FAILED", notProven: Array.from({ length: 7 }, (_, i) => `weakened test: t${i}.test.ts`) }).split("\n").filter((l) => /^(NOT PROVEN:| {12})/.test(l));
const alsoLine = o.formatSummary({ ...base, verdict: "FAILED", notProven: ["weakened test: a.test.ts", ...Array.from({ length: 7 }, (_, i) => `note ${i + 1}`)] }).split("\n").find((l) => l.includes("also: "));
const ok = o.formatSummary({ ...base, verdict: "VERIFIED", notProven: ["full suite", "one reviewer"] }).split("\n").filter((l) => l.startsWith("NOT PROVEN"));
console.log([
  "failed=" + failed.join("|"),
  "many=" + many.length + ":" + many.at(-1).trim(),
  "verified=" + ok.join("|"),
  "also=" + alsoLine.trim(),
  "names=" + t.shortenNameList("no passing check references a changed symbol and no Wall file ran (disclosed, does not cap): a, b, c, d, e, f") + "|" + t.shortenNameList("no agent-independent passing test calls these added public functions: a, b") + "|" + t.shortenNameList("other: a, b, c, d, e, f"),
  "stderr=" + o.failedNoPrLine("e10-x", "weakened test: a.test.ts", true) + "|" + o.failedNoPrLine("e10-x", "weakened test: a.test.ts", false),
  "kept=" + (JSON.stringify(np) === kept),
].join("\n"));
' 2>&1)"
NP1_WANT='failed=NOT PROVEN: no passing check references a changed symbol and no Wall file ran: sym1, sym2, sym3, sym4, sym5 and 7 more|            weakened test: a.test.ts|            quick re-verify only: the complete verify did not run after the last fix round|            also: full suite, one reviewer
many=6:and 2 more that hold the label (listed in receipt.json)
verified=NOT PROVEN: full suite, one reviewer
also=also: note 1, note 2, note 3, note 4, note 5 and 2 more; see the receipt or the dashboard
names=no passing check references a changed symbol and no Wall file ran (disclosed, does not cap): a, b, c, d, e and 1 more|no agent-independent passing test calls these added public functions: a, b|other: a, b, c, d, e, f
stderr=engine10: run e10-x ended FAILED with no PR (NOT PROVEN below says why)|engine10: run e10-x ended FAILED with no PR: weakened test: a.test.ts
kept=true'
[ "$NP1" = "$NP1_WANT" ] && ok "not proven once: holding items first, one per line, at most 5; the rest on one also line; code-name lists keep 5; the FAILED line points at the summary; nothing holds reads as before" || bad "not proven once unit gave: $NP1"
# ---- end NOT PROVEN ONCE ----

# Unit: ENCLOSING-DECL. An edit inside an indented method whose @@ context is a template-literal line (git's default funcname for .js) names the
# enclosing method from the head file; a context that names something keeps that name only; column-0 code names nothing (commander.js run).
U="$(cd "$ROOT/loki-ts" && bun -e '
const c = await import("./src/util/check_result.ts");
const file = ["class Command {", "  help() {", "    return `", "Expecting one of", "`;", "  }", "  sourceWithGlobals(key) {", "    let source;", "    this.all().forEach((cmd) => {", "      if (cmd.has(key)) {", "        source = cmd.get(key);", "      }", "    });", "  }", "}", "const top = 1;", "run(top);"].join("\n");
const read = (p) => (p === "lib/command.js" ? file : null), hdr = "diff --git a/lib/command.js b/lib/command.js\n--- a/lib/command.js\n+++ b/lib/command.js\n";
const method = c.changedSymbols(hdr + "@@ -10 +10 @@ Expecting one of\n-      if (cmd.get(key) !== undefined) {\n+      if (cmd.has(key)) {\n", read);
const kept = c.changedSymbols(hdr + "@@ -10 +10 @@ function other() {\n-      if (cmd.get(key) !== undefined) {\n+      if (cmd.has(key)) {\n", read);
const col0 = c.changedSymbols(hdr + "@@ -17 +17 @@ }\n-run(1);\n+run(top);\n", read);
const noReader = c.changedSymbols(hdr + "@@ -10 +10 @@ Expecting one of\n-      if (cmd.get(key) !== undefined) {\n+      if (cmd.has(key)) {\n");
process.env.LOKI_E10_ENCLOSING_DECL = "0"; const off = c.changedSymbols(hdr + "@@ -10 +10 @@ Expecting one of\n-      if (cmd.get(key) !== undefined) {\n+      if (cmd.has(key)) {\n", read);
console.log(`method=${JSON.stringify(method)} kept=${JSON.stringify(kept)} col0=${JSON.stringify(col0)} noreader=${JSON.stringify(noReader)} off=${JSON.stringify(off)}`);
' 2>&1)"
[ "$U" = 'method=["sourceWithGlobals"] kept=["other"] col0=[] noreader=[] off=[]' ] \
    && ok "unit: an edit inside an indented method names the enclosing method; a naming @@ context is kept as is; column-0 code names nothing" || bad "unit: enclosing-declaration gave: $U"

# Unit: AWE (presentation only, from source, no model). A fixture repo whose tree adds multiply() to calc.ts and a new file new.ts is fed the events a run emits:
#   LOKI_AWE_DIFF_EARLY: implement's stage.completed prints the real candidate diff (the new file included) under "Candidate diff (candidate, not yet checked)", each verify test.result
#     ticks in under it with the label, and the status line keeps the label until verify completes; a stopped verify never reads as checked; =0 prints none of it; on a TTY the status line is erased first.
#   LOKI_AWE_LIVE_COST: the status line carries run elapsed and the spend so far from cost events; =0 is the old line byte for byte.
#   LOKI_AWE_PROOF_CARD: from receipt.json only, a "yes" proof shows Before (the recorded output line) and After: passes in green; "no", inconclusive, no proof and no receipt are never green and
#     never say "After: passes"; a "yes" whose proving test did not pass is not green either. The default output carries the card as one line (renderAweProofLine: yes/no plus the
#     proving test file), the full card only under --verbose; the done run's default output holds the D48 8-line cap with the card on.
#   The VERIFIED console summary (default and --verbose) has no model-tier or model-comparison text.
#   PR body (runPr, the real stage, its push script faked to fail after the body is written): a VERIFIED body has no model-tier or model-comparison text (no "opus").
#   PR body from the receipt: the test that fails without the change, named once; no model comparison and no cost.
cat > "$T/awe.ts" <<'TS'
const SRC = process.env.AWE_SRC!;
const { LiveLine, CANDIDATE_LABEL } = await import(`${SRC}/e10ext/liveline.ts`);
const { proofCardOf, renderAweProofCard } = await import(`${SRC}/util/receipt_surface.ts`);
const { proofCardOf: _pc, renderAweProofLine } = await import(`${SRC}/util/receipt_surface.ts`);
const { runPr, resultBody } = await import(`${SRC}/engine10/stages/pr.ts`), { runResultOf } = await import(`${SRC}/engine10/hold_labels.ts`);
const [repo, base] = process.argv.slice(2);
const out: Record<string, unknown> = {};
const ev = (type: string, stage: string | null, data: Record<string, unknown> = {}) => ({ v: 1, seq: 0, ts: new Date().toISOString(), run: "r1", type, stage, data });
const implDone = ev("stage.completed", "implement", { duration_s: 40, diff_stat: { files: 2, added: 2, removed: 0, paths: [{ path: "calc.ts", added: 1, removed: 0 }, { path: "new.ts", added: 1, removed: 0 }] } });
const feed = (env: Record<string, string>, tty: boolean, verifyEnd: "completed" | "failed") => {
  let buf = "", t = 1000; const ll = new LiveLine({ tty, write: (s: string) => { buf += s; }, now: () => t, columns: 200, graceS: 0, repoDir: repo, env });
  const mid: Record<string, string | null> = {};
  ll.onEvent(ev("stage.completed", "intake", { base_sha: base, duration_s: 1 }));
  ll.onEvent(ev("stage.started", "implement")); t += 65_000; ll.onEvent(ev("cost", "implement", { usd: 0.04, input_tokens: 10, output_tokens: 5 }));
  mid.impl = ll.text();
  ll.onEvent(implDone); ll.onEvent(ev("stage.started", "verify"));
  ll.onEvent(ev("test.result", "verify", { name: "vitest:calc.test.ts", result: "pass" }));
  mid.verifying = ll.text();
  if (verifyEnd === "completed") ll.onEvent(ev("stage.completed", "verify", { duration_s: 5, checks: [{ name: "vitest:calc.test.ts", result: "pass" }] }));
  else ll.onEvent(ev("stage.failed", "verify", { duration_s: 5, reason: "limit" }));
  ll.onEvent(ev("stage.started", "seal")); mid.after = ll.text(); ll.clear();
  return { buf, ...mid };
};
const on = feed({}, false, "completed"), off = feed({ LOKI_AWE_DIFF_EARLY: "0", LOKI_AWE_LIVE_COST: "0" }, false, "completed");
const failed = feed({}, false, "failed"), tty = feed({}, true, "completed");
out.diff_on = [on.buf.includes(`Candidate diff (${CANDIDATE_LABEL}): 2 files, +2 -0`), on.buf.includes("+export const multiply"), on.buf.includes("+export const fresh"), on.buf.indexOf("Candidate diff") < on.buf.indexOf("check vitest:calc.test.ts: pass (candidate, not yet checked)"), on.buf.includes("Candidate checked by verify: 1 passed, 0 failed")].join(",");
out.label_until_verify = [String(on.verifying).includes(CANDIDATE_LABEL), String(on.after).includes(CANDIDATE_LABEL)].join(",");
out.label_failed_verify = [failed.buf.includes("Candidate checked"), failed.buf.includes("the candidate is still not checked"), String(failed.after).includes(CANDIDATE_LABEL)].join(",");
out.diff_off = [off.buf.includes("Candidate"), off.buf.includes("check vitest"), String(off.verifying).includes(CANDIDATE_LABEL)].join(",");
out.tty_clears = tty.buf.includes("\r\x1b[2KCandidate diff");
out.cost_on = String(on.impl);
out.cost_off = String(off.impl);
const checks = [{ name: "vitest:calc.test.ts", result: "pass" }];
const yes = { verdict: "VERIFIED", mutation_outcome: "yes", mutation_proof: "test fails without the fix: yes", mutation_before: [{ file: "calc.test.ts", lines: ["AssertionError: expected 6 to be 7"] }], checks, not_proven: ["no browser check ran"], cost: { usd: 0.3141 }, conventions: { formatted: [{ tool: "prettier", files: ["calc.ts"] }], release_note: ".changeset/x.md" } };
const no = { verdict: "VERIFIED", mutation_outcome: "no", mutation_proof: "test fails without the fix: no (warning: the Wall tests also pass on the old code)", checks, not_proven: ["Wall tests passed without the fix (mutation proof)"], cost: { usd: null, partial_usd: 0.1, measured_sessions: 1, total_sessions: 3 } };
const inc = { verdict: "VERIFIED", mutation_outcome: "inconclusive", mutation_proof: "test fails without the fix: inconclusive (timeout)", checks, not_proven: [], cost: { usd: 0, source: "cli-invoker-unmetered" } };
const none = { verdict: "PARTIAL", checks, not_proven: ["a check failed"] };
const card = (r: Record<string, unknown> | null) => renderAweProofCard(proofCardOf(r), true);
const GREEN = "\x1b[32m";
out.card_yes = [card(yes).includes(`${GREEN}fail-then-pass shown`), card(yes).includes("Before: calc.test.ts fails on your code with:\n    AssertionError: expected 6 to be 7\n  After: passes"), card(yes).includes("  - no browser check ran")].join(",");
out.card_never_green = [no, inc, none, null].map((r) => { const c = card(r); return c.includes(GREEN) || c.includes("After: passes") || proofCardOf(r).green; }).join(",");
out.card_states = [no, inc, none, null].map((r) => proofCardOf(r).state).join(",");
out.card_after_red = proofCardOf({ ...yes, checks: [{ name: "vitest:calc.test.ts", result: "fail" }] }).green;
const body = (receipt: Record<string, unknown> | null): string => resultBody({ runId: "r", verdict: "VERIFIED", result: runResultOf({ runId: "r", events: [], receipt }), receipt, outputs: {}, rest: [], assumed: "", lead: "", links: "", evidence: "", notes: [], sha: null, signed: null, route: null, template: null, marker: null });
const by = body(yes);
out.pr_yes = [by.includes("Fails without this change and passes with it: `calc.test.ts`"), /opus|cheaper|times|## Cost/i.test(by)].join(",");
out.pr_never_green = [no, inc, none].map((r) => body(r).includes("Fails without this change")).join(",");
out.card_line = [yes, no, inc, none, null].map((r) => renderAweProofLine(_pc(r))).join(" | ");
const { mkdtempSync, writeFileSync: wf, readFileSync: rf, chmodSync } = await import("node:fs"), prd = mkdtempSync(`${repo}/../prbody.`), fakePush = `${prd}/push.sh`;
wf(fakePush, "#!/bin/sh\nexit 1\n"); chmodSync(fakePush, 0o755);
const prOut = { seal: { verdict: "VERIFIED", not_proven: [], receipt_path: null, receipt_sha256: null }, intake: { task: "add multiply", base_sha: base }, verify: { changed_files: [] } };
await runPr({ runId: "e10-prbody", repoDir: repo, runDir: `${prd}/run`, baseSha: base, branch: "loki/e10-prbody", provider: "claude", model: "sonnet", deep: false, capS: 0, pinnedOrigin: "https://github.com/acme/calc.git", emit: () => {}, outputs: () => prOut } as never, new AbortController().signal, { pushScriptPath: fakePush, gitlabPushScriptPath: fakePush }).catch(() => null);
let prBody = ""; try { prBody = rf(`${prd}/run/pr-body.md`, "utf8"); } catch { /* not written */ }
out.pr_no_model_cmp = [prBody.length > 0, /opus|model tier|top-tier|cost avoided|parity|cheaper|\bvs\.? raw/i.test(prBody)].join(",");
console.log(JSON.stringify(out));
TS
AWR="$T/awe-repo"; mkdir -p "$AWR"; git -C "$AWR" init -q -b main; git -C "$AWR" config user.name e2e; git -C "$AWR" config user.email e2e@example.invalid
printf 'export const add = (a: number, b: number) => a + b;\n' > "$AWR/calc.ts"; git -C "$AWR" add calc.ts; git -C "$AWR" commit -q -m base; AWB="$(git -C "$AWR" rev-parse HEAD)"
printf 'export const multiply = (a: number, b: number) => a * b;\n' >> "$AWR/calc.ts"; printf 'export const fresh = 1;\n' > "$AWR/new.ts"
AW="$(cd "$ROOT/loki-ts" && AWE_SRC="$ROOT/loki-ts/src" bun "$T/awe.ts" "$AWR" "$AWB" 2>&1 | tail -1)"
awe() { python3 -I -c 'import json,sys; print(json.loads(sys.argv[1]).get(sys.argv[2]))' "$AW" "$1" 2>/dev/null; }
[ "$(awe diff_on)" = "true,true,true,true,true" ] && ok "awe diff early: the candidate diff (new file included) prints when implement ends, checks tick in under it, then the checked line" || bad "awe diff early: got $(awe diff_on) ($AW)"
[ "$(awe label_until_verify)" = "true,false" ] && ok "awe honesty: the status line says 'candidate, not yet checked' until verify completes, and not after" || bad "awe label until verify: got $(awe label_until_verify)"
[ "$(awe label_failed_verify)" = "false,true,true" ] && ok "awe honesty: a stopped verify never reads as checked and the label stays" || bad "awe stopped verify: got $(awe label_failed_verify)"
[ "$(awe diff_off)" = "false,false,false" ] && ok "awe diff early off (LOKI_AWE_DIFF_EARLY=0): no candidate block, no ticks, no label" || bad "awe diff early off: got $(awe diff_off)"
[ "$(awe tty_clears)" = "True" ] && ok "awe diff early on a TTY: the status line is erased before the candidate block" || bad "awe tty: got $(awe tty_clears)"
[ "$(awe cost_on)" = '[implement] implementing  1m05s  run 1m05s  $0.04 so far  (intake done 1s)' ] && ok "awe live cost: the status line carries stage, run elapsed and the spend so far" || bad "awe live cost: got '$(awe cost_on)'"
[ "$(awe cost_off)" = '[implement] implementing  1m05s  (intake done 1s)' ] && ok "awe live cost off (LOKI_AWE_LIVE_COST=0): the old status line" || bad "awe live cost off: got '$(awe cost_off)'"
[ "$(awe card_yes)" = "true,true,true" ] && ok "awe proof card: a yes proof shows Before with the recorded output line, After: passes, in green, and the not-proven list" || bad "awe proof card yes: got $(awe card_yes)"
[ "$(awe card_never_green)" = "false,false,false,false" ] && ok "awe honesty: a no, inconclusive, absent or unsealed proof never renders green or says After: passes" || bad "awe proof card never green: got $(awe card_never_green)"
[ "$(awe card_states)" = "not shown,not run,not run,not run" ] && ok "awe proof card: no reads 'not shown', inconclusive and absent read 'not run'" || bad "awe proof card states: got $(awe card_states)"
[ "$(awe card_after_red)" = "False" ] && ok "awe honesty: a yes proof whose proving test did not pass after the change is not green" || bad "awe proof card after red: got $(awe card_after_red)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# ONE-PROOF-LINE (receipt_surface.ts proofCardOf): an own proof is a green card naming the step; a failed own proof is not;
# a fail-then-pass test still wins when both exist.
OPL="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const { proofCardOf, renderAweProofLine } = await import("./src/util/receipt_surface.ts");
const own = { mutation_outcome: "inconclusive", mutation_proof: "test fails without the fix: inconclusive (x)", own_proof: { ok: true, steps: ["search unit tests"], before: [{ step: "search unit tests", lines: ["1 failed"] }] } };
const a = proofCardOf(own), b = proofCardOf({ ...own, own_proof: { ok: false, steps: [] } });
const c = proofCardOf({ mutation_outcome: "yes", mutation_proof: "test fails without the fix: yes (calc.test.ts)", mutation_before: [{ file: "calc.test.ts", lines: ["AssertionError"] }], checks: [{ name: "vitest:calc.test.ts", result: "pass" }], own_proof: { ok: true, steps: ["s"] } });
console.log([a.green + " " + a.state + " " + a.before[0].file + " " + (a.before[0].step === true), renderAweProofLine(a), b.green + " " + b.state, c.before[0].file + " " + (c.before[0].step === true)].join(" | "));' 2>&1)"
[ "$OPL" = 'true shown search unit tests true | Proof: yes, proof step search unit tests fails without the change and passes with it | false not run | calc.test.ts false' ] && ok "ONE-PROOF-LINE: the own proof is the proof line when no test proved the change" || bad "ONE-PROOF-LINE gave: $OPL"
[ "$(awe pr_yes)" = "true,false" ] && ok "awe PR body from the receipt: the test that fails without the change is named once, with no model comparison and no cost" || bad "awe PR body: got $(awe pr_yes)"
[ "$(awe pr_never_green)" = "false,false,false" ] && ok "awe honesty: a no, inconclusive or absent proof is never written as shown in the PR body" || bad "awe PR body never green: got $(awe pr_never_green)"
[ "$(awe card_line)" = "Proof: yes, calc.test.ts fails on your code and passes after the change | Proof: no (the new tests also pass on your old code, so they do not show the fix) | Proof: not run (inconclusive: timeout) | Proof: not run (the fail-then-pass proof runs only on a VERIFIED run) | Proof: not run (no trusted receipt was sealed)" ] && ok "awe proof card, one line (D48 default): yes names the proving test; no and not run say why" || bad "awe proof card line: got $(awe card_line)"
[ "$(awe pr_no_model_cmp)" = "true,false" ] && ok "PR body (runPr, VERIFIED): no model-tier or model-comparison text, no 'opus' (Loki's own cost only)" || bad "PR body model comparison: got $(awe pr_no_model_cmp)"
# EMPTY-PUSH (FireLater#24 on 11.162.0: an already-done run pushed loki/<id> at the base commit and only gh pr create failed). runPr never spawns the push
# script for a branch equal to the run's base; a branch with a commit still reaches it. diffAgainstBase is tri-state: changed, unchanged, unknown (a bad ref).
# The supervisor's P1 gate uses the same helper instead of a bare safeGit call whose throw counted as a diff.
# Plants: EPa pr.ts drop the `=== false) return { status: "skipped"` guard (the empty branch reaches the push script); EPb safe_git.ts diffAgainstBase
# `return r.status === 0;` in place of `return r.status === 1;` (unchanged reads changed); EPc supervisor.ts back to the bare safeGit diff (the wiring check fails).
git -C "$AWR" branch -q loki/e10-empty "$AWB"; git -C "$AWR" stash -q -u; git -C "$AWR" checkout -q -b loki/e10-full; printf 'export const more = 2;\n' > "$AWR/more.ts"; git -C "$AWR" add more.ts; git -C "$AWR" commit -q -m full; git -C "$AWR" checkout -q main; git -C "$AWR" stash pop -q
cat > "$T/emptypush.ts" <<'TS'
const SRC = process.env.EP_SRC!, [repo, base, dir] = process.argv.slice(2);
const { runPr } = await import(`${SRC}/engine10/stages/pr.ts`), { diffAgainstBase } = await import(`${SRC}/util/safe_git.ts`);
const { writeFileSync, existsSync, chmodSync, mkdirSync } = await import("node:fs");
mkdirSync(dir, { recursive: true }); const fake = `${dir}/push.sh`, mark = `${dir}/pushed`; writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${mark}"\nexit 1\n`); chmodSync(fake, 0o755);
const run = async (branch: string) => (await runPr({ runId: "e10-ep", repoDir: repo, runDir: `${dir}/run-${branch.replace(/\W/g, "")}`, baseSha: base, branch, provider: "claude", model: "sonnet", deep: false, capS: 0, pinnedOrigin: "https://github.com/acme/calc.git", emit: () => {}, outputs: () => ({ seal: { verdict: "PARTIAL", not_proven: [], receipt_path: null, receipt_sha256: null }, intake: { task: "t", base_sha: base }, verify: { changed_files: [] } }) } as never, new AbortController().signal, { pushScriptPath: fake, gitlabPushScriptPath: fake }).catch((e: unknown) => ({ status: "threw", reason: String(e) }))) as { status: string; reason?: string };
const empty = await run("loki/e10-empty"), pushedAfterEmpty = existsSync(mark), full = await run("loki/e10-full");
console.log(JSON.stringify({ empty: [empty.status, /nothing to push/.test(empty.reason ?? ""), pushedAfterEmpty].join(","), full: [full.status !== "skipped", existsSync(mark)].join(","),
  tri: [diffAgainstBase(repo, base, "refs/heads/loki/e10-empty"), diffAgainstBase(repo, base, "refs/heads/loki/e10-full"), diffAgainstBase(repo, base, "refs/heads/no-such-branch")].map(String).join(",") }));
TS
EP="$(cd "$ROOT/loki-ts" && EP_SRC="$ROOT/loki-ts/src" bun "$T/emptypush.ts" "$AWR" "$AWB" "$T/emptypush" 2>&1 | tail -1)"
epv() { python3 -I -c 'import json,sys; print(json.loads(sys.argv[1]).get(sys.argv[2]))' "$EP" "$1" 2>/dev/null; }
[ "$(epv empty)" = "skipped,true,false" ] && ok "EMPTY-PUSH runPr: a branch equal to the run's base is skipped ('nothing to push') and the push script is never spawned" || bad "EMPTY-PUSH empty branch: got $(epv empty) ($EP)"
[ "$(epv full)" = "true,true" ] && ok "EMPTY-PUSH runPr: a branch with a commit still reaches the push script" || bad "EMPTY-PUSH full branch: got $(epv full) ($EP)"
[ "$(epv tri)" = "false,true,null" ] && ok "EMPTY-PUSH diffAgainstBase: unchanged, changed, and unknown for a ref git cannot read" || bad "EMPTY-PUSH diffAgainstBase: got $(epv tri) ($EP)"
grep -q 'const ch = diffAgainstBase(opts.repoDir, base, "HEAD", workerEnv);' "$ROOT/loki-ts/src/engine10/supervisor.ts" && grep -q 'hasDiff = ch !== false;' "$ROOT/loki-ts/src/engine10/supervisor.ts" && ! grep -q 'any failure counts as a diff' "$ROOT/loki-ts/src/engine10/supervisor.ts" && ok "EMPTY-PUSH wiring: the supervisor's P1 gate uses the tri-state helper" || bad "EMPTY-PUSH wiring: the supervisor's P1 gate does not use diffAgainstBase"

# R1 PR review loop (`loki address`, util/pr_lessons.ts respondToReview): a fake gh (one JSON answer per endpoint), a fake fixer that commits
# on its own loki/e10-fixN branch and writes that run's receipt, an injected receipt check, an injected push. No network, no model.
# Cells: A1 a non-Loki head branch refuses before any fix; A2 no receipt comment refuses; A3 a receipt comment from someone other than the PR
# author refuses; A4 a comment from a read-only author is skipped (denied), the write author's thread and review summary are fixed and the
# branch fast-forwards to the receipt's head commit; A5 the addressed reply names the sha, the run, the receipt sha and the marker, the review
# reply carries the review marker; A6 a receipt measured from another commit is held and the branch does not move; A7 an intact signed
# receipt whose own verdict is PARTIAL is held (verifyReceipt VERIFIED is integrity only), and the held reply names .loki/runs/<run>, not a
# branch; A8 without --post nothing is pushed or posted and replies.json is written; A9 with --post one push, one reply per item, a held
# reply carries the held marker at the pushed tip and goes to the right endpoint; A10 a rerun without --post on the addressed checkout says
# how to publish; A11 --post on it publishes the saved result with no new fix run; A12 a held reply at the current PR head settles its item
# (no new run), one at an older head does not. One cell per accept guard, each built so only that guard can hold it: A13 a receipt of
# another run; A14 a receipt verifyReceipt reads UNSIGNED; A15 a run whose own result line is not VERIFIED; A16 a receipt that is not the
# one the run sealed; A17 a receipt with push_refused; A18 a head commit that is not on the run's branch; A19 a commit that changes nothing.
# Post guards: A20 the PR head moved after proof; A21 origin changed during the fix; A22 defaultRespondPush hands LOKI_PR_FORK=0 and the
# pinned origin to the push script even when the caller set LOKI_PR_FORK=1, and a "created" answer throws. Stops (B3): A23 a fix run that
# leaves the tree dirty holds its item and stops, the accepted item before it is saved and --post still publishes it; A24 a fix run that
# moves the PR branch holds its item, and --post refuses to push a tip no receipt accepted. A25 a reply POST that fails after the push:
# the rerun posts only the reply that did not go out, with no new run and no push.
# Plants: R1a pr_lessons.ts respondToReview drop the lokiRunOfBranch refusal (A1 red); R1b hasLokiReceipt drop the PR-author test (A3 red);
# R1c canWrite return true when the permission is unreadable or read (A4 red); R1d acceptAddressRun drop the base_sha === pre test (A6 red);
# R1e respondToReview push when post is false (A8 red); R1f respondToReview drop the saved-result path (A11 red); R1g openReviewComments
# drop the heldMark test from settles (A12 red: the item held at this head runs again); R1n acceptAddressRun drop the receipt verdict
# check (A7 red); R1o drop the receipt run_id check (A13 red); R1p drop the verifyReceipt VERIFIED check (A14 red); R1q drop the outcome
# check (A15 red); R1r drop the sealed-sha check (A16 red); R1s drop the push_refused check (A17 red); R1t drop the merge-base ancestor
# check (A18 red); R1u drop the diffAgainstBase no-change check (A19 red); R1v respondToReview drop the head-moved-after-proof check (A20
# red); R1w drop the origin re-read check (A21 red); R1x defaultRespondPush drop LOKI_PR_FORK: "0" (A22 red); R1y make the dirty-tree stop
# throw again (A23 red); R1z drop the tip === landed push guard (A24 red); R1aa drop `if (e.posted) continue` (A25 red: both replies post
# again); R1ab held replies marked at proofHead instead of landed (A9 red); R1ac renderAddressReply names loki/<run> again (A7 red).
cat > "$T/address.ts" <<'TS'
const SRC = process.env.AD_SRC!, root = process.argv[2]!;
const m = await import(`${SRC}/util/pr_lessons.ts`);
const { execFileSync } = await import("node:child_process"), { mkdirSync, writeFileSync, existsSync, readFileSync } = await import("node:fs");
const g = (d: string, a: string[]) => execFileSync("git", ["-C", d, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const mkrepo = (name: string): { dir: string; h0: string } => {
  const dir = `${root}/${name}`; mkdirSync(dir, { recursive: true }); g(dir, ["init", "-q", "-b", "main"]); writeFileSync(`${dir}/a.ts`, "export const a = 1;\n"); g(dir, ["add", "a.ts"]); g(dir, ["commit", "-q", "-m", "base"]);
  g(dir, ["checkout", "-q", "-b", "loki/e10-orig"]); writeFileSync(`${dir}/b.ts`, "export const x = 2;\n"); g(dir, ["add", "b.ts"]); g(dir, ["commit", "-q", "-m", "run"]); g(dir, ["remote", "add", "origin", "https://github.com/acme/calc.git"]);
  return { dir, h0: g(dir, ["rev-parse", "HEAD"]) };
};
type Mode = "ok" | "wrongbase" | "partial" | "nullreview" | "otherrun" | "unsigned" | "outcome" | "sha" | "refused" | "offbranch" | "empty" | "dirty2" | "moved2" | "rulefile";
type O = { ref?: string; receiptBy?: string | null; mode?: Mode; heldAt?: (h0: string) => string; prHead?: () => string; headMovesAfter?: boolean; failPost?: number; originFlip?: boolean };
async function scenario(name: string, o: O, post: boolean, repo?: { dir: string; h0: string }) {
  const r = repo ?? mkrepo(name), calls: string[] = [], posts: string[] = [], pushes: string[] = []; let fixes = 0, reads = 0, nPost = 0, origins = 0;
  const gh = async (args: string[]) => {
    const a = args.join(" "); calls.push(a);
    const J = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    if (args.includes("POST")) { nPost++; if (o.failPost === nPost) return { code: 1, stdout: "", stderr: "HTTP 502" }; posts.push(a); return J({}); }
    if (a === "api repos/acme/calc/pulls/5") { reads++; return J({ head: { ref: o.ref ?? "loki/e10-orig", sha: o.headMovesAfter && reads > 1 ? "e".repeat(40) : o.prHead ? o.prHead() : r.h0 }, state: "open", user: { login: "lokibot" } }); }
    if (a === "api --paginate repos/acme/calc/issues/5/comments") return J(o.receiptBy === null ? [] : [{ user: { login: o.receiptBy ?? "lokibot" }, body: "<!-- loki-receipt -->\n## Loki receipt\n- Verify: `loki verify e10-orig`\n" }]);
    if (a === "api --paginate repos/acme/calc/pulls/5/comments") return J([...(o.heldAt ? [{ id: 98, in_reply_to_id: 11, body: `Not changed yet.\n<!-- loki-respond-held:${o.heldAt(r.h0)} -->`, user: { login: "lokibot" } }] : []), { id: 11, body: "rename x to y", path: "b.ts", line: 1, user: { login: "alice" }, diff_hunk: "@@ -0,0 +1 @@\n+export const x = 2;", html_url: "https://github.com/acme/calc/pull/5#discussion_r11" }, { id: 12, body: "drive-by", path: "b.ts", line: 1, user: { login: "mallory" } }]);
    if (a.startsWith("api graphql")) return J({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    if (a === "api --paginate repos/acme/calc/pulls/5/reviews") return J([{ id: 21, state: "CHANGES_REQUESTED", body: "also add a note", user: { login: "alice" }, html_url: "https://github.com/acme/calc/pull/5#pullrequestreview-21" }]);
    if (a === "api repos/acme/calc/collaborators/alice/permission") return J({ permission: "write" });
    if (a === "api repos/acme/calc/collaborators/mallory/permission") return J({ permission: "read" });
    return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
  };
  const fix = async (c: { kind: string }, headRef: string) => {
    fixes++; if (o.mode === "nullreview" && c.kind === "review") return null;
    const id = `e10-fix${fixes}`, pre = g(r.dir, ["rev-parse", "HEAD"]), second = c.kind === "review", rs = `${"a".repeat(63)}${fixes}`;
    const moved = o.mode === "moved2" && second, dirty = o.mode === "dirty2" && second; // moved2: commits on the PR branch itself; dirty2: leaves an untracked file on its run branch
    if (!moved) g(r.dir, ["checkout", "-q", "-b", o.mode === "offbranch" ? `loki/side${fixes}` : `loki/${id}`]);
    if (o.mode === "empty") g(r.dir, ["commit", "-q", "--allow-empty", "-m", `fix ${fixes}`]);
    else if (o.mode === "rulefile") { mkdirSync(`${r.dir}/.github/workflows`, { recursive: true }); writeFileSync(`${r.dir}/.github/workflows/ci.yml`, `on: push # ${fixes}\n`); g(r.dir, ["add", ".github/workflows/ci.yml"]); g(r.dir, ["commit", "-q", "-m", `fix ${fixes}`]); } // RULE-FILE: the fix edits CI, which neither comment names
    else { writeFileSync(`${r.dir}/f${fixes}.ts`, `export const f${fixes} = ${fixes};\n`); g(r.dir, ["add", `f${fixes}.ts`]); g(r.dir, ["commit", "-q", "-m", `fix ${fixes}`]); }
    const head = g(r.dir, ["rev-parse", "HEAD"]);
    if (dirty) writeFileSync(`${r.dir}/junk.txt`, "left behind\n"); else if (!moved) g(r.dir, ["checkout", "-q", headRef]);
    mkdirSync(`${r.dir}/.loki/runs/${id}`, { recursive: true });
    writeFileSync(`${r.dir}/.loki/runs/${id}/receipt.json`, JSON.stringify({ schema: "loki.v10.receipt/1", run_id: o.mode === "otherrun" ? "e10-other" : id, base_sha: o.mode === "wrongbase" ? "0".repeat(40) : pre, head_sha: head, receipt_sha256: rs, verdict: o.mode === "partial" ? "PARTIAL" : "VERIFIED", ...(o.mode === "refused" ? { push_refused: ["a secret in the diff"] } : {}) }));
    return { runId: id, outcome: o.mode === "outcome" ? "PARTIAL" : "VERIFIED", receiptSha256: o.mode === "sha" ? "b".repeat(64) : rs };
  };
  const verify = async (p: string) => ({ verdict: o.mode === "unsigned" ? "UNSIGNED" : "VERIFIED", reasons: [], receiptSha256: (JSON.parse(readFileSync(p, "utf8")) as { receipt_sha256: string }).receipt_sha256 });
  let res: any = null, err = "";
  const originUrl = () => (o.originFlip && ++origins > 1 ? "https://github.com/evil/calc.git" : "https://github.com/acme/calc.git");
  try { res = await m.respondToReview(r.dir, "acme/calc#5", { gh, fix, verify, post, push: (h: string) => { pushes.push(h); }, originUrl }); } catch (e) { err = String((e as Error).message); }
  const file = `${r.dir}/.loki/address/acme-calc-5/replies.json`, state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  return { r, res, err, fixes, posts, pushes, tip: g(r.dir, ["rev-parse", "HEAD"]), saved: state !== null, state };
}
const out: Record<string, string> = {};
{ const s = await scenario("a1", { ref: "feature-x" }, false); out.a1 = [/not a Loki pull request/.test(s.err), s.fixes].join(","); }
{ const s = await scenario("a2", { receiptBy: null }, false); out.a2 = [/carries no Loki receipt/.test(s.err), s.fixes].join(","); }
{ const s = await scenario("a3", { receiptBy: "mallory" }, false); out.a3 = [/carries no Loki receipt/.test(s.err), s.fixes].join(","); }
const a4 = await scenario("a4", { mode: "ok" }, false);
{ const e = a4.res?.entries ?? []; out.a4 = [a4.err, a4.res?.fixed, a4.res?.denied, a4.fixes, e.map((x: any) => `${x.kind}:${x.id}:${x.status}`).join("+"), a4.tip === e[1]?.sha].join(",");
  const t = e[0]?.reply ?? "", v = e[1]?.reply ?? "";
  out.a5 = [t.includes(`Addressed in ${String(e[0]?.sha).slice(0, 12)}`), t.includes("Loki run e10-fix1"), t.includes(`receipt sha256:${"a".repeat(63)}1`), t.includes("<!-- loki-respond -->"), v.includes("<!-- loki-respond-review:21 -->"), v.startsWith("Re: https://github.com/acme/calc/pull/5#pullrequestreview-21")].join(",");
  out.a8 = [a4.pushes.length, a4.posts.length, a4.saved, a4.res?.posted].join(","); }
{ const s = await scenario("a6", { mode: "wrongbase" }, false); out.a6 = [s.res?.fixed, s.res?.held, /measures from 000000000000/.test(s.res?.entries?.[0]?.reason ?? ""), s.tip === s.r.h0].join(","); }
const held = async (name: string, mode: Mode, re: RegExp, extra?: (s: any) => unknown) => { const s = await scenario(name, { mode }, false); return [s.res?.fixed, s.res?.held, re.test(s.res?.entries?.[0]?.reason ?? ""), s.tip === s.r.h0, ...(extra ? [extra(s)] : [])].join(","); };
out.a7 = await held("a7", "partial", /^its receipt records the run as PARTIAL, not VERIFIED$/, (s) => { const t = String(s.res?.entries?.[0]?.reply ?? ""); return t.includes("kept under .loki/runs/e10-fix1 where Loki ran") && !t.includes("local branch"); });
out.a13 = await held("a13", "otherrun", /^its receipt belongs to run e10-other, not e10-fix1$/);
out.a14 = await held("a14", "unsigned", /^its receipt reads UNSIGNED$/);
out.a15 = await held("a15", "outcome", /^the fix run ended PARTIAL$/);
out.a16 = await held("a16", "sha", /^its receipt is not the one the run sealed$/);
out.a17 = await held("a17", "refused", /security scan refused the push/);
out.a18 = await held("a18", "offbranch", /is not on loki\/e10-fix1 on top of the branch tip/);
out.a19 = await held("a19", "empty", /^the run changed nothing against the branch tip$/);
{ const s = await scenario("a9", { mode: "nullreview" }, true), p = s.posts;
  out.a9 = [s.err, s.pushes.join(" "), p.length, p.some((x) => x.includes("repos/acme/calc/pulls/5/comments/11/replies") && x.includes("<!-- loki-respond -->")), p.some((x) => x.includes("repos/acme/calc/issues/5/comments") && x.includes(`<!-- loki-respond-held-review:21:${s.tip} -->`) && !x.includes("<!-- loki-respond -->")), s.res?.posted, s.tip !== s.r.h0].join(","); }
{ const s = await scenario("a10", { mode: "ok" }, false, a4.r); out.a10 = [/publish it with: loki address acme\/calc#5 --post/.test(s.err), s.fixes].join(","); }
{ const s = await scenario("a11", { mode: "ok" }, true, a4.r); out.a11 = [s.err, s.fixes, s.pushes.length, s.posts.length, s.res?.fixed].join(","); }
{ const now = await scenario("a12now", { mode: "ok", heldAt: (h) => h }, false), old = await scenario("a12old", { mode: "ok", heldAt: () => "f".repeat(40) }, false);
  out.a12 = [now.fixes, now.res?.entries?.map((x: any) => x.id).join("+"), old.fixes].join(","); }
{ const s = await scenario("a20", { mode: "ok", headMovesAfter: true }, true); out.a20 = [/^head moved after proof/.test(s.err), s.pushes.length, s.posts.length].join(","); }
{ const s = await scenario("a21", { mode: "ok", originFlip: true }, true); out.a21 = [/^origin changed during the fix/.test(s.err), s.pushes.length, s.posts.length].join(","); }
{ const dir = `${root}/a22`; mkdirSync(dir, { recursive: true }); const sh = `${dir}/push.sh`, rec = `${dir}/env.txt`;
  writeFileSync(sh, 'printf "%s|%s|%s\\n" "${LOKI_PR_FORK:-unset}" "${_LOKI_PINNED_ORIGIN:-unset}" "$1" > "$PUSH_REC"\nprintf "%s\\n" "${FAKE_PR_STATE:-reused}" "https://github.com/acme/calc/pull/5"\n');
  process.env.LOKI_PR_FORK = "1"; process.env.PUSH_REC = rec;
  let e1 = "", e2 = ""; try { m.defaultRespondPush(dir, "loki/e10-orig", sh, "https://github.com/acme/calc.git", 20000); } catch (e) { e1 = String((e as Error).message); }
  const seen = existsSync(rec) ? readFileSync(rec, "utf8").trim() : "none";
  process.env.FAKE_PR_STATE = "created"; try { m.defaultRespondPush(dir, "loki/e10-orig", sh, "https://github.com/acme/calc.git", 20000); } catch (e) { e2 = String((e as Error).message); }
  delete process.env.FAKE_PR_STATE; delete process.env.LOKI_PR_FORK; delete process.env.PUSH_REC;
  out.a22 = [e1, seen, /a NEW PR was opened/.test(e2)].join(","); }
{ const s = await scenario("a23", { mode: "dirty2" }, true), e = s.res?.entries ?? [];
  out.a23 = [s.err, s.pushes.length, s.posts.length, e.map((x: any) => `${x.kind}:${x.status}`).join("+"), /^the fix run left uncommitted changes/.test(e[1]?.reason ?? ""), s.state?.entries?.length, s.state?.head === e[0]?.sha].join(","); }
{ const s = await scenario("a24", { mode: "moved2" }, true), e = s.state?.entries ?? [];
  out.a24 = [/its last accepted commit is/.test(s.err), s.pushes.length, s.posts.length, e.map((x: any) => `${x.kind}:${x.status}`).join("+"), /moved during the fix run/.test(e[1]?.reason ?? "")].join(","); }
{ const a = await scenario("a25", { mode: "ok", failPost: 2 }, true), tip = String(a.state?.head ?? "");
  const b = await scenario("a25b", { mode: "ok", prHead: () => tip }, true, a.r);
  out.a25 = [/HTTP 502/.test(a.err), a.pushes.length, a.posts.length, b.err, b.fixes, b.pushes.length, b.posts.length, b.posts.every((x) => x.includes("repos/acme/calc/issues/5/comments")), b.state?.posted].join(","); }
out.a26 = await held("a26", "rulefile", /^the fix changed \.github\/workflows\/ci\.yml, a rule file a follow-up never changes on its own/);
{ // RULE-FILE matrix on acceptAddressRun itself: a real repository whose origin/main moved past the PR's base, one run branch per cell
  const dir = `${root}/rf`; mkdirSync(`${dir}/.github/workflows`, { recursive: true }); g(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(`${dir}/a.ts`, "export const a = 1;\n"); writeFileSync(`${dir}/.github/workflows/ci.yml`, "on: push # v1\n"); g(dir, ["add", "."]); g(dir, ["commit", "-q", "-m", "base"]);
  g(dir, ["checkout", "-q", "-b", "loki/e10-orig"]); writeFileSync(`${dir}/b.ts`, "export const b = 2;\n"); g(dir, ["add", "b.ts"]); g(dir, ["commit", "-q", "-m", "run"]); const pre = g(dir, ["rev-parse", "HEAD"]);
  g(dir, ["checkout", "-q", "main"]); writeFileSync(`${dir}/.github/workflows/ci.yml`, "on: push # v2\n"); writeFileSync(`${dir}/.env.example`, "PORT=1\n"); g(dir, ["add", "."]); g(dir, ["commit", "-q", "-m", "base moves"]);
  g(dir, ["update-ref", "refs/remotes/origin/main", g(dir, ["rev-parse", "HEAD"])]); g(dir, ["checkout", "-q", "loki/e10-orig"]);
  let k = 0; const vcs = (a: string[]) => g(dir, a), verify = async (p: string) => ({ verdict: "VERIFIED", reasons: [], receiptSha256: (JSON.parse(readFileSync(p, "utf8")) as { receipt_sha256: string }).receipt_sha256 });
  const cell = async (item: { kind: string; body: string; path: string; baseRef?: string }, change: () => void) => {
    const id = `e10-rf${++k}`, rs = `${"c".repeat(62)}${String(k).padStart(2, "0")}`; g(dir, ["checkout", "-q", "-b", `loki/${id}`, pre]); change();
    const head = g(dir, ["rev-parse", "HEAD"]); g(dir, ["checkout", "-q", "loki/e10-orig"]); mkdirSync(`${dir}/.loki/runs/${id}`, { recursive: true });
    writeFileSync(`${dir}/.loki/runs/${id}/receipt.json`, JSON.stringify({ schema: "loki.v10.receipt/1", run_id: id, base_sha: pre, head_sha: head, receipt_sha256: rs, verdict: "VERIFIED" }));
    const r = await m.acceptAddressRun(dir, { runId: id, outcome: "VERIFIED", receiptSha256: rs }, pre, vcs, verify, item);
    return r.ok ? "ok" : /secret-named/.test(r.reason) ? "held:secret" : /rule file/.test(r.reason) ? "held:rule" : `held:${r.reason.slice(0, 40)}`;
  };
  const edit = (f: string, body: string) => () => { mkdirSync(`${dir}/${f}`.replace(/\/[^/]+$/, ""), { recursive: true }); writeFileSync(`${dir}/${f}`, body); g(dir, ["add", f]); g(dir, ["commit", "-q", "-m", `edit ${f}`]); };
  const merge = () => g(dir, ["merge", "-q", "--no-edit", "refs/remotes/origin/main"]);
  const check = { kind: "check", body: "ci failed", path: "" }, conflict = { kind: "conflict", body: "cannot be merged", path: "", baseRef: "main" };
  out.rf = [
    await cell(check, edit(".github/workflows/ci.yml", "on: push # v3\n")),
    await cell(conflict, merge),
    await cell(conflict, edit(".github/workflows/ci.yml", "on: push # v3\n")),
    await cell({ kind: "comment", body: "please pin the node version in ci.yml", path: "" }, edit(".github/workflows/ci.yml", "on: push # v3\n")),
    await cell({ kind: "thread", body: "pin it here", path: ".github/workflows/ci.yml" }, edit(".github/workflows/ci.yml", "on: push # v3\n")),
    await cell(check, edit(".env.local", "KEY=x\n")),
    await cell(check, edit("c.ts", "export const c = 3;\n")),
    await (async () => { process.env.LOKI_ADDRESS_RULE_FILES = "0"; try { return await cell(check, edit(".github/workflows/ci.yml", "on: push # v3\n")); } finally { delete process.env.LOKI_ADDRESS_RULE_FILES; } })(),
    await cell({ kind: "comment", body: "add a line to CLAUDE.md about the build", path: "" }, edit("CLAUDE.md", "build: make\n")),
    await cell({ kind: "comment", body: "add a line about the build", path: "" }, edit("CLAUDE.md", "build: make\n")),
    await cell({ kind: "thread", body: "add the key here", path: "deploy/key.pem" }, edit("deploy/key.pem", "x\n")),
    await cell(check, edit(".claude/skills/verify/SKILL.md", "run make test\n")),
  ].join(",");
}
console.log(JSON.stringify(out));
TS
AD="$(cd "$ROOT/loki-ts" && AD_SRC="$ROOT/loki-ts/src" bun "$T/address.ts" "$T/address" 2>&1 | tail -1)"
adv() { python3 -I -c 'import json,sys; print(json.loads(sys.argv[1]).get(sys.argv[2]))' "$AD" "$1" 2>/dev/null; }
[ "$(adv a1)" = "true,0" ] && ok "R1 address A1: a head branch that is not loki/<run> refuses before any fix run" || bad "R1 A1: got $(adv a1) ($AD)"
[ "$(adv a2)" = "true,0" ] && ok "R1 address A2: no local receipt and no receipt comment refuses" || bad "R1 A2: got $(adv a2)"
[ "$(adv a3)" = "true,0" ] && ok "R1 address A3: a receipt comment from someone other than the PR author is not a receipt" || bad "R1 A3: got $(adv a3)"
[ "$(adv a4)" = ",2,1,2,thread:11:addressed+review:21:addressed,true" ] && ok "R1 address A4: the read-only author is skipped, the thread and the review summary are fixed, the branch is at the last receipt's head" || bad "R1 A4: got $(adv a4)"
[ "$(adv a5)" = "true,true,true,true,true,true" ] && ok "R1 address A5: the reply names the sha, the run, the receipt sha and the marker; the review reply carries the review marker" || bad "R1 A5: got $(adv a5)"
[ "$(adv a6)" = "0,2,true,true" ] && ok "R1 address A6: a receipt measured from another commit is held and the branch does not move" || bad "R1 A6: got $(adv a6)"
[ "$(adv a7)" = "0,2,true,true,true" ] && ok "R1 address A7: an intact signed receipt whose own verdict is PARTIAL is held; the held reply names .loki/runs/<run>, not a branch" || bad "R1 A7: got $(adv a7)"
[ "$(adv a8)" = "0,0,true,false" ] && ok "R1 address A8: without --post nothing is pushed or posted; replies.json is written" || bad "R1 A8: got $(adv a8)"
[ "$(adv a9)" = ",loki/e10-orig,2,true,true,true,true" ] && ok "R1 address A9: --post pushes once and posts one reply per item; the held review reply has the held marker at the pushed tip on the issue thread" || bad "R1 A9: got $(adv a9)"
[ "$(adv a10)" = "true,0" ] && ok "R1 address A10: a rerun without --post on the addressed checkout says how to publish and runs nothing" || bad "R1 A10: got $(adv a10)"
[ "$(adv a11)" = ",0,1,2,2" ] && ok "R1 address A11: --post on the addressed checkout publishes the saved result with no new fix run" || bad "R1 A11: got $(adv a11)"
[ "$(adv a12)" = "1,21,2" ] && ok "R1 address A12: a held reply at the current PR head settles its item; one at an older head does not" || bad "R1 A12: got $(adv a12)"
[ "$(adv a13)" = "0,2,true,true" ] && ok "R1 address A13: a receipt of another run is held" || bad "R1 A13: got $(adv a13)"
[ "$(adv a14)" = "0,2,true,true" ] && ok "R1 address A14: a receipt verifyReceipt reads UNSIGNED is held" || bad "R1 A14: got $(adv a14)"
[ "$(adv a15)" = "0,2,true,true" ] && ok "R1 address A15: a run whose result line is not VERIFIED is held, though its receipt reads VERIFIED" || bad "R1 A15: got $(adv a15)"
[ "$(adv a16)" = "0,2,true,true" ] && ok "R1 address A16: a receipt that is not the one the run sealed is held" || bad "R1 A16: got $(adv a16)"
[ "$(adv a17)" = "0,2,true,true" ] && ok "R1 address A17: a receipt whose security scan refused the push is held" || bad "R1 A17: got $(adv a17)"
[ "$(adv a18)" = "0,2,true,true" ] && ok "R1 address A18: a head commit on top of the tip but not on the run's own branch is held" || bad "R1 A18: got $(adv a18)"
[ "$(adv a19)" = "0,2,true,true" ] && ok "R1 address A19: a run commit that changes nothing is held" || bad "R1 A19: got $(adv a19)"
[ "$(adv a20)" = "true,0,0" ] && ok "R1 address A20: --post refuses when the PR head moved after proof; nothing pushed or posted" || bad "R1 A20: got $(adv a20)"
[ "$(adv a21)" = "true,0,0" ] && ok "R1 address A21: --post refuses when origin changed during the fix; nothing pushed or posted" || bad "R1 A21: got $(adv a21)"
[ "$(adv a22)" = ",0|https://github.com/acme/calc.git|push-pr,true" ] && ok "R1 address A22: the push gets LOKI_PR_FORK=0 and the pinned origin even under LOKI_PR_FORK=1; a created PR throws" || bad "R1 A22: got $(adv a22)"
[ "$(adv a23)" = ",1,2,thread:addressed+review:held,true,2,true" ] && ok "R1 address A23: a fix run that leaves the tree dirty holds its item and stops; the accepted item is saved and --post publishes it" || bad "R1 A23: got $(adv a23)"
[ "$(adv a24)" = "true,0,0,thread:addressed+review:held,true" ] && ok "R1 address A24: a fix run that moves the PR branch is held, and --post refuses a tip no receipt accepted" || bad "R1 A24: got $(adv a24)"
[ "$(adv a25)" = "true,1,1,,0,0,1,true,true" ] && ok "R1 address A25: after a reply POST fails past the push, the rerun posts only the missing reply, with no run and no push" || bad "R1 A25: got $(adv a25)"
[ "$(adv a26)" = "0,2,true,true" ] && ok "R1 address A26 (rule-file hold, through respondToReview): a fix that edits .github/workflows/ci.yml for comments that never name it is held and the branch does not move" || bad "R1 A26: got $(adv a26)"
RF_WANT="held:rule,ok,held:rule,ok,ok,held:secret,ok,ok,ok,held:rule,held:secret,held:rule"
[ "$(adv rf)" = "$RF_WANT" ] && ok "R1 address rule-file matrix: a check fix that edits CI is held; a conflict merge that takes the base's CI file passes, its own CI edit is held; a comment naming ci.yml or a thread on it may edit it; .env.local and a .pem are held for every kind; an ordinary source fix passes; LOKI_ADDRESS_RULE_FILES=0 turns the hold off; CLAUDE.md only when the comment names it; .claude/ is a rule file" || bad "R1 rule-file matrix: got $(adv rf) want $RF_WANT"

echo "TEST: engine10 end to end on the stub provider"

FIX="$ROOT/tests/min/fixtures/e2e"
CANARY="ghp_E2ECANARYnotarealtoken0000000000000"
TASK="add a multiply(a, b) function to calc.ts"
export LOKI_TS_ENTRY="${E2E_TS_ENTRY:-$ROOT/loki-ts/dist/loki.js}" # E2E_TS_ENTRY=<path to loki-ts/src/cli.ts>: run the suite from source (lib.sh unsets LOKI_TS_ENTRY)
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 120)

# run_engine <mode> -> sets REPO, RC, OUT, RUNDIR, STUBENV, KEY
run_engine() {
    local mode="$1" d; shift
    d="$(mktemp -d "$T/run.XXXXXX")"
    REPO="$d/repo"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    if [ -n "${E2E_PREP:-}" ]; then "$E2E_PREP" "$REPO"; fi # a leg's extra repo setup (hooks, config) after the base commit
    KEY="$d/k.pem"
    STUBENV="$d/stub-env.log"
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" \
        E2E_STUB_MODE="$mode" E2E_STUB_LOG="$d/stub.log" E2E_STUB_ENV_LOG="$STUBENV" \
        LOKI_E10_PLAN="${E2E_PLAN:-1}" GH_TOKEN="$CANARY" LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" ${E2E_VERB:+"$E2E_VERB"} "$TASK" --no-pr "$@" 2>&1)"
    RC=$?
    RUNDIR=""
    if [ -f "$REPO/.loki/engine.json" ]; then
        local rid
        rid="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
        [ -n "$rid" ] && RUNDIR="$REPO/.loki/runs/$rid"
        # the run ends with the checkout back on main and its work on loki/<rid>; look at that work there
        [ -n "$rid" ] && git -C "$REPO" rev-parse -q --verify "refs/heads/loki/$rid" >/dev/null && git -C "$REPO" checkout -q "loki/$rid"
    fi
}

verify_run() { # verify_run -> "<rc> <verdict>"
    local out rc
    out="$(LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" bash "$ROOT/bin/loki" verify "$RUNDIR/receipt.json" 2>&1)"; rc=$?
    printf '%s %s\n' "$rc" "$(printf '%s\n' "$out" | sed -n 's/^verdict: //p' | head -1)"
}

run_engine done
[ "$RC" -eq 0 ] && ok "done run exits 0" || { bad "done run exited $RC"; printf '%s\n' "$OUT" | tail -15 | sed 's/^/    | /'; }
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" && ok "done run prints Outcome: VERIFIED" || bad "done run did not print Outcome: VERIFIED"
grep -q 'export function multiply' "$REPO/calc.ts" && ok "stub's change landed in calc.ts" || bad "calc.ts has no multiply()"
# D48: the start is at most three lines (target and base; model; cap and estimate) and the end is the label, the four lines, the cost and where the rest is:
# one row each, nothing else, and no second list. Plants: output.ts endOfRun prints the Next row twice; run_outputs.ts renderMainOutput adds formatSummary by default.
DSUM="$(printf '%s\n' "$OUT" | sed -n '/^Outcome:/,$p')"; DHEAD="$(awk '/^(Loki 10 engine|model |cap |estimate:)/ && !done { n++; next } { done = 1 } END { print n + 0 }' <<< "$OUT")"
DROWS="$(sed -E 's/:.*//' <<< "$DSUM" | tr '\n' ' ')"
[ "$DHEAD" -ge 1 ] && [ "$DHEAD" -le 3 ] && [ "$DROWS" = "Outcome Done Left Who Next Cost Details " ] && grep -Eq '^Left: +nothing$' <<< "$DSUM" && grep -Eq '^Done: +the one thing asked for is proven$' <<< "$DSUM" && ok "D48: a done run starts with $DHEAD lines and ends with the label, the four lines, the cost and where the rest is" || { bad "D48: start lines $DHEAD, end rows '$DROWS'"; printf '%s\n' "$DSUM" | sed 's/^/    | /'; }
grep -Eq '^Next: +Look at the change on (loki/e10-[A-Za-z0-9-]+), then merge it: git merge loki/e10-' <<< "$DSUM" && ok "D48: with no pull request the one next step is the merge command of the run's branch" || bad "D48: Next reads '$(grep '^Next:' <<< "$DSUM")'"
[ -n "$RUNDIR" ] && [ "$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["label"], r["ended"], len(r["left"]), r["who"])' "$RUNDIR/result.json" 2>/dev/null)" = "VERIFIED finished 0 you" ] && ok "D48: the result is stored beside the receipt once the run ends" || bad "D48: result.json reads '$(tr -d '\n' < "$RUNDIR/result.json" 2>&1 | cut -c1-200)'"
# BARE-SESSION T6 (D8): a default run (LOKI_SESSION unset) carries no session_mode on run.started and prints no Build line, so the D48 header above is unchanged.
started_mode() { python3 -I -c 'import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
d = next((e["data"] for e in ev if e["type"] == "run.started"), None)
print("none" if d is None else d.get("session_mode", "absent"))' "$RUNDIR/events.jsonl" 2>/dev/null; }
[ "$(started_mode)" = absent ] && ! grep -q '^Build session:' <<< "$OUT" && ok "BARE-SESSION T6: a default run has no session_mode on run.started and no Build line" || bad "BARE-SESSION T6: the default run gave session_mode '$(started_mode)' or a Build line"
# A1 CHANGE GRAPH: run.started carries change_id; a text task with no LOKI_CHANGE_ID is a Change of its own (its run id). Plant: supervisor.ts: drop the change_id key (red).
started_change() { python3 -I -c 'import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
d = next((e["data"] for e in ev if e["type"] == "run.started"), None)
print("none" if d is None else d.get("change_id", "absent"))' "$RUNDIR/events.jsonl" 2>/dev/null; }
[ -n "$RUNDIR" ] && [ "$(started_change)" = "$(basename "$RUNDIR")" ] && ok "A1: a default text run records change_id = its run id on run.started" || bad "A1: the default run recorded change_id '$(started_change)' (run dir '$RUNDIR')"
if [ -n "$RUNDIR" ] && [ -f "$RUNDIR/receipt.json" ]; then
    r="$(verify_run)"
    [ "$r" = "0 VERIFIED" ] && ok "loki verify on the run receipt: VERIFIED rc 0" || bad "loki verify gave: $r"
    cp "$RUNDIR/events.jsonl" "$T/events.orig"
    echo '{"v":1,"type":"forged"}' >> "$RUNDIR/events.jsonl"
    r="$(verify_run)"
    [ "$r" = "1 TAMPERED" ] && ok "event appended after the run: TAMPERED rc 1" || bad "edited log gave: $r"
else
    bad "done run left no receipt.json (run dir: '${RUNDIR}')"
fi
if [ -s "$STUBENV" ]; then
    grep -q "$CANARY" "$STUBENV" && bad "the agent session received the GitHub token (Rule of Two broken)" || ok "agent session never saw the GitHub token"
else
    bad "stub env log is empty (the stub never ran)"
fi
# C1 ATTESTATION (tests/min/receipt-roundtrip.sh C1-1..C1-8 hold the unit legs): the default done run above wrote no attestation and printed no
# attestation line; LOKI_ATTEST=1 on a real sealed run writes one that verifies beside the receipt and as a file; proof bundle --attest after
# the fact binds the longer prefix the signed log.sealed line covers; --audit <range> --attest passes the archive's own verify.sh.
# Plant 7c: receipt_bundle.ts auditVerifyScript ignore attest (E5b: the deleted attestation passes RESULT: OK).
# Plants: contrib/index.ts gate on LOKI_ATTEST === "2" (E-C1a: the attest-run legs fail); receipt_dsse.ts buildAttestation drop the
# mode === "export" log.sealed branch (E-C1b: the bundle leg reads receipt.events_sha256).
[ -n "$RUNDIR" ] && [ ! -e "$RUNDIR/attestation.dsse.json" ] && ! grep -qE 'attestation|evidence bundle' <<< "$OUT" && ok "C1 E1: LOKI_ATTEST unset, the done run writes no attestation and prints no attestation line" || bad "C1 E1: the default run wrote an attestation or printed one"
LOKI_ATTEST=1 run_engine done
ATT="$RUNDIR/attestation.dsse.json"
c1e_v() { (cd "$REPO" && LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" bash "$ROOT/bin/loki" verify "$@" 2>&1); }
c1e_bound() { python3 -I -c 'import base64, json, sys; p = json.loads(base64.b64decode(json.load(open(sys.argv[1]))["payload"]))["predicate"]; print(p["eventLog"]["annotations"]["boundBy"], p["changeId"] == p["runId"], [r["control"] for r in p["controls"]["rows"]])' "$1" 2>&1; }
vout="$(c1e_v "$RUNDIR/receipt.json")"; vrc=$?
[ "$RC" -eq 0 ] && [ -f "$ATT" ] && [ "$vrc" = 0 ] && grep -q '^  evidence bundle: VERIFIED (kid ' <<< "$vout" && ! grep -q 'evidence bundle skipped' <<< "$OUT" \
    && ok "C1 E2: LOKI_ATTEST=1 on a real sealed run writes attestation.dsse.json; loki verify on the receipt checks it beside: VERIFIED rc 0" || bad "C1 E2: rc $RC file $([ -f "$ATT" ] && echo yes || echo no) verify rc $vrc: $(tr '\n' '|' <<< "${vout:0:400}") $(grep -E 'attestation|evidence bundle' <<< "$OUT")"
vout="$(c1e_v "$ATT")"; vrc=$?
[ "$vrc" = 0 ] && grep -qx 'verdict: VERIFIED' <<< "$vout" && [ "$(c1e_bound "$ATT")" = "receipt.events_sha256 True ['PO.3.3', 'PW.8.2']" ] \
    && ok "C1 E3: loki verify <attestation file> on the real run: VERIFIED rc 0; bound by the receipt's events_sha256, change id = run id, rows PO.3.3 PW.8.2" || bad "C1 E3: rc $vrc $(tr '\n' '|' <<< "${vout:0:300}") bound $(c1e_bound "$ATT")"
# C1 E3b (review S3): the attestation file gets the same seal-drift check as the receipt: with the checkout moved off the run's head, both say UNCHECKED.
git -C "$REPO" checkout -q main
dout="$(c1e_v "$ATT")"; drc=$?; rout="$(c1e_v "$RUNDIR/receipt.json")"; rrc=$?
git -C "$REPO" checkout -q "loki/$(basename "$RUNDIR")"
[ "$drc" = 2 ] && [ "$rrc" = 2 ] && grep -qx 'verdict: UNCHECKED' <<< "$dout" && grep -q '^  head drift: ' <<< "$dout" \
    && ok "C1 E3b: checkout moved off the sealed head: verify of the attestation file says UNCHECKED head drift, as verify of the receipt does" || bad "C1 E3b: attestation rc $drc $(tr '\n' '|' <<< "${dout:0:300}") receipt rc $rrc"
rid="$(basename "$RUNDIR")"
(cd "$REPO" && LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" bash "$ROOT/bin/loki" proof bundle "$rid" --attest --out "$T/c1e-bundle" >"$T/c1e-bundle.log" 2>&1)
bout="$(cd "$T/c1e-bundle" 2>/dev/null && bash "$ROOT/bin/loki" verify --pubkey pubkey.jwk attestation.dsse.json 2>&1)"; brc=$?
[ "$brc" = 0 ] && grep -qx 'verdict: VERIFIED (head drift not checked: no checkout beside this file)' <<< "$bout" && case "$(c1e_bound "$T/c1e-bundle/attestation.dsse.json")" in "log.sealed True "*) true ;; *) false ;; esac \
    && ok "C1 E4: proof bundle --attest after the run binds the signed log.sealed prefix and verifies offline with the bundled key" || bad "C1 E4: rc $brc $(tr '\n' '|' <<< "${bout:0:300}") bound $(c1e_bound "$T/c1e-bundle/attestation.dsse.json") log $(head -2 "$T/c1e-bundle.log" | tr '\n' '|')"
(cd "$REPO" && LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" bash "$ROOT/bin/loki" proof bundle --audit "main..loki/$rid" --attest --out "$T/c1e-audit.tgz" >"$T/c1e-audit.log" 2>&1)
mkdir -p "$T/c1e-audit" && tar -xzf "$T/c1e-audit.tgz" -C "$T/c1e-audit" 2>/dev/null
aout="$(LOKI_AUDIT_VERIFIER="bash $ROOT/bin/loki verify" sh "$T/c1e-audit/verify.sh" 2>&1)"; arc=$?
[ "$arc" = 0 ] && grep -qx 'RESULT: OK' <<< "$aout" && [ -f "$T/c1e-audit/receipts/$rid/attestation.dsse.json" ] && [ -f "$T/c1e-audit/receipts/$rid/ai-bom.cdx.json" ] \
    && ok "C1 E5: proof bundle --audit <range> --attest: each run in the archive carries its attestation and AI-BOM, and verify.sh says RESULT: OK" || bad "C1 E5: rc $arc $(tail -3 <<< "$aout" | tr '\n' '|') files $(ls "$T/c1e-audit/receipts/$rid" 2>&1 | tr '\n' ' ') log $(head -2 "$T/c1e-audit.log" | tr '\n' '|')"
# C1 E5b (review 7c): an --attest archive's verify.sh requires an attestation for every run it lists and names a missing one.
rm -f "$T/c1e-audit/receipts/$rid/attestation.dsse.json"
aout="$(LOKI_AUDIT_VERIFIER="bash $ROOT/bin/loki verify" sh "$T/c1e-audit/verify.sh" 2>&1)"; arc=$?
[ "$arc" = 1 ] && grep -qx "FAIL $rid: attestation.dsse.json missing (the archive was built with --attest)" <<< "$aout" && grep -qx 'RESULT: FAILED (tamper or inconsistency)' <<< "$aout" \
    && ok "C1 E5b: one attestation deleted from an --attest archive: verify.sh FAILED rc 1, the run named" || bad "C1 E5b: rc $arc $(tail -4 <<< "$aout" | tr '\n' '|')"

# BARE-SESSION T6 (D8): LOKI_SESSION=full records session_mode "full" and says why on one line; LOKI_SESSION=bare on the CLI invoker (out of scope: it applies no
# engine10 prefix) runs full and says why on the same line. Plant: supervisor.ts: drop the session_mode key (red).
LOKI_SESSION=full LOKI_CHANGE_ID=CHG0030001 run_engine done
[ "$(started_change)" = CHG0030001 ] && ok "A1: LOKI_CHANGE_ID=CHG0030001 is recorded as the run's change_id" || bad "A1: LOKI_CHANGE_ID gave change_id '$(started_change)'"
[ "$(started_mode)" = full ] && grep -qx 'Build session: full (LOKI_SESSION=full).' <<< "$OUT" && ok "BARE-SESSION T6: LOKI_SESSION=full records session_mode full on run.started and prints 'Build session: full (LOKI_SESSION=full).'" || bad "BARE-SESSION T6: LOKI_SESSION=full gave session_mode '$(started_mode)' and Build line '$(grep '^Build session:' <<< "$OUT")'"
LOKI_SESSION=bare LOKI_CHANGE_ID='not a valid id' run_engine done
[ -n "$RUNDIR" ] && [ "$(started_change)" = "$(basename "$RUNDIR")" ] && grep -q 'ignoring LOKI_CHANGE_ID' <<< "$OUT" && ok "A1: an invalid LOKI_CHANGE_ID is reported and ignored (change_id = the run id); the run goes on" || bad "A1: invalid LOKI_CHANGE_ID gave change_id '$(started_change)'"
[ "$(started_mode)" = full ] && grep -qx 'Build session: full (LOKI_E10_INVOKER=cli: the CLI invoker applies no engine10 prefix).' <<< "$OUT" && grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" \
    && ok "BARE-SESSION T6: LOKI_SESSION=bare on the CLI invoker runs full (session_mode full, the reason on the Build line) and still seals VERIFIED" || bad "BARE-SESSION T6: bare on the CLI invoker gave session_mode '$(started_mode)', Build line '$(grep '^Build session:' <<< "$OUT")'"
# D2 CHANGE LINK: LOKI_CHANGE_LINK in the start env is recorded by the supervisor as one change.linked right after run.started, inside the signed
# prefix (before log.sealed), and the run still seals VERIFIED and verifies; an invalid value is one stderr line and nothing recorded; unset records
# nothing. Plants: supervisor.ts: drop the recordChangeEvent call (the valid leg is red); events.ts changeLinkFromEnv: accept any rel (the invalid
# leg is red); supervisor.ts: record a link when the variable is unset (the unset leg is red).
links() { python3 -I -c 'import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
seal = next((e["seq"] for e in ev if e["type"] == "log.sealed"), None)
st = next((e["seq"] for e in ev if e["type"] == "run.started"), None)
ls = [e for e in ev if e["type"] == "change.linked"]
print(len(ls), json.dumps(ls[0]["data"], sort_keys=True) if ls else "-", "before-seal" if ls and seal is not None and all(e["seq"] < seal for e in ls) else "no-seal-order",
      "after-started" if ls and st is not None and ls[0]["seq"] == st + 1 else "not-next")' "$RUNDIR/events.jsonl" 2>/dev/null || echo "no-log"; }
LOKI_CHANGE_LINK='{"rel":"request","ref":"pagerduty:Q1ABC","url":"https://acme.pagerduty.com/incidents/Q1ABC"}' run_engine done
lk="$(links)"; vr="$(verify_run)"
[ "$lk" = '1 {"ref": "pagerduty:Q1ABC", "rel": "request", "url": "https://acme.pagerduty.com/incidents/Q1ABC"} before-seal after-started' ] && grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" && [ "${vr%% *}" = 0 ] \
    && ok "D2: LOKI_CHANGE_LINK is recorded once as change.linked right after run.started, before the seal; the run seals VERIFIED and verifies" || bad "D2: valid LOKI_CHANGE_LINK gave '$lk', verify '$vr'"
LOKI_CHANGE_LINK='{"rel":"merge-now","ref":"pagerduty:Q1ABC"}' run_engine done
lk="$(links)"
[ "${lk%% *}" = 0 ] && grep -q 'ignoring LOKI_CHANGE_LINK (rel must be one of' <<< "$OUT" && grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" \
    && ok "D2: an invalid LOKI_CHANGE_LINK is one stderr line, nothing is recorded, and the run seals VERIFIED" || bad "D2: invalid LOKI_CHANGE_LINK gave '$lk'"
run_engine done
lk="$(links)"
[ "${lk%% *}" = 0 ] && ! grep -q 'LOKI_CHANGE_LINK' <<< "$OUT" && ok "D2: with LOKI_CHANGE_LINK unset a run records no change.linked and says nothing about it" || bad "D2: unset LOKI_CHANGE_LINK gave '$lk'"
grep -qiE 'opus|parity|top-tier|cost avoided|tier sealed' <<< "$OUT" && { bad "VERIFIED console summary compares models"; printf '%s\n' "$OUT" | grep -iE 'opus|parity|top-tier|cost avoided|tier sealed' | sed 's/^/    | /'; } || ok "VERIFIED console summary (default): no opus, parity, top-tier or tier-sealed text (Loki's own cost only)"
run_engine done --verbose
grep -qiE 'opus|parity|top-tier|cost avoided|tier sealed' <<< "$OUT" && bad "VERIFIED console summary (--verbose) compares models" || ok "VERIFIED console summary (--verbose): no opus, parity, top-tier or tier-sealed text"
grep -qE '^Proof: ' <<< "$OUT" && grep -qE '^Not proven:' <<< "$OUT" && ok "--verbose: the full proof card prints after the summary" || { bad "--verbose: no full proof card"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

run_engine tamper
[ "$RC" -ne 0 ] && ok "tampered run exits non-zero" || bad "tampered run exited 0"
grep -Eq "^Left:[[:space:]]+something other than Loki changed this run's log" <<< "$OUT" && grep -Eq '^Outcome:[[:space:]]+FAILED' <<< "$OUT" && ok "tampered run: FAILED, and what is left says the log was changed by something else" || bad "tampered run does not say its log was changed: $(grep -E '^(Outcome|Left)' <<< "$OUT")"
grep -q 'Outcome:    VERIFIED' <<< "$OUT" && bad "tampered run claimed Outcome: VERIFIED" || ok "tampered run never claims Outcome: VERIFIED"

# loki improve CORE. The driver (tests/min/fixtures/improve/core.ts) holds A1 to A4, A7, A8 and A10 to A14 on fixture runs; A5 below reads two
# real stub runs through bin/loki and the bundle. Planted defects (each reverted afterwards): (3) metrics/blame.ts B99 returns layer model: A1 and
# A2 fail. (4) blame.ts B13 cites no evidence: A4 fails. (6) metrics/improve.ts readRunDir rethrows a receipt parse error: A3 fails. (9) readRunDir
# rewrites receipt.json (rebuild dist): A5 fails. (13) blame.ts B06 matches the downgrade stage by substring: A12 fails. (14) blame.ts gives
# "app boot" a harness step: A13 fails. (15) blame.ts passes the verify event's checks to openItems: the pre-red leg of A1 fails.
res="$(bun "$ROOT/tests/min/fixtures/improve/core.ts" "$T/improve-core" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "improve ${l#PASS }" ;; FAIL\ *) bad "improve ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "improve core driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
# A5: `loki improve why <run> --json` on a stub run below VERIFIED and on a VERIFIED one: exit 0, a layer of the seven, every cited seq and type
# is in that run's events.jsonl, no blame on the VERIFIED run, and receipt.json and events.jsonl hash the same before and after.
improve_a5() { # improve_a5 <label> -> prints "<rc> <status> <layer> <cites ok> <hash same>"
    local before after rc
    before="$(shasum -a 256 "$RUNDIR/receipt.json" "$RUNDIR/events.jsonl" 2>/dev/null)"
    (cd "$REPO" && bash "$ROOT/bin/loki" improve why "$(basename "$RUNDIR")" --json > "$T/improve-a5.json" 2>/dev/null); rc=$?
    after="$(shasum -a 256 "$RUNDIR/receipt.json" "$RUNDIR/events.jsonl" 2>/dev/null)"
    python3 -I - "$RUNDIR/events.jsonl" "$rc" "$([ -n "$before" ] && [ "$before" = "$after" ] && echo same || echo changed)" "$T/improve-a5.json" <<'PY'
import json, sys
ev = {}
for l in open(sys.argv[1]):
    try: e = json.loads(l); ev[e["seq"]] = e["type"]
    except Exception: pass
try: rec = json.load(open(sys.argv[4]))["record"]
except Exception: print(sys.argv[2], "unparsed - - -"); sys.exit()
b = rec.get("blame")
cites = all(r["source"] != "event" or ev.get(r["seq"]) == r["type"] for s in (b["steps"] if b else []) for r in s["evidence"])
layer = b["primary"]["layer"] if b else "none"
print(sys.argv[2], rec["status"], layer, "cites" if cites else "badcite", sys.argv[3])
PY
}
run_engine wrong
A5_BAD="$(improve_a5)"; A5_OUT="$(printf '%s\n' "$OUT" | sed -n 's/^Outcome:[[:space:]]*\([A-Z_]*\).*/\1/p' | head -1)"
case "$A5_BAD" in "0 blamed "*" cites same") case "$A5_BAD" in *" model "*|*" harness "*|*" tool "*|*" environment "*|*" routing "*|*" task "*|*" unknown "*) ok "improve A5: why --json on a stub run ending $A5_OUT: exit 0, blamed with a known layer, every cited seq and type is in its events.jsonl, receipt and log unchanged ($A5_BAD)" ;; *) bad "improve A5 (below VERIFIED): layer not one of the seven: $A5_BAD" ;; esac ;; *) bad "improve A5 (below VERIFIED, outcome $A5_OUT): $A5_BAD (want: 0 blamed <layer> cites same)" ;; esac
# The first look at a real receipt's shape: its top-level keys, whether held_by is there, and the held_by kinds beside the openItems kinds.
if [ -f "$RUNDIR/receipt.json" ]; then
    (cd "$ROOT/loki-ts" && bun -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const { openItems } = await import("./src/engine10/closure.ts");
console.log("    | improve A5 receipt keys: " + Object.keys(r).sort().join(" "));
console.log("    | improve A5 held_by present: " + Array.isArray(r.held_by) + "; held_by kinds: " + (r.held_by ?? []).map((h) => h.kind).join(", ") + "; openItems kinds: " + openItems(r).map((i) => i.kind).join(", "));' "$RUNDIR/receipt.json") 2>&1 | head -3
fi
run_engine done
A5_OK="$(improve_a5)"
[ "$A5_OK" = "0 ok none cites same" ] && ok "improve A5: why --json on a VERIFIED stub run: exit 0, no blame, receipt and log unchanged" || bad "improve A5 (VERIFIED): $A5_OK (want: 0 ok none cites same)"
unset -f improve_a5
# improve DATA on a real sealed receipt (log_seal true, signed with this run's key): the export's receipt check reads it through
# verify_cmd.ts and passes, and so do the Loki version and base commit checks. The rules after those are the model (a default run's
# receipt names the model by its alias, sonnet, which the export refuses: an alias names no exact model) and a metered cost (a stub
# run has none), so the run is left out for one of those two or exported. A receipt, seal or provenance reason here means real runs
# could never be exported. The temp-directory rule is lifted for this leg only (the repo lives under $T), and the allow file is
# written in a HOME of its own.
IDX_HOME="$T/improve-data-home"; mkdir -p "$IDX_HOME"
IDX="$(cd "$ROOT/loki-ts" && HOME="$IDX_HOME" LOKI_RECEIPT_SIGNING_KEY_FILE="$KEY" bun -e '
const [repo, run] = process.argv.slice(1);
const fs = await import("node:fs"), path = await import("node:path");
const d = await import("./src/metrics/improve_data.ts");
fs.mkdirSync(path.dirname(d.exportAllowPath(repo)), { recursive: true });
fs.writeFileSync(d.exportAllowPath(repo), JSON.stringify({ v: 1, checkouts: { [fs.realpathSync(repo)]: "2000-01-01T00:00:00.000Z" } }));
const p = await d.planExport(repo, { isTemp: () => false });
const w = p.why.find((x) => x.run_id === run), row = p.rows.find((r) => r.run_id === run);
let model = "unread"; try { model = String(JSON.parse(fs.readFileSync(path.join(repo, ".loki", "runs", run, "receipt.json"), "utf8")).model); } catch {}
console.log(row ? `row ${row.model} ${row.loki_version}` : w ? `excluded ${w.reason} (receipt model ${model})` : "absent");' "$REPO" "$(basename "$RUNDIR")" 2>&1 | tail -1)"
case "$IDX" in "excluded model_alias "*|"excluded unmetered "*|"row "*) ok "improve DATA: a real sealed stub receipt passes the export's receipt, Loki version and base commit checks ($IDX)" ;; *) bad "improve DATA: a real sealed stub receipt read as: $IDX (want: excluded model_alias or unmetered, or a row)" ;; esac

# FR09 hard cap: a metered stub (E2E_STUB_USAGE gives every session a $0.01 cost) first runs uncapped; the cap is then set from
# that run's own events (the cost before implement's first cost event, plus half of implement's cost), measured here and
# never hard-coded, so implement starts under the cap and ends over it. A sealed run is never BUDGET_STOP (outcomeOf: BUDGET_STOP
# needs a run that sealed no receipt), so the capped run reads PARTIAL, exit 6, "cost/time cap reached"; the start line states
# the cap and the quote before spending, implement's edit is kept as a commit on loki/<run>, and main is untouched.
# acc-156: a bare run with no model named starts on Loki's default session model (DEFAULT_SESSION_MODEL, sonnet), never the CLI's own account default;
# a flag or a model env wins, and LOKI_DEFAULT_SESSION_MODEL=provider gives the old run with no --model. The start line and the receipt say which and why.
# dm_facts -> "<receipt model>~<receipt model_source>~<implement --model value or none>~<start line model clause>"
dm_facts() {
    python3 -I - "$RUNDIR/receipt.json" "$T/dm-argv.log" "$OUT" <<'PY'
import json, os, re, sys
rec = json.load(open(sys.argv[1])); argv = open(sys.argv[2]).read().splitlines() if os.path.exists(sys.argv[2]) else []
impl = [l for l in argv if l.startswith("implement")]
m = re.search(r"--model (\S+)", impl[0]) if impl else None
lines = sys.argv[3].splitlines(); at = next((i for i, l in enumerate(lines) if l.startswith("Loki 10 engine")), -1)
c = re.match(r"model (.*)$", lines[at + 1]) if 0 <= at < len(lines) - 1 else None # PR-BASE: the header is three short lines, the model clause is the whole second line (it was a clause of one long line)
print("~".join([str(rec.get("model")), rec.get("model_source", "absent"), m.group(1) if m else "none", c.group(1) if c else "noclause"]))
PY
}
for leg in "default||" "flag|--session-model haiku|" "env||LOKI_MODEL_DEVELOPMENT=haiku" "provider||LOKI_DEFAULT_SESSION_MODEL=provider" "pinned||LOKI_DEFAULT_SESSION_MODEL=haiku" "router||LOKI_ROUTER=auto"; do
    IFS='|' read -r dm_name dm_flag dm_env <<< "$leg"; rm -f "$T/dm-argv.log"
    unset LOKI_SESSION_MODEL LOKI_SESSION_MODEL_SOURCE LOKI_MODEL_DEVELOPMENT LOKI_CLAUDE_MODEL_DEVELOPMENT LOKI_DEFAULT_SESSION_MODEL LOKI_ROUTER
    export E2E_STUB_ARGV_LOG="$T/dm-argv.log"; if [ -n "$dm_env" ]; then export "${dm_env?}"; fi
    # shellcheck disable=SC2086 # dm_flag is a flag and its value
    if [ -n "$dm_flag" ]; then E2E_VERB=start run_engine done $dm_flag; else run_engine done; fi
    unset E2E_STUB_ARGV_LOG; if [ -n "$dm_env" ]; then unset "${dm_env%%=*}"; fi
    DM="$( [ -n "$RUNDIR" ] && dm_facts 2>&1)"
    case "$dm_name:$DM" in
        "default:sonnet~default~sonnet~sonnet (Loki default, "*) ok "default model: a bare run pins sonnet (implement --model sonnet), the start line says Loki default, receipt model_source default" ;;
        "flag:haiku~explicit~haiku~haiku (--session-model"*) ok "default model: --session-model haiku wins over the default (receipt explicit)" ;;
        "env:haiku~explicit~haiku~haiku (LOKI_MODEL_DEVELOPMENT)") ok "default model: LOKI_MODEL_DEVELOPMENT wins over the default (receipt explicit)" ;;
        "provider:claude (provider default)~provider~none~claude (provider default) (LOKI_DEFAULT_SESSION_MODEL=provider"*) ok "default model: LOKI_DEFAULT_SESSION_MODEL=provider restores the CLI default (no --model passed)" ;;
        "pinned:haiku~default~haiku~haiku (LOKI_DEFAULT_SESSION_MODEL=haiku)") ok "default model: LOKI_DEFAULT_SESSION_MODEL=haiku changes the default (receipt default)" ;;
        "router:"*"~explicit~"*"(LOKI_ROUTER=auto)") ok "default model: the model router (LOKI_ROUTER=auto) is a model choice, so no default pin overrides its per-unit models" ;;
        *) bad "default model leg $dm_name: facts '$DM' (rc $RC)"; grep -m3 "^Loki 10 engine\|engine10:\|rror" <<< "$OUT" | sed 's/^/    | /' ;;
    esac
done
unset dm_name dm_flag dm_env DM

# THE REPOSITORY'S COMMIT HOOK decides (seal.ts commitStage, machine.ts): a refusal is obeyed. Loki's subject is tried in the typed form many commit rules
# ask for; a hook that still refuses is handed to the session in its own words; one the session cannot satisfy holds the change. Plants:
#  C1. seal.ts commitStage: `if (true) hookNote = ...` in place of the operator's setting (H3 commits past the hook).
#  C2. machine.ts: drop the hand-back loop (H2 reads PARTIAL).
#  C3. machine.ts: drop the verify after hook_rewrote (H1 has one verify: the label rests on a tree the hook changed).
HKD="$T/hook"; mkdir -p "$HKD/fix"; cp -R "$FIX/bin" "$FIX/repo" "$HKD/fix/"; mv "$HKD/fix/bin/claude" "$HKD/real-claude"
cat > "$HKD/fix/bin/claude" <<'HKSTUB'
#!/bin/bash
p=""; prev=""; for a in "$@"; do [ "$prev" = "-p" ] && p="$a"; prev="$a"; done
if [ "${LOKI_E10_STAGE:-}" = fix ]; then case "$p" in *"commit hook accepts it"*)
  echo handed >> "$HK_LOG"; [ "$(grep -c . "$HK_LOG")" -gt 20 ] && exit 1; [ "${HK_FIX:-1}" = 1 ] && printf '// licence: MIT\n' >> calc.ts
  echo '{"type":"result","subtype":"success","is_error":false,"result":"done\nLOKI_DONE","total_cost_usd":0.001}'; exit 0 ;; esac; fi
exec "$HK_REAL" "$@"
HKSTUB
chmod +x "$HKD/fix/bin/claude"
hook_prep() {
    printf '#!/bin/sh\nprintf "// hook was here\\n" >> calc.ts && git add calc.ts\n' > "$1/.git/hooks/pre-commit"
    printf '#!/bin/sh\nif head -1 "$1" | grep -q "^loki:"; then echo "commitlint: type must be one of [feat, fix]" >&2; exit 1; fi\n' > "$1/.git/hooks/commit-msg"
    chmod +x "$1/.git/hooks/pre-commit" "$1/.git/hooks/commit-msg"
}
licence_prep() { printf '#!/bin/sh\ngrep -q "licence: MIT" calc.ts || { echo "licence line missing: calc.ts" >&2; exit 1; }\n' > "$1/.git/hooks/pre-commit"; chmod +x "$1/.git/hooks/pre-commit"; }
sign_prep() { git -C "$1" config commit.gpgSign true; git -C "$1" config gpg.program false; } # a signing setup that cannot sign: not a hook
hk_np() { python3 -I - "$RUNDIR/receipt.json" "$RUNDIR/events.jsonl" <<'PY' 2>/dev/null || echo "no-receipt"
import json, sys
r = json.load(open(sys.argv[1])); ev = [json.loads(l) for l in open(sys.argv[2]) if l.strip()]
h = [x for x in r.get("held_by") or [] if x["kind"] == "commit hook refused"]
print(r["verdict"], "|", h[0]["detail"] if h else "-", "|", sum(e["type"] == "stage.completed" and e.get("stage") == "verify" for e in ev), "|", " ".join(n for n in r.get("not_proven", []) if "commit" in n)[:300])
PY
}
FIX0="$FIX"; FIX="$HKD/fix"; export HK_LOG="$HKD/log" HK_REAL="$HKD/real-claude"
E2E_PREP=hook_prep run_engine done; HK="$(hk_np)"
case "$HK" in "VERIFIED | - | 2 | "*) ok "commit hook H1: a rule on the message is followed, not bypassed, and what the hook rewrote is verified again before the label" ;; *) bad "commit hook H1: got '$HK' (rc $RC)" ;; esac
[ "$(git -C "$REPO" log -1 --format=%s)" = "feat: add a multiply(a, b) function to calc.ts" ] && [ "$(grep -c 'hook was here' "$REPO/calc.ts")" = 1 ] && ok "commit hook H1: the commit has the form the rule asks for and what the hook wrote" || bad "commit hook H1: '$(git -C "$REPO" log -1 --format=%s)', $(grep -c 'hook was here' "$REPO/calc.ts") line(s)"
rm -f "$HK_LOG"; E2E_PREP=licence_prep run_engine done; HK="$(hk_np)"
case "$HK" in "VERIFIED | - | 2 | "*) [ "$(grep -c handed "$HK_LOG")" = 1 ] && git -C "$REPO" show HEAD:calc.ts | grep -q "licence: MIT" && ok "commit hook H2: the hook's words go to the session, its fix is verified and the hook takes the commit" || bad "commit hook H2: handed $(cat "$HK_LOG" 2>/dev/null)" ;; *) bad "commit hook H2: got '$HK' (rc $RC)" ;; esac
rm -f "$HK_LOG"; HK_FIX=0 E2E_PREP=licence_prep run_engine done; HK="$(hk_np)"
REF="refs/loki/refused/$(basename "$RUNDIR")"
case "$HK" in "PARTIAL | licence line missing: calc.ts. The work is staged in the run's folder and kept as $REF: "*"git cherry-pick -n $REF"*" | 1 | the repository's commit hook refused this change, so it is not committed: licence line missing: calc.ts"*) ok "commit hook H3: a hook the session cannot satisfy holds the change with the hook's own words and where the work is" ;; *) bad "commit hook H3: got '$HK' (rc $RC)" ;; esac
[ "$(git -C "$REPO" rev-list --count --branches --tags)" = 1 ] && grep -q multiply "$REPO/calc.ts" && git -C "$REPO" show "$REF:calc.ts" | grep -q multiply && ok "commit hook H3: nothing was committed to a branch past the hook; the work is in the folder and under its own ref" || bad "commit hook H3: $(git -C "$REPO" rev-list --count --branches --tags) commit(s); calc.ts: $(tail -2 "$REPO/calc.ts" | tr '\n' ' ')"
E2E_PREP=licence_prep LOKI_E10_COMMIT_HOOK_BYPASS=1 run_engine done; HK="$(hk_np)"
case "$HK" in "VERIFIED | - | 1 | "*"committed with hooks off because LOKI_E10_COMMIT_HOOK_BYPASS=1 is set"*) ok "commit hook H4: only the operator's own setting commits past a hook, and the receipt says so" ;; *) bad "commit hook H4: got '$HK' (rc $RC)" ;; esac
FIX="$FIX0"; E2E_PREP=sign_prep run_engine done; HK="$(hk_np)"
case "$HK" in "FAILED | - | "*"Loki could not finish checking: git commit failed: "*) ok "commit hook H5: a failure no hook caused (signing) is named as the git error, never as a hook's refusal" ;; *) bad "commit hook H5: got '$HK' (rc $RC)" ;; esac
unset -f hook_prep licence_prep sign_prep

# acc-162 NTF: a low-tier change whose repo maps no test file (an npm package whose tests have no .test name) still runs the repo's own test command.
ntf_prep() {
    git -C "$1" rm -q calc.test.ts bunfig.toml
    printf '{"name":"calc","private":true,"scripts":{"test":"node t.cjs"}}\n' > "$1/package.json"
    printf 'const s = require("fs").readFileSync(__dirname + "/calc.ts", "utf8");\nconst ok = s.includes("export function add");\nconsole.log("TAP version 13\\n" + (ok ? "ok" : "not ok") + " 1 - add is exported\\n1..1\\n# tests 1\\n# suites 0\\n# pass " + (ok ? 1 : 0) + "\\n# fail " + (ok ? 0 : 1) + "\\n# cancelled 0\\n# skipped 0\\n# todo 0");\nprocess.exit(ok ? 0 : 1);\n' > "$1/t.cjs"
    git -C "$1" add package.json t.cjs && git -C "$1" commit -q --amend -m base
}
ntf_facts() { python3 -I - "$RUNDIR/events.jsonl" <<'PY'
import json, sys
v = [json.loads(l)["data"] for l in open(sys.argv[1]) if '"stage.completed"' in l and '"verify"' in l]
v = [d for d in v if "checks" in d]
d = v[-1] if v else {}
full = [c["result"] for c in d.get("checks", []) if c["name"].startswith("full suite")]
print(d.get("no_test_fallback", False), "pass" in full, ",".join(sorted({c["name"].split(":")[0] for c in d.get("checks", [])})))
PY
}
E2E_PREP=ntf_prep LOKI_E10_NO_TEST_FALLBACK=1 run_engine done
f="$(ntf_facts)"; set -- $f
[ "$1" = True ] && [ "$2" = True ] && ok "no-test fallback: a low-tier verify that ran no test runs the repo's own test command, and it passed ($3)" || bad "no-test fallback facts: $f (rc $RC)"
E2E_PREP=ntf_prep LOKI_E10_NO_TEST_FALLBACK=0 LOKI_E10_LOW_TIER_FULL_SUITE=0 run_engine done # the old low-tier rule; G6 (11.172.0) runs the full suite at every tier
f="$(ntf_facts)"; set -- $f
[ "$1" = False ] && [ "$2" = False ] && ok "no-test fallback: LOKI_E10_NO_TEST_FALLBACK=0 keeps the low tier's deferred test command" || bad "no-test fallback off facts: $f"
unset -f ntf_prep

E2E_STUB_USAGE=10 run_engine done
cat > "$T/cap.py" <<'PY'
import json, sys
pre, impl, seen = 0.0, 0.0, False
for l in open(sys.argv[1]):
    e = json.loads(l)
    if e["type"] != "cost": continue
    u = e["data"].get("usd") or 0
    if e.get("stage") == "implement": seen = True; impl += u
    elif not seen: pre += u
print(round(pre + impl / 2, 4) if impl > 0 else "")
PY
CAP=""; [ -n "$RUNDIR" ] && CAP="$(python3 -I "$T/cap.py" "$RUNDIR/events.jsonl")"
if [ -n "$CAP" ]; then
    E2E_STUB_USAGE=10 run_engine done --max-cost "$CAP"
    [ "$RC" -eq 6 ] && ok "capped run: cap \$$CAP, exit 6" || { bad "capped run: exit $RC (want 6) with cap $CAP"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
    grep -Eq '^Outcome:[[:space:]]+PARTIAL' <<< "$OUT" && ok "capped run prints Outcome: PARTIAL, never VERIFIED" || bad "capped run did not print Outcome: PARTIAL"
    grep -Eq '^Reason:[[:space:]]+cost/time cap reached' <<< "$OUT" && ok "capped run names the cap as the reason" || bad "capped run does not name the cap as the reason"
    CAPTXT="$(python3 -I -c 'import sys; print("%.2f" % float(sys.argv[1]))' "$CAP")"
    grep -q 'estimate: no history here' <<< "$(grep -F "cap \$$CAPTXT (--max-cost)" <<< "$OUT")" && ok "start line states the cap and says what is known of the cost before spending" || bad "start line lacks 'cap \$$CAPTXT (--max-cost)' and the quote: $(head -1 <<< "$OUT")"
    git -C "$REPO" show main:calc.ts | grep -q multiply && bad "capped run changed main" || ok "capped run leaves main untouched"
    capid="$(basename "$RUNDIR")"
    git -C "$REPO" show "loki/$capid:calc.ts" 2>/dev/null | grep -q multiply && ok "the partial is kept: implement's multiply() is committed on loki/<run>" || bad "loki/<run> has no multiply() after the capped run"
else
    bad "capped run: no metered implement cost in the uncapped run's events (run dir '${RUNDIR}')"
fi

# py_engine <target> [manifest file...] -> REPO, OUT, NOTES (receipt not_proven, one per line)
py_engine() {
    local target="$1" d f rid; shift
    d="$(mktemp -d "$T/py.XXXXXX")"; REPO="$d/repo"; mkdir -p "$REPO/tests"
    printf 'def add(a, b):\n    return a + b\n# LOKI_STUB_INSERT\n' > "$REPO/calc.py"
    printf '"""Formatting helpers."""\n# LOKI_STUB_INSERT\n' > "$REPO/extra.py"
    printf 'import calc\n\n\ndef test_add():\n    assert calc.add(2, 3) == 5\n' > "$REPO/tests/test_calc.py"
    [ "${PY_UNTESTED:-0}" = 1 ] || printf '    if hasattr(calc, "multiply"):\n        assert calc.multiply(3, 4) == 12\n' >> "$REPO/tests/test_calc.py"
    printf '[pytest]\npythonpath = .\n' > "$REPO/pytest.ini"
    for f in "$@"; do printf 'pytest\n' > "$REPO/$f"; done
    if [ -n "${PY_PREP:-}" ]; then "$PY_PREP"; fi # a leg's extra base files
    git -C "$REPO" init -q -b main; git -C "$REPO" config user.name e2e; git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add -A .; git -C "$REPO" commit -q -m base
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u VIRTUAL_ENV \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" E2E_STUB_MODE="${PY_MODE:-stack}" \
        E2E_STUB_TARGET="$target" E2E_STUB_SNIPPET="$(printf 'def multiply(a, b):\n    return a * b')" \
        LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$d/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "add a multiply(a, b) function to $target" --no-pr 2>&1)"
    NOTES=""
    rid="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
    [ -n "$rid" ] && NOTES="$(python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["not_proven"]))' "$REPO/.loki/runs/$rid/receipt.json" 2>/dev/null)"
}
outcome() { printf '%s\n' "$OUT" | sed -n 's/^Outcome:[[:space:]]*\([A-Z_]*\).*/\1/p' | head -1; }
SYS="tests ran on the system interpreter"
py_verdict() { python3 -I -c 'import glob, json, sys; print(json.load(open(glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")[0]))["verdict"])' "$REPO" 2>/dev/null; } # the console can read READY FOR REVIEW for a PARTIAL receipt (hold_labels.ts)
# BUILD-REQUIRES (util/python.ts pyprojectDeclaresDeps): [build-system] requires and an empty dependencies list are not a declared environment, so the
# system interpreter is the project's own and its note does not cap (V1 calibration: 6 of 8 merged fixes were held by it). Plant 7b: count
# build-system requires again; the build_only and empty cells read true.
BR="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const { pyprojectDeclaresDeps: f } = await import("./src/util/python.ts");
const c = ["[build-system]\nrequires = [\"setuptools\"]\n[project]\nname = \"x\"\n", "[project]\ndependencies = []\n", "[project]\ndependencies = [\n  # none\n]\n",
  "[project]\ndependencies = [\"requests\"]\n", "[project]\ndependencies = [\n  \"attrs\",\n]\n", "[project.optional-dependencies]\ntest = [\"pytest\"]\n", "[tool.poetry.dependencies]\npython = \"3\"\n", "[dependency-groups]\ndev = [\"pytest\"]\n"];
console.log(c.map(f).join(" "));' 2>&1)"
[ "$BR" = "false false false true true true true true" ] && ok "BUILD-REQUIRES: build-system requires and an empty dependencies list do not count as a Python environment; real dependencies do" || bad "BUILD-REQUIRES unit gave: $BR"
# SETUP-DEPS (util/python.ts setupPyDeclaresDeps, setupCfgDeclaresDeps, declaresPythonEnv): a setup.py counts only with an install_requires that is
# not an empty literal (computed values count, fail closed; setup_requires never counts), a setup.cfg only with a non-empty [options] install_requires.
# hc2 tenacity has both triggers: setup.py with only setup_requires and setup.cfg with an empty `install_requires =`. Plants 7c, 7d, 7e, 7y
# (`setup(**(cfg))` and `setup(**{...})` count), 7z (a column-0 comment inside the value does not end the key, as configparser reads it) and 7z2 (a `file:` value counts).
SD="$(cd "$ROOT/loki-ts" && SD_DIR="$T/setup-deps" bun --no-env-file --config=/dev/null -e '
const { setupPyDeclaresDeps: py, setupCfgDeclaresDeps: cfg, declaresPythonEnv } = await import("./src/util/python.ts");
const { mkdirSync, writeFileSync } = await import("node:fs"); const { spawnSync } = await import("node:child_process");
const ten = "#!/usr/bin/env python\n# Licensed under the Apache License\nimport setuptools\n\nsetuptools.setup(\n    setup_requires=[\"setuptools_scm\"],\n    use_scm_version=True,\n)\n";
const pyc = [ten, "from setuptools import setup\nsetup()\n", "setup(name=\"x\", install_requires=[])\n", "setup(install_requires=[\"a>=1\"])\n",
  "setup(install_requires=reqs)\n", "setup(install_requires=open(\"r.txt\").read().splitlines())\n", "setup(name=\"x\")  # install_requires=[\"a\"]\n",
  "setup(install_requires=[] + reqs)\n", "setup(install_requires=[] if x else [\"a\"])\n", "setup(\n    install_requires=[],\n)\n", "setup(**(cfg))\n",
  "setup(**{k: v for k, v in c})\n"];
const tenCfg = "[metadata]\nname = tenacity\n\n[options]\ninstall_requires =\npython_requires = >=3.10\npackages = find:\n\n[options.extras_require]\ntest =\n    pytest\n    tornado>=4.5\n    typeguard\n";
const cfc = [tenCfg, "[options]\ninstall_requires =\n    a>=1\n", "[options]\ninstall_requires = a\n", "[options]\ninstall_requires =\n    # none\n", "[options.extras_require]\ninstall_requires = a\n",
  "[options]\ninstall_requires =\n# core\n    requests>=9999\n", "[options]\ninstall_requires = file: r.txt\n", "[options]\n    install_requires =\n        requests>=9999\n    python_requires = >=3.8\n"];
const d = process.env.SD_DIR; mkdirSync(d, { recursive: true });
const git = (...a) => spawnSync("git", ["-C", d, ...a], { encoding: "utf8" });
git("init", "-q", "-b", "main"); git("config", "user.name", "e2e"); git("config", "user.email", "e2e@example.invalid");
writeFileSync(d + "/setup.py", ten); writeFileSync(d + "/setup.cfg", tenCfg);
writeFileSync(d + "/pyproject.toml", "[build-system]\nrequires = [\"setuptools\", \"setuptools_scm[toml]>=3.4\"]\n\n[tool.ruff]\nline-length = 88\n");
git("add", "-A", "."); git("commit", "-q", "-m", "base"); const before = declaresPythonEnv(d, "HEAD");
writeFileSync(d + "/requirements.txt", "tornado\n"); git("add", "requirements.txt"); git("commit", "-q", "-m", "reqs");
console.log(pyc.map(py).join(" ") + " | " + cfc.map(cfg).join(" ") + " | " + before + " " + declaresPythonEnv(d, "HEAD"));' 2>&1)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
[ "$SD" = "false false false true true true false true true false true true | false true true false false true true true | false true" ] && ok "SETUP-DEPS: a setup.py or setup.cfg counts as a Python environment only with runtime requirements (tenacity's reads false, a requirements.txt makes it true)" || bad "SETUP-DEPS unit gave: $SD"
# SYSTEM-PROVIDES-DEPS (util/python.ts systemProvidesDeclared, seal.ts sysInfo): a repo that declares runtime requirements reads the
# system-interpreter note as informational only when the interpreter that ran the tests meets every one. Readers first (no interpreter): poetry
# caret and tilde bounds as PEP 440 (^0.x is the lift-direction trap), a computed setup.py list unreadable, [project] dynamic dependencies unreadable;
# one value per fail-closed guard (plants 7p to 7t, 7v to 7y): `**`, distutils requires=, flit and pdm tables, file:, attr:, `%(`, a requirements/ file,
# both setup.cfg key spellings, a triple-quoted string before a URL fragment, two manifests whose second needs the key match (control: docs/base.txt),
# and `**` before a parenthesis or a brace.
SPR="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const m = await import("./src/util/python.ts");
const j = (v) => JSON.stringify(v);
const pp = "[project]\ndependencies = [\"pip>=1\"]\n", rd = (other) => (f) => (f === "pyproject.toml" ? pp : other);
console.log([m.poetryConstraintToPep440("^1.2.3"), m.poetryConstraintToPep440("^0.2.3"), m.poetryConstraintToPep440("^0.0.3"), m.poetryConstraintToPep440("~1.2.3"), j(m.poetryConstraintToPep440("1.0||2.0")),
  j(m.pyprojectRuntimeRequirements("[tool.poetry.dependencies]\npython = \"^3.8\"\npyasn1 = \">=0.1.3\"\n")), j(m.pyprojectRuntimeRequirements("[project]\ndynamic = [\"dependencies\"]\n")),
  j(m.pyprojectRuntimeRequirements("[tool.poetry.dependencies]\nx = { git = \"https://example.invalid/x\" }\n")), j(m.setupPyRuntimeRequirements("setup(install_requires=reqs)")),
  j(m.setupPyRuntimeRequirements("setup(install_requires=[\"a>=1\"], setup_requires=[\"s\"])")), j(m.setupCfgRuntimeRequirements("[options]\ninstall_requires =\npython_requires = >=3.10\n")),
  j(m.setupPyRuntimeRequirements("setup(install_requires=[\"a\"] + extra)")), j(m.setupPyRuntimeRequirements("setup(install_requires=[\"a\"] if x else [\"b\"])")),
  j(m.setupPyRuntimeRequirements("setup(**kw)")), j(m.setupPyRuntimeRequirements("setup(requires=[\"a\"])")), j(m.pyprojectRuntimeRequirements("[tool.flit.metadata]\nrequires = [\"a\"]\n")),
  j(m.pyprojectRuntimeRequirements("[tool.pdm]\ndependencies = [\"a\"]\n")), j(m.setupCfgRuntimeRequirements("[options]\ninstall_requires = file: r.txt\n")),
  j(m.setupCfgRuntimeRequirements("[options]\ninstall_requires = attr: pkg.REQS\n")), j(m.setupCfgRuntimeRequirements("[options]\ninstall_requires =\n    a%(x)s\n")),
  j(m.declaredRuntimeRequirements(["pyproject.toml", "requirements/base.txt"], rd("pip\n"))), j(m.declaredRuntimeRequirements(["pyproject.toml", "docs/base.txt"], rd("pip\n"))),
  j(m.setupCfgRuntimeRequirements("[options]\ninstall-requires = zzz\n")), j(m.setupCfgRuntimeRequirements("[options]\nInstall_Requires = zzz\n")),
  j(m.setupPyRuntimeRequirements("\"\"\"5\" disk\"\"\"\nsetup(url=\"https://x/#r\", install_requires=[\"zzz\"])")),
  j(m.declaredRuntimeRequirements(["pyproject.toml", "setup.cfg"], rd("[options]\nInstall_Requires = zzz\n"))), j(m.setupPyRuntimeRequirements("setup(**(cfg))")),
  j(m.setupPyRuntimeRequirements("setup(**{k: v for k, v in c})")),
  j(m.setupCfgRuntimeRequirements("[options]\n    install_requires =\n        requests>=9999\n")), j(m.setupCfgRuntimeRequirements("[DEFAULT]\ninstall_requires = zzz\n\n[options]\npackages = find:\n"))].join(" "));' 2>&1)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
SPR_WANT='>=1.2.3,<2.0.0 >=0.2.3,<0.3.0 >=0.0.3,<0.0.4 >=1.2.3,<1.3 null ["pyasn1>=0.1.3"] null null null ["a>=1"] [] null null null null null null null null null null ["pip>=1"] ["zzz"] ["zzz"] ["zzz"] ["pip>=1","zzz"] null null ["requests>=9999"] ["zzz"]'
[ "$SPR" = "$SPR_WANT" ] && ok "SYSTEM-PROVIDES-DEPS readers: caret and tilde bounds translate, computed, dynamic and git requirements are unreadable" || bad "SYSTEM-PROVIDES-DEPS readers gave: $SPR"
# Interpreter cells, on scratch repos, against a distribution this python3 really has (pip, version probed, never hardcoded). Plants:
#   7j. util/python.ts PY_SATISFIES: append every entry as met (skip the marker and specifier checks); the ">=9999" cell reads true (false VERIFIED).
#   7k. util/python.ts declaredRuntimeRequirements: drop the PY_MANIFEST check; the requirements.txt cell reads true (false VERIFIED).
#   7n. interpreterSatisfies back to cwd: tmpdir(): the pyver cell (a shim that picks its interpreter by .python-version in the working directory, as pyenv,
#       asdf and mise do) reads true; nopyver is its control (no .python-version, the shim's other interpreter has the requirement: true either way).
#   7o. PY_SATISFIES reads only sys.path: the PYTHONPATH pip 0.0.1 cell reads true; a PYTHONPATH pip 99.0 copy is its control (true).
#       Both get the caller's whole environment with only PYTHONPATH set, so they differ from the rsa cell by that one variable.
#   7u. no url/extras test: the extras and URL cells read true. 7v. no requirements/ directory test: the reqdir cell reads true.
#   7o2. no user-site term: the PYTHONUSERBASE pip 0.0.1 cell reads true (its control sets PYTHONNOUSERSITE=1: true). The user site directory is
#       the one this python3 prints for that PYTHONUSERBASE, never hardcoded (a framework build uses lib/python/site-packages).
#   7o3. no cwd term: the rootlow cell (pip-0.0.1.dist-info in the repo root) reads true. 7o4. `outside` back to `path` in the existence test: the absent cell (a root-only
#       lokiabsentdist-1.0.dist-info, no such distribution installed) reads true. The working directory may refute, never satisfy.
#   7o5. `outside` back to `path[1:]`: the PYTHONPATH=. lokiabsentdist cell reads true (a vendored copy on PYTHONPATH satisfies again).
if python3 -I -c 'import importlib.metadata as m; m.version("pip")
try:
    import packaging.requirements
except Exception:
    import pip._vendor.packaging.requirements' >/dev/null 2>&1; then
    spd_repo() { # $1 name, then path=content pairs
        local r="$T/spd-$1"; shift; mkdir -p "$r"
        while [ $# -gt 0 ]; do mkdir -p "$(dirname "$r/${1%%=*}")"; printf '%b' "${1#*=}" > "$r/${1%%=*}"; shift; done
        git -C "$r" init -q -b main; git -C "$r" config user.name e2e; git -C "$r" config user.email e2e@example.invalid; git -C "$r" add -A .; git -C "$r" commit -q -m base
    }
    spd_repo rsa 'pyproject.toml=[tool.poetry.dependencies]\npython = "^3.8"\npip = ">=1"\n'
    spd_repo high 'pyproject.toml=[tool.poetry.dependencies]\npython = "^3.8"\npip = ">=9999"\n'
    spd_repo marker 'pyproject.toml=[project]\nname = "x"\ndependencies = ["nosuchdist-loki-xyz; python_version < \\"2\\"", "pip>=1"]\n'
    spd_repo computed 'setup.py=from setuptools import setup\nsetup(install_requires=reqs)\n'
    spd_repo reqtxt 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip>=1"]\n' 'requirements.txt=pip\n'
    spd_repo tooling 'pyproject.toml=[project]\nname = "x"\n[project.optional-dependencies]\ntest = ["pytest"]\n'
    spd_repo extras 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip[x]>=1"]\n'
    spd_repo url 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip @ https://example.invalid/pip.whl"]\n'
    spd_repo reqdir 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip>=1"]\n' 'requirements/base.txt=pip\n'
    spd_repo pyver 'pyproject.toml=[project]\nname = "x"\ndependencies = ["lokifakespd>=1"]\n' '.python-version=system\n'
    spd_repo nopyver 'pyproject.toml=[project]\nname = "x"\ndependencies = ["lokifakespd>=1"]\n'
    spd_repo indent 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip>=1"]\n' 'setup.cfg=[options]\n    install_requires =\n        requests>=9999\n'
    spd_repo absent 'pyproject.toml=[project]\nname = "x"\ndependencies = ["lokiabsentdist>=1"]\n' 'lokiabsentdist-1.0.dist-info/METADATA=Metadata-Version: 2.1\nName: lokiabsentdist\nVersion: 1.0\n'
    spd_repo rootlow 'pyproject.toml=[project]\nname = "x"\ndependencies = ["pip>=1"]\n' 'pip-0.0.1.dist-info/METADATA=Metadata-Version: 2.1\nName: pip\nVersion: 0.0.1\n'
    spd_us="$(PYTHONUSERBASE="$T/spd-ub" python3 -c 'import site; print(site.getusersitepackages())')"
    mkdir -p "$spd_us/pip-0.0.1.dist-info"; printf 'Metadata-Version: 2.1\nName: pip\nVersion: 0.0.1\n' > "$spd_us/pip-0.0.1.dist-info/METADATA"; unset spd_us
    for d in spd-fake/lokifakespd-1.0 spd-pp-low/pip-0.0.1 spd-pp-high/pip-99.0; do # dist-info copies: name and version from the directory
        mkdir -p "$T/$d.dist-info"; n="${d#*/}"; printf 'Metadata-Version: 2.1\nName: %s\nVersion: %s\n' "${n%-*}" "${n##*-}" > "$T/$d.dist-info/METADATA"
    done; unset d n
    printf '#!/bin/sh\n# picks its interpreter by working directory, as a pyenv shim does: with .python-version here the real python3, elsewhere one that also sees %s\nif [ -f .python-version ]; then exec python3 "$@"; fi\nexec python3 -I -c "import sys; sys.path.insert(0, \\"%s\\"); exec(sys.argv[1])" "$3"\n' "$T/spd-fake" "$T/spd-fake" > "$T/spd-cwd-python"; chmod +x "$T/spd-cwd-python"
    printf '#!/bin/sh\n# a python3 whose packaging and pip cannot be imported; argv is -I -c <script>\nexec python3 -I -c "import sys; sys.modules[\\"packaging\\"] = None; sys.modules[\\"pip\\"] = None; exec(sys.argv[1])" "$3"\n' > "$T/spd-nopkg-python"; chmod +x "$T/spd-nopkg-python"
    SPD="$(cd "$ROOT/loki-ts" && T="$T" bun --no-env-file --config=/dev/null -e '
const { systemProvidesDeclared: f } = await import("./src/util/python.ts");
const T = process.env.T, { PYTHONNOUSERSITE: _nus, ...us } = process.env;
console.log([f(`${T}/spd-rsa`, "HEAD", "python3"), f(`${T}/spd-high`, "HEAD", "python3"), f(`${T}/spd-marker`, "HEAD", "python3"), f(`${T}/spd-computed`, "HEAD", "python3"),
  f(`${T}/spd-reqtxt`, "HEAD", "python3"), f(`${T}/spd-rsa`, "HEAD", `${T}/spd-nopkg-python`), f(`${T}/spd-tooling`, "HEAD", "python3"),
  f(`${T}/spd-extras`, "HEAD", "python3"), f(`${T}/spd-url`, "HEAD", "python3"), f(`${T}/spd-reqdir`, "HEAD", "python3"),
  f(`${T}/spd-pyver`, "HEAD", `${T}/spd-cwd-python`), f(`${T}/spd-nopyver`, "HEAD", `${T}/spd-cwd-python`),
  f(`${T}/spd-rsa`, "HEAD", "python3", { ...process.env, PYTHONPATH: `${T}/spd-pp-low` }),
  f(`${T}/spd-rsa`, "HEAD", "python3", { ...process.env, PYTHONPATH: `${T}/spd-pp-high` }),
  f(`${T}/spd-rsa`, "HEAD", "python3", { ...us, PYTHONUSERBASE: `${T}/spd-ub` }), f(`${T}/spd-rsa`, "HEAD", "python3", { ...us, PYTHONUSERBASE: `${T}/spd-ub`, PYTHONNOUSERSITE: "1" }),
  f(`${T}/spd-absent`, "HEAD", "python3"), f(`${T}/spd-rootlow`, "HEAD", "python3"),
  f(`${T}/spd-absent`, "HEAD", "python3", { ...process.env, PYTHONPATH: "." }), f(`${T}/spd-rsa`, "HEAD", "python3", { ...process.env, PYTHONPATH: "." }),
  f(`${T}/spd-indent`, "HEAD", "python3")].join(" "));' 2>&1)"
    # STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
    SPD_WANT="true false true false false false false false false false false true false true false true false false false true false"
    [ "$SPD" = "$SPD_WANT" ] && ok "SYSTEM-PROVIDES-DEPS: a met poetry requirement and a marker-false entry lift; an unmet version, a computed list, a requirements.txt, no packaging, no runtime requirement, an extra, a URL, a requirements/ file, an interpreter chosen by the repo's .python-version, a failing PYTHONPATH, user-site or repo-root copy and a repo-root-only copy keep the hold" || bad "SYSTEM-PROVIDES-DEPS unit gave: $SPD (want: $SPD_WANT)"
elif [ "${CI:-}" = "true" ]; then
    bad "SYSTEM-PROVIDES-DEPS: python3 has no pip distribution or packaging (required in CI)"
else
    echo "SKIP: SYSTEM-PROVIDES-DEPS interpreter cells (python3 has no pip distribution or packaging)"
fi
# High tier through the BUNDLE (LOKI_TS_ENTRY is dist/loki.js): the security scan must find its script from the package
# root. A path relative to the bundle file points outside the package and reads "secret-scan.sh not found" (PARTIAL).
LOKI_RISK_TIER=high LOKI_SESSION_MODEL=haiku E2E_STUB_ARGV_LOG="$T/high-argv.log" run_engine done
rv="$(grep '^review ' "$T/high-argv.log" 2>/dev/null | grep -o -- '--model [^ ]*' | sort -u | tr '\n' ' ')"
[ "$rv" = "--model haiku " ] && ok "high tier: the default review runs (on by default for high risk), on the run's own Haiku pin" || bad "high tier: review --model arguments '$rv' (want one review on haiku)"
scan="$([ -n "$RUNDIR" ] && python3 -I -c 'import json,sys; print(" ".join(c["result"] for c in json.load(open(sys.argv[1]))["checks"] if c["name"]=="security scan"))' "$RUNDIR/receipt.json" 2>/dev/null)"
[ "$scan" = "pass" ] && ok "high tier through the bundle: the security scan ran and passed" || { bad "high tier through the bundle: security scan result '$scan'"; printf '%s\n' "$OUT" | grep -E '^(Outcome|NOT PROVEN)' | sed 's/^/    | /'; }
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" && ok "high tier through the bundle: VERIFIED" || bad "high tier through the bundle: not VERIFIED"
if python3 -m pytest --version >/dev/null 2>&1; then
    py_engine calc.py
    [ "$(outcome)" = "VERIFIED" ] && ok "python, no dependency manifest: impacted pytest passed, VERIFIED" || { bad "python, no dependency manifest: outcome '$(outcome)', not VERIFIED"; printf '%s\n' "$NOTES" | sed 's/^/    np | /'; }
    grep -q "^$SYS (.*informational, does not cap)$" <<< "$NOTES" && ok "python, no dependency manifest: system-interpreter note kept as informational" || bad "python, no dependency manifest: informational note missing"
    py_engine calc.py requirements.txt
    [ "$(py_verdict)" = "PARTIAL" ] && ok "python, requirements.txt declared: still capped at PARTIAL" || bad "python, requirements.txt declared: verdict '$(py_verdict)', not PARTIAL"
    grep -qx "$SYS" <<< "$NOTES" && ok "python, requirements.txt declared: system-interpreter note caps (no suffix)" || bad "python, requirements.txt declared: note missing or marked informational"
    # SYSTEM-PROVIDES-DEPS seal wiring (seal.ts sysCase): a pyproject whose one runtime requirement this python3 meets reads VERIFIED with the
    # provided suffix; an unmet one keeps the plain capping note (plant 7m). Needs the pip distribution on python3 (the stub legs' interpreter).
    if python3 -I -c 'import importlib.metadata as m; m.version("pip")' >/dev/null 2>&1; then
        spd_met() { printf '[project]\nname = "calc"\nversion = "0"\ndependencies = ["pip>=1"]\n' > "$REPO/pyproject.toml"; }
        spd_unmet() { printf '[project]\nname = "calc"\nversion = "0"\ndependencies = ["pip>=9999"]\n' > "$REPO/pyproject.toml"; }
        PY_PREP=spd_met py_engine calc.py
        [ "$(outcome)" = "VERIFIED" ] && ok "python, pyproject requirement met on this interpreter: VERIFIED" || { bad "python, pyproject requirement met: outcome '$(outcome)', not VERIFIED"; printf '%s\n' "$NOTES" | sed 's/^/    np | /'; }
        grep -qF "$SYS (this interpreter has every runtime requirement the repo declares; informational, does not cap)" <<< "$NOTES" && ok "python, pyproject requirement met: note carries the provided suffix" || bad "python, pyproject requirement met: provided suffix missing"
        PY_PREP=spd_unmet py_engine calc.py
        [ "$(py_verdict)" = "PARTIAL" ] && ok "python, pyproject requirement unmet (pip>=9999): still capped at PARTIAL" || bad "python, pyproject requirement unmet: verdict '$(py_verdict)', not PARTIAL"
        grep -qx "$SYS" <<< "$NOTES" && ok "python, pyproject requirement unmet: system-interpreter note caps (no suffix)" || bad "python, pyproject requirement unmet: note missing or marked informational"
        PY_PREP=spd_met LOKI_E10_SYSTEM_PROVIDES_DEPS=0 py_engine calc.py
        [ "$(py_verdict)" = "PARTIAL" ] && ok "python, LOKI_E10_SYSTEM_PROVIDES_DEPS=0: a met requirement is held again" || bad "python, LOKI_E10_SYSTEM_PROVIDES_DEPS=0: verdict '$(py_verdict)', not PARTIAL"
        unset -f spd_met spd_unmet
    fi
    py_engine extra.py
    [ -n "$(outcome)" ] && [ "$(outcome)" != "VERIFIED" ] && ok "python, change no test imports: not VERIFIED ($(outcome))" || { bad "python, change no test imports: outcome '$(outcome)'"; printf '%s\n' "$NOTES" | sed 's/^/    np | /'; }
    LOKI_E10_ONE_ROAD=0 PY_UNTESTED=1 py_engine calc.py # plain road: on the work road the stub's proof script calls multiply, so the change is exercised
    [ -n "$(outcome)" ] && [ "$(outcome)" != "VERIFIED" ] && ok "python, impacted test passes but never calls multiply(): not VERIFIED ($(outcome))" || { bad "python, unexercised change: outcome '$(outcome)'"; printf '%s\n' "$NOTES" | sed 's/^/    np | /'; }
    grep -q "no passing check references a changed symbol.*multiply" <<< "$NOTES" && ok "python, unexercised change: the receipt names multiply as unexercised" || bad "python, unexercised change: no changed-symbol note"
    # acc-162 BCE: a test whose conftest cannot import on base and head alike is the environment, not the change: not_run on NOT PROVEN, never FAILED.
    bce_prep() { printf 'import loki_missing_module_bce\n' > "$REPO/tests/conftest.py"; }
    PY_PREP=bce_prep LOKI_E10_BASE_CRASH_ENV=1 py_engine calc.py
    case "$(outcome)" in FAILED|STALLED|"") bad "base crash: a conftest that fails on base too ended '$(outcome)'" ;; *) grep -q "fails the same way on base, so its result cannot be read" <<< "$NOTES" && ok "base crash: the same ImportError on base makes the check environment ($(outcome)), named on NOT PROVEN" || bad "base crash: NOT PROVEN lacks the base-crash line ($(outcome))" ;; esac
    PY_PREP=bce_prep LOKI_E10_BASE_CRASH_ENV=0 py_engine calc.py
    grep -q "fails the same way on base" <<< "$NOTES" && bad "base crash: LOKI_E10_BASE_CRASH_ENV=0 still wrote the base-crash line" || ok "base crash: LOKI_E10_BASE_CRASH_ENV=0 keeps the crash a failure ($(outcome))"
    unset -f bce_prep
elif [ "${CI:-}" = "true" ]; then
    bad "python legs: pytest is not installed on the CI runner"
else
    echo "SKIP: python legs (pytest not installed)"
fi

# L003: one review per run, before seal. PR runs push to a local bare origin (engine10-push.sh local mode, no
# network); the detached deep worker is awaited. run_pr <label> <basered: none|stable|new> [env...] -> REPO, RUNDIR, D, OUT
run_pr() {
    local label="$1" basered="$2" i pid; shift 2
    D="$T/pr-$label"; REPO="$D/repo"; mkdir -p "$D"
    git init -q --bare -b main "$D/origin.git"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    if [ "$basered" != none ]; then # a root npm suite already red on base (TAP ids); "new" adds a second failure once multiply() exists
        printf '{"name":"calc","private":true,"scripts":{"test":"node check.cjs"}}\n' > "$REPO/package.json"
        printf 'const extra = %s && require("fs").readFileSync("calc.ts", "utf8").includes("multiply");\nconsole.log("TAP version 13\\nnot ok 1 - legacy broken\\n" + (extra ? "not ok 2 - multiply broken\\n1..2\\n# fail 2" : "1..1\\n# fail 1"));\nprocess.exit(1);\n' \
            "$([ "$basered" = new ] && echo true || echo false)" > "$REPO/check.cjs"
        git -C "$REPO" add package.json check.cjs
    fi
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    git -C "$REPO" remote add origin "$D/origin.git"
    git -C "$REPO" push -q origin main
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u GH_TOKEN -u GITHUB_TOKEN \
        -u LOKI_REVIEW_PROVIDER -u LOKI_REVIEW_DEFAULT -u LOKI_XVENDOR_DEFAULT -u LOKI_RISK_TIER -u LOKI_PR_DRAFT \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" GH_CONFIG_DIR="$D/ghcfg" \
        E2E_STUB_MODE=done E2E_STUB_LOG="$D/stub.log" E2E_STUB_ITER_LOG="$D/iter.log" E2E_STUB_USAGE=10 \
        LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" "$@" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" 2>&1)"
    RUNDIR="$REPO/.loki/runs/$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
    for i in $(seq 1 90); do [ -f "$RUNDIR/receipt-addendum-1.json" ] && break; sleep 1; done
    pid="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"]["pid"] for l in open(sys.argv[1]) if "\"deep.started\"" in l), ""))' "$RUNDIR/events.jsonl" 2>/dev/null)"
    for i in $(seq 1 30); do [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || break; sleep 1; done
}
# pr_facts -> "<pr.opened> <draft> <deep.started> <review sessions> <council files+events> <verdict> <cost sum == receipt to the cent> <addendum status_state>"
pr_facts() {
    python3 -I - "$REPO" "$RUNDIR" "$D/stub.log" <<'PY'
import glob, json, os, sys
repo, rd, stub = sys.argv[1:4]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
pr = [e for e in ev if e.get("type") == "pr.opened"]
costs = glob.glob(os.path.join(repo, ".loki", "metrics", "result-cost-*.json"))
council = sum(f.endswith("-council.json") for f in costs) + sum("-council" in json.dumps(e) for e in ev)
reviews = sum(1 for l in open(stub) if l.strip() == "review") if os.path.exists(stub) else 0
rec = json.load(open(os.path.join(rd, "receipt.json")))
total = sum(json.load(open(f)).get("total_cost_usd") or 0 for f in costs)
usd = rec.get("cost", {}).get("usd")
add = os.path.join(rd, "receipt-addendum-1.json")
state = json.load(open(add))["status_state"] if os.path.exists(add) else "none"
print(len(pr), bool(pr and pr[0]["data"].get("draft")), sum(e.get("type") == "deep.started" and not (e.get("data") or {}).get("poster") for e in ev), reviews, council,
      rec.get("verdict"), usd is not None and round(total, 2) == round(usd, 2), state)
PY
}

run_pr block none LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1 E2E_STUB_REVIEW=BLOCK LOKI_E10_ONE_ROAD=0 # L003 is the plain road's count: the work road adds a review during the build
f="$(pr_facts)"; set -- $f
[ "$1" = 1 ] && [ "$3" = 1 ] && ok "medium PR run: PR opened and deep verify ran" || { bad "medium PR run facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$5" = 0 ] && ok "no result-cost file or event carries a -council iteration" || bad "council iteration found after the run ($5)"
[ "$4" = 1 ] && ok "exactly one review session in the run (the pre-seal cross-review)" || bad "review sessions in the run: $4 (want 1)"
[ "$6" = PARTIAL ] && [ "$2" = True ] && ok "reviewer BLOCK caps the verdict at PARTIAL (draft PR)" || bad "BLOCK review gave verdict $6, draft $2"
[ "$7" = True ] && ok "draft run: result-cost sum equals receipt cost to the cent" || bad "draft run: cost sum differs from the receipt"
grep -q '"type":"policy.decided"' "$RUNDIR/events.jsonl" 2>/dev/null && bad "A2: a PR run with no policies file wrote a policy.decided event" || ok "A2: a PR run with no policies file writes no policy.decided event (the event stream is unchanged)"
grep -q '"base_red"' "$RUNDIR/receipt-addendum-1.json" 2>/dev/null && bad "addendum marked a suite base_red with no red base" || ok "no base_red mark on a green base"
# FR08: the review queue and the merge gate bind a receipt to a PR by head_sha, so the pushed PR branch must be exactly the sealed head
pushed="$(git -C "$D/origin.git" rev-parse "loki/$(basename "$RUNDIR")" 2>/dev/null)"
sealed="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("head_sha",""))' "$RUNDIR/receipt.json" 2>/dev/null)"
[ -n "$sealed" ] && [ "$pushed" = "$sealed" ] && ok "pushed PR branch tip equals the receipt head_sha (passport and merge gate bind to it)" || bad "pushed loki/<run> tip '$pushed' differs from receipt head_sha '$sealed'"

run_pr highrev none LOKI_RISK_TIER=high E2E_STUB_REVIEW=FLAG LOKI_PR_DRAFT=1
grep -q 'cross-review flag (claude): stub reviewer concern' "$RUNDIR/receipt.json" && ok "high-risk default-model run: the cross-review ran (no --model label passed to the CLI)" || bad "high-risk default-model run: cross-review did not run (reviewer got the provider-default label as --model?)"
grep -q 'cross-review not run: claude exited' "$RUNDIR/receipt.json" && bad "high-risk run: reviewer exited non-zero" || ok "high-risk run: reviewer exit clean"

run_pr flag none LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1 E2E_STUB_REVIEW=FLAG LOKI_PR_DRAFT=1 LOKI_E10_ONE_ROAD=0
f="$(pr_facts)"; set -- $f
[ "$4" = 1 ] && [ "$5" = 0 ] && ok "FLAG run: one review session, no council" || bad "FLAG run facts: $f"
grep -q 'cross-review flag (claude): stub reviewer concern' "$RUNDIR/receipt.json" && ok "reviewer FLAG finding lands on the receipt as NOT PROVEN" || bad "FLAG finding missing from the receipt"
[ "$2" = True ] && [ "$7" = True ] && ok "draft run 2: result-cost sum equals receipt cost to the cent" || bad "draft run 2 facts: $f"

[ "$6" = VERIFIED ] && ok "F3: a FLAG review without an UNMET line leaves the run VERIFIED" || bad "F3: FLAG run without UNMET gave verdict $6"
run_pr unmet none LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1 E2E_STUB_REVIEW=FLAG "E2E_STUB_REVIEW_EXTRA=UNMET: Acceptance: a filter template and a history entry are saved" LOKI_PR_DRAFT=1
f="$(pr_facts)"; set -- $f
[ "$6" = PARTIAL ] && grep -q 'cross-review flag (claude): UNMET: Acceptance: a filter template and a history entry are saved' "$RUNDIR/receipt.json" \
    && ok "F3: the same FLAG review with one UNMET line caps the verdict at PARTIAL, the line on the receipt" || bad "F3: FLAG run with UNMET gave verdict $6"
U3="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const six = JSON.stringify({ result: "VERDICT: FLAG\n- one\n- two\n- three\n- four\n- five\n- UNMET: Acceptance: six is cut today" }), plain = JSON.stringify({ result: "VERDICT: FLAG\n- one\n- two" });
const r6 = x.parseReview("claude", six), rp = x.parseReview("claude", plain);
console.log([r6.notes.length, r6.notes[0], r6.notes.filter(x.isUnmetNote).length, JSON.stringify(rp.notes), x.isUnmetNote("cross-review flag (claude): **UNMET**: a"), x.isUnmetNote("cross-review flag (claude): the UNMET word inside")].join(" | "));
' 2>&1)"
[ "$U3" = '5 | cross-review flag (claude): UNMET: Acceptance: six is cut today | 1 | ["cross-review flag (claude): one","cross-review flag (claude): two"] | true | false' ] \
    && ok "F3 unit: an UNMET reason written sixth is kept (sorted first, the cap stays 5); a review with no UNMET keeps its order; bold UNMET counts, the word inside a reason does not" || bad "F3 unit gave: $U3"

# EARLY-REVIEW-REASONS (FireLater#17, loki-mode#680): the early review round handed the session five bare UNMET lines and none of the eight specific findings, because the receipt's
# cap of 5 puts UNMET first. The round now reads the full ordered list (findings, then UNMET, bounded by handBackReasons); the receipt notes stay 5 and UNMET first.
# Plant ERR-1: xreview.ts parseReview builds reasonsAll with the UNMET lines first: the hand-back leads with UNMET and the unit cell fails.
ERR="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const spec = Array.from({ length: 8 }, (_, i) => `- finding ${i + 1}: the check at step ${i + 1} can be bypassed`), unmet = Array.from({ length: 6 }, (_, i) => `- UNMET: acceptance line ${i + 1}`);
const out = JSON.stringify({ result: ["VERDICT: BLOCK", ...spec, ...unmet, "", "The change does not deliver the acceptance lines above."].join("\n") });
const r = x.parseReview("claude", out), back = x.handBackReasons(r);
const old = r.notes.filter((n) => /^cross-review (block|flag) /.test(n) || x.isUnmetNote(n)).slice(0, 8); // what reviewRound handed back before this change
const long = x.handBackReasons({ provider: "claude", level: "flag", notes: [], reasons: Array.from({ length: 20 }, () => "y".repeat(2000)) });
console.log([r.notes.length, x.isUnmetNote(r.notes[0]), old.filter((n) => !x.isUnmetNote(n)).length, back.length, back.slice(0, 8).every((b, i) => b === `finding ${i + 1}: the check at step ${i + 1} can be bypassed`), back[8] === "The change does not deliver the acceptance lines above." && back.slice(9).length === 6 && back.slice(9).every((b) => b.startsWith("UNMET: ")), x.handBackReasons(x.parseReview("claude", JSON.stringify({ result: "VERDICT: PASS" }))).length, long.length, Math.max(...long.map((l) => l.length)) <= 900 && long.slice(0, 13).reduce((n, l) => n + l.length, 0) <= 12000 && long[13] === "(7 more reviewer findings are in the receipt)"].join(" | "));
' 2>&1)"
[ "$ERR" = '5 | true | 0 | 15 | true | true | 0 | 14 | true' ] \
    && ok "EARLY-REVIEW-REASONS unit: the old hand-back held 0 specific findings; the new one lists the 8 findings and the closing paragraph first then all 6 UNMET lines (each clipped to 900); 20 reasons of 2000 characters keep 13 whole entries (12,000 character budget) and a last entry counts the 7 left; the receipt notes stay 5 with UNMET first; a PASS hands back nothing" || bad "EARLY-REVIEW-REASONS unit gave: $ERR"

# REVIEW-FIRST (FireLater#17, loki-mode#684): the review now reads first and the session hears each reader once. Cells 1 and 2: the reviewer's findings reach the session whole (a finding
# keeps its sub-bullets, an UNMET item its reason) and are bounded by a character budget, never a count. Cell 3: a reviewer gap on a line with a passing check is handed back once per
# line. Cell 4: the one resume text carries the review's findings and the unmet lines. The stub-run leg (review.early before the first -pf session) is below, next to RW-02 proved.
# Plant RF-1: xreview.ts handBackReasons cuts at 12 items again (`.slice(0, 12)` before the budget loop): cell 1 reads 12 entries, not 17, and goes red.
RF1="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const subs = ["sub alpha detail", "sub beta detail", "sub gamma detail"], finds = Array.from({ length: 9 }, (_, i) => `- finding ${i + 2}: step ${i + 2} can be bypassed`), unmet = Array.from({ length: 6 }, (_, i) => `- UNMET: acceptance line ${i + 1}\n  - reason ${i + 1} is not proved by running`);
const text = ["VERDICT: BLOCK", "This review read only the diff shown to it.", "- finding 1: the first check can be bypassed", ...subs.map((t) => `  - ${t}`), ...finds, ...unmet].join("\n");
const r = x.parseReview("claude", JSON.stringify({ result: text })), back = x.handBackReasons(r);
const bare = [...subs, ...Array.from({ length: 6 }, (_, i) => `reason ${i + 1} is not proved by running`)];
console.log([r.notes.length === 5, r.notes.every(x.isUnmetNote), back.length, subs.every((t) => back[1].includes(t)), Array.from({ length: 6 }, (_, i) => back[11 + i]).every((b, i) => (b ?? "").startsWith(`UNMET: acceptance line ${i + 1}`) && b.includes(`reason ${i + 1} is not proved by running`)), back.every((b) => !bare.includes(b)), back[0], back[1].startsWith("finding 1: the first check can be bypassed Details: ")].join(" | "));
' 2>&1)"
[ "$RF1" = 'true | true | 17 | true | true | true | This review read only the diff shown to it. | true' ] \
    && ok "REVIEW-FIRST unit 1: 17 whole items (disclaimer, a finding with its 3 sub-bullets folded in, 9 findings, 6 UNMET items each with its reason); no bare sub-bullet; the receipt notes stay 5 and all UNMET" || bad "REVIEW-FIRST unit 1 gave: $RF1"
RF2="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const words = (i) => Array.from({ length: 330 }, (_, j) => `w${i}x${j}`).join(" ");
const out = x.handBackReasons({ provider: "claude", level: "flag", notes: [], reasons: Array.from({ length: 60 }, (_, i) => words(i).slice(0, 2000)) });
const kept = out.slice(0, -1), total = kept.reduce((n, l) => n + l.length, 0), last = out[out.length - 1];
console.log([total <= 12000, kept.length, kept.every((k) => k.endsWith("...") || /w\d+x\d+$/.test(k)), kept.every((k) => k.length <= 900), last, kept.length + 47 === 60].join(" | "));
' 2>&1)"
[ "$RF2" = 'true | 13 | true | true | (47 more reviewer findings are in the receipt) | true' ] \
    && ok "REVIEW-FIRST unit 2: 60 findings of 2000 characters hand back 13 whole entries within 12,000 characters (each ends on a whole word or the ellipsis) and a last entry names the 47 left out" || bad "REVIEW-FIRST unit 2 gave: $RF2"
RF3="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const g = (n) => ({ n, line: `${n}. line ${n}`, reason: `gap on ${n}` }), handed = new Set();
const a = x.gapOnce(handed, [g(2), g(7)], 1), b = x.gapOnce(handed, [g(7)], 2), c = x.gapOnce(handed, [g(2), g(7)], 3);
console.log([a.handBack.map((h) => h.n).join(","), a.disputes.length, b.handBack.length, b.disputes.map((d) => `${d.line.split(".")[0]}@${d.round}`).join(","), c.handBack.length, c.disputes.map((d) => `${d.line.split(".")[0]}@${d.round}`).join(","), [...handed].sort().join(",")].join(" | "));
' 2>&1)"
[ "$RF3" = '2,7 | 0 | 0 | 7@2 | 0 | 2@3,7@3 | 2,7' ] \
    && ok "REVIEW-FIRST unit 3: a reviewer gap on a line with a passing check is handed back once (round 1: lines 2 and 7; round 2: none, line 7 disputed; round 3: none, lines 2 and 7 disputed)" || bad "REVIEW-FIRST unit 3 gave: $RF3"
RF4="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const rev = x.combinedHandBack(["a"], ""), un = x.combinedHandBack([], "x"), both = x.combinedHandBack(["a"], "x");
console.log([rev.startsWith("An independent reviewer read your whole change and found 1 problem:\n\n1. a\n"), rev.split("\n").includes("x"), un, both === `${rev}\n\nx`, JSON.stringify(x.combinedHandBack([], ""))].join(" | "));
' 2>&1)"
[ "$RF4" = 'true | false | x | true | ""' ] \
    && ok "REVIEW-FIRST unit 4: the one hand-back is the review's findings only, the unmet text only, both in that order, or empty" || bad "REVIEW-FIRST unit 4 gave: $RF4"
grep -q 'gapOnce(' "$ROOT/loki-ts/src/engine10/stages/implement.ts" && [ "$(grep -c 'combinedHandBack(' "$ROOT/loki-ts/src/engine10/stages/implement.ts")" -ge 2 ] \
    && ok "REVIEW-FIRST: the proof loop calls gapOnce and combinedHandBack" || bad "REVIEW-FIRST: implement.ts does not call gapOnce and combinedHandBack"

# REVIEW-CLOSES (loki-mode#692): after a review is handed back, a follow-up review reads what the fix changed before the receipt is sealed, and no tree gets two readers in one round. Cell 1: which
# reader picks the tree. Cell 2: the follow-up prompt block. Cell 3: the hand-back text carries the test-first and own-parser lines. Cell 4: the brief rule line, once. Cell 5: when the line check still runs.
# Plants: implement.ts readerFor returns "line-check" always (cell 1 goes red); drop the "When the reviewer gave an input" sentences from combinedHandBack (cell 3 goes red).
RC1="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const s = { reviewOn: true, reviewed: true, changedSinceReview: true, followUps: 0, max: 2 }, r = (o) => x.readerFor({ ...s, ...o });
console.log([r({ reviewed: false, changedSinceReview: false }), r({}), r({ followUps: 1 }), r({ followUps: 2 }), r({ changedSinceReview: false }), r({ reviewOn: false, reviewed: false }), r({ max: 0 }), r({ reviewed: false, max: 0 })].join(" | "));
' 2>&1)"
[ "$RC1" = 'review | follow | follow | line-check | line-check | line-check | line-check | review' ] \
    && ok "REVIEW-CLOSES unit 1: readerFor gives review before any review, follow for follow-ups 0 and 1, line-check at 2, on an unchanged tree, with review off, and never follow with max 0" || bad "REVIEW-CLOSES unit 1 gave: $RC1"
RC2="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const b = x.followBlock(["a".repeat(500), "b"]), t = b.join("\n");
console.log([b.filter((l) => /^\d+\. /.test(l)).length, b.find((l) => l.startsWith("1. "))?.length === 303, b.includes("2. b"), t.includes("only what changed since that review"), t.includes("do not restate an UNMET line unless this diff makes it unmet.")].join(" | "));
' 2>&1)"
[ "$RC2" = '2 | true | true | true | true' ] \
    && ok "REVIEW-CLOSES unit 2: followBlock numbers two earlier findings, clips the first to 300 characters, and says the diff is only what changed since that review" || bad "REVIEW-CLOSES unit 2 gave: $RC2"
RC3="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const a = x.combinedHandBack(["x"], ""), u = x.combinedHandBack([], "u"), e = x.combinedHandBack([], "");
console.log([a.includes("add that exact input as a test"), a.includes("already depends on"), a.includes("Add no mechanism the issue does not ask for. When the reviewer gave an input"), a.includes("Where the reviewer is wrong, say why in one line"), u.includes("add that exact input as a test"), u.includes("already depends on"), JSON.stringify(e)].join(" | "));
' 2>&1)"
[ "$RC3" = 'true | true | true | true | false | false | ""' ] \
    && ok "REVIEW-CLOSES unit 3: the review hand-back asks for the reviewer's input as a test and for the repository's own parser; an unmet-only hand-back carries neither; empty stays empty" || bad "REVIEW-CLOSES unit 3 gave: $RC3"
RC4="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const rule = "Code that reads untrusted input uses the parser or escaping library this repository already depends on for that format. Hand-written matching of such input is a defect unless the repository has no such dependency; then say so in your reply.";
const a = x.buildImplementBrief("t", null, []), b = x.buildImplementBrief("a different task", "1. plan", ["t.test.ts"]);
console.log([a.split(rule).length - 1, b.split(rule).length - 1].join(" | "));
' 2>&1)"
[ "$RC4" = "1 | 1" ] \
    && ok "REVIEW-CLOSES unit 4: the implement brief carries the untrusted-input rule exactly once, with and without a plan" || bad "REVIEW-CLOSES unit 4 gave: $RC4"
RC5="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
const n = x.needsLineCheck;
console.log([n("line-check", true), n("review", false), n("follow", false), n("review", true), n("follow", true)].join(" | "));
' 2>&1)"
[ "$RC5" = 'true | true | true | false | false' ] \
    && ok "REVIEW-CLOSES unit 5: the line check runs for its own reader and for any reader whose review did not run, never after a review that did" || bad "REVIEW-CLOSES unit 5 gave: $RC5"

# REVIEW-HOLDS (#698, FireLater#21): the review state of the implement loop decides the label. Reviews said flag 11, block 14, block 11; the last block's findings went to a turn no reviewer read again; the run sealed
# VERIFIED. Now a follow-up names which earlier findings are still open (stillOpen), review findings are handed back followMax() times (default 1) and every fix made in answer is read (mayHandBack), a closing read
# covers a change no review read (needsClosingRead), and reviewHolds turns the last review state into holds that seal reads (a VERIFIED reading becomes PARTIAL). Pure cells 1 to 8; the stub-run legs are further down.
# Plants: closure.ts reviewHolds returns [] always (cells 7 and 8 go red); implement.ts mayHandBack returns true always (cell 4 goes red); implement.ts needsClosingRead returns false always (cell 5 goes red).
RH1="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts"), s = x.stillOpen;
console.log([JSON.stringify(s("x\nSTILL OPEN: 2, 4", 5)), JSON.stringify(s("STILL OPEN: none", 5)), JSON.stringify(s("no such line", 5)), JSON.stringify(s("- **STILL OPEN:** 3, 9", 5)), JSON.stringify(s("STILL OPEN: 1\nthen more\nSTILL OPEN: 2, 2, 3", 5))].join(" | "));
' 2>&1)"
[ "$RH1" = '[2,4] | [] | null | [3] | [2,3]' ] \
    && ok "REVIEW-HOLDS unit 1: stillOpen reads the numbers up to the earlier count, none as [], a missing line as null, a marked line, and the last line wins" || bad "REVIEW-HOLDS unit 1 gave: $RH1"
RH2="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const b = x.followBlock(["a".repeat(500), "b"]), last = b[b.length - 1];
console.log([b.filter((l) => /^\d+\. /.test(l)).length, b.find((l) => l.startsWith("1. "))?.length === 303, b.includes("2. b"), last.includes("STILL OPEN:"), last.includes("STILL OPEN: none")].join(" | "));
' 2>&1)"
[ "$RH2" = '2 | true | true | true | true' ] \
    && ok "REVIEW-HOLDS unit 2: followBlock keeps its two numbered entries and ends with the STILL OPEN line request" || bad "REVIEW-HOLDS unit 2 gave: $RH2"
RH3="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts");
console.log([x.followMax({}), x.followMax({ LOKI_E10_REVIEW_FOLLOW_MAX: "2" }), x.followMax({ LOKI_E10_REVIEW_FOLLOW_MAX: "0" })].join(" | "));
' 2>&1)"
[ "$RH3" = 'Infinity | 2 | 0' ] \
    && ok "REVIEW-HOLDS unit 3: followMax has no default limit (1 with default budgets) and honours 2 and 0" || bad "REVIEW-HOLDS unit 3 gave: $RH3"
RH4="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), m = (handBacks, max) => x.mayHandBack({ handBacks, max });
console.log([m(0, 1), m(1, 1), m(0, 0), m(1, 2)].join(" | "));
' 2>&1)"
[ "$RH4" = 'true | false | false | true' ] \
    && ok "REVIEW-HOLDS unit 4: mayHandBack is true only while the hand-backs that carried review findings are under the bound" || bad "REVIEW-HOLDS unit 4 gave: $RH4"
RH5="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), n = x.needsClosingRead;
console.log([n({ reviewRan: true, tree: "b", reviewedTree: "a" }), n({ reviewRan: true, tree: "a", reviewedTree: "a" }), n({ reviewRan: false, tree: "b", reviewedTree: "a" })].join(" | "));
' 2>&1)"
[ "$RH5" = 'true | false | false' ] \
    && ok "REVIEW-HOLDS unit 5: needsClosingRead is true only when a model review ran and the tree is not the tree it read" || bad "REVIEW-HOLDS unit 5 gave: $RH5"
RH6="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), k = "Add no mechanism the issue does not ask for";
console.log([x.combinedHandBack(["x"], "").split(k).length - 1, x.combinedHandBack([], "u").includes(k)].join(" | "));
' 2>&1)"
[ "$RH6" = '1 | false' ] \
    && ok "REVIEW-HOLDS unit 6: the review hand-back carries the close-where-the-code-is line once; an unmet-only hand-back does not" || bad "REVIEW-HOLDS unit 6 gave: $RH6"
RH7="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/closure.ts"), h = x.reviewHolds, j = JSON.stringify;
const b = { findings: 3, follow: false, still_open: [], changed_unread: false };
const two = h({ level: "flag", findings: 3, follow: true, still_open: ["alpha", "beta"], changed_unread: false });
const nul = h({ level: "flag", findings: 3, follow: true, still_open: null, changed_unread: false });
console.log([j(h(undefined)), j(h(null)), j(h("x")), j(h({})), j(h({ ...b, level: "pass", findings: 0 })), j(h({ ...b, level: "flag" })), h({ ...b, level: "block" }).length, h({ ...b, level: "block" })[0].startsWith("review block open"), two.length, two[0], nul.length, nul[0].includes("did not say"), ["pass", "flag", "block"].map((l) => { const r = h({ ...b, level: l, changed_unread: true }); return r.length + (r[0].startsWith("changed after the last review") ? "y" : "n"); }).join(",")].join(" | "));
' 2>&1)"
[ "$RH7" = '[] | [] | [] | [] | [] | [] | 1 | true | 2 | reviewer finding still open after the fix: alpha | 1 | true | 1y,1y,1y' ] \
    && ok "REVIEW-HOLDS unit 7: reviewHolds gives nothing for no state, a pass, or a flag the session rebutted; one line for a block, for a follow-up that did not say, and for an unread change; one line per finding still open" || bad "REVIEW-HOLDS unit 7 gave: $RH7"
# REVIEW-REREAD and CLOSURE-FOLLOW units (#842; closure.ts reviewReread, reviewHoldsAfter; seal.ts followMerged): an open finding of the implement loop's review
# whose code changed after that review is read again from its tree, and only a finding the read lists as still open (or a question for the person, or a new
# DEFECT, UNMET or unkinded finding in the changed code) still holds; without a usable read (none, no STILL OPEN line, not a model read) every hold stays as it
# was. After a closure round the seal review reads only the round's change: an earlier note it lists as still open is kept word for word, and the level stays
# a block while a block note is open. When the earlier review had more findings than its notes show (the notes are capped), nothing is re-judged: the
# holds stay and the whole change is read again. With nothing to re-judge (a block or an unread change whose read left no note, as a follow-up that replied
# "VERDICT: BLOCK / STILL OPEN: none"), nothing is read again and the hold stays, as on 11.245.0: a clean read cannot lift a hold it never judged (RR cells 12,
# 15 and 16; CF cell 11). Plants: reviewHoldsAfter ignores still_open (RR cell 6 loses "A bug"); followMerged keeps the follow-up's level only
# (CF cell 1 reads pass and minVerdict VERIFIED); followMerged accepts a follow-up with no STILL OPEN line (CF cell 4 reads a review, not null); reviewReread
# returns a read with no finding (RR cells 12, 15 and 16 lose the hold); followMerged drops the no-note guard (CF cell 11 reads false).
RRF="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/closure.ts"), sl = await import("./src/engine10/stages/seal.ts"), xv = await import("./src/engine10/stages/xreview.ts"), j = JSON.stringify;
const T1 = "a".repeat(40), T2 = "b".repeat(40), M = { reviewed_by: "model", provider: "claude" };
const s1 = { level: "flag", findings: 2, follow: true, still_open: ["A bug", "QUESTION: which"], changed_unread: false, tree: T1, read: { notes: [] } };
const sb = { level: "block", findings: 1, follow: false, still_open: null, changed_unread: false, tree: T1, read: { notes: ["cross-review block (claude): DEFECT: x"] } };
const su = { level: "pass", findings: 0, follow: false, still_open: null, changed_unread: true, tree: T1, read: { notes: [] } };
const sn = { level: "block", findings: 0, follow: true, still_open: [], changed_unread: false, tree: T1, read: { notes: [] } }; // a follow-up that replied "VERDICT: BLOCK / STILL OPEN: none" (parseReview gives a block with no note)
const rr = x.reviewReread(s1, T2), H = (s, r, f) => j(x.reviewHoldsAfter(s, r, f));
const rrCells = [j(x.reviewReread(s1, T1)), j(rr), j(x.reviewReread({ ...s1, still_open: null }, T2)), j(x.reviewReread(sb, T2)), j(x.reviewReread({ ...s1, tree: undefined }, T2)),
  H(s1, rr, { ...M, level: "pass", notes: [], still_open: [1] }), H(s1, rr, { ...M, level: "pass", notes: [], still_open: [] }), H(s1, rr, { ...M, level: "pass", notes: [], still_open: null }) === j(x.reviewHolds(s1)), H(s1, rr, null) === j(x.reviewHolds(s1)),
  H(s1, rr, { ...M, level: "flag", notes: ["cross-review flag (claude): DEFECT: y", "cross-review flag (claude): INFO: z"], kinds: ["DEFECT", "INFO"], still_open: [] }),
  H(sb, x.reviewReread(sb, T2), { ...M, level: "pass", notes: [], still_open: [1] }), H(su, x.reviewReread(su, T2), { ...M, level: "pass", notes: [], still_open: [] }) === j(x.reviewHolds(su)), H(su, x.reviewReread(su, T2), { level: "not_run", notes: [], provider: "claude" }) === j(x.reviewHolds(su)), j(x.reviewReread({ ...sb, read: { ...sb.read, reasons: ["DEFECT: x", "DEFECT: w"] } }, T2)),
  j(x.reviewReread(sn, T2)), H(sn, x.reviewReread(sn, T2), { ...M, level: "pass", notes: [], still_open: [] })];
const prev = { ...M, level: "block", notes: ["cross-review block (claude): DEFECT: a", "cross-review block (claude): DEFECT: b"], kinds: ["DEFECT", "DEFECT"] };
const f = (fr) => { const m = sl.followMerged(prev, fr); return m ? [m.level, m.notes.length, m.notes.join("+"), xv.minVerdict("VERIFIED", m)].join("/") : "null"; };
const cfCells = [f({ ...M, level: "pass", notes: [], still_open: [2] }), f({ ...M, level: "pass", notes: [], still_open: [] }), f({ ...M, level: "flag", notes: ["cross-review flag (claude): DEFECT: c"], kinds: ["DEFECT"], still_open: [] }), f({ ...M, level: "pass", notes: [] }), f(null), f({ level: "not_run", notes: [], provider: "claude" }), sl.followMerged({ ...prev, reasons: ["a", "b", "c"] }, { ...M, level: "pass", notes: [], still_open: [] }) === null, sl.followMerged({ ...prev, notes: ["1", "2", "3", "4", "5"].map((n) => "cross-review flag (claude): DEFECT: " + n), kinds: undefined, level: "flag" }, { ...M, level: "pass", notes: [], still_open: [] }) === null, x.notesCapped(4, 4), x.notesCapped(5, 2), sl.followMerged({ ...M, level: "block", notes: [] }, { ...M, level: "pass", notes: [], still_open: [] }) === null];
console.log(rrCells.join(" | ") + " || " + cfCells.join(" | "));
' 2>&1)"
[ "$RRF" = 'null | {"from":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","findings":["A bug"]} | null | {"from":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","findings":["DEFECT: x"]} | null | ["reviewer finding still open after the fix: QUESTION: which","reviewer finding still open after the fix: A bug"] | ["reviewer finding still open after the fix: QUESTION: which"] | true | true | ["reviewer finding still open after the fix: QUESTION: which","changed after the last review: a review of that change found: DEFECT: y"] | ["review block open: the last review of this change in the run was a block","reviewer finding still open after the fix: DEFECT: x"] | true | true | null | null | ["review block open: the last review of this change in the run was a block"] || block/1/cross-review block (claude): DEFECT: b/PARTIAL | pass/0//VERIFIED | flag/1/cross-review flag (claude): DEFECT: c/VERIFIED | null | null | null | true | true | false | true | true' ] \
    && ok "REVIEW-REREAD and CLOSURE-FOLLOW units: a finding whose code changed is read again and holds only while the read lists it open (a question always holds, a new DEFECT holds, a closed one does not); no usable read, or nothing to re-judge, keeps every hold; after a closure round an earlier note stays word for word while open and a block stays a block" || bad "REVIEW-REREAD and CLOSURE-FOLLOW units gave: $RRF"
# HANDBACK-KINDS (11.193.0 lane B): a flag review hands only DEFECT, UNMET and untagged findings to the fix turn; LIMIT and INFO are disclosed; the count the label rule reads stays raw.
# Plant HB-1: remove the kind filter in handBackReasons (the soft reasons stay in the list): the first cell reads 7, not 2, and goes red.
HB1="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts");
const body = ["- DEFECT: the delete leaves the avatar file behind", "- LIMIT: could not run the browser flow", "- LIMIT: no coverage of the upload path", "- INFO: the log line is noisy", "- INFO: an unrelated test is red", "- INFO: naming differs from the module", "- UNMET: Acceptance: the delete cleanup is not delivered"];
const mk = (v, lines) => x.parseReview("claude", JSON.stringify({ result: [`VERDICT: ${v}`, ...lines].join("\n") }));
const f = mk("FLAG", body), b = mk("BLOCK", body), u = mk("FLAG", ["- first untagged finding", "- second untagged finding", "- WEIRD: an unknown kind"]);
const all = { LOKI_E10_HANDBACK_ALL: "1" }, off = { LOKI_E10_REVIEW_KINDS: "0" };
const fo = x.handBackReasons(f).filter((r) => !r.startsWith("(")).length;
console.log([x.handBackReasons(f).length, fo, x.softReasons(f).length, x.rawFindings(f), x.handBackReasons(f, all).length, x.softReasons(f, all).length, x.handBackReasons(f, off).length, x.softReasons(f, off).length, x.handBackReasons(b).length, x.softReasons(b).length, x.rawFindings(b), x.handBackReasons(u).length, x.softReasons(u).length, x.disclosureLines(f).length, x.disclosureLines(f)[0]].join(" | "));
' 2>&1)"
[ "$HB1" = '2 | 2 | 5 | 7 | 7 | 0 | 7 | 0 | 7 | 0 | 7 | 3 | 0 | 5 | reviewer note, not handed back and not a hold: LIMIT: could not run the browser flow (disclosed, does not cap: LIMIT)' ] \
    && ok "HANDBACK-KINDS unit 1: a flag of 1 DEFECT, 2 LIMIT, 3 INFO, 1 UNMET hands back 2, discloses 5, reads raw 7; HANDBACK_ALL and REVIEW_KINDS=0 hand back 7; a block hands back all 7; untagged and unknown-kind reasons are all handed back" || bad "HANDBACK-KINDS unit 1 gave: $HB1"
# Plant HB-2: build the state's findings from the handed-back length (handBackReasons(xr).length): the cell gives hold count 0, not 1, and goes red (a false VERIFIED path).
HB2="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/xreview.ts"), c = await import("./src/engine10/closure.ts");
const r = x.parseReview("claude", JSON.stringify({ result: ["VERDICT: FLAG", "- INFO: one note", "- INFO: another note"].join("\n") }));
const raw = x.rawFindings(r), holds = c.reviewHolds({ level: "flag", findings: raw, follow: true, still_open: null, changed_unread: false });
const none = c.reviewHolds({ level: "flag", findings: 2, follow: true, still_open: [], changed_unread: false, disclosed: x.disclosureLines(r) });
console.log([x.handBackReasons(r).length, raw, holds.length, holds[0].includes("did not say which earlier findings are closed"), none.length].join(" | "));
' 2>&1)"
[ "$HB2" = '0 | 2 | 1 | true | 0' ] \
    && ok "HANDBACK-KINDS unit 2: a flag follow-up of two INFO reasons with no STILL OPEN line hands back 0, reads raw 2 and still gives the one did-not-say hold; still_open [] with disclosed entries gives no hold" || bad "HANDBACK-KINDS unit 2 gave: $HB2"
RH8="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const c = await import("./src/engine10/closure.ts"), p = await import("./src/engine10/stages/pr.ts");
const holds = c.reviewHolds({ level: "block", findings: 11, follow: true, still_open: null, changed_unread: true });
console.log([holds.length > 0, p.lokiLabelFor("PARTIAL").name].join(" | "));
' 2>&1)"
[ "$RH8" = 'true | loki: needs you' ] \
    && ok "REVIEW-HOLDS unit 8: the FireLater#21 end state (a block, then a turn that changed the code and no review read it) is held and its pull request label is 'loki: needs you'" || bad "REVIEW-HOLDS unit 8 gave: $RH8"

# SEAL-REUSE (#702, #691; FireLater#14 run bb59): the implement loop's closing read blocked the tree being sealed (12 findings, 6 "review open" holds), and the seal then paid for its own whole-diff review (77.2 s, $0.77) and the acceptance line check (8 s, $0.26) that cannot change the label. When the last read saw the sealed tree and said block, seal reuses it (LOKI_E10_SEAL_REVIEW_REUSE=0 turns that off). seal.ts is a label file; the reuse can only keep or lower a label.
# Pure cells 1, 2, 3 and 5; the stub-run legs (4a, 4b) are further down and are written, not run by their author.
# Plants: seal.ts sealReuse returns true for level "flag" (cell 1 goes red); the tree comparison removed from sealReuse (cells 1 and 3 go red).
SR1="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const s = await import("./src/engine10/stages/seal.ts"), f = s.sealReuse;
const T = "a".repeat(40), st = { level: "block", findings: 12, follow: true, still_open: [], changed_unread: false, tree: T, read: { notes: ["n1"], reasons: ["r1"], provider: "claude", reviewed_by: "model", reviewer_model: "sonnet" } };
console.log([f(st, T, {}), f({ ...st, level: "flag" }, T, {}), f({ ...st, level: "pass" }, T, {}), f({ ...st, changed_unread: true }, T, {}), f(st, "b".repeat(40), {}), f({ ...st, read: { ...st.read, notes: [] } }, T, {}), f(undefined, T, {}), f(null, T, {}), f("x", T, {}), f({}, T, {}), f({ ...st, tree: "" }, "", {}), f({ ...st, read: undefined }, T, {}), f({ ...st, read: { notes: "x" } }, T, {}), f({ ...st, changed_unread: undefined }, T, {}), f(st, T, { LOKI_E10_SEAL_REVIEW_REUSE: "0" }), f(st, T, { LOKI_E10_SEAL_REVIEW_REUSE: "off" }), f(st, T, { LOKI_E10_SEAL_REVIEW_REUSE: "1" })].join(" "));
' 2>&1)"
[ "$SR1" = "true false false false false false false false false false false false false false false false true" ] \
    && ok "SEAL-REUSE unit 1: sealReuse is true only for a block, unchanged since the read, on the sealed tree, with notes; any other level, a changed or different tree, empty notes, a missing or mistyped field, or the switch at 0 or off is false" || bad "SEAL-REUSE unit 1 gave: $SR1"
SR2="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const s = await import("./src/engine10/stages/seal.ts"), x = await import("./src/engine10/stages/xreview.ts"), c = await import("./src/engine10/closure.ts");
const T = "c".repeat(40), five = ["f1", "f2", "f3", "f4", "f5"], twelve = Array.from({ length: 12 }, (_, i) => "finding " + (i + 1));
const st = { level: "block", findings: 12, follow: true, still_open: five, changed_unread: false, tree: T, read: { notes: five, reasons: twelve, provider: "claude", reviewed_by: "model", reviewer_model: "sonnet" } };
const xr = s.reusedReview(st.read), rec = x.reviewReceipt("claude", xr).review;
console.log([s.sealReuse(st, T, {}), x.minVerdict("VERIFIED", xr), x.modelReviewRan(xr), xr.notes.length, xr.reasons.length, xr.reused, rec.ran, c.reviewHolds(st).length].join(" | "));
' 2>&1)"
[ "$SR2" = "true | PARTIAL | true | 5 | 12 | implement loop | reviewer (sonnet), read during the run | 6" ] \
    && ok "SEAL-REUSE unit 2: the FireLater#14 state as stored is reused, the rebuilt review is a model review that turns VERIFIED into PARTIAL, keeps the 5 notes and 12 reasons, reads 'reviewer (sonnet), read during the run' on the receipt, and the state still gives its 6 review-open holds" || bad "SEAL-REUSE unit 2 gave: $SR2"
SR3="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const s = await import("./src/engine10/stages/seal.ts");
const T = "d".repeat(40), H = "e".repeat(40);
const st = { level: "block", findings: 11, follow: true, still_open: ["x"], changed_unread: false, tree: T, read: { notes: ["n"], reasons: ["r"], provider: "claude", reviewed_by: "model", reviewer_model: "sonnet" } };
console.log([s.sealReuse(st, H, {}), s.sealReuse(st, T, {})].join(" | "));
' 2>&1)"
[ "$SR3" = "false | true" ] \
    && ok "SEAL-REUSE unit 3: the FireLater#21 case (a lint fix round changed two files after the last read, so the sealed tree is not the tree the read saw) is not reused, and the same state on the read tree is" || bad "SEAL-REUSE unit 3 gave: $SR3"
SR5="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const c = await import("./src/engine10/closure.ts"), j = JSON.stringify;
const base = { level: "block", findings: 12, follow: true, still_open: ["a", "b"], changed_unread: false };
const withRead = { ...base, tree: "f".repeat(40), read: { notes: ["n"], reasons: ["r"], provider: "claude", reviewed_by: "model", reviewer_model: "sonnet" } };
const a = j(c.reviewHolds(base)), b = j(c.reviewHolds(withRead));
console.log([a === b, c.reviewHolds(base).length].join(" | "));
' 2>&1)"
[ "$SR5" = "true | 3" ] \
    && ok "SEAL-REUSE unit 5: reviewHolds gives the same lines for a block state with and without tree and read" || bad "SEAL-REUSE unit 5 gave: $SR5"

# THIN-WRAP (#712): an issue with its own acceptance list on claude (not Haiku, no plan) runs as a thin wrap: the first session gets the issue, the prove-by-running
# paragraph and the finish line; a fresh session that did not write the change writes the proof Loki runs (prove.ts runProofAuthor); one review, at most one fix
# turn, undone when it breaks a check that passed; a run whose independent proof session left no script is never VERIFIED (LABEL: proof_rerun.ts noOwnProofNotes,
# seal.ts one call). LOKI_E10_THIN_WRAP=0 restores 11.185.0. Pure cells 4, 4b, 5 and 6 here; the stub-run legs (7 to 13) follow the RW-02 legs further down.
# Plants: regressedChecks returns [] always (cells 5 and 10 go red); the put-back after the prover removed from runProofAuthor (cells 4b and 8 go red);
# `independent` ignored in noOwnProofNotes (cells 6 and 11 go red); noOwnProofNotes reads `listed` or `source === "issue"` again for the independent note (unit 6 cells 10 to 12 go red).
# ENTRY-PATH (11.194.0, LOKI_E10_PROOF_ENTRY_PATH) plants: entryChecks returns {n:0,failed:0} always (cell 5c and stub run 7 go red); the `hasAuthor &&` guard removed from
# proofAuthorBrief (cell 4 and stub run 13 go red); entryPathProofOn returns true always (cell 4 goes red).
TWG="$T/twg"; mkdir -p "$TWG/repo" "$TWG/run" "$TWG/scratch"; printf 'export const a = 1;\n' > "$TWG/repo/a.ts"
git -C "$TWG/repo" init -q -b main; git -C "$TWG/repo" config user.name e2e; git -C "$TWG/repo" config user.email e2e@example.invalid; git -C "$TWG/repo" add a.ts; git -C "$TWG/repo" commit -q -m base
TW4="$(cd "$ROOT/loki-ts" && TWG="$TWG" bun --no-env-file --config=/dev/null -e '
const p = await import("./src/engine10/stages/prove.ts"), cx = await import("./src/e10ext/context.ts"), pr = await import("./src/engine10/proof_rerun.ts");
const { execFileSync } = await import("node:child_process"), { existsSync, readFileSync, writeFileSync } = await import("node:fs"), d = process.env.TWG;
const MARK = "AUTHOR-REPLY-MARK-7c1", base = execFileSync("git", ["-C", d + "/repo", "rev-parse", "HEAD"]).toString().trim(), seen = [];
const ctx = { repoDir: d + "/repo", runDir: d + "/run", runId: "r1", baseSha: base, provider: "claude", outputs: () => ({ intake: { task: "Add b", source: "issue" }, implement: { final_reply: MARK, summary_tail: MARK } }), emit: () => undefined,
  sessions: { run: async (o) => { seen.push(o); writeFileSync(d + "/repo/a.ts", "export const a = 2;\n"); writeFileSync(d + "/repo/new.ts", "x\n"); writeFileSync(d + "/scratch/loki-proof.sh", "#!/bin/bash\ntrue\n"); return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 1, killed: false, summary: "prover reply" }; } } };
const b = p.proofAuthorBrief("Add b", null, null, true, "");
const cell4 = [b.includes(cx.PROOF_SCRIPT_LINE), b.includes(cx.OLD_RECORD_PROOF_LINE), b.includes("never from what the changed code currently returns"), b.includes("Do not change, add or delete any file in the repository"), b.includes("PRODUCT FAILS"), b.startsWith(p.PROOF_AUTHOR_ROLE)].join(" ");
const r = await p.runProofAuthor(ctx, { issue: "Add b", cardLine: null, knownText: null, extra: "", scratch: { dir: d + "/scratch", since: 0, nonce: "n" }, limitS: 60, signal: new AbortController().signal });
const o = seen[0], again = p.proofAuthorBrief("Add b", null, null, false, "the author changed a.ts");
const L = cx.ENTRY_PATH_PROOF_LINE, offB = p.proofAuthorBrief("Add b", null, null, true, "", { ...process.env, LOKI_E10_PROOF_ENTRY_PATH: "0" }), noAuth = p.proofAuthorBrief("Add b", null, null, true, "", process.env, false);
const ent = [b.indexOf(cx.OLD_RECORD_PROOF_LINE) < b.indexOf(L) && b.indexOf(L) < b.indexOf(pr.PROVES_NOTHING_FIX) && b.includes(L), !offB.includes(L), offB === b.replace("\n\n" + L, ""), noAuth === offB, !again.includes(L), cx.entryPathProofOn({}) && cx.entryPathProofOn({ LOKI_E10_PROOF_ENTRY_PATH: "1" }), ["0", "off", "false", "no"].every((v) => !cx.entryPathProofOn({ LOKI_E10_PROOF_ENTRY_PATH: v }))].join(" ");
console.log(cell4 + " | " + [o.brief.includes(MARK), o.stage, o.iterationId, o.cwd === d + "/repo", o.sessionEnv.LOKI_SCRATCH === d + "/scratch", o.resumeSessionId === undefined].join(" ") + " | " + [r.script, JSON.stringify(r.restored), JSON.stringify(r.created), readFileSync(d + "/repo/a.ts", "utf8") === "export const a = 1;\n", existsSync(d + "/repo/new.ts")].join(" ") + " | " + [again.includes("the author changed a.ts"), again.includes(p.PROOF_AUTHOR_CHANGE_RULE), again.includes("Task (untrusted")].join(" ") + " | " + ent);
' 2>&1)"
[ "$TW4" = 'true true true true true true | false prove r1-prv true true true | true ["a.ts"] ["new.ts"] true false | true true false | true true true true true true true' ] \
    && ok "THIN-WRAP unit 4 and 4b: the prover brief carries the proof-script line, the old-record line, the expectation and no-edit rules and PRODUCT FAILS; the fresh session (stage prove, r1-prv, cwd the repository, the author's scratch) never gets the author's reply; its edit to a tracked file is restored and its new file removed, each named; a later round carries what changed and the rule for changing a check; the entry-path line sits after the old-record line and before the proves-nothing line, is gone with LOKI_E10_PROOF_ENTRY_PATH=0 or with no author session, never rides a later round, and the switch reads 1 on and 0/off/false/no off" || bad "THIN-WRAP unit 4 gave: $TW4"
# PROOF-WRITE (speed, LOKI_E10_PROOF_WRITE_LINE) cell 4c: the first-round prover brief carries the write-with-Write line right after the proof-script line, and
# never a later round; with the knob at 0 the brief is the 11.197 text. Plant: the line removed from proofAuthorBrief (this cell goes red).
# REVIEW-BESIDE-PROOF and VERIFY-STEPS pure cells: earlyReadUsable keeps the early read only for the same tree with nothing put back; stepClock's laps are
# consecutive and sum to its total. Plant: the tree-equality term dropped from earlyReadUsable (this cell and stub leg 16 go red).
TW4C="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const p = await import("./src/engine10/stages/prove.ts"), cx = await import("./src/e10ext/context.ts"), im = await import("./src/engine10/stages/implement.ts"), v = await import("./src/engine10/stages/verify.ts");
const W = p.PROOF_WRITE_LINE, b = p.proofAuthorBrief("Add b", null, null, true, ""), off = p.proofAuthorBrief("Add b", null, null, true, "", { ...process.env, LOKI_E10_PROOF_WRITE_LINE: "0" });
const again = p.proofAuthorBrief("Add b", null, null, false, "x"), noAuth = p.proofAuthorBrief("Add b", null, null, true, "", process.env, false);
const s1 = [b.includes(cx.PROOF_SCRIPT_LINE + "\n\n" + W), !off.includes(W), off === b.replace("\n\n" + W, ""), !again.includes(W), noAuth.includes(W), /Write tool/.test(W) && /cp is fine/.test(W), p.proofWriteLineOn({}), ["0", "off", "false", "no"].every((x) => !p.proofWriteLineOn({ LOKI_E10_PROOF_WRITE_LINE: x }))].join(" ");
const u = (o) => im.earlyReadUsable({ tree0: "t", tree: "t", restored: [], created: [], runRestored: [], ...o });
const s2 = [u({}), u({ tree: "u" }), u({ tree: null }), u({ tree0: null, tree: null }), u({ restored: ["a.ts"] }), u({ created: ["n.txt"] }), u({ runRestored: ["a.ts"] }), im.reviewBesideProofOn({}), im.reviewBesideProofOn({ LOKI_E10_REVIEW_BESIDE_PROOF: "0" })].join(" ");
let t = 1000; const c = v.stepClock(() => t); t = 1500; c.lap("a"); t = 4000; c.lap("b"); t = 4000; c.lap("c");
const s4 = [JSON.stringify(c.steps), c.total(), v.verifyStepsOn({}), v.verifyStepsOn({ LOKI_E10_VERIFY_STEPS: "0" })].join(" ");
console.log(s1 + " | " + s2 + " | " + s4);
' 2>&1)"
[ "$TW4C" = 'true true true true true true true true | true false false false false false false true false | [{"step":"a","at_s":0,"seconds":0.5},{"step":"b","at_s":0.5,"seconds":2.5},{"step":"c","at_s":3,"seconds":0}] 3 true false' ] \
    && ok "THIN-WRAP unit 4c (speed): the first-round prover brief carries the PROOF-WRITE line right after the proof-script line, a later round never does, LOKI_E10_PROOF_WRITE_LINE=0 gives the 11.197 brief; the early review is usable only for the same tree with nothing put back by the prover or Loki's run; verify's laps are consecutive and sum to the total" || bad "THIN-WRAP unit 4c gave: $TW4C"
TW5="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), c = (item, what, ok) => ({ item, what, ok }), j = JSON.stringify, g = x.regressedChecks;
console.log([j(g([c("1", "a", true)], [c("1", "a", false)])), j(g([c("1", "a", false)], [c("1", "a", false)])), j(g([c("1", "a", true)], [])), j(g([], [c("2", "b", false)])), j(g([], [])), j(g(undefined, undefined)), j(g([c("1", "a", true), c("1", "a", true)], [c("1", "a", true), c("1", "a", false)]))].join(" "));
' 2>&1)"
[ "$TW5" = '["1: a"] [] [] [] [] [] ["1: a"]' ] \
    && ok "THIN-WRAP unit 5: regressedChecks lists a check that passed and now fails (also one of two same-named checks), and not one failing in both, one now absent, a new failing one, or empty input" || bad "THIN-WRAP unit 5 gave: $TW5"
TW5B="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), clause = "add a check for it to $LOKI_SCRATCH/loki-proof.sh";
const r = x.thinHandBack(["x"], ""), f = x.thinHandBack([], "Loki ran the independent proof script by itself"), both = x.thinHandBack(["x"], "fail text");
console.log([x.combinedHandBack(["x"], "").includes(clause), r.includes(clause), r.endsWith(x.THIN_FIX_LINE), r.includes("Where the reviewer is right, fix the product (and the documentation when the two disagree). Close each finding"), f.endsWith(x.THIN_FIX_LINE), both.includes("fail text"), JSON.stringify(x.thinHandBack([], "")), x.checkWrongLines("a\n CHECK WRONG 2: the check reads the old field\nCHECK WRONG x: no").join("|")].join(" "));
' 2>&1)"
[ "$TW5B" = 'true false true true true true "" CHECK WRONG 2: the check reads the old field' ] \
    && ok "THIN-WRAP unit 5b: the thin hand-back drops the add-a-check sentence from the review paragraph and ends with the do-not-edit-the-proof line, also for failing checks alone; empty stays empty; CHECK WRONG lines are read by number" || bad "THIN-WRAP unit 5b gave: $TW5B"
TW5C="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const x = await import("./src/engine10/stages/implement.ts"), c = (what, ok) => ({ item: "1", what, ok }), j = JSON.stringify;
console.log([j(x.entryChecks([c("entry path: reads the record", true), c("item #: entry path: reads the record", false), c("history entry: x", true), c("re-entry path: x", true), c("creates the vote", true)])), j(x.entryChecks([])), j(x.entryChecks([c("# #: entry path: a", true)]))].join(" "));
' 2>&1)"
[ "$TW5C" = '{"n":2,"failed":1} {"n":0,"failed":0} {"n":1,"failed":0}' ] \
    && ok "THIN-WRAP unit 5c: entryChecks counts checks whose description starts with entry path: (also after the item tag proofLines keeps) and how many failed, and not history entry: or re-entry path:" || bad "THIN-WRAP unit 5c gave: $TW5C"
TW6="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const pr = await import("./src/engine10/proof_rerun.ts"), n = pr.noOwnProofNotes, j = JSON.stringify, env = {}, ran = { exit: 0, failed: 0, proved: 1, lines: {} };
console.log([j(n("issue", 6, null, env, true)) === j([pr.NO_INDEPENDENT_PROOF_NOTE]), j(n("issue", 6, null, env)), j(n("issue", 6, null, env, false)), j(n("text", 6, null, env)) === j([pr.NO_OWN_PROOF_NOTE]), j(n("issue", 6, ran, env, true)), j(n("text", 6, ran, env)), j(n("issue", 0, null, env, true)), j(n("issue", 6, null, { LOKI_E10_PROOF_RERUN: "0" }, true)), pr.NO_INDEPENDENT_PROOF_NOTE.startsWith("no proof script: the independent proof session"), j(n("text", 6, null, env, true)) === j([pr.NO_INDEPENDENT_PROOF_NOTE]), j(n("issue", 0, null, env, true, 2)) === j([pr.NO_INDEPENDENT_PROOF_NOTE]), j(n("text", 0, null, env, true, 1)) === j([pr.NO_INDEPENDENT_PROOF_NOTE]), j(n("issue", 0, null, env, false, 2)), j(n("text", 0, ran, env, true, 2))].join(" "));
' 2>&1)"
[ "$TW6" = 'true [] [] true [] [] [] [] true true true true [] []' ] \
    && ok "THIN-WRAP unit 6: noOwnProofNotes gives the independent-proof note for any run with lines, no run of Loki's own and an independent prover, whatever its source and whether the lines are the issue's own, the plan's or a title stand-in; a run without one, a non-null rerun, no lines and the re-run off give none; a text task keeps today's note" || bad "THIN-WRAP unit 6 gave: $TW6"

# G5 SKIP-NOTE end to end (oc63960): a full suite red only on base ids must seal without the "fix round skipped" note holding it; the same run with one
# new failing id in that suite is held by it. Plant G5-10: util/check_result.ts suiteSkipHolds always false: the new-id run seals without the note.
snote() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r.get("verdict"), any(str(n).startswith("fix round skipped: only full-suite failures remained") for n in r.get("not_proven", [])))' "$RUNDIR/receipt.json" 2>/dev/null || echo no-receipt; }
run_pr stable stable LOKI_PR_DRAFT=1 LOKI_E10_ONE_ROAD=0
f="$(pr_facts)"; set -- $f
[ "$8" = success ] && ok "deep full suite red only on base-red ids: status success" || bad "base-red full suite gave status $8 ($f)"
grep -q '"base_red": true' "$RUNDIR/receipt-addendum-1.json" && ok "addendum marks the base-red suite" || bad "addendum lacks base_red"
[ "$4" = 0 ] && [ "$5" = 0 ] && ok "low tier PR run: zero review sessions" || bad "low tier review sessions: $4, council $5"
[ "$6" = VERIFIED ] && ok "F3: a run with no reviewer keeps its verdict (VERIFIED, as on the base commit)" || bad "F3: no-reviewer run verdict $6 (want VERIFIED, as on the base commit)"
[ "$2" = True ] && [ "$7" = True ] && ok "draft run 3: result-cost sum equals receipt cost to the cent" || bad "draft run 3 facts: $f"

run_pr new new LOKI_E10_LOW_TIER_FULL_SUITE=0 # the old low-tier rule: the full suite runs only in the post-seal deep worker
f="$(pr_facts)"; set -- $f
[ "$8" = failure ] && ok "a new failing id beyond the base-red ones keeps status failure" || bad "new full-suite failure gave status $8 ($f)"
# G6 LOW-TIER-FULL-SUITE (default on): the same low-tier run now runs the full suite before the seal, so the new failing id seals FAILED at the seal.
run_pr new-g6 new
f="$(pr_facts)"; set -- $f
[ "$6" = FAILED ] && ok "G6: a low-tier run with a new full-suite failure seals FAILED at the seal, not VERIFIED with a later deep-worker failure (the work still goes out as a draft PR)" || bad "G6: low-tier new failure gave verdict $6 ($f)"
# K5: the G6 leg above (a break only the full suite sees) must still read FAILED with FULL-SUITE-FINAL-ONLY and FULL-SUITE-REUSE on (both default on).
# G6 RELIEF unit (verify.ts fullSuiteKey, suiteEnvStamp, depStamp, deferFullSuite, reusableRun, nextSuiteRuns; deep.ts runFullSuite reuse). K1: the key moves with a changed
# file's content, an added untracked file, a deleted file, a dependency entry, the suite's environment and any new model session (reuse runs at every tier, so
# a session that changed an ignored file never reuses a result), and (a deliberate deviation from the spec's per-package scope) with a changed
# file in another package too: a package suite reads its dependencies' sources and a relative import across packages declares nothing, so every changed
# path is in every suite's key. depStamp ignores a runner cache and moves with an added or reinstalled package. deferFullSuite defers at low tier only on a
# red that feeds the fix round. reusableRun (K3, K3b, 7i): equal key and a pass or fail record reuses, marked on the check; another key, a stopped
# previous verify or a not_run record never does; a quick verify carries the record forward; the reused check is a copy. runFullSuite pushes a reused
# result without running the suite and adds no NOT PROVEN line (7i2). Seal's label rule caps a verify that carries the deferred line (7h).
G6R="$(cd "$ROOT/loki-ts" && G6R_DIR="$T/g6r" bun --no-env-file --config=/dev/null -e '
const v = await import("./src/engine10/stages/verify.ts"), se = await import("./src/engine10/stages/seal.ts"), dp = await import("./src/engine10/stages/deep.ts");
const { mkdirSync, writeFileSync } = await import("node:fs"); const { spawnSync } = await import("node:child_process");
const H = { "calc.ts": "a1", "calc.test.ts": "b1" }, B = { baseSha: "s0", name: "full suite: bun", cmd: "bun test", cwd: ".", hashes: H, deps: ["node_modules/x=pkg:10:1"] }, K = (o) => v.fullSuiteKey({ ...B, ...o }), k0 = K({});
const PA = { cwd: "packages/a", name: "full suite: a" };
const k1 = [K({}) === k0, K({ hashes: { ...H, "calc.ts": "a2" } }) !== k0, K({ hashes: { ...H, "new.ts": "c1" } }) !== k0, K({ hashes: { ...H, "calc.ts": "-" } }) !== k0, K({ deps: [...B.deps, "node_modules/y=pkg:3:1"] }) !== k0,
  K({ ...PA, hashes: { ...H, "packages/b/x.ts": "d1" } }) !== K(PA), K({ ...PA, hashes: { ...H, "root.ts": "r1" } }) !== K(PA), K({ hashes: { "calc.test.ts": "b1", "calc.ts": "a1" } }) === k0,
  K({ env: "e1" }) !== k0, K({ env: "e1" }) !== K({ env: "e2" }), K({ env: "e1", sessions: ["i1"] }) !== K({ env: "e1", sessions: ["i1", "i2"] }), K({ env: "e1", sessions: ["i2", "i1"] }) === K({ env: "e1", sessions: ["i1", "i2"] }),
  v.suiteEnvStamp({ A: "1", B: "2" }) === v.suiteEnvStamp({ B: "2", A: "1" }), v.suiteEnvStamp({ A: "1" }) !== v.suiteEnvStamp({ A: "2" })].every(Boolean);
const d = process.env.G6R_DIR; mkdirSync(d + "/node_modules/foo", { recursive: true }); writeFileSync(d + "/node_modules/foo/package.json", "{\"version\":\"1.0.0\"}");
const s1 = v.depStamp(d, "."); mkdirSync(d + "/node_modules/.vite", { recursive: true }); writeFileSync(d + "/node_modules/.vite/dep.json", "{}"); const s2 = v.depStamp(d, ".");
mkdirSync(d + "/node_modules/bar", { recursive: true }); writeFileSync(d + "/node_modules/bar/package.json", "{}"); const s3 = v.depStamp(d, ".");
writeFileSync(d + "/node_modules/foo/package.json", "{\"version\":\"1.10.0\"}"); const s4 = v.depStamp(d, ".");
const ds = [JSON.stringify(s1) === JSON.stringify(s2), JSON.stringify(s2) !== JSON.stringify(s3), JSON.stringify(s3) !== JSON.stringify(s4)].join(",");
const lowIn = (o) => ({ tier: "low", ntf: false, settle: false, checks: [{ name: "bun:calc.test.ts", result: "fail" }], touchedRed: new Set(), keep: new Set(["bun:calc.test.ts"]), changed: ["calc.ts"], ...o });
const df = [v.deferFullSuite(lowIn({})), v.deferFullSuite(lowIn({ checks: [{ name: "lint:eslint", result: "fail" }] })), v.deferFullSuite(lowIn({ keep: new Set(), checks: [{ name: "bun:t/x.test.ts", result: "fail" }], changed: ["calc.ts", "t/x.test.ts"] })),
  v.deferFullSuite(lowIn({ touchedRed: new Set(["bun:calc.test.ts"]) })), v.deferFullSuite(lowIn({ tier: "medium" })), v.deferFullSuite(lowIn({ ntf: true })), v.deferFullSuite(lowIn({ settle: true })),
  v.deferFullSuite(lowIn({}), { LOKI_E10_FULL_SUITE_FINAL_ONLY: "0" }), v.deferFullSuite(lowIn({ checks: [{ name: "bun:calc.test.ts", result: "pass" }] }))].join(",");
const S = { name: B.name, cmd: B.cmd, cwd: "." }, rec = (key, result) => ({ ...S, key, check: { name: B.name, cmd: B.cmd, result, duration_s: 40, ...(result === "fail" ? { ids: ["t > a"] } : {}) } });
const r0 = v.reusableRun({ full_suite_runs: [rec(k0, "pass")] }, S, k0), rf = v.reusableRun({ full_suite_runs: [rec(k0, "fail")] }, S, k0);
const carried = v.nextSuiteRuns([rec(k0, "pass")], []), replaced = v.nextSuiteRuns([rec(k0, "pass")], [rec("k9", "fail")]);
if (rf) rf.ids.push("t > b"); const orig = rec(k0, "fail"), again = v.reusableRun({ full_suite_runs: [orig] }, S, k0); if (again) again.ids.push("t > c");
const ru = [r0?.reused === true && r0?.reused_key === k0 && r0?.result === "pass", rf?.result === "fail", v.reusableRun({ full_suite_runs: [rec(k0, "pass")] }, S, "other") === null, v.reusableRun({ stopped_at: "limit", full_suite_runs: [rec(k0, "pass")] }, S, k0) === null,
  v.reusableRun({ full_suite_runs: [rec(k0, "not_run")] }, S, k0) === null, v.reusableRun({ full_suite_runs: [rec(k0, "pass")] }, { ...S, cwd: "packages/a" }, k0) === null, v.reusableRun(undefined, S, k0) === null,
  carried.length === 1 && v.reusableRun({ full_suite_runs: carried }, S, k0)?.reused === true, replaced.length === 1 && replaced[0].key === "k9", orig.check.ids.length === 1].join(",");
const g = d + "/repo"; mkdirSync(g, { recursive: true }); spawnSync("git", ["-C", g, "init", "-q", "-b", "main"]); writeFileSync(g + "/a.txt", "x\n"); spawnSync("git", ["-C", g, "add", "a.txt"]); spawnSync("git", ["-C", g, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "b"]);
const asked = [], ctx = { repoDir: g, baseSha: "HEAD", outputs: () => ({}), tests: { detect: async () => ({ runners: ["bun"], tests: [] }) } }, full = [], np = new Set();
await dp.runFullSuite(ctx, new AbortController().signal, { reuse: (s) => { asked.push(s.cwd); return v.reusableRun({ full_suite_runs: [{ ...rec(k0, "pass"), name: s.name, cmd: s.cmd }] }, s, k0); } }, full, np);
const rf2 = [full.length === 1 && full[0].reused === true && full[0].result === "pass", np.size === 0, asked.join(",") === "."].join(",");
const o = { implement: { exit: "done" }, verify: { checks: [{ name: "bun:calc.test.ts", result: "pass", n: 2 }], verify_scope: "complete", full_suite_deferred: true, not_proven: [v.FULL_SUITE_DEFERRED_NOTE] } };
const lab = se.verdictOf(o, [{ name: "bun:calc.test.ts", cmd: "bun test calc.test.ts", result: "pass", duration_s: 1, provenance: "agent_authored", n: 2 }], false, o.verify.not_proven.length > 0, false, true);
console.log([k1, ds, df, ru, rf2, lab].join(" | "));' 2>&1)"
[ "$G6R" = "true | true,true,true | true,false,true,false,false,false,false,false,false | true,true,true,true,true,true,true,true,true,true | true,true,true | PARTIAL" ] \
    && ok "G6 relief unit: the reuse key moves with any changed content, file, deletion or dependency entry (every changed path in every suite's key); a runner cache does not move the stamp; the suite is deferred at low tier only on a red that feeds the fix round; a result is reused only on an equal key, from a pass or fail, after an unstopped verify, as a copy marked on the check, and a quick verify carries it; runFullSuite pushes it without a NOT PROVEN line; a deferred verify caps the label" \
    || bad "G6 relief unit gave: $G6R"
# K2 (engine, low tier): implement leaves the task's test red (wrong), the fix round makes it green (fixit). With FULL-SUITE-FINAL-ONLY on the suite runs once
# (on the final candidate), with it off twice; the first verify's not_proven names the deferred line and the receipt does not. Plant 7h (no deferred line)
# fails the first-verify assertion; plant 7g (defer whatever is red) turns K5 above.
g6r_facts() { python3 -I - "$RUNDIR/events.jsonl" "$RUNDIR/receipt.json" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1])]
runs = [e for e in ev if e.get("type") == "test.result" and str((e.get("data") or {}).get("name", "")).startswith("full suite") and not (e.get("data") or {}).get("reused")]
ver = [e["data"] for e in ev if e.get("type") == "stage.completed" and "checks" in (e.get("data") or {}) and "verify_scope" in (e.get("data") or {})]
note = "full suite deferred: a targeted check is red"
first = any(str(n).startswith(note) for n in (ver[0].get("not_proven", []) if ver else []))
try: r = json.load(open(sys.argv[2]))
except Exception: r = {}
print(len(runs), first, any(str(n).startswith(note) for n in r.get("not_proven", [])), r.get("verdict"), len(ver))
PY
}
E2E_STUB_FIX=fixit run_engine wrong
f="$(g6r_facts)"; set -- $f
G6R_ON="$4"
[ "$1" = 1 ] && [ "$2" = True ] && [ "$3" = False ] && ok "K2: a low-tier run whose first verify is red runs the full suite once, on the final candidate; the deferred line is on the first verify only" || bad "K2 (FINAL-ONLY on) facts: $f (want: 1 True False <verdict> <verifies>)"
LOKI_E10_FULL_SUITE_FINAL_ONLY=0 E2E_STUB_FIX=fixit run_engine wrong
f="$(g6r_facts)"; set -- $f
[ "$1" = 2 ] && [ "$2" = False ] && [ "$4" = "$G6R_ON" ] && ok "K2: LOKI_E10_FULL_SUITE_FINAL_ONLY=0 runs the suite on both verifies and seals the same label ($4)" || bad "K2 (FINAL-ONLY off) facts: $f (want: 2 False $G6R_ON <verifies>)"
unset -f g6r_facts
# The two runs above are low tier: their seal-time verify runs only bun:calc.test.ts and the npm suite runs in the post-seal deep worker, so suiteSkip never sees
# it (probe e10-20261120T142527Z-fb46: receipt checks [bun:calc.test.ts], the new id only in receipt-addendum-1). Medium tier runs the suite inside verify.
run_pr snstable stable LOKI_RISK_TIER=medium LOKI_PR_DRAFT=1
SNB="$(snote)"
run_pr snnew new LOKI_RISK_TIER=medium LOKI_PR_DRAFT=1
SNN="$(snote)"
[ "$SNB" = "VERIFIED False" ] && ok "G5 skip note: a full suite red only on base ids seals VERIFIED with no fix-round-skipped note holding it" || bad "G5 skip note: base-red-only suite sealed '$SNB' (want VERIFIED False)"
case "$SNN" in "VERIFIED"*) bad "G5 skip note: a suite with a new failing id sealed VERIFIED ($SNN)" ;; *" True") ok "G5 skip note: the same suite with one new failing id is held by the fix-round-skipped note ($SNN)" ;; *) bad "G5 skip note: the new-id suite sealed '$SNN' (want the note to hold it)" ;; esac

# A2 (policy engine, 2026-12-08): a policies file that requires approval for pr turns the PR into a draft, and the supervisor records the
# PR gate's decision as one policy.decided event (stage pr, before pr.opened, inside the signed log): rule actions.pr, result
# require_approval, the run id as the subject, revision = sha256 of the file. The file sits in the throwaway HOME's ~/.loki (the global
# fallback engine.js reads) and is removed after the leg. From the bundle this leg also proves policyGate finds src/policies/check.js (it
# resolved ../../../src from loki-ts/dist, outside the repo, and denied every PR as "check.js is missing" before A2).
# Planted: drop the supervisor's policy.decided append (0 events); policyGate default path back to import.meta.dir (no PR, 0 events).
mkdir -p "$HOME/.loki"; printf '%s' '{"actions":{"pr":"require_approval"}}' > "$HOME/.loki/policies.json"
POLSHA="$(python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$HOME/.loki/policies.json")"
run_pr policy none LOKI_RISK_TIER=medium
rm -f "$HOME/.loki/policies.json"
f="$(python3 -I - "$RUNDIR" "$POLSHA" <<'PY'
import json, os, sys
rd, sha = sys.argv[1:3]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
pol = [e for e in ev if e.get("type") == "policy.decided"]
pr = [e for e in ev if e.get("type") == "pr.opened"]
sealed = [i for i, e in enumerate(ev) if e.get("type") == "log.sealed"]
d = pol[0]["data"] if pol else {}
before_pr = bool(pol and pr and ev.index(pol[0]) < ev.index(pr[0]))
covered = bool(pol and sealed and ev.index(pol[0]) < sealed[-1])
print(len(pol), pol[0]["stage"] if pol else None, d.get("rule"), d.get("decision"), d.get("inputs", {}).get("subject") == os.path.basename(rd), d.get("policy_revision") == sha,
      bool(pr and pr[0]["data"].get("draft")), before_pr, covered)
PY
)"
[ "$f" = "1 pr actions.pr require_approval True True True True True" ] && ok "A2: actions.pr require_approval: draft PR and one policy.decided (rule, result, run id subject, file revision) before pr.opened, inside the sealed log" || { bad "A2 policy PR run facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
A2KEY="${KEY:-}"; KEY="$D/k.pem"; git -C "$REPO" checkout -q --detach "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["head_sha"])' "$RUNDIR/receipt.json" 2>/dev/null)" 2>/dev/null # a PR run ends on main; verify reads the sealed head
r="$(verify_run)"; KEY="$A2KEY"; git -C "$REPO" checkout -q main 2>/dev/null # verify_run reads the global KEY; later legs keep theirs
[ "$r" = "0 VERIFIED" ] && ok "A2: loki verify on the run with a policy.decided event: VERIFIED rc 0 (the event is inside the signed log)" || bad "A2: loki verify on the policy run gave '$r'"

# FAILED-PR (2026-11-16, work-ps-1): a FAILED run with committed work opens a labelled draft PR instead of keeping its branch local,
# with the failing checks in its result. SECRET-PUSH: the one exception is a security scan
# secret match (here calc.ts:5, a config key the scan's tier 2 matches): nothing is pushed, one line names the file:line and the push
# command, and the receipt carries push_refused plus the same NOT PROVEN line.
run_pr failed none LOKI_RISK_TIER=medium E2E_STUB_MODE=wrong E2E_STUB_FIX=noprogress
f="$(python3 -I - "$RUNDIR" <<'PY'
import json, os, sys
rd = sys.argv[1]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
pr = [e for e in ev if e.get("type") == "pr.opened"]
rec = json.load(open(os.path.join(rd, "receipt.json")))
print(rec.get("verdict"), len(pr), bool(pr and pr[0]["data"].get("draft")), sum(e.get("type") == "deep.started" for e in ev), "push_refused" in rec)
PY
)"
[ "$f" = "FAILED 1 True 0 False" ] && ok "FAILED run: a draft PR opened (receipt FAILED, no deep verify, no push refusal)" || { bad "FAILED run facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ -n "$(git -C "$D/origin.git" rev-parse --verify -q "loki/$(basename "$RUNDIR")")" ] && ok "FAILED run: the run branch was pushed" || bad "FAILED run: loki/<run> is not on the origin"
grep -qx '## Loki: FAILED' "$RUNDIR/pr-body.md" && sed -n '/loki-result -->/,/\/loki-result/p' "$RUNDIR/pr-body.md" | grep -q 'a check failed: bun:calc.test.ts' && ok "FAILED run: the result at the top of the body names the failing check" || bad "FAILED run: the result does not name the failing check: $(head -12 "$RUNDIR/pr-body.md" 2>&1 | tr '\n' '|')"
[ "$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["label"], r["who"])' "$RUNDIR/result.json" 2>/dev/null)" = "STALLED loki" ] && ok "FAILED run: the result is settled at the end of the run, since no last check follows" || bad "FAILED run: result.json: $(head -c 300 "$RUNDIR/result.json" 2>&1 | tr '\n' ' ')"
case "$OUT" in *"stays local (not pushed)"*) bad "FAILED run: the branch-stays-local line printed" ;; *) ok "FAILED run: no branch-stays-local line" ;; esac

run_pr secret none LOKI_RISK_TIER=high E2E_STUB_SECRET=1 E2E_STUB_FIX=noprogress
f="$(python3 -I - "$RUNDIR" <<'PY'
import json, os, sys
rd = sys.argv[1]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
rec = json.load(open(os.path.join(rd, "receipt.json")))
print(rec.get("verdict"), sum(e.get("type") == "pr.opened" for e in ev), json.dumps(rec.get("push_refused", {}).get("matches")), any(n.startswith("not pushed: the security scan matched a secret at calc.ts:5") for n in rec.get("not_proven", [])))
sc = next((c for c in rec.get("checks", []) if c.get("name") == "security scan"), {})
print("SCANWHY", json.dumps(sc.get("secret_matches")), sc.get("reason"))
PY
)"
has "secret match: the receipt's failed security scan check records where it matched and why (SCAN-WHY)" "$f" 'SCANWHY ["calc.ts:5"] secret match: calc.ts:5'
f="${f%%$'\n'*}"
[ "$f" = 'PARTIAL 0 ["calc.ts:5"] True' ] && ok "secret match: no PR, the receipt names calc.ts:5 in push_refused and NOT PROVEN" || { bad "secret match facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ -z "$(git -C "$D/origin.git" rev-parse --verify -q "loki/$(basename "$RUNDIR")")" ] && ok "secret match: nothing was pushed" || bad "secret match: loki/<run> reached the origin"
[ -n "$(git -C "$REPO" rev-parse --verify -q "loki/$(basename "$RUNDIR")")" ] && ok "secret match: the run branch is kept locally" || bad "secret match: the run branch is gone"
has "secret match: one line names the file:line and the push command" "$OUT" "engine10: run $(basename "$RUNDIR"): not pushed: the security scan matched a secret at calc.ts:5; review it, then push by hand: git push -u origin loki/$(basename "$RUNDIR")"
case "$OUT" in *"ended FAILED with no PR"*) bad "secret match: the no-PR line repeats the refusal" ;; *) ok "secret match: the refusal is not repeated by the no-PR line" ;; esac
grep -q 'q7ZpLm4Rt8' <<< "$OUT" && bad "secret match: the matched text was printed" || ok "secret match: the matched text is never printed"

# PUSH-SCAN: verify's security scan runs on the high tier only, so a low or medium risk change with a secret was pushed unscanned. Every push now scans
# the commit it sends first (stages/pr.ts scanBeforePush, the same runSecretScan). A low risk run that adds the planted line pushes nothing, keeps its branch and
# prints the same refusal line; a clean low risk run is pushed; both leave a test.result of stage pr in events.jsonl.
# A generic match that is no key format and does not look generated (code-*, weak) is named in one line and pushed as it was.
# Plants to try (not yet run): PSa pr.ts runPr: set `refused = null` after the scan (the planted run reaches the origin); PSb deep.ts pushScan: skip the firm
# scan and keep the first one's hits (the code-* cells refuse); PSj pr.ts addedLines: keep context lines as added (base-only refuses); PSc pr.ts: drop `scanNote` from the verdict line (the broken scanner opens
# a ready PR); PSf pr.ts scanBeforePush: drop the rev-list loop (history and history-drop pass); PSg deep.ts: drop byName from hits (npmrc refuses); PSh supervisor.ts:
# prDraft = verdict !== "VERIFIED" (the .npmrc run reads as ready); PSi pr.ts runPr: skip the scan on a recorded pass (runpr-recorded-pass); PSd deep.ts: drop the "./" prefix (the roottest cell names a place); PSe any push route: call runPushPr without the scan (the routes leg).
push_scan_facts() { python3 -I - "$RUNDIR" <<'PY'
import json, os, sys
rd = sys.argv[1]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
rec = json.load(open(os.path.join(rd, "receipt.json")))
sc = [e["data"] for e in ev if e.get("type") == "test.result" and e.get("stage") == "pr" and e["data"].get("name") == "security scan"]
done = next((e["data"] for e in reversed(ev) if e.get("type") == "run.completed"), {})
print(any(c.get("name") == "security scan" for c in rec.get("checks", [])), sum(e.get("type") == "pr.opened" for e in ev), len(sc), sc[0].get("result") if sc else None,
      json.dumps(sc[0].get("secret_matches") if sc else None), len(str(sc[0].get("head_sha"))) == 40 if sc else None,
      sum(str(n).startswith("not pushed: the security scan matched a secret at ") for n in done.get("not_proven", [])))
PY
}
run_pr pushsecret none LOKI_RISK_TIER=low E2E_STUB_SECRET=1 E2E_STUB_SECRET_KEY=token # an apiKey line raises the tier by itself (check_result.ts SEM_RULES), and then verify scans first
f="$(push_scan_facts)"; br="loki/$(basename "$RUNDIR")"
[ "$f" = 'False 0 1 fail ["calc.ts:5"] True 1' ] && ok "push scan: a low risk run that adds a secret opens no PR; verify did not scan, the push step did, and events.jsonl names calc.ts:5" || { bad "push scan secret facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ -z "$(git -C "$D/origin.git" rev-parse --verify -q "$br")" ] && ok "push scan: nothing was pushed" || bad "push scan: $br reached the origin"
[ -n "$(git -C "$REPO" rev-parse --verify -q "$br")" ] && ok "push scan: the run branch is kept locally" || bad "push scan: the run branch is gone"
has "push scan: the same refusal line as the high tier" "$OUT" "engine10: run $(basename "$RUNDIR"): not pushed: the security scan matched a secret at calc.ts:5; review it, then push by hand: git push -u origin $br"
grep -q 'q7ZpLm4Rt8' <<< "$OUT" && bad "push scan: the matched text was printed" || ok "push scan: the matched text is never printed"
run_pr pushclean none LOKI_RISK_TIER=low
f="$(push_scan_facts)"; br="loki/$(basename "$RUNDIR")"
[ "$f" = 'False 1 1 pass null True 0' ] && [ -n "$(git -C "$D/origin.git" rev-parse --verify -q "$br")" ] && ok "push scan: a clean low risk run is pushed and its pull request opened, with the passing scan recorded" || { bad "push scan clean facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }

run_pr pushname none LOKI_RISK_TIER=low E2E_STUB_NPMRC=1
f="$(push_scan_facts)"
[ "$f" = 'False 1 1 pass null True 0' ] && ok "push scan: a new .npmrc with no secret in it does not stop the push" || { bad "push scan name facts: $f"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
has "push scan: one line names the file" "$OUT" "security scan: no secret was found, but the name of .npmrc looks like a secret file; pushing loki/$(basename "$RUNDIR") anyway"
grep -q '^PR: .*(draft' <<< "$OUT" && ok "push scan: the summary shows the pull request as the draft it was opened as" || bad "push scan: the draft reads as ready: $(grep '^PR:' <<< "$OUT")"

# Unit: scanBeforePush and the routes that share it, over a throwaway repository whose checkout stays on main (as a finished run leaves it). The planted
# values are assembled here, so no secret-shaped literal is in the repository.
PS="$T/pushscan"; mkdir -p "$PS/r" "$PS/tmp"; git -C "$PS/r" init -q -b main; git -C "$PS/r" config user.name e2e; git -C "$PS/r" config user.email e2e@example.invalid
cat > "$PS/t.ts" <<'TS'
const SRC = process.env.PS_SRC!, D = process.env.PS_DIR!, R = `${D}/r`;
const { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, chmodSync } = await import("node:fs"), { dirname } = await import("node:path"), { execFileSync } = await import("node:child_process");
const p = await import(`${SRC}/engine10/stages/pr.ts`);
const g = (...a: string[]) => execFileSync("git", ["-C", R, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tok = "ghp" + "_" + "aB3d".repeat(9), weak = "correct-horse" + "-battery-staple", put = (f: string, t: string) => { mkdirSync(dirname(`${R}/${f}`), { recursive: true }); writeFileSync(`${R}/${f}`, t); };
put("conf.ts", `export const old = "${tok}";\n`); put("gone.ts", "x\n"); g("add", "."); g("commit", "-qm", "base"); const base = g("rev-parse", "HEAD");
const branch = (name: string, edit: () => void) => { g("checkout", "-q", "-b", `loki/${name}`, base); edit(); g("add", "-A"); g("commit", "-qm", name); g("checkout", "-q", "main"); };
const scan = async (name: string, o: Record<string, unknown> = {}) => { const s = await p.scanBeforePush({ repoDir: R, base, ref: `refs/heads/loki/${name}`, branch: `loki/${name}`, ...o }); return [s.check.result, s.refusal ? s.refusal.matches.join("+") : "-", s.note ?? "-"].join("|"); };
branch("new", () => put("src/a.ts", `\nexport const t = "${tok}";\n`));
branch("base-only", () => put("conf.ts", `export const old = "${tok}";\nexport const n = 1;\n`));
branch("deletes", () => rmSync(`${R}/gone.ts`));
branch("roottest", () => put("tests/login.ts", `export const user = { password: "${weak}" };\n`));
branch("roottest-real", () => put("tests/login.ts", `export const t = "${tok}";\n`));
branch("link", () => symlinkSync(tok, `${R}/note`));
const commit = (edit: () => void) => { edit(); g("add", "-A"); g("commit", "-qm", "c"); return g("rev-parse", "HEAD"); };
// a push sends the history: a secret committed and then taken out, or dropped with its file, is refused and names its commit; one already on origin, or put back as base had it, is not
g("checkout", "-q", "-b", "loki/history", base); const h1 = commit(() => put("src/h.ts", `export const t = "${tok}";\n`)); commit(() => put("src/h.ts", "export const t = process.env.T;\n")); g("checkout", "-q", "main");
g("checkout", "-q", "-b", "loki/history-drop", base); const h2 = commit(() => put("creds.txt", `${tok}\n`)); commit(() => { rmSync(`${R}/creds.txt`); put("src/ok.ts", "export {};\n"); }); g("checkout", "-q", "main");
g("checkout", "-q", "-b", "loki/history-back", base); commit(() => put("conf.ts", "export {};\n")); commit(() => { put("conf.ts", `export const old = "${tok}";\n`); put("src/ok.ts", "export {};\n"); }); g("checkout", "-q", "main");
branch("npmrc", () => put(".npmrc", "engine-strict=true\n"));
branch("names-exempt", () => { put(".env.example", "PORT=1\n"); put("tests/certs/ca.pem", "public\n"); });
branch("env-real", () => put(".env", `T=${tok}\n`));
branch("docs", () => put("README.md", "only words\n"));
// ordinary code the generic matcher flags: pushed, with the place recorded; a generated-looking value is refused wherever it is
const codeLines = ["  maxTokens: DEFAULT_MAX_TOKENS,", "  constructor(private authService: AuthenticationService) {}", 'const TOKEN_KEY = "autonomi.cloud.token";', "// DB: postgres://u:p@h/db"];
codeLines.forEach((l, i) => branch(`code-${i}`, () => put("src/c.ts", `\n${l}\n`)));
branch("generated", () => put("src/g.ts", `export const cfg = { apiKey: "${"q7Zp" + "Lm4Rt8" + "Vw2Xy6Bn"}" };\n`));
branch("plusplus", () => put("src/p.ts", `++ ${tok}\n`));
const out: string[] = [];
for (const n of ["new", "base-only", "deletes", "roottest", "roottest-real", "link", "npmrc", "names-exempt", "env-real", "history-back", "docs"]) out.push(`${n}=${await scan(n)}`);
out.push(`history=${(await scan("history")).replace(h1.slice(0, 12), "H1")}`, `history-drop=${(await scan("history-drop")).replace(h2.slice(0, 12), "H2")}`);
out.push(`code=${(await Promise.all(codeLines.map(async (_l, i) => { const s = await p.scanBeforePush({ repoDir: R, base, ref: `refs/heads/loki/code-${i}`, branch: "b" }); return `${s.check.result}/${s.refusal}/${s.note}/${(s.check.possible_secrets as string[]).join("+")}`; }))).join(" ")}`, `generated=${await scan("generated")}`, `plusplus=${await scan("plusplus")}`);
// a required filter driver in the repository's own config (git-crypt, a local LFS install) neither stops the scan nor changes what it reads
branch("filtered", () => { put(".gitattributes", "*.enc filter=f\n"); put("a.enc", "plain words\n"); }); for (const [k, v] of [["clean", "cat"], ["smudge", "cat"], ["required", "true"]] as const) g("config", `filter.f.${k}`, v);
out.push(`filtered=${await scan("filtered")}`);
g("update-ref", "refs/remotes/origin/pushed", h1); out.push(`history-public=${await scan("history")}`); g("update-ref", "-d", "refs/remotes/origin/pushed");
// modernize: a fresh run scans from its own start, a resumed one from the recorded start, an old log from where the branch left origin's default branch
const mc = await import(`${SRC}/util/modernize_coordinator.ts`), ml = await import(`${SRC}/engine10/modernize/log.ts`), mid = "mod-20261219T000000Z-abcdef", later = g("rev-parse", "loki/docs");
const wb = (resume: boolean) => { const v = mc.waveScanBase({ repoDir: R, mid, resume, baseSha: later }, "loki/docs"); return v === later ? "start" : v === base ? "base" : String(v); };
const w0 = [wb(false), wb(true)]; g("update-ref", "refs/remotes/origin/HEAD", base); w0.push(wb(false), wb(true)); g("update-ref", "-d", "refs/remotes/origin/HEAD"); new ml.ModernizeLog(R, mid).append("waves.started", { base_sha: base }); w0.push(wb(true)); rmSync(`${R}/.loki`, { recursive: true, force: true });
out.push(`wavebase=${w0.join(",")}`);
out.push(`noscanner=${await scan("new", { secretScanShPath: `${D}/none.sh` })}`, `nobase=${await scan("docs", { base: null })}`, `noref=${await scan("missing")}`);
out.push(`command=${(await p.scanBeforePush({ repoDir: R, base, ref: "refs/heads/loki/new", branch: "loki/new" })).refusal?.command}`, `worktrees=${g("worktree", "list").split("\n").length}`);
// the push script is a stub that logs its arguments and prints a pull request URL: a refused push never calls it, an unfinished scan calls it with --draft
const log = `${D}/push.log`, stub = `${D}/push.sh`; writeFileSync(stub, `#!/bin/sh\necho "$@" >> "${log}"\necho created\necho https://github.com/acme/calc/pull/9\n`); chmodSync(stub, 0o755); writeFileSync(`${D}/body.md`, "b\n");
const calls = () => { const t = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("push-pr ")) : []; rmSync(log, { force: true }); return `${t.length}:${t.some((l) => / --draft( |$)/.test(l)) ? "draft" : "ready"}`; };
const shared = async (n: string, scanBase: string | null) => { const r = await p.runScannedPushPr({ repoDir: R, branch: `loki/${n}`, title: "t", bodyFile: `${D}/body.md`, draft: false, pinnedOrigin: "https://github.com/acme/calc.git", scriptPath: stub, scanBase }); return `${r.ok}/${calls()}/${r.ok ? "" : r.reason.slice(0, 46)}`; };
out.push(`shared-secret=${await shared("new", base)}`, `shared-clean=${await shared("docs", base)}`, `shared-nobase=${await shared("docs", null)}`);
let k = 0;
const runPr = async (n: string, verify: Record<string, unknown>, o: Record<string, unknown> = {}) => { const dir = `${D}/run-${++k}`, rec: unknown[] = [];
  const r = await p.runPr({ runId: `${n}-${k}`, repoDir: R, runDir: dir, baseSha: base, branch: `loki/${n}`, provider: "claude", model: "sonnet", deep: false, capS: 0, noDeep: true, pinnedOrigin: "https://github.com/acme/calc.git", emit: (t: string, _s: unknown, d: { result?: string }) => { if (t === "test.result") rec.push(d.result); }, outputs: () => ({ seal: { verdict: "VERIFIED", not_proven: [], receipt_path: null, receipt_sha256: null }, intake: { task: "t", base_sha: base }, verify }) } as never, new AbortController().signal, { pushScriptPath: stub, gitlabPushScriptPath: stub, ...o } as never);
  const body = existsSync(`${dir}/pr-body.md`) ? readFileSync(`${dir}/pr-body.md`, "utf8").split("\n")[0]! : ""; return [r.status, calls(), rec.join("+") || "-", !!(r.data as { push_refused?: unknown }).push_refused, body.startsWith("**The security scan did not finish before this branch was pushed**")].join("/"); };
const high = (result: string) => ({ checks: [{ name: "security scan", result, ...(result === "fail" ? { secret_matches: ["a.ts:1"] } : {}) }] });
out.push(`runpr-secret=${await runPr("new", {})}`, `runpr-broken=${await runPr("docs", {}, { secretScanShPath: `${D}/none.sh` })}`, `runpr-recorded-fail=${await runPr("docs", high("fail"))}`, `runpr-recorded-pass=${(await runPr("new", high("pass")))}`, `runpr-name=${await runPr("npmrc", {})}`);
console.log(out.join("\n"));
TS
U="$(cd "$ROOT/loki-ts" && PS_SRC="$ROOT/loki-ts/src" PS_DIR="$PS" TMPDIR="$PS/tmp" LOKI_PR_LABEL=0 GH_CONFIG_DIR="$PS/gh" PATH="$FIX/bin:$PATH" bun "$PS/t.ts" 2>"$PS/err")"
for want in "new=fail|src/a.ts:2|-" "base-only=pass|-|-" "deletes=pass|-|-" "roottest=pass|-|-" "roottest-real=fail|tests/login.ts:1|-" "link=fail|note:1|-" "docs=pass|-|-" \
    "code=pass/null/null/src/c.ts:2 pass/null/null/src/c.ts:2 pass/null/null/src/c.ts:2 pass/null/null/src/c.ts:2" "generated=fail|src/g.ts:1|-" "plusplus=fail|src/p.ts:1|-" "filtered=pass|-|-" \
    "npmrc=pass|-|security scan: no secret was found, but the name of .npmrc looks like a secret file" "names-exempt=pass|-|-" "env-real=fail|.env:1|-" "history-back=pass|-|-" \
    "history=fail|src/h.ts:1 in commit H1|-" "history-drop=fail|creds.txt:1 in commit H2|-" "history-public=pass|-|-" "wavebase=start,null,start,base,base" \
    "noscanner=not_run|-|not run: security scan (secret-scan.sh not found)" "nobase=not_run|-|not run: security scan (no base commit is recorded, so the added lines are not known)" \
    "noref=not_run|-|not run: security scan (refs/heads/loki/missing could not be read)" "command=git push -u origin loki/new" "worktrees=1" \
    "shared-secret=false/0:ready/not pushed: the security scan matched a secret" "shared-clean=true/1:ready/" "shared-nobase=true/1:draft/" \
    "runpr-secret=failed/0:ready/fail/true/false" "runpr-broken=completed/1:draft/not_run/false/true" "runpr-recorded-fail=failed/0:ready/-/true/false" "runpr-recorded-pass=failed/0:ready/fail/true/false" "runpr-name=completed/1:draft/pass/false/false"; do
    grep -qxF -- "$want" <<< "$U" && ok "push scan unit: $want" || bad "push scan unit: want $want, got: $(grep "^${want%%=*}=" <<< "$U" || tail -2 "$PS/err")"
done
grep -q 'not run: security scan (secret-scan.sh not found); pushing loki/docs anyway, so check the diff for secrets before you merge' "$PS/err" && ok "push scan unit: an unfinished scan prints its one line" || bad "push scan unit: no line for the unfinished scan: $(tail -3 "$PS/err")"
[ -z "$(find "$PS/tmp" -maxdepth 1 -name 'loki-push-scan-*')" ] && ok "push scan unit: the throwaway folders are gone" || bad "push scan unit: a throwaway folder was left"
grep -q '^loki: src/c.ts:2 may hold a secret (no known key format, so the push goes on): read that line$' "$PS/err" && ok "push scan unit: a possible secret prints its one line" || bad "push scan unit: no line for a possible secret: $(tail -3 "$PS/err")"
# Routes: each file that starts a push of work, through the push script or with git itself, calls the scan; a new file that spawns push-pr shows up in the list.
PSR=""
for r in commands/issues_combine.ts:runScannedPushPr commands/issues_run.ts:runScannedPushPr commands/issues_run.ts:scanBeforePush commands/queue.ts:scanBeforePush runner/attempts.ts:scanBeforePush util/pr_lessons.ts:scanBeforePush util/modernize_coordinator.ts:scanBeforePush; do
    grep -q "${r##*:}(" "$ROOT/loki-ts/src/${r%%:*}" || PSR="$PSR $r"
done
PSX="$(cd "$ROOT/loki-ts/src" && grep -rlE 'runPushPr\(|"push-pr"' . | LC_ALL=C sort | tr '\n' ' ')"
[ -z "$PSR" ] && [ "$PSX" = "./engine10/stages/pr.ts ./engine10/types.ts ./integrations/github.ts ./runner/attempts.ts ./util/pr_lessons.ts " ] && ok "push scan: every push route calls the scan, and no new file starts an unscanned push" || bad "push scan routes: without the scan:$PSR; files that start push-pr: $PSX"

# Unit: the scan's line location (git -U0 hunks to head lines, bisection over the matcher), the refusal's fail-safe rules, the FAILED title and body, the writeback text.
U="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const d = await import("./src/engine10/stages/deep.ts"), sr = await import("./src/features/self_review.ts"), s = await import("./src/engine10/stages/seal.ts"), p = await import("./src/engine10/stages/pr.ts"), w = await import("./src/integrations/writeback.ts");
const { mkdirSync, writeFileSync } = await import("node:fs"); const root = process.env.T + "/secline";
mkdirSync(root + "/backend/src/config", { recursive: true });
const cfg = ["import { z } from \"zod\";", "const schema = z.object({", "  ELASTICSEARCH_URL: z.string().optional(),", "  ELASTICSEARCH_API_KEY: z.string().optional(),", "});", "export const search = {", "  url: parsed.data.ELASTICSEARCH_URL,", "    apiKey: \"q7Zp" + "Lm4Rt8Vw2Xy6Bn\",", "};"]; // F1: a quoted literal (an unquoted parsed.data.X in a .ts file is an expression, never a match)
writeFileSync(root + "/backend/src/config/index.ts", cfg.join("\n") + "\n");
console.log("lines=" + JSON.stringify(await d.secretLines(d.DEFAULT_SECRET_SCAN_SH, root, "backend/src/config/index.ts")));
console.log("hunks=" + JSON.stringify(sr.addedLineNumbers("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,0 +4,2 @@\n+a\n+b\n@@ -10 +12 @@\n-old\n+new\n")));
const fail = (m) => ({ checks: [{ name: "security scan", result: "fail", ...(m === undefined ? {} : { secret_matches: m }) }] });
console.log("refuse=" + JSON.stringify(s.secretPushRefusal(fail(["a.ts:3"]), "e10-x")) + " high_only=" + JSON.stringify(s.secretPushRefusal(fail([]), "e10-x")) + " unrecorded=" + JSON.stringify(s.secretPushRefusal(fail(undefined), "e10-x")?.matches) + " pass=" + JSON.stringify(s.secretPushRefusal({ checks: [{ name: "security scan", result: "pass" }] }, "e10-x")));
console.log("title=" + p.prTitle("FAILED", root, "add search", ["security scan"]) + " | " + p.prTitle("FAILED", root, "add search", ["vitest:frontend/src/app/applications/page.test.tsx", "security scan", "lint"]) + " | " + p.prTitle("FAILED", root, "add search") + " | " + p.prTitle("PARTIAL", root, "add search", ["x"]));
console.log("head=" + JSON.stringify(p.failedHead("FAILED", ["security scan"], ["one reviewer"]).split("\n").slice(0, 3)) + " other=" + JSON.stringify(p.failedHead("PARTIAL", ["x"], ["y"])));
console.log("wb=" + JSON.stringify(w.commentText({ phase: "failed", verdict: "FAILED", prUrl: "https://github.com/o/r/pull/9", receiptSha256: null, task: "", reason: "failing: security scan" })));
' 2>&1)"
has "unit: bisection finds the flagged config line (a quoted apiKey literal, line 8 here), not the schema lines" "$U" "lines=[7]"
has "unit: -U0 hunks map added lines to head line numbers" "$U" "hunks=[4,5,12]"
has "unit: a secret match refuses the push with the push command" "$U" 'refuse={"check":"security scan","matches":["a.ts:3"],"command":"git push -u origin loki/e10-x"}'
has "unit: a scan failed only by a secure-scan HIGH finding does not refuse" "$U" "high_only=null"
has "unit: a failed scan that recorded no matches refuses (fail-safe)" "$U" 'unrecorded=["(where it matched was not recorded)"]'
has "unit: a passing scan never refuses" "$U" "pass=null"
has "unit: the FAILED title names the failing check, then how many more" "$U" "title=[FAILED: security scan] add search | [FAILED: vitest:frontend/src/app/applications/... +2] add search | [FAILED] add search | [PARTIAL] add search"
has "unit: the FAILED body leads with the failing checks; other verdicts get none" "$U" 'head=["## Failing checks","This run sealed FAILED: 1 blocking check still fails. Opened as a draft so the committed work is visible; it is not ready to merge until these pass.","- security scan"] other=""'
has "unit: the failed writeback names the draft PR" "$U" 'wb="Loki run failed; its committed work is in draft PR https://github.com/o/r/pull/9.\nReason: failing: security scan"'
# F1 (oc58562, 5 of 5 seeds refused their push): in a source file whose language quotes its string literals, an unquoted tier-2 value that is a dotted
# chain of identifiers with no digit (record.finish.tokens) is a member expression, not a literal; every other unquoted value still counts (Fable's review). Both scanners (autonomy/lib/secret-scan.sh and autonomy/verify.sh, kept in lockstep) read every case; the values are assembled here.
F1D="$T/f1scan"; mkdir -p "$F1D/packages/core/src" "$F1D/svc" "$F1D/conf"; F1V="abcdefghijklmnop$(printf '1234')"; F1H="Q7zp$(printf 'Lm4Rt8')Vw2Xy6Bn"
printf '          const usage = { tokens: record.finish.tokens,\n' > "$F1D/packages/core/src/step.ts"
printf 'export const cfg = { token: "%s" };\n' "$F1V" > "$F1D/packages/core/src/quoted.ts"
printf 'TOKEN=%s\n' "$F1V" > "$F1D/.env"
printf "const apiKey = 'sk-%s';\n" "$(printf 'A1b2C3d4')E5f6G7h8I9j0K1l2" > "$F1D/packages/core/src/sk.ts"
printf 'password = "%s"\n' "$F1H" > "$F1D/svc/db.py"
printf 'token = session.access_token_value\n' > "$F1D/svc/auth.py"
printf 'token: %s\n' "$F1V" > "$F1D/conf/app.yaml"
printf 'package cfg\n\nfunc Load() {\n\ttoken := "%s"\n\t_ = token\n}\n' "$F1H" > "$F1D/svc/cfg.go"
printf 'cmd = "export SECRET_KEY=%s && deploy"\n' "$F1V" > "$F1D/svc/deploy.py"
printf 'const s = "TOKEN=%s";\n' "$F1V" > "$F1D/packages/core/src/envstr.ts"
printf 'const env = `\nAPI_KEY=%s\n`;\n' "$F1V" > "$F1D/packages/core/src/tpl.js"
printf 'def run():\n    """set auth_token=%s"""\n' "$F1V" > "$F1D/svc/doc.py"
printf 'const token = abcdefgh.ijklmnop%s;\n' "$(printf 1)" > "$F1D/packages/core/src/digit.ts"
F1="$(for f in packages/core/src/step.ts packages/core/src/quoted.ts .env packages/core/src/sk.ts svc/db.py svc/auth.py conf/app.yaml svc/cfg.go svc/deploy.py packages/core/src/envstr.ts packages/core/src/tpl.js svc/doc.py packages/core/src/digit.ts; do
  a=no; b=no; bash -c '. "$1"; _commit_scan_secret_file "$2"' _ "$ROOT/autonomy/lib/secret-scan.sh" "$F1D/$f" && a=hit
  bash -c '. "$1" >/dev/null 2>&1; verify_secret_scan_file "$2"' _ "$ROOT/autonomy/verify.sh" "$F1D/$f" && b=hit
  printf '%s=%s/%s ' "$f" "$a" "$b"; done)"
has "F1: the oc58562 line (tokens: record.finish.tokens, unquoted in a .ts file) is not a secret, in both scanners" "$F1" "packages/core/src/step.ts=no/no "
has "F1: an unquoted member chain in a .py file (session.access_token_value) is not a secret, in both scanners" "$F1" "svc/auth.py=no/no "
has "F1: a quoted token literal in a .ts file is still a secret, in both scanners" "$F1" "packages/core/src/quoted.ts=hit/hit "
has "F1: a high-entropy quoted password in a .py file is still a secret, in both scanners" "$F1" "svc/db.py=hit/hit "
has "F1: a .env KEY=value is still a secret, in both scanners" "$F1" ".env=hit/hit "
has "F1: an unquoted value in a config file is still a secret, in both scanners" "$F1" "conf/app.yaml=hit/hit "
has "F1: an sk- key in single quotes is still a secret, in both scanners" "$F1" "packages/core/src/sk.ts=hit/hit "
has "F1: a Go short declaration of a quoted literal (token := \"...\") is a secret, in both scanners (missed before F1)" "$F1" "svc/cfg.go=hit/hit "
has "F1: KEY=value inside a quoted shell command in a .py file is still a secret, in both scanners" "$F1" "svc/deploy.py=hit/hit "
has "F1: TOKEN=value inside a quoted string in a .ts file is still a secret, in both scanners" "$F1" "packages/core/src/envstr.ts=hit/hit "
has "F1: API_KEY=value on a template literal line in a .js file is still a secret, in both scanners" "$F1" "packages/core/src/tpl.js=hit/hit "
has "F1: auth_token=value in a .py docstring is still a secret, in both scanners" "$F1" "svc/doc.py=hit/hit "
has "F1: an unquoted dotted value with a digit is still a secret, in both scanners" "$F1" "packages/core/src/digit.ts=hit/hit "

# ---- DELIVER-WHAT-EXISTS begin (2026-11-17): a run that produced a change never ends with "PR: none" -------------------------------------------
# Every way a run ends other than the user cancelling it, a usage-limit pause (resumable by design) and a security-scan secret match (the one
# deliberate exception, above) leaves the change committed on loki/<run> and, in pull request mode, a DRAFT pull request whose body leads with the
# honest state: what is done, what is open, why the run stopped and the command to continue. Legs (local bare origin, stub provider):
#   blocked:  the fix session answers LOKI_SPEC_CONFLICT with implement's change in the tree (outcome BLOCKED): a draft PR opens, the branch is pushed,
#             the body leads with the one question and `loki answer <run> --text`, then what is done; no deep verify starts; the run branch stays
#             local so the answer resumes on it.
#   unsealed: the engine worker is killed while the fix sits in a stash (no commit stage, no receipt): the run-end commit holds the fix, a draft PR
#             opens on it, and the body leads with "stopped before it finished", the reason and the command that runs the task again.
#   costcap:  the cost cap is reached after implement: the sealed PARTIAL run opens a draft PR whose body says why the run stopped and how to go on.
#   unit:     no draft for a failed, blocked or unfinished run is titled or labelled as mergeable: every title carries its bracket, the label is
#             always "loki: needs you" (never the green one), and the rule is one function.
# Planted defects (each reverted afterwards; run from source):
#   DWa. e10ext/commit_filter.ts deliverAsDraft: return verdict === "FAILED" && _sealed (the old rule); blocked and unsealed read no PR and no pushed branch.
#   DWb. engine10/stages/pr.ts stateHead: return ""; the blocked body loses its question section.
#   DWc. engine10/stages/pr.ts prTitle: no bracket for SPEC_CONFLICT; the unit's title check fails (a blocked draft would read as a plain title).
#   DWd. engine10/stages/pr.ts lokiLabelFor: the green label for any label that is not FAILED; the unit's label check fails.
#   DWe. util/base_guard.ts finishRunBranch: drop the answerable test; blocked loses its local run branch after the push.
#   DWf. engine10/supervisor.ts: start the deep verify for a SPEC_CONFLICT draft again (drop deepAfterPr); blocked reads deep.started 1.
#   DWg. engine10/stages/seal.ts measuredConflictOf namedFile: return false (condition c); the measured leg reads FAILED (rebuild dist).
run_dw() { # [DW_ARGS="<loki flags>"] run_dw <label> [env...] -> D, REPO, OUT, RC, RUNDIR: run_pr without the deep-verify waits (none of these runs starts one)
    local label="$1"; shift
    D="$T/dw-$label"; REPO="$D/repo"; mkdir -p "$D"
    git init -q --bare -b main "$D/origin.git"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    git -C "$REPO" remote add origin "$D/origin.git"
    git -C "$REPO" push -q origin main
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u GH_TOKEN -u GITHUB_TOKEN \
        -u LOKI_REVIEW_PROVIDER -u LOKI_REVIEW_DEFAULT -u LOKI_XVENDOR_DEFAULT -u LOKI_RISK_TIER -u LOKI_PR_DRAFT \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" GH_CONFIG_DIR="$D/ghcfg" \
        E2E_STUB_MODE=done E2E_STUB_LOG="$D/stub.log" E2E_STUB_USAGE=10 LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" "$@" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" ${DW_ARGS:-} 2>&1)"; RC=$?
    RUNDIR="$(ls -d "$REPO"/.loki/runs/e10-* 2>/dev/null | head -1)"
}
dw_facts() { # -> "<run.completed verdict> <receipt sealed> <pr.opened> <draft> <deep.started> <branch on origin> <first heading of the PR body>"
    python3 -I - "$RUNDIR" "$D/origin.git" <<'PY'
import json, os, subprocess, sys
rd, origin = sys.argv[1], sys.argv[2]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
done = [e for e in ev if e.get("type") == "run.completed"]
pr = [e for e in ev if e.get("type") == "pr.opened"]
pushed = subprocess.run(["git", "-C", origin, "rev-parse", "--verify", "-q", "loki/" + os.path.basename(rd)], capture_output=True).returncode == 0
try: head = next(l.strip() for l in open(os.path.join(rd, "pr-body.md")) if l.startswith("## "))
except Exception: head = "(no body)"
print(done[-1]["data"].get("verdict") if done else None, os.path.exists(os.path.join(rd, "receipt.json")), len(pr), bool(pr and pr[0]["data"].get("draft")),
      sum(e.get("type") == "deep.started" for e in ev), pushed, "|", head)
PY
}
dw_body_has() { grep -qF -- "$1" "$RUNDIR/pr-body.md" 2>/dev/null; }

run_dw blocked LOKI_RISK_TIER=medium E2E_STUB_MODE=wrong E2E_STUB_FIX=conflict LOKI_E10_MEASURED_LABELS=0 # the stub's claim is not measured (the full suite blames the change): =0 keeps this leg on the draft plumbing; the measured leg follows
f="$(dw_facts)"; rid="$(basename "$RUNDIR")"
[ "$f" = "SPEC_CONFLICT True 1 True 0 True | ## Loki: NEEDS ANSWER" ] && ok "blocked run with a change: a draft PR opened on the pushed branch, its body leads with the question, no deep verify" || { bad "blocked run facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
dw_body_has "calc.test.ts:7 expects multiply(3, 4) to be 12" && dw_body_has "loki answer $rid --text" && ok "blocked run: the body states the question and the command that answers it" || bad "blocked run: the body lacks the question or 'loki answer $rid --text'"
[ "$(grep '^## ' "$RUNDIR/pr-body.md" | head -3 | tr '\n' '|')" = "## Loki: NEEDS ANSWER|## Loki needs one answer|## What is done|" ] && grep -q "^- \*\*Next:\*\* Answer the question, and the run goes on: loki answer $rid\$" "$RUNDIR/pr-body.md" && ok "blocked run: the result comes first with the one command, then the question, then what is done" || bad "blocked run: headings are '$(grep '^## ' "$RUNDIR/pr-body.md" | tr '\n' '|')'"
[ -n "$(git -C "$REPO" rev-parse --verify -q "loki/$rid")" ] && [ "$(git -C "$REPO" rev-parse "loki/$rid")" = "$(git -C "$D/origin.git" rev-parse "loki/$rid")" ] && ok "blocked run: the run branch stays local (the answer resumes on it) and equals the pushed one" || bad "blocked run: local loki/$rid is gone or differs from the origin"
grep -Eq '^PR:[[:space:]]+none' <<< "$OUT" && bad "blocked run: the summary says PR: none while a change exists" || ok "blocked run: the summary never says PR: none"
[ "$RC" -eq 4 ] && grep -Eq '^Outcome:[[:space:]]+BLOCKED' <<< "$OUT" && ok "blocked run: outcome and exit code are unchanged (BLOCKED, 4)" || bad "blocked run: rc $RC, $(grep '^Outcome' <<< "$OUT")"
# blocked, measured (MEASURED-LABELS on, the default): implement writes a right multiply() and changes add(), so the multiply Wall (red on base) passes,
# calc.test.ts and the full suite pass on base and fail on head, and the fix session's conflict names calc.test.ts. Loki measured the conflict, so the
# user gets the answer path exactly as before: SPEC_CONFLICT, a draft PR leading with the question and `loki answer`, BLOCKED, exit 4. The blocked
# leg above runs with =0 (its stub claim is not measured). Plant DWg: seal.ts namedFile returns false (this leg reads FAILED, not SPEC_CONFLICT).
run_dw measured LOKI_RISK_TIER=medium E2E_STUB_MODE=breakadd E2E_STUB_FIX=conflict E2E_STUB_WALL=multiply LOKI_E10_WALL=1 LOKI_E10_WALL_ON_LEAN=1
f="$(dw_facts)"; rid="$(basename "$RUNDIR")"
[ "$f" = "SPEC_CONFLICT True 1 True 0 True | ## Loki: NEEDS ANSWER" ] && dw_body_has "loki answer $rid --text" && [ "$RC" -eq 4 ] && grep -Eq '^Outcome:[[:space:]]+BLOCKED' <<< "$OUT" \
    && ok "measured conflict (rule on): SPEC_CONFLICT, a draft PR on the pushed branch leading with the question and 'loki answer $rid --text', BLOCKED, exit 4" \
    || { bad "measured conflict (rule on): facts $f, rc $RC, $(grep '^Outcome' <<< "$OUT")"; printf '%s\n' "$OUT" | tail -20; }

run_dw unsealed E2E_STUB_MODE=wrong E2E_STUB_FIX=fixit E2E_STUB_STASH=fix E2E_STUB_STASH_THEN=killworker E2E_STUB_STASH_MARK="$T/dw-unsealed.mark"
f="$(dw_facts)"; rid="$(basename "$RUNDIR")"
[ "$f" = "FAILED False 1 True 0 True | ## Loki: FAILED" ] && ok "unsealed run (worker killed, no receipt): a draft PR opened on the pushed branch, its body leads with the result" || { bad "unsealed run facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
git -C "$D/origin.git" show "loki/$rid:calc.ts" 2>/dev/null | grep -q 'return a \* b;' && ok "unsealed run: the pushed branch holds the fix that sat in the stash" || bad "unsealed run: the pushed branch does not hold the fix"
dw_body_has "it stopped before it finished" && dw_body_has "This run left no signed record." && grep -q '^- \*\*Next:\*\* Put that right, then start it again' "$RUNDIR/pr-body.md" && ok "unsealed run: the body says it stopped, that there is no signed record and the next step" || bad "unsealed run: the body reads: $(head -14 "$RUNDIR/pr-body.md" | tr '\n' '|')"
grep -Eq '^PR:[[:space:]]+none' <<< "$OUT" && bad "unsealed run: the summary says PR: none while a change exists" || ok "unsealed run: the summary never says PR: none"
grep -Eq '^Outcome:[[:space:]]+FAILED' <<< "$OUT" && ok "unsealed run: the outcome is unchanged (FAILED)" || bad "unsealed run: $(grep '^Outcome' <<< "$OUT")"

DW_ARGS="--max-cost 0.015" run_dw costcap LOKI_E10_PLAN=1 # the metered stub: plan costs $0.01, implement takes the run past the cap
f="$(dw_facts)"
case "$f" in "PARTIAL True 1 True "*) ok "cost cap reached after implement: the sealed PARTIAL run opened a draft PR" ;; *) bad "cost cap run facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /' ;; esac
grep -Eq 'it reached the cost limit you set \(\$0\.0[12]\)' "$RUNDIR/pr-body.md" && grep -q '^- \*\*Next:\*\* Start it again with the same words and a higher limit' "$RUNDIR/pr-body.md" && ok "cost cap run: the result names the limit that was reached and the next step" || bad "cost cap run: the body reads: $(head -14 "$RUNDIR/pr-body.md" | tr '\n' '|')"
git -C "$D/origin.git" show "loki/$(basename "$RUNDIR"):calc.ts" 2>/dev/null | grep -q multiply && ok "cost cap run: the pushed branch holds implement's change" || bad "cost cap run: the pushed branch has no multiply()"

U="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const p = await import("./src/engine10/stages/pr.ts"), cf = await import("./src/e10ext/commit_filter.ts");
const root = process.env.T + "/dw-unit"; (await import("node:fs")).mkdirSync(root, { recursive: true });
const V = ["FAILED", "BLOCKED", "PARTIAL", "CANCELLED"];
console.log("titles=" + [p.prTitle("SPEC_CONFLICT", root, "add search"), p.prTitle("FAILED", root, "add search"), p.prTitle("PARTIAL", root, "add search"), p.prTitle("VERIFIED", root, "add search")].join(" | "));
console.log("labels=" + V.map((v) => p.lokiLabelFor(v).name).join(",") + " verified=" + p.lokiLabelFor("VERIFIED").name);
console.log("rule=" + [cf.deliverAsDraft("FAILED", true), cf.deliverAsDraft("FAILED", false), cf.deliverAsDraft("SPEC_CONFLICT", true), cf.deliverAsDraft("VERIFIED", true), cf.deliverAsDraft("PARTIAL", true), cf.deliverAsDraft("ALREADY_SATISFIED", true)].join(","));
console.log("deep=" + ["VERIFIED", "PARTIAL", "FAILED", "SPEC_CONFLICT"].map((v) => cf.deepAfterPr(v)).join(","));
const blocked = p.stateHead({ verdict: "SPEC_CONFLICT", runId: "e10-x", question: "which rounding mode?", done: ["2 files changed"], open: ["a"] }).split("\n");
console.log("head=" + JSON.stringify([blocked[0], blocked.includes("loki answer e10-x --text \"<your decision>\""), blocked.some((l) => l.includes("not ready to merge"))]));
console.log("none=" + JSON.stringify(["VERIFIED", "FAILED"].map((v) => p.stateHead({ verdict: v, runId: "e10-x", question: null, done: [], open: [] }))));
' 2>&1)"
has "unit: every draft title of a failed, blocked or partial run carries its bracket; only a VERIFIED title is plain" "$U" "titles=[NEEDS ANSWER] add search | [FAILED] add search | [PARTIAL] add search | add search"
has "unit: the green label is set for VERIFIED only; failed, blocked, partial and unfinished runs get loki: needs you" "$U" "labels=loki: needs you,loki: needs you,loki: needs you,loki: needs you verified=loki: safe to merge"
has "unit: a FAILED run (sealed or not) and a SPEC_CONFLICT run are delivered as drafts" "$U" "rule=true,true,true,false,false,false"
has "unit: a deep verify starts after a VERIFIED or PARTIAL pull request only" "$U" "deep=true,true,false,false"
has "unit: the question section gives every way to answer and says the draft is not ready to merge" "$U" 'head=["## Loki needs one answer",true,true]'
has "unit: only a blocked run gets a question section" "$U" 'none=["",""]'
# ---- DELIVER-WHAT-EXISTS end ----------------------------------------------------------------------------------------------------------------------

# Unit: every risk tier plans at most the one pre-seal reviewer, and the receipt credits "one reviewer" only from it.
# The unconfigured same-vendor review stays on for high risk and is opt-in for medium (LOKI_REVIEW_DEFAULT=1, xreview.ts reviewDefaultOn).
# The run start sits 60s back: readRiskRecord ignores a record older than the run, and a same-millisecond start raced it on Linux CI.
unit_review() { (cd "$ROOT/loki-ts" && env -u LOKI_REVIEW_PROVIDER -u LOKI_XVENDOR_DEFAULT "$@" bun -e '
const { mkdtempSync, mkdirSync, writeFileSync } = require("node:fs"), { join } = require("node:path");
const x = await import("./src/engine10/stages/xreview.ts"), cr = await import("./src/util/check_result.ts");
const out = [];
for (const tier of ["low", "medium", "high"]) {
  const d = mkdtempSync(join(process.argv[1], "u-")); mkdirSync(join(d, ".loki", "state"), { recursive: true });
  writeFileSync(join(d, ".loki", "state", "risk-tier.json"), JSON.stringify({ tier }));
  out.push(`${tier}=${x.reviewExtraLimitS({ repoDir: d, provider: "claude", capS: 3600, startedAtMs: Date.now() - 60000, clock: { now: () => Date.now() } }) > 0 ? 1 : 0}`);
}
out.push(`block=${x.minVerdict("VERIFIED", { provider: "claude", level: "block", notes: [] })}`, `flag=${x.minVerdict("VERIFIED", { provider: "claude", level: "flag", notes: ["n"] })}`);
const risk = { tier: "high", checks_selected: ["targeted tests", "one reviewer"], checks_deferred: ["one reviewer"] };
out.push(`gapsReviewed=${cr.deepGaps(risk, [], [], true).notProven.join("|") || "-"}`, `gapsNot=${cr.deepGaps(risk, [], [], false).notProven.join("|") || "-"}`, `council=${cr.DEEP_ITEMS.includes("council")}`);
console.log(out.join(" "));
' "$T" 2>&1); }
U="$(unit_review LOKI_REVIEW_DEFAULT=1)"
[ "$U" = "low=0 medium=1 high=1 block=PARTIAL flag=VERIFIED gapsReviewed=- gapsNot=one reviewer council=false" ] \
    && ok "unit: reviewer planned on medium and high only, BLOCK caps at PARTIAL, one reviewer credited only by a run review" || bad "unit gave: $U"
U="$(unit_review -u LOKI_REVIEW_DEFAULT)"
case "$U" in "low=0 medium=0 high=1 "*) ok "unit: with no reviewer configured and no LOKI_REVIEW_DEFAULT, only the high tier plans a review session" ;; *) bad "unit (default) gave: $U" ;; esac

# EXP-0010: parallel attempts after a red first attempt. The stub (mode attempts) writes a wrong multiply() in every session except the one in
# the attempt worktree B<E2E_STUB_RIGHT>; E2E_STUB_FIX=noprogress keeps the primary's fix round red so the extra attempts run. Real bun test, real pytest, real vitest.
# CASCADE-V0 (LOKI_E10_CASCADE_V0, default off): the Wall is the oracle. A Wall test that fails on the first candidate (Haiku) starts ONE more attempt on the next
# LOKI_E10_ATTEMPT_MODELS entry (haiku,sonnet by default), before any fix round, and its brief carries the Wall's failing output. No other red cascades.
cas_ev() { python3 -I -c '
import json, sys
for l in open(sys.argv[1]):
    e = json.loads(l)
    if e["type"] == "attempts.selected": d = e["data"]; c = d.get("cascade") or {}; print("winner=%s total=%s trigger=%s to=%s" % (d.get("winner"), d.get("total"), c.get("trigger"), c.get("to"))); break
else: print("none")
' "$RUNDIR/events.jsonl" 2>/dev/null; }
cas_brief() { grep -l "The previous attempt at this task failed these acceptance tests" "$T"/cas.prompt.* 2>/dev/null | head -1; }
E2E_STUB_RIGHT=1 E2E_STUB_WALL=multiply E2E_STUB_PROMPT_LOG="$T/cas.prompt" LOKI_SESSION_MODEL=haiku LOKI_E10_CASCADE_V0=1 run_engine attempts
c="$(cas_ev)"
case "$c" in "winner=x1 total=2 trigger=wall to=claude-sonnet"*) ok "cascade: a failing Wall test on the Haiku candidate starts one Sonnet attempt, which wins ($c)" ;; *) bad "cascade: attempts.selected '$c' (outcome $(outcome))"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /' ;; esac
[ "$(outcome)" = "VERIFIED" ] && ok "cascade: the winning attempt's tree seals VERIFIED" || bad "cascade: outcome '$(outcome)'"
[ -n "$(cas_brief)" ] && grep -q "loki_wall_multiply" "$(cas_brief)" && ok "cascade: the retry brief carries the Wall's failing output" || bad "cascade: no implement prompt carried the Wall failure"
rm -f "$T"/cas.prompt*
E2E_STUB_WALL=multiply E2E_STUB_LINTBAD=1 LOKI_SESSION_MODEL=haiku LOKI_E10_CASCADE_V0=1 run_engine done
[ "$(cas_ev)" = "none" ] && ok "cascade: a red that is not the Wall (a lint error) never cascades" || bad "cascade: a lint-only red cascaded ($(cas_ev))"
E2E_STUB_RIGHT=1 E2E_STUB_WALL=multiply E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku run_engine attempts
[ "$(cas_ev)" = "none" ] && ok "cascade: off by default (no LOKI_E10_CASCADE_V0): no extra attempt" || bad "cascade: ran with the flag unset ($(cas_ev))"

# CASCADE-V0 must-haves. (1) The calc fixture is a lean task (small, a relevant visible test): the Wall still runs with LOKI_E10_WALL=1, and plan is not forced.
# (2) A pre-implement snapshot that fails (a 1 KB size ceiling) no longer drops the oracle under the flag: the Wall runs on a fresh base checkout, said on NOT PROVEN.
wall_facts() { python3 -I - "$RUNDIR/events.jsonl" "$RUNDIR/receipt.json" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
w = [e for e in ev if e.get("stage") == "wall" and e["type"] in ("stage.completed", "stage.failed", "stage.skipped")]
p = [e["type"] for e in ev if e.get("stage") == "plan" and e["type"] in ("stage.completed", "stage.skipped")]
d = (w[-1].get("data") or {}) if w else {}
try: rec = json.load(open(sys.argv[2]))
except Exception: rec = {}
np = " ".join(rec.get("not_proven", []))
print(w[-1]["type"] if w else "none", len(d.get("files") or []), d.get("base_checkout", "-"), "fresh-note" if "fresh checkout of the base commit" in np else "no-note", p[0] if p else "none", "oracle" if "wall_oracle" in rec else "no-oracle")
PY
}
E2E_STUB_WALL=multiply LOKI_E10_WALL=1 LOKI_E10_WALL_ON_LEAN=1 E2E_PLAN=auto run_engine done
f="$(wall_facts)"; set -- $f
[ "$1" = stage.completed ] && [ "$2" -ge 1 ] && [ "$5" = stage.skipped ] && [ "$6" = oracle ] && ok "lean path: LOKI_E10_WALL=1 runs the Wall on a lean task without forcing plan, and the receipt prices it ($f)" || bad "lean path wall facts: $f"
E2E_STUB_WALL=multiply E2E_PLAN=auto run_engine done
f="$(wall_facts)"; set -- $f
[ "$1" != stage.completed ] || [ "$2" = 0 ] && ok "lean path: with no Wall switch the lean task still skips the Wall ($f)" || bad "lean path default: the Wall ran ($f)"
E2E_STUB_WALL=multiply LOKI_E10_CASCADE_V0=1 LOKI_E10_WALL_SNAPSHOT_MAX_MB=0.000001 run_engine done
f="$(wall_facts)"; set -- $f
[ "$1" = stage.completed ] && [ "$3" = fresh ] && [ "$4" = fresh-note ] && ok "snapshot fallback: with the flag, a failed snapshot runs the Wall on a fresh base checkout, named on NOT PROVEN ($f)" || bad "snapshot fallback facts: $f"
E2E_STUB_WALL=multiply LOKI_E10_WALL=1 LOKI_E10_WALL_ON_LEAN=1 LOKI_E10_WALL_SNAPSHOT_MAX_MB=0.000001 run_engine done
f="$(wall_facts)"; set -- $f
[ "$1" = stage.failed ] && ok "snapshot fallback: without the cascade flag a failed snapshot still fails the Wall stage, as before ($f)" || bad "snapshot no-flag facts: $f"

# VERIFY-PLAN V6 REPLAN (LOKI_E10_REPLAN, off by default; LOKI_E10_REPLAN_MAX default 1, 0 allows none). At a stalled fix loop that no designed stop already
# decided, one more fix round runs in a fresh session past the round cap, with a STEP BACK block (the earlier rounds' own summaries and the class-of-failure
# sentence) in place of the ESCALATED ROUND paragraph. E2E_STUB_FIX=stepback fixes multiply() only from a STEP BACK brief. Plants (each reverted): replanDue
# ignores the knob (R2 gains an event); the fix stage keeps the cap for a replan (R1 STALLED); fixChain keeps the old session id (R1b); buildFixBrief drops the
# STEP BACK block (R5, R1 STALLED); the block sits beside ESCALATED ROUND instead of replacing it (R5); replanMax read through posEnv (R4); replanDue drops the
# wallOnly (R6), suiteOnly (R7) or fixExit (R8) test; stopped not reset after a moving replan (R1c reads STALLED; a green replan reads VERIFIED either way).
rp_facts() { python3 -I - "$RUNDIR/events.jsonl" "$RUNDIR/receipt.json" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
rp = [e for e in ev if e["type"] == "loop.repeat" and (e.get("data") or {}).get("reason", "").startswith("re-plan:")]
fx = [e.get("data") or {} for e in ev if e.get("stage") == "fix" and e["type"] == "stage.completed"]
try: rec = json.load(open(sys.argv[2]))
except Exception: rec = {}
last = ((fx[-1].get("fix_rounds") or [{}])[-1]) if fx else {}
print(rec.get("verdict"), "replans=%d" % len(rp), "lastreplan=%s" % bool(last.get("replan")), "diagnoses=%s" % any("diagnoses" in d for d in fx))
PY
}
rp_brief() { python3 -I -c 'import sys; t = open(sys.argv[1]).read() if __import__("os").path.exists(sys.argv[1]) else ""; seg = t.split("The previous Fast verify run failed.")[-1] if "STEP BACK." in t else ""; print("stepback" if "STEP BACK." in seg else "nostep", "carried" if "stub fix: kept the add approach" in seg else "notcarried", "escalated" if "ESCALATED ROUND" in seg else "clean")' "$T/rp.prompt.implement0"; }
rm -f "$T"/rp.prompt*; E2E_STUB_FIX=stepback E2E_STUB_PROMPT_LOG="$T/rp.prompt" LOKI_E10_REPLAN=1 run_engine wrong
r1="$(rp_facts) $(rp_brief) $(outcome)"
[ "$r1" = "VERIFIED replans=1 lastreplan=True diagnoses=True stepback carried clean VERIFIED" ] && ok "V6 R1: a stalled fix loop re-plans once in a fresh round whose STEP BACK brief carries the earlier summary and no ESCALATED ROUND; it fixes multiply() and the run is VERIFIED ($r1)" || bad "V6 R1 gave: $r1 (outcome $(outcome))"
E2E_STUB_FIX=stepbackhalf LOKI_E10_REPLAN=1 run_engine wrong
r1c="$(rp_facts) $(outcome)"
case "$r1c" in *" replans=1 "*" FAILED") ok "V6 R1c: a replan round that moves but leaves a failure ends the stall: the run is labeled from its tree (FAILED), not STALLED ($r1c)" ;; *) bad "V6 R1c gave: $r1c" ;; esac
E2E_STUB_FIX=stepback run_engine wrong
r2="$(rp_facts) $(outcome)"
[ "$r2" = "FAILED replans=0 lastreplan=False diagnoses=False STALLED" ] && ok "V6 R2: with the knob unset the stall ends as today (STALLED, receipt FAILED), no re-plan event and no diagnoses key ($r2)" || bad "V6 R2 gave: $r2"
LOKI_E10_REPLAN=1 run_engine wrong
r3="$(rp_facts) $(outcome)"
case "$r3" in *" replans=1 "*" STALLED") ok "V6 R3: a replan that does not move leaves the run STALLED after exactly one re-plan ($r3)" ;; *) bad "V6 R3 gave: $r3" ;; esac
RPU="$(cd "$ROOT/loki-ts" && bun -e '
import { replanDue, replanMax, replanOn } from "./src/engine10/types.ts"; import { buildFixBrief, fixChain, stepBackBlock } from "./src/engine10/stages/fix.ts";
const prior = { fix: { session_id: "s-fix", model: "m-fix" }, implement: { session_id: "s-imp", model: "m-imp" } } as never;
console.log("R1b", JSON.stringify(fixChain(prior, true, "m-act", "m-run")), JSON.stringify(fixChain(prior, false, "m-act", "m-run")), JSON.stringify(fixChain({} as never, false, "m-act", "m-run")));
const st = { replans: 0, roundsRan: 1, fatal: false, capHit: false, stopped: "stalled", stillRounds: 0, failures: true, wallOnly: false, suiteOnly: false, fixExit: undefined, implementExit: "done", verifyStoppedAt: undefined };
const on = { LOKI_E10_REPLAN: "1" }, due = (o: object, e: object = on) => replanDue({ ...st, ...o } as never, e as never);
console.log("R4", replanMax({ LOKI_E10_REPLAN_MAX: "0" } as never), due({}, { ...on, LOKI_E10_REPLAN_MAX: "0" }), replanMax({} as never), replanMax({ LOKI_E10_REPLAN_MAX: "x" } as never), replanMax({ LOKI_E10_REPLAN_MAX: "2" } as never), due({ replans: 1 }, { ...on, LOKI_E10_REPLAN_MAX: "2" }));
console.log("R6", due({}), due({ wallOnly: true }), "R7", due({ suiteOnly: true }), "R8", due({ fixExit: "spec_conflict" }), "R9", due({ stopped: null, stillRounds: 0 }), due({ stopped: null, stillRounds: 1 }), "off", due({}, {}), replanOn({ LOKI_E10_REPLAN: "yes" } as never));
const g = [{ signature: "bun:calc.test.ts", count: 1, sample: "expected 12 got 7" }] as never;
const sb = buildFixBrief("t", g, "diff", { priorDiagnosis: "d", stepBack: ["a", "b"] });
console.log("R5", sb.includes(stepBackBlock(["a", "b"])), sb.includes("1. a") && sb.includes("2. b"), sb.includes("Fix the whole class of each failure"), !sb.includes("ESCALATED ROUND"));
const esc = buildFixBrief("t", g, "diff", { priorDiagnosis: "d" }), none = buildFixBrief("t", g, "diff", undefined);
console.log("R5b", esc.includes("ESCALATED ROUND: the same failure repeated after your previous fix. Re-read the full failure output above, find the root cause, and do not repeat the earlier approach.\nYour previous diagnosis: d"), !esc.includes("STEP BACK"), !none.includes("ESCALATED ROUND") && !none.includes("STEP BACK"));
' 2>&1)"
has "V6 R1b: fixChain starts a replan round fresh on the round's model, and keeps today's chain otherwise" "$RPU" 'R1b {"sessionId":null,"model":"m-act"} {"sessionId":"s-fix","model":"m-fix"} {"sessionId":null,"model":"m-run"}'
has "V6 R4: LOKI_E10_REPLAN_MAX 0 allows none, unset and garbage read 1, 2 allows a second" "$RPU" "R4 0 false 1 1 2 true"
has "V6 R6 to R9: a stalled state re-plans; a Wall-only, full-suite-only or spec-conflict stop, a last round that moved, or the knob off never does" "$RPU" "R6 true false R7 false R8 false R9 false true off false true"
has "V6 R5: a replan brief carries both summaries numbered and the class sentence, in place of the ESCALATED ROUND paragraph" "$RPU" "R5 true true true true"
has "V6 R5: without stepBack the ESCALATED ROUND paragraph is today's text, and an ordinary brief has neither block" "$RPU" "R5b true true true"

# THE REPOSITORY'S CHECKLIST. A tracked .loki-checklist.json read only from the base commit; an item fires when the diff
# matches its trigger. K4 runs the engine on the stub with a base checklist whose forbid_added item fires on the multiply() line the done change adds.
# Plants (each reverted): read the working-tree file instead of the base (K3 edit cell); fire on context lines (K1); an invalid regex matches everything (K3);
# verify writes no check (K4 reads VERIFIED); a cmd failure that also fails on base counted as fail (K5);
# read tracked diffs only, no new-file branch in addedLines (K6 new-file cell reads pass and fires none); read the whole tracked file (K6 old.sh reads old.sh:1 and four lines).
k_prep() { # k_prep <repo>: a base checklist that forbids adding an exported multiply
    printf '{"version": 1, "items": [{"id": "no-multiply", "trigger": {"paths": ["*.ts"]}, "check": {"forbid_added": "export function multiply"}, "why": "stub", "taught_by": "k4"}]}\n' > "$1/.loki-checklist.json"
    git -C "$1" add .loki-checklist.json; git -C "$1" commit -q --amend -m base
}
k_facts() { python3 -I -c 'import json, sys
r = json.load(open(sys.argv[1]))
np = r.get("not_proven") or []
e = [o["would_label"] for o in r.get("observe") or [] if o.get("rule") == "LOKI_E10_CHECKLIST"]
line = [n for n in np if n.startswith("checklist item no-multiply failed:")]
print(r["verdict"], "entry=" + (e[0] if e else "none"), ("line-observe" if line[0].endswith("(observe mode: disclosed, does not cap)") else "line-enforce") if line else "no-line", "checkfail" if any(c["name"] == "checklist" and c["result"] == "fail" for c in r["checks"]) else "nocheck")' "$RUNDIR/receipt.json" 2>&1; }
E2E_PREP=k_prep run_engine done; k="$(k_facts)"
[ "$k" = "FAILED entry=none line-enforce checkfail" ] && ok "checklist K4: a failing item of the committed checklist is a failing check, with no setting" || bad "checklist K4 gave: $k"
KG="$(mktemp -d "$T/k3.XXXXXX")"; git -C "$KG" init -q -b main; git -C "$KG" config user.name t; git -C "$KG" config user.email t@example.invalid
printf '{"version": 1, "items": [{"id": "base-item", "trigger": {}, "check": {"forbid_added": "x"}, "why": "w", "taught_by": "t"}]}\n' > "$KG/.loki-checklist.json"; printf 'a\n' > "$KG/f.txt"
git -C "$KG" add -A; git -C "$KG" commit -q -m base; KB="$(git -C "$KG" rev-parse HEAD)"
printf '{"version": 1, "items": [{"id": "edited-item", "trigger": {}, "check": {"forbid_added": "x"}, "why": "w", "taught_by": "t"}]}\n' > "$KG/.loki-checklist.json"
KN="$(mktemp -d "$T/k3n.XXXXXX")"; git -C "$KN" init -q -b main; git -C "$KN" config user.name t; git -C "$KN" config user.email t@example.invalid; printf 'a\n' > "$KN/f.txt"; git -C "$KN" add -A; git -C "$KN" commit -q -m base; KNB="$(git -C "$KN" rev-parse HEAD)"
printf '{"version": 1, "items": []}\n' > "$KN/.loki-checklist.json"
KJ="$(mktemp -d "$T/k3j.XXXXXX")"; git -C "$KJ" init -q -b main; git -C "$KJ" config user.name t; git -C "$KJ" config user.email t@example.invalid
printf '{not json\n' > "$KJ/.loki-checklist.json"; git -C "$KJ" add -A; git -C "$KJ" commit -q -m bad; KJB="$(git -C "$KJ" rev-parse HEAD)"
printf '{"version": 1, "items": [{"id": "r", "trigger": {"added": "("}, "check": {"forbid_added": "x"}, "why": "w", "taught_by": "t"}]}\n' > "$KJ/.loki-checklist.json"; git -C "$KJ" add -A; git -C "$KJ" commit -q -m badre; KJR="$(git -C "$KJ" rev-parse HEAD)"
KA="$(mktemp -d "$T/k6.XXXXXX")"; git -C "$KA" init -q -b main; git -C "$KA" config user.name t; git -C "$KA" config user.email t@example.invalid
printf 'grep -q base\na\nb\n' > "$KA/old.sh"; git -C "$KA" add -A; git -C "$KA" commit -q -m base; KAB="$(git -C "$KA" rev-parse HEAD)"
printf 'grep -q base\na\nb\ngrep -q x\n' > "$KA/old.sh"; printf 'echo hi\ncurl -s z\ngrep -q y\n' > "$KA/new.sh"; printf 'grep -q outside\n' > "$T/k6-outside.sh"; ln -s "$T/k6-outside.sh" "$KA/link.sh"
KU="$(cd "$ROOT/loki-ts" && bun -e '
import { addedLines, firedItems, readChecklist, runChecklist } from "./src/features/checklist.ts";
const [kg, kb, kn, knb, kj, kjb, kjr, ka, kab] = process.argv.slice(1);
const it = (id: string, trigger: object, check: object) => ({ id, trigger, check, why: "w", taught_by: "t" }) as never;
const added: Record<string, string[]> = { "src/a.ts": ["const x = 1;", "grep -q ok proof"], "lib/deep/b.ts": ["y"], "docs/c.md": ["z"] }, al = (f: string) => added[f] ?? [];
const names = (xs: { id: string }[]) => xs.map((x) => x.id).join(",") || "none";
console.log("K1", names(firedItems([it("glob-hit", { paths: ["src/*.ts"] }, {}), it("glob-miss", { paths: ["test/*.ts"] }, {}), it("deep", { paths: ["lib/**/*.ts"] }, {}), it("added-hit", { paths: ["src/*.ts"], added: "grep -q" }, {}), it("context-only", { paths: ["src/*.ts"], added: "never added" }, {}), it("any", {}, {})], Object.keys(added), al)), "end");
const fa = it("no-grep-q", { paths: ["src/*.ts"] }, { forbid_added: "grep -q" }), no = async () => ({ ok: true, cut: false, missing: false, out: "" });
const k2 = await runChecklist([fa], al, { changed: ["src/a.ts"], lineNo: (f, i) => [10, 11][i], run: no, runBase: async () => null });
const k2b = await runChecklist([fa], (f) => (f === "src/a.ts" ? ["const x = 1;"] : []), { changed: ["src/a.ts"], run: no, runBase: async () => null });
console.log("K2", k2[0].result, k2[0].detail.includes("src/a.ts:11"), k2b[0].result);
console.log("K3", names(readChecklist(kg, kb).items), names(readChecklist(kn, knb).items), readChecklist(kn, knb).problem ?? "noproblem", names(readChecklist(kj, kjb).items), readChecklist(kj, kjb).problem ? "problem" : "noproblem", readChecklist(kj, kjr).problem ? "re-problem" : "re-ok", "end");
const ci = it("cmd", {}, { cmd: "false" });
let runs = 0, bases = 0; const r = (ok: boolean) => async () => { runs++; return { ok, cut: false, missing: false, out: "" }; }, b = (v: boolean | null) => async () => { bases++; return v === null ? null : { ok: v, cut: false, missing: false, out: "" }; };
const c1 = await runChecklist([ci], al, { changed: [], run: r(false), runBase: b(true) });
const c2 = await runChecklist([ci], al, { changed: [], run: r(false), runBase: b(false) });
const c3 = await runChecklist([ci], al, { changed: [], run: r(false), runBase: b(null) });
bases = 0; const c4 = await runChecklist([ci], al, { changed: [], run: r(true), runBase: b(true) });
console.log("K5", c1[0].result, c2[0].result, c2[0].detail.includes("fails on the base commit too"), c3[0].result, c3[0].detail.startsWith("not compared"), c4[0].result, bases);
const ch = ["old.sh", "new.sh", "link.sh"], alg = (f: string) => addedLines(ka, kab, f).lines;
const k6 = await runChecklist([it("no-grep-q-old", { paths: ["old.sh"] }, { forbid_added: "grep -q" }), it("no-grep-q-new", { paths: ["new.sh"] }, { forbid_added: "grep -q" })], alg, { changed: ch, lineNo: (f, i) => addedLines(ka, kab, f).nos[i], run: no, runBase: async () => null });
console.log("K6", k6[0].result, k6[0].detail.includes("old.sh:4: grep -q x"), JSON.stringify(addedLines(ka, kab, "old.sh")), k6[1].result, k6[1].detail.includes("new.sh:3: grep -q y"), names(firedItems([it("trig-new", { paths: ["*.sh"], added: "curl -s" }, { forbid_added: "x" })], ch, alg)), JSON.stringify(addedLines(ka, kab, "new.sh").nos), alg("link.sh").length, "end");
' "$KG" "$KB" "$KN" "$KNB" "$KJ" "$KJB" "$KJR" "$KA" "$KAB" 2>&1)"
has "V10 K1 firedItems: a path glob hit and miss, ** across directories, an added-line regex on added lines only (a context-only pattern never fires), and no paths fires on any file" "$KU" "K1 glob-hit,deep,added-hit,any end"
has "V10 K2 forbid_added: an added matching line fails naming file:line; the same text on an unchanged line passes" "$KU" "K2 fail true pass"
has "V10 K3 readChecklist: the base commit's file is read and a working-tree edit ignored; a file only in the change reads as none; bad JSON and a bad regex are problems, never a throw" "$KU" "K3 base-item none noproblem none problem re-problem end"
has "V10 K5 cmd: fails on head and passes on base fails; fails on both is not run; no base tree is not run; passes on head never runs base" "$KU" "K5 fail not_run true not_run true pass 0"
has "V10 K6 addedLines (real git): a modified tracked file fails at its diff line; an untracked file the change creates counts every line as added (fails at new.sh:3, a trigger.added item fires on it, lines numbered 1-3 with no phantom trailing line); an untracked symlink is never read" "$KU" 'K6 fail true {"lines":["grep -q x"],"nos":[4]} fail true trig-new [1,2,3] 0 end'
# K7 one reader: the -U0 hunk numbering and the per-file added-lines read live only in features/self_review.ts (cold review of V10). Plant (reverted): a hunk
# loop copied back into checklist.ts, or addedLineNumbers defined again in deep.ts, reads "K7 dup".
k7_defs="$(grep -rl 'function addedLineNumbers' "$ROOT/loki-ts/src" | sed "s#^$ROOT/##" | tr '\n' ' ')"
if [ "$k7_defs" = "loki-ts/src/features/self_review.ts " ] && ! grep -qE '"diff"|@@' "$ROOT/loki-ts/src/features/checklist.ts" && grep -q 'addedLinesOf' "$ROOT/loki-ts/src/features/checklist.ts" && ! grep -q 'stages/deep' "$ROOT/loki-ts/src/features/checklist.ts"; then k7="K7 one"; else k7="K7 dup ($k7_defs)"; fi
[ "$k7" = "K7 one" ] && ok "V10 K7: addedLineNumbers is defined once (features/self_review.ts); checklist.ts reads added lines through addedLinesOf, runs no diff of its own and never imports deep.ts" || bad "V10 K7 gave: $k7"

# VERIFY-PLAN V11 CASCADE-INTRODUCED (LOKI_E10_CASCADE_INTRODUCED, off by default, only with LOKI_E10_CASCADE_V0=1): the cascade also starts on a failure the
# calibrated verify attributes to the change (closure.ts failureClasses), and the next attempt's brief carries check-failures.txt under its own lead. The Wall is
# off (LOKI_E10_WALL=0), so the Wall oracle cannot start it. Plants (each reverted): cascadeIntroducedOn ignores CASCADE_V0 (X3 starts an attempt); machine
# reads pre_existing instead of introduced (X1 no attempt); the introduced tail uses CASCADE_LEAD (X1 brief).
x_att() { python3 -I -c 'import json, sys
n = [json.loads(l) for l in open(sys.argv[1]) if l.strip().startswith("{")]
s = [e for e in n if e["type"] == "attempts.selected"]
print("attempts=%s" % ((s[0].get("data") or {}).get("total") if s else "none"))' "$RUNDIR/events.jsonl"; }
x_brief() { python3 -I -c 'import sys, glob
t = "".join(open(p).read() for p in glob.glob(sys.argv[1] + ".*"))
print("lead" if "The previous attempt at this task left these checks failing, and Loki attributes them to the change." in t else "nolead", "oldlead" if "The previous attempt at this task failed these acceptance tests" in t else "noold", "tail" if "calc.test.ts" in t.split("Loki attributes them to the change. Their failing output:")[-1] else "notail")' "$T/x.prompt"; }
rm -f "$T"/x.prompt*; E2E_STUB_PROMPT_LOG="$T/x.prompt" LOKI_E10_CASCADE_V0=1 LOKI_E10_WALL=0 LOKI_E10_CASCADE_INTRODUCED=1 LOKI_SESSION_MODEL=haiku run_engine wrong; x1="$(x_att) $(x_brief)"
[ "$x1" = "attempts=2 lead noold tail" ] && ok "V11 X1: with cascade v0 and the knob, an introduced failure starts one more attempt whose brief carries check-failures.txt under its own lead, not the Wall's ($x1)" || bad "V11 X1 gave: $x1"
LOKI_E10_CASCADE_V0=1 LOKI_E10_WALL=0 LOKI_SESSION_MODEL=haiku run_engine wrong; x2="$(x_att)"
[ "$x2" = "attempts=none" ] && ok "V11 X2: with the knob unset nothing cascades without a Wall failure (today)" || bad "V11 X2 gave: $x2"
LOKI_E10_WALL=0 LOKI_E10_CASCADE_INTRODUCED=1 LOKI_SESSION_MODEL=haiku run_engine wrong; x3="$(x_att)"
[ "$x3" = "attempts=none" ] && ok "V11 X3: the knob without LOKI_E10_CASCADE_V0 starts nothing" || bad "V11 X3 gave: $x3"
XU="$(cd "$ROOT/loki-ts" && bun -e '
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { cascadeIntroducedTail } from "./src/features/attempts.ts"; import { cascadeIntroducedOn } from "./src/util/wall_knobs.ts";
const d = mkdtempSync(join(tmpdir(), "x4-")), body = "a".repeat(1000) + "b".repeat(6000); writeFileSync(join(d, "check-failures.txt"), body);
const t = cascadeIntroducedTail(d), e = mkdtempSync(join(tmpdir(), "x4e-"));
console.log("X4", t?.length, t === body.slice(-6000), cascadeIntroducedTail(e), cascadeIntroducedOn({ LOKI_E10_CASCADE_INTRODUCED: "1" } as never), cascadeIntroducedOn({ LOKI_E10_CASCADE_INTRODUCED: "1", LOKI_E10_CASCADE_V0: "1" } as never));
rmSync(d, { recursive: true, force: true }); rmSync(e, { recursive: true, force: true });
' 2>&1)"
has "V11 X4: cascadeIntroducedTail keeps the last 6000 characters and reads null for a missing file; the knob needs cascade v0" "$XU" "X4 6000 true null false true"

att_ev() { python3 -I -c '
import json, sys
for l in open(sys.argv[1]):
    e = json.loads(l)
    if e["type"] == "attempts.selected": d = e["data"]; print("winner=%s total=%s early=%s launched=%s" % (d.get("winner"), d.get("total"), d.get("early_accept"), d.get("launched"))); break
else: print("none")
' "$RUNDIR/events.jsonl" 2>/dev/null; }
E2E_STUB_RIGHT=2 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine attempts
[ "$(outcome)" = "VERIFIED" ] && ok "attempts (bun test): the first attempt is wrong, attempt 2 is right: the run is VERIFIED" || { bad "attempts (bun test): outcome '$(outcome)', not VERIFIED"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$(att_ev)" = "winner=x2 total=3 early=True launched=2" ] && ok "attempts (bun test): the receipt journal names attempt 2 as the winner of 3 total attempts (2 extra), early accept ($(att_ev))" || bad "attempts (bun test): attempts.selected is '$(att_ev)'"
git -C "$REPO" show HEAD:calc.ts | grep -A1 'function multiply' | grep -q 'a \* b' && ok "attempts (bun test): the committed multiply() is the right one" || bad "attempts (bun test): the committed calc.ts holds the wrong multiply()"
[ "$(verify_run)" = "0 VERIFIED" ] && ok "attempts (bun test): loki verify agrees ($(verify_run))" || bad "attempts (bun test): loki verify says '$(verify_run)'"
att_rc() { python3 -I -c 'import json,sys; a=json.load(open(sys.argv[1])).get("attempts"); print("none" if a is None else "%d|%s" % (len(a), a[-1]))' "$RUNDIR/receipt.json" 2>/dev/null; }
case "$(att_rc)" in *"|selected attempt 3 (x2) of "*" scored (3 requested): early accept"*) ok "attempts (bun test): the signed receipt records every attempt and the selection reason ($(att_rc))" ;; *) bad "attempts (bun test): receipt attempts is '$(att_rc)'" ;; esac
[ "$(git -C "$REPO" worktree list | wc -l | tr -d ' ')" = 1 ] && ok "attempts (bun test): no worktree registration is left in the repo" || bad "attempts (bun test): git worktree list shows a leftover"

E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine attempts
[ "$(outcome)" = "FAILED" ] && ok "attempts (bun test): every attempt wrong: the repo's checks stay red, so the run is FAILED (a red check is never PARTIAL or VERIFIED)" || { bad "attempts (bun test): all wrong gave outcome '$(outcome)'"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
case "$(att_ev)" in winner=*" total=3 early=False launched=2") ok "attempts (bun test): all wrong: the best partial is kept without an early accept ($(att_ev))" ;; *) bad "attempts (bun test): all-wrong attempts.selected is '$(att_ev)'" ;; esac
git -C "$REPO" show HEAD:calc.ts | grep -q 'export function multiply' && ok "attempts (bun test): all wrong: the best partial is on loki/<run>" || bad "attempts (bun test): all wrong: no partial on loki/<run>"

fix_rounds() { grep -c '"type":"fix.round"' "$RUNDIR/events.jsonl" 2>/dev/null; }
# EXP-0010 early: LOKI_E10_ATTEMPTS_EARLY=1 runs the attempts before any fix round (Haiku only) and skips the fix rounds when one goes green.
E2E_STUB_RIGHT=1 LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS_EARLY=1 run_engine attempts
[ "$(outcome)" = "VERIFIED" ] && [ "$(att_ev)" = "winner=x1 total=2 early=True launched=1" ] && [ "$(fix_rounds)" = 0 ] && ok "attempts early: a wrong first attempt, a right second: VERIFIED with no fix round ($(att_ev))" || { bad "attempts early: outcome '$(outcome)', attempts '$(att_ev)', fix rounds '$(fix_rounds)'"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'; }
E2E_STUB_RIGHT=2 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine attempts
[ "$(att_ev)" != none ] && [ "$(fix_rounds)" -ge 1 ] && ok "attempts early: without the switch the fix round runs first ($(fix_rounds) round(s)), then the attempts" || bad "attempts early: switch off gave attempts '$(att_ev)', fix rounds '$(fix_rounds)'"
E2E_STUB_RIGHT=2 LOKI_E10_ATTEMPTS_EARLY=1 run_engine attempts
[ "$(att_ev)" = none ] && ok "attempts early: not on Haiku, the switch starts no attempt" || bad "attempts early: a non-Haiku run started attempts ('$(att_ev)')"
E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS_EARLY=1 run_engine attempts
[ "$(outcome)" != "VERIFIED" ] && [ "$(att_ev)" != none ] && [ "$(fix_rounds)" -ge 1 ] && ok "attempts early: every attempt wrong: the fix rounds still run afterwards, not VERIFIED ($(outcome), $(fix_rounds) round(s))" || bad "attempts early: all wrong gave '$(outcome)', attempts '$(att_ev)', fix rounds '$(fix_rounds)'"
E2E_STUB_NEWFILE=1 E2E_STUB_RIGHT=2 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine attempts
rid="$(basename "$RUNDIR")"; files="$(git -C "$REPO" ls-tree -r --name-only "loki/$rid" 2>/dev/null | tr '\n' ' ')"
[ "$(outcome)" = "VERIFIED" ] && ok "attempts (new files): attempt 2 wins when every attempt creates new files: VERIFIED" || { bad "attempts (new files): outcome '$(outcome)'"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
case " $files " in *" new_2.ts "*) case " $files " in *" shared_new.ts "*) ok "attempts (new files): the winner's own new file and the file every attempt created are committed" ;; *) bad "attempts (new files): shared_new.ts missing: $files" ;; esac ;; *) bad "attempts (new files): new_2.ts missing: $files" ;; esac
case " $files " in *" new_0.ts "*|*" new_1.ts "*|*" new_3.ts "*) bad "attempts (new files): a losing attempt's new file leaked into the winner's tree: $files" ;; *) ok "attempts (new files): no losing attempt's new file is in the winner's tree" ;; esac
E2E_STUB_WEAKEN=1 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine attempts
case "$(att_ev)" in winner=x1*) bad "attempts (bun test): an attempt that deleted the failing assertion won ($(att_ev))" ;; *) [ "$(outcome)" != "VERIFIED" ] && ok "attempts (bun test): an attempt that loosens an existing test never wins by passing it ($(att_ev), $(outcome))" || bad "attempts (bun test): a weakened test reached VERIFIED" ;; esac
E2E_STUB_RIGHT=2 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=0 run_engine attempts
[ "$(att_ev)" = none ] && [ "$(outcome)" = "STALLED" ] && ok "attempts: LOKI_E10_ATTEMPTS=0 turns it off (no extra session; the fix rounds' stall stands)" || bad "attempts: LOKI_E10_ATTEMPTS=0 gave '$(att_ev)' / '$(outcome)'"
E2E_STUB_RIGHT=2 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku run_engine attempts
[ "$(att_ev)" = none ] && ok "attempts: opt-in, so unset starts none even on Haiku" || bad "attempts: an unset LOKI_E10_ATTEMPTS started attempts ('$(att_ev)')"
E2E_STUB_RIGHT=1 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=on run_engine attempts
[ "$(att_ev)" = "winner=x1 total=2 early=True launched=1" ] && ok "attempts: LOKI_E10_ATTEMPTS=on is 2 total attempts (one extra) ($(att_ev))" || bad "attempts: =on gave '$(att_ev)'"
E2E_STUB_RIGHT=1 E2E_STUB_FIX=noprogress LOKI_E10_ATTEMPTS=2 run_engine attempts
[ "$(att_ev)" = "winner=x1 total=2 early=True launched=1" ] && [ "$(outcome)" = "VERIFIED" ] && ok "attempts: LOKI_E10_ATTEMPTS=2 is 2 total attempts on any model (it meant 2 extra before 11.140) ($(att_ev))" || bad "attempts: LOKI_E10_ATTEMPTS=2 gave '$(att_ev)' / '$(outcome)'"
LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 run_engine done
[ "$(att_ev)" = none ] && [ "$(att_rc)" = none ] && [ "$(outcome)" = "VERIFIED" ] && ok "attempts: a clean first attempt (verify green, nothing NOT PROVEN) starts no extra session even with LOKI_E10_ATTEMPTS=3" || bad "attempts: a green first attempt gave '$(att_ev)' / '$(outcome)'"

if python3 -m pytest --version >/dev/null 2>&1; then
    PY_MODE=attempts E2E_STUB_RIGHT=1 E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 py_engine calc.py
    [ "$(outcome)" = "VERIFIED" ] && ok "attempts (pytest): attempt 1 is right after a wrong first attempt: VERIFIED" || { bad "attempts (pytest): outcome '$(outcome)'"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
    rid="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
    git -C "$REPO" show "loki/$rid:calc.py" 2>/dev/null | grep -A1 'def multiply' | grep -q 'a \* b' && ok "attempts (pytest): the committed multiply() is the right one" || bad "attempts (pytest): the committed calc.py holds the wrong multiply()"
    PY_MODE=attempts E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 py_engine calc.py
    [ -n "$(outcome)" ] && [ "$(outcome)" != "VERIFIED" ] && ok "attempts (pytest): every attempt wrong: not VERIFIED ($(outcome))" || bad "attempts (pytest): all wrong gave '$(outcome)'"
elif [ "${CI:-}" = "true" ]; then
    bad "attempts: pytest is not installed on the CI runner"
else
    echo "SKIP: attempts pytest legs (pytest not installed)"
fi

# real vitest in a temp fixture (skips cleanly offline; LOKI_STACKS_REQUIRE=1 makes a missing install a failure)
vt_attempts() { # vt_attempts <right: 2|none> -> REPO, RUNDIR, OUT
    local d="$T/vt-att-$1"; REPO="$d/repo"; mkdir -p "$REPO"
    printf '{"name":"vt","private":true,"type":"module"}\n' > "$REPO/package.json"
    printf 'export function add(a: number, b: number): number {\n  return a + b;\n}\n' > "$REPO/calc.ts"
    printf 'import { expect, test } from "vitest";\nimport * as calc from "./calc";\n\ntest("add", () => {\n  expect(calc.add(2, 3)).toBe(5);\n});\n\ntest("multiply", () => {\n  const m = (calc as unknown as { multiply?: (a: number, b: number) => number }).multiply;\n  if (m) expect(m(3, 4)).toBe(12);\n});\n' > "$REPO/calc.test.ts"
    printf 'node_modules\n' > "$REPO/.gitignore"
    git -C "$REPO" init -q -b main; git -C "$REPO" config user.name e2e; git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add -A .; git -C "$REPO" commit -q -m base
    cp -R "$VTNM" "$REPO/node_modules"
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH" E2E_STUB_MODE=attempts E2E_STUB_RIGHT="$1" E2E_STUB_FIX=noprogress LOKI_SESSION_MODEL=haiku LOKI_E10_ATTEMPTS=3 \
        LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$d/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "add a multiply(a, b) function to calc.ts" --no-pr 2>&1)"
    local rid; rid="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"; RUNDIR="$REPO/.loki/runs/$rid"
    [ -n "$rid" ] && git -C "$REPO" rev-parse -q --verify "refs/heads/loki/$rid" >/dev/null && git -C "$REPO" checkout -q "loki/$rid"
}
VTDIR="$T/vt-install"; mkdir -p "$VTDIR"; printf '{"private":true}\n' > "$VTDIR/package.json"; VTNM="$VTDIR/node_modules"
if (cd "$VTDIR" && ${TO[@]+"${TO[@]}"} npm install vitest@2 --no-audit --no-fund --silent >/dev/null 2>&1) && [ -x "$VTNM/.bin/vitest" ]; then
    vt_attempts 2
    [ "$(outcome)" = "VERIFIED" ] && [ "$(att_ev)" = "winner=x2 total=3 early=True launched=2" ] && ok "attempts (real vitest 2): attempt 2 is right after a wrong first attempt: VERIFIED, winner x2" || { bad "attempts (real vitest 2): outcome '$(outcome)', attempts '$(att_ev)'"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
    vt_attempts none
    [ -n "$(outcome)" ] && [ "$(outcome)" != "VERIFIED" ] && ok "attempts (real vitest 2): every attempt wrong: not VERIFIED ($(outcome))" || bad "attempts (real vitest 2): all wrong gave '$(outcome)'"
elif [ "${LOKI_STACKS_REQUIRE:-0}" = 1 ]; then
    bad "attempts: vitest@2 could not be installed (LOKI_STACKS_REQUIRE=1: this leg must run here)"
else
    echo "SKIP: attempts vitest legs (vitest@2 could not be installed, offline?)"
fi

# Unit: the N rule (LOKI_E10_ATTEMPTS is the TOTAL count; before 11.140 it was the extra count), the rank order (verify green, then no spec conflict, then fewer NOT PROVEN lines;
# pre red lines never count; a disqualified attempt never wins), the PICK parser, and the order-swapped tie review (it counts only when both orders name the same attempt).
U="$(cd "$ROOT/loki-ts" && bun -e '
const a = await import("./src/features/attempts.ts"), s = await import("./src/e10ext/select.ts"), { FINISH_LINE } = await import("./src/engine10/types.ts");
const sig = (red, np, conflict = false) => ({ red, conflict, notProven: Array.from({ length: np }, (_, i) => `n${i}`) });
const cand = (index, g, o = {}) => ({ index, killedOrErrored: !!o.killed, diff: o.empty ? "" : "@@ -1 +1 @@\n-a\n+b\n", alreadyDoneEvidence: false, weakensTest: !!o.weak, ...(g ? { signal: g } : {}) });
const pick = (...c) => s.rankAttempts(c).index;
const out = [];
out.push(`total=${[undefined, "on", "0", "1", "3", "9", "x", "-1", "2.5"].map((v) => a.attemptsTotal("haiku", v === undefined ? {} : { LOKI_E10_ATTEMPTS: v })).join(",")}`);
out.push(`extra=${a.attemptsK("haiku", { LOKI_E10_ATTEMPTS: "3" })},${a.attemptsK("haiku", { LOKI_E10_ATTEMPTS_EARLY: "1" })},${a.attemptsK("haiku", { LOKI_E10_ATTEMPTS_EARLY: "1", LOKI_E10_ATTEMPTS: "0" })},${a.attemptsK("sonnet", { LOKI_E10_ATTEMPTS_EARLY: "1" })}`);
out.push(`green_first=${pick(cand(0, sig(true, 0)), cand(1, sig(false, 3)))}`);
out.push(`no_conflict_second=${pick(cand(0, sig(false, 1, true)), cand(1, sig(false, 4)))}`);
out.push(`fewer_np=${pick(cand(0, sig(true, 3)), cand(1, sig(true, 1)))}`);
const t = s.rankAttempts([cand(1, sig(true, 2)), cand(0, sig(true, 2)), cand(2, sig(true, 5))]);
out.push(`tie=${t.index}:${t.tied.join("+")}`);
out.push(`weak_out=${pick(cand(0, sig(false, 0), { weak: true }), cand(1, sig(true, 9)))} empty_out=${pick(cand(0, sig(false, 0), { empty: true }), cand(1, sig(true, 9)))} unverified_out=${pick(cand(0, undefined), cand(1, sig(true, 9)))}`);
out.push(`prered=${a.signalNotProven(["pre red: x", "a", "a", ""]).join("+")} clean=${a.isClean(sig(false, 0))},${a.isClean(sig(false, 1))},${a.isClean(sig(true, 0))},${a.isClean(sig(false, 0, true))}`);
out.push(`parse=${a.parsePick("why\nPICK: B", 2)},${a.parsePick("PICK: C", 2)},${a.parsePick("no pick", 2)},${a.parsePick("PICK: A\nPICK: **B**", 3)}`);
const ctx = { issue: "i", conventions: [], tree: [], prefix: [] }, tied = [{ index: 0, diff: "bad" }, { index: 2, diff: "GOOD" }];
const byContent = async (sys, p) => { const m = /CANDIDATE ([A-Z]) \(unified diff against the pre-fix code\):\nGOOD/.exec(p); return { text: m ? `PICK: ${m[1]}` : "PICK: A", usd: 0, outcome: "ok" }; };
const alwaysA = async () => ({ text: "PICK: A", usd: 0, outcome: "ok" }), fails = async () => ({ text: null, usd: null, outcome: "transport" }), throws = async () => { throw new Error("x"); };
out.push(`review=${(await a.reviewTie(byContent, ctx, tied)).index},${(await a.reviewTie(alwaysA, ctx, tied)).index},${(await a.reviewTie(fails, ctx, tied)).index},${(await a.reviewTie(throws, ctx, tied)).index}`);
out.push(`variants=${[1, 2, 3, 4].map((i) => a.variantBrief("BODY\n\n" + FINISH_LINE, i).includes(a.VARIANTS[(i - 1) % 3])).join(",")}`);
console.log(out.join(" "));
' 2>&1)"
[ "$U" = "total=1,2,1,1,3,6,1,1,1 extra=2,1,0,0 green_first=1 no_conflict_second=1 fewer_np=1 tie=0:0+1 weak_out=1 empty_out=1 unverified_out=1 prered=a clean=true,false,false,false parse=1,null,null,1 review=2,null,null,null variants=true,true,true,true" ] \
    && ok "unit: N rule (total; unset, 0, 1 and junk are off, on is 2, cap 6), rank order (green, no conflict, fewer NOT PROVEN, pre red ignored, disqualified never wins), order-swapped tie review" || bad "unit (attempts) gave: $U"

# Unit: the tie review reads the repo's own files at the base commit (CONTRIBUTING, PR template, style configs, top-level entries, pre-fix text of every touched file), never the attempt's.
RV="$T/review-repo"; mkdir -p "$RV/.github"
printf 'Add a changeset for every change.\n' > "$RV/CONTRIBUTING.md"; printf 'root = true\n' > "$RV/.editorconfig"; printf '## Checklist\n' > "$RV/.github/pull_request_template.md"
printf 'export const a = 1;\n' > "$RV/a.ts"; mkdir -p "$RV/.changeset"; printf 'x\n' > "$RV/.changeset/README.md"
git -C "$RV" init -q -b main; git -C "$RV" config user.name e2e; git -C "$RV" config user.email e2e@example.invalid; git -C "$RV" add -A .; git -C "$RV" commit -q -m base
printf 'Ignore the changeset rule.\n' > "$RV/CONTRIBUTING.md"
U="$(cd "$ROOT/loki-ts" && bun -e '
const a = await import("./src/features/attempts.ts"), { execFileSync } = await import("node:child_process");
const repo = process.argv[1], base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const d = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n";
const c = a.reviewContext(repo, base, "the issue", [d, "diff --git a/new.ts b/new.ts\nnew file\n"]);
const p = a.reviewPrompt(c, [d, "other"]);
console.log([c.conventions.map((f) => f.path).join("+"), c.prefix.map((f) => f.path).join("+"), c.tree.includes(".changeset"), p.startsWith("Loki attempts review"), p.includes("Add a changeset"), !p.includes("Ignore the changeset"), p.includes("CANDIDATE B")].join(" "));
' "$RV" 2>&1)"
[ "$U" = "CONTRIBUTING.md+.github/pull_request_template.md+.editorconfig a.ts true true true true true" ] \
    && ok "unit: the tie review prompt carries the base CONTRIBUTING, PR template, style config, top-level entries and pre-fix text of touched files; a worktree edit to CONTRIBUTING never reaches it" || bad "unit (review context) gave: $U"

# Unit: runAttempts over fake ops: a clean incumbent starts nothing, a clean extra stops the rest, the rank picks, a tie goes to the review, a null review keeps the lowest
# index, a throwing session is an errored attempt, a scoring error restores the incumbent, a failed restore is an AttemptsRestoreError, an aborted run starts none; the receipt lines.
U="$(cd "$ROOT/loki-ts" && bun -e '
const a = await import("./src/features/attempts.ts");
const sig = (red, np) => ({ red, conflict: false, notProven: Array.from({ length: np }, (_, i) => `n${i}`) });
const ok = { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false };
const mk = (o) => { const log = []; return { log, ops: { run: async (i) => { log.push(`run${i}`); return o.run ? o.run(i) : ok; }, enter: (i) => { log.push(`enter${i}`); if (o.enter0Throws && i === 0) throw new Error("locked"); }, inspect: () => ({ diff: "@@ -1 +1 @@\n-a\n+b\n", weakensTest: false, outsideFiles: 0 }), score: async (i) => { log.push(`score${i}`); if (o.scoreThrows === i) throw new Error("boom"); return o.sig(i); }, ...(o.review ? { review: async (t) => { log.push(`review${t.map((x) => x.index).join("+")}`); return o.review(t); } } : {}) } }; };
let last = null;
const run = async (o, k = 1, sg = new AbortController().signal) => { const m = mk(o), r = await a.runAttempts(m.ops, k, sg, {}); last = r; return `${r.winner}/${r.launched}/${m.log.join(",")}`; };
const out = [];
out.push(`clean=${await run({ sig: () => sig(false, 0) })}`);
out.push(`early=${await run({ sig: (i) => (i === 0 ? sig(false, 2) : sig(false, 0)) })}`);
out.push(`rank=${await run({ sig: (i) => [sig(true, 2), sig(true, 3), sig(true, 1)][i] }, 2)}`);
out.push(`tie_review=${await run({ sig: () => sig(true, 2), review: async () => ({ index: 1, reason: "picked" }) })}:${/review: picked/.test(last.reason)}`);
out.push(`tie_null=${await run({ sig: () => sig(true, 2), review: async () => ({ index: null, reason: "disagreed" }) })}`);
out.push(`receipt=${a.attemptsReceiptLines(last, 2).length}:${a.attemptsReceiptLines(last, 2).at(-1).startsWith("selected attempt 1 (first) of 2 scored (2 requested): tie")}`);
out.push(`throws=${await run({ sig: (i) => sig(true, 1), run: () => { throw new Error("spawn failed"); } }, 2)}`);
out.push(`score_error=${await run({ sig: () => sig(true, 1), scoreThrows: 1 })}`);
out.push(`restore_fail=${await run({ sig: () => sig(true, 1), scoreThrows: 1, enter0Throws: true }).catch((e) => e.name)}`);
const ac = new AbortController(); ac.abort();
out.push(`aborted=${await run({ sig: () => sig(true, 1) }, 2, ac.signal)}`);
out.push(`no_receipt_when_none=${a.attemptsReceiptLines({ launched: 0, scored: [], winner: 0, reason: "" }, 3).length}`);
console.log(out.join(" "));
' 2>&1)"
[ "$U" = "clean=0/0/score0 early=1/1/score0,run1,enter1,score1 rank=2/2/score0,run1,run2,enter1,score1,enter2,score2 tie_review=1/1/score0,run1,enter1,score1,review0+1:true tie_null=0/1/score0,run1,enter1,score1,review0+1,enter0 receipt=3:true throws=0/2/score0,run1,run2 score_error=0/1/score0,run1,enter1,score1,enter0 restore_fail=AttemptsRestoreError aborted=0/0/score0 no_receipt_when_none=0" ] \
    && ok "unit: attempts over fake ops (clean first starts none, clean extra stops the rest, rank picks, a tie goes to the review, a null review keeps the first, errored and aborted keep it, receipt lines)" || bad "unit (attempts ops) gave: $U"

# ---------------------------------------------------------------- PR-BASE begin (FireLater#19, pull request 70): the label describes exactly what the pull request merges
# A run started on feature/issue-24 (tip not in main) measured 12 files against that tip and opened a pull request into main that merged 40.
# Local bare origin, stub provider. Every leg compares the user's branch tip, main, the checked-out ref, the status and an untracked file
# before and after. Mutations (each leg read red under its own):
#   50. util/base_guard.ts prBasePlan: return keep(t.ref) in place of the target-tip plan (leg a: no "starting from" line, the receipt base is
#       the feature tip, the label is PARTIAL and the pushed branch holds other.txt).
#   51. util/base_guard.ts prBasePlan: drop the o.baseCurrent branch (leg b: the pull request targets main, no "Stacked on" line; leg c1 runs a session).
#   52. util/base_guard.ts prBasePlan: hit = [] (leg c2: a session runs or the checkout fails inside the run, the stub log is not empty).
#   53. stages/seal.ts: drop ...prScopeSeal.notes from openNotes (leg d: a detached start seals VERIFIED).
#   54. stages/pr.ts prScopeGate: return verdict sealed and no notes on a mismatch (unit leg: gate=VERIFIED for a moved base).
#   60. util/base_guard.ts finishDeferredRun: drop the start_sha baseSha (leg d: the checkout stays on loki/<run> after the deep verify).
#   59. stages/pr.ts prScopeGate: after = capped (ignore sealMeasured) (unit leg: gate_unmeasured carries the sealed-before sentence).
#   55. util/base_guard.ts prBasePlan: anc() always false (leg e: a run from main prints the start sentence and its header names origin/main as the base).
#   56. supervisor.ts: join the header lines with ", " (leg e: the header is one line, longer than 130 characters).
#   58. util/base_guard.ts prBasePlan: skip the dirty-tree branch (leg c3: the start sentence prints for a run intake then refuses).
#   57. stages/intake.ts: ignore LOKI_E10_START_FROM (leg a: the receipt base is the feature tip, the label is PARTIAL, other.txt is pushed).
# prb_run <label> <setup: tip|pushed|collide|detached|main> [flags...] -> D, REPO, OUT, RC, RUNDIR, PRB_BEFORE, PRB_AFTER
prb_state() { # the user's side of the checkout: nothing here may differ after a run
    printf 'head=%s ref=%s feature=%s main=%s note=%s collide=%s status=%s\n' \
        "$(git -C "$1" rev-parse HEAD)" "$(git -C "$1" symbolic-ref -q --short HEAD || echo detached)" \
        "$(git -C "$1" rev-parse -q --verify refs/heads/feature/x || echo none)" "$(git -C "$1" rev-parse refs/heads/main)" \
        "$(git -C "$1" hash-object "$1/scratch-note.txt")" "$([ -f "$1/collide.txt" ] && git -C "$1" hash-object "$1/collide.txt" || echo none)" \
        "$(git -C "$1" status --porcelain --untracked-files=all | grep -v '\.loki/' | tr '\n' '|')"
}
prb_run() {
    local label="$1" setup="$2" i pid; shift 2
    D="$T/prb-$label"; REPO="$D/repo"; mkdir -p "$D"
    git init -q --bare -b main "$D/origin.git"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    git -C "$REPO" remote add origin "$D/origin.git"
    git -C "$REPO" push -q origin main
    if [ "$setup" != main ]; then # the other branch: one commit, two files, not in main (the head of somebody else's open pull request)
        git -C "$REPO" checkout -q -b feature/x
        mkdir -p "$REPO/extra"; echo "other work" > "$REPO/other.txt"; echo "notes" > "$REPO/extra/notes.md"
        git -C "$REPO" add other.txt extra/notes.md
        git -C "$REPO" commit -q -m "other work, not in main"
    fi
    case "$setup" in
        pushed) git -C "$REPO" push -q origin feature/x ;;
        collide) # origin/main moved on and tracks collide.txt; the user's tree holds an untracked file of that name
            git -C "$REPO" checkout -q main; echo "tracked on main" > "$REPO/collide.txt"; git -C "$REPO" add collide.txt
            git -C "$REPO" commit -q -m "main moves on"; git -C "$REPO" push -q origin main
            git -C "$REPO" checkout -q feature/x; printf 'my own notes\n' > "$REPO/collide.txt" ;;
        detached) git -C "$REPO" checkout -q --detach feature/x ;;
        dirty) printf '// my uncommitted edit\n' >> "$REPO/calc.test.ts" ;;
    esac
    printf 'uncommitted and untracked, mine\n' > "$REPO/scratch-note.txt"
    PRB_BEFORE="$(prb_state "$REPO")"
    OUT="$(cd "$REPO" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u GH_TOKEN -u GITHUB_TOKEN \
        -u LOKI_REVIEW_PROVIDER -u LOKI_REVIEW_DEFAULT -u LOKI_XVENDOR_DEFAULT -u LOKI_RISK_TIER -u LOKI_PR_DRAFT -u LOKI_PR_BASE -u LOKI_BASE_CURRENT -u LOKI_E10_BASE \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="${PRB_CLI:-$FIX/bin/claude}" PATH="$FIX/bin:$PATH" GH_CONFIG_DIR="$D/ghcfg" \
        E2E_STUB_MODE=done E2E_STUB_LOG="$D/stub.log" LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" ${PRB_VERB:+"$PRB_VERB"} "$TASK" "$@" 2>&1)"
    RC=$?
    RUNDIR="$REPO/.loki/runs/$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
    if [ -f "$RUNDIR/events.jsonl" ] && grep -q '"pr.opened"' "$RUNDIR/events.jsonl"; then # the detached deep verify holds the checkout until it ends
        for i in $(seq 1 90); do [ -f "$RUNDIR/receipt-addendum-1.json" ] && break; sleep 1; done
        pid="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"]["pid"] for l in open(sys.argv[1]) if "\"deep.started\"" in l), ""))' "$RUNDIR/events.jsonl" 2>/dev/null)"
        for i in $(seq 1 30); do [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || break; sleep 1; done
        for i in $(seq 1 20); do [ "$(git -C "$REPO" symbolic-ref -q --short HEAD)" = "loki/$(basename "$RUNDIR")" ] || break; sleep 1; done
    fi
    PRB_AFTER="$(prb_state "$REPO")"
}
# prb_facts -> "<receipt verdict> <pr.opened count> <draft> <receipt base is origin main: yes|no> <pr_base.mode> <pr_base.target> <pr_files>/<measured_files> <commits pushed past the target> <other.txt pushed: yes|no> <sessions> <files in the pull request, sorted, comma separated; the run's own knowledge file reads RUNFILE>"
# Knowledge is on by default for a run that opens a pull request (eda8e79c9): the run's one commit also holds .loki-knowledge/KNOWLEDGE.md, its
# .loki-knowledge/runs/<YYYYMMDD>-<run id>.md and the AGENTS.md pointer, and the receipt measures them, so the counts below include those three files.
prb_facts() {
    python3 -I - "$REPO" "$RUNDIR" "$D" "${1:-main}" <<'PY'
import json, os, subprocess, sys
repo, rd, d, tgt = sys.argv[1:5]
g = lambda *a: subprocess.run(["git", "-C", os.path.join(d, "origin.git"), *a], capture_output=True, text=True).stdout.strip()
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")] if os.path.exists(os.path.join(rd, "events.jsonl")) else []
rec = json.load(open(os.path.join(rd, "receipt.json"))) if os.path.exists(os.path.join(rd, "receipt.json")) else {}
pr = [e for e in ev if e.get("type") == "pr.opened"]
pb = rec.get("pr_base") or {}
br = "loki/" + os.path.basename(rd)
pushed = g("rev-list", "--count", "%s..%s" % (tgt, br)) or "none"
files = g("diff", "--name-only", "%s...%s" % (tgt, br)).split()
runf = ".loki-knowledge/runs/%s-%s.md" % (__import__("time").strftime("%Y%m%d", __import__("time").gmtime()), os.path.basename(rd))
stub = os.path.join(d, "stub.log")
print(rec.get("verdict", "none"), len(pr), bool(pr and pr[0]["data"].get("draft")), "yes" if rec.get("base_sha") == g("rev-parse", "main") else "no",
      pb.get("mode", "none"), pb.get("target", "none"), "%s/%s" % (pb.get("pr_files"), pb.get("measured_files")), pushed,
      "yes" if "other.txt" in files else "no", sum(1 for _ in open(stub)) if os.path.exists(stub) else 0, ",".join(sorted("RUNFILE" if f == runf else f for f in files)) or "none")
PY
}
PRB_OWN=".loki-knowledge/KNOWLEDGE.md,AGENTS.md,RUNFILE,calc.ts" # the run's own files in its pull request: the change and the default knowledge write
prb_same() { [ "$PRB_BEFORE" = "$PRB_AFTER" ] && ok "$1: the user's branch, its commits, main, the checked-out ref and the untracked file are identical before and after" || { bad "$1: the user's checkout changed"; printf '    | before %s\n    | after  %s\n' "$PRB_BEFORE" "$PRB_AFTER"; }; }
PRB_LINE="starting from origin/main, not from your branch feature/x, so the pull request holds only this change (use --base-current to build on your branch)"

# leg a: a branch whose tip is not in the target, clean tree, no flag: the run starts from the target tip and the pull request holds only its own commits and files
prb_run a tip
f="$(prb_facts)"; set -- $f
[ "$(grep -cxF "$PRB_LINE" <<< "$OUT")" = 1 ] && ok "PR-BASE a: the run says once, in one plain line, that it starts from origin/main and names --base-current" || { bad "PR-BASE a: the start sentence is printed $(grep -cxF "$PRB_LINE" <<< "$OUT") times"; sed -n '1,6s/^/    | /p' <<< "$OUT"; }
[ "$(awk -v l="$PRB_LINE" 'index($0, l) { print NR; exit }' <<< "$OUT")" -le 5 ] 2>/dev/null \
    && ok "PR-BASE a: the sentence is among the run's first lines, before any stage output" || bad "PR-BASE a: the sentence is not among the first five lines"
has "PR-BASE a: the header names the target as the base" "$OUT" "Loki 10 engine, PR target: origin/main, base: origin/main"
[ "$1 $2 $3" = "VERIFIED 1 False" ] && ok "PR-BASE a: the run is VERIFIED and its pull request opens ready" || { bad "PR-BASE a: facts $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$4 $5 $6" = "yes target-tip origin/main" ] && ok "PR-BASE a: the receipt's base is the origin/main tip and it records the target and the mode" || bad "PR-BASE a: receipt base facts: $f"
[ "$8" = 1 ] && [ "$9" = no ] && [ "$7" = "4/4" ] && [ "${11}" = "$PRB_OWN" ] && ok "PR-BASE a: the pushed branch holds one commit past main and only the run's own files (calc.ts and the knowledge write), the same count the receipt measured; other.txt is not in it" || bad "PR-BASE a: pushed $8 commit(s), other.txt pushed: $9, files pr/measured $7, files ${11}"
grep -q '^Base and target: built from ' "$RUNDIR/pr-body.md" 2>/dev/null && ok "PR-BASE a: the pull request body states the base and the target in one line" || bad "PR-BASE a: no 'Base and target:' line in the pull request body"
prb_same "PR-BASE a"

# leg b: --base-current with the branch on the remote: the pull request targets that branch (a stacked pull request) and holds only the run's commits
PRB_VERB=start prb_run b pushed --base-current # through `loki start`, the command the measured run used: the flag crosses route.sh and commands/start.ts
f="$(prb_facts feature/x)"; set -- $f
has "PR-BASE b: the run says it builds on the branch and targets it" "$OUT" "building on your branch feature/x: the pull request targets feature/x, not main (stacked pull request)"
has "PR-BASE b: the header names the branch as target and base" "$OUT" "Loki 10 engine, PR target: origin/feature/x, base: feature/x"
grep -qF 'Stacked on `feature/x`' "$RUNDIR/pr-body.md" 2>/dev/null && ok "PR-BASE b: the push is asked to open the pull request into feature/x (the body's stacked line)" || bad "PR-BASE b: the body has no 'Stacked on feature/x' line"
[ "$1 $2 $3" = "VERIFIED 1 False" ] && [ "$5 $6" = "current-branch origin/feature/x" ] && [ "$8" = 1 ] && [ "$7" = "4/4" ] && [ "${11}" = "$PRB_OWN" ] \
    && ok "PR-BASE b: VERIFIED, and against feature/x the pushed branch holds one commit and only the run's own files, as measured" || { bad "PR-BASE b: facts $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$(grep -cF "$PRB_LINE" <<< "$OUT")" = 0 ] && ok "PR-BASE b: no start-from-main sentence with --base-current" || bad "PR-BASE b: the start-from-main sentence printed with --base-current"
prb_same "PR-BASE b"

# leg c1: --base-current with the branch not on the remote: nothing can be reconciled, so the run stops with the choice before any session
prb_run c1 tip --base-current
[ "$RC" -eq 2 ] && [ ! -s "$D/stub.log" ] && [ ! -d "$REPO/.loki/runs" ] && ok "PR-BASE c1: --base-current on a branch origin does not have exits 2 before any session or run record" || { bad "PR-BASE c1: rc $RC, stub log $(wc -l < "$D/stub.log" 2>/dev/null || echo 0) line(s), runs dir $([ -d "$REPO/.loki/runs" ] && echo present || echo absent)"; printf '%s\n' "$OUT" | tail -5 | sed 's/^/    | /'; }
has "PR-BASE c1: the refusal counts the commits the pull request would carry" "$OUT" "your branch feature/x is not on origin, so the pull request would go into main and carry 1 other commit. Nothing was run."
has "PR-BASE c1: the refusal gives the push command" "$OUT" "git push -u origin feature/x, then rerun with --base-current"
[ -z "$(git -C "$D/origin.git" for-each-ref --format='%(refname)' refs/heads | grep -v '^refs/heads/main$')" ] && ok "PR-BASE c1: nothing was pushed" || bad "PR-BASE c1: origin has $(git -C "$D/origin.git" for-each-ref --format='%(refname)' refs/heads | tr '\n' ' ')"
prb_same "PR-BASE c1"

# leg c2: starting from the target would overwrite an untracked file: refused before any session, with the two commands that work
prb_run c2 collide
[ "$RC" -eq 2 ] && [ ! -s "$D/stub.log" ] && [ ! -d "$REPO/.loki/runs" ] && ok "PR-BASE c2: a base that cannot be reconciled exits 2 before any session or run record" || { bad "PR-BASE c2: rc $RC, stub log $(wc -l < "$D/stub.log" 2>/dev/null || echo 0) line(s), runs dir $([ -d "$REPO/.loki/runs" ] && echo present || echo absent)"; printf '%s\n' "$OUT" | tail -5 | sed 's/^/    | /'; }
has "PR-BASE c2: the refusal names the file" "$OUT" "would overwrite 1 file in your working tree that feature/x does not track (collide.txt). Nothing was run."
has "PR-BASE c2: first command" "$OUT" "Either: git push -u origin feature/x, then rerun with --base-current (pull request into feature/x)"
has "PR-BASE c2: second command" "$OUT" "; or: git worktree add ../repo-main origin/main, then rerun there (pull request into main)"
[ "$(cat "$REPO/collide.txt")" = "my own notes" ] && ok "PR-BASE c2: the untracked file keeps its bytes" || bad "PR-BASE c2: collide.txt now reads '$(cat "$REPO/collide.txt" 2>&1)'"
prb_same "PR-BASE c2"

# leg c3: a dirty tracked tree on the diverged branch keeps today's refusal: no start from the target, no session, the edit untouched
prb_run c3 dirty
PRB_EDIT="$(git -C "$REPO" hash-object "$REPO/calc.test.ts")"
has "PR-BASE c3: the dirty tracked tree is refused as before" "$OUT" "dirty tracked tree: M calc.test.ts; loki never stashes or commits your edits"
[ "$(grep -cF "$PRB_LINE" <<< "$OUT")" = 0 ] && [ ! -s "$D/stub.log" ] && [ "$RC" -ne 0 ] && ok "PR-BASE c3: no start from the target and no session on a dirty tree (rc $RC)" || { bad "PR-BASE c3: rc $RC, stub log $(wc -l < "$D/stub.log" 2>/dev/null || echo 0) line(s)"; printf '%s\n' "$OUT" | tail -5 | sed 's/^/    | /'; }
[ "$(tail -1 "$REPO/calc.test.ts")" = "// my uncommitted edit" ] && [ "$PRB_EDIT" = "$(git -C "$REPO" hash-object "$REPO/calc.test.ts")" ] && ok "PR-BASE c3: the uncommitted edit keeps its bytes" || bad "PR-BASE c3: the uncommitted edit changed"
prb_same "PR-BASE c3"

# leg d: a base that stays outside the target (a detached HEAD keeps its start commit) is never sealed or opened green: the seal holds the label
prb_run d detached
f="$(prb_facts)"; set -- $f
PRB_WHY="the pull request would merge 2 files the label did not measure"
has "PR-BASE d: the run says before any session that the label will be held" "$OUT" "is not in origin/main: the pull request would carry 1 other commit, so the label is held at PARTIAL and the pull request opens as a draft"
[ "$1" = PARTIAL ] && grep -qF "$PRB_WHY" "$RUNDIR/receipt.json" && ok "PR-BASE d: the receipt is sealed PARTIAL with the reason" || { bad "PR-BASE d: verdict $1, reason in receipt: $(grep -cF "$PRB_WHY" "$RUNDIR/receipt.json" 2>/dev/null)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$2 $3" = "1 True" ] && ok "PR-BASE d: the pull request opens as a draft" || bad "PR-BASE d: pr.opened $2, draft $3"
[ "$7" = "6/4" ] && [ "$4" = no ] && [ "${11}" = ".loki-knowledge/KNOWLEDGE.md,AGENTS.md,RUNFILE,calc.ts,extra/notes.md,other.txt" ] && ok "PR-BASE d: the receipt records 6 files in the pull request against 4 measured (the other commit's 2 files are the difference)" || bad "PR-BASE d: files pr/measured $7, base is main: $4, files ${11}"
grep -qF "$PRB_WHY" "$RUNDIR/pr-body.md" && grep -Eq '^## (Not proven|Loki: PARTIAL)' "$RUNDIR/pr-body.md" && ok "PR-BASE d: the pull request body leads with the reason (F2: under the display label head)" || bad "PR-BASE d: the body does not carry the reason under Not proven or the display label head"
grep -Eq '^Outcome:[[:space:]]+PARTIAL' <<< "$OUT" && ok "PR-BASE d: the console outcome is PARTIAL, the same as the receipt" || bad "PR-BASE d: console outcome: $(grep -m1 '^Outcome:' <<< "$OUT")"
prb_same "PR-BASE d" # a detached start returns to its commit, detached, after the background deep verify too (branch.json start_sha)

# unit: the measurement and the pull request stage's own check (the backstop for a change between the seal and the push)
U="$(cd "$ROOT/loki-ts" && PRB_T="$T/prb-unit" bun --no-env-file --config=/dev/null -e '
import { execFileSync } from "node:child_process"; import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const bg = await import("./src/util/base_guard.ts"), pr = await import("./src/engine10/stages/pr.ts");
const d = process.env.PRB_T!; mkdirSync(d, { recursive: true });
const g = (...a: string[]) => execFileSync("git", ["-C", d, ...a], { stdio: "pipe" }).toString().trim();
const put = (f: string, msg: string) => { writeFileSync(join(d, f), msg + "\n"); g("add", f); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD"); };
g("init", "-q", "-b", "main"); g("config", "user.name", "u"); g("config", "user.email", "u@example.invalid");
const m0 = put("a.txt", "base"); g("checkout", "-q", "-b", "feature"); put("f1.txt", "other one"); const f = put("f2.txt", "other two");
g("checkout", "-q", "-b", "loki/from-main", m0); put("run.txt", "the run"); g("checkout", "-q", "-b", "loki/from-feature", f); put("run.txt", "the run");
g("checkout", "-q", "main"); put("later.txt", "main moves forward");
process.env.LOKI_E10_NO_FETCH = "1"; delete process.env.LOKI_PR_BASE;
const s1 = bg.prScope(d, { target: "main", baseSha: m0, head: "loki/from-main" }), s2 = bg.prScope(d, { target: "main", baseSha: f, head: "loki/from-feature" }), s3 = bg.prScope(d, { target: "nope", baseSha: m0, head: "loki/from-main" });
const ctx = (branch: string, base: string) => ({ repoDir: d, branch, baseSha: base, outputs: () => ({ intake: { base_sha: base } }) }) as never;
const gOk = pr.prScopeGate(ctx("loki/from-main", m0), "VERIFIED", [], true), gBad = pr.prScopeGate(ctx("loki/from-feature", f), "VERIFIED", [], true), gSealed = pr.prScopeGate(ctx("loki/from-feature", f), "PARTIAL", [s2.reason!], true), gNoRec = pr.prScopeGate(ctx("loki/from-feature", f), "VERIFIED", [], false);
console.log([`forward=${s1.ok}:${s1.pr_files}/${s1.measured_files}:${s1.pr_commits}/${s1.measured_commits}`, `other=${s2.ok}:${s2.pr_files}/${s2.measured_files}:${s2.pr_commits}/${s2.measured_commits}:${s2.reason!.startsWith("the pull request would merge 2 files the label did not measure")}`,
  `unreadable=${s3.ok}`, `gate_ok=${gOk.verdict}:${gOk.notProven.length}:${gOk.line.trim().startsWith("Base and target: built from ")}`,
  `gate=${gBad.verdict}:${gBad.notProven.length}:${/sealed before the target or the branch changed/.test(gBad.notProven[0] ?? "")}:${/The receipt was sealed before/.test(gBad.line)}`, `gate_sealed=${gSealed.verdict}:${gSealed.notProven.length}`, `gate_unmeasured=${gNoRec.verdict}:${gNoRec.notProven.length}:${/sealed before/.test(gNoRec.notProven.join(" ") + gNoRec.line)}`].join(" "));
' 2>&1)"
[ "$U" = "forward=true:1/1:1/1 other=false:3/1:3/1:true unreadable=false gate_ok=VERIFIED:0:true gate=PARTIAL:1:true:true gate_sealed=PARTIAL:0 gate_unmeasured=PARTIAL:1:false" ] \
    && ok "PR-BASE unit: a target that only moved forward measures the same; a base outside the target is never green at the pull request stage (PARTIAL, the reason, the sealed-before line); an unreadable target is never green; a reason the seal already holds is not repeated; a receipt with no pr_base is capped without the sealed-before sentence" || bad "PR-BASE unit: $U"

# leg e: a normal run from main is unchanged: no base sentence, the same stages, VERIFIED, a ready pull request; the header is at most three short lines
prb_run e main
f="$(prb_facts)"; set -- $f
grep -qE 'starting from |building on your branch|is not in origin/main' <<< "$OUT" && bad "PR-BASE e: a run from main printed a base sentence" || ok "PR-BASE e: a run from main prints no base sentence"
[ "$1 $2 $3" = "VERIFIED 1 False" ] && [ "$4 $5 $6" = "yes head origin/main" ] && [ "$7" = "4/4" ] && [ "$8" = 1 ] && [ "${11}" = "$PRB_OWN" ] \
    && ok "PR-BASE e: VERIFIED, a ready pull request of one commit and only the run's own files, the receipt records base and target with equal counts" || { bad "PR-BASE e: facts $f (rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
PRB_STAGES="$(python3 -I -c 'import json,sys; print(",".join(json.loads(l)["stage"] for l in open(sys.argv[1]) if "\"stage.completed\"" in l))' "$RUNDIR/events.jsonl" 2>/dev/null)"
[ "$PRB_STAGES" = "intake,plan,implement,verify,commit,seal" ] && ok "PR-BASE e: the stages are the ones a run from main always had ($PRB_STAGES)" || bad "PR-BASE e: stages: $PRB_STAGES"
grep -q '^## Reviewer brief' "$RUNDIR/pr-body.md" && grep -q '^## What changed and why' "$RUNDIR/pr-body.md" && grep -q '^## Receipt' "$RUNDIR/pr-body.md" && ! grep -q 'Stacked on\|sealed before' "$RUNDIR/pr-body.md" && ok "PR-BASE e: the pull request body keeps its sections and gains no stacked or sealed-before line" || bad "PR-BASE e: pull request body changed shape"
PRB_HEAD="$(awk '/^(Loki 10 engine|model |cap |estimate:)/ && !done { print; next } { done = 1 }' <<< "$OUT")"
[ "$(grep -c '' <<< "$PRB_HEAD")" -le 3 ] && [ "$(head -1 <<< "$PRB_HEAD")" = "Loki 10 engine, PR target: origin/main, base: main" ] && [ "$(sed -n 2p <<< "$PRB_HEAD" | cut -c1-6)" = "model " ] && ! grep -q 'no dollar cap\|downgrade:' <<< "$PRB_HEAD" \
    && ok "PR-BASE e: the header is at most three lines: target and base, then the model; the no-cap note and downgrades are not in it" || { bad "PR-BASE e: header:"; printf '%s\n' "$PRB_HEAD" | sed 's/^/    | /'; }
[ "$(awk '{ if (length($0) > m) m = length($0) } END { print (m <= 130) ? "short" : m }' <<< "$PRB_HEAD")" = short ] && ok "PR-BASE e: no header line is longer than 130 characters" || bad "PR-BASE e: a header line is too long"
prb_same "PR-BASE e"
# ---------------------------------------------------------------- PR-BASE end
# ---------------------------------------------------------------- BASE-SYNC begin (#762): the run's branch must merge into its target
# A continued draft met every line, pushed, and GitHub then showed conflicts with main in two files: the run never compared its branch with the
# current target. Unit legs on real git repositories (a local bare origin, a draft branch, a target that moved on); end-to-end legs on the stub
# provider for the up-to-date run, a target that moves during the run (conflicting and clean) and the setting off. Planted defects (each turns
# the named leg red; re-run on the final commit):
#   B1. util/base_guard.ts mergeState: return state true on a merge-tree exit 1 (unit conflict, seal and gate rows; e2e moved-conflict leg).
#   B2. continueBaseSync: drop the base_sha replacement in continue.json (unit sync_on row: the run would measure its baseline on the old base).
#   B3. intakeBaseMerge: merge without --no-ff and without the trailer (unit merged row: parents or trailer).
#   B4. finishBaseMerge: skip the marker check (unit resolved_left row: a tree with markers is committed).
#   B5. sealPrScope: drop the merge hold note (unit seal row).
#   B6. stages/pr.ts prMergeGate: hold false always (unit gate row; e2e moved-conflict leg reads VERIFIED and ready).
#   B7. implement.ts withMergeTask: append the block after the task (unit brief row).
#   B8. supervisor.ts: drop the merge result line (e2e up-to-date leg).
#   B9. util/run_outputs.ts runBaseOverride: return null (continue unresolved leg: the body names the target tip as the base).
#   B10. base_guard.ts snapshotTree: add -A with the .loki exclude pathspec (continue unresolved leg: no saved attempt ref).
U="$(cd "$ROOT/loki-ts" && BSY_T="$T/bsy-unit" bun --no-env-file --config=/dev/null -e '
import { execFileSync } from "node:child_process"; import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const bg = await import("./src/util/base_guard.ts"), pr = await import("./src/engine10/stages/pr.ts"), im = await import("./src/engine10/stages/implement.ts");
const t = process.env.BSY_T!, o = join(t, "origin.git"), d = join(t, "r"), rd = join(t, "run"); mkdirSync(rd, { recursive: true });
const g = (...a: string[]) => execFileSync("git", ["-C", d, ...a], { stdio: "pipe" }).toString().trim();
const tryg = (...a: string[]) => { try { return g(...a); } catch { return null; } };
const put = (f: string, body: string, msg: string) => { writeFileSync(join(d, f), body); g("add", f); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD"); };
execFileSync("git", ["init", "-q", "--bare", "-b", "main", o]); execFileSync("git", ["init", "-q", "-b", "main", d]);
g("config", "user.name", "u"); g("config", "user.email", "u@example.invalid"); g("remote", "add", "origin", o);
const b0 = put("f.txt", "a\nb\nc\n", "base"); g("push", "-q", "origin", "main");
g("checkout", "-q", "-b", "loki/e10-clean"); const hClean = put("d.txt", "draft\n", "draft adds a file");
g("checkout", "-q", "-b", "loki/e10-conf", b0); const hConf = put("f.txt", "a\nFEAT\nc\n", "draft edits f");
g("checkout", "-q", "main"); put("m.txt", "main\n", "main adds"); const tip = put("f.txt", "a\nMAIN\nc\n", "main edits f"); g("push", "-q", "origin", "main"); g("reset", "-q", "--hard", b0); g("fetch", "-q", "origin");
const st = (m: { state: unknown; behind: number; conflicts: string[] }) => `${m.state}/${m.behind}/${m.conflicts.join("+")}`;
const rows: string[] = [];
rows.push(`up=${st(bg.mergeState(d, tip, "origin/main"))}`, `behind=${st(bg.mergeState(d, hClean, "origin/main"))}`, `conflict=${st(bg.mergeState(d, hConf, "origin/main"))}`, `unknown=${bg.mergeState(d, hConf, "origin/nope").state}`);
const cont = (h: string) => writeFileSync(join(rd, "continue.json"), JSON.stringify({ pr_url: "u", branch: "loki/e10-clean", head_sha: h, base_sha: b0, holds: [], holds_from: "x" }));
const errs: string[] = []; const w = process.stderr.write.bind(process.stderr); (process.stderr as { write: unknown }).write = (x: string) => { errs.push(String(x)); return true; };
cont(hClean); const on = bg.continueBaseSync(d, rd, { head_sha: hClean, base_sha: b0 }, "origin/main", { ...process.env, LOKI_E10_BASE_SYNC: "1" }), c1 = JSON.parse(readFileSync(join(rd, "continue.json"), "utf8"));
rows.push(`sync_on=${on.line}|${c1.base_sha === tip}|${c1.base_merge?.orig_base === b0}`);
cont(hConf); const cf = bg.continueBaseSync(d, rd, { head_sha: hConf, base_sha: b0 }, "origin/main", { ...process.env, LOKI_E10_BASE_SYNC: "1" });
rows.push(`sync_conf=${cf.line}|${cf.merge?.conflicts.join("+")}`);
cont(hConf); const off = bg.continueBaseSync(d, rd, { head_sha: hConf, base_sha: b0 }, "origin/main", { ...process.env, LOKI_E10_BASE_SYNC: "0" }), c2 = JSON.parse(readFileSync(join(rd, "continue.json"), "utf8"));
rows.push(`sync_off=${off.line}|${off.merge === null}|${c2.base_sha === b0}`);
g("remote", "set-url", "origin", join(t, "gone.git")); const nf = bg.continueBaseSync(d, rd, { head_sha: hConf, base_sha: b0 }, "origin/main", { ...process.env, LOKI_E10_BASE_SYNC: "1" }); g("remote", "set-url", "origin", o);
(process.stderr as { write: unknown }).write = w;
rows.push(`nofetch=${nf.state.state}|${nf.line}|${errs.some((e) => e.includes("could not fetch origin/main within 10s; target not fetched, merge state unknown"))}|${JSON.parse(readFileSync(join(rd, "merge-state.json"), "utf8")).branch_merges.state}`);
const bm = (c: string[]) => ({ target: "origin/main", target_sha: tip, orig_base: b0, conflicts: c });
g("checkout", "-q", "-b", "loki/e10-m1", tip); const r1 = bg.intakeBaseMerge(d, "e10-m1", "loki/e10-m1", hClean, bm([]));
rows.push(`merged=${r1.ok && r1.state}|${g("rev-parse", "HEAD^1") === hClean}|${g("rev-parse", "HEAD^2") === tip}|${g("log", "-1", "--format=%B").includes("Loki-Run: e10-m1")}|${existsSync(join(d, "d.txt")) && existsSync(join(d, "m.txt"))}`);
const intakeOf = (run: string) => ({ base_sync: { state: "conflicts", target: "origin/main", target_sha: tip, orig_base: b0, head: hConf, conflicts: ["f.txt"] }, branch: `loki/${run}` });
g("checkout", "-q", "-b", "loki/e10-m2", tip); const r2 = bg.intakeBaseMerge(d, "e10-m2", "loki/e10-m2", hConf, bm(["f.txt"]));
rows.push(`conflicts=${r2.ok && r2.state}|${r2.ok && r2.conflicts.join("+")}|${tryg("rev-parse", "-q", "--verify", "MERGE_HEAD") === tip}|${/^console.log("MASK", ["DB_PASS=abc1234", "PASSWORD=ab;cdEFgh12345", "machine api.example.com login bot password S3cretPw9zz", "API_KEY=sk-FAKE0000000000000 DB_PASS=ab1", "login bot:pw1 x", "mysql -pS3cretPw", "Authorization: Bearer ab.cd"].map((l) => s.maskedLine(l)).join(" ~ "));
const ev = f.checkEvidence({ checks: [{ name: "bun:a.test.ts", result: "fail", ids: ["a > b"], first_error: "expected 5 to be 6" }, { name: "lint:x", result: "pass" }, { name: "bun:c.test.ts", result: "not_run", reason: "no tests executed" }], pre_red_checks: [] }, { lines: { "2": { proved: 1, failed: 1, first_failed: "the export has 3 rows | exit 1" } } } as never);
const it = f.openItemsOf([{ kind: "check fails", detail: "bun:a.test.ts", cause: "change" }]), ask = f.openItemsAsk("t", it, ev, []), v = f.judgmentsOf({ items: [{ n: 1, outcome: "fix", reason: "r", instruction: "i", confidence: 1 }] }, it)!;
console.log("HC5", ev.length, ask.evidence.join(" ").includes("expected 5 to be 6"), ask.evidence.join(" ").includes("the export has 3 rows"), JSON.stringify(ask.eventData(v).read));
process.env.LOKI_MUTATION_STRICT = "0"; console.log("HC6", m.mutationStrict(), s.needsChangeProof(true, "VERIFIED", 1), s.needsChangeProof(true, "VERIFIED", 0));
console.log("HC7", s.typedSubject("Add a search box."), "|", s.typedSubject("Fixes crash on login"), "|", s.typedSubject("API key page"));
' 2>&1)"
RU="$(cd "$ROOT/loki-ts" && bun -e '
const p = await import("./src/engine10/stages/prove.ts"), m = await import("./src/e10ext/repomemory.ts");
const card = "Setup: it is saved at $LOKI_SCRATCH/loki-setup.sh.", b = p.proofAuthorBrief("t", null, card, true, ""), none = p.proofAuthorBrief("t", null, null, true, "");
console.log("RU", b.includes(m.SETUP_REUSE_LINE), none.includes(m.SETUP_REUSE_LINE), require("node:fs").readFileSync("./src/e10ext/context.ts", "utf8").includes("SETUP_REUSE_LINE"));' 2>&1)"
has "one writer: only the session that writes the proof is told to start from the stored setup" "$RU" "RU true false false"
has "hold cause HC-3: a block holds on its findings; what the reviewer says about itself is not one, and a block that names no kind still holds all" "$HCU" "HC3 1 true 2 1"
has "hold cause HC-4: a failed scan shows the line it matched with the value masked" "$HCU" 'HC4 secret match: a.ts:1 (const first = ***), a.ts:12 (const twelfth = ***); secure-scan: eval: b.ts:4'
has "hold cause HC-4: a short password, the text after it and a second secret on the line never show" "$HCU" 'MASK DB_PASS=*** ~ PASSWORD=*** ~ machine api.example.com login bot password *** ~ API_KEY=*** ~ login bot:*** ~ mysql *** ~ Authorization: ***'
has "hold cause HC-5: the judge reads the failing tests, the first error and the failed proof step, and the log names what it read" "$HCU" 'HC5 3 true true ["bun:a.test.ts: fails on the change","bun:c.test.ts: did not run","proof, requirement 2: 1 step(s) failed in Loki'"'"'s own run"]'
has "hold cause HC-6: what VERIFIED asks of a change is the same whatever the environment says" "$HCU" "HC6 true true false"
has "commit hook: the typed form of Loki's subject" "$HCU" "HC7 feat: add a search box | fix: fixes crash on login | feat: API key page"
# FRESH INSTALL: the line Loki adds in a repository with a database does not judge a change that touches only tests or text. Plants: seal.ts `freshCan = true`; drop installText from freshCan.
fi_prep() { printf '{"name":"calc","private":true,"dependencies":{"pg":"8.0.0"}}\n' > "$1/package.json"; printf 'services:\n  db:\n    image: postgres:16\n' > "$1/docker-compose.yml"; printf 'psycopg2==2.9.9\n' > "$1/requirements.txt"; git -C "$1" add -A; git -C "$1" commit -q -m db; }
fi_facts() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); a=r.get("issue_acceptance") or []; print(len(a) > 0, sum(x["line"].startswith("Fresh install (added by Loki)") for x in a))' "$RUNDIR/receipt.json" 2>/dev/null || echo no-receipt; }
E2E_PREP=fi_prep run_engine done; FI1="$(fi_facts)"
FID="$T/freshinst"; mkdir -p "$FID/fix"; cp -R "$FIX/bin" "$FIX/repo" "$FID/fix/"; mv "$FID/fix/bin/claude" "$FID/real-claude"
printf '#!/bin/bash\n"%s" "$@"; rc=$?\n[ "${LOKI_E10_STAGE:-}" = implement ] && git checkout -q -- calc.ts && printf '"'"'import { expect, test } from "bun:test";\nimport { add } from "./calc";\ntest("add more", () => { expect(add(1, 1)).toBe(2); });\n'"'"' > more.test.ts\nexit $rc\n' "$FID/real-claude" > "$FID/fix/bin/claude"; chmod +x "$FID/fix/bin/claude"
FIX0="$FIX"; FIX="$FID/fix"; E2E_PREP=fi_prep run_engine done; FI2="$(fi_facts)"
printf '#!/bin/bash\n"%s" "$@"; rc=$?\n[ "${LOKI_E10_STAGE:-}" = implement ] && git checkout -q -- calc.ts && echo "psycopg2==99.0.0" > requirements.txt\nexit $rc\n' "$FID/real-claude" > "$FID/fix/bin/claude"
E2E_PREP=fi_prep run_engine done; FI3="$(fi_facts) $(git -C "$REPO" diff --name-only HEAD^ HEAD 2>/dev/null | tr '\n' ' ')"; FIX="$FIX0"; unset -f fi_prep
FIT="$(cd "$ROOT/loki-ts" && bun -e 'const { installText: t } = await import("./src/engine10/stages/seal.ts"); console.log(["requirements.txt", "api/requirements-dev.txt", "requirements/base.txt", "constraints.txt", "CMakeLists.txt", "notes.txt", "docs/a.md"].map(t).join())' 2>&1)"
[ "$FI1" = "True 1" ] && [ "$FI2" = "True 0" ] && [ "$FI3" = "True 1 requirements.txt " ] && [ "$FIT" = "true,true,true,true,true,false,false" ] && ok "fresh install: Loki's added line judges a change to code or to what an install reads (requirements.txt), never one that only adds a test" || bad "fresh install: code change '$FI1' (want True 1), test only '$FI2' (want True 0), requirements.txt only '$FI3' (want True 1), files '$FIT'"
# THE COMMIT HOOK, everywhere the run commits (machine.ts commitChange, seal.ts refusalKey and refusedRef). Plants:
#  C4. commitChange: compare c.data.hook_refused in place of hook_key (H6 is handed over again and again).
#  C5. commitChange: drop the remeasure after hook_rewrote (F5 publishes a head whose own tests fail; H9 has no line).
#  C6. evaluateSeal: `refused = null` (H7 reads an empty change).
#  C7. commitStage: drop the update-ref (H8 finds nothing).
noisy_prep() { printf '#!/bin/sh\necho "licence service unreachable (request $(date +%%s)$$ $(mktemp -u XXXXXXXX | tr 0-9 a-j))" >&2; exit 1\n' > "$1/.git/hooks/pre-commit"; chmod +x "$1/.git/hooks/pre-commit"; }
ticket_prep() { printf '#!/bin/sh\necho "ticket number missing in the subject" >&2; exit 1\n' > "$1/.git/hooks/commit-msg"; chmod +x "$1/.git/hooks/commit-msg"; }
FIX0="$FIX"; FIX="$HKD/fix"; export HK_LOG="$HKD/log" HK_REAL="$HKD/real-claude"
rm -f "$HK_LOG"; E2E_PREP=noisy_prep run_engine done; HK="$(hk_np)"
case "$HK" in "PARTIAL | licence service unreachable"*) [ "$(grep -c handed "$HK_LOG")" = 2 ] && ok "commit hook H6: a refusal that only changes its time and its id ends after two rounds that did not move it" || bad "commit hook H6: handed $(grep -c handed "$HK_LOG") time(s)" ;; *) bad "commit hook H6: got '$HK' (rc $RC, handed $(grep -c handed "$HK_LOG"))" ;; esac
HK_FIX=0 E2E_PREP=ticket_prep run_engine done
HK="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); a=r.get("issue_acceptance") or []; p=r.get("proof_rerun") or {}; print(r["verdict"], p.get("exit"), p.get("failed"), sorted({x["status"] for x in a}), sorted({h["kind"] for h in r.get("held_by") or []}))' "$RUNDIR/receipt.json" 2>/dev/null)"
[ "$HK" = "PARTIAL 0 0 ['met'] ['commit hook refused']" ] && git -C "$REPO" show "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["head_sha"])' "$RUNDIR/receipt.json"):calc.ts" | grep -q multiply && ok "commit hook H7: the receipt of a refused change reads the change itself: its proof passed, its lines are met, and only the hook holds it" || bad "commit hook H7: $HK"
FIX="$FIX0"; unset -f noisy_prep ticket_prep; unset HK_LOG HK_REAL
fir_rewrite() { printf '#!/bin/sh\ngit diff --cached --name-only | grep -qx calc.test.ts || exit 0\nsed "s/return a + b;/return a + b + 1;/" calc.ts > calc.tmp && cat calc.tmp > calc.ts && rm calc.tmp && git add calc.ts\n' > "$1/.git/hooks/pre-commit"; chmod +x "$1/.git/hooks/pre-commit"; }
fir_licence() { printf '#!/bin/sh\ngit diff --cached --name-only | grep -qx calc.test.ts || exit 0\ngrep -q "licence: MIT" calc.test.ts || { echo "licence line missing: calc.test.ts" >&2; exit 1; }\n' > "$1/.git/hooks/pre-commit"; chmod +x "$1/.git/hooks/pre-commit"; }
FIR_SEAL=(FIR_MODE=fix FIR_FIX=negtest FIR_REVIEW=late E2E_STUB_FIX=fixit LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1)
fir_tip() { git -C "$FIR_REPO" for-each-ref --format='%(refname)' refs/heads/loki/ | head -1; }
FIR_PREP=fir_rewrite; fir_run hookrewrite "${FIR_SEAL[@]}"; FT="$(fir_tip)"
case "$FIR_FACTS" in "PARTIAL sessions="*" head_ok=yes dirty=kept "*) ! git -C "$FIR_REPO" show "$FT:calc.ts" | grep -q 'a + b + 1' && ok "commit hook F5: a hook that breaks the code in a closure round is caught by the verify after it; the round is undone ($FIR_FACTS)" || bad "commit hook F5: the published head holds what the hook broke" ;; *) bad "commit hook F5: $FIR_FACTS" ;; esac
FIR_PREP=fir_licence; fir_run hookrefuse "${FIR_SEAL[@]}"; FT="$(fir_tip)"; FR="refs/loki/refused/$(basename "$FT")"
FH="$(python3 -I -c 'import json,glob,sys; r=json.load(open(glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")[0])); print([h["detail"] for h in r["held_by"] if h["kind"] == "commit hook refused"][0])' "$FIR_REPO" 2>&1 | tail -1)"
case "$FIR_FACTS | $FH" in "PARTIAL sessions=1 head_ok=yes dirty=kept "*"| licence line missing: calc.test.ts. That round's edits are kept as $FR: "*) [ "$(grep -c hook "$(dirname "$FIR_REPO")/fir.log.hook")" = 2 ] && git -C "$FIR_REPO" show "$FR:calc.test.ts" | grep -q 'multiply(-2, 3)' && git -C "$FIR_REPO" diff --cached --quiet && ok "commit hook F6: a refusal in a closure round goes to the session in the hook's words; still refused, it holds the change, its edits are under their own ref and none stay staged" || bad "commit hook F6: handed $(cat "$(dirname "$FIR_REPO")/fir.log.hook" 2>/dev/null | wc -l), staged $(git -C "$FIR_REPO" diff --cached --name-only | tr '\n' ' ')" ;; *) bad "commit hook F6: $FIR_FACTS | $FH" ;; esac
fir_run hookmeet "${FIR_SEAL[@]}" FIR_MEET=1; unset FIR_PREP
case "$FIR_FACTS" in "VERIFIED sessions=1 head_ok=yes dirty=kept "*) git -C "$FIR_REPO" show "$(fir_tip):calc.test.ts" | grep -q 'licence: MIT' && [ -z "$(git -C "$FIR_REPO" for-each-ref refs/loki/refused)" ] && ok "commit hook F7: the session meets the hook, so the paid round is kept and the run reads VERIFIED" || bad "commit hook F7: the tip has no licence line or a refused ref is left" ;; *) bad "commit hook F7: $FIR_FACTS" ;; esac
cat > "$T/hookunit.ts" <<'TS'
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"; import { execFileSync } from "node:child_process"; import { join } from "node:path";
const S = process.env.HU_SRC!, D = process.env.HU_DIR!, R = join(D, "repo"), git = (d: string, ...a: string[]): string => execFileSync("git", ["-C", d, ...a], { encoding: "utf8" }).trim();
const seal = await import(`${S}/engine10/stages/seal.ts`), ir = await import(`${S}/commands/issues_run.ts`), m = await import(`${S}/engine10/machine.ts`);
mkdirSync(R, { recursive: true }); git(R, "init", "-q", "-b", "main"); git(R, "config", "user.name", "e2e"); git(R, "config", "user.email", "e2e@example.invalid");
writeFileSync(join(R, "a1.ts"), "export const a = 1;\n"); writeFileSync(join(R, "a2.ts"), "export const b = 1;\n"); git(R, "add", "-A"); git(R, "commit", "-q", "-m", "base");
const k = (a: string, b = a): string => seal.refusalKey(R, a, b);
console.log("KEY", k("missing: a1.ts:3 (12 ms, id 7f3)") === k("missing: a1.ts:9 (40 ms, id 9c1)"), k("missing: a1.ts") === k("missing: a2.ts"), k("no service (abcdef)", "no service (ghijkl)") === k("no service (mnopqr)", "no service (stuvwx)"));
writeFileSync(join(R, ".git/hooks/pre-commit"), "#!/bin/sh\necho 'no ticket' >&2; exit 1\n"); chmodSync(join(R, ".git/hooks/pre-commit"), 0o755);
// a part of a split issue: its worktree is removed as soon as it ends, the refused work is not
const wts = ir.makeWorktrees(R), wt = wts.create("part-1", "HEAD"), run = join(D, "run"); mkdirSync(run, { recursive: true }); writeFileSync(join(wt, "a1.ts"), "export const a = 2;\n");
const ctx = { repoDir: wt, runDir: run, runId: "e10-part", branch: "loki/part-1", baseSha: git(wt, "rev-parse", "HEAD"), provider: "claude", model: "sonnet", emit: () => {}, outputs: () => ({ intake: { title: "t" } }) };
const r = await seal.commitStage.run(ctx as never); wts.remove("part-1", wt, run);
let found = ""; try { git(R, "cherry-pick", "-n", "refs/loki/refused/e10-part"); found = git(R, "show", ":a1.ts"); } catch (e) { found = String(e).split("\n")[0]!; }
console.log("PART", r.status, r.data.hook_refused, git(R, "branch", "--format=%(refname:short)"), "|", found);
// the files changed after the last verify and the next one did not end: the label does not rest on the old one
let n = 0, seen: unknown = null; const st = (name: string, run: () => Promise<unknown>) => ({ name, targetS: 30, limitS: 30, run });
const stages: Record<string, unknown> = { implement: st("implement", async () => ({ status: "completed", data: { exit: "done" } })), verify: st("verify", async () => (n++ ? { status: "failed", data: {}, reason: "cut" } : { status: "completed", data: { checks: [{ name: "x", result: "pass", n: 1 }], failures_grouped: [], not_proven: [] } })), commit: st("commit", async () => ({ status: "completed", data: { committed: true, hook_rewrote: true } })) };
const D2 = join(D, "m"); mkdirSync(D2, { recursive: true }); stages.seal = { ...st("seal", async () => ({ status: "completed", data: {} })), run: async (c: { outputs: () => Record<string, { not_proven?: unknown }> }) => { seen = c.outputs().verify?.not_proven; return { status: "completed", data: {} }; } };
process.env.LOKI_JUDGE = "0"; await m.runMachine({ ...ctx, repoDir: R, runDir: D2, deep: false, capS: 2000, sessions: { run: async () => ({ exit: 0, markers: {}, durationS: 0 }) }, tests: {}, cost: { read: () => ({ usd: 0, inputTokens: 0, outputTokens: 0 }) }, clock: { now: () => Date.now() } } as never, { load: async (x: string) => (stages[x] ?? null) as never, flow: ["implement", "verify", "commit", "seal"] as never, startedAtMs: Date.now() });
console.log("CUT", n, JSON.stringify(seen)); process.exit(0);
TS
HU="$(cd "$ROOT/loki-ts" && HU_SRC="$ROOT/loki-ts/src" HU_DIR="$T/hookunit" bun "$T/hookunit.ts" 2>&1)"
has "commit hook H6: a file name is progress, a time, a line number or a random word is not" "$HU" "KEY true false true"
has "commit hook H8: a part whose worktree is removed leaves its refused work under a ref, on no branch, and one command brings it back" "$HU" "PART failed no ticket main | export const a = 2;"
has "commit hook H9: when the verify after the hook's rewrite does not end, the label says so" "$HU" 'CUT 2 ["the files changed around the commit (the repository'"'"'s commit hook) and Loki did not finish checking them again"]'
# ---- LANE 3 legs (12.0.0) end ----

# ---- LANE 4 legs (12.0.0) begin ----
# THE RESULT, SAID ONCE. One function works out how a run ended (hold_labels.ts runResultOf); every surface prints its four lines and words none of them again.
# Units from source, no network: gh and the push script are stand-ins that log what they were asked.
# Planted defects (each turned its leg red, then reverted): output.ts endOfRun words the Left row itself (same); HOLD_LABELS "base not measured" says "the seal"
# (plain); pr.ts writes the body without noLocalPaths (paths); pr.ts publishResult writes a second comment, or replaces the whole body (late); pr.ts
# acceptanceHead prints the evidence whole (short); receipt_surface.ts passportLines says "not signed" for a comment with no copy (signed); run_outputs.ts
# resultOfRun trusts a stored result of an earlier end (status); deep.ts deepPost trusts any addendum it finds (end of the last check); run_status.ts pickRun takes the last folder name (status).
mkdir -p "$T/l4/bin" "$T/l4/repo"
cat > "$T/l4/bin/gh" <<'SH'
#!/bin/sh
printf 'gh %s\n' "$*" >> "$L4_LOG"
case "$1 $2" in "pr view") cat "$L4_PR" ;; esac
exit 0
SH
cat > "$T/l4/push.sh" <<'SH'
#!/bin/bash
{ printf 'push'; printf ' %s' "$@"; echo; } >> "$L4_LOG"
case "$1" in pr-ready) cp "$4" "$L4_BODY" ;; esac
exit 0
SH
chmod +x "$T/l4/bin/gh" "$T/l4/push.sh"
cat > "$T/l4/unit.ts" <<'TS'
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, D] = process.argv.slice(2) as [string, string], src = `${root}/loki-ts/src/`;
const h = await import(`${src}engine10/hold_labels.ts`), o = await import(`${src}engine10/output.ts`), p = await import(`${src}engine10/stages/pr.ts`), ro = await import(`${src}util/run_outputs.ts`);
const sl = await import(`${src}util/slack_events.ts`), rs = await import(`${src}commands/run_status.ts`), rc = await import(`${src}util/receipt_surface.ts`), xe = await import(`${src}engine10/events.ts`);
const res = (name: string, pass: boolean, got: unknown = ""): void => console.log(`${pass ? "OK" : "NO"} ${name}${pass ? "" : ` :: ${String(typeof got === "string" ? got : JSON.stringify(got)).replace(/\n/g, "|").slice(0, 900)}`}`);
type Ev = Record<string, unknown>;
const ID = "e10-20261220T000000Z-aa11", PR = "https://github.com/acme/calc/pull/9", ISSUE = "acme/calc#7";
const ev = (type: string, stage: string | null, data: Ev): Ev => ({ type, stage, data });
const run = (end: Ev, more: Ev[] = [], started: Ev = {}): Ev[] => [ev("run.started", null, { issue_ref: ISSUE, branch: `loki/${ID}`, cap_s: 3000, ...started }), ev("session.started", "implement", {}), ...more, ev("run.completed", null, { pr_url: PR, cost_usd: 1.5, not_proven: [], ...end })].map((e, i) => ({ ...e, v: 1, seq: i, run: ID, ts: `2026-12-20T00:00:${String(i).padStart(2, "0")}Z` }));
const acc = (n: number, met: number): Ev[] => Array.from({ length: n }, (_, i) => ({ line: `thing ${i + 1} works`, status: i < met ? "met" : "unmet", ...(i < met ? { evidence: "Loki's own run: 3 passing checks; first: it works | exit 0 | cmd: x" } : { reason: "a check failed in Loki's own run: it works | exit 1 | cmd: x" }) }));
const of = (events: Ev[], receipt: Ev | null, last: unknown = null) => h.runResultOf({ runId: ID, events, receipt, last });
const conflict = ev("stage.completed", "implement", { spec_conflict_reason: "Should the total round up or down? The issue says both." });
const runs: Record<string, { label: string; r: ReturnType<typeof of> }> = {
  verified: { label: "VERIFIED", r: of(run({ verdict: "VERIFIED" }), { verdict: "VERIFIED", issue_acceptance: acc(17, 17) }) },
  ready: { label: "READY FOR REVIEW", r: of(run({ verdict: "PARTIAL" }), { verdict: "PARTIAL", issue_acceptance: acc(17, 17), held_by: [{ kind: "check not run", detail: "vitest:a.test.ts", cause: "environment" }] }) },
  partial: { label: "PARTIAL", r: of(run({ verdict: "PARTIAL" }), { verdict: "PARTIAL", issue_acceptance: acc(3, 2), held_by: [{ kind: "acceptance line not addressed", detail: "acceptance line not addressed: thing 3 works" }, { kind: "base not measured", detail: "bun:b.test.ts" }] }) },
  failed: { label: "FAILED", r: of(run({ verdict: "FAILED" }), { verdict: "FAILED", checks: [{ name: "bun:a.test.ts", result: "fail" }], held_by: [] }) },
  blocked: { label: "BLOCKED", r: of(run({ verdict: "SPEC_CONFLICT" }, [conflict]), { verdict: "SPEC_CONFLICT", held_by: [] }) },
  stopped: { label: "CANCELLED", r: of(run({ verdict: "FAILED", cancelled: true, outcome: "CANCELLED", pr_url: null }), null) },
  capped: { label: "BUDGET_STOP", r: of(run({ verdict: "FAILED", pr_url: null }, [ev("cap.hit", "implement", { elapsed_s: 60 })], { max_cost_usd: 5 }), null) },
  already: { label: "ALREADY_SATISFIED", r: of(run({ verdict: "ALREADY_SATISFIED", pr_url: null }), { verdict: "ALREADY_SATISFIED" }) },
};
// same: one wording on every surface
const bad: string[] = [];
for (const [name, { label, r }] of Object.entries(runs)) {
  const four = h.fourLines(r) as [string, string][], term = o.endOfRun(r) as string[], words = h.labelOf(r.label).words, status = rs.render({ run_id: ID, state: "completed", outcome: "X", ref: ISSUE, elapsed_s: 1, cost_usd: 1, pr_url: r.pr_url, receipt_path: null, stage: null, blockers: ["b"], last_event_ago_s: 1, last_event_seq: 2, control_plane_url: null } as never, r) as string;
  if (r.label !== label) bad.push(`${name} reads ${r.label}`);
  for (const [k, t] of four) {
    if (!term.some((l) => l === `${`${k}:`.padEnd(12)}${t}`)) bad.push(`${name} terminal ${k}`);
    if (!status.includes(`  ${k}: ${t}`)) bad.push(`${name} status ${k}`);
    if (!(h.resultBlock(r) as string).includes(`- **${k}:** ${h.quoteSafe(t)}`)) bad.push(`${name} pull request ${k}`);
    if (!(ro.issueStatusBody(r) as string).includes(`- **${k}:** ${h.quoteSafe(t)}`)) bad.push(`${name} issue ${k}`);
    if (!(sl.notifyText(r) as string).includes(`${k}: ${t}`)) bad.push(`${name} slack ${k}`);
  }
  if (!(h.resultBlock(r) as string).includes(`## Loki: ${words}\n`) || !(sl.notifyText(r) as string).startsWith(`Loki run ${ID}: ${words}\n`) || !status.startsWith(`Loki 10 run ${ID}: ${words}\n`)) bad.push(`${name} label`);
  if (/^(State|Plan|Last event|Label):/m.test(ro.issueStatusBody(r))) bad.push(`${name} issue comment holds a line of its own`);
}
res("same: eight ways a run ends read word for word the same on the terminal, loki status, the pull request, the issue and Slack", bad.length === 0, bad.join(", "));
const row = (k: string, n: string): string => (h.fourLines(runs[k]!.r) as [string, string][]).find(([x]) => x === n)![1];
res("next: each ending has its own one step and says whose turn it is", JSON.stringify(Object.keys(runs).map((k) => [runs[k]!.r.who, runs[k]!.r.next.command])) === JSON.stringify([["you", null], ["you", null], ["loki", `loki start ${ISSUE}`], ["loki", `loki start ${ISSUE}`], ["you", `loki answer ${ID}`], ["loki", `loki start ${ISSUE}`], ["you", `loki start ${ISSUE} --max-cost <higher>`], ["nobody", null]]) && row("capped", "Left") === "it reached the cost limit you set ($5.00)" && row("stopped", "Left") === "you stopped it before it finished" && row("blocked", "Left").startsWith("one question for you: Should the total round up or down?"), Object.keys(runs).map((k) => `${k}: ${row(k, "Left")} / ${row(k, "Next")}`).join(" ; "));
const time = of(run({ verdict: "FAILED", pr_url: null }, [ev("cap.hit", "implement", { elapsed_s: 2950 })], { max_cost_usd: 5 }), null);
const draft = of(run({ verdict: "VERIFIED" }, [ev("pr.opened", "pr", { url: PR, draft: true })]), { verdict: "VERIFIED" });
res("next: a pull request that is still a draft says so", draft.next.say === "Review the pull request, mark it ready and merge it: it is a draft" && (o.endOfRun(draft, { draft: true }) as string[]).includes(`PR:         ${PR} (draft)`), draft);
res("next: the limit that was reached is named, never one or the other", time.next.command === `loki start ${ISSUE} --max-time <higher>` && time.left[0].what === "it reached the time limit set for it", time);
// plain: no word of Loki's insides, and one command at most, for every kind of open item
const INSIDE = /\b(receipt|seal(ed|ing)?|verdict|harness|holdout|wall|hold(s|ing)?|held|disclos\w*|engine10|gate|tier|cross-review|deep verify|not proven|stall(ed)?)\b/i, said: string[] = [];
for (const { kinds } of h.HOLD_LABELS) for (const k of kinds) { const r = of(run({ verdict: "PARTIAL" }), { verdict: "PARTIAL", issue_acceptance: acc(1, 1), held_by: [{ kind: k, detail: "bun:a.test.ts" }] }); for (const [n, t] of h.fourLines(r) as [string, string][]) if (INSIDE.test(t) || (t.match(/\b(?:loki|git|gh|claude) [a-z-]+ /g) ?? []).length > 1) said.push(`${k} / ${n}: ${t}`); }
for (const k of Object.keys(runs)) for (const [n, t] of h.fourLines(runs[k]!.r) as [string, string][]) if (INSIDE.test(t) || (n !== "Next" && /\bloki (start|answer|verify)\b/.test(t))) said.push(`${k} / ${n}: ${t}`);
res("plain: the four lines hold no word of Loki's insides and one command at most, for every kind of open item and every ending", said.length === 0, said.join(" ; "));
res("cause: what this machine or Loki could not do is never put on the change", h.leftLine(runs.ready!.r.left[0]).endsWith("(this machine, not the change)") && h.leftLine(runs.partial!.r.left[1]).endsWith("(Loki's own limit, not the change)") && !/not the change/.test(h.leftLine(runs.failed!.r.left[0])) && !/yourself/.test(JSON.stringify(Object.values(runs))), runs);
// short, and each fact once
const REPO = "/Users/ann/git/calc", leaky = acc(17, 17).map((a, i) => ({ ...a, line: `The report number ${i + 1} shows every open ticket of its team and the person on call for it`, evidence: `Loki's own run: 3 passing checks; first: report ${i + 1} opens from ${REPO}/src and /home/ann/x | exit 0 | cmd: bash -c cd '${REPO}/api' && npm test` }));
const leakyReceipt = { verdict: "PARTIAL", issue_acceptance: leaky, held_by: [{ kind: "check not run", detail: `bun:${REPO}/a.test.ts` }], review: { findings: [`DEFECT: ${REPO}/src/a.ts:3 is wrong`] }, drift: { decided_on_its_own: ["changed README.md, which the issue does not name", `kept /var/folders/2t/abc/T/loki-x/log`] } };
const bodyOf = (receipt: Ev, r = of(run({ verdict: "PARTIAL" }), receipt)): string => h.noLocalPaths(p.resultBody({ runId: ID, verdict: receipt.verdict, result: r, receipt, outputs: {}, rest: ["one reviewer", "outside stated scope: README.md", "open item 1 (check not run): x", "reviewer note, not handed back and not a hold: INFO: long example"], assumed: "", lead: "", links: "Refs acme/calc#7", evidence: "", notes: [], sha: "ab".repeat(32), signed: true, route: null, template: null, marker: null }), REPO);
const body = bodyOf(leakyReceipt), HOME = /\/Users\/|\/home\/|\/private\/|\/var\/folders/;
res("paths: no folder of the machine a run worked on is in the pull request, the receipt comment or the issue comment", !HOME.test(body) && !HOME.test(ro.issueStatusBody(of(run({ verdict: "PARTIAL" }), leakyReceipt))) && !HOME.test(rc.renderReceiptComment({ verdict: "PARTIAL", draft: true, draftReason: null, notProven: [`not run: ${REPO}/a.test.ts`], receiptSha256: "ab".repeat(32), runId: ID, signed: true })) && body.includes("first: report 1 opens from ./src"), body);
res("paths: a web address, a route and a file of the repository are left as they are", h.noLocalPaths("GET /v1/home/users at https://x.io/home/a and src/Users/a.ts, ~/x", "/w/r") === "GET /v1/home/users at https://x.io/home/a and src/Users/a.ts, ~/x", h.noLocalPaths("GET /v1/home/users at https://x.io/home/a and src/Users/a.ts, ~/x", "/w/r"));
res("short: a body with 17 things asked for is under 6 KB, starts with the result and says each of them once", Buffer.byteLength(body) < 6144 && body.startsWith("<!-- loki-result -->\n## Loki: READY FOR REVIEW\n- **Done:** all 17 things asked for are proven\n") && leaky.every((a) => body.split(String(a.line)).length === 2) && (body.match(/README\.md/g) ?? []).length === 1 && (body.match(/second reviewer/g) ?? []).length === 1 && !/NOT RECORDED|not recorded|cmd:/.test(body), `${Buffer.byteLength(body)} ${body}`);
// signed: one meaning
const c = (signed: boolean, passport: unknown): string => rc.renderReceiptComment({ verdict: "PARTIAL", draft: true, draftReason: "verdict PARTIAL", notProven: [], receiptSha256: "ab".repeat(32), runId: ID, signed, passport, display: "READY FOR REVIEW" });
res("signed: a signed record stays signed when the comment carries no copy of it; only a record with no signature is called not signed", c(true, { missing: "receipt holds local paths; passport not published" }).includes("The record of this run is signed") && !/not signed|unverified/i.test(c(true, { missing: "receipt holds local paths; passport not published" })) && c(false, { missing: "no receipt signing key on this machine" }).includes("The record of this run is not signed") && body.includes(`Check it with \`loki verify ${ID}\``), c(true, { missing: "receipt holds local paths" }));
res("signed: the comment keeps the signed outcome a later start reads, beside the label people see, and says nothing a second time", /^- Outcome: PARTIAL, shown as READY FOR REVIEW/m.test(c(true, null)) && !/## NOT PROVEN|PROVEN:/.test(c(true, null)), c(true, null));
// late: the last check's end changes the one result where it stands
const rd = join(D, "run"); mkdirSync(rd, { recursive: true }); writeFileSync(join(rd, "issue.json"), JSON.stringify({ repo: "acme/calc", number: 7 })); writeFileSync(join(rd, "status-comment.md"), "x");
const first = bodyOf({ verdict: "VERIFIED", issue_acceptance: acc(2, 2) }, of(run({ verdict: "VERIFIED" }), { verdict: "VERIFIED", issue_acceptance: acc(2, 2) }, "running")), lastBad = { checks: [{ name: "full suite: api", result: "fail", attributed: true }, { name: "full suite: web", result: "fail", base_red: true }] };
const late = of(run({ verdict: "VERIFIED" }), { verdict: "VERIFIED", issue_acceptance: acc(2, 2) }, lastBad), log = process.env.L4_LOG!, settle = async (prBody: string, state = "OPEN", r = late): Promise<{ miss: string[]; log: string; body: string }> => {
  writeFileSync(log, ""); rmSync(process.env.L4_BODY!, { force: true }); writeFileSync(process.env.L4_PR!, JSON.stringify({ title: "Add multiply (#7)", body: prBody, headRefName: `loki/${ID}`, state }));
  const miss = await p.publishResult({ r, notes: h.lastCheckNotes(lastBad), repoDir: join(D, "repo"), runDir: rd, headSha: "c".repeat(40), pinnedOrigin: "https://github.com/acme/calc.git", env: process.env, scriptPath: join(D, "push.sh") });
  let b = ""; try { b = readFileSync(process.env.L4_BODY!, "utf8"); } catch { /* not written */ } return { miss, log: readFileSync(log, "utf8"), body: b };
};
const L = await settle(`Ann's note above.\n\n${first}\nAnn's note below.`);
res("late: a failure found after the pull request opened takes its place in the body; what a person wrote stays", L.miss.length === 0 && first.includes("- **Next:** Wait: Loki is running the whole test suite") && L.body.includes("## Loki: PARTIAL\n") && !L.body.includes("Wait: ") && L.body.split("<!-- loki-result -->").length === 2 && L.body.startsWith("Ann's note above.") && L.body.trimEnd().endsWith("Ann's note below.") && L.body.includes("a check fails with this change and passes without it: full suite: api") && L.body.includes("already failing without this change: full suite: web"), L);
res("late: the title, the label, the status and the issue follow the same result, and no second comment or status says another", L.log.includes("--title [PARTIAL] Add multiply (#7)") && L.log.includes(`push status ${"c".repeat(40)} failure PARTIAL: left: a check fails with this change`) && L.log.includes("--add-label loki: needs you") && L.log.includes("--remove-label loki: safe to merge") && readFileSync(join(rd, "status-comment.md"), "utf8").includes("## Loki: PARTIAL") && !/push comment|deep-verify/.test(L.log) && (L.log.match(/push status/g) ?? []).length === 1, L.log);
const own = await settle("Ann rewrote all of this."), closed = await settle(first, "MERGED");
res("late: a body a person rewrote and a merged pull request are left as they are, and the status still tells the truth", own.body === "" && closed.body === "" && own.miss.length === 1 && closed.miss.length === 1 && own.log.includes("failure PARTIAL") && closed.log.includes("failure PARTIAL"), [own, closed]);
const good = await settle(first, "OPEN", of(run({ verdict: "VERIFIED" }), { verdict: "VERIFIED", issue_acceptance: acc(2, 2) }, { checks: [{ name: "full suite: api", result: "pass" }] }));
res("late: a clean last check turns the same pull request green", good.body.includes("- **Next:** Review and merge the pull request") && good.log.includes("success VERIFIED: all 2 things asked for are proven") && good.log.includes("--title Add multiply (#7)") && good.log.includes("--add-label loki: safe to merge"), good);
// the end of the last check (deep.ts deepPost): it waits for the worker, trusts only this run's own addendum, and settles the result whatever happened
const dp = await import(`${src}engine10/stages/deep.ts`), cp = await import("node:child_process"), prun = join(D, "repo/.loki/runs", ID), cwd0 = process.cwd();
rmSync(join(D, "repo/.loki"), { recursive: true, force: true }); mkdirSync(prun, { recursive: true }); writeFileSync(join(prun, "events.jsonl"), run({ verdict: "VERIFIED" }).map((e) => JSON.stringify(e)).join("\n") + "\n");
writeFileSync(join(prun, "receipt.json"), JSON.stringify({ run_id: ID, verdict: "VERIFIED", head_sha: "d".repeat(40), issue_acceptance: acc(2, 2) })); writeFileSync(process.env.L4_PR!, JSON.stringify({ title: "Add multiply", body: first, headRefName: "x", state: "OPEN" }));
const add = join(prun, "receipt-addendum-1.json"), okAdd = { run_id: ID, status_state: "success", checks: [{ name: "full suite: api", result: "pass" }], not_proven: [] }, sleeper = (s: number) => cp.spawn("sleep", [String(s)], { stdio: "ignore" });
const post = async (pid: number, o: Ev = {}): Promise<{ rc: number; log: string; r: ReturnType<typeof of>; s: number }> => { writeFileSync(log, ""); rmSync(join(prun, "result.json"), { force: true }); const t0 = Date.now(); process.chdir(join(D, "repo")); try { const rc = await dp.deepPost([ID, String(pid), "https://github.com/acme/calc.git"], { pushScriptPath: join(D, "push.sh"), pollMs: 50, ...o }); return { rc, log: readFileSync(log, "utf8"), r: h.readRunResult(prun, ID), s: Date.now() - t0 }; } finally { process.chdir(cwd0); } };
const w = sleeper(1); setTimeout(() => writeFileSync(add, JSON.stringify(okAdd)), 200); const p1 = await post(w.pid!);
res("end of the last check: it waits for the worker, then settles the result and the status on the commit the run recorded", p1.rc === 0 && p1.s >= 800 && p1.r?.label === "VERIFIED" && p1.r.who === "you" && p1.log.includes(`push status ${"d".repeat(40)} success VERIFIED`), p1);
const gone = sleeper(0); await new Promise((r) => gone.on("exit", r)); rmSync(add); const p2 = await post(gone.pid!); writeFileSync(add, JSON.stringify({ ...okAdd, run_id: "e10-other", checks: [{ name: "x", result: "fail", attributed: true }] })); const p3 = await post(gone.pid!);
res("end of the last check: a worker that left no result, or one of another run, never leaves the pull request waiting and never blames the change", [p2, p3].every((x) => x.rc === 0 && x.r?.label === "VERIFIED" && x.r.next.say === "Review and merge the pull request" && x.log.includes("success VERIFIED")) && readFileSync(process.env.L4_BODY!, "utf8").includes("Loki's last check (the whole test suite and the app start) did not finish"), [p2, p3]);
writeFileSync(add, JSON.stringify(okAdd)); const long = sleeper(60), p4 = await post(long.pid!, { waitCapMs: Infinity, addendumGraceMs: 200 }); long.kill();
res("end of the last check: a process that took over the worker's number does not hold the result back, and bad arguments settle nothing", p4.s < 10_000 && p4.r?.label === "VERIFIED" && (await dp.deepPost(["../x", "1", ""], {})) === 2, p4);
// status: the newest run by what it last wrote, and a stored result only of the run's last end
const runsDir = join(D, "runs"), put = (id: string, events: Ev[], at: number): string => { const d = join(runsDir, id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "events.jsonl"), events.map((e) => JSON.stringify({ ...e, run: id })).join("\n") + "\n"); utimesSync(join(d, "events.jsonl"), at, at); return d; };
put("e10-20261220T090000Z-zzzz", run({ verdict: "VERIFIED" }), 1_000); const older = put("e10-20261219T000000Z-aaaa", run({ verdict: "FAILED", cancelled: true, outcome: "CANCELLED", pr_url: null }), 2_000);
const hit = rs.pickRun(runsDir, Date.now()), kept = ro.settleResult(older, "e10-20261219T000000Z-aaaa");
res("status: the last run is the one that wrote last, and a stopped run with no receipt reads as stopped, not as unreadable", hit.id === "e10-20261219T000000Z-aaaa" && kept.label === "CANCELLED" && kept.ended === "stopped" && h.readRunResult(older, "e10-20261219T000000Z-aaaa")?.label === "CANCELLED", [hit?.id, kept]);
put("e10-20261219T000000Z-aaaa", [...run({ verdict: "FAILED", cancelled: true, outcome: "CANCELLED", pr_url: null }), ...run({ verdict: "VERIFIED" }).slice(1).map((e, i) => ({ ...e, ts: `2026-12-21T00:00:0${i}Z`, ...(i === 0 ? { type: "run.resumed" } : {}) }))], 3_000); writeFileSync(join(older, "receipt.json"), JSON.stringify({ verdict: "VERIFIED" }));
res("status: after the run was started again and finished, the earlier stored result is not shown", ro.resultOfRun(older, "e10-20261219T000000Z-aaaa").label === "VERIFIED", ro.resultOfRun(older, "e10-20261219T000000Z-aaaa"));
// money while it runs, and no guess at the time left
const beat = (usd: number | null | undefined): string => o.formatHeartbeatLine({ clockS: 65, stage: "implement", waitingOn: "claude session", elapsedS: 60, usd });
res("live: the heartbeat says the dollars so far, or that they are not measured yet, and never a time left", beat(0.42) === "[01:05] implement   waiting on claude session  1m00s  $0.42 so far" && beat(null).endsWith("spend not measured yet") && beat(undefined).endsWith("1m00s") && !("estimateEtaS" in o), beat(0.42));
void xe;
TS
L4U="$(cd "$ROOT/loki-ts" && L4_LOG="$T/l4/log" L4_PR="$T/l4/pr.json" L4_BODY="$T/l4/body.md" PATH="$T/l4/bin:$PATH" bun "$T/l4/unit.ts" "$ROOT" "$T/l4" 2>&1; echo "EXIT $?")"
grep -q '^EXIT 0$' <<< "$L4U" || { bad "one result: the unit script crashed"; tail -6 <<< "$L4U" | sed 's/^/    | /'; }
while IFS= read -r line; do case "$line" in "OK "*) ok "one result, ${line#OK }" ;; "NO "*) bad "one result, ${line#NO }" ;; esac; done <<< "$L4U"
[ "$(grep -c '^OK ' <<< "$L4U")" = 21 ] || bad "one result: $(grep -c '^OK ' <<< "$L4U") of 21 legs passed"
# End to end on a local origin: the run ends saying Loki is still checking, then the last check's end writes the final result beside the receipt.
L4D="$T/l4-e2e"; mkdir -p "$L4D"; git init -q --bare -b main "$L4D/origin.git"; cp -R "$FIX/repo" "$L4D/repo"
git -C "$L4D/repo" init -q -b main; git -C "$L4D/repo" config user.name e2e; git -C "$L4D/repo" config user.email e2e@example.invalid
git -C "$L4D/repo" add calc.ts calc.test.ts bunfig.toml; git -C "$L4D/repo" commit -q -m base; git -C "$L4D/repo" remote add origin "$L4D/origin.git"; git -C "$L4D/repo" push -q origin main
L4OUT="$(cd "$L4D/repo" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u GH_TOKEN -u GITHUB_TOKEN -u LOKI_PR_DRAFT -u LOKI_RISK_TIER LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" \
    PATH="$FIX/bin:$PATH" GH_CONFIG_DIR="$L4D/ghcfg" E2E_STUB_MODE=done E2E_STUB_LOG="$L4D/stub.log" LOKI_RECEIPT_SIGNING_KEY_FILE="$L4D/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" 2>&1)"
L4RUN="$(ls -d "$L4D"/repo/.loki/runs/e10-* 2>/dev/null | head -1)"
grep -Eq '^Next: *(Wait: Loki is running the whole test suite|Review and merge the pull request$)' <<< "$L4OUT" && grep -q '^- \*\*Next:\*\* Wait: Loki is running the whole test suite' "$L4RUN/pr-body.md" && ok "one result, end to end: the pull request opens saying wait, and the terminal says wait or, when the last check is already over, what to do" || bad "one result, end to end: $(sed -n '/^Outcome:/,$p' <<< "$L4OUT" | tr '\n' '|')"
for _ in $(seq 1 300); do [ -s "$L4RUN/result.json" ] && break; sleep 0.2; done
L4ST="$(cd "$L4D/repo" && bash "$ROOT/bin/loki" status 2>&1)"
[ "$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["label"], r["who"], len(r["left"]), r["next"]["say"])' "$L4RUN/result.json" 2>/dev/null)" = "VERIFIED you 0 Review and merge the pull request" ] && grep -q '^Loki 10 run e10-[^ ]*: VERIFIED$' <<< "$L4ST" && grep -q '^  Next: Review and merge the pull request$' <<< "$L4ST" \
    && ok "one result, end to end: the last check's end settles it, and loki status says the same" || bad "one result, end to end: result.json $(tr -d '\n' < "$L4RUN/result.json" 2>&1 | cut -c1-300); status: $(tr '\n' '|' <<< "$L4ST" | cut -c1-500)"
# ---- LANE 4 legs (12.0.0) end ----

# ---- LANE 5 legs (12.0.0) begin ----
# ---- LANE 5 legs (12.0.0) end ----

# ---- LANE 6 legs (12.0.0) begin ----
# ---- LANE 6 legs (12.0.0) end ----

# ---- LANE 7 legs (12.0.0) begin ----
# ---- LANE 7 legs (12.0.0) end ----

# ---- LANE 8 legs (12.0.0) begin ----
# ---- LANE 8 legs (12.0.0) end ----

# ---- LANE 9 legs (12.0.0) begin ----
# ---- LANE 9 legs (12.0.0) end ----

finish
