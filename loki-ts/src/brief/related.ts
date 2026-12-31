// How a set of open tickets depend on, repeat or contradict each other, worked out before any of them is run: from the code each one would touch
// (committed files only, read with git), the contracts between the repositories of a workspace (knowledge/edges.ts) and the ticket texts. No model
// call. New file: plan/orders.ts orders the parts of one request and knowledge/edges.ts reads repositories; neither compares tickets.
// What is certain is used: the order is followed, an exact copy is not run twice. What is likely is only shown. A contradiction is a guess from the words, so it is shown and both run.
import { join } from "node:path";
import { dependencyEvidence, type Edge, type RepoRef } from "../knowledge/edges.ts";
import { workspaceOf } from "../plan/orders.ts";
import type { RunOpts, RunResult } from "../commands/queue.ts";
import { stacksOn } from "../commands/issues_epic.ts";
import { symbolSpans } from "../util/context_pack.ts";
import { redactSecrets } from "../util/redact.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { isTestSidePath } from "../util/test_file_text.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { slugOnHost } from "../util/code_host.ts";

export interface Ticket { number: number; title: string; body: string }
/** A repository as it is read: `ref` is the commit the runs start from (HEAD when not given). `name` "." is the tickets' own repository. */
export interface CodeRepo { name: string; dir: string; ref?: string }
export interface Site { repo: string; path: string; line: number }
export type Certainty = "certain" | "likely";
export type Finding =
  | { kind: "order"; certainty: Certainty; first: number; then: number; why: string }
  | { kind: "duplicate"; certainty: Certainty; keep: number; copy: number; why: string }
  | { kind: "contradiction"; certainty: Certainty; a: number; b: number; on: string; why: string; sides: [string, string] };

