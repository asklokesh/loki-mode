// A wide change as spans of one trace. New file: trace/spans.ts reads the log of one run; these come from the events of a wide change.
// One trace per wide change (rec.trace_id). A run started for an item carries the same trace id, but its own span has no parent here: same trace, not nested.
// Only names in trace/spans.ts ALLOWED_ATTRIBUTES leave. A repository name has a slash in some hosts, so an item is told by loki.work, its change id; a person's name stays in the record.
import type { Span } from "../trace/spans.ts";
import { sinksFor } from "../trace/send.ts";
import { spanIdOf } from "../trace/ids.ts";
import { ALLOWED_ATTRIBUTES } from "../trace/spans.ts";
import { isGood } from "./counts.ts";
import { changeIdOf } from "./record.ts";
import type { ItemTry, WideEvent, WideItem, WideRecord } from "./types.ts";

type Attr = string | number | boolean;
const HEX32 = /^[0-9a-f]{32}$/;
const nano = (ts: string | null | undefined): string => { const n = Date.parse(ts ?? ""); return (BigInt(Number.isFinite(n) ? n : 0) * 1000000n).toString(); };
const clean = (a: Record<string, Attr | undefined>): Record<string, Attr> => {
  const out: Record<string, Attr> = {};
  for (const [k, v] of Object.entries(a)) if (v !== undefined && ALLOWED_ATTRIBUTES.has(k) && !(typeof v === "string" && /[\\/]/.test(v))) out[k] = v;
  return out;
};
/** A person's own decisions; Loki's moves (read, held, done) stand in the wave and item spans. */
const DECISIONS: ReadonlySet<string> = new Set(["wide.scope.approved", "wide.scope.changed", "wide.way.edited", "wide.way.approved", "wide.let_go", "wide.item.again", "wide.item.left_out", "wide.stopped", "wide.undo.planned", "wide.undo.applied"]);

const scopeSpan = (rec: WideRecord, events: readonly WideEvent[]): Span => {
  const seen = events.filter((e) => e.kind.startsWith("wide.scope."));
  const end = rec.scope_approved?.at ?? seen[seen.length - 1]?.at ?? rec.stage_since;
  const count = (p: WideItem["place"]): number => rec.items.filter((i) => i.place === p).length;
  return { traceId: rec.trace_id, spanId: spanIdOf(rec.trace_id, "wide.scope", rec.id), kind: "act", name: "wide.scope", startUnixNano: nano(rec.asked_at), endUnixNano: nano(end), ok: rec.scope_approved ? true : null,
    attributes: clean({ "loki.sources": rec.read.sources, "loki.read": rec.read.read, "loki.in": count("in"), "loki.unsure": count("unsure") }) };
};
const waveId = (rec: WideRecord, n: number): string => spanIdOf(rec.trace_id, "wide.wave", `${rec.id}|${n}`);
const waveSpan = (rec: WideRecord, n: number, lastAt: string): Span | null => {
  const w = rec.waves.find((x) => x.n === n);
  if (!w || !w.started_at) return null;
  const items = rec.items.filter((i) => i.wave === n);
  return { traceId: rec.trace_id, spanId: waveId(rec, n), kind: "act", name: "wide.wave", startUnixNano: nano(w.started_at), endUnixNano: nano(w.ended_at ?? lastAt), ok: w.ended_at ? items.every((i) => i.state === "left_out" || i.tries.length === 0 || isGood({ ...i, tries: i.tries.slice(-1) })) : null,
    attributes: clean({ "loki.wave": n, "loki.items": items.length }) };
};
const itemSpan = (rec: WideRecord, item: WideItem, t: ItemTry, lastAt: string): Span => {
  const ended = t.ended_at !== null, work = changeIdOf(rec.id, item.repo);
  return { traceId: rec.trace_id, spanId: spanIdOf(rec.trace_id, "wide.item", `${work}|${t.n}`), ...(item.wave !== null && rec.waves.some((w) => w.n === item.wave && w.started_at) ? { parentSpanId: waveId(rec, item.wave) } : {}),
    kind: "act", name: "wide.item", startUnixNano: nano(t.started_at), endUnixNano: nano(t.ended_at ?? lastAt), ok: ended ? isGood({ ...item, tries: [t] }) : null,
    attributes: clean({ "loki.work": work, "loki.try": t.n, "loki.run": t.run_id ?? undefined, "loki.label": t.label ?? undefined, "loki.wave": item.wave ?? undefined, "loki.usd": t.cost_usd ?? undefined }) };
};
const decisionSpan = (rec: WideRecord, e: WideEvent): Span | null => {
  if (!DECISIONS.has(e.kind) || e.by.kind !== "person") return null;
  const repo = typeof e.data["repo"] === "string" ? e.data["repo"] : null, wave = typeof e.data["wave"] === "number" ? e.data["wave"] : undefined;
  return { traceId: rec.trace_id, spanId: spanIdOf(rec.trace_id, "wide.decision", `${rec.id}|${e.seq}`), kind: "act", name: "wide.decision", startUnixNano: nano(e.at), endUnixNano: nano(e.at), ok: true,
    attributes: clean({ "loki.act": e.kind, "loki.work": repo ? changeIdOf(rec.id, repo) : undefined, "loki.wave": wave }) };
};

/** wide.scope, one wide.wave each, one wide.item per try and one wide.decision per person's act. Only names in trace/spans.ts ALLOWED_ATTRIBUTES are used. */
export function spansOfWide(rec: WideRecord, events: readonly WideEvent[]): Span[] {
  if (!HEX32.test(rec.trace_id)) return [];
  const lastAt = events[events.length - 1]?.at ?? rec.stage_since;
  const out: Span[] = [scopeSpan(rec, events)];
  for (const w of rec.waves) { const s = waveSpan(rec, w.n, lastAt); if (s) out.push(s); }
  for (const i of rec.items) for (const t of i.tries) out.push(itemSpan(rec, i, t, lastAt));
  for (const e of events) { const s = decisionSpan(rec, e); if (s) out.push(s); }
  return out;
}

/** The spans this one event closes: a person's act, the approval of the scope, the end of a wave or of one repository's try. */
function closedBy(rec: WideRecord, e: WideEvent): Span[] {
  if (!HEX32.test(rec.trace_id)) return [];
  const out: Span[] = [], d = decisionSpan(rec, e);
  if (d) out.push(d);
  if (e.kind === "wide.scope.approved") out.push(scopeSpan(rec, [e]));
  if (e.kind === "wide.wave.ended" && typeof e.data["wave"] === "number") { const w = waveSpan(rec, e.data["wave"], e.at); if (w) out.push(w); }
  if (e.kind === "wide.item.ended" && typeof e.data["repo"] === "string") {
    const repo = e.data["repo"].toLowerCase(), item = rec.items.find((i) => i.repo.toLowerCase() === repo), t = typeof e.data["try"] === "number" ? item?.tries.find((x) => x.n === e.data["try"]) : item?.tries[item.tries.length - 1];
    if (item && t && t.ended_at !== null) out.push(itemSpan(rec, item, t, e.at));
  }
  return out;
}

/** Sends the spans that this event closes to the sinks that are set (trace/send.ts sinksFor). Never throws and never waits. */
export function emitSpan(rec: WideRecord, e: WideEvent, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const sinks = sinksFor(env);
    if (sinks.length === 0) return;
    const spans = closedBy(rec, e);
    if (spans.length === 0) return;
    const signal = new AbortController().signal;
    for (const s of sinks) void Promise.resolve().then(() => s.send(spans, signal)).catch(() => undefined);
  } catch { /* a trace never fails a change */ }
}
