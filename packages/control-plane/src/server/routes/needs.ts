// GET /v1/needs (#959): everything that waits on the person who asks, with the question or the reason in plain words and what can be done about it from
// the page. New file: routes/work.ts decides what is waiting (waitingOf, the one rule) and lists pieces of work; it does not carry the question itself,
// the items that wait for a yes, or a goal's own asks. This route adds those to the same list and decides nothing again.
//
// Nothing is answered here. A question is answered, and an item approved, on the routes team chat and the tracker use (POST .../answer, POST .../decisions,
// loki-ts features/runner_entry.ts), so an answer reaches the run the same way from every place.
import { DISPLAY_READY } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import type { QuestionCard } from "../../../../../loki-ts/src/engine10/events.ts";
import { readShip, standings, type ReadLine } from "../../../../../loki-ts/src/ship/ledger.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { recordDir } from "../../../../../loki-ts/src/util/repo_record.ts";
import { blockedCard } from "../answer.ts";
import { isAgentActor } from "../agent_actor.ts";
import { riskOf, sayWrong, type RiskView } from "../risk_reading.ts";
import { clean } from "./decisions.ts";
import { currentActor } from "../auth.ts";
import { resultLines, type ResultLines } from "../result_lines.ts";
import { loadEvents } from "../runs.ts";
import { itemState, runView } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import type { GoalView } from "./programs.ts";
import type { QueueEnd } from "./queue.ts";
import { repositories } from "./ship.ts";
import { wideNeeds } from "./wide.ts";
import { goalWaits, goalsSeenBy, listWork, mayStart, ownerHere, ownView, pausedRuns, refusedRuns, SIGN_IN_COMMAND, type AppRef, type Odd } from "./work.ts";

/** question: something only a person can say. approval: a yes. hold: Loki stopped and a person has to look or do something elsewhere. */
export type NeedKind = "question" | "approval" | "hold";
export interface NeedItem { id: string; plain: string; file: string | null }
export interface Need {
  id: string;
  kind: NeedKind;
  title: string;
  /** What a paused run was asked for, when the server knows it; title says only that it is paused. */
  about?: string;
  repo: string | null;
  /** Why it waits, in one sentence. */
  why: string;
  at: string | null;
  /** The page it is about. */
  link: string;
  run: { source_id: string; run_id: string } | null;
  question: QuestionCard | null;
  /** What waits for a yes, one by one; empty when the yes is given elsewhere. */
  items: NeedItem[];
  pr_url: string | null;
  goal: { program_id: string; repo: string; /** the run a part's question came from */ run_id: string | null; /** lines Loki proposes to drop */ lines: string[] } | null;
  /** The engine's four lines for a finished run; null for a run that has not ended and for what is not a run. */
  lines: ResultLines | null;
  /** The buttons this viewer may press, and for one they may not press here, the sentence that says what to do instead. */
  actions: NeedAction[];
  odd: Odd | null;
  /** How to do what the sentence asks, in order, one plain line each; empty when a button does it. */
  steps: string[];
  /** The new app of this Hub the need is about. */
  app: AppRef | null;
  /** Recurring jobs this card is about, each with its own buttons, and old schedules that became none (routes/lines.ts). */
  jobs?: NeedJob[];
  left_out?: { repo: string; name: string; why: string }[];
  /** What the verify stage stored as its reading of the change; null when the need has no finished run or the run has no stored reading. */
  risk: RiskView | null;
}
export interface NeedJob { id: string; name: string; repo: string; when: string; what: string; note: string | null; actions: NeedAction[] }
/** One thing a person can do about a need. The page draws a button only for an action listed here, asks for each field of ask and adds it to body, and shows instead in place of a button this viewer cannot press. */
export interface NeedAction {
  id: "go_on" | "stop" | "start_again" | "put_back" | "accept" | "roll_back" | "not_trusted" | "open_pr" | "open" | "seen" | "continue" | "wrong_call" | "put_staging" | "put_live" | "take_back" | "open_app" | "off" | "on" | "run_once" | "leave_out";
  label: string; primary: boolean; method: "POST" | "LINK"; path: string; body: Record<string, unknown> | null;
  ask: { name: string; label: string; required: boolean }[]; confirm: string | null; instead: string | null;
}
export interface NeedsAnswer { items: Need[]; /** Needs with a finished run and a stored reading, taken out of items: risky first. First page only. */ changes: Need[]; /** Something odd: edited records, paused runs, runs with refused requests; the first two are also in items. */ odd: Need[]; total: number; next_cursor: string | null; /** what this person may do; a viewer may do neither */ can: { answer: boolean; start: boolean }; /** what waits on other people, for one who may answer nothing */ others: number }

