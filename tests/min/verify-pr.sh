#!/usr/bin/env bash
# loki verify-pr (loki-ts/src/commands/verify_pr.ts, contrib/verify_pr_f2p.ts, scripts/verify-pr-sandbox.sh, .github/workflows/loki-verify-pr.yml).
# New suite: no suite tested verify-pr after its unit tests were deleted in 5bacd9a02a. Hermetic: docker and gh are stubs, nothing reaches
# the network, and the CLI runs from loki-ts/src in a throwaway HOME.
#   rules     T1-T8 through judgePr with a fake sandbox (tests/min/fixtures/verify-pr.ts): TESTED from the pull request's own tests (exit 5,
#             never VERIFIED), a base failure that only says something the pull request adds is missing does not count (#840), nor a file
#             that could not load; one suite subset rule for TESTED and VERIFIED, never on an empty report; a trusted issue check that
#             fails stays NOT PROVEN; runner config, deleted tests, an install or image that fails (BLOCKED)
#   hands     H1a-H1w the ways a pull request can reach the test that proves it (the named test, helpers, fixtures, snapshots, setup files,
#             symlinks and the folders they lead to, test script, bin, babel key, import map, lockfile, node_modules, report file names) and a
#             branch that is only behind; M1-M2 what is read from GitHub; G1 .gitattributes cannot change the export;
#             H3a-H3r loki-test fences in the issue and its comments; U1-U6 the ready-to-paste suggestion
#   helpers   P1-P8 image pick, install plans (scripts off, lockfile only, Yarn 2 and no lockfile refused, pip with each package alone when the set fails), P12-P16 image version, language from the tests, patches, groups, runner config; own test groups;
#             C1-C5 the check run text and conclusions, the result file read as data, the init workflow, what a result does not show;
#             R1 report parsing; F1-F8 the check is red only when a test fails (failed), F9 the same through reseal --from
#   sandbox   S1-S9 the container argv (nobody-owned tmpfs, no network for checks, dependencies read-only, install mode), no token in the
#             docker client's environment, a setup failure is ERROR, the pinned image pulled once and LOKI_VPR_IMAGE never pulled,
#             a package manager kept for test scripts, a Python src folder on the path
#   cli       FIT1-FIT9 what init says the check can run; L1-L6 help, no experimental gate, init in a scratch repository and its default-branch warning, reseal --from (neutral TESTED, --require-verified, a refused
#             post is a warning, the posted body, a result for another commit)
#   servers   V1-V6 host confusion, GH_HOST, the scoped fetch header, private packages, the generated file; K1-K4 the CLI against a git that stands in
#             for a private server: a planted token is in the fetch's header and nowhere else, refusals in plain words, GH_HOST; N1-N3 the server
#             workflow (self-contained, two jobs and the queue job, the hand-over without artifacts); N4-N6 init --runs-on on github.com;
#             I1-I4 init --link
#   history   HIST1-HIST6 (#917) the replay of merged pull requests: which are picked, one result each, the wrong-hold and NOT PROVEN counts, no
#             number for a wrong VERIFIED, the expected time before the start, one replay at a time
#   first error E1-E8 (E1b-E1e, E2b, E2c, E4b, E7b, E7c: 2026-12-19 review) the first error of a run that failed on the pull request (whose, cleaned, labelled, never a verdict) and external_id; NET1-NET4 what
#             the check sends to Loki's makers: nothing (plan 11.250.0 item 4, its N2 and N3; N1-N6 here are the server files)
#   github    W1-W5 the reusable workflow: workflow_call only, no pull_request_target, read-only verify job, report job with checks: write
#             only and no checkout, no expression inside a run script; Q1-Q5 the merge queue job; D1 the docs file; release.sh bumps both new files
#
# Planted defects used to prove this suite can fail (2026-12-17, each planted alone, run, restored from the commit, rerun green):
#   P1 addedNamesIn ignored (a missing added name counts)      -> T2, T3 red     P8 TESTED posts success                    -> C1, L4, L4b, L5b red
#   P2 a file that could not load counts as a base failure     -> T4 red         P9 runner config guard off for own tests   -> T8 red
#   P3 an empty suite report is a subset                       -> T6d red        P10 docker client gets the caller's env    -> S4 red
#   P4 issue path suite rule (was strict, now shared)          -> T7b red        P11 npm ci without --ignore-scripts        -> P3 red
#   P5 own tests replace a trusted issue check                 -> T7, T7b, T7c   P12 a result for another commit accepted   -> C1, L6 red
#   P6 /work tmpfs without uid/gid/mode                        -> S1 red         P13 LOKI_VPR_IMAGE pulled when missing     -> S6 red
#   P7 setup failure marker ignored                            -> S5 red
#   Q2 TESTED exits 0 -> T1; Q3 base passing counts -> T5; Q4 head failing accepted -> T5c; Q5 deleted tests ignored -> T8b, T9;
#   Q6 a failed install is a verdict -> T8d; Q7 no lockfile installs anyway -> P4; Q8 Yarn 2 allowed -> P5; Q9 pnpmfile runs -> P6;
#   Q10 pip builds sdists -> P7; Q11 a bad result file accepted -> C3, L6b; Q12 a refused post fails the job -> L5; Q13 init commits -> L3;
#   Q14 symlink refusal off -> T10; Q15 own files from the two-commit diff -> T9; W-a a pull_request_target trigger -> W1;
#   W-b the verify job can write -> W2; W-c the report job checks out -> W3; W-d an expression inside a run script -> W3, W4.
# H1h-H1w, M1, M2, G1, H3j-H3r, C1b, U4-U6, L3d-L3f, L4c, V1-V7, K1-K4, N1-N3 and I1-I4 were written 2026-12-19 and run the same day:
# 153 of 153 on 9006432a47. Of those, V5, V5b, N1, N2 and I3 were later seen red when the rule each one pins was changed on purpose
# (init --runs-on on github.com, the merge_group trigger and queue job); for the rest, red was not seen.
#   Legs written 2026-12-19 for 11.249.0 (rel-11249), each run and each seen red by one planted defect, restored from its commit, rerun green:
#   F1-F8 and C1, C5 red only when a test fails (every NOT PROVEN neutral -> F4, F5, F6, F8, C1; failed dropped in readResultFile -> F8, F9;
#   failed set on own-test refusals -> F1, F2, F3; "not failing on base" for "passed on base" -> F4c; does-not-show block removed -> C5;
#   removed test script grey -> F6; issue check failing grey -> F5); FIT1-FIT9 what init says the check can run (installPlan skipped ->
#   FIT1-FIT4, FIT6; skipped files dropped -> FIT1, FIT5; private-registry reading dropped -> FIT6); N4-N6 init --runs-on on github.com
#   (refusal restored, or --runs-on ignored -> N4, N5); Q1-Q5 merge queue (queue condition dropped in either file, a checkout added to the
#   queue job -> Q2; merge_group left out of the caller -> V5, Q1; report loses its pull_request condition -> Q3); D1 the docs file equals
#   what init writes (docs edited, or initWorkflow edited -> D1).
#   Review fixes, 2026-12-19: G2 (behind branch grey), G3a/G3b (script removal red only for a package whose package.json is in the pull
#   request and still on head), G4a-G4c (long or cut file list), G5/G5b (refusal names its folder; only staged .npmrc read), G7-G7c (a file that
#   passed tests on base and cannot load is red; wording), G8-G10 (docs), G9 (control characters). Each was red on the code before the fix
#   (stash of loki-ts/src: F5, G2, G3a, G3b, G7, G7c, FIT6, G4a, G4b, G5, G5b, G9 red), green after. F5 now pins the ruling: an issue check
#   that still fails is grey; FIT6 now pins "may be blocked if a package needs it" for a token variable.
#   Existing legs changed because the rule changed: T5c (own tests red on head is now the container reason, not "fail on the pull request
#   itself"), C1 (NOT PROVEN is neutral unless failed), I3 (--runs-on x is no longer refused on github.com, so a bad label is the refusal),
#   V5, V5b, N1, N2, N4, N5 (the caller and the server file gain merge_group, and the server file a third job).
#   11.250.0 lane A, 2026-12-19, each planted alone in a committed tree, seen red, restored: the line taken from base instead of head -> E1-E4, E6;
#   'collection failure' kept as the error -> E1b; the first output line -> E2; no cleaning -> E1b, E2-E4, E8; a quoted "No module named" counts, or
#   the pull request's own files not looked at -> E4; FAILED dropped -> E5, E7; the check's words read from the error text -> E6; a suite error that
#   is also on base -> E7; a saved first error trusted -> E8; LOKI_TELEMETRY_DISABLED removed from the reusable workflow -> NET3; CI no longer turns
#   reports off in autonomy/telemetry.sh -> NET2 (now the explicit workflow opt-out); a neutral queue response in the reusable file -> W7. NET1 is the control.
#   Its review, the same day, each planted alone and seen red: only the matcher's name shown -> E1c, E1e, E2b; values read from the stack -> E1c;
#   pytest's first "E" line, or jest's "unexpected token" line, kept -> E1d; bun's first error, or another test's -> E1e; a usage banner, a package
#   manager's closing line, tsc or "program: error:" read wrongly -> E2b; cut output read -> E2c; the end of the output called the first error -> E2;
#   a removed module blamed on the container, or a behind branch -> E4b; the red test not preferred -> E7, E7b; a test's name raw in Why or Notes, or a
#   cut line that leaves its code open -> E7c (T6c); a saved test name trusted -> E8; no --max-output, or the cut not passed on -> S5b; "This Hub" back in
#   the docs -> NET4.
source "$(dirname "$0")/lib.sh"
if [ "${1:-}" = --enterprise-merge ]; then
    [ "$#" = 1 ] && [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] && [ -n "${LOKI_ENTERPRISE_MERGE_ADMISSION:-}" ] &&
        [ -n "${LOKI_ENTERPRISE_MERGE_REPORT:-}" ] && [ -n "${LOKI_ENTERPRISE_MERGE_WORK:-}" ] || exit 2
    ROOT="$ROOT" bun --no-install --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-group.ts" "$T/event.json" --enterprise-merge
    exit "$?"
fi

# `bash tests/min/verify-pr.sh --rehearsal`: our own rehearsal of the combined revision before merging and of an interrupted queue request. It needs
# Docker and the pinned oven/bun image (pulled when absent, and then removed). GitHub is stood in from local repositories; the commits, merges,
# containers, checks and process kills are real. It ends with a table of what was measured.
if [ "${1:-}" = --rehearsal ]; then
    need bun
    need git
    need docker
    cd "$ROOT" || exit 2
    echo "REHEARSAL (our own, on synthetic data; not a customer's)"
    image="oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4" pulled=0
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        docker pull -q "$image" >/dev/null || { bad "the check image could not be pulled: nothing was measured"; finish; exit $?; }
        pulled=1
    fi
    mkdir -p "$T/group" "$T/queue/home"
    : > "$T/table"
    part() { # <name> <command...>
        local name="$1" rc; shift
        "$@" > "$T/$name.log" 2>&1; rc=$?
        grep '^REHEARSAL' "$T/$name.log" >> "$T/table"
        if [ "$rc" = 0 ] && grep -q '^REHEARSAL' "$T/$name.log"; then ok "$name rehearsal"
        else bad "$name rehearsal exited $rc"; tail -20 "$T/$name.log" | cut -c1-600 | sed 's/^/    | /'; fi
    }
    part group env ROOT="$ROOT" TMPDIR="$T/group" LOKI_VPR_IMAGE="$image" GIT_CONFIG_NOSYSTEM=1 \
        bun --no-install --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-group.ts" "$T/group/event.json" --rehearsal
    part queue env HOME="$T/queue/home" TMPDIR="$T/queue" SHIP_LEGS=J22r GIT_CONFIG_NOSYSTEM=1 \
        bun --no-install --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/ship.ts" "$ROOT" "$T/queue"
    [ "$pulled" = 0 ] || docker rmi "$image" >/dev/null || bad "the pulled image was not removed"
    printf '\n%-52s | %-52s | %s\n' "measured" "result" "sample"
    awk -F'\t' '{ printf "%-52s | %-52s | %s\n", $2, $3, $4 }' "$T/table"
    finish
    exit $?
fi

