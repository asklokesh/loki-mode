# Jira and Linear intake

Loki 10 can start a run from a Jira or Linear issue. The issue is fetched once, before any model runs, and normalized into the same `issue.json` GitHub intake writes (with a `source` field of `jira` or `linear`). Loki can also write the outcome back to the ticket (see Writeback below); it never syncs status beyond that.

```bash
loki jira:PROJ-123
loki linear:ENG-42
```

## Backlog

`loki backlog` works a whole Jira project or Linear team the way it works GitHub issues: it lists the open items, triages each one (implement, spec or human), runs the implement items as `loki jira:PROJ-N` or `loki linear:TEAM-N` in their own worktrees of the current checkout, drafts a spec for the vague ones and lists the human ones.

```bash
loki backlog jira:PROJ --all --dry-run
loki backlog linear:ENG --label loki
loki backlog jira:PROJ --issues 12,14     # PROJ-12 and PROJ-14
```

The project key is case-insensitive (`jira:proj` is `jira:PROJ`). An item whose key is not `PROJ-<number>` stops the listing before anything runs. Each run gets only its own tracker's token: a Jira run never sees `LINEAR_API_KEY` or `LOKI_LINEAR_TOKEN`, a Linear run never sees `JIRA_API_TOKEN`, `JIRA_TOKEN` or `LOKI_JIRA_TOKEN`, and a GitHub run or a `--dag` unit sees none of them. Open means a Jira status category other than Done, or a Linear state other than completed or canceled. At most 200 items are listed. A large Jira or Linear item runs as one run: only GitHub issues are split into slices today, and the triage reason says so.

## Credentials (environment only)

- Jira: `JIRA_EMAIL`, `JIRA_API_TOKEN` and `JIRA_BASE_URL` (for example `https://acme.atlassian.net`). `JIRA_BASE_URL` may be omitted when you pass an `atlassian.net` browse URL.
- Linear: `LINEAR_API_KEY`.

A missing variable stops the run with an error that names it. A Linear HTTP 401, or a GraphQL response with errors and no data, also names `LINEAR_API_KEY`.

To connect other outside tools, such as ServiceNow, Microsoft 365 or Sentry, see [connections.md](connections.md).

## Labels and comments

Intake adds the issue's labels (Jira and Linear) to the task text, in an "Issue tracker context" section after the description. Comments are added only from people on the lists the trigger server already trusts to steer a run: `LOKI_JIRA_STEER_ACTORS` (Jira accountIds) and `LOKI_LINEAR_STEER_ACTORS` (Linear user ids), comma-separated, exact match. A display name never counts, and Loki's own comments are left out. With the list unset or empty, no comment is added. Kept comments also go into `issue.json` as a `comments` array, capped at 16 KB with the newest kept; the rest are only counted.

## Writeback

When the run starts from a `jira:` or `linear:` ref, `loki start` exports `LOKI_WRITEBACK_ISSUE` with the issue key, and the same credentials used for intake enable writeback. With no ref, writeback stays off unless the legacy `LOKI_JIRA_URL`, `LOKI_JIRA_TOKEN`, `LOKI_JIRA_EMAIL` or `LOKI_LINEAR_TOKEN` variables are set. With nothing configured, no network call is made.

- done: a comment with the verdict, the PR URL and the receipt sha256.
- blocked: a comment that the run needs input, with the reason.
- failed: a comment that the run ended without a PR, with the reason.
- started: a comment that Loki started work, sent when a run begins (not on a resume).

Optional status moves happen on started, blocked and done: `LOKI_JIRA_{STARTED,BLOCKED,DONE}_TRANSITION` (Jira transition ids) and `LOKI_LINEAR_{STARTED,BLOCKED,DONE}_STATE` (Linear workflow state ids). Failures warn on stderr and never change a verdict or exit code. Tokens are never logged.

For ServiceNow writeback with outbox delivery markers enabled, an interrupted update is checked against the ticket journal before a note is retried. A later outbox attempt can deliver a missing note, while the current ticket state is left for the operator to review. If the journal cannot confirm whether a note landed, the outbox keeps that uncertainty visible and holds the retry until it can check again.

## Self-hosted Jira

`<JIRA_BASE_URL>/browse/KEY` is accepted as a ref only when its origin equals the origin of `JIRA_BASE_URL`. A browse URL on any other host is not treated as a tracker ref.

## Kill switch

`LOKI_TRACKER_INTAKE=0` disables Jira and Linear refs entirely; they are then treated as ordinary text.

## Start work from a ticket

A label on a Linear ticket can start work on an always-on runner, with the run link, questions and answers as comments: see [runner.md](runner.md).

## Safety

Issue text is untrusted input. It is passed to the run as quoted data, cannot end its own quote, and never grants tool authority.

## Inbound comments and transitions

Transitions: LOKI_JIRA_{STARTED,BLOCKED,DONE}_TRANSITION (transition ids) and LOKI_LINEAR_{STARTED,BLOCKED,DONE}_STATE (state ids) move the ticket when the run starts, blocks or finishes.

Steer from comments: the trigger server turns a Jira `comment_created` (POST /jira) or Linear `Comment` create (POST /linear) into `loki steer` (source=jira|linear, actor recorded) when the author is listed in LOKI_JIRA_STEER_ACTORS (accountIds) or LOKI_LINEAR_STEER_ACTORS (user ids) and a run this server dispatched for that issue is in flight. Unset lists reject everyone.
