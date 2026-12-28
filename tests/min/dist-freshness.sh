#!/usr/bin/env bash
# loki-ts/dist is built, never committed. In a temp copy of the tree the build must yield loki.js, every chunk it names with a
# map, VERSION inside, the same bytes twice, and nothing under loki-ts/dist tracked. pack-contents.sh covers the tarball.
# Needs `bun install --cwd loki-ts --frozen-lockfile` and the pinned Bun (bun-version in .github/workflows/release.yml).
# Planted defects that must fail it: a syntax error in cli.ts; `git add -f loki-ts/dist/loki.js`; no debug id for one chunk (second build differs).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need tar
cd "$ROOT" || exit 2

echo "TEST: dist build"

[ -d loki-ts/node_modules ] || { echo "dist-freshness: run 'bun install --cwd loki-ts --frozen-lockfile' first" >&2; exit 2; }

B="$T/tree"
mkdir -p "$B"
tar -cf - --exclude=.git --exclude=node_modules --exclude=./loki-ts/dist \
    --exclude=./docs --exclude=./benchmarks --exclude=./tests --exclude=./wiki . | tar -xf - -C "$B"
ln -s "$ROOT/loki-ts/node_modules" "$B/loki-ts/node_modules"
if [ -d "$ROOT/packages/control-plane/node_modules" ]; then
    ln -s "$ROOT/packages/control-plane/node_modules" "$B/packages/control-plane/node_modules"
fi

(cd "$B/loki-ts" && bun run scripts/build.ts) > "$T/build.out" 2>&1 \
    && ok "loki-ts builds from source" || { bad "loki-ts build failed: $(tail -5 "$T/build.out")"; finish; exit $?; }

want="$(tr -d '\n' < VERSION)"
D="$B/loki-ts/dist"
missing="$(for n in loki.js $(grep -ohE 'loki-[0-9a-f]{16}\.js' "$D"/*.js | sort -u); do [ -s "$D/$n" ] && [ -s "$D/$n.map" ] || echo "$n"; done)"
[ -z "$missing" ] && ok "fresh build wrote loki.js, every chunk named and their maps" || bad "fresh build lacks: $missing"
# A dependency can contain the same version string. Ask the actual bundle
# with an unrelated version file so a runtime fallback cannot pass either.
printf '%s\n' '0.0.0-dist-check' >"$B/VERSION" || exit 2
if reported="$(cd "$B" && LOKI_NO_UPDATE_CHECK=1 bun --no-install --no-env-file --config=/dev/null "$D/loki.js" version)" &&
   [ -n "$want" ] && [ "$reported" = "Loki Mode v$want" ]; then
    ok "fresh dist embeds VERSION $want"
else
    bad "fresh dist does not report its built VERSION $want"
fi
cp "$ROOT/VERSION" "$B/VERSION" || exit 2
[ "$(grep -c '^// parts ' "$D/loki.js")" = 1 ] && ok "loki.js carries the hash of its chunks" || bad "loki.js has no single '// parts' line"
cp -R "$D" "$T/first"
(cd "$B/loki-ts" && bun run scripts/build.ts) > "$T/build.out" 2>&1 && diff -r "$T/first" "$D" > /dev/null \
    && ok "a second build gives the same files and bytes" || bad "a second build of one tree differs"

tracked="$(git ls-files loki-ts/dist 2>/dev/null)"
[ -z "$tracked" ] && ok "no file under loki-ts/dist is tracked" \
    || bad "loki-ts/dist is built at publish time and must not be committed; run: git rm -r --cached loki-ts/dist ($(printf '%s' "$tracked" | tr '\n' ' '))"

finish
