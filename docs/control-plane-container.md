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
checks a table read, recovery state and transaction mode. A missed two-second database
deadline or a read-only session returns 503 and retires the connection. The next query
opens a new one. This does not guarantee write permissions or an upper bound on the time
spent waiting behind other requests.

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

Run `loki audit export --outbound --org acme --db /data/hub.db` with the actual local SQLite path. The JSON lines report gives the scope and retention limits followed by reported `network.decided` events. A destination is an HTTP or HTTPS origin when available. Paths, query parameters and credentials are omitted. Missing or expired observations leave gaps. Use your network controls for traffic enforcement.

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
