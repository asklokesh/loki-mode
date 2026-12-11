# SIEM Integration Guide

How to get Loki's records into a Security Information and Event Management
(SIEM) system, and what Loki does not do for you.

Loki has no built-in SIEM forwarding. Nothing Loki runs sends audit records to
syslog, Splunk, Elastic, QRadar, ArcSight or Datadog on its own. What you can
ship is described below; the records themselves are described in
[audit-logging.md](audit-logging.md).

> Removed: syslog forwarding (`LOKI_AUDIT_SYSLOG_HOST`, `LOKI_AUDIT_SYSLOG_PORT`,
> `LOKI_AUDIT_SYSLOG_PROTO`) and the dashboard audit log under
> `~/.loki/dashboard/audit/` that earlier versions of this page told you to
> tail. Both belonged to the removed Python dashboard server; nothing writes
> that directory now. The `.loki/config.yaml` `enterprise.siem` blocks
> (syslog, Splunk, correlation rules, alerts) that earlier versions showed were
> never read by any code.

## What there is to ship

| Record | Where | How to get it out |
|--------|-------|-------------------|
| Run event log | `<repo>/.loki/runs/<run id>/events.jsonl` (JSON Lines) | have your log shipper read the file |
| Receipt | `<repo>/.loki/runs/<run id>/receipt.json` | have your log shipper read the file, or `loki receipt bundle` |
| Hub actions | Control Plane SQLite table `actions` | page `GET /v1/audit` and write the rows to a file your shipper reads |

## Run event logs and receipts

Each run's event log is a JSON Lines file, one envelope per line
(`{v, seq, ts, run, type, stage, data}`). Any shipper that tails JSON Lines
files can read it. Point it at the runs directory of each repository Loki works
in, for example with Filebeat:

```yaml
# /etc/filebeat/inputs.d/loki-runs.yml
filebeat.inputs:
  - type: filestream
    id: loki-runs
    paths:
      - /path/to/repo/.loki/runs/*/events.jsonl
    parsers:
      - ndjson:
          target: ""
          add_error_key: true
    fields:
      application: loki-mode
```

Other shippers (the Splunk Universal Forwarder, the Datadog Agent) work the same
way: monitor `.loki/runs/*/events.jsonl` as JSON Lines.

Things to know before you build detections on it:

- The files live inside each repository Loki ran in, not in one central place.
- The event types are Loki's run events (`run.started`, stage events,
  `run.completed`, `receipt.sealed`, `tamper.detected` and so on), not login or
  API-access events. Loki has no authentication events to send.
- A copy in your SIEM is not signed. To check a run, use `loki verify` on the
  original files, or keep a `loki receipt bundle` next to the copy.

## Hub actions

Actions taken through the Control Plane are rows in its `actions` table. The
only way out is `GET /v1/audit` with the owner token. A small job can page it
and write JSON Lines for your shipper to pick up:

```bash
UNTIL=$(date -u +%Y-%m-%dT%H:%M:%SZ); CURSOR=0
while [ -n "$CURSOR" ]; do
  PAGE=$(curl -s -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" \
    "http://127.0.0.1:47821/v1/audit?since=$SINCE&until=$UNTIL&limit=200&cursor=$CURSOR")
  echo "$PAGE" | jq -c '.actions[]'
  CURSOR=$(echo "$PAGE" | jq -r '.next_cursor // empty')
done >> /var/log/loki/hub-actions.jsonl
```

