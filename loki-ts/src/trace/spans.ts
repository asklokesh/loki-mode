// A run's log as spans. Pure: nothing is read, sent or written here. The same spans answer the Hub's trace page and go to a collector; the Hub keeps no second copy.
// Every key holds the run id, so two runs of one trace never share a span id. Only the names in ALLOWED leave, and a value that looks like a path is dropped:
// no path, command, prompt, code or task text is ever an attribute.
import type { EventEnvelope } from "../engine10/types.ts";
import type { ReadLine } from "../ship/ledger.ts";
import { roleOfStage } from "../util/agent_identity.ts";
import type { OutsideLine } from "../util/outside_log.ts";
import { spanIdOf, traceOfAct } from "./ids.ts";

type Attr = string | number | boolean;
export interface Span { traceId: string; spanId: string; parentSpanId?: string; kind: "goal" | "run" | "stage" | "session" | "model_call" | "tool" | "check" | "act"; name: string; startUnixNano: string; endUnixNano: string; /** null: no definite outcome recorded */ ok: boolean | null; attributes: Record<string, Attr> }

/** The only attribute names that leave this machine. */
export const ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "loki.run", "loki.stage", "loki.session", "loki.agent", "loki.role", "loki.provider", "loki.model", "loki.exit", "loki.label", "loki.tool", "loki.check", "loki.usd", "loki.input_tokens", "loki.output_tokens",
  "loki.goal", "loki.work", "loki.try", "loki.phase", "loki.act", "loki.outcome", "loki.cache_read_tokens", "loki.cache_write_tokens", "loki.environment", "loki.rehearsal",
  "loki.sources", "loki.read", "loki.in", "loki.unsure", "loki.wave", "loki.items",
  "gen_ai.operation.name", "gen_ai.provider.name", "gen_ai.request.model", "gen_ai.tool.name", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_creation.input_tokens",
]);

const nano = (ms: number): string => (BigInt(Math.round(ms)) * 1000000n).toString();
const msOf = (ts: string): number => { const n = Date.parse(ts); return Number.isFinite(n) ? n : 0; };
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A short plain word or id. A value with a slash is a path or a command, so it is left out. */
const str = (v: unknown, max = 80): string | undefined => (typeof v === "string" && v !== "" && !/[\\/]/.test(v) ? v.slice(0, max) : undefined);
/** An agent id is "<run id>/<session id>": the one value with a slash that leaves, and only in that shape. */
const agentId = (v: unknown): string | undefined => (typeof v === "string" && /^[A-Za-z0-9._-]{1,80}\/[A-Za-z0-9._-]{1,80}$/.test(v) ? v : undefined);
/** A model's name, which may carry its maker and the service it is reached through ("maker/name", "service/maker/name"). Never a path: it starts with a name and holds no other sign. */
const modelName = (v: unknown): string | undefined => (typeof v === "string" && /^[A-Za-z0-9][\w.:@[\]-]{0,79}(\/[A-Za-z0-9][\w.:@[\]-]{0,79}){0,2}$/.test(v) ? v : undefined);
/** How an outside act went: done, not known, or anything else, which is a failure. */
const actOk = (outcome: string): boolean | null => (outcome === "done" ? true : outcome === "unknown" ? null : false);
const roleOf = (stage: string | null | undefined): string | undefined => (stage ? roleOfStage(stage) : undefined);
/** What kind of check it was. A test's name is "<runner>:<file>", so only what stands before the colon leaves this machine. */
const checkKind = (v: unknown): string | undefined => str(typeof v === "string" ? v.split(/[:(]/)[0]!.trim() : undefined);

function clean(attrs: Record<string, Attr | undefined>): Record<string, Attr> {
  const out: Record<string, Attr> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && ALLOWED_ATTRIBUTES.has(k)) out[k] = v;
  return out;
}

/** The OpenTelemetry GenAI names, beside loki.* and made only from them. GenAI input tokens count the cached ones; a call with no usage at all says none. */
const GENAI_OP: Partial<Record<Span["kind"], string>> = { model_call: "chat", session: "invoke_agent", tool: "execute_tool" };
function genAiOf(kind: Span["kind"], a: Record<string, Attr>): Record<string, Attr> {
  const op = GENAI_OP[kind];
  if (!op) return {};
  const n = (k: string): number => num(a[k]) ?? 0;
  const read = n("loki.cache_read_tokens"), write = n("loki.cache_write_tokens"), input = n("loki.input_tokens") + read + write, output = n("loki.output_tokens"), used = input + output > 0;
  return clean({ "gen_ai.operation.name": op, "gen_ai.provider.name": a["loki.provider"] === "claude" ? "anthropic" : undefined, "gen_ai.request.model": a["loki.model"], "gen_ai.tool.name": a["loki.tool"],
    "gen_ai.usage.input_tokens": used && a["loki.input_tokens"] !== undefined ? input : undefined, "gen_ai.usage.output_tokens": used ? a["loki.output_tokens"] : undefined,
    "gen_ai.usage.cache_read.input_tokens": used ? a["loki.cache_read_tokens"] : undefined, "gen_ai.usage.cache_creation.input_tokens": used ? a["loki.cache_write_tokens"] : undefined });
}

