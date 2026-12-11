/** Single source of terminal width (FC-10, L7). A pty with no size reports columns undefined or 0 (script -q, CI, tmux before resize, IDE terminals). */
export const MIN_TERM_WIDTH = 40;
export const DEFAULT_TERM_WIDTH = 80;

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= MIN_TERM_WIDTH;

export function terminalWidth(
  stream: { columns?: number } | undefined = process.stdout,
  env: Record<string, string | undefined> = process.env,
): number {
  const c = stream?.columns;
  if (valid(c)) return Math.floor(c);
  const e = Number(env["COLUMNS"]);
  if (valid(e)) return Math.floor(e);
  return DEFAULT_TERM_WIDTH;
}

/** Whether this process's stderr is the user's terminal. The engine worker's stderr is the terminal itself, except while the supervisor's live console
 *  owns the terminal: then it is a pipe the supervisor reads and prints above the panel (worker_proc.ts spawnWorker), and the supervisor says so with
 *  LOKI_E10_STDERR_TTY=1, so the worker decides exactly as it would with the terminal in hand. The ONE place that reads this. */
export const stderrIsTty = (env: Record<string, string | undefined> = process.env, stream: { isTTY?: boolean } = process.stderr): boolean => stream.isTTY === true || env["LOKI_E10_STDERR_TTY"] === "1";

