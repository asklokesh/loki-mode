// The Hub's A2A door (specification 1.0.0, JSON-RPC binding; types in loki-ts/src/integrations/a2a.ts). New file: no route speaks to another platform's agent.
//   GET  /.well-known/agent-card.json  the agent card, no sign-in (also GET /v1/a2a/card)
//   POST /v1/a2a        SendMessage, SendStreamingMessage, GetTask, CancelTask, SubscribeToTask, Create/Get/List/DeleteTaskPushNotificationConfig
//   GET  /v1/a2a/tasks  the tasks, for the Hub's page
//   GET, PUT /v1/a2a/callers, DELETE /v1/a2a/callers/:caller  the services that may start work, each inside a spending limit
// Behind the switch "a2a" and, except the card, the Hub's own sign-in. The caller's text is data. Nothing starts before a plain yes on the same task from
// a person's token, or from a service an administrator named, inside its limit.
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import type { Context } from "hono";
import { CARD_PATH, cardOf, RPC, safePushAddress, type Message, type StreamResponse, type Task, type TaskState } from "../../../../../loki-ts/src/integrations/a2a.ts";
import { MEASURES } from "../../../../../loki-ts/src/measures/defs.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { stopRunNow } from "../../../../../loki-ts/src/util/run_control.ts";
import { dbOf } from "../../db/migrate.ts";
import { readSecret } from "../../db/people.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import { runFolderOf } from "../repos.ts";
import { factsOf } from "../montrics_facts.ts";
import { mayAct } from "./decisions.ts";
import { expectedFor } from "./expected.ts";
import type { RouteCtx } from "./index.ts";
import { briefTextOk, cancel, normRepo, stopOf, type QueueResult } from "./queue.ts";
import { canStart, startBrief } from "./start.ts";
import { switchOn } from "./switches.ts";
import { keyRef } from "./tools.ts";

interface Row { id: string; org_id: string; context_id: string | null; caller: string; text: string; repo: string | null; state: string; quote: string | null; item_id: string | null; result: string | null; trace_id: string; at: string; updated_at: string }
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const YES = /^yes[.!]?$/i;
const ENDED: readonly TaskState[] = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"];
const SERVES = { streaming: true, pushNotifications: true };
const ALL_TIME = { from: "1970-01-01T00:00:00.000Z", to: "9999-12-31T23:59:59.999Z" };
const NO_START_HERE = "This Hub starts no work on its own computer, so nothing was started.";
const NOT_BEGUN = "This work runs on the computer of the Hub and has not begun yet. Ask again in a moment.";
const PUSH_METHOD = /^(Create|Get|List|Delete)TaskPushNotificationConfigs?$/;

interface Caller { caller: string; limit_usd: string; removed_at: string | null }
interface Push { id: string; org_id: string; task_id: string; url: string; token_ref: string | null }
const usd = (n: number): string => `$${n.toFixed(2)}`;
/** The one secret a caller's push may carry: an administrator stores it on the Hub under this name. A caller can name no other secret. */
const pushSecretName = (org: string, caller: string): string => `A2A_PUSH_${createHash("sha256").update(`${org}|${caller}`).digest("hex").slice(0, 12).toUpperCase()}_TOKEN`;

