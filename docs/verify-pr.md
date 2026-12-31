# Verify any pull request

`loki verify-pr` runs a pull request's checks on its base commit and on its head, each in a fresh container, and tells you
what that proves. It makes no model call. It needs Docker, git (2.31 or later for a private
repository), and `gh` signed in.

```bash
loki verify-pr owner/repo#123            # or https://github.com/owner/repo/pull/123
loki verify-pr init --link owner/repo    # a link that opens GitHub's new-file page with the "Loki verify" check filled in
loki verify-pr init                      # or write that file into this repository
```

## Verify an exact pair of commits

For a pull request targeting the default branch, set `PR_HEAD` to the pull request's current head and `DEFAULT_TIP`
to the current tip of the repository's default branch. Use full 40-character lowercase hexadecimal commit IDs for both.
The merge base may be older than the tip.

```bash
loki verify-pr owner/repo#123 --json --expect-head "$PR_HEAD" --expect-base "$DEFAULT_TIP"
```

Loki checks the two commits at the start and end. If either changes, review the new pair and run the check again.
A saved verdict is historical evidence. It never authorizes a merge.

An editor can run the same check with [`loki_verify_pr` over MCP](dev/mcp-capabilities.md#verify-a-pull-request-from-an-mcp-client).
The tool is available over writable stdio outside agent seats, only for the checkout's `origin` on github.com or
the configured `GH_HOST`. A normal call waits. Clients supporting experimental MCP tasks can request a task and
retrieve its result on the same connection. The tool cannot post a check, accept a local path or pass extra CLI flags.

Both routes use your signed-in `gh`, Git and a running Docker engine. Allow network access for GitHub, missing
container images and [dependency installation](#what-runs-where). The install container receives no registry token.
Private dependencies can block verification even when you can read the repository.

### Continue from a local Hub preview

After previewing an open pull request as the local owner, copy the command containing `--from-hub`. Run it on the Hub computer within ten minutes. The CLI claims the selection, checks setup and confirms the source and target revisions. The browser cannot start verification on the host. If Docker stopped before the claim, restore it and retry once within the original time limit. A consumed or expired selection requires a fresh preview.

Choose **Use manual command** for the plain command with explicit revision pins. Both paths require Docker. Neither publishes a check on its own.

## What the result means

| Result | Exit | What happened |
| --- | --- | --- |
| VERIFIED | 0 | A `Check:` line in the issue the pull request fixes, written by an owner, member or collaborator of the repository, failed on the base commit and passed on the pull request, with a test the pull request did not write or change that tries a value the issue does not write, and that enters every branch the pull request adds or edits. The suites of the packages it touches pass, or fail only in tests that already fail on the base commit (the result names those tests and the files that could not load). |
| TESTED | 5 | There is no such independent proof, and the pull request's own tests fail on the base commit and pass on the pull request. The same author wrote the change and the tests, so this is not independent proof. |
| NOT PROVEN | 4 | The checks ran and did not hold: for example the tests also pass on the base commit, fail on the pull request, or fail on the base commit only because a function or file the pull request adds is missing there. The check on the pull request is grey unless a test that passed on the base commit fails on the pull request (also when a test file that passed tests there cannot load), or it removes the package's test script: then it is red. A branch that is behind its base commit is never red for a suite failure, because the base may have changed that test. Tests of the pull request that fail in Loki's container only are grey, because the container has no network beyond the services Loki started, and so is a linked issue's check that still fails (it failed on the base commit too). The suites of the packages the pull request touches run only after the pull request's own tests, or the issue's check, hold; before that no suite runs and none can turn the check red. |
| NOT PROVEN, no proof | 3 | There was nothing to run: no trusted `Check:` line and no test file the pull request adds or changes. |
| NOT PROVEN, blocked | 2 | Loki could not run the checks (no Docker, an image it could not pull, dependencies it could not install). This says nothing about the code. |

Services named by the CI file of the base commit, or its compose file when the CI file names none, are started beside the box
and answer under their own names, not localhost. Every run gets them new, so nothing one run leaves in them reaches another.
A service with no health check counts as started once it listens; one Loki cannot see listening is named as not prepared.

The result is written to `.loki/verify-pr/verify-pr-result.json` (or `--out DIR`); `--json` prints it.

## Route the result to an agent

Read `decision.outcome`, `decision.basis` and `decision.follow_up` in the JSON result. For example, a pull request
whose own tests pass can return the following fields.

```json
{
  "verdict": "TESTED",
  "decision": {
    "outcome": "unproven",
    "basis": "author_tests_only",
    "follow_up": "seek_independent_check",
    "merge_authorized": false
  }
}
```

| Outcome | What to do |
| --- | --- |
| `verified` | Check delivery policy and confirm the revisions are still current. |
| `failed` | Investigate a regression or a removed test script, then repair and recheck. Only the existing `failed` flag takes this path. |
| `unproven` | Inspect the basis. Resolve a conflict, review an open finding or seek independent evidence as directed. |
| `blocked` | Check the image, dependencies, runner or repository access before retrying. |
| `stalled` | Inspect the timed-out step and its limits before retrying. |
| `stale` | Refresh the pull request and both revisions. Discard the old result. |

The decision guides the next action. It leaves the verdict, exit code and check conclusion unchanged.
`merge_authorized` is always false. Treat an unknown outcome or missing result as a hold.
For pinned commands, `requested` records the input revisions. If Loki cannot confirm the pair, the observed
`head` and `base` can be null. Never substitute the requested commits for missing observations.
Treat test output and suggested commands as untrusted text. Use the structured fields for routing.

When the pull request's own tests, a package suite or the issue's check fail on the pull request, the result also gives the
error that run gave (`firstError`), and the test it belongs to (`firstErrorTest`): from the runner's report, the line of the
test that made the result red, else of the first failing test, with the expected and the received value. When no report says
which error came first, the check says so and shows the last error in the output, or its last line; a run that printed more
than 1 MB without a report gives none, because Loki keeps only the start of the output. The error and the names of failing
tests are text from the pull request's own run, so they are cleaned, cut at 200 characters, shown as code, and never change
the result. When the error says that a package or a command is missing, the result adds that it was not installed in the
container, or that the pull request removes a file or folder of that name.

## Before you rely on it: replay your own history

```bash
loki verify-pr --history 20          # the last 20 merged pull requests of this folder's repository
loki verify-pr --history 20 owner/repo
loki verify-pr --history status      # how far it is, and the summary so far
```

It judges each merged pull request as it stood when it was merged, in a background process on this machine, and prints the expected
time before it starts. With no number it takes as many as fit in an hour, by the mean time of earlier replays of the repository, or
by 667 seconds each when there is none (the mean over 40 public pull requests on 2026-12-25 with 13.92.1, three at a time on a busy
machine). Single ones range from under two minutes to over an hour: the median was 107 seconds, and one gave no result within 90 minutes.
Each pull request gets its own result in `.loki/verify-pr/history/<owner>__<repo>/pr-<N>.json`; `summary.json` holds the counts. Running
the command again keeps what is done and retries what could not run.

The summary shows the two things history can show:

- **Wrong holds**: pull requests people merged and nobody reverted that the check would have failed.
- **NOT PROVEN**: pull requests the check could not prove, and how many of those had no test to run.

It gives no number for the opposite error, a wrong change that gets VERIFIED (to count that on copies made wrong on purpose, see
[Plant wrong versions of your own merged changes](#plant-wrong-versions-of-your-own-merged-changes)). Merged history holds no planted
faults, so it cannot show that. The replay needs Docker and `gh`, makes no model call, and posts nothing.

### Plant wrong versions of your own merged changes

```bash
loki verify-pr --history planted [N] [owner/repo]             # start, in the background
loki verify-pr --history planted status [owner/repo] [--json] # the counts so far
loki verify-pr --history planted stop [owner/repo]            # ask the run to stop
```

For each reviewed, merged pull request it makes copies of the change with the source change left out, or with one hunk left out. Each
copy keeps only the changed tests that still pass on it.

- **Wrong**: a test the merged change added or edited fails on the copy.
- **Not shown wrong**: all of those tests pass. It is counted apart, never as caught.
- **Unknown**: no test failed, and a test was not run or the merged change added or edited none. It is never a pass or a zero.

It gives two counts over the wrong versions, each with its rows in `.loki/verify-pr/planted/<owner>__<repo>/pr-<N>.json`: those the
repository's own tests let through, and those the Loki check gave VERIFIED.

It runs in containers on this machine, needs Docker and `gh`, makes no model call, and posts nothing. `planted stop` ends it after the
version then running; a version whose tests ran but that the check had not judged is not kept. Running the first command again takes the
newest merged pull requests and keeps their finished rows; a row the check left blocked, stalled or stale is judged again. The Hub shows
the same job and counts for a run started in the clone it has for that repository.

Planted versions are easier to catch than real mistakes, so the counts are not an accuracy rate. No run time is measured yet. The check
can still be wrong, and a person reads the change before merging.

### Count mistakes on labeled examples

Use `loki verify-pr --history score cases.json` for a local synthetic case file. Run the command without a filename to see the current schema and label definition version. The file must be a regular file of at most 4 MiB.

```json
{
  "schema": "loki.verify-pr-cases/1",
  "source": "public_synthetic",
  "label_definition_version": 1,
  "cases": [
    {"id":"good","risk":"low","expected":"approve","outcome":"unproven","seconds":2},
    {"id":"bad","risk":"high","expected":"hold","outcome":"verified","seconds":3,"cost_usd":0}
  ]
}
```

Use a unique ID and a low, medium or high risk for each case. Only `verified` and `failed` are decisions. The first example is an undecided good fix. It counts under `expected_approvals.not_approved`. The second is a wrong approval. Each error denominator includes only decided cases with the corresponding expected label. Set `expected` to null for unlabeled observations. They contribute to time and cost but never accuracy. Missing cost makes total cost unknown.

This command summarizes supplied labels and measurements by risk. It cannot establish independent accuracy or authorize a merge.

### Assess an independent pilot

Freeze the candidate commit, label definition, risk classes, minimum case counts and maximum tolerated error rates before the evaluation. Obtain approval for the authorized repositories and evaluator. The evaluator independently labels cases before seeing the candidate's decisions and returns aggregate counts by risk. Include undecided good fixes in the count of good fixes that failed to receive approval.

Use `loki verify-pr --history assess FILE REVISION` to check the aggregate report offline. The file uses schema `loki.verify-pr-calibration/1` with `source` of `independent_pilot` or `rehearsal`, a full candidate Git revision in `revision`, a `scorer` reference and `label_definition_version`. Include `limits` and `aggregates` objects keyed by `low`, `medium` and `high`. Under each risk include these three metrics.

| Metric | Numerator | Denominator |
| --- | --- | --- |
| `wrong_approvals` | Incorrect approvals | Decided cases independently labeled hold |
| `wrong_holds` | Incorrect holds | Decided cases independently labeled approve |
| `good_fixes_not_approved` | Incorrect holds plus undecided good fixes | All cases independently labeled approve |

Use `{"minimum_cases":50,"maximum_upper_95":0.1}` as the shape of each predeclared limit and `{"count":0,"of":50}` as the shape of each aggregate. Select the actual limits with the evaluator. The output reports the one-sided 95% Wilson upper bound and whether it meets each limit. Exit 1 indicates unmet limits or insufficient cases. Exit 2 indicates invalid input or a different revision. Keep the approved protocol and reviewer attestation with the aggregate output. Automatic actions require separate approval and remain off when the evidence is missing or a limit fails.

For an independent cohort, use `loki verify-pr --history assess FILE REVISION --evidence-sha256 SHA256` with the exact aggregate SHA-256 obtained separately from the authorized evaluator. Include the approved protocol's `protocol_sha256`, `source: "independent_pilot"`, and both `labeled_incorrect` and `cohort` for each risk. The cohort contains four nonnegative counts: `screened`, `excluded` under the predeclared criteria, `eligibility_unresolved`, and eligible cases that are `unlabeled`. The assessor derives eligible cases and reconciles their labeled and unlabeled counts. It reports decided and undecided cases separately for each expected outcome. Excluded, unresolved, and unlabeled cases do not enter either wrong-decision denominator. Retain the scope, exclusion criteria, attestation and protocol separately. The digest confirms the exact supplied bytes. Evaluator independence, cohort representativeness and release qualification require external evidence. Use aggregate counts and an opaque scorer reference. Keep case-level details and identifying data out of the aggregate.

To check the declared cohort itself, append `--protocol FILE --protocol-sha256 SHA256`. Obtain the predeclared protocol digest independently of the aggregate. Use schema `loki.verify-pr-protocol/1` with the same full `revision`, `label_definition_version`, and per-risk `limits`. Provide `screened_cases` as entries with `case_sha256`, `risk`, and `classification`, where classification is `approve`, `hold`, `unlabeled`, `excluded`, or `eligibility_unresolved`. Include `development_case_sha256s` for the declared development and tuning evaluations, using the same digest convention for every case. Use opaque digests and keep the protocol private. The assessor checks repeated and overlapping digests across all risks and checks the declared class totals and limits against the aggregate. The report excludes case identifiers.

Use `loki.verify-pr-calibration/2` with `loki.verify-pr-protocol/2` to compare human and agent PRs under the same candidate and risk definitions. Both supplied digests are required. The evaluator declares `authorship` as `human`, `agent`, or `unknown` on every screened case before evaluation. Use `unknown` for mixed work or unclear provenance. Keep the existing totals in `aggregates` and supply `authorship_aggregates` keyed by risk and then by the three authorship labels. Each entry includes the three metric counts, `labeled_incorrect`, `cohort` and `undecided_breakdown`, with explicit zero counts for empty groups. Every group must reconcile to the same protocol and the sum of the groups must equal the original totals for that risk.

The report gives each group its own denominators, confidence bounds and undecided counts, including unavailable decisions. `meets_all_limits` still describes the risk totals. Comparisons are descriptive. The study protocol and external evidence establish whether changes, runners, permissions and review criteria were comparable across authorship groups.

With a protocol, each risk aggregate also needs `undecided_breakdown` with separate `approve` and `hold` objects. Each contains counts for `blocked`, `stalled`, `stale`, `unproven`, and `unavailable` (no usable observation). Those counts must exactly account for the labeled undecided cases in their respective classes. The protocol check covers the supplied digests. Independent attestation must establish when the protocol was frozen, the completeness of the populations and whether different digests represent repeated or related cases.

### Compare human and agent pull requests in shadow mode

Use an approved disposable repository and freeze the candidate, protected target, independent check and expected equivalent diffs. Use the same permissions and reporting policy across human and agent authoring paths. Capture the decision and its basis, head and target pins, signed result digest and code-host check for each PR. Read the same proof with the Hub and both SDKs. Compare decision and basis across authors, then compare the exact pins and digest across consumers within each PR. Advance the target and repeat the lookup. Prior proof should become unknown until a current check exists.

Replay the same delivery and record delivery identity, verification dispatch count, token requests and permission scope before and after. A replay should add zero verification dispatches and no access. Record the repository, candidate revision and observed IDs in the approved pilot record. The offline Hub, SDK and App fixtures use stand-ins.

## Make a pull request VERIFIED

Name a test the base commit already has in the issue the pull request fixes (link it with `Fixes #N` in the pull request
description). It has to fail before the change, pass after it, try a value the issue does not write, and enter every branch the
pull request adds or edits:

```text
Check: `npx vitest run tests/unit/errorUtils.test.ts`
```

You can also write the test into the issue in a `loki-test` fence and name it in the `Check:` line. Loki runs it and shows the
result, but it does not give VERIFIED when it tries only values that stand in the issue, and the values in its fence do: whoever
writes the change can read them and write for them alone.

````text
```loki-test path=backend/tests/unit/pagination-integers.test.ts
import { describe, it, expect } from 'vitest';
...
```
Check: `cd backend && npx vitest run tests/unit/pagination-integers.test.ts`
````

Loki writes each fence's body to its path in both the base commit and the pull request before the checks run. The issue's
file wins over a file at the same path in the pull request.

- The path is relative, without spaces, inside the repository and test-side: a test file, or a file under `tests/`,
  `__tests__/`, `testdata/` or `__snapshots__/`. It may not go through a symlink.
- At most 5 fences, 32 KiB each and 48 KiB together (GitHub caps an issue at 65,536 characters).
- A fence that breaks a rule, has no path or is never closed is NOT PROVEN with the reason; nothing is cut or skipped.
- A test that contains ``` lines needs a longer fence (four backticks).
- A fence in an issue that is not trusted is ignored.
- `Check:` lines and fences are also read from comments on that issue by owners, members and collaborators (the newest 16 KB
  of them).
- A line or a fence counts only when a person other than the change's author and every committer wrote it, that person is not
  a bot, and it was there before the change's first commit. Loki reads this from the issue's edit history, so a line added to
  an older issue later does not count. Every line is named in the result with who wrote it, and an ignored one with the
  reason. When the history or the commits cannot be read, the line does not count.
- So a test you paste into the issue after the work started cannot make that pull request VERIFIED. It counts for a change
  that starts after it.

### Preview an open pull request

In the local Hub, paste a GitHub.com pull request URL or `owner/repo#123` in the repository field. On the checks page, preview the request, then recheck the head and base. Copy the resulting command to run verification locally with Git, Docker and an authenticated GitHub CLI. It includes both expected revisions. Refresh the preview if either revision changes. The preview covers open pull requests against the default branch. It never installs a workflow or grants access.

Only the local owner can check setup. A recheck reads the two GitHub revisions, looks for Git, gh and Docker, and asks the local Docker daemon for its version. It does not check the GitHub login or start a container. If setup fails, restore the missing tool or start Docker. Retry once with the original selection. If either revision changes, preview the new pair before copying the command. Running it remains a separate step.

In the Hub's Checks view, open a result to compare revisions. With a configured local proof source, the owner can inspect anonymous example IDs and their base, head and merge results for an issue check. Missing examples remain unchecked. If a revision changes, refresh the result before relying on it.

### Preview a stricter check

Set `preview-policy: true` in the calling workflow's `with` block to see how requiring independent proof would affect the current result. A passing TESTED result can show a proposed hold. A real regression stays failed. The preview leaves required checks, permissions, receipt status and merge rules unchanged. To inspect a saved result locally, add `--preview-policy` to `loki verify-pr reseal --from FILE`.

### Runner capabilities

| Issue check | Runtime | Base setup | Report |
| --- | --- | --- | --- |
| `npx vitest run tests/calc.test.ts` | Node | vitest in package.json and lockfile | JUnit |
| `npx jest tests/calc.test.ts` | Node | jest in package.json and lockfile | JSON |
| `bun test tests/calc.test.ts` | Bun | Bun lockfile and test dependencies on base | JUnit |
| `python -m pytest test_calc.py` | Python | pytest is supplied by default. Declare third-party test dependencies on the base branch | JUnit |

Use one direct runner invocation per issue check. A leading `cd backend &&` is supported.
A runner name in a path, filter or argument cannot qualify another command. For example,
replace `npm test -- jest` with `npx jest tests/calc.test.ts`. Use separate checks for
separate runners. Pipelines and chained commands cannot establish which runner wrote the report.

Trusted Python and JavaScript issue checks can verify the same code-only change with separate default
runtime images and dependency snapshots. Each check needs its own readable base and head report.
If the merge result differs from the head, Loki rechecks both runtime groups on that merge and runs
the affected Node package suites. Changes to test-side files or dependency setup, conflicting base
runtime versions, custom images and shared CI setup or services hold this mixed-runtime path.
Have the repository owner review separate integrated evidence for those cases.

Unsupported commands cannot earn VERIFIED through an issue check. The engine's Maven, Gradle and .NET full-suite checks use a separate verification path.
Use a supported issue check with its dependencies available on base. If the runner failed to produce its report, verify the base lockfile and dependency setup before retrying, including when the command exited successfully.
The local fixture `tests/min/fixtures/verify-pr.ts` supplies synthetic reports for each listed runner.
It covers a correct fix, a wrong fix, a missing base dependency, a missing head report,
an unavailable runner and an installation blocked on base. A blocked installation stops
the check before the tests run. If both runs cannot find the runner, check the named
runner's setup on base before retrying.
These cases check the decision path without qualifying a new runtime or executing a real runner.
To select the next runner, collect approved aggregate counts of checks blocked by unsupported tools.
For the selected runner, exercise those same cases in its real sandbox against a frozen candidate and
record the image, runner and lockfile versions, verdicts, and reports.
A missing third-party dependency does not demonstrate a failing assertion. For a name introduced by the change,
Loki can retry the base check with a stand-in. The check still needs a failing assertion on base and a pass on head. The table covers issue checks for `loki verify-pr`.

The command must run vitest, jest, pytest or bun test, because Loki reads the runner's own report file, never only an exit
code. When a pull request comes out TESTED, the result shows its own test as a fence plus the `Check:` line, ready to paste
(unless the test is over 32 KiB), for the next change. Read it first: from the issue it counts as the test of the person who
puts it there, with exactly those lines, and its values are then values the issue states.

### How the test stays out of the pull request's hands

- The check runs on the pull request with every test-side file it adds or changes set back to the base commit (added ones
  removed): tests, helpers, fixtures, mocks, snapshots and setup files, recognised by folder and file name whatever the
  case, plus any file the `Check:` line names.
  Files behind a symlink that a test folder or the `Check:` line goes through are set back too.
- It runs with the base commit's dependencies, `package.json` files and lockfiles: they decide which program `npx`, `yarn`
  or `pnpm` starts (a `bin` entry or a script can stand in for the test runner).
- If the check then fails but passes with the pull request's own files or dependencies, the result says so and falls to
  the pull request's own tests: TESTED at best. The same happens when the pull request adds or changes a symlink, or when the runner's report shows the check ran tests in a file
  the pull request changed. A check that fails either way is NOT PROVEN.
- A pull request that edits a file that decides how the tests run cannot be VERIFIED: the result lists the files with their
  kind, says that a person must accept them, and falls to the pull request's own tests, TESTED at best. The list is the
  same one `loki start` uses: runner configuration (also `.npmrc`, `.env.test`, compiled Python files, anything under
  `node_modules/` or `__mocks__/`, and keys of `package.json` such as `babel`, `mocha` or an existing script), CI files,
  agent instructions (`AGENTS.md`, `CLAUDE.md` and the like), `conftest.py`, test setup files and helpers, `Makefile`,
  `build.rs`, `setup.py`, snapshots and fixtures. A renamed file counts under its old name. A helper, fixture or snapshot
  the pull request only adds does not count.
- When the pull request edits a test the base commit has, Loki also runs the base commit's copy of it on the pull request. A
  test that passes on the base commit and fails there reads "intended change: needs an acceptance line or a person", and the
  result is TESTED at best. It is never called a failed check.
- When the branch is behind its base, the check takes the base commit's version of the files above that only the base branch
  changed, and the result says so.

### The merge with the target

What lands is the pull request merged with its target, so a label never holds for the pull request alone:

- A pull request that is already merged is judged against the commit it was merged onto (the first parent of its merge or
  squash commit), because today's target already holds the change. The result names that commit. When it cannot be shown, as
  after a rebase merge of several commits, today's target is used and the result says so.
- Loki merges the head commit with the tip of the target branch as it is now. When the target gained something, the same
  checks and package suites run on that merge too. For the issue check or the PR's own proof, Loki follows the
  individual tests that ran on the base through the PR and the merged code. A fix must turn the failing tests
  green and keep the passing ones. Loki compares full names and file or class identifiers within each command,
  including the branch coverage rerun for an issue check. A passing sibling cannot replace a missing test.
  Existing skips alone do not become required passes. Give each test a distinct name to avoid ambiguous duplicates.
  For supported Jest and Vitest package scripts, Loki also runs the target's suite with its own dependencies.
  One baseline run can serve both comparisons when the command, image and dependencies match. A brand new
  package suite has no earlier run to compare.
- A pull request that does not merge into its target is NOT PROVEN, with the conflicting files named, and nothing runs.
- The result names both commits. When the head or the target moved while the checks ran, the label is withdrawn and the result
  says which one moved. A later commit or a moved target voids a result too: run it again.
- A single PR check does not cover the combined revision. Use the separate queue job below.

### Callers of a changed workflow or action

When a pull request changes a reusable workflow or an action, Loki looks for its callers in the repositories connected with `loki knowledge add`. A caller
that the change would break holds the result at NOT PROVEN. A caller on a pinned version, or on another tag or branch, does not follow the merge, so it is
only noted. The published result gives counts and names no other repository; run the check on your own machine to see which ones. With no connected
repository, callers are not checked, and the result says so when the change removes or requires something.

### A finding Loki's own review left open

When Loki opened or worked on the pull request, its newest receipt comment there is read (one written by the pull request's
author or by an owner, member or collaborator). A reviewer finding that receipt leaves open keeps VERIFIED and TESTED off the
pull request: the result is NOT PROVEN with the finding as the first reason. No model reads the change in this command, so it
does not close a finding, also not after a later commit. `loki start` on the pull request reads it again and closes it when it
is fixed, or disproved by a check Loki ran. When the comments cannot be read the result is NOT PROVEN and says so.

A check proves the change only with a test that fails on the base commit and passes on the pull request, read from the
runner's report. A run on the base commit that crashed before any test is not a failure of a test.

Loki says why each test failed on the base commit: assertion, missing name, crash or timeout. A test that calls something the
pull request adds fails there only because the name is missing. So Loki runs it once more on the base commit with a stand-in
for each added name (TypeScript, JavaScript and Python): it exists, can be called, and returns a value equal to nothing. The
test counts when it then fails on an assertion. A test that passes with the stand-in only shows that a name is new.

A dependency Loki does not read (named only in `setup.py` or under `[tool.poetry.dependencies]`) is missing on both commits, so a
pull request that adds a module of that name can turn such a check green: read what it adds.

A pull request that bumps dependencies gets a scan half too: Loki reads the dependency files of both commits (nothing of the pull request is run) and says which known holes go, stay and come. The label stays where the label rule puts it. See [known-holes.md](known-holes.md).

Limits: a test helper outside any test-named folder or file counts as source, and the code under test runs in the same
process as the test, so a VERIFIED result does not replace reading the diff of an author you do not trust. One person with two
accounts counts as two people.

## What runs where

- The pull request's code runs only inside containers with no network, no token or secret, as user nobody, with the source
  copied fresh into each run, so no run can change what a later run sees. Only the install container below has a network.
- The image comes from the repository: the pull request's test files decide between Node, Python and Go, and then the
  version the repository accepts does: `.nvmrc`, `.node-version` or `engines.node` (Node 20, 22, 24 or 26; 22 when it fits),
  `.python-version` or `requires-python` (Python 3.10 to 3.14; 3.12 when it fits), Go 1.23. Each image is the official
  Debian one (about 400 MB to download), with git and a compiler, pinned by digest and pulled once. `LOKI_VPR_IMAGE` replaces the choice (that image must already be present; Loki
  never pulls it).
- Dependencies are installed once per commit, in their own container that has network but no token and none of the
  repository's source, only its manifests, lockfiles, patch files and the package archives a lockfile names: `npm ci`, `pnpm install`, `yarn install` or
  `bun install` from the lockfile; `pip` for Python (the base commit's packages may be built from source when there is no
  wheel; packages the pull request adds or changes must have a wheel and come from the package index, because building
  one runs its code; the project itself is never installed); `go mod download`. When the whole set of Python packages cannot be
  installed, each is tried alone and the result names the missing ones. A missing lockfile and Yarn 2 or later come out
  blocked. Packages from a private npm or pip registry are not supported either, because the install gets no token: the
  result is blocked, and says so when the registry answered 401, 403 or 404 or when `.npmrc` takes a value from a
  variable.
- Install scripts run only for packages the base commit already lets run them: the ones npm and Yarn 1 run, the ones pnpm's
  settings allow (`allowBuilds`, `onlyBuiltDependencies`), and bun's `trustedDependencies`. They download or compile the files
  of native modules such as bcrypt. They run in the install container of the base commit: it has a network, no token and no source. For
  the pull request's own dependencies no script runs: Loki copies the built files of the packages that both lockfiles describe
  in the same words.
- The pull request cannot change how that install works: its `.npmrc`, `.yarnrc` and `bunfig.toml` are not used there (the base
  commit's are), and a new pnpm setting, a package manager named by an address or a new package from git comes out blocked,
  with the reason.
  Browsers are not downloaded. Tests that need a browser, a database or a system library that is not in the image fail on
  both commits, and Loki says it cannot tell.
- For Python, the requirements come from the folder of the changed tests, and requirements files for tests in the folders above it are
  installed too. When a package of a requirements file cannot be installed, the others still are and the missing one is named. A conda
  `environment.yml` is not read: its names are conda's, and the same name on PyPI can be another package.
- The project's own generate and install scripts are not run during the install. A client that such a script writes into `node_modules` (Prisma's,
  for example) is missing, and Loki says that it cannot tell.
- A test script may call pnpm, yarn or bun: the one that installed the dependencies is there, without a network. A Python
  project's `src` folder is on the import path, as an editable install would put it.
- Every later run mounts those dependencies read-only.

Limits per container, each with one override: memory 2g, or 4g for an install (`LOKI_VPR_MEMORY`), 2 CPUs (`LOKI_VPR_CPUS`), a 1g work folder
(`LOKI_VPR_DISK`), 900 seconds per run (`LOKI_VPR_TIMEOUT`). For a repository whose files need more than half of that folder, the folder and
the memory grow by what the files need, unless you set them. They were sized on a 6304-test vitest suite, which peaked at
370 MB of memory and 50 processes and took about 60 seconds on one CPU.

## What the Loki verify check sends, and where

- It runs on your GitHub runners. Your code is fetched there and stays there.
- It downloads loki-mode from the npm registry, Bun from GitHub or the npm registry, a container image from Docker Hub, and
  your own dependencies from the package registries your project uses. Packages your repository already lets run install
  scripts may download their own files.
- The pull request's code runs in containers with no network and no token.
- It writes one check on the pull request, through GitHub.
- It calls no model. It sends nothing to Loki's makers.
- If you run the Loki Hub, it reads the checks from GitHub with the login of the machine it runs on, and stores none of them.

The check's text can hold the first error of a run and a test the pull request adds. GitHub also keeps the result with the
workflow run (the short file stores it as an artifact for 7 days). The readable result page and that same result are also in the
run's `loki-proof` artifact for 30 days, and the check links the run. Anyone who can read the repository's workflow runs can
open them.

## The pull request's own tests (TESTED)

When no independent check holds, Loki uses the test files the pull request adds or changes:

1. The head versions of those test files are laid over the base commit and run there: at least one test must fail.
   A failure counts only when it is a single test's own failure that passes on the pull request. A file that could not
   load, or a failure that only says a function, export or module the pull request adds is missing, does not count:
   that shows the tests pass with the new code, not that they would catch it being wrong. The result says so.
2. On the pull request the same tests must pass, with a runner report that shows a passing test.
3. The suites of the packages the pull request touches must pass on the pull request. A suite that fails there still
   passes this rule when every failing test (by name) already fails on the base commit; the result names them. The
   same rule applies to VERIFIED. When the suite says nothing on either commit (it runs out of time on both, or ends on both
   with the same error code and no test report), the result stays TESTED and its title says the full suite could not be judged:
   other tests were not checked. The same holds when no test of the suite passes on either commit. VERIFIED is refused then.
   A suite that passes and leaves no test report (its test script is not one vitest or jest call, such as mocha,
   `node --test` or a compound script) is treated the same way.
   Loki compares previously passing cases even when both commands exit successfully. It counts duplicate
   passes separately and checks that duplicate failures did not increase. The same title in a different file
   counts separately when the runner identifies the file. A successful Jest or Vitest command must also
   report passing tests. An unreadable baseline, inconsistent counts or a newly skipped pass leave the
   result NOT PROVEN. A missing result alone does not establish a regression.
   When the target alone added or renamed a test, the older PR branch can lack it. The merge must pass
   the target's tests and retain every unaffected pass from the PR. An existing failure on both branches
   does not waive this check. A script without a report adapter gives only an exit status: red is judged as above, and green
   names no test, so it counts as not checked.
4. Changed test runner configuration, deleted test files, and changed files that the runner loads before any test starts do
   not stop TESTED, because the same author wrote the tests anyway. The result names them, so a reader can look there
   first. When an old case disappears from a test file the PR edits or deletes, Loki names the missing
   case and limits the result to TESTED if the PR's own proof holds. This exception does not cover a new
   skip or a missing duplicate. Changed runner configuration is laid over the base commit with the tests.

The pull request's own files are the ones GitHub lists for it (against the merge base), so a commit on the base branch that
the pull request does not have is never taken for its change. A tree with a symlink pointing outside it is blocked.

## The "Loki verify" check on GitHub

Here is the whole file. You need no install, no terminal and no login to use it:

```yaml
# Loki verify: runs this pull request's checks in a container and posts the "Loki verify" check.
# Written by `loki verify-pr init`. How it works: https://github.com/asklokesh/loki-mode/blob/main/docs/verify-pr.md
name: Loki verify
on:
  pull_request:
    types: [opened, synchronize, reopened, edited] # edited: the branch it targets may have changed
  merge_group: # a merge queue waits for the required check on its own commit; the queue job answers it
jobs:
  loki:
    if: github.event_name == 'pull_request'
    permissions: { contents: read, pull-requests: read, issues: read, checks: write }
    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v13.127.0
  queue:
    name: ${{ github.event_name == 'merge_group' && 'Loki verify' || 'Queue only' }}
    if: github.event_name == 'merge_group'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions: { contents: read, pull-requests: read, issues: read }
    steps:
      - name: Install Loki Mode
        run: |
          cd "$RUNNER_TEMP"
          npm install --prefix "$RUNNER_TEMP/loki" --no-audit --no-fund loki-mode@13.127.0 bun@1.3.13
          echo "$RUNNER_TEMP/loki/node_modules/.bin" >> "$GITHUB_PATH"
      - name: Check the combined revision
        env:
          GH_TOKEN: ${{ github.token }}
          LOKI_CONTROL: '0'
          LOKI_TELEMETRY_DISABLED: 'true'
          LOKI_VPR_IMAGE: ${{ vars.LOKI_VPR_IMAGE }}
        run: |
          cd "$RUNNER_TEMP"
          export GH_HOST="${GITHUB_SERVER_URL#https://}"
          loki verify-pr merge-group
```

1. Add it as `.github/workflows/loki-verify.yml` on the default branch.
2. Close and reopen a pull request that is already open and has no merge conflict. New pull requests get the check by themselves.
3. Read the check named "Loki verify" on the pull request.

If your organization allows only its own actions and reusable workflows, use the longer file that calls none: `loki verify-pr init --runs-on ubuntu-latest` writes it (see below).

To get the file from the command line instead, in the repository:

```bash
loki verify-pr init
```

writes the same file into the current repository and commits nothing. Commit and push it. To get a link instead:

```bash
loki verify-pr init --link owner/repo    # without owner/repo: the repository this folder's origin names
```

prints a link to GitHub's new-file page with the file filled in, on the repository's default branch or on `--branch NAME`.
Open it, read the file, and choose "Create a new branch and start a pull request". The command itself changes nothing; its
only network call asks `gh` for the default branch. GitHub documents no way to fill in a new file's contents from a link,
so this may stop working. If the page opens empty, or the file is too long for a link (then the command prints the file),
copy and paste it instead.

Every pull request then gets a check named "Loki verify": success for VERIFIED on a pull request to the default branch; neutral for VERIFIED on one to any
other branch, for TESTED, no proof, blocked and NOT PROVEN; failure only when a test that passed on the base commit fails on the pull request, or it removes the package's test script. Package suites run only after the pull request's own tests or the issue's check hold. Its text says what ran, base
against head, why, and what to add to the issue to make the pull request provable. A VERIFIED or TESTED result also says what it does not show: only the listed tests ran, in a container with no network, so it does not show that the change is complete or safe to deploy. The exit code does not depend on the colour.

Programs can read the kind of a result from the check run's `external_id`: `loki-verify/1 ` and one of `VERIFIED`, `TESTED`,
`FAILED` (a test that passed before fails here, or the test script was removed), `NOT_PROVEN`, `NO_PROOF`, `BLOCKED`, `QUEUE`
(an older queue response) or `OTHER_COMMIT`. The kind is not the colour: where VERIFIED is required, the check can be red
for other kinds too, so read the colour from the check run's `conclusion`.

The file has to reach the default branch: GitHub runs the check only on pull requests that have it. `init` warns when the
clone already knows (from `origin/HEAD`, without a network call) that the default branch does not have the file.

The caller in the file above uses the reusable workflow.

If your organization allows only its own actions and reusable workflows, the caller cannot run until an admin approves
the entries it uses. For that case:

```bash
loki verify-pr init --runs-on ubuntu-latest
```

writes one longer file that calls no action and no reusable workflow: the same two jobs and the merge queue job, with the labels you give.

Both files run on `pull_request` and `merge_group`, never `pull_request_target` (only the signed form below does), and also when a pull request is edited, because that is how its
target branch changes. A check belongs to a commit, not to a target branch, so a result against another branch than the
default one is never a success: the pull request could be pointed at the default branch afterwards. A file written by an
older version has no `types:` line: run `loki verify-pr init --force` to get it. The replacement keeps `require-verified: true`,
`preview-policy: true` in reusable workflow callers, and runner labels in a file that calls no action. If you changed anything else, add the `types:`
line and the new version tag by hand instead.

Both files have three jobs. Two keep the pull request's code away from any write token: `verify` (read-only token) runs `loki verify-pr` and uploads the result; `report` (only `checks: write`) checks out
nothing, reads the result as data with `loki verify-pr reseal --from`, and posts the check on the head commit. The third, `queue`, verifies the combined revision with read-only permissions (below). A pull
request from a fork gets a read-only token, so its check cannot be posted; the job summary still shows the result. To make
merging wait for VERIFIED, do both: pass `with: { require-verified: true }` (in a server file, set `REQUIRE_VERIFIED: 'true'`)
and make "Loki verify" a required check. The setting turns every neutral result into a failure. Without it a required "Loki
verify" blocks only failures, because GitHub lets a neutral check satisfy a required one. With both set, pull requests to a
branch other than the default one never pass, and neither do pull requests from forks, whose check cannot be posted.

**Merge queues.** Newly generated workflows verify the combined queue commit. Each member needs independent proof against the combined tree. Issue checks must predate the earliest first commit in the group and must come from someone outside the group's authors and committers. The check fails if the queue moves, a member changes or Loki cannot identify all members through a two-parent merge chain back to the default branch. Squashed groups and queues for other branches are unsupported. The queue job uses read permissions. It does not change rules, grant approvals or merge.

For generated workflows, the top-level job is named `Loki verify` on `merge_group` and `Queue only` on pull requests. The pull request report posts a separate check named `Loki verify`. Enable `require-verified` for the PR path when neutral results must block a merge. Reusable job names can include a caller prefix, so confirm the exact context on both events in the repository's rules.

Older workflow tags can still post a neutral queue response. For a legacy caller that sends both events to the reusable workflow, update its tag and CLI pin together. The updated queue job uses the same read-only permissions as the verification job and fails if its CLI lacks `verify-pr merge-group`. Its Actions job result answers the group. It does not post a separate check run. Confirm the required check name on the combined revision before enforcing it. Review the generated diff before replacing a caller with `loki verify-pr init --force`. Try it on an isolated branch policy first. A live protected queue still needs qualification.

**A required check must be paired with a review rule on workflow files.** GitHub runs a `pull_request` workflow from the pull
request's own version of the file, so someone who can push a branch to the repository can edit `loki-verify.yml`, or add a
workflow, and post a green "Loki verify" without running anything. So a required "Loki verify" proves nothing on its own:
require a code owner's review for `.github/workflows/**`, or use a required workflow set by the organization. This stays true
with a signed statement (below): a check is a mark anyone with a write token can post, and only the statement can be checked.

## A signed statement of the result

**Built and tested with a stand-in GitHub and a stand-in Sigstore. No pull request on GitHub has been signed with it yet.**
Try it on one repository first.

```bash
loki verify-pr init --attest
```

writes the same check in a form the pull request cannot touch, plus a job that signs each result:

- The file runs on `pull_request_target`, so GitHub takes it from the default branch and not from the pull request. It does
  nothing until it is merged there.
- The `loki` job is the check described above. It never checks the pull request's code out into the job: it fetches the
  commits as data with a read-only token and runs the code only in the containers with no network and no token.
- The `sign` job runs after it. It holds `id-token: write`, the job's own identity, and nothing else. It checks out nothing,
  runs no pull request code and reads the result as data. It signs only when the result is for this pull request and this
  commit, and a check that could not run is not signed because it has no label.
- Pull requests from forks work too: the job belongs to your repository, not to the fork. GitHub does not hold these runs for
  approval the way it can hold a `pull_request` run by a new contributor, so anyone who can open a pull request uses your
  Actions minutes.

The statement is a file, `loki-statement.sigstore.json`, in the run's `loki-statement` artifact: an in-toto statement with
SLSA provenance inside, in a Sigstore bundle. No key is kept anywhere. Anyone can check it, on a machine that has never seen
the repository:

```bash
gh run download RUN_ID --repo owner/repo --name loki-statement
loki verify loki-statement.sigstore.json --repo owner/repo --branch main --commit COMMIT_SHA
```

You say what you are about to trust: the repository, its default branch and the commit. The statement cannot vouch for those
itself. `loki verify` accepts it only when it was signed by `.github/workflows/loki-verify.yml` on that branch of that
repository, on `pull_request_target`, on a GitHub-hosted runner, and is about that commit. A copy of the workflow on another
branch, in a pull request or in another repository signs under another name and is refused.

| Exit | Meaning |
| --- | --- |
| 0 | The statement holds, and its label is VERIFIED against the default branch. |
| 1 | It does not hold (`NOT ATTESTED`): changed, signed by something else, or about another commit. |
| 2 | It was not checked: something is missing, or Sigstore's public keys could not be read. |
| 4 | It holds, and the label is TESTED, NOT PROVEN or limited to another branch. |

What it does not show: that the change is right beyond what the label says, or that the default branch's own workflow file is
the one Loki wrote. Someone who can merge to the default branch can change that file; the statement names the commit it had.

**Logs and private repositories.** For a public repository Sigstore's public service signs, and records the signature, the
repository's name and the workflow's commit in a public log for good. A private or internal repository is never sent there:
the `sign` job stops and says so. To sign there, run your own Sigstore and put its signing config (the standard JSON) in the
repository variable `LOKI_SIGSTORE_CONFIG`. It may name a log of your own, or no log and only a time stamp authority. The
statement says which: `log` is `public`, `private` or `none`. Whoever checks it passes your Sigstore's keys with
`--trusted-root FILE`, which also works offline.

The format, every field and the checking steps are in [the statement specification](STATEMENT-SPEC.md), with a set of good and
forged statements for other tools.

## Private repositories

They work like public ones when there is a token that can read the repository's contents. In the workflow that is the job's
own token, through the `contents: read` the file already grants. On your machine it is `GH_TOKEN`, else `GITHUB_TOKEN`,
else the login `gh` has for that server.

Of the git calls, only the fetch of the pull request's commits gets the token (the `gh` calls use it as `gh` does). Git
receives it through its environment, for that server's address only and with redirects off, so it is not on a command
line, in the fetched repository's configuration, in a container or in the result. A fetch the server refuses is blocked,
and the result says which permission is missing. With no token a public repository works as before.

Private packages are a separate matter and are not supported: see the install rules above.

## GitHub Enterprise Server

**Built, not yet run on a real GitHub Enterprise Server.** Try it on one repository first.

`GH_HOST`, the `gh` command line's own variable, names the server (a host name, with a port if it needs one); unset means
github.com. `owner/repo#N` then means that server, and `https://HOST/owner/repo/pull/N` is accepted for github.com and for
exactly that host. The token for it is `GH_ENTERPRISE_TOKEN`, else `GITHUB_ENTERPRISE_TOKEN`, else the login `gh` has
for it; `GH_TOKEN` is for github.com (and `*.ghe.com`), as in `gh`, and is never sent to your server. `loki start <PR url>`
and `loki verify <PR url>` know github.com URLs only, so use `loki verify-pr` for such a server. To run an issue of it, see
[server-hosted-github.md](server-hosted-github.md).

```bash
GH_HOST=ghe.example.com loki verify-pr owner/repo#123
loki verify-pr init --host ghe.example.com --runs-on self-hosted,linux
```

A server cannot call the reusable workflow on github.com, so `init --host` writes the whole workflow into
`.github/workflows/loki-verify.yml`: the same two jobs and the merge queue job, with no third-party action. `--runs-on` takes the labels of your
runner (default `self-hosted`). The queue check requires the server URL to match the host used to generate the file. A missing or mismatched server, unsupported queue event or unavailable group proof fails the job. The result goes from the job that runs the checks to the job that posts them as a job
output; one too large for that (about 90 KB) is not posted, and the first job's summary has it. `init --link --host`
usually prints the file to paste, because it is too long for a link.

The runner needs:

- Linux, with Docker that its user can call, and a temporary folder the Docker daemon can mount (a runner that is itself
  a container usually cannot offer that).
- Node 20 or later with npm, `gh`, `git` (2.31 or later for private repositories), `bash` and `tar`.
- Network to the npm registry (Loki Mode and Bun are installed from it, at exact versions) and to the registry of the
  container images, or the repository or organization variable `LOKI_VPR_IMAGE` naming an image already on the runner.
  Dependencies of the pull request come from their public registries.

The pull request's code runs only in containers, but a pull request can also change workflow files, and those run on your
runner. Keep approval on for runs from forks, and prefer a runner that is thrown away after each job.

## Label definition version 2, beside the result

`loki verify-pr owner/repo#123 --label-version 2` also asks whether a test the base commit already has, and the pull request
leaves alone, fails there and passes on the pull request. Loki runs the base tests that read the changed code (at most 20
files) with the base commit's test files and dependencies, three times on each side; a test counts when it fails each time on
the same assertion and passes each time here, the package suites pass, and so does the merge with the target. The reading is in
`label_v2` of the result file and on the last lines. It is a report: the verdict, the exit code and the "Loki verify" check stay
those of version 1 until version 2 has passed its own measurement (`docs/PROOF-PASSPORT.md`).

The steps the base commit's CI file lists before its tests run in the sandbox first, without network or secrets
(`scripts/verify-pr-sandbox.sh --git`, `--setup-step`, `--env`; `OUT/setup.txt`). Service containers are started beside the box, on a network with no way out. When a step
writes a file the tests load, nothing from those runs counts: every check runs again without the steps, and the result says so. With
`--label-version 2`, a base test must also hold with the test files in another order.

## Commands

| Command | What it does |
| --- | --- |
| `loki verify-pr <pr>` | Run the checks and print the result (`--json`, `--out DIR`). |
| `loki verify-pr --history [N] [owner/repo]` | [Replay the last merged pull requests](#before-you-rely-on-it-replay-your-own-history), in the background. |
| `loki verify-pr --history status` | How far the replay is, and its summary so far. |
| `loki verify-pr --history planted [N] [owner/repo]` | [Run the check on copies of merged changes made wrong on purpose](#plant-wrong-versions-of-your-own-merged-changes), in the background. `planted status` shows the counts; `planted stop` asks the run to stop. |
| `loki verify-pr init --link [owner/repo] [--branch NAME]` | Print a link to GitHub's new-file page with the workflow filled in. |
| `loki verify-pr init [--force] [--host HOST] [--runs-on LABELS] [--attest]` | Write `.github/workflows/loki-verify.yml`: the short caller, or with `--runs-on` or `--host` the longer file that calls no action. |
| `loki verify-pr explain <pr>` | Print the result as at most 60 lines. |
| `loki verify-pr reseal <pr>` | Run again and write `loki-receipt-status.json` (the `loki/receipt` commit status). |
| `loki verify-pr reseal --from FILE [--post] [--head SHA] [--require-verified] [--preview-policy]` | Turn a saved result into the check without running anything; `--post` posts it. |
| `loki verify-pr respond <pr>` | Same as `loki address`: answer review comments on a pull request. On one Loki opened it fixes the branch; on any other it proposes each fix as its own pull request into that branch. |

### Send a queue exception to a reviewer

For `loki verify-pr merge-group`, set `LOKI_MERGE_QUEUE_ROUTES` to a JSON map keyed by pull request number. For example, `{"7":{"run":"queue-case","change":"cancel","seq":1,"owner":"alice","review_required":true}}` names a parent run, change, next sequence, reviewer and separately observed rule. The Hub owner must import the emitted `merge_queue.observed` event through `/v1/ingest` with the parent source and the event's own run ID. The separate stream leaves the original receipt intact. Update it when the host changes. Review advice cannot merge a change or replace host approval.
