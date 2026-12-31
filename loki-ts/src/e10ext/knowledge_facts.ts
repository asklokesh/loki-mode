// Committed repository knowledge (ADR-0007 sections 3 to 5): what runs learned, kept in the repository only where a team asks for it.
// New file: no module owns committed facts; repomemory.ts keeps the machine-local card, util/knowledge.ts reads project documents.
// The folder .loki-knowledge/ holds one small Markdown file per thing: checked/ (the harness), notes/ (a session), reviews/ (a person's review); line 1 is that
// word, then `key: value` lines to the first empty line. A run never adds any of it to its change: it lives in a twin on this machine and is laid into the
// checkout untracked. A repository whose loki.yaml says knowledge: {write: true} gets new files as a pull request of its own, opened after the work one.
// Older files under runs/ or directly under .loki-knowledge/ and INDEX.md (`loki knowledge compact`) keep the front matter form with one JSON fact per line and
// are read as before; KNOWLEDGE.md, a page older versions wrote, is not.
// Read path: the default branch at the run's base commit (the merge base with origin/HEAD when there is one), never the working tree or the run branch.
// A fact is kept only if its cited path exists and the cited symbol occurs in that file at that commit. Facts are data: they never change a verdict,
// label, test selection or scope note.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redactSecrets } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";
import { yamlKey } from "../util/yaml_key.ts";
import { knowledgeOn } from "../util/knowledge.ts";
import { cardDir, mergedCard } from "./repomemory.ts";
import { comparisonId } from "../metrics/compare_arms.ts";
import { confirmItem, outsideTextsOf, recordMade, recordUsed, standingOf } from "../util/provenance.ts";
import { learnedHere, loadLessons, recordUse } from "../util/pr_lessons.ts"; // used inside function bodies only
import { withFileLockSync } from "../util/atomic.ts";
import { ownersOf } from "../knowledge/edges.ts";

export const KNOW_DIR = ".loki-knowledge", KNOW_INDEX = ".loki-knowledge/INDEX.md", KNOW_RUNS = ".loki-knowledge/runs", KNOW_MD = ".loki-knowledge/KNOWLEDGE.md", SCHEMA = "loki.knowledge/1";
export const MAX_FILE_BYTES = 65536, MAX_TEXT = 300, MAX_FILES = 500, READ_BUDGET_CHARS = 3000;
export const KINDS = ["test", "setup", "run", "convention", "quirk", "map"] as const;
export const SOURCES = ["code", "issue-text", "external"] as const;
export type Kind = (typeof KINDS)[number]; export type Source = (typeof SOURCES)[number];
export interface Citation { path: string; symbol: string }
/** Who answers for a fact, when to look at it again, and the last day it is given to a run. All optional: none is assumed where none is written down. */
export interface Terms { owner?: string | null; review_by?: string | null; expires?: string | null }
export interface Fact extends Terms { id: string; kind: Kind; scope: string; text: string; citation: Citation; source: Source; supersedes: string[] }
const OWNER_NAME = /^[\w.:/@+-]{1,100}$/;
const dayOk = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
/** Past its last day (UTC). A date that cannot be read counts as past: nobody can say the fact is still in date. No date: not expired. */
export const expired = (expires: string | null | undefined, now: Date = new Date()): boolean => !!expires && (!dayOk(expires) || now.toISOString().slice(0, 10) > expires);
/** Why these values cannot be written down, or null. */
export function termsProblem(t: Terms): string | null {
  if (t.owner && (!OWNER_NAME.test(t.owner) || redactSecrets(t.owner) !== t.owner)) return "owner must be one name, such as @ann or group:payments";
  for (const [k, v] of [["review by", t.review_by], ["expires", t.expires]] as const) if (v && !dayOk(v)) return `${k} must be a date, YYYY-MM-DD`;
  return null;
}
export const termsWords = (t: Terms): string => `${t.owner ? `owner ${t.owner}` : "no owner"}, review by ${t.review_by || "no date"}, expires ${t.expires || "no date"}`;
/** The values that are set, and no key for the others, so a fact without them is written as it always was. */
const termsIn = (t: Terms): Terms => ({ ...(t.owner ? { owner: String(t.owner) } : {}), ...(t.review_by ? { review_by: String(t.review_by) } : {}), ...(t.expires ? { expires: String(t.expires) } : {}) });
/** confirmedBy: "check:<name>" when a check that ran is what the run learned the fact from; it keeps the fact out of the unproven list (util/provenance.ts). */
export type NewFact = Omit<Fact, "id" | "supersedes"> & { supersedes?: string[]; confirmedBy?: string };
export interface Dropped { id: string; file: string; text: string; reason: string }

import { stripInvisible } from "../util/redact.ts"; export { stripInvisible }; // Unicode format and bidirectional controls (ADR trust section): one shared function
const squash = (t: string): string => stripInvisible(t).replace(/\s+/g, " ").trim();
export function factId(f: Pick<NewFact, "kind" | "scope" | "text" | "citation">): string {
  return createHash("sha256").update([f.kind, f.scope, squash(f.text), f.citation.path, f.citation.symbol].join("\0")).digest("hex").slice(0, 12);
}
const HEX12 = /^[0-9a-f]{12}$/, RUN_RE = /^[A-Za-z0-9_.-]{1,80}$/, SHA_OK = /^[0-9a-f]{7,64}$/i;
export const relOk = (p: string): boolean => p !== "" && !/^([/\\~]|[A-Za-z]:)/.test(p) && !p.split("/").some((x) => x === "" || x === "." || x === "..");
const scopeOk = (s: string): boolean => s === "." || relOk(s);

