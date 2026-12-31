# Deploying Loki Mode as a build service

You deployed it. Now what starts a build?

That is the question this document answers, because it is the one a fresh
deployment does not answer for you. The pods are running, `/health` returns
200, and nothing is happening. Three things can start a build, and you have to
set up at least one of them deliberately.

To choose between a laptop, a team server, Kubernetes and a disconnected site, see
[deployment-modes.md](deployment-modes.md).

- [The shape of a deployment](#the-shape-of-a-deployment)
- [Path 1: a GitHub webhook](#path-1-a-github-webhook)
- [Path 2: manual enqueue](#path-2-manual-enqueue)
- [Path 3: the API endpoint](#path-3-the-api-endpoint)
- [Triggers that do not exist yet](#triggers-that-do-not-exist-yet)
- [Kubernetes (Helm)](#kubernetes-helm)
- [Single node (Docker Compose)](#single-node-docker-compose)
- [The Hub as a service](#the-hub-as-a-service)
- [Things that will bite you](#things-that-will-bite-you)
- [Moving a proven build to production](#moving-a-proven-build-to-production)

---

## The shape of a deployment

On Kubernetes (`deploy/helm/autonomi`), three parts and the Hub's queue:

```
GitHub  --webhook-->  receiver  --enqueue-->  Hub queue  --lease-->  worker  --> loki start --pr
                   (trigger-server.py)      (Control Plane)       (loki queue work)
```

The **receiver** (`autonomy/trigger-server.py`, `receiver.enabled=true`, off by
default) checks the webhook's HMAC signature and turns an opened issue into a
`start` item on the Control Plane's work queue. It holds an intake-role API
token (it may add queue items for its organisation's repositories and nothing
else) and never the owner token, a model key or a GitHub token, so it builds
nothing.

The **workers** (`loki queue work`, `worker.mode` deployment or serverless with
`worker.hubQueue.enabled`) lease one item at a time and run it. This is where
builds happen, where the money is spent, and where your source code is checked
out. See [Runs in pods](#runs-in-pods).

Only GitHub `issues` deliveries take this route. Every other trigger (pull
request pushes, failed CI runs, review comments, Sentry, PagerDuty, `/jobs`,
Slack, Linear, Jira, Teams) still runs `loki start` inside the receiver pod,
which has no credentials, so those runs fail there. Subscribe the webhook to
**Issues** only on Kubernetes.

On a single node (Docker Compose) the shape differs; see
[Single node](#single-node-docker-compose).

---

## Path 1: a GitHub webhook

This is the default path and the one most deployments want.

### 1. Get a secret into the deployment

The receiver requires a webhook secret. Without one it starts (so `/health`
stays up for your probes) and rejects **every** webhook with 503. It never
silently accepts unauthenticated builds. Generate one:

```bash
openssl rand -hex 32
```

Helm (`deploy/helm/autonomi`): put it in a Secret you manage (sealed-secrets,
External Secrets Operator, a Vault injector) and name it; the chart never takes
the webhook secret as a value:

```bash
kubectl create secret generic gh-hook --from-literal=github-webhook-secret='<that value>'
# the receiver's own token: role intake (queue:enqueue only), in an organisation
# that lists the repositories (docs/authentication.md)
loki enterprise token create hook-intake --org acme --role intake
kubectl create secret generic loki-intake --from-literal=token='<the lkt_ token>'
helm upgrade --install loki deploy/helm/autonomi \
  --set worker.mode=deployment --set worker.hubQueue.enabled=true \
  --set controlplane.tenancy=true \
  --set receiver.enabled=true --set receiver.webhookSecret.name=gh-hook \
  --set receiver.tokenSecret.name=loki-intake
```

The workers need the model key and a GitHub token in the chart's Secret
(`secrets.existingSecret`); the receiver never gets them.

Compose has no webhook receiver (see [Single node](#single-node-docker-compose)).
On one machine without Kubernetes, run `loki trigger` where the model key and
GitHub token are available, with `GITHUB_WEBHOOK_SECRET` set: it receives the
webhook and runs each build itself.

### 2. Expose the receiver to GitHub

GitHub has to reach `POST /webhook` from the internet. The chart's receiver
Service (`<release>-autonomi-receiver`, port 7373) is ClusterIP; put an Ingress
or a load balancer with TLS in front of its `/webhook` path. The chart does not
render one for the receiver. `loki trigger` on a single machine listens on port
7373: put a reverse proxy with TLS in front of it.

### 3. Create the webhook

In the repository: **Settings -> Webhooks -> Add webhook**.

| Field | Value |
|---|---|
| Payload URL | `https://loki.example.com/webhook` |
| Content type | `application/json` |
| Secret | the value from step 1 |
| SSL verification | Enable |
| Events | **Let me select individual events** |

Now the part that decides what your deployment costs. Tick:

- **Issues** -- an issue being opened starts a build.
- **Workflow runs** -- a failed CI run on the default branch starts a repair build.
- **Pull request reviews** and **Pull request review comments** -- a review that requests
  changes or comments, or a new inline review comment, on a pull request Loki opened runs
  `loki address owner/repo#N --post` on the PR (optional). It pushes and replies, so it runs
  only when the trigger server's environment has `LOKI_TRIGGER_ADDRESS_POST=1`.

Leave **Pull requests** unticked unless you have decided you want it. See
below.

### 4. What actually fires

Only these combinations do anything. Every other event and action is
logged and ignored.

| Event | Action | What runs |
|---|---|---|
| `issues` | `opened` | `loki start owner/repo#N --pr` |
| `pull_request` | `synchronize`, head branch not `loki/*` (Loki's own pushes start nothing) | `loki start owner/repo#N` |
| `workflow_run` | `completed` with `conclusion=failure`, on the repository's default branch | `loki start --brief <CI brief> --pr` (once per red commit) |
| `pull_request_review` | `submitted` with state `changes_requested` or `commented`, trusted reviewer, open same-repo PR on a `loki/e10-*` branch, server env `LOKI_TRIGGER_ADDRESS_POST=1` | `loki address owner/repo#N --post` on a fresh clone of the PR branch (one at a time per PR) |
| `pull_request_review_comment` | `created`, not a reply in a thread, same checks | the same `loki address` call |

With the Hub queue on (the Kubernetes receiver), an opened issue is enqueued and a worker runs it; the other rows run in the trigger server itself. Elsewhere the trigger server runs each of these starts in the foreground on the Loki 10 engine (Wall and VERIFIED apply). A run longer than the dispatch wait window is reaped in the background and its job status stays unknown until it exits.

Note what is **not** there. Labelling an issue does nothing. Commenting on an
issue does nothing. Opening a pull request does nothing -- for PRs it is
`synchronize`, meaning new commits pushed to an existing PR.

### Why the PR trigger is off by default

`pull_request`/`synchronize` fires on **every push to every open PR**. On a
repository with a handful of active PRs and a normal rebase-and-force-push
habit, that is dozens of builds a day that nobody asked for. It is the easiest
way to surprise a team with a bill.

The receiver dispatches on whatever GitHub delivers; it does not consult an
allowlist before acting. What keeps PR builds from firing is **not subscribing
the webhook to Pull request events** in step 3. (On Kubernetes they would run in
the receiver pod and fail there anyway.)

### 5. Confirm it works

GitHub records every delivery. **Settings -> Webhooks -> your webhook ->
Recent Deliveries** shows request and response for each one.

| Response | Meaning |
|---|---|
| `202` `{"status":"queued"}` | Accepted and enqueued. This is success. |
| `401 invalid signature` | Secret mismatch between GitHub and the deployment. |
| `503 webhook secret not configured` | The receiver has no secret. Step 1. |
| `503 server busy, retry later` | Dispatch queue full; load shed on purpose. |
| `200 {"status":"duplicate"}` | Redelivery of a delivery ID already seen. |

Then watch the workers:

```bash
kubectl logs -l app.kubernetes.io/component=worker -f     # Kubernetes (loki queue work)
docker compose -f deploy/hub/compose.yaml --profile runner logs -f runner       # Compose
```

---

## Path 2: manual enqueue

Putting an item on the queue starts a build, with no GitHub involved. This is
the fastest way to prove a deployment works end to end, and it is how you
re-drive a build that failed.

Add a `start` item to the Hub's queue with the owner token or an
intake-role token of the repository's organisation (on
Kubernetes from a pod in the namespace, or through a port-forward to the Control
Plane):

```bash
curl -X POST "$HUB/v1/queue/items" -H "authorization: Bearer $LOKI_CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{"kind": "start", "ref": "owner/repo#123", "repo": "owner/repo", "request": {"pr": true}}'
```

A start item is a GitHub issue (`owner/repo#N`); free text and paths are
refused. The Hub's queue view, or `GET /v1/queue/stats`, shows the depth.

---

## Path 3: the API endpoint

`POST /jobs` with a bearer token, for submitting a build from your own tooling
without involving GitHub at all.

Set `LOKI_API_TOKEN` on the receiver (`receiver.extraEnv` in the chart) or on `loki trigger`. A `/jobs` build runs inside the receiver, so on Kubernetes, where the receiver has no credentials, it fails; use Path 2 there. If it is unset the
receiver still starts, and rejects every `/jobs` request with 503 -- the same
fail-closed rule the webhook path follows.

```bash
curl -X POST https://loki.example.com/jobs \
  -H "Authorization: Bearer $LOKI_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"spec": "owner/repo#123"}'
# -> 202 {"id": "...", "status": "queued"}

curl -H "Authorization: Bearer $LOKI_API_TOKEN" \
  https://loki.example.com/jobs/<id>
```

It is a **separate credential from the webhook HMAC** on purpose. The HMAC
authenticates GitHub; the bearer token authenticates a human operator. Holding
one must never grant the other, so they rotate on different schedules and a
leaked API token does not let the holder forge GitHub webhooks.

The token can also be read from a mounted file via `LOKI_API_TOKEN_FILE`, which
is the better option if you inject secrets as files rather than env vars.

---

## Issue comment steering and author gate

The `issue_comment` event steers a live run. A newly created comment on an issue
that has a live Loki run (matched by `owner/repo#N`) is written to that run with
`loki steer`, only when the comment's `author_association` is OWNER, MEMBER or
COLLABORATOR. Bot comments, edits and deletions are ignored, the body is cut to
one line of at most 1000 characters, and an unauthorized comment or an issue with
no live run is skipped with nothing written. Subscribe the webhook to "Issue
comments" to use it. The `issues` `opened` trigger applies the same author gate;
set `LOKI_TRIGGER_ALLOW_ANY_ISSUE_AUTHOR=1` to let any author start a build.

### Auto-pause and trigger health

Every trigger source counts its own runs: `issues`, `pull_request`, `ci`
(workflow_run), `review`, `sentry`, `slack`, `linear`, `jira`, `teams` and `jobs`.
A run counts as failed when it exits non-zero or cannot be launched. Exit 130 and
143 (cancelled) are ignored. For `loki start` runs, exit 0 means VERIFIED or
ALREADY_SATISFIED; a BLOCKED, NOT PROVEN, STALLED or budget stop counts as a failure.
Detached runs are counted too, when they exit.

After `LOKI_TRIGGER_PAUSE_AFTER` consecutive failed runs from one source (default
3, `0` turns pausing off but keeps counting) that source pauses itself: further
events from it are logged as paused and nothing is launched. The `jobs` source
(direct `POST /jobs`) never auto-pauses, since each caller already gets a per-job
status.

```
loki trigger status           # per source: runs, passed, consecutive failures,
                              # median seconds trigger-to-exit, active or PAUSED
loki trigger resume <source>  # also clears the failure count
```

Resume while the source is idle: a resume that lands in the same millisecond as a
finishing run can be overwritten. State lives in `.loki/triggers/health.json`;
`GET /status` shows the same counters under `triggers`, and the old
`enabled_events` field (never enforced) is gone.

Not covered yet: `loki slack serve` mentions (a separate server that does not
report to this registry), red CI on pull request branches (use `loki address`, `loki address owner/repo#N --watch --post` for one pull request
from a laptop, or `loki issues watch`, which runs it by itself for every Loki pull request),
and follow-up replies inside a thread Loki already answered (`loki address` takes unresolved
thread roots and review summaries; a new inline comment starts a new item). The CI repair starts from the checkout the trigger server runs in and does not
fetch first, so keep that checkout on the default branch and up to date.

On the Hub, the card of a waiting GitHub pull request says how many people with write access wrote on it since Loki last answered, and shows the newest words.
**Act on the comments** starts the same issue again, and Loki answers the open comments. Nothing starts from a comment alone. Runs that did not come from an
issue, and pull requests on other code hosts, get no such line.

On a proposal and on an open imported finding, **Look into this first** starts one read-only model session in the repository's checkout on the Hub's machine.
The session opens files of that checkout only, has no shell, and is kept from credential stores and untracked secret files. The answer and its cost are kept on the row. A Hub with no checkout of the repository hands the look to a runner that has it when its work queue is on, and says so when it is off. A machine without the claude command line says so. Stop everything ends a
look that is running. The cost of a look stands on its row. Montrics counts the looks of the period and
their cost on a line of their own under Where does the time go, outside every total, because a look belongs to no run.

## Recurring jobs: work that starts by itself

A recurring job is a file in `loki/jobs/` of a repository, named after itself. It says when work starts, what it is and what it may do. The Hub reads
the files of the repositories it knows and starts the work while it runs; there is no other scheduler to keep going.

Make one in the folder of the repository. This writes `loki/jobs/nightly-tidy.json` and turns the job on:

```bash
loki control jobs add nightly-tidy --when "every day at 02:00" --what "Remove code nothing uses"
```

```json
{
  "version": 1,
  "name": "nightly-tidy",
  "when": { "kind": "schedule", "cron": "0 2 * * *" },
  "what": "Remove code nothing uses",
  "where": ".",
  "leave": { "actions": [], "until": "2027-01-31", "limit": 20, "limit_usd": 5 },
  "owner": "ana",
  "stand_in": "ben"
}
```

- `when` is a schedule with five cron fields, on this machine's clock or with `"zone": "utc"` in UTC, or `{ "kind": "webhook", "senders": ["jobs/build.key"] }` for a signed web call, or `{ "kind": "alertmanager", "senders": ["jobs/alerts.key"] }` for the alerts of your monitoring.
- `what` is a sentence, or an issue as `owner/name#12`. `where` is `.` for the repository the file is in, or `owner/name`.
- `leave.actions` with `pr.open` lets it open pull requests that are ready to merge. Without it every one is a draft. No job merges or deploys.
- `leave.until`, `leave.limit` (starts) and `leave.limit_usd` (per run) are held when you write them. Without them there is no limit.
- A time that passed while the Hub was down starts once when it is back, and the job says it was late.
- On the night the clocks move ahead, a time that does not exist (02:30) starts an hour later. On the night they move back, a time that comes twice starts once.

**Alerts.** A job with `"kind": "alertmanager"` waits for the open Alertmanager webhook format (version 4). Point your monitoring at the job's address and send the
secret named in `senders` as a bearer token (`Authorization: Bearer ...`); signed web call headers work too. A call that does not prove who sent it, or whose body
is not that format, is refused with a sentence. One problem is one problem: the same alert group coming again is counted, not started again, and a resolved
call starts nothing. Whatever the alert says in its labels and notes is kept as data for the work to read; it never picks a repository, a command or a person.
A job file that names no sender is refused.

**Looking after an app.** `loki deploy watch <target>` says what looking after that app is doing now: the problems seen, which have a fix, which fix is live,
and whether the problem stopped. `--on` turns it on and `--off` turns it off, which needs a person and a running Hub. After a fix is live it is watched for 24
hours. It says "Stopped" only when no alert for it came again and, when an error count is connected to the target, the count did not stay as high; when the count
cannot be read it says it cannot tell, and never says zero. Give it a count over a recent time, such as errors in the last hour: a running total never goes down.
The address your alert sender calls and the place of the secret it presents are under Details on the app's card in the Hub, which says the same sentences;
turning it on makes that secret once, and writes the job into `loki/jobs/look-after-<target>.json` of the repository. When a file with that name is there already
and is not the one Loki writes, its words, senders and leave are shown first, and only a yes that names that version turns it on (the button on the card, or
`loki deploy watch <target> --on --sha256 <sha256>`). An alert needs no Hub token: the secret of its sender is the only thing that lets it in, so keep it like a password. A call that names no secret, or a wrong one, is answered before its body is read; a call signed with the web call headers has to be read first, because the
signature covers the body. A Hub that listens on this machine only is reached by an alert sender on this machine only.

**Nothing starts without your yes.** A new file, or one that changed, waits on Needs you until a person turns it on. The yes is for that version of the
file: when it changes, the job waits again. `loki control jobs add` says the yes for the file it writes. While Loki is stopped (`loki stop --all`) no job starts.

The Hub shows them under Work, Recurring jobs: each with its next start, how it is doing, its last starts and cost, and Turn off, Turn on and Run once
now. A job that was refused is a card on Needs you. The same from a terminal: `loki control jobs list`, `off NAME`, `on NAME`, `run NAME`.

**Old schedules.** Schedules kept by the old `loki trigger add schedule` become recurring jobs when the Hub first reads the repository, or with
`loki control jobs move` in its folder. They arrive turned off, and one card on Needs you names them, so you can turn on the ones you want. The card also
lists the ones that were left out, with the reason. The old file is kept as `.loki/triggers/schedules.json.moved`.

**Start a job from a web call.** Name the sender's secret in the file, and keep its value where the Hub keeps secrets. With the file store that is:

```bash
mkdir -p ~/.loki/secrets/jobs
(umask 077; cat > ~/.loki/secrets/jobs/build.key.json)   # paste the secret, press Return, then Ctrl-D
```

The card of the job shows the address to call, under Details: `/v1/jobs/<id>/fire` on your Hub. The sender posts there with the `webhook-id`,
`webhook-timestamp` and `webhook-signature` headers (Standard Webhooks), and with a Hub token that may start work when the Hub needs one. The body only
counts for the signature: nothing in it changes what the job does. A call that was refused may be sent again with the same id.

**More than one organisation on a Hub.** Jobs of the organisation the Hub belongs to run on its machine. Jobs of any other organisation go through the
work queue (`LOKI_QUEUE=control`) to that organisation's runner, and only while the job's owner or stand-in may start work there.

## Triggers that do not exist yet

Documented so you do not go looking for them:

- **Issue labelled** (add a `loki` label to start a build). Not implemented.
  The `issues` handler acts on `opened` only.

Not implemented in this release. Path 2 covers the same ground manually today.

---

## Kubernetes (Helm)

The chart is `deploy/helm/autonomi`: the Control Plane, the workers (see
[Runs in pods](#runs-in-pods)) and, optionally, the webhook receiver above. Its
values file documents every setting, and `values-enterprise.yaml`,
`values-airgap.yaml`, `values-ha.yaml` and `values-production.yaml` are the
install profiles. For independent workers and a replicated Hub use the
[enterprise PostgreSQL overlay](../deploy/helm/README.md#replicated-enterprise-hub).
This differs from the worker HA preset, which keeps a single SQLite Hub. Use
the same release for all Hubs and compatible workers. The operator supplies
the database, backup policy, network and worker identities. After loading a
database dump, run `loki control restore --loaded` with every Hub stopped: it
ends all sign-ins and tokens in the loaded store and holds the queue until a
person lifts the stop. To back up, restore and remove an install, follow
[the chart's steps](../deploy/helm/README.md#back-up-and-restore).

**Before anything changes.** `deploy/helm/cluster.py check` says what is missing for an install or in the way of an upgrade, and changes nothing
([how](../deploy/helm/README.md#check-before-an-install-or-an-upgrade)). For a cluster with no route out, `cluster.py images`, `bundle` and `load`
carry the images and the chart across ([how](../deploy/helm/README.md#install-with-no-network)). Neither has been run against a cluster or a registry.

**Regions.** Regions decide where work runs, not where the Hub keeps records: run records, logs and files from every region are stored by the one Hub and its database.

To pin an organisation, first upgrade every Hub that uses the database: an earlier version does not know the pin. Start the Hub with
`LOKI_HUB_REGION=REGION` (with Helm, through `controlplane.extraEnv`, or `extraEnv` in the Hub chart), then run `loki control tenancy org region ORG REGION`.
A Hub that is elsewhere, or does not say where it is, refuses new run records and queued work of that organisation and starts none of its work. What is
already stored stays where it is. `loki control copy` and `loki control restore` refuse to put a pinned organisation outside its region.

After a Postgres failover to a copy that was behind, a running Hub stops everything until a person lifts the stop. A Hub that was restarted after the
failover has no earlier reading and cannot tell.

**The Hub's store.** By default the Hub keeps its store in one SQLite file with one writer, so the chart refuses more than one Hub replica unless `controlplane.database.existingSecret` names a Postgres database (`LOKI_CONTROL_DB` takes a `postgres://` URL). The one-file store stays the default. It could go only when all of these hold; none is promised:
- every Hub read and write passes on Postgres as it does on the file (not measured);
- `loki control backup` and `loki control restore` work against Postgres;
- a one-machine install gets a Postgres without a person setting one up;
- an existing file store is carried over, with a way back;
- the old audit log, which has one writer, is no longer mounted by any replica.

```bash
helm template loki deploy/helm/autonomi --set worker.mode=deployment | less
```

The chart has been rendered with `helm template` in every mode; it has never
been installed on a real cluster. `deploy/helm/exercise.sh --context NAME` does
that on a cluster of yours and says what it saw.

---

## Runs in pods

The Hub can hand its start, start-issues, retry, stop and answer clicks to workers that run somewhere else (a pod, a pipeline, another machine) through its own work queue. Nothing changes until the queue is switched on.

On the Hub (the Control Plane):

- `LOKI_QUEUE=control` turns the work queue on.
- `LOKI_CONTROL_HOST` set to a non-loopback address (for example `0.0.0.0`) and `LOKI_CONTROL_TOKEN` set. A Hub that is not on loopback never spawns runs itself; with the queue on, its start clicks become queue items, and only the owner token may make them.
- `LOKI_HUB_WORK=queue` (optional) sends every start to the queue even on a loopback Hub. Without it, a loopback Hub queues a start only when the repository's folder is not on its machine.
- `LOKI_HUB_RUNNER_QUIET_MIN` (optional, default 10): after this many minutes with no worker report, `GET /v1/queue/stats` says no runner has reported.

On each worker (a pod needs these three things):

- The Hub: `LOKI_QUEUE=control`, `LOKI_CONTROL_URL` (the Hub's address) and `LOKI_CONTROL_TOKEN` (the Hub's owner token).
- A git credential that can read, push and open pull requests on every repository the worker serves (`GITHUB_TOKEN`, or `gh auth login`).
- A model credential (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, or the provider you use).

The worker command:

```bash
loki queue work                # keeps taking items until stopped
loki queue work --once         # takes one item and exits (one Job per item)
loki queue work --any-repo     # takes items of every repository, not only this folder's
```

Without `--any-repo` a worker takes only the items of its own checkout's GitHub repository, so you run it in a clone, one worker per repository. With `--any-repo` (or `LOKI_QUEUE_ANY_REPO=1`) it serves any repository its git credential can read, from any folder, even an empty one. An item of another repository runs from a new empty folder under `.loki/queue-items/<item>`: an issue runs in Loki's own copy of that repository (as any `loki start owner/repo#N` outside a checkout does), and a brief runs in a fresh clone of the repository named on the item.

A worker runs `loki start owner/repo#N` (or `loki start "<brief>"`) with the options the user set (provider, model, cost cap, role models; never a cap the user did not set), and `loki answer <run>` for an answer saved on the Hub. Stop on the Hub cancels the item; the worker stops that run within 45 seconds and keeps its branch. An answer reaches only the worker that holds that run's folder (its own checkout, or the folder it gave the item); another worker hands it back.

A brief (text) start from the Hub is queued too, when the start names a GitHub repository (`owner/name`, or a folder the Hub knows by its GitHub name). A brief with no GitHub repository still runs on a loopback Hub's own machine and is refused by any other Hub.

#### Lease ownership and provider operations

The Hub records the authenticated lease actor separately from the worker name. SCIM
deactivation or removal cancels that person's pending work and fences their active
leases in the same organization. A late heartbeat or result cannot revive a cancelled
lease. During upgrade, migration 0057 recovers active actors from the latest lease audit.
If that audit is missing, the Hub clears the lease and holds the item for review.

For a single-use provider operation, submit a repository-backed `start` item with
`request.provider_operation_id` set to a stable, lowercase ID such as `order-42`.
Use the same ID across retries. The Hub reserves it across repositories in that Hub
and permits one attempt. Only a worker that explicitly advertises `provider_operation`
can lease it. Ordinary build workers skip these items. Lease expiry,
hand-back, cancellation after leasing or a worker result leaves the operation held
until the provider confirms settlement or supplies the signed permanent void described below. Ordinary unhold cannot replay it.

For reconciliation, configure `LOKI_QUEUE_RECEIPTS_DIR` on the loopback Hub with
an absolute, private directory owned by the Hub user. A trusted provider export
must supply a private regular file named by the lowercase SHA-256 of the UTF-8
JSON array `["acme/api","order-42"]` followed by `.json`. Use the exact repository
and operation ID, with no spaces in the array. The file holds one settled receipt.

```json
{"status":"settled","repo":"acme/api","operation":"order-42","receipt":"receipt-7"}
```

A local owner with the Hub URL and owner token configured can run `LOKI_QUEUE=control loki queue unhold ITEM_ID --reconcile`.
The Hub reads the export without contacting the provider. Missing or mismatched
evidence leaves the item held. A matching receipt closes the operation without
another lease. Protect the export from worker writes. The Hub trusts its contents.

Normal queue retention removes finished request and result bodies on a later enqueue.
A SHA-256 reservation remains to prevent reuse of the operation ID. The reservation
belongs to this store. Separate Hubs require provider-side idempotency.

#### Require signed settlement for provider payments

Complete any outstanding unsigned operations before enabling this mode.
Configure the Hub with the private export directory above,
`LOKI_QUEUE_SETTLEMENT_ACCOUNT` (a provider account alias, 1 to 96 letters,
digits, underscores or hyphens) and `LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY` (the
independent settlement exporter's raw Ed25519 public key in lowercase hex).
Keep its signing key away from workers and the Hub. Use the same values until
every outstanding operation has been reconciled. A missing or changed signer
leaves signed requests pending. The Hub cannot independently query a payment rail.

Include `provider_payment` alongside `provider_operation_id` in the start request.

```json
{"provider_operation_id":"order-42","provider_payment":{"amount_minor":1299,"currency":"USD"}}
```

The amount is a positive safe integer in minor units. Currency is three
uppercase letters. A worker must advertise both `provider_operation` and
`provider_payment_v1`, use the operation ID for provider idempotency and
associate the Hub item ID with the provider transaction. Workers must have
their own authorization to act. Advertising a capability supplies no credentials.

**Optional single-payment worker**

The built-in payment path runs only on explicit request. Use a dedicated worker
account and machine, separate from build agents. Configure its worker token
and set `LOKI_CONTROL_URL` to an HTTPS origin or an HTTP origin on 127.0.0.1
or [::1], without a trailing slash. The Hub and worker must both support
payment reservations. No adapter or signing service is installed by Loki.

1. Submit `POST /v1/queue/items` with `kind` set to `start`, a repository,
   a matching issue ref and the payment request above. Check the returned
   item ID and normalized repository against the order.
2. Outside the checkout, prepare a private JSON file with exactly the fields
   below. Replace the sample values with the actual Hub, returned item,
   account, raw public key, order, adapter socket and UTC expiration.
   Keep the file and Unix socket under trusted paths owned by the worker,
   each with mode 0600 and immediate parent directory mode 0700.
3. Run `LOKI_QUEUE=control loki queue work --once --payment /private/order.json`.
   The worker requests only that item. It checks the approval again and
   consumes its first lease into a review hold before contacting the adapter.

```json
{
  "hub": "https://hub.example.com",
  "account": "orders",
  "public_key": "<64 lowercase hex digits>",
  "item": "q-<returned UUID>",
  "repo": "acme/api",
  "operation": "order-42",
  "amount_minor": 1299,
  "currency": "USD",
  "socket": "/private/payments.sock",
  "expires_at": "<YYYY-MM-DDTHH:mm:ss.sssZ>"
}
```

The operator-provided adapter receives one HTTP `POST /v1/payments` on that
socket with `Idempotency-Key` set to the operation ID. Its JSON body contains
only `account`, `item`, `repo`, `operation`, `amount_minor` and `currency`.
Independently authorize that exact order and its payee in the adapter,
enforce durable idempotency at the provider, and retain the Hub item ID
for the signed export. Local file permissions alone cannot authorize a charge.
HTTP 202 and worker exit zero indicate submission only. A lost response,
ten-second adapter timeout or crash may leave a hold even when no payment
was sent. Check the provider independently. Never resubmit. Only a signed
settlement or signed permanent void can close a signed hold.

The local owner can find uncertain outcomes in **Needs you**, even if the
worker disappeared before creating a run. Obtain fresh evidence after the hold
or lease expiry. Never repeat the charge. Use the same export filename and
`unhold ITEM_ID --reconcile` command as above. For settlement the file must contain the
four original fields and exactly seven more fields named `account`, `item`,
`amount_minor`, `currency`, `settled_at`, `observed_at` and `signature`.
The receipt is a stable transaction ID within this account. Both timestamps
are UTC ISO strings with milliseconds and a trailing Z. Settlement must follow
item creation. The observation must cover the hold and settlement, be no more
than 15 minutes old and never be in the future. The signature is lowercase
hex over the UTF-8 bytes of the following JavaScript expression.

```js
JSON.stringify(["loki.queue.settlement.v1", account, item, repo, operation,
  amount_minor, currency, "settled", receipt, settled_at, observed_at])
```

A signed receipt can close only its matching item. The Hub reserves the
account and receipt digest in the same transaction. The exporter must report
actual settled funds. This check cannot detect omissions by that trusted source.

**Replacing a missed production release**

This is off for each repository until the Hub owner turns it on. No Hub screen offers it: use the API, from the Hub's
own machine. `<id>` is the goal's program id; add `?repo=<path>` when the Hub serves more than one repository. Send
`Authorization: Bearer <token>` and `Content-Type: application/json`. A person's token is the one their browser keeps
after the company sign-in (local storage, `loki-control-token`). The owner's is the Hub's own token.

| Who | Request | Body |
| --- | --- | --- |
| Hub owner | `POST /v1/programs/<id>/recovery` | `{"act":"switch","on":true}` |
| Person who releases | `POST /v1/programs/<id>/recovery` | `{"act":"deploy","composite_sha256":"<digest>","target":"<name>"}` |
| Administrator | `GET /v1/programs/<id>/recovery` | none: lists the waiting requests and their builds |
| Administrator | `POST /v1/programs/<id>/recovery` | `{"act":"allow","digest":"<request digest>"}` |

The first `deploy` answers 409 with `"waiting":"approval"` and the request digest. After the approval, a person who is
not the approver sends the same `deploy` again. The approval is for that exact build, target and missed outcome, is used
once, and is refused when a moved service is not live on the missed release or on the approved build. A result that is
unknown stops there; nothing is retried. `{"act":"switch","on":false}` (the owner or an administrator) voids a waiting
approval. A replacement that is already running then deploys and takes back nothing more; a service step that is already
under way still follows that target's ordinary failed-release handling. Releases from merged pull requests and protected
writer groups run as rehearsals only, so neither can replace a production release.

Both the person who releases and the approver must be signed in through the company's sign-in. Setup, invite and
sign-in links and connected computers are refused, so a Hub without company sign-in cannot use this. The separation is
between Hub accounts. The Hub owner controls the sign-in settings and the database, so a determined owner can still act
for both people: treat the owner as able to release to production.

**Automatic recovery after a lost reply**

If the adapter records a charge but the worker never gets the reply, do not
submit the order again. The independent exporter can close the hold by
writing the signed receipt described above. Write a single-link private file
and rename it into place atomically. Keep signing authority outside the Hub.

To let the Hub check these files automatically, set
`LOKI_QUEUE_AUTO_RECONCILE=1` on the token-protected loopback Hub with
`LOKI_QUEUE=control`, the private receipt directory, account and public key
configured before startup. This is off by default. The Hub checks up to 1,024
signed holds or expired leases on startup and each minute. Each pass moves
past missing files. Large backlogs may need several passes. Keep exporting
fresh observations until the Hub records the result.

Only a matching signed settlement or permanent void closes an item. Missing,
expired or mismatched evidence leaves it in review. The audit record for an
automatic close includes `automatic: true`, the outcome and the evidence
digest. This process never contacts the adapter, retries a charge or closes
unsigned operations. Remove the switch and restart to return to owner-only
review. The provider must still enforce idempotency across Hubs.

**Permanent void of a signed payment**

Only use this outcome when the provider has permanently blocked the exact
account and operation ID from execution, including delayed submissions and
work already in flight, and confirms no funds ever settled. An absent order,
a decline, a refund, an expiring idempotency key or a cancellation request
cannot prove this. If the provider lacks this guarantee, leave the hold open.

The same independent exporter uses the same file, signer and account. Start
with the signed settlement fields, set `status` to `permanently_voided`,
replace `settled_at` with `voided_at` and add the booleans `never_settled`
and `delayed_execution_blocked`, both true. Use a distinct, stable provider
receipt ID. The void must take effect at or after the Hub hold and no later
than observation. The same UTC and freshness rules apply. Sign these bytes
using the same UTF-8 encoding.

```js
JSON.stringify(["loki.queue.permanent_void.v1", account, item, repo, operation,
  amount_minor, currency, "permanently_voided", receipt, voided_at, observed_at,
  "never_settled", true, "delayed_execution_blocked", true])
```

Local owner reconciliation records `cancelled` with outcome `permanently_voided`.
The `queue.reconcile` audit row names the outcome and proof digest. The CLI
exits 3 for a confirmed permanent void and 0 for confirmed settlement. Neither
outcome retries payment. The Hub retains the operation and receipt reservations
after queue retention. A signer cannot make a provider enforce a permanent
block. The exporter must verify that constraint before signing.

#### Delivery from a queue worker

For automatic delivery of a queued change, register the remote worker's **public** signing key
under `receipts.trusted_keys` in the delivery checkout's `loki.yaml`. Keep the signing key itself
on the worker. A worker reporting success or advertising a key cannot authorize a merge.

For a `loki/e10-...` pull request, the Hub matches the completed queue item with the signed run,
repository host, source, organization, change and trace. Each delivery pass checks the worker's
receipt and event log where the Hub received them. Keep these files available throughout delivery.
A late upload can resolve a hold on the next pass. A different run with identical files cannot
stand in for the expected proof. Older queued runs without the signed identifiers need review.

A stop or withdrawn trust prevents the next authorization. The host still applies its own checks.
Restoring trust requires fresh verification. A repair cannot restart paused delivery or approve a
production deployment. Follow the change in the Hub for the current reason it is waiting.

The run never gets the worker's own Hub token. It gets a run token that can only send this run's events and expires, and Loki removes that from the environment of every session it starts. A worker also keeps deploy credentials and every other secret-shaped name out of the runs it starts, except the model sign-in, the GitHub token and what `session.keep_env` lists.

With the Helm chart (`deploy/helm/autonomi`), the workers are pods that take work from the Hub queue by default (`worker.mode: deployment`); `serverless` makes one Job per queued item and needs KEDA. The chart has never been installed on a real cluster; this is what `helm template` renders.

```yaml
worker:
  mode: serverless           # one Job per queued item (KEDA), or deployment
  hubQueue:
    enabled: true            # default
    anyRepo: true            # serve every repository the git credential can read
    tokenSecret:
      name: ""               # empty: the chart's own control token secret
      key: ""                # empty: secrets.controlTokenKey
    statsTokenSecret:        # the token KEDA reads /v1/queue/stats with
      name: ""               # empty: tokenSecret
      key: ""
    scaleOnQueued: true      # KEDA scales on items queued or being built
    queuedPerWorker: "1"
```

In those modes:

- The Hub gets `LOKI_QUEUE=control`.
- The worker Deployment and the KEDA ScaledJob get `LOKI_QUEUE=control`, `LOKI_QUEUE_ANY_REPO=1` (with `anyRepo`), `LOKI_CONTROL_URL` (the in-cluster Hub service) and `LOKI_CONTROL_TOKEN` from `tokenSecret`, and run `loki queue work` (`--once` in a ScaledJob). `queue.command` replaces that command with your own consumer; with neither the Hub queue nor `queue.command` the render fails.
- `/workspace` is an `emptyDir`: each item is cloned by `loki queue work`, and nothing needs a volume. When a worker pod is lost, its lease on the Hub expires, another worker leases the item again, and the run starts again from what the Hub recorded. A saved answer reaches only a worker whose folder holds that run, so after the pod that ran it is gone, an answer item is handed back rather than applied. `workspace.initClone` and `persistence.checkpoints.existingClaim` apply to job mode only; set in these modes, the render fails.
- Starting in 13.111.0, a worker token sees only its own organisation's queue counts. The Hub owner sees totals across all organisations. Use a separate stats token for each organisation's autoscaler. A shared owner token could scale a pool for another team's jobs.
- With `scaleOnQueued`, KEDA gets a `metrics-api` trigger on the Hub's `GET /v1/queue/stats` (`workers_wanted`: items queued or being built, `queuedPerWorker` of them per worker) and a TriggerAuthentication with `statsTokenSecret`, or the worker token when that is empty. From v11.237.0 the Hub serves that route to a token with the `queue:stats` scope. Create one with `loki enterprise token create <name> --org <org> --role worker --scopes queue:stats`, so the autoscaler cannot lease or change work. Older Hubs serve the route to the owner token only. The ScaledJob always has the trigger; a Deployment has it when `keda.enabled=true`. Your own `keda.triggers` are kept and come first.
- Put the git and model credentials in the worker secret (`GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`).

`job` mode (one build per release, no longer the default from chart 0.2.0) ignores `worker.hubQueue`.

## A change package for SAP, Salesforce or mainframe

Loki does not write to these systems. A target with the `package` provider writes the change to a folder that a person carries to production. In `.loki/policies.json`:

```json
{ "production": { "targets": [ { "name": "erp", "provider": "package", "environments": ["production"], "approvers": ["NAME"] } ] } }
```

The deploy prints the folder. Read `README.txt` in it first: the changed files, the list to import from (`package.xml` and `destructiveChanges.xml` for Salesforce, `objects.txt` for SAP, `members.txt` for mainframe), what needs a person's yes, what was not read, which checks are recorded, what was not checked, and the way back. `manifest.json` and `reach.json` hold the same for tools.

- The first package of an environment holds every file of the repository, not only one change.
- No Apex test, validation deploy, ABAP Unit test or ATC check is run by the package. Run them in your own system before the import.
- After the release, record it with `loki deploy accept`, using the command the deploy printed.
- Save what the system holds before you import. `loki deploy rollback` writes a package back only to an earlier release that a named person accepted or that Loki recorded as live and healthy. Loki judges health from the target's `url`; for a target without one the health stays recorded as not measured, and only the person's acceptance makes that release a way back.

## Single node (Docker Compose)

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # keep it in a secret store
export ANTHROPIC_API_KEY=... GITHUB_TOKEN=...
LOKI_QUEUE=control docker compose -f deploy/hub/compose.yaml --profile runner up -d --build
```

This starts a Hub and one runner that takes work from its queue: start a goal
from the Hub, team chat, the tracker or Path 2. The runner goes on with its work
after a restart. See [runner.md](runner.md).

One build in the current folder needs none of this:
`docker compose -f docker/docker-compose.yml run loki start prd.md`.

---

## The Hub as a service

On your own computer the Hub needs nothing: `loki dashboard` opens it and this browser stays signed in, in every tab, after a restart and after an
upgrade. A company wants the other thing: one Hub that is always on, at an address everyone knows, where people sign in with their own account. There are
three ways to get there. They share one set-up page and one way for a person to connect.

### One server

On a server or an always-on computer, one command keeps the Hub running:

```bash
loki dashboard service install --share
```

On macOS this writes a LaunchAgent that starts the Hub at login and starts it again whenever it stops; it does not start at a boot that nobody logs in to.
On Linux it writes a systemd user service with `Restart=always`, and prints one line to run yourself, `loginctl enable-linger $USER`, because without it
systemd stops your services when you log out. The unit carries only `PATH` and `HOME`; no token is in it. `--share` also opens the Hub to the network (see
below). `loki dashboard service status` says what is installed and whether the Hub answers, and `loki dashboard service uninstall` removes exactly the file
install wrote. A Hub that already runs is stopped first and comes back as the service, at the same address with the same records. On a server with no screen the
command also prints the `ssh -N -L` line that brings the set-up link to your own computer. While the service is installed, `loki dashboard stop` is undone within seconds, on purpose: uninstall is how to stop it for good.

The container does the same job when you would rather run the Hub in Docker:

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # the owner's token; keep it in a secret store
export LOKI_HUB_BIND=0.0.0.0 LOKI_HUB_PUBLIC_URL=https://loki.example.com
docker compose -f deploy/hub/compose.yaml up -d --build
```

Set `LOKI_HUB_TLS_CERT` and `LOKI_HUB_TLS_KEY` (paths of a certificate and key you mount into the container, see the comment in the file) when the Hub
itself should speak https; leave them empty when a proxy or load balancer ends https.

### Kubernetes

The chart is `deploy/helm/control-plane`, the Hub alone:

```bash
kubectl -n loki create secret generic loki-hub-token --from-literal=LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
helm install loki-hub deploy/helm/control-plane -n loki \
  --set controlToken.existingSecret=loki-hub-token \
  --set publicUrl=https://loki.example.com \
  --set ingress.enabled=true --set ingress.host=loki.example.com
```

`publicUrl` is the address people open. `tls.existingSecret` names a certificate Secret when the Hub itself should speak https. When the install ends it
prints the exact commands for the next step, from `NOTES.txt`. The chart has been rendered with `helm template` and never installed on a real cluster.

### First visit

Open the address. A Hub that nobody has set up says so and points to the one-time set-up link. Print it on any computer that has `loki` (on the Hub's own
computer no variables are needed; with `LOKI_CONTROL_TOKEN` and `LOKI_CONTROL_PUBLIC_URL` set, as in the container, the link begins with the public address):

```bash
LOKI_CONTROL_URL=https://loki.example.com LOKI_CONTROL_TOKEN=<the owner token> loki dashboard link --setup
```

The link works once, for ten minutes. It leads to set-up: the Hub's address, you as the first admin, company sign-in, and an invite for your team. The same
command prints a new link on the day nobody can get in, which is why it is the one break-glass way and is written to the audit log.

### Connect a machine

Each person's computer uses the shared Hub as that person. `loki metrics`, `loki stats --metering` and, with `LOKI_QUEUE=control`, `loki queue` then ask the shared Hub; runs started on
that computer stay in its own Hub:

```bash
loki dashboard connect https://loki.example.com
```

It shows a code and opens the Hub. The person, signed in there, checks the code and presses Connect. The Hub gives that computer its own token, kept in
`~/.loki/credentials/hub.json` (mode 0600); `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN`, when set, still win. `loki dashboard connect off` forgets it.

### Run a private local goal assignment

This mode is disabled by default. On a Hub authorized for private local goals, set `LOKI_HUB_GOALS=1` on the Hub alongside `LOKI_QUEUE=control` and `LOKI_TENANCY=1`. Keep the primary listener on loopback and use the authenticated shared listener for operator intake. Start the Hub in the one checkout whose Git origin matches the requested repository on the configured GitHub host. The operator needs current project and repository access and the `work:start` scope. Keep the Hub's provider access and its Ed25519 receipt signing key on the Hub host. Use the existing receipt signer configuration, such as `LOKI_RECEIPT_SIGNING_KEY_FILE` pointing to a private key file available to the Hub process.

In **New work** on the shared Hub, select **Assign a measurable goal to a local worker**. Choose the authorized project and repository, enter a plain-text brief and set the provider and success metric. The API sends `program: true`, one client request UUID and a `local_goal` object containing the project and outcome agreement. The agreement pins the brief digest, operator, `req-<request UUID>`, metric, baseline, target, direction and observation window. Retain the exact queue item ID and original request reference. If the intake response is lost, use the same sign-in to check its retained request receipt before deciding what to do next.

On the shared Hub, use **Work → My goal requests** to return to the original request under the same sign-in and organization. Open the exact item and request reference from the list, or reopen its **Original goal request** link. Use **Refresh requests** for a new scoped read. You need current access to the original project and repository. The record separates worker completion or owner settlement from the last retained signed observation. An observation includes its preview or staging environment, measurement time, expiry and evidence reference. An expired observation is history. Earlier misses and an owner's repair reference do not establish recovery. Ask the machine owner to reopen the original rehearsal for current evidence.

When the original request includes a signed observation and its retained timeline, **Open request evidence in Learning** opens a read-only view of that exact record. Refresh rechecks current access and the original evidence. If the evidence changed, return to the original request to open its latest retained record. A dated local observation can guide a regression example or a new measurement with the machine owner.

The machine owner can open Learning from the original goal and choose **Keep local regression example** when the current signed rehearsal confirms restoration after a recorded miss and repair. Review the confirmation before keeping it. The Hub retains one example for that move and shows the reference and exact signed evidence on a scoped readback. Use these references to design a future regression test. Keeping an example records consent and leaves test creation, policy and rollout under their existing controls.

On the Hub computer, load a current service token with the worker role and `queue:work` for that organisation into `LOKI_CONTROL_TOKEN` through the existing secret setup. The lease binds the enrolled worker's registered identity and repository scope. Run the CLI against the primary address:

```bash
LOKI_QUEUE=control LOKI_CONTROL_URL=http://127.0.0.1:47821 \
  loki queue work-goal --item q-REPLACE_WITH_ITEM_UUID --repo owner/name
```

The machine owner opens **Work → Goal assignments**, reviews acceptance, approves the original plan and outcome agreement with **Go**, then reviews continuation of that same assignment. Acceptance allows planning. Go approves the reviewed plan. Continuation lets the worker build within that approval. The CLI keeps the lease and reads the result. One checkout is the default. A signed composite binds the approved plan, agreement and integrated head before the queue item can commit.

For local run attribution, the Hub internally stamps the assigned part with its original queue item. The run can record the HTTPS Git origin's hostname and port when a single origin matches the repository. SSH, conflicting origins and remote Hub starts leave this field unknown. This stamp requires no user setting and does not change where the run connects. The repository host becomes part of the stored run event. Sending that log to another Hub through backfill also sends this field. Choose only a destination authorized to receive repository metadata.

The worker waits for up to 15 minutes per invocation. It renews a 120-second lease. On interruption, run the same command with the original item, worker identity and checkout. The CLI reads the assignment before requesting work. While the original lease is live, it can reconnect to that lease, replacing the previous process's handle. It preserves the request, approval, plan and worker epoch. After an interrupted finish the Hub can read back the original completion. Neither path starts a second build.

If the CLI requests reconciliation, open **Goal assignments** as machine owner. To find an older item, paste its complete queue item ID from the original request or worker receipt and choose **Find assignment**. A direct link uses `#goal/assignments?item=q-<uuid>`. If the Hub cannot confirm the retained record, refresh the evidence before taking action. Compare the queue item, original requester, plan and checkout. Keep the queue and program records intact.

For an ordinary completed assignment, choose **Review original worker result**. The Hub checks the saved item, assignment and output again. A worker finish alone says nothing about verification, deployment or the customer result. When trusted output is missing after the worker stops, follow the original assignment into owner review. Avoid restarting the job while its effects remain unknown.

If `loki queue list` shows an expired lease or holds the item for original-worker
review, use **Check original queue item** in the Hub. It reads the existing queue
item and makes no changes. A queued or expired lease does not establish whether
the worker produced output. Goal assignments cannot be released with `loki queue
unhold`. Use **Review retained evidence** only when the Hub can offer it for
that original assignment.

* If the worker already completed, open the original program to read its receipt.
* If the lease ended after the worker saved its output, choose **Review retained evidence**. Compare the request, worker, plan revision, commit and digests. The preview shows retained references. **Check and record output** reopens the signed files on disk and records settlement only if they still match. The audit attributes owner settlement separately from worker completion.
* If execution started but the result is missing, stop and reconcile the original work. For a paired assignment, choose **Check original evidence** when offered. A matching signed result on disk can tell you what the worker recorded locally. The Hub still needs its own admitted output to settle the work. This read never starts another worker, repeats a delivery or grants approval.
* Replacing the checkout, even at the same commit, invalidates the old lease. Resolve outstanding effects first. A new request needs fresh approval.

#### Opt into a declared writer workspace

On an authorized local Hub, `LOKI_HUB_GOAL_WRITERS=1` alongside `LOKI_HUB_GOALS=1` allows an operator to choose **Request changes across the declared workspace** in **New work**. The choice appears only for an eligible destination. The default remains the selected repository. The Hub reads the roster from the home checkout's workspace definition and checks each registered repository, branch and starting commit. Use separate clean Git checkouts on the same configured host. Every writer must be in the operator's project and repository scope, share the worker's permitted region, and have budget available. The operator supplies no checkout paths. [Writer workspace requirements](WORKSPACES.md#delegate-a-declared-workspace-in-the-hub)

On the primary loopback Hub, the machine owner reviews every writer and revision before accepting the assignment and again before Go. A replaced checkout, changed starting commit, withdrawn grant or changed plan holds the old approval. The worker runs the same `work-goal` command for the original item and home repository. It does not select peers or approve moves. Retain the signed composite and its member receipts. A workspace with a completed retained output can be reviewed for local rehearsal.

#### Opt into a read-only peer

This private Hub option is off when `LOKI_HUB_GOAL_RECEIVER` is unset. Set it to one JSON object on the Hub that owns the two checkouts. Enable `LOKI_HUB_GOALS=1` and leave `LOKI_HUB_GOAL_WRITERS` off. Start with `LOKI_HUB_GOAL_OBSERVER` unset so an eligible operator can inspect the pair before submitting a request.

```json
{
  "org": "acme",
  "project": "orders",
  "repo": "acme/api",
  "receiver": "acme/fulfillment",
  "base_ref": "refs/heads/main",
  "head": "0123456789abcdef0123456789abcdef01234567"
}
```

Use the registered organisation, project and lowercase repository names. Replace `head` with the read-only peer's exact 40-character lowercase Git commit at `base_ref`. Both repositories must use the same configured GitHub host (`GH_HOST`, default `github.com`) and have separate clean local checkouts. The home checkout must declare exactly one peer and a workspace integration proof. Both repositories must be in the same project, within the operator's current scope and the worker's permitted region, and pass the Hub's budget checks.

In **New work**, select the primary repository and check both repositories, branches and starting commits. For a measured rehearsal, expand **Read-only peer fingerprint**, copy the displayed digest (`receiver_sha256`) and have the Hub owner [configure the observer](#configure-independent-observation-for-a-writer-workspace) **before submitting**. Refresh the choices and review the observer and both revisions again. Leaving the observer unset makes the request unmeasured. Adding an observer later cannot change the original agreement.

Choose **Confirm the writable repository and read-only peer**. The machine owner reviews both revisions before accepting the assignment and approving the plan. Run the existing `loki queue work-goal --item q-<uuid> --repo owner/name` command for the original item and writable repository. The peer participates in integration proof at its pinned commit. A worker finish or an owner settlement records the existing output. Neither action starts delivery or grants permission to change the peer.

**Rehearse the primary locally.** Configure a matching isolated loopback target for both repositories. The peer's owner must separately install the unchanged revision in preview and retain its signed, healthy local rehearsal record. On the original goal, the machine owner reviews the primary and peer revisions and approves preview. Staging requires both the original preview installation and a matching peer installation in staging. The Hub checks the peer's installation ID, signed history and current serving pointer. Reinstalling the same commit under a new ID invalidates the earlier evidence.

The Hub prepares one private primary archive. It never advances a peer ref, installs the peer, runs schema migrations or promotes this assignment to production. Standalone CLI delivery cannot substitute for the owner review.

If permission changes, either checkout changes or a receipt cannot be read, reopen the assignment. For a lost response, confirm only an existing signed move with the original scope. An uncertain move stays on hold. A rehearsal receipt describes local installation. A measured result requires a separate signed window for the original agreement and installation.

#### Configure independent observation for a writer workspace

Set `LOKI_HUB_GOAL_OBSERVER` in the Hub process configuration **before intake** for an independently measured local rehearsal. The setting accepts one JSON object scoped to the exact organisation, project and ordered repository list.

| Request | `repositories` in displayed order | `receiver_sha256` |
|---|---|---|
| Single repository | One entry such as `["acme/api"]` | Omit |
| Declared writers | Home first, then every other writer | Omit |
| One writable repository and one read-only peer | Primary first, then the peer | Required. Copy the receiver digest from **New work**. |

The example below is for a read-only peer. Replace the receiver digest with the displayed value and the public key with the independently trusted observer's raw Ed25519 **public** key. Both values are 64 lowercase hexadecimal characters. Keep the private key only on the observer. Use the exact target name from the local rehearsal policy. The receiver digest identifies the peer's host, repository, branch and starting commit. A two-writer policy cannot authorize a paired observation.

```json
{
  "org": "acme",
  "project": "orders",
  "repositories": ["acme/api", "acme/fulfillment"],
  "receiver_sha256": "REPLACE_WITH_RECEIVER_DIGEST_FROM_NEW_WORK",
  "observer": {
    "public_key": "REPLACE_WITH_64_LOWERCASE_HEX_PUBLIC_KEY",
    "target": "orders",
    "environment": "preview",
    "min_samples": 3,
    "max_age_s": 300
  }
}
```

The observer environment is `preview` or `staging`. Use a lower-case target name of up to 40 letters, digits and hyphens, starting with a letter or digit. `min_samples` is a positive integer and `max_age_s` is an integer from 1 to 86400. An unset policy permits an unmeasured local rehearsal. When the single-repository form shows that the policy is unavailable, ask the Hub owner to check the configuration or review the authorized workspace choice. A repository in the configured writer roster cannot use that policy on its own. At intake the operator chooses the metric and window and reviews the public observer summary. The Hub pins that configuration to the exact agreement and assignment. A change can hold the original assignment. Reopen its retained binding before seeking fresh scoped approval. [Intake implementation](../packages/control-plane/src/server/routes/queue.ts)

#### Review and rehearse delivery in Goals

Give each participating repository the same target name in its local `.loki/policies.json` under `production.targets`, using the `rehearsal` provider, `health_path: "/health"` and distinct `http://127.0.0.1:PORT/PATH` URLs for each service and environment. The target schema requires entries for `preview`, `staging` and `production`. In this workflow the production entry is only a configuration field. This path permits preview and staging on loopback. Use an isolated local health endpoint that answers for the intended service. [Target and rollout checks](../loki-ts/src/ship/program_deploy.ts)

A single-repository request can start with `LOKI_HUB_GOALS=1` alone. For local delivery of a single repository or declared writers, the machine owner must also set `LOKI_HUB_GOAL_WRITERS=1`. For a read-only peer, keep that switch off and retain the original receiver configuration. Keep the original worker authorization current. Open the original goal on the machine owner's loopback Hub and use **Local delivery rehearsal** once the Hub can verify the exact retained output. A single-repository rehearsal requires a committed worker result for a finished goal with a changed integrated head in its original registered checkout. A declared workspace also requires the approved member roster and matching composite evidence.

1. Choose **Review local targets**. Check each service, base branch, final commit, tree and archive digest. The approval roster and the deployment sequence can have different orders.
2. Choose **Rehearse local preview** for one writable repository, including a primary with a read-only peer, or **Merge locally and preview** for a declared writer workspace. Confirm the target. The Hub reopens the exact assigned checkout and signed worker output, advances the approved writer refs in private Git storage and stores the exact writer archives for preview. Your working branches and remotes stay untouched. The reservation binds one target to this assignment.
3. Reopen the receipt. If the Hub stopped after installation, choose **Record existing move** only when the signed move and installed files match the original decision. This records the receipt without deploying again. If no match is available, keep the request on hold. Retain the original assignment, checkouts, journals and archive files for review.
4. Choose **Review staging** and inspect the current preview. Every writer needs a healthy matching preview. A preview measurement policy also requires a fresh signed window meeting the agreed target. Confirm **Rehearse staging** separately.

Requesters can reopen the original item in **Work** to see the retained stages of a writer rehearsal. A recorded preview or staging date identifies that historical move. The outcome stays unmeasured until an authorized observer reports the agreed result. The owner manages the observer and recovery from **Goal assignments**.

This local path supports one writer with or without a read-only peer, or a declared workspace of two to eight writers in SHA-1 repositories. The current limits are 8 MiB per Git archive, 32 MiB of archives in total and 64 MiB of packed history per writer. The rehearsal provider stores the selected files and deployment pointer. A health endpoint alone cannot establish what a separate service is running or whether a customer outcome was achieved. A protected move without authority to restore the prior archives stays held for recovery.

#### Import a signed report and read back a repair

On the original goal, reopen the completed rehearsal for the observer's target and environment. In **Independent observation**, choose **Download observer request** and give the JSON file to the configured observer. It carries the exact rehearsal move, assignment, protected artefact, installation and observation digests, next generation, metric, window length and sample minimum. It carries no credentials or report data. The timing fields help plan a window. The suggested latest start, when present, allows time to finish before the preceding window expires. A later window may still qualify, subject to the Hub's current scope, timing, history and repair checks. The independent observer measures the agreed metric and signs a separate report using the [outcome-window format](#read-or-submit-a-measured-business-outcome).

As machine owner, choose the signed JSON report file (up to 4 KiB), or paste the exact report in **Signed observation JSON**. Review the displayed result and choose **Import signed report** to submit it. Choosing a file sends nothing. Reopening or switching a rehearsal clears the selected file. A valid report can record a miss. Use the observation state to distinguish that miss from rejection or loss of the response. If the target was missed, investigate and make the correction separately. Then choose **Record repair reference** against the exact miss. Enter a short local reference such as a ticket ID. The reference records what the owner reported and leaves recovery awaiting observation. Ask the observer for a fresh signed window after the repair reference is recorded and after any required effect is confirmed. Import it against the same supported boundary and check the readback. A later matching report that meets the target can record recovery. An expired window or missing receipt leaves the result unresolved. [Hub observation checks](../packages/control-plane/src/server/routes/programs.ts)

A signed window or repair reference can be saved locally before the original request reflects it. Return to **Local delivery rehearsal**, refresh **Independent observation** and choose **Update request history** if offered. This links the exact existing record without importing a second window, repeating the repair or sending another deployment. Wait for the requester’s record to catch up before proceeding. If evidence is unavailable, return to the original assignment and confirm the current owner, move and observer.

**Record repair reference** only records the owner's report. A Hub embedded by
the deployment owner can optionally enroll a trusted nonproduction correction
adapter for an isolated paired preview or staging rehearsal, or a joint staging
rehearsal. The ordinary CLI service connects no such adapter to a real system.
If Goals offers **Review local correction**, inspect the intended effect and
reference before confirming **Apply local correction**. The Hub binds the
operation to the original assignment, installation and missed window. The
read-only peer remains unchanged. If the Hub can prove the original
reservation stopped before it could start, use **Review unfinished correction**
and **Confirm and finish** to confirm that exact action again. Once the
operation might have started, **Check correction status** can retain
matching readback evidence and never applies the correction again. A confirmed effect alone leaves recovery
unmeasured. Ask for a fresh signed window that starts after the confirmed
effect time.

##### Enroll the local release manifest check

The stock loopback Hub can optionally register a release manifest in a
private local catalog for a paired preview or staging rehearsal, or a joint
staging rehearsal. A paired manifest lists only the protected primary writer.
Use the outcome metric
`rehearsal_manifest_available` with baseline `0`, direction `increase` and
target `1`. Measure the original rehearsal with an independent observer.
A signed `0` records that the manifest is absent. It does not grant write
authority. A later signed `1` must come from an independent read of the exact
manifest after the Hub confirms the correction.

1. Once the original signed miss appears in Goals, download the owner-only
   **Catalog enrollment** under **Independent observation**. Keep this JSON
   separate from the observer request. It pins the original organization,
   queue item, program, target, stage, assignment, move, installation,
   release, agreement, observation boundary and miss. Keep the exact bytes.
2. As the Hub service owner, prepare the canonical
   `~/.loki/rehearsal-catalog` directory and its child named by the enrollment's
   `installation_sha256`. Each directory must have mode `0700`. Save the
   JSON as `enrollment.json` in the catalog root with mode `0600`. Use regular,
   owner-only entries with no symlinks. The child's `release.json` must be
   absent. An existing file must be handled via original receipt readback,
   since the adapter never replaces it.
3. Set `LOKI_HUB_REHEARSAL_CATALOG_SHA256` to the lowercase SHA-256 of the
   exact enrollment file bytes in the Hub's launch configuration. The Hub
   reads this pin at startup. Restart the authorized loopback Hub in the
   original checkout with tenancy, control queue and private goals enabled.
   Keep the setting unset when the deployment owner has not authorized a
   catalog. A Hub accepts one enrollment. Review and reconfigure it out of
   band before using a different move.

After the owner confirms the local correction in Goals, the Hub can create
the missing `release.json` from the protected writer heads, trees and
archive digests. The manifest binds the correction action to the original
move. Use **Check correction status** if the result is uncertain. Restart
with the same enrollment and the original catalog and installation
directories. If the Hub stopped immediately after publishing, the final
file may still share its inode with the private staging name derived from
its exact bytes. The Hub can confirm that pair without writing or removing
anything. A staging file alone, an unrelated link or a copied manifest from
another installation cannot establish the effect. Leave conflicting files
in place for owner review. Give the observer a separate copy of
the observer request and policy-approved read access to the local artifact.
Ask them to check the exact manifest and start a fresh signed window after
the confirmed effect. The catalog records a local rehearsal. It grants no
authority to publish an artifact, activate another installation or change an
application service.

These are local rehearsal controls. A healthy preview, successful staging receipt or signed local observation is evidence for that fixture or local installation only. It establishes no production result. This workflow can advance isolated local refs. It cannot create a remote pull request, merge a protected branch on a host or deploy to production.

#### Verify a read-only receiver without a peer checkout

Use this optional mode for a single primary checkout on a trusted private
Hub. The receiver's reader checks its own installation independently. The
Hub reads two kinds of signed evidence. It runs no receiver command and
does not change the receiver. Files owned by the Hub user provide no
isolation from code running as that same operating system user. Keep the
reader's signing key off the Hub.

1. Confirm that the existing operator is scoped only to the primary
   repository and a different viewer is scoped only to the receiver. Use
   the same organization, project, host and eligible worker region. Have
   the Hub owner check the current successful `member.scope` audit IDs for
   those two grants. This setup grants no additional access.
2. Use the existing single-repository `LOKI_HUB_GOAL_OBSERVER` policy with
   `repositories` set to the primary alone. Keep its public key distinct
   from the reader's. On the private loopback Hub, enable tenancy and the
   control queue, set `LOKI_HUB_GOALS=1`, `LOKI_HUB_GOAL_WRITERS=1` and
   `LOKI_WORKSPACES=0`, and leave `LOKI_HUB_GOAL_RECEIVER` unset.
   The writer setting enables local delivery review of the primary.
   The receiver remains outside the checkout and writer roster.
3. On the Hub host, the owner supplies the existing canonical directory
   `~/.loki/receiver-attestation/` with mode `0700`. All three kinds of
   files below must be regular, unlinked to other names, owned by the Hub
   user, mode `0600`, UTF-8 JSON, at most 8192 bytes each. Use no symlinks,
   duplicate keys or extra fields. Set `LOKI_HUB_RECEIVER_ATTESTATION_SHA256`
   in the Hub launch configuration to the lowercase SHA-256 of the exact
   `enrollment.json` bytes, including any final newline.

The owner prepares `enrollment.json` with these exact fields.

| Field | Value |
| --- | --- |
| `schema` | `loki.receiver-enrollment/1` |
| `org`, `project`, `host` | Original organization and project IDs and lowercase HTTPS authority, including any nondefault port |
| `repo`, `receiver` | Distinct lowercase `owner/name` slugs for the primary and receiver |
| `requester`, `scope_action` | Operator user ID and its numeric scope audit ID |
| `reader`, `reader_scope_action` | Viewer user ID and its own numeric scope audit ID |
| `base_ref`, `head`, `installation_sha256` | Full receiver branch such as `refs/heads/main`, its 40-character commit and the reader's original installation digest |
| `public_key`, `observer_sha256` | Reader's raw Ed25519 public key in 64 lowercase hex characters and the Hub's digest of the agreed observer policy |

The independent reader signs both reports using the existing
[`signDeployRecord` format](../loki-ts/src/util/receipt_signer.ts). The
Ed25519 signature covers the canonical JSON body. Add the resulting
`signature` object with `alg`, `kid` and `sig`. Deliver the complete files
through an existing trusted local handoff. The Hub has no upload path for
these reports.

* Before intake, publish `peer.json` only after checking the pinned
  receiver revision and installation. The body contains
  `schema: "loki.receiver-attestation/1"`, `phase: "peer"`,
  `enrollment_sha256`, `receiver_sha256`, `installation_sha256`,
  `reader_scope_action`, `observed_at`, `expires_at` and `passed: true`.
  The enrollment digest is the launch pin. The receiver digest is the
  SHA-256 of the UTF-8 bytes of
  `JSON.stringify(["loki.goal.receiver/1", host, receiver, base_ref, head])`.
* After the primary finishes, download the `loki.receiver-request/1` JSON
  from the owner-only delivery review. This request identifies the exact
  output for the reader to check. It carries no signed proof. After a
  successful independent check against the same receiver, publish
  `joint-<assignment_sha256>.json`. Sign the `loki.receiver-attestation/1`
  body described above with `phase: "joint"`, fresh times and the additional
  top-level fields `item`, `program`, `assignment_sha256`, `integrated_head`,
  `result_sha256`, `composite_sha256` and `finished_at` from the request.
  Use the canonical composite digest in the request. The observation must
  be strictly later than `finished_at`. A different assignment needs its
  own report.

Use UTC timestamps with milliseconds and a final `Z`. The observation
cannot be in the future. Expiry must be later than the current time and
at most 300 seconds after observation. Refresh each report with a new
independent check of the original scope. If a grant, key or installation
changes, stop and review the enrollment and authority again. A completed
primary remains a historical result when current receiver evidence
expires. Neither report establishes a deployment or a business outcome.

### Open this computer's Hub to the network

```bash
loki dashboard share                         # open it; prints the addresses
loki dashboard share --phone                 # for your own phone: https and a one-time owner link
loki dashboard link --phone                  # a new link for a phone
loki dashboard share --name loki.office      # another name people use for this computer
loki dashboard share --cert cert.pem --key key.pem    # https with your certificate
loki dashboard share status
loki dashboard share off
```

The Hub keeps its address on this computer exactly as it was. The network gets a second address (port 47822 unless you pass `--port`) that shows a sign-in
page. Nobody on the network gets in without an invite or your company sign-in, and this computer's own sign-ins do not work there. Without a certificate the
connection is not encrypted, and the command says so. When the port is taken or the certificate cannot be read, the Hub on this computer goes on and
`loki dashboard share status` says what is wrong.

**Your own phone.** `loki dashboard share --phone` (or "Use it on my phone" in Settings, This Hub) opens the Hub over https and prints a link that signs the
phone in as the owner of this Hub. Then paste the chat keys on the phone under More, Settings, Connections, Chat.

- The link works once, for ten minutes, on the network address and over https only. It is short enough to type. Do not share it: whoever opens it first is the owner.
- When you gave no certificate, this computer makes one with its `openssl` (`~/.loki/control/loki-made-cert.pem`, the key beside it is readable by you only). It
  names this computer's network addresses, its `.local` name and the names you gave, and lasts 397 days. It is made again when an address or a name is not in it or it ends
  within 30 days; a certificate you gave is never touched. With no `openssl` the command says so and opens nothing: pass `--cert` and `--key`.
- The phone warns once, because no company vouches for a certificate your computer made. Compare the SHA-256 fingerprint the command prints. iPhone (Safari):
  Show Details, visit this website, Visit Website. Android (Chrome): Advanced, Proceed. After the certificate is made again it warns once more.
- Everyone on the network then uses the https address; the http one no longer answers.
- The phone's sign-in shows in Settings, This Hub, "Browsers and computers signed in" as "A link for a phone". It lasts until you sign it out there. Making and
  using a link are both in the audit log. Ten wrong links from one device stop its tries for ten minutes.
- The phone is the owner, but these stay on this computer: opening or closing the network and making a phone link, starting, stopping or changing runs that work in this computer's own
  folders, its settings file, restarting or stopping the Hub, and the list of parts and the notices under Connections (chat is not one of them).
- When the phone cannot open the address, check that both are on the same Wi-Fi (a guest network often keeps devices apart) and that the firewall of this
  computer allows Loki to take connections.

---

## Things that will bite you

**One SIGTERM does not stop a worker's build.** On the first SIGTERM `loki queue
work` and `loki runner start` finish the item they hold, lease nothing more and
exit. An idle worker exits at once. A second SIGTERM (`docker kill --signal TERM`
a second time) or SIGINT stops the run in order: its work so far is on its
branch. `docker stop` sends one SIGTERM, so an item that outlasts the stop timeout
(`--stop-timeout`) ends in SIGKILL with no ordered stop. A runner whose folder and
`~/.loki` are on volumes goes on with that item when it starts again; otherwise
its Hub lease hands the item to another worker when it expires.

**No credentials in the image.** Every credential is injected at pod start from
a Secret or `.env`. A credential baked into a shared image is readable by every
job that image ever runs, including builds from submitters who should never
have had it, and rotating it means rebuilding and redeploying everything that
consumes it.

**A 202 response does not mean a build started.** `202 queued` means the delivery
was authenticated and accepted. The receiver then skips anything outside
[What actually fires](#4-what-actually-fires) and records that only in its log and
`.loki/triggers/events.log`. Check those and the worker logs, not just the delivery
response.

**Nothing here rate-limits spend.** The receiver's bounded queue caps
*in-flight dispatches*, not builds per day. Watch queue depth
(`GET /v1/queue/stats`) and worker logs, and turn `triggers.pullRequest` on only
deliberately.

---

## From brief to verified URL

One command builds from a brief, deploys the result and proves what is live.

```bash
loki start "a todo app with login" --deploy \
  --destination production --domain todo.example.com --env-file .env.production \
  --health-url https://todo.example.com/health --auto-rollback --github
loki verify --url https://todo.example.com
```

- `loki start` runs first. Only a start that exits 0 reaches the deploy; a non-zero start prints `not deploying` and returns its own code. The exception is
  `--destination preview`: a build that ended FAILED, at a cap, stalled or NOT PROVEN gets a preview that says it is unproven, and the start still returns its own code.
- Each deploy target needs your yes once (`loki policy approve deploy:vercel-preview`); Loki asks for it on a terminal. The rule for previews is in `docs/DEPLOY-PLAN.md`.
- `--deploy` runs `loki deploy --execute` with `--destination`, `--canary`, `--env-file`, `--domain`, `--health-url`, `--health-match` and `--auto-rollback` passed through. The deploy still refuses without a VERIFIED receipt for this exact HEAD.
- The deploy is its own step in TypeScript (`loki-ts/src/ship`). It starts after the build and every check session has ended. Provider logins in the environment (`VERCEL_TOKEN`, `FLY_API_TOKEN`, `NETLIFY_AUTH_TOKEN`, `CLOUDFLARE_API_TOKEN`, `WRANGLER_*` tokens and the like) are taken out of the environment before the build starts, so no model session and no check command of the run can read them, and they come back only in the environment of the provider command the deploy step starts. They are not written to any record. Loki does not mint a short-lived token for the provider; if you want one, set it for the one command (`FLY_API_TOKEN=$(fly tokens create deploy -x 1h) loki start ... --deploy`).
- `--workspace` and `--deploy` can be combined: see `docs/WORKSPACES.md`.
- With `--deploy`, `--env-file` is the deploy env file (key names are recorded, values are not), not a config file.
- `--github` runs `loki github publish` after a deploy that exited 0. A failed deploy skips it.
- A flag value that starts with `-` exits 2. The deploy-only flags without `--deploy` exit 2.
- `loki verify --url` fetches `/.well-known/loki-provenance.json` from the live host and is VERIFIED only when its signature and cited receipt both check out.

In `loki chat`, `/deploy` takes the same deploy flags, prints the full argv and waits for a y before running.

---

## Moving a proven build to production

Changes to production data, sign-in, payments, personal data, infrastructure or permissions wait for a person you name.

A build moves through three environments, one at a time. Loki keeps what is in each of them, who said yes, and every check and rollback, signed.

| Environment | What it needs |
|---|---|
| preview | A target on your allow list. A build without a VERIFIED receipt is labelled "preview of an unproven build". An optional isolated write check requires a signed app proof for a VERIFIED build. |
| staging | The same build, live and answering on preview. |
| production | A VERIFIED build, live and answering on staging; a yes for that target and that build from a named person; an answer from the named approver for every exception it touches. |

A build that changes the database schema also needs the change proven first, in every environment: see [Schema changes](#schema-changes).

**Upgrade impact.** Before shipping a new candidate, [establish a healthy rollback baseline](#recover-after-an-upgrade-or-target-change).
Older deployment records lack the digest of the full target configuration. The history remains available. Those records cannot authorize
promotion, acceptance of a held build or rollback in either direction. Older approvals for a target, database or production build need renewal.
Existing databases require a separate identity check. Older SQLite proofs without a catalog digest cannot authorize a rebind.
An older `deliver on` decision that named destinations also needs [fresh review](#delivering-to-live) before automatic delivery resumes.
Older merge permissions have no signed GitHub App ID. [Review the sender](#merging-without-a-reviewer) before unattended merging.
Changing a target's commands, URLs, provider, checks or other settings, including reordering
JSON keys, changes its digest. A policy or relevant signed record change during preparation stops the move before it starts.

### Check an extracted archive

Use an approved npm archive and the [offline prerequisites](INSTALLATION.md#review-an-archive-offline). Set `ARCHIVE` to the absolute path of the reviewed `.tgz` and `EXPECTED_SHA256` to its lowercase digest from a trusted source. Load the [temporary directory helpers](dev/tmp-cleanup.md) in Bash first. Stop if the digest differs.

```bash
(
  set -euo pipefail
  [[ "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]]
  test "$(shasum -a 256 < "$ARCHIVE" | cut -d ' ' -f1)" = "$EXPECTED_SHA256"
  loki_run_tmp_create
  trap loki_run_tmp_cleanup EXIT
  cd "$LOKI_RUN_TMP"
  mkdir -m 700 home tmp
  tar -xzf "$ARCHIVE"
  sample="$PWD/package/skills/fixtures/demo-receipt"
  review_loki_archive() {
    env -i PATH="$PATH" HOME="$PWD/home" TMPDIR="$PWD/tmp" CI=1 DO_NOT_TRACK=1 \
      LOKI_AIRGAP=true LOKI_NO_UPDATE_CHECK=1 LOKI_NO_COMPLETIONS=1 \
      bash "$PWD/package/bin/loki" "$@"
  }
  review_loki_archive verify --pubkey "$sample/pubkey.jwk" "$sample/receipt.json"
  review_loki_archive tour --delivery --json
)
```

Check that the sample prints `VERIFIED` and the walkthrough exits 0. A digest mismatch stops before extraction.
If you need machine-readable output, redirect the sample command to stderr and capture the tour output separately.

### Try the whole flow locally

Known fault: the example currently stops partway, after it reports the simulated earlier reviews, and exits 1. It does not reach the merge, release or rollback steps described below.

Run `loki tour --delivery` with a working Bun runtime, Bash, Git, Node.js 20+, Python 3 and loopback access.
If you have an npm archive, follow the [archive commands](#check-an-extracted-archive) to run without installing.
Allow several minutes. Use a private temporary directory that permits running scripts.
The question is whether two screens agree about stock after a customer reserves five of seven units.

1. Follow three changes through tests and a joint check that must fail if any one change is missing.
2. See the simulated host wait for a separate check. Watch three local pull requests merge automatically in order.
3. Loki checks the merge commits together and tries staging too early. The hold is expected.
4. Check for "Only 2 left" on both views in preview. The shelf then ignores a reservation of four units while its health endpoint still returns HTTP 200. Loki holds staging until the shelf shows three units for that example. A retry must reuse the same staging result.
5. A read-only production plan waits for a fresh review. No production deployment is requested. Staging returns to the original display.
6. The example makes the preview shelf return two consecutive server errors. Watch the monitor automatically restore the previous builds in reverse order and check both views again.

Use `loki tour --delivery --json` for the ordered events and build identities. Each event's `since_previous_ms` shows how long passed since the event before it. Look for exit 0, `"ok":true` and a final
`complete` event with 45 health checks, including six during setup and two deliberate failures. Save the output before closing the terminal.
To stop, press Ctrl+C once and let cleanup finish. The example removes its temporary projects on normal exit or a handled stop.
A forced kill can leave files behind. For an incomplete run, check the last event, local tools, loopback and temporary directory
permissions. Start a fresh tour after correcting the problem.
The goal breakdown, model replies, code host, earlier reviews, local owner policy and targets are simulated.
The Git operations, tests, receipt checks, application responses and rollback run here. No account, target or live permission
is needed. This does not demonstrate a model solving an unfamiliar task or a hosted service enforcing merge rules.

For a separate two-service exercise, start from a trusted source checkout with Bun, Git, Node, Python 3, local dependencies and a freshly built CLI, run

```bash
bash tests/min/delivery.sh --journey
```

Follow one shopping cart across two services in twelve steps. The walkthrough can take several minutes.
It uses disposable Git repositories, a local stand-in code host and loopback applications. No real host is connected
or configured for automatic merging. A successful run ends with both earlier versions healthy. A failure, missing
step or unexpected order returns a nonzero exit. The command is part of the source tests and is not in the npm package.

The test driver admits one request at a time. It checks the dependencies again on the actual merge commits. The coding
session, host and production decisions are simulated. The driver tests interruptions, a changed branch and missing
approval without changing your delivery settings. In the Hub, Live > History distinguishes individual service events
from the joint moves and labels a rehearsal and a rollback separately.

The [enterprise exercise](../deploy/helm/README.md) records a separate owner-approved change to both payment and
fulfillment. Its acceptance criteria require a shipment attempt while the refund is waiting for acknowledgment.
The cancelled order must be refused and a paid order must still ship. On restart both decisions must be recoverable
without another refund or shipment. The exercise uses local services with private ledgers. A real payment processor,
carrier and live credentials remain outside its scope.

For the broader checks below, load the [temporary directory helpers](dev/tmp-cleanup.md) first.

- J22 and J23 run `loki start --no-pr` through the CLI with the repository's existing provider stand-in. One implementation multiplies correctly.
  The other adds instead. Both have signed receipts. The existing Bun test and `loki verify --require-exogenous` accept only the correct change.
  An intentionally green host check cannot make the failed run eligible.
- The accepted change must pass a journey on a detached checkout. The local host merges only after its required statuses pass. J20 and J21
  reject missing or conflicting App IDs, an unexpected sender and changes to the head or sender during status reporting. The test checks
  both parents and the exact tree, then checks the run ID and receipt digest in preview, staging and simulated production. It tests the feature
  served from each recorded tree and checks that rollback removes it. A named approval is simulated for the exact merged commit.
- J27 runs a separate workspace goal with a fixed plan, two Engine 10 CLI runs and an unchanged checkout repository. A cart calculation must
  fail on the original commits and when either changed service is removed. Both services must answer correctly in preview and staging.
  The production rehearsal must leave both services unchanged with zero or one approval, accept both with two approvals and reverse them
  in the signed rollback order. This exercise uses local program branches without opening pull requests.
- J28 starts one workspace goal with the same checks and two local pull requests. A local coordinator admits price before stock.
  Each turn reads the signed program and checks the exact pull requests, origins, base commits, App, status and previous merge.
  The fixture checks read-only planning, two workers racing to start, a normal watcher trying to resume a group change, and a restart
  after each admission. A write with an uncertain outcome holds the queue. The coordinator accepts only dedicated file-backed test hosts.
  The regular watcher cannot advance the group. The joint proof must cover every changed service. A separate compatibility
  check must pass before the first change, after each change and at every step back to the original versions.
  Once independent CI passes, the coordinator checks the signed proof, service revisions, stop control and pull request again
  before the local host updates the branch. An earlier decision to allow a merge cannot complete it on its own.
  This exercise covers one change per service. There is no live workspace watcher.
  The exercise checks the tree and both parents of each local merge. It repeats the joint and compatibility tests on the merged revisions, removes
  each service change in turn, verifies the merged builds and carries their identities through preview, staging and simulated
  production. The simulated approvals must follow the staging checks and match the release. A new worker checks the ordered staging
  history for the group and each service. A missing, repeated or reordered step stops the handoff. A final rollback checks both services.
- The test seeds the earlier baseline and the ten historical changes needed to earn merge eligibility. The provider, host, approvals and
  deployment targets are fixtures. The engine, tests, signature verification, local Git merge, promotion gates and rollback logic run here.
  Like the local test suite, the provider fixture runs as an unpinned test executable in a disposable checkout with process-level access.
  Use only the reviewed repository fixture for this exercise.

```bash
(
  set -eu
  loki_run_tmp_create
  trap loki_run_tmp_cleanup EXIT
  mkdir -p "$LOKI_RUN_TMP/home"
  env -i PATH="$PATH" HOME="$LOKI_RUN_TMP/home" TMPDIR="$LOKI_RUN_TMP" GIT_CONFIG_NOSYSTEM=1 \
    GIT_ALLOW_PROTOCOL=file LOKI_TELEMETRY_DISABLED=true LOKI_NO_UPDATE_CHECK=1 \
    SHIP_LEGS=J20,J21,J22,J23,J24,J25,J26,J27,J28,E13,E14,E15,E16,E17,B4,B5,B6,B7,B8,B9,M9,R10,D12,D13 bun --no-install --no-env-file tests/min/fixtures/ship.ts "$PWD" "$LOKI_RUN_TMP"
)
```

A rehearsal writes local state. Configured health and monitoring addresses can still receive reads, and a configured secret source can contact its service. For a local exercise, use loopback addresses and omit external secret sources.
Passing these tests provides no evidence about credentials, access, checks or rollouts on a real service.

### Rehearse a phased workspace

A signed compatibility check also protects an ordinary local rollout where each service changes only once. Follow the same setup below, including unchanged services. A local pull request rehearsal checks the merge commits against its own joint result. The Hub labels service responses from a production rehearsal separately. A named production approval is still required. The expansion and retirement workflow below remains limited to preview and staging.

Suppose pricing adds a new interface. The price label switches first, invoicing switches second and pricing then removes the old interface. The rollout has four changes but only three services. A test of just the final checkout can miss a period when the price on the screen disagrees with the bill.

1. Configure the [workspace compatibility check](WORKSPACES.md) before starting. Verify its signed program. In the Hub, open the goal and review **Workspace checks**. The upgrade includes the starting point. The rollback walks back through every preceding combination. Select a row to see exactly which versions were tested together.
2. Use only a disposable local target with provider `rehearsal`, all three environment URLs on `http://127.0.0.1:PORT/path`, and `health_path` set to `/health`. Give every service and environment a different address, for example `http://127.0.0.1:8080/pricing/preview`. Have each probe check the expected behavior on the versions in use. Leave out databases, integrations and additional settings. Disable remote tracing. In every member repository, start the signed base version in preview, then in staging, before moving the program. Each location needs its own healthy local deployment record, even for an unchanged member.
3. Use the pinned `loki deploy program` commands [in the workspace guide](WORKSPACES.md#deploy-the-change) for preview and then staging. The coordinator checks the original worker receipt, its history and the files at each integrated revision. Staging requires the full preview history, including the retired intermediate build. A retry of a completed sequence returns its original deployment IDs.
4. To undo staging use `loki deploy program "$ID" --target web --environment staging --rollback --reason "end of rehearsal" --by Dana --sha256 "$COMPOSITE_SHA256"` with your own operator, target and reason. Repeat for preview. After an interruption, inspect the signed history. A retry can continue a recorded reverse sequence with all restored versions still healthy. Reconcile an incomplete forward run or missing history before continuing.

A caller can pass its own check and then fail when another service removes the old interface.
After the last step, Loki checks every service in the signed workspace together, including unchanged
services. It also checks preview before staging, rechecks the running set on a retry and checks restored
services after a requested rollback. A plan makes no health requests.

- A failed preview check blocks staging before the first write. A failed retry leaves the existing move in place.
- If a final service check fails during a new rollout, Loki attempts to reverse the steps it owns in reverse order.
  Missing evidence or changed ownership can stop recovery. Inspect the signed history before acting.
- A restored build can still fail its health check. Loki reports that recovery as incomplete.
- Review the service, environment, response and time in the Hub. The signed program history records the
  corresponding deployment and commit in `phase_health`. A retry without a move returns fresh results
  without rewriting the original record. Health checks sample the services at that moment. Use a separate
  [customer outcome check](#check-customer-outcomes-after-a-local-move) to verify what the customer received.

Use a dedicated target for this sequence. Once a signed phased move reserves it, use the program command
for deployment and reversal. A separate service deployment, acceptance or rollback could leave a caller
using an interface that has already been removed. The reservation remains in the signed local history
after rollback or a policy edit. Older service records may identify only a program, with no indication
of whether it was phased. Preserve those records, reconcile any interrupted work with the original program
and use a fresh disposable target for a new exercise.

The program command holds phased production, hosted preview and real providers. A retirement needs a separate merge decision after checking its new base. This exercise uses local deployment records and health responses. It cannot establish production readiness, database recovery or a working hosted merge queue.

#### Monitor a completed rehearsal

Use the move ID and digest from a direct local compatibility rehearsal in preview or staging. Run this in the
workspace as the named operator. Upgrade the Hub and CLI together before writing the
new `program_check` entries. Older readers may reject the local journal.

```bash
loki deploy program "$ID" --monitor "$MOVE" --target web --environment preview \
  --by Dana --sha256 "$COMPOSITE_SHA256" --samples 5 --interval 30 --json
```

For a merged local rehearsal, restart the command on the same machine with the original
move ID and workspace digest. Loki checks the actual merge commits, signed release,
artifacts and local worker permissions. Keep the private `.workers` file beside its signed
release under `merged-rehearsal`. It identifies local folders and is required after a
restart. If it is missing or changed, or the release predates that file, repeat the
rehearsal before monitoring. The monitor cannot promote a release.

When a local merge was approved with customer examples, Loki repeats those GET requests
against the running service in two different orders. It does this after installation,
before promotion from that environment, on retry and during monitoring. Each signed
`phase_health` row for a checked service includes `customer.status`, the number of reads,
the approval digest and an observation digest. Response bodies stay out of this record.

| Customer result | What to do |
| --- | --- |
| `passed` | Both passes matched the approved status codes and response bodies. Check the other release requirements. |
| `failed` | The same wrong answer repeated. Monitoring reports degradation. Correct the service before promotion. |
| `unknown` | Reads were incomplete or disagreed. Monitoring holds. Check the local service and repeat the check. |

Neither a mismatch nor a missing answer authorizes automatic rollback. If the new
installation itself fails these examples, the local release driver can explicitly
reverse that installation while it still owns every step. Restoring the original
versions checks their health without requiring the new behavior.

The first check starts immediately. The command runs in the foreground and waits between
checks. The defaults are five samples and 30 seconds. Choose 1 to 120 samples and a delay
of 1 to 3600 seconds. Each sample checks every local member's health and repeats applicable customer examples. The Hub shows the latest
signed sample separately from installation. Use `loki deploy history --target web --json`
to inspect every sample in order. A reversal references its triggering check in
`data.monitor`. A finished or interrupted command leaves no
background watcher. A new command starts with no prior failures.

Observation leaves the deployment alone. Add `--auto-rollback` for this move only to allow
recovery during this command. Two consecutive samples must each show a single HTTP 5xx
from the same changed service on the same deployment. A timeout, multiple failures or
a different failing service breaks the sequence. The gap may exceed the requested delay
by at most 60 seconds. The second failure must still be within 60 seconds when rollback
reserves the move. Changed ownership or missing evidence stops recovery.

Exit 0 means the last sample was healthy. Exit 1 covers degradation, a hold or a rollback
attempt, including a successful reversal. Check `state`, `why` and the separate rollback
record before proceeding. Recovery can stop partway. This command supports local preview
and staging only. For workspaces with application effects, monitoring requires
[signed customer outcomes](#verify-signed-customer-outcomes) and refuses `--auto-rollback`.
The earlier unsigned report formats still support a plan and a move.

For signed outcomes each sample reads fresh evidence for the monitored environment. Missing,
expired or unconfirmed reports hold the check. A valid report with unresolved orders degrades
it even when all services answer. A later sample can confirm a correction. The Hub shows what
the latest sample established at that time. Check a new plan before advancing.

#### Read or submit a measured business outcome

Before approving the plan, [attach an agreement with an independent observer](v10/GUIDE.md#a-long-goal-in-parts)
for the target and environment you intend to measure. From the program's home checkout, name the current
successful program move and its verified composite digest. Use the parent move ID and `composite_sha256`.
Individual service moves and archive digests identify different artifacts.

```text
loki deploy outcome PROGRAM --move ID --target T --environment E --sha256 COMPOSITE [--history | --report FILE | --repair-ref REF --miss ID --by NAME [--allowed-by NAME] [--from-move SOURCE_MOVE] | --isolate --by NAME | --restore --by NAME] [--json]
```

**Read the current installation.** Omit every write option to inspect the signed records without adding an entry.

```bash
loki deploy outcome "$PROGRAM" --move "$MOVE" --target "$TARGET" \
  --environment "$ENVIRONMENT" --sha256 "$COMPOSITE_SHA256" --json
```

**Guard numbers.** These are numbers you will not trade for one change's own target. Name a JSON file in `LOKI_GUARD_NUMBERS`:

```json
{"guards": [{"name": "error rate", "owner": "Dana", "url": "https://metrics.example.com/errors", "field": "value", "direction": "max", "limit": 0.01}]}
```

`unit` and `token_env` (the name of the variable that holds a bearer token; needs `https`) are optional. For a deployment, `loki deploy outcome`
reads each address with GET for the measured window (`?start=` and `?end=`). The answer must hold the number at `field` and the same `start`
and `end`. A value past its limit is raised as breached even without them; a value inside it without them is unknown. With `--report`, the command
exits non-zero when a guard is breached or unknown.

The response includes the exact `boundary`, `next_generation` and `observation` (`pending`, `met`, `missed` or
`stale`). A successful read means the installation and agreement could be confirmed. Check `observation`
for the measured result. If the move has been superseded, read the current move with its own composite
digest before collecting more evidence. A report for the old installation cannot be reused.

**Let the Hub collect the observer's windows.** A Hub on this machine at a loopback address takes the observer's next
signed window from `journeys/reports/outcome-PROGRAM.json` in the repository's Loki record directory. The command above
prints the full path. Without such a Hub, submit each window with `--report`.

**Isolate or restore traffic.** `--isolate --by NAME` and `--restore --by NAME` run the `isolate` or `restore` command that a
`command` target names in `.loki/policies.json`. Without that command, Loki cannot cut traffic there and says so. When the
target names `approvers`, NAME must be one of them; for production without any, one of `production.approvers`. `{commit}` is the build running there now, also after a take-back. Loki does not read the traffic back: check it on the platform.

**Read an archived move.** After `loki start --fresh` sets aside a completed goal, use its original
move and composite digest to review the signed windows and repair references.

```bash
loki deploy outcome "$PROGRAM" --move "$OLD_MOVE" --target "$TARGET" \
  --environment "$ENVIRONMENT" --sha256 "$OLD_COMPOSITE_SHA256" --history --json
```

This requires a single matching archive, its agreement and signed composite with child receipts, and
the original deployment journal with a signed observation. A successful read returns `historical: true`,
`current: false`, `history` and `repairs`. It supplies no next generation or promotion authority.
Use a separate current read to check the active installation. History cannot be combined with a report or repair.

**Submit an observation.** Use `boundary.boundary_sha256` and `next_generation`, starting at 1 for each
installation. Start at or after `boundary.deployed_at` and the previous window's end. Measure exactly
`window_seconds` with at least `min_samples` samples. Record timestamps in UTC with milliseconds.
The observer signs the UTF-8 bytes of this compact JSON array with its independent Ed25519 key. Field order matters.

```text
["loki.outcome-window/1", boundary_sha256, generation, started_at, ended_at, observed_at, samples, value, true]
```

Use the actual `observed_at`, at or after the window end and no later than submission. The journal must
accept the report before `ended_at` plus `max_age_s`. Write a JSON object with `schema`, `boundary_sha256`,
`generation`, `started_at`, `ended_at`, `observed_at`, `samples`, `value`, `complete` and the lowercase
hex-encoded `signature`. Set `schema` to `loki.outcome-window/1` and `complete` to `true`. The report must
be a private regular file owned by the operator, at most 64 KiB, and free of duplicate field names.

```bash
loki deploy outcome "$PROGRAM" --move "$MOVE" --target "$TARGET" \
  --environment "$ENVIRONMENT" --sha256 "$COMPOSITE_SHA256" --report "$REPORT" --json
```

Report submission exits successfully only when the fresh measurement meets the target. A valid miss also
enters the signed history and opens an incident, even though submission exits nonzero. Read the outcome
again to distinguish an accepted miss from a rejected report.

**Report a repair on the same installation.** After checking and making the correction, use the latest
`measurement.incident.miss` for `MISS_ID`. For consecutive misses, `incident.origin` retains the first one.
Each new miss needs its own repair reference, even when the earlier observation has expired.

```bash
loki deploy outcome "$PROGRAM" --move "$MOVE" --target "$TARGET" \
  --environment "$ENVIRONMENT" --sha256 "$COMPOSITE_SHA256" \
  --repair-ref "$REPAIR_REF" --miss "$MISS_ID" --by "$OPERATOR" --json
```

Use a ticket ID or other short local reference. It starts with a letter or digit and allows up to
128 letters, digits, underscores, dots, colons and hyphens. A successful write records the supplied
operator name and reference and leaves the incident `awaiting_observation`. It performs no repair or
deployment. Submit a fresh signed window with `--report` that starts after the journal accepted the miss
and recorded the repair. A passing window marks the incident `target_restored`. The recorded reference
alone establishes neither recovery nor cause.

**Report a repair on a replacement rehearsal.** This path is limited to local preview or staging.
The replacement must have the same repository, program, agreement, observer, target, environment, service
order and policy. It needs a new signed composite and release with a changed serving tree. An unchanged
receiver outside the moved services must retain its installation. Missing or ambiguous history holds the move.

Read the new move first. When `replacement.state` is `awaiting_reference`, copy `replacement.source.move`
and `replacement.source.miss` into `SOURCE_MOVE` and `MISS_ID`. Keep the **new** move and digest on the command.

```bash
loki deploy outcome "$PROGRAM" --move "$NEW_MOVE" --target "$TARGET" \
  --environment staging --sha256 "$NEW_COMPOSITE_SHA256" \
  --repair-ref "$REPAIR_REF" --miss "$MISS_ID" --by "$OPERATOR" --from-move "$SOURCE_MOVE" --json
```

For preview, use `--environment preview` throughout. While `awaiting_observation`, collect generation 1 on the
new boundary after the repair reference. Submit it with `--report` on that new move, without repair flags.
An accepted first pass records `restored`. A first miss can be recorded even before a repair reference and
sets `missed_again`. Then use the new installation's `measurement.incident.miss` and the same-installation
procedure above, omitting `--from-move`. Later windows update `observation` while `replacement.first_window`
and `replacement.state` preserve that first result. An empty replacement or a reference alone leaves the
earlier miss unresolved. This procedure cannot transfer recovery to a live deployment.

**Read timing and decide whether to advance.** In `measurement.timing`, `deployed_at` marks installation
and `admitted_at` records acceptance of the latest report. `first_met_at` records the first accepted pass
on this installation. `goal_opened_at` is available only with signed goal timing. After a same-installation
recovery, `first_restored_at` and `incident.restored_by` identify the first accepted pass after the latest
miss. Routine refreshes leave these first times intact. These intervals include waiting for observation
and submission. They cannot establish labor cost, causal impact or customer qualification.

Where a program requires a signed outcome for forward promotion, the current installation must still
show a fresh `met` for the same target, release and scope. Preview can supply evidence for staging or
production, and staging for production. A rehearsal cannot qualify a live deployment. If the last pass
expired, submit a fresh window. If an incident remains open, follow the repair procedure first. Health
checks and production approvals still apply. Rollback does not require a fresh observation.

#### Check customer outcomes after a local move

A service can recover while a customer still waits for a cancellation. The optional `phase_effects` policy
makes a phased rehearsal wait for an application report before another forward move. It does not contact
a receiver, run an observer, replay requests or approve production. A reversal can proceed without a report.

Before establishing the service baselines, add the same field to the local rehearsal target in every member.
Keep the unique loopback URLs and `/health` settings above. The report lifetime is an integer from 1 to 3600 seconds.
Changing these settings later changes the target. Recheck the baseline before attempting a move.

```json
{ "phase_effects": { "version": 1, "max_age_s": 300 } }
```

With this field set, first check out the signed base of each member. Only the initial baseline may be
installed directly into an empty preview or staging location. Staging needs the same commit healthy on
preview. Initialize both environments before moving the program. The operator selects the starting revisions.
The program checks them against the signed workspace before it moves.

For automatic comparison of operation IDs, add `"match_operations": true` inside `phase_effects` on **every**
member before creating baselines. See [Match sender and receiver operations](#match-sender-and-receiver-operations).
Omit that key to keep the original totals report. The two modes use different files.

After a preview, inspect the service record and request a fresh, read-only plan from the home checkout.

```bash
loki deploy program "$ID" --plan --target web --environment preview \
  --sha256 "$COMPOSITE_SHA256" --require-workspace-digest --json
```

Look in `reconciliation` for the matching environment. A missing report can make the plan exit 1.
For a totals report, use its `file` relative to the operator's home directory and its `boundary_sha256` for the current move.
If the boundary is missing, reconcile the signed service history first. Never construct it by guessing.
The first deployment from the signed baseline has no prior program move to report.

1. Have an independent process you trust compare the sender and receiver using the original operation IDs.
   Count each expected operation once. A repeated delivery with a single effect is settled. A repeated effect
   is a duplicate. Keep ambiguous results in `unknown`. Save the supporting records separately.
2. Write a fresh JSON snapshot. The example shows a report that blocks a retry. Replace the placeholder digest,
   timestamp and counts with actual observations. Use UTC with milliseconds, at or after `not_before`.
   Increase the positive integer `generation` for each new snapshot of the same boundary.

```json
{
  "version": 1,
  "boundary_sha256": "<copy the current boundary from the plan>",
  "observed_at": "2026-01-01T12:00:00.000Z",
  "generation": 1,
  "complete": true,
  "expected": 5,
  "settled": 3,
  "pending": 2,
  "failed": 0,
  "duplicate": 0,
  "unknown": 0
}
```

Use a private regular file (mode `0600`) of at most 4096 bytes. Use operator-owned directories with no group
or other write access and no links. Replace the file atomically. Missing fields, extra keys, duplicate keys,
negative or inconsistent counts, stale snapshots and future times keep the plan on hold. `complete` means
the report covers every expected operation. Only `settled == expected` can clear this check. Zero expected
operations means no activity was reported. It cannot show that a real order worked.

Run the pinned plan again. In the Hub, open **Live**, **Now**, then the change. **Check again** reads the
latest report as the local owner. History keeps the outcome of the signed service move. A settled report
can coexist with a separate hold. For staging, keep the exact preview report current too.
Each new rollout, retry or reversal with a new move ID needs fresh evidence, even if the code is identical.
If no report is requested in the target, service health alone says nothing about outstanding orders.

##### Match sender and receiver operations

An invoice can be missing even if the number of invoices equals the number of orders. To make Loki check
identity before a local move, configure each member with the following policy.

```json
{ "phase_effects": { "version": 1, "max_age_s": 300, "match_operations": true } }
```

**Fix the expected orders before preview.** Two reports can agree even when both omit an order.
For a fixed set of rehearsal orders, use a separate export from the system that accepted the orders.
Create this private file before the rehearsal. Use synthetic opaque IDs and one row per expected operation.

```json
{
  "version": 1,
  "role": "intake",
  "complete": true,
  "operations": [
    "49290b13332af32c82f55afa266f4c8e32b0db1a1f38cd0653e88b4986347177",
    "6225d7c8c1be98ef5fca2fa5d09d977ff2b3c953ad39b24f3963dbfb709494f2"
  ]
}
```

```bash
loki deploy expectations ./intake.json --json
```

Use a regular file you own with mode `0600`, no links, at most 65536 bytes and 1 to 256 unique
64-character lowercase hexadecimal IDs. The command returns the count and `expected_operations_sha256`.
It sorts the IDs, appends a newline to each and hashes the resulting bytes. It writes no policy or approval.
Add the digest as `phase_effects.expected_operations_sha256` alongside `match_operations: true` on every
member before installing the baselines. Keep the same set for preview and staging. A different set needs
a new rehearsal. The signed target binds the digest. Removing it after baseline also stops the move.

With this optional digest, a missing or substituted order stops promotion even if both services agree.
The command cannot establish the accuracy or independence of the intake export. Without the digest,
matching checks only the two application reports.

For a version 2 intake, which carries each order's result digest, `expectations` and `payments` remember the
file's path under `~/.loki/intake-orders/`, named by the combined digest. No order ID or result is copied. When
signed reports disagree with that digest, Loki reads the file again and names the orders by the first 12
characters of their ID. Keep the intake file under your own retention rule: once it is deleted or changed, the
orders are no longer named, and the next intake command removes a path whose file is gone. A backup of
`~/.loki` holds these paths, not the order data; back up or delete the intake files separately.

Run the same pinned plan. For each entry with `source: "operation_pair"`, have the sender's existing
exporter write to `file` and the receiver's exporter write to `receiver_file`, both relative to the operator's
home directory. Use the same private ownership, permissions and atomic replacement as above. Each file can
be at most 65536 bytes. Loki reads both automatically during planning and deployment. It does not start
exporters, contact either system or retry requests.

These templates show one operation. Replace every placeholder, set the actual UTC observation time on
each report and increase the shared generation on each new snapshot. Use an opaque, unique 64-character
lowercase hexadecimal token carried by both systems for each operation. Exclude raw customer data.

```json
{
  "version": 1, "role": "sender", "complete": true,
  "boundary_sha256": "<current boundary>", "generation": 1,
  "observed_at": "<UTC timestamp with milliseconds>",
  "operations": ["<opaque operation ID>"]
}
```

```json
{
  "version": 1, "role": "receiver", "complete": true,
  "boundary_sha256": "<current boundary>", "generation": 1,
  "observed_at": "<UTC timestamp with milliseconds>",
  "operations": [{"id": "<same opaque operation ID>", "status": "settled"}]
}
```

- Send 1 to 256 distinct expected IDs. Report up to 512 actual effects, using `settled`, `pending`,
  `failed` or `unknown`. Count effects at the receiver, not transport attempts. Multiple rows for
  one expected ID count as one duplicate. A missing result counts as unknown.
- Every expected ID needs exactly one settled effect. Extra receiver IDs, invalid data, a zero-sized
  expectation or an expired report hold the move. The older timestamp sets the expiry. The totals
  file cannot substitute for either report.
- The signed move records aggregate counts and a digest of the two reports. The Hub shows the counts
  and hides file paths and operation IDs. Keep original reports separately for an audit. Both sources
  are under the local operator's control. Without a separate intake digest, Loki cannot tell whether both omitted the same real order.
- During staging, a change to the accepted preview evidence stops forward progress. The usual recovery
  checks still apply. A rollback can restore code without restoring customer data or cancelling payments.

During staging the preview observation must remain current and unchanged. A changed or expired observation
halts further activation. The coordinator attempts to restore eligible steps in reverse order. A signed
`withdrawn` entry means the local adapter refused activation before writing, and Loki confirmed the previous
owner and pointer. An ambiguous service state still requires investigation. The signed history keeps the
observation that admitted the attempt. Check the current plan for what remains due after recovery.

Version 1 reports are operator assertions. Loki validates shape, identity, age and totals.
Keep the observer independent of the code that implements the change.

##### Verify signed customer outcomes

Two invoices can have the right IDs and the right combined total while each customer pays the
other's bill. To check each result, agree on a deterministic representation of the business
outcome first. For example, hash the UTF-8 bytes of `JSON.stringify(["invoice-v1","USD",1299])`
for an invoice of 1299 US cents. Use synthetic data. A digest of a predictable amount is
easy to guess. Keep reports private.

1. Export the private intake file described above with `version: 2`. Replace each ID string
   with `{"id":"<opaque ID>","outcome_sha256":"<expected digest>"}`. Use 64 lowercase hex
   characters for each value. Run `loki deploy expectations ./intake.json --json`.
   The additional digest hashes one UTF-8 line per order, sorted by ID. Each line is the ID,
   an ASCII space, its outcome digest and a newline.
2. Set the same policy on every local member before installing the baselines. Replace the
   placeholders with both command results and the two exporters' distinct Ed25519 public keys
   (32 raw bytes each, encoded as lowercase hex). Keep each private key with its exporter.

```json
{
  "phase_effects": {
    "version": 1, "max_age_s": 300, "match_operations": true,
    "expected_operations_sha256": "<operation digest>",
    "expected_outcomes_sha256": "<outcome digest>",
    "report_keys": { "sender": "<sender public key>", "receiver": "<receiver public key>" }
  }
}
```

3. Use the sender and receiver templates above with `version: 2` on each report. The sender
   exports its own order records in the same format as the intake. Each settled receiver row
   adds `"outcome_sha256":"<actual digest>"` computed from the final result in the receiving
   system. Omit that field for all other statuses. The receiver may report up to 512 rows
   in 131072 bytes. The intake and sender limits remain 256 rows and 65536 bytes.
4. Each exporter signs its own complete snapshot. The following Node.js function takes the
   exporter's own report and Ed25519 private key. The signed bytes use compact UTF-8 JSON
   in the field order shown, with no final newline. Preserve row order within each report.

```js
import { sign } from "node:crypto";

function signReport(report, privateKey) {
  const rows = report.operations.map(o => [o.id, o.status ?? null, o.outcome_sha256 ?? null]);
  const bytes = Buffer.from(JSON.stringify(["loki-outcomes-v2", report.role,
    report.boundary_sha256, report.generation, report.observed_at, report.complete, rows]));
  return { ...report, signature: sign(null, bytes, privateKey).toString("hex") };
}
```

5. Write the signed files atomically at the two paths from the plan. Run the plan again or
   [monitor that move](#monitor-a-completed-rehearsal). A valid signature identifies the
   configured key. `reports_verified: true` can coexist with failed orders. A settled row with
   the wrong result counts as failed. All expected orders must match for `observed_clear`.
   When correcting either file, advance the generation in both and sign both again. A move
   or monitoring sample that recorded a pair prevents reuse of that generation with different
   bytes or a return to an older generation for the same boundary.

Separate keys cannot establish that the exporters are independently controlled, the intake is
complete or the source systems told the truth. Review those controls separately. A signed
report never grants permission to merge, deploy to production or reverse a transaction.

### Recover after an upgrade or target change

1. Pause delivery for the affected target. Read `loki deploy history --target web --json` and `loki deploy environments --json`.
   The latter retains the last recorded state and commit. A row with `current_target: false` describes a past configuration.
   For a rehearsal, check `state`, `healthy` and `problem` even when `current_target` is true. A missing or changed owner or signed
   statement can leave the state unknown. Recover from a trusted baseline or use a fresh disposable target. Keep the original ledger
   and do not repeat a database migration to clear this warning.
   Confirm the actual running revision, environment, database identity and recovery point independently. Preserve the signed record.
2. If a configuration change was accidental, restore the exact reviewed configuration and check the digest again. Pre-upgrade records still
   need a new baseline. For an existing database, follow [database recovery](#recover-an-existing-database) before moving a build.
3. Set `BASE` to the full, known healthy commit with a current VERIFIED receipt. Read the policy, then run
   `loki deploy plan preview --target web --commit "$BASE" --json`. Check each provider command, destination and `plans[].target_sha256`.
   A custom plan command can use deployment credentials. Set `TARGET_SHA256` to the digest you reviewed.
4. With authorization for that target, run `loki deploy to preview --target web --commit "$BASE"` and confirm the expected healthy revision.
   Repeat for staging. Check `loki deploy holds --target web --commit "$BASE"` and have the named approvers answer any holds.
   Review the production plan and confirm the same digest. Record the named approval with
   `loki deploy yes --target web --environment production --commit "$BASE" --by Dana --sha256 "$TARGET_SHA256"`.
   Only an operator authorized for production should run `loki deploy to production --target web --commit "$BASE"`.
   Confirm the healthy revision and `current_target: true` in each environment. A rehearsal establishes a rehearsal baseline only.
5. Repeat the sequence with the new candidate. Loki can now take the candidate back to the earlier healthy build under the same configuration
   with `loki deploy rollback --target web --environment production --expected-deploy "$MOVE_ID" --by Dana --reason "candidate failed"`. Set `MOVE_ID` from the original deployment you reviewed.
   Verify the restored revision, health and data. If the rollout is held, get its ID from `loki deploy environments --json`.
   Use `loki deploy accept --target web --environment production --expected-deploy "$ROLLBACK_ID" --by Dana --reason "verified the restored build and data"`
   with the ID of the held rollback. A GitOps target with controller observation configured also needs a fresh signed controller report for that rollback.
   A request with no eligible rollback destination leaves the current deployment unchanged.

If a build is already failing and no eligible baseline exists, use the provider's authorized recovery procedure to restore compatible code
and data. Reconcile any pending reversal and confirm health before establishing a new baseline. Never edit the signed history or run old
migrations against an existing database to satisfy a gate.

### Deploy and recover a signed workspace

Start in the home checkout. Inspect `.loki/milestones/$ID.composite/composite.json` and verify it with
`loki verify ".loki/milestones/$ID.composite/composite.json"`. Check that both the statement verdict and
`workspace.goal_verdict` are VERIFIED. Set `COMPOSITE_SHA256` to the reviewed `composite_sha256` field.
On `deploy program`, this digest identifies the signed order and builds. On `deploy yes`, the digest identifies a target configuration.
Keep the goal record, the complete composite folder with its child receipts, the workspace configuration, checkouts and local branches.

To inspect that exact order first, run from the home checkout

```bash
loki deploy program "$ID" --plan --target web --environment preview --sha256 "$COMPOSITE_SHA256"
```

Add `--json` for the steps, what was checked, what still needs checking and any reason to stop.
Use `--require-workspace-digest` to require the pin on a workspace. This form reads local evidence and
configuration. It does not invoke deployment commands, take a lock, contact a provider or authorize a move.
If a local preview file matches an interrupted start, completion and health are still unconfirmed.
A different or unreadable file also stops the move. Inspect the recorded attempt before retrying.
Exit 0 means the local checks passed, 1 means held or incomplete and 2 means invalid usage.
Live service health, host state and production approval still need checking. A successful plan can coexist with
unfinished customer work. For example, the carrier can accept a cancellation just before its reply is lost.
Before retrying, compare pending messages with the carrier's records using the original operation ID.
Check for duplicates and missing confirmations. Replaying a message safely depends on the receiver recognizing
the same operation ID. Restoring an earlier build does not perform that reconciliation.

The separate `loki deploy plan`
command may run a configured provider command with credentials.

With authorization for these targets, deploy the preview and check each service before continuing. Substitute the actual operator's name.

```bash
loki deploy program "$ID" --target web --environment preview --by Dana --sha256 "$COMPOSITE_SHA256"
loki deploy program "$ID" --target web --environment staging --by Dana --sha256 "$COMPOSITE_SHA256"
```

The command checks the full order before moving anything and refuses mixed rehearsal and real providers. The CLI accepts a digest pin
on forward and reverse moves. `--require-workspace-digest` rejects an unpinned workspace. The Hub and targeted
`loki start --workspace ... --deploy` hand off the digest of the statement they checked. A hosted preview without a target rechecks the
statement, checkout and exact commit before each launch. It does not establish a completed target rollout.

The signed member list, configured checks, `after` dependencies, origins, unchanged services' HEADs, candidate branches and bases must still match.
A base can include the exact candidate if its tree is unchanged and the candidate is an ancestor. Staging and production each require
the preceding environment's complete signed order with the same healthy deployments still in place. Each production build also needs
its own verified receipt, current target approval and all applicable holds resolved. For a workspace that adds an interface and later removes the old one,
use the local rehearsal below. These checks use local refs and signed deployment records.
Confirm what is actually running at the provider before recovery.

After a failure Loki attempts to reverse only steps this attempt applied and still owns. If a held build is still present or might
still arrive, its dependencies stay in place. If the files were restored, earlier steps may also have been reversed even when the
restored build is unhealthy. Check every target and resolve the hold before retrying the same pinned command. To reverse a preview, use
`loki deploy program "$ID" --target web --environment preview --rollback --reason "candidate failed" --by Dana --sha256 "$COMPOSITE_SHA256"`.
The Hub and CLI record the signed program digest on every group move. Review that digest before retrying.
Reusing a goal ID or matching commits does not grant a new order control over an earlier deployment.
Outside a workspace, Loki also records a digest of the repository identities and checkout locations before starting.
Restore the original paths if a service moved, including when a clone shares its deployment history.
Before group rollback, Loki checks the service journals for the deployments recorded by the coordinator.
If any required record is missing, reconcile it before starting recovery.

For an interrupted local program preview outside a workspace, a new attempt can replace its own unfinished rehearsal step
after the previous worker has exited. It needs the signed preview digest, the same target and ordered steps, a complete record,
no intervening work and no data operation. The new attempt repeats the checks. Older unbound starts, other environments and
uncertain ownership require reconciliation.
Check the signed move history and each service after any interruption. A changed target, independent deployment of the same commit or
missing signed ownership can require recovery in individual repositories, in reverse order, using the baseline procedure above.
If a rollback restores files but leaves a service held, inspect that service with `loki deploy environments --json`.
Confirm its target and restored build, resolve the issue, then run
`loki deploy accept --target "$TARGET" --environment "$ENVIRONMENT" --expected-deploy "$ROLLBACK_ID" --by Dana --reason "verified the restored service"`
in that repository. Use the held rollback ID from the environment output. For a GitOps target with controller observation configured, first import a fresh signed controller report and include the full applied configuration commit in the reason.
Retry the pinned group rollback only after the service is recorded live and healthy. It continues with the remaining steps.
This retry check also applies to older signed programs, including expansions and retirements of one service.
After each program reversal Loki rechecks the earlier restored deployment IDs, configuration and recorded health. Even if each
reversal ran, the combined result can be incomplete when another operation replaced one of those services. Inspect the current
environment before retrying. Leave the independent deployment in place unless its owner approves a separate recovery.

**Upgrade impact.** An older workspace without a signed goal decision cannot authorize a new move. Historical operations without a
matching signed program digest cannot establish promotion or group rollback. Preserve the history and reconcile any active deployments
before starting a fresh verified workspace run. A new statement requires a new full preview, even when the program identifier stayed the same.
See [workspace controls](WORKSPACES.md) before using `--fresh`, which starts a new budget period.

### Set it up

Everything is in `.loki/policies.json`, under `production`. A target or an environment that is not listed is refused, also for `loki deploy --execute`.

```json
{
  "scope": { "team": "shop" },
  "production": {
    "targets": [
      {
        "name": "web",
        "environments": ["preview", "staging", "production"],
        "provider": "pipeline",
        "pipeline": { "workflow": "deploy.yml" },
        "url": { "preview": "https://preview.example.com", "staging": "https://staging.example.com", "production": "https://www.example.com" },
        "health_path": "/health",
        "database": { "provider": "postgres" },
        "read_only_checks": ["checks/orders.sh"],
        "errors": { "url": "https://monitor.example.com/api/errors", "field": "data.count", "window_s": 300, "max_new": 0 }
      }
    ],
    "approvers": [
      { "name": "Dana" },
      { "name": "Lee", "team": "shop", "classes": ["payments", "personal-data"] }
    ],
    "merge_without_review": ["docs", "tests"]
  }
}
```

`provider` names how a target is deployed; [the table below](#where-it-deploys-and-which-database) lists them all. `pipeline` starts and watches a workflow of your own. `cli` runs your host's own command line tool on this machine, the way
`loki deploy --execute` does ([below](#your-hosts-own-tool)). `rehearsal` writes files on this machine only, so you can try every step first. Every rehearsal says so in its record, and once a target has a real provider its rehearsals count for nothing.

```bash
loki deploy environments                                   # what is where
loki deploy plan preview --target web                      # what a deploy would change; it changes nothing
loki deploy to preview --target web --commit HEAD
loki deploy to staging --target web --commit HEAD
loki deploy holds                                          # what a named person must answer for
loki deploy approve payments --by Lee
loki deploy plan production --target web --commit HEAD     # review the target and its SHA-256
loki deploy yes --target web --environment production --commit HEAD --by Dana --sha256 "$TARGET_SHA256"
loki deploy to production --target web
loki deploy history
```

A build that was taken back needs a new yes to go to production again, and a yes said to a rehearsal does not count once the target has a real
provider. A database needs a yes to the target itself, said without `--commit`.

To take back a yes before the build moves, the same person runs `loki deploy yes --target web --environment production --commit SHA --by Dana --withdraw`.
Without `--commit` it takes back every yes of theirs for that target and environment. A move already being prepared stops at its next check before
it writes. A withdrawal changes nothing that is already running; use `loki deploy rollback` for that.

Set `TARGET_SHA256` to the digest of the target you reviewed. The CLI checks this optional argument against the current target before recording the
approval. `loki deploy plan production --target web --json` includes `plans[].target_sha256`. The approval and any answers to holds are signed by this
machine's key. They show who said it on this machine; they do not show that a second
person looked. An agent session is refused both commands. That holds for a session that keeps to its rules; a program that runs as you, outside a
container, could still use your key.

### Reconcile a payment batch

Choose two separately monitored hosted targets in one environment. Compare their signed
reports against the approved order list before declaring recovery. In preview and staging this
command can record a finding. In production it compares and records nothing. It never retries a payment.

First use `loki deploy expectations intake.json --json` on the original version 2 export.
Retain `expected_outcomes_sha256` with the approved change, before either service reports.
For each opaque order ID, the expected result is the SHA-256 of the UTF-8 JSON array
`[event_id,currency,amount_minor]` without spaces. Use an opaque 64-character lowercase
hexadecimal event ID, an uppercase three-letter currency and a positive integer amount.

```bash
loki deploy payments intake.json --sender orders --receiver charges \
  --environment staging --expected-outcomes-sha256 "$APPROVED_OUTCOMES" --plan --json
```

The plan names the report files and the boundary. Supply the independent signed reports.
Then use the boundary from the same plan.

```bash
loki deploy payments intake.json --sender orders --receiver charges \
  --environment staging --expected-outcomes-sha256 "$APPROVED_OUTCOMES" --sha256 "$BOUNDARY" --json
```

`intake_scope: supplied_digest` means this export matched the supplied digest.
Use a digest retained independently of the current file. Without one, `selected_file`
covers only the orders in that file. Neither label establishes that the original export
included every customer order.

Hosted payment reports use version 3. Both services use the same boundary and generation.
Use the signed report fields described above, with `loki-payments-v3` as the message domain.
The sender lists each order's `id`, `event_id`, `currency` and `amount_minor`.
For a settlement the receiver adds `"status":"settled"`. Sign each ordered tuple as
`[id,status_or_null,outcome_sha256]`. For an unsettled order provide exactly `id`
and `status` with `pending`, `failed` or `unknown`, and sign `[id,status,null]`.
Missing receiver orders stay unknown. Multiple results for one order count as a
duplicate. When the sender report matches the approved intake and the receiver report does not, the
answer names each order that is not settled once as approved, by the first 12 characters of its ID. A reused event ID, invalid signature, partial sender or stale observation
cannot establish a clear batch. Recovery also needs a new customer check on each
of the same two installations.

### Verify a follow-up from a payment incident

Submit a consented feedback report with `loki control signals feedback FILE.json`. Hub keeps a redacted example linked to the signed incident. Under Proposals, a reviewer with access to the repository reviews the example and its expected cost before accepting. Rejecting the proposal starts no work.

For a hosted preview or staging follow-up, select **Check outcome evidence** on the accepted proposal. Hub needs the signed queue-bound regression receipt, a current accepted deployment of its exact commit and a signed original payment cohort. The other payment target must still be on the installation recorded at intake. When the evidence is available, review the deployment and choose **Attach observation boundary**.

An older attachment can appear as dated history on the same proposal. When Hub offers a new boundary pinned to the exact signed deployment statement, review and attach it explicitly. Ask for fresh reports for the new boundary. This keeps the original proposal and approved work item.

The configured sender and receiver supply fresh signed payment reports for that boundary after attachment, using the private `journeys/reports/<boundary>.sender.json` and `journeys/reports/<boundary>.receiver.json` files in the repository's Loki record directory. Both use the original intake and expected outcomes. On the proposal, check the evidence again and choose **Record signed observation** to retain its generation. Hub reports the observed result and invalidates it when the reports expire, a newer result supersedes it, or an installation changes. These actions neither deploy nor start new work. If a legacy incident lacks a signed payment cohort, the customer outcome stays unconfirmed.

### Compare customer outcomes before promotion

For a staged CLI deployment with a separate promotion step, use `--canary` and set `LOKI_CANARY_COHORT` to JSON such as the following. The example allows at most 10 percent exposure and a failure rate increase of at most 0.2 percentage points. Replace the target, prior commit and trusted monitor.

```json
{"target":"vercel-production","url":"https://monitor.example/trial","prior":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","window_s":60,"min_orders":100,"max_exposure_bps":1000,"max_increase_bps":20}
```

Your infrastructure must route and cap the trial traffic. The CLI measures reported exposure after the window. It cannot enforce a traffic split. The HTTPS monitor receives a GET with `target`, `start`, `end`, `candidate` and `prior`. Return the target, the exact preview URL as `preview`, `production: true` and two records named `trial` and `control`. Each needs the exact start and end timestamps, commit, HTTP status as `http`, total `orders` and `failed` count. Both records must reach the minimum.

A healthy HTTP response alone is insufficient. The comparison must pass, the preview must still respond, supported build identity must verify and approval must still hold. On refusal, check actual traffic and restore routing separately.

### Follow a payment incident

For a public GitHub origin, map the repository to the responsible team in Hub tenancy and set the team in repository policy. Read `GET /v1/ship/incidents?repo=owner/name`. Authorized team members can post `repo` and incident `id` to `/v1/ship/incidents/ack` or `/v1/ship/incidents/escalate`. Escalation records a team action. It sends no external notification. Confirm the latest failure, settlement and both customer observations on the same staging installation before treating a payment incident as recovered.

For GitHub Enterprise Server, follow [Read an enterprise payment incident](#read-an-enterprise-payment-incident). A matching repository name on another host cannot stand in for this evidence.

To propose a follow-up with consent for a public GitHub origin, use `loki control signals feedback FILE.json`. Include `kind` set to `customer_feedback`, `consent` set to true, `report_id`, `repo`, `incident`, `release`, `text` and `example` (wrong_amount, missing_payment or duplicate_payment). Keep customer data out of the file. A reviewer must confirm the specific proposal before it enters the queue.

Use `loki control signals list` to identify the proposal, incident, release and current
card revision. Review the proposed regression and cost before accepting it.

```bash
loki control signals accept ID --repo OWNER/NAME
loki control signals accept ID --repo OWNER/NAME --yes --card CARD_DIGEST --seen EXAMPLE_DIGEST
```

Use both digests displayed during review. For rejection use
`loki control signals reject ID --card CARD_DIGEST`. For an eligible untouched task use
`loki control signals withdraw ID --card CARD_DIGEST`. If the card or example changes,
refresh and review it again. The first decision remains attached to the proposal.
Follow the linked run for failing and passing results and the original incident for
customer outcome evidence.

### Read an enterprise payment incident

This read-only path covers one explicitly enrolled repository in a GitHub Enterprise Server
organization. It requires an authenticated loopback Hub with tenancy enabled, a unique
local HTTPS checkout of that repository, and an independently operated GitHub App reader
on the same machine and OS account. It is unavailable on the shared Hub listener.
Use the exact lowercase HTTPS host and retain any nondefault port. A public repository
or another installation with the same repository name cannot answer the request.

The operator provisions one signed `loki.incident-enrollment/1` document in
`enrollment.json` using the existing deploy-record signing format. The document contains
`schema`, `scope`, `viewers`, `issued_at`, `expires_at` and `signature`. The times
are canonical UTC timestamps with milliseconds. The exact scope fields are
`enrollment_id`, `org`, `project`, `team`, `host`, `repo`, `app_id`,
`installation_id`, `account_id` and `repository_id`. Use `owner/name` for
`repo`, and the bare host with an optional nondefault port for `host`. The four
provider IDs are positive numbers. List exact Hub user IDs in `viewers`. Include
`owner` only to admit the local machine owner. The Hub also checks the current
sign-in, project and team. For a scoped viewer it requires current team membership
and read authority. Existing slug-only repository restrictions cannot establish
enterprise access.

The directory must be canonical, absolute, owned by this OS account, and mode
`0700`. Keep `enrollment.json` and the Ed25519 SPKI public key `operator.pem`
at mode `0600` in that directory. The independently supplied
`LOKI_INCIDENT_KEY_SHA256` pins the exact bytes of `operator.pem`.
`LOKI_INCIDENT_DIR` selects the directory for the local Hub and the deployment
process that constructs `Place`. Keep private signing keys and App credentials
outside this directory and out of Hub configuration.

An operator integration calls `listenForIncidentReads` in
`packages/github-app/src/service.ts` with the directory, key pin and already
authenticated App and installation readers. The listener is explicit and uses
`incident.sock` in that directory. The full socket path must fit within 103 bytes.
The caller manages shutdown and checks an existing socket before restarting.
`loki-ts/src/util/incident_connector.ts` carries only the pinned identity over
the local socket. Each read asks the App for fresh installation and repository
metadata and refuses cached, redirected, mismatched, suspended, archived or disabled
results. This listener does not start the webhook service or the workflow setup queue.
The standard GitHub App server entry point does not start this listener.

In Live, follow **Payment incidents for this deployment** to its History record.
In History, open the exact deployment to read its payment evidence. The
read-only API is `GET /v1/ship/incidents` with exactly one
URL-encoded `repo` parameter containing `host[:port]/owner/name`. The
deployment must carry the signed enrollment from the authorized deployment process.
The paired payment observer currently admits hosted preview and staging reports.
The payment finding and any recovery must match that enrollment and deployment,
including the target, environment and revision. Legacy records without the
binding stay in deployment history without qualifying for incident readback.

If access or signed evidence is held, ask the Hub owner to review the exact
checkout, current enrollment, team membership and App installation. A replaced
or expired enrollment stays held until the operator reviews it and reloads the
local readers. When a correction was reported, verify both fresh signed
observations on the original installation before treating the incident as
recovered. Enterprise incident readback offers no acknowledgment, escalation,
follow-up dispatch, or deployment authority. It does not establish a customer
qualification result.

### Your own pipeline

With `pipeline`, your workflow performs the deployment. Loki sends `environment`, `commit`,
`action` (`deploy` or `rollback`) and `loki_id`. Put the ID in the run name as a separate word.
Loki requires a unique matching run in the returned list and follows its numeric run ID.

```yaml
name: deploy
run-name: deploy ${{ inputs.commit }} ${{ inputs.loki_id }}
on:
  workflow_dispatch:
    inputs:
      environment: { required: true }
      commit: { required: true }
      action: { required: true }
      loki_id: { required: true }
      expected_commit: { required: false }
      expected_loki_id: { required: false }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: build
        run: ./build.sh
      - name: loki-deploy
        run: ./deploy.sh
```

**Name the writing step `loki-deploy`.** Give that name to every job or step that writes to
the target, including migrations and rollbacks. When a run does not succeed and its job
record shows each of them as skipped on the first attempt, Loki treats the failure as
final. A writing step without that name is not seen, and Loki cannot tell that it ran. Otherwise, or with no such name, Loki holds the result as possibly
written, keeps applied schema changes and asks you to check the run and what is serving.
`loki doctor --parts deploy/pipeline --test` says when a workflow in this checkout lacks the name.

**Automatic rollback requires a guarded workflow.** The last two inputs are only sent on
guarded rollbacks. Before setting `pipeline.guarded_rollback` to `true` on the target, implement
and test these steps in the workflow.

1. On each installation, store the active commit and `loki_id` with the deployed resource.
2. For a rollback, require both expected values. At the write, compare them with the active
   commit and installation ID in one atomic update. Fail without changing code or data if
   either differs. A check followed by an unconditional write leaves a race.
3. Verify the replacement runs the requested commit under the new `loki_id` before
   reporting success. A rollback has its own ID even if it starts immediately after deployment.

Loki relies on the workflow to enforce this contract. The configuration flag alone cannot
enforce it. Leave the flag out for existing four-input workflows and review rollback manually.
Adding the flag changes the reviewed target configuration. Reconfirm the target and establish
a new healthy baseline. If the result is uncertain, inspect the active installation and workflow
history before taking further action. Delivery holds the reversal and any follow-up revert.

#### Resume a signed pipeline deployment

For a pipeline target without a database, set `pipeline.repo`, `workflow` (a filename),
`ref` (a branch), `image` (for example `registry.example.com/shop/web:{commit}`)
and `image_signer` (the trusted builder's raw Ed25519 public key in lowercase hex).
Sign and import the image with `loki deploy image sign` and `loki deploy image import`
for this target before preview. Reapprove the changed target.

Declare two extra required string inputs, `loki_target` and `image_digest`. Use the exact
run name below, including the spaces.

```yaml
run-name: ${{ inputs.action }} ${{ inputs.loki_target }} ${{ inputs.environment }} ${{ inputs.commit }} ${{ inputs.image_digest }} ${{ inputs.loki_id }}
```

The workflow must deploy by digest, check the active installation before reporting
success, and enforce the expected installation for guarded rollback. A matching run
name identifies an invocation. It cannot independently establish what is installed.

After a lost reply, repeat the original deploy command with the same signed journal.
Loki checks authorization again and watches the original invocation without starting
another workflow. A missing or ambiguous match, changed target, different image, rerun
or a full page of 100 runs on that workflow and branch since the UTC dispatch day
requires reconciliation. A crash before sending can also leave a pending request
with no run. Inspect the workflow history and actual installation with the operator.
This recovery covers forward deployment only. Reconcile interrupted reversals
separately. Existing workflows without signed images retain the original behavior.

### Where it deploys and which database

The default deploy target is Kubernetes and the default database is Postgres, both of which run anywhere. Everything else is an adapter beside them, chosen by `provider` on the target and on its database. No price or plan is part of Loki.

| `provider` of a target | What it does |
|---|---|
| `kubernetes` | Updates a named container using a conditional patch and checks the rollout with `kubectl`. Set `kubernetes.namespace`, `deployment`, and `image` with `{commit}`. Optional fields are `container`, `context` and `rollout_s`. For multiple environments, include `{environment}` in the namespace, deployment or context. Store the kubeconfig with the deploy step. A first deployment requires an unmarked workload. If a marker already exists, reconcile the active deployment record. Loki compares the observed pod template with the API response before confirming the rollout.
| `gitops` | Writes Kubernetes configuration to the repository watched by Argo CD or Flux. Its `gitops` block requires `repo`, `path`, `image` with `{commit}`, and `port`. Optional settings include `branch`, `namespace`, `host`, `gateway`, and `replicas`. A target shared by several environments needs `{environment}` in its path, namespace, and any host. Review the held move with `loki deploy environments --json`, then use `loki deploy accept --target "$TARGET" --environment "$ENVIRONMENT" --expected-deploy "$MOVE_ID" --by Dana --reason "verified $CONFIGURATION_COMMIT"`. Use the full applied configuration commit in the reason. Targets with configured controller observation require a fresh signed controller report for the move. A rollback writes the earlier configuration and waits for acceptance of its own new move before reversing pending migrations. Each environment has a separate working copy. The deploy refuses to overwrite an unlabeled file, a link, or an ignored file. |
| `command` | Runs commands of your own, each a list of the program and its arguments, with no shell. Needs a `command` block with `deploy` and `rollback`, and optionally `plan`, `health`, `remove`, `serving`, `isolate` and `restore`; `{commit}`, `{environment}` and `{target}` are filled in. `health` runs after each deploy and each rollback, as often as `LOKI_DEPLOY_HEALTH_ATTEMPTS` allows; when it keeps failing, the build is held or taken back like any build that does not answer. No command of Loki calls `remove` yet. `serving` prints the full commit that is serving, and nothing else. It is asked after each deploy and rollback: any other answer holds a deploy, and leaves a rollback unconfirmed. Without it, which build serves is reported as not confirmed. `isolate` and `restore` run only when a named person asks with `loki deploy outcome`. |
| `local` | Runs the build on this machine. Needs a `local` block with `start` (the program and its arguments) and `port`, and holds one environment. The link works on this machine only. |
| `pipeline` | Starts a workflow of your own pipeline and watches it. |
| `cli` | Runs your host's own command line tool in this folder (below). |
| `package` | Writes a change package for your own change system and applies nothing (below). The target must name `approvers`. |
| `rehearsal` | Writes the simulated deployment locally. Configured checks and secret sources still run. `rehearsal/faults.json` in the repository record (`fail`, `slow_ms`, `forget`) makes it fail, wait and lose what it kept. |

**The change package.** A `package` deploy or rollback reads the repository and writes a folder of Loki's ship record for that
repository, at `<record>/packages/<target>/<environment>/<commit>/`. It holds `manifest.json` (the changed files, what needs a person's yes,
who releases it, and what was not done), the changed files under `files/`, and, when they could be read, `reach.json`, `region-proof.json` and
lists for the systems found. A file that looks like it holds a secret is left out and named in the manifest. After your change system has
released it, record that with `loki deploy accept --target T --environment E --expected-deploy ID --by NAME --reason "<change number, return codes>"`.

**A move with no recorded result**

A `pipeline` run that outlasts its watch, or a `command` or `cli` deploy whose Loki process stops, may or may not have run. Later deployments and rollbacks of that environment are refused until somebody confirms that move. The refusal names it:

```bash
loki deploy reconcile-data --target web --environment production --move ID
loki deploy reconcile-data --target web --environment production --move ID \
  --observed not-deployed --by Dana --reason "the run was cancelled before its deploy step"
```

The first command reads the original pipeline run, where there is one, and changes nothing. The second records the statement. A run that is still going cannot be closed. Nothing is run and the environment is not marked healthy.

A Postgres restore that stopped part way can leave the database missing or half dropped beside the copy it was making. A later read of that database fails with the statement that finishes the restore, for an administrator to run.

**What each provider can and cannot show**

Read this before choosing a `provider`. No provider reads the bytes that serve a request, so an address that answers does not show which build answered.

| `provider` | One signed image through every environment | What Loki reads back after a deploy | Undoes a failed deploy by itself |
|---|---|---|---|
| `kubernetes` | with `image_signer` | the admitted pod template, image reference and rollout | yes |
| `gitops` | with `image_signer` | the configuration commit in Git, not what the controller applied | no |
| `pipeline` | with `image_signer` | the workflow run and its jobs | only with `guarded_rollback: true` |
| `command` | no | the commit its `serving` command prints; without one, only whether a health command or the address answers | with a `serving` command, once a named person turns recovery on |
| `cli` | no | the signed build record at the target's address, when it serves one; else only whether the address answers | no |
| `package` | no | nothing: it applies nothing, so the move waits for a named person to record the release | no |
| `local` | no | the process it recorded, whether that process holds the port, and the health address | once a named person turns recovery on |
| `rehearsal` | no | its own simulated files | yes, in the simulation |

Where the last column says no, Loki records the environment as held or unconfirmed and a person decides whether to run `loki deploy rollback`. With a `database` of `postgres` or `neon`, a schema write whose outcome is unknown is held and never run again. A write with no recorded result can be closed by a named approver (see Schema changes).

**See what serves, and turn automatic recovery on.** `serving` asks the target and changes nothing there. For a production target with `numbers` or `availability` it also reads each once and keeps the reading. `recovery` is off until a named approver turns it on:

```bash
loki deploy serving --target web --environment staging
loki deploy recovery --target web --environment staging --on --by Dana
```

It is for a `local` target, or a `command` target with a `serving` command. Before a take-back the target must confirm the build it replaces. With a
database, the take-back also reverses the release's applied migrations, by down migration or snapshot restore, without asking again. So on a production
target with a database, the person must be an approver of the target and of `production-data`. Changing the target's settings ends the permission.

**One approval for a deployment with multiple database changes**

A deployment can require separate approvals for different policy rules. For each rule, Loki uses the approval once,
at the first live write. Testing a migration on a copy consumes no approval. Before each later migration and before
dispatching the release, Loki checks the original decision, its expiry, the target and the change window. An approval
for the environment or for a queued merge remains a separate requirement.

If authority changes, inspect the recorded deployment and database state. A known aborted write allows reversal of
the steps that already committed. When Loki cannot confirm a commit, it holds the deployment for reconciliation.
Restarting a deployment requires a fresh decision. No in-memory permission transfers to another attempt.
The machine and the original checkout both retain evidence of a spent deployment approval.
If one copy survives, that checkout will refuse to spend the approval again. When restoring
a machine and a checkout from backups, retire any outstanding approvals before resuming.
Loki cannot reconstruct a use missing from both copies.

**Review a GitOps change**

Open **Live** in the Hub or run `loki deploy history --target web` from the
original application checkout. Replace `web` with your target name.

| What you see | What to do |
|---|---|
| Push unconfirmed | Keep the move on hold. Compare the attempted commit with the configuration branch and the controller's history before requesting another move. |
| Configuration confirmed in Git | In Argo CD or Flux, check the applied configuration commit and the image serving traffic. Check the agreed customer result too. |
| Operator confirmation | Read the operator and time. The signed report records what the operator says they saw. Verify applied configuration and the serving image independently if you need current controller evidence. Customer measurements have their own signed evidence. |
| Controller observation | A fresh, matching signed report records the applied configuration and serving image at the observation time. Customer results still require their own evidence. |

For a held, confirmed change, review the exact move ID, target and environment
in Live. Include the full configuration commit in the acceptance reason.
**Accept this build** and **Take back** send the displayed move ID. From the
original checkout, find its full `ship-…` ID with
`loki deploy history --target web --json`. Pass the held move ID to acceptance
and the move currently recorded for the destination to rollback.

```bash
loki deploy accept --target web --environment staging --expected-deploy "$MOVE_ID" --by Dana --reason "Confirmed applied configuration $CONFIG_COMMIT and its serving image"
loki deploy rollback --target web --environment staging --expected-deploy "$MOVE_ID" --by Dana --reason "Restoring the previous reviewed build"
```

A healthy endpoint alone cannot tell you which image is serving. A changed
checkout or origin, including a different port, requires a new review. Older
moves without the original source evidence need a fresh recording of the same
build before acceptance.

If a Live decision returns without a confirmed outcome, the browser holds both
actions for that sign-in and move, including after a reload in the same tab.
Choose **Refresh original decision evidence** to read history again. A still-held
move does not resolve the previous decision. Keep the original move reference
and inspect its signed outcome before acting from another tab or the CLI. When
Web Crypto or session storage is unavailable, open the owner's local Hub in a
browser context that supports both, then review any outstanding decision.

Loki records each intended push against one move. It checks authority again
after preparing the files and before a retry on a new branch tip. The read and
push destinations must match. Git, the approval service and the database do
not share a transaction. A withdrawal cannot recall an update already sent.

#### Import a GitOps controller observation

For a GitOps target that uses signed controller observations, set all three
fields under `gitops`: `image_signer`, `controller_signer`, and `controller_id`.
Use distinct, nonzero Ed25519 public keys as 64 lowercase hex characters.
The controller key must also be separate from the Hub's current and retired signing keys
and the repository's trusted worker keys. Resolve any malformed `receipts.trusted_keys`
entries before importing a report.
Use a stable controller and cluster identifier of 1 to 96 characters, starting
with a letter or digit and containing only letters, digits, periods,
underscores, colons, or hyphens. Use a fixed lowercase
`registry/path:{commit}` image template and at least one replica. Omitted
`replicas` defaults to one. Reapprove the target after changing its setup.

Use the signed BuildKit metadata workflow with the GitOps target. Sign and import the exact image digest with
`loki deploy image sign` and `loki deploy image import` before moving the build.
Builder and deployment checkouts must agree on the source protocol, host, port and case-sensitive path. Credentials are excluded from that identity. Keep the original VERIFIED receipt, deployment record and signed image statement for rollback.
The GitOps adapter writes the image as `registry/path:commit@sha256:digest`. [Signed BuildKit metadata workflow](#signed-kubernetes-images)

From the original checkout, request and import evidence for the same current
move. Set `MOVE_ID` to the deployment or rollback ID shown in history.

```bash
loki deploy controller request --target web --environment staging --expected-deploy "$MOVE_ID" > controller-request.json
loki deploy controller import observation.json --target web --environment staging --expected-deploy "$MOVE_ID"
```

The request includes a digest of the expected checkout, target and environment,
move, configuration commit, image, workload and replica count. Your trusted
controller-side process must read the actual workload and sign an observation
with the configured controller key. Use the Loki signed-record envelope with
`schema` set to `loki.gitops.observation/1`. Its payload contains
`request_sha256`, `observed_at` (UTC with milliseconds),
`applied_configuration_commit`, `serving_image_digest`, `generation`,
`observed_generation`, `replicas`, `updated_replicas`, `ready_replicas`,
`available_replicas`, and `healthy`. Supply a regular JSON file of at most
8 KiB with exactly those fields and the envelope's `signature`. Keep both private keys in their own
signing processes. These CLI commands read and record local evidence.
They make no cluster request and do not accept or promote a move.

Import can succeed with `recorded: true` and `controller_verified: false`.
This retains a genuine conflicting observation, such as healthy replicas
serving a different image. A newer mismatch supersedes a positive report.
A matching observation must be dated at or after deployment and be less than
five minutes old. Its observed generation must equal the nonzero workload
generation, and all four replica counts must equal the configured replica count.
Use `loki deploy environments --json` to check `controller_verified` and
`controller_valid_until`. An unconfigured target can retain a human acceptance
in history. That record supplies no controller verification for Live or
promotion.

**GitOps recovery after a migration**

If a configuration push fails after a migration, the cluster may still be using the new schema.
Loki keeps the migration, reports the deployment as unknown and refuses acceptance or a different
build. Compare the Git branch, controller history, running replicas and database. After that
review, retry the same revision or request an authorized rollback. A retry without new
schema changes retains the first attempt's unresolved migration. Confirm the earlier revision
is serving traffic and verify the customer outcome before accepting that rollback. Acceptance
can reverse the migration. Check recent writes and backups first.

If acceptance was interrupted during reversal, preserve the original acceptance,
database and snapshot records. A missing reply leaves the transaction outcome
unknown. Keep the deployment held and suspend further changes while you review
the original journal and database.

A preview on the Hub shows the revision its local launcher reported. The link is
available only while the report is fresh and matches the Hub's latest recorded
revision. If the link is unconfirmed or points to an earlier revision, stop the
preview and reopen it for the current revision. Promotion has its own checks.

#### Reconcile an uncertain SQLite reversal

The SQLite snapshot review covers **one SQLite rehearsal migration** when a
direct rollback or an automatic reversal lost its reply. It requires a deployment that recorded
the database identity and pre-migration fingerprint, the original snapshot
and a matching database state. Older records without that proof and drain
operations stay held. The SQLite snapshot comparison requires the local SQLite
rehearsal provider. It provides no evidence about a controller.
The witness requires a regular local SQLite file in rollback journal mode.
It checks the file header in a separate process using the existing system
`head` at `/usr/bin/head` or `/bin/head`. Missing readers and unsupported
journals leave the observation unconfirmed. Keeping the header read outside
the SQLite process [preserves its file locks](https://www.sqlite.org/howtocorrupt.html).

Use the original checkout and local signing identity. The reviewer must
already be eligible for `production-data` in `production.approvers` and appear
in the target's approver list when it has one. The command grants no access.
The current policy and change window must permit the review.
`--by` records the reviewer's name under that local key. Inspect the records
from your own terminal, replacing `web` and `staging` with the original scope.

```bash
loki deploy environments --json
loki deploy history --target web --json
```

Choose the form that matches the signed record for the current held deployment.

**Automatic reversal.** The failed `deploy` record includes the migration and
its automatic reversal. Set `MOVE_ID` to that record's `id`. It must match
both the environment's current `deploy` and
`data.rolled_back.data.failed_migration_deploy`. The record must show
`data.rolled_back.data.write_unconfirmed: true` and identify the previous
accepted live deployment in `data.rolled_back.automatic_previous_deploy`.
Loki checks the original signed records from before and after the migration
and the restored application revision. Omit `--migration-deploy` and
`--acceptance` for this snapshot comparison.

```bash
loki deploy reconcile-data --target web --environment staging \
  --expected-deploy "$MOVE_ID" --automatic --by Dana \
  --reason "Reviewed the SQLite snapshot after automatic reversal lost its reply" --json
```

**Direct rollback.** Find the held `rollback` record in that environment.
Check the signed history before setting these two distinct IDs.

| Variable | Source |
|---|---|
| `MOVE_ID` | The rollback record's own `id`. It must equal the current environment's `deploy` value. |
| `MIGRATION_ID` | The original deployment's `id`. Both `data.rolled_back.data.failed_migration_deploy` and `data.rolled_back_deploy` on the rollback must point to it. |

If a link is missing, changed or ambiguous, keep the hold for manual
investigation. Omit `--acceptance` for this direct rollback.

```bash
loki deploy reconcile-data --target web --environment staging \
  --expected-deploy "$MOVE_ID" --migration-deploy "$MIGRATION_ID" --by Dana \
  --reason "Reviewed the original migration and SQLite snapshot after a lost reply" --json
```

Exit 0 returns `ok: true`, `end: "held"` and a signed review ID. It records
that the original database identity, data and catalog matched the saved
evidence at review time. The transaction's commit status remains unknown.
Loki performs no database write, merge, deployment or acceptance. If the
review reply is lost, reopen history and check the signed `migration_review`
record. For an automatic reversal, `data.automatic` must be `true` and
`data.expected_deploy` and `data.migration_deploy` must both equal `MOVE_ID`.
For a direct rollback, those fields must match `MOVE_ID` and `MIGRATION_ID`
respectively. Both forms require `data.acceptance` to be `null`.
Repeating this exact review with the same reviewer
and reason returns the original ID only if the evidence and authority still
match. Review application health and the current database separately. If
you decide to accept the restored application, use `loki deploy accept` with
the same target, environment and `--expected-deploy "$MOVE_ID"`, your name
and a reason. Changed evidence or reviewer authority keeps the hold in place.

Exit 1 means the review could not be confirmed. Exit 2 means the arguments
were invalid. Neither status permits retrying the reversal.

**Interrupted acceptance.** If acceptance stopped before its finish record,
run `loki deploy history --target web` in the original checkout. When history
can verify every signed migration result in the original order, it prints
an exact command for the authorized reviewer. The three distinct IDs pin
the held rollback, last completed migration step and original acceptance.

```bash
loki deploy reconcile-data --target web --environment staging \
  --expected-deploy "$MOVE_ID" --migration-deploy "$MIGRATION_ID" \
  --acceptance "$ACCEPTANCE_ID" --by Dana --reason "Reviewed the signed migration results"
```

This works for a GitOps rollback with pending migrations or a guarded
pending reversal when the original signed receipts and configured scope
match. If a guarded rehearsal deployment was itself the only migration
and the reversal ran during a separate acceptance, use the exact command
shown in history with `--automatic --acceptance "$ACCEPTANCE_ID"`. Use the
held deployment for `--expected-deploy` and omit `--migration-deploy`.
The command reads past adapter outcomes and records the hold under
the original acceptance ID. It runs no SQL, health probe or controller
call. `loki deploy history --target web --json` includes the
`migration_effect` rows and the held acceptance. Missing or conflicting
steps leave the result unconfirmed. Check the current database,
application and applicable controller separately before a fresh acceptance.

**A delayed reversal with a recorded failure.** The SQLite review uses the
third distinct ID via `--acceptance "$ACCEPTANCE_ID"`. The signed held
`accept` must link to the held rollback through `data.accepts`. The migration
must be the single ID in `data.data_back.tried` missing from
`data.data_back.ids`. This older evidence path requires the matching local
database preimage and provider support.

#### Signed Kubernetes images

To require a digest pin in every environment, including preview,
set `kubernetes.image_signer` on a Kubernetes target to the trusted builder's raw Ed25519
public key (64 lowercase hex digits, nonzero). Use an image such as
`registry.example.com:5000/team/web:{commit}` with a lowercase registry and repository path.
Keep environment placeholders in the deployment address. Targets without a signer retain
their existing image templates.

For an existing service, enroll a new target and separate Deployment. Review the new target,
obtain fresh approvals and establish a verified preview and staging baseline before switching
traffic. Keep the old Deployment available during the transition. Changing the target setup
invalidates prior approvals and image statements. A tag-only history cannot establish a signed
rollback digest. A rollback of a signed target is refused when the earlier build's image statement
or VERIFIED receipt is missing.

In trusted CI, build and push from the exact Git revision. Use Buildx `--metadata-file metadata.json`
with provenance enabled. Loki requires a regular JSON object file up to 4 MiB with unique
fields and these values:

- `image.name` is the single exact configured image tag with the full commit substituted.
- `containerimage.digest` and `containerimage.descriptor.digest` match exactly, with
  `sha256:` followed by 64 lowercase hex digits.
- `buildx.build.provenance.invocation.configSource.uri` identifies the checkout's network
  origin. Its sibling `digest.sha1` or `digest.sha256` holds the full Git commit for that
  repository's hash format. Local build contexts or other provenance layouts that omit
  these fields fail signing.

Protect the build job, metadata and receipt hash from untrusted code. Loki checks the metadata
fields locally. The builder vouches for the source and pushed digest. Keep the builder private
key in the signing job, separate from controller keys. Set `COMMIT` to the full Git ID and
`RECEIPT_SHA256` to the exact VERIFIED build receipt hash.

```bash
LOKI_RECEIPT_SIGNING_KEY_FILE=/secure/builder.key loki deploy image sign metadata.json \
  --target web --commit "$COMMIT" --sha256 "$RECEIPT_SHA256" > image.json
```

Transfer the signed statement to the controller. Run these commands in the matching checkout
with the original VERIFIED receipt available locally and the usual deployment approvals.

```bash
loki deploy image import image.json --target web --commit "$COMMIT"
loki deploy to preview --target web --commit "$COMMIT"
```

Import verifies the signature, origin, commit, tree, target configuration, tag and receipt.
The local deployment records store the statement under `images/` by target setup hash and
commit. Retain it with the receipt for promotion and rollback. A conflicting pin requires
reconciliation. Kubernetes receives the full `repository:commit@sha256:digest` reference.

**Kubernetes installation identity.** The deploy step needs to read, patch and watch the
named Deployment. Loki conditionally updates its container image and the Pod template annotations
`autonomi.dev/deployment-id` and `autonomi.dev/deployment-uid` together. Admission policies must
preserve both. A new ID rolls the template even when the image is unchanged. Loki checks the
Deployment UID, installation ID, image, observed generation and nonzero ready, updated and
available replica counts. Monitoring uses the deploy adapter to read ownership independently
of customer checks. A healthy URL cannot substitute for a matching installation.

If an older installation lacks these annotations, or the Deployment was recreated, stop automatic
delivery for that target. Inspect the active workload and its history. To enroll a replacement,
use a new target name and a separate Deployment, review the configuration, and establish a
verified baseline through preview and staging before switching traffic under your normal policy.
Keep the old deployment available until the replacement is verified. Never copy an installation
ID from the journal to make a replacement appear to be the original.

When the database block omits its provider, a rehearsal uses the local SQLite stand-in. Other targets default to `postgres`.
Postgres reads `POSTGRES_ADMIN_URL` during migrations. The adapter creates snapshots and copies with `CREATE DATABASE ... TEMPLATE`.
Each database has its own login. The application receives that login's `DATABASE_URL`. A connection to the source can prevent copying,
in which case the migration cannot start. The other database providers are `neon` (hosted) and `rehearsal` (local).
The adapter contracts are in `loki-ts/src/ship/providers.ts`, with registrations in `loki-ts/src/ship/adapters/index.ts`
and checks in `deployConformance` and `databaseConformance`.

`loki deploy plan` describes a proposed move and writes no deployment record. A configured plan command can start a process with deployment
credentials and have its own side effects. Review that command first. Agent sessions cannot run a plan.

`secrets_from` on a target reads the keys of its steps from a Kubernetes Secret that is already there: `{ "kubernetes_secret": "web-deploy", "namespace": "shop", "steps": ["deploy"] }`, with `context` when it is not the current one. The values are read when the step runs and are never written to a file, a record or an agent session. A value stored with `loki deploy secrets` wins over one of the same name. A value shorter than 4 characters cannot be hidden in the output, so the step stops and names the key.

Every part Loki uses outside itself can be seen, tested, removed and put back: on the Hub's page Settings, Connections, or with `loki doctor --parts`, then `loki doctor --parts <id> --test`, `--off` or `--on`. A provider that was removed is refused in one sentence, for a move, a rollback and `loki deploy --execute` alike, until it is put back.

### Your host's own tool

With `"provider": "cli"`, `loki deploy to staging --target web` runs the tool of your host (Vercel, Fly.io, Netlify or Cloudflare) in this folder, and
`loki deploy --execute --target web --destination staging` is the same move with that command's flags (`--env-file`, `--canary`, `--domain`,
`--health-url`). `loki start --deploy --target web` passes the name on. The checks of `loki deploy --execute` stay in front of it as well: a VERIFIED
receipt for exactly this commit in every environment, a clean folder, no unfilled placeholder. The folder has to be at the build you name. Only Vercel
documents a command for something that is not production, so with the other hosts use your pipeline.

Loki cannot tell a host's tool to go back to one named build. When a deploy has to be taken back, the build is held and you are told so; use the host's
own rollback, or check the earlier build out and deploy it again.

When no targets are listed, `loki deploy --execute` works as before: it asks for no yes and no approver.

### Secrets

A value is typed into a form on this machine, encrypted, and given only to the steps you name, in the environment of the one program that step starts.
Output of that program is masked before Loki prints or keeps it. Every agent session is refused the folder the values are in.

```bash
loki deploy secrets form --target web --environment production --name PIPELINE_TOKEN --step deploy --expires 1h --by Dana
loki deploy secrets list --target web --environment production
loki deploy secrets run --target web --environment preview -- npm test     # tests that need a service
```

A production secret must have an end, at most 24 hours away, and is never given to tests. `PIPELINE_TOKEN` starts your pipeline, `POSTGRES_ADMIN_URL` (step `migrations`) or, with the hosted provider, `NEON_API_KEY` manages
the database, `MONITOR_TOKEN` (step `checks`) reads your error count. Your own `gh` sign-in is not used.

The values are safe from a session that keeps to its rules and from the records. A program that runs as you, outside a container, could still read what
you can read.

### Schema changes

Write each change as SQL with its reversal: `name.up.sql` and `name.down.sql`, or one file with `-- migrate:up` and `-- migrate:down`. Before it touches
an environment's database, Loki takes a snapshot, runs the change, its reversal and the change again on a copy, and compares every table. It is refused
when the reversal does not bring back every table, column and row. In production it also waits for the named approver.

Loki rechecks the deployment reservation, current approvals, change window and applicable evidence before each live migration. A refusal before the first write keeps the previous installation and database in place. A confirmed transaction abort allows reversal of the confirmed applied prefix. If the commit response is uncertain, Loki holds the rollout and leaves that prefix in place. Review the signed history and compare the live database with the recorded snapshot before proceeding. Matching table and catalog reads describe the observed state. A remote provider can still complete work it already accepted.

Loki also records each schema write, forward or reversal, before it starts. If the process or machine stops during the write and no result is recorded, later deployments, rollbacks and acceptances of that environment are held, and the migration is not run again. The message names the command that previews the hold:

```bash
loki deploy reconcile-data --target web --environment staging --intent ID
loki deploy reconcile-data --target web --environment staging --intent ID \
  --preview-sha256 DIGEST --observed complete --by Dana --reason "compared with the snapshot"
```

The first command changes nothing: it shows the move, the direction, the migrations, the snapshot, and each table now beside the snapshot. The second records what a named approver saw: one of the target's `approvers`, and for production one named for `production-data`. An agent session cannot run either. `unchanged` and `complete` are accepted only when the current tables agree with that statement; if they cannot be read, or the application has written since, the hold stays. It also stays for `partial`, and when the tables look the same before and after the migration and accepting the statement would run SQL again. No SQL runs, the environment is not marked healthy, and the next deployment goes through every check.

On Postgres or Neon, a move that recorded its own result as unknown is closed the same way: give the move ID as `--intent`. If you repaired the database by
hand and neither recorded state can match, say `repaired-applied` (it holds the migration) or `repaired-removed` (it does not). It is refused when the
schema shows otherwise. Loki does not reverse that data afterwards.

```bash
loki deploy yes --target web --environment staging --by Dana
loki deploy database create --target web --environment staging --by Dana
```

Changes that are not SQL are refused, because Loki cannot prove them. The address of a production database leaves the store after 24 hours, as every
production secret does, so give your pipeline its own copy.

Loki records the request before calling the database provider and refuses a second create for the same target and environment.
If the call loses its reply or the process stops, the database may already exist and incur charges. Check `loki deploy history --target web --json`
for an unconfirmed request and compare it with the provider's records. Creation and deployment stay blocked. An operator must reconcile the
provider's state before recovery. There is no automatic retry or command to clear an unknown result.

#### Rehearse retiring a column after old jobs drain

For a disposable SQLite rehearsal, put this database block on a target with provider
`rehearsal` and only preview or staging environments. Review it before creating the
database. The target approval binds the old reader and complete partition list.
Changing an existing target requires a new approval and database identity review.

```json
{
  "database": {
    "provider": "rehearsal",
    "drain": {
      "schema": "v1",
      "partitions": ["east", "west"],
      "table": "orders",
      "column": "legacy"
    }
  }
}
```

Prepare representative local rows and two tables in the same database before
rehearsing the change. The queue owner must maintain these tables.

* `loki_queue_partitions(partition TEXT, generation INTEGER, schema_version TEXT, sealed INTEGER)`
  must have exactly one row per listed partition for the prior schema. Increment
  generation whenever work or ownership changes. Set sealed to 1 only after
  stopping producers of that schema.
* `loki_queue_jobs(partition TEXT, schema_version TEXT)` must retain all outstanding
  jobs through delays, retries and leases until acknowledged. Every prior-schema
  job blocks retirement. Missing inventory and unknown partitions also block it.
  By default all jobs must drain. To permit jobs whose readers have already
  been checked against the new schema, set `compatible_schemas` inside `drain`
  to an explicit list such as `["v2"]`. This list is part of the target approval.
  Unknown schemas stay on hold.

This opt-in accepts one forward statement, `ALTER TABLE orders DROP COLUMN legacy`
for this example, with a separate reversal that restores the original data and
catalog. Use the exact unquoted names in the approved target. Loki reads the old
column on populated rows and compares its values after reversal on the copy.
It rechecks the target, queue generation, inventory and database under the SQLite
write lock before the drop. The resulting data and catalog must match the copy
before the transaction can commit. New local retirements prevent updates,
inserts and deletions in the sealed partition inventory until reversal.
Explicitly compatible jobs can still progress. A rollback holds if the data
or catalog changed after retirement. Older signed retirements can still reverse
against their original catalog and fence. After reversal Loki reads the old
column again.

To rehearse on PostgreSQL instead of a SQLite file, add `"engine": "postgres"`
beside `drain` and store `POSTGRES_ADMIN_URL` for the `migrations` step. The
address must name `127.0.0.1`, `::1` or `localhost`; Loki cannot tell a forwarded
port from a local server, so do not point it at a tunnel. The database is named
`<target>-<environment>`, and Loki refuses a server that already has that database
or login. The two queue tables and the target table are ordinary tables in
`public` without row security or inheritance, the names in `drain` are lower case,
and `partition` and `schema_version` are text with whole numbers for `generation`
and `sealed`. The writer lock is an exclusive lock on every table of that database,
asked for without waiting: a producer or worker still inside a transaction holds
the retirement. PostgreSQL copies a database only while nobody is connected to it,
so stop the app first. `loki deploy database rebind` does not cover this engine.

This exercises the previous SQL projection only. It does not run the earlier
application or check external workers. Keep old producers stopped. Loki cannot
attest to an external queue, a hosted PostgreSQL or Neon, and refuses this option in production.

`bash tests/min/delivery.sh schema` runs this rehearsal on synthetic data, SQLite
and a private PostgreSQL, and prints what it measured. PostgreSQL does not start
as root; without `initdb`, `pg_ctl` and `postgres` that part is reported as skipped.
Targets without `database.drain` keep the ordinary migration checks.

#### Recover an existing database

A target change or an older database record stops reuse and duplicate creation. Where possible, restore the original reviewed configuration.
For external databases, an unbound record stays on hold. An operator must independently reconcile identity, schema, migrations and backups
using the provider's recovery procedure. This release has no external database rebind command.

The read-only commands `loki deploy environments --json` and `loki deploy history --target web --json` are safe to repeat. Check
`targets[].database_status` against the signed history. It describes a recorded binding and does not probe the database.

| Database status | Meaning and next step |
|---|---|
| `null` | No signed database request is recorded here. Check provider inventory before considering creation. |
| `unconfirmed` | A request has `data.end` set to `started` and no signed result. Do not retry creation or deployment. |
| `historical` | The recorded provider or digest does not match the current target. Review the original policy and backup. |
| `baseline_required` | A local rebind succeeded. Deploy the verified baseline only. If a check failed, inspect it and resolve the issue before retrying that baseline. |
| `bound` | The recorded binding matches the target. Deployment still needs its usual checks and approvals. |

For a local rehearsal, inspect the accepted deployment's `data.data.proof.catalog.after` in the signed history. The catalog digest covers the
SQLite schema objects, application ID and user version. A missing digest leaves the database on hold. Neither a fresh approval nor a new attempt
can reconstruct historical evidence. Keep the records and backups, reconcile the schema and data independently, and use a separate disposable
target for a new rehearsal if needed. Do not replay migrations on the existing database.

Only the local rehearsal provider paired with a rehearsal database supports the following recovery. Confirm the exact database ID in the signed
history, the full healthy baseline commit in `BASE`, and the current target digest in `TARGET_SHA256`. Repeat per affected environment.

```bash
loki deploy yes --target web --environment preview --sha256 "$TARGET_SHA256" --by Dana
loki deploy database rebind --target web --environment preview --id web-preview \
  --commit "$BASE" --sha256 "$TARGET_SHA256" --by Lee
loki deploy to preview --target web --commit "$BASE"
```

The rebind requires a fresh target approval and a local operator named for `production-data` under the current team policy. The signed deployment
of the baseline must be verified, healthy, accepted and contain a successful migration proof for that database ID. The rehearsal commit and
the database tables, schema and rows must still match. A missing file, a held baseline, changed recorded values or a missing witness blocks
recovery. Confirmation appends a signed database record. It creates no database, runs no migrations and grants no production approval.
Deploy that same baseline before any later candidate. A held baseline keeps the database on hold. A change in the catalog or recorded data
between confirmation and this deploy also blocks the operation.

### After a deploy

Loki asks the health address, runs the lines of the build's own [app proof](app-proof.md) and your read-only scripts against the live address, and reads your
error count before and after a watch window. The lines are the scripts `loki app-proof run` kept: only those that held before the deploy and only read are run,
and the record names each line that was left out and why. A build with no app proof is recorded as that. A script of yours
gets the address in `LOKI_LIVE_URL`; only reads pass through it, so a script that writes is refused and does not pass. A model then says accept, hold or
roll back from those findings, and may not accept when the app does not answer, a line or a script failed or errors passed your limit. With no model, a fixed rule
decides. A missing health probe, unreadable configured counter or counter reset holds the deployment even if a model recommends acceptance.
App proof observations are stored as `shown`, `partial`, `failed` or `unknown`. No script observed means unknown. A healthy endpoint alone cannot
prove an order or any other write worked.

#### Fields that watch a service

These fields of a `production.targets[]` entry are optional. A value that cannot be read is reported as unknown.

| Field | Contents | What Loki does with it |
|---|---|---|
| `numbers` | A list of `name`, `url`, `field` (dots go deeper), `direction` (`max` or `min`), `limit`, and optionally `kind` (`latency`, `integrity`, `cost` or `affected`), `window_s` and `unit` | Reads each address with GET after a deploy. With `window_s` it reads before and after that wait. |
| `availability` | `target` (above 0, at most 1) and optionally `window_s`, required when the target has no `errors` watch | Records the share of health samples that answered during the window. |
| `exposure` | `limit_percent` (above 0, below 100) and optionally `window_s`. Only for a `pipeline` target with a `production` environment | Puts a new build in front of that share first. Your workflow is run with `action` `limit` and an input `limit_percent`, so it must declare both. It also needs `LOKI_CANARY_COHORT` and an `https` production `url`; otherwise, and with a signed image pipeline, nothing is moved to production. |
| `service` | `owner`; `budget` (`amount`, `currency`, optionally `period`, `url`, `field`); `recovery` (`plan`, optionally `exercised_at`); `review_at` (a date) | The Hub lists what is missing and raises a card when the review date has come. |
| `traces` | One of `url`, or `file` (a path inside the repository) | Failing request traces of an incident window go into the incident record and the repair brief. |

##### Settings for a limited release

`LOKI_CANARY_COHORT` is the JSON shown under "Compare customer outcomes before promotion" below. For a target with `exposure`:

- `target` is the target's name and `url` is your HTTPS trial monitor.
- `prior` is the full commit live in production now, so change it for each release.
- `max_exposure_bps` is at most `limit_percent` times 100.
- The monitor returns the target's `url.production` as `preview`.

A production build recorded before the target's configuration changed (adding `exposure` or editing `limit_percent` changes it) cannot be returned to by Loki.
The plan and the deploy warn about this before a limited run. When a limited run stops part way, `loki deploy environments` and `loki deploy history`
say that a share of users may still be on the build and how to take it back. When its result was never recorded, check the share in your pipeline.

After a deploy whose health check passed, Loki also opens the live pages in a browser on this machine and reports accessibility findings,
compared with the build before. It reads the pages the journeys and the build's app proof name. It is a report only and holds nothing. Without a browser or
a live address it says that accessibility was not checked. A deploy or preview with no target gets the same report; where its address did not serve this commit's
build record, the reading says that the build answering is not confirmed and is filed under no commit.

#### Optional isolated preview writes

Use this only for trusted, operator-reviewed code. Leave `preview_writes` out by default. For a preview target, the following optional field
pins a self-contained JavaScript HTTP handler in the commit and the SHA-256 of each approved HTTP write check in the signed app proof.

```json
{
  "preview_writes": {
    "handler": "fixtures/orders.mjs",
    "sha256": "<64 lowercase hex characters for the handler>",
    "checks": ["<64 lowercase hex characters for one approved check>"]
  }
}
```

Review the actual code and hashes, then use the digest of the entire reviewed target to approve that fixture only.

```bash
loki deploy plan preview --target web --json
loki deploy yes --target web --environment preview --preview-writes --sha256 "$TARGET_SHA256" --by Dana
```

Each check uses `fetch` against `process.env.APP_URL`. Calls go to the handler's default export, a function from `Request` to `Response`, in the
same process. Each pass has a new disposable directory, no deployment credentials and no network permission. The check has to exercise every
declared fixed POST, PUT, PATCH or DELETE path successfully. It then has to fail when those writes receive HTTP 404 in a fresh run. Missing
network restrictions in Node, a changed hash, missing signed proof, an unobserved write or a failed control blocks promotion. The checks have
15 seconds each per pass and 60 seconds total. `preview_writes` evidence in the signed deployment statement stays separate from live app proof.

Node permissions reduce ambient access. They do not sandbox adversarial code. Never approve untrusted scripts or a handler supplied by a PR
without independent review. This check exercises a fixture on disposable data. It proves neither database integration nor the behavior of a live
service. This permission grants no database or production approval.

Review the held build in `loki deploy environments --json`. Set `MOVE_ID` to the exact `deploy` value for its target and environment. Accept and rollback require that ID. A changed ID requires a new review. Other checks, including controller evidence for GitOps, still apply after acceptance.

```bash
loki deploy accept --target web --environment staging --expected-deploy "$MOVE_ID" --by Dana --reason "the total is right, the script reads an old label"
```

The app is asked once more, and one that does not answer is not accepted. The deploy's own statement stays as it was; the acceptance is signed by itself and
names what it was held for. An agent session is refused it. A line on a page that sends its writes to another address is not covered by the read-only door.

`loki deploy --execute` with no targets runs the lines too. It has nothing to hold, so a line that fails is printed, kept in the deploy record, and ends the
command with exit 4; the deploy stays.

#### What a rollback can restore

Loki asks the provider to restore the previous healthy build. It then tries to reverse any migrations it applied, newest first.
If Loki cannot confirm which build is running, it can hold the migration step until a person checks and accepts the rollback.
A multi-service rollback can stop partway. Check the running build and the migration result for each service, even on a hold.

Pause writes and any affected workers before recovery. When the database has changed, Loki takes a copy before reversing a migration
and reports drops in row counts. A changed snapshot or rehearsal catalog can block reversal. If reversal fails, Loki rechecks the snapshot
and database before allowing a restore. Those checks do not lock out writers or prove that later business records survived.

Check queued jobs and any actions already sent to other systems separately. For example, restoring an earlier worker cannot recall a
shipment and may still send a queued instruction. Resolve conflicting jobs and verify the records, external actions and app before resuming.

Use `loki deploy rollback --target web --environment production --expected-deploy "$MOVE_ID" --by Dana --reason "slow"` only after reviewing the current state and recovery point.
Use `--classification policy` for a policy reversal or `--classification defect` to record a reported defect. The default is `unknown`. A rollback
still counts against merge eligibility regardless of classification. A failed or unfinished rollback counts as completed only if a later signed
acceptance confirms the earlier build.

`loki deploy incident --commit C --target web --link URL --by Dana` links an incident to a build. When the record includes an earlier healthy
build, Git ancestry connects each newly landed change to the deploy, target and subsequent events. Without a baseline, only the exact commit
can be linked. The record can also show a revert or later edit observed on that target. An incident link or overlapping edit alone establishes
neither the cause nor a successful repair. Rehearsals produce no production outcome.

### Merging without a reviewer

Loki requires 9 of the newest 10 settled changes of that kind by Loki here to have stood after review or checks, with none taken back.
It also requires 10 planted wrong versions of this repository's merged pull requests to have been judged and none to have passed
(`loki verify-pr --history planted`). A planted wrong version that passes takes the kind back.
`loki merge policy` shows each record. The first revert, rollback or linked incident takes the kind back, and so does `loki merge policy take-back docs --by Dana`.
`loki merge policy log` lists both. A change to data, to `.github/`, `.loki/`, an `.env` file or CODEOWNERS, and one that adds or moves a link, always needs a person.
A kind that only the policy file names, as before 13.22.0, needs a reviewer until a person allows it with the command.

**Upgrade and sender review**

1. Inspect active PRs and outstanding auto-merge requests first. Pause and confirm disarming as described under
   [delivery](#delivering-to-live) before changing a sender. An existing request can complete on the host independently of Loki.
2. Review the GitHub App authorized to produce the status. Use its positive numeric **App ID**. An installation ID, account ID, login,
   or the name of a check cannot establish that identity. Verify that only trusted code can publish as this App. A shared integration
   can also issue statuses on behalf of other workflows. The [GitHub rules documentation](https://docs.github.com/en/rest/repos/rules)
   describes `required_status_checks[].integration_id` and the
   [expected source restriction](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets).
3. With `APP_ID` set to the reviewed number, `loki merge policy rule --branch main --github-app-id "$APP_ID"` previews the ruleset.
   This prints JSON without changing GitHub. Preserve existing approvals, required checks, review and branch protections. Verify that
   every active `Loki merge policy` requirement returned for that branch names the same App ID, the branch must be up to date, a PR is
   required and the repository already permits auto-merge. A template without the ID cannot authorize unattended delivery.
4. After authorization, `loki merge policy allow docs tests --by Dana --github-app-id "$APP_ID"` signs that sender for each eligible
   category and this repository. Verify `github_app_id` in `loki merge policy --json`. An older permit or a newer allow without an ID,
   including a category approval from the Hub, retains policy eligibility but requires a person to merge. It never inherits the old ID.
   A change already waiting for a person stays there. Review and finish it individually under the host's rules.

The unattended path checks the signed permission against all matching rules before and after reporting success and before arming.
A draft, fork, changed head or base, unreadable rules, conflicting sources or a missing binding prevents arming. A previous positive
answer from another or unknown sender cannot be reused. `loki merge policy check` still reports local policy eligibility.
`check --post` explicitly writes a status and requires separate authorization. It does not arm a merge.

When approving a verified change in the Hub, review the destination branch and commit. A single approval, a
group approval or a chat reply applies to the receipt shown. If the change was verified again, review the new
result. The merge command checks the live target against the receipt's successful merge check. A cached branch,
a check for a different target or a receipt without that evidence cannot confirm the request. Run verification
again if the target moved. The original starting commit alone cannot show what was tested on the merged tree.

The delivery journal records both commits and the branch. If the target changes while a request is pending,
an active delivery pass that observes the change asks the host to cancel it. A host can merge immediately
or between checks. Keep branch rules that require up-to-date checks or a merge queue on the host.
A direct manual request for a PR outside Loki's run history remains a separate operator decision.

Loki checks the host's latest results before and after posting approval and requesting auto-merge.
A failed `loki/receipt` blocks automatic approval. Loki ignores its own merge policy status in this
decision. It also excludes the receipt from the list of CI failures that start repair work.

If verification becomes pending during approval, Loki withdraws any success it posted. If it
already requested auto-merge it also cancels that request. A later pass can retry only after
the host confirms cancellation and the change earns fresh approval. If the host already merged
the change while cancellation was in progress, delivery stops for review. Loki cannot undo a
completed merge by withdrawing a status. Require critical checks at the host to enforce them
between Loki's observations.

Before requesting automatic merge, Loki signs the repository, pull request, source and target branches,
reviewed commit, base commit, checks, App, goal, run, trace and destinations. It records confirmation separately before clearing
the pending action. If delivery restarts after confirmation, the worker can observe the completed merge
without sending a second request. A request alone cannot authorize deployment. If the host merged while
cancellation was in progress, review the recorded commit and use the revert action if necessary.

For automatic delivery, each move to preview, staging or production requires fresh evidence from the host.
The pull request must still identify the reviewed head, target branch and merge commit. Git must also show
the merge on the target's first-parent history. A matching file tree on another branch is insufficient.
If an older automatic request lacks the signed branch information, review it before starting a fresh delivery.
The named production approval is still required.

If a request or cancellation is unconfirmed, the records cannot be read, or the signed approval
does not match the change, open the repository in the Hub and select **About > Live > Delivery**.
The review explains the hold and identifies the affected pull request when known. You can also
run `loki deliver status` or inspect `hold` in its JSON output. Check the host and the deployment
history before retrying. Restore missing evidence from a trusted copy. Refreshing only reads
the state. It cannot approve a build or cancel a merge.

The hold applies to this repository. The Hub and CLI pause new production build approvals.
The Hub also pauses new repairs, including queued repairs, until the evidence is consistent again. Existing stop and rollback
actions remain available to authorized users. Refresh and review the staged commit again
before approving it. A clear review does not grant production permission.

GitHub enforces which App's status counts. Loki checks the expected source in the ruleset. It cannot prove the token's App identity
from a [commit status creator](https://docs.github.com/en/rest/commits/statuses) or verify live enforcement through a local rehearsal.
The stand-in models a single trusted App, invalidates checks and approvals on a new head and verifies both refs again at merge.

### Delivering to live

Delivery carries the pull requests Loki opened to production. It is off until a named person turns it on for the repository.

**Before enabling or upgrading delivery**, review the actual code host's pending auto-merges and `loki deliver status --json`.
The signed switch stores a configuration digest for every enabled destination. A changed, missing or unreadable target or an older switch
without those digests turns delivery off. The status names the targets to review. This alone does not cancel a pending merge at the host.
An authorized operator can run `loki deliver off --by Dana` to record an explicit stop and request disarming. Confirm the result at the
host. Restoring the exact old configuration can otherwise reactivate a still-valid signed switch. A pass while delivery is off can stop
individual changes. An activation does not reopen stopped changes. Review their recorded steps and reconcile each PR and rollout.
It also takes back the approval Loki posted on an unmerged commit, and reports each one the host has not taken back.

If the host loses a reply after a merge check, Loki can withdraw the success on that commit and cancel a pending
automatic merge. A delivery pass can retry an unconfirmed withdrawal even while delivery is off. Run `loki deliver step`
to retry locally if the Hub is stopped. The host can finish a merge before cancellation reaches it. If that happens during
withdrawal, check the actual merge commit and review the build before deploying it.

In the Hub, **Stop everything** and organisation stops block new work in scope. Check the stop in Settings under Runners.
A partial stop lists what the last request could not confirm. While the stop remains active, the Hub retries delivery
cancellation for affected repositories, including merges requested by a person. **Retry stop** checks the same stop again.
A retry cannot recreate a lifted stop. Hubs on the same store reserve each active cancellation for one worker.
While it runs, a second retry or lift of that stop returns HTTP 409. If the worker exits, allow up to two minutes
after its last renewal before retrying. Expiry leaves the stop in force. Upgrade all Hubs sharing a store together
so each one checks this reservation. A provider call already in progress can still finish. Check its recorded outcome
and any pending merges on the code host before lifting the stop. Lifting a stop does not turn delivery back on.

If delivery records cannot be read, treat cancellation as incomplete. The stop command still attempts to cancel known pending
merges. Check every relevant open pull request directly at the host and reconcile the saved records before restarting.
A successful policy revocation and confirmation of cancellation are separate decisions. Inspect `reach_complete` in the JSON
response to a revocation. A false value means the policy change alone does not confirm that each request was disarmed.

The status JSON lists each available target's `name`, `rehearsal` flag and `target_sha256` under `available_targets`. Review the matching
entry under `production.targets` before using its digest. An omitted list means the policy could not be read. An empty list means the
repository has no deployment destinations. Only a repository with an empty list can use `loki deliver on --merge-only --by Dana`.
This still permits eligible PRs to merge. Adding destinations later cannot extend that authorization.

**When an unattended move waits.** Before Loki merges or deploys by itself it asks again, and only ever adds a hold:

- The recorded spend passed your money limit.
- The owners that `CODEOWNERS` gives the changed paths are no longer the ones at the decision, or cannot be read. This is asked up to the
  merge and for production.
- For production, there is no known way back. The target cannot guard an automatic rollback (`kubernetes`, `rehearsal`, or `pipeline` with
  `guarded_rollback: true` can), the ship record cannot be read in full, an earlier data change or reversal is unfinished, or the build that
  runs there is not recorded as healthy under the current target settings. An environment with no earlier build is not held for that last reason.

A named yes for a production deploy takes on the owners and the way back. It does not lift the spend hold.

1. Confirm journeys. A journey is one thing a person does with your app, with a check for it: an entry in
   `.loki/journeys.json` and its check in `.loki/journeys/<id>.mjs`. You write both, and `loki journeys confirm <id> --by Dana` confirms one. A journey counts once its check was seen to fail with the feature taken away. With no
   journey that counts, a person merges every change.

   Review the words, expected result, examples of incorrect behavior, kind, routes and check file before confirming.
   In the Hub, open the repository's **About** tab and expand **Safety checks**. Administrators can review
   covered files, inputs and exact responses under **Customer examples**. Use synthetic data only. The Hub
   withholds those examples from other roles. Confirmation and removal
   require the review value from the current journey. If the definition, script, checkout or last decision changed,
   refresh the page and review again. Clients calling these Hub endpoints must send the journey's `review` field
   from `GET /v1/ship/journeys?repo=owner/name` with `repo` and `id`. The terminal supports the same safeguard
   with `--review HASH` from `loki journeys list --json`. In the terminal, confirming an integer range requires that hash. Other journeys can still use the current definition.
   A change to this definition needs fresh confirmation. Older confirmations that covered only part of the definition
   no longer count. Confirming again also starts a new history of checks. An earlier success or removal test cannot
   satisfy the new confirmation. Run `loki journeys check --at HEAD` to exercise the current checkout and show that
   the check fails when its feature is removed. Each commit needs its own comparison. A caller-supplied `--url`
   is for diagnosis only. Its result cannot authorize a merge or replace a recorded live observation.

   **Automatic merge for code requires a signed customer example set.** A check at one input can pass even when a
   nearby input produces a wrong answer. Add `coverage` to an HTTP journey before confirming it. Keep its existing
   check file. For example, a shop with 12 units and 6 reservations should offer 6 units. With 7 reservations it
   should offer 5. A defect that ignores every reservation beyond the sixth passes the first example.

   ```json
   {
     "id": "pickup",
     "words": "A shopper sees unreserved stock",
     "expected": "Each additional reservation reduces available stock",
     "wrong": ["The available count stops changing after six reservations"],
     "kind": "http",
     "routes": ["GET /pickup"],
     "check": ".loki/journeys/pickup.mjs",
     "coverage": {
       "files": ["stock.ts"],
       "path": "/pickup?total=12",
       "input": "reserved",
       "limit": 6,
       "range": {
         "kind": "linear", "min": 0, "max": 12,
         "multiplier": -1, "offset": 12,
         "prefix": "{\"available\":", "suffix": "}"
       },
       "cases": [
         {"value": 6, "status": 200, "body": "{\"available\":6}"},
         {"value": 7, "status": 200, "body": "{\"available\":5}"}
       ]
     }
   }
   ```

   **Check every quantity.** The optional `range` above checks all 13 reservation counts from 0 through 12.
   Even if a shop answers 6 and 7 correctly, Loki will hold a change that returns the wrong stock for 8.
   Open **About** and expand **Safety checks** in the Hub or run `loki journeys list` to see every expected response and the 26 local
   reads before confirming. Use `loki journeys confirm pickup --by NAME --review HASH` with the displayed hash.
   Changing the bounds, rule, examples or check requires a fresh review and new evidence.

   A range covers up to 32 consecutive safe integers, inclusive. It must contain every example, including
   `limit` and `limit + 1`. The first two examples still define the boundary. Choose one of two rules.

   - `linear` uses the same HTTP status on every value. Loki multiplies the input by `multiplier`, adds
     `offset` and places the decimal integer between the literal `prefix` and `suffix`. Both strings are
     required and may be empty. All intermediate results must be safe integers.
   - `{"kind":"threshold","min":0,"max":12}` uses the first example's exact status and body through
     `limit` and the second example's status and body above it. Use it for rules such as a fixed quota.

   Every example must agree with the rule. Omit `range` to check only the listed examples. Loki sends no
   guessed inputs. Both passes share one ten-second deadline for each journey.

   Put that entry in the `journeys` array of `{"v":1,"journeys":[]}`. The owner chooses the expected responses
   independently of the implementation. The existing script must still pass on the commit and fail when its route is
   removed. Loki sends each read-only GET example twice to the same detached local checkout, moving the last
   example to the front on the second pass. This catches a service that answers by request number instead of
   using the input. Both reads must match the expected status and exact UTF-8 response bytes. Loki follows no
   redirects. The signed record includes response hashes for both passes. Rerun older single-pass checks before
   automatic merge. Unchanged examples keep their owner confirmation. Caller-supplied URLs cannot create this
   evidence. Loki does not send these extra requests to a hosted customer deployment. For a hosted journey
   with customer examples, [configure signed observations](#signed-observations-for-hosted-journeys) from
   your existing monitor. A passing script alone leaves those outcomes unverified.

   For automatic delivery to a local rehearsal, Loki repeats the approved examples on preview before moving to
   staging and on staging before moving to the production rehearsal. Configure a loopback HTTP URL for each
   environment. A URL such as `http://127.0.0.1:3000/store/staging` keeps its path prefix. A wrong answer,
   missing response, redirect or change of deployment stops promotion. The signed journal records the source
   deployment, confirmation and observed status and body hashes. A named production approval is still required.

   A different status or body on a repeated read blocks promotion. During the rehearsal watch only a consistent
   wrong answer can count toward rollback. A partial or inconsistent result is inconclusive.
   A qualifying earlier pass must be signed for the preceding deployment, destination, setup and confirmed journey.
   This also applies to script-only rehearsal checks. Installing the same commit again requires a fresh observation.
   Loki signs cached results separately for monitoring and for admission before deployment. An edited or unsigned
   cache triggers a fresh check. Failures measured under the old single-pass rule cannot count toward a new reversal.
   A manual `loki journeys check --at live --target web` cannot create rollback history on any target.
   A diagnostic `--url` runs the script alone and receives no extra customer examples.
   For a hosted preview payment incident, run `loki journeys check --at live --target NAME --environment preview`
   for each of the two configured targets after the signed settlement reports arrive. Then recheck the same
   payment boundary with `loki deploy payments`. Both signed journey observations must cover the current preview
   installations and be at least as recent as the later settlement report. A preview observation supplies evidence
   for its own incident. Staging and production require evidence from their own installations.

   - Map each changed runtime file by its exact repository path. Use up to 100 files per set. A moved file needs a
     new owner decision. Documentation and test files keep the existing journey rules.
   - Name one GET route and vary one input. Without a range, choose 2 to 12 examples. For an integer limit, the first two must be
     the limit and the next integer. For distinct text choices such as `standard` and `priority`, omit `limit`.
     Inputs must be unique. The first two answers must differ, with at least one success. An expected refusal can
     use 400, 403, 409 or 422. Each response body must be nonempty and at most 4 KiB.
   - Review the file list, route, input, expected statuses and bodies before confirming. A changed or renewed
     confirmation needs new observations. Incomplete or altered signed evidence cannot authorize a merge.
     Loki records the approved examples with the automatic merge request. Automatic rollback requires a
     currently enabled target. Operators can still request a manual rollback under the normal recovery rules.
     Existing script-only journeys remain useful for diagnosis and monitoring. When a runtime change lacks
     matching examples, a reviewer can still merge through the host's normal rules.

   The check covers only the specified route, input and approved values. Other inputs and combinations need their own checks.
   They do not establish rollback safety for data or external side effects. The existing live journey checks and
   separate production approval rules still apply.

   Every automatic merge request, including one for documentation or tests, binds the reviewed base and head,
   the verified receipts covering the change, the trusted status app and the selected targets. Retain the original run
   records through promotion. Loki uses the approved run and receipt digest even if another run verifies the same
   files during the merge. A replacement receipt cannot inherit the approval. If an older request
   lacks this binding, review the change and its deployment before continuing.

2. Only after authorization, use `loki deliver on --by Dana --target web --sha256 "$TARGET_SHA256"` to enable that reviewed configuration.
   Repeat the target and digest pair for each selected destination. Without a digest the CLI uses the configuration it reads now.
   Omitting targets selects all current destinations. Set `--until` and `--limit-usd` to limit duration and cost. A fresh activation starts
   a new spending period. The CLI checks the delivery switch again after preparing a move and before starting it. Stopping delivery does
   not cancel an external provider call that has already begun. The local rehearsal adapter checks the original signed switch
   again just before writing. Stopping and then restarting delivery cannot reactivate an earlier reservation.
3. Loki then answers review comments and failed checks, keeps the branch up to date, checks the change and its journeys, puts the answer on the
   commit, and arms your host's own merge where the kind has earned it. After the merge it deploys to preview and staging, asks for your yes,
   deploys to production and watches. Production approval must come from a person named in `production.approvers`.

   **Optional automatic local rehearsal.** A named approver can enable this only when delivery is already
   active for one local target. The setting cannot start delivery, request a merge or grant live deployment rights.
   Existing code host rules still apply. Use an isolated local code host for testing. Keep named approvals
   if your policy requires a model. Automatic rehearsal requires the model judge to be off.

   In the Hub, an administrator who can start work and is a named approver opens the repository's Delivery
   section, selects **Review automatic rehearsal**, checks the repository, target and fingerprint, then selects
   **Enable automatic rehearsal**. To withdraw just this permission, select **Disable automatic rehearsal**.
   Spending, expiry and ordinary delivery settings stay in place. A fresh delivery switch requires a new decision.

   In the terminal, inspect the current setting and compare its target fingerprint with the reviewed policy.
   Set `REVIEW` to the returned review hash. The hash identifies the repository, operator, existing delivery
   switch, target, approver settings and prior decision. It is different from the target fingerprint.

   ```bash
   loki deliver rehearsal --by Dana
   loki deliver rehearsal --by Dana --on --review "$REVIEW"
   ```

   To withdraw, read the setting again and use `--off` with the new review hash. A stale or reused hash
   cannot reverse a later decision. Withdrawing before the local write keeps the previous installation.

   Use a plain `rehearsal` provider with `/health` and distinct preview, staging and production addresses under
   `http://127.0.0.1:PORT/path`. External integrations, database steps and program rollouts are excluded.
   Only later automatic merge requests with matching signed confirmation, verified build and approved customer
   examples qualify. The worker checks every example on the same staging installation again. A new installation
   of the same commit, a changed switch or an earlier production attempt requires review. If the staged build
   also contains another change waiting for approval, review the whole batch together.

   The Hub shows an eligible build as pending. The signed deployment statement records `rehearsal_policy` with
   the operator, switch, rehearsal decision, merge request, confirmation, staging deployment and observations. It creates no build
   approval and grants no live deployment rights. Run `loki deliver off --by Dana` to stop delivery.

   A failing confirmed journey on the live app can block further changes. Automatic rollback requires the same journey to
   return a wrong answer in two checks 10 to 20 minutes apart on the same deployment. If customer examples
   apply, the wrong inputs and observed responses must match across both checks. An inconclusive result breaks
   the pair. A dropped connection cannot establish fault. A longer cache setting still requires another check
   after ten minutes when a journey fails. A first observation from an older release needs a fresh check.

   The previous live build must be the first parent of this change. The signed history must show a passing
   check there and no pass on this build or one containing it. Loki checks the installation again before
   rollback. Reinstalling the same commit creates a different deployment.

   If a worker restarts during deployment, Loki checks the signed start and acceptance records for that attempt.
   The same installation must still be healthy on the same target, configuration, environment and commit.
   A later build or a separate deployment of the same commit cannot confirm the interrupted action.
   If evidence is incomplete or the interrupted request predates attempt tracking, check the target and
   deployment history before proceeding. Loki leaves the result unresolved and does not repeat the action.

   It can watch an installed build even when the next customer check fails. During a partial rollout,
   a failing check holds further promotions. A target still waiting for production approval keeps its
   existing production build and its staged candidate. A target configured only for staging is monitored
   there. If a later target rejects the build, review that target before retrying. Loki continues checking
   the installations that succeeded.
4. When Loki attributes a failure to the change, it tries to roll back the affected deployments, propose a
   revert pull request and revoke the category's permission. It checks the restored deployments against the
   same confirmed journeys before reporting recovery and pausing delivery. A healthy server can still give
   a wrong result. If a journey fails or recovery cannot be confirmed, review the stopped change in the Hub
   or run `loki deliver status`. Check the restored versions and any customer effects before resuming.
   A partial rollback or interrupted operation can leave work outstanding.

   With automatic repairs enabled, the Hub can resume an interrupted handoff after a verified rollback.
   It matches the signed pause to the change, run and deployment. If the worker finished but the reply
   was lost, only the Hub that requested the step can recover that reply from its dispatch history.
   A manual stop supersedes the pending repair. Enabling repairs later does not start an old repair.

   When the signed observations still match the build and confirmed checks, the repair brief includes the
   failing build, target, environment and journey IDs from the first observation. For confirmed examples
   that name source files, Loki can also identify declarations present on the restored build and missing
   from those files on the failed build. These names help locate a regression. The fix still needs
   independent checks. The comparison excludes source text, response bodies and monitoring addresses. The Hub checks the requester, repository, delivery record and original run
   again before assigning a queued repair, including on retry. Automatic repairs also need the current
   repair permission and the original recovery decision. Unsettled delivery evidence temporarily delays
   assignment. Changed permissions or missing evidence put the item on hold for review. A repair queued by
   an older Hub without these details stays on hold. Review it in the queue before starting new work.

   Check the original change in the Hub to see whether the repair is queued, assigned, held, cancelled,
   failed or finished. A finished worker does not mean the fix shipped. Inspect the new change for its own
   proof, merge and deployment history. A repair never turns delivery back on or restores a revoked grant.

Until the kind earns permission and has a [matching sender](#merging-without-a-reviewer), a person handles the merge. GitHub performs any
armed merge under the repository's own branch rules. Production still requires a named approval for the target and build.

`loki deliver status` shows each change. A running Hub on this machine periodically advances delivery. Without a Hub,
an authorized operator can run `loki deliver step` for one pass.

#### Signed observations for hosted journeys

Use this when an enterprise monitor already observes the approved customer examples and can identify
the exact deployment that answered. Loki reads a local report. The monitor keeps its Ed25519 private key.
The checkout, application and delivery worker need only the public key. A signature identifies the signer.
Review the monitor's independence and how it attributes each response to a deployment separately.

**Set up the target.** Add this field to the relevant `production.targets[]` entry in
`.loki/policies.json`. Replace the placeholder with the monitor's raw 32-byte public key encoded
as 64 lowercase hex characters. All four fields are required. Use an integer from 30 to 300 for
`max_age_s`. Start with manual rollback review.

```json
{
  "journey_monitor": {
    "version": 1,
    "public_key": "<monitor public key>",
    "max_age_s": 120,
    "auto_rollback": false
  }
}
```

The target must include staging or production. The `local` and `rehearsal` providers are ineligible.
Adding the monitor, rotating its key or changing either setting changes the target digest. Follow
[target recovery](#recover-after-an-upgrade-or-target-change) and review the delivery authorization
again. Set up a healthy baseline under the new configuration before relying on automatic rollback.

**Get the request.** As an operator outside an agent session, substitute one configured target name
and environment (`preview`, `staging` or `production`). Listing the request reads local state.

```sh
loki journeys list --at live --target NAME --environment ENV --json
```

Require `ok: true` and use the returned `request` object. Loki needs a healthy current deployment
with a known address, trusted history and confirmed customer examples. Check `repo`, `target`,
`environment`, `setup`, `deploy` and `commit` against the monitor's own records. A new deployment,
even of identical code, or a changed confirmation needs a new request. Copy `boundary_sha256`
from that request. It binds those identities, the installation time and the ordered confirmations.
If the request includes `provider_id`, use it to identify the active installation at the provider.
An immediate rollback can have a separate provider ID under the original journal entry.

**Build the report.** For every item in `request.checks`, use its `path`, `input` and ordered
`values` to match the monitor's collected observations. Values are strings. They already include
the second pass with the last input moved to the front. Keep both observations of each value,
even if they disagree. Never duplicate a single observation or substitute the expected answer.
The limit is 1,024 readings across all checks.

This template shows a single two-value journey. Replace the sample identifiers, times, counters,
statuses and placeholders with actual measurements. Each row contains the journey ID, input value,
HTTP status (200 through 299 or 400 through 599) and the lowercase SHA-256 hex digest of the exact
response body bytes. Keep the response bodies inside the monitor.

```json
{
  "schema": "loki.journey-report/1",
  "boundary_sha256": "<request boundary>",
  "generation": 1,
  "observed_at": "2026-01-01T00:01:00.000Z",
  "complete": true,
  "readings": [
    ["shipping", "standard", 200, "<first standard digest>"],
    ["shipping", "priority", 200, "<first priority digest>"],
    ["shipping", "priority", 200, "<second priority digest>"],
    ["shipping", "standard", 200, "<second standard digest>"]
  ],
  "signature": "<128 lowercase hex characters>"
}
```

Sign the UTF-8 bytes of `JSON.stringify([schema, boundary_sha256, generation, observed_at, true, readings])`
with Ed25519. Use compact JSON with no trailing newline. This Node.js function runs inside the
monitor. Pass its existing private key, the verified request and one complete sample containing
`boundary_sha256`, `generation`, `observed_at` and `rows`. Each row has `id`, `value`, `status` and a
`body` Buffer. The function returns the JSON file contents.

```js
import { createHash, sign } from "node:crypto";

function journeyReport(request, sample, privateKey) {
  const { schema, boundary_sha256 } = request;
  const { generation, observed_at, rows } = sample;
  const order = request.checks.flatMap(c => c.values.map(value => [c.id, value]));
  if (schema !== "loki.journey-report/1" || sample.boundary_sha256 !== boundary_sha256 ||
      rows.length !== order.length) throw new Error("Wrong deployment or incomplete sample");
  const readings = rows.map(({ id, value, status, body }, i) => {
    if (id !== order[i][0] || value !== order[i][1] || !Buffer.isBuffer(body) ||
        !Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400))
      throw new Error("Unexpected reading");
    return [id, value, status, createHash("sha256").update(body).digest("hex")];
  });
  const message = JSON.stringify([schema, boundary_sha256, generation, observed_at, true, readings]);
  const signature = sign(null, Buffer.from(message, "utf8"), privateKey).toString("hex");
  return JSON.stringify({ schema, boundary_sha256, generation, observed_at, complete: true, readings, signature });
}
```

Use the actual observation time in UTC with milliseconds. It must be at or after `request.not_before`,
never in the future and strictly younger than `request.max_age_s` when checked. Start with a positive
safe integer generation. Advance both generation and observation time for each new sample at this
boundary. Rereading the same report cannot refresh it or create a second observation.

**Deliver the file.** Have the local operator's trusted integration atomically replace `request.file`
relative to the delivery account's home directory. Use the path from the local request only. Keep the
file private (0600), at most 256 KiB, in owner-controlled directories (0700). Use a regular file
without links, UTF-8 JSON, exactly the fields shown and no duplicate keys. Leave the report stable
through the check. Loki can reject a report that changes or expires during verification.

**Interpret the result.**

- For direct and automatic promotions to a target with a configured monitor,
  each deployed predecessor needs its own passing report before promotion. Preview and staging can
  require a later retry while a fresh report becomes available. Production approval still applies.
- During the live watch, the ordinary journey script must also pass. Missing, expired or inconsistent
  evidence cannot establish a customer regression. A manual journey check cannot establish a rollback baseline.
- Automatic reversal requires a provider that can guard the write against a changed installation.
  Kubernetes and [guarded pipelines](#your-own-pipeline) support this check. Other external providers
  require manual rollback. It also requires explicit `auto_rollback: true` on every monitored delivery target,
  a passing observation by delivery on the preceding deployment under this setup and two matching
  fresh failures 10 to 20 minutes apart. The two passes inside one report count as one observation.
  The [other attribution rules](#delivering-to-live) still apply.
- A restored build has its own deployment identity. If its report is unavailable when Loki checks
  recovery, independently verify the restored version and customer outcomes before resuming delivery.

---

## Reference

| Env var | Where | Meaning |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | receiver | HMAC-SHA256 webhook secret. Required. |
| `LOKI_API_TOKEN` | receiver | Bearer token for `POST /jobs` and `GET /jobs/<id>`; unset, both answer 503. On Kubernetes a `/jobs` build fails in the receiver ([Path 3](#path-3-the-api-endpoint)). |
| `ANTHROPIC_API_KEY` | worker | Provider credential. Worker only. |
| `GITHUB_TOKEN` | worker | Used by builds for push / PR creation. |
| `LOKI_CONTROL_URL` | receiver, worker | The Hub whose queue is used. |
| `LOKI_CONTROL_TOKEN` | receiver, worker | The Hub's token (an intake-role token on the receiver). |
| `LOKI_QUEUE_POLL_SEC` | worker | Seconds between looks at an empty queue. Default 5. |

| Receiver route | Purpose |
|---|---|
| `GET /health` | Liveness and readiness. Does not touch the queue. |
| `GET /status` | Port, dry-run state, whether a secret is configured. |
| `POST /webhook` | The GitHub webhook endpoint. |

Source: `autonomy/trigger-server.py`, `loki-ts/src/commands/queue.ts`,
`deploy/helm/autonomi/values.yaml`.
