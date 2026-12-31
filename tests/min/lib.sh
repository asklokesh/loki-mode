#!/usr/bin/env bash
# Shared helpers for tests/min/*.sh. Source it; do not run it.
# Provides: ROOT, T (run-owned temp dir, removed on exit), ok, bad, finish.
# Hermetic by default: throwaway HOME, no telemetry, no update check, no
# inherited git hook/config environment.

# Resolve one installation rather than mixing client and server binaries
# across versions. Exercise preflight can source only this resolver.
_min_postgres_bin() {
    local mode="${1:-hub}" first candidate tool complete
    local -a tools=(initdb pg_ctl)
    case "$mode" in
        hub) ;;
        enterprise) tools+=(postgres psql pg_basebackup pg_dump pg_restore) ;;
        *) return 2 ;;
    esac
    first="$(type -P initdb)" || first=""
    for candidate in "${first%/*}" /opt/homebrew/opt/postgresql@*/bin /usr/local/opt/postgresql@*/bin /usr/lib/postgresql/*/bin; do
        [ -n "$candidate" ] && [ -d "$candidate" ] || continue
        complete=1
        for tool in "${tools[@]}"; do
            [ -f "$candidate/$tool" ] && [ -x "$candidate/$tool" ] || { complete=0; break; }
        done
        if [ "$complete" = 1 ]; then (cd -- "$candidate" && pwd -P); return; fi
    done
    return 1
}
if [ "${1:-}" = --postgres-resolver-only ]; then return 0; fi

# Root reads and writes past mode bits, so a leg that takes a permission away would test nothing (or fail) in a
# container that runs as root. Start the suite again without that bypass. Not in the enterprise exercise, which
# does its own staging above the source line.
_min_dac=(--bounding-set=-dac_override,-dac_read_search --inh-caps=-all)
if [ "$(id -u)" = 0 ] && [ -z "${_MIN_NO_DAC:-}" ] && [ "${LOKI_ENTERPRISE_SIMULATION:-0}" != 1 ] &&
    [ "${BASH_SOURCE[1]:-}" = "$0" ] && setpriv "${_min_dac[@]}" -- true 2>/dev/null; then
    export _MIN_NO_DAC=1
    exec setpriv "${_min_dac[@]}" -- bash "$0" "$@"
fi

set -uo pipefail
export LC_ALL=C
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
_min_offline() { [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; }
if [ "${1:-}" = --enterprise-supplement ]; then
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" != 1 ] || [ -z "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ] ||
        [ "$(cd "$LOKI_OFFLINE_DEPENDENCIES_ROOT" 2>/dev/null && pwd -P)" != "$ROOT" ]; then
        echo "FAIL: supplemental fixtures require the staged offline checkout from the enterprise exercise" >&2
        exit 2
    fi
fi
if _min_offline; then
    export GIT_ALLOW_PROTOCOL=file BUN_INSTALL_AUTO=disable npm_config_offline=true PIP_NO_INDEX=1
fi
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR \
    GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM \
    LOKI_LEGACY_BASH LOKI_TS_ENTRY BUN_FROM_SOURCE GH_HOST
export PYTHONDONTWRITEBYTECODE=1
export LOKI_TELEMETRY_DISABLED=true DO_NOT_TRACK=1 LOKI_NO_UPDATE_CHECK=1 CI=true \
    LOKI_NO_BROWSER=1 LOKI_DASHBOARD=false LOKI_CONTROL=0 LOKI_DELEGATE_PR=0
# The suites run on the user defaults (#819): the work road for a text task and the judges on. The e2e stub writes a proof script and answers each judge
# question with no usable answer, so the rule decides (tests/min/fixtures/e2e/bin/claude); a leg that tests the plain road sets LOKI_E10_ONE_ROAD=0 itself.
# A run works in a worktree of its own unless it is told otherwise (#229). The suites read a run from the throwaway repository they made and never touch a
# real Docker, so they say so; the legs that test the default unset this, and those that test the container (#929) ask for it and bring the stand-in docker.
export LOKI_ISOLATION=none
# The stub agents are not the programs Loki was tested with (#945); the legs that test the pin unset this.
export LOKI_ALLOW_UNPINNED_AGENT=1
# A test that runs inside a container (some CI does) must not bind the dashboard for publishing; legs that test that set it themselves.
export LOKI_IN_CONTAINER=0

_min_pass=0
_min_fail=0
_min_name="$(basename "${0:-test}" .sh)"

T="$(mktemp -d "${TMPDIR:-/tmp}/loki-min.XXXXXX")" || { echo "cannot create temp dir" >&2; exit 2; }
T="$(cd "$T" && pwd -P)"
_min_cleanup() {
    case "$T" in
        */loki-min.*) [ -d "$T" ] && [ ! -L "$T" ] && rm -rf -- "$T" ;;
    esac
}
trap _min_cleanup EXIT

