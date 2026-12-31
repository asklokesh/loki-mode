# Authorization

What a signed-in person or an API token may do in the Loki Hub. How people sign in and how tokens are created and revoked are in
[authentication.md](authentication.md).

With `LOKI_TENANCY=0` there are no roles or scopes: the
holder of the owner token can do everything, and nobody else can do anything ([authentication.md](authentication.md), "The owner token").

## Who can do what

| Actor | How | Can |
|---|---|---|
| Owner | holds the owner token | everything, including `machine` |
| Organisation member | a sign-in, or a user token: the person's role in the organisation, narrowed by the token's scopes | that organisation's records, per the scopes below |
| Service | a service token: the token's own role, narrowed by its scopes | that organisation's runs, per the scopes below |

## Roles and scopes

| Role | Scopes it allows |
|---|---|
| `owner` | `runs:read`, `runs:write`, `org:read`, `work:start`, `org:admin`, `fleet:stop` |
| `admin` | `runs:read`, `runs:write`, `org:read`, `work:start`, `org:admin`, `fleet:stop` |
| `operator` | `runs:read`, `runs:write`, `org:read`, `work:start`, `fleet:stop` |
| `member` | `runs:read`, `runs:write`, `org:read` |
| `viewer` | `runs:read`, `org:read` |
| `worker`, `intake`, `provisioner` | service tokens only: `queue:work` and `queue:stats`; `queue:enqueue`; `org:provision` |

An organisation `owner` and `admin` have the same rights, except that only the Hub's owner makes or changes an `owner`. `machine` is never granted to a role; only the owner token has it.
A token's scopes are always intersected with its role's at the moment of the request.

| Scope | Allows |
|---|---|
| `runs:read` | list the organisation's runs, work, changes and queue items; read one run, its events and its live stream; the live stream of all its runs; the figures of its own organisation, and of the company for a person with a role there. For a finished run whose source is a checkout on the Control Plane's machine, the run also carries `diff_stat`: the changed file paths and their added and removed line counts, read from that checkout |
| `runs:write` | answer the question a run of its organisation is stopped on, choose between two answers, and give a running one a direction. The run is on the Control Plane's machine, or on a runner when the Hub hands out work |
| `work:start` | on a Hub other machines reach: start work for the organisation's repositories (it goes to the work queue) and cancel its queue items. On a loopback Hub a start is a process of that machine, so it stays the owner's |
| `fleet:stop` | stop a run, a goal or work across the person's own organisation. This requires access to the whole organisation. Lifting a stop requires a person with `org:admin` or the Hub owner. Only the Hub owner can stop everything |
| `org:read` | `GET /v1/whoami`, `GET /v1/org/members`, `GET /v1/org/endpoints`, `GET /v1/sessions` and `DELETE /v1/sessions/<id>` (their own sign-ins, sign out). On a Hub other machines reach, a signed-in person also asks what their organisation knows (`/v1/knowledge`, `/v1/knowledge/mcp`); who may read each source is decided there ([ARCHITECTURE.md](ARCHITECTURE.md#organisation-knowledge)) |
| `org:admin` | the organisation's audit rows (`GET /v1/audit`, `/v1/audit/export`, `/v1/audit/streams`), where its data goes (`GET /v1/org/places`), its tokens (never a token or its hash), giving and taking roles (`PUT` and `DELETE /v1/org/members/<person>`), and its retention, spend caps and model endpoints |
| `org:provision` | `/scim/v2`, nothing else |
| `machine` | shipping runs (`POST /v1/ingest`, `/v1/import`: runs reach the store only through the owner token in this release), `/v1/tenancy`, pinning an organisation's region (`PUT /v1/org/region`), the sign-in and audit stream settings (they name a file or an address of the Hub's machine), and everything that spans organisations or acts on this machine: cost snapshot and timeline, metrics, Ask, workspace, settings, memory, starting runs on this machine, removing runs, service restart and stop, and a run's artifacts, stop, retry and resume (these find the run's checkout on this machine by its source id, which an ingesting client chooses) |

## Company, organisation, team, repository

| Level | Who has it | What they see |
|---|---|---|
| Company | `loki enterprise company member <company> <person> --role admin` or `viewer` | the runs, work, changes and figures of every organisation in the company, read only (`?org=<id>` on `/v1/runs`, `/v1/work` and `/v1/changes`). An admin also says who else reads it. Never an organisation's facts, members, settings or audit rows, and never a write |
| Organisation | every member, as their role allows | everything of their organisation. This is what a member has when nothing narrower is set |
| Team | `loki enterprise scope <org> <person> --team <team>` | the repositories the team has now |
| Repository | `loki enterprise scope <org> <person> --repo owner/repo` | that repository |

