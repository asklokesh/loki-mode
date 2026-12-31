// The door in team chat: ask and start in one public thread, every line with its author, shown on the work's page. New file: no route owned chat.
// All of it sits behind the switch "chat" and serves the Hub's owner organisation. A request on /v1/chat/in/:adapter names its caller by the adapter's own
// signature before its body is read as data. Chat text is data: stored clipped, shown as text, never run as a command.
//
//   POST /v1/chat/in/:adapter         one mention: a question goes to Ask, a start waits for the same person's yes
//   GET, PUT /v1/chat/door            the steps of the setup, socket or signed mode, and where each key comes from (never its value)
//   PUT, DELETE /v1/chat/door/key/:key  keep or forget one key, for the Hub's owner only; the value is never answered, logged or audited
//   GET  /v1/chat/thread?work=        the lines of the threads that led to this work
//   GET, PUT, DELETE /v1/chat/people  which chat user is which person here
//   POST /v1/chat/test                asks the chat system who the bot is; only that marks the door real
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { ChatAdapter, ChatMention } from "../../../../../loki-ts/src/integrations/chat.ts";
import { CHAT_APP_TOKEN_ENV, CHAT_SECRET_ENV, CHAT_TOKEN_ENV, slackChat } from "../../../../../loki-ts/src/contrib/slack_inbound.ts";
import { standInChat } from "../../../../../loki-ts/src/integrations/chat_stand_in.ts";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { activeCount, addTurn, createThread, getMessage } from "../../ask/store.ts";
import { fromChat } from "../../ask/prompt.ts";
import { runAskJob } from "../../ask/worker.ts";
import { policyFor } from "../../db/endpoints.ts";
import { rowTie } from "../../db/pg.ts";
import { isRole, ownerOrg, ROLE_SCOPES, standingNow, tenantOf, inOrg, type ScopedActor } from "../../db/tenancy.ts";
import { actorLabel, actorStore, type Actor } from "../actor.ts";
import { badAnswer, defaultAnswerDir } from "../answer.ts";
import { answerStands, askedOf, giveAnswer, unnamedAnswer } from "../answers.ts";
import { audit } from "../audit.ts";
import { currentActor, runInOrg } from "../auth.ts";
import { background } from "../error_words.ts";
import { questionLink } from "../notices.ts";
import { listedRepos } from "../repos.ts";
import { runDetail } from "../runs.ts";
import { stoppedFor } from "../stopper.ts";
import { askMs, askStore, NO_STORE_ADDRESS, sweepAsk } from "./ask.ts";
import { continueHere } from "./control.ts";
import { mayAct } from "./decisions.ts";
import { hubAddress, onlyNear } from "./door.ts";
import { expectedFor } from "./expected.ts";
import type { RouteCtx } from "./index.ts";
import { enqueueHubBrief, enqueueHubStart, queueSettings } from "./queue.ts";
import { deliveryRole, mergeDoor, signsAs } from "./ship.ts";
import { hereRefusal, hereWork, NO_ROAD, startsHere, endedBefore, workEndSay, type WorkEnd } from "./start.ts";
import { switchOn } from "./switches.ts";
import { syncWork } from "../work_index.ts";
import { originSlug } from "./workspace.ts";
import { doorKey, hubOwner, keepKey, keyGate, keyKept, keyRef, keyValue } from "./tools.ts";

