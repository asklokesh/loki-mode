// `loki answer [<run-id>] ["<text>" | --text "..."]` closes the BLOCKED loop: the run resumes under the same run id
// (util/run_outputs.ts resumeFlag), the answer joins its task text, and settled stages are not re-run. The answer comes
// from the argument, --text, or the Control Plane answer file (<answerDir>/<source>/<run>.answer.txt). The resume is injected for tests.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { conflictReasonOf, DECIDE_ANSWER, questionOf, readEvents, type QuestionCard } from "../engine10/events.ts";
import { clipWords } from "../util/term_width.ts";
import { eventsPath, latestRunId, listRunIds, runsRoot } from "../commands/run_status.ts";
import { sourceId } from "../../../packages/control-plane/src/shipper/ship.ts";
import { tenancyOn } from "../../../packages/control-plane/src/db/tenancy.ts";

export interface AnswerDeps {
  repoDir: string; env: NodeJS.ProcessEnv; answerDir: string;
  resume(runId: string, answer: string, opts?: { decide: boolean; card: QuestionCard | null }): Promise<number>;
  ask?: (prompt: string) => Promise<string | null>; // a TTY with no answer given: print the card and read one reply
  out(line: string): void; err(line: string): void;
}
const clean = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
/** Child env: caller env minus chat/control secrets, headless. */
export function answerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith("SLACK_") && k !== "LOKI_CONTROL_TOKEN") e[k] = v;
  e.LOKI_NO_BROWSER = "1";
  return e;
}
export interface BlockedRun { runId: string; task: string; question: string; card: QuestionCard | null }
/** Reads a run's task and question; returns the reason it cannot be resumed otherwise. */
const MAX_ANSWER = 4000; // matches the control-plane write cap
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
/** This checkout's source id when tenancy is on (the strict reader below), else undefined: with LOKI_TENANCY off `loki answer` reads answers
 *  exactly as 11.208.0 did (review 2 item 7, rule 1). */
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
export async function runAnswer(args: string[], d: AnswerDeps): Promise<number> {
  let runId = "", text: string | undefined, decide = false, choice: string | undefined;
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
    else if (!a.startsWith("-")) pos.push(a);
    else { d.err(USAGE); return 2; }
  }
  if (pos.length > 0 && /^e10-[A-Za-z0-9-]+$/.test(pos[0]!)) runId = pos.shift()!; // a run id, else the first word is already the answer
  if (pos.length > 1 || (pos.length === 1 && text !== undefined)) { d.err(USAGE); return 2; }
  if (pos.length === 1) text = pos[0];
  if ([decide, choice !== undefined, text !== undefined].filter(Boolean).length > 1) { d.err("loki answer: give one of --decide, --choice <n> or the answer text"); return 2; }
  const id = runId || newestBlocked(d.repoDir) || latestRunId(runsRoot(process.env, d.repoDir));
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
  const file = text === undefined && !decide ? readAnswerFile(d.answerDir, id, own) : null;
  if (text === undefined && !decide && !file && own !== undefined) {
    const others = answerElsewhere(d.answerDir, id, own);
    if (others.length > 1) d.err(`loki answer: answers for ${id} exist under other source ids (${others.join(", ")}), none of them this checkout's (${own}); with LOKI_TENANCY=1 only this checkout's own answer is used`);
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
  if (decide && b.card && !b.card.decidable) { d.err(`loki answer: Loki will not decide run ${id} by itself (${b.card.source === "harness" ? "this question is about work outside the repository" : "it already tried once and could not choose safely"}); answer it with --choice or --text`); return 2; }
  const answer = decide ? DECIDE_ANSWER : (text ?? file?.text ?? "").trim().slice(0, MAX_ANSWER);
  if (!answer) { d.err(`loki answer: no answer for ${id}; pass the text (loki answer ${id} "..."), --choice <n> or --decide, or answer it in the Control Plane`); return 2; }
  d.out(decide ? `resuming ${id}: Loki decides` : `resuming ${id} with your answer`);
  const rc = await d.resume(id, answer, { decide, card: b.card });
  if (file && rc !== 2 && rc !== 3) consumeAnswerFiles(file.files); // the resume ran: a later block never reuses this answer; a refused resume keeps it
  return rc;
}
const USAGE = 'usage: loki answer [<run-id>] ["<text>" | --text "..." | --choice <n> | --decide]';
export function runAnswerCli(args: string[]): Promise<number> {
  const safe = answerEnv(process.env); // the resumed run is headless and never sees chat or control secrets
  for (const k of Object.keys(process.env)) if (!(k in safe)) delete process.env[k];
  process.env.LOKI_NO_BROWSER = "1";
  return runAnswer(args, {
    repoDir: process.cwd(), env: process.env,
    answerDir: process.env.LOKI_CONTROL_ANSWER_DIR || join(process.env.HOME || homedir(), ".loki", "control", "answers"),
    resume: async (runId, answer, o) => (await import("../util/run_outputs.ts")).resumeFlag(runId, false, { out: (l) => process.stdout.write(l) }, answer, o),
    ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: async (q: string) => { const rl = (await import("node:readline")).createInterface({ input: process.stdin, output: process.stdout }); try { return await new Promise<string>((r) => rl.question(q, r)); } finally { rl.close(); } } } : {}),
    out: (l) => process.stdout.write(l + "\n"), err: (l) => process.stderr.write(l + "\n"),
  });
}
