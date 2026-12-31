# CLI modernization inventory

Generated from `loki-ts/src/cli/registry.ts` by `bun loki-ts/scripts/gen-cli-modern-doc.ts`. Do not edit by hand; the registry guard fails when this file is stale.

Classes: KEEP (the core commands in `loki help all` and completions), HIDE (keeps working, never shown: machine consumers, CI, dev and enterprise ops), FOLD (behavior moves into the command in the Replacement column; the old name stays a hidden alias that runs unchanged; the replacement may not exist yet), REMOVED (no dependent found; bin/loki exits 2 with the replacement line).

## Counts

- KEEP: 13
- HIDE: 55
- FOLD: 32
- REMOVED: 61
- Total rows: 161
- Registry paths (commands and nested subcommands): 395

## Commands

Evidence (#777): real run, test suite (a passing leg in a finished log of Loki's own tests on a release tree) or code only (nothing has shown it working; it still runs). `loki --help` lists only commands shown by a real run or a test suite; the code-only core commands are named in one line and listed under Experimental in `loki help all`.

| Command | Where dispatched | Class | Evidence | Reason | Replacement |
| --- | --- | --- | --- | --- | --- |
| version | loki-ts/src/cli.ts | HIDE | code only | Bun-native, no legacy dependency |  |
| status | loki-ts/src/cli.ts | KEEP | test suite | Reads both engines; fold legacy fields into the v10 view |  |
| stats | loki-ts/src/cli.ts | HIDE | code only | Numbers per run (stats stages: where the time, dollars and tokens of a piece go); what became of changes is report scorecard |  |
| doctor | bun route, bash fallthrough | KEEP | test suite | Core onboarding gate |  |
| provider | bun route, bash fallthrough | FOLD | code only | Provider-agnostic core | loki config set provider NAME |
| memory | loki-ts/src/cli.ts | HIDE | code only | TypeScript; the project store is gone, the folder .loki-knowledge/ is what Loki remembers |  |
| lessons | loki-ts/src/cli.ts | HIDE | code only | R3 approved learning; the same subtree as loki memory lessons |  |
| knowledge | loki-ts/src/cli.ts | HIDE | code only | Shown by doctor --repo; the visible command list stays at 11 |  |
| ask | loki-ts/src/cli.ts | HIDE | code only | Reads the same knowledge sources as the first implement brief; the visible command list stays at 11 |  |
| wide | loki-ts/src/cli.ts | HIDE | code only | Reads the knowledge layer of this machine; the visible command list stays at 11 |  |
| rollback | loki-ts/src/cli.ts | FOLD | code only | Checkpoint restore is engine-neutral | loki undo <run> |
| backup | autonomy/loki | REMOVED |  | Removed | Use: loki control backup <file> |
| restore | autonomy/loki | REMOVED |  | Removed | Use: loki control restore <file> |
| receipt | bun route, bash fallthrough | KEEP | code only | The Evidence Receipt |  |
| proof | bun route, bash fallthrough | KEEP | code only | Alias of receipt |  |
| wiki | bun route, bash fallthrough | FOLD | code only | Bun-native knowledge feature | loki chat |
| control | loki-ts/src/cli.ts | KEEP | test suite | D56 control plane, on by default |  |
| runs | loki-ts/src/cli.ts | FOLD | code only | R100-008: one list over the loki projects registry | loki status |
| intent | loki-ts/src/cli.ts | FOLD | code only | Read-only intent view | loki status <run> |
| kpis | autonomy/loki | REMOVED |  | It read council and iteration files nothing writes; one of the four reports the scorecard replaces | Use: loki report scorecard |
| improve | loki-ts/src/cli.ts | HIDE | test suite | New: no command owns cross-run failure causes; stats --outcomes owns numbers per run, lessons owns PR lessons |  |
| report | bun route, bash fallthrough | HIDE | code only | Mixed route; only scorecard is Bun |  |
| crash | loki-ts/src/cli.ts | HIDE | code only | Local-only crash plumbing |  |
| contract | loki-ts/src/cli.ts | HIDE | code only | v10 delivery contract |  |
| start | bun route, bash fallthrough | KEEP | real run | One engine (engine10); flags still legacy-shaped |  |
| slack | loki-ts/src/cli.ts | HIDE | code only | Bun-native integration |  |
| queue | loki-ts/src/cli.ts | FOLD | code only | Governor-aware batch of issue-mode runs | loki start owner/repo#1 owner/repo#2 |
| runner | loki-ts/src/cli.ts | HIDE | code only | The queue worker as a runner (docs/runner.md) |  |
| outbox | loki-ts/src/cli.ts | HIDE | code only | Operator view of ticket and change-record deliveries |  |
| issues | loki-ts/src/cli.ts | FOLD | test suite | Mass issue pickup on the T7 queue | loki start owner/repo --label L --limit N --parallel K |
| claim | loki-ts/src/cli.ts | HIDE | code only | ADR-0007 branch claim and fence |  |
| undo | loki-ts/src/cli.ts | KEEP | code only | UNDO-1/2: --plan is read-only, apply behind LOKI_UNDO=1 |  |
| compare-fixes | loki-ts/src/cli.ts | HIDE | code only | No existing command compares fixes made outside one run |  |
| verify-pr | loki-ts/src/cli.ts | FOLD | real run | VPR-2: fail-to-pass check (VERIFIED from the issue, TESTED from the PR's own tests) | loki verify <PR url> |
| practice | loki-ts/src/cli.ts | KEEP | code only | The building half beside verify-pr --history; started only by a person |  |
| address | loki-ts/src/cli.ts | HIDE | code only | R1 PR review loop: one run per comment; --post pushes and replies on a Loki pull request, and elsewhere opens a pull request per fix |  |
| app-proof | loki-ts/src/cli.ts | HIDE | code only | #910: one script per line from a session that did not build the app, with a recording and a stub-out run; the label follows the lines only |  |
| answer | loki-ts/src/cli.ts | FOLD | code only | v10 blocked-run flow; review questions on NOT PROVEN runs | loki start --answer "<text>" |
| engine10 | loki-ts/src/cli.ts | HIDE | code only | The v10 engine |  |
| internal | loki-ts/src/cli.ts | HIDE | code only | Hidden plumbing |  |
| completion | loki-ts/src/cli.ts | HIDE | code only | Hidden plumbing; completions install themselves |  |
| completions | loki-ts/src/cli.ts | HIDE | code only | Alias of completion |  |
| __complete | loki-ts/src/cli.ts | HIDE | code only | Hidden plumbing for generated completions |  |
| help | autonomy/loki | HIDE | code only | Core |  |
| chat | autonomy/loki | KEEP | code only | Provider-neutral conversational verb |  |
| edit | autonomy/loki | FOLD | code only | Provider-neutral single-edit verb | loki "<change>" --no-pr |
| diff | autonomy/loki | FOLD | code only | Passes extra args to git diff | loki status <run> |
| models | autonomy/loki | FOLD | code only | Provider-neutral model tiers | loki config list |
| setup | autonomy/loki | REMOVED |  | Onboarding gate | Use: loki doctor --fix |
| quick | autonomy/loki | FOLD | code only | Routes to the v10 lean path by default | loki "<task>" --no-pr |
| quickstart | autonomy/loki | REMOVED |  | Onboarding path | Use: loki "<what you want done>" in an empty folder |
| init | autonomy/loki | REMOVED |  | Templates predate v10 | Use: loki "<idea>" in an empty folder |
| template | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki start "<one-line goal>" |
| verify | loki-ts/src/cli.ts | KEEP | test suite | One command: the change in this folder, or the signed receipt of a run |  |
| keys | loki-ts/src/cli.ts | FOLD | code only | Receipt signing | loki receipt key |
| review | autonomy/loki | HIDE | code only | Gates are legacy-shaped |  |
| dashboard | autonomy/loki | FOLD | code only | Overlaps Control Plane | loki control open |
| config | autonomy/loki | KEEP | code only | Mixed legacy keys |  |
| mcp | loki-ts/src/cli.ts | HIDE | code only | Engine-neutral |  |
| acp | loki-ts/src/cli.ts | HIDE | code only | Engine-neutral |  |
| stop | autonomy/loki | KEEP | test suite | Session control |  |
| pause | bun route, bash fallthrough | FOLD | code only | Session control; Bun writes the Loki 10 run request, bash keeps the legacy PAUSE file | loki stop --graceful |
| resume | bun route, bash fallthrough | FOLD | code only | Session control; Bun clears a Loki 10 pause, bash keeps the legacy resume | loki start |
| cancel | bun route, bash fallthrough | FOLD | code only | Session control; Loki 10 only | loki stop --graceful |
| why | autonomy/loki | REMOVED |  | Removed | Use: loki status |
| next | autonomy/loki | REMOVED |  | Removed | Use: loki status |
| logs | autonomy/loki | FOLD | code only | Engine-neutral | loki status |
| ship | autonomy/loki | REMOVED |  | Delivery | Use: loki deploy |
| deploy | loki-ts/src/cli.ts | KEEP | code only | Delivery |  |
| import | autonomy/loki | REMOVED |  | Spec intake | Use: loki start <ref or file> |
| github | autonomy/loki | HIDE | code only | Integration |  |
| issue | autonomy/loki | REMOVED |  | Issue-mode | Use: loki start owner/repo#N |
| ci | autonomy/loki | HIDE | code only | Engine-neutral |  |
| modernize | bun route, bash fallthrough | HIDE | code only | transform/cli.ts; heal stays a bash command; migrate was removed |  |
| share | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki receipt share <run id> |
| assets | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki chat |
| export | autonomy/loki | FOLD | code only | Duplicates report export | loki verify <run> --sarif |
| notify | autonomy/loki | REMOVED |  | Removed | Notices of a run need no command; loki doctor --parts names the channels, loki control notify test sends a test notice |
| tour | bun route, bash fallthrough | HIDE | code only | Onboarding: step 3 of the first-hour page (#923) |  |
| wow | autonomy/loki | REMOVED |  | Onboarding: loki tour --live | Use: loki tour --live |
| try | autonomy/loki | REMOVED |  | Onboarding: never touches your checkout | Use: loki start <repo url> --no-pr from a fresh clone |
| factory | autonomy/loki | REMOVED |  | propose, execute, operate unchanged | Use: loki start -v |
| welcome | autonomy/loki | REMOVED |  | Onboarding | Use: loki doctor |
| onboard | bun route, bash fallthrough | HIDE | code only | Local stack and test hints, organization scan and opt-in setup pull request |  |
| setup-skill | autonomy/loki | FOLD | code only | Setup | loki doctor --fix |
| self-update | autonomy/loki | HIDE | code only | Maintenance |  |
| self_update | autonomy/loki | HIDE | code only | Alias of self-update |  |
| update | autonomy/loki | HIDE | code only | Alias of self-update |  |
| remote | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki status |
| rc | autonomy/loki | REMOVED |  | Alias of remote |  |
| cockpit | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki control serve |
| code | autonomy/loki | REMOVED |  | Overlaps wiki | Use: loki chat |
| context | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki chat |
| ctx | autonomy/loki | REMOVED |  | Alias of context |  |
| secrets | autonomy/loki | HIDE | code only | Security |  |
| api | autonomy/loki | REMOVED |  | Engine-neutral | Use: loki control serve, loki control stop or loki control status |
| sandbox | autonomy/loki | HIDE | code only | Isolation |  |
| docker | autonomy/loki | HIDE | code only | Isolation |  |
| web | autonomy/loki | REMOVED |  | Overlaps Control Plane UI | Use: loki control serve |
| preview | autonomy/loki | FOLD | code only | Delivery | loki deploy |
| telemetry | autonomy/loki | HIDE | code only | Privacy surface; no config key replaces it yet |  |
| otel | autonomy/loki | HIDE | code only | Alias of telemetry |  |
| explain | autonomy/loki | REMOVED |  | Knowledge | Use: loki chat |
| docs | autonomy/loki | REMOVED |  | Removed | Use: loki wiki generate, or loki start "write the docs for <path>" |
| test | autonomy/loki | REMOVED |  | Removed | It wrote test stubs for the removed legacy loop; use: loki start "add tests for <path>" |
| voice | autonomy/loki | REMOVED |  | Experimental | Use: loki start |
| own | autonomy/loki | FOLD | code only | Legacy handoff | loki chat |
| handoff | autonomy/loki | FOLD | code only | Alias of own |  |
| secure | autonomy/loki | REMOVED |  | Security | Use: loki doctor |
| compliance | autonomy/loki | HIDE | code only | Enterprise |  |
| enterprise | autonomy/loki | HIDE | code only | Enterprise |  |
| projects | autonomy/loki | FOLD | code only | Engine-neutral | loki control serve |
| audit | autonomy/loki | HIDE | code only | Enterprise |  |
| cost | autonomy/loki | HIDE | code only | Spend so far; loki start --dry-run quotes a run, it does not report spend |  |
| metrics | loki-ts/src/cli.ts | HIDE | code only | The one reader of the measure table; the Hub page, the API and the CSV count the same rows |  |
| sentrux | autonomy/loki | REMOVED |  | Legacy gate input | Use: loki start |
| magic | autonomy/loki | HIDE | code only | Legacy UI generator |  |
| estimate | loki-ts/src/cli.ts | FOLD | code only | Estimates the legacy PRD flow | loki start <PRD> --dry-run |
| plan | autonomy/loki | FOLD | code only | Legacy PRD flow | loki start <PRD> --dry-run |
| grill | autonomy/loki | FOLD | code only | Legacy PRD flow | loki start <PRD> --dry-run |
| spec | autonomy/loki | FOLD | code only | Legacy PRD flow | loki start <PRD> --dry-run |
| backlog | autonomy/loki | FOLD | code only | Drives legacy RARV per issue | LOKI_START_PARALLEL=K loki start owner/repo --label L |
| workspace | loki-ts/src/cli.ts | HIDE | code only | Control Plane spawns workspace run; users get it via start --workspace |  |
| council | autonomy/loki | REMOVED |  | Legacy RARV gate | It drove the removed legacy loop; use: loki start "<goal>" |
| compound | autonomy/loki | REMOVED |  | Legacy memory pipeline | It drove the removed legacy loop; use: loki start "<goal>" |
| cluster | autonomy/loki | REMOVED |  | Legacy RARV | It drove the removed legacy loop; use: loki start "<goal>" |
| optimize | autonomy/loki | REMOVED |  | Legacy RARV | It drove the removed legacy loop; use: loki start "<goal>" |
| ultracode | autonomy/loki | REMOVED |  | Legacy Claude-only | It drove the removed legacy loop; use: loki start "<goal>" |
| monitor | autonomy/loki | REMOVED |  | Legacy engine state | It drove the removed legacy loop; use: loki start "<goal>" |
| watch | autonomy/loki | REMOVED |  | PRD flow | Rerun with: loki start <PRD> |
| watchdog | autonomy/loki | REMOVED |  | Legacy engine | It drove the removed legacy loop; use: loki start "<goal>" |
| cleanup | autonomy/loki | REMOVED |  | Legacy run.sh orphans | It drove the removed legacy loop; use: loki start "<goal>" |
| state | autonomy/loki | REMOVED |  | Removed | It read a store that nothing writes; use: loki status |
| agent | autonomy/loki | FOLD | code only | Legacy engine | loki start "<goal>" |
| agents | autonomy/loki | HIDE | code only | Custom child agents are still read by reviewers |  |
| trigger | autonomy/loki | HIDE | code only | Event automation server (FR03 extends it) |  |
| failover | autonomy/loki | REMOVED |  | Removed | It configured the removed legacy loop; use: loki start "<goal>" |
| reset | autonomy/loki | REMOVED |  | Legacy engine | It drove the removed legacy loop; use: loki start "<goal>" |
| merge | autonomy/loki | HIDE | code only | Control Plane merge list and run; policy is answered by Bun |  |
| journeys | loki-ts/src/cli.ts | HIDE | code only | What a change must keep working before it merges without a reviewer |  |
| deliver | loki-ts/src/cli.ts | HIDE | code only | Delivery under journeys a person confirmed |  |
| policy | autonomy/loki | HIDE | code only | Enterprise policy engine (src/policies/check.js) |  |
| heal | autonomy/loki | HIDE | code only | Referenced by docs; no engine10 consumer verified |  |
| migrate | autonomy/loki | REMOVED |  | Superseded by modernize | Use: loki modernize <repo> --to "<target>" |
| dogfood | autonomy/loki | REMOVED |  | Legacy engine | It drove the removed legacy loop; use: loki start "<goal>" |
| steer | autonomy/loki | FOLD | code only | Session control | loki chat --attach |
| outcomes | autonomy/loki | HIDE | code only | The local ledger is replaced by report scorecard |  |
| worktree | autonomy/loki | REMOVED |  | Legacy parallel mode | It drove the removed legacy loop; use: loki start "<goal>" |
| wt | autonomy/loki | REMOVED |  | Alias of worktree |  |
| checkpoint | autonomy/loki | REMOVED |  | Legacy engine | Use: loki rollback list, then loki rollback to <id>. To undo a run: loki undo <run-id> --plan |
| cp | autonomy/loki | REMOVED |  | Alias of checkpoint |  |
| analyze | autonomy/loki | REMOVED |  | Legacy analyze flow | Use: loki start "<goal>" |
| demo | autonomy/loki | REMOVED |  | Legacy engine demo | Use: loki tour |
| run | autonomy/loki | REMOVED |  | Alias; use start | Use: loki start with the same arguments |
| trust-metrics | autonomy/loki | REMOVED |  | Nothing writes its sources since the legacy loop was removed | Use: loki status --json |
| trust | autonomy/loki | REMOVED |  | One policy decides what may merge without a reviewer | Use: loki merge policy, which shows the record of each kind of change |
| legacy | autonomy/loki | REMOVED |  | There is one engine since 11.0.0 | There is one engine now; use: loki start "<goal>" |
| bench | autonomy/loki | REMOVED |  | It ended in a refusal | Use: loki report scorecard |
| syslog | autonomy/loki | REMOVED |  | It printed success without sending | Use: loki audit stream add NAME --to syslog+tls://HOST:PORT |
| serve | autonomy/loki | REMOVED |  | Alias; use api start | Use: loki control serve |
| open | autonomy/loki | REMOVED |  | Alias; use dashboard open | Use: loki control serve |

## Registry gaps (nested paths dispatched but not yet in the registry)

- audit: 8
- code: 5
- compliance: 1
- config: 4
- context: 5
- cost: 7
- deploy: 1
- enterprise: 2
- explain: 5
- export: 7
- github: 7
- import: 1
- init: 21
- issue: 2
- magic: 12
- memory: 6
- metrics: 7
- modernize: 2
- next: 1
- notify: 6
- onboard: 5
- own: 1
- pause: 1
- preview: 1
- projects: 8
- proof: 2
- provider: 3
- quick: 1
- resume: 1
- rollback: 2
- secrets: 2
- secure: 3
- setup-skill: 1
- share: 7
- ship: 1
- syslog: 3
- telemetry: 1
- template: 4
- version: 1
- web: 1
