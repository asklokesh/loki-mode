# Verify any pull request

`loki verify-pr` runs a pull request's checks on its base commit and on its head, each in a fresh container, and tells you
what that proves. It makes no model call. It needs Docker, git, and `gh` signed in.

```bash
loki verify-pr owner/repo#123            # or https://github.com/owner/repo/pull/123
loki verify-pr init --link owner/repo    # a link that opens GitHub's new-file page with the "Loki verify" check filled in
loki verify-pr init                      # or write that file into this repository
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
  supported and come out blocked. Packages from a private npm or pip registry are not supported either, because the
  install gets no token: the result is blocked, and says so when the registry answered 401, 403 or 404 or when `.npmrc`
  takes a value from a variable. Packages that need their install scripts (native modules such as bcrypt) are then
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
loki verify-pr init --link owner/repo    # without owner/repo: the repository this folder's origin names
```

prints a link to GitHub's new-file page with `.github/workflows/loki-verify.yml` filled in (about ten lines, pinned to your
Loki version), on the repository's default branch or on `--branch NAME`. Open it, read the file, and choose "Create a new
branch and start a pull request". The command itself changes nothing; its only network call asks `gh` for the default
branch. GitHub documents no way to fill in a new file's contents from a link, so this may stop working. If the page opens
empty, or the file is too long for a link (then the command prints the file), copy and paste it instead. To get the file
on disk:

```bash
loki verify-pr init
```

writes the same file into the current repository and commits nothing. Commit and push it. Every pull request then gets a
check named "Loki verify": success for VERIFIED; neutral for TESTED, no proof and blocked; failure when the checks ran
and did not hold. Its text says what ran, base against head, why, and what to add to the issue to make the pull request
provable.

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
and `loki verify <PR url>` know github.com URLs only, so use `loki verify-pr` for such a server.

```bash
GH_HOST=ghe.example.com loki verify-pr owner/repo#123
loki verify-pr init --host ghe.example.com --runs-on self-hosted,linux
```

A server cannot call the reusable workflow on github.com, so `init --host` writes the whole workflow into
`.github/workflows/loki-verify.yml`: the same two jobs, with no third-party action. `--runs-on` takes the labels of your
runner (default `self-hosted`). The result goes from the job that runs the checks to the job that posts them as a job
output; one too large for that (about 90 KB) is not posted, and the first job's summary has it. `init --link --host`
usually prints the file to paste, because it is too long for a link.

The runner needs:

- Linux, with Docker that its user can call, and a temporary folder the Docker daemon can mount (a runner that is itself
  a container usually cannot offer that).
- Node 20 or later with npm, `gh`, `git`, `bash` and `tar`.
- Network to the npm registry (Loki Mode and Bun are installed from it, at exact versions) and to the registry of the
  container images, or the repository or organization variable `LOKI_VPR_IMAGE` naming an image already on the runner.
  Dependencies of the pull request come from their public registries.

The pull request's code runs only in containers, but a pull request can also change workflow files, and those run on your
runner. Keep approval on for runs from forks, and prefer a runner that is thrown away after each job.

## Commands

| Command | What it does |
| --- | --- |
| `loki verify-pr <pr>` | Run the checks and print the result (`--json`, `--out DIR`). |
| `loki verify-pr init --link [owner/repo] [--branch NAME]` | Print a link to GitHub's new-file page with the workflow filled in. |
| `loki verify-pr init [--force] [--host HOST [--runs-on LABELS]]` | Write `.github/workflows/loki-verify.yml`, for github.com or for a GitHub Enterprise Server. |
| `loki verify-pr explain <pr>` | Print the result as at most 60 lines. |
| `loki verify-pr reseal <pr>` | Run again and write `loki-receipt-status.json` (the `loki/receipt` commit status). |
| `loki verify-pr reseal --from FILE [--post] [--head SHA] [--require-verified]` | Turn a saved result into the check without running anything; `--post` posts it. |
| `loki verify-pr respond <pr>` | Same as `loki address`: answer review comments on a pull request Loki opened. |
