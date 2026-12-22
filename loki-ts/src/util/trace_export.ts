// Trace export (13.2.0 contract section 8): the run's events as OTLP spans over HTTP JSON, to the endpoint a person set. Nothing is sent and nothing is read
// when LOKI_TRACE_ENDPOINT is unset. The endpoint and its headers are outer-only, so no session gets them and none can send or change a span.
import { createHash } from "node:crypto";
import type { EventEnvelope } from "../engine10/types.ts";
import { roleOfStage } from "./agent_identity.ts";

export const TRACE_OUTER_ONLY = ["LOKI_TRACE_ENDPOINT", "LOKI_TRACE_HEADERS"] as const;

type Attr = string | number | boolean;
export interface Span { traceId: string; spanId: string; parentSpanId?: string; name: string; startUnixNano: string; endUnixNano: string; attributes: Record<string, Attr> }

/** The only attribute names that leave this machine. */
const ALLOWED = new Set(["loki.run", "loki.stage", "loki.session", "loki.agent", "loki.role", "loki.provider", "loki.model", "loki.exit", "loki.label", "loki.tool", "loki.check", "loki.usd", "loki.input_tokens", "loki.output_tokens"]);

export const traceOn = (env: NodeJS.ProcessEnv): boolean => /^https?:\/\/[^\s]+$/i.test((env["LOKI_TRACE_ENDPOINT"] ?? "").trim());

export function traceIdFor(env: NodeJS.ProcessEnv, runId: string): string {
  const given = env["LOKI_TRACE_ID"] ?? "";
  if (/^[0-9a-f]{32}$/.test(given)) return given;
  return createHash("sha256").update(`loki-trace|${env["LOKI_GOAL_ID"] || runId}`).digest("hex").slice(0, 32);
}

export const spanIdOf = (traceId: string, kind: string, key: string): string => createHash("sha256").update(`${traceId}|${kind}|${key}`).digest("hex").slice(0, 16);

const nano = (ms: number): string => (BigInt(Math.round(ms)) * 1000000n).toString();
const msOf = (ts: string): number => { const n = Date.parse(ts); return Number.isFinite(n) ? n : 0; };
const str = (v: unknown, max = 80): string | undefined => (typeof v === "string" && v !== "" ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function clean(attrs: Record<string, Attr | undefined>): Record<string, Attr> {
  const out: Record<string, Attr> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && ALLOWED.has(k)) out[k] = v;
  return out;
}

