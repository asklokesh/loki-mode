// The goal record (#827, #964 to #967): one file per goal, .loki/milestones/<first 16 hex of sha256 of the goal text>.json. It holds everything a new process on
// this checkout needs to continue: the frozen goal lines, the product and technical plan, the rounds of work orders, the inventory, the sealed old behaviour, what
// a person was asked and answered, and what was spent. New file: it was the second half of features/speed/run_group.ts, which owns group and milestone runs.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { verifyReceipt as VerifyReceiptFn } from "../engine10/verify_cmd.ts";
import { atomicWriteJson, isRecord, readRecord as readJson, readState } from "../util/atomic.ts";
import { processStartTime } from "../util/run_pid.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { contractOf, contractStep } from "../knowledge/change_order.ts";
import { consumeSteer, type IntentRevision } from "../util/steer.ts";
import { createExclusive, withGate } from "../util/repo_record.ts";
import { snapshot } from "../util/funnel.ts";
import { notCounted } from "../util/label_gate.ts";
import { repeatedName } from "../util/receipt_signer.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { approvedSlugOnHost, cleanHost, ghHost } from "../util/code_host.ts";
import { workspaceOf, type Workspace } from "./orders.ts";

const git = (dir: string, args: string[]): string => {
  const r = safeGitSpawn(dir, args, { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout).trim() : "";
};
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const PART_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export { readJson };
export const headSha = (repoDir: string): string | null => git(repoDir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]) || null;
// The milestone record (features/speed/run_group.ts runMilestonesLocal) is the same file with none of a goal's fields.
export interface MilestoneRun { n: number; title: string; run_id: string | null; verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface MilestoneRecord { spec_sha256: string; spec_path: string | null; milestones: MilestoneRun[] }
export const milestoneRecordPath = (repoDir: string, spec: string): string => join(repoDir, ".loki", "milestones", `${createHash("sha256").update(spec).digest("hex").slice(0, 16)}.json`);
export function readMilestoneRecord(path: string, sha: string): MilestoneRecord | null {
  try { const r = JSON.parse(readFileSync(path, "utf8")) as MilestoneRecord; return r && r.spec_sha256 === sha && Array.isArray(r.milestones) ? r : null; } catch { return null; }
}

// ---- PROGRAM RECORD (#827): a goal worked as wave after wave of ordinary runs ----------------------------------------------------------
// The milestone record extended and keyed by sha256 of the goal text (.loki/milestones/<first 16 hex>.json). It holds everything a new process
// on this checkout needs to continue: the waves (each part's planned slice and result, keyed by part id), the append-only acceptance lines,
// the measured inventory, the oracle anchor, the operator's answers and who opened it. Every function that changes it writes it before it
// returns, and a write that fails throws (the previous file stays whole: atomicWriteJson renames). Locking is the driver's (claimFolder).
export type PartState = "planned" | "started" | "done" | "held" | "lost";
export interface PartResult { verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface PartialAttemptCost { usd: number; measured: number; total: number }
export function isPartialAttemptCost(value: unknown): value is PartialAttemptCost {
  if (!isRecord(value)) return false;
  const { usd, measured, total } = value;
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 &&
    typeof measured === "number" && Number.isSafeInteger(measured) && measured > 0 &&
    typeof total === "number" && Number.isSafeInteger(total) && total > measured;
}
export interface ProgramPart { id: string; title: string; slice: string; depends_on: string[]; state: PartState; run_id: string | null; worktree: string | null; started_at: string | null; result: PartResult | null; note: string | null;
  /** Set by the goal driver (plan/driver.ts startProgram): the goal line ids the part was handed, the old-behaviour tests it seals, the later
   *  part that re-scoped it, its own measured cost (null when unmeasured) and whether it is the closing part. */
  lines?: string[]; seals?: string[]; superseded_by?: string | null; usd?: number | null; closing?: boolean;
  /** Fleet lane 1: the paths this part may write (from the planner's files; [] overlaps everything, so the part runs alone), its attempt count, its
   *  attempt branch and the commit it was cut from, the paths its last attempt actually touched, what the integrator did with it, and the part it fixes. */
  write_scope?: string[]; attempt?: number; branch?: string | null; base_sha?: string | null; touched?: string[];
  merge?: { state: "merged" | "conflict" | "red" | "outside_scope"; at: string; tree?: string; why?: string; files?: string[]; /** #967: whose fault a failed integration was judged to be. */ fault?: { cause: "order" | "other" | "together" | "environment"; order: string | null; reason: string; by: "model" | "rule" } } | null; fix_of?: string | null;
  /** Fleet lane 5: the attempt runs on a Hub worker. Written before the enqueue (key, branch, base, run id), the item id once the Hub answers; a restart
   *  looks the item up by key instead of enqueueing again. */
  remote?: { key: string; attempt: number; item: string | null; at: string } | null;
  /** Fleet lane 5: the key (kid) whose signature on the remote receipt was accepted when the part landed, and the Hub runner that reported it. */
  signed_by?: { kid: string; runner: string | null } | null;
  /** Fleet lane 10: the repository the part changes, by its name in record.repos; absent for the program's home repository (the record's checkout). */
  repo?: string;
  /** Which step of a change across repositories the part is (knowledge/change_order.ts). */
  phase?: import("../knowledge/change_order.ts").Phase;
  /** A step beyond the code change, and the flag a flag step is about. */
  step?: import("../knowledge/change_order.ts").OrderStep;
  flag?: string;
  /** #965: what the order needs from another order (named by order id, with the interface it goes through when that order is in another repository) and what it
   *  hands over to the orders after it. */
  inputs?: OrderInput[]; hands_over?: string[];
  /** #967: the checks its receipt recorded as passed, each with the folder it ran in, and the tree they were last run on together with everything before it. */
  commands?: import("./integrate.ts").OrderCommand[]; checked_on?: string | null;
  /** A workspace command is reusable only with the same declared inputs and their current revisions. */
  checked_inputs?: string | null;
  /** The merge the integrator is about to land, written after its checks passed and before the program branch moves (recoverProgram). */
  landing?: { run_id: string; merge: string; tree: string; head: string; receipt: string; commands: import("./integrate.ts").OrderCommand[]; green: string[] } | null;
  /** #968: the context pack its last attempt started with: sha256 of the pack file beside the record. */
  pack?: { sha256: string; file: string } | null;
  /** What each attempt cost, in order; null: not measured. `usd` above is the sum, or null when one attempt was not measured. */
  spent?: (number | null)[];
  /** Known receipt subtotal by zero-based spent slot. Only a null slot can carry a subtotal. */
  spent_partial?: Record<number, PartialAttemptCost>;
  /** The words of each line its last attempt was handed, by line id. A line a person changed since is not shown by that attempt. */
  given?: Record<string, string>;
  /** A person changed the goal's lines while this order waited, so it is not built any more: it stays in the account and asks nothing of the goal. */
  withdrawn?: boolean }
/** Keep the budget's full-cost slot incomplete even when the receipt priced part of the attempt. */
export function recordAttemptSpend(part: ProgramPart, costUsd: unknown, partial: unknown): void {
  const cost = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null;
  const index = part.spent?.length ?? 0;
  part.spent = [...(part.spent ?? []), cost];
  if (costUsd == null && isPartialAttemptCost(partial)) {
    (part.spent_partial ??= {})[index] = { usd: partial.usd, measured: partial.measured, total: partial.total };
  }
  const total = part.spent.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  part.usd = Number.isFinite(total) && part.spent.every(n => n !== null && Number.isFinite(n) && n >= 0) ? total : null;
}
export interface OrderInput { from: string; what: string; interface?: string }
export interface RecordWave { n: number; parts: Record<string, ProgramPart> }
export interface AcceptanceLine { /** Set on a check a part adds for itself: the part's id. A line without it is the goal's own. */ part?: string; id: string; text: string; covers: string[]; added_wave: number; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null;
  /** Fleet lane 1: the tree the line was last shown green on (a check run on the integration tree after a merge, or the closing check), and the target base commit merged into it then. */
  proven_on?: { tree: string; base: string | null } | null;
  /** Fleet lane 10: the repositories this line needs built together (names in record.repos, "." for the home repository), as the planner marked them on
   *  the part that carries it. Such a line is proven only by a check run with those repositories' final trees side by side; absent: one repository. */
  needs?: string[];
  /** Fleet lane 10: the final tree of each repository a spanning line was shown green with, side by side. */
  proven_across?: Record<string, string> | null;
  /** #966: a drop the planner proposed. The line stays open until a person accepts it; `accepted` is on a line a person agreed to drop, and only such a line is dropped. */
  drop?: { reason: string; round: number; at: string } | null; accepted?: { at: string; by: string } | null }
/** #964: the goal's own lines, frozen before the first plan. The hash covers every line's id and words; only a person changes a line, and each change is a new
 *  revision kept in `history`. */
export interface FrozenLines { sha256: string; at: string; revision: number; history: { revision: number; sha256: string; at: string; by: string; change: string }[] }
/** #964: how the goal's lines were read: from the goal's own list, by a model, or the goal's words as one line when neither gave any. */
export interface GoalReading { at: string; source: "goal" | "model" | "words"; job: { kind: string; size: string; reason: string } | null; assumptions: string[] }
export type PlanDepth = "light" | "standard" | "deep";
export interface ProductPlan { for_whom: string; parts: { name: string; must_do: string[]; lines: string[] }[]; not_included: string[] }
export interface TechnicalPlan { structure: string; interfaces: { name: string; between: string[]; contract: string }[]; data: string; risks: { risk: string; answer: string }[] }
export interface GoalPlan { at: string; depth: { level: PlanDepth; reason: string; by: "model" | "rule" }; product: ProductPlan; technical: TechnicalPlan; sha256: string;
  /** When a person was shown the plan before the build, and how: on the terminal, or in the run's output and this record. `waits`: the build waits for their go or the time. `until`: when it starts by itself; null with waits true: it waits for a go. */
  shown: { at: string; on: "terminal" | "record"; waits: boolean; until?: string | null } | null }
/** #966: something only a person can settle, and what they said. */
export interface GoalAsk { id: string; at: string; kind: "question" | "drop" | "plan" | "repository" | "hold"; text: string; lines?: string[]; answered: { at: string; text: string } | null }
/** Fleet lane 10: a repository other than the home one that a program changes: the checkout it was found at, its own program branch (made there without
 *  being checked out, moved only by compare-and-swap), its target base, its integration worktree, the (base, tree) its lines were labelled on, and its
 *  own pull request. */
export interface ProgramRepo { path: string; branch: string | null; base_branch: string | null; integration: { id: string; worktree: string } | null; label_on: { base: string | null; tree: string; at: string } | null;
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string } }
export interface ProgramInventory { patterns: string[]; commit: string | null; files: string[]; excluded: Record<string, string>; measured_at: string }
/** How the oracle was shown to test something: the sealed tests run with the old units removed. */
export type OracleEvidence = { kind: "red_without_old"; command: string; exit_code: number; removed: string[] };
export interface ProgramOracle { ref: string; commit: string; files: { path: string; sha256: string }[]; sealed_by: { part: string; receipt: string }; evidence: OracleEvidence | null }
export interface ProgramAnswer { wave: number; at: string; source: string; text: string; plan_revision?: string; hub_plan_sha256?: string; outcome_id?: string | null; outcome_action?: "attach" | "acknowledge" | "none"; /** #966: its line changes were carried out (plan/ledger.ts applyAnswers). */ applied?: boolean }
export type HubGoalRequest = {
  request_ref: string; owner: "owner"; goal_sha256: string; checkout_sha256: string;
  assignment?: { owner: string; request_ref: string; expectation_sha256: string; assignment_sha256: string; receiver_sha256?: string; workspace_sha256?: string };
};
export interface CustomerExample { scenario: string; expected: string }
export interface ProgramRecord extends MilestoneRecord {
  hub_request?: HubGoalRequest;
  examples?: { checks: CustomerExample[]; script_sha256: string | null; approved_sha256: string | null; approval_source?: "terminal" | "supervisor" };
  goal: string; waves: RecordWave[]; acceptance: AcceptanceLine[]; inventory: ProgramInventory | null; oracle: ProgramOracle | null; answers: ProgramAnswer[];
  opened_by: { host: string; pid: number; pid_start: string | null; at: string }; complete: boolean; best: { open: number; counted: number } | null;
  /** Set by the program driver: the branch the program works on, each planner session's cost (null when unmeasured) and when it was first opened. */
  /** Workspace membership and constraints stay attached to this goal, even through a bare restart. Never store credentials here. */
  workspace?: { name: string; revision: string; home: string; members: Record<string, string>; initial_home?: string };
  workspace_result?: import("../util/composite_seal.ts").WorkspaceEvidence;
  constraints?: { provider: string; no_pr: boolean; cap_usd: number; model_sha256: string; ledger_sha256?: string };
  cap_error?: string;
  /** The cost limit a person set for the goal, kept so a bare start, a restart or Continue goes on under it. A workspace or delegated goal keeps its own in constraints. */
  cap_usd?: number;
  /** A restart cannot spend the ledger's opening balance, or any later charge, a second time. */
  ledger_open_usd?: number;
  ledger_high_usd?: number;
  branch?: string | null; plan_usd?: (number | null)[]; first_opened?: string;
  /** The sealed old-behaviour tests run on the final tree with the inventoried old files removed: the command, its exit code and the HEAD it ran on. */
  final_check?: { command: string; exit_code: number; head: string } | null;
  /** Shared with lanes F2 and the login helper (read exactly these): what the driver intends (running; stopped on completion, cancel, the no-progress
   *  stop or `loki control stop --all`; held while it waits for a person), why it stopped, the no-progress count, and how many starts in a row resumed
   *  it with no progress since. A stopped program is never continued by a bare start; `loki start --program` with its goal restarts it. */
  wanted?: "running" | "stopped" | "held"; stop_reason?: string | null; no_progress_rounds?: number; resumes_without_progress?: number;
  /** Fleet lane 1: the managed integration worktree (its scratch branch; the program branch moves only by compare-and-swap), the branch the program was
   *  made from (its target base), and the (base, tree) commits the label was computed on. */
  integration?: { id: string; worktree: string } | null; base_branch?: string | null; label_on?: { base: string | null; tree: string; at: string } | null;
  /** Fleet lane 5: parts run on Hub workers (loki start --program --remote): the Hub the driver enqueues to and the origin the workers fetch from and
   *  push to. A bare start that continues the program keeps this mode. The integrator and the label stay with this driver. */
  remote?: { hub: string; origin: string; repo: string } | null;
  /** Fleet lane 10: the one pull request of the program branch. `origin` is pinned when the program first runs with a pull request wanted (the push
   *  script refuses an origin changed since); url, draft and head are written once a pull request was opened or updated for that head. Absent: no
   *  pull request is wanted (--no-pr) or the checkout had no origin. */
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string };
  /** Fleet lane 10: the other repositories this program changes, by name, and the checkout folders the person named with --repo (kept, so a bare start
   *  that continues the program finds them again). Both absent for a program of one repository. */
  repos?: Record<string, ProgramRepo>; repo_folders?: string[];
  workspace_approval?: WorkspaceApproval;
  workspace_heads?: Record<string, string>;
  workspace_advances?: { alias: string; before: string | null; after: string }[];
  /** The calls between the program's repositories, by its names for them, as last read from their manifests and contracts. */
  calls?: import("../knowledge/edges.ts").Edge[];
  /** #964 to #966: how the lines were read, their frozen hash, both plans, what was asked of a person, and when the goal was finished. */
  /** Agreement pinned when the program first dispatches. Null pins the absence of an agreement. */
  outcome_boundary?: string | null;
  reading?: GoalReading | null; frozen?: FrozenLines | null; plan?: GoalPlan | null; asks?: GoalAsk[]; finished_at?: string | null;
  /** The agreement this goal started under, its edge case rulings and the approaches offered. All absent on older records. */
  agreement?: Agreement; edge_rulings?: EdgeRuling[]; alternatives?: PlanAlternative[]; alternative?: AlternativeChoice;
}
export interface Program { path: string; rec: ProgramRecord }
export class ProgramWriteError extends Error {}
export interface GoalResumePin { program_id: string; revision: string; request_ref?: string }

