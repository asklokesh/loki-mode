#!/usr/bin/env bash
# verify-pr-sandbox.sh - run one untrusted PR check inside a fail-closed container.
#
# Contract (VPR-1; consumed by VPR-2). See docs/v11/VERIFY-PR-SANDBOX.md.
#   verify-pr-sandbox.sh --repo DIR --out DIR --cmd 'SHELL CMD' [--image IMG]
#                        [--timeout SECS] [--max-output BYTES] [--report /work/NAME] [--hits] [--print-argv]
#                        [--deps DIR] [--install] [--network NAME] [--git] [--setup-step CMD]... [--env NAME=VALUE]...
# Exit codes: 0 the check ran (read exit_code in result.json), 2 refused (bad
# input), 3 BLOCKED (docker absent, daemon down, image missing, pool exhausted).
# --deps DIR mounts the dependencies installed for this tree read-only at /deps: each node_modules under it is linked
# into the fresh /work copy entry by entry (the folder itself is a new tmpfs folder, so a runner's cache write lands in
# /work and no run changes what a later run sees), DIR/.py goes on PYTHONPATH and DIR/.gomod is the Go module cache.
# --install runs CMD (a command Loki composed, never the pull request's) to fill --deps DIR: network on, DIR writable,
# /repo read-only, no copy to /work; still no token or secret in its environment and still as nobody.
# --git puts a git repository with one commit around a tree that has none (no background gc: it would write a second copy into /work). --setup-step (repeatable) runs before CMD, in
# order, each under --timeout; a failed step does not stop the next. --env (repeatable) adds a variable to the container.
# After the steps their processes are killed, the files they made or changed are listed, node_modules goes back to the
# tree's own plus --deps, and the tree's files are copied back. OUT/setup.txt: "S k rc" per step (k 0 is --git, only when
# it failed) and "M path" per file a step wrote. None of --git, --setup-step and --env goes with --install.
# Limits (one override each): LOKI_VPR_MEMORY (default 2g, 4g for an install), LOKI_VPR_CPUS (default 2), LOKI_VPR_DISK (the /work tmpfs,
# default 1g, both more for a large tree; /tmp is 512m). The check's time limit is --timeout (verify-pr passes LOKI_VPR_TIMEOUT, default 900).
# BLOCKED is never a verdict about the PR. Writes OUT/result.json, OUT/output.txt (the capped check output) and, when --report
# names a file the check wrote, OUT/report.txt (that file, capped at 16 MiB: a 6304-test junit report is 1.3 MB; carried outside the output cap) only.
# --hits gives the check an append-only pipe on fd 9 whose lines come back, outside the check's reach, as OUT/hits.txt:
# one "H <line>" per line the check wrote, "O" when the stream passed the line cap, and a last "E" only if the reader saw
# the pipe close cleanly (a reader killed or stuck leaves no "E").
# Env: LOKI_VPR_IMAGE (default image), LOKI_VPR_DOCKER (docker binary, tests), and the limits above.
set -uo pipefail

REPO="" OUT="" CMD="" IMAGE="${LOKI_VPR_IMAGE:-}" TIMEOUT=120 MAX_OUT=65536 PRINT_ARGV=0 REPORT="" HITS="" DEPS="" INSTALL="" NETWORK=""
GIT="" STEPS=() NSTEPS=0 ENV_ARGS=()
MEMORY="${LOKI_VPR_MEMORY:-2g}" CPUS="${LOKI_VPR_CPUS:-2}" DISK="${LOKI_VPR_DISK:-}"
DOCKER="${LOKI_VPR_DOCKER:-docker}"

die() { printf 'verify-pr-sandbox: %s\n' "$*" >&2; exit 2; }

