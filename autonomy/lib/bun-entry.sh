#!/usr/bin/env bash
# Finds the bun and the TypeScript entry a shell or Python command of Loki runs. New file: the resolver was inside autonomy/loki, where a script
# started by itself (grill, a provider file, a Python helper, anything behind `timeout`) could not reach it.
#
#   bash autonomy/lib/bun-entry.sh <command> [arguments]     runs that command of the TypeScript CLI in place of this shell
#   . autonomy/lib/bun-entry.sh; loki_bun_entry              sets _LOKI_BUN_BIN and _LOKI_BUN_CLI, or says why not and what to do in
#                                                            _LOKI_DELEGATE_WHY and _LOKI_DELEGATE_FIX and returns 1
#
# Every text Loki's shell and Python commands send to a model goes through `internal model-call` here, which masks it (#741).

loki_bun_entry() {
    local root c found=0
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
    _LOKI_BUN_BIN=""
    _LOKI_BUN_CLI=""
    _LOKI_DELEGATE_WHY=""
    _LOKI_DELEGATE_FIX=""

    # npm puts the bundled bun under the package (a global install) or beside it (a project folder and npx hoist it).
    local beside="$root/node_modules"
    case "$root" in */node_modules/loki-mode) beside="${root%/*}" ;; esac
    for c in "$root"/node_modules/@oven/bun-*/bin/bun \
             "$root"/node_modules/@oven/bun-*/bin/bun.exe \
             "$root/node_modules/bun/bin/bun.exe" \
             "$beside"/@oven/bun-*/bin/bun \
             "$beside"/@oven/bun-*/bin/bun.exe \
             "$beside/bun/bin/bun.exe" \
             "$(command -v bun 2>/dev/null || true)"; do # last: the bundled one is the version Loki is tested on
        [ -n "$c" ] && [ -x "$c" ] || continue
        found=1
        if "$c" --version >/dev/null 2>&1; then
            _LOKI_BUN_BIN="$c"
            break
        fi
    done
    if [ -z "$_LOKI_BUN_BIN" ]; then
        if [ "$found" = "1" ]; then
            _LOKI_DELEGATE_WHY="bun failed to start (found but 'bun --version' exited non-zero)"
            _LOKI_DELEGATE_FIX="Reinstall bun: curl -fsSL https://bun.sh/install | bash"
        else
            _LOKI_DELEGATE_WHY="bun missing (not on PATH and no @oven/bun-* package under ${root})"
            _LOKI_DELEGATE_FIX="Install bun: curl -fsSL https://bun.sh/install | bash (or npm install -g bun)"
        fi
        return 1
    fi

    if [ -n "${LOKI_TS_ENTRY:-}" ]; then
        if [ ! -f "$LOKI_TS_ENTRY" ]; then
            _LOKI_DELEGATE_WHY="LOKI_TS_ENTRY invalid (${LOKI_TS_ENTRY} does not exist)"
            _LOKI_DELEGATE_FIX="Unset LOKI_TS_ENTRY or point it at a built loki.js"
            return 1
        fi
        _LOKI_BUN_CLI="$LOKI_TS_ENTRY"
    elif [ -f "$root/loki-ts/dist/loki.js" ]; then
        _LOKI_BUN_CLI="$root/loki-ts/dist/loki.js"
        # Dev checkout: a gitignored dist older than src is stale (same rule as bin/loki).
        if [ -f "$root/loki-ts/src/cli.ts" ] && [ -n "$(find "$root/loki-ts/src" -type f -newer "$_LOKI_BUN_CLI" -print -quit 2>/dev/null)" ]; then
            _LOKI_BUN_CLI="$root/loki-ts/src/cli.ts"
        fi
    elif [ -f "$root/loki-ts/src/cli.ts" ]; then
        _LOKI_BUN_CLI="$root/loki-ts/src/cli.ts"
    else
        _LOKI_DELEGATE_WHY="dist missing (no loki-ts/dist/loki.js or loki-ts/src/cli.ts under ${root})"
        _LOKI_DELEGATE_FIX="Reinstall loki-mode (npm install -g loki-mode) or run: cd loki-ts && bun run build"
        return 1
    fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    if loki_bun_entry; then
        exec "$_LOKI_BUN_BIN" --no-env-file --config=/dev/null "$_LOKI_BUN_CLI" "$@"
    fi
    echo "loki: nothing was run: ${_LOKI_DELEGATE_WHY}. ${_LOKI_DELEGATE_FIX}" >&2
    exit 127
fi
