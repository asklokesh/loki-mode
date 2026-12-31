#!/usr/bin/env bash
# Move npm dist-tags latest and next to the highest version of loki-mode whose
# tarball the registry really serves, never below where a tag already is
# (FC-DIST-TAG-MOVED-BACKWARDS). npm has no compare-and-set, so a window of
# milliseconds between the last read and a write remains.
#
# The candidates are the published versions, current latest, current next and
# VERSION; the target is the highest of them that does not answer 404, so a
# lagging tag read can never pick a lower version and npm accepting a version
# before serving it never puts a tag on it. A tag already above the target (npm
# sets next at publish) is left there. Tags are re-read after every write; a tag
# the registry applied late (an overtaken write) is re-asserted until both tags
# settle or the tries run out. A VERSION that is not served yet, or a registry
# that does not say, is asked again until the tries run out, then exits non-zero.
#
# Usage: npm-dist-tags.sh <version>
# Env: LOKI_DISTTAG_PKG (default loki-mode; loki-mode-sdk for the SDK), LOKI_DISTTAG_TRIES (default 8), LOKI_DISTTAG_SLEEP seconds (default 15)
set -uo pipefail

VERSION="${1:-}"
[ -n "$VERSION" ] || { echo "usage: npm-dist-tags.sh <version>" >&2; exit 1; }
PKG="${LOKI_DISTTAG_PKG:-loki-mode}"
TRIES="${LOKI_DISTTAG_TRIES:-8}"
NAP="${LOKI_DISTTAG_SLEEP:-15}"

# Highest stable semver among the arguments (prereleases are ignored).
highest() {
    printf '%s\n' "$@" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1
}

# Both readers fail (non-zero) on a registry error or an empty answer, so a
# view outage can never look like "nothing is published".
published_versions() {
    local out
    out="$(npm view "$PKG" versions --json --prefer-online 2>/dev/null)" || return 1
    out="$(printf '%s\n' "$out" | tr ',' '\n' | tr -d '[]\" ' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$')" || return 1
    printf '%s\n' "$out"
}

tag_of() {
    local out
    out="$(npm view "$PKG" "dist-tags.$1" --prefer-online 2>/dev/null)" || return 1
    [ -n "$out" ] || return 1
    printf '%s\n' "$out"
}

# 0 the tarball is served, 1 it answers 404, 2 the registry did not say.
served() {
    local code
    code="$(curl -sS -I -o /dev/null -w '%{http_code}' --max-time 25 "https://registry.npmjs.org/$PKG/-/$PKG-$1.tgz" 2>/dev/null)" || return 2
    case "$code" in 200) return 0 ;; 404) return 1 ;; *) return 2 ;; esac
}

# True when version $1 is above version $2.
above() { [ "$1" != "$2" ] && [ "$(highest "$1" "$2")" = "$1" ]; }

settled() {
    local tag cur
    for tag in latest next; do
        cur="$(tag_of "$tag")" || return 1
        [ "$cur" = "$TARGET" ] || above "$cur" "$TARGET" || return 1
    done
}

refuse() {
    echo "::error::$1; refusing to move latest (fail closed). $VERSION stays published under next."
    exit 1
}

i=0
while [ "$i" -lt "$TRIES" ]; do
    i=$((i + 1))
    # Read everything first; any failed or empty read refuses before ANY write.
    LATEST_NOW="$(tag_of latest)" || refuse "cannot read dist-tags.latest"
    NEXT_NOW="$(tag_of next)" || refuse "cannot read dist-tags.next"
    ALL="$(published_versions)" || refuse "cannot read the published versions"
    TARGET=""
    # shellcheck disable=SC2086 # versions are plain tokens
    for v in $(printf '%s\n' "$VERSION" "$LATEST_NOW" "$NEXT_NOW" $ALL | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -Vru); do
        rc=0; served "$v" || rc=$?
        if [ "$rc" -eq 2 ]; then
            [ "$i" -lt "$TRIES" ] || refuse "cannot tell whether $PKG@$v is served"
            echo "cannot tell whether $PKG@$v is served; asking again"
            sleep "$NAP"
            continue 2
        fi
        [ "$rc" -ne 0 ] || { TARGET="$v"; break; }
        echo "$PKG@$v answers 404; no tag moves to it"
    done
    [ -n "$TARGET" ] || { echo "::error::cannot determine the highest served version"; exit 1; }
    for tag in latest next; do
        cur="$(tag_of "$tag")"
        if [ "$cur" = "$TARGET" ]; then continue; fi
        if [ -z "$cur" ]; then
            echo "$tag cannot be read; re-reading"
            sleep "$NAP"
            continue 2
        fi
        # Already above the target: never write below it.
        if above "$cur" "$TARGET"; then echo "$tag stays at $cur, above $TARGET"; continue; fi
        if [ "$TARGET" != "$VERSION" ]; then
            echo "SKIP: $VERSION is lower than $TARGET; re-asserting $tag=$TARGET (was '${cur}')"
        fi
        npm dist-tag add "$PKG@$TARGET" "$tag" || echo "dist-tag add $tag failed (try $i)"
    done
    # Re-read after the writes; settled only when neither tag is below the target.
    if settled; then
        # A late-applied lower write can land after this read, so confirm once more.
        sleep "$NAP"
        if settled; then
            if above "$VERSION" "$TARGET"; then
                echo "$PKG@$VERSION is not served yet; tags: latest=$(tag_of latest) next=$(tag_of next)"
                [ "$i" -lt "$TRIES" ] && continue
                exit 1
            fi
            echo "dist-tags settled: latest=$(tag_of latest) next=$(tag_of next) (run version $VERSION)"
            exit 0
        fi
        echo "dist-tags moved after the write; re-asserting"
    else
        sleep "$NAP"
    fi
done
echo "::error::dist-tags did not settle on the highest version after $TRIES tries"
exit 1
