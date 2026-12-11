#!/usr/bin/env bash
# One predictable execution path (OC-ROUTE).
# Sourced by bin/loki. Normalizes argv BEFORE the engine decision so argument
# order and input form never change the engine:
#   engine10 is the default for a PRD file, an issue ref, a multi-word task and a
#   one-word brief, whether the flags come first or last.
#   The legacy engine runs only on --engine legacy / LOKI_ENGINE=legacy or for a PRD over
#   100000 bytes, and is refused under SDK mode with claude. A flag never changes the engine.
# Pure functions: no exec, no side effects except R_* globals and the printers.
# Bash 3.2 compatible (no associative arrays, no ${var,,}).

# Flags that take a separate value token.
_ROUTE_VALUE_FLAGS=" --plan-model --dev-model --test-model --review-model --advisor-model --helper-model --escalate-model --models --provider --budget --budget-limit --max-cost --max-time --max-iterations --max-retries --session-model --session --completion-promise --base-wait --max-wait --prd --brief --attempts --spec --isolation --output --engine --mirofish-rounds --mirofish-timeout --max-duration --log-level --compliance --cost --remote --issue --bmad-project --openspec --mirofish-docker --destination --domain --env-file --health-url --health-match --workspace --config --vars --seal-existing --label --answer --limit "
# Flags whose value is optional (cmd_start reads one only when it is present): --mirofish takes a URL (a token that does not
# start with --, as _loki_start_optval_consumes). Declared here so a refused one still consumes its value. --parallel is NOT
# here: cmd_start treats it as a plain boolean (_loki_start_flag_kind). The resolver takes a number after it as its value
# (`loki start owner/repo --label L --parallel K`, handed to engine10 and issues_run.ts startMany); a bare --parallel is refused.
_ROUTE_OPTVAL_FLAGS=" --mirofish "
# Flags the loki front end (cmd_start in autonomy/loki) owns: a workspace run and the gated deploy chain. They wrap the
# engine rather than configure it: the route still resolves (R_FRONT=1) but the dispatcher leaves the call to the front end.
_ROUTE_FRONT_FLAGS=" --workspace --deploy --health-url --health-match --auto-rollback --destination --canary --domain "
# Flags engine10 honors as-is.
_ROUTE_E10_FLAGS=" --no-pr --deep --verified --json --verbose --quiet --resume --fresh --provider --max-cost --spec --attempts --seal-existing --detach -d --base-current --split "
# The largest PRD engine10 takes: it carries the task in env vars and CLI arguments (with a context pack added under
# --session-model), and Linux caps one string at 128 KiB. A bigger PRD runs on the legacy engine, or is refused under
# SDK mode with claude (the legacy engine has no SDK path).
_ROUTE_PRD_MAX=100000
# Accepted and dropped (no-ops on a non-interactive run).
# --pr is a no-op because engine10 opens a PR by default (--no-pr turns it off).
_ROUTE_NOOP_FLAGS=" --yes -y --no-plan --no-mirofish --no-dashboard --pr "

# _route_refusal_hint FLAG: the engine10 replacement for a legacy-only flag (no engine10 equivalent exists).
_route_refusal_hint() {
    case "$1" in
        --ship) echo "engine10 opens the PR itself and does not auto-merge; merge it with 'loki merge-queue', or pass --engine legacy to keep --ship" ;;
        --isolation) echo "the Loki 10 engine isolates a run in its own git worktree (--isolation worktree), not in docker; pass --engine legacy for a docker sandbox" ;;
        --parallel) echo "--parallel takes a number and runs several issues at once: loki start owner/repo --label L --parallel K (also loki issues run --parallel K); pass --engine legacy for the previous engine's --parallel" ;;
        --issue) echo "give the issue as the task instead: loki start owner/repo#N (or the issue URL)" ;;
        *) echo "drop it, or pass --engine legacy to run the legacy loop with it" ;;
    esac
}

_route_has() { case "$1" in *" $2 "*) return 0 ;; esac; return 1; }

# _route_provider FLAG_VALUE: the provider a run would use (flag, LOKI_PROVIDER, .loki/state/provider, else claude).
_route_provider() {
    local p="$1"
    if [ -z "$p" ]; then p="${LOKI_PROVIDER:-}"; fi
    if [ -z "$p" ] && [ -f "${PWD}/.loki/state/provider" ]; then p="$(sed -n '1p' "${PWD}/.loki/state/provider" 2>/dev/null || true)"; p="${p%"${p##*[![:space:]]}"}"; fi # trailing whitespace, a CRLF line's CR included
    printf '%s' "${p:-claude}"
}

# _route_sdk_claude PROVIDER: true under SDK mode (LOKI_SDK_LOOP set, directly or by LOKI_SDK_MODE=full / LOKI_SDK=full)
# for the claude provider, where the legacy bash loop has no Agent SDK path to run on.
_route_sdk_claude() {
    [ "$1" = "claude" ] || return 1
    case "${LOKI_SDK_LOOP:-}" in 1|true) return 0 ;; esac
    return 1
}

# _route_optval_consumes FLAG NEXT: whether an optional-value flag takes the next token as its value.
_route_optval_consumes() {
    [ -n "$2" ] && [ "${2#--}" = "$2" ]
}

# _route_duration_s VALUE: seconds from 90, 90s, 90m or 2h; empty output when unusable or zero.
_route_duration_s() {
    local v="$1" n unit
    case "$v" in
        [0-9]*[0-9]|[0-9]) n="$v"; unit=s ;;
        [0-9]*[smh]) n="${v%?}"; unit="${v#"$n"}" ;;
        *) return 0 ;;
    esac
    case "$n" in *[!0-9]*|"") return 0 ;; esac
    n=$((10#$n))
    [ "$n" -gt 0 ] || return 0
    case "$unit" in m) n=$((n * 60)) ;; h) n=$((n * 3600)) ;; esac
    printf '%s' "$n"
}