type Rec = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const typed = (summary: string): QuestionCard => ({ summary, choices: [], details: summary, source: "fallback", decidable: false });
const sentence = (s: string): string => {
  const said = s.trim().replace(/[.\s]+$/, "");
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[?!]$/.test(said) ? "" : "."}`;
};

/** The steps of a sign-in with the AI provider, which only a person on the machine that runs the Hub can take. */
const SIGN_IN = ["On the machine that runs this Hub, open a terminal.", "Run claude auth login and finish the sign-in in the browser, or add credit to your AI provider account."];
export const signInSteps = (then: string): string[] => [...SIGN_IN, then];
/** What one goal waits for, one card for each thing goalWaits (work.ts) names. */
export function needsOfGoal(g: GoalView, cardOf: (runId: string) => QuestionCard | null): Need[] {
  const base = { title: g.goal, repo: g.origin ?? g.repo, at: null, link: `#goal/${encodeURIComponent(g.program_id)}`, run: null, items: [], pr_url: null, lines: null, actions: [], odd: null, steps: [], app: null, risk: null };
  const login = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason === "login";
  return goalWaits(g).map((w): Need => {
    const at = w.since;
    const goal = { program_id: g.program_id, repo: g.repo, run_id: w.run_id, lines: w.lines };
    if (w.kind === "hold" || w.kind === "plan") {
      const go: NeedAction = { id: "continue", label: w.kind === "plan" ? "Look at the plan" : "Continue it", primary: true, method: "LINK", path: base.link, body: null, ask: [], confirm: null, instead: null };
      return { ...base, at, id: w.id, kind: "hold", why: w.why, question: null, goal, actions: [go], steps: login && w.kind === "hold" ? signInSteps("Then press Continue it.") : [] };
    }
    if (w.kind === "approval") return { ...base, at, id: w.id, kind: "approval", why: w.why, question: null, goal };
    return { ...base, at, id: w.id, kind: "question", why: w.why, question: (w.run_id ? cardOf(w.run_id) : null) ?? typed(w.asked ?? ""), goal };
  });
}

/** A person says they have seen what waits on them for this attempt (POST /v1/work/:id/ack). */
export const seenAction = (work: string, run_id: string): NeedAction => ({ id: "seen", label: "Mark as seen", primary: false, method: "POST", path: `/v1/work/${encodeURIComponent(work)}/ack`, body: { run_id }, ask: [], confirm: null, instead: null });
const THIS_MACHINE = "The person who runs this Hub does this from their own machine.";
const runPath = (r: { source_id: string; run_id: string }): string => `/v1/runs/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}`;
/** The buttons for one need, by the case it is in. instead is set on every button this viewer cannot press: stop, retry and resume are the owner's on this machine (canAct),
 *  while any person who may write runs marks one as not trusted (canDistrust, routes/trust.ts). */
