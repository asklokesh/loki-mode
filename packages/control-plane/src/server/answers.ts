// Two people, one question (#1030). New file: answer.ts writes the file a run resumes from and routes/queue.ts the item a runner takes; neither knew that
// somebody else had answered already.
//
// Every answer is written down with who gave it, for the one question the run is stopped on. The first goes to the run. When a second person says something else
// before the run has taken it, the first is taken back: both see both, and the run, which is stopped on the question anyway, waits until one is chosen. The
// same words from two people are agreement. After the run has taken an answer nothing changes it.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import type { StopOrder } from "../../../../loki-ts/src/util/run_control.ts";
import { verifyRunPid } from "../../../../loki-ts/src/util/run_pid.ts";
import type { Db } from "../db/migrate.ts";
import { events, runAnswers, runs } from "../db/schema.ts";
import { blockedCard, removeAnswer, writeAnswer } from "./answer.ts";
import { runFolderOf } from "./repos.ts";
import { loadEvents } from "./runs.ts";
import { answerOnItsWay, hubAnswerItem, runnerHasAnswer, withdrawAnswerItems } from "./routes/queue.ts";

type Row = typeof runAnswers.$inferSelect;
/** open: given; chosen: a person picked it; set_aside: another one was; replaced: its author said something else; taken: the run is starting with it. */
type State = "open" | "chosen" | "set_aside" | "replaced" | "taken";
const STANDING: State[] = ["open", "chosen", "taken"];
/** How long a resume that was asked for may take until the run shows as alive. */
const STARTING_MS = 60_000;
/** How long an answered run may still read as stopped on its question before it waits for a person again: the start with the answer did not go through. */
const ANSWERED_MS = 10 * 60_000;

/** One answer as people see it. answer is null for Let Loki decide. */
export interface AnswerView { id: number; by: string; at: string; answer: string | null; decide: boolean; state: State; decided_by: string | null; yours: boolean }
export interface AnswersView { question: string | null; answers: AnswerView[]; /** two different ones stand, and the run waits for a person to choose */ conflict: boolean }

