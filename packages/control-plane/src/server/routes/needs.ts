// GET /v1/needs (#959): everything that waits on the person who asks, with the question or the reason in plain words and what can be done about it from
// the page. New file: routes/work.ts decides what is waiting (waitingOf, the one rule) and lists pieces of work; it does not carry the question itself,
// the items that wait for a yes, or a goal's own asks. This route adds those to the same list and decides nothing again.
//
// Nothing is answered here. A question is answered, and an item approved, on the routes team chat and the tracker use (POST .../answer, POST .../decisions,
// loki-ts features/runner_entry.ts), so an answer reaches the run the same way from every place.
import { DISPLAY_READY } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import type { QuestionCard } from "../../../../../loki-ts/src/engine10/events.ts";
import { readShip, standings, type ReadLine } from "../../../../../loki-ts/src/ship/ledger.ts";
import { recordDir } from "../../../../../loki-ts/src/util/repo_record.ts";
import { blockedCard } from "../answer.ts";
import { currentActor } from "../auth.ts";
import { resultLines, type ResultLines } from "../result_lines.ts";
import { loadEvents } from "../runs.ts";
import { itemState, runView } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import type { GoalView } from "./programs.ts";
import type { QueueEnd } from "./queue.ts";
import { repositories } from "./ship.ts";
import { goalsSeenBy, listWork, ownerHere, ownView, pausedRuns, type Odd } from "./work.ts";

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
}
/** One thing a person can do about a need. The page draws a button only for an action listed here, asks for each field of ask and adds it to body, and shows instead in place of a button this viewer cannot press. */
export interface NeedAction {
  id: "go_on" | "stop" | "start_again" | "put_back" | "accept" | "roll_back" | "not_trusted" | "open_pr" | "open";
  label: string; primary: boolean; method: "POST" | "LINK"; path: string; body: Record<string, unknown> | null;
  ask: { name: string; label: string; required: boolean }[]; confirm: string | null; instead: string | null;
}
export interface NeedsAnswer { items: Need[]; /** Something odd: edited records, paused runs, runs with refused requests; the first two are also in items. */ odd: Need[]; total: number; next_cursor: string | null; /** what this person may do; a viewer may do neither */ can: { answer: boolean }; /** what waits on other people, for one who may answer nothing */ others: number }

type Rec = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const typed = (summary: string): QuestionCard => ({ summary, choices: [], details: summary, source: "fallback", decidable: false });
const sentence = (s: string): string => {
  const said = s.trim().replace(/[.\s]+$/, "");
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[?!]$/.test(said) ? "" : "."}`;
};

/** What one goal waits for: each open question of its parts, each ask of its ledger nobody answered, and what holds it. */
export function needsOfGoal(g: GoalView, cardOf: (runId: string) => QuestionCard | null): Need[] {
  const base = { title: g.goal, repo: g.origin ?? g.repo, at: null, link: `#goal/${encodeURIComponent(g.program_id)}`, run: null, items: [], pr_url: null, lines: null, actions: [], odd: null };
  const goal = { program_id: g.program_id, repo: g.repo, run_id: null, lines: [] };
  const out: Need[] = [];
  for (const q of (Array.isArray(g.questions) ? g.questions : []) as Rec[]) {
    const run_id = text(q.run_id);
    const asked = text(q.question);
    if (!run_id || !asked) continue;
    out.push({ ...base, id: `goal:${g.program_id}:${run_id}`, kind: "question", why: "A part of this goal stopped on a question. The other parts go on.", question: cardOf(run_id) ?? typed(asked), goal: { ...goal, run_id } });
  }
  const asks = ((g.ledger as { asks?: { open?: unknown } } | undefined)?.asks?.open ?? []) as Rec[];
  for (const a of Array.isArray(asks) ? asks : []) {
    const said = text(a.text);
    if (!said || a.kind === "repository" || a.kind === "hold") continue; // what holds the goal is said once, below
    const lines = ((g.ledger as { lines?: { id: string; text: string; proposed_drop?: string }[] }).lines ?? []).filter((l) => l.proposed_drop);
    if (a.kind === "drop") {
      for (const l of lines) {
        if (out.some((n) => n.goal?.lines[0] === l.id)) continue;
        out.push({ ...base, id: `goal:${g.program_id}:${l.id}`, kind: "approval", why: `Loki proposes to leave a line out: ${sentence(l.text)} Its reason: ${sentence(l.proposed_drop!)}`, question: null, goal: { ...goal, lines: [l.id] } });
      }
      continue;
    }
    out.push({ ...base, id: `goal:${g.program_id}:${String(a.id)}`, kind: "question", why: "Loki asked this about the goal itself.", question: typed(sentence(said)), goal });
  }
  if (out.length === 0) {
    const waits = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason;
    const why = text(g.held) ?? (waits === "login" ? "Sign in to your AI provider again, then it goes on" : text(g.stop_reason) ?? "It waits for a person");
    out.push({ ...base, id: `goal:${g.program_id}`, kind: "hold", why: sentence(why), question: null, goal });
  }
  return out;
}

