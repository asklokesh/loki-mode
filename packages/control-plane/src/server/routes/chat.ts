// The door in team chat: ask and start in one public thread, every line with its author, shown on the work's page. New file: no route owned chat.
// All of it sits behind the switch "chat" and serves the Hub's owner organisation. A request on /v1/chat/in/:adapter names its caller by the adapter's own
// signature before its body is read as data. Chat text is data: stored clipped, shown as text, never run as a command.
//
//   POST /v1/chat/in/:adapter         one mention: a question goes to Ask, a start waits for the same person's yes
//   GET  /v1/chat/thread?work=        the lines of the threads that led to this work
//   GET, PUT, DELETE /v1/chat/people  which chat user is which person here
//   POST /v1/chat/test                the conformance check of the configured adapter
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { ChatAdapter, ChatMention } from "../../../../../loki-ts/src/integrations/chat.ts";
import { conformance } from "../../../../../loki-ts/src/integrations/chat.ts";
import { slackChat } from "../../../../../loki-ts/src/integrations/chat_slack.ts";
import { standInChat } from "../../../../../loki-ts/src/integrations/chat_stand_in.ts";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { activeCount, addTurn, createThread, getMessage } from "../../ask/store.ts";
import { runAskJob } from "../../ask/worker.ts";
import { policyFor } from "../../db/endpoints.ts";
import { isRole, ownerOrg, ROLE_SCOPES, standingNow, tenantOf, type ScopedActor } from "../../db/tenancy.ts";
import { actorLabel, actorStore } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { background } from "../error_words.ts";
import { resolveRepo } from "../repos.ts";
import { planStart, runCheck } from "../spawn.ts";
import { askEnabled } from "./ask.ts";
import { mayAct } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import { enqueueHubBrief, queueSettings } from "./queue.ts";
import { switchOn } from "./switches.ts";

