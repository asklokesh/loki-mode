// The goal ledger (#966, #827): for every line of a goal, whether it is shown, still open, or dropped with a person's agreement; what each order did; what was
// asked of a person; days and dollars. New file: commands/issues_epic.ts labelled a program, and nothing owned which line is finished or what a person agreed to.
// Everything here is read from the goal record (record.ts), so a restarted runner reads the same ledger; the label (programOutcome) is read from the same record.
import { applyEdgeAnswers } from "./edge_rules.ts";
import { pickOf, recordPick } from "./alternatives.ts";
import { amended } from "./agreement.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { exitCodeOf, labelCol, labelWords } from "../engine10/output.ts";
import { readJudgments } from "../features/opus_consult.ts";
import { label, notCounted, type ProofBlock, type Verified } from "../util/label_gate.ts";
import { acceptDrop, addAcceptance, frozenLinesHash, hubPlanApproved, isPartialAttemptCost, judgeDir, lineOf, nowIso, outcomeAgreementProblem, writeProgram, type AcceptanceLine, type GoalAsk, type OrderInput, type Program, type ProgramPart, type ProgramRecord, planOutcomeState } from "./record.ts";

// ---------- the rows of a split or a goal, their cost and their PR lines ----------
export interface SliceResult {
  id: string;
  title: string;
  parent: string | null;
  outcome: string;
  pr: string | null;
  cost: string;
  branch?: string | null;
  rc?: number; // the slice run's exit code
  usd?: number | null; // the slice run's own unrounded cost; null when it reported none
  reason?: string; // the slice run's own Reason line (a SPEC_CONFLICT's question), when it printed one
  partial?: { usd: number; measured: number; total: number } | null; // usd is null but some sessions priced: the known dollars (splitCost adds them, the slice still counts unmeasured)
  budget?: boolean; // the slice hit its budget (exit 3, or an Outcome: BUDGET_STOP line when LOKI_DURABLE_STATE maps every failure to 20)
  proof?: ProofBlock | null; // the last rule's record in the slice run's receipt (util/label_gate.ts); a VERIFIED slice without one is not counted
  runId?: string; // ONE-PR (issues_combine.ts): the slice run's id (its receipt is kept under <receipts dir>/receipts/<id>), its worktree and task text
  worktree?: string;
  task?: string;
}
/** The one cost sum of a split: slices that ran (a SKIPPED slice never did) plus the planning sessions, from unrounded figures. `parts` counts
 *  every figure that should exist, `measured` those that do; a slice priced for some sessions only adds its known dollars to usd but stays unmeasured; usd is null when none does, never $0.00 for an unknown. */
export function splitCost(rows: readonly SliceResult[], planUsd: readonly (number | null)[] = []): { usd: number | null; measured: number; parts: number; slices: number; planning: number } {
  const ran = rows.filter((r) => r.cost !== "-"), figures = [...ran.map((r) => (typeof r.usd === "number" ? r.usd : null)), ...planUsd];
  const known = figures.filter((u): u is number => u !== null);
  const part = ran.filter((r) => typeof r.usd !== "number" && r.partial).reduce((a, r) => a + (r.partial?.usd ?? 0), 0), any = known.length > 0 || ran.some((r) => typeof r.usd !== "number" && r.partial);
  return { usd: any ? known.reduce((a, u) => a + u, 0) + part : null, measured: known.length, parts: figures.length, slices: ran.length, planning: planUsd.length };
}
/** The cost text shared by the epic tree footer and the Cost line. */
export function splitCostText(c: ReturnType<typeof splitCost>): string {
  const what = `${c.slices} slice run${c.slices === 1 ? "" : "s"}${c.planning ? ` + ${c.planning} planning session${c.planning === 1 ? "" : "s"}` : ""}`;
  return c.usd === null ? `not measured (${what})` : c.measured < c.parts ? `partial: $${c.usd.toFixed(2)} for ${c.measured} of ${c.parts} (${what})` : `$${c.usd.toFixed(2)} (${what})`;
}
/** D48: at most `room` PR lines (the default output stays within 8 lines); past it the last line counts the rest, which the epic tree above lists. The first line is always a URL, so `loki backlog` still reads it. */
export function prLines(urls: readonly string[], room: number): string[] {
  const r = Math.max(1, room);
  if (urls.length <= r || r === 1) return urls.slice(0, r).map((u) => `${labelCol("PR")}${u}`);
  return [...urls.slice(0, r - 1).map((u) => `${labelCol("PR")}${u}`), `${labelCol("PR")}(+${urls.length - r + 1} more, one per slice; listed in the epic tree above)`];
}

