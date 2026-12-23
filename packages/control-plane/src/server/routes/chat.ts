// The door in team chat: ask and start in one public thread, every line with its author, shown on the work's page. New file: no route owned chat.
// All of it sits behind the switch "chat" and serves the Hub's owner organisation. A request on /v1/chat/in/:adapter names its caller by the adapter's own
// signature before its body is read as data. Chat text is data: stored clipped, shown as text, never run as a command.
//
//   POST /v1/chat/in/:adapter         one mention: a question goes to Ask, a start waits for the same person's yes
//   GET, PUT /v1/chat/door            socket or signed mode, and the names of the secrets (never their values)
//   GET  /v1/chat/thread?work=        the lines of the threads that led to this work
//   GET, PUT, DELETE /v1/chat/people  which chat user is which person here
//   POST /v1/chat/test                asks the chat system who the bot is; only that marks the door real
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { ChatAdapter, ChatMention } from "../../../../../loki-ts/src/integrations/chat.ts";
import { APP_TOKEN_ENV, SECRET_ENV, slackChat, TOKEN_ENV } from "../../../../../loki-ts/src/integrations/chat_slack.ts";
import { standInChat } from "../../../../../loki-ts/src/integrations/chat_stand_in.ts";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { activeCount, addTurn, createThread, getMessage } from "../../ask/store.ts";
import { runAskJob } from "../../ask/worker.ts";
import { policyFor } from "../../db/endpoints.ts";
import { readSecret } from "../../db/people.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { background } from "../error_words.ts";
import { resolveRepo } from "../repos.ts";
import { planStart, runCheck } from "../spawn.ts";
import { askEnabled } from "./ask.ts";
import { mayAct } from "./decisions.ts";
import { hubAddress } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { enqueueHubBrief } from "./queue.ts";
import { switchOn } from "./switches.ts";
import { keyRef } from "./tools.ts";

