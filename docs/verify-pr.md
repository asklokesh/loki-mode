# Verify any pull request

`loki verify-pr` runs a pull request's checks on its base commit and on its head, each in a fresh container, and tells you
what that proves. It makes no model call. The only requirement is Docker.

```bash
loki verify-pr owner/repo#123            # or https://github.com/owner/repo/pull/123
loki verify-pr init                      # add the "Loki verify" check to every pull request of this repository
```

## What the result means

| Result | Exit | What happened |
| --- | --- | --- |
| VERIFIED | 0 | A `Check:` line in the issue the pull request fixes, written by an owner, member or collaborator of the repository, failed on the base commit and passed on the pull request, with a test the pull request did not write or change. The suites of the packages it touches pass, or fail only in tests that already fail on the base commit (the result names those tests and the files that could not load). |
| TESTED | 5 | There is no such independent proof, and the pull request's own tests fail on the base commit and pass on the pull request. The same author wrote the change and the tests, so this is not independent proof. |
| NOT PROVEN | 4 | The checks ran and did not hold: for example the tests also pass on the base commit, fail on the pull request, or fail on the base commit only because a function or file the pull request adds is missing there. |
| NOT PROVEN, no proof | 3 | There was nothing to run: no trusted `Check:` line and no test file the pull request adds or changes. |
| NOT PROVEN, blocked | 2 | Loki could not run the checks (no Docker, an image it could not pull, dependencies it could not install). This says nothing about the code. |

The result is written to `.loki/verify-pr/verify-pr-result.json` (or `--out DIR`); `--json` prints it.

## Make a pull request VERIFIED

Give the test in the issue the pull request fixes (link it with `Fixes #N` in the pull request description). Either name
a test the base commit already has:

```text
Check: `npx vitest run tests/unit/errorUtils.test.ts`
```

or write the test into the issue in a `loki-test` fence and name it in the `Check:` line:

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

The command must run vitest, jest, pytest or bun test, because Loki reads the runner's own report file, never only an exit
code. When a pull request comes out TESTED, the result shows its own test as a fence plus the `Check:` line, ready to paste
(unless the test is over 32 KiB). Read it first: from the issue it counts as the owner's test, with exactly those lines.

### How the test stays out of the pull request's hands

- The check runs on the pull request with every test-side file it adds or changes set back to the base commit (added ones
  removed): tests, helpers, fixtures, mocks, snapshots and setup files, recognised by folder and file name whatever the
  case, plus any file the `Check:` line names.
- It runs with the base commit's dependencies, because a changed lockfile can name another test runner.
- If the check then fails but passes with the pull request's own files or dependencies, the result says so and falls to
  the pull request's own tests: TESTED at best. The same happens when the pull request adds or changes a symlink, the
  package's test script or an existing `imports` entry, or when the runner's report shows the check ran tests in a file
  the pull request changed. A check that fails either way is NOT PROVEN.
- A pull request that changes test runner configuration is NOT PROVEN. That includes `.npmrc`, `.env.test`, compiled
  Python files and anything under `node_modules/` or `__mocks__/`.

Limits: a test helper outside any test-named folder or file counts as source, and the code under test runs in the same
process as the test, so a VERIFIED result does not replace reading the diff of an author you do not trust. When one
account opened both the issue and the pull request, the result says so.

## What runs where

- The pull request's code runs only inside containers: no network, no token or secret, as user nobody, with the source
  copied fresh into each run, so no run can change what a later run sees.
- The image comes from the repository: `package.json` picks `node:22-bookworm-slim`, `pyproject.toml`, `setup.py` or
  `requirements*.txt` pick `python:3.12-slim-bookworm`, `go.mod` picks `golang:1.23-bookworm`, each pinned by digest and
  pulled once. `LOKI_VPR_IMAGE` replaces the choice (that image must already be present; Loki never pulls it).
- Dependencies are installed once per commit, in their own container that has network but no token, with install scripts
  off: `npm ci`, `pnpm install` or `yarn install` from the lockfile with `--ignore-scripts`, pip with wheels only (the
  project itself is never installed), or `go mod download`. A missing lockfile, Yarn 2 or later and bun lockfiles are not
  supported and come out blocked. Packages that need their install scripts (native modules such as bcrypt) are then
  missing; tests that load them fail on both commits, and Loki reports them as already failing.
- Every later run mounts those dependencies read-only.

Limits per container, each with one override: memory 2g (`LOKI_VPR_MEMORY`), 2 CPUs (`LOKI_VPR_CPUS`), a 1g work folder
(`LOKI_VPR_DISK`), 900 seconds per run (`LOKI_VPR_TIMEOUT`). They were sized on a 6304-test vitest suite, which peaked at
370 MB of memory and 50 processes and took about 60 seconds on one CPU.

## The pull request's own tests (TESTED)

When no independent check holds, Loki uses the test files the pull request adds or changes:

1. The head versions of those test files are laid over the base commit and run there: at least one test must fail.
   A failure counts only when it is a single test's own failure that passes on the pull request. A file that could not
   load, or a failure that only says a function, export or module the pull request adds is missing, does not count:
   that shows the new code exists, not that it is right.
2. On the pull request the same tests must pass, with a runner report that shows a passing test.
3. The suites of the packages the pull request touches must pass on the pull request. A suite that fails there still
   passes this rule when every failing test (by name) already fails on the base commit; the result names them. The
   same rule applies to VERIFIED.
4. A pull request that changes test runner configuration, or that deletes test files, is NOT PROVEN.

The pull request's own files are the ones GitHub lists for it (against the merge base), so a commit on the base branch that
the pull request does not have is never taken for its change. A tree with a symlink pointing outside it is blocked.

## The "Loki verify" check on GitHub

```bash
loki verify-pr init
```

writes `.github/workflows/loki-verify.yml` (about ten lines, pinned to your Loki version) and commits nothing. Commit and
push it. Every pull request then gets a check named "Loki verify": success for VERIFIED; neutral for TESTED, no proof and
blocked; failure when the checks ran and did not hold. Its text says what ran, base against head, why, and what to add to
the issue to make the pull request provable.

The file has to reach the default branch: GitHub runs the check only on pull requests that have it. `init` warns when the
clone already knows (from `origin/HEAD`, without a network call) that the default branch does not have the file.

The caller uses the reusable workflow:

```yaml
uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v11.247.1
```

It runs on `pull_request` only, never `pull_request_target`. Two jobs keep the pull request's code away from any write
token: `verify` (read-only token) runs `loki verify-pr` and uploads the result; `report` (only `checks: write`) checks out
nothing, reads the result as data with `loki verify-pr reseal --from`, and posts the check on the head commit. A pull
request from a fork gets a read-only token, so its check cannot be posted; the job summary still shows the result. To make
merging wait for VERIFIED, pass `with: { require-verified: true }` and make the check required.

Private repositories are not supported yet: the pull request's commits are fetched without a token.

## Commands

| Command | What it does |
| --- | --- |
| `loki verify-pr <pr>` | Run the checks and print the result (`--json`, `--out DIR`). |
| `loki verify-pr init [--force]` | Write `.github/workflows/loki-verify.yml`. |
| `loki verify-pr explain <pr>` | Print the result as at most 60 lines. |
| `loki verify-pr reseal <pr>` | Run again and write `loki-receipt-status.json` (the `loki/receipt` commit status). |
| `loki verify-pr reseal --from FILE [--post] [--head SHA] [--require-verified]` | Turn a saved result into the check without running anything; `--post` posts it. |
| `loki verify-pr respond <pr>` | Same as `loki address`: answer review comments on a pull request Loki opened. |
