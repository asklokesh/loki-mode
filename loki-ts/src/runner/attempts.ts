// 11.3.0 T5: `loki start --attempts N` v1. Runs N independent attempts in separate git worktrees,
// picks the winner by the most EXECUTED passing checks from each attempt's recorded verify results
// (a check counts only when it passed and actually ran; not_run, skipped and n=0 never count),
// applies the winner to the primary tree, and writes an attempts receipt that names every loser.
// All side effects go through AttemptDeps so the selection, cleanup and receipt are unit-testable.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { verifyReceipt } from "../engine10/verify_cmd.ts";
import { safeGit, safeGitSpawn, tokenFreeEnv } from "../util/safe_git.ts";
import { redactSecrets } from "../util/redact.ts";
import { noLocalPaths } from "../engine10/hold_labels.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { pidGone, processStartTime } from "../util/run_pid.ts";
import { outcomeOf } from "../features/receipt_dsse.ts";

export const MAX_ATTEMPTS = 5;
const PUSH_SH = join(REPO_ROOT, "autonomy/lib/engine10-push.sh");

export interface AttemptCheck {
  name: string;
  result: "pass" | "fail" | "not_run" | "flaky" | string;
  n?: number; // executed test count when recorded; n === 0 means nothing executed
}
export interface AttemptOutcome {
  id: number; // 1-based attempt id
  exit: number;
  /** null = the attempt sealed no engine10 receipt: NOT PROVEN, never scored as 0. */
  checks: AttemptCheck[] | null;
  /** The attempt's own engine10 receipt, when one was sealed (shown on the attempts receipt). */
  engine10?: { run_id: string; receipt_sha256: string; outcome: string; /** Preserved copy of the run dir (survives worktree removal); verify with loki verify. */ preserved_path?: string };
  /** Why checks is null, stated truthfully (no receipt, failed verification, or a sealed non-passing outcome). */
  unproven_reason?: string;
}
export interface LoserRecord {
  attempt_id: number;
  executed_passing: number;
  executed_failing: number;
  why_lost: string;
}
export interface AttemptsReceipt {
  schema: "loki.attempts.receipt/1";
  requested: number;
  ran: number;
  /** Attempts run one after another in their own worktrees; only the 1-5 bound limits N. */
  attempts: { attempt_id: number; exit: number; engine10: AttemptOutcome["engine10"] | null }[];
  pr: { mode: "opened" | "skipped_no_pr" | "failed" | "not_applicable"; url?: string; error?: string };
  base_sha: string;
  winner: { attempt_id: number; executed_passing: number; executed_failing: number; tie: boolean } | null;
  applied: boolean;
  no_winner_reason?: string;
  /** Attempts whose worktree could not be created; they did not run and are not counted in `ran`. */
  setup_failed?: { attempt_id: number; error: string }[];
  losers: LoserRecord[];
  /** Each attempt's change as a patch against base_sha, kept after its worktree is removed. An attempt that changed nothing has none. */
  patches?: { attempt_id: number; path: string }[];
  cleanup: { path: string; removed: boolean; error?: string }[];
}

export interface AttemptDeps {
  repoDir: string;
  receiptDir: string;
  baseSha(): string;
  /** Opens the PR for the winner (normal PR behavior). Undefined when the user passed --no-pr. Returns the PR url. */
  openPr?(winnerWorktree: string, baseSha: string, chosen: PrFacts): string | Promise<string>;
  /** Writes attempt `id`'s change to a patch file and returns its path; null when it changed nothing. Throws when it cannot be saved, and the worktree is then kept. */
  savePatch?(id: number, worktree: string, baseSha: string): string | null;
  /** Runs before attempt 1; throws when the PR could not be opened anyway (unusable pinned origin), so no attempts are wasted. */
  preflight?(): void;
  /** Console output; defaults to stdout. */
  print?(line: string): void;
  createWorktree(path: string, baseSha: string): void;
  removeWorktree(path: string): void;
  /** Runs one attempt inside its worktree and returns its recorded verify checks. May throw. */
  runAttempt(id: number, worktree: string): Promise<AttemptOutcome>;
  applyWinner(worktree: string, baseSha: string): void;
  /** The set is under way in `container`, and it is over: what tells a killed set from one still working (stoppedAttempts). */
  began?(container: string): void;
  applied?(): void;
  ended?(): void;
  makeContainer(): string;
  removeContainer(path: string): void;
  writeReceipt(dir: string, r: AttemptsReceipt): string;
  /** The unchanged single-attempt path (N=1). */
  runDirect(): Promise<number>;
}

