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
import { currentActor, runInOrg } from "../auth.ts";
import { loadEvents } from "../runs.ts";
import { itemState, runView } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import type { GoalView } from "./programs.ts";
import { repositories } from "./ship.ts";
import { goalsSeenBy, listWork, ownView } from "./work.ts";

/** question: something only a person can say. approval: a yes. hold: Loki stopped and a person has to look or do something elsewhere. */
export type NeedKind = "question" | "approval" | "hold";
export interface NeedItem { id: string; plain: string; file: string | null }
export interface Need {
  id: string;
  kind: NeedKind;
  title: string;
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
}
export interface NeedsAnswer { items: Need[]; total: number; next_cursor: string | null; /** what this person may do; a viewer may do neither */ can: { answer: boolean }; /** what waits on other people, for one who may answer nothing */ others: number }

type Rec = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const typed = (summary: string): QuestionCard => ({ summary, choices: [], details: summary, source: "fallback", decidable: false });
const sentence = (s: string): string => {
  const said = s.trim().replace(/[.\s]+$/, "");
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[?!]$/.test(said) ? "" : "."}`;
};

/** What one goal waits for: each open question of its parts, each ask of its ledger nobody answered, and what holds it. */
export function needsOfGoal(g: GoalView, cardOf: (runId: string) => QuestionCard | null): Need[] {
  const base = { title: g.goal, repo: g.origin ?? g.repo, at: null, link: `#goal/${encodeURIComponent(g.program_id)}`, run: null, items: [], pr_url: null };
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

/** A build that was put in an environment and that nobody accepted: the checks after the deploy left it for a person. */
export function needsOfDeploys(repo: string, lines: readonly ReadLine[]): Need[] {
  return standings(lines).filter((x) => x.state === "held").map((x) => {
    const reason = text((lines.findLast((l) => l.id === x.deploy)?.data["decision"] as { reason?: unknown } | null | undefined)?.reason);
    return {
      id: `deploy:${repo}:${x.target}:${x.environment}`, kind: "hold", title: `${x.target} in ${x.environment}`, repo, at: x.at, link: `#deploys?repo=${encodeURIComponent(repo)}`,
      why: `A build is there and nobody has accepted it.${reason ? ` ${sentence(reason)}` : ""}`, run: null, question: null, items: [], pr_url: null, goal: null,
    };
  });
}

/** A run the watch paused (loki-ts util/drift_watch.ts, event watch.paused) that nobody has resumed or finished since: a hold, in the watch's own sentence.
 *  A pause holds a live run at its next stage, and going on writes no run.resumed: the next stage that starts is what says it went on.
 *  Only the newest pause of a run counts. A person of one organisation sees the runs of theirs. */
export function needsOfWatch(ctx: RouteCtx, actor: ReturnType<typeof currentActor>): Need[] {
  const rows = ctx.db.$client.query(`select p.source_id s, p.run_id r, p.ts ts, p.data d from events p where p.type = 'watch.paused'
    and p.seq = (select max(x.seq) from events x where x.source_id = p.source_id and x.run_id = p.run_id and x.type = 'watch.paused')
    and not exists (select 1 from events y where y.source_id = p.source_id and y.run_id = p.run_id and y.seq > p.seq and y.type in ('run.resumed', 'run.completed', 'stage.started'))
    order by p.ts desc limit 100`).all() as { s: string; r: string; ts: string; d: string }[];
  const out: Need[] = [];
  for (const x of rows) {
    if (actor && actor.kind !== "owner" && !runInOrg(ctx.db, x.s, x.r, actor)) continue;
    let why: string | null = null;
    try { why = text((JSON.parse(x.d) as Rec).why); } catch { /* an unreadable line says nothing */ }
    const origin = ctx.db.$client.query("select origin_repo o from runs where source_id = ? and run_id = ?").get(x.s, x.r) as { o: string | null } | null | undefined;
    out.push({ id: `watch:${x.s}/${x.r}`, kind: "hold", title: "Loki paused this run", repo: origin?.o ?? null, why: sentence(why ?? "The watch saw something that stands out and paused the run"), at: x.ts,
      link: `#run/${encodeURIComponent(x.s)}/${encodeURIComponent(x.r)}`, run: { source_id: x.s, run_id: x.r }, question: null, items: [], pr_url: null, goal: null });
  }
  return out;
}

