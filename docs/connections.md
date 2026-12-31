# Connecting outside tools

An outside tool is a service a run can read from, such as ServiceNow, Microsoft 365 or Sentry. Each tool Loki knows about is one row in `providers/tools/`. A row holds the tool's address, how a sign-in client is obtained, and what the vendor's administrator has to do.

None of the rows has been checked against the vendor's own service.

## Connect a tool

1. Open Settings, Connections in the Hub and turn on company tools.
2. Choose the tool and fill in the fields it asks for, such as an instance name or a tenant ID.
3. Ask the vendor's administrator to do what the row's `approve` line says.
4. Sign in. Where a tool accepts a service key, you can paste one in place of signing in.

Adding a tool again makes a second connection with its own sign-in. To change a tenant or another field, add the tool again and remove the old connection. Forget, on a connection, deletes what the Hub keeps to sign in to it.

A row's `client` list says how a sign-in client is obtained, in the order to try:

- `document`: the vendor reads a client ID metadata document. There is no client ID or secret to paste, but the vendor's administrator may still have to register or install the client first.
- `register`: the client is registered with the vendor automatically.
- `pasted`: your administrator registers a client and you paste it.

## Runs with nobody there

- `service_key`: runs can use a key your administrator creates for them.
- `as_person`: runs act as the person who signed in, while that sign-in lasts.
- `not_possible`: a run cannot use the tool unless a person is there.

## When it does not work

- **Not signed in:** sign in again from Settings, Connections. A sign-in can end at any time the vendor or your administrator decides.
- **Not approved:** send your administrator the row's `approve` line, then sign in again.
- **Not reachable:** check the fields you filled in, and that the machine running Loki can reach the tool's address over your network and proxy. The row's `notes` list limits known for that tool.

## Writes

Writes are off until an administrator turns them on.

## Add a row

Add `providers/tools/<id>.json`, one file for each tool:

| Field | Value |
|---|---|
| `id` | The file name without `.json` |
| `title` | The name people see |
| `address` | The tool's `https` address. A part in braces, such as `{tenant}`, is filled in from `fields` |
| `fields` | A list of `{ "name", "label" }` for what the person types. `allowed`, a list of every value the field takes, is needed when the field ends a host after fixed text |
| `client` | A list of `document`, `register`, `pasted`, in the order to try |
| `issuer` | The sign-in issuer, or `null`. It may use the same braces |
| `key` | `null`, or how a pasted key is sent: `Bearer`, `Basic` or `Sentry-Bearer` |
| `read_only` | `null`, or how the vendor is asked for read-only access: `{ "header": [name, value] }` or `{ "suffix": ... }` |
| `unattended` | `{ "how", "say" }`, with `how` one of the three values above |
| `approve` | What the vendor's administrator does |
| `notes` | Known limits. End with "Not checked against the vendor's own service." until someone has checked it |

Leave a value `null` when it is not known.