/** What the winner's pull request says about the choice. */
export interface PrFacts { requested: number; ran: number; winner: NonNullable<Selection["winner"]>; losers: LoserRecord[] }

export function attemptsPrBody(f: PrFacts): string {
  const w = f.winner, clean = (s: string): string => noLocalPaths(redactSecrets(s)).replace(/\s+/g, " ").slice(0, 300);
  return [
    `Winner of a \`loki start --attempts\` run: attempt ${w.attempt_id}, with ${w.executed_passing} executed passing check(s) and ${w.executed_failing} failing${w.tie ? ", chosen on a tie (lowest attempt number)" : ""}. ${f.ran} of ${f.requested} requested attempts ran.`,
    ...(f.losers.length ? ["", "Not chosen:", ...f.losers.map((l) => `- attempt ${l.attempt_id}: ${clean(l.why_lost)}`)] : []),
    "", "Each attempt's receipt and change are kept on the machine that ran it.",
  ].join("\n") + "\n";
}

const executedPass = (c: AttemptCheck): boolean => c.result === "pass" && (c.n === undefined || c.n > 0);
const executedFail = (c: AttemptCheck): boolean => c.result === "fail";

export function countChecks(checks: AttemptCheck[] | null): { passing: number; failing: number } {
  let passing = 0;
  let failing = 0;
  for (const c of checks ?? []) {
    if (executedPass(c)) passing++;
    else if (executedFail(c)) failing++;
  }
  return { passing, failing };
}

export interface Selection {
  winner: { attempt_id: number; executed_passing: number; executed_failing: number; tie: boolean } | null;
  losers: LoserRecord[];
  no_winner_reason?: string;
}

/** Most executed passing checks wins; a tie goes to the lowest attempt id and is stated as a tie. */
export function selectWinner(outcomes: AttemptOutcome[], errored: Map<number, string> = new Map()): Selection {
  const rows = outcomes.map((o) => ({ id: o.id, ...countChecks(o.checks) })).sort((a, b) => a.id - b.id);
  const unproven = new Set(outcomes.filter((o) => o.checks === null).map((o) => o.id));
  const unprovenWhy = new Map(outcomes.filter((o) => o.unproven_reason).map((o) => [o.id, o.unproven_reason as string]));
  const eligible = rows.filter((r) => !errored.has(r.id) && !unproven.has(r.id));
  const best = eligible.reduce((m, r) => Math.max(m, r.passing), 0);
  const losersOf = (winId: number | null): LoserRecord[] =>
    rows
      .filter((r) => r.id !== winId)
      .map((r) => ({
        attempt_id: r.id,
        executed_passing: r.passing,
        executed_failing: r.failing,
        why_lost: errored.has(r.id)
          ? `attempt errored: ${errored.get(r.id)}`
          : unproven.has(r.id)
            ? `NOT PROVEN: ${unprovenWhy.get(r.id) ?? "no engine10 receipt was sealed"}`
            : winId === null
            ? "no attempt had an executed passing check"
            : r.passing === best
              ? `tied on ${best} executed passing checks; lowest attempt id (${winId}) wins the tie`
              : `fewer executed passing checks (${r.passing} < ${best})`,
      }));
  if (unproven.size === outcomes.length) {
    return { winner: null, losers: losersOf(null), no_winner_reason: "BLOCKED: no attempt produced a VERIFIED engine10 receipt with a passing outcome, so nothing can be scored; nothing was applied" };
  }
  if (best === 0) {
    return { winner: null, losers: losersOf(null), no_winner_reason: "no attempt recorded an executed passing check; nothing was applied" };
  }
  const top = eligible.filter((r) => r.passing === best);
  const w = top[0]!;
  return { winner: { attempt_id: w.id, executed_passing: w.passing, executed_failing: w.failing, tie: top.length > 1 }, losers: losersOf(w.id) };
}

/** Console summary of an attempts receipt: requested, ran, winner and why, losers. One line for any degradation. */
export function formatAttemptsSummary(r: AttemptsReceipt): string[] {
  const out = [`Attempts:   requested ${r.requested}, ran ${r.ran}`];
  if (r.ran < r.requested) {
    const why = (r.setup_failed ?? []).map((s) => `attempt ${s.attempt_id} worktree failed: ${s.error}`).join("; ");
    out.push(`Degraded:   only ${r.ran} of ${r.requested} attempts ran${why ? ` (${why})` : ""}`);
  }
  for (const a of r.attempts) out.push(`  attempt ${a.attempt_id}: ${a.engine10 ? `engine10 ${a.engine10.outcome}, receipt sha256:${a.engine10.receipt_sha256.slice(0, 12)}${a.engine10.preserved_path ? `, kept at ${a.engine10.preserved_path}` : ""}` : "NOT PROVEN (no sealed engine10 receipt)"}`);
  if (r.winner) {
    out.push(`Winner:     attempt ${r.winner.attempt_id} with ${r.winner.executed_passing} executed passing check(s)${r.winner.tie ? ", chosen on a tie (lowest attempt id)" : ""}${r.applied ? ", applied to the working tree" : ""}`);
  } else out.push(`Winner:     none (${r.no_winner_reason ?? "no attempt qualified"})`);
  const kept = r.winner && !r.applied ? r.cleanup.find((c) => !c.removed && basename(c.path) === `attempt-${r.winner!.attempt_id}`) : undefined;
  if (kept) out.push(`Kept:       the winner was not applied; its work is in ${kept.path} (a git worktree with its branch checked out)`);
  for (const l of r.losers) out.push(`Loser:      attempt ${l.attempt_id}: ${l.why_lost}`);
  const others = (r.patches ?? []).filter((x) => !r.applied || x.attempt_id !== r.winner?.attempt_id);
  for (const x of others) out.push(`Change:     attempt ${x.attempt_id}: ${x.path}`);
  if (others.length) out.push(`            to use one instead: git apply <that file> on a clean checkout of ${r.base_sha.slice(0, 12)}`);
  out.push(r.pr.mode === "opened" ? `PR:         ${r.pr.url ?? "opened"}` : r.pr.mode === "failed" ? `PR:         FAILED: ${r.pr.error ?? "unknown"}` : r.pr.mode === "skipped_no_pr" ? "PR:         none (--no-pr)" : "PR:         none (no winner)");
  return out;
}

export async function runAttempts(n: number, deps: AttemptDeps): Promise<number> {
  if (n <= 1) return deps.runDirect(); // N=1 is the plain single engine10 run
  try {
    deps.preflight?.();
  } catch (e) {
    (deps.print ?? ((l: string) => void process.stdout.write(`${l}\n`)))(`No attempts run: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  let pr: AttemptsReceipt["pr"] = { mode: "not_applicable" };
  const baseSha = deps.baseSha();
  const container = deps.makeContainer();
  deps.began?.(container);
  const created: string[] = [];
  const outcomes: AttemptOutcome[] = [];
  const errored = new Map<number, string>();
  const setupFailed: { attempt_id: number; error: string }[] = [];
  const cleanup: AttemptsReceipt["cleanup"] = [];
  const patches: NonNullable<AttemptsReceipt["patches"]> = [];
  const print = deps.print ?? ((l: string) => void process.stdout.write(`${l}\n`));
  // Said before anything starts: where the work happens and what reaches the person's checkout.
  print(`Attempts:   ${n} attempts from commit ${baseSha.slice(0, 12)} (uncommitted changes are not in them), each in its own git worktree under ${container}. The winner's change is then applied to your working tree${deps.openPr ? " and opened as a draft pull request" : ""}.`);
  let selection: Selection = { winner: null, losers: [] };
  let applied = false;
  let failure: unknown;
  try {
    for (let id = 1; id <= n; id++) {
      const wt = join(container, `attempt-${id}`);
      try {
        deps.createWorktree(wt, baseSha);
      } catch (e) {
        setupFailed.push({ attempt_id: id, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      created.push(wt);
      try {
        outcomes.push(await deps.runAttempt(id, wt));
      } catch (e) {
        errored.set(id, e instanceof Error ? e.message : String(e));
        outcomes.push({ id, exit: 1, checks: null });
      }
    }
    selection = selectWinner(outcomes, errored);
    if (selection.winner) {
      const winWt = join(container, `attempt-${selection.winner.attempt_id}`);
      deps.applyWinner(winWt, baseSha);
      applied = true;
      deps.applied?.(); // a set killed from here on has changed the working tree
      if (!deps.openPr) pr = { mode: "skipped_no_pr" };
      else {
        try {
          pr = { mode: "opened", url: await deps.openPr(winWt, baseSha, { requested: n, ran: outcomes.length, winner: selection.winner, losers: selection.losers }) };
        } catch (e) {
          pr = { mode: "failed", error: e instanceof Error ? e.message : String(e) };
        }
      }
    }
  } catch (e) {
    failure = e;
  } finally {
    // A winner that could not be applied exists only in its worktree and branch: both stay, and the summary says where.
    const keep = selection.winner && !applied ? join(container, `attempt-${selection.winner.attempt_id}`) : null;
    for (const p of created) {
      const id = Number(basename(p).slice("attempt-".length));
      let unsaved = "";
      try {
        const path = deps.savePatch?.(id, p, baseSha);
        if (path) patches.push({ attempt_id: id, path });
      } catch (e) {
        unsaved = e instanceof Error ? e.message : String(e);
      }
      if (unsaved && p !== keep && !(applied && id === selection.winner?.attempt_id)) {
        cleanup.push({ path: p, removed: false, error: `kept: its change could not be saved: ${unsaved}` });
        continue;
      }
      if (p === keep) {
        cleanup.push({ path: p, removed: false, error: "kept: the winner was not applied" });
        continue;
      }
      try {
        deps.removeWorktree(p);
        cleanup.push({ path: p, removed: true });
      } catch (e) {
        cleanup.push({ path: p, removed: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    try {
      deps.removeContainer(container);
    } catch {
      // left in place when not empty; the cleanup entries above record which worktree failed
    }
    deps.ended?.(); // whatever stayed is said by the record and summary below, not as a stopped set
  }
  const receipt: AttemptsReceipt = {
    schema: "loki.attempts.receipt/1", requested: n, ran: outcomes.length, attempts: outcomes.map((o) => ({ attempt_id: o.id, exit: o.exit, engine10: o.engine10 ?? null })), pr, base_sha: baseSha,
    winner: selection.winner, applied,
    ...(setupFailed.length ? { setup_failed: setupFailed } : {}),
    ...(selection.no_winner_reason ? { no_winner_reason: selection.no_winner_reason } : failure ? { no_winner_reason: `apply failed: ${String(failure)}` } : {}),
    losers: selection.losers, ...(patches.length ? { patches } : {}), cleanup,
  };
  const recorded = deps.writeReceipt(deps.receiptDir, receipt);
  for (const l of formatAttemptsSummary(receipt)) print(l);
  for (const c of cleanup) if (!c.removed && c.error?.startsWith("kept: its change")) print(`Kept:       ${c.path} (${c.error})`);
  print(`Record:     ${recorded}`);
  if (pr.mode === "failed") return 1;
  if (failure) throw failure;
  if (cleanup.some((c) => !c.removed && !c.error?.startsWith("kept: its change"))) return 1; // a worktree kept for its change is said above, and does not fail the set
  if (!applied || !selection.winner) return 1;
  return outcomes.find((o) => o.id === selection.winner!.attempt_id)?.exit === 0 ? 0 : 1;
}

// ---- production deps -------------------------------------------------------------------------

/** Always token-free: credentials only ever reach the push-pr child (see openPr). */
export function git(cwd: string, args: string[], input?: string | Buffer): string {
  return safeGit(cwd, args, { input, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

/** Checks from the attempt's own engine10 receipt. seal.ts writes join(runDir, "receipt.json") with runDir = <repo>/.loki/runs/<runId>
 *  (supervisor.ts). Only the NEWEST run dir is read (no fallback to an older run), and only when verifyReceipt says VERIFIED and the run
 *  outcome is VERIFIED or ALREADY_SATISFIED: an unsigned, forged, tampered or BLOCKED receipt is NOT PROVEN.
 *  A pass there already means n>0 executed (FC-16). null = NOT PROVEN. */
export async function assessAttempt(worktree: string, verify: (receiptPath: string) => Promise<{ verdict: string }> = verifyReceipt): Promise<{ checks: AttemptCheck[] | null; reason?: string }> {
  const runs = join(worktree, ".loki", "runs");
  if (!existsSync(runs)) return { checks: null, reason: "no engine10 receipt was sealed" };
  const dirs = readdirSync(runs).filter((d) => statSync(join(runs, d)).isDirectory()).sort();
  const newest = dirs[dirs.length - 1];
  if (newest === undefined) return { checks: null, reason: "no engine10 receipt was sealed" };
  const f = join(runs, newest, "receipt.json");
  if (!existsSync(f)) return { checks: null, reason: "no engine10 receipt was sealed" };
  try {
    const verdict = (await verify(f)).verdict;
    if (verdict !== "VERIFIED") return { checks: null, reason: `the sealed engine10 receipt failed verification (${verdict})` };
    const j = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown> & { checks?: AttemptCheck[]; reason?: string };
    const outcome = outcomeOf(j);
    if (outcome !== "VERIFIED" && outcome !== "ALREADY_SATISFIED") {
      const why = typeof j.reason === "string" && j.reason !== "" ? ` (engine10 reason: ${j.reason})` : "";
      return { checks: null, reason: `engine10 sealed a receipt with outcome ${outcome}${why}` };
    }
    return Array.isArray(j.checks) ? { checks: j.checks } : { checks: null, reason: "the sealed receipt records no checks" };
  } catch {
    return { checks: null, reason: "the sealed engine10 receipt could not be read" };
  }
}

/** Run id, receipt hash and outcome of the newest engine10 receipt, shown on the attempts receipt. */
export function readEngine10Ref(worktree: string): AttemptOutcome["engine10"] | undefined {
  try {
    const runs = join(worktree, ".loki", "runs");
    const dirs = readdirSync(runs).filter((d) => statSync(join(runs, d)).isDirectory()).sort();
    const id = dirs[dirs.length - 1];
    if (!id) return undefined;
    const j = JSON.parse(readFileSync(join(runs, id, "receipt.json"), "utf8")) as Record<string, unknown>;
    return typeof j["receipt_sha256"] === "string" ? { run_id: id, receipt_sha256: j["receipt_sha256"], outcome: outcomeOf(j) } : undefined;
  } catch {
    return undefined;
  }
}

const RUNNING_FILE = "running.json";
/** What `loki status` says of a set of attempts whose process ended before it did (killed, crashed, the computer restarted): their worktrees are still there
 *  and nothing goes on with them. One line per set; none while the process lives or once the worktrees are gone. */
export function stoppedAttempts(lokiDir: string): string[] {
  const root = join(lokiDir, "attempts"), out: string[] = [];
  let ids: string[] = []; try { ids = readdirSync(root).sort(); } catch { return out; }
  for (const id of ids) {
    try {
      const r = JSON.parse(readFileSync(join(root, id, RUNNING_FILE), "utf8")) as { pid: number; start: string | null; container: string; applied?: boolean };
      const now = pidGone(r.pid) ? null : processStartTime(r.pid);
      if (!pidGone(r.pid) && (now === null || r.start === null || now === r.start)) continue; // alive, or it cannot be told
      const left = readdirSync(r.container).filter((n) => n.startsWith("attempt-"));
      if (left.length) out.push(`Attempts started ${id.slice(0, 10)} ${id.slice(11, 16).replace("-", ":")} UTC ${r.applied ? "stopped after the winner's change was applied to your working tree; whether a pull request was opened for it is not recorded" : "stopped before a winner was picked. Nothing was applied"}, and they do not go on by themselves. Their work is in ${r.container} (${left.length} git worktree${left.length === 1 ? "" : "s"}); remove each with git worktree remove --force when you have what you need.`);
    } catch { /* no record, or its worktrees are gone */ }
  }
  return out;
}

function attemptBranch(p: string): string {
  return `loki-attempt/${basename(dirname(p))}-${basename(p)}`;
}

/** One source of truth: engine10-push.sh check-origin applies exactly the validation push-pr does (no network, no token). */
export function pinnedOriginUsable(origin: string): boolean {
  if (!origin) return false;
  const env = { ...tokenFreeEnv(process.env), _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin };
  return spawnSync("bash", [PUSH_SH, "check-origin"], { env, encoding: "utf8", timeout: 30_000 }).status === 0;
}

/** A hung gh/push must not stall the attempt forever; check-origin has 30s, a real push gets longer. Env override is for tests. */
function pushPrTimeoutMs(): number {
  const n = Number(process.env["LOKI_PUSH_PR_TIMEOUT_MS"]);
  return Number.isFinite(n) && n > 0 ? n : 300_000;
}

export function productionDeps(repoDir: string, runDirect: () => Promise<number>, runInWorktree: (id: number, wt: string) => Promise<number>, opts: { noPr?: boolean } = {}): AttemptDeps {
  const lokiDir = process.env["LOKI_DIR"] ?? resolve(repoDir, ".loki");
  const receiptDir = join(lokiDir, "attempts", new Date().toISOString().replace(/[:.]/g, "-"));
  // Pinned once, in memory, before any attempt runs: attempt worktrees share .git/config, so an agent can rewrite origin later.
  // The raw configured URL (not `remote get-url`, which applies insteadOf) is what the push and gh --repo are derived from.
  const winnerBranch = `loki-attempts/${basename(receiptDir)}-winner`;
  let pinnedOrigin = "";
  if (!opts.noPr) { try { pinnedOrigin = git(repoDir, ["config", "--get", "remote.origin.url"]).trim(); } catch { /* no origin: openPr refuses */ } }
  // The attempt's whole change against base. The engine commits on the attempt branch, so it is base..working tree, stragglers staged too.
  const changeOf = (wt: string, base: string): Buffer => {
    // `git add` exits nonzero when only gitignored .loki matches the pathspec; that is not a failure here.
    try {
      git(wt, ["add", "-A", "--", ".", ":(exclude).loki"]);
    } catch {
      // nothing stageable
    }
    // Bytes, not a string: a file that is not UTF-8 must reach the primary tree unchanged.
    const diff = safeGitSpawn(wt, ["diff", "--cached", "--binary", "--no-color", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/", base]);
    if (diff.status !== 0) throw new Error(`git diff of the attempt failed: ${diff.error?.message ?? String(diff.stderr ?? "").trim()}`);
    return diff.stdout;
  };
  return {
    repoDir,
    receiptDir,
    savePatch: (id, wt, base) => {
      const diff = changeOf(wt, base);
      if (diff.length === 0) return null;
      const text = diff.toString("utf8");
      if (redactSecrets(text) !== text) throw new Error("it reads like it holds a secret, so no patch file was written");
      mkdirSync(receiptDir, { recursive: true });
      const f = join(receiptDir, `attempt-${id}.patch`);
      writeFileSync(f, diff, { mode: 0o600 });
      return f;
    },
    baseSha: () => git(repoDir, ["rev-parse", "HEAD"]).trim(),
    // engine10 refuses a detached HEAD, so each attempt gets its own throwaway branch, deleted with the worktree.
    createWorktree: (p, base) => {
      git(repoDir, ["worktree", "add", "-b", attemptBranch(p), p, base]);
    },
    removeWorktree: (p) => {
      // engine10 switches the worktree onto its own loki/<runId> branch; capture it so both throwaway branches go with the worktree.
      let current = "";
      try {
        current = git(p, ["symbolic-ref", "-q", "--short", "HEAD"]).trim();
      } catch {
        // detached or already gone
      }
      git(repoDir, ["worktree", "remove", "--force", p]);
      git(repoDir, ["branch", "-D", attemptBranch(p)]);
      if (current.startsWith("loki/")) git(repoDir, ["branch", "-D", current]);
      try { git(repoDir, ["branch", "-D", "--", winnerBranch]); } catch { /* only exists after openPr */ }
    },
    runAttempt: async (id, wt) => {
      const exit = await runInWorktree(id, wt);
      const ref = readEngine10Ref(wt);
      const a = await assessAttempt(wt);
      if (ref) {
        // The worktree is removed afterwards; keep the sealed run dir so the cited receipt can still be checked.
        try {
          const dest = join(receiptDir, `attempt-${id}`);
          mkdirSync(dest, { recursive: true });
          cpSync(join(wt, ".loki", "runs", ref.run_id), join(dest, ref.run_id), { recursive: true });
          ref.preserved_path = join(dest, ref.run_id);
        } catch {
          // preservation is best effort; the summary then omits the kept path
        }
      }
      return { id, exit, checks: a.checks, ...(a.reason ? { unproven_reason: a.reason } : {}), ...(ref ? { engine10: ref } : {}) };
    },
    applyWinner: (wt, base) => {
      const diff = changeOf(wt, base);
      // At the top of the checkout: run from a subfolder, `git apply` skips every file outside it and exits 0.
      if (diff.length > 0) git(git(repoDir, ["rev-parse", "--show-toplevel"]).replace(/\n$/, ""), ["apply", "--whitespace=nowarn"], diff);
    },
    ...(opts.noPr ? {} : {
      preflight: () => {
        if (!pinnedOriginUsable(pinnedOrigin)) throw new Error("the pinned origin is missing or is neither a GitHub URL nor a local bare repo, so no PR could be opened; use --no-pr");
      },
      // Only the winner's engine10 branch is pushed, and only by engine10-push.sh push-pr (_loki_trusted_push): origin is the value
      // pinned above, the fetch runs into a fresh template-less repo and gh runs neutral. This code never runs git push or gh itself.
      openPr: async (wt: string, base: string, chosen: PrFacts) => {
        if (!pinnedOrigin) throw new Error("no PR opened: the origin pinned before the attempts is missing");
        // Stragglers the engine left uncommitted ride on the branch (nothing stageable exits nonzero; not a failure).
        try { git(wt, ["add", "-A", "--", ".", ":(exclude).loki"]); } catch { /* nothing stageable */ }
        const dirty = (() => { try { git(wt, ["diff", "--cached", "--quiet"]); return false; } catch { return true; } })();
        if (dirty) {
          const unset = (key: string): boolean => { try { return git(wt, ["config", key]).trim() === ""; } catch { return true; } }; // git config exits 1 when unset
          const ident = [...(unset("user.name") ? ["-c", "user.name=Loki"] : []), ...(unset("user.email") ? ["-c", "user.email=loki@autonomi.dev"] : [])];
          git(wt, [...ident, "commit", "-q", "-m", "loki: attempts winner uncommitted changes"]);
        }
        // The pushed ref name is chosen here, never read from the agent-writable HEAD: a hostile winner could name its branch
        // after an existing operator branch (release/*, gh-pages) and fast-forward it.
        git(wt, ["branch", "-f", "--", winnerBranch, "HEAD"]);
        const branch = winnerBranch;
        const { pushScanNoteLine, scanBeforePush } = await import("../engine10/stages/pr.ts"), scan = await scanBeforePush({ repoDir: wt, base, ref: `refs/heads/${branch}`, branch }); // PUSH-SCAN: the stragglers above included
        if (scan.refusal) throw new Error((await import("../engine10/stages/seal.ts")).secretPushLine(scan.refusal));
        if (scan.note) process.stderr.write(pushScanNoteLine(scan.note, branch)); // the pull request is a draft already
        mkdirSync(receiptDir, { recursive: true });
        const bodyFile = join(receiptDir, "pr-body.md");
        writeFileSync(bodyFile, attemptsPrBody(chosen));
        const env: NodeJS.ProcessEnv = { ...process.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: pinnedOrigin };
        const r = spawnSync("bash", [PUSH_SH, "push-pr", wt, branch, `Loki attempts winner (${branch})`, bodyFile, "--draft"], { env, encoding: "utf8", timeout: pushPrTimeoutMs(), killSignal: "SIGKILL" });
        if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`no PR opened: engine10-push.sh push-pr timed out after ${pushPrTimeoutMs()}ms`);
        if (r.status !== 0) throw new Error(`no PR opened: engine10-push.sh push-pr failed (exit ${r.status}): ${(r.stderr ?? "").trim()}`);
        return (r.stdout ?? "").trim().split("\n").pop() ?? "";
      },
    }),
    makeContainer: () => mkdtempSync(join(tmpdir(), "loki-attempts-")),
    began: (container) => {
      mkdirSync(receiptDir, { recursive: true });
      writeFileSync(join(receiptDir, RUNNING_FILE), `${JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), container })}\n`, { mode: 0o600 });
    },
    applied: () => {
      try { const at = join(receiptDir, RUNNING_FILE); writeFileSync(at, `${JSON.stringify({ ...JSON.parse(readFileSync(at, "utf8")), applied: true })}\n`, { mode: 0o600 }); } catch { /* the set goes on */ }
    },
    ended: () => { rmSync(join(receiptDir, RUNNING_FILE), { force: true }); },
    removeContainer: (p) => rmdirSync(p),
    writeReceipt: (dir, r) => {
      mkdirSync(dir, { recursive: true });
      const f = join(dir, "attempts-receipt.json");
      writeFileSync(f, JSON.stringify(r, null, 2) + "\n");
      return f;
    },
    runDirect,
  };
}
