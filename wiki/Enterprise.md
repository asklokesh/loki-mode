# Enterprise Features

## What is in this release and what is not

Each item below is new, and each is off by default behind the switch named, except the Change graph, which is always on and only adds data, and organisations, which are on by default. None of it has run against a real ServiceNow, Jira, Linear, GitHub review, Kubernetes cluster or other outside system: it was checked with stub tests and an independent code review only.

- Change graph: runs carry a `change_id`, and the Control Plane answers `GET /v1/changes`. Always on, additive.
- Policy decisions for `pr`, `deploy` and `merge`, each decision recorded, with signed local approvals and a `github_review` approval source. On only when a policies file names the action.
- Adapters with a durable outbox and a ServiceNow adapter, and `loki outbox`. Switch: `LOKI_OUTBOX=1` and the `LOKI_SERVICENOW_*` settings.
- Organisations, people, roles and scoped API tokens, on by default (`LOKI_TENANCY=0` turns them off). A token cannot ship runs, and per-organisation runner tokens are not built.
- Sign-in through an identity provider (OIDC or SAML) and SCIM: `loki enterprise sign-in`.
- Retention, spend caps, an audit export and an audit stream: `loki enterprise retention`, `loki enterprise cap`, `loki audit export`, `loki audit stream`.
- A Postgres store several Hubs write to at once: `LOKI_CONTROL_DB=postgres://...`.
- A durable work queue and `loki queue work`. Switch: `LOKI_QUEUE=control`.
- A signed attestation bundle and a NIST SSDF control mapping. Switch: `LOKI_ATTEST=1`.
- Standards packs: read-only checks, reported only. Switches: `LOKI_STANDARDS=1`, `LOKI_STANDARDS_REPO=1`.
- Dashboard: a Changes list and page, a leader Overview, and a read-only Organisation area.
- Install profiles: enterprise and air-gapped Helm values and a Compose override.

Not built: per-team roles, Harness and Jenkins adapters.

Loki Mode includes an enterprise layer (since v5.51.0) for organizations that need observability, governance, audit logging, and integration with existing toolchains. Most enterprise features are off until configured; organisations are on by default (`LOKI_TENANCY=0` turns them off).

## Documentation Index

### Security

**[Authentication](../docs/authentication.md)** and **[Authorization](../docs/authorization.md)** -- The owner token (`LOKI_CONTROL_TOKEN`), sign-in through an identity provider, organisations, roles (owner, admin, operator, member, viewer) and scoped API tokens on the Control Plane. A team grants no role of its own; `loki enterprise scope` holds a member to a team's repositories or to single ones. Hash-chained audit logging detects corruption and truncation; it is NOT tamper-proof against an adversary with write access to the log (see `docs/AUDIT-CHAIN-THREAT-MODEL.md`).

## Feature Overview

### Observability (OTEL)

OpenTelemetry traces over OTLP/HTTP, sent by `loki start` itself when `LOKI_TRACE_ENDPOINT` is set (or written to a folder with `LOKI_TRACE_FILE`): a span for the run and one per stage, session, model call, tool and check. A span the collector could not take is kept and sent at the next start.

**Activate:** `LOKI_TRACE_ENDPOINT="http://your-collector:4318" loki start ./prd.md` (details: docs/environment-variables.md)

### Policy Engine

Governance-as-code through a declarative YAML or JSON policy file, evaluated by `src/policies/engine.js` (entry `src/policies/check.js`) with three results: allow, require_approval, deny. It is consulted before a `loki start` run opens its pull request (deny: no PR; require_approval: a draft PR), by `loki deploy --execute`, and by `loki merge pr`, `run` and `watch` (only when the policy names `merge`).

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

`loki policy approvals` lists the recorded approvals and `loki policy decisions` the decisions and approvals made outside a run. `loki policy check merge` prints the decision for this repository, from any directory in it. With no policy file nothing changes. A policy file that cannot be evaluated (it does not load, node or `check.js` is missing, the check runs past 30 s) denies pr, deploy and merge (fail-closed); `LOKI_POLICY_REQUIRE_NODE=0` skips enforcement with a note when node is missing.

**Activate:** Create `.loki/policies.yaml` in your project directory.

### Audit Trail

