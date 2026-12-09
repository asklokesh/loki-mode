# Authentication

How a request to the Loki Control Plane (`loki control serve`, `loki dashboard`, default port 47821) proves who it is. Roles, scopes and which
route needs which scope are in [authorization.md](authorization.md).

The classic Python dashboard server (port 57374, `/api/*`, `LOKI_ENTERPRISE_AUTH`, OIDC login) was removed in #677. Earlier versions of this page
described that server; none of it works today. See "What does not work" below.

## The owner token: LOKI_CONTROL_TOKEN

- With no `LOKI_CONTROL_TOKEN`, the Control Plane listens on 127.0.0.1 only and does not check who calls it. It refuses to listen on any other
  address unless a token is set (or `LOKI_CONTROL_ALLOW_INSECURE_BIND=1`, which prints a warning).
- With `LOKI_CONTROL_TOKEN` set, every `/v1/*` request needs `Authorization: Bearer <token>`; anything else is a 401. The comparison is
  constant time.
- The holder of this token is the owner of the Control Plane and can do everything, including what no role grants (see `machine` in
  [authorization.md](authorization.md)).

This is unchanged by tenancy.

## Tenancy: organisations, roles and scoped API tokens (off by default)

New in this release, off unless `LOKI_TENANCY=1` is set on the Control Plane process. With the switch off, nothing below is read and every
request is answered exactly as before. With the switch on and no token created yet, every request is also answered as before.