export function actionsOf(a: { run: { source_id: string; run_id: string } | null; on: string | null; lines: ResultLines | null; odd: Odd | null; prUrl: string | null; canAct: boolean; canDistrust?: boolean; /** the page Open it leads to when it is not the run's own */ link?: string; /** the work and the attempt Mark as seen is for */ seen?: { work: string; run_id: string }; /** a person marked this run as not trusted */ distrusted?: boolean; /** its queue item, when the queue holds it or comes back to it */ queue?: QueueEnd | null; /** why this viewer cannot use the queue here, null when they can */ noQueue?: string | null }): NeedAction[] {
  const out: NeedAction[] = [], instead = a.canAct ? null : THIS_MACHINE;
  const post = (id: NeedAction["id"], label: string, primary: boolean, path: string, ask: NeedAction["ask"] = []): NeedAction => ({ id, label, primary, method: "POST", path, body: {}, ask, confirm: null, instead });
  if (a.run) {
    const base = runPath(a.run);
    if (a.odd?.kind === "edited" && a.distrusted) { /* it was marked already */ }
    else if (a.odd?.kind === "edited") out.push({ ...post("not_trusted", "Do not trust this run", true, `${base}/distrust`, [{ name: "why", label: "Why", required: true }]), instead: a.canAct || a.canDistrust ? null : THIS_MACHINE });
    else if (a.on === "paused" || a.odd?.kind === "paused") { out.push(post("go_on", "Let it go on", true, `${base}/resume`)); out.push(post("stop", "Stop it", false, `${base}/stop`)); }
    else if (a.lines?.command === SIGN_IN_COMMAND && a.on !== null) out.push(post("start_again", "Start it again", true, `${base}/retry`));
    else if (a.queue) {
      // a held item is a person's to put back or take out; one that is not now needs nobody, so it only offers the way out
      const at = `/v1/queue/items/${encodeURIComponent(a.queue.item)}`, off = a.noQueue ?? null;
      if (a.queue.ending !== "not_now") out.push({ ...post("put_back", "Put it back in the queue", true, `${at}/unhold`), instead: off, confirm: a.queue.ending === "unknown" ? "Look first whether what Loki sent arrived. Put back, Loki goes on from where it stopped." : null });
      out.push({ ...post("stop", "Take it out of the queue", false, `${at}/cancel`), instead: off, confirm: "Loki will not go on with this work. What it did so far stays." });
    }
    else if ((a.on === "start_again" || a.on === null) && a.lines?.can_rerun) out.push(post("start_again", a.lines.left_count > 1 ? `Have Loki fix these ${a.lines.left_count}` : "Start it again", true, `${base}/retry`));
    else if (!a.distrusted && (a.on === "review" || (a.on === "start_again" && !!a.lines && !a.lines.can_rerun)) && a.prUrl) out.push({ id: "open_pr", label: "Review the pull request", primary: true, method: "LINK", path: a.prUrl, body: null, ask: [], confirm: null, instead: null });
    const look = a.on === "look";
    out.push({ id: "open", label: look ? "Open its page" : "Open it", primary: look, method: "LINK", path: a.link ?? `#run/${encodeURIComponent(a.run.source_id)}/${encodeURIComponent(a.run.run_id)}`, body: null, ask: [], confirm: null, instead: null });
    if (a.seen) out.push(seenAction(a.seen.work, a.seen.run_id));
  }
  return out;
}

