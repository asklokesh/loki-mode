# Settings

Generated from `SETTINGS` in `loki-ts/src/cli/registry.ts` by `bun loki-ts/scripts/gen-command-lists.ts settings`. Do not edit by hand: a test fails when this page differs from that list.

These 124 are the settings Loki supports. The code reads 1271 `LOKI_` names in all; a name not on this page is either described on the page of its own feature or is internal and may change in any release. A flag or a `loki.yaml` key that sets the same thing is named in the row, and a flag wins over the variable. Other pages describe the names that only matter to one feature, next to that feature.

## Running a change

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_PROVIDER` | `--provider` | the provider saved with loki provider set, else claude | Which coding provider runs the work. loki is Pi SDK, on any model behind an API. opencode, codex, gemini and loki are unproven: no run of them has been finished and priced. Any other name exits 2 with the replacement. One of: claude, opencode, pi. |
| `LOKI_PRD_FILE` | - | no file | Path to a spec file, in place of the argument to loki start. |
| `LOKI_NO_RESUME` | `--fresh` | a stopped run goes on from where it stopped | Set to 1 to start a new run instead. |
| `LOKI_E10_FIX_RESUME` | - | on: the plan session continues into implement | Set to 0 to start a fresh session for each step instead. |
| `LOKI_PR_FORK` | - | on: a repo you cannot push to gets your fork | Set to 0 to stop Loki pushing to your fork when you cannot push to the repo. |
| `LOKI_E10_EXPLAIN` | - | on: one model call names the shape of the change (a call tree and a file tree) for the pull request | Set to 0 to leave the shape out; the list of changed files stays. |
| `LOKI_E10_ULTRACODE` | - | off: one session builds | Set to 1 to let the build session start many agents of its own. It costs more. |
| `LOKI_PLAN_WAIT` | - | 0: the build starts at once; 10m for a long goal started from the Hub or by a queue worker | How long a long goal shows its plan and waits for your changes when nobody is at a terminal: a time such as 30s, 10m or 2h, or go to hold it until you say go. |
| `LOKI_PR_AUTHOR` | - | me, or pr.author in loki.yaml | Who opens the pull request: me or bot. |
| `LOKI_PROOF_ON_PR` | - | off | Publish the proof on the pull request: set to 1 for one comment that follows the head commit, written with your own gh. |
| `LOKI_ISSUES_CLOSE_OLDER` | - | off: they are named in the new pull request and left open | Close older pull requests of the same issue that are not verified: set to 1. Only a verified one closes them. |
| `LOKI_PR_FOOTER` | - | on | Set to 0 to leave the Built with Loki Mode line out of the pull request. |
| `LOKI_PR_PUSH_TIMEOUT_MS` | - | 50000 | How long one push or pull request call may take, in milliseconds. |
| `LOKI_E10_ISSUE_CAP_FACTOR` | - | 1.5 | How much more time a whole-issue run gets than its plan sizes, from 1 to 4. |
| `LOKI_E10_ISSUE_MIN_CAP_S` | - | 2400 | The least time a whole-issue run is sized to, in seconds; 0 turns the floor off. |
| `LOKI_E10_HYGIENE_BOX_MS` | - | 20000 | How long the review waits for git to say which added files are ignored, in milliseconds. |
| `LOKI_E10_REVIEW_BOX_S` | - | no limit | How long one review may take, in seconds. |
| `LOKI_STATUS_PROBE_TIMEOUT_MS` | - | 10000 | How long loki status waits for the health address of a deploy, in milliseconds. |
| `LOKI_ISSUES_GH_TIMEOUT_MS` | - | 120000 | How long one gh call of an issues run may take, in milliseconds. |
| `LOKI_BROWSER` | - | a browser installed on this computer, else Loki's own | The browser program Loki opens pages with, built on the Chromium engine (docs/visual-evidence.md). |

## Spend and time

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_BUDGET_LIMIT` | `--max-cost`, `budgets.per_run` | no cap: a run stops when it is done or makes no progress | A spend cap in USD for one run. A value Loki cannot read stops the run before it spends anything. |
| `LOKI_E10_CAP_S` | `--max-duration`, `budgets.run_cap_s` | no cap | A run time cap in seconds. |
| `LOKI_RUN_DEADLINE_S` | `--max-time` | no limit | An outer wall-clock limit in seconds that the run finishes inside, sealing what is done with a draft pull request. |
| `LOKI_UNIT_USD_PER_MTOK` | - | 15 | The price per million tokens that turns a unit spec's token cap into a spend line. |
| `LOKI_REVIEW_CARES_WHOLE` | - | what fits beside the review rules in one review | Set to 1 to read long files about what the repository cares about whole, in more reviews of the same change. |

