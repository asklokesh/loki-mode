// Trace out (contract section 2): the run's spans as OTLP, to the collector a person set or to a folder, without ever slowing or failing a run.
// Two adapters sit behind one small contract (TraceSink): OTLP over HTTP (JSON, the open default; protobuf when the receiver answers 415 to JSON or the
// protocol variable asks for it), and a file sink that writes the same JSON lines to a folder. A span is marked sent only after the sink accepted it; what a sink could not take for now is kept, and sent at the next loki start.
// Nothing here is awaited inside a run except flushTrace, which waits five seconds at the end at most.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EventEnvelope } from "../engine10/types.ts";
import { readEvents } from "../engine10/events.ts";
import { readShip } from "../ship/ledger.ts";
import { readOutside } from "../util/outside_log.ts";
import { recordDir, repoId, repoRuns } from "../util/repo_record.ts";
import { getVersion } from "../version.ts";
import { spanIdOf, traceIdOfLog } from "./ids.ts";
import { callsOf, spansOf, spansOfShip, type Span, type ToolCall } from "./spans.ts";

export type Verdict = "accepted" | "retry" | "drop";
export interface TraceSink { name: string; /** Why the last send was not accepted, in plain words. */ why?: string; /** the status of the last answer; null: none came */ status?: number | null; /** spans of the last accepted send the receiver said it rejected (OTLP partial success) */ rejected?: number; send(spans: readonly Span[], signal: AbortSignal): Promise<Verdict> }
export interface SendState { v: 1; trace_id: string; sent: string[]; kept: number; dropped: number; tries: number; last_try: string | null; last_error: string | null; /** tries in a row that a sink asked to have again; 0 after one that was taken */ fails?: number; /** no try before this time */ not_before?: string | null; /** span ids every sink refused for good: never tried again */ gone?: string[]; /** by sink, while another sink still has to take them: the span ids it took and the ones it refused, so it is not sent them twice */ by?: Record<string, { took: string[]; refused: string[] }>; /** by sink, what became of the last send to it, for loki doctor */ last?: Record<string, LastSend> }
/** why is null when the sink took all it was handed; else spans is how many it did not take. */
export interface LastSend { at: string; status: number | null; why: string | null; spans: number }

const STATE_FILE = "trace-sent.json";
const SHIP_STATE = "ship"; // the state beside a ship record: its acts stand in many traces, so it names none
const END_MS = 5000;
const LIVE_MS = 30 * 60_000;
/** The wait after a try that was not taken: 2 s, doubling, ten minutes at most, times a random 0.5 to 1.5 so many runs do not come back together. */
export const waitMs = (fails: number, rand: () => number = Math.random): number => Math.round(Math.min(2000 * 2 ** Math.min(Math.max(fails, 1) - 1, 20), 600_000) * (0.5 + rand()));
const waiting = (st: SendState, now: number): boolean => { const at = Date.parse(st.not_before ?? ""); return Number.isFinite(at) && at > now; };
const RETRY_STATUS = new Set([408, 429, 502, 503, 504]);

type Attr = string | number | boolean;
const kv = (k: string, v: Attr) => ({ key: k, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } });

/** The OTLP request: one resource (service.name, service.version), one scope (with its version). */
function requestOf(spans: readonly Span[]) {
  const version = getVersion();
  return { resourceSpans: [{ resource: { attributes: [kv("service.name", "loki"), kv("service.version", version)] }, scopeSpans: [{ scope: { name: "loki", version }, spans: spans.map((s) => ({ traceId: s.traceId, spanId: s.spanId, ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}), name: s.name, kind: 1, startTimeUnixNano: s.startUnixNano, endTimeUnixNano: s.endUnixNano, status: { code: s.ok === null ? 0 : s.ok ? 1 : 2 }, attributes: Object.entries(s.attributes).map(([k, v]) => kv(k, v)) })) }] }] };
}
export const bodyOf = (spans: readonly Span[]): string => JSON.stringify(requestOf(spans));