const PAGE = 50;
export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/needs", (c) => {
    const actor = currentActor();
    const answer = !actor || actor.kind === "owner" || actor.scopes.includes("runs:write");
    const w = listWork(db, { goals: goalsSeenBy(ctx, c), bucket: "needs", view: ownView(), limit: PAGE, cursor: c.req.query("cursor") || undefined });
    const total = w.counts.needs;
    if (!answer) return c.json({ items: [], total: 0, next_cursor: null, can: { answer }, others: total } satisfies NeedsAnswer);
    const card = (run: string): QuestionCard | null => {
      const row = ctx.sqlite?.query("select source_id s from runs where run_id = ? order by started_at desc limit 1").get(run) as { s: string } | null | undefined;
      return row ? blockedCard(loadEvents(db, row.s, run), "SPEC_CONFLICT") : null;
    };
    const items = w.goals.flatMap((g) => needsOfGoal(g, card));
    // the ship records are files of this machine, so only its owner reads them, and once: with the first page
    if ((!actor || actor.kind === "owner") && ctx.act === ctx.app && ctx.peerIsLoopback(c) && !c.req.query("cursor")) {
      items.push(...repositories(ctx.repoDir, null).flatMap(({ key }) => needsOfDeploys(key, readShip(recordDir(key)))));
    }
    // a run the watch paused is one hold, in the watch's sentence: it replaces the plain row work.ts would show for the same run
    const paused = c.req.query("cursor") ? [] : needsOfWatch(ctx, actor);
    const isPaused = (r: { source_id: string; run_id: string }): boolean => paused.some((n) => n.run?.source_id === r.source_id && n.run?.run_id === r.run_id);
    items.push(...paused);
    for (const x of w.work) {
      if (isPaused(x.latest)) continue;
      const run = { source_id: x.latest.source_id, run_id: x.latest.run_id };
      const base = { id: x.id, title: x.title, repo: x.origin_repo, why: x.waiting?.why ?? "", at: x.latest.ended_at, link: `#work/${encodeURIComponent(x.change_id)}`, run, question: null, items: [], pr_url: x.pr?.url ?? null, goal: null };
      if (x.waiting?.on === "answer") {
        items.push({ ...base, kind: "question", question: blockedCard(loadEvents(db, run.source_id, run.run_id), "SPEC_CONFLICT") });
        continue;
      }
      // a TESTED run waits for a yes to each item; chat asks for the same ones
      const v = x.waiting?.on === "decide" || x.waiting?.on === "review" ? runView(db, run.source_id, run.run_id) : null;
      const state = v && v.receipt && v.label === DISPLAY_READY && ctx.sqlite ? itemState(ctx.sqlite, v) : null;
      const open = state?.items.filter((i) => i.decision !== "fair") ?? [];
      if (open.length > 0) items.push({ ...base, kind: "approval", why: `${open.length === 1 ? "One thing needs" : `${open.length} things need`} a yes from a person before it can be merged.`, items: open.map((i) => ({ id: i.id, plain: i.plain, file: i.file })) });
      else if (state?.all_fair) items.push({ ...base, kind: "approval", why: base.pr_url ? "Everything that held it is approved. Review the pull request, then merge it." : "Everything that held it is approved. Open its page to publish it." });
      else items.push({ ...base, kind: x.waiting?.on === "review" ? "approval" : "hold" });
    }
    return c.json({ items, total: total + paused.filter((n) => !w.work.some((x) => x.latest.source_id === n.run?.source_id && x.latest.run_id === n.run?.run_id)).length, next_cursor: w.next_cursor, can: { answer }, others: 0 } satisfies NeedsAnswer);
  });
}
