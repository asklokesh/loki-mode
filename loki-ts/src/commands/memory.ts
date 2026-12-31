// `loki memory`: the lessons and the cross-project learnings. What Loki remembers about a repository is the folder .loki-knowledge/ (e10ext/knowledge_facts.ts).
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { readLines } from "../util/atomic.ts";
import { LokiToolError } from "../mcp/contract.ts";
import { REGISTRY, suggestWord } from "../cli/registry.ts";
import { BOLD, GREEN, YELLOW, CYAN, NC } from "../util/colors.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { homeLokiDir } from "../util/paths.ts";
import { cleanQuoted, redactSecrets } from "../util/redact.ts";
import { orgKnowledgeBlock } from "../knowledge/knowledge.ts";
import { GhError, type Lesson, formatLessonList, formatLessonsForBrief, learnFromPr, learnRecent, MAX_RECENT, defaultGh, loadLessons, promoteLesson, removeLesson, restoreLesson, loadDropped, loadDroppedNotes, approvalOn, retrieveLessons, approvedOnBase, markedOnBase, readGuideMerges, approveLesson, takeBackApproval, lessonStanding, parseEnd, END_HELP, type ApprovalSaid, type LessonEnd, type LessonStanding, applyProposal, readForRuns, approvalLabel, lessonsPath } from "../util/pr_lessons.ts";
import { exportRepoCard, mergedCard, renderCardText, repoRoot } from "../e10ext/repomemory.ts";
import { LAYER_COMMANDS, LAYER_USAGE, runLayer } from "./knowledge.ts";
import { compactKnowledge, KNOW_DIR, KNOW_INDEX, knowledgeShow, renderKnowledgeShow, setKnowledgeWrite } from "../e10ext/knowledge_facts.ts";
import { inScope, listRepoFilesForStandards, loadStandardsPacks, standardsBlock, standardsConfigured, STANDARDS_REPO_DIR, STANDARDS_REPORTED_ONLY, stdText, type PackLoad } from "../util/knowledge.ts";
import { evaluateStandards, stdDeadlineS } from "../util/skill_checks.ts";
import { changedFiles } from "../util/check_result.ts";
import { safeGit } from "../util/safe_git.ts";
type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a line of a learnings file

const LEARNINGS_DIR = resolve(homeLokiDir(), "learnings");

/** One learnings file's entries (lines of JSON that carry a description; header lines are skipped), the damaged lines, and whether the file can be read at all (a damaged file with no line left that parses cannot). */
function learned(kind: string): { rows: Rec[]; dropped: number; unreadable: boolean } {
  const r = readLines(resolve(LEARNINGS_DIR, `${kind}.jsonl`));
  return { rows: (r.rows as Rec[]).filter((e) => e && typeof e["description"] === "string"), dropped: r.dropped, unreadable: r.why === "unreadable" || (r.dropped > 0 && r.rows.length === 0) };
}

/** The entries of a file that must be readable: one that is not stops the command, it is never shown or exported as empty. */
function learningEntries(kind: string): Rec[] {
  const l = learned(kind), file = resolve(LEARNINGS_DIR, `${kind}.jsonl`);
  if (l.unreadable) throw Object.assign(new Error(file), { code: "it is not readable", path: file });
  if (l.dropped) process.stderr.write(`loki memory: ${l.dropped} damaged line(s) in ${file} are not counted\n`);
  return l.rows;
}

