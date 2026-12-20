# Settings

Generated from `SETTINGS` in `loki-ts/src/cli/registry.ts` by `bun loki-ts/scripts/gen-command-lists.ts settings`. Do not edit by hand: a test fails when this page differs from that list.

These 26 are the settings Loki supports. The code reads 1202 `LOKI_` names in all; the others are internal, may change in any release, and are not documented. A flag or a `.loki/config.yaml` key that sets the same thing is named in the row, and a flag wins over the variable.

## Running a change

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_PROVIDER` | `--provider`, `provider` | claude | Which coding provider runs the work. opencode is unproven: no run of it has been finished and priced. Any other name exits 2 with the replacement. One of: claude, opencode. |
| `LOKI_PRD_FILE` | - | no file | Path to a spec file, in place of the argument to loki start. |
| `LOKI_NO_RESUME` | `--fresh` | an interrupted run is offered for continuing | Set to 1 to skip that offer and start over. |
| `LOKI_PR_FORK` | - | on: a repo you cannot push to gets your fork | Set to 0 to stop Loki pushing to your fork when you cannot push to the repo. |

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
| `LOKI_MUTATION_STRICT` | - | on: a declared behavior change needs a test that fails before and passes after | Set to 0 to allow a run to reach VERIFIED without it. |
| `LOKI_PROJECT_SETTINGS` | - | off: the repo's own Claude settings are not loaded; its instruction files are put in the prompt | Set to 1 to load the repo's Claude settings too. |
| `LOKI_ALLOW_AGENT_GITHUB_TOKEN` | - | off: the GitHub tokens in your environment are withheld from the agent | Set to 1 to give the agent those tokens. |
| `LOKI_ENTERPRISE` | - | off | Set to true for a company install: usage reports turn off (docs/PRIVACY.md). |
| `LOKI_AIRGAP` | - | off | Set to true where nothing may leave the machine (docs/air-gapped.md). |
| `LOKI_TELEMETRY_DISABLED` | - | see docs/PRIVACY.md | Set to true to send no usage reports. DO_NOT_TRACK=1 does the same. |
| `LOKI_RECEIPT_SIGNING_KEY` | - | a key made on first run | The Ed25519 private key that signs receipts, as PEM text. LOKI_RECEIPT_SIGNING_KEY_FILE names a file instead. |

## Models and providers

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_MODEL_ROUTE` | - | the Claude models | Route the Claude harness to another model: kind is openrouter, ollama, lmstudio, llamacpp, vllm or custom. |
| `LOKI_MODEL_BASE_URL` | - | none | The base URL a custom route needs. |
| `LOKI_MODEL_OVERRIDE` | - | the provider's own choice | Use this model for every session. A route such as ollama/qwen3-coder works too. |
| `LOKI_OPENCODE_MODEL` | `--model` | opencode's own choice | The model id passed to opencode, for example openrouter/deepseek/deepseek-v3.2. |

## The Hub

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_CONTROL` | - | on | Set to 0 to turn the Control Plane off: runs are not shipped to it and loki control starts nothing. |
| `LOKI_CONTROL_TOKEN` | - | none needed on loopback | The token a Hub that is not on loopback requires. Never printed. |
| `LOKI_CONTROL_DB` | `--db` | ~/.loki/control/control.db | The Hub's SQLite file. |
| `LOKI_TENANCY` | - | off | Set to 1 for organisations, roles and scoped tokens (docs/authentication.md). |

## Support

| Variable | Also set by | When unset | What it does |
| --- | --- | --- | --- |
| `LOKI_NO_UPDATE_CHECK` | - | on | Set to 1 to skip the check for a newer release. |
| `LOKI_NO_COMPLETIONS` | - | completions are installed on the first terminal run | Set to 1 to skip installing shell completions. |
| `LOKI_TS_ENTRY` | - | the bundled program | Run a different built loki.js, for a custom build or a test. |

