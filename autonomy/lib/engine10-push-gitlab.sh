#!/usr/bin/env bash
# Loki 10 engine P4 push child for GitLab (ENGINE.md sections 6, 7 and 13).
#
#   engine10-push-gitlab.sh push-mr <repo-dir> <branch> <title> <body-file> [--draft]
#
# Prints the merge request URL. Holds GitLab credentials, runs no LLM, reads
# no untrusted text beyond argv. The target project comes only from the origin
# P0 pinned before any provider ran (_LOKI_ORIGIN_PINNED=1
# _LOKI_PINNED_ORIGIN=<url>), and that origin must be a literal gitlab.com
# https or ssh URL. _loki_trusted_push refuses non-github.com origins, so this
# mirrors its shape: the branch is fetched into a fresh --template= repo and
# pushed from there, so no agent-repo hook or config runs in the credentialed
# process; glab runs from / with the host fixed to gitlab.com.
set -o pipefail

die() { printf 'engine10-push-gitlab: %s\n' "$*" >&2; exit "${2:-2}"; }

# <url> -> GROUP[/SUBGROUP...]/PROJECT on stdout, or rc 1. Literal gitlab.com
# only: no host alias, no port, no embedded credentials, no odd characters.
_e10_gitlab_project_from_url() {
    local u="${1:-}" lc pre p
    lc="$(printf '%s' "$u" | tr '[:upper:]' '[:lower:]')"
    case "$lc" in
        https://gitlab.com/*) pre="https://gitlab.com/" ;;
        git@gitlab.com:*) pre="git@gitlab.com:" ;;
        ssh://git@gitlab.com/*) pre="ssh://git@gitlab.com/" ;;
        *) return 1 ;;
    esac
    p="${u:${#pre}}"
    p="${p%/}"
    p="${p%.git}"
    case "$p" in
        /* | */ | *//* | */.* | .* | *..* | */-/* | *[!A-Za-z0-9._/-]*) return 1 ;;
        ?*/?*) printf '%s\n' "$p" ;;
        *) return 1 ;;
    esac
}

# Neutral glab: cwd /, no git dir, host pinned so an ambient GITLAB_HOST
# cannot send the token elsewhere.
_e10_glab() {
    (
        cd / || exit 1
        unset GIT_DIR GIT_WORK_TREE GL_HOST GITLAB_API_HOST
        export GITLAB_HOST=gitlab.com
        command glab "$@"
    )
}

[ "${_LOKI_ORIGIN_PINNED:-}" = "1" ] || die "origin not pinned (_LOKI_ORIGIN_PINNED=1 required)"
url="${_LOKI_PINNED_ORIGIN:-}"
proj="$(_e10_gitlab_project_from_url "$url")" \
    || die "pinned origin refused: not a literal gitlab.com https or ssh GROUP/PROJECT URL"

mode="${1:-}"
shift || true
[ "$mode" = "push-mr" ] || die "usage: engine10-push-gitlab.sh push-mr <repo-dir> <branch> <title> <body-file> [--draft]"
[ "$#" -ge 4 ] && [ "$#" -le 5 ] || die "usage: push-mr <repo-dir> <branch> <title> <body-file> [--draft]"
dir="$1" branch="$2" title="$3" body="$4" draft=()
if [ "$#" -eq 5 ]; then
    [ "$5" = "--draft" ] || die "unknown flag: $5"
    draft=(--draft)
fi
[ -f "$body" ] || die "body file not found: $body"
dir="$(cd "$dir" 2>/dev/null && pwd -P)" || die "repo dir not found"
git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "bad branch name"
case "$branch" in
    main | master | HEAD) die "Not pushing branch '$branch': Loki never pushes directly to a default branch." ;;
esac
cur="$(git -C "$dir" config --get remote.origin.url 2>/dev/null)" || cur=""
[ "$cur" = "$url" ] || die "Not pushing branch '$branch': origin changed during the run; Loki does not push to a destination the agent could have chosen."

enc="${proj//\//%2F}"
def="$(_e10_glab api "projects/$enc" 2>/dev/null \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("default_branch") or "")' 2>/dev/null)" || def=""
[ -n "$def" ] || die "Not pushing branch '$branch': could not resolve the default branch of $proj."
[ "$branch" != "$def" ] || die "Not pushing branch '$branch': it is the default branch of $proj."

