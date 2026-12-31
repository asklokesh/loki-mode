// `loki review eval`: measures a reviewer on changes whose outcome is known. `build` mines cases from a repository's own history (a change that
// introduced a bug a later fix commit repaired, found by blaming the lines the fix changed, and reviewed, 14 day old changes no fix in the window blames); `run` reviews
// each case's change with one arm (A: today's reviewer prompt, B: a plain review prompt on the same CLI and model) N times; `report` matches the
// findings to the known bugs and states recall, noise, cost, time and the run-to-run spread, with a sample of matches for a person to check.
// Arm H calls no model: it reads the reviews and line comments the change's pull request had before it was merged and matches them by the same place rule.
// `propose` makes a case from each change of Loki that was taken back, `confirm` is a person's yes to one, and `report` writes the score of the
// confirmed cases, one row for each arm and model, to scores.json. All of it stays in this repository's own record on this machine (`evalHome`).
// A case is used (reviewed or scored) only with permission a person gave for it (`permit`); a case that states none is refused.
// It never changes a label, a setting or a default, and it calls a model only through `run` with arm A or B (the reviewer CLI, as the run's own review does).
import { usdText } from "../measures/compute.ts";
import { escapeRegex } from "../util/regex_escape.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { parseReview, REVIEW_ARG_BYTES, reviewKindOf, reviewLead } from "../engine10/stages/xreview.ts";
import { reviewArgv } from "../runner/providers.ts";
import { ensureClaudeHelpCache } from "../providers/claude_flags.ts";
import { claudeCallOverlay } from "../util/credential_env.ts";
import { roleModel } from "../util/claude_model.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { byOthers, loadLessons, type Lesson } from "../util/pr_lessons.ts";
import { STAY_DAYS } from "../measures/kept.ts";
import { originRepo } from "../integrations/delivery.ts";
import { ghText } from "./verify_pr.ts";
import { recordDir, repoId, repoRecord, stripUserinfo, writeAtomic } from "../util/repo_record.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { run } from "../util/shell.ts";

export const CASE_FORMAT = "loki-review-eval-case/1";
export const SCORES_FORMAT = "loki-review-eval-scores/1";
/** Where this repository's cases, results and scores are kept: its own record on this machine, outside the checkout. */
export const evalHome = (repoDir: string): string => join(repoRecord(repoDir).dir, "review-eval");
/** The same folder for a reader that writes nothing: the record is not made when it is absent. */
export const evalHomeRead = (repoDir: string): string => join(recordDir(repoId(repoDir)), "review-eval");
export type CaseKind = "bug" | "healthy";
export type Arm = "A" | "B" | "H";
export const YOUR_REVIEWS = "the reviews your pull requests had";
export const NOT_STATED = "not stated";
export type Risk = "low" | "medium" | "high" | typeof NOT_STATED;
export type Permission = "granted" | "refused" | typeof NOT_STATED;
/** What a person says about a case. A case that does not say reads "not stated". */
export interface CaseLabels { failure_type: string; stack: string; risk: Risk; labeller: string; permission: Permission }
const UNSTATED: CaseLabels = { failure_type: NOT_STATED, stack: NOT_STATED, risk: NOT_STATED, labeller: NOT_STATED, permission: NOT_STATED };
/** Only a case that says "granted" may be reviewed or scored. Pure. */
export const mayUse = (c: { permission?: unknown }): boolean => c.permission === "granted";
/** One known change. `fix.files[].lines` are line ranges in the file as `head` has it: the lines the later fix changed, blamed back to this change. */
export interface EvalCase extends CaseLabels {
  format: typeof CASE_FORMAT; id: string; repository: string; base: string; head: string; kind: CaseKind;
  bug: string | null; fix: { commit: string; files: { path: string; lines: [number, number][] }[] } | null;
  source: string; held_back: boolean; date: string; confirmed: boolean; method: "git-blame" | "person" | "taken-back";
}
export type Severity = "important" | "nit";
export interface Finding { text: string; severity: Severity; files: string[]; lines: number[]; by?: string; bot?: boolean }
export interface ReviewRecord { case: string; kind: CaseKind; arm: Arm; run: number; ok: boolean; reason?: string; findings: Finding[]; usd: number | null; seconds: number; model: string | null }
export type MatchLevel = "line" | "file" | "none";

const SHA = /^[0-9a-f]{40}$/;
/** A fix commit by its subject: a word that says something was wrong, and none that says the change was only text, tests or formatting. Pure. */
export const isFixSubject = (s: string): boolean => /\b(fix(e[sd])?|bug(fix)?|regression|crash(es|ed)?|broken|wrong|incorrect|faulty)\b/i.test(s) && !/\b(typos?|docs?|readme|changelog|lint|format(ting)?|whitespace|comments?)\b/i.test(s);
/** The old-side line ranges a unified diff with no context (-U0) changes, per file the diff modifies (a new or deleted file has no old lines to blame). Pure. */
export function changedOldLines(diff: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>(); let file: string | null = null;
  let head = true; // file headers come before the first hunk; after it a line that starts "--- " is a removed line
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) { head = true; file = null; continue; }
    if (head && l.startsWith("--- ")) { file = l.startsWith("--- a/") ? l.slice(6).replace(/\t$/, "") : null; continue; }
    if (head && l === "+++ /dev/null") { file = null; continue; }
    const m = /^@@ -(\d+)(?:,(\d+))? \+/.exec(l);
    if (m) head = false;
    if (m && file) { const a = Number(m[1]), n = m[2] === undefined ? 1 : Number(m[2]); if (n > 0) out.set(file, [...(out.get(file) ?? []), [a, a + n - 1]]); }
  }
  return out;
}
/** `git blame --porcelain` read into (commit, path in that commit, line in that commit) per blamed line. Pure. */
export function blameLines(porcelain: string): { sha: string; path: string; line: number }[] {
  const out: { sha: string; path: string; line: number }[] = [], pathOf = new Map<string, string>(); let cur: { sha: string; line: number } | null = null;
  for (const l of porcelain.split("\n")) {
    const h = /^([0-9a-f]{40}) (\d+) \d+/.exec(l);
    if (h) { cur = { sha: h[1]!, line: Number(h[2]) }; continue; }
    if (cur && l.startsWith("filename ")) pathOf.set(cur.sha, l.slice(9));
    if (cur && l.startsWith("\t")) { out.push({ ...cur, path: pathOf.get(cur.sha) ?? "" }); cur = null; }
  }
  return out;
}
/** Sorted line numbers folded into inclusive ranges. Pure. */
export const toRanges = (ns: readonly number[]): [number, number][] => { const s = [...new Set(ns)].sort((a, b) => a - b), out: [number, number][] = []; for (const n of s) { const last = out[out.length - 1]; if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]); } return out; };

const git = (repo: string, args: string[]): string | null => { try { return safeGit(repo, args, { maxBuffer: 64 * 1024 * 1024 }); } catch { return null; } };
/** The remote's address without a name or a token in it, else the folder's name. */
const repositoryOf = (repo: string): string => stripUserinfo(git(repo, ["config", "--get", "remote.origin.url"]) ?? "") || basename(resolve(repo));
const oneLine = (s: string, n = 200): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

/** Mines cases from the last `max` commits of `repo`: one bug case per change a fix commit's changed lines blame to (base = its parent), and up to
 *  `healthy` healthy cases (absent: as many as bug cases) among the other changes (not a fix, not blamed by any fix in the window, one parent, STAY_DAYS old
 *  and reviewed by somebody else). Every case is unconfirmed: a person confirms it and rewrites its sentence. */
