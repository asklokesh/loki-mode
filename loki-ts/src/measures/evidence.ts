// The other two records `loki metrics --by model` shows beside the pull request levels: `loki review eval` and `loki practice`, as this machine holds
// them. A file of its own because they are read from disk, and compute.ts is the pure arithmetic the Hub loads. Nothing is narrowed by days or kind:
// neither record holds a date or a kind per row. A record with no model is counted apart and never given to one.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { armReports, evalHome, mayUse, mergeResults, readCases } from "../commands/review_eval.ts";
import { practiceDir, ROW_FILE, type PracticeJob, type PracticeRow } from "../commands/practice.ts";
import { CATEGORIES } from "../ship/change.ts";
import { catalogTierRank, resolveClaudeModel } from "../util/claude_model.ts";
import { originRepo } from "../integrations/delivery.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";
import { kindName, usdText, type LevelRow } from "./compute.ts";
import { chooseBuilder, type PracticeBuild } from "./choose.ts";
import { ALL_CHANGES, KEPT_MIN } from "./kept.ts";

const NO_MODEL = "model not recorded";
const PROMPT = { A: "Loki's reviewer prompt", B: "a plain review prompt" } as const;
const few = (n: number): string => `not enough yet (${n} of ${KEPT_MIN})`;
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const list = (d: string): string[] => { try { return readdirSync(d).sort(); } catch { return []; } };
const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; } };
const clean = (s: string): string => s.replace(UNSAFE_TERMINAL_CHARS_RE, "?");
/** A placeholder zero is not a price. */
const price = (v: unknown): number | null => (typeof v === "number" && v > 0 ? v : null);

export interface ReviewRow { model: string; arm: "A" | "B"; runs: number; not_run: number; enough: boolean; caught: number | null; bug_cases: number; priced: number; usd_per_review: number | null }
export interface ReviewSection { rows: ReviewRow[]; model_not_recorded: number; unconfirmed_cases: number; cases: number; say: string | null }
export interface PracticeModelRow { model: string; runs: number; judged: number; built: number | null; unjudged: number; unreviewed_runs: number; enough: boolean; priced: number; usd_per_run: number | null }
export interface PracticeSection { rows: PracticeModelRow[]; model_not_recorded: number; nothing_built: number; other_repositories: number; say: string | null }

function reviewSection(repoDir: string, repo: string | undefined): ReviewSection {
  const none = (say: string): ReviewSection => ({ rows: [], model_not_recorded: 0, unconfirmed_cases: 0, cases: 0, say });
  // the record belongs to the repository of this folder
  if (repo && repo.toLowerCase() !== originRepo(repoDir)) return none(`Review eval is kept for the repository of this folder only, so none is shown for ${clean(repo)}.`);
  const home = evalHome(repoDir), results = join(home, "results");
  const dirs = list(results).map((x) => join(results, x)).filter((x) => existsSync(join(x, "reviews.jsonl")));
  const merged = mergeResults(dirs);
  if (typeof merged === "string") return none(`The review eval results could not be read: ${clean(merged)}.`);
  const current = new Map((existsSync(join(home, "cases")) ? readCases(join(home, "cases")).cases : []).map((c) => [c.id, c]));
  const cases = merged.cases.map((c) => { const k = current.get(c.id); return k && k.base === c.base && k.head === c.head ? k : c; }).filter(mayUse);
  const allowed = new Set(cases.map((c) => c.id)), models = merged.recs.filter((r) => r.arm !== "H"); // arm H reads people's comments: no model
  const recs = models.filter((r) => allowed.has(r.case)).map((r) => ({ ...r, usd: price(r.usd) }));
  if (!recs.length) return none(models.length ? "No reviewed case has permission to be used (loki review eval permit)." : "No review eval with a model has been run here (loki review eval run --arm A).");
  const rows: ReviewRow[] = [];
  let unnamed = 0;
  for (const a of armReports(cases, recs)) {
    const runs = a.reviews - a.not_run, enough = runs >= KEPT_MIN;
    if (!a.model) unnamed += a.reviews;
    else rows.push({ model: clean(a.model), arm: a.arm as "A" | "B", runs, not_run: a.not_run, enough, caught: enough ? a.caught.length : null, bug_cases: a.bug_cases, priced: a.priced, usd_per_review: enough ? a.usd_per_review : null });
  }
  const used = new Set(recs.map((r) => r.case)), mine = cases.filter((c) => used.has(c.id));
  return { rows, model_not_recorded: unnamed, unconfirmed_cases: mine.filter((c) => !c.confirmed).length, cases: mine.length, say: null };
}

