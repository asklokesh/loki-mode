#!/usr/bin/env bash
#
# release.sh - Automated release script for Loki Mode
#
# Usage:
#   ./scripts/release.sh patch|minor|major [--dry-run]
#   ./scripts/release.sh patch|minor|major --bump-only
#   ./scripts/release.sh [patch|minor|major] --ship --notes FILE
#
# --ship: the release recipe as one command. Runs
# the same release gate, then preflights (notes header is '## v<new>',
# the first '## v' CHANGELOG header is '## v<current>', origin/main is an ancestor of HEAD),
# bumps, inserts the notes as the new CHANGELOG section, rebuilds dist,
# stages by name (refusing CONTROL.md, usage-readings.tsv, bun.lock, out2.txt
# and .claude/providers.ts), commits as asklokesh, re-checks ancestry, runs
# gitleaks on origin/main..HEAD, waits up to 300s for the publishing part
# (job publishing-done) of an in-flight Release run, pushes with LOKI_RELEASE_MANAGER=1 and verifies HEAD == origin/main.
# Prints a [TIME] line per phase. Every refusal exits 4 before the push.
#
# This script:
#   1. Bumps version in every file CLAUDE.md's "Release Workflow" section 1
#      lists (see FILES_TO_BUMP below), except the ones documented as
#      intentionally left to the maintainer.
#   2. Updates CHANGELOG.md from conventional commits
#   3. Commits and pushes (triggers GitHub Actions release workflow)
#
# --bump-only: bumps
# every version file and proves loki-ts builds with it, then exits. No prompt, no git add,
# no commit, no push -- run this instead of hand-editing
# VERSION, then commits the result itself.
#
# RELEASE GATE: --ship runs the fast local checks (syntax, typecheck, version-consistency,
# release-notes) and refuses on a failure. What to run by hand before a ship, and the
# full tests (bash scripts/local-ci.sh) that run beside the next one, are in
# docs/dev/release-checklist.md. GitHub runs no test workflow, and publishing never
# waits on a test job.
#
# Files intentionally NOT bumped by this script (left to the maintainer):
#   - vscode-extension/package.json: CLAUDE.md marks this DEPRECATED since
#     v7.2.0 ("Bump only if vendoring; otherwise skip"). The extension is no
#     longer published, so this script never touches it.
#   - CHANGELOG.md: handled separately by update-changelog.sh (step 2 below),
#     which writes a new dated entry rather than a simple string replace.
#   - README.md / docs/INSTALLATION.md Docker tags / docker-compose.yml:
#     CLAUDE.md calls these out for MAJOR/MINOR bumps only, and today they
#     reference `:latest` or carry no pinned version string to replace.
#     Nothing for a version-bump regex to match.
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

log_info() { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }
log_step() { echo -e "${CYAN}[STEP]${NC} $*"; }

DRY_RUN="false"
BUMP_ONLY="false"
CHECK_CLEAN="false"
CHECK_CI="false"
CHECK_CAL="false"
IS_NEWEST=""
CHECK_FV="false"
CHECK_EV="false"
FV_WAIVED="" # --without-false-verified-set REASON
EV_VERBOSE="false"
REQUIRE_EVIDENCE=""
REQUIRE_EVIDENCE_SET="false"
TRUTH_NOTES=""
SHIP="false"
SHIP_NOTES=""
BUMP_TYPE=""

# Parse arguments. Sets the globals DRY_RUN and BUMP_TYPE directly instead of
# echoing a return value, because a caller that wraps this in $(...) runs it
# in a subshell and any global it sets (DRY_RUN, an early `exit 0` for --help)
# is lost when the subshell exits.
parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            patch|minor|major)
                BUMP_TYPE="$1"
                ;;
            --dry-run)
                DRY_RUN="true"
                ;;
            --bump-only)
                BUMP_ONLY="true"
                ;;
            --check-clean)
                CHECK_CLEAN="true"
                ;;
            --check-ci)
                CHECK_CI="true"
                ;;
            --check-calibration)
                CHECK_CAL="true"
                ;;
            --is-newest)
                # Exit 2, not 1: to the caller 1 means "a newer one exists".
                if [[ $# -lt 2 || -z "$2" ]]; then
                    echo "--is-newest needs a VERSION" >&2
                    exit 2
                fi
                IS_NEWEST="$2"
                shift
                ;;
            --check-false-verified)
                CHECK_FV="true"
                ;;
            --check-evidence)
                CHECK_EV="true"
                ;;
            --verbose)
                EV_VERBOSE="true"
                ;;
            --require-evidence)
                if [[ $# -lt 2 ]]; then
                    log_error "--require-evidence needs a LIST (comma list of: suite, score, real-run, prediction)"
                    exit 1
                fi
                REQUIRE_EVIDENCE="$2"
                REQUIRE_EVIDENCE_SET="true"
                shift
                ;;
            --without-false-verified-set)
                if [[ $# -lt 2 || -z "${2//[[:space:]]/}" || "$2" == --* ]]; then
                    log_error "--without-false-verified-set needs a REASON (it is kept in the evidence record of the release)"
                    exit 1
                fi
                FV_WAIVED="${2//$'\n'/ }"
                shift
                ;;
            --truth-notes)
                if [[ $# -lt 2 ]]; then
                    log_error "--truth-notes needs a FILE"
                    exit 1
                fi
                TRUTH_NOTES="$2"
                shift
                ;;
            --ship)
                SHIP="true"
                ;;
            --notes)
                if [[ $# -lt 2 ]]; then
                    log_error "--notes needs a FILE"
                    exit 1
                fi
                SHIP_NOTES="$2"
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                log_error "Unknown argument: $1"
                usage
                exit 1
                ;;
        esac
        shift
    done

    if [ -n "$FV_WAIVED" ] && [ "$SHIP" != "true" ]; then
        log_error "--without-false-verified-set is only valid with --ship"
        exit 1
    fi
    if [ "$SHIP" = "true" ]; then
        [ -n "$BUMP_TYPE" ] || BUMP_TYPE="patch"
        if [ "$DRY_RUN" = "true" ] || [ "$BUMP_ONLY" = "true" ]; then
            log_error "--ship cannot be combined with --dry-run or --bump-only"
            exit 1
        fi
        if [ -z "$SHIP_NOTES" ] || [ ! -s "$SHIP_NOTES" ]; then
            log_error "--ship needs --notes FILE (an existing, non-empty file)"
            exit 1
        fi
        SHIP_NOTES="$(cd "$(dirname -- "$SHIP_NOTES")" && pwd)/$(basename -- "$SHIP_NOTES")"
    elif [ "$CHECK_EV" = "true" ]; then
        if [ -z "$SHIP_NOTES" ] || [ ! -f "$SHIP_NOTES" ]; then
            log_error "--check-evidence needs --notes FILE (an existing file)"
            exit 1
        fi
        SHIP_NOTES="$(cd "$(dirname -- "$SHIP_NOTES")" && pwd)/$(basename -- "$SHIP_NOTES")"
    elif [ -n "$SHIP_NOTES" ]; then
        log_error "--notes is only valid with --ship or --check-evidence"
        exit 1
    fi

    if [[ -z "$BUMP_TYPE" && "$CHECK_CLEAN" != "true" && "$CHECK_CI" != "true" && "$CHECK_CAL" != "true" && "$CHECK_FV" != "true" && "$CHECK_EV" != "true" && -z "$TRUTH_NOTES" && -z "$IS_NEWEST" ]]; then
        log_error "Bump type required: patch, minor, or major"
        usage
        exit 1
    fi
}

usage() {
    cat << EOF
Usage: $(basename "$0") <patch|minor|major> [--dry-run]

Arguments:
  patch    Bump patch version (x.y.Z)
  minor    Bump minor version (x.Y.0)
  major    Bump major version (X.0.0)

Options:
  --dry-run    Show what would be done without making changes
  --bump-only  Bump version files and prove the loki-ts build embeds it, then exit. No commit, no push.
  --check-ci     With LOKI_RELEASE_CI_WORKFLOWS set (comma list of workflow names), exit 0
                 only when the latest completed run of each on HEAD, or on its parent when
                 HEAD has none, succeeded; exit 6 (SHIP_CI_NOT_GREEN) otherwise. Unset or
                 empty (the default): no CI run is required, exit 0. --ship runs the same check.
  --check-calibration
               Exit 0 when the release changes no label file, or a calibration result
               was committed since the last tag and is no worse than the previous one;
               exit 4 (SHIP_NO_CALIBRATION, SHIP_CALIBRATION_*) otherwise. --ship runs it.
  --check-false-verified
               Run tests/min/false-verified.sh (known-wrong changes through verify and seal on the
               stub, no model, no cost) and exit 4 (SHIP_FALSE_VERIFIED) unless it passes.
               Prints the known gaps either way and records the result (commit, time, sentence,
               gaps) under ~/.loki-dev/release-evidence/false-verified/. Every --ship runs it.
  --without-false-verified-set "REASON"
               With --ship: do not run that set. The record on this machine says so with the
               REASON; the notes never do. Nothing else leaves it out, --require-evidence none
               included.
  --check-evidence --notes FILE
               Run the required evidence checks, then print FILE with an '### Evidence' section
               (--ship keeps it on this machine, never in the notes): for this candidate, a full local suite pass, a false VERIFIED set
               result, a blind score and real runs, each "yes, on <commit> at <time>" or "not run on this
               candidate". With --verbose, where each was read on this machine goes to stderr.
  --require-evidence LIST
               Comma list of evidence kinds --ship (and --check-evidence) must have, else exit 4
               (SHIP_EVIDENCE_MISSING): suite, score (with its set name), real-run (at
               least 5 rows for the version being shipped), prediction (benchmarks/sets/PREDICTIONS.json
               committed with every bar a count). Default: the list in ~/.loki-dev/release-require-evidence;
               absent or empty, the gate rows are required: suite, score, real-run, prediction. Every missing
               row is named in one refusal. --check-evidence is the dry run of this gate. 'none' only reports:
               the release goes out and its record under ~/.loki-dev/release-evidence/shipped/ names every
               row that was not run on it.
  --truth-notes FILE
               Print FILE with the '### Truth meter' section (the blind
               score measured on identical runtime files, or "not measured"). No writes.
  --check-clean  Run after the release commit: exit 1 naming any tracked file
               still modified (E-151: a version file left out of the commit).
  --is-newest VERSION
               Exit 0 when no stable tag vX.Y.Z above VERSION is on the remote; exit 1 and print
               "vA.B.C is newer than vVERSION" when one is; exit 2 when the tags could not be
               read. Reads only (git ls-remote); tags with a suffix are ignored. No writes.
  --ship --notes FILE
               One-command ship (bump type defaults to patch): bump, insert FILE
               as the new CHANGELOG section, rebuild dist, commit, check
               ancestry and gitleaks, wait (max 300s) for the publishing part of an
               in-flight Release run (its job publishing-done), push origin HEAD:main and verify. Refusals exit 4 (SHIP_*).
  -h, --help   Show this help message

Examples:
  $(basename "$0") patch          # 5.8.2 -> 5.8.3
  $(basename "$0") minor          # 5.8.2 -> 5.9.0
  $(basename "$0") major          # 5.8.2 -> 6.0.0
  $(basename "$0") patch --dry-run
  $(basename "$0") patch --bump-only
  $(basename "$0") --ship --notes /path/to/notes.md
EOF
}

# Get current version from VERSION file
get_current_version() {
    if [[ -f "$ROOT_DIR/VERSION" ]]; then
        cat "$ROOT_DIR/VERSION" | tr -d '\n'
    else
        echo "0.0.0"
    fi
}

# Bump version based on type
bump_version() {
    local current="$1"
    local type="$2"

    IFS='.' read -r major minor patch <<< "$current"

    case "$type" in
        major)
            echo "$((major + 1)).0.0"
            ;;
        minor)
            echo "$major.$((minor + 1)).0"
            ;;
        patch)
            echo "$major.$minor.$((patch + 1))"
            ;;
    esac
}