export function buildCases(repo: string, o: { max: number; healthy?: number; repository?: string; reviewed?: (sha: string) => boolean | null; now?: number }): { cases: EvalCase[]; fixes: number; skipped: string[]; blamed: string[]; left_out: { young: number; unreviewed: number; not_read: number } } {
  const log = git(repo, ["log", "--no-color", `-n${o.max}`, "--format=%H%x00%P%x00%cI%x00%s"]);
  if (log === null) throw new Error(`${repo} is not a git repository with history`);
  const commits = log.split("\n").filter(Boolean).map((l) => { const [sha, parents, date, subject] = l.split("\0"); return { sha: sha!, parents: (parents ?? "").split(" ").filter(Boolean), date: date ?? "", subject: subject ?? "" }; });
  const byId = new Map(commits.map((c) => [c.sha, c])), repository = o.repository ?? repositoryOf(repo);
  const cases: EvalCase[] = [], blamed = new Set<string>(), skipped: string[] = []; let fixes = 0;
  for (const f of commits) {
    if (f.parents.length !== 1 || !isFixSubject(f.subject)) continue;
    fixes++;
    const diff = git(repo, ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0", f.parents[0]!, f.sha]); if (diff === null) { skipped.push(`${f.sha.slice(0, 12)}: diff unreadable`); continue; }
    const hits: { sha: string; path: string; line: number }[] = [];
    for (const [path, ranges] of changedOldLines(diff)) for (const [a, b] of ranges) {
      const p = git(repo, ["blame", "--porcelain", "-w", `-L${a},${b}`, f.parents[0]!, "--", path]); if (p !== null) hits.push(...blameLines(p));
    }
    const count = new Map<string, number>(); for (const h of hits) count.set(h.sha, (count.get(h.sha) ?? 0) + 1);
    for (const sha of count.keys()) blamed.add(sha); // every change a fix touched is blamed, so none of them is a healthy case
    const top = [...count].sort((x, y) => y[1] - x[1])[0]?.[0];
    const intro = top ? byId.get(top) ?? { sha: top, parents: (git(repo, ["rev-list", "--parents", "-n1", top]) ?? "").trim().split(" ").slice(1), date: (git(repo, ["show", "-s", "--format=%cI", top]) ?? "").trim(), subject: "" } : null;
    if (!intro) { skipped.push(`${f.sha.slice(0, 12)}: no changed line to blame`); continue; }
    if (intro.parents.length !== 1) { skipped.push(`${f.sha.slice(0, 12)}: the blamed change ${intro.sha.slice(0, 12)} is a root or merge commit`); continue; }
    if (cases.some((c) => c.head === intro.sha)) continue;
    const files = new Map<string, number[]>(); for (const h of hits) if (h.sha === intro.sha) files.set(h.path, [...(files.get(h.path) ?? []), h.line]);
    cases.push({ format: CASE_FORMAT, id: `bug-${intro.sha.slice(0, 12)}`, repository, base: intro.parents[0]!, head: intro.sha, kind: "bug", bug: `Unconfirmed: fixed later by "${oneLine(f.subject)}" (${f.sha.slice(0, 12)})`, fix: { commit: f.sha, files: [...files].map(([path, ns]) => ({ path, lines: toRanges(ns) })) }, source: `history: fix commit ${f.sha}`, held_back: false, date: intro.date, confirmed: false, method: "git-blame", ...UNSTATED });
  }
  let h = 0;
  const want = o.healthy ?? Math.max(1, cases.length), now = o.now ?? Date.now(), left_out = { young: 0, unreviewed: 0, not_read: 0 };
  for (const c of commits) {
    if (h >= want) break;
    if (c.parents.length !== 1 || blamed.has(c.sha) || isFixSubject(c.subject)) continue;
    const names = git(repo, ["diff", "--no-color", "--name-only", c.parents[0]!, c.sha]); if (!names || !names.trim()) continue;
    if (!(now - Date.parse(c.date) >= STAY_DAYS * 86_400_000)) { left_out.young++; continue; }
    const reviewed = o.reviewed?.(c.sha) ?? null;
    if (reviewed !== true) { left_out[reviewed === false ? "unreviewed" : "not_read"]++; continue; }
    cases.push({ format: CASE_FORMAT, id: `healthy-${c.sha.slice(0, 12)}`, repository, base: c.parents[0]!, head: c.sha, kind: "healthy", bug: null, fix: null, source: "history: reviewed, 14 days old, no fix commit in the window blames it", held_back: false, date: c.date, confirmed: false, method: "git-blame", ...UNSTATED }); h++;
  }
  return { cases, fixes, skipped, blamed: [...blamed], left_out };
}
export type GhRead = (args: string[]) => string;
interface HostNote { user?: { login?: string; type?: string }; body?: string; submitted_at?: string; created_at?: string; path?: string; side?: string; line?: number | null; original_line?: number | null; original_start_line?: number | null; diff_hunk?: string }
export interface Pull { num: string; author: string; mergedAt: string | null; mergeCommit: string | null; reviews: HostNote[]; comments: HostNote[] }
/** The pull request a commit's "(#N)" subject names, with its reviews and (when asked) its line comments; the reason when that cannot be read. Reads only. */
function pullReader(repo: string, gh: GhRead): (sha: string, comments?: boolean) => Pull | string {
  const name = originRepo(repo);
  return (sha, comments = false) => {
    if (!name) return "the origin of this repository is not on github.com";
    const m = /\(#(\d+)\)\s*$|^Merge pull request #(\d+)/.exec((git(repo, ["show", "-s", "--format=%s", sha]) ?? "").trim());
    if (!m) return "no pull request is named by its commit";
    const num = (m[1] ?? m[2])!, at = `repos/${name}/pulls/${num}`;
    // --paginate prints one array per page; only a new object follows the split, so a "][" inside a comment or its code stays as written
    const list = (path: string): HostNote[] => JSON.parse(gh(["api", "--paginate", path]).trim().replace(/\]\s*\[(?=\s*\{\s*")/g, ",") || "[]") as HostNote[];
    try {
      const meta = JSON.parse(gh(["api", at])) as { user?: { login?: string }; merged_at?: string | null; merge_commit_sha?: string | null };
      return { num, author: String(meta.user?.login ?? ""), mergedAt: meta.merged_at ?? null, mergeCommit: meta.merge_commit_sha ?? null, reviews: list(`${at}/reviews`), comments: comments ? list(`${at}/comments`) : [] };
    } catch (e) { return `the reviews of pull request #${num} could not be read (${oneLine(String((e as Error)?.message ?? e), 120)})`; }
  };
}
/** The line a comment is on, numbered as `head` has the file: the commented text (the last line of its hunk) found there, nearest the host's number.
 *  Empty when the comment is on a removed line or its text is not in the merged file. */
function commentLines(repo: string, head: string, x: HostNote): number[] {
  const told = x.line ?? x.original_line;
  if (x.side === "LEFT" || !told || !x.diff_hunk) return [];
  const want = x.diff_hunk.split("\n").pop()!.slice(1);
  const at = (git(repo, ["show", `${head}:${x.path}`]) ?? "").split("\n").flatMap((l, i) => (l === want ? [i + 1] : []));
  if (!at.length) return [];
  const n = at.reduce((best, k) => (Math.abs(k - told) < Math.abs(best - told) ? k : best));
  const span = Math.min(499, Math.max(0, (x.original_line ?? 0) - (x.original_start_line ?? x.original_line ?? 0)));
  return Array.from({ length: span + 1 }, (_, i) => n - span + i);
}
const isNit = (t: string): boolean => /^\[?\s*nit\b/i.test(t);
/** Arm H for one case: what was written on its pull request before the merge by anyone but its author, people and bots. No model, nothing written
 *  to the host. A pull request that cannot be found or read is `ok: false`: not measured, never a miss. */
export function pastReview(repo: string, c: EvalCase, read: ReturnType<typeof pullReader>, now: () => number = Date.now): ReviewRecord {
  const t0 = now(), rec = (r: Partial<ReviewRecord>): ReviewRecord => ({ case: c.id, kind: c.kind, arm: "H", run: 1, ok: false, findings: [], usd: null, seconds: Math.round((now() - t0) / 100) / 10, model: null, ...r });
  const p = read(c.head, true); if (typeof p === "string") return rec({ reason: p });
  const merged = Date.parse(p.mergedAt ?? "");
  if (Number.isNaN(merged)) return rec({ reason: `pull request #${p.num} has no merge time` });
  if (p.mergeCommit && p.mergeCommit !== c.head) return rec({ reason: `pull request #${p.num} was not merged as this commit` });
  const names = git(repo, ["diff", "--no-color", "--name-only", c.base, c.head]); if (names === null) return rec({ reason: "the diff could not be read" });
  const changed = names.split("\n").filter(Boolean);
  const findings = [...p.reviews, ...p.comments].flatMap((x): Finding[] => {
    const login = String(x.user?.login ?? ""), body = String(x.body ?? "").trim();
    if (!login || login.toLowerCase() === p.author.toLowerCase() || !body || !(Date.parse(x.submitted_at ?? x.created_at ?? "") < merged)) return [];
    const place = x.path ? { files: [x.path], lines: commentLines(repo, c.head, x) } : placesIn(body, changed);
    return [{ text: oneLine(body, 600), severity: isNit(body) ? "nit" : "important", ...place, by: login, bot: x.user?.type === "Bot" || /\[bot\]$/i.test(login) }];
  });
  return rec({ ok: true, findings });
}
/** The case of one taken back change (a "tb-" note): the commit that landed its pull request on the default branch, and the lines the later revert
 *  changed, numbered as the landed commit has them. A sentence says why when there is no case. Git reads only. */
export function caseFromTakenBack(repo: string, note: Lesson, repository?: string): EvalCase | string {
  const num = /#(\d+)$/.exec(note.source.pr)?.[1];
  const how = /merged and then (reverted|rolled back): /.exec(note.text)?.[1] ?? "reverted";
  const none = (why: string): string => `No case for #${num ?? "?"}: ${why}.`;
  if (!num) return none("the note names no pull request number");
  const ref = git(repo, ["rev-parse", "--verify", "-q", "origin/HEAD"]) ? "origin/HEAD" : "HEAD";
  const log = git(repo, ["log", "--no-color", "--format=%H%x00%P%x00%cI%x00%s", ref]);
  if (log === null) return none("the history could not be read");
  const rows = log.split("\n").map((l) => l.split("\0"));
  const landed = rows.find((r) => (r[3] ?? "").endsWith(`(#${num})`) || (r[3] ?? "").startsWith(`Merge pull request #${num} `));
  const head = landed?.[0], base = landed?.[1]?.split(" ")[0];
  if (!head || !base) return none("the commit that landed it was not found on the default branch");
  const revert = git(repo, ["log", "--no-color", "--format=%H", `--grep=This reverts commit ${head}`, ref])?.split("\n").filter(Boolean).pop();
  if (!revert) return none(how === "rolled back" ? "it was rolled back with no revert commit, so there are no lines to blame" : "no revert commit was found on the default branch, so there are no lines to blame");
  const diff = git(repo, ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0", `${revert}^1`, revert]);
  if (diff === null) return none("the revert could not be read");
  const files: { path: string; lines: [number, number][] }[] = [];
  for (const [path, ranges] of changedOldLines(diff)) {
    if (git(repo, ["diff", "--quiet", head, `${revert}^1`, "--", path]) !== null) { files.push({ path, lines: ranges }); continue; } // unchanged since it landed: the numbers are head's
    const then = new Map<string, number[]>(); // by the name the file had when the change landed
    for (const [a, b] of ranges) {
      const p = git(repo, ["blame", "--porcelain", `-L${a},${b}`, `${revert}^1`, "--", path]);
      if (p !== null) for (const h of blameLines(p)) if (h.sha === head) then.set(h.path, [...(then.get(h.path) ?? []), h.line]);
    }
    for (const [was, ns] of then) files.push({ path: was, lines: toRanges(ns) });
  }
  if (!files.length) return none("its revert changed no line of the change, so there are no lines to blame");
  const title = /merged and then (?:reverted|rolled back): (.*?)\.? Look again/.exec(note.text)?.[1] ?? note.text;
  return { format: CASE_FORMAT, id: note.id, repository: repository ?? repositoryOf(repo), base, head, kind: "bug", bug: oneLine(title), fix: { commit: revert, files }, source: `taken back: pull request ${note.source.pr}`, held_back: false, date: landed![2] ?? "", confirmed: false, method: "taken-back", ...UNSTATED };
}
/** A case file read and checked; null with the reason when it does not hold the format. Pure. */
export function caseOf(v: unknown): EvalCase | string {
  const c = v as Partial<EvalCase> | null;
  if (!c || typeof c !== "object" || c.format !== CASE_FORMAT) return `not a ${CASE_FORMAT} file`;
  if (typeof c.id !== "string" || !/^[A-Za-z0-9_.-]{1,80}$/.test(c.id)) return "id must be 1 to 80 letters, digits, dot, dash or underscore";
  if (!SHA.test(String(c.base)) || !SHA.test(String(c.head))) return "base and head must be full commit ids";
  if (c.kind !== "bug" && c.kind !== "healthy") return "kind must be bug or healthy";
  if (c.kind === "bug" && (!c.fix || !Array.isArray(c.fix.files) || !c.fix.files.length)) return "a bug case needs fix.files";
  const said = (x: unknown): string => (typeof x === "string" && oneLine(x, 80)) || NOT_STATED;
  return { ...c, held_back: c.held_back === true, confirmed: c.confirmed === true,
    failure_type: said(c.failure_type), stack: said(c.stack), labeller: said(c.labeller),
    risk: c.risk === "low" || c.risk === "medium" || c.risk === "high" ? c.risk : NOT_STATED,
    permission: c.permission === "granted" || c.permission === "refused" ? c.permission : NOT_STATED } as EvalCase;
}
export function readCases(dir: string): { cases: EvalCase[]; bad: string[] } {
  const cases: EvalCase[] = [], bad: string[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    let v: unknown; try { v = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { bad.push(`${f}: not JSON`); continue; }
    const c = caseOf(v); if (typeof c === "string") bad.push(`${f}: ${c}`); else cases.push(c);
  }
  return { cases, bad };
}

/** Arm B's whole instruction: a neutral request for problems with a place and a severity, nothing about Loki's kinds or verdict line. */
export const PLAIN_REVIEW = "You are a code reviewer. Review the code change in the diff below. List every problem you find, one per line, as `- [Important] path:line: what is wrong` for a bug a user of this change would hit, or `- [Nit] path:line: what is wrong` for anything minor. If you find no problem, reply `No problems found.` Do not modify files.";
export const promptFor = (arm: "A" | "B", diff: string): string => [...(arm === "A" ? reviewLead() : [PLAIN_REVIEW]), "", "```diff", diff, "```"].join("\n");
/** The paths of `changed` a text names (the path, or its file name when that has 5 or more characters) and the line numbers it gives after a path or the word line. Pure. */
export function placesIn(text: string, changed: readonly string[]): { files: string[]; lines: number[] } {
  const low = text.toLowerCase();
  // or the end of its path (the file name alone when that has 5 or more characters) that no other changed file shares, and not as the end of a longer word
  const named = (n: string): boolean => new RegExp(`(?<![a-z0-9_-])${escapeRegex(n)}`).test(low);
  const all = changed.map((p) => p.toLowerCase()), only = (n: string): boolean => all.filter((q) => q === n || q.endsWith(`/${n}`)).length === 1;
  const ends = (p: string): string[] => p.split("/").map((_, i, parts) => parts.slice(i).join("/")).filter((n) => n.includes("/") || n.length >= 5);
  const files = changed.filter((p) => low.includes(p.toLowerCase()) || ends(p.toLowerCase()).some((n) => only(n) && named(n)));
  const lines: number[] = [];
  for (const m of text.matchAll(/(?:[A-Za-z0-9_.\/-]+\.[A-Za-z0-9]+:(\d+)(?:-(\d+))?)|(?:\blines? (\d+)(?:\s*(?:-|to)\s*(\d+))?)/gi)) {
    const a = Number(m[1] ?? m[3]), b = Number(m[2] ?? m[4] ?? a); if (a > 0 && b >= a && b - a < 500) for (let n = a; n <= b; n++) lines.push(n);
  }
  return { files, lines: [...new Set(lines)].sort((x, y) => x - y) };
}
/** The findings of one reply. Arm A: today's reply format read by the run's own parser; DEFECT, UNMET and untagged reasons are Important (an untagged one
 *  holds the label today), LIMIT, INFO and QUESTION are Nit. Arm B: every `- ` line; `[Nit]` is Nit, anything else Important. Null when the reply holds no
 *  review (no VERDICT line for A, no reply text for B). Pure. */
export function findingsOf(arm: "A" | "B", stdout: string, changed: readonly string[]): Finding[] | null {
  if (arm === "A") {
    const r = parseReview("claude", stdout);
    if (r.level === "not_run") return null;
    if (r.level === "pass") return [];
    return (r.reasons ?? []).filter((t) => t !== "no reason given").map((t) => { const k = reviewKindOf(t); return { text: oneLine(t, 600), severity: k === "LIMIT" || k === "INFO" || k === "QUESTION" ? "nit" : "important", ...placesIn(t, changed) }; });
  }
  let text = ""; try { const j = JSON.parse(stdout) as { result?: unknown }; text = typeof j.result === "string" ? j.result : ""; } catch { return null; }
  if (!text.trim()) return null;
  return text.split("\n").filter((l) => /^\s*[-*]\s+\S/.test(l)).map((l) => { const t = l.replace(/^\s*[-*]\s+/, ""); return { text: oneLine(t, 600), severity: isNit(t) ? "nit" : "important", ...placesIn(t, changed) }; });
}
/** How well a finding names a case's known bug: `line` when it names a fix file and a line within 3 of a fixed range, `file` when it names a fix file
 *  only, else `none`. A person checks a sample of matches (the grader sample) before any number is trusted; no model takes part. Pure. */
export function matchOf(f: Finding, c: EvalCase): MatchLevel {
  const fx = c.fix?.files ?? [], hit = fx.filter((x) => f.files.includes(x.path));
  if (!hit.length) return "none";
  return hit.some((x) => x.lines.some(([a, b]) => f.lines.some((n) => n >= a - 3 && n <= b + 3))) ? "line" : "file";
}

/** A prompt too long to be one argument (Linux bounds one at 128 KiB) goes to the reviewer CLI on stdin: `claude -p` reads it there. */
const onStdinWhenLong = <O extends object>(argv: string[], opts: O): [string[], O & { input?: string }] => Buffer.byteLength(argv[2]!) > REVIEW_ARG_BYTES ? [[...argv.slice(0, 2), ...argv.slice(3)], { ...opts, input: argv[2]! }] : [argv, opts];
/** Reviews one case once with one arm: the head tree extracted to a temporary folder (the reviewer reads it with its read-only tools), the diff in the
 *  prompt, the run's own reviewer command line and filtered environment. Never throws. */
export async function reviewCase(repo: string, c: EvalCase, arm: "A" | "B", runNo: number, model: string | null, now: () => number = Date.now, signal?: AbortSignal): Promise<ReviewRecord> {
  const t0 = now(), rec = (r: Partial<ReviewRecord>): ReviewRecord => ({ case: c.id, kind: c.kind, arm, run: runNo, ok: false, findings: [], usd: null, seconds: Math.round((now() - t0) / 100) / 10, model, ...r });
  const diff = git(repo, ["diff", "--no-color", "--no-ext-diff", c.base, c.head]); if (diff === null) return rec({ reason: "the diff could not be read" });
  // the names after the change (a renamed file by its new one), whatever prefixes the person's git config prints
  const names = git(repo, ["diff", "--no-color", "--no-ext-diff", "--name-only", "-z", c.base, c.head]); if (names === null) return rec({ reason: "the diff could not be read" });
  const changed = names.split("\0").filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), "loki-review-eval-"));
  try {
    const arc = safeGitSpawn(repo, ["archive", "--format=tar", c.head], { maxBuffer: 512 * 1024 * 1024 });
    if (arc.status !== 0) return rec({ reason: "the head tree could not be read" });
    const tar = spawnSync("tar", ["-x", "-C", dir], { input: arc.stdout }); if (tar.status !== 0) return rec({ reason: "the head tree could not be extracted" });
    await ensureClaudeHelpCache();
    const r = await run(...onStdinWhenLong(reviewArgv(promptFor(arm, diff), process.env, model ?? undefined), { cwd: dir, group: true, timeoutMs: Infinity, env: await claudeCallOverlay(), ...(signal ? { signal } : {}) })); // no wall clock: the silence watchdog stops a reviewer that goes quiet
    if (r.exitCode !== 0) return rec({ reason: `the reviewer exited ${r.exitCode}` });
    let usd: number | null = null; try { const j = JSON.parse(r.stdout) as { total_cost_usd?: unknown }; usd = typeof j.total_cost_usd === "number" && Number.isFinite(j.total_cost_usd) ? j.total_cost_usd : null; } catch { /* no cost */ }
    const fs = findingsOf(arm, r.stdout, changed); if (!fs) return rec({ reason: "the reply held no review", usd });
    return rec({ ok: true, findings: fs, usd });
  } catch (e) { return rec({ reason: `the reviewer could not run (${oneLine(String((e as Error)?.message ?? e), 120)})` }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface ArmReport {
  arm: Arm; runs: number; reviews: number; not_run: number; bug_cases: number; healthy_cases: number;
  caught: string[]; caught_file: string[]; recall: number | null; recall_file: number | null;
  noise_findings: number | null; noise_important: number | null;
  recall_by_run: (number | null)[]; noise_by_run: (number | null)[]; recall_spread: number | null; noise_spread: number | null;
  usd_per_review: number | null; priced: number; seconds_per_review: number | null; usd_per_caught: number | null; model: string | null;
  /** Arm H only: who commented on each caught case, the comments counted, and the cases with no reading (in no count above). */
  history?: { caught_by: { case: string; who: string[] }[]; people: number; bots: number; uncommented: number; not_measured: { case: string; reason: string }[] };
}
const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const spread = (xs: (number | null)[]): number | null => { const v = xs.filter((x): x is number => x !== null); return v.length > 1 ? Math.max(...v) - Math.min(...v) : null; };
/** Recall: a bug case is caught when an Important finding matches it at `line` level in more than half of its runs (`caught_file` counts file-level
 *  matches the same way). Noise: findings and Important findings per review of a healthy case. Spread: the largest difference between two runs of the
 *  same arm (run k of every case against run j; a run that lacks a case is left out). A review that did not run counts as not catching and adds no noise; it is counted in not_run.
 *  Arm H reads history, so a case counts once (its latest reading) and a case never read is left out, not missed. Pure. */
export function armReport(cases: readonly EvalCase[], recs: readonly ReviewRecord[], arm: Arm, model?: string | null): ArmReport {
  let mine = recs.filter((r) => r.arm === arm && (model === undefined || r.model === model));
  if (arm === "H") {
    const held = new Map<string, ReviewRecord>();
    for (const r of [...mine].sort((a, b) => a.run - b.run)) if (r.ok || !held.get(r.case)?.ok) held.set(r.case, { ...r, run: 1 });
    mine = [...held.values()];
  }
  const runs = Math.max(0, ...mine.map((r) => r.run));
  const seen = new Set(mine.filter((r) => arm !== "H" || r.ok).map((r) => r.case)), reviewed = cases.filter((c) => seen.has(c.id)); // a row answers only for the cases it was given
  const bugs = reviewed.filter((c) => c.kind === "bug"), healthy = reviewed.filter((c) => c.kind === "healthy");
  const hitIn = (c: EvalCase, r: ReviewRecord, lv: MatchLevel[]): boolean => r.ok && r.findings.some((f) => f.severity === "important" && lv.includes(matchOf(f, c)));
  const caughtBy = (lv: MatchLevel[]): string[] => bugs.filter((c) => { const own = mine.filter((r) => r.case === c.id); return own.filter((r) => hitIn(c, r, lv)).length * 2 > own.length; }).map((c) => c.id); // its own runs: a case may be newer than the first run
  const caught = caughtBy(["line"]), caughtFile = caughtBy(["line", "file"]);
  const hr = mine.filter((r) => r.kind === "healthy" && r.ok), byRun = (k: number) => mine.filter((r) => r.run === k);
  // a run that was not given every case is no measure of the spread
  const allIn = (k: number, cs: readonly EvalCase[]): boolean => cs.length > 0 && cs.every((c) => byRun(k).some((r) => r.case === c.id));
  const recallByRun = Array.from({ length: runs }, (_, i) => (allIn(i + 1, bugs) ? bugs.filter((c) => byRun(i + 1).some((r) => r.case === c.id && hitIn(c, r, ["line"]))).length / bugs.length : null));
  const noiseByRun = Array.from({ length: runs }, (_, i) => (allIn(i + 1, healthy) ? mean(byRun(i + 1).filter((r) => r.kind === "healthy" && r.ok).map((r) => r.findings.filter((f) => f.severity === "important").length)) : null));
  const priced = mine.filter((r) => typeof r.usd === "number"), bugUsd = mine.filter((r) => r.kind === "bug" && typeof r.usd === "number").reduce((a, r) => a + r.usd!, 0);
  const read = mine.filter((r) => r.ok), said = read.flatMap((r) => r.findings);
  const history = arm !== "H" ? undefined : {
    caught_by: caught.map((id) => { const c = bugs.find((x) => x.id === id)!; return { case: id, who: [...new Set(read.filter((r) => r.case === id).flatMap((r) => r.findings).filter((f) => f.severity === "important" && matchOf(f, c) === "line").map((f) => `${f.by} (${f.bot ? "a bot" : "a person"})`))] }; }),
    people: said.filter((f) => !f.bot).length, bots: said.filter((f) => f.bot).length, uncommented: read.filter((r) => !r.findings.length).length,
    not_measured: mine.filter((r) => !r.ok).map((r) => ({ case: r.case, reason: r.reason ?? "no reason given" })),
  };
  return {
    ...(history ? { history } : {}),
    arm, runs, reviews: mine.length, not_run: mine.filter((r) => !r.ok).length, bug_cases: bugs.length, healthy_cases: healthy.length,
    caught, caught_file: caughtFile, recall: bugs.length ? caught.length / bugs.length : null, recall_file: bugs.length ? caughtFile.length / bugs.length : null,
    noise_findings: mean(hr.map((r) => r.findings.length)), noise_important: mean(hr.map((r) => r.findings.filter((f) => f.severity === "important").length)),
    recall_by_run: recallByRun, noise_by_run: noiseByRun, recall_spread: spread(recallByRun), noise_spread: spread(noiseByRun),
    usd_per_review: mean(priced.map((r) => r.usd!)), priced: priced.length, seconds_per_review: mean(mine.map((r) => r.seconds)), usd_per_caught: caught.length && priced.length ? bugUsd / caught.length : null,
    model: mine.find((r) => r.model)?.model ?? null,
  };
}
/** One row for each arm and model that has a record. Pure. */
export function armReports(cases: readonly EvalCase[], recs: readonly ReviewRecord[]): ArmReport[] {
  const keys = new Map<string, [Arm, string | null]>();
  for (const r of recs) keys.set(`${r.arm}\0${r.model ?? ""}`, [r.arm, r.model]);
  return [...keys].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, [arm, model]]) => armReport(cases, recs, arm, model));
}
/** scores.json: confirmed cases with permission only. Pure. */
export function scoresOf(cases: readonly EvalCase[], recs: readonly ReviewRecord[], repository: string, at: string) {
  const sure = cases.filter((c) => c.confirmed && mayUse(c)), ids = new Set(sure.map((c) => c.id));
  return {
    format: SCORES_FORMAT, repository, at, cases: sure.filter((c) => c.kind === "bug").length,
    rows: armReports(sure, recs.filter((r) => ids.has(r.case))).filter((r) => r.not_run < r.reviews).map( /* every review failed: nothing was measured, so no "0 of N" */ (r) => ({ arm: r.arm, model: r.arm === "H" ? YOUR_REVIEWS : r.model /* the Hub shows this column: plain words */, runs: r.runs, found: r.caught.length, of: r.bug_cases, extra: r.noise_important, usd: r.usd_per_review })),
  };
}
/** Up to `n` matched findings (line or file level), one per case and run at most, for a person to mark right or wrong. Deterministic order. Pure. */
export function graderSample(cases: readonly EvalCase[], recs: readonly ReviewRecord[], n = 20): string {
  const rows: string[] = [];
  for (const r of [...recs].sort((a, b) => (a.case + a.arm + a.run < b.case + b.arm + b.run ? -1 : 1))) {
    const c = cases.find((x) => x.id === r.case); if (!c || c.kind !== "bug" || !r.ok) continue;
    const f = r.findings.find((x) => matchOf(x, c) !== "none"); if (!f) continue;
    rows.push(`## ${rows.length + 1}. ${c.id}, arm ${r.arm}, run ${r.run}: ${matchOf(f, c)} match\n- Known bug: ${c.bug ?? "(no sentence)"}\n- Fixed lines: ${(c.fix?.files ?? []).map((x) => `${x.path} ${x.lines.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(",")}`).join("; ")}\n- Finding (${f.severity}): ${f.text}\n- Person: right / wrong (circle one), and why:\n`);
    if (rows.length >= n) break;
  }
  return [`# Grader sample: ${rows.length} matched finding(s) to check by hand`, "", "Matches are made by file and line only; no model checked them. Mark each one before any number in the report is trusted.", "", ...rows].join("\n") + "\n";
}
const pct = (x: number | null): string => (x === null ? "not measured" : `${Math.round(x * 100)}%`);
const num = (x: number | null, d = 2): string => (x === null ? "not measured" : x.toFixed(d));
export function renderReport(rs: readonly ArmReport[], cases: readonly EvalCase[] = []): string {
  const unconfirmed = cases.filter((c) => !c.confirmed).length;
  const out = ["# Review eval report", "", "A bug counts as caught when an Important finding names a fixed file and a line within 3 of a fixed line in more than half of its runs. Matches are by file and line only (no model check); check the grader sample first.", ...(cases.length ? ["", `${cases.length - unconfirmed} of ${cases.length} case(s) are confirmed by a person.`] : []), ...(unconfirmed ? ["", `${unconfirmed} of ${cases.length} case(s) are unconfirmed: no person has read them yet, so a bug case may not be a bug and a healthy case may hold one.`] : []), ""];
  for (const r of rs) {
    const h = r.history;
    if (h) {
      out.push("## The reviews your pull requests had", "",
        "Only comments made before the change was merged count, from people and from bots; the author's own do not. A comment catches a bug when it is on, or names, a fixed file and a line within 3 of a line the later fix changed. This shows that somebody pointed at that place before the merge. It does not show that they described the bug, and a remark in other words about another place, or in the pull request conversation, is not seen. A comment that starts with \"nit\" does not count.", "",
        `- Caught: ${r.caught.length} of ${r.bug_cases} bug cases (${pct(r.recall)}); a comment on the file at all: ${r.caught_file.length} of ${r.bug_cases} (${pct(r.recall_file)})`,
        ...h.caught_by.map((x) => `  - ${x.case}: ${x.who.join(", ")}`),
        `- Comments read: ${h.people} from people, ${h.bots} from bots; changes with none: ${h.uncommented}`,
        `- On ${r.healthy_cases} healthy case(s): ${num(r.noise_findings)} comments, ${num(r.noise_important)} of them not nits, per change`,
        `- Not measured, and not counted as missed: ${h.not_measured.length}`,
        ...h.not_measured.map((x) => `  - ${x.case}: ${x.reason}`),
        "- Cost: nothing was spent by this command (no model is called)", "");
      continue;
    }
    out.push(`## Arm ${r.arm}${r.model ? ` (model ${r.model})` : ""}`, "",
      `- Reviews: ${r.reviews} (${r.runs} run${r.runs === 1 ? "" : "s"} per case), not run: ${r.not_run}`,
      `- Recall: ${r.caught.length} of ${r.bug_cases} bug cases (${pct(r.recall)}); naming the file only: ${r.caught_file.length} of ${r.bug_cases} (${pct(r.recall_file)})`,
      `- Noise on ${r.healthy_cases} healthy case(s): ${num(r.noise_findings)} findings, ${num(r.noise_important)} Important per review`,
      `- Run-to-run spread: recall ${r.recall_spread === null ? "not measured (fewer than 2 runs)" : pct(r.recall_spread)} (per run: ${r.recall_by_run.map(pct).join(", ") || "none"}); Important findings on healthy cases ${r.noise_spread === null ? "not measured" : num(r.noise_spread)}`,
      `- Cost: ${r.usd_per_review === null ? "not measured" : `${usdText(r.usd_per_review)} per review`} (${r.priced} of ${r.reviews} priced); per caught bug ${r.usd_per_caught === null ? "not measured" : `$${num(r.usd_per_caught, 4)}`}`,
      `- Time: ${num(r.seconds_per_review, 1)} s per review`, "");
  }
  return out.join("\n");
}

/** The cases and reviews of one or more `run` folders as one set. A later folder's runs of an arm already seen are numbered after the earlier ones, so
 *  the same arm and model run twice reads as 2N runs and the spread compares them. A case id present in two folders must name the same change. */
export function mergeResults(dirs: readonly string[]): { cases: EvalCase[]; recs: ReviewRecord[] } | string {
  const cases = new Map<string, EvalCase>(), recs: ReviewRecord[] = [], last: Record<string, number> = {};
  for (const dir of dirs) {
    let cs: EvalCase[], rs: ReviewRecord[];
    try { cs = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as EvalCase[]; rs = readFileSync(join(dir, "reviews.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ReviewRecord); }
    catch { return `${dir} holds no cases.json and reviews.jsonl from loki review eval run`; }
    for (const c of cs) { const seen = cases.get(c.id); if (seen && (seen.base !== c.base || seen.head !== c.head)) return `case ${c.id} names different changes in two folders`; cases.set(c.id, c); }
    const off = { ...last };
    for (const r of rs) { const k = `${r.arm}\0${r.model ?? ""}`, run = r.run + (off[k] ?? 0); recs.push({ ...r, run }); last[k] = Math.max(last[k] ?? 0, run); }
  }
  return { cases: [...cases.values()], recs };
}
const USAGE = `Usage:
  loki review eval build [--repo DIR] [--out DIR] [--max N] [--healthy N]
      Mine cases from the last N commits (default 500): a change a later fix commit's changed lines blame to is a bug case,
      and up to --healthy (default: as many as bug cases) other changes that were reviewed and are 14 days old are healthy cases. Writes one JSON file per case.
      Every case is unconfirmed until a person reads it and runs loki review eval confirm.
  loki review eval propose [--repo DIR] [--json]
      One case for each change of Loki that was merged and then taken back, from its note and the revert commit.
      Calls no model and no network.
  loki review eval confirm <id> [--bug "sentence"] [--failure-type T] [--stack S] [--risk low|medium|high]
      [--labeller NAME] [--repo DIR] [--cases DIR]
      A person's yes to one case, with a sentence for the bug and labels when given. An agent's session is refused.
  loki review eval permit <id>... | --all [--refuse] [--repo DIR] [--cases DIR]
      A person's permission to use cases. run and report refuse a case without it. --all covers every case that states
      nothing and leaves a refused one refused; --refuse takes permission away. An agent's session is refused.
  loki review eval run --arm H [--cases DIR] [--repo DIR] [--out DIR] [--include-held]
      Did the reviewers you already have catch the bugs? Reads with gh the reviews and line comments each case's pull request
      had before it was merged, people and bots, and matches them by file and line. No model call, no cost, nothing written to GitHub.
  loki review eval run --arm A|B [--cases DIR] [--runs N] [--repo DIR] [--out DIR] [--model M] [--include-held]
      Review every case N times (default 3) with one arm: A is Loki's reviewer prompt, B a plain review prompt; both use the
      reviewer command line and model of the run's own review (the review role). This calls the model once per case and run.
  loki review eval report [--results DIR ...] [--repo DIR] [--out DIR] [--json]
      Recall, noise, spread, cost and time per arm and model, and grader-sample.md: matched findings for a person to check.
      Give one folder per run of loki review eval run: arm A and arm B side by side, or the same arm twice, whose runs
      are numbered on so the spread compares them. With one folder the report is written into it, else into --out.
      Also writes scores.json, which counts confirmed cases only. A case without permission is left out.
  loki review eval misses [--repo DIR] [--json]
      For each bug fix: the change that let the bug in and, for each check that change passed, whether it entered the lines
      the fix later changed. Later commits not known to be fixes are listed and counted apart. Reads the cases and the run record; calls no model and no network, and writes nothing.
A folder not named is under this repository's own record on this machine: review-eval/cases and review-eval/results.
Exit: 0 done, 1 nothing to do or a run failed, 2 usage error.
`;
const writeJson = (p: string, v: unknown): void => writeAtomic(p, JSON.stringify(v, null, 2) + "\n"); // whole or not at all: the Hub reads these files while they are written
export interface EvalDeps { out: (s: string) => void; err: (s: string) => void; cwd: string; now?: () => number; env?: NodeJS.ProcessEnv; reviewed?: (sha: string) => boolean | null; gh?: GhRead }
const DEPS: EvalDeps = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), cwd: process.cwd() };
export async function runReviewEval(argv: string[], d: EvalDeps = DEPS): Promise<number> {
  const sub = argv[0];
  let a: ReturnType<typeof parseArgs>["values"], pos: string[] = [];
  try {
    const parsed = parseArgs({ args: argv.slice(1), options: { repo: { type: "string" }, out: { type: "string" }, max: { type: "string" }, healthy: { type: "string" }, cases: { type: "string" }, bug: { type: "string" }, arm: { type: "string" }, runs: { type: "string" }, model: { type: "string" }, results: { type: "string", multiple: true }, "failure-type": { type: "string" }, stack: { type: "string" }, risk: { type: "string" }, labeller: { type: "string" }, all: { type: "boolean" }, refuse: { type: "boolean" }, json: { type: "boolean" }, "include-held": { type: "boolean" }, help: { type: "boolean", short: "h" } }, strict: true, allowPositionals: sub === "confirm" || sub === "permit" });
    a = parsed.values; pos = parsed.positionals;
  } catch (e) { d.err(`loki review eval: ${(e as Error).message}\n${USAGE}`); return 2; }
  if (a.help || !sub || sub === "--help" || sub === "-h") { d.out(USAGE); return sub ? 0 : 2; }
  const int = (v: unknown, dflt: number): number | null => (v === undefined ? dflt : /^\d+$/.test(String(v)) && Number(v) > 0 ? Number(v) : null);
  const repo = resolve(d.cwd, String(a.repo ?? "."));
  const pulls = () => pullReader(repo, d.gh ?? ((args) => ghText(args, d.env ?? process.env, "github.com")));
  if (sub === "build") {
    const max = int(a.max, 500), healthyArg = a.healthy === undefined ? null : int(a.healthy, 0);
    if (max === null || (a.healthy !== undefined && healthyArg === null)) { d.err(`loki review eval build: --max and --healthy take a positive whole number\n`); return 2; }
    let res: ReturnType<typeof buildCases>; const read = pulls();
    try { res = buildCases(repo, { max, ...(healthyArg === null ? {} : { healthy: healthyArg }), reviewed: d.reviewed ?? ((sha) => { const p = read(sha); return typeof p === "string" ? null : byOthers(p.reviews, p.author).length > 0; }), ...(d.now ? { now: d.now() } : {}) }); } catch (e) { d.err(`loki review eval build: ${(e as Error).message}\n`); return 1; }
    const bugs = res.cases.filter((c) => c.kind === "bug"), healthy = res.cases.filter((c) => c.kind === "healthy");
    const outDir = a.out === undefined ? join(evalHome(repo), "cases") : resolve(d.cwd, String(a.out)); mkdirSync(outDir, { recursive: true });
    const kept = new Set(readCases(outDir).cases.filter((c) => c.confirmed || c.permission !== NOT_STATED || c.labeller !== NOT_STATED).map((c) => c.id)); // what a person said is never written over
    for (const c of [...bugs, ...healthy]) if (!kept.has(c.id)) writeJson(join(outDir, `${c.id}.json`), c);
    for (const sha of res.blamed) { const was = `healthy-${sha.slice(0, 12)}`; if (!kept.has(was)) rmSync(join(outDir, `${was}.json`), { force: true }); } // an earlier build's "no fix blames it" is no longer so
    d.out(`review eval build: ${bugs.length} bug case(s) from ${res.fixes} fix commit(s) and ${healthy.length} healthy case(s) in the last ${max} commits, written to ${outDir}\n`);
    d.out(`  left out as healthy cases: ${res.left_out.young} younger than ${STAY_DAYS} days, ${res.left_out.unreviewed} merged without review, ${res.left_out.not_read} whose reviews could not be read\n`);
    for (const s of res.skipped) d.out(`  skipped: ${s}\n`);
    d.out("Every case is unconfirmed: read each one, then run loki review eval confirm <id> (or delete the file) before you trust a number.\n");
    d.out("A case is used only with permission: run loki review eval permit <id> (or --all).\n");
    return bugs.length + healthy.length ? 0 : 1;
  }
  if (sub === "propose") {
    const casesDir = join(evalHome(repo), "cases"), proposed: string[] = [], skipped: string[] = [];
    for (const note of loadLessons(repo)) {
      if (!/^tb-[0-9a-f]{12}$/.test(note.id) || existsSync(join(casesDir, `${note.id}.json`))) continue;
      const c = caseFromTakenBack(repo, note);
      if (typeof c === "string") { skipped.push(c); continue; }
      mkdirSync(casesDir, { recursive: true }); writeJson(join(casesDir, `${c.id}.json`), c); proposed.push(c.id);
    }
    if (a.json) { d.out(JSON.stringify({ proposed, skipped }, null, 2) + "\n"); return 0; }
    const n = proposed.length;
    d.out(n ? `Proposed ${n} case${n === 1 ? "" : "s"} from changes that were taken back. A person confirms each with loki review eval confirm <id>, or on the Knowledge tab of the repository.\n` : "Proposed no new case from changes that were taken back.\n");
    for (const id of proposed) d.out(`  ${id}\n`);
    for (const s of skipped) d.out(`${s}\n`);
    return 0;
  }
  if (sub === "confirm") {
    if (agentSeated(d.env ?? process.env)) { d.err("Only a person can confirm a case.\n"); return 1; }
    const id = pos[0];
    if (!id || pos.length > 1 || !/^[A-Za-z0-9_.-]{1,80}$/.test(id)) { d.err(`loki review eval confirm: one case id is required\n`); return 2; }
    const file = join(a.cases === undefined ? join(evalHome(repo), "cases") : resolve(d.cwd, String(a.cases)), `${id}.json`);
    let v: unknown; try { v = JSON.parse(readFileSync(file, "utf8")); } catch { d.err(`loki review eval confirm: no readable case ${id}\n`); return 1; }
    const c = caseOf(v); if (typeof c === "string") { d.err(`loki review eval confirm: ${id}: ${c}\n`); return 1; }
    const bug = typeof a.bug === "string" ? oneLine(a.bug) : "";
    if (a.risk !== undefined && !["low", "medium", "high"].includes(String(a.risk))) { d.err(`loki review eval confirm: --risk is low, medium or high\n`); return 2; }
    const labels: Record<string, string> = {};
    for (const [flag, key] of [["failure-type", "failure_type"], ["stack", "stack"], ["risk", "risk"], ["labeller", "labeller"]] as const) { const v = a[flag], t = typeof v === "string" ? oneLine(v, 80) : ""; if (t) labels[key] = t; }
    writeJson(file, { ...c, ...labels, ...(c.confirmed ? {} : { confirmed_at: new Date().toISOString() }), confirmed: true, ...(bug ? { bug } : {}) });
    d.out(`Confirmed ${id}: ${bug || c.bug || "a healthy change"}\n`);
    if (!mayUse(c)) d.out(`It is not used until a person runs loki review eval permit ${id}.\n`);
    return 0;
  }
  if (sub === "misses") {
    const { missRows, renderMisses } = await import("./review_misses.ts"), res = await missRows(repo);
    if ("error" in res) { d.err(`loki review eval misses: ${res.error}\n`); return 1; }
    d.out(a.json ? JSON.stringify(res, null, 2) + "\n" : renderMisses(res.rows, res.complete));
    return res.rows.length ? 0 : 1;
  }
  if (sub === "permit") {
    if (agentSeated(d.env ?? process.env)) { d.err("Only a person can give or take away permission for a case.\n"); return 1; }
    if (a.all ? pos.length > 0 : pos.length === 0) { d.err("loki review eval permit: name the case ids, or give --all\n"); return 2; }
    if (pos.some((id) => !/^[A-Za-z0-9_.-]{1,80}$/.test(id))) { d.err("loki review eval permit: not a case id\n"); return 2; }
    const casesDir = a.cases === undefined ? join(evalHome(repo), "cases") : resolve(d.cwd, String(a.cases)); if (!existsSync(casesDir)) { d.err(`loki review eval permit: no such folder: ${casesDir}\n`); return 2; }
    const permission: Permission = a.refuse ? "refused" : "granted";
    const ids = a.all ? readCases(casesDir).cases.filter((c) => a.refuse || c.permission === NOT_STATED).map((c) => c.id) : pos;
    let done = 0, failed = 0;
    for (const id of ids) {
      const file = join(casesDir, `${id}.json`);
      let v: unknown = null; try { v = JSON.parse(readFileSync(file, "utf8")); } catch { /* said below */ }
      const c = caseOf(v); if (typeof c === "string") { d.err(`loki review eval permit: no readable case ${id}\n`); failed++; continue; }
      writeJson(file, { ...c, permission, permission_at: new Date((d.now ?? Date.now)()).toISOString() }); done++;
    }
    d.out(`Permission ${permission} for ${done} case(s).\n`);
    return failed || !done ? 1 : 0;
  }
  if (sub === "run") {
    const arm = String(a.arm ?? "").toUpperCase(), runs = int(a.runs, 3);
    if ((arm !== "A" && arm !== "B" && arm !== "H") || runs === null) { d.err(`loki review eval run: --arm A|B|H is required; --runs takes a positive whole number\n`); return 2; }
    const casesDir = a.cases === undefined ? join(evalHome(repo), "cases") : resolve(d.cwd, String(a.cases)); if (!existsSync(casesDir)) { d.err(`loki review eval run: no such folder: ${casesDir}\n`); return 2; }
    const { cases, bad } = readCases(casesDir); for (const b of bad) d.err(`  ignored: ${b}\n`);
    const asked = cases.filter((c) => a["include-held"] || !c.held_back), todo = asked.filter(mayUse);
    for (const c of asked) if (!mayUse(c)) d.err(`  refused: ${c.id}: permission ${c.permission}\n`);
    if (todo.length < asked.length) d.err("A person allows a case with loki review eval permit <id> (or --all).\n");
    if (!todo.length) { d.err("loki review eval run: no case to review\n"); return 1; }
    const model = arm === "H" ? null : (typeof a.model === "string" && a.model.trim()) || roleModel("review", process.env, "claude") || null;
    const now = d.now ?? Date.now, stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
    const outDir = a.out === undefined ? join(evalHome(repo), "results", `${stamp}-arm${arm}`) : resolve(d.cwd, String(a.out)); mkdirSync(outDir, { recursive: true });
    writeJson(join(outDir, "cases.json"), todo);
    const recs: ReviewRecord[] = [];
    const save = (): void => writeFileSync(join(outDir, "reviews.jsonl"), recs.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    if (arm === "H") { // what was written then does not change: each case is read once
      const read = pulls();
      for (const c of todo) {
        const r = pastReview(repo, c, read, now); recs.push(r); save();
        d.out(`  ${c.id}: ${r.ok ? `${r.findings.length} comment(s) before the merge` : `not measured (${r.reason})`}\n`);
      }
      d.out(`review eval run: ${YOUR_REVIEWS}, ${todo.length} case(s), ${recs.filter((r) => !r.ok).length} not measured; results in ${outDir}\n`);
      return recs.some((r) => r.ok) ? 0 : 1;
    }
    // The reviewer runs in a process group of its own, so a stop has to end it here, and the extracted tree with it.
    const stop = new AbortController(), halt = (): void => stop.abort(), flags = globalThis as Record<symbol, unknown>, owns = Symbol.for("loki.ownsStopSignals"), owned = flags[owns];
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    flags[owns] = true; for (const s of signals) process.on(s, halt);
    try {
      for (let k = 1; k <= runs && !stop.signal.aborted; k++) for (const c of todo) {
        const r = await reviewCase(repo, c, arm, k, model, now, stop.signal);
        if (stop.signal.aborted) break;
        recs.push(r); save();
        d.out(`  ${c.id} run ${k}: ${r.ok ? `${r.findings.length} finding(s)` : `not run (${r.reason})`}\n`);
      }
      await new Promise<void>((done) => setImmediate(done)); // a stop that arrived during the last case is heard before its handler goes
    } finally { for (const s of signals) process.off(s, halt); flags[owns] = owned; }
    if (stop.signal.aborted) { d.out(`review eval run: stopped after ${recs.length} review(s); what finished is in ${outDir}\n`); return 130; }
    d.out(`review eval run: arm ${arm}, ${todo.length} case(s) x ${runs} run(s), ${recs.filter((r) => !r.ok).length} not run; results in ${outDir}\n`);
    return recs.some((r) => r.ok) ? 0 : 1;
  }
  if (sub === "report") {
    const home = evalHome(repo), kept = join(home, "results");
    const dirs = a.results !== undefined ? (a.results as string[]).map((x) => resolve(d.cwd, x)) : existsSync(kept) ? readdirSync(kept).sort().map((x) => join(kept, x)).filter((x) => existsSync(join(x, "reviews.jsonl"))) : [];
    if (!dirs.length) { d.err("loki review eval report: no results yet; run loki review eval run first, or name a folder with --results\n"); return 1; }
    const merged = mergeResults(dirs);
    if (typeof merged === "string") { d.err(`loki review eval report: ${merged}\n`); return 1; }
    // a case confirmed (or reworded) after its run counts as it stands now
    const current = new Map((existsSync(join(home, "cases")) ? readCases(join(home, "cases")).cases : []).map((c) => [c.id, c]));
    const held = merged.cases.map((c) => { const k = current.get(c.id); return k && k.base === c.base && k.head === c.head ? k : c; });
    const cases = held.filter(mayUse), ids = new Set(cases.map((c) => c.id)), recs = merged.recs.filter((r) => ids.has(r.case)), rep = armReports(cases, recs);
    if (cases.length < held.length) d.err(`loki review eval report: ${held.length - cases.length} case(s) left out, no permission to use them (loki review eval permit)\n`);
    if (held.length && !cases.length) {
      // the earlier score is not kept for cases that may not be used
      mkdirSync(home, { recursive: true });
      writeJson(join(home, "scores.json"), scoresOf([], [], held[0]?.repository ?? basename(repo), new Date((d.now ?? Date.now)()).toISOString()));
      return 1;
    }
    const stamp = new Date((d.now ?? Date.now)()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
    const outDir = dirs.length === 1 && a.out === undefined ? dirs[0]! : a.out === undefined ? join(home, "reports", stamp) : resolve(d.cwd, String(a.out)); mkdirSync(outDir, { recursive: true });
    writeJson(join(outDir, "report.json"), rep); writeFileSync(join(outDir, "report.md"), renderReport(rep, cases), "utf8"); writeFileSync(join(outDir, "grader-sample.md"), graderSample(cases, recs), "utf8");
    mkdirSync(home, { recursive: true });
    writeJson(join(home, "scores.json"), scoresOf(cases, recs, cases[0]?.repository ?? basename(repo), new Date((d.now ?? Date.now)()).toISOString()));
    d.out(a.json ? JSON.stringify(rep, null, 2) + "\n" : renderReport(rep, cases) + (dirs.length > 1 ? `\nReport written to ${outDir}\n` : ""));
    return 0;
  }
  d.err(`loki review eval: unknown subcommand ${sub}\n${USAGE}`); return 2;
}