// ---- the same request as protobuf, by the field numbers of opentelemetry-proto ----

function varint(v: bigint): Buffer {
  const out: number[] = [];
  let n = BigInt.asUintN(64, v);
  do { out.push(Number(n & 127n) | (n > 127n ? 128 : 0)); n >>= 7n; } while (n > 0n);
  return Buffer.from(out);
}
const tag = (no: number, wire: number): Buffer => varint(BigInt((no << 3) | wire));
const sized = (no: number, ...parts: Buffer[]): Buffer => { const b = Buffer.concat(parts); return Buffer.concat([tag(no, 2), varint(BigInt(b.length)), b]); };
const utf = (no: number, s: string): Buffer => sized(no, Buffer.from(s, "utf8"));
const int = (no: number, v: bigint): Buffer => Buffer.concat([tag(no, 0), varint(v)]);
const fixed = (no: number, write: (b: Buffer) => void): Buffer => { const b = Buffer.alloc(8); write(b); return Buffer.concat([tag(no, 1), b]); };
function pbKv(no: number, a: ReturnType<typeof kv>): Buffer {
  const v = a.value;
  const any = "stringValue" in v ? utf(1, v.stringValue!) : "boolValue" in v ? int(2, v.boolValue ? 1n : 0n) : "intValue" in v ? int(3, BigInt(v.intValue!)) : fixed(4, (b) => b.writeDoubleLE(v.doubleValue!));
  return sized(no, utf(1, a.key), sized(2, any));
}
function protoOf(spans: readonly Span[]): Buffer {
  return Buffer.concat(requestOf(spans).resourceSpans.map((r) => sized(1, sized(1, ...r.resource.attributes.map((a) => pbKv(1, a))), ...r.scopeSpans.map((c) => sized(2,
    sized(1, utf(1, c.scope.name), utf(2, c.scope.version)),
    ...c.spans.map((s) => sized(2, sized(1, Buffer.from(s.traceId, "hex")), sized(2, Buffer.from(s.spanId, "hex")), ...(s.parentSpanId ? [sized(4, Buffer.from(s.parentSpanId, "hex"))] : []), utf(5, s.name), int(6, BigInt(s.kind)),
      fixed(7, (b) => b.writeBigUInt64LE(BigInt(s.startTimeUnixNano))), fixed(8, (b) => b.writeBigUInt64LE(BigInt(s.endTimeUnixNano))), ...s.attributes.map((a) => pbKv(9, a)), sized(15, int(3, BigInt(s.status.code))))))))));
}
/** The value of one field of a protobuf message: its number for a varint, its bytes for a sized one; undefined when it is not there. */
function fieldOf(b: Buffer, no: number): bigint | Buffer | undefined {
  let at = 0;
  const read = (): bigint => { let v = 0n; for (let shift = 0n; at < b.length; shift += 7n) { const x = b[at++]!; v |= BigInt(x & 127) << shift; if (x < 128) return v; } throw new Error("cut short"); };
  while (at < b.length) {
    const t = Number(read()), wire = t & 7;
    let v: bigint | Buffer;
    if (wire === 0) v = read();
    else if (wire === 2) { const len = Number(read()); v = b.subarray(at, at + len); at += len; }
    else if (wire === 1 || wire === 5) { at += wire === 1 ? 8 : 4; continue; }
    else throw new Error("wire");
    if (t >> 3 === no) return v;
  }
  return undefined;
}

function headersOf(raw: string | undefined): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  for (const part of (raw ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i > 0) { const k = part.slice(0, i).trim(); if (/^[A-Za-z0-9-]+$/.test(k)) h[k] = part.slice(i + 1).trim(); }
  }
  return h;
}