/** One tool call of a session, from the run's outside log. */
export interface ToolCall { session: string; tool: string; ts: string; seconds: number | null; n: number }
export const callsOf = (lines: readonly OutsideLine[]): ToolCall[] => lines.filter((l) => l.kind === "command").map((l) => ({ session: l.session, tool: l.tool ?? "", ts: l.ts, seconds: l.seconds ?? null, n: l.n }));

/** Spans of one run's events, open ones closed at the last line. goalId: the goal the run belongs to, when it has one (its span is the run's parent, the same id for
 *  every run of the goal). calls: every tool call, when the outside log is vouched for; without them the longest of each session stand in. */
export function spansOf(events: readonly EventEnvelope[], traceId: string, goalId?: string, calls?: readonly ToolCall[]): Span[] {
  if (events.length === 0) return [];
  const spans: Span[] = [];
  const runId = events[0]!.run;
  const lastMs = msOf(events[events.length - 1]!.ts);
  const key = (k: string): string => `${runId}|${k}`;
  const runSpan = spanIdOf(traceId, "run", runId);
  const started = events.find((e) => e.type === "run.started") ?? events[0]!;
  // A prior completion no longer describes a run that resumed. Later bookkeeping can follow a valid completion.
  const last = events.findLast((e) => e.type === "run.started" || e.type === "run.resumed" || e.type === "run.completed");
  const done = last?.type === "run.completed" ? last : undefined;
  const goal = str(goalId) ?? str(started.data["goal_id"]);
  const step = events.find((e) => e.type === "work.step")?.data;
  const attempts = num(step?.["attempts"]);
  spans.push({
    traceId, spanId: runSpan, ...(goalId ? { parentSpanId: spanIdOf(traceId, "goal", goalId) } : {}), kind: "run", name: "loki.run", startUnixNano: nano(msOf(started.ts)), endUnixNano: nano(done ? msOf(done.ts) : lastMs),
    ok: done ? /^(VERIFIED|ALREADY_SATISFIED)$/.test(String(done.data["verdict"] ?? "")) : null, // only a run that reached its goal is a success to a tracing tool
    attributes: clean({ "loki.run": runId, "loki.goal": goal, "loki.work": str(started.data["change_id"]) ?? str(step?.["work_id"]), "loki.try": attempts !== undefined ? attempts + 1 : undefined, "loki.label": str(done?.data["verdict"] ?? done?.data["label"]) }),
  });
  if (goalId) {
    const run = spans[0]!;
    spans.push({ traceId, spanId: spanIdOf(traceId, "goal", goalId), kind: "goal", name: "loki.goal", startUnixNano: run.startUnixNano, endUnixNano: run.endUnixNano, ok: null, attributes: clean({ "loki.goal": str(goalId) }) });
  }
  // Both tool sources describe what the session reported. Neither records a command exit.
  for (const c of calls ?? []) {
    const t = msOf(c.ts), sid = str(c.session, 120) ?? "";
    spans.push({ traceId, spanId: spanIdOf(traceId, "tool", key(`${sid}|call|${c.n}`)), parentSpanId: spanIdOf(traceId, "session", key(sid)), kind: "tool", name: "loki.tool", startUnixNano: nano(t - (c.seconds ?? 0) * 1000), endUnixNano: nano(t), ok: null, attributes: clean({ "loki.run": runId, "loki.session": sid, "loki.tool": str(c.tool, 40) }) });
  }
  const stageSeen = new Map<string, number>();
  const openStage = new Map<string, { id: string; startMs: number }>();
  const lastStageSpan = new Map<string, string>();
  const sessions = new Map<string, { id: string; startMs: number; stage: string | null; data: Record<string, unknown> }>();
  const sessionSpans = new Map<string, Span>();
  const acts = new Map<string, { id: string; startMs: number; stage: string | null; act: string | undefined }>();
  const parentOf = (stage: string | null | undefined): string => (stage && (openStage.get(stage)?.id ?? lastStageSpan.get(stage))) || runSpan;
  let checkN = 0, callN = 0, actN = 0, prevMs = 0;
  const closeStages = (endMs: number): void => { for (const [stage, o] of openStage) spans.push({ traceId, spanId: o.id, parentSpanId: runSpan, kind: "stage", name: `loki.stage.${stage}`, startUnixNano: nano(o.startMs), endUnixNano: nano(endMs), ok: null, attributes: clean({ "loki.run": runId, "loki.stage": stage }) }); openStage.clear(); };
  for (const e of events) {
    const t = msOf(e.ts);
    const d = e.data;
    if (e.type === "run.resumed") closeStages(prevMs); // a stage a killed process left open ended at its last line, before the resume starts it again
    prevMs = t;
    if (e.type === "stage.started" && e.stage) {
      const n = (stageSeen.get(e.stage) ?? 0) + 1; stageSeen.set(e.stage, n);
      const id = spanIdOf(traceId, "stage", key(`${e.stage}#${n}`));
      openStage.set(e.stage, { id, startMs: t }); lastStageSpan.set(e.stage, id);
    } else if ((e.type === "stage.completed" || e.type === "stage.failed" || e.type === "stage.skipped") && e.stage) {
      const o = openStage.get(e.stage);
      if (o) { spans.push({ traceId, spanId: o.id, parentSpanId: runSpan, kind: "stage", name: `loki.stage.${e.stage}`, startUnixNano: nano(o.startMs), endUnixNano: nano(t), ok: e.type === "stage.skipped" ? null : e.type === "stage.completed", attributes: clean({ "loki.run": runId, "loki.stage": e.stage, "loki.role": roleOf(e.stage), "loki.label": e.type === "stage.completed" ? str(d["verdict"] ?? d["label"]) : e.type.slice(6) }) }); openStage.delete(e.stage); }
    } else if (e.type === "session.started") {
      const sid = str(d["session_id"], 120) ?? `s${spans.length}`;
      sessions.set(sid, { id: spanIdOf(traceId, "session", key(sid)), startMs: t, stage: e.stage ?? null, data: d });
    } else if (e.type === "session.ended") {
      const sid = str(d["session_id"], 120) ?? "";
      const s = sessions.get(sid);
      if (s) {
        const exit = str(d["exit"]);
        const sp: Span = { traceId, spanId: s.id, parentSpanId: parentOf(s.stage), kind: "session", name: "loki.session", startUnixNano: nano(s.startMs), endUnixNano: nano(t), ok: exit === "error" || exit === "killed" ? false : exit === "done" || exit === "completed" || exit === "already_done" ? true : null, attributes: clean({ "loki.run": runId, "loki.stage": s.stage ?? undefined, "loki.session": sid, "loki.agent": agentId(s.data["agent_id"]), "loki.role": str(s.data["role"]) ?? roleOf(s.stage), "loki.provider": str(s.data["provider"]), "loki.model": modelName(s.data["model"]), "loki.exit": exit }) };
        spans.push(sp); sessionSpans.set(sid, sp); sessions.delete(sid);
      }
    } else if (e.type === "session.commands" && !calls) {
      const sid = str(d["session_id"], 120) ?? "";
      const parent = spanIdOf(traceId, "session", key(sid));
      const rows = Array.isArray(d["commands"]) ? (d["commands"] as unknown[]) : [];
      rows.forEach((r, i) => {
        const row = (r ?? {}) as Record<string, unknown>;
        const secs = num(row["seconds"]) ?? 0; // session.ts longestCommands
        spans.push({ traceId, spanId: spanIdOf(traceId, "tool", key(`${sid}|${i}|${String(row["tool"] ?? "")}`)), parentSpanId: parent, kind: "tool", name: "loki.tool", startUnixNano: nano(t - secs * 1000), endUnixNano: nano(t), ok: null, attributes: clean({ "loki.run": runId, "loki.session": sid, "loki.tool": str(row["tool"], 40) }) });
      });
    } else if (e.type === "test.result" || e.type === "judge" || e.type === "verify.steps") {
      const n = ++checkN;
      const secs = e.type === "verify.steps" ? (num(d["seconds"]) ?? 0) : (num(d["duration_s"]) ?? 0);
      const name = e.type === "test.result" ? checkKind(d["name"]) : e.type === "judge" ? checkKind(d["key"]) : "verify.steps";
      const result = e.type === "test.result" ? str(d["result"]) : str(d["verdict"] ?? d["answer"]);
      spans.push({ traceId, spanId: spanIdOf(traceId, "check", key(`${e.type}#${n}`)), parentSpanId: parentOf(e.stage), kind: "check", name: "loki.check", startUnixNano: nano(t - secs * 1000), endUnixNano: nano(t), ok: result === "pass" || result === "passed" ? true : result === "fail" || result === "failed" ? false : null, attributes: clean({ "loki.run": runId, "loki.stage": e.stage ?? undefined, "loki.check": name, "loki.label": result }) });
    } else if (e.type === "cost") {
      const sid = str(d["session_id"], 120);
      const usd = num(d["usd"]) ?? num(d["total_cost_usd"]);
      const sp = sid ? (sessionSpans.get(sid) ?? spans.find((s) => s.spanId === spanIdOf(traceId, "session", key(sid)))) : undefined;
      if (sp) {
        if (usd !== undefined) sp.attributes["loki.usd"] = usd;
        const i = num(d["input_tokens"]); const o = num(d["output_tokens"]); if (i !== undefined) sp.attributes["loki.input_tokens"] = i; if (o !== undefined) sp.attributes["loki.output_tokens"] = o;
        const cr = num(d["cache_read_tokens"]); const cw = num(d["cache_creation_tokens"]); if (cr !== undefined) sp.attributes["loki.cache_read_tokens"] = cr; if (cw !== undefined) sp.attributes["loki.cache_write_tokens"] = cw;
      }
    } else if (e.type === "model.call") {
      const n = ++callN;
      const outcome = str(d["outcome"]) ?? "unmeasured";
      const stage = e.stage ?? str(d["stage"]);
      const from = msOf(String(d["started_at"] ?? "")), to = msOf(String(d["ended_at"] ?? "")), timed = from > 0 && to >= from; // a line with no times (the bash writer's) stays at the moment it was written
      spans.push({ traceId, spanId: spanIdOf(traceId, "model_call", key(str(d["call_id"], 120) ?? `call#${n}`)), parentSpanId: parentOf(stage), kind: "model_call", name: "loki.model_call", startUnixNano: nano(timed ? from : t), endUnixNano: nano(timed ? to : t), ok: outcome === "ok" ? true : outcome === "failed" ? false : null, attributes: clean({ "loki.run": runId, "loki.stage": stage ?? undefined, "loki.phase": str(d["phase"]), "loki.role": str(d["role"]), "loki.model": modelName(d["model"]), "loki.usd": num(d["usd"]), "loki.input_tokens": num(d["input_tokens"]), "loki.output_tokens": num(d["output_tokens"]), "loki.cache_read_tokens": num(d["cache_read_tokens"]), "loki.cache_write_tokens": num(d["cache_creation_tokens"]), "loki.outcome": outcome }) });
    } else if (e.type === "act.intent") {
      const k = str(d["key"], 120) ?? `act#${++actN}`;
      acts.set(k, { id: spanIdOf(traceId, "act", key(k)), startMs: t, stage: e.stage ?? null, act: str(d["act"], 40) });
    } else if (e.type === "act.result") {
      const k = str(d["key"], 120) ?? "";
      const a = acts.get(k);
      const outcome = str(d["outcome"], 20) ?? "unknown";
      if (a) { spans.push({ traceId, spanId: a.id, parentSpanId: parentOf(a.stage), kind: "act", name: "loki.act", startUnixNano: nano(a.startMs), endUnixNano: nano(t), ok: actOk(outcome), attributes: clean({ "loki.run": runId, "loki.stage": a.stage ?? undefined, "loki.act": a.act, "loki.outcome": outcome }) }); acts.delete(k); }
    }
  }
  closeStages(lastMs); // spans still open when the log ends close at its last line
  for (const [sid, s] of sessions) spans.push({ traceId, spanId: s.id, parentSpanId: runSpan, kind: "session", name: "loki.session", startUnixNano: nano(s.startMs), endUnixNano: nano(lastMs), ok: null, attributes: clean({ "loki.run": runId, "loki.session": sid, "loki.stage": s.stage ?? undefined }) });
  for (const [, a] of acts) spans.push({ traceId, spanId: a.id, parentSpanId: parentOf(a.stage), kind: "act", name: "loki.act", startUnixNano: nano(a.startMs), endUnixNano: nano(lastMs), ok: null, attributes: clean({ "loki.run": runId, "loki.stage": a.stage ?? undefined, "loki.act": a.act, "loki.outcome": "unknown" }) }); // an intent with no result: not known to have happened
  for (const s of spans) Object.assign(s.attributes, genAiOf(s.kind, s.attributes));
  return spans;
}

