# Exit codes

Interpret the code for the command you ran. A higher number does not indicate a more serious failure. For example, 5 is STALLED on the local engine and TESTED on a pull request review.

The engine, verification and pull request tables are generated from their exit mappings by `scripts/generate-stale-zero.sh`. An exit code alone never authorizes a merge or a deployment. Require the signed evidence, matching revisions, trusted policy and current host state.

## Local delivery checks

| Command | Success | Hold or failure | Usage |
| --- | --- | --- | --- |
| `loki tour --delivery` | 0 after the local store walkthrough, including rollback | 1 for an incomplete walkthrough, 130 on interrupt, 143 on termination | 64 |
| `loki deploy program ID --plan` | 0 when local checks pass | 1 for a hold or incomplete evidence | 2 |

The [store example and program review](DEPLOYMENT.md#try-the-whole-flow-locally) never authorize a live change.

## Removed commands

A command that was removed (for example `loki council`, `loki init`, `loki ship`)
exits 2 before any engine, provider check or model call, prints nothing on
stdout and one line on stderr: `loki: 'loki NAME' was removed. <replacement>.` The full list is the REMOVED class in `docs/CLI-INVENTORY.md`.

## `loki start`

Two contracts, and which one you get depends on an environment variable. This
is the part most likely to surprise a script author.

### Default (local, CI)

The run outcome and its exit code are in the "Run outcomes" table below. Usage
errors are distinct from run outcomes: `loki start` with an unknown option exits
64, and `loki quick` with no task description exits 64 (they were 1 and 2). A
missing provider CLI exits 2 before any spend, and so does a working directory
that is not a repository (`loki: not inside a git repository`). A PRD path
that does not exist also exits 2 (`PRD file not found`). A gate that needs to
tell "crashed" from "failed the quality gate" in a platform job can also opt
into the durable contract further down.

### Run outcomes (engine10, the default engine)

This table applies to a single engine run. Usage and preflight can fail before the engine produces an outcome. A goal with multiple work orders has its own completion and hold logic.

<!-- generated:run-exits -->
| Engine outcome | Default | Durable state | Next step |
|---|---|---|---|
| VERIFIED | 0 | 0 | Check the signed result, target and merge policy for this head. |
| ALREADY_SATISFIED | 0 | 0 | The behavior was already present. There may be no change to merge. |
| FAILED | 1 | 20 | Inspect the failing check or event log before retrying. |
| NOT_PROVEN | 6 | 20 | Read what is left. A TESTED label also uses this code. |
| BUDGET_STOP | 3 | 20 | Review the time or cost limit before continuing. |
| BLOCKED | 4 | 20 | Resolve the conflicting requirements. |
| STALLED | 5 | 20 | The same failures remain after a fix. Investigate before retrying. |
| CANCELLED | 130 | 130 | Inspect the last event and resume state. SIGTERM returns 143. |
<!-- /generated:run-exits -->

The run prints the outcome on its `Outcome:` line, then four lines: what is done, what is left, whose turn it is and the one next step. The same
four lines are on the pull request, on the issue and in `loki status`. `.loki/runs/<run>/result.json` holds them for a script (`label`, `left`,
`next.command`). It is written when nothing can change the result any more, which is after the last check that follows a pull request.

A gate that treated every nonzero code as failure keeps working. A gate that tested `-eq 1` for "failed or partial" must now also accept 6.

### With `LOKI_DURABLE_STATE=1` (the platform contract)

Use the durable column for jobs that must distinguish a terminal result from an infrastructure interruption. A retry with unchanged inputs will not resolve a deterministic hold. Check setup and argument errors before retrying other nonzero exits. A cancelled run keeps its signal code.

### Workspace and program goals

A workspace command can stop before a worker runs. Invalid workspace settings return 2. A held program can return 130, including when a shared budget cannot be accounted for. Read the program record and its stop reason before interpreting this as a signal. A goal with no qualifying result cannot advance to deployment. See [Workspaces](WORKSPACES.md).

Helm wires this up for you: `worker.exitCodes.terminalFailure` (default 20)
feeds the Job's `podFailurePolicy`, so a deterministic failure fails the Job
immediately instead of burning `backoffLimit`. Requires Kubernetes 1.31+.

## Five endings

A run or a queue item ends in one of five ways. The ending is decided by rule from facts the worker already holds (`loki-ts/src/runner/endings.ts`), not by a model.

| Ending | Plain words | What happens next | Counts against the three tries |
|---|---|---|---|
| done | Done. | Completed. | No |
| failed | It ran and the checks said no. | Failed; the queue does not retry it. | Yes |
| not now | Not now. Loki will come back to it. | Handed back with a time to try again (the provider away, a usage limit, a code host that does not answer, a lost box, a company budget set aside for runs still going). After 24 hours of not now in all it is held. | No |
| held | Held. A person is needed. | Waits, never leased, until a person runs `loki queue unhold <item>`. Causes: access refused (401, 403, 404), an expired login, lost three times with no new checkpoint, 24 hours of not now, the asker's permission or access withdrawn ([authorization.md](authorization.md#when-access-is-taken-away)), the repository removed from the organisation. A withdrawn request is not released with `unhold`: ask for it again. | No |
| unknown | Loki cannot tell whether something it sent arrived. A person needs to look. | Held with the cause unknown act. This includes a lost runner when the Hub has received the record that its run started a push or a pull request, unless the item is a GitHub issue, whose next run reads the open pull request. | No |

`loki queue work --once` returns 75 when it hands an item back for a later
attempt and 77 when it holds one for a person. `loki start` keeps the engine
codes above. Its setup refusals use 2 and usage errors can return 64.

## `loki resume`

A successful request to release a pause does not establish that the work passed verification. When the engine recovers an interrupted run, check its exit status and the signed result separately.

- Use the complete run ID to select one job. Reserve the bare command for the current session.
- If the run has already finished or reached publication, `loki start --resume RUN_ID --no-pr` refuses to publish it. A normal resume can retry a previously requested pull request. Check the original request before resuming.
- Supplying a replacement `--spec` is a usage error (2). Start a new run to change the request.
- A missing or changed specification snapshot prevents recovery (4). Review the saved work before starting again. Do not clear someone else's pause to get past this refusal.

## `loki quick`

A task passed to `loki quick` uses the [engine outcome table](#run-outcomes-engine10-the-default-engine)
with pull request creation disabled. The standard and durable columns both apply.
Missing task text exits 64 when there is no run to resume. Use `loki status --json`
to inspect the run.

## `loki verify`

Choose the form that answers your question. These commands keep their own exit
codes even with `LOKI_DURABLE_STATE=1`.

| Invocation | What Loki checks |
|---|---|
| `loki verify` | The newest Loki 10 run receipt, including a recorded worktree run. If there is no run, the current change. |
| `loki verify --base REF --json` | The committed diff from the merge base to HEAD. Use `--base` for a branch named `e10-...`. |
| `loki verify --json` | The current change, even when a run exists. |
| `loki verify e10-ID --json` | The named run receipt. Moving `--json` before the ID has the same effect. |
| `loki verify path/to/receipt.json` | A receipt file. Use `./NAME` to select a file named like a run, or `--` before a path starting with a dash. |
| `loki verify --fast [ROOT] --json` | A local scan of files under the selected root. |
| `loki verify <PR URL>` | The [pull request verifier](#loki-verify-pr-and-loki-start-pr-url). |

<!-- generated:verify-exits -->
### Change verification

| Code | Meaning |
|---|---|
| 0 | VERIFIED for the checked diff. |
| 1 | CONCERNS from a below-threshold finding, unresolved base or inconclusive evidence. |
| 2 | BLOCKED by a finding, or outside a Git repository. |
| 3 | No changes against the resolved base, or verification could not finish. |
| 64 | Unknown option, missing value or extra argument. |

### Run receipt verification

| Code | Meaning |
|---|---|
| 0 | The integrity and run outcome checks passed, or an unsigned receipt was explicitly accepted. |
| 1 | TAMPERED. Inspect the receipt, signed files and event log. |
| 2 | UNCHECKED, including a named run with no receipt. Invalid receipt arguments also use this code. |
| 3 | UNSIGNED and refused. |
| 4 | The run outcome or the required independent evidence did not qualify. |
| 66 | No latest run exists for a receipt option without a target. |

### `loki verify --fast`

| Code | Meaning |
|---|---|
| 0 | PASS. Files were scanned with no blocking finding. |
| 1 | FAIL. At least one blocking finding. |
| 2 | The scan root is missing or is not a directory. |
| 3 | INCONCLUSIVE. No files were scanned, or one could not be read. |
| 64 | Unsupported option or invalid arguments. |
<!-- /generated:verify-exits -->

### Reading the result

When the base holds commits the branch lacks, the build and tests also run on the
merge of the two (the `merge_result` gate), and a merge that fails or cannot be
checked is never VERIFIED.

For a change, `--json` writes the evidence document to stdout and the human
summary to stderr. Read `verdict` and `exit_code` together. An empty diff normally
returns CONCERNS with exit 3. A finding takes precedence and can return 1 or 2.
`--check-fresh` reads the saved evidence and returns 0 for fresh, 2 for stale
and 3 if freshness cannot be checked. Freshness checks the local base and head
commits and requires a clean checkout both during grading and now. Recheck
older reports that lack `subject.base_sha`. A fresh report can still describe a
failed change. `--check-fresh` does not contact a host or rerun the tests.

For a local comparison, use `loki verify --base main --no-llm --explain` from
a clean checkout. Use the branch the change targets in place of `main`. The
`proof_search` counts describe which related test files Loki considered for
independent proof. It considers up to four groups of eight unchanged files and
starts another group only while proof is missing and the first minute has not
elapsed. A running group can finish later. It considers up to 20 added or
edited test files separately. A test supplied with the fix cannot establish
independent proof. Check that the original failing case ran and passed. A
passing file can hide a skipped or replaced case. A change to inputs, expected
answers or test setup can invalidate the comparison even if the test file
itself is unchanged. Loki checks supported runner output and dependencies it
can identify. It cannot establish that arbitrary test programs are independent.
The project's own test command may require installed dependencies even when
no model is used.

`--fast --json` emits a separate scan result
with `verdict`, file counts and findings.

For a run, `--json` reports `run_id`, `verdict` and `exit_code` when a receipt
verdict is available. An explicit missing run returns UNCHECKED and exits 2.
A receipt-only option such as `--allow-unsigned` or `--export-dsse` without a
target asks for the newest run and exits 66 if there is none. Errors before a
verdict may leave stdout empty.

### Receipt options

- `--pubkey FILE` or `--pubkey=FILE` checks the signature against the supplied
  Ed25519 JWK or PEM key. Missing, repeated or unusable keys exit 2.
- `--allow-unsigned` or `LOKI_VERIFY_ALLOW_UNSIGNED=1` explicitly accepts an
  intact unsigned receipt with a qualifying run outcome. It provides no proof of
  signature. With `--pubkey` an unsigned receipt still exits 3. An unsuccessful
  run still exits 4. Tampered or unchecked results never pass.
- `--max-age DUR` (such as `7d`, or seconds) rejects a receipt signed longer
  ago than that, or with no signing time: UNCHECKED, exit 2.
- `--require-exogenous` or `LOKI_VERIFY_REQUIRE_EXOGENOUS=1` checks who supplied
  a passing check. An unrelated pre-existing test can satisfy it. A qualifying
  receipt with no such evidence exits 4.
- For a stronger check, set `LOKI_RECORD_PRIOR_TEST=1` when starting a run, then
  use `loki verify RUN_ID --require-prior-test`. The run can spend extra time
  comparing unchanged tests against the base and the exact change. Verification
  reads the signed result without running project code. It requires a matching
  named test whose assertion failed before the fix and passed afterward.
  One case can miss other inputs or requirements. For example, a reservation
  test with four units cannot rule out a bug that only affects larger orders.
  This option applies to a single signed run. Missing or unsupported comparisons
  hold an otherwise qualifying receipt with exit 4. Existing receipts keep
  their ordinary verdict. The option grants no permission to merge or deploy.
- To ask for one existing test to be fixed, use its exact name as the whole
  task, for example `loki start '[check: calc.test.ts > prior order]' --no-pr`.
  Use one line with a relative path and the full case name. The link accepts
  one case without commas or brackets. The matching test must be unchanged,
  fail on an assertion on the base commit and pass on the verified change.
  Loki records that case in the signed receipt. For this single request the
  comparison can supply the evidence if the independent session left no proof
  script. Other requirements, a failed script and review findings still hold.
- `--export-dsse` prints a signed envelope on success. It exits 1 for tampering
  or an envelope supplied as input, 2 for unreadable, unchecked or unsigned
  input, 4 for an ineligible outcome and 66 for a missing signing key or
  missing latest run. Refusals leave stdout empty.
- `--label-version 2` measures the stronger label without changing the run.
  Exit 0 means measurement completed, regardless of the measured label.
  Usage exits 2, nothing to measure exits 3 and a missing run exits 66.

## `loki verify-pr` (and `loki start <PR url>`)

`loki verify-pr` has its own codes, and `loki start <PR url>` returns them unchanged (it runs verify-pr, not the engine, so
the run outcome table above does not apply). Details: [verify-pr.md](verify-pr.md).

<!-- generated:pr-exits -->
| Code | Result | Next step |
|---|---|---|
| 0 | VERIFIED | Check the trusted failing example, head and target before using the result. |
| 5 | TESTED | The change's own tests distinguish the two revisions. Supply an independent example. |
| 2 | NOT PROVEN, blocked | Correct the invocation or restore the sandbox and try again. |
| 3 | NOT PROVEN, no proof | Supply a trusted Check line or a test change. |
| 4 | NOT PROVEN | The checks ran and did not establish the change. Inspect both revisions. |
<!-- /generated:pr-exits -->

`loki verify FILE --repo OWNER/NAME --branch DEFAULT_BRANCH --commit SHA` checks a signed statement of a pull request check:
0 it holds and its label is VERIFIED, 1 it does not hold (`NOT ATTESTED`), 2 it was not checked, 4 it holds and the label is
another one. `loki verify-pr attest` (the sign job) exits 0 when it signed or there was no label to sign, 1 when it refused, 2 on usage.
`loki verify-pr reseal --from FILE` exits 0 (1 with `--require-verified` when the result is not VERIFIED or the
pull request does not target the default branch, 2 for a file that
is not a verify-pr result).

## `loki receipt verify <run-id>`

`loki receipt verify` and `loki proof verify` take one run ID. They use
the [receipt verification codes](#run-receipt-verification) after locating the receipt.
These wrappers return 66 for a missing receipt and 64 for a missing or extra ID,
`--help`, `-h` or the retired `--jwks` and `--human` options. To inspect a
receipt file by path, use `loki verify path/to/receipt.json`.

`loki receipt verify --pr <url> --pubkey FILE` checks the receipt comment on a pull request: 0 signed by that key for
the current head with a verified label, 4 the same with another label, 1 it does not check, 2 it cannot be decided,
64 usage.

`loki receipt chain` and `loki receipt passport` were removed with the
legacy proof pages; each prints one line and exits 2.

## `loki ci`

| Code | Meaning |
|---|---|
| 0 | Passed, or all findings are below `--fail-on` |
| 1 | Findings exceed the `--fail-on` threshold |
| 2 | Error: missing tools or invalid arguments |

Machine-readable output is `--format json` here, not `--json`.

## `loki doctor`

| Code | Meaning |
|---|---|
| 0 | Every required check passed. Optional warnings do not fail the command. |
| nonzero | At least one required check failed; the output names which |

The contract is identical for human-readable output and `--json`. JSON is
still emitted in full before the command exits nonzero, so automation can save
or parse the report while also using the process status as a readiness gate.

Safe as a preflight gate in an init container or pipeline step:

```sh
loki doctor || { echo "host is not ready"; exit 1; }
```

An absent optional provider CLI is a warning, not a blocker, so this will not
refuse to start over a tool you were never going to use.

## `loki review`

| Code | Meaning |
|---|---|
| 0 | No high or critical findings |
| 1 | At least one HIGH |
| 2 | At least one CRITICAL |

## Signals

`loki start` handles the usual terminating signals conventionally: 130 for
SIGINT (Ctrl-C), 143 for SIGTERM. Under the durable contract these are crashes
in the retryable sense -- a pod terminated by the scheduler resumes rather than
being treated as a completed build.

## Writing a gate

```sh
# Block a merge unless verification is clean. Note -ne 0, not -eq 2:
# a verifier ERROR (3) must not pass.
loki verify || { echo "not verified"; exit 1; }

# Kubernetes: let the platform decide whether to retry.
LOKI_DURABLE_STATE=1 loki start ./prd.md
rc=$?
case $rc in
  0)  echo "complete" ;;
  20) echo "terminal failure -- fix the spec or raise the budget, then re-submit" ;;
  *)  echo "crashed (rc=$rc) -- resume is safe" ;;
esac
```

Do not read an exit code through a pipe. `$?` after a pipeline reports the last
stage, so `loki verify | tee log` gives you `tee`'s status and always looks
successful. Use `${PIPESTATUS[0]}` in bash, or capture first and test after.

## `loki edit`

One provider pass, no loop.

| Code | Meaning |
|---|---|
| 0 | Edit done (or nothing to change, or `--dry-run` plan printed) |
| 1 | Provider pass failed, or `--verify` failed (nothing is committed) |
| 2 | Usage or setup error (no change text, not a git repo, claude or python3 missing, unsupported provider) |

## `loki run` (deprecated alias of `loki start <issue-ref>`)

Not changed. `loki run` with an unknown option exits 1 (it predates the 64 usage
contract and keeps its code); with no issue reference it exits 2. New scripts
should call `loki start` instead. `loki route` input errors (a missing PRD file,
or `--engine engine10` combined with a flag engine10 cannot honor) exit 2.

## Contract cases

These cases distinguish argument and setup failures from an engine outcome.
An empty diff uses exit 3 on the change verifier. `loki quick`, `loki start`
and `loki run` have no distinct empty-diff exit code.

| Case | Command and setup | Exit | Meaning |
|---|---|---|---|
| `verify-empty-diff` | `loki verify --base main` with no diff or other findings | 3 | Verifier error: nothing to check is never a pass |
| `verify-not-git` | `loki verify` outside a git repository | 2 | Could not check |
| `verify-unknown-flag` | `loki verify --no-such-flag` | 64 | Usage error |
| `run-unknown-flag` | `loki run --no-such-flag` | 1 | Legacy alias keeps its pre-64 code |
| `run-no-issue-ref` | `loki run` with no argument | 2 | Issue reference required |
| `quick-unknown-flag` | `loki quick --no-such-flag` | 64 | Usage error (from 11.5.0) |
| `quick-no-task` | `loki quick` with no argument | 64 | Usage error |
| `quick-not-git` | `loki quick fix the bug now` outside a git repository | 2 | engine10 preflight, before spend |
| `edit-unknown-flag` | `loki edit --no-such-flag` | 2 | Usage error |
| `edit-no-change` | `loki edit` with no change text | 2 | Usage error |
| `edit-not-git` | `loki edit "change x"` outside a git repository | 2 | Setup error |
| `start-unknown-flag` | `loki start --no-such-flag` | 64 | Usage error |
| `start-missing-prd` | `loki start missing-prd.md` | 2 | PRD file not found |
| `start-not-git` | `loki start fix the bug now` outside a git repository | 2 | engine10 preflight, before spend |

Migration note (11.5.0): `loki quick --some-typo` used to run a paid task whose text
was the flag. It now exits 64 before any spend. Task text that starts with `--` must
be rephrased or put after other words.

## Routing contract

Authoritative contract for which engine and adapter `loki start` and `loki quick` use for each input form. Inspect any call without running it:

```sh
loki route start <args> --json
loki route quick <args> --json
loki --explain-route <flag-first args>
```

The JSON carries `engine`, `adapter`, `provider`, `model`, `input_type`, `input`, `reason` and `capability_differences`. `capability_differences` is an empty list only for the full Claude Code path on the Loki 10 engine. A provider other than Claude lists at least one difference.

### Rules

- Argument order never changes the route: flags first or last, `--prd FILE` or a positional file, `--provider X` or `LOKI_PROVIDER=X`, `--engine X` or `LOKI_ENGINE=X` all resolve identically (the flag wins over the env var).
- Default engine is `engine10` for a PRD file (`.md`, `.json`, `.yaml`), an issue reference (`owner/repo#N` or an issue URL), a multi-word task and a one-word brief.
- There is one engine. `--engine legacy` and `LOKI_ENGINE=legacy` exit 2 with one line saying what to do instead: the legacy engine was removed. A PRD of any size runs engine10: one larger than 100000 bytes is passed as its file (`--prd PATH`), because Linux caps one argument or environment string at 128 KiB, and the sessions read the file with their own tools. A flag engine10 does not support, a provider with no engine10 invoker, and a machine with no working bun each exit 2 with the fix. Inside a repository, `loki start` or `loki quick` with no task exits 64 with the `loki "<goal>"` usage (after offering to resume an interrupted run); outside one, a bare `loki start` shows the offline sample receipt and exits 0.
- `--engine engine10` with an unsupported flag is refused (exit 2) instead of rerouted.
- A removed provider (`cline`, `aider`), from `--provider` or `LOKI_PROVIDER`, exits 2 before any routing, for every command, with one line:

  ```
  loki: provider 'cline' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), codex and gemini (in a container, through the Agent Client Protocol), and loki (Loki's own loop, any model behind an API, in a container). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER.
  ```
- A missing PRD file path is a usage error (exit 2).
- Adapter is `<engine>:<provider>`.
- Claude Code is the primary provider. The `loki chat` surface does not use this router; it is a separate interactive entry point.

### Invocation table

The table below is rendered from live `loki route --json` output.

<!-- route-table:begin -->
| Invocation (after `loki route`, unless it starts with `loki` or an env var) | Engine | Adapter | Capability differences | Reason |
|---|---|---|---|---|
| `start p.md` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start p.md --provider claude` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start --provider claude p.md` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start --prd p.md` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start p.json` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start p.yaml` | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
| `start "fix the bug"` | engine10 | engine10:claude | none | default: task input runs on engine10 regardless of flag order |
| `start fix the bug` | engine10 | engine10:claude | none | default: task input runs on engine10 regardless of flag order |
| `loki --explain-route --json "fix the bug"` | engine10 | engine10:claude | none | default: task input runs on engine10 regardless of flag order |
| `quick "fix the bug"` | engine10 | engine10:claude | none | default: task input runs on engine10 regardless of flag order |
| `quick fix the bug` | engine10 | engine10:claude | none | default: task input runs on engine10 regardless of flag order |
| `start owner/repo#5` | engine10 | engine10:claude | none | default: issue input runs on engine10 regardless of flag order |
| `start owner/repo#5 --provider claude` | engine10 | engine10:claude | none | default: issue input runs on engine10 regardless of flag order |
| `start https://github.com/owner/repo/issues/5` | engine10 | engine10:claude | none | default: issue input runs on engine10 regardless of flag order |
| `start hello` | engine10 | engine10:claude | none | default: brief input runs on engine10 regardless of flag order |
| `start p.md --provider opencode` | engine10 | engine10:opencode | 1 listed | default: prd input runs on engine10 regardless of flag order |
| `start p.md --engine engine10` | engine10 | engine10:claude | none | explicit: --engine engine10 |
| `LOKI_ENGINE=engine10 start p.md` | engine10 | engine10:claude | none | explicit: --engine engine10 |
| `start big.md` (over 100000 bytes, passed as its file) | engine10 | engine10:claude | none | default: prd input runs on engine10 regardless of flag order |
<!-- route-table:end -->