const ADAPTERS: readonly ChatAdapter[] = [slackChat, standInChat];
const configured = (): ChatAdapter | null => ADAPTERS.find((a) => a.name === (process.env.LOKI_CHAT_ADAPTER ?? "").trim()) ?? null;
const markOf = (a: ChatAdapter | null): "stand-in" | "real" | "not run" => (!a ? "not run" : a === standInChat ? "stand-in" : "real");
const RULE = "Loki answers only in public channels and only a matched person, and starts work only when that person may start work here and then replies yes in the thread.";
const CLIP = 4000;
const START = /^start\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(#\d+)?(?:\s+([\s\S]+))?$/i;
/** The goal a start names: the words, the issue, or the issue and then the words. */
const goalOf = (m: RegExpExecArray): string => {
  const words = (m[3] ?? "").trim(), issue = m[2] ? `Fix issue ${m[1]!}${m[2]}` : "";
  return [issue, words].filter(Boolean).join(": ");
};
const num = (v: string | undefined, d: number): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

interface Line { id: string; org_id: string; adapter: string; channel: string; thread: string; chat_user: string; person: string | null; kind: string; text: string; work: string | null; item_id: string | null; trace_id: string; at: string }

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const org = (): string => ownerOrg(db) ?? "";
  const on = (): boolean => !!ctx.sqlite && switchOn(ctx.sqlite, ownerOrg(db), "chat");
  const off = (c: Context) => c.json({ error: "The chat door is off. An administrator turns it on in the Hub.", code: "off" }, 404);
  const act = (kind: string, target: string, result: string, traceId: string, work: string | null = null): void => {
    audit(db, { kind: `chat.${kind}`, target, result, detail: JSON.stringify({ goal: null, work, run: null, session: null, trace_id: traceId }), org: org() });
  };
  /** Stores one line; false when this line was stored before (a chat system sends again when the first answer was slow). */
  const keep = (l: Omit<Line, "work" | "item_id" | "org_id">): boolean =>
    sql().query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values(?,?,?,?,?,?,?,?,?,null,null,?,?) on conflict(id) do nothing")
      .run(l.id, org(), l.adapter, l.channel, l.thread, l.chat_user, l.person, l.kind, redactSecrets(l.text).slice(0, CLIP), l.trace_id, l.at).changes > 0;
  const say = async (a: ChatAdapter, m: ChatMention, from: string, text: string, kind: "say" | "answer" | "refused" = "say"): Promise<boolean> => {
    const clipped = redactSecrets(text).slice(0, CLIP), trace = traceOfAct(null, from);
    const r = await a.post({ channel: m.channel, thread: m.thread }, clipped, process.env);
    act("post", from, r.ok ? "posted" : "failed", trace);
    if (!r.ok) return false;
    keep({ id: `${from}:${kind}`, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: "loki", person: null, kind, text: clipped, trace_id: trace, at: new Date().toISOString() });
    return true;
  };

  /** What a matched person is on this Hub right now, so what they ask for in chat has their role, their repositories and their name; null once they left. */
  const actorOf = (userId: string): ScopedActor | null => {
    const role = (sql().query("select role from memberships where org_id = ? and user_id = ?").get(org(), userId) as { role: string } | null)?.role;
    return isRole(role) ? { ...standingNow(db, org(), userId), kind: "user", label: `user:${userId}@${org()}`, orgId: org(), tokenId: "", userId, role, scopes: [...ROLE_SCOPES[role]] } : null;
  };
  /** The one member of the owner organisation with this id, email or name; null when there is none or more than one. */
  const memberNamed = (name: string): string | null => {
    const rows = sql().query("select u.id id from memberships m join users u on u.id = m.user_id where m.org_id = ? and (u.id = ? or lower(coalesce(u.email, '')) = ? or lower(coalesce(u.name, '')) = ?)").all(org(), name, name.toLowerCase(), name.toLowerCase()) as { id: string }[];
    return rows.length === 1 ? rows[0]!.id : null;
  };
  const mayStart = (): boolean => { const a = currentActor(); return !!a && a.kind === "user" && a.scopes.includes("work:start") && mayAct(a, "retry").ok; };
  /** Ask reads the whole Hub (its own routes are the owner's), so with more than one organisation here, or for a person held to some repositories, only the owner asks. */
  const mayAsk = (): boolean => { const a = currentActor(); return !!a && a.kind === "user" && (a.role === "owner" || (a.repos === null && (sql().query("select id from orgs limit 2").all() as unknown[]).length === 1)); };

  const askLoki = async (a: ChatAdapter, m: ChatMention, id: string, trace: string): Promise<void> => {
    if (!askEnabled() || !(db.$client instanceof Database)) { await say(a, m, id, "Ask is off on this Hub, so I cannot answer questions here."); return; }
    if (queueSettings(sql()).halted) { await say(a, m, id, "Everything on this Hub is stopped, so I do not answer until a person lifts the stop.", "refused"); return; }
    const held = { ...process.env };
    setPolicy(held, policyFor(db, ownerOrg(db)));
    const refused = endpointRefusal(modelEndpoint("claude", held), held);
    if (refused !== null) { await say(a, m, id, refused, "refused"); return; }
    if (activeCount(db) >= num(process.env.LOKI_ASK_MAX_JOBS, 2)) { await say(a, m, id, "Too many questions are being answered right now. Ask again shortly."); return; }
    const { assistantId } = addTurn(db, createThread(db, { provider: "claude", model: null, repo: null }), maskForModel(m.text.slice(0, CLIP)));
    act("ask", id, "queued", trace);
    const file = db.$client.filename;
    await runAskJob(db, assistantId, {
      toolsServer: process.env.LOKI_ASK_TOOLS_SERVER || undefined, dbPath: file && file !== ":memory:" ? file : process.env.LOKI_CONTROL_DB ?? "", bin: process.env.LOKI_ASK_BIN || undefined,
      timeoutMs: num(process.env.LOKI_ASK_TIMEOUT_S, 600) * 1000, maxUsd: num(process.env.LOKI_ASK_MAX_USD, 1),
    });
    const done = getMessage(db, assistantId);
    await say(a, m, id, done?.status === "done" && done.text ? done.text : "I could not answer that. The Hub has the reason under Ask.", "answer");
  };

  /** The repository a start names, when it is one of the owner organisation's; else null. */
  const ownRepo = (repo: string): boolean => { const a = currentActor(); return tenantOf(db, repo) === ownerOrg(db) && !(a && a.kind !== "owner" && a.repos !== null && !a.repos.includes(repo.toLowerCase())); };
  /** What the existing start check says about this start; no cost is computed here. */
  const checkLine = async (repo: string, goal: string): Promise<string> => {
    const unknown = "The start check cannot run on this Hub for that repository, so the cost is not known before the start.";
    const dir = resolveRepo(db, repo)?.dir;
    if (!dir) return unknown;
    const plan = planStart({ target: goal, repo: dir }, [dir], ctx.startBin);
    if (!plan.ok) return unknown;
    const r = await (ctx.checkImpl ?? runCheck)([...plan.argv, "--dry-run"], plan.cwd, plan.env);
    const line = r.output.split("\n").find((l) => l.startsWith("dry-run:"));
    return r.exit === 0 && line ? `The start check says: ${line.slice("dry-run:".length).replace(/, spec .*$/, "").trim()}.` : unknown;
  };
  const planFor = async (a: ChatAdapter, m: ChatMention, id: string, match: RegExpExecArray): Promise<void> => {
    const repo = match[1]!, goal = goalOf(match);
    if (!goal) { await say(a, m, id, "Say what to do: start owner/name and then the goal."); return; }
    if (!ownRepo(repo)) { act("refused", id, "repo_not_in_org", traceOfAct(null, id)); await say(a, m, id, "That repository is not one you may start work in, so nothing was started.", "refused"); return; }
    const posted = await say(a, m, id, `Plan: start work on ${repo}: ${goal.slice(0, 500)}\n${await checkLine(repo, goal)}\nReply yes in this thread to start. Only you can say yes.`);
    // only a start whose plan the person could read waits for a yes
    if (posted) sql().query("update chat_lines set kind = 'start' where id = ? and org_id = ?").run(id, org());
  };
  const startPlanned = async (a: ChatAdapter, m: ChatMention, id: string): Promise<void> => {
    const waiting = sql().query("select * from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? and chat_user = ? and kind = 'start' order by at desc, id desc limit 1")
      .get(org(), a.name, m.channel, m.thread, m.chatUser) as Line | null;
    // only the newest plan: a later yes must not start one it replaced
    const match = waiting && waiting.item_id === null ? START.exec(waiting.text) : null;
    if (!waiting || !match) { await say(a, m, id, "Nothing of yours waits for a yes in this thread."); return; }
    if (!ctx.queue) { await say(a, m, id, "The queue of this Hub is off, so work cannot start from chat."); return; }
    if (sql().query("update chat_lines set item_id = 'starting' where id = ? and item_id is null").run(waiting.id).changes === 0) return;
    const repo = match[1]!, goal = goalOf(match);
    const r = enqueueHubBrief(sql(), { brief: maskForModel(goal), repo, via: `chat:${waiting.id}` });
    const item = r.body.item as { id: string; change_id?: string | null } | undefined;
    if (!item) {
      sql().query("update chat_lines set item_id = null where id = ?").run(waiting.id);
      act("refused", waiting.id, "not_queued", waiting.trace_id);
      await say(a, m, id, `Nothing was started: ${String(r.body.error ?? "the queue refused it")}`, "refused");
      return;
    }
    const work = item.change_id ?? item.id;
    act("start", waiting.id, "queued", waiting.trace_id, work);
    await say(a, m, id, "Started. The work is queued in the Hub.");
    sql().query("update chat_lines set work = ?, item_id = ? where org_id = ? and adapter = ? and channel = ? and thread = ? and (id = ? or (item_id is null and kind != 'start'))").run(work, item.id, org(), a.name, m.channel, m.thread, waiting.id);
  };

  const handle = async (a: ChatAdapter, m: ChatMention): Promise<void> => {
    const id = `chl_${createHash("sha256").update(JSON.stringify([a.name, m.channel, m.thread, m.chatUser, m.at, m.text])).digest("hex").slice(0, 24)}`;
    const trace = traceOfAct(null, id);
    const match = START.exec(m.text), yes = /^yes[.!]?$/i.test(m.text), starting = !!match || yes || /^start\b/i.test(m.text);
    // a yes people say to each other, in a thread Loki has no line in, is not for Loki and is not kept
    if (yes && !sql().query("select id from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? limit 1").get(org(), a.name, m.channel, m.thread)) return;
    const isPublic = m.isPublic || (await a.publicChannel?.(m.channel, process.env)) === true;
    if (!isPublic) {
      // nothing said outside a public channel is kept
      act("refused", id, "not_public", trace);
      await a.post({ channel: m.channel, thread: m.thread }, "I answer only in public channels.", process.env);
      return;
    }
    const person = (sql().query("select person from chat_people where org_id = ? and adapter = ? and chat_user = ?").get(org(), a.name, m.chatUser) as { person: string } | null)?.person ?? null;
    const who = person ? actorOf(person) : null;
    if (!keep({ id, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: m.chatUser, person, kind: starting ? "say" : "ask", text: m.text, trace_id: trace, at: m.at })) return;
    if (!who) {
      act("refused", id, "unmatched", trace);
      await say(a, m, id, "You are not matched to a person on this Hub, so nothing was asked or started. An administrator can match you under Settings.", "refused");
      return;
    }
    // from here on every check, cap and audit row is that person's
    await actorStore.run(who, () => serve(a, m, id, trace, { match, yes, starting }));
  };
  const serve = async (a: ChatAdapter, m: ChatMention, id: string, trace: string, { match, yes, starting }: { match: RegExpExecArray | null; yes: boolean; starting: boolean }): Promise<void> => {
    if (starting ? !mayStart() : !mayAsk()) {
      act("refused", id, "role_cannot", trace);
      await say(a, m, id, starting ? "You may not start work on this Hub, so nothing was started." : "Only the owner of this Hub may ask it questions from chat.", "refused");
      return;
    }
    if (yes) await startPlanned(a, m, id);
    else if (match) await planFor(a, m, id, match);
    else if (starting) await say(a, m, id, "Name the repository: start owner/name and then the goal.");
    else await askLoki(a, m, id, trace);
  };

  app.post("/v1/chat/in/:adapter", async (c) => {
    if (!on()) return off(c);
    const a = configured();
    if (!a || a.name !== c.req.param("adapter")) return c.json({ error: "no such chat adapter is configured" }, 404);
    const raw = await c.req.text();
    if (raw.length > 1_000_000) return c.json({ error: "body too large" }, 413);
    if (!a.verify(c.req.raw.headers, raw, process.env)) return c.json({ error: "invalid signature" }, 401);
    const m = a.read(raw);
    if (!m) return c.json({ ok: true });
    if ("challenge" in m) return c.json({ challenge: m.challenge });
    // answered at once; the work goes on behind the answer
    void handle(a, m).catch((e: unknown) => background("a chat mention", e));
    return c.json({ ok: true });
  });

  /** The gate of every other chat route: the switch, then the organisation this slice serves. */
  const gate = (c: Context): Response | null => {
    if (!on()) return off(c);
    const who = currentActor();
    return who && who.kind !== "owner" && who.orgId !== org() ? c.json({ error: "The chat door serves the organisation that owns this Hub.", code: "not_owner_org" }, 403) : null;
  };
  const person = (c: Context): Response | null => (currentActor()?.kind === "service" ? c.json({ error: "A person does this. An agent or a service cannot.", code: "person_only" }, 403) : null);

  app.get("/v1/chat/thread", (c) => {
    const g = gate(c);
    if (g) return g;
    const work = c.req.query("work") ?? "";
    if (!work) return c.json({ error: "name the work" }, 400);
    const rows = sql().query(`select * from chat_lines where org_id = ? and (adapter, channel, thread) in (select adapter, channel, thread from chat_lines where org_id = ? and (work = ? or item_id = ? or work in (select change_id from work_index where id = ?))) order by at, id`)
      .all(org(), org(), work, work, work) as Line[];
    return c.json({
      lines: rows.map((l) => ({ id: l.id, who: l.chat_user === "loki" ? "Loki" : l.person ?? l.chat_user, person: l.person, kind: l.kind, text: l.text, at: l.at })),
      say: rows.length ? `${rows.length} lines from the chat thread.` : "This work was not asked for in chat.",
      mark: rows.length ? markOf(ADAPTERS.find((a) => a.name === rows[0]!.adapter) ?? null) : "not run",
      can: {},
    });
  });

  const peopleAnswer = (c: Context) => {
    const a = configured();
    const people = sql().query("select adapter, chat_user, person, by, at from chat_people where org_id = ? order by adapter, chat_user").all(org());
    return c.json({ people, adapter: a?.name ?? null, say: `The chat door is on with ${a ? `the ${a.name} adapter` : "no adapter configured"}; ${people.length} chat users are matched. ${RULE}`, mark: markOf(a), can: { change: mayAct(currentActor(), "publish").ok } });
  };
  app.get("/v1/chat/people", (c) => gate(c) ?? peopleAnswer(c));
  for (const method of ["put", "delete"] as const) {
    app[method]("/v1/chat/people", async (c) => {
      const g = gate(c) ?? person(c);
      if (g) return g;
      if (!mayAct(currentActor(), "publish").ok) return c.json({ error: "An administrator of the organisation matches chat users." }, 403);
      const b = (await c.req.json().catch(() => null)) as { chat_user?: unknown; person?: unknown; adapter?: unknown } | null;
      const user = typeof b?.chat_user === "string" ? b.chat_user.trim().slice(0, 200) : "";
      const adapter = typeof b?.adapter === "string" && b.adapter ? b.adapter : configured()?.name ?? "";
      const said = typeof b?.person === "string" ? b.person.trim().slice(0, 200) : "", name = said ? memberNamed(said) : null;
      if (!user || !ADAPTERS.some((a) => a.name === adapter) || (method === "put" && !said)) return c.json({ error: "name the chat user, the person and a configured adapter" }, 400);
      if (method === "put" && name === null) return c.json({ error: "No one person of this organisation has that id, email or name.", code: "no_person" }, 400);
      if (method === "put") sql().query("insert into chat_people(org_id, adapter, chat_user, person, by, at) values(?,?,?,?,?,?) on conflict(org_id, adapter, chat_user) do update set person = excluded.person, by = excluded.by, at = excluded.at").run(org(), adapter, user, name, actorLabel(), new Date().toISOString());
      else sql().query("delete from chat_people where org_id = ? and adapter = ? and chat_user = ?").run(org(), adapter, user);
      act(method === "put" ? "match" : "unmatch", user, "ok", traceOfAct(null, `chat-people:${adapter}:${user}`));
      return peopleAnswer(c);
    });
  }

  app.post("/v1/chat/test", async (c) => {
    const g = gate(c) ?? person(c);
    if (g) return g;
    const a = configured();
    if (!a) return c.json({ checks: [], say: "No chat adapter is configured. Set LOKI_CHAT_ADAPTER on the Hub.", mark: "not run", can: {} });
    const checks = await conformance(a, process.env);
    const failed = checks.filter((x) => x.result === "fail").length;
    act("test", a.name, failed ? "failed" : "ok", traceOfAct(null, `chat-test:${a.name}`));
    return c.json({ checks, say: `Checked the ${a.name} adapter (${markOf(a)}): ${checks.length - failed} of ${checks.length} checks passed.`, mark: markOf(a), can: {} });
  });
}
