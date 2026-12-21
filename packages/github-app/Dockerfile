# Loki verify GitHub App service. Build from the repository root:  docker build -f packages/github-app/Dockerfile -t loki-verify-app .
# Run:  docker run -p 8080:8080 --env-file ./loki-verify-app.env loki-verify-app      (the file `bun run register` wrote; see README.md)
# Base image: the exact tag, not a digest. No digest for it is recorded in any file of this repository (docker/ and deploy/hub/ use tags too), and a
# digest read from a registry would be a value this change did not verify.
# Why the build installs loki-ts and control-plane too: src/workflow.ts imports the one workflow generator (initWorkflow in
# loki-ts/src/commands/verify_pr.ts), and that file's import graph reaches the Anthropic SDKs and the control plane's shipper (drizzle-orm). They are
# bundled into dist/server.js, so the runtime image holds no node_modules. The bundle finds a few data files relative to the repository layout
# (the same three paths deploy/hub/Dockerfile copies), and the RUN --check below fails the image build, not the first install, if one is missing.
FROM oven/bun:1.4.2 AS build
WORKDIR /src/loki-ts
COPY loki-ts/package.json loki-ts/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
WORKDIR /src/packages/control-plane
COPY packages/control-plane/package.json packages/control-plane/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
WORKDIR /src/packages/github-app
COPY packages/github-app/package.json packages/github-app/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY loki-ts/src/ /src/loki-ts/src/
COPY loki-ts/data/ /src/loki-ts/data/
COPY packages/control-plane/src/ /src/packages/control-plane/src/
COPY schemas/ /src/schemas/
COPY autonomy/lib/secret-paths.json /src/autonomy/lib/secret-paths.json
COPY VERSION /src/VERSION
COPY packages/github-app/src/ ./src/
RUN bun build src/server.ts --target=bun --outfile dist/server.js

FROM oven/bun:1.4.2-slim AS runtime
LABEL org.opencontainers.image.title="loki-verify-app"
LABEL org.opencontainers.image.source="https://github.com/asklokesh/loki-mode"
RUN groupadd --system --gid 10001 loki \
    && useradd --system --uid 10001 --gid loki --no-create-home --shell /usr/sbin/nologin loki
WORKDIR /app
# /app mirrors the repository layout the bundle was built in: server.js sits three levels below it, as the engine's path code expects.
COPY --from=build /src/packages/github-app/dist/server.js ./packages/github-app/dist/server.js
COPY --from=build /src/loki-ts/data ./loki-ts/data
COPY autonomy/lib/setup-requirements.json ./autonomy/lib/setup-requirements.json
COPY VERSION ./VERSION
RUN bun /app/packages/github-app/dist/server.js --check
ENV PORT=8080
USER loki
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["bun", "/app/packages/github-app/dist/server.js"]