- The Hub's owner makes a company and puts organisations in it (`loki enterprise company create`, `company org`). An organisation is in one company at
  most. A company holds no record of its own.
- A person held to teams or repositories keeps their role for those repositories only: runs, work, what waits on a person, changes, the live stream, starting and cancelling
  work, and what is known. Any route that spans the organisation answers 403 with `code: whole_organisation`, and they have no company role meanwhile.
- A team that is deleted, or a repository that leaves the organisation, takes the access away. It never widens. `--whole` gives the organisation back.
- No fact crosses from one organisation to another, whatever a person's role in the company.

## When access is taken away

- Removing a member, or a SCIM deactivation, cancels the open queue work they asked for or were running. What cannot be cancelled is held, its runner is
  refused from then on, and the removal names it. Their tokens, sessions, devices, notice channels and chat link are removed. The command line and
  `DELETE /v1/org/members/<person>` (`remains`) also list what stays, such as standing rules and scheduled jobs they set up.
- A lower role, removal from the organisation or a group, a narrower list of repositories, or a repository leaving a team or the organisation withdraws
  what that person had agreed to before: queued work they asked for, approvals to repair or recover, and grants for local goals. Giving the permission back
  does not revive it. Queued work is held until a person who has the right now asks for it again. To approve a held person's repositories again, save
  their access under People in the Hub. That allows new goals only: a local goal submitted earlier is cancelled and submitted again.
- A repository removed from an organisation leaves its open queue items held. A runner that had one is refused from then on; work it already started on its
  machine is not stopped.
- At the first start on this version, every member other than the Hub's owner counts as having had permission withdrawn, because earlier versions kept no
  record of it. Ask again for work queued before the upgrade. Local goals and pair approvals made before the upgrade stay
  refused. An admin saves that access again under People, then the goal is submitted again (cancel the old item).

## Two people on one run

Anyone who may answer a run may also direct it, and each answer and each direction carries the name of the person who gave it.

- **Answers.** The first answer goes to the run. If somebody else answers differently before the run has taken it, it is taken back: both people see both
  answers on the run's page, and the run waits until one of them is chosen, by either of them or by anybody else who
  may answer. The same words from two people are one answer, and a person may change their own. Once the run has taken an answer, a later one is refused and says so.
- **Directions.** Loki reads one at a time, before its next plan or build session. For a run on a runner several may wait; the runner gets them within seconds
  and gives them to the run in the order they came. The run's feed says for each whether it was applied, and if not, why.
- Stopping a run after its current step, and the questions and directions of a long goal, stay with the owner of the Hub.

`GET /v1/runs/<source>/<run>/answers` lists the answers; `POST .../answer` with `{"choose": <id>}` chooses one.

## Which route needs which scope

Each route's scope is declared once, in `ROUTE_SCOPES` in `packages/control-plane/src/server/auth.ts`. A route that is not declared there is
refused to every scoped token (403, `code: scope_undeclared`) and allowed to the owner, so a new route is closed to tokens until someone
decides its scope. A token without the route's scope gets 403 with `code: scope_missing`. A route that names one run of another
organisation answers the same 404 (`code: run_not_found`) as a run that does not exist.

A run belongs to an organisation when its `origin_repo` is one of the organisation's project repositories (full `owner/repo` only); see
[authentication.md](authentication.md).

## Not implemented

- Holding a person to a team from the identity provider: a group there can give a role; which repositories a person is held to is set here.
- Per-organisation versions of the `machine` views (stats, fleet and per-repository cost are already filtered to the caller's organisation).
- An HTTP API to create tokens; use `loki enterprise`. The Hub's owner can also create organisations with `POST /v1/orgs`.

## Known limits

An unauthenticated caller can tell whether any API token exists, because `/health` changes once one does.
Repository names are compared case-insensitively in two places (access and removal), which matches GitHub but not a host whose names are
case-sensitive. A single answer file for a run under another source id is still read by `loki answer` (the strict reader applies only when
several exist). There is no command to delete a user; a user row removed by hand leaves that user's tokens working until they are revoked.

## See also

- [authentication.md](authentication.md)
- [audit-logging.md](audit-logging.md)
