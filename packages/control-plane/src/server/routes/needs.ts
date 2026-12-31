// GET /v1/needs (#959): everything that waits on the person who asks, with the question or the reason in plain words and what can be done about it from
// the page. New file: routes/work.ts decides what is waiting (waitingOf, the one rule) and lists pieces of work; it does not carry the question itself,
// the items that wait for a yes, or a goal's own asks. This route adds those to the same list and decides nothing again.
//
// Nothing is answered here. A question is answered, and an item approved, on the routes team chat and the tracker use (POST .../answer, POST .../decisions,
// loki-ts features/runner_entry.ts), so an answer reaches the run the same way from every place.
import { goalConflictNeeds } from "./backlog.ts";
import { rollbackPrompt } from "../../../../../loki-ts/src/cli/registry.ts";
import { canStart } from "./start.ts";
import { maySayYes, yesIsSaid } from "./providers.ts";
import { awayStore } from "../actor.ts";
import { CUT_AGAIN, CUT_GOES_ON, cutFailed, wentOnAll } from "../reconcile.ts";
import { actsFromAway } from "./control.ts";
import { statSync } from "node:fs";
import { DISPLAY_READY, isSignInStep, NEEDS_YES, NO_MODEL } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import type { QuestionCard } from "../../../../../loki-ts/src/engine10/events.ts";
import { readShip, shipFile, standings, type ReadLine } from "../../../../../loki-ts/src/ship/ledger.ts";
import { NOT_ALL_BACK, readRecords, UNREADABLE_DELIVERIES } from "../../../../../loki-ts/src/ship/deliver.ts";
import { personArms, type DeliveryAsks } from "../../../../../loki-ts/src/ship/deliver_local.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { canWrite, openPrItems, openReviewComments, seenOnThisMachine } from "../../../../../loki-ts/src/util/pr_lessons.ts";
import { defaultGh, type GhRunner } from "../repos.ts";
import { recordDir } from "../../../../../loki-ts/src/util/repo_record.ts";
import { paymentIncidents } from "../../../../../loki-ts/src/ship/after_ship.ts";
import { productionPolicy } from "../../../../../loki-ts/src/ship/targets.ts";
import { folderOf } from "../lines_keeper.ts";
import { blockedCard } from "../answer.ts";
import { isAgentActor } from "../agent_actor.ts";
import { ranOf, riskOf, sayWrong, type RanView, type RiskView } from "../risk_reading.ts";
import { clean } from "./decisions.ts";
import { currentActor, personKey } from "../auth.ts";
import { noNewStart, resultLines, type ResultLines } from "../result_lines.ts";
import { CARD_COLUMNS, envelopeOf, loadEvents, runRow, titleOf } from "../runs.ts";
import { fromAhead, rowsAhead, together } from "../../db/reads.ts";
import { itemState, runView } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import type { Db } from "../../db/migrate.ts";
import type { Database } from "bun:sqlite";
import { actorStore, type Actor } from "../actor.ts";
import { allowedKinds, NEVER_ALONE, type AloneKind } from "../../../../../loki-ts/src/ship/merge_policy.ts";
import { learningIo, notesWaiting, type ReviewNote } from "./improve.ts";
import { categoryOf, type Category } from "../../../../../loki-ts/src/ship/change.ts";
import { diffStatFor } from "../diffstat.ts";
import { rangeOfRun, tipOf } from "./changes.ts";
import { ROLE_SCOPES, standingNow, startRight } from "../../db/tenancy.ts";
import { stationHold } from "./stations.ts";
import { switchOn } from "./switches.ts";
import type { GoalView } from "./programs.ts";
import { providerReviews, type QueueEnd } from "./queue.ts";
import { batchDigest, batchHold, deliveryFor, deliveryIo, deliveryRole, mergeProof, repositories, signsAs, withRepairs } from "./ship.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { createHash } from "node:crypto";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { policyFor } from "../../db/endpoints.ts";
import { stoppedFor } from "../stopper.ts";
import { agreementOwner, standingOf, type Agreement, type Readings } from "../../../../../loki-ts/src/plan/agreement_standing.ts";
import { closedNothing } from "./backlog.ts";
import { incidentsNow } from "./signals.ts";
import { wideNeeds } from "./wide.ts";
import { serviceReviewNeeds } from "../service_record.ts";
import { toolNeeds } from "../tool_needs.ts";
import { cannotStartAgain, goalPieces, goalWaits, goalsSeenBy, listWork, mayStart, ownerHere, ownView, pausedRuns, refusedRuns, saidOf, checkReads, checksFor, checkSay, uniqueAckRun, type AppRef, type Odd, type PrChecks } from "./work.ts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { within } from "../../db/company.ts";
import { events, localRepos, runs, prOutcomes, prState, workAcks, workIndex } from "../../db/schema.ts";
import { audit } from "../audit.ts";
import { actorLabel } from "../actor.ts";
import { proofMissing, proofSaid, refreshRuns, sigOf, syncWork, waitingRows, type IndexRow, type SigState } from "../work_index.ts";
import { goalInRepo } from "./programs.ts";
import { holeNeeds } from "./holes.ts";
import { actRefusal, mayAct } from "./decisions.ts";
import { probeAllowed } from "./index.ts";

/** question: something only a person can say. approval: a yes. hold: Loki stopped and a person has to look or do something elsewhere. */
export type NeedKind = "question" | "approval" | "hold";
export interface NeedItem { id: string; plain: string; file: string | null; receipt_sha256?: string }
export interface Need {
  /** The proof of the newest attempt as the list of work shows it, from the work index. */
  proof?: { label: string; proven: number; total: number; sig: "checked" | "not_checked" };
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
  /** What people with write access wrote on the pull request that Loki has not answered. The words are another person's: shown as text only. */
  wrote?: Wrote;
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
  /** The host the run may only go on at after a person's yes: what goes there, and the buttons Yes, No and Take the yes back. */
  stand_in?: HostAsk;
  /** Recurring jobs this card is about, each with its own buttons, and old schedules that became none (routes/lines.ts). */
  jobs?: NeedJob[];
  left_out?: { repo: string; name: string; why: string }[];
  /** What the verify stage stored as its reading of the change; null when the need has no finished run or the run has no stored reading. */
  risk: RiskView | null;
  /** The checks its run recorded; absent for a need with no run, null when this viewer may not read the run. */
  ran?: RanView | null;
  /** An approval: what the merge policy of its repository says about this kind of change; null when the kind or the repository is not known. */
  alone_say?: string | null;
  /** The group of the queue it stands in (needsQueue): the one order every page reads. */
  group?: NeedGroup;
  /** Alike changes that wait for a yes: one owner and one kind of change, only a kind the merge policy allows by rule for that repository. */
  alike?: { key: string; label: string; size: number };
  /** The same cause in the same repository: the key under which they are one row, and how many pieces of work it stands for. */
  cause_key?: string | null;
  repeats?: number;
  /** The pieces of work the row stands for when it stands for several, newest first. */
  members?: { id: string; title: string; at: string | null; run_id?: string; source_id?: string }[];
  /** Who asked for the work; the page writes a person only when it is somebody else. */
  asked_by?: string | null;
  owner?: string | null;
  /** True when it waited more than 14 days: it is in the last group, folded shut. */
  stale?: boolean;
  /** When it goes on by itself; null when it waits for a person. */
  due_at?: string | null;
  /** Why it waits, in a few words. */
  short?: string;
  /** Set when a standing take starts this again with no press: the sentence that says so. */
  by_itself?: string | null;
  /** The promises of the change that are proven, of how many; null for what is not a change. */
  promises?: { proven: number; total: number } | null;
}
export interface HostAsk { host: string; name: string; said: boolean; say: string; actions: NeedAction[] }
export interface Wrote { say: string; text: string }
/** The six groups of Needs you, in the order the queue stands in (PLAN 4.1). */
export const NEED_GROUPS = ["harm", "questions", "yes", "review", "stopped", "old"] as const;
export type NeedGroup = (typeof NEED_GROUPS)[number];
export const GROUP_WORDS: Readonly<Record<NeedGroup, string>> = { harm: "Could cause harm", questions: "Questions", yes: "Waiting for your yes", review: "Ready to review", stopped: "Stopped", old: "Older than 14 days" };
export interface NeedJob { id: string; name: string; repo: string; when: string; what: string; note: string | null; actions: NeedAction[] }
/** One thing a person can do about a need. The page draws a button only for an action listed here, asks for each field of ask and adds it to body, and shows instead in place of a button this viewer cannot press. */
export interface NeedAction {
  id: "narrow" | "first_a" | "first_b" | "keep_both" | "fix_holes" | "decide_hole" | "go_on" | "stop" | "start_again" | "put_back" | "ask_again" | "accept" | "roll_back" | "not_trusted" | "open_pr" | "open" | "seen" | "continue" | "wrong_call" | "put_staging" | "put_live" | "take_back" | "put_batch_live" | "open_app" | "off" | "on" | "run_once" | "leave_out" | "pass_anyway" | "merge_one" | "unmerge_one" | "allow_alone" | "approve_note" | "drop_note" | "ack_incident" | "escalate_incident" | "tool_done" | "tool_not_done" | "repair" | "yes_host" | "no_host" | "back_host";
  label: string; primary: boolean; method: "POST" | "DELETE" | "LINK"; path: string; body: Record<string, unknown> | null;
  ask: { name: string; label: string; required: boolean }[]; confirm: string | null; instead: string | null;
}
export interface NeedsAnswer {
  /** The page of the queue in the server's order over the whole queue, repeats folded, each with its group. */
  queue: Need[];
  /** How many each group holds, every item counted (a folded row counts its repeats): they add up to count. */
  groups: Record<NeedGroup, number>;
  /** The one number named Needs you: the badge, the sum of the groups and what Montrics reads. */
  count: number;
  /** The same page for the pages that read the lists they had: items without a reading, changes with one (first page), and what is odd. */
  items: Need[]; /** Needs with a finished run and a stored reading, taken out of items: risky first. First page only. */ changes: Need[]; /** Something odd: edited records, paused runs, runs with refused requests; the first two are also in items. */ odd: Need[]; total: number; next_cursor: string | null; /** what this person may do; a viewer may do neither */ can: { answer: boolean; start: boolean }; /** what waits on other people, for one who may answer nothing */ others: number }

type Rec = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const typed = (summary: string): QuestionCard => ({ summary, choices: [], details: summary, source: "fallback", decidable: false });
const sentence = (s: string): string => {
  const said = s.trim().replace(/[.\s]+$/, "");
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[?!]$/.test(said) ? "" : "."}`;
};

/** The steps of a sign-in with the AI provider, which only a person on the machine that runs the Hub can take. */
// claude keeps its command. Another agent's run says its own step (hold_labels.ts signInNext), so claude's command is never given for it.
export const signInSteps = (then: string, run?: { command?: string | null; next?: string } | null): string[] => {
  const command = run ? run.command : "claude auth login";
  const step = command !== "claude auth login" && run?.next?.startsWith("Sign in or add credit for ") ? `${run.next}.`
    : command ? `Run ${command} and finish the sign-in, or add credit to your AI provider account.` : "Check the API key your AI provider reads, or add credit to your AI provider account.";
  return ["On the machine that runs this Hub, open a terminal.", step, then];
};
/** What one goal waits for, one card for each thing goalWaits (work.ts) names. */
export function needsOfGoal(g: GoalView, cardOf: (runId: string) => QuestionCard | null): Need[] {
  const base = { title: g.goal, repo: g.origin ?? g.repo, at: null, link: `#goal/${encodeURIComponent(g.program_id)}`, run: null, items: [], pr_url: null, lines: null, actions: [], odd: null, steps: [], app: null, risk: null };
  const login = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason === "login";
  return goalWaits(g).map((w): Need => {
    const at = w.since;
    const goal = { program_id: g.program_id, repo: g.repo, run_id: w.run_id, lines: w.lines };
    if (w.kind === "outcome") {
      const inspect: NeedAction = { id: "open", label: "Open outcome evidence", primary: true, method: "LINK", path: base.link, body: null, ask: [], confirm: null, instead: null };
      return { ...base, at, id: w.id, kind: "hold", why: w.why, question: null, goal, actions: [inspect] };
    }
    if (w.kind === "hold" || w.kind === "plan") {
      const go: NeedAction = { id: "continue", label: w.kind === "plan" ? "Look at the plan" : "Continue it", primary: true, method: "LINK", path: base.link, body: null, ask: [], confirm: null, instead: null };
      return { ...base, at, id: w.id, kind: "hold", why: w.why, question: null, goal, actions: [go], steps: login && w.kind === "hold" ? signInSteps("Then press Continue it.") : [] };
    }
    if (w.kind === "approval") return { ...base, at, id: w.id, kind: "approval", why: w.why, question: null, goal };
    return { ...base, at, id: w.id, kind: "question", why: w.why, question: (w.run_id ? cardOf(w.run_id) : null) ?? typed(w.asked ?? ""), goal };
  });
}

/** A person says they have seen what waits on them for this attempt (POST /v1/work/:id/ack). */
type SeenWork = { work: string; source_id: string; run_id: string };
export const seenAction = ({ work, source_id, run_id }: SeenWork): NeedAction => ({ id: "seen", label: "Mark as seen", primary: false, method: "POST", path: `/v1/work/${encodeURIComponent(work)}/ack`, body: { attempt: { source_id, run_id } }, ask: [], confirm: null, instead: null });
/** What a run asks that stopped because the next model or agent runs on a host nobody said yes to, and the run's lines once the yes is given. Null: it asks nothing.
 *  seen: the work and attempt a No is for; it marks the card as seen, and the code stays where it is, as it does with no answer. */
