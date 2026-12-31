// loki-ts/src/engine10/pr_body.ts -- AI marking and DRAFT helpers (ENGINE.md section 4 "Hard cap"). Pure but for readingInputs, changedRows and undoLine, which read git. prBody renders the pull request: the result block, then everything else folded, each fact once.
import { escapeRegex } from "../util/regex_escape.ts";
import type { Verdict } from "./types.ts";
import { safeGit } from "../util/safe_git.ts";
import { classifyRisk, criticalRules, type DiffFile, diffFilesFromPatch, DOC_FILE, globToRegExp, isGeneratedSource } from "../util/check_result.ts";
import { LOCKFILE_RE } from "../util/lock_ecosystems.ts";
import { isTestFile } from "../util/test_file_text.ts"; import { isManifestPath } from "../supply/supply_guard.ts";
import { plainHold, namesAndMore, noLocalPaths, quoteSafe, resultBlock, type RunResult } from "./hold_labels.ts";
import { applyPrTemplate, type ReceiptProof } from "../util/reviewer_brief.ts";
import { proofCardOf } from "../util/receipt_surface.ts"; import { COULD_NOT_RUN_LEAD } from "./closure.ts";
import { clipWords } from "../util/term_width.ts";
import { closedFindings, openFindings } from "../util/label_gate.ts";
import { maskOutbound } from "../util/redact.ts";
import type { ClosedRow, FindingRow } from "../integrations/adapter.ts";
import { faultDetails, faultDid, faultOf } from "./receipt_story.ts";
// MARK-1 AI marking helpers (aiTrailers, aiMarkerLine) live in util/reviewer_brief.ts, outside the engine10 line budget (D29, D33).
export { aiTrailers, aiMarkerLine, applyPrTemplate, readPrTemplate, receiptProof } from "../util/reviewer_brief.ts";
/** Section 4 PR: "DRAFT when the verdict is not VERIFIED, or when the cap fired." */
export function isDraft(verdict: Verdict, capHit: boolean): boolean { return verdict !== "VERIFIED" || capHit; }
/** One line naming why the PR is a draft; null when it is not a draft. */
export function draftReason(verdict: Verdict, capHit: boolean): string | null {
  if (!isDraft(verdict, capHit)) return null;
  return capHit ? "global cap fired" : `verdict ${verdict}`;
}
// The PR body carries no model-tier line: the product reports Loki's own cost only, never a comparison with another model (the receipt keeps the model).
export interface PrBodySection { name: string; text: string }
export type FileKind = "not_proven" | "protected" | "code" | "test" | "generated" | "moved";
export interface ReadRow { path: string; added: number; deleted: number; why: string; kind: FileKind; from: string | null }
type ReadFiles = readonly { path: string; added: number; deleted: number }[];
export interface ReadFacts { not_proven: readonly string[]; protected: readonly string[]; tests: readonly string[]; generated: readonly string[]; moved?: readonly { path: string; from: string }[] }
/** Whether a line names this path as a whole word. */
export function namesPath(line: string, path: string): boolean {
  return new RegExp(`(^|[^\\w./-])${escapeRegex(path)}(?![\\w/-]|\\.\\w)`).test(line);
}
/** The reading order of a change of `min` files or more: what is not proven, what the repository protects, the other files largest first, then tests, then
 *  files only moved, then generated and lock files. Every file with its reason; empty under `min` files. */