Set `SINCE` to the `UNTIL` of the previous run of the job. Query parameters,
row fields and the list of recorded kinds are in
[audit-logging.md](audit-logging.md#3-hub-actions-get-v1audit).

## Event export module (CEF and Splunk HEC)

`src/observability/siem-export.js` is a library with two formatters and a
sender:

- `toCEF(entry)` turns an entry into one CEF line, escaping header pipes and
  backslashes and extension `=` and newlines. Entries with `success: false` get
  severity 8.
- `toHEC(entry)` wraps an entry in a Splunk HEC envelope (epoch-seconds `time`,
  `sourcetype`, optional `index`, the raw `event`).
- `createHECSenderFromEnv()` returns a sender when `LOKI_SPLUNK_HEC_URL` is
  set, else `null`. It accepts only `http:` and `https:` URLs; send errors are
  logged, never thrown.

| Variable | Description |
|----------|-------------|
| `LOKI_SPLUNK_HEC_URL` | Splunk HEC collector URL; the sender exists only when it is set |
| `LOKI_SPLUNK_HEC_TOKEN` | HEC auth token, sent as `Authorization: Splunk <token>` |
| `LOKI_SPLUNK_HEC_INDEX` | target index (optional) |
| `LOKI_SPLUNK_HEC_SOURCETYPE` | sourcetype (default `loki:audit`) |
| `LOKI_CEF_VENDOR`, `LOKI_CEF_PRODUCT` | CEF vendor and product header fields |

Gap: nothing in Loki calls this module. Setting `LOKI_SPLUNK_HEC_URL` alone
sends nothing. The formatters expect the field names of the removed dashboard
audit entries (`action`, `user_id`, `resource_type`, `success`, `details`), so
to use them for run events or Hub actions you write the caller and map the
fields yourself.

## OpenTelemetry vendor templates (Datadog, Honeycomb)

The OTEL bridge (`src/observability/otel-bridge.js`, a process you start by
hand; see [OTEL-COLLECTOR.md](OTEL-COLLECTOR.md)) sends traces to
`LOKI_OTEL_ENDPOINT`; with `LOKI_OTEL_GENAI=1` it exports each finished run
under `.loki/runs/` as spans. `loki start` alone sends nothing. Traces are for
observability; they are not an audit record. `OTEL_TEMPLATES` in
`src/observability/siem-export.js` produce the environment variables for two
vendors; they are recipes to copy into your shell, not code that sends
anything.

### Datadog

```bash
# Local Datadog Agent OTLP receiver
export LOKI_OTEL_ENDPOINT=http://localhost:4318
export LOKI_SERVICE_NAME=loki-mode
```

### Honeycomb

```bash
export LOKI_OTEL_ENDPOINT=https://api.honeycomb.io   # or https://api.eu1.honeycomb.io
export LOKI_SERVICE_NAME=loki-mode
export OTEL_EXPORTER_OTLP_HEADERS="x-honeycomb-team=YOUR_API_KEY,x-honeycomb-dataset=loki"
```

`OTEL_EXPORTER_OTLP_HEADERS` is not read by Loki's own code. It takes effect
only when the optional `@opentelemetry` packages are installed, because their
exporter reads it; Loki's built-in fallback exporter sends no extra headers. A
vendor that needs an API key header therefore needs those packages, or a local
agent or collector that holds the key.

## GitHub Enterprise SAML SSO

Loki does not ingest GitHub Enterprise SAML or SSO sign-in events. Those live
in the GitHub audit log API. Stream the GitHub Enterprise audit log to your
SIEM with GitHub's own streaming, and correlate on the repository and time with
Loki's run events.

## Compliance reporting

Loki does not generate framework-specific compliance reports. `loki compliance`
has only `snapshot`, which reads the agent hash chain under
`.loki/audit/audit.jsonl`; nothing writes that chain any more, so a snapshot
reports zero entries. The evidence Loki gives you is each run's event log and
signed receipt, and the Hub `actions` rows. `loki receipt bundle --audit
<from>..<to>` packs every run receipt in a commit range with an `index.csv`
and a `verify.sh` an auditor can run. Build framework reporting in your SIEM.

## Gaps

- No built-in forwarding to syslog or any SIEM, and no streaming.
- No export of Hub `actions` rows other than paging `GET /v1/audit`.
- No retention setting for Hub `actions` rows (rows with `queue.` kinds are
  deleted after `LOKI_QUEUE_RETENTION_DAYS`, default 30).
- No authentication or login events.
- The CEF and HEC module has no caller.

## See Also

- [Audit Logging](audit-logging.md)
- [Authentication Guide](authentication.md)
- [OTEL-COLLECTOR.md](OTEL-COLLECTOR.md)
- [Network Security](network-security.md)