need bun
need git
need python3
cd "$ROOT" || exit 2
if [ "${1:-}" = rehearsal ]; then
    # The rehearsal (#tests/min/fixtures/attest-forge.ts --rehearsal): real containers, a real Hub on SQLite and Postgres, both SDKs and the real webhook
    # receiver, over a stand-in GitHub. Asked for by name only: it needs Docker. It removes what it made.
    need docker; need node; need jq
    [ -d "$ROOT/loki-ts/node_modules/@sigstore/mock" ] || { echo "rehearsal: run 'bun install --cwd loki-ts --frozen-lockfile' first" >&2; exit 2; }
    PGBIN="$(_min_postgres_bin)" || { echo "rehearsal: no initdb and pg_ctl" >&2; exit 2; }
    # verify-pr installs pytest for the project under test with pip inside a container. So that no container needs the network, the image carries the
    # wheels and tells pip to use only them: the pinned Python image plus pytest from PyPI.
    base="python:3.12-bookworm@sha256:1881c05f01b230414fa4b1fc23f0ac4890a34d1ebdfddbf8e06324dc0bf02ff3"
    image="loki-rehearsal:$$" had_base=1 pgdir="" pguser=()
    _rehearsal_cleanup() {
        [ -z "$pgdir" ] || { "${pguser[@]}" "$PGBIN/pg_ctl" -D "$pgdir/data" -m immediate stop >/dev/null 2>&1; "${pguser[@]}" rm -rf -- "$pgdir"; }
        docker image rm "$image" >/dev/null 2>&1
        [ "$had_base" = 1 ] || docker image rm "$base" >/dev/null 2>&1
        _min_cleanup
    }
    trap _rehearsal_cleanup EXIT
    docker image inspect "$base" >/dev/null 2>&1 || { had_base=0; docker pull -q "$base" >/dev/null || { echo "rehearsal: cannot pull $base" >&2; exit 2; }; }
    mkdir -p "$T/image/wheels"
    python3 -m pip download -q --only-binary=:all: --python-version 3.12 --implementation cp --platform manylinux2014_x86_64 -d "$T/image/wheels" pytest==8.4.2 ||
        { echo "rehearsal: cannot download pytest" >&2; exit 2; }
    printf 'FROM %s\nCOPY wheels /wheels\nRUN pip install -q --no-index --find-links /wheels pytest==8.4.2 && chmod -R a+rX /wheels\nENV PIP_NO_INDEX=1 PIP_FIND_LINKS=/wheels\n' "$base" > "$T/image/Dockerfile"
    docker build -q -t "$image" "$T/image" >/dev/null || { echo "rehearsal: cannot build the test image" >&2; exit 2; }
    # initdb refuses root: as root the database runs as the postgres account, in a folder of its own that is removed above.
    pgdir="$(mktemp -d /tmp/loki-min-pg.XXXXXX)" || exit 2
    if [ "$(id -u)" = 0 ]; then chown postgres "$pgdir" || exit 2; pguser=(setpriv --reuid=postgres --regid=postgres --clear-groups --); else pguser=(env); fi
    port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
    ( cd / && "${pguser[@]}" "$PGBIN/initdb" -D "$pgdir/data" -A trust -U loki --locale=C -E UTF8 >/dev/null &&
        "${pguser[@]}" "$PGBIN/pg_ctl" -D "$pgdir/data" -l "$pgdir/log" -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off" -w start >/dev/null </dev/null ) ||
        { echo "rehearsal: could not start Postgres" >&2; exit 2; }
    "$PGBIN/psql" -q "postgres://loki@127.0.0.1:$port/postgres" -c 'create database rehearsal' >/dev/null || exit 2
    echo "TEST: rehearsal (our own, synthetic data, stand-in GitHub and Sigstore)"
    mkdir -p "$T/re"
    LOKI_VPR_IMAGE="$image" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/attest-forge.ts" "$ROOT" "$T/re" --rehearsal "postgres://loki@127.0.0.1:$port/rehearsal" > "$T/re.log" 2>&1
    while IFS= read -r l; do case "$l" in "  judged "*) echo "$l" ;; "PASS "*) ok "${l#PASS }" ;; "FAIL "*) bad "${l#FAIL }" ;; esac; done < "$T/re.log"
    grep -qx 'REHEARSAL-DONE' "$T/re.log" || { bad "the rehearsal did not finish"; tail -15 "$T/re.log" | sed 's/^/    | /'; }
    if [ -f "$T/re/rehearsal-rows.tsv" ]; then
        printf '\n| Measured (one run) | Result |\n|---|---|\n'
        while IFS=$'\t' read -r k v; do printf '| %s | %s |\n' "$k" "$v"; done < "$T/re/rehearsal-rows.tsv"
    fi
    finish
    exit "$?"
fi
echo "TEST: loki verify-pr"
export LOKI_NO_COMPLETIONS=1 TMPDIR="$T/tmp"
mkdir -p "$T/tmp" "$T/bin" "$T/fx"
unset GH_HOST GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
unset LOKI_VPR_IMAGE LOKI_VPR_MEMORY LOKI_VPR_CPUS LOKI_VPR_DISK LOKI_VPR_TIMEOUT
L() { bun --no-env-file --config=/dev/null "$ROOT/loki-ts/src/cli.ts" "$@"; }

# ---- rules and helpers (the fixture prints PASS/FAIL lines) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr.ts" "$ROOT" "$T/fx" 2>&1)"; rc=$?
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    runner_results=('roster|  PASS: runner matrix includes all released PR compatibility entries' 'finished|VPR-DONE')
    for runner in bun jest pytest vitest; do
        runner_results+=("${runner}_blocked|  PASS: $runner missing base installation blocks before testing"
            "${runner}_empty|  PASS: $runner cannot count zero collected tests as a pass")
        for scenario in correct wrong missing; do
            runner_results+=("${runner}_${scenario}_base|  PASS: $runner compares base and head with the same base dependency snapshot for $scenario"
                "${runner}_${scenario}|  PASS: $runner distinguishes proof, a wrong fix, and missing baseline evidence for $scenario")
        done
    done
    for unsupported in "go|go test ./..." "maven|mvn -B test" "gradle|./gradlew test" "dotnet|dotnet test"; do
        runner_results+=("unsupported_${unsupported%%|*}|  PASS: ${unsupported#*|} gives unsupported runner setup guidance without sandbox execution")
    done
    _min_enterprise_gate RUNNER_MATRIX "$rc" "$res" "${runner_results[@]}"
fi
[ "$rc" = 0 ] || bad "the verify-pr fixture exited $rc"
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'VPR-DONE' <<< "$res" || { bad "the verify-pr fixture did not finish"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- unsteady tests kept per repository, the second Jest order, the test values of a one-suite repository ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-flaky.ts" "$ROOT" "$T/fx-flaky" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
[ "$rc" = 0 ] && grep -q '^  PASS: ' <<< "$res" || { bad "the unsteady-test fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- practice on past work (loki-ts/src/commands/practice.ts, fake deps: no docker, no gh, no model) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/practice.ts" "$ROOT" "$T/fx-practice" 2>&1)"
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'PRACTICE-DONE' <<< "$res" || { bad "the practice fixture did not finish"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- altered copies of a change (loki-ts/src/commands/verify_pr_plant.ts) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-plant.ts" "$ROOT" "$T/fx-plant" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'PLANT-DONE' <<< "$res" || { bad "the planted-copies fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- judging those copies (loki-ts/src/commands/verify_pr_planted.ts, fake deps: no docker, no gh) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-planted.ts" "$ROOT" "$T/fx-planted" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'PLANTED-DONE' <<< "$res" || { bad "the planted-judging fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- start, status and stop of a planted run (loki-ts/src/commands/verify_pr_history.ts) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-planted-cli.ts" "$ROOT" "$T/fx-planted-cli" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'PLANTED-CLI-DONE' <<< "$res" || { bad "the planted-command fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- signed statements of verify-pr and of a planted run (loki-ts/src/engine10/check_statement.ts, fake deps: no docker, no gh) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-statement.ts" "$ROOT" "$T/fx-statement" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'STATEMENT-DONE' <<< "$res" || { bad "the signed-statement fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- verify-pr on Bitbucket Cloud and Azure DevOps (a replaced fetch: no network, no docker, no gh) ----
res="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-hosts.ts" "$ROOT" "$T/fx-hosts" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in "  PASS: "*) ok "${l#  PASS: }" ;; "  FAIL: "*) bad "${l#  FAIL: }" ;; esac; done <<< "$res"
grep -qx 'VPH-DONE' <<< "$res" || { bad "the verify-pr hosts fixture did not finish (exit $rc)"; tail -15 <<< "$res" | sed 's/^/    | /'; }

# ---- sandbox ----
SB="$ROOT/scripts/verify-pr-sandbox.sh"
mkdir -p "$T/repo" "$T/deps" "$T/out"; echo hi > "$T/repo/a.txt"
argv="$(bash "$SB" --repo "$T/repo" --out "$T/out" --deps "$T/deps" --cmd true --image img:1 --print-argv)"
case "$argv" in *"--network
none"*"/work:rw,exec,nosuid,size=1g,uid=65534,gid=65534,mode=0700"*"--memory
2g"*"--cpus
2"*"$T/deps:/deps:ro"*) ok "S1 a check run: no network, a nobody-owned /work (Docker leaves a root-owned one under --workdir), 2g, 2 CPUs, dependencies read-only" ;;
    *) bad "S1 check argv: $(tr '\n' ' ' <<< "$argv")" ;; esac
sargv="$(bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --git --setup-step 'echo a' --env A=b --print-argv)"
case "$sargv" in *"-e
A=b"*"
1
echo a") ok "S1b setup steps and env reach the container" ;; *) bad "S1b setup argv: $(tr '\n' ' ' <<< "$sargv")" ;; esac
bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --env PATH=x --print-argv >/dev/null 2>&1; [ $? = 2 ] && ok "S1c --env may not set PATH" || bad "S1c --env PATH was accepted"
bash "$SB" --repo "$T/repo" --out "$T/out" --deps "$T/deps" --install --setup-step x --cmd true --image img:1 --print-argv >/dev/null 2>&1; [ $? = 2 ] && ok "S1d an install takes no setup step" || bad "S1d --install --setup-step was accepted"
NET="loki-vpr-net-0123456789abcdef"
nargv="$(bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --network "$NET" --print-argv)"
case "$nargv" in *"--network
none"*) bad "S1e a named network: the box still has none" ;; *"--network
$NET"*) ok "S1e the box joins the network verify-pr made" ;; *) bad "S1e network argv: $(tr '\n' ' ' <<< "$nargv")" ;; esac
bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --network host --print-argv >/dev/null 2>&1; [ $? = 2 ] && ok "S1e --network host is refused" || bad "S1e --network host was accepted"
bash "$SB" --repo "$T/repo" --out "$T/out" --deps "$T/deps" --install --network "$NET" --cmd true --image img:1 --print-argv >/dev/null 2>&1; [ $? = 2 ] && ok "S1e an install takes no network name" || bad "S1e --install --network was accepted"
iargv="$(bash "$SB" --repo "$T/repo" --out "$T/out" --deps "$T/deps" --install --cmd true --image img:1 --print-argv)"
case "$iargv" in *"--network"*|*"/deps:ro"*) bad "S2 install argv: $(tr '\n' ' ' <<< "$iargv")" ;;
    *"$T/deps:/deps
"*"--user
65534:65534"*"--memory
4g"*) ok "S2 an install run: network on, the dependency folder writable, 4g of memory, still as nobody" ;;
    *) bad "S2 install argv: $(tr '\n' ' ' <<< "$iargv")" ;; esac
lim="$(LOKI_VPR_MEMORY=4g LOKI_VPR_CPUS=1.5 LOKI_VPR_DISK=768m bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --print-argv | tr '\n' ' ')"
bad_lim="$(LOKI_VPR_MEMORY='2g --privileged' bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 --print-argv 2>&1; echo "rc=$?")"
case "$lim" in *"size=768m"*"--memory 4g"*"--cpus 1.5"*) case "$bad_lim" in *"rc=2"*) ok "S3 one override each (LOKI_VPR_MEMORY, LOKI_VPR_CPUS, LOKI_VPR_DISK); a value that is not a size is refused" ;; *) bad "S3 bad limit accepted: $bad_lim" ;; esac ;;
    *) bad "S3 limits: $lim" ;; esac
# S3b-S3d: a large tree. Its history commit filled the work folder, git's background gc wrote a second copy, and linking a package then failed.
mkdir -p "$T/dubin" "$T/s3/work" "$T/s3/cap"; printf '#!/bin/sh\nprintf "614400\\t%%s\\n" x\n' > "$T/dubin/du"; printf '#!/bin/sh\nprintf "h\\ntmpfs 1048576 1048000 576 100%%%% /work\\n"\n' > "$T/dubin/df"; chmod +x "$T/dubin/du" "$T/dubin/df"
big() { PATH="$T/dubin:$PATH" env "$@" bash "$SB" --repo "$T/repo" --out "$T/out" --cmd true --image img:1 ${BIG_GIT:+--git} --print-argv | tr '\n' ' '; }
b1="$(big A=1)"; b2="$(BIG_GIT=1 big A=1)"; b3="$(big LOKI_VPR_DISK=1g)"
case "$b1|$b2|$b3" in *"size=1624m"*"--memory 2648m"*"|"*"size=2224m"*"--memory 3248m"*"|"*"size=1g"*"--memory 2g"*) ok "S3b a tree of 600 MB gets a larger work folder and memory, twice that with a history commit; a size the user set is kept" ;; *) bad "S3b sizes: $b1|$b2|$b3" ;; esac
echo x > "$T/s3/work/a"; sed -n '/^( export HOME=.*git init/p' "$SB" | sed "s#/cap#$T/s3/cap#g; s#HOME=/tmp#HOME=$T/s3#" > "$T/s3/run.sh"
(cd "$T/s3/work" && GIT_TRACE="$T/s3/trace" sh "$T/s3/run.sh")
[ -n "$(git -C "$T/s3/work" log --oneline 2>/dev/null)" ] && ! grep -Eq 'run_command: .*(gc|maintenance)' "$T/s3/trace" && ok "S3c the history commit starts no background gc" || bad "S3c $(cat "$T/s3/cap/s") $(grep run_command "$T/s3/trace")"
{ echo N=n; sed -n '/^setup_fail()/p' "$SB"; echo 'setup_fail "link a/node_modules/b"'; } > "$T/s3/full.sh"
s3d="$(PATH="$T/dubin:$PATH" sh "$T/s3/full.sh")"
[ "$s3d" = "LOKI_VPR_SETUP n the work folder is full - raise LOKI_VPR_DISK - link a/node_modules/b" ] && ok "S3d a setup step that failed on a full work folder says so" || bad "S3d $s3d"
mkdir -p "$T/deps7/.corepack/bin" "$T/deps7/.py"
pargv="$(bash "$SB" --repo "$T/repo" --out "$T/out" --deps "$T/deps7" --cmd true --image img:1 --print-argv | tr '\n' ' ')"
case "$argv" in *COREPACK*) bad "S7 corepack settings without a package manager in /deps" ;; *)
    case "$pargv" in *"COREPACK_HOME=/deps/.corepack"*"COREPACK_ENABLE_NETWORK=0"*"pnpm_config_verify_deps_before_run=false"*":/deps/.corepack/bin "*) ok "S7 a kept package manager is last on PATH, offline, and never installs by itself" ;; *) bad "S7 corepack argv: $pargv" ;; esac ;; esac