export function readingRows(files: ReadFiles, facts: ReadFacts, min = 4): ReadRow[] {
  if (files.length < min) return [];
  const kinds: FileKind[] = ["not_proven", "protected", "code", "test", "moved", "generated"];
  const why = ["named as not proven", "the repository protects it", "changed code", "a test", "only moved from", "generated or lock file"];
  const moved = new Map((facts.moved ?? []).map((m) => [m.path, m.from]));
  const rank = (f: ReadFiles[number]): number => {
    // a file moved into or out of a protected place is never folded away as only moved
    const names = [f.path, ...(moved.has(f.path) ? [moved.get(f.path)!] : [])];
    if (facts.not_proven.some((l) => names.some((n) => namesPath(l, n)))) return 0;
    if (facts.protected.some((p) => names.some((n) => n === p || n.startsWith(`${p.replace(/\/$/, "")}/`)))) return 1;
    if (moved.has(f.path) && f.added + f.deleted === 0) return 4;
    if (facts.generated.includes(f.path)) return 5;
    return facts.tests.includes(f.path) ? 3 : 2;
  };
  const all = files.map((f) => ({ ...f, rank: rank(f) }));
  all.sort((a, b) => a.rank - b.rank || b.added + b.deleted - (a.added + a.deleted) || a.path.localeCompare(b.path));
  return all.map((f) => {
    const from = moved.get(f.path) ?? null;
    const said = f.rank === 4 ? `${why[4]} ${from}` : from === null ? why[f.rank]! : `${why[f.rank]}, moved from ${from}`;
    return { path: f.path, added: f.added, deleted: f.deleted, why: said, kind: kinds[f.rank]!, from };
  });
}
/** What the reading order is made from, for the pull request text, the run's event and the Hub alike: the diff against the run's base (a rename is one row) and
 *  the rules the repository protects paths by; null when git cannot say. */
export function readingInputs(repoDir: string, base: string, head: string, notProven: readonly string[]): [{ path: string; added: number; deleted: number }[], ReadFacts] | null {
  try {
    const out = safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "-M", "--numstat", "-z", base, head, "--", ".", ":(exclude).loki"]);
    const tokens = out.split("\0"), files: { path: string; added: number; deleted: number }[] = [], moved: { path: string; from: string }[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (!tokens[i]) continue;
      const [added, deleted, ...rest] = tokens[i]!.split("\t");
      let path = rest.join("\t");
      if (!path) { // a rename: the old path and the new one follow
        const from = tokens[++i]!;
        path = tokens[++i]!;
        if (added !== "-") moved.push({ path, from }); // a binary rename may differ in its bytes, so it is never called moved
      }
      files.push({ path, added: Number(added) || 0, deleted: Number(deleted) || 0 });
    }
    const rules = criticalRules(repoDir, base).map((r) => globToRegExp(r.glob)), paths = files.map((f) => f.path);
    return [files, {
      not_proven: notProven,
      protected: [...paths, ...moved.map((m) => m.from)].filter((p) => rules.some((r) => r.test(p))),
      tests: paths.filter((p) => isTestFile(p)),
      generated: paths.filter((p) => LOCKFILE_RE.test(p) || isGeneratedSource(p)),
      moved,
    }];
  } catch {
    return null;
  }
}
export interface ChangedRow { path: string; status: "added" | "modified" | "deleted"; from: string | null }
/** Every path the pull request changes, against the run's base: a rename is one row that keeps the old name. Nothing is left out; null when git cannot say. */
export function changedRows(repoDir: string, base: string, head: string): ChangedRow[] | null {
  try {
    const t = safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "-M", "--name-status", "-z", base, head, "--"]).split("\0"), out: ChangedRow[] = [];
    for (let i = 0; i + 1 < t.length; i++) {
      const kind = t[i]![0], from = kind === "R" || kind === "C" ? t[++i]! : null;
      out.push({ path: t[++i]!, status: kind === "A" || kind === "C" ? "added" : kind === "D" ? "deleted" : "modified", from: kind === "R" ? from : null });
    }
    return out;
  } catch {
    return null;
  }
}
/** "Read in this order": grouped by part when the run built the change in parts and every code file is in exactly one; else the first 12 rows. Text in the
 *  pull request; the receipt never holds it. */