export function hostAsk(db: RouteCtx["db"], lines: ResultLines | null, org: string | null, seen: SeenWork | null): { ask: HostAsk; lines: ResultLines } | null {
  const a = lines?.asks_host;
  if (!lines || !a) return null;
  const { name, host } = a, said = yesIsSaid(db, org, host), at = `/v1/providers/stand-ins/yes${org ? `?org=${encodeURIComponent(org)}` : ""}`;
  const instead = !maySayYes() ? "Only an administrator can say yes to a new host, or take it back." : awayStore.getStore() ? "This yes is given, or taken back, on the computer that runs this Hub." : null;
  const yes = (id: NeedAction["id"], label: string, primary: boolean, method: "POST" | "DELETE"): NeedAction => ({ id, label, primary, method, path: at, body: { host }, ask: [], confirm: null, instead });
  if (said) return { ask: { host, name, said, say: `You said yes: Loki may send code to ${host}.`, actions: [yes("back_host", "Take the yes back", false, "DELETE")] }, lines: { ...lines, next: `Start it again. If the model before it still does not answer, ${name} takes over${host === name ? "" : ` at ${host}`}` } };
  return { ask: { host, name, said, say: `${name} can take over, but ${host === name ? `it sends code to the model service it is set up with on that machine, which Loki cannot name, and nobody has said yes to that` : `it runs at ${host}, and nobody has said yes to that host`}. With a yes, Loki sends it the task, the files it reads and the output of the commands it runs. The yes holds for later runs too, until you take it back.`, actions: [yes("yes_host", "Yes, code may go there", true, "POST"), ...(seen ? [{ ...seenAction(seen), id: "no_host" as const, label: "No, keep it away" }] : [])] }, lines };
}
const THIS_MACHINE = "The person who runs this Hub does this from their own machine.";
const runPath = (r: { source_id: string; run_id: string }): string => `/v1/runs/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}`;
/** Why this viewer cannot ask again for work whose permission was withdrawn, or null when they can. */
const askInstead = (kind: "work" | "repair" | "switch"): string | null => {
  const a = currentActor();
  if (!a || a.kind === "owner") return null;
  if (kind === "switch") return a.kind !== "service" && a.scopes.includes("org:admin") ? null : "An admin of the organisation turns automatic repair on again.";
  return a.kind !== "service" && a.scopes.includes("work:start") ? null : "A person who may start work can ask for this again.";
};
/** The attempt and the items a card showed, as one word: a group yes is for these and no later ones. The UI builds the same (NeedsYou.tsx). */
const attemptMark = (run: { source_id: string; run_id: string }, items: readonly NeedItem[]): string =>
  JSON.stringify([run.source_id, run.run_id, items.map((i) => [i.id, i.receipt_sha256 ?? ""]).sort()]);

/** The buttons for one need, by the case it is in. instead is set on every button this viewer cannot press: stop, retry and resume are the owner's on this machine (canAct),
 *  while any person who may write runs marks one as not trusted (canDistrust, routes/trust.ts). */
export function actionsOf(a: { run: { source_id: string; run_id: string } | null; on: string | null; lines: ResultLines | null; odd: Odd | null; prUrl: string | null; canAct: boolean; canDistrust?: boolean; /** its process ended before the run did */ died?: boolean; /** the page Open it leads to when it is not the run's own */ link?: string; /** the work and the attempt Mark as seen is for */ seen?: SeenWork; /** a person marked this run as not trusted */ distrusted?: boolean; /** its queue item, when the queue holds it or comes back to it */ queue?: QueueEnd | null; /** why this viewer cannot use the queue here, null when they can */ noQueue?: string | null; /** a new start would open a second pull request (noNewStart) */ noStart?: boolean; /** why nobody can start it again from this Hub (work.ts cannotStartAgain), null when it can */ gone?: string | null; /** a new host waits for a yes, which is then the main button */ asking?: boolean }): NeedAction[] {
  const out: NeedAction[] = [], instead = a.canAct ? null : THIS_MACHINE;
  const post = (id: NeedAction["id"], label: string, primary: boolean, path: string, ask: NeedAction["ask"] = []): NeedAction => ({ id, label, primary, method: "POST", path, body: {}, ask, confirm: null, instead: instead ?? (id === "start_again" ? a.gone ?? null : null) });
  if (a.run) {
    const base = runPath(a.run);
    // the stops whose command has a blank: the person fills it in on the card. Never on a run that is not trusted, where nobody has anything to do, or where it would open a second pull request
    const stop = (a.on === "start_again" || a.on === null) && !a.distrusted && !a.noStart && a.lines && a.lines.who !== "nobody" ? a.lines.left_items : [];
    const stoppedBy = (start: string): boolean => stop.some((i) => i.raw.startsWith(start));
    if (a.odd?.kind === "edited" && a.distrusted) { /* it was marked already */ }
    else if (a.queue?.provider_reconciliation) { /* Only the local owner may reconcile a receipt. Never offer replay or cancellation. */ }
    else if (a.odd?.kind === "edited") out.push({ ...post("not_trusted", "Do not trust this run", true, `${base}/distrust`, [{ name: "why", label: "Why", required: true }]), instead: a.canAct || a.canDistrust ? null : THIS_MACHINE });
    else if (a.on === "paused" || a.odd?.kind === "paused") { out.push(post("go_on", "Let it go on", true, `${base}/resume`)); out.push(post("stop", "Stop it", false, `${base}/stop`)); }
    else if (isSignInStep(a.lines) && a.on !== null) out.push(post("start_again", "Start it again", true, `${base}/retry`));
    else if (a.queue?.item) { // no item: a live run that waits for its provider, which has nothing in the queue to take out
      // a held item is a person's to put back or take out; one that is not now needs nobody, so it only offers the way out
      const at = `/v1/queue/items/${encodeURIComponent(a.queue.item)}`, off = a.noQueue ?? null;
      if (a.queue.ask_again) out.push({ id: "ask_again", label: "Ask for it again", primary: true, method: "LINK", path: "", body: { kind: a.queue.ask_again }, ask: [], confirm: null, instead: askInstead(a.queue.ask_again) });
      else if (a.queue.ending !== "not_now") out.push({ ...post("put_back", "Put it back in the queue", true, `${at}/unhold`), instead: off, confirm: a.queue.ending === "unknown" ? "Look first whether what Loki sent arrived. Put back, Loki goes on from where it stopped." : null });
      out.push({ ...post("stop", "Take it out of the queue", false, `${at}/cancel`), instead: off, confirm: "Loki will not go on with this work. What it did so far stays." });
    }
    else if (a.died && !a.noStart) out.push(post("start_again", "Start it again", true, `${base}/retry`));
    else if (stoppedBy("cost limit: ")) out.push(post("start_again", "Start it again with a new limit", true, `${base}/retry`, [{ name: "budget", label: "New cost limit, in USD", required: true }]));
    else if (stoppedBy("no stronger model is allowed: ")) out.push(post("start_again", "Start it again with a stronger model", true, `${base}/retry`, [{ name: "stronger", label: "Stronger model to allow (a model name your provider knows)", required: true }]));
    else if (stoppedBy(`${NEEDS_YES}: `)) out.push(post("start_again", "Start it again", !a.asking, `${base}/retry`));
    else if (stoppedBy(`${NO_MODEL}: `) || stoppedBy("model session failed: ")) out.push(post("start_again", "Start it again", true, `${base}/retry`));
    else if ((a.on === "start_again" || a.on === null) && a.lines?.can_rerun) out.push(post("start_again", a.lines.left_count > 1 ? `Have Loki fix these ${a.lines.left_count}` : "Start it again", true, `${base}/retry`));
    else if (!a.distrusted && (a.on === "review" || (a.on === "start_again" && !!a.lines && !a.lines.can_rerun)) && a.prUrl) out.push({ id: "open_pr", label: "Review the pull request", primary: true, method: "LINK", path: a.prUrl, body: null, ask: [], confirm: null, instead: null });
    const look = a.on === "look";
    out.push({ id: "open", label: look ? "Open its page" : "Open it", primary: look, method: "LINK", path: a.link ?? `#run/${encodeURIComponent(a.run.source_id)}/${encodeURIComponent(a.run.run_id)}`, body: null, ask: [], confirm: null, instead: null });
    if (a.seen) out.push(seenAction(a.seen));
  }
  return out;
}

