# Enterprise Setup Guide

> Removed engine: this page documents the legacy engine (`autonomy/run.sh`), which was removed after 11.231.0. It is kept as history only; nothing here runs now. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Quick setup guide for enabling Loki Mode enterprise features. All features are opt-in -- set the relevant environment variables to activate.

## Minimal Setup

The fastest way to get enterprise features running:

```bash
# 1. Start the dashboard (Control Plane API)
loki dashboard

# 2. Verify it is running
curl http://127.0.0.1:47821/health
```

That is all you need. The Control Plane serves its UI and the `/v1` API on 127.0.0.1:47821 (`loki control status` prints the real URL);
with `LOKI_CONTROL_TOKEN` set, `/v1` requests need `Authorization: Bearer <token>`. The classic API on port 57374 was removed (#677).

## Installing inside your network

To run one Control Plane for an organisation inside your own network or an
air-gapped site, use the install profiles in the Helm chart
(`deploy/helm/autonomi/values-enterprise.yaml`, then `values-airgap.yaml`) or
the compose override (`deploy/docker-compose/docker-compose.enterprise.yml`).
The Helm profiles turn persistence on, take the owner token from an existing
Kubernetes Secret, run one replica (the store is single-writer SQLite), add a
NetworkPolicy and a read-only root filesystem, and document a consistent backup
and a restore. The compose override keeps the store on a named volume, adds a
read-only root filesystem and drops privileges, and documents the same backup
and restore; it takes the token from `.env` and adds no network policy. Version 1 bound:
one SQLite Control Plane per organisation. Not built: a server database, high
availability, OIDC sign-in, SCIM. The profiles were rendered and linted, not
installed on a real cluster. Details:
[deploy/helm/README.md](https://github.com/asklokesh/loki-mode/blob/main/deploy/helm/README.md)
and [docs/air-gapped.md](https://github.com/asklokesh/loki-mode/blob/main/docs/air-gapped.md).

To run only the Hub (the Control Plane with no engine and no model keys, while
builds run on developer machines, queue workers and CI), use the Hub image
(`deploy/hub/Dockerfile`), its compose file (`deploy/hub/compose.yaml`) or the
`deploy/helm/control-plane` chart. The three ways, and how a CLI, a queue worker
and CI point at the Hub:
[docs/control-plane-container.md](https://github.com/asklokesh/loki-mode/blob/main/docs/control-plane-container.md).

## Feature Activation Checklist

Check the features you need and set the corresponding environment variables.

### Observability (OTEL)

`loki start` does not export traces by itself. The OTEL bridge does: a process
you start by hand in the project directory and leave running.

```bash
# Required: your OTLP/HTTP collector, and the per-run spans
export LOKI_OTEL_ENDPOINT="http://localhost:4318"
export LOKI_OTEL_GENAI=1

# Optional: custom service name (default: loki-mode)
export LOKI_SERVICE_NAME="loki-mode-prod"

node "$(npm root -g)/loki-mode/src/observability/otel-bridge.js"
```

**What you get:** for every finished run under `.loki/runs/`, a span for the
run (`invoke_agent loki`), one per stage (`stage <name>`) and one per tool call
(`execute_tool <name>`). All runs exported by one bridge process share one trace
id (`LOKI_TRACE_ID` when set, otherwise random per bridge start). A run is exported once it has finished,
not while it runs. No metrics are exported.

**Verify:** after a run finishes, its spans appear in your collector or tracing
backend. Collector config and vendor setup (Grafana, Honeycomb, Datadog):
[docs/OTEL-COLLECTOR.md](https://github.com/asklokesh/loki-mode/blob/main/docs/OTEL-COLLECTOR.md).

### Policy Engine

Create a `.loki/policies.yaml` file in your project:

```yaml
policies:
  pre_execution:
    - name: project-boundary
      rule: "file_path must start with project_dir"
      action: deny

  data:
    - name: secret-scan
      type: secret_detection
      action: deny
```

No env var needed -- the engine auto-detects the policy file.

**Verify:**
```bash
# Print the decision the policy engine makes for an action (pr, deploy, merge, ...)
loki policy check pr
```

### Audit Logging

Nothing to configure. Every run writes its event log and signed receipt to
`.loki/runs/<run id>/`, and the Control Plane records actions taken through it
in its `actions` table. There is no syslog or SIEM forwarding and no retention
setting for those rows; see [Audit Logging](Audit-Logging) for how to read and
export each record. The old dashboard audit log and its settings
(`LOKI_AUDIT_SYSLOG_*`, `LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`) were
removed with the Python dashboard server.

**Verify:**
```bash
# Recent actions recorded by the Control Plane: dashboard actions (start, stop, retry, resume, settings, workspace, merge, checkpoints),
# answers given with an API token, and every tenancy command that changes the store (organisations, teams, users, members, tokens);
# the full list of kinds is in Enterprise-Features, Tracked Actions
curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" "http://127.0.0.1:47821/v1/audit?limit=5"

# A run's event log and receipt
loki verify <run id>
```

### Authentication

```bash
# The owner token: every /v1 request needs it; required for a non-loopback bind
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"

# Optional, off by default: organisations, roles and scoped API tokens in the Control Plane store
export LOKI_TENANCY=1
loki enterprise org create acme && loki enterprise org repos acme --add acme/api
loki enterprise user create alice && loki enterprise member add acme alice --role member
loki enterprise token create alice-laptop --org acme --user alice   # printed once
```

In this release runs reach the store only through the owner token: the shipper on each machine that runs Loki uses `LOKI_CONTROL_TOKEN`;
scoped tokens read their organisation's runs and answer its blocked runs, and per-organisation runner tokens are not built yet.
See [docs/authentication.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authentication.md). OIDC login and SCIM are not implemented.

### TLS

```bash
export LOKI_TLS_CERT="/path/to/cert.pem"
export LOKI_TLS_KEY="/path/to/key.pem"
```

### Jira Integration

```bash
export LOKI_JIRA_URL="https://company.atlassian.net"
export LOKI_JIRA_EMAIL="user@company.com"
export LOKI_JIRA_TOKEN="your-api-token"
export LOKI_JIRA_DONE_TRANSITION="31"   # optional: transition id for a finished run (also STARTED, BLOCKED)
```

Write-back (`loki-ts/src/integrations/writeback.ts`) comments the run's outcome on
the issue the run came from and, when a transition id is set, moves it. It does not
pull changes back from Jira.

### Linear Integration

```bash
export LOKI_LINEAR_TOKEN="lin_api_your_key"
export LOKI_LINEAR_DONE_STATE="state-id"   # optional: workflow state id for a finished run (also STARTED, BLOCKED)
```

Like Jira, Linear write-back is one-way (the outcome is pushed to Linear).

### GitHub Integration

```bash
export LOKI_GITHUB_SYNC="true"
# GITHUB_TOKEN is typically set by GitHub Actions automatically
```

### Slack

`loki slack serve` needs both; the `loki trigger` server's `/slack` endpoint
needs the signing secret (see `docs/slack.md`).

```bash
export SLACK_BOT_TOKEN="xoxb-your-bot-token"
export SLACK_SIGNING_SECRET="your-signing-secret"
```

**Verify:**
```bash
curl -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
  https://slack.com/api/auth.test
```

## Environment Variable Reference

### Core

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_OTEL_ENDPOINT` | -- | OTLP/HTTP endpoint for the OTEL bridge |
| `LOKI_OTEL_GENAI` | -- | `1`: the bridge exports each finished run's spans |
| `LOKI_SERVICE_NAME` | `loki-mode` | OTEL service name |
| `LOKI_CONTROL_TOKEN` | -- | Owner bearer token for the Control Plane `/v1` API |
| `LOKI_TENANCY` | -- | `1` turns on organisations, roles and scoped API tokens (off by default) |
| `LOKI_TLS_CERT` | -- | TLS certificate path |
| `LOKI_TLS_KEY` | -- | TLS key path |

### Audit

No audit settings. The removed dashboard audit log's variables
(`LOKI_AUDIT_DISABLED`, `LOKI_ENTERPRISE_AUDIT`, `LOKI_AUDIT_NO_INTEGRITY`,
`LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_SYSLOG_HOST`,
`LOKI_AUDIT_SYSLOG_PORT`, `LOKI_AUDIT_SYSLOG_PROTO`) are read by nothing.
`LOKI_AUDIT_VERIFIER` and `LOKI_AUDIT_EXPECT_KID` configure the `verify.sh` in
a `loki receipt bundle --audit` archive (see Environment Variables).

### OIDC

OIDC login is not implemented (it was part of the removed classic dashboard server). `LOKI_OIDC_ISSUER` and `LOKI_OIDC_CLIENT_ID` enable no
login; on a Control Plane without `LOKI_CONTROL_TOKEN` they only make the legacy `/api/*` routes refuse every request.

### Integrations

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_JIRA_URL` | -- | Jira base URL |
| `LOKI_JIRA_EMAIL` | -- | Jira user email for the API token |
| `LOKI_JIRA_TOKEN` | -- | Jira API token |
| `LOKI_LINEAR_TOKEN` | -- | Linear API key |
| `LOKI_GITHUB_SYNC` | -- | Enable GitHub sync |
| `SLACK_BOT_TOKEN` | -- | Slack bot token (`loki slack serve`) |
| `SLACK_SIGNING_SECRET` | -- | Slack signing secret (`loki slack serve`, `loki trigger` `/slack`) |
| `LOKI_SLACK_WEBHOOK` | -- | Slack webhook URL |
| `TEAMS_SECURITY_TOKEN` | -- | Teams outgoing webhook security token (`loki trigger` `/teams`) |

## SDKs

Install the official SDKs for programmatic access:

```bash
# Python (zero dependencies, Python 3.9+)
pip install loki-mode-sdk

# TypeScript (zero dependencies, Node.js 18+)
npm install loki-mode-sdk
```

## Next Steps

- [Authentication](../docs/authentication.md) and [Authorization](../docs/authorization.md) -- Tokens, roles and scopes
- [Upgrading](../UPGRADING.md) -- Upgrade to the current version