export function readingOrder(files: ReadFiles, facts: ReadFacts, concerns: readonly { name: string; files: readonly string[] }[] = []): PrBodySection | null {
  const rows = readingRows(files, facts);
  if (!rows.length) return null;
  const line = (f: ReadRow, n: number): string => `${n + 1}. ${quoteSafe(f.path)} (+${f.added} -${f.deleted}): ${f.why}`;
  const partsOf = (path: string): number => concerns.filter((c) => c.files.includes(path)).length;
  const parts = concerns.map((c) => ({ name: c.name, rows: rows.filter((r) => c.files.includes(r.path) && partsOf(r.path) === 1) })).filter((c) => c.rows.length);
  const code = rows.filter((r) => r.kind !== "moved" && !facts.tests.includes(r.path) && !facts.generated.includes(r.path));
  if (parts.length >= 2 && code.every((r) => partsOf(r.path) === 1)) {
    let n = 0;
    const lines = [`This change has ${parts.length} parts. Read them in this order.`];
    parts.forEach((c, k) => lines.push(`Part ${k + 1}: ${quoteSafe(c.name)}`, ...c.rows.map((r) => line(r, n++))));
    const shared = rows.filter((r) => partsOf(r.path) !== 1);
    if (shared.length) lines.push("Shared by the parts", ...shared.map((r) => line(r, n++)));
    return { name: "Read in this order", text: lines.join("\n") };
  }
  const lines = rows.slice(0, 12).map(line);
  if (rows.length > 12) lines.push(`and ${rows.length - 12} more`);
  return { name: "Read in this order", text: lines.join("\n") };
}
/** What a manifest publishes under: its name and version; null for one marked as not published, undefined when it could not be read. JSON and TOML manifests, and go.mod. */
function publishedAs(path: string, text: string | null): { name: string; version: string } | null | undefined {
  if (text === null) return undefined;
  try {
    const go = /(^|\/)go\.mod$/.test(path) ? /^module\s+(\S+)/m.exec(text)?.[1] : undefined;
    if (go) return { name: go, version: "" };
    type Obj = Record<string, unknown>;
    const obj = (v: unknown): Obj | null => (v && typeof v === "object" ? v as Obj : null);
    const all = obj(path.endsWith(".json") ? JSON.parse(text) : path.endsWith(".toml") ? Bun.TOML.parse(text) : null);
    if (!all) return undefined;
    const own = path.endsWith(".json") ? all : obj(all["project"]) ?? obj(all["package"]) ?? obj(obj(all["tool"])?.["poetry"]) ?? {};
    if (own["private"] === true || own["publish"] === false) return null;
    const word = (k: string): string => (typeof own[k] === "string" ? own[k] : "");
    return { name: word("name"), version: word("version") };
  } catch { return undefined; }
}
const DELETES_ROWS = /\bDELETE\s+FROM\s+[\w."`[]|\bdelete\s+from\s+[\w."`[\]]+\s+where\b|(?:^\s*|["'`;]\s*)delete\s+from\s+[\w."`[\]]+\s*(?=;|["'`]|$)|\bTRUNCATE\s+TABLE\s+\w/;
/** Whether a plain revert takes the change back, or what it leaves behind: read from the changed lines and the manifests before and after, each point with its
 *  file. It says what was looked for and never that a merge is safe. */
export function undoText(files: readonly DiffFile[], manifest: (path: string, side: "before" | "after") => string | null): string {
  if (files.length === 0) return "";
  const v = (t: string): string => `\`${noLocalPaths(t).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/`/g, "'")}\``; // a code span: nothing in it is a mention or a tag
  const at = (path: string, line: number | null | undefined): string => `${v(path)}${line ? ` (line ${line})` : ""}`;
  const code = files.filter((f) => !isTestFile(f.path) && !DOC_FILE.test(f.path));
  const data: string[] = [], rows: string[] = [], names: string[] = [], unread = code.filter((f) => f.text !== "read").map((f) => at(f.path, null));
  for (const f of code) {
    const risk = classifyRisk([f], {}); // the one reader of stored-data changes; asked per file, so each is named
    if (risk.reasons.some((r) => r.includes("the shape of stored data changes: "))) data.push(at(f.path, risk.look.find((l) => l.why.includes("stored data"))?.line));
    else {
      const i = (f.addedText ?? "").split("\n").findIndex((l) => DELETES_ROWS.test(l) && !/^\s*(\/\/|#|\*|\/\*|--\s|<!--)/.test(l));
      if (i >= 0) rows.push(at(f.path, f.addedAt?.[i]));
    }
    if (!isManifestPath(f.path) || LOCKFILE_RE.test(f.path) || f.status === "deleted") continue;
    const was = f.status === "added" ? { name: "", version: "" } : publishedAs(f.path, manifest(f.path, "before")), now = publishedAs(f.path, manifest(f.path, "after"));
    if (now === null) continue;
    if (!now || was === undefined) { if (/\b(name|version)\b/i.test(`${f.addedText ?? ""}${f.removedText ?? ""}`)) unread.push(`${at(f.path, null)} (its package name and version)`); continue; }
    if (now.name && now.name !== (was?.name ?? "")) names.push(`${at(f.path, null)} names the package ${v(now.name)}${was?.name ? ` (before: ${v(was.name)})` : ""}`);
    else if (now.version && now.version !== (was?.version ?? "")) names.push(`${at(f.path, null)} sets version ${v(now.version)}${was?.version ? ` (before: ${v(was.version)})` : ""}`);
  }
  const left = [
    ...(data.length ? [`- A migration, a schema or SQL changes in ${namesAndMore(data, 4)}. If it has run on a database, put that database back by hand or from a backup.`] : []),
    ...(rows.length ? [`- SQL that deletes stored data is added in ${namesAndMore(rows, 4)}. Rows it has deleted come back only from a backup.`] : []),
    ...(names.length ? [`- ${namesAndMore(names, 4)}. Once that is published, a revert does not take it back.`] : []),
  ];
  const not = unread.length ? ` Loki could not read ${namesAndMore(unread, 4)}, so look there yourself.` : "";
  if (left.length) return `**Undo:** a plain revert brings back the code, but not everything:\n${left.join("\n")}${not ? `\n\n${not.trim()}` : ""}`;
  return `**Undo:** a plain revert brings back the code. Loki found no migration or schema change, no SQL that deletes stored data, and no new name or version in a package.json, composer.json, pyproject.toml, Cargo.toml or go.mod.${not} What the code wrote, sent or deleted while it was live stays that way.`;
}
/** undoText for what the pull request holds: `head` against `base`. */
export function undoLine(repoDir: string, base: string | null, head: string): string {
  const unknown = "**Undo:** not known. Loki could not read the changed lines, so check for migrations and deleted data before you count on a revert.";
  if (base === null) return unknown;
  try {
    const show = (ref: string, path: string): string | null => { try { return safeGit(repoDir, ["show", `${ref}:${path}`]); } catch { return null; } };
    const patch = safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "-U0", base, head, "--", ".", ":(exclude).loki"]);
    return undoText(diffFilesFromPatch(patch, []), (path, side) => show(side === "before" ? base : head, path));
  } catch { return unknown; }
}
/** Said first in the pull request when the repository asks for a sign-off. Loki never signs for a person, whatever their git settings say. */
export const signOffSay = (base: string): string => `This repository asks for a sign-off line on every commit. Loki does not sign for you. Add it with: git rebase --signoff origin/${base} && git push --force-with-lease. The signed record names the commit before the sign-off.`;
/** What holds nothing, for a person: a reviewer's note in its own words, the files outside the request as one line, a known kind in its plain sentence. A
 *  line of the record that has no plain meaning is counted, never printed. */