# Apply a sed -E expression to a file in place, portably (no BSD/GNU -i
# difference), via a temp file + mv so a mid-write failure can't truncate
# the original.
#
# mktemp always creates its file at mode 600 regardless of umask, and mv
# (same-directory rename) keeps the temp file's own mode rather than the
# original's -- so without the `cp -p` below, every bumped file (VERSION,
# package.json, Dockerfile, etc.) would silently end up at 600 instead of
# its original 644 after every release. `cp -p` copies the original's mode
# (and timestamps) onto the temp file before sed's `>` redirect overwrites
# its content; a `>` redirect opens and truncates the existing inode, it
# does not recreate the file, so the mode `cp -p` set survives the redirect.
apply_sed() {
    local file="$1"
    local expr="$2"
    local tmp
    tmp="$(mktemp "${file}.XXXXXX")"
    cp -p "$file" "$tmp"
    if sed -E "$expr" "$file" > "$tmp"; then
        mv "$tmp" "$file"
    else
        rm -f "$tmp"
        return 1
    fi
}

# Update the version string at a specific "slot" in a file, identified by a
# sed -E expression. Never does a global literal find/replace: that would
# also rewrite unrelated version mentions in prose (CHANGELOG headings,
# body text like "v8.0.0", etc.) and would silently no-op on a file
# that has already drifted from $old_version (observed on wiki/*.md and
# docs/INSTALLATION.md, which sit at older versions than VERSION today).
#
# After writing, asserts the new version now appears in that exact slot, so
# a pattern that stops matching (a reformatted file, a typo in this script)
# fails the release instead of silently shipping a stale file.
#
# $5 (optional, default "false"): pass "true" for a slot the checklist itself
# marks as conditional ("if present"). A conditional slot that fails to match
# is a documented case, not drift -- warn and move on instead of aborting the
# release, the same way a missing file already does above.
update_version_slot() {
    local file="$1"
    local expr="$2"
    local assert_pattern="$3"
    local description="$4"
    local optional="${5:-false}"

    if [[ ! -f "$file" ]]; then
        log_warn "File not found: $file"
        return
    fi

    if [ "$DRY_RUN" = "true" ]; then
        local diff_output
        diff_output="$(sed -E "$expr" "$file" | diff -u "$file" - || true)"
        if [[ -n "$diff_output" ]]; then
            log_info "[DRY-RUN] Would update $description ($file):"
            echo "$diff_output"
        else
            log_warn "[DRY-RUN] $description ($file): pattern did not match, no change would be made"
        fi
        return
    fi

    apply_sed "$file" "$expr"

    if ! grep -qE "$assert_pattern" "$file"; then
        if [ "$optional" = "true" ]; then
            log_warn "$description not present in $file, skipping (checklist marks this slot optional)"
            return
        fi
        log_error "Failed to update $description in $file (slot pattern no longer matches after edit)"
        exit 1
    fi

    log_success "Updated $description in $file"
}

# Bump every file CLAUDE.md's "Release Workflow > 1. Version Bump - ALL
# Files" section requires, each at its own format-specific slot. Kept as a
# flat sequence of calls (not an associative array) for bash 3.2
# compatibility (macOS ships 3.2; `declare -A` is bash 4+).
#
# Deliberately excludes:
#   - vscode-extension/package.json (DEPRECATED, see header comment)
#   - CHANGELOG.md (handled by update-changelog.sh in step 2)
bump_all_version_files() {
    local new="$1"
    local digits='[0-9]+\.[0-9]+\.[0-9]+'

    update_version_slot "$ROOT_DIR/VERSION" \
        "s/^${digits}\$/${new}/" \
        "^${new}\$" \
        "VERSION"

    update_version_slot "$ROOT_DIR/package.json" \
        "s/^(  \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^  \"version\": \"${new}\"" \
        "package.json version"

    update_version_slot "$ROOT_DIR/docker/Dockerfile" \
        "s/^(LABEL version=\")${digits}(\")\$/\\1${new}\\2/" \
        "^LABEL version=\"${new}\"\$" \
        "Dockerfile LABEL version"

    update_version_slot "$ROOT_DIR/docker/Dockerfile" \
        "s/^(LABEL org\.opencontainers\.image\.version=\")${digits}(\")\$/\\1${new}\\2/" \
        "^LABEL org\.opencontainers\.image\.version=\"${new}\"\$" \
        "Dockerfile LABEL org.opencontainers.image.version"

    update_version_slot "$ROOT_DIR/docker/Dockerfile.sandbox" \
        "s/^(LABEL version=\")${digits}(\")\$/\\1${new}\\2/" \
        "^LABEL version=\"${new}\"\$" \
        "Dockerfile.sandbox LABEL version"

    update_version_slot "$ROOT_DIR/docker/Dockerfile.sandbox" \
        "s/^(LABEL org\.opencontainers\.image\.version=\")${digits}(\")\$/\\1${new}\\2/" \
        "^LABEL org\.opencontainers\.image\.version=\"${new}\"\$" \
        "Dockerfile.sandbox LABEL org.opencontainers.image.version"

    update_version_slot "$ROOT_DIR/plugins/loki-mode/.claude-plugin/plugin.json" \
        "s/^(  \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^  \"version\": \"${new}\"" \
        "plugin.json version"

    update_version_slot "$ROOT_DIR/packages/loki-seal/.claude-plugin/plugin.json" \
        "s/^(  \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^  \"version\": \"${new}\"" \
        "loki-seal plugin.json version"

    # server.json has two version slots: top-level (2-space indent) and
    # packages[loki-mode].version (6-space indent in the current layout).
    update_version_slot "$ROOT_DIR/server.json" \
        "s/^(  \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^  \"version\": \"${new}\"" \
        "server.json top-level version"

    update_version_slot "$ROOT_DIR/server.json" \
        "s/^(      \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^      \"version\": \"${new}\"" \
        "server.json packages[].version"

    # Optional: the release checklist lists this as "if present". CLAUDE.md
    # now points at VERSION instead of carrying its own version
    # literal, so this slot legitimately has nothing to match most of the
    # time -- that is not drift, so it must not fail-close the release.
    update_version_slot "$ROOT_DIR/CLAUDE.md" \
        "s/^(- Current: v)${digits}( )/\\1${new}\\2/" \
        "^- Current: v${new} " \
        "CLAUDE.md Version Numbering" \
        "true"

    update_version_slot "$ROOT_DIR/dashboard/__init__.py" \
        "s/^(__version__ = \")${digits}(\")\$/\\1${new}\\2/" \
        "^__version__ = \"${new}\"\$" \
        "dashboard/__init__.py __version__"

    update_version_slot "$ROOT_DIR/docs/INSTALLATION.md" \
        "s/^(\*\*Version:\*\* v)${digits}\$/\\1${new}/" \
        "^\*\*Version:\*\* v${new}\$" \
        "docs/INSTALLATION.md version header"

    update_version_slot "$ROOT_DIR/wiki/Home.md" \
        "s/^(Current Version: \*\*)${digits}(\*\*)/\\1${new}\\2/" \
        "^Current Version: \*\*${new}\*\*" \
        "wiki/Home.md current version"

    update_version_slot "$ROOT_DIR/wiki/_Sidebar.md" \
        "s/^(\*\*Version:\*\* )${digits}\$/\\1${new}/" \
        "^\*\*Version:\*\* ${new}\$" \
        "wiki/_Sidebar.md version"

    update_version_slot "$ROOT_DIR/wiki/API-Reference.md" \
        "s/^(  \"version\": \")${digits}(\",?)\$/\\1${new}\\2/" \
        "^  \"version\": \"${new}\"" \
        "wiki/API-Reference.md example version"

    for f in .github/workflows/loki-issue-to-pr.yml docs/examples/loki-issue-to-pr.yml.example docs/v10/GUIDE.md; do
        update_version_slot "$ROOT_DIR/$f" \
            "s#(loki-issue-to-pr\\.yml@v)${digits}#\\1${new}#" \
            "loki-issue-to-pr\\.yml@v${new}\$" \
            "$f workflow ref"
    done
    update_version_slot "$ROOT_DIR/.github/workflows/loki-issue-to-pr.yml" \
        "s/^([[:space:]]*default: ')${digits}(')\$/\\1${new}\\2/" \
        "^[[:space:]]*default: '${new}'\$" \
        "loki-issue-to-pr.yml version default"
    for f in docs/examples/loki-issue-to-pr.yml.example docs/v10/GUIDE.md; do
        update_version_slot "$ROOT_DIR/$f" \
            "s/^([[:space:]]*version: ')${digits}(')\$/\\1${new}\\2/" \
            "^[[:space:]]*version: '${new}'\$" \
            "$f version input"
    done
    update_version_slot "$ROOT_DIR/docs/examples/loki-issue-to-pr.yml.example" \
        "s/(npm install -g loki-mode@)${digits}\$/\\1${new}/" \
        "npm install -g loki-mode@${new}\$" \
        "loki-issue-to-pr.yml.example npm install"
    # The "Loki verify" reusable workflow and its doc page: the caller ref and the version input default.
    # `loki verify-pr init` writes its file from VERSION (the caller, the --host file and the --link page alike), so it
    # needs no slot of its own.
    for f in .github/workflows/loki-verify-pr.yml docs/verify-pr.md; do
        update_version_slot "$ROOT_DIR/$f" \
            "s#(loki-verify-pr\\.yml@v)${digits}#\\1${new}#" \
            "loki-verify-pr\\.yml@v${new}\$" \
            "$f workflow ref"
    done
    update_version_slot "$ROOT_DIR/.github/workflows/loki-verify-pr.yml" \
        "s/^([[:space:]]*default: ')${digits}(')\$/\\1${new}\\2/" \
        "^[[:space:]]*default: '${new}'\$" \
        "loki-verify-pr.yml version default"

    # STALE-ZERO SZ-01: regenerate README facts, the skill guide's command list, Helm
    # appVersion and the CLI reference from VERSION and the command registry.
    if [ -x "$ROOT_DIR/scripts/generate-stale-zero.sh" ]; then
        (cd "$ROOT_DIR" && "$ROOT_DIR/scripts/generate-stale-zero.sh")
    else
        log_warn "scripts/generate-stale-zero.sh not found under $ROOT_DIR; skipping generated facts"
    fi
}

