#!/usr/bin/env bash
# Provider Loader for loki-mode
# Sources the appropriate provider configuration based on LOKI_PROVIDER

PROVIDERS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# List of supported providers
SUPPORTED_PROVIDERS=("claude" "opencode")

# Providers that were supported once and are now refused with one migration line.
# Mirror of REMOVED_PROVIDERS / removedProviderMessage in
# loki-ts/src/runner/types.ts (tests/min/providers-supported.sh
# checks the two messages are byte-identical).
REMOVED_PROVIDERS=("cline" "aider")

# Agents the engine reaches through the Agent Client Protocol, in the sandbox image.
# They have no shell config here and are never auto-detected: a run uses one only
# when it is named. Mirror of PROTOCOL_PROVIDERS in loki-ts/src/runner/types.ts.
PROTOCOL_PROVIDERS=("codex" "gemini")

# Loki's own loop: any model behind an API, with no agent program. Mirror of LOOP_PROVIDER in
# loki-ts/src/runner/types.ts.
LOOP_PROVIDER="loki"

# Everything that runs only from the sandbox image, and only when it is named.
IMAGE_PROVIDERS=("${PROTOCOL_PROVIDERS[@]}" "$LOOP_PROVIDER")

# loki_is_image_provider NAME -- 0 when NAME is one of them.
loki_is_image_provider() {
    local p
    for p in "${IMAGE_PROVIDERS[@]}"; do
        [ "$p" = "${1:-}" ] && return 0
    done
    return 1
}

# loki_removed_provider_message NAME -- the one line a removed provider prints.
loki_removed_provider_message() {
    printf "loki: provider '%s' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), codex and gemini (in a container, through the Agent Client Protocol), and loki (Loki's own loop, any model behind an API, in a container). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER.\n" "$1"
}

# loki_removed_saved_provider_hint NAME -- the second line when NAME came from the
# project's saved choice (.loki/state/provider), which the flag and env advice cannot clear.
loki_removed_saved_provider_hint() {
    printf "loki: this project saved provider '%s' in .loki/state/provider; switch it with: loki provider set claude\n" "$1"
}

# loki_is_removed_provider NAME -- 0 when NAME is a removed provider.
loki_is_removed_provider() {
    local p
    for p in "${REMOVED_PROVIDERS[@]}"; do
        [ "$p" = "${1:-}" ] && return 0
    done
    return 1
}

# Default provider
DEFAULT_PROVIDER="claude"

# OTel variables handed to the provider child unchanged (P12-27, D99). Mirror of
# OTEL_PASSTHROUGH_VARS in loki-ts/src/providers/model_routes.ts.
LOKI_OTEL_PASSTHROUGH_VARS=(
    OTEL_EXPORTER_OTLP_ENDPOINT
    OTEL_EXPORTER_OTLP_HEADERS
    OTEL_RESOURCE_ATTRIBUTES
    OTEL_SERVICE_NAME
    CLAUDE_CODE_ENABLE_TELEMETRY
)

# Export each passthrough var that is SET, with its value untouched. Never
# invents a value: an unset var stays unset.
# The child inherits exported env anyway, so this is a documented guarantee
# for shell-local (non-exported) values rather than new behavior.
loki_otel_passthrough_export() {
    local v
    for v in "${LOKI_OTEL_PASSTHROUGH_VARS[@]}"; do
        if [[ -n "${!v+x}" ]]; then
            # shellcheck disable=SC2163
            export "$v"
        fi
    done
    return 0
}

# Validate provider name
validate_provider() {
    local provider="$1" p
    for p in "${SUPPORTED_PROVIDERS[@]}" "${IMAGE_PROVIDERS[@]}"; do
        if [[ "$p" == "$provider" ]]; then
            return 0
        fi
    done
    return 1
}