export function noteLines(rest: readonly string[], more: readonly string[] = []): string[] {
  const outside = rest.filter((l) => l.startsWith("outside stated scope: ")).map((l) => l.slice(22)), unrun = [...new Set(rest.filter((l) => l.startsWith(COULD_NOT_RUN_LEAD)).map((l) => l.slice(COULD_NOT_RUN_LEAD.length)))], out: string[] = unrun.length ? [`Could not run here, and not on the original code either, so nothing was learned from it: ${namesAndMore(unrun, 4)}`] : []; let technical = 0; // a check nobody ran is named, never only counted
  for (const l of rest) {
    if (l.startsWith("outside stated scope: ") || l.startsWith(COULD_NOT_RUN_LEAD)) continue;
    const open = /^a reviewer's finding is open \([^)]*\): ([\s\S]+)$/.exec(l);
    if (open) { const f = faultOf(open[1]!); out.push(`A reviewer found a fault and it is still open: ${f.place ? `${f.place}: ` : ""}${f.first}`); continue; } // it holds the label (util/label_gate.ts); the pull request holds the whole finding (faultSection)
    const note = /^reviewer (?:note|finding)[^:]*: (?:[A-Z]+: )?(.+)$/.exec(l), p = note ? null : plainHold(l, { verdict: null, heldByKinds: [] });
    if (note) out.push(`The reviewer noted: ${clipWords(note[1]!, 200)}`); else if (p && p.kind !== "other" && p.kind !== "disclosure" && p.plain !== p.raw) out.push(p.plain); else technical++;
  }
  const tail = [...(outside.length ? [`${outside.length} changed file${outside.length === 1 ? "" : "s"} the request does not name: ${namesAndMore(outside, 4)}`] : []), ...(technical ? [`${technical} technical note${technical === 1 ? " is" : "s are"} in the signed record`] : [])], body = [...more, ...new Set(out)], room = 12 - tail.length; // the section holds 12 lines: the counts are kept, and what is left out is said
  return [...(body.length > room ? [...body.slice(0, room - 1), `and ${body.length - room + 1} more in the signed record`] : body), ...tail];
}
/** The part of the reviewer section for a receipt that a reviewer's finding holds: what Loki did with each open finding, and the whole finding with its id in a details block. "" when no finding is open. */
export function faultSection(receipt: Record<string, unknown> | null): string {
  return !receipt ? "" : openFindings(receipt).map((d) => [`A reviewer found a fault and it is still open: ${(() => { const f = faultOf(d.text); return quoteSafe(`${f.place ? `${f.place}: ` : ""}${f.first}`); })()}`, faultDid(d), faultDetails({ ...d, text: quoteSafe(d.text), by: quoteSafe(d.by) })].filter(Boolean).join("\n\n")).join("\n\n");
}
/** The open findings of a receipt that name a file and a line, as rows the code host puts at that line. One with no line stays in the pull request text only.
 *  A finding carries no replacement text, so no row offers a fix to apply. Pure; reads the ledger and writes nothing. */
