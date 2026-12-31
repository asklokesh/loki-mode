// CPE-05: Server-Sent Events for one run's new events and for runs-list changes.
// Driven by the store: a short poll of the events table sees rows from ingest (and so from the shipper watcher) with no coupling to the writer.
// Auth: /v1/* is already behind tokenGuard in app.ts. Streams are bounded; a disconnect frees its slot.
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { events, runs } from "../../db/schema.ts";
import type { RouteCtx } from "./index.ts";
import { CHANGE_STREAM_PREFIX } from "../../../../../loki-ts/src/engine10/types.ts";
import { currentActor } from "../actor.ts";
import { within } from "../../db/company.ts";
import { standingNow, tokenScopesNow, viewNow, type ScopedActor } from "../../db/tenancy.ts";
import { browserEnded, runInOrg } from "../auth.ts";
import { waitingBrowsers } from "./door.ts";

/** The run ids of change streams and merge-queue streams, which get no runs row: two ranges of the primary key. */
const RUNLESS = [CHANGE_STREAM_PREFIX, "merge-queue-"].map((p) => `(run_id >= '${p}' and run_id < '${p.slice(0, -1)}.')`).join(" or ");
const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** A tick returns frames to send, or frames plus end:true to send them and close the stream. */
export type SseTick = () => string[] | { frames: string[]; end: true };

/** Bounded SSE responder (shared by the run streams and the Ask stream). Each instance has its own slot count; a slot is freed exactly once on abort, cancel, end or error. */
/** Stream caps for scoped callers (tenancy, review 4 item 2), all derived from the pool size: slots kept for the owner, and the most one
 *  organisation or one token may hold. With max 32: 8 kept for the owner, 12 per organisation, 4 per token. */
export function scopedStreamCaps(maxStreams: number): { ownerReserve: number; perOrg: number; perToken: number } {
  const ownerReserve = Math.max(1, Math.ceil(maxStreams / 4)), perOrg = Math.max(1, Math.floor((maxStreams - ownerReserve) / 2));
  return { ownerReserve, perOrg, perToken: Math.max(1, Math.min(4, perOrg)) };
}

export function createSse(opts: { pollMs: number; heartbeatMs: number; maxStreams: number }) {
  const enc = new TextEncoder();
  let open = 0;
  // scoped streams only (a key is passed only for an API token): owner streams and every stream with tenancy off use the one pool, as before
  const caps = scopedStreamCaps(opts.maxStreams), scopedOpen = { all: 0, org: new Map<string, number>(), token: new Map<string, number>() };
  const headers = { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" };

  return (signal: AbortSignal, hello: string, tick: SseTick, key?: { org: string; token: string }): Response => {
    if (open >= opts.maxStreams) return Response.json({ error: "too many streams" }, { status: 429, headers: { "retry-after": "5" } });
    if (key && (open >= opts.maxStreams - caps.ownerReserve || (scopedOpen.org.get(key.org) ?? 0) >= caps.perOrg || (scopedOpen.token.get(key.token) ?? 0) >= caps.perToken)) {
      return Response.json({ error: "too many streams for this token or organisation", code: "stream_cap" }, { status: 429, headers: { "retry-after": "5" } });
    }
    open++;
    const bump = (d: number) => { if (!key) return; scopedOpen.all += d; scopedOpen.org.set(key.org, (scopedOpen.org.get(key.org) ?? 0) + d); scopedOpen.token.set(key.token, (scopedOpen.token.get(key.token) ?? 0) + d); };
    bump(1);
    let freed = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    const free = () => { if (freed) return; freed = true; clearInterval(poll); clearInterval(beat); open--; bump(-1); };
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const send = (s: string) => { try { ctrl.enqueue(enc.encode(s)); } catch { free(); } };
        const close = () => { free(); try { ctrl.close(); } catch { /* already closed */ } };
        send(hello);
        poll = setInterval(() => {
          try {
            const r = tick();
            if (Array.isArray(r)) { for (const f of r) send(f); } else { for (const f of r.frames) send(f); close(); }
          } catch { close(); }
        }, opts.pollMs);
        beat = setInterval(() => send(": heartbeat\n\n"), opts.heartbeatMs);
        if (signal.aborted) close(); else signal.addEventListener("abort", close, { once: true });
      },
      cancel: free,
    });
    return new Response(body, { headers });
  };
}