const THIS_MACHINE = "The person who runs this Hub does this from their own machine.";
const runPath = (r: { source_id: string; run_id: string }): string => `/v1/runs/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}`;
/** The buttons for one need, by the case it is in. instead is set on every button this viewer cannot press: stop, retry and resume are the owner's on this machine (canAct),
 *  while any person who may write runs marks one as not trusted (canDistrust, routes/trust.ts). */
export function actionsOf(a: { run: { source_id: string; run_id: string } | null; on: string | null; lines: ResultLines | null; odd: Odd | null; prUrl: string | null; canAct: boolean; canDistrust?: boolean; /** its queue item, when the queue holds it or comes back to it */ queue?: QueueEnd | null; /** why this viewer cannot use the queue here, null when they can */ noQueue?: string | null }): NeedAction[] {
  const out: NeedAction[] = [], instead = a.canAct ? null : THIS_MACHINE;
  const post = (id: NeedAction["id"], label: string, primary: boolean, path: string, ask: NeedAction["ask"] = []): NeedAction => ({ id, label, primary, method: "POST", path, body: {}, ask, confirm: null, instead });
  if (a.run) {
    const base = runPath(a.run);
    if (a.odd?.kind === "edited") out.push({ ...post("not_trusted", "Do not trust this run", true, `${base}/distrust`, [{ name: "why", label: "Why", required: true }]), instead: a.canAct || a.canDistrust ? null : THIS_MACHINE });
    else if (a.on === "paused" || a.odd?.kind === "paused") { out.push(post("go_on", "Let it go on", true, `${base}/resume`)); out.push(post("stop", "Stop it", false, `${base}/stop`)); }
    else if (a.queue) {
      // a held item is a person's to put back or take out; one that is not now needs nobody, so it only offers the way out
      const at = `/v1/queue/items/${encodeURIComponent(a.queue.item)}`, off = a.noQueue ?? null;
      if (a.queue.ending !== "not_now") out.push({ ...post("put_back", "Put it back in the queue", true, `${at}/unhold`), instead: off, confirm: a.queue.ending === "unknown" ? "Look first whether what Loki sent arrived. Put back, Loki goes on from where it stopped." : null });
      out.push({ ...post("stop", "Take it out of the queue", false, `${at}/cancel`), instead: off, confirm: "Loki will not go on with this work. What it did so far stays." });
    }
    else if ((a.on === "start_again" || a.on === null) && a.lines?.can_rerun) out.push(post("start_again", a.lines.left_count > 1 ? `Have Loki fix these ${a.lines.left_count}` : "Start it again", true, `${base}/retry`));
    else if ((a.on === "review" || (a.on === "start_again" && a.lines?.who === "you")) && a.prUrl) out.push({ id: "open_pr", label: "Review the pull request", primary: true, method: "LINK", path: a.prUrl, body: null, ask: [], confirm: null, instead: null });
    out.push({ id: "open", label: "Open it", primary: false, method: "LINK", path: `#run/${encodeURIComponent(a.run.source_id)}/${encodeURIComponent(a.run.run_id)}`, body: null, ask: [], confirm: null, instead: null });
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
      why: `A build is there and nobody has accepted it.${reason ? ` ${sentence(reason)}` : ""}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null,
      actions: [
        { id: "accept", label: "Accept it", primary: true, method: "POST", path: "/v1/ship/accept", body, ask, confirm: null, instead: null },
        { id: "roll_back", label: "Roll it back", primary: false, method: "POST", path: "/v1/ship/rollback", body, ask: x.environment === "production" ? [...ask, { name: "confirm", label: "Type production to confirm", required: true }] : ask, confirm: "This takes the last deploy back, code and data.", instead: null },
      ],
    } satisfies Need;
  });
}
/** Every deploy of this machine that waits for a yes. The caller has checked that the viewer is the owner on this machine. */
export const heldDeployNeeds = (ctx: RouteCtx): Need[] => repositories(ctx.repoDir, null).flatMap(({ key }) => needsOfDeploys(key, readShip(recordDir(key))));

/** A run the watch paused that nobody has resumed or finished since: a hold, in the watch's own sentence (work.ts pausedRuns reads them). */
export function needsOfWatch(ctx: RouteCtx, actor: ReturnType<typeof currentActor>, canAct = true): Need[] {
  return pausedRuns(ctx.db, actor).map((x) => {
    const origin = ctx.db.$client.query("select origin_repo o from runs where source_id = ? and run_id = ?").get(x.source_id, x.run_id) as { o: string | null } | null | undefined;
    const run = { source_id: x.source_id, run_id: x.run_id }, why = sentence(x.why ?? "The watch saw something that stands out and paused the run");
    const odd: Odd = { kind: "paused", say: why };
    return { id: `watch:${x.source_id}/${x.run_id}`, kind: "hold", title: "Loki paused this run", repo: origin?.o ?? null, why, at: x.at, link: `#run/${encodeURIComponent(x.source_id)}/${encodeURIComponent(x.run_id)}`, run, question: null, items: [], pr_url: null, goal: null,
      lines: null, odd, actions: actionsOf({ run, on: "paused", lines: null, odd, prUrl: null, canAct }) } satisfies Need;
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
export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/needs", (c) => {
    const actor = currentActor();
    const answer = !actor || actor.kind === "owner" || actor.scopes.includes("runs:write");
    const canAct = ownerHere(ctx, c), canDistrust = mayDistrust(), first = !c.req.query("cursor");
    // the ship records are files of this machine, so only its owner reads them; they are counted on every page and listed with the first
    const deploys = canAct ? heldDeployNeeds(ctx) : [];
    const w = listWork(db, { goals: goalsSeenBy(ctx, c), bucket: "needs", view: ownView(), limit: PAGE, cursor: c.req.query("cursor") || undefined, heldDeploys: deploys.map((n) => n.repo ?? ""), withOdd: first });
    const total = w.counts.needs;
    if (!answer) return c.json({ items: [], odd: [], total: 0, next_cursor: null, can: { answer }, others: total } satisfies NeedsAnswer);
    const card = (run: string): QuestionCard | null => {
      const row = ctx.sqlite?.query("select source_id s from runs where run_id = ? order by started_at desc limit 1").get(run) as { s: string } | null | undefined;
      return row ? blockedCard(loadEvents(db, row.s, run), "SPEC_CONFLICT") : null;
    };
    const items = w.goals.flatMap((g) => needsOfGoal(g, card));
    if (first) items.push(...deploys);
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
      const base = { id: x.id, title: x.title, repo: x.origin_repo, why: x.waiting?.why ?? "", at: x.queue?.since ?? x.latest.ended_at, link: `#work/${encodeURIComponent(x.change_id)}`, run, question: null, items: [], pr_url: x.pr?.url ?? null, goal: null, lines: x.lines, odd: x.odd };
      const open: NeedAction[] = actionsOf({ run, on: null, lines: null, odd: null, prUrl: null, canAct });
      const full = actionsOf({ run, on: x.waiting?.on ?? null, lines: x.lines, odd: x.odd, prUrl: x.pr?.url ?? null, canAct, canDistrust, queue: x.queue, noQueue: noQueue(ctx) });
      if (x.waiting?.on === "answer") {
        items.push({ ...base, kind: "question", question: blockedCard(loadEvents(db, run.source_id, run.run_id), "SPEC_CONFLICT"), actions: open });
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
    const oddNeeds: Need[] = first ? w.odd_list.map((o) => {
      const lines = resultLines(db, o.run.source_id, o.run.run_id);
      return { id: `odd:${o.id}`, kind: "hold", title: o.title, repo: o.origin_repo, why: o.odd.say, at: o.at, link: `#run/${encodeURIComponent(o.run.source_id)}/${encodeURIComponent(o.run.run_id)}`, run: o.run, question: null, items: [], pr_url: null, goal: null,
        lines, odd: o.odd, actions: actionsOf({ run: o.run, on: null, lines, odd: o.odd, prUrl: null, canAct, canDistrust }) } satisfies Need;
    }) : [];
    return c.json({ items, odd: oddNeeds, total, next_cursor: w.next_cursor, can: { answer }, others: 0 } satisfies NeedsAnswer);
  });
}