export function findingRows(receipt: Record<string, unknown> | null): FindingRow[] {
  return !receipt ? [] : openFindings(receipt).flatMap((d) => (d.place?.line ? [{ id: d.id, path: d.place.path, line: d.place.line, text: `A reviewer found a fault. It was open when this commit was checked.\n\n${quoteSafe(maskOutbound(d.text))}` }] : []));
}
/** The findings a receipt names as closed, as the reply each one's thread gets. The commit is the one that was checked. */
export function closedFindingRows(receipt: Record<string, unknown> | null): ClosedRow[] {
  const sha = typeof receipt?.["head_sha"] === "string" && /^[0-9a-f]{7,}$/.test(receipt["head_sha"]) ? ` in ${receipt["head_sha"].slice(0, 7)}` : "";
  return !receipt ? [] : closedFindings(receipt).map((d) => ({ id: d.id, text: d.closed?.how === "disproved" ? `Closed${sha}: a later check of this change does not show it.` : `Closed${sha}: a later check of this change no longer finds it.` }));
}
/** "Since the last review": how much of the change was read (the newest review.moved event), what nobody touched, and what the newest review.since event
 *  says; null when the run recorded no earlier review or nothing in it. */
export function sinceSection(events: readonly { type: string; data: Record<string, unknown> }[]): PrBodySection | null {
  const d = events.findLast((e) => e.type === "review.since")?.data, moved = events.findLast((e) => e.type === "review.moved")?.data;
  const texts = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]) : []).filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => quoteSafe(clipWords(maskOutbound(x), 200)));
  const say = typeof moved?.["say"] === "string" && moved["say"] ? [quoteSafe(maskOutbound(moved["say"]))] : [];
  const untouched = texts(moved?.["untouched"]).map((x) => `- Still open, nobody touched its lines since the last review: ${x}`);
  const rows = ([["closed", "Closed"], ["open", "Still open"], ["new", "New"]] as const).flatMap(([key, word]) => texts(d?.[key]).map((x) => `- ${word}: ${x}`));
  const lines = [...say, ...untouched, ...rows];
  return lines.length ? { name: "Since the last review", text: lines.join("\n") } : null;
}
/** "signed" means one thing on every surface: the run's record carries a signature that `loki verify` checks. */
export const signedLine = (runId: string, sha: string | null, signed: boolean | null): string => sha === null ? "This run left no signed record." : `The record of this run is ${signed === false ? "not signed (no signing key was found where it ran)" : "signed"}: sha256:${sha.slice(0, 16)}. Check it with \`loki verify ${runId}\`.`;
/** The tests that fail without the change and pass with it, in one line; "" when that was not shown. */
export function provenByTests(receipt: Record<string, unknown> | null): string {
  const c = proofCardOf(receipt); return c.green ? `Fails without this change and passes with it: ${namesAndMore(c.before.map((b) => `\`${clipWords(b.file, 90)}\``), 3)}` : "";
}
/** The pull request body: warnings a person must see first, the result, the links, then one folded section per topic. With a template of the repository the
 *  sections fill its headings instead. */
export function prBody(i: { result: RunResult; lead: string; links: string; sections: readonly PrBodySection[]; footer: readonly string[]; marker: string | null; template: string | null; proof: ReceiptProof }): string {
  const full = i.sections.filter((x) => x.text.trim() !== ""), fold = (x: PrBodySection): string => `<details><summary>${x.name}</summary>\n\n${x.text.trim().replace(/^## (.*)$/gm, "**$1**")}\n\n</details>`;
  const rest = i.template === null ? full.map(fold).join("\n") : applyPrTemplate(full.map((x) => `## ${x.name}\n${x.text.trim().replace(/^## (.*)$/gm, "**$1**")}\n`).join("\n"), i.template, i.proof);
  return `${i.lead}${[resultBlock(i.result), i.links.trim(), rest.trim(), i.footer.filter(Boolean).join("\n"), i.marker ?? ""].filter(Boolean).join("\n\n")}\n`;
}

/** "Known holes": what the receipt's scan block (supply.holes) says, in plain sentences; "" when the run touched no dependency file and asked about no advisory.
 *  Ids, names and counts only, never advisory text. Every hole is a "group|ecosystem|name|file" string; a person reads the package and the id. */
const holeName = (h: unknown): string => { const p = String(h).split("|"); return p.length >= 3 ? `${p[2]} (${p[0]})` : String(h); };
const holeList = (l: unknown, n = 6): string => { const a = Array.isArray(l) ? l.map(holeName) : []; return namesAndMore(a, n); };
export function holesSection(receipt: Record<string, unknown> | null): string {
  const sup = receipt?.["supply"] as Record<string, unknown> | undefined, b = sup?.["holes"] as Record<string, unknown> | undefined;
  if (!b || typeof b !== "object") return "";
  const n = (k: string): number => (Array.isArray(b[k]) ? (b[k] as unknown[]).length : 0), out: string[] = [];
  const asked = Array.isArray(b["asked"]) ? (b["asked"] as unknown[]).length : 0;
  if (asked) out.push(`The task asked for ${asked} known hole${asked === 1 ? "" : "s"} to be fixed.`);
  if (n("gone")) out.push(`Gone after this change: ${holeList(b["gone"])}.`);
  if (n("stays")) out.push(`Still listed after this change: ${holeList(b["stays"])}.`);
  if (n("came")) out.push(`New with this change: ${holeList(b["came"])}.`);
  if (n("accepted")) out.push(`Known to come with it and accepted beforehand: ${holeList(b["accepted"])}.`);
  if (n("not_listed_before")) out.push(`Not listed before this change, so their absence shows nothing: ${namesAndMore((b["not_listed_before"] as unknown[]).map(String), 6)}.`);
  if (n("unasked")) out.push(`Packages that moved without being asked: ${namesAndMore((b["unasked"] as unknown[]).map(String), 6)}.`);
  if (n("moved_breaking")) out.push(`Moved across a breaking line: ${namesAndMore((b["moved_breaking"] as unknown[]).map(String), 6)}.`);
  if (n("version_down")) out.push(`Went to an older version: ${namesAndMore((b["version_down"] as unknown[]).map(String), 6)}.`);
  const reads = b["reads"] as { head?: { path?: string; state?: string }[] } | undefined, unread = (reads?.head ?? []).filter((r) => r.state !== "read").map((r) => String(r.path));
  if (unread.length) out.push(`Not read in full: ${namesAndMore(unread, 4)}. A hole in these files would not show.`);
  if (b["only_dependency_files"] === false) out.push("Other files changed too, so the scan can lower the label but not raise it.");
  if (typeof b["lowers"] === "string" && b["lowers"] !== "none") out.push(`This lowered the label to ${String(b["lowers"]).replace("_", " ")}${typeof b["why"] === "string" && b["why"] ? `: ${clipWords(String(b["why"]), 200)}` : ""}.`);
  else if (b["stands"] === true) out.push("The scan stands: every asked hole is gone and nothing new came.");
  const how = typeof b["scanner"] === "string" ? `Scanner: ${String(b["scanner"])}${typeof b["source_at"] === "string" && b["source_at"] ? `, advisory data of ${String(b["source_at"]).slice(0, 10)}` : ""}.` : "";
  return [...out, how].filter(Boolean).join("\n");
}
