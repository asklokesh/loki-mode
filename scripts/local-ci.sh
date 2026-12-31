#!/usr/bin/env bash
# scripts/local-ci.sh - the one pre-push and release gate. Runs exactly the tests under
# tests/min/ (hermetic, offline, no model calls; bash -n and the Python parse are
# the first of them). GitHub runs no test workflow; this is the only test gate.
#
#   bash scripts/local-ci.sh                     run everything, cheap tests first
#   LOCAL_CI_ONLY=hygiene,pack-contents bash scripts/local-ci.sh    run a subset
#   LOCAL_CI_JOBS=1 bash scripts/local-ci.sh     one test at a time (default 4 at a time)
#
# Split over N machines. Every machine checks out the same commit, clean, and every command of one round
# takes the same new LOCAL_CI_RUN_ID, so a result left from an earlier round never counts:
#   LOCAL_CI_RUN_ID=r1 bash scripts/local-ci.sh --shard 2/8 ~/shards   run part 2 of 8, write ~/shards/shard-2-of-8.txt
#   LOCAL_CI_RUN_ID=r1 bash scripts/local-ci.sh --shard-check 8 ~/shards   pass only when all 8 results are there and passed
#   bash scripts/local-ci.sh --shard-list 2/8    name the suites of part 2 of 8 and stop
# Only --shard-check says the whole gate passed. A passing shard leaves no release-evidence record.
# A plain Ubuntu machine is set up with: bash tests/min/fixtures/setup-ubuntu.sh
#
# Needs bun, node, python3, git and npm on PATH. loki-ts/dist is not committed: this
# script installs loki-ts dependencies when missing and builds dist when it is missing
# or older than loki-ts/src, VERSION or the build script (the tests run the bundle). Exit 0 only when
# every selected test passes. There is one tier; LOCAL_CI_TIER is not read.
set -uo pipefail
CALLER_DIR="$PWD"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT" || exit 2
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

TESTS=(syntax hygiene version-consistency release-notes docker-and-zip-sources pack-contents
       cli-entrypoints mcp-server newcomer-path receipt-roundtrip redaction detect-gates typecheck dist-freshness engine10-e2e-stub scope-and-fix auto-route one-line-goal stacks triage-router
       decompose-and-intake workspace wide h2h-harness learn-from-runs issue-context issue-action outcome-metrics run-safety context-pack host-guard control-ui
       providers-supported trigger-server github-app sdk-clients adapters policy delivery repo-record verify-pr transform estate traces
       trim-notice review-lead choose-floor stacked-ready own-loop failure-lines)

# A release receipt must name every scheduled script. Listing never builds or runs them.
if [ "${1:-}" = "--list" ]; then printf '%s\n' "${TESTS[@]}"; exit 0; fi

# Expected seconds per suite, only to balance shards: a wrong number costs wall time, never coverage. A suite
# that is not named here counts as SHARD_DEFAULT_WEIGHT and is still assigned to a part.
SHARD_WEIGHTS=(engine10-e2e-stub:1800 scope-and-fix:1800 run-safety:900 decompose-and-intake:900
    docker-and-zip-sources:600 cli-entrypoints:600 newcomer-path:400 auto-route:400 learn-from-runs:400
    host-guard:400 h2h-harness:400 control-ui:400 receipt-roundtrip:300 one-line-goal:300 release-notes:200
    context-pack:200 providers-supported:200 adapters:200 delivery:200 verify-pr:200 policy:200)
SHARD_DEFAULT_WEIGHT=60

shard_weight() { # shard_weight <suite>: sets weight
    local pair
    weight=$SHARD_DEFAULT_WEIGHT
    for pair in "${SHARD_WEIGHTS[@]}"; do
        if [ "${pair%:*}" = "$1" ]; then weight="${pair##*:}"; return; fi
    done
}

