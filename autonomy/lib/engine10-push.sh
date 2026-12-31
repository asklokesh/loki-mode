#!/usr/bin/env bash
# Loki 10 engine P4 push child (ENGINE.md sections 6 and 7).
#
#   engine10-push.sh push-pr <repo-dir> <branch> <title> <body-file> [--draft] [--base <branch>]
#   engine10-push.sh pr-ready <repo-dir> <branch> <body-file> <pr-url> [--keep-draft] [--title T]   (reused open PR: replace its body (and title), then mark it ready unless --keep-draft; <pr-url> must be the pinned-owner PR)
#   engine10-push.sh check-origin  (exit 0 when the pinned origin is acceptable to push-pr, else the refusal; no network)
#   engine10-push.sh issue-comment [--update [--find]] <issue-ref> <body-file>   (--find posts nothing: present | absent for a comment of this run holding this body)
#   engine10-push.sh pr-close [--ready] <pr-number> <body-file>   (close this user's open draft, with --ready also a ready one, the body as one comment: prints closed | left)
#   engine10-push.sh status  <sha> <pending|success|failure|error> <description> loki/receipt
#   engine10-push.sh claim <issue> <create|sha> <text>   (write the issue's claim, leased on what it is now: landed <sha> | lost <sha> exit 6 | no push access exit 5)
#   engine10-push.sh claim-read <issue>                  (absent | tip <sha> <unix time>, then the claim's text; exit 1 when the remote cannot be read)
#   engine10-push.sh claim-drop <issue> <sha>            (remove the claim only while it is at <sha>: released | lost <sha> exit 6)
#   engine10-push.sh ref-tip <branch>                                   (tip <sha> | absent; exit 1 when the remote cannot be read)
#   engine10-push.sh find-pr <branch>                                   (<OPEN|CLOSED|MERGED> <url> for the newest pull request of this head in every state, or nothing)
#   push-pr also takes [--push-only] (stop after the push: prints pushed) and [--lease <sha>] [--src <ref>]: the push is leased on <sha> (lost exit 6) and <ref> is pushed as <branch>.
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
# The push and gh helpers live below, in this file: the legacy run loop that
# used to own them (autonomy/run.sh) was removed, and this child is their only user.
set -o pipefail

log_warn() { printf 'WARN: %s\n' "$*" >&2; }
log_info() { printf 'INFO: %s\n' "$*" >&2; }
die() { printf 'engine10-push: %s\n' "$1" >&2; exit "${2:-2}"; } # the message only: the exit code is not part of it

# Capture the pin before sourcing: the region resets both variables to "".
_e10_pinned="${_LOKI_ORIGIN_PINNED:-}"
_e10_origin="${_LOKI_PINNED_ORIGIN:-}"

# ---- trusted push and gh helpers (moved here from the removed legacy run loop, which sourced the same region) ----
_LOKI_WITHHELD_TOKENS=""
_LOKI_GIT_CONFIG_COUNT_UNSUPPORTED=""
_LOKI_GH_TOKEN_REAL_HAD=""
_LOKI_GH_TOKEN_REAL_VAL=""
_LOKI_GITHUB_TOKEN_REAL_HAD=""
_LOKI_GITHUB_TOKEN_REAL_VAL=""
_LOKI_GH_ENT_TOKEN_REAL_HAD=""
_LOKI_GH_ENT_TOKEN_REAL_VAL=""
_LOKI_GITHUB_ENT_TOKEN_REAL_HAD=""
_LOKI_GITHUB_ENT_TOKEN_REAL_VAL=""
_LOKI_GH_CONFIG_SCOPED=""
_LOKI_GH_CONFIG_DIR_HAD=""
_LOKI_GH_CONFIG_DIR_OLD=""
_LOKI_GIT_CRED_SCOPED=""
_LOKI_GIT_CONFIG_COUNT_OLD=""
_LOKI_GIT_CONFIG_COUNT_HAD=""
_LOKI_GIT_CRED_INDEX=""
_LOKI_GH_SENTINEL=""
_LOKI_SSH_AUTH_SOCK_HAD=""
_LOKI_SSH_AUTH_SOCK_OLD=""
_LOKI_GIT_SSH_COMMAND_HAD=""
_LOKI_GIT_SSH_COMMAND_OLD=""
_LOKI_SSH_WITHHELD=""
_LOKI_GH_INHERITED=""

# Restore the real value (or absence) of one of the 4 token vars, using the
# per-var _HAD/_VAL pair captured by _loki_gh_capture. Bash has no portable
# array-of-names-by-reference here, so this is spelled out per var rather than
# looped over a dynamic name. Also used by the --bg relaunch path to hand the
# REAL values to the relaunched child (see call site below).
_loki_restore_one_token() {
    local _var="$1" _had="$2" _val="$3"
    if [ -n "$_had" ]; then
        export "$_var=$_val"
    else
        unset "$_var"
    fi
}

