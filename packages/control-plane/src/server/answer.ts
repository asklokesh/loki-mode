// BLOCKED answer: a human reply to a run's one question, written to a file the operator resumes from.
// File: <answerDir>/<source>/<run>.answer.txt (default ~/.loki/control/answers, override LOKI_CONTROL_ANSWER_DIR).
// #746 Let Loki decide: {decide:true} writes DECIDE_ANSWER plus a sibling <run>.decide (0600) holding that answer's sha256; `loki answer` treats the
// run as a decide only when the marker matches the answer beside it, and a typed answer removes any marker first, so a typed answer never runs as a decide.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DECIDE_ANSWER, questionOf, type QuestionCard } from "../../../../loki-ts/src/engine10/events.ts";
import type { EventEnvelope } from "../../../../loki-ts/src/engine10/types.ts";

export const MAX_ANSWER = 4000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const defaultAnswerDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.LOKI_CONTROL_ANSWER_DIR || join(env.HOME || homedir(), ".loki", "control", "answers");

const NO_REASON = "The run is blocked on a spec conflict.";
/** The card a BLOCKED (spec conflict) run is waiting on, or null when it is not blocked. */
export function blockedCard(evs: EventEnvelope[], verdict: string | null): (QuestionCard & { revision: string }) | null {
  if (verdict !== "SPEC_CONFLICT") return null;
  const card: QuestionCard = questionOf(evs) ?? { summary: NO_REASON, choices: [], details: NO_REASON, source: "fallback", decidable: true };
  // The same words after a resume are a new question. Bind the visible choices as well as the attempt.
  const end = evs.findLast((e) => e.type === "run.completed");
  const revision = createHash("sha256").update(JSON.stringify([end?.run, end?.seq, card])).digest("hex");
  return { ...card, revision };
}
/** The plain question a BLOCKED run is waiting on (the card summary, never cut mid-word), or null when it is not blocked. */
export function blockedQuestion(evs: EventEnvelope[], verdict: string | null): string | null {
  return blockedCard(evs, verdict)?.summary ?? null;
}

export type AnswerResult = { status: 200; body: { ok: true; path: string; resume: string; decide: boolean } } | { status: 400 | 413; body: { error: string } };

/** Takes an answer back before the run has read it. */
export function removeAnswer(dir: string, source: string, run: string): void {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return;
  for (const x of [".decide", ".answer.txt"]) rmSync(join(dir, source, `${run}${x}`), { force: true });
}
/** What is wrong with an answer, before anything is written down; null when it can be given. */
export function badAnswer(source: string, run: string, answer: unknown, decide: boolean): Exclude<AnswerResult, { status: 200 }> | null {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return { status: 400, body: { error: "invalid run id" } };
  if (decide && answer !== undefined) return { status: 400, body: { error: "send either an answer or decide, not both" } };
  if (decide) return null;
  if (typeof answer !== "string" || answer.trim() === "") return { status: 400, body: { error: "answer must be a non-empty string" } };
  return answer.length > MAX_ANSWER ? { status: 413, body: { error: `answer over ${MAX_ANSWER} characters` } } : null;
}
export function writeAnswer(dir: string, source: string, run: string, answer: unknown, decide = false): AnswerResult {
  const bad = badAnswer(source, run, answer, decide);
  if (bad) return bad;
  const text = decide ? DECIDE_ANSWER : (answer as string);
  const d = join(dir, source);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  const path = join(d, `${run}.answer.txt`), marker = join(d, `${run}.decide`), body = `${text.trim()}\n`;
  rmSync(marker, { force: true }); // a typed answer after a decide click is a typed answer
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
  if (decide) { writeFileSync(marker, createHash("sha256").update(body).digest("hex"), { mode: 0o600 }); chmodSync(marker, 0o600); }
  return { status: 200, body: { ok: true, path, resume: `loki answer ${run}`, decide } };
}
