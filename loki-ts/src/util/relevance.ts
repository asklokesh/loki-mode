// Identifier-aware relevance ranking over a repo map (TEN-QUALITY-05). Reads git only for a truncated map (withTrackedNamed) and for the content search (contentSearch).
// Rules: a repo path named in the task (traceback frame, file:line:col, dotted module) ranks first;
// otherwise exact identifier tokens only (camelCase, snake_case, dots, slashes split), weights
// basename stem 3, symbol 2, path segment 1; fixed stopwords; ties keep repo map order.
// CONTENT SEARCH (release A, check P2 in ~/.loki-dev/release-a/checks/files): one bounded git grep for the task's structured identifiers, fused with the
// path ranking by reciprocal rank. Evidence for the understand call only (engine10/stages/plan.ts); every other caller passes no content map and ranks as before.
import { listRepoFiles, type RepoMap } from "../engine10/repomap.ts";
import { safeGit } from "./safe_git.ts";
import { isTestSidePath } from "./test_file_text.ts";

export interface PickedFile { path: string; reason: string }
type Entry = RepoMap["entries"][number];

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "onto", "are", "was", "were", "will", "can", "should", "would", "could",
  "add", "fix", "make", "use", "new", "get", "set", "all", "any", "not", "but", "has", "have", "its", "our", "your", "when", "then",
  "than", "also", "each", "must", "need", "needs", "file", "files", "code", "update", "change", "implement", "create", "support",
  "line", "error", "test", "tests", "bug", "issue", "task", "feature", "please",
]);

const PATH_WEIGHT = 1000;
const EXT_RE = /\.(?:py|ts|tsx|js|jsx|mjs|cjs|go|rs|java|rb|sh|c|cc|cpp|h|hpp|cs|kt|swift|php|md|json|ya?ml|toml)$/;

/** Split identifiers into lowercase word tokens: camelCase, snake_case, dots, slashes, digits. */
export function identTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];
}

/** Task words: identifier tokens longer than 2 chars, minus stopwords, deduplicated. */
export function taskKeywords(task: string): string[] {
  return Array.from(new Set(identTokens(task).filter((w) => w.length > 2 && !STOPWORDS.has(w))));
}

/** Repo paths named in the task: literal paths, optional :line:col, and dotted modules mapped to a path. */
function namedPaths(task: string, entries: Entry[]): Map<string, string> {
  const hits = new Map<string, string>();
  const candidates = task.match(/[A-Za-z0-9_@.\-/]+/g) ?? [];
  for (const raw of candidates) {
    const cand = raw.replace(/^\.\//, "").replace(/[.:]+$/, "");
    if (cand.length < 3) continue;
    if (EXT_RE.test(cand) || cand.includes("/")) {
      for (const e of entries) {
        if (e.path === cand || e.path.endsWith(`/${cand}`)) hits.set(e.path, `path: ${cand}`);
      }
    }
    if (!cand.includes("/") && cand.includes(".")) {
      const parts = cand.split(".");
      for (let n = parts.length; n >= 2; n--) {
        const stem = parts.slice(0, n).join("/");
        const found = entries.filter((e) => {
          const noExt = e.path.replace(EXT_RE, "");
          return noExt === stem || noExt.endsWith(`/${stem}`) || noExt === `${stem}/index` || noExt === `${stem}/__init__`;
        });
        if (found.length > 0) {
          for (const e of found) hits.set(e.path, `module: ${cand}`);
          break;
        }
      }
    }
  }
  return hits;
}

/** Truncated map (cap hit): tracked files past the cap that the task names join the ranking as symbol-less entries. */
function withTrackedNamed(task: string, repoMap: RepoMap, repoDir: string): Entry[] {
  const known = new Set(repoMap.files);
  const rest = listRepoFiles(repoDir, Number.MAX_SAFE_INTEGER).files.filter((f) => !known.has(f)).map((path) => ({ path, symbols: [] as string[] }));
  if (rest.length === 0) return repoMap.entries;
  const hits = namedPaths(task, rest);
  return hits.size === 0 ? repoMap.entries : [...repoMap.entries, ...rest.filter((e) => hits.has(e.path))];
}

/** content: the content weights of contentSearch; with it the path ranking (every scored file, best first) is fused with the content ranking (fuseRrfPinned),
 *  files the task names by path or module staying first. Without it the ranking is exactly the path ranking. */
export function rankRelevant(task: string, repoMap: RepoMap, max: number, repoDir?: string, content?: ReadonlyMap<string, number> | null): PickedFile[] {
  const mapped = repoMap.truncated && repoDir ? withTrackedNamed(task, repoMap, repoDir) : repoMap.entries;
  const known = new Set(mapped.map((e) => e.path)); // L020: a tracked file the task names joins the ranking even when no symbol was found in it
  const bare = repoMap.files.filter((f) => !known.has(f)).map((path) => ({ path, symbols: [] as string[] }));
  const bareHits = bare.length ? namedPaths(task, bare) : new Map<string, string>();
  const entries = bareHits.size ? [...mapped, ...bare.filter((e) => bareHits.has(e.path))] : mapped;
  const words = taskKeywords(task);
  const named = namedPaths(task, entries);
  if (words.length === 0 && named.size === 0 && !content?.size) return [];
  const scored = entries.map((entry, idx) => {
    const segs = entry.path.split("/");
    const stemSet = new Set(identTokens((segs[segs.length - 1] ?? "").replace(EXT_RE, "")));
    const symSet = new Set(entry.symbols.flatMap(identTokens));
    const segSet = new Set(segs.slice(0, -1).flatMap(identTokens));
    let score = 0;
    const matched: string[] = [];
    for (const w of words) {
      const wt = stemSet.has(w) ? 3 : symSet.has(w) ? 2 : segSet.has(w) ? 1 : 0;
      if (wt > 0) { score += wt; matched.push(w); }
    }
    const via = named.get(entry.path);
    if (via) score += PATH_WEIGHT;
    const tail = matched.length ? `matched: ${matched.join(", ")}` : "";
    const reason = via ? (tail ? `${via}; ${tail}` : via) : tail;
    return { path: entry.path, score, idx, reason };
  });
  const ranked = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.idx - b.idx);
  if (!content?.size) return ranked.slice(0, max).map((s) => ({ path: s.path, reason: s.reason }));
  const why = new Map(ranked.map((s) => [s.path, s.reason])), at = new Map(repoMap.files.map((f, i) => [f, i])), order = (p: string): number => at.get(p) ?? Number.MAX_SAFE_INTEGER;
  return fuseRrfPinned(ranked.map((s) => s.path), new Set(ranked.filter((s) => s.score >= PATH_WEIGHT).map((s) => s.path)), content, order, max).map((path) => ({ path, reason: [why.get(path), content.has(path) ? `content: ${content.get(path)}` : ""].filter(Boolean).join("; ") }));
}