while [ $# -gt 0 ]; do
    case "$1" in
        --repo) [ $# -ge 2 ] || die "$1 needs a value"; REPO="$2"; shift 2 ;;
        --out) [ $# -ge 2 ] || die "$1 needs a value"; OUT="$2"; shift 2 ;;
        --cmd) [ $# -ge 2 ] || die "$1 needs a value"; CMD="$2"; shift 2 ;;
        --image) [ $# -ge 2 ] || die "$1 needs a value"; IMAGE="$2"; shift 2 ;;
        --timeout) [ $# -ge 2 ] || die "$1 needs a value"; TIMEOUT="$2"; shift 2 ;;
        --max-output) [ $# -ge 2 ] || die "$1 needs a value"; MAX_OUT="$2"; shift 2 ;;
        --report) [ $# -ge 2 ] || die "$1 needs a value"; REPORT="$2"; shift 2 ;;
        --hits) HITS=1; shift ;;
        --deps) [ $# -ge 2 ] || die "$1 needs a value"; DEPS="$2"; shift 2 ;;
        --install) INSTALL=1; shift ;;
        --network) [ $# -ge 2 ] || die "$1 needs a value"; NETWORK="$2"; [[ "$NETWORK" =~ ^loki-vpr-net-[0-9a-f]{16}$ ]] || die "--network must be a network verify-pr made"; shift 2 ;;
        --git) GIT=1; shift ;;
        --setup-step) [ $# -ge 2 ] || die "$1 needs a value"; STEPS+=("$2"); NSTEPS=$((NSTEPS + 1)); shift 2 ;;
        --env) [ $# -ge 2 ] || die "$1 needs a value"
            case "$2" in *=*) ;; *) die "--env must be NAME=VALUE" ;; esac
            n="${2%%=*}"
            case "$n" in ''|[0-9]*|*[!A-Za-z0-9_]*) die "--env name is not a variable name" ;; esac
            case "$n" in PATH|HOME|CI|NODE_OPTIONS|BASH_ENV|ENV|PYTHON*|LD_*|GO*|COREPACK_*|npm_config_*|pnpm_config_*|LOKI_*) die "--env may not set $n" ;; esac
            ENV_ARGS+=(-e "$2"); shift 2 ;;
        --print-argv) PRINT_ARGV=1; shift ;;
        *) die "unknown argument: $1" ;;
    esac
done