# S8 runs the wrapper's own lines that find src folders, with /work and /cap moved into the temp folder.
mkdir -p "$T/s8/work/pkg/src"; touch "$T/s8/work/pkg/setup.py" "$T/s8/work/pkg/src/__init__.py"
mkdir -p "$T/s8/work/backend/src" "$T/s8/work/lib/src" "$T/s8/work/node_modules/x/src" "$T/s8/cap"; touch "$T/s8/work/backend/pyproject.toml" "$T/s8/work/node_modules/x/setup.py"
sed -n '/^if \[ -n "${PYTHONPATH:-}" \]; then$/,/^fi$/p' "$SB" | sed "s#/work#$T/s8/work#g; s#/cap#$T/s8/cap#g" > "$T/s8/run.sh"; echo 'printf "%s,%s" "${PYTHONPATH:-none}" "${LOKI_VPR_SRC:-none}"' >> "$T/s8/run.sh"
s8="$(PYTHONPATH=/deps/.py H= sh "$T/s8/run.sh")|$(env -u PYTHONPATH H= sh "$T/s8/run.sh")|$(PYTHONPATH=/deps/.py H=1 sh "$T/s8/run.sh")"
[ "$s8" = "$T/s8/work/backend/src:/deps/.py,none|none,none|/deps/.py,$T/s8/work/backend/src:" ] && ok "S8 a Python project's src folder comes before the installed packages, in a recorded run only through the recorder; a src with no project file, one that is itself a package, and node_modules do not count" || bad "S8 src path: $s8"
# S9: src/json.py of the pull request, named like a module the recorder itself needs, with the recorder's own start-up files on the host's Python.
mkdir -p "$T/s9/b" "$T/s9/p/src"; cp "$ROOT/scripts/vpr-pytest-boot/loki_vpr_boot.py" "$T/s9/b/"; cp "$ROOT/scripts/vpr-pytest-boot/loki_vpr_site.py" "$T/s9/b/sitecustomize.py"
printf 'import os\nopen(os.environ["S9_MARK"], "a").write("ran\\n")\n' | tee "$T/s9/p/src/json.py" > "$T/s9/p/src/mine.py"
(cd "$T/s9/p" && env S9_MARK="$T/s9/early" LOKI_VPR_ROOT="$(pwd -P)" LOKI_VPR_SRC="$(pwd -P)/src" PYTHONNOUSERSITE=1 PYTHONPATH="$T/s9/b" python3 -c 'import json; json.dumps; import os, sys; os.environ["S9_MARK"] += "2"; import mine' 9>"$T/s9/hits" 2>"$T/s9/err")
[ ! -e "$T/s9/early" ] && [ -e "$T/s9/early2" ] && [ "$(head -1 "$T/s9/hits")" = '{"start":1}' ] && grep -q '"src/mine.py"' "$T/s9/hits" && ok "S9 a src file named like a standard module does not run before the load recorder; src modules import and are recorded" || bad "S9 recorder start: $(ls "$T/s9") $(head -3 "$T/s9/hits") $(tail -2 "$T/s9/err")"
# A docker stub: info and image inspect succeed (unless the pull marker says otherwise), run answers the nonce protocol.
cat > "$T/bin/docker" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$STUB_LOG"
env | grep -v '^V_' >> "$STUB_ENV" # V_*: the stand-ins' own switches (servers section), which hold planted values
case "$1" in
  info) exit 0 ;;
  image) [ "${STUB_NO_IMAGE:-}" = 1 ] && ! grep -qxF "$3" "$STUB_LOG.pulled" 2>/dev/null && exit 1; exit 0 ;;
  pull) printf '%s\n' "$3" >> "$STUB_LOG.pulled"; exit 0 ;;
  run) read -r n; if [ "${STUB_SETUP_FAIL:-}" = 1 ]; then echo "LOKI_VPR_SETUP $n copy the tree to /work"; exit 125; fi; [ -z "${STUB_BYTES:-}" ] || { head -c "$STUB_BYTES" /dev/zero | tr '\0' x; echo; }; echo out; echo "LOKI_VPR_END $n 0"; exit 0 ;;
esac
exit 0
SH
chmod +x "$T/bin/docker"
export STUB_LOG="$T/docker.log" STUB_ENV="$T/docker.env"
cat > "$T/sb.ts" <<'TS'
const vp = await import(`${process.env.ROOT}/loki-ts/src/commands/verify_pr.ts`);
const mode = process.argv[2], env = { ...process.env, GH_TOKEN: "ghp_SECRETvalue123", GITHUB_TOKEN: "ghs_SECRETvalue456" };
if (mode === "run") console.log(JSON.stringify(vp.defaultSandbox(process.env.REPO_DIR, "true", env, { image: "img:1" })));
if (mode === "long") { const r = vp.defaultSandbox(process.env.REPO_DIR, "true", env, { image: "img:1" }); console.log(JSON.stringify([r.status, r.output.length, r.output.endsWith("out\n"), r.truncated])); }
if (mode === "pin") console.log(JSON.stringify([vp.ensureImage("node:22@sha256:x", true, env), vp.ensureImage("mine:1", false, env)]));
TS
sb() { env ROOT="$ROOT" REPO_DIR="$T/repo" LOKI_VPR_DOCKER="$T/bin/docker" "$@"; }
r1="$(sb bun --no-env-file --config=/dev/null "$T/sb.ts" run)"
if grep -q '"status":"COMPLETED","exit_code":0' <<< "$r1" && ! grep -qE 'SECRETvalue' "$STUB_ENV" "$STUB_LOG"; then ok "S4 a sandbox run completes and the docker client never sees GH_TOKEN or GITHUB_TOKEN (env or argv)"; else bad "S4 run: $r1 / $(grep -c SECRET "$STUB_ENV" "$STUB_LOG")"; fi
r2="$(sb env STUB_SETUP_FAIL=1 bun --no-env-file --config=/dev/null "$T/sb.ts" run)"
case "$r2" in *'"status":"ERROR"'*"sandbox setup failed: copy the tree to /work"*) ok "S5 a failed setup step (copy into /work) is ERROR, never the check's own exit code" ;; *) bad "S5 setup failure: $r2" ;; esac
l1="$(sb env STUB_BYTES=300000 bun --no-env-file --config=/dev/null "$T/sb.ts" long)"; l2="$(sb env STUB_BYTES=1200000 bun --no-env-file --config=/dev/null "$T/sb.ts" long)"
[ "$l1" = '["COMPLETED",300005,true,false]' ] && [[ "$l2" == '["COMPLETED",'*',true]' ]] && ok "S5b the output of a run is kept up to 1 MiB, and a longer one is marked as cut (E2c)" || bad "S5b long output: $l1 $l2"
: > "$STUB_LOG"; rm -f "$STUB_LOG.pulled"
r3="$(sb env STUB_NO_IMAGE=1 bun --no-env-file --config=/dev/null "$T/sb.ts" pin)"
pulls="$(grep -c '^pull ' "$STUB_LOG")"
case "$r3" in '[{"ok":true},{"blocked":"image not present locally: mine:1'*) [ "$pulls" = 1 ] && grep -q '^pull --quiet node:22@sha256:x$' "$STUB_LOG" && ok "S6 a missing pinned image is pulled once, explicitly; a missing LOKI_VPR_IMAGE image is BLOCKED and never pulled" || bad "S6 pulls: $(cat "$STUB_LOG")" ;;
    *) bad "S6 ensureImage: $r3" ;; esac

# ---- cli ----
help="$(L verify-pr --help 2>&1)"; rc=$?
[ "$rc" = 0 ] && has "L1 help names TESTED, exit 5 and init" "$help" "5 tested" && has "L1b help names init" "$help" "loki verify-pr init"
gate="$(env -u LOKI_VERIFY_PR bun --no-env-file --config=/dev/null "$ROOT/loki-ts/src/cli.ts" verify-pr not-a-pr 2>&1)"; rc=$?
[ "$rc" = 2 ] && case "$gate" in *experimental*) bad "L2 the experimental gate is still there: $gate" ;; *"not a PR url"*) ok "L2 no LOKI_VERIFY_PR gate: a bad reference is a usage error, exit 2" ;; *) bad "L2: $gate" ;; esac || bad "L2 rc=$rc: $gate"
mkdir -p "$T/proj" && git -C "$T/proj" init -q
init1="$(cd "$T/proj" && L verify-pr init 2>&1)"; rc1=$?
wf="$T/proj/.github/workflows/loki-verify.yml"
init2="$(cd "$T/proj" && L verify-pr init 2>&1)"; rc2=$?
noinit="$(mkdir -p "$T/nogit" && cd "$T/nogit" && GIT_CEILING_DIRECTORIES="$T" L verify-pr init 2>&1)"; rc3=$?
if [ "$rc1" = 0 ] && grep -qx "    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v$VERSION_NOW" "$wf" && [ -z "$(git -C "$T/proj" log --oneline 2>/dev/null)" ] \
   && [ "$rc2" = 0 ] && grep -q "already there" <<< "$init2" && [ "$rc3" = 2 ]; then ok "L3 init writes the caller pinned to v$VERSION_NOW, commits nothing, leaves an existing file alone, and refuses outside a repository"
else bad "L3 init: rc $rc1/$rc2/$rc3: $init1 | $init2 | $noinit"; fi
# L3f: --force keeps require-verified and, in a server file, the runner labels, and says that other changes are gone.
mkdir -p "$T/keep/.github/workflows" "$T/keeps" && git -C "$T/keep" init -q && git -C "$T/keeps" init -q; kwf="$T/keep/.github/workflows/loki-verify.yml"
printf 'name: Loki verify\non:\n  pull_request:\njobs:\n  loki:\n    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v11.247.1\n    with:\n      require-verified: true\n' > "$kwf"
keep1="$(cd "$T/keep" && L verify-pr init --force 2>&1)"; k1=$?; keepf="$(cat "$kwf")"
(cd "$T/keeps" && L verify-pr init --host ghe.example.com --runs-on self-hosted,linux >/dev/null 2>&1); swf="$T/keeps/.github/workflows/loki-verify.yml"
sed -i.bak "s/REQUIRE_VERIFIED: 'false'/REQUIRE_VERIFIED: 'true'/" "$swf"; cp "$swf" "$T/keeps.before"; (cd "$T/keeps" && L verify-pr init --force --host ghe.example.com >/dev/null 2>&1)
printf '    # with: { require-verified: true }\n' > "$kwf"; keep2="$(cd "$T/keep" && L verify-pr init --force 2>&1)"
if [ "$k1" = 0 ] && grep -qx '    with: { require-verified: true }' <<< "$keepf" && grep -q 'types: \[opened' <<< "$keepf" && grep -q 'Kept from it: require-verified: true\. Any other change' <<< "$keep1" && cmp -s "$swf" "$T/keeps.before" \
   && ! grep -q 'require-verified' "$kwf" && grep -q 'Kept from it: nothing' <<< "$keep2"
