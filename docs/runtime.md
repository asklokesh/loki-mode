# Where a run's box lives

Where a build session runs, what a stop can reach and what the cluster must offer. Read this before turning boxes on.

In 13.4.0 a worker's sessions still run in the worker pod. Setting `boxes.enabled` in the chart prepares the boxes namespace, the rights, the network and admission policies and the settings below, and it is what the Hub stop and `loki doctor --cluster` use. Sessions do not yet run through the driver: LOKI_BOX_DRIVER=container asks for the container sessions LOKI_ISOLATION=container gives, unless LOKI_ISOLATION names host. A lost pod starts the build again.

## The three drivers

| Driver | Where a box is | Set with |
| --- | --- | --- |
| host | A folder on this machine. Today's behaviour and the default. | LOKI_BOX_DRIVER unset or host |
| container | A container on this machine's Docker or Podman, optionally under runsc or kata. | LOKI_BOX_DRIVER=container |
| kubernetes | An agents.x-k8s.io Sandbox in one namespace of a cluster. | LOKI_BOX_DRIVER=kubernetes |

The host driver has isolation none and cannot list boxes.

## The twelve calls

| Call | What it does |
| --- | --- |
| capabilities | Reads the nine flags from the running runtime, never from a setting. |
| create | Makes a box for a key. The same key gives the same box. |
| get | Returns a box or nothing. |
| list | Lists boxes or disks by label, always filtered on this install id. |
| run | Starts a detached command in a box and returns a job. |
| status | Says whether a job is running, exited or lost. |
| logs | Reads a job's output from an offset, no gap and no repeat. |
| put | Copies a tar into a box. |
| fetch | Copies a path out of a box as a tar. |
| renew | Moves the end time. |
| stop | Ends a box. Safe to repeat. |
| delete | Removes a box and its disks. Safe to repeat and not waited for. |

## The nine flags

| Flag | Meaning |
| --- | --- |
| isolation | none, container, user-space-kernel, microvm or vm. |
| max_life_seconds | Longest life the runtime allows, or none. |
| end_notice_seconds | Warning given before the end time. |
| cpu_kinds | arm64, x86_64 or both. |
| docker_inside | Whether a box can run containers. |
| egress_pin | Whether the network can be pinned to a gate. |
| can_list | all, this-machine or no. |
| ambient_identity | An identity a box gets for free, or none. |
| box_can_change_its_network | Whether code in a box can alter its own network. |

A call a flag rules out fails with one plain line.

## The settings

| Setting | Meaning |
| --- | --- |
| LOKI_BOX_DRIVER | host, container or kubernetes. Unset is host. |
| LOKI_INSTALL_ID | Names this install on every label. Unset: made once in ~/.loki/install-id. The chart sets 12 hex of the release namespace and name. |
| LOKI_BOX_REQUIRE_ISOLATION | The lowest isolation a run accepts. Unset: none required. Sessions have none (this machine) or container today, so a higher level refuses every run. |
| LOKI_BOX_END_MINUTES | Minutes a box lives. Unset: 15. Set by the charts; nothing reads it until sessions start through a driver. |
| LOKI_BOX_NAMESPACE | Namespace of the boxes. Unset: the pod's own. The chart sets <release namespace>-boxes. |
| LOKI_BOX_RUNTIME_CLASS | Runtime class of a box pod, or with the container driver the name of the Docker or Podman runtime. Unset: none, level container. |
| LOKI_BOX_NODE_SELECTOR | JSON object. |
| LOKI_BOX_TOLERATIONS | JSON array. |
| LOKI_BOX_SANDBOX_API | Unset: agents.x-k8s.io/v1beta1. |
| LOKI_KUBE_API | Unset: https://kubernetes.default.svc inside a pod, else none. |
| LOKI_KUBE_TOKEN_FILE | Unset: the service account token path. |
| LOKI_KUBE_CA_FILE | Unset: the service account ca.crt. |

## What loki doctor --cluster shows

The runtime classes and the isolation each gives, whether the Sandbox type is installed, the architectures of the nodes, whether network policies exist and whether a known enforcer runs, whether an admission policy exists, and whether this account may create sandboxes and may read secrets in the boxes namespace. A read the cluster refuses is shown as unknown, never guessed. It always ends with what it did not run: the four probes from a real box. With no cluster address it lists the local container runtimes and says today's worker is used.

## How a stop reaches boxes

A stop writes its row first, so nothing new starts. Then the gates of the scope are stopped, every open item in scope is cancelled so the run's Hub login ends, and the boxes are stopped and deleted without waiting. The Hub needs a box driver for that: in the Autonomi chart the Control Plane uses the stopper account (sandboxes get, list, patch, delete; pods get, list); in the Hub chart set `stopper.enabled`. Without a driver the stop says each box ends at its own end time. A goal and an organisation reach their boxes through the runs their open items started. It always says what it cannot reach: a GitHub App installation token lives up to one hour, and a static model key lives until a person changes it.

## What is owed

- Nothing in the charts was applied to a cluster. The admission policy and the network policy were only rendered with helm template.
- Sessions do not run through the driver yet; boxes.enabled prepares the ground only. The chart makes the boxer account that will create boxes, and no pod runs as it: a worker keeps its own account and mounts no cluster token, because model sessions run in that pod.
- compose.boxes.yaml was written and never started.
- The four probes from a real box (the wall with the gate off, a canary secret, a foreign key) were not run.
- The chart rights were not tried against a real API server.
- No real Docker, Kubernetes or Postgres ran any of this.