/** Why a fact must not be stored or given to a model (shape, secret, citation form), or null. The citation is checked against a tree separately. */
export function refuseShape(f: NewFact): string | null {
  if (!(KINDS as readonly string[]).includes(f.kind)) return `unknown kind ${JSON.stringify(f.kind)}`;
  if (!(SOURCES as readonly string[]).includes(f.source)) return `unknown source class ${JSON.stringify(f.source)}`;
  if (!scopeOk(f.scope)) return "bad scope (\".\" or a repository-relative directory)";
  const text = squash(String(f.text ?? ""));
  if (!text) return "empty text";
  if (text.length > MAX_TEXT) return `more than ${MAX_TEXT} characters`;
  const c = f.citation as Partial<Citation> | undefined;
  if (!c || typeof c.path !== "string" || typeof c.symbol !== "string" || !c.path || !c.symbol.trim()) return "no file-and-symbol citation";
  if (!relOk(c.path)) return "the cited path is not a repository-relative file";
  if (c.path === KNOW_DIR || c.path.startsWith(`${KNOW_DIR}/`) || c.path.startsWith(".loki/") || c.path.startsWith(".git/")) return "the citation points into Loki's own files";
  if (stripInvisible(c.symbol).trim().length < 3 || c.symbol.length > 120 || /[\r\n]/.test(c.symbol)) return "the cited symbol must be 3 to 120 characters on one line";
  for (const s of [text, c.path, c.symbol]) if (redactSecrets(s) !== s || /\[REDACTED/i.test(s)) return "it looks like a secret";
  if (/(^|[\s"'=:])\/(Users|home|private\/var|var\/folders)\//.test(text)) return "it names a path of this machine";
  const terms = termsProblem(f); if (terms) return terms;
  if (f.supersedes !== undefined && (!Array.isArray(f.supersedes) || f.supersedes.some((x) => !HEX12.test(String(x))))) return "supersedes must list 12 hex fact ids";
  return null;
}
/** The fact cleaned for storage: invisible characters stripped, whitespace collapsed, id computed. */
export const normalize = (f: NewFact): Fact => {
  const g = { kind: f.kind, scope: f.scope, text: squash(f.text), citation: { path: stripInvisible(f.citation.path), symbol: stripInvisible(f.citation.symbol).trim() }, source: f.source };
  return { id: factId(g), ...g, ...termsIn(f), supersedes: [...(f.supersedes ?? [])] };
};

// ---------- git reads (a commit, never the working tree) ----------

const gitOut = (repoDir: string, args: string[]): string | null => { try { return safeGit(repoDir, args, { maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } };
const blobAt = (repoDir: string, ref: string, path: string): string | null => gitOut(repoDir, ["cat-file", "blob", `${ref}:${path}`]);
/** True when the cited path is a file at `ref` (or in the working tree when ref is null) and contains the symbol string (a plain text match). */
export function citationHolds(repoDir: string, ref: string | null, c: Citation): boolean {
  let t: string | null = null;
  if (ref === null) { try { const p = join(repoDir, c.path); if (lstatSync(p).isFile()) t = readFileSync(p, "utf8"); } catch { t = null; } }
  else t = blobAt(repoDir, ref, c.path);
  return t !== null && t.includes(c.symbol);
}
/** The commit knowledge is read from for a run based at baseSha: the merge base with the default branch (origin/HEAD) when the repository has one,
 *  so a fact committed only on the run's own branch is never read; else baseSha itself. Null when baseSha is not a commit. */
export function readRef(repoDir: string, baseSha: string): string | null {
  if (!SHA_OK.test(baseSha)) return null;
  const base = gitOut(repoDir, ["rev-parse", "--verify", "-q", `${baseSha}^{commit}`])?.trim(); if (!base) return null;
  const def = gitOut(repoDir, ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD^{commit}"])?.trim();
  if (!def) return base;
  return gitOut(repoDir, ["merge-base", base, def])?.trim() || base;
}
/** READ PATH (ADR-0007 section 5): the commit the instruction files (CLAUDE.md and AGENTS.md at the root and in the folders on the path to the files a run concerns, .claude/CLAUDE.md, .claude/rules; runner/providers.ts projectGuidanceRead) are read from for a session working in `dir`.
 *  LOKI_E10_BASE_SHA (the worker sets it to the run's base) when that commit is in `dir`'s repository, else HEAD; then readRef, so a continued draft
 *  reads the default branch, never its own run branch, whenever origin/HEAD exists. Null outside a repository or before its first commit: callers
 *  then read the working tree as before. */
export function instructionRef(dir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const b = (env["LOKI_E10_BASE_SHA"] ?? "").trim();
  if (b && SHA_OK.test(b)) { const r = readRef(dir, b); if (r) return r; }
  const head = gitOut(dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])?.trim();
  return head ? readRef(dir, head) : null;
}
/** Regular files (mode 100644 or 100755: never a symlink, submodule or folder) among `specs` at `ref`, paths relative to `dir` (a spec ending in "/"
 *  lists that folder's direct files), text with Unicode format and bidirectional controls stripped. [] when none or git fails. */
export function filesAtRef(dir: string, ref: string, specs: readonly string[]): { path: string; text: string }[] {
  const out = gitOut(dir, ["ls-tree", "-z", ref, "--", ...specs]); if (!out) return [];
  return out.split("\0").flatMap((e) => {
    const m = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(e); if (!m) return [];
    const t = gitOut(dir, ["cat-file", "blob", m[2]!]); return t === null ? [] : [{ path: m[3]!, text: stripInvisible(t) }];
  });
}
function knowEntries(repoDir: string, ref: string): { path: string; blob: string; size: number }[] {
  const out = gitOut(repoDir, ["ls-tree", "-r", "-l", "-z", "--full-tree", ref, "--", `${KNOW_DIR}/`]);
  if (!out) return [];
  return out.split("\0").flatMap((e) => { const m = /^(100644|100755) blob ([0-9a-f]+)\s+(\d+|-)\t(.+)$/.exec(e); return m && m[4] !== KNOW_MD && /^\.loki-knowledge\/(?:runs\/)?[A-Za-z0-9_.-]+\.md$/.test(m[4]!) ? [{ path: m[4]!, blob: m[2]!, size: Number(m[3]) || 0 }] : []; }); // runs/<file> (11.216) and the 11.214.0 flat layout; KNOWLEDGE.md is the generated view, never a fact source
}

// ---------- file format ----------

export interface KnowFile { schema: string; run: string; base: string; visibility: string; facts: Fact[]; bad: string[] }
/** Parses one knowledge file. Every fact line is checked for shape (invisible characters stripped first); a bad line is reported, never fatal. */
export function parseKnowFile(text: string): KnowFile {
  const r: KnowFile = { schema: "", run: "", base: "", visibility: "", facts: [], bad: [] };
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") { r.bad.push("no front matter"); return r; }
  let inFacts = false;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l === "---") return r;
    if (inFacts && /^\s+- /.test(l)) {
      let o: Record<string, unknown>; try { o = JSON.parse(l.replace(/^\s+- /, "")) as Record<string, unknown>; } catch { r.bad.push(`line ${i + 1}: not a JSON fact`); continue; }
      const nf: NewFact = { kind: o["kind"] as Kind, scope: String(o["scope"] ?? "."), text: String(o["text"] ?? ""), citation: (o["citation"] ?? {}) as Citation, source: o["source"] as Source, supersedes: (o["supersedes"] ?? []) as string[], ...termsIn(o as Terms) };
      const why = refuseShape(nf); if (why) { r.bad.push(`line ${i + 1}: ${why}`); continue; }
      r.facts.push(normalize(nf)); continue;
    }
    const m = /^([a-z_]+):\s*(.*)$/.exec(l); if (!m) continue;
    inFacts = m[1] === "facts";
    if (m[1] === "schema") r.schema = m[2]!.trim(); else if (m[1] === "run") r.run = m[2]!.trim(); else if (m[1] === "base") r.base = m[2]!.trim(); else if (m[1] === "visibility") r.visibility = m[2]!.trim();
  }
  r.bad.push("front matter is not closed"); r.facts = []; return r;
}
export function renderKnowFile(h: { run: string; base: string; visibility?: string }, facts: Fact[], title: string): string {
  const fm = ["---", `schema: ${SCHEMA}`, `run: ${h.run}`, `base: ${h.base}`, `visibility: ${h.visibility ?? "repository"}`, "facts:",
    ...facts.map((f) => `  - ${JSON.stringify({ id: f.id, kind: f.kind, scope: f.scope, citation: f.citation, source: f.source, supersedes: f.supersedes, ...termsIn(f), text: f.text })}`), "---"];
  const body = [`# ${title}`, "", "Facts Loki verified about this repository. Each cites a file and a symbol in it; Loki gives a fact to later runs only while that symbol is still in that file on the default branch. Edit or delete a fact in a pull request like any other file. Loki never edits this file again.", "",
    ...facts.map((f) => `- ${f.kind}${f.scope === "." ? "" : ` [${f.scope}]`}: ${f.text} (${f.citation.path}, \`${f.citation.symbol.replace(/`/g, "'")}\`${f.source === "code" ? "" : `, from ${f.source}`})${f.owner || f.review_by || f.expires ? ` [${termsWords(f)}]` : ""}`)];
  return fm.join("\n") + "\n" + body.join("\n") + "\n";
}

// ---------- the read path ----------

/** `expired`: facts that would be kept but for their last day. They are also in `dropped`, never in `kept`, and stay in their files. */
export interface Read { ref: string | null; files: string[]; kept: (Fact & { file: string })[]; expired: (Fact & { file: string })[]; dropped: Dropped[] }
/** Every knowledge file at `ref`; each fact kept only if its shape is valid, it is not superseded, its citation holds at `ref`, and it fits the budget. */
export function readKnowledge(repoDir: string, ref: string | null, budget = READ_BUDGET_CHARS, env: NodeJS.ProcessEnv = process.env): Read {
  const r: Read = { ref, files: [], kept: [], expired: [], dropped: [] };
  if (!ref) return r;
  const all: (Fact & { file: string })[] = [], runOf = new Map<string, string>();
  knowEntries(repoDir, ref).sort((a, b) => (a.path === KNOW_INDEX ? -1 : b.path === KNOW_INDEX ? 1 : a.path < b.path ? -1 : 1)).forEach((e, i) => {
    if (i >= MAX_FILES) { r.dropped.push({ id: "", file: e.path, text: "", reason: `more than ${MAX_FILES} knowledge files; run loki knowledge compact` }); return; }
    if (e.size > MAX_FILE_BYTES) { r.dropped.push({ id: "", file: e.path, text: "", reason: `larger than ${MAX_FILE_BYTES} bytes` }); return; }
    const t = gitOut(repoDir, ["cat-file", "blob", e.blob]); if (t === null) { r.dropped.push({ id: "", file: e.path, text: "", reason: "unreadable" }); return; }
    const p = parseKnowFile(t); r.files.push(e.path); runOf.set(e.path, p.run);
    for (const b of p.bad) r.dropped.push({ id: "", file: e.path, text: "", reason: b });
    for (const f of p.facts) all.push({ ...f, file: e.path });
  });
  const gone = new Set(all.flatMap((f) => f.supersedes)), seen = new Set<string>(), standing = standingOf(repoDir, env);
  let used = 0;
  for (const f of all) {
    if (seen.has(f.id)) continue; seen.add(f.id);
    const drop = (reason: string): void => { r.dropped.push({ id: f.id, file: f.file, text: f.text.slice(0, 80), reason }); };
    if (gone.has(f.id)) { drop("superseded by a later fact"); continue; }
    const fileRun = runOf.get(f.file) ?? "", item = `fact:${f.id}`;
    if (standing.item(item) === "withdrawn" || (fileRun !== "" && standing.run(fileRun) === "not_trusted")) { drop(`withdrawn: run ${fileRun || "that made it"} is marked not trusted`); continue; }
    if (standing.item(item) === "unproven") { drop("unproven: learned in a run that read text from outside the team, and no check or person has confirmed it"); continue; }
    if (!citationHolds(repoDir, ref, f.citation)) { drop(`cited symbol ${JSON.stringify(f.citation.symbol)} is not in ${f.citation.path} at ${ref.slice(0, 12)}`); continue; }
    if (expired(f.expires)) { r.expired.push(f); drop(`expired on ${f.expires}; it stays in ${f.file}`); continue; }
    const size = f.text.length + f.citation.path.length + f.citation.symbol.length + 16;
    if (used + size > budget) { drop(`over the ${budget} character budget`); continue; }
    used += size; r.kept.push(f);
  }
  return r;
}
/** #773 READ RECORD: <runDir>/knowledge-read.json, written when the implement session starts, whether or not the folder held anything, so recorded runs can be
 *  compared with and without it (metrics/compare_arms.ts; the record's run copy carries the file). switch: LOKI_KNOWLEDGE; files: how many files of the
 *  folder the session found in its checkout; comparison_id: LOKI_COMPARE_ID, shared by a with/without pair. Never throws. */
export const READ_RECORD_FILE = "knowledge-read.json";
export function recordKnowledgeRead(runDir: string, files: number, env: NodeJS.ProcessEnv = process.env): void {
  try {
    writeFileSync(join(runDir, READ_RECORD_FILE), `${JSON.stringify({ v: 2, switch: knowledgeOn(env) ? "on" : "off", files, comparison_id: comparisonId(env) })}\n`, "utf8");
  } catch { /* evidence only */ }
}

// ---------- consent and the write ----------

/** Whether this repository asked for what runs learn: loki.yaml (or loki.yml) at the read commit says knowledge: {write: true}, or names the one delivery
 *  there is (delivery: separate-pr) without saying write: false. Off otherwise, and whenever LOKI_KNOWLEDGE is off. */
export function writeConsent(repoDir: string, baseSha: string, env: NodeJS.ProcessEnv = process.env): { on: boolean; ref: string | null } {
  const ref = knowledgeOn(env) ? readRef(repoDir, baseSha) : null, t = ref ? blobAt(repoDir, ref, "loki.yaml") ?? blobAt(repoDir, ref, "loki.yml") : null;
  const key = (k: string): string => (t === null ? "" : yamlKey(t, "knowledge", k) ?? "").trim().toLowerCase();
  return { on: key("write") === "true" || (key("write") === "" && key("delivery") === "separate-pr"), ref };
}
const day = (d: Date): string => d.toISOString().slice(0, 10).replace(/-/g, "");

// ---------- the folder ----------

export const FOLDER_WORDS = ["checked", "note", "review"] as const;
export type FolderWord = (typeof FOLDER_WORDS)[number];
export const FOLDER_CHECKED = ".loki-knowledge/checked", FOLDER_NOTES = ".loki-knowledge/notes", FOLDER_REVIEWS = ".loki-knowledge/reviews";
export interface FolderFile { path: string /* relative to .loki-knowledge/ */; word: FolderWord; subject: string; run: string | null; commit: string | null; restsOn: string[]; old: string | null; by: string | null; owner?: string | null; review_by?: string | null; expires?: string | null; committed: boolean; revision: string; text: string /* "" in a list */ }
export interface FolderApi {
  openFolder(repoDir: string, runId: string, base?: string): { files: number; old: number; dropped: number };
  takeNotes(repoDir: string, runId: string): { taken: string[]; putBack: string[]; masked: number };
  listFolder(repoDir: string): FolderFile[];
  readFolderFile(repoDir: string, path: string): FolderFile | null;
  correctFolderFile(repoDir: string, path: string, text: string, by: string, revision?: string): FolderFile | FolderRefusal;
  deleteFolderFile(repoDir: string, path: string, by: string, revision?: string): { deleted: true } | FolderRefusal;
  moveOver(repoDir: string): { moved: number; from: string[] } | null; // null: already moved
}
type Head = Omit<FolderFile, "path" | "committed" | "revision"> & { symbols: string[] };
type FolderRefusal = { refused: string; code?: "folder_file_changed" };
const FOLDERS = ["checked", "notes", "reviews", "runs"];
const OWN_PATH = /^(checked|notes|reviews)\/[A-Za-z0-9_.-]+\.md$/, ANY_PATH = /^((checked|notes|reviews|runs)\/)?[A-Za-z0-9_.-]+\.md$/;
const HEAD_LINE = /^(subject|run|commit|rests on|symbol|old|by|owner|review by|expires):\s*(.*)$/;
const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");
const mask = (t: string): string => redactSecrets(stripInvisible(t));
const oneLine = (t: string): string => squash(mask(t));
const slug = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-+|-+$/g, "") || "note";
const firstLine = (t: string): string => squash(t.split("\n").find((l) => l.trim() !== "" && !/^\s*(#!|set\s)/.test(l))?.replace(/^\s*#+\s*/, "") ?? "");
const twin = (repoDir: string): string => join(cardDir(repoDir), "folder");
function withFolderLock<T>(repoDir: string, fn: () => T): T {
  const root = twin(repoDir);
  mkdirSync(dirname(root), { recursive: true });
  return withFileLockSync(root, fn);
}
const textOf = (p: string): string | null => {
  try {
    return lstatSync(p).isFile() ? readFileSync(p, "utf8") : null;
  } catch { return null; }
};
const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch { return false; }
};
function refuseLinks(repoDir: string): void {
  for (const d of [KNOW_DIR, ...FOLDERS.map((f) => `${KNOW_DIR}/${f}`)]) if (isLink(join(repoDir, d))) throw new Error(`${d} is a symbolic link`);
}
/** Every entry below `root`, paths relative to it; a symbolic link is listed and never followed. */
function walk(root: string, at = ""): { path: string; dir: boolean; file: boolean }[] {
  let names: string[];
  try {
    if (at === "" && isLink(root)) return [];
    names = readdirSync(join(root, at)).sort();
  } catch { return []; }
  return names.flatMap((n) => {
    const path = at ? `${at}/${n}` : n, st = lstatSync(join(root, path));
    return [{ path, dir: st.isDirectory(), file: st.isFile() }, ...(st.isDirectory() ? walk(root, path) : [])];
  });
}
function putAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
/** Writes `rel` under `root` and never over a file that is there: the next suffix is taken. Returns the name used. */
function putNew(root: string, rel: string, text: string): string {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  const tmp = join(root, `${rel}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  try {
    for (let n = 1; ; n++) {
      const name = n === 1 ? rel : rel.replace(/\.md$/, `-${n}.md`);
      try {
        linkSync(tmp, join(root, name));
        return name;
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
  } finally { rmSync(tmp, { force: true }); }
}
/** The header a person or a session may have typed, and the Markdown after it. Without a closing empty line or with another key, it is all body. */
function splitHead(text: string): { keys: Map<string, string[]>; body: string } {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n"), keys = new Map<string, string[]>();
  if ((FOLDER_WORDS as readonly string[]).includes(lines[0]!.trim().toLowerCase())) lines.shift();
  let i = 0;
  for (; i < lines.length && lines[i]!.trim() !== ""; i++) {
    const m = HEAD_LINE.exec(lines[i]!);
    // "expires: after the migration" in an older note is its text, not a date
    if (!m || ((m[1] === "expires" || m[1] === "review by") && m[2]!.trim() !== "" && !/^\d{4}-/.test(m[2]!.trim()))) return { keys: new Map(), body: lines.join("\n").trim() };
    keys.set(m[1]!, [...(keys.get(m[1]!) ?? []), m[2]!.trim()]);
  }
  return { keys, body: lines.slice(i).join("\n").trim() };
}
function parseHead(text: string): Head {
  const first = text.split("\n", 1)[0]!.trim();
  if (first === "---") {
    const p = parseKnowFile(text);
    return { word: "checked", subject: p.facts[0]?.text ?? p.run, run: p.run || null, commit: p.base || null, restsOn: [...new Set(p.facts.map((f) => f.citation.path))], old: null, by: null, symbols: [], text };
  }
  const { keys, body } = splitHead(text), one = (k: string): string | null => keys.get(k)?.[0] || null;
  const word = (FOLDER_WORDS as readonly string[]).includes(first) ? (first as FolderWord) : "note";
  return { word, subject: one("subject") ?? firstLine(body), run: one("run"), commit: one("commit"), restsOn: (one("rests on") ?? "").split(",").map((x) => x.trim()).filter(relOk), old: one("old"), by: one("by"), symbols: keys.get("symbol") ?? [], owner: one("owner"), review_by: one("review by"), expires: one("expires"), text: body };
}
function renderFile(h: Head): string {
  const line = (k: string, v: string | null): string[] => (v ? [`${k}: ${squash(v)}`] : []);
  return [h.word, `subject: ${squash(h.subject)}`, ...line("run", h.run), ...line("commit", h.commit), ...line("rests on", h.restsOn.join(", ")), ...h.symbols.flatMap((s) => line("symbol", s)), ...line("old", h.old), ...line("by", h.by), ...line("owner", h.owner ?? null), ...line("review by", h.review_by ?? null), ...line("expires", h.expires ?? null), "", h.text, ""].join("\n");
}
const tracked = (repoDir: string): Set<string> => new Set((gitOut(repoDir, ["ls-files", "-z", "--", `${KNOW_DIR}/`]) ?? "").split("\0").filter(Boolean).map((p) => p.slice(KNOW_DIR.length + 1)));
const gitPath = (repoDir: string, name: string): string | null => {
  const p = gitOut(repoDir, ["rev-parse", "--git-path", name])?.trim();
  return p ? resolve(repoDir, p) : null;
};
/** What the last open left in this checkout: `files` are Loki's copies and tracked files (path to sha256), `seen` a person's own untracked files, `run` whose session it was. */
interface Laid { head: string; files: Record<string, string>; seen: string[]; run: string }
function readLaid(repoDir: string): Laid | null {
  try {
    const j = JSON.parse(readFileSync(gitPath(repoDir, "loki-folder-laid")!, "utf8")) as Partial<Laid>;
    return { head: String(j.head ?? ""), files: j.files ?? {}, seen: j.seen ?? [], run: String(j.run ?? "") };
  } catch { return null; }
}
function writeLaid(repoDir: string, l: Laid): void {
  const p = gitPath(repoDir, "loki-folder-laid");
  if (p) putAtomic(p, `${JSON.stringify(l)}\n`);
}
/** INDEX.md, made from the files of the checkout. A tracked index and an older compact one (front matter) are left alone. */
function writeIndex(repoDir: string): void {
  const dir = join(repoDir, KNOW_DIR), at = join(repoDir, KNOW_INDEX), was = textOf(at);
  if (isLink(at) || was?.startsWith("---") || tracked(repoDir).has("INDEX.md")) return;
  const lines = walk(dir).filter((e) => e.file && ANY_PATH.test(e.path) && e.path !== "INDEX.md" && e.path !== "KNOWLEDGE.md").map((e) => {
    const h = parseHead(readFileSync(join(dir, e.path), "utf8"));
    return `- ${e.path} | ${h.word} | ${squash(h.subject)}${h.old ? " | old" : ""}${expired(h.expires) ? " | expired" : ""}`;
  });
  if (lines.length || was !== null) putAtomic(at, lines.map((l) => `${l}\n`).join(""));
}

/** The one copy of what was remembered elsewhere into the folder's twin. Deletes nothing; the marker is written last. */
export function moveOver(repoDir: string): { moved: number; from: string[] } | null {
  return withFolderLock(repoDir, () => moveOverLocked(repoDir));
}
function moveOverLocked(repoDir: string): { moved: number; from: string[] } | null {
  const root = twin(repoDir), marker = join(root, ".moved");
  if (existsSync(marker)) return null;
  let moved = 0;
  const from = new Set<string>();
  const keep = (rel: string, h: Head, source: string): void => {
    if (existsSync(join(root, rel))) return;
    putNew(root, rel, renderFile(h));
    moved++;
    from.add(source);
  };
  const reviews = drawReviews(repoDir, instructionRef(repoDir));
  if (reviews.drawn) {
    moved += reviews.drawn;
    from.add("review notes");
  }
  const memory = join(repoDir, ".loki", "memory");
  for (const sub of ["semantic", "episodic", "skills"]) {
    for (const e of walk(join(memory, sub))) {
      if (!e.file || !e.path.endsWith(".json") || /(^|\/)(index|timeline)\.json$/.test(e.path)) continue;
      const at = join(memory, sub, e.path), name = `${sub}/${e.path}`;
      keep(`notes/${day(lstatSync(at).mtime)}-moved-${slug(name.replace(/\.json$/, ""))}.md`, { word: "note", subject: oneLine(name), run: "moved from .loki/memory", commit: null, restsOn: [], old: null, by: null, symbols: [], text: mask(readFileSync(at, "utf8")).trim() }, `.loki/memory/${sub}`);
    }
  }
  mkdirSync(root, { recursive: true });
  writeFileSync(marker, "", { flag: "wx" });
  return { moved, from: [...from] };
}
/** Lists the folder in the checkout's own exclude file, so git never shows Loki's copies as new files. Intake wrote the line before it recorded the ignore
 *  rules (excludeLokiDir): a line added after that reads as a rule changed during the run and holds the label, so this only covers a checkout intake never saw. */
function hide(repoDir: string): void {
  const exclude = gitPath(repoDir, "info/exclude"), line = `${KNOW_DIR}/`;
  if (!exclude) return;
  const t = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (t.split("\n").includes(line)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${t && !t.endsWith("\n") ? "\n" : ""}${line}\n`);
}
const runIdOf = (runId: string): string => (RUN_RE.test(runId) ? runId : sha256(runId).slice(0, 16));
const tombstone = (repoDir: string, path: string): string => join(twin(repoDir), "deleted", sha256(path));
/** The card's facts as checked/ files of the twin; a checked file the card no longer has goes, one a person deleted is not drawn again. */
function drawChecked(repoDir: string): void {
  const root = twin(repoDir), drawn = new Set<string>();
  for (const f of mergedCard(repoDir).card.facts) {
    if (f.kind === "patch" || f.kind === "red") continue;
    let path = `checked/${f.kind}-${slug(f.key)}.md`;
    if (drawn.has(path)) path = path.replace(/\.md$/, `-${sha256(f.key).slice(0, 6)}.md`);
    drawn.add(path);
    if (existsSync(tombstone(repoDir, path))) continue;
    const text = mask(f.text).trim(), next = renderFile({ word: "checked", subject: oneLine(firstLine(text) || f.key), run: f.run, commit: f.sha, restsOn: [], old: null, by: null, symbols: [], text });
    if (textOf(join(root, path)) !== next) putAtomic(join(root, path), next);
  }
  for (const e of walk(join(root, "checked"))) if (e.file && e.path.endsWith(".md") && !drawn.has(`checked/${e.path}`)) rmSync(join(root, "checked", e.path), { force: true });
}
/** The review notes a person agreed to (learnedHere, at the run's base and never the run's own branch) as reviews/ files of the twin, looked at at every open: one
 *  approved since is added, one taken back, edited or withdrawn goes, one a person deleted or corrected in the folder is left to them. */
function drawReviews(repoDir: string, ref: string | null): { ids: string[]; drawn: number } {
  const root = twin(repoDir), at = join(root, "reviews.json"), { ids } = learnedHere(repoDir, ref), now: Record<string, { id: string; sha: string }> = {};
  let was: typeof now = {}, drawn = 0;
  try {
    was = JSON.parse(textOf(at) ?? "{}") as typeof now;
  } catch { /* drawn again */ }
  for (const l of loadLessons(repoDir).filter((x) => ids.includes(x.id))) {
    const subject = oneLine(l.text), text = mask(l.text).trim(), path = `reviews/${day(new Date(l.learned_at))}-pr${/\d+$/.exec(String(l.source.pr))?.[0] ?? "0"}-${slug(subject)}-${sha256(l.id).slice(0, 6)}.md`;
    now[path] = { id: l.id, sha: sha256(text) };
    if (existsSync(join(root, path)) || existsSync(tombstone(repoDir, path))) continue;
    putAtomic(join(root, path), renderFile({ word: "review", subject, run: null, commit: null, restsOn: l.source.path && relOk(l.source.path) ? [l.source.path] : [], old: null, by: oneLine(l.source.author), symbols: [], text }));
    drawn++;
    // A lesson is a person's text, so no agent made it. Only the links of where it was said are kept.
    recordMade(repoDir, { item: `lesson:${l.id}`, run: /^run:(.+)$/.exec(String(l.source.pr))?.[1] ?? "", agent: null, outside: [l.source.comment_url || l.source.pr_url].filter(Boolean), confirmedBy: "person:agreed" });
  }
  for (const [path, x] of Object.entries(was)) {
    const t = now[path] || !OWN_PATH.test(path) ? null : textOf(join(root, path));
    if (t !== null && sha256(parseHead(t).text) === x.sha) rmSync(join(root, path), { force: true });
  }
  if (JSON.stringify(now) !== JSON.stringify(was)) putAtomic(at, `${JSON.stringify(now)}\n`);
  const past = new Set(Object.entries(now).filter(([p]) => expired(parseHead(textOf(join(root, p)) ?? "").expires)).map(([, x]) => x.id));
  return { ids: ids.filter((x) => !past.has(x)), drawn }; // an expired note is not recorded as given to the run
}
/** Whether a file may be given to run `id`: not one of a run marked not trusted, and not a note of another run that read text from outside the team until a person
 *  has corrected it (util/provenance.ts). The run that wrote a note keeps it. */
const mayGive = (standing: ReturnType<typeof standingOf>, path: string, h: Head, id: string): boolean =>
  !(h.run && standing.run(h.run) === "not_trusted") && (h.word !== "note" || h.run === id || standing.item(`note:${path}`) === "ok");
const told = new Set<string>(); // runs whose use of the folder is in the ledger already
/** Why a file is old at `ref`, and whether it is left out. A commit git does not know gives no old line; a file that rests on nothing is never old. */
function aged(repoDir: string, ref: string, h: Head): { old: string | null; gone: boolean } {
  const has = (spec: string): boolean => gitOut(repoDir, ["cat-file", "-e", spec]) !== null;
  const lost = h.restsOn.find((p) => !has(`${ref}:${p}`));
  if (lost) return { old: `${lost} is gone`, gone: true };
  const known = h.commit && SHA_OK.test(h.commit) && has(`${h.commit}^{commit}`) ? h.commit : null;
  const changed = known ? h.restsOn.find((p) => gitOut(repoDir, ["diff", "--quiet", "--no-ext-diff", known, ref, "--", p]) === null) : undefined;
  if (changed) return { old: `${changed} changed since ${known!.slice(0, 9)}`, gone: false };
  const path = h.restsOn[0], symbol = path ? h.symbols.find((s) => !citationHolds(repoDir, ref, { path, symbol: s })) : undefined;
  return { old: symbol ? `${path} no longer has ${symbol}` : null, gone: false };
}
export function openFolder(repoDir: string, runId: string, base?: string): { files: number; old: number; dropped: number } {
  return knowledgeOn() ? withFolderLock(repoDir, () => openFolderLocked(repoDir, runId, base)) : { files: 0, old: 0, dropped: 0 };
}
function openFolderLocked(repoDir: string, runId: string, base?: string): { files: number; old: number; dropped: number } {
  const out = { files: 0, old: 0, dropped: 0 };
  refuseLinks(repoDir);
  try { moveOverLocked(repoDir); } catch { /* tried again at the next open: the marker is not written */ }
  try { drawChecked(repoDir); } catch { /* no card */ }
  const last = readLaid(repoDir)?.run;
  if (last && last !== runId) {
    try {
      takeNotesLocked(repoDir, last, true); // what a run that was cut short left is stored as its own, never as this run's
    } catch { /* what it left stays where it is */ }
  }
  hide(repoDir);
  const root = twin(repoDir), dir = join(repoDir, KNOW_DIR), inGit = tracked(repoDir), was = readLaid(repoDir);
  const ref = (base && readRef(repoDir, base)) || instructionRef(repoDir);
  let reviews: string[] = [];
  try {
    reviews = drawReviews(repoDir, ref).ids;
  } catch { /* the notes never cost the folder */ }
  const files: Record<string, string> = {}, standing = standingOf(repoDir), id = runIdOf(runId);
  const withhold = (path: string): void => {
    out.dropped++;
    if (!inGit.has(path)) rmSync(join(dir, path), { force: true }); // a copy another run left here, changed or not
  };
  for (const e of walk(root)) {
    if (!e.file || !OWN_PATH.test(e.path)) continue;
    const kept = textOf(join(root, e.path));
    if (kept === null) continue; // deleted in the Hub since the folder was listed
    let text = kept;
    const head = parseHead(text);
    if (!mayGive(standing, e.path, head, id) || expired(head.expires)) {
      withhold(e.path);
      continue;
    }
    if (ref) {
      const h = parseHead(text), a = aged(repoDir, ref, h);
      if (a.old !== h.old) {
        if (textOf(join(root, e.path)) !== kept) continue; // corrected or deleted in the Hub meanwhile: theirs stands, laid in at the next open
        text = renderFile({ ...h, old: a.old });
        putAtomic(join(root, e.path), text);
      }
      if (a.gone) {
        withhold(e.path);
        continue;
      }
      if (a.old) out.old++;
    }
    if (inGit.has(e.path)) continue;
    putAtomic(join(dir, e.path), text);
    files[e.path] = sha256(text);
  }
  for (const [p, hash] of Object.entries(was?.files ?? {})) {
    if (files[p] || inGit.has(p) || !ANY_PATH.test(p) || p === "INDEX.md") continue;
    const now = textOf(join(dir, p));
    if (now !== null && sha256(now) === hash) rmSync(join(dir, p), { force: true });
  }
  if (!told.has(`${repoDir}\0${id}`)) {
    told.add(`${repoDir}\0${id}`);
    try {
      recordUse(repoDir, runId, reviews);
    } catch { /* memory is best-effort */ }
    let facts: string[] = [];
    try {
      facts = readKnowledge(repoDir, ref, Number.MAX_SAFE_INTEGER).kept.map((f) => `fact:${f.id}`); // the committed facts this checkout holds
    } catch { /* memory is best-effort */ }
    recordUsed(repoDir, runId, [...reviews.map((x) => `lesson:${x}`), ...Object.keys(files).filter((p) => p.startsWith("notes/")).map((p) => `note:${p}`), ...facts]);
  }
  writeIndex(repoDir);
  const seen: string[] = [];
  for (const e of walk(dir)) {
    if (e.dir) continue;
    const text = textOf(join(dir, e.path));
    if (text !== null && (inGit.has(e.path) || e.path === "INDEX.md")) files[e.path] = sha256(text);
    else if (!files[e.path] && (inGit.has(e.path) || !/^notes\/[^/]+\.md$/.test(e.path))) seen.push(e.path);
  }
  out.files = Object.keys(files).filter((p) => p !== "INDEX.md").length;
  writeLaid(repoDir, { head: gitOut(repoDir, ["rev-parse", "HEAD"])?.trim() ?? "", files, seen, run: runId });
  return out;
}
const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
/** The CODEOWNERS owner of a cited path, only while those files are as they are at `ref`, so a session cannot name one by editing them. Else no owner. */
function ownerAt(repoDir: string, ref: string | null | undefined, path: string | undefined): string | null {
  if (!ref || !path || CODEOWNERS.some((f) => textOf(join(repoDir, f))?.trim() !== blobAt(repoDir, ref, f)?.trim())) return null;
  return ownersOf(repoDir, path)[0]?.owner ?? null;
}
/** After a session: its new files under notes/ are stored as notes; every other change to the folder is put back. `left`: only the notes, for a run that is
 *  over: what changed since may be a person's. */
export function takeNotes(repoDir: string, runId: string, left = false, agent: string | null = null): { taken: string[]; putBack: string[]; masked: number } {
  return knowledgeOn() ? withFolderLock(repoDir, () => takeNotesLocked(repoDir, runId, left, agent)) : { taken: [], putBack: [], masked: 0 };
}
function takeNotesLocked(repoDir: string, runId: string, left = false, agent: string | null = null): { taken: string[]; putBack: string[]; masked: number } {
  const out = { taken: [] as string[], putBack: [] as string[], masked: 0 };
  const dir = join(repoDir, KNOW_DIR), root = twin(repoDir);
  if (isLink(dir)) throw new Error(`${KNOW_DIR} is a symbolic link`);
  const was = readLaid(repoDir), inGit = tracked(repoDir), seen = new Set(was?.seen ?? []);
  const files: Record<string, string> = { ...(was?.files ?? {}) };
  const id = runIdOf(runId), runDir = join(repoDir, ".loki", "runs", runId);
  const outside = left && !existsSync(runDir) ? [`run ${id}, whose record is gone`] : outsideTextsOf(runDir); // what it read cannot be known: a person looks first
  const mine = new Map<string, string>(walk(join(root, "notes")).filter((e) => e.file && e.path.endsWith(".md")).flatMap((e) => {
    const h = parseHead(readFileSync(join(root, "notes", e.path), "utf8"));
    return h.run === id ? [[sha256(h.text), `notes/${e.path}`] as const] : [];
  }));
  for (const e of walk(dir)) {
    const at = join(dir, e.path);
    if (inGit.has(e.path) || files[e.path] !== undefined || seen.has(e.path)) {
      if (!left && !e.file && files[e.path] !== undefined) {
        rmSync(at, { recursive: true, force: true }); // a link or a folder where a file was; written back below
      }
      continue;
    }
    if (e.dir && !isLink(at) && (FOLDERS.includes(e.path) || [...inGit, ...seen].some((p) => p.startsWith(`${e.path}/`)))) continue;
    if (e.file && /^notes\/[^/]+\.md$/.test(e.path)) {
      const raw = readFileSync(at, "utf8"), { keys, body } = splitHead(raw);
      const text = mask(body).trim(), typed = keys.get("subject")?.[0] ?? firstLine(body), subject = oneLine(typed);
      if (text !== body.trim() || subject !== squash(typed)) out.masked++;
      const restsOn = (keys.get("rests on")?.[0] ?? "").split(",").map((x) => x.trim()).filter((p) => relOk(p) && existsSync(join(repoDir, p)) && mask(p) === p);
      const dated = (k: string): string | null => { const v = keys.get(k)?.[0] ?? ""; return dayOk(v) ? v : null; };
      const next = renderFile({ word: "note", subject, run: id, commit: gitOut(repoDir, ["rev-parse", "HEAD"])?.trim() ?? null, restsOn, old: null, by: null, symbols: [], owner: ownerAt(repoDir, was?.head, restsOn[0]), review_by: dated("review by"), expires: dated("expires"), text });
      const had = mine.get(sha256(text)), name = had ?? putNew(root, `notes/${day(new Date())}-${id}-${slug(subject)}.md`, next);
      recordMade(repoDir, { item: `note:${name}`, run: runId, agent, outside }); // also for one stored before a stop: its line may be missing
      mine.set(sha256(text), name);
      const stored = textOf(join(root, name)) ?? next;
      rmSync(at, { force: true });
      putAtomic(join(dir, name), stored);
      files[name] = sha256(stored);
      out.taken.push(name);
      continue;
    }
    if (left || !was || (!existsSync(at) && !isLink(at))) continue; // without a record of the open nothing is removed
    rmSync(at, { recursive: true, force: true });
    out.putBack.push(e.path);
  }
  for (const [p, hash] of Object.entries(left ? {} : was?.files ?? {})) {
    if (!ANY_PATH.test(p)) continue;
    const now = textOf(join(dir, p));
    if (now !== null && sha256(now) === hash) continue;
    if (p === "INDEX.md" && !inGit.has(p)) {
      out.putBack.push(p);
      rmSync(join(dir, p), { force: true }); // made again below
      continue;
    }
    const back = blobAt(repoDir, was!.head, `${KNOW_DIR}/${p}`) ?? textOf(join(root, p));
    if (back === null) {
      rmSync(join(dir, p), { force: true });
      delete files[p];
    } else {
      putAtomic(join(dir, p), back);
      files[p] = sha256(back);
    }
    if (back !== null || now !== null) out.putBack.push(p);
  }
  if (out.taken.length) hide(repoDir);
  writeIndex(repoDir);
  const index = textOf(join(repoDir, KNOW_INDEX));
  if (index !== null) files["INDEX.md"] = sha256(index);
  if (was) writeLaid(repoDir, { ...was, files });
  return out;
}
export function listFolder(repoDir: string): FolderFile[] {
  const root = twin(repoDir), inGit = tracked(repoDir), paths = new Set([...walk(root).filter((e) => e.file && OWN_PATH.test(e.path)).map((e) => e.path), ...inGit]);
  return [...paths].sort().flatMap((p) => {
    const f = readFolderFile(repoDir, p);
    return f ? [{ ...f, text: "" }] : [];
  });
}
export function readFolderFile(repoDir: string, path: string): FolderFile | null {
  if (!relOk(path) || !ANY_PATH.test(path) || path === "INDEX.md" || path === "KNOWLEDGE.md") return null;
  const committed = tracked(repoDir).has(path), root = committed ? join(repoDir, KNOW_DIR) : twin(repoDir);
  if (isLink(root) || isLink(dirname(join(root, path)))) return null;
  const file = folderSnapshot(root, path);
  if (!file) return null;
  const { symbols: _, ...h } = parseHead(stripInvisible(file.text));
  return { path, ...h, committed, revision: file.revision };
}
function folderSnapshot(root: string, path: string): { text: string; revision: string } | null {
  const at = join(root, path);
  if (isLink(root) || isLink(dirname(at))) return null;
  let fd: number | undefined;
  try {
    fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) return null;
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || after.size !== BigInt(bytes.length)) return null;
    const identity = [root, path, after.dev, after.ino, after.ctimeNs, after.mtimeNs].join("\0");
    return { text: bytes.toString("utf8"), revision: createHash("sha256").update(identity + "\0").update(bytes).digest("hex") };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
const NOT_OURS = "This path is not a file of the folder", NO_FILE = "No such file in the folder", IN_REPO = "In the repository: change it in a pull request";
function changeSource(repoDir: string, path: string, revision?: string): { text: string } | FolderRefusal {
  if (tracked(repoDir).has(path)) return { refused: IN_REPO };
  if (!relOk(path) || !OWN_PATH.test(path)) return { refused: NOT_OURS };
  const source = folderSnapshot(twin(repoDir), path);
  if (revision !== undefined && source?.revision !== revision)
    return { refused: "This file changed or was removed. Reopen it before making a change.", code: "folder_file_changed" };
  return source ?? { refused: NO_FILE };
}
/** Brings a checkout that holds a copy of `path` in line with the twin: `to` is the file that stands for it now, null when none does. */
function relay(repoDir: string, path: string, to: string | null): void {
  const dir = join(repoDir, KNOW_DIR);
  if (isLink(dir) || isLink(dirname(join(dir, path))) || textOf(join(dir, path)) === null) return;
  const was = readLaid(repoDir);
  rmSync(join(dir, path), { force: true });
  if (was) delete was.files[path];
  const text = to ? textOf(join(twin(repoDir), to)) : null;
  if (to && text !== null) {
    putAtomic(join(dir, to), text);
    if (was) was.files[to] = sha256(text);
  }
  writeIndex(repoDir);
  const index = textOf(join(repoDir, KNOW_INDEX));
  if (was && index !== null) was.files["INDEX.md"] = sha256(index);
  if (was) writeLaid(repoDir, was);
}
export function correctFolderFile(repoDir: string, path: string, text: string, by: string, revision?: string): FolderFile | FolderRefusal {
  return withFolderLock(repoDir, () => correctLocked(repoDir, path, text, by, revision));
}
function correctLocked(repoDir: string, path: string, text: string, by: string, revision?: string): FolderFile | FolderRefusal {
  const source = changeSource(repoDir, path, revision);
  if ("refused" in source) return source;
  const root = twin(repoDir), was = parseHead(source.text), typed = splitHead(text);
  const set = (k: string, old: string | null | undefined): string | null => (typed.keys.has(k) ? typed.keys.get(k)![0] || null : old ?? null);
  const h: Head = { ...was, owner: set("owner", was.owner), review_by: set("review by", was.review_by), expires: set("expires", was.expires) };
  const problem = termsProblem({ owner: typed.keys.get("owner")?.[0], review_by: typed.keys.get("review by")?.[0], expires: typed.keys.get("expires")?.[0] });
  if (problem) return { refused: problem };
  const body = mask(typed.body).trim(), person = oneLine(by);
  let to = path;
  if (h.word === "checked") {
    const subject = oneLine(firstLine(body) || h.subject);
    to = putNew(root, `reviews/${day(new Date())}-corrected-${slug(subject)}.md`, renderFile({ ...h, word: "review", subject, old: null, by: person, symbols: [], text: body }));
    putAtomic(tombstone(repoDir, path), "");
    rmSync(join(root, path), { force: true });
  } else {
    putAtomic(join(root, path), renderFile({ ...h, by: person, text: body }));
    if (h.word === "note") confirmItem(repoDir, `note:${path}`, `person:${person}`);
  }
  relay(repoDir, path, to);
  return readFolderFile(repoDir, to) ?? { refused: NO_FILE };
}
export function deleteFolderFile(repoDir: string, path: string, _by: string, revision?: string): { deleted: true } | FolderRefusal {
  return withFolderLock(repoDir, () => {
    const source = changeSource(repoDir, path, revision);
    if ("refused" in source) return source;
    if (!path.startsWith("notes/")) putAtomic(tombstone(repoDir, path), "");
    rmSync(join(twin(repoDir), path), { force: true });
    relay(repoDir, path, null);
    return { deleted: true };
  });
}

// ---------- a run's checked files ----------

/** Writes one checked/ file per new fact under `dir`. Each fact must pass the shape check, cite a file and symbol that holds
 *  in the working tree (head) or at the read commit (base), and not be one the read commit already carries. `external` facts are refused: their
 *  audience is not known, so they stay in the machine record (no write-down). Never touches another file. Never throws. */
export function writeRunFolder(repoDir: string, ref: string, runId: string, add: NewFact[], dir: string, now: Date = new Date(), opts: { runDir?: string; env?: NodeJS.ProcessEnv; agent?: string | null } = {}): { files: string[]; known: number; refused: { text: string; reason: string }[] } {
  const refused: { text: string; reason: string }[] = [], files: string[] = [];
  let count = 0;
  try {
    const had = readKnowledge(repoDir, ref, Number.MAX_SAFE_INTEGER), known = new Set([...had.kept, ...had.expired].map((f) => f.id)), outside = opts.runDir ? outsideTextsOf(opts.runDir) : [];
    count = known.size;
    const run = RUN_RE.test(runId) ? runId : "run";
    for (const f of add) {
      const why = refuseShape(f) ?? (f.source === "external" ? "an external fact's audience is not known (kept on this machine only)" : null);
      if (why) {
        refused.push({ text: String(f.text).slice(0, 80), reason: why });
        continue;
      }
      const n = normalize(f);
      if (!citationHolds(repoDir, null, n.citation) && !citationHolds(repoDir, ref, n.citation)) {
        refused.push({ text: n.text.slice(0, 80), reason: `cited symbol not in ${n.citation.path} at base or head` });
        continue;
      }
      if (known.has(n.id)) continue;
      known.add(n.id);
      let rel = `${FOLDER_CHECKED}/${n.kind}-${slug(n.text)}.md`;
      const held = (p: string): Head | null => {
        const t = textOf(join(dir, p)) ?? blobAt(repoDir, ref, p);
        return t === null ? null : parseHead(t);
      };
      const same = (h: Head): boolean => h.text === n.text && h.symbols[0] === n.citation.symbol && h.restsOn[0] === n.citation.path;
      let other = held(rel);
      if (other && !same(other)) {
        rel = rel.replace(/\.md$/, `-${n.id.slice(0, 6)}.md`);
        other = held(rel);
      }
      if (other) continue;
      putAtomic(join(dir, rel), renderFile({ word: "checked", subject: n.text, run, commit: ref, restsOn: [n.citation.path], old: null, by: null, symbols: [n.citation.symbol], owner: n.owner ?? ownerAt(repoDir, ref, n.citation.path), review_by: n.review_by, expires: n.expires, text: n.text }));
      files.push(rel);
      recordMade(repoDir, { item: `fact:${n.id}`, run: runId, agent: opts.agent ?? null, outside, ...(f.confirmedBy ? { confirmedBy: f.confirmedBy } : {}) }, opts.env ?? process.env);
    }
  } catch (e) { refused.push({ text: "", reason: `write failed: ${String((e as Error)?.message ?? e).slice(0, 120)}` }); }
  return { files, known: count, refused };
}

// ---------- what a run learned ----------

const MANIFESTS: { file: string; tools: RegExp }[] = [{ file: "Makefile", tools: /^make$/ }, { file: "justfile", tools: /^just$/ }, { file: "pyproject.toml", tools: /^(pytest|tox|nox|hatch|poetry|uv|python3?)$/ }, { file: "pytest.ini", tools: /^(pytest|python3?)$/ }, { file: "tox.ini", tools: /^(pytest|tox|python3?)$/ }, { file: "setup.cfg", tools: /^(pytest|python3?)$/ }, { file: "Cargo.toml", tools: /^cargo$/ }, { file: "go.mod", tools: /^go$/ }];
/** A file and symbol that define a test command, read from the working tree or the read commit: a package.json script for npm/pnpm/yarn/bun,
 *  a Makefile or justfile target, else the runner's manifest with the runner's name or its first section. Null when nothing can be cited. */
export function citeCommand(repoDir: string, ref: string, cmd: string, cwd = "."): Citation | null {
  const w = squash(cmd).split(" ").filter((x) => !/^[A-Z_]+=/.test(x)); if (!w.length) return null;
  const at = cwd === "." || cwd === "" ? "" : relOk(cwd) ? `${cwd}/` : null; if (at === null) return null; // a package root's own manifest (project model cwd)
  const has = (c: Citation): boolean => { c.path = at + c.path; return citationHolds(repoDir, null, c) || citationHolds(repoDir, ref, c); };
  const tool = w[0]!.replace(/^.*\//, "");
  if (/^(npm|pnpm|yarn|bun)$/.test(tool)) {
    const name = w[1] === "run" || w[1] === "run-script" ? w[2] : w[1];
    if (name && /^[A-Za-z0-9:_.-]+$/.test(name)) { const c = { path: "package.json", symbol: `"${name}":` }; if (has(c)) return c; const c2 = { path: "package.json", symbol: `"${name}"` }; if (has(c2)) return c2; }
    if (tool === "bun" && name === "test") { const c = { path: "bunfig.toml", symbol: "[test]" }; if (has(c)) return c; } // bun's own runner: its config section
    return null;
  }
  if ((tool === "make" || tool === "just") && w[1] && /^[A-Za-z0-9_.-]+$/.test(w[1])) { const c = { path: tool === "make" ? "Makefile" : "justfile", symbol: `${w[1]}:` }; return has(c) ? c : null; }
  for (const m of MANIFESTS) if (m.tools.test(tool)) for (const sym of [tool === "python" || tool === "python3" ? "pytest" : tool, tool === "go" ? "module " : tool === "cargo" ? "[package]" : m.file === "pyproject.toml" ? "[project]" : ""]) { const c = { path: m.file, symbol: sym }; if (sym.length >= 3 && has(c)) return c; }
  return null;
}
/** A file and symbol a sentence names: a repository path it mentions that exists, and an identifier of 4 or more characters from the sentence that
 *  occurs in that file. Null when the sentence names no such pair. */
export function citeText(repoDir: string, ref: string, text: string): Citation | null {
  const paths = [...new Set(text.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]+/g) ?? [])].filter(relOk);
  const idents = [...new Set(text.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? [])];
  for (const p of paths) for (const s of idents) { if (p.includes(s)) continue; const c = { path: p, symbol: s }; if (citationHolds(repoDir, null, c) || citationHolds(repoDir, ref, c)) return c; }
  return null;
}
/** The facts a run can cite, at the commit stage: each full-suite command its final verify passed (kind test), and the quirk and setup facts of the
 *  machine card (repomemory.ts) whose sentence names a file and a symbol in it. All are code facts. What cannot be cited stays in the machine card. */
export function learnedFacts(repoDir: string, ref: string, checks: { name?: unknown; cmd?: unknown; result?: unknown }[]): { facts: NewFact[]; uncited: number } {
  const out: NewFact[] = []; let uncited = 0;
  for (const c of checks) {
    if (c.result !== "pass" || !/^full suite/.test(String(c.name ?? "")) || typeof c.cmd !== "string" || !squash(c.cmd)) continue;
    const cite = citeCommand(repoDir, ref, c.cmd); if (!cite) { uncited++; continue; }
    out.push({ kind: "test", scope: ".", text: `The full test suite runs with: ${squash(c.cmd)}`, citation: cite, source: "code", confirmedBy: `check:${squash(String(c.name)).slice(0, 80)}` });
  }
  try {
    for (const f of mergedCard(repoDir).card.facts) {
      if (f.kind === "setup") { const s = setupStepFacts(repoDir, ref, f.text); out.push(...s.facts); uncited += s.uncited; continue; } // #796: steps, never the whole script on one line
      if (f.kind !== "quirk") continue;
      const cite = citeText(repoDir, ref, f.text); if (!cite) { uncited++; continue; }
      out.push({ kind: "quirk", scope: ".", text: squash(f.text).slice(0, MAX_TEXT), citation: cite, source: "code" });
    }
  } catch { /* no card */ }
  return { facts: out, uncited };
}
/** #796 SETUP STEPS: the machine card's setup is a whole bash script (often Loki's own proof harness). Only the lines a person would run to set the
 *  repository up become facts, one "Setup step N" each, in order, with the folder they run in: comments, the shebang, `set`, assignments and exports,
 *  shell control words, function definitions with their bodies, heredoc bodies, Loki's own helpers (loki_*), and harness plumbing (mkdir, source,
 *  exec, echo, cat, rm, kill, trap, tests with [ ], anything touching $WORK) are left out; a standalone `cd "$REPO/dir"` sets the folder for the next
 *  lines; redirections and `|| ...` tails are cut. A step is kept only when it can be cited to the repository (citeStep), at most MAX_SETUP_STEPS. */
export const MAX_SETUP_STEPS = 8;
const ROOT_VAR = /^"?\$\{?(?:LOKI_REPO_ROOT|REPO|LOKI_REPO|ROOT)\}?\/?/;
const PLUMBING = /^(mkdir|source|\.|exec|echo|printf|cat|rm|kill|pkill|trap|local|return|exit|wait|sleep|test|\[\[?|:|true|false|shift|unset|read|declare|readonly|loki_[A-Za-z_]+|chk)(\s|$)/;
/** The folder a `cd` target names, relative to the repository root, or null when it is outside it or not a literal path. */
function cdTarget(arg: string): string | null {
  const a = arg.trim().replace(/^"|"$/g, "");
  if (ROOT_VAR.test(`"${a}"`) || ROOT_VAR.test(a)) { const rest = a.replace(/^\$\{?(?:LOKI_REPO_ROOT|REPO|LOKI_REPO|ROOT)\}?\/?/, "").replace(/\/+$/, ""); return rest === "" ? "." : relOk(rest) ? rest : null; }
  if (a === "." ) return ".";
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(a) && relOk(a.replace(/\/+$/, "")) ? a.replace(/\/+$/, "") : null;
}
export function setupSteps(script: string): { line: string; cwd: string }[] {
  const out: { line: string; cwd: string }[] = [];
  let cwd = ".", heredoc: string | null = null, fnDepth = 0;
  for (const raw of stripInvisible(script).split(/\r?\n/)) {
    if (heredoc !== null) { if (raw.trim() === heredoc) heredoc = null; continue; }
    const hd = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(raw); if (hd) { heredoc = hd[1]!; continue; }
    let l = raw.trim().replace(/\s+#.*$/, "").trim();
    if (fnDepth > 0) { fnDepth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*\(\)\s*\{?/.test(l) || /^function\s/.test(l)) { const d = (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length; if (d > 0) fnDepth = d; continue; }
    l = l.replace(/\s*\|\|\s*(\{.*\}|.*)$/, "").replace(/\s+\d?>>?\s*\S+(\s+2>&1)?/g, "").replace(/\s+2>&1/g, "").replace(/\s*;\s*$/, "").trim();
    if (!l || l.startsWith("#") || /^set\s+[-+]/.test(l) || /^(export\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(l)) continue;
    if (/^(if|then|fi|for|do|done|else|elif|esac|case|while|until|[{}]|\(|\))(\s|$)/.test(l) || PLUMBING.test(l) || /\$\{?WORK\b/.test(l) || l.length > MAX_TEXT - 40) continue;
    const cd = /^cd\s+(\S+)$/.exec(l); if (cd) { const t = cdTarget(cd[1]!); if (t !== null) cwd = t; continue; }
    if (!out.some((x) => x.line === l && x.cwd === cwd)) out.push({ line: l, cwd });
  }
  return out;
}
/** A step's citation, in the folder it runs in: each part of a `a && b` chain in turn, after any `cd <dir>` part before it (`cd backend && npm ci`
 *  cites backend/package.json); an install cites the manifest it installs from; a command a manifest script runs word for word cites that script
 *  (`node_modules/.bin/tsx src/migrations/run.ts` cites "tsx src/migrations/run.ts" in the folder's package.json); else a repository file the line
 *  names (relative to the folder) with an identifier of the line that occurs in it. */
export function citeStep(repoDir: string, ref: string, step: string, at = "."): Citation | null {
  let cwd = at;
  const holds = (c: Citation): boolean => citationHolds(repoDir, null, c) || citationHolds(repoDir, ref, c);
  for (const part of step.split("&&").map((x) => x.trim())) {
    const cd = /^cd\s+(\S+)$/.exec(part);
    if (cd) { const t = cdTarget(cd[1]!); if (t !== null) cwd = t === "." ? "." : cwd === "." || ROOT_VAR.test(cd[1]!) ? t : `${cwd}/${t}`; continue; }
    const c = citeCommand(repoDir, ref, part, cwd); if (c) return c;
    if (/^(npm (ci|install|i)|pnpm (i|install)|yarn( install)?|bun install)(\s|$)/.test(part)) { // an install names no script: cite the manifest it installs from
      const m = { path: cwd === "." ? "package.json" : `${cwd}/package.json`, symbol: '"name"' }; if (holds(m)) return m;
    }
  }
  const bare = step.replace(/^(\.\/)?node_modules\/\.bin\//, "").replace(/^npx\s+(--no-install\s+)?/, "").trim(); // the same command as a manifest script runs it
  if (bare.length >= 3 && bare.length <= 120) { const m = { path: cwd === "." ? "package.json" : `${cwd}/package.json`, symbol: `"${bare}"` }; if (holds(m)) return m; }
  const idents = [...new Set(step.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? [])];
  for (const p of [...new Set(step.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]+/g) ?? [])]) {
    const path = cwd === "." ? p : `${cwd}/${p}`; if (!relOk(path) || path.includes("node_modules/")) continue;
    for (const sym of idents) { if (p.includes(sym)) continue; const c = { path, symbol: sym }; if (holds(c)) return c; }
  }
  return null;
}
export function setupStepFacts(repoDir: string, ref: string, script: string): { facts: NewFact[]; uncited: number } {
  const facts: NewFact[] = []; let uncited = 0;
  for (const s of setupSteps(script)) {
    if (facts.length >= MAX_SETUP_STEPS) break;
    const cite = citeStep(repoDir, ref, s.line, s.cwd); if (!cite) { uncited++; continue; }
    facts.push({ kind: "setup", scope: ".", text: `Setup step ${facts.length + 1}: ${squash(s.line)}${s.cwd === "." ? "" : ` (in ${s.cwd})`}`.slice(0, MAX_TEXT), citation: cite, source: "code" });
  }
  return { facts, uncited };
}
// ---------- delivery: a pull request of its own ----------

type KnowledgePushed = { ok: true; url: string } | { ok: false; reason: string };
/** base: the commit the branch was made from, so the push can scan what the file adds. */
export type KnowledgePush = (branch: string, title: string, bodyFile: string, base: string) => KnowledgePushed | Promise<KnowledgePushed>;
/** After the work pull request exists, in a repository that asked for it (writeConsent): new checked files (the checks the receipt says passed and the machine
 *  card's setup and quirk facts) and this run's notes, when the run read no outside text, are committed alone on loki/knowledge-<run id>, made from the run's
 *  base commit with git plumbing (no checkout, the working tree is never written), and opened as their own pull request through the same push child and checks as
 *  the work. Returns one line for the run's output, or null when nobody asked or nothing new was learned. Never throws: a failure never fails the run. */
export async function deliverSeparateKnowledge(a: { repoDir: string; runDir: string; runId: string; workPrUrl: string; push: KnowledgePush; agent?: string | null }): Promise<string | null> {
  const out = join(a.runDir, "knowledge-pr"), sep = { paths: [] as string[], saved: join(out, KNOW_DIR), base: "" };
  try {
    const rec = JSON.parse(readFileSync(join(a.runDir, "receipt.json"), "utf8")) as { base_sha?: unknown; checks?: unknown }, base = String(rec.base_sha ?? "");
    const c = /^[0-9a-f]{40,64}$/.test(base) ? writeConsent(a.repoDir, base) : null;
    if (!c?.on || !c.ref) return null;
    rmSync(sep.saved, { recursive: true, force: true }); // a pr stage run again writes its files again: one left by the first would read as already known
    const paths = writeRunFolder(a.repoDir, c.ref, a.runId, learnedFacts(a.repoDir, c.ref, Array.isArray(rec.checks) ? rec.checks as { name?: unknown }[] : []).facts, out, undefined, { runDir: a.runDir, agent: a.agent ?? null }).files;
    if (!outsideTextsOf(a.runDir).length) {
      const root = twin(a.repoDir);
      for (const e of walk(join(root, "notes"))) {
        if (!e.file || !e.path.endsWith(".md")) continue;
        const t = readFileSync(join(root, "notes", e.path), "utf8");
        if (parseHead(t).run !== a.runId) continue;
        putAtomic(join(out, FOLDER_NOTES, e.path), t);
        paths.push(`${FOLDER_NOTES}/${e.path}`);
      }
    }
    sep.paths = paths.filter((p) => gitOut(a.repoDir, ["cat-file", "-e", `${base}:${p}`]) === null);
    if (!sep.paths.length) return null;
    sep.base = base;
  } catch { return null; }
  const fail = (why: string): string => `loki: the knowledge pull request was not opened (${why}); the file is kept at ${sep.saved}`;
  try {
    if (!RUN_RE.test(a.runId)) return fail("the run id is not a plain run id");
    const index = join(out, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
    const git = (args: string[]): string => { const r = spawnSync("git", ["-C", a.repoDir, "-c", "core.hooksPath=/dev/null", ...args], { env, encoding: "utf8", timeout: 30_000 }); if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr ?? "").trim().split("\n").pop() ?? r.status}`); return (r.stdout ?? "").trim(); };
    rmSync(index, { force: true });
    git(["read-tree", sep.base]);
    for (const p of sep.paths) git(["update-index", "--add", "--cacheinfo", `100644,${git(["hash-object", "-w", "--no-filters", join(out, p)])},${p}`]);
    const tree = git(["write-tree"]); rmSync(index, { force: true });
    const unset = (k: string): boolean => { try { return git(["config", k]) === ""; } catch { return true; } };
    const ident = [...(unset("user.name") ? ["-c", "user.name=Loki"] : []), ...(unset("user.email") ? ["-c", "user.email=loki@autonomi.dev"] : [])];
    const commit = git([...ident, "commit-tree", tree, "-p", sep.base, "-m", `Loki knowledge from run ${a.runId}`, "-m", `Loki-Run: ${a.runId}`]);
    const branch = `loki/knowledge-${a.runId}`, have = ((): string => { try { return git(["rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`]); } catch { return ""; } })();
    const same = have !== "" && ((): boolean => { try { return git(["rev-parse", `${have}^{tree}`]) === tree && git(["rev-parse", `${have}^`]) === sep.base; } catch { return false; } })();
    if (!same) git(["update-ref", `refs/heads/${branch}`, commit]); // a replayed pr stage keeps the commit it already made, so its push stays the same
    const body = join(out, "body.md");
    writeFileSync(body, `What Loki learned in run ${a.runId}, kept apart from the work so it can be reviewed on its own. It adds ${sep.paths.length} files under ${KNOW_DIR}/.\n\nThe work pull request: ${a.workPrUrl}\n`, "utf8");
    const r = await a.push(branch, `Loki knowledge from run ${a.runId}`, body, sep.base);
    return r.ok ? `loki: opened the knowledge pull request ${r.url} (branch ${branch})` : fail(r.reason.split("\n")[0]!.slice(0, 200));
  } catch (e) { return fail(String((e as Error)?.message ?? e).slice(0, 200)); }
}

// A run writes nothing of Loki's into the change, so nothing is added before the commit, named in the pull request or exempt from its scope. These go with
// their last callers: machine.ts, stages/pr.ts, e10ext/scope.ts and features/self_review.ts.
export const pointerEdit = (_repoDir: string, _runDir: string, _f: string): boolean => false;

// ---------- loki knowledge compact | show ----------

/** `loki knowledge compact`: folds every code and external fact of the knowledge files at `ref` into INDEX.md and deletes the run files it folded,
 *  in the working tree (one change for a person to commit). A file holding an issue-text fact is never folded or deleted: issue-text facts are
 *  never compacted. Lossless: what readKnowledge keeps afterwards equals what it kept before. */
export function compactKnowledge(repoDir: string, ref: string): { folded: number; removed: string[]; kept: string[] } {
  const by = new Map<string, Fact>(), removed: string[] = [], kept: string[] = [];
  for (const e of knowEntries(repoDir, ref).sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const t = gitOut(repoDir, ["cat-file", "blob", e.blob]); if (t === null) { kept.push(e.path); continue; }
    const p = parseKnowFile(t);
    if (e.path !== KNOW_INDEX && (p.bad.length || p.facts.some((f) => f.source === "issue-text"))) { kept.push(e.path); continue; }
    for (const f of p.facts) if (!by.has(f.id)) by.set(f.id, f);
    if (e.path !== KNOW_INDEX) removed.push(e.path);
  }
  if (!removed.length) return { folded: 0, removed, kept };
  const facts = [...by.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  mkdirSync(join(repoDir, KNOW_DIR), { recursive: true });
  writeFileSync(join(repoDir, KNOW_INDEX), renderKnowFile({ run: "compact", base: ref }, facts, "Loki knowledge index"));
  for (const f of removed) rmSync(join(repoDir, f), { force: true });
  return { folded: facts.length, removed, kept };
}
/** `loki knowledge show`: what a run based at `ref` would be given, and why each dropped fact was dropped. */
export function knowledgeShow(repoDir: string, ref = "HEAD", env: NodeJS.ProcessEnv = process.env): { base: string | null; read: string | null; on: boolean; write: boolean; kept: Read["kept"]; dropped: Dropped[] } {
  const base = gitOut(repoDir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])?.trim() ?? null, on = knowledgeOn(env);
  if (!base) return { base, read: null, on, write: false, kept: [], dropped: [] };
  const read = readRef(repoDir, base), { kept, dropped } = on ? readKnowledge(repoDir, read) : { kept: [], dropped: [] };
  return { base, read, on, write: writeConsent(repoDir, base, env).on, kept, dropped };
}
export function renderKnowledgeShow(s: ReturnType<typeof knowledgeShow>): string {
  if (!s.base) return "Committed repository knowledge: no commit to read from.\n";
  if (!s.on) return "Committed repository knowledge: off (LOKI_KNOWLEDGE is off).\n";
  const write = s.write ? "loki.yaml asks for it, so a run that opens a pull request opens a second one with what it learned" : "what a run learns stays on this machine; to get it as pull requests of its own: loki knowledge on";
  return [`Committed repository knowledge (${KNOW_DIR}/ at ${s.read?.slice(0, 12)}, the default branch at this base; never the working tree): ${s.kept.length} fact${s.kept.length === 1 ? "" : "s"} a run would be given, ${s.dropped.length} dropped; ${write}`,
    ...s.kept.map((f) => `  ${f.kind.padEnd(10)} ${f.text}  (${f.citation.path}: ${f.citation.symbol}; ${f.file}; ${termsWords(f)})`), ...s.dropped.map((d) => `  dropped ${d.id || "-"} ${d.file}: ${d.reason}`)].join("\n") + "\n";
}
/** `loki knowledge on|off`: sets knowledge.write in loki.yaml (loki.yml when only that exists) in the working tree, for the user to commit. Keeps every other
 *  line; edits an existing write key in block or one-line flow form, else adds it under knowledge:, else appends a knowledge block. Returns the file. */
export function setKnowledgeWrite(repoDir: string, on: boolean): { file: string; changed: boolean } {
  const file = !existsSync(join(repoDir, "loki.yaml")) && existsSync(join(repoDir, "loki.yml")) ? "loki.yml" : "loki.yaml", abs = join(repoDir, file), v = on ? "true" : "false";
  let t = ""; try { t = readFileSync(abs, "utf8"); } catch { t = ""; }
  const lines = t.replace(/\r\n/g, "\n").split("\n"), k = lines.findIndex((l) => /^knowledge:/.test(l));
  let next: string;
  if (k < 0) next = `${t}${t && !t.endsWith("\n") ? "\n" : ""}knowledge:\n  write: ${v}\n`;
  else {
    const flow = /^knowledge:\s*\{(.*)\}\s*(#.*)?$/.exec(lines[k]!);
    if (flow) { const body = flow[1]!.trim(); lines[k] = /(^|,)\s*write\s*:/.test(body) ? `knowledge: {${body.replace(/((?:^|,)\s*write\s*:\s*)[^,]*/, `$1${v}`)}}` : `knowledge: {write: ${v}${body ? `, ${body}` : ""}}`; }
    else {
      let i = k + 1, done = false;
      for (; i < lines.length && (/^\s/.test(lines[i]!) || lines[i] === ""); i++) if (/^\s+write\s*:/.test(lines[i]!)) { lines[i] = lines[i]!.replace(/^(\s+write\s*:\s*)[^#]*?(\s*#.*)?$/, `$1${v}$2`); done = true; break; }
      if (!done) lines.splice(k + 1, 0, `  write: ${v}`);
    }
    next = lines.join("\n");
  }
  if (next === t) return { file, changed: false };
  writeFileSync(abs, next); return { file, changed: true };
}