# loki_supported_providers_joined [SEP] -- every name validate_provider takes, joined by
# SEP (default ", "), independent of the caller's IFS.
loki_supported_providers_joined() {
    local sep="${1-, }" out="" p
    for p in "${SUPPORTED_PROVIDERS[@]}" "${IMAGE_PROVIDERS[@]}"; do out="${out:+$out$sep}$p"; done
    printf '%s' "$out"
}

# Load provider configuration
load_provider() {
    local provider="${1:-$DEFAULT_PROVIDER}"

    # SECURITY: Validate provider name before sourcing to prevent path traversal
    if ! validate_provider "$provider"; then
        echo "ERROR: Unknown provider: $provider" >&2
        echo "Supported providers: ${SUPPORTED_PROVIDERS[*]}" >&2
        return 1
    fi

    if loki_is_image_provider "$provider"; then
        echo "loki: $provider runs only through loki start, in a container (docs/coding-agents.md), and this command would call it directly. Nothing was run. Use --provider claude here." >&2
        return 1
    fi

    local config_file="$PROVIDERS_DIR/${provider}.sh"

    if [[ ! -f "$config_file" ]]; then
        echo "ERROR: Provider config not found: $config_file" >&2
        return 1
    fi

    # Before sourcing, validate syntax
    if ! bash -n "$config_file" 2>/dev/null; then
        echo "ERROR: Syntax error in provider config: $config_file" >&2
        return 1
    fi

    # Source the config file (cannot use subshell or variables will be lost)
    # shellcheck source=/dev/null
    if ! source "$config_file"; then
        echo "ERROR: Failed to source provider config: $config_file" >&2
        return 1
    fi

    # Validate required variables are set
    if ! validate_provider_config; then
        echo "ERROR: Provider config incomplete: $provider" >&2
        return 1
    fi

    # The catalog helpers (loki_effort_argv for LOKI_EFFORT) must live in this shell, not in a
    # command substitution, so source them here once.
    # shellcheck source=./models.sh
    type loki_effort_argv >/dev/null 2>&1 || source "$PROVIDERS_DIR/models.sh" 2>/dev/null || true

    loki_otel_passthrough_export
    return 0
}

# Validate that required provider variables are set
validate_provider_config() {
    local required_vars=(
        PROVIDER_NAME
        PROVIDER_DISPLAY_NAME
        PROVIDER_CLI
        PROVIDER_PROMPT_POSITIONAL
        PROVIDER_HAS_SUBAGENTS
        PROVIDER_HAS_PARALLEL
        PROVIDER_DEGRADED
    )

    # Variables that must be defined but can be empty string.
    #
    # PROVIDER_AUTONOMOUS_FLAG moved here in v8.2.0: not every CLI needs a flag
    # to run non-interactively, so requiring a non-empty value could reject a
    # valid provider as "incomplete". The variable must still be DEFINED -- an
    # author who forgets it entirely is still caught -- but an intentional empty
    # value is legal.
    #
    # The original justification cited `opencode run <prompt>` as already
    # autonomous. That was WRONG and cost opencode users every run: `opencode run
    # --help` (1.18.9) shows `--auto ... [default: false]`, so without it the run
    # blocks on a permission prompt. opencode now declares "--auto". Keep this
    # list for a provider that genuinely needs no flag, but VERIFY against the
    # real CLI's --help before adding one -- an empty value here is a silent hang,
    # not a validation error.
    local allow_empty_vars=(
        PROVIDER_PROMPT_FLAG
        PROVIDER_AUTONOMOUS_FLAG
    )

    for var in "${required_vars[@]}"; do
        if [[ -z "${!var+x}" ]]; then
            echo "ERROR: Provider config missing required variable: $var" >&2
            return 1
        fi
        # Also check for empty string (must have meaningful value)
        if [[ -z "${!var}" ]]; then
            echo "ERROR: Provider config variable is empty: $var" >&2
            return 1
        fi
    done

    for var in "${allow_empty_vars[@]}"; do
        if [[ -z "${!var+x}" ]]; then
            echo "ERROR: Provider config missing required variable: $var (can be empty string for positional prompts)" >&2
            return 1
        fi
    done

    return 0
}

