// `loki practice [N]`: Loki builds N past changes of a repository from the commit before each, with only the issue text, and scores each by the tests the
// merged change added. New file: verify_pr_history.ts replays the check with no model call; practice builds, spends and keeps a job of its own.
// Started only by a person. It opens no pull request, pushes nothing and writes only under practiceDir and its own temp directory.

import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHmac } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ATTEMPT_EXCLUDES, assertScrubbedEnv } from "../features/attempts.ts";
import { originRepo } from "../integrations/delivery.ts";
import { catalogTierRank, resolveClaudeModel } from "../util/claude_model.ts";
import { withholdGithubTokens } from "../runner/github_token.ts";
import { readEvents } from "../engine10/events.ts";
import { finishedRun, finishedRuns, otherBands } from "../runner/router/cost_preview.ts";
import { containerAvailable, truthy, userAuthSettings } from "../runner/providers.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { END_WITH_ENV } from "../util/run_control.ts";
import { safeGit } from "../util/safe_git.ts";
import { isTestFile, isTestSidePath } from "../util/test_file_text.ts";
import { defaultCheckout, defaultPrMeta, ghText, hasOwnTestRunner, judgeMerged, parsePrRef, passedChecks, type PrMeta, type PrRef, type VerifyPrResult } from "./verify_pr.ts";
import { isReviewed, type ListedReviews, reviewsByOthers } from "./verify_pr_history.ts";

// The owner keeps the cases and a random 32-byte key. Only a keyed commitment
// goes into the audit trail, so short answers cannot be guessed from that trail.
export function privateCases(body: Record<string, unknown>, scope: string) {
  const { source, answers, key, version } = body;
  const texts = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 100 &&
    v.every(t => typeof t === "string" && t.trim() && t.length <= 8000);
  if (!texts(source) || !texts(answers) || answers.length !== source.length ||
      typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) return null;
  const commitment = createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify([scope, version, source, answers])).digest("hex");
  return { commitment, source, score(predictions: unknown) {
    if (!texts(predictions) || predictions.length !== answers.length) return null;
    return { total: answers.length, correct: answers.filter((answer, i) => answer === predictions[i]).length };
  } };
}

export const PRACTICE_SCHEMA = "loki.practice/1";
/** null reads "not known", never 0. basis is one plain sentence: where the numbers come from. */
export interface PracticePrice { usd: [number, number] | null; minutes: [number, number] | null; runs: number; basis: string }
export interface PracticeJob { schema: "loki.practice/1"; repo: string; pid: number; started_at: string; ended_at: string | null; stopped_at: string | null; asked: number; changes: number[]; /** those of `changes` nobody but the author reviewed, taken because the person asked for them */ unreviewed: number[]; /** merges passed over because nobody but the author reviewed them */ not_reviewed: number; /** merges passed over because nothing could be built or judged from them */ passed?: { no_issue: number; no_test: number; /** its tests are in a language the check has no runner for */ no_runner?: number }; price: PracticePrice; started_by: string; /** --models: each change is built once by each; absent: once, by the run's own model */ models?: string[] }
export type PracticeResult = "built" | "not_built" | "no_judge" | "blocked";
export interface PracticeRow { number: number; title: string; result: PracticeResult; reason: string; usd: number | null; seconds: number; tests_added: number; failed_on_base: number; passed_on_change: number; /** no_judge because the linked issue could not be read */ issue_unread?: true; /** the model(s) that built it, from the build's own record; absent: not recorded */ model?: string; /** Loki's own label of its build, beside `result`, which the outside tests give; absent: not known */ label?: string; /** the version of Loki that built it; absent: not known */ loki_version?: string; /** the model --models started this build on */ asked_model?: string }
/** built and not_built count reviewed changes only, and are the whole score; the others are counted in `unreviewed`. wanted: how many the person asked for; asked: how many were taken. */
export interface PracticeSummary { repo: string; wanted: number; asked: number; done: number; built: number; not_built: number; no_judge: number; blocked: number; unreviewed: { asked: number; built: number; not_built: number; verified: number; label_unknown: number }; /** of `built`: those Loki's own label reads VERIFIED, and those with no label on record */ verified: number; label_unknown: number; not_reviewed: number; passed?: PracticeJob["passed"]; issue_unread?: number; usd: number | null; minutes: number | null; running: boolean; ownership_unconfirmed?: true; stopped: boolean; price: PracticePrice; /** --models: the reviewed changes each model was started on; built and not_built above count builds */ models?: { model: string; built: number; judged: number }[]; rows: (PracticeRow & { reviewed: boolean; /** the result in words, the same in the terminal and in the Hub */ said: string })[] }
export const practiceDir = (cwd: string, repo: string): string => join(cwd, ".loki", "practice", repo.replace("/", "__").toLowerCase());

export const ROW_FILE = /^\d+(\.m\d+)?\.json$/;
/** One build of a job and the file its row is in: one for each change, or with --models one for each change and model. */
const unitsOf = (job: Pick<PracticeJob, "changes" | "models">): { n: number; model?: string; file: string }[] =>
  job.changes.flatMap((n) => (job.models ? job.models.map((model, i) => ({ n, model, file: `${n}.m${i}.json` })) : [{ n, file: `${n}.json` }]));

export interface PracticeChange { number: number; title: string; mergedAt: string; mergeSha: string; files: string[]; issues: string[] }
export interface PracticeDeps {
  env: NodeJS.ProcessEnv;
  tty: boolean;
  /** Why no practice of this repository can start on this machine, in one sentence, or null. Asked before the price. */
  ready?(repo: string): string | null;
  list(repo: string, limit: number): PracticeChange[];
  /** How many reviews by somebody else than its author a listed change has; null: could not be read. */
  others(repo: string, change: PracticeChange): number | null;
  /** The issue's title and body, never its comments. */
  issueText(repo: string, n: number): string | null;
  /** The tree the merged change started from, exported under `workDir`. */
  baseTree(ref: PrRef, workDir: string): string;
  /** Asked before each build is paid for, about the person's own checkout: the spend limits and the model endpoints an admin set. A sentence when the build may not
   *  start, else null, with what is left to spend, the endpoints, the saved provider and the person's own sign-in put where the build finds them. `spent`: the cost so far, or null if any build has no measured price. */
  allowed?(checkout: string, change: number, spent: number | null, buildEnv: NodeJS.ProcessEnv): Promise<string | null>;
  build(tree: string, task: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ usd: number | null; seconds: number; runDir: string | null }>;
  /** lokiTree null: the merged change itself. */
  judge(ref: PrRef, lokiTree: string | null): VerifyPrResult | Promise<VerifyPrResult>;
  start(dir: string): number;
  confirm(q: string): boolean;
  askNumber(q: string): number | null;
}

