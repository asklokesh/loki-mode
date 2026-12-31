// THE LAST RULE FOR VERIFIED. A change reads VERIFIED only when Loki names one check and holds five things about it: the session that wrote the change did not
// write it; Loki ran it on the code before the change and it failed there on what it asserts, also when that code was made to look like the change and when it was
// given the change for the inputs the request states and no other; it passes on the change in the same place; the reason it failed is not something the change made
// up, nor something nobody asked about; and the outside checks enter every branch the change adds. The readings (READINGS) hand in checks with their facts and none of them can give the label: label() is the only function that returns it, and
// the brand on Verified makes the typecheck refuse every other writer. New file: seal.ts decides one road and check_result.ts holds readings, so neither owns
// the gate every road passes. It reads and writes nothing.

import { createHash } from "node:crypto";

declare const minted: unique symbol;
/** The word VERIFIED as only label() gives it. */
export type Verified = "VERIFIED" & { readonly [minted]: true };

/** The closed list of what may hand in a check. A candidate with any other id does not count. */
export const READINGS = ["old-test", "own-test", "own-step", "separate-step", "wall", "task-check", "app-script", "scan"] as const;
export type Reading = (typeof READINGS)[number];

export interface ProofObligation {
  source: string; owner: string; counterexample: string;
  observation: string | null; unresolved?: string;
}
export interface Candidate {
  /** A check of the requested behavior, with the actual counterexample it was run against. */
  obligations?: ProofObligation[];
  id: string;
  reading: Reading;
  /** Who wrote the check. old: it was there before the change and the change did not touch it. separate: a session that did not write the change. task: the task itself. */
  author: "old" | "separate" | "task" | "change";
  /** How it ended without the change; where a run with stand-ins for the names the change adds was needed, how it ended in that run. */
  before: "assertion" | "missing name" | "crash" | "timeout" | "pass" | "not run";
  standin: "assertion" | "passes" | "looks" | "did not run" | "not supported" | "not needed";
  /** How it ended on the change. not there: it passed on the change in the checkout, and not in the folder of the run without it, or not without what the change made up beside it. */
  after: "pass" | "fail" | "not there" | "not run" | "case unconfirmed" | "inputs unconfirmed" | "unsupported case";
  /** The statement that failed, and the line of the check it stands on. */
  statement: { text: string; line: number } | null;
  /** The names the failure rests on: `kept` is declared by the code before the change or written as a code name by the task, `invented` is neither. `beside`: a kept
   *  name that says nothing of what was asked here (it is only looked at, it is a second one that no code uses, or the task names another and neither uses the other). */
  rests_on: { kept: string[]; invented: string[]; beside?: string[] } | null;
  /** The changed lines the failing case ran that lie in a kept symbol or in no symbol; null when they were not measured. */
  kept_lines_ran: string[] | null;
  /** How it ended on the code before the change once that code answers the inputs the request states as the change does (util/base_stubs.ts answersExample). fails: it
   *  asks something else too. asks no example: that code could not be made, and the check does not hold a stated input. Absent on a receipt sealed before this was measured. */
  beyond?: "no example" | "fails" | "passes" | "asks no example" | "not known";
  /** The conditions the change adds or edits that hold in no outside check's run on the change, each "path:line condition"; null when they could not be measured. */
  unentered?: string[] | null;
  /** The changed files whose branches could not be read, each "path: why" (util/base_stubs.ts markBranches). Absent when every one was. */
  unread?: string[];
  /** The functions the request asks for by name that the change leaves as they were and no outside check calls. Absent where nobody looked. */
  unasked?: string[];
  /** The near neighbours of the change (util/base_stubs.ts neighboursOf) under which every step of its script passes too, each as what it does instead. Absent where nobody looked. */
  alike?: string[];
  /** Those of them the request does not decide. */
  undecided?: string[];
  /** true: on the change it passes only when its JavaScript compares loosely. null: that run gave no answer. Absent when it passes strictly or holds no such comparison. */
  loose?: true | null;
  /** Set when it asks none of the functions of the change it runs: what each could give, or leave undone, without this check failing (engine10/proof_rerun.ts nearMiss). null: those runs could not be
   *  made. Absent when it asks one, when it runs none, and where nobody looked. */
  near?: string | null;
  /** The functions the change edits or adds that this check does not ask, as `unentered` writes them. `why`: what shows it, "" where the check does not run the function. */
  left?: { fn: string; why: string }[];
}

