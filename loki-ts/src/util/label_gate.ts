// THE LAST RULE FOR VERIFIED. A change reads VERIFIED only when Loki names one check and holds four things about it: Loki ran it on the code before the change
// and it failed there on what it asserts, also when that code was made to look like the change; it passes on the change in the same place; the reason it failed
// is not something the change made up, nor something nobody asked about; and Loki holds the failing statement. The readings (READINGS) hand in checks with their facts and none of them can give the label: label() is the only function that returns it, and
// the brand on Verified makes the typecheck refuse every other writer. New file: seal.ts decides one road and check_result.ts holds readings, so neither owns
// the gate every road passes. It reads and writes nothing.

declare const minted: unique symbol;
/** The word VERIFIED as only label() gives it. */
export type Verified = "VERIFIED" & { readonly [minted]: true };

/** The closed list of what may hand in a check. A candidate with any other id does not count. */
export const READINGS = ["old-test", "own-test", "own-step", "separate-step", "wall", "task-check", "app-script", "scan"] as const;
export type Reading = (typeof READINGS)[number];

export interface Candidate {
  id: string;
  reading: Reading;
  /** Who wrote the check. old: it was there before the change and the change did not touch it. separate: a session that did not write the change. task: the task itself. */
  author: "old" | "separate" | "task" | "change";
  /** How it ended without the change; where a run with stand-ins for the names the change adds was needed, how it ended in that run. */
  before: "assertion" | "missing name" | "crash" | "timeout" | "pass" | "not run";
  standin: "assertion" | "passes" | "looks" | "did not run" | "not supported" | "not needed";
  /** How it ended on the change. not there: it passed on the change in the checkout, and not in the folder of the run without it, or not without what the change made up beside it. */
  after: "pass" | "fail" | "not there" | "not run";
  /** The statement that failed, and the line of the check it stands on. */
  statement: { text: string; line: number } | null;
  /** The names the failure rests on: `kept` is declared by the code before the change or written as a code name by the task, `invented` is neither. `beside`: a kept
   *  name that says nothing of what was asked here (it is only looked at, it is a second one that no code uses, or the task names another and neither uses the other). */
  rests_on: { kept: string[]; invented: string[]; beside?: string[] } | null;
  /** The changed lines the failing case ran that lie in a kept symbol or in no symbol; null when they were not measured. */
  kept_lines_ran: string[] | null;
}

/** The receipt's record of the rule: signed with it, and judged again by whoever builds a label from it. */
export interface ProofBlock { stands: boolean; by: string | null; why: string; candidates: Candidate[]; children?: (ProofBlock | null)[] }

const BEFORE_WHY: Readonly<Record<Candidate["before"], string>> = {
  assertion: "",
  "missing name": "without the change it fails only because a name, or a parameter of one, is missing",
  crash: "without the change it does not fail on what it asserts (a crash, a load error or a missing file)",
  timeout: "without the change it did not end in time",
  pass: "it also passes without the change",
  "not run": "it was not run without the change",
};
const STANDIN_WHY: Readonly<Record<Candidate["standin"], string>> = {
  assertion: "",
  "not needed": "",
  passes: "with a stand-in for each name the change adds it passes without the change: it shows that a name is new, not what it does",
  looks: "with a stand-in that only looks like the change (its text in comments, its files, its parameters) it passes without the change: it shows how the change looks, not what it does",
  "did not run": "it did not run to a result with a stand-in for each name the change adds",
  "not supported": "the names it needs cannot be given a stand-in in its language",
};
const AFTER_WHY: Readonly<Record<Candidate["after"], string>> = {
  pass: "",
  fail: "it does not pass on the change",
  "not there": "it does not pass on the change in the folder of the run without it, with what the change made up beside it taken out",
  "not run": "it was not run again on the change in the folder of the run without it, so it does not pass on the change there",
};
/** What is missing for one check, or "" when it stands. */
export function whyNot(c: Candidate): string {
  if (!(READINGS as readonly string[]).includes(c.reading)) return `"${String(c.reading)}" is not a reading the rule knows`;
  if (c.after !== "pass") return AFTER_WHY[c.after] ?? "it does not pass on the change";
  const independent = c.author === "old" || c.author === "separate" || c.author === "task";
  if (independent && c.before === "missing name" && c.standin !== "passes" && c.standin !== "looks" && c.rests_on !== null && c.rests_on.kept.length > 0 && c.rests_on.invented.length === 0) return "";
  if (c.before !== "assertion") return BEFORE_WHY[c.before] ?? "how it ended without the change is not known";
  if (c.standin !== "assertion" && c.standin !== "not needed") return STANDIN_WHY[c.standin] ?? "how it ended with stand-ins is not known";
  const kept = c.rests_on?.kept ?? [], beside = c.rests_on?.beside ?? [], invented = c.rests_on?.invented ?? [];
  if (c.author !== "old" && c.author !== "task" && invented.length > 0) return `it rests on ${invented.join(", ")}, which the change made up and the task does not name`;
  if (c.author !== "task" && kept.length === 0 && beside.length > 0) return `it rests on ${beside.join(", ")}, and that says nothing of what was asked`;
  if (independent) return "";
  if (c.author !== "change") return "who wrote it is not known";
  if (c.statement === null || c.rests_on === null) return "Loki does not hold the statement that failed";
  if (kept.length > 0 || (c.kept_lines_ran ?? []).length > 0) return "";
  return c.kept_lines_ran === null ? "it names nothing of the change, and the lines it runs were not measured" : "it names nothing of the change and runs no changed line that was asked for";
}
/** The rule: the first check that stands, or why none does. Pure. */
export function proofStands(cs: readonly Candidate[]): { ok: boolean; by: string | null; why: string } {
  if (cs.length === 0) return { ok: false, by: null, why: "no check was run both without the change and with it" };
  const read = cs.map((c) => ({ id: c.id, why: whyNot(c) }));
  const by = read.find((r) => r.why === "");
  if (by) return { ok: true, by: by.id, why: `${by.id} fails without the change on what it checks and passes with it` };
  const more = read.length > 3 ? `; and ${read.length - 3} more` : "";
  return { ok: false, by: null, why: `no check shows the change: ${read.slice(0, 3).map((r) => `${r.id}: ${r.why}`).join("; ")}${more}` };
}