# Files staged into the release commit. Kept as its own list, sourced from
# the same set bump_all_version_files touches, so the commit can never ship
# a partially-bumped tree (some files updated on disk but left unstaged).
RELEASE_COMMIT_FILES="VERSION package.json loki-ts/data/skill-guide.md docker/Dockerfile docker/Dockerfile.sandbox plugins/loki-mode/.claude-plugin/plugin.json packages/loki-seal/.claude-plugin/plugin.json server.json CLAUDE.md dashboard/__init__.py docs/INSTALLATION.md wiki/Home.md wiki/_Sidebar.md wiki/API-Reference.md README.md deploy/helm/autonomi/Chart.yaml deploy/helm/control-plane/Chart.yaml docs/CLI-REFERENCE.md docs/CLI-INVENTORY.md CHANGELOG.md .github/workflows/loki-issue-to-pr.yml docs/examples/loki-issue-to-pr.yml.example docs/v10/GUIDE.md .github/workflows/loki-verify-pr.yml docs/verify-pr.md"

# --- Release gate ---------------------------------------------------------
# Workflow names whose failed run at the cut SHA refuses a release. Empty: the
# repository runs distribution workflows only. Every name here must match a
# `name:` in .github/workflows/*.yml.
# shellcheck disable=SC2034
RELEASE_REQUIRED_WORKFLOWS=()

# shared by both run_bump_only failure branches below -- restores
# logs why and exits non-zero. loki-ts/dist is not tracked (the build is atomic, so
# a failed build leaves the previous dist untouched). A build that exits 0
# without embedding the new version is the same "don't ship a stale/broken
# dist" case as a build that fails outright, so both routes through here.
release_bump_only_fail() {
    log_error "$1"
    exit 1
}

# refuse a dist whose source maps carry a machine-local path. A
# node_modules symlink to another checkout made the v10.5.4 build write 133
# absolute /Users/... "sources" entries. Reads the maps as JSON so comment
# text inside sourcesContent cannot trip it. Relative entries resolve against
# loki-ts/dist; one that lands outside the repo root counts as climbing out.
release_dist_maps_clean() {
    python3 - "$ROOT_DIR" "$ROOT_DIR/loki-ts/dist" <<'PY'
import glob, json, os, sys
root, dist = os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])
bad = []
for m in sorted(glob.glob(os.path.join(dist, "*.map"))):
    for s in json.load(open(m)).get("sources") or []:
        r = os.path.normpath(os.path.join(dist, s))
        if os.path.isabs(s) or os.path.commonpath([root, r]) != root:
            bad.append((os.path.basename(m), s))
for f, s in bad[:5]:
    print("  %s: %s" % (f, s), file=sys.stderr)
if bad:
    print("  %d bad source entries in total" % len(bad), file=sys.stderr)
sys.exit(1 if bad else 0)
PY
}

# after the release commit no tracked file may still differ from HEAD.
release_commit_clean() {
    local dirty
    dirty=$(git -C "${ROOT_DIR}" status --porcelain --untracked-files=no | sed 's/^...//')
    [ -z "$dirty" ] && return 0
    echo "release commit left tracked files modified (stage and amend):" >&2
    echo "$dirty" | sed 's/^/  /' >&2
    return 1
}

# --bump-only: version files + a proving build of loki-ts/dist (untracked), no git side effects.
run_bump_only() {
    local current new

    current=$(get_current_version)
    new=$(bump_version "$current" "$BUMP_TYPE")

    log_step "Bump-only: $current -> $new (no commit, no push)"
    bump_all_version_files "$new"
    log_warn "Not bumped (intentionally, see script header): vscode-extension/package.json (deprecated)"
    release_rebuild_dist "$new"

    echo ""
    log_success "Bump-only complete: v$new"
    echo "stage these files:"
    release_stage_lines
}

# Rebuild loki-ts/dist and require it to embed $1. Shared by --bump-only and
# --ship. dist is built, never committed: this proves the build works and embeds $1.
release_rebuild_dist() {
    local new="$1" dist_file="$ROOT_DIR/loki-ts/dist/loki.js"
    if [ -d "$ROOT_DIR/loki-ts" ]; then
        # fail fast on a missing node_modules instead of a mid-bundle resolve error.
        if [ ! -d "$ROOT_DIR/loki-ts/node_modules" ]; then
            log_error "loki-ts/node_modules missing -- run: cd loki-ts && bun install"
            exit 1
        fi
        log_step "Rebuilding loki-ts/dist..."
        if ! ( cd "$ROOT_DIR/loki-ts" && bun run build ); then
            release_bump_only_fail "loki-ts build failed"
        fi
        if [ -f "$dist_file" ] && grep -rqF --include='*.js' "\"$new\"" "$ROOT_DIR/loki-ts/dist"; then
            if ! release_dist_maps_clean; then
                release_bump_only_fail "loki-ts/dist source maps contain absolute or repo-escaping paths (is loki-ts/node_modules a symlink to another checkout?)"
            fi
            log_success "loki-ts/dist rebuilt with $new"
        else
            release_bump_only_fail "loki-ts/dist rebuild did not embed $new in $dist_file"
        fi
    else
        log_warn "loki-ts/ not found, skipping dist rebuild"
    fi
}

# one `git add` line per modified tracked file; `-f` when the path sits
# under an ignored directory.
release_stage_lines() {
    local f
    git -C "$ROOT_DIR" status --porcelain --untracked-files=no | sed 's/^...//' | while IFS= read -r f; do
        if git -C "$ROOT_DIR" check-ignore --no-index -q -- "$f"; then
            echo "  git add -f $f"
        else
            echo "  git add $f"
        fi
    done
}

# --- --ship ----------------------------------------
# One-command ship: bump, CHANGELOG section from --notes FILE, dist rebuild,
# commit, ancestry + gitleaks checks, bounded wait for the publishing part of
# an in-flight Release run, push, verify. Every refusal exits 4 with a SHIP_* token and happens
# before the push. A refusal after the commit leaves the local commit in place
# (nothing is reset); the message says so.
SHIP_REMOTE="origin"
SHIP_HOLD_JOB="publishing-done"
SHIP_FORBIDDEN_STAGED="docs/v10/CONTROL.md docs/v10/usage-readings.tsv bun.lock out2.txt .claude/providers.ts"
# Tracked inputs of `bun run build`. A working-tree edit here would be bundled
# into the published dist, so it must match HEAD like the release files do.
SHIP_BUILD_INPUTS="loki-ts/src loki-ts/scripts loki-ts/data loki-ts/package.json loki-ts/tsconfig.json loki-ts/bun.lock loki-ts/bunfig.toml"
SHIP_PHASE_NAME=""
SHIP_PHASE_START=0
SHIP_T0=0
SHIP_COMMITTED=""

# Tracked files under the generator's declared outputs that differ from HEAD.
ship_generator_dirty() {
    local specs
    [ -x "$ROOT_DIR/scripts/generate-stale-zero.sh" ] || return 0
    specs="$("$ROOT_DIR/scripts/generate-stale-zero.sh" --outputs)" || return 0
    # shellcheck disable=SC2086 # pathspecs contain no spaces
    git -C "$ROOT_DIR" diff --name-only HEAD -- $specs
}

ship_refuse() {
    log_error "$1: $2"
    if [ -n "$SHIP_COMMITTED" ]; then
        log_error "The local release commit $SHIP_COMMITTED was NOT pushed and is left in place."
    fi
    exit 4
}

