# Settings

Generated from `SETTINGS` in `loki-ts/src/cli/registry.ts` by `bun loki-ts/scripts/gen-command-lists.ts settings`. Do not edit by hand: a test fails when this page differs from that list.

These 62 are the settings Loki supports. The code reads 1252 `LOKI_` names in all; a name not on this page is either described on the page of its own feature or is internal and may change in any release. A flag or a `loki.yaml` key that sets the same thing is named in the row, and a flag wins over the variable. Other pages describe the names that only matter to one feature, next to that feature.

## Running a change

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_PROVIDER` | `--provider` | the provider saved with loki provider set, else claude | Which coding provider runs the work. loki is Loki's own loop, on any model behind an API. opencode, codex, gemini and loki are unproven: no run of them has been finished and priced. Any other name exits 2 with the replacement. One of: claude, opencode, codex, gemini, loki. |
| `LOKI_PRD_FILE` | - | no file | Path to a spec file, in place of the argument to loki start. |
| `LOKI_NO_RESUME` | `--fresh` | a stopped run goes on from where it stopped | Set to 1 to start a new run instead. |
| `LOKI_E10_FIX_RESUME` | - | on: the plan session continues into implement | Set to 0 to start a fresh session for each step instead. |
| `LOKI_PR_FORK` | - | on: a repo you cannot push to gets your fork | Set to 0 to stop Loki pushing to your fork when you cannot push to the repo. |
| `LOKI_E10_ULTRACODE` | - | off: one session builds | Set to 1 to let the build session start many agents of its own. It costs more. |

## Spend and time

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_BUDGET_LIMIT` | `--max-cost`, `budgets.per_run` | no cap: a run stops when it is done or makes no progress | A spend cap in USD for one run. A value Loki cannot read stops the run before it spends anything. |
| `LOKI_E10_CAP_S` | `--max-duration`, `budgets.run_cap_s` | no cap | A run time cap in seconds. |
| `LOKI_RUN_DEADLINE_S` | `--max-time` | no limit | An outer wall-clock limit in seconds that the run finishes inside, sealing what is done with a draft pull request. |
| `LOKI_COST_PROFILE` | `--cost` | off | lean is the opt-in cost profile; off is the default. One of: lean, off. |

## Safety

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_ADDRESS_RULE_FILES` | - | on: a fix that changes a rule file or a secret-named file is held | Set to 0 to let a review fix change those files (docs/git-workflow.md). |
| `LOKI_AUDIT_EXPECT_KID` | - | none: an archive check proves only that the archive is consistent | The key id you got from the signer, which verify.sh in an --audit archive requires (docs/audit-logging.md). --expect-kid does the same. |
| `LOKI_AUDIT_VERIFIER` | - | an installed loki | The program verify.sh in an --audit archive runs to check it. |
| `LOKI_ISOLATION` | `--isolation` | worktree, with Claude Code on this machine and any other agent in containers | Where a run works (worktree or checkout) and where its sessions and checks run (container or host), one or both, as worktree,container. none is checkout,host. |
| `LOKI_SANDBOX_IMAGE` | - | loki-mode:sandbox, built once for each version of Loki | The image those containers start from, when your project needs a tool that one does not have. Build it on loki-mode:sandbox. |
| `LOKI_SANDBOX_ALLOW_HOSTS` | - | the model's endpoint and the package registries only | More hosts a session in a container may reach, separated by commas. |
| `LOKI_SANDBOX_MEMORY` | - | 4g | Memory for each of those containers. |
| `LOKI_SANDBOX_CPUS` | - | 2 | CPUs for each of those containers. |
| `LOKI_SANDBOX_PIDS` | - | 256 | How many processes each of those containers may hold. |
| `LOKI_ALLOW_UNPINNED_AGENT` | `--allow-unpinned-agent` | off: an agent program that is not the one Loki was tested with is not run, except a newer Claude Code you installed yourself | Set to 1 to run it all the same; the statement then says unpinned agent. |
| `LOKI_CMD_MAX_S` | - | Claude Code's own limit; the same time for any other agent | Seconds one command of a session may run before it is stopped. |
| `LOKI_CMD_MAX_OUTPUT_BYTES` | - | no limit on Claude Code; 100000000 on any other agent | How much one command of a session may print before it is stopped. |
| `LOKI_CMD_MAX_PROCS` | - | no limit on Claude Code; 192 on any other agent | How many processes one command of a session may hold before it is stopped. |
| `LOKI_MAX_CHILD_SESSIONS` | - | no limit | How many child sessions one session may start. The refusal names this setting. |
| `LOKI_PROJECT_SETTINGS` | - | off: the repo's own Claude settings are not loaded; its instruction files are put in the prompt | Set to 1 to load the repo's Claude settings too. |
| `LOKI_E10_COMMIT_HOOK_BYPASS` | - | off: a commit hook that refuses is obeyed | Set to 1 to commit past a hook that refuses Loki's commit. |
| `LOKI_ALLOW_AGENT_GITHUB_TOKEN` | - | off: the GitHub tokens in your environment are withheld from the agent | Set to 1 to give the agent those tokens. |
| `LOKI_ENTERPRISE` | - | off | Set to true for a company install: usage reports turn off (docs/PRIVACY.md), and a run does not start when the Hub it names cannot say which model endpoints are allowed (docs/network-security.md). |
| `LOKI_AIRGAP` | - | off | Set to true where nothing may leave the machine (docs/air-gapped.md). |
| `LOKI_TELEMETRY_DISABLED` | - | off; turn reports on with loki telemetry on | Set to true to make sure no usage reports are sent, even after loki telemetry on. DO_NOT_TRACK=1 does the same. |
| `LOKI_RECEIPT_SIGNING_KEY` | - | a key made on first run | The Ed25519 private key that signs receipts, as PEM text. LOKI_RECEIPT_SIGNING_KEY_FILE names a file instead. |
| `LOKI_SIGSTORE_CONFIG` | - | the public Sigstore for a public repository; a private one is not signed | The signing config (JSON) of your own Sigstore, as a repository variable the sign job reads (docs/verify-pr.md). |
| `LOKI_TRACE_ENDPOINT` | - | no trace is sent | The address of a trace collector (OTLP over HTTP). Loki sends the run, its stages, sessions, tools and checks as spans: names, times, cost and labels only, never a task, a file path or a command's text. No session is given this value. |
| `LOKI_TRACE_HEADERS` | - | none | Headers sent with each trace request, as name=value pairs separated by commas. Kept out of every session. |
| `LOKI_WATCH` | - | on: a session's counts are read after it ends | Set to 0 to stop the watch that counts refused hosts, denied commands and credential reads for each session. |
| `LOKI_WATCH_PAUSE_AT` | - | no hard rule | Pause a run when a count reaches a value, as name=count pairs separated by commas, for example refused_requests=3,credential_reads=1. |

## Models and providers

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_SESSION_MODEL` | `--session-model` | medium: a Claude run uses Sonnet | Pin every session to one tier; each provider supplies its own latest model in that class. One of: small, medium, high. |
| `LOKI_MODEL_ROUTE` | - | the Claude models | Route the Claude harness to another model: kind is openrouter, ollama, lmstudio, llamacpp, vllm or custom. |
| `LOKI_MODEL_BASE_URL` | - | none | The base URL a custom route needs. |
| `LOKI_MODEL_OVERRIDE` | - | the provider's own choice | Use this model for every session. A route such as ollama/qwen3-coder works too. |
| `LOKI_ACP_MODEL` | `--model` | the first model the catalog lists for that agent | The model id for codex, gemini and Loki's own loop, for example openrouter/deepseek/deepseek-v3.2 (docs/coding-agents.md). |
| `OPENAI_BASE_URL` | - | OpenAI's own address | Your own model server, with its /v1, for --provider loki and codex. A model id that names no provider goes there; its key, if it has one, is OPENAI_API_KEY. |
| `LOKI_OPENCODE_MODEL` | `--model` | opencode's own choice | The model id passed to opencode, for example openrouter/deepseek/deepseek-v3.2. |