Each run writes an append-only event log (`.loki/runs/<run id>/events.jsonl`) and, at the end, a receipt that records the SHA-256 of that log and is signed with an Ed25519 key; `loki verify <run id>` checks both. On a Control Plane, actions taken through the Hub are rows in its `actions` table, read with `GET /v1/audit` (the owner token, or an `org:admin` token for its own organisation's rows). See [Audit Logging](Audit-Logging).

`loki audit export` writes runs, Hub actions and policy decisions as JSON lines or CSV, `loki audit stream add NAME --to URL` sends them to a webhook or syslog collector, and `loki enterprise retention <org> --audit DAYS` limits how long the rows are kept (they are kept until that is set). The receipt key normally lives on the machine that ran the run, so a receipt does not protect against someone who controls that machine (`docs/AUDIT-CHAIN-THREAT-MODEL.md`).

Removed: the hash-chained dashboard audit log under `~/.loki/dashboard/audit/`, its log rotation and syslog forwarding (`LOKI_AUDIT_SYSLOG_HOST` and the other `LOKI_AUDIT_*` settings), and `GET /api/compliance`, which now answers 410. `python3 autonomy/lib/audit_verify.py verify <dir>` still checks a log an older install left behind; that chain is unkeyed, so it detects corruption and truncation but not a deliberate rewrite.

**Activate:** Nothing to turn on.

### Integrations

One-way write-back from a run to the Jira or Linear issue it came from: a comment with the outcome and an optional status move (`loki-ts/src/integrations/writeback.ts`; changes are not pulled back). ServiceNow work notes, state changes and change records behind their own settings (`loki-ts/src/integrations/servicenow.ts`; built to the Table API and tested against a stub only, never against a real instance). Slack notifications for run events. Run notices can also go to Teams (`LOKI_TEAMS_WEBHOOK_URL`), email or a signed webhook. With `LOKI_OUTBOX=1` each write-back call is kept in a spool under `~/.loki/outbox` and retried with backoff by later runs. Delivery is at least once: a ServiceNow note carries a delivery marker line (`[loki-delivery <key>]`, visible to the customer when `LOKI_SERVICENOW_NOTE_FIELD=comments`; `LOKI_SERVICENOW_DELIVERY_MARKER=0` turns the marker, the check and the read-back off) that a retry checks before posting again, but a Jira or Linear comment can be posted twice if Loki is killed between the post and recording it. The spool is one JSON file per delivery in `LOKI_OUTBOX_DIR` (default `~/.loki/outbox`, kept at mode 700; a directory open to group or other is refused). Each entry is `pending` (not yet delivered, or waiting for a retry), `done` (delivered; deleted after 7 days) or `dead` (failed for good, expired after 30 days undelivered, held back by refused credentials (401 or 403) for 7 days, or set aside as malformed; deleted after 30 days). `loki outbox list` shows every entry's key, target, ticket, state, attempts, age and last error (never the comment text or a credential), `loki outbox drain` delivers what is due now, and `loki outbox clear <key>` deletes one dead entry (`--pending` also removes a pending one without delivering it, and prints its key, target, ticket and age). An entry held back by refused credentials shows `held since` in the list; it counts no attempts, and goes out on the next call once the credentials work. A spool directory shared by several machines or containers (one volume) is supported only on one rule: a delivery lock written on another host is judged by its age alone and taken over after 10 minutes, so a delivery elsewhere must finish within that time. Time: with the outbox on, one write-back call adds at most 20 seconds plus local file writes; every request, probe and read in flight stops at that deadline and the interrupted delivery is retried later (with the duplicate check). Three exceptions: a call that starts while another write-back in the same Loki process is still delivering waits for it, up to 20 seconds more; when the spool directory is refused or cannot be written, the calls fall back to single attempts that the deadline does not cover (up to 5 seconds per ServiceNow request and 10 per Jira or Linear request); and a delivery cut off by the deadline counts as an attempt. With the outbox on, a ServiceNow note is also read back by its marker after each save, so a save the instance acknowledged but dropped is sent again; with the outbox off, such a dropped note cannot be detected. When an instance answers a server error to a note-and-state update, Loki saves the note on its own and then the state; with the outbox and the marker on it first checks for the marker and does not send the note again if it is already there (or if it cannot tell), but with the outbox or the marker off that resend can duplicate a note that did land, and a note whose save was lost is not detected.

**Activate:** Set integration-specific env vars (see Integration Cookbook).

### Control Plane API

The Control Plane serves the `/v1/*` API: runs, their events and live stream, changes, cost, audit, and organisation members and tokens (see `docs/authorization.md` for which route needs which scope). There is no v2 API and no key rotation; a token is revoked and a new one created.

**Activate:** `loki dashboard` (or `loki control serve`) starts it on port 47821.

### Work queue (`LOKI_QUEUE=control`)

New in this release, off by default, and exercised against stub runs only (no model run is started by its tests). With `LOKI_QUEUE` unset nothing below happens: `loki queue` keeps its file queue (`.loki/issue-queue.json`) byte for byte, the trigger server keeps its in-memory queue, and the Control Plane does not mount `/v1/queue`.

**Turn it on:** start the Control Plane with `LOKI_QUEUE=control loki control serve`, and set `LOKI_QUEUE=control` (plus `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN` when the server is not this machine's) wherever `loki queue` or the trigger server runs (`loki runner start` sets it by itself, docs/runner.md).

**What it does:** `loki queue add|list|remove|clear|run` use the store, scoped to the checkout's repository (its GitHub origin; a checkout with none is a repository of its own). `loki queue work` is a worker: it takes its checkout's lock, leases one item, runs `loki start <issue>` with the same runner `loki queue run` uses, renews its lease while the run lasts, and completes or fails the item. `loki queue work --once` does one item (the Helm one-shot consumer). Trigger server jobs (`/jobs`, Slack, Linear, Jira, Teams) are queued in the store, so a job accepted before a restart still runs after it.

**Caps:** at most `LOKI_QUEUE_MAX_ACTIVE` (4) items run at once across every worker on the store, and `LOKI_QUEUE_MAX_ACTIVE_PER_REPO` (1) per repository. One queue worker runs in a checkout at a time; a second run of one repository needs its own checkout. The caps cover only work leased from the store: `loki start`, `loki issues run`, `loki workspace run` and the other run commands keep their own limits.

**Delivery is at least once.** An item can run twice when: a worker or trigger server is killed (SIGKILL) while its run goes on, and the item's lease then expires and another worker runs it; a worker cut off from the store for a whole lease stops its run, but a run started by a trigger server is not stopped; a replay arrives after the retention window (`LOKI_QUEUE_RETENTION_DAYS`, 30 days); the store took an item but its answer was lost, the item was put in the file queue, and `loki queue run` ran it from the file while the store was away (the next `loki queue` command that reaches the store cancels the store's copy if it has not started; one that already started runs twice). A run refused because another loki run is active in the checkout is handed back to the queue, not failed.

**Moving the file queue is one way:** with the switch on, items left in `.loki/issue-queue.json` move into the store on the next `loki queue` command and leave the file once stored. Turning the switch off does not bring them back.

**Limits of this release:** API tokens are limited by scope: a token with `runs:read` lists and reads its organisation's items, an `intake` token adds them, a `worker` token leases them, and cancelling needs `work:start`; halt and cap settings are owner only. On a loopback bind they answer loopback requests only; on any other bind only with `LOKI_CONTROL_TOKEN`, and never a browser: on a network bind the queue is reachable by anyone holding the owner token (that is how a worker on another machine leases), and starting runs from the dashboard is not. Stopping a run stops its process group (SIGTERM, then SIGKILL after `LOKI_QUEUE_KILL_GRACE_SEC`); a process the run started in its own session (setsid) is outside the group and keeps running. A job run after a trigger server restart, or by another trigger server, sends no Slack or Linear reply (reply addresses are never stored). One store is served from one machine: lease expiry compares that machine's clock, so do not serve one SQLite file from servers on several machines. A ref or request holding a secret-looking value is refused, not stored. `/metrics` queue depth on the trigger server counts only its in-memory queue.

### Campaigns (`LOKI_QUEUE=control`)

New in this release, off by default, and exercised against stub runs only (no model run is started by its tests). A campaign is a named list of GitHub issues, or one instruction applied in a list of repositories, worked through the work queue above, with a concurrency limit, optional stop conditions and one status view. With `LOKI_QUEUE` unset, `loki queue campaign` prints one usage line and exits 2 without a request, and the Control Plane does not mount `/v1/campaigns`.

**Turn it on:** the same switch as the work queue (`LOKI_QUEUE=control` on the Control Plane and wherever the command runs).

**Use it:** `loki queue campaign create <name> --file issues.txt [--concurrency N] [--stop-after-failures N] [--max-runs N] [--no-pr]` (or issue refs as arguments; add `--dry-run` to print exactly what would be queued, in order, and every refused line with its reason, without sending anything), then `loki queue campaign start <name>`. The items are run by `loki queue work` (or `loki queue run`) in a checkout of each item's repository; nothing new runs them. `pause` lets running items finish and starts nothing new; `resume` continues; `stop` cancels what has not started and lets running items finish (`stop --cancel-running` stops those too); `status <name>` shows counts by state, what is running, what is waiting in the queue, each failed item with its reason on one line, items waiting on a person (a BLOCKED or SPEC_CONFLICT run), and the roll-up of the items' Changes: verdicts, pull requests and cost. The cost is shown as a total only when every finished item has a recorded Change with a known cost; otherwise it says how many are unknown and the known part. `status` with no name lists campaigns.

**The list:** one issue per line (owner/repo#N or a GitHub issue URL); blank lines and lines starting with `# ` or `//` are comments. At most 5000 items and 1 MiB. A bare `#N`, a flag, a path or free text is refused, and so is a duplicate (both lines are named); one refused line refuses the whole create.

**Resumable:** a campaign is rows in the Control Plane store. Every lease a worker takes tops each running campaign up to its concurrency, and every finished or cancelled item records its end, so stopping every process and starting the server and workers again continues it. A create is sent in batches and is idempotent: run again after it was cut off, it finishes the same campaign, and a campaign whose items are not all stored cannot start. Two people creating or starting the same campaign at once make one campaign and start it once.

**One instruction across repositories:** `loki queue campaign create <name> --instruction-file change.md --repos repos.txt --map checkouts.txt` applies one instruction in each listed repository. `repos.txt` lists owner/repo, one per line; `checkouts.txt` maps each to a checkout already on this machine (`owner/repo /path/to/checkout` per line). Each path must be an existing directory that is the top of a git checkout whose GitHub origin is that repository, and each repository may appear once; anything else is refused with the line named. The instruction is stored once on the campaign, at most 8000 characters, and is refused when it is empty, holds a control character other than newline and tab, or holds a secret-looking value. An instruction may start with a dash: the run receives it as task text after `--`, never as a flag. Trailing newlines at the end of the file are dropped; every other byte is kept. Run the items with `loki queue campaign work` on the machine that holds the checkouts: it checks the instruction and the checkout again, takes that checkout's queue lock, and runs `loki start --brief=<instruction>` there, with the checkout as the working directory and nothing else taken from the campaign onto the command line. Each item has its own Change.

**Limits of this release:** a campaign does not clone or check out anything: issue items need a `loki queue work` worker in a checkout of each repository, and instruction items need `loki queue campaign work` on the machine that holds the mapped checkouts. The effective concurrency is the smallest of the campaign's limit, `LOKI_QUEUE_MAX_ACTIVE` (4) and `LOKI_QUEUE_MAX_ACTIVE_PER_REPO` (1) per repository; `--dry-run` and `status` print it. An issue already open in the queue outside the campaign is skipped and named, never cancelled by it. There is no spend cap on a campaign (a run cap, `--max-runs`, counts runs started). The campaign routes are owner only.

### Delivery record (`~/.loki/delivery.json`)

New in this release, off by default, and exercised against a stub deploy CLI and a stub `gh` only (no real deploy and no real GitHub call in its tests). With no `delivery.json` (in `LOKI_DATA_DIR`, else `~/.loki`) nothing below happens: `loki deploy`, `loki deploy status`, `loki rollback` and `loki status` print what they printed before, and no `gh` call is made. A file that does not validate turns everything off and says why on one stderr line.

**The keys:** `"record_deploys": true` puts every deploy `loki deploy --execute` runs on its Change. `"repos": {"owner/name": {"provider": "github_actions", "workflow": "deploy.yml", "environment": "production"}}` turns on the pipeline watch for that repository.

**A deploy Loki performs** is recorded after its signed deploy record (`.loki/deploys/`) as one `deploy.recorded` line in `<repo>/.loki/delivery/events.jsonl`: the Change, the environment, the status the signed record proves (succeeded, failed, or rolled_back when the automatic rollback ran), the commit, the times, the record's sha256 and the id of the policy decision that allowed it. The Change is the one whose Loki run sealed the deployed commit (`LOKI_CHANGE_ID` overrides it when it is a valid change id); a deploy of a commit no Loki run produced is not linked to any Change, and one line says so. The line is signed with the receipt key only when the deploy record is, and the Control Plane counts it only when that signature verifies against its keys: it is then part of the signed record (`counted` and `signed` true; `in_signed_log` stays false, because it is not in a run log). An unsigned or edited line is listed and not counted. Recording never changes the deploy's exit code or output: it runs after the deploy's own result lines and is stopped after 10 s.

**A deploy Loki observes** (GitHub Actions, read with `gh`): after a Change's pull request merges, `loki deploy status <change-id | pr>` and the Control Plane's pull request refresh read the configured workflow's run for the merge commit (two `gh` calls per pull request; the Control Plane reads at most 10 Changes, 20 calls, per pass and passes are at least 60 s apart). It is recorded with source `observed:github_actions` and shown as observed everywhere. It is never signed and never counted. A `gh` failure or rate limit keeps the previous value and prints one line. A Change stops being read once a run of its merge commit is observed succeeded; one observed failed is read again for `failed_recheck_hours` after its newest observation (a third key, 24 by default, 0 to stop at the first failure), so a workflow re-run that succeeds is recorded.

**What counting proves, and its two bounds.** A counted deploy is bound to a run of the Change: the line names the run that sealed the deployed commit and that run's receipt digest, the run's receipt verified on this machine before the line was written, and the Control Plane counts the line only when that run is in the same source, belongs to the Change, is attested and untampered, and sealed that digest. (a) The Control Plane checks the signature with the keys it holds: this machine's own receipt key, `LOKI_RECEIPT_RETIRED_PUBKEYS`, and `LOKI_CP_RECEIPT_PUBKEYS` (colon-separated Ed25519 public key PEM files). A Control Plane that holds none of the deploying machine's public key, such as a shared one run elsewhere, lists every performed deploy from that machine as not counted; give it the key with `LOKI_CP_RECEIPT_PUBKEYS`. (b) The stream lives in the checkout and the receipt signing key is readable by the same OS user, so any process running as that user (a build session included) can write a line that counts, including one that relabels an observed deploy as performed. "Observed is never counted" holds for honest code on the machine that holds the key; as a property of the data alone it holds only on a Control Plane that holds no private key. A counted deploy is same-machine evidence, as a local approval is, not proof against a process on that machine.

**Where it goes:** the Control Plane shipper sends `.loki/delivery/events.jsonl` with the run logs. `GET /v1/changes/:id` lists each deploy with `source` and `signed`; `loki status` lists the deploys of the shown run's Change.

**Limits of this release:** GitHub Actions only; Harness and Jenkins are not built. Only the final status of a deploy is recorded (no `started` event). `loki rollback deploy` prints the rollback command and records nothing; the rollback that is recorded is the automatic one `loki deploy --execute --auto-rollback` runs.

### SDKs

Official Python and TypeScript SDKs with zero external dependencies. Clients for the Control Plane's run, event and audit endpoints (not the whole `/v1` API), with structured error handling.

**Install:** `pip install loki-mode-sdk` or `npm install loki-mode-sdk`

## Key Design Principles

1. **Off means off** -- An integration that is not configured sends nothing.
2. **Non-breaking** -- Enterprise features never change the behavior of the core RARV cycle.
3. **Fail-open for observability** -- OTEL errors are logged, never thrown.
4. **Fail-closed for security** -- Policy denials block execution.
5. **Zero external dependencies** -- The SDKs use the standard library only.
6. **Local-first data** -- All data stored locally unless explicitly configured otherwise.
