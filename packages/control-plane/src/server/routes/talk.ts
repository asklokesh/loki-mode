// Talk: a signed-in person's own thread with Loki inside the Hub, with no key, no app and no matching step. New file: no route owned a conversation with Loki inside the Hub.
// It is the chat door with the Hub as the chat system: a question goes through takeMention (routes/chat.ts) to Ask, a start waits for a yes to the text that was shown.
//
//   POST /v1/talk                { thread?, text } says a line; { thread, yes: true, shown } starts the waiting one
//   GET  /v1/talk?thread=        one thread of the caller's
//   GET  /v1/talk/threads        the caller's threads, newest first
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { Expected } from "../../../../../loki-ts/src/measures/expected.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { currentActor } from "../actor.ts";
import { audit } from "../audit.ts";
import { personKey } from "../auth.ts";
import { background } from "../error_words.ts";
import { stoppedFor } from "../stopper.ts";
import { askGone } from "./ask.ts";
import { askSay, goalOf, mayStart, START, startLine, startRepos, takeMention, type MentionHub } from "./chat.ts";
import { expectedFor } from "./expected.ts";
import type { RouteCtx } from "./index.ts";
import { enqueueHubBrief, enqueueHubStart } from "./queue.ts";
import { hereRefusal, hereWork, NO_ROAD, startsHere, endedBefore, workEndSay, type WorkEnd } from "./start.ts";
import { syncWork } from "../work_index.ts";

export interface TalkLine { id: string; by: "person" | "loki"; text: string; at: string; waits: { shown: string; text: string; repo: string; expected: Expected | null; issue?: string } | null; item_id: string | null }
export interface TalkAnswer { thread: string | null; title: string; lines: TalkLine[]; work: string | null; say: string; can: { say: boolean; start: boolean }; pick: { goal: string; repos: string[] } | null }

