#!/usr/bin/env bash
# config-map.sh -- single-source config mapping + config-file loader (FEAT-CONFIG, #691)
#
# This library is the ONE home of the YAML/config-file key mapping and the
# parse-and-export logic. It is sourced by autonomy/loki, whose main() pre-pass
# calls loki_maybe_apply_config_file (override=1). The second caller, the
# removed autonomy/run.sh YAML parsers (override=0), is gone. It collapsed the
# formerly-3 tables (parse_simple_yaml, parse_yaml_with_yq, config.example.yaml)
# to ONE canonical array.
#
# DESIGN CONSTRAINT: SIDE-EFFECT-FREE ON SOURCE. Sourcing this file only DEFINES
# the array + functions. It exports nothing and runs nothing. Callers invoke the
# functions explicitly. This lets unit tests source the lib and exercise the
# parser / expander / matcher in isolation.
#
# Precedence (the keystone): an `override` parameter on the shared per-key export
# decides config-vs-env. override=1 (pre-pass) -> config BEATS ambient env;
# override=0 -> ambient env wins (the removed run.sh auto-discovery contract).

# Double-source guard. Re-sourcing must not redefine or re-cost anything.
if [ -n "${_LOKI_CONFIG_MAP_SOURCED:-}" ]; then
    return 0 2>/dev/null || true
fi
_LOKI_CONFIG_MAP_SOURCED=1

#===============================================================================
# 2a. Canonical mapping array (12 keys)
#
# Taken from parse_simple_yaml's set_from_yaml calls in the removed
# autonomy/run.sh, so env-var names matched the legacy loop. A key with no reader moves to
# LOKI_CONFIG_IGNORED. model.compaction_interval is EXCLUDED (no runtime consumer). This is the
# YAML/config-file surface ONLY; the settings.json schema (_load_json_settings) stays separate by design.
#===============================================================================
LOKI_CONFIG_MAP=(
    # core
    "core.max_retries:LOKI_MAX_RETRIES"
    "core.base_wait:LOKI_BASE_WAIT"
    "core.max_wait:LOKI_MAX_WAIT"
    # dashboard
    "dashboard.enabled:LOKI_DASHBOARD"
    "dashboard.port:LOKI_DASHBOARD_PORT"
    # security
    "security.allowed_paths:LOKI_ALLOWED_PATHS"
    "security.blocked_commands:LOKI_BLOCKED_COMMANDS"
    # completion
    # completion.uncertainty
    # model (model.planning/development/fast are T1-only; verified env vars)
    "model.planning:LOKI_MODEL_PLANNING"
    "model.development:LOKI_MODEL_DEVELOPMENT"
    "model.fast:LOKI_MODEL_FAST"
    # complexity
    "complexity.tier:LOKI_COMPLEXITY"
    # notifications
    "notifications.enabled:LOKI_NOTIFY_DESKTOP"
)

# Annotations for `config example|schema` generation. Maps a nested.path to a
# one-line human comment. Only used by the generators; absence is harmless.
LOKI_CONFIG_COMMENTS=(
    "core.max_retries:Max retry attempts for rate limits and transient failures"
    "core.base_wait:Base wait time in seconds for exponential backoff"
    "core.max_wait:Maximum wait time in seconds"
    "dashboard.enabled:Enable web dashboard"
    "dashboard.port:Dashboard port"
    "security.allowed_paths:Comma-separated paths agents can modify (empty = all)"
    "security.blocked_commands:Comma-separated blocked shell commands"
    "model.planning:Model for the planning tier"
    "model.development:Model for the development tier"
    "model.fast:Model for the fast tier"
    "complexity.tier:Force complexity tier: auto, simple, moderate, complex, enterprise"
    "notifications.enabled:Enable desktop notifications"
)

