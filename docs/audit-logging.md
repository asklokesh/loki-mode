# Audit Logging

What Loki records about what it did, where each record lives, how to read and
export it, and what is missing.

There are three records:

| Record | Where | Written by | Covers |
|--------|-------|------------|--------|
| Run event log | `<repo>/.loki/runs/<run id>/events.jsonl` | the run's supervisor | everything one run did, stage by stage |
| Receipt | `<repo>/.loki/runs/<run id>/receipt.json` | the seal stage at the end of the run | the run's outcome, bound to its event log and signed |
| Hub actions | the Control Plane's table `actions` | the Control Plane (Hub) | actions people and services take through the Hub |

A `loki start` run on a laptop writes the first two and nothing else. The
third exists only where a Control Plane (`loki control serve`) is running, and
only for actions sent through it.

> Removed: the dashboard audit log (`~/.loki/dashboard/audit/`), its syslog
> forwarding and its settings (`LOKI_AUDIT_DISABLED`, `LOKI_ENTERPRISE_AUDIT`,
> `LOKI_AUDIT_SYSLOG_HOST`, `LOKI_AUDIT_SYSLOG_PORT`, `LOKI_AUDIT_SYSLOG_PROTO`,
> `LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_NO_INTEGRITY`,
> `LOKI_AUDIT_RETENTION_DAYS`), `loki enterprise audit`, `loki audit log`,
> `loki audit count`, `loki audit link-manifest` and `loki audit verify-manifest`.
> The dashboard log was written by the Python dashboard server, which was
> removed; nothing has written it since. `LOKI_AUDIT_LOG` (`security.audit_log`
> in `loki.yaml`) is accepted and ignored, and `loki config validate` says so.
> `LOKI_AUDIT_LEVEL`, `LOKI_AUDIT_EXCLUDE_EVENTS`, `LOKI_AUDIT_LOG_PATH` and
> `LOKI_AUDIT_WITNESS_COMMAND` are read by nothing.
> To check a log an older install left behind, see
> [Logs from older installs](#logs-from-older-installs).

## 1. The run event log

Every run writes `<repo>/.loki/runs/<run id>/events.jsonl`. It is append-only
JSON Lines, and only the run's supervisor writes it. Each line is one envelope:

```json
{"v":1,"seq":0,"ts":"2026-12-11T09:30:00.000Z","run":"<run id>","type":"run.started","stage":null,"data":{}}
```

| Field | Meaning |
|-------|---------|
| `v` | envelope version, always `1` |
| `seq` | position in the log; starts at `0` and rises by one with no gaps |
| `ts` | ISO-8601 UTC time |
| `run` | the run id |
| `type` | event type, for example `run.started`, `run.completed`, `receipt.sealed` |
| `stage` | the stage that wrote it, or `null` |
| `data` | the event's fields |

The envelope is defined in `loki-ts/src/engine10/types.ts`.

### Reading it

```bash
# Every event of a run, one per line
jq -c . .loki/runs/<run id>/events.jsonl

# Event types and their counts
jq -r .type .loki/runs/<run id>/events.jsonl | sort | uniq -c
```

### Exporting it

The file is the export: copy it, or use `loki receipt bundle <run id>` (below),
which copies it together with the receipt and the public key.

## 2. The receipt

At the end of a run the seal stage (`loki-ts/src/engine10/stages/seal.ts`)
writes `<repo>/.loki/runs/<run id>/receipt.json`. Among other fields it records
`events_sha256`, the SHA-256 of the event log at seal time, so the receipt is
bound to the log.

The receipt is signed with an Ed25519 key when one is available, looked up in
this order:

1. `LOKI_RECEIPT_SIGNING_KEY` (the PEM itself)
2. `LOKI_RECEIPT_SIGNING_KEY_FILE` (a path to the PEM)
3. `~/.loki/keys/receipt-ed25519.pem`, generated on first use (file mode 0600,
   directory 0700)

Print the public key, as a JWK with its key id (`kid`):

```bash
loki receipt key        # same output as: loki keys export
```

### Checking a run

```bash
loki verify              # latest run
loki verify <run id>
loki verify --help       # every option and exit code
```

`loki verify` recomputes the receipt hash, checks its signature, and checks the
event log against it. The event log checks (`checkEventLog` in
`loki-ts/src/engine10/verify_cmd.ts`) are:

- `events.jsonl` exists next to the receipt;
- a prefix of it that ends on a line boundary hashes to `events_sha256`;
- `seq` runs from `0` with no gap, and no line was edited or removed;
- the file holds no blank lines or stray whitespace, which the writer never
  produces;
- no `tamper.detected` event is present (the supervisor writes one when it sees
  the log modified during the run).

A signed receipt also has a signed `log.sealed` line after `run.completed` in
the log, which `loki verify` checks against the same key.

Verdicts and exit codes:

| Exit | Verdict |
|------|---------|
| 0 | VERIFIED |
| 1 | TAMPERED |
| 2 | UNCHECKED (could not be checked, for example no key for the receipt's `kid`) |
| 3 | UNSIGNED (refused unless `--allow-unsigned`) |
| 4 | the receipt is intact but the run's outcome was not VERIFIED |
| 66 | no runs found |

What the check does not cover: lines appended after the seal. The receipt
binds a prefix of the log, and lines after the `log.sealed` line are not
authenticated, so treat only the events up to the seal as covered by the
receipt.

### Checking on another machine

A receipt reads VERIFIED only when the verifier has its public key: the local
key set, `--pubkey <file>`, or a key registered in `loki.yaml`
`receipts.trusted_keys`. With no key for its `kid` the verdict is UNCHECKED
(exit 2).

```bash
loki receipt key > pubkey.jwk          # on the machine that signed
loki verify --pubkey pubkey.jwk <run id or receipt.json>
```

### Exporting and sharing

| Command | What it produces |
|---------|------------------|
| `loki receipt bundle <run id> [--out <dir>]` | a directory with `receipt.json`, `events.jsonl`, `pubkey.jwk` and `VERIFY.md`; check it with `loki verify --pubkey pubkey.jwk receipt.json` |
| `loki receipt bundle --audit <from>..<to> [--out <file.tgz>]` | one archive with every run receipt whose head commit is in the range, an `index.csv` (`run_id,commit,verdict,date`) and a `verify.sh` that re-checks them |
| `loki verify --export-dsse [run id]` | the receipt of a VERIFIED or ALREADY_SATISFIED run as an in-toto Statement in a DSSE envelope; `loki verify` accepts that file too |
| `loki receipt share <id>` | publishes the receipt bundle as a GitHub Gist (secret by default) after a secret scan |
| `loki receipt card <id>` | the receipt as a card to share (`card.svg`, `card-tall.svg`, `card.pdf`, `card.md`), written on this computer; nothing is uploaded |

`verify.sh` in an `--audit` archive runs `LOKI_AUDIT_VERIFIER` if set, else an
installed `loki`, and requires the key id in `LOKI_AUDIT_EXPECT_KID` (or
`--expect-kid`) when given. See [environment-variables.md](environment-variables.md).
`loki receipt list` and `loki receipt show <run id>` read
`.loki/runs/<run id>/receipt.json`.

## 3. Hub actions (`GET /v1/audit`)

The Control Plane writes one row to its table `actions` for each action
taken through it (`packages/control-plane/src/server/audit.ts`). Columns:

| Column | Meaning |
|--------|---------|
| `ts` | ISO-8601 time |
| `actor` | the name of whoever did it: the owner's (`LOKI_ACTOR`, else the account whose token file it is, else `service:hub-token`; see [authentication.md](authentication.md)), a signed-in person's or a token's label (`user:<id>@<org>` or `service:<name>@<org>`), `cli:<name>` for commands that edit the store, and `service:loki-hub` for what the Hub does by itself; never a token |
| `kind` | what was done, for example `run.start`, `run.stop` |
| `target` | what it was done to (clipped to 500 characters) |
| `result` | the outcome, for example `ok`, `refused`, `error` |
| `detail` | free text (clipped to 2000 characters) |
| `org_id` | the organisation whose record was touched; its admins read the row |

The writer never stores secrets. Kinds recorded include run start, stop, retry,
resume and steer; service stop and restart; queue changes (enqueue, cancel,
lease state changes, halt and open-item caps, written by
`routes/queue.ts` into the same table with `queue.` kinds); runner key trust
and forget (`runner.key`, `runner.forget`); accuracy overrides
(`accuracy.override`); workspace saves (`workspace.save`); checkpoint create
and rollback; config writes; merge actions; every answer to a blocked run
(`run.answer`); run removals (`run.remove`) and imports (`runs.import`).

### Reading and exporting

`GET /v1/audit` needs the owner token, or an organisation admin's sign-in or token,
which reads that organisation's rows only. On your own
machine the owner token is the file `~/.loki/control/token`; the examples below read it into
a variable first. Rows come newest first.

```bash
LOKI_CONTROL_TOKEN=$(cat ~/.loki/control/token)
```

| Query | Meaning |
|-------|---------|
| `limit` | rows per page, 1 to 200 (default 50) |
| `cursor` | the `next_cursor` of the previous page |
| `actor` | exact match |
| `kind` | exact match, or a prefix ending in `.` (for example `run.`) |
| `since`, `until` | ISO dates; `since` is inclusive, `until` exclusive |

The answer is `{"actions": [...], "total": N, "next_cursor": "..." or null}`.

```bash
curl -s -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
  "http://127.0.0.1:47821/v1/audit?kind=run.&since=2026-12-01&limit=200"
```

To export every row, page until `next_cursor` is null. The cursor is an offset
into newest-first rows, so rows written while you page shift the pages; fix
`until` to the time you started:

```bash
UNTIL=$(date -u +%Y-%m-%dT%H:%M:%SZ); CURSOR=0
while [ -n "$CURSOR" ]; do
  PAGE=$(curl -s -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
    "http://127.0.0.1:47821/v1/audit?until=$UNTIL&limit=200&cursor=$CURSOR")
  echo "$PAGE" | jq -c '.actions[]'
  CURSOR=$(echo "$PAGE" | jq -r '.next_cursor // empty')
done > hub-actions.jsonl
```

### Run removals (`GET /v1/audit/summary`)

A second table, `audit`, records run removals: `loki control prune`,
`DELETE /v1/runs/<source>/<run>`, and the startup clean-up of test fixture
runs. Each row is written before the rows it describes are deleted.
`GET /v1/audit/summary?days=N` (default 7)
returns counts by action and by actor over the last N days. The export below
(`GET /v1/audit/export`) lists its rows, except the test fixture clean-up ones and
`run.remove` (already in `actions`).

## Getting the records out

`loki audit export [--since DATE] [--format jsonl|csv]` writes runs (who or what started each, from a terminal or a job, and the kind of login), Hub
actions and policy decisions, oldest first. `loki audit stream add` sends the same records to a webhook or a syslog collector as they come. Both are in
[siem-integration.md](siem-integration.md).

## The signed access statement

`GET /v1/audit/statement` returns a file for an auditor: who may do what in one organisation today. An organisation's admin or the Hub owner is answered;
an admin gets their own organisation, and the owner names one with `?org=ID`.

The file holds the roles and what each may do, the people and what each is held to, keys without their secrets, retention, model
endpoints, the region pin, how many people of a company over the organisation read it (by role, not by name), the organisation's record streams
(each address as far as its host), how many streams of the whole Hub also receive its records, the stops in force, and a count and chain hash of the audit records. A part that could not be read
says `unread` with the reason. It is never shown as an empty list.

It also holds:

- `hub_owner`: the Hub owner may do everything in every organisation; `paired_browsers` counts the browsers and phones signed in as the owner.
- `invites`: invites and sign-in links not yet used, taken back or ended, by role and end time, without their secrets. A row with `for_user` is a
  sign-in link, which signs that member in with the role they have when it is used. A listed row may still be refused when used.
- `sign_in`: the provider, whether it is required, `default_role`, `group_claim`, `group_roles`, the e-mail `domains` and `provisioned_only`. A
  `default_role` goes to anyone the identity provider signs in whose groups give no role, unless `provisioned_only` is true. The domains pick the sign-in page for
  an address; they do not limit who may sign in. `unreadable` means the group roles could not be read, so a sign-in gives no role.

The Hub signs the file with its signing key. When it has none, the file says `signed: false` with `why`, and no key is made.

Check a saved file with `loki control audit check FILE [--pubkey PEM]`. Use `--pubkey` on a machine other than the Hub. It exits 0 when the signature
holds, 1 when the file was edited, is unsigned or is signed by an unknown key, and 2 for a usage error. The signature shows the file is as this Hub
wrote it, no more.

## Gaps

- Rows are kept until an organisation's admin sets a retention (`loki enterprise retention <org> --audit DAYS`); each prune is a row of its own, and
  the rows that hold a setting are never pruned.
- Actions taken outside the Hub, such as a `loki start` on a laptop, are not in
  the `actions` table; their record is the run's event log and receipt.
- An `actions` row can be missing: the writer never fails the action it
  records, so if the insert fails the action still happens with no row.
- The name of the Hub's owner is the account that holds the token file. People who sign in through an identity provider are recorded as themselves
  ([authentication.md](authentication.md)).
- The receipt is signed with a key on the machine that ran the run. It shows the
  log was not changed after the seal by anyone without that key; it does not
  protect against someone who controls that machine and its key. See
  [AUDIT-CHAIN-THREAT-MODEL.md](AUDIT-CHAIN-THREAT-MODEL.md).

## OpenTelemetry is not an audit log

Trace export (`LOKI_TRACE_ENDPOINT`, or `LOKI_TRACE_FILE` for a folder) sends a run's spans
while it runs, and each deploy, yes and take-back of its build when it happens. It is for tracing and dashboards: it is not signed, a span the
collector could not take is only kept for the next start, and nothing checks it.
See [environment-variables.md](environment-variables.md).

In the Hub, **Recording** describes the selected run. It flags a missing start, a
break in event numbering or a run without a recorded end. Consecutive events
cannot prove that every action was captured. A resumed run waits for its own end.

Tool calls come from the outside log when its chain matches the run's recorded
digest. Otherwise the timeline uses session summaries, which include at most the
five longest calls per session. Both sources describe what the session reported.
Neither records individual tool exits. The timeline shows unknown outcomes for
these calls, and OpenTelemetry exports them with unset status. This does not
change the verification verdict or authorize a merge.

## Logs from older installs

`autonomy/lib/audit_verify.py` now only verifies the hash-chained logs an older install
wrote under `~/.loki/dashboard/audit/`:

```bash
python3 autonomy/lib/audit_verify.py verify ~/.loki/dashboard/audit
python3 autonomy/lib/audit_verify.py tip ~/.loki/dashboard/audit
python3 autonomy/lib/audit_verify.py prefix ~/.loki/dashboard/audit <n>
```

`verify_log_integrity()` can be imported from the same file. That chain is
unkeyed: it detects corruption and truncation, not a deliberate rewrite (see
[AUDIT-CHAIN-THREAT-MODEL.md](AUDIT-CHAIN-THREAT-MODEL.md)).

The agent hash chain (`<project>/.loki/audit/audit.jsonl`, `src/audit/log.js`)
also has no writer: the subscriber that wrote it was removed with the legacy
loop. `loki compliance snapshot` still reads that chain if one is present, and
reports zero entries when it is not.

## See also

- [SIEM Integration](siem-integration.md)
- [Authentication](authentication.md) and [Authorization](authorization.md)
- [AUDIT-CHAIN-THREAT-MODEL.md](AUDIT-CHAIN-THREAT-MODEL.md)
