# loki merge

Serial PR merge queue (requires the `gh` CLI, authenticated).

    loki merge add 101 102 103   # queue PRs (stored in .loki/merge-queue)
    loki merge run --dry-run     # list what would happen, change nothing
    loki merge run               # merge one at a time

Rules: a PR merges (squash) only when `gh pr checks` exits 0. Pending checks are
polled (LOKI_MERGE_POLL_S, default 20s; LOKI_MERGE_MAX_POLLS, default 90). PRs that
are red, time out, or fail to rebase stay in the queue; the command exits nonzero.
Nothing is force-pushed and no check is bypassed.

A pull request that is not Loki's is rebased onto the new base after each merge,
must pass checks again, and merges on green checks alone; the queue prints one line
saying it carries no Loki receipt.

A Loki pull request (head branch `loki/<run id>`) is never rebased, because its
VERIFIED receipt names its head commit and a rebase would change that head. The queue
checks the receipt against the head as it stands, through the same gate as
`loki merge pr --require-verified`, and merges it with `--match-head-commit` on that
head. A receipt for any other head is not accepted. If the branch needs an update to
merge (GitHub reports it behind the base or in conflict), the queue leaves it
untouched and queued and says that the base moved and a fresh receipt for the updated
head is needed. For a conflict, `loki address <owner/repo#N> --post` merges the base on
the branch and pushes only when its own run is VERIFIED; queue the pull request again
afterwards. For a branch that is only behind, `loki address <owner/repo#N> --update --post`
(from any folder: `loki address <owner/repo#N> --watch --once --update --post`, or Bring it up to
date and check again on the change in the Hub) merges the target into the branch with one
merge commit, never a rebase and never a forced push, checks the result again, and pushes
and comments once per new head only when that run is VERIFIED, or when the new head is
exactly the merge git makes of the two, no check fails that did not fail before it, and only
the work main brought in is unproven: that receipt reads NOT PROVEN, and the comment says so
and names each check that failed before too or whose result Loki could not read. A pull
request from a fork is not updated. The new head has a new
receipt and the old receipt is refused for it. It leaves the review comments and the
pull request's title and description alone, and when the gate does not
hold or the merge conflicts nothing is pushed and the branch on the host is as it was.
Queue the pull request again afterwards. Without `jq` the gate
cannot read receipts and says so. If the branch name cannot be read, the pull request
is treated as Loki's. `--dry-run` says which rule each pull request would get and
whether a Loki pull request would be left untouched.

    loki merge pr <pr|branch> [--require-verified] [--delete-branch]

One PR through the same gate. It is refused (PR left open) when it is a draft,
when `gh pr checks` is not green after polling, or, with --require-verified,
when the run is not VERIFIED for the PR's head commit. The refusal names the gate.
After the host checks turn green, `--require-verified` requires every local Loki 10 run receipt for the PR head to pass
`loki verify <path-to-receipt.json> --json` from the repository root. The gate checks
the signed run ID, digest, commit and `VERIFIED` result. An unsigned receipt, a
linked run directory or receipt, or an `ALREADY_SATISFIED` result cannot authorize
a merge. A failed check reports `gate: verdict`. A missing receipt reports
`gate: head`. Run on the machine with the receipts in the repository's
`.loki/runs` directory. The gate also confirms whether delivery is on. When
it is on, the merge policy must allow that same PR head.
The merge passes `--match-head-commit`, so a
push after the gate cannot land unjudged.

    loki merge watch <pr|branch> [--require-verified] [--delete-branch]

It waits for the pull request's checks and merges it through the same gate
when they are green. It no longer repairs a failing check. A failing check on a Loki pull request is
answered by `loki address <owner/repo#N> --post`, where each fix lands only with
its own receipt (VERIFIED, or a test the code already passes); `loki issues watch` runs that by itself for a whole repository, and
`loki address <owner/repo#N> --watch --post` does it for one pull request from your laptop (fresh clones,
never your checkout; it ends when the pull request is merged or closed, or after 7 days).
`/merge watch <pr>` runs it from `loki chat`.

## Review queue

    loki review queue [--repo owner/repo] [--pubkey FILE] [--limit N] [--json] [--mark]

One list of every open Loki PR (head branch `loki/*`), ranked by risk. Read-only
unless `--mark` is given. It needs the Bun runtime and an authenticated `gh`.

A PR is READY only when all of these hold:

- it is not a draft;
- `gh pr checks` is green (no checks reported counts as not green);
- the risk tier is low. The tier is recomputed from the PR's live diff with the
  same classifier the run used (`classifyRisk`); `LOKI_RISK_TIER` is ignored, so
  nothing can lower it. This is not the `loki review --risk` score, which stays a
  separate advisory view. Critical-path rules (CODEOWNERS, `.loki/config.json`)
  are read at the PR's base commit when it is in the local clone, else from the
  working tree;
- its proof passport (see `docs/PROOF-PASSPORT.md`) verifies against `--pubkey FILE`
  or, without it, the local receipt key, and names the PR's exact head commit.
  A teammate without the author's key sees every PR as unchecked until they pass
  the author's public key (`loki keys export`).

Every other PR is listed as `NEEDS REVIEW` with each reason in plain words. Order:
READY rows first (fewest changed lines first), then needs-review rows by tier
(high, medium, low), then by lines changed. A READY row prints a short summary: the
changed files, the proof card (cost, time, checks run outside the model, fail-to-pass
line, receipt hash), what is not proven, the risk line, and the next step
`gh pr review N --approve && loki merge pr N --require-verified`.

`--json` prints one object per PR: number, url, title, head, branch, ready, rank,
reasons, risk, passport (status, outcome, receipt_sha256, kid), checks, lines, files.
`--mark` creates the `loki-ready` label, adds it to READY PRs and removes it from Loki
PRs that carry it but are not READY; a label failure is reported and never changes
the result. The command makes three `gh` calls per PR; `--limit` defaults to 50.