/** A build that was put in an environment and that nobody accepted: the checks after the deploy left it for a person. Only the owner on this machine reads these (the ship records are files of this machine), so they may press the buttons. */
export function needsOfDeploys(repo: string, lines: readonly ReadLine[]): Need[] {
  return standings(lines).filter((x) => x.state === "held").map((x) => {
    const reason = text((lines.findLast((l) => l.id === x.deploy)?.data["decision"] as { reason?: unknown } | null | undefined)?.reason);
    const body = { repo, target: x.target, environment: x.environment }, ask = [{ name: "reason", label: "Reason", required: true }];
    return {
      id: `deploy:${repo}:${x.target}:${x.environment}`, kind: "hold", title: `${x.target} in ${x.environment}`, repo, at: x.at, link: `#deploys?repo=${encodeURIComponent(repo)}`,
      why: `A build is there and nobody has accepted it.${reason ? ` ${sentence(reason)}` : ""}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
      actions: [
        { id: "accept", label: "Accept it", primary: true, method: "POST", path: "/v1/ship/accept", body, ask, confirm: null, instead: null },
        { id: "roll_back", label: "Take it back", primary: false, method: "POST", path: "/v1/ship/rollback", body, ask: x.environment === "production" ? [...ask, { name: "confirm", label: "Type production to confirm", required: true }] : ask, confirm: "This takes the last deploy back, code and data.", instead: null },
      ],
    } satisfies Need;
  });
}
/** Every deploy of this machine that waits for a yes. The caller has checked that the viewer is the owner on this machine. */
export const heldDeployNeeds = (ctx: RouteCtx): Need[] => repositories(ctx.repoDir, null).flatMap(({ key }) => needsOfDeploys(key, readShip(recordDir(key))));

/** The repositories of each card about recurring jobs, for the counts: the cards themselves are made once (routes/lines.ts). */
export const jobRepos = (cards: readonly Need[]): string[][] => cards.map((n) => [...(n.jobs ?? []), ...(n.left_out ?? [])].map((x) => x.repo.toLowerCase()));

/** The repository of each card about one change in every repository, for the counts: a card for several repositories has none, so only an unfiltered count holds it. */
export const wideRepos = (cards: readonly Need[]): string[][] => cards.map((n) => (n.repo ? [n.repo.toLowerCase()] : []));

/** A run the watch paused that nobody has resumed or finished since: a hold, in the watch's own sentence (work.ts pausedRuns reads them). */
export function needsOfWatch(ctx: RouteCtx, actor: ReturnType<typeof currentActor>, canAct = true): Need[] {
  const refused = refusedRuns(ctx.db);
  return pausedRuns(ctx.db, actor).map((x) => {
    const origin = ctx.db.$client.query("select origin_repo o from runs where source_id = ? and run_id = ?").get(x.source_id, x.run_id) as { o: string | null } | null | undefined;
    const run = { source_id: x.source_id, run_id: x.run_id }, why = sentence(x.why ?? "The watch saw something that stands out and paused the run");
    const places = refused.get(`${x.source_id}/${x.run_id}`)?.places;
    const odd: Odd = { kind: "paused", say: why, ...(places?.length ? { places } : {}) };
    return { id: `watch:${x.source_id}/${x.run_id}`, kind: "hold", title: "Loki paused this run", repo: origin?.o ?? null, why, at: x.at, link: `#run/${encodeURIComponent(x.source_id)}/${encodeURIComponent(x.run_id)}`, run, question: null, items: [], pr_url: null, goal: null,
      lines: null, odd, steps: [], app: null, risk: null, actions: actionsOf({ run, on: "paused", lines: null, odd, prUrl: null, canAct }) } satisfies Need;
  });
}

/** True for a person who may write runs: they may mark one as not trusted from any machine (routes/trust.ts asks the same). An agent's or a service's credential may not. */
export const mayDistrust = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("runs:write")); };

/** Why this viewer cannot put an item back in the queue or take it out from here; null when they can (auth.ts: work:start, and never an agent's or a service's credential). */
export const noQueue = (ctx: Pick<RouteCtx, "queue">): string | null => {
  const a = currentActor();
  if (a && a.kind !== "owner" && (a.kind === "service" || !a.scopes.includes("work:start"))) return "A person who may start work on this Hub puts it back in the queue or takes it out.";
  return ctx.queue ? null : "The queue of this Hub is off, so nothing can be put back from here.";
};

