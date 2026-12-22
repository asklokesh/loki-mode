// Lines in the Hub: the list with its lamp, and the acts on one line (read again, Off, On, Run once now, the signed web call). New file: no route owned a
// job that repeats. The keeper (server/lines_keeper.ts) starts with the routes; the one definition of a line's run, cost, pace and lamp is made here, so
// the page and the command say the same. A run's cost is runs.cost_usd and nothing else. Every query is held to the caller's organisation, and a line of
// another organisation answers 404.
import type { Context } from "hono";
import { actorStore, currentActor, actorLabel } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { costedRuns, firingCount, firingsOf, getLine, listLines, newestDue, runOfFiring, setOff, startsOf, usdOf, webhookSeen, type FiringRow, type LineRow } from "../../db/lines.ts";
import { fireNow, specOf, startKeeper, type Keeper } from "../lines_keeper.ts";
import type { NeedAction } from "./needs.ts";
import type { RouteCtx } from "./index.ts";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { leaveEnded, mayOpenReady, type LineSpec } from "../../../../../loki-ts/src/lines/line_file.ts";
import { trigger, type Trigger } from "../../../../../loki-ts/src/lines/trigger.ts";
import { periodMs, lastDue } from "../../../../../loki-ts/src/lines/schedule.ts";

export interface LineRun { firing: string; due_at: string; fired_at: string | null; cause: "schedule" | "webhook" | "once"; late: boolean; state: "fired" | "refused" | "skipped_off"; note: string | null; by: string | null; run: { source_id: string; run_id: string } | null; label: string | null; usd: number | null }
export interface LineView { id: string; name: string; repo: string; file: string; when: string; what: string; where: string; leave: string; owner: string; stand_in: string; off: boolean; off_by: string | null; off_at: string | null; next_due: string | null; lamp: "green" | "red" | "off" | "new"; lamp_why: string; runs: LineRun[]; runs_total: number; usd_total: number | null; pace_usd_week: number | null; pace_say: string; moved_from: string | null; trace_id: string | null; actions: NeedAction[] }
export interface LinesAnswer { lines: LineView[]; bad: { repo: string; file: string; why: string }[]; read_at: string; keeper: { alive: boolean; last_tick_at: string | null } }

const WEEK_MS = 7 * 24 * 3600_000;
/** Said as what it is: the one action a line's work is held to today. Anything else in the file is written there and gives no leave. */
const OPENS = "may open pull requests", DRAFTS = "nothing beyond a draft";
const money = (n: number): string => (Math.round(n * 100) / 100).toString();
const orgOfCaller = (): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : null; };
/** Rule 1: only a person changes a line. An agent's credential and a service are refused in the same words as everywhere. */
const mayAct = (): boolean => { const a = currentActor(); return !a || (!isAgentActor(a) && a.kind !== "service" && (a.kind === "owner" || a.scopes.includes("work:start"))); };

const act = (id: "off" | "on" | "run_once", label: string, line: string, primary = false): NeedAction => ({ id: id as NeedAction["id"], label, primary, method: "POST", path: `/v1/lines/${line}/${id === "run_once" ? "run" : id}`, body: null, ask: [], confirm: null, instead: null });

export const leaveSentence = (l: LineSpec["leave"] | undefined): string => {
  const parts: string[] = [];
  if (l) parts.push(mayOpenReady(l) ? OPENS : DRAFTS);
  const asked = (l?.actions ?? []).filter((a) => a !== "pr.open");
  if (asked.length) parts.push(`its file also names ${asked.join(", ")}, which the file alone does not allow`);
  if (l?.until) parts.push(`until ${l.until}`);
  if (typeof l?.limit === "number") parts.push(`up to ${l.limit} start${l.limit === 1 ? "" : "s"}`);
  if (typeof l?.limit_usd === "number") parts.push(`up to ${money(l.limit_usd)} dollars a run`);
  return parts.length ? parts.join("; ") : DRAFTS;
};

/** The number of due times of a schedule in the next seven days. */
function dueIn(t: Trigger, now: Date, ms = WEEK_MS): number {
  if (!t.next) return 0;
  let n = 0, cur = now.toISOString();
  const end = now.getTime() + ms;
  for (;;) {
    const nx = t.next(cur);
    if (!nx || Date.parse(nx) > end) return n;
    n++;
    cur = nx;
  }
}

