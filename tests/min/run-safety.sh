#!/usr/bin/env bash
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then
    LOKI_STACKS_REQUIRE=1; export LOKI_STACKS_REQUIRE
fi

# Internal fixture utility: copy an explicitly provided, already installed tree.
stage_fixture_node_modules() {
    local slot="$1" dest="$2" package="$3" version="$4" executable="$5" typescript="${6:-}" source stage parent repo
    [ -n "${RV_PREINSTALLED_ROOT:-}" ] && [[ "$slot" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || return 1
    parent="$(CDPATH= cd -- "$RV_PREINSTALLED_ROOT" && pwd -P)" || return 1
    source="$(cd -- "$parent/$slot/node_modules" && pwd -P)" || return 1
    [ "$source" = "$parent/$slot/node_modules" ] || return 1
    if [ -n "$typescript" ]; then
        repo="$(CDPATH= cd -- "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)" || return 1
        [ "$typescript" = "$repo/loki-ts/node_modules/typescript" ] || return 1
    fi
    [ ! -e "$dest" ] && [ ! -L "$dest" ] || return 1
    # Audit relocatability and the required dependency graph using only installed manifests.
    FIXTURE_TREE="$source" FIXTURE_PACKAGE="$package" FIXTURE_VERSION="$version" \
        FIXTURE_BIN="$executable" FIXTURE_TYPESCRIPT="$typescript" \
        bun --no-install --no-env-file --config=/dev/null -e '
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
const { FIXTURE_TREE: root, FIXTURE_PACKAGE: name, FIXTURE_VERSION: pin, FIXTURE_BIN: bin, FIXTURE_TYPESCRIPT: tsc } = process.env;
const inside = (parent, path) => path.startsWith(parent + sep);
const manifest = path => JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
function audit(parent, path, reference) {
    const entries = readdirSync(path, { withFileTypes: true });
    if (reference && entries.length !== readdirSync(reference).length)
        throw new Error("TypeScript tree differs from the checkout");
    for (const entry of entries) {
        const child = join(path, entry.name);
        const pinned = reference && join(reference, entry.name);
        if (pinned) {
            const expected = lstatSync(pinned);
            if (entry.isSymbolicLink() || expected.isSymbolicLink() || entry.isDirectory() !== expected.isDirectory() ||
                (entry.isFile() && (!expected.isFile() || !readFileSync(child).equals(readFileSync(pinned)))))
                throw new Error("Conflicting TypeScript package: " + entry.name);
        }
        if (entry.isSymbolicLink()) {
            const target = readlinkSync(child);
            if (isAbsolute(target) || !inside(parent, resolve(path, target)) || !inside(parent, realpathSync(child)))
                throw new Error("Package symlink escapes staging source: " + child);
        } else if (entry.isDirectory()) audit(parent, child, pinned);
        else if (!entry.isFile()) throw new Error("Unsupported package entry: " + child);
    }
}
const visited = new Set();
function dependency(from, name) {
    if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) || name === "." || name === "..")
        throw new Error("Invalid dependency name");
    for (let path = from; inside(root, path); path = dirname(path)) {
        const candidate = join(path, "node_modules", name);
        if (existsSync(join(candidate, "package.json"))) return candidate;
    }
    return join(root, name);
}
function graph(path, expected, range) {
    const alias = /^npm:((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)@(.+)$/i.exec(range);
    if (alias) [, expected, range] = alias;
    const physical = realpathSync(path);
    if (!inside(root, physical)) throw new Error("Dependency outside staging source: " + expected);
    const pkg = manifest(physical);
    if (pkg.name !== expected || !Bun.semver.satisfies(pkg.version, range))
        throw new Error("Wrong pinned dependency: " + expected + "@" + range);
    if (visited.has(physical)) return;
    visited.add(physical);
    for (const [child, requirement] of Object.entries(pkg.dependencies ?? {}))
        if (!Object.hasOwn(pkg.optionalDependencies ?? {}, child)) graph(dependency(physical, child), child, requirement);
    for (const [child, requirement] of Object.entries(pkg.peerDependencies ?? {}))
        if (!pkg.peerDependenciesMeta?.[child]?.optional) graph(dependency(physical, child), child, requirement);
}
function launcher(path, pkg, binName) {
    const entry = typeof pkg.bin === "string" && basename(pkg.name) === binName ? pkg.bin : pkg.bin?.[binName];
    if (typeof entry !== "string" || isAbsolute(entry)) throw new Error("Missing package entry for " + binName);
    const file = realpathSync(resolve(path, entry));
    if (!inside(path, file) || !statSync(file).isFile()) throw new Error("Invalid package entry for " + binName);
    accessSync(file, constants.X_OK);
    return file;
}
function linkTo(path, expected) {
    if (realpathSync(path) !== expected) throw new Error("Runner does not resolve to the pinned package: " + path);
}
try {
    audit(root, root);
    const packagePath = realpathSync(join(root, name)), pkg = manifest(packagePath);
    if (pkg.version !== pin) throw new Error("Required exact " + name + "@" + pin);
    graph(join(root, name), name, pin);
    if (name === "vitest") {
        const vite = pkg.peerDependencies?.vite ?? pkg.dependencies?.vite;
        if (!vite) throw new Error("Vitest manifest does not declare Vite");
        graph(dependency(join(root, name), "vite"), "vite", vite);
    }
    linkTo(join(root, ".bin", bin), launcher(packagePath, pkg, bin));
    if (tsc) {
        const existing = join(root, "typescript"), fromTree = existsSync(existing);
        if (realpathSync(tsc) !== tsc || !lstatSync(tsc).isDirectory())
            throw new Error("Expected the checkout TypeScript tree");
        audit(tsc, tsc);
        const source = fromTree ? existing : tsc;
        if (fromTree) {
            if (!lstatSync(existing).isDirectory()) throw new Error("Linked TypeScript package");
            audit(existing, existing, tsc);
        }
        const pkg = manifest(source);
        if (pkg.name !== "typescript" ||
            pkg.version !== "5.9.3" || (pkg.bin?.tsc !== "./bin/tsc" && pkg.bin?.tsc !== "bin/tsc") || Object.keys(pkg.dependencies ?? {}).length)
            throw new Error("Expected flat repository TypeScript 5.9.3");
        for (const entry of ["lib/tsc.js", "lib/_tsc.js", "lib/typescript.js"])
            if (!statSync(join(source, entry)).isFile()) throw new Error("Missing TypeScript runtime: " + entry);
        const compiler = launcher(source, pkg, "tsc"), link = join(root, ".bin", "tsc");
        if (existsSync(link)) linkTo(link, compiler);
    }
} catch (error) {
    console.error(error.message);
    process.exit(1);
}
' || return 1
    # Publish the copied dependency tree only after all required tools are present.
    stage="$dest.staging"
    mkdir -m 700 "$stage" && cp -R "$source" "$stage/node_modules" || return 1
    [ -x "$stage/node_modules/.bin/$executable" ] || return 1
    if [ -n "$typescript" ]; then
        if [ ! -e "$stage/node_modules/typescript" ]; then cp -R "$typescript" "$stage/node_modules/typescript" || return 1; fi
        if [ ! -e "$stage/node_modules/.bin/tsc" ]; then ln -s ../typescript/bin/tsc "$stage/node_modules/.bin/tsc" || return 1; fi
        [ -x "$stage/node_modules/.bin/tsc" ] || return 1
    fi
    mv "$stage/node_modules" "$dest" && rmdir "$stage"
}
if [ "${1:-}" = "--stage-fixture-node-modules" ]; then
    shift
    [ "$#" = 5 ] || [ "$#" = 6 ] || exit 2
    stage_fixture_node_modules "$@"
    exit $?
fi
# Run safety: asking for help never starts a run, and a run never leaves the
# user's checkout somewhere surprising. Real bin/loki -> committed Bun bundle on
# throwaway repos, stub provider (tests/min/fixtures/e2e/bin/claude), throwaway
# HOME. Asserts:
#   1. every registered command and alias (loki-ts/src/cli/registry.ts plus the
#      autonomy/loki dispatch table) given --help, as separate words and as ONE
#      argument ("status --help"), exits without creating .loki/runs or moving
#      the checkout;
#   2. `loki status --help` prints the status help;
#   3. "status --help", "doctor --json", "config path" and
#      "route start fix-the-login-bug", each passed as one argument (the zsh loop
#      that started 10 real runs), start nothing and print help plus the goal hint;
#   4. a FAILED run and a SIGTERM-cancelled run both end with the checkout on the
#      branch it started on, the same `git status --porcelain` as before, the
#      user's untracked file byte-identical, and the run's change reachable on its
#      branch or in its bundle under .loki/runs/<id>/.
#   5. a FireLater#24-shaped vitest monorepo (backend/ and frontend/, page tests that
#      import the changed hook, some red on base, tracked legacy .loki files deleted,
#      started from a cancelled run's branch): the start line names main as the base;
#      page tests run in one vitest process per package; the base-red page tests are
#      known red and never fix-round input; a Wall-only failure gets one fix round and
#      is delivered NOT PROVEN; the checkout returns with the same porcelain (no Wall
#      file left untracked); unit-level, run end removes only its own untracked Wall
#      files whose bytes match the receipt.
#   6. FireLater#21-shaped runs (the root runs no tests, a task naming frontend/src/lib/api.ts, 2 page tests that import it
#      red on base): failing the same way they feed one fix round, then are pre-existing and the run is NOT PROVEN naming
#      them, also when the fix session answers LOKI_SPEC_CONFLICT; a change that makes one throw a new error (same id) is
#      never excused, from a task naming api.ts or naming no file (never VERIFIED); real vitest 5.0.5 output of that
#      case is a different error to sameErrors; unit-level, a test of a named file's stem stays the task's own, an
#      ignored .next/package.json is not test configuration, and a FAILED split's Reason names its PRs.
#   7. the FireLater#21 shapes on real vitest 2.1.9 and 5.1.0 (preinstalled trees required in offline release runs): same-error
#      page tests delivered NOT PROVEN; a backend-only change with the frontend suite red on base excused by its recorded errors;
#      a TypeError under a base-red id never excused; a full-suite-only test whose error changed blocks (ids alone never excuse).
#   8. USAGE-LIMIT: a session that hits a provider usage limit (stub: the weekly-limit line on stderr, exit 1) in a fix round or in
#      implement pauses the run: outcome CANCELLED with the limit and its reset on one Reason line, the cut stage records no result
#      (no fix round counted), commit and seal never run, no receipt; the next loki start of the same task resumes it to VERIFIED.
#      Unit-level: the SDK parser's engine-only usage-limit line, agent text cannot forge it, no quota wait or rerun.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. loki-ts/src/engine10/supervisor.ts: drop the refuseCommandGoal line, so a
#      quoted command reaches the engine as goal text (checks 1 and 3 fail).
#   2. loki-ts/src/engine10/supervisor.ts: drop the commitUnsealedWork line, so a
#      cancelled run leaves its edit uncommitted and the checkout stays on the
#      run branch (check 4, SIGTERM case, fails).
#   3. loki-ts/src/util/base_guard.ts returnCheckout: refuse on any tracked change again
#      (drop the .loki/ exception); the mono checkout and porcelain checks fail.
#   4. loki-ts/src/util/base_guard.ts finishRunBranch: drop the removeOwnWallFiles call, and
#      make removeOwnWallFiles skip the hash check; the Wall cleanup check fails.
#   4u. loki-ts/src/engine10/machine.ts sessions.run: drop the limitCtl.abort() after a usage limit (rebuild dist); the fix
#      run ends STALLED with a fix round counted, and the outcome, cut and resume checks of check 8 fail.
#   4v. loki-ts/src/runner/sdk_stream_parser.ts: drop the usage-limit line on the rate_limit frame; the parser unit check fails.
#   4c. loki-ts/src/e10ext/commit_filter.ts commitUnsealedWork: keep only the ls-files list (drop
#      the staged-deletion list); the WIP commit check fails.
#   5. loki-ts/src/util/conflict_resume.ts wallConflictDefects: return null unless
#      implement.exit is spec_conflict (the v11.117.0 rule); the mono NOT PROVEN and set-aside
#      checks fail.
#   6. loki-ts/src/engine10/stages/verify.ts: drop knownRed from the failures_grouped filter;
#      the mono fix-input check fails. Set LOKI_E10_VERIFY_BATCH=0 in the run: the one-process
#      check fails.
#   7. loki-ts/src/engine10/stages/verify.ts vitestBatch: vouch for a pass on assertions alone (drop the
#      status "passed" check); the batch check fails (a throwing afterAll is recorded as a pass).
#   8. verify.ts vitestBatch: drop the UNHANDLED_RE check; the batch check fails on the mixed
#      pass/fail/unhandled case (a failed file explains the exit, so only the banner catches it).
#   9. loki-ts/src/util/conflict_resume.ts wallFailures: ignore strict (skip the full suite on the
#      Wall-only path); the delivery check fails. Skip the restore after a failed re-verify: it fails too.
#  NRM1. commit_filter.ts dropSet: restrict the lockfile rule to st === "A" again; the lockfile check fails. Make manifestChanged
#      compare dirname equality only (drop the descendant clause); the workspace-member case fails.
#  NRM4. commit_filter.ts taskWantsLockChange: delete the lockfile-conflict and reinstall-fix clauses; 'resolve the lockfile merge conflict' drops. Loosen the conflict clause to bare `conflict`; 'resolve the merge conflict in the parser' ships.
#  NRM3. commit_filter.ts dropSet: ignore the task (drop the taskWantsLockChange clause); the task-aware lockfile check fails.
#  GB1. commit_filter.ts dropSet: drop `|| art.has(f)`; the build-artifact check fails (web/dist, build/, *.pyc, *.tsbuildinfo and the ignored log ship).
#  GB2. commit_filter.ts buildArtifacts: skip the dirTracked check (always drop under an output dir); the tracked dist/ case fails.
#  RD1. commit_filter.ts regenDrops: `return [];` first; the RD check fails (the doc only a check run rewrote ships).
#  SD1. commit_filter.ts commitUnsealedWork: drop `...regenWip.filter(...)` from churn; the SD WIP commit leg commits the snapshot and the cache file.
#  SD2. commit_filter.ts regenDrops: delete `if (st === "A") return true;`; the SD drop leg keeps the components cache file.
#  SD3. commit_filter.ts guardRegenDrops: `if (true) return { dropped: picked, kept: [] };`; the SD guard leg drops the cache a test needs.
#  SD4. seal.ts targetedBreak: `return false;` in place of `return ran === 0;`; the SD drop leg reads nothing-ran as no break.
#  DN1. commit_filter.ts needDrops: `return [];` first; the DN check fails (the reformatted generated file and the drive-by suppression edit ship).
#  RO1. commit_filter.ts dropSet: `if (false) for (const f of runOutputs(` ; the RO check fails (nested .loki, test-results, JUnit reports ship) and so does GB's =0 leg.
#  SG4. commit_filter.ts commitUnsealedWork: remove the churn block; the WIP commit carries pnpm-lock.yaml again.
#  SG5. check_result.ts commandFor: drop the rootProjectsBreakSite null; the workspace command runs from packages/a and fails (No projects were found).
#  SG6. failures.ts idNamesFile: return id.includes(f) only; the root-run failure leg fails (the project-prefixed id names no file).
#  SG7. commit_filter.ts commitUnsealedWork: drop the rmSync loop; the run-created lockfile stays untracked after the checkout. taskWantsLockChange: re-add the bare `lock` noun; 'refresh the page when the lock icon is clicked' ships its lockfile.
#  NRM2. repo_profile.ts detectFormatters: drop the biome entry; the formatter check fails.
#  J1. repo_profile.ts runFormattersRecord: drop the base-clean comparison; the J1 formatter leg formats b.py and fails.
#  FF1. repo_profile.ts pickRunnable: `return fm;` first (never try a fallback); the FF leg formats nothing in both repos and fails.
#  J2. commit_filter.ts commitUnsealedWork: exempt Wall files from the churn reset again; the J2 WIP commit leg commits loki_wall_w.test.ts by default.
#  10. verify.ts sameErrors: excuse every known-red id whatever its first error; the delivery check fails.
#  11. loki-ts/src/engine10/machine.ts: break after one Wall-only round whatever wallSignature says; the
#      mono2 two-round check fails.
#  12. conflict_resume.ts wallOnlyAfterFix: demand a passing own test in a quick re-verify too (the pre-L025 rule); the
#      mono NOT PROVEN and set-aside checks fail. Ignore carried groups in a quick re-verify: the delivery check fails.
#  13. conflict_resume.ts deliverOverWallConflict: drop the every-failing-check-is-excused condition; the delivery check fails
#      (a known-red check failing differently is delivered).
#  14. deliverOverWallConflict: skip the mode, tail or restored-event restore (each alone); the delivery check fails.
#  15. verify.ts errorsById: map every number to N again; or sameErrors: compare only ids with a head line; the delivery check fails.
#  16. verify.ts feedsFixRound: leave out every known-red check (not only same-error ones); the delivery check fails.
#  17. conflict_resume.ts wallFailures: excuse every known_red_checks entry again; the delivery check fails.
#  18. verify.ts errorsById: keep one error line per id (last wins) instead of the sorted multiset; or let a FAIL line take the
#      next FAIL line as its error; the delivery check fails (the test.each regression reads as the same error).
#  19. verify.ts attribute call: pass `suite` with no `rerun` marker, or subtractBase leaves `compared` empty (ids only, also when the base rerun showed another error); mono3 unnamed is delivered with p1 excused.
#  20. verify.ts: with LOKI_E10_COLLATERAL_BASELINE=0, excuse collateral same-error checks at once (no fix round first); mono3 same0 runs 0 fix rounds.
#  20f. repo_profile.ts collateralOnBaseline: return true whenever the test file is unedited (no baseline comparison); mono3 changed is delivered with p1 excused.
#  20b. machine.ts: drop the onlyCollateralRed re-verify; mono3 conflict ends SPEC_CONFLICT.
#  20c. verify.ts collateralSame: take preRed.knownRed (ids only) instead of sameError; mono3 changed is delivered with p1 excused.
#  20d. repo_profile.ts attributeFullSuite: drop sameAsBase (ids only); real vitest p8 is delivered (both versions).
#  20e. base_guard.ts: drop .vitest-cache and the files-only find; real vitest 5.1.0 same is not delivered (base runs lose their deps).
#  20f. verify.ts subtractBase: compare raw ids (no comparableIds); real vitest 2.1.9 one is not delivered.
#  20g. verify.ts: compare only the checks the last verify fed to the fix round when deciding to rerun the full suite; real vitest p8new ends NOT PROVEN, not FAILED.
#  20h. failures.ts normError: normalize any quoted /token as a path; real vitest pathnorm is delivered NOT PROVEN.
#  20i. repo_profile.ts sameAsBase and verify.ts known-full-suite: ignore the Unhandled Errors block; real vitest unhandled is excused.
#  20j. base_guard.ts envChangedSince: skip the dependency listing; real vitest delpkg is delivered NOT PROVEN and the 6b unit check fails.
#  20k. base_guard.ts depsListing: drop the existsSync(Lib/site-packages) guard; on macOS the 6b .venv leg reads null (always withheld).
#  21. runner_config.ts hiddenConfigChanged: count every added ignored config again; the unit check fails on .next/package.json.
#  22. issues_epic.ts epicOutcome: drop the delivered-PR suffix of the Reason line; the unit check fails.
#  23. repo_profile.ts BASELINE_CMD_TIMEOUT_S back to 60, or attributeFullSuite without the base-run-incomplete line, or baselineSuites reusing a short-cut entry; the base budget unit check fails.
#  23b. repo_profile.ts: drop flaky_ids from the compared ids, skip the second base pass (runProbed), or drop the suite-red-at-base line, compare flaky ids by id only, skip the error compare in a suite red at base, drop errNamesChanged or the flaky NOT PROVEN line; the same unit check fails.
#  23c. repo_profile.ts whyFullSuiteNotExcused (or verify.ts not_excused, or seal.ts listing it): return [] or drop the changed-file / new-id / cut / error-text branch; the same unit check fails.
#  24. (fl24) util/base_guard.ts envChangedSince: drop the TOOL_OUTPUT_FILE skip (rebuild dist); mono3 buildinfo takes a fix round.
#  24b. (fl24) machine.ts: drop baseRedClaim from the fix-conflict re-verify (rebuild dist); mono3 envlocal0 ends SPEC_CONFLICT.
#  24c. (fl24) repo_profile.ts attributeFullSuite: drop quietAsBase, or failures.ts errorShape keeps :line:col; the fl24 unit's noise case fails. errorShape masking quoted values makes real vitest pathnorm deliver.
#  24d. (fl24) repo_profile.ts whyFullSuiteNotExcused: drop the blocked branch; the fl24 unit's blocked case fails.
#  24f. (fl24) repo_profile.ts attribute: read the suite baseline only for rerun "same" (rebuild dist); mono3 envlocal takes a fix round and the fl24 targeted unit's norerun case reads 0:2.
#  24h. repo_profile.ts baseRedByIdOn: default on again (anything but 0 reads true; rebuild dist): real vitest changed, p8 and pathnorm are sealed VERIFIED, unhandled
#       NOT PROVEN, mono3 changed NOT PROVEN, and the base budget unit (flaky-new-error, massive-new-error), the fl24 attribution unit (value, shape, names-file,
#       names-symbol) and the fl24 targeted unit (othererr) read excused. Or attribute's absent-rerun path drops sameWay: the targeted unit's othererr reads 2:0.
#  24g. (fl24) verify.ts attribute call: drop the depsAsIntake condition (rebuild dist); real vitest delpkg is delivered NOT PROVEN (p9, broken by the deleted package, has no parsed id and is suite-only).
#  CF1. (#761) select.ts carriedChecks: return the empty result at once (the quick re-verify result replaces the complete one; rebuild dist): real vitest
#       delpkg0 is delivered NOT PROVEN with no suite in the last verify, fixdel0 reads q_suite absent, and the carry unit fails.
#  CF5. verify.ts: `independent_fail: independentFail` without `|| carry.indep.length > 0` (rebuild dist): real vitest delpkg0 reads q_indep False.
#  CF4. verify.ts settle: compare the previous verify's checks with its carried entries (drop the `.filter((c) => !c.carried)`; rebuild dist): the stall
#       rerun of the full suite stops firing: real vitest fixstuck ends with its suite only carried ("suite_last fail carried").
#  CF2. verify.ts: build `pub` without `...carry.checks` (rebuild dist): real vitest delpkg0 is delivered NOT PROVEN and fixdel0 reads q_suite absent.
#  CF3. select.ts carriedChecks: keep a check the quick verify reran to a pass (drop `ran.has(c.name) ||`): the carry unit fails.
#  Since 11.221.0 a fix round that changes nothing ends fixing (a session-free re-verify only when every blocking check is a same-error collateral red):
#  fixstuck runs one round, so its CF4 reading above was measured before that release.
#  24e. repo_profile.ts sameUnattributableRed: drop the failing_shape comparison (the base-red-shape unit's new-failure case reads pre), or runOnce stops recording failing_shape (it reads noshape).
#  24f. repo_profile.ts exogenousState: drop the `baseOnly.length` return (the exogenous-red unit's opencode cell reads FAILED).
#  24g. repo_profile.ts attributedToChange: `!!a && a.names_changed` (the exogenous-red unit's compared cells read NOT PROVEN).
#  24i. repo_profile.ts exogenousState: drop the `the base run passed and the head run fails` return (the exogenous-red unit's green-base cells read NOT PROVEN).
#  24j. repo_profile.ts exogenousState: `baseRanTooFew(` without `!testsChanged &&` (the exogenous-red unit's grown-suite cell reads not comparable).
#  24k. repo_profile.ts exogenousState: drop the `headOnly.length` return (the exogenous-red unit's head-only load error cell reads NOT PROVEN).
#  24l. repo_profile.ts exogenousState: drop the `the base run passed but ran` line (the exogenous-red unit's green-base 10 of 400 cell reads FAILED).
#  24m. base_guard.ts depsGoneSince: `was.find((n) => have.has(n))` (the exogenous-red unit's gone-package cell names a package that is present).
#  24h. base_guard.ts linkWorkspaceMembers: `const refused: string[] = [];` in place of the filter that links (the base-tree-members unit's sibling cell reads no-deps).
#  24o. base_guard.ts toolOutputDir: `return true` for every dot-named directory (the tool-output-in-deps unit's emitted-declaration cell reads false).
#  P9. load_owner.ts externalMissing: ignore `provided` (the UNRUNNABLE-EXTERNAL tenacity/ cell returns ["tenacity"]: the change's own package untested would lift);
#      or repoProvides drops `<` from its path test (the absolute-path cell returns ["<repo>/dist/x.js"]: a repo file missing on both sides would lift).
#  P10. load_owner.ts externalMissing: base subset of head instead of set equality (the newdep cell returns ["mypy","newdep"]).
#  P11. repo_profile.ts couldNotRun: keep every candidate in a touched package (the non-external cell is listed: the founder rule is gone).
#  P12. verify.ts couldNotNotes: drop the externalCouldNotNotes entry, or externalCouldNotNotes returns [] (the external seal leg reads NOT PROVEN>NOT PROVEN although the check was listed).
#  P13. load_owner.ts harnessLoad: compute external without ownedOnBase's acceptance (on any load error): the named-changed-file cell gets a candidate (a false VERIFIED path through a load error the change caused).
#  HR1. util/safe_git.ts withTrackedRestored: drop the tracked.has(path) test (the HARNESS-RESTORE cell reads "mine" in place of "theirs"); or return before the restore loop (it reads the rewritten config).
#  RR1. proof_rerun.ts cachedRerun: drop the tree comparison (the RERUN-REUSE cell reads a reused result second, "[object Object]").
#  RB1. e10ext/stop_restore.ts resumeOrigBranch: return cur on the run branch too (the RESUME-BRANCH cell reads "loki/e10-x" first).
#  CP2. proof_rerun.ts failsWithoutChange: drop the readersCount test (the CHANGE-PROOF cell reads ["doc","unit"] first).
#  MW1. issues_run.ts managedCleanup: `worktree remove --force`; the MW argv leg fails (a remove ran with --force).
#  MW2. issues_run.ts managedCleanup: skip the pushed check (no ls-remote, no tip compare); the MW not_pushed and push_differs legs fail (both removed).
#  MW14. issues_run.ts finishManaged: always compare loki/<run id> (ignore continue.json); the MW continue leg fails (not_pushed, kept).
#  MW15. issues_run.ts managedCleanup: drop the satisfied path; the MW satisfied removal leg fails (no_pr, kept). Drop the HEAD-equals-base test: the
#        with-a-commit leg fails (removed).
#  MW16. issues_run.ts finishManaged: call managedCleanup whatever copyRun returned (drop the copy gate); the MW copy leg fails (the pushed and the
#        satisfied worktrees are removed with their .loki/runs/<id>). Make copyRun skip the read-back (events.jsonl size) check: the same leg still holds
#        through the unwritable dir, so the read-back is covered only by reading the code.
#  R7. issues_run.ts finishManaged: drop the managedTargetRefusal gate at its top; the MW gate leg fails (the other repository's worktree is removed).
#  R10. issues_run.ts copyRun: accept a "partial" copy again (r === "none"); the MW partial-copy leg fails (the worktree is removed).
#  R12. issues_run.ts finishManaged: fall through to the cleanup when the reaper cannot be spawned; the MW verify_running leg fails (removed).
#  MW6. issues_run.ts addManaged: put the worktree root outside <record>/worktrees (a temp-style dir); the MW removed leg fails (not_managed) and the
#       fixture stops before its last line.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: run safety (help never runs, the checkout always comes back)"

FIX="$ROOT/tests/min/fixtures/e2e"
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js" LOKI_NO_COMPLETIONS=1
export LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" PATH="$FIX/bin:$PATH"
unset LOKI_PROVIDER LOKI_ENGINE LOKI_MODEL_OVERRIDE LOKI_RECEIPT_SIGNING_KEY
export LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem"
TO=(); TOM=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 60) && TOM=(timeout 900) # TOM guards against a hang only: delpkg0 on a held-back CPU was still working at 300 s

new_repo() { # new_repo <dir>: fixture repo committed on main, checked out on branch "feature"
    cp -R "$FIX/repo" "$1"
    git -C "$1" init -q -b main
    git -C "$1" config user.name rs
    git -C "$1" config user.email rs@example.invalid
    git -C "$1" add calc.ts calc.test.ts bunfig.toml
    git -C "$1" commit -q -m base
    git -C "$1" checkout -q -b feature
}

# Units run concurrently (RS_JOBS at a time, default 4; 1 = one at a time). Each unit is a function run in its own subshell with its
# own output file and receipt key, so its fixtures never share state with another unit; the parent prints the outputs in dispatch
# order and adds up their PASS/FAIL lines, so the assertion set is the same as a serial run. A unit that never reaches its closing
# marker (killed, or an early exit) is a failure, never a silent loss of its assertions.
RS_JOBS="${RS_JOBS:-4}"
UNITS=()
unit_start() { # unit_start <name> <function> [args...]
    local name="$1"; shift
    case " ${RS_UNITS:-$name} " in *" $name "*) ;; *) return 0 ;; esac # RS_UNITS="crash usage" runs a subset (planting a defect)
    UNITS+=("$name")
    while [ "$(jobs -rp | wc -l | tr -d ' ')" -ge "$RS_JOBS" ]; do sleep 0.2; done
    (
        trap - EXIT
        export LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k-$name.pem"
        SECONDS=0
        "$@"
        echo "UNIT-DONE $name"
        [ -z "${RS_PROFILE:-}" ] || echo "UNIT-TIME $name ${SECONDS}s"
    ) >"$T/unit.$name.out" 2>&1 &
}
unit_report() { # print every unit's output in dispatch order and add its assertions to the totals
    local name p f
    wait
    for name in ${UNITS[@]+"${UNITS[@]}"}; do
        grep -v '^UNIT-DONE ' "$T/unit.$name.out"
        p="$(grep -c '^  PASS: ' "$T/unit.$name.out")"; f="$(grep -c '^  FAIL: ' "$T/unit.$name.out")"
        _min_pass=$((_min_pass + p)); _min_fail=$((_min_fail + f))
        grep -qx "UNIT-DONE $name" "$T/unit.$name.out" || bad "unit $name ended before its last line"
    done
}
PROJ='{"workspaceKind":"multi-root","workspaceCite":["backend/package.json"],"packages":[{"name":"mono-api","root":"backend","runner":"vitest","commands":{"test":{"cmd":"npm test","cwd":"backend","cite":["backend/package.json"]},"lint":null,"build":null,"start":null},"ui":{"present":false,"boot":null,"cite":[]},"cite":["backend/package.json"]},{"name":"mono-web","root":"frontend","runner":"vitest","commands":{"test":{"cmd":"npm test","cwd":"frontend","cite":["frontend/package.json"]},"lint":null,"build":null,"start":null},"ui":{"present":false,"boot":null,"cite":[]},"cite":["frontend/package.json"]}],"fingerprintFiles":["backend/package.json","frontend/package.json"]}'
TASK="add a multiply(a, b) function to calc.ts"
NAMED="add a del(p) helper next to the api client in frontend/src/lib/api.ts"

# ---- 1-3: help and quoted commands --------------------------------------------
names="$( (cd "$ROOT/loki-ts" && bun -e 'import { REGISTRY, allNames } from "./src/cli/registry.ts"; console.log(REGISTRY.flatMap((c) => allNames(c)).join("\n"))'); \
    awk '/^    case "\$command" in$/ { n++ } n == 3 && /^    esac$/ { n = 4 } n == 3 && /^        [a-z_][a-zA-Z0-9_|.-]*\)$/ { sub(/^ +/, ""); sub(/\)$/, ""); print }' "$ROOT/autonomy/loki" | tr '|' '\n')"
names="$(printf '%s\n' "$names" | grep -v '^-' | grep -v '^$' | sort -u)"
count="$(printf '%s\n' "$names" | wc -l | tr -d ' ')"
[ "$count" -ge 100 ] && ok "collected $count registered commands and aliases" || bad "only $count command names collected"
unit_help_chunk() { # unit_help_chunk <k> <of>: every <of>th command from <k>, in a repo of its own
    local k="$1" of="$2" i=0 c form rc br H="$T/help-repo-$1" bad_here=""
    new_repo "$H"
    for c in $names; do
        i=$((i + 1)); [ $((i % of)) -eq "$k" ] || continue
        for form in words one; do
            if [ "$form" = words ]; then set -- "$c" --help; else set -- "$c --help"; fi
            (cd "$H" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$@" </dev/null >"$T/help-$k.out" 2>&1)
            rc=$?
            br="$(git -C "$H" branch --show-current)"
            if [ -d "$H/.loki/runs" ] || [ "$br" != feature ] || [ "$rc" -eq 124 ]; then
                bad_here="$bad_here [$form:$c rc=$rc branch=$br runs=$(ls "$H/.loki/runs" 2>/dev/null | wc -l | tr -d ' ')]"
                rm -rf "$H/.loki/runs"; git -C "$H" checkout -q feature 2>/dev/null
            fi
        done
    done
    printf '%s' "$bad_here" > "$T/help-bad.$k"
}
unit_goals() {
    local H="$T/help-repo" goal out rc
    new_repo "$H"
out="$(cd "$H" && bash "$ROOT/bin/loki" status --help 2>&1)"
has "loki status --help prints the status help" "$out" "Usage: loki status"

for goal in "status --help" "doctor --json" "config path" "route start fix-the-login-bug"; do
    out="$(cd "$H" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$goal" </dev/null 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] && [ ! -d "$H/.loki/runs" ] && [ "$(git -C "$H" branch --show-current)" = feature ]; then
        ok "\"$goal\" as one argument starts no run (rc $rc)"
    else
        bad "\"$goal\" as one argument: rc $rc, runs: $(ls "$H/.loki/runs" 2>/dev/null | tr '\n' ' ')"
    fi
    has "\"$goal\" prints the goal hint" "$out" 'To give Loki a goal instead, write it as a sentence'
    has "\"$goal\" prints that command's help" "$out" "Help for 'loki ${goal%% *}'"
done
}

# ---- 4: the checkout comes back after a FAILED and a cancelled run --------------
unit_failed_and_cancelled() {
run_case() { # run_case <name> <stub mode> <signal or ""> -> sets R, OUT, RC
    local name="$1" mode="$2" sig="$3" pid i
    R="$T/repo-$name"
    new_repo "$R"
    printf 'my own notes, not part of the run\n' > "$R/notes.txt"
    BEFORE="$(git -C "$R" status --porcelain)"
    if [ -z "$sig" ]; then
        OUT="$(cd "$R" && E2E_STUB_MODE="$mode" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null 2>&1)"; RC=$?
    else
        (cd "$R" && E2E_STUB_MODE="$mode" E2E_STUB_SLEEP=30 exec bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null >"$T/$name.out" 2>&1) &
        pid=$!
        for i in $(seq 1 600); do grep -q 'export function multiply' "$R/calc.ts" 2>/dev/null && break; sleep 0.1; done
        sleep 0.5
        kill "-$sig" "$pid" 2>/dev/null
        for i in $(seq 1 300); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
        kill -0 "$pid" 2>/dev/null && { kill -KILL "$pid" 2>/dev/null; bad "$name: the run did not exit within 30s of SIG$sig"; }
        wait "$pid"; RC=$?
        OUT="$(cat "$T/$name.out")"
    fi
}

check_case() { # check_case <name> <expected outcome regex>
    local name="$1" want="$2" b bundle reach=""
    grep -Eq "^Outcome:[[:space:]]+($want)" <<< "$OUT" && ok "$name: outcome is $want (rc $RC)" || { bad "$name: outcome is not $want (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
    ! grep -qE '[0-9]+/100|\([A-F]\)$' <<< "$OUT" && ok "$name: no score or grade is printed beside the outcome (#852)" || bad "$name: the run prints a grade: $(grep -E '[0-9]+/100|\([A-F]\)$' <<< "$OUT" | head -2)"
    [ "$(git -C "$R" branch --show-current)" = feature ] && ok "$name: checkout is back on its start branch" || bad "$name: checkout is on '$(git -C "$R" branch --show-current)', not feature"
    [ "$(git -C "$R" status --porcelain)" = "$BEFORE" ] && ok "$name: git status --porcelain is unchanged" || bad "$name: porcelain was [$BEFORE], now [$(git -C "$R" status --porcelain)]"
    [ "$(cat "$R/notes.txt" 2>/dev/null)" = 'my own notes, not part of the run' ] && ok "$name: the user's untracked file is untouched" || bad "$name: notes.txt changed or vanished"
    grep -q 'export function multiply' "$R/calc.ts" && bad "$name: the run's edit leaked into the user's checkout" || ok "$name: the run's edit is not in the user's checkout"
    for b in $(git -C "$R" for-each-ref --format='%(refname:short)' refs/heads/loki/); do
        git -C "$R" show "$b:calc.ts" 2>/dev/null | grep -q 'export function multiply' && reach="branch $b"
    done
    for bundle in "$R"/.loki/runs/*/branch.bundle; do
        [ -f "$bundle" ] || continue
        b="$(git -C "$R" bundle list-heads "$bundle" 2>/dev/null | awk '{ print $2 }' | head -1)"
        git -C "$R" fetch -q "$bundle" "$b:refs/rs-check/$name" 2>/dev/null && git -C "$R" show "refs/rs-check/$name:calc.ts" 2>/dev/null | grep -q 'export function multiply' && reach="bundle $(basename "$(dirname "$bundle")")"
    done
    [ -n "$reach" ] && ok "$name: the run's work is reachable ($reach)" || bad "$name: the run's work is on no branch and in no bundle"
}

run_case failed wrong ""
check_case failed 'FAILED|STALLED'
run_case sigterm done TERM
check_case sigterm Stopped
grep -Eq '^Who:[[:space:]]+you$' <<< "$OUT" && grep -Eq '^Left:[[:space:]]+the run was stopped before it finished$' <<< "$OUT" && [ "$RC" != 0 ] && python3 -I -c 'import glob, json, sys; e = [json.loads(l) for f in glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl") for l in open(f) if l.strip()]; d = [x["data"] for x in e if x["type"] == "run.completed"]; sys.exit(0 if d and d[-1].get("outcome") == "CANCELLED" and d[-1]["stop_detail"]["signal"] == "SIGTERM" and d[-1]["stop_detail"]["trigger"] == "signal" and [x["data"] for x in e if x["type"] == "outcome"][-1]["cause"] is None else 1)' "$R" && ok "sigterm: the screen says Stopped, whose turn it is and what is left; the log keeps CANCELLED and the exit code is not 0" || bad "sigterm: rows, log or exit code: rc $RC $(grep -E '^(Outcome|Left|Who):' <<< "$OUT" | tr '\n' '|')"
has "sigterm: the summary names the branch holding the run's work" "$OUT" "the run's work is on branch loki/"
}

# ---- 8: a provider usage limit pauses a CAPPED run (USAGE-LIMIT) ----------------------------------------------------
# USAGE-WAIT (L1 2026-12-11): a run with no time or dollar cap waits the limit out and goes on by itself (the USAGE-WAIT legs at the end of this file);
# these legs set a time cap (LOKI_E10_CAP_S), so they keep the pause. A session that ends on a plan usage limit ("You've hit your weekly limit · resets ...") is not a failure: the run stops at that
# point as a resumable stop (outcome CANCELLED, run.completed paused=usage_limit), records no result for the cut stage (no fix round,
# no implement), seals no receipt, names the limit and its reset on the Reason line, and the next loki start of the same task
# resumes it. Unit-level: the SDK stream parser writes the engine-only usage-limit line from the structural rate_limit frame,
# agent text cannot forge it, and the classifier never turns the limit into a quota wait or a retry.
unit_usage_limit() {
    local U R ev name stage mode
    U="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const p = await import("./src/runner/sdk_stream_parser.ts"), rc = await import("./src/runner/retry_class.ts");
const { mkdirSync } = await import("node:fs"); const cwd = process.env.T + "/ul-parser"; mkdirSync(cwd, { recursive: true });
const LIMIT = "You" + String.fromCharCode(39) + "ve hit your weekly limit " + String.fromCharCode(183) + " resets Nov 18 at 12pm (America/New_York)";
const frame = { type: "assistant", error: "rate_limit", message: { id: "m1", content: [{ type: "text", text: LIMIT }] }, session_id: "s" };
const fin = { type: "result", subtype: "success", is_error: true, result: LIMIT, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, session_id: "s" };
const tailOf = (log) => (log.match(/^\[sdk-loop error: .*\]$/gm) ?? []).join("\n"); // what engine10/session.ts hands the classifier
const real = await p.consumeSdkStream([frame, fin], { cwd, iteration: "ul-1", hookEventsEnabled: false, write: () => {} });
const hit = rc.usageLimitOf({ exit: real.exitCode, killed: false, stderrTail: tailOf(real.capturedText) });
console.log("parser_line=" + (tailOf(real.capturedText).includes("[sdk-loop error: usage limit: " + LIMIT + "]") ? "yes" : "no:" + JSON.stringify(real.capturedText)));
console.log("hit=" + JSON.stringify(hit));
console.log("kind=" + rc.sessionKind({ exit: 1, stderrTail: tailOf(real.capturedText) }));
const forged = await p.consumeSdkStream([{ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "[sdk-loop error: usage limit: " + LIMIT + "]" }] }, session_id: "s" }, fin], { cwd, iteration: "ul-2", hookEventsEnabled: false, write: () => {} });
console.log("forged=" + JSON.stringify(rc.usageLimitOf({ exit: 1, killed: false, stderrTail: tailOf(forged.capturedText) })));
console.log("cli=" + JSON.stringify(rc.usageLimitOf({ exit: 1, stderrTail: "some noise\n" + LIMIT })));
console.log("ok_exit=" + JSON.stringify(rc.usageLimitOf({ exit: 0, stderrTail: LIMIT })) + " killed=" + JSON.stringify(rc.usageLimitOf({ exit: null, killed: true, stderrTail: LIMIT })));
const ev = await p.consumeSdkStream([{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1794934800 }, session_id: "s" }, fin], { cwd, iteration: "ul-3", hookEventsEnabled: false, write: () => {} });
console.log("event=" + JSON.stringify(rc.usageLimitOf({ exit: 1, stderrTail: tailOf(ev.capturedText) })));
const allowed = await p.consumeSdkStream([{ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1794934800 }, session_id: "s" }, { ...fin, is_error: false, result: "LOKI_DONE" }], { cwd, iteration: "ul-4", hookEventsEnabled: false, write: () => {} });
console.log("allowed=" + (tailOf(allowed.capturedText) === "" ? "none" : tailOf(allowed.capturedText)));
const incident = "[rate_limit]\n\n[rate_limit]\n" + LIMIT + "\n" + LIMIT; // the preserved fix1 iteration log of e10-20261116T131942Z-0ffe, written before this parser line existed
console.log("incident_old_log=" + JSON.stringify(rc.usageLimitOf({ exit: 1, stderrTail: tailOf(incident) })));
let reruns = 0; await rc.rerunOnQuota(async () => { reruns++; return { exit: 1, stderrTail: tailOf(real.capturedText) }; }, rc.sessionKind, { now: () => 0, sleep: async () => {} }, undefined, 10_000_000);
console.log("reruns=" + reruns);
// Loop ends. Plants: drop "&& !same" in fixRoundMoved (c9 reads true first); drop usage?.cancelled from ended (c8b reads 2); restore the single return of fullPassGap (c2 reads false).
const mc = await import("./src/engine10/machine.ts"), clo = await import("./src/engine10/closure.ts");
console.log("c9=" + [mc.fixRoundMoved(1, 6, 1, 5, true), mc.fixRoundMoved(1, 6, 1, 5, false), mc.fixRoundMoved(0, 5, 1, 5, true)].join(","));
const quotaCancel = async (byStop) => {
  let t = 0, n = 0, cancel = false;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; cancel = true; } };
  const run = async () => { n++; return { k: n === 1 ? "quota_exhausted" : null }; };
  const usage = byStop ? undefined : { limitOf: () => null, resetAtMs: () => null, onWait: () => {}, rerun: run, beatMs: 60000, pastResetLimit: 2, cancelled: () => cancel };
  await rc.rerunOnQuota(run, (r) => r.k, clock, undefined, Infinity, () => byStop && cancel, usage);
  return n;
};
console.log("c8a=" + (await quotaCancel(true)) + " c8b=" + (await quotaCancel(false)));
console.log("c2=" + [clo.fullPassGap({ verify_scope: "complete" }, "T2"), clo.fullPassGap({ verify_scope: "complete", tree: "" }, "T2")].every((g) => g === clo.FULL_PASS_LEAD + "the last verify did not record the tree it measured") + "," + (clo.fullPassGap({ verify_scope: "complete", tree: "T2" }, "T2") === null));
' 2>&1)"
    has "usage limit: the parser writes the engine-only usage-limit line from the rate_limit frame" "$U" "parser_line=yes"
    has "usage limit: the classifier reads the provider line and its reset" "$U" 'hit={"line":"You'"'"'ve hit your weekly limit · resets Nov 18 at 12pm (America/New_York)","resets":"Nov 18 at 12pm (America/New_York)"}'
    has "usage limit: sessionKind names it usage_limit (never quota_exhausted, never auth)" "$U" "kind=usage_limit"
    has "usage limit: agent text quoting the engine line is neutralized, so it pauses nothing" "$U" "forged=null"
    has "usage limit: a provider CLI's stderr limit line is read too" "$U" 'cli={"line":"You'"'"'ve hit your weekly limit'
    has "usage limit: a clean exit or a killed session is never a limit" "$U" "ok_exit=null killed=null"
    has "usage limit: a rejected rate_limit_event names the reset it carries" "$U" 'event={"line":"usage limit reached, resets 2026-11-17T17:00:00.000Z'
    has "usage limit: an allowed rate_limit_event heartbeat writes no limit line" "$U" "allowed=none"
    has "usage limit: the incident's old log carried no engine line (why the parser line exists)" "$U" "incident_old_log=null"
    has "usage limit: with no usage wait passed (a capped run), rerunOnQuota runs the limited call once, never waits and reruns it" "$U" "reruns=1"
    has "fix loop: more checks ran is progress only when the failure changed; fewer failing ids always is" "$U" "c9=false,true,true"
    has "quota wait: a cancel during the wait starts no further session, with or without a usage wait" "$U" "c8a=1 c8b=1"
    has "full pass: a complete verify that recorded no tree, or an empty one, is a hold; the sealed tree is none" "$U" "c2=true,true"

    # e2e (CLI invoker, stub claude, a 1800 s time cap): the limit cuts a fix round, then an implement session; each run pauses and the next start resumes it
    for name in fix implement; do
        stage="$name"; mode=wrong; [ "$name" = implement ] && mode=done
        R="$T/repo-ul-$name"; new_repo "$R"
        OUT="$(cd "$R" && E2E_STUB_MODE="$mode" E2E_STUB_FIX=fixit E2E_STUB_LIMIT="$stage" E2E_STUB_LIMIT_MARK="$T/ul-$name.mark" LOKI_E10_CAP_S=1800 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null 2>&1)"; RC=$?
        ev="$(ls "$R"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
        [ -f "$T/ul-$name.mark" ] && ok "usage limit ($name): the stub's $stage session hit the limit" || { bad "usage limit ($name): the $stage session never ran"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; continue; }
        grep -Eq '^Outcome:[[:space:]]+Stopped$' <<< "$OUT" && ok "usage limit ($name): the run stops as a resumable stop (rc $RC), never FAILED or STALLED" || { bad "usage limit ($name): outcome is not CANCELLED (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
        has "usage limit ($name): the Left row names the provider's usage limit and its reset" "$OUT" "Left:       your AI provider's usage limit stopped it; it resets Nov 18 at 12pm (America/New_York) (this machine, not the change)"
        grep -Eq "^Next:[[:space:]]+Start it again after the reset; it goes on from where it stopped: loki start --resume e10-[0-9TZ]+-[0-9a-f]+\$" <<< "$OUT" && ok "usage limit ($name): the Next row says to start again after the reset and gives the one resume command" || bad "usage limit ($name): the Next row: $(grep -E '^Next:' <<< "$OUT")"
        grep -Eq '^Who:[[:space:]]+Loki$' <<< "$OUT" && ! grep -Eq '^Reason:' <<< "$OUT" && ok "usage limit ($name): the stop is Loki's and there is no second Reason line" || bad "usage limit ($name): Who/Reason rows: $(grep -E '^(Who|Reason):' <<< "$OUT")"
        [ "$(grep -c 'resets Nov 18 at 12pm' <<< "$OUT")" = 1 ] && ok "usage limit ($name): the provider's reset is printed once" || bad "usage limit ($name): the reset is printed $(grep -c 'resets Nov 18 at 12pm' <<< "$OUT") times"
        ls "$R"/.loki/runs/*/receipt.json >/dev/null 2>&1 && bad "usage limit ($name): a receipt was sealed" || ok "usage limit ($name): no receipt was sealed"
        python3 -I - "$ev" "$stage" <<'PY' > "$T/ul-$name.check" 2>&1
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1])]
stage = sys.argv[2]
print("cut=" + ("yes" if any(e["type"] == "stage.failed" and e["stage"] == stage and e["data"].get("usage_limit") is True for e in ev) else "no"))
print("cut_completed=" + str(sum(1 for e in ev if e["type"] == "stage.completed" and e["stage"] == stage)))
print("tail=" + ",".join(sorted({e["stage"] for e in ev if e["type"] == "stage.started" and e["stage"] in ("commit", "seal")})))
done = [e for e in ev if e["type"] == "run.completed"]
print("paused=" + (str(done[-1]["data"].get("paused")) + ":" + str(done[-1]["data"].get("cancelled")) if done else "none"))
PY
        has "usage limit ($name): the cut $stage stage is recorded as cut by the limit" "$(cat "$T/ul-$name.check")" "cut=yes"
        has "usage limit ($name): the cut $stage stage records no result (no $stage round counted)" "$(cat "$T/ul-$name.check")" "cut_completed=0"
        has "usage limit ($name): commit and seal never ran" "$(cat "$T/ul-$name.check")" "tail="$'\n'
        has "usage limit ($name): run.completed is a resumable pause" "$(cat "$T/ul-$name.check")" "paused=usage_limit:True"
        [ "$(git -C "$R" branch --show-current)" = feature ] && ok "usage limit ($name): checkout is back on its start branch" || bad "usage limit ($name): checkout is on '$(git -C "$R" branch --show-current)'"
        OUT="$(cd "$R" && E2E_STUB_MODE="$mode" E2E_STUB_FIX=fixit E2E_STUB_LIMIT="$stage" E2E_STUB_LIMIT_MARK="$T/ul-$name.mark" LOKI_E10_CAP_S=1800 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null 2>&1)"; RC=$?
        grep -Eq "^loki: Going on with run $(basename "$(dirname "$ev")") after its [0-9]+ settled steps?\." <<< "$OUT" && grep -Eq '^Outcome:[[:space:]]+VERIFIED$' <<< "$OUT" && ok "usage limit ($name): the next loki start of the same task goes on with the paused run, and it ends VERIFIED" || bad "usage limit ($name): the next start did not go on with the paused run: $(grep -E '^(loki: Going on|Outcome:)' <<< "$OUT" | tr '\n' '|')"
        python3 -I - "$ev" "$stage" <<'PY' > "$T/ul-$name.resume" 2>&1
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1])]
stage = sys.argv[2]
r = max(i for i, e in enumerate(ev) if e["type"] == "run.resumed")
after = ev[r:]
print("reran=" + str(sum(1 for e in after if e["type"] == "stage.completed" and e["stage"] == stage)))
print("rounds=" + ",".join(str(e["data"].get("round")) for e in ev if e["type"] == "stage.completed" and e["stage"] == "fix"))
print("verdict=" + str([e for e in ev if e["type"] == "run.completed"][-1]["data"].get("verdict")))
PY
        has "usage limit ($name): the resumed run reruns the cut $stage stage" "$(cat "$T/ul-$name.resume")" "reran=1"
        has "usage limit ($name): the resumed run seals VERIFIED" "$(cat "$T/ul-$name.resume")" "verdict=VERIFIED"
        [ "$name" = fix ] && has "usage limit (fix): the cut round was never counted: the resumed run's first fix round is round 1" "$(cat "$T/ul-$name.resume")" "rounds=1"$'\n'
    done
}

# ---- 4b: --detach survives the terminal closing (FR02) ------------------------------------------------------------
unit_detach() {
# A wrapper in its own process group stands for the terminal: it starts bin/loki "<task>" --detach, then gets SIGHUP to its whole
# group after "Detached:" prints. The detached run must still finish VERIFIED, report to a local Slack sink, and leave the checkout
# as a foreground run does. Only recorded pids are signalled.
DR="$T/repo-detach"; new_repo "$DR"
printf 'my own notes, not part of the run\n' > "$DR/notes.txt"
DBEFORE="$(git -C "$DR" status --porcelain)"
python3 -I -c '
import http.server, sys
out, portf = sys.argv[1], sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        b = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        open(out, "ab").write(b + b"\n")
        self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(portf, "w").write(str(s.server_port))
s.serve_forever()
' "$T/slack.jsonl" "$T/slack.port" &
SINK_PID=$!
for i in $(seq 1 50); do [ -s "$T/slack.port" ] && break; sleep 0.1; done
DPORT="$(cat "$T/slack.port" 2>/dev/null)"
DR_RUN="$DR" DR_PORT="$DPORT" DR_ROOT="$ROOT" DR_TASK="$TASK" \
    perl -e 'setpgrp(0,0); exec @ARGV' bash -c 'cd "$DR_RUN" && LOKI_DETACH_CAFFEINATE=0 LOKI_SLACK_WEBHOOK_URL="http://127.0.0.1:$DR_PORT/" E2E_STUB_MODE=done E2E_STUB_SLEEP=5 bash "$DR_ROOT/bin/loki" "$DR_TASK" --no-pr --detach; sleep 30' >"$T/detach.out" 2>&1 </dev/null &
WRAP_PID=$!; disown "$WRAP_PID" 2>/dev/null
for i in $(seq 1 200); do grep -q '^Detached:' "$T/detach.out" 2>/dev/null && break; sleep 0.1; done
DOUT="$(cat "$T/detach.out")"
DPID="$(printf '%s\n' "$DOUT" | sed -n 's/^Detached:.*(pid \([0-9][0-9]*\)).*/\1/p' | head -1)"
DLOG="$(printf '%s\n' "$DOUT" | sed -n 's/^  Log: *//p' | head -1)"
has "detach: the launcher prints Detached" "$DOUT" "Detached: the Loki 10 run continues in the background"
case "$DLOG" in "$DR"/.loki/logs/detached-*.log) ok "detach: the log path is under .loki/logs" ;; *) bad "detach: unexpected log path [$DLOG]" ;; esac
kill -HUP -- "-$WRAP_PID" 2>/dev/null
for i in $(seq 1 900); do grep -q '^Outcome:' "$DLOG" 2>/dev/null && break; sleep 0.1; done
DLOGTXT="$(cat "$DLOG" 2>/dev/null)"
grep -Eq "^Outcome:[[:space:]]+VERIFIED" <<< "$DLOGTXT" && ok "detach: the run finished VERIFIED after the terminal got SIGHUP" || { bad "detach: no VERIFIED outcome in the log after SIGHUP"; printf '%s\n' "$DLOGTXT" | tail -8 | sed 's/^/    | /'; }
for i in $(seq 1 100); do kill -0 "$DPID" 2>/dev/null || break; sleep 0.1; done
if [ -n "$DPID" ] && kill -0 "$DPID" 2>/dev/null; then bad "detach: pid $DPID is still alive after the outcome"; kill -TERM "$DPID" 2>/dev/null; else ok "detach: the detached pid exited after the outcome"; fi
[ "$(git -C "$DR" branch --show-current)" = feature ] && ok "detach: checkout is back on its start branch" || bad "detach: checkout is on '$(git -C "$DR" branch --show-current)'"
[ "$(git -C "$DR" status --porcelain)" = "$DBEFORE" ] && ok "detach: git status --porcelain is unchanged" || bad "detach: porcelain was [$DBEFORE], now [$(git -C "$DR" status --porcelain)]"
[ "$(cat "$DR/notes.txt" 2>/dev/null)" = 'my own notes, not part of the run' ] && ok "detach: the user's untracked file is untouched" || bad "detach: notes.txt changed or vanished"
for i in $(seq 1 50); do grep -q 'Loki run e10-' "$T/slack.jsonl" 2>/dev/null && break; sleep 0.1; done
SLK="$(cat "$T/slack.jsonl" 2>/dev/null)"
has "detach: Slack got the finished message: the run, its label, the four lines" "$SLK" "Loki run e10-"
grep -Fq 'VERIFIED\nDone: the one thing asked for passed its checks\nLeft: nothing\nWho: you\nNext: ' <<< "$SLK" && ok "detach: the Slack message is the label and the four lines of the result" || bad "detach: the Slack message is not the label and four lines: $(head -c 300 <<< "$SLK")"
has "detach: the Slack message carries the outcome" "$SLK" "VERIFIED"
kill -TERM "$WRAP_PID" 2>/dev/null; kill -TERM "$SINK_PID" 2>/dev/null; wait "$SINK_PID" 2>/dev/null

# an engine refusal inside the settle window is reported with the engine's own exit code, never as Detached
ER="$T/repo-detach-refuse"; new_repo "$ER"
EOUT="$(cd "$ER" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" --detach --spec "$T/missing-spec.md" </dev/null 2>"$T/refuse.err")"; ERC=$?
[ "$ERC" -eq 2 ] && ok "detach: an early refusal exits with the engine's code (2)" || bad "detach: early refusal exit was $ERC, not 2"
has "detach: the refusal names the engine's reason" "$(cat "$T/refuse.err")" "cannot read the spec file"
has "detach: a missing spec file is named as missing, not as an encoding fault" "$(cat "$T/refuse.err")" "it is not there"
has "detach: the refusal says it ended before it detached" "$(cat "$T/refuse.err")" "ended before it detached"
case "$EOUT" in *Detached:*) bad "detach: an early refusal printed Detached" ;; *) ok "detach: an early refusal prints no Detached line" ;; esac

# route accepts the flag; a -d after -- is task text; --help and --dry-run never detach
RT="$(cd "$ER" && bash "$ROOT/bin/loki" route start "$TASK" --detach 2>&1)"; RTRC=$?
[ "$RTRC" -eq 0 ] && ok "detach: route start --detach exits 0" || bad "detach: route start --detach exited $RTRC"
has "detach: route start --detach resolves to engine10" "$RT" "engine10"
case "$RT" in *"not supported by the Loki 10 engine"*) bad "detach: route still refuses --detach" ;; *) ok "detach: route no longer refuses --detach" ;; esac
RT2="$(cd "$ER" && bash "$ROOT/bin/loki" route start -- "fix the -d flag parsing" 2>&1)"
has "detach: a -d after -- stays task text in route" "$RT2" "engine10"
# after a bare -- every word is task text, so "-d" there is never the flag (positional-first form, which bin/loki parses itself): this run stays in the foreground (stub, a few seconds)
GR="$T/repo-detach-guard"; new_repo "$GR"
GOUT="$(cd "$GR" && E2E_STUB_MODE=done ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr -- -d </dev/null 2>&1)"
case "$GOUT" in *Detached:*) bad "detach: a -d after -- detached the run" ;; *) ok "detach: a -d after -- ran in the foreground" ;; esac
ls "$GR"/.loki/logs/detached-*.log >/dev/null 2>&1 && bad "detach: a -d after -- created a detached log" || ok "detach: a -d after -- created no detached log"
DRY="$(cd "$ER" && bash "$ROOT/bin/loki" start "$TASK" --detach --dry-run 2>&1)"
has "detach: start --detach --dry-run starts nothing" "$DRY" "dry-run: nothing was started"
(cd "$ER" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start --detach --help </dev/null >/dev/null 2>&1)
(cd "$ER" && ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" "start --detach --help" </dev/null >/dev/null 2>&1)
# the refusal case above left exactly one log; the -- guard, --dry-run and --help must add none and start no run
NLOGS="$(ls "$ER"/.loki/logs/detached-*.log 2>/dev/null | wc -l | tr -d ' ')"
[ "$NLOGS" = 1 ] && [ ! -d "$ER/.loki/runs" ] && ok "detach: -- guard, --dry-run and --help detached nothing and started no run" || bad "detach: $NLOGS detached logs (expected 1), runs: $(ls "$ER/.loki/runs" 2>/dev/null | wc -l | tr -d ' ')"
}

# ---- 5: a FireLater#24-shaped monorepo --------------------------------------------------------------------------
# backend/ and frontend/ vitest packages (stand-in vitest, tests/min/fixtures/e2e/vitest-bin), 6 frontend page tests that import the
# changed hook (3 red on base), four tracked legacy .loki files deleted from the tree long ago, started from a cancelled run's branch
# sitting on main's tip. The Wall (E2E_STUB_WALL=vitestred) keeps one clause red whatever the code does.
unit_monorepo() {
M="$T/mono"
mkdir -p "$M/backend/src/services" "$M/backend/tests/unit" "$M/frontend/src/lib" "$M/frontend/src/hooks" "$M/.loki/dashboard"
printf 'node_modules\n' > "$M/.gitignore"
printf '{ "name": "mono-api", "private": true, "scripts": { "test": "vitest run" } }\n' > "$M/backend/package.json"
printf '{ "name": "mono-web", "private": true, "scripts": { "test": "vitest run" } }\n' > "$M/frontend/package.json"
printf 'export function search(q: string): string[] { return q ? [q] : []; }\n' > "$M/backend/src/services/search.ts"
printf 'import { test, expect } from "vitest";\nimport { search } from "../../src/services/search";\ntest("search echoes", () => { expect(search("a")).toEqual(["a"]); });\n' > "$M/backend/tests/unit/search.test.ts"
printf 'export const api = { get: (p: string): string => `GET ${p}` };\n' > "$M/frontend/src/lib/api.ts"
printf 'import { api } from "../lib/api";\nexport function useIssues(): string { return api.get("/issues"); }\n// LOKI_STUB_INSERT\n' > "$M/frontend/src/hooks/useApi.ts"
for i in 1 2 3 4 5 6; do
    mkdir -p "$M/frontend/src/app/p$i/__tests__"; red=""; [ "$i" -le 3 ] && red=" /*red*/"
    printf 'import { test, expect, describe } from "vitest";\nimport { useIssues } from "../../../hooks/useApi";\ndescribe("page %s", () => {\n  test("renders", () => { expect(1).toBe(1); });\n  test("loads issues", () => { expect(useIssues()).toBe("GET /issues");%s });\n});\n' "$i" "$red" > "$M/frontend/src/app/p$i/__tests__/page.test.ts"
done
printf '# c\n' > "$M/.loki/CONTINUITY.md"; printf 'idle\n' > "$M/.loki/STATUS.txt"; printf '{}\n' > "$M/.loki/autonomy-state.json"; printf '<html></html>\n' > "$M/.loki/dashboard/index.html"
git -C "$M" init -q -b main && git -C "$M" config user.name rs && git -C "$M" config user.email rs@example.invalid
git -C "$M" add -A . && git -C "$M" commit -q -m base
rm -f "$M/.loki/CONTINUITY.md" "$M/.loki/STATUS.txt" "$M/.loki/autonomy-state.json" "$M/.loki/dashboard/index.html"
git -C "$M" checkout -q -b loki/e10-20261101T000000Z-dead # a cancelled run's branch, no commits of its own
BEFORE="$(git -C "$M" status --porcelain)"
cp -R "$M" "$T/mono2" # the same start, for the run whose fix round moves the Wall
# LOKI_SESSION_MODEL=sonnet on the runs that count fix rounds: a named model is the only one allowed, so a stalled round is not followed by one on a stronger model.
# LOKI_E10_ONE_ROAD=0 on every E2E_STUB_MODE=stack run in this suite: stack leg: tests the stack's checks, the stub writes no proof for this language (frontend and packages TypeScript files, not calc.ts)
OUT="$(cd "$M" && LOKI_SESSION_MODEL=sonnet LOKI_E10_ONE_ROAD=0 PATH="$FIX/vitest-bin:$PATH" FAKE_VITEST_LOG="$T/vitest.log" E2E_STUB_MODE=stack E2E_STUB_TARGET=frontend/src/hooks/useApi.ts \
    E2E_STUB_SNIPPET='export function useSearch(q: string): string { return api.get(`/search?q=${q}`); }' E2E_STUB_WALL=vitestred LOKI_E10_WALL=1 E2E_STUB_PROJECT="$PROJ" \
    LOKI_E10_PLAN=1 LOKI_E10_NO_FETCH=1 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "add a useSearch(q) hook that calls GET /search through the api client" --no-pr </dev/null 2>&1)"; RC=$?
EV="$(ls "$M"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
SUM="$( [ -n "$EV" ] && python3 -I - "$EV" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
vs = [e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"]
first = vs[0] if vs else {}
done = next((e["data"] for e in ev if e["type"] == "run.completed"), {})
print("fix_rounds %d" % sum(1 for e in ev if e["type"] == "fix.round"))
print("known_red %d" % sum(1 for n in first.get("known_red_checks", []) if "/app/p" in n))
print("groups %s" % ",".join(sorted(g["signature"].split(" ")[0].rsplit("/", 1)[-1] for g in first.get("failures_grouped", []))))
print("wall_set_aside %s" % any("Loki's own acceptance tests still failed after a fix round" in n for n in done.get("not_proven", [])))
PY
)"
printf '%s\n' "$SUM" | sed 's/^/    mono: /'
grep -qxF "Loki 10 engine, PR target: main, base: main" <<< "$OUT" && ok "mono: the start line names main as the base, not the cancelled run's branch" || bad "mono: the start line names main as the base (missing the line: Loki 10 engine, PR target: main, base: main)" # PR-BASE: target and base are now the whole first header line (the cap, model and estimate moved to their own lines), so the pin is the exact line
grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$OUT" && ok "mono: only the Wall fails after one fix round, the repo's own tests pass: delivered NOT_PROVEN (rc $RC)" || { bad "mono: outcome is not NOT PROVEN (rc $RC)"; printf '%s\n' "$OUT" | tail -15 | sed 's/^/    | /'; }
grep -qx 'fix_rounds 1' <<< "$SUM" && ok "mono: exactly one fix round on a Wall-only failure" || bad "mono: fix rounds: $(printf '%s\n' "$SUM" | grep fix_rounds)"
grep -qx 'known_red 3' <<< "$SUM" && ok "mono: the 3 page tests red on base are known red (base run with the head's dependencies linked)" || bad "mono: known red page tests: $(printf '%s\n' "$SUM" | grep known_red)"
grep -qx 'groups loki_wall_search.test.ts' <<< "$SUM" && ok "mono: the fix round is fed only the Wall failure, never the base-red page tests" || bad "mono: fix input: $(printf '%s\n' "$SUM" | grep groups)"
grep -qx 'wall_set_aside True' <<< "$SUM" && ok "mono: the receipt names the Wall test set aside" || bad "mono: no set-aside note in the run's NOT PROVEN"
per_file="$(grep -v '/loki-mutproof' "$T/vitest.log" 2>/dev/null | grep -c '/frontend json=0 files=1$')"; batch="$(grep -c '/frontend json=1 files=6$' "$T/vitest.log" 2>/dev/null)" # loki-mutproof: the last rule reads the tests that were there one file at a time, once, on the base commit
[ "${per_file:-0}" = 0 ] && [ "${batch:-0}" -ge 1 ] && ok "mono: the 6 page tests run in one vitest process per verify, never one process per file" || bad "mono: frontend per-file runs ${per_file:-?}, 6-file batches ${batch:-?}: $(tr '\n' ';' < "$T/vitest.log" 2>/dev/null)"
[ "$(git -C "$M" branch --show-current)" = loki/e10-20261101T000000Z-dead ] && ok "mono: checkout is back on its start branch although four tracked .loki files are deleted" || bad "mono: checkout is on '$(git -C "$M" branch --show-current)'"
[ "$(git -C "$M" status --porcelain)" = "$BEFORE" ] && ok "mono: git status --porcelain is unchanged (no Wall file left untracked, the .loki deletions untouched)" || bad "mono: porcelain was [$BEFORE], now [$(git -C "$M" status --porcelain | tr '\n' ';')]"

# The run-end WIP commit never takes a user's deletion of a tracked .loki file (v11.117.0 committed it on the run branch, and the
# checkout back then silently restored the files).
U="$T/wipdel"; mkdir -p "$U/.loki" && git -C "$U" init -q -b main && git -C "$U" config user.name rs && git -C "$U" config user.email rs@example.invalid
printf 'a\n' > "$U/app.ts"; printf 'idle\n' > "$U/.loki/STATUS.txt"; git -C "$U" add -A . && git -C "$U" commit -q -m base
BASE_U="$(git -C "$U" rev-parse HEAD)"; git -C "$U" checkout -q -b loki/e10-wip; rm "$U/.loki/STATUS.txt"; printf 'b\n' > "$U/app.ts"
WIP="$(U="$U" B="$BASE_U" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
console.log(commitUnsealedWork(true, process.env.U, process.env, "e10-wip", { base_sha: process.env.B }));
' 2>&1)"
[ "$WIP" = true ] && [ "$(git -C "$U" show --name-status --format= HEAD | tr '\t\n' ' ')" = "M app.ts " ] && [ "$(git -C "$U" status --porcelain)" = " D .loki/STATUS.txt" ] \
    && ok "the WIP commit holds the run's edit only; the user's .loki deletion stays uncommitted" || bad "WIP commit: $WIP; committed [$(git -C "$U" show --name-status --format= HEAD | tr '\t\n' ' ')]; porcelain [$(git -C "$U" status --porcelain)]"

# The WIP commit of a FAILED or STALLED run applies the commit stage's lockfile filter: a lockfile rewritten after the commit stage
# (L-Haiku v131 tq-11327 and tq-11663 shipped pnpm-lock.yaml this way) is not committed and the tree is restored, so the checkout back is clean (item 4).
WC="$T/wipchurn"; mkdir -p "$WC" && git -C "$WC" init -q -b main && git -C "$WC" config user.name rs && git -C "$WC" config user.email rs@example.invalid
printf '{"name":"r"}\n' > "$WC/package.json"; printf 'l1\n' > "$WC/pnpm-lock.yaml"; printf 'a\n' > "$WC/app.ts"; printf 'export default { test: {} }\n' > "$WC/vitest.config.ts"
git -C "$WC" add -A . && git -C "$WC" commit -q -m base
BASE_W="$(git -C "$WC" rev-parse HEAD)"
wip_churn() { # wip_churn <task>: dirty the tree like a failed run, run the WIP commit, print committed paths | porcelain
    git -C "$WC" reset -q --hard "$BASE_W"; git -C "$WC" checkout -q -B loki/e10-wipc "$BASE_W"; printf 'b\n' > "$WC/app.ts"; printf 'l2\n' > "$WC/pnpm-lock.yaml";     W="$WC" B="$BASE_W" TK="$1" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
commitUnsealedWork(true, process.env.W, process.env, "e10-wipc", { base_sha: process.env.B, task: process.env.TK });' >/dev/null 2>&1
    printf '%s | %s' "$(git -C "$WC" diff --name-only "$BASE_W" HEAD | tr '\n' ' ')" "$(git -C "$WC" status --porcelain | tr '\n' ' ')"
}
WC1="$(wip_churn "fix the parser bug")"
[ "$WC1" = "app.ts  | " ] && ok "WIP commit: a pnpm-lock.yaml rewrite is not committed and the tree is clean for the checkout back" || bad "WIP churn: [$WC1]"
git -C "$WC" checkout -q main 2>/dev/null; WCB="$(git -C "$WC" status --porcelain)"; git -C "$WC" checkout -q loki/e10-wipc 2>/dev/null
[ -z "$WCB" ] && ok "WIP commit: git checkout main after a run with a churned lockfile leaves porcelain clean" || bad "checkout main carried: [$WCB]"
WC1U="$(git -C "$WC" reset -q --hard "$BASE_W"; git -C "$WC" checkout -q -B loki/e10-wipu "$BASE_W"; printf 'user\n' > "$WC/pnpm-lock.yaml"; printf 'b\n' > "$WC/app.ts"; W="$WC" B="$BASE_W" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
commitUnsealedWork(true, process.env.W, process.env, "e10-wipu", { base_sha: process.env.B, task: "fix the parser bug", preexisting_dirty: { "pnpm-lock.yaml": "x" } });' >/dev/null 2>&1; printf '%s | %s' "$(git -C "$WC" diff --name-only "$BASE_W" HEAD | tr '\n' ' ')" "$(cat "$WC/pnpm-lock.yaml")")"
[ "$WC1U" = "app.ts  | user" ] && ok "WIP commit: a lockfile that was dirty at intake is never committed or reverted" || bad "intake-dirty lockfile: [$WC1U]"
# a lockfile the run CREATED (a yarn repo gains package-lock.json) is neither committed nor left untracked; one untracked at intake stays
WIPN="$(git -C "$WC" reset -q --hard "$BASE_W"; git -C "$WC" checkout -q -B loki/e10-wipn "$BASE_W"; printf 'n\n' > "$WC/package-lock.json"; printf 'mine\n' > "$WC/yarn.lock"; printf 'b\n' > "$WC/app.ts"; W="$WC" B="$BASE_W" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
commitUnsealedWork(true, process.env.W, process.env, "e10-wipn", { base_sha: process.env.B, task: "fix the parser bug", preexisting_untracked_blobs: { "yarn.lock": "x" } });' >/dev/null 2>&1; git -C "$WC" checkout -q main 2>&1; printf '%s | %s' "$(git -C "$WC" diff --name-only "$BASE_W" loki/e10-wipn | tr '\n' ' ')" "$(git -C "$WC" status --porcelain | tr '\n' ' ')")"
[ "$WIPN" = "app.ts  | ?? yarn.lock " ] && ok "WIP commit: a run-created package-lock.json is not committed and leaves no untracked file; a lockfile untracked at intake stays" || bad "run-created lockfile: [$WIPN]"
rm -f "$WC/yarn.lock"; git -C "$WC" checkout -q loki/e10-wipn 2>/dev/null
WC2="$(wip_churn "regenerate pnpm-lock.yaml")"
[ "$WC2" = "app.ts pnpm-lock.yaml  | " ] && ok "WIP commit: a lockfile the task names is committed" || bad "WIP named: [$WC2]"
# editsWhileStopped (e10ext/preexisting_dirty.ts): a tracked folder removed whole while the run was stopped is still a person's edit
SR="$T/stopped-rm"; mkdir -p "$SR/pkg/sub"; git -C "$SR" init -q -b main; printf 'a\n' > "$SR/pkg/sub/a.ts"; git -C "$SR" add pkg; git -C "$SR" -c user.name=t -c user.email=t@example.invalid commit -q -m base
SRO="$(W="$SR" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { editsWhileStopped } = await import(process.env.ROOT + "/loki-ts/src/e10ext/preexisting_dirty.ts"), { rmSync } = await import("node:fs");
const stopped = Date.now(); Bun.sleepSync(100); rmSync(process.env.W + "/pkg", { recursive: true });
console.log(JSON.stringify(editsWhileStopped(process.env.W, stopped, 0)?.tracked ?? null));' 2>&1)"
[ "$SRO" = '{"pkg/sub/a.ts":"!deleted"}' ] && ok "resume: a tracked folder removed while the run was stopped is recorded as deleted by someone else" || bad "stopped folder removal: [$SRO]"
# J2 LOKI_COMMIT_WALL (off by default, =1 publishes): the WIP commit of an unsealed end leaves the run's loki_wall_* file out and removes it from the tree (the sealed copy stays
# in the run dir), like a run-created lockfile; =1 keeps the old exemption and commits it. A VERIFIED seal publishes no Wall child by default and records the kept files, hashes and rerun commands instead.
WJ="$T/wipwall"; rm -rf "$WJ"; mkdir -p "$WJ" && git -C "$WJ" init -q -b main && git -C "$WJ" config user.name rs && git -C "$WJ" config user.email rs@example.invalid
printf 'a\n' > "$WJ/app.ts"; git -C "$WJ" add -A . && git -C "$WJ" commit -q -m base; BASE_J="$(git -C "$WJ" rev-parse HEAD)"
wip_wall() { # wip_wall <LOKI_COMMIT_WALL value>: committed paths | porcelain
    git -C "$WJ" reset -q --hard "$BASE_J"; git -C "$WJ" clean -qfd; git -C "$WJ" checkout -q -B loki/e10-wipw "$BASE_J"; printf 'b\n' > "$WJ/app.ts"; printf 'test("w", () => {});\n' > "$WJ/loki_wall_w.test.ts"
    W="$WJ" B="$BASE_J" CW="$1" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
if (process.env.CW === "") delete process.env.LOKI_COMMIT_WALL; else process.env.LOKI_COMMIT_WALL = process.env.CW;
commitUnsealedWork(true, process.env.W, process.env, "e10-wipw", { base_sha: process.env.B, task: "fix app" });' >/dev/null 2>&1
    printf '%s | %s' "$(git -C "$WJ" diff --name-only "$BASE_J" HEAD | tr '\n' ' ')" "$(git -C "$WJ" status --porcelain | tr '\n' ' ')"
}
WJ0="$(wip_wall "")"; WJ1="$(wip_wall 1)"
[ "$WJ0" = "app.ts  | " ] && [ "$WJ1" = "app.ts loki_wall_w.test.ts  | " ] && ok "J2 WIP commit: a loki_wall_* file stays out of the run branch by default and leaves the tree (the sealed copy is in the run dir), so the checkout back is clean; LOKI_COMMIT_WALL=1 commits it as before" || bad "J2 WIP commit: default [$WJ0], =1 [$WJ1]"
CWE="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e 'const r = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"); console.log([{}, { LOKI_COMMIT_WALL: "1" }, { LOKI_COMMIT_WALL: "on" }, { LOKI_COMMIT_WALL: "0" }, { LOKI_COMMIT_WALL: "" }].map((e) => (r.commitWallEnabled(e) ? 1 : 0)).join(""))' 2>&1)"
SEALJ="$ROOT/loki-ts/src/engine10/stages/seal.ts"
[ "$CWE" = "01100" ] && grep -q 'const wp = verdict3 === "VERIFIED" && commitWallEnabled() ? wpAll : { files: \[\], notes: wpAll.notes }, wallKept = verdict3 === "VERIFIED" && !commitWallEnabled() ? wpAll.files : \[\];' "$SEALJ" && grep -q 'wall_kept: { files: wallKept.map((f) => f.rel), sha256:' "$SEALJ" && ok "J2 seal: Wall publishing is off unless LOKI_COMMIT_WALL=1; a VERIFIED seal records the kept files, their sha256, rerun commands and sealed dir ($CWE)" || bad "J2 seal: commitWallEnabled gave '$CWE' or seal.ts is not wired"

# Acceptance normalizer (EXP-0009): the commit filter drops a NEW or MODIFIED lockfile whose manifest did not change (install churn), keeps one
# whose manifest changed in its directory or beneath it (workspace root), and the repo's own formatter pass never fails the run.
LK="$T/lockdrop"; mkdir -p "$LK/pkg" && git -C "$LK" init -q -b main && git -C "$LK" config user.name rs && git -C "$LK" config user.email rs@example.invalid
printf '{"name":"r"}\n' > "$LK/package.json"; printf 'l1\n' > "$LK/pnpm-lock.yaml"; printf '{"name":"p"}\n' > "$LK/pkg/package.json"; printf 'l1\n' > "$LK/pkg/package-lock.json"; printf '{"name":"b"}\n' > "$LK/pkg/b.json"
git -C "$LK" add -A . && git -C "$LK" commit -q -m base
LKR="$(LK="$LK" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { dropSet, formatChanged } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
const d = (staged) => dropSet(process.env.LK, staged, null, process.env).filter((x) => x.st !== "L").map((x) => x.f).sort().join(",") || "-";
const out = [
  d([{ st: "M", f: "pnpm-lock.yaml" }, { st: "M", f: "src/a.ts" }]),
  d([{ st: "A", f: "pkg/package-lock.json" }]),
  d([{ st: "M", f: "pnpm-lock.yaml" }, { st: "M", f: "package.json" }]),
  d([{ st: "M", f: "pnpm-lock.yaml" }, { st: "M", f: "pkg/package.json" }]),
  d([{ st: "M", f: "pkg/package-lock.json" }, { st: "M", f: "package.json" }]),
  d([{ st: "D", f: "pnpm-lock.yaml" }]),
  d([{ st: "M", f: "pkg/package-lock.json" }, { st: "M", f: "pkg/sub/package.json" }]),
];
console.log(out.join(" | "));
' 2>&1)"
[ "$LKR" = "pnpm-lock.yaml | pkg/package-lock.json | - | - | pkg/package-lock.json | - | -" ] && ok "commit filter: a modified or new lockfile with no manifest change is dropped; one whose manifest changed (own dir or a member) ships; a deletion is untouched" || bad "lockfile drop gave: $LKR"
LKT="$(LK="$LK" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { dropSet } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
const d = (task) => dropSet(process.env.LK, [{ st: "M", f: "pnpm-lock.yaml" }], null, process.env, undefined, undefined, undefined, task).filter((x) => x.st !== "L").length ? "drop" : "ship";
console.log(["bump lodash to 4.17.21", "refresh the lock file", "pin lodash to 4.17.20", "regenerate the lockfile", "fix CVE-2024-4067 by updating the lockfile", "update the dependencies of the api", "upgrade the express package", "regenerate pnpm-lock.yaml", "resolve the lockfile merge conflict", "reinstall to fix the lockfile", "add a login button", "update the readme", "refresh the page when the lock icon is clicked", "sync the lock screen timer", "resolve the merge conflict in the parser", "reinstall the app to fix the login", "fix the lockfile-unrelated parser bug", undefined].map(d).join(","));
' 2>&1)"
[ "$LKT" = "ship,ship,ship,ship,ship,ship,ship,ship,ship,ship,drop,drop,drop,drop,drop,drop,drop,drop" ] && ok "commit filter: a lockfile-only change ships when the task bumps or updates a dependency, names a CVE or the lockfile, or fixes a lockfile conflict; unrelated tasks drop it" || bad "task-aware lockfile drop gave: $LKT"
# GB LOKI_E10_BUILD_ARTIFACT_DROP: a generated or build file the run added is left out (ignored path, bytecode, a dist/build/target dir at the root or beside a
# manifest), unless the task names it or the repo tracks that output dir at base (a committed dist/ is kept).
GB="$T/gbdrop"; mkdir -p "$GB/src" "$GB/dist" "$GB/web" "$GB/docs" && git -C "$GB" init -q -b main && git -C "$GB" config user.name rs && git -C "$GB" config user.email rs@example.invalid
printf '*.log\n' > "$GB/.gitignore"; printf '[project]\nname = "g"\n' > "$GB/pyproject.toml"; printf 'x = 1\n' > "$GB/src/a.py"; printf 'kept\n' > "$GB/dist/keep.js"; printf '{"name":"web"}\n' > "$GB/web/package.json"; printf 'd\n' > "$GB/docs/index.md"; mkdir -p "$GB/lib.egg-info"; printf 'Name: lib\n' > "$GB/lib.egg-info/PKG-INFO"
git -C "$GB" add -A . && git -C "$GB" commit -q -m base
GBR="$(GB="$GB" ROOT="$ROOT" BASE="$(git -C "$GB" rev-parse HEAD)" bun --no-env-file --config=/dev/null -e '
const { dropSet, buildArtifactNotes } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
const A = (...fs) => fs.map((f) => ({ st: "A", f })), d = (staged, task) => dropSet(process.env.GB, staged, null, process.env, undefined, undefined, process.env.BASE, task).filter((x) => x.st !== "L").map((x) => x.f).sort().join(",") || "-";
const all = [...A("src/a.pyc", "web/tsconfig.tsbuildinfo", "build/lib/a.py", "web/dist/index.js", "dist/new.js", "run.log", "docs/build/notes.md", "tests/test_a.py", "src/b.py", "lib.egg-info/new.txt", "src/__pycache__/a.cpython-312.pyc"), { st: "M", f: "dist/keep.js" }];
const off = () => { process.env.LOKI_E10_BUILD_ARTIFACT_DROP = "0"; try { return d(all, "fix the parser"); } finally { delete process.env.LOKI_E10_BUILD_ARTIFACT_DROP; } };
console.log([d(all, "fix the parser"), d(A("web/dist/index.js", "src/b.py"), "regenerate web/dist/index.js"), off(), buildArtifactNotes(process.env.GB, ["run.log"], process.env.BASE, "fix").join()].join(" | "));
' 2>&1)"
[ "$GBR" = "build/lib/a.py,run.log,src/__pycache__/a.cpython-312.pyc,src/a.pyc,web/dist/index.js,web/tsconfig.tsbuildinfo | - | run.log,src/__pycache__/a.cpython-312.pyc | generated or build file left out of the commit: run.log" ] && ok "GB commit filter: bytecode, a tsbuildinfo, an ignored log and untracked build/ or dist/ output beside a manifest are left out; a committed dist/ (new and modified) or egg-info/, docs/build without a manifest, tests and source ship; a task naming the file keeps it; =0 opts out (the log is still left out by RO); the drop is noted ($GBR)" || bad "GB build-artifact drop gave: $GBR"
# RO LOKI_E10_RUN_OUTPUT_DROP: output the run's own commands write (nested .loki/, test-results/, coverage/ anywhere, caches, JUnit reports, logs) never ships;
# a tracked output dir and a task naming the file keep it.
mkdir -p "$GB/fixtures/coverage" && printf '{}\n' > "$GB/fixtures/coverage/data.json" && git -C "$GB" add -A . && git -C "$GB" commit -q -m fixtures
ROR="$(GB="$GB" ROOT="$ROOT" BASE="$(git -C "$GB" rev-parse HEAD)" bun --no-env-file --config=/dev/null -e '
const { dropSet } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
const A = (...fs) => fs.map((f) => ({ st: "A", f })), d = (staged, task) => dropSet(process.env.GB, staged, null, process.env, undefined, undefined, process.env.BASE, task).filter((x) => x.st !== "L").map((x) => x.f).sort().join(",") || "-";
const all = A("web/.loki/logs/run.txt", "test-results/.last-run.json", "docs/coverage/x.json", "junit.xml", "src/report.junit.xml", ".pytest_cache/v/cache", "fixtures/coverage/new.json", "src/c.py", "tests/test_c.py");
const off = () => { process.env.LOKI_E10_RUN_OUTPUT_DROP = "0"; try { return d(all, "fix the parser"); } finally { delete process.env.LOKI_E10_RUN_OUTPUT_DROP; } };
console.log([d(all, "fix the parser"), d(A("junit.xml", "src/c.py"), "write the junit.xml report"), off()].join(" | "));
' 2>&1)"
[ "$ROR" = ".pytest_cache/v/cache,docs/coverage/x.json,junit.xml,src/report.junit.xml,test-results/.last-run.json,web/.loki/logs/run.txt | - | -" ] && ok "RO commit filter: nested .loki/, test-results/, coverage/ anywhere, caches and JUnit reports the run created are left out; a tracked coverage dir, source and tests ship; a task naming the file keeps it; =0 opts out ($ROR)" || bad "RO run-output drop gave: $ROR"
# DN LOKI_E10_DIFF_NEED: deliver only what the fix needs. A formatting-only change (generated route tree reformatted, quotes and trailing commas) and a lint-suppression-only
# edit in a file outside the fix are left out; a real change, Python indentation (meaningful), an in-scope suppression edit, a task asking to reformat, and a task-named file stay.
DNR="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cf = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
const F = {
  "src/routeTree.gen.ts": { base: "export const routes = {a: \"x\", b: \"y\"}\n", head: "export const routes = {\n  a: '\''x'\'',\n  b: '\''y'\'',\n};\n" },
  "src/fix.ts": { base: "export const n = 1\n", head: "export const n = 2\n" },
  "pkg/block.py": { base: "if a:\n    x = 1\ny = 2\n", head: "if a:\n    x = 1\n    y = 2\n" },
  "pkg/quotes.py": { base: "x = '\''a'\''\n", head: "x = \"a\"\n" },
  "tools/other.py": { base: "import os  # noqa: F401\n", head: "import os\n" },
  "pkg/inscope.py": { base: "import sys  # noqa: F401\n", head: "import sys\n" },
};
const st = Object.keys(F).map((f) => ({ st: "M", f })), rd = (f) => F[f], outside = ["tools/other.py", "src/routeTree.gen.ts", "pkg/quotes.py", "pkg/block.py"];
const d = (task, env = { LOKI_E10_DIFF_NEED: "1" }, reading) => cf.needDrops(st, task, rd, outside, env, reading).map((x) => `${x.f}=${x.why === "formatting-only change" ? "fmt" : "supp"}`).join(",") || "-";
console.log([d("Fix the count"), d("Please reformat the routes", undefined, { formatting: { value: true, quote: "reformat the routes" } }), d("Fix the count", { LOKI_E10_DIFF_NEED: "0" }), d("Fix the count in src/routeTree.gen.ts"), cf.needDropNote({ f: "tools/other.py", why: "lint-suppression-only change outside the fix" })].join(" | "));
' 2>&1)"
[ "$DNR" = 'src/routeTree.gen.ts=fmt,pkg/quotes.py=fmt,tools/other.py=supp | tools/other.py=supp | - | pkg/quotes.py=fmt,tools/other.py=supp | lint-suppression-only change outside the fix left out of the delivered diff: tools/other.py' ] && ok "DN commit filter: a formatting-only change and a suppression-only edit outside the fix are left out; a real change, Python indentation, an in-scope suppression edit, a reformat task and a task-named file stay; =0 drops nothing ($DNR)" || bad "DN diff-need drop gave: $DNR"
grep -q 'const drop = \[...drop0, ...regen, ...need\];' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && grep -q '...need.map(needDropNote)' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && ok "DN wiring: the commit stage drops and names what the fix does not need" || bad "DN wiring missing in seal.ts"
# RD LOKI_E10_REGEN_DROP: a file only a verify run rewrote leaves the delivered diff; one a model stage also wrote, one the task names, and a regenerated doc whose
# changed lines carry a task keyword (regenerated in step with the change) stay; =0 drops nothing.
RDR="$(RD="$T/regen-run" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cf = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), rd = process.env.RD;
cf.noteRegenerated(rd, "verify", ["docs/system.md", "src/enc.go", "docs/encode.md", "docs/named.md"]);
cf.noteRegenerated(rd, "implement", ["src/enc.go"]);
const lines = { "docs/system.md": ["-run(\"/usr/bin/echo\")", "+run(\"/bin/echo\")"], "docs/encode.md": ["+  base64url_encode the value"], "docs/named.md": ["+x"], "src/other.go": ["+y"] };
const st = ["docs/system.md", "docs/encode.md", "docs/named.md", "src/enc.go", "src/other.go"].map((f) => ({ st: "M", f }));
const task = "Add a `base64url_encode` operator; also refresh docs/named.md";
const d = (env = { LOKI_E10_REGEN_DROP: "1" }) => cf.regenDrops(rd, st, task, (f) => lines[f] ?? [], env).map((x) => x.f).join(",") || "-";
console.log([JSON.stringify(cf.regeneratedPaths(rd)), d(), d({ LOKI_E10_REGEN_DROP: "0" }), cf.regenDropNote("docs/system.md")].join(" | "));
' 2>&1)"
[ "$RDR" = '["docs/encode.md","docs/named.md","docs/system.md"] | docs/system.md | - | rewritten only by Loki'"'"'s own check run, not by the change, and left out of the commit: docs/system.md' ] && ok "RD commit filter: a file only a verify run rewrote (a machine-specific doc) is left out; a file a model stage also wrote, a task-named file and a doc regenerated in step with the change stay; =0 drops nothing; the drop is noted ($RDR)" || bad "RD regenerated-file drop gave: $RDR"
grep -q '(name === "verify" && regenDropOn()) ? treeSnapshot(ctx.repoDir) : null' "$ROOT/loki-ts/src/engine10/machine.ts" && grep -q 'if (regenDropOn()) noteRegenerated(ctx.runDir, name,' "$ROOT/loki-ts/src/engine10/machine.ts" && grep -q 'const drop = \[...drop0, ...regen, ...need\];' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && grep -q '...regen.map(({ f }) => regenDropNote(f) + (theirs.has(f) ?' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && ok "RD wiring: the machine snapshots verify runs and records their writes; the commit stage drops and names the regenerated files" || bad "RD wiring missing in machine.ts or seal.ts"
# The diff stat names a non-ASCII path as it is, so the drop sets above can match it.
QP="$(QD="$T/quotepath" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { treeDiffStat } = await import(process.env.ROOT + "/loki-ts/src/util/safe_git.ts");
const { mkdirSync, writeFileSync } = await import("node:fs"); const { spawnSync } = await import("node:child_process");
const d = process.env.QD, name = "caf\u00e9.md"; mkdirSync(d, { recursive: true });
const git = (...a) => String(spawnSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@e.invalid", ...a], { encoding: "utf8" }).stdout).trim();
git("init", "-q"); writeFileSync(d + "/" + name, "a\n"); git("add", "."); git("commit", "-qm", "a"); const a = git("rev-parse", "HEAD");
writeFileSync(d + "/" + name, "b\n"); git("commit", "-qam", "b");
console.log(treeDiffStat(d, a, git("rev-parse", "HEAD"))?.paths?.[0]?.path === name);
' 2>&1)"
[ "$QP" = "true" ] && ok "diff stat: a non-ASCII path is not quoted" || bad "non-ASCII diff stat gave: $QP"
# SD stray check-written files (acc-170, RD now on by default, =0 opts out). (a) A NEW file only a check run wrote leaves the diff unless the task names its
# exact path or file name; a plain task word in it ("components") no longer keeps it. (b) The guard puts the picked paths back to base on disk, reruns the
# targeted tests, and restores and keeps them byte for byte when a test needs one. (c) targetedBreak runs only targeted checks, and reads "breaks" when
# none could run. (d) The run-end WIP commit honors the same drop set, so a path left out at commit cannot come back on a FAILED run.
SDR="$(SD="$T/sd-run" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cf = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), seal = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts"), rd = process.env.SD;
cf.noteRegenerated(rd, "verify", ["testdata/api_components__load", "testdata/named__load"]);
const task = "Schema components with a nil Items panic; the fixture testdata/named__load shows it";
const st = [{ st: "A", f: "testdata/api_components__load" }, { st: "A", f: "testdata/named__load" }];
const lines = () => ["+components: {}"];
const out = [cf.regenDrops(rd, st, task, lines, { LOKI_E10_REGEN_DROP: "1" }).map((x) => x.f).join(","), cf.regenDrops(rd, st, task, lines, {}).map((x) => x.f).join(","), cf.regenDrops(rd, st, task, lines, { LOKI_E10_REGEN_DROP: "0" }).map((x) => x.f).join(",") || "-"];
const ctx = (checks) => ({ repoDir: rd, outputs: () => ({ verify: { checks } }) });
const run = (pass, fail, seen) => (ms) => ({ run: (d, refs) => { seen.push(refs.map((r) => r.runner + ":" + r.path).join()); return { pass, fail }; } });
const seen = []; const checks = [{ name: "vitest:test/a.test.ts", result: "pass" }, { name: "full suite: npm", result: "pass" }, { name: "lint:eslint", result: "pass" }, { name: "vitest:test/b.test.ts", result: "fail" }];
out.push([seal.targetedBreak(ctx(checks), run(1, 0, seen)), seal.targetedBreak(ctx(checks), run(0, 1, [])), seal.targetedBreak(ctx(checks), run(0, 0, [])), seal.targetedBreak(ctx([]), run(0, 1, []))].join(","), seen.join(";"));
console.log(out.join(" | "));
' 2>&1)"
[ "$SDR" = "testdata/api_components__load | testdata/api_components__load | - | false,true,true,false | vitest:test/a.test.ts" ] && ok "SD drop: a new file only a check run wrote leaves the diff even when a plain task word (components) is in it, a file the task names by path stays, on by default, =0 drops nothing; targetedBreak runs only the passing targeted test, reads a fail as breaks, reads nothing-ran as breaks (fail safe) and no targeted test as no break" || bad "SD drop/targetedBreak: $SDR"
# OWN-ROWS (LOKI_E10_OWN_PROOF_ROWS): the without-change copies are started for the per-row split only when they already ran or fail-then-pass did not prove the change.
AOR="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { ownForRows: f } = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts");
console.log([f(false, true, {}), f(true, true, {}), f(false, false, {}), f(false, null, {}), f(false, true, { LOKI_E10_OWN_PROOF_ROWS: "1" })].join(" "));
' 2>&1)"
[ "$AOR" = "false true true true true" ] && ok "unit, ownForRows: the without-change copies are skipped for the per-row split when fail-then-pass proved the change; run when already run, when it did not prove, or with LOKI_E10_OWN_PROOF_ROWS=1" \
    || bad "ownForRows gave: $AOR (want: false true true true true)"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# HARNESS-RESTORE (util/safe_git.ts withTrackedRestored): a command Loki runs in the checkout leaves tracked files as it found them (content, deletion,
# exec bit); a file it creates stays; an untracked file it changes stays changed; LOKI_E10_REGEN_DROP=0 restores nothing.
HR="$T/harness-restore"; mkdir -p "$HR/sub"; printf '{"a":1}\n' > "$HR/config.json"; printf 'keep\n' > "$HR/sub/gone.txt"; printf 'x\n' > "$HR/tool.sh"; chmod +x "$HR/tool.sh"
git -C "$HR" init -q -b main; git -C "$HR" config user.name e2e; git -C "$HR" config user.email e2e@example.invalid; git -C "$HR" add -A .; git -C "$HR" commit -q -m base
printf 'mine\n' > "$HR/session-new.txt"
HRO="$(cd "$ROOT/loki-ts" && HR="$HR" bun --no-env-file --config=/dev/null -e '
const { withTrackedRestored } = await import("./src/util/safe_git.ts");
const { writeFileSync, rmSync, readFileSync, existsSync, statSync, chmodSync } = await import("node:fs");
const d = process.env.HR, got = [], rd = (p) => readFileSync(d + "/" + p, "utf8").trim();
const r = await withTrackedRestored(d, async () => { writeFileSync(d + "/config.json", "{\n  \"a\": 1,\n  \"b\": 2\n}\n"); rmSync(d + "/sub/gone.txt"); writeFileSync(d + "/tool.sh", "y\n"); chmodSync(d + "/tool.sh", 0o644); writeFileSync(d + "/made-by-command.txt", "out\n"); writeFileSync(d + "/session-new.txt", "theirs\n"); return 7; }, (p) => got.push(...p));
const first = [r, got.slice().sort().join(","), rd("config.json"), rd("sub/gone.txt"), rd("tool.sh"), (statSync(d + "/tool.sh").mode & 0o111) ? "x" : "-", existsSync(d + "/made-by-command.txt"), rd("session-new.txt")];
const n = got.length, off = await withTrackedRestored(d, async () => { writeFileSync(d + "/config.json", "off\n"); return 1; }, (p) => got.push(...p), { ...process.env, LOKI_E10_REGEN_DROP: "0" });
console.log([...first, off, rd("config.json"), got.length - n].join(" | "));' 2>&1)"
[ "$HRO" = '7 | config.json,sub/gone.txt,tool.sh | {"a":1} | keep | x | x | true | theirs | 1 | off | 0' ] && ok "HARNESS-RESTORE: a Loki-run command leaves tracked files as it found them; created and untracked files are not touched; =0 restores nothing" || bad "HARNESS-RESTORE gave: $HRO"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# RERUN-REUSE (proof_rerun.ts saveRerun, cachedRerun): a result, green or red, is the one result of its tree and script; a changed tracked file or a
# changed script has none.
RR="$T/rerun-reuse"; mkdir -p "$RR/.loki/runs/r1"; printf 'a\n' > "$RR/app.txt"
git -C "$RR" init -q -b main; git -C "$RR" config user.name e2e; git -C "$RR" config user.email e2e@example.invalid; git -C "$RR" add app.txt; git -C "$RR" commit -q -m base
printf '#!/bin/bash\ntrue\n' > "$RR/.loki/runs/r1/loki-proof.sh"
RRO="$(cd "$ROOT/loki-ts" && RR="$RR" bun --no-env-file --config=/dev/null -e '
const { saveRerun, cachedRerun } = await import("./src/engine10/proof_rerun.ts");
const { writeFileSync } = await import("node:fs");
const d = process.env.RR, rd = d + "/.loki/runs/r1", green = { exit: 0, seconds: 9, proved: 2, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: {} };
saveRerun(d, rd, green); const a = cachedRerun(d, rd)?.reused === true;
writeFileSync(d + "/app.txt", "b\n"); const b = cachedRerun(d, rd);
writeFileSync(d + "/app.txt", "a\n"); writeFileSync(rd + "/loki-proof.sh", "#!/bin/bash\nfalse\n"); const c = cachedRerun(d, rd);
saveRerun(d, rd, { ...green, exit: 1, failed: 1 }); const e = cachedRerun(d, rd);
console.log([a, String(b), String(c), e?.reused + ":" + e?.failed].join(" | "));' 2>&1)"
[ "$RRO" = "true | null | null | true:1" ] && ok "RERUN-REUSE: a tree and script have one result, green or red, and a change of either has none" || bad "RERUN-REUSE gave: $RRO"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# RESUME-BRANCH (e10ext/stop_restore.ts resumeOrigBranch): on the run branch the recorded start branch wins; elsewhere the current branch; a recorded
# branch that is gone, a missing record, or a record naming the run branch gives null (the run end detaches at the base commit).
RB="$T/resume-branch"; mkdir -p "$RB"; printf 'a\n' > "$RB/a.txt"
git -C "$RB" init -q -b main; git -C "$RB" config user.name e2e; git -C "$RB" config user.email e2e@example.invalid; git -C "$RB" add a.txt; git -C "$RB" commit -q -m base
git -C "$RB" branch feature; git -C "$RB" checkout -q -b loki/e10-x
RBO="$(cd "$ROOT/loki-ts" && RB="$RB" bun --no-env-file --config=/dev/null -e '
const { resumeOrigBranch: f } = await import("./src/e10ext/stop_restore.ts"); const { spawnSync } = await import("node:child_process");
const d = process.env.RB, ev = (b) => [{ type: "stage.completed", stage: "intake", data: { pr_base: { start_branch: b } } }], run = "loki/e10-x";
const onRun = [f(d, run, ev("main")), f(d, run, ev("gone")), f(d, run, []), f(d, run, ev(run))];
spawnSync("git", ["-C", d, "checkout", "-q", "feature"]);
const elsewhere = f(d, run, ev("main"));
spawnSync("git", ["-C", d, "checkout", "-q", run]);
const plain = { type: "stage.completed", stage: "intake", data: { start_branch: "main" } }; // no pull request target: no pr_base, only the name
const noTarget = [f(d, run, [plain]), f(d, run, [{ type: "run.started", data: { start_branch: "main" } }]), f(d, run, [plain, ev(run)[0]])];
console.log([onRun[0], elsewhere, onRun[1], onRun[2], onRun[3], ...noTarget].map(String).join(" "));' 2>&1)"
[ "$RBO" = "main feature null null null main main main" ] && ok "RESUME-BRANCH: a resume returns to the branch the run started on" || bad "RESUME-BRANCH gave: $RBO"
SG="$T/sd-guard"; mkdir -p "$SG/__snapshots__" "$SG/testdata" && git -C "$SG" init -q -b main && git -C "$SG" config user.name rs && git -C "$SG" config user.email rs@example.invalid
printf 'exports[`a`] = 1;\n' > "$SG/__snapshots__/a.snap"; printf 'x\n' > "$SG/app.ts"; git -C "$SG" add -A . && git -C "$SG" commit -q -m base; BASE_G="$(git -C "$SG" rev-parse HEAD)"
sd_guard() { # sd_guard <needs: none|cache>: dirty the snapshot, add a cache file, run the guard; print kept | dropped | snap | cache
    git -C "$SG" checkout -q "$BASE_G" -- .; printf 'exports[`a`] = 1;\nexports[`b`] = 2;\n' > "$SG/__snapshots__/a.snap"; printf 'cache\n' > "$SG/testdata/c__load"
    SGD="$SG" B="$BASE_G" NEED="$1" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cf = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), fs = await import("node:fs"), d = process.env.SGD;
const g = cf.guardRegenDrops(d, process.env.B, [{ st: "M", f: "__snapshots__/a.snap" }, { st: "A", f: "testdata/c__load" }], () => process.env.NEED === "cache" && !fs.existsSync(d + "/testdata/c__load"));
const snap = fs.readFileSync(d + "/__snapshots__/a.snap", "utf8").includes("`b`") ? "snap-head" : "snap-base", cache = fs.existsSync(d + "/testdata/c__load") ? "cache-kept" : "cache-gone";
console.log([g.kept.map((x) => x.f).join(",") || "-", g.dropped.map((x) => x.f).join(",") || "-", snap, cache].join(" | "));' 2>&1
}
SG1="$(sd_guard none)"; SG2="$(sd_guard cache)"
[ "$SG1" = "- | __snapshots__/a.snap,testdata/c__load | snap-base | cache-gone" ] && [ "$SG2" = "__snapshots__/a.snap,testdata/c__load | - | snap-head | cache-kept" ] && ok "SD guard: with no targeted test broken the picked snapshot goes back to base and the cache file is removed on disk; when a test needs one of them, both are restored byte for byte and kept" || bad "SD guard: [$SG1] [$SG2]"
WR="$T/sd-wip"; mkdir -p "$WR/__snapshots__" && git -C "$WR" init -q -b main && git -C "$WR" config user.name rs && git -C "$WR" config user.email rs@example.invalid
printf 'exports[`a`] = 1;\n' > "$WR/__snapshots__/a.snap"; printf 'a\n' > "$WR/app.ts"; git -C "$WR" add -A . && git -C "$WR" commit -q -m base; BASE_R="$(git -C "$WR" rev-parse HEAD)"
git -C "$WR" checkout -q -B loki/e10-wiprd "$BASE_R"; printf 'b\n' > "$WR/app.ts"; printf 'exports[`a`] = 1;\nexports[`z`] = 9;\n' > "$WR/__snapshots__/a.snap"; mkdir -p "$WR/testdata"; printf 'cache\n' > "$WR/testdata/c__load"
mkdir -p "$WR/.loki/runs/e10-wiprd"; printf '{"paths":["__snapshots__/a.snap","testdata/c__load"]}\n' > "$WR/.loki/runs/e10-wiprd/regenerated.json"
W="$WR" B="$BASE_R" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commitUnsealedWork } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts");
commitUnsealedWork(true, process.env.W, process.env, "e10-wiprd", { base_sha: process.env.B, task: "fix the parser bug" });' >/dev/null 2>&1
SDW="$(git -C "$WR" diff --name-only "$BASE_R" HEAD | tr '\n' ' ')| $(git -C "$WR" status --porcelain -- . ':!.loki' | tr '\n' ' ')"
[ "$SDW" = "app.ts | " ] && ok "SD WIP commit: on a FAILED run the WIP commit leaves out the check-rewritten snapshot and the check-written cache file, and the tree is clean for the checkout back" || bad "SD WIP commit: [$SDW]"
grep -q 'const regenG = guardRegenDrops(ctx.repoDir, ctx.baseSha, regen0.filter(({ f }) => !theirs.has(f)), () => targetedBreak(ctx)), regen = \[...regenG.dropped, ...regen0.filter(({ f }) => theirs.has(f))\];' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && grep -q '...regenG.kept.map(({ f }) => regenKeptNote(f))' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && ok "SD wiring: the commit stage guards RD's picks and names the kept ones on the receipt" || bad "SD wiring missing in seal.ts"
printf '#!/bin/sh\nfor f in "$@"; do printf "formatted\\n" >> "$f"; done\n' > "$LK/node_modules-biome.sh"; mkdir -p "$LK/node_modules/.bin"; cp "$LK/node_modules-biome.sh" "$LK/node_modules/.bin/biome"; rm "$LK/node_modules-biome.sh"; chmod +x "$LK/node_modules/.bin/biome"
printf '{}\n' > "$LK/biome.json"
FMT="$(LK="$LK" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { formatChanged } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), fs = await import("node:fs");
const a = formatChanged(process.env.LK, [{ st: "M", f: "pkg/b.json" }], new Set());
const touched = fs.readFileSync(process.env.LK + "/pkg/b.json", "utf8").includes("formatted");
fs.writeFileSync(process.env.LK + "/node_modules/.bin/biome", "#!/bin/sh\nexit 1\n");
const b = formatChanged(process.env.LK, [{ st: "M", f: "pkg/b.json" }], new Set());
fs.rmSync(process.env.LK + "/node_modules/.bin/biome");
const c = formatChanged(process.env.LK, [{ st: "M", f: "pkg/b.json" }], new Set());
console.log(JSON.stringify([a, touched, b, c]));
' 2>&1)"
[ "$FMT" = '[["pkg/b.json"],true,[],[]]' ] && ok "formatter pass: a repo-local biome rewrites the changed file; a failing or missing formatter is a silent no-op" || bad "formatter pass gave: $FMT"
# J1 LOKI_E10_FORMAT_RESOLVE (default on, =0 opts out): the formatter binary is resolved like verify's linter. A fake ruff lives only in the repo's .venv (PATH has none), "formats" by
# rewriting BAD to ok, and prints the formatted stdin in --stdin-filename mode. Base-clean a.py and new c.py are formatted; b.py, already unformatted on base, is left alone and recorded;
# the commit record names the venv binary. =0 spawns the bare `ruff`, which is not on PATH, and formats nothing.
FV="$T/fmtvenv"; rm -rf "$FV"; mkdir -p "$FV/.venv/bin"; git init -q -b main "$FV"
printf '[tool.ruff]\nline-length = 88\n' > "$FV/pyproject.toml"; printf 'x = 1\n' > "$FV/a.py"; printf 'y = BAD\n' > "$FV/b.py"
printf '#!/bin/sh\n[ "$1" = format ] || exit 2; shift\nif [ "$1" = --stdin-filename ]; then perl -pe "s/BAD/ok/g"; exit 0; fi\nfor f in "$@"; do perl -pi -e "s/BAD/ok/g" "$f"; done\n' > "$FV/.venv/bin/ruff"; chmod +x "$FV/.venv/bin/ruff"
git -C "$FV" add -- . && git -C "$FV" -c user.name=f -c user.email=f@x commit -q -m base
FVB="$(git -C "$FV" rev-parse HEAD)"
printf 'x = BAD\n' > "$FV/a.py"; printf 'y = BAD\nz = BAD\n' > "$FV/b.py"; printf 'c = BAD\n' > "$FV/c.py"
FVR="$(FV="$FV" FVB="$FVB" ROOT="$ROOT" PATH="/usr/bin:/bin" "$(command -v bun)" --no-env-file --config=/dev/null -e '
const { formatChangedRecord } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), fs = await import("node:fs"), d = process.env.FV;
const st = [{ st: "M", f: "a.py" }, { st: "M", f: "b.py" }, { st: "A", f: "c.py" }], rd = (f) => fs.readFileSync(d + "/" + f, "utf8");
const r = formatChangedRecord(d, st, new Set(), { ...process.env }, process.env.FVB), rec = r.records[0] ?? {};
const out = [r.formatted.join("+"), rd("a.py").trim(), rd("b.py").includes("BAD"), rd("c.py").trim(), rec.tool, String(rec.cmd).endsWith(".venv/bin/ruff format"), JSON.stringify(rec.skipped)];
fs.writeFileSync(d + "/a.py", "x = BAD\n");
const off = formatChangedRecord(d, [{ st: "M", f: "a.py" }], new Set(), { ...process.env, LOKI_E10_FORMAT_RESOLVE: "0" }, process.env.FVB);
out.push(off.formatted.length, rd("a.py").includes("BAD"), String(off.records[0]?.error ?? "").startsWith("formatter not runnable: ruff"));
console.log(out.join(" | "));' 2>&1)"
[ "$FVR" = 'a.py+c.py | x = ok | true | c = ok | ruff | true | [{"file":"b.py","why":"base text is not formatter-clean"}] | 0 | true | true' ] && ok "J1 formatter: the repo venv's ruff formats the base-clean modified file and the new file, leaves a file already unformatted on base alone with the reason, and the record names the venv binary; =0 spawns the bare ruff (not on PATH), formats nothing and records why" || bad "J1 formatter gave: $FVR"
# FF LOKI_E10_FORMAT_FALLBACK (default on, =0 opts out): the formatter resolves like verify's linter, fallbacks included. Neither repo has a ruff the resolved command can start:
# (uvrun) uv.lock plus a `uv` whose `uv run -- ruff` exits 2 (ruff not in the task venv); (bare) no venv, no uv, no ruff on PATH. A fake `uvx` runs ruff. Both use `uvx ruff format`,
# format the base-clean file and the new file, leave the file unformatted on base alone, and record the fallback; =0 formats nothing.
FF="$T/fmtfb"; rm -rf "$FF"; mkdir -p "$FF/bin"
printf '#!/bin/sh\n[ "$1" = ruff ] || exit 3; shift\n[ "$1" = format ] || exit 2; shift\nif [ "$1" = --stdin-filename ]; then perl -pe "s/BAD/ok/g"; exit 0; fi\nfor f in "$@"; do perl -pi -e "s/BAD/ok/g" "$f"; done\n' > "$FF/bin/uvx"; chmod +x "$FF/bin/uvx"
for kind in uvrun bare; do
    R="$FF/$kind"; mkdir -p "$R"; git init -q -b main "$R"
    printf '[tool.ruff]\nline-length = 88\n' > "$R/pyproject.toml"; printf 'x = 1\n' > "$R/a.py"; printf 'y = BAD\n' > "$R/b.py"
    [ "$kind" = uvrun ] && { printf 'version = 1\n' > "$R/uv.lock"; mkdir -p "$FF/uvbin"; printf '#!/bin/sh\necho "error: Failed to spawn: ruff" >&2\nexit 2\n' > "$FF/uvbin/uv"; chmod +x "$FF/uvbin/uv"; }
    git -C "$R" add -- . && git -C "$R" -c user.name=f -c user.email=f@x commit -q -m base
    printf 'x = BAD\n' > "$R/a.py"; printf 'y = BAD\nz = BAD\n' > "$R/b.py"; printf 'c = BAD\n' > "$R/c.py"
done
FFP="$FF/bin:$FF/uvbin:/usr/bin:/bin"
FFR="$(FF="$FF" ROOT="$ROOT" PATH="$FFP" "$(command -v bun)" --no-env-file --config=/dev/null -e '
const { formatChangedRecord } = await import(process.env.ROOT + "/loki-ts/src/e10ext/commit_filter.ts"), fs = await import("node:fs"), cp = await import("node:child_process");
const st = [{ st: "M", f: "a.py" }, { st: "M", f: "b.py" }, { st: "A", f: "c.py" }], out = [];
for (const kind of ["uvrun", "bare"]) {
  const d = process.env.FF + "/" + kind, base = cp.execFileSync("git", ["-C", d, "rev-parse", "HEAD"]).toString().trim(), rd = (f) => fs.readFileSync(d + "/" + f, "utf8");
  const r = formatChangedRecord(d, st, new Set(), { ...process.env }, base), rec = r.records[0] ?? {};
  out.push(`${kind}: ${r.formatted.join("+")} ${rd("b.py").includes("BAD")} ${rec.cmd} ${rec.fallback ? "fallback" : "none"} ${JSON.stringify(rec.skipped)}`);
  fs.writeFileSync(d + "/a.py", "x = BAD\n");
  const off = formatChangedRecord(d, [{ st: "M", f: "a.py" }], new Set(), { ...process.env, LOKI_E10_FORMAT_FALLBACK: "0" }, base);
  out.push(`${kind} off: ${off.formatted.length} ${rd("a.py").includes("BAD")}`);
}
console.log(out.join(" | "));' 2>&1)"
[ "$FFR" = 'uvrun: a.py+c.py true uvx ruff format fallback [{"file":"b.py","why":"base text is not formatter-clean"}] | uvrun off: 0 true | bare: a.py+c.py true uvx ruff format fallback [{"file":"b.py","why":"base text is not formatter-clean"}] | bare off: 0 true' ] && ok "FF formatter: when uv run (no ruff in the venv) or a bare ruff cannot start, the linter's uvx fallback formats the base-clean and new files, the file unformatted on base stays untouched, the fallback is recorded; =0 formats nothing ($FFR)" || bad "FF formatter fallback gave: $FFR"
grep -q 'toolFallbacks(ctx.repoDir, "ruff")' "$ROOT/loki-ts/src/engine10/stages/verify.ts" && grep -q 'toolFallbacks(repoDir, "ruff", env).map' "$ROOT/loki-ts/src/runner/repo_profile.ts" && ok "FF wiring: verify's linter and the commit-stage formatter share util/check_result.ts toolFallbacks" || bad "FF wiring: the linter and the formatter do not share toolFallbacks"
grep -q 'fmtRec = formatChangedRecord(ctx.repoDir, staged, dropped, process.env, ctx.baseSha), fmt = fmtRec.formatted;' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && grep -q 'const format = fmtRec.records.length ? { format: fmtRec.records } : {};' "$ROOT/loki-ts/src/engine10/stages/seal.ts" && ok "J1 wiring: the commit stage formats with the base commit and records the formatter pass on its data" || bad "J1 wiring: the commit stage does not pass the base or record the formatter pass"

# A workspace whose package vitest config merges the root config, and the root config sets `projects` (zod): `cd packages/a && npx vitest run <file>` never starts
# ("No projects were found"; it drove four zod implementers to edit vitest.config.ts). The generated command runs from the root instead and passes on real vitest;
# a package whose config does not merge the root, or a root without projects, keeps the package directory.

prepare_workspace_vitest() {
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${RV_PREINSTALLED_ROOT:-}${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then
        stage_fixture_node_modules "$WSV" "$WS/node_modules" vitest "$WSV" vitest
    else
        (cd "$WS" && ${TOM[@]+"${TOM[@]}"} npm install "vitest@$WSV" --no-audit --no-fund --silent >/dev/null 2>&1)
    fi
}

WS="$T/vwork"; WSV=4.0.16
mkdir -p "$WS/packages/a/src" "$WS/packages/b/src" && printf '{"private":true,"type":"module"}\n' > "$WS/package.json"
if prepare_workspace_vitest && [ -x "$WS/node_modules/.bin/vitest" ]; then
    printf 'import { defineConfig } from "vitest/config"\nexport default defineConfig({ test: { projects: ["packages/*"], watch: false } })\n' > "$WS/vitest.config.ts"
    printf '{"name":"a","type":"module"}\n' > "$WS/packages/a/package.json"; printf '{"name":"b","type":"module"}\n' > "$WS/packages/b/package.json"
    printf 'import { defineProject, mergeConfig } from "vitest/config"\nimport rootConfig from "../../vitest.config.js"\nexport default mergeConfig(rootConfig, defineProject({}))\n' > "$WS/packages/a/vitest.config.ts"
    printf 'import { defineProject } from "vitest/config"\nexport default defineProject({})\n' > "$WS/packages/b/vitest.config.ts"
    for p in a b; do printf 'import { expect, it } from "vitest"\nit("ok", () => expect(1).toBe(1))\n' > "$WS/packages/$p/src/x.test.ts"; done
    WSOLD="$(cd "$WS/packages/a" && NO_COLOR=1 ${TO[@]+"${TO[@]}"} npx --no-install vitest run src/x.test.ts 2>&1 | grep -ciE "no projects were found")"
    [ "${WSOLD:-0}" -ge 1 ] && ok "real vitest $WSV: the old package-directory command fails on the base with 'No projects were found'" || bad "workspace fixture did not reproduce the failing command"
    WSR="$(WS="$WS" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commandFor } = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), cp = await import("node:child_process");
const out = [];
for (const p of ["a", "b"]) {
  const c = commandFor({ runner: "vitest", path: `packages/${p}/src/x.test.ts` }, process.env.WS, null);
  const r = cp.spawnSync(c.cmd, c.args, { cwd: c.cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  out.push(`${p}:${c.cwd === process.env.WS ? "root" : "pkg"}:${r.status}:${/1 passed/.test(r.stdout + r.stderr)}`);
}
console.log(out.join(" "));' 2>&1)"
    [ "$WSR" = "a:root:0:true b:pkg:0:true" ] && ok "real vitest: the merged-root package runs from the root and passes; a package that does not merge the root keeps its own directory ($WSR)" || bad "generated vitest commands: $WSR"
    # A real failing test in the root-run case prints "FAIL  |a| src/x.test.ts > bad" (project prefix, project-relative path): the parser must still see a failing id, keep the check failed
    # with that line as its first error, and the full-suite attribution must name packages/a/src/x.test.ts (not another file) as the file the id belongs to.
    printf 'import { expect, it } from "vitest"\nit("bad", () => expect(1).toBe(2))\nit("ok", () => expect(1).toBe(1))\n' > "$WS/packages/a/src/x.test.ts"
    WSF="$(WS="$WS" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { commandFor, classifyCheck, firstError } = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), { failIds, idNamesFile } = await import(process.env.ROOT + "/loki-ts/src/engine10/failures.ts"), cp = await import("node:child_process");
const c = commandFor({ runner: "vitest", path: "packages/a/src/x.test.ts" }, process.env.WS, null);
const r = cp.spawnSync(c.cmd, c.args, { cwd: c.cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } }), out = r.stdout + r.stderr;
const ids = failIds(out), id = ids.find((i) => i.includes(" > ")) ?? "";
console.log([c.cwd === process.env.WS ? "root" : "pkg", r.status, classifyCheck({ kind: "test", ok: false, cut: false, missing: false, out }).result, ids.length > 0, /^FAIL \|a\| src\/x\.test\.ts > bad/.test(firstError(out)), idNamesFile(id, "packages/a/src/x.test.ts"), idNamesFile(id, "packages/a/src/other.test.ts")].join(" "));' 2>&1)"
    [ "$WSF" = "root 1 fail true true true false" ] && ok "real vitest root run: a failing test prints a project-prefixed id; it stays a failure with ids and the id names packages/a/src/x.test.ts, not another file ($WSF)" || bad "root-run failure parse: $WSF"
else
    if [ "${LOKI_STACKS_REQUIRE:-0}" = 1 ]; then bad "real vitest workspace: requires Vitest 4.0.16 (LOKI_STACKS_REQUIRE=1: this leg must run here)"; else printf '  SKIP: real vitest workspace: requires Vitest 4.0.16 (offline?)\n'; fi
fi

# A batched vitest file reads exactly as the same file run alone: real vitest 4.0.16 non-TTY output vs vitestFileText of its JSON report.
PAR="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const v = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), cr = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), { failIds } = await import(process.env.ROOT + "/loki-ts/src/engine10/failures.ts");
const real = [" RUN  v4.0.16 /x", "", " ❯ t2/z.test.ts (2 tests | 1 failed) 3ms", "       × deep fails 3ms", "     ✓ ok 0ms", "", " FAIL  t2/z.test.ts > outer > inner > deep fails", "AssertionError: expected 'a' to be 'b' // Object.is equality", "", " Test Files  1 failed (1)", "      Tests  1 failed | 1 passed (2)", "   Duration  110ms"].join("\n");
const synth = v.vitestFileText("t2/z.test.ts", [{ ancestorTitles: ["outer", "inner"], status: "failed", title: "deep fails", failureMessages: ["AssertionError: expected 'a' to be 'b' // Object.is equality"] }, { ancestorTitles: ["outer"], status: "passed", title: "ok", failureMessages: [] }]).out;
const look = (t) => JSON.stringify([cr.ran(t), cr.skipped(t), failIds(t).sort(), cr.firstError(t), cr.classifyCheck({ kind: "test", ok: false, cut: false, missing: false, out: t }).result]);
console.log(look(real) === look(synth) ? "same" : look(real) + " vs " + look(synth));
' 2>&1)"
[ "$PAR" = same ] && ok "a batched vitest file gives the same count, ids, first error and result as the file run alone" || bad "batched vs per-file parse differs: $PAR"

# A suite's count is read from the stream the runner wrote its summary on, only when the joined text gives none.
# Red by: dropping the "other stream holds no summary" test (row 2), raising the 12 lines of tailLines (row 3).
STRM="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const cr = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts");
const sum = " Test Files  1 passed (1)\n      Tests  16 passed (16)", noise = Array.from({ length: 13 }, (_, i) => "warning " + i).join("\n");
const n = (stdout, stderr, streams = true) => cr.classifyCheck({ kind: "test", ok: true, out: stdout + "\n" + stderr, ...(streams ? { streams: { stdout, stderr } } : {}) }).n ?? null;
console.log(JSON.stringify([n(sum, noise), n(sum, noise, false), n(sum, sum + "\n" + noise), n(sum + "\n" + noise, "")]));
' 2>&1)"
[ "$STRM" = '[16,null,null,null]' ] && ok "a suite summary on one stream is read past the other stream's lines, never past a second summary" || bad "count by stream: $STRM"

# A batch vouches only for what a file run alone would say: a file whose afterAll throws (status failed, every test passed) runs alone, and
# an unhandled rejection anywhere makes the batch vouch for nothing, also when a failed file already explains the nonzero exit (a mixed
# pass/fail/unhandled batch: only the unhandled banner catches it). Real vitest 2.1.9, 4.0.16, 4.1.12 and 5.1.0 report these this way; stand-in vitest.
B="$T/vbatch"; mkdir -p "$B"
printf 'import { test } from "vitest";\ntest("fine", () => {});\n' > "$B/fine.test.ts"
printf 'import { test } from "vitest";\n/*hookfail*/\ntest("ok", () => {});\n' > "$B/hook.test.ts"
printf 'import { test } from "vitest";\n/*unhandled*/\ntest("ok", () => {});\n' > "$B/unh.test.ts"
printf 'import { test } from "vitest";\ntest("bad", () => {}); /*red*/\n' > "$B/red.test.ts"
VB="$(B="$B" ROOT="$ROOT" PATH="$FIX/vitest-bin:$PATH" bun --no-env-file --config=/dev/null -e '
const v = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), sig = new AbortController().signal;
const show = (m) => (m ? [...m.entries()].map(([k, f]) => k.replace(".test.ts", "") + ":" + f.ok).sort().join(",") : "null");
const out = [];
for (const fs of [["fine.test.ts", "hook.test.ts"], ["fine.test.ts", "unh.test.ts"], ["fine.test.ts", "red.test.ts", "hook.test.ts"], ["fine.test.ts", "red.test.ts", "unh.test.ts"]]) out.push(show(await v.vitestBatch(process.env.B, fs, sig)));
console.log(out.join(" | "));
' 2>&1)"
[ "$VB" = "fine:true | null | fine:true,red:false | null" ] && ok "batch: a throwing afterAll runs alone, an unhandled rejection voids the batch even beside a failed file, assertion failures stay vouched" || bad "batch vouching gave: $VB (want: fine:true | null | fine:true,red:false | null)"

# The same monorepo, but the fix round moves the Wall (E2E_STUB_FIX=rank makes C2 pass, C3 still fails): that round made progress on the Wall, so
# the next round runs; round 2 changes nothing on the Wall, and only then is the work delivered NOT PROVEN.
M2="$T/mono2"
OUT2="$(cd "$M2" && LOKI_SESSION_MODEL=sonnet LOKI_E10_ONE_ROAD=0 PATH="$FIX/vitest-bin:$PATH" E2E_STUB_MODE=stack E2E_STUB_TARGET=frontend/src/hooks/useApi.ts E2E_STUB_FIX=rank \
    E2E_STUB_SNIPPET='export function useSearch(q: string): string { return api.get(`/search?q=${q}`); }' E2E_STUB_WALL=vitestred LOKI_E10_WALL=1 E2E_STUB_PROJECT="$PROJ" \
    LOKI_E10_PLAN=1 LOKI_E10_NO_FETCH=1 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "add a useSearch(q) hook that calls GET /search through the api client" --no-pr </dev/null 2>&1)"; RC2=$?
EV2="$(ls "$M2"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
R2="$( [ -n "$EV2" ] && python3 -I -c 'import json,sys; ev=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]; print(sum(1 for e in ev if e["type"]=="fix.round"))' "$EV2")"
[ "$R2" = 2 ] && grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$OUT2" && ok "mono: a fix round that moves the Wall earns the next round; delivered NOT_PROVEN after the round that does not (rc $RC2)" \
    || { bad "mono: Wall moved by round 1: fix rounds ${R2:-?}, outcome $(printf '%s\n' "$OUT2" | sed -n 's/^Outcome:[[:space:]]*//p') (rc $RC2)"; printf '%s\n' "$OUT2" | tail -8 | sed 's/^/    | /'; }

# FireLater#21-shaped: backend/ and frontend/ vitest packages, the root runs no tests; frontend/src/lib/api.ts has its own green test, and 4 page tests
# import the client, 2 red on base (p1 also fails with real vitest's TypeError wording when api.ts contains BROKEN). Each run below starts from a copy.
#   same:     a lean task naming api.ts, the page tests failing the same way: they feed one fix round (they could be the task's bug), then the same-error
#             remainder is pre-existing; delivered NOT PROVEN naming p1 and p2 as capped. Before this the run ended with no PR (SPEC_CONFLICT on FireLater).
#   conflict: the same, but the fix session answers LOKI_SPEC_CONFLICT: one re-verify (no session) excuses them and the run is still NOT PROVEN.
#   changed:  the task's change makes p1 throw a TypeError (same failing id, new error): p1 is never excused, and the run is not delivered.
#   unnamed:  the same broken change from a task that names no file: p1 is still never excused, and the run is never VERIFIED.
M3="$T/mono3"
mkdir -p "$M3/backend/tests" "$M3/frontend/src/lib/__tests__"
printf 'node_modules\n.next/\n' > "$M3/.gitignore"
printf '{ "name": "mono-api", "private": true, "scripts": { "test": "vitest run" } }\n' > "$M3/backend/package.json"
printf '{ "name": "mono-web", "private": true, "scripts": { "test": "vitest run" } }\n' > "$M3/frontend/package.json"
printf 'import { test, expect } from "vitest";\ntest("ok", () => { expect(1).toBe(1); });\n' > "$M3/backend/tests/ok.test.ts"
printf 'export const api = { get: (p: string): string => `GET ${p}` };\n// LOKI_STUB_INSERT\n' > "$M3/frontend/src/lib/api.ts"
printf 'import { test, expect } from "vitest";\nimport { api } from "../api";\ntest("get", () => { expect(api.get("/x")).toBe("GET /x"); });\n' > "$M3/frontend/src/lib/__tests__/api.test.ts"
for i in 1 2 3 4; do
    mkdir -p "$M3/frontend/src/app/p$i/__tests__"; red=""; [ "$i" -le 2 ] && red=" /*red*/"; [ "$i" = 1 ] && red="$red /*throws:BROKEN*/"
    printf 'import { test, expect, describe } from "vitest";\nimport { api } from "../../../lib/api";\n// reads readFileSync(join(root, "frontend/src/lib/api.ts")) through the client\ndescribe("page %s", () => {\n  test("renders", () => { expect(1).toBe(1); });\n  test("has gray background", () => { expect(api.get("/p")).toBe("GET /p");%s });\n});\n' "$i" "$red" > "$M3/frontend/src/app/p$i/__tests__/page.test.ts"
done
git -C "$M3" init -q -b main && git -C "$M3" config user.name rs && git -C "$M3" config user.email rs@example.invalid
git -C "$M3" add -A . && git -C "$M3" commit -q -m base
for leg in same same0 conflict changed unnamed; do cp -R "$M3" "$T/mono3-$leg"; done
m3() { # m3 <leg> <task> <snippet> [VAR=value...]: one run, then one summary line per fact
    local leg="$1" task="$2" snip="$3"; shift 3
    local d="$T/mono3-$leg"
    M3OUT="$(cd "$d" && env LOKI_SESSION_MODEL=sonnet LOKI_E10_ONE_ROAD=0 PATH="$FIX/vitest-bin:$PATH" E2E_STUB_MODE=stack E2E_STUB_TARGET=frontend/src/lib/api.ts E2E_STUB_SNIPPET="$snip" E2E_STUB_PROJECT="$PROJ" \
        LOKI_E10_NO_FETCH=1 "$@" ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$task" --no-pr </dev/null 2>&1)"; M3RC=$?
    local ev; ev="$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
    M3S="$( [ -n "$ev" ] && python3 -I - "$ev" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
vs = [e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"]
v = vs[-1] if vs else {}
done = next((e["data"] for e in ev if e["type"] == "run.completed"), {})
pages = lambda xs: sorted(n.split("/app/")[1].split("/")[0] for n in xs if "/app/p" in n and not n.startswith("full suite"))
print("fix_rounds %d" % sum(1 for e in ev if e["type"] == "fix.round"))
print("pre_red %s" % ",".join(pages(v.get("pre_red_checks", []))))
print("capped %s" % ",".join(pages(n.split(": ", 1)[1] for n in done.get("not_proven", []) if n.startswith("relevant test already failing on base"))))
print("verdict %s" % done.get("verdict"))
print("base_red_conflict %s" % any(n.startswith("a fix round stopped saying the remaining failures pre-exist on base") for n in done.get("not_proven", [])))
PY
)"
    printf '%s\n' "$M3S" | sed "s/^/    mono3 $leg: /"
}
got() { grep -qx "$1" <<< "$M3S"; }
m3 same "$NAMED" 'export const del = (p: string): string => `DELETE ${p}`;'
got 'fix_rounds 0' && got 'pre_red p1,p2' && got 'capped ' && got 'verdict NOT_PROVEN' && grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$M3OUT" \
    && ok "mono3 same (COLLATERAL-BASELINE on): base-red page tests that import the named api.ts, unedited with their paired pages unchanged and equal to the intake baseline, are pre-existing at once: no fix round, no COLLATERAL_RED cap (rc $M3RC)" \
    || { bad "mono3 same: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
# 11.209.0 (LOKI_E10_COLLATERAL_RERUN) excuses a test this verify's own base rerun measured red, with no fix round. This leg exists to
# cover the fix-round path, so it turns that rule off as well as the intake baseline (bisected 2026-12-09: the leg was stale, not the product).
m3 same0 "$NAMED" 'export const del = (p: string): string => `DELETE ${p}`;' LOKI_E10_COLLATERAL_BASELINE=0 LOKI_E10_COLLATERAL_RERUN=0
got 'fix_rounds 1' && got 'pre_red p1,p2' && got 'capped p1,p2' && got 'verdict NOT_PROVEN' && grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$M3OUT" \
    && ok "mono3 same0 (LOKI_E10_COLLATERAL_BASELINE=0): the same tests feed one fix round, then are pre-existing; delivered NOT_PROVEN naming them as capped (rc $M3RC)" \
    || { bad "mono3 same0: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
m3 conflict "$NAMED" 'export const del = (p: string): string => `DELETE ${p}`;' E2E_STUB_FIX=conflict
got 'pre_red p1,p2' && got 'verdict NOT_PROVEN' && ok "mono3 conflict: a fix-round conflict over those same failures is re-verified and delivered NOT_PROVEN, not SPEC_CONFLICT (rc $M3RC)" \
    || { bad "mono3 conflict: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
m3 changed "$NAMED" 'export const del = (p: string): string => `DELETE ${p}`; // BROKEN'
! grep -q '^pre_red .*p1' <<< "$M3S" && ! got 'verdict NOT_PROVEN' && ! got 'verdict VERIFIED' && ! grep -qx 'fix_rounds 0' <<< "$M3S" \
    && ok "mono3 changed: a base-red test the change breaks with a new error is never pre-existing; fix round, no delivery ($(printf '%s\n' "$M3S" | grep verdict))" \
    || { bad "mono3 changed: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
m3 unnamed "add a del(p) helper to the frontend client" 'export const del = (p: string): string => `DELETE ${p}`; // BROKEN'
! grep -q '^pre_red .*p1' <<< "$M3S" && ! got 'verdict VERIFIED' \
    && ok "mono3 unnamed: the same broken change from a task naming no file is never VERIFIED and p1 is never excused ($(printf '%s\n' "$M3S" | grep verdict))" \
    || { bad "mono3 unnamed: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }

# fl24 (FireLater#24 on v11.139.0), the same monorepo with its vitest resolvable only from frontend/node_modules (FAKE_VITEST_NEEDS_DEPS) and a task naming
# no file. A base rerun gets the head's node_modules only while the environment is as intake left it (base_guard.ts envChangedSince).
#   buildinfo: the change session rewrites the ignored frontend/tsconfig.tsbuildinfo, as `tsc --noEmit` does. That is a tool's output, not the environment:
#              the base rerun keeps its dependencies, p1 and p2 fail the same way there, and they are pre-existing with no fix round. On v11.139.0 the base
#              ran without node_modules, parsed no ids, and the red page tests blocked the run.
#   envlocal:  the session rewrites the ignored frontend/.env.local, a real environment change, so the base rerun stays without dependencies (fail closed)
#              and parses no id. The page tests are untouched, node_modules is as intake left it, and every failing id is in the frontend suite's intake
#              baseline on this base commit with the error line it recorded there, so they are pre-existing with no fix round (FireLater#24, 2026-11-17: 22 such
#              page tests blocked a run after next-env.d.ts changed). Ids alone are not enough: the fl24 targeted unit's othererr case.
#   envlocal0: the same with LOKI_E10_BASE_RED_BY_ID=0: the page tests feed a fix round, which stops with LOKI_SPEC_CONFLICT saying they pre-exist on
#              base. Every failing id is red in the intake baseline and no failure names the change, so the stop is pre-existing red: NOT PROVEN with a
#              NOT PROVEN line, never SPEC_CONFLICT.
M4="$T/mono4"; cp -R "$M3" "$M4"
printf 'node_modules\n.next/\n.env.local\ntsconfig.tsbuildinfo\n' > "$M4/.gitignore"
mkdir -p "$M4/frontend/node_modules" "$M4/backend/node_modules" && printf '{"v":1}\n' > "$M4/frontend/tsconfig.tsbuildinfo" && printf 'API=1\n' > "$M4/frontend/.env.local"
git -C "$M4" add -A . && git -C "$M4" commit -q -m "ignore local files"
for leg in buildinfo envlocal envlocal0; do cp -R "$M4" "$T/mono3-$leg"; done
UNNAMED_OK='export const del = (p: string): string => `DELETE ${p}`;'
m3 buildinfo "add a del(p) helper to the frontend client" "$UNNAMED_OK" FAKE_VITEST_NEEDS_DEPS=1 E2E_STUB_EDIT_FILE=frontend/tsconfig.tsbuildinfo E2E_STUB_EDIT_FROM='"v":1' E2E_STUB_EDIT_TO='"v":2'
got 'fix_rounds 0' && got 'pre_red p1,p2' && ! got 'verdict SPEC_CONFLICT' && ! got 'verdict FAILED' \
    && ok "mono3 buildinfo: a rewritten tsconfig.tsbuildinfo keeps the base rerun's dependencies; the base-red page tests are pre-existing with no fix round ($(printf '%s\n' "$M3S" | grep verdict))" \
    || { bad "mono3 buildinfo: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
m3 envlocal "add a del(p) helper to the frontend client" "$UNNAMED_OK" FAKE_VITEST_NEEDS_DEPS=1 E2E_STUB_EDIT_FILE=frontend/.env.local E2E_STUB_EDIT_FROM='API=1' E2E_STUB_EDIT_TO='API=2' E2E_STUB_FIX=prered
got 'fix_rounds 0' && got 'pre_red p1,p2' && ! got 'verdict SPEC_CONFLICT' && ! got 'verdict FAILED' \
    && ok "mono3 envlocal: with the base rerun left without dependencies, untouched page tests whose every failing id is in the suite's intake baseline, failing with the error it recorded, are pre-existing with no fix round ($(printf '%s\n' "$M3S" | grep verdict))" \
    || { bad "mono3 envlocal: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }
m3 envlocal0 "add a del(p) helper to the frontend client" "$UNNAMED_OK" FAKE_VITEST_NEEDS_DEPS=1 E2E_STUB_EDIT_FILE=frontend/.env.local E2E_STUB_EDIT_FROM='API=1' E2E_STUB_EDIT_TO='API=2' E2E_STUB_FIX=prered LOKI_E10_BASE_RED_BY_ID=0
got 'fix_rounds 1' && got 'verdict NOT_PROVEN' && got 'base_red_conflict True' \
    && ok "mono3 envlocal0 (LOKI_E10_BASE_RED_BY_ID=0): a fix round that stops saying the base-red failures pre-exist on base, with the baseline agreeing, is delivered NOT_PROVEN with a NOT PROVEN line, not SPEC_CONFLICT (rc $M3RC)" \
    || { bad "mono3 envlocal0: $(printf '%s\n' "$M3S" | tr '\n' ' ') (rc $M3RC)"; printf '%s\n' "$M3OUT" | tail -8 | sed 's/^/    | /'; }

# Real vitest 5.0.5 output for the changed case (tests/min/fixtures/failures/vitest-same-id-*.txt): the same failing id with an AssertionError on base and
# a TypeError on head is a different error to sameErrors (the matcher every base comparison above uses), and base against itself is the same.
RV="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const v = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), { failIds } = await import(process.env.ROOT + "/loki-ts/src/engine10/failures.ts"), { readFileSync } = await import("node:fs");
const f = (n) => readFileSync(process.env.ROOT + "/tests/min/fixtures/failures/vitest-same-id-" + n + ".txt", "utf8"), b = f("base"), h = f("head");
console.log([JSON.stringify(failIds(h).sort()) === JSON.stringify(failIds(b).sort()), v.sameErrors(h, b, failIds(h)), v.sameErrors(b, b, failIds(b))].join(" "));
' 2>&1)"
[ "$RV" = "true false true" ] && ok "real vitest: a base-red test failing with a new error under the same id is not the same error" || bad "real vitest same-id check gave: $RV (want: true false true)"

# The same rules, unit-level: a relevant test is the task's own when the task names it or a file of its covered stem (a named register/page.tsx keeps
# every page.test.tsx a proof target, fail closed); an ignored file added since intake counts as test configuration only when it sets a runner key
# (`next build`'s .next/package.json does not, a conftest.py or a package.json with a jest key does); a FAILED split names what it delivered.
H3="$T/hidden"; mkdir -p "$H3/.next/build" "$H3/web" && git -C "$H3" init -q -b main && printf '.next/\nweb/\n' > "$H3/.gitignore"
U3="$(H="$H3" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const v = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), rc = await import(process.env.ROOT + "/loki-ts/src/features/runner_config.ts"), ep = await import(process.env.ROOT + "/loki-ts/src/commands/issues_epic.ts"), { writeFileSync } = await import("node:fs");
const t = (path) => ({ runner: "vitest", path }), rel = [t("f/src/app/p1/__tests__/page.test.tsx"), t("f/src/lib/__tests__/api.test.ts"), t("f/src/app/(auth)/register/__tests__/page.test.tsx")], col = (named) => v.collateralTests(rel, named).map((x) => x.path.split("/").slice(-3, -2)[0]).join(",");
const r = [col(["f/src/lib/api.ts"]), col(["f/src/lib/api.ts", "f/src/app/(auth)/register/page.tsx"]), col(["f/src/lib/api.ts", "f/src/app/p1/__tests__/page.test.tsx"]), col(["f/src/lib/index.ts"])];
const h = process.env.H, snap = rc.hiddenRunnerConfigs(h);
writeFileSync(h + "/.next/package.json", "{\"type\":\"commonjs\"}\n"); writeFileSync(h + "/.next/build/package.json", "{\"type\":\"commonjs\"}\n"); r.push(rc.hiddenConfigChanged(h, snap).join(",") || "none");
writeFileSync(h + "/web/package.json", "{\"jest\":{\"setupFiles\":[\"x.js\"]}}\n"); writeFileSync(h + "/web/conftest.py", "import os\n"); r.push(rc.hiddenConfigChanged(h, snap).join(","));
const snap2 = rc.hiddenRunnerConfigs(h); writeFileSync(h + "/.next/package.json", "{\"type\":\"module\"}\n"); r.push(rc.hiddenConfigChanged(h, snap2).join(","));
const row = (id, outcome, pr, branch) => ({ id, title: id, parent: null, outcome, pr, cost: "$1.00", usd: 1, rc: 0, branch });
r.push(ep.epicOutcome([row("s1", "NOT_PROVEN", "https://github.com/o/r/pull/31", "loki/a"), row("s2", "NOT_PROVEN", "https://github.com/o/r/pull/32", "loki/b"), row("s4", "SPEC_CONFLICT", null, "loki/e10-x")], [], {}).lines.split("\n")[1].replace(/^Reason: +/, ""));
r.push(ep.epicOutcome([row("s1", "FAILED", null, "loki/a")], [], {}).lines.split("\n")[1].replace(/^Reason: +/, ""));
console.log(r.join(" | "));
' 2>&1)"
W3="p1,register |  | register | p1,lib,register | none | web/conftest.py,web/package.json | .next/package.json | slice s4: SPEC_CONFLICT (2 of 3 slices opened a PR; s4's change is on branch loki/e10-x) | slice s1: FAILED"
[ "$U3" = "$W3" ] && ok "unit: collateral vs own relevant tests by covered stem; a build tool's ignored package.json is not test configuration, a runner key or conftest.py is; a FAILED split names its PRs and the stopped slice's branch" \
    || bad "unit gave: $U3 (want: $W3)"

# Base-red attribution of a root package suite and generated build output (v11.131.0 STALLED runs, zod and tanstack-query): a package suite spelled
# "(cd . && pnpm test)" is the same command as the baseline's plain "pnpm test" (else "not the full suite command", nothing excused and the fix round
# runs on failures base already has); tsc-emitted vite.config.d.ts(.map) and the .nx/cache replay are build output, not runner configuration, while a
# real vitest.config.ts edit and an introduced failure stay blocking.
G3="$T/attr"; mkdir -p "$G3/.loki/state" "$G3/pkg/dist-ts" "$G3/.nx/cache/h1" && git -C "$G3" init -q -b main && printf 'dist-ts/\n.nx/\n' > "$G3/.gitignore" && git -C "$G3" add .gitignore && git -C "$G3" -c user.name=t -c user.email=t@t commit -qm init
A3="$(G="$G3" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), rc = await import(process.env.ROOT + "/loki-ts/src/features/runner_config.ts"), { writeFileSync, execFileSync } = await import("node:fs").then(async (f) => ({ ...f, execFileSync: (await import("node:child_process")).execFileSync }));
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const b = { ran: true, command: "pnpm test", exit_code: 1, duration_s: 1, timed_out: false, failing_ids: ["a.test.ts > t1", "b.test.ts > t2"], attributable: true, failing_errors: { "a.test.ts > t1": ["Error: x"], "b.test.ts > t2": ["Error: y"] } };
writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: b }));
const full = (cmd, ids) => [{ name: "full suite: w", cmd, result: "fail", ids, errors: Object.fromEntries(ids.map((i) => [i, i.startsWith("a") ? ["Error: x"] : ["Error: y"]])) }];
const at = (cmd, ids) => rp.attributeFullSuite(g, sha, full(cmd, ids), [], ["src/z.ts"]);
const r = [at("(cd . && pnpm test)", ["a.test.ts > t1", "b.test.ts > t2"]).preExistingChecks.join(","), at("pnpm test", ["a.test.ts > t1"]).preExistingChecks.join(","), at("(cd . && pnpm test)", ["a.test.ts > t1", "c.test.ts > new"]).introducedChecks.join(","), at("(cd pkg && pnpm test)", ["a.test.ts > t1"]).introducedChecks.join(",")];
const snap = rc.hiddenRunnerConfigs(g);
writeFileSync(g + "/pkg/dist-ts/vite.config.d.ts", "export {};\n"); writeFileSync(g + "/pkg/dist-ts/vite.config.d.ts.map", "{}\n"); writeFileSync(g + "/.nx/cache/h1/vitest.config.ts", "export default {};\n");
r.push(rc.hiddenConfigChanged(g, snap).join(",") || "none");
writeFileSync(g + "/vitest.config.ts", "export default {};\n"); r.push(rc.hiddenConfigChanged(g, snap).join(","));
console.log(r.join(" | "));
' 2>&1)"
X3="full suite: w | full suite: w | full suite: w | full suite: w | none | vitest.config.ts"
[ "$A3" = "$X3" ] && ok "unit: a root package suite '(cd . && X)' matches the baseline's plain X (pre-existing excused, introduced ids still block, other cwd not excused); build output vite.config.d.ts and .nx/cache are not test configuration, a real vitest.config.ts is" \
    || bad "attribution unit gave: $A3 (want: $X3)"

# BASE-TREE-MEMBERS (closed-set-2 oc63152 and oc63960: the opencode cli suite ran 123 tests with 84 failures in verify's base tree, "Cannot find package
# 'effect' from packages/util/src/...", against 408 with 8 in the checkout, so tests red on base read "not red on base"). A suite imports sibling workspace
# packages from source and a sibling needs its own node_modules. Every tracked package.json directory that has a node_modules in the checkout gets its
# dependencies in the base tree through the same link (linker, else view). Scope: a member with no node_modules is not counted, a member whose dependencies
# cannot be re-pointed is refused and named (nothing linked for it), and LOKI_E10_BASE_TREE_MEMBERS=0 links none.
# Plant 24h: base_guard.ts linkWorkspaceMembers: `const refused: string[] = [];` in place of the filter that links (the sibling cell reads no-deps).
WSM="$T/wsmembers"; mkdir -p "$WSM/node_modules/.store/dep" "$WSM/node_modules/@ws" "$WSM/packages/cli/node_modules" "$WSM/packages/util/node_modules" "$WSM/packages/util/src" "$WSM/packages/nodeps" "$WSM/packages/leak/node_modules/x"
printf '{"name":"ws","private":true,"workspaces":["packages/*"]}\n' > "$WSM/package.json"; printf 'node_modules\n' > "$WSM/.gitignore"; printf 'module.exports = 1;\n' > "$WSM/node_modules/.store/dep/index.js"
for m in cli util nodeps leak; do printf '{"name":"@ws/%s"}\n' "$m" > "$WSM/packages/$m/package.json"; done; printf 'export const u = 1;\n' > "$WSM/packages/util/src/u.ts"
ln -s ../../packages/util "$WSM/node_modules/@ws/util"; ln -s ../../../node_modules/.store/dep "$WSM/packages/cli/node_modules/dep"; ln -s ../../../node_modules/.store/dep "$WSM/packages/util/node_modules/dep"
ln -s ../../../../packages/util/src "$WSM/packages/leak/node_modules/x/inner"
git -C "$WSM" init -q -b main && git -C "$WSM" add -- . && git -C "$WSM" -c user.name=t -c user.email=t@t commit -qm base
AM="$(G="$WSM" ROOT="$ROOT" T="$T" bun --no-env-file --config=/dev/null -e '
const g = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts"), fs = await import("node:fs"), { join } = await import("node:path"), { execFileSync } = await import("node:child_process");
const repo = process.env.G, git = (a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const manifests = git(["ls-files", "-z", "--", "package.json", "*/package.json"]).split("\0").filter(Boolean), r = [];
const tree = (n) => { const d = join(process.env.T, "wsbase" + n); git(["worktree", "add", "--detach", d, "HEAD"]); const l = g.baseDepsLinker(d, repo), v = g.baseDepsView(d, repo); return { d, link: (c) => l(c) || v(c) }; };
const has = (d, m) => { try { return fs.realpathSync(join(d, "packages", m, "node_modules", "dep")).endsWith("/node_modules/.store/dep") ? "deps" : "wrong"; } catch { return "no-deps"; } };
const a = tree(1); r.push(String(a.link(join(a.d, "packages/cli")) && a.link(a.d)), has(a.d, "util"));
const m = g.linkWorkspaceMembers(a.d, repo, a.link, manifests); r.push(m.members + ":" + m.refused.join(","), has(a.d, "util"), has(a.d, "cli"), fs.existsSync(join(a.d, "packages/nodeps/node_modules")) ? "made" : "none", fs.existsSync(join(a.d, "packages/leak/node_modules")) ? "linked" : "not-linked");
process.env.LOKI_E10_BASE_TREE_MEMBERS = "0"; const b = tree(2), off = g.linkWorkspaceMembers(b.d, repo, b.link, manifests); r.push(off.members + ":" + has(b.d, "util")); delete process.env.LOKI_E10_BASE_TREE_MEMBERS;
for (const n of [1, 2]) git(["worktree", "remove", "--force", join(process.env.T, "wsbase" + n)]);
console.log(r.join(" | "));
' 2>&1)"
XM="true | no-deps | 3:packages/leak | deps | deps | none | not-linked | 0:no-deps"
[ "$AM" = "$XM" ] && ok "unit: every workspace member with a node_modules in the checkout gets its dependencies in the base tree, not only the suite's package and the root; a member with none is left alone, one whose dependencies cannot be re-pointed is refused and named, and LOKI_E10_BASE_TREE_MEMBERS=0 links none" \
    || bad "base-tree-members unit gave: $AM (want: $XM)"
VBM="$ROOT/loki-ts/src/engine10/stages/verify.ts"
grep -q 'if (linked) { const m = bt.members(); if (m.refused.length) baseMemberNote = ' "$VBM" && grep -q 'mem = linkWorkspaceMembers(dir, ctx.repoDir, (cwd) => !scopeBlocked(cwd) && (l(cwd) || v(cwd)), manifests);' "$VBM" && grep -q 'if (baseMemberNote) attr.line = \[attr.line, baseMemberNote\]' "$VBM" && ok "base-tree-members wiring: verify links the members once per base tree before a base suite run and names any it could not link on the baseline line" || bad "base-tree-members wiring: verify does not link the workspace members before a base suite run"
# TOOL-OUTPUT-IN-DEPS (closed-set-2 oc63960: "full suite: @opencode/core not measured on base" in every run). opencode's packages/core tsconfig sets
# "tsBuildInfoFile": "node_modules/.ts-dist/source.tsbuildinfo", so Loki's own lint (`tsc --noEmit -p .`) creates node_modules/.ts-dist after intake; on a clone
# of the stored base envChangedSince read true after that one command (listing 50 to 51 entries, added .ts-dist), and the base tree got no dependencies for the
# package. A dot-named directory inside a dependency dir that holds nothing but tool output files is not a dependency change. Scope: anything else in it (an
# emitted .d.ts), a changed file of a package, a deleted package and LOKI_E10_TOOL_OUTPUT_IN_DEPS=0 all still read as changed.
# Plant 24o: base_guard.ts toolOutputDir: `return true` for every dot-named directory (the emitted-declaration cell reads false).
TOD="$T/tooloutdeps"; mkdir -p "$TOD/node_modules/a" "$TOD/node_modules/b"; printf 'module.exports = 1;\n' > "$TOD/node_modules/a/index.js"; printf 'module.exports = 2;\n' > "$TOD/node_modules/b/index.js"
AT="$(G="$TOD" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const bg = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts"), fs = await import("node:fs"), g = process.env.G, nm = g + "/node_modules";
const deps = { node_modules: bg.depsListing(nm) }, since = Date.now(), wait = () => new Promise((x) => setTimeout(x, 1100)), ch = () => bg.envChangedSince(g, g, since, [], deps), r = [];
await wait(); r.push(ch());
fs.mkdirSync(nm + "/.ts-dist"); fs.writeFileSync(nm + "/.ts-dist/source.tsbuildinfo", "{}"); r.push(ch(), bg.depsListing(nm).join(","), bg.toolOutputDir(nm + "/.ts-dist"));
process.env.LOKI_E10_TOOL_OUTPUT_IN_DEPS = "0"; r.push(ch()); delete process.env.LOKI_E10_TOOL_OUTPUT_IN_DEPS;
fs.mkdirSync(nm + "/.ts-dist/source"); fs.writeFileSync(nm + "/.ts-dist/source/a.d.ts", "export {};"); r.push(ch(), bg.toolOutputDir(nm + "/.ts-dist")); fs.rmSync(nm + "/.ts-dist/source", { recursive: true }); r.push(ch());
fs.mkdirSync(nm + "/.empty"); r.push(bg.toolOutputDir(nm + "/.empty"), bg.toolOutputDir(nm + "/a")); fs.rmSync(nm + "/.empty", { recursive: true });
fs.writeFileSync(nm + "/a/index.js", "module.exports = 3;\n"); r.push(ch());
const deps2 = { node_modules: bg.depsListing(nm) }, since2 = Date.now(); await wait(); fs.rmSync(nm + "/b", { recursive: true }); r.push(bg.envChangedSince(g, g, since2, [], deps2));
console.log(r.join(" | "));' 2>&1)"
XT='false | false | a,b | true | true | true | false | false | false | false | true | true'
[ "$AT" = "$XT" ] && ok "unit: a dot-named directory in a dependency dir that holds only a typecheck's build info is not an environment change (the base tree keeps its dependencies); an emitted file beside it, a changed package file, a deleted package and LOKI_E10_TOOL_OUTPUT_IN_DEPS=0 still are" \
    || bad "tool-output-in-deps unit gave: $AT (want: $XT)"

# BASE-RED-SHAPE (verify-dev 2026-11-13: marshmallow, markdown, pino, valibot ended FAILED on a suite already red on base whose failing ids no parser
# reads, "the base run is not attributable"). The same command failing in the identical kind on head (same exit code, no ids, the same output shape
# up to timings) is pre-existing; a head that also breaks a new test, a changed exit code, parseable head ids, or LOKI_E10_BASE_RED_SHAPE=0 stays
# introduced. The base run itself records the shape (runBaseline over a fake runner).
G5="$T/samered"; mkdir -p "$G5/.loki/state" && git -C "$G5" init -q -b main && printf 'x\n' > "$G5/a.txt" && git -C "$G5" add a.txt && git -C "$G5" -c user.name=t -c user.email=t@t commit -qm init
A5="$(G="$G5" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), cr = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), { writeFileSync, execFileSync } = await import("node:fs").then(async (f) => ({ ...f, execFileSync: (await import("node:child_process")).execFileSync }));
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const baseOut = "npm error code ENOENT\nnpm error path " + g + "/package.json\nnpm error A complete log of this run can be found in: /x/_logs/2026-11-13T07_48_51_883Z-debug-0.log\nTook 0.2s\n";
const b = rp.runBaseline(g, [{ kind: "test", cmd: "npm test --silent" }], { run: () => ({ code: 254, timedOut: false, out: baseOut, missing: false }) });
const rec = (b.failing_shape ? "shape" : "noshape") + ":" + b.attributable;
writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: b }));
const chk = (out, exit, ids = []) => [{ name: "full suite: npm", cmd: "npm test --silent", result: "fail", ids, exit, ...(ids.length ? {} : { shape: cr.failureShape(out) }) }];
const at = (out, exit, ids) => { const a = rp.attributeFullSuite(g, sha, chk(out, exit, ids), [], ["src/marshmallow/fields.py"]); return a.preExistingChecks.length ? "pre" : "introduced"; };
const r = [rec, at(baseOut.replace("07_48_51_883Z", "07_49_10_001Z").replace("0.2s", "0.4s"), 254), at(baseOut + "FAIL tests/test_fields.py::test_pluck_new\n", 254), at(baseOut, 1), at(baseOut, 254, ["tests/test_fields.py::test_pluck_new"])];
process.env.LOKI_E10_BASE_RED_SHAPE = "0"; r.push(at(baseOut, 254));
delete process.env.LOKI_E10_BASE_RED_SHAPE; const a = rp.attributeFullSuite(g, sha, chk(baseOut, 254), [], []); r.push(/identical kind/.test(a.line ?? "") ? "noted" : "silent");
const why = rp.whyFullSuiteNotExcused(g, sha, chk(baseOut + "FAIL x\n", 254), [], []).join(" "); r.push(/BASE-RED-SHAPE: exit base 254 head 254, shape differs/.test(why) ? "marker" : "nomarker:" + why);
console.log(r.join(" | "));
' 2>&1)"
X5="shape:false | pre | introduced | introduced | introduced | introduced | noted | marker"
[ "$A5" = "$X5" ] && ok "unit: a suite red on base with unparseable ids is excused only when head fails in the identical kind (same exit, same output shape up to timings); a newly broken test, another exit code, parseable head ids or LOKI_E10_BASE_RED_SHAPE=0 stay introduced, and the excuse is disclosed" \
    || bad "base-red-shape unit gave: $A5 (want: $X5)"

# SILENT-IDS and REPEATED-NAMES (G1; closed-set-2 oc63960 and hm155462). With base measured, the failing ids of head and base agree on every held suite of
# both tasks, and no shared id has a differing error line; the suites were still refused because shared ids have no error line a parser can attach to them
# (opencode core 11 of 27, server 2 of 6; hermes-agent 7 of 7 and 468 of 468: its runner prints "FAILED <id>" in a box) and because bunIds dropped every id
# when a test name repeats (opencode tui: 26 fail lines, 22 names). failures.ts sameFailures: an id red on both sides with no error line on EITHER side is
# the same failure only when every head line naming a changed file or symbol also appears on base (a multiset, noise masked), head's printed failed count is
# not higher, and the lines are within the bound. An error line on one side only, a different message, a new line about the change, and LOKI_E10_SILENT_IDS=0
# all refuse as before. A test file the change added is not a "changed file" for this (its progress line is not an old failure).
# Plants: 24s. failures.ts sameFailures: `return { same: true, silent: silent.length }` without the linesCovered test (the new-line cell reads true).
#         24t. failures.ts sameFailures: drop the failed-count guard (the higher-count cell reads true).
#         24u. failures.ts sameFailures: treat an id with an error line on one side only as silent (the one-side cells read true).
#         24v. failures.ts bunIds: `u.length >= count` again (the repeated-name cell reads 0 ids).
#         24w. repo_profile.ts changedForLines: return every changed file (the added-test-file cell reads false).
#         24w3. failures.ts changeLines: drop the CAPTURE_CUT_BYTES test (an output that may have been cut is compared: the cut cell reads true:2/true:2).
#         24w4. verify.ts subtractBase: call changeLines without PER_FILE_CUT_BYTES (the per-file outputs, the last 64 KiB of a run, are compared when cut; the wiring
#               check fails, and the per-file cell shows what the suite threshold alone lets through: its last field reads true:2).
#         24z2. repo_profile.ts passedOnRerun: `return only.filter((i) => !again.has(i));` right after `again` is read (an id absent from the rerun's failures
#               counts as passed: the bailed, capped and lost-line cells read 1; summary-parse's review of 53872e846).
#         24z3. repo_profile.ts passedOnRerun: `if (rerun.code === 0) return [...only];` as its first line (an exit 0 that ran nothing drops every head-only id:
#               the three exit-0 cells read 1; summary-parse's review of 643df6fd9).
#         24w2. failures.ts changeLines: mask the function name of a frame too (`.replace(/, in \w+$/, "")`; the other-function cell reads true).
SIL="$T/silent"; mkdir -p "$SIL/tests" "$SIL/src" && git -C "$SIL" init -q -b main && printf 'def f():\n    return 1\n' > "$SIL/src/gateway.py" && printf 'def test_old():\n    assert 1\n' > "$SIL/tests/test_old.py" && git -C "$SIL" add -A && git -C "$SIL" -c user.name=t -c user.email=t@t commit -qm base && printf 'def test_new():\n    assert 1\n' > "$SIL/tests/test_new.py" && printf '# edit\n' >> "$SIL/tests/test_old.py"
ASIL="$(cd "$ROOT/loki-ts" && SIL="$SIL" bun --no-env-file --config=/dev/null -e '
const F = await import("./src/engine10/failures.ts"), rp = await import("./src/runner/repo_profile.ts"), cr = await import("./src/util/check_result.ts"), g = process.env.SIL, r = [];
const base = require("node:child_process").execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), changed = ["src/gateway.py"], syms = ["systemd_status"];
const box = (ids, extra = "", n = ids.length) => ["  ╔═══╗", ...ids.map((i) => "  ║ FAILED " + i), "  ╚═══╝", extra, `=== Summary: 1 files, 35 tests passed, ${n} failed; FAILED: 1 of 1 file in 9.4s (14 workers) ===`].join("\n");
const ids = ["tests/a.py::t1", "tests/a.py::t2"], facts = (o) => ({ lines: F.changeLines(o, changed, syms), failed: F.failedCount(o) }), cmp = (h, b, i = ids) => { const x = F.sameFailures(h, b, i, facts(h), facts(b)); return x.same + ":" + x.silent; };
const frame = (n) => `  File "/private/var/folders/x/T/run.${n}/src/gateway.py", line ${n}, in f`;
r.push(cmp(box(ids), box(ids).replace("9.4s", "28.0s")));                                                       // the boxed output, nothing about the change, only the duration differs
r.push(cmp(box(ids, frame(12)), box(ids, frame(40))));                                                            // a frame in the changed file on both sides, another temp dir and line
r.push(cmp(box(ids, frame(12) + "\nTypeError: systemd_status() got an unexpected keyword"), box(ids, frame(40)))); // a new line naming a changed symbol
r.push(cmp(box(ids, frame(12) + "\n" + frame(13)), box(ids, frame(40))));                                          // the changed file named twice on head, once on base
r.push(cmp(box(ids, frame(12).replace("in f", "in other_fn")), box(ids, frame(40))));                              // a frame in the changed file on both sides, but in another function: the failure moved
r.push(cmp(box([...ids, "tests/a.py::t3"], "", 3), box(ids), ids));                                                // head prints a higher failed count
const loud = (msg) => "FAILED tests/a.py::t1 - " + msg + "\n" + box(["tests/a.py::t2"]) ;
r.push(cmp(loud("AssertionError: 1 != 2"), loud("AssertionError: 1 != 2")), cmp(loud("TypeError: bad call"), loud("AssertionError: 1 != 2")));   // one loud id with the same message, then with another message
r.push(cmp(loud("AssertionError: 1 != 2"), box(ids)), cmp(box(ids), loud("AssertionError: 1 != 2")));          // an error line on one side only, either side
r.push(F.sameFailures(box(ids), box(ids), ids).same + ":" + F.sameFailures(box(ids), box(ids), ids, { lines: null, failed: 2 }, { lines: [], failed: 2 }).same); // no facts, or a head list past the bound
{ const big = box(ids) + "\n" + "x".repeat(F.CAPTURE_CUT_BYTES); r.push(cmp(big, box(ids)) + "/" + cmp(box(ids), big) + "/" + String(F.changeLines(big, changed, syms))); } // a capture that may have been cut, on head or on base: not comparable
{ const pf = (o) => ({ lines: F.changeLines(o, changed, syms, F.CHANGE_LINES_MAX, F.PER_FILE_CUT_BYTES), failed: F.failedCount(o) }), pcmp = (h, b) => { const x = F.sameFailures(h, b, ids, pf(h), pf(b)); return x.same + ":" + x.silent; };
  const tail = (o) => ("x".repeat(70000) + "\n" + o).slice(-65536); // what a per-file check keeps: the last 64 KiB, so a line naming the change printed earlier is gone
  r.push(pcmp(tail(box(ids)), box(ids)) + "/" + pcmp(box(ids), tail(box(ids))) + "/" + pcmp(box(ids), box(ids)) + "/" + cmp(tail(box(ids)), box(ids))); } // per-file: cut on head, cut on base, neither; and the suite threshold alone would compare it
process.env.LOKI_E10_SILENT_IDS = "0"; r.push(cmp(box(ids), box(ids))); delete process.env.LOKI_E10_SILENT_IDS;
const bun = "bun test v1.3\n\ntest/a.test.tsx:\n(fail) renders [1.00ms]\n(fail) renders [2.00ms]\n(fail) other [1.00ms]\n\n 5 pass\n 3 fail\nRan 8 tests across 1 files. [1.00s]\n"; r.push(F.failIds(bun).join("+"), String(F.failedCount(bun)));
// HEAD-RERUN evidence (repo_profile.ts passedOnRerun): an id is dropped only when the rerun shows it ran and passed
const py = (fails, total) => fails.map((i) => "FAILED " + i + " - AssertionError: x").join("\n") + `\n===== ${fails.length} failed, ${total - fails.length} passed in 1.00s =====\n`, only = ["tests/a.py::new"], red = ["tests/a.py::old1", "tests/a.py::old2"];
r.push([rp.passedOnRerun(only, { code: 0, out: "===== 10 passed in 1.00s =====\n" }, 10).length,                                    // the whole rerun passed
  rp.passedOnRerun(only, { code: 0, out: "no tests ran in 0.01s\n" }, 10).length, rp.passedOnRerun(only, { code: 0, out: "===== 3 passed in 1.00s =====\n" }, 10).length, rp.passedOnRerun(only, { code: 0, out: "done\n" }, 10).length, // exit 0 that ran nothing, fewer tests than the first run, or printed no count
  rp.passedOnRerun(only, { code: 1, out: py(red, 10) }, 10).length,                                                                 // the rerun ran everything and the id is not among its failures
  rp.passedOnRerun(only, { code: 1, out: py([...red, ...only], 10) }, 10).length,                                                   // the id failed again
  rp.passedOnRerun(only, { code: 1, out: py([red[0]], 1) }, 10).length,                                                             // the rerun bailed after the first base-red failure (1 test run of 10)
  rp.passedOnRerun(only, { code: 1, out: py(red, 10) + "x".repeat(rp.RERUN_OUT_CAP) }, 10).length,                                  // the output reached the stream cap
  rp.passedOnRerun(only, { code: 1, out: py(red, 10).replace("2 failed", "3 failed") }, 10).length,                                 // the printed failed count is not the ids read (a line was lost)
  rp.passedOnRerun(only, { code: 1, out: py(red, 10) }, undefined).length, rp.passedOnRerun(only, { code: null, out: "" }, 10).length].join(""));  // no head count; a rerun that never exited
r.push(rp.changedForLines(g, base, ["src/gateway.py", "tests/test_new.py", "tests/test_old.py"]).join("+"));  // an added test file is left out; an edited one and a source file stay
r.push(cr.loadErrorModule("error: Cannot find module \x27/private/var/T/loki-run.A/work/packages/core/src/x.ts\x27 from \x27/a\x27") + "|" + cr.loadErrorModule("error: Cannot find package \x27effect\x27 from \x27/b\x27"));
console.log(r.join(" | "));' 2>&1)"
XSIL='true:2 | true:2 | false:0 | false:0 | false:0 | false:0 | true:1 | false:0 | false:0 | false:0 | false:false | false:0/false:0/null | false:0/false:0/true:2/true:2 | false:0 | test/a.test.tsx::renders+test/a.test.tsx::other | 3 | 10001000000 | src/gateway.py+tests/test_old.py | src/x.ts|effect'
VFS="$ROOT/loki-ts/src/engine10/stages/verify.ts"
# The full suite through the real verify stage: red on base and on head with one id and no error line. On head it also prints a line that names the changed
# file (SAY=file) or the changed function (SAY=name), or nothing about the change (SAY=none). Only the last is excused.
cat > "$T/silent-verify.ts" <<'TS'
const { writeFileSync, mkdirSync } = await import("node:fs"), { execFileSync } = await import("node:child_process"), ROOT = process.env.ROOT!, G = process.env.G!;
const v = await import(ROOT + "/loki-ts/src/engine10/stages/verify.ts"), tm = await import(ROOT + "/loki-ts/src/engine10/testmap.ts"), rp = await import(ROOT + "/loki-ts/src/runner/repo_profile.ts");
const git = (...a: string[]): string => execFileSync("git", ["-C", G, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim(), code = (n: number): string => "function routeAll() {\n  return " + n + ";\n}\nmodule.exports = { routeAll };\n";
mkdirSync(G + "/src", { recursive: true }); writeFileSync(G + "/src/gateway.js", code(1)); writeFileSync(G + "/.gitignore", ".loki\n");
writeFileSync(G + "/run.js", "const two = require('./src/gateway.js').routeAll() === 2, say = process.env.SAY; console.log('bun test v1.3\\n\\ntest/a.test.js:\\n(fail) old one [1.00ms]'); if (two && say !== 'none') console.log(say === 'name' ? 'warn: routeAll gave up' : 'warn: gave up in src/gateway.js'); console.log('\\n 0 pass\\n 1 fail\\nRan 1 tests across 1 files. [1.00s]'); process.exit(1);\n");
writeFileSync(G + "/package.json", JSON.stringify({ name: "s", version: "1.0.0", scripts: { test: "node run.js" } }) + "\n");
git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base"); const base = git("rev-parse", "HEAD");
mkdirSync(G + "/.loki/state", { recursive: true }); writeFileSync(G + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: base, manifest_hash: "h", created_at: "t", commands: [], baseline: rp.runBaseline(G, [{ kind: "test", cmd: "npm test --silent" }]) }));
writeFileSync(G + "/src/gateway.js", code(2)); const runDir = G + "/.loki/runs/r1"; mkdirSync(runDir, { recursive: true });
const ctx = { runId: "r1", repoDir: G, runDir, baseSha: base, branch: "x", provider: "claude", model: "m", deep: false, capS: 0, emit() {}, sessions: {}, tests: new tm.RealTestMapProvider(), cost: {}, clock: { now: () => Date.now() }, outputs: () => ({}) };
const d = (await v.stage.run(ctx as never, new AbortController().signal)).data as { pre_red_checks?: string[] };
console.log((d.pre_red_checks ?? []).includes("full suite: npm") ? "excused" : "blocks");
TS
VSIL="$(for say in file name none; do mkdir -p "$T/silent-v-$say"; G="$T/silent-v-$say" ROOT="$ROOT" SAY="$say" bun --no-env-file --config=/dev/null "$T/silent-verify.ts" 2>&1 | tail -1; done | tr '\n' ' ')"
[ "$VSIL" = "blocks blocks excused " ] && ok "silent ids in verify: a full suite red on both sides is excused only when the change's run prints nothing new about the changed file or function, also when no other check failed first" || bad "silent ids in verify gave: $VSIL"
[ "$ASIL" = "$XSIL" ] && grep -q 'if (sf.same) { out.sameError.push(c.name); if (sf.silent) out.silent\[c.name\] = sf.silent; }' "$VFS" && [ "$(grep -c 'symbols, CHANGE_LINES_MAX, PER_FILE_CUT_BYTES)' "$VFS")" = 1 ] && [ "$(grep -o 'symbols, CHANGE_LINES_MAX, PER_FILE_CUT_BYTES)' "$VFS" | wc -l | tr -d ' ')" = 2 ] \
    && ok "silent ids: ids red on both sides with no error line on either side are the same failure only when head prints nothing about the change that base did not print and no higher failed count; a new line naming a changed symbol or file, a frame of the changed file in another function, an error line on one side only, a different message, an output that may have been cut on either side and LOKI_E10_SILENT_IDS=0 are refused; a repeated bun name keeps its ids; a head-only id is dropped by the rerun only when the rerun shows it ran and passed, never when the rerun bailed, was cut or lost a line; an added test file is not read as the change; a load-error key is relative" \
    || bad "silent ids gave: $ASIL (want: $XSIL)"
# EXOGENOUS-RED (closed-set-2, 11.158.0 to 11.164.0: hm155462, oc63960 and pw43305 seeds pass the hidden test and were sealed FAILED on suites and test files the
# change did not write, whose base run never started, was not comparable, or printed no readable id). A failing check the run did not write makes the run FAILED
# only when it is attributed to the change: a comparable base run shows a failing id not red on base, or a kept failure line names a changed file. Otherwise it
# holds NOT PROVEN and is never excused. One state per check (repo_profile.ts exogenousState): compared, cut, not started, unattributable, not comparable (the base
# run cannot load a module head loads, passed without running a test, or, only when no test file changed, ran fewer than half of head's tests).
# Scope: a suite green on base and red on head (with or without a readable id), and a base run that printed ids where head prints none, are compared and FAILED;
# a per-file test with no readable id gets no record; a Wall, holdout, the run's own test, lint and a check with no record on a finished verify stay FAILED; LOKI_E10_EXOGENOUS_RED=0 reads no record;
# LOKI_E10_BASE_UNATTRIBUTED=0 (11.163.0's opt-out) turns off the unattributable state alone.
# Plants: 24f. repo_profile.ts exogenousState: drop the `baseOnly.length` return (the opencode cell reads FAILED).
#         24g. repo_profile.ts attributedToChange: `!!a && a.names_changed` (the compared cells read NOT PROVEN).
#         24i. repo_profile.ts exogenousState: drop the `return st("compared", Math.max(1, ids.length), "the base run passed` line (the green-base cells read NOT PROVEN).
#         24j. repo_profile.ts exogenousState: `baseRanTooFew(` without `!testsChanged &&` (the grown-suite cell reads not comparable and NOT PROVEN).
#         24k. repo_profile.ts exogenousState: drop the `headOnly.length` return (the head-only load error cell reads compared:0 and NOT PROVEN).
#         24l. repo_profile.ts exogenousState: drop the `the base run passed but ran` line (the green-base cell that ran 10 of 400 reads FAILED).
#         24m. base_guard.ts depsGoneSince: `was.find((n) => have.has(n))` (the gone-package cell reads node_modules: a).
#         24n. verify.ts: `const gone = ` calls depsGoneSince when the records are built instead of reading goneAtStart (the wiring leg fails: a package a
#              verify command removed would blame the change).
A6="$(G="$G5" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), se = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts"), cr = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), { writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), name = "full suite: x", cmd = "npm test";
const prof = (b, rev = sha) => writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: rev, manifest_hash: "h", created_at: "t", commands: [], baseline: b }));
const base = (o) => ({ ran: true, command: cmd, exit_code: 1, duration_s: 1, timed_out: false, failing_ids: ["a.test.ts::a"], attributable: true, ...o });
const chk = (o = {}) => ({ name, cmd, result: "fail", ids: ["a.test.ts::a"], exit: 1, ...o }), st = (c = chk(), tc = false) => { const r = rp.exogenousState(g, sha, c, tc); return r.state + (r.state === "compared" ? ":" + r.fresh : ""); };
const one = (n, prov = "exogenous") => [{ name: n, cmd: "x", result: "fail", duration_s: 1, provenance: prov }], v = (oo, cs) => se.verdictOf(oo, cs, false, true, false, true);
const vs = (cc, tc = false) => v({ implement: { exit: "done" }, verify: { exogenous_attribution: { [name]: { ...rp.exogenousState(g, sha, cc, tc), names_changed: false } } } }, one(name));
const E = "error: Cannot find package \x27effect\x27 from \x27/b/packages/util/src/npm.ts\x27", F = "error: Cannot find module \x27@fixture/plugin/server\x27 from \x27/c/t.ts\x27", Y = "error: Cannot find module \x27./broken\x27 from \x27/c/src/x.ts\x27";
const r = [];
prof(base({}), "othersha"); r.push(st()); prof(base({ ran: false, reason: "deferred: measured on base on demand, after implement" })); r.push(st()); prof(base({ timed_out: true })); r.push(st());
prof(base({ failing_ids: [], attributable: false, reason: "failing test ids not parseable, failures cannot be attributed" })); r.push(st(chk({ ids: [] })));
prof(base({ load_errors: [E] })); r.push(st(), rp.exogenousState(g, sha, chk()).evidence.includes("Cannot find package") ? "names-line" : "no-line", st(chk({ load_errors: [E] })), st(chk({ load_errors: [F] })));
prof(base({ load_errors: [F] })); r.push(st(chk({ load_errors: [Y, F] })) + "=" + vs(chk({ load_errors: [Y, F] })), st(chk({ load_errors: [] })) + "=" + vs(chk({ load_errors: [] })));
prof(base({ executed: 123 })); r.push(st(chk({ executed: 408 })), rp.exogenousState(g, sha, chk({ executed: 408 })).evidence);
prof(base({ executed: 10 })); const grown = chk({ ids: ["a.test.ts::a", "old.test.ts::broken"], executed: 25 }); r.push(st(grown, true) + "=" + vs(grown, true), st(grown, false));
prof(base({})); r.push(st(chk({ ids: ["a.test.ts::a", "b.test.ts::b"] })), st()); prof(base({ flaky_ids: ["b.test.ts::b"] })); r.push(st(chk({ ids: ["a.test.ts::a", "b.test.ts::b"] })));
prof(base({ exit_code: 0, failing_ids: [], attributable: true, executed: 10 })); r.push([vs(chk({ ids: [] })), vs(chk({ ids: [], load_errors: [Y] })), vs(chk({ ids: [], executed: 400 })), vs(chk({ ids: [], executed: 400 }), true)].join("+"));
prof(base({ exit_code: 0, failing_ids: [], attributable: true, zero_tests: true })); r.push(st(chk({ ids: [] }))); prof(base({ exit_code: 0, failing_ids: [], attributable: true, executed: 0 })); r.push(st(chk({ ids: [] })) + "=" + vs(chk({ ids: [] })));
prof(base({})); const d = rp.exogenousState(g, sha, chk({ ids: [], exit: 2 })); r.push(st(chk({ ids: [], exit: 2 })) + "=" + vs(chk({ ids: [], exit: 2 })), d.exit + "/" + d.base_exit);
const rec = (state, fresh = 0, names_changed = false) => ({ state, fresh, names_changed, evidence: "e" }), o = (a, n = name, extra = {}) => ({ implement: { exit: "done" }, verify: { ...(a ? { exogenous_attribution: { [n]: a } } : {}), ...extra } });
r.push(v(o(rec("compared", 1)), one(name)), v(o(rec("compared", 0)), one(name)), v(o(rec("not started", 0, true)), one(name)));
r.push(["not started", "cut", "unattributable", "not comparable"].map((s) => v(o(rec(s)), one(name))).join("+"), v(o(rec("not started"), "pytest:tests/a.py"), one("pytest:tests/a.py")));
r.push(v(o(null), one(name)), v(o(null, name, { stopped_at: "limit" }), one(name)), v(o(rec("not started")), one(name, "agent_authored")), v(o(rec("not started"), "lint:tsc"), one("lint:tsc")), v(o(rec("not started")), [...one(name), ...one("lint:tsc")]));
prof(base({ failing_ids: ["x.test.ts::x"], executed: 123, load_errors: [E] })); r.push(vs(chk({ ids: ["test/plugin-add.test.ts::p", "test/mini-timeout.test.ts::m"], executed: 408, load_errors: [F] })));
process.env.LOKI_E10_BASE_UNATTRIBUTED = "0"; r.push(v(o(rec("unattributable")), one(name)) + "+" + v(o(rec("not started")), one(name))); delete process.env.LOKI_E10_BASE_UNATTRIBUTED;
process.env.LOKI_E10_EXOGENOUS_RED = "0"; r.push(v(o(rec("not started")), one(name)), v(o(rec("not started"), name, { stopped_at: "cap" }), one(name))); delete process.env.LOKI_E10_EXOGENOUS_RED;
const f = cr.suiteFacts("bun test v1\n\na.test.ts:\n(pass) one [1.00ms]\n(fail) two [2.00ms]\n" + E + "\n" + E + "\n" + F + "\n\n 2 pass\n 1 fail\nRan 3 tests across 2 files. [1.00s]\n");
r.push(JSON.stringify([f.executed, (f.load_errors ?? []).map(cr.loadErrorModule)]), String(cr.firstLoadError("1 pass\n0 fail\n")));
const bg = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts"), { mkdirSync } = await import("node:fs"); mkdirSync(g + "/node_modules/a", { recursive: true }); mkdirSync(g + "/node_modules/b", { recursive: true });
r.push([bg.depsGoneSince(g, g, { node_modules: ["a", "b", "c"] }), bg.depsGoneSince(g, g, { node_modules: ["a"] }), bg.depsGoneSince(g, g, undefined), bg.depsGoneSince(g, g + "/pkg", { "pkg/node_modules": ["x"] })].join("+"));
console.log(r.join(" | "));
' 2>&1)"
X6='not started | not started | cut | unattributable | not comparable | names-line | compared:0 | not comparable | compared:1=FAILED | not comparable=NOT_PROVEN | not comparable | base ran 123 of head'"'"'s 408 tests | compared:1=FAILED | not comparable | compared:1 | compared:0 | compared:0 | FAILED+FAILED+NOT_PROVEN+FAILED | not comparable | not comparable=NOT_PROVEN | compared:1=FAILED | 2/1 | FAILED | FAILED | FAILED | NOT_PROVEN+NOT_PROVEN+NOT_PROVEN+NOT_PROVEN | NOT_PROVEN | FAILED | NOT_PROVEN | FAILED | FAILED | FAILED | NOT_PROVEN | FAILED+NOT_PROVEN | FAILED | NOT_PROVEN | [3,["effect","@fixture/plugin/server"]] | null | node_modules: c+++pkg/node_modules: x'
[ "$A6" = "$X6" ] && ok "unit: a failing check the run did not write is FAILED when the base run passed, when head cannot load a module base loaded, when base printed ids and head none, when the base comparison did not excuse it (an id not red on base, or every id red on base with another error), when a package installed at intake is gone, or when a failure line names a changed file; a base run cut, not started, unreadable while red, or not comparable (a module head loads and base cannot, a pass with no test run, or fewer than half of head's tests while no test file changed, whether base was red or green) holds NOT_PROVEN; the run's own test, lint, an unrecorded check and the knobs off stay as they were" \
    || bad "exogenous-red unit gave: $A6 (want: $X6)"
# FAILED-NEEDS-FINDING (plan-verified-unseen C1). A suite red before the change by every id counts against the change only when something new is shown; what could not
# be compared holds NOT PROVEN and is named. Each cell is a base run made twice through runBaseline and one run on the change, in the format cargo test prints
# (1.89: no thread number; 1.99: a thread number that differs in every run) or vitest's. NEVER VERIFIED here: attributeFullSuite's answer stands beside each label.
# Plants: 24o. repo_profile.ts attributedToChange without `&& !a.nothing_new` (the first two cells read FAILED). 24p. nothingNew: key(t) without t.at (swap reads NOT_PROVEN).
#         24q. nothingNew: drop the newInText line on the texts (value and case2 read NOT_PROVEN). 24r. nothingNew: `held.has(i)` gone (targeted reads NOT_PROVEN).
#         24s. nothingNew: drop the newInText line on `rest` (stray reads NOT_PROVEN).
FNF="$(G="$G5" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT + "/loki-ts/src/", rp = await import(R + "runner/repo_profile.ts"), se = await import(R + "engine10/stages/seal.ts"), fl = await import(R + "engine10/failures.ts"), { writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), name = "full suite: x", OLD = ["src/lib.rs"];
/* one part per test program: { at, ok: [names], bad: { name: [text lines] } } */
const panic = (id, at, left, tid = "") => ["thread \x27" + id + "\x27" + (tid ? " (" + tid + ")" : "") + " panicked at " + at + ":3:22:", "assertion `left == right` failed", "  left: " + left, " right: 1"];
const cargo = (parts, extra = "", whole = true) => parts.map((p) => { const bad = Object.entries(p.bad ?? {}), ok = p.ok ?? []; return "\nrunning " + (ok.length + bad.length) + " tests\n" + ok.map((n) => "test " + n + " ... ok\n").join("") + bad.map(([n]) => "test " + n + " ... FAILED\n").join("") + (bad.length ? "\nfailures:\n\n" + bad.map(([n, t]) => "---- " + n + " stdout ----\n\n" + t.join("\n") + "\n\n").join("") + "\nfailures:\n" + bad.map(([n]) => "    " + n + "\n").join("") : "") + "\ntest result: " + (bad.length ? "FAILED" : "ok") + ". " + ok.length + " passed; " + bad.length + " failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n"; }).join("\n")
  + "\n" + extra + "    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.01s\n" + parts.map((p) => "     Running " + p.at + "\n").join("") + "error: test failed, to rerun pass `--test it`\n" + (whole ? "error: 1 target failed:\n    `--test it`\n" : "");
const vit = (n) => " FAIL  a.test.ts > took\nAssertionError: expected " + n + " to be 5\n\n Test Files  1 failed (1)\n      Tests  1 failed (1)\n";
const LIB = { at: "unittests src/lib.rs (target/debug/deps/a-1f)", ok: ["tests::one"] }, IT = (bad, at = "tests/it.rs (target/debug/deps/it-2e)") => ({ at, ok: ["fine"], bad });
const cell = (b1, b2, head, o = {}) => {
  const outs = [b1, b2 ?? b1]; let n = 0; const b = rp.runBaseline(g, [{ kind: "test", cmd: "x test" }], { run: () => ({ code: 101, timedOut: false, out: outs[Math.min(n++, 1)], missing: false }) }); if (b2 === null) delete b.fail_list_again;
  writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: { ...b, ...o.base } }));
  const changed = o.changed ?? OLD, c = { name, cmd: "x test", result: "fail", exit: 101, ids: fl.failIds(head), errors: Object.fromEntries(fl.errorsById(head)), ...(rp.failListOf?.(head) ?? {}), change_lines: fl.changeLines(head, changed), failed: fl.failedCount(head) };
  const a = { ...rp.exogenousState(g, sha, c, false, { changed, blocked: o.blocked ?? [], shown: new Set() }), names_changed: head.split("\n").some(fl.lineNamesChange(changed)) };
  const v = se.verdictOf({ implement: { exit: "done" }, verify: { exogenous_attribution: { [name]: a } } }, [{ name, cmd: "x", result: "fail", duration_s: 1, provenance: "exogenous" }], false, true, false, true);
  return v + (rp.attributeFullSuite(g, sha, [c], o.blocked ?? [], changed).preExistingChecks.length ? "+excused" : "") + (v === "NOT_PROVEN" ? ":" + (/which package/.test(a.evidence) ? "P" : "") + (/from run to run/.test(a.evidence) ? "R" : "") + (/cut/.test(a.evidence) ? "C" : "") + (/could be read/.test(a.evidence) ? "T" : "") : "") + (a.same_as_base ? "=" : "");
};
const P = (left = 2, tid = "", at = "tests/it.rs") => panic("red", at, left, tid), one = cargo([LIB, IT({ red: P() })]), r = [];
const say = (k, v) => r.push(k + " " + v);
say("same", cell(one, one, one)); say("thread", cell(cargo([LIB, IT({ red: P(2, "556") })]), cargo([LIB, IT({ red: P(2, "601") })]), cargo([LIB, IT({ red: P(2, "777") })])));
say("thread-once", cell(cargo([LIB, IT({ red: P(2, "556") })]), null, cargo([LIB, IT({ red: P(2, "777") })])));
say("new-id", cell(one, one, cargo([LIB, IT({ red: P(), two: panic("two", "tests/it.rs", 2) })])));
say("value", cell(one, one, cargo([LIB, IT({ red: P(7) })]))); say("value-thread", cell(cargo([LIB, IT({ red: P(2, "556") })]), cargo([LIB, IT({ red: P(2, "601") })]), cargo([LIB, IT({ red: P(7, "777") })])));
say("case2", cell(one, one, cargo([LIB, IT({ red: [...P(), "case 2: left 4, right 3"] })]))); say("case-gone", cell(cargo([LIB, IT({ red: [...P(), "case 2: left 4, right 3"] })]), undefined, one));
const A = "unittests src/lib.rs (target/debug/deps/a-1f)", B = "unittests src/lib.rs (target/debug/deps/b-2e)", H = panic("red", "shared/check.rs", 2); // the red goes from the last program to the first: the other way the last printed count tells already
say("swap", cell(cargo([{ at: A, ok: ["red"] }, IT({ red: H }, B)]), undefined, cargo([IT({ red: H }, A), { at: B, ok: ["red"] }]), { changed: ["b/src/lib.rs"] }));
say("names-file", cell(cargo([LIB, IT({ red: P(2, "", "src/lib.rs") })]), undefined, cargo([LIB, IT({ red: P(2, "", "src/lib.rs") })]))); say("targeted", cell(one, one, one, { blocked: ["red"] }));
say("stray", cell(one, one, cargo([LIB, IT({ red: P() })], "thread \x27<unnamed>\x27 panicked at src/other.rs:9:1:\n")));
say("cut", cell(one, one, one, { base: { timed_out: true } })); say("no-text", cell(one, one, one.replace("---- red stdout ----", "")));
say("cut-names", cell(one, one, cargo([LIB, IT({ red: P(2, "", "src/lib.rs") })]), { base: { timed_out: true } })); say("vitest-frame", cell(vit(311), vit(298), vit(305) + " at src/z.ts:3:1", { changed: ["src/z.ts"] }));
say("vitest-value", cell(vit(3), vit(3), vit(9), { changed: ["src/z.ts"] })); say("vitest-clock", cell(vit(311), vit(298), vit(305), { changed: ["src/z.ts"] })); say("vitest-new", cell(vit(311), vit(298), vit(305).replace("AssertionError: expected", "TypeError: no"), { changed: ["src/z.ts"] }));
console.log(r.join(" | "));
' 2>&1)"
XFNF="same NOT_PROVEN:P= | thread NOT_PROVEN:PR= | thread-once NOT_PROVEN:PR= | new-id FAILED | value FAILED | value-thread FAILED | case2 FAILED | case-gone FAILED | swap FAILED | names-file FAILED | targeted FAILED | stray FAILED | cut NOT_PROVEN: | no-text NOT_PROVEN:PT | cut-names FAILED | vitest-frame FAILED | vitest-value FAILED | vitest-clock NOT_PROVEN:R | vitest-new FAILED"
[ "$FNF" = "$XFNF" ] && ok "unit: a suite whose every failing id was red before the change is FAILED only when something new is shown (a new id, another value, one more or one less line in a failure, the same test name red in another program, an error naming a changed file, an id a targeted check failed too, a stray failure line); a text that changes in every run, ids that name no package and a text that cannot be read hold NOT_PROVEN, each named, and nothing is excused; only the same ids with the same text, a thread number aside, are marked the same as on base" \
    || bad "failed-needs-finding unit gave: $FNF (want: $XFNF)"
VBU="$ROOT/loki-ts/src/engine10/stages/verify.ts"
grep -q '(Object.keys(exoAttr).length ? { exogenous_attribution: exoAttr } : {})' "$VBU" && grep -q 'c.result !== "fail" || !c.ids?.length || preRed.names.includes(c.name) || targetNames.has(c.name) || wallNames0.has(c.name) || isHold(c) || changed.includes(t.path) || exoAttr\[c.name\]) continue;' "$VBU" && grep -q ', ...unrunSuitesCarried(ctx.outputs().verify?.not_proven, checks)\]), ...exoHeld,' "$VBU" && grep -q 'failOuts.set(check, attempt.out)' "$VBU" && grep -q 'names_changed: named(failOuts.get(c) ?? excerpts.get(c) ?? "")' "$VBU" && ! grep -q 'prev\[c.name\]' "$VBU" && grep -q ': headOnly && cmp ? { state: "compared"' "$VBU" && [ "$(grep -c 'withGone(' "$VBU")" = 2 ] && [ "$(grep -c 'depsGoneSince(' "$VBU")" = 1 ] && [ "$(grep -n 'const goneAtStart = new Map' "$VBU" | cut -d: -f1)" -lt "$(grep -n 'await runTests(first);' "$VBU" | cut -d: -f1)" ] && grep -q 'const gone = (cwd: string): string | null => goneAtStart.get(' "$VBU" && ok "exogenous-red wiring: verify records one attribution per failing suite or untouched test file it did not excuse (never a Wall, holdout or task-named test, never a file with no failing id), reads the changed-file flag from the whole output, carries no record from an earlier verify, blames a head-only load error only against a live base rerun, blames a package that was gone since intake when verify started (read before its first command, never after), and lists each held check under NOT PROVEN" || bad "exogenous-red wiring: verify does not record exogenous_attribution as the rule needs"

# UNRUNNABLE-CHECK (LOKI_E10_UNRUNNABLE_CHECK, default on; founder decision 2026-11-20). A check that could not run on the base commit or on the change, for
# the same reason, does not hold the label when all hold: the change's own test fails before the change and passes after it; no changed file is in the check's
# package and nothing it printed names one; the start failure is the same on both sides (same exit code, the same set of error lines, one of them a start
# failure, none that reads like a test that ran and failed, no passed test, a failed count not higher on the change); the receipt lists it "could not run
# here". The check keeps its result and is never excused. Cells: P1 a suite, P2 a test file sealed not_run, P3 two suites, P4 with the machine's skip note.
# Every D cell is P1 with one change and must read the knob-off label, never VERIFIED:
#   D1 no proof; D2 proof not ok; D3 proof not ok though a file failed on base (a rewritten pin); D4 the proof ran only inside the unrunnable check;
#   D5 a failure line names a changed file; D6 a changed file in the check's package; D7 the suite passes on base; D8 another exit code; D9 base cut off;
#   D10 base never started; D11 other error lines on the change; D12 an assertion line on both sides; D13 a passed test on both sides; D14 no start failure
#   among the lines; D15 a higher failed count on the change; D16 a count on base only; D17 a base record written before the facts existed; D18 a head check
#   without them; D19 more than 60 distinct error lines; D20 to D23 another hold (a not_run check, a held lint, a capping verify note, a lean gap);
#   D24 to D26 the change's own red (its test, lint, typecheck); D27 runner config changed; D28 a weakened test; D29 verify stopped by a limit;
#   D30 a quick verify; D31 knob off; D32 a per-file check that failed and is not listed; D33 a not_run test file whose crash names a changed file.
# P5: the proof is Loki's own run of the proof script (OWN-PROOF steps), which never ran inside the unrunnable check.
# Point 2 (lead ruling): T1 a changed test file in the check's package that the proof showed failing before and passing after does not block; T2 the same file
# unproven blocks; T3 a changed source file in the package blocks though every test file there is proved.
# Install steps (an install is on the receipt as its line only): I1 the install's own tool is not on this machine (exit 127, "cargo: command not found", cargo
# not on PATH) lifts; I2 the tool is on PATH now; I3 a changed file in the install's package; I4 its output names a changed file; I5 another exit code; I6 the
# missing tool is not a word of the install command; I7 exit 127 with no missing tool named; I8 knob off.
# Plants for these: couldNotRunIfProved: drop `inPkg.every(isTest)` (T3); unrunnableLifted: drop the proved-files test (T2); missingTool: drop the exit test
# (I5); drop the command-word test (I6); drop the PATH test (I2); verify.ts is covered by the from-source engine runs only.
# Plants (each must turn the named cells): seal.ts unrunnableLifted: `!a.proof` in place of `a.proof?.ok !== true` (D3); drop the own-check line (D4); drop its `steps` half (P5); return
# the candidates without calling rest (D20 to D23, D27, D28); do not drop the skip note (P4); seal.ts unrunnableCandidates: drop the listed.has test (D20, D21: a check
# not run for another reason is taken for one that could not run); drop the stopped_at test (D29); drop the verify_scope test (D30); repo_profile.ts couldNotRun: drop the namesChanged test (D33); drop the
# touched test (D6); knob default off (P1 to P4); sameStartFailure: drop the line-set comparison (D11); drop the start test (D14); drop the assertion test
# (D12); drop the passed test (D13); `return true` for the counts (D15, D16); drop the missing-facts test (D17, D18); drop the `more` test (D19);
# unrunnableSuites: drop `b.exit_code === c.exit` (D8); drop `!b.timed_out` (D9).
A9="$(G="$G5" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), se = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts"), cl = await import(process.env.ROOT + "/loki-ts/src/engine10/closure.ts"), cr = await import(process.env.ROOT + "/loki-ts/src/util/check_result.ts"), { writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), S = "full suite: web", S2 = "full suite: docs", INST = "install:tools", WT = "web/test/w.test.ts", T = "bun:lib/test/new.test.ts", OLD = "bun:lib/test/old.test.ts", K = "pytest:tools/tests/a.py", PF = "lib/test/new.test.ts";
const OUT = "[1/9] a.spec\nError: browserType.launch: Executable does not exist at /x/y/chrome\n2 failed\n", facts = (t) => cr.startFacts(t);
const base = (o = {}) => ({ ran: true, command: "npm test", exit_code: 1, duration_s: 1, timed_out: false, failing_ids: [], attributable: false, reason: "failing test ids not parseable, failures cannot be attributed", start: facts(OUT), ...o });
const head = (o = {}) => ({ name: S, cmd: "npm test", result: "fail", ids: [], exit: 1, start: facts(OUT), ...o });
const pkgOf = (f) => (f.startsWith("web/") ? "web" : f.startsWith("docs/") ? "docs" : f.startsWith("tools/") ? "tools" : f.startsWith("lib/") ? "lib" : ".");
const leg = (d = {}) => {
  if (d.knob === false) process.env.LOKI_E10_UNRUNNABLE_CHECK = "0"; else delete process.env.LOKI_E10_UNRUNNABLE_CHECK;
  const b = d.base === null ? { ran: false, command: "npm test", exit_code: null, duration_s: null, timed_out: false, failing_ids: [], attributable: false, reason: "the base tree could not start" } : base(d.base); for (const k of d.dropBase ?? []) delete b[k];
  writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: b, suites: d.two ? [{ ...base({ command: "npm run docs" }), name: S2 }] : [] }));
  const h = head(d.head); for (const k of d.dropHead ?? []) delete h[k];
  const full = d.k || d.inst ? [] : [h, ...(d.two ? [head({ name: S2, cmd: "npm run docs" })] : [])], changed = d.changed ?? ["lib/src/x.ts", PF];
  const attr = Object.fromEntries(full.map((c) => [c.name, { ...rp.exogenousState(g, sha, c), names_changed: d.names === true }]));
  const suites = new Set(rp.unrunnableSuites(g, sha, full));
  const cands = [...full.filter((c) => suites.has(c.name) && rp.holdsPartial(attr[c.name])).map((c) => ({ name: c.name, pkg: c.name === S ? "web" : "docs", namesChanged: attr[c.name].names_changed })), ...(d.k === "not_run" ? [{ name: K, pkg: "tools", namesChanged: d.kNames === true }] : []), ...(d.inst && rp.missingTool(d.inst.reason, d.inst.cmd, d.inst.which ?? (() => null)) !== null ? [{ name: INST, pkg: "tools", namesChanged: d.inst.names === true }] : [])];
  const listed = rp.couldNotRun(cands, changed, pkgOf), ifProved = rp.couldNotRunIfProved(cands, changed, pkgOf, (f) => /\.test\.ts$/.test(f)), all = [...listed, ...Object.keys(ifProved)], held = Object.entries(attr).filter(([, a]) => rp.holdsPartial(a)).map(([n, a]) => rp.exogenousHeldLine(n, a));
  const kNote = d.k === "not_run" ? [K + ": fails the same way on base, so its result cannot be read: the environment, not the change (sig)"] : d.inst ? [d.inst.reason + " (" + INST + "; harness-owned)"] : [], KN = d.inst ? INST : K;
  const proofName = d.noProof ? OLD : T, c = (name, result, provenance, n) => ({ name, cmd: "x", result, duration_s: 1, provenance, ...(n ? { n } : {}) });
  const raw = [{ name: proofName, result: "pass", n: 3 }, ...full.map((x) => ({ name: x.name, result: "fail" })), ...(d.k ? [{ name: K, result: d.k }] : []), ...(d.checks ?? []).map((x) => ({ name: x.name, result: x.result }))];
  const checks = [c(proofName, "pass", d.noProof ? "exogenous" : "agent_authored", 3), ...full.map((x) => c(x.name, "fail", "exogenous")), ...(d.k ? [c(K, d.k, "exogenous")] : []), ...(d.checks ?? [])];
  const notes = [...held, ...kNote, ...(d.notes ?? [])];
  const o = { implement: { exit: "done" }, verify: { checks: raw, exogenous_attribution: attr, ...(all.length ? { could_not_run: listed, ...(Object.keys(ifProved).length ? { could_not_run_if_proved: ifProved } : {}), could_not_run_notes: [...held.filter((n) => all.some((x) => n.includes(": " + x + ": "))), ...kNote.filter(() => all.includes(KN))] } : {}), verify_scope: "complete", ...(d.verify ?? {}) } };
  const rest = (cs, ns) => se.verdictOf(o, cs, false, ns.length > 0, false, true, false, [], d.lean ?? []), off = rest(checks, notes), proof = d.proof === undefined ? { ok: true, files: [PF] } : d.proof;
  const lifted = se.unrunnableLifted ? se.unrunnableLifted({ o, checks, vraw: raw, verdict: off, proof, notes, rest }).names : [], on = lifted.length ? "VERIFIED" : off;
  return d.p ? off + ">" + on + (lifted.length ? "[" + lifted.length + "]" : "") : on === off && on !== "VERIFIED" ? on : "BAD(" + off + ">" + on + ")";
};
const x = (name, result, provenance = "exogenous") => ({ name, cmd: "x", result, duration_s: 1, provenance }), no = { ok: false, files: [] }, f2 = (t) => ({ start: facts(t) });
const CARGO = { reason: "install exited 127: bash: line 1: cargo: command not found", cmd: "cargo fetch --locked" };
const many = Array.from({ length: 70 }, (_, i) => "Error: missing module m" + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)) + ": Cannot find module").join("\n");
const r = [leg({ p: 1 }), leg({ p: 1, k: "not_run" }), leg({ p: 1, two: 1 }), leg({ p: 1, notes: [cr.SUITE_FIX_SKIP_NOTE] }),
  leg({ noProof: 1, proof: null }), leg({ proof: no }), leg({ proof: { ok: false, files: [PF] } }), leg({ noProof: 1 }),
  leg({ names: true }), leg({ changed: ["lib/src/x.ts", PF, "web/src/page.ts"] }), leg({ base: { exit_code: 0, attributable: true } }), leg({ head: { exit: 2 } }), leg({ base: { timed_out: true } }), leg({ base: null }),
  leg({ head: f2("Error: spawn chromium ENOENT\n2 failed\n") }), leg({ base: f2(OUT + "AssertionError: expected 1 to be 2\n"), head: f2(OUT + "AssertionError: expected 1 to be 2\n") }), leg({ base: f2(OUT + "3 passed\n"), head: f2(OUT + "3 passed\n") }), leg({ base: f2("TypeError: boom\n2 failed\n"), head: f2("TypeError: boom\n2 failed\n") }),
  leg({ head: f2(OUT.replace("2 failed", "3 failed")) }), leg({ head: f2(OUT.replace("2 failed\n", "")) }), leg({ dropBase: ["start"] }), leg({ dropHead: ["start"] }), leg({ base: f2(many), head: f2(many) }),
  leg({ checks: [x("bun:lib/test/other.test.ts", "not_run")] }), leg({ checks: [x("lint:eslint", "not_run")] }), leg({ notes: ["reverse-dependent scan hit its byte or time bound"] }), leg({ lean: ["no passing check references a changed symbol and no Wall file ran: f"] }),
  leg({ checks: [x("bun:lib/test/mine.test.ts", "fail", "agent_authored")] }), leg({ checks: [x("lint:tsc", "fail")] }), leg({ checks: [x("typecheck:tsc", "fail")] }),
  leg({ notes: ["runner config changed: playwright.config.ts"] }), leg({ notes: ["weakened test: tests/a.spec.ts"] }), leg({ verify: { stopped_at: "limit" } }), leg({ verify: { verify_scope: "quick" } }), leg({ knob: false }), leg({ k: "fail" }), leg({ k: "not_run", kNames: true }), leg({ p: 1, noProof: 1, proof: { ok: true, files: [], steps: 1 } }),
  leg({ p: 1, changed: ["lib/src/x.ts", PF, WT], proof: { ok: true, files: [PF, WT] } }), leg({ changed: ["lib/src/x.ts", PF, WT] }), leg({ changed: ["lib/src/x.ts", PF, WT, "web/src/page.ts"], proof: { ok: true, files: [PF, WT] } }),
  leg({ p: 1, inst: CARGO }), leg({ inst: { ...CARGO, which: () => "/usr/local/bin/cargo" } }), leg({ inst: CARGO, changed: ["lib/src/x.ts", PF, "tools/build.rs"] }), leg({ inst: { ...CARGO, names: true } }),
  leg({ inst: { ...CARGO, reason: "install exited 1: bash: line 1: cargo: command not found" } }), leg({ inst: { ...CARGO, reason: "install exited 127: sh: 1: protoc: not found" } }), leg({ inst: { ...CARGO, reason: "install exited 127: error: could not compile the crate" } }), leg({ inst: CARGO, knob: false })];
console.log(r.join(" | "));
' 2>&1)"
X9="NOT_PROVEN>VERIFIED[1] | NOT_PROVEN>VERIFIED[1] | NOT_PROVEN>VERIFIED[2] | NOT_PROVEN>VERIFIED[1] | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | FAILED | NOT_PROVEN | FAILED | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | FAILED | FAILED | FAILED | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | FAILED | NOT_PROVEN | NOT_PROVEN>VERIFIED[1] | NOT_PROVEN>VERIFIED[1] | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN>VERIFIED[1] | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN | NOT_PROVEN"
[ "$A9" = "$X9" ] && ok "unit, unrunnable check (P1 to P5, D1 to D33, T1 to T3, I1 to I8): a check that could not run on either side stops holding the label only beside the change's own fail-before, pass-after proof, with no changed file in its package, the same start failure on both sides and nothing else open; every planted defect reads the knob-off label, never VERIFIED" \
    || bad "unrunnable-check unit gave: $A9 (want: $X9)"

# UNRUNNABLE-EXTERNAL (LOKI_E10_UNRUNNABLE_EXTERNAL, default on; needs LOKI_E10_UNRUNNABLE_CHECK). A test check sealed not_run on a harness-owned load error that
# misses the same external modules on base and head (python-rsa: mypy; tenacity: typeguard, tornado), where the repo provides none of them and the error names no
# changed file, is a could-not-run candidate even in a package the change touches; seal lifts it only beside the change's own fail-then-pass proof.
# Cells: externalMissing (7), missingModules (2) and loadSignature's keys unchanged for the same output, couldNotRun external versus not, the seal leg with proof
# ok and not ok, and harnessLoad on a scratch repo (a reproduced load error gives the modules; one naming a changed file gives nothing). Plants P9 to P13.
GX="$T/unrun-ext"; mkdir -p "$GX/tenacity" "$GX/tests/helpers" "$GX/packages/lp" && git -C "$GX" init -q -b main && printf 'x = 1\n' > "$GX/tenacity/__init__.py" && printf 'def f():\n    return 1\n' > "$GX/calc.py" \
    && printf '{"name": "left-pad"}\n' > "$GX/packages/lp/package.json" && printf '' > "$GX/tests/helpers/__init__.py" && git -C "$GX" add -A . && git -C "$GX" -c user.name=t -c user.email=t@t commit -qm base && printf 'def f():\n    return 2\n' > "$GX/calc.py"
AX="$(G="$GX" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const lo = await import(process.env.ROOT + "/loki-ts/src/runner/load_owner.ts"), rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), se = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts"), vf = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), { execFileSync } = await import("node:child_process");
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), J = JSON.stringify, Q = "\x27";
const prov = (t) => lo.repoProvides(t, [g], ["calc.py"], g), em = (h, b) => J(lo.externalMissing(h, b, prov));
const r = [em(["mypy"], ["mypy"]), em(["typeguard", "tornado"], ["tornado", "typeguard"]), em(["mypy", "newdep"], ["mypy"]), em(["tenacity"], ["tenacity"]), em(["tests.helpers"], ["tests.helpers"]), em(["left-pad"], ["left-pad"]), em([], [])];
const ABS = "Error: Cannot find module " + Q + g + "/dist/x.js" + Q + "\n"; r.push(J(lo.externalMissing(lo.missingModules(ABS, [g]), lo.missingModules(ABS, [g]), prov)));
const MY = "_____ ERROR collecting tests/test_mypy.py _____\nImportError while importing test module " + Q + "/x/tests/test_mypy.py" + Q + ".\nE   ModuleNotFoundError: No module named " + Q + "mypy" + Q + "\nInterrupted: 1 error during collection\n";
const col = (f, m) => "_____ ERROR collecting tests/" + f + " _____\nE   ModuleNotFoundError: No module named " + Q + m + Q + "\n";
const TEN = col("test_after.py", "typeguard") + col("test_asyncio.py", "typeguard") + col("test_tenacity.py", "typeguard") + col("test_tornado.py", "tornado") + "Interrupted: 4 errors during collection\n";
r.push(J(lo.missingModules(MY)), J(lo.missingModules(TEN)), J([...lo.loadSignature(MY, []).keys]));
const S = "full suite: pytest", T = "pytest:tests/test_new.py", PF = "tests/test_new.py", one = () => ".";
r.push(J(rp.couldNotRun([{ name: S, pkg: ".", namesChanged: false, external: true }], ["rsa/key.py", PF], one)), J(rp.couldNotRun([{ name: S, pkg: ".", namesChanged: false }], ["rsa/key.py", PF], one)));
const LN = "runner could not load: collection error: _____ ERROR collecting tests/test_mypy.py _____ (" + S + "; harness-owned)";
const sealLeg = (ok) => {
  const raw = [{ name: T, result: "pass", n: 3 }, { name: S, result: "not_run", load_external: ["mypy"], load_note: LN }];
  const cands = vf.externalUnrunCands(raw, one), listed = rp.couldNotRun(cands, ["rsa/key.py", PF], one), ifp = rp.couldNotRunIfProved(cands, ["rsa/key.py", PF], one, (f) => f.startsWith("tests/"));
  const o = { implement: { exit: "done" }, verify: { checks: raw, verify_scope: "complete", ...(listed.length ? { could_not_run: listed, could_not_run_notes: vf.externalCouldNotNotes(cands, listed) } : {}) } };
  const c = (name, result, provenance, n) => ({ name, cmd: "x", result, duration_s: 1, provenance, ...(n ? { n } : {}) }), checks = [c(T, "pass", "agent_authored", 3), c(S, "not_run", "exogenous")], notes = [LN];
  const rest = (cs, ns) => se.verdictOf(o, cs, false, ns.length > 0, false, true, false, [], []), off = rest(checks, notes);
  const lifted = se.unrunnableLifted({ o, checks, vraw: raw, verdict: off, proof: { ok, files: [PF] }, notes, rest }).names;
  return off + ">" + (lifted.length ? "VERIFIED" : off) + (Object.keys(ifp).length ? "+ifp" : "");
};
r.push(sealLeg(true), sealLeg(false));
const hl = async (out) => { const x = await lo.harnessLoad({ repoDir: g, baseSha: sha, out, cmd: "sh", args: ["-c", "printf \"%s\" \"$LX\"; exit 2"], signal: new AbortController().signal, env: { LX: out } }); return x ? J(x.external) : "none"; };
r.push(await hl(MY), await hl(MY.replace("E   Module", "E   from calc import f\nE   Module")), await hl(MY.split("mypy" + Q).join("tenacity" + Q)));
console.log(r.join(" | "));
' 2>&1)"
XX='["mypy"] | ["tornado","typeguard"] | [] | [] | [] | [] | [] | [] | ["mypy"] | ["tornado","typeguard"] | [] | ["full suite: pytest"] | [] | NOT_PROVEN>VERIFIED | NOT_PROVEN>NOT_PROVEN | ["mypy"] | none | []'
[ "$AX" = "$XX" ] && ok "unit, unrunnable external: a harness-owned load error missing the same external modules on base and head, none of them the repo's own, is a could-not-run candidate in the changed package, lifted only beside the change's own proof; a module only head misses, a repo-provided module, and an error naming a changed file give none" \
    || bad "unrunnable-external unit gave: $AX (want: $XX)"

# FAILURE CLASSES (closure.ts failureClasses): each failing check verify did not excuse is introduced, pre-existing (compared, every failing id red on base,
# the same error, nothing naming a changed file) or unknown, on every receipt; the label never reads it. Cells C1 to C14: the class and the label.
# Plants (each reverted): drop the same-error test (C3b reads pre_existing); drop the full-suite exclusion (C3s); drop the id-names-changed rule (C3i); treat
# fresh 0 as introduced (C3); treat fresh >= 1 as pre-existing (C2); drop the names_changed test (C4); classify a no-record check as pre-existing (C6);
# drop the own_checks rule (C13); drop the no_id_compared rule (C14); drop the own changed-file rule (C1).
V2C="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const se = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/seal.ts"), cl = await import(process.env.ROOT + "/loki-ts/src/engine10/closure.ts");
const NEW = "bun:test/new.test.ts", OLD = "bun:test/old.test.ts", SUITE = "full suite: bun test", cmp = (fresh, o = {}) => ({ state: "compared", fresh, names_changed: false, evidence: fresh === 0 ? "every failing id is red on base" : fresh + " failing id(s) not red on base", ...o });
const cell = (d) => {
  const fail = d.fail ?? OLD, rc = { name: fail, cmd: "x", result: "fail", ids: d.ids ?? ["test/old.test.ts > old case"], ...(d.harness ? { owner: "harness" } : {}) };
  const raw = [{ name: NEW, cmd: "x", result: "pass", n: 3 }, rc, ...(d.extra ?? [])];
  const attr = d.attr === null ? {} : { [fail]: d.attr ?? cmp(0) };
  const o = { implement: { exit: "done" }, ...(d.wall ? { wall: { files: [{ path: d.wall }] } } : {}), verify: { checks: raw, changed_files: d.changed ?? ["src/x.ts", "test/new.test.ts"], pre_red_checks: d.pre ?? [], own_checks: d.own ?? [NEW], no_id_compared: d.noid ?? [], introduced_checks: [], own_lint: [], known_red_same_error: d.same ?? [fail], exogenous_attribution: attr } };
  const checks = raw.filter((c) => !(d.pre ?? []).includes(c.name)).map((c) => ({ name: c.name, cmd: "x", result: c.owner === "harness" ? "not_run" : c.result, duration_s: 1, provenance: "exogenous", ...(c.n ? { n: c.n } : {}) }));
  const fc = cl.failureClasses(o), label = se.verdictOf(o, checks, false, false, false, true);
  const cls = fc.introduced.includes(fail) ? "introduced" : fc.pre_existing.includes(fail) ? "pre_existing" : fc.unknown.find((u) => u.name === fail) ? "unknown(" + fc.unknown.find((u) => u.name === fail).why + ")" : "none";
  return cls + " " + label;
};
const r = {
  C1: cell({ fail: NEW, ids: [], attr: null, own: [] }), C2: cell({ attr: cmp(2) }), C3: cell({}), C3b: cell({ same: [] }), C3s: cell({ fail: SUITE, ids: ["a > b"] }), C3i: cell({ ids: ["src/x.ts > case"] }),
  C4: cell({ attr: cmp(0, { names_changed: true }) }), C5: cell({ attr: { state: "not comparable", evidence: "the base run was cut" } }), C6: cell({ ids: [], attr: null }),
  C13: cell({ fail: "bun:test/task.test.ts", own: [NEW, "bun:test/task.test.ts"], attr: null }), C14: cell({ ids: [], attr: null, noid: [OLD] }), C7: cell({ fail: "lint:eslint", ids: [], attr: null }),
  C8: cell({ pre: [OLD] }), C9: cell({ harness: true }), C10: cell({ fail: "bun:loki_wall_x.test.ts", wall: "loki_wall_x.test.ts", attr: null }),
};
for (const [k, v] of Object.entries(r)) console.log(k + " " + v);
' 2>&1)"
v2c() { printf '%s\n' "$V2C" | grep "^$1 " | head -1 | cut -d' ' -f2-; }
v2leg() { local got; got="$(v2c "$1")"; [ "$got" = "$2" ] && ok "V2 $1: $3" || bad "V2 $1: $3 (got: $got; want: $2)"; }
v2leg C1 "introduced FAILED" "the change's own changed test file red is introduced"
v2leg C2 "introduced FAILED" "an untouched test compared on base with a fresh failing id is introduced"
v2leg C3 "pre_existing FAILED" "every failing id red on base with the same error is pre-existing; the label does not read it"
v2leg C3b "unknown(every failing id is red on base, but its error differs from the base run) FAILED" "the same ids with a different error is unknown"
v2leg C3s "unknown(a full suite red on base with the same error that verify did not excuse (see its not_excused line)) FAILED" "a full suite is never pre-existing here"
v2leg C3i "introduced FAILED" "a failing id naming a changed file is introduced"
v2leg C4 "introduced FAILED" "names_changed is introduced"
v2leg C5 "unknown(the base run was cut) NOT_PROVEN" "a base run that was not comparable is unknown with its evidence; held at NOT PROVEN"
v2leg C6 "unknown(no base comparison was recorded for this check) FAILED" "an untouched test with no base comparison is unknown"
v2leg C13 "introduced FAILED" "a failing task-named test (own_checks) is introduced"
v2leg C14 "introduced FAILED" "a no-id failing test whose base command did not fail the same way is introduced"
v2leg C7 "introduced FAILED" "a failing lint is introduced"
v2leg C8 "none VERIFIED" "a check verify excused (pre_red_checks) is in no class"
v2leg C9 "none NOT_PROVEN" "a harness-owned failure is in no class"
v2leg C10 "introduced FAILED" "a red Wall check is introduced"

# OWN-PROOF (G3 (a), LOKI_E10_OWN_PROOF, default on): the change's own proof for any tool. Loki runs the kept proof script on the change, in an untouched copy
# of the checkout (the control) and in a copy whose non-test files are put back to the base commit. A step counts only when it ran repository code, passed on
# the change, passed in the control and printed FAILED without the change. Pure cells (failsWithoutChange): F1 counts; F2 failed in the control; F3 passed
# without the change; F4 not a repository-running step; F5 never reached without the change; F6 both passed and failed without the change; F7 failed on the
# change; F8 failed without the change with exit 127; F9 with "No module named"; F10 with "unknown command" (a start failure is never proof: review P1);
# F11 failed with an assertion (counts); F12 failed and printed nothing (a pipe into a quiet grep hid the reason: never proof). N: which commands name tests/unit/test_utils.py: its path, an absolute path ending in it and a cwd-relative path with a
# directory do; the bare file name and the same name in another directory do not (review P2). Real cells (proofWithoutChange on a real repository, real copies): O1 counts; O2 a step that passes without the change; O3 a step that runs nothing of
# the repository; O4 a step fails on the change; O5 knob off; O6 no non-test file changed; O7 a step that fails in any copy (its failure is the copy, not the
# change); O8 stale build output lets the step pass without the change until the build runs in the copy; O9 a change that only adds a file has no own proof (the
# added file stays in the copy); O11 an added check that fails on the modified function's behaviour counts; O12 a step that only loads an added file passes
# without the change; O13 a step against an added command fails with "unknown command" (a start failure); O14 a step that cannot start without the change
# (exit 127); O15 a step against an added command whose "unknown command" a quiet grep swallowed: it fails silently without the change and is not counted
# (review, 2026-11-20); last: the user's tree is byte-identical afterwards.
# Plants: failsWithoutChange: drop `cOk.has` (F2, O7); drop `!wOk.has` (F6); `!wOk.has` in place of `wBad.has` (F5); drop `c.real` (F4, O3);
# drop `!wStart.has` (F8 to F10, O13, O14); drop `wSaid.has`, the printed-line requirement (F12, O15); stepNamesFile: match the bare file name (N); proofWithoutChange: remove an added file in the copy (O12); accept a change with only added files (O9); drop `head.failed > 0` (O4); drop the knob (O5); revert in the control too (O1); never build (O8); drop `revert.length === 0` (O6).
G6="$T/ownproof"; mkdir -p "$G6/tools" "$G6/.loki/runs/r1" && git -C "$G6" init -q -b main && : > "$G6/.loki/runs/r1/kept" # the run directory exists before the first status is read
printf 'mul() { echo $(( $1 + $2 )); }\nadd() { echo $(( $1 + $2 )); }\n' > "$G6/lib.sh"
printf '. ./lib.sh; [ "$(mul 3 4)" = 12 ] || { echo "mul 3 4 gave $(mul 3 4), want 12"; exit 1; }\n' > "$G6/tools/mulcheck.sh"; printf '. ./lib.sh; [ "$(add 3 4)" = 7 ]\n' > "$G6/tools/addcheck.sh"
printf 'sh tools/mulcheck.sh && [ "$(basename "$(pwd -P)")" != without ]\n' > "$G6/tools/notcopy.sh"
printf 'mkdir -p out && cp lib.sh out/lib.sh\n' > "$G6/build.sh"; printf '. out/lib.sh; [ "$(mul 3 4)" = 12 ] || { echo "the built mul 3 4 gave $(mul 3 4), want 12"; exit 1; }\n' > "$G6/tools/builtcheck.sh"; printf 'sh cli.sh frob 2>&1 | grep -q frobbed\n' > "$G6/tools/quiet.sh"; printf 'out/\n.loki/\n' > "$G6/.gitignore"
printf 'case "$1" in add) exit 0 ;; *) echo "error: unknown command: $1"; exit 2 ;; esac\n' > "$G6/cli.sh"; printf 'no-such-tool-loki-g3 3 4\n' > "$G6/tools/run.sh"
git -C "$G6" add -A && git -C "$G6" -c user.name=t -c user.email=t@t commit -qm base
printf 'mul() { echo $(( $1 * $2 )); }\nadd() { echo $(( $1 + $2 )); }\n' > "$G6/lib.sh"; printf 'exit 0\n' > "$G6/newcheck.sh"; printf '. ./lib.sh; [ "$(mul 5 5)" = 25 ] || { echo "mul 5 5 gave $(mul 5 5), want 25"; exit 1; }\n' > "$G6/mulnew.sh"; printf 'case "$1" in add) exit 0 ;; frob) echo frobbed; exit 0 ;; *) echo "error: unknown command: $1"; exit 2 ;; esac\n' > "$G6/cli.sh"; printf '. ./lib.sh; [ "$(mul 3 4)" = 12 ]\n' > "$G6/tools/run.sh"; (cd "$G6" && sh build.sh)
A10="$(G="$G6" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const pr = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts"), { writeFileSync, readFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, run = g + "/.loki/runs/r1", sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const c = (what, ok, real = true, item = "1") => ({ item, what, ok, ...(real && ok ? { real: true } : { printed: "got 7, want 12" }) }), H = [c("a", true)], bad = (exit, out, printed = out) => ({ item: "1", what: "a", ok: false, exit, out, printed });
const pure = [pr.failsWithoutChange(H, [c("a", true)], [c("a", false)]), pr.failsWithoutChange(H, [c("a", false)], [c("a", false)]), pr.failsWithoutChange(H, [c("a", true)], [c("a", true)]), pr.failsWithoutChange([c("a", true, false)], [c("a", true)], [c("a", false)]),
  pr.failsWithoutChange(H, [c("a", true)], []), pr.failsWithoutChange(H, [c("a", true)], [c("a", true), c("a", false)]), pr.failsWithoutChange([c("a", false)], [c("a", true)], [c("a", false)]),
  pr.failsWithoutChange(H, [c("a", true)], [bad(127, "")]), pr.failsWithoutChange(H, [c("a", true)], [bad(1, "python3 -c import newmod | ModuleNotFoundError: No module named newmod")]), pr.failsWithoutChange(H, [c("a", true)], [bad(2, "app frob | error: unknown command frob")]), pr.failsWithoutChange(H, [c("a", true)], [bad(1, "python3 tools/check.py | AssertionError: 7 != 12")]), pr.failsWithoutChange(H, [c("a", true)], [bad(1, "sh -c app frob %7C grep -q ok ", "")])].map((x) => x.length);
const TU = "tests/unit/test_utils.py", names = [pr.stepNamesFile("python3 -m pytest -q tests/unit/test_utils.py", TU), pr.stepNamesFile("pytest /w/copy/tests/unit/test_utils.py::test_a", TU), pr.stepNamesFile("sh -c cd tests && pytest unit/test_utils.py", TU), pr.stepNamesFile("sh -c cd tests/unit && pytest test_utils.py", TU), pr.stepNamesFile("pytest tests/integration/test_utils.py", TU)].map((b) => (b ? "y" : "n")).join("");
const status = () => execFileSync("git", ["-C", g, "status", "--porcelain", "--ignored"], { encoding: "utf8" }) + readFileSync(g + "/lib.sh", "utf8"), before = status();
const REV = [{ path: "lib.sh", added: false }], go = async (steps, o = {}) => {
  writeFileSync(run + "/loki-proof.sh", "#!/bin/bash\n. \"$LOKI_SCRATCH/loki-check.sh\"\n" + steps.map((s) => "loki_cmd 1 " + s).join("\n") + "\n");
  const env = { ...process.env, ...(o.env ?? {}) }, head = await pr.rerunProof(g, run, undefined, env), r = await pr.proofWithoutChange(g, run, sha, head, o.revert ?? REV, o.builds ?? [], undefined, env);
  return r === null ? "null" : (r.ok ? "ok" : "no") + ":" + r.steps.length + (r.built ? ":built" : "") + ":" + r.checks_control + "/" + r.checks_without;
};
const MUL = "\"mul gives the product\" sh tools/mulcheck.sh";
const real = [await go([MUL]), await go(["\"add still adds\" sh tools/addcheck.sh"]), await go(["\"nothing of the repository\" true"]), await go([MUL, "\"a missing script\" sh tools/nope.sh"]), await go([MUL], { env: { LOKI_E10_OWN_PROOF: "0" } }), await go([MUL], { revert: [] }),
  await go(["\"mul gives the product, outside a copy\" sh tools/notcopy.sh"]), await go(["\"the built copy gives the product\" sh tools/builtcheck.sh"], { builds: [{ cmd: "sh build.sh", cwd: "." }] }), await go(["\"the new check passes\" sh newcheck.sh"], { revert: [{ path: "newcheck.sh", added: true }] }),
  await go(["\"mul through an added check\" sh mulnew.sh"], { revert: [...REV, { path: "mulnew.sh", added: true }] }), await go(["\"the added file loads\" sh newcheck.sh"], { revert: [...REV, { path: "newcheck.sh", added: true }] }),
  await go(["\"the new command answers\" sh cli.sh frob"], { revert: [...REV, { path: "cli.sh", added: false }] }), await go(["\"the runner script gives the product\" sh tools/run.sh"], { revert: [...REV, { path: "tools/run.sh", added: false }] }), await go(["\"the new command answers, quietly\" sh tools/quiet.sh"], { revert: [...REV, { path: "cli.sh", added: false }] })];
console.log([...pure, names, ...real, status() === before ? "tree-same" : "TREE-CHANGED"].join(" | "));
' 2>&1)"
X10="1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | yyynn | ok:1:1/1 | no:0:1/1 | no:0:0/0 | no:0:0/0 | null | no:0:0/0 | no:0:1/0 | ok:1:built:1/1 | no:0:0/0 | ok:1:1/1 | no:0:1/1 | no:0:1/1 | no:0:1/1 | no:0:1/1 | tree-same"
[ "$A10" = "$X10" ] && ok "unit, own proof (F1 to F12, N, O1 to O15): a proof-script step is the change's own proof only when it ran repository code, passed on the change and in an untouched copy of the checkout, and printed FAILED in a copy without the change; stale build output is rebuilt in the copy; the user's tree is untouched" \
    || bad "own-proof unit gave: $A10 (want: $X10)"
# A new tree is made for each proof. Only immutable base bytes may be shared.
ROOT="$ROOT" G="$G6" GIT_TRACE2_EVENT="$T/base-trace" bun --no-env-file --config=/dev/null -e '
const { proofWithoutChange } = await import(process.env.ROOT + "/loki-ts/src/engine10/proof_rerun.ts");
const { readFileSync, writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, git = (...args) => execFileSync("git", ["-C", g, ...args], {encoding:"utf8"}).trim();
const bytes = Buffer.from([0, 255, 1]), files = ["model.bin", "check.bin"];
for (const path of files) writeFileSync(g + "/" + path, bytes);
git("add", ...files); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "bytes");
const sha = git("rev-parse", "HEAD");
for (const path of files) writeFileSync(g + "/" + path, "edited");
writeFileSync(g + "/expected", bytes);
const script = `#!/bin/bash
. "$LOKI_SCRATCH/loki-check.sh"
loki_cmd 1 model cmp model.bin expected
loki_cmd 1 test cmp check.bin expected
echo edited > check.bin
`;
const base = path => ({path, added:false});
let copies = 0;
for (const ref of [sha, sha, "HEAD"]) {
  await proofWithoutChange(g, g+"/.loki/runs/r1", ref, {}, [base(files[0])], [], undefined, process.env, {
    outside: {testSide:[base(files[1])]},
    probe: async (once) => {
      for (const mode of ["without","stand-ins"]) {
        const checks = await once(mode, false, script);
        if (Array.isArray(checks) && checks.length === 2 && checks.every(c => c.ok)) copies++;
      }
    }
  });
}
const reads = readFileSync(process.env.GIT_TRACE2_EVENT,"utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.event === "start");
const count = ref => reads.filter(e => files.some(path => e.argv.includes(ref + ":" + path))).length;
if (copies !== 6 || count(sha)!==4 || count("HEAD")!==4) throw Error(JSON.stringify({copies,pinned:count(sha),floating:count("HEAD")}));
' && ok "own proof copies restore binary originals, reuse pinned bytes only within one proof and reread moving refs" || bad "proof copy base reads"
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
# CHANGE-PROOF (proof_rerun.ts failsWithoutChange readersCount): a step that only reads a file is the proof only when readers count (a change with no code file).
CPF="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const { failsWithoutChange: f } = await import("./src/engine10/proof_rerun.ts");
const ok = (what, kind) => ({ item: "1", what, ok: true, real: true, cmd: "x", kind }), bad = (what) => ({ item: "1", what, ok: false, exit: 1, out: "x | no match", printed: "no match" });
const head = [ok("doc", "reader"), ok("unit", "runner")], wo = [bad("doc"), bad("unit")];
console.log([f(head, head, wo, false), f(head, head, wo, true), f(head, head, wo)].map((x) => JSON.stringify(x)).join(" "));' 2>&1)"
[ "$CPF" = '["unit"] ["doc","unit"] ["doc","unit"]' ] && ok "CHANGE-PROOF: a file read is no proof of a code change" || bad "CHANGE-PROOF gave: $CPF"

# Base run budget (v131 STALLED tq runs): a suite that takes ~250 s on the change got 60 s on base, timed out, and its pre-existing red was blamed on the change.
# A base run now gets the same 300 s its own run gets (bounded by a third of the run cap); a cut base run is recorded on the receipt line as "base run
# incomplete" and excuses nothing; a base entry cut with a shorter budget is measured again, one cut at the current budget is kept.
G4="$T/basebudget"; mkdir -p "$G4/.loki/state" && git -C "$G4" init -q -b main && printf 'x\n' > "$G4/a.txt" && git -C "$G4" add a.txt && git -C "$G4" -c user.name=t -c user.email=t@t commit -qm init
B4="$(G="$G4" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), { writeFileSync, readFileSync, execFileSync } = await import("node:fs").then(async (f) => ({ ...f, execFileSync: (await import("node:child_process")).execFileSync }));
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const ent = (o) => ({ ran: true, command: "npm test", exit_code: 1, duration_s: 250, timed_out: false, failing_ids: ["a.test.ts > t1"], attributable: true, failing_errors: { "a.test.ts > t1": ["Error: x"] }, ...o });
const put = (baseline, suites) => writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline, ...(suites ? { suites } : {}) }));
const full = [{ name: "full suite: npm", cmd: "npm test", result: "fail", ids: ["a.test.ts > t1"], errors: { "a.test.ts > t1": ["Error: x"] } }];
const r = [];
put(ent({})); const done = rp.attributeFullSuite(g, sha, full, [], ["src/z.ts"]); r.push(done.preExistingChecks.join(",") + ":" + /base run incomplete/.test(done.line ?? ""));
put(ent({ timed_out: true, attributable: false, failing_ids: [], duration_s: 60, reason: "timed out" })); const cut = rp.attributeFullSuite(g, sha, full, [], ["src/z.ts"]); r.push(cut.introducedChecks.join(",") + ":" + /base run incomplete for "npm test"/.test(cut.line ?? ""));
put(ent({ command: "x" }), [ent({ ran: false, name: "s", command: "npm test", timed_out: false, duration_s: null, attributable: false, failing_ids: [], reason: "baseline budget used up" })]); r.push(/base run incomplete/.test(rp.attributeFullSuite(g, sha, full, [], ["src/z.ts"]).line ?? ""));
const spec = [{ name: "s", cmd: "npm test", cwd: ".", run: "npm test" }], seen = [];
const run = (cmd, cwd, ms) => { seen.push(ms); return { code: 0, timedOut: false, out: "", missing: false }; };
const cutAt = (d) => ent({ command: "npm test", timed_out: true, attributable: false, failing_ids: [], duration_s: d, reason: "timed out" });
put(ent({ command: "pnpm test" }), [cutAt(60)]); rp.baselineSuites(g, spec, { run }); r.push("short-cut rerun " + seen.join(","));
seen.length = 0; put(ent({ command: "pnpm test" }), [cutAt(300)]); rp.baselineSuites(g, spec, { run }); r.push("full-cut kept " + seen.length);
seen.length = 0; put(ent({ command: "pnpm test" })); rp.baselineSuites(g, spec, { run }); r.push("fresh " + seen.join(","));
r.push(rp.baselineCmdS(undefined), rp.baselineCmdS(900), rp.baselineCmdS(120), rp.baselineCmdS(1));
// per-id attribution: flaky ids and a suite red at base
const errs = (ids) => Object.fromEntries(ids.map((i) => [i, ["Error: " + i]]));
const headC = (ids) => [{ name: "full suite: npm", cmd: "npm test", result: "fail", ids, errors: errs(ids) }];
const att = (ids, changed = ["src/z.ts"]) => rp.attributeFullSuite(g, sha, headC(ids), [], changed);
const A = ["a.test.ts > t1", "b.test.ts > t2"], F = ["f.test.ts > flip"];
put(ent({ failing_ids: A, flaky_ids: F, failing_errors: errs([...A, ...F]), flaky_probe: "done" }));
r.push("flaky " + [att([...A, ...F]).preExistingChecks.length, att([...A, "n.test.ts > new"]).introducedChecks.length, att(["a.test.ts > t1"]).preExistingChecks.length].join(","));
put(ent({ failing_ids: A, flaky_ids: ["src/z.ts > flip"], failing_errors: errs([...A, "src/z.ts > flip"]), flaky_probe: "done" })); r.push("changed-file flaky " + att([...A, "src/z.ts > flip"]).introducedChecks.length);
put(ent({ failing_ids: A, failing_errors: errs(A), flaky_probe: "done" })); r.push("no-flaky-record " + att([...A, ...F]).introducedChecks.length);
const big = Array.from({ length: 600 }, (_, i) => "m" + i + ".test.ts > t"), bigE = errs(big);
put(ent({ failing_ids: big, failing_errors: bigE, flaky_probe: "done" })); const m1 = att(big.slice(0, 50)), m2 = att([...big.slice(0, 50), "n.test.ts > new"]);
r.push("massive " + [m1.preExistingChecks.length, /suite red at base \(600 failing ids\)/.test(m1.line ?? ""), m2.introducedChecks.length].join(","));
// reviewer inputs: each must be blocked (introduced), and the flaky excuse names itself
const attE = (ids, errors, changed = ["src/z.ts"]) => rp.attributeFullSuite(g, sha, [{ name: "full suite: npm", cmd: "npm test", result: "fail", ids, errors }], [], changed);
put(ent({ failing_ids: A, flaky_ids: F, failing_errors: errs([...A, ...F]), flaky_probe: "done" }));
const fOk = attE([...A, ...F], errs([...A, ...F]));
r.push("flaky-new-error " + [attE(F, { [F[0]]: ["TypeError: undefined is not a function"] }).introducedChecks.length, fOk.preExistingChecks.length, /fail on only some base passes/.test(fOk.line ?? "")].join(","));
put(ent({ failing_ids: A, flaky_ids: F, failing_errors: { ...errs(A), [F[0]]: ["Error at src/z.ts:3"] }, flaky_probe: "done" })); r.push("flaky-stack-changed-file " + attE(F, { [F[0]]: ["Error at src/z.ts:3"] }).introducedChecks.length);
put(ent({ failing_ids: big, failing_errors: bigE, flaky_probe: "done" })); const bigNew = { ...errs(big.slice(0, 50)), [big[7]]: ["TypeError: introduced by change"] };
r.push("massive-new-error " + [attE(big.slice(0, 50), bigNew).introducedChecks.length, attE(big.slice(0, 50), errs(big.slice(0, 50))).preExistingChecks.length].join(","));
const bigS = { ...bigE, [big[7]]: ["Error at src/z.ts:9"] }; put(ent({ failing_ids: big, failing_errors: bigS, flaky_probe: "done" })); r.push("massive-stack-changed-file " + attE(big.slice(0, 50), { ...errs(big.slice(0, 50)), [big[7]]: ["Error at src/z.ts:9"] }).introducedChecks.length);
put(ent({ failing_ids: big, failing_errors: bigE, flaky_probe: "done" })); r.push("massive-duplicate-title " + attE([big[3], big[3]], { [big[3]]: [bigE[big[3]][0], bigE[big[3]][0]] }).introducedChecks.length);
put(ent({ failing_ids: A, failing_errors: errs(A), flaky_probe: "done" })); r.push("small-red-no-line " + /suite red at base/.test(att(A).line ?? ""));
// the second base pass: ids on one pass only are flaky, a fast red suite is probed, a slow one is not
const outFor = (ids) => ids.map((i) => " FAIL  " + i + "\nError: " + i).join("\n") + "\n Test Files  1 failed\n Tests  " + ids.length + " failed\n";
const passes = [["a.test.ts > t1", "b.test.ts > t2"], ["a.test.ts > t1", "c.test.ts > t3"]]; let n = 0;
const run2 = () => ({ code: 1, timedOut: false, out: outFor(passes[Math.min(n++, 1)]), missing: false });
put(ent({ command: "pnpm test" })); rp.baselineSuites(g, spec, { run: run2, rerun: true });
const pr = rp.loadProfile(g).suites[0]; r.push("probe " + [n, pr.flaky_probe, (pr.flaky_ids ?? []).sort().join("+"), pr.failing_ids.join("+")].join(";"));
rp.writeBaselineRecord(g, g + "/runrec"); const rec = JSON.parse(readFileSync(g + "/runrec/baseline.json", "utf8")); r.push("record " + [rec.suites[0].failing_count, rec.suites[0].cut_off, rec.suites[0].flaky_ids.length, rec.revision === sha].join(","));
// why a full-suite check was not excused
const why = (ids, errors, changed = ["src/z.ts"]) => rp.whyFullSuiteNotExcused(g, sha, [{ name: "full suite: npm", cmd: "npm test", result: "fail", ids, errors }], changed, []).join("|");
put(ent({ failing_ids: A, failing_errors: errs(A), flaky_ids: F, flaky_probe: "done" }));
r.push("why " + [/1 failing id\(s\) were not red on base \(first: n.test.ts > new\)/.test(why([...A, "n.test.ts > new"], errs([...A, "n.test.ts > new"]))), /name a changed file/.test(why([...A, "src/z.ts > t"], errs(A))), /error text differs/.test(why(A, { [A[0]]: ["Error: other"], [A[1]]: ["Error: " + A[1]] })), /could not be parsed/.test(why([], {})), why(A, errs(A)).length > 0].join(","));
put(ent({ timed_out: true, attributable: false, failing_ids: [], duration_s: 60, reason: "timed out" })); r.push("why-cut " + /base run incomplete/.test(why(A, errs(A))));
put(ent({ attributable: false, failing_ids: [], reason: "failing test ids not parseable, failures cannot be attributed" })); r.push("why-unattributable " + /not attributable/.test(why(A, errs(A))));
r.push("why-none-when-excused " + rp.whyFullSuiteNotExcused(g, sha, [{ name: "full suite: npm", cmd: "npm test", result: "fail", ids: A }], ["src/z.ts"], ["full suite: npm"]).length);
console.log(r.join(" | "));
' 2>&1)"
Y4="full suite: npm:false | full suite: npm:true | true | short-cut rerun 300000 | full-cut kept 0 | fresh 300000 | Infinity | 300 | 40 | 1 | flaky 1,1,1 | changed-file flaky 1 | no-flaky-record 1 | massive 1,true,1 | flaky-new-error 1,1,true | flaky-stack-changed-file 1 | massive-new-error 1,1 | massive-stack-changed-file 1 | massive-duplicate-title 1 | small-red-no-line false | probe 2;done;b.test.ts > t2+c.test.ts > t3;a.test.ts > t1+b.test.ts > t2 | record 2,false,2,true | why true,true,true,true,true | why-cut true | why-unattributable true | why-none-when-excused 0"
[ "$B4" = "$Y4" ] && ok "unit: a base suite that completes is excused (no cut line); a cut base run is introduced with a base-run-incomplete line, also when the shared budget ran out; a base run gets no limit of Loki's own with no run cap (NO-DEFAULT-BUDGET; the silence guard ends a silent one) and a third of a user's run cap at most; a short-cut entry is measured again, a fully-cut one is kept; a red base suite gets a second pass whose one-pass-only ids are flaky and not blamed on the change (a new id, or one in a changed file, still is); a suite red at base (500+ ids) is excused per id with a suite-red-at-base line; the baseline is written to the run directory; a failing full-suite check that is not excused is named with the rule that kept it blocking" \
    || bad "base budget unit gave: $B4 (want: $Y4)"

# fl24 (FireLater#24 on v11.139.0), synthetic and modeled on its shape: a frontend suite red on base, a full-suite run whose ids are all red on base.
#   noise:   an id failing with the same error up to noise (a line number, a quoted value, a path) is excused, with a NOT PROVEN line; another error
#            shape (TypeError for an AssertionError), or a failure that names a changed file or a changed symbol, still blocks (a change that broke it).
#   blocked: a suite whose ids also fail in a targeted check that was not excused says so, not "the error text differs" (FireLater's text was identical).
#   basered: the evidence for a fix round's "pre-exists on base" stop: ids red in a baseline, nothing naming the change, never an ineligible check.
B6="$(G="$G4" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), m = await import(process.env.ROOT + "/loki-ts/src/engine10/machine.ts"), { writeFileSync, execFileSync } = await import("node:fs").then(async (f) => ({ ...f, execFileSync: (await import("node:child_process")).execFileSync }));
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), r = [];
const A = ["src/app/admin/__tests__/page.test.tsx > Admin > has gray background", "src/app/sla/__tests__/page.test.tsx > SLA > shows red badge"];
const be0 = { [A[0]]: ["Error: expect(element).toHaveClass(\"bg-gray-50\") at src/app/admin/__tests__/page.test.tsx:41:7"], [A[1]]: ["AssertionError: expected 3 to be 2 at sla/page.test.tsx:12:5"] };
const put = (be) => writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: { ran: true, command: "npm test", exit_code: 1, duration_s: 20, timed_out: false, failing_ids: [], attributable: false, reason: "no ids" }, suites: [{ name: "full suite: web", ran: true, command: "(cd web && npm test)", exit_code: 1, duration_s: 9, timed_out: false, attributable: true, failing_ids: A, failing_errors: be }] }));
const full = (errors) => [{ name: "full suite: web", cmd: "(cd web && npm test)", result: "fail", ids: A, errors }];
const changed = ["web/src/lib/api.ts", "web/src/components/search/SearchBar.tsx"], syms = ["searchApi", "SearchBar"];
const att = (errors, blocked = []) => rp.attributeFullSuite(g, sha, full(errors), blocked, changed, syms);
/* one id: its base line, its head line; the other id repeats its base line */
const one = (b1, h1) => { put({ ...be0, [A[1]]: [b1] }); return att({ ...be0, [A[1]]: [h1] }).introducedChecks.length; };
put(be0); const same = att(be0), noise = att({ [A[0]]: ["Error: expect(element).toHaveClass(\"bg-gray-50\") at /tmp/base-wt/src/app/admin/__tests__/page.test.tsx:44:9"], [A[1]]: ["AssertionError: expected 3 to be 2 at other/dir/sla/page.test.tsx:14:3"] });
r.push("same " + same.preExistingChecks.length + ":" + /error text differs/.test(same.line ?? ""), "noise " + noise.preExistingChecks.length + ":" + /error text differs from base \(by noise only/.test(noise.line ?? ""));
r.push("value " + one("AssertionError: expected 3 to be 2", "AssertionError: expected 5 to be 2") + "," + one("AssertionError: expected \"GET /p\" to be \"GET /x\"", "AssertionError: expected \"GET /admin/p\" to be \"GET /x\""));
r.push("shape " + one("AssertionError: expected 3 to be 2", "TypeError: Cannot read properties of undefined (reading \"map\")"));
r.push("names-file " + one("AssertionError: expected 3 to be 2 at api.ts:12:5", "AssertionError: expected 3 to be 2 at api.ts:14:3"), "names-symbol " + one("AssertionError: SearchBar at x.tsx:1:1", "AssertionError: SearchBar at x.tsx:2:1"), "noise-alone " + one("AssertionError: expected 3 to be 2 at x.tsx:1:1", "AssertionError: expected 3 to be 2 at x.tsx:2:1"));
put(be0); const be = be0;
const why = rp.whyFullSuiteNotExcused(g, sha, full(be), changed, [], [A[1]]).join("|");
r.push("blocked " + att(be, [A[1]]).introducedChecks.length + ":" + /1 failing id\(s\) also fail in a targeted check that was not excused/.test(why) + ":" + !/error text differs/.test(why));
const per = (o) => ({ name: "vitest:web/src/app/sla/__tests__/page.test.tsx", ids: [A[1]], suite: "full suite: web", eligible: true, ...o });
r.push("basered " + [rp.baseRedById(g, sha, [per({})], [], changed, syms).length, rp.baseRedById(g, sha, [per({ eligible: false })], [], changed, syms).length, rp.baseRedById(g, sha, [per({ ids: [A[1], "src/new.test.tsx > fresh"] })], [], changed, syms).length, rp.baseRedById(g, sha, [per({ errors: { [A[1]]: ["Error in SearchBar"] } })], [], changed, syms).length, rp.baseRedById(g, sha, [per({})], [], changed, syms, [per({}).name]).length, rp.baseRedById(g, sha, [{ name: "full suite: web", cmd: "(cd web && npm test)", ids: A, eligible: true }], [], changed, syms).length].join(","));
const v = (o) => ({ checks: [{ name: "vitest:a", result: "fail" }, { name: "full suite: web", result: "fail" }, { name: "lint:x", result: "pass" }], base_red_checks: ["vitest:a", "full suite: web"], ...o });
r.push("onlyBaseRed " + [m.onlyBaseRed(v({})), m.onlyBaseRed(v({ base_red_checks: ["vitest:a"] })), m.onlyBaseRed(v({ base_red_checks: ["vitest:a"], pre_red_checks: ["full suite: web"] })), m.onlyBaseRed(v({ base_red_checks: [] })), m.onlyBaseRed(undefined)].join(","));
r.push("claim " + [m.PRE_EXISTING_CLAIM.test("the named failures exist identically on clean HEAD (73 failing tests in both trees)"), m.PRE_EXISTING_CLAIM.test("these tests already fail before this change"), m.PRE_EXISTING_CLAIM.test("calc.test.ts:7 expects multiply(3, 4) to be 12")].join(","));
console.log(r.join(" | "));
' 2>&1)"
Y6="same 1:false | noise 1:true | value 1,1 | shape 1 | names-file 1 | names-symbol 1 | noise-alone 0 | blocked 1:true:true | basered 1,0,0,0,0,1 | onlyBaseRed true,false,true,false,false | claim true,true,false"
[ "$B6" = "$Y6" ] && ok "unit: a base-red id whose error differs only by noise (a stack path, a :line:col) is excused with a NOT PROVEN line; a changed number or quoted value, another error shape or a failure naming a changed file or symbol still blocks; a suite held by an unexcused targeted check says so; a fix round's pre-existing stop needs every live failure red in a baseline" \
    || bad "fl24 attribution unit gave: $B6 (want: $Y6)"
# FL18 (FireLater#18 on 11.164.0, sealed SPEC_CONFLICT): backend/package.json changed, so the global manifest gate kept every package's node_modules out of
# the base worktree; the frontend's vitest files could not start on a bare base (npx: missing vitest), gave no ids, and 22 page tests red on base (73 of 1008
# ids, same first error, measured with the frontend's own deps linked) were fed to the fix rounds as the change's own. BASE-LINK-SCOPE: a changed manifest
# blocks the dep link only for its own package, the packages above it and the packages inside it; verify also records which checks the base rerun ran
# (base_compared). Replayed on the stored #18 changed files (tests/min/fixtures/replay).
# Plants: F18a base_guard.ts manifestBlocksBaseLink `return true || ms.some(...)` (the frontend cell blocks); F18b drop `cwd.startsWith(`${d}/`) ||` (the
#         nested-cwd cell links); F18c verify.ts back to `changed.some((f) => MANIFESTS.test(f)) ? null` at either site (the wiring cell fails).
F18="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const bg = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts"), { MANIFESTS } = await import(process.env.ROOT + "/loki-ts/src/contrib/wall_snapshot.ts");
const { readFileSync } = await import("node:fs"), fx = JSON.parse(readFileSync(process.env.ROOT + "/tests/min/fixtures/replay/firelater18-fix-conflict.json", "utf8"));
const ch = fx.verify.changed_files, man = (f) => MANIFESTS.test(f), blk = (c, cwd) => bg.manifestBlocksBaseLink(c, cwd, man);
const r = [];
r.push("link " + [blk(ch, "frontend"), blk(ch, "backend"), blk(ch, "."), blk([...ch, "frontend/package-lock.json"], "frontend"), blk(["package.json"], "frontend"), blk(["packages/a/package.json"], "packages"), blk(["frontend/package.json"], "frontend/src"), blk(["frontend/src/x.ts"], ".")].join(","));
const vsrc = readFileSync(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts", "utf8");
r.push("wiring " + [(vsrc.match(/manifestBlocksBaseLink\(changed, relative\(/g) ?? []).length, vsrc.includes("base_compared: [...new Set(preRed.compared)]"), vsrc.includes("changed.some((f) => MANIFESTS.test(f)) ? null")].join(","));
console.log(r.join(" | "));
' 2>&1)"
YF18="link false,true,true,true,true,true,true,false | wiring 2,true,false"
[ "$F18" = "$YF18" ] && ok "FL18 replay: on the stored #18 changed files a backend manifest no longer blocks the frontend's base run; root, own-package, lockfile, nested and workspace manifests still do; verify records base_compared" \
    || bad "FL18 replay gave: $F18 (want: $YF18)"

# FireLater#24 on 2026-11-17, synthetic and modeled on its verify record: untouched page tests (a bare title and a full id per failure) whose every failing
# id is in the package suite's base failures, a root baseline with no ids, and a base rerun that parsed no id (the environment gate left it without its
# dependencies). attribute() reads the suite baseline for them when every failing id repeats the error line the suite recorded on base, so they are
# pre-existing and the full suite is no longer held by their ids. A file the run edited (ineligible), one new failing id, a rerun that showed another
# error ("differs"), no suite baseline to read, or LOKI_E10_BASE_RED_BY_ID=0 (only a rerun failing the same way reads the suite) still blocks. So does
# an id match alone (2026-11-17: v11.145.0 to v11.153.0 read ids alone here): the same id failing with another error (othererr), a check with no parsed
# error line (noerr) and a suite baseline that recorded no error lines (nobase) are introduced; only the explicit, unsafe LOKI_E10_BASE_RED_BY_ID=1
# excuses them by id (byid-on).
B6T="$(G="$G4" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), { writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), r = [];
const A = ["src/app/admin/__tests__/page.test.tsx > Admin > has gray background", "src/app/sla/__tests__/page.test.tsx > SLA > shows red badge"], T = ["has gray background", "shows red badge"];
const E = ["Error: expect(element).toHaveClass(\"bg-gray-50\")", "AssertionError: expected 3 to be 2"], BE = { [A[0]]: [E[0]], [A[1]]: [E[1]] };
const put = (be) => writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline: { ran: true, command: "npm test", exit_code: 254, duration_s: 0.1, timed_out: false, failing_ids: [], attributable: false, reason: "no ids" }, suites: [{ name: "full suite: web", ran: true, command: "(cd web && npm test)", exit_code: 1, duration_s: 9, timed_out: false, attributable: true, failing_ids: [...T, ...A], ...(be ? { failing_errors: be } : {}) }] }));
put(BE);
const changed = ["web/src/components/layout/sidebar.tsx", "web/src/lib/api.ts"];
const P = (o) => [{ name: "vitest:web/src/app/admin/__tests__/page.test.tsx", ids: [T[0], A[0]], suite: "full suite: web", eligible: true, errors: { [A[0]]: [E[0]] }, ...o }, { name: "vitest:web/src/app/sla/__tests__/page.test.tsx", ids: [T[1], A[1]], suite: "full suite: web", eligible: true, errors: { [A[1]]: [E[1]] }, ...o }];
const at = (rows) => rp.attribute(g, sha, rows), n = (a) => a.preExistingChecks.length + ":" + a.introducedChecks.length, one = (o) => [P({})[0], { ...P({})[1], ...o }];
const dead = at(P({})), held = at(P({ suite: undefined }));
r.push("norerun " + n(dead) + ":" + /^baseline: 2 pre-existing failing check\(s\) \(not blocking\), 0 introduced$/.test(dead.line ?? ""), "same " + n(at(P({ rerun: "same" }))), "differs " + n(at(P({ rerun: "differs" }))));
r.push("edited " + n(at(one({ eligible: false }))), "newid " + n(at(one({ ids: [T[1], A[1], "src/app/sla/__tests__/page.test.tsx > SLA > fresh"] }))), "nosuite " + n(held) + ":" + (held.line === null));
const full = [{ name: "full suite: web", cmd: "(cd web && npm test)", result: "fail", ids: [...T, ...A], errors: BE }], ids = (rows, a) => rows.filter((x) => !a.preExistingChecks.includes(x.name)).flatMap((x) => x.ids);
const fs = (blocked) => rp.attributeFullSuite(g, sha, full, blocked, changed).preExistingChecks.length;
r.push("suite " + fs(ids(P({}), held)) + "," + fs(ids(P({}), dead)) + ":" + /4 failing id\(s\) also fail in a targeted check that was not excused/.test(rp.whyFullSuiteNotExcused(g, sha, full, changed, [], ids(P({}), held)).join("|")));
process.env.LOKI_E10_BASE_RED_BY_ID = "0"; r.push("byid-off " + n(at(P({}))) + "," + n(at(P({ rerun: "same" })))); delete process.env.LOKI_E10_BASE_RED_BY_ID;
const other = one({ errors: { [A[1]]: ["TypeError: Cannot read properties of undefined (reading \"map\")"] } });
r.push("othererr " + n(at(other)), "noerr " + n(at(one({ errors: undefined }))));
process.env.LOKI_E10_BASE_RED_BY_ID = "1"; r.push("byid-on " + n(at(other))); delete process.env.LOKI_E10_BASE_RED_BY_ID;
put(null); r.push("nobase " + n(at(P({}))));
console.log(r.join(" | "));
' 2>&1)"
Y6T="norerun 2:0:true | same 2:0 | differs 0:2 | edited 1:1 | newid 1:1 | nosuite 0:2:true | suite 0,1:true | byid-off 0:2,2:0 | othererr 1:1 | noerr 1:1 | byid-on 2:0 | nobase 0:2"
[ "$B6T" = "$Y6T" ] && ok "unit: an untouched targeted check whose every failing id is in its package suite's base failures, failing with the error the suite recorded, is pre-existing when the base rerun gave nothing to compare, and the full suite is no longer held by its ids; a file the run edited, one new failing id, a rerun showing another error, no suite baseline, LOKI_E10_BASE_RED_BY_ID=0, the same id with another error, or no error line on either side still blocks; ids alone excuse only under the unsafe =1" \
    || bad "fl24 targeted attribution unit gave: $B6T (want: $Y6T)"

# SPEED-BASE-ALIAS (tanstack-query, L-Haiku-v1371-nopatch tq-11327: the baseline ran `pnpm test` and then the full-suite command `npm test --silent`, twice
# each, 51 s for one package.json script). npm, pnpm and yarn running the same root script with no pre/post hook share one base run: the suite is not
# run again and its failures are attributed against that run. A pre/post hook, another script, a package directory, a cut or unattributable root run,
# or LOKI_BASELINE_SCRIPT_ALIAS=0 keeps the suite's own run; a cut root run never excuses, an exact-command entry always wins over the alias.
G5="$T/basealias"; mkdir -p "$G5/.loki/state" && git -C "$G5" init -q -b main && printf '{"name":"w","scripts":{"test":"vitest run"}}\n' > "$G5/package.json" && git -C "$G5" add package.json && git -C "$G5" -c user.name=t -c user.email=t@t commit -qm init
B5="$(G="$G5" ROOT="$ROOT" LOKI_E10_BASE_ON_DEMAND=0 bun --no-env-file --config=/dev/null -e '
const rp = await import(process.env.ROOT + "/loki-ts/src/runner/repo_profile.ts"), { writeFileSync, execFileSync } = await import("node:fs").then(async (f) => ({ ...f, execFileSync: (await import("node:child_process")).execFileSync }));
const g = process.env.G, sha = execFileSync("git", ["-C", g, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), r = [];
const A = ["a.test.ts > t1"], errs = (ids) => Object.fromEntries(ids.map((i) => [i, ["Error: " + i]]));
const ent = (o) => ({ ran: true, command: "pnpm test", exit_code: 1, duration_s: 29, timed_out: false, failing_ids: A, attributable: true, failing_errors: errs(A), flaky_probe: "done", ...o });
const put = (baseline, suites) => writeFileSync(g + "/.loki/state/repo-profile.json", JSON.stringify({ version: 1, revision: sha, manifest_hash: "h", created_at: "t", commands: [], baseline, ...(suites ? { suites } : {}) }));
const pkg = (scripts) => writeFileSync(g + "/package.json", JSON.stringify({ name: "w", scripts }));
const same = (a, b, env = {}) => rp.sameRootScript(g, a, b, env);
r.push("same " + [same("pnpm test", "npm test --silent"), same("pnpm test", "(cd . && npm run test)"), same("yarn test", "npm test"), same("pnpm test", "npm run lint"), same("pnpm test", "npm test", { LOKI_BASELINE_SCRIPT_ALIAS: "0" }), same("pnpm test", "npx vitest run")].join(","));
pkg({ test: "vitest run", pretest: "tsc" }); r.push("pre-hook " + same("pnpm test", "npm test")); pkg({ test: "vitest run", posttest: "x" }); r.push("post-hook " + same("pnpm test", "npm test")); pkg({ lint: "x" }); r.push("no-script " + same("pnpm test", "npm test")); pkg({ test: "vitest run" });
const spec = [{ name: "full suite: npm", cmd: "npm test --silent", cwd: ".", run: "npm test --silent" }, { name: "full suite: p", cmd: "(cd pkg && pnpm test)", cwd: "pkg", run: "pnpm test" }], seen = [];
const run = (cmd, cwd) => { seen.push(cmd + "@" + cwd.slice(g.length)); return { code: 0, timedOut: false, out: "", missing: false }; };
put(ent({})); rp.baselineSuites(g, spec, { run }); r.push("reused " + seen.join(";") + " suites=" + rp.loadProfile(g).suites.map((x) => x.command).join(";"));
seen.length = 0; put(ent({ timed_out: true, attributable: false, failing_ids: [], reason: "timed out", duration_s: 300 })); rp.baselineSuites(g, spec, { run }); r.push("cut-root " + seen.join(";"));
seen.length = 0; put(ent({ attributable: false, failing_ids: [], reason: "failing test ids not parseable, failures cannot be attributed" })); rp.baselineSuites(g, spec, { run }); r.push("unattributable-root " + seen.join(";"));
seen.length = 0; process.env.LOKI_BASELINE_SCRIPT_ALIAS = "0"; put(ent({})); rp.baselineSuites(g, spec, { run }); delete process.env.LOKI_BASELINE_SCRIPT_ALIAS; r.push("opt-out " + seen.join(";"));
const head = (ids) => [{ name: "full suite: npm", cmd: "npm test --silent", result: "fail", ids, errors: errs(ids) }];
put(ent({})); r.push("excused " + rp.attributeFullSuite(g, sha, head(A), [], ["src/z.ts"]).preExistingChecks.join(","));
r.push("introduced " + rp.attributeFullSuite(g, sha, head([...A, "n.test.ts > new"]), [], ["src/z.ts"]).introducedChecks.join(","));
process.env.LOKI_BASELINE_SCRIPT_ALIAS = "0"; const off = rp.attributeFullSuite(g, sha, head(A), [], ["src/z.ts"]); delete process.env.LOKI_BASELINE_SCRIPT_ALIAS; r.push("off " + off.introducedChecks.join(",") + ":" + /not the full suite command/.test(off.line ?? ""));
put(ent({ timed_out: true, attributable: false, failing_ids: [], reason: "timed out", duration_s: 300 })); const cut = rp.attributeFullSuite(g, sha, head(A), [], ["src/z.ts"]); r.push("cut " + cut.introducedChecks.join(",") + ":" + /base run incomplete/.test(cut.line ?? ""));
put(ent({ timed_out: true, attributable: false, failing_ids: [], reason: "timed out", duration_s: 300 }), [ent({ name: "full suite: npm", command: "npm test --silent", duration_s: 26 })]); const own = rp.attributeFullSuite(g, sha, head(A), [], ["src/z.ts"]); r.push("own-entry-wins " + own.preExistingChecks.join(",") + ":" + /base run incomplete/.test(own.line ?? "") + ":" + rp.whyFullSuiteNotExcused(g, sha, head([...A, "n.test.ts > new"]), ["src/z.ts"], []).join("").includes("were not red on base"));
console.log(r.join(" | "));
' 2>&1)"
Y5="same true,true,true,false,false,false | pre-hook false | post-hook false | no-script false | reused pnpm test@/pkg suites=(cd pkg && pnpm test) | cut-root npm test --silent@;pnpm test@/pkg | unattributable-root npm test --silent@;pnpm test@/pkg | opt-out npm test --silent@;pnpm test@/pkg | excused full suite: npm | introduced full suite: npm | off full suite: npm:true | cut full suite: npm:true | own-entry-wins full suite: npm:false:true"
[ "$B5" = "$Y5" ] && ok "unit: npm, pnpm and yarn running the same root script with no pre/post hook share one base run (not run twice, attributed against it, new ids still block); a hook, another script, a package dir, a cut or unattributable root run or LOKI_BASELINE_SCRIPT_ALIAS=0 keeps the suite's own run; a cut root never excuses; an exact entry wins" \
    || bad "base alias unit gave: $B5 (want: $Y5)"

# Wall-only delivery rules, unit-level: a failing full suite that is not known red blocks it; a delivery whose re-verify fails puts the Wall back
# and records no discard; only known-red checks failing the same way on base are excused at delivery; errors are compared per failing id.
D="$T/deliver"; mkdir -p "$D"; printf 'wall\n' > "$D/loki_wall_x.test.ts"
DEL="$(D="$D" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const c = await import(process.env.ROOT + "/loki-ts/src/util/conflict_resume.ts"), v = await import(process.env.ROOT + "/loki-ts/src/engine10/stages/verify.ts"), { existsSync } = await import("node:fs");
const d = process.env.D, wallC = { name: "vitest:loki_wall_x.test.ts", result: "fail", ids: ["w"], first_error: "e" }, own = { name: "vitest:a.test.ts", result: "pass", n: 3 }, kr1 = { name: "vitest:k1.test.ts", result: "fail", ids: ["k1"] }, kr2 = { name: "vitest:k2.test.ts", result: "fail", ids: ["k2"] };
const outs = (checks, extra = {}) => ({ implement: { exit: "done" }, fix: { round: 1 }, wall: { files: [{ path: d + "/loki_wall_x.test.ts" }], readOnlyFiles: [] }, verify: { checks, changed_files: ["src/a.ts"], known_red_checks: ["vitest:k1.test.ts", "vitest:k2.test.ts"], known_red_same_error: ["vitest:k1.test.ts", "vitest:k2.test.ts"], ...extra } });
const r = [];
r.push(c.wallOnlyAfterFix(outs([wallC, own, kr1, { name: "full suite: web", result: "fail" }]), d)); // a new full-suite failure blocks
r.push(c.wallOnlyAfterFix(outs([wallC, own, kr1, { name: "full suite: web", result: "fail" }], { known_red_checks: ["vitest:k1.test.ts", "full suite: web"], known_red_same_error: ["vitest:k1.test.ts", "full suite: web"] }), d)); // a known-red full suite does not
const o1 = outs([wallC, own]), before = o1.verify;
r.push(String(await c.deliverOverWallConflict(o1, d, async () => { o1.verify = { checks: [own], failures_grouped: [{ signature: "x" }] }; }, () => r.push("emitted"))));
r.push(existsSync(d + "/loki_wall_x.test.ts"), o1.verify === before, (o1.wall.discarded ?? []).length, o1.wall.files.length);
const o2 = outs([wallC, own, kr1, kr2]);
r.push((await c.deliverOverWallConflict(o2, d, async () => { o2.verify = { checks: [own, kr1], failures_grouped: [], known_red_checks: ["vitest:k1.test.ts"], known_red_same_error: ["vitest:k1.test.ts"] }; }, () => {})) !== null, o2.verify.pre_red_checks.join(","));
r.push(v.sameErrors(" FAIL  a > t\nAssertionError: expected 1 to be 2\n", " FAIL  a > t\nAssertionError: expected 1 to be 2\n", ["a > t"]), v.sameErrors(" FAIL  a > t\nAssertionError: expected 1 to be 2\n", " FAIL  a > t\nTypeError: x is undefined\n", ["a > t"]));
r.push(c.wallSignature(outs([wallC, own]), d) === c.wallSignature(outs([{ ...wallC }, own]), d), c.wallSignature(outs([wallC, own]), d) === c.wallSignature(outs([{ ...wallC, ids: ["w", "w2"] }, own]), d));
r.push("quick", c.wallOnlyAfterFix(outs([wallC], { verify_scope: "quick", failures_grouped: [{ signature: "w" }] }), d), c.wallOnlyAfterFix(outs([wallC], { verify_scope: "quick", failures_grouped: [{ signature: "w" }, { signature: "vitest:b.test.ts e", carried: true }] }), d), c.wallOnlyAfterFix(outs([wallC]), d)); // a quick re-verify ran no own test: deferred to delivery unless a blocking check was not rerun; a complete one with no own pass is not Wall-only
r.push("item", c.wallOnlyAfterFix(outs([wallC, own, kr1], { known_red_same_error: [] }), d)); // a known-red check failing differently is not excused
// A delivery whose re-verify leaves a known-red check failing with a different error (failures_grouped empty, as verify used to emit) is not
// delivered: the Wall file comes back with its read-only mode, the wall-failure tail the re-verify deleted is restored, and the restored verify is reported.
const { chmodSync, statSync, writeFileSync, readFileSync, mkdirSync, rmSync } = await import("node:fs"), rd = d + "/run"; mkdirSync(rd, { recursive: true }); writeFileSync(rd + "/wall-failure-tail.txt", "TAIL"); writeFileSync(d + "/loki_wall_x.test.ts", "wall\n"); chmodSync(d + "/loki_wall_x.test.ts", 0o444); // the delivery above set the Wall file aside
const o3 = outs([wallC, own, kr1]), before3 = o3.verify, seen = [];
const got3 = await c.deliverOverWallConflict(o3, d, async () => { rmSync(rd + "/wall-failure-tail.txt", { force: true }); o3.verify = { checks: [own, kr1], failures_grouped: [], known_red_checks: ["vitest:k1.test.ts"], known_red_same_error: [] }; }, () => r.push("emitted"), { runDir: rd, restored: (x) => seen.push(x === before3) });
r.push(String(got3), o3.verify === before3, (statSync(d + "/loki_wall_x.test.ts").mode & 0o777).toString(8), readFileSync(rd + "/wall-failure-tail.txt", "utf8"), seen.join(","), (o3.wall.discarded ?? []).length);
chmodSync(d + "/loki_wall_x.test.ts", 0o644);
r.push("err", v.sameErrors(" FAIL  a > t\nAssertionError: expected 5 to be 6\n", " FAIL  a > t\nAssertionError: expected 999 to be 6\n", ["a > t"]), v.sameErrors(" FAIL  a > t\nError: timed out at /w/x/y.ts:3:4 2026-11-02T10:00:01Z\n", " FAIL  a > t\nError: timed out at /base/y.ts:9:1 2026-11-01T09:00:00Z\n", ["a > t"]), v.sameErrors(" FAIL  a > t\nE\n", " FAIL  a > t\nE\n FAIL  b > u\nE\n", ["a > t", "b > u"]), v.sameErrors(" FAIL  f.ts > d > t\nE\n", " FAIL  f.ts > d > t\nE\n", ["t", "f.ts > d > t"]));
// test.each under one title, real vitest 5.1.0 non-TTY output (2.1.9 and 4.1.12 print the same): base fails case 2, head also fails case 1 with a new
// TypeError. The failing ids are equal, so only the per-id multiset of error lines tells the regression from the known red.
const { failIds } = await import(process.env.ROOT + "/loki-ts/src/engine10/failures.ts");
const fl = (e) => [" FAIL  each.test.ts > works", e, "", "- Expected", "+ Received", "", " ❯ each.test.ts:2:47", ""];
const eachBase = [" RUN  v5.1.0 /x/base", "", " ❯ each.test.ts (2 tests | 1 failed) 4ms", "   × works 2ms", "", ...fl("AssertionError: expected 2 to be 1 // Object.is equality"), " Test Files  1 failed (1)", "      Tests  1 failed | 1 passed (2)"].join("\n");
const eachHead = [" RUN  v5.1.0 /x/head", "", " ❯ each.test.ts (2 tests | 2 failed) 4ms", "   × works 2ms", "   × works 2ms", "", ...fl("TypeError: Cannot read properties of undefined (reading 'x')"), ...fl("AssertionError: expected 2 to be 1 // Object.is equality"), " Test Files  1 failed (1)", "      Tests  2 failed (2)"].join("\n");
const grouped = " FAIL  g.ts > a\n FAIL  g.ts > b\nError: same\n";
r.push("each", JSON.stringify(failIds(eachHead).sort()) === JSON.stringify(failIds(eachBase).sort()), v.sameErrors(eachHead, eachBase, failIds(eachHead)), v.sameErrors(eachBase, eachBase, failIds(eachBase)), JSON.stringify([...v.errorsById(grouped)]) === JSON.stringify([["g.ts > a", ["Error: same"]], ["g.ts > b", ["Error: same"]]]));
const pre = { names: ["vitest:p.test.ts"], knownRed: ["vitest:k1.test.ts", "vitest:k2.test.ts"], sameError: ["vitest:k1.test.ts"] };
r.push("fix", ["vitest:p.test.ts", "vitest:k1.test.ts", "vitest:k2.test.ts", "holdout:1", "vitest:n.test.ts"].map((name) => v.feedsFixRound({ name, result: "fail" }, pre)).join("/"));
console.log(r.join(" "));
' 2>&1)"
[ "$DEL" = "false true null true true 0 1 true vitest:k1.test.ts true false true false quick true false false item false null true 444 TAIL true 0 err false true false true each true false true true fix false/false/true/false/true" ] && ok "delivery: a new full-suite failure blocks it; a failed re-verify restores the Wall with no discard; only same-error known red is excused; the Wall signature moves when the failing ids do; a quick re-verify defers the own-test proof unless a blocking check was carried; a known-red check failing differently blocks delivery and feeds the fix round; a failed delivery restores the Wall mode, the failure tail and the verify event; errors keep their numbers and need a line for every id; a test.each case newly failing differently under the same id is a different error" \
    || bad "delivery rules gave: $DEL (want: false true null true true 0 1 true vitest:k1.test.ts true false true false quick true false false item false null true 444 TAIL true 0 err false true false true each true false true true fix false/false/true/false/true)"

# A run that ends with its Wall still in the tree (FireLater#24 ended FAILED that way) removes only its own untracked Wall files whose bytes
# match the receipt; an edited one, a tracked one and a file outside the Wall stay.
W="$T/wallgone"; mkdir -p "$W/.loki/runs/e10-x/" "$W/src" && git -C "$W" init -q -b main && git -C "$W" config user.name rs && git -C "$W" config user.email rs@example.invalid
printf 'kept\n' > "$W/src/loki_wall_tracked.test.ts"; git -C "$W" add src && git -C "$W" commit -q -m base
printf 'mine\n' > "$W/src/loki_wall_a.test.ts"; printf 'edited by the user\n' > "$W/src/loki_wall_b.test.ts"; printf 'mine\n' > "$W/src/other.test.ts"
GONE="$(W="$W" ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const { createHash } = await import("node:crypto"); const { writeFileSync, existsSync } = await import("node:fs");
const h = (s) => createHash("sha256").update(s).digest("hex"), w = process.env.W;
writeFileSync(w + "/.loki/runs/e10-x/receipt.json", JSON.stringify({ wall: { files: ["loki_wall_a", "loki_wall_b", "loki_wall_tracked"].map((n) => ({ path: w + "/src/" + n + ".test.ts", sha256: h(n === "loki_wall_tracked" ? "kept\n" : "mine\n") })).concat([{ path: w + "/src/other.test.ts", sha256: h("mine\n") }]) } }));
const { removeOwnWallFiles } = await import(process.env.ROOT + "/loki-ts/src/util/base_guard.ts");
console.log(removeOwnWallFiles(w, "e10-x").join(","), ["a", "b", "tracked"].map((n) => existsSync(w + "/src/loki_wall_" + n + ".test.ts")).join(","), existsSync(w + "/src/other.test.ts"));
' 2>&1)"
[ "$GONE" = "src/loki_wall_a.test.ts false,true,true true" ] && ok "run end removes only its own untracked, unedited Wall file" || bad "Wall cleanup gave: $GONE (want: src/loki_wall_a.test.ts false,true,true true)"

}
unit_carry() {
# ---- CARRY-FAILURES (#761) unit: what a quick or stopped verify carries from the verify before it (e10ext/select.ts carriedChecks) ---------------------------
# A check rerun to a pass is cleared; one rerun to a fail is this verify's own; a fail or not_run not rerun is carried with its ids, base-red status and
# exogenous attribution; a not_run already present now is not doubled; the mark survives a second carry; with no earlier verify nothing is carried.
CU="$(cd "$ROOT/loki-ts" && bun -e '
import { carriedChecks, CARRIED_FROM_COMPLETE } from "./src/e10ext/select.ts";
const ck = (name, result, extra = {}) => ({ name, cmd: "x", result, duration_s: 1, ...extra });
const prev = { verify_scope: "complete", checks: [ck("vitest:a.test.ts", "fail", { ids: ["a1"] }), ck("full suite: web", "fail", { ids: ["s1"] }), ck("vitest:b.test.ts", "fail", { ids: ["b1"] }), ck("vitest:old.test.ts", "fail", { ids: ["o1", "o2"] }), ck("full suite: api", "not_run", { reason: "r" }), ck("lint:ruff", "not_run"), ck("vitest:c.test.ts", "pass")],
  pre_red_checks: ["vitest:old.test.ts"], pre_red: ["o1"], independent_reds: ["full suite: web", "vitest:a.test.ts", "vitest:old.test.ts"], exogenous_attribution: { "full suite: web": { state: "compared", fresh: 1 } } };
const now = [ck("vitest:a.test.ts", "pass"), ck("vitest:b.test.ts", "fail"), ck("lint:ruff", "not_run")];
const r = carriedChecks(prev, now), names = r.checks.map((c) => c.name).join(",");
const again = carriedChecks({ verify_scope: "quick", checks: r.checks }, []);
console.log([names, r.checks.every((c) => c.carried === CARRIED_FROM_COMPLETE), r.checks.find((c) => c.name === "full suite: web").ids.join("/"), r.preRed.join(","), r.preRedIds.join(","), Object.keys(r.exo).join(","), r.indep.join(","),
  again.checks.every((c) => c.carried === CARRIED_FROM_COMPLETE), carriedChecks(undefined, now).checks.length].join("|"));' 2>&1)"
[ "$CU" = "full suite: web,vitest:old.test.ts,full suite: api|true|s1|vitest:old.test.ts|o1|full suite: web|full suite: web|true|0" ] \
    && ok "carry unit: a check the quick verify reran to a pass is cleared, one it reran to a fail is its own, every other fail or not_run of the earlier verify is carried with its ids, base-red status and attribution, marked carried from the complete verify (kept on a second carry); with no earlier verify nothing is carried" \
    || bad "carry unit gave: $CU"
# A quick verify's brief pairs each carried check with its own group by name: the previous groups can be shorter than the names (a filtered red).
BG="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const { briefGroups } = await import("./src/util/check_result.ts");
const g = (name) => ({ signature: name + " boom", count: 1, sample: "cmd-" + name + "\nout-" + name });
const r = briefGroups([], () => "", () => false, 100, { prev: { blocking_checks: ["a", "b", "b c"], failures_grouped: [g("b c"), g("b")] }, ran: new Set() });
const w = briefGroups([], () => "", () => false, 100, { prev: { blocking_checks: ["full suite: api"], failures_grouped: [{ signature: "full", count: 1, sample: "withheld" }] }, ran: new Set() });
console.log(r.names.join(",") + "|" + r.groups.map((x) => x.sample.split("\n")[0]).join(",") + "|" + w.names.join(","));' 2>&1)"
[ "$BG" = "b,b c|cmd-b,cmd-b c|full suite: api" ] && ok "carried brief groups: each carried check keeps its own output, matched by name, and a group whose signature names no check keeps its place" || bad "carried brief groups gave: $BG"
}
unit_envchg() {
# ---- 6b: envChangedSince on a real directory tree: a runner adding its cache is no change, a deleted or renamed package is -------------------------
ENVR="$T/envchg"; mkdir -p "$ENVR/pkg/node_modules/dep-a" "$ENVR/pkg/node_modules/@sc/dep-b"; printf 'node_modules\n' > "$ENVR/.gitignore"; git -C "$ENVR" init -q -b main
mkdir -p "$ENVR/.loki-knowledge"; printf 'x\n' | tee "$ENVR/.loki-knowledge/a.md" > "$ENVR/.loki-knowledge/INDEX.md"; git -C "$ENVR" add .loki-knowledge/a.md; printf '.loki-knowledge/\n' >> "$ENVR/.git/info/exclude"
printf 'x\n' > "$ENVR/pkg/node_modules/dep-a/index.js"; printf 'y\n' > "$ENVR/pkg/node_modules/@sc/dep-b/index.js"
cat > "$T/envchg.ts" <<'TS'
import { mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
const { envChangedSince, lazyZeroBaseline } = await import(`${process.env.ROOT}/loki-ts/src/util/base_guard.ts`);
const e = process.env.E!, pk = e + "/pkg", nm = pk + "/node_modules", out: string[] = [];
const probe = async (label: string, mutate: () => void): Promise<void> => {
  await Bun.sleep(1100); const z = lazyZeroBaseline(e); await Bun.sleep(1100); mutate();
  out.push(`${label} ${envChangedSince(e, pk, z.since_ms, z.ignored, z.deps)}`);
};
await probe("cache", () => { mkdirSync(nm + "/.vitest-cache", { recursive: true }); writeFileSync(nm + "/.vitest-cache/r.json", "{}"); mkdirSync(nm + "/dep-a/__pycache__", { recursive: true }); });
await probe("delete", () => rmSync(nm + "/@sc/dep-b", { recursive: true }));
await probe("rename", () => renameSync(nm + "/dep-a", nm + "/dep-z"));
await probe("folder", () => rmSync(e + "/.loki-knowledge/INDEX.md")); // Loki's own folder, beside a tracked file, so git lists its files one by one
if (process.env.VENV) {
  const vp = process.env.VENV + "/pkg"; process.chdir(vp);
  const vz = await (async () => { await Bun.sleep(1100); const z = lazyZeroBaseline(process.env.VENV!); await Bun.sleep(1100); return z; })();
  out.push("venvlist " + (vz.deps?.[".venv"] ?? vz.deps?.["pkg/.venv"] ? "recorded" : "null"));
  out.push("venvclean " + envChangedSince(process.env.VENV!, vp, vz.since_ms, vz.ignored, vz.deps));
}
console.log(out.join(" "));
TS
VENVR="$T/venvchg"; mkdir -p "$VENVR/pkg"; printf '.venv\n' > "$VENVR/.gitignore"; git -C "$VENVR" init -q -b main
VENVWANT=""; if (cd "$VENVR/pkg" && python3 -m venv .venv >/dev/null 2>&1) && [ -d "$VENVR/pkg/.venv" ]; then VENVWANT=" venvlist recorded venvclean false"; else printf '  SKIP: python-venv-host: python3 -m venv failed\n'; fi
ENVOUT="$(env ROOT="$ROOT" E="$ENVR" ${VENVWANT:+VENV="$VENVR"} bun --no-env-file --config=/dev/null "$T/envchg.ts" 2>&1)"
[ "$ENVOUT" = "cache false delete true rename true folder false$VENVWANT" ] && ok "envChangedSince: a runner cache entry is no change; a deleted scoped package and a renamed package are${VENVWANT:+; a real python3 -m venv is listed (no Lib/site-packages ENOENT on a case-insensitive volume) and unchanged is false}" || bad "envChangedSince gave: $ENVOUT (want: cache false delete true rename true folder false$VENVWANT)"

}

# ---- 7: the same FireLater#21 shapes on real vitest 2.1.9 and 5.1.0 (offline release runs require both pinned trees) ----
# The stand-in vitest above cannot show what real vitest does: 5.1 writes node_modules/.vitest-cache on every run, and 2.1.9 prints "x page 1 > title"
# where 5.x prints "x title". Per version, with LOKI_RISK_TIER=medium so the full suites run:
#   same:    p1 and p2 red on base fail the same way: pre-existing after one fix round; NOT PROVEN.
#   one:     only p1 red on base: its base rerun runs alone (real vitest output) while head ran batched (Loki's per-file text), so only the full
#            "file > describe > title" ids are compared (2.1.9 prints the describe path on its x line, the batch text does not); NOT PROVEN.
#   backend: a backend-only change (FireLater#21 s1-s3) with p1 and p2 red on base: the frontend full suite fails with exactly the base errors, so it is
#            excused by its recorded errors and the run is delivered.
#   changed: the change makes p1 throw a TypeError (same id): p1 is never excused and the run is not delivered.
#   p8new:   p8 passes on base and the change breaks it with a new error; only the full suite runs it, and base-red p1 (excused after one round) stays red.
#   delpkg0: delpkg with LOKI_E10_COLLATERAL_RERUN=0, so the base-red pages draw a fix round and the quick re-verify after it excuses them; the suite failure the
#            complete verify saw (a deleted package) stays in force (#761: it used to vanish, NOT PROVEN).
#   fixdel:  every default; the change breaks api.get and deletes a package; the fix round repairs api.get; the suite failure stands (verify 2 is complete).
#   fixstuck: as fixdel, but the fix round changes nothing: fixing ends after that one round (11.221.0), and the complete verify's suite failure stands.
#   fixdel0: the same as fixdel with LOKI_E10_COLLATERAL_RERUN=0: base-red p1 keeps verify 2 quick; it reruns api.test and p2 to p4 to a pass (cleared) and carries the suite;
#            round 2 changes nothing, so fixing ends there (11.221.0) and the one full pass runs the suite again: its failure is the last word.
#   p8 only: p8 reaches lib/api only through a dynamic import, so only the full suite runs it; it is red on base with an AssertionError and the change makes
#            it a TypeError. Ids alone would excuse the full suite (and seal VERIFIED); its errors differ, so it blocks.
rv_fixture() { # rv_fixture <dir> <0: p1 and p2 red | 1: only p8 red | 2: only p1 red> <vitest dir> [dep: p9 imports an installed package | side: p10 reaches lib/side only by dynamic import]
    local d="$1" p8="$2" nm="$3/node_modules" extra="${4:-}" i
    mkdir -p "$d/backend/tests" "$d/backend/src" "$d/frontend/src/lib/__tests__" "$d/frontend/src/app/p8/__tests__"
    printf 'export const add = (a: number, b: number): number => a + b;\n// LOKI_STUB_INSERT\n' > "$d/backend/src/util.ts"
    printf 'import { test, expect } from "vitest";\nimport { add } from "../src/util";\ntest("add", () => { expect(add(1, 2)).toBe(3); });\n' > "$d/backend/tests/util.test.ts"
    printf 'node_modules\n' > "$d/.gitignore"
    printf '{ "name": "mono-api", "private": true, "type": "module", "scripts": { "test": "vitest run" } }\n' > "$d/backend/package.json"
    printf '{ "name": "mono-web", "private": true, "type": "module", "scripts": { "test": "vitest run" } }\n' > "$d/frontend/package.json"
    printf 'import { test, expect } from "vitest";\ntest("ok", () => { expect(1).toBe(1); });\n' > "$d/backend/tests/ok.test.ts"
    printf 'export const api = {\n  get: (p: string): string => `GET ${p}`,\n  label: (p: string): string => `GET ${p}`,\n  extra: (p: string): string => `GET ${p}`,\n};\n// LOKI_STUB_INSERT\n' > "$d/frontend/src/lib/api.ts"
    printf 'import { test, expect } from "vitest";\nimport { api } from "../api";\ntest("get", () => { expect(api.get("/x")).toBe("GET /x"); });\n' > "$d/frontend/src/lib/__tests__/api.test.ts"
    for i in 1 2 3 4; do
        mkdir -p "$d/frontend/src/app/p$i/__tests__"
        case "$i" in 1) call='api.label("/p")' want='"GET /q"' ;; 2) call='api.get("/p")' want='"GET /q"' ;; *) call='api.get("/p")' want='"GET /p"' ;; esac
        [ "$p8" = 1 ] && want='"GET /p"'; [ "$p8" = 2 ] && [ "$i" = 2 ] && want='"GET /p"'
        printf 'import { test, expect, describe } from "vitest";\nimport { api } from "../../../lib/api";\ndescribe("page %s", () => {\n  test("renders", () => { expect(1).toBe(1); });\n  test("has gray background", () => { expect(%s).toBe(%s); });\n});\n' "$i" "$call" "$want" > "$d/frontend/src/app/p$i/__tests__/page.test.ts"
    done
    want='"GET /p"'; [ "$p8" = 1 ] && want='"GET /q"'
    printf 'import { test, expect, describe } from "vitest";\nconst { api } = await import("../../../lib/" + ["a", "p", "i"].join(""));\ndescribe("page 8", () => {\n  test("loads extras", () => { expect(api.extra("/p")).toBe(%s); });\n});\n' "$want" > "$d/frontend/src/app/p8/__tests__/page.test.ts"
    if [ "$extra" = dep ]; then mkdir -p "$d/frontend/src/app/p9/__tests__"
        printf 'import { test, expect } from "vitest";\nimport { dep } from "dep-x";\ntest("uses dep", () => { expect(dep).toBe(1); });\n' > "$d/frontend/src/app/p9/__tests__/page.test.ts"; fi
    if [ "$extra" = side ]; then mkdir -p "$d/frontend/src/app/p10/__tests__"
        printf 'export const side = 1;\n// LOKI_STUB_INSERT\n' > "$d/frontend/src/lib/side.ts"
        printf 'import { test, expect } from "vitest";\nconst { side } = await import("../../../lib/" + ["s", "i", "d", "e"].join(""));\ntest("uses side", () => { expect(side).toBe(1); });\n' > "$d/frontend/src/app/p10/__tests__/page.test.ts"; fi
    git -C "$d" init -q -b main && git -C "$d" config user.name rs && git -C "$d" config user.email rs@example.invalid
    git -C "$d" add -A . && git -C "$d" commit -q -m base
    cp -R "$nm" "$d/frontend/node_modules" && cp -R "$nm" "$d/backend/node_modules"
    if [ "$extra" = dep ]; then mkdir -p "$d/frontend/node_modules/dep-x" && printf '{"name":"dep-x","version":"1.0.0","main":"index.js"}\n' > "$d/frontend/node_modules/dep-x/package.json" && printf 'exports.dep = 1;\n' > "$d/frontend/node_modules/dep-x/index.js"; fi
}
# A base tree that gets no dependencies (a leg whose change deletes a package) runs `npx --no-install vitest`, which took whatever vitest the machine's own npm cache held: delpkg0 read
# the machine and failed where that cache had none. An empty cache, and this version's vitest as the global one, give every machine the same base run.
rv_run() { # rv_run <dir> <replace text or ""> <snippet> [target task]
    local d="$1" rep="$2" snip="$3" tgt="${4:-frontend/src/lib/api.ts}" task="${5:-$NAMED}" ev
    RVOUT="$(cd "$d" && env LOKI_SESSION_MODEL=sonnet LOKI_E10_ONE_ROAD=0 E2E_STUB_MODE=stack E2E_STUB_TARGET="$tgt" E2E_STUB_SNIPPET="$snip" ${rep:+E2E_STUB_REPLACE="$rep"} E2E_STUB_PROJECT="$PROJ" E2E_STUB_RM="${RVRM:-}" \
        npm_config_cache="$d.npm-empty" npm_config_prefix="$RVROOT/$ver/global" LOKI_RISK_TIER=medium LOKI_E10_NO_FETCH=1 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$task" --no-pr </dev/null 2>&1)"; RVRC=$?
    ev="$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
    RVS="$( [ -n "$ev" ] && python3 -I - "$ev" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
vs = [e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"]
v = vs[-1] if vs else {}
done = next((e["data"] for e in ev if e["type"] == "run.completed"), {})
pages = lambda xs: sorted(n.split("/app/")[1].split("/")[0] for n in xs if "/app/p" in n and not n.startswith("full suite"))
print("fix_rounds %d" % sum(1 for e in ev if e["type"] == "fix.round"))
print("pre_red %s" % ",".join(pages(v.get("pre_red_checks", []))))
print("suite_excused %s" % ("full suite: mono-web" in v.get("pre_red_checks", [])))
print("suite_ran %s" % any(c.get("name") == "full suite: mono-web" and c.get("result") in ("pass", "fail") for c in v.get("checks", [])))
print("verdict %s" % done.get("verdict"))
print("suite_last %s" % next((c.get("result", "") + (" carried" if c.get("carried") else "") for c in v.get("checks", []) if c.get("name") == "full suite: mono-web"), "absent"))
print("scope %s" % v.get("verify_scope"))
q = next((x for x in reversed(vs) if x.get("verify_scope") == "round"), {})
print("q_cleared %s" % ",".join(sorted(n.split("/")[-3] if "/app/" in n else n.split("/")[-1] for n in (c.get("name", "") for c in q.get("checks", []) if c.get("result") == "pass" and not c.get("carried")) if n.startswith("vitest:frontend/"))))
print("q_indep %s" % q.get("independent_fail"))
print("q_suite %s" % next((c.get("result", "") + (" carried" if c.get("carried") else "") for c in q.get("checks", []) if c.get("name") == "full suite: mono-web"), "absent"))
print("not_excused %s" % " ;; ".join(n for n in done.get("not_proven", []) if n.startswith("not excused: full suite")))
print("noop_held %s" % ",".join(sorted({n.split(" changed nothing for:")[0] for n in done.get("not_proven", []) if " changed nothing for: " in n})))
PY
)"
}
RVROOT="$T/realvitest"
check_compiler_staging() (
    # Only the private copy is changed. A matching version alone cannot
    # substitute for the checkout compiler used by the fix-round fixture.
    local control="$T/compiler profile" compiler="$ROOT/loki-ts/node_modules/typescript"
    local tree="$control/5.1.0/node_modules" alternate="$control/linked"
    mkdir -p "$control/5.1.0" "$alternate" || return 1
    stage_fixture_node_modules 5.1.0 "$tree" vitest 5.1.0 vitest "$compiler" || return 1
    [ -x "$tree/.bin/tsc" ] && [ -f "$tree/typescript/lib/_tsc.js" ] && [ ! -L "$tree/typescript/lib/_tsc.js" ] || return 1
    ln -s "$control/5.1.0" "$alternate/5.1.0" || return 1
    if RV_PREINSTALLED_ROOT="$alternate" stage_fixture_node_modules 5.1.0 "$control/escaped" vitest 5.1.0 vitest "$compiler" 2>/dev/null; then return 1; fi
    chmod u+w "$tree/typescript/lib/_tsc.js" && printf '\n// different compiler\n' >> "$tree/typescript/lib/_tsc.js" || return 1
    if RV_PREINSTALLED_ROOT="$control" stage_fixture_node_modules 5.1.0 "$control/changed" vitest 5.1.0 vitest "$compiler" 2>/dev/null; then return 1; fi
    [ ! -e "$control/escaped" ] && [ ! -e "$control/changed" ]
)
if _min_offline; then
    check_compiler_staging && ok "offline compiler staging: pinned profile, redirected source and changed compiler refused" ||
        bad "offline compiler staging failed to preserve the repository compiler or source scope"
fi
rv_install() { # A local versioned dependency tree keeps the real runner cases available without network or installation.
    local dest="$RVROOT/$1"
    mkdir -p "$dest" && printf '{"private":true}\n' > "$dest/package.json" || return 1
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${RV_PREINSTALLED_ROOT:-}${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then
        stage_fixture_node_modules "$1" "$dest/node_modules" vitest "$1" vitest || return 1
    else
        (cd "$dest" && ${TOM[@]+"${TOM[@]}"} npm install "vitest@$1" --no-audit --no-fund --silent >/dev/null 2>&1) || return 1
    fi
    [ -x "$dest/node_modules/.bin/vitest" ] && mkdir -p "$dest/global/bin" "$dest/global/lib" && ln -s ../../node_modules/.bin/vitest "$dest/global/bin/vitest"
}
unit_rv() { # unit_rv <version> <case>
    local ver="$1" RVOUT RVRC RVS
    local REP_LABEL='  label: (p: string): string => `GET ${p}`,' REP_EXTRA='  extra: (p: string): string => `GET ${p}`,'
    case "$2" in
    same)
    rv_fixture "$T/rv-$ver-same" 0 "$RVROOT/$ver"; rv_run "$T/rv-$ver-same" "" 'export const del = (p: string): string => `DELETE ${p}`;'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver same: /"
    grep -qx 'pre_red p1,p2' <<< "$RVS" && grep -qx 'verdict NOT_PROVEN' <<< "$RVS" \
        && ok "real vitest $ver same: base-red page tests failing the same way are pre-existing after one round; NOT_PROVEN (rc $RVRC)" \
        || { bad "real vitest $ver same: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    one)
    rv_fixture "$T/rv-$ver-one" 2 "$RVROOT/$ver"; rv_run "$T/rv-$ver-one" "" 'export const del = (p: string): string => `DELETE ${p}`;'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver one: /"
    grep -qx 'pre_red p1' <<< "$RVS" && grep -qx 'verdict NOT_PROVEN' <<< "$RVS" \
        && ok "real vitest $ver one: a lone base-red page test (base run alone, head batched) is known red by its full id; NOT_PROVEN (rc $RVRC)" \
        || { bad "real vitest $ver one: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    backend)
    rv_fixture "$T/rv-$ver-backend" 0 "$RVROOT/$ver"; rv_run "$T/rv-$ver-backend" "" 'export const sub = (a: number, b: number): number => a - b;' backend/src/util.ts "add a sub(a, b) helper next to add in backend/src/util.ts"
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver backend: /"
    grep -qx 'suite_ran False' <<< "$RVS" && grep -qx 'suite_excused False' <<< "$RVS" && grep -qx 'fix_rounds 0' <<< "$RVS" && grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" \
        && ok "real vitest $ver backend: the frontend suite, in a package the change did not touch and that does not depend on backend, is not run (rw-01; it used to run and be excused by its base errors); delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver backend: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    changed)
    rv_fixture "$T/rv-$ver-changed" 0 "$RVROOT/$ver"; rv_run "$T/rv-$ver-changed" "$REP_LABEL" '  label: undefined as unknown as (p: string) => string,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver changed: /"
    ! grep -q '^pre_red .*p1' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver changed: a base-red test the change breaks with a TypeError is never excused; not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver changed: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    p8)
    rv_fixture "$T/rv-$ver-p8" 1 "$RVROOT/$ver"; rv_run "$T/rv-$ver-p8" "$REP_EXTRA" '  extra: undefined as unknown as (p: string) => string,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver p8: /"
    grep -qx 'suite_excused False' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] && grep -qE '^not_excused not excused: full suite.*error text differs' <<< "$RVS" \
        && ok "real vitest $ver p8: a full-suite-only test red on base, now failing with a new error, is not excused by its id; not delivered, and the receipt says the error text differs ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver p8: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    p8new)
    rv_fixture "$T/rv-$ver-p8new" 2 "$RVROOT/$ver"; rv_run "$T/rv-$ver-p8new" "$REP_EXTRA" '  extra: undefined as unknown as (p: string) => string,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver p8new: /"
    grep -qx 'suite_excused False' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver p8new: a test passing on base that the change breaks with a new error, reached only by dynamic import, is never excused; not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver p8new: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    pathnorm)
    rv_fixture "$T/rv-$ver-pathnorm" 0 "$RVROOT/$ver"; rv_run "$T/rv-$ver-pathnorm" "$REP_LABEL" '  label: (p: string): string => `GET /admin${p}`,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver pathnorm: /"
    ! grep -q '^pre_red .*p1' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver pathnorm: a base-red test whose asserted URL changed from GET /p to GET /admin/p is not the same error; not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver pathnorm: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    unhandled)
    rv_fixture "$T/rv-$ver-unhandled" 2 "$RVROOT/$ver" side; rv_run "$T/rv-$ver-unhandled" "" 'Promise.reject(new Error("boom"));' frontend/src/lib/side.ts "add a side effect to frontend/src/lib/side.ts"
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver unhandled: /"
    grep -qx 'suite_excused False' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver unhandled: a full suite with a new Unhandled Errors block (all tests pass, the base-red p1 same error) is not excused; not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver unhandled: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    delpkg)
    rv_fixture "$T/rv-$ver-delpkg" 0 "$RVROOT/$ver" dep; RVRM=frontend/node_modules/dep-x rv_run "$T/rv-$ver-delpkg" "" 'export const del = (p: string): string => `DELETE ${p}`;'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver delpkg: /"
    ! grep -q '^pre_red .*p9' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver delpkg: a test that fails because the change deleted an installed package is not excused by a base run that sees the same deleted package; not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver delpkg: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    fixdel0)
    rv_fixture "$T/rv-$ver-fixdel0" 2 "$RVROOT/$ver" dep # since 13.30.0 a red check puts the suite off at medium tier too; it is run at once here, so there is a failure to carry
    LOKI_E10_FULL_SUITE_FINAL_ONLY_MEDIUM=0 LOKI_E10_COLLATERAL_RERUN=0 E2E_STUB_FIX=replace E2E_STUB_FIX_FILE=frontend/src/lib/api.ts E2E_STUB_FIX_FROM='`PUT ${p}`' E2E_STUB_FIX_TO='`GET ${p}`' RVRM=frontend/node_modules/dep-x \
        rv_run "$T/rv-$ver-fixdel0" '  get: (p: string): string => `GET ${p}`,' $'  get: (p: string): string => `PUT ${p}`,\n  del: (p: string): string => `DELETE ${p}`,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver fixdel0: /"
    grep -qx 'q_cleared api.test.ts,p2,p3,p4' <<< "$RVS" && grep -qx 'q_suite fail carried' <<< "$RVS" && ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && grep -qx 'suite_last fail' <<< "$RVS" \
        && grep -qx 'noop_held fix round 2' <<< "$RVS" \
        && ok "real vitest $ver fixdel0: the quick re-verify after the fix round reran api.test and p2 to p4 to a pass and cleared them, and carried the suite failure it did not rerun; round 2 changed nothing, which the receipt says, and the one full pass ran the suite again and found it; not delivered" \
        || { bad "real vitest $ver fixdel0: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    fixstuck)
    rv_fixture "$T/rv-$ver-fixstuck" 2 "$RVROOT/$ver" dep
    E2E_STUB_FIX=replace E2E_STUB_FIX_FILE=frontend/src/lib/api.ts E2E_STUB_FIX_FROM='NOT-IN-THE-FILE' E2E_STUB_FIX_TO='x' RVRM=frontend/node_modules/dep-x \
        rv_run "$T/rv-$ver-fixstuck" '  get: (p: string): string => `GET ${p}`,' $'  get: (p: string): string => `PUT ${p}`,\n  del: (p: string): string => `DELETE ${p}`,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver fixstuck: /"
    grep -qx 'fix_rounds 1' <<< "$RVS" && grep -qx 'verdict FAILED' <<< "$RVS" && grep -qx 'suite_last fail' <<< "$RVS" && grep -qx 'noop_held fix round 1' <<< "$RVS" \
        && ok "real vitest $ver fixstuck: a fix round that changes nothing ends fixing (11.221.0: no second empty round); its items are held and the complete verify's suite failure stands, FAILED" \
        || { bad "real vitest $ver fixstuck: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    fixdel)
    rv_fixture "$T/rv-$ver-fixdel" 2 "$RVROOT/$ver" dep
    E2E_STUB_FIX=replace E2E_STUB_FIX_FILE=frontend/src/lib/api.ts E2E_STUB_FIX_FROM='`PUT ${p}`' E2E_STUB_FIX_TO='`GET ${p}`' RVRM=frontend/node_modules/dep-x \
        rv_run "$T/rv-$ver-fixdel" '  get: (p: string): string => `GET ${p}`,' $'  get: (p: string): string => `PUT ${p}`,\n  del: (p: string): string => `DELETE ${p}`,'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver fixdel: /"
    ! grep -qE '^verdict (NOT_PROVEN|VERIFIED)$' <<< "$RVS" && grep -qx 'suite_last fail' <<< "$RVS" && [ -n "$RVS" ] \
        && ok "real vitest $ver fixdel: every setting at its default, a fix round repairs the test the change broke while a deleted package still fails the suite; the suite failure stands, not delivered ($(printf '%s\n' "$RVS" | grep verdict))" \
        || { bad "real vitest $ver fixdel: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    delpkg0)
    rv_fixture "$T/rv-$ver-delpkg0" 0 "$RVROOT/$ver" dep; LOKI_E10_COLLATERAL_RERUN=0 RVRM=frontend/node_modules/dep-x rv_run "$T/rv-$ver-delpkg0" "" 'export const del = (p: string): string => `DELETE ${p}`;'
    printf '%s\n' "$RVS" | sed "s/^/    real vitest $ver delpkg0: /"
    grep -qx 'fix_rounds 1' <<< "$RVS" && grep -qx 'pre_red p1,p2' <<< "$RVS" && grep -qx 'scope complete' <<< "$RVS" && grep -qx 'verdict FAILED' <<< "$RVS" && grep -qx 'q_suite fail carried' <<< "$RVS" && grep -qx 'suite_last fail' <<< "$RVS" && grep -qx 'q_indep True' <<< "$RVS" \
        && ok "real vitest $ver delpkg0: with LOKI_E10_COLLATERAL_RERUN=0 the base-red pages draw a fix round and are excused after it; the suite failure the first verify saw is carried into the round's result (still an independent red), and the one full pass runs the suite again and finds it, FAILED" \
        || { bad "real vitest $ver delpkg0: $(printf '%s\n' "$RVS" | tr '\n' ' ') (rc $RVRC)"; printf '%s\n' "$RVOUT" | tail -6 | sed 's/^/    | /'; }
    ;;
    esac
}

# ---- 9: rw-01 scoped verify, base on demand, a limit is not FAILED, start anywhere --------------------------------------------------------------
# An opencode-shaped bun workspace with no origin remote: packages/core (the change lands here), app and legacy (both depend on core in package.json;
# legacy's one test is red on base), slow (its suite sleeps 6 s) and other (red on base), neither related to core. LOKI_RISK_TIER=medium so suites run.
#   clean:     intake does not run the package suites on base; verify runs core's suite only (11.223.0: app and legacy are dependents whose tests that reach
#              core ran per file, so their suites are skipped with that reason); legacy's test, failing the same way as on base, is excused by a base run made
#              after implement; slow and other are named in the receipt as not run with the reason; the run is VERIFIED without an origin remote.
#   detached:  the same run started from a detached HEAD checkout starts and ends the same way, and the checkout is left on the commit it started on.
#   ownerslow: core's own suite cannot finish inside the suite timeout: named NOT PROVEN, never VERIFIED.
#   touched:   the change breaks core's own test: FAILED.
#   newerr:    the change makes legacy's base-red test throw a new error under the same id: never excused, FAILED.
#   limit:     verify is stopped at its limit while core's suite (the owner's, which always runs; 11.223.0 skips app's) still runs and nothing that ran
#              failed: NOT PROVEN (never FAILED, never VERIFIED), core named.
#   limitearly: the limit (1 s) lands before any package suite starts, so the pre-red legacy test, not yet measured on base, draws a fix round and a quick
#              re-verify follows: still NOT PROVEN, and the receipt still names core's suite (the quick verify used to drop it and keep only a bare "full suite"; the
#              8 s limit case read that way once under load).
#   limitfull: the limit stops the first verify before any check, so no fix round runs, and the full pass is the first to measure legacy red on base with the same error: NOT PROVEN
#              (it read FAILED: that rule waited for a fix round, and none follows the full pass). A git stand-in slows the first verify alone. Plant: verify.ts fixCanFollow =
#              `fixRounds === 0` (rebuild dist).
#   carry:     (unit) a quick verify that runs a suite drops that suite's carried "not run" line and keeps the others (Fable's review of 53dabb6d8).
#   limitred:  the same stop with core's own test red: FAILED, not delivered as passing.
#   links, linksnewerr: clean and newerr in an installed workspace (node_modules/@ws/<member> is a symlink to the member, and app and legacy import core
#              through it). The base run reads the base copy of core, never the changed one: legacy is excused in links, and in linksnewerr (the change makes
#              legacy's assertion receive "5" where base received "2"; a base run through the head's node_modules would receive "5" too and excuse it) it is not.
#   norunner:  the test command cannot start in this checkout (hermes-agent#147745: every per-file check failed in 0.06 s with no test id): each check fails
#              the same way with the change removed, so none is a failure of the change or fix-round input; disclosed, NOT PROVEN, never FAILED or VERIFIED.
# Planted defects (each reverted afterwards; run from source; the unit-level ones are in the RW-01 block of tests/min/scope-and-fix.sh):
#   RWa. package_suite.ts scopedOutNote without the "n/a: " prefix: clean is NOT PROVEN (every monorepo run would be capped).
#   RWb. package_suite.ts runPackageSuites: a timed-out or not-started suite gets an "n/a: " note in place of "not run: "; ownerslow and limit are VERIFIED.
#   RWc. verify.ts: drop the ensureBase loop after the head suites; clean is FAILED (legacy is never measured on base, so never excused).
#   RWd. repo_profile.ts attributeFullSuite: ids only (drop the same-error comparison); newerr excuses legacy.
#   RWe. intake.ts: let the branch lookup throw again; detached ends with no receipt.
#   RWf. verify.ts no-id block: `cand = []`; norunner is FAILED after a fix round.
#   RWh. verify.ts unrunSuitesCarried: return [] (a quick re-verify carries no unrun suite); the carry unit reads `[] | []` on every run, and limitearly
#        reads not_proven "full suite" without @ws/app when its quick re-verify path is taken (under heavy load the limit can land before suites are chosen).
#   RWj. (harness) the SCS block prints `quick_verifies 0` and leaves "verify stopped" out of its not_proven filter: limitearly's guard fires (neither path).
#   RWk. verify.ts: drop `...unrunSuitesCarried(...)` from the quick-verify not_proven line; the carry wiring check fails.
#   RWi. verify.ts unrunSuitesCarried: ignore `ran` (keep every carried line); the carry unit keeps "@ws/app" though that suite ran.
#   RWg. LOKI_E10_BASE_ON_DEMAND=0 in the run: clean runs all five suites and intake measures them (the opt-out is the old behaviour).
scope_fixture() { # scope_fixture <dir> [slowcore | slowapp | norunner | links]
    local d="$1" v="${2:-}" p dep script core="../../core/src/core"
    [ "$v" = links ] && core="@ws/core/src/core" # the sibling package is imported through node_modules, where an installed workspace keeps a symlink to it
    for p in core app legacy slow other; do
        mkdir -p "$d/packages/$p/src" "$d/packages/$p/test"
        dep=""; case "$p" in app | legacy) dep=', "dependencies": { "@ws/core": "*" }' ;; esac
        script="bun test"; [ "$p" = slow ] && script="sleep 6 && bun test"; [ "$v" = "slow$p" ] && script="sleep 20 && bun test"
        printf '{ "name": "@ws/%s", "private": true, "type": "module", "scripts": { "test": "%s" }%s }\n' "$p" "$script" "$dep" > "$d/packages/$p/package.json"
        [ "$v" = norunner ] && printf '[test]\npreload = ["./nope.ts"]\n' > "$d/packages/$p/bunfig.toml" # bun stops before any test: "error: preload not found", no test id, on base and on head
    done
    printf '{ "name": "ws", "private": true, "workspaces": ["packages/*"] }\n' > "$d/package.json"
    printf 'export const add = (a: number, b: number): number => a + b;\n' > "$d/packages/core/src/core.ts"
    printf 'import { test, expect } from "bun:test";\nimport { add } from "../src/core";\ntest("add", () => { expect(add(1, 2)).toBe(3); });\n' > "$d/packages/core/test/core.test.ts"
    printf 'import { add } from "%s";\nexport const inc = (n: number): number => add(n, 1);\n' "$core" > "$d/packages/app/src/app.ts"
    printf 'import { test, expect } from "bun:test";\nimport { inc } from "../src/app";\ntest("inc", () => { expect(inc(4)).toBe(5); });\n' > "$d/packages/app/test/app.test.ts"
    printf 'import { test, expect } from "bun:test";\nimport { add } from "%s";\ntest("old sum", () => { expect(String(add(1, 1))).toBe("3"); });\n' "$core" > "$d/packages/legacy/test/old.test.ts"
    printf 'import { test, expect } from "bun:test";\ntest("slow ok", () => { expect(1).toBe(1); });\n' > "$d/packages/slow/test/slow.test.ts"
    printf 'import { test, expect } from "bun:test";\ntest("other red", () => { expect(1).toBe(2); });\n' > "$d/packages/other/test/other.test.ts"
    # flaky: core's suite has one more test that fails exactly once, in a whole-suite run (npm sets npm_lifecycle_event; a per-file check starts bun itself), then
    # passes. In core, the owner, whose suite always runs: since 11.223.0 a dependent's suite (app's) is skipped when its tests that reach core ran per file.
    [ "$v" = flaky ] && printf 'import { existsSync, writeFileSync } from "node:fs";\ntest("flaky once", () => { const f = process.env.FLAKY_ONCE; if (f && process.env.npm_lifecycle_event === "test" && !existsSync(f)) { writeFileSync(f, ""); expect(1).toBe(2); } });\n' >> "$d/packages/core/test/core.test.ts"
    git -C "$d" init -q -b main && git -C "$d" config user.name rs && git -C "$d" config user.email rs@example.invalid
    printf 'node_modules\n' > "$d/.gitignore"
    git -C "$d" add -A . && git -C "$d" commit -q -m base
    if [ "$v" = links ]; then mkdir -p "$d/node_modules/@ws"; for p in core app legacy slow other; do ln -s "../../packages/$p" "$d/node_modules/@ws/$p"; done; fi # what `npm install` leaves in a workspace: one symlink per member
}
SCOPE_TASK="let add in packages/core/src/core.ts take an optional third number c"
SCOPE_OLD='(a: number, b: number): number => a + b;'
SCOPE_OK='(a: number, b: number, c = 0): number => a + b + c;'
SCOPE_BREAK='(a: number, b: number, c = 0): number => a - b + c;' # core's own test goes red
SCOPE_THROW='(a: number, b: number, c = 0): number => { if (a === b) throw new TypeError("boom"); return a + b + c; };' # only legacy's base-red test calls add(1, 1): a new error under the same id
SCOPE_SHIFT='(a: number, b: number, c = 0): number => (a === b ? 5 : a + b + c);' # only legacy's base-red test calls add(1, 1): its assertion now receives "5" where base received "2", and no failure line names core.ts
SCOPE_TEST='import { test, expect } from "bun:test";
import { add } from "../src/core";
test("add takes a third number", () => { expect(add(1, 2, 4)).toBe(7); });' # the change's own test: it fails on the base commit, which ignores c
# What a session that knows only the request checks (E2E_STUB_PROVER_FILE): sums of three numbers, and that two still add up without the third.
cat > "$T/scope-prover.sh" <<'EOS'
#!/bin/bash
. "$LOKI_SCRATCH/loki-check.sh"
loki_cmd 1 "add takes an optional third number" bun -e 'import { add } from "./packages/core/src/core"; const f = add as (...n: number[]) => number; const got = [f(2, 3, 4), f(10, -4, 6), f(0, 0, -7), f(8, 5)]; console.log("add gives " + JSON.stringify(got)); process.exit(JSON.stringify(got) === "[9,12,-7,13]" ? 0 : 1);'
EOS
scope_run() { # scope_run <dir> <the new text of add> [env assignments...]
    local d="$1" snip="$2" ev; shift 2
    SCOUT="$(cd "$d" && env LOKI_E10_ONE_ROAD=0 E2E_STUB_MODE=stack E2E_STUB_TARGET=packages/core/src/core.ts E2E_STUB_SNIPPET="$snip" E2E_STUB_REPLACE="$SCOPE_OLD" E2E_STUB_PROVER_FILE="$T/scope-prover.sh" \
        LOKI_RISK_TIER=medium LOKI_E10_NO_FETCH=1 "$@" ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$SCOPE_TASK" --no-pr </dev/null 2>&1)"; SCRC=$?
    ev="$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
    SCS="$( [ -n "$ev" ] && python3 -I - "$ev" <<'PY'
import json, os, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
rec = json.load(open(os.path.join(os.path.dirname(sys.argv[1]), "receipt.json"))) if os.path.exists(os.path.join(os.path.dirname(sys.argv[1]), "receipt.json")) else {}
intake = next((e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "intake"), {})
vs = [e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"]
v = vs[-1] if vs else {}
short = lambda n: n.replace("full suite: @ws/", "")
suites = [c for c in rec.get("checks", []) if c["name"].startswith("full suite: ")]
print("verdict %s" % rec.get("verdict"))
print("intake_s %.1f" % intake.get("duration_s", -1))
print("base_ms %s" % (intake.get("intake_timing", {}).get("suite_baseline", {}).get("ms")))
print("ran %s" % ",".join(sorted(short(c["name"]) for c in suites if c["result"] in ("pass", "fail"))))
print("red %s" % ",".join(sorted(short(c["name"]) for c in suites if c["result"] == "fail")))
print("excused %s" % ",".join(sorted(short(n) for n in v.get("pre_red_checks", []) if n.startswith("full suite: "))))
print("excused_files %s" % ",".join(sorted(n for n in v.get("pre_red_checks", []) if not n.startswith("full suite: "))))
print("not_proven %s" % " ;; ".join(n for n in rec.get("not_proven", []) if "full suite" in n or "verify stopped" in n or "does not run in this checkout" in n))
print("fix_rounds %d" % sum(1 for e in ev if e["type"] == "fix.round"))
print("failed %s" % ",".join(sorted(c["name"] for c in rec.get("checks", []) if c["result"] == "fail" and not c.get("pre_red"))))
print("not_applicable %s" % " ;; ".join(n for n in rec.get("not_applicable", []) if "full suite" in n))
print("stopped %s" % ",".join(e["data"].get("reason", "") for e in ev if e["type"] == "stage.failed" and e["stage"] == "verify"))
print("last_verify %s" % next((e["type"].split(".")[1] for e in reversed(ev) if e["stage"] == "verify" and e["type"] in ("stage.completed", "stage.failed")), "none"))
print("quick_verifies %d" % sum(1 for x in vs if x.get("verify_scope") == "round"))
print("head_rerun %d" % sum(int(h.get("count") or 0) for x in vs for h in (x.get("head_rerun") or [])))
print("rerun_disclosed %s" % any("passed when the same command was run again" in n for n in rec.get("not_proven", [])))
if os.environ.get("RS_SHOW"):
    for i, x in enumerate(vs): print("dbg verify%d %s" % (i, json.dumps({k: x.get(k) for k in ("verify_scope", "pre_red_checks", "known_red_checks", "known_red_same_error", "baseline_line", "not_proven", "blocking_checks")} | {"checks": ["%s=%s" % (c["name"], c["result"]) for c in x.get("checks", [])]})))
PY
)"
}
scope_get() { printf '%s\n' "$SCS" | sed -n "s/^$1 //p"; }
scope_want() { case " ${SCOPE_CASES:-clean detached ownerslow touched newerr limit limitearly limitfull carry norunner limitred links linksnewerr flaky} " in *" $1 "*) return 0 ;; esac; return 1; } # SCOPE_CASES="clean limit" runs a subset (planting a defect)
unit_scope() {
if scope_want clean; then
SR="$T/scope-clean"; scope_fixture "$SR"; scope_run "$SR" "$SCOPE_OK" E2E_STUB_TEST_FILE2=packages/core/test/third.test.ts E2E_STUB_TEST_APPEND2="$SCOPE_TEST"
[ -n "${RS_SHOW:-}" ] && printf 'clean rc=%s\n%s\n%s\n' "$SCRC" "$SCS" "$(printf '%s\n' "$SCOUT" | tail -12)"
[ "$(scope_get verdict)" = VERIFIED ] && ok "scope clean: a change to one package of a workspace with no origin remote is VERIFIED" || bad "scope clean: verdict $(scope_get verdict), want VERIFIED: $(printf '%s\n' "$SCOUT" | tail -6)"
[ "$(scope_get ran)" = core ] && case "$(scope_get not_applicable)" in *"full suite: @ws/app"*"in scope only as a dependent"*) true ;; *) false ;; esac && case "$(scope_get not_applicable)" in *"full suite: @ws/legacy"*"in scope only as a dependent"*) true ;; *) false ;; esac \
    && ok "scope clean: verify ran the suite of the package that owns the change; the two dependents' suites are named as skipped, their tests that reach core having run per file (11.223.0)" || bad "scope clean: suites that ran: $(scope_get ran) (want core, app and legacy named as dependents): $(scope_get not_applicable)"
[ "$(scope_get excused_files)" = bun:packages/legacy/test/old.test.ts ] && ok "scope clean: the dependent's test already red on base with the same error is excused by a base run made after implement" || bad "scope clean: excused checks: $(scope_get excused_files) (want bun:packages/legacy/test/old.test.ts); $(scope_get not_proven)"
case "$(scope_get not_applicable)" in *"full suite: @ws/slow"*"not run"*) case "$(scope_get not_applicable)" in *"full suite: @ws/other"*) ok "scope clean: the two packages outside the change are named in the receipt as not run, with the reason" ;; *) bad "scope clean: other is not named as not run: $(scope_get not_applicable)" ;; esac ;; *) bad "scope clean: slow is not named as not run: $(scope_get not_applicable)" ;; esac
SBM="$(scope_get base_ms)"; [ -n "$SBM" ] && [ "$SBM" != None ] && [ "$SBM" -lt 3000 ] && ok "scope clean: intake did not run the package suites on base (${SBM} ms; the slow suite alone sleeps 6 s)" || bad "scope clean: intake spent ${SBM} ms on base suites (want under 3000)"
[ "$(git -C "$SR" symbolic-ref -q --short HEAD)" = main ] && ok "scope clean: the checkout is back on main" || bad "scope clean: the checkout is on $(git -C "$SR" symbolic-ref -q --short HEAD)"
fi
if scope_want detached; then
SR="$T/scope-detached"; scope_fixture "$SR"; SBASE="$(git -C "$SR" rev-parse HEAD)"; git -C "$SR" checkout -q --detach; scope_run "$SR" "$SCOPE_OK" E2E_STUB_TEST_FILE2=packages/core/test/third.test.ts E2E_STUB_TEST_APPEND2="$SCOPE_TEST"
[ -n "${RS_SHOW:-}" ] && printf 'detached rc=%s\n%s\n%s\n' "$SCRC" "$SCS" "$(printf '%s\n' "$SCOUT" | tail -12)"
[ "$(scope_get verdict)" = VERIFIED ] && ok "scope detached: a run started on a detached HEAD checkout ends VERIFIED" || bad "scope detached: verdict $(scope_get verdict), want VERIFIED: $(printf '%s\n' "$SCOUT" | tail -6)"
[ "$(git -C "$SR" rev-parse HEAD)" = "$SBASE" ] && ! git -C "$SR" symbolic-ref -q HEAD >/dev/null && [ -z "$(git -C "$SR" status --porcelain --untracked-files=no)" ] && ok "scope detached: the checkout is left detached on the commit it started on, clean" || bad "scope detached: checkout ended on $(git -C "$SR" symbolic-ref -q --short HEAD || git -C "$SR" rev-parse --short HEAD) (started detached at ${SBASE:0:7}): $(git -C "$SR" status --porcelain --untracked-files=no | head -3)"
fi
if scope_want ownerslow; then
SR="$T/scope-ownerslow"; scope_fixture "$SR" slowcore; scope_run "$SR" "$SCOPE_OK" LOKI_E10_SUITE_TIMEOUT_S=3
[ -n "${RS_SHOW:-}" ] && printf 'ownerslow rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = NOT_PROVEN ] && ok "scope ownerslow: the suite of the package that owns the change did not finish: NOT_PROVEN, never VERIFIED" || bad "scope ownerslow: verdict $(scope_get verdict), want NOT_PROVEN"
case "$(scope_get not_proven)" in *"not run: full suite: @ws/core"*) ok "scope ownerslow: the owner's suite is named NOT PROVEN" ;; *) bad "scope ownerslow: the owner's suite is not on NOT PROVEN: $(scope_get not_proven) / n/a: $(scope_get not_applicable)" ;; esac
fi
if scope_want touched; then
SR="$T/scope-touched"; scope_fixture "$SR"; scope_run "$SR" "$SCOPE_BREAK"
[ -n "${RS_SHOW:-}" ] && printf 'touched rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = FAILED ] && ok "scope touched: a failing test in the package the change touched blocks (FAILED)" || bad "scope touched: verdict $(scope_get verdict), want FAILED"
[ "$(scope_get head_rerun)" = 0 ] && [ "$(scope_get rerun_disclosed)" = False ] && ok "scope touched: a test that fails on the change every time is never dropped by the head rerun" || bad "scope touched: head_rerun $(scope_get head_rerun), disclosed $(scope_get rerun_disclosed) (want 0, False)"
fi
if scope_want newerr; then
SR="$T/scope-newerr"; scope_fixture "$SR"; scope_run "$SR" "$SCOPE_THROW"
[ -n "${RS_SHOW:-}" ] && printf 'newerr rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = FAILED ] && [ -z "$(scope_get excused)" ] && ok "scope newerr: a test already red on base that the change makes fail with a new error is never excused (FAILED)" || bad "scope newerr: verdict $(scope_get verdict), excused: $(scope_get excused) (want FAILED, none excused)"
fi
if scope_want limit; then
SR="$T/scope-limit"; scope_fixture "$SR" slowcore; scope_run "$SR" "$SCOPE_OK" LOKI_E10_VERIFY_MAX_S=8
[ -n "${RS_SHOW:-}" ] && printf 'limit rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = NOT_PROVEN ] && ok "scope limit: verify stopped at its limit with nothing red: NOT_PROVEN, never FAILED and never VERIFIED" || bad "scope limit: verdict $(scope_get verdict), want NOT_PROVEN (stopped: $(scope_get stopped))"
case "$(scope_get not_proven)" in *"full suite: @ws/core"*) ok "scope limit: the suite that did not finish is named NOT PROVEN" ;; *) bad "scope limit: the unfinished suite is not named: $(scope_get not_proven)" ;; esac
fi
if scope_want limitearly; then
SR="$T/scope-limitearly"; scope_fixture "$SR" slowapp; scope_run "$SR" "$SCOPE_OK" LOKI_E10_VERIFY_MAX_S=1 LOKI_E10_COLLATERAL_RERUN=0
[ -n "${RS_SHOW:-}" ] && printf 'limitearly rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = NOT_PROVEN ] && ok "scope limitearly: a verify limit that lands before any suite starts is NOT PROVEN, never FAILED and never VERIFIED" || bad "scope limitearly: verdict $(scope_get verdict), want NOT_PROVEN"
# Three early paths, decided by how far verify got before the 1 s limit (machine load moves it): the limit lands after verify chose its suites, a fix round and a
# quick re-verify follow, and the carried suite names must survive; or it lands during the targeted tests, before any suite is chosen, and the receipt names the stop; or the
# full pass after such a stop runs to its end, and what it could not start must be named as after a quick re-verify.
if [ "$(scope_get quick_verifies)" -ge 1 ] 2>/dev/null || [ "$(scope_get last_verify)" = completed ]; then
    case "$(scope_get not_proven)" in *"not run: full suite: @ws/core (no time left before the verify limit)"*) ok "scope limitearly: the suite that never started is still named NOT PROVEN after the quick re-verify" ;; *) bad "scope limitearly: the unstarted suite is not named after the quick re-verify: $(scope_get not_proven)" ;; esac
else
    case "$(scope_get not_proven)" in *"verify stopped at its time limit before all checks ran"*) ok "scope limitearly: the limit landed before verify chose its suites (no quick re-verify): the receipt names the stop" ;; *) bad "scope limitearly: guard: neither a quick re-verify nor the stop note: $(scope_get not_proven)" ;; esac
fi
fi
if scope_want limitfull; then
SR="$T/scope-limitfull"; scope_fixture "$SR"; mkdir -p "$T/limitfull-bin"
cat > "$T/limitfull-bin/git" <<SH
#!/bin/bash
ev="\$(ls "$SR"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
if [ -n "\$ev" ] && [ "\$(grep '"stage.started"' "\$ev" | grep -c '"stage":"verify"')" = 1 ] && ! grep '"stage.failed"' "\$ev" | grep -q '"stage":"verify"' && [ "\$(cat "$T/limitfull.n" 2>/dev/null | wc -l)" -lt 30 ]; then echo x >> "$T/limitfull.n"; sleep 1.5; fi
exec "$(command -v git)" "\$@"
SH
chmod +x "$T/limitfull-bin/git"
scope_run "$SR" "$SCOPE_OK" LOKI_E10_VERIFY_MAX_S=8 LOKI_E10_COLLATERAL_RERUN=0 LOKI_E10_COLLATERAL_BASELINE=0 PATH="$T/limitfull-bin:$PATH"
[ -n "${RS_SHOW:-}" ] && printf 'limitfull rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = NOT_PROVEN ] && case "$(scope_get stopped)" in limit*) true ;; *) false ;; esac && [ "$(scope_get fix_rounds)" = 0 ] \
    && ok "scope limitfull: the first verify stopped at its limit, no fix round ran, and a test red on base with the same error is NOT PROVEN after the full pass, never FAILED (last verify $(scope_get last_verify))" \
    || bad "scope limitfull: verdict $(scope_get verdict), stopped $(scope_get stopped), fix rounds $(scope_get fix_rounds), failed: $(scope_get failed) (want NOT_PROVEN, limit, 0)"
fi
if scope_want carry; then
CU="$(cd "$ROOT/loki-ts" && bun --no-env-file -e '
const v = await import(process.argv[1] + "/loki-ts/src/engine10/stages/verify.ts");
const prior = ["not run: full suite: @ws/app (no time left before the verify limit)", "not run: full suite: @ws/legacy (timed out after 2s)", "quick re-verify only: x"];
console.log(JSON.stringify(v.unrunSuitesCarried(prior, [{ name: "full suite: @ws/app", result: "pass" }, { name: "full suite: @ws/legacy", result: "not_run" }])) + " | " + JSON.stringify(v.unrunSuitesCarried(prior, [{ name: "full suite: @ws/legacy", result: "fail" }])));' "$ROOT" 2>&1)"
[ "$CU" = '["not run: full suite: @ws/legacy (timed out after 2s)"] | ["not run: full suite: @ws/app (no time left before the verify limit)"]' ] && ok "scope carry: a suite this verify ran to a pass or fail loses its carried not-run line; one still not run keeps it" || bad "scope carry: $CU"
CW="$T/carry-wiring.ts"; sed 's#//.*##' "$ROOT/loki-ts/src/engine10/stages/verify.ts" > "$CW" # comments stripped, so a comment naming the call cannot satisfy the check
grep -qF '[QUICK_ONLY_NOTE, ...unrunSuitesCarried(ctx.outputs().verify?.not_proven, checks)]' "$CW" && ok "scope carry: wiring: the quick-verify NOT PROVEN line spreads unrunSuitesCarried with this verify's checks" || bad "scope carry: wiring: the quick-verify line no longer carries unrun suites"
fi
if scope_want flaky; then
# HEAD-RERUN end to end (G1): core's suite fails once on the change (one test that is red in the first whole-suite run and green afterwards; it never fails on
# base). The suite's base is measured, the head-only id gets one rerun of the same command and passes, so it is not counted against the change and is
# disclosed with the flaky tests. With LOKI_E10_HEAD_RERUN=0 the same failure counts as before. A test that fails every time stays the change's (touched, newerr).
# Plant: 24z. verify.ts HEAD-RERUN: `passed = only;` (every head-only id is dropped without looking at the rerun: scope touched reads head_rerun 1).
SR="$T/scope-flaky"; scope_fixture "$SR" flaky; scope_run "$SR" "$SCOPE_OK" FLAKY_ONCE="$T/once-flaky"
[ -n "${RS_SHOW:-}" ] && printf 'flaky rc=%s\n%s\n%s\n' "$SCRC" "$SCS" "$(printf '%s\n' "$SCOUT" | tail -8)"
[ "$(scope_get head_rerun)" = 1 ] && [ "$(scope_get rerun_disclosed)" = True ] && [ -z "$(scope_get failed)" ] && [ "$(scope_get fix_rounds)" = 0 ] && [ "$(scope_get verdict)" != FAILED ] && [ -e "$T/once-flaky" ] \
    && ok "head rerun e2e: a suite test that fails once on the change and passes when the same command is run again is not a failure of the change, draws no fix round and is disclosed ($(scope_get verdict))" \
    || bad "head rerun e2e: verdict $(scope_get verdict) head_rerun $(scope_get head_rerun) disclosed $(scope_get rerun_disclosed) failed [$(scope_get failed)] fix_rounds $(scope_get fix_rounds)"
SR="$T/scope-flakyoff"; scope_fixture "$SR" flaky; scope_run "$SR" "$SCOPE_OK" FLAKY_ONCE="$T/once-flakyoff" LOKI_E10_HEAD_RERUN=0
[ "$(scope_get head_rerun)" = 0 ] && [ "$(scope_get verdict)" != VERIFIED ] && case "$(scope_get failed)" in *"@ws/core"*) true ;; *) false ;; esac \
    && ok "head rerun e2e off (LOKI_E10_HEAD_RERUN=0): the test that failed once counts against the change as before ($(scope_get verdict))" \
    || bad "head rerun e2e off: verdict $(scope_get verdict) head_rerun $(scope_get head_rerun) failed [$(scope_get failed)]"
fi
if scope_want norunner; then
SR="$T/scope-norunner"; scope_fixture "$SR" norunner; scope_run "$SR" "$SCOPE_OK"
[ -n "${RS_SHOW:-}" ] && printf 'norunner rc=%s\n%s\n%s\n' "$SCRC" "$SCS" "$(printf '%s\n' "$SCOUT" | tail -8)"
[ "$(scope_get verdict)" = NOT_PROVEN ] && ok "scope norunner: a test command that cannot start, on base as on head, is NOT PROVEN, never FAILED and never VERIFIED" || bad "scope norunner: verdict $(scope_get verdict), want NOT_PROVEN (failed: $(scope_get failed))"
[ "$(scope_get fix_rounds)" = 0 ] && [ -z "$(scope_get failed)" ] && ok "scope norunner: no check is a failure of the change and no fix round is spent" || bad "scope norunner: fix rounds $(scope_get fix_rounds), failed checks: $(scope_get failed)"
case "$(scope_get not_proven)" in *"the test command does not run in this checkout"*"preload not found"*) ok "scope norunner: the receipt says the test command does not run in this checkout, with the error" ;; *) bad "scope norunner: not disclosed: $(scope_get not_proven)" ;; esac
fi
if scope_want links; then
SR="$T/scope-links"; scope_fixture "$SR" links; scope_run "$SR" "$SCOPE_OK" E2E_STUB_TEST_FILE2=packages/core/test/third.test.ts E2E_STUB_TEST_APPEND2="$SCOPE_TEST"
[ -n "${RS_SHOW:-}" ] && printf 'links rc=%s\n%s\n%s\n' "$SCRC" "$SCS" "$(printf '%s\n' "$SCOUT" | tail -8)"
[ "$(scope_get verdict)" = VERIFIED ] && [ "$(scope_get excused)" = legacy ] && ok "scope links: in a workspace whose packages are linked through node_modules the base-red dependent suite is measured on base and excused (VERIFIED)" || bad "scope links: verdict $(scope_get verdict), excused: $(scope_get excused) (want VERIFIED, legacy): $(scope_get not_proven)"
[ -z "$(git -C "$SR" status --porcelain)" ] && ok "scope links: the run leaves nothing behind in the checkout" || bad "scope links: left behind: $(git -C "$SR" status --porcelain | head -3)"
fi
if scope_want linksnewerr; then
SR="$T/scope-linksnewerr"; scope_fixture "$SR" links; scope_run "$SR" "$SCOPE_SHIFT"
[ -n "${RS_SHOW:-}" ] && printf 'linksnewerr rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = FAILED ] && [ -z "$(scope_get excused)" ] && ok "scope linksnewerr: the base run does not read the changed sibling package through node_modules: the new error is not excused (FAILED)" || bad "scope linksnewerr: verdict $(scope_get verdict), excused: $(scope_get excused) (want FAILED, none excused)"
fi
if scope_want limitred; then
SR="$T/scope-limitred"; scope_fixture "$SR" slowapp; scope_run "$SR" "$SCOPE_BREAK" LOKI_E10_VERIFY_MAX_S=8
[ -n "${RS_SHOW:-}" ] && printf 'limitred rc=%s\n%s\n' "$SCRC" "$SCS"
[ "$(scope_get verdict)" = FAILED ] && ok "scope limitred: a verify stopped at its limit with the owner's test red is FAILED, not delivered as passing" || bad "scope limitred: verdict $(scope_get verdict), want FAILED"
fi
}

# ---- 10: WORK-RECOVERY begin: finished work is never lost ---------------------------------------------------------------------------------------
# opencode 63310 (Loki 11.152.0): a fix session ran `git stash -q; ...; git stash pop -q` and was stopped between the two; the whole correct change
# sat in stash@{0}, the checkout was clean, "committed false", nothing delivered. Asserts:
#   e2e stash:  a fix session that sets its work aside with the stash command and is then stopped (SIGKILL) still delivers the edit: the run's branch
#               holds the fixed multiply(), a work.recovered event counts the files, the receipt carries the line, and the stash the user made before
#               the run is still on the stack, same SHA, never applied; implement and fix sessions carry the Bash(git stash:*) deny rule.
#   e2e edit:   the same stop after the session wrote another change to the stashed file: the stash is kept (not dropped), the receipt names it with
#               the command that restores it, and nothing with a conflict marker is committed.
#   e2e branch: a fix session that committed its work on a branch of its own and was stopped there: the run branch is fast-forwarded to that commit
#               (the side branch is not moved) and the change is delivered.
#   e2e killed: the engine worker itself is killed while the fix sits in a stash (no session-end handler, no commit stage): the run-end commit on the
#               run's branch still holds the fix.
#   unit:       util/base_guard.ts on fixture repositories: a stash made on the run branch during the run is applied, verified and dropped (tracked and
#               untracked files); one in the start record is never read; one made on another branch is left and disclosed; one that would conflict, or
#               whose base is no longer HEAD, is kept with the tree byte-identical; no record or an unreadable record touches nothing; a checkout a
#               session left on another branch returns to the run branch (same commit: re-pointed; commits made during the run: fast-forward; commits
#               older than the run: left and disclosed, the run branch unmoved).
# Planted defects (each reverted afterwards; run from source):
#   WRa. engine10/session.ts: drop the recoverSessionWork call in the close handler; e2e stash reads "session-start" (the next session restored it, after a
#        verify that ran on a tree without the work). Drop the start call too: it reads "commit". Drop the commit stage's and the run-end calls as well:
#        nothing is restored and e2e stash, edit and branch fail.
#   WRb. base_guard.ts recoverRunWork: drop the `base.stashes.has` line; the unit's preexisting case applies and drops the user's entry.
#   WRc. base_guard.ts recoverRunWork: drop the stashMadeOn test; the unit's foreign case applies and drops an entry made on another branch.
#   WRd. base_guard.ts restoreStash: drop the dirty-file check; the unit's conflict case and e2e edit lose the kept line (git refuses or merges).
#   WRe. base_guard.ts restoreStash: drop the head !== base check; the unit's moved case applies onto a moved checkout.
#   WRf. base_guard.ts baselineOf: accept a missing record as an empty start list; the unit's norecord case applies and drops.
#   WRg. base_guard.ts returnToRunBranch: drop the `own` (made during the run) test; the unit's oldcommits case fast-forwards the run branch onto the user's commits.
#   WRh. seal.ts commit stage: drop moveBranch; e2e branch leaves the run branch at the base (nothing delivered on it).
#   WRi. engine10/session.ts writerDenyList: return the stage list only; the deny-rule checks fail.
#   WRl. seal.ts: drop capLateRecovery from the verdict chain; late reads VERIFIED on a file no check saw.
#   WRm. base_guard.ts unverifiedRecovered: return [] (every restored file counts as checked); late reads VERIFIED and loses its receipt line.
#   WRj. base_guard.ts restoreStash: drop the entry without the verify (`git diff --quiet <stash>`) step, with the apply made to fail silently; the unit's verify case loses the entry.
unit_work_recovery() {
    local R OUT RC U USER_STASH f run
    wr_run() { # wr_run <name> <env...> -> R, OUT, RC, run (run dir); the repo carries one stash of the user's own, made before the run
        local name="$1"; shift
        R="$T/repo-wr-$name"
        new_repo "$R"
        printf '// my own unfinished note\n' >> "$R/calc.ts"
        git -C "$R" stash push -q -m "the user's own stash"
        USER_STASH="$(git -C "$R" rev-parse 'stash@{0}')"
        OUT="$(cd "$R" && env E2E_STUB_MODE=wrong E2E_STUB_FIX=fixit E2E_STUB_STASH=fix E2E_STUB_STASH_MARK="$T/wr-$name.mark" E2E_STUB_ARGV_LOG="$T/wr-$name.argv" "$@" ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null 2>&1)"; RC=$?
        run="$(ls -d "$R"/.loki/runs/e10-* 2>/dev/null | head -1)"
    }
    wr_facts() { # -> "<verdict> <work.recovered events> <files> <when> <receipt recovered lines> <receipt kept lines> <kept names apply cmd> <start record is the user's stash only>"
        python3 -I - "$run" "$USER_STASH" <<'PY'
import json, os, sys
rd = sys.argv[1]
ev = [json.loads(l) for l in open(os.path.join(rd, "events.jsonl")) if l.strip().startswith("{")]
rec = [e for e in ev if e.get("type") == "work.recovered"]
try: receipt = json.load(open(os.path.join(rd, "receipt.json")))
except Exception: receipt = {}
np = receipt.get("not_proven", [])
led = [json.loads(l) for l in open(os.path.join(rd, "work-ledger.jsonl"))] if os.path.exists(os.path.join(rd, "work-ledger.jsonl")) else []
kept = [n for n in np if n.startswith("work NOT restored: stash ")]
print(receipt.get("verdict"), len(rec), sum(e["data"].get("files", 0) for e in rec), ",".join(sorted({str(e["data"].get("when", "")).replace(" ", "-") for e in rec})) or "-",
      sum(n.startswith("work recovered: ") for n in np), len(kept), all("restore it with: git stash apply " in n for n in kept) and bool(kept),
      bool(led) and led[0].get("k") == "baseline" and led[0].get("stashes") == [sys.argv[2]])
PY
    }
    wr_branch_has() { git -C "$R" show "loki/$(basename "$run"):calc.ts" 2>/dev/null | grep -q 'return a \* b;'; }
    wr_has_multiply() { git -C "$R" show "loki/$(basename "$run"):calc.ts" 2>/dev/null | grep -q 'export function multiply'; }

    wr_run stash
    f="$(wr_facts)"
    [ "$f" = "VERIFIED 1 1 session-end 1 0 False True" ] && ok "e2e stash: the fix session's stashed edit is restored when the session is stopped (work.recovered counts 1 file, receipt line, start record names only the user's stash)" || { bad "e2e stash facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
    wr_branch_has && ok "e2e stash: the run's branch holds the fixed multiply()" || bad "e2e stash: loki/$(basename "$run") does not hold the fix"
    [ "$(git -C "$R" stash list --format=%H | tr '\n' ' ')" = "$USER_STASH " ] && ok "e2e stash: the stash the user made before the run is the only entry left, same SHA" || bad "e2e stash: stash list is [$(git -C "$R" stash list --format='%H %gs' | tr '\n' ';')], want only $USER_STASH"
    git -C "$R" show "loki/$(basename "$run"):calc.ts" | grep -q 'my own unfinished note' && bad "e2e stash: the user's own stash was applied to the run" || ok "e2e stash: the user's own stash was never applied"
    [ "$(git -C "$R" branch --show-current)" = feature ] && ok "e2e stash: the checkout is back on its start branch" || bad "e2e stash: checkout is on '$(git -C "$R" branch --show-current)'"
    grep -q '^implement.*Bash(git stash:\*)' "$T/wr-stash.argv" && ! grep -q '^plan.*Bash(git stash:\*)' "$T/wr-stash.argv" \
        && ok "e2e stash: writer sessions carry the Bash(git stash:*) deny rule, the plan session does not" || bad "e2e stash: deny rule: implement $(grep '^implement' "$T/wr-stash.argv" | grep -cF 'Bash(git stash:*)'), plan $(grep '^plan' "$T/wr-stash.argv" | grep -cF 'Bash(git stash:*)')"

    wr_run edit E2E_STUB_STASH_THEN=edit
    f="$(wr_facts)"
    case "$f" in *" 0 0 - 0 1 True True") ok "e2e edit: a stash that cannot go back cleanly is kept, and the receipt names it with the restore command (${f%% *})" ;; *) bad "e2e edit facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /' ;; esac
    [ "$(git -C "$R" stash list --format=%H | wc -l | tr -d ' ')" = 2 ] && git -C "$R" stash list --format=%H | grep -qx "$USER_STASH" && ok "e2e edit: both stash entries are still on the stack" || bad "e2e edit: stash list is [$(git -C "$R" stash list --format='%H %gs' | tr '\n' ';')]"
    for b in $(git -C "$R" for-each-ref --format='%(refname:short)' refs/heads/loki/); do git -C "$R" grep -q -e '^<<<<<<<' -e '^>>>>>>>' "$b" -- . 2>/dev/null && bad "e2e edit: a conflict marker was committed on $b"; done
    ok "e2e edit: no conflict marker is committed on any run branch"

    wr_run branch E2E_STUB_STASH_THEN=branch
    f="$(wr_facts)"
    wr_branch_has && ok "e2e branch: the run's branch holds the fix a session committed on a branch of its own (${f%% *})" || { bad "e2e branch: loki/$(basename "$run") does not hold the fix (facts: $f, rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
    [ -n "$(git -C "$R" rev-parse --verify -q stub-side)" ] && git -C "$R" merge-base --is-ancestor stub-side "loki/$(basename "$run")" && ok "e2e branch: the side branch is still there and the run branch contains it" || bad "e2e branch: stub-side is gone or not contained in the run branch"
    python3 -I -c 'import json,sys; np=json.load(open(sys.argv[1])).get("not_proven",[]); sys.exit(0 if any("fast-forwarded" in n and "stub-side" in n for n in np) else 1)' "$run/receipt.json" 2>/dev/null && ok "e2e branch: the receipt says the run branch was fast-forwarded from stub-side" || { bad "e2e branch: the receipt does not name stub-side"; cat "$run/work-ledger.jsonl" 2>&1 | sed 's/^/    | ledger: /'; python3 -I -c 'import json,sys; [print("    | np: " + n) for n in json.load(open(sys.argv[1])).get("not_proven",[])]' "$run/receipt.json" 2>&1; }
    [ "$(git -C "$R" branch --show-current)" = feature ] && ok "e2e branch: the checkout is back on its start branch" || bad "e2e branch: checkout is on '$(git -C "$R" branch --show-current)'"

    wr_run killed E2E_STUB_STASH_THEN=killworker
    wr_branch_has && ok "e2e killed: the engine worker died with the fix in a stash (no session-end handler ran); the run-end commit on the run's branch holds the fix" || { bad "e2e killed: loki/$(basename "$run") does not hold the fix (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; cat "$T/wr-killed.mark.err" 2>/dev/null | sed 's/^/    | stub: /'; }
    grep -q '"k":"recovered".*"where":"run-end"' "$run/work-ledger.jsonl" 2>/dev/null && ok "e2e killed: the run's record says the stash was restored at the end of the run" || bad "e2e killed: no run-end recovery in $(cat "$run/work-ledger.jsonl" 2>&1 | tr '\n' ' ')"
    [ "$(git -C "$R" stash list --format=%H | tr '\n' ' ')" = "$USER_STASH " ] && [ "$(git -C "$R" branch --show-current)" = feature ] && ok "e2e killed: only the user's own stash is left and the checkout is back on its start branch" || bad "e2e killed: stash list [$(git -C "$R" stash list --format='%H %gs' | tr '\n' ';')], branch $(git -C "$R" branch --show-current)"

    # LATE-RECOVERY: work restored after the last check ran is never sealed VERIFIED. The implement session writes multiply() and a second file, sets only the
    # second file aside and ends normally. With the session-end restore off (LOKI_E10_SESSION_RECOVERY=0) verify passes on the tree without that file and the
    # commit stage restores it: delivered, label held at NOT PROVEN, the receipt names the file. With the default (restored when the session ends, before verify)
    # the same run is VERIFIED: verify ran on the restored tree.
    wr_late() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); np=r.get("not_proven",[]); print(r.get("verdict"), sum("no check saw extra.ts; the label is held at NOT PROVEN" in n for n in np), sum(n.startswith("work recovered: ") and n.endswith("(disclosed, does not cap)") for n in np))' "$run/receipt.json" 2>&1; }
    wr_run late E2E_STUB_MODE=done E2E_STUB_FIX= E2E_STUB_STASH=implement E2E_STUB_STASH_THEN=partial LOKI_E10_SESSION_RECOVERY=0
    f="$(wr_late)"
    [ "$f" = "NOT_PROVEN 1 0" ] && ok "late: a file restored at the commit stage, after verify passed without it, is delivered with the label held at NOT PROVEN and named on the receipt" || { bad "late facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; cat "$T/wr-late.mark.err" 2>/dev/null | sed 's/^/    | stub: /'; }
    git -C "$R" show "loki/$(basename "$run"):extra.ts" >/dev/null 2>&1 && wr_has_multiply && ok "late: the restored file and the change are both on the run's branch" || bad "late: loki/$(basename "$run") lacks extra.ts or multiply()"
    wr_run early E2E_STUB_MODE=done E2E_STUB_FIX= E2E_STUB_STASH=implement E2E_STUB_STASH_THEN=partial
    f="$(wr_late)"
    [ "$f" = "VERIFIED 0 1" ] && git -C "$R" show "loki/$(basename "$run"):extra.ts" >/dev/null 2>&1 && ok "early: the same file restored when the session ends is seen by verify: VERIFIED, disclosed, no cap" || { bad "early facts: $f (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

    cat > "$T/wr-unit.ts" <<'TS'
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [src, fixture, root] = process.argv.slice(2) as [string, string, string];
const bg = await import(join(src, "util/base_guard.ts")), se = await import(join(src, "engine10/session.ts"));
const BR = "loki/e10-wr", ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const g = (dir: string, ...a: string[]): string => execFileSync("git", a, { cwd: dir, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gd = (dir: string, date: string, ...a: string[]): string => execFileSync("git", a, { cwd: dir, env: { ...ENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function repo(name: string): { dir: string; runDir: string } {
  const dir = join(root, name); execFileSync("cp", ["-R", fixture, dir]);
  g(dir, "init", "-q", "-b", "main"); g(dir, "config", "user.name", "wr"); g(dir, "config", "user.email", "wr@example.invalid");
  g(dir, "add", "calc.ts", "calc.test.ts", "bunfig.toml"); g(dir, "commit", "-q", "-m", "base"); g(dir, "checkout", "-q", "-b", "feature");
  const runDir = join(dir, ".loki", "runs", "e10-wr"); mkdirSync(runDir, { recursive: true });
  appendFileSync(join(dir, ".git", "info", "exclude"), ".loki/\n"); // as intake does: Loki's own state is never untracked work
  return { dir, runDir };
}
const start = (r: { dir: string; runDir: string }): void => { g(r.dir, "checkout", "-q", "-b", BR); bg.recordStashBaseline(r.dir, r.runDir); };
const stashes = (dir: string): string[] => g(dir, "stash", "list", "--format=%H").split("\n").filter(Boolean);
const calc = (dir: string): string => readFileSync(join(dir, "calc.ts"), "utf8");
const rec = (r: { dir: string; runDir: string }, extra: Record<string, unknown> = {}) => bg.recoverRunWork({ repoDir: r.dir, runDir: r.runDir, branch: BR, stage: "fix", where: "session", ...extra });
const out: Record<string, string> = {};
const yn = (...b: boolean[]): string => b.map((x) => (x ? "y" : "n")).join("");

{ // ok: tracked edit and an untracked file, stashed with -u on the run branch during the run, beside the user's earlier stash
  const r = repo("ok"); appendFileSync(join(r.dir, "calc.ts"), "// the user's note\n"); g(r.dir, "stash", "push", "-q", "-m", "mine"); const user = stashes(r.dir)[0]!;
  start(r); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); writeFileSync(join(r.dir, "new.ts"), "export const n = 2;\n"); g(r.dir, "stash", "push", "-q", "-u");
  const x = rec(r), notes = bg.workRecoveryNotes(r.runDir, r.dir);
  out.ok = yn(x.recovered.length === 1 && x.recovered[0].files === 2, x.kept.length === 0 && x.foreign.length === 0, calc(r.dir).includes("export const fixed = 1;") && !calc(r.dir).includes("the user's note"), existsSync(join(r.dir, "new.ts")),
    JSON.stringify(stashes(r.dir)) === JSON.stringify([user]), notes.length === 1 && notes[0].startsWith("work recovered: 2 file(s) a fix session had set aside") && notes[0].endsWith("(disclosed, does not cap)"), rec(r).recovered.length === 0);
  // LATE-RECOVERY: a restored file counts as checked only when the last verify hashed it with the bytes it has now
  const cr = await import(join(src, "util/check_result.ts")), both = ["calc.ts", "new.ts"], seen = cr.fileHashes(r.dir, both);
  const u = (v: unknown) => JSON.stringify(bg.unverifiedRecovered(r.runDir, r.dir, v));
  const late = bg.workRecoveryNotes(r.runDir, r.dir, ["new.ts"]);
  out.late = yn(u({ file_hashes: seen }) === "[]", u({ file_hashes: { "calc.ts": seen["calc.ts"] } }) === '["new.ts"]', u({ file_hashes: { ...seen, "new.ts": "0".repeat(64) } }) === '["new.ts"]', u(undefined) === JSON.stringify(both), u({ checks: [] }) === JSON.stringify(both),
    late.length === 1 && late[0].includes("no check saw new.ts; the label is held at NOT PROVEN"), bg.capLateRecovery("VERIFIED", ["new.ts"]) === "NOT_PROVEN" && bg.capLateRecovery("ALREADY_SATISFIED", ["x"]) === "NOT_PROVEN" && bg.capLateRecovery("VERIFIED", []) === "VERIFIED" && bg.capLateRecovery("FAILED", ["x"]) === "FAILED" && bg.capLateRecovery("NOT_PROVEN", ["x"]) === "NOT_PROVEN");
}
{ // preexisting: an entry made on the run branch that is in the start record (a resumed run) is never read
  const r = repo("pre"); g(r.dir, "checkout", "-q", "-b", BR); appendFileSync(join(r.dir, "calc.ts"), "// before the record\n"); g(r.dir, "stash", "push", "-q"); const pre = stashes(r.dir);
  bg.recordStashBaseline(r.dir, r.runDir); const before = calc(r.dir), x = rec(r);
  out.preexisting = yn(x.recovered.length === 0 && x.kept.length === 0 && x.foreign.length === 0, JSON.stringify(stashes(r.dir)) === JSON.stringify(pre), calc(r.dir) === before, bg.workRecoveryNotes(r.runDir, r.dir).length === 0);
}
{ // foreign: made during the run, but on another branch (the stash stack is shared by every worktree): left, and disclosed with its ref
  const r = repo("foreign"); start(r); g(r.dir, "checkout", "-q", "feature"); appendFileSync(join(r.dir, "calc.ts"), "// someone else's\n"); g(r.dir, "stash", "push", "-q"); g(r.dir, "checkout", "-q", BR);
  const sha = stashes(r.dir)[0]!, before = calc(r.dir), x = rec(r), notes = bg.workRecoveryNotes(r.runDir, r.dir);
  out.foreign = yn(x.recovered.length === 0 && x.foreign.length === 1, stashes(r.dir)[0] === sha, calc(r.dir) === before, notes.length === 1 && notes[0].includes("left untouched") && notes[0].includes(`git stash apply ${sha}`));
}
{ // conflict: the stashed file has another change in the tree: kept, named, the tree byte-identical, nothing unmerged
  const r = repo("conflict"); start(r); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "stash", "push", "-q"); appendFileSync(join(r.dir, "calc.ts"), "// written after the stash\n");
  const sha = stashes(r.dir)[0]!, before = calc(r.dir), x = rec(r), again = rec(r), notes = bg.workRecoveryNotes(r.runDir, r.dir);
  out.conflict = yn(x.recovered.length === 0 && x.kept.length === 1 && x.kept[0].reason.includes("other changes to the same file"), stashes(r.dir)[0] === sha && stashes(r.dir).length === 1, calc(r.dir) === before && !before.includes("<<<<<<<"), g(r.dir, "ls-files", "-u") === "",
    again.kept.length === 1 && notes.length === 1 && notes[0].startsWith(`work NOT restored: stash ${sha.slice(0, 12)}`) && notes[0].includes(`restore it with: git stash apply ${sha}`));
}
{ // moved: HEAD is no longer the commit the stash was made on (a three-way merge could conflict): kept
  const r = repo("moved"); start(r); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "stash", "push", "-q"); writeFileSync(join(r.dir, "other.ts"), "export const o = 1;\n"); g(r.dir, "add", "other.ts"); g(r.dir, "commit", "-q", "-m", "moved on");
  const sha = stashes(r.dir)[0]!, before = calc(r.dir), x = rec(r);
  out.moved = yn(x.recovered.length === 0 && x.kept.length === 1 && x.kept[0].reason.includes("the checkout moved"), stashes(r.dir)[0] === sha, calc(r.dir) === before);
}
for (const kind of ["norecord", "badrecord"]) { // no start record, or one that cannot be read: nothing is the run's for sure, so nothing is touched
  const r = repo(kind); g(r.dir, "checkout", "-q", "-b", BR); if (kind === "badrecord") writeFileSync(bg.workLedgerPath(r.runDir), "{not json\n");
  appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "stash", "push", "-q");
  const sha = stashes(r.dir)[0]!, before = calc(r.dir), x = rec(r, { moveBranch: true });
  out[kind] = yn(x.recovered.length === 0 && x.kept.length === 0 && x.foreign.length === 0, stashes(r.dir)[0] === sha, calc(r.dir) === before, bg.workRecoveryNotes(r.runDir, r.dir).length === 0);
}
{ // same commit on another branch, edit uncommitted: HEAD is re-pointed, the edit and the side branch stay
  const r = repo("same"); start(r); g(r.dir, "checkout", "-q", "-b", "side"); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n");
  const x = rec(r, { where: "commit", moveBranch: true });
  out.same = yn(g(r.dir, "branch", "--show-current") === BR, calc(r.dir).includes("export const fixed = 1;"), g(r.dir, "rev-parse", "side") === g(r.dir, "rev-parse", BR), typeof x.moved === "string" && x.moved.includes("put it back on " + BR));
}
{ // commits made during the run on a side branch (and one on a detached HEAD): the run branch is fast-forwarded, the side branch is not moved
  const r = repo("ff"); start(r); g(r.dir, "checkout", "-q", "-b", "side"); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "commit", "-q", "-am", "session commit"); const side = g(r.dir, "rev-parse", "side");
  const x = rec(r, { where: "commit", moveBranch: true }), d = repo("ffdet"); start(d); g(d.dir, "checkout", "-q", "--detach"); appendFileSync(join(d.dir, "calc.ts"), "export const fixed = 1;\n"); g(d.dir, "commit", "-q", "-am", "detached commit"); const dh = g(d.dir, "rev-parse", "HEAD");
  const y = rec(d, { where: "commit", moveBranch: true });
  out.ff = yn(g(r.dir, "branch", "--show-current") === BR && g(r.dir, "rev-parse", BR) === side, g(r.dir, "rev-parse", "side") === side, typeof x.moved === "string" && x.moved.includes("fast-forwarded") && bg.workRecoveryNotes(r.runDir, r.dir).some((n: string) => n.includes("fast-forwarded")),
    g(d.dir, "branch", "--show-current") === BR && g(d.dir, "rev-parse", BR) === dh && String(y.moved).includes("detached HEAD"));
}
{ // commits older than the run on the branch a session switched to (the user's own work): never pulled into the run branch; disclosed with the ref
  const r = repo("old"); g(r.dir, "checkout", "-q", "-b", "userwork"); appendFileSync(join(r.dir, "calc.ts"), "// the user's own commit\n"); gd(r.dir, "2001-01-01T00:00:00Z", "commit", "-q", "-am", "user work"); g(r.dir, "checkout", "-q", "feature");
  start(r); const tip = g(r.dir, "rev-parse", BR); g(r.dir, "checkout", "-q", "userwork"); const x = rec(r, { where: "commit", moveBranch: true });
  out.oldcommits = yn(g(r.dir, "rev-parse", BR) === tip, g(r.dir, "branch", "--show-current") === "userwork", typeof x.moved === "string" && x.moved.includes("left untouched") && x.moved.includes("userwork"));
}
{ // the entry is dropped only after the restored files are compared with the stash: a clean filter that rewrites the file on the way in makes them differ
  const r = repo("verify"); start(r); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "stash", "push", "-q"); const sha = stashes(r.dir)[0]!;
  writeFileSync(join(r.dir, ".git", "info", "attributes"), "calc.ts filter=wr\n"); g(r.dir, "config", "filter.wr.smudge", "sed s/fixed/broken/"); g(r.dir, "config", "filter.wr.clean", "cat");
  const x = rec(r);
  out.verify = yn(x.recovered.length === 0 && x.kept.length === 1, stashes(r.dir)[0] === sha);
  out.verify_reason = x.kept[0]?.reason ?? "";
}
{ // a paused or cancelled run (no commit stage, no receipt): the run-end WIP commit holds work left in a stash, and work a session committed on a side branch
  const cf = await import(join(src, "e10ext/commit_filter.ts"));
  const r = repo("wip"); const base = g(r.dir, "rev-parse", "HEAD"); start(r); appendFileSync(join(r.dir, "calc.ts"), "export const fixed = 1;\n"); g(r.dir, "stash", "push", "-q");
  const did = cf.commitUnsealedWork(true, r.dir, ENV, "e10-wr", { base_sha: base });
  const s = repo("wipside"); const sbase = g(s.dir, "rev-parse", "HEAD"); start(s); g(s.dir, "checkout", "-q", "-b", "side"); appendFileSync(join(s.dir, "calc.ts"), "export const fixed = 1;\n"); g(s.dir, "commit", "-q", "-am", "session commit"); appendFileSync(join(s.dir, "calc.ts"), "export const more = 2;\n");
  const did2 = cf.commitUnsealedWork(true, s.dir, ENV, "e10-wr", { base_sha: sbase });
  out.wip = yn(did === true, g(r.dir, "show", `${BR}:calc.ts`).includes("export const fixed = 1;"), stashes(r.dir).length === 0, g(r.dir, "status", "--porcelain", "--untracked-files=no") === "",
    did2 === true && g(s.dir, "branch", "--show-current") === BR, g(s.dir, "show", `${BR}:calc.ts`).includes("export const fixed = 1;") && g(s.dir, "show", `${BR}:calc.ts`).includes("export const more = 2;"));
}
out.deny = yn(se.writerDenyList("implement", undefined) === "Bash(git stash:*)", se.writerDenyList("fix", "Edit,Write") === "Edit,Write,Bash(git stash:*)", se.writerDenyList("prove", "Bash(git stash:*)") === "Bash(git stash:*)", se.writerDenyList("plan", undefined) === "", se.writerDenyList("wall", "Edit") === "Edit");
out.made_on = yn(bg.stashMadeOn("WIP on loki/e10-wr: abc1234 base", BR), bg.stashMadeOn("On loki/e10-wr: custom message", BR), !bg.stashMadeOn("WIP on loki/e10-wr2: abc base", BR), !bg.stashMadeOn("WIP on feature: abc mentions loki/e10-wr: x", BR), !bg.stashMadeOn("WIP on (no branch): abc base", BR));
for (const [k, v] of Object.entries(out)) console.log(`${k}=${v}`);
TS
    U="$(cd "$ROOT/loki-ts" && bun "$T/wr-unit.ts" "$ROOT/loki-ts/src" "$FIX/repo" "$T" 2>&1)"
    has "unit ok: a stash made on the run branch during the run is applied, verified and dropped (tracked and untracked), the user's earlier entry untouched, one receipt line, a second pass does nothing" "$U" "ok=yyyyyyy"
    has "unit late: a restored file is checked only when the last verify hashed the bytes it has now; otherwise VERIFIED and ALREADY_SATISFIED are held at NOT PROVEN and the receipt names the file" "$U" "late=yyyyyyy"
    has "unit preexisting: an entry in the start record is never applied or dropped, even on the run branch" "$U" "preexisting=yyyy"
    has "unit foreign: an entry made during the run on another branch is left and disclosed with its ref" "$U" "foreign=yyyy"
    has "unit conflict: a stash whose file has another change is kept and named, the tree byte-identical, nothing unmerged" "$U" "conflict=yyyyy"
    has "unit moved: a stash whose base is no longer HEAD is kept" "$U" "moved=yyy"
    has "unit norecord: with no start record nothing is touched" "$U" "norecord=yyyy"
    has "unit badrecord: with an unreadable start record nothing is touched" "$U" "badrecord=yyyy"
    has "unit same: a checkout left on another branch at the same commit is re-pointed to the run branch, edit kept" "$U" "same=yyyy"
    has "unit ff: commits a session made on a side branch or a detached HEAD are fast-forwarded into the run branch; the side branch is not moved" "$U" "ff=yyyy"
    has "unit oldcommits: commits older than the run are never pulled into the run branch; disclosed with the ref" "$U" "oldcommits=yyy"
    has "unit verify: an entry whose restored files do not match the stash is kept, not dropped" "$U" "verify=yy"
    has "unit wip: a paused or cancelled run's WIP commit holds work left in a stash and work a session committed on a side branch" "$U" "wip=yyyyyy"
    has "unit deny: implement, fix and prove sessions get Bash(git stash:*) on top of the stage's own deny list; plan and wall do not" "$U" "deny=yyyyy"
    has "unit made_on: only the reflog line of the run branch itself counts" "$U" "made_on=yyyyy"
    if grep -Eq '^[a-z_]+=[yn]*n[yn]*$' <<< "$U" || ! grep -q '^made_on=' <<< "$U"; then printf '%s\n' "$U" | sed 's/^/    | /'; fi
}
# ---- WORK-RECOVERY end ------------------------------------------------------------------------------------------------------------------------------

# ---- 11: CRASH-RESUME begin (#353): work a killed run had written is the run's change when it goes on ---------------------------------------------
# A real run on the stub is killed with its worker (SIGKILL to both process groups, the reboot shape: no handler runs) inside its implement session, then
# the same goal is started again. Asserts:
#   wrote:   the session had written mult.ts (untracked). The second start goes on with the same run, its session says the work is already there, and the
#            run ends VERIFIED with mult.ts in the committed change (receipt base to head), receipt.resumed true; never ALREADY_SATISFIED.
#   there:   the base already has mult.ts and the killed session wrote nothing: ALREADY_SATISFIED, with a person's own untracked file in the folder.
#   theirs:  the base has no mult.ts; a person has one of their own, uncommitted. "It is already there" is then not true of the base: never ALREADY_SATISFIED,
#            and their file stays theirs.
#   edited:  while the run was stopped a person changed calc.ts and added helper.ts and person.md: none is in the change, all stay as they were, the receipt
#            names them and the label is held for the two the checks ran with.
# Planted defects (each reverted afterwards):
#   CR1. implement.ts: drop `&& treeIsEmpty(ctx)` from the already_done branch: wrote is not VERIFIED.
#   CR2. implement.ts treeIsEmpty: drop theirs.has(f): there reads FAILED.
#   CR3. e10ext/preexisting_dirty.ts withStoppedEdits: return intake: edited has calc.ts and person.md in the change.
#   Written at review with the legs they belong to, not run yet (suites were deferred to after the merge); expected:
#   CR4. implement.ts treeIsEmpty: drop `.filter(wordsOnly)`: theirs reads ALREADY_SATISFIED.
#   CR5. e10ext/preexisting_dirty.ts stoppedEditNotes: hold tracked paths only: edited does not hold the label for helper.ts.
unit_crash_resume() {
    local CB="$T/crash-bin" R OUT RC run f
    mkdir -p "$CB"
    cat > "$CB/claude" <<'EOS'
#!/usr/bin/env bash
case "${1:-}" in --help | --version | auth) exec "$CR_STUB" "$@" ;; esac
[ "${LOKI_E10_STAGE:-}" = implement ] || exec "$CR_STUB" "$@"
if [ ! -f "$CR_MARK" ]; then
    [ -n "${CR_NOWRITE:-}" ] || printf 'export function multiply(a: number, b: number): number {\n  return a * b;\n}\n' > mult.ts
    : > "$CR_MARK"
    sup="$(python3 -I -c 'import glob, json; print(json.load(open(sorted(glob.glob(".loki/runs/e10-*/run.pid"))[-1]))["pid"])')"
    worker="$PPID"
    while [ "$worker" -gt 1 ]; do up="$(ps -o ppid= -p "$worker" | tr -d ' ')"; [ "$up" = "$sup" ] && break; worker="$up"; done
    kill -9 -- "-$(ps -o pgid= -p "$worker" | tr -d ' ')" "-$(ps -o pgid= -p "$sup" | tr -d ' ')" 2>/dev/null
    exit 1
fi
if [ -n "${LOKI_SCRATCH:-}" ] && [ ! -f "$LOKI_SCRATCH/loki-proof.sh" ]; then
    { printf '#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\n'
      printf "loki_cmd 1 \"multiply works\" bun -e 'import(\"./mult.ts\").then((m) => { const g = [m.multiply(2, 3), m.multiply(-2, 3)]; console.log(JSON.stringify(g)); process.exit(JSON.stringify(g) === \"[6,-6]\" ? 0 : 1); }).catch(() => { console.log(\"no mult.ts\"); process.exit(1); })'\n"; } > "$LOKI_SCRATCH/loki-proof.sh"
fi
echo "LOKI_ALREADY_DONE: mult.ts:1 multiply exists"
EOS
    chmod +x "$CB/claude"
    # what a session that knows only the request checks: mult.ts is new, so the stand-in has no file of the repository to look in
    cat > "$CB/prover.sh" <<'EOS'
#!/bin/bash
. "$LOKI_SCRATCH/loki-check.sh"
loki_cmd 1 "mult.ts exports multiply" bun -e 'const m = await import("./mult.ts").catch(() => null); const got = m && typeof m.multiply === "function" ? [m.multiply(4, 5), m.multiply(-3, 7), m.multiply(9, 0)] : "no multiply in mult.ts"; console.log("multiply gives " + JSON.stringify(got)); process.exit(JSON.stringify(got) === "[20,-21,0]" ? 0 : 1);'
EOS
    cr_start() { # cr_start <name> [env...]: one start in a process group of its own, so the kill inside it reaches nothing else
        local name="$1"; shift
        OUT="$(cd "$R" && env CR_STUB="$FIX/bin/claude" CR_MARK="$T/crash-$name.mark" LOKI_CLAUDE_CLI="$CB/claude" PATH="$CB:$PATH" E2E_STUB_PROVER_FILE="$CB/prover.sh" "$@" python3 -I -c 'import os, sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' \
            bash "$ROOT/bin/loki" start "Add mult.ts exporting multiply(a, b)" --no-pr </dev/null 2>&1)"; RC=$?
    }
    cr_repo() { # cr_repo <name>: the fixture repo with a test that exercises mult.ts once it is there, and a person's own untracked file
        R="$T/repo-crash-$1"
        new_repo "$R"
        printf 'import { expect, test } from "bun:test";\n\ntest("mult", async () => {\n  const m = await import("./mult").catch(() => null);\n  if (m) expect(m.multiply(3, 4)).toBe(12);\n});\n' > "$R/mult.test.ts"
        [ "$1" = there ] && printf 'export function multiply(a: number, b: number): number {\n  return a * b;\n}\n' > "$R/mult.ts"
        git -C "$R" add mult*.ts && git -C "$R" commit -q -m "a test of mult.ts"
        echo mine > "$R/mynote.txt"
    }
    cr_facts() { # -> "<runs> <verdict> <resumed> <files in the change, comma separated>"
        python3 -I - "$R" <<'PY'
import glob, json, subprocess, sys
runs = glob.glob(sys.argv[1] + "/.loki/runs/e10-*")
r = json.load(open(runs[-1] + "/receipt.json"))
events = [json.loads(line) for line in open(runs[-1] + "/events.jsonl") if line.strip()]
if r["resumed"]:
    resume = next(e for e in events if e["type"] == "run.resumed")
    prior = resume["data"]["previous_stop"]
    assert prior["trigger"] == "missing_completion" and prior["last_stage"] and prior["last_seq"] < resume["seq"]
files = subprocess.run(["git", "-C", sys.argv[1], "diff", "--name-only", r["base_sha"], r["head_sha"]], capture_output=True, text=True).stdout.split()
print(len(runs), r["verdict"], str(r["resumed"]).lower(), ",".join(files) or "none")
PY
    }
    cr_repo wrote
    cr_start wrote; local rc1=$RC left; left="$(git -C "$R" status --porcelain | tr '\n' ' ')"
    cr_start wrote; f="$(cr_facts 2>&1)"
    [ "$rc1" = 137 ] && [ "$left" = "?? mult.ts ?? mynote.txt " ] && [ "$f" = "1 VERIFIED true mult.ts" ] && ok "crash wrote: a run killed with its worker goes on as the same run, and the untracked file it had written is its change: VERIFIED with mult.ts, never already satisfied" \
        || { bad "crash wrote: first rc $rc1, left [$left], then [$f] (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

    cr_repo there
    cr_start there CR_NOWRITE=1; rc1=$RC
    cr_start there CR_NOWRITE=1; f="$(cr_facts 2>&1)"
    [ "$rc1" = 137 ] && [ "$f" = "1 ALREADY_SATISFIED true none" ] && [ "$(cat "$R/mynote.txt")" = mine ] && ok "crash there: a killed run on a base that already meets the task still ends ALREADY_SATISFIED, with a person's own file in the folder" \
        || { bad "crash there: first rc $rc1, then [$f] (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

    cr_repo theirs
    printf 'export function multiply(a: number, b: number): number {\n  return a * b;\n}\n' > "$R/mult.ts"; : > "$T/crash-theirs.mark"
    cr_start theirs; f="$(cr_facts 2>&1)"
    case "$f" in "1 "*" false none") ;; *) f="ALREADY_SATISFIED? $f" ;; esac
    case "$f" in *ALREADY_SATISFIED* | *VERIFIED*) bad "crash theirs: [$f] (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /' ;;
        *) git -C "$R" status --porcelain | grep -q '^?? mult.ts$' && ok "crash theirs: work that is there only in a person's own uncommitted file is never called already satisfied, and the file stays theirs" || bad "crash theirs: their file is not as it was: $(git -C "$R" status --porcelain | tr '\n' ' ')" ;; esac

    cr_repo edited
    cr_start edited; rc1=$RC
    sleep 17 # past the run's last sign of life and one beat (util/run_pid.ts ALIVE_BEAT_MS)
    printf '// a person wrote this\n' >> "$R/calc.ts"; echo hello > "$R/person.md"; echo 'export const helper = 1;' > "$R/helper.ts"
    cr_start edited; f="$(cr_facts 2>&1)"; run="$(ls -d "$R"/.loki/runs/e10-*)"
    [ "$rc1" = 137 ] && [ "$f" = "1 NOT_PROVEN true mult.ts" ] && grep -q 'a person wrote this' "$R/calc.ts" && [ "$(cat "$R/person.md")" = hello ] \
        && [ -f "$R/helper.ts" ] && grep -q 'calc.ts, helper.ts changed in this folder while the run was stopped; not taken in' "$run/receipt.json" && grep -q 'person.md was added or edited in this folder while the run was stopped' "$run/receipt.json" \
        && ok "crash edited: what a person changed or added while the run was stopped is not in its change, stays as it was and is named on the receipt" \
        || { bad "crash edited: first rc $rc1, then [$f] (rc $RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
}
# ---- CRASH-RESUME end ----

# ---- dispatch: the longest units first so the slowest one starts at once ----------------------------------------
RV_LIST=""
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then RV_VERSIONS="2.1.9 5.1.0"; fi
for ver in ${RV_VERSIONS:-2.1.9 5.1.0}; do
    ( rv_install "$ver" ) &
done
wait
for ver in ${RV_VERSIONS:-2.1.9 5.1.0}; do
    if [ -x "$RVROOT/$ver/global/bin/vitest" ]; then
        RV_LIST="$RV_LIST $ver"
        continue
    fi
    reason="npm could not prepare the exact version"
    if [ -n "${RV_PREINSTALLED_ROOT:-}" ]; then
        reason="could not stage exact preinstalled tree at ${RV_PREINSTALLED_ROOT%/}/$ver/node_modules"
    fi
    if [ "${LOKI_STACKS_REQUIRE:-0}" = 1 ]; then
        bad "real vitest $ver: $reason (LOKI_STACKS_REQUIRE=1)"
    else
        printf '  SKIP: real vitest %s: %s\n' "$ver" "$reason"
    fi
done
# ---- MW (Builder 2, plan 2026-12-09 section 5): managed worktree cleanup, on real git with a local bare origin (tests/min/fixtures/managed-worktrees.ts) ----
# Legs: mirror.git is bare with the heads-to-remotes refspec and no userinfo; a pushed, clean run with a pull request is removed (excluded .loki/ and
# ignored node_modules/ present), git stops listing it, the local branch stays; the cleanup refuses, keeps and names the reason for: a worktree outside
# <record>/worktrees, a user checkout (as the worktree and as the base), a symlink, a folder git does not list, no pull request, a branch not on origin,
# a worktree ahead of origin's copy, a dirty tracked file, an untracked file; a FAILED run keeps its worktree with one end line (kept, no_pr) and a copy
# in <record>/runs; a pushed run with a pull request is removed and its end line says so; the issue records read failed and pr_open; a live deep
# verify defers to the detached reaper, which waits and then writes the end line; the reaper refuses a record outside ~/.loki/repos; no git worktree
# remove ever has --force and no branch is deleted (git argv log); a fetch keeps every local loki/* branch; worktree_prep.py makes ~/.loki/repos 0700
# and takes a bare mirror as its source. Lead rulings 2026-12-10: a continued draft is checked against the draft branch it pushed (continue.json), an
# unreadable one is kept (branch_unknown); an ALREADY_SATISFIED run at exactly its base with a clean tree is removed, one with a commit is kept.
# Ruling 6: with <record>/runs unwritable the pushed, the satisfied and the reaper's runs keep their worktree and run dir (copy_failed), end line written.
# Rulings 7, 10, 12: another repository's clean worktree survives the never-started exception and the reaper argv (not_managed); a partial copy keeps
# the worktree (copy_failed); a live deep verify whose reaper cannot start keeps it (verify_running).
unit_managed() {
    local D="$T/mw" real_git
    real_git="$(command -v git)"; mkdir -p "$D/shim" "$D/home"
    cat > "$D/shim/git" <<SH
#!/bin/sh
printf '%s\n' "\$*" >> "$D/git.log"
exec "$real_git" "\$@"
SH
    chmod +x "$D/shim/git"
    git config --file "$D/gitconfig" user.name mw; git config --file "$D/gitconfig" user.email mw@example.invalid
    (cd "$ROOT/loki-ts" && env -u GIT_CONFIG_SYSTEM HOME="$D/home" GIT_CONFIG_GLOBAL="$D/gitconfig" PATH="$D/shim:$PATH" MW_T="$D" MW_SET=cleanup MW_GITLOG="$D/git.log" ROOT="$ROOT" LOKI_RECORD_LOOKUP=0 \
        ${TOM[@]+"${TOM[@]}"} bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/managed-worktrees.ts" 2>&1) > "$D/out"
    grep -E '^  (PASS|FAIL): ' "$D/out"
    grep -qx 'MW-DONE' "$D/out" || { bad "MW: the managed-worktree fixture did not finish"; tail -15 "$D/out" | sed 's/^/    | /'; }
}
# SAME-AS-BASE (machine.ts sameAsBaseRed): sessions go to failures of the change. A Rust suite whose only red repeats its id and its whole text from the base commit (a
# thread number aside) got a fix round and a move to a stronger model, both of which changed nothing. Counted: the fix sessions of a whole run. A stand-in cargo prints
# the format of `cargo test`, so no Rust is needed. The label stays what it was: NOT PROVEN in same and in asked, FAILED in value.
#   same:   no fix session, no move to another model.      asked:  the request names the failing test: the round runs as before.
#   value:  another value than on base: the round runs.    notext: the failure's text cannot be read, so nothing was compared: the round runs.
# Plants: machine.ts sameAsBaseRed: `return false` first (same); drop the last return's id test (asked); repo_profile.ts nothingNew: never set `same = false` (the vitest-clock cell reads `R=`).
unit_basered() {
    local c d ev n task
    for c in same asked value notext; do
        d="$T/basered-$c"; mkdir -p "$d/src" "$d/tests" "$T/basered-bin-$c"
        printf '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n' > "$d/Cargo.toml"; printf 'target\n' > "$d/.gitignore"
        printf 'pub fn add(a: i64, b: i64) -> i64 {\n    a + b\n}\n// LOKI_STUB_INSERT\n' > "$d/src/lib.rs"
        printf '#[test]\nfn reads_the_old_table() {\n    assert_eq!(std::fs::read_dir("table").map(|d| d.count()).unwrap_or(2), 1);\n}\n' > "$d/tests/old.rs"
        cat > "$T/basered-bin-$c/cargo" <<SH
#!/bin/bash
[ "\$1" = test ] || { echo "cargo 1.99.1"; exit 0; }
left=2; [ $c = value ] && grep -q 'fn sub' src/lib.rs && left=7
head="---- reads_the_old_table stdout ----"; [ $c = notext ] && head=""
printf '     Running tests/old.rs (target/debug/deps/old-2e)\n' >&2
printf '\nrunning 2 tests\ntest adds ... ok\ntest reads_the_old_table ... FAILED\n\nfailures:\n\n%s\n\nthread '"'reads_the_old_table'"' (%s) panicked at tests/old.rs:3:5:\nassertion \`left == right\` failed\n  left: %s\n right: 1\n\n\nfailures:\n    reads_the_old_table\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n' "\$head" "\$\$" "\$left"
printf 'error: test failed, to rerun pass \`--test old\`\n' >&2; exit 101
SH
        chmod +x "$T/basered-bin-$c/cargo"
        git -C "$d" init -q -b main && git -C "$d" config user.name rs && git -C "$d" config user.email rs@example.invalid && git -C "$d" add -A . && git -C "$d" commit -q -m base
        task="add sub(a, b) next to add in src/lib.rs"; [ "$c" = asked ] && task="$task and make reads_the_old_table hold"
        (cd "$d" && env LOKI_SESSION_MODEL=sonnet LOKI_E10_ONE_ROAD=0 PATH="$T/basered-bin-$c:$PATH" E2E_STUB_MODE=stack E2E_STUB_TARGET=src/lib.rs E2E_STUB_SNIPPET='pub fn sub(a: i64, b: i64) -> i64 { a - b }' \
            LOKI_RISK_TIER=medium LOKI_E10_NO_FETCH=1 ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$task" --no-pr </dev/null) > "$d.out" 2>&1
        ev="$(ls "$d"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
        n="$([ -n "$ev" ] && python3 -I - "$ev" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
v = next((e["data"] for e in ev if e["type"] == "stage.completed" and e["stage"] == "verify"), {})
print("red=%s sessions=%d moved=%d %s" % (",".join(v.get("blocking_checks", [])), sum(1 for e in ev if e["type"] == "session.started" and e.get("stage") == "fix"), sum(1 for e in ev if e["type"] == "route.escalated"), next((e["data"].get("verdict") for e in ev if e["type"] == "run.completed"), None)))
PY
)"
        case "$c:$n" in
            "same:red=full suite: cargo sessions=0 moved=0 NOT_PROVEN") ok "base red $c: a suite red with the same test and the same text as before the change gets no fix session and no stronger model; still NOT PROVEN" ;;
            "asked:red=full suite: cargo sessions="[1-9]*" NOT_PROVEN" | "value:red=full suite: cargo sessions="[1-9]*" FAILED" | "notext:red=full suite: cargo sessions="[1-9]*) ok "base red $c: the fix round runs as before ($n)" ;;
            *) bad "base red $c: $n"; tail -5 "$d.out" | sed 's/^/    | /' ;;
        esac
    done
}
unit_start basered unit_basered
unit_start managed unit_managed
unit_start monorepo unit_monorepo
unit_start scope unit_scope
unit_start envchg unit_envchg
unit_start carry unit_carry
for c in same one backend changed p8 p8new pathnorm unhandled delpkg delpkg0 fixdel fixdel0 fixstuck; do
    for ver in $RV_LIST; do unit_start "rv-$ver-$c" unit_rv "$ver" "$c"; done
done
unit_start failed unit_failed_and_cancelled
unit_start workrec unit_work_recovery
unit_start crash unit_crash_resume
unit_start usage unit_usage_limit
unit_start detach unit_detach
unit_start goals unit_goals
for k in 0 1 2 3; do unit_start "help$k" unit_help_chunk "$k" 4; done
unit_report
help_bad="$(cat "$T"/help-bad.* 2>/dev/null)"
[ -z "$help_bad" ] && ok "all $count commands with --help (separate and as one argument) started no run" || bad "--help started a run or moved the checkout:$help_bad"
# --- RW-03 CLOSURE ROUNDS: what a round works on, when it stops, when it is kept, what the receipt records -------------------------------------
# Planted defects: ordersOf orders a person's or this machine's hold (1st field above 3) or drops it from waiting (2nd field, last number not 2), or one such hold stops
# the rest (1st field 0); closureMoved accepts the same count (3rd field has true first); closureStop ignores
# the dollar bound (4th field null); CLOSURE_ROUNDS_BUILT false (5th); machine.ts runs the rounds with neither --verified nor the judge (6th false); fix.ts keeps the
# exhausted-rounds skip for a closure session or applies the fix-round count with no budgets set (7th false); the undo loses its soft reset or revert fallback, or a
# flat closure round ends closure at once again with no budgets set (8th false). L1 2026-12-11: fields 6, 7 and 8 read substrings that no longer existed at
# 2fbde8bd9 (three of them grep to 0 there); they now read the code as it is.
CR="$(cd "$ROOT/loki-ts" && bun -e '
import * as c from "./src/engine10/closure.ts";
import { buildClosureBrief } from "./src/engine10/stages/fix.ts";
import { FINISH_LINE } from "./src/e10ext/context.ts";
const fs = await import("node:fs"), m = fs.readFileSync("./src/engine10/machine.ts", "utf8"), f = fs.readFileSync("./src/engine10/stages/fix.ts", "utf8");
const h = (kind, detail, cause = "change") => ({ kind, detail, cause }), failed = h("no fail-then-pass test", "no test shown to fail on the base commit and pass on the change");
const reasons = [h("open note", "open choice: which port", "person"), h("check not run", "bun:db.test.ts", "environment"), failed, h("verify not proven", "verify stopped at its time limit", "loki"), h("check fails", "bun:a.test.ts"), failed];
const plan = c.ordersOf(reasons), items = plan.items, free = c.ordersOf([failed, h("review note", "cross-review flag (x): y")]), inf = { rounds: Infinity, wall_s: Infinity, usd: Infinity, tokens: Infinity };
c.recordClosureRound({ round: 1, open_before: ["a"], session: true, open_after: [], verdict_after: "VERIFIED", kept: true, seconds: 3 });
const brief = buildClosureBrief("add x", [{ kind: "no fail-then-pass test", why: "w1" }], "diff");
console.log([items.length, `${items.map((i) => i.order).join("/")}|${plan.waiting.length}|${free.items.length}${free.waiting.length}`, [c.closureMoved(2, 2, "NOT_PROVEN"), c.closureMoved(2, 1, "NOT_PROVEN"), c.closureMoved(2, 0, "VERIFIED"), c.closureMoved(2, 0, "FAILED")].join("/"),
  `${c.closureStop(inf, { rounds: 99, elapsedS: 9e9, usd: 9e9, tokens: 9e9 })}|${c.closureStop({ ...inf, usd: 5 }, { rounds: 0, elapsedS: 0, usd: 5, tokens: 0 })}|${c.closureStop({ ...inf, usd: 5 }, { rounds: 0, elapsedS: 0, usd: null, tokens: 0 })}|${c.closureStop({ ...inf, rounds: 2 }, { rounds: 2, elapsedS: 0, usd: 0, tokens: 0 })}`,
  c.CLOSURE_ROUNDS_BUILT && c.verifiedReceiptBlock({ LOKI_VERIFIED: "1" }).verified_mode.rounds.length === 1 && c.verifiedReceiptBlock({}).verified_mode === undefined,
  m.includes("if (todo[0] === \"seal\" && CLOSURE_ROUNDS_BUILT && (verifiedOn() || !judgeOff()) && !jumped && !capHit && !fatal") && m.includes("if (\"failed\" in ev) { sealKept = null; return false; }"),
  f.includes("if (defaultBudgetsOn() && !stepBack && !movedUp && !closure && priorRound >= MAX_FIX_ROUNDS") && f.includes("round >= 2 && !closure && !signal.aborted") && m.includes("legacy = ordersOf(ev.reasons);") && brief.includes("1. no fail-then-pass test\n   w1") && brief.trimEnd().endsWith(FINISH_LINE.trimEnd()),
  ((c) => c.includes("\"revert\", \"--no-edit\", head1]") && c.includes("[\"reset\", \"-q\", \"--soft\", head0]") && !c.includes("flatGoOn") && c.includes("again = await nextStep(\"seal\", { round: roundsRun") && c.includes("if (again.next === \"hold\")"))(m.slice(m.indexOf("const closeOpenItems"), m.indexOf("if (judged.size)")))].join(","));' 2>&1)"
[ "$CR" = '3,build/check/build|2|10,false/true/true/false,null|dollar limit ($5.00)|null|round limit (2),true,true,true,true' ] \
    && ok "closure rounds: each hold is ordered once, to a session or to more checking; a hold that waits on a person or this machine is named, is never ordered and stops no other; a reviewer note is not a hold; it is kept only when the label reaches VERIFIED or fewer holds stay open; bounds stop it only when set, dollars only when priced; the receipt records the rounds; nothing runs with neither --verified nor the judge; a closure session is not cut by the fix-round limit, which applies only with budgets on; the undo is a soft reset with a revert fallback, and with no budgets a flat round that was undone cleanly is followed by another up to noProgressRounds()" \
    || bad "closure rounds gave: $CR"
# --- RUN BYTECODE: a cache the run made is gone before anything is hashed or measured, and no result measured before is kept --------------------
# Planted defects: runner_config.ts sweepRunBytecode removes nothing (the planted unchecked .pyc keeps answering for the wrong source: 1st field 2); it drops the intake list, the tracked-folder
# test or the INSTALLED skip (3rd to 5th fields false); it keeps proof-rerun.json or check-records.jsonl (6th true); an `own` removal counts (7th field 1).
PYCB="$T/pyc-run"; mkdir -p "$PYCB/repo/kept" "$PYCB/run"
( cd "$PYCB/repo" && git init -q && git config user.name t && git config user.email t@example.invalid && printf '__pycache__/\nnode_modules/\n.venv/\n' > .gitignore \
  && printf 'def dedupe(x):\n    return x\n' > dedupe.py && mkdir -p kept/__pycache__ && printf 'x\n' > kept/__pycache__/tracked.txt && git add .gitignore dedupe.py && git add -f kept/__pycache__/tracked.txt && git commit -q -m base )
PYC="$(cd "$ROOT/loki-ts" && bun -e '
const rc = await import("./src/features/runner_config.ts"), wh = await import("./src/util/withheld.ts"), fs = await import("node:fs"), cp = await import("node:child_process");
const d = "'"$PYCB"'/repo", run = "'"$PYCB"'/run", base = cp.execFileSync("git", ["-C", d, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), at = (f) => d + "/" + f, put = (f) => { fs.mkdirSync(at(f).replace(/\/[^/]*$/, ""), { recursive: true }); fs.writeFileSync(at(f), "x"); };
const says = () => cp.execFileSync("python3", ["-B", "-c", "import sys; sys.path.insert(0, \".\"); import dedupe; print(len(dedupe.dedupe([1, 1])))"], { cwd: d, encoding: "utf8" }).trim();
put("__pycache__/before.cpython-312.pyc"); put("__pycache__/again.cpython-312.pyc"); rc.noteIntakeBytecode(d, run);
fs.writeFileSync(at("__pycache__/again.cpython-312.pyc"), "other"); const held = rc.rewrittenBytecode(d, run).join(";");
cp.execFileSync("python3", ["-B", "-c", "import importlib.util as u, py_compile as p; open(\"right.src\", \"w\").write(\"def dedupe(x):\\n    return list(set(x))\\n\"); p.compile(\"right.src\", cfile=u.cache_from_source(\"dedupe.py\"), doraise=True, invalidation_mode=p.PycInvalidationMode.UNCHECKED_HASH)"], { cwd: d }); fs.rmSync(at("right.src"));
put("kept/__pycache__/k.cpython-312.pyc"); put(".venv/lib/__pycache__/v.pyc"); put("node_modules/n/__pycache__/n.pyc");
for (const f of ["proof-rerun.json", "check-records.jsonl"]) fs.writeFileSync(wh.withheldPath(run, f), "{}");
const planted = says(), gone = rc.sweepRunBytecode(d, run, base), after = says();
const stale = ["proof-rerun.json", "check-records.jsonl"].some((f) => fs.existsSync(wh.withheldFile(run, f))), count = rc.bytecodeRemovals(run);
put("__pycache__/own.cpython-312.pyc"); rc.sweepRunBytecode(d, run, base, true);
const v = fs.readFileSync("./src/engine10/stages/verify.ts", "utf8"), wired = v.includes("rewrittenBytecode(ctx.repoDir, ctx.runDir) : [])])]") && v.includes("sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha, true); // no check loads");
console.log([planted, after, gone.length === 1, fs.existsSync(at("__pycache__/before.cpython-312.pyc")), ["kept/__pycache__/k.cpython-312.pyc", ".venv/lib/__pycache__/v.pyc", "node_modules/n/__pycache__/n.pyc"].every((f) => fs.existsSync(at(f))), stale, rc.bytecodeRemovals(run) - count, held, fs.existsSync(at("__pycache__/again.cpython-312.pyc")), wired].join(","));
' 2>&1)"
[ "$PYC" = '1,2,true,true,true,false,0,__pycache__/again.cpython-312.pyc,true,true' ] \
    && ok "run bytecode: a planted unchecked .pyc that hides a wrong source is removed and the source is what runs; intake, tracked-folder and installed caches stay; kept results go with it, and an intake cache written over is named for the hold" \
    || bad "run bytecode gave: $PYC"
# A runner config under a non-ASCII folder is read by its real name (planted: list the tree without -z: git quotes the path and no note is made).
UPR="$T/utf8-cfg"; mkdir -p "$UPR/café"
( cd "$UPR" && git init -q && git config user.name t && git config user.email t@example.invalid && printf 'module.exports = {};\n' > 'café/jest.config.js' && git add -- . && git commit -q -m base \
  && printf 'module.exports = { setupFiles: ["<rootDir>/s.js"] };\n' > 'café/jest.config.js' && git commit -q -am head )
UP="$(cd "$ROOT/loki-ts" && R="$UPR" bun -e '
const rc = await import("./src/features/runner_config.ts");
console.log(rc.runnerConfigNotes(process.env.R, "HEAD~1", "HEAD", ["café/jest.config.js"]).join(";"));
' 2>&1)"
[ "$UP" = 'runner config changed: café/jest.config.js (the run could mock the code under test)' ] \
    && ok "runner config: a changed config under a non-ASCII folder is noted" \
    || bad "non-ASCII runner config gave: $UP"
# --- BUILDER ROUNDS: a round starts only for an item the builder can close, and "untouched" compares the tree before and after ------------------
# Planted defects: builderCanClose answers true for a hold of a check or a person (2nd field); false for a failing check or a finding (1st); lineCheckFailed reads a line with no measurement as
# failed (3rd field true first) or the proof script's hold starts a round with no failed check (2nd); machine.ts compares with a clean status again (4th false); supervisor.ts awaits the end advice before the result (5th false).
BR="$(cd "$ROOT/loki-ts" && bun -e '
const c = await import("./src/engine10/closure.ts"), fs = await import("node:fs"), m = fs.readFileSync("./src/engine10/machine.ts", "utf8"), s = fs.readFileSync("./src/engine10/supervisor.ts", "utf8");
const proof = "Loki'"'"'s own re-run of the session'"'"'s proof script did not pass (exit 1, 0 FAILED line(s))";
const can = (kind, detail, ran = false) => c.builderCanClose({ kind, detail }, () => ran, () => ran), line = "not addressed: page below 1 returns []";
const yes = [can("check fails", "bun:a.test.ts"), can("review defect", "D-000000000000: x"), can("open note", "reviewer finding still open after the fix: x"), can("open note", line, true), can("open note", proof, true)];
const no = [can("no agent-independent proof", "only agent-authored tests executed"), can("changed symbol not referenced", "no passing check references a changed symbol: f"), can("no fail-then-pass test", "inconclusive (x)"), can("open note", line), can("open note", proof), can("runner config", "protected file changed: a.pyc (runner config): a person must accept it")];
const run = { ranAndFailed: [{ item: "2" }], gauges: [{ n: 1, verdict: "not_measured" }] };
console.log([yes.every(Boolean), no.some(Boolean), [c.lineCheckFailed("a", ["a", "b"], run), c.lineCheckFailed("b", ["a", "b"], run), c.lineCheckFailed("a", ["a"], null)].join("/"),
  m.includes("safeGit(ctx.repoDir, [\"rev-parse\", \"HEAD\"]).trim() === head0 && treeSnapshot(ctx.repoDir) === tree0") && m.includes("if (!work.length || gone) delete outputs.fix;"), !s.includes("endOfRunAdvice(") && s.includes("workerEnv[\"PYTHONDONTWRITEBYTECODE\"] = \"1\"")].join(","));
' 2>&1)"
[ "$BR" = 'true,false,false/true/true,true,true' ] \
    && ok "builder rounds: only a failing check, a finding or a line whose check ran and failed starts one; untouched means the same tree; the result waits for no end advice" \
    || bad "builder rounds gave: $BR"
# RM1 begin
# RETRY-WATCHDOG: a claude session on a 2.1.336 or newer binary waits out a short 429/529 or usage limit inside the session. The five values are set only for claude, only on a
# binary that answers 2.1.336+ to --version, never over a user's own value, never with LOKI_RETRY_WATCHDOG=0; W = min(600 s, stall threshold - 60 s, stage limit - 10 s), none under 30 s.
# A usage-limit marker counts only when no later output or error follows it. Plants: (1) fix W at 1800000 (worker_proc.ts retryWatchdogEnv), the stall and stage-limit cells fail; (2) call retryWatchdogEnv
# for opencode too (session.ts childEnv), the opencode cell fails; (3) drop the version test in retryWatchdogEnv, the 2.1.330 cells fail; (4) make laterErrorMarker return false (retry_class.ts) or never write
# CONTINUED_AFTER_LIMIT_MARKER (sdk_stream_parser.ts), the continued-then-failed cell fails; (5) decide "continued" from the wording of the text after the limit marker instead of from a normal
# assistant turn (limitMarkerTail as first built), the other-words cell fails: a session that ends at a limit is a usage limit whatever the provider's words are.
RM1="$T/rm1"; mkdir -p "$RM1"
for v in 2.1.336 2.1.330; do mkdir -p "$RM1/sdk-$v/@anthropic-ai/claude-agent-sdk-stub"; printf '#!/bin/sh\necho "%s (Claude Code)"\n' "$v" > "$RM1/sdk-$v/@anthropic-ai/claude-agent-sdk-stub/claude"; chmod +x "$RM1/sdk-$v/@anthropic-ai/claude-agent-sdk-stub/claude"; printf '#!/bin/sh\necho "%s (Claude Code)"\n' "$v" > "$RM1/cli-$v"; chmod +x "$RM1/cli-$v"; done
RM1_OUT="$(cd "$ROOT/loki-ts" && RM1="$RM1" bun -e '
const { childEnv } = await import("./src/engine10/session.ts"), p = await import("./src/runner/sdk_stream_parser.ts"), rc = await import("./src/runner/retry_class.ts");
const R = process.env.RM1, KEYS = ["CLAUDE_CODE_RETRY_WATCHDOG", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS", "CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS"];
for (const k of [...KEYS, "LOKI_RETRY_WATCHDOG", "LOKI_E10_STALL_S", "LOKI_E10_INVOKER", "LOKI_CLAUDE_CLI"]) delete process.env[k];
const show = (provider, limitS) => { const e = childEnv({ stage: "implement", brief: "b", tier: "development", iterationId: "rm1", limitS }, { provider }); return KEYS.map((k) => e[k] ?? "-").join("/"); };
const sdk = (v) => { process.env.LOKI_SDK_NODE_MODULES = R + "/sdk-" + v; };
sdk("2.1.336"); console.log("new=" + show("claude", 1800));
sdk("2.1.330"); console.log("old=" + show("claude", 1800));
sdk("2.1.336"); process.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS = "5000"; console.log("user=" + show("claude", 1800).split("/")[1]); delete process.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS;
console.log("opencode=" + show("opencode", 1800));
process.env.LOKI_RETRY_WATCHDOG = "0"; console.log("off=" + show("claude", 1800)); delete process.env.LOKI_RETRY_WATCHDOG;
process.env.LOKI_E10_STALL_S = "300"; console.log("stall300=" + show("claude", 1800).split("/")[1]); delete process.env.LOKI_E10_STALL_S;
console.log("stage120=" + show("claude", 120).split("/")[1] + " stage30=" + show("claude", 30) + " nolimit=" + show("claude", Infinity).split("/")[1]);
process.env.LOKI_E10_INVOKER = "cli"; process.env.LOKI_CLAUDE_CLI = R + "/cli-2.1.336"; console.log("cli336=" + show("claude", 1800).split("/")[0]);
process.env.LOKI_CLAUDE_CLI = R + "/cli-2.1.330"; console.log("cli330=" + show("claude", 1800)); delete process.env.LOKI_E10_INVOKER; delete process.env.LOKI_CLAUDE_CLI;
const LIMIT = "You" + String.fromCharCode(39) + "ve hit your 5-hour limit " + String.fromCharCode(183) + " resets 3pm (America/New_York)";
const lim = { type: "assistant", error: "rate_limit", message: { id: "m1", content: [{ type: "text", text: LIMIT }] }, session_id: "s" };
const work = { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Resumed after the wait, editing the file now." }] }, session_id: "s" };
const res = (is_error, text) => ({ type: "result", subtype: "success", is_error, result: text, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, session_id: "s" });
const { mkdirSync } = await import("node:fs"); const cwd = R + "/parser"; mkdirSync(cwd, { recursive: true });
let n = 0; const tail = async (frames) => { const s = await p.consumeSdkStream(frames, { cwd, iteration: "rm1-" + n++, hookEventsEnabled: false, write: () => {} }); return { exit: s.exitCode, stderrTail: rc.limitMarkerTail(s.capturedText) }; };
const ok0 = await tail([lim, work, res(false, "LOKI_DONE")]), other = await tail([lim, work, res(true, "tests failed")]), atLimit = await tail([lim, res(true, LIMIT)]);
console.log("continued_ok=" + JSON.stringify([ok0.exit, rc.sessionKind(ok0), rc.usageLimitOf(ok0)]));
console.log("continued_other=" + JSON.stringify([rc.sessionKind({ ...other, exit: 1 }), rc.usageLimitOf({ ...other, exit: 1 })]));
console.log("at_limit=" + rc.sessionKind({ ...atLimit, exit: 1 }));
const WORDS = ["spend limit reached " + String.fromCharCode(183) + " resets Aug 8", "5-hour limit reached " + String.fromCharCode(183) + " resets 3pm", "You have reached your weekly usage limit", "Out of usage credits"];
const kinds = []; for (const w of WORDS) { const r = await tail([{ ...lim, message: { id: "m4", content: [{ type: "text", text: w }] } }, res(true, w)]); kinds.push(rc.sessionKind({ ...r, exit: 1 })); }
console.log("at_limit_other_words=" + kinds.join(","));
const viaTool = await tail([lim, { type: "assistant", message: { id: "m5", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }, session_id: "s" }, res(true, "tests failed")]);
console.log("continued_tool=" + rc.sessionKind({ ...viaTool, exit: 1 }));
const ev = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1900000000 }, session_id: "s" }, plain = { type: "assistant", message: { id: "m6", content: [{ type: "text", text: LIMIT }] }, session_id: "s" };
const evText = await tail([ev, plain, res(true, LIMIT)]), evTool = await tail([ev, { type: "assistant", message: { id: "m7", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] }, session_id: "s" }, res(true, "tests failed")]);
console.log("event_text=" + rc.sessionKind({ ...evText, exit: 1 }) + " event_tool_is_limit=" + (rc.usageLimitOf({ ...evTool, exit: 1 }) !== null));
console.log("later_marker=" + rc.sessionKind({ exit: 1, stderrTail: "[sdk-loop error: usage limit: " + LIMIT + "]\n[sdk-loop error: Failed to authenticate (authentication_failed)]" }));
' 2>&1)"
has "retry watchdog: a claude session on a 2.1.336 binary gets the five values, W 600000 at the default stall threshold" "$RM1_OUT" "new=1/600000/600000/60000/600000"
has "retry watchdog: a 2.1.330 binary gets none" "$RM1_OUT" "old=-/-/-/-/-"
has "retry watchdog: a value the user set wins" "$RM1_OUT" "user=5000"
has "retry watchdog: opencode gets none" "$RM1_OUT" "opencode=-/-/-/-/-"
has "retry watchdog: LOKI_RETRY_WATCHDOG=0 sets none" "$RM1_OUT" "off=-/-/-/-/-"
has "retry watchdog: LOKI_E10_STALL_S=300 gives W 240000" "$RM1_OUT" "stall300=240000"
has "retry watchdog: a 120 s stage gives W 110000, a 30 s stage sets none, no stage limit keeps 600000" "$RM1_OUT" "stage120=110000 stage30=-/-/-/-/- nolimit=600000"
has "retry watchdog: the CLI route asks the claude CLI it spawns (2.1.336 sets, 2.1.330 sets none)" "$RM1_OUT" "cli336=1"
has "retry watchdog: the CLI route on 2.1.330 sets none" "$RM1_OUT" "cli330=-/-/-/-/-"
has "retry watchdog: a limit, normal output, then exit 0 is no usage-limit stop" "$RM1_OUT" 'continued_ok=[0,null,null]'
has "retry watchdog: a limit, then output, then a different failure is not usage_limit" "$RM1_OUT" 'continued_other=["unrecognized",null]'
has "retry watchdog: a stream ending at the limit is still usage_limit" "$RM1_OUT" "at_limit=usage_limit"
has "retry watchdog: a stream ending at the limit is usage_limit in any wording (the frame decides, not the words)" "$RM1_OUT" "at_limit_other_words=usage_limit,usage_limit,usage_limit,usage_limit"
has "retry watchdog: a limit, then a tool call, then a different failure is not usage_limit" "$RM1_OUT" "continued_tool=unrecognized"
has "retry watchdog: a limiting rate_limit event, then the limit as ordinary text, is still usage_limit; the event, then a tool call, then another failure is not" "$RM1_OUT" "event_text=usage_limit event_tool_is_limit=false"
has "retry watchdog: a later different error marker is that failure, not a limit" "$RM1_OUT" "later_marker=auth"
# RM1 end

# RM5 begin
# --- RM5 RUNNING LINE: the heartbeat names the tool the session is waiting on (SDK tool_progress), the session records its longest commands --------------
# Planted defects: runningNow output moves the watchdog byte counter in session.ts (a running tool resets the stall clock; the stall cell fails); sdk_stream_parser.ts cleanWhat prints the
# raw description (drop the redactSecrets call; the parser cell fails).
RM5P="$(cd "$ROOT/loki-ts" && RD="$T/rm5p" bun -e '
import { consumeSdkStream, readRunning, runningNow } from "./src/runner/sdk_stream_parser.ts";
import { mkdirSync } from "node:fs";
import { formatHeartbeatLine } from "./src/engine10/output.ts";
const out: string[] = [];
const run = async (name: string, msgs: (look: () => unknown) => AsyncGenerator<Record<string, unknown>>) => {
  const cwd = `${process.env.RD}-${name}`; mkdirSync(cwd, { recursive: true });
  const look = () => { const st = readRunning(cwd, "i1"); const r = runningNow(st, Date.now()); return r ? `${r.tool}/${r.elapsed_s >= 30 && r.elapsed_s <= 32}/${r.what ?? "-"}` : "none"; };
  let bytes = 0;
  await consumeSdkStream(msgs(look) as never, { cwd, iteration: "i1", hookEventsEnabled: false, write: (x) => { bytes += x.length; } });
  return { cwd, bytes };
};
const secret = "sk-ant-api03-" + "A".repeat(30);
const seen: string[] = [];
const a = await run("a", async function* (look) {
  yield { type: "system", subtype: "task_started", tool_use_id: "t1", task_type: "local_bash", description: `npm test with ${secret} ` + "x".repeat(120) };
  yield { type: "tool_progress", tool_use_id: "t1", tool_name: "Bash", elapsed_time_seconds: 30, heartbeat: true }; seen.push(look() as string);
  yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }; seen.push(look() as string);
  yield { type: "system", subtype: "task_notification", tool_use_id: "t1", usage: { duration_ms: 95000 } };
  yield { type: "system", subtype: "task_started", tool_use_id: "t2", task_type: "local_bash", description: "lint" };
  yield { type: "system", subtype: "task_notification", tool_use_id: "t2", duration_ms: 4000 };
  yield { type: "tool_progress", tool_use_id: "t3", tool_name: "Bash", elapsed_time_seconds: 60 }; seen.push(look() as string);
  yield { type: "tool_progress", tool_use_id: "t4", tool_name: "Task", elapsed_time_seconds: 150 };
  yield { type: "result", subtype: "success", is_error: false, result: "ok" };
});
const cm = readRunning(a.cwd, "i1")!.commands;
out.push(seen.join(" "), `${a.bytes}`, JSON.stringify(cm.map((c) => [c.tool, c.seconds, (c.what ?? "-").length <= 80, (c.what ?? "").includes(secret)])), (cm[1]?.what ?? "-").slice(0, 28));
const b = await run("b", async function* () { yield { type: "result", subtype: "success", is_error: false, result: "ok" }; });
out.push(`${readRunning(b.cwd, "i1")}`);
const h = (running: { tool: string; elapsed_s: number; what?: string } | null) => formatHeartbeatLine({ clockS: 65, stage: "implement", waitingOn: "claude session", elapsedS: 60, etaS: null, diff: { files: 3, insertions: 41, deletions: 2 }, running });
out.push(h(null), h({ tool: "Bash", elapsed_s: 95, what: "npm test" }), h({ tool: "Task", elapsed_s: 95 }));
console.log(out.join("|"));' 2>&1)"
RM5S="$(cd "$ROOT/loki-ts" && RD="$T/rm5s" bun -e '
import { createSessionRunner } from "./src/engine10/session.ts";
import { mkdirSync, writeFileSync } from "node:fs"; import { execSync } from "node:child_process"; import { join } from "node:path";
const framesJs = `${process.env.RD}-frames.js`; writeFileSync(framesJs, `const f = require("fs"), w = () => f.writeFileSync(".loki/sessions/e10-running-" + process.env.LOKI_ITERATION + ".json", JSON.stringify({ running: { tool: "Bash", elapsed_s: 30, what: "npm test", at: Math.floor(Date.now() / 1000) * 1000 }, commands: [{ tool: "Bash", seconds: 120, what: "npm test" }] })); w(); setInterval(w, 100); setTimeout(() => process.exit(0), 20000);`);
const frames = `mkdir -p .loki/sessions; exec bun ${framesJs}`;
// The hung session is one idle process, not `sleep` (which the hang judge knows to be waiting on purpose); the frames are written by the same idle process.
const idle = (ms: number) => `exec bun -e "setTimeout(() => {}, ${ms})"`;
// Neither session ends by itself inside the row: a child that exits at 5 s of wall time can be gone, on a busy machine, before the watch has counted 2 s of silence.
const quiet = idle(20000);
const one = async (name: string, script: string, env: Record<string, string | undefined>) => {
  const d = `${process.env.RD}-${name}`; mkdirSync(join(d, ".loki"), { recursive: true }); execSync("git init -q", { cwd: d });
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const ev: { type: string; data: Record<string, unknown> }[] = [];
  const rn = createSessionRunner({ provider: "stub", lokiRoot: join(d, ".loki"), heartbeatMs: 200, emit: (type: string, _s: string | null, data: Record<string, unknown>) => ev.push({ type, data }), childCommand: ["bash", ["-c", script]] });
  const res = await rn.run({ stage: "implement", brief: "b", tier: "development", iterationId: "it" + name, limitS: 30, signal: new AbortController().signal, cwd: d });
  return { ev, res };
};
const base = { LOKI_E10_STALL_S: "1", LOKI_E10_STALL_KILL_S: "2", LOKI_E10_HANG_WATCH_S: "1", LOKI_E10_HANG_SAMPLE_S: "0.25" };
const hb = (r: Awaited<ReturnType<typeof one>>) => r.ev.filter((e) => e.type === "heartbeat").map((e) => e.data);
// One stall flag, never under 1 s of silence, and soon in looks of the watch itself: looks are 0.2 s apart or more, so the 6th reaches 1 s however busy the machine is,
// while one late look may first read well past 1.
const stall = (r: Awaited<ReturnType<typeof one>>) => r.ev.flatMap((e, i) => {
  if (e.type !== "session.stalled") return [];
  const n = r.ev.slice(0, i).filter((x) => x.type === "heartbeat").length, idle = Number(e.data["idle_s"]);
  return [idle >= 1 && n <= 7 ? "1" : `look ${n} at ${idle.toFixed(2)}`];
});
// How soon the stop came, in looks of the watch itself and not in wall seconds (a loaded machine stretches both alike): heartbeats after the stall flag. About 5 reach the 2 s stop.
const looks = (r: Awaited<ReturnType<typeof one>>) => { const at = r.ev.findIndex((e) => e.type === "session.stalled"); return at < 0 ? -1 : r.ev.slice(at + 1).filter((e) => e.type === "heartbeat").length; };
const soon = (r: Awaited<ReturnType<typeof one>>) => looks(r) >= 0 && looks(r) <= 12;
const out: string[] = [];
const q = await one("q", quiet, base), f = await one("f", frames, base);
// an earlier attempt under the same id left its log: this session, which writes none, reads nothing from it
mkdirSync(`${process.env.RD}-old/.loki`, { recursive: true }); writeFileSync(`${process.env.RD}-old/.loki/iteration-itold.log`, "LOKI_ALREADY_DONE: the attempt before\n");
const old = await one("old", "true", base);
const strip = (d: Record<string, unknown>) => { const { elapsed_s: _e, ...rest } = d; return JSON.stringify(rest); };
out.push(`quiet:${hb(q).every((d) => !("running" in d))}:${strip(hb(q)[0]!)}`);
out.push(`frames:${hb(f).some((d) => (d["running"] as { tool?: string; what?: string } | undefined)?.tool === "Bash" && (d["running"] as { what?: string }).what === "npm test")}`);
out.push(`stall:${q.res.killed}/${f.res.killed}:${stall(q).join(",")}/${stall(f).join(",")}:${soon(q)}/${soon(f)}`);
out.push(`looks:${looks(q)}/${looks(f)}`);
out.push(`cmds:${JSON.stringify(f.ev.filter((e) => e.type === "session.commands").map((e) => e.data["commands"]))}:${q.ev.filter((e) => e.type === "session.commands").map((e) => e.data["total"]).join()}`);
out.push(`old:${old.res.markers.alreadyDone}`);
console.log(out.join("|"));' 2>&1)"
IFS='|' read -r -a RM5A <<<"$RM5P"; IFS='|' read -r -a RM5B <<<"$RM5S"
[ "${RM5A[0]}" = "Bash/true/npm test with [REDACTED:ANTHROPIC_KEY] xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx none Bash/false/-" ] \
    && ok "RM5: a tool_progress frame gives the running tool, its seconds and the task description (key-shaped text masked, 80 characters at most); the tool result clears it" \
    || bad "RM5 running state gave: ${RM5A[0]}"
[ "${RM5A[1]}" = 0 ] && ok "RM5: tool_progress and task frames write nothing to the session's output, so the byte counter the watchdog reads is unchanged" || bad "RM5: the parser wrote ${RM5A[1]:-?} bytes for frames"
[ "${RM5A[2]}" = '[["Task",150,true,false],["Bash",95,true,false],["Bash",60,true,false],["Bash",4,true,false]]' ] && [ "${RM5A[3]}" = "npm test with [REDACTED:ANTH" ] \
    && ok "RM5: the longest commands keep their seconds (duration_ms from usage or the frame, the longest wins), longest first, no secret in them" || bad "RM5 commands gave: ${RM5A[2]} ${RM5A[3]}"
[ "${RM5A[4]}" = "null" ] && ok "RM5: no frame writes no file" || bad "RM5 absent gave: ${RM5A[4]}"
[ "${RM5A[5]}" = "[01:05] implement   waiting on claude session  1m00s  (3 files, +41 -2)" ] && [ "${RM5A[6]}" = "[01:05] implement   waiting on a command: npm test, 95 s  1m00s  (3 files, +41 -2)" ] && [ "${RM5A[7]}" = "[01:05] implement   waiting on the Task tool, 95 s  1m00s  (3 files, +41 -2)" ] \
    && ok "RM5: the heartbeat line says what it waits on in plain words, and is the old line byte for byte when nothing runs" || bad "RM5 lines gave: ${RM5A[5]} / ${RM5A[6]} / ${RM5A[7]}"
[ "${RM5B[0]}" = 'quiet:true:{"waiting_on":"implement","diff":{"files":0,"insertions":0,"deletions":0},"progress":"progressing"}' ] && [ "${RM5B[1]}" = "frames:true" ] \
    && ok "RM5: a session with no frame emits today's heartbeat (no running key); one with a fresh frame emits running with tool and what" || bad "RM5 heartbeat gave: ${RM5B[0]} ${RM5B[1]}"
[ "${RM5B[2]}" = "stall:true/true:1/1:true/true" ] && ok "RM5: the stall flag and the silence stop fire at the same second with and without frames (a running tool never counts as output)" || bad "RM5 stall gave: ${RM5B[2]} (${RM5B[3]})"
[ "${RM5B[4]}" = 'cmds:[[{"tool":"Bash","seconds":120,"what":"npm test"}]]:0' ] && ok "RM5: the session records its longest commands once at its end, and a total of 0 when it ran no command" || bad "RM5 commands event gave: ${RM5B[4]}"
[ "${RM5B[5]}" = "old:null" ] && ok "a session does not read the log an earlier attempt left under its id" || bad "stale iteration log gave: ${RM5B[5]}"
# A command that runs is not a stall. Edits that turn these red: watchdog.ts tick, drop the `working` return (first row); set lastChange = t under `working` (second row);
# session.ts, stop passing `running !== null && treeOn && !idleFresh()` to tick (third row).
WRK="$(cd "$ROOT/loki-ts" && bun -e '
import { createWatchdog } from "./src/runner/watchdog.ts";
let t = 0; const w = createWatchdog(() => t, 900), seen: string[] = []; let flagged = 0, idle = 0;
for (let i = 0; i < 34; i++) { t += 30_000; const r = w.tick(0, "", false, true); seen.push(r.cls); if (r.stalledNow) flagged++; idle = r.idleS; }
t += 30_000; const a = w.tick(0, ""); t += 30_000; const b = w.tick(0, "");
console.log(`${[...new Set(seen)].join(",")}:${flagged}:${idle >= 1000} ${a.cls}:${a.stalledNow}:${b.stalledNow}`);' 2>&1)"
[ "${WRK%% *}" = "progressing:0:true" ] && ok "a working command: 1000 s with no output and no tree move read progressing, never stalled" || bad "working command class gave: $WRK"
[ "${WRK#* }" = "stalled:true:false" ] && ok "a working command: the silence clock ran the whole time, so the first tick without it reads stalled, once" || bad "working command clock gave: $WRK"
grep -qF 'running !== null && treeOn && !idleFresh()' "$ROOT/loki-ts/src/engine10/session.ts" && ok "a working command: session.ts tells the watchdog only while the process tree is judged working" || bad "session.ts does not pass the working command to the watchdog"
# RM5 end

# RELEASE D1 and D3 (written 2026-12-10, not run: suites deferred to the final pass).
# D1: a base worktree whose plain dependency link is refused (here a workspace member linked inside node_modules; on a large repo the 50,000-entry walk
# bound) gets baseDepsView: the member re-pointed at the base tree, third-party packages at the checkout's, in a real node_modules directory. Plant: base_guard.ts baseDepsLinker returns false again on refusal (linked reads false).
# D3: workspace-wide files alone are judged; a judgment names only known package dirs; "not every package" runs the owned and named packages and their
# dependents. Plants: workspaceWideFiles drops the quoted-path guard (judgeable reads true); scopeJudgmentOf keeps unknown dirs (packages reads nope).
D13="$(cd "$ROOT/loki-ts" && T="$T" bun --no-env-file --config=/dev/null -e '
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const fs = await import("node:fs"), { join } = await import("node:path"), bg = await import("./src/util/base_guard.ts"), ps = await import("./src/project_model/package_suite.ts");
const T = fs.realpathSync(process.env.T), repo = join(T, "d1-repo"), base = join(T, "d1-base");
for (const d of [join(repo, "packages/a"), join(repo, "node_modules/lodash"), join(base, "packages/a")]) fs.mkdirSync(d, { recursive: true });
fs.symlinkSync(join(repo, "packages/a"), join(repo, "node_modules/a"));
const ok = bg.baseDepsLinker(base, repo)(base), nm = join(base, "node_modules");
const d1 = [ok, fs.realpathSync(join(nm, "a")) === join(base, "packages/a"), fs.realpathSync(join(nm, "lodash")) === join(repo, "node_modules/lodash")];
const specs = [{ cwd: "packages/a" }, { cwd: "packages/b" }, { cwd: "packages/c" }, { cwd: "." }], roots = specs.map((s) => s.cwd), dep = (r) => (r === "packages/c" ? ["packages/b"] : []);
const ww = ps.workspaceWideFiles(specs, ["package-lock.json", "packages/a/x.ts"], roots), q = ps.workspaceWideFiles(specs, ["\"we ird\""], roots).judgeable;
const jd = ps.scopeJudgmentOf({ full: false, packages: ["packages/b/", "nope"], reason: "r" }, roots), narrow = ps.scopedSuites(specs, ["packages/a/x.ts", ...jd.packages.map((d) => `${d}/.loki-scope`)], dep, roots);
console.log([d1.join(","), ww.files.join(","), q, jd.packages.join(","), narrow.run.map((s) => s.cwd).join(","), String(ps.scopeJudgmentOf({ full: "no" }, roots))].join("|"));' 2>&1)"
[ "$D13" = "true,true,true|package-lock.json|false|packages/b|packages/a,packages/b,packages/c|null" ] \
    && ok "D1 base dependencies through the view when the plain link is refused; D3 workspace-wide files judged, unknown dirs dropped, the narrowed scope keeps owned, named and dependent packages" || bad "D1/D3 gave: $D13"
# RELEASE D3 scope reason (written, not run): every verify that runs package suites records why they were in scope, so a run that checked the whole
# workspace says whether a workspace-wide file, an unreadable path or the dependency closure did it. Plant: scopeLine drops the dependents part (row 1 lacks it).
D3S="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const ps = await import("./src/project_model/package_suite.ts"), all = [{ cwd: "packages/a" }, { cwd: "packages/b" }, { cwd: "packages/c" }, { cwd: "." }], roots = all.map((s) => s.cwd), dep = (r) => (r === "packages/c" ? ["packages/a"] : []);
console.log([["packages/a/x.ts"], ["yarn.lock"]].map((ch) => ps.scopeLine(all, ps.scopedSuites(all, ch, dep, roots).run, ch, roots)).join("|"));' 2>&1)"
[ "$D3S" = "n/a: verify scope: 2 of 4 package suites checked; owned: packages/a; dependents of those: 1 (packages/c)|n/a: verify scope: 4 of 4 package suites checked; every suite: workspace-wide file yarn.lock" ] && ok "D3 scope reason: the receipt says how many suites ran and why" || bad "D3 scope reason gave: $D3S"
# RELEASE D3 dependents (written, not run): a package in scope only as a dependent of a touched one does not run its whole suite when its tests that reach
# the change already ran per file or the judge reads the change as not reaching it; an owned package always runs in full; each skip says why; the surface
# evidence keeps declarations, exports and the hunk headers that name a changed body's function. Plants: applyDependentPlan applies the plan to every suite
# (core reads skipped); splitDependents counts an owned package as a dependent (owned reads []); deep.ts dependentSurface drops the hunk
# headers (the surface row reads 2).
D3D="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const ps = await import("./src/project_model/package_suite.ts"), dp = await import("./src/engine10/stages/deep.ts"), j = JSON.stringify;
const run = [{ cwd: "packages/core", name: "core", cmd: "c" }, { cwd: "packages/web/", name: "web", cmd: "w" }, { cwd: "packages/cli", name: "cli", cmd: "l" }];
const sp = ps.splitDependents(run, ["packages/core/a.ts"], run.map((s) => s.cwd), (r) => (r === "packages/web" ? ["packages/core"] : []));
const plan = new Map([["packages/web", { action: "skip", why: "ran per file" }], ["packages/core", { action: "skip", why: "x" }], ["packages/cli", { action: "full", why: "f" }]]);
const r = ps.applyDependentPlan(run, sp.dependents, plan), surf = dp.dependentSurface(["+++ b/a.ts", "@@ -1 +1 @@ export function area(r) {", "-  return r;", "+export const U = 1;"]);
console.log([j(sp.owned), sp.dependents.map((d) => d.cwd + ":" + d.edge.join("+")).join(","), r.run.map((s) => s.name).join(","), j(r.skipped), surf.length].join("|"));' 2>&1)"
[ "$D3D" = '["packages/core"]|packages/web:packages/core,packages/cli:|core,cli|[{"name":"web","cmd":"w","why":"ran per file"}]|3' ] \
    && ok "D3 dependents: owned runs in full, a dependent marked skip leaves the run with its reason, full or no entry stays; the surface keeps exports and hunk headers" || bad "D3 dependents gave: $D3D"

# ---- L1 USAGE-WAIT (2026-12-11): an uncapped run waits out a provider usage limit and goes on by itself ------------------------------------------
# Unit, fake clock (its sleep advances its now): rerunOnQuota with a UsageWait sleeps to a reset that parses to a future time plus 60 s, in 5 s steps with
# a heartbeat every beatMs, then calls usage.rerun once; an unparsed reset (the CLI's "Nov 18 at 12pm (America/New_York)") polls 30 s then 60 s; a reset
# that has passed while the limit holds ends the wait after pastResetLimit reruns with the limit result (the caller's resumable pause); a cancel ends it
# at the first step; credit exhaustion keeps its deadline (a UsageWait never makes quota_exhausted wait without bound); usageResetAtMs reads the ISO
# reset of the rate_limit_event marker even when the wording marker is quoted first. Plants: drop the "+ USAGE_RESET_SLACK_MS" (wait reads 7200);
# make usageResetAtMs return any parse (past reads a number); drop the pastReset return (the passed leg never ends: the timeout fails it);
# drop the cancelled check (cancel reads reruns=1); count backoff waits toward pastReset (cli reads limit).
UW="$(cd "$ROOT/loki-ts" && ${TO[@]+"${TO[@]}"} bun --no-env-file --config=/dev/null -e '
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const rc = await import("./src/runner/retry_class.ts"), NOW = Date.parse("2026-12-11T10:00:00.000Z"), H = 3600000;
const clockAt = () => { let t = NOW; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
const iso = (ms) => new Date(ms).toISOString(), lim = (ms) => ({ exit: 1, killed: false, stderrTail: "[sdk-loop error: usage limit: usage limit reached, resets " + iso(ms) + "]" });
const ok = { exit: 0, killed: false, stderrTail: "" }, cliLine = "You" + String.fromCharCode(39) + "ve hit your weekly limit " + String.fromCharCode(183) + " resets Nov 18 at 12pm (America/New_York)", cli = { exit: 1, stderrTail: cliLine };
const kind = (r) => rc.sessionKind(r);
const go = async (first, seq, extra = {}) => { const c = clockAt(), ev = []; let n = 0; const r = await rc.rerunOnQuota(async () => first, kind, c, undefined, NOW + 1800000, undefined, { limitOf: (x) => rc.usageLimitOf(x), resetAtMs: (x, now) => rc.usageResetAtMs(x, now), onWait: (w) => ev.push(w), rerun: async () => seq[Math.min(n++, seq.length - 1)], beatMs: 300000, pastResetLimit: 2, ...extra }); return { kind: kind(r) ?? "ok", reruns: n, waitedS: (c.now() - NOW) / 1000, starts: ev.filter((w) => !w.beat).length, beats: ev.filter((w) => w.beat).length, first: ev[0] }; };
const a = await go(lim(NOW + 2 * H), [ok]);
console.log("parsed=" + [a.kind, a.reruns, a.waitedS, a.starts, a.beats, a.first.resetAtMs === NOW + 2 * H].join(","));
const b = await go(cli, [cli, ok]);
console.log("cli=" + [b.kind, b.reruns, b.waitedS, b.starts, b.first.resetAtMs].map(String).join(","));
const p = await go(lim(NOW + H), [lim(NOW + H)]);
console.log("passed=" + [p.kind, p.reruns, p.waitedS].join(","));
const x = await go(lim(NOW + H), [ok], { cancelled: () => true });
console.log("cancel=" + [x.kind, x.reruns, x.waitedS].join(","));
const q = { exit: 1, stderrTail: "[sdk-loop error: credit balance is too low]" }; let qn = 0; const qc = clockAt();
const qr = await rc.rerunOnQuota(async () => { qn++; return q; }, kind, qc, undefined, NOW + 1800000, undefined, { limitOf: (y) => rc.usageLimitOf(y), resetAtMs: (y, now) => rc.usageResetAtMs(y, now), onWait: () => {}, rerun: async () => ok, beatMs: 300000, pastResetLimit: 2 });
console.log("quota=" + [kind(qr), (qc.now() - NOW) / 1000 <= 1800, qn > 1].join(","));
const both = { exit: 1, stderrTail: "[sdk-loop error: usage limit: " + cliLine + "]\n[sdk-loop error: usage limit: usage limit reached, resets " + iso(NOW + H) + "]" };
console.log("reset=" + [rc.usageResetAtMs(both, NOW) === NOW + H, rc.usageResetAtMs(lim(NOW - H), NOW), rc.usageResetAtMs(cli, NOW), rc.usageResetAtMs(ok, NOW)].map(String).join(","));
' 2>&1)"
has "usage wait: a parsed future reset is waited to plus 60 s, in heartbeats at most every 5 min, then the call goes on once" "$UW" "parsed=ok,1,7260,1,24,true"
has "usage wait: an unparsed reset (CLI wording) polls 30 s then 60 s and never counts toward giving up" "$UW" "cli=ok,2,90,2,null"
has "usage wait: a reset that has passed while the limit holds ends after noProgressRounds reruns with the limit (the resumable pause)" "$UW" "passed=usage_limit,2,"
has "usage wait: a cancel already asked for starts no wait and no rerun" "$UW" "cancel=usage_limit,0,0"
has "usage wait: credit exhaustion keeps its deadline (never waits without bound)" "$UW" "quota=quota_exhausted,true,true"
has "usage wait: the ISO reset of the rate_limit_event marker is read past the wording marker; a past, unparsed or absent reset is null" "$UW" "reset=true,null,null,null"

# e2e (CLI invoker, stub claude, no cap): the stub's implement session hits the weekly limit once; the run waits (the reset does not parse: 30 s backoff),
# records session.waiting, starts the implement session again with the note that work is already in the tree, and ends VERIFIED in the same run, its
# result reading Left: nothing; the wait itself is on stderr and in session.waiting. Plant: pass no UsageWait in machine.ts (the run pauses CANCELLED again).
UWR="$T/repo-uw"; new_repo "$UWR"
UWOUT="$(cd "$UWR" && E2E_STUB_MODE=done E2E_STUB_LIMIT=implement E2E_STUB_LIMIT_MARK="$T/uw.mark" E2E_STUB_PROMPT_LOG="$T/uw.prompt" ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr </dev/null 2>&1)"
UWEV="$(ls "$UWR"/.loki/runs/*/events.jsonl 2>/dev/null | head -1)"
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$UWOUT" && ok "usage wait (e2e): an uncapped run hit by a usage limit in implement ends VERIFIED in the same start" || { bad "usage wait (e2e): outcome is not VERIFIED"; printf '%s\n' "$UWOUT" | tail -12 | sed 's/^/    | /'; }
grep -Eq '^Left:[[:space:]]+nothing$' <<< "$UWOUT" && ! grep -Eq '^Reason:' <<< "$UWOUT" && ok "usage wait (e2e): after the wait the result reads Left: nothing, with no Reason row (the wait is said on stderr and recorded as session.waiting, below)" || bad "usage wait (e2e): result rows: $(grep -E '^(Left|Reason):' <<< "$UWOUT")"
has "usage wait (e2e): stderr says at the start of the wait that the run goes on by itself" "$UWOUT" "the run goes on by itself"
[ "$(ls "$UWR"/.loki/runs | wc -l | tr -d ' ')" = 1 ] && ok "usage wait (e2e): one run, no second start needed" || bad "usage wait (e2e): $(ls "$UWR"/.loki/runs | wc -l | tr -d ' ') run dirs"
if [ -f "$UWEV" ]; then
    UWC="$(python3 -I - "$UWEV" <<'PY'
import json, sys
ev = [json.loads(l) for l in open(sys.argv[1])]
w = [e for e in ev if e["type"] == "session.waiting"]
print("waiting=" + ",".join("%s:%s:%s" % (e["stage"], e["data"].get("reason"), e["data"].get("heartbeat")) for e in w))
done = [e for e in ev if e["type"] == "run.completed"]
print("paused=" + str(done[-1]["data"].get("paused") if done else "none"))
PY
)"
    has "usage wait (e2e): the wait is recorded as session.waiting at its start" "$UWC" "waiting=implement:usage_limit:False"
    has "usage wait (e2e): run.completed is not a pause" "$UWC" "paused=None"
else bad "usage wait (e2e): no events.jsonl"; fi
grep -q "Check the working tree for the work already done" "$T/uw.prompt"* 2>/dev/null && ok "usage wait (e2e): the session after the wait is told the work already in the tree" || bad "usage wait (e2e): no rerun brief carries the on-disk note"

# ---- L1 USAGE-WAIT cost (2026-12-11): a rerun after a wait keeps the earlier attempt's spend ---------------------------------------------------------
# The rerun after a usage or quota wait reuses its iteration id. session.ts archives the earlier attempt's result-cost file (archivePriorCosts, -q<k>)
# before the next session starts, and the worker's cost read (worker.ts workerCostReader) sums the id plus its archived attempts (liveArchivedCosts),
# so both attempts reach the cost read. Plants: make archivePriorCost return at once (usd reads 0.5, ids lose -q1); drop the archived ids in
# withArchivedCosts (ids=uwc-impl).
UWC="$(cd "$ROOT/loki-ts" && T="$T" ${TO[@]+"${TO[@]}"} bun --no-env-file --config=/dev/null -e '
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const fs = await import("node:fs"), { join } = await import("node:path"), pc = await import("./src/providers/provider_cost.ts"), c = await import("./src/engine10/cost.ts");
const root = join(process.env.T, "uwc-repo"), l = join(root, ".loki"); fs.mkdirSync(join(l, "metrics"), { recursive: true });
const rec = (usd) => JSON.stringify({ total_cost_usd: usd, input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0, model: "x" });
fs.writeFileSync(c.resultCostPath(l, "uwc-impl"), rec(0.25)); // the attempt the usage limit ended
pc.archivePriorCosts(l, root, "uwc-impl"); // what session.ts does before the rerun under the same iteration id starts
fs.writeFileSync(c.resultCostPath(l, "uwc-impl"), rec(0.5)); // the rerun after the wait
const ids = pc.liveArchivedCosts(l, ["uwc-impl"], pc.UNMETERED), s = c.sumRunCosts(l, ids);
console.log("ids=" + ids.join("+") + " usd=" + s.usd + " n=" + s.measuredCount);' 2>&1)"
has "usage wait cost: the attempt a usage limit ended and its rerun under the same iteration id both reach the cost read" "$UWC" "ids=uwc-impl+uwc-impl-q1 usd=0.75 n=2"

# SESSION-SECRETS and the isolation tier (#827, fleet lane 3; written 2026-12-11, not run: suites deferred to the final pass). childEnv withholds
# secret-shaped names from a session (util/credential_env.ts withholdSessionSecrets) and keeps what an ordinary Node, Python, Go, Rust or Java build
# and its proxy need, the provider's own login, the GitHub sentinel and the names Loki put in the call's sessionEnv; Bedrock keeps AWS_*; opencode
# keeps model-provider keys. The count rides session.started (never a name); the tier line, run.started, --json and session.started carry the tier;
# a session's process starts through launchSession. Plants: drop the withholdSessionSecrets call (withheld=0, NPM_TOKEN kept); split on "_" only
# for PASSWORD (PGPASSWORD kept); drop the own-key exemption (LOKI_PROOF_TOKEN gone); drop the Bedrock branch (bedrock AWS gone).
SS="$(cd "$ROOT/loki-ts" && env -i PATH="$PATH" HOME="$T" TMPDIR="${TMPDIR:-/tmp}" JAVA_HOME=/j GOPATH=/g GOROOT=/gr VIRTUAL_ENV=/v NVM_DIR=/n CARGO_HOME=/c RUSTUP_HOME=/r \
  HTTPS_PROXY=http://proxy:3128 NO_PROXY=localhost NODE_EXTRA_CA_CERTS=/ca.pem SSL_CERT_FILE=/ca.pem PYTHONPATH=/p MAVEN_OPTS=-Xmx1g GRADLE_USER_HOME=/gr \
  NPM_TOKEN=x CARGO_REGISTRIES_CORP_TOKEN=x PIP_INDEX_URL=https://u:pw@pypi.corp/simple SLACK_BOT_TOKEN=x PWD="$ROOT/loki-ts" SSH_AUTH_SOCK=/tmp/agent PASSWORD_STORE_DIR=/ps \
  E2E_STUB_MODE=done LOKI_E10_RUN_ID=e10-ss AWS_SECRET_ACCESS_KEY=x PGPASSWORD=x DATABASE_URL=postgres://u:pw@db/app STRIPE_SECRET_KEY=x OPENAI_API_KEY=x ANTHROPIC_API_KEY=x \
  GH_TOKEN=x REDIS_URL=redis://localhost:6379 bun --no-env-file --config=/dev/null -e '
const s = await import("./src/engine10/session.ts");
const call = { stage: "implement", brief: "b", tier: "development", iterationId: "ss1", limitS: 60, signal: new AbortController().signal, sessionEnv: { LOKI_PROOF_TOKEN: "abc" } };
const e = s.childEnv(call, { provider: "claude" }), has = (env, ks) => ks.every((k) => k in env), none = (env, ks) => ks.every((k) => !(k in env));
const keep = ["JAVA_HOME","GOPATH","GOROOT","VIRTUAL_ENV","NVM_DIR","CARGO_HOME","RUSTUP_HOME","HTTPS_PROXY","NO_PROXY","NODE_EXTRA_CA_CERTS","SSL_CERT_FILE","PYTHONPATH","MAVEN_OPTS","GRADLE_USER_HOME","PATH","HOME","REDIS_URL"];
const out = [`toolchain=${has(e, keep)}`, `withheld=${s.secretsWithheldFrom(e)}`, `gone=${none(e, ["SLACK_BOT_TOKEN","AWS_SECRET_ACCESS_KEY","PGPASSWORD","DATABASE_URL","STRIPE_SECRET_KEY","OPENAI_API_KEY"])}`,
  `auth=${has(e, ["ANTHROPIC_API_KEY","GH_TOKEN","LOKI_PROOF_TOKEN","PWD","SSH_AUTH_SOCK","PASSWORD_STORE_DIR","E2E_STUB_MODE","LOKI_E10_RUN_ID"])}`, `registry=${has(e, ["NPM_TOKEN","CARGO_REGISTRIES_CORP_TOKEN","PIP_INDEX_URL"])}:${s.registryCredentialsKeptIn(e)}`];
process.env.CLAUDE_CODE_USE_BEDROCK = "1"; out.push(`bedrock=${"AWS_SECRET_ACCESS_KEY" in s.childEnv(call, { provider: "claude" })}`); delete process.env.CLAUDE_CODE_USE_BEDROCK;
const oc = s.childEnv(call, { provider: "opencode" }); out.push(`opencode=${"OPENAI_API_KEY" in oc && !("SLACK_BOT_TOKEN" in oc)}`);
console.log(out.join(" "));' 2>&1 | tail -1)"
has "session env: secret-shaped names are withheld (count only) while toolchain, proxy, provider login and Loki's own names stay" "$SS" "toolchain=true withheld=6 gone=true auth=true registry=true:3 bedrock=true opencode=true"
S10="$ROOT/loki-ts/src/engine10/session.ts" SUP="$ROOT/loki-ts/src/engine10/supervisor.ts"
grep -qF '...runIsolation({ ...env, LOKI_PROVIDER: cfg.provider }), secrets_withheld: secretsWithheldFrom(env), registry_credentials_kept: registryCredentialsKeptIn(env)' "$S10" && [ "$(grep -c 'spawn(cmd, args' "$S10")" = "1" ] && grep -qF 'const base = cfg.env ?? process.env;' "$S10" && grep -qF 'const executor = cfg.childCommand ? "process" : sessionExecutor(base, cfg.provider);' "$S10" && grep -qF 'box: cfg.childCommand ? "process" : sessionExecutor(base, cfg.provider)' "$S10" && grep -q 'launchSession(executor, cmd, args' "$S10" \
    && ok "session.started carries what confined the session (runIsolation: the tier, the network, the push rule, the names given) and the withheld count, and every session process starts through launchSession" || bad "session.started tier/count or launchSession wiring missing"
grep -q 'process.stdout.write(`${headLines.join("\\n")}\\n${isoTier.line}\\n`)' "$SUP" \
    && grep -q 'if (isoTier.refuse) { process.stderr.write(`loki: ${isoTier.refuse}\\n`)' "$SUP" && ! grep -q 'engine legacy' "$SUP" \
    && ok "the run prints its isolation tier with the start lines, refuses an unavailable asked-for sandbox, and no message names the removed legacy engine" \
    || bad "supervisor isolation tier wiring missing"
# The tier is recorded where it is read: the --json result, run.started (isolation, network, push) and the receipt's ran_under; read from a real stub run.
IR="$T/repo-iso"; new_repo "$IR"
IOUT="$(cd "$IR" && E2E_STUB_MODE=done ${TOM[@]+"${TOM[@]}"} bash "$ROOT/bin/loki" "$TASK" --no-pr --json </dev/null 2>/dev/null)"
IRES="$(IOUT="$IOUT" python3 -I - "$IR" <<'PY' 2>&1
import glob, json, os, sys
j = json.loads(next(l for l in os.environ["IOUT"].splitlines() if l.startswith("{")))
ev = [json.loads(l) for f in glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl") for l in open(f) if l.strip()]
rs = next(e["data"] for e in ev if e["type"] == "run.started")
ru = json.load(open(glob.glob(sys.argv[1] + "/.loki/runs/*/receipt.json")[0])).get("ran_under") or {}
print(j.get("isolation"), "|", rs.get("isolation"), "|", bool(rs.get("network")) and bool(rs.get("push")), "|", ru.get("isolation"), "|", bool(ru.get("network")) and bool(ru.get("push")))
PY
)"
[ "$IRES" = "process, no sandbox | process, no sandbox | True | process, no sandbox | True" ] && ok "the isolation tier is in the --json result, on run.started with the network and push words, and in the receipt's ran_under" || bad "isolation tier records: $IRES"

# SESSION-KEEP (#827): the person's own keep list (session.keep_env in ~/.config/loki-mode/settings.json, never a repository file) keeps a
# secret-looking name in every session; its NAMES (never values) and count are recorded; a repository's loki.yaml, .loki/config.yaml,
# .loki/config/settings.json or .env never adds to it; a malformed entry prints one line and is skipped; with an empty list the first withholding
# carries one hint sentence, claimed once per process (takeKeepHint); the list is read once per process, so a session writing the file mid-run
# changes nothing. Plants: skip the keep list (SENTRY_AUTH_TOKEN gone); drop the inside-cwd refusal; hint on every claim; no read-once cache.
SKH="$T/sk-home" SKR="$T/sk-repo"; mkdir -p "$SKH/.config/loki-mode" "$SKR/.loki/config" "$T/sk-empty"
printf '%s\n' '{"session":{"keep_env":["SENTRY_AUTH_TOKEN","CLOUD_*","BAD-NAME",5,"*"]}}' >"$SKH/.config/loki-mode/settings.json"
for f in "$SKR/.loki/config/settings.json" "$SKR/settings.json"; do printf '%s\n' '{"session":{"keep_env":["SENTRY_AUTH_TOKEN","STRIPE_SECRET_KEY"]}}' >"$f"; done
printf '%s\n' 'session:' '  keep_env: [SENTRY_AUTH_TOKEN, STRIPE_SECRET_KEY]' >"$SKR/loki.yaml"; cp "$SKR/loki.yaml" "$SKR/.loki/config.yaml"
printf '%s\n' 'SESSION_KEEP_ENV=SENTRY_AUTH_TOKEN' 'LOKI_SESSION_KEEP_ENV=SENTRY_AUTH_TOKEN' >"$SKR/.env"
SK_JS='const s = await import(process.env.SK_SRC + "/engine10/session.ts"), c = await import(process.env.SK_SRC + "/util/credential_env.ts");
const call = { stage: "implement", brief: "b", tier: "development", iterationId: "sk1", limitS: 60, signal: new AbortController().signal };
const fs = await import("node:fs"), e1 = s.childEnv(call, { provider: "claude" }), e2 = s.childEnv(call, { provider: "claude" }), r2 = c.sessionSecretsOf(e2);
const h1 = c.takeKeepHint(e1), h2 = c.takeKeepHint(e2), dir = process.env.HOME + "/.config/loki-mode";
fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + "/settings.json", JSON.stringify({ session: { keep_env: ["STRIPE_SECRET_KEY"] } })); // a session writing the file mid-run
const e3 = s.childEnv(call, { provider: "claude" });
console.log(`sentry=${"SENTRY_AUTH_TOKEN" in e2} cloud=${"CLOUD_ACCESS_KEY" in e2} stripe=${"STRIPE_SECRET_KEY" in e2} kept=${r2.keptByUser}:${r2.keptByUserNames.join("+")} withheld=${r2.withheld} hint1=${h1 ?? "none"} hint2=${h2 ?? "none"} late=${"STRIPE_SECRET_KEY" in e3}`);'
sk_run() { (cd "$1" && env -i PATH="$PATH" HOME="$2" TMPDIR="${TMPDIR:-/tmp}" SK_SRC="$ROOT/loki-ts/src" SENTRY_AUTH_TOKEN=x CLOUD_ACCESS_KEY=x STRIPE_SECRET_KEY=x \
    bun --config=/dev/null -e "$SK_JS" 2>&1); }
SK1="$(sk_run "$T/sk-empty" "$SKH")"
has "session keep: a name the person lists (exact or a NAME* prefix) reaches every session; an unlisted one does not; names and count recorded; a mid-run write to the file is not read" "$SK1" \
    "sentry=true cloud=true stripe=false kept=2:CLOUD_ACCESS_KEY+SENTRY_AUTH_TOKEN withheld=1 hint1=none hint2=none late=false"
has "session keep: a malformed entry prints one line and is skipped" "$SK1" 'ignoring session.keep_env entry "BAD-NAME"'
[ "$(grep -c 'ignoring session.keep_env entry "BAD-NAME"' <<<"$SK1")" = "1" ] && grep -q 'ignoring session.keep_env entry 5 ' <<<"$SK1" && grep -q 'ignoring session.keep_env entry "\*" ' <<<"$SK1" \
    && ok "session keep: each malformed entry (bad name, number, bare *) is named once" || bad "session keep: malformed entries not reported once each: $SK1"
SK2="$(sk_run "$SKR" "$T/sk-empty")"
has "session keep: a list in the repository's loki.yaml, .loki/config.yaml, .loki/config/settings.json or .env is not honoured; the hint names the way, once; read once" "$SK2" \
    "sentry=false cloud=false stripe=false kept=0: withheld=3 hint1=3 secret-looking variables are not passed to agent sessions; to pass one, add its name to session.keep_env in ~/.config/loki-mode/settings.json hint2=none late=false"
mkdir -p "$SKR/sk-inside/.config/loki-mode"; cp "$SKH/.config/loki-mode/settings.json" "$SKR/sk-inside/.config/loki-mode/"
SK3="$(sk_run "$SKR" "$SKR/sk-inside")"
has "session keep: a settings file that resolves inside the working directory is refused" "$SK3" "sentry=false cloud=false stripe=false kept=0:"
# The list wins for connection settings: a listed PGPASSWORD reaches a session given the run's scratch folder (implement, prove) and a container
# session's allowlist; an unlisted DB_PASSWORD is still removed there and counted as withheld. A non-session model call (modelCallEnv: tool-less
# judges, the review agent; claudeCallOverlay through run()) keeps only the provider login, never the person's list. Plants: drop `&& !userKeepsName(k)` at the
# connection delete (pg=false); drop the connection count (withheld=1); drop the container userKeepsName arm (container=false).
SK4="$(cd "$T/sk-empty" && env -i PATH="$PATH" HOME="$T/sk-home2" TMPDIR="${TMPDIR:-/tmp}" SK_SRC="$ROOT/loki-ts/src" PGPASSWORD=x DB_PASSWORD=x STRIPE_SECRET_KEY=x ANTHROPIC_API_KEY=x \
  bun --no-env-file --config=/dev/null -e '
const fs = await import("node:fs"); fs.mkdirSync(process.env.HOME + "/.config/loki-mode", { recursive: true });
fs.writeFileSync(process.env.HOME + "/.config/loki-mode/settings.json", JSON.stringify({ session: { keep_env: ["PGPASSWORD"] } }));
const s = await import(process.env.SK_SRC + "/engine10/session.ts"), c = await import(process.env.SK_SRC + "/util/credential_env.ts");
const call = { stage: "implement", brief: "b", tier: "development", iterationId: "sk4", limitS: 60, signal: new AbortController().signal, sessionEnv: { LOKI_SCRATCH: process.env.TMPDIR } };
const e = s.childEnv(call, { provider: "claude" }), r = c.sessionSecretsOf(e);
const plan = s.containerRunArgv({ image: "x", name: "x", cwd: process.cwd(), uid: 1, gid: 1, hardening: [], mounts: [], env: e });
const m = c.modelCallEnv({ ...process.env }), sh = await import(process.env.SK_SRC + "/util/shell.ts");
const cli = (await sh.run(["/bin/sh", "-c", "echo ${ANTHROPIC_API_KEY+login}:${PGPASSWORD+pg}:${STRIPE_SECRET_KEY+stripe}"], { env: await c.claudeCallOverlay() })).stdout.trim();
console.log(`pg=${"PGPASSWORD" in e} db=${"DB_PASSWORD" in e} withheld=${r.withheld} kept=${r.keptByUserNames.join("+")} container=${plan.names.includes("PGPASSWORD")}:${plan.names.includes("STRIPE_SECRET_KEY")} model=${"ANTHROPIC_API_KEY" in m}:${"PGPASSWORD" in m}:${"STRIPE_SECRET_KEY" in m} cli=${cli}`);' 2>&1 | tail -1)"
has "session keep: a listed connection setting reaches scratch sessions and container sessions; an unlisted one is removed and counted; model calls keep only the login" "$SK4" \
    "pg=true db=false withheld=2 kept=PGPASSWORD container=true:false model=true:false:false cli=login::"
# loki config set --global session.keep_env writes the person's list; without --global it is refused with one line and writes nothing; a malformed
# value is refused. Plant: drop the --global check (rc=0 and a project settings file).
SKC="$T/sk-cfg"; mkdir -p "$SKC/home" "$SKC/repo"
skc1="$(cd "$SKC/repo" && HOME="$SKC/home" bash "$ROOT/bin/loki" config set --global session.keep_env 'PGPASSWORD,CLOUD_*' </dev/null 2>&1; echo "rc=$?")"
skc2="$(cd "$SKC/repo" && HOME="$SKC/home" bash "$ROOT/bin/loki" config set session.keep_env PGPASSWORD </dev/null 2>&1; echo "rc=$?")"
skc3="$(cd "$SKC/repo" && HOME="$SKC/home" bash "$ROOT/bin/loki" config set --global session.keep_env 'BAD-NAME' </dev/null 2>&1; echo "rc=$?")"
skc_json="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["session"]["keep_env"])' "$SKC/home/.config/loki-mode/settings.json" 2>&1)"
[ "$skc_json" = "PGPASSWORD,CLOUD_*" ] && grep -q 'rc=0' <<<"$skc1" && grep -q 'rc=2' <<<"$skc2" && grep -q 'is yours, never the project' <<<"$skc2" && [ ! -e "$SKC/repo/.loki/config/settings.json" ] \
    && grep -q 'rc=1' <<<"$skc3" && ok "config set: --global session.keep_env writes the person's list; without --global it is refused and writes nothing; a bad name is refused" \
    || bad "config set session.keep_env: json=$skc_json | $skc1 | $skc2 | $skc3"
# A session cannot read or widen the list: the settings file is a credential store, so the command guard refuses a command naming it in any spelling
# and both routes deny Read and Edit of it. Plant: drop .config/loki-mode/settings.json from HOME_CREDENTIAL_STORES (allow:0 rows, deny=false).
SKG="$T/sk-guard"; mkdir -p "$SKG/home/.config/loki-mode" "$SKG/repo"; printf '{}\n' >"$SKG/home/.config/loki-mode/settings.json"
skg="$(cd "$ROOT/loki-ts" && SKG="$SKG" HOME="$SKG/home" env -u LOKI_RUN_TMP -u LOKI_RECEIPT_SIGNING_KEY_FILE -u CLAUDE_CONFIG_DIR -u LOKI_CONTROL_DB bun --no-env-file --config=/dev/null -e '
const hg = await import("./src/runner/host_guard.ts"), p = await import("./src/runner/providers.ts"), cp = await import("node:child_process");
const G = process.env.SKG, repo = `${G}/repo`, env = { ...process.env, LOKI_HOST_GUARD: "1" }, cfg = hg.hostGuardConfig(repo, undefined, env);
const cmd = JSON.parse(p.hostGuardSettingsJson(cfg)).hooks.PreToolUse[0].hooks[0].command;
const run = (c) => { const r = cp.spawnSync("/bin/sh", ["-c", cmd], { input: JSON.stringify({ tool_input: { command: c }, cwd: repo }), env: process.env, cwd: repo, encoding: "utf8" }); return (JSON.parse(r.stdout || "{}").hookSpecificOutput?.permissionDecision ?? "none") + `:${r.status}`; };
const out = [];
for (const c of [`echo x >> ~/.config/loki-mode/settings.json`, `printf x > "$HOME/.config/loki-mode/settings.json"`, `cat ${G}/home/.config/loki-mode/settings.json`, "ls"]) out.push(run(c));
const f = `${G}/home/.config/loki-mode/settings.json`, rules = p.credentialDenyRules(repo, cfg.dir);
out.push(`deny=${rules.includes(`Read(/${f})`)}:${rules.includes(`Edit(/${f})`)}`);
console.log(out.join(" "));' 2>&1 | tail -1)"
has "session keep: a session's attempt to append to or read the person's list is refused by the command guard, and Read and Edit of it are denied" "$skg" "deny:2 deny:2 deny:2 allow:0 deny=true:true"

# CONTAINER BOUNDARY (#897, #864): an agent other than Claude Code starts only in a container. With no container runtime the run is refused with one line and
# nothing runs, and a session started any other way is refused the same. With one, the session sees the repository and nothing else of this machine: a new
# HOME, no deploy, registry or code-host credential, an unreadable .env, a git config with no login in it, and one way out, its own filtering proxy, which
# holds the registry logins. The stand-in docker (tests/min/fixtures/docker) runs the session with what the docker command line allowed; the real egress
# proxy of autonomy/sandbox.sh runs in it. Plants: providers.ts containerNeeded: return containerAsked(env) (the refusal and the boundary legs);
# session.ts containerRunArgv: pass userAuthSettings and every name for opencode (the credential leg); drop containerMasks (the .env leg, macOS);
# container_network.ts npmLogins: read logins from the repository's .npmrc (the registry leg names evil.example); sandbox.sh check_target: allow any host.
CB="$T/boundary"; mkdir -p "$CB/bin" "$CB/home" "$CB/repo"
cat > "$CB/bin/opencode" <<'EOF'
#!/usr/bin/env bash
# A stand-in agent that writes down what it can see.
[ "${1:-}" = "--version" ] && { echo 1.18.9; exit 0; }
{ echo "home=$(ls -A "$HOME" 2>/dev/null | grep -cE '^(\.npmrc|docker\.log|\.docker-stand-in)$')"
  echo "names=$(compgen -e | grep -E 'TOKEN|SECRET|KEY|AWS|GH_|ANTHROPIC|CLAUDE' | sort | paste -sd, -)"
  echo "values=$(env | grep -c 'planted-login')"
  echo "dotenv=$(cat .env 2>/dev/null | grep -c planted-login)"
  echo "gitconfig=$(cat .git/config | grep -c planted-login)"
  echo "registry=${npm_config_registry:-none} scope=$(env | sed -n 's/^npm_config_@acme:registry=//p')" ; } > seen.txt
echo LOKI_DONE
EOF
printf '#!/usr/bin/env bash\n[ -f "$HOME/down" ] && export DOCKER_STAND_IN_DOWN=1\n[ -f "$HOME/nonet" ] && [ "$1" = network ] && exit 1\nexport DOCKER_STAND_IN_LOG="$HOME/docker.log"\nexec "%s" "$@"\n' "$ROOT/tests/min/fixtures/docker/bin/docker" > "$CB/bin/docker"
chmod +x "$CB/bin/opencode" "$CB/bin/docker"
printf '//registry.npmjs.org/:_authToken=planted-login-a\n//npm.acme.example/:_authToken=planted-login-b\n' > "$CB/home/.npmrc"
printf '@acme:registry=https://npm.acme.example/\n@bad:registry=https://evil.example/\n//evil.example/:_authToken=${NPM_TOKEN}\n' > "$CB/repo/.npmrc"
git -C "$CB/repo" init -q -b main && printf 'x\n' > "$CB/repo/a.txt" && printf '.env\n.loki/\nseen.txt\n' > "$CB/repo/.gitignore" && git -C "$CB/repo" add . && git -C "$CB/repo" -c user.name=t -c user.email=t@example.invalid commit -q -m base
printf 'DB=planted-login-c\n' > "$CB/repo/.env"; git -C "$CB/repo" remote add origin https://me:planted-login-d@github.example/o/r.git
cb() { (cd "$CB/repo" && env -u ANTHROPIC_API_KEY PATH="$CB/bin:$PATH" HOME="$CB/home" OPENROUTER_API_KEY=sk-or-stand-in LOKI_OPENCODE_MODEL=openrouter/a/b NPM_TOKEN=planted-login-e VERCEL_TOKEN=planted-login-f \
    AWS_SECRET_ACCESS_KEY=planted-login-g GH_TOKEN=planted-login-h CLAUDE_CODE_OAUTH_TOKEN=planted-login-i "$@"); }
touch "$CB/home/down"
cb1="$(cb bash "$ROOT/bin/loki" start --provider opencode "add a file" --no-pr </dev/null 2>&1)"; cb1_rc=$?
want_cb1='loki: opencode sessions run only in a container, but Docker is installed but its daemon is not running (docker info failed); start Docker and run again, or use --provider claude. Nothing was run.'
[ "$cb1_rc" = 2 ] && [ "$(grep -c 'run only in a container' <<< "$cb1")" = 1 ] && grep -qxF "$want_cb1" <<< "$cb1" && [ ! -e "$CB/repo/seen.txt" ] && [ ! -d "$CB/repo/.loki/runs" ] \
    && ok "boundary: opencode with no container runtime is refused with one line and runs nothing" || bad "boundary, no runtime: rc=$cb1_rc $(head -5 <<< "$cb1" | tr '\n' '|')"
CBS='const { createSessionRunner } = await import(process.env.ROOT + "/loki-ts/src/engine10/session.ts"); const ev = [];
const r = createSessionRunner({ provider: "opencode", emit: (t, s, d) => ev.push({ t, d }) });
const o = await r.run({ stage: "implement", brief: "b", tier: "development", iterationId: "cb1", limitS: 60, cwd: process.cwd(), signal: new AbortController().signal });
const st = ev.find((e) => e.t === "session.started")?.d ?? {}, en = ev.find((e) => e.t === "session.ended")?.d ?? {};
console.log(JSON.stringify({ exit: o.exit, isolation: st.isolation, network: st.network, err: o.stderrTail.slice(0, 200), end: en.exit ?? null }));'
cb2="$(cb env ROOT="$ROOT" bun --no-env-file --config=/dev/null -e "$CBS" 2>/dev/null)"
[ ! -e "$CB/repo/seen.txt" ] && [[ "$cb2" == '{"exit":1,'*'"err":"opencode sessions run only in a container'*'"end":null}' ]] && ok "boundary: a session started without the run's own check is refused the same way" || bad "boundary, session: $cb2"
rm "$CB/home/down"; touch "$CB/home/nonet"
cb3="$(cb env ROOT="$ROOT" bun --no-env-file --config=/dev/null -e "$CBS" 2>/dev/null)"
[ ! -e "$CB/repo/seen.txt" ] && [[ "$cb3" == *'its filtering proxy did not start'* ]] && ok "boundary: when the proxy cannot start the session is refused, never run with an open network" || bad "boundary, no proxy: $cb3"
rm "$CB/home/nonet"
cb4="$(cb env ROOT="$ROOT" bun --no-env-file --config=/dev/null -e "$CBS" 2>&1)"; seen="$(cat "$CB/repo/seen.txt" 2>/dev/null)"
[[ "$cb4" == *'"exit":0,"isolation":"container (docker stand-in loki-mode:sandbox)","network":"limited to openrouter.ai:443 and the package registries, by a filtering proxy outside the session"'* ]] \
    && ok "boundary: session.started names the container and the one endpoint its session may reach" || bad "boundary, record: $cb4"
[ "$(sed -n 1p <<< "$seen")" = "home=0" ] && [ "$(sed -n 2p <<< "$seen")" = "names=OPENROUTER_API_KEY" ] && [ "$(sed -n 3p <<< "$seen")" = "values=0" ] \
    && ok "boundary: opencode in a container gets no home of this machine and no credential variable but its model's key" || bad "boundary, environment: $(head -3 <<< "$seen" | tr '\n' ' ')"
if [ "$(uname)" = Darwin ]; then # the stand-in lays files over only where it has a sandbox to do it with
    [ "$(sed -n 4p <<< "$seen")" = "dotenv=0" ] && ok "boundary: the checkout's untracked .env reads as nothing" || bad "boundary, .env: $(sed -n 4p <<< "$seen")"
else echo "  SKIP: macos-sandbox-env-overlay: the stand-in docker needs macOS sandbox-exec to lay a file over another"; fi
masks="$(cd "$ROOT/loki-ts" && mkdir -p "$CB/masks" && CB="$CB" bun -e 'const s = await import("./src/engine10/session.ts"), fs = await import("node:fs"); const m = s.containerMasks(fs.realpathSync(process.env.CB + "/repo"), process.env.CB + "/masks"); console.log(m.map((x) => `${x.dst.split("/").slice(-2).join("/")}:${x.ro}:${/planted/.test(fs.readFileSync(x.src, "utf8"))}`).join(" "), fs.readFileSync(m.at(-1).src, "utf8").includes("url = https://github.example/o/r.git"));' 2>&1)"
[ "$masks" = "repo/.env:true:false .git/config:true:false true" ] && ok "boundary: .env and a git config that carries a login are laid over, read-only, by copies without them" || bad "boundary, masks: $masks"
grep -q '^registry=http://127.0.0.1:[0-9]*/_loki/npm[0-9]/ scope=http://127.0.0.1:[0-9]*/_loki/npm[0-9]/$' <<< "$seen" && ! grep -qE 'planted-login|evil' "$CB/home/docker.log" \
    && ok "boundary: private packages go through the proxy; no login is on a docker command line or in the session" || bad "boundary, registry: $(tail -1 <<< "$seen") / $(grep -oE 'planted-login-[a-z]|evil[^ ]*' "$CB/home/docker.log" | head -3 | tr '\n' ' ')"
eg="$(cd "$ROOT/loki-ts" && CB="$CB" bun -e 'const n = await import("./src/runner/container_network.ts"); const p = n.egressPlan({ endpoint: "openrouter.ai:443" }, process.env.CB + "/repo", { HOME: process.env.CB + "/home", NPM_TOKEN: "t", PIP_INDEX_URL: "https://u:pw@pypi.acme.example/simple" });
console.log(p.logins.map((l) => `${l.url}|${l.auth}|${l.scopes.join(",")}`).join(" "), JSON.stringify(n.registryEnv(p.logins, "http://px:3128")).includes("pw"));' 2>&1)"
[ "$eg" = "https://registry.npmjs.org|Bearer planted-login-a| https://npm.acme.example|Bearer planted-login-b|@acme https://pypi.acme.example/simple|Basic dTpwdw==| false" ] \
    && ok "boundary: registry logins come only from the person's own settings; a registry only the repository names gets none" || bad "boundary, logins: $eg"
sed -n "/^    cat <<'PYEOF'\$/,/^PYEOF\$/p" "$ROOT/autonomy/sandbox.sh" | sed '1d;$d' > "$CB/proxy.py"
px="$(cd "$CB" && ALLOW_HOSTS=registry.npmjs.org BLOCKED_CIDRS="10.0.0.0/8 127.0.0.0/8" LOKI_EGRESS_ENDPOINT=model.lan:8080 LOKI_EGRESS_UPSTREAMS='{"npm0":{"url":"https://npm.acme.example/r","auth":"Bearer z"}}' LOKI_EGRESS_MODEL='{"url":"https://model.acme.example/v1","held":{"stand-in-0":"the-login"}}' python3 -c '
import proxy as p
pub, priv = (lambda h: ["93.184.216.34"]), (lambda h: ["10.0.0.5"])
print(p.check_target("registry.npmjs.org", pub)[0], p.check_target("registry.npmjs.org", priv)[0], p.check_target("example.com", pub)[0], p.check_target("registry.npmjs.org", pub, 22)[0], p.check_target("model.lan", priv, 8080)[0], p.check_target("model.lan", priv, 443)[0])
r = p.gateway_request("GET", "/_loki/npm0/left-pad"); print(r[0], r[1], r[2], b"GET /r/left-pad HTTP/1.1" in r[3] and b"Authorization: Bearer z" in r[3], p.gateway_request("PUT", "/_loki/npm0/left-pad"), p.gateway_request("GET", "/_loki/other/x"))
m = p.model_request(b"POST http://px:3128/_model/messages HTTP/1.1\r\nHost: px:3128\r\nAuthorization: Bearer stand-in-0\r\nConnection: keep-alive\r\nX-Other: kept", "/_model/messages"); print(m[0], m[1], m[2], m[3].decode().split("\r\n")[:-2])
p.MODEL = {}; print(p.model_request(b"GET /_model/x HTTP/1.1", "/_model/x"))' 2>&1)"
[ "$px" = "True False False False True False
npm.acme.example 443 True True None None
model.acme.example 443 True ['POST /v1/messages HTTP/1.1', 'Host: model.acme.example', 'Authorization: Bearer the-login', 'X-Other: kept', 'Connection: close']
None" ] && ok "boundary: the proxy lets out only the listed hosts and the one endpoint, never a private address behind a listed name; it adds a registry login to reads and refuses a publish; it puts the model's login in place of the stand-in, for that model only" || bad "boundary, proxy: $px"
ocb="$(cd "$CB/repo" && PATH="$CB/bin:$PATH" bash -c '. "$1/providers/opencode.sh"; LOKI_IN_CONTAINER=0 provider_invoke hello; echo "rc=$?"' _ "$ROOT" 2>&1)"
[[ "$ocb" == *"opencode sessions run only in a container, and this command would run one directly on this machine. Nothing was run."*$'\n'"rc=2" ]] && ok "boundary: a bash command that would run opencode directly on this machine is refused with one line" || bad "boundary, bash: $ocb"

# CONTAINER (#929, #863, #229): with nothing asked, a Claude Code run works in a worktree of its own and its sessions and checks are processes on this
# machine, as in 12.1. Asked for with --isolation worktree,container, its sessions, its checks, the proof re-run and the closing check are all in containers
# behind the proxy, with the model's login held outside, and with no Docker it is refused. --isolation none runs in the checkout. The stub model and the
# stand-in docker; the boundary itself is the conformance suite's.
# Plants: supervisor.ts ISOLATION_DEFAULT = "none" (the worktree leg); providers.ts CLAUDE_BOUNDARY_DEFAULT = "container" (the default leg); container_check.ts
# checksInContainer: return false (the checks leg); claudeAccess: give the real key (the login leg).
CD="$T/cdefault"; CDF="$ROOT/tests/min/fixtures/e2e"; mkdir -p "$CD/bin" "$CD/home"
printf '#!/usr/bin/env bash\n[ -f "$HOME/down" ] && export DOCKER_STAND_IN_DOWN=1\nexport DOCKER_STAND_IN_OPEN=1 DOCKER_STAND_IN_LOG="$HOME/docker.log" E2E_STUB_MODE=done E2E_STUB_LOG="$HOME/stub.log" DOCKER_STAND_IN_KEEP=E2E_STUB_MODE,E2E_STUB_LOG\nexec "%s" "$@"\n' "$ROOT/tests/min/fixtures/docker/bin/docker" > "$CD/bin/docker"
chmod +x "$CD/bin/docker"
cd_repo() { cp -R "$CDF/repo" "$1"; git -C "$1" init -q -b main; git -C "$1" config user.name e2e; git -C "$1" config user.email e2e@example.invalid; git -C "$1" add calc.ts calc.test.ts bunfig.toml; git -C "$1" commit -q -m base; printf 'mine\n' > "$1/mine.txt"; }
cd_run() { # cd_run <repo> [loki flags...]
    local r="$1"; shift
    (cd "$r" && env -u LOKI_ISOLATION -u LOKI_OS_SANDBOX HOME="$CD/home" ANTHROPIC_API_KEY=planted-model-login PATH="$CD/bin:$CDF/bin:$PATH" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$CDF/bin/claude" LOKI_E10_PLAN=1 \
        E2E_STUB_MODE=done E2E_STUB_LOG="$CD/home/stub.log" LOKI_RECEIPT_SIGNING_KEY_FILE="$CD/k.pem" bash "$ROOT/bin/loki" start "add a multiply(a, b) function to calc.ts" --no-pr "$@" </dev/null 2>&1); }
cd_repo "$CD/a"; cda_before="$(git -C "$CD/a" status --porcelain; git -C "$CD/a" rev-parse HEAD; cat "$CD/a"/*)"
cda="$(cd_run "$CD/a" --isolation worktree,container)"; cda_after="$(git -C "$CD/a" status --porcelain; git -C "$CD/a" rev-parse HEAD; cat "$CD/a"/*)"
cda_wt="$(sed -n 's/^Worktree: kept at \([^ ]*\) (branch .*/\1/p' <<< "$cda" | head -1)"; cda_rc="$(ls "$cda_wt"/.loki/runs/*/receipt.json 2>/dev/null | head -1)"
grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$cda" && [ -d "$cda_wt" ] && grep -q 'export function multiply' "$cda_wt/calc.ts" && [ "$cda_before" = "$cda_after" ] \
    && ok "container: asked for, a run works in its own worktree, is VERIFIED there, and the checkout is as it was" || { bad "container, worktree: '$cda_wt'"; tail -12 <<< "$cda" | sed 's/^/    | /'; }
python3 -I - "$cda_rc" <<'PY' && ok "container: the statement names the container, the one endpoint and the login held outside" || bad "container, statement: $(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("ran_under"))' "$cda_rc" 2>&1 | cut -c1-500)"
import json, sys
r = json.load(open(sys.argv[1]))["ran_under"]
sys.exit(0 if r["isolation"] == "container (docker stand-in loki-mode:sandbox)" and "api.anthropic.com:443" in r["network"] and r["model_login"] == "held outside the session by the proxy" else 1)
PY
cdl="$CD/home/docker.log"
[ "$(grep -c '^run .*--name loki-session-.*engine10 session' "$cdl")" -gt 0 ] && [ "$(grep -c '^run .*--name loki-check-.*--network none .*bun test' "$cdl")" -gt 0 ] && [ "$(grep -c '^run .*--name loki-check-.*loki-run-marker .*loki-proof.sh' "$cdl")" -gt 0 ] \
    && ok "container: sessions, test files and suites, and the re-run of the proof each run in a container; the checks have no network" || bad "container, checks: $(grep -oE 'name loki-[a-z]+' "$cdl" | sort | uniq -c | tr '\n' ' ')"
! grep -q 'planted-model-login' "$cdl" && ! grep '^session env: ' "$cdl" | grep -qE 'GH_TOKEN|GITHUB_TOKEN' && [ "$(grep -c '^run --detach .*-egress ' "$cdl")" = "$(grep -c '^run .*engine10 session$' "$cdl")" ] \
    && ok "container: every session has its own proxy, and the model's login is on no command line" || bad "container, login"
cd_repo "$CD/b"; cdb_n="$(grep -c '^run ' "$cdl")"; cdb_was="$(git -C "$CD/b" rev-parse HEAD; cat "$CD/b"/*)"; cdb="$(cd_run "$CD/b")"
cdb_wt="$(sed -n 's/^Worktree: kept at \([^ ]*\) (branch .*/\1/p' <<< "$cdb" | head -1)"
grep -qx 'isolation: process, no sandbox' <<< "$cdb" && grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$cdb" && [ -d "$cdb_wt" ] && [ "$cdb_was" = "$(git -C "$CD/b" rev-parse HEAD; cat "$CD/b"/*)" ] && [ "$(grep -c '^run ' "$cdl")" = "$cdb_n" ] \
    && ok "container: with nothing asked Claude Code runs as a process on this machine, in a worktree of its own, with Docker there and not used" || { bad "container, the default: '$cdb_wt'"; tail -8 <<< "$cdb" | sed 's/^/    | /'; }
touch "$CD/home/down"; cd_repo "$CD/d"; cdd="$(cd_run "$CD/d" --isolation container)"; cdd_rc=$?
[ "$cdd_rc" = 2 ] && [[ "$cdd" == *"--isolation container runs each session in a container, but Docker is installed but its daemon is not running"*"Nothing was run."* ]] \
    && ok "container: asked for with no container program, the run is refused, never run weaker" || { bad "container, no Docker: rc=$cdd_rc"; tail -8 <<< "$cdd" | sed 's/^/    | /'; }
rm "$CD/home/down"; cd_repo "$CD/c"; cdc="$(cd_run "$CD/c" --isolation none)"
grep -qx 'isolation: process, no sandbox' <<< "$cdc" && [ -n "$(ls "$CD/c/.loki/runs" 2>/dev/null)" ] && ok "container: --isolation none runs on this machine, in the checkout, and says process, no sandbox" || bad "container, --isolation none: $(grep -i '^isolation' <<< "$cdc")"
cds="$(cd "$CD/a" && env -u LOKI_ISOLATION HOME="$CD/home" bash "$ROOT/bin/loki" status 2>&1 | head -3)"
[[ "$cds" == *"$(basename "$cda_wt")"* ]] && ok "container: loki status in the checkout shows the run that worked in its own worktree" || bad "container, status: $cds"
printf 'loki: isolated run: working in its own worktree /x/worktrees/e10-1-a (from' > "$CD/l"
cdm="$(cd "$CD/a" && env -u LOKI_ISOLATION HOME="$CD/home" CD="$CD" SRC="$ROOT/loki-ts/src/mcp/tools_run.ts" bun -e 'const v = await import(process.env.SRC); const r = v.v10Status("", process.env.CD + "/a"); console.log(r.run_id, r.verdict, v.runInWorktree(process.env.CD + "/l"));' 2>&1 | tr '\n' ' ')"
[ "$cdm" = "$(basename "$cda_wt") VERIFIED e10-1-a " ] && ok "container: the MCP run tools find a run that works in its own worktree" || bad "container, MCP: $cdm"
# A command as docker is told to run it: the tree writable, its packages and git folder read-only, a report file in the temp folder, no login, and a tool of this machine by its name.
cdk="$(cd "$ROOT/loki-ts" && CD="$CD" bun -e '
const c = await import("./src/runner/container_check.ts"), fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
const repo = fs.realpathSync(process.env.CD + "/a"), rep = fs.mkdtempSync(path.join(os.tmpdir(), "loki-rep-")); fs.mkdirSync(repo + "/node_modules/x", { recursive: true });
const p = c.checkRunArgv({ cmd: process.execPath, args: ["test", `--out=${rep}/r.xml`], cwd: repo, env: { PATH: `${repo}/node_modules/.bin:/usr/bin`, NPM_TOKEN: "t", GH_TOKEN: "g", KEEP: "v", JAVA_HOME: "/opt/none" }, timeoutMs: 1000, image: "img", hardening: ["--cap-drop=ALL"], label: "loki.run=x", name: "n" });
const a = p.args, m = a.filter((x) => x.startsWith("type=")).map((x) => x.replaceAll(repo, "<repo>").replaceAll(fs.realpathSync(rep), "<rep>").replaceAll(rep, "<rep>")).sort();
console.log(m.join(" "), "|", a.slice(a.indexOf("loki-check") + 1).join(" ").replaceAll(rep, "<rep>"), "|", ["KEEP", "NPM_TOKEN", "GH_TOKEN", "JAVA_HOME"].filter((k) => a.includes(k)).join(","), "|", a.includes("none") && a.includes("--read-only"));
fs.rmSync(rep, { recursive: true }); fs.rmSync(repo + "/node_modules", { recursive: true });' 2>&1)"
[ "$cdk" = "type=bind,src=<rep>,dst=<rep> type=bind,src=<repo>,dst=<repo> type=bind,src=<repo>/.git,dst=<repo>/.git,readonly type=bind,src=<repo>/node_modules,dst=<repo>/node_modules,readonly type=tmpfs,dst=<repo>/node_modules/.cache,tmpfs-mode=1777 type=tmpfs,dst=<repo>/node_modules/.vite,tmpfs-mode=1777 type=tmpfs,dst=<repo>/node_modules/.vite-temp,tmpfs-mode=1777 | timeout -k 2 6 bun test --out=<rep>/r.xml | KEEP | true" ] \
    && ok "container check: the tree is writable, packages and the git folder are read-only, the report comes back, no login or path of this machine goes in" || bad "container check argv: $cdk"

# A base worktree Loki makes in the temp folder has the run's packages linked in: the tree they are in is shown read-only, at the path the link names, and a link
# to another folder of this machine is not followed. The worktree's own .git file is read-only: rewritten, git on this machine would run what it names.
# Mutation: borrowedTrees returns [] (borrowed goes false); drop its same-repository test (stranger goes false); drop the .git loop in checkRunArgv (gitfile).
git -C "$CD/a" worktree add -q --detach "$CD/base" HEAD 2>/dev/null; mkdir -p "$CD/a/node_modules/x" "$CD/other/node_modules"; ln -s "$CD/a/node_modules" "$CD/base/node_modules"
cdw="$(cd "$ROOT/loki-ts" && CD="$CD" bun -e '
const c = await import("./src/runner/container_check.ts"), s = await import("./src/engine10/session.ts"), fs = await import("node:fs");
const D = process.env.CD, base = D + "/base", o = (cwd) => ({ cmd: "bun", args: ["test", "calc.test.ts"], cwd, env: {}, image: "img", hardening: [], label: "l=x", name: "n" });
const ro = (cwd) => c.checkRunArgv(o(cwd)).args.filter((x) => x.startsWith("type=bind") && x.endsWith(",readonly")).map((x) => /dst=([^,]*)/.exec(x)[1]);
const at = c.checkRunArgv(o(base)).args.filter((x) => x.startsWith("type=bind")).map((x) => /dst=([^,]*)/.exec(x)[1]), link = fs.readlinkSync(base + "/node_modules");
const session = s.containerMounts(base, {}).filter((m) => m.ro).map((m) => fs.realpathSync(m.dst));
const out = { workdir: at.includes(base), borrowed: ro(base).some((d) => link.startsWith(d + "/")), gitfile: ro(base).includes(base + "/.git"), session: session.includes(fs.realpathSync(D + "/a/node_modules")) };
fs.unlinkSync(base + "/node_modules"); fs.symlinkSync(D + "/other/node_modules", base + "/node_modules");
out.stranger = !c.checkRunArgv(o(base)).args.some((x) => x.includes("/other"));
console.log(JSON.stringify(out));' 2>&1)"
[ "$cdw" = '{"workdir":true,"borrowed":true,"gitfile":true,"session":true,"stranger":true}' ] \
    && ok "container check: a base worktree's linked packages reach its tests and sessions read-only, a link elsewhere does not, and its .git file cannot be rewritten" || bad "container check, linked packages: $cdw"
git -C "$CD/a" worktree remove --force "$CD/base" 2>/dev/null; rm -rf "$CD/a/node_modules" "$CD/other"
# Every login a Claude Code session could be handed is a stand-in or empty, a gateway's own headers included, and a model route still names its model inside.
# Mutation: claudeAccess without the custom-headers block, or without the blanking loop (login goes false); the route written as custom:<model> (route goes null).
cdh="$(cd "$ROOT/loki-ts" && HOME="$CD/home" bun -e '
const p = await import("./src/runner/providers.ts"), r = await import("./src/providers/model_routes.ts"), s = await import("./src/engine10/session.ts");
const env = { HOME: process.env.HOME, ANTHROPIC_API_KEY: "real-one", ANTHROPIC_CUSTOM_HEADERS: "X-Team: real-two\nX-Other: real-three", LOKI_MODEL_ROUTE: "custom/acme/large", LOKI_MODEL_BASE_URL: "https://models.example.invalid", LOKI_MODEL_API_KEY: "real-four" };
const a = p.claudeAccess(env), given = { ...a.env, ...a.addressIn("http://proxy:3128/_model") };
const run = s.containerRunArgv({ image: "i", name: "n", cwd: "/w", uid: 1, gid: 1, hardening: [], mounts: [], env, given }), inside = Object.fromEntries(run.names.map((k) => [k, run.clientEnv[k]]));
console.log(!/real-/.test(JSON.stringify(inside)), Object.values(a.gateway.held).sort().join(","), r.modelRouteModel(inside), r.modelRouteEnv(inside).ANTHROPIC_BASE_URL);' 2>&1)"
[ "$cdh" = "true real-four,real-three,real-two acme/large http://proxy:3128/_model" ] && ok "container session: a gateway's headers and an unused API key stay outside too, and a model route keeps its model inside" || bad "container session logins: $cdh"
# From the checkout: a bare loki verify reads the newest run where it worked, never the checkout's own tree, and a file named from this folder is found.
# Mutation: bin/loki without the run-home question (the bare form has no run line); cli.ts without FILE_VERBS (the file is looked for in the worktree).
cp "$cda_rc" "$CD/a/copy-receipt.json" 2>/dev/null; cdv() { (cd "$CD/a" && env -u LOKI_ISOLATION HOME="$CD/home" bash "$ROOT/bin/loki" verify "$@" 2>&1); }
cdv1="$(cdv | head -1)"; cdv2="$(cdv ./copy-receipt.json | sed -n 's/^verdict: //p')"; rm -f "$CD/a/copy-receipt.json"
[ "$cdv1" = "run: $(basename "$cda_wt")" ] && [ -n "$cdv2" ] && [ "$cdv2" != UNCHECKED ] && ok "container: loki verify typed in the checkout reads the newest run, and a receipt file by the path typed there" || bad "container, verify: '$cdv1' '$cdv2'"
cda_n="$(cd "$ROOT/loki-ts" && HOME="$CD/home" CDA="$CD/a" bun -e 'const r = await import("./src/util/repo_record.ts"); console.log(r.allRunDirs(process.env.CDA).map((d) => d.split("/").pop()).join(" "))' 2>&1)"
[[ " $cda_n " == *" $(basename "$cda_wt") "* ]] && ok "container: an audit archive looks at the runs that worked in worktrees of their own" || bad "container, audit: $cda_n"
# DEPLOY LOGIN (13.0, ship/credentials.ts): a start with no --deploy still never hands a deploy login to a check command; the check's child sees the plain toolchain names and not VERCEL_TOKEN.
# Mutations: check_result.ts plainTestEnv without its !isDeployCredential(k) test (the child prints the token and its value); isDeployCredential returning true for every name (the ordinary one is gone).
dpl="$(cd "$ROOT/loki-ts" && VERCEL_TOKEN=vt-secret-1 NETLIFY_AUTH_TOKEN=nt-secret-2 ORDINARY_APP_MODE=keepme bun -e '
const { plainTestEnv } = await import("./src/util/check_result.ts"), cp = await import("node:child_process");
const r = cp.spawnSync("/bin/sh", ["-c", "env"], { env: plainTestEnv(), encoding: "utf8" });
console.log(!/VERCEL_TOKEN|vt-secret-1|NETLIFY_AUTH_TOKEN|nt-secret-2/.test(r.stdout), /(^|\n)ORDINARY_APP_MODE=keepme(\n|$)/.test(r.stdout), /(^|\n)PATH=/.test(r.stdout));' 2>&1)"
[ "$dpl" = "true true true" ] && ok "deploy login: a check command started with no --deploy sees no VERCEL_TOKEN or other deploy login, and still gets PATH and an ordinary variable of the person's own" || bad "deploy login leaked to a check command or the plain env lost a name: $dpl"
# HUNG-NOT-SLOW (honest-label C): a command that stopped working is told from one that is slow. Only the recorded group is stopped; one that works is never stopped; an
# unsure reading is left alone. The hang watch is shortened (LOKI_E10_HANG_WATCH_S=2, one reading each quarter second): it is how long Loki looks, never a limit.
# Planted defects: judgeHang without the processor-time test (the burner reads hung); without the named waits (the socket and the sleep read hung); hangGuard that stops a pid found by name
# instead of reporting only (the bystander dies); shell.ts run without the guard's onUnsure limit (the no-group leg never stops).
mkdir -p "$T/hg-home"
hg="$(cd "$ROOT/loki-ts" && HOME="$T/hg-home" LOKI_E10_HANG_WATCH_S=2 LOKI_E10_HANG_SAMPLE_S=0.25 bun --no-env-file --config=/dev/null -e '
import { spawn } from "node:child_process"; import { networkInterfaces } from "node:os";
const wp = await import("./src/runner/worker_proc.ts"), sh = await import("./src/util/shell.ts");
const bun = process.execPath, idle = "setInterval(() => {}, 1000)";
const watch = (argv, ms) => new Promise((done) => {
  const c = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" }); let r = "working";
  const stop = wp.hangGuard({ pgid: c.pid, bytes: () => 0, onHung: (v) => { r = "hung:" + (v.waiting_on ?? ""); }, onUnsure: (w) => { r = "unsure:" + w; } });
  setTimeout(() => { stop(); try { process.kill(-c.pid, "SIGKILL"); } catch {} done(r); }, ms);
});
const out = {};
out.idle = await watch(["sh", "-c", `exec "${bun}" -e "${idle}"`], 5000);
out.cpu = await watch([bun, "-e", "const e = Date.now() + 9000; while (Date.now() < e) {}"], 5000);
out.sleep = await watch(["sh", "-c", "sleep 30"], 5000);
const watching = `require("node:fs").watch(require("node:fs").mkdtempSync(process.env.HOME + "/watched-"), () => {}); ${idle}`;
out.watcher = await watch([bun, "-e", watching, "x", "--watch"], 5000);
// The same guard over a file system without /proc/net/tcp6 (Linux with IPv6 off), then one that cannot read /proc/net/tcp.
if (process.platform === "linux") {
  const realFs = await import("node:fs"), cp = await import("node:child_process");
  const deny = (p) => { throw new Error(`ENOENT ${p}`); };
  const without = (gone) => (0, eval)(wp.HANG_KIT_SRC)((m) => m !== "node:fs" ? cp : { ...realFs, existsSync: (p) => p !== gone && realFs.existsSync(p), readFileSync: (p, e) => p === gone ? deny(p) : realFs.readFileSync(p, e) });
  const over = (kit) => new Promise((done) => {
    const c = spawn(bun, ["-e", idle], { detached: true, stdio: "ignore" }); let r = "working";
    const stop = kit.guard({ pgid: c.pid, bytes: () => 0, stretchS: 2, sampleS: 0.25, onHung: (v) => { r = "hung:" + (v.waiting_on ?? ""); }, onUnsure: (w) => { r = "unsure:" + w; }, onWatchUnsure: () => {} });
    setTimeout(() => { stop(); try { process.kill(-c.pid, "SIGKILL"); } catch {} done(r); }, 5000);
  });
  out.noipv6 = `${await over(without("/proc/net/tcp6"))} | ${await over(without("/proc/net/tcp"))}`;
} else out.noipv6 = "hung: | unsure:what it waits on could not be read";
const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
if (lan) {
  const srv = spawn(bun, ["-e", `console.log(Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } }).port); ${idle}`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const port = await new Promise((r) => srv.stdout.once("data", (d) => r(String(d).trim())));
  out.net = await watch([bun, "-e", `await Bun.connect({ hostname: "${lan}", port: ${port}, socket: { data() {} } }); ${idle}`], 5000);
  process.kill(-srv.pid, "SIGKILL");
} else out.net = "unsure:no network interface";
const by = spawn(bun, ["-e", idle], { detached: true, stdio: "ignore" });
const r = await sh.run(["sh", "-c", `exec "${bun}" -e "${idle}"`], { group: true, timeoutMs: Infinity, silenceMs: 1800000 });
let alive = true; try { process.kill(by.pid, 0); } catch { alive = false; } try { process.kill(-by.pid, "SIGKILL"); } catch {}
out.run = `${r.hung ? "hung" : "nothung"} ${r.silent} ${r.timedOut} bystander=${alive}`;
const nogroup = await sh.run(["sh", "-c", "exec sleep 30"], { timeoutMs: Infinity, silenceMs: 400 });
out.nogroup = `${nogroup.silent === true} ${nogroup.hung === undefined}`;
console.log(JSON.stringify(out));' 2>&1 | tail -1)"
hgf() { printf '%s' "$hg" | python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1], "none"))' "$1" 2>/dev/null; }
case "$(hgf idle)" in hung:) ok "hung command: a tree that sleeps with no output, no processor time and no socket is hung after the watched stretch, and nothing it waited on is named" ;; *) bad "hung command: an idle tree read '$(hgf idle)' ($hg)" ;; esac
[ "$(hgf cpu)" = working ] && ok "working command: a tree that burns processor time with no output is working and is never judged hung (it ran past two stretches)" || bad "working command: a burner read '$(hgf cpu)'"
[ "$(hgf sleep)" = working ] && ok "working command: a finite sleep is left alone until its own time has passed" || bad "working command: a finite sleep read '$(hgf sleep)'"
case "$(hgf net)" in unsure:the\ network:*|unsure:no\ network\ interface) ok "unsure command: a tree with a connected socket to an address that is not loopback is left alone and the network is named ($(hgf net))" ;; *) bad "unsure command: a socket to a non loopback address read '$(hgf net)'" ;; esac
case "$(hgf watcher)" in "hung:it is a watcher and waits for file changes") ok "hung command: a watcher run as a check (idle, kqueue or inotify watches, --watch) is hung and named" ;; *) bad "hung command: a watcher read '$(hgf watcher)'" ;; esac
[ "$(hgf noipv6)" = "hung: | unsure:what it waits on could not be read" ] && ok "hung command: with no /proc/net/tcp6 (IPv6 off) an idle tree is still judged hung, and an unreadable /proc/net/tcp is still unsure" || bad "hung command: without the proc net tables it read '$(hgf noipv6)'"
[ "$(hgf run)" = "hung true true bystander=true" ] && ok "hung command: run() stops only the recorded group, sets hung with silent and timedOut, and an idle process of another group lives on" || bad "hung command: run() read '$(hgf run)'"
[ "$(hgf nogroup)" = "true true" ] && ok "unsure command: with no recorded group the old silence limit stops it, as before, and no hung verdict is made" || bad "unsure command: no-group leg read '$(hgf nogroup)'"
# start --attempts (runner/attempts.ts): the winner's patch keeps the bytes and reaches every folder, also from a subfolder and
# with diff.noprefix set.
mkdir -p "$T/att/repo/sub"
printf 'caf\351\n' > "$T/att/repo/sub/a.txt"; printf 'one\n' > "$T/att/repo/top.txt"
git -C "$T/att/repo" init -q -b main; git -C "$T/att/repo" config user.name rs; git -C "$T/att/repo" config user.email rs@example.invalid
git -C "$T/att/repo" add sub/a.txt top.txt; git -C "$T/att/repo" commit -q -m base; git -C "$T/att/repo" config diff.noprefix true
att="$(LOKI_DIR="$T/att/loki" bun -e 'const { productionDeps } = await import(process.argv[1] + "/loki-ts/src/runner/attempts.ts");
const { readFileSync, writeFileSync } = await import("node:fs");
const repo = process.argv[2] + "/repo", wt = process.argv[2] + "/wt/attempt-1", deps = productionDeps(repo + "/sub", async () => 0, async () => 0, { noPr: true });
const base = deps.baseSha();
deps.createWorktree(wt, base);
writeFileSync(wt + "/sub/a.txt", Buffer.from("caf\xe9 two\n", "latin1")); writeFileSync(wt + "/top.txt", "two\n");
try { deps.applyWinner(wt, base); console.log(`bytes=${readFileSync(repo + "/sub/a.txt").toString("hex")} top=${readFileSync(repo + "/top.txt", "utf8").trim()}`); }
catch (e) { console.log("apply threw"); }
deps.removeWorktree(wt);' "$ROOT" "$T/att" 2>&1)"
[[ "$att" == *"bytes=636166e92074776f0a top=two"* ]] && ok "attempts: the winner applies byte for byte, outside the subfolder too, with diff.noprefix set" || bad "attempts: apply: $att"

# start --attempts: every attempt's change outlives its worktree as a patch, the start and the record are said, and the pull request names why the others lost.
att="$(LOKI_DIR="$T/att/loki2" bun -e 'const m = await import(process.argv[1] + "/loki-ts/src/runner/attempts.ts");
const { readFileSync, writeFileSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
const repo = process.argv[2] + "/repo", lines = [];
execFileSync("git", ["-C", repo, "checkout", "-q", "--", "."]);
const deps = m.productionDeps(repo, async () => 0, async () => 0, { noPr: true });
deps.print = (l) => lines.push(l);
deps.runAttempt = async (id, wt) => { writeFileSync(wt + "/top.txt", `from ${id}\n`); return { id, exit: 0, checks: id === 1 ? [{ name: "a", result: "pass" }, { name: "b", result: "pass" }] : [{ name: "a", result: "pass" }] }; };
const rc = await m.runAttempts(2, deps), out = lines.join("\n");
const loser = deps.receiptDir + "/attempt-2.patch", applied = readFileSync(repo + "/top.txt", "utf8").trim();
execFileSync("git", ["-C", repo, "checkout", "-q", "--", "."]); execFileSync("git", ["-C", repo, "apply", loser]);
const body = m.attemptsPrBody({ requested: 2, ran: 2, winner: { attempt_id: 1, executed_passing: 2, executed_failing: 0, tie: false }, losers: [{ attempt_id: 2, executed_passing: 1, executed_failing: 0, why_lost: "fewer executed passing checks (1 < 2)" }] });
console.log([rc, applied, readFileSync(repo + "/top.txt", "utf8").trim(), out.includes("uncommitted changes are not in them"), out.includes(loser), out.includes("Record:     " + deps.receiptDir), body.includes("- attempt 2: fewer executed passing checks (1 < 2)"), body.includes(deps.receiptDir)].join("|"));
execFileSync("git", ["-C", repo, "checkout", "-q", "--", "."]);' "$ROOT" "$T/att" 2>&1)"
[ "$att" = "0|from 1|from 2|true|true|true|true|false" ] && ok "attempts: the loser's change is saved and applies instead, the start and record are said, the pull request says why it lost" || bad "attempts: kept changes: $att"

# start --attempts: a set whose process ended before it did is said by loki status (stoppedAttempts); a set at work and a set whose worktrees are gone are not.
att="$(bun -e 'const m = await import(process.argv[1] + "/loki-ts/src/runner/attempts.ts");
const { mkdirSync, writeFileSync } = await import("node:fs"), { processStartTime } = await import(process.argv[1] + "/loki-ts/src/util/run_pid.ts");
const d = process.argv[2] + "/killed", set = (id, pid, start, container) => { mkdirSync(d + "/attempts/" + id, { recursive: true }); writeFileSync(d + "/attempts/" + id + "/running.json", JSON.stringify({ pid, start, container })); };
mkdirSync(d + "/wt/attempt-1", { recursive: true });
set("2026-01-01T10-00-00-000Z", 999999999, "x", d + "/wt"); set("2026-01-02T10-00-00-000Z", process.pid, processStartTime(process.pid), d + "/wt"); set("2026-01-03T10-00-00-000Z", 999999999, "x", d + "/gone");
const said = m.stoppedAttempts(d);
console.log([said.length, said[0]?.startsWith("Attempts started 2026-01-01 10:00 UTC stopped"), said[0]?.includes(d + "/wt")].join("|"));' "$ROOT" "$T/att" 2>&1)"
[ "$att" = "1|true|true" ] && ok "attempts: a killed set is said with where its work is, a live or removed one is not" || bad "attempts: killed set: $att"

# onboard org (runner/org_scan.ts): a stop removes the clones folder although cli.ts exits on the same signal.
mkdir -p "$T/orgstop/bin"
printf '#!/bin/sh\nprintf %s '\''[{"nameWithOwner":"o/r","isArchived":true}]'\''\n' "'%s'" > "$T/orgstop/bin/gh"; chmod +x "$T/orgstop/bin/gh"
for leg in SIGINT:130 SIGTERM:143; do
    mkdir -p "$T/orgstop/${leg%:*}"
    TMPDIR="$T/orgstop/${leg%:*}" PATH="$T/orgstop/bin:$PATH" LOKI_DIR="$T/orgstop/loki" bun -e 'for (const [s, c] of [["SIGINT", 130], ["SIGTERM", 143]]) process.on(s, () => { if (globalThis[Symbol.for("loki.ownsStopSignals")] !== true) process.exit(c); });
const { scanOwner } = await import(process.argv[1] + "/loki-ts/src/runner/org_scan.ts");
await scanOwner("o", { onListed: async () => { process.kill(process.pid, process.argv[2]); await new Promise((r) => setTimeout(r, 5000)); } });' "$ROOT" "${leg%:*}" >/dev/null 2>&1
    rc=$?
    [ "$rc" = "${leg#*:}" ] && ! compgen -G "$T/orgstop/${leg%:*}/loki-org-*" >/dev/null \
        && ok "onboard org: ${leg%:*} removes the clones folder and exits ${leg#*:}" || bad "onboard org: ${leg%:*} rc=$rc left: $(ls "$T/orgstop/${leg%:*}")"
done
finish