# Capture the REAL pre-withhold state exactly once per process: the 4 token
# vars, GH_CONFIG_DIR, and GIT_CONFIG_COUNT. Idempotent via _LOKI_WITHHELD_TOKENS
# as the guard, so a later _loki_gh_apply (called after a trusted command
# restores and re-applies) never re-captures its own sentinel/scoped state as
# if it were the original.
_loki_gh_capture() {
    [ -z "$_LOKI_WITHHELD_TOKENS" ] || return 0
    local _v
    # GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n were introduced in
    # git 2.31.0 (2021-03-15); an older git silently ignores them, leaving the
    # credential.helper reset a no-op with no error -- the exact
    # fail-open-with-no-signal this fix must not have. Detected once per
    # process (not on every apply) from `git --version`; a `git version
    # X.Y.Z` line below 2.31 sets the flag so _loki_withhold_github_tokens can
    # warn once. Ubuntu 24.04 (2.43) and Debian bookworm (2.39), the two base
    # images this project ships (Dockerfile, Dockerfile.sandbox), are both
    # well above this floor; the warning matters for an operator's own older
    # git (e.g. RHEL 8 ships 2.18).
    if command -v git >/dev/null 2>&1; then
        local _gv _gv_major _gv_minor
        _gv="$(git --version 2>/dev/null)"
        case "$_gv" in
            git\ version\ [0-9]*.[0-9]*.*)
                _gv="${_gv#git version }"
                _gv_major="${_gv%%.*}"
                _gv="${_gv#*.}"
                _gv_minor="${_gv%%.*}"
                case "$_gv_major" in *[!0-9]*) _gv_major="" ;; esac
                case "$_gv_minor" in *[!0-9]*) _gv_minor="" ;; esac
                if [ -n "$_gv_major" ] && [ -n "$_gv_minor" ]; then
                    if [ "$_gv_major" -lt 2 ] || { [ "$_gv_major" -eq 2 ] && [ "$_gv_minor" -lt 31 ]; }; then
                        _LOKI_GIT_CONFIG_COUNT_UNSUPPORTED=1
                    fi
                fi
                ;;
        esac
    fi
    # Cross-runtime/nested-`loki start` guard: a bash child spawned by an
    # ALREADY-withheld process (Bun's delegateToBash forwarding
    # {...process.env}, or an agent literally invoking `loki start` inside its
    # own withheld session) inherits the PARENT's sentinel/scoped state as
    # ordinary env vars. Without this guard this process would capture that
    # inherited state as if it were the operator's real original and restore
    # to it for its own trusted calls -- i.e. Loki's own push/PR would use the
    # inherited garbage sentinel instead of a real credential. Detect the
    # sentinel shape (see _LOKI_GH_SENTINEL below) and treat it, and the
    # scoped GH_CONFIG_DIR/credential.helper reset that came with it, as
    # ABSENT rather than as the real original.
    local _inherited_sentinel=""
    case "${GH_TOKEN:-}" in "ghp""_LOKIWITHHELDsentinel"*INVALID) _inherited_sentinel=1 ;; esac # split so a secret scanner never reads a token shape
    # Nested-run rule (BACKLOG 149 round 4): an inherited sentinel means this
    # run was started from INSIDE an already-withheld session -- an agent
    # running `loki start` in its own session, or a build started from the
    # dashboard that start_dashboard spawned after the withhold. Such a run has
    # no real credentials to restore on ANY channel, and reopening any of them
    # for its "trusted" push would hand an agent-chosen repo/branch the
    # operator's credential helper or default SSH keys. So it fails CLOSED on
    # every channel: _loki_gh_restore becomes a no-op and Loki's own push/PR
    # from a nested run runs with the withheld state (and fails). Before this
    # rule the channels disagreed (HTTPS helper chain and default SSH keys
    # reopened, agent socket closed).
    [ -z "$_inherited_sentinel" ] || _LOKI_GH_INHERITED=1
    if [ -n "$_inherited_sentinel" ]; then
        : # GH_TOKEN/GITHUB_TOKEN/GH_ENTERPRISE_TOKEN/GITHUB_ENTERPRISE_TOKEN
          # all get the SAME sentinel per _loki_gh_apply, so one check covers
          # all 4 -- _LOKI_*_REAL_HAD stays unset for each, meaning "restore to
          # absent", not "restore to this garbage value". The same inherited
          # process also had SSH_AUTH_SOCK unset and GIT_SSH_COMMAND=false by
          # this same apply, so _LOKI_SSH_AUTH_SOCK_HAD/_LOKI_GIT_SSH_COMMAND_HAD
          # stay unset too (restore to absent, not to `false`) -- see the SSH
          # capture below, gated on this same flag.
    else
        if [ -n "${GH_TOKEN+x}" ]; then _LOKI_GH_TOKEN_REAL_HAD=1; _LOKI_GH_TOKEN_REAL_VAL="$GH_TOKEN"; fi
        if [ -n "${GITHUB_TOKEN+x}" ]; then _LOKI_GITHUB_TOKEN_REAL_HAD=1; _LOKI_GITHUB_TOKEN_REAL_VAL="$GITHUB_TOKEN"; fi
        if [ -n "${GH_ENTERPRISE_TOKEN+x}" ]; then _LOKI_GH_ENT_TOKEN_REAL_HAD=1; _LOKI_GH_ENT_TOKEN_REAL_VAL="$GH_ENTERPRISE_TOKEN"; fi
        if [ -n "${GITHUB_ENTERPRISE_TOKEN+x}" ]; then _LOKI_GITHUB_ENT_TOKEN_REAL_HAD=1; _LOKI_GITHUB_ENT_TOKEN_REAL_VAL="$GITHUB_ENTERPRISE_TOKEN"; fi
    fi
    # SSH sentinel (BACKLOG 149 round 3): capture the real pre-withhold state
    # of SSH_AUTH_SOCK and GIT_SSH_COMMAND, same inherited-sentinel guard as
    # the token vars above (GIT_SSH_COMMAND=false is this fix's own withheld
    # value, never an operator's real config -- an operator who genuinely
    # wants `false` as their ssh command is not a real scenario worth
    # preserving across the guard).
    if [ -z "$_inherited_sentinel" ]; then
        if [ -n "${SSH_AUTH_SOCK+x}" ]; then _LOKI_SSH_AUTH_SOCK_HAD=1; _LOKI_SSH_AUTH_SOCK_OLD="$SSH_AUTH_SOCK"; fi
        if [ -n "${GIT_SSH_COMMAND+x}" ] && [ "$GIT_SSH_COMMAND" != "false" ]; then
            _LOKI_GIT_SSH_COMMAND_HAD=1
            _LOKI_GIT_SSH_COMMAND_OLD="$GIT_SSH_COMMAND"
        fi
    fi
    for _v in GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN; do
        _LOKI_WITHHELD_TOKENS="${_LOKI_WITHHELD_TOKENS:+$_LOKI_WITHHELD_TOKENS }$_v"
    done
    # An inherited scoped GH_CONFIG_DIR (bash's loki-gh-config.* or the Bun
    # route's loki-gh-config-*) is likewise not the operator's real original.
    # TMPDIR is normalized first: on macOS it ends in "/", so bash's own
    # mktemp path has "//" while Node's tmpdir() (Bun route) strips the slash.
    # Without accepting both, Bun's scoped dir was mistaken for the operator's.
    local _tmp_root="${TMPDIR:-/tmp}"
    _tmp_root="${_tmp_root%/}"
    case "${GH_CONFIG_DIR:-}" in
        "$_tmp_root"/loki-gh-config.* | "$_tmp_root"//loki-gh-config.* \
        | "$_tmp_root"/loki-gh-config-* | "$_tmp_root"//loki-gh-config-*) ;;
        *)
            if [ -n "${GH_CONFIG_DIR+x}" ]; then
                _LOKI_GH_CONFIG_DIR_HAD=1
                _LOKI_GH_CONFIG_DIR_OLD="$GH_CONFIG_DIR"
            fi
            ;;
    esac
    # An inherited credential.helper reset: if the sentinel was inherited AND
    # the LAST GIT_CONFIG_KEY/VALUE pair is exactly this fix's reset
    # (credential.helper=""), treat the count as if that pair were never
    # added -- i.e. capture the state BENEATH it as the real original, so
    # restore correctly removes only the inherited pair rather than an
    # operator-configured one at the same index.
    if [ -n "${GIT_CONFIG_COUNT:-}" ] && [ "${GIT_CONFIG_COUNT}" -eq "${GIT_CONFIG_COUNT}" ] 2>/dev/null; then
        local _n=$((GIT_CONFIG_COUNT - 1)) _last_key_var _last_val_var
        _last_key_var="GIT_CONFIG_KEY_${_n}"
        _last_val_var="GIT_CONFIG_VALUE_${_n}"
        if [ -n "$_inherited_sentinel" ] && [ "$_n" -ge 0 ] \
            && [ "${!_last_key_var:-}" = "credential.helper" ] && [ -z "${!_last_val_var:-}" ]; then
            if [ "$_n" -gt 0 ]; then
                _LOKI_GIT_CONFIG_COUNT_HAD=1
                _LOKI_GIT_CONFIG_COUNT_OLD="$_n"
            fi
            _LOKI_GIT_CRED_INDEX="$_n"
        else
            _LOKI_GIT_CONFIG_COUNT_HAD=1
            _LOKI_GIT_CONFIG_COUNT_OLD="$GIT_CONFIG_COUNT"
            _LOKI_GIT_CRED_INDEX="$GIT_CONFIG_COUNT"
        fi
    else
        _LOKI_GIT_CRED_INDEX=0
    fi
    # Fixed for the process lifetime once captured, so restore-then-reapply
    # (the trusted-call cycle) always re-exports the SAME sentinel rather than
    # minting a new one that a caller mid-command could not have seen.
    # Alphanumeric-only after the ghp_ prefix (no underscores): matches the
    # real gh token shape and the existing token-redaction regex in
    # autonomy/lib/proof_redact.py (gh[pousr]_[A-Za-z0-9]{20,}), so if this
    # sentinel ever leaked into a proof/receipt artifact it would still be
    # caught by the existing redaction filter rather than passing it by shape.
    _LOKI_GH_SENTINEL="ghp""_LOKIWITHHELDsentinel$$${RANDOM}${RANDOM}INVALID" # split so a secret scanner never reads a token shape
}

# Unconditionally (re-)export the withheld/scoped state. Never captures --
# _loki_gh_capture must run first. Silent: callers that want the one-time
# operator-facing log line print it themselves.
_loki_gh_apply() {
    export GH_TOKEN="$_LOKI_GH_SENTINEL" GITHUB_TOKEN="$_LOKI_GH_SENTINEL" \
        GH_ENTERPRISE_TOKEN="$_LOKI_GH_SENTINEL" GITHUB_ENTERPRISE_TOKEN="$_LOKI_GH_SENTINEL"
    if [ -z "$_LOKI_GH_CONFIG_SCOPED" ]; then
        local _empty_cfg
        _empty_cfg="$(mktemp -d "${TMPDIR:-/tmp}/loki-gh-config.XXXXXX" 2>/dev/null)" || _empty_cfg=""
        [ -n "$_empty_cfg" ] && _LOKI_GH_CONFIG_SCOPED="$_empty_cfg"
    fi
    [ -n "$_LOKI_GH_CONFIG_SCOPED" ] && export GH_CONFIG_DIR="$_LOKI_GH_CONFIG_SCOPED"
    export "GIT_CONFIG_KEY_${_LOKI_GIT_CRED_INDEX}=credential.helper"
    export "GIT_CONFIG_VALUE_${_LOKI_GIT_CRED_INDEX}="
    export GIT_CONFIG_COUNT=$((_LOKI_GIT_CRED_INDEX + 1))
    _LOKI_GIT_CRED_SCOPED=1
    # SSH sentinel (BACKLOG 149 round 3): no reachable SSH agent, and any
    # ssh-transport git operation fails closed via GIT_SSH_COMMAND=false
    # (env var, so it overrides any core.sshCommand -- see the header comment
    # above _LOKI_WITHHELD_TOKENS for the git-docs citation).
    unset SSH_AUTH_SOCK
    export GIT_SSH_COMMAND=false
    _LOKI_SSH_WITHHELD=1
    if command -v gh >/dev/null 2>&1; then
        # Repo read as data BEFORE the credentials come back; gh then runs
        # from / (round 5: gh's own git calls must not load the agent's repo
        # config while holding the real credentials).
        gh() {
            local _gh_repo
            _gh_repo="$(_loki_trusted_repo)"
            _loki_with_github_tokens _loki_run_neutral "$_gh_repo" command gh "$@"
        }
    fi
}

