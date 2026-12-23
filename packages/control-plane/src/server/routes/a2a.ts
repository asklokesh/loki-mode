// The Hub's A2A door (specification 1.0.0, JSON-RPC binding; types in loki-ts/src/integrations/a2a.ts). New file: no route speaks to another platform's agent.
//   GET  /v1/a2a/card   the agent card
//   POST /v1/a2a        SendMessage, GetTask, CancelTask
//   GET  /v1/a2a/tasks  the tasks, for the Hub's page
// Behind the switch "a2a" and the Hub's own sign-in. The caller's text is data. Nothing starts before a plain yes on the same task from a person's token.
import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import { cardOf, RPC, type Message, type Task, type TaskState } from "../../../../../loki-ts/src/integrations/a2a.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { dbOf } from "../../db/migrate.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { briefTextOk, cancel, enqueueHubBrief, normRepo } from "./queue.ts";
import { switchOn } from "./switches.ts";

interface Row { id: string; org_id: string; context_id: string | null; caller: string; text: string; repo: string | null; state: string; quote: string | null; item_id: string | null; result: string | null; trace_id: string; at: string; updated_at: string }
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const YES = /^yes[.!]?$/i;
const ENDED: readonly TaskState[] = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"];
const NO_COST = "The expected cost could not be checked on this Hub.";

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
  const note = (kind: string, r: Row, result: string): void => { audit(db, { kind, target: r.id, result, detail: JSON.stringify({ goal: null, work: r.item_id, run: null, session: null, trace_id: r.trace_id }), org: r.org_id }); };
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
    const message: Message = { messageId: `${r.id}-${state}`, contextId: r.context_id ?? undefined, taskId: r.id, role: "ROLE_AGENT", parts: [{ text: say }] };
    const artifacts = line && ENDED.includes(state) ? [{ artifactId: `${r.id}-result`, name: "result", parts: [{ text: line }, ...(pr ? [{ url: pr }] : [])] }] : undefined;
    return { id: r.id, contextId: r.context_id ?? undefined, status: { state, message, timestamp: r.updated_at }, ...(artifacts ? { artifacts } : {}) };
  };

  /** The existing check's own words about cost; this file computes none. */
  const quoteOf = async (c: Context, brief: string, repo: string): Promise<string> => {
    try {
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-length");
      const res = await (ctx.act ?? ctx.app).request(new URL("/v1/start/check", c.req.url).toString(), { method: "POST", headers, body: JSON.stringify({ target: brief, repo }) }, c.env);
      const got = (await res.json()) as { ok?: boolean; output?: string };
      const lines = String(got.output ?? "").split("\n").filter((l) => /cost|cap|\$/i.test(l)).slice(0, 6).join("\n");
      return got.ok && lines ? lines.slice(0, 1000) : NO_COST;
    } catch { return NO_COST; }
  };

  app.get("/v1/a2a/card", (c) => {
    const no = off(c); if (no) return no;
    return c.json(cardOf(ctx.publicUrl ?? new URL(c.req.url).origin, ctx.versions?.().version ?? "unknown"));
  });

  app.get("/v1/a2a/tasks", (c) => {
    const no = off(c); if (no) return no;
    const rows = (sqlite.query("select * from a2a_tasks order by at desc").all() as Row[]).filter(visible);
    const tasks = rows.map((r) => ({ id: r.id, caller: r.caller, text: r.text, state: taskOf(r).status.state as string, work: r.item_id, at: r.at }));
    return c.json({ card_address: `${(ctx.publicUrl ?? new URL(c.req.url).origin).replace(/\/+$/, "")}/v1/a2a/card`, tasks, say: tasks.length ? `${tasks.length} task(s) from other agents.` : "No other agent has sent a task.", can: { cancel: mayStop() } });
  });

  app.post("/v1/a2a", async (c) => {
    const no = off(c); if (no) return no;
    let q: { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> };
    try { q = (await c.req.json()) as typeof q; } catch { return c.json({ jsonrpc: "2.0", id: null, error: { code: RPC.parse, message: "the body is not JSON" } }); }
    const id = q?.id ?? null;
    const fail = (code: number, message: string) => c.json({ jsonrpc: "2.0", id, error: { code, message } });
    const done = (result: unknown) => c.json({ jsonrpc: "2.0", id, result });
    const personOnly = () => c.json({ error: "only a person can start or cancel a task", code: "person_only" }, 403);
    if (!q || q.jsonrpc !== "2.0" || typeof q.method !== "string") return fail(RPC.request, "not a JSON-RPC 2.0 request");
    const p = q.params ?? {};

    if (q.method === "GetTask") { const r = rowOf(p["id"]); return r ? done(taskOf(r)) : fail(RPC.notFound, "no such task"); }

    if (q.method === "CancelTask") {
      if (agent()) return personOnly();
      const r = rowOf(p["id"]);
      if (!r) return fail(RPC.notFound, "no such task");
      const t = taskOf(r);
      if (t.status.state === "TASK_STATE_CANCELED") return done(t);
      if (ENDED.includes(t.status.state)) return fail(RPC.notCancelable, "the task has ended");
      if (r.item_id) {
        // the queue answers two equal starts with one item: work somebody else started is not stopped from here
        const from = sqlite.query("select json_extract(request, '$.via') as via from queue_items where id = ?").get(r.item_id) as { via: string | null } | null;
        if (from && from.via !== `a2a:${r.id}`) return fail(RPC.notCancelable, "the same work was already started by somebody else; stop it on its own page");
        const got = cancel(sqlite, r.item_id);
        if (got.status !== 200) return fail(RPC.notCancelable, String(got.body["error"] ?? "the work could not be stopped"));
      }
      set(r.id, "TASK_STATE_CANCELED");
      note("a2a.cancel", r, "cancelled");
      return done(taskOf(rowOf(r.id)!));
    }

    if (q.method !== "SendMessage") return fail(RPC.method, "this agent answers SendMessage, GetTask and CancelTask");
    const m = p["message"] as Partial<Message> | undefined;
    if (!m || typeof m.messageId !== "string" || m.role !== "ROLE_USER" || !Array.isArray(m.parts)) return fail(RPC.params, "message needs messageId, role ROLE_USER and parts");
    const text = m.parts.map((x) => (typeof x?.text === "string" ? x.text : "")).join("\n").trim();

    if (m.taskId !== undefined) {
      const r = rowOf(m.taskId);
      if (!r) return fail(RPC.notFound, "no such task");
      if (r.state !== "TASK_STATE_INPUT_REQUIRED" || !YES.test(text)) return done({ task: taskOf(r) });
      if (agent()) return personOnly();
      if (r.caller !== actorLabel()) return fail(RPC.unsupported, "only the caller of this task can say yes to it");
      if (!ctx.queue) return fail(RPC.unsupported, "the queue of this Hub is off, so work cannot start from here");
      // one yes wins: a repeat finds the task no longer waiting
      if (sqlite.query("update a2a_tasks set state = 'TASK_STATE_SUBMITTED' where id = ? and state = 'TASK_STATE_INPUT_REQUIRED'").run(r.id).changes === 0) return done({ task: taskOf(rowOf(r.id)!) });
      const got = enqueueHubBrief(sqlite, { brief: maskForModel(r.text), repo: r.repo!, via: `a2a:${r.id}` });
      const item = (got.body["item"] as { id?: string } | undefined)?.id;
      if (!item) {
        set(r.id, "TASK_STATE_INPUT_REQUIRED");
        note("a2a.start", r, "refused");
        return fail(RPC.unsupported, String(got.body["error"] ?? "the work was not queued"));
      }
      sqlite.query("update a2a_tasks set item_id = ?, updated_at = ? where id = ?").run(item, new Date().toISOString(), r.id);
      note("a2a.start", { ...r, item_id: item }, "queued");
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
    const quote = `${await quoteOf(c, maskForModel(text), repo)}\nAnswer yes on this task to start it.`;
    const now = new Date().toISOString(), context = typeof m.contextId === "string" ? m.contextId.slice(0, 200) : `ctx-${randomBytes(8).toString("hex")}`;
    sqlite.query("insert into a2a_tasks (id, org_id, context_id, caller, text, repo, state, quote, trace_id, at, updated_at) values (?, ?, ?, ?, ?, ?, 'TASK_STATE_INPUT_REQUIRED', ?, ?, ?, ?) on conflict (id) do nothing")
      .run(taskId, org, context, caller, text, repo, quote, traceOfAct(undefined, taskId), now, now);
    const r = rowOf(taskId);
    if (!r) return fail(RPC.internal, "the task was not stored");
    note("a2a.task", r, "waiting");
    return done({ task: taskOf(r) });
  });
}