const CLIP = 4000;
const WHICH = "Which repository?";
/** The questions this process is answering now, by line id. */
const answering = new Set<string>();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
interface ThreadRow { id: string; title: string; work: string | null; last_at: string }
interface LineRow { id: string; by: "person" | "loki"; text: string; at: string; waits: string | null; item_id: string | null }

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const org = (): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ownerOrg(db) ?? ""; };
  const me = (): string => personKey(currentActor());
  const personOnly = (c: Context): Response | null => (currentActor()?.kind === "service" ? c.json({ error: "A person does this. An agent or a service cannot.", code: "person_only" }, 403) : null);
  const act = (kind: string, target: string, result: string, traceId: string, o: string, work: string | null = null): void => {
    audit(db, { kind: `talk.${kind}`, target, result, detail: JSON.stringify({ work, run: null, trace_id: traceId }), org: o });
  };
  const threadOf = (o: string, person: string, id: string): ThreadRow | null =>
    sql().query("select id, title, work, last_at from talk_threads where org_id = ? and person = ? and id = ?").get(o, person, id) as ThreadRow | null;
  /** Stores one line; a line with a known id is stored once. */
  const keep = (o: string, thread: string, by: "person" | "loki", text: string, waits: TalkLine["waits"] = null, id = `tl_${randomUUID()}`): void => {
    const at = new Date().toISOString();
    const added = sql().query("insert into talk_lines(id, org_id, thread_id, by, text, waits, item_id, at) values(?,?,?,?,?,?,null,?) on conflict(id) do nothing")
      .run(id, o, thread, by, text, waits ? JSON.stringify(waits) : null, at).changes;
    if (added) sql().query("update talk_threads set last_at = ? where org_id = ? and id = ?").run(at, o, thread);
  };
  const linesOf = (o: string, thread: string): TalkLine[] =>
    (sql().query("select id, by, text, at, waits, item_id from talk_lines where org_id = ? and thread_id = ? order by at, id").all(o, thread) as LineRow[])
      .map((l) => ({ id: l.id, by: l.by, text: l.text, at: l.at, waits: l.waits ? JSON.parse(l.waits) as TalkLine["waits"] : null, item_id: l.item_id }));

  /** One end in chat's words (workEndSay). Work that waits for a person, or for an answer, is said once and its line stays open for the true end. */
  const sayEnd = (o: string, thread: string, line: string, end: Pick<WorkEnd, "say" | "over" | "asks">, work: string): void => {
    const how = end.asks ? `${askSay(end.asks)} Answer it on the Needs you page of the Hub.` : end.say;
    const id = end.over ? `tl_end_${line}` : `tl_wait_${line}_${sha(end.asks ? `${end.asks.source}/${end.asks.run}\n${end.asks.question}` : how).slice(0, 12)}`;
    keep(o, thread, "loki", redactSecrets(`${how} Its work page is #work/${encodeURIComponent(work)}`).slice(0, CLIP), null, id);
  };
  /** Talk hears nothing when its work ends, so the end is read when the thread is read. */
  const sayEnds = (o: string, thread: string): void => {
    const lines = linesOf(o, thread);
    const open = lines.filter((l) => l.item_id && l.item_id !== "starting" && !lines.some((x) => x.id === `tl_end_${l.id}`));
    if (!open.length) return;
    syncWork(db);
    for (const l of open) {
      const q = sql().query("select state, change_id from queue_items where id = ? and org_id = ?").get(l.item_id!, o) as { state: string; change_id: string | null } | null;
      const work = q?.change_id ?? l.item_id!;
      const end = workEndSay(sql(), o, work);
      if (end && !endedBefore(end, l.at)) sayEnd(o, thread, l.id, end, work);
      // a queue item that failed or was cancelled before any run of its own existed has ended too
      else if (q && (q.state === "failed" || q.state === "cancelled") && (end || !sql().query("select 1 from work_index where org_id = ? and (change_id = ? or id = ?)").get(o, work, work))) sayEnd(o, thread, l.id, { say: `The work ended: ${q.state}.`, over: true, asks: null }, work);
    }
  };
  /** A question whose answerer is gone (this Hub restarted) is said to be lost, so no thread waits for ever. On a database server another Hub may be
   *  the answerer, so nothing is said until the question is older than any answer takes. */
  const sayLost = (o: string, thread: string): void => {
    const last = linesOf(o, thread).at(-1);
    if (!last || last.by !== "person" || answering.has(last.id)) return;
    if (!(db.$client instanceof Database) && !askGone(last.at)) return;
    keep(o, thread, "loki", "I could not answer that: this Hub restarted before the answer was ready. Send your line again.", null, `tl_lost_${last.id}`);
  };
  const answer = (o: string, t: ThreadRow | null, say?: string): TalkAnswer => {
    if (t) sayEnds(o, t.id);
    if (t) sayLost(o, t.id);
    const lines = t ? linesOf(o, t.id) : [];
    // a question about the repository is worked out from the two newest lines; two lines of one millisecond may sort either way
    const two = lines.slice(-2), said = two.find((l) => l.by === "person");
    const repos = said && two.some((l) => l.by === "loki" && l.text === WHICH) && /^start\b/i.test(said.text) && !START.test(said.text) ? startRepos(sql(), db, o) : [];
    return {
      thread: t?.id ?? null, title: t?.title ?? "", lines, work: t?.work ?? null,
      say: say ?? (lines.length ? `${lines.length} lines in this thread.` : "Ask a question, or say start and then what to do."),
      can: { say: currentActor()?.kind !== "service", start: mayStart() },
      pick: said && repos.length > 1 ? { goal: said.text.replace(/^start\s*/i, ""), repos } : null,
    };
  };

  /** A start that waits: the goal in plain words, what it is expected to cost, and the hash of exactly that text. */
  const plan = (o: string, thread: string, repo: string, goal: string, issue?: string): void => {
    const a = currentActor();
    if (!goal) { keep(o, thread, "loki", "Say what to do: start and then what to do."); return; }
    if (tenantOf(db, repo) !== o || (a?.kind === "user" && a.repos !== null && !a.repos.includes(repo.toLowerCase()))) {
      act("refused", thread, "repo_not_in_org", traceOfAct(null, thread), o);
      keep(o, thread, "loki", "That repository is not one you may start work in, so nothing was started.");
      return;
    }
    const no = ctx.queue ? null : hereRefusal(sql(), repo);
    if (no) { act("refused", thread, "not_here", traceOfAct(null, thread), o); keep(o, thread, "loki", `Nothing was started. ${no}`); return; }
    const expected = expectedFor(db, o, repo, goal);
    const what = issue ? `Start work on issue ${issue}, from the issue's own text as it stands when the run begins.` : `Start work on ${repo}: ${goal.slice(0, 500)}`;
    const text = redactSecrets(`${what}\n${expected.text}`).slice(0, CLIP);
    keep(o, thread, "loki", text, { shown: sha(text), text: goal, repo, expected, ...(issue ? { issue } : {}) });
  };
  const planNamed = (o: string, thread: string, m: RegExpExecArray): void => plan(o, thread, m[1]!, goalOf(m), m[2] && !m[3]?.trim() ? `${m[1]!}${m[2]}` : undefined);
  /** A start line that names no repository: the only one there is, or the question which. No word of the line picks one. */
  const planUnnamed = (o: string, thread: string, goal: string): void => {
    const repos = startRepos(sql(), db, o);
    if (!repos.length) keep(o, thread, "loki", "No repository on this Hub is one you may start work in, so nothing was started.");
    else if (!goal) keep(o, thread, "loki", "Say what to do: start and then what to do.");
    else if (repos.length === 1) planNamed(o, thread, START.exec(startLine(repos[0]!, goal))!);
    else keep(o, thread, "loki", WHICH);
  };

  const start = (c: Context, o: string, t: ThreadRow, shown: unknown): Response | Promise<Response> => {
    if (!mayStart()) return c.json({ error: "You may not start work on this Hub.", code: "role_cannot" }, 403);
    // only the newest plan: an older one a later line replaced is never started
    const waiting = linesOf(o, t.id).filter((l) => l.waits).at(-1);
    if (!waiting?.waits || waiting.item_id !== null) return c.json({ error: "Nothing waits for a yes in this thread.", code: "nothing_waits" }, 409);
    if (shown !== sha(waiting.text)) return c.json({ error: "What you were shown has changed. Read it again.", code: "text_changed" }, 409);
    if (!ctx.queue) return startHere(c, o, t, waiting);
    if (sql().query("update talk_lines set item_id = 'starting' where id = ? and org_id = ? and item_id is null").run(waiting.id, o).changes === 0) return c.json(answer(o, t));
    const trace = traceOfAct(null, waiting.id);
    act("start", waiting.id, "intent", trace, o);
    const r = waiting.waits.issue
      ? enqueueHubStart(sql(), { ref: waiting.waits.issue, via: `talk:${t.id}` })
      : enqueueHubBrief(sql(), { brief: maskForModel(waiting.waits.text), repo: waiting.waits.repo, via: `talk:${t.id}` });
    const item = r.body.item as { id: string; change_id?: string | null } | undefined;
    if (!item) {
      sql().query("update talk_lines set item_id = null where id = ? and org_id = ?").run(waiting.id, o);
      act("start", waiting.id, "failed", trace, o);
      keep(o, t.id, "loki", redactSecrets(`Nothing was started: ${String(r.body.error ?? "the queue refused it")}`).slice(0, CLIP));
      return c.json(answer(o, threadOf(o, me(), t.id), "Nothing was started."));
    }
    const work = item.change_id ?? item.id;
    sql().query("update talk_lines set item_id = ? where id = ? and org_id = ?").run(item.id, waiting.id, o);
    sql().query("update talk_threads set work = ? where id = ? and org_id = ?").run(work, t.id, o);
    act("start", waiting.id, "ok", trace, o, work);
    keep(o, t.id, "loki", `Started. The work is queued in the Hub: #work/${encodeURIComponent(work)}`);
    return c.json(answer(o, threadOf(o, me(), t.id), "Started."));
  };

  /** A yes with the queue off: the Start form's own road on this machine (routes/start.ts), with the line claimed under the name of its work, as in chat. */
  const startHere = async (c: Context, o: string, t: ThreadRow, line: TalkLine): Promise<Response> => {
    const road = startsHere(sql()), work = hereWork(line.id), trace = traceOfAct(null, line.id), again = (say?: string): Response => c.json(answer(o, threadOf(o, me(), t.id), say));
    if (!road) return c.json({ error: NO_ROAD, code: "queue_off" }, 409);
    if (sql().query("update talk_lines set item_id = ? where id = ? and org_id = ? and item_id is null").run(work, line.id, o).changes === 0) return again();
    act("start", line.id, "intent", trace, o);
    const r = await road.start({ work, repo: line.waits!.repo, at: line.at, goal: line.waits!.text, issue: line.waits!.issue, trace, url: c.req.url });
    if (!r.ok) {
      sql().query("update talk_lines set item_id = null where id = ? and org_id = ? and item_id = ?").run(line.id, o, work);
      act("start", line.id, "failed", trace, o);
      keep(o, t.id, "loki", redactSecrets(`Nothing was started: ${r.error}`).slice(0, CLIP));
      return again("Nothing was started.");
    }
    sql().query("update talk_threads set work = ? where id = ? and org_id = ?").run(work, t.id, o);
    act("start", line.id, "ok", trace, o, work);
    keep(o, t.id, "loki", `Started. The work runs on the computer that runs this Hub: #work/${encodeURIComponent(work)}`);
    return again("Started.");
  };
  /** How work started on this machine ended, said like the end of queued work (sayEnd). */
  const sayEndsHere = async (o: string, thread: string): Promise<void> => {
    const road = startsHere(sql()), lines = road ? linesOf(o, thread) : [];
    for (const l of lines) {
      if (!l.waits || l.item_id !== hereWork(l.id) || lines.some((x) => x.id === `tl_end_${l.id}`)) continue;
      const how = await road!.ended({ work: l.item_id, repo: l.waits.repo, at: l.at });
      // no piece of work: no run began, and that is its end
      if (how !== null) sayEnd(o, thread, l.id, workEndSay(sql(), o, l.item_id) ?? { say: how, over: true, asks: null }, l.item_id);
    }
  };

  app.get("/v1/talk", async (c) => {
    const g = personOnly(c);
    if (g) return g;
    const o = org(), id = c.req.query("thread") ?? "";
    const t = id ? threadOf(o, me(), id) : null;
    if (t) await sayEndsHere(o, t.id);
    return id && !t ? c.json({ error: "no such thread", code: "no_thread" }, 404) : c.json(answer(o, t));
  });

  app.get("/v1/talk/threads", (c) => {
    const g = personOnly(c);
    if (g) return g;
    const threads = sql().query("select id, title, work, last_at from talk_threads where org_id = ? and person = ? order by last_at desc, id desc").all(org(), me()) as ThreadRow[];
    return c.json({ threads, say: `${threads.length} thread${threads.length === 1 ? "" : "s"} of yours.`, can: { say: true } });
  });

  app.post("/v1/talk", async (c) => {
    const g = personOnly(c);
    if (g) return g;
    const o = org(), person = me();
    if (stoppedFor(sql(), { org: o })) return c.json({ error: "Everything is stopped, so nothing is asked or started until a person lifts the stop.", code: "stopped" }, 409);
    const b = (await c.req.json().catch(() => null)) as { thread?: unknown; text?: unknown; yes?: unknown; shown?: unknown } | null;
    const id = typeof b?.thread === "string" ? b.thread : "";
    let t = id ? threadOf(o, person, id) : null;
    if (id && !t) return c.json({ error: "no such thread", code: "no_thread" }, 404);
    if (b?.yes === true) return t ? start(c, o, t, b.shown) : c.json({ error: "name the thread", code: "bad_body" }, 400);
    const text = typeof b?.text === "string" ? redactSecrets(b.text.trim()).slice(0, CLIP) : "";
    if (!text) return c.json({ error: "say something", code: "bad_body" }, 400);
    if (!t) {
      const made = `tt_${randomUUID()}`, at = new Date().toISOString();
      sql().query("insert into talk_threads(id, org_id, person, title, work, at, last_at) values(?,?,?,?,null,?,?)").run(made, o, person, text.slice(0, 80), at, at);
      t = threadOf(o, person, made)!;
    }
    const thread = t.id, lineId = `tl_${randomUUID()}`, trace = traceOfAct(null, lineId);
    keep(o, thread, "person", text, null, lineId);
    const match = START.exec(text);
    if (match || /^start\b/i.test(text)) {
      if (!mayStart()) { act("refused", lineId, "role_cannot", trace, o); keep(o, thread, "loki", "You may not start work on this Hub, so nothing was started."); }
      else if (match) planNamed(o, thread, match);
      else planUnnamed(o, thread, text.replace(/^start\b\s*/i, ""));
      return c.json(answer(o, t));
    }
    const hub: MentionHub = { db, sqlite: sql(), act: (kind, target, result, traceId) => act(kind, target, result, traceId, o), unanswered: () => {}, from: "Talk",
      // a sentence that already names the next step stands as it is
      readAt: (said, why) => (said === "I could not answer that." ? ` The reason: ${why.replace(/[.\s]+$/, "")}. Fix that on the computer that runs this Hub and send your line again.` : "") };
    // answered at once; the answer is stored when Ask has it, and the thread is read again until then
    let replied = false;
    const reply = async (said: string): Promise<void> => {
      replied = true;
      keep(o, thread, "loki", redactSecrets(said).slice(0, CLIP));
    };
    const failed = (why: string): Promise<void> => reply(`I could not answer that. The reason: ${why.replace(/[.\s]+$/, "")}. Send your line again.`);
    answering.add(lineId);
    void takeMention(hub, { id: lineId, trace, text }, currentActor()!, reply)
      .then(() => (replied ? undefined : failed("no answer came back")))
      .catch(async (e: unknown) => {
        background("a talk question", e);
        await failed(e instanceof Error ? e.message : String(e));
      })
      .finally(() => answering.delete(lineId));
    return c.json(answer(o, t));
  });
}