/** LOKI_TRACE_ENDPOINT, else LOKI_OTEL_ENDPOINT, the name it had before. */
const endpointOf = (env: NodeJS.ProcessEnv): string => (env["LOKI_TRACE_ENDPOINT"] || env["LOKI_OTEL_ENDPOINT"] || "").trim();
/** One line when the address comes from the older name, else null. */
export const oldNameLine = (env: NodeJS.ProcessEnv): string | null => (!env["LOKI_TRACE_ENDPOINT"] && (env["LOKI_OTEL_ENDPOINT"] ?? "").trim() !== "" ? "LOKI_OTEL_ENDPOINT is now called LOKI_TRACE_ENDPOINT. The old name still works; please set the new one." : null);

/** The spans a 2xx answer says it rejected, in either encoding. A body that says nothing of it rejected none. */
function rejectedOf(body: Buffer): number {
  try {
    let n: number;
    if (body[0] === 0x7b) n = Number((JSON.parse(body.toString("utf8")) as { partialSuccess?: { rejectedSpans?: unknown } } | null)?.partialSuccess?.rejectedSpans ?? 0); // "{": JSON
    else { const part = fieldOf(body, 1); n = Buffer.isBuffer(part) ? Number(fieldOf(part, 1) ?? 0) : 0; }
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
  } catch { return 0; }
}

/** Addresses that answered 415 to JSON: they are sent protobuf from then on, so the refusal costs one request per process and not one per send. */
const takesProto = new Set<string>();

/** OTLP over HTTP to that address (path /v1/traces). Null when no address is set. Headers: LOKI_TRACE_HEADERS, else OTEL_EXPORTER_OTLP_TRACES_HEADERS, else
 *  OTEL_EXPORTER_OTLP_HEADERS. The two TRACES variables are read only when LOKI_TRACE_ENDPOINT is set: a standard variable alone never turns this on or changes it. */
export function otlpHttpSink(env: NodeJS.ProcessEnv): TraceSink | null {
  const base = endpointOf(env);
  if (!/^https?:\/\/[^\s]+$/i.test(base)) return null;
  const url = `${base.replace(/\/+$/, "")}/v1/traces`;
  const own = !!env["LOKI_TRACE_ENDPOINT"];
  const headers = headersOf(env["LOKI_TRACE_HEADERS"] || (own ? env["OTEL_EXPORTER_OTLP_TRACES_HEADERS"] : "") || env["OTEL_EXPORTER_OTLP_HEADERS"]);
  if (own && (env["OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"] ?? "").trim() === "http/protobuf") takesProto.add(url);
  const sink: TraceSink = {
    name: "otlp-http",
    async send(spans, signal) {
      if (spans.length === 0) return "accepted";
      sink.status = null; sink.rejected = 0;
      try {
        const until = AbortSignal.any([signal, AbortSignal.timeout(END_MS)]); // one limit for both tries
        const post = () => (takesProto.has(url)
          ? fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/x-protobuf" }, body: protoOf(spans), signal: until })
          : fetch(url, { method: "POST", headers, body: bodyOf(spans), signal: until }));
        const json = !takesProto.has(url);
        let r = await post();
        if (r.status === 415 && json) {
          await r.body?.cancel().catch(() => undefined);
          takesProto.add(url);
          r = await post();
        }
        sink.status = r.status;
        if (r.status >= 200 && r.status < 300) {
          if (/^text\/html\b/i.test(r.headers.get("content-type") ?? "")) { // a sign-in page or a web site at that address: no collector took anything
            await r.body?.cancel().catch(() => undefined);
            sink.why = `the address answered ${r.status} with a web page, not as a collector`;
            return "drop";
          }
          const rejected = Math.min(rejectedOf(Buffer.from(await r.arrayBuffer().catch(() => new ArrayBuffer(0)))), spans.length);
          if (rejected === 0) return "accepted";
          sink.rejected = rejected;
          sink.why = `the collector answered ${r.status} and rejected ${rejected} of ${spans.length} spans`;
          return rejected === spans.length ? "drop" : "accepted"; // the protocol says a partial success is never sent again
        }
        await r.body?.cancel().catch(() => undefined);
        sink.why = `the collector answered ${r.status}`;
        return RETRY_STATUS.has(r.status) ? "retry" : "drop";
      } catch {
        sink.why = "the collector could not be reached in time";
        return "retry";
      }
    },
  };
  return sink;
}