export interface Asked { source: string; run: string; /** the card's full text */ question: string }
/** The question a run is stopped on, or null. */
export function askedOf(db: Db, source: string, run: string): Asked | null {
  const row = db.select({ v: runs.verdict }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  const card = row ? blockedCard(loadEvents(db, source, run), row.v) : null;
  return card ? { source, run, question: card.details } : null;
}
/** The question is its text and the end of the attempt that asked it, so the same words asked again after a resume are a new question. */
function shaOf(db: Db, a: Asked): string {
  const end = db.select({ n: sql<number>`max(${events.seq})` }).from(events).where(and(eq(events.sourceId, a.source), eq(events.runId, a.run), eq(events.type, "run.completed"))).get()?.n ?? 0;
  return createHash("sha256").update(`${end}\n${a.question}`).digest("hex");
}
const rowsOf = (db: Db, a: Asked, question: string): Row[] => db.select().from(runAnswers).where(and(eq(runAnswers.sourceId, a.source), eq(runAnswers.runId, a.run), eq(runAnswers.questionSha256, question))).orderBy(asc(runAnswers.id)).all();
const standing = (rows: readonly Row[]): Row[] => rows.filter((r) => (STANDING as string[]).includes(r.state));
const same = (a: { answer: string; decide: number }, b: { answer: string; decide: number }): boolean => a.decide === b.decide && a.answer === b.answer;
const differ = (rows: readonly Row[]): boolean => { const s = standing(rows); return s.some((r) => !same(r, s[0]!)); };
const view = (r: Row, me: string): AnswerView => ({ id: r.id, by: r.actor, at: r.createdAt, answer: r.decide === 1 ? null : r.answer, decide: r.decide === 1, state: r.state as State, decided_by: r.decidedBy, yours: r.actor === me });

export function answersOf(db: Db, a: Asked | null, me: string): AnswersView {
  if (!a) return { question: null, answers: [], conflict: false };
  const rows = rowsOf(db, a, shaOf(db, a)).filter((r) => r.state !== "replaced");
  return { question: a.question, answers: rows.map((r) => view(r, me)), conflict: differ(rows) };
}

/** Whether the run has its answer already: a runner works on it, or the run is alive again on this machine. */
function gone(d: Deps, a: Asked): boolean {
  if (runnerHasAnswer(d.sqlite, a.source, a.run)) return true;
  const folder = runFolderOf(d.db, a.source, a.run);
  return folder !== null && verifyRunPid(join(folder, ".loki", "runs", a.run), a.run).ok;
}
export interface Deps { db: Db; sqlite: import("bun:sqlite").Database; answerDir: string }
export interface Given { by: string; answer?: string; decide: boolean }
/** What to hand to the run, or what to tell the person instead. */
export type Settled = { go: { answer?: string; decide: boolean; by: string }; /** set when the same words went to the run before and were taken back */ again?: string } | { status: 404 | 409; body: { error: string; code: string } & Partial<AnswersView> };
const words = (r: { answer: string; decide: number }): string => (r.decide === 1 ? "let Loki decide" : `"${r.answer.length > 120 ? `${r.answer.slice(0, 117)}...` : r.answer}"`);

/** Writes down one answer, or the choice of one, and says what goes to the run. */
export function settle(d: Deps, a: Asked, g: Given | { by: string; choose: number }, now = new Date()): Settled {
  const { db } = d, question = shaOf(db, a), at = now.toISOString();
  const refuse = (code: string, error: string): Settled => ({ status: 409, body: { error, code, ...answersOf(db, a, g.by) } });
  const set = (ids: number[], state: State, by: string): void => { if (ids.length) db.update(runAnswers).set({ state, decidedBy: by, decidedAt: at }).where(inArray(runAnswers.id, ids)).run(); };
  const rows = rowsOf(db, a, question), stand = standing(rows);
  if ("choose" in g) {
    const pick = rows.find((r) => r.id === g.choose && r.state !== "replaced");
    if (!pick) return { status: 404, body: { error: "no such answer to the question the run is waiting on", code: "answer_not_found" } };
    if (gone(d, a)) return refuse("answer_taken", "the run has taken an answer already; it cannot be changed now");
    if (pick.answer.includes("[REDACTED")) return refuse("answer_not_kept", "that answer held a secret-looking value, which the Hub does not keep; its author has to send it again");
    withdraw(d, a);
    set(stand.filter((r) => r.id !== pick.id).map((r) => r.id), "set_aside", g.by);
    set([pick.id], "chosen", g.by);
    return { go: { ...(pick.decide === 1 ? {} : { answer: pick.answer }), decide: pick.decide === 1, by: pick.actor }, again: `${pick.id} ${at}` };
  }
  const text = redactSecrets((g.answer ?? "").trim());
  const mine = { answer: g.decide ? "" : text, decide: g.decide ? 1 : 0 };
  const settled = stand.find((r) => r.state !== "open"), others = stand.filter((r) => r.actor !== g.by);
  const starting = stand.some((r) => r.state === "taken" && now.getTime() - Date.parse(r.decidedAt ?? "") < STARTING_MS);
  const agrees = stand.length > 0 && stand.every((r) => same(r, mine));
  if (!agrees && (gone(d, a) || (starting && others.length > 0))) return refuse("answer_taken", `the run has taken an answer already (${stand.map((r) => `${r.actor}: ${words(r)}`).join("; ") || "given elsewhere"}); yours came too late`);
  const org = db.select({ o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, a.source), eq(runs.runId, a.run))).get()?.o ?? null;
  const chosen = settled?.state === "chosen" && !same(settled, mine) ? settled : undefined;
  db.transaction((t) => {
    t.update(runAnswers).set({ state: "replaced", decidedBy: g.by, decidedAt: at }).where(and(eq(runAnswers.sourceId, a.source), eq(runAnswers.runId, a.run), eq(runAnswers.questionSha256, question), eq(runAnswers.actor, g.by), ne(runAnswers.state, "chosen"))).run();
    t.insert(runAnswers).values({ orgId: org, sourceId: a.source, runId: a.run, questionSha256: question, ...mine, actor: g.by, createdAt: at, state: chosen ? "set_aside" : "open", decidedBy: null, decidedAt: null }).run();
  });
  if (chosen) return refuse("answer_chosen", `${chosen.decidedBy ?? "somebody"} chose what ${chosen.actor} answered: ${words(chosen)}. Yours is written down; choose it if the run should have it instead`);
  const after = rowsOf(db, a, question);
  if (differ(after)) {
    withdraw(d, a);
    const said = standing(after);
    return refuse("answers_conflict", `${said.map((r) => `${r.actor} answered ${words(r)}`).join(" and ")}. The run waits until one of them is chosen`);
  }
  // the words went to the run before and were taken back: they go again as a new answer, or the queue would say that it had them
  const back = rows.some((r) => !same(r, mine));
  if (back) withdraw(d, a);
  return { go: { ...(g.decide ? {} : { answer: g.answer }), decide: g.decide, by: g.by }, ...(back ? { again: at } : {}) };
}
type WentOn = { ok: true } | { ok: false; error: string; code: string } | null;
/** One answer from the settling of it to what was done with it, the same for the Hub's page and for team chat. `goOn` comes from the caller, because
 *  routes/control.ts imports this file. */
