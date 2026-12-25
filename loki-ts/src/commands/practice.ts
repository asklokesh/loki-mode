// `loki practice [N]`: Loki builds N past changes of a repository from the commit before each, with only the issue text, and scores each by the tests the
// merged change added. New file: verify_pr_history.ts replays the check with no model call; practice builds, spends and keeps a job of its own.
// Started only by a person. It opens no pull request, pushes nothing and writes only under practiceDir and its own temp directory.

import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ATTEMPT_EXCLUDES, assertScrubbedEnv } from "../features/attempts.ts";
import { originRepo } from "../integrations/delivery.ts";
import { withholdGithubTokens } from "../runner/github_token.ts";
import { finishedRun, finishedRuns } from "../runner/router/cost_preview.ts";
import { containerAvailable, truthy, userAuthSettings } from "../runner/providers.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { END_WITH_ENV } from "../util/run_control.ts";
import { safeGit } from "../util/safe_git.ts";
import { isTestFile, isTestSidePath } from "../util/test_file_text.ts";
import { defaultCheckout, defaultPrMeta, ghText, judgeMerged, parsePrRef, passedChecks, type PrMeta, type PrRef, type VerifyPrResult } from "./verify_pr.ts";
import { isReviewed, type ListedReviews, reviewsByOthers } from "./verify_pr_history.ts";

export const PRACTICE_SCHEMA = "loki.practice/1";
/** null reads "not measured", never 0. basis is one plain sentence: where the numbers come from. */
export interface PracticePrice { usd: [number, number] | null; minutes: [number, number] | null; runs: number; basis: string }
export interface PracticeJob { schema: "loki.practice/1"; repo: string; pid: number; started_at: string; ended_at: string | null; stopped_at: string | null; asked: number; changes: number[]; /** those of `changes` nobody but the author reviewed, taken because the person asked for them */ unreviewed: number[]; /** merges passed over because nobody but the author reviewed them */ not_reviewed: number; /** merges passed over because nothing could be built or judged from them */ passed?: { no_issue: number; no_test: number }; price: PracticePrice; started_by: string }
export type PracticeResult = "built" | "not_built" | "no_judge" | "blocked";
export interface PracticeRow { number: number; title: string; result: PracticeResult; reason: string; usd: number | null; seconds: number; tests_added: number; failed_on_base: number; passed_on_change: number; /** no_judge because the linked issue could not be read */ issue_unread?: true }
/** built counts reviewed changes only; the others are counted in `unreviewed`. wanted: how many the person asked for; asked: how many were taken. */
export interface PracticeSummary { repo: string; wanted: number; asked: number; done: number; built: number; not_built: number; no_judge: number; blocked: number; unreviewed: { asked: number; built: number }; not_reviewed: number; passed?: PracticeJob["passed"]; issue_unread?: number; usd: number | null; minutes: number | null; running: boolean; stopped: boolean; price: PracticePrice; rows: (PracticeRow & { reviewed: boolean })[] }
export const practiceDir = (cwd: string, repo: string): string => join(cwd, ".loki", "practice", repo.replace("/", "__").toLowerCase());