const PAGE = 50;
const TIER_RANK = { high: 0, medium: 1, low: 2 } as const;
export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/needs", (c) => {
    const actor = currentActor();
    const start = mayStart(ctx, c), answer = !actor || actor.kind === "owner" || actor.scopes.includes("runs:write");
    const canAct = ownerHere(ctx, c), canDistrust = mayDistrust(), first = !c.req.query("cursor");
    // the ship records are files of this machine, so only its owner reads them; they are counted on every page and listed with the first
    const deploys = canAct ? heldDeployNeeds(ctx) : [];
    const jobs = ctx.jobs?.needs(c) ?? [], wide = wideNeeds(ctx, actor);
    const w = listWork(db, { goals: goalsSeenBy(ctx, c), jobs: [...jobRepos(jobs), ...wideRepos(wide)], bucket: "needs", view: ownView(), limit: PAGE, cursor: c.req.query("cursor") || undefined, heldDeploys: deploys.map((n) => n.repo ?? ""), withOdd: first });
    const total = w.counts.needs;
    if (!answer) return c.json({ items: [], changes: [], odd: [], total: 0, next_cursor: null, can: { answer, start }, others: total } satisfies NeedsAnswer);
    const card = (run: string): QuestionCard | null => {
      const row = ctx.sqlite?.query("select source_id s from runs where run_id = ? order by started_at desc limit 1").get(run) as { s: string } | null | undefined;
      return row ? blockedCard(loadEvents(db, row.s, run), "SPEC_CONFLICT") : null;
    };
    const items = w.goals.flatMap((g) => needsOfGoal(g, card));
    if (first) items.push(...deploys, ...jobs, ...wide);
    // a run the watch paused is one hold, in the watch's sentence: it replaces the plain row work.ts lists for the same run
    const paused = first ? needsOfWatch(ctx, actor, canAct) : [];
    for (const n of paused) {
      const seen = w.odd_list.find((o) => o.run.source_id === n.run?.source_id && o.run.run_id === n.run?.run_id);
      if (seen) n.about = seen.title;
    }
    items.push(...paused);
    for (const x of w.work) {
      if (x.waiting?.on === "paused") continue;
      const run = { source_id: x.latest.source_id, run_id: x.latest.run_id };
      const signIn = x.lines?.command === SIGN_IN_COMMAND;
      const base = { id: x.id, title: x.title, repo: x.origin_repo, why: x.waiting?.why ?? "", at: x.queue?.since ?? x.latest.ended_at, link: `#work/${encodeURIComponent(x.change_id)}`, run, question: null, items: [], pr_url: x.pr?.url ?? null, goal: null, lines: x.trust === "not_trusted" && x.waiting?.on === "check" ? null /* they carry the label a person does not trust */ : x.lines, odd: x.odd, steps: signIn ? signInSteps("Come back and press Start it again.") : [], app: x.app, risk: null };
      const seen = { work: x.id, run_id: run.run_id };
      const asked: NeedAction[] = actionsOf({ run, on: null, lines: null, odd: null, prUrl: null, canAct, link: base.link });
      const open: NeedAction[] = [...asked, seenAction(seen.work, seen.run_id)];
      const full = actionsOf({ run, on: x.waiting?.on ?? null, lines: x.lines, odd: x.odd, prUrl: x.pr?.url ?? null, canAct, canDistrust, link: base.link, seen, distrusted: x.trust === "not_trusted", queue: x.queue, noQueue: noQueue(ctx) });
      if (x.waiting?.on === "answer") {
        items.push({ ...base, kind: "question", question: blockedCard(loadEvents(db, run.source_id, run.run_id), "SPEC_CONFLICT"), actions: asked });
        continue;
      }
      // a TESTED run waits for a yes to each item; chat asks for the same ones
      const v = x.waiting?.on === "decide" || x.waiting?.on === "review" ? runView(db, run.source_id, run.run_id) : null;
      const state = v && v.receipt && v.label === DISPLAY_READY && ctx.sqlite ? itemState(ctx.sqlite, v) : null;
      const left = state?.items.filter((i) => i.decision !== "fair") ?? [];
      if (left.length > 0) items.push({ ...base, kind: "approval", why: `${left.length === 1 ? "One thing needs" : `${left.length} things need`} a yes from a person before it can be merged.`, items: left.map((i) => ({ id: i.id, plain: i.plain, file: i.file })), actions: open });
      else if (state?.all_fair) items.push({ ...base, lines: null /* they were written before the items were approved */, kind: "approval", why: base.pr_url ? "Everything that held it is approved. Review the pull request, then merge it." : "Everything that held it is approved. Open its page to publish it.", actions: full });
      else items.push({ ...base, kind: x.waiting?.on === "review" ? "approval" : "hold", actions: full });
    }
    // something odd: each of them as a hold of its own, with the buttons its case has
    // a record that is edited has its Do not trust button on its card in the list already: the same run does not offer it twice
    const shown = new Set(items.filter((n) => n.run && n.actions.some((a) => a.id === "not_trusted")).map((n) => `${n.run!.source_id}/${n.run!.run_id}`));
    const oddNeeds: Need[] = first ? w.odd_list.map((o) => {
      const lines = resultLines(db, o.run.source_id, o.run.run_id);
      return { id: `odd:${o.id}`, kind: "hold", title: o.title, repo: o.origin_repo, why: o.odd.say, at: o.at, link: `#run/${encodeURIComponent(o.run.source_id)}/${encodeURIComponent(o.run.run_id)}`, run: o.run, question: null, items: [], pr_url: null, goal: null,
        lines, odd: o.odd, steps: [], app: null, risk: null, actions: actionsOf({ run: o.run, on: null, lines, odd: o.odd, prUrl: null, canAct, canDistrust, distrusted: shown.has(`${o.run.source_id}/${o.run.run_id}`) }) } satisfies Need;
    }) : [];
    // a need with a finished run and a stored reading is a change to look at: the reading is read, never decided here
    const rank = (n: Need): number => (n.risk ? TIER_RANK[n.risk.tier] * 2 + (n.risk.reading === "look" ? 0 : 1) : 99);
    for (const n of items) if (n.run && n.lines !== null) n.risk = riskOf(db, n.run.source_id, n.run.run_id, n.pr_url, actor);
    const changes = first ? items.filter((n) => n.risk).sort((x, y) => rank(x) - rank(y) || (y.at ?? "").localeCompare(x.at ?? "")) : [];
    const listed = first ? items.filter((n) => !n.risk) : items;
    return c.json({ items: listed, changes, odd: oddNeeds, total, next_cursor: w.next_cursor, can: { answer, start }, others: 0 } satisfies NeedsAnswer);
  });
  // A person says Loki read a change wrongly. Only the saying is kept (risk_reading.ts sayWrong): no tier, label, approval or run changes.
  app.post("/v1/needs/wrong-call", async (c) => {
    const a = currentActor();
    if (a && isAgentActor(a)) return c.json({ error: "An agent cannot do this for a person.", code: "agent_refused" }, 403);
    if (a && a.kind === "service") return c.json({ error: "A service cannot do this for a person.", code: "agent_refused" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const org = a && a.kind !== "owner" ? a.orgId : null;
    let b: Record<string, unknown>;
    try { b = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { return c.json({ error: "invalid JSON" }, 400); }
    const source = typeof b["source_id"] === "string" ? b["source_id"] : "", run = typeof b["run_id"] === "string" ? b["run_id"] : "", said = b["said"];
    if (!source || !run) return c.json({ error: "Name the run." }, 400);
    if (said !== "too_high" && said !== "too_low") return c.json({ error: "Say whether the reading was too high or too low." }, 400);
    if (b["note"] !== undefined && b["note"] !== null && typeof b["note"] !== "string") return c.json({ error: "The note is words." }, 400);
    if (typeof b["note"] === "string" && b["note"].length > 300) return c.json({ error: "The note is at most 300 characters." }, 400);
    const note = typeof b["note"] === "string" ? clean(redactSecrets(b["note"]), 300) || null : null;
    const r = sayWrong(db, { source, run, said, note, actor: a?.label ?? "owner", org });
    if (!("ok" in r)) return c.json({ error: r.error }, r.status);
    return c.json({ ok: true, record: r.record });
  });
}
