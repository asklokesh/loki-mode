# loki merge

Serial PR merge queue (requires the `gh` CLI, authenticated).

    loki merge add 101 102 103   # queue PRs (stored in .loki/merge-queue)
    loki merge run --dry-run     # list what would happen, change nothing
    loki merge run               # merge one at a time
    loki merge list              # show the queue
    loki merge clear             # empty the queue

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
When a policies file (`.loki/policies.json` or `.yaml`, then `~/.loki`) names merge,
the gate also asks it and a refusal reports `gate: policy`.

    loki merge watch <pr|branch> [--require-verified] [--delete-branch]

It waits for the pull request's checks and merges it through the same gate
when they are green. It no longer repairs a failing check. A failing check on a Loki pull request is
answered by `loki address <owner/repo#N> --post`, where each fix lands only with
its own receipt (VERIFIED, or a test the code already passes); `loki issues watch` runs that by itself for a whole repository, and
`loki address <owner/repo#N> --watch --post` does it for one pull request from your laptop (fresh clones,
never your checkout; it ends when the pull request is merged or closed, or after 7 days).
`/merge watch <pr>` runs it from `loki chat`.

## GitHub-managed queue

Use `loki deliver observe main --json` to inspect branch rules on the pinned
origin. Substitute the target branch for `main`. This is read-only. The separate
`LOKI_GITHUB_QUEUE_OBSERVE=1` guard can record a signed hold when it finds a
queue. Removing the setting or restarting leaves that hold in place. Neither
option grants permission to enqueue. Local rehearsals use a separate path.

### Inspect an enterprise server

From the repository checkout, opt in with the exact HTTPS origin host and
immutable numeric repository ID. Use an existing `gh` login for that host.
To include a pull request, supply both its number and full head SHA.

    GH_HOST=github.example.com loki deliver observe main --enterprise-host github.example.com --repository-id 481 --json

A matching repository and complete API response are required. A moved or
recreated repository, mismatched head, or unavailable server queue fields
returns `unknown`. The result records observations only. GitHub-managed queue
submission and promotion retain their GitHub.com scope.

### Authorize a queue submission

The delivery worker supports same-repository pull requests on GitHub.com.
It needs an authenticated `gh`, an active signed delivery switch with matching
deployment targets, an eligible change category and the approved head receipt.
The current queue path requires at least one target. Forks,
worker proofs, unresolved reviews and unrecognized rules require manual review.
Keep existing review requirements in place.

