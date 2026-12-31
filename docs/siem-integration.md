# SIEM Integration Guide

How to get Loki's records into a Security Information and Event Management
(SIEM) system, and what Loki does not do for you.

Two ways out of the Hub, with the same records: an export you load yourself, and a stream the Hub sends as things happen.

```bash
loki audit export --since 2026-12-01 --format csv > loki-audit.csv     # or jsonl; --org ID for one organisation
loki audit stream add siem --to https://siem.example.com/in --secret env:SIEM_KEY     # a webhook, signed with the key
loki audit stream add splunk --to https://splunk.example.com:8088/services/collector/raw --secret file:/run/secrets/hec --auth-header Authorization
loki audit stream add logs --to syslog+tls://logs.example.com:6514
loki audit stream list
```

For Splunk, the file must hold `Splunk <token>`; Loki sends it as the header value unchanged.

Each record is one JSON object with the same fields: `type` (`run`, `action`, `policy` or `network`), `ts`, `org`, `id`, `actor`, `action`, `target`, `result`, `detail`,
`repo`, `issue`, and for a run `started_by`, `session` (`attended`: a person at a terminal, `unattended` or `ci`), `trigger` (`cli`, `hub`, `queue`, `ci` or
`github:<event>`), `login_kind` (`subscription`, `oauth_token`, `api_key`, `bedrock`, `vertex` or `foundry`, never a value), `runner`, `provider`, `model`,
`loki_version`, `ended_at`, `pr_url` and `cost_usd`. A run is one record when it starts and one when it ends. Runs of a Loki older than this field set leave them
empty. Sign-ins, and refused ones, are actions of kind `sign_in`.

How the stream delivers: at least once and in order within each kind of record. A webhook gets `{"source": "loki-hub", "records": [...]}` of up to 200 records;
any answer but a 2xx is tried again after 5 seconds, then after growing pauses of at most an hour, and nothing later of that kind is sent before it. A batch sent
again has the same `x-loki-delivery` header. `x-loki-signature` is `sha256=` and the HMAC-SHA256 of the body with your key; with `--auth-header` the key goes in that
header instead. Syslog is RFC 5424 over TCP or TLS, facility 13, one message per record with its length before it; a collector never answers, so what it
drops after taking it is not sent again. Every text passes the redactor, and the key is read from where you say at each send, never stored; a variable that holds it needs a name that reads as a secret (`_SECRET`, `_TOKEN` or `_KEY`). The Hub sends every
few seconds while it runs; `loki audit stream list` says when the last batch was taken and why one was not.

The records themselves are described in [audit-logging.md](audit-logging.md).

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
| Runs, Hub actions, policy decisions | the Hub's store | `loki audit export`, `GET /v1/audit/export`, or `loki audit stream` |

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
  API-access events. Sign-ins to the Hub are in the export and the stream above.
- A copy in your SIEM is not signed. To check a run, use `loki verify` on the
  original files, or keep a `loki receipt bundle` next to the copy.

## No CEF or Splunk HEC exporter

Loki has no CEF formatter or Splunk HEC sender. An unused module that had them
(`src/observability/siem-export.js`, with `LOKI_SPLUNK_HEC_URL`,
`LOKI_SPLUNK_HEC_TOKEN`, `LOKI_SPLUNK_HEC_INDEX`, `LOKI_SPLUNK_HEC_SOURCETYPE`,
`LOKI_CEF_VENDOR` and `LOKI_CEF_PRODUCT`) was removed: nothing called it, so
those settings never sent anything. For a Splunk collector use the stream above with its raw endpoint.

## OpenTelemetry vendor templates (Datadog, Honeycomb)

`loki start` sends traces to `LOKI_TRACE_ENDPOINT` (OTLP over HTTP) when it is set, and
nothing otherwise. Traces are for observability; they are not an audit record. The
body is JSON; a receiver that answers 415 to JSON is sent the same spans as protobuf.
Spans carry `loki.*` names, and model calls, sessions and tools also carry the
OpenTelemetry GenAI names (`gen_ai.*`), where input tokens include the cached ones. The
settings below are recipes to copy into your shell.

### Datadog

```bash
# Local Datadog Agent OTLP receiver
export LOKI_TRACE_ENDPOINT=http://localhost:4318
```

### Honeycomb

```bash
export LOKI_TRACE_ENDPOINT=https://api.honeycomb.io   # or https://api.eu1.honeycomb.io
export LOKI_TRACE_HEADERS="x-honeycomb-team=YOUR_API_KEY,x-honeycomb-dataset=loki"
```

`OTEL_EXPORTER_OTLP_HEADERS` is read when `LOKI_TRACE_HEADERS` is unset. With
`LOKI_TRACE_ENDPOINT` set, `OTEL_EXPORTER_OTLP_TRACES_HEADERS` is read before it, and
`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf` sends protobuf from the first request.
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` alone turns nothing on. All header variables are
kept out of every session. `LOKI_OTEL_ENDPOINT`, the older name of
`LOKI_TRACE_ENDPOINT`, still works and each run says the new name in one line.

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

- The stream has no UDP syslog: a lost message could not be sent again.
- A run the Hub marks stopped because its process is gone has no end record in the stream; the action `run.stopped` says so.
- There is no CEF or HEC sender.

## See Also

- [Audit Logging](audit-logging.md)
- [Authentication Guide](authentication.md)
- [Trace settings](environment-variables.md)
- [Network Security](network-security.md)