/** The repository's practice builds a run start compares: reviewed changes, built or not by one named model. The newest of a change and model counts. */
export function practiceBuilds(repoDir: string, repo: string): PracticeBuild[] {
  // practice files in git came with the repository, from anybody: they are not what this person ran
  try {
    const held = safeGit(repoDir, ["ls-files", "--", ":(icase).loki"], { stdio: ["ignore", "pipe", "ignore"] }).toLowerCase().split("\n");
    if (held.some((f) => f === ".loki" || f === ".loki/practice" || f.startsWith(".loki/practice/"))) return [];
  } catch { /* not a git checkout: nothing came with it */ }
  const dir = practiceDir(repoDir, repo), newest = new Map<string, PracticeBuild>();
  // the jobs kept aside first, oldest first, so the job in hand overwrites them
  for (const at of [...list(join(dir, "past")).map((p) => join(dir, "past", p)), dir]) {
    const alone = new Set(readJson<PracticeJob>(join(at, "job.json"))?.unreviewed ?? []);
    for (const file of list(at).filter((f) => ROW_FILE.test(f))) {
      const row = readJson<PracticeRow>(join(at, file));
      if (!row?.model || row.model.includes(",") || !(row.seconds > 0) || alone.has(row.number) || (row.result !== "built" && row.result !== "not_built")) continue;
      newest.set(`${row.number} ${row.model}`, { change: row.number, model: row.model, built: row.result === "built", usd: price(row.usd) });
    }
  }
  return [...newest.values()];
}

function practiceSection(repoDir: string, repo: string | undefined): PracticeSection {
  const root = join(repoDir, ".loki", "practice"), want = repo ?? originRepo(repoDir);
  const mine = want ? practiceDir(repoDir, want) : null;
  const found: { row: PracticeRow; reviewed: boolean }[] = [];
  let other = 0;
  for (const name of list(root)) {
    const dir = join(root, name);
    // the job in hand, and the ones kept aside when a later one started
    for (const at of [dir, ...list(join(dir, "past")).map((p) => join(dir, "past", p))]) {
      const alone = new Set(readJson<PracticeJob>(join(at, "job.json"))?.unreviewed ?? []);
      for (const file of list(at).filter((f) => ROW_FILE.test(f))) {
        const row = readJson<PracticeRow>(join(at, file));
        if (!row) continue;
        if (mine && dir !== mine) other++;
        else found.push({ row, reviewed: !alone.has(row.number) });
      }
    }
  }
  const ran = found.filter((x) => x.row.seconds > 0), models = [...new Set(ran.flatMap((x) => x.row.model ?? []))].sort();
  const rows = models.map((model): PracticeModelRow => {
    const of = ran.filter((x) => x.row.model === model), scored = of.filter((x) => x.reviewed && (x.row.result === "built" || x.row.result === "not_built"));
    const usd = of.flatMap((x) => price(x.row.usd) ?? []), enough = scored.length >= KEPT_MIN;
    return {
      model: clean(model), runs: of.length, judged: scored.length, built: enough ? scored.filter((x) => x.row.result === "built").length : null,
      unjudged: of.filter((x) => x.row.result === "no_judge" || x.row.result === "blocked").length, unreviewed_runs: of.filter((x) => !x.reviewed).length,
      enough, priced: usd.length, usd_per_run: enough && usd.length ? usd.reduce((a, b) => a + b, 0) / usd.length : null,
    };
  });
  return { rows, model_not_recorded: ran.filter((x) => !x.row.model).length, nothing_built: found.length - ran.length, other_repositories: other, say: ran.length ? null : "No practice build is on record here (loki practice 3)." };
}

export interface Evidence { review_eval: ReviewSection; practice: PracticeSection }
export const modelEvidence = (repoDir: string, repo?: string): Evidence => ({ review_eval: reviewSection(repoDir, repo), practice: practiceSection(repoDir, repo) });
export const noEvidence = (e: Evidence): boolean => !e.review_eval.rows.length && !e.review_eval.model_not_recorded && !e.practice.rows.length && !e.practice.model_not_recorded;

