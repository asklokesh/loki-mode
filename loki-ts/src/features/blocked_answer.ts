// `loki answer [<run-id>] ["<text>" | --text "..."]` closes the BLOCKED loop: the run resumes under the same run id, as a start goes on with a stopped one
// (engine10/supervisor.ts goOnHere), the answer joins its task text, and settled stages are not re-run. The answer comes
// from the argument, --text, or the Control Plane answer file (<answerDir>/<source>/<run>.answer.txt). The resume is injected for tests.
// A NOT PROVEN run held by a review question (review_state.questions[], display kind "review question") is answered without a resume:
// `--accept` writes the Hub's own "It is fair" record (a run_decisions row in control.db, the table routes/decisions.ts writes) for each such item;
// `--text` posts the text on the issue (engine10-push.sh issue-comment) and keeps it in the run folder, so the next `loki start` of the issue
// continues the draft with that text as its open item (commands/issues_run.ts draftHolds).
// With a program open in this folder (a long goal worked round after round, plan/record.ts), an answer or direction also goes into
// the program record's answers, where the driver's takeSteer writes, so the next round's planner reads it. A program part's question is answered
// there only (the driver plans its follow-up; a hand resume would bypass the record). Not through .loki/HUMAN_INPUT.md: a local part runs in this
// checkout and its own session would use that text up before the planner saw it.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { conflictReasonOf, DECIDE_ANSWER, questionOf, readEvents, type QuestionCard } from "../engine10/events.ts";
import { clipWords } from "../util/term_width.ts";
import { currentLabel } from "../engine10/types.ts";
import { asksPerson, causeOfKind, DISPLAY_READY, displayFactsOf, displayLabel, holdItemId, labelOf, type LeftItem } from "../engine10/hold_labels.ts";
import { eventsPath, latestRunId, listRunIds, runsRoot } from "../commands/run_status.ts";
import { sourceId } from "../../../packages/control-plane/src/shipper/ship.ts";
import { RUN_TOKEN_PREFIX, tenancyOn } from "../../../packages/control-plane/src/db/tenancy.ts";

export interface AnswerDeps {
  repoDir: string; env: NodeJS.ProcessEnv; answerDir: string;
  resume(runId: string, answer: string, opts?: { decide: boolean; card: QuestionCard | null }): Promise<number>;
  ask?: (prompt: string) => Promise<string | null>; // a TTY with no answer given: print the card and read one reply
  dbPath?: string; recordFair?: typeof recordFair; issueComment?: (args: readonly string[]) => { status: number | null; stdout: string; stderr: string }; // review answers: test seams (default: the Hub database, the push child)
  out(line: string): void; err(line: string): void;
}
const clean = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
/** Child env: caller env minus chat/control secrets, headless. */
export function answerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith("SLACK_") && (k !== "LOKI_CONTROL_TOKEN" || (v ?? "").startsWith(RUN_TOKEN_PREFIX))) e[k] = v; // a run token only ships this run's events: without it an answered run on a runner would leave the Hub's record (#956)
  e.LOKI_NO_BROWSER = "1";
  return e;
}
export interface BlockedRun { runId: string; task: string; question: string; card: QuestionCard | null }
/** Reads a run's task and question; returns the reason it cannot be resumed otherwise. */
export const MAX_ANSWER = 4000; // matches the control-plane write cap
const validId = (id: string): boolean => /^[A-Za-z0-9._-]+$/.test(id) && !id.includes("..");