/** A build that was put in an environment and that nobody accepted: the checks after the deploy left it for a person. Only the owner on this machine reads these (the ship records are files of this machine), so they may press the buttons. */
export function needsOfDeploys(repo: string, lines: readonly ReadLine[]): Need[] {
  return standings(lines).filter((x) => x.state === "held").map((x) => {
    const held = lines.findLast((l) => l.trusted && l.id === x.deploy);
    const reason = text((held?.data["decision"] as { reason?: unknown } | null | undefined)?.reason);
    const unseen = (held?.data["rolled_back"] as { unseen?: boolean } | null | undefined)?.unseen;
    const body = { repo, target: x.target, environment: x.environment, expected_deploy: x.deploy };
    const ask = [{ name: "reason", label: "Reason", required: true }];
    const gitops = held?.data.provider === "gitops";
    const review = `#live?${new URLSearchParams({ repo, open: repo + "|" + x.target, at: x.environment, expected_deploy: x.deploy })}`;
    return {
      id: `deploy:${repo}:${x.target}:${x.environment}`, kind: "hold", title: `${x.target} in ${x.environment}`, repo, at: x.at, link: review,
      why: gitops ? "Open Live to review the original GitOps deployment. A push alone cannot confirm what is serving." : unseen ? "Check which build is running before accepting the rollback. Acceptance may reverse pending migrations." : `A build is there and nobody has accepted it.${reason ? ` ${sentence(reason)}` : ""}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
      actions: gitops ? [] : [
        { id: "accept", label: "Accept it", primary: true, method: "POST", path: "/v1/ship/accept", body, ask, confirm: null, instead: null },
        { id: "roll_back", label: "Take back", primary: false, method: "POST", path: "/v1/ship/rollback", body, ask: x.environment === "production" ? [...ask, { name: "confirm", label: "Type production to confirm", required: true }] : ask, confirm: rollbackPrompt(`${x.target} in ${x.environment}`), instead: null },
      ],
    } satisfies Need;
  });
}
/** Every deploy of this machine that waits for a yes. The caller has checked that the viewer is the owner on this machine. */
export const heldDeployNeeds = (ctx: RouteCtx): Need[] => repositories(ctx.repoDir, null).flatMap(({ key }) => needsOfDeploys(key, readShip(recordDir(key))));

/** What delivery asks of a person: one yes for each batch that is healthy on staging, and one look for each change that was taken back and nobody answered for.
 *  as: the name this viewer signs with. Only a named approver's yes counts, so anybody else reads who can say it. */
export function needsOfDelivery(repo: string, v: Omit<DeliveryAsks, "taken_back"> & { taken_back: (DeliveryAsks["taken_back"][number] & { repair?: { say: string } | null; can_repair?: boolean })[] }, as: string | null): Need[] {
  const named = (changes: readonly string[]): string => {
    const titles = changes.map((c) => v.changes.find((x) => x.change === c)?.title.trim().replace(/[.\s]+$/, "") || `pull request ${c}`);
    return `${titles.slice(0, 3).join("; ")}${titles.length > 3 ? `; and ${titles.length - 3} more` : ""}`;
  };
  // when the last of them came to wait
  const since = (changes: readonly string[]): string | null =>
    v.changes.filter((x) => changes.includes(x.change)).flatMap((x) => x.steps.filter((s) => s.state === "waiting_for_yes").slice(0, 1).map((s) => s.at)).sort().at(-1) ?? null;
  const notMine = (approvers: readonly string[]): string | null =>
    as !== null && approvers.includes(as) ? null : (approvers.length ? `The yes to production comes from ${approvers.join(" or ")}.` : "Nobody is named to say yes to production yet. Add a person under production.approvers in .loki/policies.json. Where the target lists its own approvers, add one of those names.") + (as === null ? "" : ` You are signed in as ${as}.`);
  const base = { repo, link: `#repo/${encodeURIComponent(repo)}/delivery`, run: null, question: null, items: [], goal: null, lines: null, odd: null, steps: [], app: null, risk: null };
  const act = (a: Pick<NeedAction, "id" | "label" | "primary" | "path" | "body"> & Partial<NeedAction>): NeedAction => ({ method: "POST", ask: [], confirm: null, instead: null, ...a });
  const hold = v.hold ?? (v.unreadable ? { kind: "unreadable" as const, change: null, say: UNREADABLE_DELIVERIES } : null);
  const held = hold ? v.changes.find(c => c.change === hold.change) : undefined;
  const review: Need[] = hold ? [{
    ...base, id: `delivery:review:${repo}`, kind: "hold", actions: [], at: held?.steps.at(-1)?.at ?? null, pr_url: held?.pr_url ?? null,
    title: hold.kind === "cancellation" ? "Confirm merge cancellation" : hold.kind === "unreadable" ? "Delivery history needs review" : "Review delivery before release",
    why: held ? `${named([held.change])}. ${hold.say}` : hold.say,
  }] : [];
  const batches = (hold ? [] : v.batches).map((b): Need => ({
    ...base, id: `delivery:${repo}:${b.target}:${b.commit}`, kind: "approval", at: since(b.changes), pr_url: null,
    title: b.rehearsal ? `Staging rehearsal passed for ${b.target}` : b.changes.length === 1 ? "1 change is healthy on staging" : `${b.changes.length} changes are healthy on staging`,
    // a recorded yes is not asked for again; the button stays, since it runs the delivery step
    why: `${b.yes_by ? `${b.yes_by} said yes; the next delivery pass ${b.rehearsal ? "runs the production rehearsal" : b.changes.length === 1 ? "puts it live" : "puts them live"}.` : b.rehearsal ? "Rehearse production locally?" : b.changes.length === 1 ? "Put it live?" : "Put them live?"} ${named(b.changes)}. Target ${b.target}, build ${b.commit.slice(0, 12)}.`,
    actions: [act({ id: "put_batch_live", label: b.rehearsal ? "Rehearse production" : b.changes.length === 1 ? "Put it live" : "Put them live", primary: true,
      path: "/v1/ship/delivery/yes", body: { repo, target: b.target, commit: b.commit, target_sha256: b.target_sha256, digest: batchDigest(b) },
      ask: [{ name: "confirm", label: "Type production to confirm", required: true }], instead: notMine(b.approvers) ?? batchHold(v, b) })],
  }));
  const taken = v.taken_back.filter((t) => !t.answered).map((t): Need => ({
    ...base, id: `delivery:taken:${repo}:${t.change}`, kind: "hold", title: `${t.say.startsWith(NOT_ALL_BACK) ? "Not taken back" : "Taken back"}: ${named([t.change])}`, why: `A journey failed on the live app after this change. ${t.say}${t.repair ? ` ${t.repair.say}` : ""}`, at: t.at, pr_url: t.pr_url,
    actions: [
      ...(!hold && t.can_repair === true ? [act({ id: "repair", label: "Start a repair", primary: !t.revert_url, path: "/v1/ship/delivery/repair", body: { repo, change: t.change }, confirm: "Loki starts one piece of work that looks for the cause and proposes a fix as a new pull request. It costs one run." })] : []),
      ...(t.revert_url ? [act({ id: "open_pr", label: "Open the revert", primary: true, method: "LINK", path: t.revert_url, body: null })] : []),
      act({ id: "wrong_call", label: "This was a wrong call", primary: false, path: "/v1/ship/delivery/wrong-call", body: { repo, change: t.change } }),
      ...(!hold && v.can.includes("on") ? [act({ id: "on", label: "Turn delivery on", primary: false, path: "/v1/ship/delivery/on", body: { repo }, confirm: "Delivery goes on for every target, with no money limit and no end date. To set them, turn it on from the repository page." })] : []),
    ],
  }));
  const failing = v.failing.map((f): Need => ({
    ...base, id: `delivery:failing:${repo}:${f.change}`, kind: "hold", title: `A journey fails on the live app: ${named([f.change])}`, why: f.say, at: f.at, pr_url: f.pr_url,
    actions: f.step === null ? [] : [act({ id: "take_back", label: "Take this change back", primary: true, path: "/v1/ship/delivery/undo", body: { repo, change: f.change, step: f.step }, confirm: "This takes the change off production." })],
  }));
  // a change that waits for a yes and can be put in no batch says what is missing, with nothing to approve
  const carded = new Set([...v.batches.flatMap((b) => b.changes), ...v.taken_back.map((t) => t.change), ...v.failing.map((f) => f.change)]);
  const stuck = (hold ? [] : v.waiting ?? []).filter((w) => !carded.has(w.change)).map((w): Need => ({
    ...base, id: `delivery:waiting:${repo}:${w.change}`, kind: "hold", title: `Cannot go live yet: ${named([w.change])}`, why: w.why, at: since([w.change]), pr_url: v.changes.find((c) => c.change === w.change)?.pr_url ?? null, actions: [],
  }));
  return [...failing, ...review, ...taken, ...batches, ...stuck];
}
/** Letting a kind merge alone is an administrator's (routes/improve.ts), and a person's: never an agent's or a service's. */
const mayAllowAlone = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (!isAgentActor(a) && a.kind === "user" && a.scopes.includes("work:start") && a.scopes.includes("org:admin")); };
/** The kinds that have earned merging alone and that nobody has allowed or taken back: one card each. Nothing is allowed without the press. */
export function needsOfAlone(repo: string, kinds: readonly AloneKind[]): Need[] {
  return kinds.filter((k) => k.record.meets && !k.allowed && !k.taken_back && !NEVER_ALONE.includes(k.category)).map((k): Need => ({
    id: `alone:${repo}:${k.category}`, kind: "approval", title: `Changes of kind ${k.category} have earned merging without you`, repo, why: k.record.say, at: null, link: `#repo/${encodeURIComponent(repo)}/knowledge`,
    run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
    actions: [{ id: "allow_alone", label: "Let these merge alone", primary: false, method: "POST", path: "/v1/learning/alone/allow", body: { repo, kind: k.category }, ask: [], confirm: `Loki asks the code host to merge changes of this kind when the rules pass, once a GitHub App ID is signed for it (loki merge policy allow ${k.category} --by NAME --github-app-id N). Until then a person merges. You can take it back on the Knowledge tab of this repository.`, instead: null }],
  }));
}
const alones = new WeakMap<RouteCtx["db"], { repo: string; other?: string; kinds: AloneKind[] }[]>();
function aloneNeeds(ctx: RouteCtx): Need[] {
  const a = currentActor();
  if (!mayAllowAlone() || (a && a.kind !== "owner" && a.repos !== null)) return [];
  return (alones.get(ctx.db) ?? []).filter((x) => !a || a.kind === "owner" || tenantOf(ctx.db, x.repo) === a.orgId).flatMap((x) => otherHostCards(needsOfAlone(x.repo, x.kinds), x.other));
}
/** The record of what may merge alone reads every run of a repository and its git log, so it is read again only when a person or Loki wrote about it, or after this long. */
const ALONE_MS = 10 * 60_000;
const aloneRead = new Map<string, { stamp: string; at: number; kinds: AloneKind[] }>();
async function aloneKinds(key: string, dir: string): Promise<AloneKind[]> {
  const at = statSync(shipFile(recordDir(key)), { throwIfNoEntry: false }), stamp = at ? `${at.mtimeMs} ${at.size}` : "none", had = aloneRead.get(dir);
  if (had && had.stamp === stamp && Date.now() - had.at < ALONE_MS) return had.kinds;
  // the state learningIo reads is the whole AloneState of ship/merge_policy.ts
  const kinds = (await learningIo.aloneState(dir)).kinds as AloneKind[];
  aloneRead.set(dir, { stamp, at: Date.now(), kinds });
  return kinds;
}
/** What aloneKinds read last for this folder; undefined when it was not read. */
function aloneKept(dir: string): AloneKind[] | undefined { return aloneRead.get(dir)?.kinds; }
const NO_NOTE_CONFIRM = "The note is removed. Runs never read it.";
/** One card for each note that waits for a yes. The words are a reviewer's: data, shown as text, and a yes or a no counts only for the words shown. */
export function needsOfNotes(repo: string, notes: readonly ReviewNote[]): Need[] {
  return notes.map((n): Need => {
    const from = n.from === "taken_back" ? `From change ${n.number}, which was taken back.` : n.from === "closed" ? `From pull request ${n.number}, which was closed without merging.` : `From a review of pull request ${n.number}.`;
    const act = (id: "approve_note" | "drop_note", label: string, verb: string, confirm: string | null): NeedAction => ({ id, label, primary: id === "approve_note", method: "POST", path: `/v1/learning/reviews/${encodeURIComponent(n.id)}/${verb}`, body: { repo, shown: n.shown }, ask: [], confirm, instead: null });
    const page = `#repo/${encodeURIComponent(repo)}/knowledge`;
    return {
      id: `note:${repo}:${n.id}`, kind: "approval", title: `A note from pull request ${n.number} waits for your yes`, repo, why: `${from} The note: "${n.text}"`, at: n.at, link: page,
      run: null, question: null, items: [], pr_url: n.pr_url, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
      actions: [act("approve_note", "Yes, later runs may read it", "approve", null), act("drop_note", "No, drop it", "drop", NO_NOTE_CONFIRM),
        { id: "open", label: "It replaces an older note, or has an end", primary: false, method: "LINK", path: page, body: null, ask: [], confirm: null, instead: null }],
    };
  });
}
const waitingNotes = new WeakMap<RouteCtx["db"], ReturnType<typeof notesWaiting>>();
/** Only for a person the two routes let through: never an agent, a service, a viewer or a person held to some repositories. */
function noteNeeds(ctx: RouteCtx): Need[] {
  const a = currentActor();
  if (a && a.kind !== "owner" && (a.kind !== "user" || isAgentActor(a) || a.repos !== null || !a.scopes.includes("work:start"))) return [];
  return (waitingNotes.get(ctx.db) ?? []).filter((x) => !a || a.kind === "owner" || tenantOf(ctx.db, x.repo) === a.orgId).flatMap((x) => needsOfNotes(x.repo, x.notes));
}
/** The merges a person armed and nobody took back, as `owner/name#number`, last read with the delivery views. */
const armedByPerson = new WeakMap<RouteCtx["db"], Set<string>>();
/** The delivery views last read. The queue is made without waiting, so GET /v1/needs reads them just before it. */
/** Cards of a repository that shares its owner/name with the one an owner/name acts on (github.com's, else none): named with their host, and with no button,
 *  because the delivery routes take owner/name and a press would act on the other one. */
export const otherHostCards = (cards: Need[], key: string | undefined): Need[] => (key === undefined ? cards : cards.map((n) => ({ ...n, id: `${n.id}@${key}`, title: `${n.title} (${key})`,
  actions: n.actions.map((x) => (x.method === "LINK" ? x : { ...x, instead: `Another repository here has the same owner/name, so do this in a checkout of ${key}.` })) })));
/** For each record key: the key itself when another host's repository of the same owner/name is the one a button would reach, else undefined. */
const otherHost = (keys: readonly string[]): ((key: string) => string | undefined) => (key) => {
  const slug = key.slice(key.indexOf("/") + 1);
  return key !== `github.com/${slug}` && keys.some((k) => k !== key && k.slice(k.indexOf("/") + 1) === slug) ? key : undefined;
};
const deliveries = new WeakMap<RouteCtx["db"], { repo: string; other?: string; view: DeliveryAsks }[]>();
async function readDeliveries(ctx: RouteCtx): Promise<void> {
  const out: { repo: string; other?: string; view: DeliveryAsks }[] = [], armed = new Set<string>();
  const here = repositories(ctx.repoDir, null), other = otherHost(here.map((r) => r.key));
  for (const { key, dir } of here) {
    try {
      for (const change of personArms(recordDir(key)).keys()) armed.add(`${key.split("/").slice(1).join("/")}#${change}`.toLowerCase());
      // a repository that delivery never touched has no record, and no card
      const rows = readRecords(recordDir(key));
      if (rows.length || rows.unreadable) out.push({ repo: key.split("/").slice(1).join("/"), other: other(key), view: deliveryIo.deliveryAsks(dir) });
    } catch (e) {
      process.stderr.write(`loki-control: delivery of ${key} not read: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  deliveries.set(ctx.db, out);
  armedByPerson.set(ctx.db, armed);
  try {
    waitingNotes.set(ctx.db, notesWaiting(ctx.db));
  } catch (e) {
    process.stderr.write(`loki-control: notes that wait not read: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  if (!mayAllowAlone()) return;
  const kinds: { repo: string; other?: string; kinds: AloneKind[] }[] = [];
  for (const { key, dir } of repositories(ctx.repoDir, null)) {
    try {
      kinds.push({ repo: key.split("/").slice(1).join("/"), other: other(key), kinds: await aloneKinds(key, dir) });
    } catch (e) {
      process.stderr.write(`loki-control: what may merge alone in ${key} not read: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  alones.set(ctx.db, kinds);
}
/** The delivery, merge-alone and note cards this person may act on, of the repositories of their organisation, and the service reviews that are due. */
export function deliveryNeeds(ctx: RouteCtx): Need[] {
  const may = deliveryRole(), a = currentActor();
  // GET /v1/ship/services is declared `machine` (auth.ts): only the owner of this machine is served the service record, so nobody else gets its cards
  const services = !a || a.kind === "owner" ? serviceReviewNeeds(repositories(ctx.repoDir, null)) : [];
  const alone = [...aloneNeeds(ctx), ...noteNeeds(ctx), ...services];
  // the delivery routes are not in HELD_ROUTES (auth.ts): a person held to some repositories is refused every one of them
  const held = !!a && a.kind !== "owner" && a.repos !== null;
  const as = may.act || may.write ? signsAs() : null;
  // a named approver who may write runs but not start work gets the card their yes is taken from, and no other
  if (!may.act && (!may.write || as === null || held)) return alone;
  const cards = (deliveries.get(ctx.db) ?? []).filter((d) => a!.kind === "owner" || (tenantOf(ctx.db, d.repo) === a!.orgId && (a!.repos === null || a!.repos.includes(d.repo.toLowerCase())))).flatMap((d) => {
    // a repair is recorded by owner/name alone, so a second host's card claims none
    if (may.act) return otherHostCards(needsOfDelivery(d.repo, d.other ? deliveryFor(d.view, may) : withRepairs(ctx.db, deliveryFor(d.view, may), d.repo, canStart(ctx.db.$client, !!ctx.queue)), as), d.other);
    const view = deliveryFor(d.view, may);
    return otherHostCards(needsOfDelivery(d.repo, { ...view, batches: view.batches.filter((b) => b.approvers.includes(as!)) }, as).filter((n) => n.actions.some((x) => x.id === "put_batch_live")), d.other);
  });
  return [...alone, ...(held ? cards.map((n) => ({ ...n, actions: n.actions.map((x) => (x.method === "LINK" ? x : { ...x, instead: "Someone who sees the whole organisation does this." })) })) : cards)];
}
/** The count of Work holds these cards too, and may be asked before Needs you was after a restart: read them once then. */
export async function deliveriesRead(ctx: RouteCtx): Promise<void> {
  if (!deliveries.has(ctx.db)) await readDeliveries(ctx);
}

/** The repository of each delivery card, for the counts, as jobRepos gives them. */
export const deliveryRepos = (cards: readonly Need[]): string[][] => cards.map((n) => [(n.repo ?? "").toLowerCase()]);

/** The repositories of each card about recurring jobs, for the counts: the cards themselves are made once (routes/lines.ts). */
export const jobRepos = (cards: readonly Need[]): string[][] => cards.map((n) => [...(n.jobs ?? []), ...(n.left_out ?? [])].map((x) => x.repo.toLowerCase()));

/** The repository of each card about one change in every repository, for the counts: a card for several repositories has none, so only an unfiltered count holds it. */
export const wideRepos = (cards: readonly Need[]): string[][] => cards.map((n) => (n.repo ? [n.repo.toLowerCase()] : []));

/** A run the watch paused that nobody has resumed or finished since: a hold, in the watch's own sentence (work.ts pausedRuns reads them). */
export function needsOfWatch(ctx: RouteCtx, actor: ReturnType<typeof currentActor>, canAct = true): Need[] {
  const refused = refusedRuns(ctx.db);
  return together(ctx.db.$client, () => {
  const paused = pausedRuns(ctx.db, actor);
  readCards(ctx.db, paused.map((x) => ({ source: x.source_id, run: x.run_id })));
  return paused.map((x) => {
    const origin = runRow(ctx.db, x.source_id, x.run_id);
    const intake = loadEvents(ctx.db, x.source_id, x.run_id).find((e) => e.type === "stage.completed" && e.stage === "intake");
    const run = { source_id: x.source_id, run_id: x.run_id }, why = sentence(x.why ?? "The watch saw something that stands out and paused the run");
    const places = refused.get(`${x.source_id}/${x.run_id}`)?.places;
    const odd: Odd = { kind: "paused", say: why, ...(places?.length ? { places } : {}) };
    return { id: `watch:${x.source_id}/${x.run_id}`, kind: "hold", title: "Loki paused this run", about: titleOf(intake?.data as Record<string, unknown> | undefined) ?? origin?.issueRef ?? undefined, repo: origin?.originRepo ?? null, why, at: x.at, link: `#run/${encodeURIComponent(x.source_id)}/${encodeURIComponent(x.run_id)}`, run, question: null, items: [], pr_url: null, goal: null,
      lines: null, odd, steps: [], app: null, risk: null, actions: actionsOf({ run, on: "paused", lines: null, odd, prUrl: null, canAct }) } satisfies Need;
  });
  });
}

/** True for a person who may write runs: they may mark one as not trusted from any machine (routes/trust.ts asks the same). An agent's or a service's credential may not. */
export const mayDistrust = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("runs:write")); };

/** Why this viewer cannot put an item back in the queue or take it out from here; null when they can (auth.ts: work:start, and never an agent's or a service's credential). */
export const noQueue = (ctx: Pick<RouteCtx, "queue">): string | null => {
  const a = currentActor();
  if (a && a.kind !== "owner" && (a.kind === "service" || !a.scopes.includes("work:start") || !mayAct(a, "retry").ok)) return "A person who may start work on this Hub puts it back in the queue or takes it out.";
  return ctx.queue ? null : "The queue of this Hub is off, so nothing can be put back from here.";
};

const PAGE = 50, OLD_MS = 14 * 86_400_000;
const TIER_RANK = { high: 0, medium: 1, low: 2 } as const;
const TIER_WORDS: Readonly<Record<string, string>> = { high: "High risk", medium: "Medium risk", low: "Low risk" };
/** A reason in a few words: the whole first sentence when it has at most eight, else up to the last end of a clause inside eight words (a full stop, a comma, a semicolon or before "then"), and the whole sentence when there is none. It never stops in the middle of one. */
export function shortText(s: string): string {
  const first = s.trim().split(/(?<=[.!?])\s+(?=[A-Z])/)[0] ?? "";
  const words = first.split(/\s+/);
  let n = words.length;
  if (n > 8) {
    for (let i = 8; i > 0; i--) {
      if (/[.,;]$/.test(words[i - 1]!) || words[i] === "then") {
        n = i;
        break;
      }
    }
  }
  const cut = words.slice(0, n);
  while (cut.length > 1 && /^(then|and|but|or|so)?[.,;]*$/i.test(cut[cut.length - 1]!)) cut.pop();
  return cut.join(" ").replace(/[.,;\s]+$/, "");
}
const inTime = (ms: number): string => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`);

/** The group a piece of work that waits on a person stands in. A harm comes first whatever else it waits for; a question, a yes and a change to review follow what it waits for; the rest was stopped. */
export const groupOfPiece = (r: Pick<IndexRow, "harm" | "waitingOn">): NeedGroup =>
  r.harm ? "harm" : r.waitingOn === "answer" ? "questions" : r.waitingOn === "decide" ? "yes" : r.waitingOn === "review" || r.waitingOn === "look" ? "review" : "stopped";
/** The group of a card that is not a piece of work: a question of a goal, a plan, a deploy, a paused run, what a job file asks. */
export function groupOfNeed(n: Need): NeedGroup {
  if (n.kind === "question") return "questions";
  if (n.id.startsWith("provider-review:")) return "harm";
  if (n.id.startsWith("job:")) return "stopped";
  if (n.id.startsWith("delivery:review:") || n.id.startsWith("merge-queue:")) return "review";
  if (n.id.startsWith("delivery:waiting:")) return "stopped";
  if (n.id.startsWith("delivery:")) return n.kind === "hold" ? "harm" : "yes";
  if (n.id.startsWith("hole:")) return n.kind === "hold" ? "harm" : "yes";
  if (n.id.startsWith("goal:")) return n.kind === "hold" && !n.id.endsWith(":plan") ? "stopped" : "yes";
  return "yes";
}
/** Why a piece waits, in a few words, from what the index holds. */
function shortOfRow(r: IndexRow, sig: SigState, missing?: string | null): string {
  if (r.harm === "record") return "record changed after it was signed";
  if (r.harm === "refused") return "asked for places it may not reach";
  if (r.harm === "secret") return "secret in the change";
  switch (r.waitingOn) {
    case "answer": return "paused for a decision";
    case "decide": return "items need your yes";
    case "review": case "look": {
      const said = [proofSaid(r.proofLabel, r.proofProven, r.proofTotal, sig, missing), r.risk ? TIER_WORDS[r.risk] : null].filter(Boolean).join(" · ");
      // shortText cuts at a comma, which would drop that the signature was not checked, or what is still missing
      return missing !== undefined || (r.proofLabel === "verified" && sig === "not_checked") ? said : shortText(said);
    }
    case "start_again": return "stopped, Loki can go on";
    case "next_step": return "ended with a next step";
    case "held": return "held for a person";
    case "unknown": return "not known whether it went through";
    default: return "do not merge it";
  }
}
/** Why a card that is not a piece of work waits, in a few words. */
function shortOfNeed(n: Need, now: number, due: string | null): string {
  if (n.id.startsWith("provider-review:")) return "settlement unknown, do not repeat";
  if (n.id.startsWith("deploy:")) return "build waits for your yes";
  if (n.id.startsWith("delivery:review:")) return "delivery needs review";
  if (n.id.startsWith("delivery:failing:")) return "a live check failed";
  if (n.id.startsWith("delivery:waiting:")) return "a change cannot go live yet";
  if (n.id.startsWith("delivery:")) return n.kind === "hold" ? "a change was taken back" : "changes wait to go live";
  if (n.id.startsWith("watch:")) return "paused by the watch";
  if (n.id.startsWith("job:")) return "a recurring job needs a look";
  if (n.id.startsWith("recovery:")) return "recovery was not measured";
  if (n.id.startsWith("alone:")) return "may merge alone if you allow it";
  if (n.id.startsWith("note:")) return "a note waits for your yes";
  if (n.id.startsWith("hole:")) return n.kind === "approval" ? "a fix waits for your go" : "a known hole needs a look";
  if (n.id.endsWith(":plan")) return due ? `builds by itself in ${inTime(Math.max(0, Date.parse(due) - now))}` : "plan waits for your go";
  if (n.kind === "question") return n.goal?.run_id ? "other parts of the goal go on" : "the goal asks you";
  if (n.kind === "approval") return "Loki proposes to leave a line out";
  return shortText(n.why);
}

/** One row of the queue before it is drawn: the group it stands in, the keys it is ordered by, and, for a piece of work, its index row. Repeats are already folded. */
export interface NeedSlot { id: string; group: NeedGroup; at: string | null; due: string | null; risk: number; repo: string | null; by: string | null; cause: string | null; repeats: number; /** the starts behind the row: every attempt of every piece in it */ starts: number; members: NonNullable<Need["members"]>; row: IndexRow | null; need: Need | null; /** the sentence of a card Loki takes itself */ self?: string; /** why a card a restart cut waits for a person after all */ cut?: string }
/** The title of a row that stands for several pieces: how many starts they took when that is more than their number. */
export const stoppedTitle = (s: Pick<NeedSlot, "starts" | "repeats">): string => (s.starts > s.repeats ? `${s.starts} starts from ${s.repeats} tasks stopped` : `${s.repeats} starts stopped`);
export interface NeedsQueue { /** every row, in the one order of the queue */ slots: NeedSlot[]; /** each group counts every item, a folded row for as many as it stands for */ groups: Record<NeedGroup, number>; /** the one number named Needs you: the badge, the sum of the groups, the tile of Montrics */ count: number }
export interface NeedsFilter { repo?: string; person?: string }
// a card may hold the repository with its host (github.com/owner/name): one rule for both forms, as the counts of the Work list have (routes/work.ts)
const sameRepo = (have: string | null, want: string): boolean => { const h = (have ?? "").toLowerCase(), w = want.toLowerCase(); return h === w || h.endsWith(`/${w}`); };

/** Only the newest observation on the latest attempt can speak for a change.
 * A replacement, clear or unreadable observation retires the previous advice.
 * Neither the event nor its owner grants permission or supplies a link. */
function queueReviews(ctx: RouteCtx, view: ReturnType<typeof ownView>) {
  const rows = ctx.db.select({ work: workIndex.id, repo: runs.originRepo, change: runs.changeId, url: runs.prUrl,
    state: prOutcomes.state, current: prState.state, revision: prOutcomes.headSha, checked: prOutcomes.checkedAt,
    statusChecked: prState.checkedAt, at: events.ts, data: events.data })
    .from(events)
    .innerJoin(runs, and(eq(events.sourceId, runs.sourceId), eq(events.runId, sql`'merge-queue-' || ${runs.runId}`)))
    .innerJoin(workIndex, and(eq(workIndex.latestSource, runs.sourceId), eq(workIndex.latestRun, runs.runId)))
    .leftJoin(prOutcomes, eq(prOutcomes.prUrl, runs.prUrl))
    .leftJoin(prState, eq(prState.prUrl, runs.prUrl))
    .where(and(eq(events.type, "merge_queue.observed"), eq(runs.tampered, 0), eq(runs.conflict, 0),
      view ? within(view, runs.orgId, runs.originRepo) : undefined))
    .orderBy(desc(events.seq)).all();
  const latest = new Set<string>(), reviews = new Map<string, Need>();
  for (const r of rows) {
    if (latest.has(r.work)) continue;
    latest.add(r.work);
    const d = r.data as Record<string, unknown> | null;
    const repo = r.repo?.replace(/^github\.com\//i, "");
    const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d{0,8})$/.exec(r.url ?? "");
    if (!d || !repo || !r.change || !pr || pr[1]!.split("/").some(x => x === "." || x === "..") || pr[1]!.toLowerCase() !== repo.toLowerCase() ||
        typeof d.repo !== "string" || d.repo.toLowerCase() !== repo.toLowerCase() || d.change_id !== r.change || d.number !== Number(pr[2]) ||
        r.state !== "open" || (r.current && r.current !== "open") || !r.revision || r.revision !== d.revision ||
        !r.checked || !Number.isFinite(Date.parse(r.checked)) ||
        (r.statusChecked && !(Date.parse(r.statusChecked) <= Date.parse(r.checked))) ||
        ![d.revision, d.group_revision].every(v => typeof v === "string" && /^[0-9a-f]{40}$/.test(v) && !/^0+$/.test(v)) ||
        typeof d.owner !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(d.owner) || redactSecrets(d.owner) !== d.owner) continue;
    const why = d.state === "review_required" ? "Branch rules require review. Request the required review on GitHub." :
      d.state === "proof_required" ? "The combined revision lacks independent proof. Inspect the failed check on GitHub." : null;
    if (!why) continue;
    const id = "merge-queue:" + createHash("sha256").update(JSON.stringify([repo.toLowerCase(), r.change, d.group_revision])).digest("hex");
    reviews.set(r.work, { id, repo, owner: d.owner, title: `Merge queue for #${pr[2]} at ${String(d.group_revision).slice(0, 12)}`,
      kind: "hold", at: r.at, why, link: `#work/${encodeURIComponent(r.change)}`, pr_url: r.url, actions: [], run: null,
      items: [], lines: null, odd: null, steps: [], question: null, goal: null, app: null, risk: null });
  }
  return reviews;
}