_route_json_str() {
    printf '%s' "$1" | tr '\n\t\r' '   ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# Echoes the canonical https://github.com/owner/repo/pull/N for a github.com pull request URL
# (host case-insensitive, optional www., http or https, optional /files style suffix); echoes nothing otherwise.
# The owner/repo shape mirrors parsePrRef in loki-ts/src/commands/verify_pr.ts.
_route_pr_url() {
    local re='^[Hh][Tt][Tt][Pp][Ss]?://([Ww][Ww][Ww]\.)?[Gg][Ii][Tt][Hh][Uu][Bb]\.[Cc][Oo][Mm]/([A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*)/pull/([0-9]+)([/?#].*)?$'
    if [[ "$1" =~ $re ]]; then printf 'https://github.com/%s/pull/%s' "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"; fi
}

# `loki start <PR URL> [--json] [--out DIR] [--no-pr]` is the verify-pr command, whatever the flag order.
# Returns 1 when no argument is a PR URL (the caller carries on). Otherwise sets R_* (R_PR_ARGS = the verify-pr argv)
# and returns 0; an unsupported flag or a second input sets R_ERR.
# shellcheck disable=SC2034
_route_pr_mode() {
    local a pr="" bad="" badref="" extra="" i=0 n=$# u
    local -a argv=("$@") eargs=()
    for u in "$@"; do
        case "$u" in --help|-h) return 1 ;; esac
    done
    while [ "$i" -lt "$n" ]; do
        a="${argv[$i]}"; i=$((i + 1))
        case "$a" in
            --explain-route) R_EXPLAIN=1 ;;
            --json) eargs+=(--json); R_JSON=1 ;;
            --no-pr) ;;
            --out) eargs+=(--out "${argv[$i]:-}"); i=$((i + 1)) ;;
            --out=*) eargs+=(--out "${a#--out=}") ;;
            -*) [ -n "$bad" ] || bad="${a%%=*}" ;;
            *)
                u="$(_route_pr_url "$a")"
                # PR-shaped but invalid (a ".." in owner/repo): refused, like parsePrRef in verify_pr.ts.
                if [ -n "$u" ]; then case "${u#https://github.com/}" in *..*) [ -n "$badref" ] || badref="$a" ;; esac; fi
                if [ -n "$u" ] && [ -z "$pr" ]; then pr="$u"; else extra="${extra:+$extra }$a"; fi ;;
        esac
    done
    [ -n "$pr" ] || return 1
    R_DECIDED=1; R_INPUT_TYPE="pr"; R_INPUT="$pr"; R_ENGINE="verify-pr"; R_ADAPTER="verify-pr"
    R_PROVIDER="n/a"; R_MODEL="n/a (no model call)"
    R_REASON="pull request URL: verify-pr seals it; no plan or implement stage, nothing is pushed"
    if [ -n "$badref" ]; then
        R_ERR="loki: start <PR url>: not a valid pull request URL: $badref"
    elif [ -n "$bad" ]; then
        R_ERR="loki: start <PR url>: flag $bad is not supported (verify-pr takes --out DIR, --json and --no-pr)"
    elif [ -n "$extra" ]; then
        R_ERR="loki: start <PR url> takes one input; also got: $extra"
    else
        R_PR_ARGS=("$pr" ${eargs[@]+"${eargs[@]}"})
    fi
    return 0
}