const cost = (usd: number | null, priced: number, of: number, per: string): string[] => (!priced ? ["cost not measured"] : usd === null ? [] : [`${usdText(usd)} per ${per} (${priced} of ${of} priced)`]);

export function evidenceLines({ review_eval: r, practice: p }: Evidence): string[] {
  const out = ["", "Review eval: reviews of past changes, all on record on this machine"];
  if (r.say) out.push(r.say);
  for (const x of r.rows) out.push([`${x.model}, ${PROMPT[x.arm]}: ${count(x.runs, "review")} ran${x.not_run ? `, ${x.not_run} did not` : ""}`,
    x.enough ? (x.bug_cases ? `caught ${x.caught} of ${count(x.bug_cases, "bug case")}` : "no bug case to catch") : few(x.runs), ...cost(x.usd_per_review, x.priced, x.runs + x.not_run, "review")].join("; "));
  if (r.model_not_recorded) out.push(`${NO_MODEL}: ${count(r.model_not_recorded, "review")}`);
  if (r.unconfirmed_cases) out.push(`${r.unconfirmed_cases} of ${count(r.cases, "case")} not confirmed by a person.`);
  out.push("", "Practice: past changes built again, all on record in this folder");
  if (p.say) out.push(p.say);
  for (const x of p.rows) out.push([`${x.model}: ${count(x.runs, "run")}`, x.enough ? `built ${x.built} of ${x.judged} judged` : few(x.judged), ...cost(x.usd_per_run, x.priced, x.runs, "run"),
    ...(x.unjudged ? [`${x.unjudged} not judged`] : []), ...(x.unreviewed_runs ? [`${x.unreviewed_runs} on unreviewed changes, not in the result`] : [])].join("; "));
  if (p.model_not_recorded) out.push(`${NO_MODEL}: ${count(p.model_not_recorded, "run")}`);
  if (p.nothing_built) out.push(`${count(p.nothing_built, "change")} where nothing was built, so no model is counted.`);
  if (p.other_repositories) out.push(`${count(p.other_repositories, "row")} of other repositories left out.`);
  return out;
}

/** The line that marks an agent file as Loki's own, first inside its front matter: a later run replaces only a file that starts so. */
export const AGENT_HEAD = "---\n# written by loki metrics --agents, which replaces this file; remove this line to keep your own changes\n";
const KIND_IS: Readonly<Record<string, string>> = { docs: "documentation files", tests: "tests, and nothing that runs outside them", dependencies: "dependency manifests and lock files", schema: "the database schema and its migrations", "user-interface": "user interface files (styles, markup, components)", code: "code that runs" };
export interface AgentFile { name: string; kind: string; model: string; text: string }

/** One Claude Code agent per kind of change where the record made a choice: at least two models with enough settled changes of that kind to compare, and the
 *  decider's pick among them. The checker's models are never written. Pure: level rows in, file text out. */
export function agentFiles(rows: readonly LevelRow[], never: readonly string[]): AgentFile[] {
  const barred = (m: string): boolean => never.some((n) => n && resolveClaudeModel(n) === resolveClaudeModel(m));
  return CATEGORIES.flatMap((kind): AgentFile[] => {
    const compared = rows.filter((r) => r.kind === kind && r.enough && catalogTierRank(resolveClaudeModel(r.model)) !== null && !barred(r.model));
    if (new Set(compared.map((r) => resolveClaudeModel(r.model))).size < 2) return [];
    const c = chooseBuilder({ on: true, pinned: null, usual: "", runnable: compared.map((r) => r.model), never: [], repoRows: compared.map((r) => ({ ...r, kind: ALL_CHANGES })), orgRows: [] });
    if (!c.chosen) return [];
    const name = `loki-${kind}`, what = `${kindName(kind)} changes`;
    return [{ name, kind, model: c.model, text: `${AGENT_HEAD}name: ${name}\ndescription: Use for work that only makes ${what} (${KIND_IS[kind]}).\nmodel: ${c.model}\n---\nYou make ${what} only: ${KIND_IS[kind]}.\nIf the work needs anything else, or turns into another kind of change, stop and hand it back to the main conversation, saying what is done and what is left.\n` }];
  });
}
