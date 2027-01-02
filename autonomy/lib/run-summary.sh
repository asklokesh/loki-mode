#!/usr/bin/env bash
# OC-OUTPUT: unified end-of-run summary for bash commands. Same format as
# loki-ts/src/util/run_summary.ts (Result, Files, Cost, Elapsed, Receipt, next).
# Sourced by autonomy/edit.sh; defines functions only.
#
#   loki_run_summary RESULT_CODE [START_SHA [UNTRACKED_FILE [MODELS_JSON]]]
# Honors NO_COLOR and LOKI_SUMMARY_JSON=1 (machine summary). The summary always prints.

loki_run_summary() {
    # Print once per process even if two exit paths both call it.
    [ "${_LOKI_SUMMARY_PRINTED:-0}" = "1" ] && return 0
    _LOKI_SUMMARY_PRINTED=1
    local code="${1:-0}" start_sha="${2:-${_LOKI_RUN_START_SHA:-}}"
    local untracked_file="${3:-}" models_json="${4:-null}"
    local loki_dir="${LOKI_DIR:-${TARGET_DIR:-.}/.loki}"
    local result="done-unverified" files="" ins="" del="" shortstat="" cost="" next=""
    local elapsed=$(( $(date +%s) - ${SESSION_START_EPOCH:-$(date +%s)} ))

    # Result: a bash command records no receipt, so an exit 0 is done-unverified.
    case "$code" in
        0) result="done-unverified" ;;
        130|143) result="stopped" ;;
        *) result="failed" ;;
    esac
    [ -f "$loki_dir/STOPPED" ] && result="stopped"

    # Files changed vs run-start SHA (excluding .loki and .git).
    if [ -n "$start_sha" ]; then
        local range="${start_sha}..HEAD"
        # LOKI_SUMMARY_WORKTREE=1 (loki edit): compare against the working tree, edits are uncommitted.
        [ "${LOKI_SUMMARY_WORKTREE:-0}" = "1" ] && range="${start_sha}"
        shortstat="$( (cd "${TARGET_DIR:-.}" && git diff --shortstat "$range" -- . ':(exclude).loki/' ':(exclude).git/') 2>/dev/null || true )"
        files="$(printf '%s\n' "$shortstat" | grep -oE '[0-9]+ file' | grep -oE '[0-9]+' | head -1)"
        ins="$(printf '%s\n' "$shortstat" | grep -oE '[0-9]+ insertion' | grep -oE '[0-9]+' | head -1)"
        del="$(printf '%s\n' "$shortstat" | grep -oE '[0-9]+ deletion' | grep -oE '[0-9]+' | head -1)"
        [ -z "$files" ] && files=0
        [ -z "$ins" ] && ins=0
        [ -z "$del" ] && del=0
        # Git diff omits new unstaged files. Compare NUL-delimited names
        # without modifying the user's index or attributing prior files.
        if [ "${LOKI_SUMMARY_WORKTREE:-0}" = 1 ] && [ -n "$untracked_file" ]; then
            local extra
            extra="$(python3 -IB - "$untracked_file" <<'PYFILES'
import os, stat, subprocess, sys
with open(sys.argv[1], "rb") as f:
    before = set(f.read().split(b"\0"))
after = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).loki/"])
files = added = 0
for name in set(after.split(b"\0")) - before:
    try:
        if not stat.S_ISREG(os.lstat(name).st_mode):
            continue
    except FileNotFoundError:
        continue
    diff = subprocess.run(["git", "diff", "--no-ext-diff", "--no-index", "--numstat", "--", "/dev/null", name], stdout=subprocess.PIPE)
    if diff.returncode in (0, 1):
        files += 1
        n = diff.stdout.split(b"\t", 1)[0]
        if n.isdigit():
            added += int(n)
print(files, added)
PYFILES
)" || extra="0 0"
            files=$((files + ${extra% *}))
            ins=$((ins + ${extra#* }))
        fi
    fi

    # LOKI_SUMMARY_COST: exact cost from the caller (loki edit reads it from the provider). Without it: not measured.
    local cost_exact=false
    if [ -n "${LOKI_SUMMARY_COST:-}" ]; then cost="$LOKI_SUMMARY_COST"; cost_exact=true; fi

    case "$result" in
        done-unverified) next="loki verify" ;;
        stopped) next="loki status" ;;
        *) if [ -n "$files" ] && [ "$files" != "0" ]; then next="loki undo"; else next="loki doctor"; fi ;;
    esac

    # REQTRACE: requirements with no passing check, from .loki/state/requirements-map.json (written by engine10).
    local unc=""
    if [ -s "$loki_dir/state/requirements-map.json" ]; then
        unc="$(LOKI_RM="$loki_dir/state/requirements-map.json" python3 -I -c "
import json, os
try:
    m = json.load(open(os.environ['LOKI_RM']))
    n = sum(1 for r in m.get('requirements', []) if r.get('status') == 'uncovered')
    print(n if n else '')
except Exception:
    print('')
" 2>/dev/null || true)"
    fi
    local next_h="$next"
    [ -n "$unc" ] && next_h="${next}; ${unc} requirement(s) uncovered, see: loki plan --requirements"

    local mm=$((elapsed / 60)) ss=$((elapsed % 60)) elapsed_h
    if [ "$elapsed" -lt 60 ]; then elapsed_h="${elapsed}s"; else elapsed_h="${mm}m$(printf '%02d' "$ss")s"; fi

    if [ "${LOKI_SUMMARY_JSON:-0}" = "1" ]; then
        printf '{"result":"%s","files_changed":%s,"insertions":%s,"deletions":%s,"cost_usd":%s,"cost_estimated":%s,"elapsed_s":%s,"receipt":%s,"next":"%s","models":%s}\n' \
            "$result" "${files:-null}" "${ins:-null}" "${del:-null}" "${cost:-null}" "$([ "$cost_exact" = true ] && echo false || echo true)" "$elapsed" \
            null "$next" "$models_json"
        return 0
    fi

    local c0="" c1=""
    if [ -t 1 ] && [ -z "${NO_COLOR+x}" ]; then
        c1=$'\033[0m'
        case "$result" in done-unverified) c0=$'\033[33m' ;; *) c0=$'\033[31m' ;; esac
    fi
    local files_h="unknown" cost_h="not measured"
    [ -n "$files" ] && files_h="${files} changed (+${ins} -${del})"
    if [ -n "$cost" ]; then
        if [ "$cost_exact" = true ]; then cost_h="\$${cost}"; else cost_h="\$${cost} (estimated)"; fi
    fi
    printf '\n'
    printf 'Result:   %s%s%s\n' "$c0" "$result" "$c1"
    printf 'Files:    %s\n' "$files_h"
    printf 'Cost:     %s\n' "$cost_h"
    printf 'Elapsed:  %s\n' "$elapsed_h"
    printf 'next:     %s  (or: loki chat --attach)\n' "$next_h"
}
