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

YAML the reader accepts. `.loki/policies.json` is read as JSON and is always accepted (a key repeated in one object is refused). `.loki/policies.yaml` is read by a small reader that accepts exactly this subset: block maps (`key: value`, keys may be quoted), block lists (`- item`, `- key: value` items holding a map, a lone `-` above an indented map, a list at its key's own indent), one-line scalars (plain, double or single quoted, true, false, null, ~, numbers), one-line flow lists of scalars (`[a, b]`), full-line and trailing ` #` comments, and one leading `---`. Anything else is a load error that names the line and the reason, and a load error denies pr, deploy and merge (fail-closed): a line indented deeper than its block (a value continued on a second line), a block scalar (`|` or `>`), a flow map (`{...}`), a list or map inside a flow list, an anchor (`&`), alias (`*`), merge key (`<<`) or tag (`!`), a key with no value, a line that is not `key: value` where one is expected, a tab in the indentation, a duplicate key at any level, a second document (`---` or `...` after content), a quote that does not close on its line, and a file that is empty or holds only comments (a torn write). Write anything longer as JSON.

Top-level keys. A policies file may use autonomy, actions, rules, scope, approval_ttl_hours, pre_execution, pre_deployment, resource, data, approval_gates and claude_permissions, at the top or all under one `policies` key. Any other top-level key (a typo such as `action`, `Actions`, a `policy:` wrapper, a key beside `policies`) denies every action and the reason names the key and the allowed keys.

Worktrees. Loki writes `.loki/.gitignore` with `*`, so the policies file is not tracked and a linked git worktree has none of its own. The policy, the approvals and the decision log of the main checkout (the directory above `git rev-parse --git-common-dir`) govern every linked worktree and every subdirectory: `loki merge`, `loki policy`, `loki deploy --execute` and the pull request gate of a `loki start` run all read them there. A policies file placed inside a linked worktree is refused (every action is denied, naming the main checkout) rather than read or skipped. A directory that is not a linked worktree (the main checkout, or a subproject directory with its own `.loki`) is read as before.

What changed for an existing policies file (A2 review fixes). A trailing ` # comment` is now removed from an unquoted value, which cuts both ways: `autonomy: operate # full` used to be the unknown level `operate # full` and denied everything, and now reads `operate`; `gates: [tests] # unit only` used to be the plain text `[tests] # unit only`, which no gate list matched, and now is the list `[tests]`, so a pr or deploy without the `tests` gate is denied. A YAML file that uses a form outside the subset above, a duplicate key, or an unknown top-level key, which used to be read in part or ignored, now fails closed with the line or the key named.

Approvals. A require_approval decision prints its id and the command to answer it. There are two sources, and they prove different things:

- A local approval, `loki policy approve <decision-id> [--by <name>] [--note <text>]`, is signed with this machine's receipt signing key (the key `loki verify` checks receipts with) and records `--by`, the OS user, the git email and whether the approver is the author of the change. It is same-machine evidence: it proves that this machine's signing key signed it, not who approved and not that a second person did. It refuses to run inside a Loki build session, and a build session's shell is refused the plain forms of approving and of changing `.loki/policy` or the policies files (it may read them). That guard is not a security boundary: a build session that sets out to defeat it can, because it runs as the same OS user and can read the signing key. With LOKI_E10_STAGE exported, `LOKI_E10_STAGE= node -e "...engine...approve(...)"` approved a decision and the next check allowed it; both guards allow that command. A local approval is same-machine evidence, not proof against the build session itself; approval_source: github_review is the control that does not depend on the machine. So a local approval is NOT a second-person control; a rule that must not be self-approved sets `approval_source: github_review`. A merge or deploy decision that a local approval can answer says so when it is made.
- A GitHub review, for a rule with `approval_source: github_review`: an approving review on the pull request's current head by an account other than the pull request's author. It proves that a second GitHub account approved. A local approval does not count for such a rule.

A gate honours an approval only for the decision it answers (same action, rule, inputs and subject, same policy revision), once, and until `approval_ttl_hours` passes when the policy sets it. Only the approval's signature is trusted; the `approval.recorded` event is a record, not a control. A use is marked when the gate acts on the approval, in `policy/approvals-used.jsonl` under the Loki data directory (`LOKI_DATA_DIR`, else `~/.loki`), outside the checkout and keyed by the approval's signature, so deleting a line in the checkout or copying the approval into another checkout or worktree does not make it good again. A store that cannot be read or written refuses the approval. The bound: it is the same OS user, so this stops a file edit and a copied checkout, not a build session that sets out to defeat it. An approval lifts only the action gate: everything else at that point (a failing `pre_deployment` gate) still decides, and an approval never lifts a deny. Every matching require_approval rule and the action gate are separate requirements, each with its own decision id: a GitHub review answers only a rule with `approval_source: github_review`, and a local approval answers only the requirement whose id it signed. The decision is allow only when every requirement is answered; until then the refusal names each unanswered rule and what would answer it (the approve command with its id, or a GitHub review). A project file can add requirements but cannot remove or weaken a global one: the global file's rules still apply beside the project's, a project `scope` block cannot move a global rule out of the global file's own scope, and the shorter `approval_ttl_hours` of the two wins. An inherited global rule is matched against the caller's scope, the global file's own `scope` block and the origin, never the project's `scope` block (a key none of them sets is unresolved, so the rule applies). Rule names must be unique, and `global:`, `actions.`, `autonomy` and `policy-file` are reserved, because each requirement is keyed by its name. Example (`.loki/policies.yaml`):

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

One-way write-back from a run to the Jira or Linear issue it came from: a comment with the outcome and an optional status move (`loki-ts/src/integrations/writeback.ts`; changes are not pulled back). ServiceNow work notes, state changes and change records behind their own settings (`loki-ts/src/integrations/servicenow.ts`; built to the Table API and tested against a stub only, never against a real instance). Slack notifications for run events. There is no outbound Teams notification. With `LOKI_OUTBOX=1` each write-back call is kept in a spool under `~/.loki/outbox` and retried with backoff by later runs. Delivery is at least once: a ServiceNow note carries a delivery marker line (`[loki-delivery <key>]`, visible to the customer when `LOKI_SERVICENOW_NOTE_FIELD=comments`; `LOKI_SERVICENOW_DELIVERY_MARKER=0` turns the marker, the check and the read-back off) that a retry checks before posting again, but a Jira or Linear comment can be posted twice if Loki is killed between the post and recording it. The spool is one JSON file per delivery in `LOKI_OUTBOX_DIR` (default `~/.loki/outbox`, kept at mode 700; a directory open to group or other is refused). Each entry is `pending` (not yet delivered, or waiting for a retry), `done` (delivered; deleted after 7 days) or `dead` (failed for good, expired after 30 days undelivered, held back by refused credentials (401 or 403) for 7 days, or set aside as malformed; deleted after 30 days). `loki outbox list` shows every entry's key, target, ticket, state, attempts, age and last error (never the comment text or a credential), `loki outbox drain` delivers what is due now, and `loki outbox clear <key>` deletes one dead entry (`--pending` also removes a pending one without delivering it, and prints its key, target, ticket and age). An entry held back by refused credentials shows `held since` in the list; it counts no attempts, and goes out on the next call once the credentials work. A spool directory shared by several machines or containers (one volume) is supported only on one rule: a delivery lock written on another host is judged by its age alone and taken over after 10 minutes, so a delivery elsewhere must finish within that time. Time: with the outbox on, one write-back call adds at most 20 seconds plus local file writes; every request, probe and read in flight stops at that deadline and the interrupted delivery is retried later (with the duplicate check). Three exceptions: a call that starts while another write-back in the same Loki process is still delivering waits for it, up to 20 seconds more; when the spool directory is refused or cannot be written, the calls fall back to single attempts that the deadline does not cover (up to 5 seconds per ServiceNow request and 10 per Jira or Linear request); and a delivery cut off by the deadline counts as an attempt. With the outbox on, a ServiceNow note is also read back by its marker after each save, so a save the instance acknowledged but dropped is sent again; with the outbox off, such a dropped note cannot be detected. When an instance answers a server error to a note-and-state update, Loki saves the note on its own and then the state; with the outbox and the marker on it first checks for the marker and does not send the note again if it is already there (or if it cannot tell), but with the outbox or the marker off that resend can duplicate a note that did land, and a note whose save was lost is not detected.

**Activate:** Set integration-specific env vars (see Integration Cookbook).

### Control Plane API

RESTful API for managing projects, runs, tasks, tenants, API keys, and audit logs. v2 API adds tenant isolation, structured event timelines, and key rotation with grace periods.

**Activate:** `loki dashboard` starts the API server on port 57374.

### Work queue (`LOKI_QUEUE=control`)

New in this release, off by default, and exercised against stub runs only (no model run is started by its tests). With `LOKI_QUEUE` unset nothing below happens: `loki queue` keeps its file queue (`.loki/issue-queue.json`) byte for byte, the trigger server keeps its in-memory queue, and the Control Plane does not mount `/v1/queue`.

**Turn it on:** start the Control Plane with `LOKI_QUEUE=control loki control serve`, and set `LOKI_QUEUE=control` (plus `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN` when the server is not this machine's) wherever `loki queue`, the trigger server or `autonomy/queue-consumer.sh` (`LOKI_QUEUE_BACKEND=control`) runs.

**What it does:** `loki queue add|list|remove|clear|run` use the store, scoped to the checkout's repository (its GitHub origin; a checkout with none is a repository of its own). `loki queue work` is a worker: it takes its checkout's lock, leases one item, runs `loki start <issue>` with the same runner `loki queue run` uses, renews its lease while the run lasts, and completes or fails the item. `loki queue work --once` does one item (the Helm one-shot consumer). Trigger server jobs (`/jobs`, Slack, Linear, Jira, Teams) are queued in the store, so a job accepted before a restart still runs after it.

**Caps:** at most `LOKI_QUEUE_MAX_ACTIVE` (4) items run at once across every worker on the store, and `LOKI_QUEUE_MAX_ACTIVE_PER_REPO` (1) per repository. One queue worker runs in a checkout at a time; a second run of one repository needs its own checkout. The caps cover only work leased from the store: `loki start`, `loki issues run`, `loki workspace run` and the other run commands keep their own limits.

**Delivery is at least once.** An item can run twice when: a worker or trigger server is killed (SIGKILL) while its run goes on, and the item's lease then expires and another worker runs it; a worker cut off from the store for a whole lease stops its run, but a run started by a trigger server is not stopped; a replay arrives after the retention window (`LOKI_QUEUE_RETENTION_DAYS`, 30 days); the store took an item but its answer was lost, the item was put in the file queue, and `loki queue run` ran it from the file while the store was away (the next `loki queue` command that reaches the store cancels the store's copy if it has not started; one that already started runs twice). A run refused because another loki run is active in the checkout is handed back to the queue, not failed.

**Moving the file queue is one way:** with the switch on, items left in `.loki/issue-queue.json` move into the store on the next `loki queue` command and leave the file once stored. Turning the switch off does not bring them back.

**Limits of this release:** the routes are owner only (a scoped API token gets 403) and items are not filtered by organisation. On a loopback bind they answer loopback requests only; on any other bind only with `LOKI_CONTROL_TOKEN`, and never a browser: on a network bind the queue is reachable by anyone holding the owner token (that is how a worker on another machine leases), and starting runs from the dashboard is not. Stopping a run stops its process group (SIGTERM, then SIGKILL after `LOKI_QUEUE_KILL_GRACE_SEC`); a process the run started in its own session (setsid) is outside the group and keeps running. A job run after a trigger server restart, or by another trigger server, sends no Slack or Linear reply (reply addresses are never stored). One store is served from one machine: lease expiry compares that machine's clock, so do not serve one SQLite file from servers on several machines. A ref or request holding a secret-looking value is refused, not stored. `/metrics` queue depth on the trigger server counts only its in-memory queue.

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