export const programKey = (goal: string): string => sha256(goal.trim());
const opaqueId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(v);
const hubDigest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v) && !/^0+$/.test(v);
export function goalResumePin(value: unknown): GoalResumePin | null {
  if (!isRecord(value) || Object.keys(value).length !== (value.request_ref === undefined ? 2 : 3) ||
      typeof value.program_id !== "string" || !/^[a-f0-9]{16}$/.test(value.program_id) || !hubDigest(value.revision) ||
      (value.request_ref !== undefined && (typeof value.request_ref !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.request_ref)))) return null;
  return { program_id: value.program_id, revision: value.revision,
    ...(typeof value.request_ref === "string" ? { request_ref: value.request_ref } : {}) };
}
/** Identity only. The Hub separately verifies the owner's accepted start receipt. */
export function hubGoalRequest(value: unknown, repoDir: string, goal: string): HubGoalRequest | null {
  if (!isRecord(value) || Object.keys(value).length !== (value.assignment === undefined ? 4 : 5) || value.owner !== "owner" ||
      typeof value.request_ref !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.request_ref) ||
      value.goal_sha256 !== programKey(goal) || typeof value.checkout_sha256 !== "string") return null;
  let assignment: HubGoalRequest["assignment"];
  if (value.assignment !== undefined) {
    const a = value.assignment;
    if (!isRecord(a) || Object.keys(a).length !== 4 + Number(a.receiver_sha256 !== undefined) + Number(a.workspace_sha256 !== undefined) ||
        (a.receiver_sha256 !== undefined && (!hubDigest(a.receiver_sha256) || a.workspace_sha256 !== undefined)) ||
        (a.workspace_sha256 !== undefined && !hubDigest(a.workspace_sha256)) || !opaqueId(a.owner) || a.owner === "owner" ||
        a.request_ref !== "req-" + value.request_ref || !hubDigest(a.expectation_sha256) || !hubDigest(a.assignment_sha256)) return null;
    assignment = { owner: a.owner, request_ref: "req-" + value.request_ref,
      expectation_sha256: a.expectation_sha256, assignment_sha256: a.assignment_sha256,
      ...(a.receiver_sha256 !== undefined ? { receiver_sha256: a.receiver_sha256 } : {}),
      ...(a.workspace_sha256 !== undefined ? { workspace_sha256: a.workspace_sha256 } : {}) };
  }
  try {
    if (value.checkout_sha256 !== sha256(realpathSync(repoDir))) return null;
    return { request_ref: value.request_ref, owner: "owner", goal_sha256: programKey(goal), checkout_sha256: value.checkout_sha256,
      ...(assignment ? { assignment } : {}) };
  } catch { return null; }
}
export function hubGoalInvocation(raw: string, repoDir: string, goal: string): HubGoalRequest | null {
  try { return raw.length <= 1024 && repeatedName(raw) === null ? hubGoalRequest(JSON.parse(raw), repoDir, goal) : null; }
  catch { return null; }
}
export function hubGoalMatches(request: HubGoalRequest, outcome: OutcomeExpectation): boolean {
  const accountable = request.assignment ?? request;
  if (outcome.goal_sha256 !== request.goal_sha256 || outcome.owner !== accountable.owner || outcome.request_ref !== accountable.request_ref)
    return false;
  if (!request.assignment) return true;
  // A stored ProgramOutcome also contains observation fields. Only the original agreement was assigned.
  const { goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds, observer, terms } = outcome;
  const agreed = outcomeInput({ goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds,
    ...(observer !== undefined ? { observer } : {}), ...(terms !== undefined ? { terms } : {}) }, request.goal_sha256);
  return !!agreed && outcomeId(agreed) === request.assignment.expectation_sha256;
}

export const frozenLinesHash = (rec: Pick<ProgramRecord, "acceptance">): string =>
  sha256(JSON.stringify(rec.acceptance.filter(l => !l.part).map(l => [l.id, l.text])));
export interface WorkspaceApprovalMember {
  alias: string; host: string; repo: string; base_ref: string; base_sha: string; start_sha: string;
}
export interface WorkspaceApprovalTransition {
  alias: string; member: string; base_ref: string; base_sha: string | null; start_sha: string | null;
}
export interface WorkspaceApproval { revision: string; members: WorkspaceApprovalMember[]; transitions?: WorkspaceApprovalTransition[] }

/** Initial writer identity. The Hub binds tenant grants and physical
 * checkouts independently and supplies the live assignment guard. */
function approvedWriterRows(members: readonly WorkspaceApprovalMember[]): string[][] | null {
  if (!Array.isArray(members) || members[0]?.alias !== ".") return null;
  const repos = new Set<string>();
  const rows: string[][] = [];
  for (const [i, member] of members.entries()) {
    if (!member || Object.keys(member).length !== 6 || typeof member.alias !== "string" ||
        (i > 0 && (!/^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,199}$/.test(member.alias) ||
          member.alias <= members[i - 1]!.alias)) ||
        typeof member.host !== "string" || cleanHost(member.host) !== member.host || member.host !== members[0]!.host ||
        typeof member.repo !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(member.repo) || repos.has(member.repo) ||
        typeof member.base_ref !== "string" || !/^refs\/heads\/[^\s~^:?*\[\\]+$/.test(member.base_ref) ||
        member.base_ref.includes("..") || member.base_ref.includes("@{") ||
        member.base_ref.slice("refs/heads/".length).split("/").some((piece: string) => !piece || piece.startsWith(".") || piece.endsWith(".lock")) ||
        member.base_ref.endsWith(".") || typeof member.base_sha !== "string" ||
        !commitPin(member.base_sha) || member.start_sha !== member.base_sha) return null;
    repos.add(member.repo);
    rows.push([member.alias, member.host, member.repo, member.base_ref, member.base_sha, member.start_sha]);
  }
  return rows;
}

export function workspaceWriterDigest(members: readonly WorkspaceApprovalMember[]): string | null {
  if (!Array.isArray(members) || members.length < 2) return null;
  const rows = approvedWriterRows(members);
  return rows && sha256(JSON.stringify(["loki.goal.writers/1", rows]));
}

/** Durable delivery scope. A read-only peer is bound to the one primary
 * artifact but is never a second writer or an implicit single checkout. */
export type WriterScope =
  | { scope_kind: "single_repository"; single_sha256: string; receiver_sha256?: never; workspace_sha256?: never; heads_sha256?: never }
  | { scope_kind: "paired_receiver"; single_sha256: string; receiver_sha256: string; workspace_sha256?: never; heads_sha256?: never }
  | { scope_kind?: never; single_sha256?: never; receiver_sha256?: never; workspace_sha256: string; heads_sha256: string };

/** Include the primary's final commit. The outer scope always distinguishes
 * a single checkout from a primary with an authorized, unchanged receiver. */
export function singleWriterDigest(member: WorkspaceApprovalMember & { head: string }): string | null {
  if (!member || Object.keys(member).length !== 7) return null;
  const { head, ...initial } = member;
  const rows = approvedWriterRows([initial]);
  if (!rows || !commitPin(head) || head.length !== 40 || initial.base_sha.length !== 40 || head === initial.base_sha) return null;
  return sha256(JSON.stringify(["loki.goal.single-repository/1", rows[0], head]));
}

export function prospectiveWorkspaceWriters(home: string, env = process.env, selected?: string): WorkspaceApprovalMember[] | null {
  try {
    const ws = workspaceOf(home, env, selected), host = ghHost(env);
    if (!ws || !host || ws.missing.length || ws.outside.length || !ws.config.integration?.proof) return null;
    const members: WorkspaceApprovalMember[] = [];
    for (const member of [{ name: ".", dir: home, id: ws.home }, ...ws.repos].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const repo = approvedSlugOnHost(readOriginUrl(member.dir), env);
      if (!repo || repo !== member.id?.toLowerCase() || !lstatSync(join(member.dir, ".git")).isDirectory()) return null;
      const base_ref = git(member.dir, ["symbolic-ref", "-q", "HEAD"]);
      if (!base_ref.startsWith("refs/heads/") || safeGitSpawn(member.dir, ["check-ref-format", base_ref]).status !== 0) return null;
      const base_sha = exactWorkspaceRef(member.dir, base_ref);
      const status = safeGitSpawn(member.dir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], { encoding: "utf8" });
      if (status.status !== 0 || status.stdout !== "" || base_sha !== headSha(member.dir)) return null;
      members.push({ alias: member.name, host, repo, base_ref, base_sha, start_sha: base_sha });
    }
    return workspaceWriterDigest(members) ? members : null;
  } catch { return null; }
}