const MAX_SUBJECTS = 16, MAX_HITS = 8, MAX_FILE_BYTES = 262_144;
const clip = (s: string, n = 200): string => { const one = redactSecrets(s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x1f\x7f]+/g, " ")).replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n - 3)}...` : one; };
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------- the ticket text ----------
/** The ticket's own lines: fenced blocks and quoted lines are examples or someone else's words, and HTML comments are not seen on the tracker. */
function ownLines(t: Ticket): string[] {
  const own = `${t.title}\n${t.body}`.replace(/```[\s\S]*?(?:```|$)|(`[^`\n]*`)|<!--[\s\S]*?(?:-->|$)/g, (m, code: string | undefined) => code ?? (m.startsWith("```") ? "\n" : " "));
  return own.split("\n").filter((l) => !/^\s*>/.test(l));
}
const inSentences = (l: string): string[] => l.split(/(?<=[.!?;])\s+/).map((s) => s.trim()).filter(Boolean);
/** A line that only states a relation of this ticket. Anything more (a question, a hedge, a negation) makes it likely at most. */
const DECLARED = /^\s*(?:[-*+]\s+)?(?:this(?:\s+(?:issue|ticket|one))?(?:\s+is)?(?:\s+a)?\s+)?(?:depends on|blocked by|requires|blocks|duplicate of|duplicates)\s+#\d+(?:\s*(?:,|and|&)\s*#\d+)*\s*[.!]?\s*$/i;
const CODE_SHAPE = /(?<![\w./-])(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,8}\b|(?<![\w/])\/(?:[\w.{}:-]+\/)*[\w{}:-]{2,}|\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g;
/** The names a ticket writes that look like code: whatever is in backticks, and paths, routes, camelCase and snake_case words. */
function subjectsOf(lines: readonly string[]): Map<string, { quoted: boolean }> {
  const out = new Map<string, { quoted: boolean }>();
  const add = (raw: string, quoted: boolean): void => {
    const s = raw.replace(/\(\)$/, "").replace(/[.,:]+$/, "");
    if (s.length < 3 || s.length > 80 || !/^[A-Za-z0-9_./:{}-]+$/.test(s) || !/[A-Za-z]/.test(s) || out.size >= MAX_SUBJECTS * 2) return;
    if (quoted || !out.has(s)) out.set(s, { quoted });
  };
  for (const l of lines) for (const m of l.matchAll(/`([^`\n]{1,90})`/g)) add(m[1]!, true);
  for (const l of lines) for (const m of l.replace(/https?:\/\/\S+/g, " ").matchAll(CODE_SHAPE)) add(m[0], false);
  return new Map([...out].slice(0, MAX_SUBJECTS));
}

const FILLER = "(?:(?:a|an|the|this|new|our|existing)\\s+){0,2}(?:(?!(?:to|in|for|on|from|of|into|with)\\b)[\\w-]+\\s+)?";
const governs = (verbs: string, subject: string): RegExp => new RegExp(`\\b(?:${verbs})\\s+${FILLER}\`?${esc(subject)}(?:\\(\\))?(?![\\w/-]|\\.\\w)`, "i");
const CREATE = "add|adds|adding|create|creates|introduce|introduces|implement|implements|expose|exposes|define|defines|new";
const KEEP = `${CREATE}|enable|enables|keep|keeps|show|shows|require|requires|allow|allows|restore|restores`;
const DROP = "remove|removes|delete|deletes|disable|disables|drop|drops|hide|hides|forbid|forbids|deprecate|deprecates";
const NEGATED = /\b(?:not|never|don't|doesn't|shouldn't|mustn't|no need to|stop)\s+$/i;
/** Whether a sentence asks for the subject to be there (+1) or gone (-1). */
function stance(sentence: string, subject: string): 1 | -1 | null {
  for (const [verbs, sign] of [[KEEP, 1], [DROP, -1]] as const) {
    const m = governs(verbs, subject).exec(sentence);
    if (m) return NEGATED.test(sentence.slice(0, m.index)) ? (-sign as 1 | -1) : sign;
  }
  return null;
}
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hour: 3_600_000, hours: 3_600_000, day: 86_400_000, days: 86_400_000 };
/** The value a sentence sets the subject to: a number (times compared in one unit), a switch or a quoted word. */
function valueFor(sentence: string, subject: string): string | null {
  const asks = /\b(?:set|sets|change|changes|raise|lower|increase|decrease|reduce|bump|make)\b/i.test(sentence);
  const link = asks ? "(?:\\bto\\b|=|\\bshould be\\b|\\bmust be\\b)" : "(?:=|\\bshould be\\b|\\bmust be\\b|\\bdefaults? to\\b)";
  const m = new RegExp(`${esc(subject)}(?![\\w])[^\\n]{0,40}?${link}\\s*[\`"']?(-?\\d+(?:\\.\\d+)?(?:\\s*(?:ms|secs?|seconds?|mins?|minutes?|hours?|days?|[smh]|KB|MB|GB)\\b|\\s*%)?|true\\b|false\\b|on\\b|off\\b)`, "i").exec(sentence);
  if (!m) return null;
  const v = m[1]!.toLowerCase().replace(/\s+/g, ""), n = /^(-?[\d.]+)([a-z]+)$/.exec(v);
  return n && UNIT_MS[n[2]!] !== undefined ? `${Number(n[1]) * UNIT_MS[n[2]!]!}ms` : v;
}

