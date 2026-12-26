// The engine's four lines and the measured numbers of a finished run, for the Hub, and the one story of a piece of work made from them (storyOf): what happened, what is left, at most one next step, and
// how it was delivered. New file: no file owns turning a stored run (its events and receipt) into the lines the engine words.
// Nothing here words a result: runResultOf builds it from what the run stored, fourLines and LABELS say it, and the Hub shows those words as they are.
import { and, eq } from "drizzle-orm";
import { PR_NOT_OPENED, publishableNote } from "../../../../loki-ts/src/engine10/output.ts";
import { fourLines, HOLD_LABELS, labelOf, leftLines, NOT_PROVEN_YET, NO_RERUN_NEXT, plainHold, runResultOf, WORDS_PR_NEXT } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import type { Db } from "../db/migrate.ts";
import { prState, runs } from "../db/schema.ts";
import { readResult } from "./integrity.ts";
import { diffStatFor, readRunJson, runDirFor } from "./diffstat.ts";
import { wordsFolder } from "./repos.ts";
import { deliveryIn, loadEvents, loweredFacts, runDetail } from "./runs.ts";
import { runChecks } from "./routes/work.ts";

export type Who = "you" | "loki" | "nobody";
export interface ResultLines {
  label: string;
  /** whether this Hub checked the signature of the run's record */ sig: "checked" | "not_checked";
  done: string; /** "nothing", or "" when the sentence in done says it already or nobody has to look at it any more */ left: string; /** the engine's own line when left was put in plain words, else null */ left_raw: string | null; who: Who; next: string;
  command: string | null;
  left_items: { id: string; what: string; question: string | null; raw: string }[];
  left_count: number;
  can_rerun: boolean;
  ended: "finished" | "stopped" | "not_started" | "unfinished";
  /** one row per number the work was asked to reach, from the run's receipt */ numbers: NumberRow[];
  numbers_worse: string[];
  /** the next step is nothing: no main button, and nothing is listed as work */ nothing: boolean;
  /** whether the run made a change; null when it recorded neither */ changed: boolean | null;
  /** why no pull request can be opened for this run, whatever this Hub may do; null when one can */ no_open: NoOpen | null;
  /** the model or agent that may only take over after a person's yes to send the code to its host; null: none, or the work is settled */ asks_host: { name: string; host: string } | null;
  /** how the work reaches the repository; only where a piece of work or a run is shown (storyOf) */ delivery?: DeliverySay;
}
export type NumberVerdict = "met" | "within_spread" | "not_met" | "not_measured";
export interface NumberRow { asked: string; before: string; after: string; verdict: NumberVerdict; said: string }

const NOT_MEASURED = "not measured";
const NO_AFTER_SAY = "not measured: the record holds no value after the change";
const NO_SAID_SAY = "not measured: the record holds no sentence for this number";
const VERDICTS: readonly NumberVerdict[] = ["met", "within_spread", "not_met", "not_measured"];

// the receipt's words come from a session's script: one plain line, never more
const text = (x: unknown): string => typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim() : "";
const midOf = (x: unknown): number | null => {
  const mid = x && typeof x === "object" ? (x as { mid?: unknown }).mid : null;
  return typeof mid === "number" && Number.isFinite(mid) ? mid : null;
};
const side = (mid: number | null, unit: string): string => mid === null ? NOT_MEASURED : `${Math.round(mid * 100) / 100}${unit ? ` ${unit}` : ""}`;

