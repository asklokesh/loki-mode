// What `loki status` says beside the run itself (run_status.ts): the README badge, the machine probe, the live runs in other folders and a long goal as a program.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import { hostname } from "node:os";
import { processStartTime } from "../util/run_pid.ts"; import { safeGit } from "../util/safe_git.ts";
import { RED, NC } from "../util/colors.ts";
import { lokiDir } from "../util/paths.ts";
import { otherLiveRuns } from "../util/repo_record.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";

/** The one checkpoint line for the run shown (runner/ckpt/save.ts checkpointLine); null when the run has no checkpoints.jsonl. Read only, never throws. */
export async function checkpointStatusLine(runDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try { const { checkpointsFile, readCheckpoints, checkpointLine } = await import("../runner/ckpt/save.ts"), { openCheckpointStore } = await import("../runner/ckpt/open.ts"); return existsSync(checkpointsFile(runDir)) ? checkpointLine(readCheckpoints(runDir), new Date(), openCheckpointStore(env)) : null; } catch { return null; }
}

/** Live runs of this folder's repository in other folders (the repository record), as one line; null when there are none. Read only, never throws. */
export function otherFoldersLine(repoDir: string): string | null {
  const runs = otherLiveRuns(repoDir);
  if (runs.length === 0) return null;
  const shown = runs.slice(0, 3).map((r) => `${r.path} (run ${r.run_id}${r.issue !== null ? `, issue #${r.issue}` : ""})`).join(", ");
  return `Other folders: ${runs.length} live run${runs.length === 1 ? "" : "s"} of this repository: ${shown}${runs.length > 3 ? `, and ${runs.length - 3} more` : ""}`;
}

// A long goal run as a program (plan/record.ts ProgramRecord, .loki/milestones/<id>.json), for `loki status` (printed by
// commands/run_status.ts runModernStatus before the single-run lines). null when this folder holds no program record (a plain milestone record is
// not one), so status output is then unchanged. Read only: never opens, stamps or writes the record. Never throws.
export interface ProgramPartRow { id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null;
  /** The verdict the part's own receipt holds, when that receipt verifies (partLabel below); never worked out from `state`. null: no receipt, or one that does not verify here. */
  label: string | null; note: string | null; repo?: string;
  /** Set when the receipt was sealed VERIFIED and reads lower today: the sentence that says so. */ sealed_higher?: string;
  /** Set on a part that went to a Hub's work queue: the item it became (null until it is sent) and the attempt. */ remote?: { item: string | null; attempt: number } }
/** Fleet lane 10: one repository of a program of several: where its checkout is, its program branch and tip, how many of its parts are done, the tree its
 *  label was computed on, and its pull request. "." is the home repository (this folder). */
export interface ProgramRepoRow { name: string; path: string; branch: string | null; tip: string | null; parts_done: number; parts: number; label_on: string | null; pull_request: string | null; draft: boolean | null }
export interface ProgramQuestion { part: string; run_id: string; question: string; answer_with: string }
export interface ProgramStatus {
  program_id: string; goal_sha256: string; goal: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null;
  counts: Record<ProgramPartRow["state"], number>; parts: ProgramPartRow[];
  /** lines: every goal line in the record's order, whole, with the part and receipt that proved it or the reason it was dropped. */
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[]; lines: Pick<import("../plan/record.ts").AcceptanceLine, "id" | "text" | "state" | "proven_by" | "reason">[]; /** Checks the parts added for themselves, counted apart from the goal's own lines. Absent when there are none. */ part_checks?: { proven: number; total: number } };
  /** The Hub whose queue the parts go to, when the goal runs them on runners. */ remote_hub?: string;
  /** The agreement the goal was started under, and where it stands. Absent when the record holds none. */
  agreement?: { terms: import("../plan/record.ts").Agreement; standing: import("../plan/agreement_standing.ts").Standing };
  questions: ProgramQuestion[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string;
  /** The record's own words: what the program should be doing (stopped: only `loki start --program` with its goal goes on with it) and why it stopped or is held. `state`
   *  alone cannot tell a goal somebody stopped from one whose process ended. */
  wanted: "running" | "stopped" | "held" | null; stop_reason: string | null;
  /** The program's own pull request once the record names one, else null. In a program of several repositories it is this folder's; `repos` has every one. */
  pull_request: { url: string; draft: boolean } | null;
  /** Fleet lane 10: present only for a program that changes several repositories. */
  repos?: ProgramRepoRow[]; held?: string | null;
  /** The order to merge the repositories of `repos` in, by their names there. */ merge_order?: string[];
  /** #966: the goal ledger: every line shown, open or dropped with a person's agreement, the orders behind it, both plans, asks, days and dollars. */
  ledger: import("../plan/ledger.ts").GoalLedger;
}
const measuredDollars = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function completedOutcomeNext(program: string, outcome: import("../plan/record.ts").ProgramOutcome | null, expected: boolean): string {
  if (!outcome) return expected ? "The program finished, but its outcome agreement is unconfirmed. Ask the goal owner to check the exact agreement and signed goal record."
    : "Nothing to do: the program finished. Each part's receipt is listed above.";
  const { observer, measurement: m, replacement } = outcome;
  if (!observer) return `The program finished. ${outcome.owner} can check ${outcome.metric} against the agreed target. No signed observer is configured.`;
  const target = `${observer.target}/${observer.environment}`;
  const unknown = `The installation evidence for ${target} is unconfirmed. Ask ${outcome.owner} to check the current move and composite digest with loki deploy outcome before requesting a fresh report.`;
  if (outcome.observation === "unavailable") return unknown;
  const current = m ?? replacement;
  if (!current) return outcome.observation === "pending"
    ? `No observation is recorded for ${target}. Confirm the current move and composite digest with loki deploy outcome before asking the observer for a signed window.`
    : unknown;
  const command = `loki deploy outcome ${program} --move ${current.move} --target ${current.target} --environment ${current.environment} --sha256 ${current.composite_sha256}`;
  const afterRepair = `Repair reported. Ask the independent observer for a fresh window starting after the repair report on this ${current.scope}. Submit it with ${command} --report FILE`;
  // Only the first window can recover a predecessor. A later miss always belongs to this move.
  if (!m) {
    if (outcome.observation !== "pending") return unknown;
    if (replacement?.state === "awaiting_reference")
      return `Review the earlier rehearsal miss with ${outcome.owner}. After correction, record the repair with ${command} --repair-ref REF --miss ${replacement.source.miss} --by NAME --from-move ${replacement.source.move}`;
    return replacement?.state === "awaiting_observation" ? afterRepair : unknown;
  }
  if (m.incident?.state === "awaiting_observation") return afterRepair;
  if (m.incident?.state === "open" || outcome.observation === "missed")
    return `The ${m.scope} target was missed. Review it with ${outcome.owner}. After correction, record the repair with ${command} --repair-ref REF --miss ${m.incident?.miss ?? m.record} --by NAME`;
  if (outcome.observation === "met" && Date.parse(m.expires_at) > Date.now())
    return m.scope === "rehearsal" ? `Review the passing rehearsal window for ${target}. Production measurement requires its own observation.`
      : `Review the passing deployment window for ${target} and its receipt before using the result in a release decision.`;
  if (outcome.observation === "stale" || outcome.observation === "met")
    return `The last ${m.scope} observation for ${target} is stale. Ask the configured observer for a fresh window and submit it with ${command} --report FILE`;
  return unknown;
}

/** A part's label: the verdict its receipt holds, only when that receipt verifies (verifyReceipt, the check the program's driver counts a remote part by): signed by this
 *  machine's own key, or by one loki.yaml receipts.trusted_keys of this checkout lists. Anything else gives null: no receipt, unreadable, edited, its signature
 *  removed or by an unknown key (its verdict could have been typed in), or another run's (a part started again still names its earlier receipt). Never throws. */
async function partLabel(repoDir: string, receipt: string | null, runId: string | null): Promise<{ label: string | null; sealed_higher?: string }> {
  const none = { label: null };
  if (receipt === null) return none;
  try {
    const path = resolve(repoDir, receipt), { verifyReceipt } = await import("../engine10/verify_cmd.ts"), { envelopeRunIdProblem } = await import("../features/receipt_dsse.ts"), { sealedRead } = await import("./proof.ts");
    const j = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (runId !== null && envelopeRunIdProblem(j, runId) !== null) return none;
    let got = (await verifyReceipt(path)).verdict;
    if (got === "UNCHECKED") { const { keys } = (await import("../util/receipt_record.ts")).trustedKeys(repoDir); if (keys.size) got = (await verifyReceipt(path, { trustedKids: keys })).verdict; }
    if (got !== "VERIFIED") return none;
    const read = sealedRead(j), v = read.verdict;
    return /^[A-Z_]+$/.test(v) && v !== "UNREADABLE" ? { label: v, ...(read.line ? { sealed_higher: read.line } : {}) } : none;
  } catch { return none; }
}
const shq = (v: string): string => `'${v.replace(/'/g, "'\\''")}'`;
export async function programStatus(repoDir: string, env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): Promise<{ status: ProgramStatus; text: string } | null> {
  if (!existsSync(join(repoDir, ".loki", "milestones"))) return null; // no record folder: nothing is loaded
  try {
    const rg = await import("../plan/record.ts"), ev = await import("../engine10/events.ts"), rs = await import("./run_status.ts");
    let p = rg.openProgramFor(repoDir);
    if (!p) { // no open program (the one a bare start continues and an answer reaches): the newest finished or stopped one, so a goal that stopped never gives way to an older finished one
      const dir = join(repoDir, ".loki", "milestones"); let at = -1;
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
        const path = join(dir, n); let r: Partial<import("../plan/record.ts").ProgramRecord> | null = null, m = 0;
        try { r = JSON.parse(readFileSync(path, "utf8")); m = statSync(path).mtimeMs; } catch { continue; }
        if (r && Array.isArray(r.waves) && Array.isArray(r.acceptance) && typeof r.goal === "string" && (r.complete === true || r.wanted === "stopped") && m > at) { at = m; p = { path, rec: r as import("../plan/record.ts").ProgramRecord }; }
      }
    }
    if (!p) return null;
    const rec = p.rec, id = rec.spec_sha256.slice(0, 16), answers = Array.isArray(rec.answers) ? rec.answers : [];
    const runsOf = (x: { worktree: string | null }): string => (x.worktree ? join(x.worktree, ".loki", "runs") : rs.runsRoot(env, repoDir));
    const eventsOf = (x: { run_id: string | null; worktree: string | null; state: string; started_at: string | null }) => {
      const root = runsOf(x);
      if (x.run_id) return { run: x.run_id, root, events: ev.readEvents(rs.eventsPath(root, x.run_id)) };
      if (x.state !== "started" || !x.started_at) return null;
      const hit = rs.pickRun(root, nowMs), first = hit?.events[0]?.ts; // a local part's run id is known only after it returns: its run is the newest one started after the part
      return hit && first && Date.parse(first) >= Date.parse(x.started_at) - 60_000 ? { run: hit.id, root, events: hit.events } : null;
    };
    const rows: ProgramPartRow[] = [], questions: ProgramQuestion[] = [], waits: { reason: string; resets_at: string | null }[] = [];
    const lg = await import("../plan/ledger.ts");
    let usd = 0, priced = false, measured = 0, costRuns = 0, firstStart = Infinity, lastStart = -Infinity, authAt = -Infinity;
    for (const w of rec.waves) for (const x of Object.values(w.parts)) {
      const newest = rg.findPart(rec, x.id) === x, sup = x.superseded_by || (x.withdrawn ? "withdrawn" : null); // a part planned again in a later round, re-scoped by the planner, or taken back because the person changed the goal
      const state: ProgramPartRow["state"] = !newest || (typeof sup === "string" && sup) ? "superseded" : x.state === "done" ? "done" : x.state === "started" ? "running" : x.state === "held" ? "held" : x.state === "lost" ? "lost" : "not started";
      const startMs = x.started_at ? Date.parse(x.started_at) : NaN;
      if (Number.isFinite(startMs)) { firstStart = Math.min(firstStart, startMs); lastStart = Math.max(lastStart, startMs); }
      const got = eventsOf(x), evs = got?.events ?? [];
      if (!x.closing) {
        const history = lg.recordedPartSpend(x);
        const liveAttempt = x.state === "started";
        const legacyUnknown = (!Array.isArray(x.spent) || x.spent.length === 0) && history.every(row => row.usd === null);
        if (liveAttempt || legacyUnknown) {
          const cost = got && evs.length ? ev.summaryCost(evs, false, dirname(got.root)) : null;
          if (cost) {
            const full = !liveAttempt && measuredDollars(cost.usd) ? cost.usd : null;
            const partial = cost.pc.measured > 0 && measuredDollars(cost.pc.usd) ? cost.pc.usd : null;
            const entry = { usd: full ?? partial, complete: full !== null };
            if (!liveAttempt && history.length) history[0] = entry; else history.push(entry);
          } else if (liveAttempt || (!history.length && (x.run_id || x.state === "lost"))) {
            history.push({ usd: null, complete: false });
          }
        }
        if (history.length) {
          costRuns++;
          if (history.every(r => r.complete)) measured++;
          for (const row of history) if (measuredDollars(row.usd)) { usd += row.usd; priced = true; }
        }
      }
      const done = evs.findLast((e) => e.type === "run.completed"), verdict = typeof done?.data["verdict"] === "string" ? done.data["verdict"] as string : x.result?.verdict ?? null;
      if (state === "running" && !done) { const last = evs[evs.length - 1]; if (last?.type === "session.waiting") waits.push({ reason: String(last.data["reason"] ?? "a provider wait"), resets_at: typeof last.data["resets_at"] === "string" ? last.data["resets_at"] as string : typeof last.data["resets"] === "string" ? last.data["resets"] as string : null }); }
      if (newest && state !== "done" && evs.findLast((e) => e.type === "escalated")?.data["stop"] === "fatal:auth") authAt = Math.max(authAt, Number.isFinite(startMs) ? startMs : -Infinity);
      if (newest && state !== "superseded" && verdict === "SPEC_CONFLICT" && got && !answers.some((a) => a.source.startsWith(`loki answer ${got.run}`))) {
        const card = ev.questionOf(evs), why = ev.conflictReasonOf(evs);
        questions.push({ part: x.id, run_id: got.run, question: (card?.summary ?? why ?? "the part stopped on a question about the goal").replace(/\s+/g, " ").slice(0, 300), answer_with: `loki answer ${got.run} --text "<your answer>"` });
      }
      const receipt = x.result?.receipt ?? (got && existsSync(join(got.root, got.run, "receipt.json")) ? relative(repoDir, join(got.root, got.run, "receipt.json")) : null);
      const run_id = x.run_id ?? got?.run ?? null;
      rows.push({ id: x.id, wave: w.n, title: x.title.replace(/\s+/g, " ").slice(0, 100), state, run_id, receipt, ...(await partLabel(repoDir, receipt, run_id)), note: x.note, ...(x.repo ? { repo: x.repo } : {}), ...(x.remote ? { remote: { item: x.remote.item, attempt: x.remote.attempt } } : {}) });
    }
    const counts = { done: 0, running: 0, held: 0, lost: 0, superseded: 0, "not started": 0 } as ProgramStatus["counts"];
    for (const r of rows) counts[r.state]++;
    // The goal's own lines are what the person asked for. A check a part added for itself (AcceptanceLine.part) is counted apart, so a short goal never reads as dozens of promises.
    const all = rec.acceptance, checks = all.filter((l) => l.part), acc = checks.length < all.length ? all.filter((l) => !l.part) : all, proven = acc.filter((l) => l.state === "proven").length, open = acc.filter((l) => l.state === "open").length;
    const goalLines = acc.map((l) => ({ id: l.id, text: l.text.replace(/\s+/g, " "), state: l.state, proven_by: l.proven_by ? { part: l.proven_by.part, receipt: l.proven_by.receipt } : null, reason: l.reason ?? null }));
    const dropped = acc.filter((l) => l.state === "dropped").map((l) => ({ id: l.id, text: l.text.replace(/\s+/g, " ").slice(0, 160), reason: l.reason }));
    const ob = rec.opened_by ?? { host: "unknown", pid: 0, pid_start: null, at: "" }, here = ob.host === hostname(), live = processStartTime(ob.pid), alive = here ? live !== null && (ob.pid_start === null || live === ob.pid_start) : null;
    const halted = !rec.complete && rec.wanted === "stopped"; // stopped by a person, a signal or the no-progress rule: a bare start does not go on with it
    if (alive === false) for (const r of rows) if (r.state === "running") r.note = halted ? "its process is gone; it goes on once the goal is started again" : "its process is gone; loki start here resumes it";
    const login = Number.isFinite(authAt) && authAt === lastStart; // only the most recently started part's failed login, not an old one
    const waiting_for = rec.complete || halted || alive === false ? null : waits[0] ?? (login ? { reason: "login", resets_at: null } : questions.length && counts.running === 0 ? { reason: "an answer", resets_at: null } : null);
    const state: ProgramStatus["state"] = rec.complete ? "finished" : halted || alive === false ? "stopped" : waiting_for ? "waiting" : alive === true ? "running" : "unknown"; // a dead driver waits for nothing
    const ended = rec.complete || (halted && alive !== true); // nothing works on it any more: its time stops when the record was last written
    const elapsed = Number.isFinite(firstStart) ? Math.max(0, ((ended ? statSync(p.path).mtimeMs : nowMs) - firstStart) / 1000) : null;
    const agreed = await rg.programOutcome(p);
    const outcome = agreed?.observer
      ? await (await import("../ship/program_deploy.ts")).measuredProgramOutcome(repoDir, agreed, env)
      : agreed;
    const next = rec.complete ? completedOutcomeNext(id, outcome, typeof rec.outcome_boundary === "string" || rg.programOutcomePresent(p) ||
      answers.some(a => typeof a.outcome_id === "string"))
      : halted ? `To go on with it: loki start --program ${shq(rec.goal)}${questions.length ? `. Then answer the open question: ${questions[0]!.answer_with}` : ""}`
      : questions.length ? `Answer the open question: ${questions[0]!.answer_with}. ${state === "stopped" ? "Then run loki start here: it continues the program." : "Parts that do not depend on it go on."}`
      : waiting_for?.reason === "usage_limit" ? "Nothing to do: it goes on by itself once the provider's usage limit resets."
      : waiting_for?.reason === "login" ? "Sign in to your provider again, then run loki start here: the program continues where it stopped."
      : waiting_for ? `Nothing to do while it waits for ${waiting_for.reason}.`
      : state === "running" ? "Nothing to do. To steer it: loki answer --text \"<your direction>\" (the next round's planner reads it)."
      : state === "unknown" ? `It was opened on host ${ob.host}; check it there, or run loki start here to continue it on this machine.`
      : "Run loki start here: it continues the program.";
    const ledger = lg.goalLedger(repoDir, rec, lg.judgedCosts(p.path), nowMs, outcome);
    const status: ProgramStatus = { program_id: id, goal_sha256: rec.spec_sha256, goal: rec.goal, record: relative(repoDir, p.path), wave: rec.waves.length, state, waiting_for, counts, parts: rows, acceptance: { proven, total: acc.length, open, dropped, lines: goalLines, ...(acc !== all && checks.length ? { part_checks: { proven: checks.filter((l) => l.state === "proven").length, total: checks.length } } : {}) }, questions, answers: answers.length, ...(rec.remote?.hub ? { remote_hub: rec.remote.hub } : {}),
      usd_so_far: priced && Number.isFinite(usd) ? usd : null, cost_measured: measured, cost_runs: costRuns, elapsed_s: elapsed, opened_by: { host: ob.host, pid: ob.pid, this_host: here, alive }, ledger, next, wanted: rec.wanted ?? null, stop_reason: rec.stop_reason ?? null,
      pull_request: rec.publish?.url ? { url: rec.publish.url, draft: rec.publish.draft !== false } : null }; // not recorded as ready: a draft, as programPublish reads it
    if (rec.repos && Object.keys(rec.repos).length) { // fleet lane 10: each repository's own state
      const tipOf = (dir: string, b: string | null | undefined): string | null => { if (!b) return null; try { return safeGit(dir, ["rev-parse", "--verify", "-q", `refs/heads/${b}`]).trim() || null; } catch { return null; } };
      const closing = new Set(rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => x.closing).map((x) => x.id)), mine = (n: string): ProgramPartRow[] => rows.filter((r) => r.state !== "superseded" && !closing.has(r.id) && (r.repo ?? ".") === n); // the closing check is no repository's part
      status.repos = [{ name: ".", path: repoDir, branch: rec.branch ?? null, tip: tipOf(repoDir, rec.branch), parts_done: mine(".").filter((r) => r.state === "done").length, parts: mine(".").length, label_on: rec.label_on?.tree ?? null, pull_request: rec.publish?.url ?? null, draft: rec.publish?.draft ?? null },
        ...Object.entries(rec.repos).map(([n, r]) => ({ name: n, path: r.path, branch: r.branch, tip: tipOf(r.path, r.branch), parts_done: mine(n).filter((x) => x.state === "done").length, parts: mine(n).length, label_on: r.label_on?.tree ?? null, pull_request: r.publish?.url ?? null, draft: r.publish?.draft ?? null }))];
      const co = await import("../knowledge/change_order.ts");
      status.merge_order = co.mergeOrder(status.repos.map((r) => r.name), rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => !x.closing), rec.calls ?? []);
    }
    if (rec.wanted === "held" && !rec.complete && rec.stop_reason?.startsWith("held: ") && / names the repository /.test(rec.stop_reason)) status.held = rec.stop_reason.slice(6); // fleet lane 10: the repository question; other holds print as before
    const said: string[] = [];
    if (rec.agreement) { // what a person approved; no condition reading is stored here, so an unread condition stays unknown
      let standing: import("../plan/agreement_standing.ts").Standing;
      try {
        standing = (await import("../plan/agreement_standing.ts")).standingOf(rec.agreement, nowMs);
        said.push(...rg.agreementLines(rec.agreement), `Standing: ${standing.state.replace("_", " ")}. ${standing.reason}`);
      } catch {
        standing = { state: "unknown", reason: "The agreement in the record cannot be read." };
        said.push(standing.reason);
      }
      status.agreement = { terms: rec.agreement, standing };
    }
    const fmt = (await import("../engine10/output.ts")).formatDuration;
    const doing = state === "finished" ? "is finished" : state === "running" ? "is running now" : halted ? (alive ? "was stopped, and the step it is on is ending" : "was stopped") : state === "stopped" ? "is stopped (nothing is working on it)"
      : state === "unknown" ? `was opened on another machine (${ob.host}), so this one cannot tell whether it is running`
      : waiting_for!.reason === "usage_limit" ? `is waiting for the provider's usage limit to reset${waiting_for!.resets_at ? ` (at ${waiting_for!.resets_at})` : ""}`
      : waiting_for!.reason === "login" ? "is waiting for you to sign in to the provider again" : waiting_for!.reason === "an answer" ? "is waiting for your answer" : `is waiting (${waiting_for!.reason})`;
    const dollars = status.usd_so_far;
    const amount = dollars === null ? null : dollars > 0 && dollars < 0.005 ? "less than $0.01" : `$${dollars.toFixed(2)}`;
    const cost = !costRuns ? "no part has run yet" : amount === null ? `cost not recorded (${costRuns} part run${costRuns === 1 ? "" : "s"})`
      : measured < costRuns ? `partial: ${amount} known, ${measured} of ${costRuns} part runs fully priced` : `${amount} for ${costRuns} part run${costRuns === 1 ? "" : "s"}`;
    const lines = [
      `This folder has a long goal${halted || rec.complete ? "" : " running as a program"}; it ${doing}. It is on round ${rec.waves.length} of parts, ${counts.done} of ${rows.length - counts.superseded} parts are done, and ${proven} of ${acc.length} goal lines are proven.`,
      ...(state === "stopped" && rec.stop_reason && !status.held ? [`  Why it stopped: ${rec.stop_reason.replace(/\s+/g, " ")}`] : []),
      `  Goal: ${rec.goal.replace(/\s+/g, " ").slice(0, 300)}`,
      ...(said.length ? ["  Agreement:", ...said.map((l) => `    ${l.replace(/\s+/g, " ").replace(UNSAFE_TERMINAL_CHARS_RE, "?")}`)] : []),
      ...(outcome ? [`  Business outcome ${outcome.request_ref} (${outcome.owner}): ${outcome.direction} ${outcome.metric} from ${outcome.baseline} to ${outcome.target} within a ${outcome.window_seconds}s observation window. Observation ${outcome.observation}.`,
        ...(outcome.measurement ? [`  ${outcome.observation === "stale" || outcome.observation === "unavailable" ? "Last recorded " : ""}${outcome.measurement.scope === "rehearsal" ? "Rehearsal" : "Deployment"} ${outcome.measurement.move} on ${outcome.measurement.target}/${outcome.measurement.environment}. Observed ${outcome.measurement.value} in ${outcome.measurement.samples} samples through ${outcome.measurement.ended_at}. Previous missed windows ${outcome.measurement.prior_misses}. Record ${outcome.measurement.record}.`] : [])] : []),
      `  Round: ${rec.waves.length} (a round is a set of parts planned together; the planner plans the next round when this one settles)`,
      `  Parts: ${counts.done} done, ${counts.running} running, ${counts.held} held, ${counts.lost} lost, ${counts.superseded} superseded, ${counts["not started"]} not started`,
      ...rows.flatMap((r) => [`    ${r.state.padEnd(11)} ${r.id} (round ${r.wave})${r.repo ? ` in ${r.repo}` : ""} ${r.title}: receipt ${r.receipt ?? "none yet"}${r.note ? ` (${r.note})` : ""}`, ...(r.sealed_higher ? [`      ${r.sealed_higher}`] : [])]),
      ...(status.repos ? [`  Repositories: ${status.repos.length} (each has its own program branch and pull request; no merge across them is atomic)`, ...status.repos.map((r) => `    ${r.name === "." ? "this folder" : r.name}: ${r.branch ?? "no branch yet"}${r.tip ? ` at ${r.tip.slice(0, 12)}` : ""}${r.name === "." ? "" : ` in ${r.path}`}; ${r.parts_done} of ${r.parts} parts done; ${r.label_on ? `labelled on ${r.label_on.slice(0, 12)}` : "not labelled yet"}; ${r.pull_request ? `pull request ${r.pull_request}${r.draft ? " (draft)" : ""}` : "no pull request yet"}`)] : []),
      ...(status.held ? [`  Held: ${status.held}`] : []),
      `  Goal lines: ${proven} of ${acc.length} proven, ${open} open, ${dropped.length} dropped`,
      ...(acc !== all && checks.length ? [`  Checks the parts added for themselves: ${checks.filter((l) => l.state === "proven").length} of ${checks.length} proven`] : []),
      ...goalLines.map((l) => `    ${l.state} ${l.id}: ${l.text}${l.state === "dropped" ? ` (reason: ${l.reason ?? "none written"})` : l.proven_by ? ` (by part ${l.proven_by.part}, receipt ${l.proven_by.receipt})` : ""}`),
      ...(questions.length ? [`  Open questions (nobody has answered them; ${halted ? "start the goal again first, then answer" : "other parts go on"}):`, ...questions.map((q) => `    part ${q.part}: ${q.question}  Answer: ${q.answer_with}`)] : []),
      ...lg.ledgerText(ledger, false).map((l) => `  ${l.trim()}`), // each line is above, with the order that proved it
      ...(ledger.plan ? [`  Plan (${ledger.plan.depth.level}): for ${ledger.plan.product.for_whom}; the whole plan is in ${status.record.replace(/\.json$/, ".plan.md")}`] : []),
      ...(answers.length ? [`  Answers and directions given: ${answers.length} (the next round's planner reads them)`] : []),
      ...(status.pull_request && !status.repos ? [`  Pull request: ${status.pull_request.url} (${status.pull_request.draft ? "draft" : "ready for review"})`] : []), // several repositories: each one's is on its own line above
      `  Cost so far: ${cost}`,
      `  Time so far: ${elapsed === null ? "no part has started yet" : `${fmt(elapsed)} since the first part started${ended ? " (to when the record was last written)" : ""}`}`,
      `  Opened by: host ${ob.host}, process ${ob.pid}${here ? (alive ? " (alive)" : " (no longer running)") : ""}; record ${status.record}`,
      `  Next: ${next}`,
    ];
    return { status, text: lines.join("\n") };
  } catch { return null; }
}