const roleOf = (stage: string | null | undefined): string | undefined => (stage ? roleOfStage(stage) : undefined);
/** What kind of check it was. A test's name is "<runner>:<file>", so only what stands before the colon leaves this machine, and nothing that holds a slash. */
const checkKind = (v: unknown): string | undefined => { const s = str(v)?.split(/[:(]/)[0]!.trim(); return s && !/[\\/]/.test(s) ? s : undefined; };

/** Pure. `final` false keeps only spans that are closed. `goalId` is the goal the run belongs to, when it has one. */
function build(events: readonly EventEnvelope[], traceId: string, goalId: string | undefined, final: boolean): Span[] {
  if (events.length === 0) return [];
  const spans: Span[] = [];
  const runId = events[0]!.run;
  const lastMs = msOf(events[events.length - 1]!.ts);
  const runSpan = spanIdOf(traceId, "run", runId);
  const started = events.find((e) => e.type === "run.started") ?? events[0]!;
  const done = events.findLast((e) => e.type === "run.completed");
  if (done || final) {
    spans.push({ traceId, spanId: runSpan, ...(goalId ? { parentSpanId: spanIdOf(traceId, "goal", goalId) } : {}), name: "loki.run", startUnixNano: nano(msOf(started.ts)), endUnixNano: nano(done ? msOf(done.ts) : lastMs), attributes: clean({ "loki.run": runId, "loki.label": str(done?.data["verdict"] ?? done?.data["label"]) }) });
  }
  const stageSeen = new Map<string, number>();
  const openStage = new Map<string, { id: string; startMs: number }>();
  const stageIdOf = new Map<string, string>();
  const sessions = new Map<string, { id: string; startMs: number; stage: string | null; data: Record<string, unknown> }>();
  const lastStageSpan = new Map<string, string>();
  let checkN = 0;
  for (const e of events) {
    const t = ms(e);
    const d = e.data;
    if (e.type === "stage.started" && e.stage) {
      const n = (stageSeen.get(e.stage) ?? 0) + 1; stageSeen.set(e.stage, n);
      const id = spanIdOf(traceId, "stage", `${e.stage}#${n}`);
      openStage.set(e.stage, { id, startMs: t }); lastStageSpan.set(e.stage, id);
    } else if ((e.type === "stage.completed" || e.type === "stage.failed" || e.type === "stage.skipped") && e.stage) {
      const o = openStage.get(e.stage);
      if (o) { spans.push({ traceId, spanId: o.id, parentSpanId: runSpan, name: `loki.stage.${e.stage}`, startUnixNano: nano(o.startMs), endUnixNano: nano(t), attributes: clean({ "loki.run": runId, "loki.stage": e.stage, "loki.role": roleOf(e.stage), "loki.label": e.type === "stage.completed" ? str(d["verdict"] ?? d["label"]) : e.type.slice(6) }) }); openStage.delete(e.stage); }
    } else if (e.type === "session.started") {
      const sid = str(d["session_id"], 120) ?? `s${spans.length}`;
      sessions.set(sid, { id: spanIdOf(traceId, "session", sid), startMs: t, stage: e.stage ?? null, data: d });
    } else if (e.type === "session.ended") {
      const sid = str(d["session_id"], 120) ?? "";
      const s = sessions.get(sid);
      if (s) {
        const parent = (s.stage && (openStage.get(s.stage)?.id ?? lastStageSpan.get(s.stage))) || runSpan;
        spans.push({ traceId, spanId: s.id, parentSpanId: parent, name: "loki.session", startUnixNano: nano(s.startMs), endUnixNano: nano(t), attributes: clean({ "loki.run": runId, "loki.stage": s.stage ?? undefined, "loki.session": sid, "loki.agent": str(s.data["agent_id"], 160), "loki.role": str(s.data["role"]) ?? roleOf(s.stage), "loki.provider": str(s.data["provider"]), "loki.model": str(s.data["model"]), "loki.exit": str(d["exit"]) }) });
        sessions.delete(sid);
      }
    } else if (e.type === "session.commands") {
      const sid = str(d["session_id"], 120) ?? "";
      const parent = spanIdOf(traceId, "session", sid);
      const rows = Array.isArray(d["commands"]) ? (d["commands"] as unknown[]) : [];
      rows.forEach((r, i) => {
        const row = (r ?? {}) as Record<string, unknown>;
        const secs = num(row["seconds"]) ?? 0; // session.ts longestCommands
        spans.push({ traceId, spanId: spanIdOf(traceId, "tool", `${sid}|${i}|${String(row["tool"] ?? "")}`), parentSpanId: parent, name: "loki.tool", startUnixNano: nano(t - secs * 1000), endUnixNano: nano(t), attributes: clean({ "loki.run": runId, "loki.session": sid, "loki.tool": str(row["tool"], 40) }) });
      });
    } else if (e.type === "test.result" || e.type === "judge" || e.type === "verify.steps") {
      const n = ++checkN;
      const secs = e.type === "verify.steps" ? (num(d["seconds"]) ?? 0) : (num(d["duration_s"]) ?? 0);
      const name = e.type === "test.result" ? checkKind(d["name"]) : e.type === "judge" ? checkKind(d["key"]) : "verify.steps";
      const parent = (e.stage && (openStage.get(e.stage)?.id ?? lastStageSpan.get(e.stage))) || runSpan;
      spans.push({ traceId, spanId: spanIdOf(traceId, "check", `${e.type}#${n}`), parentSpanId: parent, name: "loki.check", startUnixNano: nano(t - secs * 1000), endUnixNano: nano(t), attributes: clean({ "loki.run": runId, "loki.stage": e.stage ?? undefined, "loki.check": name, "loki.label": e.type === "test.result" ? str(d["result"]) : str(d["verdict"] ?? d["answer"]) }) });
    } else if (e.type === "cost") {
      const sid = str(d["session_id"], 120);
      const usd = num(d["usd"]) ?? num(d["total_cost_usd"]);
      const sp = sid ? spans.find((s) => s.spanId === spanIdOf(traceId, "session", sid)) : undefined;
      if (sp) { if (usd !== undefined) sp.attributes["loki.usd"] = usd; const i = num(d["input_tokens"]); const o = num(d["output_tokens"]); if (i !== undefined) sp.attributes["loki.input_tokens"] = i; if (o !== undefined) sp.attributes["loki.output_tokens"] = o; }
    }
  }
  if (final) { // spans still open when the log ends close at its last line
    for (const [stage, o] of openStage) spans.push({ traceId, spanId: o.id, parentSpanId: runSpan, name: `loki.stage.${stage}`, startUnixNano: nano(o.startMs), endUnixNano: nano(lastMs), attributes: clean({ "loki.run": runId, "loki.stage": stage }) });
    for (const [sid, s] of sessions) spans.push({ traceId, spanId: s.id, parentSpanId: runSpan, name: "loki.session", startUnixNano: nano(s.startMs), endUnixNano: nano(lastMs), attributes: clean({ "loki.run": runId, "loki.session": sid, "loki.stage": s.stage ?? undefined }) });
  }
  return spans;
  function ms(e: EventEnvelope): number { return msOf(e.ts); }
}

export function spansOf(events: readonly EventEnvelope[], traceId: string): Span[] {
  return build(events, traceId, process.env["LOKI_GOAL_ID"] || undefined, true);
}

const kv = (k: string, v: Attr) => ({ key: k, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } });

function bodyOf(spans: readonly Span[]): string {
  return JSON.stringify({ resourceSpans: [{ resource: { attributes: [kv("service.name", "loki")] }, scopeSpans: [{ scope: { name: "loki" }, spans: spans.map((s) => ({ traceId: s.traceId, spanId: s.spanId, ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}), name: s.name, kind: 1, startTimeUnixNano: s.startUnixNano, endTimeUnixNano: s.endUnixNano, attributes: Object.entries(s.attributes).map(([k, v]) => kv(k, v)) })) }] }] });
}

function headersOf(raw: string | undefined): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  for (const part of (raw ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i > 0) { const k = part.slice(0, i).trim(); if (/^[A-Za-z0-9-]+$/.test(k)) h[k] = part.slice(i + 1).trim(); }
  }
  return h;
}

async function post(spans: readonly Span[], env: NodeJS.ProcessEnv): Promise<void> {
  if (spans.length === 0) return;
  try {
    const url = `${(env["LOKI_TRACE_ENDPOINT"] ?? "").trim().replace(/\/+$/, "")}/v1/traces`;
    await fetch(url, { method: "POST", headers: headersOf(env["LOKI_TRACE_HEADERS"]), body: bodyOf(spans), signal: AbortSignal.timeout(5000) });
  } catch { /* a trace never fails a run */ }
}

interface RunState { events: EventEnvelope[]; sent: Set<string>; inflight: Promise<void>[] }
const states = new Map<string, RunState>();
const SEND_ON = new Set(["stage.completed", "cost", "run.completed"]); // cost is written right after its session.ended: sent then, the session's span holds its dollars and tokens

function traceOf(st: RunState, env: NodeJS.ProcessEnv): string {
  const s = st.events.find((e) => e.type === "run.started");
  const given = s?.data["trace_id"];
  return typeof given === "string" && /^[0-9a-f]{32}$/.test(given) ? given : traceIdFor(env, st.events[0]?.run ?? "");
}

function pending(st: RunState, env: NodeJS.ProcessEnv, final: boolean): Span[] {
  const fresh = build(st.events, traceOf(st, env), env["LOKI_GOAL_ID"] || undefined, final).filter((s) => !st.sent.has(s.spanId));
  for (const s of fresh) st.sent.add(s.spanId);
  return fresh;
}

/** Supervisor only, after each line it wrote. Not awaited. */
export function onAppended(e: EventEnvelope, runDir: string): void {
  const env = process.env;
  if (!traceOn(env)) return;
  try {
    let st = states.get(runDir);
    if (!st) { st = { events: [], sent: new Set(), inflight: [] }; states.set(runDir, st); }
    st.events.push(e);
    if (!SEND_ON.has(e.type)) return;
    const p = post(pending(st, env, false), env);
    st.inflight.push(p);
    void p.finally(() => { const i = st!.inflight.indexOf(p); if (i >= 0) st!.inflight.splice(i, 1); });
  } catch { /* never fails a run */ }
}

/** The rest, at the end of a run. Never throws. */
export async function flushTrace(at: { runDir: string; runId: string }): Promise<void> {
  const env = process.env;
  if (!traceOn(env)) return;
  try {
    const st = states.get(at.runDir);
    if (!st) return;
    await Promise.allSettled(st.inflight);
    await post(pending(st, env, true), env);
    states.delete(at.runDir);
  } catch { /* never fails a run */ }
}

/** LOKI_TRACE_LINK with {trace_id}; https only. */
export function traceLink(pattern: string | undefined, traceId: string | null): string | null {
  if (!pattern || !traceId || !/^[0-9a-f]{32}$/.test(traceId)) return null;
  const url = pattern.replaceAll("{trace_id}", traceId);
  return /^https:\/\/[^\s]+$/i.test(url) ? url : null;
}