then ok "L3f init --force carries require-verified and a server file's runner labels over, never a commented one, and says what it did not keep"; else bad "L3f $k1: $keep1 | $keep2 | $keepf"; fi
has "L3b init says what to do next" "$init1" "git add .github/workflows/loki-verify.yml"
has "L3c init names the optional test format" "$init1" "loki-test path="
has "L3g init requires an existing test on the base" "$init1" "test already on the base commit"
has "L3h init and the decision agree on tests supplied in the issue" "$init1" "A fence alone cannot give VERIFIED"
has "L3i init names both timing and the independent check" "$init1" "Check line in the linked issue before the first commit"
# FIT1-FIT9: init says what the check can run, read from the tracked files alone (nothing runs, no network).
fitrepo() { local d="$T/fit/$1"; mkdir -p "$d" && git -C "$d" init -q; (cd "$d" && eval "$2"; git add -A; L verify-pr init 2>&1); }
VT='{"name":"a","scripts":{"test":"vitest run"},"devDependencies":{"vitest":"^2"}}'
mk() { mkdir -p "$(dirname "$1")"; printf '%s\n' "${2:-x}" > "$1"; }
f1="$(fitrepo w1 "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; mk e2e/login.spec.ts; mk b_test.go")"
case "$f1" in *"Runner execution and base dependencies are unchecked"*"candidate tests      2 files: vitest in ."*"tests it cannot run  1 file needs another runner, for example b_test.go"*"package-lock.json (npm ci), install scripts only of packages it already lets run them"*"not checked          whether the tests need a network"*) ok "FIT1 vitest with a package-lock.json: the runner and folder, the install command, the Go test that cannot run, and what is not checked" ;; *) bad "FIT1 $f1" ;; esac
f2="$(fitrepo w2 "mk package.json '$VT'; mk bun.lock '{}'; mk tests/a.test.ts")"
case "$f2" in *"bun.lock (bun install), install scripts only of packages it already lets run them"*) ok "FIT2 a bun lockfile: the install command" ;; *) bad "FIT2 $f2" ;; esac
f3="$(fitrepo w3 "mk package.json '$VT'; mk yarn.lock; mk .yarnrc.yml; mk tests/a.test.ts")"
case "$f3" in *"yarn.lock: Yarn 2 or later can run repository code during install"*"every pull request comes out blocked"*) ok "FIT3 Yarn 2 with .yarnrc.yml: refused with installPlan's own words" ;; *) bad "FIT3 $f3" ;; esac
f4="$(fitrepo w4 "mk package.json '$VT'; mk tests/a.test.ts")"
case "$f4" in *"no lockfile for package.json"*"every pull request comes out blocked"*) ok "FIT4 dependencies and no lockfile: blocked, with the reason" ;; *) bad "FIT4 $f4" ;; esac
f5="$(fitrepo w5 "mk main.go; mk main_test.go")"
case "$f5" in *"No tests for a supported runner were detected"*"1 file needs another runner, for example main_test.go"*) case "$f5" in *"install  "*) bad "FIT5 an install line with nothing to run: $f5" ;; *) ok "FIT5 only Go tests: report detected scope and no install plan" ;; esac ;; *) bad "FIT5 $f5" ;; esac
if [[ "$f5" == *"bun (bun, JUnit)"* && "$f5" == *"jest (node, JSON)"* && "$f5" == *"pytest (python, JUnit)"* && "$f5" == *"vitest (node, JUnit)"* ]]; then
  ok "FIT5b capabilities remain visible when the repository has no supported test"
else
  bad "FIT5b $f5"
fi
f6="$(fitrepo w6 "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; printf '%s\n' '//npm.pkg.github.com/:_authToken=\${NPM_TOKEN}' > .npmrc")"
case "$f6" in *'.npmrc uses ${NPM_TOKEN}, which is not set in the container: a pull request that touches the repository may be blocked if a package needs it'*) case "$f6" in *"every pull request comes out blocked"*) bad "FIT6 a token variable is not a sure block: $f6" ;; *) ok "FIT6 an .npmrc that takes a token from a variable: said as 'may be blocked if a package needs it', not as every pull request blocked" ;; esac ;; *) bad "FIT6 $f6" ;; esac
fwf="$T/fit/w1/.github/workflows/loki-verify.yml"; cp "$fwf" "$T/fit/w1.before"
f7="$(cd "$T/fit/w1" && L verify-pr init 2>&1)"
case "$f7" in *"already there; nothing changed"*"candidate tests      2 files: vitest in ."*) cmp -s "$fwf" "$T/fit/w1.before" && ok "FIT7 with the file already there the lines still print and the file is unchanged" || bad "FIT7 file changed" ;; *) bad "FIT7 $f7" ;; esac
case "$f1" in *"To see a result now, close and reopen a pull request that is already open and has no merge conflict."*"New pull requests get the check by themselves."*) case "$f1" in *"Without more setup"*) bad "FIT8 the old TESTED promise is still printed" ;; *) ok "FIT8 step 2 says to close and reopen an open pull request, and no longer promises TESTED" ;; esac ;; *) bad "FIT8 $f1" ;; esac
f9="$(fitrepo w9 "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; for i in 1 2 3 4 5 6 7; do mk services/s\$i/pyproject.toml '[project]';  mk services/s\$i/tests/test_a.py; done")"
case "$f9" in *"pytest in services/s1,"*"pytest in services/s6 and 2 more"*) ok "FIT9 a monorepo lists at most 6 runner folders and counts the rest" ;; *) bad "FIT9 $f9" ;; esac
# Review fixes: a long file list, the folder a refusal names, only the staged .npmrc, control characters.
bigrepo() { local d="$T/fit/$1"; mkdir -p "$d/tests" && git -C "$d" init -q; (cd "$d" && mk package.json "$VT"; mk package-lock.json '{}'; mk tests/a.test.ts; git add -A
    local blob; blob="$(git hash-object -w --stdin < /dev/null)"
    awk -v b="$blob" -v n="$2" 'BEGIN{p="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; for(i=0;i<n;i++) printf "100644 %s\tpad/%s-%d.txt\n", b, p, i}' | git update-index --add --index-info; L verify-pr init 2>&1); }
g4a="$(bigrepo g4a 12000)"
case "$g4a" in *"candidate tests      1 file: vitest in ."*) case "$g4a" in *"No tests for a supported runner were detected"*) bad "G4a no-test message with tests present" ;; *) ok "G4a a file list over 1 MB (12000 files) is read whole: the tests are found" ;; esac ;; *) bad "G4a $(head -c 600 <<< "$g4a")" ;; esac
g4b="$(bigrepo g4b 20500)"
case "$g4b" in *"No tests for a supported runner were detected"*|*'"No proof"'*) bad "G4b a cut list said No proof: $g4b" ;; *"so what the check can run is not known"*"Only the first 20000 files"*) ok "G4b a list cut at 20000 files says it is cut and what it cannot tell, never No proof" ;; *) bad "G4b $(head -c 800 <<< "$g4b")" ;; esac
g5="$(fitrepo g5 "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; mk web/package.json '$VT'; mk web/yarn.lock; mk web/.yarnrc.yml; mk web/t.test.ts")"
case "$g5" in *"Until that changes, pull requests that touch web come out blocked."*) case "$g5" in *"every pull request comes out blocked"*) bad "G5 too wide: $g5" ;; *"package-lock.json (npm ci)"*) ok "G5 a refusal in web/ names web, not every pull request, and the root install still shows" ;; *) bad "G5 $g5" ;; esac ;; *) bad "G5 $g5" ;; esac
g5b="$(fitrepo g5b "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; printf '%s\n' '//x/:_authToken=\${UNRELATED_TOKEN}' > docs.npmrc; mkdir -p docs; mv docs.npmrc docs/.npmrc")"
case "$g5b" in *UNRELATED_TOKEN*) bad "G5b an .npmrc the install does not stage was read: $g5b" ;; *"package-lock.json (npm ci)"*) ok "G5b only the .npmrc files the install stages are read" ;; *) bad "G5b $g5b" ;; esac
g9="$(fitrepo g9 "mk package.json '$VT'; mk package-lock.json '{}'; mk tests/a.test.ts; mk \$'go/\\e[31mred_test.go'")"
case "$g9" in *$'\x1b'*) bad "G9 a control character was printed" ;; *"for example go/?[31mred_test.go"*) ok "G9 control characters in a file name are not printed" ;; *) bad "G9 $g9" ;; esac
doc="$ROOT/docs/verify-pr.md"
grep -q 'Package suites run only after the pull request.s own tests or the issue.s check hold' "$doc" && grep -q 'Both files have three jobs' "$doc" && grep -q 'run on `pull_request` and `merge_group`, never' "$doc" && ! grep -q 'on `pull_request` only' "$doc" && ok "G8 the docs say package suites run only after the own tests or the issue's check hold; G10 both files run on merge_group and have three jobs" || bad "G8/G10 docs"
planted="$(awk '/^### Plant wrong versions of your own merged changes$/{on=1;next} /^##/{on=0} on' "$doc")"
for want in "not an accuracy rate" "can still be wrong" "not shown wrong" "loki verify-pr --history planted [N] [owner/repo]" "planted status [owner/repo] [--json]" "planted stop [owner/repo]"; do
  grep -qiF -- "$want" <<< "$(tr '\n' ' ' <<< "$planted")" && ok "the planted-versions section says: $want" || bad "the planted-versions section lacks: $want"
done
cmds="$(awk '/^## Commands$/{on=1;next} /^##/{on=0} on' "$doc")"
for want in '| `loki verify-pr --history [N] [owner/repo]` |' '| `loki verify-pr --history status` |' '| `loki verify-pr --history planted [N] [owner/repo]` |'; do
  grep -qF -- "$want" <<< "$cmds" && ok "the commands table has: $want" || bad "the commands table lacks: $want"
done
# A link into this page from the merge queue page lands on a heading that exists.
slugs="$(sed -n 's/^##* //p' "$doc" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9 _\n-' | tr ' ' '-')"
links="$(grep -o 'verify-pr\.md#[a-z0-9_-]*' "$ROOT/docs/merge-queue.md" | cut -d'#' -f2)"
dead=""; for a in $links; do grep -qx -- "$a" <<< "$slugs" || dead="$dead $a"; done
[ -n "$links" ] && [ -z "$dead" ] && ok "docs/merge-queue.md links only to headings docs/verify-pr.md has" || bad "docs/merge-queue.md links to no heading:${dead:- (no link)}"
grep -F '"loki verify-pr --history planted N", codeOnly(' "$ROOT/loki-ts/src/cli/registry.ts" >/dev/null && ok "the registry calls planted versions code-only" || bad "the registry line for planted versions is missing or not code-only"
# L3d/L3e: origin/HEAD is read from the clone, so init can say that the default branch lacks the workflow without a network call.
mkdir -p "$T/up" && git -C "$T/up" init -q && git -C "$T/up" symbolic-ref HEAD refs/heads/trunk
vgit() { git -C "$1" -c user.name=t -c user.email=t@example.com -c commit.gpgSign=false -c core.hooksPath=/dev/null "${@:2}"; }
vgit "$T/up" commit -q --allow-empty -m base && git clone -q "$T/up" "$T/clone" 2>/dev/null
warn1="$(cd "$T/clone" && L verify-pr init 2>&1)"; wrc1=$?
warn2="$(cd "$T/clone" && L verify-pr init 2>&1)"; wrc2=$?
if [ "$wrc1" = 0 ] && [ "$wrc2" = 0 ] && grep -q "warning: .*not on the default branch (trunk" <<< "$warn1" && grep -q "not on the default branch (trunk" <<< "$warn2" && ! grep -q "default branch (trunk" <<< "$init1"
then ok "L3d init warns that the default branch lacks the workflow, also when the file is already there; a repository with no origin gets no warning"; else bad "L3d $wrc1/$wrc2: $warn1 | $warn2"; fi
mkdir -p "$T/up/.github/workflows" && cp "$T/clone/.github/workflows/loki-verify.yml" "$T/up/.github/workflows/" && vgit "$T/up" add .github/workflows/loki-verify.yml && vgit "$T/up" commit -q -m wf && vgit "$T/clone" fetch -q origin
warn3="$(cd "$T/clone" && L verify-pr init 2>&1)"
grep -q "already there" <<< "$warn3" && ! grep -q "warning" <<< "$warn3" && ok "L3e no warning once the default branch has the workflow" || bad "L3e $warn3"
H="$(printf 'b%.0s' $(seq 40))"
printf '%s\n' "{\"verdict\":\"TESTED\",\"reasons\":[\"no trusted issue check: no linked issue\"],\"pr\":{\"repo\":\"o/r\",\"number\":7},\"base\":\"$(printf 'a%.0s' $(seq 40))\",\"head\":\"$H\",\"checks\":[\"vitest run t.test.ts\"],\"criteria\":0,\"blocked\":false,\"issues\":[],\"notes\":[],\"source\":\"pr-tests\",\"suggestedCheck\":\"npx vitest run t.test.ts\"}" > "$T/res.json"
cat > "$T/bin/gh" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$GH_LOG"; cat > "$GH_BODY"
[ "${GH_FAIL:-}" = 1 ] && { echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; }
echo '{}'
SH
chmod +x "$T/bin/gh"
export GH_LOG="$T/gh.log" GH_BODY="$T/gh.body"
rs="$(cd "$T" && L verify-pr reseal --from "$T/res.json" --out "$T/rs" 2>&1)"; rc=$?
[ "$rc" = 0 ] && grep -q '"conclusion": "neutral"' "$T/rs/loki-verify-check.json" && grep -q "^## Loki verify: Tested" "$T/rs/loki-verify-summary.md" && [ ! -s "$GH_LOG" ] \
    && ok "L4 reseal --from a TESTED result: neutral check and a job summary, nothing run and nothing posted without --post" || bad "L4 reseal: rc $rc: $rs"
