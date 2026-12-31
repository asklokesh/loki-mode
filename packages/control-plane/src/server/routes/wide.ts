// /v1/wide: one change in every repository it applies to, asked for, decided and followed here. New file: programs.ts owns a goal in one repository and
// campaigns.ts a sealed list for queue workers. Only a person decides here (an agent's credential, a run token and a service are refused), every answer is
// held to the repositories the caller may read, and the driver that moves a change on is started with the routes and goes on after a restart.
import type { Context } from "hono";
import { keepStartReceipt, reserveStartReceipt } from "./queue.ts";
import { byOwner, changeTry, counts, eventsSeenBy, headline, hiddenNames, isGood, reasonGroups, seenBy, summary } from "../../../../../loki-ts/src/wide/counts.ts";
import { markReady } from "../../../../../loki-ts/src/wide/local_deps.ts";
import { act as machineAct, look as machineLook, mayTell, open as openWide, undo as machineUndo } from "../../../../../loki-ts/src/wide/machine.ts";
import { allRefs, load, locked, readEvents, listRecords, WIDE_ID, type WideRef } from "../../../../../loki-ts/src/wide/record.ts";
import { ITEM_PLACES, ITEM_STATES, type ActAnswer, type AfterEnd, type Sign, type UndoLine, type WideAct, type WideEvent, type WideItem, type WidePlan, type WideRecord, type WideSummary, type Who } from "../../../../../loki-ts/src/wide/types.ts";
import { blockedBy } from "../../../../../loki-ts/src/wide/waves.ts";
import { lastReadable, signedIn } from "../../../../../loki-ts/src/knowledge/access.ts";
import { KnowledgeStore, knowledgeDir } from "../../../../../loki-ts/src/knowledge/store.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { getProvider } from "../../db/people.ts";
import { holdsOf, ownerOrg } from "../../db/tenancy.ts";
import { hubDeps, knowsAnyRepo, readExample, runDiff, startDriver, STARTS_ELSEWHERE, UNDO_OFF } from "../wide_deps.ts";
import { TASK_MAX, START_BODY_MAX } from "../spawn.ts";
import { eq } from "drizzle-orm";
import { prState } from "../../db/schema.ts";
import { prSoon, runFolderOf } from "../repos.ts";
import { runView } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import type { Need, NeedAction } from "./needs.ts";
import { mutationAllowed } from "./memory.ts";

/** can.act: this viewer may decide here. can.whole: about the whole change too (go, the way, stop), not only about repositories they are held to. can.start: this
 *  Hub starts the runs itself; why_not says why it does not. */
export type WideView = WideSummary & { needs: Need[]; can: { act: boolean; whole: boolean; start: boolean; why_not: string | null };
  /** The one line every reader gets (counts.ts headline), and who has how many (counts.ts byOwner). */
  headline: string; by_owner: ReturnType<typeof byOwner>;
  blockers?: { repo: string; needs: string[] }[] };
export interface WideList { read_at: string; wide: WideView[] }
export interface WideItems { items: WideItem[]; next: string | null }
export interface WideEvents { events: WideEvent[] }
export interface WideUndo { plan: UndoLine[] }
export interface WideDiff { repo: string; run_id: string; diff: string; cut: boolean }
export interface WideReady { marked: string[]; not: { repo: string; why: string }[] }

type Actor = ReturnType<typeof currentActor>;
/** Who asks, as far as a wide change cares: the owner of the machine (all records), or a person or service of one organisation. */
interface Seat {
  owner: boolean; org: string | null; userId: string | null; admin: boolean; start: boolean;
  /** The repositories (lower case) they are held to; null: no such limit. */
  repos: string[] | null;
  /** Set for a person, null for a service: a service reads and decides nothing. */
  person: Who | null;
}
const seatOf = (a: Actor): Seat | null => {
  if (!a || a.kind === "owner") return { owner: true, org: null, userId: null, admin: true, start: true, repos: null, person: { kind: "person", id: a?.label ?? actorLabel() } };
  if (a.orgId === "") return null; // a run token or an agent's credential belongs to no organisation
  const person = a.kind === "user" && a.userId !== null && !isAgentActor(a);
  return { owner: false, org: a.orgId, userId: a.userId, admin: a.scopes.includes("org:admin"), start: a.scopes.includes("work:start"), repos: a.repos, person: person ? { kind: "person", id: a.label } : null };
};
const readsRec = (s: Seat, rec: WideRecord): boolean => s.owner || (rec.org !== null && rec.org === s.org);
/** The asker, an admin, the owner, or a member held to some repositories (for those only). */
const actsOn = (s: Seat, rec: WideRecord): boolean => s.person !== null && (s.owner || s.admin || (s.userId !== null && rec.asker === s.userId) || s.repos !== null);
const asked = (s: Seat, rec: WideRecord): boolean => s.userId !== null && rec.asker === s.userId;
/** The repositories they may decide about; null: the whole change. The person who asked decides about all of it when all of it is theirs. */
const limitOf = (s: Seat, rec: WideRecord): string[] | null => (s.owner || s.repos === null || (asked(s, rec) && rec.items.every((i) => s.repos!.includes(i.repo.toLowerCase()))) ? null : s.repos);
const wholeOf = (s: Seat, rec: WideRecord): boolean => actsOn(s, rec) && limitOf(s, rec) === null;