/** The numbers of a receipt as the Hub shows them. Nothing is computed: a row can only be read down to not measured, never up to met. Never throws. */
export function numbersOf(receipt: Record<string, unknown> | null): { numbers: NumberRow[]; numbers_worse: string[] } {
  const gauges = Array.isArray(receipt?.gauges) ? receipt.gauges as unknown[] : [];
  const worse = Array.isArray(receipt?.gauges_worse) ? receipt.gauges_worse as unknown[] : [];
  const numbers: NumberRow[] = [];
  for (const entry of gauges) {
    if (!entry || typeof entry !== "object") continue;
    const g = entry as Record<string, unknown>;
    const unit = text(g.unit), after = midOf(g.after);
    let verdict = VERDICTS.find((v) => v === g.verdict) ?? "not_measured";
    let said = text(g.said) || NO_SAID_SAY;
    if (verdict !== "not_measured" && after === null) {
      verdict = "not_measured";
      said = NO_AFTER_SAY;
    }
    numbers.push({ asked: text(g.asked), before: side(midOf(g.before), unit), after: side(after, unit), verdict, said });
  }
  return { numbers, numbers_worse: worse.map(text).filter(Boolean) };
}
export interface NoOpen { code: "already_merged" | "nothing_to_publish" | "refused_by_policy" | "push_refused" | "moved_on" | "not_asked"; say: string }
/** state none: a change and no pull request. unchanged: nothing changed, so there is none. unknown: the run recorded neither. */
export interface DeliverySay { state: "merged" | "closed" | "open" | "none" | "unchanged" | "unknown"; url: string | null; at: string | null; say: string; /** the pull request can be opened now */ can_open: boolean }
/** The pull request of a piece of work as the Hub last read it. */
export interface PrOfWork { url: string; state: string | null; merged_at: string | null }

const CACHE_MAX = 500;
const cache = new Map<string, ResultLines>();
// lines made without the run's files are used this long only, so a copy that arrives later shows
const NO_FILES_TTL_MS = 60_000;
const madeWithout = new Map<string, number>();

/** The four lines of a run that has ended; null for a run that has not (or one this Hub does not know). Cached per run, end time and what the Hub found out about its record.
 *  pr: the state of the pull request of the piece of work when the caller read it; without it, the state of the run's own. */
