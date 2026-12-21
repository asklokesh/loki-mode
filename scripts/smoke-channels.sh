#!/usr/bin/env bash
# scripts/smoke-channels.sh - does each channel people install from serve this version, and does what it serves start?
# The last job of .github/workflows/release.yml runs it once every publish job has ended; run it by hand after a release or for an older one.
# It installs into its own temporary folder, reads public addresses only, and needs no account or token.
#
# usage: scripts/smoke-channels.sh [--only CHANNEL[,CHANNEL]] [VERSION]      (default: the VERSION file)
#   npm           npm install loki-mode@V, then `loki --version` says V
#   npm-sdk       npm install loki-mode-sdk@V, then import it and make a client
#   pypi          pip install loki-mode-sdk==V in a fresh venv, then import it and make a client
#   docker        docker run asklokesh/loki-mode:V --version says V
#   homebrew      the tap's formula names V, and the file it points at has the checksum it gives
#   mcp-registry  the MCP registry serves io.github.asklokesh/loki-mode at V
# Exit: 0 every channel serves it, 1 a channel does not, 2 usage, 3 a channel could not be checked here (its tool is missing). 1 wins over 3.
# LOKI_SMOKE_TRIES (default 1) and LOKI_SMOKE_SLEEP (seconds, default 20): a registry can take minutes to serve what was just published.
# New file: smoke-install.sh packs this checkout before a release and never asks a registry; this asks the registries and packs nothing.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ALL="npm npm-sdk pypi docker homebrew mcp-registry"
want="$ALL"
version=""
usage() { echo "usage: $0 [--only CHANNEL[,CHANNEL]] [VERSION]    channels: $ALL" >&2; exit 2; }
while [ $# -gt 0 ]; do
    case "$1" in
        --only) want="$(tr ',' ' ' <<< "${2:-}")"; [ -n "$want" ] || usage; shift ;;
        -*) usage ;;
        *) [ -z "$version" ] || usage; version="$1" ;;
    esac
    shift
done
version="${version:-$(tr -d '[:space:]' < "$ROOT/VERSION")}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
for c in $want; do case " $ALL " in *" $c "*) ;; *) usage ;; esac; done

T="$(mktemp -d "${TMPDIR:-/tmp}/loki-channels.XXXXXXXX")" || exit 2
T="$(cd "$T" && pwd -P)"
trap 'case "$T" in */loki-channels.*) [ -d "$T" ] && [ ! -L "$T" ] && rm -rf -- "$T" ;; esac' EXIT
mkdir -p "$T/home"
export npm_config_cache="${npm_config_cache:-${HOME:+$HOME/.npm}}"
export HOME="$T/home" LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 LOKI_CONTROL=0
cd "$T" || exit 2

# Each check prints why it failed and returns 1, or returns 3 when a tool it needs is not here.
needs() { local t; for t in "$@"; do command -v "$t" >/dev/null 2>&1 || { echo "$t is not installed here"; return 3; }; done; }
says_version() { grep -qF "$version" <<< "$1" || { echo "it says: $(head -c 200 <<< "$1" | tr '\n' ' ')"; return 1; }; }
# starts CMD...: it must exit 0 and name the version on its output. What it writes to stderr never counts: docker names the version it could not find.
starts() {
    local said
    said="$("$@" 2> "$T/log")" || { echo "it did not start: $(tail -3 "$T/log" | tr '\n' ' ')"; return 1; }
    says_version "$said"
}

check_npm() {
    needs npm bun || return
    rm -rf "$T/npm"
    npm install --global --prefix "$T/npm" --omit=optional --no-audit --no-fund "loki-mode@$version" > "$T/log" 2>&1 || { tail -3 "$T/log"; return 1; }
    starts "$T/npm/bin/loki" --version
}
check_npm_sdk() {
    needs npm node || return
    rm -rf "$T/sdk"
    mkdir -p "$T/sdk"
    (cd "$T/sdk" && npm init -y && npm install --no-audit --no-fund "loki-mode-sdk@$version") > "$T/log" 2>&1 || { tail -3 "$T/log"; return 1; }
    (cd "$T/sdk" && node --input-type=module -e 'const m = await import("loki-mode-sdk"); const c = new m.AutonomiClient({ baseUrl: "http://127.0.0.1:1" }); if (typeof c.listRuns !== "function") process.exit(1);') 2>&1
}
check_pypi() {
    needs python3 || return
    rm -rf "$T/venv"
    python3 -m venv "$T/venv" > "$T/log" 2>&1 || { tail -3 "$T/log"; return 3; }
    "$T/venv/bin/python" -m pip install --quiet --disable-pip-version-check --no-cache-dir "loki-mode-sdk==$version" > "$T/log" 2>&1 || { tail -3 "$T/log"; return 1; }
    "$T/venv/bin/python" -c 'import loki_mode_sdk as m; m.AutonomiClient(base_url="http://127.0.0.1:1").list_runs' 2>&1
}
check_docker() {
    needs docker || return
    docker info > /dev/null 2>&1 || { echo "the docker daemon is not running here"; return 3; }
    starts docker run --rm "asklokesh/loki-mode:$version" --version
}
check_homebrew() {
    needs curl || return
    local file url sum got
    file="$(curl -fsSL --max-time 60 https://raw.githubusercontent.com/asklokesh/homebrew-tap/main/Formula/loki-mode.rb 2>/dev/null)" || { echo "the tap's formula could not be read"; return 1; }
    url="$(sed -n 's/^ *url "\(.*\)"$/\1/p' <<< "$file")"
    sum="$(sed -n 's/^ *sha256 "\([0-9a-f]\{64\}\)"$/\1/p' <<< "$file")"
    case "$url" in *"/v$version/loki-mode-$version.tar.gz") ;; *) echo "the formula points at: ${url:-nothing}"; return 1 ;; esac
    curl -fsSL --max-time 300 -o "$T/brew.tar.gz" "$url" || { echo "$url could not be downloaded"; return 1; }
    got="$( (sha256sum "$T/brew.tar.gz" 2>/dev/null || shasum -a 256 "$T/brew.tar.gz") | cut -d' ' -f1)"
    [ -n "$sum" ] && [ "$got" = "$sum" ] || { echo "the file's checksum is $got, the formula says ${sum:-nothing}"; return 1; }
}
check_mcp_registry() {
    needs curl || return
    local got
    got="$(curl -fsSL --max-time 60 "https://registry.modelcontextprotocol.io/v0/servers/io.github.asklokesh%2Floki-mode/versions/$version" 2>/dev/null)" || { echo "the registry does not serve it"; return 1; }
    says_version "$got"
}

failed=0
missing=0
for c in $want; do
    tries="${LOKI_SMOKE_TRIES:-1}"
    while :; do
        why="$("check_${c//-/_}")"
        rc=$?
        tries=$((tries - 1))
        [ "$rc" = 1 ] && [ "$tries" -gt 0 ] || break
        sleep "${LOKI_SMOKE_SLEEP:-20}"
    done
    case "$rc" in
        0) echo "PASS  $c serves $version" ;;
        3) echo "NOT CHECKED  $c: $(tr '\n' ' ' <<< "$why")"; missing=1 ;;
        *) echo "FAIL  $c does not serve a working $version: $(tr '\n' ' ' <<< "$why")"; failed=1 ;;
    esac
done
[ "$failed" = 0 ] || exit 1
[ "$missing" = 0 ] || exit 3
