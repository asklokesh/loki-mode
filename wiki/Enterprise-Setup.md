# Enterprise Setup Guide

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
every `/v1` request needs `Authorization: Bearer <token>`: `LOKI_CONTROL_TOKEN` when set, else the Hub's own token in `~/.loki/control/token`. The classic API on port 57374 was removed (#677).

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
and restore; it takes the token from `.env` and adds no network policy. They run one
Control Plane on a SQLite file; a Postgres store with several Hubs uses the Hub chart
(docs/control-plane-container.md). `deploy/helm/cluster.py check` says what blocks an install or
upgrade without changing the cluster; `bundle` and `load` carry images and chart
where there is no route out. The chart has never been installed on a real cluster. Details:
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

`loki start` sends traces when you give it a collector. Set the address before the run; nothing is sent without it.

```bash
# Your OTLP/HTTP collector, and its login headers if it needs them
export LOKI_TRACE_ENDPOINT="http://localhost:4318"
export LOKI_TRACE_HEADERS="x-team=loki"

# Or write the spans to a folder
export LOKI_TRACE_FILE="$HOME/loki-traces"
```

**What you get:** a span for the run, one per stage, session, model call, tool and check. A span the collector could not take is kept and sent at the next `loki start`. The Hub also shows a run's trace with no collector. Spans never hold a task, a file path or a command's text. Details: docs/environment-variables.md.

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

## Environment Variable Reference

### Core

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_TRACE_ENDPOINT` | -- | OTLP/HTTP address of your trace collector |
| `LOKI_TRACE_HEADERS` | -- | Its login headers, kept out of every session |
| `LOKI_TRACE_FILE` | -- | A folder that gets the same spans as OTLP JSON lines |
| `LOKI_CONTROL_TOKEN` | -- | Owner bearer token for the Control Plane `/v1` API |
| `LOKI_GITHUB_ACCESS` | -- | `repo` refuses a GitHub sign-in known to reach further than the repository |
| `LOKI_HUB_REGION` | -- | The region a Hub's database is in, for pinned organisations |
| `LOKI_TENANCY` | -- | `0` turns off organisations, roles, sign-in and scoped API tokens (on by default) |

### Audit

No audit settings. The removed dashboard audit log's variables
(`LOKI_AUDIT_DISABLED`, `LOKI_ENTERPRISE_AUDIT`, `LOKI_AUDIT_NO_INTEGRITY`,
`LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_SYSLOG_HOST`,
`LOKI_AUDIT_SYSLOG_PORT`, `LOKI_AUDIT_SYSLOG_PROTO`) are read by nothing.
`LOKI_AUDIT_VERIFIER` and `LOKI_AUDIT_EXPECT_KID` configure the `verify.sh` in
a `loki receipt bundle --audit` archive (see Environment Variables).

### Sign-in

Set with `loki enterprise sign-in set <org> oidc|saml`, not environment variables (docs/authentication.md).

### Integrations

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_JIRA_URL` | -- | Jira base URL |
| `LOKI_JIRA_EMAIL` | -- | Jira user email for the API token |
| `LOKI_JIRA_TOKEN` | -- | Jira API token |
| `LOKI_LINEAR_TOKEN` | -- | Linear API key |
| `SLACK_BOT_TOKEN` | -- | Slack bot token (`loki slack serve`) |
| `SLACK_SIGNING_SECRET` | -- | Slack signing secret (`loki slack serve`, `loki trigger` `/slack`) |
| `LOKI_SLACK_WEBHOOK_URL` | -- | Slack webhook URL |
| `TEAMS_SECURITY_TOKEN` | -- | Teams outgoing webhook security token (`loki trigger` `/teams`) |
| `LOKI_TEAMS_WEBHOOK_URL` | -- | Teams webhook URL for run notices |

## Next Steps

- [Authentication](../docs/authentication.md) and [Authorization](../docs/authorization.md) -- Tokens, roles and scopes
- [Upgrading](../UPGRADING.md) -- Upgrade to the current version
