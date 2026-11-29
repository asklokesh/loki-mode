#!/usr/bin/env bash
# Usage: loki-proof.sh <empty dir>   (run from the repository root)
set -u
WORK="${1:?empty directory required}"
. "${LOKI_SCRATCH:?}/loki-check.sh"
REPO="$(pwd)"
mkdir -p "$WORK"
trap 'loki_services_stop' EXIT

# ---- setup: plain Node library + CLI, no services or migrations needed ----
command -v node >/dev/null || { echo "node missing"; exit 1; }

js_check() { node --input-type=module -e "$1" "$REPO/src/stats.js"; }

loki_cmd 1 "median returns middle of odd arrays and average of two middles for even arrays (numeric sort)" js_check '
import assert from "node:assert/strict";
const { median } = await import(process.argv[1]);
assert.equal(median([3,1,2]), 2);
assert.equal(median([5]), 5);
assert.equal(median([4,1,3,2]), 2.5);
assert.equal(median([10,9,1]), 9);
assert.equal(median([1,2]), 1.5);
assert.equal(median([-5,-1,-3]), -3);
assert.equal(median([7,7,7,7]), 7);
'
loki_cmd 1 "median does not change the callers array" js_check '
import assert from "node:assert/strict";
const { median } = await import(process.argv[1]);
const a=[9,2,7,4,1], b=[3,1,2,4];
median(a); median(b);
assert.deepEqual(a,[9,2,7,4,1]);
assert.deepEqual(b,[3,1,2,4]);
assert.equal(median(Object.freeze([3,1,2])),2);
'
loki_cmd 2 "median of [] and of non-array arguments throws TypeError" js_check '
import assert from "node:assert/strict";
const { median } = await import(process.argv[1]);
for (const bad of [[], "abc", "", null, undefined, 5, {}, {length:3}]) {
  assert.throws(() => median(bad), TypeError);
}
assert.throws(() => median(), TypeError);
'

cli_out() { local out; out="$(node src/cli.js "${@:2}")" || return 1; [ "$out" = "$1" ]; }
loki_cmd 3 "node src/cli.js median 3 1 2 prints 2 and exits 0" cli_out 2 median 3 1 2
loki_cmd 3 "node src/cli.js median 4 1 3 2 prints 2.5 and exits 0" cli_out 2.5 median 4 1 3 2

run_tests() { npm test >"$WORK/npm-test.log" 2>&1; local rc=$?; tail -n 8 "$WORK/npm-test.log"; return $rc; }
loki_cmd 4 "npm test passes" run_tests

tests_cover() { [ "$(grep -Ec 'test\(.*median' "$REPO/test/stats.test.js")" -ge 2 ]; }
loki_cmd 4 "test file contains median tests" tests_cover

# mutation: with a broken median the repository's tests must fail
mutant_fails() {
  local m="$WORK/mut"; rm -rf "$m"; mkdir -p "$m"
  cp -R "$REPO/src" "$REPO/test" "$REPO/package.json" "$m/" || return 1
  node -e '
const fs=require("fs");const p=process.argv[1];let s=fs.readFileSync(p,"utf8");
s=s.replace(/export function median\(xs\) \{[\s\S]*?\n\}/,"export function median(xs) { if (!Array.isArray(xs)) throw new TypeError(\"x\"); return xs[0]; }");
fs.writeFileSync(p,s);' "$m/src/stats.js" || return 1
  grep -q 'return xs\[0\]' "$m/src/stats.js" || return 1
  if (cd "$m" && npm test >"$WORK/mut.log" 2>&1); then echo "tests still pass with broken median"; return 1; fi
  echo "tests fail on a broken median, as they should"
}
loki_cmd 4 "median tests fail when median is broken (tests are real)" mutant_fails
exit 0