rq="$(cd "$T" && L verify-pr reseal --from "$T/res.json" --out "$T/rs" --require-verified 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "L4b --require-verified exits 1 on TESTED" "$rq" "VERIFIED is required" || bad "L4b rc=$rc: $rq"
grep -q '"conclusion": "failure"' "$T/rs/loki-verify-check.json" && grep -q '^VERIFIED on the default branch is required here' "$T/rs/loki-verify-summary.md" && ok "L4c with --require-verified the check itself is a failure (a neutral one satisfies a required check)" || bad "L4c $(head -c 400 "$T/rs/loki-verify-check.json")"
rp="$(cd "$T" && PATH="$T/bin:$PATH" GH_FAIL=1 L verify-pr reseal --from "$T/res.json" --out "$T/rs" --post --head "$H" 2>&1)"; rc=$?
[ "$rc" = 0 ] && has "L5 a refused post (a fork's read-only token) is a warning and exit 0" "$rp" "warning: could not post" || bad "L5 rc=$rc: $rp"
: > "$GH_LOG"
rp2="$(cd "$T" && PATH="$T/bin:$PATH" L verify-pr reseal --from "$T/res.json" --out "$T/rs" --post --head "$H" 2>&1)"; rc=$?
if [ "$rc" = 0 ] && grep -qx "api -X POST repos/o/r/check-runs --input -" "$GH_LOG" && python3 -c "import json,sys; b=json.load(open(sys.argv[1])); sys.exit(0 if b['name']=='Loki verify' and b['head_sha']==sys.argv[2] and b['conclusion']=='neutral' and b['status']=='completed' else 1)" "$GH_BODY" "$H"
then ok "L5b --post sends one check run named Loki verify on the head commit"; else bad "L5b post: rc $rc $(cat "$GH_LOG") $(head -c 300 "$GH_BODY")"; fi
other="$(printf 'c%.0s' $(seq 40))"
(cd "$T" && L verify-pr reseal --from "$T/res.json" --out "$T/rs2" --head "$other" >/dev/null 2>&1)
grep -q '"title": "No result for this commit"' "$T/rs2/loki-verify-check.json" && ok "L6 a result for another commit than --head is a neutral 'No result for this commit'" || bad "L6 $(cat "$T/rs2/loki-verify-check.json")"
echo '{"verdict":"VERIFIED","pr":{"repo":"o/r","number":7},"head":"nothex"}' > "$T/bad.json"
(cd "$T" && L verify-pr reseal --from "$T/bad.json" --out "$T/rs3" >/dev/null 2>&1); rc=$?
[ "$rc" = 2 ] && [ ! -e "$T/rs3/loki-verify-check.json" ] && ok "L6b a result file that is not a verify-pr result is refused (exit 2) and posts nothing" || bad "L6b rc=$rc"
sed 's/"verdict":"TESTED"/"verdict":"NOT PROVEN"/' "$T/res.json" > "$T/grey.json"
sed 's/"verdict":"TESTED"/"verdict":"NOT PROVEN","failed":true/' "$T/res.json" > "$T/red.json"
(cd "$T" && L verify-pr reseal --from "$T/grey.json" --out "$T/rg" >/dev/null 2>&1); rg0=$?
(cd "$T" && L verify-pr reseal --from "$T/red.json" --out "$T/rr" >/dev/null 2>&1)
(cd "$T" && L verify-pr reseal --from "$T/grey.json" --out "$T/rg2" --require-verified >/dev/null 2>&1); rg1=$?
grep -q '"conclusion": "neutral"' "$T/rg/loki-verify-check.json" && grep -q '"conclusion": "failure"' "$T/rr/loki-verify-check.json" && grep -q '"conclusion": "failure"' "$T/rg2/loki-verify-check.json" && [ "$rg0" = 0 ] && [ "$rg1" = 1 ] \
    && ok "F9 a NOT PROVEN result is neutral unless it says failed (then failure); --require-verified fails it and exits 1 either way" || bad "F9 rc $rg0 $rg1 $(cat "$T/rg/loki-verify-check.json" "$T/rr/loki-verify-check.json" 2>&1 | grep conclusion | tr '\n' ' ')"

# ---- servers: private repositories and a company's own GitHub ----
# git and gh stand-ins. The fetch of $FAKE_URL is served from a local repository; every call's argv and environment are recorded, with the
# repository's config after the fetch and each archive. The planted tokens have no real token's shape, so no secret scanner reads them as one.
mkdir -p "$T/gbin" "$T/pr/tests"
REAL_GIT="$(command -v git)"; export REAL_GIT
cat > "$T/gbin/git" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$V_LOG.argv"
cmd=""; for a in "$@"; do case "$a" in fetch|archive) cmd="$a"; break ;; esac; done
if [ "$cmd" = fetch ]; then
  env | grep '^GIT_' >> "$V_LOG.fetch"; env | grep -E '^(GH|GITHUB)_' >> "$V_LOG.rest"
  if [ -n "${V_REFUSE:-}" ]; then printf '%s\n' "$V_REFUSE" >&2; exit 128; fi
  args=(); for a in "$@"; do [ "$a" = "$FAKE_URL" ] && a="$FAKE_REPO"; args+=("$a"); done
  "$REAL_GIT" "${args[@]}"; rc=$?
  cat .git/config .git/FETCH_HEAD >> "$V_LOG.rest" 2>/dev/null
  exit "$rc"
fi
env | grep -v '^V_' >> "$V_LOG.rest"
"$REAL_GIT" "$@"; rc=$?
if [ "$cmd" = archive ]; then prev=""; for a in "$@"; do [ "$prev" = -o ] && cat "$a" >> "$V_LOG.rest"; prev="$a"; done; fi
exit "$rc"
SH
cat > "$T/gbin/gh" <<'SH'
#!/bin/bash
printf '%s|%s\n' "${GH_HOST:-unset}" "$*" >> "$V_LOG.gh"
case "$*" in
  "auth token"*) [ -n "${V_GH_TOKEN:-}" ] || exit 1; printf '%s\n' "$V_GH_TOKEN" ;;
  "pr view"*) printf '{"baseRefOid":"%s","headRefOid":"%s","closingIssuesReferences":[],"author":{"login":"a"}}\n' "$V_BASE" "$V_HEAD" ;;
  *"/files "*) printf 'a.py\ntests/test_a.py\n' ;;
  *"/pulls/7 "*) printf '{"s":"%s","b":"trunk","d":"trunk"}\n' "$V_HEAD" ;;
  *"--jq .default_branch") [ -z "${V_NO_REPO:-}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; echo trunk ;;
  *"/check-runs"*) cat > /dev/null; echo '{}' ;;
esac
exit 0
SH
chmod +x "$T/gbin/git" "$T/gbin/gh"
git -C "$T/pr" init -q; printf 'x = 1\n' > "$T/pr/a.py"; printf 'requests==2.0.0\n' > "$T/pr/requirements.txt"
vgit "$T/pr" add a.py requirements.txt && vgit "$T/pr" commit -q -m base; V_BASE="$(git -C "$T/pr" rev-parse HEAD)"
printf 'x = 2\n' > "$T/pr/a.py"; printf 'def test_a():\n    assert True\n' > "$T/pr/tests/test_a.py"
vgit "$T/pr" add a.py tests/test_a.py && vgit "$T/pr" commit -q -m head; V_HEAD="$(git -C "$T/pr" rev-parse HEAD)"
git -C "$T/pr" update-ref refs/pull/7/head "$V_HEAD"; git -C "$T/pr" config uploadpack.allowAnySHA1InWant true
export V_BASE V_HEAD FAKE_REPO="$T/pr" FAKE_URL="https://github.com/o/r.git"
TOK="planted-value-for-github-com" ETOK="planted-value-for-the-server"
b64() { printf 'x-access-token:%s' "$1" | base64 | tr -d '\n'; }
# vrun <name> VAR=value...: one `loki verify-pr o/r#7` against the stand-ins; sets V_LOG, vrc.
vrun() { V_LOG="$T/v-$1"; export V_LOG; mkdir -p "$V_LOG.d"; : > "$STUB_LOG"; : > "$STUB_ENV"; shift
    (cd "$V_LOG.d" && env PATH="$T/gbin:$PATH" LOKI_VPR_DOCKER="$T/bin/docker" LOKI_VPR_IMAGE=img:1 "$@" bun --no-env-file --config=/dev/null "$ROOT/loki-ts/src/cli.ts" verify-pr "o/r#7" --json --out "$V_LOG.d/out" > "$V_LOG.d/stdout" 2> "$V_LOG.d/stderr"); vrc=$?; }
# clean_of <value>...: true when no planted value, plain or as the header carries it, is anywhere but in the fetch's own environment.
clean_of() { local v; for v in "$@"; do ! grep -rqF -e "$v" -e "$(b64 "$v")" "$V_LOG.argv" "$V_LOG.rest" "$V_LOG.gh" "$V_LOG.d" "$STUB_LOG" "$STUB_ENV" || return 1; done; }
vrun k1 GH_TOKEN="$TOK"
if [ "$vrc" != 2 ] && grep -q '^run ' "$STUB_LOG" && grep -q '/deps ' "$STUB_LOG" && grep -qxF "GIT_CONFIG_VALUE_1=Authorization: Basic $(b64 "$TOK")" "$V_LOG.fetch" && grep -qxF 'GIT_CONFIG_KEY_1=http.https://github.com/.extraheader' "$V_LOG.fetch" \
   && grep -qxF 'GIT_CONFIG_KEY_2=http.followRedirects' "$V_LOG.fetch" && grep -qxF 'GIT_CONFIG_VALUE_2=false' "$V_LOG.fetch" && ! grep -q 'extraheader' "$V_LOG.rest"
then ok "K1 a token is used for the fetch: a header for https://github.com/ alone, redirects off, and no other git call has it"; else bad "K1 rc $vrc: $(head -c 400 "$V_LOG.d/stdout") $(head -c 300 "$V_LOG.d/stderr")"; fi
clean_of "$TOK" && ok "K1b the planted token is in no git command line, .git/config, archive, container argv or environment, result, stdout or stderr" || bad "K1b the token leaked: $(grep -rlF -e "$TOK" -e "$(b64 "$TOK")" "$T"/v-k1* "$STUB_LOG" "$STUB_ENV" | tr '\n' ' ')"
vrun k1c V_GH_TOKEN="$TOK"
[ "$vrc" != 2 ] && grep -qF "$(b64 "$TOK")" "$V_LOG.fetch" && grep -qx 'github.com|auth token --hostname github.com' "$V_LOG.gh" && clean_of "$TOK" && ok "K1c without a token in the environment, gh's own login for that host is used, with the same care" || bad "K1c rc $vrc: $(cat "$V_LOG.gh")"
vrun k1d
[ "$vrc" != 2 ] && ! grep -q extraheader "$V_LOG.fetch" && ok "K1d a public repository with no token at all works as before, with no header" || bad "K1d rc $vrc: $(head -c 400 "$V_LOG.d/stdout")"
vrun k2 GH_TOKEN="$TOK" V_REFUSE="fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403"
[ "$vrc" = 2 ] && grep -q 'github.com refused to give Loki the commits of o/r.*contents: read' "$V_LOG.d/stdout" && [ "$(grep -c ' fetch ' "$V_LOG.argv")" = 1 ] && clean_of "$TOK" && ok "K2 a 403 on the fetch is blocked (exit 2) and names the permission: contents: read" || bad "K2 rc $vrc: $(head -c 600 "$V_LOG.d/stdout")"
vrun k2b V_REFUSE="fatal: could not read Username for 'https://github.com': terminal prompts disabled"
[ "$vrc" = 2 ] && ! grep -q '2\.31' "$V_LOG.d/stdout" && grep -q 'No token was found.*gh auth login --hostname github.com' "$V_LOG.d/stdout" && ok "K2b a private repository with no token is blocked and says how to give one" || bad "K2b rc $vrc: $(head -c 600 "$V_LOG.d/stdout")"
vrun k2c GH_TOKEN="$TOK" V_REFUSE="fatal: odd failure with $TOK and $(b64 "$TOK") in it"
[ "$vrc" = 2 ] && grep -q 'odd failure with \[redacted\] and \[redacted\] in it' "$V_LOG.d/stdout" && clean_of "$TOK" && ok "K2c a git error that repeats the token is redacted, plain and encoded" || bad "K2c rc $vrc: $(head -c 600 "$V_LOG.d/stdout" | tr -d '\n' | sed "s/$TOK/<leaked>/g")"
FAKE_URL="https://ghe.example.com/o/r.git" vrun k3 GH_HOST=ghe.example.com GH_TOKEN="$TOK" GH_ENTERPRISE_TOKEN="$ETOK"
if [ "$vrc" != 2 ] && grep -qF "http.https://ghe.example.com/.extraheader" "$V_LOG.fetch" && grep -qF "$(b64 "$ETOK")" "$V_LOG.fetch" && ! grep -qF "$(b64 "$TOK")" "$V_LOG.fetch" && ! grep -qv '^ghe\.example\.com|' "$V_LOG.gh" \
   && clean_of "$TOK" "$ETOK" && grep -q '"host": "ghe.example.com"' "$V_LOG.d/out/verify-pr-result.json"
then ok "K3 with GH_HOST every gh call and the fetch go to that server, with its own token and never the github.com one; the result names the server"; else bad "K3 rc $vrc: $(sort -u "$V_LOG.gh" | head -5 | tr '\n' ' ') $(head -c 400 "$V_LOG.d/stdout")"; fi
kres="$V_LOG.d/out/verify-pr-result.json"; : > "$V_LOG.gh"
post1="$(cd "$T" && PATH="$T/gbin:$PATH" L verify-pr reseal --from "$kres" --out "$T/k3p" --post 2>&1)"; p1=$?; sent1="$(cat "$V_LOG.gh")"
(cd "$T" && GH_HOST=ghe.example.com PATH="$T/gbin:$PATH" L verify-pr reseal --from "$kres" --out "$T/k3p" --post >/dev/null 2>&1); p2=$?
[ "$p1" = 2 ] && [ -z "$sent1" ] && [ "$p2" = 0 ] && grep -qx 'ghe.example.com|api -X POST repos/o/r/check-runs --input -' "$V_LOG.gh" && ok "K3b a saved result is posted to its own server only, and only when GH_HOST names it" || bad "K3b $p1/$p2: $post1 / $(cat "$V_LOG.gh")"
badhost="$(GH_HOST='someone:planted-in-host@ghe.example.com' L verify-pr 'o/r#7' 2>&1)"; rc=$?
other="$(L verify-pr https://github.com.evil.com/o/r/pull/7 2>&1)"; rc2=$?
[ "$rc" = 2 ] && [ "$rc2" = 2 ] && grep -q 'GH_HOST must be a host name' <<< "$badhost" && ! grep -q planted-in-host <<< "$badhost" && grep -q 'servers accepted: github.com' <<< "$other" && ok "K4 a GH_HOST with user info is refused without repeating it, and a look-alike host is refused with the servers accepted" || bad "K4 $rc/$rc2: $badhost | $other"

