# The API the SDKs use (/v1)

The Python SDK (`sdk/python`) and the TypeScript SDK (`sdk/typescript`) read a running Hub (`loki control serve`, by default
`http://127.0.0.1:47821`) through the routes below. A program may call them directly. With a token set, send
`Authorization: Bearer <token>`.

## What is promised

These routes are frozen. A field listed here keeps its name, its place and its type for as long as `/v1` is served. An
answer may gain fields, so ignore the ones you do not know. A query setting listed here keeps working.

A change that cannot keep this promise gets a new path (`/v2/...`). The old path stays, answering as before, for at least one
release after the new one ships, and the release notes name both.

`sdk/api-v1.json` is the same promise for programs, and Loki's own tests hold the server and both SDKs to it before a release.
Other `/v1` routes are the Hub's own, and may change without notice.

A type ending in "or null" says the value can be missing: an amount nobody measured is null, never 0.

## `GET /v1/runs`

Runs, newest first. SDK: `list_runs`, `listRuns`. Query: `limit`, and `cursor` from the last answer's `next_cursor`.

| Field | Type |
| --- | --- |
| `runs[].source_id` | text |
| `runs[].run_id` | text |
| `runs[].origin_repo` | text or null |
| `runs[].status` | text: `running` or `completed` |
| `runs[].verdict` | text or null: what the run said of itself |
| `runs[].effective_verdict` | text or null: the same after the Hub checked its record |
| `runs[].provider` | text or null |
| `runs[].model` | text or null |
| `runs[].started_at` | text, an ISO time |
| `runs[].ended_at` | text or null |
| `runs[].title` | text or null |
| `runs[].pr_url` | text or null |
| `runs[].cost_usd` | number or null |
| `next_cursor` | text or null: null on the last page |

## `GET /v1/runs/{id}`

One run, with the fields of `runs[]` above. SDK: `get_run`, `getRun`. `id` is `source:run`, or a run id alone. 404 when there is none.

## `GET /v1/runs/{source}/{run}/events`

What happened in a run, oldest first. SDK: `get_run_timeline`, `getRunTimeline`. Query: `limit`, and `after`, the `next_after` of the last answer.

| Field | Type |
| --- | --- |
| `events[].seq` | number |
| `events[].ts` | text, an ISO time |
| `events[].type` | text |
| `events[].stage` | text or null |
| `events[].data` | an object that depends on the type; its contents are not part of the promise |
| `next_after` | number or null |
| `has_more` | true or false |

## `GET /v1/audit`

What people and programs did in the Hub, newest first. SDK: `query_audit`, `queryAudit`. Query: `limit`, and `cursor` from the last answer's `next_cursor`.

| Field | Type |
| --- | --- |
| `actions[].ts` | text, an ISO time |
| `actions[].actor` | text or null |
| `actions[].kind` | text, for example `session.stop` |
| `actions[].target` | text or null |
| `actions[].result` | text: `ok`, or what went wrong |
| `next_cursor` | text or null |

## `GET /v1/stats` and `GET /health`

SDK: `get_status`, `getStatus`.

| Field | Type |
| --- | --- |
| `runs_running` (`/v1/stats`) | number |
| `service` (`/health`) | text: `loki-control` |
| `version` (`/health`) | text |