/** The same OTLP JSON, one request body per line, appended to <dir>/traces.jsonl. The stand-in collector's twin. */
export function fileSink(dir: string): TraceSink {
  const sink: TraceSink = {
    name: "file",
    async send(spans, signal) {
      if (spans.length === 0) return "accepted";
      if (signal.aborted) { sink.why = "the folder was not written in time"; return "retry"; }
      try { mkdirSync(dir, { recursive: true }); appendFileSync(join(dir, "traces.jsonl"), `${bodyOf(spans)}\n`); return "accepted"; } catch { sink.why = "the folder could not be written"; return "retry"; }
    },
  };
  return sink;
}

/** Every sink the environment asks for: LOKI_TRACE_ENDPOINT and LOKI_TRACE_FILE. None set: nothing is sent and nothing is read. */
export function sinksFor(env: NodeJS.ProcessEnv): TraceSink[] {
  const out: TraceSink[] = [];
  const http = otlpHttpSink(env);
  if (http) out.push(http);
  const dir = (env["LOKI_TRACE_FILE"] ?? "").trim();
  if (dir) out.push(fileSink(dir));
  return out;
}

// ---- state ----

const emptyState = (traceId: string): SendState => ({ v: 1, trace_id: traceId, sent: [], kept: 0, dropped: 0, tries: 0, last_try: null, last_error: null });
function readState(runDir: string, traceId: string): SendState {
  try {
    const s = JSON.parse(readFileSync(join(runDir, STATE_FILE), "utf8")) as SendState;
    if (s && s.v === 1 && s.trace_id === traceId && Array.isArray(s.sent)) return s;
  } catch { /* none yet */ }
  return emptyState(traceId);
}
function writeState(runDir: string, s: SendState): void {
  try { const p = join(runDir, STATE_FILE); writeFileSync(`${p}.tmp`, JSON.stringify(s)); renameSync(`${p}.tmp`, p); } catch { /* a trace never fails a run */ }
}

const startOf = (events: readonly EventEnvelope[]): Record<string, unknown> => events.find((e) => e.type === "run.started")?.data ?? {};
/** The tool calls of the run in <repo>/.loki/runs/<id>, only when the outside log is the one the event log vouches for. */
function vouchedCalls(events: readonly EventEnvelope[], runDir: string): ToolCall[] | undefined {
  const head = events.findLast((e) => e.type === "network.summary")?.data["log_sha256"];
  if (typeof head !== "string") return undefined;
  try {
    const log = readOutside(resolve(runDir, "../../.."), events[0]!.run);
    return log.intact && log.head === head ? callsOf(log.lines) : undefined;
  } catch { return undefined; }
}
function spansFor(events: readonly EventEnvelope[], runDir: string): { traceId: string; spans: Span[] } {
  const traceId = traceIdOfLog(events);
  if (!traceId) return { traceId: "", spans: [] }; // a log from before every run had a trace id: nothing to send
  const goal = startOf(events)["goal_id"];
  const spans = spansOf(events, traceId, typeof goal === "string" && goal ? goal : undefined, vouchedCalls(events, runDir));
  // A sent span id is never sent again, so how a resumed run ended goes out as a span of its own under the run's, once the run completed again.
  const resumes = events.filter((e) => e.type === "run.resumed"), run = spans.find((s) => s.kind === "run");
  if (run && resumes.length > 0 && events.findLast((e) => e.type === "run.resumed" || e.type === "run.completed")?.type === "run.completed") spans.push({ ...run, spanId: spanIdOf(traceId, "run", `${events[0]!.run}|resume${resumes.length}`), parentSpanId: run.spanId, startUnixNano: String(lastNano(resumes.slice(-1))) });
  return { traceId, spans };
}
const lastNano = (events: readonly EventEnvelope[]): bigint => { const n = Date.parse(events[events.length - 1]?.ts ?? ""); return Number.isFinite(n) ? BigInt(n) * 1000000n : 0n; };

