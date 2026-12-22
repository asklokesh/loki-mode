// Trace export (13.2.0 section 8). Usage: bun safe-trace.ts <repo root>. Run with a throwaway HOME. Prints ok or bad lines; exit 1 on any bad.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
const root = process.argv[2] ?? process.cwd();
const m = await import(`${root}/loki-ts/src/util/trace_export.ts`);
let failed = 0;
const ok = (n: string) => console.log(`ok ${n}`);
const bad = (n: string) => { failed++; console.log(`bad ${n}`); };
const check = (c: boolean, n: string) => (c ? ok(n) : bad(n));

const SECRET_TASK = "rewrite the invoice parser for ACME-PRIVATE-TASK";
const SECRET_PATH = "/Users/someone/work/secret-repo/src/billing.ts";
let seq = 0;
const ev = (type: string, sec: number, stage: string | null, data: Record<string, unknown>) => ({ v: 1 as const, seq: ++seq, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString(), run: "run-1", type, stage, data });
const events = [
  ev("run.started", 0, null, { task: SECRET_TASK }),
  ev("stage.started", 1, "intake", { brief: SECRET_TASK }),
  ev("stage.completed", 2, "intake", { path: SECRET_PATH }),
  ev("stage.started", 3, "implement", {}),
  ev("session.started", 4, "implement", { session_id: "s1", provider: "claude", model: "m-1", agent_id: "run-1/s1", role: "builder", cwd: SECRET_PATH }),
  ev("session.ended", 20, "implement", { session_id: "s1", exit: "completed", brief: SECRET_TASK }),
  ev("session.commands", 21, "implement", { session_id: "s1", commands: [{ tool: "Bash", seconds: 5, what: `cat ${SECRET_PATH}` }] }),
  ev("cost", 21, "implement", { session_id: "s1", usd: 0.25, input_tokens: 10, output_tokens: 4 }),
  ev("stage.completed", 22, "implement", {}),
  ev("stage.started", 23, "verify", {}),
  ev("test.result", 30, "verify", { name: "vitest:src/billing.test.ts", result: "pass", output: SECRET_PATH, duration_s: 6 }),
  ev("stage.completed", 31, "verify", { verdict: "VERIFIED" }),
  ev("run.completed", 32, null, { verdict: "VERIFIED" }),
];
const tid = m.traceIdFor({}, "run-1");
const spans = m.spansOf(events, tid);
check(spans.length > 0 && spans.every((s: { traceId: string }) => s.traceId === tid), "one trace id on every span");
const byId = new Map(spans.map((s: { spanId: string }) => [s.spanId, s]));
const run = spans.find((s: { name: string }) => s.name === "loki.run");
const stage = spans.find((s: { name: string }) => s.name === "loki.stage.implement");
const sess = spans.find((s: { name: string }) => s.name === "loki.session");
const tool = spans.find((s: { name: string }) => s.name === "loki.tool");
check(!!run && !run.parentSpanId, "run span is the root");
check(!!stage && stage.parentSpanId === run?.spanId, "stage parent is the run");
check(!!sess && sess.parentSpanId === stage?.spanId, "session parent is the stage");
check(!!tool && tool.parentSpanId === sess?.spanId, "tool parent is the session");
check(!!tool && BigInt(tool.endUnixNano) - BigInt(tool.startUnixNano) === 5_000_000_000n, "a tool span lasts as long as the command did");
check(sess?.attributes["loki.usd"] === 0.25 && sess?.attributes["loki.output_tokens"] === 4, "the session span holds its cost");
check(spans.find((s: { name: string }) => s.name === "loki.check")?.attributes["loki.check"] === "vitest", "a check is named by its runner, never by its file");
check(spans.every((s: { parentSpanId?: string }) => !s.parentSpanId || byId.has(s.parentSpanId)), "every parent link resolves");
check(JSON.stringify(m.spansOf(events, tid)) === JSON.stringify(spans), "ids are deterministic");
const ALLOW = new Set(["loki.run", "loki.stage", "loki.session", "loki.agent", "loki.role", "loki.provider", "loki.model", "loki.exit", "loki.label", "loki.tool", "loki.check", "loki.usd", "loki.input_tokens", "loki.output_tokens"]);
check(spans.every((s: { attributes: Record<string, unknown> }) => Object.keys(s.attributes).every((k) => ALLOW.has(k))), "no attribute outside the allow list");
const whole = JSON.stringify(spans);
check(!whole.includes("ACME-PRIVATE-TASK") && !whole.includes("secret-repo"), "task text and file path appear in no span");

const got: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ url: req.url ?? "", headers: req.headers, body: b }); res.end("{}"); }); });
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const port = (srv.address() as AddressInfo).port;

for (const k of ["LOKI_TRACE_ENDPOINT", "LOKI_TRACE_HEADERS", "LOKI_TRACE_ID", "LOKI_GOAL_ID"]) delete process.env[k];
// Unset: nothing is sent.
for (const e of events) m.onAppended(e, "/x/unset");
await m.flushTrace({ runDir: "/x/unset", runId: "run-1" });
check(got.length === 0, "endpoint unset: the listener receives nothing");

process.env["LOKI_TRACE_ENDPOINT"] = `http://127.0.0.1:${port}`;
process.env["LOKI_TRACE_HEADERS"] = "x-key=abc123,x-team=loki";
for (const e of events) m.onAppended(e, "/x/set");
await m.flushTrace({ runDir: "/x/set", runId: "run-1" });
check(got.length >= 1, "endpoint set: the listener receives a POST");
check(got.every((g) => g.url === "/v1/traces"), "posted to /v1/traces");
check(got[0]?.headers["x-key"] === "abc123" && got[0]?.headers["x-team"] === "loki", "headers from LOKI_TRACE_HEADERS arrive");
const all = got.map((g) => g.body).join("");
check(!all.includes("ACME-PRIVATE-TASK") && !all.includes("secret-repo") && !all.includes("billing"), "task text and file path appear nowhere in the body");
const ids = got.flatMap((g) => (JSON.parse(g.body).resourceSpans[0].scopeSpans[0].spans as { spanId: string }[]).map((s) => s.spanId));
check(got.some((g) => g.body.includes("loki.usd")), "the cost leaves with the session it belongs to");
check(ids.length === new Set(ids).size && ids.length === spans.length, "each span is sent once");
check(m.TRACE_OUTER_ONLY.includes("LOKI_TRACE_ENDPOINT") && m.TRACE_OUTER_ONLY.includes("LOKI_TRACE_HEADERS"), "endpoint and headers are outer-only");
check(m.traceLink("https://t.example/{trace_id}", tid) === `https://t.example/${tid}` && m.traceLink("http://t.example/{trace_id}", tid) === null, "traceLink is https only");
// A dead endpoint never throws.
process.env["LOKI_TRACE_ENDPOINT"] = "http://127.0.0.1:1";
for (const e of events) m.onAppended(e, "/x/dead");
await m.flushTrace({ runDir: "/x/dead", runId: "run-1" });
ok("a dead endpoint does not throw");
srv.close();
process.exit(failed > 0 ? 1 : 0);