export interface PracticeChange { number: number; title: string; mergedAt: string; mergeSha: string; files: string[]; issues: string[] }
export interface PracticeDeps {
  env: NodeJS.ProcessEnv;
  tty: boolean;
  /** Why no practice can start on this machine, in one sentence, or null. Asked before the price. */
  ready?(): string | null;
  list(repo: string, limit: number): PracticeChange[];
  /** How many reviews by somebody else than its author a listed change has; null: could not be read. */
  others(repo: string, change: PracticeChange): number | null;
  /** The issue's title and body, never its comments. */
  issueText(repo: string, n: number): string | null;
  /** The tree the merged change started from, exported under `workDir`. */
  baseTree(ref: PrRef, workDir: string): string;
  /** Asked before each build is paid for, about the person's own checkout: the spend limits and the model endpoints an admin set. A sentence when the build may not
   *  start, else null, with what is left to spend, the endpoints, the saved provider and the person's own sign-in put where the build finds them. `spent`: what this practice cost so far. */
  allowed?(checkout: string, change: number, spent: number, buildEnv: NodeJS.ProcessEnv): Promise<string | null>;
  build(tree: string, task: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ usd: number | null; seconds: number; runDir: string | null }>;
  /** lokiTree null: the merged change itself. */
  judge(ref: PrRef, lokiTree: string | null): VerifyPrResult;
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
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const jobOf = (dir: string): PracticeJob | null => {
  const j = readJson<PracticeJob>(join(dir, "job.json"));
  return j && j.schema === PRACTICE_SCHEMA ? j : null;
};
const commandOf = (pid: number): string => {
  const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout ?? "") : "";
};
/** The recorded process is this job's own. A process id another program has now is not it; where ps does not answer, a living process counts. */
const isOurs = (dir: string, pid: number): boolean => {
  if (!alive(pid)) return false;
  const command = commandOf(pid);
  return command === "" || command.includes(`practice job ${dir}`);
};
const isRunning = (dir: string, j: PracticeJob): boolean => j.ended_at === null && (j.pid > 0 ? isOurs(resolve(dir), j.pid) : Date.now() - Date.parse(j.started_at) < 30_000);
const rowsOf = (dir: string, changes: readonly number[]): PracticeRow[] => changes.flatMap((n) => readJson<PracticeRow>(join(dir, `${n}.json`)) ?? []);
const span = (v: number[], n: number): [number, number] => [Math.min(...v) * n, Math.max(...v) * n];

export function practicePrice(repoDir: string, n: number, env: NodeJS.ProcessEnv = process.env): PracticePrice {
  const runs = finishedRuns(repoDir, env).filter((r) => !r.odd && r.usd !== null);
  if (!runs.length) return { usd: null, minutes: null, runs: 0, basis: `The price of ${n} is not measured on this repository yet.` };
  const wall = runs.flatMap((r) => r.wallS ?? []);
  const minutes = wall.length ? (span(wall, n).map((s) => Math.max(1, Math.round(s / 60))) as [number, number]) : null;
  return { usd: span(runs.map((r) => r.usd!), n), minutes, runs: runs.length, basis: `From the ${runs.length} finished runs of this repository.` };
}

const priceSentence = (p: PracticePrice, n: number, repo: string): string => {
  if (!p.usd) return p.basis;
  const time = p.minutes ? ` and take about ${p.minutes[0]} to ${p.minutes[1]} minutes` : "";
  return `Practising on ${n} past changes of ${repo} would cost about $${p.usd[0].toFixed(2)} to $${p.usd[1].toFixed(2)}${time}, from the ${p.runs} finished runs of this repository.`;
};

export function practiceSummary(dir: string): PracticeSummary | null {
  const job = jobOf(dir);
  if (!job) return null;
  const rows = rowsOf(dir, job.changes);
  const count = (r: PracticeResult): number => rows.filter((x) => x.result === r).length;
  const alone = new Set(job.unreviewed), builtAlone = rows.filter((r) => r.result === "built" && alone.has(r.number)).length;
  const ran = rows.filter((r) => r.seconds > 0);
  const unread = rows.filter((r) => r.issue_unread).length;
  return {
    repo: job.repo, wanted: job.asked, asked: job.changes.length, done: rows.length, built: count("built") - builtAlone, not_built: count("not_built"), no_judge: count("no_judge") - unread, issue_unread: unread, blocked: count("blocked"),
    unreviewed: { asked: alone.size, built: builtAlone }, not_reviewed: job.not_reviewed, passed: job.passed,
    usd: rows.length && ran.every((r) => r.usd !== null) ? ran.reduce((s, r) => s + r.usd!, 0) : null, // no row ran a build: 0
    minutes: ran.length ? Math.max(1, Math.round(ran.reduce((s, r) => s + r.seconds, 0) / 60)) : null,
    running: isRunning(dir, job), stopped: job.stopped_at !== null, price: job.price, rows: rows.map((r) => ({ ...r, reviewed: !alone.has(r.number) })),
  };
}