/** What waits on this person, in the one order, over the whole queue: the server decides it, never a page. The badge, the six groups and the count that Montrics reads all come from here.
 *  Groups in order: harm, questions, waiting for a yes, ready to review, stopped, and what waited more than 14 days (folded shut). Inside a group: oldest first for the first two; for a yes, what
 *  goes on by itself soonest, then oldest; for a change, riskiest then oldest; newest first for the last two. Pieces of work with the same cause in one repository stand in one row with a count. */
/** One card for each incident that waits for a person, and one for each whose recovery nobody measured a day after the fix went live or the change was taken back, scoped as GET /v1/proposals is: the caller's organisation, the signals switch, and a person held to
 *  some repositories sees only those. An incident that came back gets a new id, so it is told of again. The choices stay on its own card below the list. */
function proposalNeeds(ctx: RouteCtx, actor: ReturnType<typeof currentActor>, now: number): Need[] {
  const sqlite = ctx.sqlite;
  if (!sqlite) return [];
  const org = orgNow(ctx), only = actor && actor.kind !== "owner" ? actor.repos : null;
  if (!switchOn(sqlite, org || null, "signals")) return [];
  const rows = sqlite.query("select id, repo, title, why, updated_at from proposals where org_id = ? and state = 'proposed' and kind = 'incident'")
    .all(org) as { id: string; repo: string | null; title: string; why: string; updated_at: string }[];
  const read = incidentsNow(sqlite);
  const card = (prefix: string, p: { id: string; repo: string | null; title: string }, why: string, at: string): Need => {
    const again = (sqlite.query("select count(*) n from actions where kind = 'proposal.again' and target = ? and org_id is ?").get(p.id, org || null) as { n: number }).n;
    return { id: `${prefix}:${p.id}${again ? `:${again}` : ""}`, kind: "approval", title: p.title, repo: p.repo, why, at,
      link: `#needs?proposal=${encodeURIComponent(p.id)}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, actions: [], odd: null, steps: [], app: null, risk: null };
  };
  const proposed = rows.filter((p) => !only || (!!p.repo && only.includes(p.repo.toLowerCase()))).map((p) => {
    const step = read.find((i) => i.id === p.id)?.step;
    return { ...card("proposal", p, p.why, p.updated_at), steps: step ? [step] : [] };
  });
  // a day, the window the watch on a fix uses (closingCheck in loki-ts ship/after_deploy.ts)
  const unmeasured = read.flatMap((i): Need[] => {
    const due = i.since ? Date.parse(i.since) + 24 * 3_600_000 : NaN;
    if (!(now >= due)) return [];
    const n = card("recovery", i, i.well, new Date(due).toISOString());
    return [{ ...n, kind: "hold", title: `Recovery was not measured: ${i.title}`,
      actions: [{ id: "open", label: "Open the incident", primary: true, method: "LINK", path: n.link!, body: null, ask: [], confirm: null, instead: null }] }];
  });
  return [...proposed, ...unmeasured];
}

/** A payment incident past its acknowledgment deadline, for the members of its team. The buttons call the incident routes, which check the person again. */
function incidentNeeds(ctx: RouteCtx, actor: ReturnType<typeof currentActor>, here: boolean, now: number): Need[] {
  const sqlite = ctx.sqlite;
  if (!sqlite || actor?.kind !== "user" || !actor.userId || !actor.scopes.includes("runs:write")) return [];
  const mine = sqlite.query(`select r.repo, m.team_id team from team_members m
    join team_repos r on r.org_id = m.org_id and r.team_id = m.team_id
    join memberships u on u.org_id = m.org_id and u.user_id = m.user_id
    where m.org_id = ? and m.user_id = ?`).all(actor.orgId, actor.userId) as { repo: string; team: string }[];
  const out: Need[] = [];
  for (const repo of new Set(mine.map((x) => x.repo.toLowerCase()))) {
    if ((actor.repos !== null && !actor.repos.includes(repo)) || tenantOf(ctx.db, repo) !== actor.orgId) continue;
    const key = `github.com/${repo}`;
    try {
      const dir = folderOf(ctx, repo);
      if (!dir) continue;
      const team = productionPolicy(dir).team;
      if (!mine.some((x) => x.repo.toLowerCase() === repo && x.team === team)) continue;
      for (const row of paymentIncidents(recordDir(key), key)) {
        if (row.team !== team || row.recovered_at || now < Date.parse(row.deadline)) continue;
        const flags = (sqlite.query("select kind from actions where org_id = ? and target = ? and kind in ('incident.ack','incident.escalate') and result = 'ok'")
          .all(actor.orgId, row.id) as { kind: string }[]).map((f) => f.kind);
        if (flags.includes("incident.ack")) continue;
        const act = (id: "ack_incident" | "escalate_incident", label: string, path: string, primary: boolean): NeedAction => ({ id, label, primary, method: "POST",
          path, body: { repo, id: row.id }, ask: [], confirm: null, instead: here ? null : "Open the Hub on its own machine to do this." });
        out.push({ id: `incident:${row.id}`, kind: "hold", title: "A payment incident is not acknowledged", repo, at: row.deadline,
          why: `Team ${team} had until ${row.deadline.slice(0, 16).replace("T", " ")} UTC to acknowledge it.${flags.includes("incident.escalate") ? " It was escalated." : ""}`,
          link: `#needs?open=${encodeURIComponent(`incident:${row.id}`)}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
          actions: [act("ack_incident", "Acknowledge", "/v1/ship/incidents/ack", true),
            ...(flags.includes("incident.escalate") ? [] : [act("escalate_incident", "Escalate", "/v1/ship/incidents/escalate", false)])] });
      }
    } catch { /* an unreadable history or policy: the incident route says why when it is opened */ }
  }
  return out;
}

