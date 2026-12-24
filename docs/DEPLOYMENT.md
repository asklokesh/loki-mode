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
loki deploy to preview --target web                        # then staging
loki deploy holds                                          # what a named person must answer for
loki deploy approve payments --by Lee
loki deploy yes --target web --environment production --commit HEAD --by Dana
loki deploy to production --target web
loki deploy history
```

A build that was taken back needs a new yes to go to production again, and a yes said to a rehearsal does not count once the target has a real
provider. A database needs a yes to the target itself, said without `--commit`.

A yes and an answer are signed by this machine's key and bound to one build and to the target as it was written then: when the target's commands or settings change, production asks again. They show who said it on this machine; they do not show that a second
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
| `rehearsal` | The stand-in: nothing leaves this machine. `rehearsal/faults.json` in the repository record (`fail`, `slow_ms`, `forget`) makes it fail, wait and lose what it kept. |

A target that names a database and no database provider gets `postgres`. Postgres is reached through the secret `POSTGRES_ADMIN_URL` of step `migrations`; the database of an environment, its snapshots and its copies are made with `CREATE DATABASE ... TEMPLATE`. Each database belongs to a login of its own with a new password, and the `DATABASE_URL` the app gets is that login, never the admin address, so one environment cannot read another and row level security holds. Postgres copies a database only while nobody is connected to it: when the app is, the snapshot is refused, the schema change does not start and Loki says so. The other database providers are `neon` (hosted) and `rehearsal`. A new provider joins by implementing the two contracts in `loki-ts/src/ship/providers.ts`, is listed in `loki-ts/src/ship/adapters/index.ts`, and is judged by `deployConformance` and `databaseConformance`.

`loki deploy plan` says what a deploy would put where and changes nothing: no record, no push, no process. It is refused to an agent session, because a plan of the `command` provider runs a command of yours with the keys of the deploy step.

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

### After a deploy

Loki asks the health address, runs the lines of the build's own [app proof](app-proof.md) and your read-only scripts against the live address, and reads your
error count before and after a watch window. The lines are the scripts `loki app-proof run` kept: only those that held before the deploy and only read are run,
and the record names each line that was left out and why. A build with no app proof is recorded as that. A script of yours
gets the address in `LOKI_LIVE_URL`; only reads pass through it, so a script that writes is refused and does not pass. A model then says accept, hold or
roll back from those findings, and may not accept when the app does not answer, a line or a script failed or errors passed your limit. With no model, a fixed rule
decides. What was not connected is recorded as not known, never as good.

A build that is held waits for a person. When you looked at it and it is good enough, accept it with a reason, and the next environment opens:

```bash
loki deploy accept --target web --environment staging --by Dana --reason "the total is right, the script reads an old label"
```

The app is asked once more, and one that does not answer is not accepted. The deploy's own statement stays as it was; the acceptance is signed by itself and
names what it was held for. An agent session is refused it. A line on a page that sends its writes to another address is not covered by the read-only door.

`loki deploy --execute` with no targets runs the lines too. It has nothing to hold, so a line that fails is printed, kept in the deploy record, and ends the
command with exit 4; the deploy stays.

A rollback puts the earlier build back, then takes back every schema change made since that build with its proven reversal. When somebody wrote to the
database since, a copy of it is kept first, and the record names the copy and says how many rows went with the reversal. When a reversal fails, the
snapshot is put back only if nothing was written since; else the data stays as it is, the environment is held, and you decide. `loki deploy rollback --target web --environment production --by Dana --reason "slow"` does the same when you ask.
`loki deploy incident --commit C --link URL --by Dana` links an incident to a build, and the [scorecard](metrics.md#scorecard) counts it for the changes that build was the first to carry. For a build Loki did
not deploy, it counts only for the change that is that commit.

### Merging without a reviewer

`loki merge policy allow docs tests --by Dana` names the kinds of change that may merge without a reviewer when they are VERIFIED and touch none of the exceptions.
Loki refuses a kind whose record is under the bar: of the newest 10 settled changes of that kind by Loki here, 9 reviewed or checked and stood, and none taken back.
`loki merge policy` shows each record. The first revert, rollback or linked incident takes the kind back, and so does `loki merge policy take-back docs --by Dana`;
`loki merge policy log` lists both. A change to data, to `.github/`, `.loki/`, an `.env` file or CODEOWNERS, and one that adds or moves a link, always needs a person.
A kind that only the policy file names, as before 13.22.0, needs a reviewer until a person allows it with the command.

### Delivering to live

Delivery carries the pull requests Loki opened to production. It is off until a named person turns it on for the repository.

1. Confirm journeys. A journey is one thing a person does with your app, with a check for it: an entry in
   `.loki/journeys.json` and its check in `.loki/journeys/<id>.mjs`. You write both, and `loki journeys confirm <id> --by Dana` confirms one. A journey counts once its check was seen to fail with the feature taken away. With no
   journey that counts, a person merges every change.
2. Turn delivery on: `loki deliver on --by Dana --target web`. `--until` sets an end and `--limit-usd` a money limit; with no limit, none is set.
3. Loki then answers review comments and failed checks, keeps the branch up to date, checks the change and its journeys, puts the answer on the
   commit, and arms your host's own merge where the kind has earned it. After the merge it deploys to preview and staging, asks for your yes,
   deploys to production and watches. When a confirmed journey fails on the live app, it puts nothing new live. It takes the change back by itself
   (and opens a pull request that reverts it, takes back what this kind of change may do alone, and pauses delivery) only when it is sure that change
   broke it: the journey failed on two separate looks, ten minutes apart, on the very build this change put live, nothing else arrived with that
   build, and the journey passed on the build before. A journey that fails because a connection was closed before the app answered never counts here,
   since a proxy or a network can do that to a good build. The take-back covers every target the change was put on, not only the one that fails. In every other case it asks you: the card in Needs you names the journey and the build, and one
   press takes the change back. An app that
   does not answer is not a journey that fails; Loki says so and looks again. The yes to production counts from a person named under `production.approvers`.

What stays yours: the merge, until a kind of change is earned (above), and one yes for each batch that goes to production. Your host merges under
your own branch rule; Loki does not press merge. In that rule, require the status that `loki merge policy rule` prints and pin it to one sender,
and turn on auto-merge in the repository. A code host other than GitHub cannot be armed yet.

`loki deliver status` says where each change is. `loki deliver off --by Dana` stops it and disarms every armed merge. A Hub on this machine
moves delivery along by itself; without one, run `loki deliver step`.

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