const ADAPTERS: readonly ChatAdapter[] = [slackChat, standInChat];
const configured = (): ChatAdapter | null => ADAPTERS.find((a) => a.name === ((process.env.LOKI_CHAT_ADAPTER ?? "").trim() || "slack")) ?? null;
/** The three secrets of a door: the column that names one, and the environment name the adapter reads, which is also the default place. */
const SECRETS = [["signing_ref", CHAT_SECRET_ENV], ["token_ref", CHAT_TOKEN_ENV], ["app_token_ref", CHAT_APP_TOKEN_ENV]] as const;
/** How often the listening connection is matched to the switch and the door row; and how long after a failed opening before the next. */
const SYNC_MS = 5000, RETRY_MS = 60_000;
interface Door { adapter: string; mode: "socket" | "signed"; signing_ref: string | null; token_ref: string | null; app_token_ref: string | null; bot_name: string | null; bot_id: string | null; last_test: string | null; real_at: string | null; by: string; at: string }
const RULE = "Loki answers only in public channels and only a matched person, and starts work only when that person may start work here and then replies yes in the thread. It merges only a change that is VERIFIED with every line shown, for the commit it checked, when that person replies yes. It takes an answer to its own question in a thread only from a matched person who may answer on this Hub.";
const CLIP = 4000;
/** Said at the end of an answer that does not fit, so a part is never read as the whole. */
const CUT = " ... (cut here: the answer is longer than can be shown)";
export const MERGE = /^merge\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\s*$/i;
const KEPT_MERGE = /^merge (\S+)#(\d+) @([0-9a-f]{40}) ([0-9a-f]{64})$/;
const NO_PULL = "The Hub knows no pull request of this change in this repository.";
/** A person's answer to the question Loki asked in a thread. */
export const ANSWER = /^answer\b[:,]?\s+([\s\S]+)$/i;
const HALTED = "Everything on this Hub is stopped, so I do not answer until a person lifts the stop.";
export const START = /^start\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(#\d+)?(?:\s+([\s\S]+))?$/i;
/** The goal a start names: the words, the issue, or the issue and then the words. */
export const goalOf = (m: RegExpExecArray): string => {
  const words = (m[3] ?? "").trim(), issue = m[2] ? `Fix issue ${m[1]!}${m[2]}` : "";
  return [issue, words].filter(Boolean).join(": ");
};
/** The start line of a repository the person did not type. "#12" and nothing or words after it is that repository's issue, so it stands right behind the name. */
export const startLine = (repo: string, words: string): string => `start ${repo}${/^#\d+(?=\s|$)/.test(words) ? "" : " "}${words}`;
/** The first words of the plan of an issue's own start. A kept plan in these words, and no other, starts the issue itself. */
const ISSUE_PLAN = "Plan: start work on issue ";
/** The issue a start names with no words after it. */
const issueOf = (m: RegExpExecArray): string | null => (m[2] && !(m[3] ?? "").trim() ? `${m[1]!}${m[2]}` : null);
/** The repositories of one organisation that the person asking may start work in: those put into it by name, and the listed folders of this computer whose origin is one of
 *  its repositories (an ordinary Hub puts none in by name). The caller names its own organisation: chat the owner's, Talk the signed-in person's. */
export const startRepos = (sqlite: Database, db: RouteCtx["db"], org: string): string[] => {
  const a = currentActor(), only = a && a.kind !== "owner" ? a.repos : null, out = new Map<string, string>();
  for (const r of sqlite.query("select distinct repo from project_repos where org_id = ?").all(org) as { repo: string }[]) out.set(r.repo.toLowerCase(), r.repo);
  for (const f of listedRepos(db)) {
    const slug = originSlug(f.realpath);
    if (slug && !out.has(slug) && START.test(`start ${slug}`) && inOrg(db, slug, org)) out.set(slug, slug);
  }
  return [...out].filter(([key]) => !only || only.includes(key)).map(([, repo]) => repo).sort();
};
/** A question on one line, cut at a word. */
const oneLine = (q: string): string => {
  const flat = redactSecrets(q).replace(/\s+/g, " ").trim();
  return flat.length <= 300 ? flat : `${flat.slice(0, 301).replace(/\s+\S*$/, "").slice(0, 300)} ...`;
};
/** The question a run is stopped on, in the words every thread uses. The caller adds where to answer it. */
export const askSay = (asks: NonNullable<WorkEnd["asks"]>): string => {
  const question = oneLine(asks.question);
  return `Loki has a question before it can go on: ${question}${/[.?!]$/.test(question) ? "" : "."}`;
};
/** Why a question got no answer, as something the reader can do. */
const whyNot = (status: string, error: string): string =>
  status === "timeout" ? "That took too long, so I stopped. Ask something smaller."
    : status === "over_budget" ? "That would cost more than one question may, so I stopped. Ask something smaller."
      : /could not start/i.test(error) ? "I could not answer, because the claude command was not found on the computer that runs this Hub. Install it there and ask again."
        : /log ?in|logged|sign ?in|authenticat|api key|unauthorized|401/i.test(error) ? "I could not answer, because the claude command is not signed in on the computer that runs this Hub. Run claude there once, sign in and ask again."
          : "I could not answer that.";
const num = (v: string | undefined, d: number): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** The signed-in person, or the person a chat user is matched to, may start work. */
export const mayStart = (): boolean => { const a = currentActor(); return !!a && (a.kind === "owner" || (a.kind === "user" && a.scopes.includes("work:start") && mayAct(a, "retry").ok)); };
/** Ask reads the whole Hub (its own routes are the owner's), so with more than one organisation here, or for a person held to some repositories, only the owner asks. */
const mayAsk = (sqlite: Database): boolean => { const a = currentActor(); return !!a && (a.kind === "owner" || (a.kind === "user" && (a.role === "owner" || (a.repos === null && (sqlite.query("select id from orgs limit 2").all() as unknown[]).length === 1)))); };

/** What a door brings to a mention: its record, what it writes down, and how it speaks. */
export interface MentionHub {
  db: RouteCtx["db"];
  sqlite: Database;
  act: (kind: string, target: string, result: string, traceId: string) => void;
  /** why the last question got no answer; null once one did */
  unanswered: (why: string | null) => void;
  /** how the door is named to a person who may not ask through it */
  from: string;
  /** said after "that got no answer": where the reason is read, or the reason itself and what to do */
  readAt: string | ((said: string, why: string) => string);
}
type Reply = (text: string, kind?: "say" | "answer" | "refused") => Promise<unknown>;

const askLoki = async (hub: MentionHub, m: { id: string; trace: string; text: string }, say: Reply): Promise<void> => {
  const { db, sqlite } = hub, { id, trace } = m;
  // the switch of the chat door is the leave to ask here
  const store = askStore(db);
  if (!store && !(db.$client instanceof Database)) { await say(NO_STORE_ADDRESS); return; }
  if (queueSettings(sqlite).halted) { await say(HALTED, "refused"); return; }
  const held = { ...process.env };
  setPolicy(held, policyFor(db, ownerOrg(db)));
  const refused = endpointRefusal(modelEndpoint("claude", held), held);
  if (refused !== null) { await say(refused, "refused"); return; }
  sweepAsk(db);
  if (activeCount(db) >= num(process.env.LOKI_ASK_MAX_JOBS, 2)) { await say("Too many questions are being answered right now. Ask again shortly."); return; }
  const { assistantId } = addTurn(db, createThread(db, { provider: "claude", model: null, repo: null }), maskForModel(m.text.slice(0, CLIP)));
  hub.act("ask", id, "queued", trace);
  const job = () => runAskJob(db, assistantId, {
    toolsServer: process.env.LOKI_ASK_TOOLS_SERVER || undefined, dbPath: store, bin: process.env.LOKI_ASK_BIN || undefined,
    timeoutMs: askMs(), maxUsd: num(process.env.LOKI_ASK_MAX_USD, 1),
  });
  await (hub.from === "chat" ? fromChat.run(true, job) : job());
  const done = getMessage(db, assistantId);
  if (done?.status === "done" && done.text?.trim()) {
    const full = redactSecrets(done.text);
    hub.unanswered(null); await say(full.length > CLIP ? `${full.slice(0, CLIP - CUT.length)}${CUT}` : full, "answer"); return;
  }
  // the channel gets a plain sentence; the reason is read on the Hub
  const why = redactSecrets(done?.error ?? "the model gave no text").replace(/\s+/g, " ").slice(0, 300);
  hub.unanswered(why);
  hub.act("ask", id, "failed", trace);
  const said = whyNot(done?.status ?? "", why);
  await say(`${said}${typeof hub.readAt === "string" ? hub.readAt : hub.readAt(said, why)}`, "answer");
};

/** One mention of a matched person, from any door: a yes, a start or a question. From here on every check, cap and audit row is that person's.
 *  A door without `start` only brings questions. */
export async function takeMention(hub: MentionHub, m: { id: string; trace: string; text: string }, who: Actor, reply: Reply, start?: { yes: () => Promise<void>; plan: (match: RegExpExecArray) => Promise<void>; merge?: (match: RegExpExecArray) => Promise<void>; yesMerges?: () => boolean; /** a start that names no repository, given the words after "start" */ where?: (goal: string) => Promise<void>; /** the words of an answer; false: no question waits here, and the mention goes on as any other */ answer?: (words: string) => Promise<boolean> }): Promise<void> {
  await actorStore.run(who, async () => {
    const answer = start?.answer ? ANSWER.exec(m.text) : null;
    if (answer && await start!.answer!(answer[1]!)) return;
    const merge = start?.merge ? MERGE.exec(m.text) : null;
    // a merge and its yes are checked by the handler itself, with the test the Hub's merge route applies
    if (merge) { await start!.merge!(merge); return; }
    if (start?.yesMerges && /^yes[.!]?$/i.test(m.text) && start.yesMerges()) { await start.yes(); return; }
    const match = start ? START.exec(m.text) : null, yes = !!start && /^yes[.!]?$/i.test(m.text), starting = !!start && (!!match || yes || /^start\b/i.test(m.text));
    if (starting ? !mayStart() : !mayAsk(hub.sqlite)) {
      hub.act("refused", m.id, "role_cannot", m.trace);
      await reply(starting ? "You may not start work on this Hub, so nothing was started." : `Only the owner of this Hub may ask it questions from ${hub.from}.`, "refused");
      return;
    }
    if (yes) await start!.yes();
    else if (match) await start!.plan(match);
    else if (starting && start!.where) await start!.where(m.text.replace(/^start\b/i, "").trim());
    else if (starting) await reply("Name the repository: start owner/name and then the goal.");
    else await askLoki(hub, m, reply);
  });
}

interface Line { id: string; org_id: string; adapter: string; channel: string; thread: string; chat_user: string; person: string | null; kind: string; text: string; work: string | null; item_id: string | null; trace_id: string; at: string }

/** The one listening connection of a store, held by the first app of the process: the second app (a phone on the network) asks and reads the same one. */
interface Listening { sync: () => Promise<void>; open: () => boolean; why: () => string; again: () => void }
const LISTENING = new WeakMap<object, Listening>();

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const org = (): string => ownerOrg(db) ?? "";
  /** Why the last question got no answer; null once one did. */
  let noAnswer: string | null = null;
  const on = (): boolean => !!ctx.sqlite && switchOn(ctx.sqlite, ownerOrg(db), "chat");
  const off = (c: Context) => c.json({ error: "The chat door is off. An administrator turns it on in the Hub.", code: "off" }, 404);
  const doorOf = (adapter: string): Door | null => sql().query("select * from chat_doors where org_id = ? and adapter = ?").get(org(), adapter) as Door | null;
  /** The environment an adapter is called with: each secret read now, from the place the door names. */
  const doorEnv = (a: ChatAdapter): NodeJS.ProcessEnv => {
    const d = doorOf(a.name), env: NodeJS.ProcessEnv = { ...process.env };
    for (const [column, name] of SECRETS) {
      const value = doorKey(d?.[column] ?? `env:${name}`, name);
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    return env;
  };
  /** Where each key the adapter needs comes from: kept on this Hub, the environment, or nowhere. Never the value. */
  const keysOf = (a: ChatAdapter, d: Door | null, mode: Door["mode"]) => (a.keys ?? []).filter((k) => !k.mode || k.mode === mode).map((k) => {
    const column = SECRETS.find(([, name]) => name === k.env)![0];
    return { key: column, label: k.label, help: k.help, from: keyKept(k.env) ? "kept here" : doorKey(d?.[column] ?? `env:${k.env}`) !== undefined ? "from the environment" : "missing" };
  });
  const markOf = (a: ChatAdapter | null): "stand-in" | "real" | "not run" => (!a ? "not run" : a === standInChat ? "stand-in" : doorOf(a.name)?.real_at ? "real" : "not run");
  const act = (kind: string, target: string, result: string, traceId: string, work: string | null = null): void => {
    audit(db, { kind: `chat.${kind}`, target, result, detail: JSON.stringify({ goal: null, work, run: null, session: null, trace_id: traceId }), org: org() });
  };
  /** Stores one line; false when this line was stored before (a chat system sends again when the first answer was slow). */
  const keep = (l: Omit<Line, "work" | "item_id" | "org_id">): boolean =>
    sql().query("insert into chat_lines(id, org_id, adapter, channel, thread, chat_user, person, kind, text, work, item_id, trace_id, at) values(?,?,?,?,?,?,?,?,?,null,null,?,?) on conflict(id) do nothing")
      .run(l.id, org(), l.adapter, l.channel, l.thread, l.chat_user, l.person, l.kind, redactSecrets(l.text).slice(0, CLIP), l.trace_id, l.at).changes > 0;
  const say = async (a: ChatAdapter, m: Pick<ChatMention, "channel" | "thread">, from: string, text: string, kind: "say" | "answer" | "refused" = "say"): Promise<boolean> => {
    const clipped = redactSecrets(text).slice(0, CLIP), trace = traceOfAct(null, from);
    const id = `${from}:${kind}`, claim = `post:${id}`, scope = org();
    const sent = sql().query("select text from chat_lines where org_id = ? and adapter = ? and id = ? and channel = ? and thread = ? and chat_user = 'loki'")
      .get(scope, a.name, id, m.channel, m.thread) as { text: string } | null;
    if (sent) return sent.text === clipped;
    // Persist the claim before the remote call. A crash or a lost receipt cannot justify a second post.
    if (!fresh(a.name, claim)) return false;
    const r = await a.post({ channel: m.channel, thread: m.thread }, clipped, doorEnv(a));
    if (org() !== scope) return false;
    act("post", from, r.ok ? "posted" : r.unsure ? "unconfirmed" : "failed", trace);
    if (!r.ok) {
      if (!r.unsure) sql().query("delete from chat_seen where org_id = ? and adapter = ? and event_id = ?").run(scope, a.name, claim);
      return false;
    }
    keep({ id, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: "loki", person: null, kind, text: clipped, trace_id: trace, at: new Date().toISOString() });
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
  /** The repository a start names, when it is one of the owner organisation's; else null. */
  const ownRepo = (repo: string): boolean => { const a = currentActor(); return tenantOf(db, repo) === ownerOrg(db) && !(a && a.kind !== "owner" && a.repos !== null && !a.repos.includes(repo.toLowerCase())); };
  /** The expected cost and time of this start (routes/expected.ts). */
  const checkLine = async (repo: string, goal: string): Promise<string> => expectedFor(db, ownerOrg(db), repo, goal).text;
  const planFor = async (a: ChatAdapter, m: ChatMention, id: string, match: RegExpExecArray): Promise<void> => {
    const repo = match[1]!, goal = goalOf(match);
    if (!goal) { await say(a, m, id, "Say what to do: start owner/name and then the goal."); return; }
    if (!ownRepo(repo)) { act("refused", id, "repo_not_in_org", traceOfAct(null, id)); await say(a, m, id, "That repository is not one you may start work in, so nothing was started.", "refused"); return; }
    const no = ctx.queue ? null : hereRefusal(sql(), repo);
    if (no) { act("refused", id, "not_here", traceOfAct(null, id)); await say(a, m, id, `Nothing was started. ${no}`, "refused"); return; }
    const issue = issueOf(match);
    const what = issue ? `${ISSUE_PLAN}${issue}, from the issue's own text as it stands when the run begins.` : `Plan: start work on ${repo}: ${goal.slice(0, 500)}`;
    const posted = await say(a, m, id, `${what}\n${await checkLine(repo, goal)}\nReply yes in this thread to start. Only you can say yes.`);
    // only a start whose plan the person could read waits for a yes
    if (posted) sql().query("update chat_lines set kind = 'start' where id = ? and org_id = ?").run(id, org());
  };
  /** A start that names no repository: the only one this person may start work in is planned for, several are asked about. No word of the message picks one. */
  const planWhere = async (a: ChatAdapter, m: ChatMention, id: string, words: string): Promise<void> => {
    const repos = startRepos(sql(), db, org());
    if (!repos.length) { act("refused", id, "no_repo", traceOfAct(null, id)); await say(a, m, id, "No repository on this Hub is one you may start work in, so nothing was started.", "refused"); return; }
    if (repos.length > 1) { await say(a, m, id, `Which repository? Say it again with its name, like: start ${repos[0]!} and then the goal. You may start work in: ${repos.join(", ")}.`); return; }
    // the kept line is what a yes reads, so it names the repository from here on
    const text = redactSecrets(startLine(repos[0]!, words)).slice(0, CLIP).trim();
    sql().query("update chat_lines set text = ? where id = ? and org_id = ?").run(text, id, org());
    const match = START.exec(text);
    if (match) await planFor(a, m, id, match);
  };
  /** The newest line of this chat user in the thread, written no later than this one, that is not itself a yes. A yes acts on it or on nothing: a yes that arrives late says
   *  nothing about a line written after it. */
  const newestOf = (a: ChatAdapter, m: ChatMention): Line | null =>
    sql().query(`select * from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? and chat_user = ? and lower(rtrim(text, '.!')) != 'yes' and at <= ? order by at desc, ${rowTie(sql())} desc limit 1`)
      .get(org(), a.name, m.channel, m.thread, m.chatUser, m.at) as Line | null;
  /** The piece of work behind a pull request number of this repository, of the owner organisation; null when the Hub knows none. */
  const changeOf = (repo: string, number: string): string | null => {
    syncWork(db);
    const rows = sql().query("select w.change_id change, c.pr_url url from work_index w join changes c on c.change_id = w.change_id where (w.org_id = ? or w.org_id is null) and w.origin_repo = ? and c.pr_url like ? order by w.updated_at desc")
      .all(org(), repo, `%/${number}`) as { change: string; url: string }[];
    return rows.find((r) => r.url.toLowerCase().includes(`/${repo.toLowerCase()}/`))?.change ?? null;
  };
  const refuseMerge = async (a: ChatAdapter, m: ChatMention, id: string, code: string, text: string): Promise<void> => {
    act("refused", id, code, traceOfAct(null, id));
    await say(a, m, id, text, "refused");
  };
  /** Who may merge in chat is who may merge on the Hub's route. */
  const mayNotMerge = (): [string, string] | null => {
    const may = deliveryRole();
    if (!may.person) return ["person_only", "only a person can do this; a run, an agent or a service cannot"];
    return may.act ? null : ["role_missing", "A person who may start work on this Hub can do this."];
  };
  const offerMerge = async (a: ChatAdapter, m: ChatMention, id: string, match: RegExpExecArray): Promise<void> => {
    const no = mayNotMerge();
    if (no) { await refuseMerge(a, m, id, ...no); return; }
    const repo = match[1]!, number = match[2]!, change = ownRepo(repo) ? changeOf(repo, number) : null;
    if (!change) { await refuseMerge(a, m, id, "no_pull", NO_PULL); return; }
    const offer = await mergeDoor(ctx).offer(change, repo, org());
    if ("code" in offer) { await refuseMerge(a, m, id, offer.code, offer.say); return; }
    // the person wrote the pull request, not the Hub's id of the change
    const shown = offer.shown.replace(change, `${repo}#${number}`);
    const posted = await say(a, m, id, `${shown}\nReply yes in this thread to merge. Only you can say yes.`);
    // only a merge whose offer the person could read waits for a yes
    if (posted) sql().query("update chat_lines set kind = 'merge', text = ?, work = ? where id = ? and org_id = ?").run(`merge ${repo}#${number} @${offer.head} ${offer.receipt}`, change, id, org());
  };
  const mergePlanned = async (a: ChatAdapter, m: ChatMention, id: string, waiting: Line, kept: RegExpExecArray): Promise<void> => {
    const no = mayNotMerge();
    if (no) { await refuseMerge(a, m, id, ...no); return; }
    if (sql().query("update chat_lines set item_id = 'arming' where id = ? and org_id = ? and item_id is null").run(waiting.id, org()).changes === 0) return;
    const repo = kept[1]!, change = ownRepo(repo) ? changeOf(repo, kept[2]!) : null, by = signsAs();
    if (!change) { await refuseMerge(a, m, id, "no_pull", NO_PULL); return; }
    if (by === null) { await refuseMerge(a, m, id, "name_unusable", "Your sign-in name cannot be written in the signed record, so nothing was done. Ask an administrator for a name of letters, digits, spaces and . _ @ + -"); return; }
    const r = await mergeDoor(ctx).arm({ change, head: kept[3]!, receipt: kept[4]!, shown: "" }, repo, org(), by);
    if (!r.ok) { await refuseMerge(a, m, id, r.code ?? "refused", r.say); return; }
    act("merge", waiting.id, "armed", waiting.trace_id, change);
    await say(a, m, id, `${r.say}${askedOn(waiting, m)}`);
  };
  /** A yes that acts on a line of an earlier day says when it was asked. */
  const askedOn = (waiting: Line, m: ChatMention): string => (waiting.at.slice(0, 10) < m.at.slice(0, 10) ? ` You asked for this on ${waiting.at.slice(0, 10)}.` : "");
  /** What a yes started, in the person's own words. */
  const startedOn = (match: RegExpExecArray): string => `Started: ${goalOf(match).replace(/\s+/g, " ").slice(0, 120).replace(/[.\s]+$/, "")}.`;
  const startPlanned = async (a: ChatAdapter, m: ChatMention, id: string): Promise<void> => {
    // only the newest line: a later yes must not start or merge one it replaced
    const waiting = newestOf(a, m);
    const kept = waiting?.kind === "merge" && waiting.item_id === null ? KEPT_MERGE.exec(waiting.text) : null;
    if (kept) { await mergePlanned(a, m, id, waiting!, kept); return; }
    const match = waiting?.kind === "start" && waiting.item_id === null ? START.exec(waiting.text) : null;
    if (!waiting || !match) { await say(a, m, id, "Nothing of yours waits for a yes in this thread."); return; }
    // only a plan that was shown in the issue's words starts the issue itself; an older one keeps the brief it showed
    const planned = sql().query("select text from chat_lines where org_id = ? and id = ?").get(org(), `${waiting.id}:say`) as { text: string } | null;
    const issue = planned?.text.startsWith(ISSUE_PLAN) ? issueOf(match) : null;
    if (!ctx.queue) { await startHere(a, m, id, waiting, match, issue); return; }
    if (sql().query("update chat_lines set item_id = 'starting' where id = ? and item_id is null").run(waiting.id).changes === 0) return;
    const repo = match[1]!, goal = goalOf(match);
    const via = `chat:${waiting.id}`;
    const r = issue ? enqueueHubStart(sql(), { ref: issue, via }) : enqueueHubBrief(sql(), { brief: maskForModel(goal), repo, via });
    const item = r.body.item as { id: string; change_id?: string | null } | undefined;
    if (!item) {
      sql().query("update chat_lines set item_id = null where id = ?").run(waiting.id);
      act("refused", waiting.id, "not_queued", waiting.trace_id);
      await say(a, m, id, `Nothing was started: ${String(r.body.error ?? "the queue refused it")}`, "refused");
      return;
    }
    const work = item.change_id ?? item.id;
    act("start", waiting.id, "queued", waiting.trace_id, work);
    await say(a, m, id, `${startedOn(match)} The work is queued in the Hub.${askedOn(waiting, m)}`);
    tie(a, m, waiting.id, work, item.id);
  };
  /** The lines of the thread belong to the work they led to. */
  const tie = (a: ChatAdapter, m: Pick<ChatMention, "channel" | "thread">, waiting: string, work: string, item: string): void => {
    sql().query("update chat_lines set work = ?, item_id = ? where org_id = ? and adapter = ? and channel = ? and thread = ? and (id = ? or (item_id is null and kind not in ('start', 'merge')))").run(work, item, org(), a.name, m.channel, m.thread, waiting);
  };
  const pageOf = (work: string): string => (ctx.publicUrl ? `${ctx.publicUrl.replace(/\/+$/, "")}/#work/${encodeURIComponent(work)}` : `${work} on the Work page of the Hub`);
  /** A yes with the queue off: the work starts on this machine by the Start form's own road (routes/start.ts). The line is claimed with the name of its work, which is
   *  made from the line, so a second yes claims nothing and a stop of this Hub at any moment leaves a name to look for (sayEnds). */
  const startHere = async (a: ChatAdapter, m: ChatMention, id: string, waiting: Line, match: RegExpExecArray, issue: string | null): Promise<void> => {
    const road = startsHere(sql()), work = hereWork(waiting.id);
    if (!road) { await say(a, m, id, NO_ROAD, "refused"); return; }
    if (sql().query("update chat_lines set item_id = ?, work = ? where id = ? and org_id = ? and item_id is null").run(work, work, waiting.id, org()).changes === 0) return;
    const r = await road.start({ work, repo: match[1]!, at: waiting.at, goal: goalOf(match), trace: waiting.trace_id, ...(issue ? { issue } : {}) });
    if (!r.ok) {
      sql().query("update chat_lines set item_id = null, work = null where id = ? and org_id = ? and item_id = ?").run(waiting.id, org(), work);
      act("refused", waiting.id, "not_started", waiting.trace_id);
      await say(a, m, id, `Nothing was started: ${r.error}`, "refused");
      return;
    }
    act("start", waiting.id, "started", waiting.trace_id, work);
    await say(a, m, id, `${startedOn(match)}${askedOn(waiting, m)} It runs on the computer that runs this Hub: ${pageOf(work)}`);
    tie(a, m, waiting.id, work, work);
  };
  /** Work started from a thread, here or through the queue, says there how it ended, once, and once that it was merged. A post that fails is tried again after a growing pause, five times in all. */
  const tries = new Map<string, { n: number; next: number }>();
  let ending = false;
  /** An older end is old news: a queued line gets no post. */
  const NEWS_MS = 7 * 86_400_000, MERGE_NEWS_MS = 30 * 86_400_000; // a merge waits for a person, so its line is looked for longer after the end was said
  const isNews = (ended: string | null): boolean => ended !== null && Date.now() - Date.parse(ended) <= NEWS_MS;
  const due = (key: string): boolean => {
    const t = tries.get(key);
    return !t || (t.n < 5 && Date.now() >= t.next);
  };
  const tell = async (a: ChatAdapter, l: Line, key: string, text: string): Promise<void> => {
    const n = tries.get(key)?.n ?? 0;
    // each try is taken in the store first, so two Hubs on one store post it once; the day lets a restarted Hub try again later
    if (fresh(a.name, `${key}:${new Date().toISOString().slice(0, 10)}:${n}`) && await say(a, l, key, text)) {
      tries.delete(key);
      tie(a, l, l.id, l.work!, l.item_id!);
      return;
    }
    tries.set(key, { n: n + 1, next: Date.now() + 30_000 * 2 ** n });
  };
  const askKey = (asks: NonNullable<WorkEnd["asks"]>): string => `:ask:${createHash("sha256").update(`${asks.source}/${asks.run}\n${asks.question}`).digest("hex").slice(0, 12)}`;
  /** A question waiting on a person is said in its thread. The separate post claim keeps uncertain sends from repeating. */
  const tellAsk = async (a: ChatAdapter, l: Line, asks: NonNullable<WorkEnd["asks"]>): Promise<void> => {
    const key = `${l.id}${askKey(asks)}`;
    if (!on() || !due(key) || !fresh(a.name, key)) return;
    const base = ctx.publicUrl?.replace(/\/+$/, "");
    const where = base ? questionLink(`${base}/#needs/answer`, asks.source, asks.run) : "the Needs you page of the Hub";
    if (await say(a, l, key, `${askSay(asks)} To answer here, mention me and write: answer, then your words. Or on the Hub: ${where}`)) {
      tries.delete(key);
      tie(a, l, l.id, l.work!, l.item_id!);
      return;
    }
    sql().query("delete from chat_seen where org_id = ? and adapter = ? and event_id = ?").run(org(), a.name, key);
    const n = tries.get(key)?.n ?? 0;
    tries.set(key, { n: n + 1, next: Date.now() + 30_000 * 2 ** n });
  };
  const sayEnds = async (): Promise<void> => {
    const a = configured(), road = startsHere(sql());
    if (ending || !a || !on()) return;
    ending = true;
    try {
      const open = sql().query("select * from chat_lines l where l.org_id = ? and l.adapter = ? and l.kind = 'start' and l.work is not null and l.item_id is not null and l.item_id != 'starting' and not exists (select 1 from chat_lines e where e.org_id = l.org_id and e.id = l.id || ':end:say')").all(org(), a.name) as Line[];
      // an end that was itself the merge is not told a second time; an end said long ago has no merge left to tell
      const unmerged = sql().query("select l.* from chat_lines l join chat_lines e on e.org_id = l.org_id and e.id = l.id || ':end:say' where l.org_id = ? and l.adapter = ? and l.kind = 'start' and l.work is not null and l.item_id is not null and e.at >= ? and e.text not like 'The work ended: merged.%' and not exists (select 1 from chat_lines g where g.org_id = l.org_id and g.id = l.id || ':merged:say')")
        .all(org(), a.name, new Date(Date.now() - MERGE_NEWS_MS).toISOString()) as Line[];
      // a question said in a thread is closed there once the work stops waiting on it, however it was answered
      const asked = sql().query("select l.*, e.id ask_id from chat_lines e join chat_lines l on l.org_id = e.org_id and e.id like l.id || ':ask:%:say' where l.org_id = ? and l.adapter = ? and l.kind = 'start' and l.work is not null and e.id not like '%:closed:say' and e.at >= ? and not exists (select 1 from chat_lines c where c.org_id = e.org_id and c.id = substr(e.id, 1, length(e.id) - 4) || ':closed:say') and not exists (select 1 from chat_seen s where s.org_id = e.org_id and s.adapter = e.adapter and s.event_id = 'post:' || substr(e.id, 1, length(e.id) - 4) || ':closed:say')")
        .all(org(), a.name, followSince(a.name)) as (Line & { ask_id: string })[];
      // a merge a yes armed here says in its thread that it went in; a thread whose start says that already is not told twice
      const armed = sql().query("select l.* from chat_lines l where l.org_id = ? and l.adapter = ? and l.kind = 'merge' and l.work is not null and l.at >= ? and exists (select 1 from actions x where x.org_id = l.org_id and x.kind = 'chat.merge' and x.target = l.id and x.result = 'armed') and not exists (select 1 from chat_lines g where g.org_id = l.org_id and g.id = l.id || ':merged:say') and not exists (select 1 from chat_lines s where s.org_id = l.org_id and s.adapter = l.adapter and s.channel = l.channel and s.thread = l.thread and s.kind = 'start' and s.work = l.work)")
        .all(org(), a.name, followSince(a.name)) as Line[];
      if (asked.length || armed.length || unmerged.length || open.some((l) => !l.item_id!.startsWith("here-"))) syncWork(db);
      for (const l of asked) {
        const key = l.ask_id.slice(0, -":say".length);
        const now = workEndSay(sql(), org(), l.work!)?.asks;
        if ((now && key.endsWith(askKey(now)) && !answerStands(db, now.source, now.run)) || !due(key)) continue;
        if (await say(a, l, `${key}:closed`, "Loki is no longer waiting on the question above, so no answer is needed here.")) { tries.delete(key); tie(a, l, l.id, l.work!, l.item_id!); continue; }
        const n = tries.get(key)?.n ?? 0;
        tries.set(key, { n: n + 1, next: Date.now() + 30_000 * 2 ** n });
      }
      for (const l of open) {
        const key = `${l.id}:end`;
        let how: string | null = null;
        if (l.item_id!.startsWith("here-")) {
          const match = START.exec(l.text);
          if (road && match) how = await road.ended({ work: l.item_id!, repo: match[1]!, at: l.at });
          const asks = how === null ? null : workEndSay(sql(), org(), l.work!)?.asks;
          if (asks) { await tellAsk(a, l, asks); continue; }
        } else {
          const end = workEndSay(sql(), org(), l.work!);
          if (end && isNews(end.ended) && !endedBefore(end, l.at)) {
            if (end.asks) { await tellAsk(a, l, end.asks); continue; }
            how = end.say;
          }
        }
        if (!due(key)) continue;
        if (how !== null) await tell(a, l, key, `${how} ${pageOf(l.work!)}`);
      }
      for (const l of [...unmerged, ...armed]) {
        const key = `${l.id}:merged`;
        if (!due(key)) continue;
        const end = workEndSay(sql(), org(), l.work!);
        if (!end?.merged) continue;
        const pr = /Pull request: (\S+)/.exec(end.say)?.[1];
        await tell(a, l, key, `Merged.${pr ? ` Pull request: ${pr}` : ""} ${pageOf(l.work!)}`);
      }
    } finally { ending = false; }
  };

  /** An answer in the thread of the work that is stopped on a question. The person's right is read now, and nobody else's words are ever said here. */
  const answerHere = async (a: ChatAdapter, m: ChatMention, id: string, userId: string, words: string): Promise<boolean> => {
    const lines = sql().query("select distinct work from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? and kind = 'start' and work is not null").all(org(), a.name, m.channel, m.thread) as { work: string }[];
    if (!lines.length) return false;
    syncWork(db);
    // a question somebody has answered already leaves the waiting work, but a second person who answers it must hear what becomes of their answer
    const answeredAsk = (work: string): WorkEnd["asks"] => {
      const at = sql().query("select latest_source source, latest_run run from work_index where org_id = ? and change_id = ? and bucket not in ('delivered', 'history') order by updated_at desc limit 1").get(org(), work) as { source: string; run: string } | null;
      return at && answerStands(db, at.source, at.run) ? askedOf(db, at.source, at.run) : null;
    };
    const waiting = new Map<string, NonNullable<WorkEnd["asks"]> & { work: string }>();
    for (const { work } of lines) {
      const asks = workEndSay(sql(), org(), work)?.asks ?? answeredAsk(work);
      if (asks) waiting.set(`${asks.source}/${asks.run}`, { ...asks, work });
    }
    const [asks, second] = [...waiting.values()];
    if (!asks) return false;
    const base = ctx.publicUrl?.replace(/\/+$/, "");
    const linkTo = (source: string, run: string): string => (base ? questionLink(`${base}/#needs/answer`, source, run) : "the Needs you page of the Hub");
    if (second) { await say(a, m, id, `More than one question waits in this thread. Answer on the Hub: ${base ? `${base}/#needs/answer` : "the Needs you page of the Hub"}`); return true; }
    const { source, run, work } = asks, trace = traceOfAct(null, id);
    const refuse = async (code: string, text: string): Promise<true> => {
      act("refused", id, code, trace, work);
      await say(a, m, id, text, "refused");
      return true;
    };
    const who = actorOf(userId);
    if (!who || !mayAct(who, "answer").ok || !who.scopes.includes("runs:write") || !runInOrg(db, source, run, who, true)) return refuse("may_not_answer", "You may not answer Loki's questions on this Hub, so nothing was answered.");
    if (queueSettings(sql()).halted) return refuse("halted", HALTED);
    if (stoppedFor(sql(), { org: org(), run })) return refuse("stopped", "This work is stopped, so nothing was answered. Answer again after a person lifts the stop.");
    // the run may have gone on and stopped on another question since the person read this thread: an answer counts only for a question said here
    const said = sql().query("select id from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? and kind = 'say' and id like ? limit 1").get(org(), a.name, m.channel, m.thread, `%${askKey(asks)}:say`) as { id: string } | null;
    if (!said) return refuse("not_asked_here", `The question Loki waits on now was not asked in this thread, so nothing was answered. Read it and answer on the Hub: ${linkTo(source, run)}`);
    const bad = badAnswer(source, run, words, false);
    if (bad) return refuse("bad_answer", `Your answer was not kept: ${bad.body.error}.`);
    if (!ctx.queue && !sql().query("select 1 from local_repos where source_id = ?").get(source)) return refuse("source_not_local", `This run is not on the computer that runs this Hub, so nothing was answered. Answer it where it runs.`);
    const deps = { db, sqlite: sql(), answerDir: ctx.answerDir ?? defaultAnswerDir() };
    const at = askedOf(db, source, run) ?? { source, run, question: asks.question };
    const TOO_LATE = "The run has taken an answer already. Yours came too late.";
    if (unnamedAnswer(deps, at)) return refuse("answer_exists", TOO_LATE);
    const by = { by: who.label, from: "chat" as const };
    const { status, body } = await giveAnswer(deps, at, { by: who.label, answer: words, decide: false }, by, {
      origin: runDetail(db, source, run)?.origin_repo ?? null, queue: !!ctx.queue, goOn: (s, r) => continueHere(sql(), s, r, who),
    });
    act("answer", id, String(status), trace, work);
    audit(db, { kind: "run.answer", target: `${source}/${run}`.slice(0, 300), result: String(status), detail: `by ${by.by} from ${by.from}`, org: org() });
    // the Hub's error text of a conflict holds the other person's words, so a thread hears a sentence chosen by its code
    const code = body.code, stopped = body.resume_error ?? body.queue_error;
    const heard = code === "answers_conflict" || code === "answer_chosen" ? `Somebody else answered differently. The run waits until one answer is chosen on the Hub: ${linkTo(source, run)}`
      : code === "answer_taken" ? TOO_LATE
        : status !== 200 ? `Your answer was not kept: ${String(body.error)}.`
          : body.resumed === true || body.queued ? "Thank you. Loki goes on with that answer."
            : `Your answer is kept, but the run did not go on: ${typeof stopped === "string" ? stopped : "this Hub cannot start it here. Resume it where it runs"}`;
    // the person who answered here has heard what became of it, so the question is not closed a second time
    if (status === 200) fresh(a.name, `post:${said.id.slice(0, -":say".length)}:closed:say`);
    await say(a, m, id, heard);
    return true;
  };

  const handle = async (a: ChatAdapter, m: ChatMention): Promise<void> => {
    // the bot's own words never come back in as a question
    if (doorOf(a.name)?.bot_id === m.chatUser) return;
    const id = `chl_${createHash("sha256").update(JSON.stringify([a.name, m.channel, m.thread, m.chatUser, m.at, m.text])).digest("hex").slice(0, 24)}`;
    const trace = traceOfAct(null, id);
    const yes = /^yes[.!]?$/i.test(m.text), starting = yes || MERGE.test(m.text) || START.test(m.text) || /^start\b/i.test(m.text);
    // a yes people say to each other, in a thread Loki has no line in, is not for Loki and is not kept
    if (yes && !sql().query("select id from chat_lines where org_id = ? and adapter = ? and channel = ? and thread = ? limit 1").get(org(), a.name, m.channel, m.thread)) return;
    const isPublic = m.isPublic || (await a.publicChannel?.(m.channel, doorEnv(a))) === true;
    if (!isPublic) {
      // nothing said outside a public channel is kept
      act("refused", id, "not_public", trace);
      await a.post({ channel: m.channel, thread: m.thread }, "I answer only in public channels.", doorEnv(a));
      return;
    }
    const person = (sql().query("select person from chat_people where org_id = ? and adapter = ? and chat_user = ?").get(org(), a.name, m.chatUser) as { person: string } | null)?.person ?? null;
    const who = person ? actorOf(person) : null;
    if (!keep({ id, adapter: a.name, channel: m.channel, thread: m.thread, chat_user: m.chatUser, person, kind: starting ? "say" : "ask", text: m.text, trace_id: trace, at: m.at })) return;
    if (!who) {
      act("refused", id, "unmatched", trace);
      await say(a, m, id, "You are not matched to a person on this Hub, so nothing was asked or started. An administrator can match you under Settings, with your chat user id " + m.chatUser + ".", "refused");
      return;
    }
    // from here on every check, cap and audit row is that person's
    const hub: MentionHub = { db, sqlite: sql(), act: (kind, target, result, traceId) => act(kind, target, result, traceId), unanswered: (why) => { noAnswer = why; }, from: "chat", readAt: " The Hub shows the reason in Settings, Connections, Chat." };
    await takeMention(hub, { id, trace, text: m.text }, who, (text, kind) => say(a, m, id, text, kind), { yes: () => startPlanned(a, m, id), plan: (match) => planFor(a, m, id, match), merge: (match) => offerMerge(a, m, id, match), yesMerges: () => newestOf(a, m)?.kind === "merge", where: (words) => planWhere(a, m, id, words), answer: (words) => answerHere(a, m, id, who.userId!, words) });
  };
  /** Records an event before anything is done with it; false for one already seen, however it came in. */
  const claim = (adapter: string, eventId: string): boolean =>
    sql().query("insert into chat_seen(org_id, adapter, event_id, at) values(?,?,?,?) on conflict do nothing").run(org(), adapter, eventId, new Date().toISOString()).changes > 0;
  // the first event or post of an adapter leaves a mark: a question or a merge from before it gets no later word, so an upgrade posts nothing old into a channel
  const fresh = (adapter: string, eventId: string): boolean => { claim(adapter, "followups-since"); return claim(adapter, eventId); };
  const followSince = (adapter: string): string => {
    claim(adapter, "followups-since");
    const marked = (sql().query("select at from chat_seen where org_id = ? and adapter = ? and event_id = 'followups-since'").get(org(), adapter) as { at: string }).at;
    const cutoff = new Date(Date.now() - MERGE_NEWS_MS).toISOString();
    return marked > cutoff ? marked : cutoff;
  };
  const eventIdOf = (raw: string): string => {
    try { const id = (JSON.parse(raw) as { event_id?: unknown } | null)?.event_id; if (typeof id === "string" && id) return id.slice(0, 200); } catch { /* not JSON: named by its bytes */ }
    return createHash("sha256").update(raw).digest("hex");
  };
  /** One event of either road: recorded, read, and worked on behind the answer. */
  const take = (a: ChatAdapter, raw: string, eventId: string): void => {
    const m = a.read(raw);
    // the other messages of a channel are not for Loki, and nothing of them is kept
    if (!m || "challenge" in m || !fresh(a.name, eventId)) return;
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

  // The listening connection lives while the switch is on and a socket door is stored; saving the door opens it again. The switch is another route's, so it is looked at again on a timer.
  let closed = false;
  let listening: { key: string; stop(): void } | null = null, failed: { key: string; at: number; why: string } | null = null, syncing: Promise<void> | null = null;
  const own: Listening = { sync: () => (syncing ??= syncOnce().finally(() => { syncing = null; })), open: () => listening !== null, why: () => failed?.why ?? "", again: () => { failed = null; } };
  if (ctx.sqlite && !ctx.far) LISTENING.set(ctx.sqlite, own);
  // one connection for one store: the second app of a process shares it
  const line = (): Listening | null => (ctx.far ? LISTENING.get(ctx.sqlite!) ?? null : own);
  const sync = async (): Promise<void> => { await line()?.sync(); };
  const syncOnce = async (): Promise<void> => {
    if (closed) return;
    const a = configured(), d = a ? doorOf(a.name) : null;
    const key = a?.listen && d?.mode === "socket" && on() ? JSON.stringify([a.name, d.signing_ref, d.token_ref, d.app_token_ref, d.at]) : null;
    if (listening && listening.key !== key) { listening.stop(); listening = null; }
    if (!key || !a?.listen || listening || (failed?.key === key && Date.now() - failed.at < RETRY_MS)) return;
    const lacks = keysOf(a, d, "socket").filter((k) => k.from === "missing");
    if (lacks.length) { failed = { key, at: Date.now(), why: "" }; return; } // the page names what is missing
    try {
      const l = await a.listen(doorEnv(a), async (raw, eventId) => { if (!closed && on()) take(a, raw, eventId); });
      if (closed) { l.stop(); return; }
      listening = { key, stop: () => l.stop() };
      failed = null;
    } catch (e) {
      failed = { key, at: Date.now(), why: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300) };
      background("the chat listening connection", e);
    }
  };
  if (ctx.sqlite && !ctx.far) {
    const timer = setInterval(() => {
      // a closed database ends the loop, and the connection with it
      void sync().catch(() => { clearInterval(timer); listening?.stop(); });
      void sayEnds().catch((e: unknown) => background("how work asked for in chat ended", e));
    }, SYNC_MS);
    timer.unref?.();
    ctx.onClose?.(() => {
      closed = true;
      clearInterval(timer);
      LISTENING.delete(ctx.sqlite!);
      listening?.stop();
      listening = null;
    });
  }

  /** The gate of every other chat route: the switch, then the organisation this slice serves. */
  const gate = (c: Context): Response | null => {
    if (!on()) return off(c);
    const who = currentActor();
    return who && who.kind !== "owner" && who.orgId !== org() ? c.json({ error: "The chat door serves the organisation that owns this Hub.", code: "not_owner_org" }, 403) : null;
  };
  const person = (c: Context): Response | null => (currentActor()?.kind === "service" ? c.json({ error: "A person does this. An agent or a service cannot.", code: "person_only" }, 403) : null);

  /** The Talk lines that led to this work, held to the caller's organisation: what the person asked, the plan they said yes to, that it started and how it ended.
   *  Whoever may see the work sees these; the rest of the thread is the person's own. They need no chat door. */
  const talkLines = (work: string) => {
    if (!ctx.sqlite || !work) return [];
    const a = currentActor(), mine = a && a.kind !== "owner" ? a.orgId : org();
    type Said = { id: string; by_: string; text: string; at: string; person: string; thread: string };
    const lines = "select l.id id, l.by by_, l.text text, l.at at, t.person person, l.thread_id thread from talk_lines l join talk_threads t on t.id = l.thread_id and t.org_id = l.org_id where l.org_id = ?";
    const plans = sql().query(`${lines} and l.waits is not null and (l.item_id in (select id from queue_items where id = ? or change_id = ? or change_id in (select change_id from work_index where id = ?)) or (l.item_id like 'here-%' and (l.item_id = ? or l.item_id in (select change_id from work_index where org_id = l.org_id and id = ?)))) order by l.at, l.id`).all(mine, work, work, work, work, work) as Said[];
    const rows = plans.flatMap((p) => {
      const near = (where: string, order: "asc" | "desc"): Said[] => sql().query(`${lines} and l.thread_id = ? and ${where} order by l.at ${order}, l.id ${order} limit 1`).all(mine, p.thread, p.at) as Said[];
      return [...near("l.by = 'person' and l.at <= ?", "desc"), p, ...near("l.by = 'loki' and l.text like 'Started. %' and l.at >= ?", "asc"), ...(sql().query(`${lines} and l.id = ?`).all(mine, `tl_end_${p.id}`) as Said[])];
    });
    return rows.map((l) => ({ id: l.id, who: l.by_ === "loki" ? "Loki" : l.person, person: l.by_ === "loki" ? null : l.person, kind: l.by_ === "loki" ? "say" : "ask", text: l.text, at: l.at }));
  };
  app.get("/v1/chat/thread", (c) => {
    const talk = talkLines(c.req.query("work") ?? "");
    const g = gate(c);
    if (g) return talk.length ? c.json({ lines: talk, say: `${talk.length} lines from Talk.`, mark: "real", can: {} }) : g;
    const work = c.req.query("work") ?? "";
    if (!work) return c.json({ error: "name the work" }, 400);
    const rows = sql().query(`select * from chat_lines where org_id = ? and (adapter, channel, thread) in (select adapter, channel, thread from chat_lines where org_id = ? and (work = ? or item_id = ? or work in (select change_id from work_index where id = ?))) order by at, id`)
      .all(org(), org(), work, work, work) as Line[];
    return c.json({
      lines: [...rows.map((l) => ({ id: l.id, who: l.chat_user === "loki" ? doorOf(l.adapter)?.bot_name ?? "Loki" : l.person ?? l.chat_user, person: l.person, kind: l.kind, text: l.text, at: l.at })), ...talk],
      say: rows.length ? `${rows.length} lines from the chat thread.` : talk.length ? `${talk.length} lines from Talk.` : "This work was not asked for in chat.",
      mark: rows.length ? markOf(ADAPTERS.find((a) => a.name === rows[0]!.adapter) ?? null) : talk.length ? "real" : "not run",
      can: {},
    });
  });

  const peopleAnswer = (c: Context) => {
    const a = configured();
    const people = sql().query("select adapter, chat_user, person, by, at from chat_people where org_id = ? order by adapter, chat_user").all(org());
    const change = mayAct(currentActor(), "publish").ok;
    const members = change ? (sql().query("select u.id id, u.name name, u.email email from memberships m join users u on u.id = m.user_id where m.org_id = ? order by case when m.role = 'owner' then 0 else 1 end, u.id").all(org()) as { id: string; name: string | null; email: string | null }[]).map((u) => ({ id: u.id, label: u.name ?? u.email ?? u.id })) : [];
    return c.json({ people, members, adapter: a?.name ?? null, say: `${people.length} chat user${people.length === 1 ? " is" : "s are"} matched. ${RULE}`, mark: markOf(a), can: { change } });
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
      const badUser = method === "put" ? ADAPTERS.find((a) => a.name === adapter)?.badUser?.(user) : null;
      if (badUser) return c.json({ error: badUser, code: "bad_chat_user" }, 400);
      if (method === "put" && name === null) return c.json({ error: "No one person of this organisation has that id, email or name.", code: "no_person" }, 400);
      if (method === "put") sql().query("insert into chat_people(org_id, adapter, chat_user, person, by, at) values(?,?,?,?,?,?) on conflict(org_id, adapter, chat_user) do update set person = excluded.person, by = excluded.by, at = excluded.at").run(org(), adapter, user, name, actorLabel(), new Date().toISOString());
      // a removal that removed nothing is said as such: a mistyped id must not read as a person who lost their access
      else if (sql().query("delete from chat_people where org_id = ? and adapter = ? and chat_user = ?").run(org(), adapter, user).changes === 0)
        return c.json({ error: "No person is matched to that chat user, so nothing was removed.", code: "not_matched" }, 404);
      act(method === "put" ? "match" : "unmatch", user, "ok", traceOfAct(null, `chat-people:${adapter}:${user}`));
      return peopleAnswer(c);
    });
  }

  const doorAnswer = (c: Context) => {
    const a = configured(), d = a ? doorOf(a.name) : null;
    // the chat system sends to an https address only
    const mode = d?.mode ?? "socket", at = hubAddress(ctx, c), open = !at.here && at.url.startsWith("https://") && !onlyNear(at.url) ? at.url.replace(/\/+$/, "") : null;
    const refs = Object.fromEntries(SECRETS.map(([column, name]) => [column, d?.[column] ?? `env:${name}`])) as Record<(typeof SECRETS)[number][0], string>;
    const mark = a === standInChat && d?.last_test ? "stand-in" : d?.real_at ? `real, tested ${d.real_at.slice(0, 10)}` : "not connected yet";
    const keys = a ? keysOf(a, d, mode) : [], missing = keys.filter((k) => k.from === "missing").map((k) => k.label);
    const matched = a ? (sql().query("select count(*) n from chat_people where org_id = ? and adapter = ?").get(org(), a.name) as { n: number }).n : 0;
    const next = !a ? "LOKI_CHAT_ADAPTER names no chat adapter of this Hub."
      : mode === "signed" && !open ? "This Hub has no public https address, so nothing can reach it in signed mode. Choose Socket."
        : missing.length ? `Next: follow steps 1 to 4. Missing: ${missing.join(", ")}.`
          : line()?.why() ? `The keys are here, but the listening connection could not be opened: ${line()!.why()}. Look at steps 3 and 4 again.`
            : !d?.bot_name ? "The keys are here. Next: step 5, press Test."
              : matched === 0 ? `Connected as ${d.bot_name}. Next: step 6, match your chat user.`
                : `Connected as ${d.bot_name}. Invite the bot to a public channel (step 7) and ask it something.`;
    return c.json({
      adapter: a?.name ?? "", mode, ...refs, keys, bot_name: d?.bot_name ?? null, address: mode === "signed" && open ? `${open}/v1/chat/in/${a?.name ?? "slack"}` : null,
      manifest: a?.manifest?.(open, mode) ?? "", setup_url: a?.setupUrl ?? null, steps: a?.steps?.(mode) ?? [], last_test: d?.last_test ?? null, mark,
      say: `${next}${noAnswer ? ` The last question got no answer: ${noAnswer}.` : ""}`,
      can: { change: mayAct(currentActor(), "publish").ok, keys: hubOwner(sql()) },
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
    if (!hubOwner(sql()) && SECRETS.some(([column], i) => refs[i] !== (have?.[column] ?? null))) return c.json({ error: "Only the owner of this Hub names one of its secrets.", code: "owner_only" }, 403);
    sql().query(`insert into chat_doors(org_id, adapter, mode, signing_ref, token_ref, app_token_ref, bot_name, bot_id, last_test, real_at, by, at) values(?,?,?,?,?,?,null,null,null,null,?,?)
      on conflict(org_id, adapter) do update set mode = excluded.mode, signing_ref = excluded.signing_ref, token_ref = excluded.token_ref, app_token_ref = excluded.app_token_ref, bot_name = null, bot_id = null, last_test = null, real_at = null, by = excluded.by, at = excluded.at`)
      .run(org(), a.name, mode, refs[0]!, refs[1]!, refs[2]!, actorLabel(), new Date().toISOString());
    line()?.again();
    act("door", a.name, "ok", traceOfAct(null, `chat-door:${a.name}`));
    await sync();
    return doorAnswer(c);
  });

  for (const method of ["put", "delete"] as const) {
    app[method]("/v1/chat/door/key/:key", async (c) => {
      const g = gate(c) ?? person(c) ?? keyGate(ctx, c);
      if (g) return g;
      const a = configured(), slot = SECRETS.find(([column]) => column === c.req.param("key")), k = a?.keys?.find((x) => x.env === slot?.[1]);
      if (!a || !slot || !k) return c.json({ error: "the chat door has no such key" }, 404);
      let value: string | null = null;
      if (method === "put") {
        const got = keyValue(((await c.req.json().catch(() => null)) as { value?: unknown } | null)?.value);
        if ("no" in got) return c.json({ error: got.no, code: "bad_key" }, 400);
        if (k.starts && !got.value.startsWith(k.starts)) return c.json({ error: `That is not the ${k.label}. ${k.help} Nothing was kept.`, code: "wrong_key" }, 400);
        value = got.value;
      }
      const no = keepKey(slot[1], value);
      if (no) return c.json({ error: no, code: "not_kept" }, 409);
      // the time is part of what the listening connection is opened for, so a new key opens it again; what an earlier key proved is gone
      const at = new Date().toISOString();
      sql().query("insert into chat_doors(org_id, adapter, mode, by, at) values(?,?,'socket',?,?) on conflict(org_id, adapter) do update set bot_name = null, bot_id = null, last_test = null, real_at = null, by = excluded.by, at = excluded.at").run(org(), a.name, actorLabel(), at);
      line()?.again();
      act(value === null ? "key.forget" : "key.keep", slot[0], "ok", traceOfAct(null, `chat-key:${slot[0]}:${at}`));
      await sync();
      return doorAnswer(c);
    });
  }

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
    line()?.again();
    const checks = [{ id: 1, name: "the chat system says who the bot is", result: who.ok ? "pass" : "fail", why }];
    // the bot token alone answers nobody: in socket mode the app level token must open the listening connection too
    const mode = doorOf(a.name)?.mode ?? "socket", lacks = keysOf(a, doorOf(a.name), mode).filter((k) => k.from === "missing").map((k) => k.label).join(", ");
    if (a.listen && line() && mode === "socket") {
      await sync();
      checks.push({ id: 2, name: "the listening connection opens", result: line()!.open() ? "pass" : "fail", why: line()!.open() ? "" : line()!.why() || (lacks ? `missing: ${lacks}` : "it did not open") });
    } else if (lacks) checks.push({ id: 2, name: "both keys are here", result: "fail", why: `missing: ${lacks}` });
    const wrong = checks.filter((x) => x.result === "fail").map((x) => x.why).join("; ");
    act("test", a.name, who.ok ? "ok" : "failed", traceOfAct(null, `chat-test:${a.name}`));
    return c.json({
      checks,
      say: wrong ? `The test did not pass: ${wrong}.` : `${standIn ? "A stand-in" : "The chat system"} answered: the bot is ${name}${line()?.open() ? ", and the listening connection is open" : ""}.`,
      mark: markOf(a), can: {},
    });
  });
}