const clean = (s: string): string => s.replace(UNSAFE_TERMINAL_CHARS_RE, "?");
const writeWhole = (file: string, text: string): void => {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
};
const writeJson = (file: string, v: unknown): void => writeWhole(file, `${JSON.stringify(v, null, 2)}\n`);
const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; } };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const jobOf = (dir: string): PracticeJob | null => {
  const j = readJson<PracticeJob>(join(dir, "job.json"));
  return j && j.schema === PRACTICE_SCHEMA ? j : null;
};
const commandOf = (pid: number): string => {
  const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout ?? "") : "";
};
/** Only a verified practice process can be stopped. A live process with unreadable arguments still prevents a duplicate start. */
const runningState = (dir: string, j: PracticeJob): "running" | "unknown" | "stopped" => {
  if (j.ended_at !== null) return "stopped";
  if (j.pid === 0) return Date.now() - Date.parse(j.started_at) < 30_000 ? "running" : "stopped";
  if (!Number.isSafeInteger(j.pid) || j.pid < 0 || j.pid === process.pid || !alive(j.pid)) return "stopped";
  const command = commandOf(j.pid).replace(/\r?\n$/, "");
  return command === "" ? "unknown" : command.endsWith(` practice job ${resolve(dir)}`) ? "running" : "stopped";
};
const rowsOf = (dir: string, job: PracticeJob): PracticeRow[] => unitsOf(job).flatMap((u) => readJson<PracticeRow>(join(dir, u.file)) ?? []);
const span = (v: number[], n: number): [number, number] => [Math.min(...v) * n, Math.max(...v) * n];

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const dollars = (usd: readonly [number, number]): string => `$${usd[0].toFixed(2)} to $${usd[1].toFixed(2)}`;
const inMinutes = (wall: number[], n: number): [number, number] | null => (wall.length ? (span(wall, n).map((s) => Math.max(1, Math.round(s / 60))) as [number, number]) : null);
function measured(row: PracticeRow | null | undefined): row is PracticeRow & { usd: number } {
  return !!row && Number.isFinite(row.seconds) && row.seconds > 0 && typeof row.usd === "number" && Number.isFinite(row.usd) && row.usd >= 0;
}

/** What the changes practised in this folder cost, where it was measured. */
function practisedCosts(repoDir: string): number[] {
  const root = join(repoDir, ".loki", "practice");
  const list = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
  return list(root).flatMap((repo) => list(join(root, repo)).filter((f) => ROW_FILE.test(f)).flatMap((f) => {
    const row = readJson<PracticeRow>(join(root, repo, f));
    return measured(row) ? [row.usd] : [];
  }));
}

/** The likely price of n builds: from the finished runs here, else from the runs of other projects that ship with Loki (`rows` stands in for them in a test), else not known. */
export function practicePrice(repoDir: string, n: number, env: NodeJS.ProcessEnv = process.env, rows?: readonly unknown[]): PracticePrice {
  const runs = finishedRuns(repoDir, env).filter((r) => !r.odd && r.usd !== null);
  if (runs.length) return { usd: span(runs.map((r) => r.usd!), n), minutes: inMinutes(runs.flatMap((r) => r.wallS ?? []), n), runs: runs.length, basis: `From the ${plural(runs.length, "finished run")} of this repository.` };
  const bands = Object.values(otherBands(rows));
  if (bands.length) {
    const count = bands.reduce((s, b) => s + b.runs, 0);
    return { usd: span(bands.flatMap((b) => b.usd), n), minutes: inMinutes(bands.flatMap((b) => b.wall_s ?? []), n), runs: count, basis: `From ${plural(count, "run")} in other projects: no run of this repository has finished with a measured cost yet.` };
  }
  const last = practisedCosts(repoDir);
  const known = last.length ? `The last known figure is ${dollars(span(last, 1))} for one change, from the ${plural(last.length, "change")} practised here before.` : "There is no earlier figure to go by.";
  return { usd: null, minutes: null, runs: 0, basis: `The price of ${n} is not known: no run of this repository has finished with a measured cost, and Loki has no figure from other projects. ${known}` };
}

/** The price in one line, the same in the terminal and in the Hub. */
export function priceSentence(p: PracticePrice, n: number, repo: string): string {
  if (!p.usd) return p.basis;
  return `Practising on ${plural(n, "past change")} of ${repo} would cost about ${dollars(p.usd)}${p.minutes ? ` and take about ${p.minutes[0]} to ${p.minutes[1]} minutes` : ""}. ${p.basis}`;
}

const SAID: Record<PracticeResult, string> = { built: "Built", not_built: "Not built", no_judge: "Could not be judged", blocked: "Could not be run" };

export function practiceSummary(dir: string): PracticeSummary | null {
  const job = jobOf(dir);
  if (!job) return null;
  const rows = rowsOf(dir, job), units = unitsOf(job), processState = runningState(dir, job);
  const count = (r: PracticeResult): number => rows.filter((x) => x.result === r).length;
  const alone = new Set(job.unreviewed), ofAlone = (r: PracticeResult): number => rows.filter((x) => x.result === r && alone.has(x.number)).length;
  const ran = rows.filter((r) => r.seconds > 0);
  const own = (unreviewed: boolean): { verified: number; label_unknown: number } => {
    const taken = rows.filter((r) => r.result === "built" && alone.has(r.number) === unreviewed);
    return { verified: taken.filter((r) => r.label === "VERIFIED").length, label_unknown: taken.filter((r) => !r.label).length };
  };
  const unread = rows.filter((r) => r.issue_unread).length;
  const models = job.models?.map((model) => {
    const of = rows.filter((r) => r.asked_model === model && !alone.has(r.number)), built = of.filter((r) => r.result === "built").length;
    return { model, built, judged: built + of.filter((r) => r.result === "not_built").length };
  });
  return {
    ...(models ? { models } : {}),
    repo: job.repo, wanted: job.asked, asked: units.length, done: rows.length, built: count("built") - ofAlone("built"), not_built: count("not_built") - ofAlone("not_built"), no_judge: count("no_judge") - unread, issue_unread: unread, blocked: count("blocked"),
    unreviewed: { asked: units.filter((u) => alone.has(u.n)).length, built: ofAlone("built"), not_built: ofAlone("not_built"), ...own(true) }, ...own(false), not_reviewed: job.not_reviewed, passed: job.passed,
    usd: rows.length && ran.every(measured) ? ran.reduce((s, r) => s + r.usd, 0) : null, // no row ran a build: 0
    minutes: ran.length ? Math.max(1, Math.round(ran.reduce((s, r) => s + r.seconds, 0) / 60)) : null,
    running: processState === "running", ...(processState === "unknown" ? { ownership_unconfirmed: true as const } : {}), stopped: job.stopped_at !== null, price: job.price, rows: rows.map((r) => ({ ...r, reviewed: !alone.has(r.number), said: SAID[r.result] ?? r.result })),
  };
}

function passedOver(notReviewed: number, p: PracticeJob["passed"]): string | null {
  const why = ([[p?.no_issue, "with no linked issue"], [p?.no_test, "that added or changed no test"], [p?.no_runner, "whose tests Loki cannot run (it runs vitest, jest, bun and pytest tests)"], [notReviewed, "that nobody but the author reviewed"]] as const).filter(([n]) => n);
  return why.length ? `Passed over: ${why.map(([n, w]) => `${n} ${w}`).join(", ")}.` : null;
}