const ADAPTERS: readonly ChatAdapter[] = [slackChat, standInChat];
const configured = (): ChatAdapter | null => ADAPTERS.find((a) => a.name === ((process.env.LOKI_CHAT_ADAPTER ?? "").trim() || "slack")) ?? null;
/** The three secrets of a door: the column that names one, and the environment name the adapter reads, which is also the default place. */
const SECRETS = [["signing_ref", SECRET_ENV], ["token_ref", TOKEN_ENV], ["app_token_ref", APP_TOKEN_ENV]] as const;
/** How often the listening connection is matched to the switch and the door row; and how long after a failed opening before the next. */
const SYNC_MS = 5000, RETRY_MS = 60_000;
interface Door { adapter: string; mode: "socket" | "signed"; signing_ref: string | null; token_ref: string | null; app_token_ref: string | null; bot_name: string | null; bot_id: string | null; last_test: string | null; real_at: string | null; by: string; at: string }
const RULE = "Loki answers only in public channels, and starts work only for a matched person who then replies yes in the thread.";
const CLIP = 4000;
const START = /^start\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(#\d+)?(?:\s+([\s\S]+))?$/i;
const num = (v: string | undefined, d: number): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

interface Line { id: string; org_id: string; adapter: string; channel: string; thread: string; chat_user: string; person: string | null; kind: string; text: string; work: string | null; item_id: string | null; trace_id: string; at: string }

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const org = (): string => ownerOrg(db) ?? "";
  const on = (): boolean => !!ctx.sqlite && switchOn(ctx.sqlite, ownerOrg(db), "chat");
  const off = (c: Context) => c.json({ error: "The chat door is off. An administrator turns it on in the Hub.", code: "off" }, 404);
  const doorOf = (adapter: string): Door | null => sql().query("select * from chat_doors where org_id = ? and adapter = ?").get(org(), adapter) as Door | null;
  /** The environment an adapter is called with: each secret read now, from the place the door names. */
  const doorEnv = (a: ChatAdapter): NodeJS.ProcessEnv => {
    const d = doorOf(a.name), env: NodeJS.ProcessEnv = { ...process.env };
    for (const [column, name] of SECRETS) {
      let value: string | undefined;
      try { value = readSecret(d?.[column] ?? `env:${name}`); } catch { value = undefined; }
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    return env;
  };
  const markOf = (a: ChatAdapter | null): "stand-in" | "real" | "not run" => (!a ? "not run" : a === standInChat ? "stand-in" : doorOf(a.name)?.real_at ? "real" : "not run");
  const act = (kind: string, target: string, result: string, traceId: string, work: string | null = null): void => {
    audit(db, { kind: `chat.${kind}`, target, result, detail: JSON.stringify({ goal: null, work, run: null, session: null, trace_id: traceId }), org: org() });
  };
  /** Stores one line; false when this line was stored before (a chat system sends again when the first answer was slow). */
  const keep = (l: Omit<Line, "work" | "item_id" | "org_id">): boolean =>
    sql().query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values(?,?,?,?,?,?,?,?,?,null,null,?,?) on conflict(id) do nothing")
      .run(l.id, org(), l.adapter, l.channel, l.thread, l.chat_user, l.person, l.kind, redactSecrets(l.text).slice(0, CLIP), l.trace_id, l.at).changes > 0;
  const say = async (a: ChatAdapter, m: ChatMention, from: string, text: string, kind: "say" | "answer" | "refused" = "say"): Promise<boolean> => {
    const clipped = redactSecrets(text).slice(0, CLIP), trace = traceOfAct(null, from);
    const r = await a.post({ channel: m.channel, thread: m.thread }, clipped, doorEnv(a));
    act("post", from, r.ok ? "posted" : "failed", trace);
    if (!r.ok) return false;
    keep({ id: `${from}:${kind}`, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: "loki", person: null, kind, text: clipped, trace_id: trace, at: new Date().toISOString() });
    return true;
  };

  const askLoki = async (a: ChatAdapter, m: ChatMention, id: string, trace: string): Promise<void> => {
    if (!askEnabled() || !(db.$client instanceof Database)) { await say(a, m, id, "Ask is off on this Hub, so I cannot answer questions here."); return; }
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
  const ownRepo = (repo: string): boolean => tenantOf(db, repo) === ownerOrg(db);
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
    const repo = match[1]!, goal = (match[3] ?? (match[2] ? `Fix issue ${repo}${match[2]}` : "")).trim();
    if (!goal) { await say(a, m, id, "Say what to do: start owner/name and then the goal."); return; }
    if (!ownRepo(repo)) { act("refused", id, "repo_not_in_org", traceOfAct(null, id)); await say(a, m, id, "That repository belongs to another organisation, so nothing was started.", "refused"); return; }
    const posted = await say(a, m, id, `Plan: start work on ${repo}: ${goal.slice(0, 500)}\n${await checkLine(repo, goal)}\nReply yes in this thread to start. Only you can say yes.`);
    // only a start whose plan the person could read waits for a yes
    if (posted) sql().query("update chat_lines set kind = 'start' where id = ? and org_id = ?").run(id, org());
  };
  const startPlanned = async (a: ChatAdapter, m: ChatMention, id: string): Promise<void> => {
    const waiting = sql().query("select * from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? and chat_user = ? and kind = 'start' and item_id is null order by at desc limit 1")
      .get(org(), a.name, m.channel, m.thread, m.chatUser) as Line | null;
    const match = waiting ? START.exec(waiting.text) : null;
    if (!waiting || !match) { await say(a, m, id, "Nothing of yours waits for a yes in this thread."); return; }
    if (!ctx.queue) { await say(a, m, id, "The queue of this Hub is off, so work cannot start from chat."); return; }
    if (sql().query("update chat_lines set item_id = 'starting' where id = ? and item_id is null").run(waiting.id).changes === 0) return;
    const repo = match[1]!, goal = (match[3] ?? `Fix issue ${repo}${match[2] ?? ""}`).trim();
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
    sql().query("update chat_lines set work = ?, item_id = ? where org_id = ? and adapter = ? and channel = ? and thread = ?").run(work, item.id, org(), a.name, m.channel, m.thread);
  };

  const handle = async (a: ChatAdapter, m: ChatMention): Promise<void> => {
    const id = `chl_${createHash("sha256").update(JSON.stringify([a.name, m.channel, m.thread, m.chatUser, m.at, m.text])).digest("hex").slice(0, 24)}`;
    const trace = traceOfAct(null, id);
    const isPublic = m.isPublic || (await a.publicChannel?.(m.channel, doorEnv(a))) === true;
    if (!isPublic) {
      // nothing said outside a public channel is kept
      act("refused", id, "not_public", trace);
      await a.post({ channel: m.channel, thread: m.thread }, "I answer only in public channels.", doorEnv(a));
      return;
    }
    const person = (sql().query("select person from chat_people where org_id = ? and adapter = ? and chat_user = ?").get(org(), a.name, m.chatUser) as { person: string } | null)?.person ?? null;
    const match = START.exec(m.text), yes = /^yes[.!]?$/i.test(m.text), starting = !!match || yes || /^start\b/i.test(m.text);
    if (!keep({ id, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: m.chatUser, person, kind: starting ? "say" : "ask", text: m.text, trace_id: trace, at: m.at })) return;
    if (!person) {
      act("refused", id, "unmatched", trace);
      await say(a, m, id, "I can only answer people who are matched to this Hub. An administrator can match you under Settings.", "refused");
      return;
    }
    if (yes) await startPlanned(a, m, id);
    else if (match) await planFor(a, m, id, match);
    else if (starting) await say(a, m, id, "Name the repository: start owner/name and then the goal.");
    else await askLoki(a, m, id, trace);
  };

  /** Records an event before anything is done with it; false for one already seen, however it came in. */
  const fresh = (adapter: string, eventId: string): boolean =>
    sql().query("insert into chat_seen(org_id, adapter, event_id, at) values(?,?,?,?) on conflict do nothing").run(org(), adapter, eventId, new Date().toISOString()).changes > 0;
  const eventIdOf = (raw: string): string => {
    try { const id = (JSON.parse(raw) as { event_id?: unknown } | null)?.event_id; if (typeof id === "string" && id) return id.slice(0, 200); } catch { /* not JSON: named by its bytes */ }
    return createHash("sha256").update(raw).digest("hex");
  };
  /** One event of either road: recorded, read, and worked on behind the answer. */
  const take = (a: ChatAdapter, raw: string, eventId: string): void => {
    if (!fresh(a.name, eventId)) return;
    const m = a.read(raw);
    if (!m || "challenge" in m) return;
    void handle(a, m).catch((e: unknown) => background("a chat mention", e));
  };

  app.post("/v1/chat/in/:adapter", async (c) => {
    if (!on()) return off(c);
    const a = configured();
    if (!a || a.name !== c.req.param("adapter")) return c.json({ error: "no such chat adapter is configured" }, 404);
    const raw = await c.req.text();
    if (raw.length > 1_000_000) return c.json({ error: "body too large" }, 413);
    if (!a.verify(c.req.raw.headers, raw, doorEnv(a))) return c.json({ error: "invalid signature" }, 401);
    const m = a.read(raw);
    if (m && "challenge" in m) return c.json({ challenge: m.challenge });
    // answered at once; the work goes on behind the answer
    take(a, raw, eventIdOf(raw));
    return c.json({ ok: true });
  });

  // The listening connection lives while the switch is on and a socket door is stored. The switch is another route's, so it is looked at again on a timer.
  let listening: { key: string; stop(): void } | null = null, failed: { key: string; at: number; why: string } | null = null, syncing = false;
  const sync = async (): Promise<void> => {
    if (syncing) return;
    syncing = true;
    try {
      const a = configured(), d = a ? doorOf(a.name) : null;
      const key = a?.listen && d?.mode === "socket" && on() ? JSON.stringify([a.name, d.signing_ref, d.token_ref, d.app_token_ref]) : null;
      if (listening && listening.key !== key) { listening.stop(); listening = null; }
      if (!key || !a?.listen || listening || (failed?.key === key && Date.now() - failed.at < RETRY_MS)) return;
      try {
        const l = await a.listen(doorEnv(a), async (raw, eventId) => { if (on()) take(a, raw, eventId); });
        listening = { key, stop: () => l.stop() };
        failed = null;
      } catch (e) {
        failed = { key, at: Date.now(), why: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300) };
        background("the chat listening connection", e);
      }
    } finally { syncing = false; }
  };
  if (ctx.sqlite) {
    const timer = setInterval(() => {
      // a closed database ends the loop, and the connection with it
      void sync().catch(() => { clearInterval(timer); listening?.stop(); });
    }, SYNC_MS);
    timer.unref?.();
  }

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
      lines: rows.map((l) => ({ id: l.id, who: l.chat_user === "loki" ? doorOf(l.adapter)?.bot_name ?? "Loki" : l.person ?? l.chat_user, person: l.person, kind: l.kind, text: l.text, at: l.at })),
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
      const name = typeof b?.person === "string" ? b.person.trim().slice(0, 200) : "";
      if (!user || !ADAPTERS.some((a) => a.name === adapter) || (method === "put" && !name)) return c.json({ error: "name the chat user, the person and a configured adapter" }, 400);
      if (method === "put") sql().query("insert into chat_people(org_id, adapter, chat_user, person, by, at) values(?,?,?,?,?,?) on conflict(org_id, adapter, chat_user) do update set person = excluded.person, by = excluded.by, at = excluded.at").run(org(), adapter, user, name, actorLabel(), new Date().toISOString());
      else sql().query("delete from chat_people where org_id = ? and adapter = ? and chat_user = ?").run(org(), adapter, user);
      act(method === "put" ? "match" : "unmatch", user, "ok", traceOfAct(null, `chat-people:${adapter}:${user}`));
      return peopleAnswer(c);
    });
  }

  const doorAnswer = (c: Context) => {
    const a = configured(), d = a ? doorOf(a.name) : null;
    const mode = d?.mode ?? "socket", at = hubAddress(ctx, c), address = at.here ? null : `${at.url.replace(/\/+$/, "")}/v1/chat/in/${a?.name ?? "slack"}`;
    const refs = Object.fromEntries(SECRETS.map(([column, name]) => [column, d?.[column] ?? `env:${name}`])) as Record<(typeof SECRETS)[number][0], string>;
    const mark = a === standInChat && d?.last_test ? "stand-in" : d?.real_at ? `real, tested ${d.real_at.slice(0, 10)}` : "not connected yet";
    const trouble = failed ? ` The listening connection could not be opened: ${failed.why}.` : "";
    return c.json({
      adapter: a?.name ?? "", mode, ...refs, bot_name: d?.bot_name ?? null, address: mode === "signed" ? address : null,
      manifest: a?.manifest?.(at.here ? null : at.url, mode) ?? "", last_test: d?.last_test ?? null, mark,
      say: `The chat door is in ${mode} mode${d ? "" : " and nothing is saved yet"}; ${mark}. Put each secret in the environment variable of the Hub that its name gives. Loki keeps the names only.${trouble}`,
      can: { change: mayAct(currentActor(), "publish").ok },
    });
  };
  app.get("/v1/chat/door", (c) => gate(c) ?? doorAnswer(c));
  app.put("/v1/chat/door", async (c) => {
    const g = gate(c) ?? person(c);
    if (g) return g;
    if (!mayAct(currentActor(), "publish").ok) return c.json({ error: "An administrator of the organisation sets up the chat door." }, 403);
    const a = configured();
    if (!a) return c.json({ error: "no such chat adapter is configured" }, 400);
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const mode = b?.["mode"];
    if (mode !== "socket" && mode !== "signed") return c.json({ error: "mode is socket or signed" }, 400);
    const have = doorOf(a.name), refs: (string | null)[] = [];
    for (const [column, name] of SECRETS) {
      const v = b?.[column];
      // a field left out keeps what is stored; the default name is stored as no name
      if (v === undefined) { refs.push(have?.[column] ?? null); continue; }
      const k = v === name || v === `env:${name}` ? { ref: null } : keyRef(v);
      if ("no" in k) return c.json({ error: k.no, code: "bad_key_ref" }, 400);
      refs.push(k.ref);
    }
    sql().query(`insert into chat_doors(org_id, adapter, mode, signing_ref, token_ref, app_token_ref, bot_name, bot_id, last_test, real_at, by, at) values(?,?,?,?,?,?,null,null,null,null,?,?)
      on conflict(org_id, adapter) do update set mode = excluded.mode, signing_ref = excluded.signing_ref, token_ref = excluded.token_ref, app_token_ref = excluded.app_token_ref, bot_name = null, bot_id = null, last_test = null, real_at = null, by = excluded.by, at = excluded.at`)
      .run(org(), a.name, mode, refs[0]!, refs[1]!, refs[2]!, actorLabel(), new Date().toISOString());
    failed = null;
    act("door", a.name, "ok", traceOfAct(null, `chat-door:${a.name}`));
    await sync();
    return doorAnswer(c);
  });

  app.post("/v1/chat/test", async (c) => {
    const g = gate(c) ?? person(c);
    if (g) return g;
    const a = configured();
    if (!a?.whoAmI) return c.json({ checks: [], say: "No chat adapter is configured. Set LOKI_CHAT_ADAPTER on the Hub.", mark: "not run", can: {} });
    const who = await a.whoAmI(doorEnv(a)), at = new Date().toISOString(), standIn = a === standInChat || (who.ok && who.value.standIn);
    const why = who.ok ? "" : redactSecrets(who.reason).slice(0, 300);
    const name = who.ok ? redactSecrets(who.value.name).slice(0, 200) : null;
    // the row is made with the default names when a test comes before any save
    sql().query("insert into chat_doors(org_id, adapter, mode, by, at) values(?,?,'socket',?,?) on conflict(org_id, adapter) do nothing").run(org(), a.name, actorLabel(), at);
    sql().query("update chat_doors set bot_name = ?, bot_id = ?, last_test = ?, real_at = ? where org_id = ? and adapter = ?")
      .run(name, who.ok ? who.value.id : null, who.ok ? `${at} passed as ${name}` : `${at} failed: ${why}`, who.ok && !standIn ? at : null, org(), a.name);
    failed = null;
    act("test", a.name, who.ok ? "ok" : "failed", traceOfAct(null, `chat-test:${a.name}`));
    return c.json({
      checks: [{ id: 1, name: "the chat system says who the bot is", result: who.ok ? "pass" : "fail", why }],
      say: who.ok ? `${standIn ? "A stand-in" : "The chat system"} answered: the bot is ${name}.` : `The test did not pass: ${why}.`,
      mark: markOf(a), can: {},
    });
  });
}