# The same answer on every machine at one commit: longest first (ties keep the TESTS order), each into the
# part with the least time so far (ties take the lowest number). Sets part_suites, in TESTS order.
shard_plan() { # shard_plan <index> <count>
    local index="$1" count="$2" t i j best weight
    local -a sorted=() sizes=() load=()
    local mine=" "
    for t in "${TESTS[@]}"; do
        shard_weight "$t"
        i=${#sorted[@]}
        while [ "$i" -gt 0 ] && [ "${sizes[$((i - 1))]}" -lt "$weight" ]; do
            sorted[i]="${sorted[$((i - 1))]}"; sizes[i]="${sizes[$((i - 1))]}"
            i=$((i - 1))
        done
        sorted[i]="$t"; sizes[i]="$weight"
    done
    for ((j = 0; j < count; j++)); do load[j]=0; done
    for ((i = 0; i < ${#sorted[@]}; i++)); do
        best=0
        for ((j = 1; j < count; j++)); do
            [ "${load[$j]}" -ge "${load[$best]}" ] || best=$j
        done
        load[best]=$((load[best] + sizes[i]))
        [ "$best" -ne $((index - 1)) ] || mine="$mine${sorted[$i]} "
    done
    part_suites=()
    for t in "${TESTS[@]}"; do
        case "$mine" in *" $t "*) part_suites+=("$t") ;; esac
    done
}

shard_count_ok() { # a count above the number of suites would make an empty part
    [[ "$1" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$1" -le "${#TESTS[@]}" ]
}

shard_parse() { # shard_parse <I/N>: sets shard_i and shard_n, or ends the run
    if [[ "${1:-}" =~ ^([1-9][0-9]{0,3})/([1-9][0-9]{0,3})$ ]]; then
        shard_i="${BASH_REMATCH[1]}"; shard_n="${BASH_REMATCH[2]}"
        if [ "$shard_i" -le "$shard_n" ] && shard_count_ok "$shard_n"; then return 0; fi
    fi
    echo "local-ci: a shard is I/N with 1 <= I <= N <= ${#TESTS[@]} (got '${1:-}')" >&2
    exit 2
}

shard_field() { sed -n "s/^$1=//p" "$2"; } # shard_field <key> <result file>

# Every part must be present, from this round and this commit, clean, name exactly its suites and have exit 0.
shard_check() { # shard_check <count> <dir>
    local count="$1" dir="$2" i file head bad=0 total=0 why
    head="$(git rev-parse HEAD 2>/dev/null)" || { echo "local-ci: cannot read HEAD" >&2; return 2; }
    for ((i = 1; i <= count; i++)); do
        shard_plan "$i" "$count"
        file="$dir/shard-$i-of-$count.txt"
        why=""
        if [ "${#part_suites[@]}" -eq 0 ]; then why="no suite is assigned to it"
        elif [ ! -s "$file" ]; then why="its result is missing or empty ($file)"
        elif [ "$(shard_field run "$file")" != "$LOCAL_CI_RUN_ID" ]; then why="its result is from another round"
        elif [ "$(shard_field commit "$file")" != "$head" ]; then why="it ran another commit"
        elif [ "$(shard_field suites "$file")" != "${part_suites[*]}" ]; then why="it does not name the suites of this part"
        elif [ "$(shard_field exit "$file")" != 0 ]; then why="it did not pass (exit=$(shard_field exit "$file"))"
        elif [ "$(shard_field dirty "$file")" != no ]; then why="its checkout was not clean"
        fi
        total=$((total + ${#part_suites[@]}))
        if [ -n "$why" ]; then
            echo "FAIL  shard $i/$count: $why: ${part_suites[*]-}" >&2
            bad=$((bad + 1))
        else
            printf 'PASS  shard %s/%s: %s\n' "$i" "$count" "${part_suites[*]}"
        fi
    done
    if [ "$total" -ne "${#TESTS[@]}" ]; then
        echo "local-ci: the parts name $total suites, the plan has ${#TESTS[@]}" >&2
        return 1
    fi
    if [ "$bad" -gt 0 ]; then echo "local-ci: FAILED: $bad of $count shards" >&2; return 1; fi
    echo "local-ci: all $total tests passed in $count shards"
}

shard=""
shard_i=""
shard_n=""
shard_dir=""
part_suites=()
case "${1:-}" in
    --shard-list)
        shard_parse "${2:-}"
        shard_plan "$shard_i" "$shard_n"
        printf '%s\n' "${part_suites[@]}"
        exit 0 ;;
    --shard | --shard-check)
        if [ -n "${LOCAL_CI_ONLY:-}" ] || [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
            echo "local-ci: $1 runs the plain full plan: unset LOCAL_CI_ONLY and LOKI_ENTERPRISE_SIMULATION" >&2
            exit 2
        fi
        if [ "$#" -ne 3 ] || [ -z "$3" ] || ! [[ "${LOCAL_CI_RUN_ID:-}" =~ ^[A-Za-z0-9._-]+$ ]]; then
            echo "local-ci: usage: LOCAL_CI_RUN_ID=<id> bash scripts/local-ci.sh --shard I/N <result dir> | --shard-check N <result dir>" >&2
            exit 2
        fi
        # A relative result dir is the caller's, but this script has moved to the checkout root.
        case "$3" in /*) shard_dir="$3" ;; *) shard_dir="$CALLER_DIR/$3" ;; esac
        if [ "$1" = --shard-check ]; then
            shard_count_ok "${2:-}" || { echo "local-ci: a shard count is 1 to ${#TESTS[@]} (got '${2:-}')" >&2; exit 2; }
            shard_check "$2" "$shard_dir"
            exit $?
        fi
        shard_parse "$2"
        shard="$shard_i/$shard_n"
        mkdir -p "$shard_dir" && shard_dir="$(cd "$shard_dir" && pwd -P)" || exit 2
        # A result inside the checkout would make its own tree dirty, and hygiene would read it.
        case "$shard_dir/" in "$ROOT"/*) echo "local-ci: put the result dir outside the checkout" >&2; exit 2 ;; esac ;;
esac
# Resolve both paths before any dependency, build or suite side effect.
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    if [ -z "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ] ||
       ! offline_checkout="$(cd -- "$LOKI_OFFLINE_DEPENDENCIES_ROOT" 2>/dev/null && pwd -P)" ||
       [ "$offline_checkout" != "$(pwd -P)" ]; then
        echo "local-ci: enterprise evidence requires this checkout's preinstalled dependencies" >&2
        exit 2
    fi
    export LOKI_OFFLINE_DEPENDENCIES_ROOT="$offline_checkout"
fi
supplement=0
if [ "${1:-}" = --enterprise-supplement ]; then
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" != 1 ] || [ -n "${LOCAL_CI_ONLY:-}" ]; then
        echo "local-ci: supplemental evidence requires the full offline enterprise round" >&2
        exit 2
    fi
    supplement=1
fi
selected=("${TESTS[@]}")
if [ -n "$shard" ]; then
    shard_plan "$shard_i" "$shard_n"
    [ "${#part_suites[@]}" -gt 0 ] || { echo "local-ci: shard $shard has no suite" >&2; exit 2; }
    selected=("${part_suites[@]}")
    echo "local-ci: shard $shard: ${selected[*]}"
fi
if [ -n "${LOCAL_CI_ONLY:-}" ]; then
    selected=()
    IFS=',' read -r -a want <<< "$LOCAL_CI_ONLY"
    for w in "${want[@]}"; do
        if [ -f "tests/min/$w.sh" ]; then selected+=("$w"); else echo "local-ci: no such test: $w" >&2; exit 2; fi
    done
fi

# Record a full attempt before building. An interruption, failure or unfinished run
# must supersede a previous pass on this revision. Subset runs leave no record.
ev_record=""
ev_dirty() { # sets dirty: no only when the tree was clean at the start, is clean now and HEAD did not move
    dirty=yes
    if [ -z "$ev_st0" ] && [ -z "$(git status --porcelain --untracked-files=all 2>/dev/null || echo unknown)" ] &&
       [ "$(git rev-parse HEAD 2>/dev/null)" = "$ev_sha0" ]; then dirty=no; fi
}
shard_record() { # shard_record <status>: the result --shard-check reads
    local dirty file
    [ -n "$shard" ] || return 0
    file="$shard_dir/shard-$shard_i-of-$shard_n.txt"
    ev_dirty
    printf 'commit=%s\nrun=%s\ntime=%s\ndirty=%s\nexit=%s\nsuites=%s\n' "$ev_sha0" "$LOCAL_CI_RUN_ID" "$ev_start" "$dirty" "$1" "${selected[*]}" \
        >"$file.new" && mv "$file.new" "$file" || { echo "local-ci: could not save the shard result" >&2; return 1; }
}
suite_record() {
    local status="$1" dirty
    shard_record "$status"
    [ -n "$ev_record" ] || return 0
    # A shard that passed leaves no release-evidence record, like a subset. A failed one writes its record,
    # which names too few suites to pass and supersedes an earlier full pass.
    if [ -n "$shard" ]; then case "$status" in 0 | running) return 0 ;; esac; fi
    ev_dirty
    printf 'commit=%s\ntime=%s\ndirty=%s\nexit=%s\ntests=%s\nsuites=%s\n' "$ev_sha0" "$ev_start" "$dirty" "$status" "${#selected[@]}" "${selected[*]}" \
        >"$ev_record.new" && mv "$ev_record.new" "$ev_record" || echo "local-ci: could not save the full suite result" >&2
}
if [ -z "${LOCAL_CI_ONLY:-}" ]; then
    ev_sha0="$(git rev-parse HEAD 2>/dev/null || true)"
    ev_st0="$(git status --porcelain --untracked-files=all 2>/dev/null || echo unknown)"
    ev_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    ev_dir="${LOKI_RELEASE_EVIDENCE_DIR:-$HOME/.loki-dev/release-evidence}/suite"
    if [ -n "$ev_sha0" ] && mkdir -p "$ev_dir" 2>/dev/null; then
        ev_record="$ev_dir/$(date -u +%Y%m%dT%H%M%SZ)-${ev_sha0:0:12}-$$.txt"
        suite_record running
        trap 'suite_record "$?"' EXIT
    fi
    # Replace any earlier result of this part before a build or a suite can stop the run.
    if [ -n "$shard" ]; then
        shard_record running || exit 2
        trap 'suite_record "$?"' EXIT
    fi
    # A full script list can still skip most of a script. Do not count such a
    # run as release evidence, even if every selected check would pass.
    for filter in SHIP_LEGS RUNNER_LEGS SAY_LEGS OW_ONLY OW_LEG; do
        if [ -n "${!filter:-}" ]; then
            echo "local-ci: $filter narrows the full suite. Unset it or use LOCAL_CI_ONLY for a diagnostic run." >&2
            exit 2
        fi
    done
fi

# Build loki-ts/dist once, serially, before any test runs it (parallel tests must not race a build).
if [ ! -f loki-ts/dist/loki.js ] \
   || [ -n "$(find loki-ts/src loki-ts/scripts loki-ts/data VERSION -type f -newer loki-ts/dist/loki.js -print -quit 2>/dev/null)" ]; then
    if [ ! -d loki-ts/node_modules ]; then
        if [ -n "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then
            echo "local-ci: missing offline loki-ts dependencies" >&2
            exit 2
        fi
        bun install --cwd loki-ts --frozen-lockfile >&2 || { echo "local-ci: bun install failed in loki-ts" >&2; exit 2; }
    fi
    (cd loki-ts && bun run build >&2) || { echo "local-ci: loki-ts build failed" >&2; exit 2; }
fi

out="$(mktemp -d "${TMPDIR:-/tmp}/loki-local-ci.XXXXXX")" || exit 2
pids=()
# An old PID may now belong to a different process. On interruption, start
# only at our active jobs and recheck each parent before descending or signalling.
ci_child_of() {
    local parent children child
    # In a container the scheduler itself can be PID 1, never a worker.
    [[ "$1" =~ ^[1-9][0-9]*$ && "$2" =~ ^[1-9][0-9]*$ && "$1" != 1 ]] || return 1
    if parent="$(ps -p "$1" -o ppid= 2>/dev/null)"; then
        [ "${parent//[[:space:]]/}" = "$2" ]
        return
    fi
    # The macOS network sandbox can block ps while allowing a child listing.
    # A failed listing or a partial PID must never authorize a signal.
    children="$(pgrep -P "$2" 2>/dev/null)" || return 1
    while IFS= read -r child; do
        [ "$child" = "$1" ] && return 0
    done <<< "$children"
    return 1
}
kill_tree() { # kill_tree <recorded pid> <parent pid>
    local c children
    ci_child_of "$1" "$2" || return 0
    if children="$(pgrep -P "$1" 2>/dev/null)"; then
        while IFS= read -r c; do
            [ -z "$c" ] || kill_tree "$c" "$1"
        done <<< "$children"
    fi
    ci_child_of "$1" "$2" && kill -TERM "$1" 2>/dev/null || true
}
cleanup() {
    local p
    while IFS= read -r p; do
        case " ${pids[*]-} " in *" $p "*) kill_tree "$p" "$$" ;; esac
    done < <(jobs -rp)
    case "$out" in */loki-local-ci.*) rm -rf -- "$out" ;; esac
}
trap 'rc=$?; cleanup; suite_record "$rc"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Git does not track installed packages. A partial checkout of node_modules
# can lose its manifests during a long verification and still look clean.
check_runtime() {
    [ -z "${LOCAL_CI_ONLY:-}" ] || return 0
    python3 -I - "$out/runtime.json" "$1" <<'PY'
from pathlib import Path
import hashlib, json, sys

snapshot = Path(sys.argv[1])
after = sys.argv[2] == "after"
before = json.loads(snapshot.read_text()) if after else {}
current = {}
for root in map(Path, ("loki-ts", "packages/control-plane", "packages/control-plane/ui", "packages/github-app")):
    # Some test drivers install an absent workspace on first use. Check it
    # once present, without making the scheduler install anything.
    if not (root / "node_modules").is_dir():
        continue
    for name in json.loads((root / "package.json").read_text()).get("dependencies", {}):
        paths = [p / "node_modules" / name / "package.json" for p in (root, *root.parents)]
        manifest = next((p for p in paths if p.is_file()), None)
        if manifest is None:
            sys.exit(f"local-ci: missing {paths[0]}. Check the installed dependencies before retrying.")
        current[str(manifest)] = hashlib.sha256(manifest.read_bytes()).hexdigest()
if after:
    for path, digest in before.items():
        if current.get(path) != digest:
            sys.exit(f"local-ci: {path} changed during verification. Discard this attempt and retry.")
else:
    snapshot.write_text(json.dumps(current))
PY
}
check_runtime before || exit 2

# The tests are hermetic (tests/min/lib.sh: throwaway HOME and temp dir, no model calls), so they run
# LOCAL_CI_JOBS at a time (default 4; 1 = one after another in the order above). Results print in the
# order above as each one finishes; with more than one job the slow tests start first.
JOBS="${LOCAL_CI_JOBS:-4}"
if ! [[ "$JOBS" =~ ^[0-9]+$ ]] || ! [ "$JOBS" -gt 0 ] 2>/dev/null; then
    echo "local-ci: LOCAL_CI_JOBS must be a positive integer" >&2
    exit 2
fi
HEAVY=(run-safety scope-and-fix newcomer-path auto-route engine10-e2e-stub learn-from-runs decompose-and-intake host-guard h2h-harness)

order=()
if [ "$JOBS" -gt 1 ]; then
    for h in "${HEAVY[@]}"; do
        for t in "${selected[@]}"; do [ "$t" = "$h" ] && order+=("$t"); done
    done
fi
for t in "${selected[@]}"; do
    case " ${order[*]-} " in *" $t "*) ;; *) order+=("$t") ;; esac
done

run_one() { # run_one <test>: log to $out/<test>.log, then record seconds and exit code (the rc file marks completion)
    local t="$1" start rc
    shift
    start="$(date +%s)"
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then printf 'BEGIN %s %s\n' "$t" "$(date -u +%FT%TZ)" >&2; fi
    bash "tests/min/$t.sh" "$@" >"$out/$t.log" 2>&1
    rc=$?
    if [ "$rc" = 0 ] && [ "$t" = verify-pr ] && [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] &&
        [ -n "${LOKI_ENTERPRISE_GROUP_REPORT:-}" ] &&
        [ "$(grep -Ec '^ENTERPRISE_GROUP_REPORT([[:space:]]|$)' "$out/$t.log")" != 1 ]; then
        printf '%s\n' "FAIL: verify-pr did not retain one synthetic group digest" >>"$out/$t.log"
        rc=125
    fi
    echo "$(( $(date +%s) - start ))" >"$out/$t.sec"
    echo "$rc" >"$out/$t.rc.tmp" && mv "$out/$t.rc.tmp" "$out/$t.rc"
}

failed=()
next=0      # next entry of "selected" to print
started=0   # next entry of "order" to start
report_ready() {
    local t sec markers
    while [ "$next" -lt "${#selected[@]}" ]; do
        t="${selected[$next]}"
        [ -f "$out/$t.rc" ] || break
        sec="$(cat "$out/$t.sec")"
        markers=""
        if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
            case "$t" in
                docker-and-zip-sources) markers=OFFLINE ;;
                control-ui) markers='TENANCY|CONTROL_DECISIONS|GOAL_PATH|PAIRED_GOAL_PATH|PAIRED_REHEARSAL|DEPENDENCY_REHEARSAL|WRITER_REHEARSAL|SINGLE_REHEARSAL|HUB_POSTGRES|QUEUE_ADVICE' ;;
                decompose-and-intake) markers=RECEIVER_CLI_PLAN ;;
                github-app) markers=GITHUB_APP ;;
                delivery) markers='DELIVERY|SHIP_PROGRAM|MERGE_WITHDRAWAL|QUEUE_RECOVERY|SCHEMA_WRITE_AUTHORITY|SCHEMA_RETIREMENT|ROLLOUT_OWNERSHIP|GITOPS_MOVE|GITOPS_RETRY|HOSTED_PAYMENTS' ;;
                verify-pr) markers='FIRST_VERIFICATION|RUNNER_MATRIX' ;;
                workspace) markers=FEEDBACK ;;
            esac
        fi
        if [ "$(cat "$out/$t.rc")" = 0 ]; then
            printf 'PASS  %-24s %3ss\n' "$t" "$sec"
            if [ "${LOCAL_CI_REPORT_SKIPS:-0}" = 1 ]; then
                sed -nE "s/^[[:space:]]*SKIP[[:space:]:]+/SKIP  $t: /p" "$out/$t.log"
            fi
            if [ -n "$markers" ]; then
                sed -nE "/^[[:space:]]*ENTERPRISE_($markers) /p" "$out/$t.log"
            fi
            if [ "$t" = verify-pr ] && [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] &&
                [ -n "${LOKI_ENTERPRISE_GROUP_REPORT:-}" ]; then
                sed -n '/^ENTERPRISE_GROUP_REPORT /p' "$out/$t.log"
            fi
        else
            printf 'FAIL  %-24s %3ss\n' "$t" "$sec"
            failed+=("$t")
            if [ -n "$markers" ]; then
                sed -nE "/^[[:space:]]*ENTERPRISE_($markers) /p" "$out/$t.log"
                sed -E "/^[[:space:]]*ENTERPRISE_($markers|GROUP_REPORT) /d; s/^/    | /" "$out/$t.log"
            else
                sed 's/^/    | /' "$out/$t.log"
            fi
        fi
        next=$((next + 1))
    done
}
while [ "$next" -lt "${#selected[@]}" ]; do
    while [ "$started" -lt "${#order[@]}" ] && [ "$(jobs -rp | wc -l | tr -d ' ')" -lt "$JOBS" ]; do
        run_one "${order[$started]}" &
        pids+=("$!")
        started=$((started + 1))
    done
    report_ready
    if [ "$next" -lt "${#selected[@]}" ]; then
        # A killed worker or an output failure cannot create a completion file.
        # Check the file after the jobs list, in case it just became visible.
        if [ "$started" -eq "${#order[@]}" ] && [ -z "$(jobs -rp)" ] && [ ! -f "$out/${selected[$next]}.rc" ]; then
            echo "local-ci: missing result for ${selected[$next]}" >&2
            exit 1
        fi
        sleep 0.2
    fi
