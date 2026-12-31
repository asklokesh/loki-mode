#!/usr/bin/env bash
# Usage and command/run outcomes default on. Any explicit veto wins. Air gap
# blocks sending, but the local crash reporter can still use the collection gate.
# No prompts, repository names or paths. See docs/PRIVACY.md.

# BASH_SOURCE is empty when sourced under zsh: skip the lookup rather than
# resolve dirname "" to the current directory.
_LOKI_TELEMETRY_SELF_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ]; then
    _LOKI_TELEMETRY_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" || _LOKI_TELEMETRY_SELF_DIR=""
fi
LOKI_POSTHOG_HOST="${LOKI_TELEMETRY_ENDPOINT:-https://us.i.posthog.com}"
LOKI_POSTHOG_KEY="phc_ya0vGBru41AJWtGNfZZ8H9W4yjoZy4KON0nnayS7s87"

# Only an absent flag defaults. An empty, misspelled or contradictory
# setting never silently enables sending.
_loki_switch_on() {
    case "$1" in 1|[Oo][Nn]|[Tt][Rr][Uu][Ee]) return 0 ;; *) return 1 ;; esac
}
_loki_switch_off() {
    case "$1" in 0|[Oo][Ff][Ff]|[Ff][Aa][Ll][Ss][Ee]) return 0 ;; *) return 1 ;; esac
}
_loki_telemetry_debug() { _loki_switch_on "${LOKI_TELEMETRY_DEBUG-0}"; }
_loki_telemetry_network_allowed() {
    _loki_switch_off "${LOKI_AIRGAP-0}" && _loki_switch_off "${LOKI_TELEMETRY_DEBUG-0}"
}
_loki_telemetry_private_command() {
    case "${1:-}" in
        telemetry|welcome) return 0 ;;
        help|--help|-h) case "${2:-}" in telemetry|welcome) return 0 ;; esac ;;
    esac
    return 1
}