## Safety

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_RECORD_PRIOR_TEST` | - | off unless the task asks for one named check | Set to 1 to record qualifying pre-existing tests for loki verify --require-prior-test. This can take extra time (docs/exit-codes.md). |
| `LOKI_ADDRESS_RULE_FILES` | - | on: a fix that changes a rule file or a secret-named file is held | Set to 0 to let a review fix change those files (docs/git-workflow.md). |
| `LOKI_CONTROL_EVIDENCE_HOLDS` | - | no inventory | Absolute path to the private team evidence hold inventory for retention previews. Does not delete data. |
| `LOKI_MERGE_QUEUE_EVIDENCE_DIR` | - | no queue submission | Absolute directory for signed GitHub merge group evidence. A separate branch-specific queue permission is required. |
| `LOKI_GITHUB_QUEUE_OBSERVE` | - | off | Set to 1 to check GitHub queue rules against a signed merge decision. A queue hold persists on restart. This does not submit or approve a merge. |
| `LOKI_QUEUE_AUTO_RECONCILE` | - | off | Payment queue. Set to 1 on the local Hub to check signed payment exports at startup and every minute. Never submits a payment. |
| `LOKI_QUEUE_RECEIPTS_DIR` | - | no provider receipts | Payment queue. Private absolute directory for provider receipt exports on the Hub. Keep it separate from workers. |
| `LOKI_QUEUE_SETTLEMENT_ACCOUNT` | - | no settlement account | Payment queue. Account alias for signed provider settlement. Configure with the settlement public key on the Hub. |
| `LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY` | - | no settlement signer | Payment queue. Public verification key for the settlement exporter in lowercase hexadecimal. Never set a signing key here. |
| `LOKI_AUDIT_OUTBOUND` | - | only the usual session summary | Set to 1 on the outer worker to include per-request proxy outcomes and host:port in the run audit log. The existing Hub ingest, audit export and configured audit sinks can receive these records. |
| `LOKI_AUDIT_EXPECT_KID` | - | none: an archive check proves only that the archive is consistent | The key id you got from the signer, which verify.sh in an --audit archive requires (docs/audit-logging.md). --expect-kid does the same. |
| `LOKI_AUDIT_VERIFIER` | - | an installed loki | The program verify.sh in an --audit archive runs to check it. |
| `LOKI_ISOLATION` | `--isolation` | worktree, with Claude Code on this machine and any other agent in containers | Where a run works (worktree or checkout) and where its sessions and checks run (container or host), one or both, as worktree,container. none is checkout,host. |
| `LOKI_BOX_DRIVER` | - | host: LOKI_ISOLATION decides as before | Where a run's sessions run. container: each session runs in a box made through the container driver, with an end time, and its work comes back as a bundle. kubernetes: the stop and loki doctor use it; sessions stay where they are until a cluster box has its own gate. Naming host in LOKI_ISOLATION wins. One of: host, container, kubernetes. |
| `LOKI_INSTALL_ID` | - | made once and kept in ~/.loki/install-id | The name this install puts on every box it makes, so a stop reaches only its own. |
| `LOKI_BOX_REQUIRE_ISOLATION` | - | no level is required | The weakest wall a run's sessions may have; a run that would have a weaker one is refused with one line. Sessions run on this machine (none) or in a container. A level above container needs LOKI_BOX_DRIVER=container and a runtime that gives it in LOKI_BOX_RUNTIME_CLASS; any other run is refused. One of: none, container, user-space-kernel, microvm, vm. |
| `LOKI_CHECKPOINT_STORE` | - | checkpoints stay on this machine | Where a run's checkpoints are kept off this machine: a folder (an absolute path, for example a mounted volume) or s3://bucket/prefix. A checkpoint is scanned for secrets first; one with a secret stays on this machine. |
| `LOKI_ENV_STORE` | - | ~/.loki/envs | The folder where saved set-up environments are kept. |
| `LOKI_PREVIEW_PORT` | - | a free port | The port a preview of an app listens on. |
| `LOKI_CHECKPOINT_S3_ENDPOINT` | - | the store's default address | The address of an S3-style store that is not AWS. |
| `LOKI_BOX_END_MINUTES` | - | 15 | Minutes a box lives before it ends by itself. A session's box is renewed while Loki watches it. |
| `LOKI_BOX_NAMESPACE` | - | the pod's own namespace | The Kubernetes namespace boxes are made in. |
| `LOKI_BOX_RUNTIME_CLASS` | - | none: a box has the container level | The Kubernetes runtime class a box uses, which sets its wall. With LOKI_BOX_DRIVER=container, the name of the Docker or Podman runtime (runsc, kata-runtime); the wall a run requires is checked against it at the start. |
| `LOKI_BOX_NODE_SELECTOR` | - | none | A JSON object of node labels a box must land on. |
| `LOKI_BOX_TOLERATIONS` | - | none | A JSON list of taints a box tolerates. |
| `LOKI_BOX_SANDBOX_API` | - | agents.x-k8s.io/v1beta1 | The group and version of the sandbox object on your cluster. |
| `LOKI_KUBE_API` | - | https://kubernetes.default.svc inside a pod, else none | The address of the Kubernetes API. |
| `LOKI_KUBE_TOKEN_FILE` | - | the service account's token file in the pod | The file the Kubernetes API token is read from. |
| `LOKI_KUBE_CA_FILE` | - | the service account's ca.crt in the pod | The certificate file that proves the Kubernetes API. |
| `LOKI_SANDBOX_IMAGE` | - | loki-mode:sandbox, built once for each version of Loki | The image those containers start from, when your project needs a tool that one does not have. Build it on loki-mode:sandbox. |
| `LOKI_SANDBOX_ALLOW_HOSTS` | - | the model's endpoint and the package registries only | More hosts a session in a container may reach, separated by commas. One host for one repository can also be allowed from the run's page in the Hub. |
| `LOKI_SANDBOX_MEMORY` | - | 4g | Memory for each of those containers. |
| `LOKI_SANDBOX_CPUS` | - | 2 | CPUs for each of those containers. |
| `LOKI_SANDBOX_PIDS` | - | 256 | How many processes each of those containers may hold. |
| `LOKI_ALLOW_UNPINNED_AGENT` | `--allow-unpinned-agent` | off: an agent program that is not the one Loki was tested with is not run, except a newer Claude Code you installed yourself | Set to 1 to run it all the same; the statement then says unpinned agent. |
| `LOKI_SECRET_HOME` | - | ~/.loki | The folder that holds the file secret store and its sealing key. The Helm chart sets it to a volume that outlives the pod. |
| `LOKI_SECRET_STORE` | - | file | Where the values of loki deploy secrets are kept: a file under ~/.loki/secrets, the system keychain, Kubernetes, or your own vault through the program named in LOKI_SECRET_COMMAND. One of: file, keychain, kubernetes, command. |
| `LOKI_CMD_MAX_S` | - | Claude Code's own limit; the same time for any other agent | Seconds one command of a session may run before it is stopped. |
| `LOKI_CMD_MAX_OUTPUT_BYTES` | - | no limit on Claude Code; 100000000 on any other agent | How much one command of a session may print before it is stopped. |
| `LOKI_CMD_MAX_PROCS` | - | no limit on Claude Code; 192 on any other agent | How many processes one command of a session may hold before it is stopped. |
| `LOKI_MAX_CHILD_SESSIONS` | - | no limit | How many child sessions one session may start. The refusal names this setting. |
| `LOKI_PROJECT_SETTINGS` | - | off: the repo's own Claude settings are not loaded; its instruction files are put in the prompt | Set to 1 to load the repo's Claude settings too. |
| `LOKI_E10_COMMIT_HOOK_BYPASS` | - | off: a commit hook that refuses is obeyed | Set to 1 to commit past a hook that refuses Loki's commit. |
| `LOKI_ALLOW_AGENT_GITHUB_TOKEN` | - | off: the GitHub tokens in your environment are withheld from the agent | Set to 1 to give the agent those tokens. |
| `LOKI_GITHUB_ACCESS` | - | off: how far the sign-in reaches is not checked before work | Set to repo to refuse work on a GitHub repository when the gh sign-in is known to reach further than that repository, or its reach cannot be read. |
| `LOKI_HUB_REGION` | - | the Hub does not say where it is | Set on a Hub to the region its database is in. An organisation pinned with loki control tenancy org region is refused by a Hub anywhere else. |
| `LOKI_ENTERPRISE` | - | off | Set to true for a company install: usage reports turn off (docs/PRIVACY.md), and a run does not start when the Hub it names cannot say which model endpoints are allowed (docs/network-security.md). |
| `LOKI_AIRGAP` | - | off | Set to true where nothing may leave the machine (docs/air-gapped.md). |
| `LOKI_TELEMETRY_DISABLED` | - | usage and outcome reports on unless disabled | Set to true to make sure no usage reports are sent, even after loki telemetry on. DO_NOT_TRACK=1 does the same. |
| `LOKI_RECEIPT_SIGNING_KEY` | - | a key made on first run | The Ed25519 private key that signs receipts, as PEM text. LOKI_RECEIPT_SIGNING_KEY_FILE names a file instead. |
| `LOKI_SIGSTORE_CONFIG` | - | the public Sigstore for a public repository; a private one is not signed | The signing config (JSON) of your own Sigstore, as a repository variable the sign job reads (docs/verify-pr.md). |
| `LOKI_TRACE_ENDPOINT` | - | no trace is sent | The address of a trace collector (OTLP over HTTP) as JSON, or protobuf when it refuses JSON or `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` is http/protobuf. Loki sends the run, its stages, sessions, model calls, tools, checks, outside acts and what became of its build (a deploy, a yes, a take-back) as spans: names, times, cost and labels only, never a task, a file path or a command's text. A span the collector could not take for now is kept and sent at the next loki start. LOKI_OTEL_ENDPOINT, its older name, still works, and one line says to set this one. No session is given this value. |
| `LOKI_TRACE_FILE` | - | no copy is written to a folder | A folder. Loki writes the same spans there as OTLP JSON lines (traces.jsonl), with or without a collector. No session is given this value. |
| `LOKI_TRACE_HEADERS` | - | none | Headers sent with each trace request, as name=value pairs separated by commas. When unset, `OTEL_EXPORTER_OTLP_TRACES_HEADERS` is read (only with `LOKI_TRACE_ENDPOINT` set), else `OTEL_EXPORTER_OTLP_HEADERS`. All are treated as secrets: kept out of every session. |
| `LOKI_UNDO` | - | off: an undo is planned and listed, never applied | Set to 1 to let loki undo and loki wide undo take a change back on this machine. |
| `LOKI_WATCH` | - | on: a session's counts are read after it ends | Session guard. Set to 0 to stop the watch that counts refused hosts, denied commands and credential reads for each session. |
| `LOKI_WATCH_PAUSE_AT` | - | no hard rule | Session guard. Pause a run when a count reaches a value, as name=count pairs separated by commas, for example refused_requests=3,credential_reads=1. |
| `LOKI_WATCH_STOP_AT` | - | no stop rule | Session guard. Stop a run on the Hub when a count reaches a value, as name=count pairs separated by commas, for example far_edits=5,credential_reads=1. With no Hub, or when the Hub refuses, the run pauses. |

## Models and providers

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_SESSION_MODEL` | `--session-model` | medium: a Claude run uses Sonnet | Pin every session to one tier; each provider supplies its own latest model in that class. opus, sonnet and haiku are also accepted. One of: small, medium, high. |
| `LOKI_MODEL_ROUTE` | - | the Claude models | Route the Claude harness to another model: kind is openrouter, ollama, lmstudio, llamacpp, vllm or custom. |
| `LOKI_MODEL_BASE_URL` | - | none | The base URL a custom route needs. |
| `LOKI_MODEL_OVERRIDE` | - | the provider's own choice | Use this model for every session. A route such as ollama/qwen3-coder works too. |
| `LOKI_PI_COMPACT_READS` | - | off | Set to 1 to reference identical long Pi file reads still visible in the current context. Every read still runs. |
| `LOKI_PI_MODEL` | `--model` | the first model the catalog lists for that agent | The model id for Pi SDK, for example openrouter/deepseek/deepseek-v3.2 (docs/coding-agents.md). |
| `OPENAI_BASE_URL` | - | OpenAI's own address | Your own model server, with its /v1, for --provider pi. A model id that names no provider goes there; its key, if it has one, is OPENAI_API_KEY. |
| `LOKI_OPENCODE_MODEL` | `--model` | opencode's own choice | The model id passed to opencode, for example openrouter/deepseek/deepseek-v3.2. |

