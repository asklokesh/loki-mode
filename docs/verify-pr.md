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
| VERIFIED | 0 | A `Check:` line in the issue the pull request fixes failed on the base commit and passed on the pull request, and the suites of the packages it touches pass. The issue was written by an owner, member or collaborator of the repository, so the test and the change come from different hands. |
| TESTED | 5 | There is no such `Check:` line, and the pull request's own tests fail on the base commit and pass on the pull request. The same author wrote the change and the tests, so this is not independent proof. |
| NOT PROVEN | 4 | The checks ran and did not hold: for example the tests also pass on the base commit, fail on the pull request, or fail on the base commit only because a function or file the pull request adds is missing there. |
| NOT PROVEN, no proof | 3 | There was nothing to run: no trusted `Check:` line and no test file the pull request adds or changes. |
| NOT PROVEN, blocked | 2 | Loki could not run the checks (no Docker, an image it could not pull, dependencies it could not install). This says nothing about the code. |

The result is written to `.loki/verify-pr/verify-pr-result.json` (or `--out DIR`); `--json` prints it.

## Make a pull request VERIFIED

Add a line to the issue the pull request fixes (link it with `Fixes #N` in the pull request description):

```text
Check: `npx vitest run tests/unit/errorUtils.test.ts`
```

The command must run vitest, jest, pytest or bun test, because Loki reads the runner's own report file, never only an exit
code. Loki prints a suggested line when a pull request comes out TESTED.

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

When no trusted `Check:` line exists, Loki uses the test files the pull request adds or changes:

1. The head versions of those test files are laid over the base commit and run there: at least one test must fail.
   A failure counts only when it is a single test's own failure that passes on the pull request. A file that could not
   load, or a failure that only says a function, export or module the pull request adds is missing, does not count:
   that shows the new code exists, not that it is right.
2. On the pull request the same tests must pass, with a runner report that shows a passing test.
3. The suites of the packages the pull request touches must pass on the pull request. A suite that fails there still
   passes this rule when every failing test (by name) already fails on the base commit; the result names them.
4. A pull request that changes test runner configuration, or that deletes test files, is NOT PROVEN.

The pull request's own files are the ones GitHub lists for it (against the merge base), so a commit on the base branch that
the pull request does not have is never taken for its change. A tree with a symlink pointing outside it is blocked.

## The "Loki verify" check on GitHub

```bash
loki verify-pr init
```

writes `.github/workflows/loki-verify.yml` (about ten lines, pinned to your Loki version) and commits nothing. Commit and
push it. Every pull request then gets a check named "Loki verify": success for VERIFIED; neutral for TESTED, no proof and
blocked; failure when the checks ran and did not hold. Its text says what ran, base against head, why, and the `Check:`
line that would make the pull request provable.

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