export function workspaceWriterApprovalMatches(pin: string, approval: WorkspaceApproval): boolean {
  return hubDigest(pin) && approval?.transitions === undefined && workspaceWriterDigest(approval?.members) === pin;
}

export function workspaceWriterOrdersMatch(rec: ProgramRecord, members: readonly WorkspaceApprovalMember[]): boolean {
  const aliases = new Set(members.map(member => member.alias));
  return !rec.repo_folders?.length && Object.keys(rec.repos ?? {}).every(alias => alias !== "." && aliases.has(alias)) &&
    rec.acceptance.every(line => line.needs?.every(alias => aliases.has(alias)) ?? true) &&
    rec.waves.every(wave => Object.values(wave.parts).every(part => aliases.has(part.repo ?? ".") && part.phase !== "contract"));
}

export function delegatedWritersMatch(rec: Partial<ProgramRecord>): boolean {
  const pin = rec.hub_request?.assignment?.workspace_sha256, roster = rec.workspace_approval;
  if (!pin || rec.hub_request?.assignment?.receiver_sha256 || !roster || !rec.workspace || !isProgram(rec) ||
      rec.workspace.revision !== roster.revision || !workspaceWriterApprovalMatches(pin, roster) ||
      !workspaceWriterOrdersMatch(rec, roster.members) || !workspaceHeadLineage(rec)) return false;
  const [home, ...peers] = roster.members;
  return rec.workspace.home === home!.repo && isDeepStrictEqual(rec.workspace.members, Object.fromEntries(peers.map(m => [m.alias, m.repo])));
}
/** The Hub separately authorizes read access and checks the live lease. This
 * digest only identifies the receiver whose pinned tree may join the proof. */
export const receiverDigest = (host: string, repo: string, base_ref: string, head: string) =>
  sha256(JSON.stringify(["loki.goal.receiver/1", host, repo, base_ref, head]));

export function receiverApprovalMatches(pin: string, approval: WorkspaceApproval): boolean {
  if (!Array.isArray(approval?.members)) return false;
  const [home, peer] = approval.members;
  return hubDigest(pin) && approval.members.length === 2 && approval.transitions === undefined &&
    home?.alias === "." && !!peer && peer.alias !== "." && peer.host === home.host && peer.repo !== home.repo &&
    peer.start_sha === peer.base_sha && commitPin(peer.start_sha) &&
    pin === receiverDigest(peer.host, peer.repo, peer.base_ref, peer.start_sha);
}

/** Reopen the receiver before planning, on resume and at the work boundaries.
 * The integration proof runs on detached snapshots, never a peer work order. */
export function receiverCurrent(home: string, ws: Workspace | null, pin: string, env = process.env): boolean {
  try {
    const host = ghHost(env), peer = ws?.repos[0];
    if (!host || !ws || ws.repos.length !== 1 || !peer?.id || ws.missing.length || ws.outside.length ||
        !ws.config.integration?.proof || ws.home === peer.id ||
        approvedSlugOnHost(readOriginUrl(home), env) !== ws.home ||
        approvedSlugOnHost(readOriginUrl(peer.dir), env) !== peer.id ||
        !lstatSync(join(peer.dir, ".git")).isDirectory()) return false;
    const ref = git(peer.dir, ["symbolic-ref", "-q", "HEAD"]), tip = headSha(peer.dir);
    if (!ref.startsWith("refs/heads/") || !tip || !commitPin(tip) || pin !== receiverDigest(host, peer.id, ref, tip)) return false;
    const clean = safeGitSpawn(peer.dir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], { encoding: "utf8" });
    return clean.status === 0 && clean.stdout === "";
  } catch { return false; }
}

/** The ordered workspace is a single writer and one unchanged reader. */
export function delegatedWorkspaceMatches(rec: Partial<ProgramRecord>): boolean {
  const pin = rec.hub_request?.assignment?.receiver_sha256, roster = rec.workspace_approval;
  if (!pin || !roster || !rec.workspace || !isProgram(rec) || linkedGoalUsesPeers(rec) ||
      rec.workspace.revision !== roster.revision || !receiverApprovalMatches(pin, roster) ||
      !workspaceHeadLineage(rec) || rec.workspace_advances?.some(change => change.alias !== ".")) return false;
  const [home, peer] = roster.members;
  return rec.workspace.home === home!.repo && isDeepStrictEqual(rec.workspace.members, { [peer!.alias]: peer!.repo });
}

const commitPin = (value: string): boolean => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value);
const exactWorkspaceRef = (dir: string, ref: string): string => {
  const name = git(dir, ["for-each-ref", "--format=%(refname)", ref]);
  return name.split("\n").includes(ref) ? git(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]) : "";
};

/** The Hub link without a reviewed workspace grants only the original checkout. */
export function linkedGoalUsesPeers(rec: ProgramRecord): boolean {
  return !!(rec.repo_folders?.length || Object.keys(rec.repos ?? {}).length ||
    rec.acceptance.some(line => line.needs?.some(alias => alias !== ".")) ||
    rec.waves.some(wave => Object.values(wave.parts).some(part =>
      (part.repo && part.repo !== ".") || part.phase === "contract")));
}

export function workspaceHeadLineage(rec: ProgramRecord): boolean {
  const { workspace_approval: approved, workspace_heads: heads, workspace_advances: advances } = rec;
  if (!approved || !Array.isArray(approved.members) || approved.members.some(item => !item || typeof item.alias !== "string") ||
      (approved.transitions !== undefined && (!Array.isArray(approved.transitions) ||
        approved.transitions.some(item => !item || typeof item.alias !== "string"))) ||
      !isRecord(heads) || !Array.isArray(advances)) return false;
  const lineage = new Map<string, string | null>([
    ...approved.members.map(item => [item.alias, item.start_sha] as const),
    ...(approved.transitions ?? []).map(item => [item.alias, item.start_sha] as const),
  ]);
  for (const advance of advances) {
    if (!advance || !lineage.has(advance.alias) || lineage.get(advance.alias) !== advance.before ||
        !Object.hasOwn(heads, advance.alias) || !commitPin(advance.after)) return false;
    if (advance.before === null) {
      const transition = approved.transitions?.find(item => item.alias === advance.alias);
      if (!transition || lineage.get(transition.member) !== advance.after) return false;
    }
    lineage.set(advance.alias, advance.after);
  }
  return Object.keys(heads).every(alias => lineage.has(alias)) &&
    [...lineage].every(([alias, head]) => head === (Object.hasOwn(heads, alias) ? heads[alias] : null));
}

/** Resolve only declared, distinct checkouts, using live origin and local refs. No paths or remote credentials leave here. */
export function captureWorkspaceApproval(home: string, rec: ProgramRecord, env = process.env,
    transitionAliases?: readonly string[]): WorkspaceApproval | null {
  const assignment = rec.hub_request?.assignment;
  if (!rec.workspace || !rec.hub_request || (assignment && !assignment.receiver_sha256 && !assignment.workspace_sha256) ||
      rec.branch !== `loki/prog-${rec.spec_sha256.slice(0, 16)}`) return null;
  try {
    const ws = workspaceOf(home, env, rec.workspace.name), host = ghHost(env);
    if (!host || !ws || ws.revision !== rec.workspace.revision || ws.missing.length || ws.outside.length ||
        ws.home !== rec.workspace.home || !isDeepStrictEqual(rec.workspace.members, Object.fromEntries(ws.repos.map(r => [r.name, r.id])))) return null;
    if (assignment?.receiver_sha256 && (!receiverCurrent(home, ws, assignment.receiver_sha256, env) || linkedGoalUsesPeers(rec))) return null;
    const members: WorkspaceApprovalMember[] = [], seen = new Set<string>();
    for (const member of [{ name: ".", dir: home, id: ws.home }, ...ws.repos].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const repo = approvedSlugOnHost(readOriginUrl(member.dir), env);
      if (!repo || repo !== member.id?.toLowerCase() || seen.has(repo)) return null;
      seen.add(repo);
      const state = member.name === "." ? rec : rec.repos?.[member.name];
      if (state && state.branch !== rec.branch) return null;
      if (state && member.name !== "." && realpathSync(rec.repos![member.name]!.path) !== realpathSync(member.dir)) return null;
      const base_ref = state?.base_branch ? `refs/heads/${state.base_branch}` : state ? "" : git(member.dir, ["symbolic-ref", "-q", "HEAD"]);
      if (!base_ref.startsWith("refs/heads/") || safeGitSpawn(member.dir, ["check-ref-format", base_ref]).status !== 0) return null;
      const base_sha = exactWorkspaceRef(member.dir, base_ref);
      if (!state && git(member.dir, ["rev-parse", "--verify", "-q", `refs/heads/${rec.branch}^{commit}`])) return null;
      const start_sha = state?.branch ? exactWorkspaceRef(member.dir, `refs/heads/${state.branch}`) :
        (state ? "" : git(member.dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]));
      if (!commitPin(base_sha) || !commitPin(start_sha)) return null;
      members.push({ alias: member.name, host, repo, base_ref, base_sha, start_sha });
    }
    const transitions: WorkspaceApprovalTransition[] = [];
    const aliases = new Set(transitionAliases ?? rec.workspace_approval?.transitions?.map(item => item.alias) ?? []);
    if (Object.keys(rec.repos ?? {}).some(alias => !aliases.has(alias) && !ws.repos.some(member => member.name === alias))) return null;
    for (const alias of [...aliases].sort()) {
      const member = contractOf(alias), pin = members.find(item => item.alias === member);
      const dir = member === "." ? home : ws.repos.find(item => item.name === member)?.dir;
      if (member === null || alias !== contractStep(member) || !pin || !dir) return null;
      const state = rec.repos?.[alias], branch = `${rec.branch}-contract`;
      const ref = `refs/heads/${branch}`, head = exactWorkspaceRef(dir, ref);
      if (!head && git(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])) return null;
      const base_sha = member === "." || rec.repos?.[member] ? pin.start_sha : null;
      if (state ? (!base_sha || state.branch !== branch || state.base_branch !== rec.branch ||
          realpathSync(state.path) !== realpathSync(dir) || !commitPin(head)) : !!head) return null;
      transitions.push({ alias, member, base_ref: `refs/heads/${rec.branch}`, base_sha, start_sha: head || null });
    }
    const scope = { revision: ws.revision, members, ...(transitions.length ? { transitions } : {}) };
    if (assignment?.receiver_sha256 && !receiverApprovalMatches(assignment.receiver_sha256, scope)) return null;
    if (assignment?.workspace_sha256 && (scope.transitions || !workspaceWriterOrdersMatch(rec, members) ||
        (rec.workspace_approval ? !delegatedWritersMatch(rec) : !workspaceWriterApprovalMatches(assignment.workspace_sha256, scope)))) return null;
    return scope;
  } catch { return null; }
}

