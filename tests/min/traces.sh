#!/usr/bin/env bash
# traces: every run leaves the whole record a trace needs, with or without a collector. A made-up run log gives a session span, a model_call span and an act span
# under one trace id; a worker's model.call or act line is dropped; no attribute holds a path or task text; the child ledger becomes model.call events once; the ids
# a session is told are the run's and its own. Every model call has a span: fixtures/span-gates.ts (read from the syntax tree).
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

mkdir -p "$T/repo/.loki/metrics"
cat > "$T/traces.ts" <<'TS'
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, repo] = [process.argv[2]!, process.argv[3]!];
const ids = await import(`${root}/loki-ts/src/trace/ids.ts`), sp = await import(`${root}/loki-ts/src/trace/spans.ts`), rec = await import(`${root}/loki-ts/src/trace/record.ts`);
const sup = await import(`${root}/loki-ts/src/engine10/supervisor.ts`), ev = await import(`${root}/loki-ts/src/engine10/events.ts`);
const leg = (name: string, ok: boolean, detail: unknown = ""): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
const RUN = "e10-trace-a", OTHER = "e10-trace-b", TASK = "fix the login bug in the billing module", TRACE = "0123456789abcdef0123456789abcdef";
let seq = 0;
const line = (run: string, type: string, stage: string | null, data: Record<string, unknown>, at: string) => ({ v: 1 as const, seq: seq++, ts: `2026-12-01T00:${at}.000Z`, run, type, stage, data });
const log = (run: string) => [
  line(run, "run.started", null, { trace_id: TRACE, goal_id: "g1", change_id: "chg-1", title: TASK }, "00:00"),
  line(run, "work.step", null, { work_id: "chg-1", step: "start", say: "Starting", attempts: 1, usd: null }, "00:01"),
  line(run, "stage.started", "implement", {}, "00:02"),
  line(run, "session.started", "implement", { session_id: "impl-1", agent_id: `${run}/impl-1`, role: "builder", provider: "claude", model: "claude-sonnet-5-5", cwd: "/Users/someone/code/billing" }, "00:03"),
  line(run, "session.ended", "implement", { session_id: "impl-1", exit: "done" }, "00:30"),
  line(run, "cost", "implement", { session_id: "impl-1", usd: 0.5, input_tokens: 100, output_tokens: 50, cache_read_tokens: 10, cache_creation_tokens: 5 }, "00:30"),
  line(run, "stage.completed", "implement", { verdict: "done" }, "00:31"),
  line(run, "stage.started", "pr", {}, "00:40"),
  line(run, "act.intent", "pr", { key: "k1", act: "branch.push", target: `/tmp/x/${TASK}` }, "00:41"),
  line(run, "act.result", "pr", { key: "k1", act: "branch.push", target: "x", outcome: "done" }, "00:42"),
  line(run, "act.intent", "pr", { key: "k2", act: "pr.open", target: "x" }, "00:43"),
  line(run, "act.result", "pr", { key: "k2", act: "pr.open", target: "x", outcome: "not_done" }, "00:44"),
  line(run, "stage.completed", "pr", {}, "00:45"),
  line(run, "model.call", null, { call_id: "c1", phase: "judge-review-adjudicate", role: "judge", model: "claude-haiku-5-5", input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0, usd: 0.25, outcome: "ok", source: "claude-json" }, "00:46"),
  line(run, "model.call", null, { call_id: "c2", phase: "docs", role: "judge", model: "", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, usd: null, outcome: "unmeasured", source: "ts-spawn" }, "00:47"),
  line(run, "run.completed", null, { verdict: "VERIFIED" }, "00:50"),
];
const a = sp.spansOf(log(RUN), TRACE, "g1"), kinds = (s: any[]) => s.map((x) => x.kind);
leg("T1 a made-up log gives a session span, a model_call span and an act span under one trace id", ["session", "model_call", "act", "run", "stage"].every((k) => kinds(a).includes(k)) && a.every((s: any) => s.traceId === TRACE), kinds(a));
const call = a.filter((s: any) => s.kind === "model_call"), acts = a.filter((s: any) => s.kind === "act"), sess = a.find((s: any) => s.kind === "session");
leg("T2 a model call is a span of its own with its model and dollars, and a call with no dollars says so rather than 0", call.length === 2 && call[0].attributes["loki.usd"] === 0.25 && call[0].attributes["loki.model"] === "claude-haiku-5-5" && call[1].attributes["loki.usd"] === undefined && call[1].attributes["loki.outcome"] === "unmeasured", call.map((c: any) => c.attributes));
leg("T3 an act that was not done is a span with ok false, and one that was done is ok", acts.length === 2 && acts[0].ok === true && acts[1].ok === false && acts[1].attributes["loki.act"] === "pr.open", acts.map((c: any) => [c.ok, c.attributes]));
leg("T4 span dollars add up to the run's cost: the session's plus the model calls'", Math.abs(a.reduce((t: number, s: any) => t + (typeof s.attributes["loki.usd"] === "number" ? s.attributes["loki.usd"] : 0), 0) - 0.75) < 1e-9, a.map((s: any) => s.attributes["loki.usd"]));
leg("T5 a session that ended in error is ok false", (() => { const bad = log(RUN).map((e) => e.type === "session.ended" ? { ...e, data: { ...e.data, exit: "error" } } : e); return sp.spansOf(bad, TRACE).find((s: any) => s.kind === "session").ok === false; })());
const text = JSON.stringify(a.map((s: any) => s.attributes));
const slashed = a.flatMap((s: any) => Object.entries(s.attributes)).filter(([k, v]) => typeof v === "string" && /[\\/]/.test(v as string) && k !== "loki.agent");
leg("T6 no attribute holds a path or task text", slashed.length === 0 && !text.includes("billing") && !text.includes("login") && !text.includes("/tmp"), slashed);
leg("T7 only the names of the contract are attributes", a.every((s: any) => Object.keys(s.attributes).every((k) => sp.ALLOWED_ATTRIBUTES.has(k))) && sp.ALLOWED_ATTRIBUTES.has("loki.goal") && sp.ALLOWED_ATTRIBUTES.has("loki.cache_write_tokens"));
const b = sp.spansOf(log(OTHER), TRACE, "g1"), mine = new Set(a.map((s: any) => s.spanId));
leg("T8 two runs of one trace share no span id except the goal's", b.every((s: any) => s.kind === "goal" || !mine.has(s.spanId)) && new Set(a.map((s: any) => s.spanId)).size === a.length, a.length);
leg("T9 the run span carries the goal, the work and the try", (() => { const r = a.find((s: any) => s.kind === "run"); return r.attributes["loki.goal"] === "g1" && r.attributes["loki.work"] === "chg-1" && r.attributes["loki.try"] === 2 && r.parentSpanId === ids.spanIdOf(TRACE, "goal", "g1"); })());
// the worker's word
mkdirSync(join(repo, ".loki", "runs", RUN), { recursive: true });
const evPath = join(repo, ".loki", "runs", RUN, "events.jsonl");
const slog = new sup.SupervisorLog(evPath, RUN);
const drop = (type: string, data: Record<string, unknown>) => slog.ingest(JSON.stringify({ type, stage: null, data }));
leg("T10 a worker line of type model.call, act.intent or act.result is dropped", drop("model.call", { call_id: "x" }) === null && drop("act.intent", { key: "x" }) === null && drop("act.result", { key: "x" }) === null && ev.readEvents(evPath).length === 0);
// the ids
leg("T11 a valid LOKI_TRACE_ID is kept; a goal gives the same id every time; a run with neither gets a fresh one", ids.traceIdFor({ LOKI_TRACE_ID: TRACE }, "r") === TRACE && ids.traceIdFor({ LOKI_GOAL_ID: "g" }, "r1") === ids.traceIdFor({ LOKI_GOAL_ID: "g" }, "r2") && ids.traceIdFor({ LOKI_GOAL_ID: "g" }, "r") !== ids.traceIdFor({ LOKI_GOAL_ID: "h" }, "r") && ids.traceIdFor({}, "r") !== ids.traceIdFor({}, "r") && /^[0-9a-f]{32}$/.test(ids.traceIdFor({ LOKI_TRACE_ID: "nope" }, "r")));
leg("T12 a log's trace id is read from its run.started line, never worked out again", ids.traceIdOfLog(log(RUN)) === TRACE && ids.traceIdOfLog([]) === null && ids.traceIdOfLog([line(RUN, "run.started", null, {}, "00:00")]) === null);
leg("T13 the outer-only names include the file sink", ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_FILE") && ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_ENDPOINT") && ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_HEADERS"));
leg("T14 traceparent and link", ids.traceparentOf(TRACE, "abcdefabcdefabcd") === `00-${TRACE}-abcdefabcdefabcd-01` && ids.traceLink("https://t.example/{trace_id}", TRACE) === `https://t.example/${TRACE}` && ids.traceLink("http://t.example/{trace_id}", TRACE) === null && ids.traceLink(undefined, TRACE) === null);
writeFileSync(evPath, log(RUN).slice(0, 1).map((e) => JSON.stringify(e)).join("\n") + "\n");
const seat = { runId: RUN, sessionId: "impl-1", stage: "implement", provider: "claude", role: "builder", agentId: `${RUN}/impl-1`, forPerson: "x", repoDir: repo, runDir: null, cwd: repo, box: "process" };
const env = rec.traceSeatEnv(seat, { LOKI_TRACEPARENT: "00-ffffffffffffffffffffffffffffffff-ffffffffffffffff-01", TRACEPARENT: "bad", LOKI_TRACE_ID: "f".repeat(32) });
leg("T15 a session is told the run's trace and its own span as the parent, whatever its environment said", env.LOKI_TRACE_ID === TRACE && env.LOKI_TRACEPARENT === `00-${TRACE}-${ids.spanIdOf(TRACE, "session", `${RUN}|impl-1`)}-01` && env.TRACEPARENT === env.LOKI_TRACEPARENT, env);
leg("T16 the parent a session is told is the span the session gets", env.LOKI_TRACEPARENT.split("-")[2] === sess.spanId, [env.LOKI_TRACEPARENT, sess.spanId]);
// the child ledger
const lokiRoot = join(repo, ".loki");
const L = (o: Record<string, unknown>) => JSON.stringify(o);
writeFileSync(join(lokiRoot, "metrics", "child-sessions.jsonl"), [
  L({ run_id: RUN, phase: "judge-review-adjudicate", model: "claude-haiku-5-5", input_tokens: 10, output_tokens: 5, cache_creation_tokens: 0, cache_read_tokens: 2, usd: 0.01, source: "claude-json" }),
  L({ run_id: RUN, phase: "docs", model: "", input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, source: "ts-spawn", cost_status: "unmeasured" }),
  L({ run_id: RUN, phase: "council", model: "claude-opus-5", input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, usd: 0, source: "claude-json" }),
  L({ run_id: OTHER, phase: "docs", model: "m", input_tokens: 1, output_tokens: 1, cache_creation_tokens: 0, cache_read_tokens: 0, usd: 1, source: "x" }),
  '{"run_id":"e10-trace-a","phase":"torn',
].join("\n") + "\n");
const out: { t: string; d: any }[] = [];
const n1 = rec.noteCalls((t: string, d: any) => { out.push({ t, d }); slog.append(t, null, d); }, lokiRoot, RUN);
leg("T17 this run's child lines become model.call events: dollars when measured, 'unmeasured' with null when not, and a $0 line with no usage is not a measurement", n1 === 3 && out.every((o) => o.t === "model.call") && out[0]!.d.usd === 0.01 && out[0]!.d.outcome === "ok" && out[1]!.d.usd === null && out[1]!.d.outcome === "unmeasured" && out[2]!.d.usd === null && out[2]!.d.outcome === "unmeasured", out);
const n2 = rec.noteCalls((t: string, d: any) => { out.push({ t, d }); }, lokiRoot, RUN);
leg("T18 a second call writes none that the log already holds", n2 === 0 && out.length === 3, n2);
leg("T19 a call that has no ledger writes none", rec.noteCalls(() => { throw new Error("none"); }, join(repo, "nowhere", ".loki"), RUN) === 0);
leg("T20 the written events make model_call spans", sp.spansOf(ev.readEvents(evPath), TRACE).filter((s: any) => s.kind === "model_call").length === 3);
TS
res="$(cd "$ROOT/loki-ts" && env -u LOKI_DIR LOKI_E10_RUN_ID= bun "$T/traces.ts" "$ROOT" "$T/repo" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 20 ] || bad "traces: expected 20 passing legs: $(grep -v '^PASS ' <<< "$res" | tail -5)"