/** What a label rests on: the checks of one change, or the records of the parts it is built from. */
export type Facts = readonly Candidate[] | { children: readonly (ProofBlock | null)[] };
/** A record read from a receipt, judged again: what it says of itself is never taken. Null for a receipt that has none. */
export function readProof(receipt: unknown): ProofBlock | null {
  const p = (receipt as { proof?: unknown } | null | undefined)?.proof as Partial<ProofBlock> | null | undefined;
  if (!p || typeof p !== "object") return null;
  if (Array.isArray(p.children)) return proofBlock({ children: p.children.map((c) => readProof({ proof: c })) });
  // A check read from a scan counts only when the signed block of the receipt says every changed file was a dependency file.
  const scanOk = (receipt as { supply?: { holes?: { only_dependency_files?: unknown; stands?: unknown } } } | null | undefined)?.supply?.holes;
  const keep = (c: unknown): boolean => (c as { reading?: unknown }).reading !== "scan" || (scanOk?.only_dependency_files === true && scanOk.stands === true);
  return Array.isArray(p.candidates) ? proofBlock(p.candidates.filter((c) => c !== null && typeof c === "object" && keep(c))) : null;
}
/** What a label built from other receipts rests on: the record in each of them. */
export const partsOf = (receipts: readonly unknown[]): Facts => ({ children: receipts.map(readProof) });
/** Why a receipt that reads VERIFIED is not counted: the reason its record gives when it is judged again, or null when a check in it stands or it reads otherwise. */
export function notCounted(receipt: unknown): string | null {
  if ((receipt as { verdict?: unknown } | null | undefined)?.verdict !== "VERIFIED") return null;
  const p = readProof(receipt);
  return p === null ? NO_RECORD : p.stands ? null : p.why;
}
export const NO_RECORD = "its receipt holds no record of a check that fails without the change";
/** The record for a receipt. Every part has to stand, and there has to be one. */
export function proofBlock(facts: Facts): ProofBlock {
  if (!("children" in facts)) { const r = proofStands(facts); return { stands: r.ok, by: r.by, why: r.why, candidates: [...facts] }; }
  const children = facts.children.map((c) => (c === null ? null : proofBlock(c.children ? { children: c.children } : c.candidates)));
  const bad = children.findIndex((c) => !c?.stands);
  const why = children.length === 0 ? "there is no part to rest on"
    : bad < 0 ? `each of its ${children.length} part(s) has a check that stands`
    : `part ${bad + 1} of ${children.length}: ${children[bad]?.why ?? NO_RECORD}`;
  return { stands: children.length > 0 && bad < 0, by: null, why, candidates: [], children };
}
/** The only function that returns VERIFIED: `wanted` as it is, except VERIFIED, which is given only when `facts` hold a check that stands, and is `lower` otherwise. */
export function label<W extends string, L extends string = "NOT_PROVEN">(wanted: W, facts: Facts, lower: L = "NOT_PROVEN" as L): Exclude<W, "VERIFIED"> | Verified | L {
  if (wanted !== "VERIFIED") return wanted as Exclude<W, "VERIFIED">;
  return proofBlock(facts).stands ? ("VERIFIED" as Verified) : lower;
}
