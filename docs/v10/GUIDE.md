# Loki 10 engine guide

Default: Loki 10 engine for `loki start`, `loki "<task>"`, `loki owner/repo#N` and `loki quick "<task>"`. `loki legacy` was removed in 11.0.0 and the previous loop itself later; `--engine legacy` and `LOKI_ENGINE=legacy` are refused with one line (see Routing). <!-- loki10-default -->

Loki 10 is the rewritten engine. Since the D48 flip it
runs `loki "<task>"`, `loki owner/repo#N` (issue mode) and `loki quick
"<task>"`, each printing one start line beginning `Loki 10 engine`, then the
summary below. `loki start <issue ref | issue URL | "multi-word task">` takes
the same v10 path as `loki <ref>`. `loki keys` and `loki verify --pubkey`
always run on Loki 10. Bare `loki verify` (or `loki verify e10-<id>`)
follows the newest run: when .loki/runs/ holds a v10 run, it re-checks that
run's signed receipt;
otherwise it checks the change in this folder against a base ref
(default origin/main; loki-ts/src/verify). If bun is missing or
LOKI_PROVIDER is unsupported, the run exits 2 with one stderr line saying
why. In 11.0.0 (LEGACY-ZERO W1-01) `loki
legacy` was removed (it exits 2 with a removal message), and later the
previous loop itself: `--engine legacy` and `LOKI_ENGINE=legacy` are refused
(see Routing below).

## Plain words at a terminal

With a terminal on both ends, `bin/loki` first asks `loki-ts/src/front` what
the words mean, prints one line saying what it will do, and runs the command
they stand for. Work becomes `loki start`, a question `loki ask` (no model
call), "check my changes" `loki verify`, "undo that" the undo plan, "release
it" the advice of `loki deploy` with nothing released. A sentence that fits
none of these gets one question; an empty reply starts nothing and exits 2.
`loki` alone prints what needs you now and the next step; the Hub is `loki
dashboard`. `loki --why <words>` prints the reading, the command and the choices Loki works
out (provider, code host, result, spend limit) with the reason for each, and
starts nothing. Without a terminal, in CI, inside a build session or with
`LOKI_LEGACY_BASH=1`, none of this applies and every form behaves as below.
Quote a sentence that holds `?`, `*`, `'` or `#`: the shell reads those first.

## Routing

Argument order and input form never change the engine. Flags are normalized
before the routing decision, so these all run on Loki 10:

```
loki start prd.md              loki start --no-pr prd.md
loki start owner/repo#123      loki start --provider opencode owner/repo#123
loki start "fix the login bug" loki start --no-pr "fix the login bug"
loki start fixit               loki quick -v "fix the login bug"
```

A PRD file, an issue ref or URL, a multi-word task and a one-word brief take
the same path. `-v` means `--verbose`, `--budget` and `--budget-limit` mean
`--max-cost`, and `--yes`, `-y`, `--no-plan`, `--no-mirofish` and
`--no-dashboard` are accepted and ignored. A PRD file path that does not exist
exits 2 with "PRD file not found".

Inside a git repository, `loki start` and `loki quick` with no task resume an
interrupted run when there is one; otherwise they print the `loki "<goal>"`
usage and exit 64. A bare `loki start` takes `LOKI_PRD_FILE` as its PRD, and
outside a repository it shows the offline sample receipt. `loki demo` and
`loki quickstart` build with `loki start <prd>`, so they run Loki 10 too; in an
empty folder they create the repository first.

A flag Loki 10 does not support (for example `--simple`, `--parallel`,
`--github`, `--sandbox`, `--max-iterations`) is refused with exit 2 and a line
naming its replacement. A provider Loki does not know, or a
machine with no working bun, also exits 2 with the fix. The removed providers
(cline, aider) exit 2 with one line, from `--provider` or
`LOKI_PROVIDER`, for every command:

```
loki: provider 'cline' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), codex and gemini (in a container, through the Agent Client Protocol), and loki (Loki's own loop, any model behind an API, in a container). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER.
```

The previous loop (run.sh) was removed. `--engine legacy` and
`LOKI_ENGINE=legacy` are refused with one stderr line saying what to do
instead. A PRD of any size runs Loki 10: one larger than 100000 bytes is
handed over as its file.

`loki <word>` with a single bare word stays the command namespace (`loki doctor`),
so use `loki start <word>` for a one-word brief. A first argument starting with
`-` followed by a multi-word task or an issue ref (`loki --no-pr "fix it now"`)
runs on Loki 10 like the positional form.

### See the route without running

```
loki route start prd.md
loki route quick "fix the login redirect loop" --json
loki start --simple prd.md --explain-route
```

`loki route [start|quick] <same args>` and `--explain-route` on start or quick
print the engine, provider, model, input type and the reason, then exit 0
without running anything. `--json` prints one JSON object with the keys
`engine`, `provider`, `model`, `input_type`, `input`, `reason`.

Some pieces named in this guide are still being built. Each one below says
so plainly instead of describing a finished feature.

## Quickstart

`loki start` is the primary path. Give it a PRD file, an issue ref, a task in
quotes or a one-word brief. Flags may come before or after it; the engine is
the same (see Routing).

```
loki start prd.md
loki start "fix the login redirect loop" --no-pr
```

`loki "<task>"` and `loki owner/repo#N` are shorthand for the same run.
`loki chat` is an interactive alternative that can start and join these runs
(see Chat below).

