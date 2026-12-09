# Enterprise Features

Loki Mode includes an enterprise layer (since v5.51.0) for organizations that need observability, governance, audit logging, and integration with existing toolchains. All enterprise features are opt-in via environment variables -- when not configured, they add zero overhead.

## Documentation Index

### Architecture

**[Enterprise Architecture](../docs/enterprise/architecture.md)** -- System architecture overview including OTEL observability, policy engine, audit trail, integration layer, event bus, and the non-breaking design principles that ensure enterprise features never impact core functionality.

### Security

**[Enterprise Security](../docs/enterprise/security.md)** -- Authentication (token auth, OIDC/SSO), authorization (role-based scopes, enforced by `require_scope` on the dashboard API and active only when `LOKI_ENTERPRISE_AUTH` or OIDC is configured; with auth disabled every scope check returns allow, which is the default posture), API security (TLS, rate limiting, CORS), webhook security (HMAC-SHA256), hash-chained audit logging (detects corruption and truncation; NOT tamper-proof against an adversary with write access to the log -- see `docs/AUDIT-CHAIN-THREAT-MODEL.md`), syslog forwarding, data residency, and policy engine security.

### Performance

**[Performance Tuning](../docs/enterprise/performance.md)** -- Tuning guides for OTEL sampling and batching, policy engine caching, event bus throughput, audit log rotation, memory system token economics, and background process resource usage.

### Integrations

**[Integration Cookbook](../docs/enterprise/integration-cookbook.md)** -- Step-by-step setup guides for Slack, Microsoft Teams, Jira, Linear, and GitHub integrations. Each guide includes prerequisites, environment variables, configuration steps, verification commands, and troubleshooting tables.

### Migration


### SDKs

**[SDK Guide](../docs/enterprise/sdk-guide.md)** -- Python and TypeScript SDK quickstart, client method reference, error handling patterns, and common usage patterns including pagination, filtering, webhook processing, and audit verification.

## Feature Overview

### Observability (OTEL)

OpenTelemetry instrumentation with zero-dependency OTLP/HTTP+JSON export. Provides distributed traces across the RARV cycle, quality gates, agent lifecycle, and completion council. Metrics include task duration histograms, quality gate counters, active agent gauges, and token consumption tracking.

**Activate:** `export LOKI_OTEL_ENDPOINT="http://your-collector:4318"`

### Policy Engine

Governance-as-code through declarative YAML or JSON policy files, evaluated by `src/policies/engine.js` with three decision types (ALLOW, DENY, REQUIRE_APPROVAL). The runner calls it at one point today, `pre_execution`, before each iteration (`check_policy` in `autonomy/run.sh`); REQUIRE_APPROVAL is logged but not yet blocking.

**Activate:** Create `.loki/policies.yaml` in your project directory.

### Audit Trail

Hash-chained logging with SHA-256. Every API call is recorded in JSONL format. Supports log rotation, syslog forwarding, and chain integrity verification.

The chain detects corruption and truncation. It is NOT tamper-proof: the hash is unkeyed and the genesis value is a constant (`dashboard/audit.py:58,194-200`), so anyone who can write the log can recompute a consistent chain over invented history. This is reproduced in `docs/AUDIT-CHAIN-THREAT-MODEL.md`. An intact chain is not evidence of integrity against a motivated writer; a broken one is good evidence of a problem.

`GET /api/compliance` summarizes the agent audit log. It is a log summary, not a compliance certification or attestation; Loki Mode holds none.

**Activate:** Enabled by default. Configure syslog with `LOKI_AUDIT_SYSLOG_HOST`.

### Integrations

One-way write-back from a run to the Jira or Linear issue it came from: a comment with the outcome and an optional status move (`loki-ts/src/integrations/writeback.ts`; changes are not pulled back). ServiceNow work notes, state changes and change records behind their own settings (`loki-ts/src/integrations/servicenow.ts`; built to the Table API and tested against a stub only, never against a real instance). Slack notifications for run events. There is no outbound Teams notification. With `LOKI_OUTBOX=1` each write-back call is kept in a spool under `~/.loki/outbox` and retried with backoff by later runs. Delivery is at least once: a ServiceNow note carries a delivery marker line (`[loki-delivery <key>]`, visible to the customer when `LOKI_SERVICENOW_NOTE_FIELD=comments`; `LOKI_SERVICENOW_DELIVERY_MARKER=0` turns the marker, the check and the read-back off) that a retry checks before posting again, but a Jira or Linear comment can be posted twice if Loki is killed between the post and recording it. The spool is one JSON file per delivery in `LOKI_OUTBOX_DIR` (default `~/.loki/outbox`, kept at mode 700; a directory open to group or other is refused). Each entry is `pending` (not yet delivered, or waiting for a retry), `done` (delivered; deleted after 7 days) or `dead` (failed for good, expired after 30 days undelivered, held back by refused credentials (401 or 403) for 7 days, or set aside as malformed; deleted after 30 days). `loki outbox list` shows every entry's key, target, ticket, state, attempts, age and last error (never the comment text or a credential), `loki outbox drain` delivers what is due now, and `loki outbox clear <key>` deletes one dead entry (`--pending` also removes a pending one without delivering it, and prints its key, target, ticket and age). An entry held back by refused credentials shows `held since` in the list; it counts no attempts, and goes out on the next call once the credentials work. A spool directory shared by several machines or containers (one volume) is supported only on one rule: a delivery lock written on another host is judged by its age alone and taken over after 10 minutes, so a delivery elsewhere must finish within that time. Time: with the outbox on, one write-back call adds at most 20 seconds plus local file writes; every request, probe and read in flight stops at that deadline and the interrupted delivery is retried later (with the duplicate check). Three exceptions: a call that starts while another write-back in the same Loki process is still delivering waits for it, up to 20 seconds more; when the spool directory is refused or cannot be written, the calls fall back to single attempts that the deadline does not cover (up to 5 seconds per ServiceNow request and 10 per Jira or Linear request); and a delivery cut off by the deadline counts as an attempt. With the outbox on, a ServiceNow note is also read back by its marker after each save, so a save the instance acknowledged but dropped is sent again; with the outbox off, such a dropped note cannot be detected. When an instance answers a server error to a note-and-state update, Loki saves the note on its own and then the state; with the outbox and the marker on it first checks for the marker and does not send the note again if it is already there (or if it cannot tell), but with the outbox or the marker off that resend can duplicate a note that did land, and a note whose save was lost is not detected.

**Activate:** Set integration-specific env vars (see Integration Cookbook).

### Control Plane API

RESTful API for managing projects, runs, tasks, tenants, API keys, and audit logs. v2 API adds tenant isolation, structured event timelines, and key rotation with grace periods.

**Activate:** `loki dashboard` starts the API server on port 57374.

### SDKs

Official Python and TypeScript SDKs with zero external dependencies. Type-safe clients for all API endpoints with structured error handling.

**Install:** `pip install loki-mode-sdk` or `npm install loki-mode-sdk`

## Key Design Principles

1. **Zero overhead when disabled** -- No env var set means no imports, no threads, no I/O.
2. **Non-breaking** -- Enterprise features never change the behavior of the core RARV cycle.
3. **Fail-open for observability** -- OTEL errors are logged, never thrown.
4. **Fail-closed for security** -- Policy denials block execution.
5. **Zero external dependencies** -- All implementations use standard library only.
6. **Local-first data** -- All data stored locally unless explicitly configured otherwise.