const oneLine = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

// ---------- the frozen lines (#964) ----------
/** The goal's own lines: a check an order adds for itself is not one. */
export const goalLines = (rec: Pick<ProgramRecord, "acceptance">): AcceptanceLine[] => rec.acceptance.filter((l) => !l.part);
/** sha256 over every goal line's id and words, in order. A dropped line stays in it: a line is never taken out of the goal without a trace. */
export const linesHash = frozenLinesHash;
/** Bind the review to the exact goal, frozen revision and ordered checks. */
export function exampleHash(rec: ProgramRecord): string {
  // The initial home commit is discovered after opening a new program. A
  // resumed record can carry the same fields in a different insertion order.
  const w = rec.workspace;
  const workspace = w && [w.name, w.revision, w.home, w.initial_home, Object.keys(w.members).sort().map(k => [k, w.members[k]])];
  return createHash("sha256").update(JSON.stringify([rec.goal, rec.frozen, linesHash(rec), workspace, rec.base_branch,
    rec.examples?.script_sha256, rec.examples?.checks])).digest("hex");
}

/** Freezes the goal's lines before the first plan (revision 1). A goal whose lines are frozen already keeps them. */
export function freezeLines(p: Program, by: string): void {
  if (p.rec.frozen) return;
  const at = nowIso();
  const sha256 = linesHash(p.rec);
  p.rec.frozen = { sha256, at, revision: 1, history: [{ revision: 1, sha256, at, by, change: `${goalLines(p.rec).length} lines frozen` }] };
  writeProgram(p.path, p.rec);
}
/** Whether the lines in the record are still the frozen ones; the sentence for a person when they are not. */
export function frozenProblem(rec: ProgramRecord): string | null {
  if (!rec.frozen || linesHash(rec) === rec.frozen.sha256) return null;
  return `the goal's lines in the record are not the ones that were frozen (sha256 ${rec.frozen.sha256.slice(0, 12)}, revision ${rec.frozen.revision}): the record was changed outside Loki`;
}
function refreeze(p: Program, by: string, change: string): void {
  const f = p.rec.frozen;
  if (!f) return;
  const at = nowIso();
  const sha256 = linesHash(p.rec);
  const revision = f.revision + 1;
  p.rec.frozen = { ...f, sha256, at, revision, history: [...f.history, { revision, sha256, at, by, change }] };
  if (!p.rec.agreement) return;
  const signed = planOutcomeState(p);
  p.rec.agreement = amended(p.rec.agreement, goalLines(p.rec).filter((l) => l.state !== "dropped"), signed.state === "confirmed" ? signed.outcome.terms : undefined);
}

// ---------- what a person says about the lines ----------
export type LineChange =
  | { kind: "accept" | "keep"; id: string }
  | { kind: "drop"; id: string; reason: string }
  | { kind: "change"; id: string; text: string }
  | { kind: "add"; text: string }
  | { kind: "pick"; id: string }
  | { kind: "go" };
/** The line changes in what a person wrote, one per line of text: "accept drop L3", "keep L3", "drop L3: why", "change L2: new words", "add line: words", "go".
 *  Anything else is a direction for the planner and is left as it is: a sentence that only begins like one ("change L2 to be built first") never rewrites a line. Pure. */