/** The score, the cost and how far it is. Only a change that was built and judged is in the score: the others are counted in lines of their own. */
export function practiceLines(s: PracticeSummary): string[] {
  const each = s.models?.length ?? 1, changes = s.asked / each, reviewed = s.asked - s.unreviewed.asked;
  /** Of the accepted changes, how many Loki's own label reads VERIFIED. A change with no label on record is said as that, never as not VERIFIED. */
  const reads = (x: { built: number; verified: number; label_unknown: number }): string[] => {
    if (!x.built) return [];
    if (x.label_unknown === x.built) return [`Read VERIFIED by Loki: not known, no label is on record for the ${plural(x.built, "accepted change")}.`];
    return [`Read VERIFIED by Loki: ${x.verified} of ${plural(x.built, "accepted change")}${x.label_unknown ? `; ${x.label_unknown} of them with no label on record` : ""}.`];
  };
  const score = (x: { built: number; not_built: number; verified: number; label_unknown: number }, all: number, what: string): string[] => {
    const judged = x.built + x.not_built;
    if (!all) return [];
    return [judged ? `Built: ${x.built} of ${judged} ${what}.` : s.running ? `No score yet for the ${all} ${what}.` : `No score: of the ${all} ${what}, none was built and judged.`, ...reads(x)];
  };
  const apart = (n: number | undefined, what: string): string[] => (n ? [`${n} ${what}, so ${n === 1 ? "it is" : "they are"} not in the score.`] : []);
  return [
    ...(s.models
      ? s.models.map((m) => (m.judged ? `Started on ${m.model}: built ${m.built} of ${m.judged} reviewed past changes of ${s.repo}.` : `Started on ${m.model}: no score yet.`))
      : [...score(s, reviewed, `reviewed past changes of ${s.repo}`), ...score(s.unreviewed, s.unreviewed.asked, `past changes of ${s.repo} that nobody but the author reviewed, counted apart`)]),
    ...(s.wanted > changes ? [`You asked for ${s.wanted}; ${changes} of the last ${changes + s.not_reviewed + (s.passed?.no_issue ?? 0) + (s.passed?.no_test ?? 0) + (s.passed?.no_runner ?? 0)} merged changes could be practised on.`] : []),
    ...[passedOver(s.not_reviewed, s.passed) ?? []].flat(),
    ...apart(s.blocked, "could not be run"),
    ...apart(s.no_judge, "could not be judged"),
    ...apart(s.issue_unread, "had a linked issue that could not be read"),
    s.usd === 0 && s.minutes === null && s.done === s.asked && !s.stopped ? "Nothing was built, so nothing was charged." : s.usd === null || s.minutes === null ? "Cost: not measured." : `Cost: $${s.usd.toFixed(2)}. Time: ${s.minutes} min.`,
    ...(s.stopped ? [`Stopped at ${s.done} of ${s.asked}.${s.done < s.asked ? " What the unfinished change cost is not counted." : ""}`] : s.ownership_unconfirmed ? ["Practice process ownership could not be confirmed. A new practice is blocked until the process can be identified or exits."] : s.running ? [`Practising: ${s.done} of ${s.asked} done.`] : s.done < s.asked ? [`Ended before its end, at ${s.done} of ${s.asked}. Start it again to go on with the rest.`] : []),
  ];
}
/** The lines above, then one line for each change that has a result: number, result, reason. */
export const practiceReport = (s: PracticeSummary): string => `${[...practiceLines(s), ...s.rows.map((r) => `#${r.number}${r.asked_model ? ` (${r.asked_model})` : ""} ${r.said}: ${r.reason}${r.reviewed ? "" : " Nobody but its author reviewed it."}`)].map(clean).join("\n")}\n`;

const USAGE = `Usage: loki practice [N] [owner/repo] [--unreviewed] [--models a,b] [--yes] [--detach]
       loki practice status [owner/repo]
       loki practice stop [owner/repo]
Builds the N newest merged changes that have a linked issue, added or changed a test (vitest, jest, bun or pytest) and were reviewed by somebody other than their author, each from
the commit before it, with only the issue text, and counts how many pass the tests the merged change added. A change whose own tests do not pass here is not
built. A change that could not be run or judged is counted apart, never in the score. With --unreviewed, merges nobody else reviewed fill up to N, counted
apart. With --models a,b each change is built once by each model, so a run start can compare them on the same
changes. It spends money: the price is shown first and nothing starts without your yes. Needs Docker and gh, signed in.
In a terminal it stays until the practice ends and prints the result; Ctrl-C leaves it running. --detach starts it and returns at once.
`;

/** Ends the practice that runs in `dir` and nothing else: a process id that now belongs to another program is left alone. The time of the stop, or null when none runs. */
export function stopPractice(dir: string): string | null {
  const job = jobOf(dir); // read here, not handed in: the job writes its process id a moment after the start
  if (!job || runningState(dir, job) !== "running") return null;
  const at = new Date().toISOString();
  writeJson(join(dir, "job.json"), { ...job, stopped_at: at });
  if (job.pid > 0 && runningState(dir, job) === "running") {
    try { process.kill(job.pid, "SIGTERM"); } catch { /* it ended by itself */ }
  }
  return at;
}

/** gh's own words for a call that failed, without the command that was run. */
function ghSaid(e: unknown): string {
  const x = e as { code?: string; stderr?: unknown; message?: string };
  if (x.code === "ENOENT") return "gh is not installed";
  return clean((String(x.stderr ?? "").trim() || String(x.message ?? e)).replace(/\s+/g, " ")).slice(0, 300);
}