/** Sends each sink what it has not answered for yet. A span is done once every sink took it or refused it for good: sent when one took it, dropped (counted, with the
 *  reason) when all refused. A sink that took a span is never sent it again while another one still asks for it later. Returns how many spans are newly sent. */
async function sendSpans(sinks: readonly TraceSink[], spans: readonly Span[], st: SendState, signal: AbortSignal): Promise<number> {
  const over = new Set([...st.sent, ...(st.gone ?? [])]);
  const open = spans.filter((s) => !over.has(s.spanId));
  // While the run span itself is unsent, a resume's copy of it adds nothing: it is marked done with the run span, not sent.
  const covered = open.filter((s) => s.kind === "run" && open.some((o) => o.kind === "run" && o.spanId === s.parentSpanId)), todo = open.filter((s) => !covered.includes(s));
  if (todo.length === 0) return 0;
  st.tries++; st.last_try = new Date().toISOString();
  let retry = false, why: string | null = null;
  const note = (sink: TraceSink, left: number): void => { (st.last ??= {})[sink.name] = { at: new Date().toISOString(), status: sink.status ?? null, why: left > 0 ? sink.why ?? "not taken" : null, spans: left }; };
  const by = (st.by ??= {}), took = new Map<string, Set<string>>(), refused = new Map<string, Set<string>>();
  for (const sink of sinks) {
    const mine = (by[sink.name] ??= { took: [], refused: [] }), had = new Set([...mine.took, ...mine.refused]), next = todo.filter((s) => !had.has(s.spanId));
    if (next.length > 0) {
      let v: Verdict = "retry";
      try { v = await sink.send(next, signal); } catch { sink.why = "the sink failed"; }
      if (v === "retry") { retry = true; why = sink.why ?? "kept for later"; note(sink, next.length); }
      else {
        // the receiver does not name the spans it rejected: the count is what is known, so that many of the batch are not counted as sent
        const lost = v === "drop" ? next.length : Math.min(sink.rejected ?? 0, next.length), ids = next.map((s) => s.spanId);
        mine.took.push(...ids.slice(0, ids.length - lost)); mine.refused.push(...ids.slice(ids.length - lost));
        if (lost > 0) why ??= `${sink.name}: ${sink.why ?? "refused"}`;
        note(sink, lost);
      }
    }
    took.set(sink.name, new Set(mine.took)); refused.set(sink.name, new Set(mine.refused));
  }
  st.last_error = why;
  if (retry) { st.fails = (st.fails ?? 0) + 1; st.not_before = new Date(Date.now() + waitMs(st.fails)).toISOString(); } else { st.fails = 0; st.not_before = null; }
  const done = todo.map((s) => s.spanId).filter((id) => sinks.every((k) => took.get(k.name)!.has(id) || refused.get(k.name)!.has(id)));
  const sent = done.filter((id) => sinks.some((k) => took.get(k.name)!.has(id))), isSent = new Set(sent), gone = done.filter((id) => !isSent.has(id)), isDone = new Set(done);
  st.sent.push(...sent, ...covered.filter((c) => isDone.has(c.parentSpanId!)).map((c) => c.spanId));
  if (gone.length > 0) { st.dropped += gone.length; st.gone = [...(st.gone ?? []), ...gone]; }
  for (const [name, x] of Object.entries(by)) { x.took = x.took.filter((id) => !isDone.has(id)); x.refused = x.refused.filter((id) => !isDone.has(id)); if (x.took.length + x.refused.length === 0) delete by[name]; }
  return sent.length;
}

// ---- in a run ----

interface RunState { events: EventEnvelope[]; chain: Promise<void>; ctl: AbortController; st: SendState | null }
const runs = new Map<string, RunState>();
const SEND_ON = new Set(["stage.completed", "cost", "run.completed"]); // cost is written right after its session.ended: the session's span holds its dollars then

