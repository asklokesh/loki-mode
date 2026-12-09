# Authorization

What an API token of the Loki Control Plane may do. How a request authenticates, how tokens are created and revoked, and what is not
implemented (OIDC login, SCIM) are in [authentication.md](authentication.md).

Everything on this page applies only when the Control Plane runs with `LOKI_TENANCY=1`. With the switch off there are no roles or scopes: the
`LOKI_CONTROL_TOKEN` holder (or, with no token set, anyone on 127.0.0.1) can do everything, as before.

Earlier versions of this page described the roles of the removed classic dashboard server (admin, operator, viewer, auditor, the `control`,
`write`, `read` and `audit` scopes, OIDC role mapping and `.loki/config.yaml` role settings). None of that exists any more.

## Who can do what

| Actor | How | Can |
|---|---|---|
| Owner | holds `LOKI_CONTROL_TOKEN` (or calls a server with no token) | everything, including `machine` |
| Organisation member | a user token: the user's role in the organisation, narrowed by the token's scopes | that organisation's runs, per the scopes below |
| Service | a service token: the token's own role, narrowed by its scopes | that organisation's runs, per the scopes below |

## Roles and scopes

| Role | Scopes it allows |
|---|---|
| `owner` | `runs:read`, `runs:write`, `org:read`, `org:admin` |
| `admin` | `runs:read`, `runs:write`, `org:read`, `org:admin` |
| `member` | `runs:read`, `runs:write`, `org:read` |
| `viewer` | `runs:read`, `org:read` |

An organisation `owner` and `admin` have the same rights in this release. `machine` is never granted to a role; only the owner token has it.
A token's scopes are always intersected with its role's at the moment of the request.

| Scope | Allows |
|---|---|
| `runs:read` | list the organisation's runs; read one run, its events and its live stream. For a finished run whose source is a checkout on the Control Plane's machine, the run also carries `diff_stat`: the changed file paths and their added and removed line counts, read from that checkout |
| `runs:write` | answer a blocked question of a run of its organisation whose source is a repository on the Control Plane's machine |
| `org:read` | `GET /v1/whoami`, `GET /v1/org/members` |
| `org:admin` | `GET /v1/org/tokens` (never the token or its hash) |
| `machine` | shipping runs (`POST /v1/ingest`, `/v1/import`: runs reach the store only through the owner token in this release), `/v1/changes`, `/v1/tenancy`, and everything that spans organisations or acts on this machine: stats, cost, fleet, `/v1/stream`, audit, Ask, workspace, settings, memory, starting runs, removing runs, service restart and stop, and a run's artifacts, stop, retry, resume and verify (these find the run's checkout on this machine by its source id, which an ingesting client chooses) |

## Which route needs which scope

Each route's scope is declared once, in `ROUTE_SCOPES` in `packages/control-plane/src/server/auth.ts`. A route that is not declared there is
refused to every scoped token (403, `code: scope_undeclared`) and allowed to the owner, so a new route is closed to tokens until someone
decides its scope. A token without the route's scope gets 403 with `code: scope_missing`. A route that names one run of another
organisation answers the same 404 (`code: run_not_found`) as a run that does not exist.

A run belongs to an organisation when its `origin_repo` is one of the organisation's project repositories (full `owner/repo` only); see
[authentication.md](authentication.md).

## Not implemented

- Mapping identity provider groups to roles (there is no OIDC login).
- Permissions per team: teams are recorded and grant nothing.
- Per-organisation versions of the `machine` views (a viewer cannot see their organisation's stats or cost yet).
- An HTTP API to manage organisations, members or tokens; use `loki enterprise` (with `LOKI_TENANCY=1`) or `loki control tenancy`.

## Known limits

An unauthenticated caller can tell whether any API token exists, because `/health` and the legacy `/api` routes change once one does.
Repository names are compared case-insensitively in two places (access and removal), which matches GitHub but not a host whose names are
case-sensitive. A single answer file for a run under another source id is still read by `loki answer` (the strict reader applies only when
several exist). There is no command to delete a user; a user row removed by hand leaves that user's tokens working until they are revoked.

## See also

- [authentication.md](authentication.md)
- [audit-logging.md](audit-logging.md)
