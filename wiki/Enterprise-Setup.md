# Enterprise Setup Guide

> Legacy engine note: this page documents the legacy engine (`loki start`, `LOKI_ENGINE=legacy`), which still ships in 11.209.2 and is being removed. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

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

## Feature Activation Checklist

Check the features you need and set the corresponding environment variables.

### Observability (OTEL)

```bash
# Required: Point to your OTEL collector
export LOKI_OTEL_ENDPOINT="http://localhost:4318"

# Optional: Custom service name (default: loki-mode)
export LOKI_SERVICE_NAME="loki-mode-prod"
```

**What you get:** Distributed traces for the RARV cycle, quality gates, agent lifecycle, and council reviews. Prometheus-compatible metrics (task duration, gate results, token consumption).

**Verify:**
```bash
# Check OTEL is active
curl http://127.0.0.1:47821/health | python3 -c "import sys,json; print(json.load(sys.stdin))"
```

### Policy Engine

Create a `.loki/policies.yaml` file in your project:

```yaml
policies:
  pre_execution:
    - name: project-boundary
      rule: "file_path must start with project_dir"
      action: deny

  resource:
    - name: token-budget
      max_tokens: 1000000
      alerts: [50, 80, 95]
      on_exceed: require_approval

  data:
    - name: secret-scan
      type: secret_detection
      action: deny
```

No env var needed -- the engine auto-detects the policy file.

**Verify:**
```bash
# Check policies are loaded
node -e "
  const p = require('./src/policies');
  p.init('.');
  console.log('Policies loaded:', p.hasPolicies());
"
```

### Audit Logging

Enabled by default. Configure optional features:

```bash
# Syslog forwarding
export LOKI_AUDIT_SYSLOG_HOST="syslog.company.com"
export LOKI_AUDIT_SYSLOG_PORT="514"
export LOKI_AUDIT_SYSLOG_PROTO="udp"

# Log rotation (defaults shown)
export LOKI_AUDIT_MAX_SIZE_MB="10"
export LOKI_AUDIT_MAX_FILES="10"
```

**Verify:**
```bash
# Recent actions recorded by the Control Plane: dashboard actions (start, stop, retry, resume, settings, workspace, merge, checkpoints),
# answers given with an API token, and every tenancy command that changes the store (organisations, teams, users, members, tokens);
# the full list of kinds is in Enterprise-Features, Tracked Actions
curl "http://127.0.0.1:47821/v1/audit?limit=5"

# There is no HTTP route that verifies the hash chain: that chain is written only on the legacy engine route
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

### Slack Notifications

```bash
export LOKI_SLACK_BOT_TOKEN="xoxb-your-bot-token"
export LOKI_SLACK_SIGNING_SECRET="your-signing-secret"
export LOKI_SLACK_CHANNEL="#loki-alerts"
```

**Verify:**
```bash
curl -H "Authorization: Bearer $LOKI_SLACK_BOT_TOKEN" \
  https://slack.com/api/auth.test
```

### Microsoft Teams Notifications

```bash
export LOKI_TEAMS_WEBHOOK_URL="https://your-tenant.webhook.office.com/..."
```

**Verify:**
```bash
curl -X POST "$LOKI_TEAMS_WEBHOOK_URL" \
  -H "Content-Type: application/json" \
  -d '{"text": "Loki Mode test"}'
```

## Environment Variable Reference

### Core

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_OTEL_ENDPOINT` | -- | OTLP/HTTP endpoint |
| `LOKI_SERVICE_NAME` | `loki-mode` | OTEL service name |
| `LOKI_CONTROL_TOKEN` | -- | Owner bearer token for the Control Plane `/v1` API |
| `LOKI_TENANCY` | -- | `1` turns on organisations, roles and scoped API tokens (off by default) |
| `LOKI_TLS_CERT` | -- | TLS certificate path |
| `LOKI_TLS_KEY` | -- | TLS key path |
| `LOKI_DASHBOARD_CORS` | localhost | Allowed CORS origins (comma-separated) |

### Audit

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_AUDIT_DISABLED` | `false` | Disable audit logging |
| `LOKI_ENTERPRISE_AUDIT` | -- | Force-enable audit |
| `LOKI_AUDIT_NO_INTEGRITY` | `false` | Disable hash chain |
| `LOKI_AUDIT_MAX_SIZE_MB` | `10` | Log rotation size |
| `LOKI_AUDIT_MAX_FILES` | `10` | Max rotated files |
| `LOKI_AUDIT_SYSLOG_HOST` | -- | Syslog host |
| `LOKI_AUDIT_SYSLOG_PORT` | `514` | Syslog port |
| `LOKI_AUDIT_SYSLOG_PROTO` | `udp` | Syslog protocol |

### OIDC

OIDC login is not implemented (it was part of the removed classic dashboard server). `LOKI_OIDC_ISSUER` and `LOKI_OIDC_CLIENT_ID` enable no
login; on a Control Plane without `LOKI_CONTROL_TOKEN` they only make the legacy `/api/*` routes refuse every request.

### Integrations

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_JIRA_URL` | -- | Jira base URL |
| `LOKI_JIRA_EMAIL` | -- | Jira user email for the API token |
| `LOKI_JIRA_TOKEN` | -- | Jira API token |
| `LOKI_JIRA_EPIC_KEY` | -- | Epic to attach updates to |
| `LOKI_LINEAR_TOKEN` | -- | Linear API key |
| `LOKI_LINEAR_TEAM_ID` | -- | Linear team ID |
| `LOKI_LINEAR_PROJECT_ID` | -- | Linear project ID |
| `LOKI_GITHUB_SYNC` | -- | Enable GitHub sync |
| `LOKI_SLACK_BOT_TOKEN` | -- | Slack bot token |
| `LOKI_SLACK_SIGNING_SECRET` | -- | Slack signing secret |
| `LOKI_SLACK_CHANNEL` | -- | Default Slack channel |
| `LOKI_SLACK_WEBHOOK` | -- | Slack webhook URL |
| `LOKI_TEAMS_WEBHOOK_URL` | -- | Teams webhook URL |
| `LOKI_TEAMS_WEBHOOK_SECRET` | -- | Teams webhook secret |

## SDKs

Install the official SDKs for programmatic access:

```bash
# Python (zero dependencies, Python 3.9+)
pip install loki-mode-sdk

# TypeScript (zero dependencies, Node.js 18+)
npm install loki-mode-sdk
```

See [SDK Guide](../docs/enterprise/sdk-guide.md) for usage examples.

## Next Steps

- [Architecture Overview](../docs/enterprise/architecture.md) -- Understand how components connect
- [Security Documentation](../docs/enterprise/security.md) -- Configure auth, TLS, and audit
- [Integration Cookbook](../docs/enterprise/integration-cookbook.md) -- Connect to Jira, Linear, Slack, Teams
- [Performance Tuning](../docs/enterprise/performance.md) -- Optimize for production workloads
- [Upgrading](../UPGRADING.md) -- Upgrade to the current version