#===============================================================================
# 2b. Known-env-var set for the .env-format key allowlist.
#
# YAML/JSON are bound to LOKI_CONFIG_MAP (only mapped nested.path keys are read),
# so a typo or unadvertised key in those formats is simply ignored. The .env
# format reads keys directly, so without a membership check ANY LOKI_* key would
# be accepted -- a misspelled name or unadvertised key would silently pass
# `config validate` and (for the loader) be exported. To bring .env to parity, an
# .env LOKI_ key is accepted only if it is either:
#   (a) a config-map env var ("${LOKI_CONFIG_MAP[@]##*:}"), OR
#   (b) listed in LOKI_ENV_EXTRA_ALLOWLIST below.
#
# (b) holds the LOKI_* vars that are NOT in the config map but have a real
# runtime consumer and are legitimately set via .env in enterprise/durable
# deployments. Each entry below cites its consumer; do NOT add a var here without
# one.
# Removed settings that an existing config file may still hold: accepted and ignored with one line, so the file
# still validates. Each entry is <yaml key>|<env var>|<why it does nothing>. A yaml key also covers what is nested
# under it; an env var is a glob, so only one ending in * covers longer names (one row per key otherwise, so a
# misspelling stays unknown). A yaml key of - is a setting that never had one.
LOKI_CONFIG_IGNORED=(
    "notifications.sound|LOKI_NOTIFY_SOUND|an older config template wrote it; no sound setting is read"
    "completion.council|LOKI_COUNCIL_*|the completion council was removed with the legacy loop; nothing reads it"
    "completion|LOKI_COMPLETION_PROMISE*|the completion section (promise, max_iterations, uncertainty) belonged to the removed legacy loop; a Loki 10 run ends at its verdict"
    "completion|LOKI_MAX_ITERATIONS*|the completion section (promise, max_iterations, uncertainty) belonged to the removed legacy loop; a Loki 10 run ends at its verdict"
    "completion|LOKI_UNCERTAINTY_*|the completion section (promise, max_iterations, uncertainty) belonged to the removed legacy loop; a Loki 10 run ends at its verdict"
    "completion.perpetual_mode|LOKI_PERPETUAL_MODE*|perpetual mode belonged to the removed legacy loop; a Loki 10 run ends at its verdict"
    "model.prompt_repetition|LOKI_PROMPT_REPETITION*|prompt repetition was read only by the removed legacy loop; nothing reads it"
    "model.confidence_routing|LOKI_CONFIDENCE_ROUTING*|confidence routing was read only by the removed legacy loop, which never acted on it; nothing reads it"
    "model.autonomy_mode|LOKI_AUTONOMY_MODE*|autonomy modes belonged to the removed legacy loop; nothing reads this"
    "security.audit_log|LOKI_AUDIT_LOG*|the dashboard audit log was removed; a run's record is .loki/runs/<id>/events.jsonl and its receipt"
    "core.skip_prereqs|LOKI_SKIP_PREREQS|the prerequisite check it skipped belonged to the removed legacy loop; nothing reads it"
    "resources.check_interval|LOKI_RESOURCE_CHECK_INTERVAL|resource monitoring belonged to the removed legacy loop; nothing reads it"
    "resources.cpu_threshold|LOKI_RESOURCE_CPU_THRESHOLD|resource monitoring belonged to the removed legacy loop; nothing reads it"
    "resources.mem_threshold|LOKI_RESOURCE_MEM_THRESHOLD|resource monitoring belonged to the removed legacy loop; nothing reads it"
    "security.staged_autonomy|LOKI_STAGED_AUTONOMY|staged autonomy belonged to the removed legacy loop; nothing reads it"
    "security.max_parallel_agents|LOKI_MAX_PARALLEL_AGENTS|the limit on concurrent agents belonged to the removed legacy loop; nothing reads it"
    "security.sandbox_mode|LOKI_SANDBOX_MODE|the sandbox switch belonged to the removed legacy loop; nothing reads it (to isolate a run use loki start --isolation container)"
    "phases.unit_tests|LOKI_PHASE_UNIT_TESTS|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.api_tests|LOKI_PHASE_API_TESTS|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.e2e_tests|LOKI_PHASE_E2E_TESTS|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.security|LOKI_PHASE_SECURITY|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.integration|LOKI_PHASE_INTEGRATION|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.code_review|LOKI_PHASE_CODE_REVIEW|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.web_research|LOKI_PHASE_WEB_RESEARCH|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.performance|LOKI_PHASE_PERFORMANCE|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.accessibility|LOKI_PHASE_ACCESSIBILITY|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.regression|LOKI_PHASE_REGRESSION|phase switches belonged to the removed legacy loop; nothing reads it"
    "phases.uat|LOKI_PHASE_UAT|phase switches belonged to the removed legacy loop; nothing reads it"
    "parallel.enabled|LOKI_PARALLEL_MODE|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.max_worktrees|LOKI_MAX_WORKTREES|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.max_sessions|LOKI_MAX_PARALLEL_SESSIONS|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.testing|LOKI_PARALLEL_TESTING|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.docs|LOKI_PARALLEL_DOCS|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.blog|LOKI_PARALLEL_BLOG|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "parallel.auto_merge|LOKI_AUTO_MERGE|worktree parallelism belonged to the removed legacy loop; nothing reads it"
    "github.import|LOKI_GITHUB_IMPORT|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.pr|LOKI_GITHUB_PR|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.sync|LOKI_GITHUB_SYNC|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.repo|LOKI_GITHUB_REPO|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.labels|LOKI_GITHUB_LABELS|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.milestone|LOKI_GITHUB_MILESTONE|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.assignee|LOKI_GITHUB_ASSIGNEE|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.limit|LOKI_GITHUB_LIMIT|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "github.pr_label|LOKI_GITHUB_PR_LABEL|the GitHub issue settings belonged to the removed legacy loop; nothing reads it"
    "-|LOKI_SPAWN_TIMEOUT|agent spawning belonged to the removed legacy loop; nothing reads it"
    "-|LOKI_SPAWN_RETRIES|agent spawning belonged to the removed legacy loop; nothing reads it"
    "-|LOKI_BLIND_VALIDATION|blind validation belonged to the removed legacy loop; nothing reads it"
    "-|LOKI_ADVERSARIAL_TESTING|adversarial testing belonged to the removed legacy loop; nothing reads it"
)

# The ignored entry for a dotted YAML key or a LOKI_ env name, or nothing.
loki_config_ignored_reason() {
    local key="$1" entry yk ek
    for entry in "${LOKI_CONFIG_IGNORED[@]}"; do
        yk="${entry%%|*}"; ek="${entry#*|}"; ek="${ek%%|*}"
        [ "$yk" != - ] || yk="$ek" # no YAML key: the placeholder itself must not match one
        case "$key" in "$yk"|"$yk".*|$ek) printf '%s\n' "${entry##*|}"; return 0 ;; esac
    done
    return 1
}

# Return 0 if a removed setting was nested under this section name, so the section left empty is not a typo.
loki_config_ignored_section() {
    local section="$1" entry
    for entry in "${LOKI_CONFIG_IGNORED[@]}"; do
        case "${entry%%|*}" in "$section".*) return 0 ;; esac
    done
    return 1
}

LOKI_ENV_EXTRA_ALLOWLIST=(
    LOKI_DURABLE_STATE       # engine10/output.ts exitCodeOf (durable-state opt-in)
    LOKI_DATA_DIR            # autonomy/loki delivery.json and receipt key lookup (default ~/.loki)
    LOKI_SESSION_ID          # autonomy/loki session paths
    LOKI_DIR                 # the .loki directory (loki-ts/src/util/paths.ts, autonomy/loki)
    LOKI_BUDGET_LIMIT        # e10ext/budget_cap.ts (cost cap)
    LOKI_PROVIDER            # engine10/supervisor.ts (provider select)
    LOKI_MAX_TIER            # util/claude_model.ts, providers/claude.sh (tier cap)
)

# Return 0 if an .env LOKI_ key is a recognized var (config-map member OR an
# explicitly-allowlisted non-map var with a real consumer), else 1.
loki_env_key_is_known() {
    local key="$1"
    local mapping extra
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
        [ "${mapping##*:}" = "$key" ] && return 0
    done
    for extra in "${LOKI_ENV_EXTRA_ALLOWLIST[@]}"; do
        [ "$extra" = "$key" ] && return 0
    done
    return 1
}

#===============================================================================
# Self-contained validators (validate_yaml_value lived in the removed run.sh)
#===============================================================================

# Validate a resolved config value before export. Rejects empty, over-length,
# newlines, and shell metacharacters.
#
# NOTE: this intentionally did NOT reuse the removed run.sh validate_yaml_value
# regex. That regex (a bash `[[ =~ [\$\`...] ]]` bracket expression) silently
# matched NOTHING -- the backslash-escapes inside the
# character class are taken literally, so it never rejects a metachar. On this
# NEW security-sensitive config-file surface, the injection contract (#691 SS7
# case 8) requires real rejection, so we use a `case` glob character class,
# which bash evaluates correctly. The allow-set mirrors validate_yaml_value's
# documented intent: alphanumerics plus spaces, dots, dashes, underscores,
# slashes, colons, commas, @.
loki_validate_value() {
    local value="$1"
    local max_length="${2:-1000}"

    # Reject empty values
    if [ -z "$value" ]; then
        return 1
    fi

    # Reject values with dangerous shell metacharacters: $ ` | ; & < > ( ) { }
    # [ ] and backslash. (case glob bracket class -- evaluated reliably, unlike
    # the shipped =~ bracket regex.)
    # NOTE: single-quote and double-quote are NOT in the reject set, so a value
    # containing a quote passes. That is intentional and benign here: config
    # values are only ever quoted-exported (loki_config_export_key) or printed,
    # never eval'd, so an embedded quote cannot break out into a command. The
    # set above blocks the chars that WOULD matter for command/expansion
    # injection on the surfaces that consume these values.
    case "$value" in
        *['$`|;&<>(){}[]\']*) return 1 ;;
    esac

    # Reject values that are too long (DoS protection)
    if [ "${#value}" -gt "$max_length" ]; then
        return 1
    fi

    # Reject values with newlines (could corrupt variables)
    if [[ "$value" == *$'\n'* ]]; then
        return 1
    fi

    return 0
}

# Only mikefarah yq speaks the syntax used here. Another `yq` on PATH (the jq
# wrapper) is treated as absent so the fallback parsers run.
loki_config_yq_ok() {
    local v
    v="$(yq --version 2>/dev/null || true)"
    case "$v" in *mikefarah*) return 0 ;; esac
    return 1
}