# Check if provider CLI is installed
check_provider_installed() {
    local provider="${1:-$PROVIDER_NAME}"

    # Source provider to get provider_detect function
    local config_file="$PROVIDERS_DIR/${provider}.sh"
    if [[ -f "$config_file" ]]; then
        ( source "$config_file" && provider_detect )
    else
        return 1
    fi
}

# Get list of installed providers
get_installed_providers() {
    local installed=()
    for p in "${SUPPORTED_PROVIDERS[@]}"; do
        if check_provider_installed "$p"; then
            installed+=("$p")
        fi
    done
    echo "${installed[@]}"
}

# Print provider info
print_provider_info() {
    echo "Provider: $PROVIDER_DISPLAY_NAME ($PROVIDER_NAME)"
    echo "CLI: $PROVIDER_CLI"
    echo "Degraded Mode: $PROVIDER_DEGRADED"
    if [[ "$PROVIDER_DEGRADED" == "true" ]]; then
        echo "Limitations:"
        for reason in "${PROVIDER_DEGRADED_REASONS[@]}"; do
            echo "  - $reason"
        done
    fi
    echo "Capabilities:"
    echo "  - Subagents: $PROVIDER_HAS_SUBAGENTS"
    echo "  - Parallel: $PROVIDER_HAS_PARALLEL"
    echo "  - Task Tool: $PROVIDER_HAS_TASK_TOOL"
    echo "  - MCP: $PROVIDER_HAS_MCP"
    echo "  - Max Parallel: $PROVIDER_MAX_PARALLEL"
    echo "Context Window: $PROVIDER_CONTEXT_WINDOW tokens"
}

# Print capability comparison matrix
print_capability_matrix() {
    echo "Provider Capability Matrix"
    echo "=========================="
    printf "%-15s %-10s %-10s %-10s %-10s %-10s\n" \
        "Provider" "Subagents" "Parallel" "Task Tool" "MCP" "Degraded"
    echo "--------------------------------------------------------------"

    for p in "${SUPPORTED_PROVIDERS[@]}"; do
        local config_file="$PROVIDERS_DIR/${p}.sh"
        if [[ -f "$config_file" ]]; then
            (
                source "$config_file"
                printf "%-15s %-10s %-10s %-10s %-10s %-10s\n" \
                    "$PROVIDER_NAME" \
                    "$PROVIDER_HAS_SUBAGENTS" \
                    "$PROVIDER_HAS_PARALLEL" \
                    "$PROVIDER_HAS_TASK_TOOL" \
                    "$PROVIDER_HAS_MCP" \
                    "$PROVIDER_DEGRADED"
            )
        fi
    done
}

# Auto-detect best available provider
# Priority: SUPPORTED_PROVIDERS order, Claude (Tier 1, full) > opencode (model-agnostic)
auto_detect_provider() {
    local p
    for p in "${SUPPORTED_PROVIDERS[@]}"; do
        if check_provider_installed "$p"; then
            echo "$p"
            return 0
        fi
    done
    echo ""
    return 1
}

# loki_claude_sidecall_allowed [provider] -- 0 when an engine side-call (PRD
# enrichment, done recognition, council voters, USAGE.md refresh, quickstart
# intent) may prompt the claude CLI. Only the provider the operator chose sees
# prompts (V10 P5): allowed when that provider is claude, or on the explicit
# opt-in LOKI_ALLOW_CLAUDE_SIDECALLS=1 (exact value), which
# `loki doctor --airgap` reports as required egress to Anthropic.
loki_claude_sidecall_allowed() {
    [ "${1:-${LOKI_PROVIDER:-claude}}" = "claude" ] || [ "${LOKI_ALLOW_CLAUDE_SIDECALLS:-}" = "1" ]
}