/** Compare the stable inputs to the reviewed plan. A part's progress changes the line states during execution. */
function hubPlanPin(rec: ProgramRecord, revision: string, outcome: string, wave: number): string | null {
  const { hub_request: request, plan, frozen } = rec, ask = rec.asks?.findLast(q => q.kind === "plan");
  if (!request || !plan?.shown?.waits || plan.shown.until != null || !ask ||
      !frozen || frozenLinesHash(rec) !== frozen.sha256 || plan.sha256 !== sha256(JSON.stringify([plan.product, plan.technical]))) return null;
  // ProgramAnswer.wave names the next planning round. The review showed the preceding round's orders.
  const orders = Object.values(rec.waves.find(w => w.n === wave - 1)?.parts ?? {}).map(part =>
    [part.id, part.title, part.slice, part.depends_on, part.repo, part.lines, part.write_scope, part.inputs, part.hands_over,
      ...(rec.workspace ? [part.phase] : [])]);
  const a = request.assignment;
  if (rec.workspace ? (!rec.workspace_approval || (a && !(a.workspace_sha256 ? delegatedWritersMatch(rec) : delegatedWorkspaceMatches(rec)))) :
      (a?.receiver_sha256 || a?.workspace_sha256 || linkedGoalUsesPeers(rec))) return null;
  return sha256(JSON.stringify([request.request_ref, request.owner, request.goal_sha256, request.checkout_sha256,
    ...(a ? [a.owner, a.request_ref, a.expectation_sha256, a.assignment_sha256] : []),
    ...(a?.receiver_sha256 ? [a.receiver_sha256] : []),
    ...(a?.workspace_sha256 ? [a.workspace_sha256] : []),
    revision, outcome, plan.sha256, plan.shown, frozen.revision, frozen.sha256, ask.id, ask.at, wave, orders,
    ...(rec.workspace ? [rec.workspace_approval] : [])]));
}
function hubDecision(rec: ProgramRecord): ProgramAnswer | undefined {
  const go = rec.answers.findLast(a => a.hub_plan_sha256 !== undefined);
  return !!go?.hub_plan_sha256 && go.text === "go" &&
    hubDigest(go.plan_revision) && hubDigest(go.outcome_id) &&
    (!rec.hub_request?.assignment || rec.hub_request.assignment.expectation_sha256 === go.outcome_id) &&
    (go.outcome_action === "attach" || go.outcome_action === "acknowledge") &&
    go.hub_plan_sha256 === hubPlanPin(rec, go.plan_revision, go.outcome_id, go.wave) ? go : undefined;
}
export function hubPlanConsent(rec: ProgramRecord, outcomeId: string): "approved" | "recorded" | "awaiting" {
  const go = hubDecision(rec);
  if (!go || go.outcome_id !== outcomeId) return "awaiting";
  return go.applied === true ? "approved" : "recorded";
}
/** Bind a verified, applied decision to the signed statement. Include only
 * digests in the portable receipt. Legacy unlinked programs have neither pin. */
export function hubApproval(rec: ProgramRecord, outcome: string | undefined) {
  const answer = hubDecision(rec);
  return rec.hub_request && outcome && answer?.applied === true && answer.outcome_id === outcome &&
    answer.hub_plan_sha256 && answer.plan_revision
    ? { approved_revision: answer.plan_revision, hub_plan_sha256: answer.hub_plan_sha256,
        ...(rec.hub_request.assignment?.receiver_sha256 ? { receiver_sha256: rec.hub_request.assignment.receiver_sha256 } : {}),
        ...(rec.hub_request.assignment?.workspace_sha256 ? { workspace_sha256: rec.hub_request.assignment.workspace_sha256 } : {}) } : null;
}
export function matchesHubApproval(rec: Partial<ProgramRecord>, statement: Pick<import("../util/composite_seal.ts").ProgramComposite,
    "goal_context" | "expectation_sha256" | "goal_sha256">) {
  const signed = statement.goal_context;
  if (signed?.receiver_sha256 !== rec?.hub_request?.assignment?.receiver_sha256 ||
      signed?.workspace_sha256 !== rec?.hub_request?.assignment?.workspace_sha256) return false;
  if (!rec?.hub_request && !signed?.hub_plan_sha256 &&
      !(Array.isArray(rec?.answers) && rec.answers.some(a => a?.hub_plan_sha256 !== undefined))) return true;
  if (!rec?.hub_request || !isProgram(rec) || !rec.complete || !signed?.hub_plan_sha256 ||
      rec.spec_sha256 !== statement.goal_sha256 || programKey(rec.goal) !== statement.goal_sha256 ||
      rec.outcome_boundary !== statement.expectation_sha256 || !Array.isArray(rec.answers)) return false;
  try {
    const approval = hubApproval(rec, statement.expectation_sha256);
    return !!approval && signed.hub_plan_sha256 === approval.hub_plan_sha256 &&
      signed.approved_revision === approval.approved_revision && signed.opened_at === rec.first_opened &&
      signed.plan_sha256 === rec.plan?.sha256 && signed.frozen_sha256 === rec.frozen?.sha256 &&
      isDeepStrictEqual(signed.workspace_approval, rec.workspace_approval);
  } catch { return false; }
}
export const hubPlanApproved = (rec: ProgramRecord): boolean => hubDecision(rec)?.applied === true;
export const programRecordPath = (repoDir: string, goal: string): string => join(repoDir, ".loki", "milestones", `${programKey(goal).slice(0, 16)}.json`);
/** One checkable condition of an agreement. An absent field was not given. */
export interface AgreementCondition {
  id: string; text: string;
  /** Seconds each case has to satisfy the condition. */
  case_deadline_s?: number;
  /** Seconds the condition is watched before it can be read. */
  observe_s?: number;
  /** The named place the reading comes from. */
  source?: string;
}
/** A condition nobody can read is unknown, never met. */
export type ConditionState = "met" | "missed" | "unknown";
/** What was agreed beyond the one signed metric. Every field is optional, and absent means "not given". */
export interface AgreementTerms {
  conditions?: AgreementCondition[];
  requester?: string;
  /** Defaults to the requester (agreementOwner). */
  owner?: string;
  customers?: string[];
  baseline?: string;
  /** An ISO 8601 date or time. */
  deadline?: string;
  constraints?: string[];
  exceptions?: string[];
  /** How to undo it safely, from the delivery line, or the words "none known". */
  reversal?: string;
}
export type StartRoute = "terminal" | "queue" | "webhook" | "hub";
export interface AgreementApproval { state: "approved" | "not_approved_by_person"; via: StartRoute; at: string }
/** The agreement one start is made under. */
export interface Agreement extends AgreementTerms { goal_sha256: string; approval?: AgreementApproval; /** Deadline words a goal stated that are not a date. */ deadline_unread?: string;
  /** Facts given two ways, one sentence each. */ disputed?: string[]; /** The spend and time limits of the start this was agreed for. */ limits?: string[] }
export const agreementOwner = (t: AgreementTerms): string | null => t.owner ?? t.requester ?? null;
/** How to undo the change safely, as given. */
export const reversalLine = (t: AgreementTerms): string => t.reversal ?? "none known";
/** The terms as lines a person reads, one fact per line. Whitespace inside a value is flattened so it cannot pose as another line. */
export function agreementLines(t: AgreementTerms & { deadline_unread?: string; disputed?: string[]; limits?: string[] } = {}): string[] {
  const one = (v: string | null | undefined): string => v?.replace(/\s+/g, " ").trim() || "not given";
  const list = (v: string[] | undefined): string => v === undefined ? "not given" : v.length ? v.map(one).join("; ") : "none";
  const time = (n: number | undefined): string => n === undefined ? "not given" : `${n}s`;
  return [
    `Requester: ${one(t.requester)}`, `Owner: ${one(agreementOwner(t))}`, `Affected customers: ${list(t.customers)}`,
    `Baseline: ${one(t.baseline)}`, `Deadline: ${t.deadline === undefined && t.deadline_unread ? `not read: "${one(t.deadline_unread)}"` : one(t.deadline)}`, `Constraints: ${list(t.constraints)}`,
    `Exceptions: ${list(t.exceptions)}`, `Safe reversal: ${one(reversalLine(t))}`,
    ...(t.limits?.length ? [`Limits when agreed: ${list(t.limits)}`] : []), ...(t.disputed ?? []).map((d) => `Disputed: ${one(d)}`),
    ...(t.conditions?.length ? t.conditions.map(c => `Condition ${one(c.id)}: ${one(c.text)} (deadline per case: ${time(c.case_deadline_s)}; observation period: ${time(c.observe_s)}; data source: ${one(c.source)})`)
      : [`Conditions: ${t.conditions ? "none" : "not given"}`]),
  ];
}
/** A state is met or missed only when a reading from the condition's named source says so. */
export const conditionState = (c: AgreementCondition, reading?: { source: string; met: boolean } | null): ConditionState =>
  !c.source || !reading || reading.source !== c.source || typeof reading.met !== "boolean" ? "unknown" : reading.met ? "met" : "missed";