The store (the Control Plane's SQLite file, `~/.loki/control/control.db` by default, `LOKI_CONTROL_DB` or `--db` to change it) holds
organisations, teams, users, memberships with a role (owner, admin, member, viewer), projects with their repositories, and API tokens.

```bash
export LOKI_TENANCY=1
loki enterprise org create acme --name "Acme"
loki enterprise org repos acme --add acme/api,acme/web     # runs of these repositories belong to acme
loki enterprise user create alice --email alice@example.com
loki enterprise member add acme alice --role member
loki enterprise token create alice-laptop --org acme --user alice --expires 90
loki enterprise token create shipper --org acme --role member --scopes ingest   # a service token
loki enterprise token list [--org acme] [--all] [--json]
loki enterprise token revoke alice-laptop --org acme
```

`loki enterprise ...` with `LOKI_TENANCY=1` is the same as `loki control tenancy ...`. Both refuse (exit 2) when `LOKI_TENANCY` is not
set, so nothing writes the tenancy tables while the switch is off; both work with `LOKI_CONTROL=0`, because they only edit the store file. `loki control tenancy help` lists every command, including teams and
`member remove`. Without `LOKI_TENANCY=1`, `loki enterprise token` keeps its old behaviour: it writes `~/.loki/dashboard/tokens.json`, which
nothing reads.

Tokens:

- A token looks like `lkt_<12 hex id>_<43 character secret>`. It is printed once, by `token create`, and never again. The store keeps only the
  sha256 of the secret; the secret is compared in constant time. No token, secret or hash is written to a log, an event, an error body or an
  audit row, and `token list` never shows one.
- A user token takes its role from the user's membership at the moment of each request: demote the member and their tokens narrow at once;
  remove the membership and they are revoked (adding the user back does not revive them). A service token has a role of its own.
- `--scopes` narrows a token below its role; asking for more than the role allows is refused. `--expires N` makes it expire after N days.
  `token revoke` stops it at once and keeps the record: new requests get a 401, and a run's live stream opened with it ends at its next
  poll (about a second) without sending anything further. The same holds for expiry, demotion below `runs:read` and membership removal.
- A revoked, expired, unknown or malformed token is a bare 401 with no reason given.

Organisation isolation: a run belongs to an organisation when its `origin_repo` (the GitHub `owner/repo` recorded at run start) is one of the
organisation's project repositories. Only full `owner/repo` entries count; a short name such as `api` groups repositories in the UI but grants
nothing. A run with no `origin_repo` belongs to no organisation and only the owner sees it. A scoped token sees only its organisation's runs:
the run list is filtered, a run of another organisation answers the same 404 as a run that does not exist, and ingest is refused for a run of
another organisation, for a source that is a repository on the Control Plane's own machine, and for a source that already holds runs the
organisation did not ship. The first source a scoped token ships into is claimed for its organisation: another organisation cannot ship into it,
and the owner's own shipper is refused there too (423 `source_claimed`, recorded in the audit log) rather than landing on a row an organisation
owns. The shipper (live, `loki control backfill` and the dashboard import) treats that as not delivered: it prints "the Control Plane did not
store runs of this checkout" once, keeps the events, and ships them after the claim is released; `loki enterprise source list` shows claims, `loki enterprise source release <id>` drops a wrong one (and removes the runs a token shipped
there), and `loki enterprise source assign <id> <org>` gives a source to an organisation (one from before tenancy, or a released one; never a
checkout on the Control Plane's machine). A scoped token never gets a
run's diff stat, which is read from a checkout on the Control Plane's machine.

Audit: actions taken with a scoped token are recorded in the `actions` table (`GET /v1/audit`) with the actor `user:<id>@<org>` or
`service:<token name>@<org>`: every answer, every refused ingest, and the first batch of each new run it ships. Requests made as the owner are
recorded as before (`local`, and `http` for run removal).

With tenancy on, the legacy `/api/*` routes refuse any API token (403; they know nothing of organisations), and once a token exists
`/health` leaves out `install_path` for anyone but the owner, because the path helps compute a checkout's source id. `loki answer` reads an
answer only from this checkout's own source directory when answers for the run exist under several (it names the others); with the switch
off it reads them as before.

Set `LOKI_CONTROL_TOKEN` on any server other people can reach. With tenancy on and no owner token, a scoped token limits whoever presents it,
but a request with no token at all is still the owner; the server prints a warning at start, and it refuses to listen on anything but
127.0.0.1 in that state, even with `LOKI_CONTROL_ALLOW_INSECURE_BIND=1`.

Organisations and projects in the dashboard: with the switch off they come from `~/.loki/control/workspace.json`, as before. With it on they
come from the store when it holds any organisation (else from the file), and saving the workspace in the UI writes both the file and the store.
An organisation the UI no longer lists is kept in the store, and a save that would drop one of an organisation's `owner/repo` entries
is refused (409, naming them): repository access is removed with `loki enterprise org repos <org> --remove owner/repo`, not by regrouping in the UI.

## What does not work

- OIDC or SSO login (Google, Azure AD, Okta): not implemented. There is no login page and no identity provider integration. The only effect
  of `LOKI_OIDC_ISSUER` with `LOKI_OIDC_CLIENT_ID` (or `LOKI_ENTERPRISE_AUTH`) is that, on a server with no `LOKI_CONTROL_TOKEN`, the legacy
  `/api/*` routes refuse every request.
- SCIM user provisioning: not implemented. Users and memberships are created with the commands above.
- `~/.loki/dashboard/tokens.json`: nothing reads it. Tokens from `loki enterprise token` without
  `LOKI_TENANCY=1` (the `loki_...` kind) do not authenticate anything.
- Creating or revoking tokens over HTTP: there is no such route; use the commands, which edit the store directly.
- Teams are recorded but grant nothing yet; access is decided by the organisation role and the token's scopes.
- A scoped token cannot use the views that span every organisation or touch this machine (stats, cost, fleet, the event stream of all runs,
  audit, Ask, workspace, settings, starting runs). They are owner only until each is filtered by organisation.
- Tenancy has been exercised by the hermetic tests in `tests/min/control-ui.sh`, not against a real multi-user deployment.

## See also

- [authorization.md](authorization.md): roles, scopes, and the scope each route needs
- [control-plane-migration.md](control-plane-migration.md): what replaced the classic dashboard server
- [control-plane-container.md](control-plane-container.md): running the Control Plane in a container with a token
