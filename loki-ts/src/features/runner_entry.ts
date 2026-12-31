// `loki runner listen` (#956, #957, docs/runner.md): a goal is started, answered, approved and stopped from team chat (Slack) and from one tracker (Linear).
// New file: contrib/slack_inbound.ts starts runs in its own folder and autonomy/trigger-server.py queues jobs, and neither follows a run on another machine.
// Here every start is an item on the Hub's queue for a runner, and what happens to it is read back from the Hub, so this process holds no build.
//
// Everything that comes in is untrusted. A request counts only with a valid signature, from a named person in a connected channel or team, and then its
// words are only ever one of five things: a goal (the task of a run, quoted as data in every brief), the answer to the one question that waits, a yes to
// items that wait, "stop", or nothing. No text chooses a repository, an option, a command or a person: the channel does, or the signed request does.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Cp } from "../commands/queue.ts";
import type { QuestionCard } from "../engine10/events.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel } from "../engine10/types.ts";
import { STOP_BOUND_S, type StopOrder } from "../util/run_control.ts";
import { redactSecrets } from "../util/redact.ts";
import { NEEDS_PAGE } from "../../../packages/control-plane/src/shipper/discover.ts";

export type Place = "chat" | "tracker";
interface Item { id: string; plain: string }
type Waiting = { for: "answer"; choices: string[]; decidable: boolean } | { for: "approval"; items: Item[] };
/** One thread or ticket and the work started from it. `told` is the end of the run that was last spoken of, so a run that goes on after an answer and ends
 *  again is spoken of again, once. */
interface Talk { initiator: string; tenant: string; route: string; place: string; thread: string; repo: string; item: string; source: string | null; run: string | null; told: string | null; waiting: Waiting | null; over: boolean }

export interface EntryOptions {
  from: Place;
  hub: Cp;
  /** Non-secret tracker identity. Never use a token, even as a fingerprint. */
  account?: string;
  endpoint?: string;
  warn?: (reason: string) => void;
  /** The address people open; the Hub's own when none is set. */
  page: string;
  /** Connected places and the repository each one's work is for: a Slack channel id or a Linear team key, to owner/name. */
  places: ReadonlyMap<string, string>;
  /** Who may start work, answer and stop, read again for every word so someone taken off the list stops at once; "*" is everyone in a connected place. */
  people: () => ReadonlySet<string>;
  /** Who may say yes to something that waits for a person. "*" does not count here: a yes is always from someone named. */
  approvers: ReadonlySet<string>;
  /** The name each approver id is known by (LOKI_*_APPROVERS entries written id=Full Name): a deploy target is approved by a named person only. */
  approverNames?: ReadonlyMap<string, string>;
  say: (place: string, thread: string, text: string) => Promise<void>;
  /** Where the talks are kept, so a restart of this process still knows them. */
  file: string;
}

