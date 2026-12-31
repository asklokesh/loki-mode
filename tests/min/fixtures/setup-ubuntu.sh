#!/usr/bin/env bash
# Sets up a plain Ubuntu 24.04 (amd64) machine or container to run scripts/local-ci.sh. Run as root from a
# git checkout: bash tests/min/fixtures/setup-ubuntu.sh. It needs the network. It gives the checkout to the
# user it creates, because initdb and the browser sandbox refuse root and git refuses another user's tree.
# Afterwards run the gate as that user:
#   su ci -c '. /etc/loki-ci.env && cd <checkout> && LOCAL_CI_RUN_ID=r1 bash scripts/local-ci.sh --shard 1/8 /tmp/shards'
# In a container, start it with --init: some legs check that a stopped process is gone, and an unreaped one is not.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "setup-ubuntu: run as root" >&2; exit 2; }
[ "$(dpkg --print-architecture)" = amd64 ] || { echo "setup-ubuntu: amd64 only" >&2; exit 2; }
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"

CI_USER=ci # not "loki": bin/loki drops root to a user of that name
# The version the package ships (package.json optionalDependencies): 1.3.13 lost the exit of a child and left the delivery suite waiting.
BUN_VERSION=1.4.2
NODE_LINE=22
BASE_COMMIT=67eaf6a71ef479e5f0de9ddf7556cf9dcd76eb5a # policy.sh reads this commit; a shallow clone has no copy

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y git curl ca-certificates jq openssl perl ruby procps lsof unzip zip xz-utils util-linux \
    python3 python3-pytest python3-venv python3-pip python3-packaging python3-setuptools build-essential golang-go cargo-1.85 rustc-1.85 postgresql shellcheck
# The unversioned cargo package is 1.75, which cannot read a version 4 Cargo.lock (the h2h Rust tasks).
for tool in cargo rustc rustdoc; do ln -sfn "/usr/lib/rust-1.85/bin/$tool" "/usr/local/bin/$tool"; done

cache=/var/cache/loki-ci
mkdir -p "$cache" /opt/loki-ci/bun /opt/loki-ci/node

# Node: apt has 18 and the packages ask for 20 or newer.
curl -fsSL "https://nodejs.org/dist/latest-v$NODE_LINE.x/SHASUMS256.txt" -o "$cache/node.sums"
node_tar="$(awk '/linux-x64\.tar\.xz$/ { print $2; exit }' "$cache/node.sums")"
curl -fsSL "https://nodejs.org/dist/latest-v$NODE_LINE.x/$node_tar" -o "$cache/$node_tar"
(cd "$cache" && grep " $node_tar\$" node.sums | sha256sum -c -)
tar -xJf "$cache/$node_tar" -C /opt/loki-ci/node --strip-components=1

bun_url="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
curl -fsSL "$bun_url/bun-linux-x64.zip" -o "$cache/bun-linux-x64.zip"
curl -fsSL "$bun_url/SHASUMS256.txt" -o "$cache/bun.sums"
(cd "$cache" && grep " bun-linux-x64.zip\$" bun.sums | sha256sum -c -)
unzip -o -q "$cache/bun-linux-x64.zip" -d /opt/loki-ci/bun
ln -sfn /opt/loki-ci/bun/bun-linux-x64/bun /usr/local/bin/bun
ln -sfn bun /usr/local/bin/bunx
for tool in node npm npx; do ln -sfn "/opt/loki-ci/node/bin/$tool" "/usr/local/bin/$tool"; done

# Google Chrome, not the chromium-browser package: that one is a snap shim that is found and then fails.
curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$cache/chrome.deb"
apt-get install -y "$cache/chrome.deb"

id "$CI_USER" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$CI_USER"
chown -R "$CI_USER" "$ROOT"
# GitHub's machines name the runner user's folders for every login; Chrome cannot write there.
XDG="XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_RUNTIME_DIR"
# shellcheck disable=SC2086
as_ci() { (unset $XDG; exec runuser -u "$CI_USER" -- env HOME="/home/$CI_USER" PATH="$PATH" "$@"); }

as_ci git -C "$ROOT" cat-file -e "$BASE_COMMIT^{commit}" 2>/dev/null || as_ci git -C "$ROOT" fetch --depth=1 origin "$BASE_COMMIT"

# Every workspace up front: two suites would otherwise install packages/github-app at the same time.
as_ci bun install --cwd "$ROOT/loki-ts" --frozen-lockfile
[ -d "$ROOT/packages/control-plane/node_modules" ] || as_ci bun install --cwd "$ROOT/packages/control-plane" --frozen-lockfile
as_ci bun install --cwd "$ROOT/packages/control-plane/ui" --frozen-lockfile
as_ci bun install --cwd "$ROOT/packages/github-app" --frozen-lockfile --ignore-scripts

# The PostgreSQL programs are not on PATH on Ubuntu, and some fixtures look only there.
pg_bin=""
for d in /usr/lib/postgresql/*/bin; do [ -x "$d/initdb" ] && pg_bin="$d"; done
[ -n "$pg_bin" ] || { echo "setup-ubuntu: no initdb found" >&2; exit 1; }
printf 'export PATH="%s:$PATH"\nexport USER=%s\nunset %s\n' "$pg_bin" "$CI_USER" "$XDG" >/etc/loki-ci.env

# Where the container forbids Chrome its own sandbox, Loki's browser driver needs a wrapper that says so.
if ! as_ci timeout 60 google-chrome --headless=new --dump-dom about:blank >/dev/null 2>&1; then
    printf '#!/bin/sh\nexec /usr/bin/google-chrome --no-sandbox "$@"\n' >/usr/local/bin/chrome-no-sandbox
    chmod 755 /usr/local/bin/chrome-no-sandbox
    as_ci timeout 60 /usr/local/bin/chrome-no-sandbox --headless=new --dump-dom about:blank >/dev/null
    echo 'export LOKI_BROWSER=/usr/local/bin/chrome-no-sandbox' >>/etc/loki-ci.env
fi

for tool in bun node npm git python3 jq curl openssl ruby perl shasum go cargo make lsof google-chrome setpriv; do
    command -v "$tool" >/dev/null 2>&1 || { echo "setup-ubuntu: $tool is missing after setup" >&2; exit 1; }
done
echo "setup-ubuntu: done. Run the gate as $CI_USER after: . /etc/loki-ci.env"
