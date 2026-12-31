#!/usr/bin/env bash
# scripts/local-ci.sh - the one pre-push and release gate. Runs exactly the tests under
# tests/min/ (hermetic, offline, no model calls; bash -n and the Python parse are
# the first of them). This is the only test gate. GitHub runs it only when a person starts
# .github/workflows/test.yml (the same suites, split by --shard and joined by --shard-check).
#
#   bash scripts/local-ci.sh                     run everything, cheap tests first
#   LOCAL_CI_ONLY=hygiene,pack-contents bash scripts/local-ci.sh    run a subset
#   LOCAL_CI_JOBS=1 bash scripts/local-ci.sh     one test at a time (default 4 at a time)
#   bash scripts/local-ci.sh --jobs 8            8 at a time, each with its own HOME and temp folder; suites in ALONE run by themselves
#   bash scripts/local-ci.sh --failed            only what was red or did not run when last run (not the whole gate)
#
# Each run leaves <name>.result and <name>.log in a run.* folder of its own under LOCAL_CI_RESULTS (default under
# ~/.loki-dev/local-ci; a shard uses its result dir). A suite that did not run, was stopped or printed no count is
# "not run": the round is red. --failed reads last/<name>.result there, which full, shard and --failed runs write
# (LOCAL_CI_ONLY runs do not). A full round also writes times.txt in LOCAL_CI_RESULTS.
# Copy it into each shard's result dir (or name it in LOCAL_CI_TIMES),
# the same file on every machine and for --shard-check, to spread the longest suites first; without it, by name.
#
# Split over N machines. Every machine checks out the same commit, clean, and every command of one round
# takes the same new LOCAL_CI_RUN_ID, so a result left from an earlier round never counts:
#   LOCAL_CI_RUN_ID=r1 bash scripts/local-ci.sh --shard 2/8 ~/shards   run part 2 of 8, write ~/shards/shard-2-of-8.txt
#   LOCAL_CI_RUN_ID=r1 bash scripts/local-ci.sh --shard-check 8 ~/shards   pass only when all 8 results are there and passed
#   bash scripts/local-ci.sh --shard-list 2/8    name the suites of part 2 of 8 and stop
# delivery takes hours whole, so a split round divides it (SPLIT below): each of its parts runs its share of the legs, and --shard-check also fails
# unless every leg ran in exactly one part.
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

jobs_flag=""
only_failed=0
args=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --jobs)
            if ! [[ "${2:-}" =~ ^[1-9][0-9]{0,3}$ ]]; then echo "local-ci: --jobs needs a positive integer" >&2; exit 2; fi
            jobs_flag="$2"; shift 2 ;;
        --failed) only_failed=1; shift ;;
        *) args+=("$1"); shift ;;
    esac
done
set -- ${args[@]+"${args[@]}"}

# A suite that can name its own legs is divided over several parts of a split round: "<suite>:<parts>:<seconds a part when no times file says>".
# Each part is a unit <suite>@<p>of<k>. It gets LOCAL_CI_PART=p/k and writes the legs it knows and the ones it ran to LOCAL_CI_LEGS; --shard-check
# turns the round red when a leg was in no part. Every other run takes the suite whole.
SPLIT=(delivery:6:900)

units=()
for t in "${TESTS[@]}"; do
    k=1
    for s in "${SPLIT[@]}"; do [ "${s%%:*}" != "$t" ] || { k="${s#*:}"; k="${k%:*}"; }; done
    if [ "$k" = 1 ]; then units+=("$t"); else for ((p = 1; p <= k; p++)); do units+=("$t@${p}of$k"); done; fi
done

# A release receipt must name every scheduled script. Listing never builds or runs them.
if [ "${1:-}" = "--list" ]; then printf '%s\n' "${TESTS[@]}"; exit 0; fi