// ---------- the code ----------
interface Tree { repo: CodeRepo; files: string[] }
/** Committed files and searches, at the repository's ref. Null: it could not be read, so nothing may be called absent. */
function treeOf(repo: CodeRepo): Tree | null {
  const r = safeGitSpawn(repo.dir, ["ls-tree", "-r", "-z", "--name-only", repo.ref ?? "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? { repo, files: r.stdout.split("\0").filter(Boolean) } : null;
}
function grep(t: Tree, needle: string): { path: string; line: number }[] | null {
  const word = /^\w+$/.test(needle) ? ["-w"] : [];
  const r = safeGitSpawn(t.repo.dir, ["grep", "-n", "-I", "-F", ...word, "-e", needle, t.repo.ref ?? "HEAD"], { encoding: "utf8" });
  if (r.status === 1) return [];
  if (r.status !== 0) return null;
  return r.stdout.split("\n").flatMap((l) => { const m = /^[^:]+:(.*?):(\d+):/.exec(l); return m ? [{ path: m[1]!, line: Number(m[2]) }] : []; });
}
const blob = (t: Tree, path: string): string => {
  const r = safeGitSpawn(t.repo.dir, ["cat-file", "blob", `${t.repo.ref ?? "HEAD"}:${path}`], { encoding: "utf8", maxBuffer: MAX_FILE_BYTES });
  return r.status === 0 ? r.stdout : "";
};
interface Looked { sites: Site[]; absent: boolean }
/** Where one name is in the code: the files it names, else the files that define it, else the few that mention it. */
function look(trees: readonly Tree[], readAll: boolean, subject: string): Looked {
  const named = trees.flatMap((t) => t.files.filter((f) => f === subject || (/\.\w+$/.test(subject) && f.endsWith(`/${subject}`))).map((path) => ({ repo: t.repo.name, path, line: 1 })));
  if (named.length) return { sites: named.length <= 3 ? named : [], absent: false };
  const sites: Site[] = [];
  let found = false, failed = !readAll;
  for (const t of trees) {
    const hits = grep(t, subject);
    if (hits === null) { failed = true; continue; }
    if (!hits.length) continue;
    found = true;
    const first = new Map<string, number>();
    for (const h of hits) if (!isTestSidePath(h.path) && !first.has(h.path)) first.set(h.path, h.line);
    const paths = [...first.keys()].slice(0, 40), defines = paths.flatMap((p) => symbolSpans(p, blob(t, p)).filter((s) => s.name.split(".").pop() === subject).map((s) => ({ repo: t.repo.name, path: p, line: s.start })));
    sites.push(...(defines.length ? defines : first.size <= MAX_HITS ? [...first].map(([path, line]) => ({ repo: t.repo.name, path, line })) : []));
  }
  return { sites: sites.slice(0, MAX_HITS), absent: !found && !failed && trees.length > 0 };
}
/** The files a script file imports by a relative path, among the tracked ones. */
function imports(t: Tree, path: string): string[] {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return [];
  let found: { path: string }[] = [];
  try { found = new Bun.Transpiler({ loader: /\.tsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "ts" : "jsx" }).scanImports(blob(t, path)); } catch { return []; }
  const has = new Set(t.files);
  return found.flatMap((i) => {
    if (!i.path.startsWith(".")) return [];
    const at = join(path, "..", i.path), stem = at.replace(/\.[cm]?js$/, "");
    const hit = [at, ...[".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.js"].map((x) => stem + x)].find((c) => has.has(c));
    return hit ? [hit] : [];
  });
}

// ---------- the findings ----------
interface Read { t: Ticket; lines: string[]; subjects: Map<string, { quoted: boolean }>; sites: Map<string, Site>; text: string; words: Set<string> }
const at = (s: Site): string => `${s.repo === "." ? "" : `${s.repo}/`}${s.path}:${s.line}`;
const STOP = new Set("the and for with that this from when should must have has not are was were will can but all any its into then than also able make need needs add new use user users page issue ticket please currently expected actual steps bug feature".split(" "));
const jaccard = (a: Set<string>, b: Set<string>): number => { let n = 0; for (const x of a) if (b.has(x)) n++; return a.size + b.size - n === 0 ? 0 : n / (a.size + b.size - n); };
const said = (r: Read, subject: string): string | undefined => r.lines.find((l) => l.includes(subject));

export function relateTickets(tickets: readonly Ticket[], repos: readonly CodeRepo[], edges: readonly Edge[] = []): { findings: Finding[]; notes: string[] } {
  const notes: string[] = [];
  const trees = repos.flatMap((r) => { const t = treeOf(r); if (!t) notes.push(`the code of ${r.name === "." ? "this repository" : r.name} could not be read, so nothing is called missing from it`); return t ? [t] : []; });
  const readAll = trees.length === repos.length && trees.length > 0;
  const known = new Map<string, Looked>();
  const looked = (s: string): Looked => { let v = known.get(s); if (!v) known.set(s, (v = look(trees, readAll, s))); return v; };
  const reads: Read[] = [...tickets].sort((a, b) => a.number - b.number).map((t) => {
    const lines = ownLines(t).flatMap(inSentences), subjects = subjectsOf(lines), sites = new Map<string, Site>();
    for (const s of subjects.keys()) for (const site of looked(s).sites) sites.set(`${site.repo}\0${site.path}`, site);
    const text = `${t.title} ${t.body}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return { t, lines, subjects, sites, text, words: new Set(text.split(" ").filter((w) => w.length > 2 && !STOP.has(w))) };
  });
  const out: Finding[] = [], byNumber = new Map(reads.map((r) => [r.t.number, r]));
  const order = (first: number, then: number, certainty: Certainty, why: string): void => {
    if (first === then || out.some((f) => f.kind === "order" && f.first === first && f.then === then && (f.certainty === "certain" || certainty === "likely"))) return;
    out.push({ kind: "order", certainty, first, then, why });
  };
  const duplicate = (keep: number, copy: number, certainty: Certainty, why: string): void => {
    if (!out.some((f) => f.kind === "duplicate" && f.keep === keep && f.copy === copy && (f.certainty === "certain" || certainty === "likely"))) out.push({ kind: "duplicate", certainty, keep, copy, why });
  };

  // what a person wrote down: certain only when a line states it and nothing else
  for (const r of reads) for (const line of ownLines(r.t)) {
    const certainty: Certainty = DECLARED.test(line) ? "certain" : "likely";
    for (const l of inSentences(line.replace(/`[^`]*`/g, " "))) for (const m of l.matchAll(/\b(depends on|blocked by|requires|blocks|duplicate of|duplicates)\s+#(\d+)\b/gi)) {
      const other = Number(m[2]), verb = m[1]!.toLowerCase();
      if (!byNumber.has(other) || other === r.t.number || /(?:\b(?:not|no longer|never)\b|n['\u2019]t\b)[^.]{0,20}$/i.test(l.slice(0, m.index))) continue;
      const why = `#${r.t.number} says "${clip(l, 140)}"`;
      // a duplicate declaration is about the ticket that makes it: that one is the copy
      if (verb.startsWith("duplicate")) duplicate(other, r.t.number, certainty, why);
      else if (verb === "blocks") order(r.t.number, other, certainty, why);
      else order(other, r.t.number, certainty, why);
    }
  }

  // a name no committed file has, that one ticket adds and another uses
  const mentions = new Map<string, Read[]>();
  for (const r of reads) for (const s of r.subjects.keys()) mentions.set(s, [...(mentions.get(s) ?? []), r]);
  for (const [s, rs] of mentions) {
    if (rs.length < 2) continue;
    const makers = rs.filter((r) => r.lines.some((l) => governs(CREATE, s).test(l) && stance(l, s) === 1));
    const users = rs.filter((r) => !makers.includes(r) && !r.lines.some((l) => stance(l, s) === -1));
    const quoted = rs.every((r) => r.subjects.get(s)!.quoted);
    if (makers.length === 1) for (const u of users) {
      const sure = quoted && looked(s).absent;
      order(makers[0]!.t.number, u.t.number, sure ? "certain" : "likely", sure
        ? `\`${s}\` is in no committed file; #${makers[0]!.t.number} adds it ("${clip(said(makers[0]!, s) ?? "", 90)}") and #${u.t.number} uses it ("${clip(said(u, s) ?? "", 90)}")`
        : `#${makers[0]!.t.number} adds \`${s}\` and #${u.t.number} mentions it`);
    }
    for (let i = 1; i < makers.length; i++) duplicate(makers[0]!.t.number, makers[i]!.t.number, "likely", `both add \`${s}\``);
  }

  // contracts between repositories, then imports inside one: the side that is used comes first
  for (const a of reads) for (const b of reads) {
    if (a === b) continue;
    for (const e of edges) {
      if (e.from === e.to || !e.from || !e.to) continue;
      const use = [...b.sites.values()].find((s) => s.repo === e.from && s.path === e.path), own = [...a.sites.values()].find((s) => s.repo === e.to);
      if (use && own) order(a.t.number, b.t.number, "likely", `${e.from} uses ${clip(e.name, 80)} from ${e.to} (${e.from}/${e.path}:${e.line}); #${a.t.number} touches ${at(own)}, #${b.t.number} touches ${at(use)}`);
    }
  }
  const imported = new Map<string, string[]>();
  for (const b of reads) for (const s of b.sites.values()) {
    const t = trees.find((x) => x.repo.name === s.repo), key = `${s.repo}\0${s.path}`;
    if (!t) continue;
    if (!imported.has(key)) imported.set(key, imports(t, s.path));
    for (const dep of imported.get(key)!) for (const a of reads) {
      if (a !== b && a.sites.has(`${s.repo}\0${dep}`) && !b.sites.has(`${s.repo}\0${dep}`) && !a.sites.has(key)) order(a.t.number, b.t.number, "likely", `${at(s)} (#${b.t.number}) imports ${dep} (#${a.t.number})`);
    }
  }

  // the same request twice, and requests that cannot both be true
  for (let i = 0; i < reads.length; i++) for (let j = i + 1; j < reads.length; j++) {
    const a = reads[i]!, b = reads[j]!;
    if (a.text === b.text && a.text.length >= 30) duplicate(a.t.number, b.t.number, "certain", "the two have the same title and text");
    else {
      const shared = [...a.sites.keys()].filter((k) => b.sites.has(k)), alike = jaccard(a.words, b.words), titles = jaccard(new Set(a.t.title.toLowerCase().split(/\W+/).filter(Boolean)), new Set(b.t.title.toLowerCase().split(/\W+/).filter(Boolean)));
      if (alike >= 0.6 || (shared.length > 0 && (alike >= 0.4 || titles >= 0.6))) duplicate(a.t.number, b.t.number, "likely", `their words are ${Math.round(alike * 100)}% the same${shared.length ? `, both touch ${at(a.sites.get(shared[0]!)!)}` : ""}`);
    }
    for (const s of a.subjects.keys()) {
      if (!b.subjects.has(s) || out.some((f) => f.kind === "contradiction" && f.a === a.t.number && f.b === b.t.number)) continue;
      const claims = (r: Read): { line: string; stance: 1 | -1 | null; value: string | null }[] => r.lines.filter((l) => l.includes(s)).map((line) => ({ line, stance: stance(line, s), value: valueFor(line, s) }));
      for (const x of claims(a)) {
        const y = claims(b).find((c) => (x.value !== null && c.value !== null && x.value !== c.value) || (x.stance !== null && c.stance !== null && x.stance !== c.stance));
        if (!y) continue;
        const where = looked(s).sites[0];
        out.push({ kind: "contradiction", certainty: "likely", a: a.t.number, b: b.t.number, on: s, why: where ? `\`${s}\` is at ${at(where)}` : `\`${s}\` was not found in the code`, sides: [clip(x.line), clip(y.line)] });
        break;
      }
    }
  }

  // certain orders that wait on each other cannot be followed: they are only shown
  const certain = out.filter((f): f is Finding & { kind: "order" } => f.kind === "order" && f.certainty === "certain");
  const reaches = (from: number, to: number, seen = new Set<number>()): boolean => from === to || (!seen.has(from) && !!seen.add(from) && certain.some((f) => f.first === from && reaches(f.then, to, seen)));
  for (const f of certain.filter((f) => reaches(f.then, f.first))) { f.certainty = "likely"; f.why = `${f.why}. These tickets wait on each other, so this order is not followed`; }
  return { findings: out, notes };
}

export function renderRelated(findings: readonly Finding[], notes: readonly string[] = []): string {
  const rank = { contradiction: 0, order: 1, duplicate: 2 };
  const L = [...findings].sort((a, b) => rank[a.kind] - rank[b.kind] || (a.certainty === b.certainty ? 0 : a.certainty === "certain" ? -1 : 1)).flatMap((f) => {
    if (f.kind === "order") return [`  ${f.certainty}: #${f.first} comes before #${f.then}${f.certainty === "likely" ? " (shown only)" : ""}: ${f.why}`];
    if (f.kind === "duplicate") return [`  ${f.certainty}: #${f.copy} is the same request as #${f.keep}${f.certainty === "likely" ? " (shown only, both run)" : ""}: ${f.why}`];
    return [`  ${f.certainty}: #${f.a} and #${f.b} contradict each other (shown only, both run): ${f.why}`, `      #${f.a}: ${f.sides[0]}`, `      #${f.b}: ${f.sides[1]}`];
  });
  return [`Between these tickets: ${findings.length ? "" : "no order, duplicate or contradiction found"}`.trim(), ...L, ...notes.map((n) => `  note: ${n}`)].join("\n") + "\n";
}

// ---------- the run ----------
/** The tickets' repository, and the other members of its workspace. */
function reposFor(repoDir: string, home: { dir: string; ref?: string }, notes: string[]): CodeRepo[] {
  const repos: CodeRepo[] = [{ name: ".", ...home }];
  try { const ws = workspaceOf(repoDir); if (ws) repos.push(...ws.repos.map((r) => ({ name: r.name, dir: r.dir }))); }
  catch (e) { notes.push(`the workspace could not be read: ${clip((e as Error).message)}`); }
  return repos;
}
function analyse(tickets: readonly Ticket[], repos: readonly CodeRepo[]): { findings: Finding[]; notes: string[] } {
  let edges: Edge[] = [];
  const notes: string[] = [];
  if (repos.length > 1) {
    const refs: RepoRef[] = repos.map((r) => ({ name: r.name, dir: r.dir }));
    try { edges = dependencyEvidence(refs, []); } catch (e) { notes.push(`the contracts between repositories could not be read: ${clip((e as Error).message)}`); }
  }
  const r = relateTickets(tickets, repos, edges);
  return { findings: r.findings, notes: [...notes, ...r.notes] };
}

interface Landed { branch: string | null; ok: boolean }
export interface RunOrder<T> {
  /** The tickets to run, each after those it certainly needs. */
  run: T[];
  /** Not run, with the reason: an exact copy. */
  skipped: { ticket: T; why: string }[];
  report: string;
  /** Holds a ticket's run until those it needs have ended, then builds it on their branch; one whose need did not land is not started. */
  ordered(numberOf: (ref: string) => number, run: (ref: string, opts: RunOpts) => Promise<RunResult>, baseOf: Map<number, string>, prOf: (output: string) => string | null): (ref: string, opts: RunOpts) => Promise<RunResult>;
}
/** What `loki start` with several issues does with the findings. `tickets` is every open one of the set, `run` those this start would build, and
 *  `continuing` those that go on in a pull request they already have (their branch is not this start's to build on). Never throws: a failure of the
 *  analysis leaves the run as it was and says so. */
export function relateRun<T extends Ticket>(o: { tickets: readonly T[]; run: readonly T[]; continuing: ReadonlySet<number>; repoDir: string; code?: { dir: string; ref?: string } }): RunOrder<T> {
  let found: { findings: Finding[]; notes: string[] };
  try {
    const notes: string[] = [], repos = reposFor(o.repoDir, o.code ?? { dir: o.repoDir }, notes), r = analyse(o.tickets, repos);
    found = { findings: r.findings, notes: [...notes, ...r.notes] };
  } catch (e) {
    found = { findings: [], notes: [`the tickets could not be compared (${clip((e as Error).message)}); they run as before`] };
  }
  const stands = new Map<number, number>();
  const root = (n: number): number => { let at = n; while (stands.has(at)) at = stands.get(at)!; return at; };
  for (const f of found.findings) if (f.kind === "duplicate" && f.certainty === "certain" && !stands.has(f.copy)) {
    const keep = root(f.keep);
    if (keep !== f.copy) stands.set(f.copy, keep); // two that name each other: one of them still runs
  }
  const skip = new Map([...stands.keys()].map((n) => [n, `not run: the same request as #${root(n)}`] as const));
  const needs = new Map<number, Set<number>>();
  for (const f of found.findings) if (f.kind === "order" && f.certainty === "certain") {
    const first = root(f.first), then = root(f.then);
    if (first !== then) needs.set(then, new Set([...(needs.get(then) ?? []), first]));
  }
  const left = o.run.filter((t) => !skip.has(t.number)), here = new Set(left.map((t) => t.number)), run: T[] = [];
  // a ticket is queued after every one it needs that runs here: a lane then never waits on a run that has not been taken
  while (left.length) {
    const i = left.findIndex((t) => [...(needs.get(t.number) ?? [])].every((n) => !here.has(n) || run.some((r) => r.number === n)));
    if (i < 0) { run.push(...left.splice(0)); needs.clear(); break; } // copies can join orders into a loop: no order to follow
    run.push(...left.splice(i, 1));
  }
  const skipped = o.tickets.filter((t) => skip.has(t.number) && o.run.some((r) => r.number === t.number)).map((ticket) => ({ ticket, why: skip.get(ticket.number)! }));
  return {
    run, skipped, report: renderRelated(found.findings, found.notes),
    ordered(numberOf, start, baseOf, prOf) {
      const ended = new Map<number, Promise<Landed>>(), end = new Map<number, (l: Landed) => void>();
      for (const t of run) ended.set(t.number, new Promise<Landed>((done) => end.set(t.number, done)));
      /** Every ticket that n's branch holds, through the needs that were built on each other. */
      const below = (n: number): Set<number> => new Set([...(needs.get(n) ?? [])].flatMap((d) => [d, ...below(d)]));
      return async (ref, opts) => {
        const n = numberOf(ref), deps = [...(needs.get(n) ?? [])];
        let landed: Landed = { branch: null, ok: false };
        try {
          const not = (why: string): RunResult => ({ rc: 2, didWork: false, output: `loki: #${n} was not started: ${why}\n` });
          const away = deps.find((d) => !ended.has(d));
          if (away !== undefined) return not(`it needs #${away} first, which this start does not run. Start it after #${away} is merged`);
          if (deps.length && o.continuing.has(n)) return not(`it needs #${deps[0]} first. Start it again after #${deps[0]} is merged`);
          // a need that goes on in its own pull request is never waited for: it may be queued behind this one
          const open = deps.find((d) => o.continuing.has(d));
          if (open !== undefined) return not(`it needs #${open} first, and there is no new branch of #${open} to build on. Start it after #${open} is merged`);
          const got = await Promise.all(deps.map(async (d) => ({ d, ...(await ended.get(d)!) })));
          const bad = got.find((g) => !g.ok);
          if (bad) return not(`it needs #${bad.d} first, and there is no new branch of #${bad.d} to build on. Start it after #${bad.d} is merged`);
          // a stacked pull request has one base: the need that already holds all the others
          const top = got.find((g) => got.every((x) => x.d === g.d || below(g.d).has(x.d)));
          if (got.length && !top) return not(`it needs ${got.map((g) => `#${g.d}`).join(" and ")}, which are not on one branch. Start it after they are merged`);
          if (top?.branch) baseOf.set(n, top.branch);
          const res = await start(ref, top?.branch && opts.pr ? { ...opts, prBase: top.branch } : opts);
          const verdict = res.verdict || (res.rc === 0 ? "COMPLETED" : "FAILED"), branch = res.runId ? `loki/${res.runId}` : null;
          // already there in the code: what needs it builds as usual, on no branch of its own
          const there = verdict.startsWith("ALREADY_SATISFIED");
          landed = { branch: there ? null : branch, ok: there || stacksOn({ id: String(n), title: "", parent: null, cost: "-", outcome: verdict, pr: prOf(res.output), branch }, opts.pr) };
          return res;
        } finally {
          end.get(n)?.(landed);
        }
      };
    },
  };
}

/** The dry run of `loki start` with several issues: the same findings, read with gh and git, nothing run. Prints nothing for any other start. */
export async function relatedPreview(args: readonly string[], cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<number> {
  const { manyIssueRefs } = await import("../commands/issues_run.ts"), { spawnSync } = await import("node:child_process");
  const li = args.indexOf("--label"), lim = args.indexOf("--limit");
  const refs = manyIssueRefs(args[0] && !args[0].startsWith("-") ? args[0] : "", li >= 0 ? args[li + 1] ?? "" : null);
  if (refs === null) return 0;
  if (typeof refs === "string") { out(`tickets: ${refs}\n`); return 0; }
  const gh = (argv: string[]): unknown => {
    const r = spawnSync("gh", argv, { cwd, env, encoding: "utf8", maxBuffer: 32_000_000 });
    try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const fields = "number,title,body";
  const rows = (refs.numbers
    ? refs.numbers.map((n) => gh(["issue", "view", String(n), "--repo", refs.slug, "--json", fields]))
    : gh(["issue", "list", "--repo", refs.slug, "--state", "open", "--label", refs.label!, "--limit", (lim >= 0 && args[lim + 1]) || "30", "--json", fields]) ?? [null]) as ({ number?: unknown; title?: unknown; body?: unknown } | null)[];
  const tickets = rows.flatMap((r) => (r && Number.isInteger(r.number) && typeof r.title === "string" ? [{ number: r.number as number, title: r.title, body: typeof r.body === "string" ? r.body : "" }] : []));
  if (tickets.length !== rows.length) { out(`tickets: not compared, the issues of ${refs.slug} could not be read with gh\n`); return 0; }
  const top = safeGitSpawn(cwd, ["rev-parse", "--show-toplevel"], { encoding: "utf8" }), root = top.status === 0 ? top.stdout.trim() : cwd;
  const mine = slugOnHost(readOriginUrl(root), env)?.toLowerCase() === refs.slug.toLowerCase();
  if (!mine) out(`tickets: this folder is not a checkout of ${refs.slug}, so only the ticket texts are compared\n`);
  const notes: string[] = [];
  const found = analyse(tickets, mine ? reposFor(root, { dir: root }, notes) : []);
  out(renderRelated(found.findings, [...notes, ...found.notes]));
  return 0;
}
