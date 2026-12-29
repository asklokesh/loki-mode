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
| `200 skipped (action=...)` | Delivered fine, but not an action that fires. |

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
install profiles.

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
- With `scaleOnQueued`, KEDA gets a `metrics-api` trigger on the Hub's `GET /v1/queue/stats` (`workers_wanted`: items queued or being built, `queuedPerWorker` of them per worker) and a TriggerAuthentication with `statsTokenSecret`, or the worker token when that is empty. At v11.236.0 the Hub serves that route to the owner token only; once it has the `queue:stats` scope (being added by another lane), give KEDA a token with only that scope so the autoscaler never holds a token that can lease or change work. The ScaledJob always has the trigger; a Deployment has it when `keda.enabled=true`. Your own `keda.triggers` are kept and come first.
- Put the git and model credentials in the worker secret (`GITHUB_TOKEN`, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`).

`job` mode (one build per release, no longer the default from chart 0.2.0) ignores `worker.hubQueue`.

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

**Stopping a worker stops its build.** On SIGTERM `loki queue work` and
`loki runner start` stop the running item in order: its work so far is on its
branch. Give a container at least a minute to stop (`--stop-timeout 60`). A
runner whose folder and `~/.loki` are on volumes goes on with that item when it
starts again; otherwise its Hub lease hands the item to another worker when it
expires.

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

Run `loki tour --delivery` with a working Bun runtime, Bash, Git, Node.js 20+, Python 3 and loopback access.
If you have an npm archive, follow the [archive commands](#check-an-extracted-archive) to run without installing.
Allow several minutes. Use a private temporary directory that permits running scripts.
The question is whether two screens agree about stock after a customer reserves five of seven units.

1. Follow three changes through tests and a joint check that must fail if any one change is missing.
2. See the simulated host wait for a separate check. Watch three local pull requests merge automatically in order.
3. Loki checks the merge commits together and tries staging too early. The hold is expected.
4. Check for "Only 2 left" on both views in preview and staging. A retry must reuse the same staging result.
5. A read-only production plan waits for a fresh review. No production deployment is requested. Staging and then preview return to the original display without a label.

Use `loki tour --delivery --json` for the ordered events and build identities. Look for exit 0, `"ok":true` and a final
`complete` event with 18 health checks, including six during setup. Save the output before closing the terminal.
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
  The regular watcher cannot advance the group. The local host waits for the independent test status and performs the merge.
  This exercise covers one change per service. There is no live workspace watcher.
  The exercise checks the tree and both parents of each local merge. It repeats the joint test on the merged revisions, removes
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

Suppose pricing adds a new interface. The price label switches first, invoicing switches second and pricing then removes the old interface. The rollout has four changes but only three services. A test of just the final checkout can miss a period when the price on the screen disagrees with the bill.

1. Configure the [workspace compatibility check](WORKSPACES.md) before starting. Verify its signed program. In the Hub, open the goal and review **Workspace checks**. The upgrade includes the starting point. The rollback walks back through every preceding combination. Select a row to see exactly which versions were tested together.
2. Use only a disposable local target with provider `rehearsal`, all three environment URLs on `http://127.0.0.1:PORT/path`, and `health_path` set to `/health`. Give every service and environment a different address, for example `http://127.0.0.1:8080/pricing/preview`. Have each probe check the expected behavior on the versions in use. Leave out databases, integrations and additional settings. Disable remote tracing. In every member repository, start the signed base version in preview, then in staging, before moving the program. Each location needs its own healthy local deployment record, even for an unchanged member.
3. Use the pinned `loki deploy program` commands [in the workspace guide](WORKSPACES.md#deploy-the-change) for preview and then staging. The coordinator checks the original worker receipt, its history and the files at each integrated revision. Staging requires the full preview history, including the retired intermediate build. A retry of a completed sequence returns its original deployment IDs.
4. To undo staging use `loki deploy program "$ID" --target web --environment staging --rollback --reason "end of rehearsal" --by Dana --sha256 "$COMPOSITE_SHA256"` with your own operator, target and reason. Repeat for preview. After an interruption, inspect the signed history. A retry can continue a recorded reverse sequence with all restored versions still healthy. Reconcile an incomplete forward run or missing history before continuing.

Use a dedicated target for this sequence. Once a signed phased move reserves it, use the program command
for deployment and reversal. A separate service deployment, acceptance or rollback could leave a caller
using an interface that has already been removed. The reservation remains in the signed local history
after rollback or a policy edit. Older service records may identify only a program, with no indication
of whether it was phased. Preserve those records, reconcile any interrupted work with the original program
and use a fresh disposable target for a new exercise.

The program command holds phased production, hosted preview and real providers. A retirement needs a separate merge decision after checking its new base. This exercise uses local deployment records and health responses. It cannot establish production readiness, database recovery or a working hosted merge queue.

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

The report is an operator assertion. Loki validates its shape, identity, age and totals. It cannot discover
a missing operation omitted by the observer or establish the authenticity of the receiver's records.
Keep the observer independent of the code that implements the change.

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
   with `loki deploy rollback --target web --environment production --by Dana --reason "candidate failed"`.
   Verify the restored revision, health and data. If the rollout is held, inspect the actual environment before using `loki deploy accept`.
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
For an interrupted local program preview outside a workspace, a new attempt can replace its own unfinished rehearsal step
after the previous worker has exited. It needs the signed preview digest, the same target and ordered steps, a complete record,
no intervening work and no data operation. The new attempt repeats the checks. Older unbound starts, other environments and
uncertain ownership require reconciliation.
Check the signed move history and each service after any interruption. A changed target, independent deployment of the same commit or
missing signed ownership can require recovery in individual repositories, in reverse order, using the baseline procedure above.
If a rollback restores files but leaves a service held, inspect that service with `loki deploy environments --json`.
Confirm its target and restored build, resolve the issue, then use `loki deploy accept` in that repository.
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

Set `TARGET_SHA256` to the digest of the target you reviewed. The CLI checks this optional argument against the current target before recording the
approval. `loki deploy plan production --target web --json` includes `plans[].target_sha256`. The approval and any answers to holds are signed by this
machine's key. They show who said it on this machine; they do not show that a second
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

### Where it deploys and which database

The default deploy target is Kubernetes and the default database is Postgres, both of which run anywhere. Everything else is an adapter beside them, chosen by `provider` on the target and on its database. No price or plan is part of Loki.

| `provider` of a target | What it does |
|---|---|
| `kubernetes` | Sets the image of one deployment to the commit's image and waits for the rollout with `kubectl`; a rollback sets the image of the earlier commit. Needs a `kubernetes` block: `namespace`, `deployment`, `image` (with `{commit}` in it) and optionally `container`, `context`, `rollout_s`. A target with more than one environment must hold `{environment}` in its namespace, deployment or context, so a preview never replaces production. A kubeconfig is a secret of step `deploy`. |
| `gitops` | Commits plain Kubernetes files to a repository, and the Argo CD or Flux you run applies them; Loki changes nothing in the cluster. Needs a `gitops` block: `repo`, `path`, `image` (with `{commit}` in it), `port`, and optionally `branch`, `namespace`, `host`, `gateway`, `replicas`. A target with more than one environment holds `{environment}` in its path and namespace, and in its host when it has one. Loki cannot see when the new build runs, so every such deploy waits for a person: look, then `loki deploy accept`. A rollback puts the earlier files back and waits the same way; data the deploy changed goes back when a person accepts that rollback, not before, because the new build may still be running on it. Each environment has its own copy to work in, so two may be deployed at once. A file of that name that does not carry the Loki label, a link, or a file git ignores is never replaced: the deploy stops and names it. |
| `command` | Runs commands of your own, each a list of the program and its arguments, with no shell. Needs a `command` block with `deploy` and `rollback`, and optionally `plan`, `health` and `remove`; `{commit}`, `{environment}` and `{target}` are filled in. `health` runs after each deploy and each rollback, as often as `LOKI_DEPLOY_HEALTH_ATTEMPTS` allows; when it keeps failing, the build is held or taken back like any build that does not answer. No command of Loki calls `remove` yet. |
| `local` | Runs the build on this machine. Needs a `local` block with `start` (the program and its arguments) and `port`, and holds one environment. The link works on this machine only. |
| `pipeline` | Starts a workflow of your own pipeline and watches it. |
| `cli` | Runs your host's own command line tool in this folder (below). |
| `rehearsal` | Writes the simulated deployment locally. Configured checks and secret sources still run. `rehearsal/faults.json` in the repository record (`fail`, `slow_ms`, `forget`) makes it fail, wait and lose what it kept. |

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

A build that is held waits for a person. When you looked at it and it is good enough, accept it with a reason, and the next environment opens:

```bash
loki deploy accept --target web --environment staging --by Dana --reason "the total is right, the script reads an old label"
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

Use `loki deploy rollback --target web --environment production --by Dana --reason "slow"` only after reviewing the current state and recovery point.
Use `--classification policy` for a policy reversal or `--classification defect` to record a reported defect. The default is `unknown`. A rollback
still counts against merge eligibility regardless of classification. A failed or unfinished rollback counts as completed only if a later signed
acceptance confirms the earlier build.

`loki deploy incident --commit C --target web --link URL --by Dana` links an incident to a build. When the record includes an earlier healthy
build, Git ancestry connects each newly landed change to the deploy, target and subsequent events. Without a baseline, only the exact commit
can be linked. The record can also show a revert or later edit observed on that target. An incident link or overlapping edit alone establishes
neither the cause nor a successful repair. Rehearsals produce no production outcome.

### Merging without a reviewer

Loki requires 9 of the newest 10 settled changes of that kind by Loki here to have stood after review or checks, with none taken back.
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

If delivery records cannot be read, treat cancellation as incomplete. The stop command still attempts to cancel known pending
merges. Check every relevant open pull request directly at the host and reconcile the saved records before restarting.
A successful policy revocation and confirmation of cancellation are separate decisions. Inspect `reach_complete` in the JSON
response to a revocation. A false value means the policy change alone does not confirm that each request was disarmed.

The status JSON lists each available target's `name`, `rehearsal` flag and `target_sha256` under `available_targets`. Review the matching
entry under `production.targets` before using its digest. An omitted list means the policy could not be read. An empty list means the
repository has no deployment destinations. Only a repository with an empty list can use `loki deliver on --merge-only --by Dana`.
This still permits eligible PRs to merge. Adding destinations later cannot extend that authorization.

1. Confirm journeys. A journey is one thing a person does with your app, with a check for it: an entry in
   `.loki/journeys.json` and its check in `.loki/journeys/<id>.mjs`. You write both, and `loki journeys confirm <id> --by Dana` confirms one. A journey counts once its check was seen to fail with the feature taken away. With no
   journey that counts, a person merges every change.

   Review the words, expected result, examples of incorrect behavior, kind, routes and check file before confirming.
   In the Hub, administrators can inspect the covered files, inputs and exact expected responses on the repository's
   Checks tab. Use synthetic data only. The Hub withholds those examples from other roles. Confirmation and removal
   require the review value from the current journey. If the definition, script, checkout or last decision changed,
   refresh the page and review again. Clients calling these Hub endpoints must send the journey's `review` field
   from `GET /v1/ship/journeys?repo=owner/name` with `repo` and `id`. The terminal supports the same safeguard
   with `--review HASH` from `loki journeys list --json`. Omitting it in the terminal acts on the current definition.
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
       "cases": [
         {"value": 6, "status": 200, "body": "{\"available\":6}"},
         {"value": 7, "status": 200, "body": "{\"available\":5}"}
       ]
     }
   }
   ```

   Put that entry in the `journeys` array of `{"v":1,"journeys":[]}`. The owner chooses the expected responses
   independently of the implementation. The existing script must still pass on the commit and fail when its route is
   removed. Loki separately sends read-only GET requests to the detached local checkout. It checks status and exact
   UTF-8 response bytes without following redirects. The signed observations contain response hashes. Caller-supplied
   URLs cannot create them. The extra requests never run against a live customer deployment.

   For automatic delivery to a local rehearsal, Loki repeats the approved examples on preview before moving to
   staging and on staging before moving to the production rehearsal. Configure a loopback HTTP URL for each
   environment. A URL such as `http://127.0.0.1:3000/store/staging` keeps its path prefix. A wrong answer,
   missing response, redirect or change of deployment stops promotion. The signed journal records the source
   deployment, confirmation and observed status and body hashes. A named production approval is still required.

   During the rehearsal watch, a wrong response can count toward rollback. An incomplete response cannot.
   A qualifying earlier pass must be signed for the preceding deployment, destination, setup and confirmed journey.
   This also applies to script-only rehearsal checks. Installing the same commit again requires a fresh observation.
   `loki journeys check --at live --target web` checks the configured rehearsal without creating rollback history.
   A diagnostic `--url` runs the script alone and receives no extra customer examples.

   - Map each changed runtime file by its exact repository path. Use up to 100 files per set. A moved file needs a
     new owner decision. Documentation and test files keep the existing journey rules.
   - Name one GET route and vary one input. Choose 2 to 12 examples. For an integer limit, the first two must be
     the limit and the next integer. For distinct text choices such as `standard` and `priority`, omit `limit`.
     Inputs must be unique. The first two answers must differ, with at least one success. An expected refusal can
     use 400, 403, 409 or 422. Each response body must be nonempty and at most 4 KiB.
   - Review the file list, route, input, expected statuses and bodies before confirming. A changed or renewed
     confirmation needs new observations. Incomplete or altered signed evidence cannot authorize a merge.
     Loki binds the approved examples, base, commit, status sender and targets to its signed automatic merge
     request. An incomplete or mismatched record holds automatic promotion. Automatic rollback requires a
     currently enabled target. Operators can still request a manual rollback under the normal recovery rules.
     Existing script-only journeys remain useful for diagnosis and monitoring. When a runtime change lacks
     matching examples, a reviewer can still merge through the host's normal rules.

   These examples establish only the selected behavior. Owners still need to identify the important limits.
   They do not establish rollback safety for data or external side effects. The existing live journey checks and
   separate production approval rules still apply.

2. Only after authorization, use `loki deliver on --by Dana --target web --sha256 "$TARGET_SHA256"` to enable that reviewed configuration.
   Repeat the target and digest pair for each selected destination. Without a digest the CLI uses the configuration it reads now.
   Omitting targets selects all current destinations. Set `--until` and `--limit-usd` to limit duration and cost. A fresh activation starts
   a new spending period. The CLI checks the delivery switch again after preparing a move and before starting it. Stopping delivery does
   not cancel a provider call that has already begun.
3. Loki then answers review comments and failed checks, keeps the branch up to date, checks the change and its journeys, puts the answer on the
   commit, and arms your host's own merge where the kind has earned it. After the merge it deploys to preview and staging, asks for your yes,
   deploys to production and watches. Production approval must come from a person named in `production.approvers`.
   A failing confirmed journey on the live app can block further changes. Automatic rollback requires the same journey to
   return a wrong answer on two observations at least ten minutes apart on the same target, environment, deployment and
   build with the same checks. A dropped connection does not count. The previous live build must be the first parent of this
   change and the journey must have passed there, without a later pass on this build or one containing it. Older observations
   without deployment identity require a fresh check.
4. Review each recorded outcome. When Loki attributes a failure to the change, it tries to roll back the affected deployments,
   propose a revert pull request, revoke the category's permission and pause delivery. An uncertain operation can stop this
   sequence. A failed action can leave work outstanding. Check each target and the host directly before resuming.

Until the kind earns permission and has a [matching sender](#merging-without-a-reviewer), a person handles the merge. GitHub performs any
armed merge under the repository's own branch rules. Production still requires a named approval for the target and build.

`loki deliver status` shows each change. A running Hub on this machine periodically advances delivery. Without a Hub,
an authorized operator can run `loki deliver step` for one pass.

---

## Reference

| Env var | Where | Meaning |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | receiver | HMAC-SHA256 webhook secret. Required. |
| `LOKI_API_TOKEN` | receiver | Bearer token for `POST /jobs` (not yet live). |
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
