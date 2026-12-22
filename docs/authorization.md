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
| `owner` | `runs:read`, `runs:write`, `org:read`, `work:start`, `org:admin` |
| `admin` | `runs:read`, `runs:write`, `org:read`, `work:start`, `org:admin` |
| `operator` | `runs:read`, `runs:write`, `org:read`, `work:start` |
| `member` | `runs:read`, `runs:write`, `org:read` |
| `viewer` | `runs:read`, `org:read` |
| `worker`, `intake`, `provisioner` | service tokens only: `queue:work` and `queue:stats`; `queue:enqueue`; `org:provision` |

An organisation `owner` and `admin` have the same rights, except that only the Hub's owner makes or changes an `owner`. `machine` is never granted to a role; only the owner token has it.
A token's scopes are always intersected with its role's at the moment of the request.

| Scope | Allows |
|---|---|
| `runs:read` | list the organisation's runs, work, changes and queue items; read one run, its events and its live stream; the live stream of all its runs. For a finished run whose source is a checkout on the Control Plane's machine, the run also carries `diff_stat`: the changed file paths and their added and removed line counts, read from that checkout |
| `runs:write` | answer a blocked question of a run of its organisation whose source is a repository on the Control Plane's machine |
| `work:start` | on a Hub other machines reach: start work for the organisation's repositories (it goes to the work queue) and cancel its queue items. On a loopback Hub a start is a process of that machine, so it stays the owner's |
| `org:read` | `GET /v1/whoami`, `GET /v1/org/members`, `GET /v1/org/endpoints`, `DELETE /v1/session` (sign out). On a Hub other machines reach, a signed-in person also asks what their organisation knows (`/v1/knowledge`, `/v1/knowledge/mcp`); who may read each source is decided there ([ARCHITECTURE.md](ARCHITECTURE.md#organisation-knowledge)) |
| `org:admin` | the organisation's audit rows (`GET /v1/audit`, `/v1/audit/export`, `/v1/audit/streams`), its tokens (never a token or its hash), giving and taking roles (`PUT` and `DELETE /v1/org/members/<person>`), and its retention, spend caps and model endpoints |
| `org:provision` | `/scim/v2`, nothing else |
| `machine` | shipping runs (`POST /v1/ingest`, `/v1/import`: runs reach the store only through the owner token in this release), `/v1/tenancy`, the sign-in and audit stream settings (they name a file or an address of the Hub's machine), and everything that spans organisations or acts on this machine: stats, cost, fleet, Ask, workspace, settings, memory, starting runs on this machine, removing runs, service restart and stop, and a run's artifacts, stop, retry, resume and verify (these find the run's checkout on this machine by its source id, which an ingesting client chooses) |

## Which route needs which scope

Each route's scope is declared once, in `ROUTE_SCOPES` in `packages/control-plane/src/server/auth.ts`. A route that is not declared there is
refused to every scoped token (403, `code: scope_undeclared`) and allowed to the owner, so a new route is closed to tokens until someone
decides its scope. A token without the route's scope gets 403 with `code: scope_missing`. A route that names one run of another
organisation answers the same 404 (`code: run_not_found`) as a run that does not exist.

A run belongs to an organisation when its `origin_repo` is one of the organisation's project repositories (full `owner/repo` only); see
[authentication.md](authentication.md).

## Not implemented

- Permissions per team: a group from the identity provider can give a role; a team made by hand grants nothing.
- Per-organisation versions of the `machine` views (a viewer cannot see their organisation's stats or cost yet).
- An HTTP API to create organisations or tokens; use `loki enterprise`.

## Known limits

An unauthenticated caller can tell whether any API token exists, because `/health` changes once one does.
Repository names are compared case-insensitively in two places (access and removal), which matches GitHub but not a host whose names are
case-sensitive. A single answer file for a run under another source id is still read by `loki answer` (the strict reader applies only when
several exist). There is no command to delete a user; a user row removed by hand leaves that user's tokens working until they are revoked.

## See also

- [authentication.md](authentication.md)
- [audit-logging.md](audit-logging.md)