## The Hub

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_CONTROL` | - | on | Set to 0 to turn the Control Plane off: runs are not shipped to it and loki control starts nothing. |
| `LOKI_CONTROL_TOKEN` | - | the Hub makes one and keeps it in ~/.loki/control/token | The token every call to the Hub carries, and the one a Hub that is not on loopback requires. Never printed. |
| `LOKI_ACTOR` | - | the account whose token file it is, or service:hub-token under LOKI_CONTROL_TOKEN | The name your actions in the Hub are recorded under. Set it where the Hub starts (docs/authentication.md). |
| `LOKI_CONTROL_DB` | `--db` | ~/.loki/control/control.db | Where the Hub keeps its data: a SQLite file for one person, or postgres://user@host/database for a team, which several Hubs and runners write to at once (the password can stay in PGPASSWORD or ~/.pgpass). |
| `LOKI_TENANCY` | - | on | Set to 0 to turn organisations, roles and scoped tokens off: only the owner token is then answered (docs/authentication.md). |
| `LOKI_SLACK_CHANNELS` | - | no channel is connected | Slack channels Loki listens in and the repository each is for, as C012=acme/api,C034=acme/web (docs/runner.md). |
| `LOKI_SLACK_APPROVERS` | - | nobody can approve from chat | Slack user ids that may approve what holds a run, separated by commas. |
| `LOKI_LINEAR_TEAMS` | - | no team is connected | Linear teams whose tickets can start work and the repository each is for, as ENG=acme/api. |
| `LOKI_LINEAR_APPROVERS` | - | nobody can approve from the tracker | Linear user ids that may approve what holds a run, separated by commas. |
| `LOKI_LINEAR_LABEL` | - | loki | The ticket label that starts work. |
| `LOKI_TRACE_LINK` | - | no link is shown | A https address with {trace_id} in it, where the Hub links a run's trace. |

## Support

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_VPR_MEMORY` | - | 2g, or 4g for an install | Memory for the container the verify check runs tests in, for example 2g or 1536m (docs/verify-pr.md). |
| `LOKI_VPR_CPUS` | - | 2 | CPUs for that container. |
| `LOKI_VPR_DISK` | - | 1g | Size of that container's work folder. |
| `LOKI_VPR_TIMEOUT` | - | 900 | Seconds one test run in that container may take, from 1 to 3600. |
| `LOKI_VPR_IMAGE` | - | the pinned image Loki pulls once | A container image already on the machine, in place of that one. |
| `LOKI_NO_UPDATE_CHECK` | - | on | Set to 1 to skip the check for a newer release. |
| `LOKI_NO_COMPLETIONS` | - | completions are installed on the first terminal run | Set to 1 to skip installing shell completions. |
| `LOKI_TS_ENTRY` | - | the bundled program | Run a different built loki.js, for a custom build or a test. |

