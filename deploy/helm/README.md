# Autonomi Loki Mode - Helm Chart

Kubernetes deployment options for the Autonomi Hub and Loki Mode workers.

## Prerequisites

- Kubernetes 1.26+ (1.31+ required for the worker exit-code contract; see "When a worker pod is lost" below)

> This chart has never been installed on a real cluster. Everything below is
> checked by `helm template` and `helm lint` renders and by reading the code it
> runs, not by an install. `deploy/helm/exercise.sh --context NAME` installs it on
> a cluster of yours, in a namespace of its own, and says what it saw (see
> [Trying it on a cluster](#trying-it-on-a-cluster)).
- Helm 3.12+
- Container image `asklokesh/loki-mode` available (Docker Hub or private registry)

To verify the image signature and SBOM before deploying, see
[docs/image-provenance.md](../../docs/image-provenance.md). Images from the first
release after v8.5.2 are signed and carry a CycloneDX SBOM; v8.5.2 and
earlier are not signed.

## Quickstart

```bash
# 1. Create namespace and secret first (recommended)
kubectl create namespace autonomi
kubectl create secret generic autonomi-secrets \
  --namespace autonomi \
  --from-literal=ANTHROPIC_API_KEY=sk-ant-... \
  --from-literal=GITHUB_TOKEN=ghp_...

# 2. Install the chart referencing the secret
helm install autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  --set secrets.existingSecret=autonomi-secrets
```

> **Note:** You can also pass keys inline with `--set secrets.anthropicApiKey=sk-ant-...`,
> but this exposes the key in your shell history and process list. Using a
> pre-created Kubernetes secret (above) is strongly recommended.

## Installation

### From local chart

```bash
helm install autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  --create-namespace \
  -f my-values.yaml
```

### From a release

From the first release after 12.0.0 each GitHub release carries the chart as a
package, with the release's own version and image:

```bash
helm install autonomi \
  https://github.com/asklokesh/loki-mode/releases/download/vX.Y.Z/loki-mode-chart-X.Y.Z.tgz \
  --namespace autonomi --create-namespace \
  --set secrets.existingSecret=autonomi-secrets
```

### Using an existing secret for API keys

Create the secret first:

```bash
kubectl create secret generic autonomi-api-keys \
  --namespace autonomi \
  --from-literal=ANTHROPIC_API_KEY=sk-ant-... \
  --from-literal=OPENAI_API_KEY=sk-... \
  --from-literal=GOOGLE_API_KEY=AI...
```

Then reference it:

```bash
helm install autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  --set secrets.existingSecret=autonomi-api-keys
```

### Control Plane token and storage

The control-plane pod runs the Control Plane (`loki control serve`) and never
runs without a bearer token:

- The token always lives in the chart-owned `<release>-autonomi-control-token`
  Secret, in every mode (including `secrets.existingSecret`, so upgrading an
  existing deployment never leaves workers in CreateContainerConfigError).
  Default: the chart generates a random 32 character token and keeps it stable
  across upgrades (lookup of that Secret, then of the legacy location, the main
  release Secret, which is how an upgrade from an older chart keeps its token).
  `helm install` prints the `kubectl get secret ... | base64 -d` command in
  NOTES.txt; open the UI with `#token=<token>` appended to the URL.
- `secrets.controlToken=<value>` sets your own token.
- `secrets.controlTokenFromExistingSecret=true` (with `secrets.existingSecret`)
  reads the token from your Secret instead: it MUST contain
  `secrets.controlTokenKey` (default `LOKI_CONTROL_TOKEN`) or the pods fail to
  start. Add it with
  `kubectl create secret generic <name> --from-literal=LOKI_CONTROL_TOKEN=$(openssl rand -hex 24)`.
- GitOps and `helm template`: there is no cluster to look up, so a generated
  token changes on every render and rotates on every sync. Under Argo CD, Flux
  or `helm template | kubectl apply`, always set `secrets.controlToken` or use
  `secrets.controlTokenFromExistingSecret=true`. The token Secret carries
  `helm.sh/resource-policy: keep` (survives `helm uninstall`) and
  `argocd.argoproj.io/sync-options: Prune=false` (survives an Argo CD prune);
  the provider-key Secret carries neither.
- `controlplane.replicas` above 1 needs `controlplane.database.existingSecret`,
  a Secret you made that holds `LOKI_CONTROL_DB` (a postgres:// address).
  Without it the render fails: a SQLite file has one writer. With it no pod
  mounts the SQLite claim, and with more than one replica no pod mounts the
  audit claim. While a pod mounts the SQLite claim, or a database is set and the
  pod mounts the audit claim, the Deployment uses the Recreate strategy.
- With a database, what runners send (receipts, event logs, app proof records,
  pictures) is kept as files on the Hub that took the request, and so are the keys
  handed over in Settings and the secrets key that seals them. `persistence.hubFiles.existingClaim` names a
  ReadWriteMany claim that uid 1000 can write to, which every Hub mounts. Set it
  when `controlplane.replicas` is above 1, or each Hub keeps only its own. With
  no claim these files are lost when the pod is replaced. Without a database the
  setting is not used.
- Workers get `LOKI_CONTROL_URL` (the in-release controlplane Service) and the
  same token, so they ship runs to the Control Plane automatically. Workers do
  not inherit `LOKI_CONTROL_HOST`; it is set on the controlplane container only.
- `config.dashboardPort` is a deprecated alias of `config.controlPort`.
- The Control Plane SQLite database is on a volume of its own
  (`persistence.controlDb`, on by default from chart 0.2.0, a PVC mounted at the
  directory of `config.controlDb`), so it outlives a restart and an upgrade. Keep
  one replica; SQLite must not be shared by two pods. With
  `persistence.controlDb.enabled=false` the SQLite file is lost on every restart.
- Every Hub on one database needs the same `LOKI_CONTROL_TOKEN`. A database
  starts empty: the chart moves no runs from the SQLite file into it. Set
  `persistence.controlDb.enabled=false` on a new install, and on an older one
  only once the file is copied, since Helm then deletes the claim and the file in
  it (unless `persistence.controlDb.retainOnUninstall` keeps the claim).

## Install with no network

`deploy/helm/cluster.py` (Python 3, run as `python3 -I`) carries an install across. It is written from the chart and the commands; it has not been run
against a cluster or a registry.

On a computer with a route out (helm and docker), list the images your values render, then make a bundle. Leave `values-airgap.yaml` out here: it
refuses to render until your registry is named, and `load` writes those values for you. Name the platform your nodes run.

```bash
python3 -I deploy/helm/cluster.py images --chart deploy/helm/autonomi -f deploy/helm/autonomi/values-enterprise.yaml --set secrets.existingSecret=loki-control
python3 -I deploy/helm/cluster.py bundle loki-bundle --platform linux/amd64 --chart deploy/helm/autonomi \
  -f deploy/helm/autonomi/values-enterprise.yaml --set secrets.existingSecret=loki-control
```

`--chart` also takes the packaged chart of a release (`loki-mode-chart-X.Y.Z.tgz`). The folder holds the images (`images.tar`), the packaged chart,
the tool itself, `bundle.json` and `SHA256SUMS`. It holds no values file and no secret. Copy your values files (and, for an air-gapped install,
`values-enterprise.yaml` and `values-airgap.yaml`) across with it.

Inside, with docker signed in to your registry:

```bash
python3 -I loki-bundle/cluster.py load loki-bundle --registry registry.example.internal/loki     # checks, loads, pushes, writes mirror-values.yaml
python3 -I loki-bundle/cluster.py check --context NAME --namespace loki --release loki --chart loki-bundle/autonomi-X.Y.Z.tgz \
  -f values-enterprise.yaml -f values-airgap.yaml -f mirror-values.yaml --set secrets.existingSecret=loki-control
```

When `check` sees nothing in the way and was given no `--set`, it ends with the `helm` command to run. With `--set`, as above, it prints no command,
because a value may be a key: run `helm install` with the same arguments you gave `check`.

## Check before an install or an upgrade

```bash
python3 -I deploy/helm/cluster.py check --context NAME --namespace autonomi --release autonomi --chart deploy/helm/autonomi \
  -f my-values.yaml --copy copy-20260101
```

It changes nothing: it reads the cluster, renders with `helm --dry-run=server`, and asks the cluster to try the objects without saving them. It prints
`STOP` for what is in the way (and exits 1), `WARN` for what you should know, and `NOT CHECKED` for what it cannot see. It looks at:

- the Kubernetes version, unknown kinds, your account's permissions, the Secrets and keys the pods name, claims and storage classes;
- what the cluster itself refuses (immutable fields, admission rules). On an upgrade each object the release already has is tried as a merge patch
  from the running manifest to the new one. That is close to what `helm upgrade` sends, not identical;
- for an upgrade: a move to an older chart or Hub image version, a claim or Secret the upgrade would delete, a Hub record that would be left behind (another
  claim or another file on it; another database Secret is a `WARN`, because the addresses are not read), keys kept inside the
  running pod, a changed token, values of the running release that this upgrade would not set, and, with `--copy`, that your copy matches its checksum;
- the cluster's DNS: `STOP` when a NetworkPolicy the chart makes that opens a DNS port does not reach the pods behind `kube-system/kube-dns` (or, without that service,
  `openshift-dns/dns-default`; RKE2's CoreDNS is found too), the address of a `node-local-dns` cache, or another address the nodes give pods to ask (read from each
  kubelet, which needs `get` on `nodes/proxy`; without it that is `NOT CHECKED`). See [Cluster DNS](#cluster-dns).

It cannot read a version from a digest or from a tag that is not one, so it says `NOT CHECKED` when such a Hub image changes. It cannot see whether every node can pull the images, whether NetworkPolicy is enforced, or whether an outside database answers. Your account needs to
read Secrets in the namespace (Helm keeps releases there); `check` prints key names only.

## Cluster DNS

With `security.networkPolicy.enabled=true`, every rule the chart writes for port 53 names the cluster's DNS pods only: those labelled
`k8s-app: kube-dns` in `kube-system`, which is also CoreDNS's label. `values-enterprise.yaml` and `values-airgap.yaml` ask for the same rule with
`- clusterDNS: true` in their egress lists.

If your cluster answers names elsewhere, set `security.networkPolicy.dns`. Its `to` replaces the default and its `port` (53) is the port on the
DNS pod. It also applies to the box gate and to `worker.privateServices`. OpenShift:

```yaml
security:
  networkPolicy:
    dns:
      to:
        - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: openshift-dns}}
          podSelector: {matchLabels: {dns.operator.openshift.io/daemonset-dns: default}}
      port: 5353
```

With a node-local DNS cache, list every address its `-localip` names (in iptables mode that is also the `kube-dns` Service's address,
`10.96.0.10` below) and keep the DNS pods:

```yaml
security:
  networkPolicy:
    dns:
      to:
        - ipBlock: {cidr: 169.254.20.10/32}
        - ipBlock: {cidr: 10.96.0.10/32}
        - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}
          podSelector: {matchLabels: {k8s-app: kube-dns}}
```

Where the nodes give pods a cloud or node address instead (GKE Cloud DNS, AKS LocalDNS), add an `ipBlock` for the address the check names.

An egress list you wrote yourself (`egress`, `workerEgress`, `receiverEgress`) is used as written. Write `- clusterDNS: true` in it to use this setting. The Control Plane chart (`control-plane/`) has no NetworkPolicy.

## Upgrade

Chart 0.3.0 uses `/live` for Hub liveness and `/ready` for readiness. Keep
the Hub image at the chart's application version to get the PostgreSQL
writer check. If you pin an older image, confirm that it serves both paths
before upgrading. For an image without `/live`, keep
`controlplane.probes.liveness.path=/health` until the image upgrade.
Keep the existing database, lease records and queue holds during a rollout.

Chart 0.2.0 changes two defaults. Read this before upgrading from 0.1.0:

- `worker.mode` is `deployment`: worker pods take work from the Hub's queue. It was
  `job`, which ran one `loki start` and took nothing from the Hub. If you use the
  one-build Job, set `worker.mode=job`; a release that sets `worker.spec` without it
  is refused with that message instead of losing the build.
  Leaving job mode also deletes the Job's `/workspace` claim
  (`<release>-autonomi-checkpoints`): copy anything you need from it first.
- `persistence.controlDb.enabled` is `true`. A 0.1.0 install without it kept the
  Hub's record in the pod, so that record ends with the pod the upgrade replaces.
  To keep it, copy it out first: `kubectl cp <controlplane pod>:/home/loki/.loki/control ./control`.

In job mode an upgrade that changes a value or the image starts a new Job, because
Kubernetes does not let a Job's pod be changed.

Run [the check](#check-before-an-install-or-an-upgrade) first. Copy the Hub first ([Back up and restore](#back-up-and-restore)). A new version changes the database when it starts, and `helm rollback` puts back the
manifests only, not the database. A Hub from this version on refuses to start on a store a newer version changed; **13.121.1 and earlier do not check**, and
will start and write to it. Restore the copy before you roll back to one of those.

From this version on, when the first new Hub of a release starts and changes the database, the older Hubs stop, so that they write nothing more, and the
rollout replaces them. Until it does, Kubernetes may start an older one again, and it refuses to start. Earlier versions do not stop: they keep running and
writing until the rollout ends them.

A repository assigned to an organisation before this version keeps its earlier history with that organisation: no record says what was moved. Taking the
repository out returns none of it and holds its open work; deleting that organisation deletes it (the dry run counts it first).

An earlier chart kept the keys handed over in Settings inside the pod, and the new pod cannot read the old one's disk. Copy them out before the upgrade:

```bash
kubectl exec -n autonomi deploy/autonomi-controlplane -- tar -C /home/loki/.loki -cf - secrets keys > hub-keys.tar
```

With several Hubs each pod has its own keys and sealing key, and that command reads one pod. List the pods and copy each into its own file
(`kubectl exec -n autonomi <pod> -- ...`). The copies cannot be merged: put one back and paste the keys it lacks again in Settings.

```bash
helm upgrade autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  -f my-values.yaml
```

After the upgrade, put them back, then delete `hub-keys.tar`, which holds secrets:

```bash
kubectl exec -i -n autonomi deploy/autonomi-controlplane -- sh -c 'd="${LOKI_SECRET_HOME:-$HOME/.loki}"; mkdir -p "$d" && tar -C "$d" -xf -' < hub-keys.tar
```

If the upgrade already ran, paste the keys again in Settings.

## Back up and restore

`bash deploy/helm/exercise.sh --local-private` runs the copy command and a restore pod like the one below on kind. It does not run the steps that
take the files out of the pod and put them back. These steps are for a Hub on the chart's own SQLite claim. With
`controlplane.database.existingSecret`, use your database's dump and restore tools, then run `loki control restore --loaded` with every Hub stopped.

The copy holds the database and, with `--with-keys`, the keys handed over in Settings. It does **not** hold receipts, logs or pictures that runners sent,
proof pages, the keys of connections or of alert senders, the sealing key, or any other kept secret. A restore on a new volume comes back without them,
and `.keys` does not name the missing keys. Keep the volume, or copy those yourself.

Copy the running Hub, take the three files out, and remove them from the volume (`.keys` names the keys handed over in Settings):

```bash
NS=autonomi; HUB=deploy/autonomi-controlplane; DIR=/home/loki/.loki/control; F=copy-$(date +%Y%m%d)
kubectl exec -n $NS $HUB -- env LOKI_CONTROL_URL=http://127.0.0.1:47821 loki control backup $DIR/$F
umask 077 # the files hold the whole Hub: readable by you alone
for f in $F $F.sha256 $F.keys; do kubectl exec -n $NS $HUB -- cat $DIR/$f > $f; done
# remove the pod's copy only when the one here is whole
if [ -s $F.keys ] && [ "$(shasum -a 256 $F | cut -d' ' -f1)" = "$(cat $F.sha256)" ]; then
  kubectl exec -n $NS $HUB -- rm $DIR/$F $DIR/$F.sha256 $DIR/$F.keys
else
  echo "the copy here does not match; the pod's copy is kept"
fi
```

Restore with the Hub stopped, from a pod that mounts its claim (use the image the release runs):

```bash
kubectl scale -n $NS $HUB --replicas=0
kubectl apply -n $NS -f - <<EOF
apiVersion: v1
kind: Pod
metadata: { name: hub-restore }
spec:
  restartPolicy: Never
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: restore
      image: asklokesh/loki-mode:<the release's tag>
      command: ["sleep", "infinity"]
      env: [ { name: LOKI_CONTROL_DB, value: $DIR/control.db }, { name: LOKI_SECRET_HOME, value: $DIR/secret-home } ]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [ { name: db, mountPath: $DIR } ]
  volumes:
    - { name: db, persistentVolumeClaim: { claimName: autonomi-control-db } }
EOF
kubectl wait -n $NS --for=condition=Ready pod/hub-restore
for f in $F $F.sha256 $F.keys; do kubectl exec -i -n $NS hub-restore -- sh -c "cat > /tmp/$f" < $f; done
kubectl exec -n $NS hub-restore -- loki control restore /tmp/$F
kubectl delete -n $NS pod hub-restore
kubectl scale -n $NS $HUB --replicas=1
```

The restored Hub ends every sign-in and token in the copy and starts nothing until a person lifts the stop it names. A copy made with `--with-keys`
brings the handed-over keys back to the volume (`LOKI_SECRET_HOME`); otherwise paste the ones `restore` names again in Settings.

## Uninstall

Take a copy first if you may want the history ([Back up and restore](#back-up-and-restore)); for your own organisation alone, `loki control backup FILE --org ID`
makes a smaller one.

```bash
helm uninstall autonomi --namespace autonomi
```

What is left, and how to remove it:

| Left behind | Remove it with |
| --- | --- |
| The Hub's record (claim `<release>-control-db`), and the audit claim when `persistence.auditLogs.retainOnUninstall=true` | `kubectl delete pvc -n autonomi -l app.kubernetes.io/instance=autonomi`; then check `kubectl get pv`, since a `Retain` storage class keeps the volume |
| The Hub's token Secret `<release>-control-token` | `kubectl delete secret -n autonomi <release>-control-token` |
| The namespace, when the chart made it (`createNamespace`) or you did | `kubectl delete namespace autonomi`, last: it takes the two rows above with it |
| Secrets you made: provider keys, git credential, `existingSecret`, the database address, image pull | `kubectl delete secret`, and revoke the keys where they were issued |
| A Postgres database: every record, and the hashes of its tokens | drop it with your database's tools; the chart never touches it |
| Workers and computers outside the release: a token in their environment or `~/.loki/credentials/hub.json`, run records in `~/.loki` and each checkout's `.loki`, clones under `.loki/queue-items` | stop `loki queue work`, run `loki dashboard connect off`, then delete the folders you do not keep |
| Webhooks and app installs on your code host, audit streams' receivers, copies you took | remove them where they were set up |

Uninstall is not a tenant deletion. To remove one organisation from a Hub that keeps running, keep a copy, then run `loki control tenancy org delete ORG`:
it lists what would go and changes nothing until you add `--confirm ORG`. It also prints what it cannot remove, such as run folders on other machines and earlier copies.

## Configuration

See `values.yaml` for the full list of configurable parameters.

### Key sections

| Section | Description |
|---------|-------------|
| `controlplane` | Dashboard/API Deployment (replicas, resources, probes). Serves traffic. One replica on a SQLite file; more need `controlplane.database.existingSecret`. |
| `worker` | The pods that build. `mode`, `replicas`, `hubQueue`, `autoscaling`, resources; `spec` for job mode, `backoffLimit` and `activeDeadlineSeconds` for job and serverless modes. |
| `persistence` | PVC settings for the job-mode worker `/workspace` volume and the control-plane volumes |
| `ingress` | Ingress with TLS and cert-manager support |
| `config` | Non-secret environment variables (log level, provider, etc.) |
| `secrets` | API keys (or reference an existing secret) |
| `security` | Pod security context, RBAC, network policies |
| `observability` | ServiceMonitor for Prometheus |

> `worker.mode` picks the worker: `deployment` (default, long-running pods running
> `loki queue work` against the Hub queue), `serverless` (a KEDA ScaledJob, one
> `loki queue work --once` per Job) or `job` (one `loki start` build per release).
> Deployment and serverless need `worker.hubQueue.enabled=true` (the
> default) or your own `queue.command`; the render fails otherwise.

## Triggering a build

Start work in the Hub, or put an issue on its queue with `loki queue add
owner/repo#N` and `LOKI_CONTROL_URL` and `LOKI_QUEUE=control` set. A worker pod
takes it, clones the repository and builds it. The worker needs a model key and a
GitHub token in the chart's Secret.

### One build per release (job mode)

With `worker.mode=job` the worker Job runs `loki start` once and takes nothing from
the queue. What it builds is selected by `worker.spec`:

| `worker.spec` value | Behavior |
|---------------------|----------|
| `""` (empty, default) | Codebase-analysis mode: analyze the repo already checked out on the mounted `/workspace` volume. |
| `"docs/prd.md"` (a path) | PRD/spec mode: a path, relative to `/workspace`, to a spec file that already exists on the mounted volume. |
| `"owner/repo#123"` | Issue mode: a GitHub issue reference. Requires a GitHub token in the secret. |

```bash
# Build from a PRD already present on the workspace volume
helm install build1 ./deploy/helm/autonomi \
  --namespace autonomi \
  --set secrets.existingSecret=autonomi-api-keys \
  --set worker.mode=job --set worker.spec="docs/prd.md"

# Build from a GitHub issue
helm install build2 ./deploy/helm/autonomi \
  --namespace autonomi \
  --set secrets.existingSecret=autonomi-api-keys \
  --set worker.mode=job --set worker.spec="owner/repo#123"
```

Each build is a separate release with its own Job and its own ReadWriteOnce
`/workspace` PVC. Run concurrent independent builds as separate releases;
per-Job dynamic claims are future work.

> **Important: the chart does NOT seed `/workspace`.** A fresh PVC is empty. For
> codebase-analysis or PRD modes, the operator must pre-seed the volume (place the
> repo checkout and/or the PRD file on it) before the Job runs. Issue mode is the
> only mode that needs no pre-seeded source, since `loki` resolves the issue from
> GitHub. An init-container that clones the repo is future work, not implemented
> here.

## Running a build for days or weeks

In job and serverless modes, the chart omits the Kubernetes Job deadline by
default. Set `worker.activeDeadlineSeconds=1209600` for a two-week limit across
all attempts, or set it to `0` to remove the limit. A positive limit stops even
a healthy build. Check cluster policy and any separate run, provider or budget
limits. Monitor progress and investigate stalls independently of elapsed time.

Before upgrading, check for a saved value of `86400` from older releases.
An explicit value still applies. With the same image and other values, removing
that old default preserves the batch Job name. Changing the image or other
settings can replace the Job, so plan upgrades around running builds.

Keep `persistence.checkpoints.enabled=true` for a batch Job and verify that
the replacement pod can mount the same claim. This preserves files. Restarting
the Job command does not by itself guarantee continuation at the last step.
Queue workers need the Hub's persistent record for recovery.

## When a worker pod is lost

**Job mode** (`worker.mode=job`). The worker is a run-to-completion
batch Job with `restartPolicy: Never`, `backoffLimit` (default 6)
and a `podFailurePolicy`. The
worker env sets `LOKI_DURABLE_STATE=1`, which makes `loki start` exit `20` on any
deterministic failure (`loki-ts/src/engine10/output.ts`, `exitCodeOf`).

- **Crash** (any other nonzero exit or SIGKILL): the Job starts a fresh pod, which
  mounts the same `/workspace` PVC, so it sees the same checkout and `.loki` run
  folder. Counts against `backoffLimit`.
- **Deterministic failure** (exit `20`): `podFailurePolicy` fails the Job at once,
  with no retries.
- **Pod disruption** (eviction, preemption, node drain): the `DisruptionTarget`
  condition is `Ignore`d, so it does not count against `backoffLimit`.

**Deployment and serverless modes.** Workers run `loki queue work` against the
Hub's queue and keep nothing on a volume (`/workspace` is an `emptyDir`). When a
worker pod is lost, its lease on the Hub expires, the item is leased again by
another worker, and the run starts again from what the Hub recorded for it. The
serverless ScaledJob carries the same `podFailurePolicy` as the job-mode Job.

### Requirements and caveats (honest scope)

- **Kubernetes 1.31+** is required for the exit-code contract: `podFailurePolicy`
  is stable in 1.31+. On older clusters the Job still runs, but the platform
  cannot distinguish a terminal failure (exit 20) from a retryable crash, so a
  deterministic failure would burn the whole `backoffLimit`.
- **Empty PVC on fresh install:** the chart does not clone the repo or place the
  PRD. Pre-seed `/workspace`, or use an issue ref. See "Triggering a build".
- **A Job's `spec.template` is immutable.** Changing the image, resources,
  `worker.spec` or environment changes the generated Job name. Wait for the build
  to finish or use a separate release with its own workspace.
- **Single build per release:** one Job plus one ReadWriteOnce `/workspace` PVC.
  Concurrent independent builds need separate releases; per-Job dynamic claims are
  future work.
- **Worker logs are not shipped anywhere by the chart.** The run record the Hub
  receives is the durable copy; full SIEM ingestion is not built.

## Production Deployment

```bash
helm install autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  --create-namespace \
  -f deploy/helm/autonomi/values-production.yaml \
  --set secrets.existingSecret=autonomi-api-keys
```

Production values include:
- 1 control plane replica (a SQLite file has one writer; more need `controlplane.database.existingSecret`)
- Larger resource limits
- Network policies enabled
- Audit logging at WARNING level

The worker is a run-to-completion Job, not a scaled service: each `helm install`
release runs exactly one build to completion. There are no worker replicas and no
worker autoscaling. To run more builds, run more Jobs via separate releases (see
"Triggering a build" below). The worker `resources` requests/limits are still
worth raising for production-sized builds.

## values-ha.yaml (not high availability)

```bash
helm install autonomi ./deploy/helm/autonomi \
  --namespace autonomi \
  --create-namespace \
  -f deploy/helm/autonomi/values-production.yaml \
  -f deploy/helm/autonomi/values-ha.yaml \
  --set secrets.existingSecret=autonomi-api-keys
```

Despite its name, `values-ha.yaml` does not make the Hub highly available: it
keeps the store on one SQLite file with one writer. What the file does today:
- runs three workers, spread over nodes where that is possible, so a lost node
  takes one worker and its item is started again by another;
- keeps `controlplane.replicas: 1`;
- adds a required pod anti-affinity for the control plane, which has no effect
  with one replica;
- enlarges the Hub's data and audit volumes, turns on the NetworkPolicy
  and keeps RBAC on (already the default);
- adds a PodDisruptionBudget with `minAvailable: 1`. With one replica that
  blocks every voluntary eviction of the Control Plane pod, so a node drain
  waits until you delete the PDB or the pod yourself.

Raising `controlplane.replicas` above 1 needs
`controlplane.database.existingSecret`, a Secret that holds `LOKI_CONTROL_DB`;
without it the render fails, as each pod would write or hold its own SQLite
store. With it no pod mounts the SQLite claim or, above one replica, the audit
claim. Every Hub on one database needs the same `LOKI_CONTROL_TOKEN`.

The job-mode worker is not made "highly available" by replicas: it is a single
run-to-completion Job over one ReadWriteOnce `/workspace` PVC (see "When a worker
pod is lost" above). For many builds use `worker.mode=deployment` or `serverless`,
where the Hub queue's leases hand a lost worker's item to another worker.

## Testing

```bash
helm test autonomi --namespace autonomi
```

This runs one test pod, `<release>-autonomi-test-controlplane-health`
(`templates/tests/test-controlplane-health.yaml`): it requests the readiness
path (`/ready`) on the control-plane Service and retries for a minute.

## Trying it on a cluster

```bash
deploy/helm/exercise.sh --context NAME                          # install, use, upgrade, remove
deploy/helm/exercise.sh --context NAME --from OLD-CHART.tgz     # start from an earlier chart
deploy/helm/exercise.sh --context NAME --issue owner/repo#N --secret-env keys.env   # and one real build, which costs money
```

It makes a namespace of its own in the context you name, and removes it at the end. It installs the chart with its default
values, checks that a worker pod runs, records a run in the Hub, upgrades, and reads the run back. When KEDA is in the cluster
it queues three made-up items and counts the worker pods as they come and go; those pods only sleep, so no model is used. With
`--issue` a worker pod builds a real issue and the script looks for the run's receipt. Each step prints PASS, FAIL or SKIP and
what it saw.

The script itself is tested against a real Hub with a stand-in for the cluster. Nobody has run it on a real cluster yet.

## Architecture

```
+------------------+       +-------------------------+
|    Ingress       |------>|  Control Plane          |
|  (optional TLS)  |       |  Deployment (serves      |
+------------------+       |  traffic, 1 replica)    |
                           |  Control Plane   : 47821  |
                           +-------------------------+
                                    |
                                    | (durable audit volume)
                                    v
                           +-------------------------+
                           |  Audit Logs PVC         |
                           |  control-plane          |
                           |  hash-chain (tamper-     |
                           |  evident) JSONL          |
                           +-------------------------+


  Worker (one build per release):

  +---------------------------------------------------+
  |  Worker, job mode -- batch/v1 Job                 |
  |  command: loki start [worker.spec]                |
  |  restartPolicy: Never  backoffLimit: 6 (default)  |
  |  Optional Job deadline, off by default            |
  |                                                   |
  |  podFailurePolicy:                                |
  |    exit 20  -> FailJob now (terminal, no retry)   |
  |    disruption -> Ignore (not counted)             |
  |    other nonzero / SIGKILL -> retry               |
  +---------------------------------------------------+
                        |
                        | mounts WORKDIR /workspace
                        v
  +---------------------------------------------------+
  |  /workspace PVC (ReadWriteOnce, job mode only)    |
  |  the checkout and its .loki run folder; a retried |
  |  pod mounts the same volume.                      |
  +---------------------------------------------------+
```

## Operator runbook

The sections above cover installing and configuring. This one covers the things
you need when something is wrong or when you are handing the deployment to
somebody else.

### Is this release actually healthy

`helm install` succeeding means Kubernetes accepted the manifests. It does not
mean the control plane came up or can answer a request. To check that:

```bash
helm test <release> -n <namespace>
```

The test pod probes the control-plane Service on the same readiness path the
kubelet uses, and retries for a minute so a slow cold start is not reported as
a failure. A failed test pod is deliberately **kept** so you can read its logs:

```bash
kubectl logs -n <namespace> <release>-autonomi-test-controlplane-health
```

### Rollback

```bash
helm history <release> -n <namespace>          # find the last good REVISION
helm rollback <release> <REVISION> -n <namespace>
```

Rollback reverts the manifests. It does **not** revert data on the PVCs, so a
migration that changed on-disk state is not undone by rolling back the chart.

### What the volumes hold, and what happens on uninstall

| Volume | Holds | Deleted on `helm uninstall`? |
| --- | --- | --- |
| `<release>-control-db` | the Hub's record: runs, events, verdicts and the queue | No, unless `persistence.controlDb.retainOnUninstall=false` |
| `<release>-audit-logs` | the audit trail | **Yes, unless `persistence.auditLogs.retainOnUninstall=true`** |
| `<release>-checkpoints` | job mode only: the checkout and its `.loki` run folder | Yes |

The audit PVC default matches the chart's historical behaviour. If your
retention policy requires the audit trail to outlive the release, set:

```yaml
persistence:
  auditLogs:
    retainOnUninstall: true
```

With that set the PVC survives uninstall and you delete it deliberately:

```bash
kubectl delete pvc -n <namespace> <release>-autonomi-audit-logs
```

Back up before an uninstall you are unsure about:

```bash
kubectl exec -n <namespace> deploy/<release>-autonomi-controlplane -- \
  tar czf - -C /home/loki/.loki/dashboard audit > audit-backup-$(date +%Y%m%d).tgz
```

### A pod will not start

Work outward from the pod, not from the chart:

```bash
kubectl get pods -n <namespace>                       # phase and restart count
kubectl describe pod -n <namespace> <pod>             # events: image pull, scheduling, probes
kubectl logs -n <namespace> <pod> --previous          # the crash before the restart
```

Three failures account for most cases:

- **`ImagePullBackOff`** - `image.repository`/`tag` wrong, or the registry needs
  `imagePullSecrets`.
- **`CreateContainerConfigError`** - a referenced Secret or ConfigMap does not
  exist yet. The chart does not create your provider secret; see Quickstart.
- **Readiness never passes** - the control plane is up but not answering on
  `controlplane.probes.readiness.path`. Port-forward and check by hand:
  `kubectl port-forward -n <ns> svc/<release>-autonomi-controlplane 47821:47821`
  then `curl localhost:47821/ready` (the Service maps service.port, 47821 by default, to the Control Plane port).

### No builds are being picked up

If the control plane is healthy but nothing progresses, check that a worker
exists at all:

```bash
kubectl get pods -n <namespace> -l app.kubernetes.io/component=worker
kubectl get scaledjob,scaledobject -n <namespace>     # if keda.enabled
```

`worker.mode` selects which worker resource renders (`job`, `deployment`, or
`serverless`). An invalid value is now rejected at install time by
`values.schema.json`, but a release installed before that schema existed may be
running with no worker at all and no error anywhere.

### Scaling

- `worker.mode=deployment` scales via the HPA (`worker.autoscaling`).
- `keda.enabled=true` scales on queue depth via KEDA; `keda.triggers` defines
  the source, and `maxReplicaCount` bounds it. With the Hub queue on
  (`worker.hubQueue.scaleOnQueued`, default true) the chart adds a metrics-api
  trigger on `GET /v1/queue/stats`, field `workers_wanted`: items queued or being
  built, so a pod is not taken away from an item it is working on. In deployment
  mode with `keda.minReplicaCount=0` the workers leave together when nothing is
  left; with 1 or more, scaling in may stop a busy pod, whose item is started
  again by another. `worker.hubQueue.statsTokenSecret` (`name`
  and `key`) gives KEDA its own token; left empty, KEDA uses the worker token as
  before. From v11.237.0 the Hub serves that route to a token with the
  `queue:stats` scope: create one with `--role worker` (it holds only
  `queue:work` and `queue:stats`) and it gets the three depth figures. Older Hubs
  serve the route to the owner token only, so a narrower token gets a 401 there
  and KEDA does not scale.

### Webhook receiver (optional)

`receiver.enabled=true` (off by default) runs `autonomy/trigger-server.py` as
a Deployment and ClusterIP Service. A GitHub `issues` delivery becomes a
`start` item on this release's Hub queue, and the workers run it with `--pr`;
every other trigger source still runs inside the receiver pod and fails there,
so subscribe the webhook to Issues only. The receiver holds the webhook secret
(`receiver.webhookSecret`) and an intake-role API token
(`receiver.tokenSecret`; `loki enterprise token create <name> --org <org>
--role intake`), which may add queue items for its organisation's
repositories and nothing else. It never mounts the owner token, a model key or
a GitHub token. The render fails without the Hub queue (`worker.mode`
deployment or serverless with `worker.hubQueue.enabled`), without
`controlplane.tenancy=true` (the Hub accepts API tokens only with tenancy on),
or without either secret name. Expose `/webhook` through your own Ingress with
TLS. Rendered with `helm template` only; never installed on a real cluster.

### Worker sandbox and network

- Every worker pod runs non-root with seccomp `RuntimeDefault`, no privilege
  escalation and all capabilities dropped (the settings Pod Security
  `restricted` asks for; the chart does not label the namespace). The same pod
  context applies to the Control Plane. The worker root filesystem stays
  writable: which paths the worker writes outside `/workspace` has not been
  checked, so a read-only root is not offered for the worker yet.
- `worker.runtimeClassName` (empty by default) selects a RuntimeClass your
  cluster already has, such as `gvisor` or `kata`. The chart does not install
  the runtime; a missing class leaves the pods unschedulable rather than
  falling back to runc.
- `worker.resources` sets the worker requests and limits.
- With `security.networkPolicy.enabled=true` and `workerEgress` empty, worker
  egress is denied except the cluster's DNS, the Hub, and TCP 443 to public addresses (the
  model provider and the git host). A NetworkPolicy matches addresses, not host
  names, so pin exact hosts with an egress proxy and your own `workerEgress`.
- `pdb` keeps a minimum available during voluntary disruptions such as node
  drains. It does not protect against a node failing outright.

## Install profiles: enterprise and air-gapped

The enterprise profile runs a Hub in a private network. The other profiles
extend it. The separate `values-ha.yaml` preset scales workers around a single Hub.

| File | For |
| --- | --- |
| `values-enterprise.yaml` | A Control Plane inside your own network that keeps its data and is not open |
| `values-enterprise-ha.yaml` | Layered on the enterprise file for multiple Hubs on external PostgreSQL |
| `values-airgap.yaml` | Layered on the enterprise file, for a site with no route to the internet |

```bash
kubectl create secret generic loki-control -n loki \
  --from-literal=LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
helm install loki ./deploy/helm/autonomi -n loki \
  -f deploy/helm/autonomi/values-enterprise.yaml \
  --set secrets.existingSecret=loki-control
```

What the enterprise profile gives you. Items marked (refused) fail the render
when a value breaks them (`autonomi.profile.preflight` in
`templates/_helpers.tpl`); where an item names a `profile.allow` value, setting
it to true turns off that one guarantee on purpose, as a recorded exception.
Items not marked are what the profile sets, and a later values file can change
them without a refusal.

- (refused) The owner token comes from your existing Secret
  (`secrets.controlTokenFromExistingSecret=true`). Setting `secrets.controlToken`
  or any provider key as a value fails the render, and so does an entry in
  `controlplane.extraEnv`, `worker.extraEnv`, `queue.extraEnv` or
  `workspace.initClone.extraEnv` that carries a literal `value` and is named the
  control token key or ends in `_TOKEN`, `_API_KEY`, `_SECRET`, `_PASSWORD` or
  `_KEY` (`valueFrom` is allowed). Free text the chart passes through (pod
  annotations, `queue.command`) is not inspected: do not put a credential there.
- (refused) Persistence on: a PersistentVolumeClaim for the SQLite store, mounted at the
  directory of `config.controlDb`. With `controlplane.database.existingSecret`
  set this rule and the next do not apply.
- (refused) One replica with the Recreate strategy. SQLite is single-writer; a render
  with `controlplane.replicas` above 1 and no database Secret fails with a message
  saying so (in every profile, not only this one). That is a render-time guard:
  scaling by hand (`kubectl scale`) is not prevented by the chart. The profile
  sets the store claim to `ReadWriteOncePod` as the runtime guard, so a second
  pod cannot mount it; that access mode needs CSI volumes (stable in Kubernetes
  1.29). On storage that is not CSI, set
  `persistence.controlDb.accessMode=ReadWriteOnce`, which still lets two pods
  on one node mount the store.
- (refused) No Ingress (`ingress.enabled=false`).
- (refused, `profile.allow.loadBalancer`, `profile.allow.nodePort`) The Service
  is not LoadBalancer or NodePort.
- (refused, `profile.allow.networkPolicyOff`) A NetworkPolicy is on. As set by
  the profile it admits only pods in the release namespace
  (`security.networkPolicy.ingressFrom`) and lets the Control Plane reach only
  the cluster's DNS ([Cluster DNS](#cluster-dns)) and that namespace; those rules are not
  themselves refused if you change them.
- (refused, `profile.allow.writableRootFilesystem`) A read-only root filesystem
  for the Control Plane container only (`controlplane.containerSecurityContext`),
  with disk-backed emptyDirs at `/tmp` and `/home/loki`
  (`controlplane.writableDirs`, `controlplane.writableDirSizeLimit`).
- (refused, `profile.allow.runAsRoot`) Non-root: `security.podSecurityContext.runAsNonRoot`
  true, not undone by the container. All capabilities dropped and seccomp
  RuntimeDefault are set, not refused.
- (refused, no override) The store directory is not also one of the emptyDirs
  (`config.controlDb=/tmp/control.db` would put the store off its volume).
- Resource requests and limits, and liveness and readiness probes on the
  Control Plane's own routes. `/live` checks the process and `/ready` queries the store.
- Organisations are on by default; `controlplane.tenancy` sets `LOKI_TENANCY=1` as well.
  On an already-running, loopback-only Hub whose dedicated database has lost
  all tenancy relations, temporary compatibility allows a loopback socket
  peer with the machine-owner bearer to ingest the first event of a fresh
  standalone run. It creates a run and Change with no organisation
  and leaves existing source timestamps intact. Partial or shadowed schemas
  fail closed. This mode grants no access. Restore the tenancy schema and
  its repository mappings so normal restamping can assign organisations.
  Startup schema repair is independent of this fallback.
- No Kubernetes API token in the Control Plane pod
  (`controlplane.automountServiceAccountToken=false`) and no Role
  (`security.rbac.enabled=false`): the Control Plane never calls the API.
- No worker (`worker.enabled=false`): runs are made where Loki runs and ship
  here. The unused dashboard audit volume is off; the Control Plane's audit is
  the `audit` table in the store.
- Documented backup and restore commands (in `values-enterprise.yaml`) that use
  `loki control backup` and `loki control restore`, never a raw copy of the open file.

The air-gapped profile refuses to render until `airgap.registry` is set and
every image the chart renders (`image`, the `helm test` probe `tests.image`,
and `workspace.initClone.image` when the init clone is on) is under it and
pinned by digest (`image.digest`). It also refuses to render without the
enterprise file, without `config.airgap` (every switch that turns off
nonessential outbound traffic; exception `profile.allow.nonessentialTraffic`),
without the NetworkPolicy (`profile.allow.networkPolicyOff`), or with an
`config.otelEndpoint` or init-clone repository whose host is
not in `airgap.allowedHosts` or below an entry (`profile.allow.unlistedHosts`). [docs/air-gapped.md](../../docs/air-gapped.md)
lists every outbound reach and what the profile does about each.

What this is and is not:

- By default this chart runs one Control Plane on a SQLite file, persistence on.
  Several on one Postgres database: set `controlplane.database.existingSecret` and
  `controlplane.replicas`, as in the Hub chart, docs/control-plane-container.md.
- Rendered and linted (`helm lint`, `helm template`, the legs in
  `tests/min/docker-and-zip-sources.sh`), not installed on a real cluster. The
  read-only root filesystem was derived from what `loki control serve` writes
  on a development machine, not from running this image read-only; if the pod
  fails with a read-only file system error, set
  `controlplane.containerSecurityContext.readOnlyRootFilesystem=false` and
  report it.
- `deploy/helm/control-plane` (the standalone Control Plane chart) has no
  profile; these files are for `deploy/helm/autonomi`.

## Replicated enterprise Hub

Use this overlay for a **new** installation. Render without contacting a cluster.

```bash
chart=deploy/helm/autonomi
helm template factory "$chart" --namespace factory \
  -f "$chart/values-enterprise.yaml" -f "$chart/values-enterprise-ha.yaml" \
  --set secrets.existingSecret=hub-auth \
  --set controlplane.database.existingSecret=hub-db
```

```text
Users and CI -> company gateway -> internal Service -> three Hub replicas
                                                         |
Independent workers <------ claim and renew via Hub API   |
                                                         v
                                    shared PostgreSQL writer and queue
```

- Supply `hub-auth` with the same `LOKI_CONTROL_TOKEN` for all Hubs and
  `hub-db` with `LOKI_CONTROL_DB` naming one PostgreSQL writer endpoint and database.
  Use distinct Secrets. The replicated profile reads the owner key alone
  from the first Secret. Set `secrets.controlTokenKey` for another key name.
  Before an upgrade, move any other intentional Hub configuration previously
  imported from that Secret to explicit `controlplane.extraEnv[].valueFrom`
  references. Keep provider credentials off the Hub. Both charts set
  `LOKI_CONTROL_REQUIRE_POSTGRES=1` for a configured database. File paths,
  blank values and URLs without a host or database prevent startup.
- Configure your gateway, TLS and network policies. The inherited defaults admit
  same-namespace clients and permit DNS and same-namespace outbound traffic.
  For an external database add its actual destination and port to
  `security.networkPolicy.egress`, keeping `- clusterDNS: true`. Restrict
  `ingressFrom` to the gateway and worker sources. Verify enforcement in the cluster.
- Connect [separately managed workers](#worker-only-install) with scoped worker tokens, `LOKI_CONTROL_URL`,
  `LOKI_QUEUE=control` and `loki queue work`. Without workers, requests wait.
  Workers handle repository access and model sessions. A retry can repeat work.
  Check existing pull requests, deploy records and external effects before retrying.
  See [runtime boundaries](../../docs/runtime.md) for session isolation limits.
- This overlay uses three Hubs, advisory node and zone spread, and a budget of
  one voluntary disruption. Provide capacity for one extra pod during rolling
  updates. A budget does not protect against node loss. The chart does not
  provision a database, elect a primary, replicate local files or guarantee uptime.
- Use `/live` for liveness and `/ready` to route requests. On PostgreSQL, readiness
  checks the expected database name, a table read, transaction mode, recovery state
  and insert and update privileges on sources and, when enabled, queue items.
  The database probe has a two-second deadline. A failed check discards the session. The next query must
  reconnect. Other requests may still block the process. Test a real write
  separately. Do not automatically repeat a write with unknown commit status.

A Hub joining a PostgreSQL installation leaves existing worker deadlines intact.
During a rollout, drain older Hubs that reset deadlines on startup. A shared
writer address still needs external fencing, replication and promotion. Two
writable databases with the same name can both pass readiness. A missing
synchronous standby can block commits even when a read probe succeeds.

### Rehearse a writer interruption locally

Use a source checkout with the control plane dependencies already installed.
Run as an unprivileged user with Python 3.9+, Bun and PostgreSQL 15 server and
client tools on PATH. This local mode ignores cluster contexts and existing
database connections. It needs free loopback ports and temporary disk space.

```bash
(cd packages/control-plane && bun run build:server)
bash deploy/helm/exercise.sh --local-failover --jobs 32 --recovery-seconds 15
```

Choose 5 to 500 jobs and a 1 to 120 second recovery budget before the run.
The exercise starts two Hubs, a fresh writer and a named synchronous replica.
Three assignments are active when it stops one Hub and the writer. It checks
that the surviving Hub rejects a read-only replica, promotes the replica only
after the old writer has stopped, and times recovery through an acknowledged
completion. The deadline includes the interruption and the checks before that
completion. Backup and restore to a third database are timed separately.

The exercise uses enrolled workers in two logical regions on one host.
Each lease and completion needs an attributable worker receipt. Dispatch
using the machine owner's credential cannot count. The exercise requires
every ordinary job to finish once, one uncertain order
to remain held for a receipt, and matching queue and audit rows after restore.
A competing worker tests the expired assignment and the previous holder must
lose write access to it. On the restored copy, a separate task checks team
membership of a repository, revokes its worker during a lease and requires a
replacement to complete that task once after expiry. The original installation
must stay unchanged. This task is separate from the requested job count.
The enterprise run supplies a private audit path to the database exercise.
It compares the per-item actor, role, epoch and action with the expected
assignment history. The retained report includes the audit digest, regional
job counts, number of leases and completions, recovery time and separate
backup restoration time. This does not measure cross-region availability.
The last JSON line reports results on success.
A failure exits nonzero. All database processes and Hubs are temporary.

### Rehearse a lost node on a cluster

The same command with `--kind` runs on real clusters that it makes and removes: the Hub image from `deploy/hub/Dockerfile`, the chart in
`deploy/helm/control-plane` with two Hubs, a PostgreSQL writer with a synchronous standby, and four regional clients in pods.

```bash
(cd packages/control-plane && bun install --frozen-lockfile) && (cd loki-ts && bun install --frozen-lockfile)
bash deploy/helm/exercise.sh --local-failover --kind
```

It needs Docker, kind, kubectl, helm and Bun, and takes a few minutes. It stops the node that holds one Hub and the writer while
assignments are active, promotes the standby, moves the `pg-writer` Service to it (the operator's two steps), takes a dump while work is under
way, loads it into a second cluster, runs `loki control restore --loaded`, lifts the stop and finishes the queue there. The limits are printed
before anything starts and the run ends with a table of what was measured against them. `--recovery-seconds` sets the downtime limit (120),
which is measured as the longest gap any one client saw between acknowledged writes.

The clients speak the worker protocol and run no model and no repository work. Regions are labels on one machine, so nothing here measures
availability across regions. The dump is taken after the failover, so the run says nothing about the age of a scheduled backup. Jobs that were
queued or leased in the dump run again in the second installation, which is not told what the first one finished later.

### Rehearse a company installation locally

Use a clean checkout with the CLI and Hub already built, the GitHub App and UI
dependencies present, and Redis, PostgreSQL (server and client tools), Bun,
Node and npm on PATH. Include Git, Python 3 with pytest, Go, Cargo, Perl, Ruby,
curl, tar, jq, OpenSSL and shasum. For a versioned PostgreSQL installation
expose its bin directory only to this command. No running database is needed.
Use an installed Chrome or Chromium. Set `LOKI_UI_BROWSER` when it is outside the standard system paths. Browser coverage is required.
Run inside an isolated environment with outbound traffic disabled and loopback
enabled. The rehearsal uses a fresh home directory and ignores your usual
cluster context and database configuration.

```bash
bash deploy/helm/exercise.sh --local-enterprise --stand-alone --jobs 32 --recovery-seconds 15
```

Use `--report-dir /absolute/private-parent/rehearsal-report` to retain a
sanitized `report.json`. Post-release mode requires this option. Standalone
rehearsals can omit it. The directory must be new, outside the checkout,
and under an existing parent owned by you and protected from other writers.
The launcher keeps a private copy of the assessor, suite roster, release
reader, group reader and launcher from the starting Git revision. The
report's `review` field records that revision and the ordered SHA-256
digest of those inputs. The group reader runs with the engine from the
detached build. Before crediting the result, the assessor compares the
selected files in both source trees with the launch copy and reopens both
builds. The last cleanup step reads only the sealed report. A change to
the review inputs or an interrupted cleanup can leave the run unconfirmed.
These local checks do not establish independent custody.

The report updates at leg boundaries. It retains timestamps, exit and
interruption state, FAIL and SKIP counts for readable bounded logs,
executable identities, receipt digests, paired decision markers and a
bounded assessor summary when available. On a complete roster it also keeps
the six original suite receipt fields and their file digest. These records
describe this run only. They never backfill a missing pre-publication check.
The summary includes allowlisted trace digests, optional host check IDs and
the first blocked lifecycle stage. Its `coverage` records the managed local
worktree, substitute model and package checks, the source of the prior
charge and a Hub restart with the original worker credential. A separate
owner process checks the committed result after the worker exits and both
signing keys are removed. A distinct local scenario forks the Hub database
after the signed intent and before the worker commits. It retires the worker,
expires the isolated lease and requires the Hub to hold uncertain effects.
Only the machine owner can settle against the original output, receiver and
review. The assessor compares both snapshots to the original item and rejects
a second drive or worker finish. The summary retains only their digests.
The fork cannot authorize delivery or establish distributed failover.
A complete assessment
requires `collector_confirmed` and a successful exit. If the collector
cannot confirm an otherwise successful assessment it records
`retained_assessment_unconfirmed`. When the assessment is unavailable,
see the top-level `retention_blocker` and the individual leg results.
For a linked run, `observation_timing` retains the available intake, engine,
observer and learning intervals. Missing durations stay null. No provider
price is inferred from a local substitute. Raw logs, report inputs,
credentials and user data remain in temporary storage. The report holds its result until run-owned cleanup completes. Cleanup failure yields `HOLD` and `cleanup_failed` and preserves the original evidence hashes. A failed export or a changed checkpoint prevents a successful final result.
A forced kill can leave the latest checkpoint marked running or cleanup pending.
Keep the final report digest printed on stderr with the run exit and independently
reviewed package pins. The digest detects later changes. It cannot establish who
performed the run or substitute for custody of the package evidence.

For either mode, set `RV_PREINSTALLED_ROOT` to a local directory already
containing `4.0.16/node_modules`, `2.1.9/node_modules` and
`5.1.0/node_modules` with the exact Vitest version and runnable dependency
tree in each. The preflight names each missing or unusable version and
records it in the retained report when enabled. It stages local trees
without installing packages. `--full-suite` remains an alias.

This mode rebuilds the candidate in a detached checkout using matching
local Bun dependencies, then runs the 49 base suites, 19 mandatory named
supplemental fixture checks, the linked cancellation exercise and database
failover. The base suite count excludes the supplemental checks. The assessor
also requires named evidence from the base suites, including the ordinary
paired Hub goal path and the CLI's read-only receiver plan. A base suite pass
alone cannot replace a missing named result. The delivery suite requires the
real PostgreSQL adapter to conform against its own temporary, authenticated
loopback cluster. It constructs the address locally and ignores inherited
database URLs. It compares source and build
identities before and after. Its synthetic company has 100 users, 24
organizations, 48 teams and 300 repositories on a simulated GitHub Enterprise
API. The planned permission check compares each of 112 scoped session lists
(100 primary and 12 secondary) with all 300 registered repositories. That
makes 33,600 visibility decisions derived from lists. It also requests each
repository's run twice, once as its operator and once as a foreign operator.
The assessor reconstructs both sets of expected results and compares the
digest with the retained Hub audit. These are simulated access checks.
Readiness starts unknown for all 300 repositories. Each organization
operator must be able to read their own readiness list and must be denied
another organization's list. Company access needs a separate grant. One
authorized inspection must retain the exact manifest revision, scope grant
and command hint for issue #8. This leaves 299 manifests unread. No
repository has earned runnable status from that inspection. All 300 still
need a separate build and test result.

The combined report's `repository_coverage` keeps the readiness denominators
separate from lifecycle evidence. The 300 registered repositories are the
tenancy inventory. The one retained inspection records a static manifest at
an exact revision and installation. The other 299 manifests are unread.
Runnable readiness remains unread for all 300; the rehearsal's targeted
checks do not populate the readiness inventory. An unread repository has
no confirmed build or test result.

The path entries describe only corroborated fixtures. Issue #7 is a held
verification control. The held and rebuilt merge group is a separate
sandbox check on the same repository. Issue #8 follows one writer and one
read-only receiver in the same simulated installation through the original
request, local serving, repair and signed observation. The separate
two-writer control identifies both protected repositories and their exact
preview and staging deployments. Neither that control nor the cancellation
and payment fixtures can supply a missing step for issue #8. Entries stay
unavailable when their own evidence is missing. The report retains no
checkout paths, keys, request bodies or operator identities in this section.

Wrong approvals and wrong holds need separately adjudicated incorrect and
correct decision cohorts, respectively. This exercise does not establish
either denominator or the number of undecided cases. They remain
unavailable even when every local fixture passes.

The Hub runtime check starts an isolated copy of the rebuilt server using the
container layout. It compares the files returned over loopback with the
rebuilt UI and records SHA-256 digests for the UI, server and PostgreSQL
worker. The assessor independently reads the rebuilt files. Two identical
claims about different files still fail. This check uses SQLite. The separate
Hub PostgreSQL fixture exercises eight named application paths and accounts
for its SQLite-only omissions. The broader supplemental runtime fixtures
record their PostgreSQL, box isolation, Kubernetes isolation and chart
omissions separately. The linked business request below uses the in-process
Hub on the same source revision.

Issue #7 is a negative verification control. It must stay unproven, with a
distinct image-unavailable block. Issue #8 exercises a separate authorized
request. The worker must lease that item and retain a signed claim after
an authenticated heartbeat. The business requester owns the metric. A
local Hub owner accepts the assignment, reviews the actual plan and
approves the displayed revision. Each handoff preserves the checkout,
request, lease and success agreement. A lost reply before the first
execution can recover the same watch. A consumed execution cannot replay.
The request also includes one read-only receiving repository. The proof
must reopen both checkouts, preserve their ordered heads and show the same
receiver contract in the reviewed archive, serving process, failed outcome
and observed recovery. A second writable repository needs its own grant and
delivery evidence. The grant for issue #8 always leaves that receiver read-only.

A separate Hub request authorizes two writers. Each installed archive must
supply its approved order rule. The offline interpreter reads those files as
data and keeps separate payment and fulfillment ledgers. The assessment
requires all of the following on the original pair of order IDs.

1. An interruption after the refund leaves an unacknowledged cancellation.
   While fulfillment still lists both orders as ready, try to ship each one
   through the staged dispatch endpoint. The pending cancellation must
   refuse A with its exact occurrence ID. B must ship once. A generic
   failure, an unavailable service or a zero shipment counter is insufficient.
2. Another process must finish the cancellation without another refund.
   Retrying both dispatches after restart and after correction must return
   the original decisions. A has one refund of 302 minor units and no
   shipment. B is paid in full and still has exactly one shipment.
3. Both services answer health checks, but the recorded payment of 301
   conflicts with the settlement of 302. The customer check must hold promotion.
4. Only the original owner action can authorize that specific local correction.
   Losing its reply and reopening the stores must retain one effect.
5. A fresh signed window must see both orders on both exact installations.
   The Learning record must name the approved heads and that recovered window.

The reader compares the signed samples with the archived rules, original
deployment receipts and nine retained SQLite files. They cover both services
at interruption, after dispatch while acknowledgment is pending, after
replay and after correction, plus the record of the correction itself. A pass would cover the local model
of the two services. The observer runs under a separate fixture key in the
same environment. Independent customer assessment, host enforcement and
live settlement remain separate requirements.

A separate paired preview uses the ordinary Hub goal workflow with one
writable repository and one read-only receiver. The owner must install
the receiver independently. The assessor reopens the signed terminal
result, protected archive, both installation histories, the two observation
windows and the SQLite order after a simulated lost reply. The same request
must show a miss, one authorized adjustment and a fresh recovery. Only the
primary may change. The two fixture keys represent separate roles within
one simulation. The access denial remains a fixture report. This control
cannot stand in for issue 8, the two-writer case or a customer pilot.

Separate mandatory controls cover a lost finish response across Hub and
worker restarts, the exact workspace reviewed by the owner, and delivery
from that roster. The control suite records separate results for a stale
decision, a missing receipt pin and a valid decision on the current receipt.
A withdrawn approval or closed change window must stop dispatch.
These controls supplement the linked request. They cannot supply its
missing receipts or establish hosted behavior.

The in-process worker must refuse a stale plan, a missing decision and a
disallowed model. It uses a managed Git worktree and a scripted model
substitute. A second work round requires another explicit decision. A
closing review adds no new orders. These controls belong to the offline
rehearsal. The ordinary remote queue does not gain an owner credential,
a production deployment permission or a local execution shortcut.

The first merge member must be the exact commit from that run. The reader
reopens the signed receipt, event log, plan, policy, approval, group proof
and private Git objects. A synthetic second member creates a conflict in
behavior. Only a compatible replacement with fresh combined evidence can
advance the local ref. The same archive must reach the staged service.
Settlement must first show the wrong amount despite healthy service checks,
then a signed hold, a repair, an independent observation and learning
evidence for the original item. Interrupted legs, missing receipts and
unrecognized skips hold the simulation. Recognized optional host skips remain
listed in the final JSON.

The terminal worker signs the program digest and the history of approvals
and dispatches. The reader reconstructs that history from the same Hub
database. A missing decision or a substituted worker action must prevent
the Hub from displaying linked learning.

Read the final JSON for stage attribution and exact receipts. The retained
report includes 13 simulation intervals in milliseconds. Compare the time
from a hold to a correction with the time until the journal accepted the
independent recovery observation. Both include local scheduling overhead.
`admission_to_learning_ms` measures elapsed time from the start of the
installation leg to the end of the learning leg.

`offline_outcome_timing` ties the selected fixture route and the exact engine
receipt to the signed restoration window. It reports separate durations for
the observer window, admission of that report, and recording of the linked
learning evidence in the Hub. Where the exact signed engine log has both
timestamps, it also reports elapsed time from engine start to receipt seal.
A missing or unorderable timestamp leaves its duration null. The learning
timestamp comes from the retained evidence action in the Hub database.

The local CLI stand-in has no measured provider bill. Customer time and cost
per verified outcome stay unmeasured. A passing offline simulation describes
the synthetic scope. Release and production qualification require separate
infrastructure and customer evidence.

Stand-alone mode reports `REHEARSAL_PASSED` when the local checks pass. To bind a post-release simulation to independently retained distribution evidence, supply every input below.

```bash
bash deploy/helm/exercise.sh --local-enterprise --post-release \
  --report-dir /absolute/private-parent/post-release-report \
  --release-package /absolute/path/loki-mode.tgz \
  --release-revision "$FULL_COMMIT" --release-sha256 "$ARCHIVE_SHA256" \
  --distribution-receipt /absolute/path/npm-live.json \
  --distribution-receipt-sha256 "$CUSTODIAN_RECEIPT_SHA256"
```

Use the [published package handoff](../../docs/dev/release-checklist.md#retain-the-published-package).
Keep the successful workflow's `publisher.json` and the original `version.json`,
`latest.json` and `next.json` beside the custodian's `npm-live.json` receipt. Supply the original publication workflow digest as
`ARCHIVE_SHA256`. Obtain the receipt digest through a separate trusted channel.
The reader reopens all three responses, compares their SHA-512 integrity and
tarball identity with the actual archive and checks the packaged files against
the exact candidate. Older summary-only receipts cannot supply this evidence.
The GitHub App is evaluated separately from the npm package. The exercise
compares the App source and lockfile, a locally bundled server and the Bun
and Node toolchain. It requires the retained server at the initial and
restarted loopback starts. A local bundle cannot qualify the production
container image.

Only take timing measurements from a finished report with exit zero, matching
source, build and distribution evidence, and no open lifecycle link. The
engine duration uses the event for the signed receipt body. File integrity
uses the digest of the entire serialized receipt.

A bound pass reports `SIMULATION_PASSED` and retains the receipt digest. This binds the local simulation to the supplied distribution evidence. Publication, workflow attestations and customer qualification require their own evidence.

Both regional worker pools are simulated clients with separate local identities
on one machine. The relay changes the writer endpoint locally. The promoted
writer has no replacement standby. Repeat on your own isolated infrastructure
with real workers, routing, fencing and a replacement standby before relying
on a recovery objective. No payment provider or Kubernetes cluster is used.

### Rehearse a private installation

```bash
bash deploy/helm/exercise.sh --local-private
```

It needs Docker, kind, kubectl, Helm, Bun, git and openssl, and builds the image
from the checkout. On a kind cluster of its own it installs the Hub with
`values-enterprise.yaml` (tenancy on, and one `ingressFrom` entry for the
gateway) and two workers with `values-worker-only.yaml` and
`worker.privateServices`. The Hub gateway, git host, model endpoint and the
server outside the cluster are stand-ins. It then removes a member whose work
is running, reads a packet capture of every IPv4 connection and name of the
product's pods against the allowlist, tries forbidden destinations with a control
for each listener, then deletes one organisation, restores it with the documented
backup and restore commands and compares what came back. It ends with a table and
removes what it made.

What it does not show: a real model, git host or identity provider; a cluster
with more than one node or another network plugin; a restore over a damaged
organisation that still exists (the copy must lack it). A restore ends every
sign-in and token, including those of other organisations.

### Worker-only install

Use a **new Helm release in a worker namespace** to give an existing Hub
capacity inside your network. Applying this profile to a Hub release would
remove its resources. It creates no Hub, Service, PVC, RBAC grants, Secrets
or Hub test pod. The worker has an empty workspace, an unprivileged service
account with token automount disabled, and a NetworkPolicy with no ingress.

First enable the Hub queue (`controlplane.extraEnv: [{name: LOKI_QUEUE, value: control}]`) and tenancy behind a TLS gateway. Register the
organization's repositories and issue a worker-role token for that organization
(`queue:work` and `queue:stats`). Store it in a pre-existing Secret in the
worker namespace. Never supply the Hub owner token. Helm can validate the
Secret reference, but only the Hub can validate the token and its scope.
Workers can lease across the organization's authorized repositories. Limit the
Git credential accordingly and isolate workers for different trust domains.

For a worker enrolled in a Hub region, you can pin its public identity under
`worker.hubQueue` in a worker-only release. Keep the bearer secret in
`tokenSecret`. The example IDs below are placeholders.

```yaml
worker:
  hubQueue:
    identity: {org: enterprise-01, region: us-east, tokenId: "aaaaaaaaaa01"}
```

Use the same approved worker credentials and Hub URL for a read-only check.

```bash
loki queue worker-identity --expect-org enterprise-01 --expect-region us-east --expect-token-id aaaaaaaaaa01
```

The pinned worker command checks all three fields at startup and asks the
Hub to check them again at lease time. A rotated token requires a new public
ID, enrollment and pin. A missing or older identity endpoint must leave the
pinned fleet idle. Omitting the identity keeps the ordinary worker command.
Regions decide where work runs, not where the Hub keeps records: run records, logs and files from every region are stored by the one Hub and its database.

The Hub region describes a logical assignment. Use `worker.nodeSelector`
or affinity to constrain physical node placement separately, then confirm
the actual placement and network route with your cluster operator.

Save site-specific values in `fleet.yaml`. Replace the example DNS policy and
destination addresses with the actual cluster DNS, Hub, Git and model endpoints.
The chart requires explicit egress rules. Check the CNI enforces them and the
worker image trusts the gateway certificate. Use only Secret key references
for Git and model credentials. Omit unused entries.

```yaml
worker:
  hubQueue:
    externalUrl: https://hub.example.internal
    tokenSecret: {name: queue-worker, key: WORKER}
  extraEnv:
    - name: GITHUB_TOKEN
      valueFrom: {secretKeyRef: {name: build-keys, key: GIT}}
    - name: ANTHROPIC_API_KEY
      valueFrom: {secretKeyRef: {name: build-keys, key: MODEL}}
security:
  networkPolicy:
    workerEgress:
      - to:
          - namespaceSelector:
              matchLabels: {kubernetes.io/metadata.name: kube-system}
        ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
      - to:
          - ipBlock: {cidr: 192.0.2.10/32}
          - ipBlock: {cidr: 192.0.2.11/32}
          - ipBlock: {cidr: 192.0.2.12/32}
        ports: [{protocol: TCP, port: 443}]
```

```bash
chart=deploy/helm/autonomi
fleet=(-f "$chart/values-worker-only.yaml" -f fleet.yaml)
helm lint "$chart" "${fleet[@]}"
helm template builders "$chart" -n builders "${fleet[@]}"
# After reviewing the output and checking the destination cluster and namespace
helm install builders "$chart" --kube-context "$CONTEXT" -n builders "${fleet[@]}"
```

The default Deployment runs `loki queue work`. For KEDA, supply a **different**
Secret in `worker.hubQueue.statsTokenSecret` with `name` and `key` for a separate
service token. The full worker role can lease. For a pinned fleet the
statistics token must be restricted to `queue:stats` alone. The owner must
have enrolled both public IDs under the same organization and region.
Without this pairing, use a static worker Deployment.

Pinned KEDA reads `regional_workers_wanted` for that organization, region
and work-capable token ID. An expired or mismatched enrollment returns no
usable metric. One scaler per logical region should consume this count.
It measures queued and leased ordinary regional work. It cannot establish
free capacity, physical placement, execution or service availability. A halt
can leave active leases. A missing metric requires investigating the
credentials and enrollment before relying on scale-up.

KEDA needs network access and TLS trust. Set `keda.enabled=true` to scale
a Deployment, or `worker.mode=serverless` for a ScaledJob with Kubernetes
1.31+ and the KEDA operator installed. Each job attempts one item using
`loki queue work --once` or the corresponding pinned command.
A lost lease can cause a retry.

Run `bash deploy/helm/exercise.sh --render` for offline checks. On your cluster,
verify one authorized item leases, reports progress and completes with a receipt.
Confirm a different organization's item stays outside this fleet. Check idle
scale-down separately. Restart worker pods after rotating Secret keys.

### Cutover and recovery

Never roll from SQLite to PostgreSQL by simply applying these values. The overlay
disables local claims. Stop intake, drain workers, back up the old store, stop
all writers and [migrate the data](../../docs/control-plane-container.md#a-database-for-a-team).
Verify counts, leases, audit history and a restore before routing traffic. Preserve
the original volume. Avoid concurrent writers on different databases. For an
incompatible schema change, use a maintenance window instead of a mixed rollout.

Before production, exercise these cases in a disposable environment. Pause intake
if a check fails. Route back only after reconciling writes on the authoritative store.

| Exercise | Evidence to retain |
| --- | --- |
| Restart one Hub during a run | Other Hubs serve the same run ID and event history. |
| Demote the writer and promote a replacement | Readiness fails on a replica, recovers on the writer, and a fresh write is visible to another Hub. |
| Lose a worker during delivery | An expired lease is recovered. The old worker cannot finish the replacement attempt. Count external effects separately. |
| Roll out an image that cannot become ready | Existing ready replicas stay available. Stop the rollout and restore the previous compatible image. |
| Restore a database backup | Check the queue and receipts against the code host before workers resume. Record data loss and recovery time. |

## Air-gapped and restricted-egress installs

### What is actually air-gappable

Be precise here, because a security review will be:

- **Verification is air-gapped.** The deterministic checks make no network
  calls.
- **Generation is not.** Every provider we ship calls a hosted API. A fully
  offline build needs a model served inside your network.

Anyone claiming a fully air-gapped LLM agent without shipping weights is worth a
second question.

### Find out exactly what leaves the network

```bash
LOKI_LEGACY_BASH=1 loki doctor --airgap
```

It lists the egress points the engine configures (model inference, telemetry,
the update check), marks which are **required** versus optional, and refuses to
report air-gap ready while a required one remains. It also names what it does
not audit: package installs for the built app, the dashboard venv and
quality-gate tools, and the delegate PR to your git remote. On a default install
the required line is model inference to the provider API. The output names the
remediation, which is a local-weights model (an in-network claude or opencode
gateway is still counted as required egress):

```bash
loki provider set opencode
export LOKI_OPENCODE_MODEL=ollama/qwen2.5-coder
LOKI_LEGACY_BASH=1 loki doctor --airgap        # re-run; the required egress should be gone
```

Run this **before** writing NetworkPolicy rules. It is the host inventory those
rules have to cover, and guessing the list is how a policy blocks something the
engine needs.

### Pin egress in the chart

The worker NetworkPolicy denies egress by default except DNS, the Hub and TCP
443 to public addresses (see "Worker sandbox and network"). The Control Plane
NetworkPolicy declares `policyTypes: [Ingress, Egress]` but its egress rule is
`- {}`, which restricts **nothing**. That default is deliberate:
the engine must reach a provider API, and a chart that blocked it out of the box
would leave every new install unable to build with no obvious cause. It does
mean an operator who installs the NetworkPolicy may reasonably assume egress is
controlled when it is not.

To actually control it:

```yaml
security:
  networkPolicy:
    enabled: true
    egress:
      - clusterDNS: true           # DNS, or nothing resolves
      - to:
          - ipBlock:
              cidr: 10.0.0.0/8     # your in-network model gateway
        ports:
          - port: 443
            protocol: TCP
```

Omitting the DNS rule is the most common mistake: pods then fail to resolve
anything and the symptom looks like the provider being down.

### Private registry

```yaml
image:
  repository: registry.internal.example.com/autonomi/loki-mode
  tag: "8.5.2"
  # or pin the exact image; when set the tag is ignored
  # digest: "sha256:<64 hex>"
imagePullSecrets:
  - name: internal-registry
```

Mirror the image before installing:

```bash
docker pull asklokesh/loki-mode:8.5.2
docker tag  asklokesh/loki-mode:8.5.2 registry.internal.example.com/autonomi/loki-mode:8.5.2
docker push registry.internal.example.com/autonomi/loki-mode:8.5.2
```

Pin a tag or digest rather than `latest`: during an incident "which build is
running" has to be answerable, and `latest` makes rollback unreasonable.

## Boxes

`boxes.enabled` (default false) renders a boxes namespace, two service accounts with narrow rights, a network policy, an admission policy and the LOKI_BOX_* settings. It fails to render without `boxes.runtimeClassName` unless `boxes.allowContainerLevel` is true. In 13.4.0 a worker's sessions still run in the worker pod; see [docs/runtime.md](../../docs/runtime.md). Nothing here was applied to a cluster.

## Control Plane chart token

`deploy/helm/control-plane` binds 0.0.0.0, so it requires a token Secret.
`helm template` fails with a clear message unless `controlToken.existingSecret`
names a Secret holding `LOKI_CONTROL_TOKEN` (key configurable via
`controlToken.key`). There is no way to run it without one.

The token is the owner's. Everyone else signs in at the Hub's address with an invite or your company sign-in. Set `publicUrl` to the address people open
(links the Hub makes use it) and `tls.existingSecret` to a certificate Secret when the pod itself should speak https; behind an ingress that ends https,
leave `tls` empty and give `ingress.tls`. Its data claim is kept on `helm uninstall` (`persistence.retainOnUninstall`); delete
it and the token Secret by hand when you want them gone. When the install ends, `NOTES.txt` prints the commands for the one-time set-up link
(`LOKI_CONTROL_URL=... LOKI_CONTROL_TOKEN=... loki dashboard link --setup`) and for connecting a computer (`loki dashboard connect ADDRESS`). With
`tls.existingSecret` set, an ingress controller needs to be told its backend speaks https (its own annotation). See
[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md#the-hub-as-a-service). Rendered with `helm template` only; never installed on a real cluster.