/** What a goal read gives this: the agreement is there only when the server could read it. */
interface AgreementGoal { program_id: string; goal: string; repo: string; origin: string | null; start_agreement?: Agreement | null; bucket?: string; wanted?: string }

/** The Needs you card for a goal whose agreed deadline has passed or is at risk, or null. The shape is one Need (server routes/needs.ts). */
function agreementNeed(g: AgreementGoal, now: number, readings: Readings = {}): Need | null {
  // a finished or stopped goal asks nothing of anyone
  if (!g.start_agreement || g.bucket === "delivered" || g.bucket === "history" || g.wanted === "stopped") return null;
  const s = standingOf(g.start_agreement, now, readings);
  if (s.state !== "passed" && s.state !== "at_risk") return null;
  const link = `#goal/${encodeURIComponent(g.program_id)}`;
  return {
    id: `goal:${g.program_id}:deadline`, kind: "hold" as const, title: g.goal, repo: g.origin ?? g.repo, at: null, link, why: s.reason,
    run: null, question: null, items: [], pr_url: null, lines: null, odd: null, steps: [], app: null, risk: null,
    goal: { program_id: g.program_id, repo: g.repo, run_id: null, lines: [] },
    owner: agreementOwner(g.start_agreement),
    actions: [{ id: "open" as const, label: "Open the goal", primary: true, method: "LINK" as const, path: link, body: null, ask: [], confirm: null, instead: null }],
  };
}

export function needsQueue(ctx: RouteCtx, c: Parameters<RouteCtx["peerIsLoopback"]>[0], f: NeedsFilter = {}, now = Date.now()): NeedsQueue {
  const { db } = ctx, actor = currentActor(), canAct = ownerHere(ctx, c), view = ownView();
  syncWork(db);
  const slots: NeedSlot[] = [];
  const reviews = queueReviews(ctx, view);
  // A provider can settle before any run reaches the index. Keep the review
  // visible until the receipt is confirmed, even after the usual aging window.
  const uncertain = canAct && actor?.kind === "owner" && ctx.token && ctx.queue && ctx.sqlite && !f.person
    ? providerReviews(ctx.sqlite, now).filter(x => !f.repo || sameRepo(x.repo, f.repo)) : [];
  const heldChanges = new Set(uncertain.map(x => x.change_id).filter(Boolean));
  for (const x of uncertain) {
    const id = "provider-review:" + x.id;
    const n: Need = { id, kind: "hold", title: "Review provider settlement " + x.id.slice(0, 10), repo: x.repo, at: x.at,
      why: "The provider may already have completed the operation. Do not repeat it.", link: `#needs?open=${encodeURIComponent(id)}`,
      steps: ["Compare the provider record with the original order. Obtain a settled receipt in the configured export.",
        `As the local owner, run LOKI_QUEUE=control loki queue unhold ${x.id} --reconcile`],
      actions: [], run: null, items: [], lines: null, odd: null, question: null, goal: null, app: null, risk: null, pr_url: null };
    slots.push({ id, group: groupOfNeed(n), at: x.at, due: null, risk: 3, repo: x.repo, by: null, cause: null,
      repeats: 1, starts: 1, members: [{ id, title: n.title, at: x.at }], row: null, need: { ...n, short: shortOfNeed(n, now, null) } });
  }
  for (const [work, n] of reviews) {
    if ((f.repo && !sameRepo(n.repo, f.repo)) || (f.person && f.person.toLowerCase() !== n.owner?.toLowerCase()))
      reviews.delete(work);
  }
  // the pieces of work, from the index; a paused run is the watch's own hold, below
  const one = new Map<string, NeedSlot>();
  const folded = f.person ? [] : goalPieces(goalsSeenBy(ctx, c)); // the goal's cards below stand for its parts
  for (const r of waitingRows(db, { view, repo: f.repo, person: f.person, folded }).filter((x) => x.waitingOn !== "paused").sort((a, b) => b.stateSince.localeCompare(a.stateSince) || a.id.localeCompare(b.id))) {
    if (reviews.has(r.id) && r.waitingOn === "review" && !r.harm) continue;
    if (r.waitingOn === "unknown" && !r.harm && heldChanges.has(r.changeId)) continue;
    const old = now - Date.parse(r.stateSince) > OLD_MS, group: NeedGroup = old && !r.harm ? "old" : groupOfPiece(r);
    const slot: NeedSlot = { id: r.id, group, at: r.stateSince, due: r.dueAt, risk: r.riskRank, repo: r.originRepo, by: r.askedBy, cause: r.cause, repeats: 1, starts: r.attempts, members: [{ id: r.id, title: r.title, at: r.stateSince, run_id: r.latestRun, source_id: r.latestSource }], row: r, need: null };
    const key = group === "stopped" && r.cause ? `${group}|${(r.originRepo ?? "").toLowerCase()}|${r.cause}` : null, held = key ? one.get(key) : undefined;
    if (held) { held.repeats++; held.starts += slot.starts; held.members.push(...slot.members); continue; }
    if (key) one.set(key, slot);
    slots.push(slot);
  }
  // the cards of this machine and of the goals: a person filter keeps none of them, they are nobody's request
  if (!f.person) {
    const deploys = canAct ? heldDeployNeeds(ctx) : [], jobs = ctx.jobs?.needs(c) ?? [];
    const card = (run: string): QuestionCard | null => {
      const row = ctx.sqlite?.query("select source_id s from runs where run_id = ? order by started_at desc limit 1").get(run) as { s: string } | null | undefined;
      return row ? blockedCard(loadEvents(db, row.s, run), "SPEC_CONFLICT") : null;
    };
    const goals = goalsSeenBy(ctx, c).filter((g) => g.bucket === "needs" && (!f.repo || goalInRepo(g, f.repo)));
    const cards: { n: Need; due: string | null }[] = [
      ...goals.flatMap((g) => needsOfGoal(g, card).map((n) => ({ n, due: n.id.endsWith(":plan") ? text((g as { plan_until?: unknown }).plan_until) : null }))),
      // every goal, whatever list it is on: a running goal can miss its deadline
      ...goalsSeenBy(ctx, c).filter((g) => !f.repo || goalInRepo(g, f.repo)).flatMap((g) => { const n = agreementNeed(g as unknown as AgreementGoal, now); return n ? [{ n, due: null }] : []; }),
      ...deploys.map((n) => ({ n, due: null })), ...deliveryNeeds(ctx).map((n) => ({ n, due: null })), ...jobs.map((n) => ({ n, due: null })), ...wideNeeds(ctx, actor).map((n) => ({ n, due: null })), ...needsOfWatch(ctx, actor, canAct || actsFromAway(ctx)).map((n) => ({ n, due: null })),
      ...(ctx.sqlite ? holeCards(ctx.sqlite, view, now) : []).map((n) => ({ n, due: null })),
      ...proposalNeeds(ctx, actor, now).map((n) => ({ n, due: null })),
      ...toolNeeds(ctx, actor).map((n) => ({ n, due: null })),
      ...goalConflictNeeds(ctx, c).filter((n) => !f.repo || sameRepo(n.repo, f.repo)).map((n) => ({ n, due: null })),
      ...incidentNeeds(ctx, actor, ctx.peerIsLoopback(c), now).map((n) => ({ n, due: null })),
    ];
    for (const { n, due } of cards) {
      if (f.repo && !sameRepo(n.repo, f.repo) && !(n.jobs ?? n.left_out ?? []).some((x) => sameRepo(x.repo, f.repo!))) continue;
      const at = n.at, old = at !== null && now - Date.parse(at) > OLD_MS;
      slots.push({ id: n.id, group: old ? "old" : groupOfNeed(n), at, due, risk: 3, repo: n.repo, by: null, cause: null, repeats: 1, starts: 1, members: [{ id: n.id, title: n.title, at }], row: null, need: { ...n, short: shortOfNeed(n, now, due) } });
    }
  }
  for (const n of reviews.values()) {
    slots.push({ id: n.id, group: "review", at: n.at, due: null, risk: 3, repo: n.repo, by: null, cause: null,
      repeats: 1, starts: 1, members: [{ id: n.id, title: n.title, at: n.at }], row: null, need: n });
  }
  for (const [id, say] of byItself(ctx, slots)) slots.find((s) => s.id === id)!.self = say;
  afterRestart(ctx, slots);
  const rank = (g: NeedGroup): number => NEED_GROUPS.indexOf(g), when = (s: NeedSlot): number => (s.at ? Date.parse(s.at) || 0 : 0);
  slots.sort((a, b) => {
    if (a.group !== b.group) return rank(a.group) - rank(b.group);
    if (!a.self !== !b.self) return a.self ? 1 : -1; // what waits for a person stands first
    switch (a.group) {
      case "harm": case "questions": return when(a) - when(b) || a.id.localeCompare(b.id);
      case "yes": return (a.due ? Date.parse(a.due) : Infinity) - (b.due ? Date.parse(b.due) : Infinity) || when(a) - when(b) || a.id.localeCompare(b.id);
      case "review": return a.risk - b.risk || when(a) - when(b) || a.id.localeCompare(b.id);
      default: return when(b) - when(a) || a.id.localeCompare(b.id);
    }
  });
  const groups = Object.fromEntries(NEED_GROUPS.map((g) => [g, 0])) as Record<NeedGroup, number>;
  for (const s of slots) groups[s.group] += s.repeats;
  return { slots, groups, count: slots.reduce((n, s) => n + s.repeats, 0) };
}

/** The cards a standing take starts again with no press, with the sentence for each. It asks what the take asks before a start (routes/backlog.ts goOn, Loki's own turn), and where
 *  that cannot be known it says nothing: a card that reads as a person's costs a press, a promise that is not kept costs the work. */
