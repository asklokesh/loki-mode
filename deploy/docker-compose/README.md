# Autonomi Enterprise - Docker Compose Evaluation

Single-node deployment for evaluating Autonomi (Loki Mode) with optional
observability and enterprise integrations.

## Prerequisites

- Docker Engine 24+ and Docker Compose v2+
- At least one LLM provider API key (Anthropic, OpenAI, or Google)
- 2 GB free RAM (4 GB recommended with observability profile)

## Quickstart

```bash
cp .env.example .env
# Edit .env and add at least one API key (ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_API_KEY)

docker compose up -d
```

The Control Plane UI and API are available at **http://localhost:47821** (loopback only by default; set `LOKI_BIND_ADDRESS` to change). `LOKI_CONTROL_TOKEN` is required in `.env` and compose refuses to start without it (upgrade note: earlier compose files started with an empty token, now `docker compose up` fails closed with "set LOKI_CONTROL_TOKEN in .env" until you set one); the sign-in page takes the token under "Other ways". To give a team the Hub, with invites, company sign-in and a certificate, see [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md#the-hub-as-a-service). The database lives under `/workspace/.loki/control` on the `projects` volume. `LOKI_DASHBOARD_ALLOWED_HOSTS` no longer has any effect.

## Observability Mode

Enable the bundled OpenTelemetry Collector and Jaeger for distributed tracing:

```bash
# Add the OTEL endpoint to your .env
echo 'LOKI_TRACE_ENDPOINT=http://otel-collector:4318' >> .env

docker compose --profile observability up -d
```

| Service        | URL                       | Purpose                  |
|----------------|---------------------------|--------------------------|
| Dashboard      | http://localhost:47821     | Control Plane UI and API |
| Jaeger UI      | http://localhost:16686     | Trace visualization      |
| OTLP (gRPC)   | localhost:4317             | Trace ingestion (gRPC)   |
| OTLP (HTTP)    | localhost:4318             | Trace ingestion (HTTP)   |

## Enterprise Features

All enterprise features are opt-in via environment variables in `.env`.

### Authentication

The Control Plane is protected by the owner token (`LOKI_CONTROL_TOKEN`).
Organisations, roles, sign-in through an identity provider and scoped API tokens
are set with `loki enterprise` (see [docs/authentication.md](../../docs/authentication.md)).
Sign-in is set with `loki enterprise sign-in`, not in this file.

### Slack Integration

```
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_SIGNING_SECRET=your-signing-secret
```

### Microsoft Teams Integration

```
TEAMS_SECURITY_TOKEN=your-outgoing-webhook-security-token
```

### Jira Integration

```
LOKI_JIRA_URL=https://mycompany.atlassian.net
LOKI_JIRA_TOKEN=your-api-token
```

Jira write-back also needs `LOKI_JIRA_EMAIL`; with all three set, a run comments its
outcome on the issue it came from (`loki-ts/src/integrations/writeback.ts`).

## Enterprise override

`docker-compose.enterprise.yml` hardens the same `autonomi` service without
changing the base file:

```bash
docker compose -f docker-compose.yml -f docker-compose.enterprise.yml up -d
```

It adds a read-only root filesystem (tmpfs at `/tmp` and `/home/loki`; the store
stays on the `projects` volume), no new privileges, every capability dropped,
uid 1000, CPU and memory caps, `LOKI_TENANCY` from `.env` (on unless `0`),
every switch that turns off nonessential outbound traffic, and `LOKI_IMAGE` to
run an image from your own registry by digest. The token still comes from
`.env` (keep it `chmod 600`). The backup command is in the file: it uses
SQLite's online backup API, never a raw copy of the open database.

This file runs one Control Plane on a SQLite file; one container writes the
store. For several, see docs/control-plane-container.md. The override has been checked with `docker compose config` only, not
started.

## Persistent Data

Data is stored in Docker named volumes and survives `docker compose down`:

| Volume        | Container Path       | Contents                     |
|---------------|----------------------|------------------------------|
| `checkpoints` | `/workspace/.loki/state` | Agent state and checkpoints  |
| `audit`       | `/workspace/.loki/audit` | Audit logs                   |
| `projects`    | `/workspace`         | Project workspaces, and the Control Plane store at `/workspace/.loki/control/control.db` |

To fully reset all data:

```bash
docker compose down -v
```

## Upgrading an existing stack

A `projects` volume made by an earlier image can hold a `.loki` folder owned by
root, and a new image does not change a volume that already has files. Run this
once from this directory. It changes ownership only and keeps the data:

```bash
docker compose run --rm --no-deps --user root --entrypoint chown autonomi -R loki:loki /workspace/.loki
```

With the enterprise override, which drops every capability:

```bash
docker compose -f docker-compose.yml -f docker-compose.enterprise.yml run --rm --no-deps --user root --cap-add CHOWN --cap-add DAC_READ_SEARCH --entrypoint chown autonomi -R loki:loki /workspace/.loki
```

## Building from Source

To build the image locally instead of pulling from Docker Hub:

```bash
docker compose build
docker compose up -d
```

The build context points to the repository root (`../..`) and uses the
`docker/Dockerfile`.

## Troubleshooting

### Dashboard not loading

Check that the container is healthy:

```bash
docker compose ps
docker compose logs autonomi
```

The health check hits `http://localhost:47821/health` inside the container. If the container shows
as `unhealthy`, inspect the logs for startup errors.

### Port conflict

If port 47821 is already in use, change it in `.env`:

```
LOKI_DASHBOARD_PORT=8080
```

### No LLM provider configured

The autonomi service requires at least one API key. Verify your `.env` has a
valid key set for `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GOOGLE_API_KEY`.

### Observability services not starting

The OTEL collector and Jaeger only start when the `observability` profile is
active. Make sure you include the profile flag:

```bash
docker compose --profile observability up -d
```

### Viewing logs

```bash
# All services
docker compose logs -f

# Single service
docker compose logs -f autonomi
docker compose logs -f otel-collector
docker compose logs -f jaeger
```

### Resetting everything

```bash
docker compose --profile observability down -v
```

This stops all containers and removes all named volumes (data will be lost).

## Always running: the watch service

`loki-watch.yml` in this directory starts the always-on form of Loki for one repository. Write a `.env` beside it with `LOKI_WATCH_REPO=owner/repo`, `GH_TOKEN` and `ANTHROPIC_API_KEY`, then:

    docker compose -f loki-watch.yml up -d

It works every open issue that carries the label `loki` (set `LOKI_WATCH_LABEL` to change it), one pull request per issue, and answers follow-ups on those pull requests. It needs no inbound port. Details: [docs/DOCKER.md](../../docs/DOCKER.md#always-running-one-container-that-works-tagged-issues).