mkdir -p "$T/srv" && git -C "$T/srv" init -q
srv="$(cd "$T/srv" && L verify-pr init --host ghe.example.com --runs-on self-hosted,linux 2>&1)"; rc=$?
SWF="$T/srv/.github/workflows/loki-verify.yml"
nres="$(python3 -I - "$SWF" "$ROOT/.github/workflows/loki-verify-pr.yml" "$VERSION_NOW" "$T" 2>&1 <<'PY'
import re, sys
text, reusable, version, out = open(sys.argv[1]).read(), open(sys.argv[2]).read(), sys.argv[3], sys.argv[4]
def job(name):
    m = re.search(r"^  %s:\n((?:(?:    .*)?\n)+?)(?=^  \w|\Z)" % name, text, re.M); return m.group(1) if m else ""
def perms(j):
    m = re.search(r"^    permissions:\n((?:      .*\n)+)", j, re.M); return sorted(re.findall(r"^      ([\w-]+): (\w+)", m.group(1), re.M)) if m else None
hit = [w for w in ("asklokesh/loki-mode", "ubuntu-latest", "upload-artifact", "download-artifact", "pull_request_target", "uses:", "actions/") if w in text]
on = re.search(r"^on:\n((?:[ ].*\n)+)", text, re.M).group(1)
print("N1 " + ("ok" if not hit and re.fullmatch(r"  pull_request:\n    types: \[opened, synchronize, reopened, edited\].*\n  merge_group:.*\n", on) and text.count("runs-on: ['self-hosted', 'linux']") == 3 else "bad: %s %r" % (hit, on)))
runs = re.findall(r"^        run: \|\n((?:          .*\n|\n)+)", text, re.M)
v, r, bun = job("verify"), job("report"), re.search(r"bun-version: (\S+)", reusable).group(1)
ok2 = perms(v) == [("contents", "read"), ("issues", "read"), ("pull-requests", "read")] and perms(r) == [("checks", "write")] and re.search(r"^permissions: \{\}$", text, re.M) \
    and len(runs) == 7 and not any("${{" in x for x in runs) and all("loki-mode@%s bun@%s\n" % (version, bun) in j for j in (v, r, job("queue"))) and "git " not in "".join(re.findall(r"^          .*\n", r, re.M))
print("N2 " + ("ok" if ok2 else "bad: %s %s %d" % (perms(v), perms(r), len(runs))))
for i, x in enumerate(runs): open("%s/srv-run%d.sh" % (out, i), "w").write(re.sub(r"^          ", "", x, flags=re.M))
PY
)"
grep -qx 'N1 ok' <<< "$nres" && [ "$rc" = 0 ] && grep -q "not yet been run on a real one" <<< "$srv" && ok "N1 init --host writes a self-contained file: pull_request and merge_group, the given runner labels, no action, no reusable workflow, no GitHub-hosted runner, no artifact" || bad "N1 rc=$rc $nres $srv"
grep -qx 'N2 ok' <<< "$nres" && ok "N2 it keeps the two jobs apart (read-only verify, checks: write report with no checkout), has no expression in a script, and installs this loki-mode and the reusable workflow's Bun, both exact" || bad "N2 $nres"
synt=0; for f in "$T"/srv-run[0-6].sh; do bash -n "$f" 2>/dev/null || synt=1; done
# handover <runner temp>: the hand-over step as the runner runs it; prints what it put in GITHUB_OUTPUT.
handover() { : > "$1/gh-out"; RUNNER_TEMP="$1" GITHUB_OUTPUT="$1/gh-out" bash --noprofile --norc -eo pipefail "$T/srv-run2.sh" >/dev/null 2>&1; local hrc=$?; cat "$1/gh-out"; return "$hrc"; }
mkdir -p "$T/rt1/loki-verify" "$T/rt2/loki-verify" "$T/rt3"; cp "$T/res.json" "$T/rt1/loki-verify/verify-pr-result.json"; head -c 200000 /dev/zero | tr '\0' x > "$T/rt2/loki-verify/verify-pr-result.json"
h1="$(handover "$T/rt1")"; hc1=$?; h2="$(handover "$T/rt2")"; hc2=$?; h3="$(handover "$T/rt3")"; hc3=$?
if [ "$synt" = 0 ] && [ "$hc1$hc2$hc3" = 001 ] && [ "$(printf '%s' "${h1#result=}" | base64 --decode)" = "$(cat "$T/res.json")" ] && [ "${#h2}" -lt 400 ] && grep -q '^problem=The result is .* at most 120000' <<< "$h2" && [ "$h3" = "problem=The verify job left no result" ]
then ok "N3 the hand-over gives the result back byte for byte; one that is too large, or missing, is said and never cut; a missing one fails the job"; else bad "N3 syntax $synt, exits $hc1$hc2$hc3: $(head -c 80 <<< "$h1") | $(head -c 200 <<< "$h2") | $h3"; fi

export V_LOG="$T/v-link"; : > "$V_LOG.gh"
mkdir -p "$T/lk" && git -C "$T/lk" init -q && git -C "$T/lk" remote add origin git@github.com:o/r.git
K() { (cd "$T/lk" && PATH="$T/gbin:$PATH" L verify-pr init "$@" 2>&1); }
lk1="$(K --link)"; rc=$?
if [ "$rc" = 0 ] && [ "$(cat "$V_LOG.gh")" = "github.com|api repos/o/r --jq .default_branch" ] && [ ! -e "$T/lk/.github" ] && grep -q 'Create a new branch and start a pull request' <<< "$lk1" && python3 -I - "$(head -1 <<< "$lk1")" "$wf" <<'PY'
import sys, urllib.parse as u
p = u.urlsplit(sys.argv[1]); q = u.parse_qs(p.query, strict_parsing=True)
sys.exit(0 if (p.scheme, p.netloc, p.path) == ("https", "github.com", "/o/r/new/trunk") and q["filename"] == [".github/workflows/loki-verify.yml"] and q["value"] == [open(sys.argv[2]).read()] and len(sys.argv[1]) < 5800 else 1)
PY
then ok "I1 init --link prints one link to the new-file page of origin's real default branch, holding exactly the file init writes; it writes nothing and looks up only the branch"; else bad "I1 rc=$rc: $lk1 / $(cat "$V_LOG.gh")"; fi
: > "$V_LOG.gh"; lk2="$(K --link other/repo --branch release/1.0)"; rc=$?
[ "$rc" = 0 ] && [ ! -s "$V_LOG.gh" ] && grep -q '^https://github\.com/other/repo/new/release/1\.0?filename=' <<< "$lk2" && ok "I2 a named repository and branch need no lookup at all" || bad "I2 rc=$rc: $lk2"
lk3="$(K --link --branch HEAD)"; r3=$?; lk4="$(V_NO_REPO=1 K --link a/b)"; r4=$?; lk5="$(K --link '../x')"; r5=$?; lk6="$(K --link --host ghe.example.com)"; r6=$?; lk7="$(K --runs-on 'a b')"; r7=$?
[ "$r3$r4$r5$r6$r7" = 22222 ] && grep -q 'HEAD is not one' <<< "$lk3" && grep -q 'could not read the default branch of a/b.*404.*--branch NAME' <<< "$lk4" && grep -q 'origin is on github.com' <<< "$lk6" && ok "I3 HEAD, a repository gh cannot read, a bad owner/repo, an origin on another server and a runner label that is not a plain label are refused with the reason" || bad "I3 $r3$r4$r5$r6$r7: $lk3 | $lk4 | $lk5 | $lk6 | $lk7"
lk8="$(K --link o/r --branch main --host ghe.example.com --runs-on self-hosted,linux)"; rc=$?
[ "$rc" = 0 ] && grep -q '^https://ghe\.example\.com/o/r/new/main?filename=[^&]*$' <<< "$lk8" && case "$lk8" in *"$(cat "$SWF")"*) true ;; *) false ;; esac && ok "I4 a file too long for a link (the server workflow) is printed to paste instead, with the page to paste it into" || bad "I4 rc=$rc: $(head -c 400 <<< "$lk8")"

# N4-N6: --runs-on on github.com writes the file that calls no action and no reusable workflow; without it nothing changes.
mkdir -p "$T/gh1" "$T/gh2" && git -C "$T/gh1" init -q && git -C "$T/gh2" init -q
g1="$(cd "$T/gh1" && L verify-pr init --runs-on ubuntu-latest 2>&1)"; grc=$?; GWF="$T/gh1/.github/workflows/loki-verify.yml"
if [ "$grc" = 0 ] && ! grep -q 'uses:' "$GWF" && grep -q 'GH_TOKEN: ${{ github.token }}' "$GWF" && ! grep -q 'GH_ENTERPRISE_TOKEN' "$GWF" && [ "$(grep -c '^    runs-on: ubuntu-latest$' "$GWF")" = 3 ] && grep -qx '# Written by `loki verify-pr init --runs-on ubuntu-latest`. Uses no action and no artifact.' "$GWF" \
   && grep -q 'This file calls no action and no reusable workflow, so an organization that allows only its own actions can run it.' <<< "$g1" && ! grep -q 'Enterprise Server' <<< "$g1"
then ok "N4 init --runs-on ubuntu-latest on github.com writes the self-contained file: no uses: line, GH_TOKEN, the labels on all three jobs, and it says it calls no action"; else bad "N4 rc=$grc $g1 $(head -c 600 "$GWF")"; fi
cp "$GWF" "$T/gh1.before"; (cd "$T/gh1" && L verify-pr init --force >/dev/null 2>&1)
same=0; cmp -s "$GWF" "$T/gh1.before" && same=1
sed -i.bak "s/REQUIRE_VERIFIED: 'false'/REQUIRE_VERIFIED: 'true'/" "$GWF"; (cd "$T/gh1" && L verify-pr init --force >/dev/null 2>&1)
if [ "$same" = 1 ] && [ "$(grep -c '^    runs-on: ubuntu-latest$' "$GWF")" = 3 ] && grep -q "REQUIRE_VERIFIED: 'true'" "$GWF" && ! grep -q 'uses:' "$GWF"; then ok "N5 init --force on that file keeps its runner labels and require-verified (it stays the self-contained file)"; else bad "N5 $(head -c 400 "$GWF")"; fi
(cd "$T/gh2" && L verify-pr init >/dev/null 2>&1); PWF="$T/gh2/.github/workflows/loki-verify.yml"
grep -qx "    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v$VERSION_NOW" "$PWF" && ok "N6 plain init on github.com still writes the pinned caller of the reusable workflow" || bad "N6 $(cat "$PWF")"

# ---- github ----
WF="$ROOT/.github/workflows/loki-verify-pr.yml"
wfres="$(python3 -I - "$WF" <<'PY'
import re, sys
text = open(sys.argv[1]).read()
lines = [l for l in text.split("\n") if not l.lstrip().startswith("#")]
body = "\n".join(lines)
out = []
on = re.search(r"^on:\n((?:[ ].*\n)+)", body, re.M).group(1)
out.append("W1 " + ("ok" if re.findall(r"^  (\w[\w-]*):", on, re.M) == ["workflow_call"] and set(re.findall(r"^.*pull_request_target.*$", body, re.M)) == set(re.findall(r"^    if: .*github\.event_name == 'pull_request_target'.*$", body, re.M)) else "bad: " + on))
def job(name):
    m = re.search(r"^  %s:\n((?:(?:    .*)?\n)+?)(?=^  \w|\Z)" % name, body, re.M)
    return m.group(1) if m else ""
v, r = job("verify"), job("report")
vp = re.search(r"^    permissions:\n((?:      .*\n)+)", v, re.M); rp = re.search(r"^    permissions:\n((?:      .*\n)+)", r, re.M)
vperm = sorted(re.findall(r"^      ([\w-]+): (\w+)", vp.group(1), re.M)) if vp else None
rperm = sorted(re.findall(r"^      ([\w-]+): (\w+)", rp.group(1), re.M)) if rp else None
out.append("W2 " + ("ok" if vperm == [("contents", "read"), ("issues", "read"), ("pull-requests", "read")] and re.search(r"^permissions: \{\}$", body, re.M) else "bad: %s" % vperm))
out.append("W3 " + ("ok" if rperm == [("checks", "write")] and "actions/checkout" not in r and "needs: verify" in r and "reseal --from" in r and "--head \"$HEAD_SHA\"" in r else "bad: %s" % rperm))
q = job("queue")
qp = re.search(r"^    permissions:\n((?:      .*\n)+)", q, re.M)
qperm = sorted(re.findall(r"^      ([\w-]+): (\w+)", qp.group(1), re.M)) if qp else None
bun = re.search(r"bun-version: (\S+)", v).group(1)
queue_ok = qperm == vperm and "if: github.event_name == 'merge_group'" in q and "checks: write" not in q and "actions/checkout" not in q
queue_ok = queue_ok and "LOKI_VERSION: ${{ inputs.version }}" in q and '"loki-mode@${LOKI_VERSION}" bun@' + bun in q
queue_ok = queue_ok and q.index("npm install") < q.index("GH_TOKEN:") and "loki verify-pr --help" in q and q.rstrip().endswith("loki verify-pr merge-group")
queue_ok = queue_ok and not any(x in q for x in ("neutral", "check-runs", "continue-on-error", "|| true", "gh api", "merge pr"))
out.append("W7 " + ("ok" if queue_ok else "bad: %s" % qperm))
bad = []
for m in re.finditer(r"^(\s+)run: \|\n((?:\1  .*\n|\n)+)", body, re.M):
    if "${{" in m.group(2): bad.append(m.group(2)[:80])