export function readBlocked(repoDir: string, runId: string): BlockedRun | string {
  if (!validId(runId)) return "invalid run id (letters, digits, . _ - only)";
  const p = eventsPath(runsRoot(process.env, repoDir), runId);
  if (!existsSync(p)) return `run ${runId} not found`;
  const evs = readEvents(p);
  const verdict = evs.findLast((e) => e.type === "run.completed")?.data.verdict;
  if (verdict !== "SPEC_CONFLICT") return `run ${runId} is not BLOCKED (verdict ${typeof verdict === "string" ? verdict : "none yet"})`;
  const task = evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data.task;
  const why = conflictReasonOf(evs);
  if (typeof task !== "string" || !task) return `run ${runId} has no recorded task`;
  return { runId, task, question: clipWords(clean(typeof why === "string" && why ? why : "the run is blocked on a spec conflict"), 500), card: questionOf(evs) };
}
export function newestBlocked(repoDir: string): string | null {
  const ids = listRunIds(runsRoot(process.env, repoDir));
  for (let i = ids.length - 1; i >= 0; i--) if (typeof readBlocked(repoDir, ids[i]!) !== "string") return ids[i]!;
  return null;
}
/** This checkout's source id (the strict reader below); undefined with LOKI_TENANCY=0, when `loki answer` takes the first answer it finds. */
export const answerOwnSource = (env: NodeJS.ProcessEnv, repoDir: string): string | undefined => (tenancyOn(env) ? sourceId(repoDir) : undefined);
/** Source directories other than ownSource that hold an answer for the run (for the message when the strict reader found none of its own). */
export function answerElsewhere(answerDir: string, runId: string, ownSource: string): string[] {
  if (!validId(runId) || !existsSync(answerDir)) return [];
  return readdirSync(answerDir).filter((src) => src !== ownSource && existsSync(join(answerDir, src, `${runId}.answer.txt`)));
}
/** The <answerDir>/<source>/<run>.answer.txt to use, or null. ownSource undefined (tenancy off): the first source directory holding one, as
 *  11.208.0 read it. ownSource given (tenancy on): one directory holding an answer is used as before; with several (a source id another client
 *  chose can hold one too) only ownSource counts, and none of them being it gives null.
 *  decide is true only when a <run>.decide marker beside it holds the sha256 of that answer file (written by the Control Plane for Let Loki
 *  decide); a marker for another answer, or none, is a typed answer. */
export function readAnswerFile(answerDir: string, runId: string, ownSource?: string): { text: string; decide: boolean; files: string[] } | null {
  if (!validId(runId) || !existsSync(answerDir)) return null;
  const holders = readdirSync(answerDir).filter((src) => existsSync(join(answerDir, src, `${runId}.answer.txt`)));
  const pick = ownSource === undefined || holders.length <= 1 ? holders : holders.filter((src) => src === ownSource);
  for (const src of pick) {
    const p = join(answerDir, src, `${runId}.answer.txt`), m = join(answerDir, src, `${runId}.decide`);
    const raw = readFileSync(p, "utf8"), text = raw.slice(0, MAX_ANSWER).trim();
    if (!text) return null;
    let mark = ""; try { mark = readFileSync(m, "utf8").trim(); } catch { /* no marker: a typed answer */ }
    return { text, decide: mark !== "" && mark === createHash("sha256").update(raw).digest("hex"), files: [p, ...(existsSync(m) ? [m] : [])] };
  }
  return null;
}
/** True when an answer given on the Hub waits for `loki answer <run>` to go on with it: the same files that command reads. */
export function answerWaits(env: NodeJS.ProcessEnv, repoDir: string, runId: string): boolean {
  const dir = env.LOKI_CONTROL_ANSWER_DIR || join(env.HOME || homedir(), ".loki", "control", "answers"), own = answerOwnSource(env, repoDir);
  try { return (readAnswerFile(dir, runId, own ?? sourceId(repoDir)) ?? (own === undefined ? readAnswerFile(dir, runId) : null)) !== null; } catch { return false; }
}
/** After a resume ran, the answer files are set aside as *.used so a later block never resumes on this answer. */
export function consumeAnswerFiles(files: readonly string[]): void {
  for (const f of files) { try { renameSync(f, `${f}.used`); } catch { /* already gone */ } }
}
/** The card as console lines: the summary, the numbered choices, and the commands that answer it. */
export function cardLines(runId: string, card: QuestionCard | null, question: string): string[] {
  const c = card ?? { summary: question, choices: [], details: question, source: "fallback", decidable: true };
  return [`Loki needs a decision: ${c.summary}`, ...c.choices.map((x, i) => `  ${i + 1}  ${x}`), ...(c.decidable ? ["  d  Let Loki decide (it picks the safest option and says what it chose)"] : []),
    ...(c.choices.length ? [`Answer: loki answer ${runId} --choice <n>`] : []), ...(c.decidable ? [`        loki answer ${runId} --decide`] : []), `        loki answer ${runId} --text "<your decision>"`];
}
/** The items of a finished NOT PROVEN run that only a person can settle (a review question, a choice the issue leaves open), read from its local events as the Hub reads them (no receipt, outcome NOT PROVEN),
 *  with the receipt sha the Hub keys decisions on. A string says why the run takes no review answer. */