The Wall session (a separate model session that writes acceptance tests from the
task alone) is off by default: in the 2026-11-05 measurement it raised the cost
per merge-ready change and lowered the merge-ready count. `LOKI_E10_WALL=1`
turns it back on; `LOKI_E10_WALL=blind` measures label definition version 2 after
the run instead and changes no label (`docs/PROOF-PASSPORT.md`). With it off, a run reads VERIFIED only on evidence the harness
produced itself: your repo's own tests all pass, a test exercises the changed
code, no existing test was weakened, and nothing regressed. A test the run wrote
or edited counts as that exercise only when the harness shows it fails on the
base commit and passes on the change (the receipt's proof line names the file);
otherwise the run reads NOT PROVEN and its open items say "no test shown to fail on the
base commit and pass on the change".

`loki quick "<task>"` is the small-task entry. It runs the same engine
without opening a pull request (the legacy quick never opened one), and the
engine's own sizing picks the lean path for a small task: Plan and Wall are
skipped and implement runs on your run's own model, like a raw session.
Work that stalls moves up to a stronger model you allow, never down (see
"Which model does what").
The first build model is the first one under `model_policy` in loki.yaml, or
`--session-model`. Work that stalls moves to the next model you allow.
Every Haiku session (router on or off) carries a 100K `autoCompactWindow`, which keeps requests under Haiku's 100K price cliff. This overrides a user's or project's own `autoCompactWindow` on Haiku sessions; a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set in the environment wins over it. Sonnet and Opus sessions are not touched.
`loki quick --help` prints the help; `loki quick -v "<task>"` runs on Loki 10 with
`--verbose`.

```
loki quick "fix the login redirect loop"
```

If bun is not installed, or LOKI_PROVIDER names a provider the v10 engine
has no invoker for, these entry points exit 2
with the fix; a removed provider (cline, aider) prints the
migration line above.

Issue refs work the same way:

```
loki owner/repo#123
loki https://github.com/owner/repo/issues/123
loki "fix #123"
loki "#123"
loki "<issue URL as copied, with ?query or #comment>"
loki https://github.com/o/r/pull/5       # verify-pr
```

A GitHub issue ref works from any folder. When the folder is not a checkout of that repository, Loki clones it under `~/.loki/checkouts` and says so; your own folders are not touched.

A pasted goal that names one issue is read as that issue: a copied URL loses a
trailing slash, ?query or #fragment, and "#123", "fix #123" or "fix issue 123"
becomes owner/repo#123 from the checkout's origin ("#N" needs a GitHub origin;
quote it, since an unquoted # starts a shell comment). Loki prints a `goal:`
line when it read a ref. Extra words ("fix #123 and add a test") keep the goal
as text, and LOKI_GOAL_REF=0 turns the reading off. The run itself asks
nothing: headless intake records its assumptions in the receipt, and no
rating prompt follows a VERIFIED run. Models and --deep are not auto-picked yet.

bin/loki routes GitHub, GitLab (`.../-/issues/N`) and Jira
(`.../browse/KEY`) issue URLs to the v10 engine, and the issue-fetch step
(autonomy/issue-providers.sh) fetches title/body/labels from all three.
Only the extra already-done check (an issue's `state` and whether it was
closed by a merged PR) is GitHub-only; a GitLab or Jira issue still runs,
just without that extra signal.

The task the agent works from is the issue's title and description plus an
"Issue tracker context" section: the labels, and the comments of people the
repo trusts. On GitHub that is comments by an OWNER, MEMBER or COLLABORATOR
(the same rule `/loki` and comment steering use), never a bot, Loki's own
comments or a hidden comment. Other comments are counted in `issue.json`
(`comments_excluded`) and never quoted. Comments are capped at 16 KB, newest
kept. The whole task stays quoted as untrusted data in every brief. Jira and
Linear trust is set in `docs/trackers.md`.

Flags, from the engine's own `--help`:

- `--no-pr`: build and verify, but skip opening a pull request.
- `--deep`: request the deep verify pass; the implement time budget goes
  from 480s to 1800s (`loki-ts/src/engine10/types.ts`).
- `--provider <name>`: pick the coding provider for this run. See the
  provider table below.
- `--max-cost <usd>`: per-run cost cap in dollars (`--budget` and
  `--budget-limit` are aliases). Order of precedence: the flag, then
  `LOKI_BUDGET_LIMIT`, then `budgets.per_run` in the repo's `loki.yaml` (for
  example `budgets:` then `  per_run: 5`). There is no default cap, with an
  API key or on a subscription login (usage then counts against your plan
  limits): the run stops when it is done or makes no progress. Source:
  `loki-ts/src/e10ext/budget_cap.ts`. The start line shows the cap in force,
  for example `cap $5.00 (--max-cost)`, `no cost limit is set: the run stops when it is done or makes no progress (--max-cost <usd> sets one)` or `no dollar cap (subscription)`, then
  the cost and time quote, for example `estimate: about $0.19 (range
  $0.12-$0.39), about 1 min (range 1-5 min), first run in this repo (benchmark
  prior, loki-default)`. Once priced cost reaches the cap no later stage
  starts and each session is limited to what is left; the closing stages seal
  what exists (NOT PROVEN with the work on `loki/<runId>`, or BUDGET_STOP with exit
  code 3 when no receipt was sealed; see docs/cost-controls.md). Sessions with no
  provider price never count toward the cap.

`--no-pr`, `--deep` and `--provider` are parsed by the supervisor
(`loki-ts/src/engine10/supervisor.ts`) and take effect on a real run.

