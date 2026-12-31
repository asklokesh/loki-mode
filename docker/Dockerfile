# Loki Mode Docker Image (multi-arch: amd64 + arm64)
# Build: docker buildx build --platform linux/amd64,linux/arm64 -f docker/Dockerfile -t loki-mode .   (from the repo root)
# Run:   docker run -it -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" -v $(pwd):/workspace asklokesh/loki-mode start prd.md
# Dash:  docker run -it -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" -e LOKI_DASHBOARD=true -p 127.0.0.1:47821:47821 -v $(pwd):/workspace asklokesh/loki-mode start prd.md
#        then open http://localhost:47821/#token=<token>; the token is in ./.loki/dashboard/control-token (or pass -e LOKI_CONTROL_TOKEN)

ARG BUN_VERSION=1.4.2

# Build stage for the Control Plane. The CP source imports ../../../../loki-ts/src
# (events, redact, types), so loki-ts/src is copied next to it at /src/loki-ts.
FROM oven/bun:${BUN_VERSION} AS cp-build
WORKDIR /src/packages/control-plane
COPY packages/control-plane/package.json packages/control-plane/bun.lock ./
RUN bun install --frozen-lockfile
COPY packages/control-plane/ ./
COPY loki-ts/tsconfig.json /src/loki-ts/tsconfig.json
COPY loki-ts/src/ /src/loki-ts/src/
# loki-ts/src imports ../../data/model-pricing.json (the one price table), so data/ sits next to src/.
COPY loki-ts/data/ /src/loki-ts/data/
# routes/config.ts imports ../../../../../schemas/loki-yaml.schema.json (10.8.0 docker build failed without it)
COPY schemas/ /src/schemas/
# loki-ts/src imports ../../../autonomy/lib/secret-paths.json (the one list of where secrets live)
COPY autonomy/lib/secret-paths.json /src/autonomy/lib/secret-paths.json
# The Hub bundles loki-ts modules that import packages of their own (the agent protocol, the signer), so loki-ts gets its packages too.
# --ignore-scripts: its postinstall installs the Hub's packages, which are here already.
COPY loki-ts/package.json loki-ts/bun.lock /src/loki-ts/
RUN bun install --frozen-lockfile --ignore-scripts --cwd /src/loki-ts
RUN bun run build:all

FROM ubuntu:24.04

LABEL maintainer="Lokesh Mure"
LABEL version="13.126.0"
# v7.4.5 fix (BUG-3): override the OCI-standard image.version label that
# BuildKit auto-injects from the FROM ubuntu:24.04 base. Registries and
# scanners read this; without the override they reported the Ubuntu version
# (24.04) instead of the Loki Mode version.
LABEL org.opencontainers.image.version="13.126.0"
LABEL description="Loki Mode by Autonomi - Autonomous spec-to-product system (RARV-C closure loop). Providers: Claude Code (CLI or Agent SDK) and opencode"
LABEL url="https://www.autonomi.dev/"

# Prevent interactive prompts during install
ENV DEBIAN_FRONTEND=noninteractive

# Install base dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gnupg \
    jq \
    procps \
    python3 \
    python3-pip \
    python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 24 LTS from NodeSource (v20 reached EOL 2026-03) with GPG verification
RUN curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /usr/share/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && npm cache clean --force

# Install GitHub CLI directly from releases (pinned version for reliability)
# This avoids CVE-2024-52308 in older Ubuntu-packaged versions
ARG GH_VERSION=2.65.0
RUN ARCH=$(dpkg --print-architecture) && \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${ARCH}.tar.gz" -o /tmp/gh.tar.gz && \
    tar -xzf /tmp/gh.tar.gz -C /tmp && \
    mv /tmp/gh_${GH_VERSION}_linux_${ARCH}/bin/gh /usr/local/bin/gh && \
    rm -rf /tmp/gh* && \
    gh --version

# Install Bun runtime (pinned) for the TypeScript CLI shipped under loki-ts/.
# bin/loki shim routes ported commands to `bun loki-ts/dist/loki.js`; unported
# commands fall through to autonomy/loki (bash). See ADR-001.
ARG BUN_VERSION=1.4.2
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
    && mv /root/.bun/bin/bun /usr/local/bin/bun \
    && rm -rf /root/.bun \
    && bun --version