/** A reviewer's finding of kind DEFECT (or of no kind, which holds the same way). The ledger keeps it from the first whole text on: the id rests on that text and the tree it was first read on, and never changes. `tree`: the last tree a reader found it on, so only an edit made after that read counts as a fix. */
export interface Defect { id: string; text: string; kind: "DEFECT" | "NO_KIND"; by: string; tree: string; place: { path: string; symbol?: string; line?: number } | null; expect: string | null; handed: boolean; closed: null | { how: "fixed" | "disproved"; tree: string; by: string; edited: string[]; check: string | null }; /** A reader no longer states it, and only spaces changed since: it stays open, and its line says so. Words only, never read by a label. */ spaces?: true }
export const DEFECT_OPEN_LEAD = "a reviewer's finding is open: ";
/** The text of a finding as the id sees it: the kind lead off, whitespace runs to one space, lower case, the whole text. */
const normText = (t: string): string => t.replace(/^\s*\**(?:DEFECT|UNMET|LIMIT|INFO|QUESTION)\b\**\s*:?\s*/i, "").replace(/\s+/g, " ").trim().toLowerCase();
/** The same finding filed twice, cut, or with its backticks taken out reads the same: no kind, no backticks, one space, lower case, 160 characters. */
export const findingKey = (text: string): string => normText(text.replace(/`/g, "")).slice(0, 160);
export const defectId = (tree: string, text: string): string => `D-${createHash("sha256").update(`${tree}\n${normText(text)}`).digest("hex").slice(0, 12)}`;

/** The receipt's record of the rule: signed with it, and judged again by whoever builds a label from it. `defects` and `tree`: the reviewer findings the label read, and the tree they were judged on. */
export interface ProofBlock { stands: boolean; by: string | null; why: string; candidates: Candidate[]; children?: (ProofBlock | null)[]; defects?: Defect[]; tree?: string }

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
  "case unconfirmed": "Loki could not confirm that the same individual test failed before and passed after the change while still reaching the original check",
  "inputs unconfirmed": "Loki could not confirm that the test setup and expected result were independent of the change",
  "unsupported case": "this runner cannot confirm individual test results for this comparison",
  pass: "",
  fail: "it does not pass on the change",
  "not there": "it does not pass on the change in the folder of the run without it, with what the change made up beside it taken out",
  "not run": "it was not run again on the change in the folder of the run without it, so it does not pass on the change there",
};
const BEYOND_WHY: Readonly<Record<NonNullable<Candidate["beyond"]>, string>> = {
  "no example": "",
  fails: "",
  "asks no example": "",
  passes: "it passes on the code before the change once that code answers the request's own example, so it asks nothing beyond the example",
  "not known": "it asks the request's own example, and Loki could not show that it asks anything beyond it",
};
const LOOSE_WHY = "it passes only when text and numbers count as the same (it compares loosely)";
export const SAME_SESSION = "the session that wrote the change wrote it";
/** What is missing for one check, or "" when it stands. */
export function whyNot(c: Candidate): string {
  return showsNot(c) || (c.author === "change" ? SAME_SESSION : c.loose === true ? LOOSE_WHY : c.loose !== undefined ? "Loki could not measure whether it tells a text from a number" : c.near === null ? "Loki could not measure whether it looks at what the functions of the change give" : c.near !== undefined ? c.near : c.beyond === undefined ? "" : BEYOND_WHY[c.beyond] ?? "whether it asks more than the request's example is not known");
}
/** What is missing for a check to tell the change from the code before it, whoever wrote it: "" for the author's own good test too, which reads TESTED and never VERIFIED. */
export function showsNot(c: Candidate): string {
  if (!(READINGS as readonly string[]).includes(c.reading)) return `"${String(c.reading)}" is not a reading the rule knows`;
  if (c.after !== "pass") return AFTER_WHY[c.after] ?? "it does not pass on the change";
  const independent = c.author === "old" || c.author === "separate" || c.author === "task";
  if (independent && c.before === "missing name" && c.standin !== "passes" && c.standin !== "looks" && c.rests_on !== null && c.rests_on.kept.length > 0 && c.rests_on.invented.length === 0) return "";
  if (c.before !== "assertion") return BEFORE_WHY[c.before] ?? "how it ended without the change is not known";
  if (c.standin !== "assertion" && c.standin !== "not needed") return STANDIN_WHY[c.standin] ?? "how it ended with stand-ins is not known";
  const kept = c.rests_on?.kept ?? [], beside = c.rests_on?.beside ?? [], invented = c.rests_on?.invented ?? [];
  if (c.author !== "old" && c.author !== "task" && invented.length > 0) return `Loki could not trace ${invented.join(", ")} to an earlier declaration or a name in the task. The check may rely on a name the change made up`;
  if (c.author !== "task" && kept.length === 0 && beside.length > 0) return `it rests on ${beside.join(", ")}, and that says nothing of what was asked`;
  if (independent) return "";
  if (c.author !== "change") return "who wrote it is not known";
  if (c.statement === null || c.rests_on === null) return "Loki does not hold the statement that failed";
  if (kept.length > 0 || (c.kept_lines_ran ?? []).length > 0) return "";
  return c.kept_lines_ran === null ? "it names nothing of the change, and the lines it runs were not measured" : "it names nothing of the change and runs no changed line that was asked for";
}
export const UNENTERED_LEAD = "no check from outside the session that wrote the change enters ";
/** The reason for what no check that stands enters, or asks: a function one of them runs without asking it is named with what shows that. */
function openWhy(open: readonly string[], standing: readonly Candidate[]): string {
  const rows = open.map((fn) => { const own = standing.flatMap((c) => (Array.isArray(c.left) ? c.left.filter((x) => x.fn === fn).map((x) => ({ id: c.id, why: x.why })) : [])); return { fn, own, run: own.find((x) => x.why !== "") }; }), list = (l: string[], by: string): string => `${l.slice(0, 3).join(by)}${l.length > 3 ? ` and ${l.length - 3} more` : ""}`;
  const unrun = rows.filter((r) => !r.run).map((r) => (r.own.length > 0 ? `${r.fn} in a step that fails without the change` : r.fn)), blind = rows.flatMap((r) => (r.run ? [`${r.fn} was run, but its result was not looked at (${r.run.id}: ${r.run.why})`] : []));
  return [unrun.length > 0 ? `${UNENTERED_LEAD}${list(unrun, ", ")}` : "", blind.length > 0 ? list(blind, "; ") : ""].filter(Boolean).join("; ");
}
/** The rule: the first check that stands, or why none does. Pure. */
export function proofStands(cs: readonly Candidate[]): { ok: boolean; by: string | null; why: string } {
  if (cs.length === 0) return { ok: false, by: null, why: "no check was run both without the change and with it" };
  const read = cs.map((c) => {
    const why = whyNot(c), other = c.rests_on?.beside;
    // A passing baseline can also identify the unrelated API the check exercised.
    const detail = c.before === "pass" && other?.length && !c.rests_on?.kept.length
      ? `. It rests on ${other.join(", ")}, and that says nothing of what was asked` : "";
    // The comparison can be incomplete even when the stand-in already removed the failure.
    const standin = c.before === "assertion" && c.standin === "looks" && (c.after === "case unconfirmed" || c.after === "inputs unconfirmed")
      ? ". The failure also disappeared with a stand-in that only looks like the change" : "";
    return { id: c.id, why: why + detail + standin };
  });
  const by = read.find((r) => r.why === ""), standing = cs.filter((c) => whyNot(c) === ""), measured = standing.flatMap((c) => (Array.isArray(c.unentered) ? [[...c.unentered, ...(Array.isArray(c.left) ? c.left.map((x) => x.fn) : [])]] : [])), open = [...new Set(measured[0] ?? [])].filter((b) => measured.every((l) => l.includes(b))), named = standing.flatMap((c) => (Array.isArray(c.unasked) ? [c.unasked] : [])), skipped = [...new Set(named[0] ?? [])].filter((n) => named.every((l) => l.includes(n))); // a branch one outside check enters is entered, and a function one of them calls is asked
  if (by && open.length > 0) return { ok: false, by: null, why: openWhy(open, standing) };
  if (by && skipped.length > 0) return { ok: false, by: null, why: `the request asks for ${skipped.slice(0, 3).join(", ")}${skipped.length > 3 ? ` and ${skipped.length - 3} more` : ""}, which the change leaves as before, and no check from outside the session that wrote the change calls ${skipped.length > 1 ? "them" : "it"}` };
  const besides = standing.flatMap((c) => (Array.isArray(c.alike) ? [c.alike] : [])), alike = [...new Set(besides[0] ?? [])].filter((n) => besides.every((l) => l.includes(n)));
  if (by && alike.length > 0) { const free = alike.filter((n) => standing.some((c) => Array.isArray(c.undecided) && c.undecided.includes(n))), not = alike.filter((n) => !free.includes(n)); return { ok: false, by: null, why: not.length > 0 ? `No check tells this change from one that ${not.join(", or from one that ")}. Add a value where they differ.` : `The request does not say whether this change is right or one that ${free.join(", or one that ")}, and no check tells them apart.` }; }
  if (standing.some((c) => c.obligations !== undefined && (!Array.isArray(c.obligations) || c.obligations.some((o) => ![o?.source, o?.owner, o?.counterexample, o?.unresolved ?? o?.observation].every((s) => typeof s === "string" && s.trim()))))) return { ok: false, by: null, why: "An obligation has no observation or explanation." };
  const obligations = standing.flatMap((c) => c.obligations ?? []);
  if (obligations.some((o) => o.unresolved !== undefined && o.observation !== null)) return { ok: false, by: null, why: "An obligation has inconsistent evidence." };
  const missing = obligations.find((o) => o.unresolved && !obligations.some((w) => w.source === o.source && w.counterexample === o.counterexample && !w.unresolved && !!w.observation));
  if (missing) return { ok: false, by: null, why: missing.unresolved + ' Requested by "' + missing.source + '".' };
  const unread = [...new Set(standing.flatMap((c) => (Array.isArray(c.unread) ? c.unread : [])))];
  if (by && measured.length === 0 && standing.some((c) => c.unentered === null)) return { ok: false, by: null, why: `${by.id} fails without the change and passes with it, but Loki could not measure whether it enters every branch the change adds${unread.length > 0 ? ` (${unread.slice(0, 3).join("; ")})` : ""}` };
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
  const tree = typeof p.tree === "string" ? p.tree : treeOf(receipt);
  if (Array.isArray(p.children)) return proofBlock({ children: p.children.map((c) => readProof({ proof: c })) }, "defects" in p ? { defects: defectsIn(receipt), tree } : undefined);
  // A check read from a scan counts only when the signed block of the receipt says every changed file was a dependency file.
  const scanOk = (receipt as { supply?: { holes?: { only_dependency_files?: unknown; stands?: unknown } } } | null | undefined)?.supply?.holes;
  const keep = (c: unknown): boolean => (c as { reading?: unknown }).reading !== "scan" || (scanOk?.only_dependency_files === true && scanOk.stands === true);
  return Array.isArray(p.candidates) ? proofBlock(p.candidates.filter((c) => c !== null && typeof c === "object" && keep(c)), { defects: defectsIn(receipt), tree }) : null;
}
const treeOf = (receipt: unknown): string => { const t = (receipt as { tree?: unknown } | null | undefined)?.tree; return typeof t === "string" ? t : ""; };
/** What a label built from other receipts rests on: the record in each of them. */
export const partsOf = (receipts: readonly unknown[]): Facts => ({ children: receipts.map(readProof) });
/** Why a receipt that reads VERIFIED is not counted: the reason its record gives when it is judged again, or null when a check in it stands or it reads otherwise. */
export function notCounted(receipt: unknown): string | null {
  if ((receipt as { verdict?: unknown } | null | undefined)?.verdict !== "VERIFIED") return null;
  const p = readProof(receipt);
  return p === null ? NO_RECORD : p.stands ? null : p.why;
}
export const NO_RECORD = "its receipt holds no record of a check that fails without the change";

/** One stored finding. An entry that cannot be read is an open finding, never none: what was not read was not closed. Pure. */
const storedDefect = (v: unknown, tree: string): Defect => {
  const d = (v !== null && typeof v === "object" ? v : {}) as Partial<Defect>, whole = typeof d.id === "string" && typeof d.text === "string" && typeof d.tree === "string", text = typeof d.text === "string" ? d.text : "a stored reviewer finding could not be read";
  return { id: typeof d.id === "string" ? d.id : defectId(tree, text), text, kind: d.kind === "DEFECT" ? "DEFECT" : "NO_KIND", by: typeof d.by === "string" ? d.by : "", tree: typeof d.tree === "string" ? d.tree : tree, place: d.place ?? null, expect: d.expect ?? null, handed: d.handed === true, closed: whole && d.closed && Array.isArray(d.closed.edited) && typeof d.closed.tree === "string" ? d.closed : null };
};
/** A stored ledger, whole: a value that is not a list reads as one open finding. Pure. */
export const storedDefects = (v: unknown, tree: string): Defect[] => (Array.isArray(v) ? v : [v]).map((d) => storedDefect(d, tree));
/** The receipt line of an open reviewer finding; defectsIn reads it back where only the lines are left (a pull request body). */
export const defectLine = (d: Defect): string => `a reviewer's finding is open (${d.id}, ${d.by}): ${d.text}`;
const DEFECT_LINE = /^(?:a reviewer's finding is open \((D-[0-9a-f]{12}), ([^)]*)\)|a reviewer found a fault and it is still open):\s*(.*)$/si; // the second is how a pull request body words it (engine10/hold_labels.ts)
const OLD_DEFECT_LINE = /^cross-review (?:flag|block) \(([^)]*)\):\s*(\**DEFECT\b.*)$/s;
/** The reviewer findings a receipt holds. `proof.defects` when that key exists; else its lines: each not_proven line that says a finding is open (defectLine), each one of a flag or block that starts with DEFECT and does not say it is disclosed (a receipt sealed before the ledger), and each review.findings entry that starts with DEFECT, one per text, none of them closed. Pure. */
export function defectsIn(receipt: unknown): Defect[] {
  const r = (receipt ?? {}) as { proof?: { defects?: unknown }; not_proven?: unknown; review?: { findings?: unknown; provider?: unknown }; tree?: unknown };
  if (r.proof && typeof r.proof === "object" && "defects" in r.proof) return storedDefects(r.proof.defects, treeOf(receipt));
  const tree = treeOf(receipt), out = new Map<string, Defect>();
  const add = (text: string, by: string, id?: string): void => {
    const key = findingKey(text), had = out.get(key);
    if (had && had.text.length >= text.length) return;
    out.set(key, { id: id ?? had?.id ?? defectId(tree, text), text, kind: "DEFECT", by, tree, place: null, expect: null, handed: false, closed: null });
  };
  for (const n of Array.isArray(r.not_proven) ? r.not_proven : []) {
    if (typeof n !== "string") continue;
    const now = DEFECT_LINE.exec(n), m = now || n.includes("(disclosed, does not cap") ? null : OLD_DEFECT_LINE.exec(n);
    if (now) add(now[3]!.trim(), now[2]?.trim() ?? "", now[1]); else if (m) add(m[2]!.trim(), m[1]!.trim());
  }
  for (const f of Array.isArray(r.review?.findings) ? r.review!.findings : []) if (typeof f === "string" && /^\s*\**DEFECT\b/.test(f)) add(f.trim(), typeof r.review?.provider === "string" ? r.review.provider : "");
  return [...out.values()];
}
const lastName = (n: string): string => n.split(/[.:#/]/).pop() ?? n;
/** Did this check run the place of the finding? With no place: any changed line of the change that the check ran, or any name of it that it rests on. */
function runsPlace(c: Candidate, place: Defect["place"]): boolean {
  const ran = c.kept_lines_ran ?? [], kept = c.rests_on?.kept ?? [];
  if (place === null) return ran.length > 0 || kept.length > 0;
  return ran.some((l) => l.startsWith(`${place.path}:`)) || (!!place.symbol && kept.some((n) => n === place.symbol || lastName(n) === place.symbol));
}
/** THE ONE FUNCTION for an open reviewer finding. Open unless `closed` is set and: it was closed on the final tree (or `same` says the files of the change and of the finding are the same between the two); "fixed" names the place edited; "disproved" has a check in `candidates` with the id in its name that stands by the last rule and runs the place. The read that gave the drop is the caller's record: nothing here takes a word. Pure. */
export function openDefects(defects: readonly Defect[], tree: string, candidates: readonly Candidate[], same: (a: string, b: string, d: Defect) => boolean = () => false): Defect[] {
  return defects.filter((d) => {
    const c = d.closed;
    if (!c || tree === "" || !(c.tree === tree || same(c.tree, tree, d))) return true;
    if (c.how === "fixed") return !(c.edited.length > 0 && (d.place === null || c.edited.includes(d.place.path)));
    if (c.how === "disproved") return !candidates.some((k) => k.id.includes(d.id) && whyNot(k) === "" && runsPlace(k, d.place));
    return true;
  });
}
const placeText = (d: Defect): string => (d.place ? ` (${d.place.path}${d.place.symbol ? ` ${d.place.symbol}` : ""}${d.place.line ? `:${d.place.line}` : ""})` : "");
const defectWhy = (d: Defect): string => `${DEFECT_OPEN_LEAD}${d.id}${placeText(d)}: ${d.text.replace(/\s+/g, " ").trim().slice(0, 200)}${d.spaces ? " (only spaces changed since it was found, which does not count as a fix)" : ""}`;
/** Every finding still open in a record: its own, and those of its parts. */
const openIn = (p: ProofBlock): Defect[] => [...openDefects(p.defects ?? [], p.tree ?? "", p.children ? p.children.flatMap((c) => c?.candidates ?? []) : p.candidates), ...(p.children ?? []).flatMap((c) => (c ? openIn(c) : []))];
/** Every reviewer finding a stored receipt leaves open, whatever its word is. Pure. */
export function openFindings(receipt: unknown): Defect[] { const p = readProof(receipt); return p ? openIn(p) : openDefects(defectsIn(receipt), treeOf(receipt), []); }
/** Every reviewer finding a stored receipt names as closed, and does not leave open. A receipt that says nothing of a finding closes nothing. Pure. */
export function closedFindings(receipt: unknown): Defect[] {
  const all = (p: ProofBlock): Defect[] => [...(p.defects ?? []), ...(p.children ?? []).flatMap((c) => (c ? all(c) : []))], p = readProof(receipt);
  if (!p) return [];
  const open = openIn(p);
  return all(p).filter((d) => d.closed !== null && !open.some((o) => o.id === d.id || findingKey(o.text) === findingKey(d.text)));
}
/** The findings a stored receipt leaves open, as the next run on the same change starts from them: only an edit made after that receipt's own tree can count as a fix. Pure. */
export const carriedFindings = (receipt: unknown): Defect[] => openFindings(receipt).map((d) => ({ ...d, tree: treeOf(receipt) || d.tree, closed: null }));
/** What a stored receipt reads as now: its own word, except VERIFIED, which is given only when no reviewer finding is open and notCounted is null. `why` names an open finding before any other reason. */
export function readVerdict(receipt: unknown): { verdict: string; why: string | null } {
  const v = (receipt as { verdict?: unknown } | null | undefined)?.verdict, word = typeof v === "string" ? v : "";
  if (word !== "VERIFIED") return { verdict: word, why: null };
  const open = openFindings(receipt);
  if (open.length > 0) return { verdict: "NOT_PROVEN", why: defectWhy(open[0]!) };
  const why = notCounted(receipt);
  return why === null ? { verdict: "VERIFIED", why: null } : { verdict: "NOT_PROVEN", why };
}
/** The record for a receipt. Every part has to stand, and there has to be one. With a ledger, an open reviewer finding keeps it from standing. */
export function proofBlock(facts: Facts, ledger?: { defects: readonly Defect[]; tree: string }): ProofBlock {
  const kept = ledger ? { defects: [...ledger.defects], tree: ledger.tree } : {};
  const open = ledger ? openDefects(ledger.defects, ledger.tree, "children" in facts ? facts.children.flatMap((c) => c?.candidates ?? []) : facts) : [];
  if (!("children" in facts)) {
    const r = proofStands(facts);
    return open.length ? { stands: false, by: null, why: defectWhy(open[0]!), candidates: [...facts], ...kept } : { stands: r.ok, by: r.by, why: r.why, candidates: [...facts], ...kept };
  }
  const children = facts.children.map((c) => (c === null ? null : proofBlock(c.children ? { children: c.children } : c.candidates, c.defects ? { defects: c.defects, tree: c.tree ?? "" } : undefined)));
  const bad = children.findIndex((c) => !c?.stands);
  const why = children.length === 0 ? "there is no part to rest on"
    : bad < 0 ? `each of its ${children.length} part(s) has a check that stands`
    : `part ${bad + 1} of ${children.length}: ${children[bad]?.why ?? NO_RECORD}`;
  return open.length ? { stands: false, by: null, why: defectWhy(open[0]!), candidates: [], children, ...kept } : { stands: children.length > 0 && bad < 0, by: null, why, candidates: [], children, ...kept };
}
/** The only function that returns VERIFIED: `wanted` as it is, except VERIFIED, which is given only when `facts` hold a check that stands, and is `lower` otherwise. */
export function label<W extends string, L extends string = "NOT_PROVEN">(wanted: W, facts: Facts, lower: L = "NOT_PROVEN" as L): Exclude<W, "VERIFIED"> | Verified | L {
  if (wanted !== "VERIFIED") return wanted as Exclude<W, "VERIFIED">;
  return proofBlock(facts).stands ? ("VERIFIED" as Verified) : lower;
}