/** One POST to the address safePushAddress resolved; the TLS name and the Host header stay the registered host. No redirect is followed. */
async function post(url: string, auth: string | null, body: StreamResponse): Promise<string> {
  const safe = await safePushAddress(url);
  if (!safe.ok) return `refused: ${safe.why}`;
  const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, ""), data = JSON.stringify(body);
  return new Promise((done) => {
    const req = request({ host: safe.ip, port: u.port || 443, path: `${u.pathname}${u.search}`, method: "POST", ...(isIP(host) ? {} : { servername: host }),
      headers: { host: u.host, "content-type": "application/a2a+json", "content-length": String(Buffer.byteLength(data)), ...(auth ? { authorization: auth } : {}) } },
      (res) => { res.resume(); done(`HTTP ${res.statusCode}`); });
    req.on("error", (e) => done(`failed: ${e.message.slice(0, 200)}`));
    req.end(data);
  });
}

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite;
  if (!sqlite) return;
  const db = dbOf(sqlite), app = ctx.app;
  const mine = (): { org: string | null; repos: string[] | null } => { const a = currentActor(); return a && a.kind !== "owner" ? { org: a.orgId, repos: a.repos } : { org: null, repos: null }; };
  const mayStop = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("work:start")); };
  const agent = (): boolean => currentActor()?.kind === "service";
  const off = (c: Context): Response | null => (switchOn(sqlite, mine().org, "a2a") ? null : c.json({ error: "A2A is off. An administrator turns it on.", code: "off" }, 404));
  const visible = (r: Row): boolean => { const m = mine(); return (m.org === null || r.org_id === m.org) && (m.repos === null || (r.repo !== null && m.repos.includes(r.repo))); };
  const rowOf = (id: unknown): Row | null => { const r = typeof id === "string" ? (sqlite.query("select * from a2a_tasks where id = ?").get(id) as Row | null) : null; return r && visible(r) ? r : null; };
  const note = (kind: string, r: Row, result: string, more: Record<string, string> = {}): void => { audit(db, { kind, target: r.id, result, detail: JSON.stringify({ goal: null, work: r.item_id, run: null, session: null, trace_id: r.trace_id, ...more }), org: r.org_id }); };
  const set = (id: string, state: string, result: string | null = null): void => { sqlite.query("update a2a_tasks set state = ?, result = coalesce(?, result), updated_at = ? where id = ?").run(state, result, new Date().toISOString(), id); };

  /** The task as the protocol says it: a started one follows its queue item. */
  const taskOf = (r: Row): Task => {
    let state = r.state as TaskState, say = r.quote ?? "", line = r.result, pr: string | null = null;
    const item = r.item_id ? (sqlite.query("select state, result, last_error from queue_items where id = ?").get(r.item_id) as { state: string; result: string | null; last_error: string | null } | null) : null;
    if (item) {
      state = item.state === "queued" ? "TASK_STATE_SUBMITTED" : item.state === "leased" ? "TASK_STATE_WORKING" : item.state === "done" ? "TASK_STATE_COMPLETED" : item.state === "failed" ? "TASK_STATE_FAILED" : "TASK_STATE_CANCELED";
      let got: { verdict?: unknown; pr?: unknown } = {};
      try { got = item.result ? (JSON.parse(item.result) as typeof got) : {}; } catch { /* an unreadable result has no line */ }
      if (item.state === "done" || item.state === "failed") line = typeof got.verdict === "string" ? got.verdict : item.last_error ?? "the work ended without a result line";
      pr = typeof got.pr === "string" && got.pr.startsWith("https://") ? got.pr : null;
      say = line ?? (state === "TASK_STATE_SUBMITTED" ? "Waiting for a runner." : state === "TASK_STATE_WORKING" ? "Loki is working on it." : "Cancelled.");
      if (state !== r.state) set(r.id, state, line);
    } else if (state === "TASK_STATE_CANCELED") say = "Cancelled.";
    // the queue forgets finished work after a while: what was kept is said, never the quote that asks for a yes
    else if (r.item_id) say = (ENDED.includes(state) ? line : null) ?? "The queue no longer keeps this work, so its outcome is not known.";
    else if (state === "TASK_STATE_SUBMITTED" && !r.item_id) say = "The start of this work was cut off. Cancel this task and send it again.";
    else if (state === "TASK_STATE_INPUT_REQUIRED" && line) say = `${line}\n${say}`; // why the last yes started nothing
    const message: Message = { messageId: `${r.id}-${state}`, contextId: r.context_id ?? undefined, taskId: r.id, role: "ROLE_AGENT", parts: [{ text: say }] };
    const artifacts = line && ENDED.includes(state) ? [{ artifactId: `${r.id}-result`, name: "result", parts: [{ text: line }, ...(pr ? [{ url: pr }] : [])] }] : undefined;
    return { id: r.id, contextId: r.context_id ?? undefined, status: { state, message, timestamp: r.updated_at }, ...(artifacts ? { artifacts } : {}) };
  };

  /** The expected cost and time of this ask (routes/expected.ts). */
  const quoteOf = (brief: string, repo: string): string => expectedFor(db, (mine().org ?? tenantOf(db, repo)) || null, repo, brief).text;

  const baseOf = (c: Context): string => (ctx.publicUrl ?? new URL(c.req.url).origin).replace(/\/+$/, "");
  const card = (c: Context): Response => off(c) ?? c.json(cardOf(baseOf(c), ctx.versions?.().version ?? "unknown", SERVES));
  app.get(CARD_PATH, card);
  app.get("/v1/a2a/card", card);

  const liveCaller = (org: string): Caller | null => sqlite.query("select caller, limit_usd, removed_at from a2a_callers where org_id = ? and caller = ? and removed_at is null").get(org, actorLabel()) as Caller | null;

  /** What a caller's started work has spent, by the spent measure, and what is held for the work whose cost is not reported yet: open work, and work that
   *  ran and ended with no cost on record. The task keeps the trace of its work, so work the queue has forgotten still counts. */
  const spentBy = (org: string, caller: string): { spent: number; held: number } => {
    const work = sqlite.query("select t.trace_id trace, q.state state, q.leased_at leased, t.text text, t.repo repo from a2a_tasks t left join queue_items q on q.id = t.item_id where t.org_id = ? and t.caller = ? and t.item_id is not null").all(org, caller) as { trace: string; state: string | null; leased: string | null; text: string; repo: string | null }[];
    const ids = new Set(work.map((w) => w.trace)), facts = factsOf(db, undefined);
    const pieces = facts.pieces.map((x) => ({ ...x, tries: x.tries.filter((t) => !!t.trace_id && ids.has(t.trace_id)) })).filter((x) => x.tries.length > 0);
    const by = new Map<string, number>();
    let spent = 0;
    for (const row of MEASURES.spent.rows({ ...facts, pieces }, {}, ALL_TIME)) {
      spent += row.usd ?? 0;
      if (row.trace_id && row.usd !== null) by.set(row.trace_id, (by.get(row.trace_id) ?? 0) + row.usd);
    }
    let held = 0;
    for (const w of work) {
      const open = w.state === "queued" || w.state === "leased";
      if (open || (w.leased !== null && !by.has(w.trace))) held += Math.max(0, (expectedFor(db, org || null, w.repo, w.text).usd?.[1] ?? 0) - (by.get(w.trace) ?? 0));
    }
    return { spent, held };
  };

  /** What a service's new work may cost, for its run to stop at, or the sentence that refuses its yes. No cost range is a refusal: a limit cannot be kept without one. */
  const room = (r: Row, limit: string): { budget: string } | { no: string } => {
    const e = expectedFor(db, r.org_id || null, r.repo, r.text);
    if (!e.usd) return { no: `This start is refused because no expected cost range can be worked out, so the limit of $${limit} cannot be kept: ${e.text}` };
    const got = spentBy(r.org_id, r.caller);
    const left = Math.floor((Number(limit) - got.spent - got.held) * 100) / 100;
    if (left > 0 && e.usd[1] <= left) return { budget: Math.min(left, 999_999).toFixed(2) };
    return { no: `This start is refused: ${r.caller} has spent ${usd(got.spent)}${got.held ? ` with ${usd(got.held)} held for work whose cost is not reported yet` : ""}, this work is expected to cost up to ${usd(e.usd[1])}, and its limit is $${limit}.` };
  };

  const orgOf = (c: Context): string | null => {
    const view = viewOf(currentActor(), c.req.query("org") || undefined);
    return view === null ? null : view?.orgs[0] ?? tenantOf(db, null) ?? "";
  };
  const maySet = (): boolean => { const a = currentActor(); return !a || (a.kind !== "service" && mayAct(a, "publish").ok); };
  const callersOf = (org: string) => (sqlite.query("select caller, limit_usd, removed_at from a2a_callers where org_id = ? order by caller").all(org) as Caller[])
    .map((x) => ({ caller: x.caller, limit_usd: x.limit_usd, spent_usd: spentBy(org, x.caller).spent.toFixed(2), removed: x.removed_at !== null }));
  /** Off, not a person who administers, or no such organisation; else the organisation. */
  const admin = (c: Context): { org: string } | { no: Response } => {
    const no = off(c); if (no) return { no };
    if (!maySet()) return { no: c.json({ error: "An admin of the organisation names who may start work, and it is a person, not a token.", code: "person_only" }, 403) };
    const org = orgOf(c);
    return org === null ? { no: c.json({ error: "no such organisation in your company", code: "org_not_found" }, 404) } : { org };
  };
  const callerAct = (kind: string, org: string, caller: string, limit: string | null): void => { audit(db, { kind, target: caller, result: "ok", detail: JSON.stringify({ goal: null, work: null, run: null, session: null, trace_id: traceOfAct(undefined, `${kind}|${org}|${caller}|${Date.now()}`), limit_usd: limit }), org: org || undefined }); };

  app.get("/v1/a2a/callers", (c) => {
    const a = admin(c); if ("no" in a) return a.no;
    const callers = callersOf(a.org), live = callers.filter((x) => !x.removed).length;
    return c.json({ callers, say: live ? `${live} ${live === 1 ? "service" : "services"} may start work, each inside its limit.` : "No service may start work. A person says yes to each task.", can: { change: true } });
  });

  app.put("/v1/a2a/callers", async (c) => {
    const a = admin(c); if ("no" in a) return a.no;
    const b = (await c.req.json().catch(() => null)) as { caller?: unknown; limit_usd?: unknown } | null;
    const caller = typeof b?.caller === "string" ? b.caller.trim() : "", limit = typeof b?.limit_usd === "number" ? String(b.limit_usd) : typeof b?.limit_usd === "string" ? b.limit_usd.trim() : "";
    if (!caller || !/^\d+(\.\d+)?$/.test(limit)) return c.json({ error: "give the service's name as caller and its limit in dollars as limit_usd", code: "bad_body" }, 400);
    sqlite.query("insert into a2a_callers (org_id, caller, limit_usd, by, at, removed_at) values (?, ?, ?, ?, ?, null) on conflict (org_id, caller) do update set limit_usd = excluded.limit_usd, by = excluded.by, at = excluded.at, removed_at = null")
      .run(a.org, caller, limit, actorLabel(), new Date().toISOString());
    callerAct("a2a.caller.set", a.org, caller, limit);
    return c.json({ callers: callersOf(a.org), say: `${caller} may start work up to $${limit} in all.`, can: { change: true } });
  });

  app.delete("/v1/a2a/callers/:caller", (c) => {
    const a = admin(c); if ("no" in a) return a.no;
    const caller = c.req.param("caller");
    if (sqlite.query("update a2a_callers set removed_at = ?, by = ? where org_id = ? and caller = ? and removed_at is null").run(new Date().toISOString(), actorLabel(), a.org, caller).changes === 0) return c.json({ error: "no such caller", code: "no_caller" }, 404);
    callerAct("a2a.caller.remove", a.org, caller, null);
    return c.json({ callers: callersOf(a.org), say: `${caller} may no longer start work.`, can: { change: true } });
  });

  /** The task's state as an event stream, read from the same row and work state the poll reads. It closes when the task has ended or the caller goes away. */
  const stream = (c: Context, taskId: string, rpcId: string | number | null): Response => {
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined, beat: ReturnType<typeof setInterval> | undefined, last: TaskState | null = null, closed = false;
    const stop = (): void => { closed = true; clearInterval(timer); clearInterval(beat); };
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        const send = (result: StreamResponse): void => ctl.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpcId, result })}\n\n`));
        const end = (): void => { if (closed) return; stop(); try { ctl.close(); } catch { /* the caller went away */ } };
        const tick = (): void => {
          if (closed) return;
          try {
            const r = sqlite.query("select * from a2a_tasks where id = ?").get(taskId) as Row | null;
            if (!r || !switchOn(sqlite, r.org_id || null, "a2a")) return end();
            const t = taskOf(r), contextId = t.contextId ?? t.id;
            if (last === null) send({ task: t });
            else if (t.status.state !== last) {
              for (const artifact of t.artifacts ?? []) send({ artifactUpdate: { taskId: t.id, contextId, artifact } });
              send({ statusUpdate: { taskId: t.id, contextId, status: t.status } });
            }
            last = t.status.state;
            if (ENDED.includes(last)) end();
          } catch { end(); }
        };
        c.req.raw.signal?.addEventListener("abort", end);
        tick();
        if (closed) return;
        timer = setInterval(tick, 1000);
        // a quiet stream is cut by the server's idle timeout, and the caller would never hear how the task ended
        beat = setInterval(() => { if (!closed) try { ctl.enqueue(enc.encode(": heartbeat\n\n")); } catch { end(); } }, Number(process.env.LOKI_CONTROL_STREAM_HEARTBEAT_MS) || 15000);
      },
      cancel: stop,
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } });
  };

  /** One POST for each state a registered task moves to. last_sent holds the state already sent, so two passes never send it twice. */
  const pushChanges = (): void => {
    for (const x of sqlite.query("select id, org_id, task_id, url, token_ref from a2a_pushes where last_sent is null or last_sent not in (select value from json_each(?))").all(JSON.stringify(ENDED)) as Push[]) {
      if (!switchOn(sqlite, x.org_id || null, "a2a")) continue;
      const r = sqlite.query("select * from a2a_tasks where id = ?").get(x.task_id) as Row | null;
      if (!r) continue;
      const t = taskOf(r);
      if (sqlite.query("update a2a_pushes set last_sent = ? where id = ? and last_sent is not ?").run(t.status.state, x.id, t.status.state).changes === 0) continue;
      let secret: string | undefined, missing = "";
      try { secret = readSecret(x.token_ref); } catch (e) { missing = `failed: ${e instanceof Error ? e.message : String(e)}`; }
      void (missing ? Promise.resolve(missing) : post(x.url, secret ? `Bearer ${secret}` : null, { task: t })).then((got) => {
        sqlite.query("update a2a_pushes set last_result = ? where id = ?").run(got, x.id);
        note("a2a.push", r, got);
      }).catch(() => { /* the Hub closed while the address was answering */ });
    }
  };
  // one sender for one store: the second app of a process shares it
  if (!ctx.far) {
    const timer = setInterval(() => { try { pushChanges(); } catch { /* the store is closed or not migrated yet */ } }, 1000);
    timer.unref();
    ctx.onClose?.(() => clearInterval(timer));
  }

  /** The push configuration as the protocol says it; the credential is given back as the secret's name, never its value. */
  const configOf = (x: Push) => ({ id: x.id, taskId: x.task_id, url: x.url, ...(x.token_ref ? { authentication: { scheme: "Bearer", credentials: x.token_ref.replace(/^env:/, "") } } : {}) });

  /** Stores one push configuration for a task of this caller, or says why not. */
  const addPush = async (r: Row, config: Record<string, unknown>): Promise<{ config: ReturnType<typeof configOf> } | { no: string }> => {
    const url = config["url"], auth = config["authentication"] as { scheme?: unknown; credentials?: unknown } | undefined;
    if (typeof url !== "string") return { no: "the push configuration needs url" };
    if (config["token"]) return { no: "a token value is not stored here; name a secret in authentication.credentials" };
    let ref: string | null = null;
    if (auth !== undefined) {
      const name = pushSecretName(r.org_id, r.caller);
      if (String(auth?.scheme).toLowerCase() !== "bearer" || auth?.credentials !== name) return { no: `authentication is scheme Bearer with credentials ${name}, the name of the secret an administrator stores on this Hub for you` };
      const got = keyRef(name);
      if ("no" in got) return { no: got.no };
      ref = got.ref;
    }
    const safe = await safePushAddress(url);
    if (!safe.ok) return { no: safe.why };
    const given = typeof config["id"] === "string" ? config["id"].slice(0, 100) : "";
    const key = !given ? `a2ap-${randomBytes(8).toString("hex")}` : given.startsWith(`${r.id}-`) ? given : `${r.id}-${given}`;
    sqlite.query("insert into a2a_pushes (id, org_id, task_id, url, token_ref, by, at, last_sent) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict (id) do update set url = excluded.url, token_ref = excluded.token_ref, by = excluded.by, at = excluded.at")
      .run(key, r.org_id, r.id, url, ref, actorLabel(), new Date().toISOString(), taskOf(r).status.state);
    note("a2a.push.set", r, "registered");
    return { config: configOf({ id: key, org_id: r.org_id, task_id: r.id, url, token_ref: ref }) };
  };

  app.get("/v1/a2a/tasks", (c) => {
    const no = off(c); if (no) return no;
    const rows = (sqlite.query("select * from a2a_tasks order by at desc").all() as Row[]).filter(visible);
    const tasks = rows.map((r) => ({ id: r.id, caller: r.caller, text: r.text, state: taskOf(r).status.state as string, work: r.item_id, at: r.at }));
    const org = orgOf(c), change = maySet() && org !== null;
    // no test against another platform exists, so the address carries no real mark
    return c.json({ card_address: `${baseOf(c)}${CARD_PATH}`, card_mark: "not connected yet", tasks, callers: change ? callersOf(org) : [], say: tasks.length ? `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} from other agents.` : "No other agent has sent a task.", can: { cancel: mayStop(), change } });
  });

  app.post("/v1/a2a", async (c) => {
    const no = off(c); if (no) return no;
    let q: { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> };
    try { q = (await c.req.json()) as typeof q; } catch { return c.json({ jsonrpc: "2.0", id: null, error: { code: RPC.parse, message: "the body is not JSON" } }); }
    const id = q?.id ?? null;
    const fail = (code: number, message: string) => c.json({ jsonrpc: "2.0", id, error: { code, message } });
    const done = (result: unknown) => {
      const task = (result as { task?: Task }).task;
      return q.method === "SendStreamingMessage" && task ? stream(c, task.id, id) : c.json({ jsonrpc: "2.0", id, result });
    };
    const personOnly = () => c.json({ error: "only a person can start or cancel a task", code: "person_only" }, 403);
    if (!q || q.jsonrpc !== "2.0" || typeof q.method !== "string") return fail(RPC.request, "not a JSON-RPC 2.0 request");
    const p = q.params ?? {};

    if (q.method === "GetTask") { const r = rowOf(p["id"]); return r ? done(taskOf(r)) : fail(RPC.notFound, "no such task"); }

    if (q.method === "SubscribeToTask") {
      const r = rowOf(p["id"]);
      if (!r) return fail(RPC.notFound, "no such task");
      if (ENDED.includes(taskOf(r).status.state)) return fail(RPC.unsupported, "the task has ended");
      return stream(c, r.id, id);
    }

    if (PUSH_METHOD.test(q.method)) {
      const r = rowOf(p["taskId"]);
      if (!r || r.caller !== actorLabel()) return fail(RPC.notFound, "no such task of yours");
      if (q.method === "CreateTaskPushNotificationConfig") {
        const got = await addPush(r, p);
        return "no" in got ? fail(RPC.params, got.no) : done(got.config);
      }
      const all = sqlite.query("select id, org_id, task_id, url, token_ref from a2a_pushes where task_id = ? order by at").all(r.id) as Push[];
      if (q.method === "ListTaskPushNotificationConfigs") return done({ configs: all.map(configOf) });
      const one = all.find((x) => x.id === p["id"]);
      if (!one) return fail(RPC.notFound, "no such push configuration");
      if (q.method === "GetTaskPushNotificationConfig") return done(configOf(one));
      if (q.method !== "DeleteTaskPushNotificationConfig") return fail(RPC.method, "no such method");
      sqlite.query("delete from a2a_pushes where id = ?").run(one.id);
      note("a2a.push.delete", r, "deleted");
      return done({});
    }

    if (q.method === "CancelTask") {
      const r = rowOf(p["id"]);
      if (agent() && (!r || r.caller !== actorLabel() || !liveCaller(r.org_id))) return personOnly();
      if (!r) return fail(RPC.notFound, "no such task");
      const t = taskOf(r);
      if (t.status.state === "TASK_STATE_CANCELED") return done(t);
      if (ENDED.includes(t.status.state)) return fail(RPC.notCancelable, "the task has ended");
      if (r.item_id) {
        // the queue answers two equal starts with one item: work somebody else started is not stopped from here
        const from = sqlite.query("select json_extract(request, '$.via') as via from queue_items where id = ?").get(r.item_id) as { via: string | null } | null;
        if (from && from.via !== `a2a:${r.id}`) return fail(RPC.notCancelable, "the same work was already started by somebody else; stop it on its own page");
        // work started on the computer of this Hub has no runner to hear the cancel, so its run is stopped here first
        if (sqlite.query("select 1 x from queue_items where id = ? and state = 'leased' and lease_owner = 'this-computer'").get(r.item_id)) {
          const run = sqlite.query("select source_id s, run_id r from runs where started_by = ? order by started_at desc limit 1").get(`queue:${r.item_id}`) as { s: string; r: string } | null;
          const folder = run ? runFolderOf(db, run.s, run.r) : null;
          if (!run || !folder) return fail(RPC.notCancelable, NOT_BEGUN);
          const stopped = stopRunNow(join(folder, ".loki", "runs", run.r), run.r, stopOf(null));
          if (!stopped.ok) return fail(RPC.notCancelable, stopped.reason);
        }
        const got = cancel(sqlite, r.item_id);
        if (got.status !== 200) return fail(RPC.notCancelable, String(got.body["error"] ?? "the work could not be stopped"));
      }
      set(r.id, "TASK_STATE_CANCELED");
      note("a2a.cancel", r, "cancelled");
      return done(taskOf(rowOf(r.id)!));
    }

    if (q.method !== "SendMessage" && q.method !== "SendStreamingMessage") return fail(RPC.method, "this agent does not answer that method");
    const m = p["message"] as Partial<Message> | undefined;
    if (!m || typeof m.messageId !== "string" || m.role !== "ROLE_USER" || !Array.isArray(m.parts)) return fail(RPC.params, "message needs messageId, role ROLE_USER and parts");
    const text = m.parts.map((x) => (typeof x?.text === "string" ? x.text : "")).join("\n").trim();

    if (m.taskId !== undefined) {
      const r = rowOf(m.taskId);
      if (!r) return fail(RPC.notFound, "no such task");
      if (r.state !== "TASK_STATE_INPUT_REQUIRED" || !YES.test(text)) return done({ task: taskOf(r) });
      const named = agent() ? liveCaller(r.org_id) : null;
      if (agent() && !named) return personOnly();
      if (r.caller !== actorLabel()) return fail(RPC.unsupported, "only the caller of this task can say yes to it");
      if (!canStart(sqlite, !!ctx.queue)) return fail(RPC.unsupported, NO_START_HERE);
      const limit: Record<string, string> = named ? { caller: named.caller, limit_usd: named.limit_usd } : {};
      if (named) factsOf(db, undefined); // read before the write lock is taken
      let budget: string | undefined, begun: Promise<string | null> | undefined;
      // one yes wins, on this Hub or a second one: the limit and the claim are one write
      const claim = (): string | null => {
        const fits = named ? room(r, named.limit_usd) : null;
        if (fits && "no" in fits) return fits.no;
        budget = fits?.budget;
        return sqlite.query("update a2a_tasks set state = 'TASK_STATE_SUBMITTED', result = null where id = ? and state = 'TASK_STATE_INPUT_REQUIRED'").run(r.id).changes === 0 ? "" : null;
      };
      const start = (): string | null => {
        const got: QueueResult & { begun?: Promise<string | null> } = startBrief(sqlite, !!ctx.queue, { brief: maskForModel(r.text), repo: r.repo!, via: `a2a:${r.id}`, ...(budget !== undefined ? { opts: { budget } } : {}) });
        begun = got.begun;
        const item = (got.body["item"] as { id?: string } | undefined)?.id;
        if (!item) {
          set(r.id, "TASK_STATE_INPUT_REQUIRED");
          return String(got.body["error"] ?? "the work was not queued");
        }
        sqlite.query("update a2a_tasks set item_id = ?, trace_id = coalesce((select trace_id from queue_items where id = ?), trace_id), updated_at = ? where id = ?").run(item, item, new Date().toISOString(), r.id);
        note("a2a.start", rowOf(r.id)!, ctx.queue ? "queued" : "started", limit);
        return null;
      };
      // Queue on: the claim, the item and its trace are one write. Queue off: startBrief starts the run before it returns, so it runs after the claim is
      // written; a stop between the two leaves a submitted task with no item, which starts nothing again and can be cancelled.
      let refused = sqlite.transaction((): string | null => claim() ?? (ctx.queue ? start() : null)).immediate();
      if (refused === null && !ctx.queue) refused = start();
      if (refused === "") return done({ task: taskOf(rowOf(r.id)!) }); // another yes claimed it first
      if (refused === null && begun) {
        const why = await begun;
        if (why !== null) {
          // the item of a start that never began is gone, so the task waits for a yes again and says why
          sqlite.query("update a2a_tasks set state = 'TASK_STATE_INPUT_REQUIRED', item_id = null, result = ?, updated_at = ? where id = ? and state <> 'TASK_STATE_CANCELED'").run(why, new Date().toISOString(), r.id);
          refused = why;
        }
      }
      if (refused !== null) {
        note("a2a.start", r, "refused", limit);
        return fail(RPC.unsupported, refused);
      }
      return done({ task: taskOf(rowOf(r.id)!) });
    }

    const named = (m.metadata?.["repo"] ?? (p["metadata"] as Record<string, unknown> | undefined)?.["repo"]) as unknown;
    if (typeof named !== "string" || !REPO.test(named)) return fail(RPC.params, "metadata.repo must be the repository as owner/name");
    if (!briefTextOk(text)) return fail(RPC.params, "the task is 1 to 8000 characters of text and does not start with a dash");
    const repo = normRepo(named), who = mine(), tenant = tenantOf(db, repo);
    if ((who.org !== null && tenant !== who.org) || (who.repos !== null && !who.repos.includes(repo))) return fail(RPC.params, "this sign-in may not start work in that repository");
    const org = tenant ?? who.org ?? "", caller = actorLabel();
    const taskId = `a2a-${createHash("sha256").update(`${org}|${caller}|${m.messageId}`).digest("hex").slice(0, 24)}`;
    const had = rowOf(taskId);
    if (had) return done({ task: taskOf(had) });
    const quote = `${quoteOf(maskForModel(text), repo)}\nAnswer yes on this task to start it.`;
    const now = new Date().toISOString(), context = typeof m.contextId === "string" ? m.contextId.slice(0, 200) : `ctx-${randomBytes(8).toString("hex")}`;
    sqlite.query("insert into a2a_tasks (id, org_id, context_id, caller, text, repo, state, quote, trace_id, at, updated_at) values (?, ?, ?, ?, ?, ?, 'TASK_STATE_INPUT_REQUIRED', ?, ?, ?, ?) on conflict (id) do nothing")
      .run(taskId, org, context, caller, text, repo, quote, traceOfAct(undefined, taskId), now, now);
    const r = rowOf(taskId);
    if (!r) return fail(RPC.internal, "the task was not stored");
    note("a2a.task", r, "waiting");
    const push = (p["configuration"] as { taskPushNotificationConfig?: Record<string, unknown> } | undefined)?.taskPushNotificationConfig;
    if (push) {
      const got = await addPush(r, push);
      if ("no" in got) return fail(RPC.params, `the task ${r.id} waits for a yes, but its push address was refused: ${got.no}`);
    }
    return done({ task: taskOf(r) });
  });
}