Use `loki status` to follow a run and `loki verify` to check its receipt.
Open `loki dashboard` to see work in the [Hub](../INSTALLATION.md#control-plane).
On **Home**, use **Focus** to inspect a decision or **Metrics** to open
the records behind a count. The **Workstream** filters are part of the
address, so a bookmark can reopen the same view.

On wide screens **Work** keeps the list beside the selected change.
Choose **Hide workstream** for more reading room, **Show workstream** to
bring it back, or **Back to list** to return to your filters. Use **Live**
to check deployment records separately from merged pull requests.

The free-text and issue-ref run itself (the supervisor that plans, builds
and verifies) is wired into the CLI on main: `loki "<task>"` and `loki
<issue-ref>` run the full worker flow (intake, plan, wall, implement,
verify, seal) and then, in the supervisor, the pr stage, ending in the
5-line summary below.

Slack is not part of the v10 engine surface (no command, no notification
hook) and is in progress, tracked with the other wave 3 items.

## A long goal, in parts

For work too large for one run, give Loki one goal and let it work through the goal in parts:

```
loki start --program "Move the billing pages to the new design"
```

This is new: no run on a real project has been recorded yet. Every part still carries its own proof.

Loki first writes down what the goal promises, the goal lines, each with an id. When your goal has its own acceptance list, those
lines are kept word for word. The lines are then frozen: only you can change them. Next it writes two plans, a product plan (who
the result is for and what each part must do) and a technical plan (how the parts fit, the interfaces between them, the data and
the risks), and cuts the goal into work orders. Every goal line is in at least one order.

At a terminal, review the plan and press Enter to build it, or change a line before it builds. For unattended work, set
`LOKI_PLAN_WAIT=go` when you need an explicit approval. `LOKI_CONFIRM=1` has the same effect. A timed wait such as
`LOKI_PLAN_WAIT=10m` lets the build proceed when the timer expires. The plan is kept beside the goal record as
`.loki/milestones/<id>.plan.md`.

Open the waiting goal in Hub **Work** and review **The plan, before it builds**. An edit or **Go** applies to the plan revision
you saw. If another person changes or approves it first, refresh and review the new plan. An exact retry of a recorded
decision returns its existing result. If the Hub loses the response, refresh the goal before sending another decision.
For your own local goal, choose **Continue local goal** after **Go** if the driver has stopped to wait.
The Hub reopens the exact saved goal and checkout. If either changed, refresh the goal and review the new state.
If the Hub cannot find the original, check the request receipt before starting new work.

For a goal assigned to a worker, the original worker must continue it. Check the requester, repository, success
measure and time window before approving. Approval allows only the work you reviewed. A changed plan needs
a new decision. A lost assignment or unavailable decision puts work on hold. The offline enterprise rehearsal
uses this path with a scripted worker. It does not enable unattended deployment.

Each order runs as its own run, and starts with a context pack: its lines, what the orders before it hand over, and the code and
facts chosen for it. The orders that pass are merged into one branch of the goal's own; your own branch is not touched. Each order's
test commands run again after the merge, in the folder they were recorded in. When a round is done Loki plans what is still open. At
the end it checks every goal line again on the finished branch and opens one pull request, a draft unless every line was proven.
With `--no-pr`, or in a folder with no origin to push to, no pull request is opened.

If this folder is in a workspace of `loki.yaml`, the goal may change the other repositories of that workspace too, in the order the
workspace gives, when its checkout is beside this one or under `~/.loki/repos`. Name any other one with `--repo <folder>`.

**The ledger.** A goal is finished when every line is shown, or dropped with your agreement, and never before. Loki may propose to
drop a line, with its reason; the line stays open until you answer. The ledger is in `loki status`: each line, the order and
statement that showed it, what was asked of you, days and dollars.

The Cost line in Hub uses tracked model charges for the goal. This includes recorded attempts, planning and judgment.
A completed receipt can supply a full cost. A partial receipt contributes its known dollars once, and the attempt stays
incomplete. For example, `$4.25 known (4 of 5 tracked charges incomplete)` is a subtotal. With no measured amount,
Hub shows `not measured`. A recorded zero is a measured value. Older records that never stored a subtotal remain unknown.
These figures describe tracked model spend. A budget still needs the full-cost evidence required by its policy.
The goal's elapsed time comes from its own record and is separate from the time and cost per independently verified customer outcome.

**Where to watch it.** Run `loki status` in the top folder of the repository, the one that holds `.git`; the goal's record is
kept there, also when you started the goal from a folder inside it. It shows the parts with their receipts, each goal line as
proven, open or dropped, any question that is waiting for you with the command that answers it, the cost so far, the pull
request once there is one, and what to do next. In the Hub (`loki control open`), select the goal in **Work** to follow it.

**Compare two runs.** In the same checkout, run `loki status --compare <first-run-id> <second-run-id>`
with optional `--json`. The first difference follows the recorded order of stage outcomes and test results.
Each completed run can contain up to 8 MiB and 50,000 events. An incomplete comparison exits with code 1. Names, commands and logs stay private. A match cannot
establish correctness or authorize deployment, and the first difference alone cannot establish a cause.

The first sentence of `loki status` says how the goal is doing:

| It says | It means |
|---------|----------|
| is running now | Loki is working on it |
| is waiting for ... | it waits for the one thing named: your answer, a new sign in, or your provider's usage limit |
| is stopped (nothing is working on it) | its process ended: the computer restarted, the terminal closed, or Loki waits for you to sign in again or raise your cost limit. `loki start` goes on with it |
| was stopped | you stopped it, or Loki did because several rounds in a row proved nothing new. Only `loki start --program` with the same goal goes on with it |
| is finished | every goal line was proven, or dropped with your agreement |
| was opened on another machine | this computer cannot tell whether it is running |

Run these in the top folder of the repository too:

| You want to | Run |
|-------------|-----|
| Answer a question a part asked | the `loki answer ...` command that `loki status` prints |
| Tell it something before the next round | `loki answer --text "<your direction>"` |
| Record a measurable customer target before approving or starting the build | `loki answer --outcome target.json` |
| Agree to drop a line, or keep it | `loki answer --text "accept drop L3"`, or `"keep L3"`, then `loki start` if the goal is held |
| Change a line of the goal | `loki answer --text "change L2: <new words>"`, `"drop L2: <why>"` or `"add line: <words>"` |
| Continue after the computer restarted or the terminal closed | `loki start` |
| Stop it while Loki is working on it | `loki stop` |
| Go on with a goal that was stopped | `loki start --program "<the same goal>"`, which `loki status` prints for you |

**Agree on a target.** For a target your team will check manually, choose **Define success** under **Success agreement**
in the waiting Hub plan. Enter the owner, request reference, metric, direction, baseline, target and window in seconds.
Choose **Review agreement** to check the draft. **Go** records it with the plan revision you reviewed. To collect signed
measurements, attach the full agreement from the terminal first, then refresh the plan and review it in Hub.

**Go** approves work on that revision with the exact attached agreement, or records that you chose to proceed without one
if none is attached or proposed. You cannot add or replace the agreement after approval. If Hub cannot confirm it, choose
**Refresh plan** and check the saved agreement with the owner. The driver checks that decision before starting work, on
resume and before signing the result. Deployment and promotion require their own decisions.

To attach the agreement from a terminal, use `loki answer --outcome target.json` before approval or dispatch.
Copy the open program's `program.goal_sha256` from
`loki status --json` into a small JSON file outside source control. Use opaque
identifiers for the request, owner and metric. Here the team wants the
number of duplicate refunds to fall from three to zero over a week.

```json
{
  "goal_sha256": "<replace with the 64-character goal digest>",
  "request_ref": "REQ-24",
  "owner": "orders",
  "metric": "duplicate_refunds",
  "baseline": 3,
  "direction": "decrease",
  "target": 0,
  "window_seconds": 604800
}
```

For signed measurement, add this member to the original JSON object before running the command from the program's checkout.
Replace the example target and key with your deployment target ID and the independent observer's raw Ed25519 public key.

```json
{
  "observer": {
    "target": "order-monitor",
    "environment": "staging",
    "public_key": "<replace with 64 lowercase hex characters>",
    "min_samples": 2,
    "max_age_s": 300
  }
}
```

Here the observer must measure at least two samples over the full week. The report expires five minutes after the window
ends. Choose `preview`, `staging` or `production` for the environment. Keep the observer's private key outside the checkout
and Hub, separate from the delivery journal key. Repeating the exact agreement is safe while the goal is open. Hub shows
the configured target and environment for review.

A finished program can still have a pending or missed target. Follow the
[deployment outcome commands](../DEPLOYMENT.md#read-or-submit-a-measured-business-outcome) to read the current installation,
record a repair against the missed window and submit a fresh independent observation.

`loki stop` is for a goal Loki is working on. A goal that says "is stopped (nothing is working on it)" costs nothing while it
waits, but `loki start` with nothing after it goes on with it (and so may the background helper, if you installed it with
`loki control unattended install`). To do other work in that folder first, name it: `loki "<task>"`.

The record is one file in the folder, `.loki/milestones/<id>.json`. `loki status` shows one goal for each folder: the one that is
open, or else the last one that finished or was stopped.

**Reading it from a script.** `loki status --json` carries the goal under `program`. These fields say what was shown:

- `parts[].label` is the verdict the part's own receipt holds, for example `VERIFIED` or `NOT_PROVEN`, and only when the receipt's
  signature checks out with this machine's key or one that `loki.yaml` lists under `receipts.trusted_keys`. Otherwise it is
  `null`: the part has not finished, or its receipt is missing, was changed, is not signed, is signed by a key not known here, or
  belongs to another run. It can differ from `parts[].state`: a part can be `held` with a `VERIFIED` receipt when its work did
  not merge.
- `acceptance.lines` is every goal line with its `state` (`proven`, `open` or `dropped`), the part and receipt that proved it, and
  the reason when it was dropped.
- `ledger` is the whole ledger: `finished`, every line as `shown`, `open` or `dropped` (with who agreed), both plans, the orders with
  their inputs, hand-over and pack hash, `asks`, `days`, `usd`, and the hash the lines were frozen under.
- `ledger.outcome`, when present, carries the agreement and current `observation`. Check `measurement.scope` before using a
  result. A local rehearsal establishes only what happened in that rehearsal. A replacement's first window stays in
  `replacement.first_window` even if a later observation changes the current result.
- `state` is `stopped` both when the goal was stopped and when only its process ended; `wanted` is `stopped` in the first case
  only. `stop_reason` says why it stopped or what it waits for, or is `null`.
- `pull_request` is `{ "url", "draft" }`, or `null` until one is open. With several repositories (`--repo`) it is the one of the
  folder you started in, and `repos[]` lists each repository's own.

### One goal across several repositories

`loki start "<goal>" --program --repo ../web --repo ../lib` plans one goal over
this checkout and the others, with one pull request per repository. When a part
changes an interface another repository uses, the work follows a fixed order:
expand (add the new interface beside the old one), migrate each caller, contract
(remove the old one). Which repository calls which is read from package
manifests, OpenAPI and protobuf contracts, `catalog-info.yaml` and each trace
file connected with `loki knowledge add <folder> --traces <file>`. Owners come
from CODEOWNERS or the catalogue. The contract step gets a branch and a draft
pull request of its own, because merging it before the callers are deployed
would break them, and it waits while any caller has not migrated.

Trace files are optional. Each file contains a JSON list of calls, for
example `[{"parent":"shop/checkout","child":"price/api"}]`, or an object
with the list in `data`. If both `price/api` and `stock/api` are connected,
the short name `api` needs review. `loki knowledge sources` and the Hub's
Service dependencies section show the evidence. Supply a qualified name or
a unique catalogue name and check the map again. When a view or program
includes only some connected repositories, use `owner/name` on both sides
of the trace because an alias may also exist elsewhere. A configured file that
cannot be read also needs review. An affected removal waits for the
uncertainty to be resolved. An addition or an independent change can proceed
through its usual checks.

For an optional event report, use the same file with an array in
`data` (empty for no calls) and an array in `events`. Each event describes a
delivery already matched by your tracing system. Supply the `project` and
`topic`, the exact repository names in `producer` and `consumer`, the full
`producer_commit` and `consumer_commit` values, and `observed_at` in UTC with
milliseconds. Connect the file to either endpoint. The export is operator
input. Loki cannot authenticate it or confirm that other deliveries are absent.

When a wide change is unsure, a recent report at both indexed commits can
suggest which repositories to inspect. The request must include the entire
topic as words, including any version and at least two meaningful terms.
For example, “a cancelled order” matches `order.cancelled`. Check the event
in Service dependencies or `loki knowledge sources`. A partial view, changed
checkout, observation older than 24 hours or conflicting producer or project
needs review. Event hints never select work, set order or authorize a release.

Each repository keeps its own proof. A caller's lines are checked with the other
repositories beside it, once with the old interface still there and once without
it. One signed statement covers every pull request: the order to merge and
deploy in, the order to roll back in, each step's label and receipts, and what
holds it. The goal is never labelled higher than this statement: a call between
two changed repositories that no check ran both sides of keeps it at NOT PROVEN. It is printed at the end, is in every pull request, and is checked
with `loki verify .loki/milestones/<id>.composite/composite.json`. Loki does not
deploy the set for you: run `loki deploy` in each repository, in that order.

## What Loki knows across repositories

Connect what your work touches, once. Nothing is read until you do, and what is
read is kept on this machine; the lines a run's brief needs go to the model with
the rest of the brief.

```
loki knowledge add ~/code/api                 a checkout: symbols, references, text, owners, decision records
loki knowledge add github:acme/api            its issues, pull requests and review comments
loki knowledge add jira:SHOP                  or linear:TEAM: tickets and comments
loki knowledge add confluence:ENG             the pages of one space
loki knowledge sources                        what is connected, how fresh it is, who calls whom
loki knowledge find references findCustomer   who uses a symbol, in every repository
loki knowledge find facts "why integer cents" what issues, tickets, documents and rules say
```

Symbols need the indexer of the language on your PATH, and fast text search
needs zoekt; `loki knowledge sources` prints the install command for each one
that is missing. Without them the same question is answered from git and marked
as a text match. A symbol index your own build made is read with
`--scip index.scip`. The GitHub connector uses your `gh` sign-in; Jira, Linear
and Confluence use the settings of the ticket intake (`JIRA_BASE_URL`,
`JIRA_EMAIL`, `JIRA_API_TOKEN`, `LINEAR_API_KEY`).

**Facts go stale.** `loki knowledge fact "rate doubles its input" --at
src/rate.ts#rate` ties a sentence to code. When that file changes the fact is
stale, before it is used again; `loki knowledge sync` reads it again, and it is
current only if the cited code is the same or you say so with `loki knowledge
confirm`. A rule with `--check "<command>"` is retired when the command fails; after a new
commit it is not used until a sync has run the command there.
`loki knowledge drift` lists documents that name code that is gone or newer
than the document.

**Rights come from the source.** Each source keeps a snapshot of who can read
it, from the source's own permission calls, good for 24 hours (`--ttl`). A
question is refused while a snapshot is older than that; `loki knowledge sync`
takes a new one and `loki knowledge report` lists what changed. Nothing syncs by
itself: until you sync, a run goes on without this block and its record says why.
A later GitHub sync reads only what changed there; `--full` also drops what was
deleted. When a source will not say who else can read something, only your own
account can. Every question is in the Hub's audit log. `--as github:someone`
shows what that account would be told.

**In a run.** An implement brief on a connected repository gets at most 1,500
bytes: who calls this repository, who owns the files the task names, and the
current facts that match, each with its source, marked as data.
`LOKI_KNOWLEDGE=0` turns it off, and leaves the service below out of the run's
sessions. Any agent on this machine can ask the same
questions over MCP while the Hub runs:

```
claude mcp add loki-knowledge -- loki knowledge mcp
```

`loki knowledge check` counts the two ways this could go wrong, on planted
cases: a stale fact served as true, and an item served to someone who may not
read it. On this release: 0 of 10 and 0 of 12.

## Small changes: loki edit

`loki edit` is the lightest path: one Claude pass on the current repo with no
PRD, plan, council, PR, receipt or branch switch. It prints the diff stat, the
diff, and one line with cost and elapsed time.

```
loki edit "rename fooBar to foo_bar"
loki edit src/foo.ts "rename X to Y"
loki edit --verify --commit src/a.ts "add null checks"
loki edit --dry-run "describe the change"
```

- `--verify` runs the fast verifier on the result.
- `--receipt` writes an unsigned receipt to `.loki/edit-receipts/`.
- `--commit` commits only the files the pass touched, by name; skipped when
  verify failed.
- `--dry-run` plans only (plan permission mode); nothing changes.
- `LOKI_EDIT_MODEL` overrides the model. Claude provider only for now.

Use `loki edit` for a single pass, `loki quick "<task>"` for a small task with
a verify loop, and `loki start` for anything that needs a plan, verification
and a sealed receipt. Exit codes: 0 done, 1 provider or verify failure, 2
usage or setup error ([exit-codes.md](../exit-codes.md)).

## Custom agents

Define child agents as markdown with YAML frontmatter in `.loki/agents/<name>.md`
(project) or `~/.config/loki/agents/<name>.md` (user). A project agent wins
over a user agent of the same name. The body is the system prompt.

Frontmatter keys: `name` (must equal the file name without `.md`),
`description` (required), `model`, `provider` (`claude` by default, or
`opencode`), `tools` (allow list), `deny` (deny list) and
`permission` (`plan` default, `edit` or `full`).

```
loki agents list
loki agents new reviewer          # reviewer, planner and tester copy shipped examples
loki agents show reviewer
loki agents export --claude       # writes .claude/agents/ (add --user for ~/.claude/agents)
```

`permission: plan` exports as Claude Code `disallowedTools` Edit, Write,
NotebookEdit and Bash. Council reviewers pick up a matching agent: one named
`reviewer`, `tester` or `security` replaces the council-v2 reviewer prompt and
model for the matching roles (`code_quality_reviewer` and
`requirements_verifier` use `reviewer`; `test_auditor` uses `tester`;
`devils_advocate` uses `security`, then `reviewer`). With no agents configured
nothing changes. `loki agent` (singular) is the unchanged built-in agent-type
command.

## Chat (interactive alternative)

`loki start` stays the primary path. `loki chat` is an interactive session for
exploring and small steps, and it hands off to and from `loki start`.

- Start with `loki chat` (needs a TTY; for one-shot tasks use `loki quick`).
  Bare `loki` does not open chat.
- The session starts in Plan mode (read-only); `/plan` and `/build` switch
  modes and the prompt shows `loki[plan]>` or `loki[build]>`. Plan mode is
  enforced for Claude (`--permission-mode plan`); other providers get a
  prompt-level read-only instruction.
- Slash commands: `/plan`, `/build`, `/run <prd|brief>`, `/quick <task>`,
  `/edit <change>`, `/verify`, `/receipt`, `/cost`, `/diff`, `/undo`,
  `/model <id>`, `/provider <name>`, `/help`, `/exit`.
- `/run` starts a normal `loki start` run with the chat's model and provider.
- `loki chat --attach` joins a running or the last `loki start` session, with
  `/status`, `/steer`, `/diff`, `/verify`, `/receipt` and `/stop`.
- `loki chat --tui` launches the full Claude Code TUI with the Loki system
  prompt appended.

## Setup, doctor and config

```
loki setup            # wizard: tools, Claude login, provider, model route, spend cap
loki setup --yes      # non-interactive defaults
loki setup --check    # report only
loki doctor --fix     # create state dirs and a default config; prints exact commands for the rest
loki config list      # also: get <key>, set <key> <value>, path
```

`loki setup` flags: `--provider claude|opencode`,
`--model`, `--budget USD` and `--global`. `loki doctor --fix` never installs
system packages and never runs sudo. Prerequisites are in
[INSTALLATION.md](../INSTALLATION.md).

## Exit codes

One contract, enforced from 11.4.0: [exit-codes.md](../exit-codes.md) lists the
per-command codes, including `loki verify`. CI gates should use
`loki verify || fail`, not `[ $rc -eq 1 ]`, and treat any code of 2 or higher as
worse than CONCERNS. This is a breaking change for scripts that tested rc==1 on
an empty diff or a non-git directory.

## The summary

Every run also ends with one unified block: `Result:`
(verified, done-unverified, failed or stopped), `Files:` (N changed, +ins
-del), `Cost:` (`$X.XX`, marked `(estimated)` when not provider-reported,
`not measured` when unknown), `Elapsed:`, `Receipt:` (path, when one exists)
and one `next:` line naming the suggested command (`loki diff`, `loki verify`,
`loki undo`, `loki status`, `loki doctor`, or `loki chat --attach`). Pass
`--quiet` to print only this block and `--json` to add a `summary` object to
the JSON output. `NO_COLOR=1` disables color, which is also off when stdout is
not a TTY.

A finished engine10 run prints the start line, then one label per line (Outcome,
PR, Receipt, NOT PROVEN, Cost, Time; a Reason line is added for any
outcome other than VERIFIED or ALREADY_SATISFIED). The quiet default stays
within 8 lines. The block below is the older 5-line form; the labels are the
same:

```
PR:         https://github.com/owner/repo/pull/1
Verdict:    VERIFIED
NOT PROVEN: full suite, app boot, security scan
Cost:       $0.42 (claude, 212k tokens)
Time:       4m12s (intake 11s, plan 20s, implement 3m10s, verify 31s)
```

- **PR**: the opened pull request URL, or `none` when the run used
  `--no-pr` or never got that far. A draft PR adds the draft reason in
  parentheses.

The PR body is reviewable in 60 seconds (note: the INTEL-3 `renderPrBody` renderer, a 60-line reviewer-first layout, exists but is not yet wired into the live PR stage, which still uses `renderReviewerBody`). It leads with what the issue asked,
then what changed and why, how it was tested, NOT PROVEN, and the receipt digest
with the `loki verify` command. A field the run did not record reads "not
recorded", never a number:

```
## What the issue asked
- handles empty input
- rejects bad tokens

## What changed and why
- Why: Fix the parser
- src/parser.ts
- tests/parser.test.ts

## How it was tested
- Verdict: VERIFIED
- Checks: 2 passed, 0 failed, 0 not run, 0 flaky (4 individual tests counted)
- Command: `bun test tests/parser.test.ts` -> pass
- Target tests (written before the fix): parser.test.ts
- Before the fix: 2 failing, 0 passing on base; after: pass

## NOT PROVEN
- none

## Receipt
- Digest: sha256:ab12... (signed)
- Verify: `loki verify run-1`
```
- **Verdict**: one of VERIFIED, NOT PROVEN, ALREADY_SATISFIED, SPEC_CONFLICT or
  FAILED.
- What a VERIFIED run also had to pass, and where the receipt says it: the change edits no file that decides how the tests
  run (`protected_files` lists them; a person accepts them); the base commit's copy of every test it edited still passes, or
  the task asks for the new behavior; a test it wrote counts as proof only when it failed on the base commit on an assertion,
  also with a stand-in for every name the change adds (`fail_before` gives the reason of each: assertion, missing name, crash or
  timeout); and the same checks pass on
  the change merged with its target as it is now (`merge_check` names both commits and says what voids the label).
- **NOT PROVEN**: everything the run did not check, comma-joined. Never
  empty by omission: a check that was skipped or deferred is always listed
  here, not silently dropped. A flaky test found during verify appears as a
  separate `; flaky ...` clause on the same line.
- **Cost**: the provider-reported dollar figure and token count. When the
  provider does not report cost, this line reads `not measured` instead of
  `$0.00`; a missing cost is never rendered as free. The one exception is the
  CLI invoker (LOKI_E10_INVOKER=cli, which the first-run gate's stub uses): it
  has no dollar figure to report, so the run records 0 with the source marker
  `cli-invoker-unmetered` in the cost event, the receipt (`cost.source`) and
  the efficiency record, shows `$0.00 (...; CLI invoker records no cost)`, and
  adds `cost unmetered (CLI invoker; recorded as 0)` to NOT PROVEN. The cost
  fields are never null on such a run.
- **Time**: total wall time, then each stage's own duration in parentheses.

This formatter (`loki-ts/src/engine10/output.ts`, `formatSummary`) is
called by the supervisor at the end of every run, so a real `loki "<task>"`
or `loki <issue-ref>` run prints this block on completion. The block above
is that function's real output, not a mockup.

## Triggers without a cloud

Both run on your own GitHub Actions minutes; there is no hosted service.

- Label an issue, get a pull request. Save this as `.github/workflows/loki.yml` in your repository:

```yaml
name: Loki
on:
  issues:
    types: [labeled]
jobs:
  loki:
    permissions:
      contents: write
      pull-requests: write
      issues: write
      statuses: write
    uses: asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@v13.123.0
    with:
      version: '13.123.0'
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

  Then, once per repository: add the `ANTHROPIC_API_KEY` secret (Settings > Secrets and variables > Actions), turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General > Workflow permissions; it is off by default on a new repository), and create a label named `loki`. `loki github setup` in your checkout does these three and writes this caller as `.github/workflows/loki-issue-to-pr.yml` (it writes none when a workflow there already calls the Loki workflow; `--dry-run` prints each step and changes nothing); commit and push the file to the default branch. Put that label on an issue. Loki runs `loki owner/repo#N --no-pr` and you get:
  - one pull request for the issue, on a branch `loki/issue-<number>-<run id>-<run attempt>`, whose body is the evidence receipt. The title carries the result when it is not VERIFIED, and only a VERIFIED result says "Resolves #N". A large issue that Loki splits into slices gets no pull request from this workflow: the comment lists the slices and their results and says that no single pull request was opened.
  - one comment on the issue: the result label (VERIFIED, NOT PROVEN, ...), how many checks passed outside the model and how many items are not proven, the cost, the receipt digest and the link to the pull request and the run log.
  - if the secret or the setting is missing, the same comment says which one and where to set it. The job must grant the four permissions above: a called workflow cannot raise them.
  - the commit status `loki/receipt` on the pushed commit, set only when that commit's tree is the tree the receipt measured: success for VERIFIED, failure otherwise. A branch rule can require it (`loki github protect`). When the trees differ or the status is refused, the comment says so and the pull request still opens.

  Put the label on again (remove it, add it back) to run again: the new run opens a new pull request on a new branch, and its body and the comment link the earlier open Loki pull request for you to close. Loki never closes, edits or deletes a pull request or branch. The comment is edited in place. The agent job holds a read-only token; a separate job that runs no agent applies its patch and opens the pull request. A change that touches `.github/workflows/` cannot be pushed with the workflow token; the comment says so. GitHub documents that events made with the workflow token do not start other workflows, so a pull request this workflow opens does not start your `pull_request` CI by itself. Keep the tag (`@v<release>`) and `with: version:` (the loki-mode npm version, an exact release) the same; `with: label:` changes the label. The workflow is checked offline (its own scripts against a local mirror with a stub model and a stub `gh`); it has not yet been run on GitHub. [docs/examples/loki-issue-to-pr.yml.example](../examples/loki-issue-to-pr.yml.example) adds the `/loki` comment trigger, a manual trigger and the `/loki fix`, `/loki explain` and `/loki reseal` pull request commands.
- Nightly: add a workflow in `.github/workflows/`. Its `schedule:` trigger runs `loki start owner/repo --label loki`, one run and one pull request per labelled open issue:

```yaml
on:
  schedule:
    - cron: '17 3 * * *'   # nightly, 03:17 UTC
# ...
      - run: loki start "${GITHUB_REPOSITORY}" --label loki
```

`loki start owner/repo --label <label>` is the command for many issues at once: each issue in its own worktree, one shared dollar cap, one pull request per issue, three at a time (`LOKI_START_PARALLEL` changes that). Its digest ends with one line: how many issues ended with checks passed and a pull request to review, the dollars in all, and dollars per such pull request. With no terminal it does not ask before it starts: the label is the consent. `loki backlog`, described next, is the older form with a deterministic triage step; `loki start --label` runs every matching issue. `loki backlog` also takes `--all`, `--issues 1,2,3` and `--dry-run`, and `jira:PROJ` or `linear:TEAM` in place of `owner/repo` to work a Jira project or Linear team the same way (see [Jira and Linear intake](../trackers.md)). Either job runs the agent and a write token together, so label only issues you trust.

While it runs, `loki backlog` prints one line per state change (queued, running with the path of that issue's log, the result) and a short line every two minutes naming what is still running (`LOKI_BACKLOG_HEARTBEAT_S` changes the interval, `0` turns it off). Each run's own output goes to its log under `<checkout>-backlog/logs`, never to the terminal. At the end it prints one row per issue (cost, time, result and its pull request) and one `Total:` line: issues done, not done, pull requests, cost and time. An issue that ended in more than one pull request says how many and why. Ctrl-C or a job time limit (SIGTERM) stops the runs and still prints the rows and the total (exit 130). Receipts of a finished run are kept under `<checkout>-backlog/receipts`.

Before anything runs, `loki backlog` triages every issue into one of three classes, each printed with a one-line reason (`--dry-run` prints only this and launches nothing):

- `implement`: a concrete target (a file, function, value or expected result), or a large issue. Only these run. Large has one definition, the same one `loki start owner/repo#N` uses: an epic label (`epic`, `umbrella`, `tracking` or `meta`), or at least two of 4 or more solution parts, 4 or more acceptance criteria, and both a backend and a frontend named. A large issue runs as one whole-issue run on Sonnet and stronger models (the reason says `runs as one run`). On a run that implements on Haiku, and with `LOKI_ISSUE_WHOLE_FIRST=0`, it is split up front into slices that each run on their own (the reason then says `runs split into slices`). Slices that do not depend on each other run at the same time (up to 4; `LOKI_EPIC_PARALLEL=1` runs them one at a time), and a slice that fails or reports a spec conflict skips only the slices built on it. The issue normally ends in one pull request, with one commit per slice. A slice that conflicts and cannot be resolved, with the slices built on it, opens its own pull request; a refused push or a combined diff over `LOKI_SPLIT_ONE_PR_MAX_FILES` files (default 150) opens one pull request per slice instead, and the summary row says how many and why (`LOKI_SPLIT_ONE_PR=0` always opens one per slice).
- `spec`: vague (no concrete target named). Loki drafts `.loki/specs/<slug>.md` with `loki plan --spec`, runs nothing, and prints `loki start --spec .loki/specs/<slug>.md` to run after you edit or approve it.
- `human`: the issue touches secrets, production or a destructive operation. Never run headless; listed with the reason. Repos without tests, UI work and infra work still run: Loki writes its own tests and verifies once at the end.

The rules are deterministic (issue text, labels and the repo test map); no model call decides a class. A run records its class and reason in the run events, the receipt (`triage`) and a `Triage:` line in the PR body. Overrides: the label `loki:implement`, `loki:spec` or `loki:human` forces that class for one issue; `LOKI_TRIAGE=0` turns the router off and runs every issue. Routing happens only in `loki backlog`. A direct `loki "<goal>"` or `loki start owner/repo#N` never stops or refuses because of triage: when the rules read it as `spec` or `human` it records the class and reason in the run events and the receipt, then runs exactly as before. What a request leaves open is asked by the run's understand call instead (see `LOKI_E10_INTAKE_ASK`).

## Branch rules and Claude Ship

`loki start` sets the commit status `loki/receipt` on the head of the pull request it opens: green only when the run sealed VERIFIED, red otherwise. (Also on the one combined pull request of a split issue: green only when every slice is in it. Not yet on the pull request the label-to-PR workflow opens; there, `/loki reseal` sets it.) To make "verified" a merge condition, require the status check `loki/receipt` in a branch rule. The status belongs to one commit: when a person or an agent pushes to the pull request later, the new head has no `loki/receipt` until it is verified again (`/loki reseal` in the workflow). Loki never approves and never merges.

If your organization uses Claude Ship (Team and Enterprise plans): Loki opens a VERIFIED pull request ready for review under your own login and anything else as a draft. Code Review and PR Steward follow their own rules for which pull requests they pick up; both skip drafts by default. Commits another agent pushes to the pull request are not covered by Loki's receipt, and the status shows that. A Claude Approvals condition cannot read other checks, so require `loki/receipt` and `Claude Approvals` side by side in GitHub.

After the pull request is open, Loki answers what happens on it through `loki address <owner/repo#N> --post` (and `loki issues watch` runs that by itself): a review thread, a review summary, a plain comment from a user with write access, a failing check on the head commit, and a conflict with the base branch. Each gets one run on the branch and lands only with its own VERIFIED receipt; the new head then carries `loki/receipt` in the state the old head had. Where PR Steward watches a pull request (label `claude-pr-steward-watching`), `loki issues watch` steps aside.

## Verified mode

`loki start <task> --verified` tells Loki to keep working when a run would stop at NOT PROVEN. After the first seal reading, each closure round re-checks, or runs one more session on exactly the items that held the label (for example "no test shown to fail on the base commit and pass on the change"), then verifies and reads the label again. A round that closes nothing is undone and ends the loop, so the result is never worse than the NOT PROVEN it started from. When something only a person can close is open (an open choice in the issue, a missing test runner), no round runs: it is disclosed, and the receipt says that is why. Rounds stop at your bounds when you set them: `LOKI_VERIFIED_ROUNDS`, `LOKI_VERIFIED_MAX_S`, `LOKI_VERIFIED_MAX_USD`, `LOKI_VERIFIED_MAX_TOKENS`. The receipt lists every round under `verified_mode.rounds`.

## NOT PROVEN

NOT PROVEN lists what a run did not verify, so a passing run is never read
as more thorough than it was. One entry is unconditional, written by Seal
every time:

- **The deep checks**: `full suite, app boot, security scan`.
  They are deferred to a separate deep-verify pass, so Seal always lists
  all three at seal time. The deep pass starts no model session: the one
  review of a run is the cross-review before Seal.

Seal also adds an entry whenever it applies, for example: `cost not
measured (no iteration ids recorded)`, `kill blocking not enforced` for
any provider other than claude, `worker killed by the supervisor backstop
(cap plus grace)`, `event log modified outside the engine`, a flaky test,
a reverted test edit, a model override a non-claude provider could not
honor, a task source the intake step did not record, an uncomputable
diff, an individual check that did not run, or a failed receipt signature.
The Cost line above separately reads `not measured` (never `$0.00`)
whenever the provider reported no dollar figure.

## Receipts

A run writes `.loki/runs/<run-id>/receipt.json` and a matching
`receipt.md`. The JSON receipt's `receipt_sha256` hashes the canonical JSON
without the `verification` block, so verifying a receipt never has to trust
its own signature field to compute the hash it is checking.

`loki verify [run-id]` re-hashes the receipt and checks its signature. A
receipt with no signing key configured (or a key that failed to load) reads
`UNSIGNED` and is never presented as attested; a signed receipt reads
`SIGNED (kid ...)`.

## Provider table

| Provider | Cost measured | Spend cap enforced | Guardrail scan | Kill blocking enforced |
|----------|---------------|--------------------|----------------|------------------------|
| claude   | yes (provider-reported) | yes | native | yes |
| opencode | estimated from the tokens it reports | no; wall clock limit still applies | yes | no |

Claude Code is the default and the only Tier-1 provider. It runs through the
`claude` CLI, or, for API-key users, through the Anthropic Agent SDK
(`@anthropic-ai/claude-agent-sdk`) with `ANTHROPIC_API_KEY`; both are
`--provider claude`. opencode is the optional model-agnostic provider. Select
one with `--provider <name>` or `LOKI_PROVIDER`. cline and aider
were removed.

### Guardrails on non-Claude providers

With opencode, engine10 enforces the wall-clock limit
and `BUDGET_LIMIT` (for example `BUDGET_LIMIT=5 loki start prd.md`) by killing
the process group. After each iteration it scans the diff and reverts and
fails the iteration on mass deletion of tracked files, `.git/config` changes,
new git hooks, and symlinks or paths outside the project (a `guard.violation`
event). opencode has no sandbox flag; its container is the boundary. The scan is post-hoc rather than
inline, so receipts still list `kill blocking not enforced` for opencode.

For opencode, a run's cost comes from the tokens opencode reports for each step:
opencode's own dollars when it gives them, else the tokens at Loki's price table
(marked estimated), else `not measured` for a model with no known price. The NOT PROVEN line
adds the literal entry `kill blocking not enforced`
(`loki-ts/src/engine10/stages/seal.ts`). opencode is a supported
engine10 provider (`loki-ts/src/runner/provider_opencode.ts`): install it with
`npm install -g opencode-ai` and select it with `--provider opencode`. opencode
has no sandbox of its own, so each of its sessions runs in a container and
Docker must be running: the session sees the repository, not your home folder or
your deploy, registry or GitHub logins, and can reach only its model's endpoint
and the public package registries. Without Docker the run is refused with one
line. Name the model with `--model provider/model` and export that provider's
key; an endpoint of your own is `provider.<id>.options.baseURL` in
`~/.config/opencode/opencode.json`. It runs
`opencode run --auto` non-interactively, takes a `provider/model` id from
`LOKI_OPENCODE_MODEL` (for example `openrouter/deepseek/deepseek-v3.2`; unset
uses the default model of your opencode config), passes extra flags from `LOKI_OPENCODE_FLAGS`,
and honors `LOKI_OPENCODE_CLI` for the binary path. `LOKI_HOST_GUARD=1` is
incompatible with opencode.

#### opencode with OpenRouter

opencode reads `OPENROUTER_API_KEY` from the environment (or stores it once
with `opencode auth login`, choosing OpenRouter). With the key set,
`opencode models openrouter` lists the OpenRouter models as
`openrouter/<vendor>/<model>`; without it opencode reports
`Provider not found: openrouter`. Loki passes the key through unchanged and
runs `opencode run --auto -m <model> --format json <prompt>`:

```
export OPENROUTER_API_KEY=sk-or-...
loki start --provider opencode --model openrouter/deepseek/deepseek-v3.2 ./prd.md
LOKI_OPENCODE_MODEL=openrouter/<vendor>/<model> loki start --provider opencode ./prd.md
```

With `--provider opencode`, any `--model` value (including `openrouter/...`)
becomes opencode's `-m` model.

### Model routes and local models

To run OpenRouter or a local model through the Claude harness, so every
Tier-1 control (cost, kill blocking, receipts) still applies, set
`LOKI_MODEL_ROUTE=<kind>/<id>` before `loki start`, or pass
`--model <kind>/<id>` with `--provider claude` (the default).

```
LOKI_MODEL_ROUTE=ollama/qwen3-coder loki start prd.md
LOKI_MODEL_ROUTE=openrouter/deepseek/deepseek-v3.2 loki start "fix the login bug"
```

| Kind | Base URL | Token |
|------|----------|-------|
| `openrouter/<id>` | https://openrouter.ai/api | `OPENROUTER_API_KEY` |
| `ollama/<id>` | http://localhost:11434 | none |
| `lmstudio/<id>` | http://localhost:1234 | none |
| `llamacpp/<id>` | http://localhost:8080 | none |
| `vllm/<id>` | http://localhost:8000 | none |
| `custom/<id>` | `LOKI_MODEL_BASE_URL` (required) | `LOKI_MODEL_API_KEY` (optional) |

A route spec in `LOKI_MODEL_OVERRIDE` works too. The route environment
applies to the Claude child process only; the token is never exported into
your shell, put on a command line, or logged. Plain Claude ids (`opus`,
`sonnet`, `claude-*`) behave as before.

`loki models` lists the routes. `loki models --local` probes Ollama, LM
Studio, llama.cpp and vLLM on their default ports (1s timeout each) and prints
ready-to-paste values. Both accept `--json`.

## Which model does what

A run prints its model policy when it starts, and the receipt carries it: the
models the build may use, weakest first, the model that decides what happens after
a failed check, and the checker's own models. Without a policy of yours the build
starts on Sonnet and may move to Opus. Solving with such a move is not measured yet.

Set your own in `loki.yaml`, per adapter:

```yaml
model_policy:
  claude:
    build: [haiku, sonnet, opus]   # starts on haiku, moves up when work stalls
    what-next: [opus]
  opencode:
    build: [openrouter/z-ai/glm-4.6, openrouter/deepseek/deepseek-v3.2]
```

The roles are `build`, `what-next`, `proof-session`, `blind-writer` and
`line-mapping`. `what-next` and `line-mapping` are calls with no tools and take a
Claude model on every adapter. A role runs on the first model of its list; only the build moves
along it. List the weakest model first. An empty list, a model Loki does not know or
an unknown role stops the run before it starts, and so does a model on the command
line that the list does not allow. `LOKI_MAX_TIER` still bounds the list. The policy
is read once, at the start: a run that edits `loki.yaml` does not change its own.
`loki start --dry-run` prints it without starting anything.

### After a failed check

A model reads the evidence and picks the next step: send the work back, try another
approach, move to the next allowed model, ask you, or stop. When it gives no usable
answer the rule decides: go on while the work moves, move to the next allowed model
when the same checks fail the same way or a round changes nothing, else stop. The
record says when the rule decided. A round without progress never ends the run by
itself, but a step that moved nothing is not tried again until something moves.
`loki status` lists each decision with its reason, and so does the run page of the Hub.

When the build moves to a stronger model, the receipt lists the move, its reason and
what the build cost on each side. When no stronger model is allowed, the run stops
and says which model stalled.

The builder gets the failures of its own tests, regressions, lint and type errors,
reviewer findings, and the text of a line that is not shown yet. It is not given the
tests an independent session wrote, or their output: it reads that an independent
check failed, and for which line. Those tests, the proof script and what they printed
are kept in `~/.loki/blind`, a folder only your user can open and no build session may
read, and the run's folder names the place. You can open them there. One setting shares
the tests on purpose: `LOKI_E10_WALL_CONCURRENT=0` writes them before the build starts.

### The checker's own models

The session that writes the proof, the session that writes tests without seeing the
change, and the reading that says which line is shown run on one fixed model
(`checker_models` in `providers/model_catalog.json`), whatever model builds. You can
name another with `--test-model`, `--review-model` or `loki.yaml`; the receipt then
says so. On a gateway, a cloud or another adapter the site's own model is used, and
the receipt says "checker model not calibrated". The reading of the lines is made up
to three times with the lines in another order each time, and the majority decides.

### Advisor

The advisor tool needs `LOKI_ADVISOR=1`, and Claude Code 2.1.293 or
later. It is unavailable when the provider is not claude, when
`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY` is
set, when `ANTHROPIC_BASE_URL` points at a non-Anthropic host, when
`LOKI_ROUTER_ADVISOR=off`, or after a session reports an advisor tool error
(remembered for the rest of the run). A run never fails for it, and it never changes
the model that builds.

### Pricing

Haiku 5.5 is priced on its exact model id: $0.10 in and $0.50 out per MTok
for prompts up to 100K tokens, and $0.50 in and $2.50 out over 100K, with
the cache rates in `loki-ts/data/model-pricing.json`. The `haiku` family
alias row in that file is still the Haiku 4.5 price of $1 and $5, because
the exact-id key is matched first (`loki-ts/src/runner/budget.ts`).

### What you see

In 11.2.0 the receipt carries a `route` block (initial decision, each
escalation with its trigger, advisor availability and the share of requests
above 100K), and `loki doctor` prints an advisor line. The executor and any
fallback reason are also printed on the start line.

## After the flip

D48 made v10 the default for `loki start`, `loki "<task>"`,
`loki owner/repo#N` and `loki quick "<task>"`. 11.0.0 removed `loki legacy`
(it exits 2 with a removal message). From 11.4.0 PRD-file starts, flag-first
calls, one-word briefs and the opencode provider run on Loki 10 (see Routing).
The previous bash loop was removed; there is one engine. The marked
line near the top of this file and of README.md's Loki 10 section records the
current state.