# CI-GREEN (exit 6, SHIP_CI_NOT_GREEN), opt-in. GitHub runs distribution workflows only
# (founder 2026-11-16), so by default no CI run is required and the check passes without
# calling gh. With LOKI_RELEASE_CI_WORKFLOWS set, the release refuses unless the latest
# COMPLETED run of each listed workflow on HEAD (the commit being released) succeeded. When HEAD has no completed run of any listed workflow, its parent's
# runs decide. A run that is not success, no completed run on either commit, or a gh call that
# fails or exceeds LOKI_RELEASE_CI_TIMEOUT_S (default 30) refuses: no evidence is never green.
# LOKI_RELEASE_CI_WORKFLOWS (comma list, default empty) names the workflows; a listed
# workflow the repo does not have simply has no runs.
ship_ci_tmo() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; elif command -v gtimeout >/dev/null 2>&1; then gtimeout "$@"; else shift; "$@"; fi; }
ship_ci_refuse() {
    log_error "SHIP_CI_NOT_GREEN: $1"
    exit 6
}
ship_ci_conclusions() { # ship_ci_conclusions <sha>: one "<workflow>\t<conclusion>\t<run id>" line per listed workflow with a completed run on <sha>; exit 1 when gh fails
    local sha="$1" wf out t="${LOKI_RELEASE_CI_TIMEOUT_S:-30}" IFS=','
    case "$t" in '' | *[!0-9]*) t=30 ;; esac
    for wf in ${LOKI_RELEASE_CI_WORKFLOWS:-}; do
        wf="$(printf '%s' "$wf" | sed 's/^ *//; s/ *$//')"
        [ -n "$wf" ] || continue
        out="$(cd "$ROOT_DIR" && ship_ci_tmo "$t" gh run list --workflow "$wf" --commit "$sha" --status completed --limit 1 --json conclusion,databaseId --jq '.[] | "\(.conclusion)\t\(.databaseId)"' 2>/dev/null)"
        case $? in
            0) ;;
            *) gh_err="$(cd "$ROOT_DIR" && ship_ci_tmo "$t" gh workflow view "$wf" >/dev/null 2>&1; echo $?)"
               [ "$gh_err" = 0 ] && return 1 # the workflow exists, so the run listing itself failed or timed out
               continue ;; # no such workflow in this repo: no runs, not a failure
        esac
        [ -n "$out" ] && printf '%s\t%s\n' "$wf" "$out"
    done
    return 0
}
ship_require_ci_green() {
    local head parent lines bad
    if [ -z "$(printf '%s' "${LOKI_RELEASE_CI_WORKFLOWS:-}" | tr -d ' ,')" ]; then
        log_info "No CI run required (LOKI_RELEASE_CI_WORKFLOWS is empty)"
        return 0
    fi
    head="$(git -C "$ROOT_DIR" rev-parse HEAD)" || ship_ci_refuse "cannot resolve HEAD"
    lines="$(ship_ci_conclusions "$head")" || ship_ci_refuse "gh run list failed or timed out for $head (LOKI_RELEASE_CI_TIMEOUT_S=${LOKI_RELEASE_CI_TIMEOUT_S:-30})"
    if [ -z "$lines" ]; then
        parent="$(git -C "$ROOT_DIR" rev-parse -q --verify HEAD^ 2>/dev/null)" || ship_ci_refuse "no completed CI run on $head and it has no parent"
        lines="$(ship_ci_conclusions "$parent")" || ship_ci_refuse "gh run list failed or timed out for $parent"
        [ -n "$lines" ] || ship_ci_refuse "no completed CI run on $head or its parent $parent (workflows: ${LOKI_RELEASE_CI_WORKFLOWS}); push it and wait for CI"
        head="$parent"
    fi
    bad="$(printf '%s\n' "$lines" | awk -F'\t' '$2 != "success"')"
    [ -z "$bad" ] || ship_ci_refuse "CI is not green on $head: $(printf '%s' "$bad" | awk -F'\t' '{printf "%s=%s (run %s) ", $1, $2, $3}')"
    log_info "CI green on $head: $(printf '%s\n' "$lines" | awk -F'\t' '{printf "%s run %s ", $1, $3}')"
}

# CALIBRATION (VERIFY-PLAN V1, exit 4). A release that changes one of Loki's label files must carry
# a calibration result (benchmarks/h2h/results/calibration-*.json, from the four loki-cal-* configs)
# committed since the last tag, with no fewer valid runs, no more false VERIFIED labels and no fewer
# right labels than the previous committed calibration file. The first file has no previous one, so
# only its presence is checked. LOKI_RELEASE_CAL_REPO, LOKI_RELEASE_CAL_FROM and LOKI_RELEASE_CAL_TO
# are test-only overrides (tests/min/release-notes.sh) for the repo, the last tag and HEAD.
ship_require_calibration() {
    local repo from to files new prev new_doc prev_doc cmp rc
    repo="${LOKI_RELEASE_CAL_REPO:-$ROOT_DIR}"
    from="${LOKI_RELEASE_CAL_FROM:-v$(get_current_version)}"
    to="${LOKI_RELEASE_CAL_TO:-HEAD}"
    files="loki-ts/src/engine10/stages/verify.ts loki-ts/src/engine10/stages/seal.ts loki-ts/src/runner/repo_profile.ts loki-ts/src/engine10/failures.ts loki-ts/src/util/check_result.ts loki-ts/src/engine10/closure.ts loki-ts/src/engine10/proof_rerun.ts loki-ts/src/util/mutation_proof.ts"
    git -C "$repo" rev-parse --verify -q "$from^{commit}" >/dev/null || ship_refuse SHIP_CALIBRATION_NO_BASE "cannot resolve $from in $repo (fetch the tags: git fetch --tags)"
    # shellcheck disable=SC2086 # word-split path lists on purpose
    git -C "$repo" diff --quiet "$from" "$to" -- $files && return 0
    new="$(git -C "$repo" log -1 --format= --name-only --diff-filter=AM "$from..$to" -- 'benchmarks/h2h/results/calibration-*.json' | awk 'NF')"
    [ -n "$new" ] || ship_refuse SHIP_NO_CALIBRATION "this release changes a label file and no benchmarks/h2h/results/calibration-*.json was added or changed since $from; run bash benchmarks/h2h/run.sh --suite replay --configs loki-cal-merged,loki-cal-nofix,loki-cal-plant,loki-cal-inert --jobs 1 --timeout 1800 --out benchmarks/h2h/results/calibration-<version>.json and commit it"
    prev="$(git -C "$repo" log -1 --format= --name-only --diff-filter=AM "$from" -- 'benchmarks/h2h/results/calibration-*.json' | awk 'NF')"
    if [ -z "$prev" ]; then
        log_info "Calibration: $new (the first calibration file; presence checked)"
        return 0
    fi
    new_doc="$(git -C "$repo" show "$to:$new")" || ship_refuse SHIP_CALIBRATION_UNREADABLE "$new"
    prev_doc="$(git -C "$repo" show "$from:$prev")" || ship_refuse SHIP_CALIBRATION_UNREADABLE "$prev"
    rc=0
    cmp="$(python3 -I -c 'import json, sys
try:
    n, p = (json.loads(a)["calibration"] for a in sys.argv[1:3])
    vals = {k: (int(n[k]), int(p[k])) for k in ("n", "false_verified", "verifier_right")}
except (ValueError, KeyError, TypeError):
    print("not a calibration result"); sys.exit(3)
print(", ".join("%s %d (previous %d)" % (k, a, b) for k, (a, b) in vals.items()))
if vals["n"][0] < vals["n"][1]: sys.exit(2)
if vals["false_verified"][0] > vals["false_verified"][1] or vals["verifier_right"][0] < vals["verifier_right"][1]: sys.exit(1)' "$new_doc" "$prev_doc")" || rc=$?
    case "$rc" in
        0) log_info "Calibration: $new vs $prev: $cmp" ;;
        2) ship_refuse SHIP_CALIBRATION_FEWER_RUNS "$new has fewer valid runs than $prev ($cmp): rerun the calibration (its invalid list says why)" ;;
        1) ship_refuse SHIP_CALIBRATION_WORSE "$new vs $prev: $cmp" ;;
        *) ship_refuse SHIP_CALIBRATION_UNREADABLE "$new or $prev: $cmp" ;;
    esac
}

# FALSE VERIFIED SET (GitHub issue 771, exit 4). Runs tests/min/false-verified.sh on every --ship: known-wrong changes and correct ones through
# the real verify and seal path on the stub provider, no model, no cost. No evidence list, file or value leaves it out; the one way round is
# --without-false-verified-set "REASON". The result, or the reason, is recorded on this machine and never goes in the notes. Refuses when a
# wrong change that is not a named gap reads VERIFIED or ALREADY_SATISFIED (or is held by a different rule), when a control is not VERIFIED,
# when a known gap starts being caught without the set being updated, or when a row is invalid. The known gaps are printed on every path.
# LOKI_RELEASE_FV_CMD is a test-only override for the command (tests/min/release-notes.sh); run_ship clears it.
ship_require_false_verified() {
    if [ -n "$FV_WAIVED" ]; then
        ship_record_false_verified waived "$FV_WAIVED" ""
        log_warn "False VERIFIED set: NOT RUN, waived by --without-false-verified-set: $FV_WAIVED"
        return 0
    fi
    local log line gaps fails rc=0 cmd="${LOKI_RELEASE_FV_CMD:-bash $ROOT_DIR/tests/min/false-verified.sh}"
    log="$(mktemp "${TMPDIR:-/tmp}/loki-ship-fv.XXXXXX")" || ship_refuse SHIP_FALSE_VERIFIED "could not create a log file"
    # shellcheck disable=SC2086 # cmd is a command line on purpose
    env -u FV_ONLY -u FV_PLANT_ENV $cmd >"$log" 2>&1 || rc=$?
    gaps="$(sed -n 's/^FALSE-VERIFIED-GAPS: //p' "$log" | tail -1)"
    line="$(sed -n 's/^FALSE-VERIFIED-SET: //p' "$log" | tail -1)"
    ship_record_false_verified "$rc" "$line" "$gaps"
    [ -z "$gaps" ] || log_info "False VERIFIED known gaps: $gaps"
    fails="$(awk '/^  (FAIL|INVALID):/ && n < 3 { printf "%s ", $0; n++ }' "$log")"
    [ "$rc" = 0 ] || ship_refuse SHIP_FALSE_VERIFIED "${fails}(exit $rc, full log $log)"
    [ -n "$line" ] || ship_refuse SHIP_FALSE_VERIFIED "the set printed no count line (full log $log)"
    log_info "False VERIFIED set: $line"
    rm -f "$log"
}