## The Hub

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_CONTROL` | - | on | Set to 0 to turn the Control Plane off: runs are not shipped to it and loki control starts nothing. |
| `LOKI_CONTROL_TOKEN` | - | the Hub makes one and keeps it in ~/.loki/control/token | The token every call to the Hub carries, and the one a Hub that is not on loopback requires. Never printed. |
| `LOKI_ACTOR` | - | the account whose token file it is, or service:hub-token under LOKI_CONTROL_TOKEN | The name your actions in the Hub are recorded under. Set it where the Hub starts (docs/authentication.md). |
| `LOKI_CONTROL_DB` | `--db` | ~/.loki/control/control.db | Where the Hub keeps its data: a SQLite file for one person, or postgres://user@host/database for a team, which several Hubs and runners write to at once (the password can stay in PGPASSWORD or ~/.pgpass). |
| `LOKI_CONTROL_REQUIRE_POSTGRES` | - | 0 | Set to 1 to refuse Hub startup unless the database URL names a PostgreSQL host and database. Both Helm charts set this when using an external database. |
| `LOKI_TENANCY` | - | on | Set to 0 to turn organisations, roles and scoped tokens off: only the owner token is then answered (docs/authentication.md). |
| `LOKI_INCIDENT_DIR` | - | enterprise incident reads off | Private directory for one [signed incident enrollment](DEPLOYMENT.md#read-an-enterprise-payment-incident). The local Hub also needs the operator key pin and a live App connector. |
| `LOKI_INCIDENT_KEY_SHA256` | - | no trusted incident operator | SHA-256 of the enrolled operator's public PEM file, supplied independently to the deployment process and local Hub. |
| `LOKI_HUB_GOALS` | - | off | Set to 1 on an authorized Hub to allow scoped operator intake and local owner approval for [private goal assignments](DEPLOYMENT.md#run-a-private-local-goal-assignment). |
| `LOKI_HUB_GOAL_WRITERS` | - | off | Set to 1 with LOKI_HUB_GOALS to offer a declared writer workspace and enable local rehearsal for single repositories and declared writers. Single-repository intake needs only LOKI_HUB_GOALS. Leave this switch off for a read-only peer. |
| `LOKI_HUB_GOAL_RECEIVER` | - | off | Private Hub opt-in for one writable repository and one pinned read-only peer on the same GitHub host, organisation and project. Requires LOKI_HUB_GOALS=1 and writers off. The peer owner installs its revision separately. See the [scoped JSON format](DEPLOYMENT.md#opt-into-a-read-only-peer). |
| `LOKI_HUB_GOAL_OBSERVER` | - | local rehearsal is unmeasured | Before intake, configure the exact organisation, project, ordered repositories, observer public key and local target using the [scoped JSON format](DEPLOYMENT.md#configure-independent-observation-for-a-writer-workspace). Only a read-only peer requires receiver_sha256 from New work. Keep the private key off the Hub. |
| `LOKI_SLACK_CHANNELS` | - | no channel is connected | Slack channels Loki listens in and the repository each is for, as C012=acme/api,C034=acme/web (docs/runner.md). |
| `LOKI_SLACK_APPROVERS` | - | nobody can approve from chat | Slack user ids that may approve what holds a run, separated by commas. |
| `LOKI_LINEAR_TEAMS` | - | no team is connected | Linear teams whose tickets can start work and the repository each is for, as ENG=acme/api. |
| `LOKI_LINEAR_APPROVERS` | - | nobody can approve from the tracker | Linear user ids that may approve what holds a run, separated by commas. |
| `LOKI_LINEAR_LABEL` | - | loki | The ticket label that starts work. |
| `LOKI_TRACE_LINK` | - | no link is shown | A https address with {trace_id} in it, where the Hub links a run's trace. |
| `LOKI_CHAT_ADAPTER` | - | slack, once it is connected in Settings | Which chat adapter the Hub answers through. One of: slack, stand-in. |
| `LOKI_CHAT_SLACK_SIGNING_SECRET` | - | no inbound chat message is accepted | The secret that proves an inbound chat message. A key pasted in the Hub (Settings, Connections, Chat) is used first. |
| `LOKI_CHAT_SLACK_TOKEN` | - | no answer is posted | The token the Hub posts answers with. A key pasted in the Hub (Settings, Connections, Chat) is used first. |
| `LOKI_CHAT_SLACK_APP_TOKEN` | - | no listening connection is opened | The app token for a Hub with no public address: the Hub opens the connection and listens on it. A key pasted in the Hub (Settings, Connections, Chat) is used first. |
| `LOKI_TOOL_DOOR_URL` | - | set by Loki for a run that may call company tools | The address on this machine where a building session finds the company tools. |
| `LOKI_CHAT_STAND_IN_URL` | - | none | The address the stand-in chat adapter posts to. |

## Support

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_VPR_MEMORY` | - | 2g, more for a large repository, 4g for an install | Memory for the container the verify check runs tests in, for example 2g or 1536m (docs/verify-pr.md). |
| `LOKI_VPR_CPUS` | - | 2 | CPUs for that container. |
| `LOKI_VPR_DISK` | - | 1g, more for a large repository | Size of that container's work folder. |
| `LOKI_VPR_TIMEOUT` | - | 900 | Seconds one test run in that container may take, from 1 to 3600. |
| `LOKI_VPR_IMAGE` | - | the pinned image Loki pulls once | A container image already on the machine, in place of that one. |
| `LOKI_DEBUG` | - | off | Set to 1 to see the technical details (the stack) behind a line that says something stopped. |
| `LOKI_NO_UPDATE_CHECK` | - | on | Set to 1 to skip the check for a newer release. |
| `LOKI_NO_COMPLETIONS` | - | completions are installed on the first terminal run | Set to 1 to skip installing shell completions. |
| `LOKI_TS_ENTRY` | - | the bundled program | Run a different built loki.js, for a custom build or a test. |