export function mount(ctx: RouteCtx): void {
  const pollMs = num(process.env.LOKI_CONTROL_STREAM_POLL_MS, 1000);
  const heartbeatMs = num(process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS, 15000);
  const maxStreams = num(process.env.LOKI_CONTROL_STREAM_MAX, 32);
  const { db } = ctx;
  const sse = createSse({ pollMs, heartbeatMs, maxStreams });

  /** The caller as they stand on this tick: held to fewer repositories, or out of the company, since the stream opened. */
  const resolved = (a: ScopedActor): ScopedActor => ({ ...a, ...standingNow(db, a.orgId, a.userId) });
  const maxSeq = (source: string, run: string): number =>
    db.select({ m: sql<number | null>`max(${events.seq})` }).from(events).where(and(eq(events.sourceId, source), eq(events.runId, run))).get()?.m ?? -1;

  ctx.app.get("/v1/runs/:source/:run/stream", (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    if (!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()) return c.json({ error: "run not found" }, 404);
    // Resume point: Last-Event-ID (reconnect) or ?after=; a fresh client with neither gets only events from now on.
    const given = c.req.header("last-event-id") ?? c.req.query("after");
    const parsed = given === undefined || given === "" ? NaN : Number(given);
    let cursor = Number.isInteger(parsed) ? parsed : maxSeq(source, run);
    // tenancy (S5): a stream opened with a scoped token re-checks it on every tick; revoked, expired, demoted below runs:read, or the run no
    // longer in its organisation ends the stream before anything else is sent. Tenancy off or the owner: no check, as before.
    const actor = currentActor(), scoped = actor && actor.kind !== "owner" ? actor : null;
    const end = { frames: ["event: end\ndata: {\"reason\":\"access ended\"}\n\n"], end: true as const };
    const tick = (): string[] | typeof end => {
      if (browserEnded(db, actor) || (scoped && (viewNow(db, scoped.tokenId) === null || !runInOrg(db, source, run, resolved(scoped))))) return end;
      const rows = db.select().from(events).where(and(eq(events.sourceId, source), eq(events.runId, run), gt(events.seq, cursor))).orderBy(asc(events.seq)).limit(200).all();
      if (rows.length) cursor = rows[rows.length - 1]!.seq;
      return rows.map((e) => `id: ${e.seq}\nevent: event\ndata: ${JSON.stringify({ run: e.runId, seq: e.seq, ts: e.ts, type: e.type, stage: e.stage, data: e.data })}\n\n`);
    };
    const first = tick(); // replay for a resuming client is flushed with the hello
    if (!Array.isArray(first)) return c.json({ error: "unauthorized" }, 401);
    return sse(c.req.raw.signal, `retry: 3000\n: connected\n\n${first.join("")}`, tick, scoped ? { org: scoped.orgId, token: scoped.tokenId } : undefined);
  });

  ctx.app.get("/v1/stream", (c) => {
    // tenancy: a scoped token hears of its organisation's runs only, and stops hearing when its access ends (as the stream of one run does)
    const actor = currentActor(), scoped = actor && actor.kind !== "owner" ? actor : null;
    // A run's own row moves with its lines (last_seq, last_event_at), so a tick reads no events for it. Change and merge-queue streams have no
    // runs row: their newest seq is kept here, and a source's are read again only when that source sent something. No clock is compared: a source's
    // mark is its last_seen and the count of its lines of that moment, so a line committed late or by a server with a slow clock still changes it.
    const seqs = new Map<string, string>(), heard = new Map<string, string>();
    const readRunless = (): void => {
      // the joined empty text keeps each count on the index of arrival times, not on every line of the source
      for (const s of db.$client.query("select s.id id, s.last_seen t, (select count(*) from events e where e.received_at = s.last_seen and e.source_id || '' = s.id) n from sources s").all() as { id: string; t: string; n: number }[]) {
        const mark = `${s.t}|${s.n}`;
        if (heard.get(s.id) === mark) continue;
        for (const e of db.$client.query(`select run_id r, max(seq) m from events where source_id = ? and (${RUNLESS}) group by run_id`).all(s.id) as { r: string; m: number }[]) seqs.set(`${s.id}:${e.r}`, String(e.m));
        heard.set(s.id, mark);
      }
    };
    const snapshot = (who: ScopedActor | null): Map<string, string> => {
      const m = new Map<string, string>();
      if (!scoped) { readRunless(); for (const [k, v] of seqs) m.set(k, v); } // the owner also hears of change streams, which have no runs row
      for (const r of db.select({ s: runs.sourceId, r: runs.runId, v: runs.verdict, e: runs.endedAt, q: runs.lastSeq, t: runs.lastEventAt }).from(runs).where(who ? within({ orgs: [who.orgId], repos: who.repos }, runs.orgId, runs.originRepo) : undefined).all()) {
        const k = `${r.s}:${r.r}`;
        m.set(k, `${r.q}|${r.t ?? ""}|${r.v ?? ""}|${r.e ?? ""}`);
      }
      return m;
    };
    // The asks this caller may list (GET /v1/open/asks): the owner's browser asks. A person's computer ask is found only by its code, so nobody else hears of one.
    const asks = (): string => (actor?.kind === "owner" ? waitingBrowsers.get(ctx.app)?.() ?? "" : "");
    // A downgrade can leave every visible run unchanged. A removed repository leaves no row to announce.
    // Tell the browser to discard its old view without sending any repository or person from it.
    const access = (a: ScopedActor) => JSON.stringify([a.scopes, a.repos, a.company]);
    let seen = snapshot(scoped), asked = asks(), rights = scoped ? access(scoped) : "";
    const tick = (): string[] | { frames: string[]; end: true } => {
      const scopes = scoped && tokenScopesNow(db, scoped.tokenId);
      if (browserEnded(db, actor) || (scoped && !scopes?.includes("runs:read"))) return { frames: ["event: end\ndata: {\"reason\":\"access ended\"}\n\n"], end: true };
      const who = scoped && scopes ? { ...resolved(scoped), scopes } : null;
      const now = snapshot(who);
      const out: string[] = [];
      if (who) {
        const next = access(who);
        if (rights !== next) out.push("event: access\ndata: {}\n\n");
        rights = next;
      }
      for (const [k, sig] of now) {
        if (seen.get(k) === sig) continue;
        const i = k.indexOf(":");
        out.push(`event: run\ndata: ${JSON.stringify({ source: k.slice(0, i), run: k.slice(i + 1) })}\n\n`);
      }
      seen = now;
      const waiting = asks();
      if (waiting !== asked) out.push("event: asks\ndata: {}\n\n");
      asked = waiting;
      return out;
    };
    // hello: what this server pushes, so a page polls only what it is not told
    return sse(c.req.raw.signal, `retry: 3000\n: connected\n\nevent: hello\ndata: ${JSON.stringify({ v: 2, pushes: ["run", "asks"] })}\n\n`, tick, scoped ? { org: scoped.orgId, token: scoped.tokenId } : undefined);
  });
}