# Put back the REAL pre-withhold state around one trusted command. A no-op in
# a run that inherited the sentinel: there is no real state to put back, and
# the nested-run rule in _loki_gh_capture is to fail closed on every channel.
_loki_gh_restore() {
    [ -z "$_LOKI_GH_INHERITED" ] || return 0
    _loki_restore_one_token GH_TOKEN "$_LOKI_GH_TOKEN_REAL_HAD" "$_LOKI_GH_TOKEN_REAL_VAL"
    _loki_restore_one_token GITHUB_TOKEN "$_LOKI_GITHUB_TOKEN_REAL_HAD" "$_LOKI_GITHUB_TOKEN_REAL_VAL"
    _loki_restore_one_token GH_ENTERPRISE_TOKEN "$_LOKI_GH_ENT_TOKEN_REAL_HAD" "$_LOKI_GH_ENT_TOKEN_REAL_VAL"
    _loki_restore_one_token GITHUB_ENTERPRISE_TOKEN "$_LOKI_GITHUB_ENT_TOKEN_REAL_HAD" "$_LOKI_GITHUB_ENT_TOKEN_REAL_VAL"
    if [ -n "$_LOKI_GH_CONFIG_DIR_HAD" ]; then
        export GH_CONFIG_DIR="$_LOKI_GH_CONFIG_DIR_OLD"
    else
        unset GH_CONFIG_DIR
    fi
    if [ -n "$_LOKI_GIT_CONFIG_COUNT_HAD" ]; then
        export GIT_CONFIG_COUNT="$_LOKI_GIT_CONFIG_COUNT_OLD"
    else
        unset GIT_CONFIG_COUNT
    fi
    unset "GIT_CONFIG_KEY_${_LOKI_GIT_CRED_INDEX}" "GIT_CONFIG_VALUE_${_LOKI_GIT_CRED_INDEX}"
    # SSH sentinel restore: give the trusted command back the real SSH agent
    # and ssh command, so Loki's own push/PR still works over an SSH origin.
    _loki_restore_one_token SSH_AUTH_SOCK "$_LOKI_SSH_AUTH_SOCK_HAD" "$_LOKI_SSH_AUTH_SOCK_OLD"
    _loki_restore_one_token GIT_SSH_COMMAND "$_LOKI_GIT_SSH_COMMAND_HAD" "$_LOKI_GIT_SSH_COMMAND_OLD"
}

_LOKI_GH_TRUSTED_DEPTH=0

# Reentrancy: a trusted function (create_session_pr) calls `gh` directly one
# or more times; since the gh() wrapper (_loki_gh_apply) IS
# _loki_with_github_tokens, each of those calls re-enters this function while
# the OUTER call is still in progress. Without depth tracking, the FIRST
# nested `gh` call's own apply-on-exit would re-scope the environment before
# the outer caller's second `gh` call (or any bare `git` call) runs, breaking
# it silently -- caught in this session before landing: create_session_pr
# calls `gh pr list` then `gh pr create`, and the nested apply between them
# would have handed the second call sentineled/scoped state instead of real
# credentials. Only the OUTERMOST call restores on entry and re-applies on
# exit; a nested call finds the depth already > 0 and is a pure passthrough
# (real credentials are already in place from the outer restore).
_loki_with_github_tokens() {
    local _rc=0 _outermost=0
    if [ "$_LOKI_GH_TRUSTED_DEPTH" -eq 0 ]; then
        _outermost=1
        if [ -n "$_LOKI_WITHHELD_TOKENS" ]; then
            _loki_gh_restore
        fi
    fi
    _LOKI_GH_TRUSTED_DEPTH=$((_LOKI_GH_TRUSTED_DEPTH + 1))
    "$@" || _rc=$?
    _LOKI_GH_TRUSTED_DEPTH=$((_LOKI_GH_TRUSTED_DEPTH - 1))
    if [ "$_outermost" -eq 1 ] && [ -n "$_LOKI_WITHHELD_TOKENS" ]; then
        _loki_gh_apply
    fi
    return "$_rc"
}

#-------------------------------------------------------------------------------
# BACKLOG 149 round 5: a credentialed git or gh process never loads the agent's
# repo config.
#
# _loki_with_github_tokens hands the real credentials back for one command. If
# that command is `git push` run inside the agent's working tree, git loads the
# agent-writable repo config first: .git/hooks/pre-push, core.hooksPath,
# core.sshCommand, a repo-local credential.helper, core.fsmonitor,
# url.insteadOf/pushInsteadOf, include/includeIf. Two reviewers reproduced a
# planted pre-push hook reading the real GH_TOKEN and SSH_AUTH_SOCK, and
# `git credential fill` returning the operator's password. `-c
# core.hooksPath=/dev/null` alone does not stop core.sshCommand, and a list of
# per-key overrides would have to stay complete forever.
#
# So the credentialed step never runs with that config loaded:
#   - push: read remote.origin.url as DATA (no credentials), accept only a
#     github.com https/ssh URL, fetch the branch into a fresh Loki-owned repo
#     (the fetch runs upload-pack in the agent repo WITHOUT credentials), then
#     push from that repo with the credentials restored.
#   - gh: run from / with GH_REPO set to the validated origin, so gh's own git
#     calls find no repository. An explicit --repo/-R still overrides GH_REPO.
# The operator's global/system git config still loads (it holds the real
# credential helper); an agent that can write ~/.gitconfig is a same-user
# filesystem residual, disclosed in the header above.
#-------------------------------------------------------------------------------

# The GitHub server this run pushes to: github.com, or a company's own named by GH_HOST in the
# environment this child was started with (#996), which no provider session can change. A value that is
# not a plain host name is refused where it is used. git and gh get their credentials for this host only.
_loki_github_host() {
    local _h
    _h="$(printf '%s' "${GH_HOST:-github.com}" | tr '[:upper:]' '[:lower:]')"
    [[ "$_h" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$ ]] || return 1
    printf '%s' "$_h"
}

# Echo OWNER/REPO for an origin URL on that server, else fail. Accepted forms (HOST is that server):
# https://HOST/O/R[.git][/], git@HOST:O/R[.git][/],
# ssh://git@HOST/O/R[.git][/], host matched case-insensitively. Anything
# else (other hosts, SSH host aliases such as github.com-work, embedded
# credentials, extra path segments, odd characters) is rejected;
# _loki_origin_refusal says why.
_loki_github_repo_from_url() {
    local _u="${1:-}" _lc _pre _p _host _name
    _host="$(_loki_github_host)" || return 1
    _name="${_host%%:*}"
    _lc="$(printf '%s' "$_u" | tr '[:upper:]' '[:lower:]')"
    case "$_lc" in
        "https://$_host/"*) _pre="https://$_host/" ;;
        "git@$_name:"*) _pre="git@$_name:" ;;
        "ssh://git@$_name/"*) _pre="ssh://git@$_name/" ;;
        *) return 1 ;;
    esac
    _p="${_u:${#_pre}}"
    _p="${_p%/}"
    _p="${_p%.git}"
    case "$_p" in
        */*/* | /* | */ | */.* | .* | *..* | *[!A-Za-z0-9._/-]*) return 1 ;;
        ?*/?*) printf '%s\n' "$_p" ;;
        *) return 1 ;;
    esac
}

# One line saying why an origin is refused. Never echoes the URL itself (it
# may carry embedded credentials).
_loki_origin_refusal() {
    local _lc _host
    _host="$(_loki_github_host)" || { echo "GH_HOST is not a host name"; return 0; }
    _lc="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
    if [ "$_host" != "github.com" ] && [ -n "$_lc" ]; then
        echo "origin is not a plain https or ssh OWNER/REPO address on $_host, the GitHub server GH_HOST names (embedded credentials, another host or extra path segments are refused)"
        return 0
    fi
    case "$_lc" in
        '') echo "this repository has no origin remote" ;;
        *@github.com[!:/]*|*://github.com[!/]*|*@github.com[!:/]*:*)
            echo "origin uses an SSH host alias or look-alike of github.com (for example github.com-work from ~/.ssh/config); Loki pushes only to a literal github.com origin, so the push never depends on agent-editable ssh config" ;;
        *github.com*)
            echo "origin names github.com but is not a plain https or ssh OWNER/REPO URL (embedded credentials, extra path segments or unusual characters are refused)" ;;
        *)
            echo "origin is not on github.com; for your own GitHub server name it: loki start --host HOST (docs/server-hosted-github.md); for a GitLab or Forgejo server: loki doctor --repo --name-host gitlab (or forgejo)" ;;
    esac
}