function passedOver(notReviewed: number, p: PracticeJob["passed"]): string | null {
  const why = ([[p?.no_issue, "with no linked issue"], [p?.no_test, "that added or changed no test"], [notReviewed, "that nobody but the author reviewed"]] as const).filter(([n]) => n);
  return why.length ? `Passed over: ${why.map(([n, w]) => `${n} ${w}`).join(", ")}.` : null;
}

export function practiceLines(s: PracticeSummary): string[] {
  const reviewed = s.asked - s.unreviewed.asked;
  return [
    ...(reviewed ? [`Built: ${s.built} of ${reviewed} reviewed past changes of ${s.repo}.`] : []),
    ...(s.unreviewed.asked ? [`Built: ${s.unreviewed.built} of ${s.unreviewed.asked} past changes of ${s.repo} that nobody but the author reviewed, counted apart.`] : []),
    ...(s.wanted > s.asked ? [`You asked for ${s.wanted}; ${s.asked} of the last ${s.asked + s.not_reviewed + (s.passed?.no_issue ?? 0) + (s.passed?.no_test ?? 0)} merged changes could be practised on.`] : []),
    ...[passedOver(s.not_reviewed, s.passed) ?? []].flat(),
    ...(s.issue_unread ? [`${s.issue_unread} had a linked issue that could not be read.`] : []),
    ...(s.no_judge ? [`${s.no_judge} could not be judged.`] : []),
    s.usd === 0 && s.minutes === null && s.done === s.asked && !s.stopped ? "Nothing was built, so nothing was charged." : s.usd === null || s.minutes === null ? "Cost: not measured." : `Cost: $${s.usd.toFixed(2)}. Time: ${s.minutes} min.`,
    ...(s.stopped ? [`Stopped at ${s.done} of ${s.asked}.${s.done < s.asked ? " What the unfinished change cost is not counted." : ""}`] : s.running ? [`Practising: ${s.done} of ${s.asked} done.`] : []),
  ];
}

const USAGE = `Usage: loki practice [N] [owner/repo] [--unreviewed] [--yes]
       loki practice status [owner/repo]
       loki practice stop [owner/repo]
Builds the N newest merged changes that have a linked issue, added or changed a test and were reviewed by somebody other than their author, each from
the commit before it, with only the issue text, and counts how many pass the tests the merged change added. A change whose own tests do not pass here is not
built. With --unreviewed, merges nobody else reviewed fill up to N, counted apart. It spends money: the price is shown first and nothing starts without your
yes. Needs Docker and gh.
`;