// Terminal display formatting shared by engine10 output and the run-summary views (moved out of engine10 core, TEN budget).
export function formatClock(elapsedS: number): string {
  const s = Math.max(0, Math.round(elapsedS));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
export function formatDuration(totalS: number): string {
  const s = Math.max(0, Math.round(totalS));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
/** 212000 -> "212k"; under 1000 renders as-is. */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  return v >= 1000 ? `${Math.round(v / 1000)}k` : `${v}`;
}
/** Clips at the last word boundary within max and marks the cut with "..." (the full text stays in the receipt and HANDOFF). */
export function clipWords(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max < 4) return s.slice(0, Math.max(0, max));
  const cut = s.slice(0, max - 3), sp = cut.lastIndexOf(" ");
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, "")}...`;
}
/** CLEAN-TITLE: the one title of a free-text task, for the Hub, `loki runs`, the Outcome header, the receipt and the pull request. A task whose first line
 *  is a markdown heading (a PRD) keeps that heading; else the title a model wrote for it (sizing.ts JudgedSize.title); else the first clause of the first
 *  line, cut at a word to about 60 characters with "...". The full text is never replaced, only titled. */
export function taskTitle(task: string, model?: string | null): string {
  const first = (task.split("\n").find((l) => l.trim() !== "") ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim(), h = /^#{1,6}\s+(.+)$/.exec(first);
  if (h) return clipWords(h[1]!.trim(), 80);
  if (model && model.trim()) return model.trim();
  return clipWords(first.split(/(?<=[.;:!?])\s+/)[0]!.replace(/[.;:!?]+$/, "").trim(), 60);
}
/** #746: the first sentence of a model-written or harness line, for a plain summary with the rest under Details. A sentence ends at . ? or ! followed by
 *  whitespace and then a capital letter, an opening quote or bracket, or the end; never inside calc.test.ts:7, v1.2, a path or after e.g. / i.e. / etc.
 *  No end within max: clipWords (cut at a word, never mid-word). Whitespace runs collapse to one space. */
const SENTENCE_END = /[.?!](?=\s+[A-Z"'(\[]|\s*$)/g, ABBREV = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|Mr|Mrs|Ms|Dr|St|No)\.$/i;
export function firstSentence(s: string, max = 200): string {
  const t = s.replace(/\s+/g, " ").trim();
  for (const m of t.matchAll(SENTENCE_END)) {
    const end = m.index + 1;
    if (end > max) break;
    if (m[0] === "." && ABBREV.test(t.slice(0, end))) continue;
    return t.slice(0, end);
  }
  return clipWords(t, max);
}
/** FC-OUTCOME-FLOOD: per-item NOT PROVEN lists (pre-red tests, not run, flaky, ...) collapse to one count line past a cap on every display surface (terminal, PR body, receipt.md, handoff); receipt.json keeps the full list. Display only, idempotent. */
const FLOOD_PREFIXES = ["not run: ", "flaky test: ", "skipped by the repo on base and head: ", "changed, untested after limit: ", "reverted test edit: ", "wall test discarded: ", "Wall test not executed: ", "weakened test: "];
const FLOOD_CAP = 8, PRE_RED_CAP = 3, PRE_RED = "pre red: ", COLLAPSED_PRE_RED = /^pre red: \d+ tests already failing on base/;
export function collapseNotProven(lines: readonly string[]): string[] {
  const tail = (s: string): string => { const i = s.lastIndexOf(" > "); return i < 0 ? s : s.slice(i + 3); };
  const isRaw = (l: string): boolean => l.startsWith(PRE_RED) && !COLLAPSED_PRE_RED.test(l);
  const preRed = lines.filter(isRaw).map((l) => l.slice(PRE_RED.length));
  const full = preRed.filter((n) => n.includes(" > ")), fullTails = new Set(full.map(tail));
  const uniq = new Set([...full, ...preRed.filter((n) => !n.includes(" > ") && !fullTails.has(n))]); // a short name is the tail of its full-path twin: count the test once
  const counts = new Map<string, number>(); for (const p of FLOOD_PREFIXES) counts.set(p, lines.filter((l) => l.startsWith(p)).length);
  const out: string[] = [], done = new Set<string>();
  for (const l of lines) {
    if (isRaw(l)) {
      if (uniq.size <= PRE_RED_CAP) { if (!l.includes(" > ") && fullTails.has(l.slice(PRE_RED.length))) continue; out.push(l); } else if (!done.has(PRE_RED)) { done.add(PRE_RED); out.push(`pre red: ${uniq.size} tests already failing on base (listed in receipt.json)`); }
      continue;
    }
    const p = FLOOD_PREFIXES.find((x) => l.startsWith(x));
    if (p && (counts.get(p) ?? 0) > FLOOD_CAP) { if (!done.has(p)) { done.add(p); out.push(`${p}${counts.get(p)} entries (listed in receipt.json)`); } continue; }
    out.push(l);
  }
  return out;
}
/** The not-proven lines that end in a list of code names (seal.ts LEAN_NO_SYMBOL and UNEXERCISED_PUBLIC; literal here, a display helper never loads seal.ts). */
const NAME_LIST_LINES = ["no passing check references a changed symbol", "no agent-independent passing test calls these added public functions"];
/** Display only (terminal and issue comment): a not-proven line that ends in a list of code names keeps at most `max` of them, then "and N more".
 *  receipt.json, receipt.md and the PR body keep the full list. Any other line is returned as is. */
export function shortenNameList(line: string, max = 5): string {
  if (!NAME_LIST_LINES.some((p) => line.startsWith(p))) return line;
  const at = line.indexOf(": "); if (at < 0) return line;
  const names = line.slice(at + 2).split(", ");
  return names.length <= max ? line : `${line.slice(0, at + 2)}${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}
/** One summary line from a push child's stderr: the fork-only notice as is, else the script's own die line, plus gh/git's "Permission to X denied" when present. Raw multi-line stderr never reaches NOT PROVEN. */
export function pushErrLine(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.replace(/[\x00-\x1f\x7f]+/g, " ").trim()).filter(Boolean);
  const fork = lines.find((l) => l.startsWith("fork-only: ")); if (fork) return fork;
  const die = lines.findLast((l) => /^engine10-push(?:-gitlab)?: /.test(l)) ?? lines.at(-1) ?? "", denied = lines.find((l) => /Permission to \S+ denied to/.test(l))?.replace(/^remote:\s*/, "");
  return clipWords(denied && !die.includes(denied) ? `${die}: ${denied}` : die, 500); // PUSH-REASON: room for git's own words after the die prefix (engine10-push.sh cuts them to 400)
}
