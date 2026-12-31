# Enterprise Features

Loki holds no security certification. The controls in place, their evidence and the gaps are in `docs/security-controls.md`; help for companies is in `docs/SUPPORT.md`.

Comprehensive guide to Loki Mode's enterprise capabilities.

---

## Overview

Enterprise features are **opt-in**, except organisations, which are on by default. This ensures:
- Zero configuration for individual developers
- No overhead for startups
- Full control for enterprises when needed

---

## Authentication, Organisations and Roles

The Control Plane (`loki dashboard`, port 47821) authenticates its owner with one token, `LOKI_CONTROL_TOKEN`, people through your identity
provider, and services with scoped API tokens. Organisations are on by default (`LOKI_TENANCY=0` turns them off).

```bash
loki enterprise org create acme --name "Acme"
loki enterprise org repos acme --add acme/api
loki enterprise user create alice
loki enterprise member add acme alice --role member      # owner, admin, operator, member or viewer
loki enterprise token create alice-laptop --org acme --user alice --expires 90
loki enterprise token list
loki enterprise token revoke alice-laptop --org acme

curl -H "Authorization: Bearer lkt_..." http://127.0.0.1:47821/v1/runs   # only acme's runs
```

Tokens are printed once and stored only as a sha256 hash; they can expire and be revoked. Roles and scopes: viewer reads runs; member also
answers blocked runs; operator also starts and cancels work; admin and owner also read the audit list and set roles, retention and spend caps. In this release runs reach the store only through the owner token
(`LOKI_CONTROL_TOKEN`): scoped tokens read and answer, and per-organisation runner tokens are not built yet. Views that span organisations or act on the machine stay with the
`LOKI_CONTROL_TOKEN` holder. Full detail: [docs/authentication.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authentication.md) and
[docs/authorization.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authorization.md).