const words = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const seconds = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const onlyKeys = (v: Record<string, unknown>, keys: string[]): boolean => Object.keys(v).every(k => keys.includes(k));
/** Strict shape check. The value is returned as given, so its signed bytes do not change. */
export function agreementTerms(v: unknown): AgreementTerms | null {
  if (!isRecord(v) || !onlyKeys(v, ["conditions", "requester", "owner", "customers", "baseline", "deadline", "constraints", "exceptions", "reversal"])) return null;
  for (const k of ["requester", "owner", "baseline", "reversal"]) if (v[k] !== undefined && !words(v[k])) return null;
  if (v.deadline !== undefined && (!words(v.deadline) || !/^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(v.deadline) || Number.isNaN(Date.parse(v.deadline)) ||
      // A day the month does not have is refused, not rolled into the next month.
      new Date(`${v.deadline.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== v.deadline.slice(0, 10))) return null;
  for (const k of ["customers", "constraints", "exceptions"]) if (v[k] !== undefined && !(Array.isArray(v[k]) && (v[k] as unknown[]).every(words))) return null;
  if (v.conditions !== undefined) {
    if (!Array.isArray(v.conditions)) return null;
    const ids = new Set<string>();
    for (const c of v.conditions) {
      if (!isRecord(c) || !onlyKeys(c, ["id", "text", "case_deadline_s", "observe_s", "source"]) || !words(c.id) || !words(c.text) || ids.has(c.id) ||
          (c.case_deadline_s !== undefined && !seconds(c.case_deadline_s)) || (c.observe_s !== undefined && !seconds(c.observe_s)) ||
          (c.source !== undefined && !words(c.source))) return null;
      ids.add(c.id);
    }
  }
  return v as AgreementTerms;
}
/** A class of edge case in goal review: a rule, or the owner's "not applicable". With neither it is open. */
export type EdgeClass = "duplicate_event" | "partial_effect" | "split_effect" | "missing_confirmation" | "late_case";
export interface EdgeRuling { class: EdgeClass; rule?: string; not_applicable?: { by: string; reason: string } }
/** One way to build a standard or deep goal. A null cost is unknown. */
export interface PlanAlternative { id: string; approach: string; cost_usd: { low: number; high: number } | null; risk: string; preview: string }
export interface AlternativeChoice { id: string; at: string; by: string }

export interface OutcomeExpectation {
  goal_sha256: string;
  request_ref: string;
  owner: string;
  metric: string;
  baseline: number;
  direction: "increase" | "decrease";
  target: number;
  window_seconds: number;
  /** Optional, operator-chosen observer pinned before the program is sealed. */
  observer?: { public_key: string; max_age_s: number; min_samples: number; target: string; environment: "preview" | "staging" | "production" };
  /** Absent on agreements signed before terms existed; their bytes and id are unchanged. */
  terms?: AgreementTerms;
}
export type ProgramOutcome = OutcomeExpectation & {
  id: string;
  observation: "pending" | "met" | "missed" | "stale" | "unavailable";
  measurement?: import("../ship/business_outcome.ts").OutcomeMeasurement;
  replacement?: import("../ship/business_outcome.ts").OutcomeReplacement;
};
export const outcomePath = (p: Pick<Program, "path">): string => p.path.replace(/\.json$/, ".outcome.json");
export function programOutcomePresent(p: Pick<Program, "path">): boolean {
  try { return lstatSync(outcomePath(p), { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}
/** The most a success agreement file may hold. */
const OUTCOME_BYTES = 4096;
const outcomeText = (expected: OutcomeExpectation): string => JSON.stringify({ id: outcomeId(expected), expectation: expected }) + "\n";
export function outcomeInput(input: unknown, goal: string): OutcomeExpectation | null {
  if (!isRecord(input) || Object.keys(input).length !== 8 + Number(input.observer !== undefined) + Number(input.terms !== undefined)) return null;
  const { goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds } = input;
  if (goal_sha256 !== goal || !/^[a-f0-9]{64}$/.test(goal) || !opaqueId(request_ref) || !opaqueId(owner) || !opaqueId(metric) ||
      typeof baseline !== "number" || !Number.isFinite(baseline) || typeof target !== "number" || !Number.isFinite(target) ||
      typeof window_seconds !== "number" || !Number.isInteger(window_seconds) || window_seconds < 1 || window_seconds > 31_536_000 ||
      (direction !== "increase" && direction !== "decrease") || (direction === "increase" ? target <= baseline : target >= baseline)) return null;
  const expected: OutcomeExpectation = { goal_sha256, request_ref, owner, metric, baseline, direction, target, window_seconds };
  if (input.observer !== undefined) {
    const observer = outcomeObserver(input.observer);
    if (!observer) return null;
    expected.observer = observer;
  }
  if (input.terms !== undefined) {
    const terms = agreementTerms(input.terms);
    if (!terms) return null;
    expected.terms = terms;
    // Terms that could be saved but never read back are refused here.
    if (Buffer.byteLength(outcomeText(expected)) > OUTCOME_BYTES) return null;
  }
  return expected;
}
export function outcomeObserver(o: unknown): NonNullable<OutcomeExpectation["observer"]> | null {
  if (!isRecord(o) || Object.keys(o).length !== 5 ||
      typeof o.public_key !== "string" || !/^[a-f0-9]{64}$/.test(o.public_key) || /^0+$/.test(o.public_key) ||
      typeof o.max_age_s !== "number" || !Number.isSafeInteger(o.max_age_s) || o.max_age_s < 1 || o.max_age_s > 86400 ||
      typeof o.min_samples !== "number" || !Number.isSafeInteger(o.min_samples) || o.min_samples < 1 ||
      typeof o.target !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.target) ||
      (o.environment !== "preview" && o.environment !== "staging" && o.environment !== "production")) return null;
  return { public_key: o.public_key, max_age_s: o.max_age_s, min_samples: o.min_samples, target: o.target, environment: o.environment };
}
export const outcomeId = (expectation: OutcomeExpectation): string => sha256(JSON.stringify(expectation));
function outcomeJson(text: string) {
  if (repeatedName(text) !== null) throw new Error("An outcome field was repeated.");
  return JSON.parse(text);
}
/** Read only this goal's expected business outcome. An expectation supplies no observation. */
type OutcomeProgram = Pick<Program, "path"> & { rec: Pick<ProgramRecord, "goal" | "spec_sha256"> };
export function storedOutcome(p: OutcomeProgram, text: string): ProgramOutcome | null {
  if (programKey(p.rec.goal) !== p.rec.spec_sha256 || basename(p.path) !== p.rec.spec_sha256.slice(0, 16) + ".json") return null;
  return decodeOutcome(text, p.rec.spec_sha256);
}
function decodeOutcome(text: string, goal: string): ProgramOutcome | null {
  try {
    const raw = outcomeJson(text);
    if (!isRecord(raw) || Object.keys(raw).length !== 2) return null;
    const expected = outcomeInput(raw.expectation, goal);
    return expected && raw.id === outcomeId(expected) ? { ...expected, id: raw.id, observation: "pending" } : null;
  } catch { return null; }
}
export async function programOutcome(p: OutcomeProgram): Promise<ProgramOutcome | null> {
  try { return storedOutcome(p, await snapshot(outcomePath(p), OUTCOME_BYTES)); }
  catch { return null; }
}
export type PlanOutcomeState = { state: "absent" | "invalid" } | { state: "confirmed"; outcome: ProgramOutcome };
/** Bounded, no-follow read usable inside the synchronous program write gate. */
export function planOutcomeState(p: OutcomeProgram): PlanOutcomeState {
  let fd: number | undefined;
  try {
    fd = openSync(outcomePath(p), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > OUTCOME_BYTES) return { state: "invalid" };
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return { state: "invalid" };
    const outcome = storedOutcome(p, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return outcome ? { state: "confirmed", outcome } : { state: "invalid" };
  } catch (e) {
    return { state: (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "invalid" };
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function outcomeAgreementProblem(p: Program, current = planOutcomeState(p)): string | null {
  if (p.rec.hub_request === undefined && p.rec.answers.some(a => a.hub_plan_sha256 !== undefined))
    return "the reviewed local Hub request is missing";
  if (p.rec.hub_request !== undefined &&
      (!hubGoalRequest(p.rec.hub_request, dirname(dirname(dirname(p.path))), p.rec.goal) ||
       (current.state === "confirmed" && !hubGoalMatches(p.rec.hub_request, current.outcome)) ||
       (p.rec.complete && (current.state !== "confirmed" || hubPlanConsent(p.rec, current.outcome.id) !== "approved"))))
    return "the goal or success agreement differs from the original local Hub request";
  if (current.state === "invalid") return "the success agreement is invalid; review the goal before continuing";
  const identity = current.state === "confirmed" ? current.outcome.id : null;
  const decisions = p.rec.answers.filter(a => a.outcome_action !== undefined);
  if ((p.rec.outcome_boundary !== undefined && p.rec.outcome_boundary !== identity) ||
      decisions.some(a => !a.plan_revision || a.outcome_id !== identity ||
        (a.outcome_action === "none" ? identity !== null : (a.outcome_action !== "attach" && a.outcome_action !== "acknowledge") || identity === null)))
    return "the success agreement differs from the approved plan or execution; review the exact agreement before continuing";
  return null;
}

/** Bind the first execution in the same gate that accepts plan decisions and attaches agreements. */
export function bindExecutionOutcome(p: Program): string | null {
  return withGate(p.path + ".gate", () => {
    const rec = readJson(p.path);
    if (!isProgram(rec) || rec.spec_sha256 !== p.rec.spec_sha256) return "the current goal record could not be confirmed";
    const disk = { path: p.path, rec }, outcome = planOutcomeState(disk), problem = outcomeAgreementProblem(disk, outcome);
    if (problem) return problem;
    if (!isDeepStrictEqual(rec.hub_request, p.rec.hub_request) || (rec.hub_request &&
        (outcome.state !== "confirmed" || rec.answers.some(a => !a.applied) || hubPlanConsent(rec, outcome.outcome.id) !== "approved" ||
         !isDeepStrictEqual(hubDecision(rec), hubDecision(p.rec)))))
      return "approve the current plan and its matching success agreement in the local Hub before building";
    if (rec.outcome_boundary === undefined) {
      const priorRun = rec.waves.some(w => Object.values(w.parts).some(x => !x.closing && (!!x.attempt || !!x.run_id)));
      if (outcome.state === "confirmed" && priorRun && !rec.answers.some(a => a.outcome_id === outcome.outcome.id))
        return "an earlier execution did not confirm this success agreement";
      rec.outcome_boundary = outcome.state === "confirmed" ? outcome.outcome.id : null;
      writeProgramLocked(p.path, rec);
    }
    p.rec.outcome_boundary = rec.outcome_boundary;
    return null;
  });
}
// CLI Go may predate the Hub's typed decision metadata. It still closes an absent agreement to new attachments.
const hasLegacyGo = (rec: ProgramRecord): boolean => !rec.hub_request && rec.answers.some(a => !a.outcome_action &&
  a.text.split("\n").some(line => /^(?:go|go ahead|build it|yes)\W*$/i.test(line.trim().replace(/\s+/g, " "))));
const writeOutcome = (p: OutcomeProgram, expected: OutcomeExpectation): boolean =>
  createExclusive(outcomePath(p), outcomeText(expected));

/** Store next to the record, so a simultaneous driver write cannot erase the operator's expectation. */
export async function attachProgramOutcome(repoDir: string, file: string): Promise<string> {
  const p = openProgramFor(repoDir);
  if (!p) throw new Error("No open program in this checkout.");
  const expected = outcomeInput(outcomeJson(await snapshot(file, OUTCOME_BYTES)), p.rec.spec_sha256);
  if (!expected || programKey(p.rec.goal) !== expected.goal_sha256 || programRecordPath(repoDir, p.rec.goal) !== p.path)
    throw new Error("Supply the current goal SHA-256, opaque request, owner and metric IDs, and a matching baseline, direction, target and window.");
  return withGate(p.path + ".gate", () => {
    const current = openProgramFor(repoDir);
    if (!current || current.path !== p.path || current.rec.spec_sha256 !== expected.goal_sha256)
      throw new Error("This goal closed or changed while reading its customer target.");
    if (!isDeepStrictEqual(current.rec.hub_request, p.rec.hub_request) || (current.rec.hub_request !== undefined &&
        (!hubGoalRequest(current.rec.hub_request, repoDir, current.rec.goal) || !hubGoalMatches(current.rec.hub_request, expected))))
      throw new Error("Use the original local Hub request and owner for this goal.");
    const existing = planOutcomeState(current), id = outcomeId(expected);
    if (existing.state === "confirmed" && existing.outcome.id === id) return id;
    if (existing.state !== "absent" || current.rec.outcome_boundary !== undefined || hasLegacyGo(current.rec) || current.rec.answers.some(a => a.plan_revision && a.outcome_action === "none") ||
        !writeOutcome(current, expected)) throw new Error("An outcome cannot be added after the plan decision or over an existing agreement.");
    return id;
  });
}
/** The durable root for part worktrees, next to the record (never the OS temp folder, which a reboot can clear). */
export const programWorktreeRoot = (p: Program): string => p.path.replace(/\.json$/, ".worktrees");
export const programOracleRef = (rec: ProgramRecord): string => `refs/loki/program/${rec.spec_sha256.slice(0, 16)}/oracle`;
export function isProgram(r: unknown): r is ProgramRecord { const x = r as Partial<ProgramRecord> | null; return !!x && typeof x === "object" && Array.isArray(x.waves) && Array.isArray(x.acceptance) && typeof x.goal === "string"; }
/** Cross-check the shared ledger against the prices saved by the planner and workers. */
export function spentFloor(rec: ProgramRecord): number {
  const charges = [...(rec.plan_usd ?? []), ...rec.waves.flatMap((w) => Object.values(w.parts).flatMap((p) => p.spent ?? []))];
  const known = charges.reduce<number>((total, n) => n !== null && Number.isFinite(n) && n >= 0 ? total + n : Infinity, rec.ledger_open_usd ?? 0);
  return Math.max(rec.ledger_high_usd ?? 0, known);
}
/** The folder beside the goal record that keeps the goal's own judgment calls (their answers, and what they cost). */
export const judgeDir = (recordPath: string): string => recordPath.replace(/\.json$/, ".judge");
export const nowIso = (): string => new Date().toISOString();
const opener = (): ProgramRecord["opened_by"] => ({ host: hostname(), pid: process.pid, pid_start: processStartTime(process.pid), at: nowIso() });

/** Writes the record; throws ProgramWriteError when it cannot (full disk, unwritable folder). A caller never goes on as if it were written. */
/** The fields other writers set on disk while a driver holds the record in memory (`loki control stop --all`, the unattended helper): a value on disk
 *  that differs from what this process last read or wrote was written by someone else, and wins over the memory copy. A stop a person wrote is never
 *  overwritten by the driver's next write. */
const SHARED_FIELDS = ["wanted", "stop_reason", "resumes_without_progress"] as const;
const lastSeen = new Map<string, string>();
const sharedOf = (r: Record<string, unknown>): string => JSON.stringify(SHARED_FIELDS.map((k) => r[k] ?? null));
export function writeProgram(path: string, rec: ProgramRecord): void {
  // the folder and the gate beside the record can fail too (a file in the way, no access): that is a record that was not written, like any other
  try {
    mkdirSync(dirname(path), { recursive: true });
    withGate(path + ".gate", () => writeProgramLocked(path, rec));
  } catch (e) {
    if (e instanceof ProgramWriteError) throw e;
    throw new ProgramWriteError(`the program record ${path} could not be written (${(e as Error).message}); the previous record is unchanged`);
  }
}
function writeProgramLocked(path: string, rec: ProgramRecord): void {
  // `loki answer` appends to the record on disk while a driver holds it in memory: keep every answer row on disk the memory copy lacks (matched on at and text)
  const disk = readJson(path);
  if (disk && !isDeepStrictEqual(disk.hub_request, rec.hub_request))
    throw new ProgramWriteError("The local Hub request changed. Reopen the original goal.");
  if (disk?.["spec_sha256"] === rec.spec_sha256 && Array.isArray(disk["answers"])) for (const a of disk["answers"] as ProgramAnswer[]) if (a && typeof a.text === "string" && !rec.answers.some((x) => x.at === a.at && x.text === a.text)) rec.answers.push(a);
  if (disk?.spec_sha256 === rec.spec_sha256 && (disk.outcome_boundary === null || typeof disk.outcome_boundary === "string"))
    rec.outcome_boundary = disk.outcome_boundary;
  const seen = lastSeen.get(path);
  if (disk?.["spec_sha256"] === rec.spec_sha256 && seen !== undefined) { const was = JSON.parse(seen) as unknown[]; SHARED_FIELDS.forEach((k, i) => { const v = disk[k] ?? null; if (JSON.stringify(v) !== JSON.stringify(was[i])) (rec as unknown as Record<string, unknown>)[k] = v ?? undefined; }); }
  try { atomicWriteJson(path, rec); } catch (e) { throw new ProgramWriteError(`the program record ${path} could not be written (${(e as Error).message}); the previous record is unchanged`); }
  lastSeen.set(path, sharedOf(rec as unknown as Record<string, unknown>));
}
/** Compare and append under the same gate used by the driver and CLI record writer. */
export function recordPlanAnswer(path: string, goal: string, seen: string, text: string, source: string,
  currentRevision: (rec: ProgramRecord, outcome: PlanOutcomeState) => string | null,
  choice?: { outcome?: OutcomeExpectation; outcome_id?: string }, workspaceEnv = process.env): "ok" | "same" | "changed" | "outcome_changed" {
  return withGate(path + ".gate", () => {
    const rec = readJson(path);
    if (!isProgram(rec) || rec.spec_sha256 !== goal || programKey(rec.goal) !== goal ||
        basename(path) !== goal.slice(0, 16) + ".json" || !Array.isArray(rec.answers)) return "changed";
    const p = { path, rec }, current = planOutcomeState(p);
    const expected = choice?.outcome === undefined ? null : outcomeInput(choice.outcome, goal);
    if (choice?.outcome !== undefined && (!expected || choice.outcome_id !== undefined)) return "outcome_changed";
    const requested = expected ? outcomeId(expected) : choice?.outcome_id ?? null;
    const action = expected ? "attach" : choice?.outcome_id ? "acknowledge" : "none";
    const prior = rec.answers.find(a => a.plan_revision === seen);
    const wave = prior?.wave ?? rec.waves.length + 1;
    const pin = rec.hub_request && requested ? hubPlanPin(rec, seen, requested, wave) : null;
    if (rec.hub_request !== undefined && (outcomeAgreementProblem(p, current) ||
        (choice && (text !== "go" || !requested || !hubDigest(seen) ||
          (expected && !hubGoalMatches(rec.hub_request, expected)))))) return "outcome_changed";
    if (rec.hub_request && choice && !pin) return "changed";
    if (rec.hub_request && rec.workspace && text === "go" && prior?.applied !== true) {
      const currentScope = captureWorkspaceApproval(dirname(dirname(dirname(path))), rec, workspaceEnv);
      if (!currentScope || !isDeepStrictEqual(currentScope, rec.workspace_approval)) return "changed";
    }
    if (prior) {
      if (prior.text !== text || prior.source !== source || (pin && prior.hub_plan_sha256 !== pin)) return "changed";
      if (!choice) return prior.outcome_action === undefined ? "same" : "changed";
      const stillBound = current.state === "confirmed" ? current.outcome.id === requested : current.state === "absent" && requested === null;
      return stillBound && prior.outcome_id === requested && prior.outcome_action === action ? "same" : "outcome_changed";
    }
    if (rec.complete || rec.wanted === "stopped" || currentRevision(rec, current) !== seen) return "changed";
    if (choice) {
      if (outcomeAgreementProblem(p, current) || (rec.outcome_boundary !== undefined && rec.outcome_boundary !== requested)) return "outcome_changed";
      if (current.state === "invalid" || (current.state === "confirmed" && (action !== "acknowledge" || current.outcome.id !== requested)) ||
          (current.state === "absent" && action === "acknowledge")) return "outcome_changed";
      // A crash between these writes leaves a visible, unapproved agreement. The previous revision cannot approve it on retry.
      if (expected && (hasLegacyGo(rec) || !writeOutcome(p, expected))) return "outcome_changed";
    }
    rec.answers.push({ wave, at: nowIso(), source, text, plan_revision: seen,
      ...(pin ? { hub_plan_sha256: pin } : {}),
      ...(choice ? { outcome_id: requested, outcome_action: action } : {}) });
    writeProgramLocked(path, rec);
    return "ok";
  });
}

/** The record for this goal, else (planText given) an old milestone record keyed by its plan text, adopted as wave 1 (not written). */
export function readProgram(repoDir: string, goal: string, planText?: string): Program | null {
  const path = programRecordPath(repoDir, goal), r = readJson(path);
  if (isProgram(r) && r.spec_sha256 === programKey(goal)) { lastSeen.set(path, sharedOf(r as unknown as Record<string, unknown>)); return { path, rec: r }; }
  const old = planText === undefined ? null : readMilestoneRecord(milestoneRecordPath(repoDir, planText), sha256(planText));
  if (!old) return null;
  const parts: Record<string, ProgramPart> = {};
  for (const m of old.milestones) parts[`m${m.n}`] = { id: `m${m.n}`, title: m.title, slice: m.title, depends_on: [], state: m.verdict === "VERIFIED" ? "done" : "held", run_id: m.run_id, worktree: null, started_at: null, result: { verdict: m.verdict, rc: m.rc, head_sha: m.head_sha, receipt: m.receipt }, note: null };
  return { path, rec: { ...newProgram(goal), spec_path: old.spec_path, milestones: old.milestones, waves: [{ n: 1, parts }] } };
}

/** One resumable record and its opaque revision. No legacy-plan or missing-record fallback. */
export function readGoalResume(repoDir: string, goal: string): { program: Program; pin: GoalResumePin } | null {
  let fd: number | undefined;
  try {
    const root = realpathSync(repoDir), path = programRecordPath(root, goal), dir = dirname(path);
    if (![join(root, ".loki"), dir].every(p => lstatSync(p).isDirectory()) ||
        lstatSync(path.replace(/\.json$/, ".set-aside.pending"), { throwIfNoEntry: false })) return null;
    const readCheckout = () => {
      const folder = statSync(root, { bigint: true });
      const gitPath = git(root, ["rev-parse", "--absolute-git-dir"]);
      if (!gitPath) return null;
      const meta = statSync(gitPath, { bigint: true });
      return [root, folder.dev.toString(), folder.ino.toString(), gitPath, meta.dev.toString(), meta.ino.toString(),
        headSha(root), git(root, ["symbolic-ref", "--quiet", "HEAD"]), git(root, ["config", "--get", "remote.origin.url"])];
    };
    const checkout = readCheckout();
    if (!checkout) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > 16_777_216n) return null;
    const bytes = Buffer.alloc(Number(before.size));
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    const rec: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const key = programKey(goal);
    if (!isProgram(rec) || rec.spec_sha256 !== key || rec.goal !== goal.trim() || rec.complete !== false) return null;
    const linked = rec.hub_request === undefined ? undefined : hubGoalRequest(rec.hub_request, root, goal);
    if (linked === null) return null;
    const agreement = planOutcomeState({ path, rec });
    if (agreement.state === "invalid") return null;
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs ||
        after.mtimeNs !== before.mtimeNs || after.size !== before.size || !isDeepStrictEqual(checkout, readCheckout())) return null;
    const identity = [...checkout,
      before.dev.toString(), before.ino.toString(), before.ctimeNs.toString(), before.mtimeNs.toString(),
      agreement.state === "confirmed" ? agreement.outcome.id : null];
    const revision = createHash("sha256").update(JSON.stringify(identity)).update(bytes).digest("hex");
    return { program: { path, rec }, pin: { program_id: key.slice(0, 16), revision, ...(linked ? { request_ref: linked.request_ref } : {}) } };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function newProgram(goal: string): ProgramRecord {
  return { spec_sha256: programKey(goal), spec_path: null, milestones: [], goal: goal.trim(), waves: [], acceptance: [], inventory: null, oracle: null, answers: [], opened_by: opener(), complete: false, best: null };
}
/** Archive the program record last. If a rename fails, undo our own moves. After a crash,
 *  the pending stamp lets --fresh finish the same archive without mixing two runs. */
export function setAsideProgram(repoDir: string, goal: string, old: Program | null, fresh: boolean, sharedLedger?: string): { path: string; branch?: string } | null {
  const file = programRecordPath(repoDir, goal), base = file.slice(0, -5), pending = base + ".set-aside.pending";
  const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  const retry = present(pending);
  if (!retry && (!fresh || !old)) return null;
  let stamp = new Date().toISOString().replace(/[-:.]/g, "");
  if (retry) {
    const saved = readJson(pending);
    if (saved?.spec_sha256 !== programKey(goal) || typeof saved.stamp !== "string" || !/^\d{8}T\d{9}Z$/.test(saved.stamp))
      throw new ProgramWriteError(`cannot read interrupted archive ${pending}`);
    stamp = saved.stamp;
  }
  const suffix = `-set-aside-${stamp}`, archive = base + "." + suffix.slice(1);
  if (!old) {
    if (!present(file) && readJson(archive + ".json")?.spec_sha256 === programKey(goal)) { unlinkSync(pending); return null; }
    throw new ProgramWriteError("the interrupted archive has no readable goal record");
  }
  if (!fresh) throw new ProgramWriteError("an interrupted archive must finish before this goal can restart. Repeat the start with --fresh");
  const branch = "loki/prog-" + programKey(goal).slice(0, 16);
  const moves: { forward: () => void; back: () => void }[] = [];
  const plan = (from: boolean, to: boolean, name: string, forward: () => void, back: () => void) => {
    if (to && (!retry || from)) throw new ProgramWriteError(`archive destination already exists for ${name}`);
    if (from) moves.push({ forward, back });
  };
  const members = [[".", repoDir], ...Object.entries(old.rec.repos ?? {}).map(([k,r]) => [k, r.path] as const)] as const;
  let home: string | undefined;
  for (const [key, dir] of members) {
    // Derive both ref names. A mutable record cannot choose another branch to rename.
    const from = branch + (contractOf(key) === null ? "" : "-contract"), to = from + suffix;
    const refs = safeGit(dir, ["for-each-ref", "--format=%(refname)", "refs/heads/" + from, "refs/heads/" + to]).split("\n");
    const have = refs.includes("refs/heads/" + from), moved = refs.includes("refs/heads/" + to);
    if (key === "." && (have || moved)) home = to;
    if (have && safeGit(dir, ["worktree", "list", "--porcelain"]).split("\n").includes("branch refs/heads/" + from))
      throw new ProgramWriteError(`switch off ${from} in ${key} before starting fresh`);
    plan(have, moved, key, () => safeGit(dir, ["branch", "-m", from, to]), () => safeGit(dir, ["branch", "-m", to, from]));
  }
  const extras = readdirSync(dirname(file)).filter((n) => n.startsWith(basename(base) + ".")).map((n) => n.slice(basename(base).length))
    .filter((ext) => /^\.(?:parts|ledger|account\.txt|outcome\.json|sources\.json|composite|close-\d+\.json|pr-body(?:-[A-Za-z0-9_.-]+)?\.md)$/.test(ext));
  for (const ext of [...extras, ".json"]) {
    const from = base + ext, to = archive + ext;
    if (sharedLedger && ext === ".ledger" && resolve(sharedLedger) === resolve(from)) continue;
    plan(present(from), present(to), ext, () => renameSync(from, to), () => renameSync(to, from));
  }
  if (!retry) atomicWriteJson(pending, { spec_sha256: old.rec.spec_sha256, stamp });
  const done: typeof moves = [];
  try {
    for (const move of moves) { move.forward(); done.push(move); }
  } catch (e) {
    let undone = !retry;
    for (const move of done.reverse()) { try { move.back(); } catch { undone = false; } }
    if (undone) unlinkSync(pending);
    throw new ProgramWriteError(`--fresh could not set aside the program. ${undone ? "Restored the previous run" : "Retry with --fresh to finish the archive"} (${(e as Error).message.split("\n")[0]})`);
  }
  unlinkSync(pending);
  return { path: archive + ".json", branch: home };
}

/** Only for historical readback. Select one completed --fresh archive by digest,
 * never by recency. The caller must verify the composite and its child proofs. */
export async function archivedProgramOutcome(repoDir: string, program: string, composite: string) {
  if (!/^[a-f0-9]{16}$/.test(program) || !/^[a-f0-9]{64}$/.test(composite)) return null;
  const base = join(repoDir, ".loki"), dir = join(base, "milestones");
  const stable = () => lstatSync(base).isDirectory() && lstatSync(dir).isDirectory() &&
    !lstatSync(join(dir, program + ".set-aside.pending"), { throwIfNoEntry: false });
  if (!stable()) return null;
  let found: { file: string; text: string; rec: ProgramRecord; outcome: ProgramOutcome } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(program + ".") || !/^[a-f0-9]{16}\.set-aside-\d{8}T\d{9}Z\.composite$/.test(name)) continue;
    const folder = join(dir, name), file = join(folder, "composite.json");
    if (!lstatSync(folder).isDirectory()) return null;
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    const text = await snapshot(file, 16 * 1024 * 1024);
    const body = outcomeJson(text);
    if (!isRecord(body) || body.composite_sha256 !== composite) continue;
    if (found) return null;
    const path = folder.slice(0, -".composite".length) + ".json";
    const rec = outcomeJson(await snapshot(path, 16 * 1024 * 1024));
    if (!isProgram(rec) || rec.complete !== true || rec.spec_sha256 !== programKey(rec.goal) ||
        rec.spec_sha256.slice(0, 16) !== program || rec.spec_sha256 !== body.goal_sha256) return null;
    const sidecar = outcomePath({ path }), stat = lstatSync(sidecar);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077) return null;
    const outcome = decodeOutcome(await snapshot(sidecar, OUTCOME_BYTES), rec.spec_sha256);
    if (!outcome?.observer || outcome.id !== body.expectation_sha256 || outcome.id !== rec.outcome_boundary ||
        outcomeAgreementProblem({ path, rec }, { state: "confirmed", outcome })) return null;
    found = { file, text, rec, outcome };
  }
  return stable() ? found : null;
}
/** Read or create the goal record and stamp the current process. */
export function openProgram(repoDir: string, goal: string, planText?: string, request?: HubGoalRequest, resume?: GoalResumePin): Program & { created: boolean } {
  if (resume) {
    const path = programRecordPath(realpathSync(repoDir), goal);
    return withGate(path + ".gate", () => {
      const current = readGoalResume(repoDir, goal);
      if (!current || current.program.path !== path || !isDeepStrictEqual(current.pin, resume) ||
          !isDeepStrictEqual(current.program.rec.hub_request, request))
        throw new ProgramWriteError("The goal or checkout changed before it could be continued. Refresh the goal.");
      const { rec } = current.program;
      lastSeen.set(path, sharedOf(rec as unknown as Record<string, unknown>));
      stampProgram(rec);
      writeProgramLocked(path, rec);
      return { ...current.program, created: false };
    });
  }
  const at = programRecordPath(repoDir, goal), why = readState(at, isRecord).why;
  if (why === "unreadable" || why === "wrong shape") throw new ProgramWriteError(`the record of this goal (${at}) cannot be read, so nothing was run. It was left as it is. Fix it, or move it aside to start this goal fresh, then run this again`);
  const found = readProgram(repoDir, goal, planText), p = found ?? { path: programRecordPath(repoDir, goal), rec: newProgram(goal) };
  if ((request && (!hubGoalRequest(request, repoDir, goal) ||
        (found ? !isDeepStrictEqual(request, found.rec.hub_request) : lstatSync(at, { throwIfNoEntry: false })))) ||
      (found?.rec.hub_request !== undefined && !hubGoalRequest(found.rec.hub_request, repoDir, goal)))
    throw new ProgramWriteError("The local Hub request does not match this checkout and goal.");
  if (request && !found) p.rec.hub_request = request;
  stampProgram(p.rec);
  writeProgram(p.path, p.rec);
  return { ...p, created: found === null };
}
function stampProgram(rec: ProgramRecord): void {
  rec.opened_by = opener();
  for (const l of rec.acceptance) if (l.state === "dropped" && !l.accepted) Object.assign(l, { state: "open", drop: { reason: l.reason ?? "no reason written", round: l.added_wave, at: nowIso() } }); // #966: a record from before a person had to agree
}
/** The open (not complete) program for this goal, or with no goal the most recently written open program in this checkout; null when none. Never reads LOKI_NO_RESUME. */
export function openProgramFor(repoDir: string, goal?: string): Program | null {
  if (goal !== undefined && goal.trim() !== "") { const p = readProgram(repoDir, goal); return p && !p.rec.complete && p.rec.wanted !== "stopped" ? p : null; } // a stopped program is never continued by a plain start
  const dir = join(repoDir, ".loki", "milestones");
  let names: string[] = [], best: (Program & { at: number }) | null = null;
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const path = join(dir, n), r = readJson(path);
    if (r === null) process.stderr.write(`loki: ${path} cannot be read, so it was not looked at; it was left as it is\n`);
    if (!isProgram(r) || r.complete || r.wanted === "stopped") continue;
    let at = 0; try { at = statSync(path).mtimeMs; } catch { continue; }
    if (!best || at > best.at) best = { path, rec: r, at };
  }
  return best ? { path: best.path, rec: best.rec } : null;
}
/** The run ids of every part, so a caller does not offer a program's part as a standalone resume. */
export const programRunIds = (rec: ProgramRecord): Set<string> => new Set(rec.waves.flatMap((w) => Object.values(w.parts).map((x) => x.run_id ?? "")).filter(Boolean));
/** The newest planned entry for a part id (a lost or held part may be planned again in a later wave under the same id). */
export function findPart(rec: ProgramRecord, id: string): ProgramPart | null {
  for (let i = rec.waves.length - 1; i >= 0; i--) { const x = rec.waves[i]!.parts[id]; if (x) return x; }
  return null;
}
/** Adds wave n+1 with its parts (ids unique in the wave; a dependency names a part of this wave or an earlier one). */
export function addProgramWave(p: Program, parts: { id: string; title: string; slice: string; depends_on?: string[] }[]): RecordWave {
  const wave: RecordWave = { n: p.rec.waves.length + 1, parts: {} };
  for (const x of parts) {
    if (!PART_ID_RE.test(x.id) || wave.parts[x.id]) throw new Error(`program part id ${JSON.stringify(x.id)} is not a valid unique id`);
    wave.parts[x.id] = { id: x.id, title: x.title, slice: x.slice, depends_on: [...(x.depends_on ?? [])], state: "planned", run_id: null, worktree: null, started_at: null, result: null, note: null };
  }
  for (const x of Object.values(wave.parts)) for (const d of x.depends_on) if (!wave.parts[d] && !findPart(p.rec, d)) throw new Error(`program part ${x.id} depends on unknown part ${d}`);
  p.rec.waves.push(wave); writeProgram(p.path, p.rec);
  return wave;
}
/** Before a part is spawned: its run id (when preset) and worktree go on disk, so a kill -9 or a reboot finds the in-flight part again. */
export function startPart(p: Program, id: string, at: { run_id: string | null; worktree: string | null }): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  Object.assign(x, { state: "started", run_id: at.run_id, worktree: at.worktree, started_at: nowIso(), note: null });
  writeProgram(p.path, p.rec);
}
/** The one landed test, for a local checkout (target HEAD) and an origin (target a fetched remote ref): the recorded, non-null head commit is an ancestor of the target tip. */
export function partLanded(repoDir: string, headSha: string | null, target: string): boolean {
  if (!headSha || !/^[0-9a-f]{7,64}$/.test(headSha)) return false;
  const tip = git(repoDir, ["rev-parse", "--verify", "-q", `${target}^{commit}`]);
  return tip !== "" && safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", headSha, tip], { encoding: "utf8" }).status === 0;
}
/** After a part's run: done only when exactly VERIFIED and landed in target; anything else is held and goes back to the planner. */
export function finishPart(repoDir: string, p: Program, id: string, r: PartResult & { run_id: string | null }, target: string): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  x.run_id = r.run_id ?? x.run_id; x.result = { verdict: r.verdict, rc: r.rc, head_sha: r.head_sha, receipt: r.receipt };
  x.state = r.verdict === "VERIFIED" && partLanded(repoDir, r.head_sha, target) ? "done" : "held";
  writeProgram(p.path, p.rec);
}
/** Keep the scope local to the order and its upstream services. A missing revision disables
 * reuse. This key never substitutes for re-proving goal lines or running the workspace check. */
export function checkInputs(rec: ProgramRecord, order: ProgramPart, revision: (name: string) => string): string | null {
  if (!rec.workspace) return null;
  const orders = new Set([order]), names = new Set<string>(), inputs: unknown[] = [];
  for (const x of orders) {
    const name = x.repo ?? ".";
    names.add(name);
    const lines = (x.lines ?? []).map(id => rec.acceptance.find(l => l.id === id));
    if (lines.some(l => !l)) return null;
    for (const line of lines) for (const need of line?.needs ?? []) names.add(need);
    inputs.push([x.id, name, x.depends_on, x.inputs, x.commands, x.result, lines.map(l => [l?.id, l?.text, l?.needs])]);
    for (const id of [...x.depends_on, ...(x.inputs ?? []).map(i => i.from)]) {
      const dep = findPart(rec, id);
      if (!dep || dep.state !== "done") return null;
      orders.add(dep);
    }
  }
  for (const name of names) {
    const rev = revision(name);
    if (!rev) return null;
    const calls = (rec.calls ?? []).filter(c => c.from === (contractOf(name) ?? name));
    for (const c of calls) if (c.to) names.add(c.to);
    inputs.push([name, rev, calls]);
  }
  return sha256(JSON.stringify([rec.spec_sha256, rec.workspace.revision, rec.examples?.approved_sha256, inputs]));
}
/** Resume (a new process on this checkout): a done part whose commit is no longer in target is lost (a history rewrite), never counted VERIFIED, and
 *  the lines it proved are open again; a started part is in flight (resume its run_id in its worktree); held, lost and planned parts are for the planner. */
export function recoverProgram(repoDir: string, p: Program, target: string, where?: (x: ProgramPart) => { repoDir: string; target: string }): { done: string[]; inFlight: { id: string; run_id: string | null; worktree: string | null }[]; toPlan: string[]; lost: string[] } {
  const res = { done: [] as string[], inFlight: [] as { id: string; run_id: string | null; worktree: string | null }[], toPlan: [] as string[], lost: [] as string[] };
  const latest = new Set<ProgramPart>(p.rec.waves.flatMap((w) => Object.values(w.parts)).map((x) => findPart(p.rec, x.id)!));
  const lose = (x: ProgramPart, reason: string) => {
    x.state = "lost"; x.note = reason; res.lost.push(x.id);
    x.checked_on = null; x.checked_inputs = null;
    for (const l of p.rec.acceptance) if (l.state === "proven" && l.proven_by?.part === x.id)
      Object.assign(l, { state: "open", proven_by: null, proven_on: null, proven_across: null });
  };
  // A kill after the program branch moved and before finishPart: finished only when that exact merge of this attempt is on the branch and its
  // receipt still counts as VERIFIED. Anything else stays in flight.
  for (const x of latest) {
    const l = x.landing;
    if (x.state !== "started" || !l || l.run_id !== x.run_id) continue;
    const at = where ? where(x) : { repoDir, target };
    if (!partLanded(at.repoDir, l.merge, at.target) || git(at.repoDir, ["rev-parse", "--verify", "-q", `${l.merge}^2`]) !== l.head) continue;
    const receipt = readJson(resolve(repoDir, l.receipt));
    if ((receipt as { verdict?: unknown } | null)?.verdict !== "VERIFIED" || notCounted(receipt) !== null) continue;
    Object.assign(x, { merge: { state: "merged", at: nowIso(), tree: l.tree }, commands: l.commands, checked_on: l.tree });
    finishPart(at.repoDir, p, x.id, { run_id: l.run_id, verdict: "VERIFIED", rc: 0, head_sha: l.head, receipt: l.receipt }, at.target);
    for (const a of p.rec.acceptance) if (a.state !== "dropped" && l.green.includes(a.id) && x.given?.[a.id] === a.text) { proveLine(p, a.id, { part: x.id, receipt: l.receipt }); a.proven_on = { tree: l.tree, base: null }; }
  }
  for (const x of latest) {
    const at = where ? where(x) : { repoDir, target }; // fleet lane 10: a part of another repository is measured against that repository's program branch
    if (x.state === "done" && !(x.result?.verdict === "VERIFIED" && partLanded(at.repoDir, x.result.head_sha, at.target))) {
      lose(x, `its commit ${x.result?.head_sha ?? "(none recorded)"} is not in ${at.target}`);
    }
  }
  // A history rewrite takes away the basis for a downstream result even when its own commit survived.
  if (p.rec.workspace) {
    const blocked = new Set([...latest].filter(x => x.state === "lost").map(x => x.id));
    for (const id of blocked) for (const x of latest) {
      if (x.state !== "done" || !(x.depends_on.includes(id) || x.inputs?.some(i => i.from === id))) continue;
      lose(x, `dependency ${id} was lost`); blocked.add(x.id);
    }
    if (res.lost.length) delete p.rec.workspace_result;
  }
  for (const x of latest) {
    if (x.state === "done") res.done.push(x.id);
    else if (x.state === "started") res.inFlight.push({ id: x.id, run_id: x.run_id, worktree: x.worktree });
    else res.toPlan.push(x.id);
  }
  writeProgram(p.path, p.rec);
  return res;
}
/** Appends goal lines (append-only; the same text is never added twice). Returns the ids of the given lines. */
export function addAcceptance(p: Program, wave: number, lines: { text: string; covers?: string[]; part?: string }[]): string[] {
  const ids = lines.map((l) => {
    const text = l.text.trim(); if (!text) throw new Error("an acceptance line needs text");
    const had = p.rec.acceptance.find((a) => a.text === text);
    if (had) { for (const c of l.covers ?? []) if (!had.covers.includes(c)) had.covers.push(c); return had.id; } // the same line again may name the files it covers
    const id = `L${Math.max(0, ...p.rec.acceptance.map((a) => Number(a.id.slice(1)) || 0)) + 1}`; // never an id that was given before
    p.rec.acceptance.push({ id, text, covers: [...(l.covers ?? [])], added_wave: wave, state: "open", proven_by: null, reason: null, ...(l.part ? { part: l.part } : {}) });
    return id;
  });
  writeProgram(p.path, p.rec);
  return ids;
}
export const lineOf = (p: Program, id: string): AcceptanceLine => { const l = p.rec.acceptance.find((a) => a.id === id); if (!l) throw new Error(`no acceptance line ${id}`); return l; };
/** An open line proven by a part's receipt. A dropped line is never proven later. */
export function proveLine(p: Program, id: string, by: { part: string; receipt: string }): void {
  const l = lineOf(p, id); if (l.state === "dropped") throw new Error(`acceptance line ${id} was dropped`);
  if (!by.receipt) throw new Error(`acceptance line ${id} needs a receipt to be proven`);
  Object.assign(l, { state: "proven", proven_by: { part: by.part, receipt: by.receipt } }); writeProgram(p.path, p.rec);
}
/** #966: the planner proposes to drop a line, with a written reason. The line stays open until a person accepts (plan/ledger.ts applyAnswers). */
export function proposeDrop(p: Program, id: string, reason: string, round: number): void {
  const l = lineOf(p, id);
  if (!reason.trim()) throw new Error(`dropping acceptance line ${id} needs a reason`);
  if (l.state !== "open") return;
  l.drop = { reason: reason.trim(), round, at: nowIso() };
  writeProgram(p.path, p.rec);
}
/** A person agreed to drop a line, or dropped it themselves. Only this makes a line dropped. */
export function acceptDrop(p: Program, id: string, by: string, reason?: string): void {
  const l = lineOf(p, id);
  const why = (reason ?? "").trim() || l.drop?.reason || "";
  if (!why) throw new Error(`dropping acceptance line ${id} needs a reason`);
  Object.assign(l, { state: "dropped", proven_by: null, proven_on: null, reason: why, accepted: { at: nowIso(), by } });
  writeProgram(p.path, p.rec);
}
/** Measures the program's subject once (the first wave names the patterns): the tracked files `git ls-files` lists for them, at HEAD. */
export function measureInventory(repoDir: string, p: Program, patterns: string[]): ProgramInventory {
  if (p.rec.inventory) return p.rec.inventory;
  const pats = patterns.map((x) => x.trim()).filter(Boolean); if (!pats.length) throw new Error("an inventory needs at least one pattern");
  const r = safeGitSpawn(repoDir, ["ls-files", "-z", "--", ...pats], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${String(r.stderr ?? "").trim().split("\n")[0]}`);
  p.rec.inventory = { patterns: pats, commit: headSha(repoDir), files: String(r.stdout).split("\0").filter(Boolean).sort(), excluded: {}, measured_at: nowIso() };
  writeProgram(p.path, p.rec);
  return p.rec.inventory;
}
/** Excludes an inventoried file from the account, with a written reason. */
export function excludeFromInventory(p: Program, file: string, reason: string): void {
  const inv = p.rec.inventory; if (!inv || !inv.files.includes(file)) throw new Error(`${file} is not in the program inventory`);
  if (!reason.trim()) throw new Error(`excluding ${file} needs a reason`);
  inv.excluded[file] = reason.trim(); writeProgram(p.path, p.rec);
}
/** Every inventoried file is covered by a line that is not dropped, or excluded with a reason; otherwise the program cannot read VERIFIED (ok false).
 *  measured false: no inventory was taken (not every program has a subject). A measured inventory with no file is not ok: the patterns found nothing. */
export function inventoryAccount(rec: ProgramRecord): { measured: boolean; ok: boolean; covered: string[]; excluded: string[]; uncovered: string[] } {
  const inv = rec.inventory; if (!inv) return { measured: false, ok: true, covered: [], excluded: [], uncovered: [] };
  const by = new Set(rec.acceptance.filter((l) => l.state !== "dropped").flatMap((l) => l.covers)), covered: string[] = [], excluded: string[] = [], uncovered: string[] = [];
  for (const f of inv.files) (by.has(f) ? covered : inv.excluded[f] ? excluded : uncovered).push(f);
  return { measured: true, ok: inv.files.length > 0 && uncovered.length === 0, covered, excluded, uncovered };
}
const blobSha = (repoDir: string, commit: string, path: string): string | null => {
  const r = safeGitSpawn(repoDir, ["cat-file", "blob", `${commit}:${path}`], { maxBuffer: 1 << 30 });
  return r.status === 0 ? createHash("sha256").update(r.stdout).digest("hex") : null;
};
/** Seals the old-behaviour tests (write-once): a ref refs/loki/program/<id>/oracle holds the sealed commit so it survives a rewrite of the target and gc,
 *  and the sha256 of each file's bytes at that commit is recorded. The sealing part's receipt is the anchor: its head_sha must be the sealed commit. */
export function sealProgramOracle(repoDir: string, p: Program, o: { commit: string; files: string[]; sealed_by: { part: string; receipt: string } }): ProgramOracle {
  if (p.rec.oracle) throw new Error("the program oracle is already sealed (seal is write-once)");
  const commit = git(repoDir, ["rev-parse", "--verify", "-q", `${o.commit}^{commit}`]); if (!commit) throw new Error(`cannot resolve the oracle commit ${o.commit}`);
  if (!o.files.length) throw new Error("an oracle needs at least one sealed file");
  if (readJson(resolve(repoDir, o.sealed_by.receipt))?.["head_sha"] !== commit) throw new Error(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${commit}`);
  const files = o.files.map((path) => { const h = blobSha(repoDir, commit, path); if (!h) throw new Error(`${path} is not in commit ${commit}`); return { path, sha256: h }; });
  const ref = programOracleRef(p.rec);
  if (safeGitSpawn(repoDir, ["update-ref", ref, commit], { encoding: "utf8" }).status !== 0) throw new Error(`could not write ${ref}`);
  p.rec.oracle = { ref, commit, files, sealed_by: { ...o.sealed_by }, evidence: null };
  writeProgram(p.path, p.rec);
  return p.rec.oracle;
}
/** Records how the oracle was shown to test something (a measured fact for oracleState, never a caller's boolean). */
export function recordOracleEvidence(p: Program, ev: OracleEvidence): void {
  if (!p.rec.oracle) throw new Error("no program oracle is sealed");
  if (!ev.command.trim() || !Number.isInteger(ev.exit_code) || !ev.removed.length) throw new Error("red_without_old evidence needs the command, its exit code and the removed files");
  p.rec.oracle.evidence = ev; writeProgram(p.path, p.rec);
}
/** available: the ref still holds the sealed commit, every sealed file hashes as recorded at that commit, and the sealing part's receipt verifies with
 *  head_sha equal to that commit. Anything missing or mismatched reads "oracle not available", never passed. ran: available, and the
 *  sealed tests went red (a test failure, not 126, 127 or a signal) with
 *  every inventoried, not excluded file removed. */
export async function oracleState(repoDir: string, rec: ProgramRecord, verifyReceipt: typeof VerifyReceiptFn): Promise<{ available: boolean; ran: boolean; reason: string | null }> {
  const o = rec.oracle, no = (reason: string) => ({ available: false, ran: false, reason: `oracle not available: ${reason}` });
  if (!o) return no("no oracle was sealed");
  if (git(repoDir, ["rev-parse", "--verify", "-q", `${o.ref}^{commit}`]) !== o.commit) return no(`${o.ref} is missing or no longer holds ${o.commit}`);
  for (const f of o.files) if (blobSha(repoDir, o.commit, f.path) !== f.sha256) return no(`${f.path} at ${o.commit.slice(0, 12)} does not match its sealed sha256`);
  const rp = resolve(repoDir, o.sealed_by.receipt), r = readJson(rp);
  if (!r || r["head_sha"] !== o.commit) return no(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${o.commit.slice(0, 12)}`);
  try { if ((await verifyReceipt(rp)).verdict !== "VERIFIED") return no(`the sealing part's receipt ${o.sealed_by.receipt} does not verify`); } catch { return no(`the sealing part's receipt ${o.sealed_by.receipt} could not be verified`); }
  const ev = o.evidence, ok = { available: true, reason: null };
  if (!ev) return { ...ok, ran: false, reason: "oracle strength not measured" };
  const need = (rec.inventory?.files ?? []).filter((f) => !rec.inventory!.excluded[f]), missing = need.filter((f) => !ev.removed.includes(f));
  if (ev.exit_code === 0 || ev.exit_code === 126 || ev.exit_code === 127 || ev.exit_code >= 128) return { ...ok, ran: false, reason: `the sealed tests exited ${ev.exit_code} with the old units removed (${ev.command}), not a test failure` };
  return missing.length ? { ...ok, ran: false, reason: `the red run kept ${missing.length} inventoried file(s), e.g. ${missing[0]}` } : { ...ok, ran: true };
}
/** Before each wave: reads and archives .loki/HUMAN_INPUT.md (util/steer.ts consumeSteer) into record.answers, so every later wave sees it. */
export function takeSteer(repoDir: string, p: Program, wave: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const sink: IntentRevision[] = [], text = consumeSteer(repoDir, env, () => new Date(), sink);
  const bad = sink.find((x) => x.unapplied);
  if (bad) throw new Error(`a steer in .loki/HUMAN_INPUT.md could not be read (${bad.reason ?? "unknown"}); it did not reach the program`);
  if (text === null) return null;
  p.rec.answers.push({ wave, at: nowIso(), source: ".loki/HUMAN_INPUT.md", text });
  try { writeProgram(p.path, p.rec); } catch (e) { throw new ProgramWriteError(`${(e as Error).message}; the steer text is kept in .loki/logs/human-input-*.md`); }
  return text;
}
/** Progress for the stop rule: the open count, among lines that existed before the wave, fell below the best so far. The best so far rises by the
 *  lines first counted at this wave's start that were open then, so lines a wave adds count from the next wave and a re-proven line is not progress. */
export function waveProgress(before: ProgramRecord, after: ProgramRecord): { progress: boolean; best: { open: number; counted: number } } {
  const S = before.acceptance.map((l) => l.id), open = (r: ProgramRecord, id: string): boolean => { const s = r.acceptance.find((l) => l.id === id)?.state; return s !== "proven" && s !== "dropped"; };
  const baseline = (before.best?.open ?? 0) + S.slice(Math.min(before.best?.counted ?? 0, S.length)).filter((id) => open(before, id)).length;
  const now = S.filter((id) => open(after, id)).length;
  return { progress: now < baseline, best: { open: Math.min(baseline, now), counted: S.length } };
}
/** Ends a wave: stores the best so far and writes the record. before is a copy taken at the wave's start (structuredClone(p.rec)). */
export function closeWave(p: Program, before: ProgramRecord): boolean {
  const r = waveProgress(before, p.rec);
  p.rec.best = r.best; writeProgram(p.path, p.rec);
  return r.progress;
}
