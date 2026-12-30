#!/usr/bin/env bash
# The Bun CLI source type-checks: `bunx tsc --noEmit` in loki-ts. dist-freshness proves the
# bundle matches the source; this proves the source itself is type-correct. Step 2 (#817): the
# control plane (packages/control-plane, its own tsconfig, which extends loki-ts's) type-checks
# with the same loki-ts tsc, so its server files are no longer outside every check.
# Needs `bun install --cwd loki-ts --frozen-lockfile` first (it also installs packages/control-plane,
# whose hono, drizzle-orm and yaml types step 2 reads).
#
# Planted defects used to prove this test can fail: in loki-ts/src/cli.ts add the line
# `const planted: number = "not a number";`; tsc must report it. The same line in
# packages/control-plane/src/server/app.ts; step 2 must report it. Reverted afterwards.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
tsc=(bunx tsc)
if _min_offline; then
    nm="$ROOT/loki-ts/node_modules"
    [ -x "$nm/.bin/tsc" ] && [ -d "$ROOT/packages/control-plane/node_modules" ] && [ -d "$ROOT/packages/github-app/node_modules" ] &&
        bun --no-install --no-env-file --config=/dev/null -e '
            const { readFileSync, realpathSync } = require("node:fs"), { join, sep } = require("node:path");
            const modules = realpathSync(process.argv[1]), pkg = realpathSync(join(modules, "typescript"));
            const meta = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
            if (meta.name !== "typescript" || meta.version !== "5.9.3" || !pkg.startsWith(modules + sep) ||
                realpathSync(join(modules, ".bin/tsc")) !== join(pkg, "bin/tsc")) process.exit(1);
        ' "$nm" || { echo "FAIL: offline typecheck requires staged Hub/App dependencies and the TypeScript 5.9.3 launcher" >&2; exit 2; }
    tsc=("$nm/.bin/tsc")
else
    [ -d "$ROOT/loki-ts/node_modules" ] || { echo "typecheck: run 'bun install --cwd loki-ts --frozen-lockfile' first" >&2; exit 2; }
    [ -d "$ROOT/packages/control-plane/node_modules" ] || { echo "typecheck: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }
fi

echo "TEST: loki-ts type check"

out="$(cd "$ROOT/loki-ts" && "${tsc[@]}" --noEmit 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "bunx tsc --noEmit is clean" || bad "tsc reported errors: $(head -5 <<< "$out" | tr '\n' ' ')"

echo "TEST: control-plane type check"
out="$(cd "$ROOT/loki-ts" && "${tsc[@]}" --noEmit -p ../packages/control-plane/tsconfig.json 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "control plane: tsc --noEmit -p packages/control-plane/tsconfig.json is clean" || bad "control plane tsc reported errors: $(grep -c 'error TS' <<< "$out") ($(grep 'error TS' <<< "$out" | head -5 | tr '\n' ' '))"

echo "TEST: github-app type check"
if ! _min_offline && [ ! -d "$ROOT/packages/github-app/node_modules" ]; then
    bun install --cwd "$ROOT/packages/github-app" --frozen-lockfile --ignore-scripts >/dev/null 2>&1
fi
out="$(cd "$ROOT/loki-ts" && "${tsc[@]}" --noEmit -p ../packages/github-app/tsconfig.json 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && ok "github app: tsc --noEmit -p packages/github-app/tsconfig.json is clean" || bad "github app tsc reported errors: $(grep -c 'error TS' <<< "$out") ($(grep 'error TS' <<< "$out" | head -5 | tr '\n' ' '))"

finish