async function runMemoryList(json = false): Promise<number> {
  const [patterns, mistakes, successes] = LEARNING_KINDS.map((k) => { const l = learned(k); if (l.dropped) process.stderr.write(`loki memory: ${l.dropped} damaged line(s) in ${k}.jsonl are not counted\n`); return l.unreadable ? null : l.rows.length; }) as [number | null, number | null, number | null];
  const rc = [patterns, mistakes, successes].includes(null) ? 1 : 0;
  if (rc) process.stderr.write(`loki memory: some learnings in ${LEARNINGS_DIR} cannot be read. Nothing was changed. Check that you own that folder and that its files are not damaged, then run this again.\n`);

  if (json) {
    process.stdout.write(`${JSON.stringify({ patterns, mistakes, successes, learnings_path: LEARNINGS_DIR }, null, 2)}\n`);
    return rc;
  }

  process.stdout.write(`${BOLD}Cross-Project Learnings${NC}\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`  Patterns:  ${GREEN}${patterns ?? "cannot be read"}${NC}\n`);
  process.stdout.write(`  Mistakes:  ${YELLOW}${mistakes ?? "cannot be read"}${NC}\n`);
  process.stdout.write(`  Successes: ${CYAN}${successes ?? "cannot be read"}${NC}\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`Location: ${LEARNINGS_DIR}\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`Use 'loki memory show <type>' to view entries\n`);
  return rc;
}

const LEARNING_KINDS = ["patterns", "mistakes", "successes"] as const;

const learningsHeader = (): string => `${JSON.stringify({ version: "1.0", created: new Date().toISOString().replace(/\.\d+Z$/, "Z") })}\n`;

function argValue(argv: readonly string[], flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
}

const REMOVED_MEMORY: Record<string, string> = {
  economics: "Use: loki stats",
  vectors: 'Use: loki ask "<question>" or loki knowledge',
  namespace: "What Loki remembers is the folder .loki-knowledge/ in each checkout",
  ns: "What Loki remembers is the folder .loki-knowledge/ in each checkout",
  "--namespace": "What Loki remembers is the folder .loki-knowledge/ in each checkout",
  replay: "Use: loki memory lessons",
  "enable-hook": "What Loki remembers is the folder .loki-knowledge/ in the checkout",
  "disable-hook": "The episode hook is removed; if you installed it, delete the SessionEnd entry that names loki-session-end.sh from ~/.claude/settings.json",
  compound: 'It drove the removed legacy loop; use: loki start "<goal>"',
  graph: "What Loki knows across repositories is: loki knowledge sources, loki knowledge find (connect a repository with: loki knowledge add <folder>)",
  crossproject: "What Loki knows across repositories is: loki knowledge sources, loki knowledge find (connect a repository with: loki knowledge add <folder>)",
};

/** `loki memory help`, from the registry row, so the list and the command cannot drift. */
function memoryHelp(): string {
  const subs = REGISTRY.find((c) => c.name === "memory")?.subcommands ?? [];
  return `Usage: loki memory [subcommand]\n\nSubcommands:\n${subs.map((s) => `  ${s.name.padEnd(12)} ${s.desc}\n`).join("")}`;
}

const json2 = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

const STORE_SUBS: ReadonlySet<string> = new Set(["index", "timeline", "consolidate", "retrieve", "episode", "pattern", "skill", "ingest"]);
const STORE_GONE = "loki memory: the project store was removed; what Loki remembers is the folder .loki-knowledge/ in the checkout\n";
/** The subcommands over the cross-project learnings (~/.loki/learnings). Returns null when `sub` is not one of them. */
async function runLearningsSub(sub: string, argv: readonly string[]): Promise<number | null> {
  const rest = argv.slice(1);
  if (sub === "help" || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(memoryHelp());
    return 0;
  }
  switch (sub) {
    case "show": {
      const kind = rest[0] && !rest[0].startsWith("-") ? rest[0].replace(/s?$/, "s") : "all";
      const limit = Number(argValue(rest, "--limit", argValue(rest, "-l", "20"))) || 20;
      const project = argValue(rest, "--project", argValue(rest, "-p", ""));
      const kinds = kind === "all" ? LEARNING_KINDS : LEARNING_KINDS.filter((k) => k === kind);
      if (kinds.length === 0) { process.stderr.write("Usage: loki memory show <patterns|mistakes|successes> [--limit N] [--project P]\n"); return 2; }
      for (const k of kinds) {
        const rows = learningEntries(k).filter((e) => !project || (e["project"] ?? "") === project).slice(0, limit);
        process.stdout.write(`${BOLD}${k[0]!.toUpperCase()}${k.slice(1)}${NC}\n`);
        process.stdout.write(rows.length ? rows.map((e) => `[${e["project"] ?? "unknown"}] ${String(e["description"]).slice(0, 100)}\n`).join("") : `(empty - no ${k} recorded)\n`);
      }
      return 0;
    }
    case "stats": {
      const cats = LEARNING_KINDS.map((k) => [k, learningEntries(k)] as const);
      const projects = new Map<string, number>();
      for (const [, rows] of cats) for (const e of rows) projects.set(e["project"] ?? "unknown", (projects.get(e["project"] ?? "unknown") ?? 0) + 1);
      process.stdout.write(`${BOLD}Learning Statistics${NC}\nBy Category:\n${cats.filter(([, r]) => r.length).map(([k, r]) => `  ${k}: ${r.length}\n`).join("")}\nBy Project:\n${[...projects].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([p, n]) => `  ${p}: ${n}\n`).join("")}`);
      return 0;
    }
    case "clear": {
      const kind = rest[0];
      if (kind !== undefined && !(LEARNING_KINDS as readonly string[]).includes(kind)) { process.stderr.write(`Unknown type: ${kind}\nValid types: ${LEARNING_KINDS.join(", ")}\n`); return 1; }
      const auto = (process.env["LOKI_AUTO_CONFIRM"] ?? process.env["CI"] ?? "false") === "true";
      if (kind === undefined && !auto) { process.stderr.write("This deletes ALL cross-project learnings. Set LOKI_AUTO_CONFIRM=true to confirm.\n"); return 1; }
      await mkdir(LEARNINGS_DIR, { recursive: true });
      for (const k of kind ? [kind] : LEARNING_KINDS) writeFileSync(resolve(LEARNINGS_DIR, `${k}.jsonl`), learningsHeader());
      process.stdout.write(kind ? `Cleared ${kind}\n` : "All learnings cleared\n");
      return 0;
    }
    case "export": {
      const out = rest[0] ?? "learnings-export.json";
      writeFileSync(out, json2(Object.fromEntries(LEARNING_KINDS.map((k) => [k, learningEntries(k)]))));
      process.stdout.write(`Exported to ${out}\n`);
      return 0;
    }
    case "dedupe": case "dedup": {
      let kept = 0, removed = 0;
      for (const k of LEARNING_KINDS) {
        const file = resolve(LEARNINGS_DIR, `${k}.jsonl`);
        if (!existsSync(file)) continue;
        const seen = new Set<string>(), keep: string[] = [];
        let n = 0, dup = 0, bad = 0;
        for (const raw of readFileSync(file, "latin1").split("\n")) { // latin1 keeps every byte of a line as it was, a damaged one too
          if (!raw.trim()) continue;
          let e: Rec | null;
          try { e = JSON.parse(Buffer.from(raw, "latin1").toString("utf8")) as Rec; } catch { e = null; }
          if (!e || typeof e !== "object" || Array.isArray(e)) { bad++; keep.push(raw); continue; } // never dropped: a person may mend it
          if (typeof e["description"] !== "string") { keep.push(raw); continue; } // nothing to compare: kept as it is
          const h = e["description"].trim().toLowerCase();
          if (seen.has(h)) dup++; else { seen.add(h); keep.push(raw); n++; }
        }
        writeFileSync(file, keep.map((l) => `${l}\n`).join(""), "latin1");
        kept += n; removed += dup;
        process.stdout.write(dup ? `${k}: kept ${n}, removed ${dup} duplicates\n` : `${k}: ${n} entries (no duplicates)\n`);
        if (bad) process.stdout.write(`${k}: ${bad} line(s) could not be read; they are kept as they are\n`);
      }
      process.stdout.write(`\nTotal: kept ${kept} unique entries, removed ${removed} duplicates\n`);
      return 0;
    }
    default: return null;
  }
}

interface MemoryHit { run_id: string; date: string; file: string; line: number; text: string }

const SEARCH_USAGE = "Usage: loki memory search <text> [--json]";

const MAX_LINE_CHARS = 1024 * 1024;

// Calls onLine as each line completes, reading 64 KB chunks. A line keeps at most MAX_LINE_CHARS (the rest is dropped), so memory stays bounded. Returns false when the file holds a NUL byte (binary).
function eachLine(abs: string, onLine: (line: string, no: number) => void): boolean {
  const fd = openSync(abs, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const dec = new StringDecoder("utf8");
    let carry = "";
    let no = 0;
    const push = (piece: string): void => {
      if (carry.length < MAX_LINE_CHARS) carry += piece.length > MAX_LINE_CHARS - carry.length ? piece.slice(0, MAX_LINE_CHARS - carry.length) : piece;
    };
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      if (buf.subarray(0, n).includes(0)) return false;
      const parts = dec.write(buf.subarray(0, n)).split("\n");
      for (let i = 0; i < parts.length; i++) {
        push(parts[i] ?? "");
        if (i < parts.length - 1) { onLine(carry, ++no); carry = ""; }
      }
    }
    push(dec.end());
    if (carry !== "") onLine(carry, ++no);
    return true;
  } finally { closeSync(fd); }
}

// Case-insensitive substring search over run files, decisions and semantic memory under <root>/.loki. Nothing is read through a symlink: a symlinked .loki is refused
// (no hits), and every directory and file must resolve to its own lexical path under the real .loki. A file with more than one hard link (st_nlink > 1) is refused too.
// Printed fields pass through the shared secret redactor; a multi-line PEM private key is withheld from its BEGIN line (redacted) through its END line (never matched or printed). The Bun route covers decisions, runs and semantic memory only.
export function searchMemory(root: string, text: string, unread: string[] = []): MemoryHit[] {
  const needle = text.toLowerCase();
  const hits: MemoryHit[] = [];
  let base: string;
  try {
    const lexical = resolve(root, ".loki");
    if (!lstatSync(lexical).isDirectory()) return hits;
    base = realpathSync(lexical);
  } catch { return hits; }
  const inside = (abs: string): boolean => {
    try { return realpathSync(abs) === abs; } catch { return false; }
  };
  const red = (v: string): string => redactSecrets(v);
  const scan = (abs: string, rel: string, runId: string): void => {
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1 || realpathSync(abs) !== abs) return; // thrown, not swallowed: Bun cannot resolve a file it may not open
      const date = st.mtime.toISOString().slice(0, 10);
      let inPem = false;
      eachLine(abs, (ln, no) => {
        if (inPem) {
          if (/-----END [A-Z ]*PRIVATE KEY-----/.test(ln)) inPem = false;
          return;
        }
        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(ln) && !/-----END [A-Z ]*PRIVATE KEY-----/.test(ln)) inPem = true;
        if (ln.toLowerCase().includes(needle)) hits.push({ run_id: red(runId), date, file: red(rel), line: no, text: red(ln.trim()).slice(0, 200) });
      });
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") unread.push(red(rel)); } // said by the caller: not the same as no match
  };
  const names = (dir: string): string[] => {
    try { return lstatSync(dir).isDirectory() && inside(dir) ? readdirSync(dir).sort() : []; }
    catch (e) { if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) unread.push(red(dir)); return []; }
  };
  for (const id of names(resolve(base, "runs"))) {
    for (const f of names(resolve(base, "runs", id))) scan(resolve(base, "runs", id, f), `.loki/runs/${id}/${f}`, id);
  }
  for (const f of names(resolve(base, "decisions"))) scan(resolve(base, "decisions", f), `.loki/decisions/${f}`, "-");
  let notes: string | null = null;
  try { notes = realpathSync(lessonsPath(root)); } catch { /* no notes kept here yet */ }
  for (const f of names(resolve(base, "memory", "semantic"))) if (!(notes && f === "pr-lessons.json")) scan(resolve(base, "memory", "semantic", f), `.loki/memory/semantic/${f}`, "-");
  if (notes) scan(notes, "pr-lessons.json", "-");
  return hits;
}

// verified_ratio is VERIFIED uses over uses with a settled verdict; null while none has settled.
function lessonJson(l: Lesson, onBase: () => Set<string>, marked: () => Set<string>, st: LessonStanding): Record<string, unknown> {
  const settled = l.uses.filter((u) => u.verdict !== null);
  const verified = settled.filter((u) => u.verdict === "VERIFIED").length;
  return { id: l.id, text: l.text, source: l.source, uses: l.uses.length, verified_ratio: settled.length ? verified / settled.length : null, ...(l.kind === "run" ? { kind: l.kind, category: l.category, seen: l.seen, subs: l.subs, files: l.files } : {}),
    ...(st.replaced_by ? { replaced_by: st.replaced_by } : {}), ...(st.end ? { end: st.end } : {}), ...(l.approval ? { approval: { ...l.approval, read_by_runs: !st.stopped && readForRuns(l, onBase), status: approvalLabel(l, onBase, marked, st) } } : {}) }; // R3: where a learned lesson stands
}
/** R3: the lesson ids this checkout's HEAD guidance approves, read once and only when a proposed lesson asks (util/pr_lessons.ts approvedOnBase). */
function headApprovals(): () => Set<string> {
  let ids: Set<string> | null = null;
  return () => (ids ??= approvedOnBase(process.cwd(), null));
}
const PROPOSED_NOTE = "later runs read a proposed lesson only once it is approved: see loki lessons";
/** What stands after the yes: the older lessons `ids` that nothing replaces any more. */
const backSay = (ids: readonly string[]): string => ids.map((o) => `${o} is not replaced any more.\n`).join("");
/** The flags of `loki lessons approve <id>`; null for anything it does not know. */
function approvalSaid(args: readonly string[]): ApprovalSaid | null {
  const replaces: string[] = [];
  let until: LessonEnd | null = null;
  for (let k = 0; k < args.length; k++) {
    const [flag, inline] = args[k]!.split(/=(.*)/s), v = inline ?? args[++k] ?? "";
    if (!v || v.startsWith("-")) return null;
    if (flag === "--replaces") replaces.push(...v.split(",").filter(Boolean));
    else if (flag === "--until") { until = parseEnd(v); if (!until) { process.stderr.write(`Error: ${END_HELP}\n`); return null; } }
    else return null;
  }
  return { ...(replaces.length ? { replaces } : {}), ...(until ? { until } : {}) };
}
/** The line for comments whose note a person dropped before; empty when there are none. */
const droppedSay = (n: number): string => (n ? `${n} ${n === 1 ? "note was" : "notes were"} dropped before and ${n === 1 ? "stays" : "stay"} dropped.\n` : "");
const LESSONS_USAGE = "Usage: loki lessons [--json]          list the lessons, where each stands and its proposed guidance edit\n       loki lessons approve <id>     approve one so every later run here finds it in .loki-knowledge/reviews/ (on this machine)\n         --replaces <id>             the older lesson it replaces (repeatable): it is kept, and no run reads it\n         --until <day or package@version>  when it ends: a last day (2027-03-31), or the version at which it no longer holds (react@19)\n       loki lessons take-back <id>   take that yes back: the lesson waits again, and what it replaced is read again\n       loki lessons apply <id>       write its proposed AGENTS.md line or .loki-checklist.json item for you to commit\n(also: loki memory lessons ...)";

// "Did you mean" line for a mistyped flag, or empty when no allowed flag is close.
function flagHint(bad: string, allowed: readonly string[]): string {
  const hint = suggestWord(bad, allowed);
  return hint ? `Did you mean '${hint}'?\n` : "";
}

// Reject flags a read-only subcommand does not know instead of printing the default output.
function unknownFlag(sub: string, rest: readonly string[], allowed: readonly string[], usage: string): boolean {
  const bad = rest.find((a) => a.startsWith("-") && !allowed.includes(a) && a !== "--help" && a !== "-h");
  if (bad === undefined) return false;
  process.stderr.write(`Error: unknown flag '${bad}' for 'memory ${sub}'\n${flagHint(bad, allowed)}${usage}\n`);
  return true;
}

/** `loki knowledge`: what Loki has verified about this repository (the repo card, e10ext/repomemory.ts). `export` writes the one file a team commits. */
export function runKnowledge(argv: readonly string[]): number | Promise<number> {
  if ((LAYER_COMMANDS as readonly string[]).includes(argv[0] ?? "")) return runLayer(argv);
  if (argv[0] === "standards") return runStandards(argv.slice(1)); // D1 standards packs: validate, list what applies, check the working tree
  const usage = "Usage: loki knowledge [show] [--json]  show what Loki has verified about this repository: the card, and the committed knowledge a run would be given with why each dropped fact was dropped, and .loki-knowledge/KNOWLEDGE.md as a run would write it\n       loki knowledge on|off     opt in or out of separate knowledge pull requests in loki.yaml (commit your choice). Off by default. Legacy delivery: separate-pr opts in until write is set. LOKI_KNOWLEDGE=off disables delivery.\n       loki knowledge export     write .github/loki-repo-card.md for your team to commit\n       loki knowledge compact    fold merged .loki-knowledge/ run files into .loki-knowledge/INDEX.md (commit the result in one pull request)\n       loki knowledge standards  validate, list or check the organisation standards packs (loki knowledge standards --help)\n";
  const sub = argv.find((a) => !a.startsWith("-")), bad = argv.find((a) => a.startsWith("-") && a !== "--json");
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(usage + LAYER_USAGE); return 0; }
  if (bad || (sub !== undefined && !["show", "export", "compact", "on", "off"].includes(sub))) { process.stderr.write(`Error: unknown ${bad ? `flag '${bad}'` : `subcommand '${sub}'`} for 'knowledge'\n${usage}`); return 2; }
  if (sub === "export") {
    const r = exportRepoCard(process.cwd());
    if (!r) { process.stderr.write("Nothing to export: Loki has no verified facts about this repository yet (the card is written after an issue run).\n"); return 1; }
    process.stdout.write(`Wrote ${r.path} (${r.facts} fact${r.facts === 1 ? "" : "s"}). Loki does not commit it: review it and commit it yourself so every clone, teammate and CI job starts with it.\n${r.ignored ? `Warning: git ignores ${r.path} in this repository, so it will not travel with a clone until that ignore rule is changed.\n` : ""}`);
    return 0;
  }
  if (sub === "on" || sub === "off") { // the default-branch loki.yaml decides; Loki edits the working tree only, the user commits it
    const r = setKnowledgeWrite(process.cwd(), sub === "on");
    process.stdout.write(r.changed ? `Set knowledge.write to ${sub === "on" ? "true" : "false"} in ${r.file}. Loki does not commit it: commit ${r.file} and merge it to the default branch for runs to ${sub === "on" ? "start offering" : "stop offering"} .loki-knowledge/ changes in separate pull requests.\n` : `${r.file} already has knowledge.write set to ${sub === "on" ? "true" : "false"}; nothing changed.\n`);
    return 0;
  }
  if (sub === "compact") { // ADR-0007 section 3: one change for a person (or a CI template) to commit; Loki does not commit, push or open the pull request
    const head = (() => { try { return safeGit(process.cwd(), ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).trim(); } catch { return ""; } })();
    if (!head) { process.stderr.write("Error: no commit to read the knowledge from\n"); return 1; }
    const r = compactKnowledge(process.cwd(), head);
    if (!r.removed.length) { process.stdout.write(`Nothing to compact: no run files under ${KNOW_DIR}/ at ${head.slice(0, 12)} that can be folded.\n${r.kept.map((k) => `  left as is: ${k}\n`).join("")}`); return 0; }
    process.stdout.write(`Folded ${r.removed.length} run file${r.removed.length === 1 ? "" : "s"} into ${KNOW_INDEX} (${r.folded} fact${r.folded === 1 ? "" : "s"}), read from ${head.slice(0, 12)}; the folded files are deleted in the working tree. Commit the result in one pull request; git hides new files of this folder where Loki has run, so add the index with: git add -f :/${KNOW_INDEX}\n${r.kept.map((k) => `  left as is (holds issue-text facts or lines Loki cannot read): ${k}\n`).join("")}`);
    return 0;
  }
  const committed = knowledgeShow(process.cwd());
  if (argv.includes("--json")) process.stdout.write(JSON.stringify({ ...mergedCard(repoRoot(process.cwd())), committed }, null, 2) + "\n"); else process.stdout.write(renderCardText(process.cwd()) + renderKnowledgeShow(committed));
  return 0;
}

export async function runMemory(argv: readonly string[]): Promise<number> {
  try {
    return await memoryCommand(argv);
  } catch (e) {
    const { code, path, message } = e as { code?: string; path?: string; message?: string };
    if (!(e instanceof LokiToolError) && typeof code !== "string") throw e;
    process.stderr.write(e instanceof LokiToolError ? `loki memory: stopped: ${message}. ${e.hint}\n` : `loki memory: stopped: ${path ?? "a learnings or memory file"} could not be read or written (${code}). What was already saved is kept. Check that you own that folder and file, then run this again.\n`);
    if (process.env["LOKI_DEBUG"] === "1") process.stderr.write(`${(e as Error).stack}\n`);
    return 1;
  }
}

async function memoryCommand(argv: readonly string[]): Promise<number> {
  if (argv.length === 0) {
    // Bare `loki memory`: the learnings summary followed by this repo's PR lessons.
    const rc = await runMemoryList();
    process.stdout.write(`\n${formatLessonList(loadLessons(process.cwd()), headApprovals(), undefined, lessonStanding(process.cwd()))}`);
    return rc;
  }
  const sub = argv[0] ?? "list";
  switch (sub) {
    case "lessons": {
      const act = argv[1];
      if (act === "approve" || act === "apply" || act === "take-back") { // R3 approved learning: nothing here commits, pushes or posts
        const id = argv[2], said = act === "approve" ? approvalSaid(argv.slice(3)) : argv.length > 3 ? null : {};
        if (!id || id.startsWith("-") || !said) { process.stderr.write(`${LESSONS_USAGE}\n`); return 2; }
        if (act === "approve") {
          if (agentSeated(process.env)) { process.stderr.write("only a person can approve a lesson; an agent's session cannot\n"); return 1; }
          let l: Lesson | null;
          try { l = approveLesson(process.cwd(), id, undefined, said); } catch (e) { process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.\n`); return 1; }
          if (!l) { process.stderr.write(`Error: no such lesson '${id}'\n`); return 1; }
          const st = lessonStanding(process.cwd())(l), older = l.approval?.replaces ?? [];
          if (st.replaced_by) { process.stdout.write(`Approved ${l.id}, but no run reads it: ${approvalLabel(l, () => new Set(), undefined, st)}\n`); return 0; }
          process.stdout.write(`Approved ${l.id}: every later run in this repository finds it under .loki-knowledge/reviews/, on this machine. To share it with the team, run 'loki lessons apply ${l.id}' and merge the edit.\n${older.length ? `It replaces ${older.join(", ")}: kept, and no run reads ${older.length === 1 ? "it" : "them"}. To bring ${older.length === 1 ? "it" : "them"} back: loki lessons take-back ${l.id}\n` : ""}${st.end ? `${st.end.say[0]!.toUpperCase()}${st.end.say.slice(1)}.${st.end.state === "unread" ? " Runs read the lesson until it can be." : ""}\n` : ""}`);
          return 0;
        }
        if (act === "take-back") {
          if (agentSeated(process.env)) { process.stderr.write("only a person can take back a yes; an agent's session cannot\n"); return 1; }
          if (!approvalOn()) { process.stderr.write("Not taken back: LOKI_PR_LESSONS_APPROVAL is off here, so runs would go on reading the lesson.\n"); return 1; }
          const got = takeBackApproval(process.cwd(), id);
          if (!got) { process.stderr.write(`Error: no yes stands for '${cleanQuoted(id, 80)}' here\n`); return 1; }
          process.stdout.write(`${headApprovals()().has(id) ? `Taken back, but the guidance on the base still carries ${id}, so runs still read it: take its line out there.` : `Taken back: ${id} waits for a yes again, and no run reads it until then.`}\n${backSay(got.back)}`);
          return 0;
        }
        try {
          const r = applyProposal(process.cwd(), id);
          process.stdout.write(r.wrote ? `Wrote the proposed edit for ${id} to ${r.file}. Loki does not commit it: review it, commit it on a branch and open a PR. Once it is merged on the base branch, later runs read this lesson.\n` : `${r.file} already carries ${id}; nothing written.\n`);
          return 0;
        } catch (e) { process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`); return 1; }
      }
      if (act !== undefined && !act.startsWith("-")) { process.stderr.write(`Error: unknown subcommand '${act}' for 'lessons'\n${LESSONS_USAGE}\n`); return 2; }
      if (unknownFlag("lessons", argv.slice(1), ["--json"], LESSONS_USAGE)) return 2;
      await readGuideMerges(process.cwd()).catch(() => 0);
      const lessons = loadLessons(process.cwd()), onBase = headApprovals(), marked = (): Set<string> => markedOnBase(process.cwd()), standing = lessonStanding(process.cwd());
      if (argv.slice(1).includes("--json")) {
        process.stdout.write(`${JSON.stringify(lessons.map((l) => lessonJson(l, onBase, marked, standing(l))), null, 2)}\n`);
        return 0;
      }
      process.stdout.write(formatLessonList(lessons, onBase, marked, standing));
      return 0;
    }
    case "brief": {
      // INJECT: the exact block an engine10 run injects, so `loki chat` can show it. No new retrieval.
      const bi = argv.findIndex((a, k) => k > 0 && a.startsWith("-") && a !== "--task" && a !== "--help" && a !== "-h" && argv[k - 1] !== "--task");
      if (bi > 0) { process.stderr.write(`Error: unknown flag '${argv[bi]}' for 'memory brief'\n${flagHint(argv[bi] ?? "", ["--task"])}Usage: loki memory brief [--task <text>]\n`); return 2; }
      const i = argv.indexOf("--task");
      const task = i >= 0 ? (argv[i + 1] ?? "") : "";
      if (i >= 0 && (task === "" || task.startsWith("--"))) { process.stderr.write("Usage: loki memory brief [--task <text>]\n"); return 2; }
      const block = (formatLessonsForBrief(retrieveLessons(process.cwd(), task)) + (await orgKnowledgeBlock(process.cwd(), task))).trimStart();
      // stdout stays exactly the block, which `loki chat` reads; with none, stderr says so rather than printing nothing at all.
      process.stdout.write(block);
      if (block === "") process.stderr.write("No brief: no lesson or connected knowledge applies here.\n");
      return 0;
    }
    case "search": {
      if (unknownFlag("search", argv.slice(1), ["--json"], SEARCH_USAGE)) return 2;
      const text = argv.slice(1).filter((a) => !a.startsWith("-")).join(" ").trim();
      if (!text) { process.stderr.write(`${SEARCH_USAGE}\n`); return 2; }
      const unread: string[] = [], hits = searchMemory(process.cwd(), text, unread), rc = unread.length && hits.length === 0 ? 1 : 0;
      if (unread.length) process.stderr.write(`loki memory search: ${unread.length} file(s) or folder(s) could not be read, so they were not searched: ${unread.slice(0, 5).join(", ")}\n`);
      if (argv.slice(1).includes("--json")) {
        process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
        return rc;
      }
      if (hits.length === 0) process.stdout.write(rc ? `Could not search all of memory for '${text}': no match in what could be read\n` : `No matches for '${text}'\n`);
      for (const h of hits) process.stdout.write(`${h.run_id}  ${h.date}  ${h.file}:${h.line}: ${h.text}\n`);
      return rc;
    }
    case "promote": {
      const id = argv[1];
      if (!id) { process.stderr.write("Usage: loki memory promote <prl-id>\n"); return 2; }
      const got = promoteLesson(process.cwd(), id);
      if (!got) { process.stderr.write(`Error: no such lesson '${id}'\n`); return 1; }
      process.stdout.write(`Promoted ${got.id}: it can now appear in briefs for every repo. 'loki memory forget ${got.id}' withdraws it.\n${got.approval?.state === "proposed" ? `It is still proposed, so no run reads it anywhere until it is approved: loki lessons approve ${got.id}\n` : ""}`);
      return 0;
    }
    case "forget":
    case "bring-back": {
      const id = argv[1];
      if (!id) { process.stderr.write(`Usage: loki memory ${sub} <prl-id>\n`); return 2; }
      if (agentSeated(process.env)) { process.stderr.write("only a person can bring back or forget a note; an agent's session cannot\n"); return 1; }
      if (sub === "forget") {
        const gone = removeLesson(process.cwd(), id), replaced = lessonStanding(process.cwd()), left = loadLessons(process.cwd());
        if (!gone) { process.stderr.write(`Error: no such lesson '${id}'\n`); return 1; }
        process.stdout.write(`Forgot ${gone.id}: ${cleanQuoted(gone.text, 4000)}\nTo bring it back: loki memory bring-back ${gone.id}\n${backSay(gone.approval?.state === "approved" ? (gone.approval.replaces ?? []).filter((o) => left.some((l) => l.id === o && !replaced(l).replaced_by)) : [])}`);
        return 0;
      }
      if (!approvalOn()) { process.stderr.write("Not brought back: LOKI_PR_LESSONS_APPROVAL is off here, so a run would read the note before anyone said yes.\n"); return 1; }
      const kept = loadDroppedNotes(process.cwd()).find((e) => e.note.id === id);
      if (kept?.note.kind === "receipt") { process.stderr.write(`${id} is the record of a run, not a note, so it is not brought back. A later run writes it again.\n`); return 1; }
      if (restoreLesson(process.cwd(), id)) { process.stdout.write(`Brought back ${id}. It waits for your yes before any run reads it: loki lessons approve ${id}\n`); return 0; }
      process.stderr.write(!kept && loadDropped(process.cwd()).includes(id) ? "The words of this note were not kept when it was dropped, so it cannot be brought back.\n" : `Error: '${cleanQuoted(id, 80)}' is not among the dropped notes\n`);
      return 1;
    }
    case "dropped": {
      if (unknownFlag("dropped", argv.slice(1), ["--json"], "Usage: loki memory dropped [--json]")) return 2;
      const notes = loadDroppedNotes(process.cwd()), withText = new Set(notes.map((e) => e.note.id));
      const rows: { id: string; dropped_at: string | null; text: string | null }[] = [
        ...notes.map((e) => ({ id: e.note.id, dropped_at: cleanQuoted(e.dropped_at, 40), text: cleanQuoted(e.note.text, 4000) })),
        ...loadDropped(process.cwd()).filter((id) => !withText.has(id)).map((id) => ({ id, dropped_at: null, text: null })),
      ];
      if (argv.includes("--json")) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      else if (rows.length === 0) process.stdout.write("No dropped notes here.\n");
      else for (const r of rows) process.stdout.write(r.text === null ? `${r.id}  text not kept\n` : `${r.id}  dropped ${r.dropped_at}  ${r.text.replace(/\s+/g, " ")}\n`);
      return 0;
    }
    case "list":
    case "ls":
      if (unknownFlag("list", argv.slice(1), ["--json"], "Usage: loki memory list [--json]")) return 2;
      return runMemoryList(argv.slice(1).includes("--json"));
    case "learn": {
      const usage = "Usage: loki memory learn <owner/repo#PR> | --recent N [--repo owner/repo]\n";
      if (argv[1] === "--recent") {
        const raw = argv[2] ?? "";
        const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < 1 || n > MAX_RECENT) { process.stderr.write(`Error: --recent needs an integer from 1 to ${MAX_RECENT}\n${usage}`); return 2; }
        try {
          let repo = argv[3] === "--repo" ? (argv[4] ?? "") : "";
          if (!repo) {
            const g = await defaultGh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
            if (g.code === 127) { process.stderr.write("Error: gh CLI not found. Install GitHub CLI (https://cli.github.com) and run `gh auth login`.\n"); return 1; }
            repo = g.stdout.trim();
          }
          if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { process.stderr.write(`Error: cannot determine the repo; pass --repo owner/repo\n${usage}`); return 2; }
          const rows = await learnRecent(process.cwd(), repo, n);
          for (const r of rows) process.stdout.write(`${r.pr}: ${r.error ? `error: ${r.error}` : `${r.added} added, ${r.duplicates} already known, ${r.skipped} skipped${r.reason ? ` (${r.reason})` : ""}`}\n`);
          const t = rows.reduce((a, r) => a + r.added, 0), pr = rows.reduce((a, r) => a + (r.proposed ?? 0), 0);
          const k = rows.filter((r) => !r.error && !r.unread).length, rounds = rows.filter((r) => (r.rounds ?? 0) > 0).length;
          await readGuideMerges(process.cwd()).catch(() => 0);
          process.stdout.write(`Learned from ${k} reviewed PR(s), ${rounds} with a review round: ${t} added${pr ? `, ${pr} proposed (${PROPOSED_NOTE})` : ""}\n`);
          if (rows.unread) process.stdout.write(`${rows.unread} merged without review, not read for lessons.\n`);
          process.stdout.write(droppedSay(rows.reduce((a, r) => a + (r.dropped_before ?? 0), 0)));
          return rows.some((r) => r.error) ? 1 : 0; // a pull request that could not be read is a failure, the others are still learned from
        } catch (e) {
          if (e instanceof GhError) { process.stderr.write(`Error: ${e.message}\n`); return 1; }
          throw e;
        }
      }
      if (!argv[1]) { process.stderr.write(usage); return 2; }
      try {
        const r = await learnFromPr(process.cwd(), argv[1]);
        if (r.reason) process.stdout.write(`${r.reason}\n`);
        if (r.unread) return 0;
        await readGuideMerges(process.cwd()).catch(() => 0);
        process.stdout.write(`Learned from ${argv[1]}: ${r.added} added, ${r.duplicates} already known, ${r.skipped - (r.dropped_before ?? 0)} skipped (empty)${r.proposed ? `; ${r.proposed} proposed (${PROPOSED_NOTE})` : ""}\n`);
        process.stdout.write(droppedSay(r.dropped_before ?? 0));
        return 0;
      } catch (e) {
        if (e instanceof GhError) { process.stderr.write(`Error: ${e.message}\n`); return 1; }
        throw e;
      }
    }
    default: {
      const removed = REMOVED_MEMORY[sub];
      if (STORE_SUBS.has(sub)) {
        process.stderr.write(STORE_GONE);
        return 2;
      }
      if (removed !== undefined) { process.stderr.write(`loki: 'loki memory ${sub}' was removed. ${removed}.\n`); return 2; }
      const rc = await runLearningsSub(sub, argv);
      if (rc !== null) return rc;
      process.stderr.write(`Error: unknown subcommand '${sub}' for 'memory'\n`);
      return 2;
    }
  }
}

const STANDARDS_USAGE = `Usage: loki knowledge standards validate [--pack <file|dir>]... [--json]
       loki knowledge standards list [--paths a,b,...] [--pack <file|dir>]... [--json]
       loki knowledge standards check [--base <ref>] [--paths a,b,...] [--pack <file|dir>]... [--json]
A run uses packs only with LOKI_STANDARDS=1: LOKI_STANDARDS_PACKS (files or directories, separated like PATH) and, with LOKI_STANDARDS_REPO=1,
${STANDARDS_REPO_DIR}/*.json as committed at the base ref (--base, default HEAD). --pack reads only the packs named, with or without the switch.
validate: each pack's schema check (exit 1 when any pack is rejected or none is configured).
list:     the rules that apply to --paths (default: every tracked file), as the implement brief would carry them, and the checks.
check:    the checks on the files changed from --base (default HEAD, the working tree included) or on --paths; exit 1 when a check fails.
          Checks only read files; nothing is run.
${STANDARDS_REPORTED_ONLY}.
`;
/** `loki knowledge standards`: try a pack without a run. */
async function runStandards(argv: readonly string[]): Promise<number> {
  const sub = argv[0], rest = argv.slice(1), packs: string[] = [], json = rest.includes("--json");
  if (!sub || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) { process.stdout.write(STANDARDS_USAGE); return sub ? 0 : 2; }
  if (!["validate", "list", "check"].includes(sub)) { process.stderr.write(`Error: unknown subcommand '${sub}' for 'knowledge standards'\n${STANDARDS_USAGE}`); return 2; }
  let paths: string[] | null = null, base = "HEAD";
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, v = rest[i + 1];
    if (a === "--json") continue;
    if ((a === "--pack" || (a === "--paths" && sub !== "validate") || (a === "--base")) && v !== undefined && !v.startsWith("--")) {
      if (a === "--pack") packs.push(v); else if (a === "--paths") paths = v.split(",").map((x) => x.trim().replace(/^\.\//, "")).filter(Boolean); else base = v;
      i++; continue;
    }
    process.stderr.write(`Error: unknown or incomplete flag '${a}' for 'knowledge standards ${sub}'\n${STANDARDS_USAGE}`); return 2;
  }
  let repoDir = process.cwd(); try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim() || repoDir; } catch { /* not a git checkout: the current directory */ }
  if (packs.length === 0 && !standardsConfigured(repoDir)) { process.stderr.write(`No standards pack is in use: a run reads packs only with LOKI_STANDARDS=1, from LOKI_STANDARDS_PACKS and, with LOKI_STANDARDS_REPO=1, ${STANDARDS_REPO_DIR}/*.json at the base ref. Name a pack with --pack to try it.\n`); return 1; }
  const load: PackLoad = loadStandardsPacks(repoDir, process.env, packs.length ? packs : undefined, base);
  const out = (o: unknown, text: string): void => { process.stdout.write(json ? `${JSON.stringify(o, null, 2)}\n` : text); };
  const head = [...load.packs.map((p) => `VALID    ${p.name} ${p.version} (${p.rules.length} rule${p.rules.length === 1 ? "" : "s"}, ${p.checks.length} check${p.checks.length === 1 ? "" : "s"}) from ${p.source}`), ...load.rejected.map((r) => `REJECTED ${r.source}: ${r.reason}`)].join("\n") + "\n";
  if (sub === "validate") { out({ packs: load.packs.map((p) => ({ name: p.name, version: p.version, source: p.source, rules: p.rules.length, checks: p.checks.length })), rejected: load.rejected }, head); return load.rejected.length || load.packs.length === 0 ? 1 : 0; }
  if (sub === "list") {
    const files = paths ?? listRepoFilesForStandards(repoDir), b = standardsBlock(repoDir, load, paths ?? []), budget = { steps: 0 };
    const checks = load.packs.flatMap((p) => p.checks.map((c) => ({ pack: p.name, check: c.id, kind: c.kind, ...(c.rule ? { rule: c.rule } : {}), in_scope: c.kind.startsWith("pattern_") ? files.filter((f) => inScope(f, c, budget)).length : null })));
    out({ ...b.record, brief: b.text, checks, descriptions: Object.fromEntries(load.packs.map((p) => [p.name, p.description ?? null])) }, `${head}${load.packs.filter((p) => p.description).map((p) => `  ${p.name}: ${stdText(p.description!, 300)}\n`).join("")}\nRules that apply to ${paths ? `${paths.length} given path(s)` : `the ${files.length} tracked files`} (${b.record.applicable} of ${b.record.rules}; the brief block is ${b.record.chars} of at most ${b.record.cap} characters${b.record.dropped.length ? `, ${b.record.dropped.length} left out` : ""}):\n${b.text || "(no rule applies)"}\n\nChecks (run after the build, reported only):\n${checks.map((c) => `- ${c.pack}/${c.check} ${c.kind}${c.in_scope === null ? "" : ` (${c.in_scope} of the paths in scope)`}`).join("\n") || "(none)"}\n`);
    return 0;
  }
  let changed: string[];
  try { changed = paths ?? changedFiles(repoDir, base); } catch (e) { process.stderr.write(`Error: cannot list the files changed from ${base}: ${stdText((e as Error).message, 160)}\n`); return 2; }
  const results = await evaluateStandards(repoDir, load, { changed, budgetS: stdDeadlineS() });
  const label: Record<string, string> = { pass: "PASS", fail: "FAIL", could_not_run: "COULD NOT RUN" };
  out({ changed: changed.length, results, rejected: load.rejected, note: STANDARDS_REPORTED_ONLY }, `${head}\n${results.map((r) => `${label[r.result]}: ${r.pack}/${r.check} (${r.kind}): ${r.evidence}`).join("\n") || "(no checks)"}\n${STANDARDS_REPORTED_ONLY} (this command's exit code is its own: 1 when a check fails).\n`);
  return results.some((r) => r.result === "fail") ? 1 : 0;
}