/** What a signed-in person may read in the knowledge layer, as it was at the last read of each repository, kept for two seconds. A service reads nothing there. */
const readCache = new Map<string, { at: number; v: Set<string> }>();
function readableTo(ctx: RouteCtx, s: Seat): Set<string> {
  if (s.org === null || s.userId === null) return new Set();
  const key = `${s.org} ${s.userId}`, h = readCache.get(key);
  if (h && Date.now() - h.at < 2_000) return h.v;
  let v = new Set<string>();
  try {
    if (getProvider(ctx.db, s.org)) v = lastReadable(new KnowledgeStore(ctx.sqlite ?? ctx.db.$client, knowledgeDir(), s.org), { asker: signedIn(s.userId), holds: holdsOf(ctx.db, s.org, s.userId), repos: s.repos });
  } catch { v = new Set(); }
  if (readCache.size > 500) readCache.clear();
  readCache.set(key, { at: Date.now(), v });
  return v;
}
/** The repositories of this record they may be shown; null: all of them. The person who asked and an admin see every one they are not held away from; somebody held
 *  to repositories sees those; anybody else the ones they may read in the knowledge layer; a service the ones a run began in, which it can list anyway. */
function shownTo(ctx: RouteCtx, s: Seat, rec: WideRecord): string[] | null {
  if (s.owner) return null;
  if (s.repos !== null) return s.repos;
  if (s.admin || asked(s, rec)) return null;
  if (s.person === null) return rec.items.filter((i) => i.tries.some((t) => t.run_id !== null)).map((i) => i.repo.toLowerCase());
  return [...readableTo(ctx, s)];
}
/** The record as they may see it: only the repositories they may be shown, and the lines found in one only when they may read it now. */
function seenIn(ctx: RouteCtx, s: Seat, rec: WideRecord): WideRecord {
  if (s.owner) return rec;
  const can = readableTo(ctx, s), shown = shownTo(ctx, s, rec), seen = seenBy(rec, shown);
  const items = seen.items.map((i) => (i.hits.length === 0 || can.has(i.repo.toLowerCase()) ? i : { ...i, hits: [] }));
  return { ...seen, items };
}

const net = (ctx: RouteCtx): boolean => ctx.act !== ctx.app;
const open = (rec: WideRecord): boolean => rec.stage !== "done" && rec.stage !== "stopped";
const cleanItem = (i: WideItem): WideItem => ({ ...i, folder: null }); // the path of a checkout stays on this machine

const needAction = (id: NeedAction["id"], label: string, primary: boolean, path: string, body: Record<string, unknown> | null, instead: string | null): NeedAction =>
  ({ id, label, primary, method: "POST", path, body, ask: [], confirm: null, instead });