// ---- CONTENT SEARCH: the rule check P2 chose (variant V6 and its pinned form S6), copied unchanged. ----
export const CONTENT_CAP = 6;
/** termFiles: identifier -> tracked files containing it (vendor, node_modules, dist, build, third_party already excluded by the grep). totalFiles: tracked file count.
 *  A rare identifier weighs more (at most 3 files 3, 15 files 2, 60 files 1, more or over 5 percent of the files 0); a file's weight is capped at CONTENT_CAP; tests excluded. */
export function contentWeights(termFiles: ReadonlyMap<string, readonly string[]>, totalFiles: number, isTest: (path: string) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  for (const files of termFiles.values()) {
    const df = files.length;
    const w = df === 0 || df > totalFiles * 0.05 ? 0 : df <= 3 ? 3 : df <= 15 ? 2 : df <= 60 ? 1 : 0;
    if (w === 0) continue;
    for (const f of files) if (!isTest(f)) out.set(f, Math.min(CONTENT_CAP, (out.get(f) ?? 0) + w));
  }
  return out;
}
/** pathRanked: every file with a positive path/symbol score, best first. order: repo map position, the tie-break. Reciprocal rank fusion, k = 60. */
export function fuseRrf(pathRanked: readonly string[], content: ReadonlyMap<string, number>, order: (path: string) => number, max: number): string[] {
  const score = new Map<string, number>();
  pathRanked.forEach((p, i) => score.set(p, 1 / (61 + i)));
  [...content.keys()].sort((a, b) => content.get(b)! - content.get(a)! || order(a) - order(b)).forEach((p, i) => score.set(p, (score.get(p) ?? 0) + 1 / (61 + i)));
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || order(a) - order(b)).slice(0, max);
}
/** Files the task names by path or module (path score of PATH_WEIGHT or more) stay first; everything else is fused. */
export function fuseRrfPinned(pathRanked: readonly string[], pinned: ReadonlySet<string>, content: ReadonlyMap<string, number>, order: (path: string) => number, max: number): string[] {
  const head = pathRanked.filter((p) => pinned.has(p));
  const rest = fuseRrf(pathRanked, content, order, Infinity).filter((p) => !pinned.has(p));
  return [...head, ...rest].slice(0, max);
}
const EN_STOP = new Set(("about above after again against almost already also although always another because been before being below between both cannot change changes could currently different doing done during either enough especially every example exist exists expected following found further getting given going happen happens having however include includes including instead issue likely maybe might multiple needs never nothing others otherwise perhaps please possible probably problem provide provides rather really related release result results returns running should similar simply since something sometimes still such support supported system taking their there these things think those through today together under understand unless until update updated using usually various version want where whether which while without would write wrong other thing first second string number value values should default option options request response because actually currently behavior behaviour describe description related change fixes fixed fixes closes resolve resolves content context example following following changes changed adding added remove removed removes allow allows allowed ensure ensures prevent prevents correct correctly missing makes making within across around begin begins create created creates called called").split(/\s+/));
const CODE_STOP = new Set(["true", "false", "null", "none", "undefined", "self", "this", "return", "function", "class", "const", "import", "export", "string", "void", "async", "await", "else", "elif", "def", "int", "bool", "var", "let", "new", "for", "the", "and", "not", "error", "type", "name", "value", "data", "test", "tests", "file", "files", "info", "warn", "debug", "args", "kwargs", "main", "init"]);
/** The identifiers searched: only structured ones (camelCase, Pascal, snake_case, SCREAMING, or a plain token of 10 or more letters in backticks or before a call
 *  paren), at least 4 characters, minus the stop lists; the 30 longest. Plain words are common enough to blow the output bound in a large repository. */