export function runPractice(args: readonly string[], cwd: string, host: string, deps: PracticeDeps, out: (s: string) => void, err: (s: string) => void): number | Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return (out(USAGE), 0);
  const yes = args.includes("--yes"), fill = args.includes("--unreviewed"), follow = deps.tty && !args.includes("--detach");
  const rest = args.filter((a) => !["--yes", "--unreviewed", "--detach"].includes(a));
  const at = rest.indexOf("--models");
  let models: string[] | null = null;
  if (at >= 0) {
    models = [...new Set((rest.splice(at, 2)[1] ?? "").split(",").map((m) => m.trim()).filter(Boolean).map((m) => resolveClaudeModel(m)))];
    if (models.length < 2 || models.some((m) => m.startsWith("-"))) return (err(`loki practice: --models takes two or more models, as --models a,b\n${USAGE}`), 2);
  }
  const unknown = (deps.env["LOKI_PROVIDER"] || "claude") === "claude" ? models?.find((m) => catalogTierRank(m) === null) : undefined;
  if (unknown !== undefined) return (err(`loki practice: ${clean(unknown)} is not a model Loki knows, so nothing was started\n`), 2);
  const verb = rest[0] === "status" || rest[0] === "stop" ? rest.shift() : null;
  let asked = !verb && /^\d+$/.test(rest[0] ?? "") ? Number(rest.shift()) : null;
  const named = rest.shift();
  const ref = named === undefined ? null : parsePrRef(`${named}#1`, host);
  if (rest.length || (named !== undefined && !ref) || asked === 0) return (err(USAGE), 2);
  const repo = ref?.repo ?? originRepo(cwd);
  if (!repo) return (err(`loki practice: this folder has no GitHub origin; name the repository\n${USAGE}`), 2);
  const dir = resolve(practiceDir(cwd, repo));
  const job = jobOf(dir);
  if (verb) {
    const s = practiceSummary(dir);
    if (!s || (verb === "stop" && (job!.ended_at !== null || !s.running))) return (out("No practice is running here.\n"), 0);
    if (verb === "status") return (out(practiceReport(s)), 0);
    if (s.ownership_unconfirmed) return (err("Practice process ownership could not be confirmed. Check it from the host that started it.\n"), 1);
    if (stopPractice(dir) === null) return (out("No practice is running here.\n"), 0);
    return (out(`Stopped at ${s.done} of ${s.asked}.\n`), 0);
  }
  if (agentSeated(deps.env)) return (err("loki practice: only a person starts a practice; it spends money. This is an agent's session.\n"), 1);
  const refused = (): number => (out(`A practice on ${clean(repo)} is already running here, so no second one was started.\n`), 1);
  /** Another start took this job while the question stood open or the merged changes were listed: its claim is never moved aside. */
  const taken = (): boolean => jobOf(dir)?.started_at !== job?.started_at;
  const processState = job ? runningState(dir, job) : "stopped";
  if (processState === "unknown") return (err("Practice process ownership could not be confirmed, so no second practice was started.\n"), 1);
  if (job && processState === "running") return (out(`A practice on ${clean(repo)} is already running here (process ${job.pid}), so no second one was started.\n`), 1);
  const notReady = deps.ready?.(repo) ?? null;
  if (notReady !== null) return (err(`loki practice: ${clean(notReady)}\n`), 1);
  const unstarted = (): number => (err(`Nothing was started. Run loki practice ${asked ?? "N"} --yes to start without a question.\n`), 2);
  if (!yes && !deps.tty) return asked === null ? (err(USAGE), 2) : unstarted();
  const priceOf = (builds: number): { price: PracticePrice; said: string } => {
    const price = practicePrice(cwd, builds, deps.env);
    return { price, said: priceSentence(price, builds, clean(repo)) };
  };
  const begin = (next: PracticeJob): number | Promise<number> => {
    const pid = deps.start(dir), runs = `It runs in the background (process ${pid}), ${plural(unitsOf(next).filter((u) => !existsSync(join(dir, u.file))).length, next.models ? "build" : "change")}.`;
    out(follow ? `${runs} The result is printed here when it ends; Ctrl-C leaves it running.\n` : `${runs}\nSee how far it is: loki practice status ${clean(repo)}\n`);
    return follow ? followPractice(dir, out) : 0;
  };
  // A practice that died before its end is gone on with: only the changes with no row are built, after the price of what is left and a yes.
  if (job && job.ended_at === null && job.stopped_at === null && (asked === null || asked === job.asked) && (!fill || job.unreviewed.length > 0) && (models === null ? !job.models || asked === null : models.join() === job.models?.join())) {
    const done = rowsOf(dir, job).length;
    const left = unitsOf(job).filter((u) => !existsSync(join(dir, u.file)));
    out(`The last practice stopped before its end at ${done} of ${unitsOf(job).length}.\n`);
    if (left.length) out(`Change #${left[0]!.n} was not finished and is built again.\n`);
    const { price, said } = priceOf(left.length);
    out(`${job.models ? `${plural(left.length, "build")} left, priced as that many changes. ` : ""}${said}\n`);
    if (!yes && !deps.confirm("Go on with it?")) return (out("Nothing was started.\n"), 0);
    if (taken()) return refused();
    try { renameSync(join(dir, "job.json"), join(dir, "job.prev.json")); } catch { return refused(); }
    removeRecordedTmp(dir);
    const next = { ...job, pid: 0, started_at: new Date().toISOString(), price };
    writeFileSync(join(dir, "job.json"), `${JSON.stringify(next, null, 2)}\n`, { flag: "wx" });
    return begin(next);
  }
  asked ??= deps.tty ? deps.askNumber("How many past changes?") : null;
  if (asked === null || asked < 1) return (err(USAGE), 2);
  let list: PracticeChange[];
  try { list = deps.list(repo, Math.max(100, asked * 2)); } catch (e) { return (err(`loki practice: could not list the merged changes of ${clean(repo)}: ${ghSaid(e)}\n`), 2); }
  if (!list.length) return (err(`loki practice: ${clean(repo)} has no merged change\n`), 1);
  const own: PracticeChange[] = [], alone: PracticeChange[] = [], passed = { no_issue: 0, no_test: 0, no_runner: 0 };
  for (const c of [...list].sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : b.number - a.number))) {
    if (own.length >= asked) break;
    if (!c.issues.length) passed.no_issue++; // the build is given the issue text and nothing else
    else if (!c.files.some((f) => isTestFile(f))) passed.no_test++; // the merged change's tests are the judge
    else if (!c.files.some(hasOwnTestRunner)) passed.no_runner++;
    else {
      const others = deps.others(repo, c);
      // not read is not "nobody reviewed it": another change would be taken in its place, and the next practice would score other tests
      if (others === null) return (err(`loki practice: the reviews of #${c.number} of ${clean(repo)} could not be read from GitHub, so nothing was started and nothing was charged. Start it again in a moment\n`), 1);
      (isReviewed({ others }) ? own : alone).push(c);
    }
  }
  const filled = fill ? alone.slice(0, asked - own.length) : [], picked = [...own, ...filled];
  const notReviewed = alone.length - filled.length, over = passedOver(notReviewed, passed);
  const others = alone.length && !fill ? " Add --unreviewed to take the unreviewed ones too, counted apart." : "";
  if (!picked.length) return (err(`loki practice: none of the last ${list.length} merged changes of ${clean(repo)} can be practised on, so nothing was started and nothing was charged. ${over}${others}\n`), 1);
  if (over) out(`${over}\n`);
  if (picked.length < asked) out(`You asked for ${asked}; ${picked.length} of the last ${list.length} merged changes of ${clean(repo)} can be practised on.${others}\n`);
  if (filled.length) out(`Taken without a review by somebody else, counted apart: ${filled.length}.\n`);
  const builds = picked.length * (models?.length ?? 1), { price, said } = priceOf(builds);
  if (models) out(`${plural(picked.length, "past change")} built once by each of ${models.join(" and ")} is ${builds} builds, priced as that many changes.\n`);
  out(`${said}\n`);
  if (!yes && !deps.confirm(`Practise on ${picked.length} past changes?`)) return (out("Nothing was started.\n"), 0);
  mkdirSync(dir, { recursive: true });
  const next: PracticeJob = { schema: PRACTICE_SCHEMA, repo, pid: 0, started_at: new Date().toISOString(), ended_at: null, stopped_at: null, asked, changes: picked.map((c) => c.number), unreviewed: filled.map((c) => c.number), not_reviewed: notReviewed, passed, price, started_by: deps.env["LOKI_STARTED_BY"] ?? deps.env["USER"] ?? "unknown", ...(models ? { models } : {}) };
  if (taken()) return refused();
  if (job) { // the rows of an ended or stopped practice are kept aside, so they never count as done
    try { renameSync(join(dir, "job.json"), join(dir, "job.prev.json")); } catch { return refused(); }
    const past = join(dir, "past", job.started_at.replace(/[^0-9A-Za-z]/g, "-"));
    mkdirSync(past, { recursive: true });
    for (const { file } of unitsOf(job)) if (existsSync(join(dir, file))) renameSync(join(dir, file), join(past, file));
    renameSync(join(dir, "job.prev.json"), join(past, "job.json"));
    removeRecordedTmp(dir);
  }
  let fd: number;
  try { fd = openSync(join(dir, "job.json"), "wx"); } catch { return refused(); }
  try { writeSync(fd, `${JSON.stringify(next, null, 2)}\n`); } finally { closeSync(fd); }
  writeJson(join(dir, "picked.json"), picked);
  return begin(next);
}