done
wait
pids=()

# Reuse the three aggregate wrappers once, with overlap removed. Never emit
# suite PASS rows for them or append their names to the historical receipt.
if [ "$supplement" = 1 ]; then
    for t in safe-at-scale runtime runtime2; do
        run_one "$t" --enterprise-supplement &
        pids=("$!")
        rc=125
        if wait "${pids[0]}" && [ -s "$out/$t.rc" ]; then rc="$(cat "$out/$t.rc")"; fi
        pids=()
        sed -nE '/^ENTERPRISE_SUPPLEMENTAL_/p' "$out/$t.log" || rc=125
        sed -nE "s/^[[:space:]]*SKIP[[:space:]:]+/SKIP  $t: /p" "$out/$t.log" || rc=125
        if [ "$rc" != 0 ]; then
            printf 'FAIL  supplemental %s (exit %s)\n' "$t" "$rc"
            sed -E '/^ENTERPRISE_SUPPLEMENTAL_/d; s/^/    | /' "$out/$t.log"
            failed+=("supplemental-$t")
        fi
    done
fi

check_runtime after || exit 2
if [ "${#failed[@]}" -gt 0 ]; then
    echo "local-ci: FAILED: ${failed[*]}" >&2
    exit 1
fi
if [ -n "$shard" ]; then
    echo "local-ci: shard $shard: its ${#selected[@]} tests passed (--shard-check $shard_n says whether all did)"
    exit 0
fi
echo "local-ci: all ${#selected[@]} tests passed"