# The macOS test sandbox can block ps but allow a child listing. A failed
# listing (even with partial output) or a PID substring proves nothing.
_min_listed_child() {
    local children child
    children="$(pgrep -P "$2" 2>/dev/null)" || return 1
    while IFS= read -r child; do
        [ "$child" = "$1" ] && return 0
    done <<< "$children"
    return 1
}

# Only a test job that still belongs to this shell may be stopped. Completed
# jobs can lose their PID to another process. FV also records a nested timeout.
_min_signal_job() {
    local pid="$1" signal="${2:-TERM}" root="$1" parent job
    [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 ]] || return 1
    while :; do
        if ! parent="$(ps -p "$root" -o ppid= 2>/dev/null)"; then
            if _min_listed_child "$root" "$$"; then break; fi
            # FV's timeout is a direct child of a background row in this shell.
            [ "${3:-}" = nested ] || return 1
            job=""
            while IFS= read -r parent; do
                [[ "$parent" =~ ^[1-9][0-9]*$ && "$parent" != 1 ]] || continue
                if _min_listed_child "$root" "$parent" && _min_listed_child "$parent" "$$"; then job="$parent"; break; fi
            done < <(jobs -rp)
            [ -n "$job" ] || return 1
            root="$job"
            break
        fi
        [[ "$parent" =~ ^[[:space:]]*([1-9][0-9]*)[[:space:]]*$ ]] || return 1
        parent="${BASH_REMATCH[1]}"
        [ "$parent" = "$$" ] && break
        [ "$parent" != 1 ] || return 1
        [ "${3:-}" = nested ] && [ "$parent" != "$root" ] || return 1
        root="$parent"
    done
    jobs -rp | grep -qx "$root" || return 1
    kill "-$signal" "$pid" 2>/dev/null
}

# Prove ownership and signal delivery with a child that expires anyway.
# A sandbox hiding both listings must not start long-lived fixtures.
_min_check_job_control() {
    local probe sent=0 rc=0
    sleep 1 & probe=$!
    _min_signal_job "$probe" || sent=$?
    wait "$probe" 2>/dev/null || rc=$?
    if [ "$sent" -ne 0 ] || [ "$rc" -ne 143 ]; then
        echo "$_min_name: cannot confirm and stop an owned worker, refusing to start servers" >&2
        return 1
    fi
}

_min_job_done() {
    local active job
    [[ "$1" =~ ^[1-9][0-9]*$ && "$1" != 1 ]] || return 1
    # Bash 5 can retain exited jobs in jobs -p until wait collects the status.
    active="$(jobs -rp && jobs -sp)" || return 1
    while IFS= read -r job; do [ "$job" != "$1" ] || return 1; done <<< "$active"
    return 0
}

# Preserve the real exit status. Never wait indefinitely on an ignored signal.
_min_wait_job() {
    local n=0
    while [ "$n" -lt 150 ]; do
        if _min_job_done "$1"; then wait "$1"; return $?; fi
        sleep 0.2
        n=$((n + 1))
    done
    return 124
}

# For fixtures that can finish before a stop request. A timeout is a suite failure.
_min_reap_stopped() {
    local rc=0
    _min_wait_job "$1" 2>/dev/null || rc=$?
    if [ "$rc" -eq 124 ] || [ "$rc" -eq 127 ]; then
        bad "could not confirm the end of fixture $1 (wait $rc)"
        return 1
    fi
}
mkdir -p "$T/home"
# Outside the offline exercise, the download cache is shared. The offline exercise uses staged packages and an empty cache.
if _min_offline; then
    export npm_config_cache="$T/npm-cache"
