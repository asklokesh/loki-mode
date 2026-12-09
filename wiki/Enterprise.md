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

Governance-as-code through a declarative YAML or JSON policy file, evaluated by `src/policies/engine.js` (entry `src/policies/check.js`) with three results: allow, require_approval, deny. It is consulted before a `loki start` run opens its pull request (deny: no PR; require_approval: a draft PR), by `loki deploy --execute`, and by `loki merge pr`, `run` and `watch` (only when the policy names `merge`). The legacy route also calls it before each iteration (`check_policy` in `autonomy/run.sh`).

Every decision has a record: action, scope matched, rule matched, decision, reason, inputs, the policy file revision (sha256) and an id. A run's PR decision is a `policy.decided` event in its `events.jsonl`; merge and deploy decisions, and approvals, go to `.loki/policy/events.jsonl`, a change stream the Control Plane can fold into the Change.

`autonomy` (propose, execute, operate) decides pr, push and deploy. `actions.<action>` overrides one action. `rules` add scoped decisions by organisation, team, repository and risk tier for pr, push, deploy, merge, run, spend and incident; the strictest matching decision wins. merge, run, spend and incident are decided only by a policy that names them, and `pre_deployment` gate lists judge only pr, push and deploy. Today merge, pr and deploy are enforced by their commands; run, spend and incident are evaluated on request only (`loki policy check run`): no command asks the engine before it runs, spends or opens an incident, so a `max_usd` rule never fires on its own yet.

Scope. A rule's `repo` is compared with the repository the action is about: for `loki merge` the pull request's own repository, otherwise the checkout's `origin` (read with `git remote get-url`, so `url.insteadOf` applies). On github.com it reads `owner/repo`; on any other host it reads `<host>/<full path>` (`gitlab.com/group/acme/app`, `dev.azure.com/org/proj/_git/app`), so a bare `acme/app` rule never matches another host. A deny or require_approval rule whose scope key cannot be resolved (no git, no origin, no `scope` block) applies; an allow rule needs every key it names. Values are trimmed and matched case-insensitively.

A project file and a global file (`LOKI_DATA_DIR` or `~/.loki`). The project file is the policy; the global file's deny and require_approval rules and actions still apply (named `global:<rule>`) and the strictest decision wins, so a repository cannot drop an organisation's deny. Global allow rules are not inherited. A global file that cannot be loaded fails closed.

A file the engine cannot read whole fails closed: a `rules` value that is not a list, a rule that does not validate (an unknown action or result), an `actions` value that is not a map or names an unknown action, a `scope` that is not a map, or git conflict markers deny every action. Action names are matched case-insensitively, a trailing ` # comment` is ignored and a list may start at its key's indent.

Approvals. A require_approval decision prints its id and the command to answer it. There are two sources, and they prove different things:

- A local approval, `loki policy approve <decision-id> [--by <name>] [--note <text>]`, is signed with this machine's receipt signing key (the key `loki verify` checks receipts with) and records `--by`, the OS user, the git email and whether the approver is the author of the change. It is same-machine evidence: it proves that this machine's signing key signed it, not who approved and not that a second person did. It refuses to run inside a Loki build session, and a build session's shell is refused the plain forms of approving and of changing `.loki/policy` or the policies files (it may read them). That guard is not a security boundary: a build session that sets out to defeat it can, because it runs as the same OS user and can read the signing key. With LOKI_E10_STAGE exported, `LOKI_E10_STAGE= node -e "...engine...approve(...)"` approved a decision and the next check allowed it; both guards allow that command. A local approval is same-machine evidence, not proof against the build session itself; approval_source: github_review is the control that does not depend on the machine. So a local approval is NOT a second-person control; a rule that must not be self-approved sets `approval_source: github_review`. A merge or deploy decision that a local approval can answer says so when it is made.
- A GitHub review, for a rule with `approval_source: github_review`: an approving review on the pull request's current head by an account other than the pull request's author. It proves that a second GitHub account approved. A local approval does not count for such a rule.

A gate honours an approval only for the decision it answers (same action, rule, inputs and subject, same policy revision), once, and until `approval_ttl_hours` passes when the policy sets it. Only the approval's signature is trusted; the `approval.recorded` event is a record, not a control. A use is marked when the gate acts on the approval, in `policy/approvals-used.jsonl` under the Loki data directory (`LOKI_DATA_DIR`, else `~/.loki`), outside the checkout and keyed by the approval's signature, so deleting a line in the checkout or copying the approval into another checkout or worktree does not make it good again. A store that cannot be read or written refuses the approval. The bound: it is the same OS user, so this stops a file edit and a copied checkout, not a build session that sets out to defeat it. An approval lifts only the action gate: everything else at that point (a failing `pre_deployment` gate) still decides, and an approval never lifts a deny. Example (`.loki/policies.yaml`):

```yaml
autonomy: execute
scope:
  org: acme
  team: payments
  risk_tier: high
rules:
  - name: high-risk-merge-needs-approval
    action: merge
    risk_tier: high
    result: require_approval
  - name: no-merge-into-legacy
    action: merge
    repo: acme/legacy-*
    result: deny
```

`loki policy check merge` prints the decision for this repository, from any directory in it. With no policy file nothing changes. A policy file that cannot be evaluated (it does not load, node or `check.js` is missing, the check runs past 30 s) denies pr, deploy and merge (fail-closed); `LOKI_POLICY_REQUIRE_NODE=0` skips enforcement with a note when node is missing.

**Activate:** Create `.loki/policies.yaml` in your project directory.

### Audit Trail

Hash-chained logging with SHA-256. Every API call is recorded in JSONL format. Supports log rotation, syslog forwarding, and chain integrity verification.

The chain detects corruption and truncation. It is NOT tamper-proof: the hash is unkeyed and the genesis value is a constant (`dashboard/audit.py:58,194-200`), so anyone who can write the log can recompute a consistent chain over invented history. This is reproduced in `docs/AUDIT-CHAIN-THREAT-MODEL.md`. An intact chain is not evidence of integrity against a motivated writer; a broken one is good evidence of a problem.

`GET /api/compliance` summarizes the agent audit log. It is a log summary, not a compliance certification or attestation; Loki Mode holds none.

**Activate:** Enabled by default. Configure syslog with `LOKI_AUDIT_SYSLOG_HOST`.

### Integrations

One-way status sync from Loki to Jira, Linear and GitHub (`src/integrations/sync-subscriber.js`; changes are not pulled back). Slack and Teams notifications for execution updates.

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