export function lineChanges(text: string): LineChange[] {
  return text.split("\n").flatMap((raw): LineChange[] => {
    const t = oneLine(raw);
    const accept = /^accept(?:\s+(?:the\s+)?drop(?:ping)?(?:\s+of)?)?\s+(L\d+)\W*$/i.exec(t);
    if (accept) return [{ kind: "accept", id: accept[1]!.toUpperCase() }];
    const keep = /^keep\s+(L\d+)\W*$/i.exec(t);
    if (keep) return [{ kind: "keep", id: keep[1]!.toUpperCase() }];
    const drop = /^drop\s+(L\d+)(?:\s*[:,]\s*|\s+-\s+)(\S.*)$/i.exec(t);
    if (drop) return [{ kind: "drop", id: drop[1]!.toUpperCase(), reason: drop[2]! }];
    const change = /^change\s+(L\d+)\s*:\s*(\S.*)$/i.exec(t);
    if (change) return [{ kind: "change", id: change[1]!.toUpperCase(), text: change[2]! }];
    const picked = pickOf(t);
    if (picked) return [{ kind: "pick", id: picked }];
    const add = /^add\s+line\s*:\s*(\S.*)$/i.exec(t);
    if (add) return [{ kind: "add", text: add[1]! }];
    return /^(?:go|go ahead|build it|yes)\W*$/i.test(t) ? [{ kind: "go" }] : [];
  });
}
/** Carries out line changes a person made and freezes the lines again. A changed line is open again, whatever had shown it before. Returns what was done, in
 *  plain words, and whether any line changed (the plan then has to be made again). */