else
    export npm_config_cache="${npm_config_cache:-${HOME:+$HOME/.npm}}"
fi
# rustup keeps its default toolchain under the person's HOME: without it `cargo` answers "no default is configured".
export RUSTUP_HOME="${RUSTUP_HOME:-${HOME:+$HOME/.rustup}}"
export HOME="$T/home"
unset LOKI_LEG # it picks single legs of a driver run by hand; a suite always runs them all
# No real model, ever (#819, the judges are on): no caller key or token reaches a suite, and Claude Code's config dir is the throwaway one. With
# CLAUDE_CONFIG_DIR set, Claude Code (the real CLI on PATH and the SDK's bundled binary, which a tool-less judge call off the CLI invoker runs) names its
# macOS keychain item with a hash of that dir, so it never finds the person's login (cli-entrypoints.sh SIGN-IN GUARD). false-verified.sh's opt-in real
# mode (FV_REAL_CLAUDE, a person runs it) keeps the caller's sign-in.
if [ -z "${FV_REAL_CLAUDE:-}" ]; then
    unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
    export CLAUDE_CONFIG_DIR="$HOME/.claude"
fi

# stub_stack_road VAR=value...: the e2e stub's arguments for one run; prints LOKI_E10_ONE_ROAD=0 when they put the stub in stack mode on a change it
# writes no proof script for (fixtures/e2e/bin/claude _stub_proof proves only a function the change adds to calc.ts or calc.py), else nothing. Stack leg:
# tests the stack's checks, the stub writes no proof for this language. Use it unquoted after `env` and before the leg's own arguments, so a leg that
# passes LOKI_E10_ONE_ROAD itself still wins.
stub_stack_road() {
    local a mode="" tgt="" snip="" repl="" n
    for a in "$@"; do case "$a" in E2E_STUB_MODE=*) mode="${a#*=}" ;; E2E_STUB_TARGET=*) tgt="${a#*=}" ;; E2E_STUB_SNIPPET=*) snip="${a#*=}" ;; E2E_STUB_REPLACE=*) repl="${a#*=}" ;; esac; done
    [ "$mode" = stack ] || return 0
    case "$tgt" in calc.ts | calc.py)
        for n in $(printf '%s\n' "$snip" | sed -n -e 's/^export function \([A-Za-z0-9_]*\)(.*/\1/p' -e 's/^def \([A-Za-z0-9_]*\)(.*/\1/p'); do
            case "$repl" in *"function $n("* | *"def $n("*) ;; *) return 0 ;; esac # a function the change adds: the stub proves it
        done ;;
    esac
    printf '%s\n' LOKI_E10_ONE_ROAD=0
}