/** The one card of a wide change that waits for a person, or none. */
function cardOf(ctx: RouteCtx, seat: Seat, rec: WideRecord): Need[] {
  if (!actsOn(seat, rec) || !(rec.stage === "scope_waiting" || rec.stage === "way_waiting" || rec.stage === "held")) return [];
  const seen = seenIn(ctx, seat, rec), n = counts(seen), link = `#wide/${rec.id}`, whole = wholeOf(seat, rec), theirs = seen.held?.repos.length ?? 0;
  // somebody held to repositories gets a card only for what they can decide: an unsure one of theirs, or a hold that is all theirs
  if (!whole && !(rec.stage === "scope_waiting" ? n.unsure > 0 : rec.stage === "held" && theirs > 0 && theirs === rec.held!.repos.length)) return [];
  const elsewhere = net(ctx) ? STARTS_ELSEWHERE : null;
  const base = { id: `wide:${rec.id}`, title: rec.text.replace(/\s+/g, " ").trim().slice(0, 100), repo: null, at: rec.stage_since, link, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null };
  const look: NeedAction = { id: "continue", label: "Look at it", primary: true, method: "LINK", path: link, body: null, ask: [], confirm: null, instead: null };
  const stop = whole ? [needAction("stop", "Stop the change", false, `/v1/wide/${rec.id}/stop`, { reason: "Stopped from Needs you." }, null)] : [];
  if (rec.stage === "scope_waiting") {
    const unsure = n.unsure > 0 ? ` ${n.unsure} ${n.unsure === 1 ? "is" : "are"} not sure yet and need${n.unsure === 1 ? "s" : ""} your word.` : "";
    return [{ ...base, kind: "approval", why: `Loki found ${n.in} of ${n.read} repositories it read that need this change.${unsure} ${whole ? "Look at the list, then start it." : "Look at the list."}`, actions: [look, ...stop] }];
  }
  if (rec.stage === "way_waiting") return [{ ...base, kind: "approval", why: "The first repositories are done. Loki wrote down what they showed. Read it and approve it before the rest start.", actions: [look, ...stop] }];
  if (seen.held?.kind === "waits_merge" && !whole) return []; // nothing went wrong and it is not theirs to decide
  if (seen.held?.kind === "amount") return whole ? [{ ...base, kind: "hold", why: `${seen.held.why} Raise the amount or take it off to go on.`, actions: [look, ...stop] }] : [];
  const go = (id: NeedAction["id"], label: string, body: Record<string, unknown>): NeedAction => needAction(id, label, false, `/v1/wide/${rec.id}/go`, body, elsewhere);
  // an owner said no before more of theirs started: nothing has run there, so nothing can stand
  if (seen.held?.kind === "owner_no") return [{ ...base, kind: "hold", why: seen.held.why, actions: [go("start_again", "Send them anyway", { all: "again" }), go("leave_out", "Leave them out", { all: "leave_out" })] }];
  if (seen.held?.kind === "waits_merge") {
    // the library is verified and not merged: its dependents wait, and the person may let them go before the merge
    const waits = seen.held.waits ?? [], mine = (r: string): number => seen.items.filter((i) => i.place === "in" && (i.state === "none" || i.state === "waiting") && i.needs.some((x) => x.toLowerCase() === r.toLowerCase())).length;
    const said = waits.slice(0, 3).map((w) => `${w.repo} is verified and waits for ${w.owners.length ? w.owners.slice(0, 3).join(", ") : "its owners"} to merge it. ${mine(w.repo)} ${mine(w.repo) === 1 ? "repository depends" : "repositories depend"} on it and ${mine(w.repo) === 1 ? "starts" : "start"} after that.`);
    const more = waits.length > 3 ? ` ${waits.length - 3} more wait for a merge too.` : "";
    const others: NeedAction = { ...go("go_on", "The others can go now", { others: true }), ask: [{ name: "use_version", label: "Version to use (optional)", required: false }] };
    return [{ ...base, kind: "hold", why: `${said.join(" ")}${more}`.trim() || (seen.held.why ?? "Loki waits for a merge."), actions: [look, others, ...stop] }];
  }
  const decide = theirs === 0 ? [go("go_on", "Go on", {})] : theirs === 1
    ? [go("start_again", "Send it again", { all: "again" }), go("leave_out", "Leave it out", { all: "leave_out" }), go("accept", "Let it stand", { all: "stand" })]
    : [go("start_again", "Send them again", { all: "again" }), go("leave_out", "Leave them out", { all: "leave_out" }), go("accept", "Let them stand", { all: "stand" })];
  // under an owner's no nothing has run, so there is nothing to let stand
  const offered = seen.held?.kind === "owner_no" ? decide.filter((a) => a.id !== "accept") : decide;
  // ended wrong for the same reason: said once, with how many, so twelve of a kind read as one thing to decide
  const bad = seen.items.filter((i) => seen.held?.repos.some((r) => r.toLowerCase() === i.repo.toLowerCase()));
  const groups = reasonGroups(bad).filter((g) => g.repos.length > 1);
  const same = groups.slice(0, 3).map((g) => `${g.repos.length} of ${bad.length} did not make it for the same reason: ${g.why}`).join(". ");
  return [{ ...base, kind: "hold", why: `${seen.held?.why ?? "Loki stopped and waits for you."}${same ? ` ${same}.` : ""}`, actions: [look, ...offered, ...stop] }];
}

const listFor = (seat: Seat): WideRecord[] => {
  if (seat.owner) return allRefs().map((r) => load(r)).filter((r): r is WideRecord => r !== null);
  return seat.org === null ? [] : listRecords(seat.org);
};
/** Records are files: the lists that every Needs you, Work and Montrics read share one read for two seconds, until a decision is made. */
const listCache = new Map<string, { at: number; v: WideRecord[] }>();
const recent = (key: string, f: () => WideRecord[]): WideRecord[] => {
  const h = listCache.get(key);
  if (h && Date.now() - h.at < 2_000) return h.v;
  const v = f();
  listCache.set(key, { at: Date.now(), v });
  return v;
};

/** What each open wide change waits for from this person: one card each. Read by GET /v1/needs and by every count of what waits. */
export function wideNeeds(ctx: RouteCtx, actor: Actor): Need[] {
  const seat = seatOf(actor);
  if (!seat || seat.person === null) return [];
  try {
    const all = recent(`${seat.owner ? "owner" : seat.org}`, () => listFor(seat));
    return all.filter((r) => readsRec(seat, r) && open(r)).flatMap((r) => cardOf(ctx, seat, r));
  } catch { return []; }
}

const viewOf = (ctx: RouteCtx, seat: Seat, rec: WideRecord): WideView => {
  const seen = seenIn(ctx, seat, rec);
  const sum: Record<string, unknown> = { ...summary(seen) };
  delete sum.items; // the items come a page at a time, and the asker's id is never sent
  delete sum.asker;
  const elsewhere = net(ctx);
  const active = seen.waves.findLast(w => w.started_at && !w.ended_at);
  const visible = new Set(seen.items.map(i => i.repo.toLowerCase()));
  const wanted = new Set(active?.repos.map(repo => repo.toLowerCase()) ?? []);
  const blockers = seen.items.filter(i => i.state === "waiting" && wanted.has(i.repo.toLowerCase()) && i.needs.length > 0)
    .slice(0, 20).flatMap(i => {
      const actual = rec.items.find(item => item.repo === i.repo);
      const needs = actual ? blockedBy(rec, actual).filter(repo => visible.has(repo.toLowerCase())) : [];
      return needs.length ? [{ repo: i.repo, needs }] : [];
    });
  return { ...(sum as WideSummary), needs: cardOf(ctx, seat, rec), can: { act: actsOn(seat, rec), whole: wholeOf(seat, rec), start: !elsewhere, why_not: elsewhere ? STARTS_ELSEWHERE : null },
    headline: headline(seen), by_owner: byOwner(seen), ...(blockers.length ? { blockers } : {}) };
};

