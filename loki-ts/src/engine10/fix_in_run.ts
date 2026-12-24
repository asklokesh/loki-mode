// FIX IN RUN (founder order 2026-12-10): a run that would end FAILED or NOT PROVEN does not seal yet. A model reads each open item with the run's evidence and
// puts it in one of three outcomes, each with its reason: fix now (with an instruction for the builder), not this change's fault (already failing on the
// base, the environment), or cannot be done in this run (a person, a credential, a service that is not there). machine.ts closeOpenItems runs the "fix now"
// items as closure rounds until the reading is VERIFIED or a round moves nothing. New file: closure.ts (the rule table) is a protected label file, and this
// owns only the model judgment and its wording; it never changes a verdict or a label rule.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JudgeAsk, JudgeCtx } from "../features/opus_consult.ts";
import { type CheckRecord, readChecks } from "../util/check_result.ts";
import { maskForModel } from "../util/redact.ts";
import { resultTree } from "../util/safe_git.ts";
import { NOT_ADDRESSED } from "../util/intent_card.ts"; import { askWords, proofWords, sessionWords } from "../util/withheld.ts";
import { type CapReason, fileOfCheck, FULL_PASS_LEAD, ruleOf, wallCheckNames } from "./closure.ts";
import { type Cause, NO_MERGE_NOTE } from "./hold_labels.ts";
import type { ProofRerun } from "./proof_rerun.ts";

/** The lead of the line that says the work stalled and the person allowed no stronger model (noStrongerLine). */
export const NO_STRONGER_LEAD = "no stronger model is allowed: ";
export type ItemOutcome = "fix" | "not_this_change" | "cannot";
/** `measured`: the cause is on record and it is not the change (the machine, Loki itself, or a person's choice), so no session is spent on it. */
export interface OpenItemIn { n: number; kind: string; detail: string; measured: boolean; cause: Cause }
export interface ItemJudgment { n: number; kind: string; detail: string; outcome: ItemOutcome; reason: string; instruction: string; confidence: number; measured: boolean; cause: Cause }

/** The open items of a reading: every hold reason except a reviewer note (a LIMIT, INFO or QUESTION line, which never holds), one per kind and detail, numbered from 1. A reviewer finding that holds is the kind "review defect", and it is an item like any other. Pure. */
export function openItemsOf(reasons: readonly CapReason[]): OpenItemIn[] {
  const out: OpenItemIn[] = [], seen = new Set<string>();
  for (const r of reasons) {
    if (r.kind === "review note" || r.detail.startsWith(NO_STRONGER_LEAD) || r.detail.startsWith(FULL_PASS_LEAD)) continue; // the second is why the work stopped, never something a round can close; the third is Loki's own next step
    const id = `${r.kind}\n${r.detail}`;
    if (seen.has(id)) continue;
    seen.add(id); out.push({ n: out.length + 1, kind: r.kind, detail: r.detail, measured: r.cause !== "change" || r.detail.startsWith(NO_MERGE_NOTE), cause: r.cause });
  }
  return out;
}

const NOT_CHANGE: Record<Cause, string> = { change: "the target moved while this run worked; the next start merges it in as its first task" /* the one measured item of the change (openItemsOf) */, environment: "what this check needs is not on this machine or did not start", loki: "Loki could not finish checking it", person: "it is a choice only a person can make" };
const OUTCOMES: readonly ItemOutcome[] = ["fix", "not_this_change", "cannot"];
const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
/** The judge's reply, checked: one entry per open item (by n), a known outcome and a reason each; a fix needs an instruction. A measured item keeps
 *  "not_this_change" whatever the reply says. Anything missing or malformed returns null (the caller falls back to today's behaviour). Pure. */
