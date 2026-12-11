# Enterprise Features

> Removed engine: this page documents the legacy engine (`autonomy/run.sh`), which was removed after 11.231.0. It is kept as history only; nothing here runs now. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Comprehensive guide to Loki Mode's enterprise capabilities.

---

## Overview

All enterprise features are **opt-in** and disabled by default. This ensures:
- Zero configuration for individual developers
- No overhead for startups
- Full control for enterprises when needed

---

## Authentication, Organisations and Roles

The Control Plane (`loki dashboard`, port 47821) authenticates with one owner token, `LOKI_CONTROL_TOKEN`. Organisations, roles and scoped API
tokens are new and off by default: set `LOKI_TENANCY=1` on the Control Plane to turn them on.

```bash
export LOKI_TENANCY=1
loki enterprise org create acme --name "Acme"
loki enterprise org repos acme --add acme/api
loki enterprise user create alice
loki enterprise member add acme alice --role member      # owner, admin, member or viewer
loki enterprise token create alice-laptop --org acme --user alice --expires 90
loki enterprise token list
loki enterprise token revoke alice-laptop --org acme

curl -H "Authorization: Bearer lkt_..." http://127.0.0.1:47821/v1/runs   # only acme's runs
```

Tokens are printed once and stored only as a sha256 hash; they can expire and be revoked. Roles and scopes: viewer reads runs; member also
answers blocked runs; admin and owner also list the organisation's tokens. In this release runs reach the store only through the owner token
(`LOKI_CONTROL_TOKEN`): scoped tokens read and answer, and per-organisation runner tokens are not built yet. Views that span organisations or act on the machine stay with the
`LOKI_CONTROL_TOKEN` holder. Full detail: [docs/authentication.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authentication.md) and
[docs/authorization.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authorization.md).

Not implemented: OIDC or SSO login, SCIM provisioning, role mapping from identity provider groups, per-team permissions. The old
`LOKI_ENTERPRISE_AUTH` token auth, `~/.loki/dashboard/tokens.json` and the admin, operator, viewer and auditor roles belonged to the classic
dashboard server, which was removed (#677); nothing reads them now.

---

## Audit Logging

Compliance-ready audit trails for all operations.

### Configuration

Audit logging is **enabled by default** since v5.37.0. To disable:

```bash
export LOKI_AUDIT_DISABLED=true
```

### View Audit Logs

```bash
# Summary
loki enterprise audit summary

# Recent entries
loki enterprise audit tail
```

### Audit Log Format

Logs are stored in JSONL format at `~/.loki/dashboard/audit/`:

```json
{
  "timestamp": "2026-02-02T12:00:00Z",
  "action": "session.start",
  "user": "token:ci-bot",
  "resource": "session:sess-123",
  "details": {
    "prd": "my-app.md",
    "provider": "claude"
  },
  "ip": "192.168.1.100"
}
```

### Tracked Actions

`GET /v1/audit` returns the Control Plane's `actions` table. These are the kinds it writes (each row: time, actor, kind, target, result,
detail; never a token or its hash). The actor is `local` for the owner, `user:<id>@<org>` or `service:<name>@<org>` for an API token
(LOKI_TENANCY=1), and `cli:<OS user>` for `loki control tenancy` / `loki enterprise` commands.