/** What each kind of ship line is called as an act. A line of another kind is no act on what people use, so it is no span. */
const SHIP_ACT: Partial<Record<ReadLine["kind"], string>> = { deploy: "deploy", rollback: "deploy.take_back", accept: "deploy.accept", yes: "deploy.yes", approval: "deploy.approve", database: "deploy.database", incident: "deploy.incident", program: "deploy.program" };
/** The acts of a repository's ship record (ship/ledger.ts) as spans: a deploy, a yes, a take-back, a change across repositories. Each stands in the trace its line
 *  names, under the run or the goal it belongs to. A line from before lines named their work, one nobody can check, and a move with no end are left out. The person's
 *  name, the target, the reason and the address stay in the record: none of them is an attribute. */
export function spansOfShip(lines: readonly ReadLine[]): (Span & { run: string | null })[] {
  const began = new Map<string, string>();
  for (const l of lines) if (l.trusted && !began.has(l.id)) began.set(l.id, l.at); // a move is written when it starts and again when it ends
  const out = new Map<string, Span & { run: string | null }>();
  for (const l of lines) {
    const act = SHIP_ACT[l.kind], ids = l.data["ids"] as { goal?: string | null; work?: string | null; run?: string | null } | undefined;
    if (!l.trusted || !act || !ids || l.data["end"] === "started") continue;
    const traceId = traceOfAct(l.data["trace_id"], l.id), whole = l.kind === "program", back = l.data["reverse"] === true;
    const ended = whole ? (l.data["ok"] === true ? "done" : "failed") : typeof l.data["end"] === "string" ? l.data["end"] : "done";
    // held waits for a person, so how it went is not known yet; a build that went back again did not go through
    const ok = l.kind === "rollback" ? ended === "rolled back" : ended === "held" ? null : ended === "done" || ended === "accepted";
    const parent = ids.run && !whole ? spanIdOf(traceId, "run", ids.run) : ids.goal ? spanIdOf(traceId, "goal", ids.goal) : null;
    out.set(l.id, { traceId, spanId: spanIdOf(traceId, "act", l.id), ...(parent ? { parentSpanId: parent } : {}), kind: "act", name: "loki.act", startUnixNano: nano(msOf(began.get(l.id) ?? l.at)), endUnixNano: nano(msOf(l.at)), ok, run: ids.run ?? null,
      attributes: clean({ "loki.act": whole && back ? "deploy.program.take_back" : act, "loki.outcome": ended, "loki.environment": l.environment ?? undefined, "loki.goal": str(ids.goal), "loki.work": str(ids.work), "loki.run": str(ids.run), "loki.rehearsal": l.data["rehearsal"] === true ? true : undefined }) });
  }
  return [...out.values()];
}