async function pass(rs: RunState, runDir: string, sinks: readonly TraceSink[], final: boolean): Promise<void> {
  const { traceId, spans } = spansFor(rs.events, runDir);
  rs.st ??= readState(runDir, traceId);
  // mid-run only what has closed before the last line: a span still open is drawn up to that line and would be sent short. The goal and the tool calls go once, at the end
  const cut = lastNano(rs.events);
  const ready = final ? spans : spans.filter((s) => s.kind !== "run" && s.kind !== "goal" && s.kind !== "tool" && BigInt(s.endUnixNano) < cut);
  if (final || !waiting(rs.st, Date.now())) await sendSpans(sinks, ready, rs.st, rs.ctl.signal); // the end of a run tries once more, whatever the wait
  const done = new Set([...rs.st.sent, ...(rs.st.gone ?? [])]);
  rs.st.kept = spans.filter((s) => !done.has(s.spanId)).length;
  writeState(runDir, rs.st);
}

/** Supervisor only, after each line it wrote. Not awaited; never throws. */
export function onAppended(e: EventEnvelope, runDir: string): void {
  try {
    const sinks = sinksFor(process.env);
    if (sinks.length === 0) return;
    let rs = runs.get(runDir);
    if (!rs) { const old = oldNameLine(process.env); if (old) process.stderr.write(`${old}\n`); rs = { events: [], chain: Promise.resolve(), ctl: new AbortController(), st: null }; runs.set(runDir, rs); if (e.type !== "run.started") rs.events = readEvents(join(runDir, "events.jsonl")).filter((x) => x.seq < e.seq); } // a resume goes on from the lines before it: its trace id is in the first
    rs.events.push(e);
    if (!SEND_ON.has(e.type)) return;
    const r = rs;
    r.chain = r.chain.then(() => pass(r, runDir, sinks, false)).catch(() => undefined);
  } catch { /* never fails a run */ }
}

/** The rest, at the end of a run: waits five seconds at most, then lets go. What was not taken stays kept for the next loki start. Never throws. */
export async function flushTrace(at: { runDir: string; runId: string }): Promise<void> {
  const sinks = sinksFor(process.env);
  if (sinks.length === 0) return;
  const rs = runs.get(at.runDir);
  if (!rs) return;
  runs.delete(at.runDir);
  const began = new Date().toISOString();
  const timer = setTimeout(() => rs.ctl.abort(), END_MS);
  try {
    const wait = new Promise<void>((r) => { rs.ctl.signal.addEventListener("abort", () => r(), { once: true }); });
    await Promise.race([rs.chain.then(() => pass(rs, at.runDir, sinks, true)).catch(() => undefined), wait]);
  } catch { /* never fails a run */ }
  clearTimeout(timer);
  // a pass cut short by the five seconds has not counted yet: what is kept is counted here, so the next start knows of it
  try {
    const { traceId, spans } = spansFor(rs.events, at.runDir), st = (rs.st ??= readState(at.runDir, traceId)), done = new Set([...st.sent, ...(st.gone ?? [])]);
    st.kept = spans.filter((s) => !done.has(s.spanId)).length;
    // a collector that had not answered when the wait ran out is on record too: the process may end before its send does
    const silent = rs.ctl.signal.aborted && st.kept > 0 ? sinks.find((k) => !((st.last?.[k.name]?.at ?? "") >= began)) : undefined; // sinks are asked in turn: the first with no answer is the one waited for
    if (silent) (st.last ??= {})[silent.name] = { at: new Date().toISOString(), status: null, why: "the collector could not be reached in time", spans: st.kept };
    writeState(at.runDir, st);
  } catch { /* never fails a run */ }
}

// ---- what was put where ----

/** Sends the acts of these ship records (a deploy, a yes, a take-back, a change across repositories) that no sink has answered for yet. `loki deploy` awaits it after
 *  it wrote its line; what is not taken is kept beside the record and goes at the next start. Never throws, and reads nothing when no sink is set. */
