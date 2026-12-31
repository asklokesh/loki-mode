# Audit Logging

What Loki records about what it did, how to read and export each record, and
what is missing. The full reference is
[docs/audit-logging.md](../docs/audit-logging.md).

---

## The three records

| Record | Where | Covers |
|--------|-------|--------|
| Run event log | `<repo>/.loki/runs/<run id>/events.jsonl` | everything one run did; written only by the run's supervisor |
| Receipt | `<repo>/.loki/runs/<run id>/receipt.json` | the run's outcome, sealed at the end of the run, bound to the event log and signed |
| Hub actions | the Control Plane's SQLite table `actions`, read with `GET /v1/audit` | actions taken through the Hub |

A `loki start` run on a laptop writes the first two only. The Hub table exists
only where `loki control serve` runs, and only for actions sent through it.

> Removed: the dashboard audit log (`~/.loki/dashboard/audit/`), its syslog
> forwarding, `loki enterprise audit`, `loki audit log`, `loki audit count`,
> `loki audit link-manifest`, `loki audit verify-manifest`, and the settings
> `LOKI_AUDIT_DISABLED`, `LOKI_ENTERPRISE_AUDIT`, `LOKI_AUDIT_SYSLOG_HOST`,
> `LOKI_AUDIT_SYSLOG_PORT`, `LOKI_AUDIT_SYSLOG_PROTO`, `LOKI_AUDIT_MAX_SIZE_MB`,
> `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_NO_INTEGRITY` and
> `LOKI_AUDIT_RETENTION_DAYS`. Nothing has written the dashboard log since the
> Python dashboard server was removed. `LOKI_AUDIT_LOG` is accepted and
> ignored. `python3 autonomy/lib/audit_verify.py verify|tip <dir>` still checks a log an
> older install left behind.

---

## Run event log

Append-only JSON Lines. Each line is an envelope
`{v, seq, ts, run, type, stage, data}`; `seq` starts at 0 and rises by one with
no gaps.

```bash
jq -c . .loki/runs/<run id>/events.jsonl                     # every event
jq -r .type .loki/runs/<run id>/events.jsonl | sort | uniq -c  # counts by type
```

## Receipt

Sealed at the end of the run. It records `events_sha256`, the SHA-256 of the
event log at seal time, and is signed with an Ed25519 key from
`LOKI_RECEIPT_SIGNING_KEY`, else `LOKI_RECEIPT_SIGNING_KEY_FILE`, else
`~/.loki/keys/receipt-ed25519.pem` (generated on first use).

```bash
loki verify               # latest run
loki verify <run id>      # exit 0 VERIFIED, 1 TAMPERED, 2 UNCHECKED, 3 UNSIGNED, 4 run outcome not verified
loki receipt key          # the public key (JWK with kid), same as loki keys export
```

`loki verify` checks the signature, that `events.jsonl` exists, that a
line-aligned prefix of it hashes to `events_sha256`, that `seq` has no gaps,
and that no `tamper.detected` event is present. Lines appended after the seal
are not covered by the receipt. On another machine, pass the public key with
`--pubkey <file>`; without a key for the receipt's `kid` the verdict is
UNCHECKED.

Export:

| Command | Produces |
|---------|----------|
| `loki receipt bundle <run id>` | receipt, event log, public key and `VERIFY.md` in one directory |
| `loki receipt bundle --audit <from>..<to>` | a `.tgz` of every receipt in a commit range with `index.csv` and `verify.sh` (honours `LOKI_AUDIT_VERIFIER` and `LOKI_AUDIT_EXPECT_KID`) |
| `loki verify --export-dsse [run id]` | the receipt as an in-toto Statement in a DSSE envelope |
| `loki receipt share <id>` / `loki receipt card <id>` | a GitHub Gist of the proof page / a card to share as SVG, PDF and text |

---

## Hub actions: `GET /v1/audit`

One row per action taken through the Control Plane: `ts`, `actor`, `kind`,
`target` (clipped to 500 characters), `result`, `detail` (clipped to 2000). The
writer never stores secrets. Kinds include run start, stop, retry, resume and
steer; service stop and restart; queue changes (`queue.` kinds); runner key
trust and forget; accuracy overrides; workspace saves; checkpoints; config
writes. Every answer to a blocked run is recorded, the owner's included.

A token is always required: the owner token, or a token with `org:admin`, which
reads its own organisation's rows.

| Query | Meaning |
|-------|---------|
| `limit` | 1 to 200 (default 50) |
| `cursor` | `next_cursor` from the previous page |
| `actor` | exact match |
| `kind` | exact, or a prefix ending in `.` such as `run.` |
| `since`, `until` | ISO dates |

```bash
curl -s -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
  "http://127.0.0.1:47821/v1/audit?kind=run.&limit=200"
# -> {"actions": [...], "total": N, "next_cursor": "50" or null}
```

A second table, `audit`, records run removals (`loki control prune`,
`DELETE /v1/runs/<source>/<run>`); `GET /v1/audit/summary?days=N` returns its
counts.

---

## Getting the records out

`loki audit export` writes runs, Hub actions and policy decisions as JSON lines or CSV; `loki audit stream add NAME --to URL` sends them to a webhook or a
syslog collector as they come. See [docs/siem-integration.md](../docs/siem-integration.md).

---

## Gaps

- Rows are kept until an organisation's admin sets a retention (`loki enterprise retention <org> --audit DAYS`).
- Actions outside the Hub (a `loki start` on a laptop) are not in the `actions`
  table; their record is the run's event log and receipt.
- The receipt key lives on the machine that ran the run, so a receipt does not
  protect against someone who controls that machine.

OpenTelemetry export (`LOKI_TRACE_ENDPOINT`, see
[docs/environment-variables.md](../docs/environment-variables.md)) is for tracing, not an
audit log.

---

## See Also

- [[Enterprise Features]] - All enterprise features
- [[Security]] - Security best practices
- [[API Reference]] - API endpoints
- [[Network Security]] - Network egress control