# EVIDENCE (GitHub issue 776). Results are recorded under ${LOKI_RELEASE_EVIDENCE_DIR:-~/.loki-dev/release-evidence}, one small
# key=value file per run, stamped with the commit of ${LOKI_RELEASE_EVIDENCE_REPO:-the release repository} and whether its tracked
# files differed from that commit. LOKI_RELEASE_EVIDENCE_DIR, LOKI_RELEASE_EVIDENCE_REPO and LOKI_RELEASE_REQUIRE_EVIDENCE_FILE are
# test-only overrides (tests/min/release-notes.sh). Recording never fails a release.
ship_record_false_verified() { # ship_record_false_verified <exit, or waived> <count sentence, or the reason> <gaps line>
    local repo="${LOKI_RELEASE_EVIDENCE_REPO:-$ROOT_DIR}" dir sha dirty f
    dir="${LOKI_RELEASE_EVIDENCE_DIR:-$HOME/.loki-dev/release-evidence}/false-verified"
    sha="$(git -C "$repo" rev-parse HEAD 2>/dev/null)" || return 0
    dirty="yes"; [ -z "$(git -C "$repo" status --porcelain 2>/dev/null || echo unknown)" ] && dirty="no" # any change or untracked file
    mkdir -p "$dir" 2>/dev/null || return 0
    f="$dir/$(date -u +%Y%m%dT%H%M%SZ)-${sha:0:12}.txt"
    printf 'commit=%s\ntime=%s\nexit=%s\ndirty=%s\nset=%s\ngaps=%s\n' "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$dirty" "$2" "$3" >"$f" 2>/dev/null || return 0
    log_info "False VERIFIED result recorded: $f"
}

# The evidence kinds a release must have: --require-evidence LIST when given, else the file
# ${LOKI_RELEASE_REQUIRE_EVIDENCE_FILE:-~/.loki-dev/release-require-evidence} (kinds separated by commas, spaces or lines; '#' starts a
# comment). Absent or empty: nothing is required and the Evidence section only reports. An unknown kind refuses.
SHIP_EVIDENCE_KINDS="suite score real-run prediction" # the false VERIFIED set is no kind of this list: every --ship runs it
# The gate rows (issue 776): the full suite on the commit, the blind score with its set name, the founder's real cases and the prediction
# file with its bars. Required when nothing else is given. `none` reports only: tests run after the release, and the evidence record of the release says which rows were not run.
SHIP_EVIDENCE_DEFAULT="suite score real-run prediction"
# --require-evidence none: this release goes out before its tests.
ship_tests_after() { [ "$REQUIRE_EVIDENCE_SET" = "true" ] && [ "$REQUIRE_EVIDENCE" = "none" ]; }
ship_required_evidence() {
    local raw k out="" waived=""
    if [ "$REQUIRE_EVIDENCE_SET" = "true" ]; then
        raw="$REQUIRE_EVIDENCE"
    else
        raw="$(sed 's/#.*//' "${LOKI_RELEASE_REQUIRE_EVIDENCE_FILE:-$HOME/.loki-dev/release-require-evidence}" 2>/dev/null || true)"
    fi
    [ -n "$(printf '%s' "$raw" | tr -d ' ,\n\t')" ] || raw="$SHIP_EVIDENCE_DEFAULT"
    for k in $(printf '%s\n' "$raw" | tr ',' ' '); do
        case "$k" in none) waived=yes; continue ;; esac
        case " $SHIP_EVIDENCE_KINDS " in
            *" $k "*) case " $out " in *" $k "*) ;; *) out="$out $k" ;; esac ;;
            *) ship_refuse SHIP_EVIDENCE_UNKNOWN "unknown evidence kind '$k' (known: $SHIP_EVIDENCE_KINDS, or none to only report)" ;;
        esac
    done
    [ -z "$waived" ] || out=""
    printf '%s\n' "${out# }"
}

# Refuse the release when a required evidence kind is missing (exit 4): it must already read "yes" for this candidate
# (ship_evidence_lines), else SHIP_EVIDENCE_MISSING names the kind and its line.
ship_require_evidence() { # ship_require_evidence <version being shipped>
    local version="$1" req k lines st missing
    req="$(ship_required_evidence)" || exit 4 # ship_refuse inside $(...) exits only the subshell
    [ -n "$req" ] || { log_info "Evidence: nothing required (report only)"; return 0; }
    log_info "Evidence required: $req"
    lines="$(ship_evidence_lines "$version")"
    missing=""
    for k in $req; do
        st="$(awk -F'\t' -v k="$k" '$1 == k { print $2 "\t" $3; exit }' <<< "$lines")"
        case "$st" in
            yes*) log_info "Evidence $k: ${st#*	}" ;;
            *) missing="$missing${missing:+; }$k is required and missing: ${st#*	}" ;;
        esac
    done
    # every missing row is named in one refusal (a dry run, --check-evidence, shows the whole gate at once)
    [ -z "$missing" ] || ship_refuse SHIP_EVIDENCE_MISSING "$missing"
}

# One line per evidence kind, "<kind>\t<yes|no>\t<bullet>\t<where on this machine>", computed for HEAD of ${LOKI_RELEASE_EVIDENCE_REPO:-the release repository}
# (the candidate) and <version> (the version being shipped). A suite or false-verified record counts when it was written on a clean
# tree at a commit whose runtime files are identical to HEAD (the truth meter's comparison); a blind score when its engine.sha is
# such a commit; a real run when the lever.py userrun ledger (${LOKI_LEVER_DB:-~/.loki-dev/db}/user-runs.csv, read only) has rows
# for <version>, at least ${LOKI_RELEASE_REAL_RUNS_MIN:-5} for "yes" (issue 776). The bullet holds the fact, the commit and the time only:
# release notes are public, so a machine path or an internal directory name appears only in the 4th column, which --check-evidence
# --verbose prints to stderr. Never fails: on any error it prints nothing.
ship_evidence_lines() {
    FV_WAIVED="$FV_WAIVED" python3 -I - "${LOKI_RELEASE_EVIDENCE_DIR:-$HOME/.loki-dev/release-evidence}" "${LOKI_RELEASE_EVIDENCE_REPO:-$ROOT_DIR}" \
        "$SHIP_BUILD_INPUTS packages/control-plane/src" "$RELEASE_COMMIT_FILES" "${LOKI_TRUTH_DIR:-$HOME/.loki-dev/truth/scores}" \
        "${LOKI_LEVER_DB:-$HOME/.loki-dev/db}/user-runs.csv" "${1:-}" "${LOKI_RELEASE_REAL_RUNS_MIN:-5}" 2>/dev/null <<'EVIDENCEPY' || true
import csv, glob, json, os, subprocess, sys
edir, repo, inputs, bump, sdir, ledger, version, need = sys.argv[1], sys.argv[2], sys.argv[3].split(), set(sys.argv[4].split()), sys.argv[5], sys.argv[6], sys.argv[7], sys.argv[8]
need = int(need) if need.isdigit() and int(need) > 0 else 5


def git(*a):
    return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True)


def pkg(ref):
    r = git("show", f"{ref}:package.json")
    if r.returncode != 0:
        return None
    try:
        d = json.loads(r.stdout)
    except ValueError:
        return None
    d.pop("version", None)
    return d


head = git("rev-parse", "HEAD").stdout.strip()
if not head:
    sys.exit(0)
hp = pkg("HEAD")
paths = inputs + [p for p in (hp or {}).get("files", []) if p not in bump]
cache = {}


def same(sha):  # runtime files identical to HEAD
    if sha not in cache:
        ok = bool(sha) and git("cat-file", "-e", f"{sha}^{{commit}}").returncode == 0
        cache[sha] = ok and git("diff", "--quiet", sha, "HEAD", "--", *paths).returncode == 0 and pkg(sha) == hp
    return cache[sha]


def records(kind):
    out = []
    for f in sorted(glob.glob(os.path.join(edir, kind, "*.txt"))):
        try:
            d = dict(l.rstrip("\n").split("=", 1) for l in open(f) if "=" in l)
        except OSError:
            continue
        d["file"] = f
        out.append(d)
    return [d for d in out if d.get("dirty") == "no" and same(d.get("commit", ""))]


def at(d, t):  # release notes are public: the commit and the time only, never a machine path (the path goes to the 4th column)
    return "on %s at %s" % (d.get("commit", "")[:9], d.get(t, "") or "an unrecorded time")


nr = "not run on this candidate (%s)" % head[:9]
newest = lambda xs, t: max(xs, key=lambda x: x.get(t) or "")
rows = []
s = records("suite")
rows.append(("suite", "yes", "Full local suite: yes, %s tests passed %s." % (newest(s, "time").get("tests", "?"), at(newest(s, "time"), "time")), newest(s, "time")["file"]) if s
            else ("suite", "no", "Full local suite: %s." % nr, os.path.join(edir, "suite")))
fv = records("false-verified")
WAIVED = "False VERIFIED set: NOT RUN, waived by --without-false-verified-set: %s"
if os.environ.get("FV_WAIVED"):  # this ship, whatever an earlier record says
    rows.append(("false-verified", "no", WAIVED % os.environ["FV_WAIVED"], os.path.join(edir, "false-verified")))
elif fv:
    d = newest(fv, "time")
    if d.get("exit") == "waived":
        rows.append(("false-verified", "no", WAIVED % d.get("set"), d["file"]))
    elif d.get("exit") == "0" and d.get("set"):
        rows.append(("false-verified", "yes", "False VERIFIED set: yes, %s. %s Known gaps: %s" % (at(d, "time"), d["set"], d.get("gaps") or "none listed"), d["file"]))
    else:
        rows.append(("false-verified", "no", "False VERIFIED set: failed on this candidate (exit %s), %s." % (d.get("exit"), at(d, "time")), d["file"]))
else:
    rows.append(("false-verified", "no", "False VERIFIED set: %s." % nr, os.path.join(edir, "false-verified")))
sc = []
for f in sorted(glob.glob(os.path.join(sdir, "*.json"))):
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if isinstance(d, dict) and isinstance(d.get("line"), str) and isinstance(d.get("engine"), dict) and same(d["engine"].get("sha") or ""):
        d["file"] = f
        sc.append(d)
if sc:
    d = max(sc, key=lambda x: x["engine"].get("frozen_utc") or "")
    sname = d.get("set") if isinstance(d.get("set"), str) and d["set"].strip() else ""
    when = "on %s at %s" % ((d["engine"].get("sha") or "")[:9], d["engine"].get("frozen_utc") or "an unrecorded time")
    if sname:
        rows.append(("score", "yes", "Blind score: yes, set %s, %s: %s" % (sname, when, d["line"]), d["file"]))
    else:
        rows.append(("score", "no", "Blind score: measured %s but its set name is not recorded (the score file needs a \"set\" field)." % when, d["file"]))
else:
    rows.append(("score", "no", "Blind score: %s." % nr, sdir))