# YAML scalar extractor for the no-yq fallback. Resolves a FULL nested dotted
# path (e.g. completion.council.enabled) by descending indentation, so keys
# that share a last segment (dashboard.enabled vs notifications.enabled) never
# collide. Prints the scalar value (one line) or nothing if the path is absent.
# Pure awk so it is portable across GNU and BSD (POSIX classes, no \s, no sed
# quirks). Mirrors what `yq eval ".$path | select(. != null)"` returns for scalars.
loki_yaml_fallback_extract() {
    local file="$1" dotted_path="$2"
    [ -f "$file" ] || return 0
    awk -v path="$dotted_path" '
        BEGIN { n = split(path, want, "."); depth = 0 }
        {
            line = $0
            if (line ~ /^[[:space:]]*#/) next
            if (line ~ /^[[:space:]]*$/) next
            ind = 0
            while (substr(line, ind + 1, 1) == " ") ind++
            rest = substr(line, ind + 1)
            if (rest !~ /^[^:]+:/) next
            ci = index(rest, ":")
            key = substr(rest, 1, ci - 1)
            val = substr(rest, ci + 1)
            # Pop stack entries that are siblings or shallower than this line.
            while (depth > 0 && stack_ind[depth] >= ind) depth--
            depth++
            stack_ind[depth] = ind
            stack_key[depth] = key
            if (depth == n) {
                ok = 1
                for (i = 1; i <= n; i++) if (stack_key[i] != want[i]) { ok = 0; break }
                if (ok) {
                    sub(/^[[:space:]]+/, "", val)
                    q = substr(val, 1, 1)
                    if (q == "\"" || q == "\047") {
                        # Quoted scalar: take chars up to the matching close quote
                        # so a "#" or trailing comment inside/after stays correct.
                        rest2 = substr(val, 2)
                        qi = index(rest2, q)
                        if (qi > 0) val = substr(rest2, 1, qi - 1)
                        else val = rest2
                    } else {
                        # Unquoted: a comment starts at "#" only after a space
                        # or as the whole value. Then drop trailing space.
                        if (val ~ /^#/) val = ""
                        sub(/[[:space:]]+#.*$/, "", val)
                        sub(/[[:space:]]+$/, "", val)
                    }
                    print val
                    exit
                }
            }
        }
    ' "$file"
}

#===============================================================================
# 5a. ${VAR} env-ref expansion (NEVER eval)
#===============================================================================
# Expand full-value and embedded ${NAME} references via bash indirect expansion.
# Order is EXPAND-THEN-VALIDATE (validate rejects '$', so an unexpanded ${VAR}
# would always fail). An unset reference makes expansion FAIL (return non-zero)
# so the caller can skip the key and warn; it never exports an empty value.
#
# Echoes the expanded value on success. Returns 1 (and echoes the unresolved
# var name on stderr is the caller's job) when any referenced var is unset.
loki_expand_refs() {
    local value="$1"
    # Fast path: no ${...} at all.
    if [[ "$value" != *'${'* ]]; then
        printf '%s' "$value"
        return 0
    fi
    local out=""
    local rest="$value"
    local prefix name resolved
    while [[ "$rest" == *'${'* ]]; do
        # literal text before the next ${
        prefix="${rest%%\$\{*}"
        out+="$prefix"
        rest="${rest#"$prefix"}"        # rest now starts with ${
        rest="${rest#\$\{}"             # strip leading ${
        if [[ "$rest" != *'}'* ]]; then
            # Unterminated ${ -- treat the remainder as literal and stop.
            out+='${'
            out+="$rest"
            rest=""
            break
        fi
        name="${rest%%\}*}"             # name up to first }
        rest="${rest#*\}}"              # remainder after }
        # Only [A-Za-z_][A-Za-z0-9_]* are valid var names; anything else is literal.
        if [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
            if [ -z "${!name+x}" ]; then
                # Unset reference -> signal failure with the offending name.
                printf '%s' "$name"
                return 1
            fi
            resolved="${!name}"
            out+="$resolved"
        else
            # Not a valid name -- preserve literally.
            out+='${'
            out+="$name"
            out+='}'
        fi
    done
    out+="$rest"
    printf '%s' "$out"
    return 0
}

#===============================================================================
# 2a-0. The keystone: shared per-key export with override-mode precedence
#===============================================================================
# loki_config_export_key <env_var> <value> <override>
#   override != 1 AND env already set -> return 0 (env-wins guard)
#   else: ${VAR}-expand -> validate -> export
# Returns non-zero (without exporting) on unresolved ref or validation failure,
# so callers can warn. A "null"/empty post-strip value is skipped silently
# (matches the removed run.sh behavior).
loki_config_export_key() {
    local env_var="$1"
    local value="$2"
    local override="${3:-0}"

    # env-wins guard (only when NOT overriding)
    if [ "$override" != "1" ] && [ -n "${!env_var:-}" ]; then
        return 0
    fi

    # Skip empty / explicit null (parser sentinels, not an error).
    if [ -z "$value" ] || [ "$value" = "null" ]; then
        return 0
    fi

    # Expand ${VAR} refs BEFORE validation.
    local expanded
    if ! expanded="$(loki_expand_refs "$value")"; then
        # expanded holds the unresolved var name here.
        printf 'loki: config: skipping %s -- unresolved ${%s}\n' "$env_var" "$expanded" >&2
        return 1
    fi

    if ! loki_validate_value "$expanded"; then
        printf 'loki: config: rejected %s -- value failed validation (shell metachar / length / newline)\n' "$env_var" >&2
        return 1
    fi

    export "$env_var=$expanded"
    return 0
}

#===============================================================================
# 5b. Raw-secret literal detector (reuse the shipped scanner patterns)
#===============================================================================
# Returns 0 if VALUE (a single literal, NOT a ${VAR} ref) looks like a secret.
# A ${VAR}-ref value is correctly IGNORED (handled by the deny filter, same as
# _commit_scan_secret_file in autonomy/lib/secret-scan.sh). Used by config-file
# load (warn) and `config validate` (error).
loki_value_looks_secret() {
    local value="${1:-}"
    [ -n "$value" ] || return 1

    # TIER 1: specific formats. No deny filter -- a format match is a finding.
    local tier1=(
        'AKIA[0-9A-Z]{16}'
        'ASIA[0-9A-Z]{16}'
        '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----'
        'gh[pousr]_[A-Za-z0-9]{36,}'
        'github_pat_[A-Za-z0-9_]{60,}'
        'xox[baprs]-[A-Za-z0-9-]{10,}'
        'sk-[A-Za-z0-9]{20,}'
        'AIza[0-9A-Za-z_-]{35}'
        'glpat-[A-Za-z0-9_-]{20,}'
    )
    local p
    for p in "${tier1[@]}"; do
        if printf '%s' "$value" | LC_ALL=C grep -Eq -e "$p" 2>/dev/null; then
            return 0
        fi
    done

    # Deny filter (same as secret-scan.sh): ${VAR} refs and placeholders are NOT secrets.
    local deny='(\$\{|\$[A-Za-z_]|process\.env|os\.(environ|getenv)|%[A-Za-z_]+%|your[-_]|redacted|changeme|change[-_]me|placeholder|example|dummy|sample|fake|<[^>]*>|x{4,}|\*{4,})'
    local tier2='(api[_-]?key|secret|token|password|passwd|access[_-]?key|client[_-]?secret|auth)[A-Za-z0-9_]*[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9_/+.=-]{16,}'
    local bearer='[Bb]earer[[:space:]]+[A-Za-z0-9_.\-]{20,}'
    local uricred='[a-z][a-z0-9+.\-]*://[^/[:space:]:@]*:[^/[:space:]:@]+@'

    local surviving
    surviving="$( { printf '%s' "$value" | LC_ALL=C grep -EiI "$tier2|$bearer|$uricred" 2>/dev/null \
        | LC_ALL=C grep -Eiv "$deny" 2>/dev/null; } || true)"
    if [ -n "$surviving" ]; then return 0; fi
    return 1
}

#===============================================================================
# 4. Format detection
#===============================================================================
# Echoes "env" | "yaml" | "json" | "" (unknown). Uses extension first, then a
# content sniff on the first non-blank, non-comment line.
loki_detect_config_format() {
    local path="$1"
    local base="${path##*/}"
    case "$base" in
        *.env|.env.*) printf 'env'; return 0 ;;
        *.yaml|*.yml) printf 'yaml'; return 0 ;;
        *.json)       printf 'json'; return 0 ;;
    esac
    # Content sniff: first meaningful line.
    local line
    line="$( { grep -vE '^[[:space:]]*($|#)' "$path" 2>/dev/null | head -1; } || true)"
    line="${line#"${line%%[![:space:]]*}"}"   # ltrim
    if [[ "$line" == \{* ]]; then
        printf 'json'; return 0
    elif [[ "$line" =~ ^[A-Z_][A-Z0-9_]*= ]]; then
        printf 'env'; return 0
    elif [[ "$line" =~ ^[a-zA-Z0-9_.-]+: ]]; then
        printf 'yaml'; return 0
    fi
    printf ''
    return 1
}

#===============================================================================
# 4a. Flat .env parser (FULL ~250-flag coverage, day one)
#===============================================================================
# Reads KEY=VALUE lines; key allowlist ^LOKI_[A-Z0-9_]+$; each value goes through
# loki_config_export_key with the given override. Non-allowlisted keys are
# rejected with a visible warning (never a silent skip).
loki_parse_env_file() {
    local file="$1"
    local override="${2:-1}" _ign
    local line key val
    while IFS= read -r line || [ -n "$line" ]; do
        # Skip blank and comment lines.
        case "$line" in
            ''|'#'*) continue ;;
        esac
        # Strip a leading "export " prefix (common in .env files).
        line="${line#export }"
        # Must contain '='.
        case "$line" in
            *=*) ;;
            *) continue ;;
        esac
        key="${line%%=*}"
        val="${line#*=}"
        # Trim whitespace around key.
        key="${key#"${key%%[![:space:]]*}"}"
        key="${key%"${key##*[![:space:]]}"}"
        # Trim leading whitespace on value (a quoted value preserves inner spaces).
        val="${val#"${val%%[![:space:]]*}"}"
        # Trim trailing whitespace and the CR of a CRLF file.
        val="${val%"${val##*[![:space:]]}"}"
        # Strip one layer of matching surrounding quotes.
        if [[ "$val" == \"*\" && ${#val} -ge 2 ]]; then
            val="${val:1:${#val}-2}"
        elif [[ "$val" == \'*\' && ${#val} -ge 2 ]]; then
            val="${val:1:${#val}-2}"
        fi
        # Key allowlist: must look like a LOKI_ key AND be a recognized var
        # (config-map member or an allowlisted non-map var). An unknown LOKI_ key
        # is a typo or an unadvertised key; warn and skip it rather than export.
        if [[ ! "$key" =~ ^LOKI_[A-Z0-9_]+$ ]]; then
            printf 'loki: config: ignoring non-allowlisted key %s (only LOKI_* keys are accepted)\n' "$key" >&2
            continue
        fi
        if _ign="$(loki_config_ignored_reason "$key")"; then
            printf 'loki: config: %s is ignored: %s\n' "$key" "$_ign" >&2
            continue
        fi
        if ! loki_env_key_is_known "$key"; then
            printf 'loki: config: WARNING ignoring unknown key %s (not a recognized LOKI_ config var -- typo?)\n' "$key" >&2
            continue
        fi
        # Raw-secret warning on a literal (non-ref) value.
        if [[ "$val" != *'${'* ]] && loki_value_looks_secret "$val"; then
            printf 'loki: config: WARNING %s appears to contain a raw secret literal -- use ${VAR} + env/Vault\n' "$key" >&2
        fi
        loki_config_export_key "$key" "$val" "$override" || true
    done < "$file"
}

#===============================================================================
# 4. YAML parsing (yq if present, grep/sed fallback) over LOKI_CONFIG_MAP
#===============================================================================
loki_parse_yaml_file() {
    local file="$1"
    local override="${2:-1}"
    local mapping yaml_path env_var value
    local have_yq=0
    loki_config_yq_ok && have_yq=1
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
        yaml_path="${mapping%%:*}"
        env_var="${mapping##*:}"
        if [ "$have_yq" = "1" ]; then
            value="$(yq eval ".$yaml_path | select(. != null)" "$file" 2>/dev/null || true)"
        else
            # No-yq fallback: resolve the FULL nested dotted path by indentation
            # so same-last-segment keys (dashboard.enabled vs notifications.enabled)
            # never collide. `|| true` keeps a no-match from tripping set -e in the
            # loki CLI (which runs set -euo pipefail).
            value="$(loki_yaml_fallback_extract "$file" "$yaml_path" || true)"
        fi
        if [ "$value" = "null" ]; then value=""; fi
        if [ -z "$value" ]; then continue; fi
        # Raw-secret warning on a literal value.
        if [[ "$value" != *'${'* ]] && loki_value_looks_secret "$value"; then
            printf 'loki: config: WARNING %s appears to contain a raw secret literal -- use ${VAR} + env/Vault\n' "$env_var" >&2
        fi
        loki_config_export_key "$env_var" "$value" "$override" || true
    done
}

#===============================================================================
# 4. JSON parsing (yq native, else audited python3 pattern from _load_json_settings)
#===============================================================================
# Emits "env_var<TAB>value" lines for nested.path keys present in the file.
# Modeled on _load_json_settings in the removed run.sh (json.load,
# isinstance(str) guard). The shell side then routes each value through
# loki_config_export_key, so ${VAR} expansion / validation / secret-warning
# happen uniformly with the other formats.
loki_parse_json_file() {
    local file="$1"
    local override="${2:-1}"

    if loki_config_yq_ok; then
        local mapping yaml_path env_var value
        for mapping in "${LOKI_CONFIG_MAP[@]}"; do
            yaml_path="${mapping%%:*}"
            env_var="${mapping##*:}"
            value="$(yq eval -p=json ".$yaml_path | select(. != null)" "$file" 2>/dev/null || true)"
            if [ "$value" = "null" ]; then value=""; fi
            if [ -z "$value" ]; then continue; fi
            if [[ "$value" != *'${'* ]] && loki_value_looks_secret "$value"; then
                printf 'loki: config: WARNING %s appears to contain a raw secret literal -- use ${VAR} + env/Vault\n' "$env_var" >&2
            fi
            loki_config_export_key "$env_var" "$value" "$override" || true
        done
        return 0
    fi

    # python3 fallback. The python side ONLY reads + emits tab-separated
    # env_var/value pairs (NO export, NO eval). Values are scalars coerced to
    # str; the shell does expansion/validation/export. The mapping is passed in
    # via env so it cannot drift from LOKI_CONFIG_MAP.
    if ! command -v python3 >/dev/null 2>&1; then
        printf 'loki: config: cannot parse JSON -- neither yq nor python3 found\n' >&2
        return 1
    fi
    local map_str=""
    local mapping
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
        map_str+="$mapping"$'\n'
    done
    local emitted
    emitted="$(_LOKI_CFG_JSON="$file" _LOKI_CFG_MAP="$map_str" python3 -c '
import sys; sys.path = [p for p in sys.path if p] # modules come from Python, not the working folder
import json, os

def get_nested(d, key):
    cur = d
    for p in key.split("."):
        if isinstance(cur, dict):
            cur = cur.get(p)
        else:
            return None
    return cur

try:
    with open(os.environ["_LOKI_CFG_JSON"]) as f:
        data = json.load(f)
except Exception:
    sys.exit(0)

for line in os.environ.get("_LOKI_CFG_MAP", "").splitlines():
    line = line.strip()
    if not line or ":" not in line:
        continue
    path, env_var = line.split(":", 1)
    val = get_nested(data, path)
    if val is None:
        continue
    if isinstance(val, bool):
        val = "true" if val else "false"
    elif isinstance(val, (int, float)):
        val = repr(val) if isinstance(val, float) else str(val)
    elif not isinstance(val, str):
        continue
    # Tab + newline would corrupt the record; skip such values (validation
    # would reject newlines anyway).
    if "\t" in val or "\n" in val:
        continue
    sys.stdout.write(env_var + "\t" + val + "\n")
' 2>/dev/null)" || true

    local env_var value
    while IFS=$'\t' read -r env_var value; do
        [ -n "$env_var" ] || continue
        if [[ "$value" != *'${'* ]] && loki_value_looks_secret "$value"; then
            printf 'loki: config: WARNING %s appears to contain a raw secret literal -- use ${VAR} + env/Vault\n' "$env_var" >&2
        fi
        loki_config_export_key "$env_var" "$value" "$override" || true
    done <<< "$emitted"
}

# A YAML or JSON load reads only mapped keys, so name the removed settings the file still holds.
loki_config_note_ignored() {
    local file="$1" fmt="$2" keys="" key reason entry rc=0
    keys="$(loki_config_unknown_keys "$file" "$fmt")" || rc=$?
    # No parser for the whole key set: look up each removed key in the YAML directly.
    if [ "$rc" = 2 ] && [ "$fmt" = yaml ]; then
        for entry in "${LOKI_CONFIG_IGNORED[@]}"; do
            key="${entry%%|*}"
            [ "$key" != "-" ] || continue
            [ -z "$(loki_yaml_fallback_extract "$file" "$key" || true)" ] || keys+="$key"$'\n'
        done
    fi
    while IFS= read -r key; do
        [ -n "$key" ] || continue
        if reason="$(loki_config_ignored_reason "$key")"; then
            printf 'loki: config: %s is ignored: %s\n' "$key" "$reason" >&2
        fi
    done <<< "$keys"
}

#===============================================================================
# 4 (top). loki_apply_config_file <path> [override]
#===============================================================================
# Validates the path, detects format, routes to the right parser. Default
# override=1 (the pre-pass case: config beats ambient env). Missing/unreadable
# path -> honest non-zero, NO silent fallback.
loki_apply_config_file() {
    local path="$1"
    local override="${2:-1}"

    if [ -z "$path" ]; then
        printf 'loki: config: no config path given\n' >&2
        return 1
    fi
    if [ ! -e "$path" ]; then
        printf 'loki: config: file not found: %s\n' "$path" >&2
        return 1
    fi
    # Symlink guard for project-local relative paths (mirror load_config_file).
    # Absolute paths (operator-mounted, e.g. /etc/loki/config.yaml) and paths in
    # the user's HOME are trusted; a relative project path that is a symlink is
    # rejected to prevent path-traversal via a planted link in the repo.
    case "$path" in
        /*|"$HOME"/*) : ;;
        *)
            if [ -L "$path" ]; then
                printf 'loki: config: refusing symlinked project-local config: %s\n' "$path" >&2
                return 1
            fi
            ;;
    esac
    if [ ! -r "$path" ]; then
        printf 'loki: config: file not readable: %s\n' "$path" >&2
        return 1
    fi

    local fmt
    fmt="$(loki_detect_config_format "$path")"
    case "$fmt" in
        env)  loki_parse_env_file "$path" "$override" ;;
        yaml) loki_config_note_ignored "$path" yaml; loki_parse_yaml_file "$path" "$override" ;;
        json) loki_config_note_ignored "$path" json; loki_parse_json_file "$path" "$override" ;;
        *)
            printf 'loki: config: cannot detect format for %s (expected .env/.yaml/.yml/.json or recognizable content)\n' "$path" >&2
            return 1
            ;;
    esac
}

#===============================================================================
# 1. loki_maybe_apply_config_file "$@"  (the loki pre-pass entry point)
#===============================================================================
# Honors LOKI_CONFIG_FILE env first, then scans "$@" for --config/--vars/
# --env-file (space and = forms) WITHOUT consuming. An explicit flag overrides
# the env var. If a path is found, applies it with override=1 (config beats env).
loki_maybe_apply_config_file() {
    local path=""
    # 1. env var first.
    if [ -n "${LOKI_CONFIG_FILE:-}" ]; then
        path="$LOKI_CONFIG_FILE"
    fi
    # 2. scan args (explicit flag overrides the env var).
    # With --deploy on the line, --env-file is the deploy env file, not config.
    local prev="" a ef_cfg=1
    for a in "$@"; do [ "$a" = "--deploy" ] && ef_cfg=0; done
    for a in "$@"; do
        case "$prev" in
            --config|--vars)
                path="$a"
                ;;
            --env-file)
                [ "$ef_cfg" = 1 ] && path="$a"
                ;;
        esac
        case "$a" in
            --config=*|--vars=*)
                path="${a#*=}"
                ;;
            --env-file=*)
                [ "$ef_cfg" = 1 ] && path="${a#*=}"
                ;;
        esac
        prev="$a"
    done
    [ -n "$path" ] || return 0
    loki_apply_config_file "$path" 1
}

#===============================================================================
# 6. Generators: config example / schema (from LOKI_CONFIG_MAP, never drift)
#===============================================================================

# Look up the comment for a path (LOKI_CONFIG_COMMENTS). Echoes "" if absent.
_loki_config_comment_for() {
    local want="$1"
    local entry
    for entry in "${LOKI_CONFIG_COMMENTS[@]}"; do
        if [ "${entry%%:*}" = "$want" ]; then
            printf '%s' "${entry#*:}"
            return 0
        fi
    done
    printf ''
}

# Emit an annotated nested YAML skeleton generated from LOKI_CONFIG_MAP.
loki_config_generate_example() {
    printf '# Loki Mode Configuration File (generated by: loki config example)\n'
    printf '# Copy to .loki/config.yaml, or pass with: loki start --config <path>\n'
    printf '# Precedence: CLI flags > --config file > ambient env > auto .loki/config.yaml > defaults\n'
    printf '# Secrets: never inline. Reference an env var with ${VAR_NAME}.\n'
    printf '\n'
    local mapping path top sub leaf comment
    local cur_top="" cur_sub=""
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
        path="${mapping%%:*}"
        # Split into up to 3 segments: top.[sub.]leaf
        local IFS_save="$IFS"
        IFS='.' read -r p1 p2 p3 <<< "$path"
        IFS="$IFS_save"
        if [ -n "$p3" ]; then
            top="$p1"; sub="$p2"; leaf="$p3"
        else
            top="$p1"; sub=""; leaf="$p2"
        fi
        comment="$(_loki_config_comment_for "$path")"
        if [ "$top" != "$cur_top" ]; then
            cur_top="$top"; cur_sub=""
            printf '%s:\n' "$top"
        fi
        if [ -n "$sub" ]; then
            if [ "$sub" != "$cur_sub" ]; then
                cur_sub="$sub"
                printf '  %s:\n' "$sub"
            fi
            [ -n "$comment" ] && printf '    # %s\n' "$comment"
            printf '    %s:\n' "$leaf"
        else
            cur_sub=""
            [ -n "$comment" ] && printf '  # %s\n' "$comment"
            printf '  %s:\n' "$leaf"
        fi
    done
}

# Emit a machine-readable key -> env var table.
loki_config_generate_schema() {
    printf '# key\tenv_var\n'
    local mapping
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
        printf '%s\t%s\n' "${mapping%%:*}" "${mapping##*:}"
    done
}

# Validate a config file for `loki config validate <file>`. Reports unresolved
# refs, raw-secret literals (ERROR), and per-value validation failures. Returns
# non-zero on ANY failure. Reads the file directly (format-aware) WITHOUT
# exporting anything into the environment.
# Walk a JSON/YAML config's OWN key set and echo any dotted key that is not a
# member of LOKI_CONFIG_MAP, one per line. Used by validate only.
#
# Inert descriptive fields written by `loki init` (version/template/created) are
# allowlisted: they carry no behavior, so erroring on them would fail a file the
# product itself generated. Every other unmapped key is reported -- those are the
# ones a user expects to change behavior and that are silently dropped instead.
#
# Container keys are not reported: in {"dashboard":{"port":1}} the key
# "dashboard" is a parent of the mapped "dashboard.port", never a typo itself.
# A leaf is what a user actually mistypes.
# Exit status is the SIGNAL, not just the stdout:
#   0  checked; any unknown keys are on stdout (empty stdout = genuinely clean)
#   2  COULD NOT CHECK (no usable parser). Callers must NOT read this as clean.
#   3  the file does not parse, or its top level is not a mapping.
#
# The earlier version returned 0 on both, so `config validate` printed "OK" and
# exit 0 for a YAML file full of bogus keys on a host with no parser. That is an
# affirmative false assertion of validity -- the exact false green this project
# exists to prevent, shipped by me in v9.27.2 under the wrong belief that a
# quiet no-op was "correct degradation". Silence is only honest if the caller
# knows it means "unmeasured".
loki_config_unknown_keys() {
    local file="$1" fmt="$2"
    command -v python3 >/dev/null 2>&1 || return 2

    # YAML needs a parser. The rest of this file reaches for yq first, so do the
    # same: convert to JSON via yq and let the JSON walk below handle it. That
    # keeps detection working on a host with yq but no pyyaml (CI installs
    # neither by default, and yq is the more common of the two here). Without
    # either parser the walk no-ops and YAML validates as it did before -- a
    # missing parser must not invent a verdict.
    local scratch_json=""
    if [ "$fmt" = "yaml" ] && ! python3 -c "import sys; sys.path = [p for p in sys.path if p]; import yaml" >/dev/null 2>&1; then
        loki_config_yq_ok || return 2
        scratch_json="$(mktemp "${TMPDIR:-/tmp}/loki-cfg-uk.XXXXXX")" || return 2
        if ! yq eval -o=json '.' "$file" > "$scratch_json" 2>/dev/null; then
            rm -f "$scratch_json"; return 3
        fi
        file="$scratch_json"; fmt="yamljson"
    fi

    local map_str="" mapping py_rc=0
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do map_str+="${mapping%%:*}"$'\n'; done

    _LOKI_UK_FILE="$file" _LOKI_UK_FMT="$fmt" _LOKI_UK_MAP="$map_str" python3 -c '
import sys; sys.path = [p for p in sys.path if p] # modules come from Python, not the working folder
import json, os

path = os.environ["_LOKI_UK_FILE"]
fmt = os.environ["_LOKI_UK_FMT"]

known = set()
for line in os.environ.get("_LOKI_UK_MAP", "").splitlines():
    line = line.strip()
    if line:
        known.add(line)

# Parents of a mapped key are containers, not typos.
containers = set()
for k in known:
    parts = k.split(".")
    for i in range(1, len(parts)):
        containers.add(".".join(parts[:i]))

# Inert metadata emitted by `loki init` -- descriptive, never behavioral.
ALLOW = {"version", "template", "created", "name", "description"}

try:
    if fmt == "json":
        with open(path) as f:
            docs = [json.load(f)]
    elif fmt == "yamljson":
        # yq output: one JSON value per YAML document.
        with open(path) as f:
            text = f.read().strip()
        docs, pos = [], 0
        while pos < len(text):
            doc, pos = json.JSONDecoder().raw_decode(text, pos)
            docs.append(doc)
            while pos < len(text) and text[pos].isspace():
                pos += 1
    else:
        try:
            import yaml
        except ImportError:
            sys.exit(0)
        with open(path) as f:
            docs = list(yaml.safe_load_all(f))
except Exception:
    sys.exit(3)

# An empty YAML document is fine; a JSON null is not a mapping.
if fmt != "json":
    docs = [d for d in docs if d is not None]
if not all(isinstance(d, dict) for d in docs):
    sys.exit(3)

unknown = []

def walk(node, prefix):
    for key, val in node.items():
        dotted = prefix + key if not prefix else prefix + "." + key
        if isinstance(val, dict) and val:
            # Recurse into containers; report the leaves inside them.
            walk(val, dotted)
            continue
        if dotted in known or dotted in containers or dotted in ALLOW:
            continue
        unknown.append(dotted)

for data in docs:
    walk(data, "")
for u in unknown:
    print(u)
' 2>/dev/null || py_rc=$?
    # Apart from 3, succeed: this helper reports keys on stdout, and a parser that
    # cannot run must degrade to "nothing to report" rather than failing the
    # caller. The `[ -n ... ] && rm` form would return non-zero on the common
    # empty-scratch path and discard the captured output, so clean up with an
    # unconditional rm on a possibly-empty path instead.
    rm -f "${scratch_json:-/dev/null}" 2>/dev/null
    [ "$py_rc" != 3 ] || return 3
    return 0
}

loki_config_validate_file() {
    local path="$1"
    local rc=0
    # Declared HERE, before the unknown-key case block that sets it. An earlier
    # draft declared it after that block, so `local` reset it to 0 and the flag
    # could never fire -- the INCOMPLETE verdict would have been dead code.
    local _uk_unmeasured=0

    if [ -z "$path" ] || [ ! -e "$path" ]; then
        printf 'loki: config validate: file not found: %s\n' "$path" >&2
        return 1
    fi
    if [ ! -r "$path" ]; then
        printf 'loki: config validate: file not readable: %s\n' "$path" >&2
        return 1
    fi
    local fmt
    fmt="$(loki_detect_config_format "$path")"
    if [ -z "$fmt" ]; then
        printf 'loki: config validate: cannot detect format for %s\n' "$path" >&2
        return 1
    fi

    # Collect "env_var<TAB>value" pairs WITHOUT exporting. We reuse the parsers'
    # extraction by capturing each candidate through a subshell that only prints.
    local pairs
    pairs="$(
        _loki_cfg_collect_pairs() {
            local f="$1" fm="$2"
            # NOTE: every case pattern below carries a leading open-paren --
            # bash 3.2 (macOS /bin/bash) ends a command substitution at the
            # close-paren of a case label, truncating this function body. The
            # balanced form parses identically on 3.2 and 4+. Do not strip it.
            case "$fm" in
                (env)
                    local line key val
                    while IFS= read -r line || [ -n "$line" ]; do
                        case "$line" in (''|'#'*) continue ;; esac
                        line="${line#export }"
                        case "$line" in (*=*) ;; (*) continue ;; esac
                        key="${line%%=*}"; val="${line#*=}"
                        key="${key#"${key%%[![:space:]]*}"}"; key="${key%"${key##*[![:space:]]}"}"
                        val="${val#"${val%%[![:space:]]*}"}"
                        val="${val%"${val##*[![:space:]]}"}"
                        if [[ "$val" == \"*\" && ${#val} -ge 2 ]]; then val="${val:1:${#val}-2}";
                        elif [[ "$val" == \'*\' && ${#val} -ge 2 ]]; then val="${val:1:${#val}-2}"; fi
                        printf '%s\t%s\n' "$key" "$val"
                    done < "$f"
                    ;;
                (yaml)
                    local mapping yaml_path env_var value have_yq=0
                    if loki_config_yq_ok; then have_yq=1; fi
                    for mapping in "${LOKI_CONFIG_MAP[@]}"; do
                        yaml_path="${mapping%%:*}"; env_var="${mapping##*:}"
                        if [ "$have_yq" = 1 ]; then
                            value="$(yq eval ".$yaml_path | select(. != null)" "$f" 2>/dev/null || true)"
                        else
                            # Full nested-path resolution (no same-last-segment collision).
                            value="$(loki_yaml_fallback_extract "$f" "$yaml_path" || true)"
                        fi
                        if [ "$value" = "null" ]; then value=""; fi
                        if [ -z "$value" ]; then continue; fi
                        printf '%s\t%s\n' "$env_var" "$value"
                    done
                    ;;
                (json)
                    # Reuse the JSON parser emit path via a print-only variant.
                    _loki_cfg_json_emit "$f"
                    ;;
            esac
        }
        _loki_cfg_collect_pairs "$path" "$fmt"
    )"

    # Unknown-key detection for JSON/YAML.
    #
    # The extraction above walks LOKI_CONFIG_MAP and pulls each KNOWN path out of
    # the file, so a key the map does not contain is never emitted and cannot
    # reach the pair loop below -- a misspelled key validated clean while the
    # same typo in .env format was correctly rejected. Detection therefore has to
    # walk the FILE's own key set and diff it against the map, which is what this
    # block does. Kept in validate only: the load/emit paths are unchanged, so a
    # config that runs today still runs.
    case "$fmt" in
        (json|yaml)
            local unknown_keys
            local _uk_rc=0
            unknown_keys="$(loki_config_unknown_keys "$path" "$fmt")" || _uk_rc=$?
            if [ "$_uk_rc" -eq 2 ]; then
                # Unmeasured, and said so. This is NOT a pass: the file may be
                # full of typos nobody looked for. Reported on stderr and the
                # final verdict is downgraded from OK to INCOMPLETE below, so a
                # CI job gating on exit 0 does not read "we could not check" as
                # "we checked and it was fine".
                unknown_keys=""
                _uk_unmeasured=1
                printf 'loki: config validate: UNKNOWN-KEY CHECK SKIPPED for %s -- no usable %s parser (need python3 with pyyaml, or yq). Unrecognized keys were NOT looked for.\n' \
                    "$path" "$fmt" >&2
            fi
            if [ "$_uk_rc" -eq 3 ]; then
                printf 'loki: config validate: ERROR %s is not valid %s with a mapping at the top level\n' "$path" "$fmt" >&2
                rc=1
            fi
            if [ -n "$unknown_keys" ]; then
                local ukey _ign
                while IFS= read -r ukey; do
                    [ -n "$ukey" ] || continue
                    if _ign="$(loki_config_ignored_reason "$ukey")"; then
                        printf 'loki: config validate: %s is ignored: %s\n' "$ukey" "$_ign" >&2
                        continue
                    fi
                    loki_config_ignored_section "$ukey" && continue
                    printf 'loki: config validate: ERROR unknown key %s (not a recognized config key -- typo?)\n' "$ukey" >&2
                    rc=1
                done <<UNKNOWN_KEYS
$unknown_keys
UNKNOWN_KEYS
            fi
            ;;
    esac

    local env_var value expanded
    while IFS=$'\t' read -r env_var value; do
        [ -n "$env_var" ] || continue
        # env key allowlist for .env format: must look like a LOKI_ key AND be a
        # recognized var. YAML/JSON are bound to the config map by extraction, so
        # this membership check brings .env to parity and catches typos /
        # unadvertised keys that `config validate` should reject.
        if [ "$fmt" = "env" ]; then
            if [[ ! "$env_var" =~ ^LOKI_[A-Z0-9_]+$ ]]; then
                printf 'loki: config validate: ERROR non-allowlisted key %s\n' "$env_var" >&2
                rc=1
                continue
            fi
            if _ign="$(loki_config_ignored_reason "$env_var")"; then
                printf 'loki: config validate: %s is ignored: %s\n' "$env_var" "$_ign" >&2
                continue
            fi
            if ! loki_env_key_is_known "$env_var"; then
                printf 'loki: config validate: ERROR unknown key %s (not a recognized LOKI_ config var -- typo?)\n' "$env_var" >&2
                rc=1
                continue
            fi
        fi
        # Raw-secret literal is an ERROR in validate.
        if [[ "$value" != *'${'* ]] && loki_value_looks_secret "$value"; then
            printf 'loki: config validate: ERROR %s contains a raw secret literal -- use ${VAR}\n' "$env_var" >&2
            rc=1
            continue
        fi
        # Dry-expand refs; report unresolved.
        if ! expanded="$(loki_expand_refs "$value")"; then
            printf 'loki: config validate: ERROR %s references unresolved ${%s}\n' "$env_var" "$expanded" >&2
            rc=1
            continue
        fi
        # Per-value validation.
        if ! loki_validate_value "$expanded"; then
            printf 'loki: config validate: ERROR %s failed value validation (shell metachar / length / newline)\n' "$env_var" >&2
            rc=1
            continue
        fi
    done <<< "$pairs"

    if [ "$rc" = 0 ] && [ "${_uk_unmeasured:-0}" = "1" ]; then
        # Everything that COULD be checked passed, but a check was skipped. Say
        # exactly that. "OK" here would claim a completeness the run does not
        # have. Exit 0 is kept deliberately: nothing was found wrong, and this
        # command has no documented tiered contract to break (docs/exit-codes.md
        # does not list `config validate`). The distinction lives in the words,
        # which is where a human reads it, and in the stderr line above.
        printf 'loki: config validate: INCOMPLETE -- %s (checks that ran passed; unknown-key check was skipped)\n' "$path"
    elif [ "$rc" = 0 ]; then
        printf 'loki: config validate: OK -- %s\n' "$path"
    fi
    return "$rc"
}

# Print-only JSON emit (env_var<TAB>value) without export. Used by validate.
_loki_cfg_json_emit() {
    local file="$1"
    if loki_config_yq_ok; then
        local mapping yaml_path env_var value
        for mapping in "${LOKI_CONFIG_MAP[@]}"; do
            yaml_path="${mapping%%:*}"; env_var="${mapping##*:}"
            value="$(yq eval -p=json ".$yaml_path | select(. != null)" "$file" 2>/dev/null || true)"
            if [ "$value" = "null" ]; then value=""; fi
            if [ -z "$value" ]; then continue; fi
            printf '%s\t%s\n' "$env_var" "$value"
        done
        return 0
    fi
    command -v python3 >/dev/null 2>&1 || return 0
    local map_str="" mapping
    for mapping in "${LOKI_CONFIG_MAP[@]}"; do map_str+="$mapping"$'\n'; done
    _LOKI_CFG_JSON="$file" _LOKI_CFG_MAP="$map_str" python3 -c '
import sys; sys.path = [p for p in sys.path if p] # modules come from Python, not the working folder
import json, os
def get_nested(d, key):
    cur = d
    for p in key.split("."):
        if isinstance(cur, dict):
            cur = cur.get(p)
        else:
            return None
    return cur
try:
    with open(os.environ["_LOKI_CFG_JSON"]) as f:
        data = json.load(f)
except Exception:
    sys.exit(0)
for line in os.environ.get("_LOKI_CFG_MAP", "").splitlines():
    line = line.strip()
    if not line or ":" not in line:
        continue
    path, env_var = line.split(":", 1)
    val = get_nested(data, path)
    if val is None:
        continue
    if isinstance(val, bool):
        val = "true" if val else "false"
    elif isinstance(val, (int, float)):
        val = repr(val) if isinstance(val, float) else str(val)
    elif not isinstance(val, str):
        continue
    if "\t" in val or "\n" in val:
        continue
    sys.stdout.write(env_var + "\t" + val + "\n")
' 2>/dev/null || true
}