# Origin pin (round 6, reviewer F1): the agent could otherwise repoint origin
# at another github.com repository and have Loki push its branch there with
# the operator's credentials. Loki never changes origin itself, so the value
# recorded before the first iteration (possibly "no origin") is the only one
# a trusted push accepts. Recorded once per process.
_LOKI_ORIGIN_PINNED=""
_LOKI_PINNED_ORIGIN=""
_loki_pin_origin() {
    [ -z "$_LOKI_ORIGIN_PINNED" ] || return 0
    _LOKI_PINNED_ORIGIN="$(git -C "${TARGET_DIR:-.}" config --get remote.origin.url 2>/dev/null || true)"
    _LOKI_ORIGIN_PINNED=1
}

# OWNER/REPO of TARGET_DIR's origin, read as data, or nothing.
_loki_trusted_repo() {
    _loki_github_repo_from_url "$(git -C "${TARGET_DIR:-.}" config --get remote.origin.url 2>/dev/null)" 2>/dev/null || true
}

# _loki_run_neutral <owner/repo|""> <cmd...>: run cmd from / so no repository
# (and so no repo config) is discovered, with GH_REPO naming the repo for gh.
# A subshell, so functions stay callable; callers pass `command gh` to reach
# the binary.
_loki_run_neutral() {
    local _repo="$1"
    shift
    (
        cd / || exit 1
        unset GIT_DIR GIT_WORK_TREE
        if [ -n "$_repo" ] && [ -z "${GH_REPO:-}" ]; then
            export GH_REPO="$_repo"
        fi
        "$@"
    )
}

# PUSH-REASON: the last few stderr lines of a failed git step, for the die
# message and the receipt note (the last 4 lines, the "To <url>" line left
# out, so a remote's own "remote:" reason is kept). Credentials never pass: URL userinfo is cut,
# GitHub token shapes and authorization values are masked, control characters
# are dropped. Reads stdin; prints one line, at most 400 characters.
_loki_push_err_clean() {
    local _t
    _t="$(LC_ALL=C tr -d '\000-\010\013-\037\177' | LC_ALL=C sed -E \
        -e 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]]*@#\1#g' \
        -e 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/[redacted]/g' \
        -e 's/((x-access-token|[Aa]uthorization|[Tt]oken|[Pp]assword)[\"]?[:=] ?|([Bb]earer|[Bb]asic) )[^[:space:]\"]+/\1[redacted]/g' \
        | awk 'NF && !/^To / { sub(/^[ \t]+/, ""); sub(/[ \t]+$/, ""); l[++n] = $0 } END { s = n > 4 ? n - 3 : 1; for (i = s; i <= n; i++) printf "%s%s", (i > s ? " | " : ""), l[i] }')"
    [ -n "$_t" ] || _t="git gave no error text"
    printf '%s' "${_t:0:400}"
}
_LOKI_PUSH_ERR=""
_loki_push_refused() { _LOKI_PUSH_ERR="$1"; log_warn "$1"; }

