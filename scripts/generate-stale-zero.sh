#!/usr/bin/env bash
# generate-stale-zero.sh - regenerate hand-maintained facts from their source of truth
# (STALE-ZERO SZ-01). Called by scripts/release.sh on every bump; safe to run any time.
#
# Sources: VERSION, loki-ts/src/cli/registry.ts, providers/conformance/*.json.
# Targets:
#   loki-ts/data/skill-guide.md  block  generated:commands
#   docs/coding-agents.md        block  generated:adapters (scripts/adapter_list.py, from providers/conformance/)
#   README.md                    block  generated:install (scripts/adapter_list.py, when the markers are there)
#   deploy/helm/*/Chart.yaml     appVersion
#   wiki/*.md                    'still ships in X.Y.Z' version stamp
#   docs/CLI-REFERENCE.md        whole file
#   docs/environment-variables.md supported settings and the count read by the shipped code
#   docs/CLI-INVENTORY.md       whole file (existing registry generator)
# Block markers: <!-- generated:NAME --> ... <!-- /generated --> (or <!-- /generated:NAME -->)
#
# Usage: scripts/generate-stale-zero.sh [--check|--outputs]
#   --check:   exit 1 if anything would change
#   --outputs: print the pathspecs this script may write, one per line (release.sh stages
#              exactly the files under them that a run changed), then exit
# shellcheck disable=SC2016
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
CHECK=0
# Single source for everything this script may write; --check and release.sh both read it.
OUTPUT_PATHSPEC="loki-ts/data/skill-guide.md docs/coding-agents.md README.md wiki helm deploy/helm docs/CLI-REFERENCE.md docs/CLI-INVENTORY.md docs/exit-codes.md docs/environment-variables.md"
if [ "${1:-}" = "--outputs" ]; then
    printf '%s\n' $OUTPUT_PATHSPEC
    exit 0
fi
[ "${1:-}" = "--check" ] && CHECK=1

command -v bun >/dev/null 2>&1 || { echo "generate-stale-zero: bun is required" >&2; exit 1; }
VERSION="$(tr -d '\n' <"$ROOT_DIR/VERSION")"
case "$VERSION" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "generate-stale-zero: bad VERSION '$VERSION'" >&2; exit 1 ;;
esac

WORK="$(mktemp -d "${TMPDIR:-/tmp}/loki-run.XXXXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT

# replace_block FILE NAME CONTENT_FILE: swap the text between the NAME markers.
replace_block() {
    python3 - "$1" "$2" "$3" <<'PY'
import re, sys
path, name, content_path = sys.argv[1:4]
text = open(path, encoding="utf-8").read()
body = open(content_path, encoding="utf-8").read().rstrip("\n")
pat = re.compile(r"(<!-- generated:%s -->\n).*?(\n<!-- /generated(?::%s)? -->)" % (re.escape(name), re.escape(name)), re.S)
if not pat.search(text):
    sys.exit("missing markers generated:%s in %s" % (name, path))
new = pat.sub(lambda m: m.group(1) + body + m.group(2), text, count=1)
if new != text:
    open(path, "w", encoding="utf-8").write(new)
PY
}

cd "$ROOT_DIR"

bun loki-ts/scripts/gen-command-lists.ts inline >"$WORK/inline.md"
replace_block loki-ts/data/skill-guide.md commands "$WORK/inline.md"
for block in run-exits pr-exits verify-exits; do
    bun loki-ts/scripts/gen-command-lists.ts "$block" >"$WORK/$block.md"
    replace_block docs/exit-codes.md "$block" "$WORK/$block.md"
done

python3 scripts/adapter_list.py readme >"$WORK/adapters.md"
replace_block docs/coding-agents.md adapters "$WORK/adapters.md"

if grep -qF '<!-- generated:install -->' README.md; then
    python3 scripts/adapter_list.py install >"$WORK/install.md"
    replace_block README.md install "$WORK/install.md"
else
    echo "generate-stale-zero: README.md has no generated:install block; left as it is" >&2
fi

for chart in deploy/helm/*/Chart.yaml; do
    [ -f "$chart" ] || continue
    sed -E "s/^appVersion: \"[0-9]+\.[0-9]+\.[0-9]+\"/appVersion: \"${VERSION}\"/" "$chart" >"$WORK/chart.yaml"
    cmp -s "$WORK/chart.yaml" "$chart" || cat "$WORK/chart.yaml" >"$chart"
done

for page in wiki/*.md; do
    sed -E "s/(still ships in )[0-9]+\.[0-9]+\.[0-9]+/\1${VERSION}/" "$page" >"$WORK/wiki-page.md"
    cmp -s "$WORK/wiki-page.md" "$page" || cat "$WORK/wiki-page.md" >"$page"
done

{
    printf '# CLI reference\n\n'
    printf 'Generated from `loki-ts/src/cli/registry.ts` by `scripts/generate-stale-zero.sh` for v%s. Do not edit by hand.\n' "$VERSION"
    printf 'Hidden and legacy-only commands are omitted; see `docs/CLI-INVENTORY.md` for the full inventory.\n\n'
    bun loki-ts/scripts/gen-command-lists.ts table
} >"$WORK/cli-ref.md"
cmp -s "$WORK/cli-ref.md" docs/CLI-REFERENCE.md 2>/dev/null || cat "$WORK/cli-ref.md" >docs/CLI-REFERENCE.md

bun loki-ts/scripts/gen-cli-modern-doc.ts
bun loki-ts/scripts/gen-command-lists.ts settings >"$WORK/settings.md"
cmp -s "$WORK/settings.md" docs/environment-variables.md 2>/dev/null || cat "$WORK/settings.md" >docs/environment-variables.md

if [ "$CHECK" = 1 ] && [ -n "$(git status --porcelain -- $OUTPUT_PATHSPEC)" ]; then
    echo "generate-stale-zero: generated facts are stale (run scripts/generate-stale-zero.sh)" >&2
    exit 1
fi
echo "generate-stale-zero: ok (v${VERSION})"