const bodyOf = async (c: Context): Promise<Record<string, unknown> | null> => {
  const text = await c.req.text();
  if (text.length > START_BODY_MAX) return null;
  try { const b = JSON.parse(text || "{}") as unknown; return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null; } catch { return null; }
};
const isStr = (v: unknown): v is string => typeof v === "string";
const strs = (v: unknown): string[] | null => (Array.isArray(v) && v.every(isStr) ? (v as string[]) : null);
const SIGN_KINDS = ["text", "symbol", "references"];
const signsOf = (v: unknown): Sign[] | null => {
  if (!Array.isArray(v)) return null;
  const out: Sign[] = [];
  for (const s of v) {
    const x = s as Partial<Sign> | null;
    if (!x || typeof x !== "object" || !isStr(x.id) || !isStr(x.query) || !isStr(x.why) || !isStr(x.kind) || !SIGN_KINDS.includes(x.kind) || x.id === "" || x.query.trim() === "") return null;
    out.push({ id: x.id, kind: x.kind as Sign["kind"], query: x.query, why: x.why });
  }
  return out;
};
const wholeN = (v: unknown, min: number): boolean => typeof v === "number" && Number.isInteger(v) && v >= min;
/** A plan with only the fields that are set, or null when one of them cannot be. Nothing is capped: any whole number at least 1 (a pilot may be 0), any amount above 0. */
const planOf = (v: unknown): Partial<WidePlan> | null => {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>, out: Partial<WidePlan> = {};
  if (p.pilot !== undefined) { if (!wholeN(p.pilot, 0)) return null; out.pilot = p.pilot as number; }
  if (p.wave_size !== undefined) { if (p.wave_size !== null && !wholeN(p.wave_size, 1)) return null; out.wave_size = p.wave_size as number | null; }
  if (p.ask_each_wave !== undefined) { if (typeof p.ask_each_wave !== "boolean") return null; out.ask_each_wave = p.ask_each_wave; }
  if (p.at_once !== undefined) { if (!wholeN(p.at_once, 1)) return null; out.at_once = p.at_once as number; }
  if (p.stop_at_usd !== undefined) { if (p.stop_at_usd !== null && !(typeof p.stop_at_usd === "number" && Number.isFinite(p.stop_at_usd) && p.stop_at_usd > 0)) return null; out.stop_at_usd = p.stop_at_usd as number | null; }
  if (p.per_owner_open !== undefined) { if (p.per_owner_open !== null && !wholeN(p.per_owner_open, 1)) return null; out.per_owner_open = p.per_owner_open as number | null; }
  if (p.draft_pr !== undefined) { if (typeof p.draft_pr !== "boolean") return null; out.draft_pr = p.draft_pr; }
  return out;
};
const AFTER: readonly string[] = ["again", "leave_out", "stand"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function mount(ctx: RouteCtx): void {
  const deps = hubDeps(ctx);
  const driver = startDriver(ctx, deps);
  ctx.onClose?.(driver.stop);
  const base = ctx.app;
  const refuse = (c: Context, status: 400 | 403 | 404 | 409 | 413 | 500, code: string, error: string, extra: Record<string, unknown> = {}, target?: string, say = true): Response => {
    if (say && status !== 404 && status !== 400) audit(ctx.db, { kind: "wide.refused", ...(target ? { target } : {}), result: "refused", detail: `${code}: ${error}`.slice(0, 500) });
    return c.json({ error, code, ...extra }, status);
  };
  /** A person's act: JSON only, never an agent's credential, a run token or a service, and on a Hub that serves this machine only, from this machine. */
  const person = (c: Context, target?: string): { seat: Seat; by: Who } | Response => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const seat = seatOf(currentActor());
    if (!seat || seat.person === null) return refuse(c, 403, "person_only", "Only a person can do this. An agent, a service and a run cannot decide for one.", {}, target);
    if (!net(ctx) && !mutationAllowed(ctx, c)) return refuse(c, 403, "loopback_only", "loopback JSON requests only", {}, target);
    return { seat, by: seat.person };
  };
  const reader = (c: Context): Seat | Response => {
    const seat = seatOf(currentActor());
    return seat ?? c.json({ error: "No such change.", code: "not_found" }, 404);
  };
  const refOf = (seat: Seat, id: string): WideRef | null => {
    if (!WIDE_ID.test(id)) return null;
    if (seat.owner) return allRefs().find((r) => r.id === id) ?? null;
    return seat.org === null ? null : { id, org: seat.org };
  };
  /** The record of this address, as this caller may read it; null for a record that is not there, of another organisation, or with nothing of theirs in it. */
  const find = (seat: Seat, id: string): WideRecord | null => {
    const ref = refOf(seat, id);
    const rec = ref ? load(ref) : null;
    if (!rec || !readsRec(seat, rec)) return null;
    return hasNothing(seat, rec) ? null : rec;
  };
  const hasNothing = (seat: Seat, rec: WideRecord): boolean => shownTo(ctx, seat, rec) !== null && !asked(seat, rec) && seenIn(ctx, seat, rec).items.length === 0;
  const notFound = (c: Context): Response => c.json({ error: "No such change.", code: "not_found" }, 404);
  const BUSY = (held_by: string): string => `Another process (${held_by}) is working on this change now. Try again in a moment.`;

  // ---- create ----
  base.post("/v1/wide", async (c) => {
    const p = person(c); if (p instanceof Response) return p;
    const { seat, by } = p;
    if (!seat.owner && !seat.start) return refuse(c, 403, "scope_missing", "You may not start work on this Hub.");
    const b = await bodyOf(c);
    if (!b) return c.json({ error: "invalid JSON, or the body is too large" }, 400);
    const text = isStr(b.text) ? b.text.trim() : "";
    if (text === "") return c.json({ error: "Say what should change in every repository.", code: "empty" }, 400);
    if (text.length > TASK_MAX) return c.json({ error: `That is longer than ${TASK_MAX} characters, the most a run is given. Say it shorter.`, code: "too_long" }, 400);
    const only = b.only === undefined || b.only === null ? null : strs(b.only);
    if (b.only !== undefined && b.only !== null && !only) return c.json({ error: "only is a list of repository names" }, 400);
    const signs = b.signs === undefined ? [] : signsOf(b.signs);
    if (!signs) return c.json({ error: "signs is a list of { id, kind, query, why }, kind being text, symbol or references" }, 400);
    const plan = planOf(b.plan);
    if (!plan) return c.json({ error: "plan holds whole numbers and true or false only", code: "bad_plan" }, 400);
    if (seat.repos && only && only.some((r) => !seat.repos!.includes(r.toLowerCase()))) return refuse(c, 403, "not_yours", "You may name only repositories you are held to.");
    if (net(ctx) && !ctx.tenancy) return refuse(c, 409, "nothing_connected", "A Hub that other machines reach reads repositories only with organisations switched on.");
    const tenant = seat.owner ? ownerOrg(ctx.db) ?? "" : seat.org ?? "";
    // The Repositories page and the search are one list: only a Hub that knows no repository at all has nothing to read. What it knows as a checkout is
    // connected when the scope is read (wide_deps scope), so no other command comes first.
    if (!knowsAnyRepo(ctx, tenant, by.id, seat.owner)) return refuse(c, 409, "nothing_connected", "Add repositories first: open Repositories and press Add many.", {}, undefined, false);
    const ex = b.example === undefined || b.example === null ? null : b.example;
    if (ex !== null && (typeof ex !== "object" || Array.isArray(ex))) return c.json({ error: "example is { kind: commit, issue or file, ref }", code: "bad_example" }, 400);
    const given = ex === null ? null : await readExample(ctx, { org: seat.org, asker: seat.userId, asked_by: by }, (ex as Record<string, unknown>).kind, (ex as Record<string, unknown>).ref);
    if (given && !given.ok) return refuse(c, given.status, given.code, given.error);
    const claim = reserveStartReceipt(ctx.sqlite, b.request_id);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status as 400 | 409);
    const rec = openWide({ text, by, org: seat.org, asker: seat.userId, only, signs, plan, at: deps.now(), example: given?.ok ? { ...given.ex, text: given.text } : null }, deps);
    keepStartReceipt(ctx.sqlite, claim.id, { mode: "wide", state: "accepted", wide_id: rec.id });
    listCache.clear();
    driver.kick();
    return c.json({ id: rec.id, ...(given && given.ok && given.cut ? { example_cut: true } : {}) }, 201);
  });

  // ---- read ----
  base.get("/v1/wide", (c) => {
    const seat = reader(c); if (seat instanceof Response) return seat;
    const state = c.req.query("state") === "all" ? "all" : "open", repo = (c.req.query("repo") ?? "").trim().toLowerCase();
    const mine = listFor(seat).filter((r) => readsRec(seat, r)).sort((x, y) => y.asked_at.localeCompare(x.asked_at));
    const wide: WideView[] = [];
    for (const rec of mine) {
      if (state === "open" && !open(rec)) continue;
      if (hasNothing(seat, rec)) continue;
      if (repo && !seenIn(ctx, seat, rec).items.some((i) => { if (i.place !== "in" || i.state === "left_out") return false; const n = i.repo.toLowerCase(); return n === repo || n.endsWith(`/${repo}`) || repo.endsWith(`/${n}`); })) continue;
      wide.push(viewOf(ctx, seat, rec));
    }
    return c.json({ read_at: new Date().toISOString(), wide } satisfies WideList);
  });
  base.get("/v1/wide/:id", (c) => {
    const seat = reader(c); if (seat instanceof Response) return seat;
    const rec = find(seat, c.req.param("id") ?? "");
    return rec ? c.json(viewOf(ctx, seat, rec)) : notFound(c);
  });
  base.get("/v1/wide/:id/items", (c) => {
    const seat = reader(c); if (seat instanceof Response) return seat;
    const rec = find(seat, c.req.param("id") ?? "");
    if (!rec) return notFound(c);
    const place = c.req.query("place"), state = c.req.query("state"), wave = c.req.query("wave"), owner = c.req.query("owner")?.toLowerCase();
    if (place && !(ITEM_PLACES as readonly string[]).includes(place)) return c.json({ error: `place is one of ${ITEM_PLACES.join(", ")}` }, 400);
    if (state && !(ITEM_STATES as readonly string[]).includes(state)) return c.json({ error: `state is one of ${ITEM_STATES.join(", ")}` }, 400);
    const first = ["unsure", "in", "unread", "out"]; // what waits for a person, then the work, then the rest
    let items = [...seenIn(ctx, seat, rec).items].sort((a, b) => first.indexOf(a.place) - first.indexOf(b.place));
    if (place) items = items.filter((i) => i.place === place);
    if (state) items = items.filter((i) => i.state === state);
    if (wave !== undefined && wave !== "") items = items.filter((i) => (wave === "none" ? i.wave === null : i.wave === Number(wave)));
    if (c.req.query("sampled") === "1") items = items.filter((i) => i.sampled === true);
    if (owner) items = items.filter((i) => i.owners.some((o) => o.toLowerCase() === owner));
    const from = Math.max(Number.parseInt(c.req.query("cursor") ?? "0", 10) || 0, 0);
    const size = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "50", 10) || 50, 1), 500);
    const page = items.slice(from, from + size).map(cleanItem);
    return c.json({ items: page, next: from + size < items.length ? String(from + size) : null } satisfies WideItems);
  });
  base.get("/v1/wide/:id/events", (c) => {
    const seat = reader(c); if (seat instanceof Response) return seat;
    const rec = find(seat, c.req.param("id") ?? "");
    if (!rec) return notFound(c);
    const after = Math.max(Number.parseInt(c.req.query("after") ?? "0", 10) || 0, 0);
    return c.json({ events: eventsSeenBy(readEvents({ id: rec.id, org: rec.org }, after), shownTo(ctx, seat, rec), hiddenNames(rec, shownTo(ctx, seat, rec))) } satisfies WideEvents);
  });

  // ---- decide ----
  /** One act of a person on one record, under the record's lock, as the person: the machine's own rules answer. */
  const decide = async (c: Context, make: (b: Record<string, unknown>) => WideAct | string, startsRuns: (a: WideAct) => boolean): Promise<Response> => {
    const id = c.req.param("id") ?? "";
    const p = person(c, id); if (p instanceof Response) return p;
    const { seat, by } = p;
    const rec = find(seat, id);
    if (!rec) return notFound(c);
    if (!actsOn(seat, rec)) return refuse(c, 403, "not_yours", "Only the person who asked, an admin, or someone held to repositories of this change can decide here.", {}, id);
    const b = await bodyOf(c);
    if (!b) return c.json({ error: "invalid JSON, or the body is too large" }, 400);
    const a = make(b);
    if (typeof a === "string") return c.json({ error: a, code: "bad_request" }, 400);
    if (net(ctx) && startsRuns(a)) return refuse(c, 409, "starts_elsewhere", STARTS_ELSEWHERE, {}, id);
    const ref = { id: rec.id, org: rec.org };
    const done = await locked(ref, `hub:${process.pid}`, async (): Promise<{ answer: ActAnswer; rec: WideRecord | null }> => {
      const fresh = load(ref);
      if (!fresh) return { answer: { ok: false, status: 404, code: "no_repo", error: "No such change." }, rec: null };
      // an approval names the text that was read: another person's edit since then is not approved by it
      if (a.act === "way" && a.approve && typeof b.sha256 === "string" && fresh.way && fresh.way.sha256 !== b.sha256) return { answer: { ok: false, status: 409, code: "bad_way", error: "The way changed while you were reading it. Read it again, then approve it." }, rec: null };
      return { answer: await machineAct(fresh, a, by, deps, limitOf(seat, fresh)), rec: fresh };
    });
    if (!done.ok) return refuse(c, 409, "busy", BUSY(done.held_by), {}, id);
    const { answer, rec: after } = done.value;
    if (!answer.ok) return refuse(c, answer.status, answer.code, answer.error, answer.repos ? { repos: answer.repos } : {}, id);
    listCache.clear();
    driver.kick();
    return c.json(viewOf(ctx, seat, after!));
  };

  base.post("/v1/wide/:id/scope", (c) => decide(c, (b) => {
    const set = b.set === undefined ? undefined : Array.isArray(b.set) ? b.set : null;
    if (set === null) return "set is a list of { repo, to, reason }";
    for (const s of set ?? []) { const x = s as { repo?: unknown; to?: unknown; reason?: unknown }; if (!isStr(x?.repo) || (x.to !== "in" && x.to !== "out") || !isStr(x.reason)) return "set is a list of { repo, to: in or out, reason }"; }
    const pilot = b.pilot === undefined ? undefined : strs(b.pilot);
    if (pilot === null) return "pilot is a list of repository names";
    const plan = b.plan === undefined ? undefined : planOf(b.plan);
    if (plan === null) return "plan holds whole numbers and true or false only";
    return { act: "scope", ...(set ? { set: set as { repo: string; to: "in" | "out"; reason: string }[] } : {}), ...(pilot ? { pilot } : {}), ...(plan ? { plan } : {}), ...(b.go === true ? { go: true } : {}) };
  }, (a) => a.act === "scope" && a.go === true));

  base.post("/v1/wide/:id/way", (c) => decide(c, (b) => {
    if (b.text !== undefined && !isStr(b.text)) return "text is words";
    return { act: "way", ...(isStr(b.text) ? { text: b.text } : {}), ...(b.approve === true ? { approve: true } : {}) };
  }, (a) => a.act === "way" && a.approve === true));

  base.post("/v1/wide/:id/go", (c) => decide(c, (b) => {
    const items = b.items === undefined ? undefined : Array.isArray(b.items) ? b.items : null;
    if (items === null) return "items is a list of { repo, do: again, leave_out or stand, note }";
    for (const i of items ?? []) { const x = i as { repo?: unknown; do?: unknown; note?: unknown }; if (!isStr(x?.repo) || !isStr(x.do) || !AFTER.includes(x.do) || (x.note !== undefined && x.note !== null && !isStr(x.note))) return "items is a list of { repo, do: again, leave_out or stand, note }"; }
    if (b.all !== undefined && (!isStr(b.all) || !AFTER.includes(b.all))) return "all is again, leave_out or stand";
    if (b.note !== undefined && b.note !== null && !isStr(b.note)) return "note is words";
    if (b.others !== undefined && typeof b.others !== "boolean") return "others is true or false";
    if (b.use_version !== undefined && b.use_version !== null && (!isStr(b.use_version) || b.use_version.length > 200)) return "use_version is a version in words, at most 200 characters";
    const version = isStr(b.use_version) ? b.use_version.trim() : "";
    return { act: "go", ...(items ? { items: items as { repo: string; do: AfterEnd; note?: string }[] } : {}), ...(isStr(b.all) ? { all: b.all as AfterEnd } : {}), ...(isStr(b.note) ? { note: b.note } : {}),
      ...(b.others === true ? { others: true } : {}), ...(version !== "" ? { use_version: version } : {}) };
  }, () => true));

  base.post("/v1/wide/:id/stop", (c) => decide(c, (b) => {
    if (b.reason !== undefined && !isStr(b.reason)) return "reason is words";
    return { act: "stop", reason: isStr(b.reason) && b.reason.trim() !== "" ? b.reason.trim() : "Stopped by a person." };
  }, () => false));

  // ---- the diff of one repository's run, to read before the way is approved ----
  base.get("/v1/wide/:id/diff", (c) => {
    const seat = reader(c); if (seat instanceof Response) return seat;
    const rec = find(seat, c.req.param("id") ?? "");
    if (!rec) return notFound(c);
    const name = (c.req.query("repo") ?? "").trim().toLowerCase();
    // an item they may not be shown is absent, and so is its diff; the lines of a repository are shown only to somebody who may read it now
    const item = name === "" ? undefined : seenIn(ctx, seat, rec).items.find((i) => i.repo.toLowerCase() === name);
    if (!item || (!seat.owner && !readableTo(ctx, seat).has(name))) return c.json({ error: "No such repository in this change.", code: "not_found" }, 404);
    const t = [...item.tries].reverse().find((x) => x.source_id !== null && x.run_id !== null && x.kind !== "answer");
    const d = t ? runDiff(ctx, t.source_id!, t.run_id!) : null;
    if (!t || !d) return c.json({ error: "No run of this repository has a diff on this machine yet.", code: "no_diff" }, 404);
    return c.json({ repo: item.repo, run_id: t.run_id!, diff: d.diff, cut: d.cut } satisfies WideDiff);
  });

  // ---- mark the verified draft pull requests ready for review, in one act ----
  base.post("/v1/wide/:id/ready", async (c) => {
    const id = c.req.param("id") ?? "";
    const p = person(c, id); if (p instanceof Response) return p;
    const { seat, by } = p;
    const rec = find(seat, id);
    if (!rec) return notFound(c);
    if (!actsOn(seat, rec)) return refuse(c, 403, "not_yours", "Only the person who asked, an admin, or someone held to repositories of this change can decide here.", {}, id);
    // it speaks to the code host with the sign-in of this machine, as the run's own ready act does
    if (net(ctx)) return refuse(c, 409, "starts_elsewhere", STARTS_ELSEWHERE, {}, id);
    const b = await bodyOf(c);
    if (!b) return c.json({ error: "invalid JSON, or the body is too large" }, 400);
    const only = b.repos === undefined ? null : strs(b.repos);
    if (b.repos !== undefined && !only) return c.json({ error: "repos is a list of repository names" }, 400);
    const want = only ? new Set(only.map((r) => r.toLowerCase())) : null;
    if (!mayTell(rec)) return refuse(c, 409, "not_waiting", "Pull requests are marked ready once the way is approved.", {}, id);
    const ref = { id: rec.id, org: rec.org };
    const done = await locked(ref, `hub:${process.pid}`, async (): Promise<WideReady | null> => {
      const fresh = load(ref);
      if (!fresh) return null;
      const limit = limitOf(seat, fresh), out: WideReady = { marked: [], not: [] };
      for (const item of fresh.items) {
        const t = changeTry(item);
        if (!t || !isGood(item) || t.pr_url === null || t.pr_state !== "open") continue;
        const low = item.repo.toLowerCase();
        if ((limit && !limit.includes(low)) || (want && !want.has(low))) continue;
        if (t.pr_draft === false) { if (want) out.not.push({ repo: item.repo, why: "It is not a draft any more." }); continue; }
        const v = t.source_id && t.run_id && ID.test(t.source_id) && ID.test(t.run_id) ? runView(ctx.db, t.source_id, t.run_id) : null, folder = v ? runFolderOf(ctx.db, t.source_id!, t.run_id!) : null;
        if (!v?.receipt || !folder) { out.not.push({ repo: item.repo, why: "Its run is not on this machine." }); continue; }
        const r = await markReady(folder, t.run_id!, t.pr_url, v.receipt);
        if (r.ok) {
          t.pr_draft = false;
          ctx.db.update(prState).set({ draft: 0 }).where(eq(prState.prUrl, t.pr_url)).run(); // so the next look does not call it a draft again
          out.marked.push(item.repo);
          fresh.seq += 1;
          deps.emit(fresh, { seq: fresh.seq, at: deps.now(), kind: "wide.ready", by, data: { repo: item.repo, run_id: t.run_id, pr_url: t.pr_url } });
        } else out.not.push({ repo: item.repo, why: r.said ?? "The pull request was not marked ready." });
      }
      if (out.marked.length > 0) deps.save(fresh);
      return out;
    });
    if (!done.ok) return refuse(c, 409, "busy", BUSY(done.held_by), {}, id);
    if (done.value === null) return notFound(c);
    listCache.clear();
    return c.json(done.value);
  });

  // ---- search again for what is left of the old way (reads only; the answer is kept on the record) ----
  base.post("/v1/wide/:id/look", async (c) => {
    const id = c.req.param("id") ?? "";
    const p = person(c, id); if (p instanceof Response) return p;
    const { seat, by } = p;
    const rec = find(seat, id);
    if (!rec) return notFound(c);
    if (rec.stage === "scoping" || rec.signs.length === 0) return refuse(c, 409, "not_waiting", "There is nothing to look for again yet: Loki has no words for this change.", {}, id, false);
    const ref = { id: rec.id, org: rec.org };
    const done = await locked(ref, `hub:${process.pid}`, async () => {
      const fresh = load(ref);
      if (!fresh) return null;
      prSoon(ctx.db, fresh.items.flatMap((i) => { const x = changeTry(i); return x?.pr_state === "open" && x.pr_url ? [x.pr_url] : []; }));
      try { await machineLook(fresh, deps, by); } catch (e) { return { failed: `The repositories could not be searched: ${(e as Error).message.slice(0, 200)}` }; }
      return { rec: fresh };
    });
    if (!done.ok) return refuse(c, 409, "busy", BUSY(done.held_by), {}, id);
    if (done.value === null) return notFound(c);
    if ("failed" in done.value) return c.json({ error: done.value.failed, code: "look_failed" }, 502);
    listCache.clear();
    return c.json(viewOf(ctx, seat, done.value.rec));
  });

  base.post("/v1/wide/:id/undo", async (c) => {
    const id = c.req.param("id") ?? "";
    const p = person(c, id); if (p instanceof Response) return p;
    const { seat, by } = p;
    const rec = find(seat, id);
    if (!rec) return notFound(c);
    if (!actsOn(seat, rec)) return refuse(c, 403, "not_yours", "Only the person who asked, an admin, or someone held to repositories of this change can decide here.", {}, id);
    const b = await bodyOf(c);
    if (!b) return c.json({ error: "invalid JSON, or the body is too large" }, 400);
    const only = b.repos === undefined ? null : strs(b.repos);
    if (b.repos !== undefined && !only) return c.json({ error: "repos is a list of repository names" }, 400);
    const apply = b.apply === true, off = process.env["LOKI_UNDO"] !== "1";
    const ref = { id: rec.id, org: rec.org };
    const done = await locked(ref, `hub:${process.pid}`, async () => {
      const fresh = load(ref);
      if (!fresh) return null;
      // with undo off the plan is still made and kept, so the person sees what each repository would do; nothing is applied
      return machineUndo(fresh, { apply: apply && !off, only: only ? only.map((r) => r.toLowerCase()) : null }, by, deps, limitOf(seat, fresh));
    });
    if (!done.ok) return refuse(c, 409, "busy", BUSY(done.held_by), {}, id);
    if (done.value === null) return notFound(c);
    if (apply && off) return refuse(c, 409, "undo_off", UNDO_OFF, { plan: done.value, command: "LOKI_UNDO=1 loki undo <run>" }, id);
    return c.json({ plan: done.value } satisfies WideUndo);
  });
}