Before granting permission, confirm that the target requires pull requests,
a merge queue, `Loki verify` and `Loki merge policy`. Pin each context to its expected
GitHub App in every rule. Record the App IDs separately. Use the exact
check name `Loki verify` on both events. A caller-prefixed job needs a
top-level job with the expected name before enrollment. Confirm the required checks actually
run on the combined commit. The [queue workflow](verify-pr.md#the-loki-verify-check-on-github)
supplies the verification job for supported two-parent groups on the default
branch. It cannot publish the App's policy decision or sign the evidence below.
Arrange an independent signer and a policy issuer before enabling delivery.
By default an external policy App must check the combined revision. An
administrator can explicitly choose the delivery worker as the policy issuer
using `--queue-policy-source worker` on the grant below. This does not change
branch protection or install an App.

Set `LOKI_MERGE_QUEUE_EVIDENCE_DIR` on the delivery machine to an existing
absolute directory populated by the trusted integration. Protect it from PR
code and keep the signing key outside the checkout and workers. A person can
grant queue-only permission for a category that has earned it.

```sh
loki merge policy allow KIND --by NAME --github-app-id APP_ID \
  --queue-branch main --queue-check-app-id VERIFY_APP_ID --queue-public-key HEX
```

Use the numeric policy App ID for `--github-app-id` and the producer of
`Loki verify` for `--queue-check-app-id`. The verifier needs read access
to check runs and commits. Loki checks for a single completed success on
the exact PR head and later on the signed combined revision. Neutral,
skipped, duplicate or incomplete results block progress. If the final
commit ID differs, both Git trees must match. Use the independent signer's raw Ed25519 public key
as 64 lowercase hex digits. This signs a local rule 3 permission. An ordinary
rule 2 permission cannot enroll a queue. A queue grant cannot authorize direct
merge. Configure GitHub separately.

### Choose the group policy issuer

Use `--queue-policy-source external` (the default) when a separate App
already evaluates the combined revision. Otherwise the required policy
status will remain pending. Do not copy a PR status to the group.

With `--queue-policy-source worker`, the worker must act as the policy App.
It can report a successful policy status only for a single-member group.
It checks the two parents against the approved target and PR head, compares
the source tree with the approved change, checks the pinned verifier's
result on the group and rechecks the PR, signed permission and receipts.
It records the group before posting. Inspect an interrupted status write
on GitHub. Loki will not repeat it automatically.

Queue entries that do not expose the required commits may remain pending.
Combined verification can inspect multiple PRs, but automatic delivery
still requires the approved individual tree and target parent. Use a
one-member queue for this path. Keep other changes under separate review.

### Follow the original request

`loki deliver step --json` advances delivery and **can submit a real request**.
After checking the PR, rules, receipts, target tip and signed permissions,
Loki journals a request ID before sending an expected-head enqueue. GitHub
can move the target after the last read. The mutation ID correlates a reply
but cannot prove who created a later entry. If the reply is lost, subsequent
passes look up the original PR. Never resubmit or delete the journal to
clear uncertainty.

If a worker must issue the group policy status after a lost reply, its
independent signer first confirms that the exact enqueue request produced
the observed entry. Use a retained successful mutation response with the
original `clientMutationId` and matching PR, head, branch and entry. If the
signer cannot confirm that connection, the worker leaves the group status
held. A regular entry lookup cannot establish the connection.

```js
JSON.stringify(["loki.github.queue.accepted.v1", q.repo, q.change,
  q.github.pull, q.base, q.github.tip, q.head, q.request, entry, "accepted", observed_at])
```

Write the signed observation to `<q.request>.accepted.json` with exactly
`entry`, `observed_at` and `signature`. Use the same timestamp and signature
format as the final receipt below. The directory must be accessible to the
delivery user, and the file must be owned by that user, private, and at most
8192 bytes. The observation must be at or after the request and no more than
15 minutes old. When the independently observed entry matches the current GitHub
entry, Loki records that identity before it considers the combined check.

The independent signer must verify the original request and entry, membership
and successful checks of the combined revision, and the resulting branch
update. A green PR, queue entry head or merged response alone is insufficient.
Use the signed delivery journal's `queue_request` record, with `q` equal to
`data.queue`. Preserve its strings exactly, including the PR number in
`q.change`, GitHub node ID in `q.github.pull` and original tip in `q.github.tip`.
Sign the UTF-8 bytes of this compact JSON array.

```js
JSON.stringify(["loki.github.queue.v1", q.repo, q.change, q.github.pull,
  q.base, q.github.tip, q.head, q.request, entry, group, final, "verified", observed_at])
```

Write `<q.request>.json` as a regular, single-link file of at most 8192 bytes,
owned by the delivery user and private to that user.
Include the GitHub entry ID as `entry`, the combined commit's 40 lowercase
hex digits as `group`, UTC ISO time with milliseconds and trailing Z as
`observed_at`, and the 128 lowercase hex digits of `signature`. Loki obtains
`final` from GitHub's PR merge commit and requires the current target tip to
equal it. If the branch has advanced, review the actual build separately.

Refresh the file atomically after a fresh independent observation while
delivery is pending. The timestamp must be at or after the request, no more
than 15 minutes old and never in the future. Later delivery gates recheck
the evidence. Preserve the original entry, group and final commit. Missing
or stale proof holds delivery. The normal customer and rollout checks still apply.

### Stop a pending change

Use `loki merge policy take-back KIND --by NAME --json` to revoke permission
for that category. Check both `ok` and `reach_complete`. **A maintainer must
remove a pending entry on GitHub and confirm its removal there.** Revoking
local permission, withdrawing a status or turning off delivery cannot confirm
dequeue. Check the PR and target tip for a merge that raced cancellation.
If it already merged, review that revision before any further deployment.

Loki records a signed hold and uses the original journal to withdraw approval
on the pinned head and any combined commit it approved itself. A new PR head
or replacement entry cannot redirect those writes. A competing local approval
or a conflicting status leaves the affected commit for review. Externally
managed combined statuses stay with their owner. Missing entries and unreadable
statuses still require current permission and checks while a request is open.

Loki rechecks the PR identity and statuses before confirming withdrawal. A
lost reply or changed identity keeps the hold open. The local worker serializes
its writes, but GitHub can still process a timed-out request late. Recheck both
statuses on GitHub and repeat withdrawal if either turns green again. A confirmed
closed or merged PR stops this delivery without authorizing a rollout.

For a PR that stays open, a missing entry alone cannot confirm removal. Have
the original independent signer verify that the exact recorded entry was
removed. Never sign from absence alone. Keep the approval and withdrawal
journal. Use the same `q` as above and sign the UTF-8 bytes of this array.

```js
JSON.stringify(["loki.github.queue.removed.v1", q.repo, q.change, q.github.pull,
  q.base, q.github.tip, q.head, q.request, q.entry, q.group ?? null, "removed", observed_at])
```

Write `<q.request>.removed.json` in the same evidence directory. Supply only
`entry`, `observed_at` and `signature`. Use a private regular file owned by the
delivery user, mode 0600, one link and at most 8192 bytes. Use the same ISO UTC
and hex formats as above. Observe removal after the withdrawal hold, within
15 minutes of the next check. Loki also checks for the original branch tip,
no queue entry and no auto-merge request. A lost enqueue reply with no recorded
entry cannot use this path. Review it with the repository maintainer.

A later delivery pass rechecks the hold. `loki deliver step` can also advance
other changes while delivery is enabled. Check the stopped change and the
current host state before taking further action.

## Review queue

    loki review queue [--repo owner/repo] [--pubkey FILE] [--limit N] [--json] [--mark]

One list of every open Loki PR (head branch `loki/*`), ranked by risk. Read-only
unless `--mark` is given. It needs the Bun runtime and an authenticated `gh`.

A PR is READY only when all of these hold:

- it is not a draft;
- its base is not another `loki/*` branch (merge that one first);
- `gh pr checks` is green (no checks reported counts as not green);
- every changed line could be read;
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