const STOP = /^(?:stop|cancel|\/loki stop)[.!]?$/i;
const APPROVE = /^approve(?:\s+(all|\d+(?:[\s,]+\d+)*))?[.!]?$/i;
// "approve deploy <target> [to] <preview|staging|production> [<commit>]": must be tested before the plain approve. Anything after the commit is data, never read as a word.
const DEPLOY_WORD = /^approve\s+deploy\b/i;
const DEPLOY_YES = /^approve\s+deploy\s+([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+(?:to\s+)?(preview|staging|production)(?:\s+([0-9a-f]{7,40}))?[.!]?$/i;
const DECIDE = /^(?:decide|let loki decide|you decide)[.!]?$/i;
const ISSUE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
const MAX_GOAL = 8000;
const plain = (s: string): string => redactSecrets(s).replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim();

export class Entry {
  private readonly talks = new Map<string, Talk>();
  private busy: Promise<unknown> = Promise.resolve();
  private readonly route: string;
  private readonly confirmed = new WeakSet<Talk>();
  private readonly paused = new WeakMap<Talk, string>();
  private closed = false;
  constructor(private readonly o: EntryOptions) {
    const address = (url: string): string => {
      const u = new URL(url);
      return u.origin + u.pathname.replace(/\/+$/, ""); // no user info, query or fragment
    };
    this.route = createHash("sha256").update(JSON.stringify([o.from, address(o.hub.url), o.endpoint && address(o.endpoint), o.account])).digest("hex");
    try { for (const t of JSON.parse(readFileSync(o.file, "utf8")) as Talk[]) this.talks.set(this.key(t.place, t.thread), t); } catch { /* nothing started yet */ }
  }
  private key(place: string, thread: string): string { return `${place}\n${thread}`; }
  private keep(): void {
    const all = [...this.talks.values()].filter((t) => !t.over).concat([...this.talks.values()].filter((t) => t.over).slice(-500));
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    mkdirSync(dirname(this.o.file), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(tmp, this.o.file);
  }
  private who(person: string): StopOrder { return { by: `${this.o.from === "chat" ? "slack" : "linear"}:${person}`, from: this.o.from }; }
  private allowed(person: string): boolean {
    const people = this.o.people();
    return person !== "" && (people.has("*") || people.has(person));
  }
  /** Only a current participant on this exact conversation can reconfirm a signed workspace after restart.
   *  Keep a detached talk locally, so its replies never become new goals on the replacement repository. */
  private current(t: Talk, tenant?: string, participant = false): boolean {
    if (this.closed) return false;
    const why = !t.initiator || !t.route || typeof t.tenant !== "string" ? "missing original authorization"
      : t.repo !== this.o.places.get(t.place)?.toLowerCase() ? "repository connection changed"
      : t.route !== this.route ? "Hub or tracker changed"
      : !this.allowed(t.initiator) ? "initiator no longer allowed"
      : tenant !== undefined && tenant !== t.tenant ? "workspace changed"
      : (t.tenant || this.paused.has(t)) && !this.confirmed.has(t) && !participant ? "waiting for a signed reply here" : "";
    if (why) {
      this.confirmed.delete(t);
      if (this.paused.get(t) !== why) this.o.warn?.(`${this.o.from} item ${plain(t.item)} paused (${why}). Check the original Hub or docs/runner.md.`);
      this.paused.set(t, why);
      return false;
    }
    if (participant) this.confirmed.add(t);
    this.paused.delete(t);
    return true;
  }
  /** Stop queued callbacks before a replacement listener can start with different permissions. */
  close(): Promise<unknown> { this.closed = true; return this.busy; }
  private async say(place: string, thread: string, text: string): Promise<void> {
    const t = this.talks.get(this.key(place, thread));
    if (!this.closed && (!t || this.current(t))) await this.o.say(place, thread, text);
  }
  /** One thing at a time: a reply and the look at the Hub never write over each other. */
  private inTurn<T>(f: () => Promise<T>): Promise<T> {
    const next = this.busy.then(f, f);
    this.busy = next.catch(() => {});
    return next;
  }

  /** A goal, or a word in a thread that has one. `goal` false: only a reply is possible (a plain message, not a mention). */
  heard(place: string, thread: string, person: string, text: string, goal: boolean, tenant = "", readGoal?: () => Promise<string>): Promise<string> {
    return this.inTurn(async () => {
      const say = (s: string): Promise<void> => this.say(place, thread, s), t = this.talks.get(this.key(place, thread)), repo = this.o.places.get(place);
      if (this.closed || (!t && !goal)) return "ignored";
      const mayAnswer = this.allowed(person), mayApprove = APPROVE.test(text) && t?.waiting?.for === "approval" && this.o.approvers.has(person);
      if (t && !this.current(t, tenant, mayAnswer || mayApprove)) return "refused";
      if (!repo) { await say("Loki is not connected here, so nothing was started."); return "refused"; }
      if (DEPLOY_WORD.test(text)) return this.approveDeploy(place, thread, person, text, repo); // before the plain approve, and never a goal of its own
      if (!mayAnswer && !mayApprove) { // an approver need not be allowed to start work
        if (!goal && !t?.waiting && !STOP.test(text)) return "ignored"; // people talking in the thread
        await say("You are not on the list of people who may start, answer or stop Loki's work here, so nothing was done.");
        return "refused";
      }
      if (/^\/loki status$/i.test(text.trim())) {
        if (!t) return "ignored";
        await say(t.run ? `The record: ${this.link(t)}` : "Loki has it. The link follows when a runner takes it.");
        return "noted";
      }
      if (!t || (t.over && goal)) {
        if (this.o.from === "chat" && (STOP.test(text) || APPROVE.test(text) || DECIDE.test(text))) { // a word for work that is there is never a goal of its own
          await say("Nothing of Loki's waits or runs in this thread, so nothing was done. To start work, say what should be built or fixed.");
          return "noted";
        }
        return this.start(place, thread, person, readGoal ? await readGoal() : text, repo, tenant);
      }
      if (goal && this.o.from === "tracker") { // the label put on again: the ticket's text is a goal, never an answer
        await say("Loki is already working on this ticket. Comment stop to stop it.");
        return "noted";
      }
      if (STOP.test(text)) return this.stop(t, person);
      if (APPROVE.test(text) && t.waiting?.for !== "answer") return this.approve(t, person, text);
      if (t.waiting?.for === "answer") return this.answer(t, person, text);
      if (goal || t.waiting) await say(t.waiting ? "This waits for a yes: say approve all, or approve and the numbers. Say stop to stop the work." : t.over ? "That work has ended. Mention me with a new goal to start again." : "Loki is working on this. Say stop to stop it.");
      return "noted";
    });
  }

  private async start(place: string, thread: string, person: string, text: string, repo: string, tenant: string): Promise<string> {
    const say = (s: string): Promise<void> => this.say(place, thread, s), goal = text.trim(), issue = ISSUE.exec(goal), who = this.who(person);
    if (issue && issue[1]!.toLowerCase() !== repo.toLowerCase()) { await say(`This place is connected to ${repo}, so work on another repository is not started from here.`); return "refused"; }
    if (goal.length > MAX_GOAL) { await say(`That is over ${MAX_GOAL} characters. Put the detail in an issue of ${repo} and name it here.`); return "refused"; }
    const { briefRef, briefTextOk } = await import("../../../packages/control-plane/src/server/routes/queue.ts");
    if (!issue && (!briefTextOk(goal) || !/\s/.test(goal))) { await say("Say in a few words what should be built or fixed."); return "refused"; }
    const slug = repo.toLowerCase(), ref = issue ? `${slug}#${issue[2]}` : briefRef(slug, goal);
    if (this.closed || !this.allowed(person) || this.o.places.get(place)?.toLowerCase() !== slug) return "refused";
    const r = await this.call("POST", "/v1/queue/items", { kind: "start", ref, repo: slug, request: { via: this.o.from, ...who, ...(issue ? {} : { brief: goal }) } });
    const item = r?.body["item"] as { id?: string } | undefined;
    if (!r || (r.status !== 200 && r.status !== 201) || !item?.id) { await say(`It could not be started: ${plain(String(r?.body["error"] ?? "the Hub did not answer"))}`); return "failed"; }
    const t = { initiator: person, tenant, route: this.route, place, thread, repo: slug, item: item.id, source: null, run: null, told: null, waiting: null, over: false };
    this.talks.set(this.key(place, thread), t);
    this.confirmed.add(t);
    this.keep();
    await say(r.body["deduped"] ? "This is already being worked on. What happens to it is said here too." : "Loki has it. The link follows when a runner takes it.");
    return "started";
  }
  private async stop(t: Talk, person: string): Promise<string> {
    if (t.over) { await this.say(t.place, t.thread, "That work has already ended."); return "noted"; }
    if (t.waiting) { // the run has ended and only a person's word is open: there is nothing to end, and what is said here next is no answer
      t.waiting = null;
      t.over = true;
      this.keep();
      await this.say(t.place, t.thread, "Stopped. Nothing was running; what waited here is left open on the Hub, and what is done so far is kept.");
      return "stopped";
    }
    const path = t.run ? `/v1/runs/${t.source}/${t.run}/stop` : `/v1/queue/items/${t.item}/cancel`, r = await this.call("POST", path, this.who(person));
    if (r?.status !== 200) { await this.say(t.place, t.thread, `It could not be stopped: ${plain(String(r?.body["error"] ?? "the Hub did not answer"))}`); return "failed"; }
    if (!t.run) t.over = true;
    this.keep();
    await this.say(t.place, t.thread, t.run ? `Stopping. It ends within ${STOP_BOUND_S} seconds and what is done so far is kept.` : "Stopped before a runner took it.");
    return "stopped";
  }
  private async answer(t: Talk, person: string, text: string): Promise<string> {
    const w = t.waiting as Extract<Waiting, { for: "answer" }>, n = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
    if (n > 0 && w.choices.length && !w.choices[n - 1]) { await this.say(t.place, t.thread, `There are ${w.choices.length} choices. Give one of their numbers, or say it in your own words.`); return "noted"; }
    const decide = DECIDE.test(text.trim()) && w.decidable, said = w.choices[n - 1] ?? text.trim().slice(0, 4000);
    const r = await this.call("POST", `/v1/runs/${t.source}/${t.run}/answer`, { ...(decide ? { decide: true } : { answer: said }), ...this.who(person) });
    if (r?.status !== 200 || r.body["queued"] === null) { await this.say(t.place, t.thread, `The answer was not taken: ${plain(String(r?.body["error"] ?? r?.body["queue_error"] ?? "the Hub did not answer"))}`); return "failed"; }
    t.waiting = null;
    this.keep();
    if (r.body["resumed"] === false) { await this.say(t.place, t.thread, `Your answer is kept, but the run did not go on: ${plain(String(r.body["resume_error"] ?? "the Hub gave no reason"))}`); return "answered"; }
    await this.say(t.place, t.thread, decide ? "Loki decides and goes on." : "Thank you. Loki goes on with that answer.");
    return "answered";
  }
  /** A yes for one deploy target, by a named approver: the Hub records it as `loki deploy yes --via` would (POST /v1/ship/yes). Someone not on the approver list is
   *  refused with the same line as an approve, and nothing is called. */
  private async approveDeploy(place: string, thread: string, person: string, text: string, repo: string): Promise<string> {
    const say = (s: string): Promise<void> => this.say(place, thread, s);
    if (!this.o.approvers.has(person)) { await say("You are not on the list of people who may approve here, so nothing was approved."); return "refused"; }
    const name = plain(this.o.approverNames?.get(person) ?? "");
    if (!name) { await say("No approver name is set for you, so a deploy target cannot be approved from here."); return "refused"; }
    const m = DEPLOY_YES.exec(text.trim());
    if (!m) { await say("Say it as: approve deploy <target> <preview|staging|production> [commit]. Words after the target are not read, so nothing was recorded."); return "noted"; }
    const [, target, environment, commit] = m, via = `${this.o.from === "chat" ? "slack" : "linear"}:${person}`;
    const r = await this.call("POST", "/v1/ship/yes", { repo, target, environment: environment!.toLowerCase(), ...(commit ? { commit } : {}), by: name, via });
    if (r?.status !== 200) { await say(`It was not recorded: ${plain(String(r?.body["error"] ?? "the Hub did not answer"))}`); return "failed"; }
    // Without a build the yes covers the target only, and a production deploy stays refused: say so, as `loki deploy yes` does.
    const short = !commit && environment!.toLowerCase() === "production" ? ` This covers the target only (for example its database), not a build. A production deploy also needs: approve deploy ${target} production <commit>` : "";
    // the Hub's answer is the command's own: a yes from someone the target does not list opens nothing, and that is what is said
    const told = String(r.body["say"] ?? "");
    if (/opens nothing/.test(told)) { await say(plain(told)); return "noted"; }
    await say(`Recorded: ${name} says yes to ${target} in ${environment!.toLowerCase()}.${short}`);
    return "approved-deploy";
  }
  private async approve(t: Talk, person: string, text: string): Promise<string> {
    const say = (s: string): Promise<void> => this.say(t.place, t.thread, s);
    if (!this.o.approvers.has(person)) { await say("You are not on the list of people who may approve here, so nothing was approved."); return "refused"; }
    if (t.waiting?.for !== "approval") { await say("Nothing waits for a yes here."); return "noted"; }
    const items = t.waiting.items, which = APPROVE.exec(text)?.[1] ?? "";
    const picked = /^all$/i.test(which) || (which === "" && items.length === 1) ? items : which.split(/[\s,]+/).filter(Boolean).map((n) => items[Number(n) - 1]);
    if (!picked.length || picked.some((i) => !i)) { await say(`Say which: approve all, or approve and numbers from 1 to ${items.length}.`); return "noted"; }
    for (const i of picked as Item[]) {
      if (!this.current(t) || !this.o.approvers.has(person)) return "refused";
      const r = await this.call("POST", `/v1/runs/${t.source}/${t.run}/decisions`, { item: i.id, decision: "fair", ...this.who(person) });
      if (r?.status !== 200) { await say(`It was not recorded: ${plain(String(r?.body["error"] ?? "the Hub did not answer"))}`); return "failed"; }
    }
    const left = items.filter((i) => !picked.includes(i));
    t.waiting = left.length ? { for: "approval", items: left } : null;
    t.over = left.length === 0;
    this.keep();
    await say(left.length ? `Recorded. Still open:\n${numbered(left)}` : "Recorded. Everything that held it is approved; the pull request is yours to merge.");
    return "approved";
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> } | null> {
    try { return await this.o.hub.call(method, path, body); } catch { return null; }
  }

  /** Looks at every open talk once: the run's link when a runner has taken it, its question, what waits for a yes, and its end. */
  look(): Promise<void> {
    return this.inTurn(async () => {
      for (const t of this.talks.values()) if (!t.over && this.current(t)) await this.lookAt(t);
    });
  }
  private async lookAt(t: Talk): Promise<void> {
    const say = (s: string): Promise<void> => this.say(t.place, t.thread, s);
    if (!t.run) {
      const r = await this.call("GET", `/v1/queue/items/${t.item}`), view = r?.body["view"] as { run_id?: string; source_id?: string; state?: string } | undefined;
      if (r?.status !== 200 || !view || !this.current(t)) return;
      if (view.run_id && view.source_id) {
        t.run = view.run_id;
        t.source = view.source_id;
        this.keep();
        await say(`Loki is working on it: ${this.link(t)}\nSay stop here to stop it.`);
      } else if (view.state === "failed" || view.state === "cancelled") {
        t.over = true;
        this.keep();
        await say(view.state === "cancelled" ? "It was stopped before a runner took it." : `It could not run: ${plain(String((r.body["item"] as { last_error?: unknown }).last_error ?? "no reason was given"))}`);
      }
      return;
    }
    const d = (await this.call("GET", `/v1/runs/${t.source}/${t.run}`))?.body as { ended_at?: string | null; question?: QuestionCard | null; blocked_question?: string | null; display_label?: string | null; pr_url?: string | null } | undefined;
    if (!d?.ended_at || !this.current(t)) return;
    if (d.ended_at === t.told) {
      if (t.waiting?.for === "approval") await this.approvedElsewhere(t, t.waiting.items);
      return;
    }
    if (d.question && d.blocked_question) {
      t.told = d.ended_at;
      t.waiting = { for: "answer", choices: d.question.choices, decidable: d.question.decidable };
      this.keep();
      await say([`Loki needs a decision: ${plain(d.question.summary)}`, ...d.question.choices.map((c, i) => `${i + 1}. ${plain(c)}`), `Reply here with ${d.question.choices.length ? "a number or " : ""}your own words${d.question.decidable ? ", or say decide and Loki picks the safest" : ""}.`, this.waiting()].join("\n"));
      return;
    }
    const held = await this.call("GET", `/v1/runs/${t.source}/${t.run}/decisions`);
    if (held?.status !== 200 || !this.current(t)) return; // not read is not "nothing waits": told and over stay unset, so the next look asks again
    const items = held.body["decidable"] === true ? (held.body["items"] as { id: string; plain: string; decision: string | null }[]).filter((i) => i.decision !== "fair").map((i) => ({ id: i.id, plain: plain(i.plain) })) : [];
    t.told = d.ended_at;
    t.waiting = items.length ? { for: "approval", items } : null;
    t.over = items.length === 0;
    this.keep();
    const end = `${plain(labelWords(currentLabel(d.display_label ?? "It has ended")))}${d.pr_url ? `: ${d.pr_url}` : ""}\nThe record: ${this.link(t)}`;
    await say(items.length ? `${end}\nA person has to say yes to:\n${numbered(items)}\nSay approve all, or approve and the numbers.\n${this.waiting()}` : end);
  }
  /** What waited for a yes and got it on the Hub's own page is not asked for here any longer. */
  private async approvedElsewhere(t: Talk, items: readonly Item[]): Promise<void> {
    const r = await this.call("GET", `/v1/runs/${t.source}/${t.run}/decisions`);
    if (r?.status !== 200 || !this.current(t)) return;
    const fair = new Set((r.body["items"] as { id: string; decision: string | null }[]).filter((i) => i.decision === "fair").map((i) => i.id)), left = items.filter((i) => !fair.has(i.id));
    if (left.length === items.length) return;
    t.waiting = left.length ? { for: "approval", items: left } : null;
    t.over = left.length === 0;
    this.keep();
    await this.say(t.place, t.thread, left.length ? `Some of it was approved on the Hub. Still open:\n${numbered(left)}` : "Everything that held it was approved on the Hub.");
  }
  /** Said with every message that needs a person, so one page clears everything that waits (#959). */
  private waiting(): string { return `Everything waiting for you: ${this.o.page}/${NEEDS_PAGE}`; }
  private link(t: Talk): string { return `${this.o.page}/#/runs/${t.source}/${t.run}`; }
}
const numbered = (items: readonly Item[]): string => items.map((i, n) => `${n + 1}. ${i.plain}`).join("\n");

// ---- the two doors -------------------------------------------------------------------------------------------------------------------------------------

/** "C012=acme/api, C034=acme/web" as a map; a part that is not <place>=<owner/name> is left out and said once by the caller. */
export function placesOf(raw: string | undefined): { places: Map<string, string>; bad: string[] } {
  const places = new Map<string, string>(), bad: string[] = [];
  for (const part of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9_-]{1,64})=([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})$/.exec(part);
    if (m) places.set(m[1]!, m[2]!); else bad.push(part);
  }
  return { places, bad };
}
const names = (raw: string | undefined): Set<string> => new Set((raw ?? "").split(",").map((x) => x.trim().split("=")[0]!.trim()).filter(Boolean));
/** The id=Full Name entries of an approvers list; a bare id has no name. */
const approverNamesOf = (raw: string | undefined): Map<string, string> => new Map((raw ?? "").split(",").map((x) => x.trim()).filter((x) => x.includes("=")).map((x) => [x.slice(0, x.indexOf("=")).trim(), x.slice(x.indexOf("=") + 1).trim()] as [string, string]).filter(([id, n]) => id && n));

const SKEW_MS = 5 * 60_000;
/** Linear-Signature: hex HMAC-SHA256 of the raw body, and the signed body's own time within five minutes, so a captured request is not good for long (the door also takes each one once). */
export function linearSigned(secret: string, body: string, signature: string, nowMs: number = Date.now()): Record<string, unknown> | null {
  const want = createHmac("sha256", secret).update(body).digest(), got = Buffer.from(/^[0-9a-f]{64}$/i.test(signature.trim()) ? signature.trim() : "", "hex");
  if (!secret || got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let v: unknown;
  try { v = JSON.parse(body); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const at = (v as { webhookTimestamp?: unknown }).webhookTimestamp;
  return typeof at === "number" && Math.abs(nowMs - at) <= SKEW_MS ? (v as Record<string, unknown>) : null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const TICKET = /^([A-Za-z][A-Za-z0-9]{0,15})-\d{1,9}$/;

/** What a verified Linear webhook asks for: the label put on a ticket (or a ticket made with it) starts work, a comment is a word in the ticket. The
 *  person is the one Linear signed as the actor. null: nothing for Loki, its own comments included. */
export function linearWord(p: Obj, label: string): { place: string; thread: string; person: string; text: string; goal: boolean } | null {
  const data = obj(p["data"]), actor = obj(p["actor"]);
  if (p["type"] === "Comment" && p["action"] === "create") {
    const ticket = str(obj(data["issue"])["identifier"]), body = str(data["body"]), m = TICKET.exec(ticket);
    if (!m || body.includes(MARK)) return null;
    const start = /^\/loki(?: start)?\s*$/i.test(body.trim());
    return { place: m[1]!.toUpperCase(), thread: ticket.toUpperCase(), person: str(data["userId"]) || str(obj(data["user"])["id"]), text: start ? "" : body.trim(), goal: start };
  }
  if (p["type"] !== "Issue" || (p["action"] !== "create" && p["action"] !== "update")) return null;
  const ticket = str(data["identifier"]), m = TICKET.exec(ticket), mine = (Array.isArray(data["labels"]) ? data["labels"] : []).map(obj).find((l) => str(l["name"]).toLowerCase() === label.toLowerCase());
  if (!m || !mine) return null;
  if (p["action"] === "update") {
    const before = obj(p["updatedFrom"])["labelIds"];
    if (!Array.isArray(before) || before.includes(mine["id"])) return null; // another edit of a ticket that already had the label
  }
  return { place: m[1]!.toUpperCase(), thread: ticket.toUpperCase(), person: str(actor["id"]), text: "", goal: true };
}
/** The first line of every comment Loki writes, so it never answers itself. */
const MARK = "<!-- loki-";

export interface ListenOptions { fetchImpl?: typeof fetch; everyMs?: number; onReady?: (at: { url: string; look: () => Promise<void>; stop: () => void }) => void; cwd?: string }
export async function runListen(args: readonly string[], env: NodeJS.ProcessEnv = process.env, o: ListenOptions = {}): Promise<number> {
  const warn = (s: string): void => void process.stderr.write(`loki runner listen: ${s}\n`), fetchImpl = o.fetchImpl ?? fetch;
  let port = 3000, host = "127.0.0.1";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port") port = /^\d+$/.test(args[i + 1] ?? "") ? Number(args[++i]) : NaN;
    else if (args[i] === "--host") host = args[++i] ?? host;
    else { warn(`unknown argument '${args[i]}'`); return 2; }
  }
  if (!Number.isInteger(port) || port > 65535) { warn("--port needs a whole number up to 65535"); return 2; }
  const chat = env.SLACK_BOT_TOKEN && env.SLACK_SIGNING_SECRET ? { token: env.SLACK_BOT_TOKEN, secret: env.SLACK_SIGNING_SECRET } : null;
  const tracker = env.LINEAR_WEBHOOK_SECRET && env.LINEAR_API_KEY ? { secret: env.LINEAR_WEBHOOK_SECRET } : null;
  if (!chat && !tracker) { warn("set SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET for team chat, or LINEAR_API_KEY and LINEAR_WEBHOOK_SECRET for the tracker (docs/runner.md)"); return 2; }
  const { controlPlane } = await import("../commands/queue.ts"), hub = await controlPlane(env, fetchImpl);
  if (typeof hub === "string") { warn(`${hub}. Work from chat and the tracker is queued on the Hub, so it has to be there first`); return 1; }
  const pub = (env.LOKI_CONTROL_PUBLIC_URL ?? "").trim().replace(/\/+$/, ""), page = /^https?:\/\//.test(pub) ? pub : hub.url, dir = join(o.cwd ?? process.cwd(), ".loki", "runner");
  const closing = new AbortController();
  // Do not leave a listener draining an unbounded provider read after stop.
  const outbound = ((url: string, init?: RequestInit) => fetchImpl(url, { ...init, signal: AbortSignal.any([closing.signal, AbortSignal.timeout(10_000)]) })) as typeof fetch;
  const entries: Entry[] = [], routes = new Map<string, (req: Request, body: string) => Promise<Response>>();
  const connected = (what: string, raw: string | undefined, name: string): Map<string, string> => {
    const { places, bad } = placesOf(raw);
    if (bad.length) warn(`${name}: ${bad.join(", ")} is not <${what}>=<owner/name>, so it is left out`);
    if (!places.size) warn(`${name} is not set, so no ${what} is connected and everything from there is refused`);
    return places;
  };

  if (chat) {
    const s = await import("../contrib/slack_inbound.ts"), post = s.slackPoster(chat.token, outbound), seen = s.newInboundState(join(dir, "chat-seen"));
    const people = (): Set<string> => names(s.readAllowFile(env) ?? env.LOKI_SLACK_ALLOWED_USERS), inFlight = new Set<string>();
    if (!people().size) warn("LOKI_SLACK_ALLOWED_USERS is not set, so nobody may start work from chat");
    const e = new Entry({ from: "chat", hub, page, warn, places: connected("channel", env.LOKI_SLACK_CHANNELS, "LOKI_SLACK_CHANNELS"), people, approvers: names(env.LOKI_SLACK_APPROVERS), approverNames: approverNamesOf(env.LOKI_SLACK_APPROVERS), file: join(dir, "chat.json"), say: async (c, t, text) => { await post(c, t, s.slackSafe(text)); } });
    entries.push(e);
    routes.set("/slack", async (req, body) => {
      if (!s.verifySlackSignature(chat.secret, req.headers.get("x-slack-request-timestamp") ?? "", body, req.headers.get("x-slack-signature") ?? "")) return new Response("invalid signature", { status: 401 });
      let p: Obj;
      try { p = obj(JSON.parse(body)); } catch { return new Response("bad json", { status: 400 }); }
      if (p["type"] === "url_verification") return new Response(str(p["challenge"]));
      const ev = obj(p["event"]), channel = str(ev["channel"]), ts = str(ev["ts"]), thread = str(ev["thread_ts"]) || ts, mention = ev["type"] === "app_mention";
      if (p["type"] !== "event_callback" || ev["bot_id"] || ev["subtype"] || !channel || !ts || (!mention && ev["type"] !== "message")) return new Response("ignored");
      const eid = str(p["event_id"]);
      if (eid && inFlight.has(eid)) return new Response("busy", { status: 503 }); // the first copy is still being queued: Slack sends again
      if (!s.firstSeen(seen, eid, false)) return new Response("duplicate");
      const text = s.parseMention(str(ev["text"]));
      // A mention inside a thread arrives twice, as a mention and as a message: the mention is the one that counts.
      if (!text || (!mention && /<@[A-Z0-9]+/.test(str(ev["text"])))) { s.confirmSeen(seen, eid); return new Response("ignored"); }
      if (eid) inFlight.add(eid);
      try {
        await e.heard(channel, thread, str(ev["user"]), text, mention, str(p["team_id"]) || str(ev["team"]));
      } catch (x) {
        warn(`chat: ${String((x as Error)?.message ?? x)}`);
        s.forgetSeen(seen, eid);
        return new Response("not queued", { status: 503 });
      } finally { inFlight.delete(eid); }
      s.confirmSeen(seen, eid);
      return new Response("ok");
    });
  }
  if (tracker) {
    const { linearAdapter } = await import("../integrations/writeback.ts"), s = await import("../contrib/slack_inbound.ts"), seen = s.newInboundState(join(dir, "tracker-seen")), intake = await import("./tracker_intake.ts"), label = (env.LOKI_LINEAR_LABEL ?? "").trim() || "loki";
    const people = (): Set<string> => intake.steerActors(env, "linear");
    if (!people().size) warn("LOKI_LINEAR_STEER_ACTORS is not set, so nobody may start work from the tracker");
    const e = new Entry({ from: "tracker", hub, page, warn, endpoint: env.LOKI_LINEAR_URL || "https://api.linear.app/graphql", account: env.LOKI_LINEAR_ACCOUNT?.trim().toLowerCase() || "", places: connected("team", env.LOKI_LINEAR_TEAMS, "LOKI_LINEAR_TEAMS"), people, approvers: names(env.LOKI_LINEAR_APPROVERS), approverNames: approverNamesOf(env.LOKI_LINEAR_APPROVERS), file: join(dir, "tracker.json"), say: async (_team, ticket, text) => {
      const r = await linearAdapter(env, closing.signal).comment({ system: "linear", key: ticket }, `${MARK}runner -->\n${text}`);
      if (!r.ok) warn(`could not comment on ${ticket}: ${r.reason}`);
    } });
    entries.push(e);
    routes.set("/linear", async (req, body) => {
      const signature = req.headers.get("linear-signature") ?? "", p = linearSigned(tracker.secret, body, signature);
      if (!p) return new Response("invalid signature", { status: 401 });
      const w = linearWord(p, label);
      if (!w) return new Response("ignored");
      // One comment is one word, also when it is sent again (by the tracker, or by someone who captured it): a second copy must not answer the next question.
      if (!s.firstSeen(seen, (p["type"] === "Comment" && str(obj(p["data"])["id"])) || signature.trim().toLowerCase())) return new Response("duplicate");
      // Read the full ticket only for an authorized new goal, never for a detached thread.
      void e.heard(w.place, w.thread, w.person, w.text, w.goal, str(p["organizationId"]), async () => {
        const t = await intake.fetchTrackerIssue({ source: "linear", key: w.thread }, outbound, env);
        if (t.repo.toUpperCase() !== w.thread) throw new Error("Linear returned a different ticket, so nothing was started");
        return `${t.title}\n\n${t.body}`.trim();
      }).catch((x) => warn(`tracker: ${String((x as Error)?.message ?? x)}`));
      return new Response("ok");
    });
  }

  const server = Bun.serve({ hostname: host, port, maxRequestBodySize: 1_000_000, fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/health") return new Response("ok");
    const door = routes.get(path);
    if (!door) return new Response("not found", { status: 404 });
    return req.method === "POST" ? door(req, await req.text()) : new Response("method not allowed", { status: 405 });
  } });
  const look = async (): Promise<void> => { for (const e of entries) await e.look().catch((x) => warn(String((x as Error)?.message ?? x))); };
  const timer = setInterval(() => void look(), o.everyMs ?? 3000);
  process.stdout.write(`Listening on http://${host}:${server.port}${[...routes.keys()].join(" and ")}. Work goes to the Hub at ${hub.url}.\n`);
  await new Promise<void>((done) => {
    const stop = (): void => {
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.off(sig, stop);
      clearInterval(timer);
      server.stop(true);
      closing.abort();
      void Promise.all(entries.map((e) => e.close())).then(() => done());
    };
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, stop);
    o.onReady?.({ url: `http://${host}:${server.port}`, look, stop });
  });
  return 0;
}