echo "TEST: the check that names where two places disagree (fixtures/drift.ts)"
mkdir -p "$T/drift/home"
res="$(env HOME="$T/drift/home" bun "$ROOT/tests/min/fixtures/drift.ts" "$ROOT" "$T/drift" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "drift: ${l#PASS }" ;; FAIL\ *) bad "drift: ${l#FAIL }" ;; esac; done <<< "$res"
case "$res" in *PASS*) ;; *) bad "drift printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

echo "TEST: what is sent, and what loki doctor says of each answer (fixtures/safe-trace.ts, stand-in on 127.0.0.1)"
mkdir -p "$T/send/home"
res="$(env HOME="$T/send/home" LOKI_CONTROL=0 bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/safe-trace.ts" "$ROOT" 2>&1)"; rc=$?
while IFS= read -r l; do case "$l" in ok\ *) ok "send: ${l#ok }" ;; bad\ *) bad "send: ${l#bad }" ;; esac; done <<< "$res"
[ "$rc" = 0 ] || bad "send: the fixture ended $rc: $(tail -5 <<< "$res" | tr '\n' ' ')"

echo "TEST: open export: protobuf on a 415, GenAI names, real call times, one address variable turns it on"
mkdir -p "$T/open/home"
cat > "$T/open.ts" <<'TS'
import { isDeepStrictEqual } from "node:util";
const [root] = [process.argv[2]!];
const send = await import(`${root}/loki-ts/src/trace/send.ts`), sp = await import(`${root}/loki-ts/src/trace/spans.ts`), { startStandIn } = await import(`${root}/tests/min/fixtures/otlp-stand-in.ts`);
const leg = (name: string, ok: boolean, detail: unknown = ""): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
const TRACE = "0123456789abcdef0123456789abcdef";
let seq = 0;
const line = (type: string, stage: string | null, data: Record<string, unknown>, at: string) => ({ v: 1 as const, seq: seq++, ts: `2026-12-01T00:${at}.000Z`, run: "r1", type, stage, data });
const spans = sp.spansOf([
  line("run.started", null, { trace_id: TRACE }, "00:00"),
  line("session.started", "implement", { session_id: "s1", provider: "claude", model: "claude-sonnet-5-5" }, "00:03"),
  line("session.ended", "implement", { session_id: "s1", exit: "done" }, "00:30"),
  line("cost", "implement", { session_id: "s1", usd: 0.5, input_tokens: 100, output_tokens: 50, cache_read_tokens: 10, cache_creation_tokens: 5 }, "00:30"),
  line("model.call", null, { call_id: "c1", phase: "judge-x", model: "claude-haiku-5-5", input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, cache_creation_tokens: 1, outcome: "ok", stage: "implement", started_at: "2026-12-01T00:00:40.000Z", ended_at: "2026-12-01T00:00:44.500Z" }, "00:46"),
  line("model.call", null, { call_id: "c2", phase: "docs", model: "", input_tokens: 0, output_tokens: 0, outcome: "unmeasured" }, "00:47"),
  line("run.completed", null, { verdict: "VERIFIED" }, "00:50"),
], TRACE);
const [one, two] = spans.filter((s: any) => s.kind === "model_call"), sess = spans.find((s: any) => s.kind === "session");
leg("O1 a model call with both times spans them, and one without keeps the moment it was written", BigInt(one.endUnixNano) - BigInt(one.startUnixNano) === 4500000000n && one.attributes["loki.stage"] === "implement" && two.startUnixNano === two.endUnixNano, [one, two]);
leg("O2 GenAI names stand beside loki.*, and input tokens are the sum with the cache counts", sess.attributes["gen_ai.usage.input_tokens"] === 115 && sess.attributes["loki.input_tokens"] === 100 && sess.attributes["gen_ai.usage.output_tokens"] === 50 && sess.attributes["gen_ai.provider.name"] === "anthropic" && sess.attributes["gen_ai.operation.name"] === "invoke_agent" && one.attributes["gen_ai.usage.input_tokens"] === 13 && one.attributes["gen_ai.operation.name"] === "chat" && one.attributes["gen_ai.request.model"] === "claude-haiku-5-5" && two.attributes["gen_ai.usage.input_tokens"] === undefined, [sess.attributes, one.attributes, two.attributes]);
leg("O3 every attribute is an allowed name", spans.every((s: any) => Object.keys(s.attributes).every((k) => sp.ALLOWED_ATTRIBUTES.has(k))));
const stand = await startStandIn("415json"), sink = send.otlpHttpSink({ LOKI_TRACE_ENDPOINT: stand.url });
const v = await sink.send(spans, AbortSignal.timeout(5000)), taken = stand.got.at(-1);
const want = JSON.parse(send.bodyOf(spans));
leg("O4 a receiver that answers 415 to JSON gets protobuf it can decode, span for span", v === "accepted" && stand.got.length === 2 && taken.headers["content-type"] === "application/x-protobuf" && isDeepStrictEqual(JSON.parse(taken.body), want), { v, n: stand.got.length, got: taken?.body?.slice(0, 300) });
await send.otlpHttpSink({ LOKI_TRACE_ENDPOINT: stand.url }).send(spans, AbortSignal.timeout(5000));
leg("O5 the next send to that address goes as protobuf at once: one request", stand.got.length === 3, stand.got.length);
stand.mode = "partial"; const half = send.otlpHttpSink({ LOKI_TRACE_ENDPOINT: stand.url });
await half.send(spans, AbortSignal.timeout(5000));
leg("O6 a protobuf answer that rejects spans is read", half.rejected === 2, half.rejected);
const set = await startStandIn("200"), env = { LOKI_TRACE_ENDPOINT: set.url, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-key=traces", OTEL_EXPORTER_OTLP_HEADERS: "x-key=generic", OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf" };
await send.otlpHttpSink(env).send(spans, AbortSignal.timeout(5000));
leg("O7 with LOKI_TRACE_ENDPOINT set, the traces headers and protocol variables are read", set.got.length === 1 && set.got[0].headers["x-key"] === "traces" && set.got[0].headers["content-type"] === "application/x-protobuf", set.got[0]?.headers);
const old = await startStandIn("200");
await send.otlpHttpSink({ ...env, LOKI_TRACE_ENDPOINT: "", LOKI_OTEL_ENDPOINT: old.url }).send(spans, AbortSignal.timeout(5000));
leg("O8 without it they are not read", old.got[0]?.headers["x-key"] === "generic" && old.got[0]?.headers["content-type"] === "application/json", old.got[0]?.headers);
leg("O9 only OTEL_EXPORTER_OTLP_TRACES_ENDPOINT set: no sink, so no request and no wait at the end", send.sinksFor({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: set.url }).length === 0);
for (const s of [stand, set, old]) await s.stop();
TS
res="$(cd "$ROOT/loki-ts" && env HOME="$T/open/home" LOKI_CONTROL=0 bun --no-env-file "$T/open.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; esac; done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" = 9 ] || bad "open export: expected 9 passing legs: $(grep -v '^PASS ' <<< "$res" | tail -5)"

echo "TEST: every way a model is called leaves a span (fixtures/span-gates.ts)"
if [ -f "$ROOT/loki-ts/node_modules/typescript/lib/typescript.js" ]; then
    res="$(bun "$ROOT/tests/min/fixtures/span-gates.ts" "$ROOT" 2>&1)"
    while IFS= read -r l; do case "$l" in PASS\ *) ok "span gates: ${l#PASS }" ;; *) [ -n "$l" ] && bad "span gates: ${l#FAIL }" ;; esac; done <<< "$res"
    [ "$(grep -c '^PASS ' <<< "$res")" = 5 ] || bad "span gates: expected 5 passing legs: $(grep -v '^PASS ' <<< "$res" | tail -3)"
else echo "SKIP: span gates (typescript is not installed under loki-ts/node_modules)"; fi

finish