# withheld <run dir>: the folder of that run's withheld files (loki-ts/src/util/withheld.ts: the independent tests, the proof script and what they printed),
# which is not in the run dir; the run dir itself when it names none.
withheld() {
    local n
    n="$(sed -n 's/.*"folder":"\([^"]*\)".*/\1/p' "$1/withheld.json" 2>/dev/null)"
    if [ -n "$n" ]; then printf '%s\n' "$HOME/.loki/blind/runs/$n"; else printf '%s\n' "$1"; fi
}

# withheld_told <run dir> <folder>...: the files under those folders that hold a line of what the run's independent check is, printed or left (its scripts
# and logs), one per line. The records written for a person (loki-ts/src/util/withheld.ts PERSON_RECORDS, closed to every session) and the store are left out.
withheld_told() {
    python3 -I - "$(withheld "$1")/prove" "${@:2}" <<'PY'
import os, re, sys
def files(d):
    for at, dirs, names in os.walk(d):
        for n in names:
            yield os.path.join(at, n)
def text(p):
    try:
        with open(p, "rb") as f: return f.read().decode("utf-8", "replace")
    except OSError: return ""
said = set()
for p in files(sys.argv[1]):
    if p.endswith((".sh", ".log")):
        said |= {l.strip() for l in text(p).split("\n") if len(l.strip()) >= 16 and not l.lstrip().startswith("#") and not re.match(r"set -|cd ", l.strip())}
person = re.compile(r"/runs/[^/]+/(receipt\.(json|md)|pr-body\.md|proof/|combined/)|/\.loki/blind/")
for d in sys.argv[2:]:
    for p in files(d):
        if person.search(p): continue
        t = text(p)
        hit = next((l for l in said if l in t or l.replace("\\", "\\\\").replace('"', '\\"') in t), None)
        if hit is not None: print("%s (%s)" % (p[len(d):], hit[:60]))
PY
}

ok()  { printf '  PASS: %s\n' "$1"; _min_pass=$((_min_pass + 1)); }
bad() { printf '  FAIL: %s\n' "$1"; _min_fail=$((_min_fail + 1)); }

# Require each named result once from the owning fixture. A negative control
# counts through its passing assertion, never through the held command inside it.
_min_enterprise_gate() {
    [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || return 0
    local name="$1" rc="$2" log="$3" spec key line count fails interrupted=false complete=true fields="" matched
    shift 3
    if [ "$name" = RUNNER_MATRIX ]; then fields=',"scope":"synthetic_sandbox"'; fi
    [ "$rc" -lt 128 ] || interrupted=true
    fails="$(grep -Ec '^[[:space:]]*(FAIL|INVALID)([[:space:]:]|$)' <<< "$log" || true)"
    [ "$rc" = 0 ] && [ "$fails" = 0 ] && [ "$#" -gt 0 ] || complete=false
    if grep -Eiq '^[[:space:]]*skip(ped)?([[:space:]:]|$)' <<< "$log"; then complete=false; fi
    for spec in "$@"; do
        key="${spec%%|*}"; line="${spec#*|}"; matched=false
        if ! [[ "$key" =~ ^[a-z][a-z0-9_]*$ ]] || [ "$line" = "$spec" ] || [[ "$fields" == *"\"$key\":"* ]]; then
            bad "$name invalid or duplicate case identifier"
            complete=false
            continue
        fi
        count="$(grep -Fxc -- "$line" <<< "$log" || true)"
        if [ "$count" = 1 ]; then matched=true; else
            bad "$name expected one result for '$line', got $count"
            complete=false
        fi
        fields="$fields,\"$key\":$matched"
    done
    printf 'ENTERPRISE_%s {"rc":%s,"fail_count":%s,"interrupted":%s,"complete":%s%s}\n' \
        "$name" "$rc" "${fails:-1}" "$interrupted" "$complete" "$fields"
    [ "$complete" = true ] || bad "$name incomplete, skipped or failed (exit $rc)"
}

# Extra local fixtures have no suite slot. Keep their exit and named assertions
# separate, including when one dies and its siblings finish successfully.
_min_supplement_case() {
    local id="$1" name rc log before="$_min_fail" file="$T/$1.log"
    shift
    [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || { bad "$id requires the enterprise wrapper"; return; }
    name="$(printf '%s' "$id" | tr 'a-z-' 'A-Z_')"
    if mkdir -p "$T/home-$id"; then
        (
            unset LOKI_TEST_PG
            export HOME="$T/home-$id" TMPDIR="$T" GIT_ALLOW_PROTOCOL=file BUN_INSTALL_AUTO=disable
            bun --no-install --no-env-file "$ROOT/tests/min/fixtures/$id.ts" "$ROOT"
        ) >"$file" 2>&1
        rc=$?
    else
        rc=125
    fi
    # Only these named host probes are deliberately outside this round.
    # All other skips, deferred imports and fixture-level bad rows fail.
    case "$id" in
        runtime-store) log="$(sed '/^skipped: postgres (none on this machine)$/d' "$file")" || rc=125 ;;
        runtime-kube) log="$(sed -E '/^not run: conformance [678] .*: needs a real box and its gate$/d' "$file")" || rc=125 ;;
        *) log="$(cat "$file")" || rc=125 ;;
    esac
    log="$(sed -E 's/^[[:space:]]*(bad|note|not run|ok SKIP)([[:space:]:]|$)/FAIL: &/' <<< "$log")" || rc=125
    _min_enterprise_gate "SUPPLEMENTAL_$name" "$rc" "$log" "$@"
    if [ "$_min_fail" = "$before" ]; then ok "$id"
    else tail -20 "$file" | sed 's/^/    /'; fi
}

# Whether mode bits bind this process: false only for root that kept its bypass.
_min_modes_bind() {
    local f="$T/.mode-probe"
    [ -e "$f" ] || { : >"$f" && chmod 000 "$f"; } || return 1
    ! cat "$f" >/dev/null 2>&1
}

# Side by side parts, as workspace.sh does it: _min_parts <function> "<leg> ..." ... Each argument after the function
# is one part; its legs run one after another and the parts run side by side. <function> <leg> runs one leg; its
# output and exit status are kept, and the suite reports them afterwards with _min_part_out.
# An async part ignores SIGINT, so an interrupted suite stops each one and what it started. Each process is held
# before its children are listed, so it cannot start another meanwhile.
_min_stop_tree() {
    local child
    kill -STOP "$1" 2>/dev/null || return 0
    for child in $(pgrep -P "$1" 2>/dev/null); do _min_stop_tree "$child"; done
    kill -TERM "$1" 2>/dev/null
    kill -CONT "$1" 2>/dev/null
}
_min_stop_parts() { # _min_stop_parts <exit status> <part pid>...
    local status="$1" p
    shift
    for p in "$@"; do
        if jobs -rp | grep -qx "$p"; then _min_stop_tree "$p"; wait "$p" 2>/dev/null; fi
    done
    exit "$status"
}
_min_parts() {
    local run="$1" part leg p
    shift
    local -a part_pids=()
    mkdir -p "$T/parts"
    local traps
    traps="$(trap -p INT TERM)"
    trap '_min_stop_parts 130 ${part_pids[@]+"${part_pids[@]}"}' INT
    trap '_min_stop_parts 143 ${part_pids[@]+"${part_pids[@]}"}' TERM
    for part in "$@"; do
        (
            for leg in $part; do
                rc=0
                "$run" "$leg" >"$T/parts/$leg.log" 2>&1 || rc=$?
                printf '%s\n' "$rc" >"$T/parts/$leg.rc"
            done
        ) &
        part_pids+=("$!")
    done
    for p in "${part_pids[@]}"; do wait "$p" || true; done
    trap - INT TERM
    eval "$traps"
}
# _min_part_out <leg>: sets part_out and part_rc. A leg with no exit status never ended, and is named.
_min_part_out() {
    part_out="$(cat "$T/parts/$1.log" 2>/dev/null)"
    if ! IFS= read -r part_rc 2>/dev/null <"$T/parts/$1.rc"; then
        part_rc=125
        bad "its part stopped early: leg $1 was not reported"
    fi
}

# check "description" <command...>: pass when the command exits 0.
check() {
    local d="$1"; shift
    if "$@" >/dev/null 2>&1; then ok "$d"; else bad "$d"; fi
}

# has "description" "text" "needle": pass when text contains the fixed needle.
has() {
    case "$2" in *"$3"*) ok "$1" ;; *) bad "$1 (missing: $3)" ;; esac
}