# Seconds per suite from an earlier round, only to balance shards: a wrong number costs wall time, never coverage.
# A suite the file does not name counts as SHARD_DEFAULT_WEIGHT; with no file every suite weighs the same.
SHARD_DEFAULT_WEIGHT=60
times_file=""
if [ -n "${LOCAL_CI_TIMES:-}" ]; then
    case "$LOCAL_CI_TIMES" in /*) times_file="$LOCAL_CI_TIMES" ;; *) times_file="$CALLER_DIR/$LOCAL_CI_TIMES" ;; esac
    [ -f "$times_file" ] || { echo "local-ci: no times file at LOCAL_CI_TIMES=$LOCAL_CI_TIMES" >&2; exit 2; }
fi

weighted() { # one "<seconds> <suite>" line per suite
    local t w
    local s of
    for t in "${units[@]}"; do
        w=1
        if [ -n "$times_file" ]; then
            of=1
            [ "$t" = "${t%@*}" ] || of="${t##*of}"
            w="$(awk -v n="${t%@*}" -v k="$of" '$1 == n && $2 ~ /^[0-9]+$/ { print int($2 / k); exit }' "$times_file")"
            if [ -z "$w" ]; then
                w="$SHARD_DEFAULT_WEIGHT"
                for s in "${SPLIT[@]}"; do [ "${s%%:*}" != "${t%@*}" ] || w="${s##*:}"; done
            fi
        else
            for s in "${SPLIT[@]}"; do [ "${s%%:*}" != "${t%@*}" ] || w=2; done
        fi
        printf '%s %s\n' "$w" "$t"
    done
}

# The same answer on every machine at one commit and one times file: longest first (ties by name), each into the
# part with the least time so far (ties take the lowest number). Sets part_suites, in TESTS order.
shard_plan() { # shard_plan <index> <count>
    local index="$1" count="$2" t j best weight
    local -a load=()
    local mine=" "
    for ((j = 0; j < count; j++)); do load[j]=0; done
    while read -r weight t; do
        best=0
        for ((j = 1; j < count; j++)); do
            [ "${load[$j]}" -ge "${load[$best]}" ] || best=$j
        done
        load[best]=$((load[best] + weight))
        [ "$best" -ne $((index - 1)) ] || mine="$mine$t "
    done < <(weighted | LC_ALL=C sort -k1,1nr -k2,2)
    part_suites=()
    for t in "${units[@]}"; do
        case "$mine" in *" $t "*) part_suites+=("$t") ;; esac
    done
}

shard_count_ok() { # a count above the number of units would make an empty part
    [[ "$1" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$1" -le "${#units[@]}" ]
}

shard_parse() { # shard_parse <I/N>: sets shard_i and shard_n, or ends the run
    if [[ "${1:-}" =~ ^([1-9][0-9]{0,3})/([1-9][0-9]{0,3})$ ]]; then
        shard_i="${BASH_REMATCH[1]}"; shard_n="${BASH_REMATCH[2]}"
        if [ "$shard_i" -le "$shard_n" ] && shard_count_ok "$shard_n"; then return 0; fi
    fi
    echo "local-ci: a shard is I/N with 1 <= I <= N <= ${#units[@]} (got '${1:-}')" >&2
    exit 2
}

shard_field() { sed -n "s/^$1=//p" "$2" 2>/dev/null; } # shard_field <key> <result file>

# One table from the result files: <dir> <suite>... A suite with no result file is not run, never passed.
result_table() {
    local dir="$1" t file status log
    shift
    printf '\n  %-24s %-8s %4s %6s %6s %7s %7s  %s\n' suite status exit passed failed skipped seconds commit
    for t in "$@"; do
        file="$dir/$t.result"
        status="$(shard_field status "$file")"
        [ "$status" = pass ] || [ "$status" = fail ] || status="not run"
        printf '  %-24s %-8s %4s %6s %6s %7s %7s  %.12s\n' "$t" "$status" "$(shard_field exit "$file")" "$(shard_field passed "$file")" \
            "$(shard_field failed "$file")" "$(shard_field skipped "$file")" "$(shard_field seconds "$file")" "$(shard_field commit "$file")"
        if [ "$status" != pass ]; then log="$(shard_field log "$file")"; printf '      log: %s\n' "${log:-none}"; fi
    done
}

# Every part must be present, from this round and this commit, clean, name exactly its suites and have exit 0,
# and every suite must have its own passing result from this round.
shard_check() { # shard_check <count> <dir>
    local count="$1" dir="$2" i file head bad=0 total=0 why
    head="$(git rev-parse HEAD 2>/dev/null)" || { echo "local-ci: cannot read HEAD" >&2; return 2; }
    [ -n "$times_file" ] || { [ ! -f "$dir/times.txt" ] || times_file="$dir/times.txt"; }
    local t unrun
    result_table "$dir" "${units[@]}"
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
        unrun=""
        for t in ${part_suites[@]+"${part_suites[@]}"}; do
            if [ "$(shard_field status "$dir/$t.result")" != pass ] || [ "$(shard_field run "$dir/$t.result")" != "$LOCAL_CI_RUN_ID" ] ||
                [ "$(shard_field commit "$dir/$t.result")" != "$head" ]; then unrun="$unrun $t"; fi
        done
        [ -n "$why" ] || [ -z "$unrun" ] || why="no passing result of this round for:$unrun"
        total=$((total + ${#part_suites[@]}))
        if [ -n "$why" ]; then
            echo "FAIL  shard $i/$count: $why: ${part_suites[*]-}" >&2
            bad=$((bad + 1))
        else
            printf 'PASS  shard %s/%s: %s\n' "$i" "$count" "${part_suites[*]}"
        fi
    done
    if [ "$total" -ne "${#units[@]}" ]; then
        echo "local-ci: the parts name $total suites, the plan has ${#units[@]}" >&2
        return 1
    fi
    local s legs_bad=0
    for s in "${SPLIT[@]}"; do legs_check "${s%%:*}" "$dir" || legs_bad=1; done
    if [ "$bad" -gt 0 ]; then echo "local-ci: FAILED: $bad of $count shards" >&2; return 1; fi
    [ "$legs_bad" = 0 ] || { echo "local-ci: FAILED: the legs of a divided suite did not each run once" >&2; return 1; }
    echo "local-ci: all $total tests passed in $count shards"
}

# Every part of a divided suite knows the same legs, and between them ran each of them exactly once.
legs_check() { # legs_check <suite> <dir>
    local t="$1" dir="$2" u file known="" all ran="" n=0
    for u in "${units[@]}"; do
        [ "${u%@*}" = "$t" ] && [ "$u" != "$t" ] || continue
        file="$dir/$u.legs"
        [ -s "$file" ] || { echo "FAIL  legs of $t: $u recorded none" >&2; return 1; }
        all="$(sed -n 's/^all //p' "$file" | LC_ALL=C sort)"
        [ "$n" = 0 ] || [ "$all" = "$known" ] || { echo "FAIL  legs of $t: $u knows another list of legs than the parts before it" >&2; return 1; }
        known="$all"
        ran="$ran$(sed -n 's/^ran //p' "$file")"$'\n'
        n=$((n + 1))
    done
    [ "$n" -gt 0 ] || return 0
    ran="$(printf '%s' "$ran" | sed '/^$/d' | LC_ALL=C sort)"
    if [ -z "$known" ] || [ "$ran" != "$known" ]; then
        echo "FAIL  legs of $t: not every leg ran exactly once (< known, > ran):" >&2
        diff <(printf '%s\n' "$known") <(printf '%s\n' "$ran") | grep '^[<>]' | head -20 >&2
        return 1
    fi
    printf 'PASS  legs of %s: %s legs, each in one of %s parts\n' "$t" "$(printf '%s\n' "$known" | wc -l | tr -d ' ')" "$n"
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
            shard_count_ok "${2:-}" || { echo "local-ci: a shard count is 1 to ${#units[@]} (got '${2:-}')" >&2; exit 2; }
            shard_check "$2" "$shard_dir"
            exit $?
        fi
        shard_parse "$2"
        shard="$shard_i/$shard_n"
        mkdir -p "$shard_dir" && shard_dir="$(cd "$shard_dir" && pwd -P)" || exit 2
        # A result inside the checkout would make its own tree dirty, and hygiene would read it.
        case "$shard_dir/" in "$ROOT"/*) echo "local-ci: put the result dir outside the checkout" >&2; exit 2 ;; esac ;;
esac
if [ "$only_failed" = 1 ] && { [ -n "$shard" ] || [ -n "${LOCAL_CI_ONLY:-}" ] || [ "${1:-}" = --enterprise-supplement ]; }; then
    echo "local-ci: --failed picks its own suites: it takes no --shard, LOCAL_CI_ONLY or --enterprise-supplement" >&2
    exit 2
fi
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
# Where results and logs stay after the run: a shard uses its result dir, any other run a folder of its own, so two
# rounds never share a log. last/, which --failed reads, is always in the home of results, one file per suite, so a
# shard is known there too and replaces only its own suites. Outside the checkout, or the tree is dirty.
home_results="${LOCAL_CI_RESULTS:-${HOME:-}/.loki-dev/local-ci/$(basename "$ROOT")-$(printf '%s' "$ROOT" | cksum | cut -d' ' -f1)}"
case "$home_results" in /*) ;; *) home_results="$CALLER_DIR/$home_results" ;; esac
case "$home_results/" in "$ROOT"/*) echo "local-ci: put LOCAL_CI_RESULTS outside the checkout" >&2; exit 2 ;; esac
if ! mkdir -p "$home_results/last" 2>/dev/null || ! [ -w "$home_results/last" ]; then
    echo "local-ci: cannot write to $home_results: --failed will not know this round" >&2
    home_results=""
fi
results=""
if [ -n "$shard" ]; then
    results="$shard_dir"
    [ -n "$times_file" ] || { [ ! -f "$shard_dir/times.txt" ] || times_file="$shard_dir/times.txt"; }
fi

selected=("${TESTS[@]}")
if [ "$only_failed" = 1 ]; then
    if [ -z "$home_results" ] || [ -z "$(find "$home_results/last" -name '*.result' -print -quit)" ]; then
        echo "local-ci: --failed needs a last round, and none is recorded in ${home_results:-the results folder}" >&2
        exit 2
    fi
    head_now="$(git rev-parse HEAD 2>/dev/null || true)"
    selected=()
    elsewhere=0
    for t in "${TESTS[@]}"; do
        red=0
        old=0
        for file in "$home_results/last/$t.result" "$home_results/last/$t"@*.result; do
            [ -f "$file" ] || continue
            if [ "$(shard_field status "$file")" != pass ]; then red=1
            elif [ "$(shard_field commit "$file")" != "$head_now" ]; then old=1; fi
        done
        if [ "$red" = 1 ]; then selected+=("$t"); else elsewhere=$((elsewhere + old)); fi
    done
    [ "$elsewhere" = 0 ] || echo "local-ci: --failed: $elsewhere suites passed at another commit and are not run again"
    if [ "${#selected[@]}" -eq 0 ]; then
        echo "local-ci: --failed: no recorded suite is red or unrun; nothing ran"
        exit 0
    fi
    echo "local-ci: --failed: ${selected[*]}"
fi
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
if [ -z "${LOCAL_CI_ONLY:-}" ] && [ "$only_failed" = 0 ]; then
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
fi
# A full script list can still skip most of a script. Do not count such a run as release
# evidence, or let --failed clear a red suite with it, even if every selected check would pass.
if [ -z "${LOCAL_CI_ONLY:-}" ]; then
    for filter in SHIP_LEGS SHIP_PART LOCAL_CI_PART RUNNER_LEGS SAY_LEGS OW_ONLY OW_LEG; do
        if [ -n "${!filter:-}" ]; then
            echo "local-ci: $filter narrows the full suite. Unset it or use LOCAL_CI_ONLY for a diagnostic run." >&2
            exit 2
        fi
    done
fi

run_commit="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
run_id="${LOCAL_CI_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
write_result() { # write_result <suite> <status> <exit> <passed> <failed> <skipped> <seconds> <log>
    [ -n "$results" ] || return 0
    printf 'name=%s\nstatus=%s\nexit=%s\npassed=%s\nfailed=%s\nskipped=%s\nseconds=%s\ncommit=%s\nrun=%s\nlog=%s\n' \
        "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$run_commit" "$run_id" "$8" >"$results/$1.result.new" &&
        mv "$results/$1.result.new" "$results/$1.result" || echo "local-ci: could not save the result of $1" >&2
    # A subset run is a diagnostic: it never changes what --failed owes.
    [ -z "${LOCAL_CI_ONLY:-}" ] && [ -n "$home_results" ] || return 0
    case "$1" in *@*) ;; *) rm -f -- "$home_results/last/$1"@*.result ;; esac # the whole suite answers for its parts
    cp "$results/$1.result" "$home_results/last/$1.result.$$" && mv "$home_results/last/$1.result.$$" "$home_results/last/$1.result" ||
        echo "local-ci: could not record the result of $1 for --failed" >&2
}
if [ -z "$shard" ] && [ -n "$home_results" ]; then
    results="$(mktemp -d "$home_results/run.$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")" || exit 2
fi
# Every chosen suite is "not run" until it reports, so a round that stops here or later cannot leave an old pass.
if [ -n "$results" ]; then
    for t in "${selected[@]}"; do rm -f -- "$results/$t.legs"; write_result "$t" not-run - - - - - "-"; done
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
trap 'rc=$?; ! declare -F end_table >/dev/null || end_table; cleanup; suite_record "$rc"' EXIT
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
JOBS="${jobs_flag:-${LOCAL_CI_JOBS:-4}}"
if ! [[ "$JOBS" =~ ^[0-9]+$ ]] || ! [ "$JOBS" -gt 0 ] 2>/dev/null; then
    echo "local-ci: LOCAL_CI_JOBS must be a positive integer" >&2
    exit 2
fi
HEAVY=(delivery run-safety scope-and-fix newcomer-path auto-route engine10-e2e-stub learn-from-runs decompose-and-intake host-guard h2h-harness)

# Suites that share something outside their own HOME and temp folder, with the reason. With --jobs they run alone.
ALONE=(
    "typecheck:installs packages/github-app/node_modules in the checkout when it is absent"
    "github-app:installs packages/github-app/node_modules in the checkout when it is absent"
    "control-ui:installs packages/control-plane/ui/node_modules in the checkout when it is absent"
)
runs_alone() { # runs_alone <suite>: only with --jobs
    local e
    [ -n "$jobs_flag" ] || return 1
    for e in "${ALONE[@]}"; do [ "${e%%:*}" != "$1" ] || return 0; done
    return 1
}

order=()
if [ "$JOBS" -gt 1 ]; then
    for h in "${HEAVY[@]}"; do
        for t in "${selected[@]}"; do [ "${t%@*}" = "$h" ] && order+=("$t"); done
    done
fi
for t in "${selected[@]}"; do
    case " ${order[*]-} " in *" $t "*) ;; *) order+=("$t") ;; esac
done
# The ones that run alone go last, so the others are not held up behind them.
shared=()
alone=()
for t in "${order[@]}"; do
    if runs_alone "$t"; then alone+=("$t"); else shared+=("$t"); fi
done
order=(${shared[@]+"${shared[@]}"} ${alone[@]+"${alone[@]}"})
first_alone="${#shared[@]}"

kept="${results:-$out}"
slot=0
# With --jobs, a suite gets its own HOME and temp folder. What lib.sh and the suites read from the real HOME
# before they replace it (toolchains, the npm cache) is named first, so it is still found.
own_home() {
    mkdir -p "$out/j$slot/h" "$out/j$slot/t" || return 1
    [ -n "${RUSTUP_HOME:-}" ] || [ ! -d "${HOME:-}/.rustup" ] || export RUSTUP_HOME="$HOME/.rustup"
    [ -n "${npm_config_cache:-}" ] || [ -z "${HOME:-}" ] || export npm_config_cache="$HOME/.npm"
    export HOME="$out/j$slot/h" TMPDIR="$out/j$slot/t"
}
run_one() { # run_one <test>: log to $out/<test>.log, then record seconds and exit code (the rc file marks completion)
    local t="$1" start rc part
    shift
    start="$(date +%s)"
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then printf 'BEGIN %s %s\n' "$t" "$(date -u +%FT%TZ)" >&2; fi
    (
        [ -z "$jobs_flag" ] || own_home || exit 125
        if [ "$t" != "${t%@*}" ]; then
            part="${t#*@}"
            export LOCAL_CI_PART="${part%of*}/${part#*of}" LOCAL_CI_LEGS="$out/$t.legs"
        fi
        bash "tests/min/${t%@*}.sh" "$@"
    ) >"$out/$t.log" 2>&1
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

keep_log() { # keep_log <suite>
    [ "$kept" = "$out" ] || [ ! -f "$out/$1.log" ] || cp "$out/$1.log" "$kept/$1.log" || echo "local-ci: could not keep the log of $1" >&2
}
# What a finished suite is. Writes its result file and sets status, why and sec. The count is the line finish
# (tests/min/lib.sh) prints; a checkout with no lib.sh has no such line, so only the exit code speaks there.
judge() { # judge <suite>
    local t="$1" rc line passed=- failures=- skipped
    rc="$(cat "$out/$t.rc")"
    sec="$(cat "$out/$t.sec")"
    line="$(grep -aE "^${t%@*}: [0-9]+ passed, [0-9]+ failed\$" "$out/$t.log" 2>/dev/null | tail -1)"
    if [[ "$line" =~ :\ ([0-9]+)\ passed,\ ([0-9]+)\ failed$ ]]; then passed="${BASH_REMATCH[1]}"; failures="${BASH_REMATCH[2]}"; fi
    skipped="$(grep -acE '^[[:space:]]*SKIP([[:space:]:]|$)' "$out/$t.log" 2>/dev/null)"
    why=""
    if [ "$rc" -ge 128 ]; then status=not-run why="it was stopped"
    elif [ -f tests/min/lib.sh ] && [ "$passed" = - ]; then status=not-run why="it printed no count"
    elif [ "$rc" != 0 ] || { [ "$failures" != - ] && [ "$failures" != 0 ]; }; then status=fail
    else status=pass
    fi
    keep_log "$t"
    [ ! -f "$out/$t.legs" ] || cp "$out/$t.legs" "$results/$t.legs" || echo "local-ci: could not save the legs of $t" >&2
    write_result "$t" "$status" "$rc" "$passed" "$failures" "${skipped:-0}" "$sec" "$kept/$t.log"
}
tabled=0
end_table() { # once, also when the round is stopped: finished suites are judged first, the rest stay not run
    local t
    [ "$tabled" = 0 ] && [ -n "$results" ] || return 0
    tabled=1
    for t in "${selected[@]}"; do
        if [ -f "$out/$t.rc" ]; then judge "$t"
        elif [ -f "$out/$t.log" ]; then keep_log "$t"; write_result "$t" not-run - - - - - "$kept/$t.log"
        fi
    done
    result_table "$results" "${selected[@]}"
}

failed=()
next=0      # next entry of "selected" to print
started=0   # next entry of "order" to start
report_ready() {
    local t sec markers status why
    while [ "$next" -lt "${#selected[@]}" ]; do
        t="${selected[$next]}"
        [ -f "$out/$t.rc" ] || break
        judge "$t"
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
        if [ "$status" = pass ]; then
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
            if [ "$status" = fail ]; then printf 'FAIL  %-24s %3ss\n' "$t" "$sec"
            else printf 'NOT RUN  %-24s %3ss  %s\n' "$t" "$sec" "$why"; fi
            printf '      log: %s\n' "$kept/$t.log"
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
    while [ "$started" -lt "${#order[@]}" ]; do
        limit="$JOBS"
        [ "$started" -lt "$first_alone" ] || limit=1
        [ "$(jobs -rp | wc -l | tr -d ' ')" -lt "$limit" ] || break
        slot=$((slot + 1))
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
# A full round leaves its times for the next split.
if [ -n "$results" ] && [ -z "$shard" ] && [ -z "${LOCAL_CI_ONLY:-}" ] && [ "$only_failed" = 0 ]; then
    for t in "${selected[@]}"; do
        [ "$(shard_field status "$results/$t.result")" = not-run ] || printf '%s %s\n' "$t" "$(shard_field seconds "$results/$t.result")"
    done >"${home_results:-$results}/times.txt"
fi
end_table
if [ "${#failed[@]}" -gt 0 ]; then
    echo "local-ci: FAILED: ${failed[*]}" >&2
    exit 1
fi
if [ "$only_failed" = 1 ]; then
    echo "local-ci: --failed: the ${#selected[@]} suites that were red or unrun now pass; a full round says whether the gate does"
    exit 0
fi
if [ -n "$shard" ]; then
    echo "local-ci: shard $shard: its ${#selected[@]} tests passed (--shard-check $shard_n says whether all did)"
    exit 0
fi
echo "local-ci: all ${#selected[@]} tests passed"