_route_classify() {
    # $1 = single positional. Echoes: pr | issue | prd | task | brief | missing-prd
    local p="$1"
    if [ -n "$(_route_pr_url "$p")" ]; then echo pr; return 0; fi
    case "$p" in
        */*\#[0-9]*|http*://*/issues/*|http*://*/browse/*|jira:*|linear:*|https://linear.app/*/issue/*) echo issue; return 0 ;;
        \#[0-9]*) case "${p#\#}" in *[!0-9]*) ;; *) echo issue; return 0 ;; esac ;; # #N: an issue of this checkout's GitHub origin
    esac
    if [ -f "$p" ]; then echo prd; return 0; fi
    # The bare forms `loki start --help` lists: a number (an issue of this checkout) and a tracker key (PROJ-456, Jira).
    # _route_issue_task hands engine10 the form it reads as an issue (#N, jira:KEY).
    case "$p" in *[!0-9]*|"") ;; *) echo issue; return 0 ;; esac
    if [[ "$p" =~ ^[A-Z][A-Z0-9_]*-[0-9]+$ ]]; then echo issue; return 0; fi
    case "$p" in
        *" "*) echo task; return 0 ;;
        *.md|*.markdown|*.txt|*.json|*.yaml|*.yml) echo missing-prd; return 0 ;;
    esac
    echo brief
}

# _route_issue_task INPUT: the task text engine10 reads as that issue. A bare number becomes #N (resolved against the GitHub
# origin by util/one_line_goal.ts goalRef) and a tracker key becomes jira:KEY (features/tracker_intake.ts); anything else is unchanged.
_route_issue_task() {
    local p="$1"
    case "$p" in *[!0-9]*|"") ;; *) printf '#%s' "$p"; return 0 ;; esac
    if [[ "$p" =~ ^[A-Z][A-Z0-9_]*-[0-9]+$ ]]; then printf 'jira:%s' "$p"; return 0; fi
    printf '%s' "$p"
}

# loki_route_resolve VERB ARGS...   VERB = start | quick | bare
# Sets: R_DECIDED R_E10 R_HARD R_ENGINE R_REASON R_INPUT_TYPE R_INPUT R_PROVIDER
#       R_MODEL R_NOTICE R_ERR R_EXPLAIN R_JSON R_E10_ARGS[] R_CLEAN[] R_SESSION_MODEL R_SESSION_MODE R_VERB R_ROLE_ENV[] (KEY=VALUE per-role model settings)
#       R_ROLE_LINES[] (the dry-run's per-role lines, set by _route_role_preview)
# R_* are the result interface read by the sourcing caller.
# shellcheck disable=SC2034
loki_route_resolve() {
    local verb="$1"; shift
    R_DECIDED=0; R_E10=0; R_HARD=0; R_ENGINE=""; R_REASON=""; R_INPUT_TYPE=""; R_INPUT=""
    R_PROVIDER=""; R_MODEL=""; R_NOTICE=""; R_ERR=""; R_EXPLAIN=0; R_JSON=0; R_SESSION_MODEL=""; R_SESSION_MODE=""; R_VERB=""
    R_ROLE_ENV=(); R_FRONT=0; R_E10_ARGS=(); R_CLEAN=(); R_ADAPTER=""; R_CAPDIFF=(); R_E10_CAP_S=""; R_DEADLINE_S=""; R_DRY=0; R_MAXCOST=""; R_PR_ARGS=(); R_ROLE_LINES=(); R_ANSWER_ARGS=(); R_COST=""
    if [ "$verb" = "start" ] && _route_pr_mode "$@"; then return 0; fi

    local bare_type="" a engine_req="" dry=0 help=0 front_flag="" legacy_flag="" session_model="" session_mode="" provider_flag="" max_duration="" max_time="" cap_err="" input_flag="" answer_set=0 answer_text=""
    local -a positionals=() passthru=()
    local i=0 n=$#
    local -a argv=("$@")
    while [ "$i" -lt "$n" ]; do
        a="${argv[$i]}"
        i=$((i + 1))
        case "$a" in
            --engine) engine_req="${argv[$i]:-}"; i=$((i + 1)); continue ;;
            --engine=*) engine_req="${a#--engine=}"; continue ;;
            --explain-route) R_EXPLAIN=1; continue ;;
            --help|-h) help=1; R_CLEAN+=("$a"); continue ;;
            --) R_CLEAN+=("$a"); while [ "$i" -lt "$n" ]; do positionals+=("${argv[$i]}"); R_CLEAN+=("${argv[$i]}"); i=$((i + 1)); done; break ;;
        esac
        R_CLEAN+=("$a")
        case "$a" in
            -*)
                local name="${a%%=*}" val=""
                if _route_has "$_ROUTE_VALUE_FLAGS" "$name"; then
                    if [ "$name" = "$a" ]; then
                        val="${argv[$i]:-}"
                        # The front end refuses a value that starts with a dash ("requires a name"); leave that token to the parser.
                        if _route_has "$_ROUTE_FRONT_FLAGS" "$name" && [ "${val#-}" != "$val" ]; then val=""; else i=$((i + 1)); R_CLEAN+=("$val"); fi
                    else
                        val="${a#*=}"
                    fi
                elif _route_has "$_ROUTE_OPTVAL_FLAGS" "$name"; then
                    if [ "$name" = "$a" ]; then
                        if _route_optval_consumes "$name" "${argv[$i]:-}"; then
                            val="${argv[$i]}"; i=$((i + 1)); R_CLEAN+=("$val")
                        fi
                    else
                        val="${a#*=}"
                    fi
                fi
                case "$name" in
                    --prd|--brief) input_flag="$name"; positionals+=("$val"); continue ;;
                    --provider) provider_flag="$val"; passthru+=(--provider "$val"); continue ;;
                    --session-model) session_model="$val"; continue ;;
                    --session) # BARE-SESSION: the build-session mode (engine10/supervisor.ts validates it; bin/loki exports LOKI_SESSION). #756: a missing, empty, flag-shaped or repeated value is refused as commands/start.ts refuses it
                        if [ -z "$val" ] || { [ "$name" = "$a" ] && [ "${val#-}" != "$val" ]; }; then
                            if [ "$name" = "$a" ] && [ "$i" -gt "$n" ]; then val="nothing"; elif [ -z "$val" ]; then val="an empty value"; else val="'$val'"; fi
                            [ -n "$cap_err" ] || cap_err="loki: --session needs a value, got $val (use --session=VALUE for a dash-leading value)"
                        elif [ -n "$session_mode" ]; then [ -n "$cap_err" ] || cap_err="loki: --session was given more than once; pass it a single time"
                        else session_mode="$val"; fi
                        continue ;;
                    # ROLE-MODELS: per-role models for engine10 (loki-ts/src/util/claude_model.ts roleSettings validates them; bin/loki exports R_ROLE_ENV)
                    --plan-model|--dev-model|--test-model|--review-model|--advisor-model|--helper-model|--escalate-model|--models) R_ROLE_ENV+=("$(_route_role_key "$name")=$val"); continue ;;
                    --budget|--budget-limit|--max-cost) passthru+=(--max-cost "$val"); R_MAXCOST="$val"; continue ;;
                    --dry-run) dry=1; continue ;;
                    --json) R_JSON=1; passthru+=(--json); continue ;;
                    -v) passthru+=(--verbose); continue ;;
                    --attempts) passthru+=(--attempts "$val"); continue ;;
                    --spec) passthru+=(--spec "$val"); continue ;;
                    --seal-existing) passthru+=(--seal-existing "$val"); continue ;;
                    --label) passthru+=(--label "$val"); continue ;; # several issues at once: loki start owner/repo --label L (issues_run.ts startMany)
                    --limit) passthru+=(--limit "$val"); continue ;; # with --label: at most N open issues (engine10 checks the number)
                    --parallel) # with --label: K issues in flight at once; a bare --parallel (the previous engine's boolean) falls through and is refused
                        if [ "$name" != "$a" ]; then val="${a#*=}"; elif [[ "${argv[$i]:-}" =~ ^[0-9]+$ ]]; then val="${argv[$i]}"; i=$((i + 1)); R_CLEAN+=("$val"); fi
                        if [ -n "$val" ]; then passthru+=(--parallel "$val"); continue; fi ;;
                    --bg|--background) passthru+=(--detach); continue ;; # the previous engine's name for a background run: engine10's --detach
                    --isolation) # ISOLATION (#232): worktree runs the whole run in its own git worktree (engine10 runIsolated); none is the default; docker is refused below
                        case "$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')" in
                            none|off) continue ;;
                            worktree|wt) passthru+=(--isolation worktree); continue ;;
                            docker|sandbox) ;;
                            "") [ -n "$cap_err" ] || cap_err="loki: --isolation needs a value: none or worktree"; continue ;;
                            *) [ -n "$cap_err" ] || cap_err="loki: --isolation must be none or worktree, got '$val'"; continue ;;
                        esac ;;
                    --worktree|-w) passthru+=(--isolation worktree); continue ;; # the short form: --isolation worktree
                    --answer) answer_set=1; answer_text="$val"; continue ;; # answers a BLOCKED run through loki answer (features/blocked_answer.ts)
                    --cost) # cost profile: lean sets the router levers bin/loki exports for engine10 (the --haiku levers without cost-first); off sets none
                        case "$val" in lean|off) R_COST="$val" ;; *) [ -n "$cap_err" ] || cap_err="loki: --cost takes lean or off, got '$val'" ;; esac
                        continue ;;
                    --max-duration)
                        max_duration="$(_route_duration_s "$val")"
                        if [ -z "$max_duration" ] && [ -z "$cap_err" ]; then
                            cap_err="loki: --max-duration '$val' is not a duration (use seconds, or 90m / 2h)"
                        fi
                        continue ;;
                    --max-time) # NO-DEFAULT-BUDGET: an outer wall-clock limit the run finishes inside (LOKI_RUN_DEADLINE_S); no limit is set by default
                        max_time="$(_route_duration_s "$val")"
                        if [ -z "$max_time" ] && [ -z "$cap_err" ]; then
                            cap_err="loki: --max-time '$val' is not a duration (use seconds, or 90m / 2h)"
                        fi
                        continue ;;
                esac
                if _route_has "$_ROUTE_NOOP_FLAGS" "$name"; then continue; fi
                if _route_has "$_ROUTE_E10_FLAGS" "$name"; then passthru+=("$name"); continue; fi
                if _route_has "$_ROUTE_FRONT_FLAGS" "$name"; then
                    if [ -z "$front_flag" ]; then front_flag="$name"; fi
                    continue
                fi
                # Everything else is a flag engine10 does not honor.
                if [ -z "$legacy_flag" ]; then legacy_flag="$name"; fi
                ;;
            *) positionals+=("$a") ;;
        esac
    done

    if [ "$help" = "1" ]; then return 0; fi

    # `loki start --answer "<text>" [run-id]` answers a BLOCKED run, which then continues under the same run id: the
    # `loki answer` command (features/blocked_answer.ts), never a new run. bin/loki hands it R_ANSWER_ARGS.
    if [ "$answer_set" = "1" ]; then
        R_DECIDED=1; R_ENGINE=answer; R_ADAPTER=answer; R_PROVIDER="n/a"; R_MODEL="the blocked run's own"; R_INPUT_TYPE=answer; R_INPUT="$answer_text"
        R_REASON="--answer: answers the BLOCKED run, which continues under the same run id (loki answer)"
        if [ -z "$answer_text" ]; then R_ERR="loki: --answer needs the answer text: loki start --answer \"<text>\" [run-id]"; return 0; fi
        if [ -n "$legacy_flag$front_flag$input_flag" ] || [ "${#passthru[@]}" -gt 0 ] || [ "${#positionals[@]}" -gt 1 ]; then
            R_ERR="loki: start --answer takes the answer text and, optionally, the run id (e10-...); nothing else"; return 0
        fi
        if [ "${#positionals[@]}" -eq 1 ]; then
            case "${positionals[0]}" in e10-*) ;; *) R_ERR="loki: start --answer takes a run id (e10-...) as its only input, got: ${positionals[0]}"; return 0 ;; esac
            R_ANSWER_ARGS=("${positionals[0]}")
        fi
        R_ANSWER_ARGS+=(--text "$answer_text")
        return 0
    fi

    # Engine request: flag wins over env.
    if [ -z "$engine_req" ]; then engine_req="${LOKI_ENGINE:-}"; fi
    engine_req=$(printf '%s' "$engine_req" | tr '[:upper:]' '[:lower:]')
    case "$engine_req" in
        ""|legacy) ;;
        engine10|e10|v10|10) engine_req=engine10 ;;
        *) R_ERR="loki: unknown engine '$engine_req' (use --engine legacy or --engine engine10)"; R_DECIDED=1; return 0 ;;
    esac
    # The legacy bash loop has no Agent SDK path: under SDK mode with claude it would fail without a claude CLI or switch to it.
    if [ "$engine_req" = "legacy" ] && _route_sdk_claude "$(_route_provider "$provider_flag")"; then
        R_ERR="loki: the legacy engine has no Agent SDK path; drop --engine legacy (and LOKI_ENGINE=legacy) to run Loki 10 on the SDK, or unset LOKI_SDK_MODE, LOKI_SDK and LOKI_SDK_LOOP to run the legacy engine on a provider CLI"; R_DECIDED=1; return 0
    fi

    # Input. A bare `loki start` takes LOKI_PRD_FILE as its PRD (documented in `loki start --help`).
    if [ "${#positionals[@]}" -eq 0 ] && [ "$verb" = "start" ] && [ -n "${LOKI_PRD_FILE:-}" ]; then
        positionals+=("$LOKI_PRD_FILE")
    fi
    local npos=${#positionals[@]}
    if [ "$npos" -eq 0 ]; then
        R_INPUT_TYPE=none
        local k=0 sp=0
        while [ "$k" -lt "${#passthru[@]}" ]; do
            if [ "${passthru[$k]}" = "--spec" ]; then sp=1; fi
            k=$((k + 1))
        done
        if [ "$sp" = "1" ]; then
            R_INPUT_TYPE=spec
            R_INPUT="(from --spec)"
        elif [ "$verb" = "bare" ] || [ -n "$front_flag" ]; then
            # Flag-first bare calls and the front end (--workspace, --deploy) keep their own handlers.
            R_INPUT_TYPE=""; return 0
        elif [ "$engine_req" = "legacy" ]; then
            # `loki start --engine legacy` (the previous loop's resume command): decided, so bin/loki hands the legacy
            # CLI the args without --engine, which it does not know.
            R_DECIDED=1; R_ENGINE=legacy; R_REASON="explicit: --engine legacy or LOKI_ENGINE=legacy"; R_INPUT_TYPE=none; R_INPUT="(no task)"
            return 0
        elif [ "$verb" = "start" ] && [ -z "$provider_flag" ] && [ -z "${LOKI_PROVIDER:-}" ] && [ -z "$legacy_flag" ] \
             && ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            # No repo, no task, no provider and no legacy-only flag: cmd_start shows the offline sample receipt
            # (README, `loki tour`) and spends nothing. A legacy-only flag is refused below like anywhere else.
            R_INPUT_TYPE=""; return 0
        else
            # L009: a bare `loki start` or `loki quick` runs engine10 with no task. It resumes an interrupted
            # run when there is one, otherwise prints the loki "<goal>" usage and exits 64. Never the legacy loop.
            R_INPUT_TYPE=none
            R_INPUT="(no task)"
            local top st prd
            top="$(git rev-parse --show-toplevel 2>/dev/null || printf '%s' "$PWD")"
            st="$top/.loki/autonomy-state.json"
            if [ -f "$st" ] && grep -Eq '"status"[[:space:]]*:[[:space:]]*"(running|paused|interrupted)"' "$st" 2>/dev/null; then
                prd="$(sed -n 's/.*"prdPath"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$st" | head -1)"
                if [ -n "$prd" ] && [ -f "$prd" ]; then prd=" \"$prd\""; else prd=""; fi
                R_NOTICE="loki: .loki/autonomy-state.json holds an interrupted run of the previous loop; continue it with: loki start --engine legacy$prd"
            fi
        fi
    elif [ "$npos" -eq 1 ]; then
        R_INPUT_TYPE=$(_route_classify "${positionals[0]}")
        # Only `loki start` sends a PR URL to verify-pr (_route_pr_mode); on any other verb engine10 runs it as a brief.
        if [ "$R_INPUT_TYPE" = "pr" ]; then R_INPUT_TYPE=brief; fi
        # --brief is the escape hatch (#759): its value is always the words, never an issue ref, a PRD path or a tracker key,
        # whatever it contains. The bare verb keeps deciding on the classified type (it takes only a task or an issue).
        if [ "$input_flag" = "--brief" ]; then
            bare_type="$R_INPUT_TYPE"
            case "${positionals[0]}" in *" "*) R_INPUT_TYPE=task ;; *) R_INPUT_TYPE=brief ;; esac
        fi
        R_INPUT="${positionals[0]}"
    else
        R_INPUT_TYPE=task
        R_INPUT="${positionals[*]}"
    fi

    # Bare flag-first form takes over only multi-word tasks and issue refs (a one-word
    # first argument is the command namespace) and only when no unknown flag is present.
    if [ "$verb" = "bare" ]; then
        case "${bare_type:-$R_INPUT_TYPE}" in
            task|issue) ;;
            *) R_INPUT_TYPE=""; return 0 ;;
        esac
    fi

    R_DECIDED=1
    if [ -n "$cap_err" ]; then R_ERR="$cap_err"; return 0; fi
    if [ "$R_INPUT_TYPE" = "missing-prd" ]; then
        R_ERR="loki: PRD file not found: ${positionals[0]}"
        return 0
    fi

    # Provider and model (display only; engine10 resolves its own at run time).
    R_PROVIDER="$(_route_provider "$provider_flag")"
    # A removed provider gets the one migration line on every engine. bin/loki already refused one from
    # --provider or LOKI_PROVIDER, so a removed name here is the project's saved choice: add how to clear it.
    if loki_is_removed_provider "$R_PROVIDER"; then
        R_ERR="$(loki_removed_provider_message "$R_PROVIDER")"
        if [ -z "$provider_flag" ] && [ -z "${LOKI_PROVIDER:-}" ]; then
            R_ERR="$R_ERR
$(loki_removed_saved_provider_hint "$R_PROVIDER")"
        fi
        return 0
    fi
    if [ -n "$session_model" ]; then
        R_MODEL="$session_model"
    elif [ -n "${LOKI_SESSION_MODEL:-}" ]; then
        R_MODEL="$LOKI_SESSION_MODEL"
    elif [ -n "${LOKI_MODEL_ROUTE:-}" ]; then
        R_MODEL="route: $LOKI_MODEL_ROUTE"
    elif [ -n "${LOKI_MODEL_OVERRIDE:-}" ]; then
        R_MODEL="$LOKI_MODEL_OVERRIDE"
    elif [ "$R_PROVIDER" = "opencode" ] && [ -n "${LOKI_OPENCODE_MODEL:-}" ]; then
        R_MODEL="$LOKI_OPENCODE_MODEL"
    elif [ "$R_PROVIDER" = "opencode" ]; then
        R_MODEL="opencode default (unreported)"
    elif [ "$R_PROVIDER" = "claude" ] && [ -n "${LOKI_CLAUDE_MODEL_DEVELOPMENT:-}${LOKI_MODEL_DEVELOPMENT:-}${LOKI_CLAUDE_MODEL_PLANNING:-}${LOKI_MODEL_PLANNING:-}${LOKI_CLAUDE_MODEL_FAST:-}${LOKI_MODEL_FAST:-}" ]; then
        R_MODEL="${LOKI_CLAUDE_MODEL_DEVELOPMENT:-${LOKI_MODEL_DEVELOPMENT:-claude (provider default)}}"
    elif [ "$R_PROVIDER" = "claude" ]; then
        # acc-156: no model named, so engine10 pins its default (DEFAULT_SESSION_MODEL in loki-ts/src/util/claude_model.ts; tests/min/newcomer-path.sh checks the two agree)
        local _dsm; _dsm="$(printf '%s' "${LOKI_DEFAULT_SESSION_MODEL:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
        case "$(printf '%s' "${LOKI_ROUTER:-}" | tr '[:upper:]' '[:lower:]')" in 1|true|on|auto) _dsm=provider ;; esac # the router picks per unit (claude_model.ts chooseSessionModel)
        case "$_dsm" in
            provider) R_MODEL="claude (provider default)" ;;
            "") R_MODEL="sonnet (Loki default)" ;;
            *) R_MODEL="$_dsm (LOKI_DEFAULT_SESSION_MODEL)" ;;
        esac
    else
        R_MODEL="$R_PROVIDER (model not recorded)"
    fi
    R_SESSION_MODEL="$session_model"
    R_SESSION_MODE="$session_mode"

    # Task text for engine10: a PRD file is read, anything else is the words. A PRD over _ROUTE_PRD_MAX never reaches engine10.
    local task sz=0
    if [ "$R_INPUT_TYPE" = "prd" ]; then
        sz=$(wc -c < "${positionals[0]}" 2>/dev/null | tr -d ' ' || echo 0)
        if [ "${sz:-0}" -gt "$_ROUTE_PRD_MAX" ]; then
            task=""
        else
            task=$(cat "${positionals[0]}" 2>/dev/null || true)
        fi
    elif [ "$R_INPUT_TYPE" = "spec" ] || [ "$R_INPUT_TYPE" = "none" ]; then
        task=""
    elif [ "$R_INPUT_TYPE" = "issue" ] && [ "$npos" -eq 1 ]; then
        task="$(_route_issue_task "${positionals[0]}")"
    else
        task="${positionals[*]}"
    fi
    if [ "$verb" = "quick" ]; then R_E10_ARGS+=(--no-pr); fi
    # #759: text the user did not type as a positional word (a --brief value, a PRD file's content) or a dash-leading task goes
    # last, after `--`: engine10 reads everything after `--` as task text, so `--brief=-h` or a PRD holding only `--json` is never
    # read as a flag or as an engine10 command word. A typed positional keeps its place in front (unchanged).
    local sep=0
    if [ "$input_flag" = "--brief" ] || [ "$R_INPUT_TYPE" = "prd" ]; then sep=1; fi
    case "$task" in -*) sep=1 ;; esac
    if [ -n "$task" ] && [ "$sep" = "0" ]; then R_E10_ARGS+=("$task"); fi
    R_E10_ARGS+=(${passthru[@]+"${passthru[@]}"})
    # #765: a --brief value is also marked for the engine (--words before `--`), so no engine site reads "acme/x#5", "fix #12" or "jira:X-1" as an issue.
    if [ -n "$task" ] && [ "$sep" = "1" ] && [ "$input_flag" = "--brief" ]; then R_E10_ARGS+=(--words); fi
    if [ -n "$task" ] && [ "$sep" = "1" ]; then R_E10_ARGS+=(-- "$task"); fi
    # No task: `--` sends engine10 to the run path (interrupted-run offer, then the goal usage), not its command table.
    if [ "$R_INPUT_TYPE" = "none" ]; then R_E10_ARGS+=(--); fi

    # --prd and --brief name the input themselves; a second input would have glued its words into the task.
    if [ -n "$input_flag" ] && [ "$npos" -gt 1 ]; then
        R_ERR="loki: $input_flag cannot be combined with another input (${positionals[*]}); give one input"
        return 0
    fi
    # --workspace, --deploy and its companions are run by the loki front end around the engine, never by engine10 itself.
    if [ -n "$front_flag" ] && [ "$engine_req" = "engine10" ]; then
        R_ERR="loki: flag $front_flag is run by the loki front end, not the Loki 10 engine; drop --engine engine10"
        return 0
    fi
    if [ -n "$front_flag" ] && [ "$engine_req" != "legacy" ]; then R_FRONT=1; fi
    # A flag never changes the engine (#236): an unmapped one is refused, not routed to legacy.
    # A front-end call validates its own flags (cmd_start), so an unmapped one is not refused here.
    if [ -n "$legacy_flag" ] && [ "$engine_req" != "legacy" ] && [ "$R_FRONT" != "1" ]; then
        R_ERR="loki: flag $legacy_flag is not supported by the Loki 10 engine; $(_route_refusal_hint "$legacy_flag")"
        return 0
    fi
    # Wall-clock cap: LOKI_E10_CAP_S seconds, exactly as the user set it (NO-DEFAULT-BUDGET: Loki never caps a user's own limit).
    if [ -n "$max_duration" ] && [ "$engine_req" != "legacy" ]; then
        R_E10_CAP_S="$max_duration"
    fi
    if [ -n "$max_time" ] && [ "$engine_req" != "legacy" ]; then R_DEADLINE_S="$max_time"; fi
    if [ -n "$provider_flag" ] && [ "$engine_req" != "legacy" ]; then
        if ! validate_provider "$provider_flag"; then
            R_ERR="loki: --provider $provider_flag has no Loki 10 engine invoker (use $(loki_supported_providers_joined " or "), or pass --engine legacy)"
            return 0
        fi
    fi
    # --dry-run (engine10 has no preview of its own for these inputs): print the route, then exit 0 without a run.
    if [ "$dry" = "1" ] && [ "$engine_req" != "legacy" ]; then R_DRY=1; fi
    if [ "$engine_req" = "legacy" ]; then
        R_ENGINE=legacy; R_REASON="explicit: --engine legacy or LOKI_ENGINE=legacy"
    elif [ "$engine_req" = "engine10" ] && [ "${sz:-0}" -gt "$_ROUTE_PRD_MAX" ]; then
        R_ERR="loki: this PRD is ${sz} bytes, over the ${_ROUTE_PRD_MAX}-byte limit of the Loki 10 engine; trim it below 100 KB, or drop --engine engine10 to run it on the legacy engine"
        return 0
    elif [ "$engine_req" = "engine10" ]; then
        R_ENGINE=engine10; R_E10=1; R_HARD=1; R_REASON="explicit: --engine engine10"
    else
        # L009: a provider with no engine10 invoker is refused, never sent to the legacy loop.
        if ! validate_provider "$R_PROVIDER"; then
            R_ERR="loki: provider $R_PROVIDER is not supported; use one of: $(loki_supported_providers_joined)"
            if [ -z "$provider_flag" ] && [ -z "${LOKI_PROVIDER:-}" ]; then R_ERR="$R_ERR
loki: this project saved provider '$R_PROVIDER' in .loki/state/provider; switch it with: loki provider set claude"; fi
            return 0
        fi
        if [ "${sz:-0}" -gt "$_ROUTE_PRD_MAX" ] && _route_sdk_claude "$R_PROVIDER"; then
            R_ERR="loki: this PRD is ${sz} bytes, over the ${_ROUTE_PRD_MAX}-byte limit of the Loki 10 engine, and the legacy engine has no Agent SDK path; trim the PRD below 100 KB, or unset LOKI_SDK_MODE, LOKI_SDK and LOKI_SDK_LOOP to run the legacy engine on a provider CLI"
            return 0
        elif [ "${sz:-0}" -gt "$_ROUTE_PRD_MAX" ]; then
            R_ENGINE=legacy; R_REASON="PRD is larger than ${_ROUTE_PRD_MAX} bytes (engine10 carries the task in single strings, capped at 128 KiB on Linux)"
            R_NOTICE="loki: routing this call to the legacy engine: $R_REASON."
        else
            R_ENGINE=engine10; R_E10=1
            R_REASON="default: $R_INPUT_TYPE input runs on engine10 regardless of flag order"
        fi
    fi
    if [ "$R_ENGINE" = "legacy" ] && [ "${#R_ROLE_ENV[@]}" -gt 0 ]; then
        R_ERR="loki: per-role model flags (--plan-model, --dev-model, --models, ...) run only on the Loki 10 engine; drop them or the legacy request"
        return 0
    fi
    if [ "$R_ENGINE" = "legacy" ] && [ -n "$R_SESSION_MODE" ]; then
        R_ERR="loki: --session runs only on the Loki 10 engine; drop it or the legacy request"
        return 0
    fi
    _route_adapter_and_diffs "$legacy_flag"
    return 0
}

# ROLE-MODELS: the env var a per-role model flag sets (--plan-model -> LOKI_ROLE_PLAN, --models -> LOKI_MODELS).
_route_role_key() {
    case "$1" in
        --models) printf '%s' LOKI_MODELS ;;
        *) local r="${1#--}"; r="${r%-model}"; printf 'LOKI_ROLE_%s' "$(printf '%s' "$r" | tr '[:lower:]' '[:upper:]')" ;;
    esac
}

# Sets R_ADAPTER and R_CAPDIFF[] from R_ENGINE / R_PROVIDER. Empty R_CAPDIFF means the
# full Claude Code path on the Loki 10 engine. Statements mirror providers/*.sh
# (PROVIDER_HAS_TASK_TOOL=false for every non-claude provider).
_route_adapter_and_diffs() {
    local legacy_flag="$1"
    R_CAPDIFF=()
    if [ "$R_ENGINE" = "legacy" ]; then
        R_ADAPTER="legacy-bash:$R_PROVIDER"
        R_CAPDIFF+=("runs the previous bash loop (autonomy/run.sh) instead of the Loki 10 supervisor")
        if [ -n "$legacy_flag" ]; then
            R_CAPDIFF+=("honors $legacy_flag, which engine10 does not support")
        fi
    else
        R_ADAPTER="engine10:$R_PROVIDER"
    fi
    case "$R_PROVIDER" in
        claude) ;;
        opencode)
            R_CAPDIFF+=("provider $R_PROVIDER has no Claude Code Task-tool subagents (providers/$R_PROVIDER.sh)") ;;
        *)
            R_CAPDIFF+=("provider $R_PROVIDER has no engine10 invoker") ;;
    esac
}

# Print the route (human or --json). Returns 0.
# ROLE-MODELS: an engine10 dry-run checks and prints the per-role models with the real start's validators (loki-ts/src/util/claude_model.ts
# rolePreview, reached through bin/loki's _loki_role_preview hook, which runs `loki internal role-preview`). Runs before anything is printed.
# Sets R_ROLE_LINES[]; returns 8 after a refusal (the message is on stderr, nothing on stdout). Without the hook (route.sh sourced on its own)
# or without Bun, a call that sets a role is refused, since a role setting is never left unchecked; a call that sets none says it was not checked.
_route_role_preview() {
    local out="" rc=0 l k r set=0
    if [ "${#R_ROLE_ENV[@]}" -gt 0 ] || [ -n "${LOKI_MODELS:-}" ]; then set=1; fi
    for r in PLAN DEV TEST REVIEW ADVISOR HELPER ESCALATE; do
        k="LOKI_ROLE_$r"
        if [ -n "${!k:-}" ]; then set=1; fi
    done
    R_ROLE_LINES=()
    if declare -F _loki_role_preview >/dev/null 2>&1; then
        out="$(_loki_role_preview "$R_PROVIDER" ${R_ROLE_ENV[@]+"${R_ROLE_ENV[@]}"})" || rc=$?
    else
        rc=3
    fi
    if [ "$rc" = "0" ]; then
        while IFS= read -r l; do if [ -n "$l" ]; then R_ROLE_LINES+=("$l"); fi; done <<< "$out"
        return 0
    fi
    if [ "$rc" = "2" ]; then return 8; fi
    local why="the check could not run (exit $rc)"
    if [ "$rc" = "3" ]; then why="no Bun runtime or Loki TS entry for the check"; fi
    if [ "$set" = "1" ]; then
        echo "loki: role models were not checked: $why; a role setting is never left unchecked, so the dry-run stops" >&2
        return 8
    fi
    R_ROLE_LINES=("role models were not checked: $why")
    return 0
}

loki_route_print() {
    local shown="$R_INPUT"
    if [ "${#shown}" -gt 72 ]; then shown="$(printf '%s' "$shown" | cut -c1-69)..."; fi
    if [ "$R_JSON" = "1" ]; then
        local diffs="" d
        for d in ${R_CAPDIFF[@]+"${R_CAPDIFF[@]}"}; do
            diffs="${diffs:+$diffs,}\"$(_route_json_str "$d")\""
        done
        printf '{"engine":"%s","adapter":"%s","provider":"%s","model":"%s","input_type":"%s","input":"%s","reason":"%s","capability_differences":[%s],"run_cap_s":%s}\n' \
            "$(_route_json_str "$R_ENGINE")" "$(_route_json_str "$R_ADAPTER")" "$(_route_json_str "$R_PROVIDER")" "$(_route_json_str "$R_MODEL")" \
            "$(_route_json_str "$R_INPUT_TYPE")" "$(_route_json_str "$shown")" "$(_route_json_str "$R_REASON")" "$diffs" "${R_E10_CAP_S:-null}"
    else
        printf 'engine:   %s\nadapter:  %s\nprovider: %s\nmodel:    %s\n' "$R_ENGINE" "$R_ADAPTER" "$R_PROVIDER" "$R_MODEL"
        local d
        for d in ${R_ROLE_LINES[@]+"${R_ROLE_LINES[@]}"}; do printf '%s\n' "$d"; done
        printf 'input:    %s (%s)\nreason:   %s\n' "$R_INPUT_TYPE" "$shown" "$R_REASON"
        for d in ${R_CAPDIFF[@]+"${R_CAPDIFF[@]}"}; do printf 'differs:  %s\n' "$d"; done
    fi
    return 0
}

# Entry used by bin/loki. Args: the full original argv. Sets R_* and returns:
#   0 = handled (caller reads R_DECIDED); 7 = `loki route` / --explain-route printed (caller exits 0)
#   8 = usage or input error already printed (caller exits 2)
# shellcheck disable=SC2034
loki_route_dispatch() {
    R_DECIDED=0
    local verb="" first="${1:-}"
    case "$first" in
        route)
            shift
            case "${1:-}" in start|quick) verb="$1"; shift ;; *) verb=start ;; esac
            loki_route_resolve "$verb" "$@"
            if [ -n "$R_ERR" ]; then echo "$R_ERR" >&2; return 8; fi
            if [ "$R_DECIDED" != "1" ]; then
                echo "loki: usage: loki route [start|quick] <task | prd.md | owner/repo#N> [flags] [--json]" >&2; return 8
            fi
            loki_route_print; return 7
            ;;
        start|quick)
            verb="$first"; shift
            loki_route_resolve "$verb" "$@"
            ;;
        -*)
            loki_route_resolve bare "$@"
            verb=bare
            ;;
        *)
            # Positional-first call: only LOKI_ENGINE needs the resolver here.
            if [ -n "${LOKI_ENGINE:-}" ]; then
                case "$first" in
                    *" "*|*/*\#[0-9]*|http*://*/issues/*)
                        loki_route_resolve bare "$@"; verb=bare ;;
                esac
            fi
            # FR01: a pasted PR URL is a goal too; `loki <PR URL>` is `loki start <PR URL>` (verify-pr: sandboxed, no model call)
            if [ "$R_DECIDED" != "1" ] && [ -n "$(_route_pr_url "$first")" ]; then loki_route_resolve start "$@"; verb=bare; fi
            ;;
    esac
    if [ "$R_DECIDED" != "1" ]; then _route_task_first "$verb" "$@"; return 0; fi
    if [ -n "$R_ERR" ]; then echo "$R_ERR" >&2; return 8; fi
    if [ "$R_EXPLAIN" = "1" ]; then loki_route_print; return 7; fi
    if [ "$R_DRY" = "1" ]; then
        if [ "$R_E10" = "1" ]; then _route_role_preview || return 8; fi
        loki_route_print
        printf 'max-cost: %s\nrun-cap: %s\ndry-run: nothing was started\n' "${R_MAXCOST:-none (engine10 resolves loki.yaml and LOKI_BUDGET_LIMIT)}" "$(if [ -n "$R_E10_CAP_S" ]; then printf '%ss' "$R_E10_CAP_S"; elif [ -n "$R_DEADLINE_S" ]; then printf '%ss (--max-time)' "$R_DEADLINE_S"; else printf 'none (the run stops when it is done or makes no progress)'; fi)"
        return 7
    fi
    if [ -n "$R_NOTICE" ]; then echo "$R_NOTICE" >&2; fi
    R_VERB="$verb"
    # A front-end call keeps its argv untouched: bin/loki hands it to autonomy/loki, which runs the workspace or deploy chain.
    if [ "$R_FRONT" = "1" ]; then R_DECIDED=0; _route_task_first "$verb" "$@"; fi
    return 0
}