export function queryTerms(q: string): string[] {
  const tick = new Set<string>();
  for (const m of q.matchAll(/`([^`\n]{2,100})`/g)) for (const t of m[1]!.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) tick.add(t);
  const call = new Set<string>(); for (const m of q.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) call.add(m[1]!);
  const ids = new Map<string, number>();
  for (const tok of q.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
    const low = tok.toLowerCase();
    if (tok.length < 4 || CODE_STOP.has(low) || EN_STOP.has(low)) continue;
    const structured = /[A-Za-z0-9]_[A-Za-z0-9]/.test(tok) || /[a-z0-9][A-Z]/.test(tok) || /^[A-Z][A-Z0-9_]{3,}$/.test(tok);
    const plainLong = tok.length >= 10 && (tick.has(tok) || call.has(tok));
    if (structured || plainLong) ids.set(tok, (ids.get(tok) ?? 0) + 1);
  }
  return [...ids.keys()].sort((a, b) => b.length - a.length).slice(0, 30);
}
export const GREP_FLAGS = ["grep", "-I", "-F", "-w", "-o", "-z", "--no-color", "-m", "10"];
export const GREP_EXCLUDES = [":(exclude,glob)**/vendor/**", ":(exclude,glob)**/node_modules/**", ":(exclude,glob)**/dist/**", ":(exclude,glob)**/build/**", ":(exclude,glob)**/third_party/**"];
/** git grep -z -o output ("path NUL match" per line) as identifier -> distinct files. */
export function parseGrep(out: string): Map<string, string[]> {
  const perTerm = new Map<string, Set<string>>();
  for (const line of out.split("\n")) {
    const z = line.indexOf("\0");
    if (z < 0) continue;
    const term = line.slice(z + 1);
    let s = perTerm.get(term); if (!s) perTerm.set(term, (s = new Set()));
    s.add(line.slice(0, z));
  }
  return new Map([...perTerm].map(([t, s]) => [t, [...s]]));
}
/** The bound the check measured: 5 s and 16 MiB of output (the largest seen was 6.1 MB). */
export const CONTENT_TIMEOUT_MS = 5000, CONTENT_MAX_BUFFER = 16 << 20;
/** The content weights for `task` over the tracked files of repoDir: one git grep for its identifiers. null when there is nothing to search or the grep
 *  timed out, overflowed or failed (the path ranking then stands alone, as the check measured); an empty map when nothing matched. Never throws. */
export function contentSearch(repoDir: string, task: string, totalFiles: number, run: (args: readonly string[]) => string = (args) => safeGit(repoDir, args, { timeout: CONTENT_TIMEOUT_MS, maxBuffer: CONTENT_MAX_BUFFER })): Map<string, number> | null {
  const terms = queryTerms(task); if (!terms.length || totalFiles <= 0) return null;
  let out: string;
  try { out = run(["-c", "core.fsmonitor=", ...GREP_FLAGS, ...terms.flatMap((t) => ["-e", t]), "--", ".", ...GREP_EXCLUDES]); }
  catch (e) { if ((e as { status?: number }).status === 1 && !(e as { signal?: unknown }).signal) return new Map(); return null; } // exit 1 is "no match"; a timeout (signal) or an overflow skips the content step
  return contentWeights(parseGrep(out), totalFiles, isTestSidePath);
}