/** Stays with the practice in `dir` until it ends, then prints the result. It only reads: Ctrl-C ends the watching and leaves the practice, a process of its own, running. */
export async function followPractice(dir: string, out: (s: string) => void, pollMs = 1000): Promise<number> {
  const left = new AbortController(), leave = (): void => left.abort();
  const owns = globalThis as Record<symbol, unknown>, STOPS = Symbol.for("loki.ownsStopSignals"); // cli.ts's blanket exit(130) stands down, so the person is told what still runs
  owns[STOPS] = true;
  process.on("SIGINT", leave);
  try {
    const key = (r: PracticeRow): string => `${r.number} ${r.asked_model ?? ""}`, told = new Set(practiceSummary(dir)?.rows.map(key));
    for (;;) {
      const s = practiceSummary(dir);
      if (!s) return 1;
      for (const r of s.rows) if (!told.has(key(r))) out(`${told.add(key(r)).size} of ${s.asked} done: #${r.number}${r.asked_model ? ` (${r.asked_model})` : ""} ${r.said}.\n`);
      if (!s.running) break;
      if (left.signal.aborted) {
        out(`\nThe practice goes on in the background, ${s.done} of ${s.asked} done.\nSee how far it is: loki practice status ${clean(s.repo)}\nStop it: loki practice stop ${clean(s.repo)}\n`);
        return 0;
      }
      await new Promise<void>((done) => {
        const t = setTimeout(done, pollMs);
        left.signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
      });
    }
  } finally {
    process.off("SIGINT", leave);
    owns[STOPS] = false;
  }
  const end = practiceSummary(dir)!; // read again: the last result can land between the two looks above
  out(practiceReport(end));
  return end.stopped || end.done >= end.asked ? 0 : 1;
}

const TMP_PREFIX = "loki-practice-";
const OWNED = ".loki-practice-owned";
/** Removes the temp directory a dead job left, only when the recorded path is one this command made. */
function removeRecordedTmp(dir: string): void {
  let at = "";
  try { at = readFileSync(join(dir, "tmp"), "utf8").trim(); } catch { return; }
  if (dirname(at) === resolve(tmpdir()) && basename(at).startsWith(TMP_PREFIX) && existsSync(join(at, OWNED))) rmSync(at, { recursive: true, force: true });
  rmSync(join(dir, "tmp"), { force: true });
}

/** What would tell the Hub, a chat or a tracker about a practice build as if it were a delivered change, or write to the person's own data folder. */
const REPORTS = /^(?:LOKI_CONTROL|LOKI_WRITEBACK|LOKI_SLACK|LOKI_TEAMS|LOKI_NOTIFY)(?:_|$)|^LOKI_(?:WEBHOOK(?:_|$)|STARTED_BY$|DATA_DIR$)/;
/** The environment of the build: no GitHub token, no path back to the person's folders. Its HOME is a folder of its own, so it finds nothing Loki keeps about this
 *  repository (~/.loki: records, checkouts, memory); linkSignIn puts the model's sign-in there. The person's own time cap stays. */
function buildEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of Object.keys(out)) if (k.startsWith("GIT_") || (k.startsWith("LOKI_E10_") && k !== "LOKI_E10_CAP_S") || REPORTS.test(k)) delete out[k];
  for (const k of ["LOKI_ALLOW_AGENT_GITHUB_TOKEN", "LOKI_DIR", "LOKI_ISOLATED_WORKTREE", "PWD", "OLDPWD", "INIT_CWD"]) delete out[k];
  Object.assign(out, { HOME: home, XDG_CONFIG_HOME: join(home, "config"), GIT_CONFIG_NOSYSTEM: "1", LOKI_CONTROL: "0" });
  out["USER"] ||= userInfo().username; // the keychain is asked for this person's entry by name
  withholdGithubTokens(out, () => {}); // a value that does not work, never an unset one: gh would then find its login in the keychain linkSignIn opens
  assertScrubbedEnv(out);
  return out;
}

/** Gives the build the person's sign-in and none of their settings to write. A sign-in is used where it lies, so a renewed one lands where the person's own sessions
 *  read it; a setting is a copy in the build's HOME, or not there. Of the Claude Code settings only the sign-in and endpoint parts are copied (userAuthSettings). */
export function linkSignIn(provider: string, env: NodeJS.ProcessEnv, build: NodeJS.ProcessEnv, os: NodeJS.Platform = process.platform): void {
  const from = env["HOME"] || homedir(), home = build["HOME"]!;
  const place = (rel: string, target: string, put: (target: string, at: string) => void): void => {
    if (!existsSync(target)) return;
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    put(target, join(home, rel));
  };
  const link = (rel: string, target = join(from, rel)): void => place(rel, target, symlinkSync);
  // dereference: a settings file that is itself a link (a dotfiles folder) must not lead back to the person's own
  const copy = (rel: string, target = join(from, rel)): void => place(rel, target, (t, at) => cpSync(t, at, { recursive: true, dereference: true, filter: (p) => existsSync(p) }));
  /** A folder that holds a sign-in and settings side by side. */
  const split = (rel: string, settings: readonly string[]): void => {
    if (existsSync(join(from, rel))) for (const name of readdirSync(join(from, rel))) (settings.includes(name) ? copy : link)(join(rel, name));
  };
  if (provider === "opencode") {
    copy("config/opencode", join(env["XDG_CONFIG_HOME"] || join(from, ".config"), "opencode"));
    if (!env["XDG_DATA_HOME"]) link(".local/share/opencode/auth.json");
  }
  if (provider !== "claude") return; // every other provider signs in with a key from the environment
  const auth = userAuthSettings({ ...env, HOME: from });
  const helpers = Object.fromEntries(Object.entries(auth.settings).map(([k, v]) => [k, v.replace(/(?:~|\$HOME|\$\{HOME\})(?=\/)/g, () => from)])); // the helper stays where the person keeps it
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), `${JSON.stringify({ env: auth.env, ...helpers })}\n`, { mode: 0o600 });
  delete build["CLAUDE_CONFIG_DIR"];
  // Claude Code reads and renews its sign-in in this folder, whatever its settings folder is; on macOS the folder also names the keychain entry, so the default one stays unnamed there
  const store = env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] ?? env["CLAUDE_CONFIG_DIR"];
  if (store) build["CLAUDE_SECURESTORAGE_CONFIG_DIR"] = store;
  else if (os !== "darwin") build["CLAUDE_SECURESTORAGE_CONFIG_DIR"] = join(from, ".claude");
  else link(".claude/.credentials.json");
  if (os === "darwin") link("Library/Keychains");
  const all = { ...auth.env, ...env };
  if (truthy(all["CLAUDE_CODE_USE_BEDROCK"])) split(".aws", ["config"]);
  if (truthy(all["CLAUDE_CODE_USE_VERTEX"])) split(".config/gcloud", ["active_config", "configurations", "properties"]);
  if (truthy(all["CLAUDE_CODE_USE_FOUNDRY"])) split(".azure", ["config", "clouds.config"]);
}

