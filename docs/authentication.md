# Authentication

How a request to the Loki Control Plane (`loki control serve`, `loki dashboard`, default port 47821) proves who it is. Roles, scopes and which
route needs which scope are in [authorization.md](authorization.md).

The classic Python dashboard server (port 57374, `/api/*`, `LOKI_ENTERPRISE_AUTH`, OIDC login) was removed in #677. Earlier versions of this page
described that server; none of it works today. See "What does not work" below.

## The owner token

Every `/v1/*` request needs `Authorization: Bearer <token>`; anything else is a 401 (signed calls from chat, signal sources and stations, and a job's web
call, carry their own proof instead). There is no mode without a token, on this machine or any other, so
another user of a shared machine cannot read your runs or start paid work through your Hub. The comparison is constant time.

- **On your own machine** the token is a file only you can read, `~/.loki/control/token`, made when the Hub first starts. Loki's own commands read it, and
  `loki dashboard` opens the page signed in. Loki sends it only to the Hub you started, never to another program on the same port. So do Loki's MCP tools and
  the Python and TypeScript SDKs.
- **A browser signs in once.** `loki dashboard` opens your browser on a sign-in link (`http://127.0.0.1:47821/open/...`, what `loki control open` prints).
  The link holds no token, works once, and stops working after ten minutes, but whoever opens it first is signed in as you, so do not share it. The
  browser is started on a page only you can read that leads to the link, so the link is never in a process list other users of the machine can see.
  What the browser keeps is a sign-in of its own for that browser, never the owner token. It is shared by every tab and window of that browser profile, it
  survives a restart or an upgrade of the Hub, and it works on this machine only. So a second tab, or a page opened by another address of this Hub,
  needs nothing.
- **Another browser, or a private window,** keeps nothing yet, so its first page asks to be let in. The Hub asks the person at the screen: an Allow
  question in a browser that is already signed in, or a window of the operating system on this computer. The question names the program that asked and shows a
  code to compare with the one the new browser shows. Nothing is let in until someone presses Allow, and a request that comes from inside a Loki run, from
  another user of the machine, or through a forwarder is refused without a question. So is one from a program that is not a browser, or from a browser that a
  program controls (headless, or started with remote debugging). Running `loki dashboard` again is the third way and always works.
- **Sign out** in Settings, This Hub: one browser, or "Sign out everywhere", which ends every sign-in at once, open pages included.
- **For other machines that report to a Hub,** set `LOKI_CONTROL_TOKEN` yourself, on the Hub and on each machine. The Hub refuses to listen on any address
  but 127.0.0.1 without it, and no setting lifts that (`LOKI_CONTROL_ALLOW_INSECURE_BIND` is gone).