export function applyChanges(p: Program, changes: readonly LineChange[], by: string): { said: string[]; changed: boolean } {
  const said: string[] = [];
  let changed = false;
  for (const c of changes) {
    if (c.kind === "go") continue;
    if (c.kind === "pick") {
      const r = recordPick(p.rec, c.id, by, nowIso());
      said.push(r.say);
      changed ||= r.replan;
      continue;
    }
    if (c.kind === "add") {
      const id = addAcceptance(p, p.rec.waves.length, [{ text: c.text }])[0]!;
      const l = lineOf(p, id); // the same words can be there already, as an order's own check or a dropped line: the person makes it a line of the goal
      delete l.part;
      if (l.state === "dropped") Object.assign(l, { state: "open", reason: null, drop: null, accepted: null });
      refreeze(p, by, `${id} added`);
      said.push(`${id} added: ${c.text}`);
      changed = true;
      continue;
    }
    const l = p.rec.acceptance.find((x) => x.id === c.id && (!x.part || c.kind !== "change")); // an order's own check is Loki's words, but a person can keep it or let it go
    if (!l) { said.push(`${c.id} is not a line of this goal; nothing was changed`); continue; }
    if (c.kind === "keep") {
      if (l.state === "dropped") { // they agreed to drop it before and take that back: it has to be shown after all
        Object.assign(l, { state: "open", reason: null, accepted: null });
        refreeze(p, by, `${c.id} back in the goal`);
        changed = true;
      }
      l.drop = null;
      said.push(`${c.id} stays in the goal`);
      continue;
    }
    if (c.kind === "accept" && !l.drop) { said.push(`nobody proposed to drop ${c.id}; to drop it yourself, write: drop ${c.id}: <why>`); continue; }
    if (c.kind === "change") {
      if (l.state !== "dropped" && !l.drop && oneLine(l.text) === oneLine(c.text)) { said.push(`${c.id} already says that; nothing was changed`); continue; } // nothing rested on other words
      Object.assign(l, { text: c.text, state: "open", proven_by: null, proven_on: null, proven_across: null, reason: null, drop: null, accepted: null });
      refreeze(p, by, `${c.id} changed`);
      said.push(`${c.id} is now: ${c.text}`);
      changed = true;
      continue;
    }
    acceptDrop(p, c.id, by, c.kind === "drop" ? c.reason : undefined);
    refreeze(p, by, `${c.id} dropped`);
    said.push(`${c.id} dropped with your agreement: ${lineOf(p, c.id).reason}`);
    changed ||= c.kind === "drop";
  }
  writeProgram(p.path, p.rec);
  return { said, changed };
}
/** The answers a person gave through `loki answer` or the Hub since the last round, carried out once each; an answer also closes the questions open when it came. */
export function applyAnswers(p: Program): { said: string[]; changed: boolean; go: boolean; edges?: boolean; agreement_hold?: string } {
  const agreement_hold = outcomeAgreementProblem(p);
  if (agreement_hold) return { said: [], changed: false, go: false, agreement_hold };
  const out = { said: [] as string[], changed: false, go: false, edges: false };
  for (const a of p.rec.answers) {
    if (a.applied) continue;
    const changes = lineChanges(a.text);
    const r = applyChanges(p, changes, a.source);
    out.said.push(...r.said);
    out.changed ||= r.changed;
    const edge = applyEdgeAnswers(p.rec, a.text, a.source);
    out.said.push(...edge.said);
    out.changed ||= edge.rules;
    out.edges ||= edge.changed;
    a.applied = true;
    const go = changes.some(c => c.kind === "go") && (!p.rec.hub_request || (!!a.hub_plan_sha256 && hubPlanApproved(p.rec)));
    out.go ||= go;
    for (const q of p.rec.asks ?? []) {
      if (q.answered || q.kind === "drop" || q.at > a.at) continue;
      // A general answer, steer or CLI "yes" cannot close a local Hub plan review.
      if (q.kind === "plan" && p.rec.hub_request && !go && !r.changed) continue;
      q.answered = { at: a.at, text: a.text.slice(0, 300) };
    }
  }
  for (const q of p.rec.asks ?? []) {
    if (q.kind !== "drop" || q.answered) continue;
    const open = (q.lines ?? []).filter((id) => { const l = p.rec.acceptance.find((x) => x.id === id); return !!l && l.state === "open" && !!l.drop; });
    if (!open.length) q.answered = { at: nowIso(), text: "every proposed drop was answered" };
  }
  writeProgram(p.path, p.rec);
  return out;
}
/** Records one question for a person, once: the same open question is not asked again. */
export function ask(p: Program, q: Pick<GoalAsk, "kind" | "text" | "lines">): GoalAsk {
  const asks = (p.rec.asks ??= []);
  const had = asks.find((x) => !x.answered && x.kind === q.kind && x.text === q.text);
  if (had) return had;
  const made: GoalAsk = { id: `Q${asks.length + 1}`, at: nowIso(), kind: q.kind, text: q.text, ...(q.lines ? { lines: q.lines } : {}), answered: null };
  asks.push(made);
  writeProgram(p.path, p.rec);
  return made;
}
/** Open lines the planner proposed to drop and nobody has answered. */
export const waitingDrops = (rec: ProgramRecord): AcceptanceLine[] => rec.acceptance.filter((l) => l.state === "open" && !!l.drop);

// ---------- what is shown ----------
/** A line counts as shown only by a landed order's proof on the goal branch; one that needs several repositories only once a check passed with their final
 *  trees side by side (proven_across). Until then it was shown green on one repository's tree at most, which is not proof. */
export const lineProven = (l: AcceptanceLine): boolean => l.state === "proven" && (!(l.needs ?? []).length || !!l.proven_across);
/** #966: finished means every line of the goal is shown, or dropped with a person's agreement. Nothing less, and never a goal with no line. */
export function goalFinished(rec: ProgramRecord): boolean {
  const lines = goalLines(rec);
  return lines.length > 0 && lines.every((l) => lineProven(l) || (l.state === "dropped" && !!l.accepted));
}
export interface LedgerLine { id: string; text: string; state: "shown" | "open" | "dropped";
  shown_by?: { order: string; statement: string; statement_sha256: string | null; tree: string | null };
  dropped?: { reason: string; agreed_by: string; at: string }; proposed_drop?: string; carried_by: string[] }