A team grants no role of its own; `loki enterprise scope` holds a member to a team's repositories or to single ones. The old
`LOKI_ENTERPRISE_AUTH` token auth, `~/.loki/dashboard/tokens.json` and the admin, operator, viewer and auditor roles belonged to the classic
dashboard server, which was removed (#677); nothing reads them now.

---

## Audit Logging

Loki keeps three records: each run's event log
(`.loki/runs/<run id>/events.jsonl`), its signed receipt
(`.loki/runs/<run id>/receipt.json`, checked with `loki verify <run id>`), and,
on a Control Plane, the Hub's `actions` table. How to read and export each one,
the export and the stream to a SIEM, and the gaps,
are in [Audit Logging](Audit-Logging) and
[docs/audit-logging.md](https://github.com/asklokesh/loki-mode/blob/main/docs/audit-logging.md).

Removed: the dashboard audit log under `~/.loki/dashboard/audit/`,
`loki enterprise audit`, and `LOKI_AUDIT_DISABLED` / `LOKI_ENTERPRISE_AUDIT`.
Nothing has written that log since the Python dashboard server was removed.

### Tracked Actions

`GET /v1/audit` returns the Control Plane's `actions` table. These are the main kinds it writes (each row: time, actor, kind, target, result,
detail; never a token or its hash). The actor is the owner's own name, `user:<id>@<org>` for a signed-in person or their token, `service:<name>@<org>` for a service token, and `cli:<OS user>` for `loki control tenancy` / `loki enterprise` commands.

| Kind | Written when |
|------|--------------|
| `run.start`, `run.check` | a run is started, or a start is checked, from the dashboard |
| `run.stop`, `run.retry`, `run.resume` | a run is stopped, retried or resumed from the dashboard |
| `run.answer` | somebody answers a blocked run, the owner included |
| `session.pause`, `session.resume`, `session.stop`, `session.council-review` | a session control from the dashboard |
| `receipt.verify` | a receipt is verified from the dashboard |
| `checkpoint.create`, `checkpoint.rollback` | a checkpoint is created or rolled back |
| `config.update` | loki.yaml is saved from the dashboard |
| `keys.read` | the signing keys are listed |
| `workspace.save` | the workspace (organisations and projects) is saved, or the save is refused |
| `repo.instructions` | a repository's CLAUDE.md is written from the dashboard |
| `ask.start`, `ask.cancel` | an Ask question is started or cancelled |
| `service.restart`, `service.stop` | the Control Plane is restarted or stopped from the dashboard |
| `tenancy.org.create`, `tenancy.org.repos`, `tenancy.team.create`, `tenancy.team.add`, `tenancy.user.create`, `tenancy.member.add`, `tenancy.member.remove`, `tenancy.token.create`, `tenancy.token.revoke` | a tenancy command changed (or was refused to change) the store |
| `run.steer`, `run.decision`, `run.publish`, `run.ready`, `run.start_issue`, `run.start_issues`, `contract.preview`, `contract.start` | other run actions taken through the Hub |
| `runner.key`, `runner.forget`, `runner.seen`, `runner.changed` | a runner's key is trusted or forgotten, or a runner is seen or changes |
| `accuracy.override` | an owner corrects an accuracy figure |
| kinds starting `queue.` | queue changes (enqueue, cancel, lease state changes, halt and open-item caps) |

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

---

## TLS/HTTPS

The Control Plane serves plain HTTP on 127.0.0.1:47821, its default bind. `loki dashboard start
--tls-cert ... --tls-key ...` is refused (exit 2): the TLS settings
(`LOKI_TLS_CERT`, `LOKI_TLS_KEY`) belonged to the removed classic server.
On a non-loopback bind set `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` and the Control Plane serves https, or terminate TLS at a reverse proxy or Ingress in front of it. The network listener that `loki dashboard share --cert FILE --key FILE` opens is https.

---

## Sign-in through an identity provider

OIDC or SAML, one provider per organisation, with roles from its groups and SCIM to keep people and groups:

```bash
loki enterprise sign-in set main oidc --issuer https://login.example.com --client-id loki-hub \
  --client-secret env:HUB_OIDC_SECRET --base-url https://loki-hub.example.com --group-role "Hub Admins=admin" --default-role viewer
```

People then open `https://loki-hub.example.com/auth/login`. Full detail:
[docs/authentication.md](https://github.com/asklokesh/loki-mode/blob/main/docs/authentication.md). `LOKI_OIDC_ISSUER` and `LOKI_OIDC_CLIENT_ID` of the
classic dashboard server enable nothing.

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
| `loki_run_active` | gauge | 1 while the newest run is running, else 0 |
| `loki_runs_total` | gauge | Runs with a sealed receipt |
| `loki_runs_by_verdict{verdict}` | gauge | Sealed receipts by verdict |
| `loki_cost_usd` | gauge | Estimated total cost in USD |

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
3. Add panels for key metrics (active run, runs by verdict, cost)

### CLI

```bash
loki metrics prometheus
loki metrics prometheus | grep loki_cost_usd
```

---

## Docker Sandbox

Isolated execution environment for security-sensitive deployments.

### Enable Sandbox

```bash
# Run a build's sessions and checks in containers
loki start ./prd.md --isolation container
# or
export LOKI_ISOLATION=container
```

`loki start --sandbox` belonged to the removed legacy engine and is refused (exit 2). `LOKI_SANDBOX_MODE` does not put a `loki start` run in a container.

### Sandbox Commands

```bash
# Start sandbox container
loki sandbox start

# Check status
loki sandbox status

# Follow logs
loki sandbox logs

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
| **Network Isolation** | `LOKI_SANDBOX_NETWORK=none` for no network (default `bridge`) |
| **Read-only project mount** | Optional: `LOKI_SANDBOX_READONLY=true` |
| **Non-root User** | Runs as `loki` (UID 1000) |

### Images

The shipped images are `docker/Dockerfile` and `docker/Dockerfile.sandbox`;
they expose the Control Plane on 47821, token required when published (see
`docs/DOCKER.md`).

---

## Project Registry

Multi-project orchestration and cross-project learning.

### Register Projects

```bash
# Register a project
loki projects add ~/projects/my-app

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

Not served by the Control Plane: the classic server's `/api/registry/tasks` route is retired (it answers 410). `GET /v1/tasks` answers 410 too:
it listed the legacy loop's task files. Queued work is `GET /v1/queue/items`; runs are `GET /v1/runs`.

### Shared Learnings

Access learnings from all projects:

```bash
# CLI
loki memory list
loki memory search "authentication"

# API: the classic /api/registry/learnings route is retired (410); there is no cross-project learnings route
```

---

## Approval before a run acts

There are no autonomy modes: `LOKI_AUTONOMY_MODE` (perpetual, checkpoint,
supervised), `LOKI_STAGED_AUTONOMY` and per-operation approval belonged to the
removed legacy loop and are read by nothing. What exists today:

- `LOKI_CONFIRM=1` asks you, on a terminal, to confirm the plan's intent card
  before the run builds (docs/spec-first-intent.md).
- A pull request Loki opens is reviewed and merged by people, unless a person
  has allowed its kind of change with `loki merge policy`. The kinds are docs, tests, dependencies, user-interface and code (a change to data, the schema kind, is never allowed alone). A person may allow a kind only when, of its newest 10 settled changes by Loki in that repository, at least 9 were reviewed by somebody else (or, in a team of one, VERIFIED with every host check green) and stood and none was taken back. The first revert, rollback or incident of a change of that kind takes it back.

---

## Path & Command Restrictions

### Allowed Paths (sandbox mount allowlist)

Restrict which host directories the Docker sandbox will bind-mount writable:

```bash
export LOKI_ALLOWED_PATHS="/app/src,/app/tests"
```

**SANDBOX-SCOPED.** Enforced by the Docker sandbox at mount time only:
`autonomy/sandbox.sh` refuses to bind-mount a workspace outside the
allowlist, and refuses a custom `--mount` whose host path is outside it. It
does **not** restrict writes the AI provider agent makes inside the workspace.
It applies to `loki sandbox start` only.

### Blocked Commands (operator CLI only)

Block dangerous commands typed into `loki sandbox run`:

```bash
export LOKI_BLOCKED_COMMANDS="rm -rf /,dd if=,mkfs,shutdown"
```

**SANDBOX-SCOPED.** Checked only against the operator-supplied argv of
`loki sandbox run <cmd>` (`autonomy/sandbox.sh`). It does **not** filter
commands the AI agent issues; those are governed by the provider CLI own
permission model.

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

Deploy the Control Plane with `deploy/docker-compose` (port 47821,
`LOKI_CONTROL_TOKEN` required) or the `deploy/helm/autonomi` chart (service
port 47821, token from a Secret); see `deploy/helm/README.md` and
`docs/DEPLOYMENT.md`. The readiness and liveness endpoints are `/ready` and
`/health`.

---

## Best Practices

### Security Checklist

- [ ] Set `LOKI_CONTROL_TOKEN` for API access (and sign-in or scoped tokens for several people or services)
- [ ] Keep `.loki/runs/` (event logs and receipts) and check runs with `loki verify`
- [ ] Use `--isolation container` for untrusted code
- [ ] Set `LOKI_ALLOWED_PATHS` to restrict which host paths the sandbox mounts
      writable (does NOT restrict agent writes inside the workspace)
- [ ] Configure `LOKI_BLOCKED_COMMANDS` for `loki sandbox run` argv (does NOT
      filter agent-issued commands)
- [ ] Set `LOKI_SANDBOX_NETWORK=none` if a `loki sandbox` container needs no network (default `bridge`)
- [ ] Rotate tokens regularly
- [ ] Review Hub actions (`GET /v1/audit`) periodically
- [ ] Terminate TLS at a proxy or Ingress in front of the Control Plane
- [ ] Scrape `/v1/metrics` (docs/metrics.md)

### Token Management

- Generate separate tokens for each integration
- Use minimal scopes (principle of least privilege)
- Set expiration dates
- Revoke unused tokens immediately
- Never commit tokens to version control

### Audit Compliance

- Keep each run's `.loki/runs/<run id>/` directory, or a `loki receipt bundle` of it, for as long as your policy requires
- Ship `.loki/runs/*/events.jsonl` with your own log shipper, and send Hub actions with `loki audit export` or `loki audit stream` (see docs/siem-integration.md)
- Review Hub actions regularly
