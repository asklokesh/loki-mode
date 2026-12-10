#!/usr/bin/env bash
# Loki 10 engine P4 push child (ENGINE.md sections 6 and 7).
#
#   engine10-push.sh push-pr <repo-dir> <branch> <title> <body-file> [--draft] [--base <branch>]
#   engine10-push.sh pr-ready <repo-dir> <branch> <body-file> <pr-url> [--keep-draft] [--title T]   (reused open PR: replace its body (and title), then mark it ready unless --keep-draft; <pr-url> must be the pinned-owner PR)
#   engine10-push.sh check-origin  (exit 0 when the pinned origin is acceptable to push-pr, else the refusal; no network)
#   engine10-push.sh comment [--update] <pr-number> <body-file>   (--update: edit the one <!-- loki-deep-verify --> comment in place)
#   engine10-push.sh issue-comment [--update] <issue-ref> <body-file>
#   engine10-push.sh pr-close <pr-number> <body-file>   (close this user's open draft with the body as one comment)
#   engine10-push.sh pr-draft-open <loki/branch> <title> <body-file>   (no push: open a draft from a branch already on origin, or reuse its open PR)
#   engine10-push.sh status  <sha> <pending|success|failure|error> <description> [loki/deep-verify|loki/receipt]
#   engine10-push.sh claim <repo-dir> <loki/branch> <src-ref>          (create the branch only when absent: landed <sha> | lost <tip> exit 6 | no push access exit 5)
#   engine10-push.sh lease-push <repo-dir> <loki/branch> <sha> <src-ref> (fast-forward leased on <sha>: landed | lost exit 6 | not a fast-forward exit 7)
#   engine10-push.sh release <loki/branch> <sha>                        (delete the branch only while it is at <sha>: released | lost <tip> exit 6)
#   engine10-push.sh ref-tip <branch>                                   (tip <sha> | absent; exit 1 when the remote cannot be read)
#   push-pr also takes [--lease <sha>] [--src <ref>]: the push is leased on <sha> (lost exit 6) and <ref> is pushed as <branch>.
#   _LOKI_CLAIM_FENCE="<branch> <sha>": pr-ready, comment, issue-comment and status first read <branch> again and do nothing (exit 6)
#   when it moved off <sha> (ADR-0007 item 2).
#
# Fork mode: when gh reports the authenticated user cannot push to the pinned
# repo (permissions.push false), push-pr pushes to that user's fork (created
# if missing, verified as a fork of the pinned repo owned by that user) and
# opens the PR upstream from <user>:<branch>. A draft run in fork mode pushes
# to the fork only and exits 4: Loki does not open draft PRs on a repository
# the user cannot push to. issue-comment (status and backstop comments) is a
# no-op there for the same reason; a receipt comment on the user's own PR is
# still posted. LOKI_PR_FORK=0 turns fork mode off (the direct push runs and
# fails as before). No token is needed beyond the user's gh/git login.
#
# Holds GitHub credentials, runs no LLM, reads no untrusted text. Inputs come
# only from argv and the origin pinned by P0 before any provider ran
# (_LOKI_ORIGIN_PINNED=1 _LOKI_PINNED_ORIGIN=<url>). The target repository is
# always derived from that pin, never from the agent-writable tree.
#
# The push and gh helpers are not copied: this sources exactly the run.sh
# region tests/test-trusted-push-agent-config.sh extracts, by the same awk
# anchors, and fails closed when an anchor is missing.
set -o pipefail

log_warn() { printf 'WARN: %s\n' "$*" >&2; }
log_info() { printf 'INFO: %s\n' "$*" >&2; }
die() { printf 'engine10-push: %s\n' "$1" >&2; exit "${2:-2}"; } # the message only: the exit code is not part of it

# Capture the pin before sourcing: the region resets both variables to "".
_e10_pinned="${_LOKI_ORIGIN_PINNED:-}"
_e10_origin="${_LOKI_PINNED_ORIGIN:-}"

_e10_run_sh="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd -P)/run.sh"
[ -f "$_e10_run_sh" ] || die "run.sh not found at $_e10_run_sh" 3
_e10_region="$(awk '
    /^_LOKI_WITHHELD_TOKENS=""$/ { on = 1 }
    on { print }
    on && /^_loki_withhold_github_tokens\(\) \{$/ { last = 1 }
    last && /^}$/ { done = 1; exit }
    END { if (!done) exit 3 }
' "$_e10_run_sh")" || die "run.sh trusted-push anchors not found; refusing to push" 3
for _e10_fn in _loki_trusted_push _loki_with_github_tokens _loki_run_neutral _loki_github_repo_from_url _loki_push_err_clean; do
    # No pipe into grep -q: under pipefail, grep exiting on its first match
    # SIGPIPEs the still-writing printf (rc 141), which read as "missing"
    # intermittently under CPU load and silently skipped the push.
    [[ $'\n'"$_e10_region"$'\n' == *$'\n'"${_e10_fn}() {"$'\n'* ]] \
        || die "run.sh region lacks ${_e10_fn}; refusing to push" 3
done
eval "$_e10_region" || die "run.sh region failed to load" 3
_LOKI_ORIGIN_PINNED="$_e10_pinned"
_LOKI_PINNED_ORIGIN="$_e10_origin"