interface LastDeploy { path: string; newest: string; rec: Record<string, unknown> | null; verdict: string }

// Loads the newest loki.deploy/1 record and its signature verdict. rec is null when unreadable.
async function loadLastDeploy(dir: string): Promise<LastDeploy | null> {
  const ddir = resolve(dir, "deploys");
  let files: string[] = [];
  try {
    files = readdirSync(ddir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return null;
  }
  const newest = files[files.length - 1];
  if (newest === undefined) return null;
  const path = resolve(ddir, newest);
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return { path, newest, rec: null, verdict: "UNCHECKED" };
  }
  if (rec["schema"] !== "loki.deploy/1") return null;
  let verdict = "UNCHECKED";
  const realWrite = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  try {
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const { main } = await import("../engine10/verify_cmd.ts");
    const rc = await main([path]);
    verdict = rc === 0 ? "VERIFIED" : rc === 1 ? "TAMPERED" : "UNCHECKED";
  } catch {
    verdict = "UNCHECKED";
  } finally {
    process.stdout.write = realWrite;
    process.stderr.write = realErr;
  }
  return { path, newest, rec, verdict };
}

// loki status --badge: markdown shields badge for the newest deploy record. Green ONLY when the
// signature verifies (verify path) AND the signed live_binding field is VERIFIED; red for TAMPERED
// or FAILED_HEALTH; anything else omits the badge with a one-line reason.
async function runStatusBadge(): Promise<number> {
  const d = await loadLastDeploy(lokiDir());
  const omit = (why: string): number => {
    process.stdout.write(`No deploy badge: ${why}\n`);
    return 0;
  };
  if (d === null) return omit("no deploy record");
  if (d.rec === null) return omit("deploy record unreadable");
  const rec = d.rec;
  const url = typeof rec["deployed_url"] === "string" ? (rec["deployed_url"] as string).trim() : "";
  if (!/^https?:\/\/\S+$/.test(url)) return omit("record has no deployed_url");
  const bad = rec["health_status"] === "FAILED_HEALTH";
  let message: string;
  let color: string;
  if (d.verdict === "TAMPERED" || bad) {
    message = "deployed: unverified";
    color = "red";
  } else if (d.verdict !== "VERIFIED") {
    return omit(`record signature is ${d.verdict}`);
  } else if (rec["live_binding"] !== "VERIFIED") {
    return omit("live_binding is not VERIFIED");
  } else {
    message = "deployed: verified";
    color = "brightgreen";
  }
  const enc = (x: string): string => encodeURIComponent(x.replace(/-/g, "--"));
  const link = `${url.replace(/\/+$/, "")}/.well-known/loki-provenance.json`;
  process.stdout.write(`[![${message}](https://img.shields.io/badge/${enc("Loki")}-${enc(message)}-${color})](${link})\n`);
  return 0;
}

// loki status --probe: re-probe the newest deploy record's health_url now. Exit 0 when healthy
// (2xx/3xx) or when there is nothing to probe; exit 1 on a 4xx/5xx, timeout or network error
// that persists across one retry after 5 seconds.
// With json=true the only stdout is one JSON object {url, ok, status, attempts, reason}; exit codes are unchanged.
async function runStatusProbe(json = false): Promise<number> {
  const say = (t: string): void => {
    if (!json) process.stdout.write(t);
  };
  const emit = (o: { url: string | null; ok: boolean; status: number | null; attempts: number; reason: string | null }): void => {
    if (json) process.stdout.write(`${JSON.stringify(o)}\n`);
  };
  const d = await loadLastDeploy(lokiDir());
  if (d === null) {
    say("No deploy to probe: no deploy record\n");
    emit({ url: null, ok: true, status: null, attempts: 0, reason: "no deploy record" });
    return 0;
  }
  const raw = d.rec !== null && typeof d.rec["health_url"] === "string" ? (d.rec["health_url"] as string).trim() : "";
  if (!/^https?:\/\/\S+$/.test(raw)) {
    say("No deploy to probe: last deploy record has no health URL\n");
    emit({ url: null, ok: true, status: null, attempts: 0, reason: "last deploy record has no health URL" });
    return 0;
  }
  const ms = Number(process.env["LOKI_STATUS_PROBE_TIMEOUT_MS"]);
  const timeoutMs = Number.isFinite(ms) && ms > 0 ? ms : 10000;
  const retryMs = 5000;
  // One attempt: returns a failure reason, or null when healthy (prints the OK line).
  let lastStatus: number | null = null;
  const attempt = async (): Promise<string | null> => {
    lastStatus = null;
    try {
      const res = await fetch(raw, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      lastStatus = res.status;
      if (res.status >= 200 && res.status < 400) {
        // A redirect to another host (login page, provider not-found page) is not this deploy's health.
        const finalHost = res.url ? new URL(res.url).hostname : "";
        if (finalHost !== "" && finalHost !== new URL(raw).hostname) return `redirected to a different host (${finalHost}), returned ${res.status}`;
        say(`Deploy health OK: ${raw} returned ${res.status}\n`);
        return null;
      }
      return `returned ${res.status}`;
    } catch (e) {
      return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? `timed out after ${timeoutMs}ms` : `unreachable (${e instanceof Error ? e.message : String(e)})`;
    }
  };
  // A cold start is not a regression: retry once after a pause before reporting.
  let why = await attempt();
  if (why === null) {
    emit({ url: raw, ok: true, status: lastStatus, attempts: 1, reason: null });
    return 0;
  }
  say(`Deploy health probe failed (${raw} ${why}); retrying once in ${Math.round(retryMs / 1000)}s\n`);
  await new Promise<void>((r) => setTimeout(r, retryMs));
  why = await attempt();
  if (why === null) {
    emit({ url: raw, ok: true, status: lastStatus, attempts: 2, reason: null });
    return 0;
  }
  say(`${RED}Deploy health REGRESSED: ${raw} ${why}${NC}\n`);
  emit({ url: raw, ok: false, status: lastStatus, attempts: 2, reason: why });
  return 1;
}

export async function runStatus(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  // Validate every flag before dispatching: a valid flag must not mask a
  // later unknown one (`--json --bogus`). --help/-h wins when reached first.
  for (const flag of args) {
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(`Usage: loki status [--json|--badge|--probe]\n`);
      return 0;
    }
    if (flag !== "--json" && flag !== "--badge" && flag !== "--probe") {
      process.stdout.write(`${RED}Unknown flag: ${flag}${NC}\n`);
      process.stdout.write(`Usage: loki status [--json|--badge|--probe]\n`);
      return 1;
    }
  }
  if (args.length > 0) {
    const flag = args[0];
    if (flag === "--json") {
      if (args.includes("--probe")) return runStatusProbe(true);
      return (await import("./run_status.ts")).runModernStatus(["--json"]); // the legacy JSON read dashboard-state.json, which Loki 10 does not write
    }
    if (flag === "--badge") return runStatusBadge();
    return runStatusProbe(args.includes("--json"));
  }
  return (await import("./run_status.ts")).runModernStatus([]);
}