export interface ReviewRun { runId: string; runDir: string; receipt: string; items: { id: string; kind: string; file: string | null; raw: string; what: string }[]; /** the display label the Hub shows for the run (control-plane runs.ts displayFor reads it the same way) */ label: string; reason: string | null }
export function readReviewQuestions(repoDir: string, runId: string): ReviewRun | string {
  if (!validId(runId)) return "invalid run id (letters, digits, . _ - only)";
  const p = eventsPath(runsRoot(process.env, repoDir), runId);
  if (!existsSync(p)) return `run ${runId} not found`;
  const evs = readEvents(p), said = evs.findLast((e) => e.type === "run.completed")?.data.verdict, verdict = typeof said === "string" ? currentLabel(said) : said;
  if (verdict !== "NOT_PROVEN") return `run ${runId} is not a NOT PROVEN run waiting on a review question (verdict ${typeof verdict === "string" ? verdict : "none yet"})`;
  const sealed = evs.findLast((e) => e.type === "receipt.sealed")?.data as Record<string, unknown> | undefined, receipt = typeof sealed?.["receipt_sha256"] === "string" && /^[0-9a-f]{64}$/.test(sealed["receipt_sha256"] as string) ? sealed["receipt_sha256"] as string : "";
  if (!receipt) return `run ${runId} has no sealed receipt`;
  let items: ReviewRun["items"] = [], label = "NOT_PROVEN", reason: string | null = null;
  try { const dl = displayLabel(displayFactsOf(evs, null, "NOT_PROVEN")); label = dl.label; reason = dl.reason; items = dl.items.filter((i) => (i.cause ?? causeOfKind(i.kind)) === "person").map((i) => ({ id: holdItemId(i.raw), kind: i.kind, file: i.file, raw: i.raw, what: i.what })); } catch { items = []; }
  if (!items.length) return `run ${runId} holds no review question`;
  return { runId, runDir: p.slice(0, -"/events.jsonl".length), receipt, items, label, reason };
}
/** The Hub's "It is fair" record for each review question, written straight into the Hub database (control.db, table run_decisions) with the
 *  route's own idempotency (the same person, decision and note on the same receipt is not written twice). Only an existing database that already
 *  holds the run is written; no database is created or migrated. Returns how many rows were written, or why nothing was. */