export async function sendShip(recordDirs: readonly string[], env: NodeJS.ProcessEnv = process.env, signal: AbortSignal = AbortSignal.timeout(END_MS), force = false): Promise<{ sent: number; kept: number }> {
  const out = { sent: 0, kept: 0 }, sinks = sinksFor(env);
  if (sinks.length === 0) return out;
  for (const dir of new Set(recordDirs)) {
    try {
      const spans = spansOfShip(readShip(dir));
      if (spans.length === 0) continue;
      const st = readState(dir, SHIP_STATE);
      if (!signal.aborted && (force || !waiting(st, Date.now()))) out.sent += await sendSpans(sinks, spans, st, signal);
      const done = new Set([...st.sent, ...(st.gone ?? [])]);
      st.kept = spans.filter((s) => !done.has(s.spanId)).length;
      out.kept += st.kept;
      writeState(dir, st);
    } catch { /* a trace never fails a deploy */ }
  }
  return out;
}

// ---- at the next loki start, and in loki doctor ----

/** Sends what earlier runs kept. Reads only runs whose state says something is kept. Unawaited at start, awaited in doctor. A try that is not taken ends the round, and
 *  until its wait is over nothing is tried (force: a person asked, so it is tried now). Never throws. */
export async function sendPending(lokiRoot: string, env: NodeJS.ProcessEnv = process.env, capMs = END_MS, force = false): Promise<{ runs: number; sent: number; kept: number }> {
  const out = { runs: 0, sent: 0, kept: 0 };
  try {
    const sinks = sinksFor(env);
    const dir = join(lokiRoot, "runs");
    if (sinks.length === 0) return out;
    const signal = AbortSignal.timeout(capMs);
    const acts = await sendShip([recordDir(repoId(dirname(lokiRoot)).key, env)], env, signal, force);
    out.sent += acts.sent; out.kept += acts.kept;
    if (!existsSync(dir)) return out;
    const held: { runDir: string; s: SendState }[] = [];
    for (const id of readdirSync(dir)) {
      const runDir = join(dir, id);
      try { const s = JSON.parse(readFileSync(join(runDir, STATE_FILE), "utf8")) as SendState; if (s && s.kept > 0) held.push({ runDir, s }); } catch { /* none, or not readable */ }
    }
    let away = !force && held.some((h) => waiting(h.s, Date.now()));
    for (const { runDir, s } of held) {
      if (away || signal.aborted) { out.kept += s.kept; continue; }
      const events = readEvents(join(runDir, "events.jsonl"));
      if (events.length === 0) continue;
      if (!events.some((e) => e.type === "run.completed") && Date.now() - Date.parse(events[events.length - 1]!.ts) < LIVE_MS) continue; // still going: it sends its own, and an open span would go out short
      const { traceId, spans } = spansFor(events, runDir);
      const st = readState(runDir, traceId);
      out.runs++;
      out.sent += await sendSpans(sinks, spans, st, signal);
      const done = new Set([...st.sent, ...(st.gone ?? [])]);
      st.kept = spans.filter((s) => !done.has(s.spanId)).length;
      out.kept += st.kept;
      writeState(runDir, st);
      away = (st.fails ?? 0) > 0;
    }
  } catch { /* never fails a start */ }
  return out;
}

/** What a person does about a send that was not taken, by the status. */
function adviceFor(sink: string, f: LastSend): string {
  if (sink === "file") return "Check that LOKI_TRACE_FILE names a folder Loki can write to.";
  const s = f.status;
  if (s === null) return "Check that the collector is running and reachable at LOKI_TRACE_ENDPOINT.";
  if (s >= 200 && s < 300 && !/ rejected /.test(f.why ?? "")) return "Check the address in LOKI_TRACE_ENDPOINT, and that it does not lead to a sign-in page.";
  if (s === 401 || s === 403) return "Check the key in LOKI_TRACE_HEADERS (or OTEL_EXPORTER_OTLP_HEADERS).";
  if (s === 404) return "Check the address in LOKI_TRACE_ENDPOINT: Loki posts to <address>/v1/traces.";
  if (s === 415) return "That receiver does not take OTLP as JSON, nor as protobuf: put an OpenTelemetry Collector in between.";
  if (s === 400 || s === 422) return "It could not read the request: check that it takes OTLP JSON traces and that LOKI_TRACE_HEADERS has every header it asks for.";
  if (RETRY_STATUS.has(s)) return "It is busy or restarting; kept spans are sent again at the next loki start.";
  return "Look at the collector's own log for the reason.";
}