export interface LedgerOrder { id: string; round: number; repo: string; title: string; state: string; lines: string[]; after: string[]; inputs: OrderInput[]; hands_over: string[]; pack_sha256: string | null; statement: string | null; usd: number | null; outcome_id?: string }
export interface GoalLedger { goal: string; lines: LedgerLine[]; shown: number; open: number; dropped: number; finished: boolean;
  outcome?: import("./record.ts").ProgramOutcome;
  frozen: { sha256: string; revision: number; at: string; intact: boolean } | null; job: { kind: string; size: string } | null;
  plan: Pick<NonNullable<ProgramRecord["plan"]>, "depth" | "product" | "technical" | "sha256" | "shown"> | null; orders: LedgerOrder[];
  asks: { total: number; open: { id: string; kind: string; text: string }[] }; days: number | null; usd: number | null; usd_tracked: number; usd_unmeasured: number; usd_partial?: number }
const fileSha = (path: string): string | null => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; } };
const knownUsd = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Actual amount known for each recorded attempt, with completeness kept separately. */
export function recordedPartSpend(part: ProgramPart): { usd: number | null; complete: boolean }[] {
  if (Array.isArray(part.spent) && part.spent.length) return part.spent.map((value, index) => {
    const partial = part.spent_partial?.[index];
    return knownUsd(value) ? { usd: value, complete: true }
      : { usd: value === null && isPartialAttemptCost(partial) ? partial.usd : null, complete: false };
  });
  return part.result ? [{ usd: knownUsd(part.usd) ? part.usd : null, complete: knownUsd(part.usd) }] : [];
}
/** The ledger of a goal, read from its record. `judged` is what the goal's own judgment calls cost (record.ts keeps them beside the record). */
export function goalLedger(repoDir: string, rec: ProgramRecord, judged: readonly (number | null)[] = [], now: number = Date.now(), localOutcome?: import("./record.ts").ProgramOutcome | null): GoalLedger {
  const parts = rec.waves.flatMap((w) => Object.values(w.parts).filter((x) => !x.closing).map((x) => ({ round: w.n, x })));
  const outcome = localOutcome?.goal_sha256 === rec.spec_sha256 ? localOutcome : null;
  const lines = goalLines(rec).map((l): LedgerLine => {
    const state = lineProven(l) ? "shown" : l.state === "dropped" && l.accepted ? "dropped" : "open";
    return { id: l.id, text: oneLine(l.text), state, carried_by: parts.filter((p) => !p.x.superseded_by && !p.x.withdrawn && (p.x.lines ?? []).includes(l.id)).map((p) => p.x.id),
      ...(state === "shown" ? { shown_by: { order: l.proven_by!.part, statement: l.proven_by!.receipt, statement_sha256: fileSha(resolve(repoDir, l.proven_by!.receipt)), tree: l.proven_on?.tree ?? null } } : {}),
      ...(state === "dropped" ? { dropped: { reason: l.reason ?? "", agreed_by: l.accepted!.by, at: l.accepted!.at } } : {}),
      ...(state === "open" && l.drop ? { proposed_drop: l.drop.reason } : {}) };
  });
  const spent = parts.flatMap(({ x }) => {
    const recorded = recordedPartSpend(x);
    if (x.state === "started" || (!recorded.length && (x.run_id || x.state === "lost"))) recorded.push({ usd: null, complete: false });
    return recorded;
  });
  const other = [...(Array.isArray(rec.plan_usd) ? rec.plan_usd : []), ...judged];
  spent.push(...other.map(value => knownUsd(value) ? { usd: value, complete: true } : { usd: null, complete: false }));
  const known = spent.flatMap(row => row.usd === null ? [] : [row.usd]), total = known.reduce((sum, usd) => sum + usd, 0);
  const partial = spent.flatMap(row => row.usd === null || row.complete ? [] : [row.usd]);
  const sumKnown = known.length > 0 && Number.isFinite(total);
  const started = rec.first_opened ? Date.parse(rec.first_opened) : NaN;
  const ended = rec.finished_at ? Date.parse(rec.finished_at) : rec.complete ? NaN : now;
  const elapsed = ended - started;
  const asks = rec.asks ?? [];
  return {
    goal: oneLine(rec.goal), lines, shown: lines.filter((l) => l.state === "shown").length, open: lines.filter((l) => l.state === "open").length, dropped: lines.filter((l) => l.state === "dropped").length,
    ...(outcome ? { outcome } : {}),
    finished: rec.complete && goalFinished(rec),
    frozen: rec.frozen ? { sha256: rec.frozen.sha256, revision: rec.frozen.revision, at: rec.frozen.at, intact: frozenProblem(rec) === null } : null,
    job: rec.reading?.job ? { kind: rec.reading.job.kind, size: rec.reading.job.size } : null,
    plan: rec.plan ? { depth: rec.plan.depth, product: rec.plan.product, technical: rec.plan.technical, sha256: rec.plan.sha256, shown: rec.plan.shown } : null,
    orders: parts.map(({ round, x }) => ({ id: x.id, round, repo: x.repo ?? ".", title: x.title, state: x.withdrawn ? "withdrawn" : x.superseded_by ? "replaced" : x.state === "done" ? "landed" : x.state, lines: x.lines ?? [], after: x.depends_on, inputs: x.inputs ?? [], hands_over: x.hands_over ?? [], pack_sha256: x.pack?.sha256 ?? null, statement: x.result?.receipt ?? null, usd: knownUsd(x.usd) ? x.usd : null, ...(outcome ? { outcome_id: outcome.id } : {}) })),
    asks: { total: asks.length, open: asks.filter((q) => !q.answered).map((q) => ({ id: q.id, kind: q.kind, text: q.text })) },
    days: Number.isFinite(elapsed) && elapsed >= 0 ? Math.round((elapsed / 86_400_000) * 100) / 100 : null,
    usd: sumKnown ? total : null, usd_tracked: spent.length, usd_unmeasured: spent.filter(row => !row.complete).length,
    ...(sumKnown && partial.length ? { usd_partial: partial.reduce((sum, usd) => sum + usd, 0) } : {}),
  };
}
/** What the goal's own judgment calls cost, from the folder beside its record (features/opus_consult.ts readJudgments: a call's first line only says it started). */
export const judgedCosts = (recordPath: string): (number | null)[] => readJudgments(judgeDir(recordPath)).filter((j) => j.outcome !== "started").map((j) => j.usd);
/** The ledger as a person reads it, in `loki status`, the goal's account and its pull request. `each`: with one row for every line. */
export function ledgerText(l: GoalLedger, each = true): string[] {
  const amount = l.usd === null ? "not measured" : l.usd > 0 && l.usd < 0.005 ? "less than $0.01" : `$${l.usd.toFixed(2)}`;
  const cost = l.usd === null || !l.usd_unmeasured ? amount
    : `${amount} known (${l.usd_unmeasured} of ${l.usd_tracked} tracked charges ${l.usd_partial === undefined ? "unpriced" : "incomplete"})`;
  return [
    `Ledger: ${l.shown} shown, ${l.open} open, ${l.dropped} dropped with agreement, of ${l.shown + l.open + l.dropped}; ${l.finished ? "the goal is finished" : "the goal is not finished"}`,
    ...l.lines.filter((x) => each || x.proposed_drop).map((x) => `  ${x.id} ${x.state}: ${x.text}${x.shown_by ? ` (by order ${x.shown_by.order}, statement ${x.shown_by.statement})` : ""}${x.dropped ? ` (${x.dropped.reason}; agreed by ${x.dropped.agreed_by})` : ""}${x.proposed_drop ? ` (Loki proposes to drop it: ${x.proposed_drop}; it waits for your word)` : ""}`),
    ...l.asks.open.map((q) => `  Waits for you (${q.id}): ${q.text}`),
    `  Asked of you: ${l.asks.total}; days: ${l.days ?? "not available"}; dollars: ${cost}`,
  ];
}