out.append("W4 " + ("ok" if not bad and body.count("run: |") >= 4 else "bad: %s" % bad))
print("\n".join(out))
PY
)"
for w in W1 W2 W3 W4 W7; do
    line="$(grep "^$w " <<< "$wfres")"
    case "$line" in
        "$w ok") case "$w" in W1) ok "W1 the reusable workflow's only trigger is workflow_call, and pull_request_target appears outside comments only as an event the verify and report jobs accept" ;; W2) ok "W2 nothing by default; the verify job (it runs pull request code) reads only: contents, pull-requests, issues" ;;
                   W3) ok "W3 the report job holds only checks: write, checks out nothing, reads the result with reseal --from and posts for the event's head sha" ;; W4) ok "W4 no \${{ }} expression inside any run script (values reach scripts through env)" ;;
                   W7) ok "W7 the reusable queue job checks the combined revision with read-only permissions and pinned tools" ;; esac ;;
        *) bad "$w ${line:-missing}" ;;
    esac
done
# AT: attested statements (#993) and their forge set (#994). The fixture runs a stand-in GitHub and a stand-in Sigstore, signs with the real
# `loki verify-pr attest` and checks every statement with the real `loki verify` in an empty HOME. This set is part of the one gate, so it runs on every
# change to the workflow, the signer and the verifier.
# Planted 2026-12-21, each alone in a committed tree, seen red, restored: the workflow name left out of the identity checks, the event left out, the
# commit pin left out, the log word not compared with the bundle, a checkout step in the sign job, the head comparison left out of the sign job, a
# limit that is not a text read as none, the staging twin left out of the public Sigstore, LOKI_AIRGAP not read, the cancelled check signed.
mkdir -p "$T/at"
at="$(bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/attest-forge.ts" "$ROOT" "$T/at" 2>&1)"
while IFS= read -r l; do case "$l" in "PASS "*) ok "AT ${l#PASS }" ;; "FAIL "*) bad "AT ${l#FAIL }" ;; esac; done <<< "$at"
grep -qx 'FORGE-DONE' <<< "$at" || { bad "AT the forge set did not finish"; tail -15 <<< "$at" | sed 's/^/    | /'; }
# Queue checks run on the combined tree even when both individual revisions pass.
group_marker=''
group_pattern='^ENTERPRISE_GROUP_REPORT \{"scope":"local_git_and_synthetic_sandbox","sha256":"[0-9a-f]{64}"\}$'
if ROOT="$ROOT" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/verify-pr-group.ts" "$T/event.json" >"$T/queue.log" 2>&1
then
    ok "Queue workflows require fresh combined proof for every member"
    if [ -n "${LOKI_ENTERPRISE_GROUP_REPORT:-}" ]; then
        if [ "$(grep -Ec '^ENTERPRISE_GROUP_REPORT([[:space:]]|$)' "$T/queue.log")" = 1 ] &&
            group_marker="$(grep -E "$group_pattern" "$T/queue.log")"; then
            :
        else
            group_marker=''
            bad "Queue checks did not emit one synthetic group digest"
        fi
    fi
else
    bad "Queue checks: $(sed '/^ENTERPRISE_GROUP_REPORT/d' "$T/queue.log")"
fi
rel="$ROOT/scripts/release.sh"
if grep -q 'for f in .github/workflows/loki-verify-pr.yml docs/verify-pr.md; do' "$rel" && grep -q '"loki-verify-pr.yml version default"' "$rel" \
   && grep -q '^RELEASE_COMMIT_FILES=.*\.github/workflows/loki-verify-pr\.yml docs/verify-pr\.md"' "$rel"; then
    cp "$WF" "$T/wf.yml"; cp "$ROOT/docs/verify-pr.md" "$T/doc.md"
    for f in "$T/wf.yml" "$T/doc.md"; do sed -E -i.bak 's#(loki-verify-pr\.yml@v)[0-9]+\.[0-9]+\.[0-9]+#\19.9.9#' "$f"; done
    sed -E -i.bak "s/^([[:space:]]*default: ')[0-9]+\.[0-9]+\.[0-9]+(')\$/\19.9.9\2/" "$T/wf.yml"
    if grep -q 'loki-verify-pr\.yml@v9\.9\.9$' "$T/wf.yml" && grep -q 'loki-verify-pr\.yml@v9\.9\.9$' "$T/doc.md" && grep -q "^        default: '9.9.9'$" "$T/wf.yml" \
       && grep -q "loki-verify-pr\.yml@v$VERSION_NOW\$" "$WF" && grep -q "default: '$VERSION_NOW'\$" "$WF" && grep -q "loki-verify-pr\.yml@v$VERSION_NOW\$" "$ROOT/docs/verify-pr.md"
    then ok "W5 release.sh bumps the reusable workflow (caller ref and version default) and docs/verify-pr.md, stages both, and both name v$VERSION_NOW today"
    else bad "W5 the release.sh patterns do not match the files' version slots"; fi
else bad "W5 release.sh does not bump or stage loki-verify-pr.yml and docs/verify-pr.md"; fi
# W6: loki verify-pr runs on Bun; a runner without Bun gets the bash route, which has no verify-pr (FireLater PR 118 on 11.247.0).
w6="$(python3 -I - "$WF" <<'PY6'
import re, sys
body = open(sys.argv[1]).read()
jobs = re.split(r"^  (verify|report):\n", body, flags=re.M)
bad = []
for name in ("verify", "report"):
    if name not in jobs: bad.append(name + " missing"); continue
    j = jobs[jobs.index(name) + 1]
    b = j.find("oven-sh/setup-bun@"); l = j.find("npm install -g")
    if b < 0 or l < 0 or b > l: bad.append(name)
print("ok" if not bad else "bad " + ",".join(bad))
PY6
)"
[ "$w6" = ok ] && ok "W6 both jobs install Bun (oven-sh/setup-bun) before loki" || bad "W6 a job runs loki without Bun first: $w6"
# NET1-NET4: what the check sends to Loki's makers. The real bin/loki runs as on a GitHub runner: CI set, a home folder never used before, the opt-outs
# lib.sh sets replaced by the workflow setting. curl, wget and the model CLIs are stand-ins that record their call, and every fetch of Bun goes to a recording proxy.
mkdir -p "$T/nbin"
for c in curl wget claude opencode; do printf '#!/bin/bash\nprintf "%%s %%s\\n" "%s" "$*" >> "$NET_LOG"\nexit 0\n' "$c" > "$T/nbin/$c"; done; chmod +x "$T/nbin/"*
cat > "$T/proxy.py" <<'PYN'
import socketserver, sys
class H(socketserver.StreamRequestHandler):
    def handle(self):
        with open(sys.argv[1], "a") as f: f.write("proxy " + self.rfile.readline().decode("latin1").strip() + "\n")
        self.wfile.write(b"HTTP/1.1 502 no\r\ncontent-length: 0\r\n\r\n")