tmp="$(mktemp -d "${TMPDIR:-/tmp}/loki-push-gl.XXXXXX")" || die "mktemp failed" 1
trap 'rm -rf "$tmp"' EXIT
# FC-TRUSTED-PUSH-PARTIAL-CLONE: logically equivalent to the seeding in engine10-push.sh
# _loki_trusted_push (this child does not source engine10-push.sh). A partial agent clone
# cannot serve objects it never downloaded, so seed the temp repo with the
# pinned origin as a promisor remote and fetch its refs first. The agent pack
# is thin, so the client lazy-fetches delta bases from the origin during the
# agent fetch; the agent-dir upload-pack (the process that reads agent config)
# runs through env -i: no token, no helper config, no HOME, no lazy fetch.
partial="" up=""
if [ -n "$(git -C "$dir" config --get extensions.partialclone 2>/dev/null)" ] \
    || git -C "$dir" config --get-regexp '^remote\..*\.promisor$' 2>/dev/null | grep -Eqi ' (true|yes|on|1)$'; then
    partial=1
    up="/usr/bin/env -i PATH=/usr/bin:/bin GIT_NO_LAZY_FETCH=1 $(printf '%q' "$(command -v git)") upload-pack"
fi
git init -q --template= "$tmp" >/dev/null 2>&1 \
    && { [ -z "$partial" ] || {
        git -C "$tmp" config core.repositoryformatversion 1 \
        && git -C "$tmp" config extensions.partialclone loki-base \
        && git -C "$tmp" config remote.loki-base.url "$url" \
        && git -C "$tmp" config remote.loki-base.promisor true \
        && git -C "$tmp" config remote.loki-base.partialclonefilter blob:none \
        && GIT_TERMINAL_PROMPT=0 git -C "$tmp" fetch -q --no-tags --filter=blob:none loki-base "+refs/heads/*:refs/remotes/loki-base/*" >/dev/null 2>&1; }; } \
    && { if [ -n "$partial" ]; then
        GIT_TERMINAL_PROMPT=0 git -C "$tmp" fetch -q --no-tags --update-shallow --upload-pack "$up" "$dir" "+refs/heads/$branch:refs/heads/$branch" >/dev/null 2>&1
    else
        git -C "$tmp" fetch -q --no-tags --update-shallow "$dir" "+refs/heads/$branch:refs/heads/$branch" >/dev/null 2>&1
    fi; } \
    && git -C "$tmp" rev-parse -q --verify "refs/heads/$branch" >/dev/null 2>&1 \
    || die "could not stage branch '$branch' in a fresh repo"
# Why it failed, as one class on stdout (engine10-push.sh _e10_class_of_push, _e10_class_of_answer): git's and the API's own fixed forms, never a guess.
push_err="$(git -C "$tmp" push -q "$url" "refs/heads/$branch:refs/heads/$branch" 2>&1 >/dev/null)" || {
    rc=$?
    printf '%s\n' "$push_err" >&2
    case "$push_err" in
        *"[remote rejected]"*) c=policy ;;
        *"returned error: 429"*) c=rate-limit ;;
        *"returned error: 40"[13]* | *"Authentication failed"* | *"could not read Username"* | *"Permission denied (publickey"*) c=auth ;;
        *"returned error: 5"* | *"Could not resolve host"* | *"Failed to connect"* | *"timed out"* | *"unable to access"*) c=network ;;
        *) c=other ;;
    esac
    printf 'publish-class: %s\n' "$c"
    die "push failed (rc=$rc)"
}
glab_class() { # asks for the project with the same login: the status of the answer
    local out
    out="$(_e10_glab api --include "projects/$enc" 2>&1)" || true
    case "$(printf '%s\n' "$out" | sed -nE 's#^HTTP/[0-9.]+ ([0-9]{3}).*#\1#p' | tail -n 1)" in
        '') echo network ;; 401 | 403 | 404) echo auth ;; 429) echo rate-limit ;; 5??) echo network ;; *) echo other ;;
    esac
}

mr="$(_e10_glab mr list --repo "$proj" --source-branch "$branch" --output json 2>/dev/null \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0].get("web_url","") if d else "")' 2>/dev/null)" \
    || { printf 'publish-class: %s\n' "$(glab_class)"; die "glab mr list failed"; }
if [ -z "$mr" ]; then
    mr="$(_e10_glab mr create --repo "$proj" --source-branch "$branch" --title "$title" \
        --description "$(cat "$body")" --yes "${draft[@]}" | grep -Eo 'https://gitlab\.com/[^[:space:]]+' | tail -n 1)" \
        || { printf 'publish-class: %s\n' "$(glab_class)"; die "glab mr create failed"; }
    [ -n "$mr" ] || die "glab mr create printed no URL"
fi
printf '%s\n' "$mr"