// ---------- the label ----------
/** One order's row in the program record (a SliceResult plus where it sits in the program). `landed` is true only when the part's
 *  commit is in the program's target tip; a missing value is not landed. A re-scoped part stays in the account with `superseded_by`. */
export interface OrderRow extends SliceResult { wave: number; landed?: boolean; superseded_by?: string | null; lines?: string[]; receipt?: string | null; proof?: ProofBlock | null /* the last rule's record in that receipt; null when it holds none */; withdrawn?: boolean /* a person changed the lines while it waited: it is in the account and never a reason against the label */; closing?: boolean /* a closing part (re-proves on the final tree): judged only through ProgramState.closing */ }
/** One goal line: proven only with the receipt that proved it (proven_by); dropped only with a written reason. */
export interface ProgramLine { id: string; text: string; state: "proven" | "open" | "dropped"; proven_by?: string | null; reason?: string | null }
/** The sealed old-behaviour tests: their hashes, the commit they were sealed at, whether the old system could be run here, and whether the sealed
 *  versions are green on the final tree. */
export interface OracleState { files: { path: string; sha256: string }[]; sealed_commit: string | null; ran: boolean; green_on_final: boolean }
/** The closing part: every goal line re-proved on one integrated final tree. */
export interface ProgramClosing { id: string; outcome: string; integrated: boolean; receipt?: string | null }
export interface ProgramState {
  parts: readonly OrderRow[]; // every part of every wave, the closing part's row included, superseded parts included
  acceptance: readonly ProgramLine[];
  oracle: OracleState | null;
  closing: ProgramClosing | null;
  complete: boolean; // the planner answered complete
  uncovered?: readonly string[]; // inventoried old-system files no goal line names and none excluded with a reason
  stopped?: string | null; // why the program stopped early (no progress, the user's cap, cancelled), else null
  joint_holds?: readonly string[]; // several repositories: what holds their composite statement (util/composite_seal.ts programHolds), so the goal never reads higher than it
  nothingToCompare?: boolean; // no existing code to keep (an empty inventory): the oracle rule does not apply and the account says so
}
/** The program's label, with exact labels only (never a prefix: "VERIFIED (not merged)" is not VERIFIED). VERIFIED needs all of: at least one
 *  part, every part VERIFIED and landed, its receipt holding a check that stands (util/label_gate.ts), or superseded by a VERIFIED landed successor holding every goal line it held, at least one goal line, every
 *  line proven by a receipt and none open or dropped, no uncovered inventory file, the oracle sealed, run and green on the final tree (unless
 *  nothingToCompare: no existing code to keep), the closing part exactly VERIFIED or ALREADY_SATISFIED (a re-prove that changes nothing seals the
 *  latter) on one integrated tree, the planner's complete, and no early stop. The closing part's own row is judged only as the closing part. FAILED: nothing was proven (no VERIFIED landed part and no
 *  proven line). NOT PROVEN: the rest. `caps` lists every reason it is not VERIFIED; `account` lists every part that is not VERIFIED and landed, with its
 *  receipt path. Cost uses splitCost over every part (superseded ones ran too). */