pf = "benchmarks/sets/PREDICTIONS.json"
pr = git("show", "HEAD:" + pf)
try:
    gates = json.loads(pr.stdout).get("gates") if pr.returncode == 0 else None
except ValueError:
    gates = None
is_count = lambda v: isinstance(v, int) and not isinstance(v, bool) and v >= 0
bars_ok = lambda g: isinstance(g, dict) and isinstance(g.get("bars"), dict) and g["bars"] and all(isinstance(b, dict) and b and all(is_count(v) for v in b.values()) for b in g["bars"].values())
if isinstance(gates, list) and gates and all(bars_ok(g) for g in gates):
    owed = [str(g.get("gate")) for g in gates if g.get("owed")]
    rows.append(("prediction", "yes", "Prediction file: yes, %d gate(s) with their bars written as counts, committed on %s%s." % (len(gates), head[:9], "; bars still owed for gate " + ", ".join(owed) if owed else ""), pf))
elif pr.returncode != 0:
    rows.append(("prediction", "no", "Prediction file: not committed on this candidate (%s)." % head[:9], pf))
else:
    rows.append(("prediction", "no", "Prediction file: committed on %s but a gate has no bars or a bar is not a count." % head[:9], pf))
try:
    runs = list(csv.DictReader(open(ledger, newline="")))
except (OSError, csv.Error):
    runs = []
mine = [r for r in runs if version and (r.get("version") or "").strip().lstrip("v") == version]
if len(mine) >= need:
    rows.append(("real-run", "yes", "Real runs: yes, %d recorded for v%s (a version, not a commit)." % (len(mine), version), ledger))
elif mine:
    rows.append(("real-run", "no", "Real runs: %d of %d recorded for v%s (a version, not a commit)." % (len(mine), need, version), ledger))
else:
    rows.append(("real-run", "no", "Real runs: not run on this candidate (none recorded for v%s)." % (version or "?"), ledger))
for k, st, b, src in rows:
    print("%s\t%s\t- %s\t%s" % (k, st, b.replace("\t", " ").replace("\n", " "), src.replace("\t", " ").replace("\n", " ")))
EVIDENCEPY
}

# For --check-evidence only: print the path of a copy of the notes with a '### Evidence' section appended (the bullets of
# ship_evidence_lines for <version>). --ship never puts it in the notes. Never fails: any error keeps the original notes.
ship_evidence_section() {
    local notes="$1" version="$2" body tmp
    if grep -q '^### Evidence' "$notes" 2>/dev/null; then
        printf '%s\n' "$notes"
        return 0
    fi
    body="$(ship_evidence_lines "$version" | cut -f3)" # the bullet only: the 4th column (where on this machine) never enters public notes
    [ -n "$body" ] || body="- Evidence: not computed on this candidate ($(git -C "${LOKI_RELEASE_EVIDENCE_REPO:-$ROOT_DIR}" rev-parse --short=9 HEAD 2>/dev/null))."
    tmp="$(mktemp "${TMPDIR:-/tmp}/loki-ship-evidence.XXXXXX")" || { printf '%s\n' "$notes"; return 0; }
    if ! { cat "$notes"; echo; echo "### Evidence"; echo "$body"; } > "$tmp"; then
        rm -f "$tmp"
        printf '%s\n' "$notes"
        return 0
    fi
    printf '%s\n' "$tmp"
    return 0
}

# A linked worktree has a git-dir distinct from the common dir. --ship pushes,
# and the pre-push hook refuses pushes from linked worktrees, so refuse up
# front, before any VERSION edit or commit, and name the main checkout.
ship_require_main_checkout() {
    local gd gcd
    gd="$(cd "$(git -C "$ROOT_DIR" rev-parse --git-dir)" && pwd -P)" || return 0
    gcd="$(cd "$(git -C "$ROOT_DIR" rev-parse --git-common-dir)" && pwd -P)" || return 0
    [ "$gd" != "$gcd" ] || return 0
    ship_refuse SHIP_LINKED_WORKTREE "--ship cannot run from a linked worktree ($ROOT_DIR). Run it from the main checkout: $(dirname -- "$gcd")"
}

# Close the running phase (printing its [TIME] line) and open phase $1.
ship_phase() {
    local now
    now="$(date +%s)"
    if [ -n "$SHIP_PHASE_NAME" ]; then
        echo "[TIME] $SHIP_PHASE_NAME: $((now - SHIP_PHASE_START))s"
    fi
    SHIP_PHASE_NAME="$1"
    SHIP_PHASE_START="$now"
    if [ -n "$1" ]; then log_step "ship: $1"; fi
}

# Print the line number of the first '## v' header in file $1 (the newest
# section, wherever the preamble ends). Exit 1 and print nothing if none.
ship_changelog_top_line() {
    local n
    n="$(awk '/^## v/ { print NR; exit }' "$1" 2>/dev/null)"
    [ -n "$n" ] || return 1
    printf '%s\n' "$n"
}

# Exit 0 iff line $2 of file $1 is the section header of exactly version $3:
# "## v<ver>" followed by a space or end of line. A prefix match would accept
# "## v1.2.30" for 1.2.3, so the version token is compared whole.
ship_header_is() {
    local file="$1" lineno="$2" want="$3" line tok
    line="$(sed -n "${lineno}p" "$file" 2>/dev/null)"
    case "$line" in
        "## v"*) ;;
        *) return 1 ;;
    esac
    tok="${line#"## v"}"
    tok="${tok%% *}"
    [ "$tok" = "$want" ]
}

# Exit 0 iff scripts/release-notes.sh accepts $1 as the notes of version $2.
ship_check_notes_format() {
    (cd "$ROOT_DIR" && bash scripts/release-notes.sh "$2" --file "$1" >/dev/null 2>&1)
}

# TRUTH-METER (plan item 1): print the path of the notes to ship. When the notes have no '### Truth meter' section, a
# copy is made with one appended: the newest blind score in ${LOKI_TRUTH_DIR:-~/.loki-dev/truth/scores}/*.json whose
# measured commit has runtime files identical to HEAD (the dist build inputs, packages/control-plane/src, every
# package.json "files" entry except the version-bump files, and package.json apart from "version"), else a "not
# measured on this candidate" line naming the last score. Never fails: any error keeps the original notes.
# LOKI_RELEASE_TRUTH_REPO (tests only) names the repository to compare in, as LOKI_RELEASE_CAL_REPO does.
ship_truth_section() {
    local notes="$1" version="$2" bullet tmp
    if grep -q '^### Truth meter' "$notes" 2>/dev/null; then
        printf '%s\n' "$notes"
        return 0
    fi
    bullet="$(python3 -I - "${LOKI_TRUTH_DIR:-$HOME/.loki-dev/truth/scores}" "${LOKI_RELEASE_TRUTH_REPO:-$ROOT_DIR}" \
        "$SHIP_BUILD_INPUTS packages/control-plane/src" "$RELEASE_COMMIT_FILES" 2>/dev/null <<'TRUTHPY'
import glob, json, os, subprocess, sys
sdir, repo, inputs, bump = sys.argv[1], sys.argv[2], sys.argv[3].split(), set(sys.argv[4].split())


def git(*a):
    return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True)


def pkg(ref):
    r = git("show", f"{ref}:package.json")
    if r.returncode != 0:
        return None
    d = json.loads(r.stdout)
    d.pop("version", None)
    return d


head = git("rev-parse", "HEAD").stdout.strip()
scores = []
for f in sorted(glob.glob(os.path.join(sdir, "*.json"))):
    try:
        d = json.load(open(f))
        if isinstance(d.get("line"), str) and isinstance(d.get("engine"), dict):
            scores.append(d)
    except Exception:
        continue
if not scores:
    print(f"- Truth meter: not measured on this candidate ({head[:9]}); no score exists on this machine.")
    sys.exit(0)
hp = pkg("HEAD")
paths = inputs + [p for p in (hp or {}).get("files", []) if p not in bump]
newest = lambda xs: max(xs, key=lambda d: d["engine"].get("frozen_utc") or "")
match = []
for d in scores:
    sha = d["engine"].get("sha") or ""
    if not sha or git("cat-file", "-e", f"{sha}^{{commit}}").returncode != 0:
        continue
    if hp is not None and git("diff", "--quiet", sha, "HEAD", "--", *paths).returncode == 0 and pkg(sha) == hp:
        match.append(d)
if match:
    print(f"- {newest(match)['line']} Runtime files identical to this release.")
else:
    print(f"- Truth meter: not measured on this candidate ({head[:9]}). Last score: {newest(scores)['line']}")
TRUTHPY
)" || true
    [ -n "$bullet" ] || bullet="- Truth meter: not measured on this candidate ($(git -C "$ROOT_DIR" rev-parse --short=9 HEAD 2>/dev/null)); no score exists on this machine."
    tmp="$(mktemp "${TMPDIR:-/tmp}/loki-ship-truth.XXXXXX")" || { printf '%s\n' "$notes"; return 0; }
    if ! { cat "$notes"; echo; echo "### Truth meter"; echo "$bullet"; } > "$tmp"; then
        rm -f "$tmp"
        printf '%s\n' "$notes"
        return 0
    fi
    if ship_check_notes_format "$tmp" "$version"; then
        printf '%s\n' "$tmp"
    else
        rm -f "$tmp"
        printf '%s\n' "$notes"
    fi
    return 0
}

# Insert the notes file as the new top section immediately before the first
# '## v' header (any preamble is kept as is), dropping its trailing blank lines
# and keeping exactly one blank line before the previous section.
ship_write_changelog() {
    local notes="$1" cl="$ROOT_DIR/CHANGELOG.md" tmp top
    top="$(ship_changelog_top_line "$cl")" || return 1
    tmp="$(mktemp "${cl}.XXXXXX")" || return 1
    cp -p "$cl" "$tmp"
    if {
        awk -v t="$top" 'NR < t' "$cl"
        sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' "$notes"
        echo ""
        sed -n "${top},\$p" "$cl"
    } >"$tmp"; then
        mv "$tmp" "$cl"
    else
        rm -f "$tmp"
        return 1
    fi
}

ship_fetch_main() {
    git -C "$ROOT_DIR" fetch -q "$SHIP_REMOTE" \
        "+refs/heads/main:refs/remotes/$SHIP_REMOTE/main"
}