/** A tree with one commit, no history and no remote. */
function sealedTree(from: string, to: string, env: NodeJS.ProcessEnv): void {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter: (p) => p === from || dirname(p) !== from || !ATTEMPT_EXCLUDES.includes(basename(p)) });
  const who = { ...env, GIT_AUTHOR_NAME: "loki practice", GIT_AUTHOR_EMAIL: "practice@localhost", GIT_COMMITTER_NAME: "loki practice", GIT_COMMITTER_EMAIL: "practice@localhost" };
  safeGit(to, ["init", "-q"], { env: who });
  safeGit(to, ["add", "-A", "-f"], { env: who });
  safeGit(to, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "start"], { env: who });
  writeFileSync(join(env["HOME"]!, ".gitconfig"), "[user]\n\tname = loki practice\n\temail = practice@localhost\n");
}

/** What the build's own record says it saw: true when it names the merged change, the person's checkout, or the folder of their model sessions about it (named after
 *  the checkout's path). */
function sawTheAnswer(tree: string, change: PracticeChange, checkout: string): boolean {
  const runs = join(tree, ".loki", "runs");
  const ids = existsSync(runs) ? readdirSync(runs) : [];
  const talks = checkout.replace(/[^A-Za-z0-9]/g, "-").slice(0, 200);
  return ids.some((id) => {
    let text = "";
    try { text = readFileSync(join(runs, id, "events.jsonl"), "utf8"); } catch { return false; }
    return (change.mergeSha !== "" && text.includes(change.mergeSha)) || new RegExp(`pull/${change.number}(?![0-9])`).test(text) || text.includes(`${checkout}${sep}`) || text.includes(`${checkout}"`) || text.includes(`projects/${talks}`);
  });
}

const changedNothing = (tree: string): boolean => safeGit(tree, ["status", "--porcelain", "-uall"]).split("\n").filter((l) => l !== "" && !l.slice(3).startsWith(".loki")).length === 0 && safeGit(tree, ["rev-list", "--count", "HEAD"]).trim() === "1";

