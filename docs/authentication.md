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
- `service:hub-token` when the token came from `LOKI_CONTROL_TOKEN`, because such a token can be in several hands. Set `LOKI_ACTOR` beside it to name a person;
- a person who signed in, or a token, under its own label: `user:<id>@<org>` or `service:<token name>@<org>`;
- `service:loki-hub` for what the Hub does by itself, `service:retention` for what retention removes.

## Organisations, roles and scoped API tokens

Organisations are on by default. `LOKI_TENANCY=0`, set where the Hub starts and for the commands, turns them off: then only the owner token is
answered. A Hub of one person needs nothing from this section: it has one organisation, `main`, which is yours, and everything is in it.

Every record belongs to one organisation: the one whose project lists its repository, else yours. The first start after an upgrade puts each existing
run, change, action and queue item in one, keeps every row, and says how many it moved. People see only the records of their own organisation; the owner
of the Hub sees all.

The store (a SQLite file, `~/.loki/control/control.db` by default, or a Postgres database for a team: see
[control-plane-container.md](control-plane-container.md#a-database-for-a-team)) holds organisations, teams, people, memberships with a role (owner,
admin, operator, member, viewer), projects with their repositories, and API tokens. Three roles exist only for service tokens: `worker` (lease and finish
queue items of its organisation, and read the queue depth), `intake` (add queue items for its organisation's repositories, nothing else) and
`provisioner` (what an identity provider keeps people and groups with, below).

```bash
loki enterprise org create acme --name "Acme"
loki enterprise org repos acme --add acme/api,acme/web     # runs of these repositories belong to acme
loki enterprise user create alice --email alice@example.com
loki enterprise member add acme alice --role member
loki enterprise token create alice-laptop --org acme --user alice --expires 90
loki enterprise token create dash-bot --org acme --role viewer                # a service token (read only)
loki enterprise token create hook-intake --org acme --role intake             # a webhook receiver: enqueue only
loki enterprise token create idp --org acme --role provisioner                 # an identity provider: people and groups only
loki enterprise token list [--org acme] [--all] [--json]
loki enterprise token revoke alice-laptop --org acme
```

`loki enterprise ...` is the same as `loki control tenancy ...`; `loki control tenancy help` lists every command. Both edit the store, so they work with
`LOKI_CONTROL=0` too, and refuse (exit 2) when `LOKI_TENANCY=0`.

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
nothing. Every other run, one with no repository included, belongs to the owner's organisation. A person or token sees only their organisation's runs,
work, changes, queue items, audit rows and live updates; a run of another organisation answers the same 404 as one that does not exist. A repository that
moves to another organisation takes its runs with it.

Runs reach the store only through the owner token in this release. The shipper on a machine that runs Loki (the live ship, `loki control
backfill` and the dashboard import) uses `LOKI_CONTROL_TOKEN`; `POST /v1/ingest` and `/v1/import` need the owner's `machine` scope, and an API
token is refused there (403 `scope_missing`) before its request body is read. Scoped tokens read their organisation's runs and answer its
blocked runs; they write no run, event, approval or other change record. Per-organisation runner tokens (a CI runner of one organisation
shipping its own runs) are not built yet. A scoped token may answer or direct a run only when the run is in its organisation, and either its source
is a repository discovered on this Control Plane's machine or the Hub hands out work and a runner takes the answer ([authorization.md](authorization.md#two-people-on-one-run)).

Audit: actions taken with a scoped token are recorded in the `actions` table (`GET /v1/audit`) with the actor `user:<id>@<org>` or
`service:<token name>@<org>` (answers, for example). The owner's are recorded under the owner's name (above).

Once an API token exists `/health` leaves out `install_path` for anyone but the owner, and `loki control status` adds how many tokens there are. `loki
answer` reads an answer only from this checkout's own source directory when answers for the run exist under several (it names the others).

Organisations and projects in the dashboard come from `~/.loki/control/workspace.json` until the store holds an organisation beside yours; from then on
they come from the store, and saving the workspace in the UI writes both. A save that would drop one of an organisation's `owner/repo` entries is refused
(409, naming them): repository access is removed with `loki enterprise org repos <org> --remove owner/repo`, not by regrouping in the UI.

## Signing in through your identity provider

Each organisation can have one provider, OIDC or SAML. People then open `https://<your hub>/auth/login`, sign in at the provider, and are in the Hub as
themselves for 12 hours.

```bash
# OIDC: register a web application at the provider with the redirect URI the command prints
loki enterprise sign-in set main oidc --issuer https://login.example.com --client-id loki-hub \
  --client-secret env:HUB_OIDC_SECRET --base-url https://loki-hub.example.com \
  --group-role "Hub Admins=admin" --group-role "Developers=operator" --default-role viewer
# SAML: enter the consumer URL and entity id the command prints at the provider
loki enterprise sign-in set main saml --issuer https://idp.example.com/entity --sso-url https://idp.example.com/sso \
  --idp-cert ./idp.pem --base-url https://loki-hub.example.com --default-role viewer
loki enterprise sign-in show main
```

- The client secret is never stored. The settings hold where it is, `env:NAME` (in the Hub's own environment) or `file:/path`, and it is read at each
  sign-in. The variable's name must read as a secret (end it in `_SECRET`, `_TOKEN` or `_KEY`): Loki keeps such variables from model sessions.
- The role comes from the person's groups (`--group-role`, the strongest one counts), else from `--default-role`. `--default-role none` refuses everyone who
  is in none of those groups. The groups are read from the `groups` claim or attribute; `--group-claim` names another. With no `--group-role` the
  role an admin gave stays. An owner is made only by the Hub's owner and is never changed by a provider.
- A person an admin removes stays out: signing in again gives nothing until somebody gives them a role, or the provider adds them again over SCIM. An admin
  can give a role to people of their own organisation and to people of none; someone of another organisation is added by the Hub's owner.
- Behind a proxy, pass the browser's `Host` header on: the Hub takes a start or a cancel only from its own page.
- A person is known by the provider's own id for them from their first sign-in on. An email address the provider says is not verified is refused.
- Every sign-in and every refusal, with its reason, is in the audit list. Signing out (`DELETE /v1/session`) ends that session at once.
- `--base-url` must be https, except on this machine.

People and groups can be kept by the provider itself over SCIM 2.0: give it the address `https://<your hub>/scim/v2` and a token made with
`loki enterprise token create idp --org main --role provisioner`. From then on only people the provider has added can sign in, their role follows their
groups, and someone it deactivates or removes is out at once. Users and groups are supported, with PATCH and `eq` filters; bulk requests are not.

## Set by an organisation's admin

- `loki enterprise retention <org> --runs 90 --events 30 --audit 365`: for how many days each kind of record is kept, counted from a run's last event.
  Everything is kept until this is set. A finished run's log (`events`) goes whole while its row stays. The Hub applies it once an hour and writes one
  audit row for each prune. A run with no recorded end is never removed this way, however old; `loki control prune` removes it.
- `loki enterprise cap <org> --person mia --usd 200` and `--project owner/repo --usd 1000`: what may be spent in a calendar month (UTC). `*` holds each
  person or project without a cap of its own. A run asks before it spends: it is told when it is near (80 percent, `--warn` changes that) and may spend what
  is left; at the cap it does not start and one line says why. Loki sets no limit of its own. The figure is what the runs' sessions cost at API prices; a run
  without a price is named, not guessed. A Hub that does not answer never stops a run. A person is held under the name their runs record: `LOKI_ACTOR`, else
  the GitHub login, else the git name; work a signed-in person starts from the Hub is recorded under the name they sign in with.

The same settings are at `/v1/org/endpoints`, `/v1/org/members/<person>/scope`, `/v1/org/retention`, `/v1/org/caps`, `/v1/org/sign-in` and `/v1/org/members/<person>`.

In the Hub, the Organisation pages do the same for people and roles, retention, the endpoints code may go to, and the audit records with their export.
They are for admins and the Hub's owner; the server refuses everybody else, except that a member of any role may read who is in the organisation (`/v1/org/members`) and which endpoints it allows (`/v1/org/endpoints`). The owner also adds an organisation there and gives it repositories.

Allowed endpoints: with no list, a run may use any model it was given. With one, a run whose code would go to a host that is not listed, or that cannot be
named, does not start. What is held to the list, and what holds when the Hub is away: [network-security.md](network-security.md#which-model-endpoints-code-may-go-to).

## What does not work

- `LOKI_OIDC_*` and `LOKI_ENTERPRISE_AUTH` do nothing; sign-in is set with `loki enterprise sign-in`.
- `~/.loki/dashboard/tokens.json` from an older version: nothing reads it, and nothing writes it any more.
- Single logout, and sign-in started from the provider's own page: start at `/auth/login`.
- Creating or revoking tokens over HTTP: there is no such route; use the commands, which edit the store directly.
- Being in a team grants nothing by itself; a member is held to a team's repositories with `loki enterprise scope` ([authorization.md](authorization.md)).
- A signed-in person or a token cannot use the views that span every organisation or touch the Hub's machine (stats, cost, fleet, Ask, workspace,
  settings). They are the owner's until each is filtered by organisation.
- Sign-in, SCIM and organisations are tested against made-up providers and people in `tests/min/control-ui.sh`, not yet against a real provider or team.

## See also

- [authorization.md](authorization.md): roles, scopes, and the scope each route needs
- [control-plane-migration.md](control-plane-migration.md): what replaced the classic dashboard server
- [control-plane-container.md](control-plane-container.md): running the Control Plane in a container with a token