# Upgrade Python packages to fix setuptools/wheel CVEs
# Remove old debian-managed packages first, then install fixed versions
RUN rm -rf /usr/lib/python3/dist-packages/setuptools* \
    /usr/lib/python3/dist-packages/wheel* \
    /usr/lib/python3/dist-packages/pkg_resources* \
    && pip3 install --no-cache-dir --break-system-packages \
    "setuptools>=78.1.1" \
    "wheel>=0.46.2"

# Update npm to get latest dependency fixes (tar, glob, cross-spawn)
RUN npm install -g npm@latest \
    && npm cache clean --force

# Install the Claude Code CLI (Tier-1 default provider). Without this the image
# ships the Loki runtime but no provider binary, so `loki start` dies at the
# first `claude -p` with "No AI provider CLI found" -- the image cannot run a
# single RARV iteration (regression fixed v7.45.0). Auth is supplied at run
# time via ANTHROPIC_API_KEY (default) or a mounted Claude Code OAuth
# credentials file (see docs/DOCKER.md). opencode remains
# bring-your-own-CLI in Docker.
# Use the RECOMMENDED native installer (curl install.sh) rather than the npm
# package: the npm path pulls the native binary via a per-platform OPTIONAL
# dependency + a postinstall link step, which fails in a hardened Docker build
# ("claude native binary not installed"). The native installer places the same
# binary directly and is the current documented best practice
# (code.claude.com/docs/en/setup). Pin to the stable channel for reproducible
# images; PATH is extended so `claude` is found for the verify + at runtime.
# Installed under /opt, not /root: the loki user cannot enter /root.
RUN mkdir -p /opt/claude \
    && curl -fsSL https://claude.ai/install.sh | HOME=/opt/claude bash -s stable \
    && chmod -R a+rX /opt/claude \
    && ln -sf /opt/claude/.local/bin/claude /usr/local/bin/claude \
    && claude --version

# Security: Create non-root user (UID 1000 for host volume mount compatibility)
# NodeSource may create a user with UID 1000, so check first and rename/reuse if needed
RUN if id -u 1000 >/dev/null 2>&1; then \
      existing_user=$(getent passwd 1000 | cut -d: -f1); \
      usermod -l loki -d /home/loki -m "$existing_user" 2>/dev/null || true; \
      groupmod -n loki "$(id -gn 1000)" 2>/dev/null || true; \
    else \
      useradd -m -s /bin/bash -u 1000 loki; \
    fi

# Create app directory
WORKDIR /opt/loki-mode

# Copy Loki Mode files
COPY --chown=loki:loki SKILL.md VERSION ./
COPY --chown=loki:loki autonomy/ ./autonomy/
COPY --chown=loki:loki skills/ ./skills/
COPY --chown=loki:loki references/ ./references/
COPY --chown=loki:loki docs/ ./docs/
COPY --chown=loki:loki providers/ ./providers/
COPY --chown=loki:loki agents/ ./agents/
COPY --chown=loki:loki assets/ ./assets/
COPY --chown=loki:loki tools/ ./tools/
COPY --chown=loki:loki events/ ./events/
COPY --chown=loki:loki magic/ ./magic/
COPY --chown=loki:loki templates/ ./templates/
COPY --chown=loki:loki integrations/ ./integrations/