# _loki_trusted_push <runner> <repo-dir> <branch>: push <branch> of the agent
# repo to its github.com origin without loading the agent repo's config in
# the credentialed process. <runner> is the credential re-grant wrapper
# (_loki_with_github_tokens, or on_run_complete's timed _loki_net). The agent
# repo's branch gets no upstream set (it did with `push -u`); nothing reads it.
# Optional <dest> OWNER/REPO (engine10-push.sh fork mode): the pinned origin is
# still validated, then the push goes to https://HOST/<dest>.git, a fork
# the push child resolved from gh and checked, never a value from the tree.
# CLAIM-FENCE (ADR-0007 item 1, push-pr --lease): a 40 or 64 hex <lease> pushes
# only when the remote branch is at that commit AND the pushed commit descends
# from it (a fast-forward: --force-with-lease alone would allow a rewrite, so
# the ancestry is checked first; refused rc 7).
# A refused leased push is not retried here: the caller re-reads the ref.
# Optional <src> is the local ref pushed as <branch> (default refs/heads/<branch>).
# Callers that pass neither get exactly the earlier push.
_loki_trusted_push() {
    local _runner="$1" _dir="$2" _branch="$3" _dest="${4:-}" _lease="${5:-}" _src="${6:-}" _url _tmp _rc=1 _errf _lopt=()
    _LOKI_PUSH_ERR=""
    _dir="$(cd "$_dir" 2>/dev/null && pwd -P)" || { _LOKI_PUSH_ERR="the repository directory could not be opened"; return 1; }
    git check-ref-format --branch "$_branch" >/dev/null 2>&1 || { _LOKI_PUSH_ERR="'$_branch' is not a valid branch name"; return 1; }
    [ -n "$_src" ] || _src="refs/heads/$_branch"
    case "$_src" in refs/heads/*) git check-ref-format "$_src" >/dev/null 2>&1 || { _LOKI_PUSH_ERR="'$_src' is not a valid source ref"; return 1; } ;; *) _LOKI_PUSH_ERR="'$_src' is not a branch"; return 1 ;; esac
    case "$_lease" in
        '') ;;
        *) [[ "$_lease" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || { _LOKI_PUSH_ERR="lease '$_lease' is not a commit id"; return 1; }
           _lopt=("--force-with-lease=refs/heads/$_branch:$_lease") ;;
    esac
    _url="$(git -C "$_dir" config --get remote.origin.url 2>/dev/null)" || _url=""
    if ! _loki_github_repo_from_url "$_url" >/dev/null; then
        _loki_push_refused "Not pushing branch '$_branch': $(_loki_origin_refusal "$_url")."
        return 2
    fi
    if [ -n "$_LOKI_ORIGIN_PINNED" ] && [ "$_url" != "$_LOKI_PINNED_ORIGIN" ]; then
        _loki_push_refused "Not pushing branch '$_branch': origin changed during the run (it was $(_loki_github_repo_from_url "$_LOKI_PINNED_ORIGIN" 2>/dev/null || echo "not a GitHub repository") when the run started). Loki does not push to a destination the agent could have chosen."
        return 2
    fi
    # never push a default branch, for every caller (on_run_complete,
    # create_session_pr): the branch name can come from agent-writable state.
    # The default branch is resolved for the origin just validated (the pinned
    # one when pinned), gh run from / with an explicit OWNER/REPO. An
    # unresolvable default branch refuses: fail closed.
    local _repo _def=""
    case "$_branch" in
        main|master|HEAD)
            _loki_push_refused "Not pushing branch '$_branch': Loki never pushes directly to a default branch."
            return 2 ;;
    esac
    _repo="$(_loki_github_repo_from_url "$_url")"
    local _origin_url="$_url"
    if [ -n "$_dest" ]; then
        if ! _loki_github_repo_from_url "https://$(_loki_github_host)/${_dest}.git" >/dev/null; then
            _loki_push_refused "Not pushing branch '$_branch': fork destination '$_dest' is not a plain OWNER/REPO."
            return 2
        fi
        _repo="$_dest" _url="https://$(_loki_github_host)/${_dest}.git"
    fi
    _def="$(_loki_run_neutral "$_repo" "$_runner" gh repo view "$_repo" --json defaultBranchRef --jq '.defaultBranchRef.name' 2>/dev/null)" || _def=""
    if [ -z "$_def" ]; then
        _loki_push_refused "Not pushing branch '$_branch': could not resolve the default branch of $_repo, and Loki never risks a direct push to it."
        return 2
    fi
    if [ "$_branch" = "$_def" ]; then
        _loki_push_refused "Not pushing branch '$_branch': it is the default branch of $_repo, and Loki never pushes directly to the default branch."
        return 2
    fi
    # FC-TRUSTED-PUSH-PARTIAL-CLONE: a partial agent clone (extensions.partialclone,
    # or a remote.<n>.promisor true/yes/on/1 on newer git; both read as data)
    # holds objects it never downloaded, and upload-pack does not lazy-fetch
    # them, so the branch fetch below dies. Seed the temp repo with the
    # validated origin (_origin_url, captured before a fork _dest overwrites
    # _url) as a promisor remote and fetch its refs first. The agent pack is
    # thin (deltas against blobs the temp repo only knows by id), so the client
    # lazy-fetches those delta bases from loki-base during the agent fetch: that
    # fetch therefore runs under "$_runner" too. The credentials stay on the
    # client side only: the agent-dir upload-pack, the one process that reads
    # agent config, is started through `env -i` with no credentials, no helper
    # config, no HOME and no lazy fetch. GIT_TERMINAL_PROMPT=0 so a refused
    # token never waits on a username. Non-partial repos skip all of this.
    local _partial="" _up=""
    if [ -n "$(git -C "$_dir" config --get extensions.partialclone 2>/dev/null)" ] \
        || git -C "$_dir" config --get-regexp '^remote\..*\.promisor$' 2>/dev/null | grep -Eqi ' (true|yes|on|1)$'; then
        _partial=1
        _up="/usr/bin/env -i PATH=/usr/bin:/bin GIT_NO_LAZY_FETCH=1 $(printf '%q' "$(command -v git)") upload-pack"
    fi
    # PUSH-RETRY: a failed fetch or push (a network or server error; every
    # refusal above returned 2 before this point) is made once more, from a
    # fresh temporary repository, after a pause. A failed mktemp or init, or a
    # branch the local fetch did not bring, is not retried: a second try meets
    # the same thing. PUSH-REASON: _LOKI_PUSH_ERR names the step that failed
    # (mktemp, init, origin fetch, local fetch, branch missing after fetch,
    # push) with git's own words, cleaned of credentials.
    local _try _step _wait="${LOKI_PUSH_RETRY_S:-5}"
    case "$_wait" in '' | *[!0-9]*) _wait=5 ;; esac
    [ "$_wait" -le 60 ] || _wait=60
    for _try in 1 2; do
        _rc=1 _step=""
        _tmp="$(mktemp -d "${TMPDIR:-/tmp}/loki-push.XXXXXX")" || { _LOKI_PUSH_ERR="mktemp failed: could not create a temporary directory for the push"; log_warn "Not pushing branch '$_branch': $_LOKI_PUSH_ERR"; return 1; }
        # every git step writes its stderr here (a file in the fresh repo's
        # work tree, never committed or pushed)
        _errf="$_tmp/.loki-push-stderr"
        : >"$_errf"
        # --update-shallow: a shallow agent repo's history ends in shallow roots,
        # which a plain fetch rejects while still exiting 0. The rev-parse makes a
        # silently empty fetch fail here instead of at the push.
        if ! git init -q --template= "$_tmp" >/dev/null 2>>"$_errf"; then
            _step=init
        elif [ -n "$_partial" ] && ! {
                git -C "$_tmp" config core.repositoryformatversion 1 \
                && git -C "$_tmp" config extensions.partialclone loki-base \
                && git -C "$_tmp" config remote.loki-base.url "$_origin_url" \
                && git -C "$_tmp" config remote.loki-base.promisor true \
                && git -C "$_tmp" config remote.loki-base.partialclonefilter blob:none \
                && GIT_TERMINAL_PROMPT=0 "$_runner" git -C "$_tmp" fetch -q --no-tags --filter=blob:none loki-base "+refs/heads/*:refs/remotes/loki-base/*" >/dev/null 2>>"$_errf"; }; then
            _step="origin fetch"
        elif ! { if [ -n "$_partial" ]; then
                GIT_TERMINAL_PROMPT=0 "$_runner" git -C "$_tmp" fetch -q --no-tags --update-shallow --upload-pack "$_up" "$_dir" "+$_src:refs/heads/$_branch" >/dev/null 2>>"$_errf"
            else
                git -C "$_tmp" fetch -q --no-tags --update-shallow "$_dir" "+$_src:refs/heads/$_branch" >/dev/null 2>>"$_errf"
            fi; }; then
            _step="local fetch"
        elif ! git -C "$_tmp" rev-parse -q --verify "refs/heads/$_branch" >/dev/null 2>&1; then
            _step="branch missing after fetch"
        elif [ "${#_lopt[@]}" -gt 0 ] && ! git -C "$_tmp" merge-base --is-ancestor "$_lease" "refs/heads/$_branch" >/dev/null 2>&1; then
            rm -rf "$_tmp"
            _loki_push_refused "Not pushing branch '$_branch': it is not a fast-forward of this run's last pushed tip ${_lease:0:12}; Loki never rewrites a claimed branch."
            return 7
        else
            _rc=0
            # `-C "$_tmp"`: git starts repository discovery in the fresh repo, so
            # the agent repo is never found, whatever the caller's cwd.
            "$_runner" git -C "$_tmp" push -q ${_lopt[@]+"${_lopt[@]}"} "$_url" "refs/heads/$_branch:refs/heads/$_branch" 2>>"$_errf" || { _rc=$?; _step=push; }
        fi
        [ -z "$_step" ] || _LOKI_PUSH_ERR="$_step failed: $(_loki_push_err_clean <"$_errf")"
        rm -rf "$_tmp"
        if [ -z "$_step" ]; then _LOKI_PUSH_ERR=""; return 0; fi
        [ "$_step" != push ] || [ "${#_lopt[@]}" -eq 0 ] || break # a leased push is never retried blindly: the caller re-reads the ref
        case "$_step" in "origin fetch" | "local fetch" | push) ;; *) break ;; esac
        if [ "$_try" = 1 ]; then
            log_warn "Push of branch '$_branch' failed ($_LOKI_PUSH_ERR). Trying once more in ${_wait}s."
            sleep "$_wait"
        fi
    done
    log_warn "Push of branch '$_branch' failed: $_LOKI_PUSH_ERR"
    return "$_rc"
}

_loki_withhold_github_tokens() {
    local _v _held=""
    # Before any provider runs, so the pin is the operator's origin, not one
    # an agent set. Also under the opt-out: it guards the push destination.
    _loki_pin_origin
    # Operator opt-out (exact value 1): keep the earlier behavior, where the
    # agent inherits the token and the real gh config. That is a Rule of Two
    # exposure, so say so. No GH_CONFIG_DIR/credential.helper scoping under
    # the opt-out either -- the point of this knob is the old, fully-inherited
    # behavior.
    if [ "${LOKI_ALLOW_AGENT_GITHUB_TOKEN:-}" = "1" ]; then
        for _v in GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN; do
            [ -n "${!_v:-}" ] && _held="${_held:+$_held }$_v"
        done
        [ -z "$_held" ] || printf '%s\n' "WARNING: LOKI_ALLOW_AGENT_GITHUB_TOKEN=1: the agent session holds the GitHub token ($_held); an injected prompt can push with it (Rule of Two exposure)." >&2
        return 0
    fi
    local _first_time=""
    [ -n "$_LOKI_WITHHELD_TOKENS" ] || _first_time=1
    # gh documents (`gh help environment`) that an env token "takes precedence
    # over previously stored credentials", so a garbage-but-present value
    # makes gh's own resolution (both `gh auth token` and `gh auth
    # git-credential`, the latter reachable directly by git's
    # credential.helper) return the garbage value instead of falling through
    # to a keyring/hosts.yml lookup. GH_CONFIG_DIR stays scoped to a fresh
    # empty dir (the plaintext-hosts.yml-read case). credential.helper is
    # additionally reset to empty (gitcredentials(7)): this is git-invoked,
    # not gh-mediated, so the sentinel does not reach a plain
    # osxkeychain/libsecret helper on its own.
    _loki_gh_capture
    _loki_gh_apply
    if [ -n "$_first_time" ]; then
        if [ -n "$_LOKI_GH_INHERITED" ]; then
            printf '%s\n' "WARNING: this run was started from inside an already-withheld Loki session (inherited Rule of Two sentinel). It has no real GitHub or SSH credentials to restore, so its own push and PR steps will fail closed. Start builds that need to push from a normal shell." >&2
        else
            log_info "Withheld from agent sessions (Rule of Two): $_LOKI_WITHHELD_TOKENS (sentineled, not merely unset), gh config store, git credential.helper, SSH agent (SSH_AUTH_SOCK unset, GIT_SSH_COMMAND=false). Loki's own push and PR steps still use the real credentials."
        fi
        if [ -n "$_LOKI_GIT_CONFIG_COUNT_UNSUPPORTED" ]; then
            printf '%s\n' "WARNING: git < 2.31 detected -- GIT_CONFIG_COUNT/GIT_CONFIG_KEY/GIT_CONFIG_VALUE (used to reset credential.helper) are silently ignored on this git version. The git-invoked credential-helper bypass (BACKLOG 149 round 2) is NOT closed on this host; upgrade git to 2.31+ to close it. The GH_TOKEN-family sentinel, GH_CONFIG_DIR scoping, and the SSH_AUTH_SOCK/GIT_SSH_COMMAND withhold above are unaffected and still apply (GIT_SSH_COMMAND is a plain env var, not a GIT_CONFIG_* mechanism, so it needs no version floor)." >&2
        fi
    fi
}
# ---- end of the trusted push helpers ----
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
    case "$src" in refs/heads/*) git check-ref-format "$src" >/dev/null 2>&1 || return 1 ;; *) return 1 ;; esac
    case "$lease" in '') ;; *) _e10_sha "$lease" || return 1; lopt=("--force-with-lease=refs/heads/$branch:$lease") ;; esac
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
        if [ "${#lopt[@]}" -gt 0 ] && ! _e10_git -C "$tmp" merge-base --is-ancestor "$lease" "refs/heads/$branch" >/dev/null 2>&1; then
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

# ---- WHY A PUBLISH FAILED, AS ONE CLASS (#229) ---------------------------------------------------------------------------
# policy: the host or the repository refuses it by a rule. auth: no login, or one that may not. no-diff: nothing to open a pull request for.
# rate-limit, network: worth another try. other: none of these. Read from what the host answers in a fixed form (an HTTP status, a header, a GraphQL
# or validation error, git's own "[remote rejected]" line, gh's exit code 4 for no login), and printed on stdout as "publish-class: <class>".
_e10_class_of_push() { # <git's words, credentials cut>
    local out rc=0
    case "$1" in
        *"could not resolve the default branch"*) # Loki's own guard could not read the repository: the class is why
            out="$(_e10_gh api --include "repos/$_e10_repo" 2>/dev/null)" || rc=$?
            _e10_class_of_answer "$rc" "$out" ;;
        *"[remote rejected]"* | *"GH006"* | *"GH013"* | *"not pushing"* | *"Not pushing"*) echo policy ;;
        *"returned error: 429"* | *"HTTP 429"*) echo rate-limit ;;
        *"returned error: 401"* | *"returned error: 403"* | *"HTTP 401"* | *"HTTP 403"* | *"Authentication failed"* | *"could not read Username"* | *"Permission to "*" denied"* | *"Permission denied (publickey"*) echo auth ;;
        *"returned error: 5"* | *"HTTP 5"* | *"Could not resolve host"* | *"Failed to connect"* | *"Connection "* | *"timed out"* | *"Operation timed out"* | *"unable to access"* | *"early EOF"* | *"hung up unexpectedly"*) echo network ;;
        *) echo other ;;
    esac
}
_e10_class_of_answer() { # <gh exit code> <the answer of gh api --include: status line, headers, body>
    local rc="$1" text="$2" code low
    code="$(printf '%s\n' "$text" | sed -nE 's#^HTTP/[0-9.]+ ([0-9]{3}).*#\1#p' | tail -n 1)"
    low="$(printf '%s' "$text" | tr '[:upper:]' '[:lower:]')"
    case "$code" in
        '') if [ "$rc" = 4 ]; then echo auth; else echo network; fi ;;
        401) echo auth ;;
        429) echo rate-limit ;;
        403 | 404) case "$low" in
            *"x-ratelimit-remaining: 0"* | *"retry-after:"* | *"rate limit"*) echo rate-limit ;;
            *"collaborator"* | *"limited the ability"* | *"archived"* | *"disabled"* | *"blocked"*) echo policy ;;
            *) echo auth ;;
            esac ;;
        422) case "$low" in
            *"no commits between"*) echo no-diff ;;
            *"collaborator"* | *"limited the ability"* | *"rule violation"*) echo policy ;;
            *) echo other ;;
            esac ;;
        5??) echo network ;;
        *) echo other ;;
    esac
}
# The one failed step asked again through the REST API, whose answer has a status and named errors where gh's own command has only words.
_e10_ask_pulls() { # <head> <title> <base or ""> <body file> <draft: true|false>
    local base="$3"
    [ -n "$base" ] || base="$(_e10_gh api "repos/$_e10_repo" --jq .default_branch 2>/dev/null | head -n 1)"
    _e10_gh api --include --method POST "repos/$_e10_repo/pulls" -f "title=$2" -f "head=$1" -f "base=${base:-main}" -F "body=@$4" -F "draft=$5" 2>/dev/null
}
die_class() { # <class> <message> [exit code]
    printf 'publish-class: %s\n' "$1"
    die "$2" "${3:-2}"
}
_e10_die_list() { # a pull request list that failed: the repository is asked for by the same login
    local out rc=0
    out="$(_e10_gh api --include "repos/$_e10_repo" 2>/dev/null)" || rc=$?
    die_class "$(_e10_class_of_answer "$rc" "$out")" "$1"
}
_e10_die_create() { # <message>, then what _e10_ask_pulls takes; an answer that opened it after all is the pull request
    local out rc=0 made open
    out="$(_e10_ask_pulls "${@:2}")" || rc=$?
    if [ "$rc" -eq 0 ]; then
        made="$(printf '%s' "$out" | sed -nE 's#.*"html_url": ?"(https://[^"]+/pull/[0-9]+)".*#\1#p' | head -n 1)"
        if [ -n "$made" ]; then printf 'created\n%s\n' "$made"; exit 0; fi
    fi
    # GitHub refuses a second open pull request of one branch: another run opened it since the look, or the first create did and its answer was lost.
    case "$2" in *:*) open="$(_e10_find_fork_pr "${2%%:*}" "${2#*:}")" || open="" ;; *) open="$(_e10_find_pr "$2")" || open="" ;; esac
    case "$open" in OPEN\ *) printf 'reused\n%s\n' "${open#OPEN }"; exit 0 ;; esac
    die_class "$(_e10_class_of_answer "$rc" "$out")" "$1"
}

# ---- CLAIM-FENCE (ADR-0007 items 1 and 2) -------------------------------------------------------------------------------
# The claim of an issue is the ref refs/loki/claims/issue-<n> on the remote: one commit with no parent and no file, whose text names the run
# and whose time is its heartbeat. No branch holds it, so it is in no history and no pull request, branch rules do not apply to it, and a clone
# does not fetch it. A continued pull request's branch is pushed leased on the tip the run started from, as a fast-forward. A lease that git
# refuses is never guessed at: the ref is read again and the result is one of landed (the remote is at the pushed commit), lost (the remote is
# at another commit: someone else holds it, exit 6) or failed (the remote is unchanged, exit 1). Exit 7: the pushed commit does not descend
# from the lease.
_e10_sha() { [[ "${1:-}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; }
# Prints the remote tip of <branch or refs/...>, nothing when it does not exist; returns 1 when the remote could not be read.
_e10_remote_tip() {
    local r="$1" out
    case "$r" in refs/*) ;; *) git check-ref-format --branch "$r" >/dev/null 2>&1 || return 1; r="refs/heads/$r" ;; esac
    if [ -n "$_e10_local" ]; then
        out="$(_e10_git ls-remote "$_LOKI_PINNED_ORIGIN" "$r" 2>/dev/null)" || return 1
    else
        out="$(_loki_with_github_tokens _loki_run_neutral "$_e10_repo" env GIT_TERMINAL_PROMPT=0 git ls-remote "$_LOKI_PINNED_ORIGIN" "$r" 2>/dev/null)" || return 1
    fi
    printf '%s\n' "$out" | awk -v r="$r" '$2 == r { print $1; exit }'
}
# git with the push's credentials, in the throwaway repository a claim is written from and read into: nothing of it reaches the user's repository.
_e10_claim_git() {
    if [ -n "$_e10_local" ]; then _e10_git -C "$_e10_tmp" "$@"
    else _loki_with_github_tokens env GIT_TERMINAL_PROMPT=0 git -C "$_e10_tmp" -c core.hooksPath=/dev/null "$@"; fi
}
# _e10_lease_push <dir> <dest-branch> <sha> <src-ref>: prints "landed <sha>" (exit 0), "lost <tip>" (exit 6), or fails.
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
        elif [ "$tip" != "$lease" ]; then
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

# The one PR lookup for push-pr reuse, pr-ready and find-pr, in every state: a pull request a person closed must be seen, not opened again.
# gh cannot filter --head by owner, so a stranger's fork PR with the same branch name would match; select only the PRs whose head is <owner>'s, from
# this repository (fork false) or from that login's fork (fork true). Prints "<OPEN|CLOSED|MERGED> <url>" of the open one, else of the newest, or nothing
# when there is none. Any other answer is not "there is none": it returns 3, because a second pull request is never opened on a guess.
_e10_look_pr() { # <owner> <fork: true|false> <branch>
    local out
    case "$1" in '' | *[!A-Za-z0-9_.-]*) return 1 ;; esac
    out="$(_e10_gh pr list --repo "$_e10_repo" --head "$3" --state all --limit 200 \
        --json url,isCrossRepository,headRepositoryOwner,headRefName,state,createdAt \
        --jq "[.[] | select(.isCrossRepository == $2 and (.headRepositoryOwner.login | ascii_downcase) == \"$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')\")] | sort_by([.state == \"OPEN\", .createdAt]) | reverse | .[0] | select(. != null) | \"\\(.state) \\(.url)\"")" || return 1
    [ -n "$out" ] || return 0
    [[ "$out" =~ ^(OPEN|CLOSED|MERGED)\ https?://[^[:space:]]+$ ]] || return 3
    printf '%s\n' "$out"
}
_e10_find_pr() { _e10_look_pr "${_e10_repo%%/*}" false "$1"; }
# Fork-mode twin: the PR whose head is <me>:<branch>.
_e10_find_fork_pr() { _e10_look_pr "$1" true "$2"; }
_e10_die_look() { # <what _e10_look_pr returned>
    [ "$1" -ne 3 ] || die_class other "gh pr list gave an answer Loki cannot read, so no pull request was opened or changed: a second one is never opened on a guess. Look at what gh pr list prints here, then start again"
    _e10_die_list "gh pr list failed"
}
# Exit 8: the newest pull request of this head was closed and not merged; none is opened (the line names it). A merged one is no answer to new
# commits on the branch: a new pull request is opened for them, as before.
_e10_closed_by_person() { # <the "<STATE> <url>" answer of _e10_find_pr or _e10_find_fork_pr>
    case "$1" in CLOSED\ *) printf 'publish-class: policy\npr closed by a person: %s\n' "${1#* }"; exit 8 ;; esac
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
mode="${1:-}"
shift || true
case "$mode" in
    check-origin)
        # The origin validation above already ran and died on a refusal; reaching here means push-pr would accept it.
        exit 0
        ;;
    claim | claim-read | claim-drop)
        case "${1:-}" in '' | 0* | *[!0-9]*) die "$mode: not an issue number: ${1:-}" ;; esac
        _e10_ref="refs/loki/claims/issue-$1" lease="${2:-}"
        case "$mode $#" in "claim 3" | "claim-drop 2" | "claim-read 1") ;; *) die "usage: claim <issue> <create|sha> <text> | claim-read <issue> | claim-drop <issue> <sha>" ;; esac
        if [ "$mode" = claim ] && [ "$lease" = create ]; then
            lease=""
            if [ -z "$_e10_local" ] && [ "$(_e10_can_push)" = "false" ]; then printf 'no push access to %s\n' "$_e10_repo"; exit 5; fi
        elif [ "$mode" != claim-read ]; then _e10_sha "$lease" || die "lease must be a commit id"; fi
        _e10_tmp="$(mktemp -d "${TMPDIR:-/tmp}/loki-push.XXXXXX")" || die "mktemp failed"
        trap 'rm -rf "$_e10_tmp"' EXIT
        _e10_git init -q --template= "$_e10_tmp" >/dev/null 2>&1 || die "git init failed"
        if [ "$mode" = claim-read ]; then
            _e10_tip="$(_e10_remote_tip "$_e10_ref")" || die "could not read the claim of issue #$1 on the remote" 1
            [ -n "$_e10_tip" ] || { echo absent; exit 0; }
            _e10_claim_git fetch -q --no-tags "$_LOKI_PINNED_ORIGIN" "+$_e10_ref:refs/claim" >/dev/null 2>&1 || die "could not read the claim of issue #$1 on the remote" 1
            _e10_git -C "$_e10_tmp" log -1 --format='tip %H %ct%n%B' refs/claim
            exit 0
        fi
        _e10_new=""
        if [ "$mode" = claim ]; then
            _e10_new="$(_e10_git -C "$_e10_tmp" -c user.name=Loki -c user.email=loki@autonomi.dev commit-tree "$(_e10_git -C "$_e10_tmp" hash-object -t tree -w --stdin </dev/null)" -m "$3" 2>/dev/null)" || _e10_new=""
            _e10_sha "$_e10_new" || die "the claim could not be written"
        fi
        _e10_claim_git push -q "--force-with-lease=$_e10_ref:$lease" "$_LOKI_PINNED_ORIGIN" "$_e10_new:$_e10_ref" >/dev/null 2>"$_e10_tmp/err" || _LOKI_PUSH_ERR="$(_loki_push_err_clean <"$_e10_tmp/err")"
        _e10_tip="$(_e10_remote_tip "$_e10_ref")" || die "$mode of issue #$1: the claim could not be read again${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}" 1
        if [ "$_e10_tip" = "$_e10_new" ]; then if [ "$mode" = claim ]; then printf 'landed %s\n' "$_e10_new"; else echo released; fi; exit 0; fi
        [ "$_e10_tip" != "$lease" ] || die "$mode of issue #$1 failed${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}" 1
        printf 'lost %s\n' "${_e10_tip:-none}"; exit 6
        ;;
    ref-tip)
        [ "$#" -eq 1 ] || die "usage: ref-tip <branch>"
        _e10_tip="$(_e10_remote_tip "$1")" || die "could not read $1 on the remote" 1
        if [ -n "$_e10_tip" ]; then printf 'tip %s\n' "$_e10_tip"; else echo absent; fi
        ;;
    find-pr)
        [ "$#" -eq 1 ] || die "usage: find-pr <branch>"
        git check-ref-format --branch "$1" >/dev/null 2>&1 || die "invalid branch: $1"
        [ -z "$_e10_local" ] || exit 0
        _e10_found="$(_e10_find_pr "$1")" || _e10_die_look $?
        if [ -z "$_e10_found" ] && ! _e10_fork_off && [ "$(_e10_can_push)" = "false" ]; then
            _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || _e10_me=""
            [ -z "$_e10_me" ] || _e10_found="$(_e10_find_fork_pr "$_e10_me" "$1")" || _e10_die_look $?
        fi
        [ -z "$_e10_found" ] || printf '%s\n' "$_e10_found"
        ;;
    push-pr)
        [ "$#" -ge 4 ] && [ "$#" -le 12 ] || die "usage: push-pr <repo-dir> <branch> <title> <body-file> [--draft] [--base <branch>] [--lease <sha>] [--src <ref>]"
        dir="$1" branch="$2" title="$3" body="$4" draft=() base=() lease="" src="" push_only=
        shift 4
        # MASS-2: --base stacks the PR on a parent slice's branch; a name git would not accept is refused.
        while [ "$#" -gt 0 ]; do
            case "$1" in
                --draft) draft=(--draft); shift ;;
                --push-only) push_only=1; shift ;;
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
                *) die_class "$(_e10_class_of_push "$_LOKI_PUSH_ERR")" "push refused or failed (rc=$rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}" ;;
            esac
        }
        if [ -n "$_e10_local" ]; then
            if [ -n "$lease" ]; then _e10_leased
            else _e10_local_push "$dir" "$branch" "" "$src" || { _e10_rc=$?; die_class "$(_e10_class_of_push "$_LOKI_PUSH_ERR")" "push refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; }; fi
            if [ -n "$push_only" ]; then echo pushed; exit 0; fi
            printf 'local://%s#%s\n' "$_LOKI_PINNED_ORIGIN" "$branch"
            exit 0
        fi
        if ! _e10_fork_off && [ "$(_e10_can_push)" = "false" ]; then
            # A stacked parent published in fork mode lives on the fork, not upstream, so an upstream base would not exist.
            [ "${#base[@]}" -eq 0 ] || die_class auth "no push access to $_e10_repo: a stacked PR (--base) needs push access there; rerun without LOKI_PR_BASE"
            _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || _e10_me=""
            [[ "$_e10_me" =~ ^[A-Za-z0-9_.-]+$ ]] || die_class auth "no push access to $_e10_repo and the gh user could not be resolved for a fork; run gh auth login"
            log_info "no push access to $_e10_repo: creating or reusing the fork under $_e10_me (LOKI_PR_FORK=0 turns this off)"
            _e10_fork_repo="$(_e10_fork "$_e10_me")" || { [ "$?" -eq 3 ] && die_class other "no push access to $_e10_repo: the fork under $_e10_me is still being created on GitHub; rerun to push once it exists"
                die_class auth "no push access to $_e10_repo and its fork under $_e10_me could not be created or verified"; }
            log_info "no push access to $_e10_repo: pushing to the fork $_e10_fork_repo"
            _loki_trusted_push _loki_with_github_tokens "$dir" "$branch" "$_e10_fork_repo" "" "$src" || { _e10_rc=$?; die_class "$(_e10_class_of_push "$_LOKI_PUSH_ERR")" "push to fork $_e10_fork_repo refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; }
            if [ -n "$push_only" ]; then echo pushed; exit 0; fi
            if [ "${#draft[@]}" -gt 0 ]; then
                printf 'fork-only: pushed %s to %s; no draft PR is opened on %s, which you cannot push to. Open one yourself: gh pr create --repo %s --head %s:%s\n' \
                    "$branch" "$_e10_fork_repo" "$_e10_repo" "$_e10_repo" "$_e10_me" "$branch" >&2
                printf 'publish-class: policy\n'
                exit 4
            fi
            url="$(_e10_find_fork_pr "$_e10_me" "$branch")" || _e10_die_look $?
            _e10_closed_by_person "$url"
            case "$url" in OPEN\ *) url="${url#OPEN }" ;; *) url="" ;; esac
            _e10_pr_state=reused
            if [ -z "$url" ]; then
                _e10_pr_state=created
                url="$(_e10_gh pr create --repo "$_e10_repo" --head "$_e10_me:$branch" --title "$title" --body-file "$body" "${base[@]}")" \
                    || _e10_die_create "gh pr create failed" "$_e10_me:$branch" "$title" "" "$body" false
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
            _loki_trusted_push _loki_with_github_tokens "$dir" "$branch" "" "" "$src" || { _e10_rc=$?; die_class "$(_e10_class_of_push "$_LOKI_PUSH_ERR")" "push refused or failed (rc=$_e10_rc)${_LOKI_PUSH_ERR:+: $_LOKI_PUSH_ERR}"; } # PUSH-REASON: git's own words (credentials cut) ride on the die line
        fi
        if [ -n "$push_only" ]; then echo pushed; exit 0; fi
        url="$(_e10_find_pr "$branch")" || _e10_die_look $?
        _e10_closed_by_person "$url"
        case "$url" in OPEN\ *) url="${url#OPEN }" ;; *) url="" ;; esac
        _e10_pr_state=reused
        if [ -z "$url" ]; then
            _e10_pr_state=created
            url="$(_e10_gh pr create --repo "$_e10_repo" --head "$branch" --title "$title" --body-file "$body" "${draft[@]}" "${base[@]}")" \
                || _e10_die_create "gh pr create failed" "$branch" "$title" "${base[1]:-}" "$body" "$([ "${#draft[@]}" -gt 0 ] && echo true || echo false)"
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
        url="$(_e10_find_pr "$branch")" || _e10_die_look $?
        case "$url" in OPEN\ *) url="${url#OPEN }" ;; *) url="" ;; esac
        [ -n "$url" ] || die "no open PR from $_e10_repo for branch: $branch"
        [ "$url" = "$want_url" ] || die "refusing: PR $want_url is not the pinned-owner PR for $branch ($url)"
        _e10_gh pr edit "$url" --repo "$_e10_repo" --body-file "$body" "${title[@]}" >/dev/null || _e10_die_list "gh pr edit failed"
        [ -n "$keep_draft" ] || { _e10_gh pr ready "$url" --repo "$_e10_repo" >/dev/null || _e10_die_list "gh pr ready failed"; }
        printf '%s\n' "$url"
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
        _e10_look=""
        [ "$_e10_upd" != 1 ] || [ "${1:-}" != "--find" ] || { _e10_look=1; shift; } # the ledger's look: prints present when this run's comment already holds this body, else absent
        [ "$#" -eq 2 ] || die "usage: issue-comment [--update [--find]] <issue-ref> <body-file>"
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
            if [ -n "$_e10_look" ]; then
                if [ -n "$_e10_cid" ] && [ "$(_e10_gh api "repos/$_e10_repo/issues/comments/$_e10_cid" --jq .body 2>/dev/null)" = "$(cat -- "$2")" ]; then echo present; else echo absent; fi
                exit 0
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
        # Close this user's own open pull request with one plain comment: a run's draft that ends with nothing to deliver, and with --ready also
        # the ready one a fresh start replaced. Anyone else's, and a closed or merged one, is left as it is.
        _e10_any=""; [ "${1:-}" != "--ready" ] || { _e10_any=1; shift; }
        [ "$#" -eq 2 ] || die "usage: pr-close [--ready] <pr-number> <body-file>"
        case "$1" in '' | *[!0-9]*) die "pr-close: not a pull request number: $1" ;; esac
        [ -f "$2" ] || die "body file not found: $2"
        [ -z "$_e10_local" ] || { log_info "local origin: no pull request to close (no-op)"; echo left; exit 0; }
        _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" || die "cannot resolve the gh user"
        _e10_pr="$(_e10_gh api "repos/$_e10_repo/pulls/$1" --jq '[.state, (.draft // false), .user.login] | @tsv' 2>/dev/null)" || die "pull request lookup failed"
        [ "$_e10_pr" = "$(printf 'open\ttrue\t%s' "$_e10_me")" ] || { [ -n "$_e10_any" ] && [ "$_e10_pr" = "$(printf 'open\tfalse\t%s' "$_e10_me")" ]; } || { log_info "pull request $1 is not an open one of $_e10_me: left as it is"; echo left; exit 0; }
        _e10_gh pr close "$1" --repo "$_e10_repo" --comment "$(cat -- "$2")" >/dev/null || die "gh pr close failed"
        echo closed
        ;;
    issue-close)
        # A person closes an issue whose work is merged (commands/issues_close.ts, which checked the merge): one comment of this user carrying the
        # marker, written over when it is there already, then the labels, then the close. Safe to run again: each step looks first.
        _e10_edit=()
        while :; do
            case "${1:-}" in
                --add) _e10_edit+=(--add-label "${2:-}"); shift 2 || die "issue-close: --add needs a label" ;;
                --drop) _e10_edit+=(--remove-label "${2:-}"); shift 2 || die "issue-close: --drop needs a label" ;;
                *) break ;;
            esac
        done
        [ "$#" -eq 2 ] || die "usage: issue-close [--add <label>]... [--drop <label>]... <issue-number> <body-file>"
        case "$1" in '' | *[!0-9]*) die "issue-close: not an issue number: $1" ;; esac
        [ -f "$2" ] && [ "$(head -n 1 -- "$2")" = '<!-- loki-closed -->' ] || die "issue-close: the body must start with <!-- loki-closed -->"
        [ -z "$_e10_local" ] || { log_info "local origin: no issue to close (no-op)"; echo "skipped: local origin"; exit 0; }
        [ "$(_e10_can_push)" = "true" ] || { echo "skipped: no push access to $_e10_repo"; exit 0; }
        _e10_is="$(_e10_gh api "repos/$_e10_repo/issues/$1" --jq '[.state, (has("pull_request") | tostring)] | @tsv' 2>/dev/null)" || die "issue lookup failed"
        case "$_e10_is" in
            "$(printf 'open\tfalse')") ;;
            "$(printf 'closed\tfalse')") echo closed; exit 0 ;;
            *) die "#$1 is not an issue of $_e10_repo" ;;
        esac
        _e10_me="$(_e10_gh api user --jq .login 2>/dev/null)" && [ -n "$_e10_me" ] || die "cannot resolve the gh user"
        _e10_ids="$(_e10_gh api "repos/$_e10_repo/issues/$1/comments" --paginate \
            --jq ".[] | select(.user.login == \"$_e10_me\") | select(.body | startswith(\"<!-- loki-closed -->\")) | .id" 2>/dev/null)" || die "issue comment lookup failed"
        _e10_cid="$(printf '%s\n' "$_e10_ids" | head -n 1)"
        case "$_e10_cid" in
            '') _e10_gh issue comment "$1" --repo "$_e10_repo" --body-file "$2" >/dev/null || die "gh issue comment failed" ;;
            *[!0-9]*) die "unexpected comment id" ;;
            *) _e10_gh api -X PATCH "repos/$_e10_repo/issues/comments/$_e10_cid" -F "body=@$2" >/dev/null || die "gh api comment update failed" ;;
        esac
        [ "${#_e10_edit[@]}" -eq 0 ] || _e10_gh issue edit "$1" --repo "$_e10_repo" "${_e10_edit[@]}" >/dev/null || echo "labels not set"
        _e10_gh issue close "$1" --repo "$_e10_repo" --reason completed >/dev/null || die "gh issue close failed"
        [ "$(_e10_gh api "repos/$_e10_repo/issues/$1" --jq .state 2>/dev/null)" = closed ] || die "GitHub still shows issue $1 as open"
        echo closed
        ;;
    status)
        [ "$#" -eq 4 ] || die "usage: status <sha> <state> <description> loki/receipt"
        [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "sha must be 40 lowercase hex characters"
        case "$2" in pending | success | failure | error) ;; *) die "bad state: $2" ;; esac
        _e10_ctx="$4"
        [ "$_e10_ctx" = loki/receipt ] || die "bad context: $_e10_ctx"
        _e10_fence
        [ -z "$_e10_local" ] || { log_info "local origin: no commit status to set (no-op)"; exit 0; }
        _e10_gh api "repos/$_e10_repo/statuses/$1" -f "state=$2" -f "context=$_e10_ctx" \
            -f "description=$3" >/dev/null || die "gh api status failed"
        # An older Loki set a second status on this head (loki/deep-verify). It would stay beside this one and say something else, so it follows it.
        _e10_old="$(_e10_gh api "repos/$_e10_repo/commits/$1/status" --jq '.statuses[] | select(.context == "loki/deep-verify") | "old " + .state + " " + (.description // "")' 2>/dev/null | head -n 1)" || _e10_old=""
        case "$_e10_old" in
            "old $2 replaced by loki/receipt") ;;
            "old "*) _e10_gh api "repos/$_e10_repo/statuses/$1" -f "state=$2" -f "context=loki/deep-verify" -f "description=replaced by loki/receipt" >/dev/null || log_info "the older loki/deep-verify status was left as it is" ;;
        esac
        ;;
    *) die "usage: engine10-push.sh push-pr|find-pr|pr-ready|issue-comment|issue-close|pr-close|status|claim|claim-read|claim-drop|ref-tip ..." ;;
esac