ship_require_ancestor() {
    ship_fetch_main || ship_refuse SHIP_FETCH_FAILED "git fetch $SHIP_REMOTE main failed"
    if ! git -C "$ROOT_DIR" merge-base --is-ancestor "refs/remotes/$SHIP_REMOTE/main" HEAD; then
        ship_refuse SHIP_NOT_ANCESTOR "$SHIP_REMOTE/main ($(git -C "$ROOT_DIR" rev-parse --short "refs/remotes/$SHIP_REMOTE/main")) is not an ancestor of HEAD; rebase onto it first"
    fi
}

# Exit 0: no stable tag above VERSION. Exit 1: one exists, named on stdout.
# Exit 2: bad argument or unreadable tags. Needs only git (sparse checkout).
ship_is_newest() {
    local ver="${1#v}" url="$SHIP_REMOTE" out newer try
    if ! [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "--is-newest: not a version: $1" >&2
        return 2
    fi
    if [ -n "${GITHUB_REPOSITORY:-}" ]; then
        url="https://github.com/${GITHUB_REPOSITORY}.git"
    fi
    for try in 1 2 3; do
        if out="$(GIT_TERMINAL_PROMPT=0 git -C "$ROOT_DIR" ls-remote --tags --refs "$url" 2>/dev/null)"; then
            break
        fi
        [ "$try" -lt 3 ] || return 2
        sleep 2
    done
    newer="$(printf '%s\n' "$out" | awk -v ver="$ver" '
        function above(x, y,    p, q, i) {
            split(x, p, ".")
            split(y, q, ".")
            for (i = 1; i <= 3; i++) {
                if (p[i] + 0 != q[i] + 0) return (p[i] + 0 > q[i] + 0)
            }
            return 0
        }
        BEGIN { best = ver }
        {
            name = $2
            sub(/^refs\/tags\//, "", name)
            if (name !~ /^v[0-9]+\.[0-9]+\.[0-9]+$/) next
            if (above(substr(name, 2), best)) best = substr(name, 2)
        }
        END { if (best != ver) print "v" best }
    ')" || return 2
    if [ -n "$newer" ]; then
        printf '%s is newer than v%s\n' "$newer" "$ver"
        return 1
    fi
    return 0
}

# Exit 0 iff every Release run gh lists as not completed has a completed job
# named SHIP_HOLD_JOB. An absent job, a gh failure or unreadable JSON holds,
# so the bounded wait then refuses.
ship_release_idle() {
    local json ids id jobs
    json="$(gh run list --workflow Release --limit 20 --json status,databaseId 2>/dev/null)" || return 1
    ids="$(python3 -I -c '
import json, sys
try:
    runs = json.loads(sys.argv[1])
except Exception:
    sys.exit(1)
if not isinstance(runs, list) or not all(isinstance(r, dict) for r in runs):
    sys.exit(1)
for r in runs:
    if r.get("status") != "completed":
        if not isinstance(r.get("databaseId"), int):
            sys.exit(1)
        print(r["databaseId"])
' "$json")" || return 1
    for id in $ids; do
        jobs="$(gh run view "$id" --json jobs 2>/dev/null)" || return 1
        python3 -I -c '
import json, sys
try:
    jobs = json.loads(sys.argv[1])["jobs"]
    done = isinstance(jobs, list) and any(
        j.get("name") == sys.argv[2] and j.get("status") == "completed" for j in jobs)
except Exception:
    sys.exit(1)
sys.exit(0 if done else 1)
' "$jobs" "$SHIP_HOLD_JOB" || return 1
    done
    return 0
}

run_ship() {
    local notes="$SHIP_NOTES" current new f staged hit waited dirty cl_top ev_dir
    local max_wait="${LOKI_RELEASE_SHIP_WAIT:-300}" poll="${LOKI_RELEASE_SHIP_POLL:-10}"
    case "$max_wait" in '' | *[!0-9]*) max_wait=300 ;; esac
    case "$poll" in '' | *[!0-9]* | 0) poll=10 ;; esac
    [ "$max_wait" -le 300 ] || max_wait=300

    SHIP_T0="$(date +%s)"
    current=$(get_current_version)
    new=$(bump_version "$current" "$BUMP_TYPE")

    # Every check that needs no write runs before the first write.
    ship_phase "preflight ($current -> $new)"
    command -v gitleaks >/dev/null 2>&1 || ship_refuse SHIP_NO_GITLEAKS "gitleaks is not on PATH"
    ship_header_is "$notes" 1 "$new" \
        || ship_refuse SHIP_NOTES_HEADER "the first line of $notes must be '## v$new ...'"
    LOKI_RELEASE_FV_CMD='' ship_require_false_verified
    ship_require_evidence "$new"
    # What was checked on this candidate is kept on this machine. The notes are for users and never say it (founder, 2026-12-22).
    ev_dir="${LOKI_RELEASE_EVIDENCE_DIR:-$HOME/.loki-dev/release-evidence}/shipped"
    { mkdir -p "$ev_dir" && ship_evidence_lines "$new" >"$ev_dir/v$new.txt"; } 2>/dev/null || log_warn "The evidence record of v$new could not be written"
    # FC-RELEASE-NOTES-FORMAT-UNCHECKED-LOCALLY: CI's release-notes.sh rejects a section
    # with no '### ' subsection AFTER npm has published, skipping the tag and GitHub
    # release. Run the same validator on the notes before any write. Not bypassable.
    ship_check_notes_format "$notes" "$new" \
        || ship_refuse SHIP_NOTES_FORMAT "release-notes.sh rejects the notes in $notes (needs '### ' subsections and '- ' bullets)"
    # SHIP-PREFLIGHT-CI: 11.158.0 shipped while the syntax check had just failed, because the commands before
    # this script were chained with ";" and nothing here ran a check. The fast local checks now run here,
    # before any write, and a failure refuses the release. Not bypassable; dist-freshness is left out because
    # this script rebuilds dist itself.
    local pre_log
    pre_log="$(mktemp "${TMPDIR:-/tmp}/loki-ship-preflight.XXXXXX")" || ship_refuse SHIP_PREFLIGHT_CI "could not create a log file for the fast local checks"
    LOCAL_CI_ONLY=syntax,typecheck,version-consistency,release-notes bash "$ROOT_DIR/scripts/local-ci.sh" >"$pre_log" 2>&1 \
        || ship_refuse SHIP_PREFLIGHT_CI "the fast local checks failed: $(grep -E 'FAIL' "$pre_log" | head -3 | tr '\n' ' ')(full log $pre_log)"
    rm -f "$pre_log"
    cl_top="$(ship_changelog_top_line "$ROOT_DIR/CHANGELOG.md")" \
        || ship_refuse SHIP_CHANGELOG_NO_HEADER "CHANGELOG.md has no '## v' section header"
    ship_header_is "$ROOT_DIR/CHANGELOG.md" "$cl_top" "$current" \
        || ship_refuse SHIP_CHANGELOG_MISMATCH "CHANGELOG.md line $cl_top is '$(sed -n "${cl_top}p" "$ROOT_DIR/CHANGELOG.md" 2>/dev/null)', expected '## v$current'"
    # The release commit may hold only HEAD plus this run's own edits. Refuse
    # an index that already has anything staged, and any release file or
    # build input that differs from HEAD (another agent's unreviewed edit in
    # the shared checkout would otherwise ride the release to main and npm).
    if ! git -C "$ROOT_DIR" diff --cached --quiet; then
        ship_refuse SHIP_INDEX_NOT_EMPTY "already staged: $(git -C "$ROOT_DIR" diff --cached --name-only | tr '\n' ' ')(unstage with git restore --staged)"
    fi
    # shellcheck disable=SC2086 # word-split path lists on purpose
    dirty="$(git -C "$ROOT_DIR" diff --name-only HEAD -- $RELEASE_COMMIT_FILES $SHIP_BUILD_INPUTS)"
    [ -z "$dirty" ] || ship_refuse SHIP_DIRTY_RELEASE_FILES "differ from HEAD: $(printf '%s' "$dirty" | tr '\n' ' ') (commit them through review or git restore them)"
    ship_require_ancestor
    ship_require_ci_green
    if ship_tests_after; then
        log_warn "Tests after the release (--require-evidence none): the label replay is not required here"
    else
        ship_require_calibration
    fi

    ship_phase "bump version files"
    # Tracked generator outputs already dirty before the bump are the user's own
    # edits: they are never staged and never counted as release-produced.
    ship_gen_pre_dirty="$(ship_generator_dirty)"
    bump_all_version_files "$new"
    ship_gen_changed=""
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        grep -qxF -- "$f" <<< "$ship_gen_pre_dirty" && continue
        case " $RELEASE_COMMIT_FILES " in *" $f "*) continue ;; esac
        ship_gen_changed="$ship_gen_changed $f"
    done <<<"$(ship_generator_dirty)"

    ship_phase "write CHANGELOG section"
    ship_write_changelog "$notes" || ship_refuse SHIP_CHANGELOG_WRITE "could not write CHANGELOG.md"
    cl_top="$(ship_changelog_top_line "$ROOT_DIR/CHANGELOG.md")" \
        || ship_refuse SHIP_CHANGELOG_NO_HEADER "CHANGELOG.md has no '## v' section header after the insert"
    ship_header_is "$ROOT_DIR/CHANGELOG.md" "$cl_top" "$new" \
        || ship_refuse SHIP_CHANGELOG_MISMATCH "CHANGELOG.md line $cl_top is '$(sed -n "${cl_top}p" "$ROOT_DIR/CHANGELOG.md" 2>/dev/null)', expected '## v$new' after the insert"
    ship_check_notes_format "$ROOT_DIR/CHANGELOG.md" "$new" \
        || ship_refuse SHIP_NOTES_FORMAT "release-notes.sh rejects the written CHANGELOG.md section for v$new"

    ship_phase "rebuild loki-ts/dist"
    release_rebuild_dist "$new"

    ship_phase "stage and commit"
    for f in $RELEASE_COMMIT_FILES; do
        if [ -e "$ROOT_DIR/$f" ]; then git -C "$ROOT_DIR" add -- "$f"; fi
    done
    # Files the generator rewrote beyond the fixed list (for example every wiki
    # page carrying the version stamp), staged by name.
    for f in $ship_gen_changed; do
        git -C "$ROOT_DIR" add -- "$f"
    done
    staged="$(git -C "$ROOT_DIR" diff --cached --name-only)"
    hit=""
    for f in $SHIP_FORBIDDEN_STAGED; do
        if grep -qxF -- "$f" <<< "$staged"; then hit="$hit $f"; fi
    done
    [ -z "$hit" ] || ship_refuse SHIP_FORBIDDEN_STAGED "refusing to commit:$hit (unstage with git restore --staged)"
    # Allowlist: every staged path must be a release file.
    hit=""
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        case " $RELEASE_COMMIT_FILES$ship_gen_changed loki-ts/dist/loki.js loki-ts/dist/loki.js.map " in
            *" $f "*) ;;
            *) hit="$hit $f" ;;
        esac
    done <<<"$staged"
    [ -z "$hit" ] || ship_refuse SHIP_UNEXPECTED_STAGED "not a release file:$hit (unstage with git restore --staged)"
    # Commit exactly the validated paths, so a file staged after this check
    # by another process in the shared checkout still stays out.
    # shellcheck disable=SC2086 # release paths contain no spaces
    git -C "$ROOT_DIR" -c user.name=asklokesh -c user.email=lokeshmure@live.com \
        commit -q -m "release: v$new" -- $staged || ship_refuse SHIP_COMMIT_FAILED "git commit failed"
    SHIP_COMMITTED="$(git -C "$ROOT_DIR" rev-parse HEAD)"
    if [ -n "$(git -C "$ROOT_DIR" diff --name-only HEAD -- VERSION CHANGELOG.md)" ]; then
        ship_refuse SHIP_DIRTY_AFTER_COMMIT "release files still differ from the commit"
    fi
    # Anything the generator changed that the commit did not take is a
    # release-produced file left modified; pre-existing dirt is excluded.
    left=""
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        grep -qxF -- "$f" <<< "$ship_gen_pre_dirty" && continue
        left="$left $f"
    done <<<"$(ship_generator_dirty)"
    [ -z "$left" ] || ship_refuse SHIP_DIRTY_AFTER_COMMIT "release left generated files modified:$left"

    ship_phase "ancestry check"
    ship_require_ancestor

    ship_phase "gitleaks"
    # gitleaks auto-loads <target>/.gitleaks.toml, so a range that adds
    # or edits it could disable the scan of that same range. Refuse it here.
    if [ -n "$(git -C "$ROOT_DIR" diff --name-only "refs/remotes/$SHIP_REMOTE/main" HEAD -- .gitleaks.toml)" ]; then
        ship_refuse SHIP_GITLEAKS_CONFIG "$SHIP_REMOTE/main..HEAD changes .gitleaks.toml; that needs its own reviewed PR"
    fi
    local -a leak_ignore=()
    if [ -f "$ROOT_DIR/.gitleaksignore" ]; then
        leak_ignore=(--gitleaks-ignore-path "$ROOT_DIR/.gitleaksignore")
    fi
    if ! gitleaks git --no-banner --redact "${leak_ignore[@]+"${leak_ignore[@]}"}" \
        --log-opts="$SHIP_REMOTE/main..HEAD --diff-merges=first-parent" "$ROOT_DIR"; then
        ship_refuse SHIP_GITLEAKS "gitleaks reported a finding (or failed) on $SHIP_REMOTE/main..HEAD"
    fi

    ship_phase "wait for the publishing part of an in-flight Release run (max ${max_wait}s)"
    waited=0
    until ship_release_idle; do
        if [ "$waited" -ge "$max_wait" ]; then
            ship_refuse SHIP_RELEASE_BUSY "the publishing part of a Release run is still in flight (or gh failed) after ${waited}s"
        fi
        log_info "Publishing part of a Release run in flight; waiting ${poll}s (${waited}s/${max_wait}s)"
        sleep "$poll"
        waited=$((waited + poll))
    done

    ship_phase "push"
    LOKI_RELEASE_MANAGER=1 git -C "$ROOT_DIR" push -q "$SHIP_REMOTE" HEAD:refs/heads/main \
        || ship_refuse SHIP_PUSH_FAILED "git push $SHIP_REMOTE HEAD:refs/heads/main failed"

    ship_phase "verify $SHIP_REMOTE/main"
    ship_fetch_main || ship_refuse SHIP_FETCH_FAILED "post-push fetch failed"
    if [ "$(git -C "$ROOT_DIR" rev-parse HEAD)" != "$(git -C "$ROOT_DIR" rev-parse "refs/remotes/$SHIP_REMOTE/main")" ]; then
        ship_refuse SHIP_PUSH_UNVERIFIED "HEAD does not equal $SHIP_REMOTE/main after the push"
    fi
    ship_phase ""
    echo "[TIME] total: $(( $(date +%s) - SHIP_T0 ))s"
    log_success "Shipped v$new ($SHIP_COMMITTED) to $SHIP_REMOTE/main"
}