# Bun runtime artifacts: shim + pre-built TypeScript bundle + rolling data.
# loki-ts/dist/loki.js is built by `bun run build` (see loki-ts/scripts/build.ts)
# before this build (release.yml, or by hand from a clone); it is not committed.
# loki-ts/data/ holds rolling tables (e.g. model-pricing.json) that budget.ts
# reads at runtime -- shipping the dir keeps the JSON-as-source-of-truth
# contract intact across Docker installs.
COPY --chown=loki:loki bin/ ./bin/
COPY --chown=loki:loki scripts/vpr-pytest-boot/ ./scripts/vpr-pytest-boot/
COPY --chown=loki:loki scripts/verify-pr-sandbox.sh ./scripts/verify-pr-sandbox.sh
# the quality gates execute tests/detect-*.sh; without them the image skips those gates
COPY --chown=loki:loki tests/detect-*.sh ./tests/
COPY --chown=loki:loki loki-ts/dist/ ./loki-ts/dist/
COPY --chown=loki:loki loki-ts/data/ ./loki-ts/data/
COPY --chown=loki:loki src/policies/ ./src/policies/
RUN node -e "require('/opt/loki-mode/src/policies/claude_permissions.js')"
# Loaded by path at run time: `loki compliance` (autonomy/loki), the loki.yaml key list, and the usage hold of `loki queue`.
COPY --chown=loki:loki src/audit/ ./src/audit/
COPY --chown=loki:loki schemas/*.json ./schemas/
COPY --chown=loki:loki scripts/usage-governor.py ./scripts/usage-governor.py
# `loki export vibe-kanban` runs it by path.
COPY --chown=loki:loki scripts/sync-to-vibe-kanban.sh ./scripts/sync-to-vibe-kanban.sh

# Control Plane (packages/control-plane), built in the cp-build stage above.
# Only the bundle, the built UI and the migrations ship: no src, tests or bun
# cache. `loki control serve` runs dist/server.js, which resolves ../drizzle and
# ../ui/dist relative to dist/.
COPY --from=cp-build --chown=loki:loki /src/packages/control-plane/dist/server.js ./packages/control-plane/dist/server.js
COPY --from=cp-build --chown=loki:loki /src/packages/control-plane/dist/pg-worker.js ./packages/control-plane/dist/pg-worker.js
COPY --from=cp-build --chown=loki:loki /src/packages/control-plane/drizzle ./packages/control-plane/drizzle
COPY --from=cp-build --chown=loki:loki /src/packages/control-plane/ui/dist ./packages/control-plane/ui/dist

# v8: the Agent SDK (@anthropic-ai/claude-agent-sdk) powers the Loki 10 engine's
# API-key sessions (no claude CLI) via a DYNAMIC import in dist/loki.js, so it cannot be
# bundled into dist (unlike the raw @anthropic-ai/sdk judge bridge, which is a
# static import and IS bundled). It also ships a per-platform NATIVE binary. So
# it must exist in node_modules at runtime: install it into loki-ts/ (where the
# dynamic import resolves from) with the correct platform binary. --no-save keeps
# the committed package.json untouched; the version is pinned to match the source.
# Loaded only on that path; installing it makes the API-key path work in the
# shipped image (the raw judge SDK is already bundled and needs nothing here).
# @anthropic-ai/sdk is pinned to the loki-ts/package.json version because npm
# auto-installs the agent SDK's open-ended peer (>=0.93.0) at the newest release;
# an upstream publish whose tarball had not propagated yet 404'd this step.
RUN cd loki-ts && npm install --no-save --no-package-lock @anthropic-ai/claude-agent-sdk@0.3.336 \
    @anthropic-ai/sdk@1.6.0 \
    && chown -R loki:loki node_modules

# Make scripts executable
RUN chmod +x autonomy/loki autonomy/app-runner.sh bin/loki

# Set up symlinks for loki user. /usr/local/bin/loki points at the bin/loki
# shim so ported commands route through Bun while unported commands fall
# through to autonomy/loki (bash).
RUN mkdir -p /home/loki/.claude/skills && \
    ln -sf /opt/loki-mode /home/loki/.claude/skills/loki-mode && \
    ln -sf /opt/loki-mode/bin/loki /usr/local/bin/loki

# Security: Set ownership and switch to non-root user
# /work (the watcher of deploy/docker-compose/loki-watch.yml), /workspace and the .loki folders exist and are the loki user's own. A named volume mounted on /home/loki/.loki or /workspace then starts writable
# (docs/runner.md keeps both, which is what lets a restarted runner go on with its work), and so do the Helm chart's volume mounts below .loki: a
# folder that is missing here is made by the container runtime, owned by root, and the loki user can then write nothing beside it.
RUN mkdir -p /work /workspace/.loki/control /workspace/.loki/state /workspace/.loki/audit /home/loki/.loki/control /home/loki/.loki/dashboard/audit && \
    chown -R loki:loki /opt/loki-mode /work /workspace /home/loki

# Set workspace as working directory
WORKDIR /workspace

# Expose Control Plane port (LOKI_CONTROL_PORT, default 47821). With
# LOKI_DASHBOARD=true it binds 0.0.0.0 in the container, always behind a token
# (LOKI_IN_CONTAINER below; loki-ts/src/commands/control.ts containerPublishPlan).
EXPOSE 47821
ENV LOKI_IN_CONTAINER=1

# Security: Switch to non-root user
USER loki
# Fails the build if the loki user cannot run the provider CLI.
RUN HOME=/tmp claude --version

# Entrypoint: `docker run asklokesh/loki-mode start prd.md` runs `loki start prd.md`
ENTRYPOINT ["loki"]
CMD ["help"]

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD loki version || exit 1