export function lampOf(line: LineRow, spec: LineSpec | null, t: Trigger | null, f: FiringRow[], hasRun: boolean, now: Date, tickMs: number, o: { newestDue: string | null; ended: string | null }): { lamp: LineView["lamp"]; why: string } {
  if (line.off === 1) return { lamp: "off", why: `Turned off${line.off_by ? ` by ${line.off_by}` : ""}${line.off_at ? ` on ${line.off_at.slice(0, 10)}` : ""}. It starts nothing until it is turned on.` };
  if (o.ended) return { lamp: "off", why: o.ended };
  const newest = f[0] ?? null, nowIso = now.toISOString();
  // the schedule counts from when Loki first read the line, or from when it was last turned on or its times were changed
  const from = line.off_at && line.off_at > line.first_read_at ? line.off_at : line.first_read_at;
  if (newest?.state === "refused") return { lamp: "red", why: `The last start was refused: ${newest.note ?? "no reason was given"}` };
  if (spec?.when.kind === "schedule" && t?.next) {
    const due = lastDue(t, from, new Date(now.getTime() - 2 * tickMs).toISOString());
    if (due && (o.newestDue === null || Date.parse(o.newestDue) < Date.parse(due.due))) return { lamp: "red", why: `The start due at ${due.due.slice(0, 16).replace("T", " ")} UTC did not happen.` };
    if (!newest && !lastDue(t, from, nowIso)) return { lamp: "new", why: "No start has fallen due since Loki first read this line." };
    const p = periodMs(t, nowIso);
    if (newest && newest.fired_at && p !== null && now.getTime() - Date.parse(newest.fired_at) > p && !hasRun) return { lamp: "red", why: "The last start left no run behind." };
    return { lamp: "green", why: newest ? `The last start ${newest.cause === "once" ? "was made by hand" : newest.late === 1 ? "was late" : "was on time"}${hasRun ? ", and a run followed" : ""}.` : "A start is due now." };
  }
  if (!newest) return { lamp: "new", why: "Nothing has called this line yet." };
  return { lamp: "green", why: "The last call started work." };
}

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const keeper: Keeper = startKeeper(ctx);
  const noAgent = (c: Context): Response | null => {
    // JSON only, as every other route that changes something: a page of another site cannot send it without asking first
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const a = currentActor();
    if (a && isAgentActor(a)) return c.json({ error: "An agent cannot do this for a person.", code: "agent_refused" }, 403);
    if (a && a.kind === "service") return c.json({ error: "A service cannot do this for a person.", code: "agent_refused" }, 403);
    return null;
  };
  /** The line of this address, for this caller, with its file still there. */
  const lineOf = (c: Context): LineRow | null => { const l = getLine(sqlite, c.req.param("id") ?? "", orgOfCaller()); return l && !keeper.gone().has(l.id) ? l : null; };
  const notFound = (c: Context): Response => c.json({ error: "No such line." }, 404);

  const view = (line: LineRow, now = new Date()): LineView => {
    const org = orgOfCaller();
    const spec = specOf(line), t = spec ? trigger(spec.when) : null;
    const f = firingsOf(sqlite, line.id, org, 10);
    const runs: LineRun[] = f.map((x) => {
      const r = runOfFiring(sqlite, x, org);
      return { firing: x.id, due_at: x.due_at, fired_at: x.fired_at, cause: x.cause, late: x.late === 1, state: x.state, note: x.note, by: x.by, run: r ? { source_id: r.source_id, run_id: r.run_id } : null, label: r?.verdict ?? null, usd: r?.cost_usd ?? null };
    });
    const total = usdOf(sqlite, line.id, org), costs = costedRuns(sqlite, line.id, org, 10);
    const weekly = t?.next ? dueIn(t, now) : 0;
    const pace = costs.length && weekly ? (costs.reduce((a, b) => a + b, 0) / costs.length) * weekly : null;
    const ended = spec ? leaveEnded(spec.leave, startsOf(sqlite, line.id), now) : null;
    const lamp = lampOf(line, spec, t, f, runs[0]?.run != null, now, keeper.tickMs, { newestDue: newestDue(sqlite, line.id, org), ended });
    const off = line.off === 1;
    const owner = spec?.owner || "Nobody owns this line yet. Name an owner and a stand-in in its file.";
    const actions: NeedAction[] = mayAct() ? (off ? [act("on", "Turn on", line.id, true)] : ended ? [act("off", "Turn off", line.id)] : [act("run_once", "Run once now", line.id), act("off", "Turn off", line.id)]) : [];
    return {
      id: line.id, name: line.name, repo: line.repo, file: line.file, when: t?.describe() ?? "Not a kind of start this Hub knows.", what: spec?.what ?? "", where: !spec || spec.where === "." ? "this repository" : spec.where,
      leave: leaveSentence(spec?.leave), owner, stand_in: spec?.stand_in ?? "", off, off_by: off ? line.off_by : null, off_at: off ? line.off_at : null,
      next_due: !off && !ended && t?.next ? t.next(now.toISOString()) : null, lamp: lamp.lamp, lamp_why: lamp.why, runs, runs_total: firingCount(sqlite, line.id, org),
      usd_total: total.n ? total.sum : null, pace_usd_week: pace, pace_say: pace === null ? "not measured yet" : `about ${money(pace)} dollars a week at this pace`,
      moved_from: line.moved_from, trace_id: f[0]?.trace_id ?? null, actions,
    };
  };
  const answer = (): LinesAnswer => {
    const org = orgOfCaller(), last = keeper.lastTickAt();
    return {
      lines: listLines(sqlite, org).filter((l) => !keeper.gone().has(l.id)).map((l) => view(l)),
      bad: keeper.bad().filter((b) => org === null || b.org === org).map(({ repo, file, why }) => ({ repo, file, why })),
      read_at: last ?? new Date().toISOString(),
      keeper: { alive: last !== null && Date.now() - Date.parse(last) < 3 * keeper.tickMs, last_tick_at: last },
    };
  };
  const person = (): string => actorLabel();
  const leaveOver = (line: LineRow, now: Date): string | null => { const s = specOf(line); return s ? leaveEnded(s.leave, startsOf(sqlite, line.id), now) : null; };
  const detail = (trace: string | null, say: string): string => JSON.stringify({ trace_id: trace, source: null, run: null, goal: null, work: null, session: null, say });

  ctx.app.get("/v1/lines", (c) => c.json(answer()));

  ctx.app.post("/v1/lines/read", async (c) => {
    const no = noAgent(c); if (no) return no;
    await actorStore.exit(() => keeper.tick());
    const org = orgOfCaller(), m = keeper.moves(), mine = (x: { org: string | null }): boolean => org === null || x.org === org;
    return c.json({ ...answer(), moved: m.moved.filter(mine).map((x) => x.name), skipped: m.skipped.filter(mine).map(({ name, why }) => ({ name, why })) });
  });

  const toggle = (off: boolean) => (c: Context): Response => {
    const no = noAgent(c); if (no) return no;
    const line = lineOf(c);
    if (!line) return notFound(c);
    const now = new Date().toISOString(), by = person();
    setOff(sqlite, line.id, off, by, now, orgOfCaller());
    audit(ctx.db, { kind: off ? "line.off" : "line.on", target: line.id, result: "ok", org: line.org_id, detail: detail(null, `Line ${line.name} was turned ${off ? "off" : "on"} by ${by}.`) });
    return c.json({ ok: true, say: off ? `${line.name} is off. It starts nothing until it is turned on.` : `${line.name} is on.`, line: view(getLine(sqlite, line.id, orgOfCaller())!) });
  };
  ctx.app.post("/v1/lines/:id/off", toggle(true));
  ctx.app.post("/v1/lines/:id/on", toggle(false));

  ctx.app.post("/v1/lines/:id/run", async (c) => {
    const no = noAgent(c); if (no) return no;
    const line = lineOf(c);
    if (!line) return notFound(c);
    if (line.off === 1) return c.json({ ok: false, error: "This line is off. Turn it on first.", code: "line_off" }, 409);
    const now = new Date(), over = leaveOver(line, now);
    if (over) return c.json({ ok: false, error: over, code: "leave_ended" }, 409);
    const r = await fireNow(ctx, line, { due_at: `${now.toISOString().slice(0, 19)}.000Z`, cause: "once", by: person(), now });
    if (r.state === "refused") return c.json({ ok: false, error: r.note, firing: r.firing, line: view(line) }, 409);
    return c.json({ ok: true, say: r.inserted ? r.note ?? `${line.name} was started once.` : `${line.name} was started a moment ago.`, deduped: !r.inserted, firing: r.firing, line: view(line) });
  });

  ctx.app.post("/v1/lines/:id/fire", async (c) => {
    const line = lineOf(c);
    if (!line) return notFound(c);
    const spec = specOf(line);
    if (!spec || spec.when.kind !== "webhook") return c.json({ error: "This line does not start from a web call.", code: "not_a_web_line" }, 400);
    const text = await c.req.text();
    // a secret that cannot be read is no secret: the sender then does not match, and the call starts nothing
    const t = trigger(spec.when, { secret: (name) => { try { return secretStore(process.env).read(name)?.trim() || null; } catch { return null; } } });
    if (!t?.accept) return c.json({ error: "This line cannot take a web call.", code: "not_a_web_line" }, 400);
    const got = await t.accept(new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body: text }));
    if (!got.ok) return c.json({ ok: false, error: got.reason }, 401);
    const f = got.value;
    if (!f) return c.json({ ok: true, fired: false });
    if (line.off === 1) return c.json({ ok: true, fired: false, why: "This line is off." });
    const over = leaveOver(line, new Date());
    if (over) return c.json({ ok: true, fired: false, why: over });
    const by = `webhook:${f.key}`.slice(0, 200);
    if (webhookSeen(sqlite, line.id, by)) return c.json({ ok: true, fired: false, duplicate: true });
    let due = Date.parse(f.due_at);
    if (!Number.isFinite(due)) due = Date.now();
    for (let i = 0; i < 50; i++) {
      const r = await fireNow(ctx, line, { due_at: new Date(due + i).toISOString(), cause: "webhook", by });
      if (r.inserted) return r.state === "refused" ? c.json({ ok: false, error: r.note, firing: r.firing }, 409) : c.json({ ok: true, fired: true, firing: r.firing });
      if (webhookSeen(sqlite, line.id, by)) return c.json({ ok: true, fired: false, duplicate: true });
    }
    return c.json({ ok: false, error: "Too many calls arrived in the same moment. Send it again." }, 409);
  });
}