export function programOutcome(s: ProgramState, planUsd: readonly (number | null)[] = [], env: NodeJS.ProcessEnv = process.env): { outcome: Verified | "NOT_PROVEN" | "FAILED"; rc: number; caps: string[]; account: string[]; lines: string } {
  const byId = new Map(s.parts.map((p) => [p.id, p]));
  const landed = (p: OrderRow): boolean => p.outcome === "VERIFIED" && p.landed === true, unproven = (p: OrderRow): string | null => notCounted({ verdict: "VERIFIED", proof: p.proof }), verified = (p: OrderRow): boolean => landed(p) && unproven(p) === null;
  const satisfied = (p: OrderRow, seen: Set<string> = new Set()): boolean => {
    if (verified(p)) return true;
    if (!p.superseded_by || seen.has(p.id)) return false;
    seen.add(p.id);
    const next = byId.get(p.superseded_by);
    return !!next && satisfied(next, seen) && (p.lines ?? []).every((l) => (next.lines ?? []).includes(l));
  };
  const caps: string[] = [];
  if (s.parts.length === 0) caps.push("no part ran");
  else if (s.parts.every((p) => p.closing || p.withdrawn)) caps.push("no part changed anything");
  for (const p of s.parts) if (!p.closing && !p.withdrawn && p.id !== s.closing?.id && !satisfied(p)) caps.push(`part ${p.id}: ${labelWords(oneLine(p.outcome))}${landed(p) ? ` but not counted: ${oneLine(unproven(p) ?? "")}` : p.outcome === "VERIFIED" ? " but not landed" : ""}${p.superseded_by ? `, superseded by ${p.superseded_by} without a VERIFIED successor holding its lines` : ""}`);
  if (s.acceptance.length === 0) caps.push("no goal line was recorded");
  for (const l of s.acceptance) {
    if (l.state === "dropped") caps.push(`goal line ${l.id} was dropped with your agreement${l.reason ? `: ${oneLine(l.reason)}` : ""}`);
    else if (l.state !== "proven" || !l.proven_by) caps.push(`goal line ${l.id} is open`);
  }
  if ((s.uncovered ?? []).length) caps.push(`${s.uncovered!.length} inventoried file${s.uncovered!.length === 1 ? " is" : "s are"} named by no goal line`);
  if (s.nothingToCompare === true) { /* a new build with nothing to preserve: judged on its goal lines on the final tree */ }
  else if (!s.oracle || s.oracle.files.length === 0 || !s.oracle.sealed_commit) caps.push("old behaviour was not sealed");
  else if (!s.oracle.ran) caps.push("behaviour not compared (the old system could not be run here)");
  else if (!s.oracle.green_on_final) caps.push("the sealed old-behaviour tests are not green on the final tree");
  if (!s.closing) caps.push("no closing part re-proved the goal on one integrated tree");
  else if ((s.closing.outcome !== "VERIFIED" && s.closing.outcome !== "ALREADY_SATISFIED") || !s.closing.integrated) caps.push(`closing part ${s.closing.id}: ${labelWords(oneLine(s.closing.outcome))}${s.closing.integrated ? "" : ", not on one integrated tree"}`);
  if (!s.complete) caps.push("the planner has not answered complete");
  if (s.stopped) caps.push(`stopped: ${oneLine(s.stopped)}`);
  if (caps.length === 0) caps.push(...(s.joint_holds ?? []).map(oneLine));
  const proven = s.parts.some(verified) || s.acceptance.some((l) => l.state === "proven" && !!l.proven_by);
  const outcome = label(caps.length === 0 ? "VERIFIED" : proven ? "NOT_PROVEN" : "FAILED", { children: s.parts.filter((p) => !p.closing && verified(p)).map((p) => p.proof ?? null) });
  const account = s.parts.filter((p) => !p.closing && p.id !== s.closing?.id && !verified(p)).map((p) => `${p.id} (wave ${p.wave}): ${oneLine(p.outcome)}${p.superseded_by ? `, superseded by ${p.superseded_by}` : ""}, receipt ${p.receipt ?? "none"}`);
  const urls = [...new Set(s.parts.filter((p) => p.pr).map((p) => p.pr!))];
  const reason = caps.length ? `${caps[0]}${caps.length > 1 ? ` (+${caps.length - 1} more)` : ""}` : null;
  const lines = [`${labelCol("Outcome")}${labelWords(outcome)}`, ...(reason ? [`${labelCol("Reason")}${reason}`] : []), ...prLines(urls, 8 - 2 - (reason ? 1 : 0)), `${labelCol("Cost")}${splitCostText(splitCost(s.parts, planUsd))}`];
  return { outcome, rc: exitCodeOf(outcome, env), caps, account, lines: `${lines.join("\n")}\n` };
}
