#!/usr/bin/env bash
# Loki Mode crash-reporting bash helpers (Phase 0: local-only, zero egress).
#
# Sourceable for helpers only; it executes nothing on source. Whether anything is captured is decided by
# loki_collection_enabled in autonomy/telemetry.sh (usage reports and crash reports share one switch, off
# until the person turns it on); without that file nothing is captured.
#
# All capture is best-effort: it never blocks the parent and always returns 0.
# Phase 0 crash capture has zero network egress; local capture uses the same
# gate as telemetry.

# Double-source guard.
if [ -n "${_LOKI_CRASH_SH_SOURCED:-}" ]; then
    return 0 2>/dev/null || true
fi
_LOKI_CRASH_SH_SOURCED=1

# Self-locate so we do not depend on the caller's SCRIPT_DIR / _LOKI_SCRIPT_DIR.
_LOKI_CRASH_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_LOKI_CRASH_CAPTURE_PY="${_LOKI_CRASH_DIR}/lib/crash_capture.py"

# _loki_crash_python: resolve a python3 interpreter, or return 1 if absent.
_loki_crash_python() {
    if command -v python3 >/dev/null 2>&1; then
        printf 'python3'
        return 0
    fi
    return 1
}

# loki_crash_capture <error_class> <message> <stack> <rarv_phase> <exit_code>
# Best-effort local capture. Always returns 0. Never blocks the parent.
# Gated by the unified opt-out: if the user has opted out (LOKI_TELEMETRY=off /
# DO_NOT_TRACK=1 / loki telemetry off / config TELEMETRY_DISABLED=true), NO
# local crash file is written, matching the first-run disclosure and
# docs/PRIVACY.md promise that opt-out disables crash reporting.
loki_crash_capture() {
    loki_collection_enabled || return 0

    local error_class="${1:-UnknownError}"
    local message="${2:-}"
    local stack="${3:-}"
    local rarv_phase="${4:-}"
    local exit_code="${5:-}"

    local py
    py="$(_loki_crash_python)" || return 0
    [ -f "$_LOKI_CRASH_CAPTURE_PY" ] || return 0

    # Bound the stack so we never pass an oversized argv (E2BIG). The capture
    # script reads the stack from stdin. Keep the last 200 lines, 16 KB cap.
    local bounded_stack
    bounded_stack="$(printf '%s' "$stack" | tail -c 16384 2>/dev/null)"

    local args=(
        "$_LOKI_CRASH_CAPTURE_PY"
        --error-class "$error_class"
        --message "$message"
        --rarv-phase "$rarv_phase"
        --exit-code "$exit_code"
        --target-dir "${TARGET_DIR:-.}"
    )

    # Short timeout if available; stock macOS has no `timeout`, so run bare then.
    if command -v timeout >/dev/null 2>&1; then
        printf '%s' "$bounded_stack" | timeout 5 "$py" "${args[@]}" --stack - >/dev/null 2>&1 || true
    else
        printf '%s' "$bounded_stack" | "$py" "${args[@]}" --stack - >/dev/null 2>&1 || true
    fi

    return 0
}

# loki_crash_friction <friction_kind> <context>
# Conservative: caller decides when a real threshold is hit. Best-effort.
# Always returns 0. friction_kind is one of: retry_loop | rate_limit_loop |
# gate_failure. The context string is mapped into --message (the capture
# contract has no --context arg). Gated by the unified opt-out: if the user has
# opted out, NO local friction file is written either.
loki_crash_friction() {
    loki_collection_enabled || return 0

    local friction_kind="${1:-unknown}"
    local context="${2:-}"

    local py
    py="$(_loki_crash_python)" || return 0
    [ -f "$_LOKI_CRASH_CAPTURE_PY" ] || return 0

    local args=(
        "$_LOKI_CRASH_CAPTURE_PY"
        --error-class "Friction"
        --message "$context"
        --friction-kind "$friction_kind"
        --target-dir "${TARGET_DIR:-.}"
    )

    if command -v timeout >/dev/null 2>&1; then
        timeout 5 "$py" "${args[@]}" </dev/null >/dev/null 2>&1 || true
    else
        "$py" "${args[@]}" </dev/null >/dev/null 2>&1 || true
    fi

    return 0
}