/** The send states of this repository's runs and of its ship record. */
function statesOf(lokiRoot: string, env: NodeJS.ProcessEnv): SendState[] {
  const out: SendState[] = [];
  try {
    const repo = dirname(lokiRoot);
    for (const dir of [...repoRuns(repo, lokiRoot, env).map((r) => r.dir), recordDir(repoId(repo).key, env)]) {
      try { const s = JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as SendState; if (s && s.v === 1 && Array.isArray(s.sent)) out.push(s); } catch { /* none, or not readable */ }
    }
  } catch { /* doctor says what it can */ }
  return out;
}

/** The loki doctor line for traces: for each sink set now, whether it took the last send to it, and what is kept or lost. A sink with no send on record is said as that,
 *  never as sent. Awaits sendPending once. */
export async function doctorTraceLine(lokiRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<{ on: boolean; warn?: boolean; text: string }> {
  const sinks = sinksFor(env);
  if (sinks.length === 0) return { on: false, text: "Traces: not sent anywhere (set LOKI_TRACE_ENDPOINT, or LOKI_TRACE_FILE for a folder)" };
  const r = await sendPending(lokiRoot, env, END_MS, true), old = oldNameLine(env), states = statesOf(lokiRoot, env);
  const lost = states.reduce((n, s) => n + (s.dropped || 0), 0);
  const took: string[] = [], unasked: string[] = [], failed: string[] = [], advice: string[] = [];
  for (const { name } of sinks) {
    const last = states.flatMap((s) => s.last?.[name] ?? []).sort((a, b) => (a.at === b.at ? (a.why ? 1 : -1) : a.at < b.at ? -1 : 1)).at(-1); // of two at one instant, the one not taken
    if (!last) unasked.push(name);
    else if (last.why === null) took.push(`${name} (last taken ${last.at})`);
    else { failed.push(`not taken by ${name}: ${last.why} (${last.at})`); advice.push(adviceFor(name, last)); }
  }
  const parts = [...failed, ...(took.length ? [`sent to ${took.join(" and ")}`] : []), ...(unasked.length ? [`set to go to ${unasked.join(" and ")}, no send on record yet`] : [])];
  const text = [`Traces: ${parts.join("; ")}${r.kept > 0 ? `, ${r.kept} spans kept for later` : ""}`, ...(lost > 0 ? [`${lost} spans were refused and will not be sent again`] : []), ...advice.map((x) => x.replace(/\.$/, "")), ...(old ? [old.replace(/\.$/, "")] : [])].join(". ");
  return { on: true, ...(failed.length > 0 || (lost > 0 && took.length === 0) ? { warn: true } : {}), text };
}

// ---- the same checks for every sink ----

/** Run the same checks on any sink. Returns the lines that failed (empty: it conforms). The sink is handed one span, and an aborted signal. */
export async function sinkConformance(sink: TraceSink): Promise<string[]> {
  const bad: string[] = [];
  const span: Span = { traceId: "a".repeat(32), spanId: "b".repeat(16), kind: "run", name: "Run", startUnixNano: "1000000000", endUnixNano: "2000000000", ok: true, attributes: { "loki.run": "r1" } };
  try {
    if ((await sink.send([], AbortSignal.timeout(1000))) !== "accepted") bad.push("an empty batch is accepted");
    const v = await sink.send([span], AbortSignal.timeout(2000));
    if (v !== "accepted") bad.push(`one span is accepted, got ${v}`);
    const ac = new AbortController(); ac.abort();
    const a = await sink.send([span], ac.signal);
    if (a === "drop") bad.push("a cut-short send is retried, never dropped");
  } catch { bad.push("send never throws"); }
  return bad;
}