| Kind | Written when |
|------|--------------|
| `run.start`, `run.check` | a run is started, or a start is checked, from the dashboard |
| `run.stop`, `run.retry`, `run.resume` | a run is stopped, retried or resumed from the dashboard |
| `run.answer` | an API token answers a blocked run (the owner's answers are not recorded) |
| `session.pause`, `session.resume`, `session.stop`, `session.council-review` | a session control from the dashboard |
| `receipt.verify` | a receipt is verified from the dashboard |
| `checkpoint.create`, `checkpoint.rollback` | a checkpoint is created or rolled back |
| `config.update` | loki.yaml is saved from the dashboard |
| `keys.read` | the signing keys are listed |
| `workspace.save` | the workspace (organisations and projects) is saved, or the save is refused |
| `repo.instructions` | a repository's CLAUDE.md is written from the dashboard |
| `merge.add`, `merge.list`, `merge.run`, `merge.dry_run`, `merge.pr_merged`, `risk.read` | merge queue and review-risk actions |
| `ask.start`, `ask.cancel` | an Ask question is started or cancelled |
| `service.restart`, `service.stop` | the Control Plane is restarted or stopped from the dashboard |
| `tenancy.org.create`, `tenancy.org.repos`, `tenancy.team.create`, `tenancy.team.add`, `tenancy.user.create`, `tenancy.member.add`, `tenancy.member.remove`, `tenancy.token.create`, `tenancy.token.revoke` | a tenancy command changed (or was refused to change) the store |

Run removal (`run.remove`), `loki control prune` and the start-up fixture cleanup are recorded in a separate `audit` table, which
`GET /v1/audit` does not return.

### API Access

```bash
# Get audit entries
curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
     "http://127.0.0.1:47821/v1/audit?limit=100"

# Get summary
curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
     "http://127.0.0.1:47821/v1/audit/summary"
```

### Log Rotation

Logs are automatically rotated:
- Daily rotation
- 30-day retention (configurable)
- Compressed archives

---

## TLS/HTTPS (v5.37.0)

Encrypt dashboard API and WebSocket connections.

### Enable TLS

```bash
export LOKI_TLS_CERT=/path/to/cert.pem
export LOKI_TLS_KEY=/path/to/key.pem
loki dashboard start
```

Or via CLI flags:
```bash
loki dashboard start --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem
```

### Self-Signed Certificate (Development)

```bash
openssl req -x509 -newkey rsa:4096 -keyout key.pem -out cert.pem -days 365 -nodes \
  -subj "/CN=localhost"
export LOKI_TLS_CERT=cert.pem
export LOKI_TLS_KEY=key.pem
```

---

## OIDC/SSO Authentication

Not implemented. The OIDC login of the classic dashboard server was removed with that server (#677). `LOKI_OIDC_ISSUER` and
`LOKI_OIDC_CLIENT_ID` no longer enable a login; on a Control Plane with no `LOKI_CONTROL_TOKEN` they only make the legacy `/api/*` routes
refuse every request. Use `LOKI_CONTROL_TOKEN` and, for several people or services, scoped tokens (above).

---

## Branch Protection (v5.38.0)

Auto-create feature branches for agent sessions to prevent direct commits to main.

### Enable Branch Protection

```bash
export LOKI_BRANCH_PROTECTION=true
```

When enabled:
1. Agent sessions create a feature branch: `loki/session-<timestamp>-<pid>`
2. All agent work happens on the feature branch
3. On session end, a PR is created via `gh pr create` (if GitHub CLI is available)
4. Manual review and merge to main

### Agent Action Audit Trail

All agent actions are logged to `.loki/logs/agent-audit.jsonl`:

```json
{
  "timestamp": "2026-02-12T18:30:00Z",
  "action": "git_commit",
  "agent": "development",
  "details": {"message": "Add authentication module", "files_changed": 3}
}
```

View with CLI:
```bash
loki audit log
loki audit count
```

---

## Prometheus Monitoring (v5.38.0)

OpenMetrics-compatible endpoint for monitoring with Prometheus, Grafana, or Datadog.

### Endpoint

```bash
curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" http://127.0.0.1:47821/v1/metrics
```

### Available Metrics

| Metric | Type | Description |
|--------|------|-------------|
| `loki_session_status` | gauge | 0=stopped, 1=running, 2=paused |
| `loki_iteration_current` | gauge | Current iteration number |
| `loki_iteration_max` | gauge | Max configured iterations |
| `loki_tasks_total{status}` | gauge | Tasks by status |
| `loki_agents_active` | gauge | Active agent count |
| `loki_agents_total` | gauge | Total agents registered |
| `loki_cost_usd` | gauge | Estimated cost in USD |
| `loki_events_total` | counter | Total events recorded |
| `loki_uptime_seconds` | gauge | Session uptime |

### Prometheus Configuration

```yaml
# prometheus.yml
scrape_configs:
  - job_name: 'loki-mode'
    scrape_interval: 15s
    metrics_path: /v1/metrics
    authorization:
      credentials: <LOKI_CONTROL_TOKEN>
    static_configs:
      - targets: ['127.0.0.1:47821']
```

### Grafana Dashboard

Import metrics into Grafana for visualization:
1. Add Prometheus as a data source
2. Create a new dashboard
3. Add panels for key metrics (session status, cost, tasks)

### CLI

```bash
loki metrics
loki metrics | grep loki_cost_usd
```

---

## Docker Sandbox

Isolated execution environment for security-sensitive deployments.

### Enable Sandbox

```bash
# Via environment
export LOKI_SANDBOX_MODE=true
loki start ./prd.md

# Via CLI flag
loki start ./prd.md --sandbox
```

### Sandbox Commands

```bash
# Start sandbox container
loki sandbox start

# Check status
loki sandbox status

# View logs
loki sandbox logs --follow

# Interactive shell
loki sandbox shell

# Stop sandbox
loki sandbox stop

# Rebuild image
loki sandbox build
```

### Security Features

| Feature | Description |
|---------|-------------|
| **Seccomp Profiles** | System call filtering |
| **Resource Limits** | CPU/memory constraints |
| **Network Isolation** | Restricted network access |
| **Read-only Filesystem** | Immutable base system |
| **Non-root User** | Runs as `appuser` |

### Dockerfile

> This example builds the removed classic server (port 57374). The shipped images are `docker/Dockerfile` and `docker/Dockerfile.sandbox`; they expose the Control Plane on 47821, token required when published (see `docs/DOCKER.md`).

```dockerfile
FROM python:3.11-slim

# Create non-root user
RUN useradd -m -s /bin/bash appuser

# Install dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application
COPY --chown=appuser:appuser . /app
WORKDIR /app

# Switch to non-root user
USER appuser

# Health check
HEALTHCHECK --interval=30s --timeout=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:57374/health')"

EXPOSE 57374
CMD ["python", "-m", "dashboard.server"]
```

---

## Project Registry

Multi-project orchestration and cross-project learning.

### Register Projects

```bash
# Register a project
loki projects register ~/projects/my-app

# Auto-discover projects
loki projects discover

# List registered projects
loki projects list
```

### Project Health

```bash
# Check all projects
loki projects health

# Sync project data
loki projects sync
```

### Cross-Project Tasks

Not served by the Control Plane: the classic server's `/api/registry/tasks` route is retired (it answers 410). `GET /v1/tasks` lists the
tasks of one project: the one the Control Plane serves (the directory it was started in, or the focused project).

### Shared Learnings

Access learnings from all projects:

```bash
# CLI
loki memory list
loki memory search "authentication"

# API: the classic /api/registry/learnings route is retired (410); there is no cross-project learnings route
```

---

## Staged Autonomy

Approval gates for sensitive operations.

### Enable Staged Autonomy

```bash
export LOKI_STAGED_AUTONOMY=true
```

### Autonomy Modes

| Mode | Description |
|------|-------------|
| `perpetual` | Full autonomy (default) |
| `checkpoint` | Approval at phase boundaries |
| `supervised` | Approval for each operation |

```bash
export LOKI_AUTONOMY_MODE=checkpoint
```

### Manual Approval

When staged autonomy is enabled:

1. Loki pauses before execution
2. Review proposed changes
3. Approve or reject

```bash
# Check pending approvals
loki status

# Approve and continue
loki resume

# Reject and stop
loki stop
```

---

## Path & Command Restrictions

### Allowed Paths (sandbox mount allowlist)

Restrict which host directories the Docker sandbox will bind-mount writable:

```bash
export LOKI_ALLOWED_PATHS="/app/src,/app/tests"
```

**SANDBOX-SCOPED.** Enforced by the Docker sandbox at mount time only:
`autonomy/sandbox.sh:1222` refuses to bind-mount a workspace outside the
allowlist, and `:1315` refuses a custom `--mount` whose host path is outside
it. It does **not** restrict writes the AI provider agent makes inside the
workspace, because `autonomy/run.sh` never observes those commands. Requires
`LOKI_SANDBOX_MODE=true` (default `false`); with sandbox mode off this
variable enforces nothing.

### Blocked Commands (operator CLI only)

Block dangerous commands typed into `loki sandbox run`:

```bash
export LOKI_BLOCKED_COMMANDS="rm -rf /,dd if=,mkfs,shutdown"
```

**SANDBOX-SCOPED.** Checked only against the operator-supplied argv of
`loki sandbox run <cmd>` (`autonomy/sandbox.sh:1517`). It does **not** filter
commands the AI agent issues; those are governed by the provider CLI own
permission model. Requires `LOKI_SANDBOX_MODE=true` (default `false`).

Real containment for agent activity is the Docker sandbox itself
(`autonomy/sandbox.sh`): cap-drop, seccomp, and read-only mounts, plus
optional `LOKI_SANDBOX_NETWORK=none` for full network isolation. Network
defaults to `bridge`.

**Default Blocked:**
- `rm -rf /`
- `dd if=`
- `mkfs`
- `:(){ :|:& };:` (fork bomb)

---

## Enterprise Deployment

> The examples below describe the removed classic server on port 57374, and nothing listens there now. Deploy the Control Plane with `deploy/docker-compose` (port 47821, `LOKI_CONTROL_TOKEN` required) or the `deploy/helm/autonomi` chart (service port 47821, token from a Secret).

### Docker Compose

```yaml
version: '3.8'
services:
  loki-mode:
    image: asklokesh/loki-mode:latest
    ports:
      - "57374:57374"
      - "57374:57374"
    environment:
      - LOKI_ENTERPRISE_AUTH=true
      - LOKI_ENTERPRISE_AUDIT=true
      - LOKI_DASHBOARD_HOST=0.0.0.0
      - LOKI_TLS_CERT=/certs/cert.pem
      - LOKI_TLS_KEY=/certs/key.pem
      - LOKI_BRANCH_PROTECTION=true
    volumes:
      - loki-data:/home/appuser/.loki
      - ./projects:/projects:ro
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:57374/health')"]
      interval: 30s
      timeout: 10s
      retries: 3

volumes:
  loki-data:
```

### Kubernetes

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: loki-mode
spec:
  replicas: 1
  selector:
    matchLabels:
      app: loki-mode
  template:
    metadata:
      labels:
        app: loki-mode
    spec:
      containers:
      - name: loki-mode
        image: asklokesh/loki-mode:latest
        ports:
        - containerPort: 57374
        - containerPort: 57374
        env:
        - name: LOKI_ENTERPRISE_AUTH
          value: "true"
        - name: LOKI_ENTERPRISE_AUDIT
          value: "true"
        livenessProbe:
          httpGet:
            path: /health/live
            port: 57374
          initialDelaySeconds: 10
          periodSeconds: 30
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 57374
          initialDelaySeconds: 5
          periodSeconds: 10
```

---

## Best Practices

### Security Checklist

- [ ] Set `LOKI_CONTROL_TOKEN` for API access (and `LOKI_TENANCY=1` with scoped tokens for several people or services)
- [ ] Enable `LOKI_ENTERPRISE_AUDIT` for compliance
- [ ] Use `LOKI_SANDBOX_MODE` for untrusted code
- [ ] Enable `LOKI_SANDBOX_MODE` first: SANDBOX-SCOPED, so `LOKI_ALLOWED_PATHS`
      and `LOKI_BLOCKED_COMMANDS` enforce nothing without it
- [ ] Set `LOKI_ALLOWED_PATHS` to restrict which host paths the sandbox mounts
      writable (does NOT restrict agent writes inside the workspace)
- [ ] Configure `LOKI_BLOCKED_COMMANDS` for `loki sandbox run` argv (does NOT
      filter agent-issued commands)
- [ ] Set `LOKI_SANDBOX_NETWORK=none` if the run needs no network (default `bridge`)
- [ ] Use `LOKI_STAGED_AUTONOMY` for sensitive ops
- [ ] Rotate tokens regularly
- [ ] Review audit logs periodically
- [ ] Enable `LOKI_TLS_CERT` and `LOKI_TLS_KEY` for HTTPS
- [ ] Enable `LOKI_BRANCH_PROTECTION` for feature branch workflow
- [ ] Set up `/metrics` endpoint monitoring
- [ ] Configure syslog forwarding for SIEM integration

### Token Management

- Generate separate tokens for each integration
- Use minimal scopes (principle of least privilege)
- Set expiration dates
- Revoke unused tokens immediately
- Never commit tokens to version control

### Audit Compliance

- Enable audit logging before production use
- Configure log retention per compliance requirements
- Set up log forwarding to SIEM
- Regular audit log review