export function resultLines(db: Db, source: string, run: string, pr?: string | null): ResultLines | null {
  const row = db.select({ endedAt: runs.endedAt, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, sigChecked: runs.sigChecked, reread: runs.reread, prUrl: runs.prUrl }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (!row?.endedAt) return null;
  const state = pr !== undefined ? pr : row.prUrl ? db.select({ state: prState.state }).from(prState).where(eq(prState.prUrl, row.prUrl)).get()?.state ?? null : null;
  const tampered = row.tampered === 1, attested = row.attested === 1, checked = row.sigChecked === 1;
  const verdict = String(readResult({ verdict: row.verdict, tampered, attested, sig_checked: checked }).word ?? "");
  const key = `${source}/${run}/${row.endedAt}/${row.tampered}${row.attested}${row.sigChecked}${row.reread ?? "?"}`, hit = cache.get(key);
  const shown = (l: ResultLines): ResultLines => { const x = afterPr(l, verdict, state); if (!x.nothing && x.who === "nobody" && !x.can_rerun && x.next.startsWith("Nothing to do")) return { ...x, nothing: true }; return x.can_rerun && noNewStart(db, source, run, state) ? { ...x, can_rerun: false } : x; }; // never offered where it would open a second pull request
  if (hit && Date.now() - (madeWithout.get(key) ?? Date.now()) < NO_FILES_TTL_MS) return shown(hit);
  let lines: ResultLines, noFiles = false;
  try {
    const dir = runDirFor(db, source, run);
    noFiles = !dir;
    const receipt = dir ? readRunJson(dir.runDir, "receipt.json") : null;
    const nums = numbersOf(receipt);
    const mergeState = dir ? readRunJson(dir.runDir, "merge-state.json") : null;
    // the engine knows a changed log by its own event; the Hub found the change by reading the log, so it says so the same way
    const events = [...loadEvents(db, source, run), ...(tampered ? [{ type: "tamper.detected", data: {} }] : [])];
    const r = runResultOf({ runId: run, events: events as never, receipt, mergeState, ...(row.reread && !receipt ? { facts: loweredFacts(row.reread) } : {}), ...(dir?.repoReal ? { repoDir: dir.repoReal } : {}) });
    const four = new Map(fourLines(r)), command = r.next.command;
    // a run a person stopped goes on when it is started again, though the engine says the turn is theirs; one stopped by a limit needs a new limit first
    const goesOn = r.ended === "stopped" && !!command && command.startsWith("loki start") && !command.includes("<");
    // one thing left that the hold table knows is said in the table's plain sentence; the engine's own line stays in left_raw
    const only = r.left.length === 1 && HOLD_LABELS.some((h) => h.kinds.includes(r.left[0]!.kind)) ? r.left[0]! : null;
    const engineLeft = four.get("Left") ?? "", plainLeft = only ? plainHold(only.raw, { verdict: r.label, heldByKinds: [] }).plain : null;
    const said = oneSentence(four.get("Done") ?? "", plainLeft ?? engineLeft, r.left.length === 1 && r.left[0]!.kind === "stopped", () => toCheck(db, source, run));
    lines = {
      label: labelOf(r.label).words, sig: checked ? "checked" : "not_checked", ...said, left_raw: plainLeft ? engineLeft : null, who: r.who, next: r.next.say, command,
      left_items: leftLines(r.left).slice(0, 5).map(({ n: _n, ...line }) => line), left_count: r.left.length,
      can_rerun: !tampered && ((r.who === "loki" && r.next.say !== NO_RERUN_NEXT) || goesOn), ended: r.ended,
      ...nums,
      nothing: false, asks_host: r.asks_host ?? null, ...changeOf(db, source, run, events as never, receipt, row.prUrl, row.verdict),
    };
  } catch { return null; }
  if (tampered) lines = { ...lines, label: "TAMPERED", who: "you", numbers: [], numbers_worse: [], asks_host: null };
  else if (verdict === "UNVERIFIED") lines = { ...lines, label: "UNVERIFIED", done: "the run says it is done, but its record is not signed", left: "a signed record of the run", left_raw: null, who: "you", next: "Do not merge it on this record alone: check the change yourself, or start the work again", command: null, can_rerun: false, numbers: [], numbers_worse: [] };
  else if (/^(VERIFIED|ALREADY_SATISFIED) \(/.test(verdict)) lines = { ...lines, done: `${lines.done}; this Hub holds no key to check the signature` };
  if (cache.size >= CACHE_MAX) { const oldest = cache.keys().next().value as string; cache.delete(oldest); madeWithout.delete(oldest); }
  cache.set(key, lines);
  if (noFiles) madeWithout.set(key, Date.now()); else madeWithout.delete(key);
  return shown(lines);
}

/** How many things there are to check, as the page of the run counts them: what holds the label and, on a failed run, the lines no rule could class. 0 when it lists none. */
function toCheck(db: Db, source: string, run: string): number {
  const c = runChecks(db, source, run, false), d = runDetail(db, source, run);
  if (!c || !d) return 0;
  const unclassed = d.effective_verdict === "NOT_PROVEN" ? 0 : d.not_proven_plain.filter((h) => h.holds === "unknown" && !h.raw.startsWith(PR_NOT_OPENED)).length;
  return c.items.length + (c.items_cut ?? 0) + unclassed;
}
/** Done and left of a run whose label is not a pass, or that was stopped, as one sentence: what was reached, and what keeps it from more. Every other run keeps the engine's two lines. */
function oneSentence(done: string, left: string, stopped: boolean, count: () => number): Pick<ResultLines, "done" | "left"> {
  const reached = done.replace(NOT_PROVEN_YET, ""), held = reached !== done;
  if (stopped) return { done: held ? `${reached}, but ${left}` : `${left}, and nothing was proven by then`, left: "" };
  if (!held || left === "" || left === "nothing") return { done, left };
  const many = /^(\d+) things$/.test(left), n = many ? count() : 0;
  if (many && !n) return { done, left: "" }; // no held line is listed, so no count is said
  return { done: `${done}: ${many ? `${n} thing${n === 1 ? "" : "s"} to check` : left.replace(/^(?!Loki\b)[A-Z](?![A-Z])/, (c) => c.toLowerCase())}`, left: "" };
}
/** The sentence of work nobody has anything to do about any more: what was reached, and nothing else. */
const reachedOnly = (done: string): string => done.replace(/, (?:but|so) Loki cannot call it proven yet(?:: .*)?$/s, "");

/** The lines are the run's own, written before a person merged or closed its pull request: after that nobody has anything to do. A record that does not hold and a question stay as they are. */
function afterPr(lines: ResultLines, verdict: string, state: string | null): ResultLines {
  if ((state !== "merged" && state !== "closed") || /^(TAMPERED|UNVERIFIED|SPEC_CONFLICT)/.test(verdict)) return lines;
  const next = state === "merged" ? "Nothing to do: the pull request was merged" : "Nothing to do: the pull request was closed without a merge";
  return { ...lines, done: reachedOnly(lines.done), left: lines.left === "nothing" ? "nothing" : "", who: "nobody", next, command: null, can_rerun: state === "closed" && lines.can_rerun, nothing: true, asks_host: null };
}

const STOPPED_RUN = /^(STOPPED|CANCELLED)/;
/** Whether the run made a change, and why no pull request can be opened for it. The engine's own rule decides the second (publishableNote): only a run whose own pull request
 *  step failed in a way a second try can fix is published, so the Hub offers and starts nothing else. */
function changeOf(db: Db, source: string, run: string, events: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[], receipt: Record<string, unknown> | null, prUrl: string | null, verdict: string | null): Pick<ResultLines, "changed" | "no_open"> {
  const listed = events.findLast((e) => e.type === "run.completed")?.data?.["not_proven"], notes = (Array.isArray(listed) ? listed : []).filter((x): x is string => typeof x === "string");
  const note = notes.find((n) => n.startsWith(PR_NOT_OPENED)), why = note?.slice(PR_NOT_OPENED.length) ?? "", secret = notes.some((n) => n.startsWith("not pushed: ")) || (receipt?.["push_refused"] ?? null) !== null;
  const changed = ((): boolean | null => {
    if (prUrl || secret || (note && !/^nothing (to push: |changed, )/.test(why))) return true;
    if (why || verdict?.startsWith("ALREADY_SATISFIED")) return false;
    const committed = events.findLast((e) => e.type === "stage.completed" && e.stage === "commit")?.data?.["committed"];
    if (committed === true) return true;
    const files = diffStatFor(db, source, run)?.files.length ?? (events.findLast((e) => e.type === "heartbeat" && typeof (e.data["diff"] as { files?: unknown } | null)?.files === "number")?.data["diff"] as { files: number } | undefined)?.files;
    return files ? true : files === 0 || committed === false ? false : null;
  })();
  const no = (code: NoOpen["code"], say: string): NoOpen => ({ code, say });
  const no_open = changed === false ? no("nothing_to_publish", "Nothing changed, so there is no pull request.")
    : secret ? no("push_refused", "The change was not pushed because something in it looks like a secret. Take it out, then start the work again.")
    : why.startsWith("policy denied") ? no("refused_by_policy", "A policy of this repository does not allow this pull request. Ask the person who keeps the policy, then start the work again.")
    : why.startsWith("continue: ") ? no("moved_on", "The pull request this run worked on moved on meanwhile, so its change was not added. Start the work again.")
    : !notes.some(publishableNote) ? no("not_asked", "The run did not try to open a pull request, so its work stays on its own branch.") : null;
  return { changed, no_open };
}

/** The number at the end of a pull request's address, as people say it. */
const prName = (url: string): string => { const n = /\/(\d+)\/?$/.exec(url)?.[1]; return n ? `Pull request #${n}` : "The pull request"; };
/** Why a pull request cannot be opened for a run whose work has a merged one. */
export const mergedNoOpen = (url: string): NoOpen => ({ code: "already_merged", say: `${prName(url)} of this work was merged, so there is nothing to open.` });

/** The attempt a piece of work is told by, the one rule for the page, the list and Montrics. */
export function shownOf<R extends { endedAt: string | null }>(o: { latest: R; prRun: R | null; prState: string | null | undefined; bucket: string; distrust: boolean }): R {
  return o.prState === "merged" && o.prRun && o.prRun.endedAt && o.latest.endedAt && o.bucket === "delivered" && !o.distrust ? o.prRun : o.latest;
}

/** THE one story of a piece of work, all its attempts together. shown: the attempt the work is told by (the merged one once a pull request was merged, else the newest). later: the
 *  newest attempt when it is not that one: it is told in one sentence, and it neither lowers nor raises what the merged attempt recorded. Every part of the page reads this answer. */
export function storyOf(db: Db, a: { shown: { source: string; run: string }; later?: { source: string; run: string; at: string | null; verdict: string } | null; pr: PrOfWork | null }): ResultLines | null {
  const own = resultLines(db, a.shown.source, a.shown.run, a.pr?.state ?? null);
  if (!own) return null;
  const later = a.pr ? null : deliveryIn(db, a.shown.source, a.shown.run, null).published, pr = a.pr ?? (later ? { url: later.url, state: null, merged_at: null } : null), state = pr?.state === "merged" || pr?.state === "closed" ? pr.state : "open";
  const no = pr ? null : own.no_open, delivery: DeliverySay = pr
    ? { state, url: pr.url, at: pr.merged_at, can_open: false, say: state === "merged" ? `${prName(pr.url)} was merged${pr.merged_at ? ` ${pr.merged_at}` : ""}.` : `${prName(pr.url)} ${state === "closed" ? "was closed without a merge" : pr.state ? "is open" : "was opened"}.` }
    : { state: own.changed === null ? "unknown" : own.changed ? "none" : "unchanged", url: null, at: null, can_open: own.changed !== false && !no && /^(VERIFIED|TESTED|NOT[ _]PROVEN)/i.test(own.label), say: own.changed === false ? "Nothing changed, so there is no pull request." : own.changed === null && no ? "This run recorded no change and no pull request." : "No pull request was opened." };
  const l = a.later;
  if (!l) return { ...own, delivery };
  const then = resultLines(db, l.source, l.run, null), when = l.at ? ` ${l.at}` : "", stopped = STOPPED_RUN.test(l.verdict) || then?.ended === "stopped", failed = /^FAILED/.test(l.verdict);
  const looked = then?.changed === false && !stopped && !failed;
  // the later look ran the tests of that work on the merged code and they passed: that is said, and nothing is left open by it
  const passed = looked && loadEvents(db, l.source, l.run).some((e) => (e.data["stop"] as { tested?: unknown } | null | undefined)?.tested === true);
  const after = looked ? `Checked again${when}: nothing needed to change${passed ? ", and its tests pass" : ""}` : `A later run ${stopped ? "was stopped" : failed ? "failed" : "ended"}${when}${then?.changed === false ? " and changed nothing" : ""}`;
  // what the merged attempt left stands as it was written; a later look that proves less is said, never counted
  const more = [looked && !passed && !/^(VERIFIED|TESTED|ALREADY)/.test(then!.label.toUpperCase()) ? "A later check did not confirm it" : "", then?.changed ? "The change of the later run is not in the merged pull request" : ""].filter(Boolean);
  return { ...own, done: [own.done.replace(/\.$/, ""), after, ...more].join(". "), delivery };
}

/** Why this Hub does not start this run again, or null when it may: it was started from words, it has ended, its pull request is not merged or closed, and this machine
 *  has no record of it, so a start here would begin from nothing and open a second one. On the machine it ran on it goes on with that pull request.
 *  pr: the state of the pull request when the caller read it. */
export function noNewStart(db: Db, source: string, run: string, pr?: string | null): string | null {
  const row = db.select({ endedAt: runs.endedAt, issueRef: runs.issueRef, prUrl: runs.prUrl, originRepo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (!row?.endedAt || !row.prUrl || row.issueRef) return null;
  const state = pr !== undefined ? pr : db.select({ state: prState.state }).from(prState).where(eq(prState.prUrl, row.prUrl)).get()?.state;
  return state === "merged" || state === "closed" || wordsFolder(db, source, run, row.originRepo) ? null : WORDS_PR_NEXT;
}

/** Whose turn it is, by the cheap rule that counts every piece of work: the verdict, the pull request and the run's outcome event, nothing else read. */
export function whoOf(a: { verdict: string; hasPr: boolean; pr: string | null | undefined; outcome: { command?: unknown; ended?: unknown; label?: unknown } | null }): Who {
  const v = a.verdict.toUpperCase(), tested = v === "TESTED" || a.outcome?.label === "TESTED";
  if (/^(STOPPED|CANCELLED)/.test(v) || a.outcome?.ended === "stopped") return "nobody";
  if (v.startsWith("SPEC_CONFLICT")) return "you";
  if (a.hasPr && (a.pr === "merged" || a.pr === "closed")) return "nobody";
  if (v.startsWith("ALREADY_SATISFIED")) return "nobody";
  if (tested) return "you";
  if (v.startsWith("VERIFIED")) return a.hasPr ? "you" : "nobody";
  if (v.startsWith("NOT_PROVEN") || v.startsWith("FAILED")) return "loki";
  return "nobody";
}