[ "$_LOKI_ORIGIN_PINNED" = "1" ] || die "origin not pinned (_LOKI_ORIGIN_PINNED=1 required)"

# the eval harness (eval/loki10/harness.py) pins origin to a local bare
# repo and scores "PR opened" as a branch landing there. Only an absolute,
# colon-free path whose own git dir is itself a bare repo qualifies; anything
# else (URL, scp host:path, relative, non-bare, a subdirectory) takes the
# GitHub path below and its refusal.
_e10_local_bare() {
    local p="$1" abs
    case "$p" in /*) ;; *) return 1 ;; esac
    case "$p" in *:*) return 1 ;; esac
    abs="$(cd "$p" 2>/dev/null && pwd -P)" || return 1
    [ "$(git -C "$abs" rev-parse --is-bare-repository 2>/dev/null)" = "true" ] || return 1
    [ "$(git -C "$abs" rev-parse --absolute-git-dir 2>/dev/null)" = "$abs" ]
}
_e10_local=""
_e10_git_env="GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT"
# shellcheck disable=SC2086 # word-split list of variable names
if (unset $_e10_git_env; _e10_local_bare "$_LOKI_PINNED_ORIGIN"); then
    _e10_local=1
else
    _e10_repo="$(_loki_github_repo_from_url "$_LOKI_PINNED_ORIGIN")" \
        || die "pinned origin refused: $(_loki_origin_refusal "$_LOKI_PINNED_ORIGIN")"
fi

# Local push: like _loki_trusted_push, the branch is fetched into a fresh
# template-less repo and pushed from there, so the agent repo's config
# (pushInsteadOf, remote.<url>.receivepack) and hooks never apply. The bare
# repo's own receive-side hooks (and its core.hooksPath) DO run: git does not
# pass -c core.hooksPath to the local receive-pack. What protects them is the
# allowlisted env below: they inherit it, so no token, SSH agent or askpass
# reaches them.
_e10_git() {
    env -i PATH="$PATH" HOME=/dev/null TMPDIR="${TMPDIR:-/tmp}" GIT_CONFIG_NOSYSTEM=1 \
        GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git -c core.hooksPath=/dev/null "$@"
}
_e10_local_push() {
    local dir="$1" branch="$2" lease="${3:-}" src="${4:-}" origin="$_LOKI_PINNED_ORIGIN" def tmp rc=1 lopt=()
    dir="$(cd "$dir" 2>/dev/null && pwd -P)" || return 1
    git check-ref-format --branch "$branch" >/dev/null 2>&1 || return 1
    [ -n "$src" ] || src="refs/heads/$branch"
    case "$src" in refs/heads/* | refs/loki-claim/*) git check-ref-format "$src" >/dev/null 2>&1 || return 1 ;; *) return 1 ;; esac
    case "$lease" in '') ;; create) lopt=("--force-with-lease=refs/heads/$branch:") ;; *) _e10_sha "$lease" || return 1; lopt=("--force-with-lease=refs/heads/$branch:$lease") ;; esac
    case "$branch" in
        main | master | HEAD)
            log_warn "Not pushing branch '$branch': Loki never pushes directly to a default branch."
            return 2 ;;
    esac
    def="$(_e10_git -C "$origin" symbolic-ref --short HEAD 2>/dev/null)" || def=""
    if [ -z "$def" ] || [ "$branch" = "$def" ]; then
        log_warn "Not pushing branch '$branch': it is (or may be) the default branch of $origin."
        return 2
    fi
    # RECOVERY: remote already at the local commit means a prior attempt landed; push nothing.
    local want have
    want="$(_e10_git -C "$dir" rev-parse -q --verify "$src" 2>/dev/null)" || want=""
    have="$(_e10_git ls-remote "$origin" "refs/heads/$branch" 2>/dev/null | awk '{print $1; exit}')" || have=""
    if [ -n "$want" ] && [ "$want" = "$have" ]; then
        log_info "push skipped: remote already has $branch at ${want:0:12}"
        return 0
    fi
    tmp="$(mktemp -d "${TMPDIR:-/tmp}/loki-push.XXXXXX")" || return 1
    local errf="$tmp/.loki-push-stderr"
    : >"$errf"
    _LOKI_PUSH_ERR=""
    if _e10_git init -q --template= "$tmp" >/dev/null 2>&1 \
        && _e10_git -C "$tmp" fetch -q --no-tags --update-shallow "$dir" \
            "+$src:refs/heads/$branch" >/dev/null 2>>"$errf" \
        && _e10_git -C "$tmp" rev-parse -q --verify "refs/heads/$branch" >/dev/null 2>&1; then
        rc=0
        : >"$errf"
        if [ "${#lopt[@]}" -gt 0 ] && [ "$lease" != create ] && ! _e10_git -C "$tmp" merge-base --is-ancestor "$lease" "refs/heads/$branch" >/dev/null 2>&1; then
            rm -rf "$tmp"
            _LOKI_PUSH_ERR="not a fast-forward of this run's last pushed tip ${lease:0:12}; Loki never rewrites a claimed branch"
            return 7
        fi
        _e10_git -C "$tmp" push -q ${lopt[@]+"${lopt[@]}"} "$origin" "refs/heads/$branch:refs/heads/$branch" 2>>"$errf" || rc=$?
        [ "$rc" -eq 0 ] || _LOKI_PUSH_ERR="push failed: $(_loki_push_err_clean <"$errf")"
    else
        _LOKI_PUSH_ERR="local fetch failed: $(_loki_push_err_clean <"$errf")" # the same step names as _loki_trusted_push
    fi
    rm -rf "$tmp"
    return "$rc"
}

_e10_gh() { _loki_with_github_tokens _loki_run_neutral "$_e10_repo" command gh "$@"; }

# ---- CLAIM-FENCE (ADR-0007 items 1 and 2) -------------------------------------------------------------------------------
# The claim of an issue is its work branch on the remote, created only when absent; every later push is leased on the run's own
# last pushed tip and must be a fast-forward of it. A lease that git refuses is never guessed at: the ref is read again and the
# result is one of landed (the remote is at the pushed commit), lost (the remote is at another commit: someone else holds the
# branch, exit 6) or failed (the remote is unchanged, exit 1). Exit 7: the pushed commit does not descend from the lease.
_e10_sha() { [[ "${1:-}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; }
# Prints the remote tip of <branch>, nothing when the branch does not exist; returns 1 when the remote could not be read.
_e10_remote_tip() {
    local b="$1" out
    git check-ref-format --branch "$b" >/dev/null 2>&1 || return 1
    if [ -n "$_e10_local" ]; then
        out="$(_e10_git ls-remote "$_LOKI_PINNED_ORIGIN" "refs/heads/$b" 2>/dev/null)" || return 1
    else
        out="$(_loki_with_github_tokens _loki_run_neutral "$_e10_repo" env GIT_TERMINAL_PROMPT=0 git ls-remote "$_LOKI_PINNED_ORIGIN" "refs/heads/$b" 2>/dev/null)" || return 1
    fi
    printf '%s\n' "$out" | awk -v r="refs/heads/$b" '$2 == r { print $1; exit }'
}
# _e10_lease_push <dir> <dest-branch> <create|sha> <src-ref>: prints "landed <sha>" (exit 0), "lost <tip>" (exit 6), or fails.
_e10_lease_push() {
    local dir="$1" dest="$2" lease="$3" src="$4" want rc=0 tip
    want="$(_e10_git -C "$dir" rev-parse -q --verify "$src^{commit}" 2>/dev/null)" || want=""
    _e10_sha "$want" || { _LOKI_PUSH_ERR="the source $src is not a commit"; return 1; }
    if [ -n "$_e10_local" ]; then _e10_local_push "$dir" "$dest" "$lease" "$src" || rc=$?
    else _loki_trusted_push _loki_with_github_tokens "$dir" "$dest" "" "$lease" "$src" || rc=$?; fi
    [ "$rc" -ne 7 ] || return 7
    if [ "$rc" -ne 0 ]; then
        # unknown is not lost (a 500 or a timeout may have landed): read the ref again before deciding
        tip="$(_e10_remote_tip "$dest")" || { _LOKI_PUSH_ERR="${_LOKI_PUSH_ERR:-push failed}; the branch could not be read again"; return 1; }
        if [ "$tip" = "$want" ]; then rc=0
        elif [ "$lease" = create ] && [ -n "$tip" ]; then printf 'lost %s\n' "$tip"; return 6
        elif [ "$lease" != create ] && [ "$tip" != "$lease" ]; then
            # the remote is at this run's own earlier push (the process died before the new tip was recorded): the old lease is an
            # ancestor of the remote tip and the remote tip an ancestor of what is pushed now, so lease on the remote tip once
            if [ -n "$tip" ] && [ "${_e10_lease_retried:-0}" = 0 ] && _e10_git -C "$dir" merge-base --is-ancestor "$lease" "$tip" 2>/dev/null && _e10_git -C "$dir" merge-base --is-ancestor "$tip" "$want" 2>/dev/null; then
                _e10_lease_retried=1; _e10_lease_push "$dir" "$dest" "$tip" "$src"; return $?
            fi
            printf 'lost %s\n' "${tip:-none}"; return 6
        else return "$rc"; fi
    fi
    printf 'landed %s\n' "$want"
}
# _LOKI_CLAIM_FENCE="<branch> <sha>" (set by stages/pr.ts on a claimed run only): before a pull request side effect the branch is
# read again; when it is no longer at this run's last pushed tip the run has been taken over and nothing is done (exit 6). A
# branch that cannot be read is not a takeover: the side effect goes on (each one is idempotent: edited in place, never stacked).
_e10_fence() {
    local f="${_LOKI_CLAIM_FENCE:-}" b s tip
    [ -n "$f" ] || return 0
    b="${f%% *}" s="${f#* }"
    _e10_sha "$s" && git check-ref-format --branch "$b" >/dev/null 2>&1 || die "bad _LOKI_CLAIM_FENCE: $f"
    tip="$(_e10_remote_tip "$b")" || { log_warn "fence: $b could not be read again; going on"; return 0; }
    [ "$tip" = "$s" ] || die "fence: $b is at ${tip:-nothing}, not this run's last pushed tip ${s:0:12}: the claim was taken over; no side effect" 6
}

# The one open-PR lookup for push-pr reuse and pr-ready. gh cannot filter --head by owner, so a stranger's fork PR with the
# same branch name would match; select only a same-repo PR from the pinned owner. Prints the URL, or nothing.
_e10_find_pr() {
    local owner="${_e10_repo%%/*}"
    case "$owner" in '' | *[!A-Za-z0-9_.-]*) return 1 ;; esac
    _e10_gh pr list --repo "$_e10_repo" --head "$1" --state open \
        --json url,isCrossRepository,headRepositoryOwner,headRefName,state \
        --jq "[.[] | select(.isCrossRepository == false and .state == \"OPEN\" and (.headRepositoryOwner.login | ascii_downcase) == \"$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')\")] | .[0].url // empty"
}

# Fork mode probe. Prints true, false, or nothing (unknown: gh failed or did not say). Only a literal false means no push
# access; anything else keeps the direct path (fail open, so a gh hiccup never reroutes a push the user could make).
_e10_can_push() { _e10_gh api "repos/$_e10_repo" --jq '.permissions.push' 2>/dev/null | head -n 1; }
_e10_fork_off() { [ "${LOKI_PR_FORK:-}" = "0" ]; }
# Creates or finds the gh user's fork of the pinned repo; prints OWNER/REPO only after gh confirms it is a fork of
# that repo owned by that user. A fork can take a few seconds to appear after the create call.
_e10_fork() {
    local me="$1" fork="" info i
    fork="$(_e10_gh api -X POST "repos/$_e10_repo/forks" --jq .full_name 2>/dev/null | head -n 1)" || fork=""
    [[ "$fork" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
    for i in 1 2 3 4 5 6; do
        info="$(_e10_gh api "repos/$fork" --jq '[(.fork|tostring), (.parent.full_name // ""), .owner.login] | join(" ")' 2>/dev/null)" || info=""
        if [ -n "$info" ]; then
            [ "$(printf '%s' "$info" | tr '[:upper:]' '[:lower:]')" = "$(printf 'true %s %s' "$_e10_repo" "$me" | tr '[:upper:]' '[:lower:]')" ] || return 1
            printf '%s\n' "$fork"
            return 0
        fi
        [ "$i" -lt 6 ] && sleep 2
    done
    return 3 # the fork exists by name but GitHub has not served it yet
}
# Fork-mode twin of _e10_find_pr: the open cross-repo PR whose head is <me>:<branch> (--head matches the branch name
# only; the jq owner filter is what pins it to <me>).
_e10_find_fork_pr() {
    local me="$1"
    case "$me" in '' | *[!A-Za-z0-9_.-]*) return 1 ;; esac
    _e10_gh pr list --repo "$_e10_repo" --head "$2" --state open \
        --json url,isCrossRepository,headRepositoryOwner,headRefName,state \
        --jq "[.[] | select(.isCrossRepository == true and .state == \"OPEN\" and (.headRepositoryOwner.login | ascii_downcase) == \"$(printf '%s' "$me" | tr '[:upper:]' '[:lower:]')\")] | .[0].url // empty"
}

mode="${1:-}"
shift || true
case "$mode" in
    check-origin)
        # The origin validation above already ran and died on a refusal; reaching here means push-pr would accept it.
        exit 0
        ;;
    claim | lease-push)
        # CLAIM-FENCE: only a loki/ branch is ever claimed or leased; the source is a local ref of <repo-dir>, never a remote name.
        if [ "$mode" = claim ]; then [ "$#" -eq 3 ] || die "usage: claim <repo-dir> <loki/branch> <src-ref>"; dir="$1" branch="$2" lease=create src="$3"
        else [ "$#" -eq 4 ] || die "usage: lease-push <repo-dir> <loki/branch> <sha> <src-ref>"; dir="$1" branch="$2" lease="$3" src="$4"; _e10_sha "$lease" || die "lease must be a commit id"; fi
        case "$branch" in loki/?*) git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "invalid branch: $branch" ;; *) die "refusing to $mode a branch outside loki/: $branch" ;; esac
        if [ -z "$_e10_local" ] && [ "$mode" = claim ] && [ "$(_e10_can_push)" = "false" ]; then
            printf 'no push access to %s\n' "$_e10_repo"
            exit 5
        fi
        _e10_rc=0; _e10_out="$(_e10_lease_push "$dir" "$branch" "$lease" "$src")" || _e10_rc=$?
        [ -z "$_e10_out" ] || printf '%s\n' "$_e10_out"
        case "$_e10_rc" in 0 | 6) exit "$_e10_rc" ;; 7) die "$branch: the pushed commit is not a fast-forward of ${lease:0:12}; Loki never rewrites a claimed branch" 7 ;; *) die "$mode of $branch failed${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}" 1 ;; esac
        ;;
    release)
        [ "$#" -eq 2 ] || die "usage: release <loki/branch> <sha>"
        branch="$1" lease="$2"
        case "$branch" in loki/?*) git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "invalid branch: $branch" ;; *) die "refusing to release a branch outside loki/: $branch" ;; esac
        _e10_sha "$lease" || die "lease must be a commit id"
        _e10_tmp="$(mktemp -d "${TMPDIR:-/tmp}/loki-push.XXXXXX")" || die "mktemp failed"
        if [ -n "$_e10_local" ]; then
            _e10_git init -q --template= "$_e10_tmp" >/dev/null 2>&1 && _e10_git -C "$_e10_tmp" push -q "--force-with-lease=refs/heads/$branch:$lease" "$_LOKI_PINNED_ORIGIN" ":refs/heads/$branch" >/dev/null 2>&1
        else
            git init -q --template= "$_e10_tmp" >/dev/null 2>&1 && _loki_with_github_tokens env GIT_TERMINAL_PROMPT=0 git -C "$_e10_tmp" -c core.hooksPath=/dev/null push -q "--force-with-lease=refs/heads/$branch:$lease" "$_LOKI_PINNED_ORIGIN" ":refs/heads/$branch" >/dev/null 2>&1
        fi
        rm -rf "$_e10_tmp"
        _e10_tip="$(_e10_remote_tip "$branch")" || die "release of $branch: the branch could not be read again"
        if [ -z "$_e10_tip" ]; then echo released; exit 0; fi
        [ "$_e10_tip" = "$lease" ] && die "release of $branch failed; it is still at ${lease:0:12}" 1
        printf 'lost %s\n' "$_e10_tip"; exit 6
        ;;
    ref-tip)
        [ "$#" -eq 1 ] || die "usage: ref-tip <branch>"
        _e10_tip="$(_e10_remote_tip "$1")" || die "could not read $1 on the remote" 1
        if [ -n "$_e10_tip" ]; then printf 'tip %s\n' "$_e10_tip"; else echo absent; fi
        ;;
    push-pr)
        [ "$#" -ge 4 ] && [ "$#" -le 11 ] || die "usage: push-pr <repo-dir> <branch> <title> <body-file> [--draft] [--base <branch>] [--lease <sha>] [--src <ref>]"
        dir="$1" branch="$2" title="$3" body="$4" draft=() base=() lease="" src=""
        shift 4
        # MASS-2: --base stacks the PR on a parent slice's branch; a name git would not accept is refused.
        while [ "$#" -gt 0 ]; do
            case "$1" in
                --draft) draft=(--draft); shift ;;
                --base)
                    [ "$#" -ge 2 ] || die "--base needs a branch"
                    case "$2" in -* | '') die "invalid base branch: $2" ;; esac
                    git check-ref-format --branch "$2" >/dev/null 2>&1 || die "invalid base branch: $2"
                    base=(--base "$2"); shift 2 ;;
                --lease) [ "$#" -ge 2 ] && _e10_sha "$2" || die "--lease needs a commit id"; lease="$2"; shift 2 ;;
                --src) [ "$#" -ge 2 ] || die "--src needs a ref"; case "$2" in refs/heads/?*) git check-ref-format "$2" >/dev/null 2>&1 || die "invalid --src: $2" ;; *) die "invalid --src: $2" ;; esac; src="$2"; shift 2 ;;
                *) die "unknown flag: $1" ;;
            esac
        done
        [ -f "$body" ] || die "body file not found: $body"
        [ -z "$lease" ] || case "$branch" in loki/?*) ;; *) die "refusing a leased push to a branch outside loki/: $branch" ;; esac
        # CLAIM-FENCE: a leased push lands, or stops the run with exit 6 (the branch moved: someone else holds it now) or 7 (not a fast-forward).
        _e10_leased() {
            local o rc=0
            o="$(_e10_lease_push "$dir" "$branch" "$lease" "${src:-refs/heads/$branch}")" || rc=$?
            case "$rc" in
                0) return 0 ;;
                6) die "claim lost: $branch is at ${o#lost }, not this run's last pushed tip ${lease:0:12}; another run took it over; nothing was pushed" 6 ;;
                7) die "not pushed: ${src:-refs/heads/$branch} is not a fast-forward of this run's last pushed tip ${lease:0:12}; Loki never rewrites a claimed branch" 7 ;;
                *) die "push refused or failed (rc=$rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}" ;;
            esac
        }
        if [ -n "$_e10_local" ]; then
            if [ -n "$lease" ]; then _e10_leased
            else _e10_local_push "$dir" "$branch" "" "$src" || { _e10_rc=$?; die "push refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; }; fi
            printf 'local://%s#%s\n' "$_LOKI_PINNED_ORIGIN" "$branch"
            exit 0
        fi
        if ! _e10_fork_off && [ "$(_e10_can_push)" = "false" ]; then
            # A stacked parent published in fork mode lives on the fork, not upstream, so an upstream base would not exist.
            [ "${#base[@]}" -eq 0 ] || die "no push access to $_e10_repo: a stacked PR (--base) needs push access there; rerun without LOKI_PR_BASE"
            _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || _e10_me=""
            [[ "$_e10_me" =~ ^[A-Za-z0-9_.-]+$ ]] || die "no push access to $_e10_repo and the gh user could not be resolved for a fork; run gh auth login"
            log_info "no push access to $_e10_repo: creating or reusing the fork under $_e10_me (LOKI_PR_FORK=0 turns this off)"
            _e10_fork_repo="$(_e10_fork "$_e10_me")" || { [ "$?" -eq 3 ] && die "no push access to $_e10_repo: the fork under $_e10_me is still being created on GitHub; rerun to push once it exists"
                die "no push access to $_e10_repo and its fork under $_e10_me could not be created or verified"; }
            log_info "no push access to $_e10_repo: pushing to the fork $_e10_fork_repo"
            _loki_trusted_push _loki_with_github_tokens "$dir" "$branch" "$_e10_fork_repo" "" "$src" || { _e10_rc=$?; die "push to fork $_e10_fork_repo refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; }
            if [ "${#draft[@]}" -gt 0 ]; then
                printf 'fork-only: pushed %s to %s; no draft PR is opened on %s, which you cannot push to. Open one yourself: gh pr create --repo %s --head %s:%s\n' \
                    "$branch" "$_e10_fork_repo" "$_e10_repo" "$_e10_repo" "$_e10_me" "$branch" >&2
                exit 4
            fi
            url="$(_e10_find_fork_pr "$_e10_me" "$branch")" || die "gh pr list failed"
            _e10_pr_state=reused
            if [ -z "$url" ]; then
                _e10_pr_state=created
                url="$(_e10_gh pr create --repo "$_e10_repo" --head "$_e10_me:$branch" --title "$title" --body-file "$body" "${base[@]}")" \
                    || die "gh pr create failed"
                url="$(printf '%s\n' "$url" | tail -n 1)"
            fi
            printf '%s\n' "$_e10_pr_state"
            printf '%s\n' "$url"
            exit 0
        fi
        # RECOVERY: a resumed publish skips the push when the remote branch is already at the local commit.
        _e10_want="$(_e10_git -C "$dir" rev-parse -q --verify "${src:-refs/heads/$branch}" 2>/dev/null)" || _e10_want=""
        _e10_have=""
        case "$branch" in main | master | HEAD) ;; *)
            _e10_have="$(_e10_gh api "repos/$_e10_repo/git/ref/heads/$branch" --jq .object.sha 2>/dev/null)" || _e10_have="" ;;
        esac
        if [ -n "$_e10_want" ] && [ "$_e10_want" = "$_e10_have" ]; then
            log_info "push skipped: remote already has $branch at ${_e10_want:0:12}"
        elif [ -n "$lease" ]; then
            _e10_leased
        else
            _loki_trusted_push _loki_with_github_tokens "$dir" "$branch" "" "" "$src" || { _e10_rc=$?; die "push refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; } # PUSH-REASON: git's own words (credentials cut) ride on the die line
        fi
        url="$(_e10_find_pr "$branch")" || die "gh pr list failed"
        _e10_pr_state=reused
        if [ -z "$url" ]; then
            _e10_pr_state=created
            url="$(_e10_gh pr create --repo "$_e10_repo" --head "$branch" --title "$title" --body-file "$body" "${draft[@]}" "${base[@]}")" \
                || die "gh pr create failed"
            url="$(printf '%s\n' "$url" | tail -n 1)"
        fi
        printf '%s\n' "$_e10_pr_state"  # marker line before the URL: reused (open PR found) or created
        printf '%s\n' "$url"
        ;;
    pr-ready)
        # M-21 N3: a reused wave PR whose units are all PROVEN keeps its old draft state and body; fix both, same pinned origin and tokens as push-pr.
        # #687: a continued draft replaces its body (and title) every run; --keep-draft leaves it a draft when the run did not prove it.
        [ "$#" -ge 4 ] && [ "$#" -le 7 ] || die "usage: pr-ready <repo-dir> <branch> <body-file> <pr-url> [--keep-draft] [--title <title>]"
        branch="$2" body="$3" want_url="$4" keep_draft="" title=()
        shift 4
        while [ "$#" -gt 0 ]; do
            case "$1" in
                --keep-draft) keep_draft=1; shift ;;
                --title) [ "$#" -ge 2 ] && [ -n "$2" ] || die "--title needs a value"; title=(--title "$2"); shift 2 ;;
                *) die "unknown flag: $1" ;;
            esac
        done
        [ -f "$body" ] || die "body file not found: $body"
        git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "invalid branch: $branch"
        case "$branch" in main | master | HEAD) die "refusing to edit a PR for default branch: $branch" ;; esac
        _e10_fence
        [ -z "$_e10_local" ] || { log_info "local origin: no PR to mark ready (no-op)"; exit 0; }
        url="$(_e10_find_pr "$branch")" || die "gh pr list failed"
        [ -n "$url" ] || die "no open PR from $_e10_repo for branch: $branch"
        [ "$url" = "$want_url" ] || die "refusing: PR $want_url is not the pinned-owner PR for $branch ($url)"
        _e10_gh pr edit "$url" --repo "$_e10_repo" --body-file "$body" "${title[@]}" >/dev/null || die "gh pr edit failed"
        [ -n "$keep_draft" ] || { _e10_gh pr ready "$url" --repo "$_e10_repo" >/dev/null || die "gh pr ready failed"; }
        printf '%s\n' "$url"
        ;;
    comment)
        # --update (#765, the deep verify comment): the body's last line must be <!-- loki-deep-verify -->; the one comment by the
        # authenticated gh user carrying that marker is edited in place (the oldest, when earlier releases left several), else one is
        # created. A failed user or comment lookup posts nothing, so a deep verify never stacks a duplicate comment.
        _e10_cupd=""
        [ "${1:-}" != "--update" ] || { _e10_cupd=1; shift; }
        [ "$#" -eq 2 ] || die "usage: comment [--update] <pr-number> <body-file>"
        case "$1" in '' | *[!0-9]*) die "pr number must be digits" ;; esac
        [ -f "$2" ] || die "body file not found: $2"
        _e10_fence
        [ -z "$_e10_local" ] || { log_info "local origin: no PR to comment on (no-op)"; exit 0; }
        if [ -n "$_e10_cupd" ]; then
            [ "$(tail -n 1 -- "$2")" = '<!-- loki-deep-verify -->' ] || die "comment --update: the body must end with <!-- loki-deep-verify -->"
            _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || _e10_me=""
            [ -n "$_e10_me" ] || die "cannot resolve the gh user for the deep verify comment lookup"
            _e10_ids="$(_e10_gh api "repos/$_e10_repo/issues/$1/comments" --paginate \
                --jq ".[] | select(.user.login == \"$_e10_me\") | select(.body | contains(\"<!-- loki-deep-verify -->\")) | .id" 2>/dev/null)" \
                || die "deep verify comment lookup failed"
            _e10_cid="$(printf '%s\n' "$_e10_ids" | head -n 1)"
            case "$_e10_cid" in
                '') _e10_gh pr comment "$1" --repo "$_e10_repo" --body-file "$2" || die "gh pr comment failed" ;;
                *[!0-9]*) die "unexpected comment id" ;;
                *) _e10_gh api -X PATCH "repos/$_e10_repo/issues/comments/$_e10_cid" -F "body=@$2" >/dev/null || die "gh api comment update failed" ;;
            esac
            exit 0
        fi
        _e10_gh pr comment "$1" --repo "$_e10_repo" --body-file "$2" || die "gh pr comment failed"
        ;;
    issue-comment)
        # a FAILED run with no diff (or no remote) has no PR to open; comment on the issue
        # instead so the run's reason is never silently lost. <issue-ref> is owner/repo#N or #N.
        # --update: the status projector. One comment carrying the marker below is edited in place (created when absent),
        # so an issue shows live run state without a new comment per event. Only a comment written by the authenticated
        # gh user counts, and the body file must carry the marker (it is built by the supervisor, never from task text).
        # The PR receipt comment (<!-- loki-receipt -->) uses the same upsert: a PR number is an issue number to the API.
        _e10_upd=""
        [ "${1:-}" != "--update" ] || { _e10_upd=1; shift; }
        [ "$#" -eq 2 ] || die "usage: issue-comment [--update] <issue-ref> <body-file>"
        num="${1##*#}"
        case "$num" in '' | *[!0-9]*) die "cannot extract issue number from: $1" ;; esac
        [ -f "$2" ] || die "body file not found: $2"
        _e10_fence
        [ -z "$_e10_local" ] || { log_info "local origin: no issue to comment on (no-op)"; echo "skipped: local origin"; exit 0; }
        # Status and backstop comments are for a repo the user maintains; on one they cannot push to they would land on
        # someone else's issue. The receipt comment rides the user's own PR and is still posted.
        # The receipt body starts with its marker (receipt_surface.ts); only that first line exempts a comment, so issue
        # text quoting the marker inside a status body cannot. Unlike push-pr this fails closed: a status or backstop
        # comment is posted only when gh confirms push access, since a wrong guess is a public comment on someone's issue.
        if [ "$(head -n 1 -- "$2")" != '<!-- loki-receipt -->' ] && [ "$(_e10_can_push)" != "true" ]; then
            log_info "push access to $_e10_repo not confirmed: not commenting on its issue $num"
            echo "skipped: no push access to $_e10_repo"
            exit 0
        fi
        if [ -n "$_e10_upd" ]; then
            _e10_marker=""
            for _e10_m in '<!-- loki-status -->' '<!-- loki-receipt -->'; do
                if grep -qF -- "$_e10_m" "$2"; then _e10_marker="$_e10_m"; break; fi
            done
            [ -n "$_e10_marker" ] || die "status body must carry <!-- loki-status --> or <!-- loki-receipt -->"
            # ADR-0007: a receipt body may carry its run's key line; the lookup then edits that run's comment only, so each run on a
            # pull request keeps one comment of its own. The id is limited to [A-Za-z0-9._-], so it is safe inside the jq string.
            _e10_key="$_e10_marker"
            if [ "$_e10_marker" = '<!-- loki-receipt -->' ]; then
                _e10_rk="$(grep -m 1 -E '^<!-- loki-receipt-run: [A-Za-z0-9._-]{1,128} -->$' -- "$2" || true)"
                [ -z "$_e10_rk" ] || _e10_key="$_e10_rk"
            fi
            _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || _e10_me=""
            _e10_cid=""
            # A receipt upsert never posts on a failed lookup: that would stack a duplicate and still report success.
            if [ -z "$_e10_me" ] && [ "$_e10_marker" = '<!-- loki-receipt -->' ]; then die "cannot resolve the gh user for the receipt comment lookup"; fi
            if [ -n "$_e10_me" ]; then
                if _e10_ids="$(_e10_gh api "repos/$_e10_repo/issues/$num/comments" --paginate \
                    --jq ".[] | select(.user.login == \"$_e10_me\") | select(.body | contains(\"$_e10_key\")) | .id" 2>/dev/null)"; then
                    _e10_cid="$(printf '%s\n' "$_e10_ids" | head -n 1)"
                elif [ "$_e10_marker" = '<!-- loki-receipt -->' ]; then
                    die "receipt comment lookup failed"
                fi
            fi
            case "$_e10_cid" in
                '')
                    # A PR number is not an issue to `gh issue comment`; the receipt marker only ever rides a PR.
                    if [ "$_e10_marker" = '<!-- loki-receipt -->' ]; then
                        _e10_gh pr comment "$num" --repo "$_e10_repo" --body-file "$2" || die "gh pr comment failed"
                    else
                        _e10_gh issue comment "$num" --repo "$_e10_repo" --body-file "$2" || die "gh issue comment failed"
                    fi
                    ;;
                *[!0-9]*) die "unexpected comment id" ;;
                *) _e10_gh api -X PATCH "repos/$_e10_repo/issues/comments/$_e10_cid" -F "body=@$2" >/dev/null || die "gh api comment update failed" ;;
            esac
            exit 0
        fi
        _e10_gh issue comment "$num" --repo "$_e10_repo" --body-file "$2" || die "gh issue comment failed"
        ;;
    pr-close)
        # ADR-0007 early draft: close this run's own draft when the run ends with nothing to deliver, with one plain comment.
        # Only an open draft by the authenticated gh user on the pinned repository is closed; anything else is left alone.
        [ "$#" -eq 2 ] || die "usage: pr-close <pr-number> <body-file>"
        case "$1" in '' | *[!0-9]*) die "pr-close: not a pull request number: $1" ;; esac
        [ -f "$2" ] || die "body file not found: $2"
        [ -z "$_e10_local" ] || { log_info "local origin: no pull request to close (no-op)"; exit 0; }
        _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || die "cannot resolve the gh user"
        _e10_pr="$(_e10_gh api "repos/$_e10_repo/pulls/$1" --jq '[.state, (.draft // false), .user.login] | @tsv' 2>/dev/null)" || die "pull request lookup failed"
        [ "$_e10_pr" = "$(printf 'open\ttrue\t%s' "$_e10_me")" ] || { log_info "pull request $1 is not an open draft of $_e10_me: left as it is"; exit 0; }
        _e10_gh pr close "$1" --repo "$_e10_repo" --comment "$(cat -- "$2")" >/dev/null || die "gh pr close failed"
        ;;
    pr-draft-open)
        # ADR-0007 pr.draft_early: the claim branch is already on origin (one empty claim commit, so there is nothing for a secret check to
        # read); open the draft from it without pushing anything. Prints created|reused then the URL; local origin and fork mode do nothing.
        [ "$#" -eq 3 ] || die "usage: pr-draft-open <loki/branch> <title> <body-file>"
        branch="$1" title="$2" body="$3"
        case "$branch" in loki/?*) git check-ref-format --branch "$branch" >/dev/null 2>&1 || die "invalid branch: $branch" ;; *) die "refusing a branch outside loki/: $branch" ;; esac
        [ -f "$body" ] || die "body file not found: $body"
        [ -z "$_e10_local" ] || { echo "skipped: local origin"; exit 4; }
        [ "$(_e10_can_push)" = "true" ] || { echo "skipped: push access to $_e10_repo not confirmed"; exit 4; }
        url="$(_e10_find_pr "$branch")" || die "gh pr list failed"
        _e10_pr_state=reused
        if [ -z "$url" ]; then
            _e10_pr_state=created
            url="$(_e10_gh pr create --repo "$_e10_repo" --head "$branch" --title "$title" --body-file "$body" --draft)" || die "gh pr create failed"
            url="$(printf '%s\n' "$url" | tail -n 1)"
        fi
        printf '%s\n' "$_e10_pr_state"
        printf '%s\n' "$url"
        ;;
    status)
        [ "$#" -eq 3 ] || [ "$#" -eq 4 ] || die "usage: status <sha> <state> <description> [context]"
        [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "sha must be 40 lowercase hex characters"
        case "$2" in pending | success | failure | error) ;; *) die "bad state: $2" ;; esac
        _e10_ctx="${4:-loki/deep-verify}"
        case "$_e10_ctx" in loki/deep-verify | loki/receipt) ;; *) die "bad context: $_e10_ctx" ;; esac
        _e10_fence
        [ -z "$_e10_local" ] || { log_info "local origin: no commit status to set (no-op)"; exit 0; }
        _e10_gh api "repos/$_e10_repo/statuses/$1" -f "state=$2" -f "context=$_e10_ctx" \
            -f "description=$3" >/dev/null || die "gh api status failed"
        ;;
    *) die "usage: engine10-push.sh push-pr|pr-ready|comment|issue-comment|pr-close|pr-draft-open|status|claim|lease-push|release|ref-tip ..." ;;
esac
