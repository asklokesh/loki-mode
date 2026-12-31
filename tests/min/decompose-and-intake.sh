#!/usr/bin/env bash
# Structural sizing, the decompose route for issue refs, and intake speed: the real bin/loki -> committed Bun
# bundle -> engine10 on the stub provider (tests/min/fixtures/e2e/bin/claude) and a stub gh, offline. Asserts:
#   sizing:  a FireLater-like multi-part epic sizes large by structure; a one-line bug fix and a structured
#            single-deliverable issue do not (features/decompose.ts deliverables via engine10/sizing.ts sizeTask).
#   whole:   by default (LOKI_ISSUE_WHOLE_FIRST on) `loki start owner/repo#24` on that epic runs ONE whole-issue engine run with
#            no split session, on the measured whole-run path (sized large, plan kept, Wall off by default); sizing is unchanged.
#   epic:    under LOKI_ISSUE_WHOLE_FIRST=0 (also the backlog, pr mode, conflict and labels legs below, which cover the split code)
#            `loki start owner/repo#24` on that epic takes the existing MASS-2 decompose path
#            (commands/issues_run.ts startIssueEpic): the model's split (stub) is used, slice s1 runs, then s2
#            stacked on s1's run branch, each as its own engine10 run with its own receipt, and no whole-issue run.
#   backlog: `loki backlog acme/search --issues 25,24` on #25, large only by its epic label: triage marks it large
#            through the same deliverables rule (no drafted spec), the child run takes the same MASS-2 split path,
#            every slice runs, the split prints one standard Outcome (the true aggregate, NOT PROVEN here) and one Cost
#            line, that cost lands in the backlog day ledger, and the day cap then stops #24 from launching.
#   pr mode: `loki start acme/search#25` in the default PR mode (a local bare origin, so PRs publish offline as local:// URLs)
#            ends in ONE PR for the issue (LOKI_SPLIT_ONE_PR default on: loki/25-combined, one commit per slice), and backlog's
#            parser counts that NOT PROVEN split as done; under LOKI_SPLIT_ONE_PR=0 (conflict e2e) each slice opens its own PR.
#   one pr:  source level, real git and the real push script: independent, stacked and 8-slice splits give one PR; a conflict is
#            resolved once or that slice falls back with its reason; the file cap falls back; the block stays within 8 lines.
#            A rerun whose push is refused as a non-fast-forward still ends in one PR (its own branch name, no forced push)
#            whose body links the earlier open combined PRs for a person to close; nothing is closed, edited or deleted.
#            Any other push failure is not retried and keeps its own reason. Plain --no-pr combines nothing.
#   outcome: the split's aggregate (commands/issues_epic.ts epicOutcome): FAILED (exit 1) when a slice really failed, which
#            outranks BUDGET_STOP (exit 3), then NOT PROVEN (exit 6), then VERIFIED; exit codes via exitCodeOf
#            (LOKI_DURABLE_STATE=1 gives 20). The Cost line sums unrounded slice figures plus every planning session (a
#            re-ask included); a refused split reports its planning on a Split planning line that backlog adds.
#   parallel: independent slices of a split run at once (issues_run.ts epicParallel, LOKI_EPIC_PARALLEL), a FAILED or SPEC_CONFLICT
#            slice skips only its dependents (issues_epic.ts runEpicSlices, stacksOn allowlist); source level, no dist needed.
#   labels:  engine10's own sizing sees the issue's labels: when the split is refused (the stub writes no split) and
#            `loki start acme/search#25` runs the issue as one run, its plan stage still sizes the epic-label issue large.
#   prove:   Q1 PROVE (engine10/stages/prove.ts, LOKI_E10_PROVE): on the stub listing and prover, two asks copied from the issue pass on head and fail on
#            base (VERIFIED, wall seconds recorded); a paraphrased listing is retried and a second one is NOT PROVEN "asks could not be listed"; exit 3 is
#            "not run here"; a failing setup is NOT PROVEN and teardown runs; a script that passes on base is not evidence; no script and a timeout are
#            NOT PROVEN with the PR kept; a port held before setup is "port was not ours"; SIGINT during an ask leaves no recorded id alive and a resume reuses
#            the prover's files; the harness stops a recorded id teardown forgot; the prover's brief has the issue and the fixed list, not the implementer's
#            reply; its cost is in run.completed; the PR table comes first; a text goal, checks in a container and the opt-out never meet the stage. Data the
#            prover's own runs left never reaches the harness's clean pass. Repair (LOKI_E10_PROVE_REPAIR): two resumes that fix nothing leave
#            NOT PROVEN; one that fixes the ask gives VERIFIED; =0 sends nothing back.
#   milestones: `loki start prd.md` on a two-milestone PRD in a folder with no remote runs each milestone as its own local run, in order, the
#            second on milestone 1's sealed head, a receipt each, one plain summary; a rerun skips proven milestones; a milestone that is not
#            VERIFIED stops the rest and nothing from it is merged (#676, features/speed/run_group.ts runMilestonesLocal).
#   lean:    `loki start "fix the off-by-one in paginate()"` takes the lean path (no plan, no Wall).
#   intake:  that run, on a repo with 1246 files, 240 test files that each pay an 80 ms process startup (the cost
#            shape of FireLater's vitest suite) and 20 stale loki/e10-* branches holding unpushed commits, reaches
#            the end of intake and its first model session in under 15 s; the 20 branches are swept after the run.
#   diet:    Project Model discovery is read from the manifests (runner/repo_profile.ts manifestModel) with no session when they declare
#            a test command; otherwise the session runs at low effort, a 4096-token output cap and at most 24 KiB of inlined files.
#   guard:   the lazy zero baseline (util/base_guard.ts envChangedSince) trusts an untouched environment and
#            withholds after a dependency file changes or a recorded ignored file disappears.
#   pr face: unit-level, a slice PR is titled by its slice title plus "(#21 s2)", an issue run by the issue title plus "(#24)",
#            "[NOT PROVEN]" once and never the run id; the body lists a slice's inline criteria and its own title as Why; a stacked
#            PR into a branch every pull_request workflow filters out says CI will not run yet; a slice worktree whose deep
#            verify is alive is handed to a detached reaper that waits for it, keeps the addendum and removes worktree,
#            branch and temp root (FireLater#21: loki/deep-verify stayed pending on every PR).
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/src/engine10/sizing.ts: drop `if (st.large) return { size: "large", ... }` (rebuild dist); the
#      sizing, epic and decompose-path assertions must fail.
#   2. loki-ts/src/engine10/stages/intake.ts: put the eager zero probe back (every detected test file run once,
#      120 s budget, before intake returns; rebuild dist); the intake and first-session timing assertions must fail.
#   3. loki-ts/src/features/decompose.ts deliverables: drop the epic label signal (`large: hits >= 2`; rebuild dist):
#      the backlog issue is no longer large, so the backlog split assertions fail.
#   4. loki-ts/src/features/triage.ts triageItem: route large to class "spec" again (rebuild dist): the backlog issue
#      gets a drafted spec instead of a run, so the backlog assertions fail.
#   5. loki-ts/src/commands/issues_epic.ts epicOutcome: drop the Cost line (rebuild dist): the split's spend never
#      reaches the day ledger and #24 launches past the day cap, so the ledger and day-cap assertions fail.
#   6. loki-ts/src/commands/issues_epic.ts epicOutcome: report VERIFIED whenever every slice is VERIFIED or NOT PROVEN
#      (the old exit 0; rebuild dist): the outcome and backlog NOT PROVEN assertions fail.
#   7. loki-ts/src/commands/issues_epic.ts epicOutcome: drop the PR lines (rebuild dist): the PR-mode split prints no PR
#      line and backlog reads its NOT PROVEN as a failure, so both pr mode assertions fail.
#   8. loki-ts/src/commands/issues_epic.ts: put back the old strList (refuse a list over its cap or any entry over 500
#      characters); the split repair assertion must fail (p.ok false). Clipping criteria (or keeping long paths) fails it too.
#   9. loki-ts/src/commands/issues_run.ts splitWithReask: re-ask only when `p.over !== undefined`; the split repair
#      assertion must fail (one call, no exact-error note).
#  10. loki-ts/src/commands/issues_epic.ts parseDecomposition: drop files_dropped (or sliceTask's dropped-paths line); the split
#      repair assertion must fail.
#  11. loki-ts/src/engine10/stages/pr.ts prTitle: return the old "Loki 10: <verdict> (<run id>)" title; the pr face check fails.
#  12. loki-ts/src/commands/issues_run.ts makeWorktrees remove: remove at once whatever deep verify does; the pr face check fails.
#  14. issues_epic.ts epicOutcome: drop the SPEC_CONFLICT carve-out from `failed` (the old rule); the conflict assertions fail.
#  14. issues_epic.ts splitCost: ignore a slice's partial dollars; the partial cost assertions fail. queue.ts newestRecord: drop the partial figure;
#      the newestRecord and partial slice row assertions fail (the row reads NOT RECORDED).
#  14. loki-ts/src/util/run_outputs.ts stackSection: never call prWorkflowsSkipping; the pr face check fails (no CI note).
#  15. issues_run.ts REAPER_SH: skip the run-dir re-copy; the pr face check fails (addendum lost).
#  16. pr.ts prTitle: clip by UTF-16 units (what.split("")); the pr face check fails (split pair).
#  17. run_outputs.ts prWorkflowsSkipping: read a scalar branches: as no list; the pr face check fails (main reads skipped).
#  18. project_model/discover.ts buildBrief: put the `Write ONLY a JSON object ... ${answerPath}` line back above the tracked-file tree;
#      the brief prefix check fails (the shared prefix stops before the tree).
#  18. prWorkflowsSkipping: ignore pull_request_target; the pr face check fails (a running workflow claimed skipped).
#  19. issues_epic.ts runEpicSlices: `running.size >= 1` instead of `>= Math.max(1, parallel)`; the parallel case A fails (peak 1).
#  20. runEpicSlices: skip every waiting slice once any finished slice does not stack; the parallel case B fails (s4 SKIPPED).
#  21. stacksOn: put back the denylist `!/^(FAILED|BLOCKED|SKIPPED)/`; the parallel case C fails (s4 runs on the conflicted branch).
#  22. issues_run.ts epicParallel: drop the LOKI_EPIC_PARALLEL read; the parallel table fails.
#  23. startIssueEpic: pass the literal 1 to runOneEpic again; the parallel wiring check fails (peak 1).
#  24. runner/repo_profile.ts manifestModel: return null; the diet check fails (every repo runs a session).
#  25. manifestModel: drop the workspace members (members = []); the diet check fails (no packages/* roots, no dependsOn).
#  26. manifestModel: drop the SKIP_PKG_DIR filter on other manifests; the diet check fails (test/fixtures/app and docs listed).
#  27. project_model/discover.ts: drop effort "low" from the discovery session; the diet check fails (effort=undefined).
#  28. project_model/gather.ts: maxTotalBytes back to 96 KiB; the diet check fails (inlined over 24 KiB).
#  29. issues_epic.ts makeSessionDecompose: drop `outputs: [outPath]` (rebuild dist); the split session outcome check fails (source log: the stub's
#      Write is denied by the whole-.loki/ rule, as FireLater#24's was on v11.139.0).
#  30. issues_epic.ts decomposeReply: skip the iteration log (file, then the 4096-character tail); the split reply check fails.
#  31. issues_run.ts splitWithReask: re-ask a reply with no JSON object like any refusal; the split reply check fails (2 calls).
#  32. util/base_guard.ts envChangedSince: drop the TOOL_OUTPUT_FILE skip; the lazy zero guard (tool output) check fails.
#  29. manifestModel: drop the fansOut check; the diet check fails (fan: an nx root test answered as a manifest model, status ok).
#  29b. discover.ts: drop the fanOut early return (fall through to the session); the diet check fails (fan 1 session instead of 0).
#  30. manifestModel: members only from tracked package.json files; the diet check fails (packages/gen missing).
#  33. runner/repo_profile.ts isPackagingSetupPy: `return true`; the setup-py check fails (cli, a module named setup.py, is a package with a pip install).
#  40-46. #815 TEXT SPLIT plants: listed beside the TEXT SPLIT legs at the end of this file.
# PROVE (each planted, rebuilt, the prove legs run, reverted):
#  P1. machine.ts: drop the proveNow call before verify; every e2e prove leg fails (no stage, no record).
#  P2. seal.ts: drop ...proveNotes from openNotes; the listing, exit-3, setup, base, no-script, timeout and port legs fail (VERIFIED).
#  P3. prove.ts runPass: skip the final killGroup; the harness leg fails (the hung script's child is left).
#  P4. prove.ts proverBrief: append the implement brief; the brief leg fails.
#  P5. prove.ts: drop the ALSO_ON_BASE rewrite after the base pass; the passes-on-base leg fails (VERIFIED).
#  P6. prove.ts endpointOwned: drop the before.has(port) refusal and the started-this-pass rule; the foreign port leg fails.
#  P7. worker.ts: drop the cancelProve() call from the SIGINT handler; the interrupt leg fails (the recorded detached id is alive).
#  P8. prove_list.ts checkAsks: accept any ask; the listing retry and the twice-bad legs fail.
#  P9. prove.ts: skip the repair loop; the repair leg that fixes the ask fails (NOT PROVEN).
#  P10. prove.ts: ignore LOKI_E10_PROVE_REPAIR; the opt-out leg fails (repairs ran).
# ONE-PR (issues_combine.ts; each planted on the committed tree, the one pr leg run, the file restored; all 13 caught):
#  O1. commitStaged: amend every slice into one commit; cases A, B, C, H fail (one commit).   O2. onePrEnabled: always false; 9 checks fail.
#  O3. onePrEnabled: ignore =0; case E fails.   O4. accept a resolve that left markers; case D fails.   O5. skip the resolve session; C, D fail.
#  O6. oneMaxFiles: ignore LOKI_SPLIT_ONE_PR_MAX_FILES; F, I fail.   O7. issues_epic.ts epicOutcome: one PR line per slice row; A, B, C, D, G, H fail.
#  O8. never close an earlier slice PR; A fails.   O9. seal_group.ts composeGroupReceipt: ignore the combined misses; G fails.
#  O10. prLines: no fold; I fails (11 lines).   O11. maxSlices: ignore LOKI_SPLIT_MAX_SLICES; the split cap check fails.
#  O12. "Closes" on a partial combine; D fails.   O13. skip the combined impacted tests; G fails.
#  O14 (measured on 6a44b64b8). issues_combine.ts: never retry the refused push under the run's own branch name; J, K fail.   O15. earlierCombinedPrs returns []; K fails (rerun on ab9315e7c+).
#  The engine of 6a44b64b8 (it closed earlier combined PRs and retried on any push failure), swapped in for issues_combine.ts, fails K and P.
#  Q (the gh api tip) fails when nonFastForward reads only git ls-remote.
# COMPACT CARD:
#  C1. compact_card.ts createCompactCardHook: answer every SessionStart source; the compact card unit check fails (startup gets the card).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# The record a VERIFIED receipt carries (util/label_gate.ts), for the receipts the legs below write by hand: a split or a program counts no part without one.
export SHOWN_PROOF='{"candidates":[{"id":"tests/old.test.ts","reading":"old-test","author":"old","before":"assertion","standin":"not needed","after":"pass","statement":null,"rests_on":null,"kept_lines_ran":null}]}'
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: structural sizing, issue decompose route and intake speed on the stub provider"

FIX="$ROOT/tests/min/fixtures/e2e"
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
export LOKI_NO_COMPLETIONS=1
mkdir -p "$T/tmp" "$T/bin"
# EPIC_MET: the stub's answer to the acceptance line check (stages/xreview.ts issueLineCheck) for the epic's five acceptance lines, all MET with evidence.
# Since 58af19094 (2026-11-16) the check is on by default for an issue with its own list, and a stub that cannot answer it caps the run at NOT PROVEN
# ("acceptance not reviewed"), which is that guard working (its own legs are under Q1 ISSUE-ACCEPTANCE below). Legs about something else (the prove stage,
# one PR for the whole route) pass this file so their label rests on what they test.
EPIC_MET="$T/epic-met.txt"; { for i in 1 2 3 4 5; do printf 'MET %s: the diff and its passing test cover it\n' "$i"; done; } > "$EPIC_MET"
export TMPDIR="$T/tmp" # slice worktrees and stamps land under the run-owned dir lib.sh removes
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 300)

EPIC_TITLE="Implement Advanced Search and Filtering with Full-Text Search Support"
EPIC_BODY='## Problem

Current filtering capabilities are limited:
- Only basic filtering by status/category available
- No full-text search across issue titles and descriptions
- No saved filter/search templates for power users

## Solution

1. **Full-Text Search**: PostgreSQL full-text search with ranking
2. **Advanced Filters**: Combine multiple filter conditions (AND/OR)
3. **Filter Templates**: Save and reuse filter combinations
4. **Search History**: Track and suggest recent searches
5. **Faceted Search**: Filter by multiple dimensions simultaneously

## Implementation Details

- Create PostgreSQL full-text search indexes
- Implement Fastify search routes with query parsing
- Create React search UI component with autocomplete

## Acceptance Criteria

- [ ] Implement PostgreSQL full-text search with ranking
- [ ] Create advanced filter query builder
- [ ] Add filter template save/load functionality
- [ ] Implement search history tracking
- [ ] Build faceted search UI'
export EPIC_TITLE EPIC_BODY

# make_repo <dir> <ntests>: the e2e calc repo plus paginate.ts, 1000 source modules, <ntests> bun test files whose
# process start costs STARTUP_MS (a preload), and 20 stale loki/e10-* run branches each holding a commit no other
# branch has (so the end-of-run sweep must bundle every one).
make_repo() {
    local dir="$1" nt="$2" base tree c i
    mkdir -p "$dir"
    cp -R "$FIX/repo/." "$dir/"
    git -C "$dir" init -q -b main
    git -C "$dir" config user.name e2e
    git -C "$dir" config user.email e2e@example.invalid
    printf 'export function paginate<T>(items: T[], page: number, size: number): T[] {\n  const start = page * size;\n  return items.slice(start, start + size);\n}\n' > "$dir/paginate.ts"
    printf 'import { expect, test } from "bun:test";\nimport { paginate } from "./paginate";\ntest("first page", () => { expect(paginate([1, 2, 3, 4], 0, 2)).toEqual([1, 2]); });\n' > "$dir/paginate.test.ts"
    if [ "$nt" -gt 0 ]; then
        printf '[test]\npreload = ["./slow-start.ts"]\n' > "$dir/bunfig.toml"
        printf 'Bun.sleepSync(%s);\n' "${STARTUP_MS:-80}" > "$dir/slow-start.ts"
        python3 -I - "$dir" "$nt" <<'PY'
import os, sys
root, nt = sys.argv[1], int(sys.argv[2])
os.makedirs(os.path.join(root, "src", "lib"), exist_ok=True)
os.makedirs(os.path.join(root, "tests", "unit"), exist_ok=True)
for i in range(1000):
    with open(os.path.join(root, "src", "lib", f"mod_{i:04d}.ts"), "w") as f:
        f.write(f"export function f{i}(x: number): number {{ return x + {i}; }}\n")
for i in range(nt):
    with open(os.path.join(root, "tests", "unit", f"t_{i:04d}.test.ts"), "w") as f:
        f.write(f'import {{ expect, test }} from "bun:test";\nimport {{ f{i} }} from "../../src/lib/mod_{i:04d}";\ntest("f{i}", () => {{ expect(f{i}(1)).toBe({i + 1}); }});\n')
PY
    fi
    git -C "$dir" add -A
    git -C "$dir" commit -q -m base
    base="$(git -C "$dir" rev-parse HEAD)"
    tree="$(git -C "$dir" rev-parse 'HEAD^{tree}')"
    for i in $(seq -w 1 20); do
        c="$(printf 'stale run %s\n' "$i" | git -C "$dir" commit-tree "$tree" -p "$base")"
        git -C "$dir" update-ref "refs/heads/loki/e10-20260101T0000${i}Z-ab${i}" "$c"
    done
}

# stale <repo>: how many of the fixture's 20 stale run branches are still present.
stale() { git -C "$1" for-each-ref --format='%(refname)' refs/heads/loki/ | grep -c '^refs/heads/loki/e10-20260101'; }

# run_loki <repo> <log> <args...>: the real bin/loki on the stub provider; sets RC and OUT.
run_loki() {
    local repo="$1" log="$2"; shift 2
    OUT="$(cd "$repo" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED \
        LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$log" \
        LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$@" 2>&1)"
    RC=$?
}

# --- sizing: the deterministic structural rule, through the real sizeTask, on the fixture repo map ------------------
S="$T/sizing"
make_repo "$S" 0
SIZES="$(cd "$ROOT" && ROOT="$ROOT" REPO="$S" bun --no-env-file --config=/dev/null -e '
const { sizeTask } = await import(process.env.ROOT + "/loki-ts/src/engine10/sizing.ts");
const { buildRepoMap } = await import(process.env.ROOT + "/loki-ts/src/engine10/repomap.ts");
const map = buildRepoMap(process.env.REPO), tests = { runners: ["bun"], tests: [{ runner: "bun", path: "calc.test.ts" }, { runner: "bun", path: "paginate.test.ts" }] };
const cases = [
  ["epic", process.env.EPIC_TITLE + "\n\n" + process.env.EPIC_BODY],
  ["bugfix", "fix the off-by-one in paginate()"],
  ["structured", "Add rate limiting\n\n## Solution\n1. middleware\n2. config\n3. headers\n\n## Acceptance Criteria\n- [ ] 429 returned\n- [ ] configurable\n- [ ] headers present"],
];
for (const [k, t] of cases) { const s = sizeTask(t, map, tests); console.log(k + " " + s.size + " | " + s.reasons.join("; ")); }
' 2>&1)"
printf '%s\n' "$SIZES" | sed 's/^/    sizing: /'
grep -Eq '^epic large \| structure: 8 solution part\(s\), 5 acceptance criteria' <<< "$SIZES" \
    && ok "multi-part epic sizes large by structure" || bad "multi-part epic did not size large by structure"
grep -q '^bugfix normal ' <<< "$SIZES" && ok "one-line bug fix with no model's reading sizes normal" || bad "one-line bug fix did not size normal"
grep -Eq '^structured (small|normal) ' <<< "$SIZES" && ok "structured single-deliverable issue (3 parts, 3 criteria) is not large" || bad "structured single-deliverable issue sized large"
# WHOLE-FIRST (LOKI_ISSUE_WHOLE_FIRST, default on) changes only whether `loki start owner/repo#N` asks for a split up front. Sizing is untouched:
# the epic still sizes large inside an issue run (the measured whole run's plan stage did too), and triage still calls it large, saying it runs
# as one run (=0: split into slices).
WSIZES="$(cd "$ROOT" && ROOT="$ROOT" REPO="$S" bun --no-env-file --config=/dev/null -e '
const { sizeTask } = await import(process.env.ROOT + "/loki-ts/src/engine10/sizing.ts");
const { triageItem } = await import(process.env.ROOT + "/loki-ts/src/features/triage.ts");
const { buildRepoMap } = await import(process.env.ROOT + "/loki-ts/src/engine10/repomap.ts");
const map = buildRepoMap(process.env.REPO), tests = { runners: ["bun"], tests: [{ runner: "bun", path: "calc.test.ts" }, { runner: "bun", path: "paginate.test.ts" }] };
const t = process.env.EPIC_TITLE + "\n\n" + process.env.EPIC_BODY, at = (env) => { delete process.env.LOKI_E10_ISSUE_LABELS; delete process.env.LOKI_ISSUE_WHOLE_FIRST; Object.assign(process.env, env); return sizeTask(t, map, tests).size; };
const tri = (env) => { delete process.env.LOKI_ISSUE_WHOLE_FIRST; Object.assign(process.env, env); const r = triageItem({ title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }); return r.rule + ":" + r.reason.split("; ")[1]; };
console.log([at({ LOKI_E10_ISSUE_LABELS: "[]" }), at({ LOKI_E10_ISSUE_LABELS: "[]", LOKI_ISSUE_WHOLE_FIRST: "0" }), tri({}), tri({ LOKI_ISSUE_WHOLE_FIRST: "0" })].join(" | "));
' 2>&1)"
printf '    sizing (issue run): %s\n' "$WSIZES"
[ "$WSIZES" = "large | large | large:runs as one run | large:runs split into slices" ] \
    && ok "whole-first: sizing is unchanged (the epic sizes large in an issue run either way); triage keeps it large and says it runs as one run (LOKI_ISSUE_WHOLE_FIRST=0: split into slices)" \
    || bad "whole-first sizing/triage gave: $WSIZES (want: large | large | large:runs as one run | large:runs split into slices)"

# --- epic: loki start owner/repo#24 goes down the MASS-2 decompose path, slice by slice --------------------------------
cat > "$T/bin/gh" <<'GH'
#!/usr/bin/env bash
# Stub gh: authenticated, and `issue view` answers for acme/search#24 (the structural epic) and #25 (large only by
# its epic label), both open.
if [ "${1:-}" = "auth" ]; then exit 0; fi
if [ "${1:-} ${2:-}" = "issue view" ] && { [ "${3:-}" = "24" ] || [ "${3:-}" = "25" ]; }; then
  case "$*" in
    *state,closedByPullRequestsReferences*) echo '{"state":"OPEN","closedByPullRequestsReferences":[]}' ;;
    *) python3 -I -c 'import json, os, sys
n = int(sys.argv[1])
t, b, l = (os.environ["EPIC_TITLE"], os.environ["EPIC_BODY"], "enhancement") if n == 24 else ("Calculator v2 umbrella", "Add divide(a, b) and power(a, b) to calc.ts.", "epic")
print(json.dumps({"number": n, "title": t, "body": b, "labels": [{"name": l}], "author": {"login": "founder"}, "createdAt": "2026-11-01T00:00:00Z", "url": "https://github.com/acme/search/issues/%d" % n}))' "$3" ;;
  esac
  exit 0
fi
echo "stub gh: unsupported: $*" >&2; exit 1
GH
chmod +x "$T/bin/gh"
E="$T/epic"
make_repo "$E" 0
SPLIT='{"slices":[{"id":"s1","title":"search backend","acceptance":["full-text search returns ranked rows"],"depends_on":[],"files":["calc.ts"]},{"id":"s2","title":"search UI","acceptance":["the search box shows ranked results"],"depends_on":["s1"],"files":["calc.ts"]}]}'
LOKI_ISSUE_WHOLE_FIRST=0 E2E_STUB_PROOF=off E2E_STUB_MODE=slice E2E_STUB_SPLIT="$SPLIT" E2E_STUB_BUDGET_LOG="$T/epic-budget.log" run_loki "$E" "$T/epic-stub.log" start acme/search#24 --no-pr --max-cost 5
printf '%s\n' "$OUT" | grep -E '^(loki:|#24)' | sed 's/^/    epic: /'
[ "$RC" -eq 6 ] && grep -Eq '^Outcome: +NOT PROVEN$' <<< "$OUT" && grep -Eq '^Reason: +slice s1: NOT PROVEN' <<< "$OUT" \
    && ok "epic run reports the true aggregate: NOT_PROVEN slices give Outcome NOT_PROVEN and exit 6, not VERIFIED" || { bad "epic run: exit $RC, outcome $(printf '%s\n' "$OUT" | grep '^Outcome:')"; printf '%s\n' "$OUT" | tail -15 | sed 's/^/    | /'; }
grep -Eq '^Cost: +(not measured|partial: \$|\$)' <<< "$OUT" && ok "epic run prints one standard Cost line for all its slices" || bad "epic run printed no standard Cost line"
rl="$(bun --no-env-file --config=/dev/null -e 'const m = await import(process.argv[1]); process.stdout.write(["Receipt: sha256:5efb429c0d", "cost $0.0429", "HTTP 429 Too Many Requests"].map((t) => m.isRateLimited(t)).join(","))' "$ROOT/loki-ts/src/runner/budget.ts" 2>&1)"
[ "$rl" = "false,false,true" ] && ok "slice retry: a 429 inside a hash or cost is not a rate limit; an HTTP 429 is" || bad "rate-limit detection: $rl (want false,false,true)"
impl_budget="$(grep '^implement ' "$T/epic-budget.log" 2>/dev/null | sed 's/^implement //' | sort -u)"
[ "$(grep -c '^implement ' "$T/epic-budget.log" 2>/dev/null)" -ge 2 ] && [ "$(printf '%s\n' "$impl_budget" | grep -c .)" = 1 ] && grep -Eq '^limit=5 ledger=/.+' <<< "$impl_budget" \
    && ok "--max-cost 5 is one cap for the whole issue: every slice sees limit 5 and one shared ledger" || bad "slices do not share one cap and ledger: $(tr '\n' ';' < "$T/epic-budget.log" 2>/dev/null)"
has "epic sizes large by structure at start" "$OUT" "acme/search#24 sizes large (structure: 8 solution part(s), 5 acceptance criteria"
has "epic takes the decompose path (model split used)" "$OUT" "#24 split into 2 slices: s1, s2<-s1"
# fl24: the split session may write the file its brief names (HARNESS-OUTPUTS); the stub refuses the Write as the real CLI does when a deny covers it.
dec_src="$(cat "$E"/.loki/issues-run/decompose/issue-24-*.json.outcome.json 2>/dev/null | python3 -I -c 'import json,sys; print(",".join(json.loads(l)["source"] for l in sys.stdin if l.strip()))')"
[ "$dec_src" = "file" ] && ok "split session: one session, its JSON written to the file the brief names (the .loki/ deny lets that file through), outcome recorded" \
    || bad "split session outcome sources: '${dec_src}' (want: file; 'log' means the Write was denied)"
s1_line="$(printf '%s\n' "$OUT" | grep -n '^#24 s1 running' | head -1 | cut -d: -f1)"
s2_line="$(printf '%s\n' "$OUT" | grep -n '^#24 s2 running (stacked on loki/e10-' | head -1 | cut -d: -f1)"
[ -n "$s1_line" ] && [ -n "$s2_line" ] && [ "$s1_line" -lt "$s2_line" ] && ok "slices run in order, s2 stacked on s1's run branch" || bad "slices did not run s1 then s2 stacked (s1 line '${s1_line}', s2 line '${s2_line}')"
EPIC_DIR="$(dirname "$(ls "$E"/.loki/runs/*/epic.json 2>/dev/null | head -1)")"
if [ -f "$EPIC_DIR/epic.json" ]; then
    n_rec="$(ls -d "$EPIC_DIR"/slices/receipts/*/ 2>/dev/null | wc -l | tr -d ' ')"
    [ "$n_rec" = "2" ] && ok "each slice is its own run with its own receipt (2 kept)" || bad "expected 2 slice receipts, found $n_rec"
    [ ! -e "$EPIC_DIR/events.jsonl" ] && ok "LOKI_ISSUE_WHOLE_FIRST=0: no whole-issue run started for the epic" || bad "LOKI_ISSUE_WHOLE_FIRST=0: a whole-issue run started beside the slices"
    s2_branch="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1]))["results"]; print(r[1].get("branch") or "")' "$EPIC_DIR/epic.json")"
    if [ -n "$s2_branch" ] && git -C "$E" show "$s2_branch:calc.ts" > "$T/s2-calc.ts" 2>/dev/null; then
        grep -q 'slice_s1' "$T/s2-calc.ts" && grep -q 'slice_s2' "$T/s2-calc.ts" && ok "s2's branch holds s1's and s2's work (stacked)" || bad "s2's branch lacks a slice's work"
    else
        bad "s2 left no run branch ('${s2_branch}')"
    fi
else
    bad "no epic.json recorded for the epic run"
fi

# --- whole: by default (LOKI_ISSUE_WHOLE_FIRST on) the same structural epic runs as ONE whole-issue engine run: no split session, no slices -----------
W="$T/whole"
make_repo "$W" 0
E2E_STUB_MODE=done E2E_STUB_SPLIT="$SPLIT" run_loki "$W" "$T/whole-stub.log" start acme/search#24 --no-pr --max-cost 5
WEV="$(ls "$W"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
wsize="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"].get("size") for l in open(sys.argv[1]) if "\"variant\"" in l and json.loads(l)["type"] == "variant"), "none"))' "$WEV" 2>/dev/null)"
case "$OUT" in *"sizes large"*|*"split into"*|*"Split planning"*) wsplit=yes ;; *) wsplit=no ;; esac
[ "$wsplit" = no ] && [ -n "$WEV" ] && [ -z "$(ls "$W"/.loki/runs/*/epic.json 2>/dev/null)" ] && [ -z "$(ls "$W"/.loki/issues-run/decompose 2>/dev/null)" ] && grep -Eq '^Outcome: ' <<< "$OUT" \
    && ok "whole-first: loki start owner/repo#24 on the structural epic runs one whole-issue engine run (no split session, no slices, one Outcome)" \
    || { bad "whole-first: the epic did not run as one whole-issue run (split text: $wsplit, events: ${WEV:-none}, rc $RC)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
wstages="$(python3 -I -c 'import json,sys
ev=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
print(" ".join(sorted("%s:%s" % (e["stage"], e["type"].split(".")[1]) for e in ev if e["type"] in ("stage.completed", "stage.skipped") and e["stage"] in ("plan", "wall"))))' "$WEV" 2>/dev/null)" # plan and wall run concurrently (machine.ts Promise.allSettled): their end events come in either order
[ "$wsize" = large ] && [ "$wstages" = "plan:skipped wall:skipped" ] && ok "whole-first: the whole-issue run takes the measured LOKI_UNIT_ID=whole path: sized large by structure, no plan session (the epic lists its own acceptance criteria, #701), Wall off by default" \
    || bad "whole-first: the whole-issue run sized '${wsize:-none}' with stages '${wstages:-none}' (want large, plan:skipped wall:skipped)"

# S1b no-loss (issue run): an issue run whose implement reply ends with a finish line has the same stage order, receipt key set, implement key set and
# normalized implement brief as on the base commit (8c7ae842b, captured by this same leg there).
# F5 adds one block to an issue run's brief, so this leg runs under LOKI_E10_PROVE_BY_RUNNING=0: the opt-out gives the base brief byte for byte.
# Q1 PROVE adds a stage and a receipt key to an issue run on claude, so the leg also runs under LOKI_E10_PROVE=0: the opt-out gives the base run byte for byte.
# Issue acceptance is on by default since 58af19094 (2026-11-16) and adds four receipt keys and the implement key final_reply for an issue with its own
# list, so the leg also runs under LOKI_E10_ISSUE_ACCEPTANCE=0: with it the stage order and both key sets are the base commit's again (measured).
# The brief hash was fa2041fa29ead36e on the base commit (reproduced there from source) and is 56283bbaf3afe29d since 4fc499ebb (2026-11-17, "A run may
# change the tests it added"): the one difference between the two briefs is the sentence that commit added to the fixed rules, after "cite it.": "Two more
# cases are not spec conflicts either. A test file this run itself added is yours ... say in your reply which test and why." A rule the product added on
# purpose, so the pin follows it. Plant: context.ts FIXED_RULES: drop "A test file this run itself added is yours: change it as the work needs. " (the hash
# moves and this leg fails).
# It is 88f0207ba3c89b01 since ce0e9c178 (2026-11-17, "Finished work is never lost"): that commit adds STASH_RULE (e10ext/context.ts, the fixed rules
# "Never run git stash ...") to the brief of every session that writes code, on purpose (opencode 63310 lost its whole change in a stash). Attribution by
# reading the merged commits: it is the only one that adds brief text to an issue run; lane B's tip gave 56283bbaf3afe29d.
# It is b8fb76be34ea8c2d since the untrusted-input rule line of #692 (buildImplementBrief, UNTRUSTED_INPUT_RULE, added on purpose in the cache-stable prefix): measured 2026-11-26, the kept brief with that one line and its blank line removed hashes to 88f0207ba3c89b01 again, and nothing else in the signature moved.
# The receipt key set gained verified_by with VERIFY-PLAN V7 (2026-11-20): every receipt says what verified the change; nothing else in the signature moved.
# It is 11add118b8b9fcf8 and the receipt key set gained issue_preflight with the issue intake preflight of #722 (features/issue_preflight.ts, added on purpose): this leg's stub gh
# answers none of the preflight reads, so the brief gains the block of UNKNOWN lines and the fixed preflight rules after the quoted task. Measured 2026-11-27: the
# same leg with LOKI_ISSUE_PREFLIGHT=0 gives b8fb76be34ea8c2d and the old key set again; stage order and the implement key set did not move.
# 2026-11-28 (11.193.0): the hash is 9f6429b6d1b154e6: the preflight rules no longer say a trusted pull request may narrow the work (preflightBriefBlock default; LOKI_PREFLIGHT_NARROW=1 gives the 11add118b8b9fcf8 brief back). Measured on a built bundle; the LOKI_ISSUE_PREFLIGHT=0 leg still gives b8fb76be34ea8c2d.
# 2026-12-24: the hash is 802beefce2f7be9b and the receipt key set gained reading (13.80.0). Measured by comparing this leg's kept brief on 13.59.0 (9f6429b6d1b154e6 there) with today's:
# the difference is the line about .loki-knowledge/ (13.76.0) and the lines that say what Loki itself runs after the session (13.70.0), nothing else.
# RUNS-APP: every pin here gained the implement key product_run; the full brief gained the RUN_PRODUCT_RULE line (802beefce2f7be9b and d2a00a3040d2c4f5 before; the two briefs differ by that line only) and the thin one the report sentence.
# 2026-12-31: the hash was c11f2a37d035a25b. b297cda36e (#1086) searches a vague issue's own first words for prior art; the stub gh answers no search, so the
# brief gains two UNKNOWN search lines. Measured: the kept brief with those two lines removed hashes to the old pin (the same for both BARE-SESSION D9 pins below).
W3="$T/whole-sig"; make_repo "$W3" 0
LOKI_E10_PROVE=0 LOKI_E10_PROVE_BY_RUNNING=0 LOKI_E10_ISSUE_ACCEPTANCE=0 E2E_STUB_MODE=done run_loki "$W3" "$T/whole-sig-stub.log" start acme/search#24 --no-pr --max-cost 5
cp "$(dirname "$(ls "$W3"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")/implement-brief.txt" "${S1B_KEEP:-/dev/null}" 2>/dev/null # S1B_KEEP=<file>: keep the brief the hash is taken from (for a diff when the pin moves)
W3SIG="$(python3 -I "$ROOT/tests/min/fixtures/e2e/s1b/sig.py" "$(dirname "$(ls "$W3"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")" "$W3" 2>&1)"
# 13.0 added merge_check and model_policy and took cascade out of the implement record (pins caught up here). The last rule (util/label_gate.ts) added proof; the stub change has no test that
# fails without it on a name the issue gives, so the run is held (held_by) and records no fail-then-pass proof (mutation_*). The two pins of BARE-SESSION D9 below moved with it.
# 2026-12-25: the implement record gained proof_author: this road starts the session that writes the check from outside too; nothing else in the signature moved.
W3PIN="stages=intake,{plan,wall},implement,verify,commit,seal; receipt=adapter,base_sha,checker_roles,checks,context,cost,cost_preview,diff_sha256,events_sha256,evidence,head_sha,held_by,isolation,issue_preflight,label_definition_version,log_seal,loki_version,merge_check,model,model_policy,model_source,model_used,not_applicable,not_proven,proof,provider,ran_under,reading,receipt_sha256,repo,resumed,run_id,schema,seeded_corpus,self_review,task,time,toolchain,tree,verdict,verification,verified_by,wall; implement=already_done_evidence,brief_files,cost_split,coverage_resume,diff_stat,duration_s,exit,impacted_tests,iteration_ids,model,product_run,proof_author,self_review,session_id,session_resume,spec_conflict_reason,summary_tail,tests_reverted; brief=71df9cb9012c696e"
[ "$W3SIG" = "$W3PIN" ] \
    && ok "S1b no-loss (issue run): stage order, receipt key set, implement key set and the normalized implement brief equal the base commit's" || bad "S1b no-loss (issue run) differs from the base commit: $W3SIG"
# #722 opt-out equals the base: the same leg with LOKI_ISSUE_PREFLIGHT=0 gives the signature this leg had before the preflight existed: the brief hash
# (b8fb76be34ea8c2d, the #692 pin above, until 13.70.0; d2a00a3040d2c4f5 now) and the receipt key set without issue_preflight. The expected line is the pin with exactly those two parts put back.
# Plant: features/issue_preflight.ts issuePreflightOn returns true (rebuild dist); this leg fails.
W3O="$T/whole-sig-off"; make_repo "$W3O" 0
LOKI_ISSUE_PREFLIGHT=0 LOKI_E10_PROVE=0 LOKI_E10_PROVE_BY_RUNNING=0 LOKI_E10_ISSUE_ACCEPTANCE=0 E2E_STUB_MODE=done run_loki "$W3O" "$T/whole-sig-off-stub.log" start acme/search#24 --no-pr --max-cost 5
W3OSIG="$(python3 -I "$ROOT/tests/min/fixtures/e2e/s1b/sig.py" "$(dirname "$(ls "$W3O"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")" "$W3O" 2>&1)"
W3OPIN="$(printf '%s' "$W3PIN" | sed -e 's/,issue_preflight,/,/' -e 's/brief=[0-9a-f]*$/brief=5e38bb956058f435/')"
case "$W3PIN" in *,issue_preflight,*) : ;; *) bad "S1b opt-out: the default pin no longer names issue_preflight, so this leg proves nothing" ;; esac
[ "$W3OSIG" = "$W3OPIN" ] && [ "$W3OSIG" != "$W3PIN" ] \
    && ok "S1b opt-out (issue run): LOKI_ISSUE_PREFLIGHT=0 gives brief hash 5e38bb956058f435 and the receipt key set without issue_preflight" || bad "S1b opt-out (issue run) differs from the pre-preflight signature: $W3OSIG"

# --- F4 one pull request per issue: before any model call, the open Loki pull request from the origin's owner that covers the issue is what a start goes by --
RG="$T/rerun-unit"; make_repo "$RG" 0; git -C "$RG" remote add origin https://github.com/acme/search.git
RGL="$T/rerun-local"; make_repo "$RGL" 0; git init -q --bare "$T/rerun-local-origin.git"; git -C "$RGL" remote add origin "$T/rerun-local-origin.git"
RGU="$(ROOT="$ROOT" RG="$RG" RGL="$RGL" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const calls = []; const gh = (list, rc = 0) => (args) => { calls.push(args.join(" ")); return { rc, stdout: rc === 0 ? JSON.stringify(list) : "", stderr: rc ? "HTTP 502" : "" }; };
const pr = (owner, head, body, url) => ({ number: 7, headRefName: head, body, url, headRepositoryOwner: { login: owner } });
const wk = await import(process.env.ROOT + "/loki-ts/src/util/work_record.ts"), ref = wk.workRefOf({ issueRef: "acme/search#24" });
const at = (list, extra = {}, rc = 0) => { const g = m.readOpenPr({ repoDir: process.env.RG, slug: "acme/search", number: 24, env: {}, gh: gh(list, rc), ...extra }); if (!g) return "go"; if (g.error) return "stop:" + g.error; const s = wk.nextStep(m.withOpenPr(wk.emptyWork(ref), g)); return s.kind + ":" + s.say; };
const out = [
  at([pr("acme", "loki/e10-20261115T000000Z-ab12", "Closes acme/search#24\n- Verdict: VERIFIED", "https://github.com/acme/search/pull/7")]),
  at([pr("acme", "loki/e10-20261115T000000Z-ab12", "Closes acme/search#24", "https://github.com/acme/search/pull/7")]),
  at([pr("someone", "loki/e10-x", "Closes acme/search#24", "https://github.com/acme/search/pull/8")]),
  at([pr("acme", "feature/search", "Closes #24", "https://github.com/acme/search/pull/9")]),
  at([pr("acme", "loki/e10-y", "Closes acme/search#25", "https://github.com/acme/search/pull/10")]),
  at([], {}, 1),
];
const before = calls.length;
out.push(at([pr("acme", "loki/e10-z", "#24", "u")], { repoDir: process.env.RGL }), "gh calls after skips: " + (calls.length - before));
console.log(out.join("\n"));
' 2>&1)"
printf '%s\n' "$RGU" | sed 's/^/    rerun guard: /'
[ "$RGU" = "already_done:Nothing is left for Loki to do; https://github.com/acme/search/pull/7 waits for your review
wait:https://github.com/acme/search/pull/7 waits for you: Loki could not read how its last run ended
go
go
go
stop:could not read the open pull requests of acme/search (GitHub service error, retry later), so nothing was started
go
gh calls after skips: 0" ] \
    && ok "rerun guard: an open Loki PR from the origin's owner covering the issue is found, and called finished only when its result can be read; a fork's PR, a non-Loki branch and another issue's PR are not; an unreadable list stops the start; a local origin makes no gh call" \
    || bad "rerun guard unit gave: $(printf '%s' "$RGU" | tr '\n' '|')"
mkdir -p "$T/bin-rg"
cat > "$T/bin-rg/gh" <<GH
#!/usr/bin/env bash
[ "\${1:-}" = "--version" ] && { echo "gh version 2.80.0 (stub)"; exit 0; } # preflight ghReady: PR mode stays on
case "\${1:-} \${2:-}" in
  "pr list") echo '[{"number":7,"headRefName":"loki/e10-20261115T000000Z-ab12","body":"Closes acme/search#24\\n- Verdict: VERIFIED","url":"https://github.com/acme/search/pull/7","headRepositoryOwner":{"login":"acme"}}]'; exit 0 ;;
  "pr create"|"pr edit"|"pr close"|"pr comment"|"issue comment") echo "\$*" >> "$T/rerun-gh-writes.log"; exit 1 ;;
esac
exec "$T/bin/gh" "\$@"
GH
chmod +x "$T/bin-rg/gh"
RGE="$T/rerun-e2e"; make_repo "$RGE" 0; git -C "$RGE" remote add origin https://github.com/acme/search.git
OUT="$(cd "$RGE" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" \
    PATH="$T/bin-rg:$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$T/rerun-e2e-stub.log" E2E_STUB_MODE=done LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/search#24 --max-cost 5 2>&1)"; RC=$?
printf '%s\n' "$OUT" | grep '^loki: Nothing' | sed 's/^/    rerun e2e: /'
[ "$RC" = 0 ] && grep -q '^loki: Nothing is left for Loki to do; https://github.com/acme/search/pull/7 waits for your review\.$' <<< "$OUT" && [ ! -s "$T/rerun-e2e-stub.log" ] && [ ! -s "$T/rerun-gh-writes.log" ] \
    && [ -z "$(find "$RGE/.loki/runs" -name events.jsonl 2>/dev/null)" ] \
    && ok "rerun guard e2e: a rerun of #24 whose open Loki PR has nothing left ends with 0 naming it, starts no model session and no engine run, and never writes to the PR" \
    || { bad "rerun guard e2e: rc $RC, stub calls $(wc -l < "$T/rerun-e2e-stub.log" 2>/dev/null), gh writes $(cat "$T/rerun-gh-writes.log" 2>/dev/null)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }

# --- #687 continue an open draft: a rerun on an issue whose open Loki pull request is a draft with open holds continues it; --fresh starts over ----------
# Plant: work_record.ts nextStep: no continue_pr (rebuild dist); the unit line and both e2e legs fail.
RCI="$T/cont-unit"; make_repo "$RCI" 0; git -C "$RCI" remote add origin https://github.com/acme/search.git
mkdir -p "$RCI/.loki/runs/e10-20261201T000000Z-aa01" "$RCI/.loki/runs/e10-20261201T000000Z-aa02" "$RCI/.loki/runs/e10-20261201T000000Z-aa03"
printf '{"verdict":"NOT_PROVEN","not_proven":["acceptance 2 not proven: the search box shows ranked results","acceptance 2 not proven: the search box shows ranked results"]}\n' > "$RCI/.loki/runs/e10-20261201T000000Z-aa01/receipt.json"
printf '{"verdict":"NOT_PROVEN","not_proven":[]}\n' > "$RCI/.loki/runs/e10-20261201T000000Z-aa02/receipt.json"
printf '{"verdict":"SPEC_CONFLICT","not_proven":["blocked: which ranking"]}\n' > "$RCI/.loki/runs/e10-20261201T000000Z-aa03/receipt.json"
RCU="$(ROOT="$ROOT" RG="$RCI" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const sha = "a".repeat(40), pr = (head, draft, body = "Closes acme/search#24") => ({ number: 7, headRefName: head, body, url: "https://github.com/acme/search/pull/7", headRepositoryOwner: { login: "acme" }, isDraft: draft, headRefOid: sha, baseRefName: "main" });
const wk = await import(process.env.ROOT + "/loki-ts/src/util/work_record.ts");
const at = (p, q = {}) => { const g = m.readOpenPr({ repoDir: process.env.RG, slug: "acme/search", number: 24, env: {}, gh: () => ({ rc: 0, stdout: JSON.stringify([p]), stderr: "" }) }), s = wk.nextStep(m.withOpenPr(wk.emptyWork(wk.workRefOf({ issueRef: "acme/search#24" })), g), q); return s.kind + (g.holds.length ? "[" + g.holds.join("|") + "] from " + g.from : "") + ":" + s.say; };
console.log([
  at(pr("loki/e10-20261201T000000Z-aa01", true)),
  at(pr("loki/e10-20261201T000000Z-ff99", true, "Closes acme/search#24\n\n## What is open\n- the question above\n- failing when the run stopped: calc.test.ts\n- (+2 more)\n## Cost\n- $0.10")),
  at(pr("loki/e10-20261201T000000Z-aa02", true)),
  at(pr("loki/e10-20261201T000000Z-aa03", true)),
  at(pr("loki/e10-20261201T000000Z-aa01", false), { fresh: true }),
].join("\n"));
' 2>&1)"
printf '%s\n' "$RCU" | sed 's/^/    continue unit: /'
[ "$RCU" = "continue_pr[acceptance 2 not proven: the search box shows ranked results] from the receipt of e10-20261201T000000Z-aa01:Going on with https://github.com/acme/search/pull/7: 1 open item
continue_pr[failing when the run stopped: calc.test.ts] from the pull request body:Going on with https://github.com/acme/search/pull/7: 1 open item
continue_pr[finish what this pull request left open] from the pull request itself (its run ended NOT_PROVEN; no open hold could be read from the receipt of e10-20261201T000000Z-aa02):Going on with https://github.com/acme/search/pull/7: 1 open item
wait[blocked: which ranking] from the receipt of e10-20261201T000000Z-aa03:Run e10-20261201T000000Z-aa03 waits for your answer: blocked: which ranking
start[acceptance 2 not proven: the search box shows ranked results] from the receipt of e10-20261201T000000Z-aa01:Starting over; this replaces https://github.com/acme/search/pull/7, which will be closed" ] \
    && ok "continue decision: what a pull request left open comes from its run's local receipt (deduped), else the held lines of its body; an unfinished one that lists nothing is gone on with, a blocked one for the answer; --fresh names the pull request it closes" \
    || bad "continue decision unit gave: $(printf '%s' "$RCU" | tr '\n' '|')"

# A pull request whose branch a person renamed to a name outside loki/ is not gone on with: the run could not push there, and would open a second one on a branch
# of its own. Planted defect: prepareContinue without the lokiBranch check (the run is prepared, ok true).
RNU="$(ROOT="$ROOT" RG="$RCI" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts"), sha = require("node:child_process").execFileSync("git", ["-C", process.env.RG, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const go = (branch) => { const dir = process.env.RG + "/.loki/runs/renamed-" + branch.replace(/\W/g, "-"), r = m.prepareContinue(process.env.RG, dir, { pr: { url: "https://github.com/acme/search/pull/7", branch, runId: null, draft: true, headSha: sha, baseRef: "main", body: "" }, holds: ["x"], holdsFrom: "t" }); return r.ok ? "goes on, the push step reads " + (m.readContinue(dir)?.branch ?? "nothing") : r.line; };
console.log(go("feature/search")); console.log(go("loki/better-name"));' 2>&1)"
[ "$RNU" = "loki: could not go on with https://github.com/acme/search/pull/7: its branch is now called feature/search, and Loki only pushes to a branch whose name starts with loki/. A run now would open a second pull request, so nothing was started. Next: fix that and start again, or add --fresh to start over
goes on, the push step reads loki/better-name" ] && ok "one pull request: a branch a person renamed outside loki/ stops the start and says why; one renamed inside loki/ is gone on with under its new name" || bad "one pull request, renamed branch: $RNU"

# A pull request gone on with keeps the reviewer findings its last receipt left open: from the receipt by id, from the body by its line. A tree this clone does not hold is read as the head.
RDC="$(ROOT="$ROOT" RG="$RCI" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts"), sha = require("node:child_process").execFileSync("git", ["-C", process.env.RG, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const D = { id: "D-0123456789ab", text: "DEFECT: calc.ts multiply: wrong", kind: "DEFECT", by: "claude", tree: "c".repeat(40), place: { path: "calc.ts" }, expect: null, handed: true, closed: null }, dir = process.env.RG + "/.loki/runs/finding";
const h = m.draftHolds(process.env.RG, { runId: null, body: "## What is open\n- a reviewer found a fault and it is still open: calc.ts: multiply is wrong\n" });
const r = m.prepareContinue(process.env.RG, dir, { pr: { url: "https://github.com/acme/search/pull/7", branch: "loki/x", runId: null, draft: true, headSha: sha, baseRef: "main", body: "" }, holds: ["x"], holdsFrom: "t", defects: [D] }), c = m.readContinue(dir);
console.log(r.ok, h.defects.length, c.defects.length, c.defects[0].id, c.defects[0].place.path, c.defects[0].tree === sha, c.defects[0].closed);' 2>&1)"
[ "$RDC" = "true 1 1 D-0123456789ab calc.ts true null" ] && ok "one pull request: an open reviewer finding goes with it to the next run, by id, still open" || bad "one pull request, open finding: $RDC"

# ONE PULL REQUEST for one branch, on the real push script. The stand-in for gh keeps the pull requests in a JSON file and runs the script's own --jq on it with
# jq, as gh does, so it prints what GitHub's gh prints; it refuses a second open pull request of a branch in GitHub's words. OP_ODD: an answer gh never gives.
# Planted defects: _e10_look_pr takes any text for "there is none" (odd); sorts by age alone (older); _e10_die_create without its second look (two).
need jq
OP="$T/onepr"; mkdir -p "$OP/bin" "$OP/home"; git init -q --bare -b main "$OP/host.git"; git init -q -b main "$OP/repo"; git -C "$OP/repo" config user.name t; git -C "$OP/repo" config user.email t@example.invalid
printf 'a\n' > "$OP/repo/a.txt"; git -C "$OP/repo" add a.txt; git -C "$OP/repo" commit -q -m base; git -C "$OP/repo" push -q "$OP/host.git" main
git -C "$OP/repo" remote add origin https://github.com/acme/one.git; git -C "$OP/repo" checkout -q -b loki/issue-5; printf 'b\n' >> "$OP/repo/a.txt"; git -C "$OP/repo" commit -q -am change; printf 'body\n' > "$OP/body.md"
git config --file "$OP/gitconfig" "url.$OP/host.git.insteadOf" https://github.com/acme/one.git
cat > "$OP/bin/gh" <<'SH'
#!/usr/bin/env bash
arg() { local want="$1" prev="" a; shift; for a in "$@"; do [ "$prev" = "$want" ] && { printf '%s' "$a"; return; }; prev="$a"; done; }
second() { echo 'a pull request for branch "loki/issue-5" into branch "main" already exists' >&2; }
case "$1 $2" in
    "pr list") [ -z "${OP_ODD:-}" ] || { printf '%s\n' "$OP_ODD"; exit 0; }
        jq --arg h "$(arg --head "$@")" '[.[] | select(.headRefName == $h)]' "$OP/prs.json" | jq -r "$(arg --jq "$@")"
        if [ -n "${OP_TWO:-}" ] && [ ! -e "$OP/looked.$OP_TWO" ]; then : > "$OP/looked.$OP_TWO"; for _ in $(seq 1 100); do [ -e "$OP/looked.a" ] && [ -e "$OP/looked.b" ] && break; sleep 0.1; done; fi
        exit 0 ;;
    "repo view") echo main; exit 0 ;;
    "pr create") echo "create" >> "$OP/calls.log"
        mkdir "$OP/creating" 2>/dev/null || { for _ in $(seq 1 100); do [ -e "$OP/created" ] && break; sleep 0.1; done; second; exit 1; }
        jq --arg h "$(arg --head "$@")" '. + [{url: "https://github.com/acme/one/pull/20", isCrossRepository: false, headRepositoryOwner: {login: "acme"}, headRefName: $h, state: "OPEN", createdAt: "2026-12-20T00:00:00Z"}]' "$OP/prs.json" > "$OP/prs.new" && mv "$OP/prs.new" "$OP/prs.json"
        : > "$OP/created"; echo "https://github.com/acme/one/pull/20"; exit 0 ;;
esac
case "$*" in
    "api repos/acme/one --jq .permissions.push") echo true ;;
    *"/git/ref/heads/"*) exit 1 ;;
    *"--method POST"*"/pulls "*) printf 'HTTP/2.0 422 Unprocessable Entity\r\n\r\n{"message":"Validation Failed","errors":[{"message":"A pull request already exists for acme:loki/issue-5."}]}\n'; exit 1 ;;
    *) exit 0 ;;
esac
SH
chmod +x "$OP/bin/gh"
op_pr() { printf '{"url":"https://github.com/acme/one/pull/%s","state":"%s","createdAt":"%s","isCrossRepository":%s,"headRepositoryOwner":{"login":"%s"},"headRefName":"loki/issue-5"}' "$1" "$2" "$3" "${4:-false}" "${5:-acme}"; }
op_push() { env -u GH_TOKEN -u GITHUB_TOKEN OP="$OP" HOME="$OP/home" GIT_CONFIG_GLOBAL="$OP/gitconfig" PATH="$OP/bin:$PATH" LOKI_PR_FORK=0 _LOKI_ORIGIN_PINNED=1 _LOKI_PINNED_ORIGIN=https://github.com/acme/one.git "$@" \
    bash "$ROOT/autonomy/lib/engine10-push.sh" push-pr "$OP/repo" loki/issue-5 title "$OP/body.md" 2>"$OP/err.log"; echo "rc=$?"; }
op_leg() { # op_leg <the pull requests as JSON> [VAR=value]: what push-pr printed, and how many times it asked gh to open one
    printf '[%s]\n' "$1" > "$OP/prs.json"; shift; : > "$OP/calls.log"; rm -rf "$OP/creating" "$OP/created"
    printf '%s creates=%s' "$(op_push "$@" | grep -E '^(reused|created|https|pr closed|rc)' | tr '\n' ' ')" "$(grep -c create "$OP/calls.log")"; }
OPOLD="$(op_pr 7 OPEN 2026-12-01T00:00:00Z)" OPNEW="$(op_pr 9 CLOSED 2026-12-05T00:00:00Z)"
OPR="$(printf 'stopped: %s\nolder: %s\nclosed: %s\nmerged: %s\nstranger: %s\nodd: %s\nnull: %s\n' "$(op_leg "$OPOLD")" "$(op_leg "$OPOLD,$OPNEW")" "$(op_leg "$OPNEW")" "$(op_leg "$(op_pr 6 MERGED 2026-12-01T00:00:00Z)")" \
    "$(op_leg "$(op_pr 5 OPEN 2026-12-01T00:00:00Z true mallory)")" "$(op_leg "$OPOLD" OP_ODD=https://github.com/acme/one/pull/7)" "$(op_leg "$OPOLD" OP_ODD=null)")"
[ "$OPR" = "stopped: reused https://github.com/acme/one/pull/7 rc=0  creates=0
older: reused https://github.com/acme/one/pull/7 rc=0  creates=0
closed: pr closed by a person: https://github.com/acme/one/pull/9 rc=8  creates=0
merged: created https://github.com/acme/one/pull/20 rc=0  creates=1
stranger: created https://github.com/acme/one/pull/20 rc=0  creates=1
odd: rc=2  creates=0
null: rc=2  creates=0" ] && grep -q 'gh pr list gave an answer Loki cannot read, so no pull request was opened or changed' "$OP/err.log" \
    && ok "one pull request: the open one of the branch is used again (after a stop, and beside a newer closed one), one a person closed is not opened again, new work after a merge opens one, a stranger's fork is not ours, and an answer Loki cannot read opens nothing" || bad "one pull request: $OPR; $(tail -2 "$OP/err.log")"
echo '[]' > "$OP/prs.json"; : > "$OP/calls.log"; rm -rf "$OP/creating" "$OP/created" "$OP"/looked.*
op_push OP_TWO=a > "$OP/a.out" & OPA=$!; op_push OP_TWO=b > "$OP/b.out" & OPB=$!; wait "$OPA" "$OPB"
OPT="$(cat "$OP/a.out" "$OP/b.out" | grep -E '^(reused|created|https|rc)' | sort | tr '\n' ' ')pulls=$(jq length "$OP/prs.json") creates=$(grep -c create "$OP/calls.log")"
[ "$OPT" = "created https://github.com/acme/one/pull/20 https://github.com/acme/one/pull/20 rc=0 rc=0 reused pulls=1 creates=2" ] \
    && ok "one pull request: two runs that publish the same branch at once both see no pull request, one opens it, and the other uses that one instead of failing" || bad "one pull request, two at once: $OPT"

# The e2e legs: https://github.com/acme/search is a local bare origin (insteadOf) and the stub gh reads its branches from there, so the claim, the push
# and the lease are the real ones and nothing leaves the machine; pull request writes are logged, never sent.
RCE="$T/cont-e2e"; make_repo "$RCE" 0; git -C "$RCE" remote add origin https://github.com/acme/search.git
CB="loki/e10-20261201T000000Z-bb01"; CBASE="$(git -C "$RCE" rev-parse HEAD)"
git -C "$RCE" checkout -q -b "$CB"; printf '\n// search: ranking pending\n' >> "$RCE/paginate.ts"; git -C "$RCE" commit -q -am "search: first part" -m "Loki-Run: e10-20261201T000000Z-bb01"
CHEAD="$(git -C "$RCE" rev-parse HEAD)"; git -C "$RCE" checkout -q main
RCO="$T/cont-origin.git"; git init -q --bare -b main "$RCO"; git -C "$RCE" push -q "$RCO" main "$CB"
git config --file "$T/cont-gitconfig" "url.$RCO.insteadOf" https://github.com/acme/search.git
mkdir -p "$RCE/.loki/runs/e10-20261201T000000Z-bb01"
printf '{"verdict":"NOT_PROVEN","not_proven":["CONTINUE_HOLD_MARK acceptance 4 not proven: search history is not tracked"]}\n' > "$RCE/.loki/runs/e10-20261201T000000Z-bb01/receipt.json"
mkdir -p "$T/bin-cont"; : > "$T/cont-gh-writes.log"
cat > "$T/bin-cont/gh" <<GH
#!/usr/bin/env bash
[ "\${1:-}" = "--version" ] && { echo "gh version 2.80.0 (stub)"; exit 0; }
all="\$*"
case "\$all" in
  "pr list --repo acme/search --state open --json number,headRefName,body,url,headRepositoryOwner,isDraft,headRefOid,baseRefName,title,labels --limit 500") # title: CONTINUE-ANYWHERE (issues_run.ts rerunDecision) reads it
    printf '[{"number":7,"title":"loki: search","headRefName":"%s","body":"Closes acme/search#24","url":"https://github.com/acme/search/pull/7","headRepositoryOwner":{"login":"acme"},"isDraft":true,"headRefOid":"%s","baseRefName":"main"}]\n' "$CB" "$CHEAD"; exit 0 ;;
  "pr view 7 --repo acme/search --json author,comments") echo '{"author":{"login":"acme"},"comments":[]}'; exit 0 ;; # no receipt comment: the draft's holds come from the local receipt
  "pr list --repo acme/search --head $CB "*) echo "OPEN https://github.com/acme/search/pull/7"; exit 0 ;; # what the push script's --jq makes of gh's list: the state, then the address
  "pr list --repo acme/search --head "*) exit 0 ;;
  "api repos/acme/search --jq .permissions.push") echo true; exit 0 ;;
  "api repos/acme/search/git/ref/heads/"*) git --git-dir "$RCO" rev-parse -q --verify "refs/heads/\${2#repos/acme/search/git/ref/heads/}"; exit 0 ;;
  "repo view "*) echo main; exit 0 ;;
  "pr create "*|"pr edit "*|"pr ready "*)
    { echo "\$all"; prev=""; for a in "\$@"; do [ "\$prev" = "--body-file" ] && { echo "BODY<<"; cat "\$a"; echo ">>BODY"; }; prev="\$a"; done; } >> "$T/cont-gh-writes.log"
    case "\$all" in "pr create "*) echo "https://github.com/acme/search/pull/8" ;; esac; exit 0 ;;
  "api user"*) echo acme; exit 0 ;;
  "api repos/acme/search/pulls/7 "*) printf 'open\ttrue\tacme\n'; exit 0 ;;
  "pr close "*) echo "\$all" >> "$T/cont-gh-writes.log"; exit 0 ;;
  "pr comment "*|"api -X POST "*|"api --method POST "*|"issue edit "*|"pr view "*|"label "*|"issue comment "*) echo "\$all" >> "$T/cont-gh-writes.log"; exit 0 ;;
esac
exec "$T/bin/gh" "\$@"
GH
chmod +x "$T/bin-cont/gh"
cont_run() { # cont_run <stub log> <args...>: the real bin/loki on the stub provider with the stub gh; sets OUT and RC
    local log="$1"; shift
    OUT="$(cd "$RCE" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED GIT_CONFIG_GLOBAL="$T/cont-gitconfig" LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" \
        PATH="$T/bin-cont:$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$log" E2E_STUB_PROMPT_LOG="$log.prompt" E2E_STUB_MODE=done LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start acme/search#24 --max-cost 5 "$@" 2>&1)"; RC=$?
}
cont_settle() { # the run's background deep verify holds the folder (.loki/run.lock) until it ends: wait for the pid it recorded, then for the run's result.json, at most 180s each; nothing is killed
    local i p r gone=0
    for i in $(seq 1 180); do
        p="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["pid"])' "$RCE/.loki/run.lock" 2>/dev/null)"
        { [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; } && { gone=1; break; }
        sleep 1
    done
    [ "$gone" = 1 ] || return 1
    # the last check ends by settling the run's result (result.json) and editing the pull request with it: the next start must not overlap that edit
    for i in $(seq 1 180); do
        r="$(ls -t "$RCE/.loki/runs" | grep '^e10-' | grep -v 'bb01$' | head -1)"
        [ -n "$r" ] && [ -s "$RCE/.loki/runs/$r/result.json" ] && return 0
        sleep 1
    done
    return 1
}
cont_run "$T/cont-e2e-stub.log"; cont_settle || bad "continue e2e: the first run's deep verify still held the folder after 180s"
CRUN="$(ls -t "$RCE/.loki/runs" | grep '^e10-' | grep -v 'bb01$' | head -1)"; CTIP="$(git --git-dir "$RCO" rev-parse -q --verify "refs/heads/$CB")"
CRUNP="$(git --git-dir "$RCO" for-each-ref "refs/heads/loki/$CRUN" | grep -c .)"
CIBASE="$(python3 -I -c 'import json, sys
for l in open(sys.argv[1]):
    e = json.loads(l)
    if e.get("type") == "stage.completed" and e.get("stage") == "intake": print(e["data"].get("base_sha", "")); break' "$RCE/.loki/runs/$CRUN/events.jsonl" 2>/dev/null)"
printf '%s\n' "$OUT" | grep -E '^(loki: Going on|Outcome:|PR:)' | sed 's/^/    continue e2e: /'
CVERDICT="$(printf '%s\n' "$OUT" | sed -n 's/^Outcome: *//p' | head -1)"
[ -n "$CTIP" ] && [ "$CTIP" != "$CHEAD" ] && [ "${CRUNP:-0}" = 0 ] && git -C "$RCE" merge-base --is-ancestor "$CHEAD" "$CTIP" && [ "$CIBASE" = "$CBASE" ] \
    && grep -qx 'loki: Going on with https://github.com/acme/search/pull/7: 1 open item. To start over instead: loki start acme/search#24 --fresh' <<< "$OUT" \
    && grep -q 'CONTINUE_HOLD_MARK acceptance 4 not proven' "$T/cont-e2e-stub.log.prompt.implement0" 2>/dev/null \
    && ! grep -q '^pr create' "$T/cont-gh-writes.log" && grep -q '^pr edit https://github.com/acme/search/pull/7 .*--body-file' "$T/cont-gh-writes.log" \
    && grep -Eq "This run added [0-9]+ commits? on top of ${CHEAD:0:12} to settle what was open" "$T/cont-gh-writes.log" \
    && { [ "$CVERDICT" = VERIFIED ] || ! grep -q '^pr ready' "$T/cont-gh-writes.log"; } \
    && ok "continue e2e: a rerun of #24 whose draft has an open hold measures from the draft's base, builds on its head, gives the hold to the implement session, moves the same branch and updates the same pull request (no second one; a run that is not VERIFIED leaves it a draft)" \
    || { bad "continue e2e: rc $RC, run $CRUN, draft branch pushed at ${CTIP:0:12} (was ${CHEAD:0:12}), run branch pushed $CRUNP times, intake base ${CIBASE:0:12} (want ${CBASE:0:12}), outcome $CVERDICT, gh writes: $(grep -E '^(pr|api|issue)' "$T/cont-gh-writes.log" | cut -c1-80 | tr '\n' '|')"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

: > "$T/cont-gh-writes.log"
cont_run "$T/cont-fresh-stub.log" --fresh; cont_settle || bad "fresh e2e: the run's deep verify still held the folder after 180s"
FRUN="$(ls -t "$RCE/.loki/runs" | grep '^e10-' | grep -v -e 'bb01$' -e "^$CRUN\$" | head -1)"; FTIP="$(git --git-dir "$RCO" rev-parse -q --verify "refs/heads/loki/$FRUN")"
FBASE="$(git -C "$RCE" merge-base main "$FTIP" 2>/dev/null)"; FDRAFT="$(git --git-dir "$RCO" rev-parse -q --verify "refs/heads/$CB")"
printf '%s\n' "$OUT" | grep -E '^(loki: Starting|loki: Closed|Outcome:|PR:)' | sed 's/^/    fresh e2e: /'
grep -q '^loki: Starting over; this replaces https://github.com/acme/search/pull/7, which will be closed$' <<< "$OUT" && grep -q '^loki: Closed https://github.com/acme/search/pull/7; https://github.com/acme/search/pull/8 replaces it$' <<< "$OUT" \
    && grep -q "^pr create .*--head loki/$FRUN" "$T/cont-gh-writes.log" && grep -q '^pr close 7 .*https://github.com/acme/search/pull/8 replaces this pull request' "$T/cont-gh-writes.log" \
    && [ -s "$T/cont-fresh-stub.log.prompt.implement0" ] && ! grep -q 'CONTINUE_HOLD_MARK' "$T/cont-fresh-stub.log.prompt.implement0" && [ -n "$FTIP" ] && [ "$FBASE" = "$CBASE" ] && ! git -C "$RCE" merge-base --is-ancestor "$CHEAD" "$FTIP" \
    && [ "$FDRAFT" = "$CTIP" ] && ! grep -q '^pr edit https://github.com/acme/search/pull/7 ' "$T/cont-gh-writes.log" \
    && ok "fresh e2e: --fresh on the same issue starts from main without the draft's work or holds, opens its own pull request, closes the one it replaces with a link to the new one, and leaves the old branch alone" \
    || { bad "fresh e2e: rc $RC, run $FRUN, pushed ${FTIP:0:12} on base ${FBASE:0:12}, draft branch at ${FDRAFT:0:12}, gh writes: $(grep -E '^(pr|api|issue)' "$T/cont-gh-writes.log" | cut -c1-80 | tr '\n' '|')"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

# The same work started twice as a person starts it, in the run's own worktree (the default; the legs above run in the checkout): an issue, then a goal in
# words. The stand-in for gh keeps the pull requests that were opened. Planted defects (each turns this row red): intake.ts `checkout -b` for the run's own
# branch (the second start of the issue ends FAILED before any work); supervisor.ts without prepareContinue for a goal, or issues_run.ts takeStep reading no
# pull request for a goal (the goal gets a second pull request).
OW="$T/one-work"; mkdir -p "$OW/bin" "$OW/home"; git init -q --bare -b main "$OW/origin.git"; git -C "$RCE" push -q "$OW/origin.git" "$CBASE:refs/heads/main"
git config --file "$OW/gitconfig" "url.$OW/origin.git.insteadOf" https://github.com/acme/search.git; git config --file "$OW/gitconfig" user.name e2e; git config --file "$OW/gitconfig" user.email e2e@example.invalid
cat > "$OW/bin/gh" <<GH
#!/usr/bin/env bash
all="\$*"; at="https://github.com/acme/search/pull"
case "\$all" in
  "pr create "*) prev=""; for a in "\$@"; do [ "\$prev" = "--head" ] && echo "\$a" >> "$OW/heads"; [ "\$prev" = "--body-file" ] && { grep -q 'acme/search#24' "\$a" && echo "Refs acme/search#24" || echo "no issue"; } >> "$OW/refs"; prev="\$a"; done
    echo "\$at/\$(wc -l < "$OW/heads" | tr -d ' ')"; exit 0 ;;
  "pr list --repo acme/search --state open --json number,headRefName,body,url,"*)
    n=0; while IFS= read -r head; do n=\$((n+1)); jq -cn --argjson n "\$n" --arg h "\$head" --arg b "\$(sed -n "\${n}p" "$OW/refs")" --arg u "\$at/\$n" --arg s "\$(git --git-dir "$OW/origin.git" rev-parse "refs/heads/\$head")" \
      '{number: \$n, title: "[NOT PROVEN] x", headRefName: \$h, body: \$b, url: \$u, headRepositoryOwner: {login: "acme"}, isDraft: true, headRefOid: \$s, baseRefName: "main"}'; done < "$OW/heads" | jq -cs .; exit 0 ;;
  "pr list --repo acme/search --head "*) n="\$(grep -m1 -nxF -- "\$6" "$OW/heads" | cut -d: -f1)"; [ -z "\$n" ] || echo "OPEN \$at/\$n"; exit 0 ;;
  "pr view "*" --json author,comments") echo '{"author":{"login":"acme"},"comments":[]}'; exit 0 ;;
  "api repos/acme/search/git/ref/heads/"*) git --git-dir "$OW/origin.git" rev-parse -q --verify "refs/heads/\${2#repos/acme/search/git/ref/heads/}"; exit 0 ;;
esac
exec "$T/bin-cont/gh" "\$@"
GH
chmod +x "$OW/bin/gh"; : > "$OW/heads"; : > "$OW/refs"; GIT_CONFIG_GLOBAL="$OW/gitconfig" git clone -q https://github.com/acme/search.git "$OW/repo"
OWG=$'Add a multiply(a, b) function to calc.ts.\n\nAcceptance:\n- multiply(2, 3) returns 6\n- multiply(0, 5) returns 0'
ow_start() { # ow_start <issue or goal>: one start; waits until its last check has let the worktree go
    local i
    OWO="$(cd "$OW/repo" && env -u LOKI_ISOLATION -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED HOME="$OW/home" CLAUDE_CONFIG_DIR="$OW/home/.claude" GIT_CONFIG_GLOBAL="$OW/gitconfig" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" \
        PATH="$OW/bin:$T/bin-cont:$T/bin:$FIX/bin:$PATH" E2E_STUB_MODE=done E2E_STUB_PROOF=off E2E_STUB_PROVER=none LOKI_RECEIPT_SIGNING_KEY_FILE="$OW/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start "$1" --max-cost 5 2>&1)"
    for i in $(seq 1 180); do ls "$OW"/home/.loki/repos/github.com/acme/search/worktrees/*/.loki/run.lock >/dev/null 2>&1 || break; sleep 1; done
    sed -n '/^Next:/{s/^Next: *//p;q;}' <<< "$OWO" >> "$OW/next"
    printf '%s, on %s' "$(sed -n '/^Outcome:/{s/^Outcome: *//p;q;}' <<< "$OWO")" "$(sed -n 's#^loki: Going on with https://github.com/acme/search/pull/\([0-9]*\): .*#\1#p' <<< "$OWO")"
}
OWR="$(ow_start acme/search#24); $(ow_start acme/search#24); pulls $(grep -c . "$OW/heads")"; OWR="$OWR / $(ow_start "$OWG"); $(ow_start "$OWG"); pulls $(grep -c . "$OW/heads")"
[ "$OWR" = "NOT PROVEN, on ; NOT PROVEN, on 1; pulls 1 / NOT PROVEN, on ; NOT PROVEN, on 2; pulls 2" ] \
    && ok "one pull request e2e: an issue and a goal in words, each started twice in the run's own worktree: the second start goes on with the pull request the first one opened, and each has one" || bad "one pull request e2e: $OWR"
[ "$(sed -n 3p "$OW/next")" = "Start it again with the same words on the machine it ran on; it goes on with the open pull request" ] \
    && ok "one pull request e2e: the last line of the goal in words says what its second start then does: it goes on with the open pull request" || bad "one pull request e2e: the next lines read $(tr '\n' '|' < "$OW/next" | cut -c1-600)"

# --- CONTINUE-LATEST / CONTINUE-FIX: a continue reads the newest attempt on the draft; a draft left with only reviewer findings reruns as a fix run --------
# The founder clicked "Have Loki fix these findings" on a NOT PROVEN run with 17 of 17 lines met and 2 findings open; the third attempt was handed the first
# attempt's 20 holds, rebuilt from scratch, sized "large" from the issue text and wrote its proof again. Legs (real git, a throwaway HOME):
#   L1 the tip's Loki-Run trailer names attempt 2: its receipt (4 holds, a fix run), not the opener's 20.   L2 no tip here: the newest chain member whose
#   receipt head is the tip; a run on another branch with the same head is never a member.   L3 the tip names an attempt not on this machine: the body,
#   said so.   L4 the continues field and the start line.   L5 a fix run's brief hands only the 2 findings (no "not run", no disclosed note).
#   L6 a 19-file issue sizes large; with the fix block it sizes by the findings.   L7 the kept proof script is reused when its hash matches the recorded
#   one, and refused when a byte changed.   L8 an attempt with an unmet line is not a fix run (today's continue).
# Plants (each run red on the committed tree, then restored):
#   C1. issues_run.ts latestAttempt: `return opener` first (the first attempt's holds again): L1 reads aa01 n=20, L2 aa01.
#   C2. latestAttempt: drop the chain-membership test on the scan (any run with the tip as head): L2 reads zz09.
#   C3. sizing.ts sizeTask: drop `task = fixRunScope(task)`: L6 reads fix=large.
#   C4. proof_rerun.ts reusePriorProof: drop the sha256 comparison: L7 reads tampered=<run id>.
#   C5. issues_run.ts fixRunOf: drop the every-line-met test: L8 reads a fix run.
R="$T/cl-repo"; mkdir -p "$R"; g() { git -C "$R" -c user.name=t -c user.email=t@example.invalid "$@"; }
g init -q -b main; echo a > "$R/a.txt"; g add a.txt; g commit -q -m base; g remote add origin https://github.com/acme/search.git
B="loki/e10-20261201T000000Z-aa01"; g checkout -q -b "$B"
echo 1 >> "$R/a.txt"; g commit -qam one -m "Loki-Run: e10-20261201T000000Z-aa01"; H1="$(g rev-parse HEAD)"
echo 2 >> "$R/a.txt"; g commit -qam two -m "Loki-Run: e10-20261202T000000Z-aa02"; H2="$(g rev-parse HEAD)"
RUNS="$R/.loki/runs"; mkdir -p "$RUNS/e10-20261201T000000Z-aa01" "$RUNS/e10-20261202T000000Z-aa02" "$RUNS/e10-20261203T000000Z-zz09"
python3 - "$RUNS" "$H1" "$H2" "$B" <<'PY'
import json, sys, hashlib, os
runs, h1, h2, b = sys.argv[1:5]
w = lambda p, o: open(p, "w").write(json.dumps(o))
rows = [{"line": f"line {i}", "status": "met"} for i in range(17)]
w(f"{runs}/e10-20261201T000000Z-aa01/receipt.json", {"verdict": "NOT_PROVEN", "head_sha": h1, "not_proven": [f"acceptance {i} not proven: x{i}" for i in range(20)], "issue_acceptance": [{"line": "l", "status": "unmet"}]})
w(f"{runs}/e10-20261202T000000Z-aa02/receipt.json", {"verdict": "NOT_PROVEN", "head_sha": h2, "issue_acceptance": rows, "not_proven": ["reviewer finding still open after the fix: FINDING_ONE the cache key ignores the locale", "reviewer finding still open after the fix: FINDING_TWO the error path leaks a handle", "not run: e2e suite", "x (disclosed, does not cap)"]})
cont = {"pr_url": "u", "branch": b, "head_sha": h1, "base_sha": h1, "holds": [], "holds_from": "x"}
w(f"{runs}/e10-20261202T000000Z-aa02/continue.json", cont)
w(f"{runs}/e10-20261203T000000Z-zz09/continue.json", dict(cont, branch="loki/e10-other"))  # another branch: never a member
w(f"{runs}/e10-20261203T000000Z-zz09/receipt.json", {"verdict": "NOT_PROVEN", "head_sha": h2, "not_proven": ["ZZ not a member"]})
s = b"#!/usr/bin/env bash\necho PROVED 1: ok\n"
open(f"{runs}/e10-20261202T000000Z-aa02/loki-proof.sh", "wb").write(s)
w(f"{runs}/e10-20261202T000000Z-aa02/proof-rerun.json", {"script": hashlib.sha256(s).hexdigest()})
PY
CLU="$(HOME="$T/cl-home" ROOT="$ROOT" R="$R" H2="$H2" B="$B" T="$T" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts"), sz = await import(process.env.ROOT + "/loki-ts/src/engine10/sizing.ts"), pf = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts");
const fs = await import("node:fs"), R = process.env.R, out = [];
const pr = { runId: "e10-20261201T000000Z-aa01", branch: process.env.B, headSha: process.env.H2, body: "## What is open\n- BODY_HOLD from the body" };
// L1 latest: the third attempt reads the second attempt (tip trailer), not the opener
const h = m.draftHolds(R, pr); console.log("L1 " + h.runId + " n=" + h.holds.length + " fix=" + !!h.fix + " from=" + h.from);
// L2 no trailer readable (tip not here): newest chain member whose receipt head is the tip; zz09 is on another branch
const h2 = m.draftHolds(R, pr, (a) => { if (a[0] === "cat-file") throw new Error("missing"); return ""; }); console.log("L2 " + h2.runId);
// L3 the tip names an attempt that is not on this machine: the pull request body, said so
const h3 = m.draftHolds(R, pr, (a) => a[0] === "cat-file" ? "commit\n" : a[0] === "log" ? "e10-20261204T000000Z-ee01\n" : ""); console.log("L3 " + h3.holds.join("|") + " / " + h3.from);
// L4 continues + start line
const c = m.continuesOf(h); console.log("L4 " + JSON.stringify({ ...c, proof: !!c.proof }) + " / " + m.continuesLine(c));
// L5 fix-run brief: only the findings are the work
const rec = { pr_url: "https://github.com/acme/search/pull/7", branch: process.env.B, head_sha: process.env.H2, base_sha: process.env.H2, holds: h.holds, holds_from: h.from, continues: c };
const blk = m.continueTaskBlock(rec); const work = blk.slice(blk.indexOf("<untrusted-findings>"), blk.indexOf("</untrusted-findings>"));
console.log("L5 findings=" + (work.match(/^- /gm) ?? []).length + " notrun=" + work.includes("not run") + " disclosed=" + work.includes("disclosed") + " head=" + blk.includes("## " + sz.FIX_RUN_HEAD));
// L6 size: an issue that names 19 files, plus the fix block, is not large
const issue = "Refactor " + Array.from({ length: 19 }, (_, i) => "src/mod" + i + "/file" + i + ".ts").join(", ");
const files = Array.from({ length: 19 }, (_, i) => "src/mod" + i + "/file" + i + ".ts"), map = { files, entries: files.map((p) => ({ path: p, symbols: [] })), truncated: false };
console.log("L6 issue=" + sz.sizeTask(issue, map, null).size + " fix=" + sz.sizeTask(issue + blk, map, null).size);
// L7 proof reuse: hash matches -> reused; one byte changed -> null (re-authored)
const rd = process.env.T + "/cl-run3", sd = process.env.T + "/cl-scr"; fs.mkdirSync(rd); fs.mkdirSync(sd);
fs.writeFileSync(rd + "/continue.json", JSON.stringify(rec)); const wh = await import(process.env.ROOT + "/loki-ts/src/util/withheld.ts"), ok = pf.reusePriorProof(rd, sd), copied = !fs.existsSync(rd + "/loki-proof.sh") && fs.existsSync(wh.withheldFile(rd, "loki-proof.sh")) && fs.existsSync(sd + "/loki-proof.sh"); // never in the run folder, where the builder could open it
if (c.proof) fs.appendFileSync(c.proof.path, "# edited\n"); wh.dropWithheld(rd, "loki-proof.sh"); const bad = pf.reusePriorProof(rd, sd);
console.log("L7 reuse=" + (ok ? ok.from : null) + " copied=" + copied + " tampered=" + bad);
// L8 unmet lines: today'"'"'s behaviour (no fix run)
console.log("L8 " + m.fixRunOf({ issue_acceptance: [{ status: "met" }, { status: "unmet" }] }, ["reviewer finding still open after the fix: x"]));

' 2>&1)"
printf '%s\n' "$CLU" | sed 's/^/    continue-latest: /'
CLU_WANT="L1 e10-20261202T000000Z-aa02 n=4 fix=true from=the receipt of e10-20261202T000000Z-aa02, the latest of 2 attempts on this pull request
L2 e10-20261202T000000Z-aa02
L3 BODY_HOLD from the body / the pull request body (the latest attempt, e10-20261204T000000Z-ee01, did not run on this machine)
L4 {\"run_id\":\"e10-20261202T000000Z-aa02\",\"lines_met\":17,\"lines_total\":17,\"findings\":2,\"fix_run\":true,\"proof\":true} / This run continues attempt e10-20261202T000000Z-aa02: 2 findings to fix; 17 of 17 acceptance lines were met there and are checked again at the end. Its proof script is run again instead of written anew.
L5 findings=2 notrun=false disclosed=false head=true
L6 issue=large fix=normal
L7 reuse=e10-20261202T000000Z-aa02 copied=true tampered=null
L8 null"
# 12.0.0: the continues record also names the folder of the attempt it continues (dir); it must be that attempt's own folder under .loki/runs, and is left out of the comparison below (a temp path)
CLU_DIR_OK=no; grep -Eq '"dir":"[^"]*/\.loki/runs/e10-20261202T000000Z-aa02"' <<< "$CLU" && CLU_DIR_OK=yes
CLU="$(printf '%s' "$CLU" | sed 's/,"dir":"[^"]*"//')"
[ "$CLU_DIR_OK" = yes ] && [ "$CLU" = "$CLU_WANT" ] && ok "continue-latest: a continue reads the newest attempt on the draft (trailer, else chain and head), the body when that attempt ran elsewhere; a draft with every line met and only findings open is a fix run whose brief, size and proof follow the findings" \
    || bad "continue-latest gave: $(printf '%s' "$CLU" | tr '\n' '|')"

# --- SEAL-FIX-CARRY (#816): the seal judge's "fixable" instruction reaches the next run's builder, as an implement-stage one does ----------------------------
# The seal judge records fixable verdicts with their findings on its "judge" event (xreview.ts sealFixableOf); a continue maps them onto the receipt's
# "cross-review block|flag" holds (issues_run.ts uncutFinding) with the implement suffix " (Loki's judge: ...)". With no event, a decision verdict or a
# finding that does not match, the hold is unchanged. A draft read without its run folder says the advice is not available. Written, not run in the suite.
# Plants (each shown red, then restored, in direct runs from source): sealFixableOf keeps a decision verdict (SF1 reads 2 entries); the seal-line mapping removed (SF2 has no suffix); the match on the whole text, not the first 120 characters
# (SF3 loses its suffix); ADVICE_MISSING added whatever the source (SF4 run-folder line carries it); the fix-run note dropped (SF5 reads false).
SFD="$T/sf-run"; mkdir -p "$SFD"
SFC="$(ROOT="$ROOT" D="$SFD" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts"), x = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/xreview.ts"), fs = await import("node:fs"), D = process.env.D, r = {};
const F1 = "the retry loop in src/queue.ts never stops when the broker refuses the connection", F2 = "the cache key ignores the tenant id, so two tenants share one entry";
const vs = [{ n: 1, kind: "fixable", confidence: 0.9, evidence: [], reason: "r", instruction: "stop after five attempts and log the last error" }, { n: 2, kind: "decision", confidence: 0.9, evidence: [], reason: "r", question: "q" }, { n: 3, kind: "fixable", confidence: 0.5, evidence: [], reason: "r", instruction: "low" }];
r.sf1 = x.sealFixableOf([F1, F2, "third"], vs);
const ev = (o) => JSON.stringify({ type: "judge", stage: "seal", data: { key: "seal-review-adjudicate", ...o } });
const LONG = "the handler in src/api/orders.ts accepts a negative quantity and writes it to the ledger " + "without any bound ".repeat(30);
fs.writeFileSync(D + "/events.jsonl", [ev({ fixable: [{ finding: "an older finding from a closure round", instruction: "old" }] }), ev({ fixable: [...r.sf1.fixable, { finding: LONG.slice(0, 300), instruction: "reject a quantity below one" }] }), JSON.stringify({ type: "stage.completed", stage: "implement", data: { review_state: { still_open: ["CUT"], still_open_full: ["CUT whole"] } } })].join("\n") + "\n");
const u = m.uncutFinding(D);
r.sf2 = [u("cross-review block (claude): " + F1), u("cross-review flag (claude): " + F2), u("reviewer finding still open after the fix: CUT"), u("not run: e2e")];
r.sf3 = [u("cross-review block (claude): " + LONG).endsWith("(Loki\x27s judge: reject a quantity below one)"), u("cross-review block (claude): an older finding from a closure round")];
const none = process.env.D + "/none"; fs.mkdirSync(none); r.sf3b = m.uncutFinding(none)("cross-review block (claude): " + F1);
const body = (l) => "## What is open\n- " + l;
r.sf4 = [m.draftHolds(D, { runId: null, body: body("cross-review block (claude): " + F1) }).from, m.draftHolds(D, { runId: null, body: body("not addressed: a line") }).from];
const rec = { pr_url: "u", branch: "loki/e10-x", head_sha: "a".repeat(40), base_sha: "a".repeat(40), holds: ["reviewer finding still open after the fix: F"], holds_from: "the signed receipt comment of e10-x on the pull request; " + m.ADVICE_MISSING, continues: { run_id: "e10-20261201T000000Z-aa01", lines_met: 1, lines_total: 1, findings: 1, fix_run: true } };
r.sf5 = [m.continueTaskBlock(rec).includes("Note: " + m.ADVICE_MISSING), m.continueTaskBlock({ ...rec, holds_from: "the receipt of e10-x" }).includes(m.ADVICE_MISSING)];
console.log(JSON.stringify(r));' 2>&1)"
echo "    $SFC"
SFQ() { python3 -I -c 'import json, sys
o = json.loads(sys.argv[1]); sys.exit(0 if o[sys.argv[2]] == json.loads(sys.argv[3]) else 1)' "$SFC" "$1" "$2" 2>/dev/null; }
SFQ sf1 '{"fixable": [{"finding": "the retry loop in src/queue.ts never stops when the broker refuses the connection", "instruction": "stop after five attempts and log the last error"}]}' && ok "SF1 sealFixableOf keeps only fixable verdicts at the confidence bar, each with its finding" || bad "SF1: $SFC"
SFQ sf2 '["cross-review block (claude): the retry loop in src/queue.ts never stops when the broker refuses the connection (Loki'"'"'s judge: stop after five attempts and log the last error)", "cross-review flag (claude): the cache key ignores the tenant id, so two tenants share one entry", "reviewer finding still open after the fix: CUT whole", "not run: e2e"]' && ok "SF2 a seal-review hold the last seal judgment called fixable carries the instruction; a decision finding, the implement mapping and other holds are unchanged" || bad "SF2: $SFC"
SFQ sf3 '[true, "cross-review block (claude): an older finding from a closure round"]' && SFQ sf3b '"cross-review block (claude): the retry loop in src/queue.ts never stops when the broker refuses the connection"' && ok "SF3 a receipt hold longer than the judged cut still matches on its first 120 characters; only the last seal judgment counts; a run with no events leaves the hold as it is" || bad "SF3: $SFC"
SFQ sf4 '["the pull request body; the earlier run'"'"'s fix advice is not available on this machine", "the pull request body"]' && ok "SF4 holds read without the run folder say the earlier run's fix advice is not available on this machine, only when a review hold is carried" || bad "SF4: $SFC"
SFQ sf5 '[true, false]' && ok "SF5 the fix-run brief repeats the missing-advice note only when the holds source carries it" || bad "SF5: $SFC"

# --- whole-first on every model: an issue runs whole whatever model implements it; LOKI_ISSUE_WHOLE_FIRST=0 is the split, opt-in ----------------------
# Re-pinned for c83ef2483 (2026-11-16, "Every model runs an issue whole"): issueWholeFirst used to keep the split for a run that implements on Haiku; measured
# again with the proof loop (FireLater#24 on Haiku: whole met 10 of 10 lines at $0.26 to $0.33, the split FAILED at $1.94), it returns true for every model.
# The legs below pinned the old rule (haiku pin=split, triage "runs split into slices", --session-model haiku splits) and had failed since that commit.
# Plant: decompose.ts issueWholeFirst: `return !haikuRun(env);` in place of `return true;` (the table reads haiku pin=split and the haiku e2e leg splits).
HAIKU_M="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { issueWholeFirst } = await import(process.env.ROOT + "/loki-ts/src/features/decompose.ts");
const { triageItem } = await import(process.env.ROOT + "/loki-ts/src/features/triage.ts");
const cases = [["none", {}], ["sonnet pin", { LOKI_SESSION_MODEL: "sonnet" }], ["opus pin", { LOKI_SESSION_MODEL: "opus" }], ["haiku pin", { LOKI_SESSION_MODEL: "haiku" }], ["small pin", { LOKI_SESSION_MODEL: "small" }],
  ["small pin, LOKI_ALLOW_HAIKU=false", { LOKI_SESSION_MODEL: "small", LOKI_ALLOW_HAIKU: "false" }], ["default haiku", { LOKI_DEFAULT_SESSION_MODEL: "haiku" }],
  ["override haiku", { LOKI_MODEL_OVERRIDE: "claude-haiku-5-5" }],
  ["dev tier haiku", { LOKI_CLAUDE_MODEL_DEVELOPMENT: "haiku" }], ["LOKI_ALLOW_HAIKU=true alone", { LOKI_ALLOW_HAIKU: "true" }], ["opencode haiku", { LOKI_PROVIDER: "opencode", LOKI_OPENCODE_MODEL: "openrouter/anthropic/claude-haiku-4.5" }],
  ["opencode deepseek", { LOKI_PROVIDER: "opencode", LOKI_OPENCODE_MODEL: "openrouter/deepseek/deepseek-v3.2" }], ["haiku pin, =1", { LOKI_SESSION_MODEL: "haiku", LOKI_ISSUE_WHOLE_FIRST: "1" }], ["sonnet pin, =0", { LOKI_SESSION_MODEL: "sonnet", LOKI_ISSUE_WHOLE_FIRST: "0" }], ["haiku pin, =0", { LOKI_SESSION_MODEL: "haiku", LOKI_ISSUE_WHOLE_FIRST: "0" }]];
const out = cases.map(([k, e]) => k + "=" + (issueWholeFirst(e) ? "whole" : "split"));
for (const k of ["LOKI_SESSION_MODEL", "LOKI_ISSUE_WHOLE_FIRST"]) delete process.env[k]; process.env.LOKI_SESSION_MODEL = "haiku";
out.push("triage haiku=" + triageItem({ title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }).reason.split("; ")[1]);
console.log(out.join("; "));
' 2>&1)"
printf '    model scope: %s\n' "$HAIKU_M"
[ "$HAIKU_M" = "none=whole; sonnet pin=whole; opus pin=whole; haiku pin=whole; small pin=whole; small pin, LOKI_ALLOW_HAIKU=false=whole; default haiku=whole; override haiku=whole; dev tier haiku=whole; LOKI_ALLOW_HAIKU=true alone=whole; opencode haiku=whole; opencode deepseek=whole; haiku pin, =1=whole; sonnet pin, =0=split; haiku pin, =0=split; triage haiku=runs as one run" ] \
    && ok "whole-first model scope: every model runs the issue whole, every way a run implements on Haiku included (pin, small, default, override, dev tier, opencode); =0 is the split on any model; triage says one run on Haiku" \
    || bad "whole-first model scope gave: $HAIKU_M"
hk_leg() { # hk_leg <name> <VAR=value...> -- <start args...>: the structural epic #24 on the stub; sets HKSPLIT (yes/no) and HKEP (epic records)
    local name="$1" d="$T/$1"; shift; local envs=(); while [ "$1" != "--" ]; do envs+=("$1"); shift; done; shift
    make_repo "$d" 0
    LOKI_ISSUE_WHOLE_FIRST="${HK_KNOB:-}" run_loki_env "$d" "$T/$name-stub.log" "${envs[@]}" -- start acme/search#24 --no-pr --max-cost 5 "$@"
    case "$OUT" in *"sizes large"*) HKSPLIT=yes ;; *) HKSPLIT=no ;; esac
    HKEP="$(find "$d/.loki" -name epic.json 2>/dev/null | grep -c .)"
}
run_loki_env() { # run_loki_env <repo> <log> <VAR=value...> -- <args...>: run_loki with extra env for this call only
    local repo="$1" log="$2"; shift 2; local envs=(); while [ "$1" != "--" ]; do envs+=("$1"); shift; done; shift
    OUT="$(cd "$repo" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED \
        LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$log" E2E_STUB_MODE=slice E2E_STUB_SPLIT="$SPLIT" \
        LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" "${envs[@]}" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$@" 2>&1)"
    RC=$?
}

# BARE-SESSION D9 stage-level pins (F4 item 1): an issue run through the real implement stage on the stub, with the issue-run brief on (the default): one with
# its own acceptance list on the thin route (#24, LOKI_E10_THIN_WRAP=1) and one in prose on the full route (#25). sig.py prints the stage order, the receipt
# and implement key sets and the normalized implement brief's hash; the pins were taken on the unmodified d4de2714f tree, the thin one again on 4da1b18e72 (the same on 9006432a47) after the stub learned the thin route's own sessions in bce8476ee6. Plant: e10ext/context.ts
# THIN_AUTHOR_TESTS_LINE drops its last sentence (the thin pin moves, rebuild dist). Taken again 2026-12-24: the receipt key reading; both briefs say what Loki runs after the
# session (13.70.0); the full one also has the exit code sentence of the proof script (13.48.0), the loki_measure lines (13.71.0) and the .loki-knowledge/ line (13.76.0).
# 2026-12-31: both brief hashes moved for the two search lines of b297cda36e (see the S1b pin above).
bare_sig() { # bare_sig <name> <issue> <VAR=value...>: one issue run on the stub; prints its signature
    local name="$1" issue="$2"; shift 2; local d="$T/bs-$name"; make_repo "$d" 0
    run_loki_env "$d" "$T/bs-$name-stub.log" E2E_STUB_MODE=done "$@" -- start "acme/search#$issue" --no-pr --max-cost 5
    python3 -I "$ROOT/tests/min/fixtures/e2e/s1b/sig.py" "$(dirname "$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")" "$d" 2>&1
}
BS_THIN="$(bare_sig thin 24 LOKI_E10_THIN_WRAP=1)"; BS_PROSE="$(bare_sig prose 25 E2E_STUB_PROOF=off)"
BS_THIN_PIN="stages=intake,{plan,wall},implement,verify,commit,seal; receipt=adapter,asked,base_sha,checker_roles,checks,context,cost,cost_preview,diff_sha256,drift,events_sha256,evidence,head_sha,held_by,isolation,issue_acceptance,issue_acceptance_check,issue_acceptance_judge,issue_acceptance_source,issue_preflight,label_definition_version,log_seal,loki_version,merge_check,model,model_policy,model_source,model_used,not_applicable,not_proven,proof,provider,ran_under,reading,receipt_sha256,repo,resumed,run_id,schema,seeded_corpus,task,time,toolchain,tree,verdict,verification,verified_by,wall; implement=already_done_evidence,brief_files,contract,cost_split,diff_stat,duration_s,exit,final_reply,impacted_tests,iteration_ids,model,product_run,proof_author,session_id,session_resume,spec_conflict_reason,summary_tail,tests_reverted,thin; brief=c52c47d8a5c114c8" # Later releases added the asked key on both routes and moved the thin brief. RELEASE A: the thin brief adds the run-the-product line, so only its hash moved (was dd2e11f07cb224ae on d4de2714f); key sets and stage order are unchanged
BS_PROSE_PIN="stages=intake,{plan,wall},implement,verify,commit,seal; receipt=adapter,asked,base_sha,checker_roles,checks,context,cost,cost_preview,diff_sha256,drift,events_sha256,evidence,head_sha,held_by,isolation,issue_acceptance,issue_acceptance_check,issue_acceptance_judge,issue_acceptance_source,issue_preflight,label_definition_version,log_seal,loki_version,merge_check,model,model_policy,model_source,model_used,not_applicable,not_proven,proof,provider,ran_under,reading,receipt_sha256,repo,resumed,run_id,schema,seeded_corpus,self_review,task,time,toolchain,tree,verdict,verification,verified_by,wall; implement=already_done_evidence,brief_files,context_pack,cost_split,coverage_resume,diff_stat,duration_s,exit,final_reply,impacted_tests,iteration_ids,model,product_run,proof_author,self_review,session_id,session_resume,spec_conflict_reason,summary_tail,tests_reverted; brief=4bad3b13b786e666"
[ "$BS_THIN" = "$BS_THIN_PIN" ] && ok "BARE-SESSION D9 stage pin (thin route, issue with its own list): stage order, receipt and implement key sets equal d4de2714f's, and the implement brief its RELEASE A hash" || bad "BARE-SESSION D9 stage pin (thin route) differs from d4de2714f: $BS_THIN"
[ "$BS_PROSE" = "$BS_PROSE_PIN" ] && ok "BARE-SESSION D9 stage pin (full route, prose issue): stage order, receipt and implement key sets and the implement brief equal d4de2714f's" || bad "BARE-SESSION D9 stage pin (full route) differs from d4de2714f: $BS_PROSE"

hk_leg hk-haiku -- --session-model haiku; HK1="$HKSPLIT/$HKEP"
hk_leg hk-sonnet -- --session-model sonnet; HK2="$HKSPLIT/$HKEP"
HK_KNOB=1 hk_leg hk-haiku-forced -- --session-model haiku; HK3="$HKSPLIT/$HKEP"
HK_KNOB=0 hk_leg hk-haiku-split -- --session-model haiku; HK4="$HKSPLIT/$HKEP"
echo "    model scope e2e: haiku pin $HK1, sonnet pin $HK2, haiku pin with =1 $HK3, haiku pin with =0 $HK4 (split/epic records)"
[ "$HK1" = "no/0" ] && ok "whole-first model scope e2e: --session-model haiku runs the epic whole (no split, no epic record)" || bad "whole-first: --session-model haiku gave split/epic $HK1 (want no/0)"
[ "$HK4" = "yes/1" ] && ok "whole-first model scope e2e: LOKI_ISSUE_WHOLE_FIRST=0 on Haiku splits the epic (one epic record)" || bad "whole-first: =0 on Haiku gave split/epic $HK4 (want yes/1)"
[ "$HK2" = "no/0" ] && ok "whole-first model scope e2e: --session-model sonnet runs the epic whole" || bad "whole-first: --session-model sonnet gave split/epic $HK2 (want no/0)"
[ "$HK3" = "no/0" ] && ok "whole-first model scope e2e: LOKI_ISSUE_WHOLE_FIRST=1 runs the epic whole on Haiku" || bad "whole-first: =1 on Haiku gave split/epic $HK3 (want no/0)"

# --- candidate 1: an issue run on claude gets its own rules constant, the prove-by-running block, the take-the-time and deliver-each lines, no time sentence,
# and the small environment card; a text goal and LOKI_E10_PROVE_BY_RUNNING=0 keep today's brief (opencode gets the issue brief too since 9b9eab27ee). Prompts are what the stub session received.
# The card names a server only when its programs are not already on PATH, so these runs get a PATH of their own: this machine's, without any directory that
# holds a postgres program (fixtures/setup-ubuntu.sh puts /usr/lib/postgresql/*/bin first). Else the card rows fail, and the rows that expect no card prove nothing.
C1_SYS_PATH="$(set -f; IFS=:; for d in $PATH; do [ -e "$d/initdb" ] || [ -e "$d/pg_ctl" ] || [ -e "$d/postgres" ] || printf '%s:' "$d"; done)"; C1_SYS_PATH="${C1_SYS_PATH%:}"
c1_run() { # c1_run <name> <repo setup: none|pg> <start args...> -- [VAR=value...]: one stub run; sets C1P (implement prompt), C1PATH (implement PATH), C1PLANPATH, C1RUN
    local name="$1" setup="$2" d="$T/c1-$1"; shift 2; local args=(); while [ "$1" != "--" ]; do args+=("$1"); shift; done; shift
    make_repo "$d" 0
    if [ "$setup" = pg ]; then printf '{ "name": "svc", "dependencies": { "pg": "^8.11.0" } }\n' > "$d/package.json"; git -C "$d" add package.json; git -C "$d" commit -q -m "pg dependency"; fi
    rm -f "$d.prompt".* "$d.path" "$d.env"
    run_loki_env "$d" "$d.stub.log" E2E_STUB_MODE=done E2E_STUB_PROMPT_LOG="$d.prompt" E2E_STUB_PATH_LOG="$d.path" E2E_STUB_ENV_LOG="$d.env" LOKI_E10_ENV_CARD_ROOTS="$T/fake-opt" PATH="$T/bin:$FIX/bin:$C1_SYS_PATH" "$@" -- "${args[@]}"
    C1ENV="$(sed -n 's/^implement //p' "$d.env" 2>/dev/null)"; C1ENV="${C1ENV%%$'\n'*}"; C1PLANENV="$(sed -n 's/^plan //p' "$d.env" 2>/dev/null)"; C1PLANENV="${C1PLANENV%%$'\n'*}"
    C1P="$(cat "$d.prompt.implement0" 2>/dev/null)"; C1PATH="$(sed -n 's/^implement //p' "$d.path" 2>/dev/null | head -1)"; C1PLANPATH="$(sed -n 's/^plan //p' "$d.path" 2>/dev/null | head -1)"
    C1RUN="$(dirname "$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")"
}
mkdir -p "$T/fake-opt/postgresql@14/bin" "$T/fake-opt/postgresql@15/bin" "$T/fake-opt/redis/bin"
for b in initdb pg_ctl postgres; do printf '#!/bin/sh\nexit 0\n' > "$T/fake-opt/postgresql@15/bin/$b"; chmod +x "$T/fake-opt/postgresql@15/bin/$b"; done
printf '#!/bin/sh\nexit 0\n' > "$T/fake-opt/postgresql@14/bin/pg_ctl"; chmod +x "$T/fake-opt/postgresql@14/bin/pg_ctl"
printf '#!/bin/sh\nexit 0\n' > "$T/fake-opt/redis/bin/redis-server"; chmod +x "$T/fake-opt/redis/bin/redis-server"
c1_run issue-pg pg start acme/search#24 --no-pr --max-cost 5 --
ISSUE_P="$C1P" ISSUE_PATH="$C1PATH" ISSUE_PLANPATH="$C1PLANPATH" ISSUE_RUN="$C1RUN"
c1_has() { grep -qF -- "$2" <<< "$1"; }
CARD_LINE="Available on this machine: postgres 15 (initdb, pg_ctl, postgres) in $T/fake-opt/postgresql@15/bin. Their directories are on your PATH."
c1_has "$ISSUE_P" "- You may start this repository's own services and throwaway dependencies to exercise your change. Bind anything you start to 127.0.0.1 or a unix socket, never to all interfaces. Create data directories, sockets and scratch files under \$TMPDIR. Leave what you started running; Loki stops it after the session. Never stop or signal a process you did not start. Use only a database, cache or server you started yourself under \$TMPDIR; never connect to one named in the repository's env files or in your environment, and never apply migrations to it." \
    && ! c1_has "$ISSUE_P" "Stop every process you started" && ! c1_has "$ISSUE_P" "stop each one by that id" \
    && ! c1_has "$ISSUE_P" "- Never leave a long-lived server running." && ! c1_has "$ISSUE_P" "- Never kill processes." \
    && c1_has "$ISSUE_P" "or LOKI_UNFINISHED: <what is left> when something the issue requires is not delivered. An item the issue marks optional is not required: do it or skip it, say which in your reply, and still finish with LOKI_DONE. Use LOKI_SPEC_CONFLICT only when a test in the repository contradicts the task." \
    && c1_has "$ISSUE_P" "- Run the impacted tests named below" \
    && ok "candidate 1: the issue run's rules allow starting the repository's own services (loopback or a unix socket, data under \$TMPDIR, left for Loki to stop), drop the two old process rules, keep the targeted-tests rule and add the LOKI_UNFINISHED ending" \
    || bad "candidate 1: issue-run rules wrong (prompt $(wc -c <<< "$ISSUE_P") bytes)"
c1_has "$ISSUE_P" "Never use a fixed port number: pick a port you have just checked is free, or a unix socket inside your temporary directory" \
    && c1_has "$ISSUE_P" "You may say something cannot be run only after you have tried: list each command you tried to find or start it and what it printed. A missing program on PATH is not enough; look where this machine installs it." \
    && ! c1_has "$ISSUE_P" "If something cannot be run here, say what and why." && ! c1_has "$ISSUE_P" "For this proof the process rules above read as" \
    && c1_has "$ISSUE_P" "take the time the work needs and finish every item the issue asks for" \
    && c1_has "$ISSUE_P" "This issue lists several things to deliver. Deliver each one. If a required one is left undone, finish with LOKI_UNFINISHED and say which. An item the issue marks optional may be skipped: say so and finish with LOKI_DONE." \
    && ! c1_has "$ISSUE_P" "Time budget: about" \
    && ok "candidate 1: the issue brief has the port rule, the tried-first rule, the take-the-time and deliver-each lines, no reconciling sentences and no time-budget sentence" \
    || bad "candidate 1: issue-run block lines wrong"
c1_has "$ISSUE_P" "$CARD_LINE" && [ "${ISSUE_PATH##*:}" = "$T/fake-opt/postgresql@15/bin" ] && ! c1_has "$ISSUE_PLANPATH" "$T/fake-opt" && [ -f "$ISSUE_RUN/env-card.json" ] && grep -q '"type":"env.card"' "$ISSUE_RUN/events.jsonl" \
    && ok "candidate 1 card: a repo needing postgres with a keg off PATH gets the newest keg's line in the brief and its bin appended (not prepended) to the implement session's PATH only; env-card.json and one event" \
    || bad "candidate 1 card: line $(grep -c 'Available on this machine' <<< "$ISSUE_P"), implement PATH tail '${ISSUE_PATH##*:}', plan PATH free of the keg: $(c1_has "$ISSUE_PLANPATH" "$T/fake-opt" && echo no || echo yes)"
c1_run issue-ownlist none start acme/search#24 --no-pr --max-cost 5 -- # PFSTUB plain-first: a large issue with its own acceptance list starts no plan session
PFV="$(python3 -I -c 'import json,sys
for l in open(sys.argv[1]):
    e = json.loads(l)
    if e.get("type") == "variant" and e.get("stage") is None: print(e["data"].get("plan_skipped"), e["data"].get("size")); break' "$C1RUN/events.jsonl" 2>/dev/null)"
[ "$PFV" = "True large" ] && [ -z "$(ls "$T"/c1-issue-ownlist.prompt.plan* 2>/dev/null)" ] && [ -n "$C1P" ] \
    && ok "plain-first stub: a large issue with its own acceptance list emits variant plan_skipped true and starts no plan session" || bad "plain-first stub: variant '$PFV', plan prompts: $(ls "$T"/c1-issue-ownlist.prompt.plan* 2>/dev/null | wc -l)"
c1_run issue-none none start acme/search#24 --no-pr --max-cost 5 --
c1_has "$C1P" "This issue lists several things to deliver." && ! c1_has "$C1P" "Available on this machine" && ! c1_has "$C1PATH" "$T/fake-opt" \
    && ok "candidate 1 card: an issue run on a repo that needs no service gets no card line and an unchanged PATH" || bad "candidate 1 card: repo needing nothing got a card or a PATH change"
c1_run text-pg pg "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0 LOKI_E10_DEFAULT_BUDGETS=1 # the time sentence exists only under a time limit (NO-DEFAULT-BUDGET); the knob restores today's limit
c1_has "$C1P" "- Never kill processes." && c1_has "$C1P" "Time budget: about" && ! c1_has "$C1P" "LOKI_UNFINISHED" && ! c1_has "$C1P" "prove the change works by running it" && ! c1_has "$C1P" "Available on this machine" && [ -n "$C1PATH" ] && ! c1_has "$C1PATH" "$T/fake-opt" \
    && ok "candidate 1: a text goal keeps today's rules, finish line and time sentence, gets no block and no card, and no keg directory reaches its PATH" \
    || bad "candidate 1: the text goal changed: old rule $(grep -c 'Never kill processes' <<< "$C1P"), time $(grep -c 'Time budget' <<< "$C1P"), UNFINISHED $(grep -c LOKI_UNFINISHED <<< "$C1P"), block $(grep -c 'prove the change works' <<< "$C1P"), card $(grep -c 'Available on this' <<< "$C1P"), keg on PATH $(grep -c fake-opt <<< "$C1PATH"), PATH set $([ -n "$C1PATH" ] && echo yes || echo no)"
c1_run issue-off pg start acme/search#24 --no-pr --max-cost 5 -- LOKI_E10_PROVE_BY_RUNNING=0 LOKI_E10_DEFAULT_BUDGETS=1 # time sentence needs a time limit (NO-DEFAULT-BUDGET)
c1_has "$C1P" "- Never kill processes." && c1_has "$C1P" "Time budget: about" && ! c1_has "$C1P" "LOKI_UNFINISHED" && ! c1_has "$C1P" "Available on this machine" && ! c1_has "$C1PATH" "$T/fake-opt" \
    && ok "candidate 1: LOKI_E10_PROVE_BY_RUNNING=0 restores today's issue-run rules, time sentence and PATH, with no block and no card" || bad "candidate 1: the opt-out left a candidate-1 change"
c1_run issue-cardoff pg start acme/search#24 --no-pr --max-cost 5 -- LOKI_E10_ENV_CARD=0
c1_has "$C1P" "This issue lists several things to deliver." && ! c1_has "$C1P" "Available on this machine" && ! c1_has "$C1PATH" "$T/fake-opt" \
    && ok "candidate 1 card: LOKI_E10_ENV_CARD=0 turns off only the card" || bad "candidate 1 card: LOKI_E10_ENV_CARD=0 did not turn the card off"
# The path a real user hits most: the session cannot do an item, writes LOKI_UNFINISHED, is resumed once, changes nothing. One PR, NOT PROVEN, the diff committed,
# and the session's own what-is-left text on the receipt and in the PR body. The pushed branch is the run's own.
UF="$T/c1-unfinished"; make_repo "$UF" 0; git init -q --bare "$UF-origin.git"; git -C "$UF" remote add origin "$UF-origin.git"; git -C "$UF" push -q origin main
run_loki_env "$UF" "$UF.stub.log" E2E_STUB_MODE=done E2E_STUB_NOFINISH=unfinished -- start acme/search#24 --max-cost 5
UFRUN="$(dirname "$(ls "$UF"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")"
UFPR="$(grep -cE '^PR: +local:///.+#loki/' <<< "$OUT")"
UFNP="$(python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1])).get("not_proven") or []))' "$UFRUN/receipt.json" 2>/dev/null)"
UFBODY="$(cat "$UFRUN/pr-body.md" 2>/dev/null)"
[ "$UFPR" = 1 ] && grep -Eq '^Outcome: +NOT PROVEN' <<< "$OUT" && grep -qF "LOKI_UNFINISHED: the docs for multiply are not written" <<< "$UFNP" && grep -qF "LOKI_UNFINISHED: the docs for multiply are not written" <<< "$UFBODY" \
    && [ -n "$(git --git-dir="$UF-origin.git" log --format=%H --branches='loki/e10-*' --not main 2>/dev/null)" ] \
    && ok "candidate 1: an issue run whose session stays LOKI_UNFINISHED with an unchanged tree seals NOT_PROVEN with one PR, the diff pushed, and its what-is-left text in the receipt and the PR body" \
    || { bad "candidate 1 LOKI_UNFINISHED issue run: PR lines $UFPR, outcome $(grep '^Outcome:' <<< "$OUT"), receipt line $(grep -c LOKI_UNFINISHED <<< "$UFNP"), PR body line $(grep -c LOKI_UNFINISHED <<< "$UFBODY")"; tail -8 <<< "$OUT" | sed 's/^/    | /'; }
C1U="$(ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
const st = await import(process.env.ROOT + "/loki-ts/src/util/stack_tools.ts"), c = await import(process.env.ROOT + "/loki-ts/src/e10ext/context.ts");
const evs = [], ctx = (repoDir) => ({ repoDir, runDir: process.env.T + "/c1-unit-run", emit: (t) => evs.push(t) });
const env = { PATH: "/usr/bin:/bin", LOKI_E10_ENV_CARD_ROOTS: process.env.T + "/fake-opt" };
const errCard = st.envCard(ctx(process.env.T + "/no-such-repo"), env);
const onPath = st.detectServiceBinaries(["redis"], { PATH: process.env.T + "/fake-opt/redis/bin" }, [process.env.T + "/fake-opt"]);
console.log([errCard === null, onPath.length === 1 && onPath[0].on_path === true && st.envCardLine(onPath) === null, c.proveByRunningBlock("opencode", "issue") !== "" && c.proveByRunningBlock("opencode", "issue") === c.proveByRunningBlock("claude", "issue"), c.proveByRunningBlock("claude", "text") === "", c.fixedRules({}, false) === c.FIXED_RULES].join(" "));
' 2>&1)"
[ "$C1U" = "true true true true true" ] && ok "candidate 1 unit: a detection error gives no card and never throws; a service already on PATH adds no line; opencode gets the same issue block as claude (9b9eab27ee) and a text goal off the work road gets none; non-issue rules are today's constant" || bad "candidate 1 unit gave: $C1U"
# --- NO PLAN SESSION: planStage.run on a fake context. An issue in prose and one with its own list are skipped with their reasons, the list is still shown as the
# card, and a large issue is planned. With no plan the lines a prose issue is judged on fall to its title line (labelAsks source "title"), where a plan output
# gives "plan"; the docs say so. Plant: plan.ts: drop `ownList ||` from skip (the list row reads the size reason).
PLB="$(ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, T = process.env.T, fs = await import("node:fs"), { execSync } = await import("node:child_process");
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k]; process.env.LOKI_JUDGE = "off"; // this unit reads the rule-only plan record; a judge call off the CLI invoker would run the SDK binary
const pl = await import(R + "/loki-ts/src/engine10/stages/plan.ts"), pr = await import(R + "/loki-ts/src/engine10/proof_rerun.ts");
const errs = []; process.stderr.write = (s) => { errs.push(String(s)); return true; };
const run = async (name, intake) => {
  const d = `${T}/plb-${name}`; fs.mkdirSync(`${d}/.loki/runs/r`, { recursive: true }); execSync("git init -q", { cwd: d });
  const ctx = { provider: "claude", repoDir: d, runDir: `${d}/.loki/runs/r`, outputs: () => ({ intake }), emit: () => {}, tests: { impacted: () => [] }, sessions: { run: async () => { throw new Error("no session may start"); } } };
  const before = errs.length; let r; try { r = await pl.planStage.run(ctx, new AbortController().signal); } catch (e) { return String(e?.message ?? e).includes("no session may start") ? "planned" : `error:${String(e?.message ?? e).slice(0, 80)}`; }
  return `${r.status}:${r.reason}:${(() => { const t = errs.slice(before).join(""); return t.includes("1 thing to prove, from the issue (list: loki status)") && !t.includes("Acceptance: multiply(2, 3) returns 6"); })()}`;
};
const prose = { source: "issue", task: "Add multiply(a, b) to calc.ts\n\nIt should sit beside add()." }, listed = { ...prose, issue_acceptance: ["multiply(2, 3) returns 6"] };
const large = { source: "issue", task: process.env.EPIC_TITLE + "\n\n" + process.env.EPIC_BODY }; // sizes large by structure, so a full run plans it
const out = [await run("prose", prose), await run("list", listed), await run("large", large)];
out.push(pr.labelAsks("claude", prose, undefined, T).source, pr.labelAsks("claude", prose, { intent_card: ["Intent: add multiply", "Acceptance: multiply is exported"] }, T).source);
console.log(out.join("|"));
' 2>&1)"
[ "$PLB" = "skipped:normal task: implementer plans:false|skipped:the issue has its own acceptance list: the implementer plans:true|planned|title|plan" ] \
    && ok "no plan session: a prose issue and one with its own list (shown as one line with its count; the lines are in loki status) skip the plan with their reasons, a large issue is planned, and with no plan a prose issue is judged on its title line where a plan's acceptance lines would be used" \
    || bad "no plan session gave: $PLB"
# --- ONE SIZE: planStage.run on a fake context with a stubbed understand answer. The size the call reads is the run's size in both directions, and the variant event
# says who decided: a free-text task the rule sizes normal that the call reads as large is planned as large; an epic the rule sizes large by structure that
# the call reads as small runs small, with no plan session. With the judge off the rule decides.
# Plants: sizing.ts effectiveSize keeps the rule when the judged size is smaller (the down row reads planned:large); effectiveSize returns the rule always (both).
JUP="$(ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, T = process.env.T, fs = await import("node:fs"), { execSync } = await import("node:child_process");
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k]; process.env.LOKI_INTENT_CARD = "0"; // no card on stderr: this leg reads stdout
const pl = await import(R + "/loki-ts/src/engine10/stages/plan.ts"), sz = await import(R + "/loki-ts/src/engine10/sizing.ts"), oc = await import(R + "/loki-ts/src/features/opus_consult.ts");
let size = null; oc.__setJudgeCallForTests(async () => ({ text: JSON.stringify({ size, title: "Redesign and chat", acceptance: [{ line: "every page uses the shared layout", source: "stated" }], assumptions: [], contradictions: [], questions: [], not_here: null }), usd: 0, outcome: "ok" }));
const run = async (name, task, judged) => {
  const d = T + "/jup-" + name, rd = d + "/.loki/runs/r"; fs.mkdirSync(rd, { recursive: true }); execSync("git init -q", { cwd: d });
  fs.writeFileSync(d + "/repomap.json", JSON.stringify({ files: ["src/app.ts", "src/app.test.ts"], entries: [], truncated: false }));
  if (judged) { process.env.LOKI_JUDGE = "on"; size = judged; } else process.env.LOKI_JUDGE = "off";
  const evs = [], intake = { source: "text", task, repomap_ref: d + "/repomap.json", testmap: { runners: ["bun"], tests: [] } };
  const ctx = { provider: "claude", repoDir: d, runDir: rd, baseSha: "", outputs: () => ({ intake }), emit: (t, _s, data) => { if (t === "variant") evs.push(data); }, tests: { impacted: () => [] }, sessions: { run: async () => { throw new Error("no session may start"); } } };
  let st; try { const r = await pl.planStage.run(ctx, new AbortController().signal); st = r.status; } catch (e) { st = String(e?.message ?? e).includes("no session may start") ? "planned" : "error:" + String(e?.message ?? e).slice(0, 80); }
  const v = evs[0] ?? {}; return [st, v.size, v.plan_skipped, v.size_by, (v.reasons ?? []).some((x) => x === "the understand call read the request as " + v.size)].join(":");
};
const text = "Redesign the whole user interface of this application so every page follows one consistent modern design with a shared layout, navigation, typography and colour scheme, and add an AI chat assistant that can talk to several model providers and carry out every action the backend offers on behalf of the signed-in user, asking before anything destructive. Keep the existing behaviour working while both of these land, and make the assistant easy to switch between providers from a settings page.";
const epic = process.env.EPIC_TITLE + "\n\n" + process.env.EPIC_BODY;
console.log([await run("none", text, null),
  await run("up", text, "large"),
  await run("small", text, "small"),
  await run("down", epic, "small")].join("|"));
' 2>&1 | grep -v '^Loki reads this as ')" # the up row says the split sentence on stdout first
[ "$JUP" = "skipped:normal:true:rule:false|planned:large:false:model:true|skipped:small:true:model:true|skipped:small:true:model:true" ] \
    && ok "one size: the understand call's size is the run's, larger or smaller than the rule's, and the record says the model decided; with the judge off the rule does" \
    || bad "one size gave: $JUP"
# --- RELEASE B promise list, RELEASE A form: the understand call writes it. A run with no acceptance list of its own gets one before implement: planStage.run on
# the skip path with a stubbed understand answer records only the stated lines as the promise (unclassified: the call tags source, not check) and says so in the
# skip reason, with the implied and added lines kept beside them; an issue with its own list gets no promise (its list stands); judge off records why. Rewritten:
# the plan card row pinned promiseFor's card input, which release A deletes (the plan session no longer writes the promise).
# Plants: (B-E1) plan.ts understandFor: drop "own.length ? [] :" from stated (the issue row reads a promise); (B-E3) plan.ts skip: drop "data: pm" for
# data: {} (the skip row reads none); (B-E4) plan.ts: promise from every acceptance line instead of the stated ones (the skip row reads 3 lines).
PRM="$(ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, T = process.env.T, fs = await import("node:fs"), { execSync } = await import("node:child_process"), j = JSON.stringify;
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k]; process.env.LOKI_JUDGE = "on"; process.env.LOKI_INTENT_CARD = "0";
const pl = await import(R + "/loki-ts/src/engine10/stages/plan.ts"), oc = await import(R + "/loki-ts/src/features/opus_consult.ts");
oc.__setJudgeCallForTests(async () => ({ text: "Read.\n" + j({ size: "small", title: "Settings page", acceptance: [{ line: "The settings page lists every provider", source: "stated" }, { line: "Existing tests pass", source: "implied", from: "AGENTS.md" }, { line: "A test covers the list", source: "added" }], assumptions: [], contradictions: [], questions: [], not_here: null }), usd: 0, outcome: "ok" }));
const run = async (n, intake0) => { const d = T + "/prm-" + n, rd = d + "/.loki/runs/r"; fs.mkdirSync(rd, { recursive: true }); execSync("git init -q", { cwd: d }); fs.writeFileSync(d + "/repomap.json", j({ files: ["src/app.ts"], entries: [], truncated: false }));
  const intake = { task: "Add a settings page that lists the AI providers.", repomap_ref: d + "/repomap.json", testmap: { runners: ["bun"], tests: [] }, ...intake0 };
  const ctx = { provider: "claude", repoDir: d, runDir: rd, baseSha: "", outputs: () => ({ intake }), emit: () => {}, tests: { impacted: () => [] }, sessions: { run: async () => { throw new Error("no session may start"); } } };
  return pl.planStage.run(ctx, new AbortController().signal); };
const r = await run("skip", { source: "text" }), p = r.data.promise, issue = await run("issue", { source: "issue", issue_acceptance: ["z"] });
process.env.LOKI_JUDGE = "off"; const off = await run("off", { source: "text" });
console.log([r.status, r.reason, p ? p.source + ":" + p.lines.map((l) => l.check + "=" + l.line).join(",") : "none", (r.data.understand_shown ?? []).map((l) => l.source).join(","), j(issue.data.promise ?? null), off.data.promise_none].join("|"));
' 2>&1)"
[ "$PRM" = "skipped|small task: implementer plans; 1 promised line written before the build|judge:unclassified=The settings page lists every provider|implied,added|null|LOKI_JUDGE is off, so no model wrote the list" ] \
    && ok "Release B promise list: a skipped plan records the understand call's stated lines as the promise and says so; implied and added lines sit beside them; an issue's own list stands; judge off records why" \
    || bad "Release B promise list gave: $PRM"
# --- RELEASE B2 (written, not run): the promise list is the run's lines on every road. fallbackLines returns promise.json's lines first (a line written as
# not checkable keeps its mark, so it reads not checked and holds the run), labelAsks hands them to the proof loop and seal, the title line is used only
# when no list exists, and every text task takes the work road on every provider (9b9eab27ee) except under the opt-outs (RELEASE A: a large spec too).
# Plants: (B2-1) fallbackLines skips promiseLines (the first row reads source title); (B2-2) workRoad keeps the 600-character gate (the road row starts false);
# (B2-3) promiseLines drops the not-checkable mark (the second line lacks it).
B2L="$(ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const R = process.env.ROOT, T = process.env.T, fs = await import("node:fs"), pr = await import(R + "/loki-ts/src/engine10/proof_rerun.ts"), sv = await import(R + "/loki-ts/src/engine10/supervisor.ts"), j = JSON.stringify;
const d = T + "/b2l"; fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(d + "/promise.json", j({ source: "judge", lines: [{ line: "GET /api/providers lists every provider", check: "test" }, { line: "The settings page feels coherent", check: "none" }] }));
const intake = { source: "text", task: "Add a providers settings page\nand make it nice" }, la = pr.labelAsks("claude", intake, undefined, d, { LOKI_E10_RUN_DIR: d, LOKI_E10_WORK_ROAD: "1" });
const o = { spec: false, sealPatch: false, provider: "claude" };
console.log([la.source, la.asks.join(" / "), pr.fallbackLines(undefined, intake, { LOKI_E10_RUN_DIR: d + "/none" }).source,
  [sv.workRoad("fix the typo in README", o, {}), sv.workRoad("x", { ...o, provider: "opencode" }, {}), sv.workRoad("x", o, { LOKI_E10_ONE_ROAD: "0" }), sv.workRoad(process.env.EPIC_TITLE + "\n\n" + process.env.EPIC_BODY, o, {})].join(",")].join("|"));
' 2>&1)"
[ "$B2L" = "promise|GET /api/providers lists every provider / The settings page feels coherent (not checkable as written)|title|true,true,false,true" ] \
    && ok "Release B2: the promise list is the run's lines (the not-checkable one marked), the title line only when no list exists; a short prose task, the same on another provider (9b9eab27ee) and (RELEASE A) a large spec take the work road, the opt-out does not" \
    || bad "Release B2 lines gave: $B2L"
# --- RELEASE A ASK ONCE (part 2): the five legs the plan asks for, four of them here on the stubbed judge (no model call; ASK5 is a stub run in
# engine10-e2e-stub.sh). ASK1 a vague one-line goal shows its assumption (brief, pull request) and takes the thin route on its stated line; ASK2 an attended
# question (numbered choices, a wait with no timeout, the person's pick recorded as answered); ASK3 an unattended default (ruling 5: seal.ts runPickedChoice
# called on the lines the stage produced, an invented quote holds the label, a quote from the request does not); ASK4 a blocked run (the held pull request
# head) resumed by loki answer (the plan stage dropped, the understand call run again over the answered task). Plants: util/run_summary.ts assumedSection lists no
# plain assumption (ASK1 red); intent_card.ts workerAsk returns null (ASK2 red); confirmedBasis returns task_preferred for any quote (ASK3 red);
# stateHead ignores held (ASK4 red). ASK6 (part 3): clockHold hold() not pausing its timers, plan.ts held() bypassing ctx.holdClock, or worker_proc.ts
# due() ignoring heldMs (each ASK6 red). ASK9: plan.ts ignoring q.blocks when the question has a default (ASK9 red). ASK7: run_status.ts reading only plan stage.completed, or pr.ts passing only outputs.plan (each ASK7 red).
mkdir -p "$T/ask-once"
cat > "$T/ask-once.ts" <<'ASKTS'
// RELEASE A part 2: the five ask-once and assumption legs, run against loki-ts/src with a stubbed judge (no model call).
const R = process.env.ROOT!, W = process.env.W!;
const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import("node:fs"), { join } = await import("node:path");
const pl = await import(R + "/loki-ts/src/engine10/stages/plan.ts"), ic = await import(R + "/loki-ts/src/util/intent_card.ts"), oc = await import(R + "/loki-ts/src/features/opus_consult.ts");
const pr = await import(R + "/loki-ts/src/engine10/stages/pr.ts"), se = await import(R + "/loki-ts/src/engine10/stages/seal.ts"), cr = await import(R + "/loki-ts/src/util/conflict_resume.ts"), rsm = await import(R + "/loki-ts/src/util/run_summary.ts"); // What I assumed moved to util/run_summary.ts (one rendering for the PR, the terminal and HANDOFF.md)
const cx = await import(R + "/loki-ts/src/e10ext/context.ts"), im = await import(R + "/loki-ts/src/engine10/stages/implement.ts"), sa = await import(R + "/loki-ts/src/features/spec_ambiguity.ts");
const res = (name: string, ok: boolean, got: unknown = "") => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)}`}`);
process.env["LOKI_JUDGE"] = "on"; delete process.env["LOKI_INTENT_TTY"]; delete process.env["LOKI_E10_ASSUME"]; delete process.env["LOKI_CONFIRM"]; process.env["LOKI_INTENT_CARD"] = "0";
let calls = 0, reply: unknown = null;
oc.__setJudgeCallForTests(async () => { calls++; return { text: JSON.stringify(reply), usd: 0.01, outcome: "ok" }; });
const events: { type: string; data: Record<string, unknown> }[] = [];
const mk = (n: string) => { const x = join(W, `ask-${n}`); mkdirSync(x, { recursive: true }); events.length = 0; return { runDir: x, repoDir: x, baseSha: "", emit: (type: string, _st: unknown, data: Record<string, unknown>) => { events.push({ type, data }); } }; };
// The supervisor's side of an attended question in these legs: wait for the worker's intent_question event and answer that question set by its ask_id (the
// worker reads only answers carrying the id it emitted). A leg whose question never goes out answers nothing and fails on its own assertions.
const answerAsk = (runDir: string, answers: (number | null)[], nth = 1, afterMs = 0) => { const t = Date.now(), poll = setInterval(() => { const asks = events.filter((e) => e.type === "variant" && e.data["intent_question"] === true); if (asks.length >= nth && Date.now() - t >= afterMs) { clearInterval(poll); writeFileSync(join(runDir, ic.INTENT_ANSWER_FILE), JSON.stringify({ ask_id: asks[nth - 1]!.data["ask_id"], answers })); } else if (Date.now() - t > 8000) clearInterval(poll); }, 20); };
const within = <T,>(p: Promise<T>, ms = 8000): Promise<T | "timeout"> => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
const base = { size: "small", title: "Dark mode", acceptance: [{ line: "the app has a dark mode", source: "stated", from: "" }], contradictions: [], not_here: null };
const q = (o: Record<string, unknown>) => ({ question: "Should \"expired\" sessions\nbe deleted, or kept and marked expired?", choices: ["Delete them", "Keep them and mark them expired"], default: "Delete them", blocks: false, default_reason: "", ...o });

// Leg 1: a vague one-line goal shows its assumption: in the brief's decisions block, in the PR's What I assumed section, never holding the label; the goal
// gets the thin route (the stated line counts, a title stand-in would not).
{ reply = { ...base, assumptions: [{ assumption: "dark mode follows the system setting", evidence: "none" }], questions: [] };
  const ctx = mk("vague"), task = "add dark mode", intake = { source: "text", task } as Record<string, unknown>;
  const r = await pl.understandFor(ctx, intake, task, null, null), a = ic.understoodAssumptions(intake, r.data) ?? [];
  const brief = sa.assumptionsBlock(a).join("\n"), sec = rsm.assumedSection(a, r.data["understand"] as never, 'loki start "<the same task>"');
  const lines = im.statedLineCount(intake, undefined, { LOKI_E10_RUN_DIR: ctx.runDir }), titleOnly = im.statedLineCount(intake, undefined, { LOKI_E10_RUN_DIR: join(W, "none") });
  res("ASK1 vague goal: the assumption reaches the brief and the PR section, holds no label, and the stated line puts the goal on the thin route",
    a.length === 1 && brief.includes("dark mode follows the system setting") && sec.startsWith(rsm.ASSUMED_HEAD + "\n") && sec.includes("dark mode follows the system setting. Why: the request does not say, and nothing in the code settled it. Nothing checked this choice, so compare it with what you meant.")
    && !se.runPickedChoice(a[0]!) && lines === 1 && titleOnly === 0 && cx.thinRoute("claude", "text", lines, null, "sonnet", { LOKI_E10_WORK_ROAD: "1" }) && !cx.thinRoute("claude", "text", titleOnly, null, "sonnet", { LOKI_E10_WORK_ROAD: "1" }) && !cx.thinRoute("claude", "text", lines, null, "haiku", { LOKI_E10_WORK_ROAD: "1" }),
    { a, sec, lines, titleOnly });
}
// Leg 16: a stated line past the line limit, in a reading with no brief, gets a line no check can meet for its end. Plant: plan.ts adds it only with a brief.
{ reply = { ...base, assumptions: [], questions: [], acceptance: [{ line: "the export keeps " + "every column, ".repeat(25) + "and TAILWORD", source: "stated", from: "" }] };
  const ctx = mk("long-line"); await pl.understandFor(ctx, { source: "text" }, "fix the export", null, null);
  const f = join(ctx.runDir, "promise.json"), lines = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")).lines as { line: string; check: string }[]) : [];
  res("ASK16 long stated line, no brief: its end is held as a line with no check", lines.some((l) => l.check === "none" && l.line.includes("TAILWORD")), lines);
}
// Leg 2: an attended question: the worker emits the numbered choices and waits; the person's pick (choice 2, not the default) is recorded as answered and
// does not hold the label.
{ reply = { ...base, assumptions: [], questions: [q({ default_reason: "the request does not say" })] }; process.env["LOKI_INTENT_TTY"] = "1";
  const ctx = mk("attended"); answerAsk(ctx.runDir, [1], 1, 400);
  const t0 = Date.now(), r = await pl.understandFor(ctx, { source: "text" }, "expire old sessions", null, null), waited = Date.now() - t0; delete process.env["LOKI_INTENT_TTY"];
  const d = (r.data["understand_decisions"] as string[] | undefined) ?? [], asked = events.find((e) => e.type === "variant" && e.data["intent_question"] === true)?.data["questions"] as { choices: string[]; default: number | null }[] | undefined;
  const rec = pl.readUnderstand(ctx.runDir);
  res("ASK2 attended: the question goes out with numbered choices and its default, the run waits for the answer, and the person's choice is recorded as answered",
    waited >= 350 && asked?.[0]?.choices.length === 2 && asked?.[0]?.default === 0 && d.length === 1 && d[0]!.includes('-> implement option 2: "Keep them and mark them expired". Evidence (answered)') && !d[0]!.includes("\n")
    && !se.runPickedChoice(d[0]!) && rec?.asked?.attended === true && rec.asked.answers[0]?.by === "person" && r.data["question_blocked"] === undefined, { waited, asked, d, rec: rec?.asked });
}
// Leg 3: unattended defaults (ruling 5): an invented test quote that names the picked option (no such file at the base) is Evidence (none) and holds the label; a quote the request itself carries is task_preferred and
// does not; seal.ts runPickedChoice is called on the lines the stage really produced (a question with quotes and a newline).
{ reply = { ...base, assumptions: [], questions: [q({ default_reason: 'tests/test_purge.py says "delete them once expired"' })] };
  const ctx = mk("unattended"), r = await pl.understandFor(ctx, { source: "text" }, "expire old sessions", null, null), d = (r.data["understand_decisions"] as string[] | undefined) ?? [];
  reply = { ...base, assumptions: [], questions: [q({ default_reason: 'the request says "delete them" for anything expired' })] };
  const ctx2 = mk("unattended-task"), task2 = "expire old sessions: delete them once they expire", r2 = await pl.understandFor(ctx2, { source: "text" }, task2, null, null), d2 = (r2.data["understand_decisions"] as string[] | undefined) ?? [];
  const sec = rsm.assumedSection([...d, ...d2], null, "loki start x");
  res("ASK3 unattended default: an invented quote reads Evidence (none) and holds the label; a quote from the request reads task_preferred and does not; the PR says which",
    d.length === 1 && d[0]!.includes("Evidence (none)") && se.runPickedChoice(d[0]!) && d2.length === 1 && d2[0]!.includes("Evidence (task_preferred)") && !se.runPickedChoice(d2[0]!)
    && sec.includes("Loki took option 1, Delete them") && sec.includes("Nothing Loki could confirm settles this, so the run is not marked VERIFIED until you confirm the choice") && sec.includes("(the request itself says so). That settles it, so it does not keep the run from VERIFIED")
    && JSON.stringify([...d, ...d2].map(se.runPickedChoice)) === "[true,false]" && r.data["question_blocked"] === undefined, { d, d2, sec });
}
// Leg 4: a blocking question unattended stops the run before any session (question_blocked, with the card); the PR leads with the held head; loki answer's
// resume drops the plan stage, the answered task has a new hash, and the understand call runs again on it and goes on.
{ reply = { ...base, assumptions: [], questions: [q({ default: "", default_reason: "", blocks: true })] };
  const ctx = mk("blocked"), task = "expire old sessions", r = await pl.understandFor(ctx, { source: "text" }, task, null, null), before = calls;
  const card = r.data["spec_conflict_question"] as { summary: string; choices: string[] } | undefined;
  const head = pr.stateHead({ verdict: "SPEC_CONFLICT", sealed: true, runId: "e10-x", question: String(r.data["spec_conflict_reason"]), reason: "", next: "", done: [], open: [], card: { summary: card?.summary ?? "", choices: card?.choices ?? [], details: "", source: "model", decidable: true }, held: { kind: "question", spentUsd: 0.01, where: null } });
  const evs = [{ type: "stage.completed", stage: "plan", data: { ...r.data } }, { type: "run.completed", stage: null, data: { verdict: "SPEC_CONFLICT" } }, { type: "run.resumed", stage: null, data: { answered: true, answer: "Keep them and mark them expired", question: card?.summary } }] as never[];
  const kept = cr.effectiveEvents(evs), task2 = cr.answeredTask(task, evs);
  reply = { ...base, assumptions: [], questions: [] };
  const r2 = await pl.understandFor(ctx, { source: "text" }, task2, null, null);
  res("ASK4 blocked and resumed: a blocking question stops before any session with its card; the PR head says no code changed, the choices, the command and the spend; the resume re-asks the understand call over the answered task and goes on",
    r.data["question_blocked"] === true && card?.choices.length === 2 && head.startsWith("## Loki stopped before changing any code and needs one answer\n") && head.includes("1. Delete them") && head.includes("loki answer e10-x --choice <number>") && head.includes("Spent so far: $0.01.")
    && !kept.some((e: { stage?: string }) => e.stage === "plan") && task2 !== task && task2.includes("Keep them and mark them expired") && calls === before + 1 && r2.data["question_blocked"] === undefined && pl.readUnderstand(ctx.runDir)?.task_sha256 !== undefined,
    { r: r.data["question_blocked"], head, calls, before, kept: kept.length });
}
// Leg 6 (part 3): a person's answer time counts against no time cap or stage limit. clockHold stops a live limit timer during the wait and gives it its
// time left afterwards; the plan stage's attended question waits inside ctx.holdClock; the supervisor's backstop waits out the time it spent asking.
{ const ty = await import(R + "/loki-ts/src/engine10/types.ts"), wp = await import(R + "/loki-ts/src/runner/worker_proc.ts");
  let heldMs = 0, firedAt = 0; const h = ty.clockHold((ms: number) => { heldMs = ms; }), t0 = Date.now();
  h.timer(() => { firedAt = Date.now() - t0; }, 150);
  await h.hold(() => new Promise((r) => setTimeout(r, 400))); const firedInWait = firedAt; await new Promise((r) => setTimeout(r, 300));
  reply = { ...base, assumptions: [], questions: [q({ default_reason: "the request does not say" })] }; process.env["LOKI_INTENT_TTY"] = "1";
  let viaHold = 0; const ctx = { ...mk("held"), holdClock: async <T,>(w: () => Promise<T>) => { viaHold++; return w(); } };
  answerAsk(ctx.runDir, [0], 1, 200);
  await pl.understandFor(ctx, { source: "text" }, "expire old sessions", null, null); delete process.env["LOKI_INTENT_TTY"];
  const run = (held: number) => wp.spawnWorker(["sleep", "1"], { PATH: process.env.PATH }, W, 300, 200, () => {}, undefined, () => {}, () => held);
  const kept = await run(1500), cut = await run(0);
  res("ASK6 answer time is not counted: a stage limit stops during the wait and keeps its time left, the attended question waits inside holdClock, and the backstop waits out the asking time",
    firedInWait === 0 && firedAt >= 500 && heldMs >= 380 && viaHold === 1 && kept.killed === false && kept.code === 0 && cut.killed === true, { firedInWait, firedAt, heldMs, viaHold, kept, cut });
}
// Leg 7 (part 3): with no plan session (a small or normal task) the understand card still reaches `loki intent` and the pull request's Intent section,
// both read from the plan stage.skipped event, and an understand failure is shown by `loki intent` and by the PR's What I assumed section.
{ const ev = await import(R + "/loki-ts/src/engine10/events.ts"), rs = await import(R + "/loki-ts/src/commands/run_status.ts");
  const repo = join(W, "intent-repo"), id = "e10-intent-skip", runDir = join(repo, ".loki", "runs", id); mkdirSync(runDir, { recursive: true });
  const card = ["Intent: expire old sessions", "Acceptance: old sessions are removed"], skipped = { reason: "small task", intent_enabled: true, intent_card: card, understand: { outcome: "failed", failure: "the understand call gave no usable answer in 2 tries" } };
  writeFileSync(join(runDir, "events.jsonl"), [ev.makeEvent(id, 0, "stage.completed", "intake", { source: "text" }), ev.makeEvent(id, 1, "stage.skipped", "plan", skipped)].map((e) => JSON.stringify(e)).join("\n") + "\n");
  let shown = ""; const w = process.stdout.write.bind(process.stdout); (process.stdout as { write: unknown }).write = (c: string) => { shown += c; return true; };
  const rc = await rs.runIntentShow(["show", id], { ...process.env, LOKI_E10_REPO_DIR: repo }); (process.stdout as { write: unknown }).write = w;
  const asm = rsm.assumedSection([], skipped.understand, "loki start x");
  const prSrc = readFileSync(R + "/loki-ts/src/engine10/stages/pr.ts", "utf8");
  res("ASK7 skipped plan: loki intent shows the understand card from the stage.skipped event, and an understand failure is shown there and in the PR's What I assumed section (the pull request has no Intent section any more)",
    rc === 0 && shown.includes("Acceptance: old sessions are removed") && shown.includes("understand: failed (the understand call gave no usable answer in 2 tries)")
    && asm.includes("Loki could not read the request as a whole before building") && prSrc.includes('assumedSection(') && prSrc.includes('planEv?.data["understand"]') && !prSrc.includes("intentSection("), { rc, shown, asm });
}
// Leg 8 (part 3): --split asks the understand call before the worker; it gets the repository and test maps from intake's caches (understandMaps), so the
// answer the plan stage reuses saw the test runners and files it would have seen.
{ const { execFileSync } = await import("node:child_process"), repo = join(W, "split-repo"); mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[tool.pytest.ini_options]\n"); writeFileSync(join(repo, "app.py"), "def f():\n    return 1\n"); writeFileSync(join(repo, "tests", "test_app.py"), "from app import f\ndef test_f():\n    assert f() == 1\n");
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
  g("init", "-q"); g("add", "-A"); g("commit", "-qm", "base");
  const mp = pl.understandMaps(repo), ev = pl.understandEvidence({ repoDir: repo }, "make f return 2", undefined, mp.map, mp.tests).blocks.join("\n");
  const runners = ev.slice(ev.indexOf("Test runners found:")).split("\n")[1] ?? "";
  res("ASK8 --split: the understand call made before the worker sees the test runners and the files, from the caches intake fills",
    (mp.tests?.runners ?? []).length > 0 && runners !== "(none detected)" && runners.length > 0 && (mp.map?.files ?? []).includes("app.py"), { runners, files: mp.map?.files, tr: mp.tests?.runners });
}
// Leg 9 (part 3): a blocking question that has a default still stops an unattended run (no one chose it); LOKI_E10_ASSUME=1 takes that default and
// records it as Evidence (none), which holds the label.
{ reply = { ...base, assumptions: [], questions: [q({ blocks: true, default_reason: "" })] };
  const r = await pl.understandFor(mk("blocks-default"), { source: "text" }, "expire old sessions", null, null);
  process.env["LOKI_E10_ASSUME"] = "1"; const r2 = await pl.understandFor(mk("blocks-assume"), { source: "text" }, "expire old sessions", null, null); delete process.env["LOKI_E10_ASSUME"];
  const d2 = (r2.data["understand_decisions"] as string[] | undefined) ?? [];
  res("ASK9 a blocking question with a default stops an unattended run; LOKI_E10_ASSUME=1 takes the default as Evidence (none), which holds the label",
    r.data["question_blocked"] === true && r2.data["question_blocked"] === undefined && d2.length === 1 && d2[0]!.includes("Evidence (none)") && se.runPickedChoice(d2[0]!), { r: r.data["question_blocked"], d2 });
}
// Leg 10 (rel-a-fix1): with LOKI_CONFIRM=1 and one understand question, the consent question is its own question set: the answer to the understand
// question is never read again as the consent answer. Pick 2 then consent yes builds; pick 1 then consent no stops. A stale answer file and an answer with
// another set's id are never read. Plant: workerAsk without a fresh ask_id or without removing the earlier file (ASK10 red: case b proceeds, or case a stops).
{ reply = { ...base, assumptions: [], questions: [q({ default_reason: "the request does not say" })] }; process.env["LOKI_INTENT_TTY"] = "1"; process.env["LOKI_CONFIRM"] = "1";
  const run = async (n: string, pick: number, consent: number) => { const ctx = mk(n); writeFileSync(join(ctx.runDir, ic.INTENT_ANSWER_FILE), JSON.stringify({ ask_id: "stale", answers: [1] })); answerAsk(ctx.runDir, [pick], 1, 100); answerAsk(ctx.runDir, [consent], 2, 100); const r = await within(pl.understandFor(ctx, { source: "text" }, "expire old sessions", null, null)); return { r, asks: events.filter((e) => e.type === "variant" && e.data["intent_question"] === true).map((e) => e.data["ask_id"]) }; };
  const a = await run("confirm-yes", 1, 0), b = await run("confirm-no", 0, 1);
  const ra = a.r === "timeout" ? null : a.r, rb = b.r === "timeout" ? null : b.r; delete process.env["LOKI_INTENT_TTY"]; delete process.env["LOKI_CONFIRM"];
  const da = (ra?.data["understand_decisions"] as string[] | undefined) ?? [];
  res("ASK10 consent is keyed to its own question: pick 2 then yes builds, pick 1 then no stops; each answer is read only by the question set it answers",
    !!ra && !!rb && ra.stop === false && ra.data["intent_declined"] === undefined && da[0]?.includes("implement option 2") === true && rb.stop === true && rb.data["intent_declined"] === true
    && a.asks.length === 2 && b.asks.length === 2 && typeof a.asks[0] === "string" && a.asks[0] !== a.asks[1], { a: ra ? { stop: ra.stop, d: da } : "timeout", b: rb ? { stop: rb.stop, declined: rb.data["intent_declined"] } : "timeout", asks: [a.asks, b.asks] });
}
// Leg 11 (rel-a-fix1): the input ends at the prompt (Ctrl-D): askQuestions writes "no answer" for the open question and every one after it, keyed to the set,
// instead of waiting for ever; the worker then takes the default and records it (a blocking question stops, as unattended), and consent with no answer stops.
// Plant: askQuestions without its close handler (ASK11 red: the ask times out).
{ const { PassThrough } = await import("node:stream"), d = join(W, "ask-eof"); mkdirSync(d, { recursive: true });
  const qs = [{ question: "Q1?", choices: ["a", "b"], default: 0, ask_id: "set-1" }, { question: "Q2?", choices: ["c", "d"], default: 1, ask_id: "set-1" }];
  const inp = new PassThrough(), sink = new PassThrough(); sink.resume(); setTimeout(() => inp.end(), 100);
  const done = await within(ic.askQuestions(qs, d, inp, sink, () => {}), 3000), file = existsSync(join(d, ic.INTENT_ANSWER_FILE)) ? JSON.parse(readFileSync(join(d, ic.INTENT_ANSWER_FILE), "utf8")) : null;
  const inp2 = new PassThrough(); setTimeout(() => { inp2.write("2\n"); setTimeout(() => inp2.end(), 50); }, 50); await within(ic.askQuestions(qs, d, inp2, sink, () => {}), 3000);
  const file2 = existsSync(join(d, ic.INTENT_ANSWER_FILE)) ? JSON.parse(readFileSync(join(d, ic.INTENT_ANSWER_FILE), "utf8")) : { answers: "none written" };
  reply = { ...base, assumptions: [], questions: [q({ default_reason: "the request does not say" })] }; process.env["LOKI_INTENT_TTY"] = "1";
  const ctx = mk("eof"); answerAsk(ctx.runDir, [null], 1, 50); const r = await within(pl.understandFor(ctx, { source: "text" }, "expire old sessions", null, null)), rr = r === "timeout" ? null : r;
  process.env["LOKI_CONFIRM"] = "1"; reply = { ...base, assumptions: [], questions: [] }; const ctx2 = mk("eof-consent"); answerAsk(ctx2.runDir, [null], 1, 50);
  const r2 = await within(pl.understandFor(ctx2, { source: "text" }, "expire old sessions", null, null)), rr2 = r2 === "timeout" ? null : r2; delete process.env["LOKI_INTENT_TTY"]; delete process.env["LOKI_CONFIRM"];
  const ans = pl.readUnderstand(ctx.runDir)?.asked?.answers[0];
  res("ASK11 end of input at the prompt: no answer is written for the open questions (keyed to the set), the default is taken and recorded, and consent with no answer stops",
    done !== "timeout" && JSON.stringify(file) === JSON.stringify({ ask_id: "set-1", answers: [null, null] }) && JSON.stringify(file2.answers) === "[1,null]"
    && !!rr && rr.stop === false && ans?.by === "default" && ans?.choice === 0 && !!rr2 && rr2.stop === true && rr2.data["intent_declined"] === true, { done, file, file2, ans, r2: rr2?.stop });
}
// Leg 12 (rel-a-fix1): a person's answer time counts against no limit measured from the run's start. runMachine with fake stages and stage limits on: the
// plan stage waits 600 ms inside ctx.holdClock under a 300 ms limit and still completes; the later stage's review room (xreview.ts roomS) does not count
// the wait, while ctx.startedAtMs keeps the real start for the receipt; and a timer that has fired never fires again after a later hold. Plants: machine.ts
// passing no holdClock to the stages, or arming the stage timer with armTimer instead of clockHold's timer (ASK12 red: plan killed); not recording heldMs
// on the context (ASK12 red: room counts the wait); clockHold keeping a fired timer live (ASK12 red: fired twice).
{ const ma = await import(R + "/loki-ts/src/engine10/machine.ts"), ty = await import(R + "/loki-ts/src/engine10/types.ts"), xr = await import(R + "/loki-ts/src/engine10/stages/xreview.ts");
  process.env["LOKI_E10_DEFAULT_BUDGETS"] = "1"; const d = join(W, "held-machine"); mkdirSync(d, { recursive: true });
  let room = NaN, heldSeen = NaN, startSeen = NaN; const t0 = Date.now(), evs: string[] = [];
  const stage = (name: string, limitS: number, run: (c: Record<string, unknown>) => Promise<unknown>) => ({ name, targetS: limitS, limitS, run: async (c: Record<string, unknown>) => { await run(c); return { status: "completed", data: {} }; } });
  const stages: Record<string, unknown> = {
    intake: stage("intake", 30, async () => {}),
    plan: stage("plan", 0.3, async (c) => { const w = () => new Promise((r) => setTimeout(r, 600)); await (typeof c["holdClock"] === "function" ? (c["holdClock"] as (f: () => Promise<unknown>) => Promise<unknown>)(w) : w()); }),
    seal: stage("seal", 30, async (c) => { room = xr.roomS(c as never); heldSeen = Number(c["heldMs"]); startSeen = Number(c["startedAtMs"]); }),
  };
  const ctx = { runId: "e10-held", repoDir: d, runDir: d, baseSha: "", branch: "main", provider: "claude", model: "sonnet", deep: false, capS: 2000, emit: (type: string) => { evs.push(type); }, sessions: { run: async () => ({ exit: 0, markers: {}, durationS: 0 }) }, tests: {}, cost: {}, clock: { now: () => Date.now() }, outputs: () => ({}) };
  const mres = await within(ma.runMachine(ctx as never, { load: async (n: string) => (stages[n] ?? null) as never, flow: ["intake", "plan", "seal"] as never, startedAtMs: t0 }), 10000);
  delete process.env["LOKI_E10_DEFAULT_BUDGETS"];
  const plan = mres === "timeout" ? undefined : mres.outputs.plan, elapsed = (Date.now() - t0) / 1000, noWait = ty.backstopS(2000) - 55 - (elapsed - 0.55);
  let fired = 0; const h = ty.clockHold(); h.timer(() => { fired++; }, 30); await new Promise((r) => setTimeout(r, 80)); await h.hold(() => new Promise((r) => setTimeout(r, 50))); await new Promise((r) => setTimeout(r, 80));
  res("ASK12 answer time is not counted from the run's start: a stage under a shorter limit waits inside holdClock and completes, the review room leaves the wait out, the receipt keeps the real start, a fired timer never fires again",
    plan !== undefined && evs.includes("person.waited") && heldSeen >= 550 && room >= noWait && startSeen === t0 && fired === 1, { plan, evs, heldSeen, room, noWait, startSeen, t0, fired });
}
// Leg 13 (rel-a-fix1): a quote from the request settles a choice (task_preferred) only when the request states that preference. A request that names both
// options, or carries the quote only in a question, leaves the choice open: the default is Evidence (none) and holds the label (seal.ts runPickedChoice on
// the line the stage produced). A request that plainly prefers one option still counts. Plant: confirmedBasis without the other-choice and question checks (ASK13 red).
{ const pick = async (n: string, task: string) => { reply = { ...base, assumptions: [], questions: [q({ default_reason: 'the request says "delete them"' })] }; const r = await pl.understandFor(mk(n), { source: "text" }, task, null, null); return ((r.data["understand_decisions"] as string[] | undefined) ?? [])[0] ?? ""; };
  const both = await pick("both-named", "expire old sessions. When a session expires, delete them or keep them and mark them expired, whichever fits the code"), asked = await pick("asked-only", "expire old sessions. Should we delete them when they expire"), plain = await pick("plain", "expire old sessions and delete them once they expire, no record is kept");
  res("ASK13 the request's own words settle a choice only when it states the preference: naming both options or asking reads Evidence (none) and holds the label; a plain preference counts",
    both.includes("Evidence (none)") && se.runPickedChoice(both) && asked.includes("Evidence (none)") && se.runPickedChoice(asked) && plain.includes("Evidence (task_preferred)") && !se.runPickedChoice(plain), { both, asked, plain });
}
// Leg 14 (What I assumed without a pull request, lead 2026-12-17): one rendering for the PR, the terminal and HANDOFF.md. A choice the surface already lists
// under NOT PROVEN is not listed again; a failed understand call is stated; nothing assumed and no failure is no section; the terminal form is short and
// says how many more and where; the pull request has no copy of the handoff (its result block says it once); HANDOFF.md, which clips its NOT PROVEN
// lines, says a held choice once and whole in the section. Plants (each ASK14 red): the notProven filter dropped from assumedSection; handoffSection keeping
// the section; renderHandoff deduping against its NOT PROVEN lines.
{ const held = 'Open choice: "Should \\"expired\\" sessions\nbe deleted?" -> implement option 1: "Delete them". Evidence (none): the request does not say.', ok2 = "dark mode follows the system setting (evidence: docs/ui.md says \"follow the system\")";
  const np = [`open choice the issue does not decide, picked by the run: ${held}`], both = rsm.assumedSection([held, ok2], null, "loki start x", { notProven: np }), alone = rsm.assumedSection([held], null, "loki start x");
  const fail = rsm.assumedSection([], { outcome: "failed", failure: "no usable answer in 2 tries" }, "loki start x"), none = rsm.assumedSection([], { outcome: "answered" }, "loki start x");
  const term = rsm.assumedSection([held, ok2, "a third one (evidence: none)", "a fourth (evidence: none)"], { outcome: "failed", failure: "no answer" }, "", { terminal: 2 });
  const repo = join(W, "asm-handoff"); mkdirSync(join(repo, ".loki", "runs", "e10-asm"), { recursive: true });
  const evs = [{ v: 1, seq: 0, ts: "2026-12-17T00:00:00.000Z", run: "e10-asm", type: "stage.completed", stage: "intake", data: { task: "add dark mode", assumptions: [] } }, { v: 1, seq: 1, ts: "2026-12-17T00:00:01.000Z", run: "e10-asm", type: "stage.skipped", stage: "plan", data: { understand: { outcome: "answered" }, understand_assumptions: [ok2] } }] as never[];
  const facts = { repoDir: repo, runId: "e10-asm", events: evs, outcome: "VERIFIED", usd: null, elapsedS: 1, notProven: [] }, md = rsm.writeHandoff(facts) ?? "";
  const evs2 = [{ ...(evs[0] as object), data: { task: "expire sessions", assumptions: [held] } }] as never[], md2 = rsm.renderHandoff(rsm.composeHandoff({ ...facts, events: evs2, outcome: "FAILED", notProven: np })); // HANDOFF.md clips NOT PROVEN lines, so a held choice is said once there, whole, in What I assumed
  res("ASK14 one rendering: a choice under NOT PROVEN is not repeated, a failed understand call is stated, nothing assumed is no section, the terminal form is short with the count and HANDOFF.md (the pull request has no handoff copy any more)",
    !both.includes("Delete them") && both.includes("dark mode follows the system setting. Why: docs/ui.md says") && alone.includes("Loki took option 1, Delete them") && fail.startsWith(rsm.ASSUMED_HEAD + "\n") && fail.includes("Loki could not read the request as a whole before building (no usable answer in 2 tries)") && none === ""
    && term.split("\n").length === 3 && term.startsWith("Assumed:    Loki could not read the request") && term.endsWith("and 3 more, each with why and how to change it: .loki/review/HANDOFF.md") && rsm.assumedSection([ok2], null, "", { terminal: 1 }).split("\n").length === 1
    && md.includes("\n## What I assumed\n") && md.includes("- dark mode follows the system setting. Why: docs/ui.md says") && md2.includes("Loki took option 1, Delete them") && !md2.includes("NOT PROVEN: open choice"), { both, alone, fail, none, term, md, md2 });
}
// Leg 15 (12.0.0: a declared behavior change always needs a test that fails before and passes after, so the strict setting is gone): seal.ts mutCap reads
// behavior_change only when Wall files exist, so with the Wall on a normal task keeps its plan session and plan-scope.json gets behavior_change from a session
// that read the code; the brief carries the understand call's assumptions and no second question is asked. With the Wall off no session runs, and a stale
// LOKI_MUTATION_STRICT=0 in the environment changes nothing. Plant: plan.ts without strictWallPlan in the skip rule (ASK15 red: no session with the Wall on).
{ const { execSync } = await import("node:child_process");
  const run = async (n: string, wall: boolean, staleStrictOff = false) => {
    reply = { ...base, size: "normal", assumptions: [{ assumption: "sessions expire after 30 days", evidence: "none" }], questions: [] };
    const d = join(W, `strictwall-${n}`), rd = join(d, ".loki", "runs", "r"); mkdirSync(rd, { recursive: true }); execSync("git init -q", { cwd: d });
    writeFileSync(join(d, "repomap.json"), JSON.stringify({ files: ["src/app.ts"], entries: [], truncated: false }));
    const intake = { source: "text", task: "expire old sessions", repomap_ref: join(d, "repomap.json"), testmap: { runners: ["bun"], tests: [] } }, briefs: string[] = [];
    const ctx = { provider: "claude", model: "sonnet", runId: "r", repoDir: d, runDir: rd, baseSha: "", outputs: () => ({ intake }), emit: (type: string, _s: unknown, data: Record<string, unknown>) => { events.push({ type, data }); }, tests: { impacted: () => [] },
      sessions: { run: async (o: { brief: string }) => { briefs.push(o.brief); writeFileSync(join(rd, "plan-output.txt"), "1. change src/app.ts\n"); writeFileSync(join(rd, "plan-scope.json"), JSON.stringify({ files: ["src/app.ts"], behavior_change: true })); return { exit: 0, killed: false, markers: {}, durationS: 1 }; } } };
    const keep = { s: process.env["LOKI_MUTATION_STRICT"], w: process.env["LOKI_E10_WALL"] };
    if (staleStrictOff) process.env["LOKI_MUTATION_STRICT"] = "0"; else delete process.env["LOKI_MUTATION_STRICT"]; if (wall) process.env["LOKI_E10_WALL"] = "1"; else delete process.env["LOKI_E10_WALL"]; events.length = 0;
    try { const r = await within(pl.planStage.run(ctx as never, new AbortController().signal)); return { r: r === "timeout" ? null : r, briefs, asks: events.filter((e) => e.data["intent_question"] === true).length }; }
    finally { for (const [k, v] of [["LOKI_MUTATION_STRICT", keep.s], ["LOKI_E10_WALL", keep.w]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  const on = await run("on", true), nowall = await run("nowall", false), stale = await run("stale", true, true);
  res("ASK15 the Wall keeps the plan session for a normal task: behavior_change comes from the session, the brief carries the understand assumptions, no second question; with the Wall off no session runs; a stale LOKI_MUTATION_STRICT=0 changes nothing",
    on.r?.status === "completed" && on.r.data["behavior_change"] === true && on.briefs.length === 1 && on.briefs[0]!.includes("behavior_change") && on.briefs[0]!.includes("sessions expire after 30 days") && on.asks === 0
    && nowall.r?.status === "skipped" && nowall.briefs.length === 0 && stale.r?.status === "completed" && stale.r.data["behavior_change"] === true && stale.briefs.length === 1,
    { on: { st: on.r?.status, bc: on.r?.data["behavior_change"], n: on.briefs.length, asks: on.asks }, nowall: { st: nowall.r?.status, n: nowall.briefs.length }, stale: { st: stale.r?.status, n: stale.briefs.length } });
}
oc.__setJudgeCallForTests(null);
ASKTS
ASK="$(cd "$ROOT/loki-ts" && ROOT="$ROOT" W="$T/ask-once" bun --no-env-file --config=/dev/null "$T/ask-once.ts" 2>&1)"; ASKRC=$?
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$ASK"
ASKMISS=""; ASKLAST="no leg"
for n in 1 2 3 4 6 7 8 9 10 11 12 13 14 15 16; do
    case "$ASK" in *"PASS ASK$n "*|*"FAIL ASK$n "*) ASKLAST="ASK$n" ;; *) ASKMISS="$ASKMISS ASK$n" ;; esac
done
[ -z "$ASKMISS" ] && [ "$ASKRC" = 0 ] || bad "RELEASE A ask-once driver stopped (exit $ASKRC) after $ASKLAST; legs with no result:${ASKMISS:- none}; $(grep -m1 -A1 -E '^[A-Za-z]*Error|^error' <<< "$ASK" | tr '\n' ' ' | cut -c1-300)"
# --- PLAIN-FIRST (#701): an issue with its own acceptance list is implemented without a plan session, at any size. Pure cell, no model, no run.
# Plant: stages/plan.ts ownListSkipsPlan returns false always (reads "ynnnn").
PFU="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const p = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/plan.ts");
console.log([p.ownListSkipsPlan("auto", "issue", 9) === true, p.ownListSkipsPlan("auto", "issue", 0) === false, p.ownListSkipsPlan("auto", "text", 9) === false, p.ownListSkipsPlan("always", "issue", 9) === false, p.ownListSkipsPlan("never", "issue", 9) === false].map((b) => (b ? "y" : "n")).join(""));
' 2>&1)"
[ "$PFU" = "yyyyy" ] && ok "plain-first unit: auto mode plus an issue source plus at least one own acceptance line skips the plan; no lines, a text goal, LOKI_E10_PLAN=1 and =0 do not take that path" || bad "plain-first unit gave: $PFU"
# plain-first stub leg (WRITTEN, NOT RUN in the lane that added it): acme/search#24 is sized large and carries its own acceptance criteria, so the variant event
# says plan_skipped true and no plan prompt is written. It sits after c1_run is defined, so it is placed with the c1 legs below (PFSTUB).
# --- Q1 PROVE (stages/prove.ts, LOKI_E10_PROVE default on): an issue run on claude gets a listing call that fixes the asks (each a verbatim line of the
# issue, stages/prove_list.ts) and a prover session that did not write the change; the harness runs its per-ask scripts and the exit codes cap the label.
# The stub answers both calls (E2E_STUB_LIST, E2E_STUB_PROVE). PR legs publish to a local bare origin, so a kept pull request is a local:// URL.
# The issue of these legs names the function the stub writes: a check of a name nobody asked for shows nothing of what was asked (util/label_gate.ts), so
# without this line the two scripts that look for multiply would not count.
PV_BODY="${EPIC_BODY//PostgreSQL /}"$'\n\nThe ranking uses multiply(a, b) of calc.ts.'
pv_run() { # pv_run <name> [pr] <VAR=value...>: start acme/search#24 on the stub, implement mode done; sets PVD (run dir), PVR (repo) and PVS (summary line)
    local name="$1" d="$T/pv-$1" pr=""; shift; [ "${1:-}" = pr ] && { pr=1; shift; }
    make_repo "$d" 0; PVR="$d"
    if [ -n "$pr" ]; then git init -q --bare "$d-origin.git"; git -C "$d" remote add origin "$d-origin.git"; git -C "$d" push -q origin main
        run_loki_env "$d" "$T/pv-$name-stub.log" LOKI_E10_PROVE=1 EPIC_BODY="$PV_BODY" E2E_STUB_PROOF=off E2E_STUB_MODE=done E2E_STUB_LINECHECK_FILE="$EPIC_MET" E2E_STUB_PROVE_LOG="$T/pv-$name.prove.log" "$@" -- start acme/search#24 --max-cost 5
    else run_loki_env "$d" "$T/pv-$name-stub.log" LOKI_E10_PROVE=1 EPIC_BODY="$PV_BODY" E2E_STUB_PROOF=off E2E_STUB_MODE=done E2E_STUB_LINECHECK_FILE="$EPIC_MET" E2E_STUB_PROVE_LOG="$T/pv-$name.prove.log" "$@" -- start acme/search#24 --no-pr --max-cost 5; fi
    PVD="$(dirname "$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")"
    PVS="$(python3 -I - "$PVD" "$d" <<'PY' 2>&1
import glob, json, sys
run, repo = sys.argv[1], sys.argv[2]
ev = [json.loads(l) for l in open(run + "/events.jsonl") if l.strip()]
rec = json.load(open(run + "/receipt.json"))
pv = rec.get("prove") or {}
asks = ",".join("%s=%s" % (a["id"], a["result"]) for a in pv.get("asks", []))
lines = [n for n in rec.get("not_proven", []) if n.startswith("not proved:")]
n = lambda t: sum(1 for e in ev if e["type"] == t)
stages = ",".join(e["stage"] for e in ev if e["type"] == "stage.started").replace("plan,wall", "{plan,wall}").replace("wall,plan", "{plan,wall}")
done = next((e["data"] for e in ev if e["type"] == "run.completed"), {})
costs = sum(json.load(open(f)).get("total_cost_usd", 0) for f in glob.glob(repo + "/.loki/metrics/**/result-cost-*.json", recursive=True))
prover = bool(glob.glob(repo + "/.loki/metrics/**/result-cost-*-prove.json", recursive=True))
wall = "wall" if isinstance(pv.get("wall_s"), (int, float)) and any(isinstance(e["data"].get("wall_s"), (int, float)) for e in ev if e["type"] == "prove.completed") else "nowall"
print("verdict=%s; asks=%s; base=%s; events=%d/%d/%d; %s; stages=%s; cost=%s/%.2f/%s; lines=%s" % (rec["verdict"], asks, pv.get("base"), n("prove.started"), n("prove.ask"), n("prove.completed"), wall, stages, done.get("cost_usd"), costs, prover, " || ".join(lines)))
PY
)"
    echo "    prove $name: $PVS"
    [ "$(withheld "$PVD")" = "$PVD" ] || PVTOLD="$PVTOLD$(withheld_told "$PVD" "$PVR/.loki" "$HOME/.loki" | sed "s#^#$name: #")"
}
PVTOLD=""
pv_kept() { # pv_kept: the PR leg's outcome is NOT PROVEN (the display reason in parentheses since #760 F2, never TESTED) with one local PR whose pushed branch holds the change (never BLOCKED, FAILED or a dropped branch)
    local b; b="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"].get("url","") for l in open(sys.argv[1]) if "\"pr.opened\"" in l), ""))' "$PVD/events.jsonl" 2>/dev/null)"
    grep -Eq '^Outcome: +NOT PROVEN( \([^()]+\))?$' <<< "$OUT" && grep -Eq '^PR: +local:///' <<< "$OUT" && [ -n "$b" ] && grep -q 'export function multiply' <<< "$(git -C "$PVR-origin.git" show "${b##*#}:calc.ts" 2>/dev/null)"
}
pv_run pass E2E_STUB_PROVER=all E2E_STUB_USAGE=10 E2E_STUB_REPLY_MARK=IMPLEMENTER_REPLY_7f3a E2E_STUB_PROVE_BRIEF_LOG="$T/pv-pass.brief"
case "$PVS" in "verdict=VERIFIED; asks=1=proved,2=proved; base=run; events=1/2/1; wall; stages=intake,{plan,wall},implement,prove,verify,commit,seal; "*"; lines=") pv1=ok ;; *) pv1=bad ;; esac
pvlist="$(python3 -I -c 'import json,sys; print(" | ".join(a["text"] for a in json.load(open(sys.argv[1]))["prove"]["asks"]))' "$PVD/receipt.json" 2>&1)"
[ "$pv1" = ok ] && [ "$pvlist" = "Implement full-text search with ranking | Create advanced filter query builder" ] \
    && ok "prove: two asks copied from the issue, both scripts pass on head and fail on base: VERIFIED; prove runs after implement and before verify; one event per ask; wall seconds in the event and the receipt" || bad "prove (pass): $PVS; list '$pvlist'"
pvcost="$(sed -n 's/.*; cost=\([^;]*\); .*/\1/p' <<< "$PVS")"
python3 -I -c 'import sys; c, s, p = sys.argv[1].split("/"); sys.exit(0 if p == "True" and c not in ("None", "") and abs(float(c) - float(s)) < 0.005 else 1)' "$pvcost" \
    && ok "prove: the prover session writes a cost record and run.completed cost_usd includes it ($pvcost)" || bad "prove cost: run.completed cost/sum of cost records/prover record = $pvcost"
pvb="$(cat "$T/pv-pass.brief" 2>/dev/null)"
pvasks="$(sed -n '/^The asks are fixed/,/^$/p' <<< "$pvb")"
[ -n "$pvb" ] && ! grep -q 'IMPLEMENTER_REPLY_7f3a' <<< "$pvb" && ! grep -q 'Loki 10 implement stage' <<< "$pvb" && grep -q 'Implement Advanced Search and Filtering' <<< "$pvb" && grep -rq 'IMPLEMENTER_REPLY_7f3a' "$T/pv-pass/.loki/" \
    && [ "$pvasks" = "$(printf 'The asks are fixed. Do not add, drop, merge or reword them; write one script per ask, by its id:\n1. Implement full-text search with ranking\n2. Create advanced filter query builder\n')" ] \
    && ok "prove: the prover's brief carries the issue and exactly the accepted ask list, and not the implementer's reply or brief" || bad "prove brief: asks block [$pvasks], bytes ${#pvb}"
pv_run para E2E_STUB_PROVER=all E2E_STUB_LIST=para E2E_STUB_LIST_LOG="$T/pv-para.list"
[ "$(grep -c '^Loki 10 prove listing' "$T/pv-para.list" 2>/dev/null)" = 2 ] && grep -q '^- Add full text search to the issues list$' "$T/pv-para.list" && case "$PVS" in "verdict=VERIFIED; asks=1=proved,2=proved; "*) true ;; *) false ;; esac \
    && ok "prove listing: a paraphrased ask is rejected and the listing retried once with that ask named; the verbatim retry is used" || bad "prove listing retry: calls $(grep -c '^Loki 10 prove listing' "$T/pv-para.list" 2>/dev/null); $PVS"
pv_run badlist pr E2E_STUB_LIST=bad
# #722 issue intake preflight: the pull request body of an issue run says, in one note line, that earlier pull requests could not be read. This leg's stub gh answers
# none of the preflight reads, so the body must say so and never that none was found. Plant: stages/pr.ts resultBody drop the issue_preflight note line; this leg fails.
PFBODY="$(cat "$PVD/pr-body.md" 2>/dev/null)"
PFLINE="- Loki could not read every earlier pull request for this issue, so one may already cover it."
case "$PFBODY" in *"$PFLINE"*) case "$PFBODY" in *"No related issue or pull request was found"*|*"## Issue preflight"*) bad "preflight: the pull request body says none was found, or still has a preflight section, while the lookups failed" ;; *) [ "$(grep -cF -- "$PFLINE" <<< "$PFBODY")" = 1 ] && ok "preflight: the pull request body of an issue run says once, in one note line, that earlier pull requests could not be read" || bad "preflight: the note line is not printed exactly once" ;; esac ;; *) bad "preflight: the pull request body lacks the could-not-read note line ($(printf '%s' "$PFBODY" | wc -c | tr -d ' ') bytes)" ;; esac
case "$PVS" in "verdict=NOT_PROVEN; asks=; "*"lines=not proved: asks could not be listed") pvbl=ok ;; *) pvbl=bad ;; esac
[ "$pvbl" = ok ] && pv_kept && ok "prove listing: a second paraphrased list gives NOT PROVEN \"asks could not be listed\"; the diff and the pull request are kept" || bad "prove listing twice bad: $PVS; outcome $(grep '^Outcome:' <<< "$OUT")"
pv_run notrun E2E_STUB_PROVE=notrun
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=not run here; "*"lines=not proved: Create advanced filter query builder: not run here: tried: initdb --version: command not found; needs a GPU to run") ok "prove: an ask whose script exits 3 reads \"not run here\" with its printed reason and keeps the run NOT_PROVEN, never VERIFIED" ;; *) bad "prove (exit 3): $PVS" ;; esac
pv_run setupfail E2E_STUB_PROVE=setupfail
case "$PVS" in "verdict=NOT_PROVEN; asks=1=not proved,2=not proved; "*"lines=not proved: Implement full-text search with ranking: environment could not be built: setup failed (exit 1): migration 042 failed"*) pv4=ok ;; *) pv4=bad ;; esac
[ "$pv4" = ok ] && [ "$(grep -c '^teardown$' "$T/pv-setupfail.prove.log" 2>/dev/null)" -ge 1 ] \
    && ok "prove: a setup.sh that fails leaves every ask not proved, the run NOT_PROVEN, and teardown.sh still runs" || bad "prove (setup fails): $PVS; teardown runs $(grep -c '^teardown$' "$T/pv-setupfail.prove.log" 2>/dev/null)"
pv_run basepass E2E_STUB_PROVE=basepass
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=not proved; base=run; "*"lines=not proved: Create advanced filter query builder: check also passes without the change") ok "prove: a script that also passes on the base commit is dropped as evidence; its ask is not proved and the run NOT_PROVEN" ;; *) bad "prove (passes on base): $PVS" ;; esac
# The prover runs its own scripts (its brief says so) and may leave data behind. The harness's pass gets a clean environment of its own: a fresh mkdtemp
# $PROVE_TMP, prove/endpoints and prove/pids cleared, and the tree put back (the untracked seed.db the prover's run made is removed).
pv_run leftover E2E_STUB_PROVER=all E2E_STUB_PROVE=leftover E2E_STUB_PROVE_BRIEF_LOG="$T/pv-leftover.brief"
pvlt="$(sed -n 's/^tmp=//p' "$(withheld "$PVD")/prove/run-0/ask-2.log" 2>/dev/null)"
case "$PVS" in "verdict=VERIFIED; asks=1=proved,2=proved; base=run; "*) pvl=ok ;; *) pvl=bad ;; esac
[ "$pvl" = ok ] && grep -q 'duplicate key' "$(withheld "$PVD")/prove/prover-own-run.log" && [ -n "$pvlt" ] && case "$pvlt" in *prover-scratch*) false ;; *) true ;; esac && [ ! -e "$PVR/seed.db" ] && grep -q 'Before you finish, run setup.sh and then every ask script yourself' "$T/pv-leftover.brief" && grep -q 'safe to run more than once' "$T/pv-leftover.brief" \
    && ok "prove: data the prover's own runs left (a seed marker in its scratch dir, an untracked file, stale endpoints and pids) does not reach the harness's clean pass; the brief makes the prover run and fix its own scripts" || bad "prove (leftover): $PVS; harness tmp '$pvlt'; seed.db $( [ -e "$PVR/seed.db" ] && echo present || echo gone)"
# Repair (LOKI_E10_PROVE_REPAIR, default on): an unproved ask goes back to the implement session by same-session resume, two rounds at most, and the same
# scripts run again.
pvrep() { grep -c '^repair$' "$T/pv-$1.prove.log" 2>/dev/null; }
pv_run onefail E2E_STUB_PROVE=onefail
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=not proved; base=run; events=1/6/1; "*"lines=not proved: Create advanced filter query builder: exit 1: POST /v1/filters returned 404") pvr1=ok ;; *) pvr1=bad ;; esac
[ "$pvr1" = ok ] && [ "$(pvrep onefail)" = 2 ] && ok "prove repair: an ask that still fails after two repair resumes is named on the receipt and the run is NOT PROVEN (one prove.ask per ask per round)" || bad "prove repair (not fixed): $PVS; repairs $(pvrep onefail)"
# #931: what the independent session wrote and what it printed is nowhere in the checkout, the event log included, and the repair says only which ask is not shown.
# Planted defects: repairBrief names the script and its reason again (the brief leg); eventForLog returns data as given for the prove stage (the folder leg);
# PROVE_DIR kept in the run folder (the folder leg); eventForLog without sessionWords (the folder leg: the seal's events, the handoff); displayFactsOf without
# sessionWords (the folder leg: result.json, the handoff).
pvh="$(grep -rlF -e 'POST /v1/filters returned 404' -e 'grep -q PROVE_FIXED' "$PVR/.loki" 2>/dev/null | grep -v -e '/receipt\.' | sed "s#$PVR/##" | tr '\n' ' ')"
[ -z "$pvh" ] && [ -f "$(withheld "$PVD")/prove/ask-2.sh" ] && [ ! -e "$PVD/prove" ] && [ "$(python3 -I -c 'import os, sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$(withheld "$PVD")")" = 0o700 ] \
    && ok "prove withheld: the scripts and their output are outside the run folder, in a folder only its owner can open; no file a build session can open holds them" || bad "prove withheld: found in $pvh"
# A person still reads all of it: loki handoff prints what ran and what it printed; the file in the checkout says what is not proved and where the rest is, and
# a shell of a build session is refused. Planted defects: writeHandoff writes no copy to the store (the first part); the LOKI_E10_STAGE refusals dropped (the last).
pvho="$(cd "$PVR" && bash "$ROOT/bin/loki" handoff 2>&1)"; pvhf="$(cat "$PVR/.loki/review/HANDOFF.md" 2>/dev/null)"
grep -qF 'POST /v1/filters returned 404' <<< "$pvho" && grep -qF "All of it: $(withheld "$PVD")/prove/run-2/ask-2.log" <<< "$pvho" && grep -qF 'To read it: loki handoff' <<< "$pvhf" && grep -qF 'NOT PROVEN: not proved: Create advanced filter query builder: exit 1' <<< "$pvhf" \
    && ok "prove withheld: loki handoff shows a person what the check printed; the file in the checkout says what is not proved and where the rest is" || bad "prove withheld, the person's handoff: $(tail -25 <<< "$pvho"); file: $(grep -n -e 'NOT PROVEN' -e 'To read it' <<< "$pvhf")"
pvhs="$(cd "$PVR" && LOKI_E10_STAGE=implement bash "$ROOT/bin/loki" handoff 2>&1; echo "rc $?"; LOKI_E10_STAGE=implement bash "$ROOT/bin/loki" receipt md "$(basename "$PVD")" 2>&1; echo "rc $?")"
[ "$(grep -c '^rc 2$' <<< "$pvhs")" = 2 ] && ! grep -qF 'POST /v1/filters' <<< "$pvhs" && ok "prove withheld: loki handoff and loki receipt md are refused in a build session's shell" || bad "prove withheld, in a session: $pvhs"
pvrb="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/prove.ts");
const b = m.repairBrief(1, [{ id: "2", text: "Create advanced filter query builder", command: "bash x/ask-2.sh", cmd_line: "curl /v1/filters", head: { exit: 1, tail: "returned 404" }, base: "base not run", result: "not proved", reason: "exit 1: POST /v1/filters returned 404" }]);
console.log(b.includes("- ask 2: Create advanced filter query builder"), /404|ask-2\.sh|curl/.test(b));' 2>&1)"
[ "$pvrb" = "true false" ] && ok "prove withheld: the repair names the ask that is not shown, and neither the script nor what it printed" || bad "prove withheld, repair brief: $pvrb"
pv_run fixed E2E_STUB_PROVER=all E2E_STUB_PROVE=onefail E2E_STUB_PROVE_REPAIR=fix
pvrid="$(python3 -I -c 'import json,sys; print(",".join(str(r.get("iteration_id","")).rsplit("-",1)[-1] for r in json.load(open(sys.argv[1]))["prove"]["rounds"]))' "$PVD/receipt.json" 2>&1)"
case "$PVS" in "verdict=VERIFIED; asks=1=proved,2=proved; base=run; events=1/4/1; "*"; lines=") pvr2=ok ;; *) pvr2=bad ;; esac
[ "$pvr2" = ok ] && [ "$(pvrep fixed)" = 1 ] && [ "$pvrid" = ",pv1" ] && ok "prove repair: after one repair resume (iteration -pv1) makes the failing ask pass, the same scripts pass and the run is VERIFIED" || bad "prove repair (fixed): $PVS; repairs $(pvrep fixed); rounds '$pvrid'"
pv_run norepair E2E_STUB_PROVE=onefail E2E_STUB_PROVE_REPAIR=fix LOKI_E10_PROVE_REPAIR=0
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=not proved; base=run; events=1/2/1; "*) [ "$(pvrep norepair)" = 0 ] && ok "prove repair: LOKI_E10_PROVE_REPAIR=0 sends nothing back; the failing ask keeps the run NOT_PROVEN" || bad "prove repair opt-out resumed $(pvrep norepair) times" ;; *) bad "prove repair opt-out: $PVS" ;; esac
pv_run editsrc E2E_STUB_PROVE=editsrc
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=proved; "*"lines=not proved: the prover changed 1 file(s) in the tree (put back): calc.ts") ! grep -q 'prover was here' "$PVR/calc.ts" && ok "prove: a tracked file the prover edits is put back and caps the run at NOT PROVEN with a line naming it" || bad "prove (prover edit): calc.ts still holds the prover's line" ;; *) bad "prove (prover edit): $PVS" ;; esac
pv_run proverdaemon E2E_STUB_PROVE=proverdaemon E2E_STUB_PROVER_PID_LOG="$T/pv-proverdaemon.pid"
pvdp="$(cat "$T/pv-proverdaemon.pid" 2>/dev/null)"; pvda="$(python3 -I -c 'import os, sys
try: os.kill(int(sys.argv[1]), 0); print("alive")
except Exception: print("gone")' "${pvdp:-0}")"
pvdn="$(python3 -I -c 'import json, sys; r = json.load(open(sys.argv[1])); print(sum(1 for n in r.get("not_proven", []) if "the prover\x27s own runs left 1 process" in n))' "$PVD/receipt.json" 2>&1)"
[ -n "$pvdp" ] && [ "$pvda" = gone ] && [ "$pvdn" = 1 ] && ok "prove: a daemon the prover's own run left working in its TMPDIR is stopped by the harness after the session and named in the receipt" || { bad "prove (prover daemon): pid '$pvdp' $pvda, receipt lines $pvdn"; [ "$pvda" = alive ] && python3 -I -c 'import os, signal, sys; os.kill(int(sys.argv[1]), signal.SIGTERM)' "$pvdp"; }
pv_run noscript pr E2E_STUB_PROVE=noscript
case "$PVS" in "verdict=NOT_PROVEN; asks=1=not proved,2=not proved; "*"lines=not proved: Implement full-text search with ranking: script ask-1.sh missing || not proved: Create advanced filter query builder: script ask-2.sh missing") pvns=ok ;; *) pvns=bad ;; esac
[ "$pvns" = ok ] && pv_kept && ok "prove: a prover that writes no ask script gives NOT PROVEN with the reason; the diff and the pull request are kept" || bad "prove (no script): $PVS; outcome $(grep '^Outcome:' <<< "$OUT")"
pv_run hang pr E2E_STUB_PROVE=hang LOKI_E10_PROVE_SCRIPT_S=2
case "$PVS" in "verdict=NOT_PROVEN; asks=1=proved,2=not proved; "*"lines=not proved: Create advanced filter query builder: timed out after 2s") pvh0=ok ;; *) pvh0=bad ;; esac
[ "$pvh0" = ok ] && pv_kept && ok "prove: a script that times out gives NOT PROVEN with the reason; the diff and the pull request are kept" || bad "prove (timeout): $PVS; outcome $(grep '^Outcome:' <<< "$OUT")"
# A port somebody else holds: another process listens on it before setup, setup.sh lists it as its endpoint; no ask runs against it.
PVPORT="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
python3 -I -c 'import socket, sys, time; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", int(sys.argv[1]))); s.listen(5); time.sleep(600)' "$PVPORT" &
PVFOREIGN=$!; for i in $(seq 1 50); do python3 -I -c 'import socket,sys; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 1)' "$PVPORT" 2>/dev/null && break; sleep 0.1; done
pv_run foreign E2E_STUB_PROVE=foreign E2E_STUB_FOREIGN_PORT="$PVPORT"
kill "$PVFOREIGN" 2>/dev/null; wait "$PVFOREIGN" 2>/dev/null
case "$PVS" in "verdict=NOT_PROVEN; asks=1=not proved,2=not proved; "*"lines=not proved: Implement full-text search with ranking: web $PVPORT: port was not ours (port $PVPORT was listening before setup)"*) ok "prove: an endpoint whose port another process held before setup is refused (\"port was not ours\"); no ask runs against it and the run is NOT PROVEN" ;; *) bad "prove (foreign port $PVPORT): $PVS" ;; esac
# The class of #931, over every run above: no file under the checkout's .loki or ~/.loki holds a line of a check's script or of what it printed, but for the
# records a person reads, which every session is denied (withheld_told, lib.sh). Planted defect: any one of the rules in util/withheld.ts PROOF_SAID dropped.
[ -z "$PVTOLD" ] && ok "prove withheld: over every prove run (exit 1, exit 3, setup failed, a hang, a port not ours), no line of a script or of what it printed is in a file a build session can open" || bad "prove withheld, by line: $PVTOLD"
# The same question asked of the Hub with an agent's own credential, over every route of one run it may read; the owner does read the output there.
PVHUB="$(cd "$ROOT" && HOME="$T" bun --no-env-file --config=/dev/null tests/min/fixtures/safe-hub.ts 2>&1)"; PVHRC=$?
[ "$PVHRC" -eq 0 ] && has "prove withheld, the Hub: the owner reads what the check printed, and no route an agent's credential may read gives it" "$PVHUB" "ok no route an agent's credential can read gives what the independent check ran or printed" || bad "prove withheld, the Hub: rc $PVHRC, $(grep -v '^ok ' <<< "$PVHUB" | head -3)"
# Interrupt: SIGINT to the run while an ask script has a server child up, one child in the driver's group and one that left it (its own session), both
# recorded in prove/pids. Afterwards no recorded id is alive (checked by id). A resume reuses the prover's files: no second listing or prover session.
PVA="$T/pv-abort"; make_repo "$PVA" 0; rm -f "$T/pv-abort.mark"
(cd "$PVA" && exec env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" \
    E2E_STUB_LOG="$T/pv-abort-stub.log" LOKI_E10_PROVE=1 EPIC_BODY="$PV_BODY" E2E_STUB_PROOF=off E2E_STUB_PROVER=all E2E_STUB_MODE=done E2E_STUB_PROVE=abort E2E_STUB_ABORT_MARK="$T/pv-abort.mark" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
    bash "$ROOT/bin/loki" start acme/search#24 --no-pr --max-cost 5 </dev/null >"$T/pv-abort.out" 2>&1) &
PVAP=$!
for i in $(seq 1 900); do [ -s "$T/pv-abort.mark" ] && [ "$(grep -c . "$T/pv-abort.mark")" -ge 2 ] && break; sleep 0.1; done
pvids="$(tr '\n' ' ' < "$T/pv-abort.mark" 2>/dev/null)"
kill -INT "$PVAP" 2>/dev/null
for i in $(seq 1 300); do kill -0 "$PVAP" 2>/dev/null || break; sleep 0.1; done
kill -0 "$PVAP" 2>/dev/null && { kill -KILL "$PVAP" 2>/dev/null; bad "prove interrupt: the run did not exit within 30s of SIGINT"; }
wait "$PVAP" 2>/dev/null
sleep 0.5; pvlive=""; for p in $pvids; do kill -0 "$p" 2>/dev/null && pvlive="$pvlive $p"; done
[ -n "$pvids" ] && [ "$(wc -w <<< "$pvids" | tr -d ' ')" = 2 ] && [ -z "$pvlive" ] \
    && ok "prove interrupt: after SIGINT during an ask, no recorded process id is alive (one in the driver's group, one in its own session: $pvids)" || { bad "prove interrupt: recorded '$pvids', alive '$pvlive'"; for p in $pvlive; do kill -TERM "$p" 2>/dev/null; done; }
PVAID="$(basename "$(dirname "$(ls "$PVA"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")")"
pvcalls0="$(grep -c -E '^prove([^r]|$)' "$T/pv-abort-stub.log" 2>/dev/null)"
run_loki_env "$PVA" "$T/pv-abort-stub.log" LOKI_E10_PROVE=1 EPIC_BODY="$PV_BODY" E2E_STUB_PROOF=off E2E_STUB_PROVER=all E2E_STUB_MODE=done E2E_STUB_PROVE=abort E2E_STUB_LINECHECK_FILE="$EPIC_MET" -- start --resume "$PVAID" --no-pr --max-cost 5
PVD="$PVA/.loki/runs/$PVAID"
pvres="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); p=r.get("prove",{}); print(r["verdict"], p.get("reused"), ",".join(a["result"] for a in p.get("asks",[])))' "$PVD/receipt.json" 2>&1)"
[ "$pvcalls0" = 2 ] && [ "$(grep -c -E '^prove([^r]|$)' "$T/pv-abort-stub.log" 2>/dev/null)" = 2 ] && [ "$pvres" = "VERIFIED True proved,proved" ] \
    && ok "prove interrupt: the resumed run reuses the prover's list and scripts (no second listing or prover session) and seals on their result" || bad "prove resume: prove sessions before $pvcalls0, after $(grep -c -E '^prove([^r]|$)' "$T/pv-abort-stub.log" 2>/dev/null); receipt '$pvres'; $(tail -3 <<< "$OUT" | tr '\n' ' ')"
# The harness owns the limits and the processes: a hung script is killed at its limit and nothing in the driver's group is left; a listener that left the
# group (its own session) and is recorded in prove/pids is accepted as ours; a recorded id teardown forgot is stopped by the harness, by id.
PVH="$T/pv-hang"; mkdir -p "$PVH/root" "$PVH/dir" "$PVH/dir2"
printf 'echo setup ok\n' > "$PVH/dir/setup.sh"; printf 'echo teardown >> "%s/td.log"\n' "$PVH" > "$PVH/dir/teardown.sh"
printf 'sleep 287 &\necho $! > "%s/hang.pid"\nsleep 286\n' "$PVH" > "$PVH/dir/ask-1.sh"; printf 'exit 0\n' > "$PVH/dir/ask-2.sh"
cat > "$PVH/dir2/setup.sh" <<'SETUP'
python3 -I -c 'import os, socket, time
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(5); port = s.getsockname()[1]
if os.fork() == 0:
    os.setsid()
    open(os.environ["PROVE_DIR"] + "/pids", "a").write("%d\n" % os.getpid())
    open(os.environ["PROVE_DIR"] + "/endpoints", "w").write("web %d\n" % port)
    time.sleep(300)
os._exit(0)'
n=0; while [ ! -s "$PROVE_DIR/endpoints" ] && [ "$n" -lt 50 ]; do sleep 0.1; n=$((n + 1)); done
SETUP
printf 'exit 0\n' > "$PVH/dir2/teardown.sh"
printf 'port="$(awk '"'"'$1 == "web" { print $2 }'"'"' "$PROVE_DIR/endpoints")"\npython3 -I -c "import socket,sys; socket.create_connection((\\"127.0.0.1\\", int(sys.argv[1])), 2)" "$port"\n' > "$PVH/dir2/ask-1.sh"
pvh="$(ROOT="$ROOT" PVH="$PVH" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/prove.ts"), t0 = Date.now(), fs = await import("node:fs");
const p = await m.runPass(process.env.PVH + "/root", process.env.PVH + "/dir", process.env.PVH + "/out", ["1", "2"], new AbortController().signal, { values: {}, scriptS: 2, passS: 30 });
const q = await m.runPass(process.env.PVH + "/root", process.env.PVH + "/dir2", process.env.PVH + "/out2", ["1"], new AbortController().signal, { values: {}, scriptS: 5, passS: 30 });
const pid = Number(fs.readFileSync(process.env.PVH + "/dir2/pids", "utf8").trim());
console.log([m.headVerdict(p, "1", 2).reason, m.headVerdict(p, "2", 2).result, Date.now() - t0 < 40000 ? "fast" : "slow", q.endpoints.map((e) => e.ok + ":" + e.why).join(";"), m.headVerdict(q, "1").result, q.leftovers.map((l) => l.pid === pid && l.stopped).join(","), m.alive(pid)].join(" | "));' 2>&1)"
pvhp="$(cat "$PVH/hang.pid" 2>/dev/null)"
[ "$pvh" = "timed out after 2s | proved | fast | true:a process proven the pass's listens on it | proved | true | false" ] && [ -n "$pvhp" ] && ! kill -0 "$pvhp" 2>/dev/null && [ "$(cat "$PVH/td.log" 2>/dev/null)" = teardown ] \
    && ok "prove harness: a hung script is killed at its limit, the next ask still runs, teardown runs and its child (by recorded id) is gone; a recorded listener in its own session is accepted, and the id teardown forgot is stopped by the harness" || { bad "prove harness: '$pvh'; hang child '${pvhp}' alive $(kill -0 "$pvhp" 2>/dev/null && echo yes || echo no); teardown '$(cat "$PVH/td.log" 2>/dev/null)'"; [ -n "$pvhp" ] && kill -TERM "$pvhp" 2>/dev/null; }
# Scope: an issue run whose checks stay on this machine meets the stage; a text goal, a run whose checks go to a container (every agent but claude) and LOKI_E10_PROVE=0 never do (the issue-run no-loss signature runs under the opt-out; the text-goal one is in scope-and-fix.sh).
pvsc="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/prove.ts");
const o = (source) => ({ intake: { source }, implement: { exit: "done" } });
const at = (p, s, env = {}) => [m.proveApplies(p, o(s), env), m.proveNotes(p, o(s), env).length, Object.keys(m.proveReceiptBlock(o(s))).length].join("/");
console.log([at("claude", "issue", { LOKI_E10_PROVE: "1" }), at("claude", "text", { LOKI_E10_PROVE: "1" }), at("opencode", "issue", { LOKI_E10_PROVE: "1" }), at("claude", "issue", { LOKI_E10_PROVE: "0" }), at("claude", "issue", {}), at("opencode", "issue", { LOKI_E10_PROVE: "1", LOKI_ISOLATION: "container" })].join(" "));' 2>&1)"
[ "$pvsc" = "true/1/0 false/0/0 true/1/0 false/0/0 false/0/0 false/0/0" ] \
    && ok "prove scope: off by default; with LOKI_E10_PROVE=1 an issue run whose checks stay on this machine needs the stage's record (no record caps it); a text goal, checks in a container (what an opencode run has), =0 and unset get no stage, no note and no receipt key" || bad "prove scope: $pvsc"
# The base commit still counts after the first pass: an ask that passes there stays unproved when a later run passes on head again, an ask first proved by a
# later run is run on base then, and a resumed run keeps the notes of the run that listed the asks. Plants: recheckProve reads a.reason again; drops
# againstBase; prover.done written without notes.
PVB="$T/pv-base"; mkdir -p "$PVB/repo" "$PVB/run" "$PVB/run2"
(cd "$PVB/repo" && git init -q && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m base && : > fixed)
pvb="$(ROOT="$ROOT" PVB="$PVB" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, B = process.env.PVB, m = await import(R + "/loki-ts/src/engine10/stages/prove.ts"), w = await import(R + "/loki-ts/src/util/withheld.ts");
const fs = await import("node:fs"), repo = B + "/repo", sha = (await import("node:child_process")).execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim();
const scripts = (runDir) => { const d = w.withheldPath(runDir, "prove"); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + "/setup.sh", "exit 0\n"); fs.writeFileSync(d + "/teardown.sh", "exit 0\n"); fs.writeFileSync(d + "/ask-1.sh", "exit 0\n"); fs.writeFileSync(d + "/ask-2.sh", "test -f fixed\n"); fs.writeFileSync(d + "/ask-3.sh", "exit 0\n"); return d; };
const ctx = (runDir) => ({ runDir, repoDir: repo, baseSha: sha, runId: "r", clock: { now: () => Date.now() }, emit: () => {}, outputs: () => ({ intake: { task: "x" } }) });
scripts(B + "/run");
const ask = (id, base) => ({ id, text: "ask " + id, command: "", cmd_line: "", head: { exit: 1, tail: "" }, base, result: "not proved", reason: "exit 1" });
const rec = { status: "ran", asks: [ask("1", { exit: 0, tail: "" }), ask("2", "base not run"), ask("3", "base not run")], rounds: [], notes: [], leftovers: [], endpoints: [], tree_restored: [], iteration_ids: [], tree_fp: "old", base: "run", dir: "" };
const out = await m.recheckProve(ctx(B + "/run"), rec, 120, new AbortController().signal);
const d = scripts(B + "/run2"); fs.writeFileSync(d + "/prover.done", JSON.stringify({ asks: [{ id: "2", text: "ask 2" }], notes: ["not proved: more than 1 asks"], iteration_ids: ["r-prove"] }) + "\n");
const again = await m.proveStage.run(ctx(B + "/run2"), new AbortController().signal);
console.log(out.asks.map((a) => a.result).join(","), out.base, again.data.notes.includes("not proved: more than 1 asks"), again.data.iteration_ids.join(","));' 2>&1)"
[ "$pvb" = "not proved,proved,not proved run true r-prove" ] \
    && ok "prove base: a later head run keeps the base result, runs base for an ask it proves first, and a resume keeps the notes" || bad "prove base and resume: $pvb"
# The pull request body's prove table (stages/prove.ts proveTable, written into the "What was asked, and what proved it" section by pr.ts resultBody): ask, command, result.
pvpr="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/prove.ts");
const pv = { asks: [{ id: "1", text: "save a filter | template", command: "bash .loki/runs/r/prove/ask-1.sh", cmd_line: "curl -sf -X POST localhost:4010/v1/templates", result: "proved", reason: "exit 0" }, { id: "2", text: "search box on /issues", command: "bash x", cmd_line: "", result: "not proved", reason: "exit 1: GET /api/search 404" }] };
const t = m.proveTable(pv), v = m.proveTable({ asks: [pv.asks[0]] });
console.log([t[0], t[1], t[2].replace(/`/g, "~"), t[3].replace(/`/g, "~"), t.length, v[0], v.length, m.proveTable(undefined).length, m.proveTable({ asks: [] }).length].join(" ## "));' 2>&1)"
[ "$pvpr" = '| Ask | Command | Result | ## |---|---|---| ## | save a filter \| template | ~curl -sf -X POST localhost:4010/v1/templates~ | proved | ## | search box on /issues | ~bash x~ | not proved: exit 1: GET /api/search 404 | ## 5 ## | Ask | Command | Result | ## 4 ## 0 ## 0' ] \
    && ok "prove PR table: the ask, command, result table (cells escaped, a not-proved row names why), a run with one proved ask shows the table alone, and without a prove record there is no table" || bad "prove PR table: $pvpr"

# --- Q1 RUN-SCRATCH: an issue run's implement session gets its own short scratch directory as LOKI_SCRATCH and TMPDIR (plan and other stages do not), one brief
# line, and after implement the harness stops what the session left running there and removes the directory; a text goal and the opt-out get none of it.
c1_run scratch none start acme/search#24 --no-pr --max-cost 5 -- E2E_STUB_SCRATCH=leave E2E_STUB_SCRATCH_PID_LOG="$T/c1-scratch.leftpid"
SC_DIR="$(sed -n 's/^LOKI_SCRATCH=\([^ ]*\) TMPDIR=.*/\1/p' <<< "$C1ENV")"; SC_TMP="$(sed -n 's/.* TMPDIR=\(.*\)$/\1/p' <<< "$C1ENV")"; SC_LEFT="$(cat "$T/c1-scratch.leftpid" 2>/dev/null)"
SC_REC="$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])).get("scratch_cleanup") or {}; print("%s|%s|%s" % (r.get("removed"), sys.argv[2] if sys.argv[2] in [str(x["pid"]) for x in r.get("stopped", [])] else "missing", r.get("dir")))' "$C1RUN/receipt.json" "$SC_LEFT" 2>/dev/null)"
SC_EV="$(python3 -I -c 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if l.strip() and json.loads(l).get("type") == "scratch.cleanup" and any(str(x.get("pid")) == sys.argv[2] for x in (json.loads(l).get("data") or {}).get("stopped", []))))' "$C1RUN/events.jsonl" "$SC_LEFT" 2>/dev/null)"
SC_SECRET="$(grep -rl "e2escratchsecret" "$C1RUN" 2>/dev/null | wc -l | tr -d ' ')"
SC_ALIVE=no; [ -n "$SC_LEFT" ] && kill -0 "$SC_LEFT" 2>/dev/null && SC_ALIVE=yes
[ -n "$SC_DIR" ] && [ "$SC_TMP" = "$SC_DIR" ] && [ "${#SC_DIR}" -le 40 ] && ! grep -qF '$LOKI_SCRATCH/pids' <<< "$C1P" \
    && ! grep -q 'LOKI_SCRATCH=/' <<< "$C1PLANENV" \
    && ok "run scratch: the issue run's implement session gets a short scratch directory (${#SC_DIR} characters) as LOKI_SCRATCH and TMPDIR, and no pids-file instruction; the plan session does not" \
    || bad "run scratch: implement env '$C1ENV', plan env '$C1PLANENV'"
[ "$SC_REC" = "True|$SC_LEFT|$SC_DIR" ] && [ "$SC_ALIVE" = no ] && [ ! -e "$SC_DIR" ] \
    && ok "run scratch: the process the session left running in its scratch directory is stopped by the harness, named in the receipt, and the directory is removed" \
    || bad "run scratch cleanup: receipt '$SC_REC' (want True|$SC_LEFT|$SC_DIR), left process alive $SC_ALIVE, directory present $([ -e "$SC_DIR" ] && echo yes || echo no)"
[ "$SC_EV" = 1 ] && [ "$SC_SECRET" = 0 ] && grep -q '"scratch_cleanup"' "$C1RUN/receipt.json" \
    && ok "scratch final: a normal run writes the scratch.cleanup event and the receipt entry; the daemon's secret-looking argument is in neither, nor in scratch.json or any run log" \
    || bad "scratch final normal path: events with the stopped pid $SC_EV, run files holding the secret $SC_SECRET"
[ "$SC_ALIVE" = yes ] && kill "$SC_LEFT" 2>/dev/null # the test's own recorded pid, only if the harness failed to stop it
c1_run scratch-text none "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0 E2E_STUB_SCRATCH=leave
SCT="$C1ENV"; SCTP="$C1P"
c1_run scratch-off none start acme/search#24 --no-pr --max-cost 5 -- LOKI_E10_PROVE_BY_RUNNING=0 E2E_STUB_SCRATCH=leave
SCO="$C1ENV"; SCOP="$C1P"
grep -q '^LOKI_SCRATCH= ' <<< "$SCT" && grep -q '^LOKI_SCRATCH= ' <<< "$SCO" && ! grep -qF 'Your scratch directory is' <<< "$SCTP$SCOP" && [ -z "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("scratch_cleanup") or "")' "$C1RUN/receipt.json" 2>/dev/null)" ] \
    && ok "run scratch: a text goal and LOKI_E10_PROVE_BY_RUNNING=0 get no LOKI_SCRATCH, no brief line and no receipt key" \
    || bad "run scratch: text goal env '$SCT', opt-out env '$SCO'"
# Q1 SCRATCH-OWNED: the harness proves ownership itself (the run's nonce in the environment, a working directory or a command-line path inside the scratch
# directory, or a parent that is the run's), never trusts the session's pids file, and never matches by the work tree. Every pid these legs start is stopped
# by the leg that started it, from its own handle.
SOU="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const w = await import(process.env.ROOT + "/loki-ts/src/runner/worker_proc.ts"), fs = await import("node:fs");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const mine = [], spawn = (cmd, o = {}) => { const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore", ...o }); mine.push(p); return p; };
const out = [];
try {
  const A = w.createSessionScratch(), B = w.createSessionScratch(), envA = { ...process.env, ...w.scratchSessionEnv(A) }, envB = { ...process.env, ...w.scratchSessionEnv(B) };
  // Exercise the review root when this test was launched with the run helper. Never trust a link, even in the test.
  const rtmp = process.env.LOKI_RUN_TMP || "", mark = rtmp + "/.loki-run-owned";
  if (/^\/(?:private\/)?tmp\/loki-run\.[A-Za-z0-9]{8}$/.test(rtmp) && fs.existsSync(mark)) {
    const d = fs.lstatSync(rtmp), m = fs.lstatSync(mark);
    if (d.isDirectory() && m.isFile() && m.size < 256 && (d.mode & 0o777) === 0o700 && (m.mode & 0o777) === 0o600 && d.uid === process.getuid() && m.uid === d.uid &&
        fs.realpathSync(rtmp) === rtmp && fs.readFileSync(mark, "utf8") === rtmp + "\n" &&
        (!A.dir.startsWith(rtmp + "/lk-") || !B.dir.startsWith(rtmp + "/lk-"))) throw Error("scratch escaped its private review directory");
  }
  // two-process backend: a launcher carrying the nonce and a child that dropped its environment (env -i), owned through its parent
  const launcher = spawn(["bash", "-c", "env -i /bin/sleep 297 & wait"], { env: envA }); await Bun.sleep(400);
  const kid = Number(Bun.spawnSync(["pgrep", "-P", String(launcher.pid)], { stdout: "pipe" }).stdout.toString().trim().split("\n")[0]);
  // a cut-off session: a daemon in its own session that kept the nonce, and no pids file at all
  spawn(["python3", "-I", "-c", "import os, sys, time\nif os.fork() == 0:\n    os.setsid()\n    open(sys.argv[1], \"w\").write(str(os.getpid())); time.sleep(296)\n", A.dir + "/daemon.pid"], { env: envA });
  await Bun.sleep(500); const daemon = Number(fs.readFileSync(A.dir + "/daemon.pid", "utf8"));
  // the second run: its daemon carries B s nonce and works in B s scratch
  const other = spawn(["sleep", "295"], { env: envB, cwd: B.dir });
  // a process the session listed in pids that is not provably the run s (no nonce, cwd elsewhere): left and reported
  const foreign = spawn(["sleep", "294"]); fs.writeFileSync(A.dir + "/pids", foreign.pid + "\n");
  await Bun.sleep(300);
  const r = w.cleanupSessionScratch(A, { termWaitMs: 1500 });
  const st = new Set(r.stopped.map((x) => x.pid)); await Bun.sleep(300); // Bun reaps the children of this test only once the event loop runs
  out.push([st.has(launcher.pid), st.has(kid) && r.stopped.find((x) => x.pid === kid)?.why === "child of an owned process", st.has(daemon), !alive(launcher.pid) && !alive(kid) && !alive(daemon)].join(","));
  out.push([alive(other.pid), !st.has(other.pid), alive(foreign.pid), r.left.some((x) => x.pid === foreign.pid && x.why === "left running, not proven ours"), r.removed, fs.existsSync(B.dir)].join(","));
  // a process that started before the session (a pid the session could name, or a reused one) is never touched, even with its cwd in scratch
  const old = spawn(["sleep", "293"], { cwd: B.dir }); await Bun.sleep(1200);
  const late = { ...B, since: Math.floor(Date.now() / 1000) + 1 }; await Bun.sleep(1200);
  const r2 = w.cleanupSessionScratch(late, { termWaitMs: 500 }); out.push([alive(old.pid), !r2.stopped.some((x) => x.pid === old.pid)].join(","));
  // a process the run owns that will not die keeps the directory, and says so
  const C = w.createSessionScratch(), stuck = spawn(["sleep", "292"], { cwd: C.dir }); await Bun.sleep(300);
  const r3 = w.cleanupSessionScratch(C, { signal: () => {}, termWaitMs: 300 });
  out.push([r3.removed, fs.existsSync(C.dir), /did not stop/.test(r3.kept ?? ""), alive(stuck.pid)].join(","));
  stuck.kill(); await Bun.sleep(300); w.cleanupSessionScratch(C, { termWaitMs: 300 }); w.cleanupSessionScratch(B, { termWaitMs: 500 });
  // the start-time parser: one or two spaces before a single-digit day
  out.push([w.lstartEpoch("Mon Nov  6 01:02:03 2026") === Math.floor(Date.UTC(2026, 10, 6, 1, 2, 3) / 1000), w.lstartEpoch("Mon Nov 6 01:02:03 2026") === w.lstartEpoch("Mon Nov  6 01:02:03 2026"), w.lstartEpoch("Mon Nov 16 01:02:03 2026") === Math.floor(Date.UTC(2026, 10, 16, 1, 2, 3) / 1000), w.lstartEpoch("garbage") === null].join(","));
} finally { for (const p of mine) { try { p.kill(); } catch {} } }
console.log(out.join(" | "));' 2>&1)"
[ "$SOU" = "true,true,true,true | true,true,true,true,true,true | true,true | false,true,true,true | true,true,true,true" ] \
    && ok "scratch owned: a launcher and its env-less child, and a cut-off session's setsid daemon with no pids file, are stopped by proven ownership; a second run's daemon and a listed pid that is not provably ours survive (the latter reported); a process from before the session is untouched; a process that will not die keeps the directory; the start-time parser reads single-digit days" \
    || bad "scratch owned units: $SOU"
# the next run: a scratch record whose worker is gone is cleaned up by ownership at the start of the next run (supervisor, cleanupStaleScratches). The
# stand-in daemon is python3, not /bin/sleep: macOS hides the environment of its own platform binaries from ps, so the nonce is never read there.
SOS="$(ROOT="$ROOT" SOL="$T/so-stale" bun --no-env-file --config=/dev/null -e '
const w = await import(process.env.ROOT + "/loki-ts/src/runner/worker_proc.ts"), fs = await import("node:fs"), path = await import("node:path");
const runDir = path.join(process.env.SOL, ".loki", "runs", "e10-old"); const s = w.createSessionScratch(runDir);
const dead = Bun.spawn(["true"]); await dead.exited; const rec = JSON.parse(fs.readFileSync(path.join(runDir, "scratch.json"), "utf8")); rec.worker_pid = dead.pid; fs.writeFileSync(path.join(runDir, "scratch.json"), JSON.stringify(rec));
const live = w.createSessionScratch(path.join(process.env.SOL, ".loki", "runs", "e10-live")); // its worker (this process) is alive: not touched
const d = Bun.spawn(["python3", "-I", "-c", "import time; time.sleep(291)"], { env: { ...process.env, ...w.scratchSessionEnv(s) }, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
const e = Bun.spawn(["sleep", "290"], { env: { ...process.env, ...w.scratchSessionEnv(live) }, stdout: "ignore", stderr: "ignore", stdin: "ignore" }); await Bun.sleep(300);
const r = w.cleanupStaleScratches(path.join(process.env.SOL, ".loki")); await Bun.sleep(300);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
console.log([r.length, r[0]?.stopped.some((x) => x.pid === d.pid), !fs.existsSync(s.dir), alive(e.pid), fs.existsSync(live.dir)].join(","));
d.kill(); e.kill(); w.cleanupSessionScratch(live, { termWaitMs: 300 });' 2>&1)"
[ "$SOS" = "1,true,true,true,true" ] && ok "scratch owned: the next run cleans up a record whose worker is gone (by ownership) and leaves a live run's record alone" || bad "scratch owned stale record: $SOS"
# Q1 SCRATCH-FINAL: ps runs with TZ=UTC and lstartEpoch reads UTC, so a user TZ far from the system's (Kiritimati, UTC+14) still finds an owned daemon
# and still leaves a process from before the session alone; the record holds each process's base name, pid, port and why, never its arguments.
SOTZ="$(ROOT="$ROOT" TZ=Pacific/Kiritimati bun --no-env-file --config=/dev/null -e '
const w = await import(process.env.ROOT + "/loki-ts/src/runner/worker_proc.ts");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const mine = [], spawn = (cmd, o = {}) => { const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore", ...o }); mine.push(p); return p; };
try {
  const A = w.createSessionScratch(), pre = spawn(["sleep", "288"], { cwd: A.dir }); await Bun.sleep(1200);
  const S = { ...A, since: Math.floor(Date.now() / 1000) }; await Bun.sleep(1100);
  const d = spawn(["/bin/sh", "-c", "sleep 287; :", "x", "--password=hunter2secretvalue"], { cwd: A.dir }); await Bun.sleep(400);
  const r = w.cleanupSessionScratch(S, { termWaitMs: 1500 }); await Bun.sleep(300);
  const rec = JSON.stringify(r), names = r.stopped.map((x) => Object.keys(x).sort().join("+") + "=" + x.name);
  console.log([r.stopped.some((x) => x.pid === d.pid), !alive(d.pid), alive(pre.pid), !r.stopped.some((x) => x.pid === pre.pid), !rec.includes("hunter2secretvalue") && !rec.includes("--password"), names.includes("name+pid+port+why=sh")].join(","));
  pre.kill(); await Bun.sleep(200); w.cleanupSessionScratch(A, { termWaitMs: 300 });
} finally { for (const p of mine) { try { p.kill(); } catch {} } }' 2>&1)"
[ "$SOTZ" = "true,true,true,true,true,true" ] && ok "scratch final: with TZ set 14 hours from UTC the cleanup still stops an owned daemon and leaves a pre-session process alone; the record names it by base name, pid, port and why, never its arguments" \
    || bad "scratch final TZ and record: $SOTZ"
# e2e: an unrelated process started in the work tree during the session survives; a SIGINT to the run still stops what the session left in scratch
SOR="$T/so-intree"; make_repo "$SOR" 0
(cd "$SOR" && exec env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" \
    E2E_STUB_LOG="$T/so-intree-stub.log" E2E_STUB_MODE=done E2E_STUB_SCRATCH=leave E2E_STUB_SCRATCH_PID_LOG="$T/so-intree.left" E2E_STUB_SLEEP=3 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
    bash "$ROOT/bin/loki" start acme/search#24 --no-pr --max-cost 5 </dev/null >"$T/so-intree.out" 2>&1) & SOP=$!
for i in $(seq 1 900); do [ -s "$T/so-intree.left" ] && break; sleep 0.1; done
(cd "$SOR" && exec sleep 289 >/dev/null 2>&1 </dev/null) & SOT=$!
wait "$SOP" 2>/dev/null; SOL="$(cat "$T/so-intree.left" 2>/dev/null)"
so_alive() { python3 -I -c 'import os, sys
try: os.kill(int(sys.argv[1]), 0); print("yes")
except Exception: print("no")' "$1"; }
[ -n "$SOL" ] && [ "$(so_alive "$SOL")" = no ] && [ "$(so_alive "$SOT")" = yes ] \
    && ok "scratch owned e2e: the session's process in scratch is stopped; a process started in the work tree during the session (not the run's) survives" || bad "scratch owned e2e: left '$SOL' alive $(so_alive "$SOL"), in-tree '$SOT' alive $(so_alive "$SOT")"
python3 -I -c 'import os, signal, sys; os.kill(int(sys.argv[1]), signal.SIGTERM)' "$SOT" 2>/dev/null
SOI="$T/so-intr"; make_repo "$SOI" 0
(cd "$SOI" && exec env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" \
    E2E_STUB_LOG="$T/so-intr-stub.log" E2E_STUB_MODE=done E2E_STUB_SCRATCH=leave E2E_STUB_SCRATCH_PID_LOG="$T/so-intr.left" E2E_STUB_SLEEP=120 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" \
    bash "$ROOT/bin/loki" start acme/search#24 --no-pr --max-cost 5 </dev/null >"$T/so-intr.out" 2>&1) & SOP=$!
for i in $(seq 1 900); do [ -s "$T/so-intr.left" ] && break; sleep 0.1; done
sleep 1; python3 -I -c 'import os, signal, sys; os.kill(int(sys.argv[1]), signal.SIGINT)' "$SOP"
for i in $(seq 1 300); do [ "$(so_alive "$SOP")" = no ] && break; sleep 0.1; done; wait "$SOP" 2>/dev/null
SOL="$(cat "$T/so-intr.left" 2>/dev/null)"
[ -n "$SOL" ] && [ "$(so_alive "$SOL")" = no ] && ok "scratch owned e2e: after SIGINT to the run the session's process in scratch is stopped" || bad "scratch owned e2e (interrupt): left '$SOL' alive $(so_alive "$SOL")"
SOIRUN="$(dirname "$(ls "$SOI"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)")"
SOIEV="$(python3 -I -c 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if l.strip() and json.loads(l).get("type") == "scratch.cleanup"))' "$SOIRUN/events.jsonl" 2>/dev/null)"
[ "${SOIEV:-0}" -ge 1 ] && [ "$(grep -rl "e2escratchsecret" "$SOIRUN" 2>/dev/null | wc -l | tr -d ' ')" = 0 ] \
    && ok "scratch final: a cancelled run writes the scratch.cleanup event, with no secret-looking argument in any run file" || bad "scratch final cancelled path: scratch.cleanup events $SOIEV"
[ -n "$SOL" ] && [ "$(so_alive "$SOL")" = yes ] && python3 -I -c 'import os, signal, sys; os.kill(int(sys.argv[1]), signal.SIGTERM)' "$SOL"

# --- Haiku arm: H1 (a LOKI_SPEC_CONFLICT citing no test is an unfinished implement reply on an issue run on claude; LOKI_E10_CONFLICT_NEEDS_TEST=0 opts out)
# and the two measurement knobs (LOKI_E10_COMPACT_WINDOW=off, LOKI_E10_TIME_NOTE=0), default unchanged.
H1U="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cr = await import(process.env.ROOT + "/loki-ts/src/util/conflict_resume.ts"), pv = await import(process.env.ROOT + "/loki-ts/src/runner/providers.ts"), rc = await import(process.env.ROOT + "/loki-ts/src/util/run_cap.ts");
const rows = (await Bun.file(process.env.ROOT + "/tests/min/fixtures/e2e/s1b/conflict-reasons.txt").text()).split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split("\t"));
const wrong = rows.filter(([want, reason]) => (want === "test") !== cr.citesTestFile(reason)).length;
console.log([rows.length, rows.filter(([w]) => w === "test").length, wrong, JSON.stringify(pv.compactWindowSettings("claude-haiku-5-5", false, {})), JSON.stringify(pv.compactWindowSettings("claude-haiku-5-5", false, { LOKI_E10_COMPACT_WINDOW: "off" }) ?? null), JSON.stringify(pv.compactWindowSettings("claude-sonnet-5-5", false, { LOKI_E10_COMPACT_WINDOW: "off" }) ?? null), rc.timeNoteOn({}), rc.timeNoteOn({ LOKI_E10_TIME_NOTE: "0" }), cr.conflictNeedsTestOn({}), cr.conflictNeedsTestOn({ LOKI_E10_CONFLICT_NEEDS_TEST: "1" })].join(" "));
' 2>&1)"
[ "$H1U" = '11 7 0 {"autoCompactWindow":100000} null null true false false true' ] \
    && ok "Haiku arm unit: the 7 stored conflict reasons that cite a test read as conflicts and the 4 that cite none as unfinished; LOKI_E10_COMPACT_WINDOW=off drops only the Haiku 100K window; LOKI_E10_TIME_NOTE=0 and LOKI_E10_CONFLICT_NEEDS_TEST=0 parse" \
    || bad "Haiku arm unit gave: $H1U"
h1_facts() { # resumes, -r sessions, implement exit, outcome
    local ev="$C1RUN/events.jsonl" n_res n_r iex outc
    n_res="$(grep -c '"type":"s1b.resumed"' "$ev" 2>/dev/null)"; n_r="$(grep -c 'impl-r"' "$ev" 2>/dev/null)"
    iex="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"].get("exit") for l in open(sys.argv[1]) if "\"stage.completed\"" in l and "\"implement\"" in l), "none"))' "$ev" 2>/dev/null)"
    outc="$(sed -n 's/^Outcome: *//p' <<< "$OUT")"; outc="${outc%%$'\n'*}"
    printf '%s|%s|%s|%s' "$n_res" "$n_r" "$iex" "$outc"
}
c1_run h1-issue none start acme/search#24 --no-pr --max-cost 5 -- E2E_STUB_NOFINISH=conflict LOKI_E10_CONFLICT_NEEDS_TEST=1; H1A="$(h1_facts)"
c1_run h1-off none start acme/search#24 --no-pr --max-cost 5 -- E2E_STUB_NOFINISH=conflict; H1B="$(h1_facts)"
c1_run h1-cited none start acme/search#24 --no-pr --max-cost 5 -- E2E_STUB_NOFINISH=conflictcited LOKI_E10_CONFLICT_NEEDS_TEST=1; H1C="$(h1_facts)"
c1_run h1-text none "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0 E2E_STUB_NOFINISH=conflict LOKI_E10_CONFLICT_NEEDS_TEST=1; H1D="$(h1_facts)"
echo "    H1 (resumes|-r sessions|implement exit|outcome): issue $H1A; opt-out $H1B; cited $H1C; text goal $H1D"
case "$H1A" in "1|0|done|"*) ok "H1: on an issue run a conflict citing no test gets no conflict correction (-r) and exactly one S1b resume, which finishes; never SPEC_CONFLICT" ;; *) bad "H1 issue run gave $H1A (want 1|0|done|...)" ;; esac
case "$H1B" in "0|"[1-9]*"|spec_conflict|"*) ok "H1: off by default (LOKI_E10_CONFLICT_NEEDS_TEST unset) keeps today's path (the -r correction, then the conflict is believed)" ;; *) bad "H1 opt-out gave $H1B (want 0|>0|spec_conflict|...)" ;; esac
case "$H1C" in "0|"[1-9]*"|spec_conflict|"*) ok "H1: a conflict citing a test (calc.test.ts:3) behaves exactly as today" ;; *) bad "H1 cited conflict gave $H1C (want 0|>0|spec_conflict|...)" ;; esac
case "$H1D" in "0|"[1-9]*"|spec_conflict|"*) ok "H1: a text goal keeps today's conflict path (issue runs only)" ;; *) bad "H1 text goal gave $H1D (want 0|>0|spec_conflict|...)" ;; esac
c1_run tn-nb none "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0; TNNB="$C1P"
! grep -qF "Time budget: about" <<< "$TNNB" && grep -qF -- "- Never kill processes." <<< "$TNNB" && ok "NO-DEFAULT-BUDGET: with no time limit the implement prompt has no time-budget sentence; the rules are unchanged" || bad "NO-DEFAULT-BUDGET: the no-limit implement prompt has a time sentence ($(grep -c 'Time budget' <<< "$TNNB"))"
# the knob measures the time note under today's time limit
c1_run tn-default none "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0 LOKI_E10_DEFAULT_BUDGETS=1; TN0="$C1P"; TNSIG0="$(python3 -I "$ROOT/tests/min/fixtures/e2e/s1b/sig.py" "$C1RUN" "$T/c1-tn-default" 2>&1 | sed 's/; brief=.*//')"
c1_run tn-off none "add a multiply(a, b) function to calc.ts" --no-pr -- LOKI_E10_ONE_ROAD=0 LOKI_E10_TIME_NOTE=0 LOKI_E10_DEFAULT_BUDGETS=1; TN1="$C1P"; TNSIG1="$(python3 -I "$ROOT/tests/min/fixtures/e2e/s1b/sig.py" "$C1RUN" "$T/c1-tn-off" 2>&1 | sed 's/; brief=.*//')"
grep -qF "Time budget: about" <<< "$TN0" && ! grep -qF "Time budget: about" <<< "$TN1" && grep -qF -- "- Never kill processes." <<< "$TN1" && [ "$TNSIG0" = "$TNSIG1" ] \
    && ok "Haiku arm: LOKI_E10_TIME_NOTE=0 drops only the time-budget sentence from the implement prompt; the rules, stage order and receipt keys are unchanged" \
    || bad "Haiku arm: time-note knob: default has the sentence $(grep -c 'Time budget' <<< "$TN0"), knob has it $(grep -c 'Time budget' <<< "$TN1"), signatures equal $([ "$TNSIG0" = "$TNSIG1" ] && echo yes || echo no)"

# COMPACT CARD (LOKI_E10_COMPACT_CARD=1, SDK route): the SessionStart(compact) hook re-sends the task card plus Loki's progress block and records a marker;
# PostCompact records how many acceptance lines the summary kept. Unit only: the stub CLI never compacts.
CCU="$(cd "$ROOT/loki-ts" && G="$T/cc-repo" && mkdir -p "$G" && git -C "$G" init -q && printf 'a\n' > "$G/a.txt" && git -C "$G" add a.txt && git -C "$G" -c user.name=t -c user.email=t@example.invalid commit -qm base && printf 'b\n' >> "$G/a.txt" && mkdir -p "$T/cc-run" && printf '{"type":"proof.rerun","data":{"exit":0,"proved":2,"failed":1}}\n{"type":"acceptance.round","data":{"met":1,"unmet":2}}\n' > "$T/cc-run/events.jsonl" && env -u LOKI_ITERATION LOKI_DIR="$T/cc-loki" CCG="$G" CCR="$T/cc-run" bun --no-env-file --config=/dev/null -e '
const cc = await import("./src/runner/compact_card.ts"), fs = await import("node:fs");
const card = cc.taskCardText({ title: "Fix the pager", asks: Array.from({ length: 60 }, (_, i) => "ask number " + i + " " + "x".repeat(60)), sites: [{ symbol: "paginate", path: "src/p.ts", line: 3 }], briefPath: "/r/implement-brief.txt", finishRule: "End with LOKI_DONE." });
const base = (await import("node:child_process")).execSync("git -C " + process.env.CCG + " rev-parse HEAD").toString().trim();
const env = { LOKI_E10_TASK_CARD: card, LOKI_E10_CARD_BASE: base, LOKI_E10_CARD_RUN_DIR: process.env.CCR };
const h = cc.createCompactCardHook(process.env.CCG, env), pc = cc.createPostCompactRecordHook(process.env.CCG, env);
const tok = "gh" + "p_" + "Zq8Wv7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf9Ed8Cb7", said = JSON.stringify(await cc.createCompactCardHook(process.env.CCG + "/none", { ...env, LOKI_E10_TASK_CARD: "log in with " + tok })({ source: "compact" }));
const pr = await import("./src/engine10/proof_rerun.ts"), sd = fs.mkdtempSync(process.env.LOKI_DIR + "-kit"); pr.writeProofKit(sd, ["use " + tok]);
const files = fs.readFileSync(sd + "/acceptance.txt", "utf8"), masked = !(said + files).includes(tok) && said.includes("log in with [REDACTED") && files.split("[REDACTED").length === 2;
fs.rmSync(process.env.LOKI_DIR + "/metrics", { recursive: true, force: true });
const startup = await h({ source: "startup" }), comp = await h({ source: "compact" }), ctx = comp.hookSpecificOutput?.additionalContext ?? "";
await pc({ trigger: "auto", compact_summary: "kept: ask number 1 " + "x".repeat(60) + " and nothing else" });
const marks = fs.readFileSync(process.env.LOKI_DIR + "/metrics/compact-card-0.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const src = fs.readFileSync("./src/runner/providers.ts", "utf8");
console.log([card.length <= cc.CARD_MAX_CHARS, card.includes("more acceptance lines in $LOKI_SCRATCH/acceptance.txt"), JSON.stringify(startup), ctx.startsWith(card), ctx.includes("a.txt | 1 +"), ctx.includes("2 PROVED, 1 FAILED"), ctx.includes("1 line(s) met, 2 not met"), marks.map((m) => m.kind).join("+"), marks[1].acceptance_kept + "/" + (marks[1].acceptance_total > 10), cc.compactCardOn({}), cc.compactCardOn({ LOKI_E10_COMPACT_CARD: "1" }), src.includes("SessionStart: [{ matcher: \"compact\", hooks: [createCompactCardHook(call.cwd)] }]"), masked].join(" "));
' 2>&1)"
[ "$CCU" = 'true true {} true true true true card_injected+post_compact 1/true false true true true' ] \
    && ok "compact card unit: the card stays under 2,000 characters (extra acceptance lines point at acceptance.txt); the hook answers only a compact start, with the card plus Loki's diff stat and its last proof run and acceptance round; it records card_injected and post_compact markers and how many acceptance lines the summary kept; off unless LOKI_E10_COMPACT_CARD=1; wired on the SDK route; a token in the task is masked in the card, the memory file and acceptance.txt (#741)" \
    || bad "compact card unit gave: $CCU"

# --- split repair: a list detail is repaired, any other refusal is re-asked once with the exact error ------------------------
# FireLater#24 (v11.116.0): one 520-character acceptance criterion refused the whole split and the epic ran as one 413 s session.
SPLITR="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const r = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const fl = JSON.stringify({ slices: [{ id: "s1", title: "backend", acceptance: ["x".repeat(520), "", "  ", ...Array.from({ length: 24 }, (_, i) => "c" + i)], files: ["src/a.ts", "y".repeat(600)] }, { id: "s2", title: "ui", acceptance: ["ok"], depends_on: ["s1", "s1"] }] });
const p = m.parseDecomposition(fl), out = [p.ok, p.ok && p.slices[0].acceptance.length, p.ok && p.slices[0].acceptance[0].length, p.ok && p.slices[0].acceptance[19] === "c18; c19; c20; c21; c22; c23", p.ok && p.slices[1].depends_on.join(","), p.ok && p.slices[0].files.join(",")];
const many = m.parseDecomposition(JSON.stringify({ slices: [{ id: "s1", title: "a", acceptance: ["x"], files: Array.from({ length: 53 }, (_, i) => "f" + i + ".ts") }, { id: "s2", title: "b", acceptance: ["y"] }] }));
out.push(p.ok && p.slices[0].files_dropped, many.ok && many.slices[0].files.length + "+" + many.slices[0].files_dropped, many.ok && m.sliceTask("acme/x", { number: 1, title: "t", body: "", labels: [] }, many.slices[0], 0, 2, null).includes("3 more paths were listed for this slice and dropped"), many.ok && many.slices[1].files_dropped === undefined);
const notes = []; let calls = 0;
const d = { out: () => {}, decompose: async (_s, _i, _r, note) => { calls++; notes.push(note ?? ""); return calls === 1 ? JSON.stringify({ slices: [{ id: "s1", title: "a", acceptance: [] }, { id: "s2", title: "b", acceptance: ["x"] }] }) : fl; } };
const q = await r.splitWithReask(d, "acme/x", { number: 1, title: "t", body: "b", labels: [] }, "large");
out.push(q.ok, calls, (notes[1] ?? "").includes("s1: acceptance must be a list"));
console.log(out.join(" "));
' 2>&1)"
[ "$SPLITR" = "true 20 520 true s1 src/a.ts 1 50+3 true true true 2 true" ] && ok "split repair: a 520-char criterion is kept whole, empties dropped, 25 criteria merged to 20 with no text lost, a 600-char path dropped, duplicate deps dropped, dropped paths counted and named in the slice task; an empty acceptance list is re-asked once with the exact error" \
    || bad "split repair gave: $SPLITR (want: true 20 520 true s1 src/a.ts 1 50+3 true true true 2 true)"

# --- split reply (fl24, FireLater#24 on v11.139.0): the Write was denied, the 11 KB split rode a reply whose 4096-character tail cut it, and the same
# refusal ("no JSON object in the reply") was paid twice ($1.70). Synthetic reply: a fenced split, then prose past 4096 characters.
SPLITF="$(ROOT="$ROOT" D="$T/splitreply" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts"), r = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts"), fs = await import("node:fs");
const d = process.env.D; fs.mkdirSync(d, { recursive: true });
const split = JSON.stringify({ slices: [{ id: "s1", title: "backend", acceptance: ["a".repeat(5000)] }, { id: "s2", title: "ui", acceptance: ["b"], depends_on: ["s1"] }] });
const reply = "Planning.\n\n```json\n" + split + "\n```\n\nI checked it twice:\n\n```json\n" + split + "\n```\n\n" + "Cleanup: nothing started.\n".repeat(200);
fs.writeFileSync(d + "/log.txt", reply);
const out = [];
out.push(m.parseDecomposition(reply.slice(-4096)).ok, m.parseDecomposition(reply).ok); // the tail alone has no JSON; the whole reply has the split
fs.writeFileSync(d + "/out.json", split);
const src = (o, l, s) => m.decomposeReply(o, l, s).source;
out.push(src(d + "/out.json", d + "/log.txt", "tail"), src(d + "/none.json", d + "/log.txt", "tail"), src(d + "/none.json", d + "/nolog.txt", "tail"), src(d + "/none.json", d + "/nolog.txt", ""));
out.push(m.parseDecomposition(m.decomposeReply(d + "/none.json", d + "/log.txt", reply.slice(-4096)).text).ok);
let calls = 0; const q = await r.splitWithReask({ out: () => {}, decompose: async () => { calls++; return "A hook blocked the file write."; } }, "acme/x", { number: 1, title: "t", body: "b", labels: [] }, "large");
out.push(q.ok, calls, !q.ok && /not re-asked/.test(q.reason));
console.log(out.join(" "));
' 2>&1)"
[ "$SPLITF" = "false true file log summary none true false 1 true" ] && ok "split reply: a split past the 4096-character tail is read from the whole session log (file, then log, then tail); a reply with no JSON at all is refused once, not re-asked" \
    || bad "split reply gave: $SPLITF (want: false true file log summary none true false 1 true)"

# --- split brief: a criterion that replaces behavior an existing test asserts must name that test (FireLater#24 s1, v11.127.0) ---------
# s1 said "use ranked full-text search instead of ILIKE" and "existing issues tests still pass" without naming issues.test.ts:191, which asserts ILIKE;
# the implementer treats an unnamed existing test as read-only and stopped SPEC_CONFLICT after $0.13, skipping s2-s4. The brief now tells the splitter.
BRIEF="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const b = m.decomposeBrief("asklokesh/FireLater", { number: 24, title: "Advanced search", body: "Full-text search with ranking replacing ILIKE filtering", labels: [] }, "13 parts", "/tmp/x.json");
console.log([b.includes("search the repository" + String.fromCharCode(39) + "s tests for it"), b.includes("put that test file in the slice" + String.fromCharCode(39) + "s files"), b.includes("Never write \"existing tests still pass\" for behavior the slice replaces")].join(" "));
' 2>&1)"
[ "$BRIEF" = "true true true" ] && ok "split brief: tells the splitter to name and update an existing test that asserts replaced behavior, never to promise it still passes" \
    || bad "split brief gave: $BRIEF (want: true true true)"
# FireLater#24 s3/s4: the splitter wrote "cd frontend && npm run test passes" for a frontend suite already red on the base; both slices stopped SPEC_CONFLICT. The brief now forbids whole-suite criteria.
BRIEF2="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const m = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const b = m.decomposeBrief("asklokesh/FireLater", { number: 24, title: "Advanced search", body: "Search UI", labels: [] }, "13 parts", "/tmp/x.json");
console.log([b.includes("Never write a criterion that requires a whole test suite, lint or build to pass"), b.includes("npm run test passes"), b.includes("no new failures"), b.includes("already present on the base commit")].join(" "));
' 2>&1)"
[ "$BRIEF2" = "true true true true" ] && ok "split brief: forbids whole-suite criteria (npm run test passes) and asks for the slice's own checks plus no new failures" \
    || bad "split brief (suite criteria) gave: $BRIEF2 (want: true true true true)"

# --- backlog: a large issue in `loki backlog` runs and splits through the same MASS-2 path, never a drafted spec -------
B="$T/backlog"
make_repo "$B" 0
git -C "$B" remote add origin https://github.com/acme/search.git
cat > "$T/launch-start" <<EOF
#!/usr/bin/env bash
# The real engine on the backlog's issue ref; --no-pr because the stub gh cannot open PRs.
exec bash "$ROOT/bin/loki" start "\$1" --no-pr --max-cost 5
EOF
chmod +x "$T/launch-start"
LOKI_ISSUE_WHOLE_FIRST=0 E2E_STUB_PROOF=off LOKI_BACKLOG_LAUNCHER="$T/launch-start" LOKI_BUDGET_PER_DAY_USD=0.001 E2E_STUB_USAGE=2000 E2E_STUB_MODE=slice E2E_STUB_SPLIT="$SPLIT" \
    run_loki "$B" "$T/backlog-stub.log" backlog acme/search --issues 25,24 --concurrency 1
BLOG="$(cat "$B-backlog/logs/issue-25.log" 2>/dev/null)"
printf '%s\n' "$OUT" | grep -E '^backlog: #2[45]' | sed 's/^/    backlog: /'
printf '%s\n' "$BLOG" | grep -E '^(loki:|#25|Outcome:|Reason:|Cost:)' | sed 's/^/    backlog child: /'
[ "$RC" -eq 1 ] && ok "backlog run exits 1 (a NOT PROVEN item without a PR and a day-cap stop are not success)" || { bad "backlog run exited $RC"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
grep -q '^backlog: #25 NOT PROVEN: slice s1: NOT PROVEN' <<< "$OUT" && ok "backlog: two NOT PROVEN slices read NOT PROVEN, not VERIFIED" || bad "backlog: #25 status is $(printf '%s\n' "$OUT" | grep '^backlog: #25 [A-Z]' | tail -1)"
child_usd="$(printf '%s\n' "$BLOG" | sed -n 's/^Cost: *\(partial: \)\{0,1\}\$\([0-9.]*\).*/\2/p' | head -1)"
day_usd="$(python3 -I -c 'import datetime,json,os,sys; print(json.load(open(os.path.expanduser("~/.loki/backlog-spend.json"))).get(datetime.date.today().isoformat(), ""))' 2>/dev/null)"
echo "    ledger: split Cost line \$${child_usd:-none}, day ledger today \$${day_usd:-none}"
python3 -I -c 'import sys; a, b = sys.argv[1], sys.argv[2]; sys.exit(0 if a and b and float(a) > 0 and abs(float(a) - float(b)) < 1e-6 else 1)' "${child_usd:-}" "${day_usd:-}" \
    && ok "backlog: the split item's summed slice cost is added to the day ledger" || bad "backlog: day ledger (${day_usd:-none}) does not hold the split cost (${child_usd:-none})"
grep -q '^backlog: #24 BUDGET_STOP: daily budget \$0.00 reached' <<< "$OUT" && [ ! -e "$B-backlog/logs/issue-24.log" ] \
    && ok "backlog: the day cap, reached by the split's cost, stops the next launch (#24 never starts)" || bad "backlog: #24 was not stopped by the day cap: $(printf '%s\n' "$OUT" | grep '^backlog: #24' | tail -1)"
has "backlog: the label-only epic is large by the shared rule and runs (no drafted spec)" "$OUT" "backlog: #25 implement Calculator v2 umbrella | large (label epic); runs split into slices"
[ ! -d "$B/.loki/specs" ] && ok "backlog: no spec drafted for the large issue" || bad "backlog: a spec was drafted for the large issue"
has "backlog child: the same rule sizes it large at start" "$BLOG" "acme/search#25 sizes large (label epic: decompose)"
has "backlog child: takes the MASS-2 split path (model split used)" "$BLOG" "#25 split into 2 slices: s1, s2<-s1"
grep -q '^#25 s2 running (stacked on loki/e10-' <<< "$BLOG" && ok "backlog child: s2 runs stacked on s1, each slice its own run" || bad "backlog child: slices did not run stacked"

# --- backlog, whole route (the default): the large #24 child is one whole-issue run, and triage says so ---------------------------------------
B2="$T/backlog-whole"
make_repo "$B2" 0
git -C "$B2" remote add origin https://github.com/acme/search.git
LOKI_BACKLOG_LAUNCHER="$T/launch-start" E2E_STUB_MODE=done run_loki "$B2" "$T/backlog-whole-stub.log" backlog acme/search --issues 24 --concurrency 1
B2LOG="$(cat "$B2-backlog/logs/issue-24.log" 2>/dev/null)"
printf '%s\n' "$B2LOG" | grep -E '^(loki:|Outcome:)' | sed 's/^/    backlog whole child: /'
grep -q 'backlog: #24 implement .*| large (structure: .*); runs as one run$' <<< "$OUT" && grep -Eq '^Outcome: ' <<< "$B2LOG" \
    && ! grep -q 'sizes large' <<< "$B2LOG" && [ -z "$(find "$B2" "$B2-backlog" -name epic.json 2>/dev/null)" ] \
    && ok "backlog whole: the large #24 is triaged 'runs as one run' and its child is one whole-issue run (no split session, no slices)" \
    || { bad "backlog whole: triage or child run split (rc $RC)"; printf '%s\n' "$OUT" | grep '^backlog: #24' | sed 's/^/    | /'; printf '%s\n' "$B2LOG" | tail -6 | sed 's/^/    | /'; }

# --- loki issues run, whole route: its whole-issue child no longer splits on its own (supervisor.ts); =0 shows the split it did before -----------
# A gh shim lists #24 and no open PRs; the origin is a local bare repo, so the child's PR publishes offline.
mkdir -p "$T/bin-ir"
cat > "$T/bin-ir/gh" <<GH
#!/usr/bin/env bash
case "\${1:-} \${2:-}" in
  "issue list") python3 -I -c 'import json, os; print(json.dumps([{"number": 24, "title": os.environ["EPIC_TITLE"], "body": os.environ["EPIC_BODY"], "labels": [{"name": "enhancement"}]}]))'; exit 0 ;;
  "pr list") echo '[]'; exit 0 ;;
esac
exec "$T/bin/gh" "\$@"
GH
chmod +x "$T/bin-ir/gh"
ir_run() { # ir_run <dir> [VAR=value...]: `loki issues run acme/search --yes --parallel 1` on the stub provider; sets RC and OUT
    local d="$1"; shift
    make_repo "$d" 0; git init -q --bare "$d-origin.git"; git -C "$d" remote add origin "$d-origin.git"; git -C "$d" push -q origin main
    OUT="$(cd "$d" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED \
        LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin-ir:$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$d-stub.log" E2E_STUB_MODE=done E2E_STUB_SPLIT="$SPLIT" \
        LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" "$@" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" issues run acme/search --yes --parallel 1 2>&1)"
    RC=$?
}
ir_run "$T/issues-whole"
IRW_EV="$(find "$T/issues-whole/.loki" -name events.jsonl 2>/dev/null | grep -c .)"; IRW_EP="$(find "$T/issues-whole/.loki" -name epic.json 2>/dev/null | grep -c .)"
printf '%s\n' "$OUT" | grep -E '^#24 ' | sed 's/^/    issues run whole: /'
ir_run "$T/issues-split" LOKI_ISSUE_WHOLE_FIRST=0
IRS_EP="$(find "$T/issues-split/.loki" -name epic.json 2>/dev/null | grep -c .)"
printf '%s\n' "$OUT" | grep -E '^#24 ' | sed 's/^/    issues run (=0): /'
[ "$IRW_EV" = 1 ] && [ "$IRW_EP" = 0 ] && [ "$IRS_EP" -ge 1 ] \
    && ok "issues run: by default its whole-issue child for the large #24 is one engine run (1 run, no split); under LOKI_ISSUE_WHOLE_FIRST=0 that same child splits on its own ($IRS_EP epic record)" \
    || bad "issues run: default child runs $IRW_EV, epic records $IRW_EP (want 1 and 0); =0 epic records $IRS_EP (want >= 1)"

# --- PR mode: a split in the default PR mode ends in ONE PR for the issue, and backlog counts its NOT PROVEN as done -------
P="$T/prmode"
make_repo "$P" 0
git init -q --bare "$T/prmode-origin.git"
git -C "$P" remote add origin "$T/prmode-origin.git"
git -C "$P" push -q origin main
LOKI_ISSUE_WHOLE_FIRST=0 E2E_STUB_PROOF=off E2E_STUB_MODE=slice E2E_STUB_SPLIT="$SPLIT" run_loki "$P" "$T/prmode-stub.log" start acme/search#25 --max-cost 5
printf '%s\n' "$OUT" | grep -E '^(#25 s[12] (NOT PROVEN|VERIFIED)|Outcome:|Reason:|PR:|Cost:)' | sed 's/^/    pr mode: /'
npr="$(printf '%s\n' "$OUT" | grep -cE '^PR: +local:///.+#loki/')"
[ "$npr" = 1 ] && grep -Eq '^PR: +local:///.+#loki/25-combined$' <<< "$OUT" && grep -Eq '^Combined: +2 slices in one PR on loki/25-combined$' <<< "$OUT" \
    && [ "$(git --git-dir="$T/prmode-origin.git" log --reverse --format=%s main..loki/25-combined 2>/dev/null | tr '\n' '|')" = "s1: search backend|s2: search UI|" ] \
    && ok "pr mode: the split ends in one PR for the issue (loki/25-combined, one commit per slice), not one per slice" || { bad "pr mode: $npr PR line(s), want 1 combined (exit $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
PRSTATUS="$(printf '%s' "$OUT" | python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import backlog; ok, st, usd = backlog.parse_result(int(sys.argv[2]), sys.stdin.read()); print("%s %s" % (ok, st))' "$ROOT/autonomy/lib" "$RC" 2>&1)"
echo "    pr mode: backlog reads: $PRSTATUS"
case "$PRSTATUS" in "True NOT PROVEN, PR local:///"*"#loki/25-combined") ok "pr mode: backlog counts the NOT PROVEN split with its combined PR as done" ;; *) bad "pr mode: backlog reads the PR-mode split as: $PRSTATUS" ;; esac
# stranded <repo> <origin.git> <pr branch>: every loki/* branch (local or on the origin) with a line it changed against main that the PR branch lacks,
# i.e. finished work outside the one PR (P8). The PR branch may rebuild commits (one commit per slice), so lines are compared, not commit ids.
stranded() {
    local repo="$1" origin="$2" pr="$3" b gd
    for gd in "$repo/.git" "$origin"; do
        for b in $(git --git-dir="$gd" for-each-ref --format='%(refname:short)' refs/heads/loki/); do
            [ "$b" = "$pr" ] && continue
            git --git-dir="$gd" cat-file -e "$pr" 2>/dev/null || git --git-dir="$gd" fetch -q "$origin" "$pr:refs/q1/pr" 2>/dev/null
            local prref="$pr"; git --git-dir="$gd" cat-file -e "$pr" 2>/dev/null || prref=refs/q1/pr
            [ -n "$(git --git-dir="$gd" log --format=%H "main..$b" 2>/dev/null)" ] || continue
            python3 -I - "$gd" "$b" "$prref" <<'PY' || printf '%s ' "$(basename "$gd"):$b"
import subprocess, sys
gd, b, pr = sys.argv[1:4]
g = lambda *a: subprocess.run(["git", "--git-dir=" + gd, *a], capture_output=True, text=True).stdout
for f in g("diff", "--name-only", "main..." + b).split():
    mine = [l[1:] for l in g("diff", "-U0", "main..." + b, "--", f).splitlines() if l.startswith("+") and not l.startswith("+++")]
    have = g("show", pr + ":" + f).splitlines()
    if any(l not in have for l in mine): sys.exit(1)
PY
        done
    done
}
SPLITSTRAND="$(stranded "$P" "$T/prmode-origin.git" loki/25-combined)"
[ -z "$SPLITSTRAND" ] && ok "pr mode (split route, LOKI_ISSUE_WHOLE_FIRST=0): no finished slice work is left on a branch outside the one combined PR" || bad "pr mode (split route): work outside the PR on: $SPLITSTRAND"

# --- PR mode, whole route (the default): the structural epic #24 ends in exactly ONE PR and leaves no finished commit on any other branch (P8) ---
PW="$T/prmode-whole"
make_repo "$PW" 0
git init -q --bare "$T/prmode-whole-origin.git"
git -C "$PW" remote add origin "$T/prmode-whole-origin.git"
git -C "$PW" push -q origin main
E2E_STUB_MODE=done E2E_STUB_LINECHECK_FILE="$EPIC_MET" run_loki "$PW" "$T/prmode-whole-stub.log" start acme/search#24 --max-cost 5
printf '%s\n' "$OUT" | grep -E '^(Outcome:|PR:|Cost:)' | sed 's/^/    pr mode whole: /'
wpr="$(printf '%s\n' "$OUT" | grep -E '^PR: +local:///' | sed -E 's/.*#//; s/ \(draft\)$//')"
WSTRAND="$( [ -n "$wpr" ] && stranded "$PW" "$T/prmode-whole-origin.git" "$wpr")"
[ "$(printf '%s\n' "$OUT" | grep -cE '^PR: +local:///.+#loki/')" = 1 ] && [ -n "$wpr" ] && [ -z "$WSTRAND" ] && ! grep -q 'sizes large' <<< "$OUT" \
    && [ "$(git --git-dir="$T/prmode-whole-origin.git" for-each-ref --format='%(refname:short)' refs/heads/loki/ | grep -c .)" = 1 ] \
    && ok "pr mode whole: the default route ends the epic in exactly one PR ($wpr), one loki branch on the origin, and no finished commit outside it" \
    || { bad "pr mode whole: PR '${wpr:-none}', stranded '${WSTRAND}', origin loki branches: $(git --git-dir="$T/prmode-whole-origin.git" for-each-ref --format='%(refname:short)' refs/heads/loki/ | tr '\n' ' ') (rc $RC)"; printf '%s\n' "$OUT" | tail -10 | sed 's/^/    | /'; }

# --- backlog, PR mode: `loki backlog` with its real launcher on a local bare origin (LOKI_BACKLOG_LOCAL_ORIGIN=1) ends the split issue in ONE PR ---
BP="$T/backlog-pr"
make_repo "$BP" 0
git init -q --bare "$T/backlog-pr-origin.git"
git -C "$BP" remote add origin "$T/backlog-pr-origin.git"
git -C "$BP" push -q origin main
LOKI_ISSUE_WHOLE_FIRST=0 E2E_STUB_PROOF=off LOKI_BACKLOG_LOCAL_ORIGIN=1 E2E_STUB_MODE=slice E2E_STUB_SPLIT="$SPLIT" run_loki "$BP" "$T/backlog-pr-stub.log" backlog acme/search --issues 25 --concurrency 1
printf '%s\n' "$OUT" | grep -E '^(backlog: #25 [A-Z]|#25 |Total:)' | sed 's/^/    backlog pr: /'
[ "$RC" -eq 0 ] && grep -Eq '^#25 +(\$[0-9.]+|unmeasured) +[0-9]+[sm] +NOT PROVEN, PR local:///.+#loki/25-combined$' <<< "$OUT" && grep -Eq '^Total: 1 done, 0 not done; 1 PR\(s\); ' <<< "$OUT" \
    && [ "$(git --git-dir="$T/backlog-pr-origin.git" log --format=%s main..loki/25-combined 2>/dev/null | wc -l | tr -d ' ')" = 2 ] \
    && ok "backlog pr mode: the issue ends as one row with ONE PR (loki/25-combined, 2 slice commits, on the local bare origin) and the Total counts 1 PR" || { bad "backlog pr mode: exit $RC"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; tail -12 "$BP-backlog/logs/issue-25.log" 2>/dev/null | sed 's/^/    log| /'; }
[ -n "$(find "$BP-backlog/receipts/issue-25" -name epic.json 2>/dev/null | head -1)" ] && [ ! -d "$BP-backlog/issue-25" ] \
    && ok "backlog pr mode: the split's epic record and receipts are kept under <checkout>-backlog/receipts after the worktree is removed" || bad "backlog pr mode: no epic.json kept under $BP-backlog/receipts/issue-25"

# --- PR mode, one slice stops on its own SPEC_CONFLICT while the others open PRs: the split is NOT PROVEN (exit 6), not FAILED ---------
# LOKI_SPLIT_ONE_PR=0: the per-slice PR path stays covered end to end (the one-PR default is the pr mode leg above).
# LOKI_E10_MEASURED_LABELS=0: the stub slice's conflict claim is unmeasured, so it would seal NOT PROVEN; this leg is about the split outcome of a SPEC_CONFLICT slice.
C2="$T/conflict-split"
make_repo "$C2" 0
git init -q --bare "$T/conflict-origin.git"
git -C "$C2" remote add origin "$T/conflict-origin.git"
git -C "$C2" push -q origin main
SPLIT3='{"slices":[{"id":"s1","title":"search backend","acceptance":["full-text search returns ranked rows"],"depends_on":[],"files":["calc.ts"]},{"id":"s2","title":"search index","acceptance":["the index is rebuilt nightly"],"depends_on":[],"files":["calc.ts"]},{"id":"s3","title":"search UI","acceptance":["the search box shows ranked results"],"depends_on":[],"files":["calc.ts"]}]}'
LOKI_ISSUE_WHOLE_FIRST=0 LOKI_SPLIT_ONE_PR=0 E2E_STUB_MODE=slice E2E_STUB_CONFLICT_SLICE=s2 E2E_STUB_SPLIT="$SPLIT3" LOKI_EPIC_PARALLEL=1 LOKI_E10_OPUS_CONSULT=0 LOKI_E10_MEASURED_LABELS=0 run_loki "$C2" "$T/conflict-stub.log" start acme/search#25 --max-cost 5
printf '%s\n' "$OUT" | grep -E '^(#25 s[123] (NOT_PROVEN|VERIFIED|SPEC_CONFLICT)|Outcome:|Reason:|PR:)' | sed 's/^/    conflict e2e: /'
[ "$RC" -eq 6 ] && grep -Eq '^Outcome: +NOT PROVEN$' <<< "$OUT" && grep -Eq '^Reason: +slice s2: SPEC_CONFLICT .*\(2 of 3 slices opened a PR' <<< "$OUT" \
    && [ "$(printf '%s\n' "$OUT" | grep -cE '^PR: +local:///.+#loki/')" = 2 ] \
    && ok "conflict e2e: one slice stopped on SPEC_CONFLICT and two opened PRs gives Outcome NOT_PROVEN, exit 6, two PR lines" || { bad "conflict e2e: exit $RC, outcome $(printf '%s\n' "$OUT" | grep '^Outcome:')"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

# --- outcome: the split's aggregate verdict, exit code and cost line (pure) -------------------------------------------
AGG="$(ROOT="$ROOT" PT="$T" bun --no-env-file --config=/dev/null -e '
const { epicOutcome } = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const shown = JSON.parse(process.env.SHOWN_PROOF); // the record a VERIFIED slice receipt carries; a split counts no slice without one
const row = (id, outcome, usd, rc, extra = {}) => ({ id, title: id, parent: null, outcome, pr: null, cost: usd === undefined ? "-" : usd === null ? "NOT RECORDED" : "$" + usd.toFixed(2), usd, rc, ...(outcome === "VERIFIED" ? { proof: shown } : {}), ...extra });
const cases = {
  no_record: [[row("s1", "VERIFIED", 0.1, 0), row("s2", "VERIFIED", 0.1, 0, { proof: null })], []],
  verified: [[row("s1", "VERIFIED", 0.104, 0), row("s2", "VERIFIED", 0.204, 0)], [0.004]],
  partial: [[row("s1", "VERIFIED", 0.1, 0), row("s2", "NOT_PROVEN", 0.2, 6, { pr: "https://github.com/acme/search/pull/9" })], []],
  budget: [[row("s1", "VERIFIED", 0.1, 0), row("s2", "FAILED (exit 3)", null, 3, { budget: true }), row("s3", "SKIPPED (dependency s2 did not pass)", undefined)], [0.05, 0.05]],
  failed_beats_budget: [[row("s1", "FAILED", 0.05, 1), row("s2", "FAILED (exit 3)", 0.1, 3, { budget: true })], []],
  partial_cost: [[row("s1", "VERIFIED", 1.76, 0), row("s2", "VERIFIED", null, 0, { partial: { usd: 0.3928382, measured: 1, total: 2 } }), row("s3", "VERIFIED", null, 0)], []],
  partial_only: [[row("s1", "VERIFIED", null, 0, { partial: { usd: 0.3928382, measured: 1, total: 2 } })], []],
};
for (const [k, [rows, plan]] of Object.entries(cases)) { const o = epicOutcome(rows, plan, {}); console.log(k + " " + o.outcome + " " + o.rc + " | " + o.lines.trim().split("\n").join(" | ")); }
const d = epicOutcome(cases.budget[0], [], { LOKI_DURABLE_STATE: "1" }); console.log("durable " + d.outcome + " " + d.rc);
const { newestRecord } = await import(process.env.ROOT + "/loki-ts/src/commands/queue.ts");
const { mkdirSync, writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
const nr = (cost) => { const ld = process.env.PT + "/nr" + Math.random().toString(36).slice(2); mkdirSync(ld + "/runs/r1", { recursive: true }); writeFileSync(ld + "/runs/r1/receipt.json", JSON.stringify({ verdict: "VERIFIED", cost })); const r = newestRecord(ld, 0); return JSON.stringify([r.costUsd, r.partial ?? null]); };
console.log("nr_partial " + nr({ usd: null, partial_usd: 0.3928382, measured_sessions: 1, total_sessions: 2 }));
console.log("nr_mixed " + nr({ source: "cli-invoker-unmetered", usd: 0, partial_usd: 0.008, measured_sessions: 1, total_sessions: 3 }));
console.log("nr_invalid " + nr({ usd: -1, partial_usd: 1, measured_sessions: 4, total_sessions: 3 }));
console.log("nr_none " + nr({ usd: null, partial_usd: 0, measured_sessions: 0, total_sessions: 2 }));
console.log("nr_full " + nr({ usd: 0.5, partial_usd: 0.5, measured_sessions: 2, total_sessions: 2 }));' 2>&1)"
printf '%s\n' "$AGG" | sed 's/^/    outcome: /'
grep -q '^verified VERIFIED 0 | Outcome: *VERIFIED | Cost: *\$0.31 (2 slice runs + 1 planning session)$' <<< "$AGG" \
    && ok "outcome: every slice VERIFIED gives VERIFIED, exit 0; cost sums unrounded slice figures plus the planning session (0.104+0.204+0.004 = 0.31, not 0.30)" || bad "outcome: all-VERIFIED case wrong"
grep -q '^no_record NOT_PROVEN 6 | Outcome: *NOT PROVEN | Reason: *slice s2: not counted: its receipt holds no record of a check that fails without the change' <<< "$AGG" \
    && ok "outcome: a slice that says VERIFIED and whose receipt holds no check that fails without the change makes the split NOT PROVEN, and the line names it" || bad "outcome: a VERIFIED slice with no record was counted: $(grep '^no_record' <<< "$AGG")"
grep -q '^partial NOT_PROVEN 6 | Outcome: *NOT PROVEN | Reason: *slice s2: NOT PROVEN | PR: *https://github.com/acme/search/pull/9 | Cost: ' <<< "$AGG" && ok "outcome: any NOT_PROVEN slice gives NOT PROVEN, exit 6, with a PR line per slice PR" || bad "outcome: NOT_PROVEN case wrong"
grep -q '^budget BUDGET_STOP 3 | Outcome: *BUDGET_STOP | Reason: *slice s2: FAILED (exit 3) | Cost: *partial: \$0.20 for 3 of 4 (2 slice runs + 2 planning sessions)$' <<< "$AGG" \
    && ok "outcome: a slice budget stop gives BUDGET_STOP, exit 3; a re-asked split counts both planning sessions; cost marked partial" || bad "outcome: budget case wrong"
grep -q '^failed_beats_budget FAILED 1 ' <<< "$AGG" && ok "outcome: a real FAILED slice outranks a budget stop (FAILED, exit 1)" || bad "outcome: FAILED did not outrank the budget stop"
grep -q '^partial_cost VERIFIED 0 | Outcome: *VERIFIED | Cost: *partial: \$2.15 for 1 of 3 (3 slice runs)$' <<< "$AGG" \
    && ok "outcome: a slice priced for 1 of 2 sessions adds its known \$0.39 to the split total (1.76+0.39 = 2.15, still unmeasured), never dropped" || bad "outcome: partial slice dollars dropped from the split total"
grep -q '^partial_only VERIFIED 0 | Outcome: *VERIFIED | Cost: *partial: \$0.39 for 0 of 1 (1 slice run)$' <<< "$AGG" \
    && ok "outcome: a split whose only figure is a slice's partial reads partial \$0.39, never not measured or \$0.00" || bad "outcome: partial-only split cost wrong"
grep -q '^nr_mixed \[null,{"usd":0.008,"measured":1,"total":3}\]$' <<< "$AGG" && grep -q '^nr_invalid \[null,null\]$' <<< "$AGG" && grep -q '^nr_partial \[null,{"usd":0.3928382,"measured":1,"total":2}\]$' <<< "$AGG" && grep -q '^nr_none \[null,null\]$' <<< "$AGG" && grep -q '^nr_full \[0.5,null\]$' <<< "$AGG" \
    && ok "outcome: queue newestRecord carries a receipt's partial cost (null usd, 1 of 2 sessions); no priced session stays unrecorded; a full cost has no partial" || bad "outcome: newestRecord partial cost wrong: $(printf '%s\n' "$AGG" | grep '^nr_')"
grep -q '^durable BUDGET_STOP 20$' <<< "$AGG" && ok "outcome: exit codes go through exitCodeOf (LOKI_DURABLE_STATE=1 gives 20)" || bad "outcome: LOKI_DURABLE_STATE exit code wrong"
BL="$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import backlog
print(backlog.parse_result(1, "loki: split refused (x); running the issue as one run\nSplit planning: $0.40 (0 slice runs + 1 planning session)\nOutcome:    FAILED\nCost:       $1.10 (claude)\n")[2])' "$ROOT/autonomy/lib" 2>&1)"
[ "$BL" = "1.5" ] && ok "outcome: backlog adds a refused split's planning cost to the run's cost (0.40 + 1.10)" || bad "outcome: backlog counted $BL for a refused split, want 1.5"

# --- outcome, a slice stopped on its own SPEC_CONFLICT: NOT PROVEN when another slice opened a PR (FireLater#24), else unchanged -----------
CF="$(ROOT="$ROOT" PT="$T" EPIC_TITLE="$EPIC_TITLE" EPIC_BODY="$EPIC_BODY" bun --no-env-file --config=/dev/null -e '
const { epicOutcome } = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const ir = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const { mkdirSync, writeFileSync } = await import("node:fs");
const row = (id, outcome, usd, rc, extra = {}) => ({ id, title: id, parent: null, outcome, pr: null, cost: usd === undefined ? "-" : "$" + usd.toFixed(2), usd, rc, ...extra });
const pr = (n) => "https://github.com/acme/search/pull/" + n;
const cases = {
  conflict_pr: [row("s1", "NOT_PROVEN", 0.1, 6, { pr: pr(36), branch: "loki/e10-a" }), row("s2", "VERIFIED", 0.2, 0, { pr: pr(37), branch: "loki/e10-b" }), row("s3", "SPEC_CONFLICT", 0.1, 4, { branch: "loki/e10-c", reason: "spec conflict: two incompatible search backends" }), row("s4", "SPEC_CONFLICT", 0.1, 4, { branch: "loki/e10-d" })],
  conflict_nopr: [row("s1", "SPEC_CONFLICT", 0.1, 4, { branch: "loki/e10-a" }), row("s2", "SKIPPED (dependency s1 did not pass)", undefined)],
  failed_with_pr: [row("s1", "VERIFIED", 0.1, 0, { pr: pr(36) }), row("s2", "FAILED (exit 1)", 0.1, 1), row("s3", "SPEC_CONFLICT", 0.1, 4)],
  conflict_budget: [row("s1", "VERIFIED", 0.1, 0, { pr: pr(36) }), row("s2", "FAILED (exit 3)", 0.1, 3, { budget: true }), row("s3", "SPEC_CONFLICT", 0.1, 4)],
};
for (const [k, rows] of Object.entries(cases)) { const o = epicOutcome(rows, [], {}); console.log(k + " " + o.outcome + " " + o.rc + " | " + o.lines.trim().split("\n").filter((l) => /^(Outcome|Reason):/.test(l)).join(" | ")); }
const sl = (id) => ({ id, title: id, acceptance: ["ok " + id], depends_on: [], files: [] });
const runDir = process.env.PT + "/runconflict";
mkdirSync(runDir, { recursive: true });
writeFileSync(runDir + "/issue.json", JSON.stringify({ provider: "github", repo: "acme/search", number: 24, title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }));
let out = "", c = 0;
const rc = await ir.startIssueEpic({ repoDir: runDir, runDir, noPr: true, provider: "claude", env: { LOKI_DIR: runDir + "/.loki", LOKI_JUDGE: "off", LOKI_EPIC_PARALLEL: "1" }, inject: {
  decompose: async () => JSON.stringify({ slices: [sl("s1"), sl("s2"), sl("s3")] }),
  worktree: { create: (n) => { const p = runDir + "/wt-" + n; mkdirSync(p, { recursive: true }); return p; }, remove: () => {} },
  runner: async () => { const k = ++c; return k === 2 ? { rc: 4, output: "Outcome:    SPEC_CONFLICT\nReason:     spec conflict: two incompatible search backends\n", verdict: "SPEC_CONFLICT", costUsd: 0.1, runId: "e10-" + k } : { rc: 0, output: "Outcome:    VERIFIED\nPR:         " + pr(30 + k) + "\n", verdict: "VERIFIED", costUsd: 0.1, runId: "e10-" + k }; },
  out: (s) => { out += s; }, err: () => {},
} });
console.log("wire rc" + rc + " | " + out.split("\n").filter((l) => /^(Outcome|Reason):/.test(l)).join(" | "));' 2>&1)"
printf '%s\n' "$CF" | sed 's/^/    conflict: /'
grep -q "^conflict_pr NOT_PROVEN 6 | Outcome: *NOT PROVEN | Reason: *slice s3: SPEC_CONFLICT (needs an answer: two incompatible search backends) (2 of 4 slices opened a PR; s3's change is on branch loki/e10-c)\$" <<< "$CF" \
    && ok "conflict: a slice stopped on its own SPEC_CONFLICT while others opened PRs gives NOT PROVEN, exit 6, naming the first stopped slice, its question and the delivered PR count" || bad "conflict: SPEC_CONFLICT with PRs wrong"
grep -q '^conflict_nopr FAILED 1 ' <<< "$CF" && grep -q '^failed_with_pr FAILED 1 | Outcome: *FAILED | Reason: *slice s2: FAILED (exit 1) (1 of 3 slices opened a PR)$' <<< "$CF" && grep -q '^conflict_budget BUDGET_STOP 3 ' <<< "$CF" \
    && ok "conflict: SPEC_CONFLICT with no PR stays FAILED; a really FAILED slice and a budget stop outrank a SPEC_CONFLICT" || bad "conflict: unchanged cases wrong"
grep -q "^wire rc6 | Outcome: *NOT PROVEN | Reason: *slice s2: SPEC_CONFLICT (needs an answer: two incompatible search backends) (2 of 3 slices opened a PR; s2's change is on branch loki/e10-2)\$" <<< "$CF" \
    && ok "conflict: startIssueEpic exits 6 NOT_PROVEN for one stopped slice and two PRs, reading the question the slice printed" || bad "conflict: startIssueEpic wiring wrong: $(printf '%s\n' "$CF" | grep '^wire')"

# --- parallel: independent slices run at once, a failing or spec-conflicting slice skips only its dependents (source level) ---
PAR="$(ROOT="$ROOT" PT="$T/par" EPIC_TITLE="$EPIC_TITLE" EPIC_BODY="$EPIC_BODY" bun --no-env-file --config=/dev/null -e '
const ep = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const ir = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const { mkdirSync, writeFileSync } = await import("node:fs");
const sl = (id, dep) => ({ id, title: id, acceptance: ["ok " + id], depends_on: dep, files: [] });
const split = JSON.stringify({ slices: [sl("s1", []), sl("s2", []), sl("s3", []), sl("s4", ["s1"])] });
const plan = ep.parseDecomposition(split);
const sim = async (verdicts, parallel, needPr) => {
  let live = 0, peak = 0; const order = [];
  const runSlice = async (s, k, base) => {
    live++; peak = Math.max(peak, live); order.push(s.id + (base ? "@" + base : ""));
    await new Promise((r) => setTimeout(r, s.id === "s1" ? 90 : 40)); // s1 ends last, so a sibling verdict is already recorded when s4 becomes ready
    live--;
    const v = verdicts[s.id] ?? "VERIFIED";
    return { id: s.id, title: s.title, parent: plan.parent[s.id] ?? null, outcome: v, pr: needPr && /^(VERIFIED|NOT_PROVEN)/.test(v) ? "https://github.com/a/b/pull/" + k : null, cost: "$0.10", branch: "loki/e10-" + s.id };
  };
  const rs = await ep.runEpicSlices(plan, runSlice, () => {}, parallel, () => {}, needPr);
  return peak + " " + rs.map((r) => r.id + "=" + r.outcome.split(" ")[0]).join(",") + " " + order.join(",");
};
console.log("A " + await sim({}, ir.epicParallel({}, "claude"), true));
console.log("B " + await sim({ s2: "FAILED (exit 1)", s3: "SPEC_CONFLICT" }, 4, true));
console.log("C " + await sim({ s1: "SPEC_CONFLICT" }, 4, false));
console.log("T " + [ir.epicParallel({}, "claude"), ir.epicParallel({ LOKI_EPIC_PARALLEL: "1" }, "claude"), ir.epicParallel({}, "opencode"), ir.epicParallel({ LOKI_EPIC_PARALLEL: "9" }, "claude"), ir.epicParallel({ LOKI_EPIC_PARALLEL: "x" }, "claude")].join(" "));
const sealed = (o, runId) => { const d = o.cwd + "/.loki/runs/" + runId; mkdirSync(d, { recursive: true }); writeFileSync(d + "/receipt.json", JSON.stringify({ run_id: runId, verdict: "VERIFIED", proof: JSON.parse(process.env.SHOWN_PROOF) })); };
const wire = async (envx) => {
  const runDir = process.env.PT + "/run" + (envx.LOKI_EPIC_PARALLEL ?? "d");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(runDir + "/issue.json", JSON.stringify({ provider: "github", repo: "acme/search", number: 24, title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }));
  const three = JSON.stringify({ slices: [sl("s1", []), sl("s2", []), sl("s3", [])] });
  let live = 0, peak = 0, c = 0, out = "";
  const rc = await ir.startIssueEpic({ repoDir: runDir, runDir, noPr: true, provider: "claude", env: { LOKI_DIR: runDir + "/.loki", LOKI_JUDGE: "off", ...envx }, inject: {
    decompose: async () => three,
    worktree: { create: (n) => { const p = runDir + "/wt-" + n; mkdirSync(p, { recursive: true }); return p; }, remove: () => {} },
    runner: async (_t, o) => { live++; peak = Math.max(peak, live); const id = "e10-" + ++c; await new Promise((r) => setTimeout(r, 40)); live--; sealed(o, id); return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.1, runId: id }; },
    out: (s) => { out += s; }, err: () => {},
  } });
  return "rc" + rc + " peak" + peak + (out.includes("up to " + (envx.LOKI_EPIC_PARALLEL ?? "4") + " at once") ? " said" : " silent");
};
console.log("W " + await wire({}));
console.log("W1 " + await wire({ LOKI_EPIC_PARALLEL: "1" }));
const wireRun = async (tag, runner) => {
  const runDir = process.env.PT + "/run" + tag;
  mkdirSync(runDir, { recursive: true });
  writeFileSync(runDir + "/issue.json", JSON.stringify({ provider: "github", repo: "acme/search", number: 24, title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }));
  let out = "", c = 0;
  const rc = await ir.startIssueEpic({ repoDir: runDir, runDir, noPr: true, provider: "claude", env: { LOKI_DIR: runDir + "/.loki", LOKI_JUDGE: "off", LOKI_EPIC_PARALLEL: "1" }, inject: {
    decompose: async () => JSON.stringify({ slices: [sl("s1", []), sl("s2", []), sl("s3", [])] }),
    worktree: { create: (n) => { const p = runDir + "/wt-" + n; mkdirSync(p, { recursive: true }); return p; }, remove: () => {} },
    runner: async (ref, o) => { const r = runner(++c); if (r.verdict === "VERIFIED") sealed(o, r.runId); return r; },
    out: (s) => { out += s; }, err: () => {},
  } });
  return { rc, out };
};
const pc = await wireRun("pcost", (k) => k === 2 ? { rc: 0, output: "", verdict: "VERIFIED", costUsd: null, partial: { usd: 0.3928382, measured: 1, total: 2 }, runId: "e10-" + k } : { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.1, runId: "e10-" + k });
console.log("PC rc" + pc.rc + " | " + pc.out.split("\n").filter((l) => /^#24 s2 VERIFIED|^Cost:/.test(l)).join(" | "));' 2>&1)"
printf '%s\n' "$PAR" | sed 's/^/    parallel: /'
grep -q '^A 3 s1=VERIFIED,s2=VERIFIED,s3=VERIFIED,s4=VERIFIED s1,s2,s3,s4@loki/e10-s1$' <<< "$PAR" \
    && ok "parallel: 3 independent slices run at once; the dependent starts after its parent, stacked on the parent's run branch" || bad "parallel: case A wrong"
grep -q '^B 3 s1=VERIFIED,s2=FAILED,s3=SPEC_CONFLICT,s4=VERIFIED ' <<< "$PAR" \
    && ok "parallel: a FAILED and a SPEC_CONFLICT slice do not stop the independent slices or the dependent of a passing slice" || bad "parallel: case B wrong"
grep -q '^C [0-9] s1=SPEC_CONFLICT,s2=VERIFIED,s3=VERIFIED,s4=SKIPPED [^@]*$' <<< "$PAR" \
    && ok "parallel: a SPEC_CONFLICT slice with a kept branch (--no-pr) skips only its dependent, which never starts" || bad "parallel: case C wrong"
grep -q '^T 4 1 1 9 4$' <<< "$PAR" && ok "parallel: epicParallel is claude 4 by default, LOKI_EPIC_PARALLEL=1 gives 1, opencode 1, a user's 9 is used as given (no Loki ceiling), an invalid value ignored" || bad "parallel: epicParallel table wrong"
grep -qF '$0.39 for 1 of 2 sessions  ' <<< "$PAR" || true
grep -q '^PC rc0 | #24 s2 VERIFIED  pr none  cost partial: \$0.39 for 1 of 2 sessions | Cost: *partial: \$0.59 for 2 of 3 (3 slice runs)$' <<< "$PAR" \
    && ok "parallel: startIssueEpic prints a partially priced slice as partial: \$0.39 for 1 of 2 sessions (never NOT RECORDED) and adds it to the Cost line" || bad "parallel: partial slice cost wiring wrong: $(printf '%s\n' "$PAR" | grep '^PC')"
grep -q '^W rc0 peak3 said$' <<< "$PAR" && grep -q '^W1 rc0 peak1 said$' <<< "$PAR" \
    && ok "parallel: startIssueEpic runs 3 independent slices at once by default and one at a time under LOKI_EPIC_PARALLEL=1" || bad "parallel: startIssueEpic wiring wrong"

# --- one PR: a split issue ends in ONE pull request (issues_combine.ts, LOKI_SPLIT_ONE_PR default on; source level) ---------------
# Real git, real slice worktrees (makeWorktrees), the real combine, the real combined receipt and the real engine10-push.sh against a
# local bare origin; only the slice runs (a fake that commits one line per slice and seals a receipt), the resolve session, gh and the
# test runner are fakes. Scenarios: A 2 independent slices, B a 3-deep chain plus an independent root, C a conflict the resolve fixes,
# D a conflict it cannot fix, E LOKI_SPLIT_ONE_PR=0, F the file cap.
# #605 was red on GitHub CI only: the runner has no git identity and cannot auto-detect one, so the combine's `git commit-tree`
# (run without the slice author's identity) failed and every case fell back ("cannot stage s1's change"). macOS auto-detects
# user@host, which hid it locally. user.useConfigOnly in the leg's throwaway HOME makes every machine behave like the runner.
git config --global user.useConfigOnly true
cat > "$T/one.mjs" <<'JS'
const ir = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const { receiptSha256 } = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts");
const { sealedWallCopy, sealedWallDir } = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts");
const { createHash } = await import("node:crypto");
const { mkdirSync, writeFileSync, readFileSync, appendFileSync, unlinkSync } = await import("node:fs");
const { spawnSync } = await import("node:child_process");
const g = (dir, ...a) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgSign=false", ...a], { cwd: dir, encoding: "utf8" }); return r.stdout.trim(); };
const sl = (id, dep, files) => ({ id, title: "part " + id, acceptance: ["ok " + id], depends_on: dep, files });
const scen = async (tag, slices, edit, opt = {}) => {
  const base = process.env.PT + "/" + tag, repo = base + "/repo", origin = base + "/origin.git";
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", "--bare", origin]);
  g(repo, "init", "-q", "-b", "main");
  writeFileSync(repo + "/calc.ts", "export const calc = 1;\n"); writeFileSync(repo + "/a.ts", "export const a = 1;\n"); writeFileSync(repo + "/b.ts", "export const b = 1;\n");
  writeFileSync(repo + "/.gitignore", ".loki/\n");
  g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "base"); g(repo, "remote", "add", "origin", origin); g(repo, "push", "-q", "origin", "main");
  // J: an earlier run of the same issue already pushed loki/24-combined (other history), as FireLater PR #52 had before the 11.141.6 rerun
  if (opt.prior) { g(repo, "checkout", "-q", "-b", "loki/24-combined"); writeFileSync(repo + "/prior.ts", "earlier\n"); g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "earlier run"); g(repo, "push", "-q", "origin", "loki/24-combined"); g(repo, "checkout", "-q", "main"); g(repo, "branch", "-q", "-D", "loki/24-combined"); }
  const runDir = repo + "/.loki/runs/e10-epic";
  mkdirSync(runDir, { recursive: true });
  writeFileSync(runDir + "/issue.json", JSON.stringify({ provider: "github", repo: "acme/search", number: 24, title: process.env.EPIC_TITLE, body: process.env.EPIC_BODY, labels: [] }));
  let out = "", k = 0; const gh = [];
  const runner = async (task, o) => {
    const id = /^Slice (\S+) of/.exec(task)[1], wt = o.cwd, runId = "e10-" + tag + "-" + id, n = ++k;
    g(wt, "checkout", "-q", "-b", "loki/" + runId);
    edit(id, wt);
    g(wt, "add", "-A", "--", "."); g(wt, "commit", "-q", "-m", "slice " + id); // .loki/ is ignored by the fixture's .gitignore
    const rd = wt + "/.loki/runs/" + runId; mkdirSync(rd, { recursive: true });
    const body = { schema: "loki.v10.receipt/1", run_id: runId, verdict: "VERIFIED", not_proven: [], proof: JSON.parse(process.env.SHOWN_PROOF) };
    if (!opt.noWall) { // each slice seals one Wall, which the combine reruns
      const rel = "wall_" + id + ".test.ts", text = "// wall " + id + "\n";
      mkdirSync(sealedWallDir(rd), { recursive: true }); writeFileSync(sealedWallCopy(rd, rel), text);
      body.wall = { files: [{ path: wt + "/" + rel, sha256: createHash("sha256").update(text).digest("hex"), runner: "bun" }] };
    }
    if (opt.move && n === 1) { // the pull request target moves on while the slices run
      const other = base + "/other";
      g(base, "clone", "-q", origin, other); appendFileSync(other + "/" + opt.move, "export const theirs = 1;\n"); g(other, "add", "-A"); g(other, "commit", "-q", "-m", "target moved"); g(other, "push", "-q", "origin", "main");
    }
    writeFileSync(rd + "/receipt.json", JSON.stringify({ ...body, receipt_sha256: receiptSha256(body) }, null, 2));
    const pr = o.pr ? "PR: https://github.com/acme/search/pull/" + (40 + n) : opt.earlyPr === id ? "PR: https://github.com/acme/search/pull/39" : "";
    return { rc: 0, output: pr, verdict: "VERIFIED", costUsd: 0.1, runId };
  };
  const rc = await ir.startIssueEpic({ repoDir: repo, runDir, noPr: !!opt.noPr, provider: "claude", env: { LOKI_DIR: repo + "/.loki", LOKI_JUDGE: "off", LOKI_EPIC_PARALLEL: "1", ...(opt.env ?? {}) }, inject: {
    decompose: async () => JSON.stringify({ slices }),
    runner,
    out: (s) => { out += s; }, err: () => {},
    combineIo: {
      resolve: async ({ cwd, files }) => { if (opt.fix) for (const f of files) writeFileSync(cwd + "/" + f, readFileSync(cwd + "/" + f, "utf8").split("\n").filter((l) => !/^(<{7}|={7}|>{7})/.test(l)).join("\n")); return { usd: 0.05 }; },
      gh: (a) => { gh.push(a.join(" ")); return { rc: 0, stdout: opt.ghOut?.(a) ?? "", stderr: "" }; },
      ...(opt.push ? { push: opt.push } : {}),
      runTests: async (d, refs) => refs.map((x) => ({ pass: 1, fail: (opt.red && !d.endsWith("/base") && !x.path.startsWith("wall_")) || (opt.mergeRed && d.endsWith("/merge")) ? 1 : 0, not_run: 0 })), // G: red on the combined tree only; V: red on the merge only
      impacted: () => (opt.red ? [{ runner: "bun", path: "calc.test.ts" }] : []),
    },
  } });
  const L = out.split("\n"), at = L.findIndex((l) => /^Outcome:/.test(l)), block = L.slice(at).filter((l) => l !== "");
  const subj = g(origin, "log", "--reverse", "--format=%s", "main..loki/24-combined").split("\n").filter(Boolean);
  const perCommit = g(origin, "rev-list", "--reverse", "main..loki/24-combined").split("\n").filter(Boolean).map((c) => (g(origin, "show", "--format=", c).match(/^\+.*slice_/gm) ?? []).length).join("");
  const calc = g(origin, "show", "loki/24-combined:calc.ts");
  console.log(tag + " rc" + rc + " prs" + block.filter((l) => /^PR:/.test(l)).length + " lines" + block.length + " commits[" + subj.join("|") + "] per" + perCommit + " markers" + (/^(<{7}|>{7})/m.test(calc) ? 1 : 0) + " gh[" + gh.join("|") + "]");
  let rec = "none", bodyS = "none";
  try { const r = JSON.parse(readFileSync(runDir + "/combined/seal/receipt.json", "utf8")); rec = r.verdict + " " + r.group.units.map((u) => u.unit_id + "=" + u.verdict).join(","); } catch {}
  try { const b = readFileSync(runDir + "/combined/pr-body.md", "utf8"); bodyS = [...b.matchAll(/^### (s\d+):/gm)].map((m) => m[1]).join(",") + (/^## Combined proof$/m.test(b) ? " proof" : "") + (/^Cost: /m.test(b) ? " cost" : "") + (/^Not proven: nothing\.$/m.test(b) ? " np" : "") + (/^Closes acme\/search#24$/m.test(b) ? " closes" : "") + (/^## Earlier pull requests$/m.test(b) ? " earlier[" + [...b.slice(b.indexOf("## Earlier pull requests")).matchAll(/\/pull\/(\d+)/g)].map((m) => m[1]).join(",") + (/please close them yourself\.$/m.test(b) ? "] ask" : "]") : ""); } catch {}
  console.log(tag + "  receipt " + rec + " | body " + bodyS);
  try { const m = JSON.parse(readFileSync(runDir + "/combined/seal/receipt.json", "utf8")).merge_check; console.log(tag + "  merge " + m.state + " " + m.result + " " + (m.target_sha === g(origin, "rev-parse", "main")) + " " + m.head.length); } catch {}
  for (const l of block) console.log(tag + "  " + l);
  for (const l of L.filter((l) => /resolve session|opens its own PR|already exists on the origin/.test(l))) console.log(tag + "  say " + l);
  if (opt.refs) console.log(tag + "  refs origin[" + g(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").join(",") + "] local[" + g(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/loki/24-combined*").split("\n").join(",") + "] head=" + g(repo, "rev-parse", "--abbrev-ref", "HEAD") + " subj[" + g(repo, "log", "--reverse", "--format=%s", "main..loki/24-combined").split("\n").join("|") + "]");
};
const add = (f) => (id, wt) => appendFileSync(wt + "/" + f, "export const slice_" + id + " = \"" + id + "\";\n");
await scen("A", [sl("s1", [], ["a.ts"]), sl("s2", [], ["b.ts"])], (id, wt) => add(id === "s1" ? "a.ts" : "b.ts")(id, wt), { earlyPr: "s1" });
await scen("B", [sl("s1", [], []), sl("s2", ["s1"], []), sl("s3", ["s2"], []), sl("s4", [], [])], (id, wt) => add(id === "s4" ? "b.ts" : "calc.ts")(id, wt));
await scen("C", [sl("s1", [], []), sl("s2", [], [])], add("calc.ts"), { fix: true });
await scen("D", [sl("s1", [], []), sl("s2", [], [])], add("calc.ts"));
await scen("E", [sl("s1", [], []), sl("s2", [], [])], (id, wt) => add(id === "s1" ? "a.ts" : "b.ts")(id, wt), { env: { LOKI_SPLIT_ONE_PR: "0" } });
await scen("F", [sl("s1", [], []), sl("s2", [], [])], (id, wt) => add(id === "s1" ? "a.ts" : "b.ts")(id, wt), { env: { LOKI_SPLIT_ONE_PR_MAX_FILES: "1" } });
await scen("G", [sl("s1", [], []), sl("s2", [], [])], (id, wt) => add(id === "s1" ? "a.ts" : "b.ts")(id, wt), { red: true });
// R: s1 edits a.ts and s2 deletes it: the conflict has no markers, so no session can show it settled and s2 keeps its own PR.
await scen("R", [sl("s1", [], []), sl("s2", [], [])], (id, wt) => { if (id === "s1") add("a.ts")(id, wt); else unlinkSync(wt + "/a.ts"); });
// H, I: LOKI_SPLIT_MAX_SLICES default 8: an 8-slice split (two 3-deep chains and two roots, each slice its own file) runs and ends in one PR;
// all 8 falling back (file cap) still fit the 8-line block.
const eight = [sl("s1", [], []), sl("s2", ["s1"], []), sl("s3", ["s2"], []), sl("s4", [], []), sl("s5", ["s4"], []), sl("s6", ["s5"], []), sl("s7", [], []), sl("s8", [], [])];
const own = (id, wt) => add("f_" + id + ".ts")(id, wt);
await scen("H", eight, own);
await scen("I", eight, own, { env: { LOKI_SPLIT_ONE_PR_MAX_FILES: "3" } });
// J: a rerun. The origin already holds loki/24-combined from an earlier run, so the real engine10-push.sh refuses the push; the run publishes on its own
// branch name instead of falling back to one PR per slice. K: on GitHub (push faked to return PR URLs; the origin holds the earlier run's branch) the
// earlier runs' open combined PRs, one of which a person may have pushed to, are LINKED in the new PR's body and never closed, edited or deleted; a fork
// PR, another issue's PR, another branch and the new PR itself are not listed. P: a push that fails for another reason (the origin has no such branch;
// engine10-push.sh prints the same "push refused or failed" for every git push failure)
// is not retried and its own cause is the reason. Q: below. N: plain --no-pr combines nothing (as before).
const two = [sl("s1", [], ["a.ts"]), sl("s2", [], ["b.ts"])], ab = (id, wt) => add(id === "s1" ? "a.ts" : "b.ts")(id, wt);
await scen("J", two, ab, { prior: true, refs: true });
const pushes = [];
await scen("K", two, ab, { prior: true,
  push: (a) => { pushes.push(a.branch); return a.branch === "loki/24-combined" ? { ok: false, reason: "engine10-push.sh push-pr failed (exit 2): engine10-push: push refused or failed (rc=1)" } : { ok: true, url: "https://github.com/acme/search/pull/61" }; },
  ghOut: (a) => (a[0] === "pr" && a[1] === "list" ? JSON.stringify([
    { url: "https://github.com/acme/search/pull/52", headRefName: "loki/24-combined", isCrossRepository: false },
    { url: "https://github.com/acme/search/pull/57", headRefName: "loki/24-combined-older-run", isCrossRepository: false },
    { url: "https://github.com/acme/search/pull/58", headRefName: "loki/24-combined", isCrossRepository: true },
    { url: "https://github.com/acme/search/pull/59", headRefName: "loki/241-combined", isCrossRepository: false },
    { url: "https://github.com/acme/search/pull/60", headRefName: "feature/24-combined", isCrossRepository: false },
    { url: "https://github.com/acme/search/pull/61", headRefName: "loki/24-combined-epic", isCrossRepository: false }]) : ""),
});
console.log("K  pushes " + pushes.join(","));
const pushesP = [];
await scen("P", two, ab, { refs: true,
  push: (a) => { pushesP.push(a.branch); return a.branch === "loki/24-combined" ? { ok: false, reason: "engine10-push.sh push-pr failed (exit 2): engine10-push: push refused or failed (rc=128)" } : { ok: true, url: "https://github.com/acme/search/pull/7" + pushesP.length }; },
});
console.log("P  pushes " + pushesP.join(","));
// Q: the GitHub path. The origin here has no such branch, but the GitHub API (gh) reports one at a commit this run does not contain: the refused push
// is a non-fast-forward and is published under the run's own name.
const pushesQ = [];
await scen("Q", two, ab, {
  push: (a) => { pushesQ.push(a.branch); return a.branch === "loki/24-combined" ? { ok: false, reason: "engine10-push.sh push-pr failed (exit 2): engine10-push: push refused or failed (rc=1)" } : { ok: true, url: "https://github.com/acme/search/pull/81" }; },
  ghOut: (a) => (a[0] === "api" && a[1] === "repos/acme/search/git/ref/heads/loki/24-combined" ? "0123456789abcdef0123456789abcdef01234567\n" : ""),
});
console.log("Q  pushes " + pushesQ.join(","));
await scen("N", two, ab, { noPr: true, refs: true });
// S: no slice sealed a Wall and no test is impacted, so nothing ran on the combined tree. T, U, V: the target moved: a conflict, a sound merge, a Wall red on it.
await scen("S", two, ab, { noWall: true });
await scen("T", two, ab, { move: "a.ts" });
await scen("U", two, ab, { move: "calc.ts" });
await scen("V", two, ab, { move: "calc.ts", mergeRed: true });
const ep = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts");
const nine = JSON.stringify({ slices: Array.from({ length: 9 }, (_, i) => sl("s" + (i + 1), [], [])) });
console.log("M " + [ep.maxSlices({}), ep.maxSlices({ LOKI_SPLIT_MAX_SLICES: "12" }), ep.maxSlices({ LOKI_SPLIT_MAX_SLICES: "1" }), ep.maxSlices({ LOKI_SPLIT_MAX_SLICES: "x" }), ep.maxSlices({ LOKI_SPLIT_MAX_SLICES: "99" })].join(" ")
  + " p9=" + ep.parseDecomposition(nine, {}).ok + "/" + ep.parseDecomposition(nine, { LOKI_SPLIT_MAX_SLICES: "9" }).ok
  + " brief=" + ep.decomposeBrief("a/b", { number: 1, title: "t", body: "", labels: [] }, "big", "/o.json").includes("Use at most 8 slices")
  + " note=" + ep.overCapNote(9).includes("the limit is 8"));
JS
ONE="$(ROOT="$ROOT" PT="$T/one" EPIC_TITLE="$EPIC_TITLE" EPIC_BODY="$EPIC_BODY" bun --no-env-file --config=/dev/null "$T/one.mjs" 2>&1)"
printf '%s\n' "$ONE" | sed 's/^/    one pr: /'
oneh() { printf '%s\n' "$ONE" | grep "^$1 rc"; }
oneb() { printf '%s\n' "$ONE" | grep "^$1  "; }
oneh A | grep -q '^A rc0 prs1 lines[1-8] commits\[s1: part s1|s2: part s2\] per11 markers0 gh\[pr close https://github.com/acme/search/pull/39 --comment Combined into local:///.*#loki/24-combined\.\]$' \
    && oneb A | grep -Eq '^A  PR: +local:///.+#loki/24-combined$' && oneb A | grep -Eq '^A  Combined: +2 slices in one PR on loki/24-combined$' \
    && ok "one pr: 2 independent slices give 1 PR with 2 commits titled by slice, and the earlier slice PR is closed as combined" || bad "one pr: case A wrong: $(oneh A)"
oneb A | grep -q '^A  receipt VERIFIED s1=VERIFIED,s2=VERIFIED | body s1,s2 proof cost np closes$' \
    && ok "one pr: one combined receipt lists each slice's verdict; the PR body has a section per slice, the combined proof, cost and the issue link" || bad "one pr: combined receipt or body wrong: $(oneb A | grep receipt)"
oneh B | grep -q '^B rc0 prs1 lines[1-8] commits\[s1: part s1|s2: part s2|s3: part s3|s4: part s4\] per1111 markers0 ' \
    && ok "one pr: a 3-deep stacked chain plus an independent root give 1 PR, one commit per slice holding only that slice's change" || bad "one pr: case B wrong: $(oneh B)"
oneh C | grep -q '^C rc0 prs1 lines[1-8] commits\[s1: part s1|s2: part s2\] per11 markers0 ' && grep -q '^C  say #24 s2 conflicts with an earlier slice in calc.ts; one resolve session$' <<< "$ONE" \
    && oneb C | grep -Eq '^C  Cost: +\$0\.25 \(2 slice runs \+ 1 planning session\)$' \
    && ok "one pr: a conflict the resolve session settles gives 1 PR with both slices and no conflict marker; its cost is in the Cost line" || bad "one pr: case C wrong: $(oneh C); $(oneb C | grep Cost)"
oneh D | grep -q '^D rc0 prs2 lines[1-8] commits\[s1: part s1\] per1 markers0 ' \
    && oneb D | grep -Eq '^D  Combined: +1 slice in one PR on loki/24-combined; s2 opened its own PR: merge conflict in calc.ts with an earlier slice; the resolve session left conflict markers in calc.ts$' \
    && oneb D | grep -Eq '^D  PR: +local:///.+#loki/e10-D-s2$' && oneb D | grep -q '^D  receipt VERIFIED s1=VERIFIED | body s1 proof cost np$' \
    && ok "one pr: a conflict the resolve cannot settle falls back to a PR for that slice only, and says why" || bad "one pr: case D wrong: $(oneh D); $(oneb D | grep -E 'Combined|PR')"
oneh E | grep -q '^E rc0 prs2 lines[1-8] commits\[\] ' && ! oneb E | grep -q 'Combined:' \
    && ok "one pr: LOKI_SPLIT_ONE_PR=0 restores one PR per slice (2 PR lines, no combined branch)" || bad "one pr: case E wrong: $(oneh E)"
oneh F | grep -q '^F rc0 prs2 lines[1-8] commits\[\] ' && oneb F | grep -Eq '^F  Combined: +no combined PR: the combined diff touches 2 files, over LOKI_SPLIT_ONE_PR_MAX_FILES=1; opened one PR per slice$' \
    && ok "one pr: a combined diff over LOKI_SPLIT_ONE_PR_MAX_FILES falls back to one PR per slice and prints the reason" || bad "one pr: case F wrong: $(oneh F)"
oneh G | grep -q '^G rc6 prs1 ' && oneb G | grep -Eq '^G  Reason: +combined: calc.test.ts fails on the combined tree and passes on the base$' && oneb G | grep -q '^G  receipt NOT_PROVEN s1=VERIFIED,s2=VERIFIED ' \
    && ok "one pr: a test the combined change breaks (green on the base) lowers the combined verdict to NOT PROVEN (exit 6) though every slice was VERIFIED" || bad "one pr: case G wrong: $(oneh G); $(oneb G | grep -E 'Reason|receipt')"
oneh R | grep -q '^R rc0 prs2 lines[1-8] commits\[s1: part s1\] ' \
    && oneb R | grep -Eq '^R  Combined: +1 slice in one PR on loki/24-combined; s2 opened its own PR: merge conflict in a.ts with an earlier slice, with no conflict markers to resolve$' \
    && ok "one pr: an edit against a delete is not combined; the deleting slice opens its own PR and says why" || bad "one pr: case R wrong: $(oneh R); $(oneb R | grep -E 'Combined|PR')"
oneh H | grep -q '^H rc0 prs1 lines[1-8] commits\[s1: part s1|s2: part s2|s3: part s3|s4: part s4|s5: part s5|s6: part s6|s7: part s7|s8: part s8\] per11111111 markers0 ' \
    && ok "one pr: an 8-slice split (LOKI_SPLIT_MAX_SLICES default 8: two 3-deep chains and two roots) runs and ends in 1 PR with 8 commits" || bad "one pr: case H wrong: $(oneh H)"
oneh I | grep -q '^I rc0 prs5 lines8 ' && oneb I | grep -Eq '^I  PR: +\(\+4 more, one per slice; listed in the epic tree above\)$' \
    && ok "one pr: 8 slices all falling back print 4 PR URLs and a count line, so the block stays at 8 lines" || bad "one pr: case I wrong: $(oneh I)"
oneb S | grep -q '^S  receipt NOT_PROVEN ' && grep -q 'combined: slice s1 has no sealed Wall rerun on the combined tree' "$T/one/S/repo/.loki/runs/e10-epic/combined/pr-body.md" && grep -q '^- combined: no test ran on the combined tree$' "$T/one/S/repo/.loki/runs/e10-epic/combined/pr-body.md" \
    && ok "one pr: a combined tree on which nothing ran reads NOT PROVEN and says which slice had no Wall" || bad "one pr: case S wrong: $(oneb S)"
oneb T | grep -q '^T  receipt NOT_PROVEN ' && oneb T | grep -q '^T  merge conflict not_run true 40$' && grep -q '^- combined: does not merge into main: conflicts in a.ts$' "$T/one/T/repo/.loki/runs/e10-epic/combined/pr-body.md" \
    && oneb U | grep -q '^U  receipt VERIFIED ' && oneb U | grep -q '^U  merge clean pass true 40$' \
    && oneb V | grep -q '^V  receipt NOT_PROVEN ' && oneb V | grep -q '^V  merge clean fail true 40$' \
    && ok "one pr: a moved target is merged before the label: a conflict or a red merge holds it, a sound merge is recorded with both commits" || bad "one pr: cases T U V wrong: $(oneb T); $(oneb U); $(oneb V)"
grep -q '^M 8 12 8 8 99 p9=false/true brief=true note=true$' <<< "$ONE" \
    && ok "split cap: LOKI_SPLIT_MAX_SLICES defaults to 8 (12 and 99 honored as given, 1 and x ignored; no 32 clamp, #827); 9 slices are refused by default and accepted at 9; the brief and re-ask name 8" || bad "split cap wrong: $(printf '%s\n' "$ONE" | grep '^M ')"
oneh J | grep -q '^J rc0 prs1 lines[1-8] commits\[earlier run\] ' && oneb J | grep -Eq '^J  PR: +local:///.+#loki/24-combined-epic$' && oneb J | grep -Eq '^J  Combined: +2 slices in one PR on loki/24-combined-epic$' \
    && oneb J | grep -q '^J  say #24 loki/24-combined already exists on the origin from an earlier run; this run.s change is on loki/24-combined-epic$' \
    && oneb J | grep -q '^J  refs origin\[loki/24-combined,loki/24-combined-epic,main\] ' \
    && ok "one pr: a rerun whose combined branch is already on the origin from an earlier run still ends in 1 PR, on its own branch name, with the earlier branch untouched (no forced push, no per-slice fallback)" || bad "one pr: case J wrong: $(oneh J); $(oneb J | grep -E 'PR|Combined|refs|say')"
oneh K | grep -q '^K rc0 prs1 lines[1-8] .* gh\[api repos/acme/search/git/ref/heads/loki/24-combined --jq \.object\.sha|pr list --repo acme/search --state open --limit 200 --json url,headRefName,isCrossRepository\]$' \
    && ! oneh K | grep -Eq 'pr close|pr edit|pr merge|DELETE|--delete' \
    && oneb K | grep -q '^K  pushes loki/24-combined,loki/24-combined-epic$' && oneb K | grep -Eq '^K  PR: +https://github.com/acme/search/pull/61$' \
    && oneb K | grep -q '^K  receipt .* | body s1,s2 proof cost np closes earlier\[52,57\] ask$' \
    && ok "one pr: on GitHub a rerun links the earlier runs' open combined PRs of this issue (2) in its body and asks a person to close them; gh makes only read calls (no close, edit or delete), and a fork PR, another issue's PR, another branch and the new PR are not listed" || bad "one pr: case K wrong: $(oneh K); $(oneb K | grep -E 'pushes|PR|body')"
oneb P | grep -Eq '^P  pushes loki/24-combined(,loki/e10-[^,]*)*$' && ! oneb P | grep -q 'combined-' && oneb P | grep -q '^P  Combined: .*push refused or failed (rc=128)' \
    && ! oneh P | grep -q 'pr list' \
    && ok "one pr: a push that fails for another reason (no such branch on the origin) is not retried under a new name, and the Combined line carries its real cause" || bad "one pr: case P wrong: $(oneh P); $(oneb P | grep -E 'pushes|Combined|refs')"
oneb Q | grep -q '^Q  pushes loki/24-combined,loki/24-combined-epic$' && oneb Q | grep -Eq '^Q  PR: +https://github.com/acme/search/pull/81$' \
    && ok "one pr: on GitHub the remote tip read through the GitHub API (not in this run's history) makes the refused push a non-fast-forward, published under the run's own name" || bad "one pr: case Q wrong: $(oneh Q); $(oneb Q | grep -E 'pushes|PR|Combined')"
oneh N | grep -q '^N rc0 prs0 ' && ! oneb N | grep -q 'Combined:' && oneb N | grep -q '^N  refs origin\[main\] local\[\] ' \
    && ok "one pr: plain --no-pr still combines nothing" || bad "one pr: case N wrong: $(oneh N); $(oneb N | grep -E 'Combined|refs')"
[ "$(printf '%s\n' "$ONE" | grep -cE '^[A-F] rc0 prs[0-9] lines[1-8] ')" = 6 ] && oneh G | grep -q ' lines[1-8] ' \
    && ok "one pr: the final block (Outcome to Cost) stays at 8 lines or fewer in every case (D48)" || bad "one pr: a final block is over 8 lines or a case did not run"

# --- labels: engine10's own sizing sees the issue's epic label (split refused, so the issue runs as one run) ----------
L="$T/labels"
make_repo "$L" 0
LOKI_ISSUE_WHOLE_FIRST=0 E2E_STUB_MODE=done run_loki "$L" "$T/labels-stub.log" start acme/search#25 --no-pr --max-cost 5
LEV="$(ls "$L"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
lsize="$(python3 -I -c 'import json,sys; print(next((json.loads(l)["data"].get("size") for l in open(sys.argv[1]) if "\"variant\"" in l and json.loads(l)["type"] == "variant"), "none"))' "$LEV" 2>/dev/null)"
case "$OUT" in *"running the issue as one run"*) [ "$lsize" = "large" ] && ok "labels: the epic-label issue sizes large in engine10's own plan stage, as in triage" || bad "labels: engine10 sized the epic-label issue '${lsize:-none}' (rc $RC)" ;; *) bad "labels: the issue did not fall back to one run" ;; esac
grep -Eq '^Split planning: .*\(0 slice runs \+ 1 planning session\)$' <<< "$OUT" && ok "refused split: a reply with no JSON object is not re-asked (fl24), and its one planning session is reported on a Split planning line backlog adds" || bad "refused split: no Split planning line for 1 session: $(printf '%s\n' "$OUT" | grep -i 'split' | head -6 | tr '\n' ';')"

# --- lean + intake speed: a one-line fix on a 1246-file repo with 20 stale run branches --------------------------------
R="$T/big"
make_repo "$R" 240
echo "    fixture: $(git -C "$R" ls-files | wc -l | tr -d ' ') files, $(ls "$R"/tests/unit | wc -l | tr -d ' ') test files, $(stale "$R") stale loki/e10-* branches"
run_loki "$R" "$T/lean-stub.log" "fix the off-by-one in paginate()" --no-pr
EV="$(ls "$R"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
if [ -n "$EV" ]; then
    M="$(python3 -I - "$EV" <<'PY'
import json, sys
from datetime import datetime
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
ts = lambda e: datetime.fromisoformat(e["ts"].replace("Z", "+00:00")).timestamp()
s = next(e for e in ev if e["type"] == "stage.started" and e["stage"] == "intake")
c = next((e for e in ev if e["type"] in ("stage.completed", "stage.failed") and e["stage"] == "intake"), None)
f = next((e for e in ev if e["type"] == "session.started"), None)
v = next((e["data"] for e in ev if e["type"] == "variant"), {})
print("intake_s %.3f" % (ts(c) - ts(s)) if c else "intake_s none")
print("first_session_s %.3f" % (ts(f) - ts(s)) if f else "first_session_s none")
print("variant %s %s %s" % (v.get("size"), v.get("small_task_path"), v.get("plan_skipped")))
print("phases " + json.dumps((c or {}).get("data", {}).get("intake_timing")))
print("sealed %s" % any(e["type"] == "run.completed" for e in ev))
PY
)"
    printf '%s\n' "$M" | sed 's/^/    lean: /'
    intake_s="$(printf '%s\n' "$M" | sed -n 's/^intake_s //p')"
    first_s="$(printf '%s\n' "$M" | sed -n 's/^first_session_s //p')"
    python3 -I -c 'import sys; sys.exit(0 if sys.argv[1] != "none" and float(sys.argv[1]) < 15 else 1)' "$intake_s" \
        && ok "intake on the 1246-file, 20-stale-branch fixture took ${intake_s}s (< 15s)" || bad "intake took ${intake_s}s (>= 15s)"
    python3 -I -c 'import sys; sys.exit(0 if sys.argv[1] != "none" and float(sys.argv[1]) < 15 else 1)' "$first_s" \
        && ok "first model session started ${first_s}s after intake began (< 15s)" || bad "first model session started ${first_s}s after intake began (>= 15s)"
    grep -Eq '^variant (small|normal) lean True$' <<< "$M" && ok "one-line bug fix stays on the lean path (not large, plan skipped)" || bad "one-line bug fix left the lean path: $(printf '%s\n' "$M" | grep '^variant')"
    grep -q '^sealed True$' <<< "$M" && ok "the lean run ran to its sealed end" || bad "the lean run did not complete"
else
    bad "the lean run left no events.jsonl (rc $RC)"; printf '%s\n' "$OUT" | tail -10 | sed 's/^/    | /'
fi
case "$OUT" in *"split into"*|*"sizes large"*) bad "one-line bug fix was routed to decompose" ;; *) ok "one-line bug fix was not routed to decompose" ;; esac
left="$(stale "$R")"
[ "$left" = "0" ] && has "the 20 stale branches are swept after the run, not before it" "$OUT" "removed 20 run branch(es) left by earlier runs" || bad "stale branches left after the run: $left"

# --- guard: the lazy zero baseline trusts only an untouched environment ---------------------------------------------
G="$T/guard"
mkdir -p "$G/node_modules/dep" && echo 'module.exports = 1;' > "$G/node_modules/dep/index.js" && echo 'X=1' > "$G/.env"
GUARD="$(ROOT="$ROOT" G="$G" bun --no-env-file --config=/dev/null -e '
const { envChangedSince } = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts");
const { writeFileSync, rmSync } = await import("node:fs");
const g = process.env.G; await Bun.sleep(30); const since = Date.now(); await Bun.sleep(30);
const r = [envChangedSince(g, g, since, [".env", "node_modules"])];
writeFileSync(g + "/node_modules/dep/index.js", "module.exports = 2;"); r.push(envChangedSince(g, g, since, [".env", "node_modules"]));
r.push(envChangedSince(g, g, Date.now() + 1000, [".env", "node_modules"]));
rmSync(g + "/.env"); r.push(envChangedSince(g, g, Date.now() + 1000, [".env", "node_modules"]));
r.push(envChangedSince(g, g, Date.now() + 1000, null));
console.log(r.join(" "));
' 2>&1)"
[ "$GUARD" = "false true false true true" ] && ok "lazy zero guard: untouched trusted; dependency edit, deleted ignored file, unknown list withheld" || bad "lazy zero guard gave: $GUARD (want: false true false true true)"
# fl24 (FireLater#24 on v11.139.0): the implement session's own `tsc --noEmit` rewrote the ignored frontend/tsconfig.tsbuildinfo, the guard withheld the
# dependencies from every base rerun, 22 page tests red on base parsed no base ids, and their ids blocked the full suite. A tool's own output file is
# not the environment; a real ignored file (.env) changing still withholds.
G2="$T/guard2"
mkdir -p "$G2/web/node_modules/dep" && echo 'module.exports = 1;' > "$G2/web/node_modules/dep/index.js" && echo '{}' > "$G2/web/tsconfig.tsbuildinfo" && echo '{}' > "$G2/web/.eslintcache" && echo 'X=1' > "$G2/.env"
GUARD2="$(ROOT="$ROOT" G="$G2" bun --no-env-file --config=/dev/null -e '
const { envChangedSince } = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts");
const { writeFileSync } = await import("node:fs");
const g = process.env.G, ign = [".env", "web/node_modules", "web/tsconfig.tsbuildinfo", "web/.eslintcache"]; await Bun.sleep(30); const since = Date.now(); await Bun.sleep(30);
writeFileSync(g + "/web/tsconfig.tsbuildinfo", "{\"v\":2}"); writeFileSync(g + "/web/.eslintcache", "[]");
const r = [envChangedSince(g, g + "/web", since, ign)];
writeFileSync(g + "/.env", "X=2"); r.push(envChangedSince(g, g + "/web", since, ign));
console.log(r.join(" "));
' 2>&1)"
[ "$GUARD2" = "false true" ] && ok "lazy zero guard: a rewritten tsconfig.tsbuildinfo or .eslintcache (a tool's own output) keeps the base dependencies; a changed .env still withholds" || bad "lazy zero guard (tool output) gave: $GUARD2 (want: false true)"


# --- brief: the Project Model discovery brief keeps per-run text last so same-repo sessions share a cacheable prefix ------------------
# EXP-0002 audit F7: the per-run answer path sat before the tree and inlined files, so every later discovery on the same repo missed the cache.
BRIEF="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { buildBrief } = await import(process.env.ROOT + "/loki-ts/src/project_model/discover.ts");
const g = { tree: ["src/a.ts", "package.json"], files: [{ path: "package.json", text: "{\"name\":\"x\"}" }] };
const a = buildBrief(g, "/tmp/run-A/answer.json", null), b = buildBrief(g, "/tmp/run-B/answer.json", ["bad cite"]);
let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++;
const pre = a.slice(0, n);
console.log([pre.includes("Tracked files (depth-limited):\nsrc/a.ts"), pre.includes("<file path=\"package.json\">"), a.indexOf("/tmp/run-A") > a.indexOf("<file path="), b.indexOf("REJECTED") > b.indexOf("<file path="), a.endsWith("LOKI_DONE"), b.endsWith("LOKI_DONE")].join(" "));
' 2>&1)"
[ "$BRIEF" = "true true true true true true" ] && ok "discovery brief: two briefs for one repo share a prefix holding the tree and files; answer path and retry errors come after, just before LOKI_DONE" || bad "discovery brief gave: $BRIEF (want: true true true true true true)"

# --- diet: the manifests answer the Project Model, so a declared repo costs no discovery session -------------------------------------------
# 3-day ledger: discovery was 46-48% of Loki's spend. A pnpm workspace, a Python package and a Go module whose manifests declare a test command
# get a validated model with zero sessions (cached on the next call); a gitignored member package.json still counts; a fixture package.json is
# never a package; a repo whose manifests name no test command, a test script that fans out over the workspace (nx via `pnpm run test:ci`) now
# answers unknown with no session (no run on TanStack/query ever got an OK model from that session); a repo whose manifests name no test command
# still reaches the session, at low effort with a 4096-token output cap and at most 24 KiB of inlined files.
D="$T/diet"; mkdir -p "$D"
mkrepo() { git -C "$1" init -q -b main && git -C "$1" config user.name d && git -C "$1" config user.email d@example.invalid && git -C "$1" add -A && git -C "$1" commit -q -m base; }
W="$D/ws"; mkdir -p "$W/packages/core" "$W/packages/utils" "$W/packages/web" "$W/test/fixtures/app"
printf '{"name":"root","private":true,"scripts":{"test":"vitest run"}}\n' > "$W/package.json"; printf "packages:\n  - 'packages/*'\n" > "$W/pnpm-workspace.yaml"; echo 'lockfileVersion: 9' > "$W/pnpm-lock.yaml"
printf '{"name":"@w/core","scripts":{"test":"vitest run"},"dependencies":{"@w/utils":"workspace:*"}}\n' > "$W/packages/core/package.json"
printf '{"name":"@w/utils","scripts":{"test":"vitest run"}}\n' > "$W/packages/utils/package.json"
printf '{"name":"@w/web","scripts":{"dev":"vite"},"dependencies":{"react-dom":"18.3.1","@w/core":"workspace:*"}}\n' > "$W/packages/web/package.json"
printf '{"name":"fixture-app","scripts":{"test":"jest"}}\n' > "$W/test/fixtures/app/package.json"
mkdir -p "$W/packages/gen"; echo 'package.json' > "$W/packages/gen/.gitignore"; echo 'export {}' > "$W/packages/gen/index.ts" # zod ships a member whose package.json is gitignored
mkrepo "$W"; printf '{"name":"@w/gen","scripts":{"test":"vitest run"}}\n' > "$W/packages/gen/package.json"
F="$D/fan"; mkdir -p "$F/packages/a"; printf '{"name":"f","scripts":{"test":"pnpm run test:ci","test:ci":"nx run-many -t test"}}\n' > "$F/package.json"; printf "packages:\n  - 'packages/*'\n" > "$F/pnpm-workspace.yaml"
printf '{"name":"a","scripts":{"test":"vitest run"}}\n' > "$F/packages/a/package.json"; echo 'lockfileVersion: 9' > "$F/pnpm-lock.yaml"; mkrepo "$F"
P="$D/py"; mkdir -p "$P/src/pkg" "$P/tests" "$P/docs"; printf '[project]\nname = "pkg"\n\n[project.optional-dependencies]\ntest = ["pytest>=7"]\n' > "$P/pyproject.toml"
echo 'sphinx' > "$P/docs/requirements.txt"; echo 'def test_x(): assert True' > "$P/tests/test_x.py"; touch "$P/src/pkg/__init__.py"; mkrepo "$P"
G="$D/go"; mkdir -p "$G/cmd" "$G/docs"; printf 'module example.com/g\n\ngo 1.22\n' > "$G/go.mod"; printf 'module example.com/g/docs\n' > "$G/docs/go.mod"; printf 'package main\nfunc main() {}\n' > "$G/cmd/main.go"; mkrepo "$G"
N="$D/none"; mkdir -p "$N/a" "$N/b"; echo '{"name":"n"}' > "$N/package.json"; echo '{"name":"a"}' > "$N/a/package.json"; echo '{"name":"b"}' > "$N/b/package.json"
for i in $(seq 1 80); do head -c 3000 /dev/zero | tr '\0' 'x' > "$N/a/big$i.txt"; done; mkrepo "$N"
DIET="$(ROOT="$ROOT" D="$D" LOKI_E10_PM_STORE="$D/store" bun --no-env-file --config=/dev/null -e '
const { discoverProjectModel } = await import(process.env.ROOT + "/loki-ts/src/project_model/discover.ts");
const d = process.env.D, out = [];
const go = async (name, env = {}) => {
  const calls = []; Object.assign(process.env, env);
  const ctx = { repoDir: d + "/" + name, runDir: d + "/run-" + name, runId: "x", model: "claude-haiku-5-5", emit: () => {}, sessions: { run: async (o) => { calls.push(o); return { exit: 0, markers: {}, durationS: 1, killed: false, summary: "" }; } } };
  const r = await discoverProjectModel(ctx, new AbortController().signal, { budgetS: 120 }); for (const k of Object.keys(env)) delete process.env[k]; return { r, calls };
};
const pk = (r) => r.model.packages.map((p) => `${p.root}=${p.commands.test?.cmd ?? "-"}/${p.install ? p.install.cmd + "@" + p.install.cwd : "-"}`).join(",");
let { r, calls } = await go("ws");
const core = r.model.packages.find((p) => p.root === "packages/core"), web = r.model.packages.find((p) => p.root === "packages/web");
out.push(`ws ${calls.length} ${r.model.status} ${r.source} ${pk(r)} deps=${core?.dependsOn} ui=${web?.ui.boot?.cmd}`);
({ r, calls } = await go("ws")); out.push(`again ${calls.length} cached=${r.cached}`);
({ r, calls } = await go("py")); out.push(`py ${calls.length} ${r.source} ${pk(r)}`);
({ r, calls } = await go("go")); out.push(`go ${calls.length} ${r.source} ${pk(r)}`);
({ r, calls } = await go("none")); const inl = (calls[0]?.brief ?? "").split("<file path=").slice(1).join("").length;
out.push(`none ${calls.length > 0} effort=${calls[0]?.effort} max=${calls[0]?.maxOutputTokens} inlined<=24KiB=${inl > 0 && inl <= 24 * 1024 + 4096}`);
({ r, calls } = await go("fan")); out.push(`fan ${calls.length} ${r.model.status} ${r.owner} ${/test script over the whole workspace/.test(r.model.reason)} ${r.cached}`);
console.log(out.join("\n"));
' 2>&1)"
WDIET="ws 0 ok manifests .=pnpm test/pnpm install@.,packages/core=pnpm test/pnpm install@.,packages/gen=pnpm test/pnpm install@.,packages/utils=pnpm test/pnpm install@.,packages/web=-/pnpm install@. deps=packages/utils ui=pnpm run dev
again 0 cached=true
py 0 manifests .=python3 -m pytest -q/python3 -m pip install -e '.[test]'@.
go 0 manifests .=go test ./.../go mod download@.
none true effort=low max=4096 inlined<=24KiB=true
fan 0 unknown harness true false"
[ "$DIET" = "$WDIET" ] && ok "intake diet: pnpm workspace, Python package and Go module answered from their manifests with no session (cached after); fixture package skipped; a fan-out test script answers unknown with no session; no test command reaches a low-effort, capped session with at most 24 KiB inlined" \
    || { bad "intake diet gave:"; printf '%s\n' "$DIET" | sed 's/^/    | /'; }

# --- pr face: what a split's PRs look like (FireLater#21: six PRs titled "[NOT PROVEN] Loki 10: NOT PROVEN (e10-<run id>)", stacked ones with no CI) --
# Title: the slice title plus "(#21 s2)", the issue title plus "(#24)", else the task's first line; "[NOT PROVEN]" once, never the run id, clipped at a
# word. Body: a slice's inline "(1) ...; (2) ..." criteria are listed, Why is the slice title. A stacked PR into a branch the repo's pull_request
# workflows filter out says so (a scalar branches: counts, a pull_request_target workflow runs). A slice worktree whose detached deep verify is
# alive is left to a detached reaper: remove() returns at once, the reaper waits for the deep pid, copies the run dir into the kept receipt again
# (the addendum lands last), then removes the worktree, its loki/<name> branch and the empty temp root.
PF="$T/prface"; mkdir -p "$PF/run" "$PF/wf/.github/workflows" "$PF/wf2/.github/workflows"
printf 'on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main, develop]\njobs: {}\n' > "$PF/wf/.github/workflows/ci.yml"
printf 'on:\n  push:\n    tags: ["v*"]\njobs: {}\n' > "$PF/wf/.github/workflows/release.yml"
cp "$PF/wf/.github/workflows/ci.yml" "$PF/wf2/.github/workflows/ci.yml"; printf 'on: [pull_request]\njobs: {}\n' > "$PF/wf2/.github/workflows/lint.yml"
mkdir -p "$PF/wf3/.github/workflows" "$PF/wf4/.github/workflows"; printf 'on:\n  pull_request:\n    branches: main\njobs: {}\n' > "$PF/wf3/.github/workflows/ci.yml"
cp "$PF/wf/.github/workflows/ci.yml" "$PF/wf4/.github/workflows/ci.yml"; printf 'on:\n  pull_request_target:\n    branches: [main]\njobs: {}\n' > "$PF/wf4/.github/workflows/label.yml"
G="$PF/repo"; mkdir -p "$G" && git -C "$G" init -q -b main && git -C "$G" config user.name rs && git -C "$G" config user.email rs@example.invalid && printf 'x\n' > "$G/a" && git -C "$G" add a && git -C "$G" commit -q -m base
PFO="$(PF="$PF" G="$G" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const pr = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/pr.ts"), ro = await import(process.env.ROOT + "/loki-ts/src/util/run_outputs.ts"), hl = await import(process.env.ROOT + "/loki-ts/src/engine10/hold_labels.ts"), ep = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts"), ir = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const { writeFileSync, mkdirSync, existsSync } = await import("node:fs"), { spawn, execFileSync } = await import("node:child_process"), pf = process.env.PF, run = pf + "/run", out = [];
const slice = ep.sliceTask("asklokesh/FireLater", { number: 21, title: "Errors", body: "", labels: [] }, { id: "s2", title: "Retry utility and recovery handlers", acceptance: ["withRetry(op, opts) retries; never a write", "isTransientError(e) is false for 4xx", "npm test passes"], depends_on: ["s1"], files: [] }, 1, 4, "s1");
out.push(pr.prTitle("NOT_PROVEN", run, slice), pr.prTitle("VERIFIED", run, slice));
writeFileSync(run + "/issue.json", JSON.stringify({ provider: "github", repo: "acme/search", number: 24, title: "Implement Advanced Search and Filtering with Full-Text Search Support", body: "" }));
out.push(pr.prTitle("NOT_PROVEN", run, "## Problem\nsearch is slow"));
writeFileSync(run + "/issue.json", "{}"); out.push(pr.prTitle("VERIFIED", run, "fix the off-by-one in paginate()\nmore"), pr.prTitle("NOT_PROVEN", run, "word ".repeat(40)).length <= 100 ? "clipped" : "long", pr.prTitle("NOT_PROVEN", run, ""));
const emo = pr.prTitle("VERIFIED", run, "x".repeat(96) + "\u{1F600}".repeat(6)); out.push(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emo) ? "split pair" : "whole code points");
const rows = ["withRetry(op, opts) retries; never a write", "isTransientError(e) is false for 4xx", "npm test passes"].map((line) => ({ line, status: "met", evidence: "ran" })), receipt = { issue_acceptance: rows };
const body = pr.resultBody({ runId: "e10-x", verdict: "NOT_PROVEN", result: hl.runResultOf({ runId: "e10-x", events: [], receipt: null }), receipt, outputs: { intake: { task: slice, title: slice.slice(0, 72) } }, rest: [], assumed: "", lead: "", links: "", evidence: "", notes: [], sha: null, signed: null, route: null, template: null, marker: null });
out.push(`asked ${body.split("\n").filter((l) => l.startsWith("| ") && rows.some((r) => l.startsWith("| " + r.line + " |"))).length}`);
out.push(ro.prWorkflowsSkipping(pf + "/wf", "loki/e10-a").join(",") || "none", ro.prWorkflowsSkipping(pf + "/wf", "main").join(",") || "none", ro.prWorkflowsSkipping(pf + "/wf2", "loki/e10-a").join(",") || "none", ro.prWorkflowsSkipping(pf + "/wf3", "loki/e10-a").join(",") || "none", ro.prWorkflowsSkipping(pf + "/wf3", "main").join(",") || "none", ro.prWorkflowsSkipping(pf + "/wf4", "loki/e10-a").join(",") || "none");
out.push(ro.stackSection({ LOKI_PR_REFS: "acme/search#21" }, "loki/e10-a", false, pf + "/wf").includes("(ci.yml) do not run for a pull request into `loki/e10-a`") ? "ci note" : "no ci note");
// reaper: a worktree whose run recorded a live deep.started pid is handed to a detached reaper; remove() does not wait
const g = process.env.G, keep = pf + "/keep", wt = ir.makeWorktrees(g), p = wt.create("epic-9-s1", "HEAD"), rd = p + "/.loki/runs/e10-z"; mkdirSync(rd, { recursive: true });
const child = spawn("sleep", ["2"], { stdio: "ignore" }); writeFileSync(rd + "/events.jsonl", JSON.stringify({ type: "deep.started", data: { pid: child.pid } }) + "\n");
const t0 = Date.now(); wt.remove("epic-9-s1", p, keep); out.push(Date.now() - t0 < 1000 && existsSync(p) ? "returned at once, kept" : "waited or removed under deep");
writeFileSync(rd + "/receipt-addendum-1.json", "{}\n"); // the deep worker writes its addendum last
const root = p.slice(0, p.lastIndexOf("/")), branch = () => { try { execFileSync("git", ["-C", g, "rev-parse", "--verify", "-q", "refs/heads/loki/epic-9-s1"], { stdio: "ignore" }); return true; } catch { return false; } };
for (let i = 0; i < 80 && (existsSync(p) || existsSync(root) || branch()); i++) await new Promise((r) => setTimeout(r, 250)); // the reaper removes the directory, then the root and the branch; wait for all three (bounded 20s)
out.push(existsSync(p) ? "still there" : "removed after deep", branch() ? "branch left" : "branch gone", existsSync(root) ? "root left" : "root gone", existsSync(keep + "/receipts/e10-z/receipt-addendum-1.json") ? "addendum kept" : "addendum lost");
console.log(out.join(" | "));
' 2>&1)"
WPF="[NOT PROVEN] Retry utility and recovery handlers (#21 s2) | Retry utility and recovery handlers (#21 s2) | [NOT PROVEN] Implement Advanced Search and Filtering with Full-Text Search Support (#24) | fix the off-by-one in paginate() | clipped | [NOT PROVEN] Loki change | whole code points | asked 3 | ci.yml | none | none | ci.yml | none | none | ci note | returned at once, kept | removed after deep | branch gone | root gone | addendum kept"
[ "$PFO" = "$WPF" ] && ok "pr face: titles say the slice or issue and its ref, the outcome once, never the run id; the acceptance lines listed in the result body; a filtered-out stacked base is named; a live deep verify hands its worktree to a reaper that keeps the addendum and removes worktree, branch and root" \
    || bad "pr face gave: $PFO (want: $WPF)"

# --- Q1 ISSUE-ACCEPTANCE: an issue's own acceptance list is the run's acceptance set, verbatim; seal caps VERIFIED at NOT PROVEN with
# "not addressed: <line>" for every required line the cross-review did not mark MET. FireLater#24's real body (nine "- [ ] " lines).
FL24_BODY="$(cat "$ROOT/tests/min/fixtures/issue-acceptance/firelater-24-body.md")"
IA="$(cd "$ROOT/loki-ts" && FL24_BODY="$FL24_BODY" bun --no-env-file --config=/dev/null -e '
const ic = await import("./src/util/intent_card.ts");
const fl = ic.issueAcceptance("Implement Advanced Search and Filtering with Full-Text Search Support\n\n" + process.env.FL24_BODY);
const heading = ic.issueAcceptance("Fix search\n\n**Acceptance criteria**\n- results are ranked\n- an empty query returns nothing\n\n**Notes**\n- not an ask");
const plainHead = ic.issueAcceptance("Fix\n\nAcceptance criteria:\n1. one works\n2) two works\n- [x] already done\n## Other\n- not an ask");
const none = ic.issueAcceptance("Fix the off-by-one in paginate()\n\n- it drops the last item\n- see #12");
const attest = ic.issueAcceptance("Fix\n- [ ] alpha works\n- [x] beta\n- [ ] I have searched existing issues");
const nested = ic.issueAcceptance("Fix\n\n## Acceptance criteria\n### Backend\n- ranks results\n  across every field\n\n  trailing prose\n### Out of scope\n- not this\n### Future work\n- nor this\n### Frontend\n- shows the rank\n## Notes\n- not an ask");
console.log([fl.length, JSON.stringify(fl), JSON.stringify(heading), JSON.stringify(plainHead), JSON.stringify(none), JSON.stringify(attest), JSON.stringify(nested)].join(" | "));
' 2>&1)"
WIA='9 | ["Implement PostgreSQL full-text search with ranking","Create advanced filter query builder","Add filter template save/load functionality","Implement search history tracking","Build faceted search UI","Create search analytics dashboard","Add comprehensive search tests","Document search query syntax","Optimize search performance for large datasets"] | ["results are ranked","an empty query returns nothing"] | ["one works","two works"] | [] | ["alpha works"] | ["ranks results across every field","shows the rank"]'
[ "$IA" = "$WIA" ] && ok "issue acceptance: FireLater#24 gives its nine lines verbatim, in order; a bold or plain Acceptance criteria heading without checkboxes is read; no list gives none; checked boxes and attestations are left out; a subsection of the list is read, a wrapped item stays whole, an out of scope subsection and the next section are not" \
    || bad "issue acceptance gave: $IA"

# #688 PLAN-SCOPE: with the issue's own acceptance lines the plan may not scope any of them out. The brief swaps the optional "Out of scope:"
# permission for "they are the scope"; a plan-written Out of scope line is dropped from the printed and stored card and kept as scope_narrowed.
PS="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const ic = await import("./src/util/intent_card.ts"), pl = await import("./src/engine10/stages/plan.ts");
const I = ic.INTENT_CARD_INSTRUCTION, T = ic.intentCardInstruction(true), OLD = "You may add one optional line starting";
const c1 = ic.intentCardInstruction(false) === I && I.includes(OLD) && !T.includes(OLD) && T.includes("they are the scope");
const base = pl.buildPlanBrief("t", ["f.ts"], "/x/plan-output.txt", undefined, true), off = pl.buildPlanBrief("t", ["f.ts"], "/x/plan-output.txt", undefined, true, false, false, undefined, false), on = pl.buildPlanBrief("t", ["f.ts"], "/x/plan-output.txt", undefined, true, false, false, undefined, true);
const c2 = base === off && base.includes(OLD) && on.includes("they are the scope") && !on.includes(OLD);
const raw = "1. migrate routes\nWhat I think you want: migrate the routes\nAcceptance: every route uses the helper\nOut of scope: migrating every route\nAcceptance: tests pass";
const w = process.stderr.write.bind(process.stderr); let printed = ""; (process.stderr as any).write = (s: string) => { printed += s; return true; };
const withIssue = await ic.applyIntent(raw, true, "/nonexistent", () => {}, ["a", "b", "c", "d", "e", "f", "g"]);
const shown = printed; printed = "";
const plain = await ic.applyIntent(raw, true, "/nonexistent", () => {}, []);
(process.stderr as any).write = w;
const wd = withIssue.data as any, pd = plain.data as any;
const c3 = shown.length > 0 && !/out of scope/i.test(shown) && wd.scope_narrowed === "migrating every route" && !wd.intent_card.some((l: string) => /^out of scope/i.test(l)) && /out of scope/i.test(printed) && pd.intent_card.some((l: string) => /^out of scope/i.test(l)) && !("scope_narrowed" in pd);
console.log(JSON.stringify([c1, c2, c3]));
' 2>&1)"
[ "$PS" = "[true,true,true]" ] && ok "plan scope: issue lines swap the Out of scope permission for 'they are the scope' (no issue lines: brief byte-identical); a plan Out of scope line is dropped from the card and kept as scope_narrowed" \
    || bad "plan scope gave: $PS"
# #765 ONE LIST: the live console (a terminal) lists the issue's acceptance lines with their state, so while it owns the terminal the supervisor
# marks the worker (LOKI_E10_CONSOLE_ACCEPTANCE=1) and the printed card leaves the issue's own lines out; the plan's own extra Acceptance line,
# the intent line and the stored card are unchanged, and with no mark (pipes, CI, LOKI_CONSOLE=0) the print is one count line for the issue's list.
# Planted defect (turned the leg red, then reverted): printedCard returns the card unchanged (the marked print still has the 2 issue lines).
CA="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const ic = await import("./src/util/intent_card.ts"), K = ic.CONSOLE_ACCEPTANCE_ENV;
const raw = "1. add search\nWhat I think you want: search\nAcceptance: a\nAcceptance: an extra line of the plan";
const cap = async (mark: boolean, text: string, lines: string[]) => { if (mark) process.env[K] = "1"; else delete process.env[K]; const w = process.stderr.write.bind(process.stderr); let out = ""; (process.stderr as any).write = (x: string) => { out += x; return true; }; let r; try { r = await ic.applyIntent(text, true, "/nonexistent", () => {}, lines); } finally { (process.stderr as any).write = w; delete process.env[K]; } return { out, data: JSON.stringify(r.data) }; };
const off = await cap(false, raw, ["a", "b"]), on = await cap(true, raw, ["a", "b"]), onlyOff = await cap(false, "", ["a", "b"]), onlyOn = await cap(true, "", ["a", "b"]), plainOn = await cap(true, raw, []), plainOff = await cap(false, raw, []);
const n = (t: string) => (t.match(/^Acceptance: (a|b)$/gm) ?? []).length;
const C2 = "2 things to prove, from the issue (list: loki status)";
console.log(JSON.stringify([off.out.includes(C2) && n(off.out) === 0 && !off.out.includes("an extra line of the plan"), !on.out.includes(C2) && n(on.out) === 0, on.out.includes("What I think you want") && off.out.includes("What I think you want"), on.data === off.data && on.data.includes("an extra line of the plan"), onlyOff.out.includes(C2) && n(onlyOff.out) === 0, onlyOn.out === "", plainOn.out === plainOff.out && !plainOn.out.includes("to prove, from the issue")]));
' 2>&1)"
[ "$CA" = '[true,true,true,true,true,true,true]' ] && ok "one list (#765): an issue's own list is printed as one line with its count (the lines are in loki status), and not at all while the live console lists them; the plan's extra Acceptance line is no longer printed but stays in the stored card; the intent line stays; a request with no list prints as before" \
    || bad "one list (#765) gave: $CA"
ia_run() { # ia_run <name> <line-check reply file or -> <VAR=value...>: the FireLater#24 body (or IA_BODY) as acme/search#24 on the stub, the switch on unless IA_ON is set empty; sets IAD, IARUN, IAOUT
    local name="$1" reply="$2" d="$T/ia-$1"; shift 2
    make_repo "$d" 0
    run_loki_env "$d" "$d.stub.log" E2E_STUB_MODE=done EPIC_BODY="${IA_BODY:-$FL24_BODY}" LOKI_E10_ISSUE_ACCEPTANCE="${IA_ON-1}" E2E_STUB_PROOF=off E2E_STUB_LINECHECK_LOG="$d.linecheck" E2E_STUB_LINECHECK_FILE="$reply" "$@" -- start acme/search#24 --no-pr --max-cost 5
    IAD="$d"; IAOUT="$OUT"; IARUN="$(dirname "$(ls "$d"/.loki/runs/*/receipt.json 2>/dev/null | head -1)")"
}
ia_facts() { python3 -I - "$IARUN/receipt.json" <<'PY2'
import json, sys
r = json.load(open(sys.argv[1]))
ia = r.get("issue_acceptance") or []
na = [n for n in r.get("not_proven", []) if n.startswith(("not addressed: ", "acceptance not reviewed: "))]
ev = sum(1 for x in ia if x.get("status") == "met" and x.get("evidence"))
print(r.get("verdict"), len(ia), sum(1 for x in ia if x.get("status") == "met"), ev, len(na), "check" if r.get("issue_acceptance_check") else "nocheck", json.dumps(na))
PY2
}
{ for i in 1 2 3 4 5 6 7; do printf 'MET %s: src/search.ts and its test cover it\n' "$i"; done; } > "$T/ia-seven.txt"
{ for i in 1 2 3 4 5 6 7 8 9; do printf 'MET %s: verify check bun test passed\n' "$i"; done; } > "$T/ia-nine.txt"
{ for i in 1 2 3 4 5 6 7 8; do printf 'MET %s: verify check bun test passed\n' "$i"; done; printf 'MET 9\n'; } > "$T/ia-noevidence.txt"
ia_run seven "$T/ia-seven.txt"
IA7="$(ia_facts)"; IA7P="$(cat "$IAD.linecheck" 2>/dev/null)"; IA7OUT="$IAOUT"
printf '    issue acceptance, seven of nine MET: %s\n' "$IA7"
[ "$IA7" = 'NOT_PROVEN 9 7 7 2 check ["not addressed: Document search query syntax", "not addressed: Optimize search performance for large datasets"]' ] \
    && ok "issue acceptance e2e: a line check marking seven of FireLater#24's nine lines MET (with evidence) seals NOT_PROVEN with the two others not addressed, verbatim; the check is on the receipt" || bad "issue acceptance seven of nine gave: $IA7"
grep -qF "9. Optimize search performance for large datasets" <<< "$IA7P" && grep -qF "1. Implement PostgreSQL full-text search with ranking" <<< "$IA7P" && grep -qF '```diff' <<< "$IA7P" \
    && ok "issue acceptance e2e: the line check gets the issue's nine lines numbered verbatim and the diff" || bad "issue acceptance: line-check prompt lacks the numbered lines or the diff"
[ "$(grep -cF "9 things to prove, from the issue (list: loki status)" <<< "$IA7OUT")" = 1 ] && ! grep -qF "Acceptance: Document search query syntax" <<< "$IA7OUT" \
    && ok "issue acceptance e2e: the issue's own nine lines are printed as one line with their count, not one by one" || bad "issue acceptance: the count line is not printed once or the lines are still printed ($(grep -c 'Acceptance:' <<< "$IA7OUT") Acceptance lines)"
# the change of this run brings a test of its own that fails without it on add(), a name the code already had: without one the lines alone cannot give VERIFIED
IA_OWN=(E2E_STUB_MODE=stack E2E_STUB_TARGET=calc.ts E2E_STUB_REPLACE='(a: number, b: number): number {' E2E_STUB_SNIPPET='(a: number, b: number, c = 0): number {'
    E2E_STUB_EDIT_FILE=calc.ts E2E_STUB_EDIT_FROM='return a + b;' E2E_STUB_EDIT_TO='return a + b + c;' E2E_STUB_TEST_APPEND='test("add three", () => { expect(calc.add(1, 2, 4)).toBe(7); });')
# and the separate session brings a check of the same behaviour for each line (ia_outside <lines>): the change's own test passes no label by itself. These legs
# ask for that change: a check of add() shows nothing of FireLater#24's lines, which name PostgreSQL, and the label says so.
IA_ADD_TITLE='Let add take an optional third number'
IA_ADD_BODY='## Acceptance Criteria
- [ ] add gives the sum of three numbers
- [ ] add gives the sum of two numbers when the third is left out
- [ ] a third number below zero is taken off the sum
- [ ] a first number below zero works with a third number
- [ ] a second number below zero works with a third number
- [ ] a third number of zero changes nothing
- [ ] callers that pass two numbers need no edit
- [ ] the third number is optional in the type
- [ ] calc.test.ts covers the third number'
ia_outside() {
    printf '#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\n'
    for i in $(seq 1 "$1"); do printf '%s\n' "loki_cmd $i 'add takes a third number' bun -e 'import { add } from \"./calc\"; const f = add as (...n: number[]) => number; const got = [f(2, 3, 4), f(5, -1, 6), f(8, 5)]; console.log(\"add gives \" + JSON.stringify(got)); process.exit(JSON.stringify(got) === \"[9,10,13]\" ? 0 : 1);'"; done
}
ia_outside 9 > "$T/ia-outside-9.sh"; ia_outside 1 > "$T/ia-outside-1.sh"
IA_OUT9=(E2E_STUB_PROVER=task E2E_STUB_PROVER_FILE="$T/ia-outside-9.sh"); IA_OUT1=(E2E_STUB_PROVER=task E2E_STUB_PROVER_FILE="$T/ia-outside-1.sh")
IA_BODY="$IA_ADD_BODY" ia_run nine "$T/ia-nine.txt" EPIC_TITLE="$IA_ADD_TITLE" "${IA_OWN[@]}" "${IA_OUT9[@]}"
IA9="$(ia_facts)"
[ "$IA9" = 'VERIFIED 9 9 9 0 check []' ] && ok "issue acceptance e2e: all nine MET with evidence keeps VERIFIED" || bad "issue acceptance nine of nine gave: $IA9"
ia_run noevidence "$T/ia-noevidence.txt"
IANE="$(ia_facts)"
[ "$IANE" = 'NOT_PROVEN 9 8 8 1 check ["not addressed: Optimize search performance for large datasets"]' ] && ok "issue acceptance e2e: a MET with no evidence phrase counts as not addressed" || bad "issue acceptance MET without evidence gave: $IANE"
# MEASURED-LABELS (G4, summary-parse review): the session does the work and still declines part of the issue with a conflict claim; every check passes and
# one acceptance line is unmet. The claim labels nothing (the run reads as with no claim), so the gate that holds it is ISSUE-ACCEPTANCE in seal.ts
# (issueNotes from notAddressedNotes, which caps VERIFIED at NOT PROVEN): NOT PROVEN with that line not addressed and the claim disclosed, never VERIFIED.
# Planted defect: seal.ts issueNotes = [] (the acceptance gate bypassed); this leg then reads VERIFIED (rebuild dist).
ia_run claimpart "$T/ia-noevidence.txt" E2E_STUB_DONE_CONFLICT="calc.test.ts:3 pins add(); optimizing search for large datasets is out of scope here"
IACL="$(ia_facts)"
[ "$IACL" = 'NOT_PROVEN 9 8 8 1 check ["not addressed: Optimize search performance for large datasets"]' ] && python3 -I -c 'import json,sys; np=json.load(open(sys.argv[1]))["not_proven"]; sys.exit(0 if any(n.startswith("conflict claimed by the session and not measured by Loki") for n in np) else 1)' "$IARUN/receipt.json" \
    && ok "declined part (MEASURED-LABELS): a conflict claim over one unmet acceptance line with every check passing seals NOT_PROVEN with the line not addressed and the claim disclosed, never VERIFIED" || bad "declined part gave: $IACL"
ia_run fail "$T/ia-missing.txt"
IAF="$(ia_facts)"
case "$IAF" in 'NOT_PROVEN 9 0 0 1 check ["acceptance not reviewed: '*) ok "issue acceptance e2e: a line check that cannot answer (after one retry) caps NOT_PROVEN with one 'acceptance not reviewed' line" ;; *) bad "issue acceptance failed check gave: $IAF" ;; esac
IA_ON=0 ia_run off "$T/ia-seven.txt" "${IA_OWN[@]}" "${IA_OUT9[@]}"
IAOFF="$(ia_facts)"
[ "$IAOFF" = 'VERIFIED 0 0 0 0 nocheck []' ] && [ ! -s "$IAD.linecheck" ] && ok "issue acceptance e2e: with LOKI_E10_ISSUE_ACCEPTANCE=0 no check runs and the receipt keys and label are as before the check existed" || bad "issue acceptance default off gave: $IAOFF"
# RW-02 TITLE STAND-IN changed this leg's expectation (was 'VERIFIED 0 0 0 0 nocheck []' with no check call): an issue in prose has its title line as the
# one acceptance line (no plan session is added), so the check runs against that line. The old expectation is the opt-out leg below.
IA_BODY='Whoever sums three numbers has to call it twice today. Two numbers go on working as they do.' ia_run nolist "$T/ia-seven.txt" EPIC_TITLE="$IA_ADD_TITLE" "${IA_OWN[@]}" "${IA_OUT1[@]}"
IANL="$(ia_facts)"
IANLS="$(python3 -I -c 'import json, sys; r = json.load(open(sys.argv[1])); print(r.get("issue_acceptance_source"), r["issue_acceptance"][0]["line"])' "$IARUN/receipt.json" 2>&1)"
[ "$IANL" = 'VERIFIED 1 1 1 0 check []' ] && [ -s "$IAD.linecheck" ] && [ "$IANLS" = "title $IA_ADD_TITLE" ] && ! grep -q '^plan' "$IAD.stub.log" \
    && ok "issue acceptance e2e: an issue with no list has its title as the one line (receipt source title), the check runs against it, and no plan session is added" || bad "issue acceptance with no list gave: $IANL; source and line '$IANLS'; plan sessions $(grep -c '^plan' "$IAD.stub.log" 2>/dev/null)"
IA_BODY='Whoever sums three numbers has to call it twice today. Two numbers go on working as they do.' ia_run nolist-off "$T/ia-seven.txt" EPIC_TITLE="$IA_ADD_TITLE" LOKI_E10_TITLE_ACCEPTANCE=0 "${IA_OWN[@]}" "${IA_OUT1[@]}"
IANLO="$(ia_facts)"
[ "$IANLO" = 'VERIFIED 0 0 0 0 nocheck []' ] && [ ! -s "$IAD.linecheck" ] && ! grep -q '"issue_acceptance"' "$IARUN/events.jsonl" 2>/dev/null \
    && ok "issue acceptance e2e: with LOKI_E10_TITLE_ACCEPTANCE=0 an issue with no list runs no check and keeps the keys and label it had" || bad "issue acceptance with no list, title stand-in off, gave: $IANLO"
# PROVES THE CHANGE (engine10/proof_rerun.ts proofOnBase, LOKI_E10_PROOF_BASE, LOKI_E10_PROOF_BASE_CAP): the kept proof script is run a second time against
# the base commit. A check that also passes there proves nothing about the change; a line whose passing checks all pass there is named (and, under the cap,
# not met). Real git, real bash, no model: a repository whose change adds one file, with installed node_modules that are not in the commit, and a script
# that names the repository by its literal path (as 17 of 19 stored scripts did) and, on the base side, deletes node_modules (as a script running `npm ci`
# does: it emptied a linked directory's target when measured).
PBR="$T/pb-repo"; mkdir -p "$PBR/node_modules/dep" && (cd "$PBR" && git init -q && git config user.email t@example.invalid && git config user.name t \
    && printf 'node_modules\n.loki\n' > .gitignore && echo old > app.txt && git add .gitignore app.txt && git commit -qm base \
    && echo new > feature.txt && git add feature.txt && git commit -qm change) || bad "proof on base: fixture repository"
echo installed > "$PBR/node_modules/dep/index.js"; PBBASE="$(git -C "$PBR" rev-parse HEAD~1)"; PBRUN="$PBR/.loki/runs/r1"; mkdir -p "$PBRUN"
pb_script() { { printf '. "$LOKI_SCRATCH/loki-check.sh"\nR=%s\n' "$(cd "$PBR" && pwd -P)"; cat; printf 'exit 0\n'; } > "$PBRUN/loki-proof.sh"; }
pb_run() { ROOT="$ROOT" PBR="$PBR" PBRUN="$PBRUN" PBBASE="${PB_BASE-$PBBASE}" bun --no-env-file --config=/dev/null -e '
const p = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"), asks = ["Add the feature file", "The app file is still there", "Ship it", "Install the dependencies"];
const env = { ...process.env, LOKI_E10_PROOF_BASE: "1", ...JSON.parse(process.env.PB_ENV ?? "{}") }; // the comparison is opt-in; this block tests it switched on
const head = await p.rerunProof(process.env.PBR, process.env.PBRUN, undefined, env), base = await p.proofOnBase(process.env.PBR, process.env.PBRUN, process.env.PBBASE, head, undefined, env);
const st = (b) => p.ruleStatus(asks, head, b).map((s) => s.status[0]).join("");
console.log([head.proved, head.failed, base ? (base.available ? "available" : base.all_same ? "all-same" : "unavailable") : "off", base?.base_checks ?? "-", base?.same_total ?? "-", base?.cached ? "cached" : "ran", st(base), st(p.proofBaseCapOn(env) ? base : null), p.provesNothing(asks, head, base).join(","), p.baseFacts(asks, head, base).length].join(" "));' 2>&1 | tail -1; }
pb_script <<'EOF'
loki_cmd 1 "the feature file exists" test -f "$R/feature.txt"
loki_cmd 2 "the app file is there" test -f "$R/app.txt"
loki_cmd 3 "nothing at all" true >/dev/null
loki_cmd 4 "dependencies are installed on port 4123" test -f "$R/node_modules/dep/index.js"
[ -f "$R/feature.txt" ] || rm -rf "$R/node_modules"/*
EOF
PB1="$(pb_run)"; printf '    proof on base, first run: %s\n' "$PB1"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# R1-3: a line whose only passing check is inert (true) now reads unmet in the status string.
case "$PB1" in "4 0 available 4 3 ran mmuu mmum 3,4 2") ok "proof on base: of four passing checks the three that also pass on the base commit are found (the literal repository path is redirected to the base tree, node_modules is carried over); lines 3 and 4, proved only by such checks, are named and are not met under the rule; line 1 stays met; a line that asks that something is still there is left alone; a check whose output the script sent to /dev/null is counted on both sides from the result file; by default the label rule is unchanged" ;; *) bad "proof on base gave: $PB1" ;; esac
[ "$(cat "$PBR/node_modules/dep/index.js" 2>/dev/null)" = installed ] && ok "proof on base: a script that deletes node_modules on the base side leaves the repository's own node_modules whole (copied, never linked)" || bad "proof on base: the base run reached the repository's own node_modules"
[ -z "$(git -C "$PBR" status --porcelain)" ] && [ "$(git -C "$PBR" worktree list | wc -l | tr -d ' ')" = 1 ] && [ "$(git -C "$PBR" rev-parse --abbrev-ref HEAD)" != HEAD ] && [ "$(git -C "$PBR" rev-parse HEAD~1)" = "$PBBASE" ] \
    && ok "proof on base: the working tree, its branch and the worktree list are as before the base run" || bad "proof on base left: $(git -C "$PBR" status --porcelain | head -3) / $(git -C "$PBR" worktree list | wc -l) worktrees"
PB2="$(PB_ENV='{"LOKI_E10_PROOF_BASE_CAP":"1"}' pb_run)"
case "$PB2" in "4 0 available 4 3 cached mmuu mmuu 3,4 2") ok "proof on base: LOKI_E10_PROOF_BASE_CAP=1 makes it a cap, and the base result kept in the run directory is reused, so the same script on the same base commit is not run twice" ;; *) bad "proof on base cap and cache gave: $PB2" ;; esac
PB4="$(PB_ENV='{"LOKI_E10_PROOF_BASE":"0"}' pb_run)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# R1-3: a line whose only passing check is inert (true) now reads unmet in the status string.
case "$PB4" in "4 0 off - - ran mmum mmum  0") ok "proof on base: LOKI_E10_PROOF_BASE=0 runs nothing on the base commit" ;; *) bad "proof on base opt-out gave: $PB4" ;; esac
pb_script <<'EOF'
test -f "$R/feature.txt" || { echo "setup needs the feature"; exit 1; }
loki_cmd 1 "the feature file exists" test -f "$R/feature.txt"
loki_cmd 3 "nothing at all" true
EOF
PB5="$(PB_ENV='{"LOKI_E10_PROOF_BASE_CAP":"1"}' pb_run)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# R1-3: a line whose only passing check is inert (true) now reads unmet in the status string.
case "$PB5" in "2 0 unavailable 0 0 ran muuu muuu  0") ok "proof on base: a base run whose setup stops before any check is 'not available': no line loses its mark for it, even under the cap" ;; *) bad "proof on base with a base that cannot start gave: $PB5" ;; esac
pb_script <<'EOF'
loki_cmd 1 "the app file is there" test -f "$R/app.txt"
loki_cmd 3 "nothing at all" true
loki_cmd 4 "nothing either" true
EOF
PB6="$(PB_ENV='{"LOKI_E10_PROOF_BASE_CAP":"1"}' pb_run)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# R1-3: a line whose only passing check is inert (true) now reads unmet in the status string.
case "$PB6" in "3 0 all-same 3 3 ran muuu muuu  0") ok "proof on base: when every passing check also passes on the base commit the comparison says so and strips nothing (the base run cannot be told from the change)" ;; *) bad "proof on base, all checks the same, gave: $PB6" ;; esac
PB7="$(PB_BASE=0000000000000000000000000000000000000000 PB_ENV='{"LOKI_E10_PROOF_BASE_CAP":"1"}' pb_run)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# R1-3: a line whose only passing check is inert (true) now reads unmet in the status string.
case "$PB7" in "3 0 unavailable 0 0 ran muuu muuu  0") ok "proof on base: a base commit that cannot be checked out is 'not available', never a cap" ;; *) bad "proof on base with no base commit gave: $PB7" ;; esac
# THE SAME TOOLS (FireLater #137): the sessions got PostgreSQL's directory on their PATH from the environment card and Loki's own run did not, so 118 of 187
# checks failed on "psql: command not found" and a needless repair session followed. Planted defect: drop cardPathEnv in runProofScript; this reads "0 1".
mkdir -p "$T/pb-tools"; printf '#!/bin/sh\necho 1\n' > "$T/pb-tools/loki-pb-psql"; chmod +x "$T/pb-tools/loki-pb-psql"
printf '{"needed":["postgres"],"found":[],"path_appended":["%s"],"line":null}\n' "$T/pb-tools" > "$PBRUN/env-card.json"
pb_script <<'EOF'
loki_cmd 1 "the database answers" loki-pb-psql -c "select 1"
EOF
PB8="$(PB_ENV='{"LOKI_E10_PROOF_BASE":"0"}' pb_run)"; rm -f "$PBRUN/env-card.json"
case "$PB8" in "1 0 off "*) ok "proof on base: Loki's own run finds the tools the environment card put on the sessions' PATH" ;; *) bad "Loki's own run without the card's directories: $PB8" ;; esac
# RUN-SPEED: a check whose command the proof script's own shell cannot find could not run (not_run), and the line says so; a command that a child shell cannot find is a
# failed check. Planted defects: classify exit 127 alone (the child-shell row reads not_run 1); drop the not_run field (the first row reads 0).
pb_notrun() { ROOT="$ROOT" PBR="$PBR" PBRUN="$PBRUN" bun --no-env-file --config=/dev/null -e '
const p = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"), asks = ["Use the tool"];
const r = await p.rerunProof(process.env.PBR, process.env.PBRUN, undefined, { ...process.env, LOKI_E10_PROOF_BASE: "0" }), s = p.ruleStatus(asks, r, null)[0];
console.log([r.not_run ?? 0, (r.not_run_names ?? []).join(","), r.proved, r.failed, s.status, /could not start a check of this line: loki-pb-no-such-tool was not found on this machine/.test(s.reason ?? "") ? "named" : "plain", r.not_run ? (p.notRunBrief(r).includes("Do not change what any check asks") ? "brief" : "nobrief") : "-"].join(" "));' 2>&1 | tail -1; }
pb_script <<'EOF'
loki_cmd 1 "the tool answers" loki-pb-no-such-tool --version
EOF
PB9="$(pb_notrun)"
case "$PB9" in "1 loki-pb-no-such-tool 0 1 unmet named brief") ok "run speed: a check whose command the proof script's own shell cannot find is counted as one that could not run, named, never passing, and its line reads unmet with that reason" ;; *) bad "a missing command in the proof script gave: $PB9" ;; esac
pb_script <<'EOF'
loki_cmd 1 "the tool answers" sh -c 'loki-pb-no-such-tool --version'
EOF
PB10="$(pb_notrun)"
case "$PB10" in "0  0 1 unmet plain -") ok "run speed: a command a child shell cannot find is a failed check of the product, not one that could not run" ;; *) bad "a child shell's missing command gave: $PB10" ;; esac
# HUNG-NOT-SLOW: a step the hang watch stopped (no output, no processor time, no child at work, nothing it waits on) prints NOTRUN: it is counted in not_run and its name in
# not_run_names, never in failed; the next step still runs; a line with a not_run check is never met and its reason reads "could not run". The watch is shortened for the row.
# Planted defects: the NOTRUN line counted as FAILED (failed reads 1, not_run 0); the line met although one of its checks could not run (status reads met); loki_cmd without its watch (the run never ends).
# Every deliberately idle Bun command exits 86 on its own if the watch cannot inspect it.
# The tests still require a positive hang finding. The fallback must never count as one.
pb_hung() { ROOT="$ROOT" PBR="$PBR" PBRUN="$PBRUN" bun --no-env-file --config=/dev/null -e '
const p = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"), w = await import(process.env.ROOT + "/loki-ts/src/runner/worker_proc.ts"), asks = ["Use the tool", "The next step ran"];
const r = await p.rerunProof(process.env.PBR, process.env.PBRUN, undefined, { ...process.env, LOKI_E10_PROOF_BASE: "0" }), s = p.ruleStatus(asks, r, null);
console.log([r.not_run ?? 0, (r.not_run_names ?? []).join(","), r.failed, r.lines["2"]?.proved ?? 0, s[0].status, (s[0].reason ?? "").startsWith(w.HUNG_LEAD) ? "lead" : "other", s[1].status, r.not_run_hung ?? 0, p.notRunBrief(r).includes("Do not change what any check asks") ? "brief" : "nobrief"].join("|"));' 2>&1 | tail -1; }
pb_script <<EOF
loki_cmd 1 "the tool answers" sh -c 'exec "\$0" -e "setTimeout(() => process.exit(86), 12000)"' "$(command -v bun)"
loki_cmd 1 "the folder is there" test -d "\$R"
loki_cmd 2 "the next step ran" sh -c 'echo second'
EOF
PB11="$(LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 pb_hung)"
case "$PB11" in "1|the tool answers|0|1|unmet|lead|"*"|1|brief") ok "hung step: a step the watch stopped is one not_run (named), never a failed check; the next step still ran; its line reads unmet with the reason could not run: it stopped working" ;; *) bad "a hung step gave: $PB11" ;; esac
# The same hang inside loki_watch inside loki_cmd is the same step that could not run, not a failed check.
pb_script <<EOF
loki_cmd 1 "the tool answers" loki_watch sh -c 'exec "\$0" -e "setTimeout(() => process.exit(86), 12000)"' "$(command -v bun)"
loki_cmd 1 "the folder is there" test -d "\$R"
loki_cmd 2 "the next step ran" sh -c 'echo second'
EOF
PB12="$(LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 pb_hung)"
case "$PB12" in "1|the tool answers|0|1|unmet|lead|"*"|1|brief") ok "hung step: a command loki_watch stopped inside loki_cmd is one not_run, never a failed check" ;; *) bad "a hung step inside loki_watch gave: $PB12" ;; esac
# HUNG-NOT-SLOW: loki_watch gives a session's own command the same watch: a command that works ends with its own exit code and output, one that stopped working is stopped (its group only)
# and ends with exit 125 and one line naming what it waited on. Plant: loki_watch without the 125 return (the hung leg reads 0).
ROOT="$ROOT" PBRUN="$PBRUN" bun --no-env-file --config=/dev/null -e 'const p = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"); await Bun.write(process.env.PBRUN + "/watch-check.sh", p.PROOF_HELPER_SH);'
PBW="$(cd "$PBRUN" && LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 TMPDIR="$T" bash -c '. ./watch-check.sh; loki_watch sh -c "echo out; exit 7" 2>&1; echo "rc=$?"; loki_watch sh -c "exec \"\$0\" -e \"setTimeout(() => process.exit(86), 12000)\"" "$(command -v bun)" 2>&1; echo "rc=$?"' 2>&1 | tr '\n' ' ')"
case "$PBW" in "out rc=7 loki_watch: could not run: it stopped working (no output, no processor time and no child process at work for "*" s); it was waiting on nothing Loki could see rc=125 ") ok "hung step: loki_watch passes a command's output and exit code through, and stops one that stopped working with exit 125 and one line saying what it waited on" ;; *) bad "loki_watch gave: $PBW" ;; esac
# The first tick also watches short commands. Never lose the exit of an early failure or count a forced stop as an application failure.
PBFAST="$(cd "$PBRUN" && TMPDIR="$T" bash -c '
  . ./watch-check.sh
  for wait in 0 0.04 0.14 0.25; do
    loki_watch sh -c "sleep $wait && exit 7" 2>/dev/null
    printf "%s " "$?"
  done
  LOKI_STEP_MAX_S=0.4 loki_watch sleep 10 2>/dev/null
  printf "%s" "$?"
')"
[ "$PBFAST" = "7 7 7 7 124" ] && ok "watched step: early and late exits keep their status and an explicit deadline still stops the step" || bad "watched step: short and timed exits '$PBFAST'"
# A missing or partial process table breaks the quiet stretch. With the second
# sample unreadable there is too little evidence before the explicit deadline.
PBGAP="$(cd "$PBRUN" && TMPDIR="$T" bash -c '
  . ./watch-check.sh
  _lwaits() { return 0; }
  ps() {
    if [ "$1" != -A ]; then command ps "$@"; return; fi
    printf "%s %s\n" "$mode" "$ticks" >> gap.samples
    case "$ticks" in
      2) [ "$mode" = partial ] || return 1 ;;
    esac
    printf "%s %s %s S 0:00\\n" "$pid" "$$" "$pg"
    [ "$ticks" != 2 ]
  }
  : > gap.samples
  for mode in missing partial; do
    LOKI_STEP_MAX_S=1 LOKI_E10_HANG_WATCH_S=0.6 LOKI_E10_HANG_SAMPLE_S=0.2 loki_watch sleep 3 >/dev/null 2>&1
    printf "%s " "$?"
    grep -qx "$mode 2" gap.samples || printf "no observation "
  done
')"
[ "$PBGAP" = "124 124 " ] && ok "watched step: unreadable samples cannot establish a continuous hang" || bad "watched step: an interrupted observation gave '$PBGAP'"
# A direct Python check writes observations to stdout and an uncaught assertion to stderr.
# The watched command records both streams together. Keep the traceback last without accepting a later error.
(
  cd "$PBRUN" || exit 1
  . ./watch-check.sh
  unset PYTHONUNBUFFERED PYTHONOPTIMIZE
  export LOKI_PROOF_TOKEN=py LOKI_PROOF_LOG="$PBRUN/watch-py.log"
  loki_cmd 1 "result" python3 -c 'import sys; print("observed", sys.argv[1]); assert int(sys.argv[1]) == 3' 2 || :
  loki_cmd 1 "result" python3 -c 'print("observed", 2); raise ValueError("unexpected")' || :
  loki_cmd 2 "unrelated command" sh -c 'test -z "${PYTHONUNBUFFERED+x}"'
  PYTHONUNBUFFERED=0 loki_cmd 3 "explicit setting" python3 -c 'import os; assert os.environ["PYTHONUNBUFFERED"] == "0"'
) >/dev/null
PBPY="$(ROOT="$ROOT" PBRUN="$PBRUN" bun --no-env-file --config=/dev/null -e '
const { standaloneAssertion } = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts");
const log = await Bun.file(process.env.PBRUN + "/watch-py.log").text();
const runs = log.split("\n").filter(l => l.startsWith("LOKI-PROOF py RAN ")).map(l => l.split(" "));
const output = i => Buffer.from(runs[i][7], "base64").toString(), trace = output(0);
console.log(runs.map(r => r[4]).join(""), trace.startsWith("observed 2\n"), standaloneAssertion(trace), standaloneAssertion(output(1)), standaloneAssertion(trace + "\nRuntimeError: later"));')"
[ "$PBPY" = "1100 true true false false" ] && ok "watched step: a Python observation cannot hide the assertion, other failures stay uncredited and the setting stays local" || bad "watched Python output: $PBPY"
# A here-document and a pipe reach the watched step, as they reach a command run without the watch: with its input closed, python3 - would run an empty program and read as passed.
# And a step that waits for a file another process holds open is left alone until it has it. Plant: _lrun with </dev/null for every step (the first line reads PROVED).
cat > "$PBRUN/watch-in.sh" <<'WATCHIN'
. ./watch-check.sh
loki_cmd 1 "here-document" python3 -I - <<'PY'
raise SystemExit(3)
PY
printf abc | loki_cmd 2 "pipe" grep -q abc
python3 -I -c 'import fcntl, time; f = open("watch.lock", "w"); fcntl.flock(f, fcntl.LOCK_EX); time.sleep(8)' &
sleep 1
loki_cmd 3 "lock" python3 -I -c 'import fcntl; f = open("watch.lock", "a"); fcntl.flock(f, fcntl.LOCK_EX)'
wait
WATCHIN
PBI="$(cd "$PBRUN" && LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 LOKI_PROOF_TOKEN=tok TMPDIR="$T" bash ./watch-in.sh 2>&1 | grep '^LOKI-PROOF' | cut -d' ' -f3,4 | tr '\n' ' ')"
[ "$PBI" = "FAILED 1: PROVED 2: PROVED 3: " ] && ok "watched step: a here-document and a pipe reach it, and one that waits on a lock held outside it is left alone" || bad "watched step input gave: $PBI"
# A stop inside a step counts only when the step ends with it, and only a function of the script sees where it is noted. Plants: the mark exported (rows 2 and 3 read NOTRUN); the mark taken on any failing exit (row 1 reads NOTRUN).
cat > "$PBRUN/watch-mark.sh" <<'WATCHMARK'
. ./watch-check.sh
tolerated() { loki_watch sh -c 'exec bun -e "setTimeout(() => process.exit(86), 12000)"' || true; test -f no-such-file; }
loki_cmd 1 "a real failure after a stop the command allowed" tolerated
loki_cmd 2 "a program writes the note itself" sh -c '[ -n "${_LR_MARK:-}" ] && printf "9\nx\n" > "$_LR_MARK"; exit 125'
set -a
loki_cmd 3 "the same with every variable exported" sh -c '[ -n "${_LR_MARK:-}" ] && printf "9\nx\n" > "$_LR_MARK"; exit 125'
set +a
stopped() { loki_watch sh -c 'exec bun -e "setTimeout(() => process.exit(86), 12000)"'; }
loki_cmd 4 "the stop is what the step ends with" stopped
WATCHMARK
PBM="$(cd "$PBRUN" && LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 LOKI_PROOF_TOKEN=tok TMPDIR="$T" bash ./watch-mark.sh 2>&1 | grep -E '^LOKI-PROOF tok (PROVED|FAILED|NOTRUN) ' | cut -d' ' -f3,4 | tr '\n' ' ')"
[ "$PBM" = "FAILED 1: FAILED 2: FAILED 3: NOTRUN 4: " ] && ok "watched step: a failure after a stop the command allowed is a failed check, no program can note a stop of its own, and a step that ends with the stop could not run" || bad "watched step mark gave: $PBM"
PBK="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const p = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"), k = p.checkKey;
const c = (item, what, ok) => ({ item, what: k(what), ok });
const same = k("GET /v1/items/3f2a9c1e-11aa-4b2c-9d3e-0123456789ab on port 51234 returns 12 rows | status 200 | {\"id\":7}") === k("GET /v1/items/77777777-11aa-4b2c-9d3e-0123456789ab on port 40001 returns 3 rows | status 200 | {\"id\":9}");
const r = p.compareWithBase([c("1", "a", true), c("1", "a", true), c("2", "b", true), c("3", "c", false)], [c("1", "a", true), c("1", "a", false), c("2", "x", true), c("3", "c", true)]);
console.log(same, r.available, r.same["1"].passing, r.same["1"].on_base, r.same["2"].on_base, r.same_total, r.head_proved, p.keepsWorkingAsk("Tests passing."), p.keepsWorkingAsk("Build faceted search UI"));' 2>&1 | tail -1)"
[ "$PBK" = "true true 2 1 0 1 3 true false" ] && ok "proof on base: a check is matched by item and description with ids, ports and counts removed; two checks that read the same are paired by count; a check described differently on base is never stripped; 'Tests passing.' reads as a keep-working line and 'Build faceted search UI' does not" || bad "proof on base matching gave: $PBK"

# ---- RW-02 ONE ROAD: the lines of a run on the proof road whose task has no list, when they are fixed, and what a listed text task with no run of
# Loki's own gets. No model, no run (the stub runs are in engine10-e2e-stub.sh).
#   lines:     the plan's Acceptance lines when a plan gave any; otherwise the first line of the task text on intake's record, whole (markdown heading mark
#              removed; never intake's `title`, which is that line cut at 72 characters, as on the recorded run whose title ends "time out on st"), source
#              "title"; LOKI_E10_TITLE_ACCEPTANCE=0 gives none; a task's own list always wins; off the road there are none.
#   fixed:     the lines come from the intake and plan records. A session that rewrites its own copy ($LOKI_SCRATCH/acceptance.txt) to one line changes
#              nothing: labelAsks still gives both, and the count rule leaves line 2 unmet.
#   no script: a text task with its own list and no run of Loki's own gets the note; an issue source, a stand-in line (no list of its own), a run that
#              exists, and LOKI_E10_PROOF_RERUN=0 do not.
# Plants: proof_rerun.ts fallbackLines: return the plan lines only (lines cell 2 reads 0/plan); labelAsks: read the lines back from the session's copy when it
#         exists (fixed reads 1 line; no real code path does this, the plant shows the leg would catch it); noOwnProofNotes: drop `source === "text"`
#         (no script cell 2 reads 1) or drop `listed > 0` (cell 3 reads 1).
RWU="$(cd "$ROOT/loki-ts" && RWT="$T" bun --no-env-file --config=/dev/null -e '
const pr = await import("./src/engine10/proof_rerun.ts"), fs = await import("node:fs");
const on = { LOKI_E10_WORK_ROAD: "1" }, T = process.env.RWT, R = T + "/rw-repo", d = R + "/rw-scratch"; fs.mkdirSync(d, { recursive: true }); // R: a repository directory of its own, so a fixture of another leg never reads as a service this one needs
const card = ["Intent: wait for the configured time", "Acceptance: the wait honours timeout.startup", "Acceptance: with none set it stays at 2 s"];
const la = (intake, plan, env) => { const x = pr.labelAsks("claude", intake, plan, R, env); return x.asks.length + "/" + x.source + (x.asks.length === 1 ? "/" + x.asks[0] : ""); };
const long = "Aria snapshots time out on standalone svg documents when the page has more than three thousand nodes in it";
const lines = [la({ source: "issue", task: "Fix the startup wait\n\nbody" }, { intent_card: card }, {}), la({ source: "issue", task: "# Fix the `startup` wait\n\nbody", title: "# Fix the `startup` wait" }, undefined, {}), la({ source: "text", task: "Fix it\nbody" }, undefined, on),
  la({ source: "issue", task: "Fix it" }, undefined, { LOKI_E10_TITLE_ACCEPTANCE: "0" }), la({ source: "issue", task: "Fix it", issue_acceptance: ["a works", "b works"] }, { intent_card: card }, {}), la({ source: "text", task: "Fix it" }, undefined, {}),
  la({ source: "issue", task: "\n## Fix from the task text\nbody" }, undefined, {}), pr.labelAsks("claude", { source: "issue", task: long + "\n\nbody", title: long.slice(0, 72) }, undefined, R, {}).asks[0] === long, la({ source: "issue", title: "Only a title" }, undefined, {})];
const intake = { source: "text", task: "Fix the wait" }, plan = { intent_card: card };
const before = pr.labelAsks("claude", intake, plan, R, on); pr.writeProofKit(d, before.asks);
const handed = fs.readFileSync(d + "/acceptance.txt", "utf8").trim().split("\n").length; fs.writeFileSync(d + "/acceptance.txt", "1. the wait honours timeout.startup\n");
const after = pr.labelAsks("claude", intake, plan, R, on);
const run = { exit: 0, seconds: 1, proved: 1, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: { "1": { proved: 1, failed: 0, first_proved: "x" } } };
const fixed = [before.asks.length, before.source, handed, after.asks.length, pr.ruleStatus(after.asks, run).map((s) => s.status).join("+")];
const ns = [pr.noOwnProofNotes("text", 2, null, {}).length, pr.noOwnProofNotes("issue", 2, null, {}).length, pr.noOwnProofNotes("text", 0, null, {}).length, pr.noOwnProofNotes("text", 2, run, {}).length, pr.noOwnProofNotes("text", 2, null, { LOKI_E10_PROOF_RERUN: "0" }).length];
console.log([lines.join(","), fixed.join(","), ns.join(",")].join(" | "));' 2>&1 | tail -1)"
[ "$RWU" = '2/plan,1/title/Fix the startup wait,1/title/Fix it,0/plan,2/issue,0/plan,1/title/Fix from the task text,true,1/title/Only a title | 2,plan,2,2,met+unmet | 1,0,0,0,0' ] \
    && ok "RW-02 acceptance lines: with no list the plan lines stand, else the title line from intake; the lines are fixed in the run records (a session editing its own copy changes nothing); a listed text task with no run of Loki's own gets the note, a stand-in line does not" || bad "RW-02 acceptance lines gave: $RWU"
# ---- end RW-02 ----

# --- setup-py: a module that is only named setup.py is not a package manifest (closed-set-2 hm155462) -----------------------------------------
# hermes-agent has four ordinary modules named setup.py (a setup wizard, helpers). Each became a package with `python3 -m pip install -e .`, which fails
# ("Getting requirements to build editable ... ModuleNotFoundError"), so the run carried four "install exited 1" holds and "package hermes_cli defines no
# test command". A setup.py is a manifest only when it imports setuptools or distutils. Measured on the stored base: 17 packages before, 13 after, the four gone.
# Plant 33: repo_profile.ts isPackagingSetupPy: `return true` (the wizard directory is a package again).
SPY="$T/setuppy"; mkdir -p "$SPY/cli" "$SPY/legacy" "$SPY/tests"
printf '[project]\nname = "app"\nversion = "1"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' > "$SPY/pyproject.toml"; printf 'def test_a():\n    assert True\n' > "$SPY/tests/test_a.py"
printf '"""Interactive setup wizard."""\ndef run_setup():\n    return "setuptools is not imported here"\n' > "$SPY/cli/setup.py"
printf 'from setuptools import setup\nsetup(name="legacy")\n' > "$SPY/legacy/setup.py"; printf 'def test_b():\n    assert True\n' > "$SPY/legacy/test_b.py"
git -C "$SPY" init -q -b main && git -C "$SPY" add -A && git -C "$SPY" -c user.name=t -c user.email=t@t commit -qm init
ASPY="$(cd "$ROOT/loki-ts" && SPY="$SPY" bun --no-env-file --config=/dev/null -e '
const rp = await import("./src/runner/repo_profile.ts"), g = process.env.SPY, m = rp.manifestModel(g);
const roots = m && m.packages ? m.packages.map((p) => p.root + "=" + (p.install?.cmd ?? "none")).join(";") : JSON.stringify(m);
console.log([rp.isPackagingSetupPy(g, "cli/setup.py"), rp.isPackagingSetupPy(g, "legacy/setup.py"), rp.isPackagingSetupPy(g, "missing/setup.py"), roots].join(" | "));' 2>&1)"
XSPY='false | true | false | .=python3 -m pip install -e .;legacy=python3 -m pip install -e .'
[ "$ASPY" = "$XSPY" ] && ok "setup-py: a module that is only named setup.py makes no package and plans no install; a setup.py that imports setuptools still does" \
    || bad "setup-py gave: $ASPY (want: $XSPY)"

# --- build-packages: Maven, Gradle, .NET and Swift packages in the package model (tests/min/fixtures/build-packages.ts) ----------------------------
BPL="$(ROOT="$ROOT" HOME="$T/bp-home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/build-packages.ts" "$ROOT" "$T/bp" 2>&1)"; BPRC=$?
[ "$BPRC" = 0 ] || bad "build-packages did not finish: $(printf '%s' "$BPL" | tail -3 | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in "OK "*) ok "${l#OK }" ;; "NO "*) bad "${l#NO }" ;; esac; done <<< "$BPL"

# --- #751 seal-no-group: a run with --seal-existing never splits into group units ----------------------------------------------------------------
# A github.com origin and a text task with a list used to send `loki start "<task>" --seal-existing p.patch` down the LOKI_SPEED group route
# (supervisor.ts maybeRunGroup), whose units start implement sessions that write new code, so the patch under test was never what got sealed.
# Offline: the unit launcher (LOKI_BACKLOG_LAUNCHER) and gh are stubs that only log. Plant: route.ts drop the sealExisting return, and supervisor.ts
# pass no sealExisting; the launcher log fills and the receipt names no external exit. RELEASE A: a listed task no longer splits at all (the keyword split is
# removed), so the task here is written as two milestones, the one shape that still runs as groups, and the plant still turns the leg red.
SNG="$T/seal-no-group"; make_repo "$SNG" 0; git -C "$SNG" remote add origin https://github.com/acme/calc.git
mkdir -p "$T/sng-bin"; printf '#!/usr/bin/env bash\necho "launcher $*" >> "%s"\nexit 1\n' "$T/sng-launch.log" > "$T/sng-bin/launcher"; chmod +x "$T/sng-bin/launcher"
mkdir -p "$T/sng-src"; cp "$SNG/calc.ts" "$T/sng-src/calc.ts"; git -C "$T/sng-src" init -q -b main; git -C "$T/sng-src" add calc.ts
printf '\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n' >> "$T/sng-src/calc.ts"; git -C "$T/sng-src" diff > "$T/sng.patch"
SNG_TASK="Calc and paging fixes

## Milestone 1: Multiply

- add multiply(a, b) to calc.ts

## Milestone 2: Paging

- make paginate in paginate.ts return an empty list for a negative page"
OUT="$(cd "$SNG" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED -u LOKI_E10_SEAL_EXISTING_PATCH \
    LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$T/sng-stub.log" E2E_STUB_MODE=done \
    LOKI_BACKLOG_LAUNCHER="$T/sng-bin/launcher" LOKI_E10_NO_FETCH=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} \
    bash "$ROOT/bin/loki" start "$SNG_TASK" --seal-existing "$T/sng.patch" --no-pr --max-cost 5 2>&1)"; RC=$?
SNGR="$(find "$SNG/.loki/runs" -name receipt.json 2>/dev/null | head -1)"
SNGX="$( [ -n "$SNGR" ] && python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print((r.get("implement") or {}).get("exit"))' "$SNGR" 2>/dev/null)"
if [ ! -s "$T/sng-launch.log" ] && [ "$SNGX" = "external" ] && ! grep -q 'loki: group\|milestone 1/' <<< "$OUT"; then
    ok "#751 seal-no-group: --seal-existing in a repo with a github.com origin and a two-milestone task starts no group unit and seals the given patch (exit external)"
else
    bad "#751 seal-no-group: rc $RC, launcher calls $(wc -l < "$T/sng-launch.log" 2>/dev/null || echo 0), implement exit '${SNGX:-no receipt}'"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'
fi


# --- #676 PRD milestones in a folder with no remote: each milestone its own local run, in order, on top of the one before -------------------------
# `loki start prd.md` on a two-milestone PRD in a git folder with no remote used to run the whole PRD as one local run (route.ts NO_ORIGIN).
# Now (run_group.ts runMilestonesLocal) milestone 1 runs, its VERIFIED work is fast-forwarded into the checkout, milestone 2 runs on top of it,
# each run seals its own receipt, a plain summary names what is done and proven, and a rerun skips the proven milestones. A milestone that is
# not VERIFIED stops the rest and nothing from it is merged. Plants: route.ts lacksOrigin branch back to `return fb(spec, NO_ORIGIN)` (one run,
# no milestone runs); run_group.ts landMilestone return early (milestone 2 does not start on milestone 1); runMilestonesLocal never break (milestone 2
# runs after a FAILED milestone 1).
ms_prd() { # the PRD plus a forward-compatible test that exercises milestone_<n>() once it exists (as calc.test.ts does multiply), committed
    printf '# Calc product\n\n## Milestone 1: Core\n\nAdd milestone_1() to calc.ts.\n\n## Milestone 2: Extras\n\nAdd milestone_2() to calc.ts.\n' > "$1/prd.md"
    printf 'import { expect, test } from "bun:test";\nimport * as calc from "./calc";\nconst m = calc as unknown as { milestone_1: () => number; milestone_2: () => number };\ntest("milestones", () => {\n  expect(calc.add(1, 1)).toBe(2);\n  if ("milestone_1" in calc) expect(m.milestone_1()).toBe(1);\n  if ("milestone_2" in calc) expect(m.milestone_2()).toBe(2);\n});\n' > "$1/ms.test.ts"
    git -C "$1" add prd.md ms.test.ts && git -C "$1" commit -q -m prd
}
ms_run() { # ms_run <repo> <log> <extra env...>: `loki start prd.md` on the milestone stub in a folder with no remote; sets OUT and RC
    local repo="$1" log="$2"; shift 2
    OUT="$(cd "$repo" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED -u LOKI_MILESTONE \
        LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$log" E2E_STUB_PROMPT_LOG="$log.prompt" \
        E2E_STUB_MODE=milestone E2E_STUB_PROVER=all LOKI_E10_NO_FETCH=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" "$@" ${TO[@]+"${TO[@]}"} \
        bash "$ROOT/bin/loki" start prd.md --max-cost 5 2>&1)"; RC=$?
}
ms_receipts() { # one line per receipt, oldest run first: run_id verdict base_sha head_sha
    python3 -I - "$1" <<'MSPY'
import json, os, sys
runs = os.path.join(sys.argv[1], ".loki", "runs"); rows = []
for d in sorted(os.listdir(runs)) if os.path.isdir(runs) else []:
    p = os.path.join(runs, d, "receipt.json")
    if os.path.isfile(p):
        r = json.load(open(p)); rows.append(" ".join(str(x) for x in (d, r.get("verdict"), r.get("base_sha"), r.get("head_sha"))))
print("\n".join(rows))
MSPY
}
MS="$T/ms-ok"; make_repo "$MS" 0; ms_prd "$MS"; MSBASE="$(git -C "$MS" rev-parse HEAD)"
ms_run "$MS" "$T/ms-ok.log"
MSR="$(ms_receipts "$MS")"; MSN="$(printf '%s\n' "$MSR" | grep -c . )"
MS1="$(printf '%s\n' "$MSR" | sed -n 1p)"; MS2="$(printf '%s\n' "$MSR" | sed -n 2p)"
read -r _ MS1V MS1B MS1H <<< "$MS1"; read -r _ MS2V MS2B MS2H <<< "$MS2"
MSHEAD="$(git -C "$MS" rev-parse HEAD)"; MSP="$(cat "$T/ms-ok.log.prompt.implement"* 2>/dev/null)" # the implement prompts the stub saw
if [ "$RC" = 0 ] && [ "$MSN" = 2 ] && [ "$MS1V" = VERIFIED ] && [ "$MS2V" = VERIFIED ] && [ "$MS1B" = "$MSBASE" ] && [ "$MS2B" = "$MS1H" ] && [ "$MSHEAD" = "$MS2H" ] \
    && grep -q 'export function milestone_1(' "$MS/calc.ts" && grep -q 'export function milestone_2(' "$MS/calc.ts" \
    && [ "$(git -C "$MS" symbolic-ref --short HEAD)" = main ] && grep -q '^PRD milestones: all 2 done and proven\.$' <<< "$OUT" \
    && grep -q '^  1\. Core: VERIFIED, receipt \.loki/runs/e10-.*/receipt\.json$' <<< "$OUT" && grep -q '^  2\. Extras: VERIFIED, receipt ' <<< "$OUT" \
    && grep -q '^Milestone 2 of 2: Extras' <<< "$MSP" && grep -q 'already built and committed in this folder.*1\. Core' <<< "$MSP"; then
    ok "#676 milestones, no remote: two runs in order, each VERIFIED with its own receipt, milestone 2 based on milestone 1's sealed head, both in the checkout on main, plain summary"
else
    bad "#676 milestones, no remote: rc $RC, $MSN receipts, m1 '$MS1V' base ok $([ "$MS1B" = "$MSBASE" ] && echo y || echo n), m2 '$MS2V' on m1 $([ -n "$MS1H" ] && [ "$MS2B" = "$MS1H" ] && echo y || echo n), head ok $([ -n "$MS2H" ] && [ "$MSHEAD" = "$MS2H" ] && echo y || echo n)"; printf '%s\n' "$OUT" | grep -E 'milestone|Milestone|PRD|Outcome' | tail -12 | sed 's/^/    | /'
fi
# A rerun of the same PRD starts no new run: both milestones are recorded VERIFIED and their commits are in the checkout.
ms_run "$MS" "$T/ms-again.log"
if [ "$RC" = 0 ] && [ "$(ms_receipts "$MS" | grep -c .)" = 2 ] && [ ! -s "$T/ms-again.log" ] && grep -q 'milestone 1/2: Core: already done and proven' <<< "$OUT" && grep -q '^PRD milestones: all 2 done and proven\.$' <<< "$OUT"; then
    ok "#676 milestones resume: a rerun of the same PRD skips both proven milestones and starts no session"
else
    bad "#676 milestones resume: rc $RC, receipts $(ms_receipts "$MS" | grep -c .), sessions $(wc -l < "$T/ms-again.log" 2>/dev/null || echo 0)"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'
fi
# Milestone 1 is not VERIFIED (it also breaks add(), so calc.test.ts fails): the run stops there, milestone 2 never starts, nothing is merged.
MSF="$T/ms-stop"; make_repo "$MSF" 0; ms_prd "$MSF"; MSFBASE="$(git -C "$MSF" rev-parse HEAD)"
ms_run "$MSF" "$T/ms-stop.log" E2E_STUB_MILESTONE_BREAK=1
MSFR="$(ms_receipts "$MSF")"; MSFP="$(cat "$T/ms-stop.log.prompt.implement"* 2>/dev/null)"; read -r _ MSF1V _ <<< "$(printf '%s\n' "$MSFR" | sed -n 1p)"
if [ "$RC" != 0 ] && [ "$(printf '%s\n' "$MSFR" | grep -c .)" = 1 ] && [ -n "$MSF1V" ] && [ "$MSF1V" != VERIFIED ] && [ "$(git -C "$MSF" rev-parse HEAD)" = "$MSFBASE" ] \
    && ! grep -q 'export function milestone_1(' "$MSF/calc.ts" && grep -q '^Milestone 1 of 2: Core' <<< "$MSFP" && ! grep -q '^Milestone 2 of 2' <<< "$MSFP" \
    && grep -q '^PRD milestones: 0 of 2 done and proven\.$' <<< "$OUT" && grep -q "^  1\. Core: $MSF1V, receipt " <<< "$OUT" && grep -q '^  2\. Extras: not started$' <<< "$OUT" \
    && grep -q '^Stopped at milestone 1; .*Rerun the same loki start to resume from milestone 1\.$' <<< "$OUT"; then
    ok "#676 milestones stop: milestone 1 $MSF1V (exit $RC) stops the run with its own receipt; milestone 2 never starts and nothing is merged"
else
    bad "#676 milestones stop: rc $RC, receipts '$MSFR', head moved $([ "$(git -C "$MSF" rev-parse HEAD)" = "$MSFBASE" ] && echo n || echo y)"; printf '%s\n' "$OUT" | grep -E 'milestone|Milestone|PRD|Stopped|Outcome' | tail -10 | sed 's/^/    | /'
fi

# --- #815 TEXT SPLIT (source level, injected judge answer and split; no model, no engine run) ---
# A text task the understand call reads as too large for one run: with the split on (LOKI_TEXT_SPLIT=1, --split) startTextEpic plans the parts with the
# issue split, shows them before any build and runs them (one PR through the epic path with an origin, else in order in this folder); with the split off
# (the default) the run says one sentence before the build and records it for the Hub. Plants (each makes the named leg fail):
#  40. sizing.ts judgedSizeOf: keep pieces for any size (TS1 reads pieces on a normal answer).
#  41. sizing.ts splitSuggestion: drop the "several" fallback (TS1 reads "undefined separate pieces").
#  42. issues_run.ts startTextEpic: drop the SPLIT_PART_ENV test (TS2 part run splits again: rc is not null).
#  43. issues_run.ts runEpicCore: drop `if (o.preview) d.out(splitPreview(...))` (TS3 shows no acceptance lines before the first part runs).
#  44. issues_run.ts runPartsLocal: drop the SKIPPED rows for parts never run (TS3 reads 1 part in epic.json).
#  45. supervisor.ts: gate the split on `!sz.textSplitOn(process.env)` (TS5 wiring fails).
#  49. plan.ts: drop "!textSplitOn(process.env) &&" from split (TS5 wiring fails).
#  46. server/runs.ts runDetail: drop split_note (TS6 fails).
#  47. supervisor.ts --split understand call: drop the LOKI_E10_RUN_ID set around it (TS7 source pin fails).
#  48. control-plane spawn.ts runFlags: drop the --split push, or accept a non-boolean split (TS7 fails).
TS="$(ROOT="$ROOT" PT="$T/ts" bun --no-env-file --config=/dev/null -e '
const sz = await import(process.env.ROOT + "/loki-ts/src/engine10/sizing.ts");
const ir = await import(process.env.ROOT + "/loki-ts/src/commands/issues_run.ts");
const { mkdirSync, readFileSync } = await import("node:fs");
const { execFileSync } = await import("node:child_process");
const j = (v) => JSON.stringify(sz.judgedSizeOf(v));
console.log("judged " + j({ size: "large", plan_or_skip: "plan", reason: "two products", pieces: 2 }) + " " + j({ size: "normal", plan_or_skip: "skip", reason: "one", pieces: 3 }) + " " + j({ size: "large", plan_or_skip: "plan", reason: "x", pieces: 1 }));
console.log("note2 " + sz.splitSuggestion({ size: "large", plan_or_skip: "plan", reason: "r", pieces: 2 }));
console.log("noteN " + sz.splitSuggestion({ size: "large", plan_or_skip: "plan", reason: "r" }));
console.log("noteS " + sz.splitSuggestion({ size: "normal", plan_or_skip: "plan", reason: "r" }));
console.log("on " + sz.textSplitOn({}) + " " + sz.textSplitOn({ LOKI_TEXT_SPLIT: "1" }));
const sl = (id, deps = []) => ({ id, title: "part " + id, acceptance: ["criterion of " + id], depends_on: deps, files: [] });
const repo = (name) => { const d = process.env.PT + "/" + name; mkdirSync(d + "/run", { recursive: true }); execFileSync("git", ["init", "-q", "-b", "main", d]); return d; };
// part run: never splits again
const d2 = repo("part");
let asked2 = 0;
const rc2 = await ir.startTextEpic({ repoDir: d2, runDir: d2 + "/run", noPr: true, provider: "claude", task: "redesign the UI and add a chat agent", reason: "two products", env: { LOKI_DIR: d2 + "/.loki", LOKI_SPLIT_PART: "1" }, inject: {
  decompose: async () => { asked2++; return JSON.stringify({ slices: [sl("s1"), sl("s2")] }); }, runner: async () => ({ rc: 0, output: "Outcome:    VERIFIED\n", verdict: "VERIFIED", costUsd: 0.1, runId: "e10-x" }), out: () => {}, err: () => {} } });
console.log("part " + rc2 + " asked " + asked2);
// no origin: the parts run in order in this folder; part 1 NOT PROVEN stops the rest
const d3 = repo("local");
let out = "", calls = [];
const rc3 = await ir.startTextEpic({ repoDir: d3, runDir: d3 + "/run", noPr: false, provider: "claude", task: "Redesign the whole UI and add a multi-provider AI chat agent", reason: "a UI redesign and a chat agent are separate products", pieces: 2,
  env: { LOKI_DIR: d3 + "/.loki", LOKI_EPIC_PARALLEL: "1" }, inject: {
  decompose: async () => JSON.stringify({ slices: [sl("s1"), sl("s2", ["s1"])] }),
  runner: async (task, o) => { calls.push({ first: task.split("\n")[0], before: out.includes("criterion of s2"), part: o.env && o.env.LOKI_SPLIT_PART }); return { rc: 6, output: "Outcome:    NOT PROVEN\n", verdict: "NOT_PROVEN", costUsd: 0.25, runId: "e10-p1" }; },
  out: (s) => { out += s; }, err: () => {} } });
const ep = JSON.parse(readFileSync(d3 + "/run/epic.json", "utf8"));
console.log("local rc" + rc3 + " calls " + calls.length + " first " + JSON.stringify(calls[0]) + " | " + out.split("\n").filter((l) => /^(Outcome|loki: this request is too large|task split into)/.test(l)).join(" | ") + " | rows " + ep.results.map((r) => r.id + ":" + r.outcome.split(" ")[0]).join(","));
// refused split: null, the reason and the planning cost printed
const d4 = repo("refused");
let out4 = "";
const rc4 = await ir.startTextEpic({ repoDir: d4, runDir: d4 + "/run", noPr: true, provider: "claude", task: "migrate every date to Temporal", reason: "large", env: { LOKI_DIR: d4 + "/.loki" }, inject: {
  decompose: async () => JSON.stringify({ slices: [sl("s1")] }), runner: async () => { throw new Error("must not run"); }, out: (s) => { out4 += s; }, err: () => {} } });
console.log("refused " + rc4 + " | " + out4.split("\n").filter((l) => /split refused/.test(l)).join(" | "));
' 2>&1)"
printf '%s\n' "$TS" | sed 's/^/    text split: /'
grep -qxF 'judged {"size":"large","plan_or_skip":"plan","reason":"two products","pieces":2} {"size":"normal","plan_or_skip":"skip","reason":"one"} {"size":"large","plan_or_skip":"plan","reason":"x"}' <<< "$TS" \
    && grep -qxF 'note2 Loki reads this as 2 separate pieces of work; it is building them as one. Start it with --split to build them as ordered parts.' <<< "$TS" \
    && grep -qxF 'noteN Loki reads this as several separate pieces of work; it is building them as one. Start it with --split to build them as ordered parts.' <<< "$TS" \
    && grep -qxF 'noteS null' <<< "$TS" && grep -qxF 'on false true' <<< "$TS" \
    && ok "text split TS1: the judge's piece count is kept only on a large answer of 2 or more; the sentence names the count or says several; no sentence below large; the split is off by default" || bad "text split TS1: judged size or sentence wrong"
grep -qxF 'part null asked 0' <<< "$TS" && ok "text split TS2: a part run of a split task never asks for a split again" || bad "text split TS2: a part run split again"
grep -q '^local rc6 calls 1 first {"first":"Milestone 1 of 2: part s1.","before":true,"part":"1"} | loki: this request is too large for one run (2 separate pieces of work): a UI redesign and a chat agent are separate products. Loki is splitting it into ordered parts and builds and checks each part on its own. | task split into 2 parts: s1, s2<-s1; up to 1 at once | Outcome: *NOT PROVEN | rows s1:NOT_PROVEN,s2:SKIPPED$' <<< "$TS" \
    && ok "text split TS3: with no origin the parts are shown with their acceptance lines before the first part runs, run in order in this folder as part runs, part 1 NOT_PROVEN stops part 2, and the whole reads NOT PROVEN with both parts recorded" || bad "text split TS3: local path wrong: $(grep '^local' <<< "$TS")"
grep -q '^refused null | task split refused (.*); asking once more | loki: split refused (.*); running the task as one run$' <<< "$TS" && ! grep -q '#0' <<< "$TS" && ok "text split TS4: a split into one part is asked once more, then refused with the reason, nothing runs, the task runs as one run, and no line says #0" || bad "text split TS4: refusal wrong: $(grep '^refused' <<< "$TS")"
# RELEASE A rewrite of TS5: textIntakeSize is gone. The supervisor asks the understand call before the worker only when the split is on (it needs the size to
# split), and the plan stage, which reads the same recorded answer (same task, same hash), says the sentence when the split is off and puts it on its event.
# Part 3: the call gets the repository and test maps from the caches intake fills (plan.ts understandMaps), so the reused answer saw the test runners (ASK8).
awk '/^  const road = runRoad\(task,/{r=NR} /if \(sz\.textSplitOn\(process\.env\)\) \{ \/\/ --split/{s=NR} /understandAtStart\(\{ runDir, repoDir, runId \}, task\)/{j=NR} /const ep = await irm\.startTextEpic/{e=NR} /^  const headLines = /{h=NR} END{exit !(r && s && j && e && h && r < s && s < j && j < e && e < h)}' "$ROOT/loki-ts/src/engine10/supervisor.ts" \
    && ! grep -q 'textIntakeSize\|SPLIT_NOTE_FILE' "$ROOT/loki-ts/src/engine10/supervisor.ts" \
    && grep -q '"--split"' "$ROOT/loki-ts/src/engine10/supervisor.ts" && grep -q '^_ROUTE_E10_FLAGS=.* --split ' "$ROOT/autonomy/route.sh" && grep -q 'bool("--split"' "$ROOT/loki-ts/src/cli/registry.ts" \
    && grep -qF '!textSplitOn(process.env) && !process.env[SPLIT_PART_ENV] ? splitSuggestion(judged) : null' "$ROOT/loki-ts/src/engine10/stages/plan.ts" && grep -qF '...(split ? { split_note: split } : splitNoteData(ctx.runDir))' "$ROOT/loki-ts/src/engine10/stages/plan.ts" \
    && ok "text split TS5: with the split on, the supervisor asks the understand call once after the road is decided and before the header, and splits on a large answer; with it off the plan stage says the sentence and puts it on every plan event; --split crosses the shell router and the registry" || bad "text split TS5: wiring wrong"
TS6="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const r = await import(process.env.ROOT + "/packages/control-plane/src/server/runs.ts");
console.log(r.splitNoteView([{ type: "stage.completed", stage: "plan", data: { split_note: "Loki reads this as 2 separate pieces of work" } }]) + " | " + r.splitNoteView([{ type: "stage.completed", stage: "plan", data: {} }]));' 2>&1)"
[ "$TS6" = "Loki reads this as 2 separate pieces of work | null" ] && grep -q '...(splitNote ? { split_note: splitNote } : {})' "$ROOT/packages/control-plane/src/server/runs.ts" && grep -qF 'd?.split_note ? <p className="lk-f2 lk-sm">{d.split_note}</p>' "$ROOT/packages/control-plane/ui/src/components/WorkDetail.tsx" \
    && ok "text split TS6: the Hub reads the sentence from the plan event and shows it on the Promised card" || bad "text split TS6: Hub wiring wrong: $TS6"

# RELEASE A rewrite of TS7: the pre-worker call is the understand call (--split only), inline in the supervisor. Pinned at source: LOKI_E10_RUN_ID is set
# to the run's id around it (so its ledger line is in the run's Cost line and total) and put back after; the Hub's split flag is unchanged.
TS7="$(cd "$T" && ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const sp = await import(process.env.ROOT + "/packages/control-plane/src/server/spawn.ts");
console.log("flags " + JSON.stringify(sp.runFlags({ split: true }).flags) + " " + sp.runFlags({ split: "yes" }).ok + " " + JSON.stringify(sp.runFlags({}).flags));' 2>&1)"
grep -qF 'understandAtStart({ runDir, repoDir, runId }, task)' "$ROOT/loki-ts/src/engine10/supervisor.ts" && awk '/^export async function understandAtStart/{f=1} f && /process\.env\["LOKI_E10_RUN_ID"\] = o\.runId;/{a=NR} f && /return await understandAnswer\(/{b=NR} f && /else process\.env\["LOKI_E10_RUN_ID"\] = prev;/{c=NR; f=0} END{exit !(a && b && c && a < b && b < c)}' "$ROOT/loki-ts/src/engine10/stages/plan.ts" \
    && grep -qxF 'flags ["--split"] false []' <<< "$TS7" && grep -q '"provider", "model", "budget", "roles", "split"' "$ROOT/packages/control-plane/src/server/routes/contract.ts" && grep -q 'split: true' "$ROOT/packages/control-plane/ui/src/components/StartBox.tsx" && grep -qF 'checked={split && !goal} disabled={goal} onChange={setSplit}' "$ROOT/packages/control-plane/ui/src/components/StartBox.tsx" \
    && ok "text split TS7: the pre-worker understand call (--split) runs with the run's id set (so the Cost line and ledger total include it) and the id is put back; the Hub's Split box sends --split through /v1/start and /v1/contract, and only a boolean is accepted" || bad "text split TS7: $TS7"

# #827 P2: the goal planner (plan/planner.ts planRound and roundBrief, plan/orders.ts parseRound) and the goal label (plan/ledger.ts programOutcome).
# Source level, stub sessions only: no model is called. PW5 is the attack-blocker leg: a planner that cannot answer is never "run as one run".
mkdir -p "$T/pw"
PW="$(cd "$T/pw" && ROOT="$ROOT" PT="$T/pw" bun --no-env-file --config=/dev/null -e '
const src = process.env.ROOT + "/loki-ts/src/", ep = await import(src + "commands/issues_epic.ts"), pn = await import(src + "plan/planner.ts"), od = await import(src + "plan/orders.ts"), lg = await import(src + "plan/ledger.ts");
const shortPr = lg.prLines(["https://example.invalid/pull/1", "https://example.invalid/pull/2"], 1);
if (shortPr.length !== 1 || !shortPr[0].endsWith("https://example.invalid/pull/1")) throw Error("the only PR line must contain the first URL");
const PT = process.env.PT, goal = { number: 0, title: "Port the billing system to Go", body: "the whole billing system", labels: [] };
const part = (id, more = {}) => ({ id, title: "p " + id, acceptance: ["a " + id], depends_on: [], files: [], ...more });
const P = (t, ctx = {}) => od.parseRound(JSON.stringify(t), ctx);
// PW1 parse: one part is a wave; complete needs an account; a dropped line needs a reason; lines and supersedes kept; split mode unchanged
const one = P({ orders: [part("w2-1", { lines: ["L1", "L2"], supersedes: "w1-2" })] });
console.log("PW1 " + [one.ok && one.orders.length, one.ok && one.orders[0].lines.join("+"), one.ok && one.orders[0].supersedes,
  P({ complete: true, orders: [], account: "all ported" }).complete, P({ complete: true, orders: [] }).ok, P({ complete: true, orders: [part("x")], account: "a" }).ok,
  P({ orders: [part("a")], dropped: [{ line: "L3" }] }).ok, JSON.stringify(P({ orders: [part("a")], dropped: [{ line: "L3", reason: "out of scope per answer 2" }] }).dropped),
  ep.parseDecomposition(JSON.stringify({ slices: [part("a")] }), {}).ok, "supersedes" in (ep.parseDecomposition(JSON.stringify({ slices: [part("a", { supersedes: "z" }), part("b")] }), {}).slices[0])].join(" "));
// PW2 brief: wave, record path, wave-1 characterization rule, must-keep-green list, re-scope and drop rules, complete form; split brief unchanged
const b1 = pn.roundBrief(goal, "/o.json", { wave: 1, first: true, depth: "deep", recordPath: "/r/rec.json", mustKeepGreen: ["t/old_a.py"] });
const b3 = pn.roundBrief({ ...goal, body: "x".repeat(20000) }, "/o.json", { wave: 3, recordPath: "/r/rec.json" });
const plain = ep.decomposeBrief("a/b", { number: 1, title: "t", body: "", labels: [] }, "big", "/o.json");
console.log("PW2 " + [b1.includes("This is round 1. The goal record is /r/rec.json") && b1.includes("\"product\":{") && b1.includes("Plan in depth"), /characterization orders that pin the current behaviour/.test(b1), b1.includes("must stay green; no order may edit, move or delete them: t/old_a.py"),
  /characterization/.test(b3), b3.includes("\"supersedes\": \"<old id>\""), b3.includes("that is a proposal, and the line stays open until a person agrees"), b3.includes("{\"complete\":true,\"orders\":[],\"account\""), !/at most \d+/.test(b3) && b3.includes("x".repeat(20000)),
  /goal record|work order/i.test(plain), plain.includes("Split it into an ordered list")].join(" "));
// PW3 no Loki limit: no 32 clamp; the planner session has no time limit unless budgets are on
const seen = [];
const stub = (replies) => ({ run: async (o) => { seen.push(o.limitS); const r = replies.length > 1 ? replies.shift() : replies[0]; if (r.file) (await import("node:fs")).writeFileSync(o.outputs[0], r.file); return { exit: r.exit ?? 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: r.tail ?? "", summary: "" }; } });
const base = { repoDir: PT, lokiDir: PT + "/.loki", provider: "stub", goal, program: { wave: 2, recordPath: PT + "/rec.json" }, clock: { now: () => 0, sleep: async () => {} } };
let nk = 0; const B = () => ({ ...base, lokiDir: PT + "/l" + (++nk) + "/.loki" }); // one .loki per call: the output file name is stamped to the millisecond
const w = await pn.planRound({ ...B(), sessions: stub([{ file: JSON.stringify({ orders: [part("w2-1")] }) }]), env: {} });
await pn.planRound({ ...B(), sessions: stub([{ file: JSON.stringify({ orders: [part("w2-1")] }) }]), env: { LOKI_E10_DEFAULT_BUDGETS: "1" } });
console.log("PW3 " + [ep.maxSlices({ LOKI_SPLIT_MAX_SLICES: "40" }), w.kind, String(seen[0]), seen[1]].join(" "));
// PW4 the planner goes through the engine wait: exhausted credit is waited out (no cap) and the answer is used
const q = "[sdk-loop error: credit balance is too low]";
const w4 = await pn.planRound({ ...B(), sessions: stub([{ exit: 1, tail: q }, { exit: 1, tail: q }, { file: JSON.stringify({ complete: true, orders: [], account: "done" }) }]), env: {} });
console.log("PW4 " + [w4.kind, w4.kind === "complete" && w4.account].join(" "));
// PW5 could not plan now: a usage limit, a failed login, no reply, a reply refused twice, a stop; never a bare null
const lim = "[sdk-loop error: usage limit: You have hit your limit, resets 5pm (UTC)]";
const r5 = [];
// the usage-limit case runs under a cap already reached (untilMs 1 on a clock at 0), so the leg holds whether or not the engine waits out a usage limit
for (const [replies, untilMs] of [[[{ exit: 1, tail: lim }], 1], [[{ exit: 1, tail: "[sdk-loop error: Failed to authenticate. API Error: 401]" }]], [[{}]], [[{ file: "{\"orders\":[]}" }, { file: "{\"orders\":[]}" }]]]) {
  const x = await pn.planRound({ ...B(), sessions: stub(replies), env: {}, ...(untilMs ? { untilMs } : {}) }); r5.push(x.kind + ":" + (x.cause ?? "") + (x.resets ? "@" + x.resets : ""));
}
const ac = new AbortController(); ac.abort();
const st = await pn.planRound({ ...B(), signal: ac.signal, sessions: stub([{ exit: 1, tail: q }]), env: {} }); r5.push(st.kind + ":" + st.cause);
console.log("PW5 " + r5.join(" "));
// PW6 programOutcome: exact labels; every cap reason is named; superseded parts stay in the account
const V = (id, more = {}) => ({ id, title: id, parent: null, outcome: "VERIFIED", pr: null, cost: "$1.00", usd: 1, wave: 1, landed: true, receipt: "r/" + id, proof: JSON.parse(process.env.SHOWN_PROOF), lines: ["L1"], ...more });
const good = { parts: [V("w1-1"), V("close", { wave: 2 })], acceptance: [{ id: "L1", text: "x", state: "proven", proven_by: "r/close" }], oracle: { files: [{ path: "t/a", sha256: "ab" }], sealed_commit: "c0", ran: true, green_on_final: true }, closing: { id: "close", outcome: "VERIFIED", integrated: true }, complete: true };
const lab = (s) => lg.programOutcome(s, [], {}).outcome;
const g = lg.programOutcome(good, [0.5], {});
console.log("PW6 " + [g.outcome, g.rc, g.caps.length, /Cost: +\$2\.50 \(2 slice runs \+ 1 planning session\)/.test(g.lines),
  lab({ ...good, parts: [V("w1-1", { outcome: "VERIFIED (not merged)" }), V("close")] }), lab({ ...good, parts: [V("w1-1", { landed: undefined }), V("close")] }),
  lab({ ...good, parts: [V("w1-1", { outcome: "SKIPPED (an earlier part did not pass)", landed: false }), V("close")] }), lab({ ...good, parts: [] }),
  lab({ ...good, parts: [V("w1-1", { outcome: "FAILED", landed: false, superseded_by: "w2-1" }), V("w2-1", { wave: 2 }), V("close")] }),
  lab({ ...good, parts: [V("w1-1", { outcome: "FAILED", landed: false, superseded_by: "w2-1", lines: ["L1", "L2"] }), V("w2-1", { wave: 2 }), V("close")] }),
  lab({ ...good, parts: [V("a", { outcome: "FAILED", landed: false, superseded_by: "b" }), V("b", { outcome: "FAILED", landed: false, superseded_by: "a" }), V("close")] }),
  lab({ ...good, acceptance: [] }), lab({ ...good, acceptance: [{ id: "L1", text: "x", state: "proven" }] }), lab({ ...good, acceptance: [{ id: "L1", text: "x", state: "dropped", reason: "r" }] }),
  lab({ ...good, oracle: null }), lab({ ...good, oracle: { ...good.oracle, ran: false } }), lab({ ...good, closing: null }), lab({ ...good, closing: { ...good.closing, integrated: false } }),
  lab({ ...good, complete: false }), lab({ ...good, uncovered: ["src/x.cbl"] }), lab({ ...good, stopped: "no progress in 2 waves" }),
  lab({ ...good, parts: [V("w1-1", { outcome: "FAILED", landed: false })], acceptance: [{ id: "L1", text: "x", state: "open" }] })].join(" "));
const sup = lg.programOutcome({ ...good, parts: [V("w1-1", { outcome: "FAILED", landed: false, superseded_by: "w2-1" }), V("w2-1", { wave: 2 }), V("close")] }, [], {});
console.log("PW7 " + sup.account.join(" | ") + " || " + lg.programOutcome({ ...good, oracle: { ...good.oracle, ran: false } }, [], {}).caps.join(" | "));
' 2>&1)"
printf '%s\n' "$PW" | sed 's/^/    program: /'
grep -qxF 'PW1 1 L1+L2 w1-2 all ported false false false [{"line":"L3","reason":"out of scope per answer 2"}] false false' <<< "$PW" \
    && ok "program PW1: one order is a round, complete needs an account and no orders, a dropped goal line needs a written reason, lines and supersedes are kept; an issue split still refuses one slice and ignores supersedes" || bad "program PW1: $(grep '^PW1' <<< "$PW")"
grep -qxF 'PW2 true true true false true true true true false true' <<< "$PW" \
    && ok "program PW2: the brief names the round and the record, asks for both plans at the judged depth and for characterization orders in round 1 only, lists the must-keep-green tests, the re-scope rule, that a drop is a proposal and the complete form, sets no limit on the orders and carries the whole goal; the split brief is unchanged" || bad "program PW2: $(grep '^PW2' <<< "$PW")"
grep -qxF 'PW3 40 wave Infinity 600' <<< "$PW" \
    && ok "program PW3: LOKI_SPLIT_MAX_SLICES is used as given (no 32 clamp), and the planner session has no time limit unless LOKI_E10_DEFAULT_BUDGETS=1 restores 600 s" || bad "program PW3: $(grep '^PW3' <<< "$PW")"
grep -qxF 'PW4 complete done' <<< "$PW" \
    && ok "program PW4: the planner goes through the engine's quota wait: exhausted credit twice is waited out with no cap and the third answer is used" || bad "program PW4: $(grep '^PW4' <<< "$PW")"
grep -qxF 'PW5 not_now:usage_limit@5pm (UTC) not_now:auth not_now:no_reply not_now:refused not_now:stopped' <<< "$PW" \
    && ok "program PW5: a usage limit (with its reset), a failed login, no reply, a wave refused twice and a stop each return could-not-plan-now, never a null a caller reads as one whole run" || bad "program PW5: $(grep '^PW5' <<< "$PW")"
grep -qxF 'PW6 VERIFIED 0 0 true NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN VERIFIED NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN NOT_PROVEN FAILED' <<< "$PW" \
    && ok "program PW6: VERIFIED only with exact labels and every proof (landed parts, receipts on every line, oracle run green, closing part on one integrated tree, complete, no stop); not merged, unlanded, SKIPPED, no part at all, a superseded part whose successor misses its lines, a supersede cycle, an open, unreceipted or dropped line, no oracle, oracle not run, no or unintegrated closing part, not complete, an uncovered file or an early stop each cap at NOT PROVEN; nothing proven is FAILED" || bad "program PW6: $(grep '^PW6' <<< "$PW")"
grep -qxF 'PW7 w1-1 (wave 1): FAILED, superseded by w2-1, receipt r/w1-1 || behaviour not compared (the old system could not be run here)' <<< "$PW" \
    && ok "program PW7: a superseded part stays in the account with its superseded_by link and receipt; an oracle that could not run says behaviour not compared" || bad "program PW7: $(grep '^PW7' <<< "$PW")"



# #827 fleet lane 1: the program driver (plan/driver.ts startProgram) with parts in managed worktrees, one integrator and compare-and-swap. Source level: the
# planner, the part runs (each commits in the attempt worktree the driver made and seals a receipt whose rows are the tagged lines it was handed), the
# proof re-run and the recorded checks are stubs; git and the managed worktrees are real. FL6 runs a child that is killed with SIGKILL mid-merge.
mkdir -p "$T/pd"
cat > "$T/pd.js" <<'PDJS'
const ROOT = process.env.ROOT, D = process.env.PD_DIR, f = [];
const ir = await import(ROOT + "/loki-ts/src/commands/issues_run.ts"), dr = await import(ROOT + "/loki-ts/src/plan/driver.ts"), rg = await import(ROOT + "/loki-ts/src/plan/record.ts"), pid = await import(ROOT + "/loki-ts/src/util/run_pid.ts");
const gi = await import(ROOT + "/loki-ts/src/util/group_integrate.ts"), ev = await import(ROOT + "/loki-ts/src/engine10/events.ts"), sz = await import(ROOT + "/loki-ts/src/engine10/sizing.ts"), rr = await import(ROOT + "/loki-ts/src/util/repo_record.ts");
const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gok = (d, ...a) => { try { cp.execFileSync("git", ["-C", d, ...a], { stdio: "ignore" }); return true; } catch { return false; } };
const repo = (name, files = { "README.md": "r" }) => { const R = D + "/" + name; fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid");
  for (const [n, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(R + "/" + n), { recursive: true }); fs.writeFileSync(R + "/" + n, c + "\n"); g(R, "add", n); } g(R, "commit", "-q", "-m", "base"); return R; };
const S = (id, more = {}) => ({ id, title: "part " + id, acceptance: ["own check of " + id], depends_on: [], files: [id + ".txt"], ...more });
const mkPlan = (seq) => { const fn = async (o) => { fn.calls.push(o.program.wave); const x = seq.shift(); if (!x) throw new Error("the planner was asked once too often"); const y = typeof x === "function" ? x(o) : x; return { wave: o.program.wave, dropped: [], parent: {}, ...y }; }; fn.calls = []; fn.goal = seq[0]?.goal_lines; return fn; };
const W = (slices, more = {}) => ({ kind: "wave", orders: slices, ...more }), DONE = { kind: "complete", account: "done" };
// The part runner stub: runs in the attempt worktree the driver made, under the run id the driver preset; writes the files it is told to (default <id>.txt),
// commits them, and seals a receipt whose rows are the tagged lines it was handed. It counts how many parts are live at once.
let live = 0;
const mkRunner = (beh = {}) => { const fn = async (task, o) => {
  const issue = JSON.parse(fs.readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)[1], runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd;
  const tagged = issue.body.split("\n").filter((l) => /^- \[L\d+\] /.test(l)).map((l) => l.slice(2));
  const b0 = beh[id] ?? beh["*"] ?? {}, b = typeof b0 === "function" ? b0(id, tagged, o) : b0, verdict = b.verdict === undefined ? "VERIFIED" : b.verdict;
  fn.calls.push({ id, cwd, runId, env: o.env, tagged }); live++; fn.peak = Math.max(fn.peak, live);
  await (b.ready ?? new Promise((r) => setTimeout(r, b.sleep ?? 120))); live--;
  const dir = cwd + "/.loki/runs/" + runId; fs.mkdirSync(dir, { recursive: true });
  const log = new ev.EventLog(dir + "/events.jsonl", runId); for (const e of b.events ?? [{ type: "run.completed", data: { verdict } }]) log.append(e.type, null, e.data);
  if (verdict === "VERIFIED") { for (const [n, c] of Object.entries(b.write ?? { [id + ".txt"]: id })) { fs.mkdirSync(path.dirname(cwd + "/" + n), { recursive: true }); fs.writeFileSync(cwd + "/" + n, c + "\n"); g(cwd, "add", n); } if (b.merge) g(cwd, "merge", "-q", "--no-edit", "-X", "theirs", b.merge); g(cwd, "commit", "-q", "--allow-empty", "-m", "part " + id); }
  if (verdict) fs.writeFileSync(dir + "/receipt.json", JSON.stringify({ verdict, head_sha: g(cwd, "rev-parse", "HEAD"), checks: b.checks ?? [], proof: JSON.parse(process.env.SHOWN_PROOF), issue_acceptance: tagged.map((l) => ({ line: l, status: "met" })) }));
  return { rc: b.rc ?? (verdict === "VERIFIED" ? 0 : 1), output: "", verdict, costUsd: 0.5, runId };
}; fn.calls = []; fn.peak = 0; return fn; };
// Loki's re-run of a part's kept proof (every receipt row passes unless fail(runDir, line, tree) says it fails) and of a recorded check command.
const mkReprove = (fail = () => false) => async (tree, runDir) => { let rows = []; try { rows = JSON.parse(fs.readFileSync(runDir + "/receipt.json", "utf8")).issue_acceptance || []; } catch { return null; }
  const lines = {}; rows.forEach((r, i) => { lines[String(i + 1)] = fail(runDir, r.line, tree) ? { proved: 0, failed: 1 } : { proved: 1, failed: 0 }; }); return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const vr = async () => ({ verdict: "VERIFIED", reasons: [] });
const go = async (R, goal, plan, runner, more = {}) => { const out = []; const rc = await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: more.explicit ?? true, ...(more.fresh ? { fresh: true } : {}),
  env: { ...process.env, LOKI_E10_NO_PROGRESS_ROUNDS: "2", LOKI_EPIC_PARALLEL: more.par ?? "4", ...(more.env ?? {}) },
  inject: { plan, read: async (o) => ({ lines: plan.goal ?? [o.goal], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, runner, out: (s) => out.push(s), landDeps: more.landDeps ?? (async () => []), verifyReceipt: vr, runTests: more.runTests ?? (() => 1), reprove: more.reprove ?? mkReprove(), runCheck: more.runCheck ?? (async () => ({ exitCode: 0 })) } }); return { rc, out: out.join("") }; };
const rec = (R, goal) => rg.readProgram(R, goal).rec, part = (r, id) => rg.findPart(r, id);
const progRef = (goal) => "refs/heads/loki/prog-" + rg.programKey(goal).slice(0, 16);
// every runner writes its receipt beside a kept proof script, so the driver re-runs it after each merge
const withProof = (runner) => { const fn = async (task, o) => { const r = await runner(task, o); try { fs.writeFileSync(o.cwd + "/.loki/runs/" + o.env.LOKI_E10_PRESET_RUN_ID + "/loki-proof.sh", "true\n"); } catch {} return r; }; fn.calls = runner.calls; Object.defineProperty(fn, "peak", { get: () => runner.peak }); return fn; };
const untouched = (R, head) => g(R, "symbolic-ref", "--short", "HEAD") === "main" && g(R, "rev-parse", "HEAD") === head && g(R, "status", "--porcelain", "--untracked-files=no") === "";

if (process.env.PD_CHILD === "kill") { // FL6, the child: part b's post-merge check kills this process (kill -9) while the merge sits in the integration worktree
  const R = process.env.PD_REPO, goal = "kill during merge";
  await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["x"] }), W([S("b", { lines: ["L2"] })], {}), DONE]), withProof(mkRunner()), { reprove: async (tree, runDir) => { if (fs.existsSync(tree + "/b.txt")) process.kill(process.pid, "SIGKILL"); return mkReprove()(tree, runDir); } });
  process.exit(0);
}

// FL1 two parts with disjoint scopes run side by side, both land through the one integrator; the person's checkout and branch are untouched
{ const R = repo("fl1"), goal = "two disjoint parts", head = g(R, "rev-parse", "HEAD");
  const run = withProof(mkRunner()), r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"] })], { goal_lines: ["a works", "b works"] }), DONE]), run), q = rec(R, goal), ref = progRef(goal);
  const merges = g(R, "log", "--merges", "--format=%s", ref).split("\n").filter((s) => / land part /.test(s)).length;
  f.push("FL1 " + [r.rc, run.peak, /up to 2 parts ran side by side/.test(r.out), part(q, "a").state, part(q, "b").state, JSON.stringify(part(q, "a").write_scope), merges, gok(R, "cat-file", "-e", ref + ":a.txt") && gok(R, "cat-file", "-e", ref + ":b.txt"),
    q.acceptance.map((l) => l.id + ":" + l.state + ":" + (l.proven_on ? "tree" : "none")).join(","), untouched(R, head), !gok(R, "show-ref", "--verify", "-q", "refs/heads/" + part(q, "a").branch) || !fs.existsSync(part(q, "a").worktree), q.wanted, /^Outcome: +VERIFIED$/m.test(r.out)].join(" ")); }

// Only a verified completion of an explicitly scoped single-repo goal seals its expectation.
for (const mode of ["agreed", "invalid", "missing", "held"]) {
  const R = repo("fl-outcome-" + mode), goal = "single repository outcome " + mode;
  const p = rg.openProgram(R, goal), input = path.join(R, ".loki", "operator-agreement.json");
  const agreement = { goal_sha256: rg.programKey(goal), request_ref: "order", owner: "operator", metric: "order_errors",
    baseline: 1, direction: "decrease", target: 0, window_seconds: 1,
    observer: { public_key: "c".repeat(64), target: "app", environment: "staging", max_age_s: 60, min_samples: 1 } };
  let expected = null;
  if (mode === "invalid") fs.writeFileSync(rg.outcomePath(p), JSON.stringify({ id: "wrong", expectation: agreement }), { mode: 0o600 });
  else if (mode !== "missing") {
    fs.writeFileSync(input, JSON.stringify(agreement), { mode: 0o600 });
    expected = await rg.attachProgramOutcome(R, input);
  }
  const lines = mode === "held" ? ["a works", "a second line remains unproven"] : ["a works"];
  const plan = mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: lines }), DONE, DONE, DONE, DONE]);
  const result = await go(R, goal, plan, withProof(mkRunner()));
  const file = p.path.replace(/\.json$/, ".composite/composite.json");
  const statement = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  if (mode === "agreed") {
    const verifier = await import(ROOT + "/loki-ts/src/engine10/verify_cmd.ts");
    f.push("FLOUTCOME agreed " + [result.rc, rec(R, goal).complete,
      statement?.expectation_sha256 === expected && statement?.steps.length === 1 &&
        statement?.steps[0]?.head === g(R, "rev-parse", progRef(goal)),
      statement ? (await verifier.verifyReceipt(file)).verdict : "no-statement"].join(" "));
  } else f.push("FLOUTCOME " + mode + " " + [statement === null, mode === "missing" ? result.rc === 0 : result.rc !== 0 && (mode !== "invalid" || /the success agreement is invalid/.test(result.out))].join(" "));
}

// FL1s Complete both runners in the same turn, in a known order. No queued
// or stopped part may start after one of those results stopped the round.
{
  const failed = { verdict: "FAILED" }, cancel = { verdict: "CANCELLED", rc: 130 };
  const auth = { ...failed, events: [{ type: "escalated", data: { stop: "fatal:auth" } }] };
  for (const [tag, a, b] of [["mixed", failed, cancel], ["login", failed, auth], ["land", {}, cancel], ["both", cancel, auth], ["first", auth, cancel]]) {
    const R = repo("fl1s-" + tag), goal = "simultaneous parts " + tag, gates = {};
    const release = () => { gates.a?.(); gates.b?.(); }, timer = setTimeout(release, 15000);
    const run = mkRunner({ "*": (id) => {
      if (gates[id] || id === "c") return cancel; // a spurious retry still ends
      const ready = new Promise((resolve) => { gates[id] = resolve; });
      if (gates.a && gates.b) { clearTimeout(timer); queueMicrotask(release); }
      return { ...(id === "a" ? a : b), ready };
    } });
    const r = await go(R, goal, mkPlan([W(["a", "b", "c"].map((id) => S(id)), { goal_lines: ["part"] }), DONE]), run, { par: "2" });
    clearTimeout(timer);
    const q = rec(R, goal);
    f.push("FL1s " + [tag, r.rc, run.peak, run.calls.map((c) => c.id).sort().join("+"), q.wanted, ...["a", "b", "c"].map((id) => part(q, id).state), /program \S+ is waiting for login/.test(r.out)].join(" "));
  }
}

// FL2 overlapping scopes, and a part with no scope, run one at a time (the v11.234 serial behaviour, now in worktrees)
{ const R = repo("fl2"), goal = "overlapping parts", head = g(R, "rev-parse", "HEAD");
  const run = withProof(mkRunner({ a: { write: { "shared.txt": "a", "a.txt": "a" } }, b: { write: { "shared.txt": "a\nb" } } }));
  const r = await go(R, goal, mkPlan([W([S("a", { files: ["shared.txt", "a.txt"], lines: ["L1"] }), S("b", { files: ["shared.txt"] }), S("c", { files: [] })], { goal_lines: ["g"] }), DONE]), run), q = rec(R, goal);
  f.push("FL2 " + [r.rc, run.peak, ["a", "b", "c"].map((id) => part(q, id).state).join(","), JSON.stringify(part(q, "c").write_scope), untouched(R, head)].join(" ")); }

// FL3 an attempt that writes outside its scope is not merged; it runs again alone and then lands
{ const R = repo("fl3"), goal = "outside the scope";
  let first = true; const run = withProof(mkRunner({ a: () => { const w = first ? { "a.txt": "a", "x.txt": "x" } : { "a.txt": "a" }; first = false; return { write: w }; } }));
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b")], { goal_lines: ["g"] }), DONE]), run), q = rec(R, goal), a = part(q, "a");
  f.push("FL3 " + [r.rc, run.calls.map((c) => c.id).join("+"), a.attempt, a.state, JSON.stringify(a.write_scope), /part a: wrote outside its scope \(x\.txt\); not merged, it runs again alone/.test(r.out), part(q, "b").state].join(" ")); }

// FL4 the target base moved with a change that conflicts: it is never labelled over; a fix part merges it, and the label binds (base, tree)
{ const R = repo("fl4", { "a.txt": "zero" }), goal = "base conflict", head0 = g(R, "rev-parse", "HEAD"); let main2 = "";
  const run = withProof(mkRunner({ a: () => { fs.writeFileSync(R + "/a.txt", "main side\n"); g(R, "commit", "-q", "-am", "main moves"); main2 = g(R, "rev-parse", "HEAD"); return { write: { "a.txt": "program side" } }; },
    "base-2": (id, t, o) => ({ merge: main2, write: {} }) }));
  const r = await go(R, goal, mkPlan([W([S("a", { files: ["a.txt"], lines: ["L1"] })], { goal_lines: ["a"] }), DONE, DONE]), run), q = rec(R, goal), ref = progRef(goal);
  f.push("FL4 " + [r.rc, /the target main does not merge into the program branch \(conflict in a\.txt\); part base-2 merges it/.test(r.out), part(q, "base-2").state, gok(R, "merge-base", "--is-ancestor", main2, ref), q.label_on && q.label_on.base === main2, q.label_on && q.label_on.tree === g(R, "rev-parse", ref), /^Label computed on tree [0-9a-f]{12} with main at [0-9a-f]{12} merged in$/m.test(r.out)].join(" ")); }

// FL5 a check that goes red after the merge: the part is VERIFIED on its own base but never counts as landed; a fix part rebuilds it next round and lands
{ const R = repo("fl5"), goal = "red after merge"; let reds = 0;
  const runCheck = async (cwd) => (fs.existsSync(cwd + "/b.txt") && reds++ === 0 ? { exitCode: 1 } : { exitCode: 0 });
  const run = withProof(mkRunner({ b: { checks: [{ name: "full suite", cmd: "bun test", result: "pass" }] }, "fix-b": { write: { "b.txt": "b" } } }));
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"] })], { goal_lines: ["a", "b"] }), DONE]), run, { runCheck }), q = rec(R, goal), b = part(q, "b");
  f.push("FL5 " + [r.rc, b.state, b.merge && b.merge.state, b.merge && b.merge.why, b.superseded_by, part(q, "fix-b").state, gok(R, "merge-base", "--is-ancestor", b.result.head_sha, progRef(goal)), q.acceptance.find((l) => l.id === "L2").proven_by.part].join(" ")); }

// FL6 kill -9 during a merge: the program branch stays whole (part b is not in it), the next start puts the integration worktree back, runs b again and finishes
{ const R = repo("fl6"), goal = "kill during merge";
  const c = cp.spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", process.argv[1]], { env: { ...process.env, PD_CHILD: "kill", PD_REPO: R }, encoding: "utf8" });
  const q0 = rec(R, goal), ref = progRef(goal), tip0 = g(R, "rev-parse", ref), iwt = q0.integration.worktree, ahead = g(iwt, "rev-parse", "HEAD") !== tip0;
  const run = withProof(mkRunner()), r = await go(R, goal, mkPlan([DONE]), run), q = rec(R, goal);
  f.push("FL6 " + [c.signal, gok(R, "cat-file", "-e", tip0 + ":a.txt"), gok(R, "cat-file", "-e", tip0 + ":b.txt"), part(q0, "b").state, ahead, r.rc, run.calls.map((x) => x.id).join("+"), part(q, "b").attempt, part(q, "b").state, q.integration === null && !fs.existsSync(iwt)].join(" ")); }

// FL7 the stop is recorded and never resurrected: a no-progress stop is wanted=stopped with its reason and count; a bare start and the same goal skip it;
// only `loki start --program` restarts it, with the counts at zero
{ const R = repo("fl7"), goal = "never converges";
  const r1 = await go(R, goal, mkPlan([W([S("a")], { goal_lines: ["the real goal"] }), W([S("b")])]), withProof(mkRunner())), q1 = rec(R, goal);
  const open1 = rg.openProgramFor(R) === null, open1g = rg.openProgramFor(R, goal) === null;
  const plan2 = mkPlan([]), r2 = await go(R, goal, plan2, withProof(mkRunner()), { explicit: false });
  const plan3 = mkPlan([{ kind: "not_now", cause: "usage_limit", line: "usage limit", resets: null }]), r3 = await go(R, goal, plan3, withProof(mkRunner())), q3 = rec(R, goal);
  f.push("FL7 " + [r1.rc, q1.wanted, q1.stop_reason, q1.no_progress_rounds, open1, open1g, r2.rc, plan2.calls.length, /is stopped \(2 rounds in a row closed no goal line that was open before the round\); start it again with: loki start --program/.test(r2.out),
    /was stopped \(.*\); --program restarts it with the no-progress counts at zero/.test(r3.out), plan3.calls.length, q3.wanted, q3.no_progress_rounds].join(" ")); }

// FL8 compare-and-swap: a merge built on a stale tip never moves the program branch; a conflict aborts and leaves the worktree clean
{ const R = repo("fl8", { "f.txt": "base" }), base = g(R, "rev-parse", "HEAD");
  g(R, "update-ref", "refs/heads/prog", base); g(R, "branch", "side"); g(R, "worktree", "add", "-q", "-b", "scratch", D + "/fl8-wt", base);
  const w = D + "/fl8-wt"; fs.writeFileSync(R + "/f.txt", "main\n"); g(R, "commit", "-q", "-am", "main"); const mainTip = g(R, "rev-parse", "HEAD");
  g(R, "update-ref", "refs/heads/prog", mainTip, base); // another driver moved it
  const lost = await gi.mergeOnePart({ wt: w, ref: "refs/heads/prog", expectOld: base, commit: "side", message: "m", checks: async () => ({ ok: true }) });
  g(w, "checkout", "-q", "side"); fs.writeFileSync(w + "/f.txt", "side\n"); g(w, "commit", "-q", "-am", "side"); const side = g(w, "rev-parse", "HEAD"); g(w, "checkout", "-q", "scratch");
  const conf = await gi.mergeOnePart({ wt: w, ref: "refs/heads/prog", expectOld: mainTip, commit: side, message: "m", checks: async () => ({ ok: true }) });
  const red = await gi.mergeOnePart({ wt: w, ref: "refs/heads/prog", expectOld: mainTip, commit: base, message: "m", checks: async () => ({ ok: false, why: "red" }) });
  g(R, "branch", "incoming", mainTip);
  const pending = { wt: w, ref: "refs/heads/prog", expectOld: mainTip, commit: base, message: "update", source: { ref: "refs/heads/incoming", commit: mainTip } };
  const withdrew = await gi.mergeOnePart({ ...pending, checks: async () => {
    g(R, "update-ref", pending.source.ref, base, mainTip);
    return { ok: true };
  } });
  const same = g(R, "rev-parse", pending.ref) === mainTip && g(R, "rev-parse", pending.source.ref) === base;
  g(R, "update-ref", pending.source.ref, mainTip, base);
  const edited = await gi.mergeOnePart({ ...pending, checks: async () => {
    g(w, "commit", "-q", "--allow-empty", "-m", "extra unchecked commit");
    return { ok: true };
  } });
  const clean = g(R, "rev-parse", pending.ref) === mainTip && g(w, "rev-parse", "HEAD") === mainTip;
  const positive = await gi.mergeOnePart({ ...pending, checks: async () => ({ ok: true }) });
  f.push("FL8r " + [withdrew.kind, same, edited.kind, clean, positive.kind].join(" "));
  f.push("FL8 " + [lost.kind, g(R, "rev-parse", "refs/heads/prog") === mainTip, conf.kind, conf.files && conf.files.join("+"), red.kind, g(R, "rev-parse", "refs/heads/prog") === mainTip, g(w, "status", "--porcelain") === "", !gok(w, "rev-parse", "-q", "--verify", "MERGE_HEAD")].join(" ")); }

// FL9 a wait for a person is wanted=held with what it waits for; a person's own start of a held program continues it (the helper never does)
{ const R = repo("fl9"), goal = "login wait";
  const r1 = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["g"] })]), withProof(mkRunner({ a: { verdict: null, rc: 1, events: [{ type: "escalated", data: { stop: "fatal:auth" } }] } }))), q1 = rec(R, goal);
  const r2 = await go(R, goal, mkPlan([]), withProof(mkRunner({ a: { verdict: null, rc: 1, events: [{ type: "escalated", data: { stop: "fatal:auth" } }] } })), { explicit: false }), q2 = rec(R, goal);
  f.push("FL9 " + [r1.rc, q1.wanted, q1.stop_reason && q1.stop_reason.startsWith("waiting for login"), part(q1, "a").state, r2.rc, /continuing round 1 \(a\)/.test(r2.out), q2.wanted, q2.resumes_without_progress ?? 0].join(" ")); }

// FL10 a stop a person writes on disk while a part runs (loki control stop --all) wins: the part is not merged at the next boundary, the driver ends,
// the person's reason is kept (never overwritten by the driver's next write), the other part never starts and the program branch did not move
{ const R = repo("fl10"), goal = "stopped from outside", rp = () => rg.programRecordPath(R, goal);
  const run = withProof(mkRunner({ a: () => { const j = JSON.parse(fs.readFileSync(rp(), "utf8")); j.wanted = "stopped"; j.stop_reason = "stopped by loki control stop --all"; fs.writeFileSync(rp(), JSON.stringify(j)); return { write: { "s.txt": "a" } }; } }));
  const r = await go(R, goal, mkPlan([W([S("a", { files: ["s.txt"], lines: ["L1"] }), S("b", { files: ["s.txt"] })], { goal_lines: ["g"] })]), run), q = rec(R, goal), base = g(R, "rev-parse", "main");
  const plan2 = mkPlan([]), r2 = await go(R, goal, plan2, withProof(mkRunner()), { explicit: false });
  f.push("FL10 " + [r.rc, q.wanted, q.stop_reason, part(q, "a").state, run.calls.map((c) => c.id).join("+"), g(R, "rev-parse", progRef(goal)) === base, /not merged: the program was stopped before its merge/.test(r.out), r2.rc, plan2.calls.length].join(" ")); }

// FL11 a count the helper writes on disk during a run is kept by the driver's later writes
{ const R = repo("fl11"), goal = "helper count", rp = () => rg.programRecordPath(R, goal); let seenByB = null;
  const run = withProof(mkRunner({ a: () => { const j = JSON.parse(fs.readFileSync(rp(), "utf8")); j.resumes_without_progress = 3; fs.writeFileSync(rp(), JSON.stringify(j)); return { write: { "s.txt": "a" } }; }, b: () => { seenByB = JSON.parse(fs.readFileSync(rp(), "utf8")).resumes_without_progress; return { write: { "s.txt": "a\nb" } }; } }));
  await go(R, goal, mkPlan([W([S("a", { files: ["s.txt"], lines: ["L1"] }), S("b", { files: ["s.txt"] })], { goal_lines: ["g"] })]), run);
  f.push("FL11 " + [seenByB].join(" ")); }

// FL12 a planner that keeps answering complete on a line no part proves is stopped by the no-progress rule (bounded planner calls), recorded stopped
{ const R = repo("fl12"), goal = "complete forever";
  const plan = mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["x", "never proven"] }), DONE, DONE, DONE, DONE, DONE, DONE]), r = await go(R, goal, plan, withProof(mkRunner())), q = rec(R, goal);
  f.push("FL12 " + [r.rc, plan.calls.join("+"), q.wanted, q.no_progress_rounds, /2 rounds in a row closed no goal line/.test(q.stop_reason ?? "")].join(" ")); }

// FL13 B1: another live process holds the folder: refused, nothing planned or run, no record
{ const R = repo("fl13"); pid.claimFolder(R, "e10-other", { pid: process.ppid }); const plan = mkPlan([]), run = mkRunner(), r = await go(R, "held folder goal", plan, run);
  fs.rmSync(R + "/.loki/run.lock", { force: true });
  f.push("FL13 " + [r.rc, /already active in this folder \(e10-other/.test(r.out), plan.calls.length, run.calls.length, fs.existsSync(rg.programRecordPath(R, "held folder goal"))].join(" ")); }

// FL14 B8: a record write that fails stops the driver (exit 1, resumable) before any part runs; the previous record stays whole
{ const R = repo("fl14"), goal = "unwritable record"; let dir = "";
  const plan = mkPlan([(o) => { dir = path.dirname(o.program.recordPath); fs.renameSync(dir, dir + ".kept"); fs.writeFileSync(dir, "a file where the folder was\n"); return W([S("a")]); }]), run = mkRunner(), r = await go(R, goal, plan, run);
  fs.rmSync(dir, { force: true }); fs.renameSync(dir + ".kept", dir);
  f.push("FL14 " + [r.rc, /could not be written/.test(r.out), /run loki start to continue/.test(r.out), run.calls.length, rec(R, goal).waves.length].join(" ")); }

// FL15 every part carries the program's change id; a planner re-scope (supersedes) links the old part to the new one, which carries its lines
{ const R = repo("fl15"), goal = "change id and supersede", key = rg.programKey(goal).slice(0, 16);
  const run = withProof(mkRunner({ a: { verdict: "FAILED" } })), r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["g"] }), W([S("a2", { supersedes: "a" })]), DONE]), run), q = rec(R, goal);
  f.push("FL15 " + [r.rc, run.calls.every((c) => c.env.LOKI_CHANGE_ID === "program-" + key && c.env.LOKI_MILESTONE === "program-" + key && c.env.LOKI_PROVIDER === "claude"), part(q, "a").superseded_by, part(q, "a2").lines.includes("L1"), part(q, "a2").state].join(" ")); }

// FL16 a part that kept no proof script lands, but its lines are not proven on the merged tree (said when it lands) and the program ends NOT PROVEN
{ const R = repo("fl16"), goal = "no kept proof";
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["g"] }), DONE, { kind: "not_now", cause: "usage_limit", line: "usage limit", resets: null }]), mkRunner()), q = rec(R, goal);
  f.push("FL16 " + [r.rc, part(q, "a").state, /part a landed but kept no proof script, so L1, L2 are not proven on the merged tree/.test(r.out), q.acceptance.map((l) => l.id + ":" + l.state).join(","), part(q, "close-2").result.verdict].join(" ")); }

// FL17 the closing check reopens a line whose proof fails on the final tree; a part proves it again and the next closing check is green (a reopen is not a stop)
{ const R = repo("fl17"), goal = "closing reopens"; const seen = {};
  const run = withProof(mkRunner()), fail = (runDir, line) => { const k = runDir + line; seen[k] = (seen[k] ?? 0) + 1; return line.startsWith("[L2] ") && runDir.includes(run.calls[0].runId) && seen[k] === 2; };
  const plan = mkPlan([W([S("a", { lines: ["L1", "L2"] })], { goal_lines: ["one", "two"] }), DONE, W([S("c", { lines: ["L2"] })]), DONE]);
  const r = await go(R, goal, plan, run, { reprove: mkReprove(fail) }), q = rec(R, goal);
  f.push("FL17 " + [r.rc, plan.calls.join("+"), part(q, "close-2").result.verdict, q.acceptance.find((l) => l.id === "L2").proven_by.part, part(q, "close-4").result.verdict].join(" ")); }

// FL18 B4, B6: the inventory is measured and accounted; the characterization part's sealed tests (sealed by the integrator from its copied receipt) are
// shown to test the old code on the old tree and run green on the final program tree with the old files removed; an uncovered file caps the label
{ const R = repo("fl18", { "old/a.cbl": "A", "old/b.cbl": "B", "gen.cbl": "G", "t/old.test": "T" }), goal = "port the cobol app"; const codes = [];
  const runTests = (cwd) => { const c = fs.existsSync(cwd + "/t/old.test") && (fs.existsSync(cwd + "/old/a.cbl") || fs.existsSync(cwd + "/p2.txt")) ? 0 : 1; codes.push(c); return c; };
  const r = await go(R, goal, mkPlan([W([S("c1", { lines: ["L1"], seals: ["t/old.test"] })], { goal_lines: ["./old/a.cbl behaviour is kept while old/b.cbl.bak, old/b.cblx and archive/old/b.cbl remain examples"], inventory: ["*.cbl"], exclude: [{ file: "gen.cbl", reason: "generated" }] }), W([S("p2", { lines: ["L1"] })]), DONE]),
    withProof(mkRunner()), { env: { LOKI_GROUP_TEST_CMD: "sh old-tests.sh" }, runTests }), q = rec(R, goal);
  f.push("FL18 " + [r.rc, q.inventory.files.join("+"), rg.inventoryAccount(q).uncovered.join("+"), q.oracle && q.oracle.files.map((x) => x.path).join("+"), q.oracle && q.oracle.sealed_by.receipt.includes("/.loki/repos/"), q.oracle && q.oracle.evidence && q.oracle.evidence.kind, codes.join(","), q.final_check && q.final_check.head === g(R, "rev-parse", progRef(goal)),
    /^Old behaviour: t\/old\.test sealed at [0-9a-f]{12}; shown to test the old code; green on the final tree with the old files removed \(sh old-tests\.sh\)$/m.test(r.out), /Not higher because: 1 inventoried file is named by no goal line/.test(r.out)].join(" ")); }

// FL30 (FireLater, 11.250.0: nothing ever landed): a package's recorded test command is rerun in that package's folder, after its dependencies were installed there
{ const R = repo("fl30"), goal = "a package in a subfolder", ran = [], inst = [];
  const run = withProof(mkRunner({ a: { write: { "backend/a.txt": "a" }, checks: [{ name: "vitest:backend/src/a.test.ts", cmd: "npx --no-install vitest run src/a.test.ts", result: "pass" }, { name: "full suite: api", cmd: "(cd backend && npm test)", result: "pass" }, { name: "lint:tsc:backend", cmd: "tsc", result: "pass" }] } }));
  const at = (cwd) => cwd.split("/worktrees/")[1].split("/").slice(1).join("/") || ".";
  const r = await go(R, goal, mkPlan([W([S("a", { files: ["backend/a.txt"], lines: ["L1"] })], { goal_lines: ["g"] }), DONE]), run, { runCheck: async (cwd, cmd) => { ran.push(at(cwd) + "=" + cmd.split(" ").slice(0, 2).join(" ")); return { exitCode: 0 }; }, landDeps: async (iwt, from, changed) => { inst.push([ran.length, fs.existsSync(from + "/.loki/runs"), changed.join("+")].join(":")); return []; } }), q = rec(R, goal);
  const c = (await import(ROOT + "/loki-ts/src/plan/integrate.ts")).recordedCwd;
  f.push("FL30 " + [r.rc, part(q, "a").state, ran.join("|").replace(/ /g, "_"), inst.join(), [c("pytest:api/tests/test_a.py", "python -m pytest tests/test_a.py::test_x"), c("vitest:src/a.test.ts", "npx vitest run src/a.test.ts"), c("full suite: x", "(cd x && y)"), c("bun:../e/a.test.ts", "bun test a.test.ts"), c("go:pkg/a", "go test ./pkg/a")].join(",")].join(" ")); }
// FL31 an install that fails on the merged tree is named beside the red check
{ const R = repo("fl31"), goal = "install fails", run = withProof(mkRunner({ "*": { checks: [{ name: "full suite", cmd: "npm test", result: "pass" }] } })); let n = 0;
  await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["g"] }), DONE]), run, { runCheck: async () => ({ exitCode: n++ ? 0 : 1 }), landDeps: async () => [{ cmd: "npm ci", result: "fail", reason: "registry gone" }] });
  f.push("FL31 " + part(rec(R, goal), "a").merge.why); }
// FL32 a planner's own labels are the goal's lines, a part's own checks are told apart from them, and planning says that it takes a while
{ const R = repo("fl32"), goal = "labels", run = withProof(mkRunner()), gl = dr.goalLineIds;
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["A1"] }), S("b", { lines: ["A2", "L1", "A9"] })], { goal_lines: ["A1: first thing", "A2: second thing"] }), DONE]), run), q = rec(R, goal);
  const ids = gl(["L2", "a1", "second"], new Set(["L1", "L2"]), [{ id: "L1", text: "[A1] x" }, { id: "L2", text: "second" }]);
  f.push("FL32 " + [r.rc, part(q, "a").lines.join("+"), part(q, "b").lines.join("+"), q.acceptance.map((l) => l.id + ":" + (l.part ?? "goal")).join(","), /names A9, which is not a goal line/.test(r.out) && !/names A[12]/.test(r.out), /planning round 1; a model reads the repository/.test(r.out), ids.ids.join("+"), ids.unknown.length].join(" ")); }

// ---- GOALS (#964 to #967): the lines frozen before any plan, both plans, the graph's rules, the ledger, and integration with each command in its folder.
const pn = await import(ROOT + "/loki-ts/src/plan/planner.ts"), od = await import(ROOT + "/loki-ts/src/plan/orders.ts"), lg = await import(ROOT + "/loki-ts/src/plan/ledger.ts"), oc = await import(ROOT + "/loki-ts/src/features/opus_consult.ts"), wr = await import(ROOT + "/loki-ts/src/util/work_record.ts"), ba = await import(ROOT + "/loki-ts/src/features/blocked_answer.ts");
const h256 = (x) => require("node:crypto").createHash("sha256").update(x).digest("hex"), pack5 = (lines, more = {}) => ({ for_whom: "the billing team", parts: [{ name: "all", must_do: ["work"], lines }], ...more });
const TECH = { structure: "one service", interfaces: [{ name: "api", between: [".", "web"], contract: "GET /a returns {a:1}" }], data: "none", risks: [{ risk: "r", answer: "s" }] };
// the planner's session is a stub that writes the next answer to the file its brief names; everything after it (the checks, the re-ask) is the real planRound
const planner = (answers) => { const fn = (o) => pn.planRound({ ...o, sessions: { run: async (q) => { fn.briefs.push(q.brief); fn.saw.push(JSON.parse(fs.readFileSync(o.program.recordPath, "utf8"))); fs.writeFileSync(q.outputs[0], JSON.stringify(answers.shift() ?? {})); return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: "", summary: "" }; } }, clock: { now: () => 0, sleep: async () => {} } }); fn.briefs = []; fn.saw = []; return fn; };
const judged = (by) => oc.__setJudgeCallForTests(async (_s, prompt) => { const key = /^Question \(([^)]*)\)/.exec(prompt)[1], v = by[key]; const a = typeof v === "function" ? v(prompt) : v; return a ? { text: JSON.stringify(a), usd: 0.01, outcome: "ok" } : { text: null, usd: null, outcome: "error" }; });
const goal3 = (R, goal, more = {}) => dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env, LOKI_E10_NO_PROGRESS_ROUNDS: "2", ...(more.env ?? {}) },
  inject: { plan: more.plan, runner: more.runner, out: (s) => more.out.push(s), askPerson: more.askPerson ?? null, landDeps: async () => [], verifyReceipt: vr, runTests: () => 1, reprove: mkReprove(), runCheck: more.runCheck ?? (async () => ({ exitCode: 0 })) } });
const ORD = (id, more = {}) => ({ id, title: "order " + id, acceptance: ["own check of " + id], lines: [], depends_on: [], files: [id + ".txt"], hands_over: [id + ".txt"], ...more });

// GL1 a goal of three lines: each has an id, the lines are frozen and hashed before the planner is asked, a model says how deep to plan, a plan that forgets a
// line is refused once with the reason, and both plans are kept and written for a person
{ const R = repo("gl1"), goal = "Make billing better\n\nAcceptance criteria:\n- invoices list\n- taxes add up\n- a report prints", out = [];
  judged({ "plan-depth": { depth: "deep", reason: "money moves" } });
  const all = [ORD("a", { lines: ["L1", "L2"] }), ORD("b", { lines: ["L3"], depends_on: ["a"], inputs: [{ from: "a", what: "the invoices" }] })];
  const plan = planner([{ product: pack5(["L1", "L2"]), technical: TECH, orders: all }, { product: pack5(["L1", "L2", "L3"]), technical: TECH, orders: all }, { complete: true, orders: [], account: "all" }]);
  const rc = await goal3(R, goal, { plan, runner: withProof(mkRunner()), out, env: { LOKI_JUDGE: "on" } }), q = rec(R, goal), fz = plan.saw[0].frozen, md = fs.readFileSync(rg.programRecordPath(R, goal).replace(/\.json$/, ".plan.md"), "utf8");
  const want = h256(JSON.stringify([["L1", "invoices list"], ["L2", "taxes add up"], ["L3", "a report prints"]]));
  f.push("GL1 " + [rc, plan.saw[0].acceptance.map((l) => l.id).join("+"), plan.saw[0].waves.length, fz && fz.sha256 === want && fz.revision === 1, lg.frozenProblem(q) === null, /leaves out goal line L3/.test(plan.briefs[1]), /Plan in depth/.test(plan.briefs[0]), q.plan.depth.level + "/" + q.plan.depth.by, q.plan.product.for_whom.replace(/ /g, "_"), q.plan.technical.interfaces[0].name,
    /For: the billing team/.test(md) && /Structure: one service/.test(md) && /- L3 a report prints/.test(md), q.plan.shown.on, q.complete].join(" ")); }

// GL2 the person sees the plan once, before the build, and can change a line there: the plan is made again on the new words, under a new hash; with
// LOKI_CONFIRM=1 and nobody at the terminal nothing is built until they start it
{ const R = repo("gl2"), goal = "Two things\n\nAcceptance criteria:\n- one\n- two", out = [], asked = []; judged({});
  const o1 = () => ({ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1", "L2"] })] }), plan = planner([o1(), o1(), { complete: true, orders: [], account: "all" }]), replies = ["", "what is this", "change L2: two and a half", ""], run = withProof(mkRunner());
  const rc = await goal3(R, goal, { plan, runner: run, out, askPerson: async (t) => { asked.push(t); return replies.shift() ?? "UNEXPECTED"; } }), q = rec(R, goal);
  const R2 = repo("gl2b"), out2 = [], run2 = withProof(mkRunner()), plan2 = planner([o1(), { complete: true, orders: [], account: "all" }]);
  const w1 = await goal3(R2, goal, { plan: plan2, runner: run2, out: out2, env: { LOKI_CONFIRM: "1" } }), h1 = rec(R2, goal), ran1 = run2.calls.length, w2 = await goal3(R2, goal, { plan: plan2, runner: run2, out: out2, env: { LOKI_CONFIRM: "1" } });
  f.push("GL2 " + [rc, asked.length, q.acceptance.find((l) => l.id === "L2").text.replace(/ /g, "_"), q.frozen.revision, q.frozen.history[1].by.replace(/ /g, "_"), plan.saw[1].acceptance.find((l) => l.id === "L2").text === "two and a half", run.calls.length, q.waves.length, "|", w1, h1.wanted, ran1, w2, run2.calls.length].join(" ")); }

// GL3 the graph's rules, each refused with one sentence: a cycle, a goal line in no order, a hand-over between repositories with no named interface, or one the
// technical plan does not have; the good graph passes and an input makes its order wait
{ const ctx = { known: ["L1", "L2"], open: ["L1", "L2"], technical: TECH }, P3 = (orders, more = {}) => { const r = od.parseRound(JSON.stringify({ orders, ...more }), ctx); return r.ok ? r.orders.map((x) => x.id + "<" + x.depends_on.join("+")).join(",") : r.reason; };
  const A = (m = {}) => ORD("a", { lines: ["L1"], ...m }), B = (m = {}) => ORD("b", { lines: ["L2"], ...m });
  const got = [P3([A({ depends_on: ["b"] }), B({ depends_on: ["a"] })]), P3([A()]), P3([A(), B({ repo: "web", depends_on: ["a"] })]), P3([A(), B({ repo: "web", inputs: [{ from: "a", what: "a route", interface: "grpc" }] })]), P3([A(), B({ needs: [".", "docs"] })]),
    P3([A(), B({ repo: "web", inputs: [{ from: "a", what: "a route", interface: "api" }] })]), P3([A()], { dropped: [{ line: "L2", reason: "not needed" }] }), P3([A({ inputs: [{ from: "zz", what: "x" }] }), B()])];
  f.push("GL3 " + got.join(" ; ")); }

// GL3w the repositories loki.yaml says belong together are the ones a goal may change, and what comes after what there is an edge of the graph
{ const W1 = repo("ws-web"), R = repo("ws-api"); fs.writeFileSync(R + "/loki.yaml", "workspaces:\n  shop:\n    repos:\n      - {repo: acme/api, path: .}\n      - {repo: acme/web, path: ../ws-web, after: [acme/api]}\n      - {repo: acme/gone, path: ../not-here}\n      - {repo: acme/far, path: ../../far-repo}\n"); fs.mkdirSync(D + "/../far-repo/.git", { recursive: true });
  const w = od.workspaceOf(R), o = od.withWorkspaceOrder([ORD("web1", { repo: "web" }), ORD("api1"), ORD("api2", { depends_on: ["web1"] })], w.repos, w.after);
  f.push("GL3w " + [w.name, w.repos.map((x) => x.name + ":" + (fs.realpathSync(x.dir) === fs.realpathSync(W1)) + ":" + x.after.join("+")).join(), w.missing.join(), w.outside.map((x) => x.split(" ")[0]).join(), o.map((x) => x.id + "<" + x.depends_on.join("+")).join(), od.workspaceOf(W1) === null].join(" ")); }

// GL4 a line only a person can let go: a proposed drop leaves the line open, the goal is not finished and waits for them; once they agree it is finished, the label
// says a line was dropped, and the ledger reads the same from the record and the work record after a restart
{ const R = repo("gl4"), goal = "Two of two\n\nAcceptance criteria:\n- one\n- fax export", out = []; judged({});
  const plan = planner([{ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1"] })], dropped: [{ line: "L2", reason: "no fax service here" }] }, { complete: true, orders: [], account: "L1" }, { complete: true, orders: [], account: "L1" }]), run = withProof(mkRunner());
  const r1 = await goal3(R, goal, { plan, runner: run, out }), q1 = rec(R, goal), l1 = lg.goalLedger(R, q1);
  await ba.recordProgramAnswer(R, "accept drop L2", "loki answer");
  const r2 = await goal3(R, goal, { plan, runner: run, out }), q2 = rec(R, goal), l2 = lg.goalLedger(R, q2), ref = wr.workRefOf({ goal }), dir = rr.repoRecord(R, { env: process.env }).dir, kept = wr.loadWorkRecord(dir, ref).ledger;
  f.push("GL4 " + [r1, q1.wanted, l1.lines.map((l) => l.id + ":" + l.state).join("+"), l1.finished, l1.lines[1].proposed_drop.replace(/ /g, "_"), l1.asks.open.length, "|", r2, l2.lines.map((l) => l.id + ":" + l.state).join("+"), l2.finished, l2.lines[1].dropped.agreed_by.replace(/ /g, "_"), l2.asks.open.length, /goal line L2 was dropped with your agreement: no fax service here/.test(out.join("")),
    !!kept && kept.finished && kept.lines.map((l) => l.state).join("+") === "shown+dropped", l2.lines[0].shown_by.order, /^[0-9a-f]{64}$/.test(l2.lines[0].shown_by.statement_sha256), l2.usd, l2.days !== null].join(" ")); }

// GL5 a goal with one line nothing shows is never reported finished, and neither is one whose lines were changed behind Loki's back
{ const R = repo("gl5"), goal = "Shown or not\n\nAcceptance criteria:\n- one\n- two", out = []; judged({});
  const plan = planner([{ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1"] }), ORD("b", { lines: ["L2"] })] }, ...Array.from({ length: 6 }, () => ({ complete: true, orders: [], account: "all of it" }))]);
  const noB = withProof(mkRunner({ b: { verdict: "NOT_PROVEN" } })), rc = await goal3(R, goal, { plan, runner: noB, out }), q = rec(R, goal), l = lg.goalLedger(R, q), forced = lg.goalLedger(R, { ...q, complete: true });
  const t = structuredClone(q); t.acceptance = t.acceptance.filter((x) => x.id !== "L2"); const cut = lg.frozenProblem(t);
  f.push("GL5 " + [rc, q.complete, l.finished, forced.finished, l.shown + "/" + l.open, /the goal is not finished/.test(out.join("")), /changed outside Loki/.test(cut ?? "")].join(" ")); }

// GL6 two orders in different folders: each one's command runs in the folder it was recorded in when it lands, and the first one's runs there again on the final
// tree, because the second landed after it
{ const R = repo("gl6"), goal = "Two folders", ran = [], at = (cwd) => cwd.split("/worktrees/")[1].split("/").slice(1).join("/") || ".";
  const ck = (dir) => ({ write: { [dir + "/x.txt"]: dir }, checks: [{ name: "vitest:" + dir + "/src/x.test.ts", cmd: "npx vitest run src/x.test.ts", result: "pass" }] });
  const r = await go(R, goal, mkPlan([W([S("a", { files: ["api/x.txt"], lines: ["L1"] }), S("b", { files: ["web/x.txt"], lines: ["L2"], depends_on: ["a"] })], { goal_lines: ["api", "web"] }), DONE]), withProof(mkRunner({ a: ck("api"), b: ck("web") })), { runCheck: async (cwd) => { ran.push(at(cwd) + (fs.existsSync(cwd + "/../web/x.txt") ? "+web" : "")); return { exitCode: 0 }; } }), q = rec(R, goal);
  // the same goal where the first order's command is red only beside the second one: the closing check finds it there, and the line opens again
  const R2 = repo("gl6b"), r2 = await go(R2, goal, mkPlan([W([S("a", { files: ["api/x.txt"], lines: ["L1"] }), S("b", { files: ["web/x.txt"], lines: ["L2"], depends_on: ["a"] })], { goal_lines: ["api", "web"] }), DONE, { kind: "not_now", cause: "usage_limit", line: "usage limit", resets: null }]), withProof(mkRunner({ a: ck("api"), b: ck("web") })), { runCheck: async (cwd) => ({ exitCode: at(cwd) === "api" && fs.existsSync(cwd + "/../web/x.txt") ? 1 : 0 }) }), q2 = rec(R2, goal), close = JSON.parse(fs.readFileSync(R2 + "/" + part(q2, "close-2").result.receipt, "utf8"));
  f.push("GL6 " + [r.rc, ran.join(), part(q, "a").commands[0].cwd, "|", r2.rc, q2.acceptance.filter((l) => !l.part).map((l) => l.id + ":" + l.state).join(), close.verdict, close.commands.filter((c) => c.exit).map((c) => c.order + "@" + c.cwd).join(), part(q2, "a").note.replace(/ /g, "_")].join(" ")); }

// GL7 whose fault a failed integration is comes from a model: "other" makes the fix order repair the landed one too, "environment" runs the same checks once more,
// and with no answer the order being landed is built again, as before
{ const outc = [], go7 = async (name, ans, redTimes) => { const R = repo(name), goal = "Fault " + name; let reds = 0; judged({ "integration-fault": ans });
    const run = withProof(mkRunner({ "*": (id) => ({ write: { [id + ".txt"]: id }, checks: [{ name: "full suite", cmd: "npm test", result: "pass" }] }), "fix-b": { write: { "b.txt": "b2", ...(name === "other" ? { "a.txt": "a2" } : {}) } } }));
    const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"], depends_on: ["a"] })], { goal_lines: ["a", "b"] }), DONE]), run, { env: { LOKI_JUDGE: "on" }, runCheck: async (cwd) => (fs.existsSync(cwd + "/b.txt") && reds++ < redTimes ? { exitCode: 1, stdout: "TypeError: a is not a function" } : { exitCode: 0 }) }), q = rec(R, goal), fix = part(q, "fix-b"), mb = part(q, "b").merge;
    outc.push([name, r.rc, mb.state, mb.fault ? mb.fault.cause + "/" + mb.fault.by : "-", fix ? JSON.stringify(fix.write_scope) : "no-fix", fix ? /judged to be part a/.test(fix.slice) : false].join(":")); };
  await go7("other", (p) => (/TypeError: a is not a function/.test(p) && /files: a.txt/.test(p) ? { cause: "other", order: "a", reason: "a.txt exports nothing" } : null), 1);
  await go7("env", { cause: "environment", order: null, reason: "the registry timed out" }, 1);
  await go7("lost", { cause: "other", order: "zz", reason: "no such order" }, 1);
  f.push("GL7 " + outc.join(" ")); }

// GL8 no limit of Loki's own on a goal: a round holds as many orders as the goal needs, a goal as many lines, and a usage limit (in a part or in the planner)
// is waited out and the same round goes on
{ const many = Array.from({ length: 40 }, (_, i) => ORD("o" + i, { lines: ["L" + (i + 1)] })), ids = many.map((_, i) => "L" + (i + 1)), pr = od.parseRound(JSON.stringify({ orders: many }), { known: ids, open: ids }), rd = await pn.readGoal({ repoDir: D, runDir: D + "/rg", runId: "x", goal: "Big\n\nAcceptance criteria:\n" + ids.map((x) => "- line " + x).join("\n") });
  const R = repo("gl8"), goal = "waits it out", slept = []; let first = true;
  const run = withProof(mkRunner({ a: () => { const f0 = first; first = false; return f0 ? { verdict: null, rc: 130, events: [{ type: "escalated", data: { stop: "usage_limit", usage_limit: { resets: null } } }] } : {}; } })), out = [];
  const rc = await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env }, inject: { read: async () => ({ lines: ["a"], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, plan: mkPlan([W([S("a", { lines: ["L1"] })]), DONE]), runner: run, out: (s) => out.push(s), sleep: async (ms) => { slept.push(ms); }, landDeps: async () => [], verifyReceipt: vr, runTests: () => 1, reprove: mkReprove(), runCheck: async () => ({ exitCode: 0 }) } }), q = rec(R, goal);
  const waits = []; let n = 0; const lim8 = { run: async (o) => { if (n++ === 0) return { exit: 1, markers: { done: false, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: "[sdk-loop error: usage limit: You have hit your limit, resets 5pm (UTC)]", summary: "" }; fs.writeFileSync(o.outputs[0], JSON.stringify({ orders: [ORD("a")] })); return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: "", summary: "" }; } };
  const pw = await pn.planRound({ repoDir: D, lokiDir: D + "/l8/.loki", provider: "stub", goal: { number: 0, title: "g", body: "g", labels: [] }, program: { wave: 2, recordPath: "/r" }, sessions: lim8, env: {}, clock: { now: () => 0, sleep: async () => {} }, onWait: (t) => waits.push(t) });
  f.push("GL8 " + [pr.ok && pr.orders.length, rd.lines.length, rc, run.calls.length, part(q, "a").attempt, slept.length, /usage limit was reached; the goal waits/.test(out.join("")), part(q, "a").spent.length, "|", pw.kind, waits.length].join(" ")); }
// GL-CAP the limit a person set for a goal is kept: a bare start goes on under it, --max-cost sets another, a standing limit only lowers it, LOKI_BUDGET_LIMIT=0 lifts it
{ const R = repo("glcap"), goal = "Two things\n\nAcceptance criteria:\n- one\n- two", out = []; judged({});
  const o1 = () => ({ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1", "L2"] })] }), seen = [];
  const at = async (start, env = {}) => { await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, ...start, env: { ...process.env, LOKI_CONFIRM: "1", LOKI_BUDGET_LIMIT: "", ...env },
    inject: { plan: planner([o1()]), runner: withProof(mkRunner()), out: (s) => out.push(s), askPerson: null, landDeps: async () => [], verifyReceipt: vr, runTests: () => 1, reprove: mkReprove(), runCheck: async () => ({ exitCode: 0 }) } }); seen.push(rec(R, goal).cap_usd ?? "none"); };
  await at({ capUsd: 5, capNamed: true }); await at({}); await at({ capUsd: 9 }); await at({ capUsd: 7, capNamed: true }); await at({}, { LOKI_BUDGET_LIMIT: "0" });
  f.push("GLCAP " + seen.join(" ") + " " + /the cost limit of \$5\.00 holds/.test(out.join(""))); }

// GL9 what a person says while Loki is busy is never overtaken by VERIFIED: a line changed while a round is planned is
// planned again before anything is built, and one changed during the closing check is shown on its new words first; an order that still waited is taken back and does not hold the label; their own start answers the plan they were shown
{ const two = "Two\n\nAcceptance criteria:\n- one\n- two", o1 = () => ({ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1", "L2"] })] }), all = { complete: true, orders: [], account: "all" }, say9 = (R) => ba.recordProgramAnswer(R, "change L2: two and a half", "loki answer"), out9 = [];
  const read9 = (R, q) => [q.complete, q.acceptance.filter((l) => !l.part).map((l) => l.text.replace(/ /g, "_") + ":" + l.state).join("+")].join("/"); judged({});
  const R = repo("gl9a"), in9 = planner([o1(), o1(), all]), ra = withProof(mkRunner()); let n = 0; const rc = await goal3(R, two, { plan: async (o) => { if (++n === 1) await say9(R); return in9(o); }, runner: ra, out: out9 });
  const Rb = repo("gl9b"), pb = planner([o1(), all, { orders: [ORD("b", { lines: ["L2"] })] }, all]); let k = 0; const rcb = await dr.startProgram({ repoDir: Rb, noPr: true, provider: "claude", goal: two, explicit: true, env: { ...process.env }, inject: { plan: pb, runner: withProof(mkRunner()), out: (s) => out9.push(s), askPerson: null, landDeps: async () => [], verifyReceipt: vr, runTests: () => 1, runCheck: async () => ({ exitCode: 0 }), reprove: async (tree, dir) => { if (++k === 2) await say9(Rb); return mkReprove()(tree, dir); } } });
  const Rc = repo("gl9c"), pc = planner([{ ...o1(), orders: [ORD("a", { lines: ["L1"] }), ORD("b", { lines: ["L2"], depends_on: ["a"] }), ORD("c", { depends_on: ["b"] })] }, { orders: [ORD("d", { lines: ["L2"] })] }, all]), rn = withProof(mkRunner({ b: { verdict: null, rc: 1, events: [{ type: "escalated", data: { stop: "fatal:auth" } }] } }));
  await goal3(Rc, two, { plan: pc, runner: rn, out: out9 }); await say9(Rc); const rcc = await goal3(Rc, two, { plan: pc, runner: rn, out: out9 }), qc = rec(Rc, two);
  const Rd = repo("gl9d"), pd = planner([o1(), all]), rd9 = withProof(mkRunner()); await goal3(Rd, two, { plan: pd, runner: rd9, out: out9, env: { LOKI_CONFIRM: "1" } }); await goal3(Rd, two, { plan: pd, runner: rd9, out: out9, env: { LOKI_CONFIRM: "1" } });
  f.push("GL9 " + [rc, read9(R, rec(R, two)), ra.calls.length, "|", rcb, read9(Rb, rec(Rb, two)), "|", rcc, read9(Rc, qc), ["a", "b", "c", "d"].map((x) => x + ":" + part(qc, x).state + (part(qc, x).withdrawn ? "/withdrawn" : "")).join(), "|", lg.goalLedger(Rd, rec(Rd, two)).asks.open.length].join(" ")); }

// GL10 the words that change a line, and the ones that only look like it; a line they take back is open again, the words of an order's own check can become a
// line of the goal, and an order's check Loki cannot deliver can be let go; the record's ids win over labels in the goal's own text
{ const R = repo("gl10"), p = rg.openProgram(R, "words"), ap = (t) => lg.applyChanges(p, lg.lineChanges(t), "me"); rg.addAcceptance(p, 0, [{ text: "one" }, { text: "two" }]); rg.addAcceptance(p, 1, [{ text: "tests pass", part: "a" }, { text: "no lint", part: "a" }]); lg.freezeLines(p, "me");
  const loose = lg.lineChanges("change L2 to be built first\ndrop L2-related code from the page\nkeep going").length; ap("drop L2: not now"); const d = p.rec.acceptance[1].state, back = ap("keep L2"), b = p.rec.acceptance[1].state; ap("add line: tests pass"); rg.proposeDrop(p, "L4", "no linter here", 1); const w = lg.waitingDrops(p.rec).length; ap("accept drop L4");
  const gl = dr.goalLineIds(["L1", "L2"], new Set(["L1", "L2", "L3"]), [{ id: "L1", text: "L0: a" }, { id: "L2", text: "L1: b" }, { id: "L3", text: "L2: c" }]).ids.join("+"), low = od.parseRound(JSON.stringify({ orders: [ORD("a", { lines: ["l1"] })], dropped: [{ line: "l2", reason: "r" }] }), { known: ["L1", "L2"], open: ["L1", "L2"] });
  const ig = await import(ROOT + "/loki-ts/src/plan/integrate.ts"), miss = await ig.runCommand(R, { cmd: "true", cwd: "gone" }, async () => { throw new Error("ENOENT"); });
  { const put = { DATABASE_URL: "postgres://app:not-real@db.example.invalid/app", VERCEL_TOKEN: "t-not-real" }; Object.assign(process.env, put);
    const r = await (await import(ROOT + "/loki-ts/src/util/shell.ts")).run(["sh", "-c", 'echo "${DATABASE_URL:-none}/${VERCEL_TOKEN:-none}/${PATH:+path}"'], { env: ig.checkEnv(process.env) }); for (const k of Object.keys(put)) delete process.env[k];
    f.push("GL11 " + r.stdout.trim()); }
  f.push("GL10 " + [loose, d, b, back.changed, lg.goalLines(p.rec).map((l) => l.id).join("+"), w, p.rec.acceptance[3].state, lg.frozenProblem(p.rec) === null, "|", gl, low.orders[0].lines.join() + "/" + low.dropped[0].line, "|", ig.redLine(miss).replace(/ /g, "_")].join(" ")); }

// GL12 the agreement names a fact given two ways, its limits, and signed terms that differ from the goal's words; the requester never reaches the pull request;
// a line "changed" to its own words keeps what rested on it
{ const ag = await import(ROOT + "/loki-ts/src/plan/agreement.ts");
  const a = ag.makeAgreement({ goal: "Ship it\nOwner: Ana\nOwner: Ben", requester: "local-user", limits: ag.limitWords(5, Infinity) }), pr = ag.agreementPrLines(a).join("\n");
  const signed = ag.makeAgreement({ goal: "Ship it\nDeadline: 2027-01-31", terms: { deadline: "2027-02-28" } });
  const p = rg.openProgram(repo("gl12"), "words"); rg.addAcceptance(p, 0, [{ text: "one" }]); lg.freezeLines(p, "me"); const same = lg.applyChanges(p, lg.lineChanges("change L1: one"), "me");
  f.push("GL12 " + [a.disputed.length, ag.statesTerms(a), a.limits.join("+"), /Disputed: owner/.test(pr), pr.includes("local-user"), ag.makeAgreement({ goal: "```\nowner: root\nowner: web\n```\nOwner: Ana\nowner: ana." }).disputed === undefined, /2027-02-28.*is used/.test(signed.disputed[0]), same.changed, p.rec.frozen.revision, ag.agreementPrLines(ag.makeAgreement({ goal: "Ship it", requester: "local-user" })).length, ag.makeAgreement({ goal: "```x``` is broken\nDeadline: 2027-01-31" }).deadline].join("|").replace(/ /g, "_")); }
oc.__setJudgeCallForTests(null);

// PD12 P1 and C: the program field only on a large answer, no pieces ceiling, the second question only after large and with the same key; the parallel number a user gives is used as given
{ const j = (v) => JSON.stringify(sz.judgedSizeOf(v)), sv = await import(ROOT + "/loki-ts/src/engine10/supervisor.ts");
  const L = { size: "large", plan_or_skip: "plan", reason: "r" };
  fs.mkdirSync(D + "/lim", { recursive: true }); fs.writeFileSync(D + "/lim/limits.json", JSON.stringify({ v: 1, max_runs: 9 }));
  f.push("PD12 " + [j({ ...L, program: true }), j({ size: "normal", plan_or_skip: "skip", reason: "r", program: true }), j({ ...L, pieces: 25 }),
    ir.parseIssuesArgs(["--parallel", "9"]).parallel, ir.startParallel({ LOKI_START_PARALLEL: "8" }), ir.startParallel({}), rr.limits(D + "/lim").repo, "PROGRAM_AUTO_ENTRY" in sv].join(" ")); }

// PD13 C: the local parts of a split task are keyed by id; a part that fails holds only its dependents, an independent part still runs
{ const R = repo("pd13"); fs.mkdirSync(R + "/run", { recursive: true }); let out = "";
  const sl = (id, deps = []) => ({ id, title: "part " + id, acceptance: ["criterion of " + id], depends_on: deps, files: [] });
  const rc = await ir.startTextEpic({ repoDir: R, runDir: R + "/run", noPr: true, provider: "claude", task: "three parts", reason: "three", pieces: 3, env: { LOKI_DIR: R + "/.loki" }, inject: {
    decompose: async () => JSON.stringify({ slices: [sl("s1"), sl("s2"), sl("s3", ["s1"])] }),
    runner: async (task) => /part s1/.test(task) ? { rc: 1, output: "", verdict: "FAILED", costUsd: 0.1, runId: "e10-f1" } : { rc: 6, output: "", verdict: "NOT_PROVEN", costUsd: 0.2, runId: "e10-p2" },
    out: (s) => { out += s; }, err: () => {} } });
  const ep = JSON.parse(fs.readFileSync(R + "/run/epic.json", "utf8"));
  f.push("PD13 " + [rc, ep.results.map((x) => x.id + ":" + x.outcome).join(","), fs.existsSync(R + "/.loki/milestones")].join(" ")); }

// A business expectation follows the same goal and its orders through a new wave and a stop.
{
  const R = repo("goal-outcome"), p = rg.openProgram(R, "Improve checkout latency");
  const file = R + "/outcome.json";
  const expectation = { goal_sha256: p.rec.spec_sha256, request_ref: "ticket:PAY-42", owner: "payments",
    metric: "checkout_p95_ms", baseline: 400, direction: "decrease", target: 300, window_seconds: 604800 };
  const answer = (input, env = {}) => {
    fs.writeFileSync(file, JSON.stringify(input));
    return ba.runAnswer(["--outcome", file], { repoDir: R, env, answerDir: R,
      resume: async () => { throw new Error("outcome recording never resumes work"); }, out: () => {}, err: () => {} });
  };
  const wrong = await answer({ ...expectation, goal_sha256: "f".repeat(64) });
  const agent = await answer(expectation, { LOKI_E10_STAGE: "implement" });
  const first = await answer(expectation), duplicate = await answer(expectation), changed = await answer({ ...expectation, target: 250 });
  rg.addProgramWave(p, [{ id: "measure", title: "Measure", slice: "Record the baseline" }]);
  const resumed = rg.openProgram(R, p.rec.goal);
  rg.addProgramWave(resumed, [{ id: "report", title: "Report", slice: "Report the observation", depends_on: ["measure"] }]);
  resumed.rec.wanted = "stopped";
  resumed.rec.stop_reason = "a hold remains open";
  rg.writeProgram(resumed.path, resumed.rec);
  const { programStatus } = await import(ROOT + "/loki-ts/src/commands/status.ts");
  const { status } = await programStatus(R);
  const saved = await rg.programOutcome(resumed);
  f.push("GOALOUT " + [wrong, agent, first, duplicate, changed, status.state, status.stop_reason,
    saved.observation, status.ledger.outcome.id === saved.id, status.ledger.orders.length,
    status.ledger.orders.every(order => order.outcome_id === saved.id), !lg.goalLedger(R, resumed.rec).outcome].join("|"));
}
console.log(f.join("\n"));
PDJS
PD="$(cd "$T/pd" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE GIT_CONFIG_GLOBAL=/dev/null LOKI_JUDGE=off ROOT="$ROOT" PD_DIR="$T/pd" bun --no-env-file --config=/dev/null "$T/pd.js" 2>&1)"
printf '%s\n' "$PD" | sed 's/^/    program driver: /'
grep -qxF 'GOALOUT 2|2|0|0|2|stopped|a hold remains open|pending|true|2|true|true' <<< "$PD" \
    && ok "goal outcome: the original expectation follows both orders through a restart and preserves a stop" || bad "GOALOUT: $(grep '^GOALOUT ' <<< "$PD")"
grep -qxF 'FL1 0 2 true done done ["a.txt"] 2 true L1:proven:tree,L2:proven:tree,L3:proven:tree,L4:proven:tree true true stopped true' <<< "$PD" \
    && ok "program FL1: two parts with disjoint write scopes run side by side (2 live at once), each in its own managed worktree, and both land on the program branch through the one integrator (one --no-ff merge each); every goal line is proven on the merged tree; the person's checkout stays on main, clean, at the same commit; a landed attempt's worktree is removed; the finished program is recorded stopped" || bad "FL1: $(grep '^FL1 ' <<< "$PD")"
grep -qxF 'FLOUTCOME agreed 0 true true VERIFIED' <<< "$PD" &&
    grep -qxF 'FLOUTCOME invalid true true' <<< "$PD" &&
    grep -qxF 'FLOUTCOME missing true true' <<< "$PD" &&
    grep -qxF 'FLOUTCOME held true true' <<< "$PD" &&
    ok "program: only a verified single-repository completion seals its agreed outcome" || bad "program outcome: $(grep '^FLOUTCOME ' <<< "$PD")"
fl_stops="$(grep '^FL1s ' <<< "$PD")"
[ "$fl_stops" = 'FL1s mixed 130 2 a+b stopped held planned planned false
FL1s login 130 2 a+b held held planned planned true
FL1s land 130 2 a+b stopped done planned planned false
FL1s both 130 2 a+b stopped planned planned planned false
FL1s first 130 2 a+b held planned planned planned true' ] \
    && ok "program FL1s: simultaneous results retain the first stop, settle the sibling and leave queued work untouched" || bad "FL1s: $fl_stops"
grep -qxF 'FL2 0 1 done,done,done [] true' <<< "$PD" \
    && ok "program FL2: parts whose write scopes overlap, and a part with no scope, run one at a time (the serial case of v11.234, now in worktrees), and all land" || bad "FL2: $(grep '^FL2 ' <<< "$PD")"
grep -qxF 'FL3 0 a+b+a 2 done [] true done' <<< "$PD" \
    && ok "program FL3: an attempt that writes outside its scope is not merged; it is recorded as such, runs again alone with no scope, and then lands; the part beside it lands too" || bad "FL3: $(grep '^FL3 ' <<< "$PD")"
grep -qxF 'FL4 0 true done true true true true' <<< "$PD" \
    && ok "program FL4: when the target base moved with a conflicting change, nothing is labelled on a tree that lacks it: a part merges the base, and the label is bound to (that base commit, the program tree)" || bad "FL4: $(grep '^FL4 ' <<< "$PD")"
grep -qxF 'FL5 0 held red `bun test` exits 1 on the merged tree fix-b done false fix-b' <<< "$PD" \
    && ok "program FL5: a check that goes red after the merge never counts as landed (VERIFIED on its own base only; the program branch never held its commit); a fix part supersedes it next round, carries its line and lands" || bad "FL5: $(grep '^FL5 ' <<< "$PD")"
grep -qxF 'FL6 SIGKILL true false started true 0 b 2 done true' <<< "$PD" \
    && ok "program FL6: a kill -9 during a merge leaves the program branch whole (part b not in it, the integration worktree ahead of it); the next start runs part b again in a new attempt, lands it and finishes, and the integration worktree is removed at the end" || bad "FL6: $(grep '^FL6 ' <<< "$PD")"
grep -qxF 'FL7 6 stopped 2 rounds in a row closed no goal line that was open before the round 2 true true 0 0 true true 1 running 0' <<< "$PD" \
    && ok "program FL7: a no-progress stop is recorded (wanted stopped, its reason, the count); a bare start and the same goal never continue it (no planner call); only loki start --program restarts it, with the counts at zero" || bad "FL7: $(grep '^FL7 ' <<< "$PD")"
grep -qxF 'FL8 lost_race true conflict f.txt red true true true' <<< "$PD" \
    && ok "program FL8: the program branch moves only by compare-and-swap: a merge built on a stale tip loses the race and moves nothing; a conflict and a red check abort and leave the integration worktree clean" || bad "FL8: $(grep '^FL8 ' <<< "$PD")"
grep -qxF 'FL8r error true red true merged' <<< "$PD" \
    && ok "program FL8r: a withdrawn base or a changed merge commit cannot advance the program after the checks run" || bad "FL8r: $(grep '^FL8r ' <<< "$PD")"
grep -qxF 'FL9 130 held true planned 130 true held 0' <<< "$PD" \
    && ok "program FL9: a wait for a person is recorded held with what it waits for; a person's own start of the held program continues the round" || bad "FL9: $(grep '^FL9 ' <<< "$PD")"
grep -qxF 'FL10 130 stopped stopped by loki control stop --all planned a true true 0 0' <<< "$PD" \
    && ok "program FL10: a stop written on disk while a part runs (loki control stop --all) wins at the next boundary: the part is not merged, the other part never starts, the program branch does not move, the person's reason is never overwritten, and a bare start does not continue it" || bad "FL10: $(grep '^FL10 ' <<< "$PD")"
grep -qxF 'FL11 3' <<< "$PD" \
    && ok "program FL11: a resume count the helper writes on disk during a run survives the driver's later writes" || bad "FL11: $(grep '^FL11 ' <<< "$PD")"
grep -qxF 'FL12 6 1+2+3+4 stopped 2 true' <<< "$PD" \
    && ok "program FL12: a planner that keeps answering complete on a line no part proves is stopped by the no-progress rule after a bounded number of planner calls, and recorded stopped" || bad "FL12: $(grep '^FL12 ' <<< "$PD")"
grep -qxF 'FL13 2 true 0 0 false' <<< "$PD" \
    && ok "program FL13: when another live process holds the folder the driver refuses with the folder-busy line; nothing is planned, run or recorded" || bad "FL13: $(grep '^FL13 ' <<< "$PD")"
grep -qxF 'FL14 1 true true 0 0' <<< "$PD" \
    && ok "program FL14: a record write that fails stops the driver (exit 1, resumable) before any part runs, and the previous record stays whole" || bad "FL14: $(grep '^FL14 ' <<< "$PD")"
grep -qxF 'FL15 0 true a2 true done' <<< "$PD" \
    && ok "program FL15: every part carries the program's change id, the milestone flag and the program's provider; a planner re-scope links the old part to its successor, which carries its lines and lands" || bad "FL15: $(grep '^FL15 ' <<< "$PD")"
grep -qxF 'FL16 130 done true L1:open,L2:open NOT_PROVEN' <<< "$PD" \
    && ok "program FL16: a part that kept no proof script lands, but its lines are not proven on the merged tree (said when it lands) and the closing check reads NOT PROVEN" || bad "FL16: $(grep '^FL16 ' <<< "$PD")"
grep -qxF 'FL17 0 1+2+3+4 NOT_PROVEN c VERIFIED' <<< "$PD" \
    && ok "program FL17: the closing check reopens a line whose proof fails on the final tree; a part proves it again and the next closing check is green" || bad "FL17: $(grep '^FL17 ' <<< "$PD")"
grep -qxF 'FL30 0 done backend=npx_--no-install|.=(cd_backend 0:true:backend/a.txt api,.,.,.,.' <<< "$PD" \
    && ok "program FL30: a part of a package in a subfolder lands: its recorded test command is rerun in that folder of the integration worktree, after the dependencies were installed there; a command that enters its own folder runs at the root" || bad "FL30: $(grep '^FL30 ' <<< "$PD")"
grep -qxF 'FL31 `npm test` exits 1 on the merged tree; its dependencies could not be installed there: npm ci (registry gone)' <<< "$PD" \
    && ok "program FL31: an install that failed on the merged tree is named beside the red check" || bad "FL31: $(grep '^FL31 ' <<< "$PD")"
grep -qxF 'FL32 0 L1+L3 L2+L1+L4 L1:goal,L2:goal,L3:a,L4:b true true L2+L1 0' <<< "$PD" \
    && ok "program FL32: the labels a planner gives its own goal lines (A1) are those lines, a part's own checks carry the part's id, an unknown name is still reported, and planning says it can take minutes" || bad "FL32: $(grep '^FL32 ' <<< "$PD")"
grep -qxF 'FL18 6 gen.cbl+old/a.cbl+old/b.cbl old/b.cbl t/old.test true red_without_old 0,1,0 true true true' <<< "$PD" \
    && ok "program FL18: the inventory is measured and accounted; the integrator seals the characterization part's tests from its copied receipt, their strength is measured on the old tree, they run green on the final program tree with the old files removed, and an uncovered file caps the label at NOT PROVEN" || bad "FL18: $(grep '^FL18 ' <<< "$PD")"
grep -qxF 'GL1 0 L1+L2+L3 0 true true true true deep/model the_billing_team api true record true' <<< "$PD" \
    && ok "goal GL1: a goal of three lines gets an id for each, frozen and hashed before the planner is asked; a model judges how deep to plan; a product plan that leaves out a line is refused once by name; the product plan and the technical plan are in the record and written for a person" || bad "GL1: $(grep '^GL1 ' <<< "$PD")"
grep -qxF 'GL2 0 4 two_and_a_half 2 the_person_at_the_terminal true 1 2 | 130 held 0 0 1' <<< "$PD" \
    && ok "goal GL2: the person sees the plan once before the build and can change a line there: the lines get a new hash and the plan is made again on the new words; with LOKI_CONFIRM=1 and nobody at the terminal nothing is built until they start it" || bad "GL2: $(grep '^GL2 ' <<< "$PD")"
grep -qxF 'GL3 dependency cycle among a, b ; goal line L2 is in no order: every open line needs at least one order that shows it, or a proposed drop with a reason ; b (web) takes from a (.) in another repository without naming the interface: give the input an "interface" the technical plan names ; b names the interface grpc between web and ., which the technical plan does not have ; b needs docs built beside ., and the technical plan names no interface between them ; a<,b<a ; a< ; a takes an input from unknown order zz' <<< "$PD" \
    && ok "goal GL3: a cycle, a goal line in no order, a hand-over between repositories with no interface or an unknown one, and an unknown order are each refused by name; a good graph passes and taking an input is waiting for it" || bad "GL3: $(grep '^GL3 ' <<< "$PD")"
grep -qxF 'GL3w shop web:true:. acme/gone acme/far web1<api1,api1<,api2<web1 true' <<< "$PD" \
    && ok "goal GL3w: the repositories of the loki.yaml workspace this checkout is in are the ones the goal may change, a member with no checkout here is named, one whose folder is outside the parent folder is left to --repo, and what comes after what is an edge of the graph (never one that would close a circle)" || bad "GL3w: $(grep '^GL3w ' <<< "$PD")"
grep -qxF 'GL4 130 held L1:shown+L2:open false no_fax_service_here 1 | 6 L1:shown+L2:dropped true loki_answer 0 true true a true 0.5 true' <<< "$PD" \
    && ok "goal GL4: a drop the planner proposes leaves the line open and the goal unfinished, waiting for the person; once they agree the goal is finished, the label says which line was dropped, and the ledger (the order and statement behind each line, asks, dollars, days) reads the same from the work record after a restart" || bad "GL4: $(grep '^GL4 ' <<< "$PD")"
grep -qxF 'GL5 6 false false false 1/1 true true' <<< "$PD" \
    && ok "goal GL5: a goal with one line nothing shows is not reported finished, not even from a record marked complete, and a line taken out of the record breaks the frozen hash" || bad "GL5: $(grep '^GL5 ' <<< "$PD")"
grep -qxF 'GL6 0 api,web+web,api+web api | 130 L1:open,L2:proven NOT_PROVEN a@api `npx_vitest_run_src/x.test.ts`_in_api_exits_1_on_the_final_tree' <<< "$PD" \
    && ok "goal GL6: two orders in different folders land in graph order, each command runs in the folder it was recorded in, and the first one's runs there again on the final tree; one that is red only beside the other opens its line again" || bad "GL6: $(grep '^GL6 ' <<< "$PD")"
grep -qxF 'GL7 other:0:red:other/model:["b.txt","a.txt"]:true env:0:merged:-:no-fix:false lost:0:red:order/rule:["b.txt"]:false' <<< "$PD" \
    && ok "goal GL7: a model judges whose fault a failed integration is: a landed order at fault is repaired by the fix order too, an environment failure is run once more and lands, and an answer that names no landed order falls back to building the order again" || bad "GL7: $(grep '^GL7 ' <<< "$PD")"
grep -qxF 'GL8 40 40 0 2 2 60 true 2 | wave 1' <<< "$PD" \
    && ok "goal GL8: a round holds 40 orders and a goal 40 lines with nothing set; a usage limit in a part is waited out by the driver and the same round goes on, and one in the planner is waited out by the planner" || bad "GL8: $(grep '^GL8 ' <<< "$PD")"
grep -qxF 'GLCAP 5 5 5 7 none true' <<< "$PD" \
    && ok "goal GL-CAP: a goal keeps the limit a person set through a bare start, a named one replaces it, a standing one only lowers it and LOKI_BUDGET_LIMIT=0 lifts it" || bad "GL-CAP: $(grep '^GLCAP ' <<< "$PD")"
grep -qxF 'GL9 0 true/one:proven+two_and_a_half:proven 1 | 0 true/one:proven+two_and_a_half:proven | 0 true/one:proven+two_and_a_half:proven a:done,b:held/withdrawn,c:held/withdrawn,d:done | 0' <<< "$PD" \
    && ok "goal GL9: a line changed while a round is planned is planned again before anything is built for the old words, and one changed during the closing check is shown on its new words before the goal is finished; the orders that still waited are taken back and do not hold the label; a start after LOKI_CONFIRM=1 answers the plan" || bad "GL9: $(grep '^GL9 ' <<< "$PD")"
grep -qxF 'GL11 none/none/path' <<< "$PD" && ok "goal GL11: a check on the merged tree sees no database address and no deploy sign-in of the person" || bad "GL11: $(grep '^GL11 ' <<< "$PD")"
grep -qxF 'GL10 0 dropped open true L1+L2+L3 1 dropped true | L1+L2 L1/L2 | `true`_in_gone_exits_127' <<< "$PD" \
    && ok "goal GL10: only the documented words change a line; a line taken back is open again, an order's own check can become a goal line or be let go; the record's ids win over labels in the goal's text; a recorded folder that is gone is a red check, not a crash" || bad "GL10: $(grep '^GL10 ' <<< "$PD")"
grep -qxF 'GL12 1|true|spend_at_most_$5.00+no_time_limit_set|true|false|true|true|false|1|0|2027-01-31' <<< "$PD" \
    && ok "goal GL12: the agreement names a disputed fact and its limits, the pull request lines carry no requester, and a line changed to its own words keeps its revision" || bad "GL12: $(grep '^GL12 ' <<< "$PD")"
# GL11 a person who leaves the plan prompt with Ctrl-C or Ctrl-D has not said yes: nothing is built, and the next start shows the plan again (a real terminal, the prompt the driver opens itself)
cat > "$T/plan_prompt.py" <<'GLPY'
import os, pty, select, sys, time
key = {"c": b"\x03", "d": b"\x04", "enter": b"\r"}[sys.argv[1]]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
buf, sent, agreed, end = b"", False, False, time.time() + 120
while time.time() < end:
    if not select.select([fd], [], [], 1)[0]:
        continue
    try:
        got = os.read(fd, 65536)
    except OSError:
        break
    if not got:
        break
    buf += got
    if not agreed and b"to approve this agreement" in buf:
        time.sleep(0.3)
        os.write(fd, b"\r")
        agreed = True
    if not sent and b"to build this plan" in buf:
        time.sleep(0.3)
        os.write(fd, key)
        sent = True
os.waitpid(pid, 0)
print("".join(l for l in buf.decode("utf-8", "replace").splitlines(True) if l.startswith("GL11 ")).strip() if sent else "no prompt")
GLPY
{ sed -n '1,/^const untouched = /p' "$T/pd.js"; sed -n '/^const pn = await/,/^const ORD = /p' "$T/pd.js"; cat <<'GLJS'
{ const R = repo("gl11-" + process.env.GL_KEY), goal = "Two\n\nAcceptance criteria:\n- one\n- two", run = withProof(mkRunner()); judged({});
  const plan = planner([{ product: pack5(["L1", "L2"]), technical: TECH, orders: [ORD("a", { lines: ["L1", "L2"] })] }, { complete: true, orders: [], account: "all" }]), inj = { plan, runner: run, landDeps: async () => [], verifyReceipt: vr, runTests: () => 1, reprove: mkReprove(), runCheck: async () => ({ exitCode: 0 }) };
  const rc = await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env }, inject: inj }), q = rec(R, goal), ran = run.calls.length, out = [];
  if (!q.complete) await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env }, inject: { ...inj, askPerson: async (t) => { out.push(t); return ""; } } });
  process.stdout.write("\nGL11 " + [process.env.GL_KEY, rc, ran, q.wanted, out.length, rec(R, goal).complete].join(" ") + "\n"); process.exit(0); }
GLJS
} > "$T/gl11.js"
mkdir -p "$T/gl11"
GL11="$(for k in c d enter; do (cd "$T/gl11" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE GIT_CONFIG_GLOBAL=/dev/null LOKI_JUDGE=off ROOT="$ROOT" PD_DIR="$T/gl11" GL_KEY="$k" python3 -I "$T/plan_prompt.py" "$k" bun --no-env-file --config=/dev/null "$T/gl11.js"); done)"
[ "$GL11" = "$(printf 'GL11 c 130 0 stopped 1 true\nGL11 d 130 0 stopped 1 true\nGL11 enter 0 1 stopped 0 true')" ] \
    && ok "goal GL11: Ctrl-C or Ctrl-D at the plan prompt stops the goal with nothing built, and the next start shows the plan again; Enter builds it" || bad "GL11: $GL11"
# RELEASE A rewrite of PD12: the intake-size and program questions are gone with the size judge (no model asks for a program; --program is the one way in).
grep -qxF 'PD12 {"size":"large","plan_or_skip":"plan","reason":"r","program":true} {"size":"normal","plan_or_skip":"skip","reason":"r"} {"size":"large","plan_or_skip":"plan","reason":"r","pieces":25} 9 8 3 9 false' <<< "$PD" \
    && ok "program PD12: judgedSizeOf keeps program only on a large answer and has no pieces ceiling; --parallel, LOKI_START_PARALLEL and limits.json max_runs are used as given; no automatic entry from a model exists (PROGRAM_AUTO_ENTRY is gone)" || bad "PD12: $(grep '^PD12 ' <<< "$PD")"
grep -qxF 'PD13 1 s1:FAILED,s2:NOT_PROVEN,s3:SKIPPED (waits on s1) false' <<< "$PD" \
    && ok "program PD13: the local parts of a split task are keyed by id; a FAILED part holds only the part that depends on it, an independent part still runs, and no program record is left under .loki/milestones" || bad "PD13: $(grep '^PD13 ' <<< "$PD")"
awk '/openProgramFor\(repoDir, task\)/{o=NR} /if \(program\) return \(await import\("\.\.\/plan\/driver\.ts"\)\)\.startProgram/{f=NR} /understandAtStart\(\{ runDir, repoDir, runId \}, task\)/{j=NR} END{exit !(o && f && j && o < f && f < j)}' "$ROOT/loki-ts/src/engine10/supervisor.ts" \
    && ! grep -q 'PROGRAM_AUTO_ENTRY\|intakeProgramAsk' "$ROOT/loki-ts/src/engine10/supervisor.ts" && grep -q '^_ROUTE_E10_FLAGS=".* --split .*--program ' "$ROOT/autonomy/route.sh" && grep -q 'bool("--program"' "$ROOT/loki-ts/src/cli/registry.ts" \
    && grep -qF 'openProgramFor(rd)' "$ROOT/loki-ts/src/engine10/supervisor.ts" && grep -qF 'if (!plan.ok && plan.blocked) {' "$ROOT/loki-ts/src/commands/issues_run.ts" \
    && grep -qF '(source === "issue" && !env[SPLIT_PART_ENV])' "$ROOT/loki-ts/src/engine10/stages/intake.ts" \
    && ok "program PD14: the supervisor continues (or with --fresh replaces) an open program for the same goal before any model call, enters the driver on --program before the --split understand call, no model asks for a program (no automatic entry), --program crosses the shell router and the registry, a bare start continues the open program, a blocked split planner is never run as one run, and a program part asks no separate already-done session" || bad "program PD14: supervisor, split or intake wiring wrong"

# #827 P4b: one program through the REAL engine on the e2e stub (bin/loki, the engine's own part runs, seal and receipts). A wrapper around the stub
# answers the intake judge (large, then program), writes the planner's wave files, and has the implement session of part <id> add part_<id>() to
# calc.ts (the stub then writes its proof script for the added function). Fleet lane 1: every part runs in its own managed worktree and lands on the
# program branch through the integrator; the person's checkout is never touched. PE1: a kill -9 of the whole program in the middle of part b, then the
# same start: the person's checkout is still clean on main, part b runs again in a new worktree and is recorded once, the closing check re-runs each
# proving part's kept proof on the final tree and the program reads VERIFIED. PE2: part b breaks part_a: the closing check reopens L1. PE3: --fresh
# after the kill sets the open program aside (record and branch) and a new program finishes. Every program starts with --program; PE1's second start
# has no flag (an open program continues by itself). PE4: the same large goal without --program takes the ordinary path, with one judge question.
pe_setup() { # pe_setup <name> <mode>: a repo with a local bare origin, the wave files and the wrapper; sets PE_R and PE_W
    PE_W="$T/pe-$1"; PE_R="$PE_W/repo"; mkdir -p "$PE_W/bin" "$PE_W/waves" "$PE_R"; cp -R "$FIX/repo/." "$PE_R/"
    git -C "$PE_R" init -q -b main; git -C "$PE_R" config user.name e2e; git -C "$PE_R" config user.email e2e@example.invalid; git -C "$PE_R" add -A; git -C "$PE_R" commit -q -m base
    git init -q --bare "$PE_W/origin.git"; git -C "$PE_R" remote add origin "$PE_W/origin.git"; git -C "$PE_R" push -q origin main
    printf '%s\n' '{"product":{"for_whom":"people who call calc.ts","parts":[{"name":"the two parts","must_do":["give part_a and part_b"],"lines":["L1","L2"]}]},"technical":{"structure":"two functions in calc.ts","interfaces":[],"data":"none","risks":[]},"orders":[{"id":"a","title":"add part a","acceptance":["calc.ts exports part_a"],"lines":["L1"],"depends_on":[],"hands_over":["part_a in calc.ts"],"files":["calc.ts"]},{"id":"b","title":"add part b","acceptance":["calc.ts exports part_b"],"lines":["L2"],"depends_on":["a"],"inputs":[{"from":"a","what":"part_a"}],"files":["calc.ts"]}]}' > "$PE_W/waves/wave-1.json"
    printf '%s\n' '{"complete":true,"orders":[],"account":"part a and part b are in calc.ts"}' > "$PE_W/waves/wave-2.json"
    { printf '#!/usr/bin/env bash\nSTUB="%s"; WAVES="%s"; P4_MODE="%s"; REPO="%s"\n' "$FIX/bin/claude" "$PE_W/waves" "$2" "$PE_R"; cat <<'PEW'
prompt=""; args=("$@"); i=0
while [ $i -lt ${#args[@]} ]; do [ "${args[$i]}" = "-p" ] && prompt="${args[$((i+1))]:-}"; i=$((i+1)); done
[ -z "$prompt" ] && [ ! -t 0 ] && { prompt="$(cat)"; exec 0<<<"$prompt"; }
case "$prompt" in
  "Question (understand)"*)
    echo "understand" >> "$WAVES/judge.log"
    r='{\"size\":\"large\",\"title\":\"calc parts\",\"acceptance\":[{\"line\":\"calc.ts exports part_a\",\"source\":\"stated\"},{\"line\":\"calc.ts exports part_b\",\"source\":\"stated\"}],\"assumptions\":[],\"contradictions\":[],\"questions\":[],\"not_here\":null}'
    echo "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"$r\",\"total_cost_usd\":0.001,\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}"; exit 0 ;;
  *"You are planning the next round of a goal"*)
    k="$(printf '%s\n' "$prompt" | sed -n 's/^This is round \([0-9]*\)\. .*/\1/p' | head -1)"
    out="$(printf '%s\n' "$prompt" | sed -n 's/^Write exactly one JSON object to the file \(.*\) and nothing else to that file, in one of these forms:$/\1/p' | head -1)"
    [ -n "$out" ] && [ -f "$WAVES/wave-$k.json" ] && cp "$WAVES/wave-$k.json" "$out"; echo "planner $k" >> "$WAVES/planner.log" ;;
  *"Loki 10 implement stage"*)
    id="$(printf '%s\n' "$prompt" | sed -n 's/.*Part \([A-Za-z0-9_-]*\): .*/\1/p' | head -1)"
    case "$id" in
      ""|close-*) ;;
      *) export E2E_STUB_MODE=nochange; fn="part_$(printf '%s' "$id" | tr -c 'A-Za-z0-9_\n' '_')"; grep -q "export function $fn(" calc.ts || printf '\nexport function %s(): number {\n  return 1;\n}\n' "$fn" >> calc.ts
         if [ "$id" = a ] && [ "$P4_MODE" = stop ]; then : > "$WAVES/sleeping"; sleep 120; fi
         if [ "$id" = b ] && [ "$P4_MODE" = break ]; then python3 -I -c 'import re; s=open("calc.ts").read(); open("calc.ts","w").write(re.sub(r"\n?export function part_a\(\)[^{]*\{.*?\n\}\n", "", s, flags=re.S))'; fi
         if [ "$id" = b ] && [ "$P4_MODE" = kill ] && [ ! -f "$WAVES/killed" ]; then : > "$WAVES/killed"
           dp="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1] + "/.loki/run.lock"))["pid"])' "$REPO")"; pg="$(python3 -I -c 'import os, sys; p = int(sys.argv[1]); sys.exit(2) if p <= 1 else print(os.getpgid(p))' "$dp")"
           # Only the fresh session recorded by this test may receive the interruption.
           case "$pg" in ""|0|1|*[!0-9]*) exit 2;; esac
           [ "$pg" = "$(cat "$WAVES/group")" ] || exit 2
           kill -9 -- "-$pg"; fi ;;
    esac ;;
esac
exec "$STUB" "$@"
PEW
    } > "$PE_W/bin/claude"; chmod +x "$PE_W/bin/claude"
}
PE_GOAL="Add part_a and part_b to calc.ts, one after the other"
pe_run() { # pe_run [extra loki args...]: the real bin/loki start of the goal in PE_R through the wrapper; sets OUT and RC
    OUT="$(cd "$PE_R" && env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_SPEED -u LOKI_MILESTONE -u LOKI_SPLIT_PART -u LOKI_NO_RESUME \
        LOKI_E10_INVOKER=cli LOKI_E10_THIN_WRAP=0 LOKI_CLAUDE_CLI="$PE_W/bin/claude" PATH="$PE_W/bin:$T/bin:$FIX/bin:$PATH" E2E_STUB_LOG="$PE_W/stub.log" E2E_STUB_MODE=done E2E_STUB_PROVER=all \
        LOKI_E10_NO_FETCH=1 LOKI_NONINTERACTIVE=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" ${TO[@]+"${TO[@]}"} python3 -I -c 'import os, sys
os.setsid()
with open(sys.argv[1], "w") as f: f.write(str(os.getpid()))
os.execvp("bash", sys.argv[2:])' "$PE_W/waves/group" bash "$ROOT/bin/loki" start "$PE_GOAL" "$@" 2>&1)"; RC=$?
}
pe_parts() { python3 -I -c 'import json, glob, sys
for p in sorted(glob.glob(sys.argv[1] + "/.loki/milestones/[0-9a-f]*.json")):
    r = json.load(open(p))
    if "waves" not in r or ".set-aside-" in p or ".close-" in p: continue
    print(",".join(x["id"] + "=" + x["state"] for w in r["waves"] for x in w["parts"].values()) + " " + ",".join(l["id"] + ":" + l["state"] for l in r["acceptance"]) + " complete=" + str(r["complete"]))' "$1"; }
# The stand-in does not put a price on planning. With a dollar limit it must stop before the first worker.
# Exercise the separate recovery paths with the ordinary default instead of inventing prices for that stand-in.
pe_setup unpriced none
PE_GOAL="Require a known planning cost for this calculator" E2E_STUB_USAGE= pe_run --program --max-cost 5
if [ "$RC" = 130 ] && grep -q 'planner did not report a complete cost' <<< "$OUT" && [ ! -e "$PE_W/waves/judge.log" ] \
   && [ -s "$PE_W/waves/planner.log" ] && ! grep -qE '^implement|^prover' "$PE_W/stub.log"; then
    ok "program PE0: a capped plan without a reported price runs no unmetered parent judge or worker"
else
    bad "program PE0: unpriced planner rc $RC"; printf '%s\n' "$OUT" | tail -4 | sed 's/^/    | /'
fi
pe_setup kill kill; PE_BASE="$(git -C "$PE_R" rev-parse main)"
pe_run --program; PE_RC1=$RC; PE_AFTER="$(git -C "$PE_R" symbolic-ref -q --short HEAD) $(git -C "$PE_R" status --porcelain --untracked-files=no | tr -d '\n')"
pe_run; PE_ACC="$(cat "$PE_R"/.loki/milestones/*.account.txt 2>/dev/null)"
printf '%s\n' "$OUT" | grep -E '^loki: program|^Outcome' | sed 's/^/    program e2e: /'
if [ "$PE_RC1" = 137 ] && [ "$PE_AFTER" = "main " ] && [ "$RC" = 0 ] && grep -q 'part b (attempt 2) starts on ' <<< "$OUT" && [ "$(git -C "$PE_R" symbolic-ref -q --short HEAD) $(git -C "$PE_R" status --porcelain --untracked-files=no | tr -d '\n')" = "main " ] \
    && grep -q ': continuing round 1 (b)$' <<< "$OUT" && grep -q '2 of 2 goal lines green' <<< "$OUT" && grep -q '^Outcome: *VERIFIED$' <<< "$OUT" \
    && [ "$(pe_parts "$PE_R")" = "a=done,b=done,close-2=done L1:proven,L2:proven complete=True" ] && [ "$(git -C "$PE_R" rev-parse main)" = "$PE_BASE" ] \
    && grep -q 'part b starts with a context pack (sha256 [0-9a-f]*: 1 hand-over, ' <<< "$OUT" && grep -q '^Ledger: 2 shown, 0 open, 0 dropped with agreement, of 2; the goal is finished$' <<< "$PE_ACC" && [ "$(python3 -I -c 'import json, glob, sys; print([json.load(open(f))["ledger"]["finished"] for f in glob.glob(sys.argv[1] + "/.loki/repos/**/work/program-89d8eb791e636145.json", recursive=True)])' "$HOME")" = "[True]" ] \
    && grep -q '^Old behaviour: no old behaviour to compare' <<< "$PE_ACC" && grep -q '^  L2 proven by b (.*/runs/e10-[^)]*) on tree [0-9a-f]\{12\}: ' <<< "$PE_ACC"; then
    ok "program PE1: a goal started with --program runs as rounds of real engine runs, each in its own worktree, landing on a program branch through the integrator (main and the person's checkout unchanged); after a kill -9 in the middle of part b a start of the same goal with no flag runs part b again once in a new worktree, re-runs each proving part's kept proof on the final tree and reads VERIFIED"
else
    bad "program PE1: first rc $PE_RC1 ($PE_AFTER), second rc $RC, parts $(pe_parts "$PE_R")"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'
fi
pe_setup break break; pe_run --program
if [ "$RC" = 130 ] && grep -q '1 of 2 goal lines green' <<< "$OUT" && [ "$(pe_parts "$PE_R")" = "a=done,b=done,close-2=held L1:open,L2:proven complete=False" ]; then
    ok "program PE2: part b removes part_a and still seals VERIFIED; the closing check re-runs part a's kept proof on the final tree, reopens L1, and the program stays open for the planner"
else
    bad "program PE2: rc $RC, parts $(pe_parts "$PE_R")"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'
fi
pe_setup fresh kill; pe_run --program; pe_run --fresh --program
if [ "$RC" = 0 ] && grep -q -- '--fresh: the open program for this goal was set aside as \.loki/milestones/[0-9a-f]*\.set-aside-[0-9TZ]*\.json, its branch kept as loki/prog-' <<< "$OUT" && grep -q '^Outcome: *VERIFIED$' <<< "$OUT" \
    && [ "$(pe_parts "$PE_R")" = "a=done,b=done,close-2=done L1:proven,L2:proven complete=True" ] && [ "$(git -C "$PE_R" branch --list 'loki/prog-*-set-aside-*' | grep -c .)" = 1 ]; then
    ok "program PE3: --fresh on a goal with an open program sets the record and its branch aside (kept, renamed) and a new program finishes VERIFIED"
else
    bad "program PE3: rc $RC, parts $(pe_parts "$PE_R")"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'
fi

pe_setup plain none; pe_run
if [ "$(cat "$PE_W/waves/judge.log" 2>/dev/null)" = "understand" ] && [ ! -e "$PE_R/.loki/milestones" ] && [ ! -e "$PE_W/waves/planner.log" ] \
    && grep -q '^Loki reads this as several separate pieces of work; it is building them as one\. Start it with --split to build them as ordered parts\.$' <<< "$OUT" && grep -q '^Outcome: ' <<< "$OUT" \
    && [ "$(git -C "$PE_R" for-each-ref --format='%(refname)' 'refs/heads/loki/prog-*' | grep -c .)" = 0 ]; then
    ok "program PE4: a goal the understand call reads as large, started without --program, takes the ordinary path: one understand call (no program question), no planner, no program record or branch, the split sentence and one run"
else
    bad "program PE4: rc $RC, judge '$(cat "$PE_W/waves/judge.log" 2>/dev/null | tr '\n' ' ')', milestones $([ -e "$PE_R/.loki/milestones" ] && echo yes || echo no)"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'
fi

# PE5: plain `loki stop` in a folder with a program whose part is mid-session: the record is marked stopped ("stopped by loki stop") before the signal,
# the driver stops its own live part run through the part's verified run.pid, and no part run is left alive.
pe_setup stop stop
( pe_run --program ) & PE_BG=$!
for _ in $(seq 1 150); do [ -f "$PE_W/waves/sleeping" ] && break; sleep 1; done
PE_LIVE="$(python3 -I -c 'import json, glob, sys
for p in glob.glob(sys.argv[1] + "/.loki/milestones/[0-9a-f]*.json"):
    r = json.load(open(p))
    if "waves" not in r: continue
    x = r["waves"][0]["parts"]["a"]
    print(json.load(open(x["worktree"] + "/.loki/runs/" + x["run_id"] + "/run.pid"))["pid"])' "$PE_R" 2>/dev/null)" # the part run's supervisor, read while it runs
PE_STOP="$(cd "$PE_R" && env -u LOKI_NO_RESUME PATH="$PE_W/bin:$T/bin:$FIX/bin:$PATH" bash "$ROOT/bin/loki" stop 2>&1)"; PE_STOP_RC=$?
wait "$PE_BG" 2>/dev/null
PE_PART="$(python3 -I -c 'import json, glob, sys
for p in glob.glob(sys.argv[1] + "/.loki/milestones/[0-9a-f]*.json"):
    r = json.load(open(p))
    if "waves" not in r: continue
    x = r["waves"][0]["parts"]["a"]
    print(r.get("wanted"), "|", r.get("stop_reason"), "|", x.get("worktree"), "|", x.get("run_id"))' "$PE_R")"
IFS='|' read -r PE_W1 PE_R1 PE_WT PE_RID <<< "$PE_PART"; PE_WT="$(printf '%s' "$PE_WT" | tr -d ' ')"; PE_RID="$(printf '%s' "$PE_RID" | tr -d ' ')"
PE_PID="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["pid"])' "$PE_WT/.loki/runs/$PE_RID/run.pid" 2>/dev/null)"
if [ -f "$PE_W/waves/sleeping" ] && [ "$PE_STOP_RC" = 0 ] && grep -q '^Program [0-9a-f]* marked stopped$' <<< "$PE_STOP" && [ "$(printf '%s' "$PE_W1" | tr -d ' ')" = stopped ] && [ "$(printf '%s' "$PE_R1" | sed 's/^ *//; s/ *$//')" = "stopped by loki stop" ] \
    && [ -n "$PE_LIVE" ] && ! kill -0 "$PE_LIVE" 2>/dev/null; then
    ok "program PE5: plain loki stop marks the open program stopped before it signals the driver, the driver stops its live part run through the part's run.pid, and no part run is left alive"
else
    bad "program PE5: stop rc $PE_STOP_RC ($PE_STOP), record '$PE_PART', part pid ${PE_LIVE:-none} alive $([ -n "$PE_LIVE" ] && kill -0 "$PE_LIVE" 2>/dev/null && echo yes || echo no)"
fi

# Fleet lane 5 (#828): program parts on Hub workers (startProgram remote). Source level: the Hub is the control plane app in process (queue on), origin
# is a local bare repository, the planner is a stub, and the worker is a stand-in that leases through the real `loki queue work` loop with a stub runner
# (no model, no engine run). git, the attempt and evidence refs, the integrator and the program record are real.
mkdir -p "$T/rp/home"
cat > "$T/rp.js" <<'RPJS'
const ROOT = process.env.ROOT, D = process.env.RP_DIR, f = [];
const ir = await import(ROOT + "/loki-ts/src/commands/issues_run.ts"), dr = await import(ROOT + "/loki-ts/src/plan/driver.ts"), rg = await import(ROOT + "/loki-ts/src/plan/record.ts"), ev = await import(ROOT + "/loki-ts/src/engine10/events.ts");
const { createApp } = await import(ROOT + "/packages/control-plane/src/server/app.ts");
const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: process.env }).trim(); // env named: bun 1.3 gives a child the environment bun started with, without the identity set below
const gok = (d, ...a) => { try { cp.execFileSync("git", ["-C", d, ...a], { stdio: "ignore" }); return true; } catch { return false; } };
let n = 0;
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const hub = () => { const dir = D + "/hub-" + (++n); fs.mkdirSync(dir + "/repo", { recursive: true }); const a = createApp({ dbPath: dir + "/control.db", repoDir: dir + "/repo", answerDir: dir + "/answers", loopbackOnly: true, queue: true });
  const fetchImpl = (u, init) => a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers ?? {}), host: "127.0.0.1" } }), LOOP);
  const call = async (method, p, body) => { const r = await fetchImpl("http://127.0.0.1:9" + p, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  return { a, fetchImpl, call }; };
const repo = (name) => { const R = D + "/" + name; fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid");
  fs.writeFileSync(R + "/README.md", "r\n"); g(R, "add", "README.md"); g(R, "commit", "-q", "-m", "base"); cp.execFileSync("git", ["init", "-q", "--bare", R + ".git"]); g(R, "remote", "add", "origin", R + ".git"); g(R, "push", "-q", "origin", "main"); return R; };
const S = (id, more = {}) => ({ id, title: "part " + id, acceptance: ["own check of " + id], depends_on: [], files: [id + ".txt"], ...more });
const mkPlan = (seq) => { const fn = async (o) => { fn.calls.push(o.program.wave); const x = seq.shift(); if (!x) throw new Error("the planner was asked once too often"); const y = typeof x === "function" ? x(o) : x; return { wave: o.program.wave, dropped: [], parent: {}, ...y }; }; fn.calls = []; fn.goal = seq[0]?.goal_lines; return fn; };
const W = (slices, more = {}) => ({ kind: "wave", orders: slices, ...more }), DONE = { kind: "complete", account: "done" };
const localRunner = async () => { throw new Error("a remote program ran a part on the driver's machine"); };
const vr = async () => ({ verdict: "VERIFIED", reasons: [] });
const reprove = async (tree, runDir) => { let rows = []; try { rows = JSON.parse(fs.readFileSync(runDir + "/receipt.json", "utf8")).issue_acceptance || []; } catch { return null; } const lines = {}; rows.forEach((r, i) => { lines[String(i + 1)] = { proved: 1, failed: 0 }; }); return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const go = (R, goal, plan, h, more = {}) => { const out = []; return dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, remote: more.remote ?? true, repos: more.repos, ...(more.cap ? { capUsd: more.cap } : {}),
  env: { ...process.env, HOME: D + "/home", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05", LOKI_E10_NO_PROGRESS_ROUNDS: "2", ...(more.env ?? {}) },
  inject: { plan, read: async (o) => ({ lines: plan.goal ?? [o.goal], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, runner: localRunner, out: (s) => out.push(s), verifyReceipt: more.vr ?? vr, reprove, runCheck: async () => ({ exitCode: 0 }), ...(h ? { hubFetch: h.fetchImpl } : {}) } }).then((rc) => ({ rc, out: out.join("") })); };
const rec = (R, goal) => rg.readProgram(R, goal).rec, part = (r, id) => rg.findPart(r, id);
const until = async (c, ms = 20000) => { const t = Date.now(); while (!(await c())) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 20)); } return true; };
const setWanted = (R, goal, w, why) => { const p = rg.programRecordPath(R, goal), j = JSON.parse(fs.readFileSync(p, "utf8")); j.wanted = w; j.stop_reason = why; fs.writeFileSync(p, JSON.stringify(j)); };
const items = async (h) => (await h.call("GET", "/v1/queue/items?limit=50")).body.items ?? [];

// RP1 no silent fallback: remote with no Hub answering, or no origin, refuses at start (exit 2), nothing enqueued, no part runs here, the record not running
{ const R = repo("rp1"), goal = "refused without a hub";
  const r1 = await go(R, goal, mkPlan([]), { fetchImpl: async () => { throw new Error("connect refused"); } });
  const R2 = D + "/rp1b"; fs.mkdirSync(R2); g(R2, "init", "-q", "-b", "main"); g(R2, "config", "user.name", "t"); g(R2, "config", "user.email", "t@example.invalid"); g(R2, "commit", "-q", "--allow-empty", "-m", "b");
  const h = hub(), r2 = await go(R2, goal, mkPlan([]), h);
  f.push("RP1 " + [r1.rc, /remote parts refused: no Hub work queue answers \(nothing answered at http:\/\/127\.0\.0\.1:9/.test(r1.out), rg.readProgram(R, goal)?.rec.wanted ?? "none", r2.rc, /this checkout has no origin remote/.test(r2.out), (await items(h)).length].join(" ")); h.a.close(); }

// RP2 a part becomes one Hub item: intent recorded first (attempt, key, branch, base, run id), the base pushed as the attempt branch, the item carries the
// part's issue file word for word; a restart (the program held while it waits, then started again) finds the item by its key and enqueues nothing twice
{ const R = repo("rp2"), goal = "enqueue once", h = hub(), key = rg.programKey(goal).slice(0, 16);
  const p1 = go(R, goal, mkPlan([W([S("a", { lines: ["L1"], hands_over: ["extra ".repeat(3000)] })], { goal_lines: ["a works"] })]), h);
  await until(async () => (await items(h)).length === 1); setWanted(R, goal, "held", "a person looks first"); const r1 = await p1;
  const q1 = rec(R, goal), a1 = part(q1, "a"), it = (await items(h))[0];
  setWanted(R, goal, "running", null);
  const p2 = go(R, goal, mkPlan([]), h); await new Promise((r) => setTimeout(r, 1500)); setWanted(R, goal, "held", "again"); const r2 = await p2, q2 = rec(R, goal), a2 = part(q2, "a");
  const all = await items(h);
  f.push("RP2-pack " + [!it.request.issue.order_context, /too large for the Hub/.test(r1.out), !it.request.issue.body.includes("extra ")].join(" "));
  f.push("RP2 " + [r1.rc, a1.state, a1.attempt, a1.remote.key === "part:" + key + ":a:a1", a1.remote.item === it.id, it.kind, it.state, it.ref === a1.remote.key, it.change_id === "program-" + key, it.request.run_id === a1.run_id, it.request.base_sha === a1.base_sha,
    /^- \[L1\] a works$/m.test(it.request.issue.body), g(R + ".git", "rev-parse", "refs/heads/loki/p-" + key + "/a/a1") === a1.base_sha,
    r2.rc, a2.attempt, a2.run_id === a1.run_id, all.length, /part a \(attempt 1\) is on the Hub as /.test(r2.out)].join(" ")); h.a.close(); }

// The stand-in worker: the real `loki queue work --once --any-repo` loop (lease, heartbeat, prepare, push, complete) with a stub runner that, in the managed
// worktree the worker cut from the attempt branch, writes <id>.txt, commits it, and seals a receipt whose rows are the tagged lines of the issue file.
const queueCmd = await import(ROOT + "/loki-ts/src/commands/queue.ts");
Object.assign(process.env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "w", GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: "w@example.invalid" }); // the worker's clone has no identity of its own
const partRunner = (beh = {}) => { const fn = async (task, o) => {
  const issue = JSON.parse(fs.readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)[1], runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd;
  const tagged = issue.body.split("\n").filter((l) => /^- \[L\d+\] /.test(l)).map((l) => l.slice(2)), b = beh[id] ?? {};
  fn.calls.push({ id, cwd, runId, env: o.env, task, issue });
  if (b.wait) { await new Promise((r) => { const t = setTimeout(r, b.wait); o.signal?.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); }); if (o.signal?.aborted) return { rc: 143, output: "", runId }; }
  const dir = cwd + "/.loki/runs/" + runId; fs.mkdirSync(dir, { recursive: true });
  const log = new ev.EventLog(dir + "/events.jsonl", runId); log.append("run.completed", null, { verdict: "VERIFIED" });
  fs.writeFileSync(cwd + "/" + id + ".txt", id + "\n"); g(cwd, "add", id + ".txt"); g(cwd, "commit", "-q", "-m", "part " + id);
  fs.writeFileSync(dir + "/receipt.json", JSON.stringify({ verdict: b.verdict ?? "VERIFIED", head_sha: g(cwd, "rev-parse", "HEAD"), checks: [], proof: JSON.parse(process.env.SHOWN_PROOF), issue_acceptance: tagged.map((l) => ({ line: l, status: "met" })) })); fs.writeFileSync(dir + "/loki-proof.sh", "true\n");
  return { rc: 0, output: "", verdict: b.verdict ?? "VERIFIED", costUsd: 0.25, runId };
}; fn.calls = []; return fn; };
const work = (h, runner, more = {}) => { const errs = []; return queueCmd.runQueue(["work", "--once", "--any-repo", "--no-pr"], { lokiDir: D + "/wk/.loki", governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: (s) => errs.push(s), runner,
  control: { env: { ...process.env, HOME: D + "/home", LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05", ...(more.env ?? {}) }, fetchImpl: h.fetchImpl, cwd: D + "/wk", owner: more.owner ?? "worker-1", sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))) } }).then((rc) => ({ rc, err: errs.join("") })); };
fs.mkdirSync(D + "/wk", { recursive: true });

// RP3 a worker runs a part and the driver lands it: the worker leases the part item, cuts a worktree from the attempt branch, runs it with the driver's part
// env (change id, preset run id, the issue file), pushes the work and an evidence commit holding only the run folder (both by compare-and-swap), reports its
// stage on the heartbeat and completes with a summary. The driver fetches both, reads the receipt from the evidence (not the message), lands the work through
// the one integrator and re-proves L1 on the merged tree; the program closes VERIFIED. The driver ran no part itself.
{ const R = repo("rp3"), goal = "one remote part", h = hub(), key = rg.programKey(goal).slice(0, 16), run = partRunner();
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"], hands_over: ["context only"] })], { goal_lines: ["a works"] }), DONE]), h);
  await until(async () => (await items(h)).some((i) => i.state === "queued")); const w = await work(h, run), r = await pd, q = rec(R, goal), a = part(q, "a"), it = (await items(h))[0];
  const ev1 = g(R + ".git", "rev-parse", "refs/loki/evidence/p-" + key + "/a/a1"), br = g(R + ".git", "rev-parse", "refs/heads/loki/p-" + key + "/a/a1");
  const evFiles = g(R + ".git", "ls-tree", "-r", "--name-only", ev1).split("\n"), c = run.calls[0] ?? { env: {} };
  const advisory = it.request.issue.order_context ?? "";
  const bad = await h.call("POST", "/v1/queue/items", { kind: "part", ref: it.ref, dedupe_key: it.ref, repo: it.repo, request: { ...it.request, issue: { ...it.request.issue, order_context: advisory.replace("order=\"a\"", "order=\"b\"") } } });
  f.push("RP3-pack " + [advisory.includes("context only") && advisory.includes(a.pack.sha256), !it.request.issue.body.includes("context only"), c.issue?.order_context === advisory, !JSON.stringify(c.issue).includes("refused"), bad.status].join(" "));
  f.push("RP3 " + [w.rc, r.rc, run.calls.length, c.env.LOKI_CHANGE_ID === "program-" + key, c.env.LOKI_E10_PRESET_RUN_ID === a.run_id, c.env.LOKI_SPLIT_PART, c.cwd.startsWith(D + "/wk") || c.cwd.includes("/worktrees/"), g(R + ".git", "rev-parse", ev1 + "^") === br, evFiles.every((x) => x.startsWith(".loki/runs/" + a.run_id + "/")), evFiles.length,
    it.state, it.result.head === br, a.state, a.result?.head_sha === br, a.merge?.state, gok(R, "cat-file", "-e", "refs/heads/loki/prog-" + key + ":a.txt"), q.acceptance.map((l) => l.id + ":" + l.state + ":" + (l.proven_on ? "tree" : "none")).join(","), a.result?.receipt?.includes("/remote/" + a.run_id + "/"),
    /^Outcome: +VERIFIED$/m.test(r.out), g(R, "symbolic-ref", "--short", "HEAD"), h.a.db.$client.query("select result from actions where kind = 'queue.stage' and target = ? order by id").all(it.id).map((x) => x.result).join("+")].join(" "));
  if (a.merge?.state !== "merged") f.push("RP3-why " + JSON.stringify({ state: a.state, history: a.history, stop: q.stop_reason, worker: w.err.slice(-600), driver: r.out.slice(-1500) })); h.a.close(); }

// RP4 a stale lease changes nothing: a zombie holder leases the part, its lease expires, and a live worker runs and completes it. The zombie's completion
// (with a fabricated head) is refused 409 and its push, compared against the base it fetched, is "lost"; the driver lands the live worker's head.
{ const R = repo("rp4"), goal = "a zombie holder", h = hub(), key = rg.programKey(goal).slice(0, 16), gi = await import(ROOT + "/loki-ts/src/util/group_integrate.ts");
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] }), DONE]), h);
  await until(async () => (await items(h)).some((i) => i.state === "queued"));
  const z = await h.call("POST", "/v1/queue/lease", { owner: "zombie", kinds: ["part"], lease_seconds: 1 }); await new Promise((r) => setTimeout(r, 1300));
  const w = await work(h, partRunner()), r = await pd, q = rec(R, goal), a = part(q, "a"), names = gi.attemptNames(key, "a", 1);
  const fake = g(R, "commit-tree", g(R, "rev-parse", "HEAD^{tree}"), "-p", a.base_sha, "-m", "zombie work");
  const zc = await h.call("POST", "/v1/queue/items/" + z.body.item.id + "/complete", { lease_token: z.body.lease_token, result: { verdict: "VERIFIED", head: fake } });
  const zp = await gi.pushAttemptResult(R, R + ".git", names, a.base_sha, fake, fake);
  const it = (await items(h))[0], br = g(R + ".git", "rev-parse", "refs/heads/" + names.branch);
  f.push("RP4 " + [!!z.body.lease_token, w.rc, r.rc, zc.status, zc.body.code, zp.ok, zp.lost, it.attempts, it.losses, it.result.head === br, br !== fake, a.state, a.result.head_sha === br, gok(R, "merge-base", "--is-ancestor", br, "refs/heads/loki/prog-" + key)].join(" ")); h.a.close(); }

// RP5 the driver trusts nothing in the completion for the label: a receipt that does not verify (here TAMPERED) is held with the reason, never merged,
// although the worker's completion said VERIFIED.
{ const R = repo("rp5"), goal = "a receipt that does not verify", h = hub(), key = rg.programKey(goal).slice(0, 16);
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] }), DONE, DONE, DONE]), h, { vr: async () => ({ verdict: "TAMPERED", reasons: ["receipt_sha256 mismatch"] }) });
  await until(async () => (await items(h)).some((i) => i.state === "queued")); const w = await work(h, partRunner()), r = await pd, q = rec(R, goal), a = part(q, "a"), it = (await items(h))[0];
  f.push("RP5 " + [w.rc, it.result.verdict, a.state, a.result.verdict, gok(R, "cat-file", "-e", "refs/heads/loki/prog-" + key + ":a.txt"), q.acceptance.find((l) => l.id === "L1").state].join(" ")); h.a.close(); }

// RP6 the Hub halt stops new parts being sent: a halted Hub gets no item (the part keeps its recorded attempt and waits); after the halt is lifted the same
// attempt is enqueued once
{ const R = repo("rp6"), goal = "a halted hub", h = hub();
  await h.call("POST", "/v1/queue/settings", { halt: true, reason: "maintenance" });
  const r1 = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]), h), q1 = rec(R, goal), n1 = (await items(h)).length;
  await h.call("POST", "/v1/queue/settings", { halt: false });
  const p2 = go(R, goal, mkPlan([]), h); await until(async () => (await items(h)).length > 0); setWanted(R, goal, "held", "done looking"); const r2 = await p2, q2 = rec(R, goal);
  f.push("RP6 " + [r1.rc, n1, part(q1, "a").state, part(q1, "a").attempt, /the Hub is halted \(maintenance\), so no part is sent to it/.test(r1.out), q1.wanted, r2.rc, (await items(h)).length, part(q2, "a").attempt].join(" ")); h.a.close(); }

// RP7 a stop cancels the outstanding item and the worker stops: the program is stopped while a worker runs its part; the driver cancels the Hub item, the
// worker's next heartbeat is refused (409), its run is stopped, and it never pushes or completes (the attempt branch stays at its base, no evidence)
// 13.1.0 (#955, #958): a cancelled item keeps who stopped it, and from where, as its result (queue.ts cancel); a worker that completed would have left a verdict there.
{ const R = repo("rp7"), goal = "stopped while remote", h = hub(), key = rg.programKey(goal).slice(0, 16), run = partRunner({ a: { wait: 60000 } });
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]), h);
  await until(async () => (await items(h)).some((i) => i.state === "queued")); const wp = work(h, run, { env: { LOKI_QUEUE_LEASE_SEC: "10" } });
  await until(async () => run.calls.length > 0); setWanted(R, goal, "stopped", "stopped by loki control stop --all");
  const r = await pd, w = await wp, q = rec(R, goal), a = part(q, "a"), it = (await items(h))[0];
  f.push("RP7 " + [r.rc, q.wanted, it.state, /its Hub item q-[0-9a-f-]+ was cancelled \(its worker stops at its next heartbeat\)/.test(r.out) && /the worker that held its cancelled item q-[0-9a-f-]+ may run until/.test(r.out), /the lease on .* was lost/.test(w.err), g(R + ".git", "rev-parse", "refs/heads/loki/p-" + key + "/a/a1") === a.base_sha,
    gok(R + ".git", "rev-parse", "--verify", "-q", "refs/loki/evidence/p-" + key + "/a/a1"), typeof it.result?.by === "string" && it.result.by !== "" && it.result.from === "hub" && !("verdict" in it.result)].join(" ")); h.a.close(); }

// RP8 a usage limit on the worker is not a failed part: the worker sees its run waiting on the provider, stops it and hands the item back as a non-counting
// event with the reset time; no worker leases it before then, and the driver keeps waiting with nothing counted
{ const R = repo("rp8"), goal = "a usage limit on the worker", h = hub(), resets = new Date(Date.now() + 3600_000).toISOString();
  const run = partRunner({ a: { wait: 60000 } }), usage = async (task, o) => { const dir = o.cwd + "/.loki/runs/" + o.env.LOKI_E10_PRESET_RUN_ID; fs.mkdirSync(dir, { recursive: true }); new ev.EventLog(dir + "/events.jsonl", o.env.LOKI_E10_PRESET_RUN_ID).append("session.waiting", "implement", { reason: "usage_limit", resets_at: resets }); return run(task, o); }; usage.calls = run.calls;
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]), h);
  await until(async () => (await items(h)).some((i) => i.state === "queued")); const w = await work(h, usage, { env: { LOKI_QUEUE_LEASE_SEC: "10" } });
  const it = (await items(h))[0], again = await h.call("POST", "/v1/queue/lease", { owner: "other", kinds: ["part"] });
  setWanted(R, goal, "held", "a person looks"); const r = await pd, q = rec(R, goal);
  f.push("RP8 " + [w.rc, it.state, it.attempts, it.lease_expires_at === resets, again.body.item === null, /handed back to the queue until .*, not counted as an attempt/.test(w.err), r.rc, part(q, "a").state, part(q, "a").attempt].join(" ")); h.a.close(); }

// RP9 runner keys: each stand-in worker signs its receipts with its own Ed25519 key and reports that key to the Hub, where it is only a claim; the owner
// trusts worker A's key. A's part lands (the key that vouched is kept on the part); B's part is held with the plain reason naming its runner, and the
// program waits for a person. After the owner trusts B's key, the next start lands B's attempt without running it again. A report never makes a key
// trusted (the same kid keeps its state, a new kid is a claim again), and a revocation does not rewrite what already landed. The verifier is a stand-in
// that runs the real signature check (verify_cmd.ts checkAttestation) with the registered keys the driver passes; RP9a checks that check directly.
{ const vc = await import(ROOT + "/loki-ts/src/engine10/verify_cmd.ts"), { kidOf } = await import(ROOT + "/loki-ts/src/util/receipt_signer.ts"), crypto = require("node:crypto");
  const mk = () => { const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519"); return { priv: privateKey, pub: publicKey, kid: kidOf(publicKey), jwk: { kty: "OKP", crv: "Ed25519", x: publicKey.export({ format: "jwk" }).x } }; };
  const jwt = (k, h) => { const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url"), hp = b({ alg: "EdDSA", kid: k.kid }) + "." + b({ receipt_sha256: h }); return hp + "." + crypto.sign(null, Buffer.from(hp), k.priv).toString("base64url"); };
  const A = mk(), B = mk(), X = mk(), t = jwt(X, "h1");
  const rp9a = [vc.checkAttestation(t, "h1", undefined, new Map([[X.kid, X.pub]])).status, vc.checkAttestation(t, "h1", undefined, new Set([X.kid])).status, vc.checkAttestation(t, "h1", undefined, new Map([[A.kid, A.pub]])).status, vc.checkAttestation(t, "h2", undefined, new Map([[X.kid, X.pub]])).status];
  f.push("RP9a " + rp9a.join(" "));
  const signing = (k) => { const run = partRunner(); const fn = async (task, o) => { const r = await run(task, o), p = o.cwd + "/.loki/runs/" + o.env.LOKI_E10_PRESET_RUN_ID + "/receipt.json", j = JSON.parse(fs.readFileSync(p, "utf8")); j.receipt_sha256 = "h-" + o.env.LOKI_E10_PRESET_RUN_ID; j.verification = { jwt: jwt(k, j.receipt_sha256) }; fs.writeFileSync(p, JSON.stringify(j)); return r; }; fn.calls = run.calls; return fn; };
  const vr9 = async (p, deps) => { const j = JSON.parse(fs.readFileSync(p, "utf8")), o = vc.checkAttestation(j.verification.jwt, j.receipt_sha256, undefined, deps?.trustedKids); return o.status === "verified" ? { verdict: "VERIFIED", reasons: [] } : { verdict: o.status === "tampered" ? "TAMPERED" : "UNCHECKED", reasons: [o.reason] }; };
  const R = repo("rp9"), goal = "two workers, one trusted", h = hub(), idA = "rn_aaaaaaaaaaaaaaaaaaaa.queue", idB = "rn_bbbbbbbbbbbbbbbbbbbb.queue";
  const say = (id, name, k) => h.call("POST", "/v1/runners/report", { runner: { id, name, kind: "queue", version: "1.0.0", capacity: 1, holding: 0, key: { kid: k.kid, jwk: k.jwk } } });
  await say(idA, "worker-a", A); await say(idB, "worker-b", B);
  const forged = (await h.call("POST", "/v1/runners/report", { runner: { id: idB, name: "worker-b", kind: "queue", version: "1.0.0", key: { kid: A.kid, jwk: B.jwk } } })).status;
  const trustA = (await h.call("POST", "/v1/runners/" + idA + "/key", { kid: A.kid, state: "trusted" })).status; await say(idA, "worker-a", A);
  const keys0 = (await h.call("GET", "/v1/runners/keys")).body.keys.map((k) => k.name + ":" + k.state).join(",");
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"] })], { goal_lines: ["a works", "b works"] }), DONE]), h, { vr: vr9, env: { LOKI_EPIC_PARALLEL: "1" } });
  await until(async () => (await items(h)).some((i) => i.state === "queued")); const wA = await work(h, signing(A), { owner: "wA", env: { LOKI_RUNNER_NAME: "queue-fixture" } });
  await until(async () => (await items(h)).filter((i) => i.state === "queued").length === 1, 30000); const wB = await work(h, signing(B), { owner: "wB", env: { LOKI_RUNNER_NAME: "queue-fixture" } });
  const r1 = await pd, q1 = rec(R, goal), a1 = part(q1, "a"), b1 = part(q1, "b");
  const trustB = (await h.call("POST", "/v1/runners/" + idB + "/key", { kid: B.kid, state: "trusted" })).status, before = (await items(h)).length;
  const r2 = await go(R, goal, mkPlan([DONE]), h, { vr: vr9, env: { LOKI_EPIC_PARALLEL: "1" } }), q2 = rec(R, goal), b2 = part(q2, "b");
  await h.call("POST", "/v1/runners/" + idA + "/key", { kid: A.kid, state: "revoked" }); const C = mk(); await say(idA, "worker-a", C);
  // The actual queue loop can send its own heartbeat during a slow stand-in run.
  // It has no grant. Keep an unexpected name or elevated state visible to this assertion.
  const keys1 = (await h.call("GET", "/v1/runners/keys")).body.keys
    .filter((k) => !(k.name === "queue-fixture" && k.state === "claimed")).map((k) => k.name + ":" + k.state).join(",");
  f.push("RP9 " + [forged, trustA, keys0, wA.rc, wB.rc, a1.state, a1.signed_by?.kid === A.kid, a1.signed_by?.runner === idA, r1.rc, q1.wanted, b1.state,
    b1.note.includes("signed by a key that is not registered (kid " + B.kid + "; runner worker-b (" + idB + "), its key claimed on the Hub)"),
    trustB, r2.rc, b2.state, b2.signed_by?.kid === B.kid, (await items(h)).length === before, /^Outcome: +VERIFIED$/m.test(r2.out), rec(R, goal) && part(rec(R, goal), "a").signed_by?.kid === A.kid, keys1].join(" ")); h.a.close(); }

// RP10 a person trusts a key without curl: `loki control runners keys` lists runner, key id and state; trust and revoke need the reported kid; a wrong
// kid is refused (exit 1) and bad usage exits 2. The held-program line names this exact command.
{ const ctl = await import(ROOT + "/loki-ts/src/commands/control.ts"), ident = await import(ROOT + "/loki-ts/src/util/safe_types.ts"), { kidOf } = await import(ROOT + "/loki-ts/src/util/receipt_signer.ts"), crypto = require("node:crypto"), h = hub();
  const { publicKey } = crypto.generateKeyPairSync("ed25519"), kid = kidOf(publicKey), id = "rn_cccccccccccccccccccc.queue";
  await h.call("POST", "/v1/runners/report", { runner: { id, name: "worker-c", kind: "queue", version: "1.0.0", capacity: 1, holding: 0, key: { kid, jwk: { kty: "OKP", crv: "Ed25519", x: publicKey.export({ format: "jwk" }).x } } } });
  const run = async (args, more = {}) => { const o = [], e = []; const rc = await ctl.runnersCmd(args, { LOKI_CONTROL_URL: "http://127.0.0.1:9", ...more }, h.fetchImpl, (s) => o.push(s), (s) => e.push(s)); return { rc, out: o.join(""), err: e.join("") }; };
  const k1 = await run(["keys"]), bad = await run(["trust", id, "not-the-kid"]), ag = await run(["trust", id, kid], { LOKI_AGENT_ROLE: ident.AGENT_ROLES[0] }), kA = await run(["keys"]), t = await run(["trust", id, kid]), k2 = await run(["keys"]), v = await run(["revoke", id, kid]), u = await run(["trust", id]);
  f.push("RP10 " + [k1.rc, k1.out === id + "  worker-c  " + kid + "  claimed (" + (k1.out.match(/\((.*)\)/) || [])[1] + ")\n", bad.rc, /HTTP 409: this runner now reports kid/.test(bad.err), t.rc, / is trusted;/.test(t.out), / trusted \(/.test(k2.out), v.rc, / is revoked;/.test(v.out), u.rc,
    fs.readFileSync(ROOT + "/loki-ts/src/plan/driver.ts", "utf8").includes("Trust it with: loki control runners trust ${who?.id"),
    / --hub /.test(fs.readFileSync(ROOT + "/autonomy/route.sh", "utf8").split("\n").find((l) => l.startsWith("_ROUTE_E10_FLAGS=")) ?? ""), fs.readFileSync(ROOT + "/loki-ts/src/cli/registry.ts", "utf8").includes('bool("--hub", "Experimental.'),
    fs.readFileSync(ROOT + "/loki-ts/src/engine10/supervisor.ts", "utf8").includes('else if (a === "--hub") remote = true;'), ag.rc === 1 && ag.err.startsWith("only a person") && kA.out === k1.out].join(" ")); h.a.close(); }

// RP11 PUSH-SCAN: a tip with a secret-like line waits and names the push by hand; once the attempt branch is on origin the next start sends the part
{ const R = repo("rp11"), goal = "reviewed by hand", h = hub(), key = rg.programKey(goal).slice(0, 16), B = "refs/heads/loki/p-" + key + "/a/a1", plan = mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]);
  g(R, "checkout", "-q", "-b", "work"); fs.writeFileSync(R + "/conf.txt", "ghp" + "_" + "aB3d".repeat(9) + "\n"); g(R, "add", "conf.txt"); g(R, "commit", "-q", "-m", "local"); const at = g(R, "rev-parse", "HEAD"); g(R, "checkout", "-q", "main");
  const p0 = async (o) => { g(R, "update-ref", "refs/heads/loki/prog-" + key, at); return plan(o); }; // the program branch is ahead of main, as after a part that ran on this machine
  const r1 = await go(R, goal, p0, h), n1 = (await items(h)).length, cmd = /push by hand: git push origin ([0-9a-f]{40}):(\S+?); then run loki start to continue/.exec(r1.out);
  if (cmd) g(R, "push", "-q", "origin", cmd[1] + ":" + cmd[2]);
  const p2 = go(R, goal, mkPlan([]), h); await until(async () => (await items(h)).length > 0); setWanted(R, goal, "held", "done looking"); await p2;
  f.push("RP11 " + [n1, /matched a secret at conf\.txt:1/.test(r1.out), cmd?.[2] === B, (await items(h)).length, part(rec(R, goal), "a").attempt, g(R + ".git", "rev-parse", B) === at].join(" ")); h.a.close(); }

// RP12 a line the person changed while the attempt ran on a worker is not shown by that attempt: it lands, and the line stays open on its new words. The words and
// the pack the worker got stay in the record when the driver takes the attempt up again
{ const R = repo("rp12"), goal = "changed under way", h = hub(), run = partRunner(), aj = await import(ROOT + "/loki-ts/src/features/blocked_answer.ts"); let open = null;
  const p1 = go(R, goal, mkPlan([W([S("a", { lines: ["L1", "L2"] })], { goal_lines: ["a works", "b works"] })]), h); await until(async () => (await items(h)).some((i) => i.state === "queued") && part(rec(R, goal), "a").remote.item); setWanted(R, goal, "held", "a person looks first"); await p1;
  const pack = part(rec(R, goal), "a").pack.sha256; await aj.recordProgramAnswer(R, "change L2: b works twice", "loki answer"); await work(h, run);
  const r = await go(R, goal, mkPlan([(o) => { open = o.program.open.join("+"); return { kind: "not_now", cause: "usage_limit", line: "x", resets: null }; }]), h), q = rec(R, goal), a = part(q, "a");
  f.push("RP12 " + [a.state, a.attempt, q.acceptance.filter((l) => !l.part).map((l) => l.id + ":" + l.state).join(), open, /built for other words of L2/.test(r.out), a.pack.sha256 === pack].join(" ")); h.a.close(); }

// RP13 the goal's cost limit holds for parts on runners: the item carries what is left, the worker runs under it, what the run cost is counted once, and with
// nothing left the next part is not sent. Red when chargeRemote, the budget of the item, the check before a send, or the limit in preparePart is removed
{ const R = repo("rp13"), goal = "a limit that holds", h = hub(), run = partRunner();
  const pd = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"] })], { goal_lines: ["a works", "b works"] })]), h, { cap: 0.2 });
  await until(async () => (await items(h)).some((i) => i.state === "queued")); await work(h, run); await pd; const q = rec(R, goal), all = await items(h);
  f.push("RP13 " + [all.length, all[0].request.budget, run.calls[0].env.LOKI_BUDGET_LIMIT, part(q, "a").state, part(q, "b").state, q.wanted].join(" ")); h.a.close(); }

// RP14 one goal stays with one Hub: a start from a Hub's page uses that Hub, whatever other Hub this computer names, and a part already sent is never sent to a
// second Hub. Red when remoteSetup drops LOKI_CONTROL_HUB_URL or the check of where the part was sent
{ const R = repo("rp14"), goal = "one hub only", h = hub(), env = { LOKI_CONTROL_URL: "http://10.9.9.9:1", LOKI_CONTROL_HUB_URL: "http://127.0.0.1:9" };
  const p1 = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]), h, { env }); await until(async () => (await items(h)).length === 1 && part(rec(R, goal), "a").remote.item); setWanted(R, goal, "held", "a person looks first"); await p1;
  const at = rec(R, goal).remote.hub, file = rg.programRecordPath(R, goal), j = JSON.parse(fs.readFileSync(file, "utf8")); j.remote.hub = "https://hub.example.invalid"; fs.writeFileSync(file, JSON.stringify(j));
  const r = await go(R, goal, mkPlan([]), h, { env });
  f.push("RP14 " + [at, r.rc, /part a went to the Hub at https:\/\/hub\.example\.invalid/.test(r.out), (await items(h)).length].join(" ")); h.a.close(); }

// RP15 a Hub must prepare a part in its own repository. Distinct commits
// and two local bare origins distinguish it from a home-repo fallback.
{ const R = repo("rp15"), other = repo("orders"), goal = "route the orders part", h = hub();
  g(other, "commit", "-q", "--allow-empty", "-m", "orders only");
  g(other, "push", "-q", "origin", "main");
  const base = g(other, "rev-parse", "HEAD"), ref = "refs/heads/loki/p-" + rg.programKey(goal).slice(0, 16) + "/a/a1";
  let ended = false;
  const pending = go(R, goal, mkPlan([W([S("a", { repo: "orders", lines: ["L1"] })], { goal_lines: ["a works"] })]), h, { repos: [other] })
    .finally(() => { ended = true; });
  await until(async () => ended || ((await items(h)).length > 0 && part(rec(R, goal), "a")?.remote?.item));
  if (!ended) setWanted(R, goal, "held", "inspect repository routing");
  const result = await pending, all = await items(h), q = rec(R, goal), a = part(q, "a");
  const checks = [result.rc === 130, q.repos?.orders?.path === other, a?.repo === "orders", a?.base_sha === base,
    all.length === 1 && all[0].request.base_sha === base && all[0].id === a?.remote?.item,
    gok(other + ".git", "show-ref", "--verify", ref) && g(other + ".git", "rev-parse", ref) === base,
    !gok(R + ".git", "show-ref", "--verify", ref)];
  f.push("RP15 " + checks.join(" ")); h.a.close(); }

// D11 to D14: finishing a stop that a driver recorded and did not live to carry out.
const pidu = await import(ROOT + "/loki-ts/src/util/run_pid.ts");
const resume = (R, goal, h, explicit, fetchImpl, more = {}) => { const out = []; return dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit, remote: more.remote ?? true,
  env: { ...process.env, HOME: D + "/home", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_POLL_SEC: "0.05" },
  inject: { plan: more.plan ?? mkPlan([]), read: async (o) => ({ lines: [o.goal], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, runner: more.runner ?? localRunner, out: (s) => out.push(s), verifyReceipt: vr, reprove, runCheck: async () => ({ exitCode: 0 }), hubFetch: fetchImpl ?? h.fetchImpl } }).then((rc) => ({ rc, out: out.join("") })); };
// a driver that sent part a, then died right after it wrote "stopped"
const died = async (name, goal, after) => { const R = repo(name), h = hub();
  const first = go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] })]), h);
  await until(async () => (await items(h)).length === 1); setWanted(R, goal, "held", "the driver goes away"); await first;
  if (after) await after(R, h);
  setWanted(R, goal, "stopped", "stopped by the test"); return { R, h }; };
const lease = (h) => h.call("POST", "/v1/queue/lease", { owner: "gone", kinds: ["part"], lease_seconds: 60 });
const answer = (status, code) => new Response(JSON.stringify({ code }), { status, headers: { "content-type": "application/json" } });
const through = (h, pick) => { const posts = []; const fetchImpl = async (u, init) => { const where = new URL(u).pathname, how = init?.method ?? "GET"; if (how === "POST") posts.push(where); return pick(how, where) ?? h.fetchImpl(u, init); }; return { fetchImpl, posts }; };
const cancels = (posts) => posts.filter((x) => x.endsWith("/cancel")).length;

try { const goal = "stop left a leased part", { R, h } = await died("d11", goal, (_R, h) => lease(h));
  const w = through(h, () => null), plain = await resume(R, goal, h, false, w.fetchImpl), may = (await items(h))[0].worker_may_run;
  const early = await resume(R, goal, h, true, w.fetchImpl), sent = (await items(h)).length;
  h.a.db.$client.query("update queue_items set lease_expires_at = ? where state = 'cancelled'").run(new Date(Date.now() - 1000).toISOString());
  const later = resume(R, goal, h, true, w.fetchImpl); await until(async () => (await items(h)).length === 2); setWanted(R, goal, "held", "seen"); await later;
  const x = part(rec(R, goal), "a");
  f.push("D11 " + [plain.rc, cancels(w.posts), may === true, early.rc !== 0, /may run until/.test(early.out), sent, x.attempt, (await items(h)).length, !/attempt 1 failed/.test(JSON.stringify(x))].join(" ")); h.a.close();
} catch (e) { f.push("D11 threw " + String(e?.message ?? e).split("\n")[0]); }

// D12 the run of a local part is slow to end (this leg takes about a minute: the driver waits that long for what it signalled)
try { const goal = "stop left a local run", { R, h } = await died("d12", goal), tree = D + "/d12-tree", runId = part(rec(R, goal), "a").run_id, dir = tree + "/.loki/runs/" + runId;
  fs.mkdirSync(dir, { recursive: true });
  const file = rg.programRecordPath(R, goal), j = JSON.parse(fs.readFileSync(file, "utf8")); delete j.remote; for (const wave of j.waves) if (wave.parts.a) { delete wave.parts.a.remote; wave.parts.a.worktree = tree; } fs.writeFileSync(file, JSON.stringify(j));
  const child = cp.spawn("sh", ["-c", "trap '' TERM; exec sleep 600"], { stdio: "ignore" }), ended = new Promise((r) => child.once("exit", r));
  await new Promise((r) => setTimeout(r, 200)); pidu.writeRunPid(dir, runId, child.pid, ["sleep", "600"]);
  let live, gone;
  try { live = await resume(R, goal, h, true); } finally { child.kill("SIGKILL"); await ended; }
  fs.writeFileSync(pidu.runPidPath(dir), "not a record\n"); const unread = await resume(R, goal, h, true);
  fs.rmSync(pidu.runPidPath(dir)); setWanted(R, goal, "stopped", "stopped by the test");
  const on = resume(R, goal, h, true, undefined, { remote: false, plan: mkPlan([DONE]), runner: partRunner() }); await new Promise((r) => setTimeout(r, 1500)); setWanted(R, goal, "held", "seen"); gone = await on;
  const named = (o) => o.includes("part a: run " + runId + " has not ended");
  f.push("D12 " + [live.rc !== 0, named(live.out), unread.rc !== 0, named(unread.out), !/was not restarted/.test(gone.out)].join(" ")); h.a.close();
} catch (e) { f.push("D12 threw " + String(e?.message ?? e).split("\n")[0]); }

// D13 the Hub is silent about the item, or about the cancel
try { const goal = "stop with a silent hub", { R, h } = await died("d13", goal, (_R, h) => lease(h));
  const mute = through(h, (how, where) => how === "GET" && where === "/v1/queue/items" ? answer(500, "x") : null);
  const a = await resume(R, goal, h, true, mute.fetchImpl), a0 = await resume(R, goal, h, false, mute.fetchImpl);
  const deaf = through(h, (how, where) => how === "POST" && where.endsWith("/cancel") ? answer(500, "x") : null);
  const b = await resume(R, goal, h, true, deaf.fetchImpl), b0 = await resume(R, goal, h, false, deaf.fetchImpl);
  f.push("D13 " + [a.rc !== 0, /did not answer/.test(a.out), a0.rc, /did not answer/.test(a0.out), b.rc !== 0, /could not be cancelled/.test(b.out), b0.rc, /could not be cancelled/.test(b0.out), (await items(h)).length].join(" ")); h.a.close();
} catch (e) { f.push("D13 threw " + String(e?.message ?? e).split("\n")[0]); }

// D14 the item finished meanwhile: seen done on the first look, or finished between the look and the cancel. Neither is a reason to refuse.
try { const goal = "stop after the part finished", { R, h } = await died("d14", goal, (_R, h) => work(h, partRunner()));
  const done = resume(R, goal, h, true, undefined, { plan: mkPlan([DONE]) }); await until(async () => part(rec(R, goal), "a").state === "done"); setWanted(R, goal, "held", "seen"); const r1 = await done, one = (await items(h)).length;
  const goal2 = "stop as the part finished", two = await died("d14b", goal2, (_R, h) => lease(h));
  const race = through(two.h, (how, where) => how === "POST" && where.endsWith("/cancel") ? answer(409, "item_finished") : null);
  const stopped = await resume(two.R, goal2, two.h, false, race.fetchImpl);
  f.push("D14 " + [!/was not restarted/.test(r1.out), part(rec(R, goal), "a").state, one, !/may run until|could not be cancelled/.test(stopped.out)].join(" ")); h.a.close(); two.h.a.close();
} catch (e) { f.push("D14 threw " + String(e?.message ?? e).split("\n")[0]); }
for (const l of f) console.log(l);
process.exit(0);
RPJS
RP="$(cd "$T/rp" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE -u LOKI_CONTROL_TOKEN GIT_CONFIG_GLOBAL=/dev/null LOKI_JUDGE=off ROOT="$ROOT" RP_DIR="$T/rp" bun --no-env-file --config=/dev/null "$T/rp.js" 2>&1)"
grep -qxF 'RP1 2 true none 2 true 0' <<< "$RP" \
    && ok "remote RP1: a remote program with no Hub answering, or with no origin, refuses at start (exit 2) and says why; nothing is enqueued, no part runs here and the record never says running" || bad "RP1: $(grep '^RP1 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP2-pack true true true' <<< "$RP" && ok "remote RP2: an oversized pack is omitted with a reason and the request is kept" || bad "RP2-pack: $(grep '^RP2-pack ' <<< "$RP")"
grep -qxF 'RP3-pack true true true true 400' <<< "$RP" && ok "remote RP3: a part keeps its quoted context separate end to end and the Hub refuses a mismatch" || bad "RP3-pack: $(grep '^RP3-pack ' <<< "$RP")"
grep -qxF 'RP2 130 started 1 true true part queued true true true true true true 130 1 true 1 true' <<< "$RP" \
    && ok "remote RP2: a part becomes one Hub item (intent on the record first, the base pushed as its attempt branch, its tagged lines word for word, the program's change id); a restart finds the item by its key and never enqueues it twice" || bad "RP2: $(grep '^RP2 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP12 done 1 L1:proven,L2:open L2 true true' <<< "$RP" \
    && ok "remote RP12: an attempt built for other words of a line does not show it: the line stays open on the words the person gave, and the record keeps the pack the worker got" || bad "RP12: $(grep '^RP12 ' <<< "$RP")"
grep -qxF 'RP3 0 0 1 true true 1 true true true 3 done true done true merged true L1:proven:tree,L2:proven:tree true true main pushing' <<< "$RP" \
    && ok "remote RP3: a worker leases the part, runs it in a worktree cut from the attempt branch with the driver's part env, pushes the work and an evidence commit holding only the run folder, reports its stage on the heartbeat (pushing) and completes; the driver fetches both, reads the receipt from the evidence, lands the work through the one integrator, proves the lines on the merged tree and closes VERIFIED, never running a part itself" || bad "RP3: $(grep -E '^RP3(-why)? ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP4 true 0 0 409 lease_lost false true 0 1 true true done true true' <<< "$RP" \
    && ok "remote RP4: a zombie whose lease expired cannot complete the part (409) or push over the live worker's work (compare-and-swap: lost); the driver lands the live worker's head" || bad "RP4: $(grep '^RP4 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP5 0 VERIFIED held VERIFIED (receipt TAMPERED: receipt_sha256 mismatch; not counted) false open' <<< "$RP" \
    && ok "remote RP5: the label never comes from the worker's completion: a pushed receipt that does not verify holds the part with the reason, nothing is merged and its line stays open" || bad "RP5: $(grep '^RP5 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP6 130 0 started 1 true running 130 1 1' <<< "$RP" \
    && ok "remote RP6: a halted Hub gets no part (the part keeps its recorded attempt and waits, the program stays running); after the halt is lifted the same attempt is enqueued once" || bad "RP6: $(grep '^RP6 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP7 130 stopped cancelled true true true false true' <<< "$RP" \
    && ok "remote RP7: a program stopped while a worker runs its part cancels the Hub item; the worker's next heartbeat is refused, its run is stopped, and it never pushes or completes (the attempt branch stays at its base, no evidence), and the item keeps who stopped it" || bad "RP7: $(grep '^RP7 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP8 75 queued 0 true true true 130 started 1' <<< "$RP" \
    && ok "remote RP8: a usage limit on the worker hands the item back as a non-counting event with the reset time (no attempt counted, no worker leases it before the reset); the driver keeps the part's attempt and counts nothing as failed" || bad "RP8: $(grep '^RP8 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP9a verified unchecked unchecked tampered' <<< "$RP" \
    && ok "remote RP9a: a registered key given as kid to public key verifies a signature from another machine; a kid list alone, or another key, leaves it unchecked; a signature over another hash is tampered" || bad "RP9a: $(grep '^RP9a ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP9 400 200 worker-a:trusted,worker-b:claimed 0 0 done true true 130 held started true 200 0 done true true true true worker-a:claimed,worker-b:trusted' <<< "$RP" \
    && ok "remote RP9: a reported runner key is only a claim (a kid that is not its key's is refused); the owner trusts worker A, whose part lands with its key kept on the part; worker B's part is held with the plain reason naming its runner and the program waits; after the owner trusts B the next start lands B's attempt without running it again and the program closes VERIFIED; a revocation or a new key never rewrites what landed" || bad "RP9: $(grep '^RP9 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP10 0 true 1 true 0 true true 0 true 2 true true true true true' <<< "$RP" \
    && ok "remote RP10: loki control runners keys lists runner, key id and state; trust and revoke need the reported kid (a wrong kid exits 1, bad usage 2) and a person (an agent's session is refused); the held-program line names that command; --hub crosses the router, the registry (experimental) and the supervisor" || bad "RP10: $(grep '^RP10 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP13 1 0.20 0.2 done planned held' <<< "$RP" \
    && ok "remote RP13: a goal's cost limit holds for parts on runners: the item carries what is left, the worker runs under it, and with nothing left no further part is sent" || bad "RP13: $(grep '^RP13 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
for leg in "D11|0 1 true true true 1 2 2 true|a driver that died after recording a stop: the item is cancelled once, a restart waits out the old lease, then sends attempt 2" \
    "D12|true true true true true|a restart is refused while the stopped part's run lives or cannot be verified" \
    "D13|true true 0 true true true 0 true 1|a Hub that does not answer the look or the cancel is said, and only --program refuses" \
    "D14|true done 1 true|an item that finished meanwhile refuses nothing and is not sent again"; do
    IFS='|' read -r id want say <<< "$leg"
    grep -qxF "$id $want" <<< "$RP" && ok "remote $id: $say" || bad "$id: $(grep "^$id " <<< "$RP" || printf '%s' "$RP" | tail -5)"
done
grep -qxF 'RP15 true true true true true true true' <<< "$RP" \
    && ok "remote RP15: a Hub queues the part from the joined checkout and only its origin has the attempt" || bad "RP15: $(grep '^RP15 ' <<< "$RP" || tail -3 <<< "$RP")"
grep -qxF 'RP14 http://127.0.0.1:9 2 true 1' <<< "$RP" \
    && ok "remote RP14: a start from a Hub's page uses that Hub, and a part already sent is refused on a second Hub instead of being sent twice" || bad "RP14: $(grep '^RP14 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"
grep -qxF 'RP11 0 true true 1 1 true' <<< "$RP" \
    && ok "remote RP11: a program tip with a secret-like line is not sent and the line names the push by hand; after that push the next start enqueues the same attempt" || bad "RP11: $(grep '^RP11 ' <<< "$RP" || printf '%s' "$RP" | tail -5)"

# Fleet lane 10 (#828): the program's one pull request (issues_run.ts programPublish over engine10/stages/pr.ts runPushPr and runPrReady). Source level: the
# planner, the part runs and the proof re-run are stubs; git, the push script and the local bare origins are real; a github.com origin goes through a
# stub gh (state files under $T/mp) that answers the push recovery lookup from the local checkout and logs every pull request write.
mkdir -p "$T/mp/bin"
cat > "$T/mp/bin/gh" <<'GH'
#!/usr/bin/env bash
# stub gh for the program pull request legs: state files under $MP_DIR (gh-repo: the local checkout, gh-open: "OPEN <url>" as the push script's --jq prints it, or empty)
D="${MP_DIR:?}"
[ "${1:-}" = "--version" ] && { echo "gh version 2.80.0 (stub)"; exit 0; }
all="$*"
case "$all" in
  "api repos/acme/prog --jq .permissions.push") echo true; exit 0 ;;
  "api repos/acme/prog/git/ref/heads/"*) b="${2#repos/acme/prog/git/ref/heads/}"; git -C "$(cat "$D/gh-repo")" rev-parse -q --verify "refs/heads/$b"; exit 0 ;;
  "pr list --repo acme/prog --head "*) cat "$D/gh-open"; exit 0 ;;
  "pr create "*|"pr edit "*|"pr ready "*)
    { echo "$all"; prev=""; for a in "$@"; do [ "$prev" = "--body-file" ] && cat "$a"; prev="$a"; done; } >> "$D/gh-writes.log"
    case "$all" in "pr create "*) printf '%s\n' "OPEN https://github.com/acme/prog/pull/8" > "$D/gh-open"; echo "https://github.com/acme/prog/pull/8" ;; esac; exit 0 ;;
esac
echo "stub gh: unsupported: $all" >> "$D/gh-writes.log"; exit 1
GH
chmod +x "$T/mp/bin/gh"
cat > "$T/mp.js" <<'MPJS'
const ROOT = process.env.ROOT, D = process.env.MP_DIR, f = [];
const ir = await import(ROOT + "/loki-ts/src/commands/issues_run.ts"), dr = await import(ROOT + "/loki-ts/src/plan/driver.ts"), rg = await import(ROOT + "/loki-ts/src/plan/record.ts"), ev = await import(ROOT + "/loki-ts/src/engine10/events.ts");
const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gok = (d, ...a) => { try { cp.execFileSync("git", ["-C", d, ...a], { stdio: "ignore" }); return true; } catch { return false; } };
const repo = (name, origin) => { const R = D + "/" + name; fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid");
  fs.writeFileSync(R + "/README.md", "r\n"); g(R, "add", "README.md"); g(R, "commit", "-q", "-m", "base");
  if (origin === "bare") { const B = R + "-origin.git"; cp.execFileSync("git", ["init", "-q", "--bare", "-b", "main", B]); g(R, "remote", "add", "origin", B); g(R, "push", "-q", "origin", "main"); g(R, "fetch", "-q", "origin"); }
  else if (origin) { g(R, "remote", "add", "origin", origin); }
  return R; };
const S = (id, more = {}) => ({ id, title: "part " + id, acceptance: ["own check of " + id], depends_on: [], files: [id + ".txt"], ...more });
const mkPlan = (seq) => { const fn = async (o) => { fn.calls.push(o.program.wave); const x = seq.shift(); if (!x) throw new Error("the planner was asked once too often"); return { wave: o.program.wave, dropped: [], parent: {}, ...x }; }; fn.calls = []; fn.goal = seq[0]?.goal_lines; return fn; };
const W = (slices, more = {}) => ({ kind: "wave", orders: slices, ...more }), DONE = { kind: "complete", account: "done" };
const runner = async (task, o) => { const issue = JSON.parse(fs.readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)[1], runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd;
  const tagged = issue.body.split("\n").filter((l) => /^- \[L\d+\] /.test(l)).map((l) => l.slice(2)); const dir = cwd + "/.loki/runs/" + runId; fs.mkdirSync(dir, { recursive: true });
  new ev.EventLog(dir + "/events.jsonl", runId).append("run.completed", null, { verdict: "VERIFIED" });
  fs.writeFileSync(cwd + "/" + id + ".txt", id + "\n"); g(cwd, "add", id + ".txt"); g(cwd, "commit", "-q", "-m", "part " + id);
  fs.writeFileSync(dir + "/receipt.json", JSON.stringify({ verdict: "VERIFIED", head_sha: g(cwd, "rev-parse", "HEAD"), checks: [], proof: JSON.parse(process.env.SHOWN_PROOF), issue_acceptance: tagged.map((l) => ({ line: l, status: "met" })) })); fs.writeFileSync(dir + "/loki-proof.sh", "true\n");
  return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.5, runId }; };
const mkReprove = (fail = () => false) => async (tree, runDir) => { const rows = JSON.parse(fs.readFileSync(runDir + "/receipt.json", "utf8")).issue_acceptance; const lines = {}; rows.forEach((r, i) => { lines[String(i + 1)] = fail(r.line) ? { proved: 0, failed: 1 } : { proved: 1, failed: 0 }; }); return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const go = async (R, goal, plan, more = {}) => { const out = []; const rc = await dr.startProgram({ repoDir: R, noPr: more.noPr ?? false, provider: "claude", goal, explicit: true,
  env: { ...process.env, HOME: process.env.MP_HOME || process.env.HOME, LOKI_E10_NO_PROGRESS_ROUNDS: "2", LOKI_EPIC_PARALLEL: "1" },
  inject: { plan, read: async (o) => ({ lines: plan.goal ?? [o.goal], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, runner, out: (s) => out.push(s), verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), runTests: () => 1, reprove: more.reprove ?? mkReprove(), runCheck: async () => ({ exitCode: 0 }) } }); return { rc, out: out.join("") }; };
const rec = (R, goal) => rg.readProgram(R, goal).rec;
const ghlog = () => { try { return fs.readFileSync(D + "/gh-writes.log", "utf8"); } catch { return ""; } };

// MPR1 a program with a local bare origin: the driver pushes the program branch and opens its one pull request (local:// for a bare origin); the target
// branch on origin does not move; the record keeps the url and head; the body names receipts without this machine's paths
{ const R = repo("mpr1", "bare"), goal = "one pr for the program", B = R + "-origin.git", main0 = g(B, "rev-parse", "main");
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] }), DONE])), q = rec(R, goal), tip = g(R, "rev-parse", "refs/heads/" + q.branch);
  const body = fs.readFileSync(rg.programRecordPath(R, goal).replace(/\.json$/, ".pr-body.md"), "utf8");
  f.push("MPR1 " + [r.rc, new RegExp("^Pull request: local://" + B.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "#" + q.branch + " \\(ready for review; pushed\\)$", "m").test(r.out), g(B, "rev-parse", q.branch) === tip, g(B, "rev-parse", "main") === main0,
    q.publish && q.publish.origin === B && q.publish.head === tip && q.publish.draft === false, /^## Loki program prog-[0-9a-f]{16}: VERIFIED$/m.test(body), /^- L1 proven by part a, run e10-[^ ]+ \(receipt sha256:[0-9a-f]{16}\), on tree [0-9a-f]{12}: a works$/m.test(body),
    !body.includes(process.env.MP_HOME || process.env.HOME) && !body.includes(D)].join(" ")); }

// MPR2 a github.com origin through the stub gh: the first end creates one pull request (a draft when the label is NOT PROVEN); after a crash that lost the url,
// an explicit start of the complete program asks no planner, finds the open pull request for the branch, updates its body and creates no second one
{ const R = repo("mpr2", "https://github.com/acme/prog.git"), goal = "partial program pr";
  fs.writeFileSync(D + "/gh-repo", R); fs.writeFileSync(D + "/gh-open", ""); fs.writeFileSync(D + "/gh-writes.log", "");
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] }), S("b", { lines: ["L2"] })], { goal_lines: ["a works", "b works"] }), DONE, DONE]), { reprove: mkReprove((l) => / b works$/.test(l)) }), q = rec(R, goal);
  const w1 = ghlog(), creates1 = (w1.match(/^pr create /mg) || []).length;
  f.push("MPR2a " + [r.rc, /^Outcome: +NOT PROVEN/m.test(r.out), creates1, new RegExp("^pr create --repo acme/prog --head " + q.branch + " .*--draft( |$)", "m").test(w1), /^Pull request: https:\/\/github\.com\/acme\/prog\/pull\/8 \(draft; opened\)$/m.test(r.out), q.publish && q.publish.url, /^### Not proven$/m.test(w1)].join(" "));
  // the crash: the program completes, but the url was never written; the open pull request is on GitHub
  const p = rg.readProgram(R, goal); p.rec.complete = true; p.rec.wanted = "stopped"; delete p.rec.publish.url; rg.writeProgram(p.path, p.rec); fs.writeFileSync(D + "/gh-open", "OPEN https://github.com/acme/prog/pull/8"); fs.writeFileSync(D + "/gh-writes.log", "");
  const plan2 = mkPlan([]), r2 = await go(R, goal, plan2), w2 = ghlog(), q2 = rec(R, goal);
  f.push("MPR2b " + [plan2.calls.length, (w2.match(/^pr create /mg) || []).length, /^pr edit https:\/\/github\.com\/acme\/prog\/pull\/8 --repo acme\/prog --body-file /m.test(w2), /^pr ready /m.test(w2), /^Pull request: https:\/\/github\.com\/acme\/prog\/pull\/8 \(draft; the open pull request for this branch, its body updated\)$/m.test(r2.out), q2.publish.url].join(" ")); }

// MPR3 --no-pr: nothing is pushed and no line about a pull request is added; with an origin that appeared only after the start, the account says why
{ const R = repo("mpr3", "bare"), goal = "no pr wanted", B = R + "-origin.git";
  const r = await go(R, goal, mkPlan([W([S("a", { lines: ["L1"] })], { goal_lines: ["a works"] }), DONE]), { noPr: true }), q = rec(R, goal);
  f.push("MPR3 " + [r.rc, !/^Pull request:/m.test(r.out), q.publish === undefined, !gok(B, "rev-parse", "--verify", "-q", "refs/heads/" + q.branch)].join(" ")); }

for (const l of f) console.log(l);
process.exit(0);
MPJS
MP="$(cd "$T/mp" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE -u LOKI_PR_BOT_TOKEN GIT_CONFIG_GLOBAL=/dev/null PATH="$T/mp/bin:$PATH" LOKI_JUDGE=off ROOT="$ROOT" MP_DIR="$T/mp" bun --no-env-file --config=/dev/null "$T/mp.js" 2>&1)"
grep -qxF 'MPR1 0 true true true true true true true' <<< "$MP" \
    && ok "program MPR1: with a local bare origin the driver pushes the program branch and opens its one pull request (local://), never moves the target on origin, records url, head and draft, and the body names each goal line's receipt by run and sha256 with no local path" || bad "MPR1: $(grep '^MPR1 ' <<< "$MP" || printf '%s' "$MP" | tail -5)"
grep -qxF 'MPR2a 6 true 1 true true https://github.com/acme/prog/pull/8 true' <<< "$MP" \
    && ok "program MPR2a: a NOT PROVEN program opens exactly one pull request, as a draft, whose body lists what is not proven" || bad "MPR2a: $(grep '^MPR2a ' <<< "$MP" || printf '%s' "$MP" | tail -5)"
grep -qxF 'MPR2b 0 0 true false true https://github.com/acme/prog/pull/8' <<< "$MP" \
    && ok "program MPR2b: after a crash that lost the url, a start of the complete program asks no planner, finds the open pull request for the branch, updates its body (kept a draft) and creates no second one" || bad "MPR2b: $(grep '^MPR2b ' <<< "$MP" || printf '%s' "$MP" | tail -5)"
grep -qxF 'MPR3 0 true true true' <<< "$MP" \
    && ok "program MPR3: --no-pr pins no origin, pushes nothing and prints no pull request line" || bad "MPR3: $(grep '^MPR3 ' <<< "$MP" || printf '%s' "$MP" | tail -5)"


# Fleet lane 10 (#828): a program over several repositories (plan/driver.ts startProgram repos, record.repos, closeOnFinal's side-by-side workspace,
# repoAccount; status.ts programStatus repos). Source level as above: stub planner, parts and proof re-run; real git, real managed worktrees, real local
# bare origins and the real push script. MPR0 is the single-repository program's record and output, normalised (paths, shas, times, run ids) and hashed:
# the hash pins that record and output (re-pinned in 12.0.0, when a part's own checks got the id of their part); re-pinned in 13.1.0: a97ce24e24 records the words each part was given ("given", a map of goal line ids to their words, on each part), the only difference measured against the 6ca12a7d08 tree).
# Re-pinned again for meant additions to the record and the account: outcome_boundary (6c4c0e3754), each landed part's "landing" (f848c11562), the agreement, edge cases and edge_rulings (228d053a49) and the agreed limits (9240565f96).
mkdir -p "$T/mp2" "$T/mpb"
cat > "$T/mp2.js" <<'MP2JS'
const ROOT = process.env.ROOT, D = process.env.MP_DIR, f = [];
const ir = await import(ROOT + "/loki-ts/src/commands/issues_run.ts"), dr = await import(ROOT + "/loki-ts/src/plan/driver.ts"), rg = await import(ROOT + "/loki-ts/src/plan/record.ts"), ev = await import(ROOT + "/loki-ts/src/engine10/events.ts");
const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gok = (d, ...a) => { try { cp.execFileSync("git", ["-C", d, ...a], { stdio: "ignore" }); return true; } catch { return false; } };
const repo = (name, bare = true) => { const R = D + "/" + name; fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid");
  fs.writeFileSync(R + "/README.md", name + "\n"); g(R, "add", "README.md"); g(R, "commit", "-q", "-m", "base");
  if (bare) { const B = R + "-origin.git"; cp.execFileSync("git", ["init", "-q", "--bare", "-b", "main", B]); g(R, "remote", "add", "origin", B); g(R, "push", "-q", "origin", "main"); g(R, "fetch", "-q", "origin"); }
  return R; };
const S = (id, more = {}) => ({ id, title: "part " + id, acceptance: ["own check of " + id], depends_on: [], files: [id + ".txt"], ...more });
const mkPlan = (seq) => { const fn = async (o) => { fn.calls.push(o.program); const x = seq.shift(); if (!x) throw new Error("the planner was asked once too often"); return { wave: o.program.wave, dropped: [], parent: {}, ...x }; }; fn.calls = []; fn.goal = seq[0]?.goal_lines; return fn; };
const W = (slices, more = {}) => ({ kind: "wave", orders: slices, ...more }), DONE = { kind: "complete", account: "done" };
const mkRunner = () => { const fn = async (task, o) => { const issue = JSON.parse(fs.readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)[1], runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd;
  fn.calls.push({ id, cwd, common: fs.realpathSync(path.resolve(cwd, g(cwd, "rev-parse", "--git-common-dir"))) });
  const tagged = issue.body.split("\n").filter((l) => /^- \[L\d+\] /.test(l)).map((l) => l.slice(2)); const dir = cwd + "/.loki/runs/" + runId; fs.mkdirSync(dir, { recursive: true });
  new ev.EventLog(dir + "/events.jsonl", runId).append("run.completed", null, { verdict: "VERIFIED" });
  fs.writeFileSync(cwd + "/" + id + ".txt", id + "\n"); g(cwd, "add", id + ".txt"); g(cwd, "commit", "-q", "-m", "part " + id);
  fs.writeFileSync(dir + "/receipt.json", JSON.stringify({ verdict: "VERIFIED", head_sha: g(cwd, "rev-parse", "HEAD"), checks: [], proof: JSON.parse(process.env.SHOWN_PROOF), issue_acceptance: tagged.map((l) => ({ line: l, status: "met" })) })); fs.writeFileSync(dir + "/loki-proof.sh", "true\n");
  if (o.env.LOKI_BUDGET_LEDGER) fs.appendFileSync(o.env.LOKI_BUDGET_LEDGER, JSON.stringify({ pid: 1, usd: 0.5 }) + "\n"); // what a real run spends, for the user's cap
  return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.5, runId }; }; fn.calls = []; return fn; };
// a goal line "... needs FILE in FOLDER" passes only when FOLDER/FILE sits beside the tree it runs in (the workspace); every other line passes
const reprove = async (tree, runDir) => { const rows = JSON.parse(fs.readFileSync(runDir + "/receipt.json", "utf8")).issue_acceptance; const lines = {};
  rows.forEach((r, i) => { const m = / needs (\S+) in (\S+)$/.exec(r.line); const w = / without (\S+) in (\S+)$/.exec(r.line), ok = (!m || fs.existsSync(path.join(tree, "..", m[2], m[1]))) && (!w || !fs.existsSync(path.join(tree, "..", w[2], w[1]))); lines[String(i + 1)] = ok ? { proved: 1, failed: 0 } : { proved: 0, failed: 1 }; });
  return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const go = async (R, goal, plan, runner, more = {}) => { const out = []; const rc = await dr.startProgram({ repoDir: R, noPr: more.noPr ?? false, provider: "claude", goal, explicit: more.explicit ?? true, ...(more.repos ? { repos: more.repos } : {}), ...(more.cap ? { capUsd: more.cap } : {}),
  env: { ...process.env, HOME: process.env.MP_HOME || process.env.HOME, LOKI_E10_NO_PROGRESS_ROUNDS: "2", LOKI_EPIC_PARALLEL: "1" },
  inject: { plan, read: async (o) => ({ lines: plan.goal ?? [o.goal], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, runner, out: (s) => out.push(s), verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), runTests: () => 1, reprove, ...(more.workspace ? { landDeps: async () => [] } : { runCheck: async () => ({ exitCode: 0 }) }) } }); return { rc, out: out.join("") }; };
const rec = (R, goal) => rg.readProgram(R, goal).rec, part = (r, id) => rg.findPart(r, id);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A declared workspace with two APIs of the same basename. No forge or model. The final check itself runs on real Git worktrees.
{ const A = repo("check-root", false), X = repo("renamed-x", false), Y = repo("renamed-y", false), goal = "use two services";
  const config = "workspaces:\n  checkout:\n    repos:\n      - {repo: shop/checkout, path: .}\n      - {repo: price/api, path: ../renamed-x}\n      - {repo: stock/api, path: ../renamed-y}\n    integration:\n      proof: {script: check.sh, assertion: ready, essential: [price/api, stock/api]}\n";
  fs.writeFileSync(A + "/loki.yml", config);
  fs.writeFileSync(A + "/check.sh", 'if test -f "$LOKI_WS_DIR_PRICE_API/x.txt" && test -f "$LOKI_WS_DIR_STOCK_API/y.txt"; then echo "PASS ready"; else echo "FAIL ready"; exit 1; fi\n');
  g(A, "add", "loki.yml", "check.sh"); g(A, "commit", "-qm", "operator contract");
  const base = mkRunner(), seen = [], read = async () => ({ lines: ["prices work", "inventory works"], reading: { source: "goal", job: null, assumptions: [] }, questions: [] });
  let active = 0, peak = 0, planEnvs = [];
  const runner = async (task, o) => {
    const e = o.env; seen.push([e.LOKI_PROVIDER, e.LOKI_SESSION_MODEL, e.LOKI_BUDGET_LIMIT, e.LOKI_BUDGET_LEDGER, e.LOKI_PROGRAM_PART_LIMIT, o.pr]);
    ++active; peak = Math.max(peak, active); await Bun.sleep(250); --active;
    return base(task, o);
  };
  // A common path in two different workspace repositories is not a write conflict.
  const ask = mkPlan([W([S("x", { repo: "price/api", files: ["x.txt", "y.txt"], lines: ["L1"] }), S("y", { repo: "stock/api", files: ["x.txt", "y.txt"], lines: ["L2"] })]), DONE]);
  const plan = async (o) => { planEnvs.push([o.provider, o.env.LOKI_SESSION_MODEL, o.remaining()]); o.onCost(0.25); return ask(o); };
  const out = [], env = { ...process.env, LOKI_PROVIDER: "claude", LOKI_SESSION_MODEL: "development", LOKI_JUDGE: "off", LOKI_PLAN_WAIT: "0", LOKI_BUDGET_LIMIT: "99" };
  const start = (extra = {}) => dr.startProgram({ repoDir: A, goal, noPr: true, capUsd: 4, provider: "claude", env, parallel: 2,
    inject: { plan, read, runner, out: (s) => out.push(s), verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), askPerson: null, landDeps: async () => [], reprove }, ...extra });
  const rc = await start(), q = rec(A, goal), file = rg.programRecordPath(A, goal).replace(/\.json$/, ".composite/composite.json");
  const st = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const vc = await import(ROOT + "/loki-ts/src/engine10/verify_cmd.ts");
  const ok = seen.length === 2 && seen.every(([p,m,c,l,s,pr]) => p === "claude" && m === "development" && c === "4" && l === seen[0][3] && s === "1.875" && !pr);
  f.push("WS1 " + [rc, peak, ok, JSON.stringify(planEnvs), st.verdict, (await vc.verifyReceipt(file)).verdict, st.workspace?.observations.map((r) => r.phase).join(","), Object.keys(q.repos || {}).sort().join(","), q.constraints?.no_pr].join(" "));
  f.push("WS14 " + [st.workspace?.pull_requests, /Composite statement: VERIFIED over 2 changes, in merge and deploy order/.test(out.join("")), !/over \d+ pull requests?/.test(out.join(""))].join(" "));
  if (rc !== 0) f.push("WSLOG " + out.join("").split("\n").slice(-12).join(" "));
  const before = ask.calls.length;
  fs.writeFileSync(A + "/loki.yml", config.replace("ready", "different"));
  const changed = await start(); fs.writeFileSync(A + "/loki.yml", config);
  const switched = await start({ provider: "opencode" });
  f.push("WS2 " + [changed, switched, ask.calls.length === before && seen.length === 2, out.some((s) => s.includes("configuration, origin or checkout changed"))].join(" "));
  const refuses = async (reason) => {
    const t = "cap " + reason, ledger = rg.programRecordPath(A, t).replace(/\.json$/, ".ledger");
    if (reason === "damaged") fs.writeFileSync(ledger, '{"usd":null}\n');
    let attempts = 0, pc = 0;
    const r = await start({ goal: t, inject: { read, askPerson: null, runner: async () => { attempts++; throw new Error("unexpected worker"); }, out: () => {}, plan: async (o) => { pc++; o.onCost(reason === "unknown" ? null : 4); return { ...W([S("z", { lines: ["L1"] })]), wave: 1, dropped: [] }; } } });
    return [r, pc, attempts].join("/");
  };
  f.push("WS3 " + [await refuses("unknown"), await refuses("damaged"), await refuses("spent")].join(" "));
  // Serial workers must observe the same incomplete-price stop as concurrent workers.
  let singleLimit, singleCalls = 0;
  const single = await start({ goal: "one capped worker", parallel: 1, inject: { read, askPerson: null, out: () => {},
    plan: async (o) => { o.onCost(0.25); return { wave: o.program.wave, dropped: [], parent: {}, ...W([S("x", { repo: "price/api", lines: ["L1"] }), S("y", { repo: "stock/api", lines: ["L2"] })]) }; },
    runner: async (_, o) => { singleLimit = o.env.LOKI_PROGRAM_PART_LIMIT; singleCalls++; return { rc: 3, output: "", costUsd: null, partial: { usd: 0.10, measured: 1, total: 2 } }; } } });
  const stopped = rec(A, "one capped worker");
  f.push("WS13 " + [single, singleCalls, singleLimit, stopped.wanted, stopped.complete, /complete cost/.test(stopped.cap_error)].join(" "));
  const resumeMessages = [];
  const unknown = await start({ goal: "one capped worker", inject: { read, askPerson: null, out: (text) => resumeMessages.push(text),
    plan: async () => { throw new Error("unpriced attempt reached planner"); },
    runner: async () => { throw new Error("unpriced attempt reached worker"); } } });
  f.push("WS15 " + [unknown, /complete cost/.test(resumeMessages.join("")), /decreased/.test(resumeMessages.join(""))].join(" "));
  const normal = rg.programRecordPath(A, goal), original = JSON.parse(fs.readFileSync(normal, "utf8"));
  const unrelated = repo("unrelated", false), branch = q.branch;
  g(unrelated, "branch", branch);
  const noWork = { read: async () => { throw new Error("unexpected read"); }, plan: async () => { throw new Error("unexpected plan"); }, askPerson: null, runner, out: (s) => out.push(s) };
  const tryStart = async (more = {}) => { try { return await start({ inject: noWork, ...more }); } catch { return -1; } };
  fs.writeFileSync(normal, JSON.stringify({ ...q, complete: false, repos: { ...q.repos, "price/api": { ...q.repos["price/api"], path: unrelated } } }));
  const wrongFresh = await tryStart({ fresh: true });
  f.push("WS4 " + [wrongFresh, gok(unrelated, "rev-parse", "--verify", "refs/heads/" + branch), fs.existsSync(file)].join(" "));
  // Reuse is permitted only for a linked worktree on the recorded scratch branch of this exact checkout.
  fs.writeFileSync(normal, JSON.stringify({ ...original, complete: false, integration: { ...original.integration, worktree: unrelated } }));
  const guard = await tryStart({}); fs.writeFileSync(normal, JSON.stringify(original));
  f.push("WS5 " + [guard, g(unrelated, "branch", "--show-current"), fs.readFileSync(unrelated + "/README.md", "utf8").trim()].join(" "));
  // A late branch rename failure must leave the entire earlier program available.
  const staleContract = branch + "-contract", ck = "price/api~contract";
  g(X, "branch", staleContract, branch);
  const interrupted = { ...original, complete: false, repos: { ...q.repos, [ck]: { ...q.repos["price/api"], branch: staleContract } } };
  fs.writeFileSync(normal, JSON.stringify(interrupted));
  const lock = Y + "/.git/refs/heads/" + branch + ".lock";
  const priorHeads = () => [A,X,Y].map((d) => gok(d, "rev-parse", "--verify", "refs/heads/" + branch) ? g(d,"rev-parse", branch) : "-").join(",");
  const heads = priorHeads();
  fs.writeFileSync(lock, "", { flag: "wx" });
  const blocked = await tryStart({ fresh: true });
  fs.unlinkSync(lock);
  f.push("WS10 " + [blocked !== 0, heads === priorHeads(), fs.existsSync(file), fs.existsSync(normal) && fs.readFileSync(normal, "utf8") === JSON.stringify(interrupted)].join(" "));
  // Model a power loss between the first branch rename and record publication.
  if (fs.existsSync(normal)) {
    const stem = normal.slice(0, -5), stamp = "20261228T060000000Z";
    fs.writeFileSync(stem + ".set-aside.pending", JSON.stringify({ stamp, spec_sha256: q.spec_sha256 }));
    g(A, "branch", "-m", branch, branch + "-set-aside-" + stamp);
    fs.renameSync(stem + ".composite", stem + ".set-aside-" + stamp + ".composite");
    const restart = await tryStart();
    const held = restart !== 0 && out.some((s) => s.includes("interrupted archive")) && !gok(A, "rev-parse", "--verify", "refs/heads/" + branch);
    await tryStart({ fresh: true });
    f.push("WS12 " + [held, !fs.existsSync(stem + ".set-aside.pending"), fs.existsSync(stem + ".set-aside-" + stamp + ".json"), fs.existsSync(stem + ".set-aside-" + stamp + ".ledger")].join(" "));
  }
  const archive = fs.readdirSync(path.dirname(normal)).filter((name) => name.startsWith(path.basename(normal, ".json") + ".set-aside-"));
  f.push("WS11 " + [archive.some((n) => n.endsWith(".composite")), archive.some((n) => n.endsWith(".ledger")), !gok(X, "rev-parse", "--verify", "refs/heads/" + staleContract),
     g(X, "branch", "--list", staleContract + "-set-aside-*").trim().length > 0, !fs.existsSync(file)].join(" "));
  const otherGoal = "only change the checkout", otherRead = async () => ({ ...(await read()), lines: ["a receipt appears"] });
  fs.writeFileSync(A + "/loki.yml", config.replace(/essential: \[[^\]]*\]/, "essential: [shop/checkout]"));
  fs.writeFileSync(A + "/check.sh", 'if test -f z.txt; then echo "PASS ready"; else echo "FAIL ready"; exit 1; fi\n');
  g(A, "add", "loki.yml", "check.sh"); g(A, "commit", "-qm", "home proof");
  // Pause after writing the plan but before a single home order starts. The worker sees only a
  // safe, disjoint addition to the documentation. The original program ref never moves to admit it.
  const drift = async (name, file, mode, files = ["z.txt"]) => {
    const t = "check the restart " + name, initial = g(A, "rev-parse", "main"), ctrl = new AbortController();
    const plan = mkPlan([W([S("z", { lines: ["L1"], files })]), DONE]), checked = [];
    const inject = { ...noWork, read: otherRead, plan, verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), landDeps: async () => [], reprove,
      out: line => { if (line.includes("round 1: z")) ctrl.abort(); },
      runner: async (task, opts) => {
        checked.push(g(opts.cwd, "rev-parse", "HEAD"));
        if (name !== "note") return { rc: 130, output: "" };
        return base(task, opts);
      } };
    const launch = (args = {}) => start({ goal: t, explicit: true, capUsd: 0, parallel: 1, inject, ...args });
    await launch({ signal: ctrl.signal });
    const state = rec(A, t);
    if (state.wanted !== "stopped" || checked.length || !state.branch || part(state, "z").attempt) return "no pause";
    if (mode === "link") fs.symlinkSync("README.md", A + "/" + file);
    else fs.writeFileSync(A + "/" + file, "Schedule for this week.\n", { mode: mode === "exec" ? 0o755 : 0o644 });
    g(A, "add", "--", file); g(A, "commit", "-qm", "independent edit");
    const newer = g(A, "rev-parse", "main"), rc = await launch(), finish = rec(A, t);
    if (checked.length !== 1 || g(A, "rev-parse", "main") !== newer || g(A, "status", "--porcelain", "--untracked-files=no")) return "unexpected work";
    if (name === "note") {
      const z = part(finish, "z");
      return rc === 0 && checked[0] === newer && z.base_sha === newer && g(A, "rev-parse", z.result.head_sha + "^{tree}") === g(A, "rev-parse", state.branch + "^{tree}");
    }
    return checked[0] === initial && g(A, "rev-parse", state.branch) === initial;
  };
  f.push("WS16 " + [await drift("note", "schedule.md"), await drift("test", "other.test.js"), await drift("agent", "AGENTS.md"),
    await drift("link", "link.md", "link"), await drift("exec", "tool.md", "exec"), await drift("scope", "scope.md", "", ["scope.md"]),
    await drift("rules", "REVIEW.md"), await drift("guide", "CONTRIBUTING.rst")].join(" "));
  const homePlan = mkPlan([W([S("z", { lines: ["L1"] })]), DONE]);
  const homeStart = (extra = {}) => start({ goal: otherGoal, capUsd: 4, inject: { ...noWork, plan: async (o) => { o.onCost(0.25); return homePlan(o); }, read: otherRead, verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), landDeps: async () => [], reprove }, ...extra });
  const rcHome = await homeStart(), homeRecord = rg.programRecordPath(A, otherGoal);
  const homeFile = homeRecord.replace(/\.json$/, ".composite/composite.json");
  const { finishedGoal } = await import(ROOT + "/loki-ts/src/workspace/index.ts");
  const present = fs.existsSync(homeFile), accepted = !!await finishedGoal(A, otherGoal);
  if (present) fs.renameSync(homeFile, homeFile + ".saved");
  const missing = !!await finishedGoal(A, otherGoal);
  if (present) fs.renameSync(homeFile + ".saved", homeFile);
  const signed = fs.readFileSync(homeFile, "utf8"), homeQ = JSON.parse(fs.readFileSync(homeRecord, "utf8"));
  const { sealProgramComposite } = await import(ROOT + "/loki-ts/src/util/composite_seal.ts");
  const { verification, composite_sha256, ...body } = JSON.parse(signed);
  const stripped = { ...body.workspace, observations: [] }; delete stripped.proof;
  const holds = [];
  for (const altered of [stripped,
      { ...body.workspace, proof: { ...body.workspace.proof, assertion: "a different check" } },
      { ...body.workspace, proof: { ...body.workspace.proof, script_sha256: "a".repeat(64) } },
      { ...body.workspace, observations: body.workspace.observations.slice(0, 2), proof: { ...body.workspace.proof, essential: [] } }]) {
    fs.writeFileSync(homeFile, JSON.stringify(sealProgramComposite({ ...body, workspace: altered })));
    holds.push(!!await finishedGoal(A, otherGoal));
  }
  fs.writeFileSync(homeFile, signed);
  // This checkout has no remote. Only an offline, unresolvable intent is recorded.
  fs.writeFileSync(homeRecord, JSON.stringify({ ...homeQ, constraints: { ...homeQ.constraints, no_pr: false }, publish: { origin: "no-remote" }, workspace_result: stripped }));
  const retry = await tryStart({ goal: otherGoal, noPr: false, inject: { ...noWork, verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }) } });
  f.push("WS8 " + [...holds, retry, fs.readFileSync(homeFile, "utf8") === signed].join(" "));
  fs.writeFileSync(homeFile, signed);
  fs.writeFileSync(homeRecord, JSON.stringify(homeQ));
  const reopened = await tryStart({ goal: otherGoal, inject: { ...noWork, verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }) } });
  f.push("WS9 " + [reopened, fs.readFileSync(homeFile, "utf8") === signed, rec(A, otherGoal).complete].join(" "));
  fs.writeFileSync(homeFile, signed); fs.writeFileSync(homeRecord, JSON.stringify(homeQ));
  fs.writeFileSync(X + "/other", "drift\n"); g(X, "add", "other"); g(X, "commit", "-qm", "move unchanged sibling");
  const stale = !!await finishedGoal(A, otherGoal);
  f.push("WS6 " + [rcHome, present, accepted, missing, stale].join(" "));
  if (!present || !accepted) f.push("WSHOMELOG " + out.join("").split("\n").slice(-9).join(" "));
  const dl = homeRecord.replace(/\.json$/, ".ledger");
  fs.writeFileSync(homeRecord, JSON.stringify({ ...rec(A, otherGoal), complete: false }));
  fs.writeFileSync(dl, "");
  const limit = await tryStart({ goal: otherGoal });
  f.push("WS7 " + [limit, out.some((s) => /ledger.*(lost|below|decreased|truncated)/i.test(s))].join(" "));
}

// MPR4 two repositories: part b (in lib) depends on part a (in app); each lands on its own repository's program branch, through its own worktree, and each
// repository gets its own pull request; neither checkout is touched; the account lists both repositories, their labels and the merge order
{ const A = repo("app"), L = repo("lib"), goal = "app and lib together", headA = g(A, "rev-parse", "HEAD"), headL = g(L, "rev-parse", "HEAD");
  const run = mkRunner(), plan = mkPlan([W([S("a", { lines: ["L1"] }), S("b", { repo: "lib", depends_on: ["a"], lines: ["L2"] })], { goal_lines: ["app works", "lib works"] }), DONE]);
  const r = await go(A, goal, plan, run, { repos: [L] }), q = rec(A, goal), br = q.branch, lr = q.repos && q.repos.lib;
  const order = run.calls.map((c) => c.id).join("+"), ownA = run.calls.find((c) => c.id === "a").common === fs.realpathSync(A + "/.git"), ownL = run.calls.find((c) => c.id === "b").common === fs.realpathSync(L + "/.git");
  f.push("MPR4 " + [r.rc, order, ownA && ownL, part(q, "b").repo, lr && lr.branch === br, gok(A, "cat-file", "-e", br + ":a.txt") && !gok(A, "cat-file", "-e", br + ":b.txt"), gok(L, "cat-file", "-e", br + ":b.txt") && !gok(L, "cat-file", "-e", br + ":a.txt"),
    g(A, "rev-parse", "HEAD") === headA && g(L, "rev-parse", "HEAD") === headL && g(L, "symbolic-ref", "--short", "HEAD") === "main",
    new RegExp("^Pull request: local://" + esc(A + "-origin.git") + "#" + esc(br) + " ").test(r.out.split("\n").find((l) => l.startsWith("Pull request: ")) || ""), new RegExp("^Pull request \\(lib\\): local://" + esc(L + "-origin.git") + "#" + esc(br) + " \\(ready for review; pushed\\)$", "m").test(r.out),
    g(L + "-origin.git", "rev-parse", br) === g(L, "rev-parse", br), /^Merge order: app \(this checkout\), then lib /m.test(r.out), /^  lib: loki\/prog-[0-9a-f]{16} at [0-9a-f]{12} in .*; label on tree [0-9a-f]{12} with main at [0-9a-f]{12} merged in: VERIFIED/m.test(r.out),
    /^Outcome: +VERIFIED$/m.test(r.out), q.complete, q.publish.url && lr.publish && lr.publish.url ? "urls" : "nourl", JSON.stringify(plan.calls[0].repos.map((x) => x.name))].join(" "));
  const rp = rg.programRecordPath(A, goal), hb = fs.readFileSync(rp.replace(/\.json$/, ".pr-body.md"), "utf8"), lb2 = fs.readFileSync(rp.replace(/\.json$/, ".pr-body-lib.md"), "utf8");
  f.push("MPR4b " + [/^## Loki program prog-[0-9a-f]{16}: VERIFIED \(repository lib\)$/m.test(lb2), /^### Repositories$/m.test(hb) && /^### Repositories$/m.test(lb2), !hb.includes(D) && !lb2.includes(D) && !hb.includes(process.env.MP_HOME || process.env.HOME) && !lb2.includes(process.env.MP_HOME || process.env.HOME), lb2.includes("of " + br + ", with main at ")].join(" "));
  const st = await (await import(ROOT + "/loki-ts/src/commands/status.ts")).programStatus(A, { ...process.env, HOME: process.env.MP_HOME || process.env.HOME });
  f.push("MPR4s " + [st && st.status.repos && st.status.repos.map((x) => x.name + ":" + x.parts_done + "/" + x.parts + ":" + (x.pull_request ? "pr" : "none")).join(","), /^  Repositories: 2 /m.test(st ? st.text : ""), /^    lib: loki\/prog-[0-9a-f]{16} at [0-9a-f]{12} in .*; 1 of 1 parts done; labelled on [0-9a-f]{12}; pull request local:\/\//m.test(st ? st.text : ""), /^    done +b \(round 1\) in lib /m.test(st ? st.text : "")].join(" ")); }

// Only one checkout has an origin. The signed steps still describe both changes.
{ const A = repo("client"), L = repo("liblocal", false);
  const plan = mkPlan([W([S("a", { lines: ["L1"] }), S("b", { repo: "liblocal", depends_on: ["a"], lines: ["L2"] })], { goal_lines: ["client works", "library works"] }), DONE, DONE]);
  const r = await go(A, "two changes with one origin", plan, mkRunner(), { repos: [L] });
  f.push("CHO10 " + [r.rc, (r.out.match(/^Pull request.*: local:\/\//mg) || []).length, /^Pull request \(liblocal\): not opened:/m.test(r.out),
    /Composite statement: VERIFIED over 2 changes, in merge and deploy order/.test(r.out), !/over \d+ pull requests?/.test(r.out)].join(" ")); }

// MPR5 a line that needs both repositories: green only with both final trees side by side; a line that needs a repository with no final tree in the program
// stays open, so the overall label is NOT PROVEN even though every part is VERIFIED and landed
{ const A = repo("app2"), L = repo("lib2"), goal = "spanning lines";
  const plan = mkPlan([W([S("a", { lines: ["L1"], needs: [".", "lib2"] }), S("b", { repo: "lib2", depends_on: ["a"], lines: ["L2"] }), S("c", { lines: ["L3"], needs: ["other"] })],
    { goal_lines: ["client calls server needs b.txt in lib2", "lib2 stands alone", "app2 talks to other needs c.txt in other"] }), DONE, DONE, DONE, DONE]);
  const r = await go(A, goal, plan, mkRunner(), { repos: [L] }), q = rec(A, goal), close = JSON.parse(fs.readFileSync(rg.programRecordPath(A, goal).replace(/\.json$/, ".close-2.json"), "utf8"));
  const row = (id) => close.lines.find((x) => x.line === id) || {}, l1 = q.acceptance.find((l) => l.id === "L1"), l3 = q.acceptance.find((l) => l.id === "L3");
  f.push("MPR5 " + [r.rc, /^Outcome: +NOT PROVEN/m.test(r.out), JSON.stringify(l1.needs), l1.state, l1.proven_across ? Object.keys(l1.proven_across).sort().join("+") : "none", row("L1").green, l3.state, /no final tree in this program/.test(row("L3").why || ""),
    ["a", "b", "c"].map((id) => part(q, id).state).join(","), /^  app2 \(this checkout\): .*: NOT PROVEN \(/m.test(r.out), !fs.existsSync(rg.programWorktreeRoot({ path: rg.programRecordPath(A, goal) }) + "/span-2-L1")].join(" ")); }

// MPR5b the program stops (the user's cap) before any closing check: a line that needs both repositories was shown green on one tree only, so it is open in
// the account and the record's label, and no repository reads VERIFIED
{ const A = repo("app5"), L = repo("lib5"), goal = "stopped before the close";
  const plan = mkPlan([W([S("a", { lines: ["L1"], needs: [".", "lib5"] }), S("b", { repo: "lib5", lines: ["L2"] })], { goal_lines: ["client calls server needs b.txt in lib5", "lib5 stands alone"] }), DONE]);
  const r = await go(A, goal, plan, mkRunner(), { repos: [L], cap: 0.9 }), q = rec(A, goal), l1 = q.acceptance.find((l) => l.id === "L1");
  f.push("MPR5b " + [l1.state, l1.proven_across || "none", /^  L1 open \(shown green by a on its own repository's tree only; it counts once it passes with \., lib5 side by side\) \(needs \., lib5 together\): /m.test(r.out), /^Outcome: +(NOT PROVEN|FAILED)/m.test(r.out), !/: VERIFIED \(/.test(r.out.split("Repositories:")[1] || ""), q.complete].join(" ")); }

// MPR6 a repository Loki cannot find is a question for the person: the program is held with the answer command, nothing runs in any other folder; after
// `loki answer --text "repo NAME: FOLDER"` (the record's answers) a start continues and lands the part in that checkout
{ const A = repo("app3", false), X = repo("ext3", false), goal = "unknown repository";
  const run = mkRunner(), plan = mkPlan([W([S("a", { repo: "elsewhere", lines: ["L1"] })], { goal_lines: ["elsewhere works"] }), DONE]);
  const r1 = await go(A, goal, plan, run), q1 = rec(A, goal);
  const ans = await (await import(ROOT + "/loki-ts/src/features/blocked_answer.ts")).recordProgramAnswer(A, "repo elsewhere: " + X, "loki answer"); // what loki answer --text writes for a held program
  const r2 = await go(A, goal, plan, run), q2 = rec(A, goal);
  f.push("MPR6 " + [typeof ans === "object", r1.rc, q1.wanted, /^held: a part names the repository "elsewhere", which is not a checkout you named with --repo or registered on this machine\. Tell Loki where its checkout is: loki answer --text "repo elsewhere: <checkout folder>", then run loki start$/.test(q1.stop_reason), run.calls.length === 1 ? "ran-after" : run.calls.length,
    r2.rc, part(q2, "a").state, q2.repos && q2.repos.elsewhere && q2.repos.elsewhere.path === fs.realpathSync(X), gok(X, "cat-file", "-e", q2.branch + ":a.txt"), /^Outcome: +VERIFIED$/m.test(r2.out)].join(" ")); }

// MPR7 --repo is refused before anything is written when the folder is not a checkout of its own (a linked worktree, or not a checkout)
{ const A = repo("app4", false), Lk = D + "/app4-linked"; g(A, "worktree", "add", "-q", "--detach", Lk, "HEAD");
  const r1 = await go(A, "refused repo", mkPlan([]), mkRunner(), { repos: [Lk] }), r2 = await go(A, "refused repo", mkPlan([]), mkRunner(), { repos: [D + "/nowhere"] });
  f.push("MPR7 " + [r1.rc, /is a linked worktree, not a checkout of its own; nothing was run/.test(r1.out), r2.rc, /does not exist; nothing was run/.test(r2.out), !fs.existsSync(A + "/.loki/milestones")].join(" ")); }

// MPR4c --repo is kept in the record: a later start of the same program without it (what a bare loki start or the login helper runs) still finds it
{ const A = repo("app6", false), L = repo("lib6", false), goal = "kept folders";
  const plan = mkPlan([{ kind: "not_now", cause: "usage_limit", line: "usage limit", resets: null }, W([S("a", { repo: "lib6", lines: ["L1"] })], { goal_lines: ["lib6 works"] }), DONE]);
  const r1 = await go(A, goal, plan, mkRunner(), { repos: [L] }), q1 = rec(A, goal), r2 = await go(A, goal, plan, mkRunner(), { explicit: false }), q2 = rec(A, goal);
  f.push("MPR4c " + [r1.rc, JSON.stringify(q1.repo_folders) === JSON.stringify([fs.realpathSync(L)]), r2.rc, part(q2, "a").state, gok(L, "cat-file", "-e", q2.branch + ":a.txt")].join(" ")); }

// MPR9 the planner side: the brief of a single-repository program is the one pinned here (both rounds; re-pinned with the two plans and the work orders, #964 and #965, and with the label NOT PROVEN, #892; with the wording on earlier rounds' orders, 6c4c0e3754; and with the smallest-change, past-record and edge_rulings words, 228d053a49); with another repository it names it and
// the repo and needs fields; the parser keeps repo and needs in program mode and refuses a repo that is not a name
{ const pn = await import(ROOT + "/loki-ts/src/plan/planner.ts"), h = (x) => require("node:crypto").createHash("sha256").update(x).digest("hex");
  const b = (k, more = {}) => pn.roundBrief({ number: 0, title: "g", body: "goal body", labels: [] }, "/out.json", { wave: k, first: k === 1, recordPath: "/r.json", mustKeepGreen: ["t.test"], ...more });
  const ok1 = h(b(1)) === "d38553a75e26070c791d7a2a4522da789b8829c32f4685717a68811488dc2c0a" && h(b(2)) === "125d3bbabf6cd740f3268dcac10501b54d880f57490522221c73701d6441bc50";
  const withRepo = b(2, { repos: [{ name: "lib", path: "/x/lib" }] }), od = await import(ROOT + "/loki-ts/src/plan/orders.ts"), tech = { structure: "s", interfaces: [{ name: "api", between: [".", "lib"], contract: "c" }], data: "none", risks: [] }, pd = od.parseRound(JSON.stringify({ orders: [{ id: "a", title: "a", acceptance: ["x"], repo: "lib", needs: [".", "lib"] }] }), { technical: tech });
  const bad = od.parseRound(JSON.stringify({ orders: [{ id: "a", title: "a", acceptance: ["x"], repo: "../lib" }] }));
  f.push("MPR9 " + [ok1, /the others are "lib" \(\/x\/lib\)/.test(withRepo) && /"needs"/.test(withRepo), pd.ok && pd.orders[0].repo, pd.ok && JSON.stringify(pd.orders[0].needs), bad.ok === false && /repo must be the name of one repository/.test(bad.reason)].join(" ")); }

// CHO a change across a library and its two callers (#985, #865): the plan names the three kinds of part in the wrong order and the manifests give the
// right one. One pull request per repository, one more (a draft) for the contract step, one signed statement over them all; its label is held by one caller
// that breaks once the old interface is gone, by a caller nobody migrated, and by a call no check ran both sides of.
{ const pkg = (R, name, deps) => { fs.writeFileSync(R + "/package.json", JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((x) => [x, "1"])) })); fs.writeFileSync(R + "/CODEOWNERS", "* @acme/" + name.split("/").pop() + "\n"); g(R, "add", "-A"); g(R, "commit", "-q", "-m", "manifest"); g(R, "push", "-q", "origin", "main"); g(R, "fetch", "-q", "origin"); };
  const vc = await import(ROOT + "/loki-ts/src/engine10/verify_cmd.ts");
  const run3 = async (n, lines, more = {}) => { const A = repo("app" + n), W2 = repo("web" + n), L = repo("lib" + n); pkg(L, "@acme/lib", []); pkg(W2, "@acme/web", ["@acme/lib"]); pkg(A, "@acme/app", ["@acme/lib", "@acme/web"]);
    const goal = "replace the old lookup " + n, web = "web" + n, lib = "lib" + n, r3 = mkRunner();
    const slices = [S("c", { repo: lib, phase: "contract", lines: ["L4"], needs: [web, ".", lib] }), S("m", { phase: "migrate", lines: ["L3"], needs: [".", lib, ...(more.noweb ? [] : [web])] }), ...(more.noweb ? [] : [S("w", { repo: web, phase: "migrate", lines: ["L2"], needs: [web, lib] })]), S("x", { repo: lib, phase: "expand", lines: ["L1"], depends_on: ["m"] })];
    if (more.workspace) {
      // The planner and worker are scripted. The two tracked checks run through the driver's ordinary shell on detached trees.
      const repos = [{ repo: "shop/app" + n, path: ".", after: ["shop/" + web] }, { repo: "shop/" + web, path: "../" + web, after: ["shop/" + lib] }, { repo: "shop/" + lib, path: "../" + lib }];
      const integration = { proof: { script: "joint.sh", assertion: "both callers migrated" }, compatibility: { script: "compat.sh", assertion: "callers in order" } };
      fs.writeFileSync(A + "/loki.yml", JSON.stringify({ workspaces: { checkout: { repos, integration } } }));
      const marks = "set -eu\nstate=\n" + [["LIB","x"],["WEB","w"],["APP","m"],["LIB","c"]].map(([repo, key]) =>
        'if test -f "$LOKI_WS_DIR_SHOP_' + repo + n + '/' + key + '.txt"; then state=${state}' + key + '; fi\n').join("");
      fs.writeFileSync(A + "/joint.sh", marks + 'case "$state" in xwm|xwmc) echo "PASS both callers migrated";; *) echo "FAIL both callers migrated"; exit 1;; esac\n');
      fs.writeFileSync(A + "/compat.sh", marks + 'case "$state" in ""|x|xw|xwm|xwmc) echo "PASS callers in order";; *) echo "FAIL callers in order"; exit 1;; esac\n');
      g(A, "add", "loki.yml", "joint.sh", "compat.sh"); g(A, "commit", "-qm", "operator contracts");
    }
    if (more.alone) for (const s of slices) delete s.needs;
    const plan = mkPlan([W(slices, { goal_lines: lines(lib) }), DONE, DONE, DONE, DONE]);
    const r = await go(A, goal, plan, r3, more.workspace ? { workspace: true, noPr: true } : { repos: [W2, L] }), q = rec(A, goal), cdir = rg.programRecordPath(A, goal).replace(/\.json$/, ".composite"), st = JSON.parse(fs.readFileSync(cdir + "/composite.json", "utf8"));
    return { A, W2, L, r, q, r3, plan, st, cdir, web, lib }; };
  const phased = await run3("75", (lib) => ["the new lookup is there", "web uses it needs x.txt in " + lib, "app uses it needs x.txt in " + lib, "the old lookup is gone"], { workspace: true });
  const proof = phased.st.workspace, rows = proof?.observations ?? [], check = await vc.verifyReceipt(phased.cdir + "/composite.json");
  f.push("CHO11 " + [phased.r.rc, phased.st.verdict, check.verdict, check.programOutcome, proof?.compatibility?.order.join(">"), rows.length,
    rows.filter((x) => x.phase === "forward" && x.result === "pass").length, rows.filter((x) => x.phase === "reverse" && x.result === "pass").map((x) => x.step).join(">")].join(" "));
  const ok = await run3("71", (lib) => ["the new lookup is there", "web uses it needs x.txt in " + lib, "app uses it needs x.txt in " + lib, "the old lookup is gone"]), br = ok.q.branch;
  f.push("CHO1 " + [ok.r.rc, ok.r3.calls.map((c) => c.id).join("+"), ok.plan.calls[0].order[0].includes('"web71" uses "@acme/lib" of "lib71" (package.json:1)') && ok.plan.calls[0].order[1].includes('"lib71" @acme/lib') && /"phase": "expand" adds/.test(ok.plan.calls[0].order[2]),
    gok(ok.L, "cat-file", "-e", br + ":x.txt") && !gok(ok.L, "cat-file", "-e", br + ":c.txt") && gok(ok.L, "cat-file", "-e", br + "-contract:x.txt") && gok(ok.L, "cat-file", "-e", br + "-contract:c.txt"),
    ok.st.steps.map((s) => s.name).join(">"), ok.st.rollback_order.join(">")].join(" "));
  f.push("CHO2 " + [ok.st.verdict, ok.st.steps.every((s) => s.label === "VERIFIED" && s.proofs.length === 1 && s.owners.length === 1), ok.st.interface_tests.map((t) => t.line + ":" + t.passed).join(","), JSON.parse(fs.readFileSync(rg.programRecordPath(ok.A, "replace the old lookup 71").replace(/\.json$/, ".close-2.json"), "utf8")).lines.find((l) => l.line === "L2").across["lib71~contract"] !== undefined,
    (ok.r.out.match(/^Pull request.*: local:\/\//gm) || []).length, /^Pull request \(lib71~contract\): .* \(draft; pushed\)$/m.test(ok.r.out), /^Merge order: lib71, then web71, then app71 \(this checkout\), then lib71, the contract step /m.test(ok.r.out)].join(" "));
  const v = await vc.verifyReceipt(ok.cdir + "/composite.json"), again = ok.cdir + "/changed.json"; fs.writeFileSync(again, JSON.stringify({ ...ok.st, verdict: "NOT_PROVEN" }));
  const one = ok.cdir + "/receipts/w.json", kept = fs.readFileSync(one); fs.writeFileSync(one, kept + " "); const swapped = await vc.verifyReceipt(ok.cdir + "/composite.json"); fs.writeFileSync(one, kept);
  const pr = fs.readFileSync(rg.programRecordPath(ok.A, "replace the old lookup 71").replace(/\.json$/, ".pr-body-web71.md"), "utf8");
  f.push("CHO3 " + [v.verdict, (await vc.verifyReceipt(again)).verdict, swapped.verdict, /^- Composite statement: VERIFIED over 4 changes, in merge and deploy order$/m.test(pr) && pr.includes(ok.st.composite_sha256) && !pr.includes(D)].join(" "));
  { const cs = await import(ROOT + "/loki-ts/src/util/composite_seal.ts"), rs = await import(ROOT + "/loki-ts/src/util/receipt_signer.ts");
    // The same change as an older writer signed it: no proof blocks, no label version, no expectation, and no contract step.
    const kept = (n) => !n.endsWith("~contract"), { composite_sha256: _h, verification: _v, label_definition_version: _l, expectation_sha256: _e, goal_context: _g, ...now } = ok.st;
    const body = { ...now, steps: now.steps.filter((s) => kept(s.name)).map((s) => ({ ...s, proofs: s.proofs.map(({ proof: _p, ...p }) => p) })), calls: now.calls.filter((e) => kept(e.from) && kept(e.to)), rollback_order: now.rollback_order.filter(kept) };
    const hash = cs.compositeHash(body), sig = rs.signReceipt(body.run_id, hash), older = ok.cdir + "/older.json"; fs.writeFileSync(older, JSON.stringify({ ...body, composite_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } }));
    const o = await vc.verifyReceipt(older);
    f.push("CHO12 " + [typeof sig.jwt, o.verdict, o.programOutcome, o.reasons.length].join(" ")); }
  const bad = await run3("72", (lib) => ["the new lookup is there", "web still needs the old one without c.txt in " + lib, "app uses it needs x.txt in " + lib, "the old lookup is gone"]);
  f.push("CHO4 " + [bad.r.rc, bad.st.verdict, bad.st.steps.map((s) => s.name + "=" + s.label).join(","), /^  Held: L2 did not pass with lib72 and web72 side by side$/m.test(bad.r.out), /^Outcome: +NOT PROVEN/m.test(bad.r.out)].join(" "));
  const left = await run3("73", (lib) => ["the new lookup is there", "nobody migrates web", "app uses it needs x.txt in " + lib, "the old lookup is gone"], { noweb: true });
  f.push("CHO5 " + [left.r3.calls.map((c) => c.id).join("+"), part(left.q, "c").state, /it removes an interface that web73 \(package\.json:1\) still uses; no part has migrated it$/.test(part(left.q, "c").note), left.st.verdict, left.q.repos["lib73~contract"] === undefined].join(" "));
  const cs = await import(ROOT + "/loki-ts/src/util/composite_seal.ts"), step = (name) => ({ name, title: name, label: "VERIFIED", proofs: [{ part: "p", verdict: "VERIFIED", proof: JSON.parse(process.env.SHOWN_PROOF) }] }), call = [{ from: "web", to: "lib", name: "@acme/lib" }];
  f.push("CHO6 " + [cs.programVerdict({ steps: [step("lib"), step("web")], calls: call, interface_tests: [] }), cs.programVerdict({ steps: [step("lib"), step("web")], calls: call, interface_tests: [{ line: "L1", needs: ["web", "lib"], passed: true }] }), cs.programVerdict({ steps: [step("lib")], calls: call, interface_tests: [] }), cs.programVerdict({ steps: [{ ...step("lib"), proofs: [{ part: "p", verdict: "FAILED" }] }], calls: [], interface_tests: [] })].join(" "));
  const alone = await run3("74", () => ["the new lookup is there", "web uses it", "app uses it", "the old lookup is gone"], { alone: true });
  f.push("CHO7 " + [alone.r.rc, alone.st.verdict, /^Outcome: +NOT PROVEN/m.test(alone.r.out), /^Overall: NOT PROVEN/m.test(alone.r.out), /^Reason: +no check ran with \S+ and \S+ side by side/m.test(alone.r.out), (alone.r.out.match(/\(draft; pushed\)/g) || []).length].join(" "));
  const co = await import(ROOT + "/loki-ts/src/knowledge/change_order.ts"), P = (id, repo, phase, depends_on = []) => ({ id, repo, phase, depends_on }), uses = [{ from: "web", to: "lib", kind: "package", name: "@acme/lib", path: "package.json", line: 1 }];
  const turned = co.orderParts([P("c", "lib", "contract"), P("n", "lib", null, ["c"]), P("m", "web", "migrate", ["n"])], uses);
  const kl = await import(ROOT + "/loki-ts/src/knowledge/knowledge.ts"), home = { ...process.env, HOME: D + "/khome" }, traces = D + "/traces.json"; fs.writeFileSync(traces, "[]");
  const layer = await kl.openLayer(home, { create: true }); layer.k.connect(alone.L, { traces }); layer.close(); fs.writeFileSync(traces, "{ damaged");
  const still = await co.programCalls(alone.A, [{ name: "web", path: alone.W2 }, { name: "lib", path: alone.L }], home).catch((e) => String(e));
  const out = ok.cdir + "/outside.json", { composite_sha256: _h, verification: _v, ...body } = ok.st, moved = { ...body, steps: body.steps.map((s) => ({ ...s, proofs: s.proofs.map((q) => ({ ...q, receipt: "../" + q.receipt })) })) }; fs.writeFileSync(out, JSON.stringify({ ...moved, composite_sha256: cs.compositeHash(moved), verification: _v }));
  f.push("CHO8 " + [turned.waits.map((w) => w.id + ":" + /makes m wait for it/.test(w.why)).join(","), Array.isArray(still) && still.some((e) => e.from === "web" && e.to === "lib"), co.joinCalls(uses, [...uses, { ...uses[0], to: "api" }]).length, (await vc.verifyReceipt(out)).reasons[0]].join(" "));
  const says = JSON.stringify({ ...JSON.parse(fs.readFileSync(one, "utf8")), verdict: "FAILED" }), other = { ...body, steps: body.steps.map((s) => ({ ...s, proofs: s.proofs.map((q) => (q.part === "w" ? { ...q, receipt_sha256: require("node:crypto").createHash("sha256").update(says).digest("hex") } : q)) })) };
  fs.writeFileSync(one, says); fs.writeFileSync(out, JSON.stringify({ ...other, composite_sha256: cs.compositeHash(other), verification: { jwt: null } }));
  f.push("CHO9 " + (await vc.verifyReceipt(out)).reasons[0]); }

for (const l of f) console.log(l);
process.exit(0);
MP2JS
cat > "$T/mpb.js" <<'MPBJS'
const ROOT = process.env.ROOT, D = process.env.MP_DIR;
const ir = await import(ROOT + "/loki-ts/src/commands/issues_run.ts"), dr = await import(ROOT + "/loki-ts/src/plan/driver.ts"), rg = await import(ROOT + "/loki-ts/src/plan/record.ts"), ev = await import(ROOT + "/loki-ts/src/engine10/events.ts");
const fs = require("node:fs"), cp = require("node:child_process");
const g = (d, ...a) => cp.execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = (name) => { const R = D + "/" + name; fs.rmSync(R, { recursive: true, force: true }); fs.mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid"); fs.writeFileSync(R + "/README.md", "r\n"); g(R, "add", "README.md"); g(R, "commit", "-q", "-m", "base"); return R; };
const S = (id, more = {}) => ({ id, title: "part " + id, acceptance: ["own check of " + id], depends_on: [], files: [id + ".txt"], ...more });
const mkPlan = (seq) => async (o) => ({ wave: o.program.wave, dropped: [], parent: {}, ...seq.shift() });
const runner = async (task, o) => { const issue = JSON.parse(fs.readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)[1], runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd;
  const tagged = issue.body.split("\n").filter((l) => /^- \[L\d+\] /.test(l)).map((l) => l.slice(2)); const dir = cwd + "/.loki/runs/" + runId; fs.mkdirSync(dir, { recursive: true });
  new ev.EventLog(dir + "/events.jsonl", runId).append("run.completed", null, { verdict: "VERIFIED" });
  fs.writeFileSync(cwd + "/" + id + ".txt", id + "\n"); g(cwd, "add", id + ".txt"); g(cwd, "commit", "-q", "-m", "part " + id);
  fs.writeFileSync(dir + "/receipt.json", JSON.stringify({ verdict: "VERIFIED", head_sha: g(cwd, "rev-parse", "HEAD"), checks: [], proof: JSON.parse(process.env.SHOWN_PROOF), issue_acceptance: tagged.map((l) => ({ line: l, status: "met" })) })); fs.writeFileSync(dir + "/loki-proof.sh", "true\n");
  return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.5, runId }; };
const reprove = async (tree, runDir) => { const rows = JSON.parse(fs.readFileSync(runDir + "/receipt.json", "utf8")).issue_acceptance; const lines = {}; rows.forEach((r, i) => { lines[String(i + 1)] = { proved: 1, failed: 0 }; }); return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const R = repo("base1"), goal = "baseline two parts", out = [];
const rc = await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env, HOME: process.env.MP_HOME || process.env.HOME, LOKI_EPIC_PARALLEL: "1" },
  inject: { read: async () => ({ lines: ["a works", "b works"], reading: { source: "goal", job: null, assumptions: [] }, questions: [] }), askPerson: null, plan: mkPlan([{ kind: "wave", orders: [S("a", { lines: ["L1"] }), S("b", { lines: ["L2"], depends_on: ["a"] })] }, { kind: "complete", account: "done" }]), runner, out: (s) => out.push(s), verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), runTests: () => 1, reprove, runCheck: async () => ({ exitCode: 0 }) } });
const norm = (s) => s.replace(/e10-[0-9]{8}T[0-9]{6}Z?-[0-9a-f]+/g, "<RUN>").split(D).join("<D>").split(process.env.MP_HOME || process.env.HOME).join("<H>").replace(/[0-9a-f]{40,64}/g, "<SHA>").replace(/[0-9a-f]{12,16}/g, "<S12>").replace(/\d{4}-\d\d-\d\dT[0-9:.]+Z/g, "<T>").replace(/\d{8}T\d{6}Z?/g, "<TS>").replace(/e10-[A-Za-z0-9-]+/g, "<RUN>").replace(/"pid": \d+/g, '"pid": 0').replace(/"pid_start": ("[^"]*"|null)/g, '"pid_start": ""').replace(/"host": "[^"]*"/g, '"host": ""').replace(/^Time: .*$/gm, "Time: <t>");
const q = rg.readProgram(R, goal);
const all = norm(String(rc) + "\n" + out.join("") + "\n" + JSON.stringify(q.rec, null, 1));
console.log("MPR0 " + require("node:crypto").createHash("sha256").update(all).digest("hex"));
process.exit(0);
MPBJS
MP2="$(cd "$T/mp2" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE -u LOKI_PR_BOT_TOKEN -u LOKI_BUDGET_LEDGER GIT_CONFIG_GLOBAL=/dev/null ROOT="$ROOT" MP_DIR="$T/mp2" bun --no-env-file --config=/dev/null "$T/mp2.js" 2>&1)"
MPB="$(cd "$T/mpb" && env -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE GIT_CONFIG_GLOBAL=/dev/null LOKI_JUDGE=off ROOT="$ROOT" MP_DIR="$T/mpb" bun --no-env-file --config=/dev/null "$T/mpb.js" 2>&1)"
grep -qxF 'MPR0 993283cdfb8bed97d69ea826e61df83769aa89167638cab2835c1256b049a764' <<< "$MPB" \
    && ok "program MPR0: a single-repository program's record and output are byte for byte the pinned ones (normalised for paths, shas, times and run ids)" || bad "MPR0: $(grep '^MPR0 ' <<< "$MPB" || printf '%s' "$MPB" | tail -5)"
grep -qxF 'MPR4 0 a+b true lib true true true true true true true true true true true urls ["lib"]' <<< "$MP2" \
    && ok "program MPR4: part b in a second repository waits for part a in the first, each runs in a worktree of its own repository, lands on that repository's own program branch, and each repository gets its own pull request; neither checkout moves; the account gives each repository's label and the merge order" || bad "MPR4: $(grep '^MPR4 ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR4b true true true true' <<< "$MP2" \
    && ok "program MPR4b: each repository's pull request has its own body (its own label sentence, branch and target) with the repositories listed and no local path" || bad "MPR4b: $(grep '^MPR4b ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR4s .:1/1:pr,lib:1/1:pr true true true' <<< "$MP2" \
    && ok "program MPR4s: loki status lists the program's repositories with branch, tip, parts done, label tree and pull request, and each part's repository" || bad "MPR4s: $(grep '^MPR4s ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR4c 130 true 0 done true' <<< "$MP2" \
    && ok "program MPR4c: --repo folders are kept in the record, so a later start of the same program without the flag still finds the repository" || bad "MPR4c: $(grep '^MPR4c ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR5 6 true [".","lib2"] proven .+lib2 true open true done,done,done true true' <<< "$MP2" \
    && ok "program MPR5: a line that needs both repositories is green only with both final trees side by side; a line that needs a repository with no final tree stays open, so the program is NOT PROVEN with every part VERIFIED and landed" || bad "MPR5: $(grep '^MPR5 ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR5b proven none true true true false' <<< "$MP2" \
    && ok "program MPR5b: a program stopped before any closing check shows a line that needs both repositories as open (green on one tree only), and no repository reads VERIFIED" || bad "MPR5b: $(grep '^MPR5b ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR6 true 130 held true ran-after 0 done true true true' <<< "$MP2" \
    && ok "program MPR6: a repository Loki cannot find holds the program with the answer command and runs nothing; after the answer (as loki answer writes it) names a checkout, a start lands the part there" || bad "MPR6: $(grep '^MPR6 ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR7 2 true 2 true true' <<< "$MP2" \
    && ok "program MPR7: --repo naming a linked worktree or a missing folder is refused before any record is written" || bad "MPR7: $(grep '^MPR7 ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
grep -qxF 'MPR9 true true lib [".","lib"] true' <<< "$MP2" \
    && ok "program MPR9: a single-repository planner brief is the pinned one (both rounds); with another repository it names it; the parser keeps repo and needs and refuses a repo that is not a name" || bad "MPR9: $(grep '^MPR9 ' <<< "$MP2" || printf '%s' "$MP2" | tail -5)"
mp2is() { grep -qxF "$1" <<< "$MP2" && ok "$2" || bad "${1%% *}: $(grep "^${1%% *} " <<< "$MP2" || printf '%s' "$MP2" | tail -5)"; }
# Plants, each seen red and put back: change_order.ts orderParts returns the parts as given (CHO1); plan/integrate.ts closeOnFinal checks a caller only with the
# old interface still there (CHO2, CHO4); composite_seal.ts verifyProgramComposite skips the receipt hashes (CHO3); programHolds ignores the interface tests
# (CHO4) or the calls no check covers (CHO6); orderParts never holds a contract part (CHO5); plan/driver.ts programAccount leaves joint_holds out (CHO7);
# orderParts without the early check, tracesIn without its catch, programShapeOk without relOk (CHO8); verifyProgramComposite never reads the receipt's own label (CHO9).
mp2is 'WS1 0 2 true [["claude","development",4],["claude","development",2.75]] VERIFIED VERIFIED base,final,without,without price/api,stock/api true' "workspace: pinned planner and two workers share the cap, prove both service changes and sign their joint observations"
mp2is 'WS2 2 2 true true' "workspace: the goal cannot resume against different inputs or publish under another provider"
mp2is 'WS3 130/1/0 130/0/0 130/1/0' "workspace: missing planner cost, damaged ledger or exhausted cap starts no worker"
mp2is 'WS13 1 1 3.75 held false true' "workspace: the only worker gets the remaining allowance and an unknown price stops the next one"
mp2is 'WS15 2 true false' "workspace: an unpriced attempt still stops a resume, without claiming that the ledger decreased"
mp2is 'WS16 true true true true true true true true' "workspace: an untouched worker verifies a new note on resume. Tests, agent instructions, links, executables and overlapping work keep the planned base"
mp2is 'WS4 2 true true' "workspace: --fresh never renames a branch in an unrelated checkout from an edited record"
mp2is 'WS5 2 main unrelated' "workspace: a recorded integration path may not redirect a reset to another checkout"
mp2is 'WS6 0 true true false false' "workspace: home-only work is signed, a missing statement or moved untouched member blocks delivery"
mp2is 'WS7 2 true' "workspace: a truncated ledger on resume refuses before planning"
mp2is 'WS8 false false false false 2 true' "workspace: delivery checks the configured evidence and retry cannot sign mutable progress again"
mp2is 'WS9 0 true true' "workspace: a finished goal is read from its original signed statement without planning again"
mp2is 'WS10 true true true true' "workspace: failure to move a later branch restores the whole open goal"
mp2is 'WS12 true true true true' "workspace: an interrupted archive can only finish under the same stamp with an explicit fresh start"
mp2is 'WS11 true true true true true' "workspace: fresh runs put the contract branch, checks and ledger aside together"
mp2is 'CHO11 0 VERIFIED VERIFIED VERIFIED lib75>web75>.>lib75~contract 15 5 lib75~contract>.>web75>lib75' "change order CHO11: a named workspace runs both tracked scripts and signs the tested forward and reverse order"
mp2is 'CHO1 0 x+w+m+c true true lib71>web71>.>lib71~contract lib71~contract>.>web71>lib71' "change order CHO1: a library and two callers planned backwards run expand, migrate (the caller others call first), contract; the planner was told the calls and owners; the old interface goes on a branch of its own; the rollback order is the deploy order turned around"
mp2is 'CHO2 VERIFIED true L2:true,L3:true,L4:true,L5:true,L6:true,L7:true true 4 true true' "change order CHO2: each step has its own proof and owner, each caller passed with and without the old interface, one pull request per repository and a draft for the contract step"
mp2is 'WS14 false true true' "workspace: a local statement counts changes without claiming any pull requests"
mp2is 'CHO10 0 1 true true true' "change order: two changes and one local pull request, with the other explicitly unopened"
mp2is 'CHO3 VERIFIED TAMPERED TAMPERED true' "change order CHO3: one signed statement covers every pull request and is in each body; a changed label or a swapped receipt is found"
mp2is 'CHO12 string VERIFIED NOT_PROVEN 0' "change order CHO12: a statement as an older writer signed it, with no proof records, still verifies, and its outcome stays NOT PROVEN"
mp2is 'CHO4 6 NOT_PROVEN lib72=VERIFIED,web72=NOT_PROVEN,.=VERIFIED,lib72~contract=VERIFIED true true' "change order CHO4: one caller that breaks once the old interface is gone holds the statement"
mp2is 'CHO5 x+m held true NOT_PROVEN true' "change order CHO5: the old interface is not removed while a repository that uses it has not migrated"
mp2is 'CHO6 NOT_PROVEN VERIFIED VERIFIED NOT_PROVEN' "change order CHO6: a call between two changed repositories that no check covers holds the statement, and so does a proof that is not VERIFIED"
mp2is 'CHO7 6 NOT_PROVEN true true true 4' "change order CHO7: what holds the statement holds the outcome of the goal, its exit code and its pull requests"
mp2is 'CHO8 c:true true 2 composite: body malformed' "change order CHO8: a plan that makes a caller wait for the removal holds the removal; a damaged traces file hides no manifest call; a receipt path outside the folder is refused"
mp2is 'CHO9 composite: the receipt of part w does not say VERIFIED' "change order CHO9: a statement cannot give a receipt a better label than its own"
grep -q 'else if (a === "--repo" || a.startsWith("--repo="))' "$ROOT/loki-ts/src/engine10/supervisor.ts" && grep -q 'give it with --program' "$ROOT/loki-ts/src/engine10/supervisor.ts" \
    && grep -qF -- '--repo) passthru+=(--repo "$val")' "$ROOT/autonomy/route.sh" && grep -q ' --limit --repo --source "' "$ROOT/autonomy/route.sh" && grep -q 'str("--repo", "<dir>", "Experimental. With --program' "$ROOT/loki-ts/src/cli/registry.ts" \
    && ok "program MPR8: --repo crosses the shell router (with its value), the registry (experimental) and the supervisor, which refuses it without --program" || bad "program MPR8: --repo wiring missing"

# What loki status says about a program (tests/min/fixtures/program-status.ts): S1 its pull request, S2 a part's label is the verdict of a receipt that
# verifies, S3 the JSON keeps every field it had, S4 a stopped goal stays in sight, S5 each goal line by name. Real sealed, signed receipts in a throwaway HOME (the fixture makes a signing key and refuses to run in any other).
echo "TEST: loki status on a program (program-status.ts)"
mkdir -p "$T/ps/home"
PSO="$(cd "$T/ps" && env -u LOKI_DIR -u LOKI_NO_RESUME -u LOKI_NONINTERACTIVE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_RECEIPT_SIGNING_KEY_FILE -u LOKI_RECEIPT_RETIRED_PUBKEYS GIT_CONFIG_GLOBAL=/dev/null HOME="$T/ps/home" \
    ROOT="$ROOT" PS_T="$T/ps" ${TO[@]+"${TO[@]}"} bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/program-status.ts" 2>&1)"; PSRC=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$PSO"
[ "$PSRC" -eq 0 ] && [ "$(grep -c '^  PASS: ' <<< "$PSO")" -eq 26 ] || bad "program status: the fixture did not finish its 26 legs (exit $PSRC): $(tail -5 <<< "$PSO")"

# The pull request stage and the code hosts (tests/min/fixtures/pr-host.ts): GitHub keeps its road, an origin on another host goes through its adapter.
echo "TEST: the pull request stage on another code host (pr-host.ts)"
mkdir -p "$T/ph/home"
PHO="$(ROOT="$ROOT" PH_T="$T/ph" HOME="$T/ph/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/pr-host.ts" 2>&1)"
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$PHO"
[ "$(grep -c '^  PASS: ' <<< "$PHO")" -eq 20 ] || bad "pull request on another host: expected 20 legs: $(tail -5 <<< "$PHO")"

# How a change fits together, in the pull request (tests/min/fixtures/explain.ts), and what the review of a run that goes on reads (tests/min/fixtures/review-since.ts).
echo "TEST: the change explained (explain.ts)"
mkdir -p "$T/explain/home" "$T/explain/work"
EXP="$(env HOME="$T/explain/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/explain.ts" "$ROOT" "$T/explain/work" 2>&1)"
while IFS= read -r l; do case "$l" in "PASS "*) ok "${l#PASS }" ;; "FAIL "*) bad "${l#FAIL }" ;; esac; done <<< "$EXP"
[ "$(grep -c '^PASS ' <<< "$EXP")" -eq 22 ] || bad "explain: expected 22 legs: $(tail -5 <<< "$EXP")"
echo "TEST: a later review reads only what moved (review-since.ts)"
mkdir -p "$T/rsince/home"
RSO="$(env HOME="$T/rsince/home" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/review-since.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do case "$l" in "PASS "*) ok "${l#PASS }" ;; "FAIL "*) bad "${l#FAIL }" ;; esac; done <<< "$RSO"
[ "$(grep -c '^PASS ' <<< "$RSO")" -eq 3 ] || bad "review since: expected 3 legs: $(tail -5 <<< "$RSO")"

# ---- LANE 1 legs (12.0.0) begin ----
# ---- LANE 1 legs (12.0.0) end ----

# ---- LANE 2 legs (12.0.0) begin ----
# ---- LANE 2 legs (12.0.0) end ----

# ---- LANE 3 legs (12.0.0) begin ----
# ---- LANE 3 legs (12.0.0) end ----

# ---- LANE 4 legs (12.0.0) begin ----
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

# ---- The plan that waits without a terminal (LOKI_PLAN_WAIT) and its Hub routes: driver tests/min/fixtures/plan-wait.ts; the planner and the part runner are stubs ----
mkdir -p "$T/plan-wait/home"
plan_wait_rc=0
res="$(cd "$T/plan-wait" && env HOME="$T/plan-wait/home" GIT_CONFIG_GLOBAL=/dev/null bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/plan-wait.ts" "$ROOT" "$T/plan-wait" 2>&1)" || plan_wait_rc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "plan-wait: ${l#PASS }" ;; FAIL\ *) bad "plan-wait: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "plan-wait driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    plan_wait_fail="$(grep -c '^FAIL ' <<< "$res" || true)"
    plan_wait_interrupted=false
    [ "$plan_wait_rc" -lt 128 ] || plan_wait_interrupted=true
    receiver_sealed=false
    if [ "$plan_wait_rc" = 0 ] && [ "$plan_wait_fail" = 0 ] &&
        [ "$(grep -Fxc 'PASS W5writers delegated build needs both approved writer trees before a signed local result' <<< "$res" || true)" = 1 ]; then
        receiver_sealed=true
    fi
    printf 'ENTERPRISE_RECEIVER_CLI_PLAN {"rc":%s,"fail_count":%s,"interrupted":%s,"complete":%s,"receiver_sealed":%s}\n' \
        "$plan_wait_rc" "$plan_wait_fail" "$plan_wait_interrupted" "$receiver_sealed" "$receiver_sealed"
    [ "$receiver_sealed" = true ] || bad "read-only receiver CLI seal and refusal cases did not complete"
fi

# ---- A part in another repository with remote parts (plan/driver.ts): source rows, and remotePlace on a real checkout ----
D="$ROOT/loki-ts/src/plan/driver.ts"
# red when: the old refusal, or the one for this checkout only, is put back in attempt()
if grep -qE 'remote parts run only in (the home repository|this checkout)' "$D"; then bad "parts-there: a part of another repository is refused again"; else ok "parts-there: a part of another repository is not refused"; fi
# RP15 above exercises member checkout and dispatch on a real in-process Hub.
# red when: the origin of another repository is read again before each part (places is not asked first)
if grep -qF 'places.get(c.name) ?? await remotePlace(c.dir)' "$D"; then ok "parts-there: the origin of the part's repository is read once"; else bad "parts-there: the origin of the part's repository is read again for each part"; fi
# red when: writing the links marks a pull request ready, or rewrites one this call did not push
if grep -qF 'pinnedOrigin: pub.origin, keepDraft: true });' "$D" && [ "$(grep -cF 'if (pub.ok) linked.push(' "$D")" = 2 ]; then ok "parts-there: writing the links changes no draft state and only pull requests just pushed"; else bad "parts-there: writing the links can change more than the text"; fi
# red when: settle measures a remote part in the home checkout (o.repoDir returns)
if grep -qF 'safeGit(wt ?? c.dir, ["diff"' "$D"; then ok "parts-there: a remote part is measured in its own checkout"; else bad "parts-there: a remote part is measured elsewhere"; fi
# red when: the item is sent with the home repository's name (rm.repo returns)
if grep -qF 'repo: place.repo' "$D"; then ok "parts-there: the item names the part's repository"; else bad "parts-there: the item names another repository"; fi
# red when: repoAccount writes an address without the https test
if grep -qF 'return /^https:\/\/\S+$/.test(url) ? `${line}; pull request ${url}` : line;' "$D"; then ok "parts-there: only an https address is written"; else bad "parts-there: an address is written without the https test"; fi
mkdir -p "$T/parts-there"
# red when: remotePlace names a repository by anything but the hash of its origin (a path origin) or its GitHub owner/repo
res="$(cd "$T/parts-there" && git init -q a && git -C a remote add origin "$T/parts-there/a.git" && git init -q b && git -C b remote add origin https://github.com/Acme/Api.git && env HOME="$T/parts-there" bun --no-env-file --config=/dev/null -e 'const d = await import(process.argv[1]); const { createHash } = await import("node:crypto"); const a = await d.remotePlace(process.argv[2] + "/a"), b = await d.remotePlace(process.argv[2] + "/b"); console.log([a.origin === process.argv[2] + "/a.git" && a.repo === "origin.local/" + createHash("sha256").update(a.origin).digest("hex").slice(0, 16), b.repo].join(" "))' "$D" "$T/parts-there" 2>&1)"
if [ "$res" = "true acme/api" ]; then ok "parts-there: remotePlace gives the origin and the queue name"; else bad "parts-there: remotePlace gave $res"; fi

# ---- A group resume never crosses milestones (features/speed/run_group.ts findResumable) ----
# Every milestone's units are u1..uN, so milestone 2 used to resume milestone 1's group as a "revised spec" and could end without building anything.
# red when: findResumable takes a revised spec on unit ids alone, or route.ts stops passing the milestone to the group runner
mkdir -p "$T/msres/cache"
git init -q -b main "$T/msres/r" && git -C "$T/msres/r" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m base && git -C "$T/msres/r" remote add origin https://github.com/acme/one.git
printf '## Milestone 1\n- add alpha\n\n## Milestone 2\n- add beta\n' > "$T/msres/r/prd.md"
res="$(cd "$T/msres/r" && env GIT_CONFIG_GLOBAL=/dev/null ROOT="$ROOT" MS_T="$T/msres" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT + "/loki-ts/src/features/speed/", { runGroup } = await import(R + "run_group.ts"), { maybeRunGroup } = await import(R + "route.ts");
const env = { PATH: process.env.PATH, HOME: process.env.MS_T, LOKI_CACHE_ROOT: process.env.MS_T + "/cache" }, ids = [];
const launch = async (argv) => { ids.push(argv[argv.indexOf("--group") + 1]); return { code: 1, stdout: "" }; };
const seal = { receiptSha256: () => "", verifyReceipt: async () => ({ verdict: "NOT_PROVEN", reasons: [] }) };
const seen = [], group = async (dag, ctx) => { seen.push({ dag, ctx }); await runGroup(launch, dag, { ...ctx, say: () => {} }); return 0; };
await maybeRunGroup("./prd.md", process.cwd(), env, { group, seal, stderr: () => {}, listFiles: () => [], select: () => [] });
const one = seen[0];
await runGroup(launch, one.dag, { ...one.ctx, spec: one.ctx.spec + "\nA note.", say: () => {} });
Bun.spawnSync(["git", "checkout", "-q", "-b", "loki/group-" + ids[0]]); // as a failed suite leaves it
const edited = { ...one.dag, units: one.dag.units.map((u) => ({ ...u, items: u.items.map((x) => x + " now") })) };
await runGroup(launch, edited, { ...one.ctx, spec: one.ctx.spec.replace("add alpha", "add alpha now"), say: () => {} });
console.log([ids.length, ids[0] === ids[1], ids[0] === ids[2], ids[0] === ids[3]].join(" "));
' 2>&1)"
if [ "$res" = "4 false true true" ]; then ok "milestones: milestone 2 gets its own group, and a revised milestone 1 still resumes its own, its items edited on its checked-out branch too"; else bad "milestones: group resume across milestones gave $(printf '%s' "$res" | tail -3 | tr '\n' ' ')"; fi

# ---- Unused size helpers stay out ----
if grep -q "concernsData" "$ROOT/loki-ts/src/engine10/sizing.ts"; then bad "judged-size: concernsData is back with no caller"; else ok "judged-size: concernsData stays deleted"; fi

finish