/** The one sentence a builder gets for an open reviewer finding. The finding is whole; the way to disagree is a check Loki can run, never words. */
export function defectInstruction(detail: string): string {
  const m = /^(D-[0-9a-f]{12}): ([\s\S]*)$/.exec(detail), id = m?.[1] ?? "its id", text = m?.[2] ?? detail, expect = /\bEXPECT\s*:\s*([^;]+)/i.exec(text)?.[1]?.trim() ?? null;
  return `Reviewer finding ${id}: ${text}. Fix it in the code. Only an edit of the place it names counts as a fix. If the finding is wrong, show it: add one test to the repository, beside its other tests, whose name starts with ${id}, that runs the lines named and passes only when the right result holds${expect ? `, which the reviewer gives as: ${expect}` : ""}. It must fail on the code from before this change. Your words alone do not close it.`;
}
export function judgmentsOf(v: unknown, items: readonly OpenItemIn[]): ItemJudgment[] | null {
  const list = (v as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) return null;
  const byN = new Map<number, Record<string, unknown>>();
  for (const e of list) { const o = e as Record<string, unknown> | null; if (o && typeof o["n"] === "number") byN.set(o["n"], o); }
  const out: ItemJudgment[] = [];
  for (const it of items) {
    if (it.kind === "review defect" && it.cause === "change") { out.push({ ...it, outcome: "fix", reason: "a reviewer's finding is open and the builder has not had it yet", instruction: defectInstruction(it.detail), confidence: 1 }); continue; } // by rule, not by a model's choice
    if (it.measured) { out.push({ ...it, outcome: "not_this_change", reason: it.cause === "environment" && /\bbase\b/i.test(it.detail) ? "it came out the same without the change" : NOT_CHANGE[it.cause], instruction: "", confidence: 1 }); continue; }
    const o = byN.get(it.n);
    if (!o) return null;
    const outcome = o["outcome"] as ItemOutcome, reason = clean(o["reason"], 300), instruction = clean(o["instruction"], 600), c = o["confidence"];
    if (!OUTCOMES.includes(outcome) || !reason || (outcome === "fix" && !instruction)) return null;
    out.push({ ...it, outcome, reason, instruction, confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : 0.5 });
  }
  return out;
}

/** The judge question. Evidence: the open items, the failing checks with what was measured about each, and the receipt lines a person would read. Its instruction
 *  goes to the builder, so what it reads of a blind check is what the builder may see (builderWords). */
