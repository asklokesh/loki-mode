# Loki Hub: the Control Plane alone (server + built UI). No engine, no CLI, no source tree, no model keys.
# Build (from the repo root): docker build -f deploy/hub/Dockerfile -t loki-control-plane .
# Run:   docker run -p 127.0.0.1:47821:47821 -e LOKI_CONTROL_TOKEN -v loki-hub-data:/data loki-control-plane
# Compose: deploy/hub/compose.yaml. Helm: deploy/helm/control-plane. Docs: docs/control-plane-container.md, docs/DEPLOYMENT.md ("The Hub as a service").
# LOKI_CONTROL_TLS_CERT and LOKI_CONTROL_TLS_KEY (paths of a certificate and key you mount) make the server itself speak https.
# The image binds 0.0.0.0, so LOKI_CONTROL_TOKEN is REQUIRED at run time: without it the server's own
# bind check (bindRefusal in packages/control-plane/src/server/auth.ts) prints the reason and exits 2
# before it opens the database or listens. Supply the token from a secret store; it is never baked in.
# The build context is filtered by deploy/hub/Dockerfile.dockerignore (an allowlist), not the root .dockerignore.

ARG BUN_VERSION=1.4.2

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src/packages/control-plane
COPY packages/control-plane/package.json packages/control-plane/bun.lock ./
RUN bun install --frozen-lockfile
COPY packages/control-plane/ ./
# The control plane imports loki-ts files via ../../../../loki-ts/src (resolves to /src/loki-ts/src).
# Copy the whole source tree (2.4MB), never a hand-kept file list: a new import in any file the
# control plane reaches is then included automatically (FC-32). bun build tree-shakes the rest.
COPY loki-ts/src/ /src/loki-ts/src/
# loki-ts/src imports ../../data/model-pricing.json (the one price table), so data/ sits next to src/.
COPY loki-ts/data/ /src/loki-ts/data/
# routes/config.ts imports schemas/loki-yaml.schema.json (resolves to /src/schemas).
COPY schemas/ /src/schemas/
COPY autonomy/lib/secret-paths.json /src/autonomy/lib/secret-paths.json
# The Hub bundles loki-ts modules that import packages of their own (the agent protocol, the signer), so loki-ts gets its packages too.
# --ignore-scripts: its postinstall installs the Hub's packages, which are here already.
COPY loki-ts/package.json loki-ts/bun.lock /src/loki-ts/
RUN bun install --frozen-lockfile --ignore-scripts --cwd /src/loki-ts
RUN bun run build:all

FROM oven/bun:${BUN_VERSION}-slim AS runtime
LABEL org.opencontainers.image.title="loki-control-plane"
LABEL org.opencontainers.image.source="https://github.com/asklokesh/loki-mode"
LABEL url="https://www.autonomi.dev/"
RUN groupadd --system --gid 10001 loki \
    && useradd --system --uid 10001 --gid loki --home-dir /data --shell /usr/sbin/nologin loki \
    && mkdir -p /app /data \
    && chown loki:loki /data
WORKDIR /app
# /app mirrors the repository layout the bundle was built in, because modules it bundles find files relative
# to that layout at load time: server.js resolves ../drizzle and ../ui/dist from dist/; council/finding_schema.ts
# reads ../../../loki-ts/data/finding-schema.json; commands/doctor.ts reads autonomy/lib/setup-requirements.json
# under the repository root, which util/paths.ts resolves to three levels above dist/ (here /app). Without the
# last two the server exits 1 with ENOENT before it listens. Only these data files are copied, no source.
COPY --from=build /src/packages/control-plane/dist/server.js ./packages/control-plane/dist/server.js
COPY --from=build /src/packages/control-plane/dist/pg-worker.js ./packages/control-plane/dist/pg-worker.js
COPY --from=build /src/packages/control-plane/drizzle ./packages/control-plane/drizzle
COPY --from=build /src/packages/control-plane/ui/dist ./packages/control-plane/ui/dist
COPY --from=build /src/loki-ts/data ./loki-ts/data
COPY autonomy/lib/setup-requirements.json ./autonomy/lib/setup-requirements.json
# The outside-tool catalog, read by path at run time (integrations/tool_catalog.ts). Without it Settings, Connections offers no tool.
COPY providers/tools ./providers/tools
# /health reports version and installed_version from this file (the server's default lookup, four levels
# above dist/, is outside /app). Read from the build context, so the release bump needs no edit here.
COPY VERSION /app/VERSION

ENV PORT=47821 \
    LOKI_CONTROL_HOST=0.0.0.0 \
    LOKI_CONTROL_DB=/data/control.db \
    LOKI_VERSION_FILE=/app/VERSION
VOLUME ["/data"]
USER loki
EXPOSE 47821
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["bun", "-e", "fetch((process.env.LOKI_CONTROL_TLS_CERT?'https':'http')+'://127.0.0.1:'+(process.env.PORT||47821)+'/ready',{tls:{rejectUnauthorized:false}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["bun", "/app/packages/control-plane/dist/server.js"]