# Check for uncommitted changes
check_git_status() {
    if [[ -n "$(git status --porcelain)" ]]; then
        log_warn "You have uncommitted changes:"
        git status --short
        echo ""
        read -r -p "Continue anyway? (y/N) " -n 1 -r
        echo ""
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            log_error "Aborted"
            exit 1
        fi
    fi
}

# Main release process
main() {
    cd "$ROOT_DIR"

    parse_args "$@"

    if [ -n "$IS_NEWEST" ]; then
        ship_is_newest "$IS_NEWEST"
        return
    fi
    if [ "$CHECK_CLEAN" = "true" ]; then
        release_commit_clean
        return
    fi
    if [ "$CHECK_CI" = "true" ]; then
        ship_require_ci_green
        return
    fi
    if [ "$CHECK_CAL" = "true" ]; then
        ship_require_calibration
        return
    fi
    if [ "$CHECK_FV" = "true" ]; then
        ship_require_false_verified
        return
    fi
    if [ "$CHECK_EV" = "true" ]; then
        local ev_ver ev_out
        ev_ver="$(sed -n 's/^## v\([0-9][0-9.]*\).*/\1/p' "$SHIP_NOTES" | sed -n 1p)"
        ship_require_evidence "$ev_ver"
        ev_out="$(ship_evidence_section "$SHIP_NOTES" "$ev_ver")"
        if [ "$EV_VERBOSE" = "true" ]; then # local paths: stderr only, never in the notes
            ship_evidence_lines "$ev_ver" | awk -F'\t' '{ print "evidence source: " $1 ": " $4 }' >&2
        fi
        cat "$ev_out"
        [ "$ev_out" = "$SHIP_NOTES" ] || rm -f "$ev_out"
        return
    fi
    if [ -n "$TRUTH_NOTES" ]; then
        local tn_ver tn_out
        tn_ver="$(sed -n 's/^## v\([0-9][0-9.]*\).*/\1/p' "$TRUTH_NOTES" | sed -n 1p)"
        tn_out="$(ship_truth_section "$TRUTH_NOTES" "$tn_ver")"
        cat "$tn_out"
        [ "$tn_out" = "$TRUTH_NOTES" ] || rm -f "$tn_out"
        return
    fi

    if [ "$SHIP" = "true" ]; then
        ship_require_main_checkout
    fi

    if [ "$BUMP_ONLY" = "true" ]; then
        run_bump_only
        return
    fi

    if [ "$SHIP" = "true" ]; then
        run_ship
        return
    fi

    local current_version
    current_version=$(get_current_version)

    local new_version
    new_version=$(bump_version "$current_version" "$BUMP_TYPE")

    echo ""
    echo -e "${CYAN}========================================${NC}"
    echo -e "${CYAN}  Loki Mode Release${NC}"
    echo -e "${CYAN}========================================${NC}"
    echo ""
    echo -e "  Current version: ${YELLOW}$current_version${NC}"
    echo -e "  New version:     ${GREEN}$new_version${NC}"
    echo -e "  Bump type:       ${BLUE}$BUMP_TYPE${NC}"
    if [ "$DRY_RUN" = "true" ]; then
        echo -e "  Mode:            ${YELLOW}DRY RUN${NC}"
    fi
    echo ""

    if [ "$DRY_RUN" != "true" ]; then
        read -r -p "Proceed with release? (y/N) " -n 1 -r
        echo ""
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            log_error "Aborted"
            exit 1
        fi
    else
        log_info "[DRY-RUN] Would proceed with release"
    fi

    # Check git status
    log_step "Checking git status..."
    if [ "$DRY_RUN" != "true" ]; then
        check_git_status
    else
        log_info "[DRY-RUN] Skipping git status check"
    fi

    # Step 1: Update version files
    log_step "Updating version files..."
    bump_all_version_files "$new_version"
    log_warn "Not bumped (intentionally, see script header): vscode-extension/package.json (deprecated)"

    # Step 2: Update changelog
    log_step "Updating CHANGELOG.md..."
    if [ "$DRY_RUN" = "true" ]; then
        log_info "[DRY-RUN] Would run: ./scripts/update-changelog.sh $new_version"
    else
        "$SCRIPT_DIR/update-changelog.sh" "$new_version"
    fi

    # Step 3: Git commit
    log_step "Creating git commit..."
    if [ "$DRY_RUN" = "true" ]; then
        log_info "[DRY-RUN] Would commit: release: v$new_version"
        log_info "[DRY-RUN] Would stage: $RELEASE_COMMIT_FILES"
    else
        # shellcheck disable=SC2086
        git add $RELEASE_COMMIT_FILES
        git commit -m "release: v$new_version"
    fi

    # Step 4: Push
    log_step "Pushing to remote..."
    if [ "$DRY_RUN" = "true" ]; then
        log_info "[DRY-RUN] Would push to origin main"
    else
        git push origin main
    fi

    echo ""
    echo -e "${GREEN}========================================${NC}"
    echo -e "${GREEN}  Release v$new_version initiated!${NC}"
    echo -e "${GREEN}========================================${NC}"
    echo ""
    echo "GitHub Actions will now:"
    echo "  1. Create git tag v$new_version"
    echo "  2. Create GitHub Release"
    echo "  3. Publish to npm"
    echo "  4. Build and push Docker image"
    echo "  5. Update Homebrew tap"
    echo ""
    echo "Watch progress:"
    echo "  gh run list --workflow=Release --limit 1"
    echo "  gh run watch"
    echo ""
}

# Allow this script to be sourced (e.g. by tests) without running main.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi
