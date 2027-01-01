// The goal driver: one goal delivered as round after round of ordinary runs (`loki start --program`). New file: it was the program part of
// commands/issues_run.ts; plan/ owns a goal from its frozen lines to its ledger (record.ts the file on disk, planner.ts the plans, orders.ts the graph of work
// orders and its checks, pack.ts what each order starts with, ledger.ts what is shown and the label).
import { usdText } from "../measures/compute.ts";
import { noLocalPaths, quoteSafe } from "../engine10/hold_labels.ts";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { hubToken } from "../util/credential_env.ts";
import { withheldFile, withheldKey } from "../util/withheld.ts";
import { checkoutBase, copyRun, EXIT_WAIT, finishManaged, freshRunId, ISOLATED, integrationRefusal, makeWorktrees, managedIdentity, oneLineText, PRESET_RUN_ENV, RECORD_END_ENV, secs } from "../commands/issues_run.ts";
import { makeDefaultRunner, type QueueDeps, type RunResult } from "../commands/queue.ts";
import { receiptDollars } from "../util/child_ledger.ts";
import { chooseSessionModel } from "../util/claude_model.ts";
import { groupEnv, ledgerSum, planHold } from "../e10ext/budget_cap.ts";
import { judgeOff } from "../features/opus_consult.ts";
import { LOOP_PROVIDER, loopTarget } from "../runner/types.ts";
import { USAGE_POLL_MS, USAGE_RESET_SLACK_MS } from "../runner/retry_class.ts";
import { SPLIT_PART_ENV } from "../engine10/sizing.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel, defaultBudgetsOn, noProgressRounds, proveByRunningOn } from "../engine10/types.ts";
import * as co from "../knowledge/change_order.ts";
import { deliveryNotes } from "./delivery_notes.ts";
import { GUIDE_FILES } from "../project_model/guides.ts";
import { ownersOf, type Edge } from "../knowledge/edges.ts";
import { callHolds, programCompositeLines, programHolds, programVerdict, sealProgramComposite, type ProgramComposite, type ProgramStep } from "../util/composite_seal.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { approvedSlugOnHost } from "../util/code_host.ts";
import { confirmRequested, issueAcceptance } from "../util/intent_card.ts";
import { trustedKeys } from "../util/receipt_record.ts";
import { lineHolds } from "../util/gauge.ts";
import { notCounted, readProof } from "../util/label_gate.ts";
import { escapeRegex } from "../util/regex_escape.ts";
import { RUN_OWNER_ENV } from "../util/run_pid.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { run } from "../util/shell.ts";
import { saveWorkRecord, workRefOf } from "../util/work_record.ts";
import { originSlug, testCommand } from "../features/speed/run_group.ts";
import { EventLog } from "../engine10/events.ts";
import { actIds } from "../ship/ledger.ts";
import { exampleHash, applyAnswers, applyChanges, ask, freezeLines, frozenProblem, goalFinished, goalLedger, recordedPartSpend, goalLines, judgedCosts, ledgerText, lineChanges, lineProven, programOutcome, waitingDrops, type OracleState, type ProgramState } from "./ledger.ts";
import { inScope, scopesOverlap, untracedOrders, workspaceOf, workspaceOrders, type Workspace, type WorkOrder } from "./orders.ts";
import { validOrderContext } from "../util/context_pack.ts";
import { applyEdgeAnswers, edgeText } from "./edge_rules.ts";
import { pastRecord } from "./past_lessons.ts";
import { allowedSources, buildPack, contractOf, packText, type PackInput, type PackSource } from "./pack.ts";
import { keepSources, sourceReport, sourcesText } from "./source_files.ts";
import { pinnedScript, checkEnv, checkOrders, closeOnFinal, commandsOf, judgeFault, redLine, runCommand, verifyWorkspace, type CommandRun, type Fault, type OrderCommand } from "./integrate.ts";
import { alternativesText } from "./alternatives.ts";
import { draftExamples, planDepth, planRound, readGoal, type GoalRead, type PlanRoundOpts, type RoundPlan } from "./planner.ts";
import * as ag from "./agreement.ts";
import * as rg from "./record.ts";
import type * as R from "./record.ts";

const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");
/** A declared path can be new, but cannot traverse a link in the actual part tree. */
function primaryPath(path: string, root?: string): boolean {
  if (!path || /^[~/]|^[A-Za-z]:|[\\\x00-\x1f]/.test(path)) return false;
  const parts = path.replace(/^\.\//, "").replace(/\/$/, "").split("/");
  if (parts.some(s => !s || /^(?:\.{1,2}|\.git|\.loki)$/i.test(s))) return false;
  if (root) {
    let at = root;
    try {
      for (const part of parts) {
        at = join(at, part);
        if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
      }
    } catch { return false; }
  }
  return true;
}
/** The worker resolves its own endpoint and credentials. Only the model id and a digest of the intended route travel with the part. */
export function piPartPin(model: unknown, env: NodeJS.ProcessEnv): { model: string; pi_target_sha256: string } | { error: string } {
  if (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/:~-]{0,127}$/.test(model) || model.includes("//") || model.endsWith("/"))
    return { error: "a remote Pi part needs a valid model id" };
  const target = loopTarget(model, env);
  if ("why" in target) return { error: "the Pi model endpoint is unavailable. Check the model, server address and key on this machine" };
  return { model, pi_target_sha256: sha256(JSON.stringify([model, target.wire, target.url, target.model])) };
}
export const programModelHash = (env: NodeJS.ProcessEnv): string => sha256(JSON.stringify(Object.keys(env).sort()
  .filter(k => /^LOKI_(?:MODEL_(?:OVERRIDE|ROUTE|DEVELOPMENT|FAST|PLANNING)|SESSION_MODEL|PI_MODEL|OPENCODE_MODEL|CLAUDE_MODEL_(?:DEVELOPMENT|FAST|PLANNING)|ROLE_[A-Z]+|MODELS)$/.test(k))
  .map(k => [k, env[k]])));
// The record is record.ts's (.loki/milestones/<goal sha>.json); the planner is planner.ts planRound. Fleet lane 1: the person's
// checkout is never touched. The program branch loki/prog-<key> is created without being checked out anywhere and moves only by compare-and-swap
// (util/group_integrate.ts mergeOnePart). Every part runs as an ordinary run in its own managed worktree (makeWorktrees with a ManagedBase: the
// repo-record worktrees root and its cleanup checks), on its own branch cut from the program branch tip when it starts. Parts whose write scopes are
// disjoint and that do not depend on each other run side by side, up to the user's parallel number (epicParallel); an empty scope runs alone, so with no
// or overlapping scopes the program is serial, as before. The scope is a fence: an attempt that wrote outside it is not merged and runs again alone. One
// integrator in this process merges VERIFIED attempts one at a time (merge --no-ff in the integration worktree), then re-runs the part's passing test
// checks and its kept proof on the merged tree; only then does the program branch move and do its goal lines count as proven (bound to that tree). A
// conflict or a red check never lands: the part is held and a fix part rebuilds it next round. One process per folder (claimFolder with the program id).
// Every change is written before the driver goes on: a write it could not make stops it (ProgramWriteError), resumable. The record's wanted, stop_reason,
// no_progress_rounds and resumes_without_progress say whether a start may continue it (lanes F2 and the login helper read them).
/** Why a part's run stopped the driver instead of ending as a result: a wait the person must clear, a cancel, or the user's cap. */
interface ProgramStopNote { part: string; kind: "wait" | "cancel" | "cap"; line: string; held: boolean; /** A provider usage limit: when it resets, as the provider said it. The driver waits and goes on. */ usage?: { resets: string | null } }
/** LOKI_PLAN_WAIT when nobody is at a terminal: "now" (unset or 0), "go" (also LOKI_CONFIRM=1), or the time to wait in milliseconds ("30s", "10m", "2h"). */
const PLAN_POLL_MS = 5000;
export function planWait(env: NodeJS.ProcessEnv): "now" | "go" | number {
  if (confirmRequested(env)) return "go";
  const v = (env["LOKI_PLAN_WAIT"] ?? "").trim().toLowerCase();
  if (v === "go") return "go";
  const m = /^(\d+)\s*([smh])$/.exec(v), n = m ? Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"] : 0;
  return n > 0 ? n : "now";
}
export interface ProgramDeps {
  /** In-process only. The leased worker must confirm the original claim and grant again at every execution boundary. */
  assignmentCurrent?: (request: R.HubGoalRequest) => boolean;
  /** Retain verified output in the assigning Hub while the same live grant is still available. */
  retainAssignedOutput?: (request: R.HubGoalRequest) => Promise<boolean>;
  /** Set by the direct local Hub worker route for run provenance only. */
  localHubOriginItem?: string;
  plan: (o: PlanRoundOpts) => Promise<RoundPlan>;
  /** How the goal's lines are read before the first plan (plan/planner.ts readGoal), and how deep a model wants the plan. */
  read?: (o: { repoDir: string; runDir: string; runId: string; goal: string; env?: NodeJS.ProcessEnv }) => Promise<GoalRead>;
  /** Waits (tests pass one that returns at once). */
  sleep?: (ms: number) => Promise<void>;
  /** Asks the person at the terminal; null when nobody is there. */
  askPerson?: ((text: string) => Promise<string>) | null;
  runner: QueueDeps["runner"];
  out: (s: string) => void;
  verifyReceipt?: (path: string, deps?: { trustedKids?: ReadonlyMap<string, import("node:crypto").KeyObject> }) => Promise<{ verdict: string; reasons: string[] }>; // deps: a remote part's registered keys (fleet lane 5)
  /** The repository's test command run in a folder (the oracle's red-with-the-old-code-removed measurement); returns its exit code. */
  runTests?: (cwd: string, argv: string[]) => number;
  /** Loki's own re-run of a part's kept proof script on a tree (engine10/proof_rerun.ts rerunProof): after each merge, and the closing check. */
  reprove?: (repoDir: string, runDir: string) => Promise<import("../engine10/proof_rerun.ts").ProofRerun | null>;
  /** One recorded check command run on the merged tree (sh -c in the integration worktree): its exit code and whether it was stopped for silence. */
  runCheck?: import("./integrate.ts").RunCheck;
  /** Installs the dependencies of the integration worktree before a part's checks run there. */
  landDeps?: (iwt: string, modelDir: string, changed: readonly string[], runId: string) => Promise<{ cmd: string; result: string; reason?: string }[]>;
  /** Fleet lane 5: how the driver reaches the Hub (tests pass the in-process app's fetch); default the global fetch. */
  hubFetch?: typeof fetch;
}
/** The goal lines a planner names, as the ids the record gave them. An id of the record stands for itself; a label the goal gives a line itself ("A3" for "A3: ...") is read only when it is no id. */
export function goalLineIds(named: readonly string[], known: ReadonlySet<string>, written: readonly { id: string; text: string }[]): { ids: string[]; unknown: string[] } {
  const label = new Map(written.flatMap((w) => { const m = /^\s*(?:\[([A-Za-z]{1,4}-?\d+(?:\.\d+)?)\]|([A-Za-z]{1,4}-?\d+(?:\.\d+)?)\s*[:.)-])/.exec(w.text); return m ? [[(m[1] ?? m[2]!).toUpperCase(), w.id] as const] : []; })), ids: string[] = [], unknown: string[] = [];
  for (const n of named) { const id = known.has(n) ? n : label.get(n.trim().toUpperCase()) ?? written.find((w) => w.text === n.trim())?.id; if (id) ids.push(id); else unknown.push(n); }
  return { ids: [...new Set(ids)], unknown };
}
/** The tag a goal line carries in a part's acceptance list, so the part's receipt row names the line id it proved. */
const lineTag = (id: string, text: string): string => `[${id}] ${text}`;
/** Inventoried files a line names: its text holds the file's path, or its file name as a whole word when no other inventoried file shares that name. Measured, not judged. */
function coversOf(files: readonly string[], text: string): string[] {
  const t = text.toLowerCase(), names = new Map<string, number>();
  for (const f of files) names.set(basename(f).toLowerCase(), (names.get(basename(f).toLowerCase()) ?? 0) + 1);
  const namesPath = (f: string, prefix = ""): boolean =>
    new RegExp(`(?<![\\w./-])${prefix}${escapeRegex(f)}(?![\\w/-]|\\.[\\w.-])`).test(t);
  return files.filter(f => {
    const path = f.toLowerCase(), name = basename(path);
    return (path.includes("/") ? namesPath(path, "(?:\\./)?") : namesPath(path, "\\./")) ||
      (names.get(name) === 1 && namesPath(name));
  });
}
const CAP_REACHED = "the user's cap was reached; run loki start --max-cost <higher usd> to continue (a workspace goal keeps its first limit: start it fresh with --fresh)";
const resetOf = (v: unknown): string | null => { const r = (v as { resets?: unknown } | null | undefined)?.resets; return typeof r === "string" ? r : null; };
/** What stopped a part's run, read from its own event log (<cwd>/.loki/runs/<id>/events.jsonl), never from words in its output: an expired login, spent
 *  credit, a usage-limit pause, a cancel, or the user's cap. null: the run ended with a result. */
export async function partStop(cwd: string, r: RunResult, since: number): Promise<Omit<ProgramStopNote, "part"> | null> {
  const runs = join(cwd, ".loki", "runs"), mt = (id: string): number => { try { return statSync(join(runs, id, "events.jsonl")).mtimeMs; } catch { return -1; } };
  const id = r.runId && /^[A-Za-z0-9_.-]+$/.test(r.runId) ? r.runId : (() => { try { return readdirSync(runs).filter((x) => /^e10-[A-Za-z0-9-]+$/.test(x) && mt(x) >= since).sort((a, b) => mt(b) - mt(a))[0] ?? null; } catch { return null; } })(); // a stopped run may seal no receipt, so its id comes from its own log, written after the spawn
  const ev = id ? (await import("../engine10/events.ts")).readEvents(join(runs, id, "events.jsonl")) : [];
  const stop = ev.findLast((e) => e.type === "escalated")?.data?.["stop"], done = ev.findLast((e) => e.type === "run.completed")?.data ?? {};
  if (stop === "fatal:auth") return { kind: "wait", held: true, line: "waiting for login: the provider login failed or expired. Log in again, then run loki start to continue" };
  if (stop === "fatal:quota_exhausted") return { kind: "wait", held: true, line: "waiting for provider credit: the account's credit is spent. Add credit, then run loki start to continue" };
  if (stop === "usage_limit" || done["paused"] === "usage_limit") return { kind: "wait", held: false, line: "waiting for the provider usage limit to reset; run loki start to continue after it resets", usage: { resets: resetOf(ev.findLast((e) => e.type === "escalated")?.data?.["usage_limit"] ?? done["usage_limit"]) } };
  if (done["cancelled"] || r.rc === 130) return { kind: "cancel", held: false, line: "cancelled; run loki start to continue" };
  if (r.rc === 3 || r.verdict === "BUDGET_STOP") {
    const reason = ev.findLast((e) => e.type === "cap.hit")?.data?.["reason"];
    const hold = (await import("../engine10/output.ts")).budgetHold(reason ?? (r.partial ? "unpriced" : null));
    if (hold) return { kind: "cap", held: true, line: `${hold.what}. ${hold.next}` };
    if (reason === "time") return { kind: "cap", held: true, line: "this part reached its time limit. Review the time allowed before continuing the goal" };
    return { kind: "cap", held: true, line: CAP_REACHED };
  }
  return null;
}
/** The program's branch, loki/prog-<key>: created at the person's HEAD commit WITHOUT being checked out (git refuses one branch in two worktrees, and the
 *  person's checkout is never touched), by compare-and-swap from nothing. A checkout that an earlier Loki left on a program branch is refused, never moved. */
function programBranch(repoDir: string, rec: { branch?: string | null; base_branch?: string | null }, progId: string,
    predecessor?: { ref: string; commit: string }): { branch: string; line: string; createdAt?: string } | { error: string } {
  const g = (a: string[]): string => { try { return safeGit(repoDir, a).trim(); } catch { return ""; } };
  const cur = g(["symbolic-ref", "-q", "--short", "HEAD"]), name = `loki/${progId}`;
  if (cur.startsWith("loki/prog-")) return { error: `your checkout is on the program branch ${cur} (an earlier Loki checked it out); switch to another branch (for example git switch ${rec.base_branch ?? "main"}), then run loki start again` };
  const have = g(["rev-parse", "--verify", "-q", `refs/heads/${name}`]);
  if (!have) {
    const from = rec.branch && rec.branch !== name ? g(["rev-parse", "--verify", "-q", `refs/heads/${rec.branch}^{commit}`]) : ""; // a v11.234 program that landed on the person's own branch goes on from its tip
    const start = predecessor?.commit ?? (from || g(["rev-parse", "--verify", "-q", "HEAD^{commit}"]));
    if (!start) return { error: "this checkout has no commit to start the program from" };
    try {
      if (predecessor) {
        const input = [`verify ${predecessor.ref}`, start, `create refs/heads/${name}`, start, ""].join("\0");
        if (safeGitSpawn(repoDir, ["update-ref", "--stdin", "-z"], { input }).status !== 0)
          return { error: "the predecessor changed or this contract branch was already created. Confirm the reviewed workspace before resuming" };
      } else safeGit(repoDir, ["update-ref", `refs/heads/${name}`, start, "0".repeat(start.length)]);
    } catch (e) { return { error: `cannot create the program branch ${name} (${(e as Error).message.split("\n")[0]})` }; }
    rec.base_branch ??= (from ? rec.branch : cur) || null;
    return { branch: name, createdAt: start, line: `loki: program ${progId} works on branch ${name}, made from ${(from ? rec.branch : cur) || "the detached HEAD"} at ${start.slice(0, 12)}; your checkout is not changed` };
  }
  return { branch: name, line: `loki: program ${progId} works on branch ${name}; your checkout stays on ${cur || "its detached HEAD"}` };
}
/** A workspace creates its home branch before its first order, sometimes hours early. On a
 * local restart, an untouched home worker may test a direct successor with only new notes.
 * Never advance a ref or transfer an earlier verdict. Anything else follows normal closure. */
function unstartedHomeBase(repo: string, rec: R.ProgramRecord, initial: string, integration: string): string {
  const base = rec.base_branch;
  if (!base || rec.publish || rec.label_on || rec.oracle || rec.workspace?.initial_home !== initial || !rec.integration ||
      rec.integration.worktree !== integration || rec.workspace_result) return initial;
  const parts = rec.waves.flatMap(w => Object.values(w.parts)).filter(x => !x.repo || x.repo === "." || co.contractOf(x.repo) === ".");
  if (parts.length !== 1 || parts.some(x => x.state !== "planned" || x.attempt || x.run_id || x.result || x.merge || x.remote || !x.write_scope?.length)) return initial;
  try {
    const git = (...args: string[]) => safeGit(repo, ["--no-replace-objects", ...args]);
    const from = `refs/heads/${base}`;
    if (git("symbolic-ref", "-q", "HEAD").trim() !== from) return initial;
    const head = git("rev-parse", "--verify", `${from}^{commit}`).trim();
    if (head === initial || git("rev-list", "--parents", "-1", head).trim() !== `${head} ${initial}` ||
        safeGit(integration, ["rev-parse", "HEAD"]).trim() !== initial) return initial;
    const fields = git("diff-tree", "--raw", "-r", "-z", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", initial, head, "--").split("\0");
    if (fields.pop() !== "" || !fields.length || fields.length % 2) return initial;
    for (let i = 0; i < fields.length; i += 2) {
      const path = fields[i + 1]!;
      if (!/^:000000 100644 0+ [0-9a-f]+ A$/.test(fields[i]!) ||
          !/^(?:docs\/)?[a-z0-9][a-z0-9_-]*\.(md|rst)$/i.test(path) ||
          GUIDE_FILES.some(name => basename(path).toLowerCase().replace(/\.rst$/, ".md") === name.toLowerCase()) ||
          /(?:^|\/)(?:agent|gemini|codex|skill|instructions|policy|review|product|design|security|threat-model)\./i.test(path) ||
          parts.some(x => scopesOverlap([path.toLowerCase()], x.write_scope!.map(v => v.toLowerCase())))) return initial;
    }
    return head;
  } catch { return initial; }
}
/** Fleet lane 10: a folder that is a checkout of its own: the top of a git working tree whose .git is a directory (a linked worktree, which Loki's managed
 *  worktrees are, is refused), named by its real path. */
function ownCheckout(dir: string): { dir: string } | { error: string } {
  let real = ""; try { real = realpathSync(dir); } catch { return { error: `${dir} does not exist` }; }
  try { if (!statSync(join(real, ".git")).isDirectory()) return { error: `${real} is a linked worktree, not a checkout of its own` }; } catch { return { error: `${real} is not a git checkout` }; }
  let top = ""; try { top = realpathSync(safeGit(real, ["rev-parse", "--show-toplevel"]).trim()); } catch { /* not a working tree */ }
  return top === real ? { dir: real } : { error: `${real} is not the top folder of a git checkout` };
}
/** Fleet lane 10: the names a repository answers to: its folder name, and its origin's repository name and owner/name when the origin is on GitHub. */
function repoNames(dir: string): string[] {
  const out = [basename(dir).toLowerCase()], o = readOriginUrl(dir), m = o ? /[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(o) : null;
  if (m) out.push(m[2]!.toLowerCase(), `${m[1]}/${m[2]}`.toLowerCase());
  return [...new Set(out)];
}
/** The env every part attempt runs under, on the driver's machine or on a Hub worker (fleet lane 5, commands/queue.ts): a part never splits, re-decomposes
 *  into a group (LOKI_MILESTONE, as the milestone runner set it) or starts a program and never replays an earlier verdict; it runs on the program's
 *  provider; the Hub groups the parts as one change; the run is its worktree's own. The caller adds the preset run id and the issue file. */
export function partRunEnv(base: NodeJS.ProcessEnv, o: { progId: string; key: string; provider: string }): NodeJS.ProcessEnv {
  const { LOKI_APPROVED_EXAMPLES_SHA256: _supervisorOnly, ...childEnv } = base;
  return { ...childEnv, [RUN_OWNER_ENV]: o.progId, [SPLIT_PART_ENV]: "1", LOKI_REPLAY: "0", LOKI_CHANGE_ID: `program-${o.key}`, [RECORD_END_ENV]: "parent", [ISOLATED]: "1", LOKI_KEEP_RUN_BRANCH: "1", LOKI_MILESTONE: `program-${o.key}`, LOKI_PROVIDER: o.provider, LOKI_GOAL_ID: o.key };
}
/** The kid a receipt was signed with: its attestation's header kid (the signed truth; verification.kid is display only), or a DSSE envelope's first signature keyid. */
export function receiptKid(rj: Record<string, unknown>): string | null {
  try {
    const jwt = (rj["verification"] as { jwt?: unknown } | undefined)?.jwt;
    if (typeof jwt === "string") { const k = (JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString()) as { kid?: unknown }).kid; return typeof k === "string" ? k : null; }
    const sig = (rj["signatures"] as { keyid?: unknown }[] | undefined)?.[0]?.keyid; return typeof sig === "string" ? sig : null;
  } catch { return null; }
}
/** Where a worker fetches the checkout at `dir` from, and the queue's name for that repository: the GitHub owner/repo of origin, else origin.local/<16 hex of the origin URL> (a worker leases those with --any-repo). */
export async function remotePlace(dir: string): Promise<{ origin: string; repo: string } | { error: string }> {
  const origin = (() => { try { return safeGit(dir, ["remote", "get-url", "origin"]).trim(); } catch { return ""; } })();
  if (!origin) return { error: "this checkout has no origin remote, so a worker on another machine has nothing to fetch a part from" };
  const { partOriginOk } = await import("../../../packages/control-plane/src/server/routes/queue.ts"), { redactSecrets } = await import("../util/redact.ts");
  if (!partOriginOk(origin)) return { error: `origin ${redactSecrets(origin).replace(/\/\/[^/@]*@/, "//")} is not a URL a worker can fetch (https, ssh or an absolute path, with no credential in it)` };
  const gh = (await import("../util/engine_origin.ts")).githubRepoFromUrl(origin)?.toLowerCase().replace(/\.git$/, "");
  return { origin, repo: gh ?? `origin.local/${createHash("sha256").update(origin).digest("hex").slice(0, 16)}` };
}
/** Fleet lane 5: what a remote program needs before anything runs: a Hub whose work queue answers (the one `loki queue` uses: LOKI_CONTROL_URL or the
 *  recorded instance, with LOKI_CONTROL_TOKEN), and an origin a worker on another machine can fetch from and push to. */
async function remoteSetup(repoDir: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, sent: { hub: string; part: string } | null = null): Promise<{ hub: import("../commands/queue.ts").Cp; origin: string; repo: string } | { error: string }> {
  const place = await remotePlace(repoDir);
  if ("error" in place) return place;
  const { HUB_URL_ENV, isLoopbackHttp } = await import("../../../packages/control-plane/src/shipper/discover.ts"), own = env[HUB_URL_ENV] ?? "";
  const hub = await (await import("../commands/queue.ts")).controlPlane(isLoopbackHttp(own) ? { ...env, LOKI_CONTROL_URL: own } : env, fetchImpl); // started from a Hub's page: that Hub's queue, never the shared Hub this computer may also be connected to
  if (typeof hub === "string") return { error: `no Hub work queue answers (${hub})` };
  // the queue's dedupe key holds on one Hub only, so a part already sent is never sent to a second one. The recorded address is named, never called: the record is a file in the checkout, and a call would carry the token
  if (sent && sent.hub !== hub.url && !(isLoopbackHttp(sent.hub) && isLoopbackHttp(hub.url))) return { error: `part ${sent.part} went to the Hub at ${oneLineText(sent.hub)} or was about to, and this start reached ${hub.url}, where it could run a second time. Start again with LOKI_CONTROL_URL set to the first Hub, or start the goal again with --fresh` };
  return { hub, ...place };
}
const lineText = (l: R.AcceptanceLine, ref: (r: string) => string): string => lineProven(l) ? `proven by ${l.proven_by!.part} (${ref(l.proven_by!.receipt)})${l.proven_on ? ` on tree ${l.proven_on.tree.slice(0, 12)}` : ""}${l.proven_across ? ` with ${Object.entries(l.proven_across).map(([k, t]) => `${k} at tree ${t.slice(0, 12)}`).join(", ")} side by side` : ""}`
  : l.state === "proven" ? `open (shown green by ${l.proven_by!.part} on its own repository's tree only; it counts once it passes with ${(l.needs ?? []).join(", ")} side by side)` : l.state === "dropped" ? `dropped: ${l.reason}` : "open";
/** The account's inputs from the record (ledger.ts programOutcome reads ProgramState). `progRef` is the program branch every landing is measured against. */
async function programStateOf(repoDir: string, progRef: string, rec: R.ProgramRecord, o: { stopped: string | null; verifyReceipt: NonNullable<ProgramDeps["verifyReceipt"]>; where?: (x: R.ProgramPart) => { repoDir: string; target: string }; complete?: boolean }): Promise<{ state: ProgramState; oracleNote: string; closingId: string | null }> {
  const parts = rec.waves.flatMap((w) => Object.values(w.parts).map((x) => ({ w: w.n, x })));
  const closing = parts.filter((p) => p.x.closing).at(-1)?.x ?? null;
  const integrated = parts.every((p) => { const w = o.where ? o.where(p.x) : { repoDir, target: progRef }; return p.x.state !== "done" || rg.partLanded(w.repoDir, p.x.result?.head_sha ?? null, w.target); });
  const nothing = !rec.inventory || rec.inventory.files.length === 0;
  let oracle: OracleState | null = null, oracleNote = nothing ? (rec.inventory ? `the inventory patterns (${rec.inventory.patterns.join(", ")}) matched no tracked file` : "no old behaviour to compare (no existing code to keep)") : "old behaviour was not sealed";
  if (rec.oracle) {
    const os = await rg.oracleState(repoDir, rec, o.verifyReceipt as never), fc = rec.final_check ?? null;
    const green = !!fc && fc.exit_code === 0 && fc.head === (() => { try { return safeGit(repoDir, ["rev-parse", progRef]).trim(); } catch { return ""; } })();
    oracle = { files: rec.oracle.files, sealed_commit: rec.oracle.commit, ran: os.available && os.ran, green_on_final: green };
    oracleNote = `${rec.oracle.files.map((f) => f.path).join(", ")} sealed at ${rec.oracle.commit.slice(0, 12)}; ${os.reason ?? "shown to test the old code"}; ${green ? `green on the final tree with the old files removed (${fc!.command})` : fc ? `exit ${fc.exit_code} on the final tree with the old files removed (${fc.command})` : "not run on the final tree"}`;
  }
  const state: ProgramState = {
    parts: parts.map(({ w, x }) => ({ id: x.id, title: x.title, parent: null, wave: w, outcome: (x.result?.verdict ? currentLabel(x.result.verdict) : null) ?? (x.state === "done" ? "VERIFIED" : x.state === "held" || x.state === "lost" ? `${x.state.toUpperCase()}${x.note ? ` (${x.note})` : ""}` : `NOT RUN (${x.state})`),
      pr: null, ...orderSpend(x), landed: x.state === "done", superseded_by: x.superseded_by ?? null, ...(x.withdrawn ? { withdrawn: true } : {}), lines: x.lines ?? [], receipt: x.result?.receipt ?? null, proof: x.result?.receipt ? readProof(rg.readJson(resolve(repoDir, x.result.receipt))) : null, ...(x.closing ? { closing: true } : {}) })),
    acceptance: rec.acceptance.map((l) => ({ id: l.id, text: l.text, state: lineProven(l) ? "proven" : l.state === "proven" ? "open" : l.state, proven_by: lineProven(l) ? l.proven_by?.receipt ?? null : null, reason: l.reason })),
    oracle, closing: closing ? { id: closing.id, outcome: currentLabel(closing.result?.verdict ?? "NOT RUN"), integrated, receipt: closing.result?.receipt ?? null } : null,
    complete: o.complete ?? rec.complete, uncovered: rg.inventoryAccount(rec).uncovered, stopped: o.stopped, nothingToCompare: nothing };
  return { state, oracleNote, closingId: closing?.id ?? null };
}

/** #827 the program driver. Exit: the program label's code (programOutcome) when it ends; 130 when it waits or was cancelled (the record stays open and
 *  a bare `loki start` continues it); 1 when the record could not be written (the previous record stays whole); 2 when another live process holds this
 *  folder. `explicit`: started with `loki start --program` (a stopped program is restarted only then, and says so). `remote` (fleet lane 5): every part
 *  attempt runs on a Hub worker; kept in the record, so a start that continues the program stays remote. Refused (exit 2, nothing enqueued) when no
 *  Hub work queue answers or the checkout has no origin a worker can fetch: never a silent fallback to running the parts here. */
export async function startProgram(o: { repoDir: string; noPr: boolean; provider: string; capUsd?: number; /** this start named the limit itself (--max-cost) */ capNamed?: boolean; goal: string; fresh?: boolean; explicit?: boolean; parallel?: number; remote?: boolean; repos?: string[]; sources?: string[]; workspace?: Workspace; env?: NodeJS.ProcessEnv; signal?: AbortSignal; inject?: Partial<ProgramDeps> }): Promise<number> {
  const rawRequest = (o.env ?? process.env).LOKI_HUB_GOAL_REQUEST;
  const rawResume = (o.env ?? process.env).LOKI_HUB_GOAL_RESUME;
  if (rawRequest !== undefined || rawResume !== undefined) {
    const env = { ...(o.env ?? process.env) };
    delete env.LOKI_HUB_GOAL_REQUEST;
    delete env.LOKI_HUB_GOAL_RESUME;
    if (!o.env || o.env === process.env) {
      delete process.env.LOKI_HUB_GOAL_REQUEST;
      delete process.env.LOKI_HUB_GOAL_RESUME;
    }
    o = { ...o, env };
  }
  const env = o.env ?? process.env, goal = o.goal.trim(), pid = await import("../util/run_pid.ts");
  const gi = await import("../util/group_integrate.ts"), fu = await import("../features/speed/fix_units.ts");
  const lokiDir = join(o.repoDir, ".loki"), key = rg.programKey(goal).slice(0, 16), progId = `prog-${key}`;
  const d: ProgramDeps = { plan: planRound, runner: makeDefaultRunner(lokiDir), out: (s) => void process.stdout.write(s), ...o.inject };
  const sleep = d.sleep ?? ((ms: number): Promise<void> => new Promise((res) => { setTimeout(res, ms); }));
  // Fleet lane 10: each --repo folder must be a checkout of its own (not a linked worktree, not this one); refused before anything is written.
  const named: string[] = [];
  for (const r of o.repos ?? []) { const c = ownCheckout(resolve(o.repoDir, r)); if ("error" in c) { d.out(`loki: --repo ${r}: ${c.error}; nothing was run\n`); return 2; } const hc = ownCheckout(o.repoDir); if ("dir" in hc && c.dir === hc.dir) { d.out(`loki: --repo ${r} is this checkout itself; nothing was run\n`); return 2; } named.push(c.dir); }
  const verifyReceipt = d.verifyReceipt ?? (await import("../engine10/verify_cmd.ts")).verifyReceipt;
  const reprove = d.reprove ?? (async (repo: string, runDir: string) => (await import("../engine10/proof_rerun.ts")).rerunProof(repo, runDir, undefined, env));
  const runCheck = d.runCheck ?? (async (cwd: string, cmd: string, argv?: string[]) => run(argv ?? ["sh", "-c", cmd], { check: true, cwd, group: true, env: checkEnv(env), timeoutMs: defaultBudgetsOn(env) ? 600_000 : Infinity })); // NO-DEFAULT-BUDGET: no wall clock of Loki's own; a command silent for cmdSilenceS() is stopped
  const landDeps = d.landDeps ?? (async (iwt: string, modelDir: string, changed: readonly string[], rid: string) => (await import("../project_model/install.ts")).landingDeps(iwt, modelDir, changed, `land-${rid}`, new AbortController().signal));
  // B1: one driver per folder, taken before the record is opened (openProgram stamps the opener); a part run passes as the owner's child.
  if (o.signal?.aborted) return 130;
  const fc = pid.claimFolder(o.repoDir, progId, { env });
  if (!fc.ok) { d.out(`loki: ${pid.folderBusyLine(o.repoDir, fc.owner, (await import("../util/base_guard.ts")).worktreeCommand(o.repoDir))}\n`); return 2; }
  let draining: Promise<void> | undefined;
  let p: R.Program | null = null, releaseStop: (() => void) | undefined;
  const g = (dir: string, a: string[]): string => { try { return safeGit(dir, a).trim(); } catch { return ""; } };
  const wantedNow = (w: "running" | "stopped" | "held", reason: string | null): void => { if (!p) return; p.rec.wanted = w; p.rec.stop_reason = reason; rg.writeProgram(p.path, p.rec); };
  try {
    const refuse = (s: string) => { d.out(`loki: program ${progId}: ${s}. No work was started\n`); return 2; };
    let resume: R.GoalResumePin | undefined;
    let pinned: R.Program | null = null;
    if (rawResume !== undefined) {
      try { resume = rawResume.length <= 512 ? rg.goalResumePin(JSON.parse(rawResume)) ?? undefined : undefined; } catch { /* guarded below */ }
      const current = resume && !o.fresh && rg.readGoalResume(o.repoDir, goal);
      if (!current || !isDeepStrictEqual(current.pin, resume))
        return refuse("the program record or checkout changed before continuation. Refresh the goal");
      pinned = current.program;
    }
    const oldRun = pinned ?? rg.readProgram(o.repoDir, goal), prior = o.fresh ? undefined : oldRun?.rec;
    const binding = prior?.workspace, selected = o.workspace?.name ?? oldRun?.rec.workspace?.name;
    const request = rawRequest === undefined ? undefined : rg.hubGoalInvocation(rawRequest, o.repoDir, goal);
    if (o.fresh && oldRun?.rec.hub_request?.assignment && !oldRun.rec.complete)
      return refuse("the original worker must resolve the active delegated goal before it can be set aside");
    if (request === null || (request && (o.fresh || (oldRun && !isDeepStrictEqual(oldRun.rec.hub_request, request)))) ||
        (prior?.hub_request !== undefined && !rg.hubGoalRequest(prior.hub_request, o.repoDir, goal)))
      return refuse("the local Hub request does not match this checkout and goal");
    const linked = request ?? prior?.hub_request;
    const receiver = linked?.assignment?.receiver_sha256;
    const writers = linked?.assignment?.workspace_sha256;
    const ws = (() => {
      try { return workspaceOf(o.repoDir, env, selected); }
      catch (e) { if (!receiver) throw e; return null; }
    })();
    const writerHold = "the authorized writer roster, checkout or original revision could not be confirmed. Review the original assignment before acting";
    const openingWriters = writers && !prior?.workspace_approval ? rg.prospectiveWorkspaceWriters(o.repoDir, env, ws?.name) : null;
    if (writers && (!ws || !o.noPr || named.length ||
        (prior?.workspace_approval ? !rg.delegatedWritersMatch(prior) : !openingWriters || rg.workspaceWriterDigest(openingWriters) !== writers)))
      return refuse(writerHold);
    if (writers && prior && !prior.complete &&
        (prior.workspace_advances?.length || prior.waves.some(w => Object.values(w.parts).some(part =>
          part.run_id || part.started_at || part.result || part.merge || ["started", "done", "lost"].includes(part.state)))))
      return refuse("the original writers may already have local effects. Reconcile their retained refs and evidence without restarting the work");
    const receiverHold = "the assigned receiver must be the one approved, clean checkout at its original commit. Only the original repository may receive work";
    if (receiver && (!ws || !o.noPr || named.length || (prior && rg.linkedGoalUsesPeers(prior))))
      return refuse(receiverHold);
    if (receiver && ws) {
      const home = realpathSync(o.repoDir) + sep, peer = ws.repos[0]?.dir;
      if (!peer || (peer + sep).startsWith(home) || home.startsWith(peer + sep)) return refuse(receiverHold);
    }
    if (receiver && oldRun && prior && !prior.complete && existsSync(oldRun.path.replace(/\.json$/, ".composite")))
      return refuse("the assigned workspace has retained sealing evidence. Review it before continuing the original assignment");
    const assignedSingle = !!linked?.assignment && !receiver && !writers;
    const singleOrigin = assignedSingle ? approvedSlugOnHost(readOriginUrl(o.repoDir), env) : null;
    // A persisted Go records consent, never a live lease. Once a check fails, this invocation cannot self-resume.
    let assignmentLost = false;
    const assignmentCurrent = (): boolean => {
      if (!linked?.assignment) return true;
      if (assignmentLost) return false;
      try {
        assignmentLost = d.assignmentCurrent?.(structuredClone(linked)) !== true ||
          (assignedSingle && approvedSlugOnHost(readOriginUrl(o.repoDir), env) !== singleOrigin) ||
          (!!(receiver || writers) && (!ws || workspaceOf(o.repoDir, env, ws.name)?.revision !== ws.revision)) ||
          (!!receiver && !rg.receiverCurrent(o.repoDir, ws, receiver, env));
      }
      catch { assignmentLost = true; }
      return !assignmentLost;
    };
    if (!assignmentCurrent()) return refuse(assignmentHold);
    if (linked && (o.remote || prior?.remote)) return refuse("this local Hub request cannot dispatch work to remote runners");
    // A queue grant has one writer. An explicitly authorized receiver may join the proof only.
    const delegated = !!linked?.assignment;
    const assignmentScope = "this operator assignment covers only its original checkout";
    const ownerScope = "this linked goal covers only its original checkout. Declare the other repositories in a named workspace in loki.yaml and start a new Hub goal for owner review";
    const singleLinked = !!linked && !ws;
    const scopeAdvice = writers ? writerHold : receiver ? receiverHold : delegated ? assignmentScope : ownerScope;
    const outsideLink = (rec: R.ProgramRecord | undefined): boolean =>
      !!rec && (singleLinked ? !!rec.workspace || rg.linkedGoalUsesPeers(rec) : !!receiver && rg.linkedGoalUsesPeers(rec));
    if (delegated && !receiver && !writers && (ws || o.workspace)) return refuse(assignmentScope);
    if (singleLinked && (named.length || outsideLink(prior))) return refuse(scopeAdvice);
    if (linked && ws) {
      const declared = new Set(ws.repos.map(member => member.dir));
      if ([...named, ...(prior?.repo_folders ?? [])].some(folder => {
        const checkout = ownCheckout(folder);
        return !("dir" in checkout) || !declared.has(checkout.dir);
      })) return refuse("a checkout is outside the declared workspace. List every intended repository in loki.yaml for owner review");
      named.length = 0; // The reviewed workspace owns names, including any explicit checkouts already listed there.
    }
    if (linked) {
      o = { ...o, noPr: true };
      d.out("loki: local Hub goal. Building requires Go on the current plan and its agreed metric in the Hub. Pull request publication is off.\n");
    }
    if ((binding && binding.revision !== ws?.revision) || (o.workspace && o.workspace.revision !== ws?.revision))
      return refuse("workspace configuration, origin or checkout changed. Restore it or start a fresh goal");
    if (!ws && oldRun?.rec.workspace) return refuse("the original workspace is no longer declared here");
    if (ws) {
      if (ws.missing.length || ws.outside.length) return refuse(receiver ? receiverHold : `workspace ${ws.name} has unavailable members: ${[...ws.missing, ...ws.outside].join(", ")}`);
      if (prior && !binding && (prior.complete || prior.waves.length)) return refuse("the earlier run did not record this workspace. Use a fresh goal");
      for (const [name, joined] of Object.entries(oldRun?.rec.repos ?? {})) {
        const base = co.contractOf(name) ?? name, dir = base === "." ? o.repoDir : ws.repos.find((r) => r.name === base)?.dir;
        if (!dir || !existsSync(joined.path) || realpathSync(dir) !== realpathSync(joined.path)) return refuse(receiver ? receiverHold : `the recorded checkout of ${name} is no longer the declared member`);
      }
      for (const r of ws.repos) { const ok = ownCheckout(r.dir); if ("error" in ok) return refuse(receiver ? receiverHold : ok.error); }
    } else {
      // known() advertises folder names. Reject a key that would select two different --repo checkouts, including a resumed one.
      const dirs = new Set(named);
      for (const path of prior?.repo_folders ?? []) {
        const c = ownCheckout(path);
        if ("dir" in c) dirs.add(c.dir);
      }
      const keys = new Map([...dirs].map((dir) => [basename(dir).toLowerCase(), dir]));
      if (dirs.size > 1) for (const dir of dirs) for (const alias of repoNames(dir)) {
        const other = keys.get(alias);
        if (other && other !== dir) return refuse(`--repo name "${oneLineText(alias)}" matches both ${oneLineText(dir)} and ${oneLineText(other)}. Declare each owner/name in a named workspace in loki.yaml and use loki start --workspace <name>`);
      }
    }
    // --fresh also touches old branches. Never let a saved path authorize an unrelated checkout.
    const previous = oldRun?.rec;
    if (previous) {
      const visited = new Set<string>();
      for (const [name, member] of [[".", { path: o.repoDir, integration: previous.integration }], ...Object.entries(previous.repos ?? {})] as const) {
        if (name !== "." && !ws && o.fresh) {
          const r = co.contractOf(name) ?? name;
          const dirs = [...named, ...(await import("../util/repo_record.ts")).registeredCheckouts(env)];
          const same = r === "." ? realpathSync(o.repoDir) === realpathSync(member.path) :
            dirs.some((dir) => existsSync(dir) && realpathSync(dir) === realpathSync(member.path) && repoNames(dir).includes(r.toLowerCase()));
          if (!same) return refuse(`confirm the checkout of ${name} with --repo before setting the earlier work aside`);
        }
        const cur = member.integration;
        if (cur && existsSync(cur.worktree)) {
          const why = integrationRefusal(checkoutBase(member.path, env), cur);
          if (why || visited.has(cur.worktree)) return refuse(why ?? "the same integration worktree was recorded twice");
          visited.add(cur.worktree);
        }
      }
    }
    const modelHash = programModelHash(env);
    const saved = prior?.constraints;
    const ledger = resolve(env.LOKI_BUDGET_LEDGER || rg.programRecordPath(o.repoDir, goal).replace(/\.json$/, ".ledger"));
    const ledgerId = () => sha256(existsSync(ledger) ? realpathSync(ledger) :
      join(existsSync(dirname(ledger)) ? realpathSync(dirname(ledger)) : dirname(ledger), basename(ledger)));
    const ledgerHash = ledgerId();
    if (delegated && prior && (!saved?.no_pr || !saved.ledger_sha256))
      return refuse("the assigned provider, model or local execution settings could not be confirmed");
    const under = (sum: number, floor: number) => sum + Number.EPSILON * Math.max(1, Math.abs(sum)) * 16 < floor;
    if (saved) {
      if (saved.provider !== o.provider || saved.model_sha256 !== modelHash) return refuse(delegated
        ? "the assigned provider or model changed. Continue through the original worker with its original settings"
        : "the original provider or model pin differs. Repeat the workspace start with the same options or use --fresh");
      const max = saved.cap_usd, now = o.capUsd ?? 0;
      o = { ...o, noPr: o.noPr || saved.no_pr, capUsd: max > 0 && (!now || now > max) ? max : now };
      if (saved.ledger_sha256 && saved.ledger_sha256 !== ledgerHash) return refuse("the shared cost ledger changed");
      if (prior && saved.cap_usd && (prior.plan_usd?.length || prior.waves.length || prior.ledger_high_usd)) {
        const total = ledgerSum(ledger);
        if (total === null) return refuse("the previous cost ledger is missing or unreadable");
        const floor = rg.spentFloor(prior);
        if (!Number.isFinite(floor)) return refuse("a previous attempt did not report a complete cost. Reconcile earlier usage before starting a new budget");
        if (under(total, floor)) return refuse("the shared cost ledger has decreased below its recorded charges");
      }
    }
    // Every other goal keeps the limit a person set for it: --max-cost sets another, a standing one (LOKI_BUDGET_LIMIT, loki.yaml) can only lower it, LOKI_BUDGET_LIMIT=0 lifts it (never one in loki.yaml). Only --max-cost is stored.
    const noLimit = !o.capNamed && /^\$?0+(\.0*)?$/.test((env.LOKI_BUDGET_LIMIT ?? "").trim());
    if (!saved && prior?.cap_usd && prior.cap_usd > 0 && !o.capNamed && !noLimit) {
      const standing = o.capUsd ?? 0;
      o = { ...o, capUsd: standing > 0 ? Math.min(standing, prior.cap_usd) : prior.cap_usd };
      d.out(`loki: program ${progId}: the cost limit of ${usdText(o.capUsd ?? null)} holds, and what was spent under it counts. Another one: --max-cost <usd>; none: LOKI_BUDGET_LIMIT=0\n`);
    }
    if (ws && oldRun && prior?.complete) {
      // A completed rerun can display the current signed hold without opening or rewriting the program.
      const { readProgramBuilds } = await import("../ship/program_deploy.ts");
      const walk = await readProgramBuilds(o.repoDir, { program: key }, env);
      if (walk.refused.length && !walk.currentButHeld) return refuse(receiver ? receiverHold : walk.refused.join(", "));
      const sealed = walk.statement;
      if (!sealed.workspace || sealed.goal_sha256 !== rg.programKey(goal) || !isDeepStrictEqual(sealed.workspace, prior.workspace_result))
        return refuse("the completed workspace record differs from its signed checks");
      if (walk.currentButHeld) {
        const signed = relPath(o.repoDir, oldRun.path.replace(/\.json$/, ".composite/composite.json"));
        const reasons = receiver ? [] : programHolds(sealed).map(reason => `  Held: ${reason.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}`);
        d.out([
          `Program ${progId}: HELD (exit 2)`,
          `Signed workspace account: ${signed}`,
          ...(reasons.length ? reasons : ["  Held: the signed goal and joint checks are not VERIFIED"]),
          "Next: review the signed reasons, correct the reported issue, then start a fresh workspace goal to collect current joint evidence.",
          "No work was started.",
        ].join("\n") + "\n");
        return 2;
      }
    }
    if (!assignmentCurrent()) return refuse(assignmentHold);
    const archived = rg.setAsideProgram(o.repoDir, goal, oldRun, !!o.fresh, env.LOKI_BUDGET_LEDGER);
    if (archived) d.out(`loki: --fresh: the ${oldRun?.rec.complete ? "completed" : "open"} program for this goal was set aside as ${relPath(o.repoDir, archived.path)}${archived.branch ? `, its branch kept as ${archived.branch}` : ""}; starting a new program\n`);
    p = rg.openProgram(o.repoDir, goal, undefined, request, resume);
    if (!isDeepStrictEqual(linked, p.rec.hub_request)) return refuse("the local Hub request changed before opening the program");
    if (ws) {
      p.rec.workspace = { name: ws.name, revision: ws.revision, home: ws.home, ...(binding?.initial_home ? { initial_home: binding.initial_home } : {}), members: Object.fromEntries(ws.repos.map((r) => [r.name, r.id!])) };
    }
    if (!ws && !delegated && !saved && (o.capNamed || noLimit)) {
      const limit = o.capNamed && (o.capUsd ?? 0) > 0 ? o.capUsd : undefined;
      if (p.rec.cap_usd !== limit) { if (limit === undefined) delete p.rec.cap_usd; else p.rec.cap_usd = limit; rg.writeProgram(p.path, p.rec); }
    }
    if (ws || delegated) {
      p.rec.constraints = { provider: o.provider, no_pr: o.noPr, cap_usd: o.capUsd ?? 0, model_sha256: modelHash, ledger_sha256: delegated ? ledgerId() : ledgerHash };
      rg.writeProgram(p.path, p.rec);
    }
    /** Waits up to 60 seconds for what a stop signalled; true when something is still running. */
    const outlived = async (alive: () => boolean): Promise<boolean> => { for (let t = 0; t < 600 && alive(); t++) await new Promise((r) => setTimeout(r, 100)); return alive(); };
    /** Why a cancelled item's worker may still be running, as the Hub judges it by its own clock, or null. */
    const stillHeld = (item: unknown): string | null => { const i = item as { id?: string; worker_may_run?: boolean; worker_may_run_until?: string } | undefined; return i?.worker_may_run ? `the worker that held its cancelled item ${i.id} may run until ${i.worker_may_run_until}` : null; };
    /** Cancels a part's Hub item, by its id or else by the dedupe key that was written before it was sent. A leased item's worker goes on until its next
     *  heartbeat, or cuts itself off when its lease ends. Returns why the part may still run, or null. */
    const cancelPart = async (cp: import("../commands/queue.ts").Cp, x: R.ProgramPart, id: string | null): Promise<string | null> => {
      const none = { status: 0, body: {} as Record<string, unknown> }, http = (n: number): string => n === 0 ? "no answer" : `HTTP ${n}`;
      const found = await cp.call("GET", id ? `/v1/queue/items/${encodeURIComponent(id)}` : `/v1/queue/items?${new URLSearchParams({ dedupe_key: x.remote!.key, limit: "1" })}`).catch(() => none);
      if (found.status !== 200) return `the Hub did not answer for its item (${http(found.status)})`;
      const item = (id ? found.body.item : (found.body.items as unknown[] | undefined)?.[0]) as { id: string; state: string } | undefined;
      if (!item || ["done", "failed", "cancelled"].includes(item.state)) return stillHeld(item);
      const r = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/cancel`, {}).catch(() => none);
      if (r.status === 409 && r.body.code === "item_finished") return r.body.state === "cancelled" ? `its Hub item ${item.id} was cancelled by someone else just now; its worker may still be running` : null;
      if (r.status !== 200) return `its Hub item ${item.id} could not be cancelled (${http(r.status)})`;
      d.out(`loki: program ${progId}: part ${x.id}: its Hub item ${item.id} was cancelled${item.state === "leased" ? " (its worker stops at its next heartbeat)" : ""}\n`);
      return stillHeld(r.body.item);
    };
    /** Ends what a recorded stop was still to end: each unfinished part's run on this machine and its item on the Hub. Safe to repeat.
     *  Returns a line for each part that may still be running, so that nothing is started beside it. */
    const finishStop = async (rec: R.ProgramRecord): Promise<string[]> => {
      const open = rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => x.state !== "done"), left: string[] = [];
      const rc = await import("../util/run_control.ts");
      const local = open.flatMap((x) => x.remote || !x.worktree || !x.run_id ? [] : [{ x, dir: join(x.worktree, ".loki", "runs", x.run_id), run: x.run_id }]);
      // Over: no run.pid, or a readable one whose process is gone or is now another. One that cannot be read or verified counts as running.
      const running = (dir: string): boolean => existsSync(pid.runPidPath(dir)) && (!pid.readRunPid(dir) || pid.runOwnerAlive(dir));
      for (const l of local) {
        const r = rc.stopRunNow(l.dir, l.run);
        if (r.ok) d.out(`loki: program ${progId}: part ${l.x.id}: sent SIGTERM to pid ${r.pid}, left running by the stopped program\n`);
      }
      await outlived(() => local.some((l) => running(l.dir)));
      for (const l of local) if (running(l.dir)) left.push(`part ${l.x.id}: run ${l.run} has not ended, or its process cannot be verified`);
      const sent = open.filter((x) => x.remote);
      if (!sent.length) return left;
      const rs = rec.remote ? await remoteSetup(o.repoDir, env, d.hubFetch ?? fetch, { hub: rec.remote.hub, part: sent[0]!.id }) : { error: "the record names no Hub" };
      for (const x of sent) {
        const why = "error" in rs ? `its Hub item could not be checked (${rs.error})` : await cancelPart(rs.hub, x, null);
        if (why) left.push(`part ${x.id}: ${why}`);
      }
      return left;
    };
    const checkWorkspace = (): void => {
      if (receiver && !assignmentCurrent()) throw new AssignmentLost();
      if (ws && workspaceOf(o.repoDir, env, ws.name)?.revision !== ws.revision) throw new Error("workspace configuration, origin or checkout changed during the run. Restore the original or use --fresh");
    };
    const ownerWorkspace = !!ws && !!linked && (!delegated || !!receiver || !!writers);
    const workspaceChange = (): "base" | "identity" | null => {
      if (!ownerWorkspace) return null;
      const rec = p!.rec, approved = rec.workspace_approval, heads = rec.workspace_heads;
      const current = rg.captureWorkspaceApproval(o.repoDir, rec, env);
      if (!approved || !heads || !current || !rg.workspaceHeadLineage(rec) || approved.revision !== current.revision ||
          approved.members.length !== current.members.length) return "identity";
      let baseChanged = false;
      for (const [i, member] of approved.members.entries()) {
        const live = current.members[i]!;
        if (live.alias !== member.alias || live.host !== member.host || live.repo !== member.repo || live.base_ref !== member.base_ref) return "identity";
        const joined = member.alias === "." || !!rec.repos?.[member.alias];
        if (live.start_sha !== heads[member.alias] &&
            (joined || heads[member.alias] !== member.base_sha || live.start_sha !== live.base_sha)) return "identity";
        const dir = member.alias === "." ? o.repoDir : ws?.repos.find(repo => repo.name === member.alias)?.dir;
        if (!dir || (joined && member.start_sha !== live.start_sha &&
            !safeGitSpawnOk(dir, ["merge-base", "--is-ancestor", member.start_sha, live.start_sha]))) return "identity";
        if (live.base_sha !== member.base_sha) baseChanged = true;
      }
      const expected = (approved.transitions ?? []).map(item => ({
        ...item, base_sha: item.member === "." || rec.repos?.[item.member] ? heads[item.member] ?? null : null,
        start_sha: heads[item.alias] ?? null,
      }));
      if (!isDeepStrictEqual(current.transitions ?? [], expected)) return "identity";
      for (const transition of approved.transitions ?? []) {
        const head = heads[transition.alias];
        if (!head) continue;
        const dir = transition.member === "." ? o.repoDir : ws?.repos.find(repo => repo.name === transition.member)?.dir;
        const start = transition.start_sha ?? transition.base_sha ??
          approved.members.find(member => member.alias === transition.member)?.start_sha;
        if (!dir || !start || !safeGitSpawnOk(dir, ["merge-base", "--is-ancestor", start, head])) return "identity";
      }
      return baseChanged ? "base" : null;
    };
    const workspaceHeadHold = () => {
      const change = workspaceChange();
      return change === "base" ? writers ? writerHold : "a reviewed workspace base moved. Continue the goal to review the updated revisions in Hub" :
        change ? "the reviewed workspace repositories or program heads changed. Restore the reviewed revisions or start a fresh goal" : null;
    };
    const rememberWorkspaceHead = (alias: string, head: string) => {
      const rec = p!.rec;
      if (!ownerWorkspace || !rec.workspace_heads || !rec.workspace_advances || rec.workspace_heads[alias] === head) return;
      rec.workspace_advances.push({ alias, before: rec.workspace_heads[alias] ?? null, after: head });
      rec.workspace_heads[alias] = head;
    };
    const workspaceBasePin = (c: Ctx) => {
      if (!ownerWorkspace) return undefined;
      const rec = p!.rec, alias = c.name ?? ".", approval = rec.workspace_approval;
      const member = approval?.members.find(item => item.alias === alias);
      if (member) return { ref: member.base_ref, commit: member.base_sha };
      const transition = approval?.transitions?.find(item => item.alias === alias);
      const commit = transition && rec.workspace_heads?.[transition.member];
      return transition && commit ? { ref: transition.base_ref, commit } : undefined;
    };
    if (named.length) p.rec.repo_folders = [...new Set([...(p.rec.repo_folders ?? []), ...named])]; // fleet lane 10: kept, so a bare start that continues the program finds them
    for (const f0 of p.rec.repo_folders ?? []) { const c0 = ownCheckout(f0); if ("dir" in c0 && !named.includes(c0.dir)) named.push(c0.dir); }
    p.rec.first_opened ??= p.rec.opened_by.at;
    if (p.rec.wanted === "stopped" && !p.rec.complete) { // a stopped program is restarted only by an explicit `loki start --program`
      const left = await finishStop(p.rec); // a driver that died after recording the stop left its parts running
      for (const line of left) d.out(`loki: program ${progId}: ${line}\n`);
      if (o.explicit && left.length) { d.out(`loki: program ${progId} was not restarted: a part of the stopped program may still be running. Run this again once it has ended\n`); return EXIT_WAIT; }
      if (!o.explicit) { d.out(`loki: program ${progId} is stopped (${p.rec.stop_reason ?? "no reason recorded"}); start it again with: loki start --program ${shq(goal)}\n`); return 0; }
      d.out(`loki: program ${progId} was stopped (${p.rec.stop_reason ?? "no reason recorded"}); --program restarts it with the no-progress counts at zero\n`);
      Object.assign(p.rec, { no_progress_rounds: 0, resumes_without_progress: 0 });
    }
    // Fleet lane 10: a complete program whose pull request was never recorded (a crash between the push and the record) publishes it again from the
    // account, without a planner session or a part: push-pr finds the open pull request for the branch before it would create one.
    const retryPr = !o.noPr && p.rec.branch && [p.rec.publish, ...Object.values(p.rec.repos ?? {}).map((r) => r.publish)].some((x) => x && !x.url);
    if (p.rec.complete && (ws || retryPr)) {
      let sealed: ProgramComposite | undefined;
      if (ws) {
        // The mutable record may locate an earlier run. It cannot supply evidence for a new signature.
        const { readProgramBuilds } = await import("../ship/program_deploy.ts");
        const walk = await readProgramBuilds(o.repoDir, { program: key }, env);
        if (walk.refused.length) return refuse(receiver ? receiverHold : walk.refused.join(", "));
        sealed = walk.statement;
        if (!sealed.workspace || sealed.goal_sha256 !== rg.programKey(goal) || !isDeepStrictEqual(sealed.workspace, p.rec.workspace_result))
          return refuse("the completed workspace record differs from its signed checks");
        if (retryPr && !sealed.workspace.pull_requests) return refuse("the signed run did not authorize pull requests");
        const records = new Map<string, Pick<R.ProgramRecord, "branch" | "base_branch" | "publish"> & { path: string }>(Object.entries(p.rec.repos ?? {}));
        records.set(".", { ...p.rec, path: o.repoDir });
        for (const s of sealed.steps) {
          const r = records.get(s.name), dir = walk.dirs.get(s.name);
          if (!r || !dir || !s.branch || s.branch !== r.branch || (r.base_branch ?? null) !== s.base ||
              g(dir, ["rev-parse", "--verify", `refs/heads/${s.branch}^{commit}`]) !== s.head)
            return refuse(`the saved branch or tip of ${s.name} differs from its signed step`);
          records.delete(s.name);
        }
        // A service already on the right commit needs no pull request.
        for (const [name, r] of records) if (r.publish && retryPr) {
          const m = sealed.workspace.members.find((x) => x.key === name);
          if (!m || !r.branch || m.head !== m.base || g(r.path, ["rev-parse", "--verify", `refs/heads/${r.branch}^{commit}`]) !== m.head)
            return refuse(`no signed delivery step permits a pull request in ${name}`);
        }
      }
      const rec0 = p.rec, hb = `refs/heads/${p.rec.branch}`;
      return await programAccount({ ...o, noPr: !retryPr }, hb, p, { stopped: null, sealed, assignmentCurrent, verifyReceipt, out: d.out, progId, where: (x) => { const r = x.repo ? rec0.repos?.[x.repo] : null; return r?.branch ? { repoDir: r.path, target: `refs/heads/${r.branch}` } : { repoDir: o.repoDir, target: hb }; } });
    }
    let hub: import("../commands/queue.ts").Cp | null = null;
    let partPin: { model: string; pi_target_sha256: string } | undefined;
    if (o.remote || p.rec.remote) { // checked before the record says running, so a refused start changes nothing
      if (o.provider === LOOP_PROVIDER) {
        const pin = piPartPin((await import("../runner/agent_loop.ts")).loopModel(env), env);
        if ("error" in pin) return refuse(pin.error);
        partPin = pin;
      }
      const out = p.rec.waves.flatMap((w) => Object.values(w.parts)).find((x) => x.state === "started" && x.remote), was = p.rec.remote?.hub;
      const rs = await remoteSetup(o.repoDir, env, d.hubFetch ?? fetch, out && was ? { hub: was, part: out.id } : null);
      if ("error" in rs) { d.out(`loki: program ${progId}: remote parts refused: ${rs.error}. Nothing was enqueued and no part ran on this machine.\n`); return 2; }
      hub = rs.hub; p.rec.remote = { hub: rs.hub.url, origin: rs.origin, repo: rs.repo }; rg.writeProgram(p.path, p.rec);
      d.out(`loki: program ${progId}: parts run on Hub workers (${rs.hub.url}), fetched from and pushed to ${rs.origin}; this machine merges, checks and labels them\n`);
    }
    const pollMs = (await import("../commands/queue.ts")).itemPollMs(env["LOKI_QUEUE_POLL_SEC"]);
    // Fleet lane 5: a remote part's receipt counts only under a registered key: loki.yaml receipts.trusted_keys (loki verify's list) plus the Hub's trusted
    // runner keys, read with this driver's own token at each landing (a key revoked since stops counting from that landing on). Neither list: the
    // verifier as before. The Hub's other keys (claimed, revoked) only name the runner behind a kid that is not registered.
    const verifyRemote = d.verifyReceipt ?? (async (path: string, deps?: { trustedKids?: ReadonlyMap<string, import("node:crypto").KeyObject> }) => (await import("../engine10/verify_cmd.ts")).verifyReceipt(path, deps ?? {}));
    const registeredKeys = async (): Promise<{ keys: Map<string, import("node:crypto").KeyObject> | null; hub: { id: string; name: string; kid: string; state: string; jwk: { x?: unknown } }[] }> => {
      const t = trustedKeys(o.repoDir), keys = new Map(t.keys), { createPublicKey } = await import("node:crypto");
      const r = hub ? await hub.call("GET", "/v1/runners/keys").catch(() => null) : null, list = r?.status === 200 && Array.isArray(r.body.keys) ? r.body.keys as { id: string; name: string; kid: string; state: string; jwk: { x?: unknown } }[] : [];
      for (const k of list) if (k.state === "trusted" && typeof k.jwk?.x === "string") { try { keys.set(k.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.jwk.x }, format: "jwk" })); } catch { /* not a key */ } }
      return { keys: keys.size || t.bad.length ? keys : null, hub: list };
    };
    if (hub) { const k0 = await registeredKeys(); d.out(`loki: program ${progId}: remote receipts count under ${k0.keys ? `${k0.keys.size} registered key${k0.keys.size === 1 ? "" : "s"} (loki.yaml and the Hub's trusted runners)` : "this machine's own keys only (no key is registered in loki.yaml or trusted on the Hub)"}\n`); }
    if (p.rec.wanted !== "running") wantedNow("running", null); // the one writer of "running": a new program, an explicit restart, or a person's own start of a held one (the helper resumes only a record that already says running)
    const initialWriter = openingWriters?.[0];
    if (writers && (!assignmentCurrent() || (p.rec.workspace_approval && workspaceHeadHold()))) return refuse(writerHold);
    const br = programBranch(o.repoDir, p.rec, progId,
      initialWriter ? { ref: initialWriter.base_ref, commit: initialWriter.start_sha } : undefined);
    if ("error" in br) { d.out(`loki: program ${progId}: ${br.error}\n`); return 1; }
    if (!prior && p.rec.workspace && br.createdAt) p.rec.workspace.initial_home = br.createdAt;
    p.rec.branch = br.branch;
    if (initialWriter && (p.rec.base_branch !== initialWriter.base_ref.slice("refs/heads/".length) ||
        g(o.repoDir, ["rev-parse", "--verify", "-q", `refs/heads/${br.branch}^{commit}`]) !== initialWriter.start_sha)) return refuse(writerHold);
    if (!o.noPr && !p.rec.publish) { const og = readOriginUrl(o.repoDir); if (og) p.rec.publish = { origin: og }; } // pinned before any part runs: parts share this checkout's git config
    rg.writeProgram(p.path, p.rec); d.out(`${br.line}; record ${relPath(o.repoDir, p.path)}\n`);
    const progRef = `refs/heads/${br.branch}`, tipOf = (): string => g(o.repoDir, ["rev-parse", "--verify", "-q", `${progRef}^{commit}`]);
    if (!proveByRunningOn(env)) d.out(`loki: program ${progId}: LOKI_E10_PROVE_BY_RUNNING is off, so no part keeps a proof script Loki can re-run on the merged tree; the program still runs, and every goal line will end open (NOT PROVEN)\n`); // said at the start, not only in the account
    // The managed worktrees: one integration worktree (its own scratch branch) and one per attempt, under the repo record's worktrees root.
    const mb = checkoutBase(o.repoDir, env), wts = makeWorktrees(o.repoDir, { managed: mb, say: d.out }), idn = managedIdentity(mb);
    if (!idn.ok) { d.out(`loki: program ${progId}: ${idn.error}\n`); return 1; }
    const identArgs = ["-c", `user.name=${idn.name}`, "-c", `user.email=${idn.email}`];
    const intWt = ((): string => {
      const cur = p!.rec.integration;
      if (cur && existsSync(join(cur.worktree, ".git")) && g(cur.worktree, ["rev-parse", "--is-inside-work-tree"]) === "true") return cur.worktree;
      const id = freshRunId(), wt = wts.create(id, tipOf()); p!.rec.integration = { id, worktree: wt }; rg.writeProgram(p!.path, p!.rec); return wt;
    })();
    const cap = o.capUsd ?? 0;
    // Keep enrollment with the verifier. This bounds the context we supply,
    // without pretending that a same-host checkout is a process sandbox.
    const modelEnv = receiver ? { ...env } : env;
    if (receiver) {
      for (const name of Object.keys(modelEnv))
        if (/^LOKI_(?:WS_|WORKSPACE_|HUB_(?:GOAL_(?:RECEIVER|OBSERVER)|RECEIVER_ATTESTATION_SHA256|REHEARSAL_CATALOG_SHA256)$)/.test(name)) delete modelEnv[name];
      modelEnv.LOKI_WORKSPACES = modelEnv.LOKI_KNOWLEDGE = modelEnv.LOKI_KNOWLEDGE_HOME = "0";
    }
    const userEnv = cap > 0 ? groupEnv({ ...modelEnv, LOKI_BUDGET_LEDGER: ledger }, cap, o.repoDir) : modelEnv;
    // Parent judgments have a Claude-only path outside the program meter. Use their built-in rules for a pinned, capped or other-provider run.
    // The engine also exports its built-in session model. That default is not a person's pin.
    const rulesOnly = cap > 0 || o.provider !== "claude" || env.LOKI_MODEL_ROUTE || env.LOKI_MODEL_OVERRIDE ||
      env.LOKI_DEFAULT_SESSION_MODEL?.trim() || chooseSessionModel(env).source !== "default";
    const judgeEnv: NodeJS.ProcessEnv = rulesOnly || receiver ? { ...modelEnv, LOKI_JUDGE: "0" } : modelEnv;
    const childEnv = partRunEnv({ ...userEnv, ...idn.env }, { progId, key, provider: o.provider });
    const freezeSpend = (why: string): void => {
      if (!p!.rec.cap_error) { p!.rec.cap_error = why; rg.writeProgram(p!.path, p!.rec); d.out(`loki: program ${progId}: ${why}\n`); }
    };
    if (cap > 0) {
      writeFileSync(ledger, "", { flag: "a", mode: 0o600 });
      if (!saved && ws) p.rec.ledger_open_usd = ledgerSum(ledger) ?? 0;
    }
    const capLeft = (): number => {
      if (!(cap > 0)) return Infinity;
      const total = ledgerSum(ledger);
      if (total === null) return 0;
      if (ws) {
        const floor = rg.spentFloor(p!.rec);
        if (!Number.isFinite(floor)) { freezeSpend("a previous attempt did not report a complete cost"); return 0; }
        if (ledgerId() !== ledgerHash || under(total, floor)) {
          freezeSpend("the shared cost ledger changed or decreased below its recorded charges");
          return 0;
        }
        if (total > (p!.rec.ledger_high_usd ?? 0)) {
          p!.rec.ledger_high_usd = total;
          rg.writeProgram(p!.path, p!.rec);
        }
      }
      return p!.rec.cap_error ? 0 : Math.max(0, cap - total);
    };
    const capReason = () => p!.rec.cap_error ?? (cap > 0 && ledgerSum(ledger) === null ? "the shared cost ledger is unreadable" : CAP_REACHED);
    const shares = new Map<string, number>();
    /** What a part spent on a runner, added to the same ledger once for each run: a run on this machine writes its own lines there, a runner elsewhere cannot. */
    const chargeRemote = (runId: string, usd: unknown): void => {
      if (!(cap > 0)) return;
      if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) { freezeSpend("a remote run did not report its cost"); return; }
      if (!usd) return;
      const file = userEnv["LOKI_BUDGET_LEDGER"] ?? ledger;
      try {
        if (existsSync(file) && readFileSync(file, "utf8").includes(`"run":"${runId}"`)) return;
        writeFileSync(file, `${JSON.stringify({ pid: process.pid, usd, run: runId })}\n`, { flag: "a" });
      } catch { freezeSpend("the remote cost could not be recorded"); }
    };
    const places = new Map<string, { origin: string; repo: string }>(); // another repository's origin, read once before its first part: a check run here shares that checkout's git config
    // Fleet lane 10: one context per repository the program changes. The home repository is this checkout (the record's own fields); another one has its
    // own program branch (same name, made there without being checked out, moved only by compare-and-swap), managed worktrees, identity, integration
    // worktree and pull request, kept under record.repos[name]. A part runs and lands only in its own repository's context; the integrator stays one.
    type Ctx = { name: string | null; dir: string; ref: string; branch: string; tipOf: () => string; mb: typeof mb; wts: typeof wts; identArgs: string[]; childEnv: NodeJS.ProcessEnv; intWt: string;
      st: () => { base_branch?: string | null; label_on?: { base: string | null; tree: string; at: string } | null; integration?: { id: string; worktree: string } | null; publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string } } };
    const home: Ctx = { name: null, dir: o.repoDir, ref: progRef, branch: br.branch, tipOf, mb, wts, identArgs, childEnv, intWt, st: () => p!.rec };
    const incoming = new Map<string, { ref: string; commit: string }>();
    const ctxs = new Map<string, Ctx>();
    /** Where a repository name points: one the program joined, a person's answer ("repo <name>: <folder>"), a --repo folder, else a registered checkout
     *  of its own whose folder or origin name matches exactly once. Anything else is a question for the person. */
    const findRepo = async (name: string): Promise<{ dir: string } | { question: string }> => {
      const joined = p!.rec.repos?.[name]; if (joined) return { dir: joined.path };
      const member = ws?.repos.find((r) => r.name === name);
      if (member) { const c = ownCheckout(member.dir); return "dir" in c ? c : { question: c.error }; }
      if (ws) return { question: `repository "${name}" is not in workspace ${ws.name}` };
      const ask = (why: string): { question: string } => ({ question: `a part names the repository "${name}", ${why}. Tell Loki where its checkout is: loki answer --text "repo ${name}: <checkout folder>", then run loki start` });
      for (const a of [...p!.rec.answers].reverse()) { const m = /^\s*repo\s+(\S+)\s*:\s*(.+?)\s*$/im.exec(a.text); if (m && m[1] === name) { const c = ownCheckout(resolve(o.repoDir, m[2]!)); return "error" in c ? ask(`and the answer names ${m[2]}, which ${c.error.replace(/^\S+ /, "")}`) : c.dir === home.dir ? ask("and the answer names this checkout itself") : c; } }
      const homeReal = ownCheckout(o.repoDir), want = name.toLowerCase(), pick = (dirs: string[]): string[] => [...new Set(dirs.filter((x) => !("dir" in homeReal) || x !== homeReal.dir).filter((x) => repoNames(x).includes(want)))];
      const own = pick(named); if (own.length === 1) return { dir: own[0]! }; if (own.length > 1) return ask(`which matches ${own.length} --repo folders (${own.join(", ")})`);
      const reg = pick((await import("../util/repo_record.ts")).registeredCheckouts(env).flatMap((x) => { const c = ownCheckout(x); return "dir" in c ? [c.dir] : []; }));
      return reg.length === 1 ? { dir: reg[0]! } : ask(reg.length ? `which matches ${reg.length} registered checkouts (${reg.join(", ")})` : "which is not a checkout you named with --repo or registered on this machine");
    };
    /** The context of a repository by name, joining it to the program on first use: its program branch, its managed worktrees and identity, its integration
     *  worktree, its pinned origin. A failure is a question for the person (the program is held), never a silent fallback to another repository. */
    const ctxOf = async (name: string | null | undefined): Promise<Ctx | { question: string }> => {
      if (!name || name === ".") return home;
      if (singleLinked || (delegated && !writers)) return { question: scopeAdvice };
      const writer = writers ? p!.rec.workspace_approval?.members.find(member => member.alias === name) : undefined;
      if (writers && (!writer || !assignmentCurrent() || workspaceHeadHold())) return { question: writerHold };
      const have = ctxs.get(name); if (have) return have;
      const of = co.contractOf(name), main = of === null ? null : await ctxOf(of); if (main && "question" in main) return main; // the contract step of a repository: a branch of its own, made from the program branch there
      const f = main ? { dir: main.dir } : await findRepo(name); if ("question" in f) return f;
      const st0: R.ProgramRepo = p!.rec.repos?.[name] ?? { path: f.dir, branch: main?.branch ?? null, base_branch: main?.branch ?? null, integration: null, label_on: null };
      const openingContract = ownerWorkspace && of !== null && !p!.rec.repos?.[name];
      const transition = openingContract && p!.rec.workspace_approval?.transitions?.find(item => item.alias === name && item.member === of);
      const parentHead = transition && p!.rec.workspace_heads?.[transition.member];
      const floor = transition && (transition.base_sha ??
        p!.rec.workspace_approval?.members.find(item => item.alias === transition.member)?.start_sha);
      if (openingContract && (!transition || !parentHead || !floor || workspaceHeadHold() ||
          !safeGitSpawnOk(f.dir, ["merge-base", "--is-ancestor", floor, parentHead])))
        return { question: "this contract branch lacks an approved, current predecessor" };
      if (writer && (ws?.repos.find(repo => repo.name === name)?.dir !== f.dir ||
          !assignmentCurrent() || workspaceHeadHold())) return { question: writerHold };
      const b2 = programBranch(f.dir, st0, main ? `${progId}-contract` : progId,
        writer && !st0.branch ? { ref: writer.base_ref, commit: writer.start_sha }
          : transition && parentHead ? { ref: transition.base_ref, commit: parentHead } : undefined);
      if ("error" in b2) return { question: `repository ${name} (${f.dir}): ${b2.error}` };
      if (writer && (!st0.branch && b2.createdAt !== writer.start_sha)) return { question: writerHold };
      st0.branch = b2.branch;
      if (!o.noPr && !st0.publish) { const og = readOriginUrl(f.dir); if (og) st0.publish = { origin: og }; }
      if (openingContract && b2.createdAt !== parentHead) return { question: "the contract branch was created outside the reviewed predecessor" };
      if (openingContract && parentHead) rememberWorkspaceHead(name, parentHead);
      p!.rec.repos = { ...(p!.rec.repos ?? {}), [name]: st0 }; rg.writeProgram(p!.path, p!.rec);
      const rmb = checkoutBase(f.dir, env), rwts = makeWorktrees(f.dir, { managed: rmb, say: d.out }), ridn = managedIdentity(rmb);
      if (!ridn.ok) return { question: `repository ${name} (${f.dir}): ${ridn.error}` };
      const ref = `refs/heads/${b2.branch}`, tip = (): string => g(f.dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
      const cur = st0.integration, iwt = cur && existsSync(join(cur.worktree, ".git")) && g(cur.worktree, ["rev-parse", "--is-inside-work-tree"]) === "true" ? cur.worktree : (() => { const id = freshRunId(), wt = rwts.create(id, tip()); st0.integration = { id, worktree: wt }; rg.writeProgram(p!.path, p!.rec); return wt; })();
      const c: Ctx = { name, dir: f.dir, ref, branch: b2.branch, tipOf: tip, mb: rmb, wts: rwts, identArgs: ["-c", `user.name=${ridn.name}`, "-c", `user.email=${ridn.email}`], childEnv: partRunEnv({ ...userEnv, ...ridn.env }, { progId, key, provider: o.provider }), intWt: iwt, st: () => p!.rec.repos![name]! };
      ctxs.set(name, c); d.out(`loki: program ${progId}: repository ${name}: ${b2.line.replace(/^loki: program \S+ /, "")} (${f.dir})\n`);
      return c;
    };
    /** Where a part's landing is measured without joining anything: its repository's program branch, or the home one. */
    const integrationOf = (c: Ctx): string => {
      const cur = c.st().integration;
      const why = cur && cur.worktree === c.intWt ? integrationRefusal(c.mb, cur) : "integration path changed";
      if (why) throw new Error(why);
      return c.intWt;
    };
    const checkInputs = (x: R.ProgramPart) => rg.checkInputs(p!.rec, x, (name) => {
      const r = name === "." ? p!.rec : p!.rec.repos?.[name];
      const dir = name === "." ? o.repoDir : p!.rec.repos?.[name]?.path ?? ws?.repos.find(m => m.name === name)?.dir;
      return dir ? g(dir, ["rev-parse", "--verify", "-q", r?.branch ? `refs/heads/${r.branch}^{commit}` : "HEAD^{commit}"]) : "";
    });
    const landWhere = (x: R.ProgramPart): { repoDir: string; target: string } => { const r = x.repo ? p!.rec.repos?.[x.repo] : null; return r?.branch ? { repoDir: r.path, target: `refs/heads/${r.branch}` } : { repoDir: o.repoDir, target: progRef }; };
    const known = (): { name: string; path: string; after?: string[] }[] => { const m = new Map<string, string>(Object.entries(p!.rec.repos ?? {}).filter(([k]) => co.contractOf(k) === null).map(([k, v]) => [k, v.path])); for (const r of ws?.repos ?? []) if (!m.has(r.name)) m.set(r.name, r.dir); for (const x of named) { const nm = basename(x); if (![...m.values()].includes(x) && !m.has(nm)) m.set(nm, x); } return [...m].map(([name, path]) => ({ name, path, ...(ws?.repos.find((r) => r.name === name)?.after.length ? { after: ws.repos.find((r) => r.name === name)!.after } : {}) })); };
    const partsDir = p.path.replace(/\.json$/, ".parts"); // each part's issue file (its goal lines, word for word), named by part id, beside the record
    const par = o.parallel ?? (((n) => (Number.isInteger(n) && n >= 1 ? n : 1))(Number(env["LOKI_EPIC_PARALLEL"]))); // one part at a time unless --parallel N or LOKI_EPIC_PARALLEL asks for more (side by side has not been measured through the real engine yet)
    // The supervisor publishes run.pid only after startup. Until then cancel through our own
    // runner, never a guessed PID. Also wait for attempts that are preparing or saving work.
    const activeAttempts = new Set<string>();
    const liveParts = new Map<string, { wt: string; runId: string; controller: AbortController }>();
    const remoteLive = new Map<string, string>(); // fleet lane 5: part id -> Hub item id while the driver waits on it; a stop cancels these
    const stopParts = async (): Promise<void> => {
      const rc = await import("../util/run_control.ts"), sent: number[] = [], alive = (n: number): boolean => { try { process.kill(n, 0); return true; } catch { return false; } };
      for (const [id, item] of remoteLive) { const why = await cancelPart(hub!, rg.findPart(p!.rec, id)!, item); if (why) d.out(`loki: program ${progId}: part ${id}: ${why}. It may still run\n`); }
      for (const [id, x] of liveParts) {
        const r = rc.stopRunNow(join(x.wt, ".loki", "runs", x.runId), x.runId);
        if (r.ok) sent.push(r.pid); else x.controller.abort();
        d.out(`loki: program ${progId}: part ${id}: ${r.ok ? `sent SIGTERM to pid ${r.pid}` : `requested runner cancellation (${r.reason})`}\n`);
      }
      if (await outlived(() => activeAttempts.size > 0 || sent.some(alive))) d.out(`loki: program ${progId}: could not confirm all parts stopped after 60 seconds. Check the recorded runs before resuming.\n`);
    };
    const ownDir = join(o.repoDir, ".loki", "runs", progId); mkdirSync(ownDir, { recursive: true }); const dropPid = pid.writeRunPid(ownDir, progId);
    const cleanPid = () => { dropPid(); try { rmdirSync(ownDir); } catch { /* gone or another file remains */ } };
    process.once("exit", cleanPid);
    const global = globalThis as Record<symbol, unknown>, owner = Symbol.for("loki.ownsStopSignals"), previousOwner = global[owner];
    // An embedded driver stops at the caller's signal and must return control to the host. A completed
    // driver must never exit the host later, e.g. halfway through stopping an app it started after the build.
    const stop = async () => {
      try {
        const state = rg.readProgram(o.repoDir, goal)?.rec;
        wantedNow("stopped", state?.wanted === "stopped" ? state.stop_reason ?? null : "stopped by a signal");
      } catch { /* drain the work even if the record cannot be written */ }
      await stopParts();
    };
    const shutdown = (code: number) => { draining ??= stop().then(() => process.exit(code), () => {
      d.out("loki: could not confirm all parts stopped. Check the recorded runs before resuming.\n");
      process.exit(code);
    }); };
    const terminate = () => shutdown(143), interrupt = () => shutdown(130);
    if (!o.signal) {
      global[owner] = true;
      process.on("SIGTERM", terminate);
      process.on("SIGINT", interrupt);
    }
    releaseStop = () => {
      process.off("exit", cleanPid);
      cleanPid();
      if (!o.signal) {
        process.off("SIGTERM", terminate);
        process.off("SIGINT", interrupt);
        if (previousOwner === undefined) delete global[owner]; else global[owner] = previousOwner;
      }
    };
    let observed: R.ProgramRecord["workspace_result"];
    let noProg = p.rec.no_progress_rounds ?? 0, stopped: string | null = null, peak = 0, landedSince = false, completing = false; // landedSince: an order landed since the last closing check or base merge round
    // #964: the goal is read, its lines get their ids and are frozen, and only then is anything planned.
    const jdir = rg.judgeDir(p.path), say = (t: string): void => d.out(`loki: program ${progId}: ${t}\n`);
    // Named source files are told to the person before anything is spent. A delegated receiver is shown only its own checkout's record.
    const src = receiver ? null : keepSources(p.path, o.repoDir, o.sources ?? []);
    for (const line of src ? sourceReport(src) : []) say(line);
    const askPerson = d.askPerson !== undefined ? d.askPerson : terminal(env);
    const saveLedger = (): void => { // #966: the ledger is part of the work record, so it is read back after any restart; the goal record stays the truth it is built from
      const ref = workRefOf({ goal });
      if (ref) try { saveWorkRecord(mb.record, ref, (w) => ({ ...w, title: w.title || oneLineText(goal), ledger: goalLedger(o.repoDir, p!.rec, judgedCosts(p!.path)) })); } catch { /* the goal record holds it all */ }
    };
    const hold = (why: string): number => { wantedNow("held", why); saveLedger(); d.out(`loki: program ${progId} is held: ${why}. The record ${relPath(o.repoDir, p!.path)} is kept.\n`); return EXIT_WAIT; };
    if (receiver) say("only this repository may change. The separate checkout is for final verification only");
    else if (ws?.repos.length) say(`workspace ${ws.name}: it may change ${ws.repos.map((r) => `${r.name} (${r.dir})`).join(", ")}${ws.missing.length ? `; not on this machine: ${ws.missing.join(", ")}` : ""}`);
    if (capLeft() <= 0) return hold(capReason());
    if (!p.rec.frozen && !p.rec.waves.length) { // the agreement, before the first paid call; a goal already under way keeps what it has
      const route = ag.startRoute(env, !!linked), signed = rg.planOutcomeState(p);
      const made = ag.makeAgreement({ goal, terms: signed.state === "confirmed" ? signed.outcome.terms : undefined, requester: ag.requesterOf(env, o.repoDir, route, linked?.assignment?.owner), limits: ag.limitWords(o.capUsd ?? 0) });
      const under = await ag.approveStart(made, { env, route, ask: askPerson, out: d.out, prior: p.rec.agreement });
      if (!under) { wantedNow("stopped", "stopped by the person at the agreement"); say("stopped before anything was spent"); return EXIT_WAIT; }
      p.rec.agreement = under; rg.writeProgram(p.path, p.rec);
    }
    /** Reading the goal and judging the plan's depth are model calls outside any run: under an admin's cap they are set aside like planning (e10ext
     *  planHold) and settled to what they cost. A Hub that refuses holds the goal before the call. */
    const heldJudging = async <T>(call: () => Promise<T>): Promise<{ stop: string } | { got: T }> => {
      if (judgeOff(judgeEnv)) return { got: await call() };
      const held = await planHold(o.repoDir, key, env, capLeft());
      if ("stop" in held) return held;
      const before = judgedCosts(p!.path).length;
      try { return { got: await call() }; }
      finally {
        const spent = judgedCosts(p!.path).slice(before);
        await held.settle(spent.some((u) => u === null) ? null : spent.reduce<number>((n, u) => n + u!, 0));
      }
    };
    if (!p.rec.frozen) {
      const early = p.rec.waves.length > 0;
      if (!early) {
        say("reading the goal: its lines are written down and frozen before anything is planned");
        if (!assignmentCurrent()) return hold(assignmentHold);
        const read = await heldJudging(() => (d.read ?? readGoal)({ repoDir: o.repoDir, runDir: jdir, runId: progId, goal, env: judgeEnv }));
        if ("stop" in read) return hold(read.stop);
        const got = read.got;
        rg.addAcceptance(p, 0, got.lines.map((text) => ({ text })));
        p.rec.reading = { at: rg.nowIso(), ...got.reading };
        for (const q of got.questions) ask(p, { kind: "question", text: `${q.question} (${q.choices.map((c, i) => `${i + 1}. ${c}`).join("; ")}; with no answer Loki takes: ${q.default || q.choices[0]})` });
      }
      freezeLines(p, early ? "a record from before lines were frozen" : "the goal as given");
      say(`${goalLines(p.rec).length} goal lines frozen (sha256 ${p.rec.frozen!.sha256.slice(0, 12)}): ${goalLines(p.rec).map((l) => `${l.id} ${oneLineText(l.text)}`).join("; ")}`);
      saveLedger();
      const open = (p.rec.asks ?? []).filter((q) => q.kind === "question" && !q.answered);
      if (open.length && askPerson) {
        for (const q of open) { // a number is kept as the choice it names, so the record says what was chosen
          const said = (await askPerson(`${q.text}\nYour answer (a number or your own words; Enter takes Loki's choice): `)).trim();
          const choices = choiceList(q.text);
          const named = /^\d+$/.test(said) ? new RegExp(`[(;] ?${said}\\. (.*?)(?=; \\d+\\. |$)`).exec(choices)?.[1] : undefined;
          q.answered = { at: rg.nowIso(), text: named ?? (said || "no answer; Loki goes on with its own choice") };
        }
        for (const q of open) p.rec.answers.push({ wave: 1, at: q.answered!.at, source: "the terminal", text: `${q.text} -> ${q.answered!.text}`, applied: true });
        rg.writeProgram(p.path, p.rec);
      } else if (open.length) return hold(`it waits for your answer before it plans: ${open.map((q) => q.text).join(" | ")}. Answer with: loki answer --text "<your answer>", then run loki start; a start without an answer goes on with Loki's own choice`);
    } else {
      for (const q of p.rec.asks ?? []) {
        if (q.answered) continue;
        if (q.kind === "plan" && !linked) q.answered = { at: rg.nowIso(), text: "started again after the plan was shown: build it" }; // LOKI_CONFIRM=1: their start is the answer
        else if (q.kind === "question" && !p.rec.waves.length && !p.rec.answers.some((a) => a.at >= q.at)) q.answered = { at: rg.nowIso(), text: "started again without an answer; Loki goes on with its own choice" };
      }
      rg.writeProgram(p.path, p.rec); // the round below reads the record from disk
    }
    /** The person changed the goal's lines: a plan nothing was built from yet is thrown away and made again; else the orders still waiting are cut again. */
    const planAgain = (): void => {
      const rec = p!.rec, all = rec.waves.flatMap((w) => Object.values(w.parts)), gone = new Set(all.filter((x) => x.state === "planned").map((x) => x.id));
      if (rec.waves.length === 1 && all.every((x) => gone.has(x.id) && !x.attempt)) {
        rec.waves.pop();
        for (const l of goalLines(rec)) { // what the thrown away plan said about a line goes with it
          delete l.needs;
          if (l.state === "open") l.drop = null;
        }
      } else {
        for (let n = -1; n !== gone.size; ) { // an order that one of them was to replace is not waited for either
          n = gone.size;
          for (const x of all) if (x.state !== "done" && x.superseded_by && gone.has(x.superseded_by)) gone.add(x.id);
        }
        for (const x of all) if (gone.has(x.id)) Object.assign(x, { withdrawn: true, ...(x.state === "planned" ? { state: "held", note: "the goal's lines were changed by a person while it waited; it is not built" } : {}) });
      }
      const carried = new Set(rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => !x.withdrawn).flatMap((x) => x.lines ?? []));
      rec.acceptance = rec.acceptance.filter((l) => !l.part || !gone.has(l.part) || carried.has(l.id)); // nobody builds the checks they added for themselves
      rg.writeProgram(p!.path, rec);
    };
    /** Carries out what a person wrote about the lines since it was last read. True: a line changed, and the orders still waiting were taken back. */
    let heardGo = false; // the last hear() read the go word
    let agreementHold: string | undefined;
    const hear = (): boolean => {
      rg.writeProgram(p!.path, p!.rec); // brings in the answers another process wrote to the file
      const got = applyAnswers(p!);
      heardGo = got.go;
      agreementHold = got.agreement_hold;
      if (agreementHold) { wantedNow("held", agreementHold); return false; }
      for (const t of got.said) say(t);
      if (got.changed) planAgain();
      else if (got.edges) try { writeFileSync(p!.path.replace(/\.json$/, ".plan.md"), `${planText(p!.rec)}\n`); } catch { say("the plan file could not be rewritten with the edge case answer"); }
      return got.changed;
    };
    /** #964: the person sees the plan once, before the build. At a terminal they can change lines there. With nobody at a terminal the plan is in the output and
     *  the record, and LOKI_PLAN_WAIT sets what happens next: unset or 0 builds at once; a time (30s, 10m, 2h) waits that long, reading the record every 5 seconds
     *  for a changed line (plan again, time starts over), a go (build now) or a stop; go, like LOKI_CONFIRM=1, holds until the next loki start. Null: build it.
     *  A number: the driver ends with it. "again": lines changed, so plan again. */
    let rewait = false; // a changed line made the plan again, and the time starts once more
    const planEvent = (type: string, data: Record<string, unknown>): void => { // an event with ids is the span; the log is the goal's own, kept beside its record
      try { new EventLog(join(jdir, "events.jsonl"), progId).append(type, null, { ...data, ids: actIds(env, { goal: key, work: `program-${key}`, run: progId }) }); } catch { /* the record holds it all */ }
    };
    /** Signed terms attached after the agreement was made reach it, so the plan a person reads holds them. */
    const takeSigned = (): void => {
      const was = p!.rec.agreement, signed = rg.planOutcomeState(p!);
      if (was && signed.state === "confirmed") p!.rec.agreement = ag.amended(was, null, signed.outcome.terms);
    };
    const showPlan = async (seen: R.GoalPlan["shown"], refreshWorkspaceBase = false): Promise<number | null | "again"> => {
      const rec = p!.rec, plan = rec.plan;
      const reviewer = linked ? null : askPerson;
      if (linked && !plan) return hold("the local Hub request needs a complete product and technical plan");
      if (ownerWorkspace && !seen) {
        if (rec.workspace_approval) {
          const why = workspaceHeadHold();
          if (why && !(refreshWorkspaceBase && workspaceChange() === "base")) return hold(why);
        }
        const parts = Object.values(rec.waves.at(-1)?.parts ?? {}).filter(part => !part.closing);
        const transitions = [...new Set([...(rec.workspace_approval?.transitions?.map(item => item.alias) ?? []),
          ...parts.flatMap(part => part.phase === "contract" && part.repo && co.contractOf(part.repo) !== null ? [part.repo] : [])])];
        const scope = rg.captureWorkspaceApproval(o.repoDir, rec, env, transitions);
        if (!scope) return hold("the declared workspace repositories and exact local revisions could not be confirmed");
        const aliases = new Set(scope.members.map(member => member.alias));
        if (parts.some(part => !aliases.has(part.repo ?? ".") &&
            !(part.phase === "contract" && scope.transitions?.some(item => item.alias === part.repo))))
          return hold("the plan contains an order outside the reviewed workspace members. Review the repository assignments");
        if (!writers || !rec.workspace_approval) {
          rec.workspace_approval = scope;
          rec.workspace_heads = Object.fromEntries([...scope.members.map(member => [member.alias, member.start_sha]),
            ...(scope.transitions ?? []).flatMap(item => item.start_sha ? [[item.alias, item.start_sha]] : [])]);
          rec.workspace_advances = [];
        }
      }
      rec.edge_rulings ??= [];
      takeSigned();
      const text = planText(rec), md = p!.path.replace(/\.json$/, ".plan.md");
      try { writeFileSync(md, `${text}\n`); } catch { if (linked) return hold("the reviewed plan could not be written for the local Hub"); }
      d.out(`\n${text}\n\n`);
      if (seen) { if (plan) plan.shown = seen; rg.writeProgram(p!.path, rec); return null; }
      rewait = false;
      const wait = reviewer ? null : planWait(env), ms = typeof wait === "number" ? wait : 0, until = ms && !linked ? new Date(Date.now() + ms).toISOString() : null;
      const waits = !!linked || (wait !== null && wait !== "now");
      if (plan) plan.shown = { at: rg.nowIso(), on: reviewer ? "terminal" : "record", waits, ...(waits ? { until } : {}) };
      rg.writeProgram(p!.path, rec);
      planEvent("plan.shown", { on: reviewer ? "terminal" : "record", waits, until });
      const how = `change L1: <new words> | drop L1: <why> | add line: <words>${rec.alternatives?.length && !linked ? ` | pick ${rec.alternatives.at(-1)!.id}` : ""}`;
      if (!reviewer) {
        if (!linked && wait === "now") { say(`the build starts now. To change a line of the goal: loki answer --text "<one of: ${how}>"; the next round reads it`); return null; }
        const q = ask(p!, { kind: "plan", text: "Look at the plan before the build starts" });
        const change = `To change a line write loki answer --text "<one of: ${how}>", and to build it now write loki answer --text "go"`;
        const consent = "approve the current plan and its success agreement in the local Hub, then continue the goal if held";
        if (linked) say(consent);
        else if (wait === "go") return hold(`the plan waits for your go (LOKI_PLAN_WAIT=go or LOKI_CONFIRM=1); read ${relPath(o.repoDir, md)}. ${change}, then run loki start`);
        else say(`the plan waits ${ms / 1000} seconds, until ${until}, and then the build starts by itself. ${change}. Read ${relPath(o.repoDir, md)}`);
        for (let end = Date.now() + ms; ; ) {
          const left = end - Date.now();
          if (linked && left <= 0) return hold(consent);
          if (left <= 0) { q.answered = { at: rg.nowIso(), text: "no change in the time given; built as shown" }; rg.writeProgram(p!.path, rec); planEvent("plan.wait.ended", { how: "time" }); say("no change in the time given; the plan is built as shown"); return null; }
          await sleep(Math.min(left, PLAN_POLL_MS));
          if (!assignmentCurrent()) return hold(assignmentHold);
          const changed = hear();
          if (agreementHold) return hold(agreementHold);
          if (p!.rec.wanted === "stopped") { planEvent("plan.wait.ended", { how: "stopped" }); say("stopped before the build; nothing was built"); return EXIT_WAIT; }
          if (changed) { if (p!.rec.plan) p!.rec.plan.shown = null; rg.writeProgram(p!.path, p!.rec); rewait = true; planEvent("plan.wait.ended", { how: "changed" }); return "again"; }
          if (heardGo && (!linked || rg.hubPlanApproved(p!.rec))) { planEvent("plan.wait.ended", { how: "go" }); say("go heard; the build starts now"); return null; }
        }
      }
      const changes: ReturnType<typeof lineChanges> = [];
      let ruled = false;
      for (;;) {
        let reply: string;
        try { reply = (await reviewer(`${changes.length ? "Another change, or Enter" : "Enter"} to build this plan. To change a line: ${how}. Type stop to stop.\n> `)).trim(); }
        catch (e) { if (plan) plan.shown = null; throw e; } // they left without an answer: the next start shows it again
        if (!reply) break;
        if (/^(stop|no)$/i.test(reply)) { wantedNow("stopped", "stopped by the person at the plan"); say("stopped before the build; nothing was built"); return EXIT_WAIT; }
        const edge = applyEdgeAnswers(p!.rec, reply, "the person at the terminal");
        if (edge.matched) {
          for (const t of edge.said) say(t);
          ruled ||= edge.rules;
          if (edge.changed) { rg.writeProgram(p!.path, p!.rec); try { writeFileSync(md, `${planText(p!.rec)}\n`); } catch { say("the plan file could not be rewritten with the edge case answer"); } }
          continue;
        }
        const got = lineChanges(reply);
        if (!got.length) { d.out(`Loki did not read a change in that. Write one of: ${how}\n`); continue; }
        if (got.every((c) => c.kind === "go")) break;
        changes.push(...got);
      }
      if (!changes.length) return ruled ? "again" : null;
      const r = applyChanges(p!, changes, "the person at the terminal");
      for (const t of r.said) say(t);
      return r.changed || ruled ? "again" : null;
    };
    /** A closing check or a base-merge round that follows no landed part is a round without progress: a planner that keeps answering complete on lines
     *  nothing proves, or a base that never merges, ends with the no-progress stop instead of paying for planner sessions without end. */
    const idleRound = (): boolean => { if (landedSince) { landedSince = false; return false; } ++noProg; p!.rec.no_progress_rounds = noProg; rg.writeProgram(p!.path, p!.rec); if (noProg < noProgressRounds(env)) return false; stopped = `${noProg} rounds in a row closed no goal line that was open before the round`; wantedNow("stopped", stopped); return true; };
    const keep = (wt: string | null, runId: string, b = mb): void => { if (wt) try { finishManaged(b, wt, runId); } catch { /* the worktree simply stays */ } }; // the run's end line in the repo record; a worktree that did not land is kept with its reason
    const history = (x: R.ProgramPart, line: string): void => { x.note = line; d.out(`loki: program ${progId}: part ${x.id}: ${line}\n`); };
    // The one integrator: merges run one at a time, in the order attempts finish (a dependent starts only after its dependencies landed).
    let gate: Promise<unknown> = Promise.resolve();
    const serial = <T>(f: () => Promise<T>): Promise<T> => { const r = gate.then(f, f); gate = r.catch(() => undefined); return r; };
    const cOf = (x: R.ProgramPart): Ctx => { if (!x.repo || x.repo === ".") return home; const c = ctxs.get(x.repo); if (!c) throw new Error(`part ${x.id} changes repository ${x.repo}, which this driver has not joined; nothing of it runs or lands in another repository`); return c; }; // runRound joins first
    const rowsOf = (receipt: string | null): { line?: unknown; status?: unknown }[] => { try { const j = JSON.parse(readFileSync(resolve(o.repoDir, receipt ?? ""), "utf8")) as { issue_acceptance?: unknown }; return Array.isArray(j.issue_acceptance) ? j.issue_acceptance as { line?: unknown; status?: unknown }[] : []; } catch { return []; } };
    /** Whether a line still says what the attempt was handed. A person can change it while an attempt runs on a Hub worker and this driver is not there. */
    const sameWords = (x: R.ProgramPart, id: string): boolean => {
      const was = x.given?.[id], now = p!.rec.acceptance.find((l) => l.id === id)?.text;
      if (was === undefined || was === now) return true;
      say(`part ${x.id} was built for other words of ${id}, so it does not show that line`);
      return false;
    };
    const integrate = (x: R.ProgramPart, head: string, receipt: string, runId: string, wt: string | null): Promise<ProgramStopNote | null> => serial(async () => {
      const bn = boundary(x.id);
      const c = cOf(x);
      if (bn) { Object.assign(x, { state: "planned", started_at: null }); x.result = { verdict: "VERIFIED", rc: 0, head_sha: head, receipt }; history(x, `VERIFIED on its own base, not merged: the program was ${bn.kind === "cancel" ? "stopped" : "held"} before its merge; it runs again when the program continues`); rg.writeProgram(p!.path, p!.rec); keep(wt, runId, c.mb); return bn; }
      const tip = ownerWorkspace ? p!.rec.workspace_heads?.[c.name ?? "."] : c.tipOf();
      if (!tip) throw new Error("the reviewed workspace lacks this integration head");
      const proofDir = dirname(resolve(o.repoDir, receipt)), rows = rowsOf(receipt);
      const met = rows.map((r, i) => ({ k: i + 1, id: r.status === "met" && typeof r.line === "string" ? /^\[(L\d+)\] /.exec(r.line)?.[1] ?? null : null })).filter((r): r is { k: number; id: string } => !!r.id && (x.lines ?? []).includes(r.id) && sameWords(x, r.id));
      let green: string[] = [];
      const spans = (lid: string): boolean => (p!.rec.acceptance.find((l) => l.id === lid)?.needs ?? []).some((n) => n !== (c.name ?? ".")); // fleet lane 10: not judged on one repository's tree
      const recorded = commandsOf(resolve(o.repoDir, receipt));
      let red: CommandRun | null = null, cmds: OrderCommand[] = recorded;
      const checks = async (iwt: string): Promise<{ ok: boolean; why?: string }> => {
        red = null;
        if (!recorded.length) { const tc = testCommand(iwt, env); cmds = tc.length ? [{ cmd: tc.join(" "), cwd: ".", argv: [...tc] }] : []; } // the suite the order's receipt names, else the repo profile's test command
        const failedInstall = (await landDeps(iwt, wt ?? iwt, x.touched ?? [], runId).catch(() => [])).filter((i) => i.result !== "pass").map((i) => `${i.cmd}${i.reason ? ` (${i.reason})` : ""}`);
        const also = failedInstall.length ? `; its dependencies could not be installed there: ${failedInstall.join(", ")}` : "";
        for (const c1 of cmds) { const r = await runCommand(iwt, c1, runCheck); if (r.silent || r.exitCode !== 0) { red = r; return { ok: false, why: `${redLine(r)} on the merged tree${also}` }; } }
        if (existsSync(withheldFile(proofDir, "loki-proof.sh"))) {
          const rr = await reprove(iwt, proofDir), bad = met.filter((m) => !spans(m.id)).filter((m) => !lineHolds(rr, m.k, String(rows[m.k - 1]?.line ?? "")));
          if (!rr || rr.refused) return { ok: false, why: `its kept proof could not run on the merged tree${rr?.refused ? `: ${rr.refused}` : ""}` };
          if (bad.length) return { ok: false, why: `its proof no longer passes on the merged tree for ${bad.map((b) => b.id).join(", ")}` };
          green = met.map((m) => m.id);
        }
        // mergeOnePart advances the branch only when these asynchronous checks return green.
        const scopeHold = workspaceHeadHold() ?? (ownerWorkspace ? rg.bindExecutionOutcome(p!) : null);
        if (!assignmentCurrent() || scopeHold) return { ok: false, why: scopeHold ?? assignmentHold };
        // Written before the program branch moves, so a kill before finishPart is finished from this (recoverProgram), not built again on itself.
        if (wt && !p!.rec.workspace && !x.repo && !x.seals?.length) {
          const at = (rev: string): string => safeGit(iwt, ["rev-parse", rev]).trim();
          x.landing = { run_id: runId, merge: at("HEAD"), tree: at("HEAD^{tree}"), head, receipt, commands: cmds, green };
          rg.writeProgram(p!.path, p!.rec);
        }
        return { ok: true };
      };
      const source = workspaceBasePin(c) ?? incoming.get(runId);
      if (ownerWorkspace && !source) throw new Error("the reviewed workspace lacks this predecessor ref");
      const merge = () => gi.mergeOnePart({ wt: integrationOf(c), ref: c.ref, expectOld: tip, commit: head, source, message: `loki program ${key}: land part ${x.id}`, ident: c.identArgs, checks });
      let m = await merge(), fault: Fault | null = null;
      if (m.kind === "red" || m.kind === "conflict") { // #967: whose fault it is is a judgment; the merge and the rerun are code
        if (!assignmentCurrent()) throw new AssignmentLost();
        const paused = ownerWorkspace && boundary(x.id);
        if (paused) {
          Object.assign(x, { state: "planned", started_at: null });
          rg.writeProgram(p!.path, p!.rec);
          return paused;
        }
        const landed = p!.rec.waves.flatMap((w) => Object.values(w.parts)).filter((q) => q !== x && !q.closing && q.state === "done" && (q.repo ?? ".") === (x.repo ?? "."));
        fault = await judgeFault({ judgeDir: jdir, repoDir: o.repoDir, order: x, landed, why: m.kind === "conflict" ? `merge conflict in ${m.files.join(", ") || "unknown files"}` : m.why, output: (red as CommandRun | null)?.tail ?? "", env: judgeEnv });
        if (!assignmentCurrent()) throw new AssignmentLost();
        if (fault.by === "model") say(`part ${x.id} does not fit beside what landed: ${fault.reason}`);
        if (fault.cause === "environment" && m.kind === "red") { say(`part ${x.id}: the same checks run once more on the merged tree`); m = await merge(); }
      }
      const at = new Date().toISOString();
      if (m.kind === "lost_race") throw new Error(`the program branch moved under this driver (it is now ${m.tip.slice(0, 12)}); another driver changed it`);
      if (m.kind !== "merged") {
        if (!assignmentCurrent()) throw new AssignmentLost();
        x.merge = { state: m.kind === "conflict" ? "conflict" : "red", at, why: m.kind === "conflict" ? `merge conflict in ${m.files.join(", ") || "unknown files"}` : m.why, ...(m.kind === "conflict" ? { files: m.files } : {}), ...(fault ? { fault } : {}) };
        rg.finishPart(c.dir, p!, x.id, { run_id: runId, verdict: "VERIFIED", rc: 0, head_sha: head, receipt }, c.ref); // VERIFIED on its own base, not landed: held
        history(x, `VERIFIED on its own base but not landed: ${x.merge.why}; a fix part rebuilds it next round`); keep(wt, runId, c.mb);
        return null;
      }
      x.merge = { state: "merged", at, tree: m.tree }; landedSince = true;
      rememberWorkspaceHead(c.name ?? ".", m.head);
      Object.assign(x, { commands: cmds, checked_on: m.tree });
      rg.finishPart(c.dir, p!, x.id, { run_id: runId, verdict: "VERIFIED", rc: 0, head_sha: head, receipt }, c.ref);
      if (ws && cmds.length) x.checked_inputs = checkInputs(x);
      for (const lid of green) { const l = p!.rec.acceptance.find((a) => a.id === lid); if (l && l.state !== "dropped") { rg.proveLine(p!, lid, { part: x.id, receipt }); l.proven_on = spans(lid) ? null : { tree: m.tree, base: null }; } } // a line that needs other repositories is shown green only by the closing check, with them side by side // proven only by its check on the merged tree
      if (met.length && !green.length) d.out(`loki: program ${progId}: part ${x.id} landed but kept no proof script, so ${met.map((r) => r.id).join(", ")} ${met.length === 1 ? "is" : "are"} not proven on the merged tree and will end open\n`);
      rg.writeProgram(p!.path, p!.rec);
      history(x, `landed on ${c.branch}${c.name ? ` in ${c.name}` : ""} at ${m.head.slice(0, 12)} (checks green on the merged tree)`);
      const f = wt ? finishManaged(c.mb, wt, runId, { landed: c.ref }) : null; if (f && f.worktree !== "removed") d.out(`loki: program ${progId}: part ${x.id}: ${f.line}\n`);
      if (x.seals?.length && !p!.rec.oracle && !c.name) { try { rg.sealProgramOracle(o.repoDir, p!, { commit: head, files: x.seals, sealed_by: { part: x.id, receipt } }); d.out(`loki: program ${progId}: old-behaviour tests sealed by ${x.id}: ${x.seals.join(", ")}\n`); await oracleStrength(o.repoDir, p!, env, d); } catch (e) { if (e instanceof rg.ProgramWriteError) throw e; d.out(`loki: program ${progId}: the tests ${x.id} names could not be sealed (${(e as Error).message})\n`); } }
      return null;
    });
    // #968: keep collected code out of the task the verifier judges. A missing pack never stops an order.
    type PartIssue = { title: string; body: string; order_context?: string };
    const withPack = async (x: R.ProgramPart, lines: R.AcceptanceLine[], title: string, body: string, tree: string, envelope?: object): Promise<PartIssue> => {
      const issue: PartIssue = { title, body };
      // The repository map can include the workspace manifest and integration script.
      if (receiver) return issue;
      try {
        const needs = [...new Set(lines.flatMap((l) => l.needs ?? []))];
        const sources: PackSource[] = [{ name: ".", dir: home.intWt }, ...[...ctxs.values()].map((c) => ({ name: c.name!, dir: c.intWt }))].map((s) => (s.name === (x.repo ?? ".") ? { ...s, dir: tree } : s));
        const from = [...(x.inputs ?? []), ...x.depends_on.filter((dd) => !(x.inputs ?? []).some((i) => i.from === dd)).map((dd) => ({ from: dd, what: "what it built" }))];
        const inputs = from.map((i): PackInput => { const q = rg.findPart(p!.rec, i.from); return { ...i, contract: contractOf(p!.rec.plan?.technical, (i as R.OrderInput).interface), landed: q?.state === "done" ? q.result?.head_sha ?? null : null, files: q?.touched ?? [], hands_over: q?.hands_over ?? [], statement: q?.result?.receipt ?? null }; });
        const file = join(partsDir, `${x.id}.pack.json`);
        const made = await buildPack({ order: x, lines, inputs, sources: allowedSources({ ...x, inputs: from }, needs, (id) => rg.findPart(p!.rec, id)?.repo ?? ".", sources), judgeDir: jdir, repoDir: o.repoDir, file, env: judgeEnv });
        x.pack = { sha256: made.sha256, file: relPath(o.repoDir, file) };
        rg.writeProgram(p!.path, p!.rec);
        const text = packText(made.pack, made.sha256);
        if (!text) return issue;
        if (!validOrderContext(text, title, x.id)) say(`part ${x.id} starts without the context pack (invalid or too large)`);
        // Leave room for the Hub's attribution in the 16,000 character request. Never trim a goal line.
        else if (envelope && JSON.stringify({ ...envelope, issue: { ...issue, order_context: text } }).length > 15_500) say(`part ${x.id} starts without the context pack (too large for the Hub)`);
        else {
          issue.order_context = text;
          say(`part ${x.id} starts with a context pack (sha256 ${made.sha256.slice(0, 12)}: ${made.pack.inputs.length} hand-over${made.pack.inputs.length === 1 ? "" : "s"}, ${made.pack.code.reduce((n, c) => n + c.files.length, 0)} files, ${made.pack.facts.length} facts; chosen by ${made.pack.chosen_by === "model" ? "a model" : "the fallback rule"})`);
        }
      } catch (e) { if (e instanceof rg.ProgramWriteError) throw e; say(`part ${x.id} starts without a context pack (${(e as Error).message.split("\n")[0]})`); }
      return issue;
    };
    /** One attempt of one part: its own worktree and branch cut from the program tip, an ordinary run, the scope fence, then the integrator. */
    const attempt = async (x: R.ProgramPart): Promise<ProgramStopNote | null> => {
      const lines = (x.lines ?? []).map((l) => p!.rec.acceptance.find((a) => a.id === l)!).filter((l) => !!l && l.state !== "dropped");
      const title = `Part ${x.id}: ${x.title}`, base = lines.length ? `${x.slice}\n\nAcceptance criteria:\n${lines.map((l) => `- ${lineTag(l.id, l.text)}`).join("\n")}` : x.slice;
      const given = Object.fromEntries(lines.map((l) => [l.id, l.text]));
      const want = lines.map((l) => lineTag(l.id, l.text)), got = issueAcceptance(`${title}\n\n${base}`);
      if (lines.length && JSON.stringify(got) !== JSON.stringify(want)) { rg.finishPart(o.repoDir, p!, x.id, { run_id: null, verdict: `NOT RUN (its ${want.length} goal lines would reach the run as ${got.length}${got.length < want.length ? ": intake cut the list" : ""})`, rc: 1, head_sha: null, receipt: null }, progRef); return null; } // B3: word for word, or the part does not run
      if (hub) return remoteAttempt(x, (envelope) => withPack(x, lines, title, base, cOf(x).intWt, envelope), given); // fleet lane 5: where the attempt runs changes; nothing after it does
      const c = cOf(x), current = ownerWorkspace ? p!.rec.workspace_heads?.[c.name ?? "."] ?? "" : c.tipOf();
      if (ownerWorkspace && !current) return { part: x.id, kind: "wait", held: true, line: "the exact reviewed start commit is unavailable" };
      const runId = freshRunId(), wtPath = join(c.mb.record, "worktrees", runId);
      const tip = !ownerWorkspace && c === home && ws && o.noPr && saved?.no_pr && current && binding?.initial_home === current
        ? unstartedHomeBase(o.repoDir, p!.rec, current, integrationOf(c)) : current;
      if (tip !== current) {
        incoming.set(runId, { ref: `refs/heads/${p!.rec.base_branch}`, commit: tip });
        say(`part ${x.id} will check the new documentation on ${tip.slice(0, 12)} with its own change`);
      }
      Object.assign(x, { attempt: (x.attempt ?? 0) + 1, branch: `loki/${runId}`, base_sha: tip, merge: null, touched: [], given, pack: null });
      rg.startPart(p!, x.id, { run_id: runId, worktree: wtPath }); // before the spawn, so a kill finds the attempt again
      let wt: string;
      try { wt = c.wts.create(runId, tip); } catch (e) { rg.finishPart(c.dir, p!, x.id, { run_id: runId, verdict: `NOT RUN (its worktree could not be made: ${(e as Error).message.split("\n")[0]})`, rc: 1, head_sha: null, receipt: null }, c.ref); return null; }
      mkdirSync(partsDir, { recursive: true });
      const issue = await withPack(x, lines, title, base, wt), file = join(partsDir, `${x.id}.json`);
      const pause = (paused: ProgramStopNote): ProgramStopNote => {
        Object.assign(x, { state: "planned", started_at: null }); history(x, paused.line);
        rg.writeProgram(p!.path, p!.rec); keep(wt, runId, c.mb); return paused;
      };
      const paused = boundary(x.id);
      if (paused) return pause(paused);
      if (receiver && (!x.write_scope?.length || [...x.write_scope, ...(x.seals ?? [])].some(path => !primaryPath(path, wt))))
        return pause({ part: x.id, kind: "wait", held: true, line: "held: review the primary worktree write paths" });
      writeFileSync(file, JSON.stringify(issue, null, 2) + "\n");
      const controller = new AbortController(), signal = o.signal ? AbortSignal.any([o.signal, controller.signal]) : controller.signal;
      d.out(`loki: program ${progId}: part ${x.id} (attempt ${x.attempt}) starts on ${tip.slice(0, 12)} in ${wt}\n`);
      if (!assignmentCurrent()) return pause({ part: x.id, kind: "wait", held: true, line: assignmentHold });
      liveParts.set(x.id, { wt, runId, controller });
      let r: RunResult; const since = Date.now() - 1000;
      const partEnv = { ...c.childEnv };
      // Internal supervisor stamp, scoped to this assigned part only. The planner and integration environment never receive it.
      delete partEnv.LOKI_LOCAL_HUB_RUN_ORIGIN;
      if (linked?.assignment && d.localHubOriginItem && partEnv.LOKI_STARTED_BY === "queue:" + d.localHubOriginItem)
        partEnv.LOKI_LOCAL_HUB_RUN_ORIGIN = d.localHubOriginItem;
      try { r = await d.runner(x.slice, { pr: false, cwd: wt, signal, logName: `program-${key}-${x.id}-${x.attempt}`, env: { ...partEnv, ...(shares.has(x.id) ? { LOKI_PROGRAM_PART_LIMIT: String(shares.get(x.id)) } : {}), [PRESET_RUN_ENV]: runId, LOKI_E10_ISSUE_JSON: file } }); } catch (err) { r = { rc: 1, output: `runner threw: ${err instanceof Error ? err.message : String(err)}` }; }
      liveParts.delete(x.id);
      if (cap > 0 && (typeof r.costUsd !== "number" || !Number.isFinite(r.costUsd) || r.costUsd < 0 || r.partial)) freezeSpend(`part ${x.id} did not report a complete cost`);
      const allocation = shares.get(x.id);
      if (allocation && typeof r.costUsd === "number" && under(allocation, r.costUsd)) freezeSpend(`part ${x.id} exceeded its reserved share`);
      const st = (draining || signal.aborted ? boundary(x.id) : null) ?? await partStop(wt, r, since);
      if (st) { spend(x, r); Object.assign(x, { state: "planned", started_at: null }); history(x, st.line); rg.writeProgram(p!.path, p!.rec); keep(wt, runId, c.mb); return { part: x.id, ...st }; } // B2: not a result, not handed to the planner; its worktree is kept
      const runDir = join(wt, ".loki", "runs", runId), copy = copyRun(c.mb.record, runDir, runId);
      const receipt = copy ? join(c.mb.record, copy, "receipt.json") : existsSync(join(runDir, "receipt.json")) ? join(runDir, "receipt.json") : null;
      return settle(x, r, { runId, receipt, head: g(wt, ["rev-parse", "HEAD"]), tip, wt });
    };
    /** A finished attempt, local or remote, from here on the same: its verdict, the scope fence, then the one integrator. `wt` null: a remote attempt (no
     *  worktree here; its commits were fetched into this checkout). */
    const settle = (x: R.ProgramPart, r: RunResult, a: { runId: string; receipt: string | null; head: string; tip: string; wt: string | null }): Promise<ProgramStopNote | null> | null => {
      const { runId, receipt, head, tip, wt } = a, c = cOf(x);
      const off = r.verdict === "VERIFIED" && receipt ? notCounted(rg.readJson(resolve(o.repoDir, receipt))) : null; // judged again from the receipt before it lands: what the run said of itself is not enough
      if (off !== null) r = { ...r, rc: 6, verdict: `NOT_PROVEN (the run said VERIFIED; not counted: ${off})` };
      spend(x, r);
      if (cap > 0 && ws) {
        capLeft();
        if (p!.rec.cap_error || ledgerSum(ledger) === null) {
          Object.assign(x, { state: "planned", started_at: null });
          history(x, capReason()); rg.writeProgram(p!.path, p!.rec); keep(wt, runId, c.mb);
          return Promise.resolve({ part: x.id, kind: "cap", held: true, line: capReason() });
        }
      }
      d.out(`loki: program ${progId}: part ${x.id}: ${labelWords(r.verdict ?? `exit ${r.rc}`)}, cost ${typeof r.costUsd === "number" ? `$${r.costUsd.toFixed(2)}` : "not measured"}\n`);
      if (r.verdict !== "VERIFIED" || !receipt || !/^[0-9a-f]{40,64}$/.test(head)) { rg.finishPart(c.dir, p!, x.id, { run_id: runId, verdict: r.verdict ?? null, rc: r.rc, head_sha: head || null, receipt }, c.ref); if (wt) keep(wt, runId, c.mb); return null; } // held; its worktree stays for a look
      // -z and --no-renames: no name is quoted, and a move lists both its ends. A diff git cannot give holds the part: the fence never passes unread.
      try { x.touched = safeGit(wt ?? c.dir, ["diff", "--name-only", "-z", "--no-renames", `${tip}..${head}`, "--", ".", ...(receiver ? [] : [":(exclude).loki"])]).split("\0").filter(Boolean); }
      catch {
        Object.assign(x, { state: "held", result: { verdict: r.verdict, rc: r.rc, head_sha: head, receipt } });
        history(x, "held: what it changed could not be read from git, so its write scope was not checked"); rg.writeProgram(p!.path, p!.rec); if (wt) keep(wt, runId, c.mb);
        return Promise.resolve({ part: x.id, kind: "wait", held: true, line: "held: what the part changed could not be read from git" });
      }
      const outside = receiver || x.write_scope?.length
        ? x.touched.filter(t => !inScope(t, x.write_scope ?? []) || (receiver && !primaryPath(t, wt ?? c.dir))) : [];
      if (outside.length) { // the scope is a fence, not a promise: never merged; it runs again alone, behind the parts it could overlap
        x.merge = { state: "outside_scope", at: new Date().toISOString(), files: outside, why: `wrote outside its scope (${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ", ..." : ""})` };
        x.result = { verdict: r.verdict, rc: r.rc, head_sha: head, receipt };
        if (receiver) {
          x.state = "held";
          history(x, "held: unreviewed primary changes cannot widen the approved write scope");
          rg.writeProgram(p!.path, p!.rec);
          if (wt) keep(wt, runId, c.mb);
          return Promise.resolve({ part: x.id, kind: "wait", held: true, line: "held: review the unexpected primary changes" });
        }
        Object.assign(x, { state: "planned", write_scope: [], started_at: null }); history(x, `${x.merge.why}; not merged, it runs again alone`); rg.writeProgram(p!.path, p!.rec); if (wt) keep(wt, runId, c.mb);
        return null;
      }
      return integrate(x, head, receipt, runId, wt);
    };
    // Fleet lane 5: the attempt runs on a Hub worker. Intent is written first (attempt, key, branch, base, run id), then the base is pushed as the attempt
    // branch, then the item is enqueued under the deterministic key and its id written. A restart finds the item by that key (the Hub's enqueue is
    // idempotent on it too) instead of sending the part twice. The worker's completion message is never read for the label: the driver fetches the work
    // and its run folder from origin, verifies the receipt, and hands it to settle above, the same road a local part takes.
    const hubWait = (x: R.ProgramPart, line: string): ProgramStopNote => { history(x, line); rg.writeProgram(p!.path, p!.rec); return { part: x.id, kind: "wait", held: false, line }; }; // the part stays started: the next start adopts the same attempt
    const notRun = (x: R.ProgramPart, runId: string, why: string): null => { const w = landWhere(x); rg.finishPart(w.repoDir, p!, x.id, { run_id: runId, verdict: `NOT RUN (${why})`, rc: 1, head_sha: null, receipt: null }, w.target); history(x, `not run: ${why}`); return null; };
    const remoteAttempt = async (x: R.ProgramPart, makeIssue: (envelope: object) => Promise<PartIssue>, given: Record<string, string>): Promise<ProgramStopNote | null> => {
      const rm = p!.rec.remote!, call = hub!.call;
      const c = cOf(x), place = c.name ? places.get(c.name) ?? await remotePlace(c.dir) : { origin: rm.origin, repo: rm.repo }; // the part's own repository: everything below is read, pushed and fetched there
      if ("error" in place) return notRun(x, x.run_id ?? freshRunId(), `repository ${c.name}: ${place.error}`);
      if (c.name) places.set(c.name, place);
      type Item = { id: string; state: string; last_error: string | null; result: { cost_usd?: unknown } | null; held_reason?: string | null };
      let item: Item | null = null, adopt = x.state === "started" && !!x.remote && x.remote.attempt === x.attempt && !!x.run_id && !!x.base_sha && !!x.branch;
      if (adopt) {
        const l = await call("GET", `/v1/queue/items?${new URLSearchParams({ dedupe_key: x.remote!.key, limit: "1" })}`).catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
        if (l.status !== 200) return hubWait(x, `waiting for the Hub, which did not answer (${l.status === 0 ? "no answer" : `HTTP ${l.status}`}); run loki start to continue`);
        item = ((l.body.items as Item[] | undefined) ?? [])[0] ?? null;
        const busy = stillHeld(item); if (busy) return hubWait(x, `waiting: ${busy}; run loki start to continue after that`); // never a second attempt beside it
        if (item && (item.state === "cancelled" || item.state === "failed")) { history(x, `remote attempt ${x.attempt} ended ${item.state} on the Hub${item.last_error ? ` (${item.last_error})` : ""}; a new attempt is sent`); adopt = false; item = null; }
      }
      const left = capLeft();
      if (!item && left <= 0) return { part: x.id, kind: "cap", held: true, line: CAP_REACHED }; // asked again before each part is sent
      if (!adopt) {
        const n = (x.attempt ?? 0) + 1, nm = gi.attemptNames(key, x.id, n);
        Object.assign(x, { attempt: n, branch: nm.branch, base_sha: c.tipOf(), merge: null, touched: [], pack: null, remote: { key: nm.key, attempt: n, item: null, at: new Date().toISOString() } });
        rg.startPart(p!, x.id, { run_id: freshRunId(), worktree: null }); // intent on disk before anything is pushed or enqueued
      }
      const names = gi.attemptNames(key, x.id, x.attempt!), runId = x.run_id!, tip = x.base_sha!;
      if (!item) {
        const hs = await call("GET", "/v1/queue/settings").catch(() => ({ status: 0, body: {} as Record<string, unknown> })), halt = (hs.body.settings as { halted?: boolean; reason?: string | null } | undefined);
        if (hs.status === 200 && halt?.halted) return hubWait(x, `waiting: the Hub is halted${halt.reason ? ` (${halt.reason})` : ""}, so no part is sent to it; run loki start to continue after it resumes`);
        if (!(await gi.remoteTip(c.dir, place.origin, `refs/heads/${names.branch}`, env))) { // PUSH-SCAN: the tip can hold parts that ran on this machine and were never pushed. An attempt branch already on origin (the push by hand the line below asks for) sends nothing, so it is not scanned again
          const pr = await import("../engine10/stages/pr.ts"), inTip = (from: string, to: string): boolean => { try { safeGit(c.dir, ["merge-base", "--is-ancestor", from, to]); return true; } catch { return false; } };
          let from = ((): string => { try { return safeGit(c.dir, ["merge-base", `refs/heads/${baseOf(c.dir, c.st().base_branch)}`, tip]).trim(); } catch { return ""; } })();
          for (const q of p!.rec.waves.flatMap((w) => Object.values(w.parts))) if (q !== x && (q.repo ?? ".") === (x.repo ?? ".") && q.remote?.item && q.base_sha && (!from || inTip(from, q.base_sha)) && inTip(q.base_sha, tip)) from = q.base_sha; // a part the Hub took was cut from a commit that is on origin: only what came after it is new
          const scan = await pr.scanBeforePush({ repoDir: c.dir, base: from, ref: tip, branch: names.branch });
          if (scan.refusal) return hubWait(x, `waiting: ${(await import("../engine10/stages/seal.ts")).secretPushLine({ ...scan.refusal, command: `git push origin ${tip}:refs/heads/${names.branch}` })}; then run loki start to continue`);
          if (scan.note) process.stderr.write(pr.pushScanNoteLine(scan.note, names.branch));
        }
        const pushed = await gi.pushAttemptBase(c.dir, place.origin, tip, names.branch, env);
        if (!pushed.ok) return hubWait(x, `waiting: ${pushed.why}; run loki start to continue`);
        x.given = given; // what this item carries, written before it is sent: an attempt taken up again keeps the words and the pack its worker got
        const request = { origin: place.origin, branch: names.branch, base_sha: tip, run_id: runId, program: progId, part: x.id, attempt: x.attempt, change_id: `program-${key}`, provider: o.provider, ...partPin, slice: x.slice, ...(cap > 0 ? { budget: Math.max(0.01, left).toFixed(2) } : {}) };
        const issue = await makeIssue(request);
        const paused = boundary(x.id); if (paused) return paused;
        rg.writeProgram(p!.path, p!.rec);
        const e = await call("POST", "/v1/queue/items", { kind: "part", ref: names.key, dedupe_key: names.key, repo: place.repo, request: { ...request, issue } }).catch((er: unknown) => ({ status: 0, body: { error: er instanceof Error ? er.message : String(er) } as Record<string, unknown> }));
        if (e.status === 400 || e.status === 403 || e.status === 409) return notRun(x, runId, `the Hub refused the part (${String(e.body.error ?? `HTTP ${e.status}`)})`);
        if (e.status !== 200 && e.status !== 201) return hubWait(x, `waiting: the Hub did not take the part (${e.status === 0 ? String(e.body.error ?? "no answer") : `HTTP ${e.status}${e.body.error ? `: ${String(e.body.error)}` : ""}`}); run loki start to continue`);
        item = e.body.item as Item;
      }
      if (x.remote!.item !== item.id) { x.remote!.item = item.id; rg.writeProgram(p!.path, p!.rec); }
      d.out(`loki: program ${progId}: part ${x.id} (attempt ${x.attempt}) is on the Hub as ${item.id}, branch ${names.branch} from ${tip.slice(0, 12)}\n`);
      if (c.name) { x.note = `part ${x.id} changes ${place.repo}: it is on the Hub for a runner that holds ${place.repo}`; d.out(`loki: program ${progId}: ${x.note}\n`); rg.writeProgram(p!.path, p!.rec); }
      remoteLive.set(x.id, item.id);
      let heldSaid: string | null = null;
      try {
        while (item.state === "queued" || item.state === "leased") {
          const heldWhy: string | null = item.state === "queued" ? item.held_reason ?? null : null;
          if (heldWhy && heldWhy !== heldSaid) { // no worker takes a held item, so the person is told rather than left waiting in silence
            const line = `its Hub item ${item.id} is held for a person: ${heldWhy.replace(/\.$/, "")}. Release or cancel it in the Hub`;
            history(x, line); d.out(`loki: program ${progId}: part ${x.id}: ${line}\n`); rg.writeProgram(p!.path, p!.rec);
          }
          heldSaid = heldWhy;
          const bn = boundary(x.id);
          if (bn && bn.kind === "cancel" && c.name) x.note = null;
          if (bn) { const why = bn.kind === "cancel" ? await cancelPart(hub!, x, item.id) : null; history(x, bn.kind === "cancel" ? why ?? `its Hub item ${item.id} was cancelled: the program was stopped` : `its Hub item ${item.id} stays on the Hub while the program is held`); rg.writeProgram(p!.path, p!.rec); return bn; }
          await new Promise((res) => setTimeout(res, pollMs));
          const r = await call("GET", `/v1/queue/items/${encodeURIComponent(item.id)}`).catch(() => null);
          if (r?.status === 200) item = r.body.item as Item; else if (r?.status === 404) item = { ...item, state: "failed", last_error: "the item is gone from the Hub" };
        }
      } finally { remoteLive.delete(x.id); }
      if (c.name) x.note = null; // it came back or ended, so "on the Hub" no longer describes it
      chargeRemote(runId, item.result?.cost_usd);
      if (item.state === "cancelled") { const bn = boundary(x.id); if (bn) return bn; } // cancelled by this stop: not an attempt that failed
      if (item.state !== "done") return notRun(x, runId, `the remote attempt ended ${item.state} on the Hub${item.last_error ? `: ${item.last_error}` : ""}`);
      const fa = await gi.fetchAttempt(c.dir, place.origin, names, runId, join(c.mb.record, "remote", runId), env, withheldKey(hubToken(env, hub!.url), runId));
      if ("why" in fa) return notRun(x, runId, fa.why);
      const receipt = join(fa.runDir, "receipt.json"), reg = await registeredKeys(), v = await verifyRemote(receipt, reg.keys ? { trustedKids: reg.keys } : {});
      let rj: Record<string, unknown> = {}; try { rj = JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>; } catch { /* no readable receipt: not VERIFIED below */ }
      const said = (await import("../features/receipt_dsse.ts")).outcomeOf(rj), wrongRun = typeof rj["run_id"] === "string" && rj["run_id"] !== runId;
      const kid = receiptKid(rj), who = reg.hub.find((k) => k.kid === kid) ?? null, runnerLine = who ? `runner ${who.name} (${who.id}), its key ${who.state} on the Hub` : "no runner on the Hub reported this key";
      if (v.verdict === "UNCHECKED" && /signed by a key that is not registered|^no key for kid /.test(v.reasons[0] ?? "")) { // a person must vouch for the key; the attempt is kept and lands on the next start once it is trusted
        const line = `held: part ${x.id} was signed by a key that is not registered (kid ${kid ?? "unknown"}; ${runnerLine}). Trust it with: loki control runners trust ${who?.id ?? "<runner id>"} ${kid ?? "<kid>"} (or list it in loki.yaml receipts.trusted_keys), then run loki start to land it`;
        history(x, line); rg.writeProgram(p!.path, p!.rec); return { part: x.id, kind: "wait", held: true, line };
      }
      if (v.verdict === "VERIFIED" && kid) x.signed_by = { kid, runner: who?.id ?? null }; // the key that vouched for this landing, kept after any later revocation
      const verdict = v.verdict !== "VERIFIED" ? `${said} (receipt ${v.verdict}${v.reasons[0] ? `: ${v.reasons[0]}` : ""}; not counted)` : wrongRun ? `${said} (the receipt names run ${String(rj["run_id"])}, not ${runId}; not counted)` : said;
      const cost = typeof item.result?.cost_usd === "number" ? item.result.cost_usd : undefined; // the worker's measure of what it spent; never part of the label
      const partial = cost === undefined && v.verdict === "VERIFIED" && !wrongRun ? receiptDollars(rj["cost"]).partial : null;
      const rr: RunResult = { rc: verdict === "VERIFIED" ? 0 : 1, output: "", verdict, runId,
        ...(cost !== undefined ? { costUsd: cost } : {}), ...(partial ? { partial } : {}) };
      const st = await partStop(join(c.mb.record, "remote", runId), rr, 0);
      if (st) { spend(x, rr); Object.assign(x, { state: "planned", started_at: null }); history(x, st.line); rg.writeProgram(p!.path, p!.rec); return { part: x.id, ...st }; }
      return settle(x, rr, { runId, receipt: existsSync(receipt) ? receipt : null, head: fa.head, tip, wt: null });
    };
    /** One round: every unfinished part, side by side where scopes are disjoint and no dependency joins them, up to `par` at a time. */
    const runRound = async (wave: R.RecordWave): Promise<ProgramStopNote | null> => {
      const running = new Map<string, Promise<string>>(), errors: unknown[] = [];
      let stopNote: ProgramStopNote | null = null;
      const live = (): R.ProgramPart[] => [...running.keys()].map((id) => wave.parts[id]!);
      // Only a declared workspace pins names to distinct checkouts. A contract step shares its member's files.
      const member = (x: R.ProgramPart): string => co.contractOf(x.repo ?? ".") ?? x.repo ?? ".";
      for (;;) {
        const todo = Object.values(wave.parts).filter((x) => !x.closing && (x.state === "planned" || x.state === "started") && !running.has(x.id));
        // Git integration can run synchronously. Deliver a pending terminal signal before
        // reserving any more work, so an interrupted wave need not start an unpriced run.
        if (todo.length) await new Promise<void>(resolve => setTimeout(resolve, 0));
        for (const x of todo) {
          if (stopNote || errors.length || running.size >= Math.max(1, hub && cap > 0 ? 1 : par)) break; // runners share no ledger, so under a cost limit their parts go one after another
          const waits = [...new Set([...x.depends_on, ...(x.inputs ?? []).map((i) => i.from)])].filter((dd) => {
            const y = rg.findPart(p!.rec, dd);
            return y?.state !== "done" || y.withdrawn || y.superseded_by;
          });
          if (waits.some((dd) => { const y = rg.findPart(p!.rec, dd); return !y || y.withdrawn || y.superseded_by || y.state === "held" || y.state === "lost" || !wave.parts[dd]; })) { Object.assign(x, { state: "held", note: `waits on ${waits.join(", ")}, which did not land` }); rg.writeProgram(p!.path, p!.rec); continue; }
          if (waits.length) continue; // a dependency is still running or planned
          if (live().some((y) => (!ws || member(x) === member(y)) && scopesOverlap(x.write_scope ?? [], y.write_scope ?? []))) continue;
          checkWorkspace();
          const bn = boundary(x.id); if (bn) { stopNote = bn; if (bn.kind === "cancel") await stopParts(); break; }
          if (x.repo && x.repo !== ".") {
            const approved = p!.rec.workspace_approval;
            if (ownerWorkspace && !approved?.members.some(member => member.alias === x.repo) &&
                !(x.phase === "contract" && approved?.transitions?.some(item => item.alias === x.repo))) {
              stopNote = { part: x.id, kind: "wait", held: true, line: "held: this order is outside the reviewed workspace members" };
              break;
            }
            const cx = await ctxOf(x.repo);
            if (stopNote || errors.length) break; // a sibling finished while the checkout was opening
            const after = boundary(x.id); if (after) { stopNote = after; if (after.kind === "cancel") await stopParts(); break; }
            if ("question" in cx) { history(x, `held: ${cx.question}`); rg.writeProgram(p!.path, p!.rec); stopNote = { part: x.id, kind: "wait", held: true, line: `held: ${cx.question}` }; break; }
          }
          if (cap > 0) {
            const left = capLeft();
            if (left <= 0) { stopNote = { part: x.id, kind: "cap", held: true, line: capReason() }; break; }
            if (!hub) {
              // Reserve for a single worker too. It must stop at the next boundary if a price is missing.
              const available = left - [...shares.values()].reduce((a, b) => a + b, 0);
              if (!(available > 0)) break;
              shares.set(x.id, available / Math.min(par - running.size, todo.length - todo.indexOf(x)));
            }
          }
          // Latch the first stop immediately. A sibling can settle in the same turn,
          // before the scheduler sees the winner of Promise.race. Only this loop
          // consumes completions and releases their slots and reservations.
          activeAttempts.add(x.id);
          running.set(x.id, attempt(x).finally(() => { activeAttempts.delete(x.id); }).then(
            (note) => { if (note && !stopNote) stopNote = note; return x.id; },
            (error: unknown) => { errors.push(error); return x.id; },
          ));
          peak = Math.max(peak, running.size);
        }
        if (!running.size) break;
        const id = await Promise.race(running.values());
        running.delete(id); shares.delete(id);
      }
      if (errors.length) throw errors[0]; // let all in-flight work settle before unlocking the program
      return stopNote;
    };
    const draft = draftExamples(goal);
    // A stored digest is evidence only. Each driver needs its own explicit review.
    let reviewed: string | undefined;
    const reviewMatches = (rec: R.ProgramRecord): boolean =>
      !!reviewed && rec.examples?.approved_sha256 === reviewed && exampleHash(rec) === reviewed &&
      isDeepStrictEqual(rec.examples.checks, draft);
    const wanted = (): string | undefined => {
      if (draining) return "stopped";
      if (o.signal?.aborted) { if (p!.rec.wanted !== "stopped") wantedNow("stopped", "stopped by the caller"); return "stopped"; }
      const disk = rg.readProgram(o.repoDir, goal)?.rec;
      if (draft && disk?.wanted !== "stopped" && (!disk || !reviewMatches(disk) || !reviewMatches(p!.rec))) {
        if (disk && !reviewMatches(disk)) p!.rec.examples = disk.examples;
        if (p!.rec.examples) { p!.rec.examples.approved_sha256 = null; delete p!.rec.examples.approval_source; }
        wantedNow("held", "customer examples require review");
        return "held";
      }
      if (disk) Object.assign(p!.rec, { wanted: disk.wanted, stop_reason: disk.stop_reason, resumes_without_progress: disk.resumes_without_progress });
      return p!.rec.wanted;
    };
    const boundary = (id: string): ProgramStopNote | null => {
      const w = wanted();
      if (w === "stopped") return { part: id, kind: "cancel", held: false, line: p!.rec.stop_reason ?? "stopped" };
      if (w === "held") return { part: id, kind: "wait", held: true, line: `held: ${p!.rec.stop_reason ?? "it waits for a person"}` };
      if (!assignmentCurrent()) return { part: id, kind: "wait", held: true, line: assignmentHold };
      const scopeHold = workspaceHeadHold();
      if (scopeHold) return { part: id, kind: "wait", held: true, line: `held: ${scopeHold}` };
      const agreement = rg.bindExecutionOutcome(p!);
      return agreement ? { part: id, kind: "wait", held: true, line: `held: ${agreement}` } : null;
    }; // re-read before dispatch and before each merge
    /** A usage limit is the provider's wait, not an end: the driver waits to the reset it named (else looks again every few minutes) and goes on with the same
     *  round. A stop or a hold written meanwhile ends the wait; the loop reads it next. */
    const waitUsage = async (u: { resets: string | null }): Promise<void> => {
      const at = u.resets ? Date.parse(u.resets) : NaN, ms = Number.isFinite(at) && at > Date.now() ? at - Date.now() + USAGE_RESET_SLACK_MS : 300_000;
      say(`the provider's usage limit was reached; the goal waits ${u.resets ? `until it resets (${u.resets})` : "and tries again in 5 minutes"} and goes on by itself`);
      for (let left = ms; left > 0 && wanted() === "running" && assignmentCurrent(); left -= USAGE_POLL_MS) await sleep(Math.min(left, USAGE_POLL_MS));
    };
    let shownBefore: R.GoalPlan["shown"] = null; // the plan is put before a person once, also when their change made Loki plan again
    for (;;) {
      p = rg.readProgram(o.repoDir, goal) ?? p; // answers `loki answer` wrote to the record on disk reach this round
      if (!isDeepStrictEqual(linked, p.rec.hub_request)) throw new rg.ProgramWriteError("the local Hub request changed during execution");
      if (p.rec.wanted === "stopped") { stopped = p.rec.stop_reason ?? "stopped by loki control stop"; break; }
      if (outsideLink(p.rec)) return hold(scopeAdvice);
      if (receiver && p.rec.waves.some(w => Object.values(w.parts).some(x => x.merge?.state === "outside_scope")))
        return hold("review the unexpected primary changes before starting a new assignment");
      if (!assignmentCurrent()) return hold(assignmentHold);
      if (ownerWorkspace && p.rec.workspace_approval) {
        if (!writers && workspaceChange() === "base") {
          const shown = await showPlan(null, true);
          if (typeof shown === "number") return shown;
          return hold("review the updated workspace revisions and approve the current plan in Hub");
        }
        const why = workspaceHeadHold();
        if (why) return hold(why);
      }
      const before0 = frozenProblem(p.rec); // read before their changes are carried out, which freezes the lines again
      if (before0) throw new Error(before0);
      hear(); // #966: what a person said about the lines since the last round
      takeSigned();
      if (linked && p.rec.agreement && rg.hubPlanApproved(p.rec)) p.rec.agreement = ag.hubApproved(p.rec.agreement);
      if (p.rec.wanted === "held") { d.out(`loki: program ${progId} is held: ${p.rec.stop_reason ?? "it waits for a person"}. The record ${relPath(o.repoDir, p.path)} is kept; run loki start there yourself to continue.\n`); return EXIT_WAIT; }
      if (draft && !reviewMatches(p.rec)) {
        const base = g(o.repoDir, ["rev-parse", "--verify", `refs/heads/${p.rec.base_branch}^{commit}`]);
        const script = base && ws?.config.integration?.command === "sh examples.sh"
          ? pinnedScript(o.repoDir, { base, head: base }, "examples.sh") : null;
        p.rec.examples = { checks: draft, script_sha256: script, approved_sha256: null };
        rg.writeProgram(p.path, p.rec);
        if (!draft.length || p.rec.goal !== goal || !p.rec.frozen) return hold("provide distinct customer scenarios and expected results");
        if (!script) return hold("customer examples require a workspace with integration.command set to sh examples.sh and a tracked examples.sh on the base branch");
        const hash = exampleHash(p.rec);
        const prompt = `Review customer examples separately from the plan. Check examples.sh at ${base} (sha256 ${script}). It must print one compact JSON array of [scenario, actual result] pairs in this order.\n${JSON.stringify(draft, null, 2)}\nType approve ${hash} to pin these checks.\n> `;
        const pin = env.LOKI_APPROVED_EXAMPLES_SHA256;
        if (pin !== undefined) {
          if (pin !== hash) return hold("the customer examples differ from the reviewed digest");
        } else {
          if (!askPerson) { d.out(prompt); return hold("customer examples need terminal review or a matching LOKI_APPROVED_EXAMPLES_SHA256 from the supervisor"); }
          if (await askPerson(prompt) !== `approve ${hash}`) return hold("customer examples were not approved");
        }
        const disk = rg.readProgram(o.repoDir, goal)?.rec;
        if (!disk || disk.wanted !== "running" || o.signal?.aborted) return EXIT_WAIT;
        if (exampleHash(disk) !== hash || !isDeepStrictEqual(disk.examples, p.rec.examples))
          return hold("customer examples changed during review");
        reviewed = p.rec.examples.approved_sha256 = hash;
        p.rec.examples.approval_source = pin === undefined ? "terminal" : "supervisor";
        rg.writeProgram(p.path, p.rec);
      }
      rg.recoverProgram(o.repoDir, p, progRef, p.rec.repos ? landWhere : undefined); // a part whose commit left its program branch is lost and its lines reopen
      if (capLeft() <= 0) { stopped = capReason(); break; }
      const last = p.rec.waves.at(-1);
      for (const x of Object.values(last?.parts ?? {})) if (x.closing && (x.state === "planned" || x.state === "started")) Object.assign(x, { state: "held", note: "the closing check was interrupted; the planner is asked again" }); // never run as a part
      const resume = last ? Object.values(last.parts).filter((x) => x.state === "planned" || x.state === "started") : [];
      const unlanded = p.rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => x.state === "held" && !x.superseded_by && (x.merge?.state === "conflict" || x.merge?.state === "red"));
      let wave: R.RecordWave, before: R.ProgramRecord;
      if (!linked && last && resume.length && last.n === 1 && p.rec.plan && !p.rec.plan.shown && resume.every((x) => !x.attempt)) { // the plan was made and nobody has seen it: the process ended first, or they left it unanswered
        const shown = await showPlan(null);
        if (typeof shown === "number") return shown;
        shownBefore = p.rec.plan.shown;
        if (shown === "again") planAgain();
        continue;
      }
      if (last && resume.length) { wave = last; before = structuredClone(p.rec); d.out(`loki: program ${progId}: continuing round ${wave.n} (${resume.map((x) => x.id).join(", ")})\n`); }
      else if (unlanded.length) { // a part VERIFIED on its own base that could not land: a fix part rebuilds it on the program tip, carrying its lines (no planner call)
        const n = p.rec.waves.length + 1, used = new Set(p.rec.waves.flatMap((w) => Object.keys(w.parts)));
        before = structuredClone(p.rec);
        const atFault = (u: R.ProgramPart): R.ProgramPart | null => (u.merge?.fault?.order ? rg.findPart(p!.rec, u.merge.fault.order) : null);
        const blame = (u: R.ProgramPart): string => { const f = u.merge?.fault, q = atFault(u); return !f || f.by === "rule" ? "" : f.cause === "other" && q ? `\nThe cause was judged to be part ${q.id} (${q.title}), which already landed: ${f.reason} Repair it here, in the files it changed (${(q.touched ?? []).join(", ") || "see its commit"}), together with this part.` : f.cause === "together" && q ? `\nThe cause was judged to be between this part and part ${q.id} (${q.title}), which already landed: ${f.reason} Make both sides of that interface agree.` : `\nThe cause was judged to be in this part: ${f.reason}`; };
        const specs = unlanded.map((u) => {
          let id = `fix-${u.id}`; for (let k = 2; used.has(id); k++) id = `fix-${u.id}-${k}`; used.add(id);
          const lw = landWhere(u), c = u.merge?.state === "conflict" && u.branch ? fu.conflictInfo(lw.repoDir, lw.target, `refs/heads/${u.branch}`) : null;
          return { u, id, slice: `${u.slice}\n\nAn earlier attempt of part ${u.id} was VERIFIED on its own base but could not land on the program branch: ${u.merge?.why ?? "unknown"}.${c && c.files.length ? `\nConflicted files: ${c.files.join(", ")}\n${c.hunks}` : ""}${blame(u)}\nBuild this part again on the current program branch, keeping what the other parts already landed, so that it lands.`, files: [...(c?.files ?? []), ...(atFault(u)?.touched ?? [])] };
        });
        const replacements = new Map(specs.map((s) => [s.u.id, s.id]));
        const replacedId = (id: string) => replacements.get(id) ?? id;
        wave = rg.addProgramWave(p, specs.map((s) => ({ id: s.id, title: `Rebuild ${s.u.title}`, slice: s.slice, depends_on: s.u.depends_on.map(replacedId) })));
        for (const s of specs) { Object.assign(wave.parts[s.id]!, { lines: [...(s.u.lines ?? [])], write_scope: (s.u.write_scope ?? []).length ? [...new Set([...s.u.write_scope!, ...s.files])] : [], fix_of: s.u.id, inputs: (s.u.inputs ?? []).map((i) => ({ ...i, from: replacedId(i.from) })), hands_over: s.u.hands_over ?? [], ...(s.u.repo ? { repo: s.u.repo } : {}), ...(s.u.phase ? { phase: s.u.phase } : {}), ...(s.u.step ? { step: s.u.step, flag: s.u.flag } : {}) }); s.u.superseded_by = s.id; }
        rg.writeProgram(p.path, p.rec);
        d.out(`loki: program ${progId}: round ${n}: fix parts ${specs.map((s) => s.id).join(", ")} (parts that did not land)\n`);
      } else {
        const n = p.rec.waves.length + 1;
        if (rg.takeSteer(o.repoDir, p, n, env) !== null) {
          d.out(`loki: program ${progId}: operator direction recorded for round ${n}\n`);
          if (hear()) continue; // a direction can change a line too, and the round about to be planned has to see it
        }
        const first = n === 1, open = goalLines(p.rec).filter((l) => l.state === "open" && !l.drop);
        let depth = p.rec.plan?.depth ?? null;
        const writable = receiver ? [] : known();
        if (first && !depth) {
          const judged = await heldJudging(() => planDepth({ repoDir: o.repoDir, runDir: jdir, goal, lines: goalLines(p!.rec), job: p!.rec.reading?.job ?? null, repos: writable.map((r) => r.name), files: g(o.repoDir, ["ls-files"]).split("\n").filter(Boolean).length }, judgeEnv));
          if ("stop" in judged) return hold(judged.stop);
          depth = judged.got;
          say(`plan depth: ${depth.level} (${depth.reason})`);
        }
        say(`planning round ${n}; a model reads the repository${first ? " and writes the product plan, the technical plan and the work orders" : " and what the last round left open"}, which can take several minutes`);
        const calls = writable.length ? await co.programCalls(o.repoDir, writable, env).catch((): Edge[] => co.unavailableCalls(writable)) : [];
        // A call that would fail before any work is not the program's doing: only the read of the finished trees may hold for one.
        const planned = calls.filter((e) => e.kind !== "workflow_break");
        if (writable.length) p.rec.calls = co.replanCalls(p.rec.calls ?? [], planned, !!ws);
        if (!assignmentCurrent()) return hold(assignmentHold);
        const past = pastRecord([{ name: ".", path: o.repoDir }, ...writable], goal, userEnv);
        if (past.block) say(`the planner is given ${past.lessons} lesson(s) and ${past.incidents} recorded incident(s)${past.unavailable.length ? `. ${past.unavailable.join(" ")}` : ""}`);
        const plan = await d.plan({ repoDir: o.repoDir, lokiDir, provider: o.provider, goal: { number: 0, title: oneLineText(goal), body: goal, labels: [] }, env: userEnv,
          program: { wave: n, ...(past.block ? { past: past.block } : {}), ...(src ? { sources: sourcesText(src) } : {}), ...(receiver ? { recordPath: null, primaryContext: JSON.stringify({
              lines: goalLines(p.rec).map(({ id, text, state, drop }) => ({ id, text, state, proposed_drop: drop?.reason })),
              product: p.rec.plan?.product, technical: p.rec.plan?.technical,
              orders: p.rec.waves.flatMap(w => Object.values(w.parts).filter(x => !x.closing && !x.withdrawn)
                .map(({ id, title, state, lines, superseded_by }) => ({ id, title, state, lines, superseded_by }))),
            }) } : { recordPath: p.path }), first, ...(depth ? { depth: depth.level } : {}), ...((): { chosen?: R.PlanAlternative } => { const a = p!.rec.alternatives?.find((x) => x.id === p!.rec.alternative?.id); return a ? { chosen: a } : {}; })(), known: goalLines(p.rec).filter((l) => l.state !== "dropped").map((l) => l.id), open: open.map((l) => l.id),
            earlier: p.rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => !x.closing && !x.withdrawn).map((x) => ({ id: x.id, repo: co.contractOf(x.repo ?? ".") ?? x.repo ?? ".", landed: x.state === "done" && !x.superseded_by })), technical: p.rec.plan?.technical ?? null,
            ...(p.rec.oracle ? { mustKeepGreen: p.rec.oracle.files.map((f) => f.path) } : {}), ...(writable.length ? { repos: writable, order: co.orderBrief(calls, [{ name: ".", path: o.repoDir }, ...writable].map((r) => ({ repo: r.name, owners: ownersOf(r.path).map((w) => w.owner) })).filter((r) => r.owners.length > 0)) } : {}), ...(receiver ? {} : { steps: co.stepBrief(goal) }) },
          onWait: say,
          remaining: cap > 0 ? capLeft : undefined,
          onCost: (usd) => {
            p!.rec.plan_usd = [...(p!.rec.plan_usd ?? []), usd];
            if (cap > 0) {
              if (usd === null || !Number.isFinite(usd) || usd < 0) freezeSpend("the planner did not report a complete cost");
              else try { writeFileSync(ledger, JSON.stringify({ pid: process.pid, usd }) + "\n", { flag: "a" }); }
              catch { freezeSpend("the planner's cost could not be recorded"); }
            }
          } });
        rg.writeProgram(p.path, p.rec);
        if (!assignmentCurrent()) return hold(assignmentHold);
        if (capLeft() <= 0) return hold(capReason());
        if (plan.kind === "not_now") { // never a whole-goal run, and not a round without progress
          wantedNow(plan.cause === "auth" ? "held" : plan.cause === "stopped" ? "stopped" : "running", plan.cause === "auth" ? "waiting for login" : plan.cause === "stopped" ? "cancelled" : null);
          d.out(`loki: program ${progId} is ${plan.cause === "auth" ? "waiting for login" : plan.cause === "stopped" ? "stopped" : "waiting"}: ${plan.line}${plan.resets ? ` (resets ${plan.resets})` : ""}. The record ${relPath(o.repoDir, p.path)} is kept; run loki start to continue.\n`);
          return EXIT_WAIT;
        }
        if (hear()) { say("a line of the goal was changed while this round was planned; it is planned again"); continue; }
        if ((singleLinked || (delegated && !writers)) && plan.kind === "wave") {
          let orders = plan.orders;
          if (receiver && ws) {
            try { orders = workspaceOrders(ws, orders); } catch { return hold(receiverHold); }
            if (orders.some(order => !order.files.length || order.files_dropped ||
                [...order.files, ...(order.seals ?? [])].some(path => !primaryPath(path))))
              return hold("each paired order requires explicit write paths inside the primary checkout");
          }
          if (orders.some(order => (order.repo && order.repo !== ".") ||
              order.needs?.some(repo => repo !== ".") || order.phase === "contract")) return hold(scopeAdvice);
        }
        if (writers && ws && plan.kind === "wave") {
          const aliases = new Set([".", ...ws.repos.map(member => member.name)]);
          let orders: ReturnType<typeof workspaceOrders>;
          try { orders = workspaceOrders(ws, plan.orders); }
          catch { return hold(writerHold); }
          if (orders.some(order => !aliases.has(order.repo ?? ".") ||
              order.needs?.some(repo => !aliases.has(repo)) || order.phase === "contract")) return hold(writerHold);
        }
        if (plan.kind === "wave") for (const f of untracedOrders(plan.orders, goalLines(p.rec).filter((l) => l.state !== "dropped").map((l) => l.id))) say(f.say);
        if (n === 1 && plan.inventory?.length && !p.rec.inventory) {
          try { const inv = rg.measureInventory(o.repoDir, p, plan.inventory); rg.addAcceptance(p, 0, p.rec.acceptance.map((l) => ({ text: l.text, covers: coversOf(inv.files, l.text) }))); }
          catch (e) { if (e instanceof rg.ProgramWriteError) throw e; d.out(`loki: program ${progId}: the inventory could not be measured (${(e as Error).message})\n`); }
        }
        const files = p.rec.inventory?.files ?? [];
        const seen = p.rec.plan?.shown ?? shownBefore;
        if (first && plan.product && plan.technical && depth) p.rec.plan = { at: rg.nowIso(), depth, product: plan.product, technical: plan.technical, sha256: sha256(JSON.stringify([plan.product, plan.technical])), shown: null };
        else if (plan.technical && p.rec.plan) p.rec.plan = { ...p.rec.plan, technical: plan.technical, sha256: sha256(JSON.stringify([p.rec.plan.product, plan.technical])) }; // an interface changed in a later round
        if (first && plan.kind === "wave" && !p.rec.alternative) { // offered again with each new first plan until a person picks
          if (plan.alternatives?.length) p.rec.alternatives = plan.alternatives;
          else delete p.rec.alternatives;
        }
        for (const x of plan.exclude ?? []) { try { rg.excludeFromInventory(p, x.file, x.reason); } catch (e) { if (e instanceof rg.ProgramWriteError) throw e; d.out(`loki: program ${progId}: exclude ${x.file} not applied (${(e as Error).message})\n`); } }
        for (const x of plan.dropped) { const l = p.rec.acceptance.find((a) => a.id === x.line); if (l && l.state === "open") { rg.proposeDrop(p, x.line, x.reason, n); say(`Loki proposes to drop ${l.id} (${oneLineText(l.text)}): ${x.reason}. It stays open until you agree`); ask(p, { kind: "drop", lines: [l.id], text: `drop ${l.id} (${oneLineText(l.text)})? ${x.reason}. To agree: loki answer --text "accept drop ${l.id}". To keep it: loki answer --text "keep ${l.id}"` }); } else if (!l) d.out(`loki: program ${progId}: the planner dropped ${x.line}, which is not a goal line\n`); }
        before = structuredClone(p.rec); // the progress snapshot: goal lines are in it; lines a part adds below count from the next round
        if (plan.kind === "complete" && waitingDrops(p.rec).length) { // #966: nothing is left to build but a line only a person can let go
          const wait = waitingDrops(p.rec);
          if (!askPerson) return hold(`it waits for your word on ${wait.map((l) => `${l.id} (${oneLineText(l.text)}): Loki proposes to drop it, because ${l.drop!.reason}`).join("; ")}. To agree: loki answer --text "accept drop ${wait[0]!.id}"; to keep it: loki answer --text "keep ${wait[0]!.id}"; then run loki start`);
          for (const l of wait) {
            const yes = /^y(es)?$/i.test((await askPerson(`Loki proposes to drop ${l.id} (${l.text}): ${l.drop!.reason}\nDo you agree? [y/N] `)).trim());
            for (const t of applyChanges(p, [{ kind: yes ? "accept" : "keep", id: l.id }], "the person at the terminal").said) say(t);
          }
          const heard = applyAnswers(p);
          if (heard.agreement_hold) return hold(heard.agreement_hold);
          if (goalLines(p.rec).some((l) => l.state === "open")) continue; // a line that stays needs an order
        }
        if (plan.kind === "complete") {
          if (linked && !rg.hubPlanApproved(p.rec)) {
            const shown = await showPlan(null);
            if (typeof shown === "number") return shown;
            if (shown === "again") continue;
          }
          // Item 6: the current target base is merged into the program branch first, then the closing check runs on that exact tree. Fleet lane 10: in
          // every repository the program changes, each on its own branch; a base that does not merge in any of them is a fix part in that repository.
          const all: Ctx[] = [home];
          for (const nm of Object.keys(p.rec.repos ?? {})) { const cx0 = await ctxOf(nm); if ("question" in cx0) { const r0 = await stopFor({ part: nm, kind: "wait", held: true, line: `held: ${cx0.question}` }); if (r0 !== null) return r0; } else all.push(cx0); }
          { const bn = boundary("base"); if (bn) { const r0 = await stopFor(bn); if (r0 !== null) return r0; if (stopped) break; } } // re-read before merging the target base
          const bases = new Map<Ctx, string>(), fixes: { c: Ctx; id: string; base: string; tip: string; why: string; files: string[] }[] = [];
          for (const c of all) {
            const bb = c.st().base_branch ?? null, baseTip = bb ? g(c.dir, ["rev-parse", "--verify", "-q", `refs/heads/${bb}^{commit}`]) : ""; bases.set(c, baseTip);
            if (!baseTip || safeGitSpawnOk(c.dir, ["merge-base", "--is-ancestor", baseTip, c.ref])) continue;
            const approvedTip = ownerWorkspace ? p.rec.workspace_heads?.[c.name ?? "."] : c.tipOf();
            if (!approvedTip || workspaceHeadHold()) return hold("the reviewed workspace moved before base integration");
            const source = workspaceBasePin(c);
            if (ownerWorkspace && source?.commit !== baseTip) return hold("the reviewed base moved before integration");
            const m = await serial(() => gi.mergeOnePart({ wt: integrationOf(c), ref: c.ref, expectOld: approvedTip, commit: baseTip, source, message: `loki program ${key}: merge ${bb} (${baseTip.slice(0, 12)})`, ident: c.identArgs, checks: async () => ({ ok: assignmentCurrent() && !workspaceHeadHold() && (!ownerWorkspace || !rg.bindExecutionOutcome(p!)) }) }));
            if (!assignmentCurrent()) return hold(assignmentHold);
            if (m.kind === "lost_race") throw new Error(`the program branch${c.name ? ` in ${c.name}` : ""} moved under this driver (it is now ${m.tip.slice(0, 12)}); another driver changed it`);
            if (m.kind !== "merged") fixes.push({ c, id: c.name ? `base-${n}-${c.name.replace(/[^A-Za-z0-9_.-]/g, "-")}` : `base-${n}`, base: bb!, tip: baseTip, why: m.kind === "conflict" ? "" : m.why, files: m.kind === "conflict" ? m.files : [] });
            else {
              rememberWorkspaceHead(c.name ?? ".", m.head);
              if (ownerWorkspace) rg.writeProgram(p.path, p.rec);
              d.out(`loki: program ${progId}: merged ${bb} (${baseTip.slice(0, 12)}) into the program branch${c.name ? ` in ${c.name}` : ""}\n`);
            }
          }
          if (fixes.length) { // the target base does not merge: a fix part merges it next round; nothing is labelled on a tree that lacks it
            wave = rg.addProgramWave(p, fixes.map((f) => ({ id: f.id, title: `Merge ${f.base} into the program${f.c.name ? ` in ${f.c.name}` : ""}`, depends_on: [], slice: `Merge the branch ${f.base} (commit ${f.tip}) into this branch with git merge, resolve every conflict keeping the intent of both sides, and commit the merge. ${f.why ? f.why : `Conflicted files: ${f.files.join(", ")}.`}\n\nWhole goal: ${oneLineText(goal).slice(0, 2000)}` })));
            for (const f of fixes) { Object.assign(wave.parts[f.id]!, { write_scope: [], ...(f.c.name ? { repo: f.c.name } : {}),
              ...(ownerWorkspace && f.c.name && co.contractOf(f.c.name) !== null ? { phase: "contract" } : {}) }); d.out(`loki: program ${progId}: the target ${f.base} does not merge into the program branch${f.c.name ? ` in ${f.c.name}` : ""} (${f.why ? f.why : `conflict in ${f.files.join(", ")}`}); part ${f.id} merges it\n`); }
            rg.writeProgram(p.path, p.rec);
            if (delegated || ownerWorkspace) {
              const shown = await showPlan(null);
              if (typeof shown === "number") return shown;
              if (shown === "again") continue;
            }
            const sn = await runRound(wave); if (sn?.usage) { await waitUsage(sn.usage); continue; } if (sn) { const r0 = await stopFor(sn); if (r0 !== null) return r0; if (stopped) break; }
            if (idleRound()) break;
            continue;
          }
          for (const c of all) { const t = c.tipOf(); safeGit(integrationOf(c), ["reset", "-q", "--keep", t]); if (g(c.intWt, ["rev-parse", "HEAD"]) !== t) throw new Error(`the integration worktree${c.name ? ` of ${c.name}` : ""} cannot be put at ${t.slice(0, 12)}`); }
          const tip = tipOf(), baseTip = bases.get(home) ?? "";
          checkWorkspace();
          // A single delegated checkout has no workspace vector. Keep the
          // commit tested by closeOnFinal distinct from its Git tree hash.
          const singleCurrent = () => !!singleOrigin && !!tip && !!baseTip && assignmentCurrent() &&
            tipOf() === tip && g(intWt, ["rev-parse", "--verify", "HEAD"]) === tip &&
            g(o.repoDir, ["rev-parse", "--verify", "refs/heads/" + p!.rec.base_branch + "^{commit}"]) === baseTip &&
            safeGitSpawnOk(intWt, ["diff", "--quiet", "HEAD", "--"]);
          const singleHold = "the assigned origin, base, program commit or integration tree changed during closing. Review the retained work";
          if (assignedSingle && !singleCurrent()) return hold(singleHold);
          let wsRun: CommandRun | null = null, wsSaid = "";
          // Pin all members, even an unchanged service. Detached snapshots keep ignored files and local edits out of the check.
          const workspaceVector = () => [{ id: ws!.home, name: ".", dir: o.repoDir }, ...ws!.repos].map((m) => {
            const c = m.name === "." ? home : ctxs.get(m.name), last = ctxs.get(co.contractStep(m.name));
            const head = c ? c.tipOf() : g(m.dir, ["rev-parse", "--verify", "HEAD^{commit}"]);
            const bb = c?.st().base_branch;
            const base = c ? (bb ? g(c.dir, ["rev-parse", "--verify", `refs/heads/${bb}^{commit}`]) : "") : head;
            if (c && base !== bases.get(c)) throw new Error(`the target of ${m.id} moved during verification`);
            if (c && g(c.intWt, ["rev-parse", "HEAD"]) !== head) throw new Error(`the program branch of ${m.id} changed during verification`);
            if (last && g(last.intWt, ["rev-parse", "HEAD"]) !== last.tipOf()) throw new Error(`the contract step of ${m.id} changed during verification`);
            return { id: m.id!, key: m.name, dir: m.dir, base, head: last?.tipOf() ?? head, ...(last ? { expanded: head } : {}) };
          });
          const snapshot = ws ? workspaceVector() : null;
          const readCalls = async (record: R.ProgramRecord) => {
            // Every known repository is read, the unchanged ones too: an unchanged caller is the one a changed workflow or action breaks.
            const joined = new Map(all.flatMap((c) => (c.name && co.contractOf(c.name) === null ? [[c.name, c] as const] : [])));
            const members = known().map((r) => ({ name: r.name, path: joined.get(r.name)?.intWt ?? r.path }));
            if (!members.length) return;
            const at = Object.fromEntries([{ name: co.HOME_REPO, path: o.repoDir }, ...members].map((m) => {
              const c = m.name === co.HOME_REPO ? home : joined.get(m.name);
              return [m.name, c ? { base: bases.get(c) ?? "", moves: c.st().base_branch ?? undefined } : { moves: g(m.path, ["symbolic-ref", "-q", "--short", "HEAD"]) || undefined }];
            }));
            const read = (dir: string, repos: typeof members) => co.programCalls(dir, repos, env, at).catch(() => co.unavailableCalls(repos));
            record.calls = co.joinCalls(record.calls ?? [], await read(intWt, members));
            // A contract step removes what the trees above still hold, so callers are judged against its tree as well.
            const finalTree = (name: string, or: string): string => ctxs.get(co.contractStep(name))?.intWt ?? or;
            const lateHome = finalTree(co.HOME_REPO, intWt), late = members.map((m) => ({ name: m.name, path: finalTree(m.name, m.path) }));
            if (lateHome === intWt && late.every((m, i) => m.path === members[i]!.path)) return;
            const seen = new Set(record.calls.map((e) => JSON.stringify(e)));
            record.calls = [...record.calls, ...(await read(lateHome, late)).filter((e) => e.kind === "workflow_break" && !seen.has(JSON.stringify(e)))];
          };
          let ordersChecked: Awaited<ReturnType<typeof checkOrders>> | undefined;
          if (ws && snapshot) {
            // Use the same dependencies and step order as the statement. The final read below can
            // still add an edge. A changed order then holds the statement rather than reusing checks.
            const orderedChecks = ws.config.integration?.compatibility || snapshot.some((m) => m.expanded);
            await readCalls(p.rec);
            ordersChecked = await checkOrders(p.rec, x => cOf(x).intWt, {
              runCheck, install: async tree => { await landDeps(tree, tree, [], `close-${n}`); },
            }, checkInputs);
            if (ordersChecked.failed.size) {
              observed = undefined;
              delete p.rec.workspace_result;
              say("workspace integration waits for failing service checks");
            } else {
              if (receiver && (!assignmentCurrent() || workspaceHeadHold())) return hold(receiverHold);
              if (draft && (wanted() !== "running" || !reviewMatches(p.rec))) return EXIT_WAIT;
              const result = await verifyWorkspace(ws, snapshot, rg.programWorktreeRoot(p), runCheck, async (dir, source) => {
                const rows = await landDeps(dir, source, [], `workspace-${n}`);
                if (rows.some((r) => r.result !== "pass")) throw new Error("workspace dependency setup failed");
              }, orderedChecks ? programOrder(p.rec).changed : [], draft ? p.rec.examples : undefined);
              wsRun = result.check;
              observed = { ...result.evidence, pull_requests: !o.noPr };
              p.rec.workspace_result = observed;
              if (draft && (wanted() !== "running" || !reviewMatches(p.rec))) return EXIT_WAIT;
              if (draft && (!wsRun || wsRun.exitCode !== 0)) return hold(receiver ? "the paired examples did not pass" : observed.held ?? "customer examples did not pass");
              if (wsRun && receiver) {
                if (wsRun.exitCode !== 0 || wsRun.silent) wsSaid = "the paired verification was held";
                say(wsSaid || "the paired verification passed");
              } else if (wsRun) {
                const names = snapshot.map((m) => `${m.id}@${m.head.slice(0, 12)}`).join(", ");
                if (wsRun.exitCode !== 0 || wsRun.silent) wsSaid = `the workspace check was held: ${oneLineText(wsRun.tail)} (${names})`;
                say(wsSaid || `the workspace check passed on ${names} (${result.evidence.observations.length} observations)`);
              }
            }
          }
          wave = await closeOnFinal(o.repoDir, intWt, p, n, { reprove, runCheck, install: async (tree) => { await landDeps(tree, tree, [], `close-${n}`).catch(() => []); } }, all.length > 1 || p.rec.acceptance.some((l) => (l.needs ?? []).length) ? { treeOf: (x: R.ProgramPart) => cOf(x).intWt, nameOf: (x: R.ProgramPart) => cOf(x).name ?? ".", trees: Object.fromEntries(all.map((c) => [c.name ?? ".", c.intWt])) } : undefined, wsRun, ordersChecked);
          checkWorkspace();
          if (snapshot && JSON.stringify(snapshot) !== JSON.stringify(workspaceVector())) throw new Error("workspace commits moved during the closing check");
          if (assignedSingle && (!singleCurrent() || Object.values(wave.parts)[0]?.result?.head_sha !== tip)) return hold(singleHold);
          if (wsSaid) Object.values(wave.parts)[0]!.note = wsSaid;
          await readCalls(p.rec);
          const at = new Date().toISOString();
          for (const c of all) { const st = c.st(), b0 = bases.get(c) ?? ""; st.label_on = { base: b0 || null, tree: assignedSingle ? tip : c.tipOf(), at }; }
          rg.writeProgram(p.path, p.rec);
          const cx = Object.values(wave.parts)[0]!, rows = (cx.lines ?? []).length;
          d.out(`loki: program ${progId}: the planner answers complete; the closing check re-ran each proving part's proof on the final tree ${tip.slice(0, 12)}${baseTip ? ` (with ${p.rec.base_branch} at ${baseTip.slice(0, 12)})` : ""}${all.length > 1 ? ` and on ${all.slice(1).map((c) => `${c.name}'s at ${c.tipOf().slice(0, 12)}`).join(", ")}` : ""}: ${p.rec.acceptance.filter((l) => l.state === "proven").length} of ${rows} goal line${rows === 1 ? "" : "s"} green (${cx.result?.receipt})\n`);
        } else {
          const used = new Set(p.rec.waves.flatMap((w) => Object.keys(w.parts))), ids = new Map<string, string>(); // B9: part ids are unique across rounds
          // The workspace's rule first, then the change order: a rule that a caller comes after what it calls must not make it wait for the step that removes the old interface.
          const orders: WorkOrder[] = (ws ? workspaceOrders(ws, plan.orders) : plan.orders).map((s) => ({ ...s, depends_on: [...s.depends_on] }));
          const ordered = co.orderParts(orders.map((s) => ({ id: s.id, repo: s.repo ?? co.HOME_REPO, phase: s.phase ?? null, step: s.step ?? null, flag: s.flag ?? null, depends_on: s.depends_on })), receiver ? [] : p.rec.calls ?? [],
            p.rec.waves.flatMap((w) => Object.values(w.parts)).map((x) => ({ repo: x.repo ?? co.HOME_REPO, phase: x.phase ?? null, step: x.step ?? null, flag: x.flag ?? null, landed: x.state === "done" })), co.stepAsks(goal));
          for (const s of orders) s.depends_on = ordered.parts.find((x) => x.id === s.id)!.depends_on;
          for (const s of orders) { let id = /^[A-Za-z0-9]/.test(s.id) ? s.id : `p${s.id}`; for (let k = 1; used.has(id); k++) id = `w${n}-${s.id}${k > 1 ? `-${k}` : ""}`; used.add(id); ids.set(s.id, id); }
          wave = rg.addProgramWave(p, orders.map((s) => ({ id: ids.get(s.id)!, title: s.title, depends_on: s.depends_on.map((x) => ids.get(x) ?? x),
            slice: [`This is part ${ids.get(s.id)} of round ${n} of a larger goal delivered in parts; earlier parts are already built in this folder. Implement only this part.`, `Part: ${s.title}`, s.files.length ? `Write only these files (the part's scope; other parts are built at the same time): ${s.files.join(", ")}` : "", `Whole goal: ${oneLineText(goal).slice(0, 2000)}`].filter(Boolean).join("\n\n") })));
          for (const s of orders) {
            const id = ids.get(s.id)!, x = wave.parts[id]!, { ids: known, unknown } = goalLineIds(s.lines ?? [], new Set(p.rec.acceptance.map((a) => a.id)), goalLines(p.rec));
            for (const l of unknown) d.out(`loki: program ${progId}: part ${id} names ${l}, which is not a goal line; ignored\n`);
            const own2 = rg.addAcceptance(p, n, s.acceptance.map((text) => ({ text, covers: coversOf(files, text), part: id })));
            const old = s.supersedes ? rg.findPart(p.rec, s.supersedes) : null;
            if (s.supersedes && (!old || old.id === id)) d.out(`loki: program ${progId}: part ${id} supersedes ${s.supersedes}, which is not an earlier part; ignored\n`);
            if (old && old.id !== id) old.superseded_by = id; // B7: the re-scoped part stays in the account, linked to its successor, which carries its lines
            x.lines = [...new Set([...known, ...own2, ...(old && old.id !== id ? old.lines ?? [] : [])])];
            x.write_scope = s.files.length && !s.files_dropped ? [...s.files] : []; // a part with no (or a cut) file list overlaps everything: it runs alone
            x.inputs = (s.inputs ?? []).map((i) => ({ ...i, from: ids.get(i.from) ?? i.from }));
            x.hands_over = s.hands_over ?? [];
            if (s.seals?.length) x.seals = s.seals;
            if (s.repo && s.repo !== ".") x.repo = s.repo; // fleet lane 10: the repository this part changes
            if (s.phase) x.phase = s.phase;
            if (s.step) Object.assign(x, { step: s.step, ...(s.flag ? { flag: s.flag } : {}) });
            if (s.phase === "contract") { x.repo = co.contractStep(s.repo ?? co.HOME_REPO); s.needs = s.needs?.filter((r) => r !== (s.repo ?? co.HOME_REPO)); }
            const waits = ordered.waits.find((w) => w.id === s.id);
            if (waits) { Object.assign(x, { state: "held", note: `the change order holds it: ${waits.why}` }); d.out(`loki: program ${progId}: part ${id} does not run yet: ${waits.why}\n`); }
            if (s.needs?.length) { const nd = [...new Set([...s.needs, x.repo ?? "."])].sort(); if (nd.length > 1) for (const lid of x.lines) { const l = p.rec.acceptance.find((a) => a.id === lid); if (l) l.needs = [...new Set([...(l.needs ?? []), ...nd])].sort(); } } // lines that need several repositories together
          }
          rg.writeProgram(p.path, p.rec);
          d.out(`loki: program ${progId}: round ${n}: ${Object.keys(wave.parts).join(", ")}\n`);
          saveLedger();
          if (first && !linked) {
            const shown = await showPlan(seen);
            shownBefore = p.rec.plan?.shown ?? (rewait ? null : { at: rg.nowIso(), on: askPerson ? "terminal" : "record", waits: false });
            if (typeof shown === "number") return shown;
            if (shown === "again") { planAgain(); continue; }
          }
        }
      }
      // The answer names the next round, and covers the orders immediately before it. A closing check adds no orders.
      const newOrders = (delegated || ownerWorkspace) && Object.values(wave.parts).some(x => !x.closing) &&
        p.rec.answers.findLast(a => a.hub_plan_sha256 !== undefined)?.wave !== wave.n + 1;
      if (linked && (newOrders || !rg.hubPlanApproved(p.rec))) {
        const shown = await showPlan(null);
        if (typeof shown === "number") return shown;
        if (shown === "again") continue;
      }
      const sn = await runRound(wave);
      if (sn?.usage) { await waitUsage(sn.usage); continue; }
      if (sn) { const r0 = await stopFor(sn); if (r0 !== null) return r0; if (stopped) break; }
      const closed = Object.values(wave.parts).find((x) => x.closing);
      if (closed) {
        if (p.rec.oracle) await oracleOnFinal(o.repoDir, progRef, p, env, d); // the sealed tests on the final tree, old files removed (measured, not a goal line)
        if (hear()) continue; // a line they changed during the closing check is not shown yet
        const allProven = p.rec.acceptance.every((l) => l.state !== "open");
        if (allProven && goalFinished(p.rec) && closed.result?.verdict === "VERIFIED") { rg.closeWave(p, before); Object.assign(p.rec, { no_progress_rounds: 0, resumes_without_progress: 0 }); for (const c of [home, ...ctxs.values()]) { try { const i = c.st().integration; if (i && ["removed", "unused"].includes(finishManaged(c.mb, i.worktree, i.id).worktree)) c.st().integration = null; } catch { /* the integration worktree simply stays */ } } completing = true; break; } // complete is written by the account, with the pull request url, in one write
        if (idleRound()) break; // a closing check right after another one, with no part landed between, is a round without progress
        continue; // a line not green on the final tree reopens and the planner plans again
      }
      if (rg.closeWave(p, before)) { noProg = 0; p.rec.resumes_without_progress = 0; } else ++noProg;
      p.rec.no_progress_rounds = noProg; rg.writeProgram(p.path, p.rec); saveLedger();
      if (noProg >= noProgressRounds(env)) { stopped = `${noProg} rounds in a row closed no goal line that was open before the round`; wantedNow("stopped", stopped); break; }
    }
    if (stopped && p.rec.wanted === "running") wantedNow(stopped.startsWith("the user's cap") ? "held" : "stopped", stopped);
    if (peak > 1) d.out(`loki: program ${progId}: up to ${peak} parts ran side by side\n`);
    checkWorkspace();
    const workspaceChanged = workspaceHeadHold();
    if (workspaceChanged) return hold(workspaceChanged);
    if (draft && wanted() !== "running") return EXIT_WAIT;
    if (draft && (!reviewMatches(p.rec) || !observed || !completing))
      return hold("the reviewed customer examples need a fresh final workspace check");
    const code = await programAccount(o, progRef, p, { stopped, assignmentCurrent, workspaceHeadHold, verifyReceipt,
      retainAssignedOutput: d.retainAssignedOutput, out: d.out, progId, completing, observed, where: landWhere });
    saveLedger();
    return code;

    /** A part stopped the driver: the cap ends with the account; a wait or a cancel exits with the record open and wanted set. Null: go on to the account. */
    async function stopFor(sn: ProgramStopNote): Promise<number | null> {
      if (sn.kind === "cap") { stopped = sn.line; wantedNow("held", sn.line); return null; }
      if (!(sn.kind === "cancel" && p!.rec.wanted === "stopped") && !(sn.held && p!.rec.wanted === "held")) wantedNow(sn.kind === "cancel" ? "stopped" : sn.held ? "held" : "running", sn.kind === "cancel" ? p!.rec.stop_reason ?? "cancelled" : sn.line); // a stop or hold written by someone else keeps its own reason
      d.out(`loki: program ${progId} ${sn.kind === "cancel" ? "was" : "is"} ${sn.line}. The record ${relPath(o.repoDir, p!.path)} is kept.\n`);
      return EXIT_WAIT;
    }
  } catch (e) {
    if (e instanceof AssignmentLost && p) {
      if (p.rec.wanted !== "stopped") wantedNow("held", assignmentHold);
      d.out(`loki: program ${progId} is held: ${assignmentHold}.\n`);
      return EXIT_WAIT;
    }
    if (e instanceof PersonLeft && p) {
      wantedNow("stopped", "stopped by the person at a question");
      d.out(`loki: program ${progId} was stopped at the question; nothing was built from it. Start it again with: loki start --program ${shq(goal)}\n`);
      return EXIT_WAIT;
    }
    const where = p ? ` The record ${relPath(o.repoDir, p.path)} is kept${d.retainAssignedOutput
      ? ". Review the original assignment in Hub." : "; run loki start to continue."}` : "";
    const failure = p?.rec.hub_request?.assignment?.receiver_sha256 ? "review the paired run on the serving Hub" :
      e instanceof Error ? e.message : String(e);
    d.out(`loki: program ${progId} stopped: ${failure}.${where}\n`); // B8: a write it could not make (or a record it could not read) stops it, resumable
    return 1;
  } finally { if (draining) await draining; releaseStop?.(); }
}
/** The person ended the question (Ctrl-C or Ctrl-D) without an answer. That is never a yes: the goal stops. */
export class PersonLeft extends Error {}
const assignmentHold = "the original worker could not confirm its operator assignment. Resume through that worker";
class AssignmentLost extends Error {}
/** A terminal with a person at it, asked one line at a time; null for a start with nobody there, or one that said not to ask. */
function terminal(env: NodeJS.ProcessEnv): ((text: string) => Promise<string>) | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY || env["LOKI_NONINTERACTIVE"] || env["LOKI_E10_INTAKE_ASK"] === "0" || env["LOKI_E10_ASSUME"] === "1") return null;
  return async (text) => {
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((res, rej) => { rl.once("close", () => rej(new PersonLeft("no answer"))); rl.question(text, (a) => { res(a); rl.close(); }); });
  };
}
/** What one attempt cost, added to what the order's earlier attempts cost: `usd` stays unknown while one of them was not measured. */
function spend(x: R.ProgramPart, r: RunResult): void {
  rg.recordAttemptSpend(x, r.costUsd, r.partial);
}
/** Sum only reported amounts, preserving an incomplete denominator for the goal's order list. */
function orderSpend(x: R.ProgramPart): OrderCostView {
  if (x.closing) return { cost: "-", usd: null };
  const records = recordedPartSpend(x);
  if (x.state === "started") records.push({ usd: null, complete: false });
  const known = records.flatMap(record => record.usd === null ? [] : [record.usd]);
  const usd = known.reduce((a, b) => a + b, 0), measured = records.filter(record => record.complete).length;
  if (!known.length || !Number.isFinite(usd)) return { cost: x.result || records.length ? "NOT RECORDED" : "-", usd: null };
  const cost = usdText(usd);
  return measured === records.length ? { cost, usd }
    : { cost: `${cost} known (partial)`, usd: null, partial: { usd, measured, total: records.length } };
}
type OrderCostView = { cost: string; usd: number | null; partial?: { usd: number; measured: number; total: number } };
/** Both plans and the first orders, as a person reads them before the build. Written to <record>.plan.md and printed. */
export function planText(rec: R.ProgramRecord): string {
  const plan = rec.plan, orders = Object.values(rec.waves.at(-1)?.parts ?? {});
  return [
    `# Plan for: ${oneLineText(rec.goal)}`, "",
    "## The goal's lines", ...goalLines(rec).map((l) => `- ${l.id} ${l.text}${l.drop ? ` (Loki proposes to drop it: ${l.drop.reason})` : ""}`), "",
    ...(rec.agreement ? ["## Agreement", ...rg.agreementLines(rec.agreement).map((l) => `- ${l}`), ""] : []),
    ...(rec.examples ? ["## Customer examples", JSON.stringify(rec.examples, null, 2), ""] : []),
    ...(rec.reading?.assumptions.length ? ["## Taken as true, because the goal does not say", ...rec.reading.assumptions.map((a) => `- ${a}`), ""] : []),
    ...(rec.edge_rulings ? [...edgeText(rec), ""] : []),
    ...(plan ? [
      "## Product plan", `For: ${plan.product.for_whom}`, ...plan.product.parts.map((x) => `- ${x.name} (${x.lines.join(", ") || "no line"}): ${x.must_do.join("; ")}`), ...(plan.product.not_included.length ? [`Left out on purpose: ${plan.product.not_included.join("; ")}`] : []), "",
      "## Technical plan", `Structure: ${plan.technical.structure}`, ...plan.technical.interfaces.map((i) => `- Interface ${i.name}, between ${i.between.join(" and ")}: ${i.contract}`), `Data: ${plan.technical.data}`, ...plan.technical.risks.map((r) => `- Risk: ${r.risk}. ${r.answer}`), `Depth: ${plan.depth.level} (${plan.depth.reason})`, "",
    ] : []),
    ...alternativesText(rec),
    "## Work orders", ...orders.map((x) => `- ${x.id}${x.repo ? ` in ${co.stepWords(x.repo, "the home repository")}` : ""}: ${x.title}${x.step ? ` [${co.stepLabel(x.step, x.flag)}]` : ""} (shows ${(x.lines ?? []).filter((id) => goalLines(rec).some((l) => l.id === id)).join(", ") || (rec.edge_rulings ? "no goal line, flagged" : "no goal line")}${x.depends_on.length ? `; after ${x.depends_on.join(", ")}` : ""})${x.hands_over?.length ? `. Hands over: ${x.hands_over.join("; ")}` : ""}`),
  ].join("\n");
}
/** True when `git <args>` exits 0 in `dir` (an ancestry test); false otherwise. */
const safeGitSpawnOk = (dir: string, args: string[]): boolean => { try { safeGit(dir, args); return true; } catch { return false; } };
/** One shell word: single-quoted, with any single quote closed, escaped and reopened. */
const shq = (v: string): string => /^[A-Za-z0-9_./:=@+-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`;
/** The branch a program's pull request targets: the branch it was made from, else the origin's HEAD branch, else main or master when it exists, else main. */
const baseOf = (repoDir: string, made?: string | null): string => { const g = (a: string[]): string => { try { return safeGit(repoDir, a).trim(); } catch { return ""; } }; return [made ?? "", g(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, ""), "main", "master"].find((b) => b && g(["rev-parse", "--verify", "-q", `refs/heads/${b}`]) !== "") ?? "main"; };
const relPath = (repoDir: string, p: string): string => (p.startsWith(`${repoDir}${sep}`) ? p.slice(repoDir.length + 1) : p);
/** Runs the repository's test command in a throwaway worktree beside the record (never the OS temp folder) at `at`, with the sealed tests restored from the
 *  sealed commit and, when `removeOld`, every inventoried file that is not excluded removed. null: there is no test command or nothing to remove. */
async function sealedTestsRun(repoDir: string, p: R.Program, env: NodeJS.ProcessEnv, d: ProgramDeps, at: string, removeOld: boolean): Promise<{ command: string; exit_code: number; removed: string[] } | { why: string }> {
  const or = p.rec.oracle!, inv = p.rec.inventory;
  const cmd = testCommand(repoDir, env), removed = removeOld ? (inv?.files ?? []).filter((f) => !inv!.excluded[f]) : [];
  if (!cmd.length) return { why: "no test command found" };
  if (removeOld && !removed.length) return { why: "nothing inventoried to remove" };
  const wt = join(rg.programWorktreeRoot(p), "oracle-check");
  try {
    rmSync(wt, { recursive: true, force: true }); mkdirSync(rg.programWorktreeRoot(p), { recursive: true });
    safeGit(repoDir, ["worktree", "add", "-f", "-q", "--detach", wt, at]); // -f: a killed run leaves the removed path registered, which would refuse it for ever
    for (const f of removed) rmSync(join(wt, f), { force: true });
    safeGit(wt, ["checkout", or.commit, "--", ...or.files.map((f) => f.path)]);
    const code = (d.runTests ?? ((cwd, argv) => spawnSync(argv[0]!, argv.slice(1), { cwd, env: checkEnv(env), stdio: "ignore" }).status ?? 128))(wt, cmd);
    return { command: cmd.join(" "), exit_code: code, removed };
  } catch (e) { return { why: (e as Error).message.split("\n")[0] ?? "the check could not run" }; }
  finally { try { safeGit(repoDir, ["worktree", "remove", "--force", wt]); } catch { rmSync(wt, { recursive: true, force: true }); } }
}
/** B6: the oracle's strength, measured on the OLD tree right after the seal: the sealed tests must pass at the sealed commit (the control), then go red there
 *  with the inventoried old files removed. A control that is not green records nothing ("not available" is never passed). */
async function oracleStrength(repoDir: string, p: R.Program, env: NodeJS.ProcessEnv, d: ProgramDeps): Promise<void> {
  const or = p.rec.oracle;
  if (!or || or.evidence) return;
  const ctl = await sealedTestsRun(repoDir, p, env, d, or.commit, false);
  if ("why" in ctl || ctl.exit_code !== 0) { d.out(`loki: the old-behaviour tests' strength was not measured (${"why" in ctl ? ctl.why : `they exit ${ctl.exit_code} on the old tree itself`})\n`); return; }
  const red = await sealedTestsRun(repoDir, p, env, d, or.commit, true);
  if ("why" in red) { d.out(`loki: the old-behaviour tests' strength was not measured (${red.why})\n`); return; }
  rg.recordOracleEvidence(p, { kind: "red_without_old", command: red.command, exit_code: red.exit_code, removed: red.removed });
}
/** B5/B6: the sealed tests, as sealed, on the one final tree (the program branch) with the inventoried old files removed; the result and the tree are kept. */
async function oracleOnFinal(repoDir: string, progRef: string, p: R.Program, env: NodeJS.ProcessEnv, d: ProgramDeps): Promise<void> {
  const head = (() => { try { return safeGit(repoDir, ["rev-parse", progRef]).trim(); } catch { return ""; } })();
  const r = await sealedTestsRun(repoDir, p, env, d, progRef, true);
  if ("why" in r) { d.out(`loki: the old-behaviour tests were not run on the final tree (${r.why})\n`); p.rec.final_check = null; }
  else p.rec.final_check = { command: r.command, exit_code: r.exit_code, head };
  rg.writeProgram(p.path, p.rec);
}
/** E: the end-of-program account, printed and written beside the record (<record>.account.txt). */
async function programAccount(o: { repoDir: string; noPr: boolean; goal: string; env?: NodeJS.ProcessEnv }, progRef: string, p: R.Program, a: { stopped: string | null; assignmentCurrent: () => boolean; workspaceHeadHold?: () => string | null; verifyReceipt: NonNullable<ProgramDeps["verifyReceipt"]>; retainAssignedOutput?: ProgramDeps["retainAssignedOutput"]; out: (s: string) => void; progId: string; completing?: boolean; sealed?: ProgramComposite; observed?: R.ProgramRecord["workspace_result"]; where?: (x: R.ProgramPart) => { repoDir: string; target: string } }): Promise<number> {
  const env = o.env ?? process.env;
  // The program reads complete on disk only after every pull request url was written: each push writes its url (complete still false), and complete
  // is written last, below. A crash between leaves a running program that a bare start continues; push-pr then finds the open pull requests.
  const { state, oracleNote } = await programStateOf(o.repoDir, progRef, p.rec, { stopped: a.stopped, verifyReceipt: a.verifyReceipt, ...(a.where ? { where: a.where } : {}), ...(a.completing ? { complete: true } : {}) });
  if (!a.assignmentCurrent()) throw new AssignmentLost();
  const agreementHold = a.completing ? rg.bindExecutionOutcome(p) : rg.outcomeAgreementProblem(p);
  if (agreementHold) { a.out(`loki: program ${a.progId} is held: ${agreementHold}.\n`); return EXIT_WAIT; }
  if (a.sealed) {
    const agreement = rg.planOutcomeState(p), expected = agreement.state === "confirmed" ? agreement.outcome.id : undefined;
    if (a.sealed.expectation_sha256 !== expected) {
      a.out(`loki: program ${a.progId} is held: the success agreement differs from the signed goal.\n`);
      return EXIT_WAIT;
    }
  }
  const rec = p.rec, others = Object.entries(rec.repos ?? {});
  const writerPin = rec.hub_request?.assignment?.workspace_sha256;
  const receiverPin = rec.hub_request?.assignment?.receiver_sha256;
  const readRef = (ref: string): string => { try { return safeGit(o.repoDir, ["rev-parse", "--verify", "-q", ref]).trim(); } catch { return ""; } };
  // Held whether or not a statement can be sealed: a program that breaks a caller never reads VERIFIED.
  const brokenCalls = callHolds(rec.calls ?? [], new Set(programOrder(rec).changed));
  state.joint_holds = brokenCalls;
  if (a.observed && !a.sealed) {
    // Program completion is also recorded for held work. Only the actual acceptance outcome may clear the joint gate.
    a.observed.goal_verdict = programOutcome(state, rec.plan_usd ?? [], env).outcome;
    rec.workspace_result = a.observed;
  }
  const multiple = others.length > 0 || !!rec.workspace;
  const assignedSingle = !multiple && !!rec.hub_request?.assignment && !rec.hub_request.assignment.receiver_sha256 && !writerPin;
  const singleOutcome = !multiple && a.completing === true && state.complete && !a.stopped && rg.programOutcomePresent(p) &&
    programOutcome(state, rec.plan_usd ?? [], env).outcome === "VERIFIED";
  const expectation = !a.sealed && (multiple || singleOutcome) ? await rg.programOutcome(p) : null;
  const workspaceChanged = a.workspaceHeadHold?.();
  if (workspaceChanged) { a.out(`loki: program ${a.progId} is held: ${workspaceChanged}.\n`); return EXIT_WAIT; }
  const current = () => !!rec.branch && !!rec.base_branch && !!rec.label_on?.tree && !!rec.label_on.base &&
    progRef === `refs/heads/${rec.branch}` && readRef(progRef + "^{commit}") === rec.label_on.tree &&
    readRef(`refs/heads/${rec.base_branch}^{commit}`) === rec.label_on.base;
  const writersCurrent = writerPin ? () => rg.delegatedWritersMatch(rec) && a.assignmentCurrent() &&
    a.workspaceHeadHold?.() === null : undefined;
  const receiverCurrent = receiverPin ? () => {
    const approval = rec.workspace_approval, evidence = a.observed;
    if (!o.noPr || !approval || !evidence?.proof || evidence.pull_requests !== false || evidence.held ||
        !current() || !rg.delegatedWorkspaceMatches(rec) || !a.assignmentCurrent() || a.workspaceHeadHold?.() !== null ||
        evidence.revision !== approval.revision || evidence.members.length !== 2) return false;
    const [home, peer] = approval.members, [local, readOnly] = evidence.members;
    return !!home && !!peer && !!local && !!readOnly &&
      local.key === "." && local.id === home.repo && local.base === rec.label_on?.base && local.head === rec.label_on?.tree && !local.expanded &&
      readOnly.key === peer.alias && readOnly.id === peer.repo && readOnly.base === peer.base_sha &&
      readOnly.head === peer.start_sha && !readOnly.expanded;
  } : undefined;
  const delegatedWorkspaceCurrent = writersCurrent ?? receiverCurrent;
  const joint = a.sealed ? { file: p.path.replace(/\.json$/, ".composite/composite.json"), statement: a.sealed, lines: programCompositeLines(a.sealed) }
    : delegatedWorkspaceCurrent ? a.completing && !a.stopped && expectation && a.observed && delegatedWorkspaceCurrent()
      ? programStatement(o.repoDir, p, a.progId, repoAccount(o.repoDir, rec, ""), expectation, a.assignmentCurrent, a.observed, delegatedWorkspaceCurrent, env) : null
    : multiple ? programStatement(o.repoDir, p, a.progId, repoAccount(o.repoDir, rec, ""), expectation, a.assignmentCurrent, a.observed)
    : singleOutcome && expectation && current()
      ? programStatement(o.repoDir, p, a.progId, repoAccount(o.repoDir, rec, ""), expectation, a.assignmentCurrent, undefined, current, env) : null;
  if ((writerPin || ((assignedSingle || receiverPin) && a.completing)) && (!joint || joint.statement.verdict !== "VERIFIED")) {
    p.rec.wanted = "held";
    p.rec.stop_reason = receiverPin ? "the assigned workspace lacks an exact signed joint result with its unchanged receiver. Review its retained branches and proof" :
      assignedSingle ? "the assigned repository lacks an exact signed result. Review its retained branch and proof" :
      "the authorized writers do not have a complete signed joint result. Review the retained local workspace effects";
    rg.writeProgram(p.path, p.rec);
    a.out(`loki: program ${a.progId} is held: ${p.rec.stop_reason}.\n`);
    return EXIT_WAIT;
  }
  state.joint_holds = joint ? programHolds(joint.statement) : brokenCalls;
  const res = programOutcome(state, p.rec.plan_usd ?? [], env), inv = rg.inventoryAccount(p.rec);
  const secsSince = rec.first_opened ? (Date.now() - Date.parse(rec.first_opened)) / 1000 : 0;
  const origin = readOriginUrl(o.repoDir), g = (a: string[]): string => { try { return safeGit(o.repoDir, a).trim(); } catch { return ""; } };
  const lb = rec.label_on ?? null, baseNow = rec.base_branch ? g(["rev-parse", "--verify", "-q", `refs/heads/${rec.base_branch}^{commit}`]) : "", tipNow = g(["rev-parse", "--verify", "-q", progRef]);
  const L = [
    `Program ${a.progId}`,
    `Asked: ${oneLineText(o.goal).slice(0, 300)}`,
    `Branch: ${rec.branch ?? "(unknown)"}${tipNow ? ` at ${tipNow.slice(0, 12)}` : ""}; your checkout was not changed (it is on ${g(["symbolic-ref", "-q", "--short", "HEAD"]) || "a detached HEAD"})`,
    ...(lb ? [`Label computed on tree ${lb.tree.slice(0, 12)}${lb.base ? ` with ${rec.base_branch} at ${lb.base.slice(0, 12)} merged in` : ""}${lb.base && baseNow && baseNow !== lb.base ? `; ${rec.base_branch} has moved to ${baseNow.slice(0, 12)} since, so the label describes that tree, not the newest ${rec.base_branch}` : ""}${tipNow && tipNow !== lb.tree ? `; the program branch has moved since` : ""}`] : []),
    "Parts:",
    ...state.parts.map((x) => { const r = rg.findPart(rec, x.id); return `  ${x.id} (round ${x.wave})${r?.repo ? ` in ${r.repo}` : ""}: ${labelWords(x.outcome)}${x.landed ? ", landed" : ""}${r?.merge && r.merge.state !== "merged" ? `, not landed: ${r.merge.why ?? r.merge.state}` : ""}${x.superseded_by ? `, superseded by ${x.superseded_by}` : ""}, receipt ${x.receipt ?? "none"}, cost ${x.cost}`; }),
    "Goal lines:",
    ...rec.acceptance.map((l) => `  ${l.id} ${lineText(l, (r) => r)}${l.needs?.length ? ` (needs ${l.needs.join(", ")} together)` : ""}: ${l.text}`),
    `Inventory: ${!inv.measured ? "none taken" : `${rec.inventory!.files.length} file(s) for ${rec.inventory!.patterns.join(", ")}: ${inv.covered.length} covered by a goal line, ${inv.excluded.length} excluded, ${inv.uncovered.length} not covered`}`,
    ...inv.excluded.map((f) => `  excluded ${f}: ${rec.inventory!.excluded[f]}`), ...inv.uncovered.slice(0, 50).map((f) => `  not covered ${f}`),
    `Old behaviour: ${oracleNote}`,
    `Time: ${secs(secsSince)} since the program was opened`,
    ...ledgerText(goalLedger(o.repoDir, a.completing ? { ...rec, complete: true, finished_at: rg.nowIso() } : rec, judgedCosts(p.path)), false),
    ...res.lines.trimEnd().split("\n"),
    ...(res.outcome === "VERIFIED" ? [] : [`Not higher because: ${res.caps[0] ?? "see the reasons above"}${res.caps.length > 1 ? ` (and ${res.caps.length - 1} more: ${res.caps.slice(1, 6).join("; ")})` : ""}`]),
  ];
  // Fleet lane 10: several repositories. No merge across repositories is atomic, so the label is one line per repository (its own lines on its own final
  // tree) plus the overall Outcome above, and the account says in what order the pull requests should be merged (a repository another depends on first).
  const multi = joint && multiple ? repoAccount(o.repoDir, rec, res.outcome) : null;
  if (multi) L.push(...multi.lines);
  if (joint) L.push(...(receiverPin ? [`Paired verification: ${joint.statement.verdict}`] : joint.lines),
    `  Signed: ${relPath(o.repoDir, joint.file)} (check it with: loki verify ${shq(relPath(o.repoDir, joint.file))})`);
  if (singleOutcome && !joint) L.push("Customer measurement is unavailable. The agreement, current commits and signed proof could not be confirmed together.");
  const inBody = joint ? ["### Composite statement", "", "One statement covers every pull request of this goal.", "", ...joint.lines.map((l) => `- ${l.trim()}`), "", "<details><summary>The signed statement</summary>", "", "```json", JSON.stringify(joint.statement, null, 2), "```", "", "</details>", ""].join("\n") : "";
  // Fleet lane 10: the program's one pull request (programPublish). With no origin pinned (none at the start, or --no-pr) nothing is pushed, as before.
  const target = baseOf(o.repoDir, rec.base_branch), commands = `git push -u origin ${shq(rec.branch ?? "<branch>")} && gh pr create --head ${shq(rec.branch ?? "<branch>")} --base ${shq(target)} --title ${shq(oneLineText(o.goal).slice(0, 70))} --body-file ${shq(relPath(o.repoDir, p.path.replace(/\.json$/, ".pr-body.md")))}`;
  const writeHome = (): void => {
    const body = programPrBody(o.repoDir, a.progId, o.goal, rec, state, res, { target, baseNow, tipNow, ...(multi ? { multi: repoAccount(o.repoDir, rec, res.outcome, false).lines } : {}) });
    try { writeFileSync(p.path.replace(/\.json$/, ".pr-body.md"), `${body}${inBody && `\n${inBody}`}`); } catch { /* the push below says it has no body file */ }
  };
  // Paired goals cannot publish. Do not duplicate the private verification roster in a PR draft.
  if (!receiverPin) writeHome();
  let openedNew = false; // a pull request opened by this call: the bodies written before it do not link it yet
  const linked: { name: string; dir: string; st: () => { branch?: string | null; publish?: { origin: string; url?: string } }; bodyFile: string; write: () => void }[] = []; // only what this call pushed: the body describes that tip
  if (rec.publish && !o.noPr) {
    const pub = await programPublish(o.repoDir, p, { target, tipNow, outcome: res.outcome, title: oneLineText(o.goal).slice(0, 70), bodyFile: p.path.replace(/\.json$/, ".pr-body.md") });
    openedNew ||= pub.ok && pub.existing === false;
    if (pub.ok) linked.push({ name: ".", dir: o.repoDir, st: () => rec, bodyFile: p.path.replace(/\.json$/, ".pr-body.md"), write: writeHome });
    L.push(pub.ok ? `Pull request: ${pub.url} (${pub.draft ? "draft" : "ready for review"}; ${pub.existing === true ? "the open pull request for this branch, its body updated" : pub.existing === false ? "opened" : "pushed"})${pub.note ? `; ${pub.note}` : ""}` : `Pull request: not opened: ${pub.why}; push the branch and open one yourself: ${commands}`);
  } else if (origin && !o.noPr) L.push(`Pull request: not opened: the checkout had no origin when the program started; push the branch and open one: ${commands}`);
  for (const [nm, rp] of others) { // each repository's own pull request, from its own program branch into its own target
    if (o.noPr) break;
    const gr = (x: string[]): string => { try { return safeGit(rp.path, x).trim(); } catch { return ""; } }, tgt = baseOf(rp.path, rp.base_branch), tip2 = rp.branch ? gr(["rev-parse", "--verify", "-q", `refs/heads/${rp.branch}`]) : "";
    const bodyFile = p.path.replace(/\.json$/, `.pr-body-${nm.replace(/[^A-Za-z0-9_.-]/g, "-")}.md`), base2 = rp.base_branch ? gr(["rev-parse", "--verify", "-q", `refs/heads/${rp.base_branch}^{commit}`]) : "";
    const write = (): void => { try { writeFileSync(bodyFile, `${programPrBody(o.repoDir, a.progId, o.goal, rec, state, res, { target: tgt, baseNow: base2, tipNow: tip2, multi: repoAccount(o.repoDir, rec, res.outcome, false).lines, repoName: co.contractOf(nm) === null ? nm : co.stepWords(nm, basename(o.repoDir)), st: rp })}\n${inBody}`); } catch { /* the push says it has no body file */ } };
    write();
    const cmd2 = `git -C ${shq(rp.path)} push -u origin ${shq(rp.branch ?? "<branch>")} && gh pr create --head ${shq(rp.branch ?? "<branch>")} --base ${shq(tgt)} --title ${shq(oneLineText(o.goal).slice(0, 70))} --body-file ${shq(relPath(o.repoDir, bodyFile))}`;
    if (!rp.publish) { L.push(`Pull request (${nm}): not opened: that checkout had no origin when it joined the program; push the branch and open one: ${cmd2}`); continue; }
    const pub = await programPublish(rp.path, p, { target: tgt, tipNow: tip2, outcome: res.outcome, title: oneLineText(o.goal).slice(0, 70), bodyFile, st: rp, hold: co.contractOf(nm) !== null });
    openedNew ||= pub.ok && pub.existing === false;
    if (pub.ok) linked.push({ name: nm, dir: rp.path, st: () => rp, bodyFile, write });
    L.push(pub.ok ? `Pull request (${nm}): ${pub.url} (${pub.draft ? "draft" : "ready for review"}; ${pub.existing === true ? "the open pull request for this branch, its body updated" : pub.existing === false ? "opened" : "pushed"})${pub.note ? `; ${pub.note}` : ""}` : `Pull request (${nm}): not opened: ${pub.why}; push the branch and open one yourself: ${cmd2}`);
  }
  if (others.length && openedNew) { // every address is known now: each body is written again with the others' links, never a second push
    const pr = await import("../engine10/stages/pr.ts");
    for (const l of linked) {
      const st = l.st(), pub = st.publish;
      if (!pub?.url) continue;
      l.write();
      const u = await pr.refreshPr({ repoDir: l.dir, branch: st.branch ?? "", bodyFile: l.bodyFile, url: pub.url, pinnedOrigin: pub.origin, keepDraft: true }); // the text only: a draft state a person set in between stays
      if (!u.ok) L.push(`Pull request${l.name === "." ? "" : ` (${l.name})`}: its links to the other pull requests were not written: ${u.reason}`);
    }
  }
  if (!a.assignmentCurrent()) throw new AssignmentLost();
  if ((writersCurrent && !writersCurrent()) || (a.completing && ((receiverCurrent && !receiverCurrent()) || (assignedSingle && !current())))) {
    rec.wanted = "held";
    rec.stop_reason = "the authorized writer refs changed before completion";
    rg.writeProgram(p.path, rec);
    a.out(`loki: program ${a.progId} is held: ${rec.stop_reason}.\n`);
    return EXIT_WAIT;
  }
  if (a.completing) { Object.assign(p.rec, { complete: true, finished_at: rg.nowIso(), wanted: "stopped", stop_reason: `complete: every goal line was ${goalLines(p.rec).some((l) => l.state === "dropped") ? "proven on the final tree, or dropped with a person's agreement" : "proven on the final tree"}` }); rg.writeProgram(p.path, p.rec); } // last: after every url above
  if (a.completing && res.rc === 0 && a.retainAssignedOutput) {
    const request = rec.hub_request;
    if (!request?.assignment || joint?.statement.verdict !== "VERIFIED" || !a.assignmentCurrent() ||
        !(await a.retainAssignedOutput(request).catch(() => false))) {
      a.out(`loki: program ${a.progId} output was not confirmed by the assigning Hub. Review the retained record before taking another action.\n`);
      return EXIT_WAIT;
    }
  }
  const text = `${L.join("\n")}\n`;
  try { writeFileSync(p.path.replace(/\.json$/, ".account.txt"), text); } catch { /* printed below */ }
  a.out(`\n${text}`);
  return res.rc;
}
/** The exact sequence both exercised by compatibility checks and sealed into the program. */
function programOrder(rec: R.ProgramRecord) {
  const parts = rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => !x.closing);
  const names = [".", ...Object.keys(rec.repos ?? {})], order = co.mergeOrder(names, parts, rec.calls ?? []);
  const changed = order.filter((n) => parts.some((x) => (x.repo ?? ".") === n && !x.superseded_by));
  return { parts, names, order, changed };
}
/** Fleet lane 10: one line per repository of a program (its branch and tip, the (base, tree) its label was computed on, and its own label: the goal lines
 *  its parts carry, proven on its own final tree), the order to merge them in (a repository a part depends on before the repository of that part), and
 *  the overall line. Never one label for all: a repository's VERIFIED says nothing about the others, and no cross-repository merge is atomic. */
function repoAccount(repoDir: string, rec: R.ProgramRecord, overall: string, paths = true) {
  const { names, parts, order, changed } = programOrder(rec), labels: Record<string, string> = {};
  const repoOf = (x: { repo?: string }): string => (x.repo && x.repo !== "." ? x.repo : ".");
  const label = (n: string, onTip: boolean): string => {
    const ids = [...new Set(parts.filter((x) => repoOf(x) === n && !x.superseded_by).flatMap((x) => x.lines ?? []))], ls = rec.acceptance.filter((l) => ids.includes(l.id) && l.state !== "dropped"), proven = ls.filter(lineProven);
    return !ls.length ? "no goal line of its own" : proven.length === ls.length && !onTip ? `NOT PROVEN (its lines were proven, but not on its current tip: ${rec.label_on || rec.repos?.[n]?.label_on ? "its branch moved after the label" : "no closing check ran"})` : proven.length === ls.length ? `VERIFIED (${ls.length} of its goal lines proven on its final tree)` : proven.length ? `NOT PROVEN (${proven.length} of ${ls.length} of its goal lines proven; open: ${ls.filter((l) => l.state !== "proven").map((l) => l.id).join(", ")})` : `FAILED (none of its ${ls.length} goal lines proven)`;
  };
  const show = (n: string): string => co.stepWords(n, basename(repoDir));
  const lines = ["Repositories:", ...names.map((n) => {
    const r = n === "." ? { path: repoDir, branch: rec.branch ?? null, base_branch: rec.base_branch ?? null, label_on: rec.label_on ?? null } : rec.repos![n]!;
    const tip = (() => { try { return r.branch ? safeGit(r.path, ["rev-parse", "--verify", "-q", `refs/heads/${r.branch}`]).trim() : ""; } catch { return ""; } })(), lb = r.label_on;
    const line = `  ${show(n)}: ${r.branch ?? "(no branch)"}${tip ? ` at ${tip.slice(0, 12)}` : ""}${n === "." || !paths ? "" : ` in ${r.path}`}; ${lb ? `label on tree ${lb.tree.slice(0, 12)}${lb.base ? ` with ${r.base_branch} at ${lb.base.slice(0, 12)} merged in` : ""}` : "not labelled"}: ${labels[n] = label(n, !!lb && !!tip && lb.tree === tip)}`;
    const url = (n === "." ? rec.publish : rec.repos![n]!.publish)?.url ?? "";
    return /^https:\/\/\S+$/.test(url) ? `${line}; pull request ${url}` : line;
  }), `Merge order: ${order.map(show).join(", then ")} (no merge across repositories is atomic; merge and deploy each pull request only after the ones before it; roll back in the other direction)`,
    `Overall: ${labelWords(overall)}${overall === "VERIFIED" ? " (every repository's lines proven on its final tree, and every line that needs several repositories proven with them side by side)" : ""}`];
  return { lines, order, labels, changed };
}
/** The signed composite statement of a program over several repositories (util/composite_seal.ts), in a folder of its own beside the record with a copy of
 *  each receipt it names, so the folder can be checked anywhere: loki verify <record>.composite/composite.json. */
function programStatement(repoDir: string, p: R.Program, progId: string, acc: ReturnType<typeof repoAccount>, expectation: R.ProgramOutcome | null, assignmentCurrent: () => boolean, observed?: R.ProgramRecord["workspace_result"], currentScope?: () => boolean, env = process.env): { file: string; statement: ProgramComposite & Record<string, unknown>; lines: string[] } | null {
  const rec = p.rec, dir = p.path.replace(/\.json$/, ".composite"), all = rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => !x.closing);
  const writers = rec.hub_request?.assignment?.workspace_sha256;
  const assigned = !!currentScope && !!rec.hub_request?.assignment;
  const initialAgreement = rg.planOutcomeState(p);
  if (rg.outcomeAgreementProblem(p, initialAgreement) ||
      (initialAgreement.state === "confirmed" ? initialAgreement.outcome.id : null) !== (expectation?.id ?? null))
    throw new Error("the success agreement changed before preparing the sealed goal");
  const copies = new Map<string, Buffer>();
  const makeReceipts = () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "receipts"), { recursive: true });
  };
  if (!currentScope) makeReceipts();
  const { changed } = acc;
  const steps = changed.map((name): ProgramStep => {
    const r = name === "." ? { path: repoDir, branch: rec.branch ?? "", base_branch: rec.base_branch ?? null } : rec.repos?.[name] ?? null;
    const at = r?.path ?? repoDir, landed = all.filter((x) => (x.repo ?? ".") === name && x.state === "done" && x.result?.receipt && (!currentScope || !x.superseded_by));
    const head = (() => { try { return safeGit(at, ["rev-parse", "--verify", "-q", `refs/heads/${r?.branch ?? ""}^{commit}`]).trim(); } catch { return ""; } })();
    const proofs = landed.flatMap((x) => {
      try {
        const bytes = readFileSync(resolve(repoDir, x.result!.receipt!)), receipt = `receipts/${x.id}.json`;
        if (currentScope) copies.set(receipt, bytes);
        else writeFileSync(join(dir, receipt), bytes);
        const proof = readProof(JSON.parse(bytes.toString("utf8")));
        return [{ part: x.id, phase: x.phase ?? null, verdict: x.result!.verdict, proof, receipt, receipt_sha256: createHash("sha256").update(bytes).digest("hex") }];
      } catch { return []; } // a receipt that is gone proves nothing: the step is held for it
    });
    const label = /^(VERIFIED|FAILED)\b/.exec(acc.labels[name] ?? "")?.[1] as "VERIFIED" | "FAILED" | undefined;
    const touched = [...new Set(landed.flatMap((x) => x.touched ?? []))], owners = [...new Set((touched.length ? touched : [null]).flatMap((f) => ownersOf(at, f)).map((w) => w.owner))].sort();
    const origin = assigned ? approvedSlugOnHost(readOriginUrl(at), env) : originSlug(at) ?? null;
    return { name, title: co.stepWords(name, basename(repoDir)), origin, branch: r?.branch ?? "", base: r?.base_branch ?? null, head, label: label ?? "NOT_PROVEN", owners, proofs };
  });
  const interface_tests = rec.acceptance.filter((l) => l.state !== "dropped" && (l.needs ?? []).length > 0).map((l) => ({ line: l.id, needs: [...l.needs!], passed: lineProven(l) }));
  const calls = (rec.calls ?? []).map((c) => ({ from: c.from, to: c.to, kind: c.kind, name: c.name, path: c.path, line: c.line,
    ...(c.http && { http: c.http }), ...(c.python && { python: c.python }), ...(c.incompleteFor && { incompleteFor: c.incompleteFor }) }));
  const workspace = rec.workspace && (!observed || observed.revision !== rec.workspace.revision)
    ? { name: rec.workspace.name, revision: rec.workspace.revision, members: [], observations: [], held: "the configured workspace checks have not completed" }
    : observed;
  const opened = rec.first_opened;
  const approval = expectation && rec.answers.findLast(a => a.applied && a.text === "go" && a.outcome_id === expectation.id);
  const digest = (s?: string): s is string => !!s && /^[a-f0-9]{64}$/.test(s) && !/^0+$/.test(s);
  const hubApproval = rec.hub_request && rg.hubApproval(rec, expectation?.id);
  if (rec.hub_request && (!hubApproval || !opened || !digest(rec.plan?.sha256) || !digest(rec.frozen?.sha256)))
    throw new Error("the Hub approval no longer matches the work that would be sealed");
  const context = expectation && opened && Number.isFinite(Date.parse(opened)) && new Date(opened).toISOString() === opened
    ? { opened_at: opened, ...(digest(rec.plan?.sha256) ? { plan_sha256: rec.plan.sha256 } : {}),
        ...(digest(rec.frozen?.sha256) ? { frozen_sha256: rec.frozen.sha256 } : {}),
        ...(hubApproval ?? (digest(approval?.plan_revision) ? { approved_revision: approval.plan_revision } : {})),
        ...(rec.workspace_approval ? { workspace_approval: rec.workspace_approval } : {}) } : null;
  if (rec.hub_request && !context) throw new Error("the original Hub opening time is unavailable");
  const body = { run_id: progId, goal_sha256: rg.programKey(rec.goal), ...(expectation ? { expectation_sha256: expectation.id } : {}),
    ...(context ? { goal_context: context } : {}), steps, rollback_order: [...changed].reverse(), calls, interface_tests, ...(workspace ? { workspace } : {}) };
  if (assigned && steps.some(step => !step.origin)) return null;
  if (currentScope && (!currentScope() || (!writers && (steps.length !== 1 || steps[0]?.name !== "." ||
      steps[0].head !== rec.label_on?.tree)) || programVerdict(body) !== "VERIFIED")) return null;
  const agreement = rg.planOutcomeState(p);
  if (rg.outcomeAgreementProblem(p, agreement) ||
      (agreement.state === "confirmed" ? agreement.outcome.id : null) !== (expectation?.id ?? null))
    throw new Error("the success agreement changed before sealing");
  if (!assignmentCurrent()) throw new AssignmentLost();
  const statement = sealProgramComposite(body);
  const file = join(dir, "composite.json");
  const verification = statement.verification as { jwt?: string | null } | undefined;
  if (currentScope && (!currentScope() || !verification?.jwt || existsSync(file))) return null;
  if (currentScope) {
    if (assigned) {
      // Preserve any previous partial seal for explicit reconciliation.
      if (existsSync(dir)) return null;
      mkdirSync(dir);
      mkdirSync(join(dir, "receipts"));
    } else makeReceipts();
    for (const [receipt, bytes] of copies) writeFileSync(join(dir, receipt), bytes, assigned ? { flag: "wx" } : undefined);
  }
  const latestAgreement = rg.planOutcomeState(p);
  if (rg.outcomeAgreementProblem(p, latestAgreement) ||
      (latestAgreement.state === "confirmed" ? latestAgreement.outcome.id : null) !== (expectation?.id ?? null))
    throw new Error("the success agreement changed while sealing");
  if (!assignmentCurrent()) throw new AssignmentLost();
  if (currentScope && !currentScope()) return null;
  writeFileSync(file, `${JSON.stringify(statement, null, 2)}\n`, assigned ? { flag: "wx" } : undefined);
  return { file, statement, lines: programCompositeLines(statement) };
}
/** A receipt named without this machine's paths: its run folder name and the sha256 of its bytes (a repository-relative path is kept as it is). */
function receiptRef(repoDir: string, path: string | null | undefined): string {
  if (!path) return "none";
  const abs = resolve(repoDir, path); let sha = ""; try { sha = createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 16); } catch { /* unreadable: named only */ }
  const name = abs.startsWith(`${repoDir}${sep}`) ? relPath(repoDir, abs) : `run ${basename(dirname(abs))}`;
  return `${name}${sha ? ` (receipt sha256:${sha})` : ""}`;
}
/** Fleet lane 10: the pull request body of a program, from the same state the account reads: the goal, the label and the (base, tree) it was computed
 *  on, every part with its outcome and receipt, every goal line with the receipt that proved it on which tree, and what is not proven. No local paths. */
/** The choice list a question ends with: from the bracket its last one closes, so a "(1." in the question or in a choice is not read as its start. "" when unclear. */
function choiceList(text: string): string {
  let depth = 0, at = text.length - 1;
  for (; at >= 0; at--) { if (text[at] === ")") depth++; else if (text[at] === "(" && --depth === 0) break; }
  const list = at < 0 ? "" : text.slice(at, text.lastIndexOf("; with no answer"));
  return list.startsWith("(1. ") ? list : "";
}

/** What the goal's own words state of an agreement, without any term signed terms replaced: the approval covers what is shown, never words that are not in use. */
function goalWordsInForce(goal: string, under: R.Agreement): R.Agreement {
  const own = ag.makeAgreement({ goal });
  for (const k of ["owner", "baseline", "deadline", "customers", "constraints", "exceptions", "reversal"] as const) if (!isDeepStrictEqual(own[k], under[k])) delete own[k];
  if (under.deadline !== undefined) delete own.deadline_unread;
  return { ...own, limits: under.limits, approval: under.approval };
}

function programPrBody(repoDir: string, progId: string, goal: string, rec: R.ProgramRecord, state: ProgramState,
  res: { outcome: string; caps: string[] }, w: { target: string; baseNow: string; tipNow: string; multi?: string[]; repoName?: string; st?: { branch?: string | null; base_branch?: string | null; label_on?: { base: string | null; tree: string } | null } }): string {
  const st = w.st ?? rec, lb = st.label_on ?? null, open = rec.acceptance.filter((l) => !lineProven(l));
  return [
    `## Loki program ${progId}: ${labelWords(res.outcome)}${w.repoName ? ` (repository ${w.repoName})` : ""}`, "",
    `Asked: ${oneLineText(goal).slice(0, 1000)}`, "",
    lb ? `The label was computed on tree ${lb.tree.slice(0, 12)} of ${st.branch}${lb.base ? `, with ${st.base_branch ?? w.target} at ${lb.base.slice(0, 12)} merged in` : ""}.${lb.base && w.baseNow && w.baseNow !== lb.base ? ` ${st.base_branch} has moved to ${w.baseNow.slice(0, 12)} since, so the label describes that tree, not the newest ${st.base_branch}.` : ""}${w.tipNow && w.tipNow !== lb.tree ? " The program branch has moved since, so this pull request is a draft." : ""}`
      : "No closing check ran, so no tree carries a label.", "",
    ...(w.multi ? ["### Repositories", ...w.multi.map((x) => `- ${x.trim()}`), ""] : []),
    "### Parts",
    ...state.parts.map((x) => `- ${x.id} (round ${x.wave}): ${labelWords(oneLineText(x.outcome))}${x.landed ? ", landed" : ""}${x.superseded_by ? `, superseded by ${x.superseded_by}` : ""}; ${receiptRef(repoDir, x.receipt)}`), "",
    ...((a) => (a.length ? ["### Agreement", ...a.map((l) => `- ${quoteSafe(noLocalPaths(l, repoDir))}`), ""] : []))(rec.agreement ? ag.agreementPrLines(goalWordsInForce(goal, rec.agreement)) : []), // the goal's own words only: signed terms stay off a pull request
    "### Goal lines",
    ...rec.acceptance.map((l) => `- ${l.id} ${lineProven(l) && l.proven_by ? `proven by part ${l.proven_by.part}, ${receiptRef(repoDir, l.proven_by.receipt)}${l.proven_on ? `, on tree ${l.proven_on.tree.slice(0, 12)}` : ""}${l.proven_across ? `, with ${Object.keys(l.proven_across).join(" and ")} side by side` : ""}` : l.state === "dropped" ? `dropped: ${oneLineText(l.reason ?? "no reason")}` : l.state === "proven" ? `open (it needs ${(l.needs ?? []).join(", ")} side by side and was not proven so)` : "open"}: ${oneLineText(l.text)}`), "",
    ...deliveryNotes(rec, (repo, path) => { const r = repo === co.HOME_REPO ? { path: repoDir, branch: rec.branch } : rec.repos?.[repo]; try { return r?.branch ? safeGit(r.path, ["show", `${r.branch}:${path}`]) : null; } catch { return null; } }),
    ...(res.outcome === "VERIFIED" ? [] : ["### Not proven", ...open.map((l) => `- ${l.id} ${l.state}: ${oneLineText(l.text)}`), ...res.caps.slice(0, 20).map((c) => `- ${oneLineText(c)}`), ""]),
    `Merge into ${w.target}. Written by Loki from the program record; every line above is read from it.`, "",
  ].join("\n");
}
/** Fleet lane 10: push the program branch and open (or find and update) its one pull request into the target, through the same push script and helpers a
 *  run's own pull request uses (engine10/stages/pr.ts runPushPr, refreshPr): the pinned origin, the default-branch refusal, the open-pull-request lookup
 *  before a create (safe to repeat after a crash). A draft unless the label is VERIFIED and was computed on the tip being pushed. Never pushes a branch
 *  that changes nothing against the target. The result is written to the record. */
async function programPublish(repoDir: string, p: R.Program, a: { target: string; tipNow: string; outcome: string; title: string; bodyFile: string; /** always a draft: merging it before the callers are deployed breaks them */ hold?: boolean; st?: { branch?: string | null; label_on?: { tree: string } | null; publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string } } }):
  Promise<{ ok: true; url: string; draft: boolean; existing: boolean | null; note: string | null } | { ok: false; why: string }> {
  const rec = a.st ?? p.rec, pub = rec.publish!, branch = rec.branch ?? "", g = (x: string[]): string => { try { return safeGit(repoDir, x).trim(); } catch { return ""; } };
  if (!branch.startsWith("loki/prog-") || branch === a.target) return { ok: false, why: `the program branch ${branch || "(none)"} is not a Loki program branch, and Loki never pushes to the target ${a.target}` };
  if (!a.tipNow) return { ok: false, why: `the program branch ${branch} does not exist in this checkout` };
  const baseSha = g(["rev-parse", "--verify", "-q", `refs/heads/${a.target}^{commit}`]);
  if (baseSha && g(["diff", "--name-only", baseSha, a.tipNow, "--", ".", ":(exclude).loki"]) === "") return { ok: false, why: `${branch} has no change against ${a.target}, so there is nothing to review` };
  if (!existsSync(a.bodyFile)) return { ok: false, why: "the pull request body could not be written" };
  const pr = await import("../engine10/stages/pr.ts");
  const onOrigin = g(["rev-parse", "--verify", "-q", `refs/remotes/origin/${a.target}`]) !== "" && !pr.otherHost(pub.origin); // --base only for a target the origin is known to have (fork mode refuses it, and so may a host that is not GitHub); else the origin's default
  const r = await pr.runScannedPushPr({ repoDir, branch, title: a.title, bodyFile: a.bodyFile, draft: a.outcome !== "VERIFIED" || !rec.label_on || rec.label_on.tree !== a.tipNow || a.hold === true, pinnedOrigin: pub.origin, ...(onOrigin ? { base: a.target } : {}), scanBase: g(["merge-base", `refs/heads/${a.target}`, a.tipNow]) });
  if (!r.ok) return { ok: false, why: r.reason };
  const draft = r.draft !== false;
  let note: string | null = null;
  if (r.existing === true) { const u = await pr.refreshPr({ repoDir, branch, bodyFile: a.bodyFile, url: r.url, pinnedOrigin: pub.origin, keepDraft: draft, title: a.title }); if (!u.ok) note = `its body was not updated: ${u.reason}`; }
  rec.publish = { origin: pub.origin, url: r.url, draft, head: a.tipNow, at: new Date().toISOString() };
  try { rg.writeProgram(p.path, p.rec); } catch (e) { note = `${note ? `${note}; ` : ""}the record could not be written (${(e as Error).message}); a later start finds the same pull request`; }
  return { ok: true, url: r.url, draft, existing: r.existing, note };
}