export async function recordFair(dbPath: string, repoDir: string, r: ReviewRun, now: Date = new Date()): Promise<{ written: number; existing: number } | string> {
  if (!existsSync(dbPath)) return `the Hub database ${dbPath} does not exist yet`;
  const { Database } = await import("bun:sqlite");
  let db: InstanceType<typeof Database> | undefined;
  try {
    // a store a newer Loki changed is not written to
    (await import("../../../packages/control-plane/src/db/migrate.ts")).openCurrentReadOnly(dbPath).close();
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!db.query("select name from sqlite_master where type = 'table' and name = 'run_decisions'").get()) return "the Hub database has no decisions table (start the Hub once with loki control serve)";
    const rows = db.query("select source_id, ended_at from runs where run_id = ?").all(r.runId) as { source_id: string; ended_at: string | null }[];
    const own = sourceId(repoDir), row = rows.find((x) => x.source_id === own) ?? (rows.length === 1 ? rows[0] : undefined);
    if (!row) return rows.length ? `the Hub holds run ${r.runId} under more than one source, none of them this checkout's` : `the Hub has not received run ${r.runId} yet`;
    if (!row.ended_at) return `the Hub does not show run ${r.runId} as finished yet`;
    const who = "local", at = now.toISOString(); let written = 0, existing = 0; // the Hub owner's actor label (control-plane actor.ts actorLabel("local"))
    for (const it of r.items) {
      const last = db.query("select decision, actor, note from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? and item_id = ? order by id desc limit 1").get(row.source_id, r.runId, r.receipt, it.id) as { decision: string; actor: string; note: string | null } | null;
      if (last && last.decision === "fair" && last.actor === who && last.note === null) { existing++; continue; }
      db.query("insert into run_decisions (source_id, run_id, receipt_sha256, item_id, item_kind, item_file, item_raw, decision, note, actor, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.source_id, r.runId, r.receipt, it.id, it.kind.slice(0, 200), it.file, it.raw.slice(0, 4000), "fair", null, who, at);
      written++;
    }
    return { written, existing };
  } catch (e) { return `the Hub database could not be written (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`; } finally { db?.close(); }
}
/** The person's own words on a review question, kept in the run folder; the next `loki start` of the issue continues the draft with them as its open item. */
export const REVIEW_ANSWER_FILE = "review-answer.json";
const ACCEPT_FILE = "review-accept.json";
/** The open items with what the person answered since: one they accepted (`loki answer <run> --accept`, or "It is fair" on the Hub) is settled, and their own
 *  words (`--text`) are the work of the next run in place of what was asked. `folder`: where a run's own files are. An answer that cannot be read settles nothing. */