[ -n "$REPO" ] && [ -d "$REPO" ] || die "--repo must be an existing directory"
[ -n "$OUT" ] || die "--out is required"
[ -n "$CMD" ] || die "--cmd is required"
[ -n "$IMAGE" ] || die "--image or LOKI_VPR_IMAGE is required (no implicit pull)"
case "$IMAGE" in -*|*[!A-Za-z0-9._/:@-]*) die "invalid image name" ;; esac
[ -z "$REPORT" ] || grep -Eq '^/work/\.?[A-Za-z0-9_][A-Za-z0-9._-]*$' <<< "$REPORT" || die "--report must be /work/NAME"
case "$TIMEOUT" in ''|*[!0-9]*) die "--timeout must be an integer" ;; esac
case "$MAX_OUT" in ''|*[!0-9]*) die "--max-output must be an integer" ;; esac
[ "${#TIMEOUT}" -le 7 ] && [ "${#MAX_OUT}" -le 9 ] || die "numeric argument too long"
# Force base 10: "09" is an arithmetic error and "010" is octal in $(( )).
TIMEOUT=$((10#$TIMEOUT)) MAX_OUT=$((10#$MAX_OUT))
[ "$TIMEOUT" -ge 1 ] && [ "$TIMEOUT" -le 3600 ] || die "--timeout out of range (1-3600)"
[ "$MAX_OUT" -ge 1 ] && [ "$MAX_OUT" -le 1048576 ] || die "--max-output out of range (1-1048576)"
grep -Eq '^[1-9][0-9]{0,5}[mg]$' <<< "$MEMORY" || die "LOKI_VPR_MEMORY must look like 2g or 1536m"
[ -z "$DISK" ] || grep -Eq '^[1-9][0-9]{0,5}[mg]$' <<< "$DISK" || die "LOKI_VPR_DISK must look like 1g or 768m"
grep -Eq '^[0-9]{1,2}(\.[0-9]{1,2})?$' <<< "$CPUS" && [ "$CPUS" != 0 ] || die "LOKI_VPR_CPUS must be a number such as 2 or 1.5"
# A package manager that fetches a few thousand packages passes 2g; it is then killed with no message of its own.
[ -z "$INSTALL" ] || MEMORY="${LOKI_VPR_MEMORY:-4g}"
if [ -n "$INSTALL" ]; then [ -n "$DEPS" ] || die "--install needs --deps"; [ -z "$REPORT$HITS" ] || die "--install takes no --report or --hits"; fi
if [ -n "$INSTALL" ] && { [ -n "$GIT" ] || [ "$NSTEPS" -gt 0 ] || [ "${#ENV_ARGS[@]}" -gt 0 ]; }; then die "--install takes no --git, --setup-step or --env"; fi
if [ -n "$INSTALL" ] && [ -n "$NETWORK" ]; then die "--install takes no --network"; fi
if [ -n "$DEPS" ]; then mkdir -p "$DEPS" || die "cannot create --deps"; fi

mkdir -p "$OUT" || die "cannot create --out"
REPO_REAL="$(cd "$REPO" && pwd -P)" || die "cannot resolve --repo"
OUT_REAL="$(cd "$OUT" && pwd -P)" || die "cannot resolve --out"

# /work holds the tree, and with --git its history commit, which is about as large again. When they need more than half of the default folder,
# the folder grows by what they need, and so does the memory it is counted against: a check in a large repository has the room a small one has.
if [ -z "$INSTALL" ] && [ -z "$DISK" ]; then
    NEED="$(du -sk "$REPO_REAL" 2>/dev/null | cut -f1)"
    case "$NEED" in ''|*[!0-9]*) NEED=0 ;; esac
    NEED=$((NEED / 1024 * (GIT + 1)))
    if [ "$NEED" -gt 512 ]; then
        DISK="$((NEED + 1024))m"
        MEMORY="${LOKI_VPR_MEMORY:-$((NEED + 2048))m}"
    fi
fi
DISK="${DISK:-1g}"

# Never expose HOME, a docker socket, or an overlapping repo/out pair.
HOME_REAL="$(cd "${HOME:-/nonexistent}" 2>/dev/null && pwd -P || true)"
overlaps() { case "$1/" in "$2"/*) return 0 ;; esac; case "$2/" in "$1"/*) return 0 ;; esac; return 1; }
DEPS_REAL=""
[ -z "$DEPS" ] || DEPS_REAL="$(cd "$DEPS" && pwd -P)" || die "cannot resolve --deps"
for p in "$REPO_REAL" "$OUT_REAL" ${DEPS_REAL:+"$DEPS_REAL"}; do
    [ "$p" != "/" ] || die "refusing to mount /"
    if [ -n "$HOME_REAL" ]; then
        [ "$p" != "$HOME_REAL" ] || die "refusing to mount HOME: $p"
        case "$HOME_REAL/" in "$p"/*) die "refusing to mount an ancestor of HOME: $p" ;; esac
    fi
    case "$p" in *docker.sock*|/var/run*|/run/*) die "refusing to mount a docker/run path: $p" ;; esac
done
! overlaps "$REPO_REAL" "$OUT_REAL" || die "--repo and --out must not overlap"
if [ -n "$DEPS_REAL" ]; then ! overlaps "$DEPS_REAL" "$OUT_REAL" && ! overlaps "$DEPS_REAL" "$REPO_REAL" || die "--deps must not overlap --repo or --out"; fi

# Symlinks that leave the repo are refused before the container sees them.
while IFS= read -r link; do
    target="$(readlink "$link")"
    case "$target" in
        /*) die "symlink with absolute target: ${link#"$REPO_REAL"/}" ;;
        *../*|..) resolved="$(cd "$(dirname "$link")" 2>/dev/null && cd "$(dirname "$target")" 2>/dev/null && pwd -P)/$(basename "$target")" || resolved=""
            case "$resolved" in "$REPO_REAL"/*) ;; *) die "symlink escapes the repo: ${link#"$REPO_REAL"/}" ;; esac ;;
    esac
done < <(find "$REPO_REAL" -path "$REPO_REAL/.git" -prune -o -type l -print 2>/dev/null)

# 32 hex chars of nonce; fail closed if there is no entropy source.
NONCE="$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
[ "${#NONCE}" -eq 32 ] || die "no entropy for the result nonce"
NAME="loki-vpr-$$-${NONCE:0:8}"

# The wrapper runs as the container command. The nonce arrives on stdin, so the
# checked command (stdin from /dev/null) never sees it in env or argv.
# A setup step that fails prints LOKI_VPR_SETUP with the nonce: the host reports ERROR, never an exit code of the check.
# Each node_modules under /deps gets a fresh folder in /work whose entries link to /deps; a relative link (a workspace
# package, a pnpm store entry) is copied as the same relative link so it resolves inside /work.
# A Python project with a src folder is tested from that folder, as an editable install would: the project itself is never
# installed, so without it the tests import nothing, or a published copy that came in as a dependency. A src that is itself
# a package is imported by name and stays off the path. In a recorded run the recorder adds the folders after it has
# started (loki_vpr_site.py), so a file there named like a standard module cannot run before the record.
# shellcheck disable=SC2016  # the script is for the container shell, not this one
WRAPPER='read -r N
LOKI_VPR_CMD="$1" T="$2" M="$3" R="$4" H="$5" I="$6" G="$7"
shift 7
setup_fail() { full="$(df -Pk /work 2>/dev/null | awk "NR == 2 && \$4 < 1024 { print \"the work folder is full - raise LOKI_VPR_DISK - \" }")"; echo "LOKI_VPR_SETUP $N $full$1"; exit 125; }
if [ -n "$I" ]; then
umask 000
cd /deps || setup_fail "cd /deps"
timeout -s KILL "$T" sh -c "$LOKI_VPR_CMD" </dev/null >/cap/out 2>&1
rc=$?
chmod -R a+rwX /deps 2>/dev/null
head -c "$M" /cap/out
printf "\nLOKI_VPR_END %s %s\n" "$N" "$rc"
exit "$rc"
fi
cp -a /repo/. /work/ 2>/dev/null || setup_fail "copy the tree to /work"
cd /work || setup_fail "cd /work"
if [ -n "$G" ] && [ ! -e /work/.git ]; then
( export HOME=/tmp GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1; git init -q && git add -A && git -c gc.auto=0 -c maintenance.auto=false -c core.hooksPath=/dev/null -c user.name=loki -c user.email=loki@localhost commit -q --allow-empty -m tree ) >/cap/s 2>&1
rc=$?
[ "$rc" = 0 ] || printf "LOKI_VPR_STEP %s 0 %s\n" "$N" "$rc"
fi
link_deps() {
if [ -d /deps ]; then
( cd /deps && find . \( -name .py -o -name .gomod -o -name .corepack \) -prune -o -type d -name node_modules -prune -print ) > /cap/nm || setup_fail "list /deps"
while IFS= read -r d; do
d="${d#./}"
[ ! -e "/work/$d" ] || [ -d "/work/$d" ] || setup_fail "node_modules is a file in the tree: $d"
mkdir -p "/work/$d" || setup_fail "mkdir $d"
for e in "/deps/$d"/* "/deps/$d"/.[!.]*; do
[ -e "$e" ] || [ -L "$e" ] || continue
b="${e##*/}"
if [ -L "$e" ]; then t="$(readlink "$e")"; case "$t" in /*) ln -s "$e" "/work/$d/$b" ;; *) ln -s "$t" "/work/$d/$b" ;; esac
elif [ -d "$e" ] && [ "${b#@}" != "$b" ]; then mkdir -p "/work/$d/$b"; for s in "$e"/*; do [ -e "$s" ] || [ -L "$s" ] || continue; if [ -L "$s" ]; then t="$(readlink "$s")"; case "$t" in /*) ln -s "$s" "/work/$d/$b/" ;; *) ln -s "$t" "/work/$d/$b/${s##*/}" ;; esac; else ln -s "$s" "/work/$d/$b/"; fi; done
else ln -s "$e" "/work/$d/$b"; fi || setup_fail "link $d/$b"
done
done < /cap/nm
rm -f /cap/nm
fi
}
link_deps
if [ "$#" -gt 0 ]; then
touch /cap/mark && M0="$(stat -c %.9Y /cap/mark)" || setup_fail "mark the tree"
sleep 0.05
k=0
for s in "$@"; do
k=$((k + 1))
PYTHONDONTWRITEBYTECODE=1 timeout -s KILL "$T" sh -c "$s" </dev/null >/cap/s 2>&1
rc=$?
printf "LOKI_VPR_STEP %s %s %s\n" "$N" "$k" "$rc"
done
kill -9 -1 2>/dev/null
rm -rf /cap/*
cd /work || setup_fail "cd /work"
find . \( -name .git -o -name node_modules \) -prune -o \( -type f -o -type l \) -newerct "@$M0" -print0 > /cap/made || setup_fail "list what the setup wrote"
tr "\n\0" "?\n" < /cap/made | while IFS= read -r p; do printf "LOKI_VPR_MADE %s %s\n" "$N" "${p#./}"; done
find . -name .git -prune -o -name node_modules -prune -print0 > /cap/made || setup_fail "list node_modules"
xargs -0 rm -rf < /cap/made || setup_fail "remove node_modules after the setup"
cp -a --remove-destination /repo/. /work/ 2>/dev/null || setup_fail "put the tree back after the setup"
rm -f /cap/made
link_deps
fi
if [ -n "${PYTHONPATH:-}" ]; then
find /work -maxdepth 5 \( -name node_modules -o -name .git \) -prune -o -type f \( -name pyproject.toml -o -name setup.py -o -name setup.cfg \) -print > /cap/pp 2>/dev/null
P=""; while IFS= read -r f; do d="${f%/*}/src"; case ":$P" in *":$d:"*) ;; *) [ ! -d "$d" ] || [ -e "$d/__init__.py" ] || P="$P$d:" ;; esac; done < /cap/pp
rm -f /cap/pp
if [ -n "$H" ]; then export LOKI_VPR_SRC="$P"; else export PYTHONPATH="$P$PYTHONPATH"; fi
fi
if [ -n "$H" ]; then
mkfifo /cap/h || setup_fail "mkfifo"
# The reader opens the fifo before the write end exists and holds no write end; each hit line is re-emitted on the container stdout with the nonce.
( c=0; while IFS= read -r l; do c=$((c + 1)); if [ "$c" -le 20000 ]; then printf "LOKI_VPR_HIT %s %s\n" "$N" "$l"; elif [ "$c" -eq 20001 ]; then printf "LOKI_VPR_HITS_OVER %s\n" "$N"; fi; done </cap/h; printf "LOKI_VPR_HITS_END %s\n" "$N" ) &
RP=$!
exec 9>/cap/h
rm -f /cap/h
fi
timeout -s KILL "$T" sh -c "$LOKI_VPR_CMD" </dev/null >/cap/out 2>&1
rc=$?
if [ -n "$H" ]; then
exec 9>&-
i=0; while kill -0 "$RP" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
kill -9 "$RP" 2>/dev/null
fi
head -c "$M" /cap/out
if [ -n "$R" ] && [ -f "$R" ]; then printf "\nLOKI_VPR_REPORT %s\n" "$N"; head -c 16777216 "$R"; printf "\nLOKI_VPR_REPORT_END %s\n" "$N"; fi
printf "\nLOKI_VPR_END %s %s\n" "$N" "$rc"
exit "$rc"'

# The tmpfs folders are owned by nobody: with --workdir, Docker leaves a root-owned 0755 /work that nobody cannot copy into.
# Sizes measured on a Node service suite (6304 vitest tests: 370 MB peak memory, 50 pids, /tmp past 16 MB). tmpfs use
# counts against the memory limit.
PATH_ENV="/usr/local/bin:/usr/bin:/bin" DEPS_ARGS=()
if [ -n "$DEPS_REAL" ] && [ -z "$INSTALL" ]; then
    DEPS_ARGS=(-v "$DEPS_REAL:/deps:ro")
    if [ -d "$DEPS_REAL/.py" ]; then DEPS_ARGS+=(-e PYTHONPATH=/deps/.py); PATH_ENV="/deps/.py/bin:$PATH_ENV"; fi
    # pnpm would run an install of its own before a script (node_modules here are links): there is no network, so that is off.
    if [ -d "$DEPS_REAL/.corepack" ]; then DEPS_ARGS+=(-e COREPACK_HOME=/deps/.corepack -e COREPACK_ENABLE_NETWORK=0 -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -e npm_config_verify_deps_before_run=false -e pnpm_config_verify_deps_before_run=false -e pnpm_config_fetch_retries=0); PATH_ENV="$PATH_ENV:/deps/.corepack/bin"; fi
    [ ! -d "$DEPS_REAL/.gomod" ] || DEPS_ARGS+=(-e GOMODCACHE=/deps/.gomod -e GOFLAGS=-mod=mod -e GOPROXY=off -e GOCACHE=/work/.gocache -e GOTMPDIR=/work)
fi
if [ -n "$INSTALL" ]; then
    MODE_ARGS=(--tmpfs "/tmp:rw,nosuid,size=512m,uid=65534,gid=65534,mode=0700" -v "$DEPS_REAL:/deps" -e HOME=/tmp)
else
    MODE_ARGS=(--network "${NETWORK:-none}" --tmpfs "/work:rw,exec,nosuid,size=$DISK,uid=65534,gid=65534,mode=0700"
        --tmpfs "/tmp:rw,noexec,nosuid,size=512m,uid=65534,gid=65534,mode=0700" --workdir /work -e HOME=/work)
fi
ARGV=(run --rm -i --name "$NAME" --pull never --read-only
    "${MODE_ARGS[@]}"
    --tmpfs "/cap:rw,noexec,nosuid,size=64m,uid=65534,gid=65534,mode=0700"
    --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges
    --pids-limit 512 --memory "$MEMORY" --memory-swap "$MEMORY" --cpus "$CPUS" --init
    -v "$REPO_REAL:/repo:ro" ${DEPS_ARGS[@]+"${DEPS_ARGS[@]}"}
    -e "PATH=$PATH_ENV" -e CI=1 ${ENV_ARGS[@]+"${ENV_ARGS[@]}"}
    "$IMAGE" sh -c "$WRAPPER" vpr "$CMD" "$TIMEOUT" "$MAX_OUT" "$REPORT" "$HITS" "$INSTALL" "$GIT" ${STEPS[@]+"${STEPS[@]}"})

if [ "$PRINT_ARGV" = 1 ]; then
    printf '%s\n' "$DOCKER" "${ARGV[@]}"
    exit 0
fi

write_result() { # status exit_code truncated detail
    local tmp="$OUT_REAL/.result.$$"
    printf '{"status":"%s","exit_code":%s,"output_truncated":%s,"detail":"%s","image":"%s","timeout_s":%s}\n' \
        "$1" "$2" "$3" "$4" "$IMAGE" "$TIMEOUT" >"$tmp" && mv -f "$tmp" "$OUT_REAL/result.json"
}
blocked() { write_result BLOCKED null false "$1"; printf 'verify-pr-sandbox: BLOCKED: %s\n' "$1" >&2; exit 3; }

command -v "$DOCKER" >/dev/null 2>&1 || blocked "docker binary not found"
"$DOCKER" info >/dev/null 2>&1 || blocked "docker daemon unreachable"
"$DOCKER" image inspect "$IMAGE" >/dev/null 2>&1 || blocked "image not present locally: $IMAGE"

RAW="$OUT_REAL/.raw.$$"
printf '%s\n' "$NONCE" | "$DOCKER" "${ARGV[@]}" >"$RAW" 2>"$RAW.err" &
DPID=$!
start=$SECONDS
killed=0
while kill -0 "$DPID" 2>/dev/null; do
    if [ $((SECONDS - start)) -gt $((TIMEOUT * (NSTEPS + 1) + 15)) ]; then
        "$DOCKER" kill "$NAME" >/dev/null 2>&1 || true
        kill "$DPID" 2>/dev/null || true # a hung client would otherwise block the wait below
        killed=1
        break
    fi
    sleep 1
done
wait "$DPID" 2>/dev/null
drc=$?

end_line="$(grep -a "^LOKI_VPR_END $NONCE " "$RAW" | tail -n 1)"
setup_line="$(grep -a "^LOKI_VPR_SETUP $NONCE " "$RAW" | head -n 1)"
if [ "$killed" = 1 ]; then
    write_result TIMEOUT null false "host watchdog fired"
elif [ -n "$setup_line" ]; then
    write_result ERROR null false "sandbox setup failed: $(printf '%s' "${setup_line#"LOKI_VPR_SETUP $NONCE "}" | tr -cd 'A-Za-z0-9 ._/-' | head -c 120)"
elif [ -n "$end_line" ]; then
    rc="${end_line##* }"
    case "$rc" in ''|*[!0-9]*) rc=null ;; esac
    # Split the runner-written report (between nonce-bearing markers) from the capped check output.
    # Hit lines carry the nonce too, so only the wrapper's reader can emit them; a check's own output is told apart from them by that prefix.
    awk -v n="$NONCE" -v rep="$RAW.report" -v hit="$RAW.hits" -v set="$RAW.setup" 'BEGIN { st = "LOKI_VPR_STEP " n " "; md = "LOKI_VPR_MADE " n " "; b = "LOKI_VPR_REPORT " n; e = "LOKI_VPR_REPORT_END " n; h = "LOKI_VPR_HIT " n " "; hl = length(h) } $0 == b { r = 1; next } $0 == e { r = 0; next } r { print > rep; next } index($0, st) == 1 { print "S " substr($0, length(st) + 1) > set; next } index($0, md) == 1 { print "M " substr($0, length(md) + 1) > set; next } index($0, h) == 1 { print "H " substr($0, hl + 1) > hit; next } $0 == "LOKI_VPR_HITS_OVER " n { print "O" > hit; next } $0 == "LOKI_VPR_HITS_END " n { print "E" > hit; next } { print }' "$RAW" >"$RAW.main"
    trunc=false
    [ "$(wc -c <"$RAW.main")" -ge "$MAX_OUT" ] && trunc=true
    # The wrapper exits with the check's code, so a sentinel that disagrees with docker's own exit code is not trusted.
    if [ "$rc" != null ] && [ "$rc" != "$drc" ]; then
        write_result ERROR null false "sentinel exit $rc disagrees with container exit $drc"
    else
        [ ! -f "$RAW.report" ] || mv -f "$RAW.report" "$OUT_REAL/report.txt"
        if [ -n "$HITS" ]; then : >"$RAW.hits.ok"; [ ! -f "$RAW.hits" ] || cat "$RAW.hits" >"$RAW.hits.ok"; mv -f "$RAW.hits.ok" "$OUT_REAL/hits.txt"; fi
        [ ! -f "$RAW.setup" ] || mv -f "$RAW.setup" "$OUT_REAL/setup.txt"
        if [ -n "$GIT" ] || [ "$NSTEPS" -gt 0 ]; then [ -f "$OUT_REAL/setup.txt" ] || : >"$OUT_REAL/setup.txt"; fi
        grep -av "^LOKI_VPR_END $NONCE " "$RAW.main" | head -c "$MAX_OUT" >"$OUT_REAL/.output.$$" # head stops early on long output, which pipefail reports as a failure
        mv -f "$OUT_REAL/.output.$$" "$OUT_REAL/output.txt"
        if [ "$rc" = 137 ]; then write_result TIMEOUT 137 "$trunc" "check exceeded ${TIMEOUT}s"
        else write_result COMPLETED "$rc" "$trunc" "ok"; fi
    fi
elif grep -aqiE "cannot allocate|no space left|too many|pool overlaps|daemon" "$RAW.err"; then
    rm -f "$RAW" "$RAW.err"; blocked "docker resource exhaustion"
else
    write_result ERROR null false "no result sentinel (docker rc $drc)"
fi
rm -f "$RAW" "$RAW.err" "$RAW.main" "$RAW.report" "$RAW.hits" "$RAW.hits.ok" "$RAW.setup"
exit 0