/** The kinds of Hub act that stand in a run's trace: a recurring job that started or took an alert, a look at a problem after its fix, an update of a pull request, a notice, a wrong call on a risk reading, a move, a change of what became of a pull request, an act on what Loki learned. Each carries the ids of its run in its detail. */
export const HUB_ACTS: ReadonlySet<string> = new Set(["app.problem.checked", "change.update.ended", "change.update.started", "job.alert", "job.fired", "job.off", "job.on", "learning.alone.allow", "learning.alone.take_back", "learning.lesson.take_back", "learning.lesson.try", "notice.sent", "outcome.changed", "risk.wrong_call", "ship.to"]);
/** The Hub's own acts (rows of the actions table) as spans. A row of another kind, a detail that does not parse and one with no trace id are left out. The say, the person and the target stay in the record. */
export function spansOfHub(rows: readonly { ts: string; kind: string; target: string | null; detail: string | null }[]): Span[] {
  const out: Span[] = [];
  for (const r of rows) {
    if (!HUB_ACTS.has(r.kind) || !r.detail) continue;
    let d: Record<string, unknown>;
    try { d = JSON.parse(r.detail) as Record<string, unknown>; } catch { continue; }
    if (!d || typeof d["trace_id"] !== "string" || !/^[0-9a-f]{32}$/.test(d["trace_id"])) continue;
    const traceId = d["trace_id"], at = nano(msOf(r.ts)), run = str(d["run"]), session = str(d["session"]);
    const parent = run ? spanIdOf(traceId, "run", run) : null;
    out.push({ traceId, spanId: spanIdOf(traceId, "act", `${r.kind}|${r.ts}|${r.target ?? ""}`), ...(parent ? { parentSpanId: parent } : {}), kind: "act", name: "loki.act", startUnixNano: at, endUnixNano: at, ok: true,
      attributes: clean({ "loki.act": r.kind, "loki.run": run, "loki.goal": str(d["goal"]), "loki.work": str(d["work"]), "loki.session": session }) });
  }
  return out;
}