export async function giveAnswer(d: Deps, at: Asked, g: Given | { by: string; choose: number }, by: StopOrder, o: { /** the repository the run recorded */ origin: string | null; /** the work queue is on */ queue: boolean; goOn: ((source: string, run: string) => Promise<WentOn>) | null }): Promise<{ status: 200 | 400 | 404 | 409 | 413; body: Record<string, unknown> }> {
  const { source, run } = at;
  // #1030: two people may answer one question; different answers wait until one is chosen
  const got = settle(d, at, g);
  if ("status" in got) return { status: got.status, body: got.body };
  const r = writeAnswer(d.answerDir, source, run, got.go.answer, got.go.decide);
  if (r.status !== 200) return { status: r.status, body: r.body };
  // HUB-QUEUE: a run whose folder is not here gets its answer as a queue item of kind answer: its repository's worker runs loki answer <run>
  const q = hubAnswerItem(d.sqlite, o.queue, { source, run, originRepo: o.origin, ...got.go, by: { ...by, by: got.go.by }, again: got.again });
  // the caller says whether the run goes on at once: it does where no resume button stands beside the answer (team chat, a phone)
  const on = q === null && o.goOn ? await o.goOn(source, run) : null;
  const sent = q === null ? (on ? { resumed: on.ok, ...(on.ok ? {} : { resume_error: on.error }) } : {}) : "item_id" in q ? { queued: q } : { queued: null, queue_error: q.error, queue_code: q.code };
  return { status: 200, body: { ...r.body, ...sent } };
}
function withdraw(d: Deps, a: Asked): void {
  withdrawAnswerItems(d.sqlite, a.source, a.run);
  removeAnswer(d.answerDir, a.source, a.run);
}
/** True when there is an answer for the run that nobody is written down for: an older Hub wrote it, or a hand did. Only the owner replaces one. */
export function unnamedAnswer(d: Deps, a: Asked): boolean {
  if (standing(rowsOf(d.db, a, shaOf(d.db, a))).length > 0) return false;
  return [".answer.txt", ".decide"].some((x) => existsSync(join(d.answerDir, a.source, `${a.run}${x}`)));
}
/** The run is being started with the answer it has (routes/control.ts resume): from here on another person's comes too late. */
export function markTaken(db: Db, a: Asked, now = new Date()): void {
  const ids = standing(rowsOf(db, a, shaOf(db, a))).map((r) => r.id);
  if (ids.length) db.update(runAnswers).set({ state: "taken", decidedAt: now.toISOString() }).where(inArray(runAnswers.id, ids)).run();
}
/** True when an answer stands (open, chosen or taken) for the question the run is stopped on now and no two answers differ. An answer nothing went on with (no
 *  runner has it or waits to take it, and the run is still stopped after ten minutes) stands no longer: the question goes back to the people. */
export function answerStands(db: Db, source: string, run: string, now = Date.now()): boolean {
  const a = askedOf(db, source, run);
  if (!a) return false;
  const rows = standing(rowsOf(db, a, shaOf(db, a)));
  if (rows.length === 0 || differ(rows)) return false;
  return rows.some((r) => now - Date.parse(r.decidedAt ?? r.createdAt) < ANSWERED_MS) || answerOnItsWay(db.$client, source, run);
}