s = socketserver.ThreadingTCPServer(("127.0.0.1", 0), H); s.daemon_threads = True
open(sys.argv[2], "w").write(str(s.server_address[1]) + "\n"); s.serve_forever()
PYN
: > "$T/net.proxy"; python3 -I "$T/proxy.py" "$T/net.proxy" "$T/net.port" & net_pid=$!
for _ in $(seq 100); do [ -s "$T/net.port" ] && break; sleep 0.05; done; nport="$(cat "$T/net.port")"
# Bun prefers lowercase proxy settings. Route all test requests, including the positive control, to the same local recorder.
recorder="http://127.0.0.1:$nport"
net_env=("HTTP_PROXY=$recorder" "HTTPS_PROXY=$recorder" "http_proxy=$recorder" "https_proxy=$recorder" NO_PROXY= no_proxy=)
net_dir="$T/nw"
# netrun <name> [VAR=value...] -- <loki arguments>: sets nrc; calls go to $T/net-<name>.
netrun() { local name="$1" v=(); shift; while [ "$1" != -- ]; do v+=("$1"); shift; done; shift
    export V_LOG="$T/v-net"; mkdir -p "$T/nh-$name" "$T/nw"; : > "$T/net-$name"
    (cd "$net_dir" && env -u LOKI_TELEMETRY_DISABLED -u DO_NOT_TRACK -u LOKI_NO_UPDATE_CHECK HOME="$T/nh-$name" NET_LOG="$T/net-$name" PATH="$T/nbin:$T/gbin:$PATH" CI=true GITHUB_ACTIONS=true "${net_env[@]}" \
        LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" LOKI_VPR_DOCKER="$T/bin/docker" LOKI_VPR_IMAGE=img:1 "${v[@]+"${v[@]}"}" bash "$ROOT/bin/loki" "$@" > "$T/net-$name.out" 2>&1 < /dev/null); nrc=$?; }
netrun help LOKI_TELEMETRY_DISABLED=true -- verify-pr --help; n1=$nrc
post_host=()
link_report="${LOKI_ENTERPRISE_LINK_REPORT:-}"
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] && [ -z "$link_report" ]; then
    link_report="$T/enterprise-first-verification.json"
fi
if [ -n "$link_report" ]; then
    # A distinct synthetic repository goes from tenancy registration through
    # local onboarding to its first offline verification.
    company="enterprise-fixture"; org="enterprise-01"; project="checkout"
    repo="$org/repo-001"; remote="https://github.enterprise.test/$repo.git"
    post_host=(GH_HOST=github.enterprise.test GH_ENTERPRISE_TOKEN="$ETOK")
    checkout="$T/enterprise-checkout"
    enterprise_cli() {
        (cd "$checkout" && env LOKI_CONTROL_DB="$T/enterprise.db" LOKI_TELEMETRY_DISABLED=true LOKI_TS_ENTRY="$ROOT/loki-ts/src/cli.ts" \
            bash "$ROOT/bin/loki" "$@")
    }
    if git clone -q --local "$T/pr" "$checkout" &&
        git -C "$checkout" remote set-url origin "$remote" &&
        git -C "$checkout" update-ref refs/pull/7/head "$V_HEAD" &&
        git -C "$checkout" config uploadpack.allowAnySHA1InWant true &&
        enterprise_cli control tenancy company create "$company" > "$T/enterprise-company" &&
        enterprise_cli control tenancy org create "$org" > "$T/enterprise-org" &&
        enterprise_cli control tenancy company org "$company" --add "$org" > "$T/enterprise-membership" &&
        enterprise_cli control tenancy org repos "$org" --project "$project" --add "$repo" > "$T/enterprise-repos" &&
        git -C "$checkout" rev-parse HEAD > "$T/enterprise-onboard-head" &&
        git -C "$checkout" remote get-url origin > "$T/enterprise-onboard-origin" &&
        enterprise_cli onboard --json > "$T/enterprise-onboard"; then
        net_dir="$checkout"
        netrun check LOKI_TELEMETRY_DISABLED=true "${post_host[@]}" FAKE_REPO="$checkout" FAKE_URL="$remote" -- verify-pr "$repo#7" --json --out "$T/nw/out"; n2=$nrc
        netrun hold LOKI_TELEMETRY_DISABLED=true "${post_host[@]}" FAKE_REPO="$checkout" FAKE_URL="$remote" STUB_NO_IMAGE=1 LOKI_VPR_IMAGE=missing-local-image:1 -- verify-pr "$repo#7" --json --out "$T/nw/hold"; hold_rc=$nrc
        if git -C "$checkout" rev-parse HEAD > "$T/enterprise-verified-head" &&
            git -C "$checkout" remote get-url origin > "$T/enterprise-verified-origin" &&
            python3 -IB - "$T" "$link_report" "$company" "$org" "$project" "$repo" "$V_BASE" "$V_HEAD" "$n2" "$hold_rc" <<'PYLINK'
import hashlib, json, pathlib, sqlite3, sys

work, report = map(pathlib.Path, sys.argv[1:3])
company, org, project, repo, base, head, code, hold_code = sys.argv[3:]
origin = f"https://github.enterprise.test/{repo}.git"
for phase in ("onboard", "verified"):
    assert (work / f"enterprise-{phase}-head").read_text().strip() == head
    assert (work / f"enterprise-{phase}-origin").read_text().strip() == origin
with sqlite3.connect((work / "enterprise.db").as_uri() + "?mode=ro", uri=True) as conn:
    assert conn.execute("select company_id from orgs where id = ?", (org,)).fetchone() == (company,)
    assert conn.execute("select repo from project_repos where org_id = ? and project_id = ?", (org, project)).fetchall() == [(repo,)]
onboard = (work / "enterprise-onboard").read_bytes()
result = (work / "nw/out/verify-pr-result.json").read_bytes()
hold = (work / "nw/hold/verify-pr-result.json").read_bytes()
info, first, blocked = json.loads(onboard), json.loads(result), json.loads(hold)
assert info["scope"] == "current_folder" and info["executed"] is False and "python" in info["stacks"]
for evidence in (first, blocked):
    assert (evidence["pr"]["repo"], evidence["pr"]["number"], evidence["base"], evidence["head"]) == (repo, 7, base, head)
    assert evidence["pr"].get("host") == "github.enterprise.test"
assert (code, first["verdict"], first["blocked"], first["source"]) == ("4", "NOT PROVEN", False, "pr-tests"), first
expected_first = {"outcome": "unproven", "basis": "insufficient_evidence", "follow_up": "inspect_check_results"}
assert all(first["decision"].get(k) == v for k, v in expected_first.items()), first
assert any("without a runner report showing a passing test on head" in reason for reason in first["reasons"]), first
assert (hold_code, blocked["verdict"], blocked["blocked"]) == ("2", "NOT PROVEN", True), blocked
expected_blocked = {"outcome": "blocked", "basis": "image", "follow_up": "check_container_image"}
assert all(blocked["decision"].get(k) == v for k, v in expected_blocked.items()), blocked
for evidence in (first, blocked):
    assert (evidence["decision"]["head"], evidence["decision"]["base"], evidence["decision"]["merge_authorized"]) == (head, base, False)
assert any("image not present locally: missing-local-image:1" in reason for reason in blocked["reasons"]), blocked
summary = dict(company=company, organisation=org, project=project, repository=repo, change=f"{repo}#7", origin=origin,
               base=base, head=head, verdict=first["verdict"], exit_code=int(code), decision=first["decision"],
               hold=dict(exit_code=int(hold_code), decision=blocked["decision"], reasons=blocked["reasons"],
                         verification_sha256=hashlib.sha256(hold).hexdigest()),
               reasons=first["reasons"], evidence="offline_synthetic_fixture",
               onboarding_sha256=hashlib.sha256(onboard).hexdigest(), verification_sha256=hashlib.sha256(result).hexdigest())
with report.open("x") as out:
    json.dump(summary, out)
    out.write("\n")
print("ENTERPRISE_FIRST_VERIFICATION " + json.dumps(summary, separators=(",", ":")))
PYLINK
        then ok "enterprise handoff verifies the registered checkout and records why the first change stays on hold"
        else bad "enterprise handoff did not preserve the expected first decision and missing-image hold"; fi
    else
        bad "enterprise handoff could not register and onboard the synthetic checkout"
        netrun check LOKI_TELEMETRY_DISABLED=true -- verify-pr "o/r#7" --json --out "$T/nw/out"; n2=$nrc
    fi
else
    netrun check LOKI_TELEMETRY_DISABLED=true -- verify-pr "o/r#7" --json --out "$T/nw/out"; n2=$nrc
fi
netrun post LOKI_TELEMETRY_DISABLED=true ${post_host[@]+"${post_host[@]}"} -- verify-pr reseal --from "$T/nw/out/verify-pr-result.json" --out "$T/nw/out" --post; n3=$nrc
netrun homeon LOKI_TELEMETRY=on LOKI_TELEMETRY_DISABLED=true -- verify-pr --help; n4=$nrc
# The same command with default reports, last: once its report is in the log, the earlier ones, sent the same way, had their time too.
netrun control -- verify-pr --help
for _ in $(seq 200); do grep -q '^curl ' "$T/net-control" && break; sleep 0.05; done
[ ! -s "$T/net.proxy" ] && quiet=1 || quiet=0
env "${net_env[@]}" bun --no-env-file --config=/dev/null -e 'await fetch("https://loki.invalid/").catch(() => {})' >/dev/null 2>&1
kill "$net_pid" 2>/dev/null; wait "$net_pid" 2>/dev/null
if grep -q '^curl .*posthog' "$T/net-control" && grep -q '^proxy CONNECT loki.invalid' "$T/net.proxy"; then ok "NET1 the recorders see a usage report sent with curl and a fetch made by Bun"; else bad "NET1 control: expected both the usage stub and the Bun recorder to receive a call"; fi
if [ "$n1" = 0 ] && grep -q 'loki verify-pr init' "$T/net-help.out" && [ "$n2" != 2 ] && [ -s "$T/nw/out/verify-pr-result.json" ] && [ "$n3" = 0 ] && grep -q 'check-runs' "$V_LOG.gh" && [ "$quiet" = 1 ] && [ ! -s "$T/net-help" ] && [ ! -s "$T/net-check" ] && [ ! -s "$T/net-post" ]
then ok "NET2 with the workflow opt-out, help, a whole check and posting its result make no call with curl, wget or Bun's fetch and start no model"; else bad "NET2 $n1/$n2/$n3 quiet=$quiet: $(head -c 130 "$T/net-help") $(head -c 130 "$T/net-check") $(head -c 130 "$T/net-post") $(head -c 300 "$T/net-check.out") $(head -c 200 "$T/net.proxy")"; fi
envres="$(python3 -I - "$WF" "$SWF" <<'PYE'
import re, sys
print(" ".join("ok" if re.search(r"^env:\n(?:  .*\n)*?  LOKI_TELEMETRY_DISABLED: 'true'\n", open(f).read(), re.M) else "bad" for f in sys.argv[1:3]))
PYE
)"
[ "$envres" = "ok ok" ] && [ "$n4" = 0 ] && [ ! -s "$T/net-homeon" ] && ok "NET3 both workflow files set LOKI_TELEMETRY_DISABLED for every job, which wins over a runner that has reports turned on" || bad "NET3 files: $envres, run $n4: $(head -c 200 "$T/net-homeon")"
kinds="$(grep -F '`FAILED` (' "$doc")"; [[ "$kinds" != *"(a red result)"* ]] && ! grep -q 'This Hub' "$doc" && grep -qF "read the colour from the check run's \`conclusion\`" <<< "$(tr '\n' ' ' < "$doc")" || bad "NET4 the docs call FAILED the colour red, or name a Hub the reader does not have"
doc_sends="$(sed -n '/^## What the Loki verify check sends, and where$/,/^## /p' "$doc")"
[ "$(grep -c '^- ' <<< "$doc_sends")" = 6 ] && grep -qx -- "- It calls no model. It sends nothing to Loki's makers." <<< "$doc_sends" && ok "NET4 the docs have the six lines on what the check sends" || bad "NET4 $doc_sends"
# B1: the bash route (no Bun) names the Bun requirement instead of "Unknown command".
b1="$(bash "$ROOT/autonomy/loki" verify-pr not-a-pr 2>&1)"; b1rc=$?
case "$b1rc:$b1" in 2:*"needs the Bun runtime"*) ok "B1 without Bun, loki verify-pr says it needs Bun (exit 2)" ;; *) bad "B1 rc=$b1rc: $b1" ;; esac

# ---- blind roads: one record per use of verify-pr, review and heal (version, seconds, dollars) ----
use_row() { # <file> <use> <usd as json>
    python3 -I -c 'import json,sys
r=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
u=r[0]
ok=len(r)==1 and u["use"]==sys.argv[2] and u["loki_version"]==sys.argv[4] and type(u["seconds"]) is int and u["seconds"]>=0 and u["usd"]==json.loads(sys.argv[3])
sys.exit(0 if ok else 1)' "$1" "$2" "$3" "$(tr -d '[:space:]' < "$ROOT/VERSION")" 2>/dev/null
}
mkdir -p "$T/use/vpr" "$T/use/repo/.loki" "$T/use/bin" "$T/use/code/.loki"
printf 'const vp = await import(`${process.env.ROOT}/loki-ts/src/commands/verify_pr.ts`);\nawait vp.runVerifyPr(["o/r#7"], { prMeta: () => { throw new Error("stand-in"); }, out: () => {}, err: () => {} });\n' > "$T/use/vpr.ts"
(cd "$T/use/vpr" && ROOT="$ROOT" bun --no-env-file --config=/dev/null "$T/use/vpr.ts") >/dev/null 2>&1
use_row "$T/use/vpr/.loki/uses.jsonl" verify-pr 0 && ok "USE1 a verify-pr check leaves one record: version, seconds and 0 dollars (no model call)" || bad "USE1 $(cat "$T/use/vpr/.loki/uses.jsonl" 2>&1)"
git -C "$T/use/repo" init -q; echo a > "$T/use/repo/a.txt"; git -C "$T/use/repo" add a.txt; git -C "$T/use/repo" -c user.name=t -c user.email=t@example.com -c commit.gpgSign=false -c core.hooksPath=/dev/null commit -q -m base; echo b >> "$T/use/repo/a.txt"
(cd "$T/use/repo" && env -u LOKI_DIR bash "$ROOT/autonomy/loki" review --format json) >/dev/null 2>&1
use_row "$T/use/repo/.loki/uses.jsonl" review 0 && ok "USE2 a review leaves one record: version, seconds and 0 dollars" || bad "USE2 $(cat "$T/use/repo/.loki/uses.jsonl" 2>&1)"
cat > "$T/use/bin/claude" <<'SH'
#!/bin/bash
case " $* " in *" --version "*) echo "2.0.0 (Claude Code)"; exit 0 ;; *" --help "*) echo "--print --output-format --verbose"; exit 0 ;; esac
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"mapped"}]}}'
echo '{"type":"result","total_cost_usd":0.25}'
SH
chmod +x "$T/use/bin/claude"
heal_out="$(cd "$T/use/code" && env -u LOKI_DIR PATH="$T/use/bin:$PATH" LOKI_CLAUDE_CLI="$T/use/bin/claude" LOKI_PROVIDER=claude bash "$ROOT/autonomy/loki" heal "$T/use/code" 2>&1)"
use_row "$T/use/code/.loki/uses.jsonl" heal 0.25 && [ ! -e "$T/use/code/.loki/healing/.use-cost" ] && ok "USE3 a heal session leaves one record with the dollars the session reported" || bad "USE3 $(cat "$T/use/code/.loki/uses.jsonl" 2>&1) | $(tail -5 <<< "$heal_out")"

# ---- the heal gates (autonomy/hooks/migration-hooks.sh) ----
HG="$T/heal-gate"; mkdir -p "$HG/bin" "$HG/code/.loki/healing/behavioral-baseline"
printf '#!/bin/sh\nexit 0\n' > "$HG/bin/npm"; chmod +x "$HG/bin/npm"; : > "$HG/code/marker"
hg() { (cd "$HG" && env -u LOKI_TEST_COMMAND LOKI_HEAL_MODE=true PATH="$HG/bin:$PATH" "$@" 2>&1); }
hsrc='. "$1/autonomy/hooks/migration-hooks.sh"'
o="$(hg LOKI_CODEBASE_PATH=code LOKI_TEST_COMMAND='test -f marker' bash -c "$hsrc; hook_healing_phase_gate stabilize isolate" _ "$ROOT")" \
    && ok "HG1 a set LOKI_TEST_COMMAND runs in the codebase" || bad "HG1 $o"
echo '{"scripts":{"test":"x"}}' > "$HG/code/package.json"
echo '{"boundary":"cli:a","command":"echo new","stdout":"old","exit_code":0}' > "$HG/code/.loki/healing/behavioral-baseline/boundary-a.json"
o="$(hg LOKI_CODEBASE_PATH=code bash -c "$hsrc; hook_healing_phase_gate modernize validate" _ "$ROOT")"; rc=$?
[ "$rc" = 1 ] && grep -q '\[CHANGED\] cli:a' <<< "$o" && ok "HG2 the test command does not move the gate: a changed boundary under a relative path still blocks" || bad "HG2 rc=$rc $o"
echo '{' > "$HG/code/.loki/healing/behavioral-baseline/boundary-a.json"
o="$(hg bash -c "$hsrc; hook_compare_behavioral_baseline code" _ "$ROOT")"; rc=$?
[ "$rc" = 1 ] && grep -q 'unreadable golden-master' <<< "$o" && ok "HG3 an unreadable baseline artifact counts as changed" || bad "HG3 rc=$rc $o"
rm "$HG/code/.loki/healing/behavioral-baseline/boundary-a.json"
echo '[{"id":"reads","command":"cat"},{"id":"big","command":"printf %02000000d 0"}]' > "$HG/code/.loki/healing/boundaries.json"
o="$(hg bash -c "$hsrc; hook_capture_behavioral_baseline code && hook_compare_behavioral_baseline code" _ "$ROOT")"; rc=$?
[ "$rc" = 0 ] && grep -q 'captured 2 golden-master' <<< "$o" && grep -q 'all 2 boundary' <<< "$o" \
    && ok "HG4 a boundary that reads stdin eats no other, and a 2 MB output is captured and compared" || bad "HG4 rc=$rc $(head -c 600 <<< "$o")"
echo '[{"id":"fails","command":"echo no; exit 3"}]' > "$HG/code/.loki/healing/boundaries.json"; rm -f "$HG/code/.loki/healing/behavioral-baseline"/boundary-*.json
o="$(hg bash -c "$hsrc; hook_capture_behavioral_baseline code; hook_compare_behavioral_baseline code" _ "$ROOT")"; rc=$?
[ "$rc" = 0 ] && grep -q '1 boundary(ies) equivalent' <<< "$o" && ok "HG5 a boundary that exits non-zero is captured and compared, not the end of the gate" || bad "HG5 rc=$rc $o"

[ "$_min_fail" != 0 ] || [ -z "$group_marker" ] || printf '%s\n' "$group_marker"
finish