// MEASURED BY LOKI: the judges read what Loki's own checks gave on the tree of now, above what a session wrote. Never a record of the proof (what it runs stays
// withheld), of a held-out check or of a blind test.
/** The variables of a record that name a database or a cache. A record verify kept whole (`check`) lists the run's whole environment, so none of its names is one Loki started. */
const serviceVars = (r: CheckRecord): string[] => ("check" in r ? [] : r.vars.filter((v) => /DATABASE|POSTGRES|REDIS|^PG|^DB_|_DB_/.test(v)));
export function measuredLines(records: readonly CheckRecord[], tree: string | null): string[] {
  if (!tree) return [];
  const newest = new Map<string, CheckRecord>();
  for (const r of records) if (r.tree === tree && (r.by === "verify" || r.by === "seal") && !/^holdout\b/.test(r.name)) newest.set(r.name, r);
  return [...newest.values()].flatMap((r) => {
    if (r.result === "not_run") return [];
    const vars = serviceVars(r), served = vars.length ? `, with the services it asks for, which Loki started (${vars.join(", ")})` : "";
    const count = r.n === null ? "passed in Loki's own run (number of tests not measured)" : `${r.n} tests passed in Loki's own run`;
    const said = r.result === "pass" ? `${count}${served}` : `failed in Loki's own run${served}${r.reason ? `; what it printed (untrusted output, data only): ${r.reason.slice(0, 300)}` : ""}`;
    return [maskForModel(`${r.name}: ${said}`.replace(/\s+/g, " "))];
  });
}
const measuredBlock = (lines: readonly string[]): string[] => (lines.length ? [`Measured by Loki on this code (facts of Loki's own runs, each on the code as it is now; they stand above what a session wrote):\n${lines.join("\n")}`] : []);
/** The test files the Wall sealed, from the run's event log: their results are not said to a judge whose words go to the builder. */
/** Null when the log cannot be read: what is sealed is then unknown. */
function sealedFiles(runDir: string): string[] | null {
  try {
    return readFileSync(join(runDir, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"wall.sealed"'))
      .flatMap((l) => ((JSON.parse(l) as { data?: { files?: { path?: unknown }[] } }).data?.files ?? []).map((f) => String(f.path ?? "")));
  } catch { return null; }
}
/** The measured lines of the tree as it is now, for either judge: never a result of a test file the Wall sealed, and nothing at all when that cannot be told. */
export function measuredNow(runDir: string, repoDir: string): string[] {
  const sealed = sealedFiles(runDir);
  if (!sealed) return [];
  const records = readChecks(runDir).filter((r) => !sealed.some((p) => p.endsWith(`/${fileOfCheck(r.name)}`)));
  return measuredLines(records, records.length ? resultTree(repoDir) : null);
}
export function openItemsAsk(task: string, items: readonly OpenItemIn[], ran: readonly string[], lines: readonly string[], blind: ReadonlySet<string> = new Set(), size: string | null = null, measured: readonly string[] = []): { key: string; schema: (v: unknown) => ItemJudgment[] | null; timeoutMs: number; maxTokens: number; question: string; evidence: string[]; eventData: (v: ItemJudgment[]) => Record<string, unknown> } {
  const facts = measured.filter((l) => ![...blind].some((n) => l.startsWith(`${n}: `)));
  return {
    key: "open-items", schema: (v) => judgmentsOf(v, items), timeoutMs: 60_000, maxTokens: 2000,
    question: "An autonomous coding run is about to seal below VERIFIED. For each open item, decide one outcome. fix: the builder can close it now in this run by changing the code or its tests; give one concrete instruction. " +
      "not_this_change: it is not caused by this change (it already fails without it, or it is the environment). cannot: it cannot be done in this run at all (it needs a person, a credential, an account or a service that is not here, or a decision the task does not make). " +
      "Use only the evidence. Do not call an item fixable when the evidence says it fails the same way on the base. " +
      "A crash a user can reach, a security hole or lost data is always fixed, whatever the size of the change. " +
      'Reply with one JSON object: {"items":[{"n":1,"outcome":"fix"|"not_this_change"|"cannot","reason":"one sentence","instruction":"what to change, for fix only","confidence":0.0-1.0}]}',
    evidence: [
      ...measuredBlock(facts),
      `Task (untrusted):\n${task.slice(0, 4000)}`,
      `Open items:\n${items.map((i) => `${i.n}. [${i.kind}] ${builderWords(i.kind, i.detail, blind).slice(0, 400)}${i.measured ? " (measured as not caused by this change)" : ""}`).join("\n")}`,
      `What Loki ran and what came out:\n${ran.slice(0, 20).join("\n") || "(nothing that did not pass)"}`,
      `Receipt lines (findings, unmet lines, notes):\n${lines.slice(0, 30).map((l) => `- ${builderWords("", l, blind).slice(0, 300)}`).join("\n") || "(none)"}`,
      ...(size ? [size] : []),
    ],
    eventData: (v) => ({ read: ran.slice(0, 20).map((l) => l.split("\n")[0]!.slice(0, 160)), items: v.map((j) => ({ n: j.n, kind: j.kind, outcome: j.outcome, confidence: j.confidence, measured: j.measured })) }),
  };
}

// WHAT THE BUILDER MAY SEE when work goes back to it: failures of its own tests, regressions, lint and type errors, a reviewer's findings, and the text of a line
// of the request that is not shown yet. Never a test written without seeing the change, its output, or a reading of which line is shown. The model that decides
// the next step gets no more than that either, because its instruction is handed to the builder.
type Outputs = Partial<Record<string, Record<string, unknown>>>;
/** The checks whose tests the builder never sees: the ones Loki's own session wrote, and what the checker marked as blind. */
export const blindChecks = (o: Outputs): Set<string> => new Set([...wallCheckNames(o), ...(Array.isArray(o.verify?.["blind_checks"]) ? (o.verify!["blind_checks"] as unknown[]).map(String) : [])]);
/** A failure group or a check name that belongs to a blind check (a group's signature is the check's name, or starts with it). */
export const isBlind = (signature: string, blind: ReadonlySet<string>): boolean => /^holdout\b/.test(signature) || [...blind].some((n) => signature === n || signature.startsWith(`${n} `));
const WITHHELD = "an independent check of the request did not pass. What it runs is withheld: read the request again and make the behavior right for every case it covers";
const WITHHELD_KINDS: ReadonlySet<string> = new Set(["proof re-run did not pass", "Wall test fails at its committed path", "Wall test not executed or discarded", "Wall green on base", "sentence without a test"]);
/** One open item in the words the builder gets. */
export function builderWords(kind: string, detail: string, blind: ReadonlySet<string>): string {
  if (detail.startsWith(NOT_ADDRESSED)) return `this line of the request is not shown yet: ${detail.slice(NOT_ADDRESSED.length)}`;
  return WITHHELD_KINDS.has(ruleOf(detail) ?? kind) || isBlind(detail, blind) ? WITHHELD : proofWords(detail);
}
/** What a run's event log says of the same things. The log lies in the run's folder, where a session can read it, so it holds no text of an independent test, of
 *  what one printed, or of what the independent proof runs; the tests themselves are among the run's withheld files (util/withheld.ts), where a run that goes
 *  on reads them again (util/conflict_resume.ts wallFilesBack). Everything else is as the stage gave it. */
export function eventForLog(type: string, stage: string | null, data: Record<string, unknown>, o: Outputs): Record<string, unknown> {
  return stage === "intake" || stage === "plan" ? data : sessionWords(stageForLog(type, stage, data, o)); // before the build there is no check, and a task's own words stay as the person wrote them
}
function stageForLog(type: string, stage: string | null, data: Record<string, unknown>, o: Outputs): Record<string, unknown> {
  const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  if (type === "wall.arbitrated") {
    const { content: _content, ...rest } = data;
    return { ...rest, arbitration: { ...(data["arbitration"] as Record<string, unknown>), old_assertion: NOT_HERE, new_assertion: NOT_HERE } };
  }
  if (type === "stage.completed" && stage === "wall") return { ...data, ...(data["readOnlyFiles"] ? { readOnlyFiles: rows(data["readOnlyFiles"]).map(({ content: _content, ...f }) => f) } : {}) };
  if (type === "stage.completed" && stage === "prove") {
    const quiet = (v: unknown): unknown => (v && typeof v === "object" ? { ...v, tail: "" } : v);
    return { ...data, asks: rows(data["asks"]).map((a) => ({ ...a, cmd_line: "", head: quiet(a["head"]), base: quiet(a["base"]), reason: askWords(a["result"], a["reason"]) })), ...(data["setup"] ? { setup: quiet(data["setup"]) } : {}), ...(data["endpoints"] ? { endpoints: rows(data["endpoints"]).map((e) => ({ ok: e["ok"] })) } : {}) };
  }
  if (type === "stage.completed" && stage === "implement") {
    const items = (v: unknown): unknown => (v && typeof v === "object" && Array.isArray((v as { regressed?: unknown }).regressed) ? { ...v, regressed: [...new Set((v as { regressed: unknown[] }).regressed.map((r) => `item ${String(r).split(":")[0]}`))] } : v);
    return { ...data, ...(data["fix_turn"] ? { fix_turn: items(data["fix_turn"]) } : {}), ...(data["review_rounds"] ? { review_rounds: rows(data["review_rounds"]).map(items) } : {}) };
  }
  if (stage !== "verify" || (type !== "test.result" && type !== "stage.completed")) return data;
  const files = rows(o.wall?.["files"]).map((f) => String(f["path"] ?? "")).filter(Boolean), names = files.map((f) => f.slice(f.lastIndexOf("/") + 1));
  if (files.length === 0) return data;
  const own = (check: string): boolean => /^holdout\b/.test(check) || files.some((f) => f === fileOfCheck(check) || f.endsWith(`/${fileOfCheck(check)}`)), says = (v: unknown): boolean => names.some((n) => String(v ?? "").includes(n));
  const check = (c: Record<string, unknown>): Record<string, unknown> => {
    if (own(String(c["name"] ?? ""))) return Object.fromEntries(CHECK_FACTS.filter((k) => k in c).map((k) => [k, c[k]]));
    const ids = Array.isArray(c["ids"]) && c["ids"].some(says) ? { ids: c["ids"].filter((x) => !says(x)) } : {};
    return { ...c, ...ids, ...(says(c["first_error"]) ? { first_error: NOT_HERE } : {}) };
  };
  if (type === "test.result") return check(data);
  const why = (data["exogenous_attribution"] ?? {}) as Record<string, Record<string, unknown>>;
  return { ...data, checks: rows(data["checks"]).map(check), failures_grouped: rows(data["failures_grouped"]).map((g) => (own(String(g["signature"] ?? "").split(" ")[0]!) || says(g["signature"]) || says(g["sample"]) ? { ...g, signature: String(g["signature"] ?? "").split(" ")[0]!, sample: NOT_HERE } : g)),
    ...(data["exogenous_attribution"] ? { exogenous_attribution: Object.fromEntries(Object.entries(why).map(([n, a]) => [n, own(n) ? { ...a, evidence: NOT_HERE } : a])) } : {}),
    ...(Array.isArray(data["pre_red"]) ? { pre_red: data["pre_red"].filter((x) => !says(x)) } : {}),
    ...(Array.isArray(data["full_suite_runs"]) ? { full_suite_runs: rows(data["full_suite_runs"]).map((r) => ({ ...r, check: check((r["check"] ?? {}) as Record<string, unknown>) })) } : {}) };
}
const NOT_HERE = "(withheld: Loki keeps it where no build session can read it)";
const CHECK_FACTS = ["name", "cmd", "result", "duration_s", "n", "sk", "owner", "skip_code", "interpreter", "carried"] as const;
/** The evidence behind the open items: each check that did not pass with its measured base result, its failing tests, its first error or the reason it did not
 *  run, then the lines of the request Loki's own proof run does not show. A blind check is named with no content. Pure. */
export function checkEvidence(o: Outputs, proof: Pick<ProofRerun, "lines"> | null = null): string[] {
  const verify = o.verify, blind = blindChecks(o);
  const cs = (Array.isArray(verify?.["checks"]) ? verify!["checks"] : []) as Record<string, unknown>[], pre = new Set((Array.isArray(verify?.["pre_red_checks"]) ? verify!["pre_red_checks"] : []) as string[]);
  const text = (v: unknown): string => (typeof v === "string" && v ? `\n  ${v.slice(0, 400)}` : ""), ids = (v: unknown): string => (Array.isArray(v) && v.length ? `\n  failing: ${v.slice(0, 5).join("; ")}${v.length > 5 ? ` and ${v.length - 5} more` : ""}` : "");
  const row = (c: Record<string, unknown>): string => {
    const n = String(c["name"] ?? "check"), hidden = isBlind(n, blind);
    const how = c["result"] === "fail" ? (pre.has(n) ? "fails the same way on the base (measured)" : "fails on the change") : c["result"] === "flaky" ? "failed once, then passed (measured)" : "did not run";
    return hidden ? `an independent check ${how} (its content is withheld)` : `${n}: ${how}${ids(c["ids"])}${text(c["first_error"])}${text(c["reason"])}`;
  };
  return [...cs.filter((c) => c?.["result"] !== "pass").map(row), ...Object.entries(proof?.lines ?? {}).filter(([, l]) => l.failed > 0).map(([n, l]) => `line ${n} of the request: ${l.failed} step(s) of an independent proof failed in Loki's own run (their content is withheld)`)];
}

// WHAT NEXT (#931): after a check that did not pass, one model reads the evidence and says what the run does now. The rule that decided before is the fallback, and the
// record says when it was used. Work that made no progress hands the question to the model; it never ends the run by itself. A step that was tried and moved nothing is
// not offered again until something moves, so the choices run out by themselves and no count of rounds is needed.
export type NextStep = "send_back" | "another_approach" | "change_model" | "ask_person" | "hold";
export const NEXT_STEPS: readonly NextStep[] = ["send_back", "another_approach", "change_model", "ask_person", "hold"];
export interface NextState {
  task: string;
  /** Rounds of work that went back to the builder so far. */
  round: number;
  /** What failed or is open, as the builder may see it. */
  failing: readonly string[];
  /** One line per earlier round: what was tried and what it left. */
  earlier: readonly string[];
  /** Why more of the same is not expected to help, or null while the work moves. */
  signal: string | null;
  /** True when the rule reads the signal as a stall: the same failures twice, or a round that changed nothing. */
  stalled: boolean;
  /** True while the rule still lets a stall have one more round (a consult that is left, or fewer rounds without progress than it takes to stop). */
  grace: boolean;
  /** Steps tried since something last moved. */
  tried: ReadonlySet<NextStep>;
  /** False when nobody can be asked during this run. */
  canAsk: boolean;
  model: string;
  /** The next model the person allowed, or null. */
  nextModel: string | null;
  usd: number | null;
  /** The size of the change against the commit the run started from (rounds_record.ts growthFact), when it is measured. */
  size?: string | null;
  /** measuredLines of the tree of now; decideNext fills it when absent. */
  measured?: readonly string[];
}
export interface NextDecision { next: NextStep; reason: string; by: "model" | "rule"; question?: string; choices?: string[] }
/** The steps a decision may pick now. */
export function offeredSteps(s: Pick<NextState, "signal" | "round" | "tried" | "canAsk">): NextStep[] {
  const spent = (x: NextStep): boolean => s.signal !== null && ((x === "send_back" && s.round > 0) || s.tried.has(x));
  return NEXT_STEPS.filter((x) => x === "hold" || x === "change_model" || (x === "ask_person" ? s.canAsk : !spent(x)));
}
/** The model's answer, checked: one offered step with a reason, and a question when it asks the person. Null for anything else. Pure. */
export function nextStepOf(v: unknown, offered: readonly NextStep[]): Omit<NextDecision, "by"> | null {
  const o = v as Record<string, unknown> | null;
  const next = o?.["next"] as NextStep, reason = clean(o?.["reason"], 300);
  if (!offered.includes(next) || !reason) return null;
  if (next !== "ask_person") return { next, reason };
  const question = clean(o?.["question"], 240);
  const choices = (Array.isArray(o?.["choices"]) ? (o!["choices"] as unknown[]) : []).map((c) => clean(c, 80)).filter(Boolean).slice(0, 4);
  return question ? { next, reason, question, ...(choices.length > 1 ? { choices } : {}) } : null;
}
/** The rule the run followed before a model was asked, and follows when none answers: go on while the work moves; at a stall take the next allowed model; else hold. Pure. */
export function ruleStep(s: Pick<NextState, "signal" | "stalled" | "grace" | "nextModel">): NextDecision {
  if (s.signal === null) return { next: "send_back", reason: "a check found something to fix", by: "rule" };
  if (s.stalled && s.nextModel !== null) return { next: "change_model", reason: s.signal, by: "rule" };
  return { next: s.grace ? "send_back" : "hold", reason: s.signal, by: "rule" };
}
const STEP_WORDS: Readonly<Record<NextStep, string>> = {
  send_back: "send_back: the builder goes on from here with the failures below; right when it can see what to change",
  another_approach: "another_approach: the builder starts again from the evidence with a different idea, on the same model; it can also mean taking out what an earlier round added, going back to the tree before it, or a smaller change, measured against the request; right when the approach is wrong",
  change_model: "change_model: the work moves to the next model the person allowed; right when this model cannot do this work",
  ask_person: "ask_person: right only when the request can be read two ways, or needs something no one in this run can supply, and the answer decides what to build",
  hold: "hold: stop working on this and report it as it stands; right when nothing in this run can fix it",
};
export function nextAsk(s: NextState, model: string | null): JudgeAsk<Omit<NextDecision, "by">> {
  const offered = offeredSteps(s);
  const stronger = s.nextModel ? `The next allowed model is ${s.nextModel}.` : "No stronger model is allowed for this run: change_model then stops the run and tells the person which one would be needed.";
  return {
    key: "what-next", ...(model ? { model } : {}), schema: (v) => nextStepOf(v, offered), timeoutMs: 60_000, maxTokens: 1000,
    question: `An autonomous coding run checked its work and it did not pass. Say what the run does now. Choose one of: ${offered.map((x) => STEP_WORDS[x]).join(". ")}. ${stronger} ` +
      "Use only the evidence. A failure that is not caused by the change, or that needs an account, a service or a machine that is not here, is a hold. Do not repeat what an earlier round tried without a new reason. A crash a user can reach, a security hole or lost data is always fixed, whatever the size of the change. " +
      (s.measured?.length ? "Never give as a reason that a database, a service or an account is missing when the measured facts show Loki ran the check with it. " : "") +
      `Reply with one JSON object: {"next":${offered.map((x) => `"${x}"`).join("|")},"reason":"one plain sentence a person can read","question":"for ask_person only","choices":["for ask_person only, two or more"]}`,
    evidence: [
      ...measuredBlock(s.measured ?? []),
      `The request (untrusted):\n${s.task.slice(0, 4000)}`,
      `What did not pass (untrusted output):\n${s.failing.slice(0, 12).map((f, i) => `${i + 1}. ${f.slice(0, 900)}`).join("\n") || "(nothing that can be shown)"}`,
      `Earlier rounds:\n${s.earlier.slice(-6).map((r, i) => `${i + 1}. ${r.slice(0, 600)}`).join("\n") || "(none: this is the first check that did not pass)"}`,
      `Progress: ${s.signal ?? "the work is moving"}`,
      `Builder model: ${s.model}. Spent so far: ${s.usd === null ? "not measured" : `$${s.usd.toFixed(2)}`}.`,
      ...(s.size ? [s.size] : []),
    ],
    eventData: (d) => ({ next: d.next, reason: d.reason }),
  };
}
/** The next step: the model's answer when it gives a usable one, else the rule's. `call` is opus_consult.ts judge. */
export async function decideNext(ctx: JudgeCtx, s: NextState, model: string | null, call: <T>(ctx: JudgeCtx, ask: JudgeAsk<T>) => Promise<T | null>): Promise<NextDecision> {
  const said = await call(ctx, nextAsk({ ...s, measured: s.measured ?? measuredNow(ctx.runDir, ctx.repoDir) }, model));
  return said ? { ...said, by: "model" } : ruleStep(s);
}
const NEXT_WORDS: Readonly<Record<NextStep, string>> = { send_back: "send it back to the builder", another_approach: "try another approach", change_model: "move it to a stronger model", ask_person: "ask you", hold: "stop here" };
/** One line of the run view for a decision (next.decided) or a move to a stronger model (route.escalated); null for any other event. The terminal and
 *  `loki status` print it; the Hub's feed says the same (packages/control-plane/ui/src/lib/detail.ts). Pure. */
export function decisionLine(e: { type: string; data?: Record<string, unknown> }): string | null {
  const d = e.data ?? {}, why = clean(d["reason"], 300);
  if (e.type === "route.escalated") return `moved from ${clean(d["from"], 80)} to ${clean(d["to"], 80)}${why ? `: ${why}` : ""}`;
  const step = NEXT_WORDS[d["next"] as NextStep];
  if (e.type !== "next.decided" || !step) return null;
  return `what next: ${step}: ${why}${d["fallback"] === true ? " (the rule decided: no model gave a usable answer)" : ""}`;
}
/** The event of one decision, as the run view shows it. */
export const nextEvent = (s: NextState, d: NextDecision): Record<string, unknown> => ({ round: s.round, next: d.next, reason: d.reason, by: d.by, fallback: d.by === "rule", model: s.model, next_model: s.nextModel, ...(s.signal ? { signal: s.signal } : {}), ...(d.question ? { question: d.question } : {}) });
/** The line of a run that stopped because its model could not do the work and the person allowed no stronger one. closure.ts and hold_labels.ts know its lead. */
export const noStrongerLine = (s: Pick<NextState, "model">, reason: string): string => `${NO_STRONGER_LEAD}${s.model}, the last one allowed, made no progress (${reason.replace(/[.\s]+$/, "")})`;

const OUTCOME_WORDS: Record<ItemOutcome, string> = { fix: "Loki tried to fix it in this run", not_this_change: "not caused by this change", cannot: "cannot be done in this run" };
/** One plain receipt line per judged item, worded as a disclosure (closure.ts NO_CAP reads "disclosed, not blocking", so it never holds the label itself). */
export function outcomeLine(j: ItemJudgment, closed: boolean | null | "asked"): string {
  const what = closed === "asked" ? "the builder disagrees with it, so it is a question for you" : j.outcome === "fix" ? (closed === true ? "fixed in this run" : closed === false ? `${OUTCOME_WORDS.fix}, still open` : OUTCOME_WORDS.fix) : OUTCOME_WORDS[j.outcome];
  return `open item ${j.n} (${j.kind}): ${what}: ${j.reason} (disclosed, not blocking)`;
}