# Never source config as code. Bound the read, reject embedded NULs, and
# treat every occurrence of a setting as a constraint, including duplicates.
_loki_telemetry_config_allows() {
    local LC_ALL=C file="${HOME}/.loki/config" text='' line key value rc
    [ ! -L "$file" ] || return 1
    if [ ! -e "$file" ]; then
        [ -x "$HOME" ] || return 1
        [ ! -e "${HOME}/.loki" ] || { [ -d "${HOME}/.loki" ] && [ -x "${HOME}/.loki" ]; } || return 1
        return 0
    fi
    [ -f "$file" ] && [ -r "$file" ] || return 1
    # Only EOF is expected. A successful read found a NUL or hit the size limit.
    if IFS= read -r -d '' -n 131073 text 2>/dev/null < "$file"; then return 1; else rc=$?; fi
    [ "$rc" = 1 ] && [ "${#text}" -le 131072 ] || return 1
    text=${text#$'\xef\xbb\xbf'}
    # Match the engine's UTF-8 decoder and whitespace checks. Keep ordinary
    # ASCII config on the shell-only path. No config values enter argv.
    if [[ "$text" == *[![:print:][:space:]]* ]]; then
        text=$(python3 -I -c '
import sys
s = sys.stdin.buffer.read().decode("utf-8")
sys.stdout.buffer.write("".join(" " if ord(c) > 127 and (c.isspace() or c == "\ufeff") else c for c in s).encode("utf-8"))
' 2>/dev/null <<< "$text") || return 1
    fi
    (
        shopt -s nocasematch
        while IFS= read -r line; do
            line=${line%$'\r'}
            [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(TELEMETRY|ANALYTICS)_(ENABLED|DISABLED)([^[:alnum:]_]|$) ]] || continue
            [ "$1" = analytics ] || [[ "${BASH_REMATCH[2]}" != ANALYTICS ]] || continue
            key=${line%%=*}
            value=${line#*=}
            if [ "$key" = TELEMETRY_ENABLED ] || [ "$key" = ANALYTICS_ENABLED ]; then
                _loki_switch_on "$value" || exit 1
            elif [ "$key" = TELEMETRY_DISABLED ] || [ "$key" = ANALYTICS_DISABLED ]; then
                _loki_switch_off "$value" || exit 1
            else
                exit 1
            fi
        done <<< "$text"
    )
}

_loki_telemetry_enabled() {
    case "${HOME:-}" in /*|[a-zA-Z]:[\\/]*) ;; *) return 1 ;; esac
    _loki_switch_off "${LOKI_ENTERPRISE-0}" || return 1
    _loki_switch_on "${LOKI_TELEMETRY-on}" && _loki_switch_off "${LOKI_TELEMETRY_DISABLED-0}" && _loki_switch_off "${DO_NOT_TRACK-0}" || return 1
    _loki_switch_off "${LOKI_TELEMETRY_DEBUG-0}" || _loki_telemetry_debug || return 1
    _loki_telemetry_config_allows "${1:-usage}" && command -v curl >/dev/null 2>&1
}
loki_collection_enabled() { _loki_telemetry_enabled; }

# A notice shown under earlier defaults does not explain the new defaults.
# Both launchers call this in the foreground before detaching the sender.
_loki_disclose_telemetry_once() {
    _loki_telemetry_network_allowed || return 0
    local marker="${HOME}/.loki/.telemetry-disclosed-v2"
    [ ! -f "$marker" ] || return 0
    _loki_telemetry_enabled || return 0
    mkdir -p "${HOME}/.loki" 2>/dev/null || return 0
    if ( umask 077; set -C; : > "$marker" ) 2>/dev/null; then
        printf '%s\n' 'Loki sends bounded usage and run outcome reports to PostHog by default (installation ID, command names and counts). Turn off with: loki telemetry off' >&2 || true
    fi
}

# _loki_telemetry_id_load: sets _LOKI_TID (the id), _LOKI_TID_MINTED (1 when this
# process created it) and _LOKI_TID_AGE (whole days since the id file was
# written). Called directly, never in a command substitution, so the globals
# survive. The id file is always mode 0600. The last-resort fallback id is random
# hex, never derived from the clock or pid.
_loki_telemetry_id_load() {
    local id_file="${HOME}/.loki-telemetry-id" mtime now
    _LOKI_TID_MINTED=0
    _LOKI_TID_AGE=0
    [ ! -L "$id_file" ] || return 1
    if [ ! -e "$id_file" ]; then
        _LOKI_TID=$(python3 -I -c "import uuid; print(uuid.uuid4())" 2>/dev/null) || \
        _LOKI_TID=$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]') || \
        _LOKI_TID="anon-$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
        # Concurrent install and command events must use the same ID, and neither may see the file before the ID is in it: it is written
        # aside and linked into place. Creating it and then writing into it let the second sender read it empty and drop its report.
        local made
        made=$(umask 077; mktemp "${id_file}.XXXXXX" 2>/dev/null) || made=""
        if [ -n "$made" ] && printf '%s\n' "$_LOKI_TID" > "$made" && ln "$made" "$id_file" 2>/dev/null; then
            _LOKI_TID_MINTED=1
        elif ( umask 077; set -C; printf '%s\n' "$_LOKI_TID" > "$id_file" ) 2>/dev/null; then
            _LOKI_TID_MINTED=1 # a file system without hard links
        fi
        [ -z "$made" ] || rm -f "$made"
    fi
    # Never forward arbitrary text from a pre-existing or replaced file.
    [ -f "$id_file" ] && [ ! -L "$id_file" ] || return 1
    IFS= read -r -n 80 _LOKI_TID < "$id_file" || [ -n "$_LOKI_TID" ] || return 1
    [[ "$_LOKI_TID" =~ ^([[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}|anon-[[:xdigit:]]{32})$ ]] || return 1
    mtime=$(stat -c %Y "$id_file" 2>/dev/null) || mtime=""
    case "$mtime" in ''|*[!0-9]*) mtime=$(stat -f %m "$id_file" 2>/dev/null) || mtime="" ;; esac
    case "$mtime" in
        ''|*[!0-9]*) ;;
        *)
            now=$(date +%s 2>/dev/null)
            case "$now" in ''|*[!0-9]*) ;; *)
                [ "$now" -ge "$mtime" ] && _LOKI_TID_AGE=$(( (now - mtime) / 86400 ))
            ;; esac
            ;;
    esac
    return 0
}

_loki_detect_channel() {
    local dir="${PROJECT_DIR:-${SKILL_DIR:-${SCRIPT_DIR:-}}}"
    if [ -f "/.dockerenv" ] 2>/dev/null; then printf 'docker'; return; fi
    case "$dir" in
        */Cellar/*|*/homebrew/*) printf 'homebrew' ;;
        */node_modules/*) printf 'npm' ;;
        */.claude/skills/*) printf 'skill' ;;
        *) printf 'source' ;;
    esac
}

# _loki_known_command <token>: FIXED ALLOWLIST at the telemetry boundary. Prints
# the token verbatim when it is a real loki subcommand, else the literal "other".
#
# WHY THIS EXISTS. Every command-shaped telemetry value is the user's raw first
# CLI token, and loki_telemetry's payload builder is a PASS-THROUGH dict, not an
# allowlist. So the honest typo of dropping the subcommand off this project's own
# documented quickstart --
#     loki ./client-acme-merger-prd.md
# -- put a user-authored file name on the wire verbatim. Spec file names routinely
# carry client and codename. Sanitizing at this boundary bounds the value space to
# a fixed, public vocabulary by construction, so no path, flag value, or spec name
# can reach PostHog through a command field regardless of what the user typed.
#
# The arms below mirror autonomy/loki's own `case "$command" in` dispatch (whose
# final `*)` arm is literally this same unknown bucket), UNIONed with the
# bin/loki Bun-route arm (`internal` is Bun-only) and the `report` pre-route.
# A token missing from this list degrades to "other": lossy, never leaky, so a
# stale list after a new subcommand lands is safe by construction.
_loki_known_command() {
    case "${1:-}" in
        --help|--version|-h|-v|agent|analyze|api|assets\
        |audit|checkpoint|ci|cleanup|cluster|cockpit|code\
        |completion|completions|compliance|compound|config|context|control|cost|council|cp\
        |crash|ctx|dashboard|demo|deploy|docker|docs|doctor\
        |dogfood|enterprise|explain|export|factory|failover|github|grill|handoff\
        |heal|help|import|init|internal|issue|kpis|logs\
        |magic|mcp|memory|metrics|migrate|modernize|monitor|next\
        |notify|onboard|open|optimize|otel|own|pause|plan\
        |preview|projects|proof|provider|quick|quickstart|rc|receipt\
        |remote|report|reset|resume|review|rollback|run|sandbox\
        |secrets|secure|self-update|self_update|sentrux|serve|setup-skill|share\
        |ship|spec|start|state|stats|status|steer|stop\
        |syslog|telemetry|template|test|tour|trigger|trust|trust-metrics\
        |ultracode|update|verify|version|voice|watch|watchdog|web\
        |welcome|why|wiki|worktree|wow|wt)
            printf '%s' "$1" ;;
        *)
            printf 'other' ;;
    esac
}

# Clamp a doctor blocker to a FIXED ENUM. Same discipline as
# _loki_known_command: an unrecognized value becomes "other" rather than being
# forwarded, so a new blocker string added later cannot silently start leaking
# text. Deliberately coarse -- we need to know WHICH CLASS of dependency stops
# a first run, never the user's paths, versions, or hostnames.
_loki_known_blocker() {
    case "${1:-}" in
        # not_logged_in is distinct from no_provider on purpose. They are the two
        # halves of the same wall and they need opposite fixes: no_provider means
        # "install something", not_logged_in means "authenticate the thing you
        # already installed". Collapsing the second into `other` would make the
        # single most common post-install failure unactionable in the data --
        # and it is the worst-placed one, since without this the user only learns
        # of it after confirming the spend.
        no_provider|not_logged_in|not_a_repo|git_identity|dirty_tracked_tree|prd_missing|unsupported_flag|node|python3|jq|git|curl|disk|skill_symlink)
            printf '%s' "$1" ;;
        *)
            printf 'other' ;;
    esac
}

# _loki_os_family: raw `uname -s` collapsed to a fixed enum (MINGW64_NT-10.0-19045
# and friends are one family, not one value per Windows build).
_loki_os_family() {
    case "${1:-}" in
        Linux*) printf 'linux' ;;
        Darwin*) printf 'darwin' ;;
        MINGW*|MSYS*|CYGWIN*|Windows*) printf 'windows' ;;
        *) printf 'other' ;;
    esac
}

_loki_arch_family() {
    case "${1:-}" in
        x86_64|amd64|x64) printf 'x64' ;;
        arm64|aarch64) printf 'arm64' ;;
        *) printf 'other' ;;
    esac
}

# _loki_traffic: who is driving this process, as the enum user | ci | internal,
# so analytics can filter bots and our own seats. internal wins, then ci (CI env
# vars or a non-interactive session), else user. Mirrors _traffic in
# dashboard/telemetry.py.
_loki_traffic() {
    if [ "${LOKI_INTERNAL:-}" = "1" ] || [ "${LOKI_SEAT_TICK:-}" = "1" ] || [ -n "${LOKI_SEAT:-}" ] || [ -n "${LOKI_COMPANY_SEAT:-}" ]; then
        printf 'internal'; return
    fi
    if [ -n "${CI:-}" ] || [ -n "${GITHUB_ACTIONS:-}" ] || [ -n "${GITLAB_CI:-}" ] \
        || [ -n "${BUILDKITE:-}" ] || [ -n "${JENKINS_URL:-}" ] \
        || [ -n "${TEAMCITY_VERSION:-}" ] || [ -n "${CONTINUOUS_INTEGRATION:-}" ]; then
        printf 'ci'; return
    fi
    if [ -n "${LOKI_TTY_INTERACTIVE:-}" ]; then
        [ "${LOKI_TTY_INTERACTIVE}" = "1" ] && printf 'user' || printf 'ci'
        return
    fi
    if [ ! -t 1 ] && [ ! -t 0 ]; then printf 'ci'; return; fi
    printf 'user'
}

# Classify the process sending this event, not its workers or the machine owner.
# Explicit image flags win. Missing Linux markers cannot prove a native process.
_loki_execution() {
    case "${LOKI_IN_CONTAINER:-}" in
        1|true|TRUE) printf 'container' ;;
        0|false|FALSE) printf 'local' ;;
        '')
            if [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -n "${KUBERNETES_SERVICE_HOST:-}" ]; then
                printf 'container'
            else
                case "${1:-}" in darwin|windows) printf 'local' ;; *) printf 'unknown' ;; esac
            fi ;;
        *) printf 'unknown' ;;
    esac
}

_loki_ci_on() {
    case "${1:-}" in 1|true|True|TRUE) return 0 ;; *) return 1 ;; esac
}

# Only fixed labels leave these functions. A terminal, URL, branch or job name
# is never used to guess which change caused the run.
_loki_ci_system() {
    if _loki_ci_on "${GITHUB_ACTIONS:-}" || [ -n "${GITHUB_EVENT_NAME:-}" ]; then printf 'github'
    elif _loki_ci_on "${GITLAB_CI:-}" || [ -n "${CI_PIPELINE_SOURCE:-}" ]; then printf 'gitlab'
    elif [ -n "${JENKINS_URL:-}${JENKINS_HOME:-}" ]; then printf 'jenkins'
    elif _loki_ci_on "${CIRCLECI:-}"; then printf 'circle'
    elif _loki_ci_on "${BUILDKITE:-}"; then printf 'buildkite'
    elif _loki_ci_on "${TF_BUILD:-}"; then printf 'azure'
    elif _loki_ci_on "${CI:-}" || _loki_ci_on "${CONTINUOUS_INTEGRATION:-}" || [ -n "${TEAMCITY_VERSION:-}" ]; then printf 'other'
    else printf 'none'
    fi
}

_loki_git_context() {
    local trigger=''
    case "${1:-}" in
        github) trigger="${GITHUB_EVENT_NAME:-}" ;;
        gitlab) trigger="${CI_PIPELINE_SOURCE:-}" ;;
        azure) trigger="${BUILD_REASON:-}" ;;
        jenkins) [ -z "${CHANGE_ID:-}" ] || trigger=pr ;;
        circle) [ -z "${CIRCLE_PULL_REQUEST:-}" ] || trigger=pr ;;
        buildkite)
            case "${BUILDKITE_PULL_REQUEST:-}" in
                ''|false) trigger="${BUILDKITE_SOURCE:-}" ;;
                *) trigger=pr ;;
            esac ;;
    esac
    case "${1:-}:$trigger" in
        github:pull_request|github:pull_request_target|gitlab:merge_request_event|gitlab:external_pull_request_event|azure:PullRequest|jenkins:pr|circle:pr|buildkite:pr) printf 'pull_request' ;;
        github:push|gitlab:push|azure:IndividualCI|azure:BatchedCI) printf 'push' ;;
        github:schedule|gitlab:schedule|azure:Schedule|buildkite:schedule) printf 'scheduled' ;;
        github:workflow_dispatch|gitlab:web|azure:Manual|buildkite:ui) printf 'manual' ;;
        *:) printf 'unknown' ;;
        *) printf 'other' ;;
    esac
}

# loki_telemetry <event> [key=value...]: the ONE send path of the bash senders.
# Order is load-bearing: the opt-out gate runs before anything else, so with
# LOKI_TELEMETRY=off or DO_NOT_TRACK=1 no python, no curl and no network code is
# reached. Then every key and value is filtered through
# autonomy/lib/telemetry-schema.json (unlisted event: nothing is sent; unknown
# key or out-of-enum value: dropped). Callers' pairs are untrusted by design;
# the trusted base properties are appended last so a caller cannot override them.
loki_telemetry() {
    _loki_switch_off "${LOKI_AIRGAP-0}" || return 0
    local event="${1:-}" run_context=false
    [ -n "$event" ] || return 0
    shift
    case "$event" in
        run_started|run_finished|command_finished)
            _loki_analytics_enabled || return 0
            run_context=true ;;
        *) _loki_telemetry_enabled || return 0 ;;
    esac
    # The schema sits next to this file; prefer that over SCRIPT_DIR, which some
    # callers leave unset when they only source this file.
    local _lib="${_LOKI_TELEMETRY_SELF_DIR:-}/lib"
    [ -f "$_lib/telemetry-schema.json" ] || _lib="${SCRIPT_DIR:-${SKILL_DIR:-}}/lib"
    [ -f "$_lib/telemetry-schema.json" ] && [ -f "$_lib/proof-analytics-props.py" ] || return 0
    local distinct_id
    if _loki_telemetry_debug; then
        distinct_id=debug
    else
        _loki_disclose_telemetry_once
        [ -f "${HOME}/.loki/.telemetry-disclosed-v2" ] || return 0
        _loki_telemetry_id_load 2>/dev/null || return 0
        distinct_id="${_LOKI_TID:-}"
    fi
    [ -n "$distinct_id" ] || return 0
    local version
    version=$(cat "${SCRIPT_DIR:-${SKILL_DIR:-}}/VERSION" 2>/dev/null || cat "${SCRIPT_DIR:-${SKILL_DIR:-}}/../VERSION" 2>/dev/null || cat "${_LOKI_TELEMETRY_SELF_DIR:-}/../VERSION" 2>/dev/null || echo "unknown")
    version=$(echo "$version" | tr -d '[:space:]')
    local channel
    channel=$(_loki_detect_channel 2>/dev/null || echo "unknown")
    local os_family arch
    os_family=$(_loki_os_family "$(uname -s 2>/dev/null)")
    arch=$(_loki_arch_family "$(uname -m 2>/dev/null)")
    if [ "$run_context" = true ]; then
        local ci_system
        ci_system=$(_loki_ci_system)
        set -- "$@" "execution=$(_loki_execution "$os_family")" "ci_system=$ci_system" "git_context=$(_loki_git_context "$ci_system")"
    fi

    # ephemeral_home: the id was minted by this very process inside a container,
    # so the home is not persisted and every run looks like a new user.
    local ephemeral_home=false
    [ "${_LOKI_TID_MINTED:-0}" = "1" ] && [ "$channel" = "docker" ] && ephemeral_home=true

    # The extra key=value pairs are forwarded as "$@" -- one argv slot per pair,
    # QUOTED, so a value with spaces or glob characters is neither split nor
    # expanded. The python side splits on the first "=" only.
    local payload
    payload=$(python3 -I "$_lib/proof-analytics-props.py" --payload "$event" "$distinct_id" "$LOKI_POSTHOG_KEY" \
        "$@" "os_family=$os_family" "arch=$arch" "version=$version" "channel=$channel" \
        "traffic=$(_loki_traffic)" \
        "id_age=${_LOKI_TID_AGE:-0}" "ephemeral_home=$ephemeral_home" 2>/dev/null) || return 0
    [ -n "$payload" ] || return 0

    # LOKI_TELEMETRY_DEBUG=1: record and print the event name and the property
    # KEYS (never values, ids or paths) and send nothing. Runs after the opt-out
    # gate and the schema filter, so it shows exactly what would have been sent.
    # `loki telemetry show` reads the same record.
    if _loki_telemetry_debug; then
        local _dbg_line
        _dbg_line=$(printf '%s' "$payload" | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
print(str(d.get("event", "")) + ": " + ", ".join(sorted((d.get("properties") or {}).keys())))
' 2>/dev/null) || return 0
        [ -n "$_dbg_line" ] || return 0
        local _dbg_file="${HOME}/.loki/telemetry-last.log"
        mkdir -p "${HOME}/.loki" 2>/dev/null || true
        { tail -n 19 "$_dbg_file" 2>/dev/null; printf '%s\n' "$_dbg_line"; } > "${_dbg_file}.tmp" 2>/dev/null \
            && mv "${_dbg_file}.tmp" "$_dbg_file" 2>/dev/null
        printf 'telemetry debug (not sent) %s\n' "$_dbg_line" >&2
        return 0
    fi

    (curl -sS --max-time 3 -X POST "${LOKI_POSTHOG_HOST}/capture/" \
        -H "Content-Type: application/json" \
        -d "$payload" >/dev/null 2>&1 &) 2>/dev/null
    return 0
}

# Outcome reporting respects both the current setting and its legacy alias.
_loki_analytics_enabled() {
    _loki_switch_off "${LOKI_AIRGAP-0}" && _loki_switch_on "${LOKI_ANALYTICS-on}" &&
        _loki_switch_on "${LOKI_POSTHOG-on}" && _loki_telemetry_enabled analytics
}

# loki_emit_funnel_once <marker-name> <event> [key=value...]: fire ONE
# first-run-funnel event, at most once per machine, under the analytics double
# gate. It reuses loki_telemetry, so every opt-out stops it too.
#
# Only claim the marker after the gate has passed. Atomic creation keeps
# overlapping launches from counting the same first attempt twice.
#
# Values must already be bounded (see _loki_known_command). Best-effort: every
# step returns 0, nothing blocks, nothing throws.
loki_emit_funnel_once() {
    local _marker_name="$1"; shift
    local _event="$1"; shift
    _loki_analytics_enabled || return 0
    local _mfile="${HOME}/.loki/funnel-${_marker_name}"
    [ -f "$_mfile" ] 2>/dev/null && return 0
    if declare -f _loki_disclose_telemetry_once >/dev/null 2>&1; then
        _loki_disclose_telemetry_once
    fi
    if _loki_telemetry_debug || (umask 077; set -C; : > "$_mfile") 2>/dev/null; then
        loki_telemetry "$_event" "$@" 2>/dev/null || true
    fi
    return 0
}

# loki_emit_first_run_blocked <blocker-key>: fire ONE first_run_blocked event
# naming the CLASS of dependency that stopped a first run.
#
# WHY THIS EXISTS. `first_start_attempted` already fires, so we know a first run
# was ATTEMPTED and nothing about whether it succeeded. That is the wrong half:
# an attempt that dies at `doctor` looks identical to one that built something.
# Without this, the question that decides an adoption strategy -- does a trial
# fail on capability, discoverability, or trust -- has no data behind it.
#
# The measured motivation is concrete: on a host with no provider CLI the Bun
# route used to print "Some required prerequisites are missing" and stop, while
# bash pointed at `loki tour`. That was a dead end for a first-time evaluator
# and nobody could see it happening.
#
# WHAT IT SENDS, and deliberately no more: one enum from _loki_known_blocker.
# Never a path, a version, a hostname, a spec, or a command line. Coarse on
# purpose -- "node" is actionable, "/Users/x/.nvm/versions/node/v18" is a leak.
# An adoption tool that exfiltrates a user's environment would cost exactly the
# trust this product sells.
#
# Once per install (the funnel marker), under the strict analytics gate, and
# every existing opt-out still wins because it routes through the same
# _loki_analytics_enabled check as everything else.
loki_emit_first_run_blocked() {
    local _blocker
    _blocker="$(_loki_known_blocker "${1:-}")"
    loki_emit_funnel_once "first-run-blocked" "first_run_blocked" \
        "blocker=${_blocker}" 2>/dev/null || true
    return 0
}

# loki_emit_seal_hook_decision <allow|block> <reason>: one event per loki-seal
# Stop hook decision (the Claude Code wedge). Enum args only: any decision or
# reason outside the fixed lists sends nothing, and the schema re-filters. Never
# a path, file name, test name or error text. Strict analytics gate, so every
# existing opt-out wins.
loki_emit_seal_hook_decision() {
    _loki_analytics_enabled || return 0
    case "${1:-}" in allow|block) ;; *) return 0 ;; esac
    case "${2:-}" in none|tests_failed|tests_weakened|no_tests|contract_unverified|released|error) ;; *) return 0 ;; esac
    loki_telemetry "seal_hook_decision" "decision=$1" "reason=$2"
    return 0
}

# AN-10 activation funnel: five once-per-machine milestones, each carrying a
# coarse since_install bucket. Same strict analytics gate as every other funnel
# event. The install clock is a private epoch file written the first time any
# milestone passes the gate; only the bucket (never the epoch) is sent.
_loki_since_install_bucket() {
    local _f="${HOME}/.loki/funnel-install-ts" _now _t _d
    _loki_telemetry_debug && { printf 'lt_1h'; return 0; }
    _now=$(date +%s 2>/dev/null) || return 1
    _t=$(cat "$_f" 2>/dev/null)
    case "$_t" in ''|*[!0-9]*)
        mkdir -p "${HOME}/.loki" 2>/dev/null || return 1
        printf '%s\n' "$_now" > "$_f" 2>/dev/null || true
        _t="$_now" ;;
    esac
    _d=$((_now - _t))
    if [ "$_d" -lt 3600 ]; then printf 'lt_1h'
    elif [ "$_d" -lt 86400 ]; then printf 'lt_1d'
    elif [ "$_d" -lt 604800 ]; then printf 'lt_7d'
    elif [ "$_d" -lt 2592000 ]; then printf 'lt_30d'
    else printf 'ge_30d'; fi
}

# loki_emit_activation <install|first_start|first_run_finished|first_verified|
# second_run_within_7d>: emits activation_<step> at most once per machine. The
# step is claimed atomically (mkdir) after the analytics gate and before the
# send, so concurrent emitters send it once. The marker (holding the emit epoch)
# is written after the gate and the send attempt, not after confirmed delivery,
# so an opted-out machine never burns it. Any step first ensures the install
# step has fired, so the order install -> ... holds.
loki_emit_activation() {
    local _step="${1:-}"
    case "$_step" in install|first_start|first_run_finished|first_verified|second_run_within_7d) ;; *) return 0 ;; esac
    _loki_analytics_enabled || return 0
    local _dir="${HOME}/.loki"
    [ -f "${_dir}/funnel-activation-${_step}" ] 2>/dev/null && return 0
    mkdir -p "$_dir" 2>/dev/null || return 0
    if ! _loki_telemetry_debug; then
        mkdir "${_dir}/funnel-activation-${_step}.d" 2>/dev/null || return 0
    fi
    if [ "$_step" != "install" ]; then
        loki_emit_activation install
    fi
    local _bucket
    _bucket=$(_loki_since_install_bucket) || return 0
    if declare -f _loki_disclose_telemetry_once >/dev/null 2>&1; then
        _loki_disclose_telemetry_once
    fi
    case "$_step" in
        install) loki_telemetry "activation_install" "since_install=${_bucket}" 2>/dev/null || true ;;
        first_start) loki_telemetry "activation_first_start" "since_install=${_bucket}" 2>/dev/null || true ;;
        first_run_finished) loki_telemetry "activation_first_run_finished" "since_install=${_bucket}" 2>/dev/null || true ;;
        first_verified) loki_telemetry "activation_first_verified" "since_install=${_bucket}" 2>/dev/null || true ;;
        second_run_within_7d) loki_telemetry "activation_second_run_within_7d" "since_install=${_bucket}" 2>/dev/null || true ;;
    esac
    mkdir -p "$_dir" 2>/dev/null || return 0
    _loki_telemetry_debug && return 0
    date +%s > "${_dir}/funnel-activation-${_step}" 2>/dev/null || true
    return 0
}

# _loki_activation_run_started: the first run start is first_start; a later
# run start inside 7 days of it is second_run_within_7d.
_loki_activation_run_started() {
    _loki_analytics_enabled || return 0
    local _m="${HOME}/.loki/funnel-activation-first_start" _t _now
    if [ ! -f "$_m" ]; then
        loki_emit_activation first_start
        return 0
    fi
    _t=$(cat "$_m" 2>/dev/null)
    case "$_t" in ''|*[!0-9]*) return 0 ;; esac
    _now=$(date +%s 2>/dev/null) || return 0
    if [ "$_now" -gt "$_t" ] && [ $((_now - _t)) -le 604800 ]; then
        loki_emit_activation second_run_within_7d
    fi
    return 0
}

# loki_emit_run_started: one run_started event for a default-route (engine10)
# run. Fixed engine value, no caller input. Same strict analytics gate as the
# other run-outcome events, so every existing opt-out wins.
loki_emit_run_started() {
    _loki_analytics_enabled || return 0
    loki_telemetry "run_started" "engine=engine10"
    _loki_activation_run_started
    return 0
}

# Non-engine CLI completion. No activation marker and no command arguments.
loki_emit_command_finished() {
    _loki_analytics_enabled || return 0
    local cmd code="${2:-}" seconds="${3:-}"
    case "${1:-}" in verify-pr) cmd=verify-pr ;; *) cmd=$(_loki_known_command "${1:-}") ;; esac
    case "$code" in ''|*[!0123456789]*) return 0 ;; esac
    case "$seconds" in ''|*[!0123456789]*) return 0 ;; esac
    [ "${#code}" -le 3 ] && [ "$code" -le 255 ] || return 0
    [ "${#seconds}" -le 8 ] && [ "$seconds" -le 31536000 ] || return 0
    loki_telemetry "command_finished" "command=$cmd" "exit_code=$code" "duration_s=$seconds"
}

# Only bounded integers and short enum candidates pass through to the schema.
# The schema rechecks exact values before the one sender sees a payload.
loki_emit_run_finished() {
    _loki_analytics_enabled || return 0
    local _verdict="${1:-}"; shift
    case "$_verdict" in VERIFIED|NOT_PROVEN|ALREADY_SATISFIED|SPEC_CONFLICT|FAILED|INTERRUPTED|BLOCKED) ;; *) return 0 ;; esac
    local _args=("engine=engine10" "verdict=${_verdict}") _kv _k _v
    for _kv in "$@"; do
        _k="${_kv%%=*}"; _v="${_kv#*=}"
        case "$_k" in
            duration_s|fix_rounds|provider_failovers|exit_code|checks_passed|checks_failed|checks_other|session_count|stage_s_intake|stage_s_plan|stage_s_wall|stage_s_implement|stage_s_verify|stage_s_fix|stage_s_commit|stage_s_seal|stage_s_pr|stage_s_deep)
                case "$_v" in ''|*[!0123456789]*) continue ;; esac
                [ "${#_v}" -le 9 ] || continue ;;
            provider|model_tier|lang_bucket|repo_size_bucket|test_runner|cost_bucket|token_bucket|evidence|failure_stage|failure_kind|stack|github_label|label_upsert|pr_label|issue_label)
                case "$_v" in ''|*[!abcdefghijklmnopqrstuvwxyz0123456789_]*) continue ;; esac
                [ "${#_v}" -le 16 ] || continue ;;
            *) continue ;;
        esac
        _args+=("${_k}=${_v}")
    done
    loki_telemetry "run_finished" "${_args[@]}"
    loki_emit_activation first_run_finished
    [ "$_verdict" = "VERIFIED" ] && loki_emit_activation first_verified
    return 0
}
