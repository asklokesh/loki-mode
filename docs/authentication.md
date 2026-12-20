# Authentication

How a request to the Loki Control Plane (`loki control serve`, `loki dashboard`, default port 47821) proves who it is. Roles, scopes and which
route needs which scope are in [authorization.md](authorization.md).

The classic Python dashboard server (port 57374, `/api/*`, `LOKI_ENTERPRISE_AUTH`, OIDC login) was removed in #677. Earlier versions of this page
described that server; none of it works today. See "What does not work" below.

## The owner token

Every `/v1/*` request needs `Authorization: Bearer <token>`; anything else is a 401. There is no mode without a token, on this machine or any other, so
another user of a shared machine cannot read your runs or start paid work through your Hub. The comparison is constant time.

- **On your own machine** the token is a file only you can read, `~/.loki/control/token`, made when the Hub first starts. Loki's own commands read it, and
  `loki dashboard` opens the page signed in. Loki sends it only to the Hub you started, never to another program on the same port. So do Loki's MCP tools and
  the Python and TypeScript SDKs.
- **A sign-in link** (`http://127.0.0.1:47821/open/...`) is what `loki control open` prints. It holds no token, works once, and stops working after ten
  minutes, but whoever opens it first is signed in as you, so do not share it. The browser is started on a page only you can read that leads to such a
  link, so the link is never in a process list other users of the machine can see. Each new browser tab needs one: run `loki dashboard` again.
- **For other machines** set `LOKI_CONTROL_TOKEN` yourself, on the Hub and on each machine that reports to it. The Hub refuses to listen on any address but
  127.0.0.1 without it, and no setting lifts that (`LOKI_CONTROL_ALLOW_INSECURE_BIND` is gone).
- To change your token, stop the Hub, delete `~/.loki/control/token` and start it again. Open pages then need a new sign-in link.

The holder of this token is the owner of the Hub and can do everything, including what no role grants (see `machine` in [authorization.md](authorization.md)).

## Who an action is recorded under

Each action is recorded under a name, never as `local`:

- `LOKI_ACTOR` when it is set where the Hub starts;
- else the account whose token file it is, as the system names it;
- `owner` when the token came from `LOKI_CONTROL_TOKEN`, because such a token can be in several hands. Set `LOKI_ACTOR` beside it to name a person;
- with tenancy, the API token's own label (below).

## Tenancy: organisations, roles and scoped API tokens (off by default)

New in this release, off unless `LOKI_TENANCY=1` is set on the Control Plane process. With the switch off, nothing below is read and every
request is answered by the owner token alone. With the switch on and no API token created yet, the routes answer the same, with
two differences: a workspace save also writes the store, so a save that would drop an organisation's `owner/repo` entry or give one
repository to two organisations is refused (409); and the new routes `/v1/whoami`, `/v1/org/members`, `/v1/org/tokens` and `/v1/tenancy`
answer.

The store (the Control Plane's SQLite file, `~/.loki/control/control.db` by default, `LOKI_CONTROL_DB` or `--db` to change it) holds
organisations, teams, users, memberships with a role (owner, admin, member, viewer), projects with their repositories, and API tokens.
Two roles exist only for service tokens: `worker` (`queue:work` and `queue:stats`: lease and finish queue items of its organisation's
repositories, and read the queue depth) and `intake` (`queue:enqueue`: add queue items for its organisation's repositories, nothing else; it
cannot lease, cancel, read items or change settings). No other role holds a `queue:` scope, so an admin token gains neither.

```bash
export LOKI_TENANCY=1
loki enterprise org create acme --name "Acme"
loki enterprise org repos acme --add acme/api,acme/web     # runs of these repositories belong to acme
loki enterprise user create alice --email alice@example.com
loki enterprise member add acme alice --role member
loki enterprise token create alice-laptop --org acme --user alice --expires 90
loki enterprise token create dash-bot --org acme --role viewer                # a service token (read only)
loki enterprise token create hook-intake --org acme --role intake             # a webhook receiver: enqueue only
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
the run list is filtered, and a run of another organisation answers the same 404 as a run that does not exist.

Runs reach the store only through the owner token in this release. The shipper on a machine that runs Loki (the live ship, `loki control
backfill` and the dashboard import) uses `LOKI_CONTROL_TOKEN`; `POST /v1/ingest` and `/v1/import` need the owner's `machine` scope, and an API
token is refused there (403 `scope_missing`) before its request body is read. Scoped tokens read their organisation's runs and answer its
blocked runs; they write no run, event, approval or other change record. Per-organisation runner tokens (a CI runner of one organisation
shipping its own runs) are not built yet. A scoped token may answer a blocked run only when the run is in its organisation and its source is
a repository discovered on this Control Plane's machine, where `loki answer` reads the answer.

Audit: actions taken with a scoped token are recorded in the `actions` table (`GET /v1/audit`) with the actor `user:<id>@<org>` or
`service:<token name>@<org>` (answers, for example). The owner's are recorded under the owner's name (above).

With tenancy on, once an API token exists `/health`
leaves out `install_path` for anyone but the owner. `loki control status` adds "tenancy on (N tokens, M active)" (or "tenancy on (tokens unreadable)" when the server cannot read its tenancy
tables) only when the running server has `LOKI_TENANCY=1` and answers `/v1/tenancy`: on a server started with `LOKI_CONTROL_TOKEN`, only when the
shell running the command has the same one; otherwise that part is left out. `loki answer` reads an
answer only from this checkout's own source directory when answers for the run exist under several (it names the others); with the switch
off it reads them as before.

Organisations and projects in the dashboard: with the switch off they come from `~/.loki/control/workspace.json`, as before. With it on they
come from the store when it holds any organisation (else from the file), and saving the workspace in the UI writes both the file and the store.
An organisation the UI no longer lists is kept in the store, and a save that would drop one of an organisation's `owner/repo` entries
is refused (409, naming them): repository access is removed with `loki enterprise org repos <org> --remove owner/repo`, not by regrouping in the UI.

## What does not work

- OIDC or SSO login (Google, Azure AD, Okta): not implemented. There is no login page and no identity provider integration; `LOKI_OIDC_*` and
  `LOKI_ENTERPRISE_AUTH` do nothing.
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