/** Ends the practice that runs in `dir` and nothing else: a process id that now belongs to another program is left alone. The time of the stop, or null when none runs. */
export function stopPractice(dir: string): string | null {
  const job = jobOf(dir); // read here, not handed in: the job writes its process id a moment after the start
  if (!job || !isRunning(dir, job)) return null;
  const at = new Date().toISOString();
  writeJson(join(dir, "job.json"), { ...job, stopped_at: at });
  if (job.pid > 0 && commandOf(job.pid).includes(`practice job ${resolve(dir)}`)) {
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

export function runPractice(args: readonly string[], cwd: string, host: string, deps: PracticeDeps, out: (s: string) => void, err: (s: string) => void): number {
  if (args.includes("--help") || args.includes("-h")) return (out(USAGE), 0);
  const yes = args.includes("--yes"), fill = args.includes("--unreviewed");
  const rest = args.filter((a) => a !== "--yes" && a !== "--unreviewed");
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
    if (verb === "status") return (out(`${[...practiceLines(s), ...s.rows.filter((r) => r.result === "no_judge").map((r) => `#${r.number}: ${r.reason}`)].map(clean).join("\n")}\n`), 0);
    if (stopPractice(dir) === null) return (out("No practice is running here.\n"), 0);
    return (out(`Stopped at ${s.done} of ${s.asked}.\n`), 0);
  }
  if (agentSeated(deps.env)) return (err("loki practice: only a person starts a practice; it spends money. This is an agent's session.\n"), 1);
  const refused = (): number => (out(`A practice on ${clean(repo)} is already running here, so no second one was started.\n`), 1);
  /** Another start took this job while the question stood open or the merged changes were listed: its claim is never moved aside. */
  const taken = (): boolean => jobOf(dir)?.started_at !== job?.started_at;
  if (job && isRunning(dir, job)) return (out(`A practice on ${clean(repo)} is already running here (process ${job.pid}), so no second one was started.\n`), 1);
  const notReady = deps.ready?.() ?? null;
  if (notReady !== null) return (err(`loki practice: ${clean(notReady)}\n`), 1);
  const unstarted = (): number => (err(`Nothing was started. Run loki practice ${asked ?? "N"} --yes to start without a question.\n`), 2);
  if (!yes && !deps.tty) return asked === null ? (err(USAGE), 2) : unstarted();
  const begin = (next: PracticeJob): number => {
    const pid = deps.start(dir);
    out(`It runs in the background (process ${pid}), ${next.changes.length} change${next.changes.length === 1 ? "" : "s"}.\nSee how far it is: loki practice status\n`);
    return 0;
  };
  // A practice that died before its end is gone on with: only the changes with no row are built, after the price of what is left and a yes.
  if (job && job.ended_at === null && job.stopped_at === null && (asked === null || asked === job.asked) && (!fill || job.unreviewed.length > 0)) {
    const done = rowsOf(dir, job.changes).length;
    const left = job.changes.filter((n) => !existsSync(join(dir, `${n}.json`)));
    out(`The last practice stopped before its end at ${done} of ${job.changes.length}.\n`);
    if (left.length) out(`Change #${left[0]} was not finished and is built again.\n`);
    const price = practicePrice(cwd, left.length, deps.env);
    out(`${priceSentence(price, left.length, clean(repo))}\n`);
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
  const own: PracticeChange[] = [], alone: PracticeChange[] = [], passed = { no_issue: 0, no_test: 0 };
  for (const c of [...list].sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : -1))) {
    if (own.length >= asked) break;
    if (!c.issues.length) passed.no_issue++; // the build is given the issue text and nothing else
    else if (!c.files.some((f) => isTestFile(f))) passed.no_test++; // the merged change's tests are the judge
    else (isReviewed({ others: deps.others(repo, c) }) ? own : alone).push(c);
  }
  const filled = fill ? alone.slice(0, asked - own.length) : [], picked = [...own, ...filled];
  const notReviewed = alone.length - filled.length, over = passedOver(notReviewed, passed);
  const others = alone.length && !fill ? " Add --unreviewed to take the unreviewed ones too, counted apart." : "";
  if (!picked.length) return (err(`loki practice: none of the last ${list.length} merged changes of ${clean(repo)} can be practised on, so nothing was started and nothing was charged. ${over}${others}\n`), 1);
  if (over) out(`${over}\n`);
  if (picked.length < asked) out(`You asked for ${asked}; ${picked.length} of the last ${list.length} merged changes of ${clean(repo)} can be practised on.${others}\n`);
  if (filled.length) out(`Taken without a review by somebody else, counted apart: ${filled.length}.\n`);
  const price = practicePrice(cwd, picked.length, deps.env);
  out(`${priceSentence(price, picked.length, clean(repo))}\n`);
  if (!yes && !deps.confirm(`Practise on ${picked.length} past changes?`)) return (out("Nothing was started.\n"), 0);
  mkdirSync(dir, { recursive: true });
  const next: PracticeJob = { schema: PRACTICE_SCHEMA, repo, pid: 0, started_at: new Date().toISOString(), ended_at: null, stopped_at: null, asked, changes: picked.map((c) => c.number), unreviewed: filled.map((c) => c.number), not_reviewed: notReviewed, passed, price, started_by: deps.env["LOKI_STARTED_BY"] ?? deps.env["USER"] ?? "unknown" };
  if (taken()) return refused();
  if (job) { // the rows of an ended or stopped practice are kept aside, so they never count as done
    try { renameSync(join(dir, "job.json"), join(dir, "job.prev.json")); } catch { return refused(); }
    const past = join(dir, "past", job.started_at.replace(/[^0-9A-Za-z]/g, "-"));
    mkdirSync(past, { recursive: true });
    for (const n of job.changes) if (existsSync(join(dir, `${n}.json`))) renameSync(join(dir, `${n}.json`), join(past, `${n}.json`));
    renameSync(join(dir, "job.prev.json"), join(past, "job.json"));
    removeRecordedTmp(dir);
  }
  let fd: number;
  try { fd = openSync(join(dir, "job.json"), "wx"); } catch { return refused(); }
  try { writeSync(fd, `${JSON.stringify(next, null, 2)}\n`); } finally { closeSync(fd); }
  writeJson(join(dir, "picked.json"), picked);
  return begin(next);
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

/** Links the places the provider keeps its sign-in and its own settings into the build's HOME, so a build signs in as `loki start` does. Links to whole folders where
 *  a sign-in is written back: a renewed one then lands where the person's own sessions read it. Nothing is read or copied here. */
export function linkSignIn(provider: string, env: NodeJS.ProcessEnv, build: NodeJS.ProcessEnv, os: NodeJS.Platform = process.platform): void {
  const from = env["HOME"] || homedir(), home = build["HOME"]!;
  const link = (rel: string, target = join(from, rel)): void => {
    if (!existsSync(target)) return;
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    symlinkSync(target, join(home, rel));
  };
  if (provider === "opencode") {
    link("config/opencode", join(env["XDG_CONFIG_HOME"] || join(from, ".config"), "opencode"));
    if (!env["XDG_DATA_HOME"]) link(".local/share/opencode/auth.json");
  }
  if (provider !== "claude") return; // every other provider signs in with a key from the environment
  if (!env["CLAUDE_CONFIG_DIR"]) link(".claude");
  if (os === "darwin") link("Library/Keychains");
  const all = { ...userAuthSettings(env).env, ...env };
  if (truthy(all["CLAUDE_CODE_USE_BEDROCK"])) link(".aws");
  if (truthy(all["CLAUDE_CODE_USE_VERTEX"])) link(".config/gcloud");
  if (truthy(all["CLAUDE_CODE_USE_FOUNDRY"])) link(".azure");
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
 *  the checkout's path, beside the sign-in linkSignIn links). */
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

async function practiceOne(dir: string, repo: string, change: PracticeChange, deps: PracticeDeps, signal: AbortSignal): Promise<PracticeRow | null> {
  const row: PracticeRow = { number: change.number, title: change.title, result: "no_judge", reason: "", usd: null, seconds: 0, tests_added: change.files.filter((f) => isTestFile(f)).length, failed_on_base: 0, passed_on_change: 0 };
  const m = /^([^#]+)#(\d+)$/.exec(change.issues[0] ?? "");
  let task: string | null = null;
  try { task = m ? deps.issueText(m[1]!, Number(m[2])) : null; } catch { task = null; }
  if (!task?.trim()) return { ...row, issue_unread: true, reason: "The linked issue could not be read." };
  const ref: PrRef = { repo, number: change.number };
  // the merged change is judged first, with no model call: what cannot be shown here is not paid for
  const unbuilt = (why: string): PracticeRow => ({ ...row, usd: 0, reason: `The merged change's own tests did not pass the check here, so it was not built: ${why.replace(/\.+$/, "").slice(0, 200)}.` });
  try {
    const merged = deps.judge(ref, null);
    if (!passedChecks(merged)) return unbuilt(merged.reasons.at(-1) ?? "no reason given");
  } catch (e) { return unbuilt((e as Error).message.split("\n")[0]!); }
  if (signal.aborted || jobOf(dir)?.stopped_at) return null;
  const work = mkdtempSync(join(resolve(tmpdir()), TMP_PREFIX));
  writeFileSync(join(work, OWNED), "");
  writeWhole(join(dir, "tmp"), `${work}\n`);
  let ran = 0;
  let usd: number | null = null;
  try {
    const home = join(work, "home"), tree = join(work, "tree"), checkout = join(work, "co");
    mkdirSync(home);
    mkdirSync(checkout);
    const env = buildEnv(deps.env, home);
    sealedTree(deps.baseTree(ref, checkout), tree, env);
    rmSync(checkout, { recursive: true, force: true }); // it holds the merged change
    const checkoutOf = resolve(dir, "../../..");
    const spentSoFar = practiceSummary(dir)?.rows.reduce((s, r) => s + (r.usd ?? 0), 0) ?? 0;
    const no = (await deps.allowed?.(checkoutOf, change.number, spentSoFar, env)) ?? null;
    if (no !== null) return { ...row, result: "blocked", reason: no };
    if (signal.aborted) return null;
    const t0 = Date.now();
    const built = await deps.build(tree, task, env, signal);
    if (signal.aborted) return null;
    ran = Math.max(1, Math.round(built.seconds || (Date.now() - t0) / 1000));
    usd = built.usd;
    const spent = { ...row, usd, seconds: ran };
    if (built.runDir === null || (usd === null && changedNothing(tree))) return { ...spent, result: "blocked", reason: "The build could not start here." };
    if (sawTheAnswer(tree, change, checkoutOf)) return { ...spent, result: "blocked", reason: "The build looked at the merged change or the original checkout, so its score does not count." };
    return { ...spent, ...scoreOf(deps.judge(ref, tree)) };
  } catch (e) {
    return { ...row, usd, seconds: ran, result: "blocked", reason: `Its tests could not run here: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}.` };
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
    for (const n of job.changes) {
      if (stop.signal.aborted || jobOf(dir)?.stopped_at) break;
      const change = picked.find((c) => c.number === n);
      if (!change || existsSync(join(dir, `${n}.json`))) continue;
      const row = await practiceOne(dir, job.repo, change, deps, stop.signal);
      if (!row) break;
      writeJson(join(dir, `${n}.json`), row);
      out(`#${n}: ${row.result}\n`);
    }
  } finally {
    clearInterval(watch);
    process.off("SIGTERM", onSignal);
    owns[STOPS] = false;
  }
  writeJson(join(dir, "job.json"), { ...(jobOf(dir) ?? job), ended_at: new Date().toISOString() });
  out(`${practiceLines(practiceSummary(dir)!).map(clean).join("\n")}\n`);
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
    ready: () => {
      // the changes are judged in containers; asked now, so that nothing is paid for a build that cannot be judged
      const c = containerAvailable("", (argv) => {
        if (argv[0] !== "info") return { status: 0, out: "" }; // the images are the judge's own to fetch
        const r = spawnSync(env["LOKI_VPR_DOCKER"] || "docker", argv, { env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
        return { status: r.error ? null : r.status, out: (r.stdout ?? "").trim() };
      });
      return c.ok ? null : `practice judges each change in a container, and ${c.why}. Start Docker, then start the practice again`;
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
      const left = room.usd > 0 ? room.usd - spent : null; // the Hub does not count a practice, so its own cost so far is taken off here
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