function byItself(ctx: RouteCtx, slots: readonly NeedSlot[]): Map<string, string> {
  const out = new Map<string, string>(), { db } = ctx, sqlite = db.$client;
  type Take = { org_id: string; repo: string; per_day: number; by: string; last_day: string | null; taken_today: number; last_say: string | null };
  const takes = new Map((sqlite.query("select org_id, repo, per_day, by, last_day, taken_today, last_say from backlog_take where on_now = 1 and (answer_comments & 2) <> 0").all() as Take[]).map((t) => [`${t.org_id}\0${t.repo}`, t]));
  if (!takes.size) return out;
  // a row that stands for several says nothing about any one of them
  const rows = slots.flatMap((s) => (s.row && s.repeats === 1 && s.row.waitingOn === "start_again" && !s.row.harm && s.row.originRepo ? [s.row] : []));
  const mine = rows.flatMap((row) => {
    const repo = row.originRepo!.toLowerCase().replace(/^github\.com\//, ""), t = takes.get(`${row.orgId ?? ""}\0${repo}`); // no organisation is "" in a take (routes/backlog.ts tenant)
    return t ? [{ row, repo, t }] : [];
  });
  if (!mine.length) return out;
  const read = new Map(listWork(db, { include_hidden: true, only: mine.map((m) => m.row.id), limit: mine.length }).work.map((w) => [w.id, w]));
  const lostRight = (org: string, person: string, repo: string): boolean => startRight(db, org, person, [repo]) !== "ok";
  const today = new Date().toLocaleDateString("sv-SE");
  for (const { row, repo, t } of mine) {
    const x = read.get(row.id), org = t.org_id;
    if (!x || x.queue || x.trust === "not_trusted" || !x.lines?.can_rerun || x.lines.who !== "loki") continue;
    if (!switchOn(sqlite, org, "backlog") || stoppedFor(sqlite, { org, run: row.latestRun }) || lostRight(org, t.by, repo) || (tenantOf(db, repo) ?? "") !== org) continue;
    const run = sqlite.query("select issue_ref issue, pr_url pr, provider from runs where source_id = ? and run_id = ?").get(row.latestSource, row.latestRun) as { issue: string | null; pr: string | null; provider: string | null } | null;
    const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})$/.exec(run?.pr ?? "");
    if (!pr || pr[1]!.toLowerCase() !== repo || run!.issue?.trim().replace(/#[1-9]\d*$/, "").toLowerCase() !== repo) continue;
    // the take said this pull request is a person's again, or its last start was refused
    if (t.last_say?.startsWith(`Pull request ${pr[2]} waits for you`) || t.last_say?.startsWith("Not started")) continue;
    // this turn was taken once already, or the checks of the pull request hold the take back: last_say names one pull request only
    if (sqlite.query("select 1 from comment_acts where org_id = ? and pr_url = ? and words_sha in (?, 'held')").get(org, run!.pr, createHash("sha256").update(`turn:${row.latestRun}`).digest("hex"))) continue;
    // a try that closed nothing more than the one before it is not followed by another
    if (closedNothing(db, row.latestSource, row.latestRun, x.lines.left_count)) continue;
    const held = { ...process.env };
    setPolicy(held, policyFor(db, org));
    if (endpointRefusal(modelEndpoint(run!.provider ?? "claude", held), held) !== null) continue;
    const full = t.last_day === today && t.taken_today >= t.per_day;
    out.set(row.id, full ? `Loki goes on with this by itself tomorrow: today's ${t.per_day} ${t.per_day === 1 ? "is" : "are"} used.` : `Loki goes on with this by itself today, inside the ${t.per_day} a day set for this repository.`);
  }
  return out;
}

/** What became of going on with a run that a restart cut. It says a start goes on only while one this Hub claimed is under way: a switch turned on later starts nothing for an earlier cut. */
function afterRestart(ctx: RouteCtx, slots: NeedSlot[]): void {
  const up = Date.now() - process.uptime() * 1000;
  const cut = slots.filter((s) => s.row && s.repeats === 1 && s.row.waitingOn === "start_again");
  if (!cut.length) return;
  const rows = wentOnAll(ctx.db);
  for (const s of cut) {
    const row = s.row!, last = rows.get(`${row.latestSource}/${row.latestRun}`);
    if (last && Date.parse(last.ts) < Date.parse(row.updatedAt)) continue; // the run did something after it, so it says nothing about where the run stands now
    if (last?.result === "intent" && Date.parse(last.ts) >= up) s.self = CUT_GOES_ON;
    else if (last?.result === "waiting") s.cut = CUT_AGAIN;
    else if (last?.result === "failed") s.cut = cutFailed((last.detail ?? "").replace(/^settled \d+: /, ""));
  }
}

/** The cards of known holes; a store that cannot be read for them leaves the page as it was. */
function holeCards(sqlite: NonNullable<RouteCtx["sqlite"]>, view: ReturnType<typeof ownView>, now: number): Need[] {
  try { return holeNeeds(sqlite, view, new Date(now)); } catch { return []; }
}

/** The ids a person may mark as seen at once: stopped or old pieces of work that still wait, never a harm and never a question or a yes. */
export const markable = (r: IndexRow, now = Date.now()): boolean => (r.state === "waiting" || r.state === "ready") && !r.harm &&
  (groupOfPiece(r) === "stopped" || (groupOfPiece(r) === "review" && now - Date.parse(r.stateSince) > OLD_MS));

/** The card of one piece of work that waits on a person, from its row of the list. What the sentence says, what state it is in and the first button are one decision: a change that holds a
 *  secret opens the change and offers nothing else (and says when it is not known whether it was pushed), and "review and merge" is said only when every promise is proven. */
function needOfPiece(ctx: RouteCtx, piece: ReturnType<typeof listWork>["work"][number] | undefined, row: IndexRow, o: { canAct: boolean; /** stop, retry and resume: canAct, or the owner's phone (control.ts actsFromAway) */ canRun: boolean; canDistrust: boolean }): Need | null {
  if (!piece) return null;
  const x = saidOf(ctx, piece); // the same words as its page
  const { db } = ctx, run = { source_id: x.latest.source_id, run_id: x.latest.run_id }, signIn = isSignInStep(x.lines);
  const base = { id: x.id, title: row.title, repo: x.origin_repo, why: x.waiting?.why ?? "", at: x.queue?.since ?? x.latest.ended_at, link: `#work/${encodeURIComponent(x.change_id)}`, run, question: null, items: [], pr_url: x.pr?.url ?? null, goal: null, lines: x.trust === "not_trusted" && x.waiting?.on === "check" ? null /* they carry the label a person does not trust */ : x.lines, odd: x.odd, steps: signIn ? signInSteps("Come back and press Start it again.", x.lines) : [], app: x.app, risk: null };
  const seen = { work: x.id, ...run };
  const asks = x.trust === "not_trusted" ? null : hostAsk(db, x.lines, row.orgId, seen);
  if (asks) Object.assign(base, { lines: asks.lines, stand_in: asks.ask });
  const held = checksFor(db, row.orgId, x.pr?.url); // a red or running check is said first and holds "ready"
  const asked: NeedAction[] = actionsOf({ run, on: null, lines: null, odd: null, prUrl: null, canAct: o.canRun, link: base.link });
  const open: NeedAction[] = [...asked, seenAction(seen)];
  const full = actionsOf({ run, on: x.waiting?.on ?? null, died: x.waiting?.died, lines: piece.lines /* a start that cannot work stays as a button that is off, with its reason */, odd: x.odd, prUrl: x.pr?.url ?? null, canAct: o.canRun, canDistrust: o.canDistrust, link: base.link, seen, distrusted: x.trust === "not_trusted", queue: x.queue, noQueue: noQueue(ctx), noStart: !!noNewStart(ctx.db, run.source_id, run.run_id, x.pr?.state ?? null), gone: cannotStartAgain(ctx, run), asking: asks?.ask.said === false });
  // the button follows the proof: a change that is not proven is reviewed, and only one that is, is reviewed to be merged
  const worded = (as: NeedAction[]): NeedAction[] => as.map((a) => (a.id === "open_pr" ? { ...a, label: row.state === "ready" && !held ? "Review and merge" : "Review the change" } : a));
  let n: Need;
  if (x.waiting?.on === "answer") n = { ...base, kind: "question", question: blockedCard(loadEvents(db, run.source_id, run.run_id), "SPEC_CONFLICT"), actions: asked };
  else {
    // a TESTED run waits for a yes to each item; chat asks for the same ones
    const v = x.waiting?.on === "decide" || x.waiting?.on === "review" ? runView(db, run.source_id, run.run_id) : null;
    const state = v && v.receipt && v.label === DISPLAY_READY && ctx.sqlite ? itemState(ctx.sqlite, v) : null;
    const left = state?.items.filter((i) => i.decision !== "fair") ?? [];
    if (left.length > 0) n = { ...base, kind: "approval", why: `${left.length === 1 ? "One thing needs" : `${left.length} things need`} a yes from a person before it can be merged.`, items: left.map((i) => ({ id: i.id, plain: i.plain, file: i.file, receipt_sha256: v!.receipt! })), actions: open };
    else if (state?.all_fair) n = { ...base, lines: null /* they were written before the items were approved */, kind: "approval", why: held ? checkSay(held) : base.pr_url ? "Everything that held it is approved. Review the pull request, then merge it." : "Everything that held it is approved. Open its page to publish it.", actions: full };
    else n = { ...base, kind: x.waiting?.on === "review" ? "approval" : "hold", actions: full };
  }
  n.actions = worded(n.actions);
  // read from what aloneKinds last kept (readDeliveries), behind the same gate as the cards about merging alone (aloneNeeds)
  const who = currentActor();
  if (n.kind === "approval" && x.origin_repo && mayAllowAlone() && (!who || who.kind === "owner" || (who.repos === null && tenantOf(db, x.origin_repo.split("/").slice(-2).join("/")) === who.orgId))) {
    const at = repositories(ctx.repoDir, null).find((r) => sameRepo(r.key, x.origin_repo!) || sameRepo(x.origin_repo!, r.key));
    const files = at ? diffStatFor(db, run.source_id, run.run_id)?.files : undefined;
    const category = files?.length ? categoryOf(files.map((f) => f.path)) : null;
    const kind = at && aloneKept(at.dir)?.find((k) => k.category === category);
    // a kind that merges alone is not why this one waits, so its policy sentence is not offered as the reason
    n.alone_say = kind && !(kind.allowed && kind.record.meets && kind.github_app_id) ? kind.say : null;
  }
  const one = o.canAct ? mergeOne(ctx, x, row, !!held) : null;
  if (one) { const after = n.actions.findIndex((a) => a.id === "open_pr"); n.actions.splice(after < 0 ? n.actions.length : after + 1, 0, one); }
  if (row.harm === "secret") {
    const known = /nothing has left this machine/i.test(x.lines?.next ?? "");
    const go: NeedAction = { id: "open", label: "Open the change", primary: true, method: "LINK", path: base.link, body: null, ask: [], confirm: null, instead: null };
    n.actions = [go, ...n.actions.filter((a) => a.id === "seen" || a.id === "unmerge_one")];
    return { ...n, short: known ? "take the secret out before you push" : "not known whether it was pushed" };
  }
  if (asks) return { ...n, short: asks.ask.said ? "yes said, start it again" : `needs a yes for ${asks.ask.host}` };
  if (!held && x.lines?.left_items.some((i) => i.raw.startsWith(`${NO_MODEL}: `))) return { ...n, short: "no model answered, work kept" };
  return held && n.kind !== "question" ? { ...n, short: checkSay(held) } : n;
}

/** "Merge it when the rules pass": only for a ready change with a pull request, only for a person, and for one commit, the one Loki finished for this run. No such commit: no button.
 *  A merge that is armed already offers the way back instead, for as long as it is armed, whatever the change reads now. */
function mergeOne(ctx: RouteCtx, x: ReturnType<typeof listWork>["work"][number], row: IndexRow, held: boolean): NeedAction | null {
  const a = currentActor();
  if (!x.pr?.url || !x.origin_repo || !row.changeId || (a && (isAgentActor(a) || a.kind === "service"))) return null;
  const repo = x.origin_repo.split("/").slice(-2).join("/"), number = /\/(\d{1,9})$/.exec(x.pr.url)?.[1];
  if (number && armedByPerson.get(ctx.db)?.has(`${repo}#${number}`.toLowerCase())) return { id: "unmerge_one", label: "Take back the merge", primary: false, method: "POST", path: "/v1/ship/delivery/unmerge", body: { repo, change: row.changeId }, ask: [], confirm: null, instead: null };
  if (held || row.state !== "ready" || row.harm || row.proofTotal < 1 || x.trust === "not_trusted") return null;
  const proof = mergeProof(ctx, x.latest.source_id, x.latest.run_id);
  if (!number || !proof) return null;
  const { head, target } = proof.sealed;
  if (tipOf(ctx.sqlite ?? ctx.db.$client, row.orgId ?? orgNow(ctx), row.changeId, { base: target.sha, head }).head !== head) return null;
  const read = ctx.db.select({ head: prOutcomes.headSha }).from(prOutcomes).where(eq(prOutcomes.prUrl, x.pr.url)).get()?.head;
  if (!/^[0-9a-f]{40}$/.test(head) || (read && read !== head)) return null;
  return { id: "merge_one", label: "Merge it when the rules pass", primary: false, method: "POST", path: "/v1/ship/delivery/merge",
    body: { repo, change: row.changeId, head, receipt: proof.receipt, target: target.branch, target_sha: target.sha }, ask: [],
    confirm: `Merge ${repo}#${number} at ${head.slice(0, 12)} into ${target.branch} at ${target.sha.slice(0, 12)} when the branch rules pass? A branch with no rules merges at once. You can take this back until it merges.`, instead: null };
}

const KIND_WORDS: Readonly<Record<Category, string>> = { docs: "documentation", tests: "test", dependencies: "dependency", schema: "data", "user-interface": "interface", code: "code" };
/** The owner and kind a change may be accepted together under; null when the merge policy of its repository does not allow that kind by rule, or its files cannot be read here. */
function alikeOf(ctx: RouteCtx, repo: string | null, run: { source_id: string; run_id: string }): { key: string; owner: string; category: Category } | null {
  const files = diffStatFor(ctx.db, run.source_id, run.run_id)?.files;
  if (!repo || !files?.length) return null;
  const at = repositories(ctx.repoDir, null).find((x) => sameRepo(x.key, repo) || sameRepo(repo, x.key));
  if (!at) return null;
  const category = categoryOf(files.map((f) => f.path));
  if (!allowedKinds(at.dir).includes(category)) return null;
  const owner = repo.split("/").at(-2) ?? repo;
  return { key: `${owner.toLowerCase()}|${category}`, owner, category };
}
const changeOfWork = (ctx: RouteCtx, work: string): string | null => fromAhead(ctx.db.$client, `change ${work}`, () => ctx.db.select({ c: workIndex.changeId }).from(workIndex).where(eq(workIndex.id, work)).get()?.c ?? null);
/** The station a change still waits for, or the update that met a conflict: either turns its card into a hold. */
function heldOf(ctx: RouteCtx, org: string, n: Need): Need | null {
  const change = n.run ? changeOfWork(ctx, n.id) : null;
  if (!n.run || !change) return null;
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const range = rangeOfRun(sqlite, n.run.source_id, n.run.run_id), head = range ? tipOf(sqlite, org, change, range).head : "";
  const hold = head ? stationHold(sqlite, org, change, head) : null;
  if (hold) {
    const may = mayAct(currentActor(), "approve");
    const pass: NeedAction[] = [{ id: "pass_anyway", label: "Pass anyway", primary: false, method: "POST", path: `/v1/stations/asks/${encodeURIComponent(hold.ask)}/lift`, body: {}, ask: [], confirm: "This change goes on without the answer of the station.", instead: may.ok ? null : may.why }];
    return { ...n, by_itself: null, kind: "hold", why: sentence(`Waiting for ${hold.station}${hold.note ? `: ${hold.note}` : ""}`), items: [], actions: [...pass, ...n.actions.filter((a) => a.id === "open" || a.id === "seen")] };
  }
  if (!switchOn(sqlite, org, "keep_up")) return null;
  const up = sqlite.query("select base, result, note from change_updates where org_id = ? and change_id = ? order by at desc limit 1").get(org, change) as { base: string; result: string; note: string | null } | null;
  // a newer run made on that tip has settled it
  return up?.result === "conflict" && up.base !== range?.base ? { ...n, by_itself: null, kind: "hold", why: sentence(`Could not be brought up to date: ${(up.note ?? "the files conflict").replace(/^Not updated: /, "")}`), items: [] } : null;
}
const ownerOrgOf = (sqlite: Database): string => (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
const orgNow = (ctx: RouteCtx): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ownerOrgOf(ctx.sqlite ?? ctx.db.$client); };
/** The rows the cards of a page are told from, one query for each kind of row instead of one for each card. A row that is not there is remembered as such. */
function readCards(db: Db, cards: readonly { work?: string; source: string; run: string }[]): void {
  const have = rowsAhead(db.$client);
  if (!have) return;
  const fresh = cards.filter((c) => !have.has(`run ${c.source}/${c.run}`));
  if (!fresh.length) return;
  const keys = new Set(fresh.map((c) => `${c.source}/${c.run}`)), ids = [...new Set(fresh.map((c) => c.run))], sources = [...new Set(fresh.map((c) => c.source))];
  for (const k of keys) { have.set(`run ${k}`, null); have.set(`of ${k}`, null); have.set(`lines ${k}`, null); have.set(`verify ${k}`, null); have.set(`events ${k}`, []); }
  for (const r of db.select(CARD_COLUMNS).from(runs).where(inArray(runs.runId, ids)).all()) {
    const k = `${r.sourceId}/${r.runId}`;
    if (keys.has(k)) { have.set(`run ${k}`, r); have.set(`of ${k}`, { org: r.orgId, repo: r.originRepo }); }
  }
  for (const e of db.select().from(events).where(inArray(events.runId, ids)).orderBy(asc(events.seq)).all()) {
    const k = `${e.sourceId}/${e.runId}`;
    if (keys.has(k)) (have.get(`events ${k}`) as unknown[]).push(envelopeOf(e));
  }
  const picked = JSON.stringify(ids);
  for (const x of db.$client.query("select source_id s, run_id r, data d from events where run_id in (select value from json_each(?)) and type = 'stage.completed' and stage = 'verify' order by seq").all(picked) as { s: string; r: string; d: string }[])
    if (keys.has(`${x.s}/${x.r}`)) have.set(`verify ${x.s}/${x.r}`, { d: x.d });
  try {
    for (const x of db.$client.query("select source_id s, run_id r, key, stamp, lines from run_lines where run_id in (select value from json_each(?))").all(picked) as { s: string; r: string; key: string; stamp: string; lines: string }[])
      if (keys.has(`${x.s}/${x.r}`)) have.set(`lines ${x.s}/${x.r}`, { key: x.key, stamp: x.stamp, lines: x.lines });
  } catch { for (const k of keys) have.delete(`lines ${k}`); } // a store that keeps none says so to each reader
  for (const source of sources) if (!have.has(`path ${source}`)) have.set(`path ${source}`, null);
  for (const x of db.select({ source: localRepos.sourceId, realpath: localRepos.realpath }).from(localRepos).where(inArray(localRepos.sourceId, sources)).all()) have.set(`path ${x.source}`, { realpath: x.realpath });
  const works = [...new Set(fresh.flatMap((c) => c.work ?? []))];
  for (const w of works) have.set(`change ${w}`, null);
  for (const w of db.select({ id: workIndex.id, change: workIndex.changeId }).from(workIndex).where(inArray(workIndex.id, works)).all()) have.set(`change ${w.id}`, w.change);
}
/** Holds and the groups of alike yeses, put on the cards of one page. */
function gated(ctx: RouteCtx, cards: Need[]): Need[] {
  const org = orgNow(ctx);
  const out = cards.map((n) => heldOf(ctx, org, n) ?? n);
  const found = new Map(out.flatMap((n) => { const a = n.kind === "approval" && n.items.length && n.run ? alikeOf(ctx, n.repo, n.run) : null; return a ? [[n.id, a] as const] : []; }));
  return out.map((n) => {
    const a = found.get(n.id);
    if (!a) return n;
    const size = [...found.values()].filter((x) => x.key === a.key).length;
    return size < 2 ? n : { ...n, alike: { key: a.key, label: `${size} ${KIND_WORDS[a.category]} changes in ${a.owner}`, size } };
  });
}

/** What Loki wrote on a pull request before those texts carried its mark. */
const OLD_OWN = /^Loki workspace `|## Loki CI Quality Report|^Loki CI report generation failed/;
/** What waits to be answered on one open pull request, read the way `loki address` reads it: review threads, review summaries and plain comments of
 *  people with write access. Nobody else is counted and none of their words are kept. */
export async function wroteOf(gh: GhRunner, repo: string, num: number): Promise<Wrote | null> {
  const read = async (args: string[]): Promise<string> => {
    const r = await gh(args);
    if (r.code !== 0) throw new Error(`gh exit ${r.code}`);
    return r.stdout;
  };
  const pr = JSON.parse(await read(["api", `repos/${repo}/pulls/${num}`])) as { state?: string; head?: { sha?: string } };
  if (pr.state !== "open") return null;
  const head = String(pr.head?.sha ?? "");
  const issueComments: Rec[] = [];
  for (let page = 1; ; page++) {
    const got = JSON.parse(await read(["api", `repos/${repo}/issues/${num}/comments?per_page=100&page=${page}`])) as Rec[];
    issueComments.push(...got.filter((c) => !OLD_OWN.test(String(c["body"] ?? ""))));
    if (got.length < 100) break;
  }
  const known = new Map<string, boolean>(), can = (login: string): Promise<boolean> => canWrite(gh, repo, login, known);
  const seen = seenOnThisMachine(repo, num); // what Loki judged to ask for nothing: a start would not answer it either
  // the checks and their logs are nobody's words, so they are not read here
  const words: GhRunner = async (args) => (args[0] === "run" || (args[1] ?? "").includes("/commits/") ? { code: 1, stdout: "", stderr: "" } : gh(args));
  const reviews = await openReviewComments(gh, repo, num, { issueComments, canWrite: can, head, seen });
  const plain = await openPrItems(words, repo, num, { pr, issueComments, canWrite: can, head, seen });
  // a comment on the issue (icomment:) was not written on the pull request
  const open = [...reviews.open, ...plain.open.filter((x) => x.kind === "comment" && x.key?.startsWith("comment:"))].filter((x) => !x.author.endsWith("[bot]"));
  const newest = open.sort((x, y) => (x.at ?? "").localeCompare(y.at ?? "")).at(-1);
  if (!newest) return null;
  const people = new Set(open.map((x) => x.author)).size;
  return { say: `${people === 1 ? "1 person" : `${people} people`} wrote on this pull request since Loki last answered.`, text: `${newest.author}: ${redactSecrets(newest.body).trim()}` };
}

/** The host's checks on one pull request; Loki's own are left out. Null when the answer cannot be read. */
export async function checksOf(gh: GhRunner, repo: string, num: number): Promise<Omit<PrChecks, "at"> | null> {
  // gh exits non-zero while checks are pending or failed and still prints the list
  const c = await gh(["pr", "checks", String(num), "--repo", repo, "--json", "name,bucket,state"]);
  let rows: { name?: unknown; bucket?: unknown }[];
  try { rows = JSON.parse(c.stdout) as typeof rows; if (!Array.isArray(rows)) return null; } catch { return /no checks reported/i.test(c.stderr) ? { red: [], running: [] } : null; }
  const theirs = rows.filter((x) => !String(x.name ?? "").startsWith("loki/"));
  const named = (...buckets: string[]): string[] => [...new Set(theirs.filter((x) => buckets.includes(String(x.bucket))).map((x) => String(x.name ?? "")))].sort();
  return { red: named("fail", "cancel"), running: named("pending") };
}

/** One read of a pull request serves every page for this long. It is made beside the request, so the page never waits for the code host: the line shows on a later read. */
const WROTE_MS = 2 * 60_000;
const wrotes = new WeakMap<RouteCtx["db"], Map<string, { at: number; said: Wrote | null }>>();
/** Reads the host's checks for the cards of changes that wait for a person, and puts the line and the button on them. Only a run that came from an issue gets them: its retry starts that issue again,
 *  and a start with open comments answers them (commands/issues_run.ts). The press is the card's own retry route; this page starts nothing by itself (routes/backlog.ts does, where a standing take was told to). */
export function withWritten(ctx: RouteCtx, cards: Need[], canAct: boolean): Need[] {
  const a = currentActor();
  if (a && (isAgentActor(a) || a.kind === "service")) return cards;
  let cache = wrotes.get(ctx.db);
  if (!cache) wrotes.set(ctx.db, (cache = new Map()));
  return cards.map((n) => {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})$/.exec(n.pr_url ?? "");
    if (!m || !n.run || n.kind === "question" || n.group === "harm") return n;
    // the run named this pull request itself and it is read with this Hub's own sign-in: only a repository this person may see is read for them
    if (a && a.kind !== "owner" && (tenantOf(ctx.db, m[1]!) !== a.orgId || (a.repos !== null && !a.repos.includes(m[1]!.toLowerCase())))) return n;
    const from = ctx.db.$client.query("select issue_ref r, org_id o from runs where source_id = ? and run_id = ?").get(n.run.source_id, n.run.run_id) as { r: string | null; o: string | null } | null;
    // only a GitHub issue of the pull request's own repository leads a start back to that pull request
    const fromIssue = from?.r?.trim().replace(/#[1-9]\d*$/, "").toLowerCase() === m[1]!.toLowerCase();
    const key = n.pr_url!, had = cache.get(key);
    if (!had || Date.now() - had.at >= WROTE_MS) {
      const slot = { at: Date.now(), said: had?.said ?? null };
      cache.set(key, slot);
      const gh = ctx.ghImpl ?? defaultGh;
      const unread = (what: string) => (e: unknown): void => { process.stderr.write(`loki-control: ${what} of ${key} not read: ${e instanceof Error ? e.message : String(e)}\n`); };
      if (fromIssue) void wroteOf(gh, m[1]!, Number(m[2])).then((said) => { slot.said = said; }, unread("comments"));
      void checksOf(gh, m[1]!, Number(m[2])).then(
        (c) => { if (c) checkReads.set(key, { ...c, at: Date.now() }); else { checkReads.delete(key); unread("checks")("no readable answer"); } },
        (e) => { checkReads.delete(key); unread("checks")(e); },
      );
    }
    if (!fromIssue) return n;
    const said = cache.get(key)?.said;
    const red = said ? null : checksFor(ctx.db, from?.o, key)?.red.find(Boolean) ?? null;
    if (!said && !red) return n;
    const go: NeedAction = { id: "start_again", label: said ? "Act on the comments" : "Fix the red check", primary: false, method: "POST", path: `${runPath(n.run)}/retry`, body: red && [...red].length <= 200 ? { red_check: red } : {}, ask: [], confirm: null, instead: canAct ? null : THIS_MACHINE };
    return { ...n, ...(said ? { wrote: said } : {}), actions: [go, ...n.actions.filter((x) => x.id !== "start_again")] };
  });
}

/** The ids and titles GET /v1/needs would give one person, for a notice that leaves the page. A person who may answer nothing gets none. */
export async function needsFor(ctx: RouteCtx, person: { id: string; org: string }): Promise<{ id: string; title: string }[]> {
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const known = sqlite.query("select email, name from users where id = ?").get(person.id) as { email: string | null; name: string | null } | null;
  const member = sqlite.query("select role from memberships where org_id = ? and user_id = ?").get(person.org, person.id) as { role: keyof typeof ROLE_SCOPES } | null;
  const owner = person.id === personKey(null) && person.org === ownerOrgOf(sqlite);
  if (!owner && !member) return [];
  const actor: Actor = member ? { kind: "user", label: known?.email ?? known?.name ?? person.id, orgId: person.org, tokenId: "", userId: person.id, role: member.role, scopes: [...ROLE_SCOPES[member.role]], ...standingNow(ctx.db, person.org, person.id) } : { kind: "owner", label: "owner" };
  if (actor.kind !== "owner" && !actor.scopes.includes("runs:write")) return [];
  // there is no request behind this read: the owner reads as at their own machine, anybody else as from another one
  const none = { req: { query: () => undefined, header: () => undefined, url: "http://127.0.0.1/" }, env: {} } as unknown as Parameters<RouteCtx["peerIsLoopback"]>[0];
  const jobs = ctx.jobs;
  const as: RouteCtx = { ...ctx, peerIsLoopback: () => owner, ...(jobs ? { jobs: { needs: (c) => { try { return jobs.needs(c); } catch { return []; } } } } : {}) };
  return actorStore.run(actor, async () => {
    await readDeliveries(as);
    return needsQueue(as, none).slots.map((s) => ({ id: s.id, title: s.repeats > 1 ? stoppedTitle(s) : (s.row?.title ?? s.need?.about ?? s.need?.title ?? "") }));
  });
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/needs", async (c) => {
    const actor = currentActor();
    const start = mayStart(ctx, c), answer = !actor || actor.kind === "owner" || actor.scopes.includes("runs:write");
    const canAct = ownerHere(ctx, c), canRun = canAct || actsFromAway(ctx), canDistrust = mayDistrust();
    const q = c.req.query();
    if ((q.repo ?? "").length > 200 || (q.person ?? "").length > 200) return c.json({ error: "repo and person are at most 200 characters" }, 400);
    await readDeliveries(ctx);
    const now = Date.now(), queue = needsQueue(ctx, c, { repo: q.repo || undefined, person: q.person || undefined }, now), total = queue.count;
    if (!answer) return c.json({ queue: [], groups: queue.groups, count: total, items: [], changes: [], odd: [], total: 0, next_cursor: null, can: { answer, start }, others: total } satisfies NeedsAnswer);
    let offset = 0;
    if (q.cursor) { try { offset = Math.max(0, Number((JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8")) as { o?: unknown }).o) || 0); } catch { offset = 0; } }
    const first = offset === 0, page = queue.slots.slice(offset, offset + PAGE);
    // What each card of the page is told from is read for the whole page at once; nothing from here to the answer waits (db/reads.ts together).
    return together(db.$client, () => {
    readCards(db, page.flatMap((s) => (s.row ? [{ work: s.row.id, source: s.row.latestSource, run: s.row.latestRun }] : [])));
    // the pieces of work of this page, read the way the list reads them, in one query
    const read = new Map(listWork(db, { include_hidden: true, only: page.flatMap((s) => (s.row ? [s.row.id] : [])), limit: Math.max(page.length, 1) }).work.map((w) => [w.id, w]));
    const out: Need[] = [];
    for (const s of page) {
      const n = s.row ? needOfPiece(ctx, read.get(s.row.id), s.row, { canAct, canRun, canDistrust }) : s.need;
      if (!n) continue;
      if (s.cut) Object.assign(n, { why: s.cut, short: s.cut });
      // its button stays, as a plain one: the press is not needed
      if (s.self) Object.assign(n, { by_itself: s.self, actions: n.actions.map((a) => (a.id === "start_again" ? { ...a, primary: false } : a)) });
      const row = s.row, ask = row?.askedBy ?? null, sig: SigState = row ? sigOf(db, row.latestSource, row.latestRun) : "not_checked", missing = row ? proofMissing(db, row) : undefined;
      out.push({
        ...n, group: s.group, cause_key: s.cause ? `${(s.repo ?? "").toLowerCase()}|${s.cause}` : null, repeats: s.repeats, ...(s.repeats > 1 ? { members: s.members, title: stoppedTitle(s), short: shortText(shortOfRow(row!, sig)) } : {}),
        asked_by: ask, owner: n.owner ?? ask, stale: s.group === "old", due_at: s.due, ...(row ? { short: s.repeats > 1 ? shortText(shortOfRow(row, sig)) : n.short ?? shortOfRow(row, sig, missing),
          // the proof the list of work shows; a card without the run's lines carries none
          ...(n.lines && s.repeats < 2 ? { proof: { label: row.proofLabel, proven: row.proofProven, total: row.proofTotal, sig, ...(missing !== undefined ? { missing } : {}) } } : {}), promises: row.waitingOn === "review" || row.waitingOn === "decide" || row.state === "ready" ? { proven: row.proofProven, total: row.proofTotal } : null } : {}),
      });
    }
    readCards(db, out.flatMap((n) => (n.run ? [{ work: n.id, source: n.run.source_id, run: n.run.run_id }] : []))); // the attempt a card stands on, where it is not the newest
    out.splice(0, out.length, ...withWritten(ctx, gated(ctx, out), canAct));
    // a need with a finished run and a stored reading is a change to look at: the reading is read, never decided here
    const rank = (n: Need): number => (n.risk ? TIER_RANK[n.risk.tier] * 2 + (n.risk.reading === "look" ? 0 : 1) : 99);
    for (const n of out) if (n.run && n.lines !== null) n.risk = riskOf(db, n.run.source_id, n.run.run_id, n.pr_url, actor);
    for (const n of out) if (n.run) n.ran = ranOf(db, n.run.source_id, n.run.run_id, n.pr_url, actor);
    const changes = first ? out.filter((n) => n.risk).sort((x, y) => rank(x) - rank(y) || (y.at ?? "").localeCompare(x.at ?? "")) : [];
    const odd = first ? out.filter((n) => n.group === "harm" && n.odd).map((n) => ({ ...n, id: `odd:${n.id}` })) : [];
    const next = offset + PAGE < queue.slots.length ? Buffer.from(JSON.stringify({ o: offset + PAGE })).toString("base64url") : null;
    return c.json({ queue: out, groups: queue.groups, count: total, items: first ? out.filter((n) => !n.risk) : out.filter((n) => !n.risk), changes, odd, total, next_cursor: next, can: { answer, start }, others: 0 } satisfies NeedsAnswer);
    });
  });

  // Many pieces of work marked as seen at once, and the undo. Only stopped and old pieces may be (markable); each is marked for the attempt it stands on, as one at a time (POST /v1/work/:id/ack).
  const body = async (c: { req: { header: (n: string) => string | undefined; json: () => Promise<unknown> } }) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    const { ids, runs, attempts, at } = ((await c.req.json().catch(() => null)) as { ids?: unknown; runs?: unknown; attempts?: unknown; at?: unknown } | null) ?? {};
    const name = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 300;
    const names = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0 && a.every(name);
    if (at !== undefined && typeof at !== "string") return null;
    if (attempts !== undefined) {
      const exact = (x: unknown): x is { id: string; source_id: string; run_id: string } => {
        if (!x || typeof x !== "object") return false;
        const a = x as Record<string, unknown>;
        return name(a.id) && name(a.source_id) && name(a.run_id);
      };
      if (ids !== undefined || runs !== undefined || !Array.isArray(attempts) || !attempts.length || !attempts.every(exact) || new Set(attempts.map(a => a.id)).size !== attempts.length) return null;
      return { attempts, at };
    }
    if (!names(ids) || !names(runs) || runs.length !== ids.length || new Set(ids).size !== ids.length) return null;
    return { attempts: ids.map((id, i) => ({ id, run_id: runs[i]!, source_id: null })), at };
  };
  app.post("/v1/needs/seen", async (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "this needs the Hub's token or a request from this machine", code: "ack_refused" }, 403);
    const no = actRefusal(db, "see", "needs");
    if (no) return c.json(no.body, no.status);
    const request = await body(c);
    if (!request) return c.json({ error: "Send the work ids and their matching attempts.", code: "bad_ids" }, 400);
    syncWork(db);
    const view = ownView(), by = actorLabel(), at = new Date().toISOString(), marked: { id: string; source_id: string; run_id: string }[] = [], skipped: { id: string; why: string }[] = [];
    for (const { id, source_id, run_id } of request.attempts) {
      const r = db.select().from(workIndex).where(and(eq(workIndex.id, id), view ? within(view, workIndex.orgId, workIndex.originRepo) : undefined)).get();
      if (!r) { skipped.push({ id, why: "No work with this id on this Hub." }); continue; }
      if (r.latestRun !== run_id || (source_id !== null ? r.latestSource !== source_id : !uniqueAckRun(db, run_id))) { skipped.push({ id, why: "The selected attempt changed or its source is ambiguous. Review the current work first." }); continue; }
      if (!markable(r)) { skipped.push({ id, why: "Only stopped and old work is marked as seen at once." }); continue; }
      const row = { workId: r.id, sourceId: r.latestSource, runId: r.latestRun, actor: by, at };
      db.insert(workAcks).values(row).onConflictDoUpdate({ target: workAcks.workId, set: row }).run();
      marked.push({ id: r.id, source_id: r.latestSource, run_id: r.latestRun });
    }
    if (marked.length) {
      audit(db, { kind: "work.ack", target: `${marked.length} pieces of work`, result: "ok", detail: marked.slice(0, 20).map((m) => m.run_id).join(" ") });
      refreshRuns(db, marked.map((m) => ({ s: m.source_id, r: m.run_id })));
    }
    return c.json({ ok: true, marked, skipped, by, at });
  });
  app.delete("/v1/needs/seen", async (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "this needs the Hub's token or a request from this machine", code: "ack_refused" }, 403);
    const no = actRefusal(db, "see", "needs");
    if (no) return c.json(no.body, no.status);
    const request = await body(c);
    if (!request?.at) return c.json({ error: "Send the work ids and when these attempts were marked.", code: "bad_ids" }, 400);
    syncWork(db);
    const view = ownView(), back: string[] = [], runs: { s: string; r: string }[] = [];
    for (const { id, source_id, run_id } of request.attempts) {
      const r = db.select().from(workIndex).where(and(eq(workIndex.id, id), view ? within(view, workIndex.orgId, workIndex.originRepo) : undefined)).get();
      if (!r) continue;
      if (r.latestRun !== run_id || (source_id !== null ? r.latestSource !== source_id : !uniqueAckRun(db, run_id))) continue;
      const removed = db.delete(workAcks).where(and(eq(workAcks.workId, r.id), eq(workAcks.sourceId, r.latestSource), eq(workAcks.runId, r.latestRun), eq(workAcks.actor, actorLabel()), eq(workAcks.at, request.at))).returning().all();
      if (!removed.length) continue;
      back.push(r.id); runs.push({ s: r.latestSource, r: r.latestRun });
    }
    if (back.length) { audit(db, { kind: "work.unack", target: `${back.length} pieces of work`, result: "ok" }); refreshRuns(db, runs); }
    return c.json({ ok: true, back });
  });

  // One yes for a group of alike changes. Each is decided by the single decision's own route, asked in this process as the same caller, so its guards and mayAct run for every item.
  app.post("/v1/needs/accept-group", async (c) => {
    const a = currentActor();
    if (a && (isAgentActor(a) || a.kind === "service")) return c.json({ error: "A person does this. An agent or a service cannot.", code: "person_only" }, 403);
    const no = actRefusal(db, "approve", "needs");
    if (no) return c.json(no.body, no.status);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const b = (await c.req.json().catch(() => null)) as { ids?: unknown; yes?: unknown; shown?: unknown; seen?: unknown } | null;
    const words = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.every((v) => typeof v === "string" && v.length > 0 && v.length <= 4000);
    if (!b || b.yes !== true || !words(b.ids) || !words(b.shown) || b.ids.length !== b.shown.length) return c.json({ error: "Send ids, the titles that were shown, and yes.", code: "bad_group" }, 400);
    // no length cap on seen: a mark grows with its items and is only ever compared
    if (!Array.isArray(b.seen) || b.seen.length !== b.ids.length || !b.seen.every((v) => typeof v === "string")) return c.json({ error: "Reload the page: send the attempt that was shown for each id.", code: "bad_group" }, 400);
    const org = orgNow(ctx), view = ownView(), accepted: string[] = [], left: { id: string; title: string; why: string }[] = [];
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-length");
    syncWork(db);
    let group: string | null = null;
    for (const [i, id] of b.ids.entries()) {
      const title = b.shown[i]!, skip = (why: string): void => { left.push({ id, title, why }); };
      const row = db.select().from(workIndex).where(and(eq(workIndex.id, id), view ? within(view, workIndex.orgId, workIndex.originRepo) : undefined)).get();
      if (!row) { skip("No work with this id waits here."); continue; }
      const n = needOfPiece(ctx, listWork(db, { include_hidden: true, only: [row.id] }).work[0], row, { canAct: ownerHere(ctx, c), canRun: ownerHere(ctx, c) || actsFromAway(ctx), canDistrust: mayDistrust() });
      if (!n || n.kind !== "approval" || !n.items.length || !n.run) { skip("It no longer waits for this yes."); continue; }
      if (n.title !== title || attemptMark(n.run, n.items) !== b.seen[i]) { skip("It changed since it was shown."); continue; }
      if (heldOf(ctx, org, n)) { skip("It is held now."); continue; }
      const alike = alikeOf(ctx, n.repo, n.run);
      if (!alike || (group !== null && alike.key !== group)) { skip("It is not one of this group."); continue; }
      group = alike.key;
      const path = `${runPath(n.run)}/decisions`, detail = JSON.stringify({ work: id, run: n.run.run_id, trace_id: null });
      audit(db, { kind: "needs.accept_group", target: id, result: "intent", detail, org });
      let why: string | null = null;
      for (const item of n.items) {
        const res = await app.request(new URL(path, c.req.url).toString(), { method: "POST", headers, body: JSON.stringify({ item: item.id, decision: "fair" }) }, c.env);
        if (!res.ok) { why = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `The decision was refused (${res.status}).`; break; }
      }
      audit(db, { kind: "needs.accept_group", target: id, result: why ? "failed" : "ok", detail, org });
      if (why) skip(why);
      else accepted.push(id);
    }
    const say = `Accepted ${accepted.length} of ${b.ids.length}.${left.length ? ` Left out: ${left.map((x) => `${x.title.replace(/[.\s]+$/, "")} (${x.why.replace(/[.\s]+$/, "")})`).join("; ")}.` : ""}`;
    return c.json({ ok: left.length === 0, accepted, left, say, can: {} });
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