# The tree a run started on: its commit and its build folder (a build puts a new dist/ in the old one's place). A checkout or a build in this worktree while a
# suite runs takes the program away under it, and its rows then fail for no fault of the code. Said at the end; it changes no result.
_min_tree() { echo "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null) $(ls -di "$ROOT/loki-ts/dist" 2>/dev/null | awk '{print $1}')"; }
_min_tree0="$(_min_tree)"

finish() {
    [ "$(_min_tree)" = "$_min_tree0" ] || printf '  NOTE: the commit or loki-ts/dist of %s changed while this suite ran, so its failures say nothing about the code: run it again on a tree nobody touches\n' "$ROOT"
    printf '%s: %s passed, %s failed\n' "$_min_name" "$_min_pass" "$_min_fail"
    [ "$_min_fail" -eq 0 ] && [ "$_min_pass" -gt 0 ]
}

need() {
    command -v "$1" >/dev/null 2>&1 || { echo "$_min_name: required tool missing: $1" >&2; exit 2; }
}

VERSION_NOW="$(tr -d '[:space:]' < "$ROOT/VERSION")"

# outcome_of: the outcome a run printed (its text on stdin), as the one word docs/exit-codes.md lists: NOT PROVEN reads NOT_PROVEN.
outcome_of() { sed -nE 's/^Outcome:[[:space:]]*(NOT PROVEN|[A-Z_]+).*/\1/p' | head -1 | tr ' ' '_'; }