export async function withAnswers<T extends LeftItem & { run_id: string }>(items: readonly T[], folder: (runId: string) => string | null, dbPath?: string): Promise<T[]> {
  const asked = items.filter(asksPerson); if (!asked.length) return [...items];
  const run = asked[0]!.run_id, dir = folder(run), read = (f: string): Record<string, unknown> => { try { return (JSON.parse(readFileSync(join(dir ?? "", f), "utf8")) ?? {}) as Record<string, unknown>; } catch { return {}; } };
  const said = dir ? read(REVIEW_ANSWER_FILE)["text"] : null, ids = dir ? read(ACCEPT_FILE)["items"] : null, fair = new Set<unknown>(Array.isArray(ids) ? ids : []), db = dbPath ?? (await import("../commands/control.ts")).controlDb(process.env);
  if (existsSync(db)) {
    const { openCurrentReadOnly } = await import("../../../packages/control-plane/src/db/migrate.ts");
    let d: ReturnType<typeof openCurrentReadOnly> | null = null;
    // a store that cannot be opened, a newer Loki's among them, may hold an answer taken back since: nothing counts as accepted
    try { d = openCurrentReadOnly(db); } catch { fair.clear(); }
    if (d) try { for (const r of d.query("select item_id, decision from run_decisions where run_id = ? order by id").all(run) as { item_id: string; decision: string }[]) if (r.decision === "fair") fair.add(r.item_id); else fair.delete(r.item_id); } catch { /* no decisions to read */ } finally { d.close(); }
  }
  const text = typeof said === "string" ? said.trim() : "", open = items.filter((i) => !asksPerson(i) || (!text && !fair.has(i.id))), raw = `the person answered the review question: ${text}`;
  return text ? [{ ...asked[0]!, id: holdItemId(raw), kind: "answer", cause: "change" as const, what: `you answered: ${text}`, raw }, ...open] : open;
}
/** What a finished run's review questions already got from a person (`loki answer`, or "It is fair" on the Hub); null while one is still open, or when none was asked. */
export async function reviewAnswered(runId: string, runDir: string, left: readonly LeftItem[]): Promise<{ said: string | null } | null> {
  if (!left.some(asksPerson)) return null;
  const after = await withAnswers(left.map((i) => ({ ...i, run_id: runId })), () => runDir);
  return after.some(asksPerson) ? null : { said: after.find((i) => i.kind === "answer")?.what ?? null };
}
/** `loki answer <run> --accept | --text "..."` for a run held by a review question. Never resumes the run. */
async function answerReview(r: ReviewRun, o: { accept: boolean; text?: string }, d: AnswerDeps): Promise<number> {
  if (o.accept) { // the answer is kept with the run whatever the Hub says, so the next start reads it (withAnswers)
    // the Hub's rule (control-plane routes/decisions.ts: only a run labelled TESTED takes decisions), read from the same display label
    if (r.label !== DISPLAY_READY) { d.err(`loki answer: run ${r.runId} reads ${labelOf(r.label).words}${r.reason ? ` (${r.reason})` : ""}, not ${DISPLAY_READY}, so --accept cannot decide it; finish or answer what else holds it first.`); return 2; }
    writeFileSync(join(r.runDir, ACCEPT_FILE), `${JSON.stringify({ decision: "fair", items: r.items.map((i) => i.id), receipt_sha256: r.receipt, at: new Date().toISOString() })}\n`);
    const res = await (d.recordFair ?? recordFair)(d.dbPath ?? (await import("../commands/control.ts")).controlDb(d.env), d.repoDir, r);
    if (typeof res === "string") {
      d.err(`loki answer: your decision is saved in ${join(r.runDir, ACCEPT_FILE)}, but it is not in the Hub: ${res}. Rerun loki answer ${r.runId} --accept once the Hub shows the run, or decide it there.`);
      return 1;
    }
    d.out(`Recorded in the Hub that the change in ${r.runId} is fair as it is, for ${r.items.length} review question${r.items.length === 1 ? "" : "s"}${res.existing ? ` (${res.existing} already recorded)` : ""}.`);
    return 0;
  }
  const text = (o.text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(0, MAX_ANSWER);
  if (!text) { d.err(`loki answer: no text; pass loki answer ${r.runId} --text "<what you want>"`); return 2; }
  writeFileSync(join(r.runDir, REVIEW_ANSWER_FILE), `${JSON.stringify({ text, at: new Date().toISOString() })}\n`);
  const ir = await import("../commands/issues_run.ts"), issue = ir.runIssue(r.runDir);
  let posted = "";
  if (issue) {
    const origin = (await import("../util/engine_origin.ts")).readOriginUrl(d.repoDir), body = join(r.runDir, "review-answer.md");
    writeFileSync(body, `${text}\n\n(The answer to the review question on Loki run ${r.runId}.)\n`);
    const sendIssue = d.issueComment ?? ((args: readonly string[]) => ir.claimSh(d.repoDir, origin ?? "", { env: d.env })(args));
    let res = null as { status: number | null; stdout: string; stderr: string } | null;
    const ctx = origin ? (await import("../engine10/acts.ts")).actCtxOf(d.repoDir, d.env) : null;
    if (origin && !ctx) res = sendIssue(["issue-comment", `${issue.repo}#${issue.number}`, body]);
    else if (origin && ctx) { // with a run: intent before, result after; the script cannot be asked what the issue holds, so a failed send is unknown
      await (await import("../engine10/acts.ts")).commentAct(ctx, { act: "issue.comment", step: "blocked-answer", target: `${issue.repo}#${issue.number}`, body: text,
        send: () => { res = sendIssue(["issue-comment", `${issue.repo}#${issue.number}`, body]); const x = res as { status: number | null } | null; if (!x || x.status !== 0) throw new Error(`the comment script exited ${x?.status ?? "unknown"}`); },
        bodies: () => { throw new Error("the issue comments are read by the script only"); } });
    }
    posted = res && res.status === 0 && !/^skipped:/m.test(res.stdout) ? `Your answer is on issue ${issue.repo}#${issue.number}. ` : `Your answer was not posted on the issue (${res ? (res.stdout.match(/^skipped: (.*)$/m)?.[1] ?? `exit ${res.status}`) : "no origin"}); it is kept with the run. `;
  }
  d.out(`${posted}Run loki start ${issue ? `${issue.repo}#${issue.number}` : "<the same issue>"} again: it continues the draft with your answer as the open item.`);
  return 0;
}
/** Appends an answer or direction to the open program's record.answers (read fresh from disk, written, then read back to confirm). A live driver's
 *  own later writes keep it (plan/record.ts writeProgram keeps answer rows on disk). The record path and the round that reads it, or why not. */
export async function recordProgramAnswer(repoDir: string, text: string, source: string): Promise<{ path: string; wave: number } | string> {
  const rg = await import("../plan/record.ts");
  for (let i = 0; i < 3; i++) {
    const p = rg.openProgramFor(repoDir); if (!p) return "no program is open in this folder";
    if (p.rec.hub_request && p.rec.asks?.some(q => q.kind === "plan" && !q.answered) &&
        (await import("../plan/ledger.ts")).lineChanges(text).some(c => c.kind === "go"))
      return "Approve this plan and its success agreement in the local Hub.";
    const at = new Date().toISOString(), wave = p.rec.waves.length + 1;
    p.rec.answers.push({ wave, at, source, text });
    try { rg.writeProgram(p.path, p.rec); } catch (e) { return (e as Error).message; }
    if (rg.readProgram(repoDir, p.rec.goal)?.rec.answers.some((a) => a.at === at && a.text === text)) return { path: p.path, wave };
  }
  return "the answer did not stay in the program record (another writer replaced it three times)";
}
/** A program part's run (its events read from the part's own folder when it ran in one, else this checkout): the part id and its question card. */
async function programPartRun(repoDir: string, runId: string): Promise<{ part: string; card: QuestionCard | null; blocked: boolean } | null> {
  if (!existsSync(join(repoDir, ".loki", "milestones"))) return null; // no program record folder: nothing is loaded
  const rg = await import("../plan/record.ts"), p = rg.openProgramFor(repoDir); if (!p || !rg.programRunIds(p.rec).has(runId)) return null;
  const x = p.rec.waves.flatMap((w) => Object.values(w.parts)).findLast((y) => y.run_id === runId)!;
  const evs = readEvents(eventsPath(x.worktree ? join(x.worktree, ".loki", "runs") : runsRoot(process.env, repoDir), runId));
  return { part: x.id, card: questionOf(evs), blocked: evs.findLast((e) => e.type === "run.completed")?.data.verdict === "SPEC_CONFLICT" || x.result?.verdict === "SPEC_CONFLICT" };
}
const plainText = (t: string): string => t.replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(0, MAX_ANSWER);
export async function runAnswer(args: string[], d: AnswerDeps): Promise<number> {
  if (args[0] === "--outcome") {
    if (args.length !== 2 || !args[1] || args[1].startsWith("-") || d.env.LOKI_E10_STAGE) { d.err(USAGE); return 2; }
    try {
      const { attachProgramOutcome } = await import("../plan/record.ts");
      const id = await attachProgramOutcome(d.repoDir, resolve(d.repoDir, args[1]));
      d.out(`Goal outcome ${id} recorded. Observation is pending.`);
      return 0;
    } catch (err) {
      const reason = err instanceof SyntaxError ? "Invalid outcome JSON." : err instanceof Error && !("code" in err) ? err.message : "The outcome could not be read or recorded.";
      d.err(`loki answer: ${reason}`);
      return 2;
    }
  }
  let runId = "", text: string | undefined, decide = false, choice: string | undefined, accept = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--text") {
      if (i + 1 >= args.length) { d.err("loki answer: --text needs a value"); return 2; }
      text = args[++i];
    }
    else if (a.startsWith("--text=")) text = a.slice(7);
    else if (a === "--decide") decide = true;
    else if (a === "--choice") { if (i + 1 >= args.length) { d.err("loki answer: --choice needs a number"); return 2; } choice = args[++i]; }
    else if (a.startsWith("--choice=")) choice = a.slice(9);
    else if (a === "--accept") accept = true;
    else if (!a.startsWith("-")) pos.push(a);
    else { d.err(USAGE); return 2; }
  }
  if (pos.length > 0 && /^e10-[A-Za-z0-9-]+$/.test(pos[0]!)) runId = pos.shift()!; // a run id, else the first word is already the answer
  if (pos.length > 1 || (pos.length === 1 && text !== undefined)) { d.err(USAGE); return 2; }
  if (pos.length === 1) text = pos[0];
  if ([decide, choice !== undefined, text !== undefined, accept].filter(Boolean).length > 1) { d.err("loki answer: give one of --decide, --choice <n>, --accept or the answer text"); return 2; }
  if (accept && !runId) { d.err("loki answer: --accept needs the run id: loki answer <run-id> --accept"); return 2; }
  if (accept && typeof readBlocked(d.repoDir, runId) !== "string") { d.err(`loki answer: run ${runId} is BLOCKED and waits on an answer; --accept is for a NOT PROVEN run's review question. Answer it with --choice, --text or --decide`); return 2; }
  // A program is open: a part's question is answered in the program record only; an answer or direction with no run id goes into the record and
  // then, as before, to a blocked single run if there is one.
  const part = runId && !accept ? await programPartRun(d.repoDir, runId) : null;
  if (part) {
    const ch = part.card?.choices ?? [], n = Number(choice);
    if (choice !== undefined && !(Number.isInteger(n) && n >= 1 && n <= ch.length)) { d.err(ch.length ? `loki answer: --choice must be 1 to ${ch.length}` : `loki answer: part ${part.part} offered no choices; use --decide or --text`); return 2; }
    const said = plainText(decide ? DECIDE_ANSWER : choice !== undefined ? ch[n - 1]! : (text ?? ""));
    if (!said) { d.err(`loki answer: no answer; pass loki answer ${runId} --text "<your answer>"`); return 2; }
    const r = await recordProgramAnswer(d.repoDir, said, `loki answer ${runId} (part ${part.part})`);
    if (typeof r === "string") { d.err(`loki answer: ${r}`); return 1; }
    d.out(`Your answer to part ${part.part}${part.blocked ? "'s question" : ""} is in the program record (${r.path}); round ${r.wave}'s planner reads it and plans what follows. Other parts go on.`);
    return 0;
  }
  if (runId && (accept || text !== undefined) && typeof readBlocked(d.repoDir, runId) === "string") { // not BLOCKED: a NOT PROVEN run's review question, else the usual refusal below
    const rv = readReviewQuestions(d.repoDir, runId);
    if (typeof rv !== "string") return answerReview(rv, { accept, ...(text !== undefined ? { text } : {}) }, d);
    if (accept) { d.err(`loki answer: ${rv}`); return 2; }
  }
  if (!runId && !accept && text !== undefined && plainText(text) && existsSync(join(d.repoDir, ".loki", "milestones"))) {
    const rg = await import("../plan/record.ts"), prog = rg.openProgramFor(d.repoDir);
    if (prog) {
      const r = await recordProgramAnswer(d.repoDir, plainText(text), "loki answer");
      if (typeof r === "string") { d.err(`loki answer: ${r}`); return 1; }
      d.out(`Your direction is in the program record (${r.path}); round ${r.wave}'s planner reads it.`);
      const ids = rg.programRunIds(prog.rec), single = listRunIds(runsRoot(process.env, d.repoDir)).reverse().find((x) => !ids.has(x) && typeof readBlocked(d.repoDir, x) !== "string");
      if (!single) return 0;
      runId = single; // today's behaviour for a blocked single run, with the same text
    }
  }
  const id = runId || newestBlocked(d.repoDir) || latestRunId(runsRoot(process.env, d.repoDir));
  if (!runId && id && await programPartRun(d.repoDir, id)) { d.err(`loki answer: the newest question is from a part of the open program; answer it in the program record with loki answer ${id} --text "<your answer>" (or --choice <n>, --decide), and the next round plans what follows`); return 2; } // never a hand resume of a part
  if (!id) { d.err("loki answer: no runs found; nothing is BLOCKED"); return 2; }
  const b = readBlocked(d.repoDir, id);
  if (typeof b === "string") { d.err(`loki answer: ${b}`); return 2; }
  const choices = b.card?.choices ?? [];
  if (choice !== undefined) {
    const n = Number(choice);
    if (!Number.isInteger(n) || n < 1 || n > choices.length) { d.err(choices.length ? `loki answer: --choice must be 1 to ${choices.length}:\n${choices.map((x, i) => `  ${i + 1}  ${x}`).join("\n")}` : `loki answer: run ${id} offered no choices; use --decide or --text`); return 2; }
    text = choices[n - 1];
  }
  const own = answerOwnSource(d.env, d.repoDir);
  const file = text === undefined && !decide ? readAnswerFile(d.answerDir, id, own ?? sourceId(d.repoDir)) ?? (own === undefined ? readAnswerFile(d.answerDir, id) : null) : null;
  if (text === undefined && !decide && !file && own !== undefined) {
    const others = answerElsewhere(d.answerDir, id, own);
    if (others.length > 1) d.err(`loki answer: answers for ${id} exist under other source ids (${others.join(", ")}), none of them this checkout's (${own}); only this checkout's own answer is used`);
  }
  if (text === undefined && !decide && !file && d.ask) { // a TTY: show the card and take one reply
    for (const l of cardLines(id, b.card, b.question)) d.out(l);
    const reply = ((await d.ask("Your answer (a number, d, ? for details, or your own words): ")) ?? "").trim();
    if (reply === "?") { d.out(b.card?.details ?? b.question); return 2; }
    if (/^d$/i.test(reply)) decide = true;
    else if (/^\d+$/.test(reply) && Number(reply) >= 1 && Number(reply) <= choices.length) text = choices[Number(reply) - 1];
    else if (reply) text = reply;
  }
  decide ||= file?.decide === true;
  if (decide && b.card && !b.card.decidable) { d.err(`loki answer: Loki will not decide run ${id} by itself (${b.card.source === "harness" ? "only a person can settle this question" : "it already tried once and could not choose safely"}); answer it with --choice or --text`); return 2; }
  const answer = decide ? DECIDE_ANSWER : (text ?? file?.text ?? "").trim().slice(0, MAX_ANSWER);
  if (!answer) { d.err(`loki answer: no answer for ${id}; pass the text (loki answer ${id} "..."), --choice <n> or --decide, or answer it in the Control Plane`); return 2; }
  d.out(decide ? `resuming ${id}: Loki decides` : `resuming ${id} with your answer`);
  // an answer waiting from the Hub belongs to this block, also when the person answered it here; read before the resume, which may block again
  const waiting = file ?? readAnswerFile(d.answerDir, id, own ?? sourceId(d.repoDir)) ?? (own === undefined ? readAnswerFile(d.answerDir, id) : null);
  const rc = await d.resume(id, answer, { decide, card: b.card });
  if (waiting && rc !== 2 && rc !== 3) consumeAnswerFiles(waiting.files); // the resume ran: a later block never reuses this answer; a refused resume keeps it
  return rc;
}
const USAGE = 'usage: loki answer [<run-id>] ["<text>" | --text "..." | --choice <n> | --decide]\n       loki answer <run-id> --accept | --text "<what you want>"   (a NOT PROVEN run held by a review question)\n       loki answer --outcome FILE   (record an expectation before approving or dispatching the open program)\n       Outcome JSON: goal_sha256 from status, request_ref, owner, metric, baseline, direction (increase or decrease), target, window_seconds. Use opaque IDs for request_ref, owner and metric.\n       Optional observer: public_key (64 lowercase hex), target, environment, min_samples and max_age_s.';
export function runAnswerCli(args: string[]): Promise<number> {
  const safe = answerEnv(process.env); // the resumed run is headless and never sees chat or control secrets
  for (const k of Object.keys(process.env)) if (!(k in safe)) delete process.env[k];
  process.env.LOKI_NO_BROWSER = "1";
  return runAnswer(args, {
    repoDir: process.cwd(), env: process.env,
    answerDir: process.env.LOKI_CONTROL_ANSWER_DIR || join(process.env.HOME || homedir(), ".loki", "control", "answers"),
    resume: async (runId, answer, o) => (await import("../engine10/supervisor.ts")).goOnHere(runId, { noPr: false, json: false, verbose: false, quiet: false, answer: { text: answer, ...o } }),
    ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: async (q: string) => { const rl = (await import("node:readline")).createInterface({ input: process.stdin, output: process.stdout }); try { return await new Promise<string>((r) => rl.question(q, r)); } finally { rl.close(); } } } : {}),
    out: (l) => process.stdout.write(l + "\n"), err: (l) => process.stderr.write(l + "\n"),
  });
}
