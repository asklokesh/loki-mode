# Deploying Loki Mode as a build service

You deployed it. Now what starts a build?

That is the question this document answers, because it is the one a fresh
deployment does not answer for you. The pods are running, `/health` returns
200, and nothing is happening. Three things can start a build, and you have to
set up at least one of them deliberately.

- [The shape of a deployment](#the-shape-of-a-deployment)
- [Path 1: a GitHub webhook](#path-1-a-github-webhook)
- [Path 2: manual enqueue](#path-2-manual-enqueue)
- [Path 3: the API endpoint](#path-3-the-api-endpoint)
- [Triggers that do not exist yet](#triggers-that-do-not-exist-yet)
- [Kubernetes (Helm)](#kubernetes-helm)
- [Single node (Docker Compose)](#single-node-docker-compose)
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
# that lists the repositories (LOKI_TENANCY=1 on the Hub; docs/authentication.md)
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
| `200 skipped (action=...)` | Delivered fine, but not an action that fires. |

Then watch the workers:

```bash
kubectl logs -l app.kubernetes.io/component=worker -f     # Kubernetes (loki queue work)
docker compose -f docker/docker-compose.yml --profile service logs -f worker           # Compose
```

---

## Path 2: manual enqueue

Putting an item on the queue starts a build, with no GitHub involved. This is
the fastest way to prove a deployment works end to end, and it is how you
re-drive a build that failed.

Kubernetes: add a `start` item to the Hub's queue with the owner token or an
intake-role token of the repository's organisation (from a
pod in the namespace, or through a port-forward to the Control Plane):

```bash
curl -X POST "$HUB/v1/queue/items" -H "authorization: Bearer $LOKI_CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{"kind": "start", "ref": "owner/repo#123", "repo": "owner/repo", "request": {"pr": true}}'
```

A start item is a GitHub issue (`owner/repo#N`); free text and paths are
refused. The Hub's queue view, or `GET /v1/queue/stats`, shows the depth.

Compose: the queue is a plain Redis list.

```bash
docker compose -f docker/docker-compose.yml --profile service exec redis \
  redis-cli RPUSH loki-builds 'owner/repo#123'
```

A work item is anything `loki start` accepts: a GitHub issue ref
(`owner/repo#123`), a path to a PRD, a one-line brief, or a JSON object
`{"spec": "..."}`. An item beginning with `-` is rejected rather than being
parsed as a flag.

Check queue depth, which is also your "are the workers keeping up" metric:

```bash
redis-cli LLEN loki-builds
```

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
install profiles.

```bash
helm template loki deploy/helm/autonomi --set worker.mode=deployment | less
```

The chart has been rendered with `helm template` in every mode; it has never
been installed on a real cluster. `deploy/helm/exercise.sh --context NAME` does
that on a cluster of yours and says what it saw.

The older `helm/loki-mode` chart (receiver, Redis and a `queue-consumer.sh`
worker) was removed: its receiver never put anything on Redis and ran webhook
builds in its own pod without credentials, and its autoscaler watched the
receiver's queue instead of the workers'. Its one working path, pushing an
issue onto Redis for a worker, is Path 2 above against the Hub queue.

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

A worker runs `loki start owner/repo#N` (or `loki start "<brief>"`) with the options the user set (provider, model, cost cap, role models; never a cap the user did not set), and `loki answer <run>` for an answer saved on the Hub. Stop on the Hub cancels the item; the worker stops that run at its next heartbeat and keeps its branch. An answer reaches only a worker whose checkout holds that run's folder; another worker hands it back.

A brief (text) start from the Hub is queued too, when the start names a GitHub repository (`owner/name`, or a folder the Hub knows by its GitHub name). A brief with no GitHub repository still runs on a loopback Hub's own machine and is refused by any other Hub.

The run keeps the owner token, because its event shipper posts to the Hub's ingest route, which takes only the owner token. No model session gets it: Loki removes `LOKI_CONTROL_TOKEN` from the environment of every session it starts, so the agent's shell cannot print it. On Linux an agent running as the same user could still read the run process's environment from `/proc`; run workers in pods that hold nothing else.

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
- With `scaleOnQueued`, KEDA gets a `metrics-api` trigger on the Hub's `GET /v1/queue/stats` (`workers_wanted`: items queued or being built, `queuedPerWorker` of them per worker) and a TriggerAuthentication with `statsTokenSecret`, or the worker token when that is empty. At v11.236.0 the Hub serves that route to the owner token only; once it has the `queue:stats` scope (being added by another lane), give KEDA a token with only that scope so the autoscaler never holds a token that can lease or change work. The ScaledJob always has the trigger; a Deployment has it when `keda.enabled=true`. Your own `keda.triggers` are kept and come first.
- Put the git and model credentials in the worker secret (`GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`).

`job` mode (one build per release, no longer the default from chart 0.2.0) ignores `worker.hubQueue`.

## Single node (Docker Compose)

```bash
cp docker/.env.example .env
# set ANTHROPIC_API_KEY (and GITHUB_TOKEN for pull requests)

docker compose -f docker/docker-compose.yml --profile service up -d
docker compose -f docker/docker-compose.yml --profile service ps
```

The `service` profile runs a worker and Redis: push an issue ref onto the
`loki-builds` list (Path 2) and the worker runs `loki start` for it. There is
no webhook receiver in Compose: the one it used to run never put anything on
Redis and ran each webhook build in its own container without a model key.
For webhooks use the chart's receiver, or `loki trigger` on a machine with the
credentials.

The `service` profile is what separates the build service from the one-shot
path. Without it, `docker compose -f docker/docker-compose.yml run loki start prd.md` still does exactly
what it always did -- one build, right now, in the current directory.

Scale workers:

```bash
docker compose -f docker/docker-compose.yml --profile service up -d --scale worker=4
```

Same tenancy caveat as Kubernetes: each worker gets its own named volume, and
any worker can claim any item. Scale within one trust boundary.

---

## Things that will bite you

**The grace period is a whole build, not a cleanup window (Compose).** On
SIGTERM the Compose worker (`queue-consumer.sh`) lets the current build **run to
completion** before exiting. At Docker's default of 10s every restart kills a
build mid-flight; Compose sets `2h`. Set yours above your p99 build time. On
Kubernetes, `loki queue work` stops the running item on SIGTERM and its Hub
lease hands the item to another worker when it expires.

**The Redis queue is at-most-once.** The shipped consumer pops an item and then
runs it. There is no visibility timeout and no dead-letter requeue, so if a
worker dies mid-build, that build is gone from the queue and **nothing retries
it** -- no error, no alert, just a build that never finishes. This is why the
grace period is measured in hours. If you need real at-least-once delivery, use
`queue.backend=file` (a crashed build leaves its item in `processing/` for a
human to re-drive) or bring a broker that has it and override `queue.command`
with your own consumer. SQS, Pub/Sub, RabbitMQ and Kafka are documented as
bring-your-own; they are not implemented here.

**No credentials in the image.** Every credential is injected at pod start from
a Secret or `.env`. A credential baked into a shared image is readable by every
job that image ever runs, including builds from submitters who should never
have had it, and rotating it means rebuilding and redeploying everything that
consumes it.

**A 200 response does not mean a build started.** `200 skipped (action=...)`
means the webhook was delivered and authenticated perfectly, and then did
nothing because it was not one of the three firing combinations. Only `202
queued` means a build is coming. Check worker logs, not just the delivery
response.

**Nothing here rate-limits spend.** The receiver's bounded queue caps
*in-flight dispatches*, not builds per day. Watch queue depth (`LLEN
loki-builds`) and worker logs, and turn `triggers.pullRequest` on only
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

- `loki start` runs first. Only a start that exits 0 reaches the deploy; a non-zero start prints `not deploying` and returns its own code.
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

No engineering team needed, with these exceptions: changes to production data, sign-in, payments, personal data, infrastructure, who may do what. A
change that touches one of them waits for a person you name.

A build moves through three environments, one at a time. Loki keeps what is in each of them, who said yes, and every check and rollback, signed.

| Environment | What it needs |
|---|---|
| preview | A target on your allow list. Any build may go there; one with no VERIFIED receipt is labelled "preview of an unproven build". |
| staging | The same build, live and answering on preview. |
| production | A VERIFIED build, live and answering on staging; a yes for that target and that build from a named person; an answer from the named approver for every exception it touches. |

A build that changes the database schema also needs the change proven first, in every environment: see [Schema changes](#schema-changes).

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
        "database": { "provider": "neon", "project": "PROJECT", "database": "shop", "role": "shop_owner" },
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

`provider` is one of three. `pipeline` starts and watches a workflow of your own. `cli` runs your host's own command line tool on this machine, the way
`loki deploy --execute` does ([below](#your-hosts-own-tool)). `rehearsal` writes files on this machine only, so you can try every step first. Every rehearsal says so in its record, and once a target has a real provider its rehearsals count for nothing.

```bash
loki deploy environments                                   # what is where
loki deploy to preview --target web                        # then staging
loki deploy holds                                          # what a named person must answer for
loki deploy approve payments --by Lee
loki deploy yes --target web --environment production --commit HEAD --by Dana
loki deploy to production --target web
loki deploy history
```

A yes and an answer are signed by this machine's key and bound to one build. They show who said it on this machine; they do not show that a second
person looked. An agent session is refused both commands. That holds for a session that keeps to its rules; a program that runs as you, outside a
container, could still use your key.

### Your own pipeline

With `pipeline` Loki never runs the deploy itself. It starts the workflow you name with four inputs, `environment`, `commit`, `action` (`deploy` or
`rollback`) and `loki_id`, and waits for that run to end. The workflow must show the id, so Loki can tell its run from others:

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
```

A run that fails, or that cannot be found, is never read as deployed.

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

A production secret must have an end, at most 24 hours away, and is never given to tests. `PIPELINE_TOKEN` starts your pipeline, `NEON_API_KEY` manages
the database, `MONITOR_TOKEN` (step `checks`) reads your error count. Your own `gh` sign-in is not used.

The values are safe from a session that keeps to its rules and from the records. A program that runs as you, outside a container, could still read what
you can read.

### Schema changes

Write each change as SQL with its reversal: `name.up.sql` and `name.down.sql`, or one file with `-- migrate:up` and `-- migrate:down`. Before it touches
an environment's database, Loki takes a snapshot, runs the change, its reversal and the change again on a copy, and compares every table. It is refused
when the reversal does not bring back every table, column and row. In production it also waits for the named approver.

```bash
loki deploy yes --target web --environment staging --by Dana
loki deploy database create --target web --environment staging --by Dana
```

Changes that are not SQL are refused, because Loki cannot prove them. The address of a production database leaves the store after 24 hours, as every
production secret does, so give your pipeline its own copy.

### After a deploy

Loki asks the health address, runs your read-only scripts against the live address, and reads your error count before and after a watch window. A script
gets the address in `LOKI_LIVE_URL`; only reads pass through it, so a script that writes is refused and does not pass. A model then says accept, hold or
roll back from those findings, and may not accept when the app does not answer, a script failed or errors passed your limit. With no model, a fixed rule
decides. What was not connected is recorded as not known, never as good.

A rollback puts the earlier build back, then every schema change made since that build: the proven reversal, which keeps rows written since, or the
snapshot, which does not. The record says which. `loki deploy rollback --target web --environment production --by Dana --reason "slow"` does the same when you ask.
`loki deploy incident --commit C --link URL --by Dana` links an incident to a build, and the [scorecard](metrics.md#scorecard) counts it for the changes that build was the first to carry. For a build Loki did
not deploy, it counts only for the change that is that commit.

### Merging without a reviewer

`loki merge policy allow docs tests` names the kinds of change that may merge without a reviewer when they are VERIFIED and touch none of the exceptions.
Loki does not merge. `loki merge policy check --pr 12 --post` puts the answer on the commit, and the branch rule that `loki merge policy rule` prints
makes your code host require it.

---

## Reference

| Env var | Where | Meaning |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | receiver | HMAC-SHA256 webhook secret. Required. |
| `LOKI_API_TOKEN` | receiver | Bearer token for `POST /jobs` (not yet live). |
| `ANTHROPIC_API_KEY` | worker | Provider credential. Worker only. |
| `GITHUB_TOKEN` | worker | Used by builds for push / PR creation. |
| `LOKI_QUEUE_BACKEND` | both | `redis` or `file`. |
| `LOKI_QUEUE_KEY` | both | Redis list key. Default `loki-builds`. |
| `LOKI_QUEUE_URL` | both | Redis connection URL. |
| `LOKI_QUEUE_DIR` | worker | File-backend root. `file` backend only. |
| `LOKI_QUEUE_ONESHOT` | worker | `1` processes one item and exits (KEDA). |
| `LOKI_QUEUE_POLL_SEC` | worker | File-backend empty-poll sleep. |
| `LOKI_QUEUE_BLOCK_SEC` | worker | Redis `BLPOP` block timeout. |

| Receiver route | Purpose |
|---|---|
| `GET /health` | Liveness and readiness. Does not touch the queue. |
| `GET /status` | Port, dry-run state, whether a secret is configured. |
| `POST /webhook` | The GitHub webhook endpoint. |

Source: `autonomy/trigger-server.py`, `autonomy/queue-consumer.sh`,
`deploy/helm/autonomi/values.yaml`.
