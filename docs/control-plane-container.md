# Run the Hub (the Control Plane alone)

The Hub is the Control Plane on its own: the run store, the `/v1` API and the UI.
It runs no builds and no model. Builds run where they always run (a developer's
`loki start`, a `loki queue work` worker, a CI job) and ship their runs to the
Hub. A company that wants one shared view of every run deploys only the Hub.

The image is built from `deploy/hub/Dockerfile`. It serves on port 47821, keeps its
SQLite database under `/data`, runs as a non-root user (uid 10001) and contains
the bundled server, the built UI, the database migrations and the data files the
bundle reads at load (`loki-ts/data`, `autonomy/lib/setup-requirements.json`): no
source tree, no engine, no CLI, no secrets and no model keys.

The image binds 0.0.0.0, so `LOKI_CONTROL_TOKEN` is required at run time. Without
it the server prints the reason and exits 2 before it opens the database or
listens. Every `/v1/*` call then needs `Authorization: Bearer <token>`. The token
is never baked into the image, and no setting turns the refusal off.

Use `/live` for process liveness without a database query and `/health` for version and status.
The image health check and Helm readiness probe call `/ready`. With PostgreSQL the probe
checks the database name, a table read, recovery state, transaction mode and
insert and update privileges on sources and on queue items when the queue is enabled. A missed two-second database
deadline or a read-only session returns 503 and retires the connection. The next query
opens a new one. This does not guarantee write permissions or an upper bound on the time
spent waiting behind other requests. A second Hub leaves PostgreSQL lease deadlines
unchanged. Use the [local failover exercise](../deploy/helm/README.md#rehearse-a-writer-interruption-locally)
to check recovery with a temporary database pair before a cluster trial.

A SQLite store has one writer: run exactly one Hub per volume. More than one Hub needs the database below.

## A database for a team

One person needs nothing here: the Hub keeps its data in a SQLite file. A team can put it in Postgres (tested on 15), which several Hubs, runners and
command lines write to at once:

```bash
export LOKI_CONTROL_DB='postgres://loki@db.example.internal/loki_hub?sslmode=verify-full'   # the password in PGPASSWORD or ~/.pgpass
loki control copy --to "$LOKI_CONTROL_DB" --db ~/.loki/control/control.db   # once: brings an existing file store along; the file keeps every row
loki control serve
```

- The Hub makes its tables itself, and two Hubs that start at once take turns. The database must be its own; give the user the right to create in it.
- It connects or does not start: one line says which host and database, never the password.
- Every Hub on one database needs the same `LOKI_CONTROL_TOKEN` and the same trusted receipt keys, so each judges a run the same way.
- With Helm: `--set database.existingSecret=<secret with LOKI_CONTROL_DB> --set replicas=2`. No pod then mounts the volume claim; add
  `--set persistence.enabled=false` on a new install, and on an older one only once the file is copied, since Helm then deletes the claim and the file in it.
- Every Hub on one database needs the same secrets key (`LOKI_SECRET_HOME`): with Helm, `--set secretHome.existingClaim=<ReadWriteMany claim>`.
- What stays with one Hub: a checkout belongs to the machine it is on, so stop, retry and steer of a run work on the Hub of that machine or through the work
  queue.
- Back it up as you do your other databases.

The image is not published by the release workflow today: build it yourself
and push it to your registry.

## Three ways to run it

### 1. docker run

```bash
docker build -f deploy/hub/Dockerfile -t loki-control-plane .
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # keep it in a secret store
docker run -d --name loki-hub -p 127.0.0.1:47821:47821 -e LOKI_CONTROL_TOKEN \
  -v loki-hub-data:/data loki-control-plane
curl -fsS http://127.0.0.1:47821/ready
```

### 2. docker compose

`deploy/hub/compose.yaml` builds the same image and runs it with a read-only root
filesystem, every capability dropped, a named volume for `/data`, and the port
published on 127.0.0.1. Compose refuses to start when `LOKI_CONTROL_TOKEN` is
unset.

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
docker compose -f deploy/hub/compose.yaml up -d --build
```

Optional variables: `LOKI_HUB_BIND` (default 127.0.0.1; set 0.0.0.0 to publish the port to the company),
`LOKI_HUB_PUBLIC_URL` (the address people open), `LOKI_HUB_TLS_CERT` and `LOKI_HUB_TLS_KEY` (a certificate and key
you mount, so the Hub speaks https itself; leave empty behind a proxy that ends https), `LOKI_HUB_PORT`
(default 47821), `LOKI_HUB_IMAGE` (an image from your registry), `LOKI_QUEUE=control` (the work queue),
`LOKI_CONTROL_DB` (a Postgres URL), `LOKI_TENANCY=0` (organisations off). People sign in at the address with an
invite or your company sign-in; the token is the owner's. First visit, set-up and connecting machines:
[DEPLOYMENT.md, The Hub as a service](DEPLOYMENT.md#the-hub-as-a-service).

### 3. Helm

```bash
kubectl create namespace loki
kubectl -n loki create secret generic loki-hub-token \
  --from-literal=LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
helm install loki-hub ./deploy/helm/control-plane --namespace loki \
  --set image.repository=<your-registry>/loki-control-plane \
  --set image.tag=<version> \
  --set controlToken.existingSecret=loki-hub-token
```

The chart renders a Deployment (1 replica, Recreate), a PersistentVolumeClaim for
`/data`, a Service and, when `ingress.enabled=true`, an Ingress. The token comes
only from the Secret you name; the chart refuses to render without
it. `publicUrl` sets the address people open and `tls.existingSecret` a certificate
Secret for https in the pod. The install prints the command for the one-time
set-up link (`NOTES.txt`). The pod runs non-root with a read-only root filesystem
and no Kubernetes API token. Organisations are on by default; `queue=true`
sets `LOKI_QUEUE=control`. Model provider keys (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, and the rest) are refused in `secretKeys`
and `extraEnv`: the Hub pod holds none. Keep `replicas: 1` on the file store.

The `deploy/helm/autonomi` chart is the other option: it runs the Control Plane
together with workers from the full `loki-mode` image.

### ECS

See `deploy/ecs/README.md` and `deploy/ecs/control-plane-task.json` (Fargate,
EFS volume, the token from Secrets Manager).

## Copies, restores and upgrades

- Copy the Hub before an upgrade: `loki control backup <file>`. Add `--with-keys` to copy the keys handed over in Settings too; the database file itself does not hold receipts, logs or pictures that runners sent; they are copied beside it. For a Hub on a database server, take the copy with that server's own dump tool. A Hub of this
  version or later refuses to start on a store whose layout a later version has migrated. Earlier versions do not check, so to go back, restore the copy; do not start an older version on the upgraded store.
- A Hub in a container (deploy/helm/control-plane or deploy/hub/compose.yaml) listens beyond loopback, so `loki control backup` does not reach it. Copy what
  it keeps instead. With Docker Compose, in a shell that has `LOKI_CONTROL_TOKEN` set: `docker compose -f deploy/hub/compose.yaml stop hub`, then
  `docker compose -f deploy/hub/compose.yaml cp hub:/data ./hub-copy-<date>` (a folder that does not exist yet), then `docker compose -f deploy/hub/compose.yaml start hub`.
  The copy can hold keys, so keep it as safe as the keys themselves. On Kubernetes, when the pod mounts a claim (persistence on, one replica), scale the Deployment to 0
  and take your cluster's volume snapshot of it, and of the `secretHome` claim when set, then scale it back up. When it mounts none, do not scale to 0: the files go with the pod, so copy
  all of `/data` out of each pod first. For a Hub on a database server, dump the database too; keys, secrets, receipts and logs are on disk and are not in the dump.
- A start that upgrades a file store first keeps a copy of it beside it (`<store>.before-upgrade-<tag>`, readable by its owner only). The copy holds sign-ins and everything
  the store held then, also what you delete or prune later, until a later upgrade replaces it: remove it yourself when you no longer need it. It needs room on the disk
  beside the store, and the upgrade needs room after it.
- `loki control restore <file>` puts a copy back with the Hub stopped. For a Hub on a database server, load the dump with that server's own tool, then run
  `loki control restore --loaded` with every Hub stopped, before any of them starts. It ends the loaded sign-ins and tokens and holds the queue until a person
  lifts the stop.
- A copy of the whole Hub or of one organisation puts receipts, logs, pictures and proof pages in `<file>.files`, with a list of what was left out.
  `loki control backup <file> --check` checks it offline, as does `sha256sum -c SHA256SUMS` in that folder. `--files-only` writes that folder alone.
- An organisation copy (`loki control backup <file> --org <id>`) carries its directory and who was removed from it, run history, spend caps, team pools, budget amounts set aside, model
  endpoints, stops, retention, the notes and answers given to runs, and its queue items, grants and knowledge (live work and grants are ended or held). It
  carries no sessions, tokens or campaigns. An older archive still restores and prints what it does not carry. Restore it into a separate offline SQLite
  copy with `loki control restore <file> --org <id> --into <copy>` (`--dry-run` checks without writing).

## Point a CLI, a queue worker and CI at the Hub

Everything that talks to the Hub reads two variables: `LOKI_CONTROL_URL` (the
Hub's address) and `LOKI_CONTROL_TOKEN` (sent as the bearer token). Runs reach the
store only through the owner token (a sign-in or a scoped API token reads runs and
answers questions; it cannot ingest).

A developer machine:

```bash
export LOKI_CONTROL_URL=https://loki-hub.example.internal
export LOKI_CONTROL_TOKEN=...        # the Hub's owner token
loki control status
loki start ./prd.md                 # the run ships to the Hub as it goes
loki control backfill               # from the checkout: ships runs in .loki/runs not yet shipped
```

A queue worker (the Hub must run with `LOKI_QUEUE=control`, Helm `queue=true`):

```bash
export LOKI_CONTROL_URL=https://loki-hub.example.internal
export LOKI_CONTROL_TOKEN=...
export LOKI_QUEUE=control
loki queue work                     # leases items from the Hub and runs them here
```

The worker machine holds the checkout and the model key; the Hub holds neither.
With `LOKI_QUEUE=control` and no reachable queue, `loki queue` says so on stderr
and uses the local file queue.

For a regional worker, use its service token and the organization, region, and
token ID supplied by the Hub administrator. `worker-identity` reads the current
registration without leasing work. `work-pinned` requires all three pins at
startup and checks them again during every new lease.

```bash
loki queue worker-identity --expect-token-id "$WORKER_ID" --expect-org "$WORKER_ORG" --expect-region "$WORKER_REGION" --json
loki queue work-pinned --expect-token-id "$WORKER_ID" --expect-org "$WORKER_ORG" --expect-region "$WORKER_REGION" --any-repo
```

The JSON read contains the token ID, organization and region. The bearer stays
in the worker environment. If the Hub cannot confirm the enrollment, the pinned
command exits with status 1 and leaves the local file queue alone.

CI: set `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN` (from the CI secret store) in
the environment of the job that runs `loki start`. The run ships to the Hub while
it runs; add `loki control backfill` (from the checkout) as a last step to ship
anything the run could not send. Do not set `LOKI_CONTROL=0` there: it turns the
shipping off. The CI runner must reach the Hub's address.

## Keep a repository on approved workers

The owner can send the following body to `POST /v1/queue/settings`. Replace the example IDs with existing repositories and worker service token IDs in the same organization. Never put token values in this list.

```json
{"org":"acme","regions":[{"region":"east","repos":["acme/orders"],"workers":["east-worker-id"]}]}
```

Each repository and worker can appear in only one region. Preserve other regions when replacing the list. Finish open work before changing a repository's placement. An empty worker list holds restricted work. Placement depends on your provisioning system assigning each token to the correct physical pool. The Hub does not determine a machine's location.

For lease and completion requests, the client can set `operation_id` to a fresh 16 to 128 character identifier using letters, digits, underscores or hyphens. Use a different ID for each action. Retry with the original ID and identical body after a lost reply. A repeated lease can return HTTP 409 with `lease_ack_lost`. Wait for reconciliation or lease expiry. A second token is never returned by that replay. Completion replay requires the same worker, epoch, lease token, payload and retained record.

## Inspect outbound decisions

Set `LOKI_AUDIT_OUTBOUND=1` on the outer worker to include reported container proxy decisions in the run log at session end. This is off by default. The existing Hub ingest and configured audit sinks can receive these records. A missing target stays unknown. A denial can also mean a connection failed. Traffic outside the proxy is not observed.

Run `loki audit export --outbound --org acme --db /data/hub.db` with the actual local SQLite path. The JSON lines report gives the scope and retention limits followed by reported `network.decided` events. A destination is a host and port or an HTTP or HTTPS origin when available. Paths, query parameters and credentials are omitted. Missing or expired observations leave gaps. Use your network controls for traffic enforcement.

### Compare reported destinations with network logs

Use a local read-only SQLite store and an independent log for the same organization and closed time window. Set `LOKI_AUDIT_OUTBOUND=1` on the container worker before measuring. Supply an approved list separately.

```sh
loki audit export --outbound --org acme --db /data/hub.db --since 2026-12-01 --until 2026-12-02 --network-log /data/network.json --allowlist /data/allowlist.json
```

Both operator files must be absolute paths to regular single-link UTF-8 JSON files, at most 8 MiB each. Use normalized ISO UTC instants with milliseconds. The window includes since and excludes until. Use exactly the shown fields.

```json
{"org":"acme","since":"2026-12-01T00:00:00.000Z","until":"2026-12-02T00:00:00.000Z","records":[{"source":"s","run":"order","ts":"2026-12-01T09:05:00.000Z","authority":"api.example.test:443","decision":"allow"},{"source":"s","run":"order","ts":"2026-12-01T09:06:00.000Z","authority":"blocked.example.test:8443","decision":"deny"}]}
```

```json
{"org":"acme","since":"2026-12-01T00:00:00.000Z","until":"2026-12-02T00:00:00.000Z","authorities":["api.example.test:443"]}
```

Normalize the external log independently. Retain exact source and run IDs, canonical lowercase host:port and allow/deny. No wildcard or IPv6 matching. Use separate windows when policy changes. The worker must report network.decided events, e.g. LOKI_AUDIT_OUTBOUND=1 for the container proxy. Counts are per retained source/run, authority and decision. The worker may timestamp at session end. Session boundaries, clock skew and unavailable run history can create gaps. A proxy denial can mean a connection failed. The report excludes unscoped destinations and raw request fields.

Exit 0 means the observed counts agree and neither side reports an allowed destination outside the list. Exit 1 covers differences, missing observations, untrusted or out-of-scope runs, unknown records, open windows, retention risk or an unavailable comparison. Exit 2 means invalid arguments. The summary counts discrepant run and authority pairs, one-sided pairs, unlisted allows and coverage gaps. Reports stop at 50,000 overlapping runs, inspected events or input entries per collection. Narrow the window if necessary.

Matching counts cannot establish that the logs captured every request. Keep enforcing the allowlist on the network and investigate unmatched or missing observations before claiming coverage.

## Preview team retention

Team settings can estimate how many runs and logs would expire under a proposed retention period. A preview never deletes data. The Hub needs a current inventory of holds before it can distinguish protected work from work eligible for expiry.

Set `LOKI_CONTROL_EVIDENCE_HOLDS` to an absolute path on the Hub. Mount a private regular file owned by the Hub account, mode 0600, with one link and a maximum size of 1 MiB. The operator supplies this inventory. The Hub does not check it against an external records system.

Replace the example timestamps with a current UTC interval of at most 24 hours. Include every repository and every retained run in the team, including active runs. Refresh the file whenever a sequence number, hold or assignment changes.

```json
{
  "version": 1,
  "teams": [
    {
      "org": "acme",
      "team": "red",
      "repos": ["acme/api"],
      "complete": true,
      "as_of": "2026-12-30T00:00:00.000Z",
      "expires_at": "2026-12-30T06:00:00.000Z",
      "runs": [
        {"source_id":"s","run_id":"r1","repo":"acme/api","last_seq":24,"held":true},
        {"source_id":"s","run_id":"r2","repo":"acme/api","last_seq":31,"held":false}
      ]
    }
  ]
}
```

`GET /v1/teams/pools?preview=1` reports counts and dates. Only `matched` confirms the inventory covers the current scope. Treat `missing`, `unverified` and `scope_unavailable` as unknown. Check timestamps, duplicates, run identifiers and the latest sequence numbers before relying on an estimate.

### Apply a reviewed team budget and retention period

Use an organization administrator account. In Settings, select a single team, review the budget and expiry counts, then enter the team name to confirm. Applying the proposal **permanently removes eligible local runs and logs**. Back up the Hub before applying. A budget edit alone does not remove records.

API clients must review the exact `preview_sha256` returned for the selected team, budget and duration. For example, request `GET /v1/teams/pools?preview=1&team=red&usd=5&days=30`. A null digest means the proposal cannot be applied. The corresponding request body for `PUT /v1/teams/pools` is

```json
{"team":"red","owner":"admin@acme.example","usd":5,"days":30,"apply_retention":true,"preview_sha256":"REVIEWED_DIGEST"}
```

This applies once. The Hub checks scope, budget, holds and the reviewed digest again. Refresh the inventory and preview after any change. Team retention and organization-wide run or event schedules are mutually exclusive. Enrolled repositories remain protected against ordinary manual prune and log removal. Reassignment requires reconciliation. The operator remains responsible for inventory completeness.

## Compare team delivery

Select one team in Montrics to compare the selected period through the current time with the preceding period of equal length. The Hub matches signed GitHub deployment records to verified runs by repository, target, environment and risk. It uses current team assignments. Changes to team membership can affect comparisons of earlier work.

Check sample counts alongside delivery time, failures, payment recovery and rework. Missing evidence or an unmatched period can leave the change blank. A blank value does not mean zero failures. Recovery covers associated payment incidents with signed recovery evidence in the same period.

## Configuration

| Variable | Default in image | Meaning |
| --- | --- | --- |
| `PORT` | 47821 | listen port |
| `LOKI_CONTROL_HOST` | 0.0.0.0 | bind address (outside the image: 127.0.0.1) |
| `LOKI_CONTROL_TOKEN` | none (required) | owner bearer token for `/v1/*`; required on a non-loopback bind |
| `LOKI_CONTROL_PUBLIC_URL` | unset | the address people open the Hub on; links the Hub makes use it |
| `LOKI_CONTROL_TLS_CERT`, `LOKI_CONTROL_TLS_KEY` | unset | paths of a certificate and its key (both, PEM): the server itself speaks https |
| `LOKI_CONTROL_DB` | /data/control.db | SQLite path, or a `postgres://` URL (above) |
| `LOKI_CONTROL_REQUIRE_POSTGRES` | unset | Set to `1` to require a PostgreSQL URL naming a host and database. Both charts set it when selecting a database Secret. |
| `LOKI_VERSION_FILE` | /app/VERSION | where `/health` reads the version |
| `LOKI_TENANCY` | unset (on) | `0` turns off organisations, roles, sign-in and scoped API tokens |
| `LOKI_QUEUE` | unset | `control` turns on the work queue (`/v1/queue`) |

## Stopping boxes

The Hub chart has `stopper.enabled` (default false) for a Hub that stops boxes in a cluster, with a service account that can only get, list, patch and delete sandboxes and get and list pods in the boxes namespace. See [runtime.md](runtime.md).

## What the Hub image does not do

It has no `loki` CLI, no engine and no model, so the routes that start, stop,
retry, resume or verify a run on the server's own machine, and Ask, have nothing
to run there. Start runs from a CLI, a queue worker or CI.