- **For people on your network** use the network switch (below): people there sign in with an invite or your company sign-in, never with the owner token.
- To change your token, stop the Hub, delete `~/.loki/control/token` and start it again. Browsers keep their own sign-ins, so they stay in.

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
loki enterprise team create acme payments
loki enterprise team repos acme payments acme/api
loki enterprise member remove acme alice                                       # their tokens there stop working
loki enterprise org list                                                       # also: user list, member list <org>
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
work, changes, queue items, audit rows and live updates; a run of another organisation answers the same 404 as one that does not exist. Runs, changes and
figures stay with the organisation they were recorded under, yours included, when a repository is assigned, removed or moved. Only records with no
organisation follow it, and open queue items of yours (goals aside). Open queue items left behind in another organisation are held ([authorization.md](authorization.md#when-access-is-taken-away)).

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

## The Hub on your network

Settings, This Hub, "On the network" (or `loki dashboard share`) lets people on your network open the Hub. It adds a second listener beside the one on
127.0.0.1, which does not change. People who reach it see the sign-in page. The owner token and the browser sign-ins of this machine are not accepted
there (the owner's phone signs in with a one-time link of its own, over https: `loki dashboard share --phone`), and only this machine's own addresses and names are answered. To get in they need an invite link or your company sign-in. With a certificate the
network listener is https; without one the page says the connection is not encrypted. When the listener cannot start (another program has the port, the
certificate file is gone), this computer keeps its Hub, and Settings and `loki dashboard share status` say why. An invite made while the switch is off
opens on this computer only, and the page that makes it says so. To run the Hub as a service that is always on, so anyone in the
company can open it, see [DEPLOYMENT.md](DEPLOYMENT.md).

## Signing in through your identity provider

Each organisation can have one provider, OIDC or SAML. People then open `https://<your hub>/auth/login`, sign in at the provider, and are in the Hub as
themselves for 12 hours. The Hub's own sign-in page offers it as "Continue with <company>", and when you name your e-mail domains it asks for a work
e-mail first and sends each person to the right company.

The Hub's owner sets it up under Settings, Access, Company sign-in: Save keeps the settings aside, Test sign-in goes to the provider with your own account
and shows who it says you are, and Switch on puts them to use. Until then nobody's sign-in changes, also when you change a provider that is on. The
address must be https, except on this computer. "Require company sign-in for everyone" ends the other sign-ins of your people; the owner's link
(`loki dashboard link`) still works. The same settings from the command line are in use at once:

```bash
# OIDC: register a web application at the provider with the redirect URI the command prints
loki enterprise sign-in set main oidc --issuer https://login.example.com --client-id loki-hub \
  --client-secret env:HUB_OIDC_SECRET --base-url https://loki-hub.example.com \
  --group-role "Hub Admins=admin" --group-role "Developers=operator" --default-role viewer
# SAML: enter the consumer URL and entity id the command prints at the provider
loki enterprise sign-in set main saml --issuer https://idp.example.com/entity --sso-url https://idp.example.com/sso \
  --idp-cert ./idp.pem --base-url https://loki-hub.example.com --default-role viewer
loki enterprise sign-in show main
loki enterprise sign-in remove main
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
- Every sign-in and every refusal, with its reason, is in the audit list. Signing out ends that sign-in at once (`DELETE /v1/sessions/<id>`).
- `--base-url` must be https, except on this machine.
- When something goes wrong the person lands on the Hub's own sign-in page with the reason in plain words, never on a bare page of text. The raw text of
  the provider's error is in the audit list.

### Test before live

With no provider yet, settings go live as they are saved. With one live, a change is saved as a draft and the live sign-in does not change. "Test
sign-in" (`POST /v1/org/sign-in/test`) runs the same flow with the draft, makes no session, and shows who the provider said you are, the groups, and the
role you would get, or the reason in plain words: the provider was not reached, the client secret is wrong, the redirect address is not registered at the
provider, the certificate does not match, the clocks are too far apart, the answer names no e-mail address, or the answer names no groups. "Switch on"
(`POST /v1/org/sign-in/on`) copies the draft live only when the last test passed for this exact draft; any change to the draft needs a new test.

### E-mail domains

`PUT /v1/org/sign-in {"domains": ["acme.com"]}` names the domains of an organisation (lower case; one organisation each). The sign-in page then asks for a
work e-mail and `POST /auth/discover` answers with the company's sign-in address by domain alone. It reads nothing else of the address and answers the same
way for every address, so it tells no one whether a person exists.

### Required, and break glass

`PUT /v1/org/sign-in {"required": true}` holds everyone to the provider. It needs a live provider with a good test, ends every sign-in of the organisation
that the provider did not make, and refuses invite links and sign-in links there. The owner of the Hub can still come in with the owner's own sign-in link
(`loki dashboard link`, or `loki dashboard` on the machine), so a provider that breaks does not lock the Hub; each use is in the audit list.

## Invites, sign-in links and sessions

- **An invite link** (`/invite/<id>.<secret>`) opens the Hub's join page, asks for a name and an address, and makes the person a member with the role invited.
  It works once, ends when its maker chose, and is made only where no company sign-in is set up.
- **A sign-in link for a member** (`POST /v1/org/members/<person>/link`) is the way back for someone who is already in. It is the same kind of link: one use,
  a role at or below the maker's own, taken back by its maker or an admin, and refused where company sign-in is required.
- **How long a sign-in lasts.** A provider's sign-in ends after 12 hours. On an organisation with no provider, a sign-in made by an invite, a sign-in link
  or the first set-up has no end by time, so the person can come back tomorrow; it ends when they sign out or an admin ends it. When a provider is set
  up, the sign-ins that had no end get the 12 hours from then.
- **Ending sign-ins.** `DELETE /v1/org/members/<person>/sessions` ends every sign-in of that person and every computer they connected. A person ends their
  own browsers at `/v1/sessions`.
- **The first administrator.** `POST /v1/setup/admin {name, email}`, for the owner only, makes that person an admin of the owner's organisation and gives
  them a sign-in. Set-up in the browser uses it.

People and groups can be kept by the provider itself over SCIM 2.0: give it the address `https://<your hub>/scim/v2` and a token made with
`loki enterprise token create idp --org main --role provisioner`. From then on only people the provider has added can sign in, their role follows their
groups, and someone it deactivates or removes is out at once. Users and groups are supported, with PATCH and `eq` filters; bulk requests are not.

## Set by an organisation's admin

- `loki enterprise retention <org> --runs 90 --events 30 --audit 365` (also `--facts DAYS`): for how many days each kind of record is kept, counted from a run's last event.
  Everything is kept until this is set. A finished run's log (`events`) goes whole while its row stays. The Hub applies it once an hour and writes one
  audit row for each prune. A run with no recorded end is never removed this way, however old; `loki control prune` removes it.
- `loki enterprise cap <org> --person mia --usd 200` and `--project owner/repo --usd 1000`: what may be spent in a calendar month (UTC). `*` holds each
  person or project without a cap of its own. A run asks before it spends: it is told when it is near (80 percent, `--warn` changes that) and may spend what
  is left; at the cap it does not start and one line says why. Loki sets no limit of its own. The figure is what the runs' sessions cost at API prices; a run
  without a price is named, not guessed. A Hub that does not answer never stops a run. A person is held under the name their runs record: `LOKI_ACTOR`, else
  the GitHub login, else the git name; work a signed-in person starts from the Hub is recorded under the name they sign in with.
- A run that is about to spend under a cap, or under a team's shared budget, has what it is allowed set aside, so two runs cannot each take the same
  remainder. Each part of a goal asks for its own share, and a part kept out only by its siblings' holds waits for them. Planning a goal is set aside too,
  and what it cost counts until the month ends. Under a person or project cap with no per-run limit (`--max-cost`), one run is set aside the whole
  remainder, and the next waits or is refused until it ends; set a per-run limit to run several at once. A queued item that has to wait for such a cap is
  handed back and tried again. A run that ends with no known cost, or never reports, keeps its amount set aside until the month ends or an admin releases
  it; one still reported as running keeps it past the month. `GET /v1/org/caps` lists what is set aside, `PUT /v1/org/caps` with
  `{"release": "<run id>"}` releases one, and the Hub's People page does the same.
- Under a team budget, while any run of the team this month has no full cost (a run that has just started included), no other run starts against that
  pool; releasing a held amount does not change this. Team pools count the runs whose cost is not fully known (`unpriced_runs`); the amount spent shown
  beside them is then the least it can be.

The same settings are at `/v1/org/endpoints`, `/v1/org/members/<person>/scope`, `/v1/org/retention`, `/v1/org/caps`, `/v1/org/sign-in` and `/v1/org/members/<person>`.

In the Hub, the Organisation pages do the same for people and roles, retention, the endpoints code may go to, and the audit records with their export.
They are for admins and the Hub's owner; the server refuses everybody else, except that a member of any role may read who is in the organisation (`/v1/org/members`) and which endpoints it allows (`/v1/org/endpoints`). The owner also adds an organisation there and gives it repositories.

Allowed endpoints: with no list, a run may use any model it was given. With one, a run whose code would go to a host that is not listed, or that cannot be
named, does not start. What is held to the list, and what holds when the Hub is away: [network-security.md](network-security.md#which-model-endpoints-code-may-go-to).

## Removing an organisation

`loki control tenancy org delete <org>` lists what would be deleted and changes nothing. Add `--confirm <org>` to delete it. It refuses the Hub's own
organisation, an agent's session, and an organisation with leased, running or unconfirmed work. It also removes the logs, receipts and pictures its
runners sent to this Hub, and names any folder it could not remove. Keep a copy first: `loki control backup <file> --org <org>`
carries the main records, not every table. The command prints what it cannot remove: run folders and logs on the machines that did the work, knowledge
index files, kept keys, earlier copies and database dumps, and whatever was already sent to an audit sink, a code host or a model provider. It says when
some saved request values could not be tied to one organisation and therefore stay.

If a record of what a repository assignment moved there cannot be read, the delete is refused. `loki control tenancy org history <org>` shows each
such record with its stored text, including the ones already left. After checking it, `--leave RECORD` leaves what it names where it is: nothing is moved, the record is kept, and
whatever it names that is still in the organisation is deleted with it.

## What does not work

- `LOKI_OIDC_*` and `LOKI_ENTERPRISE_AUTH` do nothing; sign-in is set with `loki enterprise sign-in`.
- `~/.loki/dashboard/tokens.json` from an older version: nothing reads it, and nothing writes it any more.
- Single logout, and sign-in started from the provider's own page: start at `/auth/login`, or the Hub's sign-in page.
- Creating or revoking tokens over HTTP: there is no such route; use the commands, which edit the store directly.
- Being in a team grants nothing by itself; a member is held to a team's repositories with `loki enterprise scope` ([authorization.md](authorization.md)).
- A signed-in person or a token cannot use the views that span every organisation or touch the Hub's machine (cost snapshot and timeline, metrics, Ask,
  workspace, settings). They are the owner's until each is filtered by organisation. Stats, fleet and per-repository cost answer for the caller's own
  organisation.
- Sign-in, SCIM and organisations are tested against made-up providers and people in `tests/min/control-ui.sh`, not yet against a real provider or team.

## See also

- [authorization.md](authorization.md): roles, scopes, and the scope each route needs
- [control-plane-migration.md](control-plane-migration.md): what replaced the classic dashboard server
- [control-plane-container.md](control-plane-container.md): running the Control Plane in a container with a token