# _route_task_first VERB ARGS...: a start or quick call the resolver leaves to its own handler (--help, a front-end
# flag) still runs engine10 when its first argument is the task: `loki start "<task>" --help` shows the engine10 help.
# quick takes any first word; start takes a multi-word task or an issue ref, and never with --workspace or --deploy.
# The args go to engine10 as given. Sets R_DECIDED=1 and R_E10=1 on a match; leaves R_* alone otherwise.
# shellcheck disable=SC2034
_route_task_first() {
    local verb="$1" a
    shift
    case "$verb:${1:-}" in start:|start:-*|quick:|quick:-*) return 0 ;; start:*|quick:*) ;; *) return 0 ;; esac
    if [ "$verb" = "start" ]; then
        for a in "$@"; do
            case "$a" in --workspace|--workspace=*|--deploy) return 0 ;; esac
        done
        case "$1" in *" "*) ;; *) [ "$(_route_classify "$1")" = "issue" ] || return 0 ;; esac
        R_E10_ARGS=("$@")
    else
        R_E10_ARGS=(--no-pr "$@")
    fi
    R_DECIDED=1; R_E10=1; R_HARD=0; R_ENGINE=engine10; R_VERB="$verb"; R_SESSION_MODEL=""; R_SESSION_MODE=""; R_E10_CAP_S=""; R_DEADLINE_S=""
}
