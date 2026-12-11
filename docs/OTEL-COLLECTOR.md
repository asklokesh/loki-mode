# Loki traces in Grafana, Honeycomb and Datadog

`loki start` does not export traces by itself. The OTEL bridge, `src/observability/otel-bridge.js`, does: a process you start by hand that sends OTLP/HTTP traces to `LOKI_OTEL_ENDPOINT` (path `/v1/traces`). With `LOKI_OTEL_GENAI=1` it reads the finished runs under `.loki/runs/<id>/events.jsonl` and maps each run's engine10 events to `gen_ai` spans: `invoke_agent loki` for the run, `stage <name>` per stage, `execute_tool <name>` per tool call. Without `LOKI_OTEL_GENAI=1` it exports no Loki 10 run. Prompt and completion content never reach a span, and unknown token usage is absent, not 0.

The collector config `config/otel-collector/loki-collector.yaml` fans those spans out to three backends.

## Use it

1. Set the credentials for the vendors you use (the config reads them from the environment, nothing is stored in the file):
   - Grafana Cloud: `GRAFANA_OTLP_ENDPOINT`, `GRAFANA_OTLP_AUTH` (the full header value, `Basic <base64 instanceId:token>`).
   - Honeycomb: `HONEYCOMB_API_KEY` (ingest key).
   - Datadog: `DD_API_KEY`, `DD_SITE` (for example `datadoghq.com`). Needs a collector build that includes the Datadog exporter (collector-contrib).
2. Start the collector: `otelcol-contrib --config config/otel-collector/loki-collector.yaml`.
3. Start the bridge from the project directory (it reads `./.loki`, or `$LOKI_DIR` when set) and leave it running: `LOKI_OTEL_ENDPOINT=http://localhost:4318 LOKI_OTEL_GENAI=1 node <loki install>/src/observability/otel-bridge.js`. From a checkout of this repository the path is `src/observability/otel-bridge.js`; from an npm install it is `$(npm root -g)/loki-mode/src/observability/otel-bridge.js`. Stop it with Ctrl-C.
4. Run `loki start ...` as usual in that directory.

What the bridge does and does not do:

- It polls every 500 ms and exports a run once its `events.jsonl` has a `run.completed` event. A run still in progress is not exported until it ends.
- It remembers exported runs only in memory, so each time you start it, it exports every finished run in `.loki/runs/` again.
- Every run it exports in one session shares one trace id: `LOKI_TRACE_ID` when set, otherwise a random id chosen at start.

To use a subset of vendors, edit only `service.pipelines.traces.exporters` and list the vendors you use. The collector validates every defined exporter even when it is not listed, so the required fields of the other vendors carry inert defaults (`https://unset.invalid` for the Grafana endpoint, `unset` for the Datadog key, `datadoghq.com` for the Datadog site). Those defaults are never used by a vendor that is not in the list, and are not credentials. A listed vendor with its variables unset sends to the inert default and fails at export time, so set the variables for every vendor you list.