/** base = the tree before the merge; head = base plus Loki's own change, then the test files of the merged change. Loki's tests are left out: they never score it. */
export function overlayTree(baseDir: string, lokiTree: string, mergedDir: string, mergedChanged: readonly string[], head: string): string[] {
  cpSync(baseDir, head, { recursive: true, verbatimSymlinks: true });
  const seen = safeGit(lokiTree, ["ls-files", "-z", "-co", "--exclude-standard"]).split("\0").filter(Boolean);
  const gone = safeGit(lokiTree, ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", safeGit(lokiTree, ["rev-list", "--max-parents=0", "HEAD"]).trim().split("\n")[0]!]).split("\0").filter(Boolean);
  const bytes = (f: string): string | null => { try { return lstatSync(f).isFile() ? readFileSync(f).toString("base64") : lstatSync(f).isSymbolicLink() ? "link" : null; } catch { return null; } };
  const own = [...new Set([...seen, ...gone])].filter((f) => !f.startsWith(".loki/") && !isTestSidePath(f) && bytes(join(lokiTree, f)) !== bytes(join(baseDir, f)));
  const theirs = mergedChanged.filter((f) => isTestSidePath(f));
  const put = (rel: string, from: string): void => {
    // a link in the tree must not carry a write outside it
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      try { if (lstatSync(join(head, ...parts.slice(0, i))).isSymbolicLink()) throw new Error(`a link stands in the way of ${rel}`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    const to = join(head, rel);
    rmSync(to, { recursive: true, force: true });
    let there = true;
    try { lstatSync(join(from, rel)); } catch { there = false; }
    if (!there) return;
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(from, rel), to, { recursive: true, verbatimSymlinks: true });
  };
  for (const f of own) put(f, lokiTree);
  for (const f of theirs) put(f, mergedDir);
  return [...new Set([...own, ...theirs])].sort();
}

type Score = Pick<PracticeRow, "result" | "reason" | "failed_on_base" | "passed_on_change">;
function scoreOf(r: VerifyPrResult): Score {
  const n = r.notes.reduce((s, x) => s + Number(/^(\d+) test\(s\) in .* fail on the base commit and pass/.exec(x)?.[1] ?? 0), 0);
  const no = (result: PracticeResult, reason: string): Score => ({ result, reason, failed_on_base: 0, passed_on_change: 0 });
  if (r.blocked) return no("blocked", `Its tests could not run here: ${(r.reasons.at(-1) ?? "no reason given").slice(0, 200)}.`);
  if (passedChecks(r)) return { result: "built", reason: "The tests the merged change added pass on Loki's change.", failed_on_base: n, passed_on_change: n };
  if ((r as { onlyNew?: true }).onlyNew || r.noProof || r.reasons.some((x) => x.includes("also pass on the base commit"))) return no("no_judge", "The tests of the merged change do not show what it does, so there is nothing to judge by.");
  return no("not_built", "The tests the merged change added do not pass on Loki's change.");
}

/** The models of the build sessions of a run, from its events: those that answered, else the one the session was started with. Undefined when
 *  any build session names neither, so a row is never given to a model that did only part of it. */
export function builtBy(runDir: string): string | undefined {
  const evs = readEvents(join(runDir, "events.jsonl")).filter((e) => (e.stage === "implement" || e.stage === "fix") && (e.type === "session.started" || e.type === "cost"));
  const sessions = new Map<string, string[]>();
  for (const e of evs) {
    const id = String(e.data["session_id"] ?? ""), by = e.data["answered_by"], asked = e.data["model"];
    const names = e.type === "cost" && Array.isArray(by) ? by.filter((m): m is string => typeof m === "string" && m !== "") : [];
    if (names.length) sessions.set(id, names);
    else if (!sessions.get(id)?.length) sessions.set(id, e.type === "session.started" && typeof asked === "string" && asked ? [asked] : []);
  }
  const all = [...sessions.values()];
  return all.length && all.every((m) => m.length) ? [...new Set(all.flat())].sort().join(", ") : undefined;
}

/** Loki's own reading of a build: the label a person is shown for that run (util/run_outputs.ts resultOfRun) and the version that began it. A run that did not end
 *  with a verdict of its own has no label here. */
async function readsAs(runDir: string): Promise<Pick<PracticeRow, "label" | "loki_version">> {
  try {
    const events = readEvents(join(runDir, "events.jsonl"));
    const version = events.find((e) => e.type === "run.started")?.data["loki_version"];
    const ended = typeof events.findLast((e) => e.type === "run.completed")?.data["verdict"] === "string";
    const label = ended ? (await import("../util/run_outputs.ts")).resultOfRun(runDir, basename(runDir))?.label : undefined;
    return { ...(label ? { label } : {}), ...(typeof version === "string" && version ? { loki_version: version } : {}) };
  } catch { return {}; }
}

async function practiceOne(dir: string, repo: string, change: PracticeChange, deps: PracticeDeps, signal: AbortSignal, asked?: string): Promise<PracticeRow | null> {
  const row: PracticeRow = { ...(asked ? { asked_model: asked } : {}), number: change.number, title: change.title, result: "no_judge", reason: "", usd: 0, seconds: 0, tests_added: change.files.filter((f) => isTestFile(f)).length, failed_on_base: 0, passed_on_change: 0 };
  const m = /^([^#]+)#(\d+)$/.exec(change.issues[0] ?? "");
  let task: string | null = null;
  try { task = m ? deps.issueText(m[1]!, Number(m[2])) : null; } catch { task = null; }
  if (!task?.trim()) return { ...row, issue_unread: true, reason: "The linked issue could not be read." };
  const ref: PrRef = { repo, number: change.number };
  // the merged change is judged first, with no model call: what cannot be shown here is not paid for
  const unbuilt = (result: "no_judge" | "blocked", why: string): PracticeRow =>
    ({ ...row, result, reason: `The merged change's own tests ${result === "blocked" ? "could not run here" : "did not pass the check here"}, so it was not built: ${why.replace(/\.+$/, "").slice(0, 200)}.` });
  try {
    const merged = await deps.judge(ref, null);
    if (!passedChecks(merged)) return unbuilt(merged.blocked ? "blocked" : "no_judge", merged.reasons.at(-1) ?? "no reason given");
  } catch (e) { return unbuilt("blocked", (e as Error).message.split("\n")[0]!); }
  if (signal.aborted || jobOf(dir)?.stopped_at) return null;
  const work = mkdtempSync(join(resolve(tmpdir()), TMP_PREFIX));
  writeFileSync(join(work, OWNED), "");
  writeWhole(join(dir, "tmp"), `${work}\n`);
  let ran = 0, t0 = 0, model: string | undefined, own: Pick<PracticeRow, "label" | "loki_version"> = {};
  let usd: number | null = 0; // nothing is charged before the build starts
  try {
    const home = join(work, "home"), tree = join(work, "tree"), checkout = join(work, "co");
    mkdirSync(home);
    mkdirSync(checkout);
    const env = buildEnv(deps.env, home);
    if (asked) { // the named model builds: nothing else of the person's environment picks one
      for (const k of ["LOKI_MODEL_OVERRIDE", "LOKI_MODEL_DEVELOPMENT", "LOKI_CLAUDE_MODEL_DEVELOPMENT", "LOKI_DEFAULT_SESSION_MODEL", "LOKI_MODELS", "LOKI_SESSION_MODEL_SOURCE"]) delete env[k];
      env["LOKI_SESSION_MODEL"] = asked;
    }
    sealedTree(deps.baseTree(ref, checkout), tree, env);
    rmSync(checkout, { recursive: true, force: true }); // it holds the merged change
    const checkoutOf = resolve(dir, "../../..");
    const summary = practiceSummary(dir);
    const spentSoFar = summary?.done === 0 ? 0 : summary?.usd ?? null;
    const no = (await deps.allowed?.(checkoutOf, change.number, spentSoFar, env)) ?? null;
    if (no !== null) return { ...row, result: "blocked", reason: no };
    if (signal.aborted) return null;
    t0 = Date.now();
    usd = null;
    const built = await deps.build(tree, task, env, signal);
    if (signal.aborted) return null;
    ran = Math.max(1, Math.round(built.seconds || (Date.now() - t0) / 1000));
    usd = built.usd;
    model = built.runDir === null ? undefined : builtBy(built.runDir);
    own = built.runDir === null ? {} : await readsAs(built.runDir);
    const spent = { ...row, usd, seconds: ran, ...(model ? { model } : {}), ...own };
    if (built.runDir === null || (usd === null && changedNothing(tree))) return { ...spent, result: "blocked", reason: "The build could not start here." };
    if (sawTheAnswer(tree, change, checkoutOf)) return { ...spent, result: "blocked", reason: "The build looked at the merged change or the original checkout, so its score does not count." };
    return { ...spent, ...scoreOf(await deps.judge(ref, tree)) };
  } catch (e) {
    return { ...row, ...(model ? { model } : {}), ...own, usd, seconds: ran || (t0 && Math.max(1, Math.round((Date.now() - t0) / 1000))), result: "blocked", reason: `Its tests could not run here: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}.` };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(join(dir, "tmp"), { force: true });
  }
}

/** The background half: every change of the job in `dir` that has no row yet. */
export async function runPracticeJob(dir: string, deps: PracticeDeps, out: (s: string) => void): Promise<number> {
  if (agentSeated(deps.env)) return 1;
  const job = jobOf(dir);
  const picked = readJson<PracticeChange[]>(join(dir, "picked.json"));
  if (!job || !picked || job.ended_at !== null) return 2;
  writeJson(join(dir, "job.json"), { ...job, pid: process.pid });
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const owns = globalThis as Record<symbol, unknown>, STOPS = Symbol.for("loki.ownsStopSignals"); // cli.ts's blanket exit(143) stands down, so the build is ended and its folder removed first
  owns[STOPS] = true;
  process.on("SIGTERM", onSignal);
  // a stop that could not reach this process is still in the job's file
  const watch = setInterval(() => { if (jobOf(dir)?.stopped_at) stop.abort(); }, 1000);
  try {
    for (const { n, model, file } of unitsOf(job)) {
      if (stop.signal.aborted || jobOf(dir)?.stopped_at) break;
      const change = picked.find((c) => c.number === n);
      if (!change || existsSync(join(dir, file))) continue;
      const row = await practiceOne(dir, job.repo, change, deps, stop.signal, model);
      if (!row) break;
      writeJson(join(dir, file), row);
      out(`#${n}: ${row.result}\n`);
    }
  } finally {
    clearInterval(watch);
    process.off("SIGTERM", onSignal);
    owns[STOPS] = false;
  }
  writeJson(join(dir, "job.json"), { ...(jobOf(dir) ?? job), ended_at: new Date().toISOString() });
  out(practiceReport(practiceSummary(dir)!));
  return 0;
}

const readLine = (q: string): string => {
  process.stdout.write(`${q} `);
  const b = Buffer.alloc(64);
  try { return b.subarray(0, readSync(0, b, 0, b.length, null)).toString().trim(); } catch { return ""; }
};

export function productionPracticeDeps(env: NodeJS.ProcessEnv, host: string): PracticeDeps {
  const gh = (args: string[]): string => ghText(args, env, host);
  const at = (r: PrRef): PrRef => (host === "github.com" ? r : { ...r, host });
  /** The merged change as it stood: its base is the only target, and no issue check is read, so the tests it added are the judge. */
  const metaOf = (r: PrRef): PrMeta => {
    const m = defaultPrMeta(r, env, true);
    return { ...m, targetSha: m.baseSha, mergeBase: m.baseSha, issueRefs: [], files: undefined, sideBase: undefined };
  };
  const listed = new Map<number, ListedReviews>();
  return {
    env,
    tty: process.stdin.isTTY === true,
    ready: (repo) => {
      // the changes are judged in containers; asked now, so that nothing is paid for a build that cannot be judged
      const c = containerAvailable("", (argv) => {
        if (argv[0] !== "info") return { status: 0, out: "" }; // the images are the judge's own to fetch
        const r = spawnSync(env["LOKI_VPR_DOCKER"] || "docker", argv, { env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
        return { status: r.error ? null : r.status, out: (r.stdout ?? "").trim() };
      });
      if (!c.ok) return `practice judges each change in a container, and ${c.why}. Start Docker, then start the practice again`;
      // the repository itself is asked for: a sign-in that cannot read it is no sign-in for this practice. Not over REST: with GH_HOST set, gh asks that without a
      // sign-in too and a public repository answers, while the list of merged changes needs one
      try { gh(["repo", "view", repo, "--json", "nameWithOwner"]); } catch (e) { return `practice reads the merged changes of ${repo} with gh, and that failed: ${ghSaid(e).replace(/\.+$/, "")}. Check it with gh auth status, sign in with gh auth login, then start the practice again`; }
      return null;
    },
    list: (repo, limit) => {
      type Listed = { number: number; title: string; mergedAt: string; mergeCommit: { oid?: string } | null; files: { path: string; changeType?: string }[] | null; closingIssuesReferences: { number: number; repository?: { name?: string; owner?: { login?: string } } }[] | null } & ListedReviews;
      const all = JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "merged", "--limit", String(limit), "--json", "number,title,mergedAt,mergeCommit,files,closingIssuesReferences,author,reviews"])) as Listed[];
      for (const { number, author, reviews } of all) listed.set(number, { author, reviews });
      return all.map((p) => ({
        number: p.number, title: p.title, mergedAt: p.mergedAt, mergeSha: p.mergeCommit?.oid ?? "", files: (p.files ?? []).filter((f) => f.changeType !== "DELETED").map((f) => f.path),
        issues: (p.closingIssuesReferences ?? []).map((i) => `${i.repository?.owner?.login ?? repo.split("/")[0]}/${i.repository?.name ?? repo.split("/")[1]}#${i.number}`),
      }));
    },
    others: (repo, c) => reviewsByOthers(repo, c.number, listed.get(c.number) ?? {}, env, host),
    issueText: (repo, n) => {
      const j = JSON.parse(gh(["api", `repos/${repo}/issues/${n}`])) as { title?: string; body?: string | null };
      return `${j.title ?? ""}\n\n${j.body ?? ""}`.trim() || null;
    },
    baseTree: (ref, work) => defaultCheckout(at(ref), metaOf(at(ref)), work, env).baseDir,
    allowed: async (checkout, change, spent, buildEnv) => {
      const { budgetStart, resolveCap } = await import("../e10ext/budget_cap.ts");
      const { keepPolicy, policyOf } = await import("../util/company_endpoints.ts");
      const { resolveRunProvider } = await import("../runner/state.ts");
      const rp = resolveRunProvider(undefined, env, checkout);
      if (rp.refusal) return rp.refusal.trim().split("\n")[0]!;
      if (rp.source === "saved") buildEnv["LOKI_PROVIDER"] = rp.provider;
      linkSignIn(rp.provider, env, buildEnv);
      const cap = resolveCap(null, checkout, env);
      if ("error" in cap) return `${cap.error}.`;
      const asked = { ...env };
      const room: Parameters<typeof budgetStart>[2] = { usd: 0, source: cap.source }; // only what an admin or a budget leaves
      if ((await budgetStart(checkout, `practice-${change}`, room, asked, { provider: rp.provider })) !== null) return "A spend limit or the list of model endpoints set for this repository does not allow this build, so it was not started.";
      if (room.usd > 0 && spent === null) return "A previous build has no measured price, so the remaining repository budget cannot be checked. This build was not started.";
      const left = room.usd > 0 && spent !== null ? room.usd - spent : null; // the Hub does not count a practice, so its own cost so far is taken off here
      if (left !== null && left <= 0) return "The spend limit set for this repository is reached, so this build was not started.";
      const usd = Math.min(cap.usd > 0 ? cap.usd : Infinity, left ?? Infinity);
      if (Number.isFinite(usd)) buildEnv["LOKI_BUDGET_LIMIT"] = String(usd);
      const policy = policyOf(asked);
      if (policy) keepPolicy("", policy, buildEnv); // the build's tree names no repository and asks no Hub: it is held to the list it finds in its own HOME
      return null;
    },
    build: async (tree, task, childEnv, signal) => {
      const t0 = Date.now();
      // --isolation checkout: it builds in this tree, not in a worktree of its own; the container boundary stays as the person has it.
      const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", "engine10", "--no-pr", "--isolation", "checkout", "--", task], { cwd: tree, env: { ...childEnv, [END_WITH_ENV]: String(process.pid) }, stdio: ["ignore", "inherit", "inherit"] });
      const end = (): void => { child.kill("SIGTERM"); };
      signal.addEventListener("abort", end, { once: true });
      await new Promise<void>((done) => {
        child.on("error", () => done());
        child.on("exit", () => done());
      });
      signal.removeEventListener("abort", end);
      const runs = join(tree, ".loki", "runs");
      const last = existsSync(runs) ? readdirSync(runs).sort().at(-1) : undefined;
      const runDir = last ? join(runs, last) : null;
      return { usd: runDir ? (finishedRun(runDir)?.usd ?? null) : null, seconds: (Date.now() - t0) / 1000, runDir };
    },
    judge: (ref, lokiTree) => {
      let meta: PrMeta | null = null;
      const inPlaceOfTheChange: Parameters<typeof judgeMerged>[2] = lokiTree === null ? {} : {
        checkout: (r, m, w) => {
          const co = defaultCheckout(r, m, w, env);
          const head = join(w, "loki-head");
          return { baseDir: co.baseDir, headDir: head, changed: overlayTree(co.baseDir, lokiTree, co.headDir, co.changed, head), merge: { state: "same" } };
        },
      };
      return judgeMerged(at(ref), env, {
        prMeta: (r) => (meta = metaOf(r)),
        current: () => (meta ? { head: meta.headSha, target: meta.baseSha } : null),
        findings: undefined,
        ...inPlaceOfTheChange,
      });
    },
    start: (dir) => {
      const log = openSync(join(dir, "job.log"), "a");
      try {
        const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", "practice", "job", dir], { detached: true, stdio: ["ignore", log, log], env });
        child.unref();
        return child.pid ?? 0;
      } finally {
        closeSync(log);
      }
    },
    confirm: (q) => /^y(es)?$/i.test(readLine(`${q} [y/N]`)),
    askNumber: (q) => {
      const a = readLine(q);
      return /^\d+$/.test(a) ? Number(a) : null;
    },
  };
}
