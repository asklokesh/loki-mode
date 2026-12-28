# Known issues

Issues in the current release that are known and not yet fixed. Report new ones with `loki crash` or at https://github.com/asklokesh/loki-mode/issues.

## What a container run cannot do yet

Claude Code's sessions, and Loki's own checks, run on your machine unless you ask for containers with `--isolation container` (or `LOKI_ISOLATION`); any
other agent runs only in containers. This has been tested with a stand-in for Docker only, not yet in a real container, which is why it is not the default.
The checks of a repository whose tools the image does not have (Go, Rust, Java, Ruby and others) cannot run there: build an image with your tools on
`loki-mode:sandbox` and name it in `LOKI_SANDBOX_IMAGE`. A test that needs the network, or a database on your machine, fails in the container the same way
with and without the change. Claude Code's own sign-in stays in your keychain, which a container cannot read: `claude setup-token`, or an API key, lets its
sessions use one.

## Which engine runs

From 11.4.0, `loki start`, `loki "<task>"`, `loki owner/repo#N` and `loki quick` run the Loki 10 engine whatever the flag order or input form. The previous loop was removed: `--engine legacy` and `LOKI_ENGINE=legacy` are refused with one line, a PRD of any size runs Loki 10 (one over 100000 bytes is handed over as its file and the sessions read it from there), and a flag only it honored (`--simple`, `--sandbox`, `--ship`, `--parallel` without a number, ...) is refused with exit 2 and names its replacement. `--pr` is accepted (Loki 10 opens the PR by default), `--quiet` and `--resume` are honored, and `--dry-run` prints the route, max-cost and run cap without starting. Check with `loki route start <args> --json`: it reports `engine`, `adapter`, `reason` and `capability_differences`. The full table is in the Routing contract section of `docs/exit-codes.md`.

## Exit codes

Use the [command-specific exit codes](exit-codes.md). A durable engine run maps
terminal failures to 20. Receipt checks, diff checks, fast scans and pull
request reviews keep their own codes.

Bare `loki verify` selects the latest run receipt when available. For a diff,
use `loki verify --base REF --json`. An empty diff normally exits 3. For a
receipt, use `loki verify e10-ID --json`. A named missing receipt exits 2,
while `loki receipt verify e10-ID` returns 66 before checking it.

## A passing project can still miss a regression

Use `loki verify --base main --no-llm --explain` on a clean checkout to see
how many test files Loki considered. The standalone Node check compares
supported, unchanged tests that directly import the changed code and run
under the plain Node test runner. A newly failing assertion can block the
change. A check that stops running, a comparison Loki cannot reproduce or
more direct matches than it can check may require review.

Two failures at the same assertion can have different causes. Indirect
callers, custom runners and untested customer requirements may escape this
check. Run the affected package suites and an independent example of the
requested outcome. A test for a positive balance cannot establish that the
balance equals the amount the customer is owed.

## A requirements file can change outside Git

A standalone `loki verify --base main` checks `.loki/spec/spec.lock` when
present. The lock and its source can both be ignored by Git. Repeat the
check after upgrading. Older evidence did not record their identity.
A change to a tracked lock needs separate review.

Use `loki spec status --json` to compare the reviewed file. In a new lock
even a formatting edit can set `source_changed` to true while no named
requirement changes. A null value means an older lock covers named
requirements only. A failure to read the source, lock or comparison needs
attention. A saved report can describe an earlier run.

After confirming the intended requirements, `loki spec sync` records a new
baseline. Keep the earlier record for audit. A local lock checks for drift
between observations. It cannot establish authorship, detect every transient
edit or prove that the software meets the requirement.
