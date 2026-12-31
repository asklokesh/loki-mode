// Composite receipt code, moved out of features/speed/seal_group.ts: features/ (D66) and engine10/ (D29) are both at their
// line caps, and util/ is uncapped. Reuses seal_group's exported helpers; no second sealer.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalJson, collectToolchain, jsonTooDeep, signReceipt, TOOLCHAIN_KEYS, type Toolchain } from "./receipt_signer.ts";
import { compositeVerdict, dirNames, ID_RE, isObj, readJson, sha, text, type RecHash, type VerifyOne } from "../features/speed/seal_group.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel, LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import type { VerifyDeps } from "../engine10/verify_cmd.ts";
import { receiverApprovalMatches, workspaceWriterApprovalMatches, type WorkspaceApproval } from "../plan/record.ts";
import { contractStep } from "../knowledge/change_order.ts";
import { cleanHost } from "./code_host.ts";
import { type Facts, label, notCounted, openFindings, partsOf, readProof, readVerdict, type ProofBlock, proofBlock, type Verified } from "./label_gate.ts";

// Composite receipt: one signed artifact over every child repo receipt of a workspace run.
// Layout (written by `loki verify --seal-composite <run_dir>`): <run_dir>/composite.json next to integration.json,
// child receipts at <run_dir>/worktrees/<repo slug>/.loki/runs/<run id>/receipt.json. The body binds, in order, each child's
// receipt file hash, receipt_sha256, head_sha and verdict, plus the integration.json file hash. composite_sha256 is the
// sha256 of canonicalJson(body); the signature is the existing signReceipt over it. The verdict is computed from the children
// (capGroupVerdict) and can never read higher than the weakest child.
export const COMPOSITE_SCHEMA = "loki.v10.composite/1";
export interface CompositeChild { repo: string; run_id: string; receipt_path: string; receipt_file_sha256: string; receipt_sha256: string; head_sha: string; verdict: string }
export interface CompositeIntegration { status: string; exit_code: number | null; log_sha256: string | null; heads: Record<string, string | null> }
export interface CompositeBody { schema: string; workspace: string; run_id: string; integration_sha256: string; integration: CompositeIntegration; children: CompositeChild[]; verdict: string; /** the last rule over the children that read VERIFIED, each judged again from its own receipt */ proof?: ProofBlock; label_definition_version?: number; toolchain?: Toolchain }
export { collectToolchain, TOOLCHAIN_KEYS, type Toolchain }; // moved to receipt_signer.ts so the per-run receipt records it too
/** Problem with a stated toolchain field (wrong shape), or null. */
const toolchainProblem = (t: unknown): string | null =>
  isObj(t) && Object.keys(t).length === TOOLCHAIN_KEYS.length && TOOLCHAIN_KEYS.every((k) => t[k] === null || typeof t[k] === "string") ? null : "toolchain section is malformed";
/** integration.log must hash to the recorded log_sha256 when one is recorded; a recorded hash with no log is a problem too. */
function logProblem(runDir: string, integ: Record<string, unknown>): string | null {
  if (typeof integ["log_sha256"] !== "string") return null;
  let b: Buffer;
  try { b = readFileSync(join(runDir, "integration.log")); } catch { return "integration.log is missing but integration.json records its hash"; }
  return sha(b) === integ["log_sha256"] ? null : "integration.log does not match its recorded hash";
}
/** Problem with the integration run recorded in integration.json (failed, interrupted or nonzero exit), or null. A missing status is legacy and not judged here. */
function integrationProblem(integ: Record<string, unknown>): string | null {
  const st = integ["status"], rc = integ["exit_code"];
  if (st !== undefined && st !== "passed" && st !== "not_configured") return `integration status is ${text(st, 40) || "unknown"}, not passed`;
  if (typeof rc === "number" && rc !== 0) return `integration exit code is ${rc}`;
  return null;
}
const slugOf = (repo: string): string => repo.replace(/\//g, "__"); // mirrors workspace.py _slug
export const isComposite = (r: Record<string, unknown>): boolean => r["schema"] === COMPOSITE_SCHEMA || r["schema"] === PROGRAM_COMPOSITE_SCHEMA;
const relOk = (p: string): boolean => p !== "" && !p.startsWith("/") && !p.split("/").includes("..");
/** Builds the unsigned composite body. Throws (message names the repo) unless every workspace repo has a readable child receipt. */
export function composeComposite(runDir: string, rh: RecHash, toolchain: Toolchain = collectToolchain()): CompositeBody {
  const ip = join(runDir, "integration.json");
  let ibytes: Buffer;
  try { ibytes = readFileSync(ip); } catch { throw new Error("integration.json missing; the workspace run did not finish"); }
  const integ = readJson(ip);
  if (jsonTooDeep(integ)) throw new Error("integration.json cannot be hashed (nested too deeply); no composite");
  if (!isObj(integ) || !isObj(integ["outcomes"])) throw new Error("integration.json has no outcomes");
  const iprob = integrationProblem(integ);
  if (iprob) throw new Error(`${iprob}; no composite`);
  if (typeof integ["status"] !== "string") throw new Error("integration.json has no status; no composite");
  const lprob = logProblem(runDir, integ);
  if (lprob) throw new Error(`${lprob}; no composite`);
  const heads = isObj(integ["heads"]) ? integ["heads"] : {};
  const order = Array.isArray(integ["order"]) ? (integ["order"] as unknown[]).map(String) : Object.keys(integ["outcomes"]).sort();
  const children: CompositeChild[] = [], receipts: Record<string, unknown>[] = [];
  for (const repo of order) {
    const outcome = String((integ["outcomes"] as Record<string, unknown>)[repo] ?? "");
    if (outcome !== "ok") throw new Error(`repo ${text(repo, 80)} did not finish (${text(outcome, 80) || "no outcome"}); no composite`);
    const runsDir = join(runDir, "worktrees", slugOf(repo), ".loki", "runs");
    const ids = (dirNames(runsDir) ?? []).filter((n) => existsSync(join(runsDir, n, "receipt.json")));
    const id = ids[ids.length - 1];
    if (!id) throw new Error(`repo ${text(repo, 80)} has no receipt.json under worktrees/${slugOf(repo)}/.loki/runs`);
    const rp = join(runsDir, id, "receipt.json"), bytes = readFileSync(rp), r = readJson(rp);
    if (jsonTooDeep(r)) throw new Error(`repo ${text(repo, 80)} receipt cannot be hashed (nested too deeply); no composite`);
    if (!isObj(r) || typeof r["receipt_sha256"] !== "string" || rh(r) !== r["receipt_sha256"]) throw new Error(`repo ${text(repo, 80)} receipt is unreadable or its hash does not recompute`);
    const head = String(r["head_sha"] ?? "");
    if (!head) throw new Error(`repo ${text(repo, 80)} receipt has no head_sha`);
    if (typeof heads[repo] !== "string" || heads[repo] === "") throw new Error(`repo ${text(repo, 80)} has no integrated head in integration.json; no composite`);
    if (heads[repo] !== head) throw new Error(`repo ${text(repo, 80)} receipt head ${head} is not the integrated head ${String(heads[repo])} (stale receipt)`);
    children.push({ repo, run_id: String(r["run_id"] ?? id), receipt_path: `worktrees/${slugOf(repo)}/.loki/runs/${id}/receipt.json`, receipt_file_sha256: sha(bytes), receipt_sha256: r["receipt_sha256"], head_sha: head, verdict: String(r["verdict"] ?? "") });
    receipts.push(r);
  }
  if (children.length === 0) throw new Error("workspace has no repos");
  const facts = verifiedParts(receipts);
  return { schema: COMPOSITE_SCHEMA, workspace: basename(dirname(runDir)), run_id: basename(runDir), integration_sha256: sha(ibytes),
    integration: { status: String(integ["status"]), exit_code: typeof integ["exit_code"] === "number" ? integ["exit_code"] : null, log_sha256: typeof integ["log_sha256"] === "string" ? integ["log_sha256"] : null, heads: heads as Record<string, string | null> },
    children, verdict: label(compositeVerdict(children.map((c) => c.verdict)), facts), proof: proofBlock(facts), label_definition_version: LABEL_DEFINITION_VERSION, toolchain };
}
/** The children whose word is VERIFIED: the others changed nothing, or lower the label by themselves. */
const verifiedParts = (receipts: readonly Record<string, unknown>[]): Facts => partsOf(receipts.filter((r) => currentLabel(String(r["verdict"] ?? "")) === "VERIFIED"));
/** Verify side for composite.json. Null problem means the composite body checks out against disk; `verdict` is the recomputed (capped) outcome. */
export async function verifyComposite(receiptPath: string, receipt: Record<string, unknown>, rh: RecHash, verifyOne: VerifyOne, deps: VerifyDeps = {}): Promise<{ problem: { verdict: "TAMPERED" | "UNCHECKED"; reason: string } | null; verdict: string }> {
  if (receipt["schema"] === PROGRAM_COMPOSITE_SCHEMA) return verifyProgramComposite(receiptPath, receipt, rh);
  const runDir = dirname(receiptPath);
  const signed = isObj(receipt["verification"]) && typeof receipt["verification"]["jwt"] === "string";
  const bad = (reason: string): { problem: { verdict: "TAMPERED"; reason: string }; verdict: string } => ({ problem: { verdict: "TAMPERED", reason: `composite: ${reason}` }, verdict: "FAILED" });
  const deep = (what: string): { problem: { verdict: "UNCHECKED"; reason: string }; verdict: string } => ({ problem: { verdict: "UNCHECKED", reason: `composite: ${what} cannot be hashed (nested too deeply)` }, verdict: "FAILED" }); // damaged, not a tamper finding; checked before any hash
  const kids = receipt["children"];
  if (!Array.isArray(kids) || kids.length === 0 || !ID_RE.test(String(receipt["run_id"] ?? ""))) return bad("body malformed");
  let ibytes: Buffer;
  try { ibytes = readFileSync(join(runDir, "integration.json")); } catch { return bad("integration.json missing"); }
  if (sha(ibytes) !== receipt["integration_sha256"]) return bad("integration.json does not match its recorded hash");
  const integ = readJson(join(runDir, "integration.json"));
  if (jsonTooDeep(integ)) return deep("integration.json");
  if (!isObj(integ) || !isObj(integ["outcomes"])) return bad("integration.json has no outcomes");
  const iprob = integrationProblem(integ);
  if (iprob) return bad(iprob);
  const lprob = logProblem(runDir, integ);
  if (lprob) return bad(lprob);
  if (receipt["toolchain"] !== undefined) { const tp = toolchainProblem(receipt["toolchain"]); if (tp) return bad(tp); }
  const heads = isObj(integ["heads"]) ? integ["heads"] : {}, outcomes = integ["outcomes"];
  const stated = receipt["integration"];
  if (stated !== undefined) {
    const fileSide = { status: integ["status"] ?? null, exit_code: integ["exit_code"] ?? null, log_sha256: integ["log_sha256"] ?? null, heads };
    if (!isObj(stated) || canonicalJson(stated) !== canonicalJson(fileSide)) return bad("integration section differs from integration.json");
  }
  const order = Array.isArray(integ["order"]) ? (integ["order"] as unknown[]).map(String) : Object.keys(outcomes).sort();
  const kidRepos = (kids as unknown[]).map((k) => (isObj(k) ? String(k["repo"] ?? "") : ""));
  if (new Set(kidRepos).size !== kidRepos.length) return bad("children list a repo more than once");
  if (kidRepos.length !== order.length || kidRepos.some((r, i) => r !== order[i])) return bad("children do not cover the integrated repos in order (a repo is missing or extra)");
  let unchecked: string | null = null;
  const verdicts: string[] = [], receipts: Record<string, unknown>[] = [];
  for (const raw of kids as unknown[]) {
    const c = isObj(raw) ? raw : {}, repo = String(c["repo"] ?? ""), rel = String(c["receipt_path"] ?? "");
    if (!repo || !relOk(rel) || !rel.startsWith(`worktrees/${slugOf(repo)}/.loki/runs/`)) return bad(`child ${text(repo, 80) || "?"} has an invalid receipt path`);
    if (outcomes[repo] !== "ok") return bad(`child ${text(repo, 80)} did not finish ok in integration.json`);
    const rp = join(runDir, rel);
    let bytes: Buffer;
    try { bytes = readFileSync(rp); } catch { return bad(`child ${repo} receipt missing`); }
    if (sha(bytes) !== c["receipt_file_sha256"]) return bad(`child ${repo} receipt does not match its recorded hash (swapped or edited)`);
    const sub = readJson(rp);
    if (jsonTooDeep(sub)) return deep(`child ${repo} receipt`);
    if (!isObj(sub) || sub["receipt_sha256"] !== c["receipt_sha256"] || rh(sub) !== c["receipt_sha256"]) return bad(`child ${repo} receipt hash does not recompute`);
    if (String(sub["verdict"] ?? "") !== c["verdict"]) return bad(`child ${repo} verdict differs from the composite`);
    if (String(sub["head_sha"] ?? "") !== c["head_sha"] || !c["head_sha"]) return bad(`child ${repo} head_sha differs from the composite`);
    verdicts.push(String(c["verdict"])); receipts.push(sub);
    if (typeof heads[repo] !== "string" || heads[repo] === "") { if (stated !== undefined) return bad(`child ${repo} has no integrated head`); unchecked ??= `child ${repo} has no integrated head to compare (legacy composite, freshness not checked)`; }
    else if (heads[repo] !== c["head_sha"]) return bad(`child ${repo} head ${String(c["head_sha"])} is not the integrated head ${String(heads[repo])}`);
    const r = await verifyOne(rp, deps);
    if (r.verdict === "TAMPERED") return bad(`child ${repo} failed verify: ${r.reasons.join("; ")}`);
    if (r.verdict === "UNSIGNED" && signed) unchecked ??= `child ${repo} receipt is unsigned under a signed composite`;
    if (r.verdict === "UNCHECKED") unchecked ??= `child ${repo} not checked: ${r.reasons.join("; ")}`;
  }
  const word = compositeVerdict(verdicts), expect: string = receipt["proof"] === undefined ? word /* sealed before a composite recorded its proof: read by the rule it was sealed under */ : label(word, verifiedParts(receipts));
  // a child sealed before a reviewer finding held the label: the statement was true to its rule, and it reads lower now, it was not tampered with
  if (expect !== "FAILED" && currentLabel(String(receipt["verdict"] ?? "")) === word && receipts.some((r) => openFindings(r).length > 0)) return { problem: unchecked ? { verdict: "UNCHECKED", reason: `composite: ${unchecked}` } : null, verdict: label(word, { children: [] }) };
  if (currentLabel(String(receipt["verdict"] ?? "")) !== expect) return bad(`recorded verdict ${String(receipt["verdict"])} differs from the children (${expect})`);
  return { problem: unchecked ? { verdict: "UNCHECKED", reason: `composite: ${unchecked}` } : null, verdict: expect };
}
/** composite_sha256: sha256 of canonicalJson over the body, i.e. the file minus composite_sha256 and verification. */
export function compositeHash(r: Record<string, unknown>): string {
  const { composite_sha256: _c, verification: _v, ...body } = r;
  return sha(canonicalJson(body));
}
/** Human lines for `loki verify`: the integration result and the head SHA each child attests, so nobody opens the JSON. */
export function compositeLines(c: Record<string, unknown>): string[] {
  if (c["schema"] === PROGRAM_COMPOSITE_SCHEMA) return programCompositeLines(c as unknown as ProgramComposite);
  const i = isObj(c["integration"]) ? c["integration"] : null, kids = Array.isArray(c["children"]) ? c["children"] : [];
  const out = i ? [`integration: ${text(i["status"], 40)} (exit ${String(i["exit_code"] ?? "n/a")}, log_sha256 ${String(i["log_sha256"] ?? "none")})`] : ["integration: not stated (legacy composite)"];
  for (const k of kids) if (isObj(k)) out.push(`  ${text(k["repo"], 80)} head_sha: ${text(k["head_sha"], 64)} (${text(k["verdict"], 20)})`);
  return out;
}

// ---- the composite statement of a program over several repositories (plan/driver.ts programAccount) ----
// One signed statement for every pull request of one goal: each step in the order it is merged and deployed in, with its branch and head, its own label and
// the receipts that prove it; the checks that ran with several repositories side by side; and the calls between them that no such check covers. The label is
// recomputed from those rows by whoever verifies it, and is never higher than the weakest of them.
export const PROGRAM_COMPOSITE_SCHEMA = "loki.v10.program-composite/1";
export interface ProgramStep {
  name: string;
  /** What a person calls it: the repository, and "the contract step" for the second one of a repository. */
  title: string;
  origin: string | null;
  branch: string;
  base: string | null;
  head: string;
  label: "VERIFIED" | "NOT_PROVEN" | "FAILED";
  owners: string[];
  proofs: { part: string; phase: string | null; verdict: string | null; receipt: string; receipt_sha256: string; /** the last rule's record in that receipt, null when it has none */ proof?: ProofBlock | null }[];
}
/** The signed statement keeps the exact commit vector with each observation. Local checkout paths and raw output stay on the machine. */
export interface WorkspaceMember {
  id: string; key: string; base: string; head: string; expanded?: string;
}
export interface WorkspaceObservation {
  phase: "base" | "expanded" | "final" | "without" | "command" | "forward" | "reverse"; without?: string; step?: string;
  commits: Record<string, string>; exit: number; output_sha256: string; result: "assertion" | "pass" | "unknown";
}
export interface WorkspaceEvidence {
  name: string; revision: string; members: WorkspaceMember[]; command_sha256?: string;
  /** Only an explicit, signed intent can authorize retrying a missing pull request after a crash. */
  pull_requests?: boolean;
  /** Project-level acceptance and inventory, evaluated before the additional joint checks. */
  goal_verdict?: "VERIFIED" | "NOT_PROVEN" | "FAILED";
  proof?: { script_sha256: string; assertion: string; essential: string[] };
  compatibility?: { script_sha256: string; path_sha256: string; assertion: string; order: string[] };
  observations: WorkspaceObservation[]; held?: string;
}
const shaOk = (s: string) => /^[a-f0-9]{64}$/.test(s);
const retirementOf = (m: WorkspaceMember): string => `${m.key === "." ? "home" : m.key}~contract`;
const MISSING_COMPATIBILITY = "the phased workspace needs fresh compatibility checks before and after each step";

/** Build every serving state, including old consumers on the expanded API, then retrace each undo.
 * The same pure schedule binds the runner and offline verifier to the exact ordered step names. */
export function compatibilityPath(members: WorkspaceMember[], order: readonly string[]) {
  const changed = members.filter((m) => m.base !== m.head), expanded = changed.filter((m) => m.expanded);
  const count = changed.length + expanded.length;
  if (!changed.length || !Array.isArray(order) || order.length !== count || new Set(order).size !== count) return null;
  const at = new Map(order.map((name, i) => [name, i]));
  if (changed.some((m) => (at.get(m.key) ?? count) >= changed.length) ||
      expanded.some((m) => at.get(m.key)! >= expanded.length || (at.get(retirementOf(m)) ?? -1) < changed.length)) return null;
  const steps = new Map(changed.map((m) => [m.key, { id: m.id, sha: m.expanded ?? m.head }]));
  for (const m of expanded) steps.set(retirementOf(m), { id: m.id, sha: m.head });
  if (steps.size !== count) return null;
  const commits = Object.fromEntries(members.map((m) => [m.id, m.base]));
  const forward = [{ phase: "forward" as const, step: undefined as string | undefined, commits }];
  for (const name of order) {
    const next = steps.get(name)!;
    forward.push({ phase: "forward", step: name, commits: { ...forward.at(-1)!.commits, [next.id]: next.sha } });
  }
  const reverse = order.map((_, i) => ({ phase: "reverse" as const, step: order[count - 1 - i], commits: forward[count - 1 - i]!.commits }));
  return [...forward, ...reverse];
}

/** Check identities before preparing any detached checkouts. */
export function workspaceMembersHold(w: WorkspaceEvidence): string | null {
  const gitOk = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
  if (!w.name || !shaOk(w.revision) || !w.members.length || new Set(w.members.map((m) => m.id)).size !== w.members.length ||
      new Set(w.members.map((m) => m.key)).size !== w.members.length || !w.members.some((m) => m.key === ".") ||
      w.members.some((m) => !m.id || !m.key || !gitOk(m.base) || !gitOk(m.head) || (m.expanded !== undefined && (!gitOk(m.expanded) || m.base === m.head || m.expanded === m.base || m.expanded === m.head)))) return "the workspace identities or commits are incomplete";
  return null;
}
/** Recompute the gate from signed rows. A successful shell command alone is only a regression check. */
export function workspaceHold(w: WorkspaceEvidence): string | null {
  const malformed = w.held || workspaceMembersHold(w);
  if (malformed) return malformed;
  let i = 0;
  const saw = (phase: WorkspaceObservation["phase"], without?: string, transition?: { step?: string; commits: Record<string, string> }): boolean => {
    const r = w.observations[i++], red = phase === "base" || phase === "without";
    const test = transition ? w.compatibility : w.proof;
    if (phase !== "command" && test) {
      const marker = `${red ? "FAIL" : "PASS"} ${test.assertion}`;
      if (!["", "\n", "\r\n"].some((end) => r?.output_sha256 === sha(JSON.stringify([marker + end, ""])))) return false;
    }
    return !!r && r.phase === phase && r.without === without && r.step === transition?.step && r.exit === (red ? 1 : 0) && r.result === (red ? "assertion" : "pass") &&
      shaOk(r.output_sha256) && Object.keys(r.commits).length === w.members.length && w.members.every((m) =>
        r.commits[m.id] === (transition ? transition.commits[m.id] : phase === "base" || m.id === without ? m.base : phase === "expanded" ? m.expanded ?? m.head : m.head));
  };
  if (w.proof) {
    const { script_sha256, assertion, essential } = w.proof;
    if (!shaOk(script_sha256) || !assertion || !Array.isArray(essential) || !essential.length || new Set(essential).size !== essential.length || !w.members.some((m) => m.base !== m.head)) return "the workspace proof lacks a changed candidate or a fixed assertion";
    if (!saw("base")) return "the workspace base did not fail the expected assertion";
    if (w.members.some((m) => m.expanded) && !saw("expanded")) return "the workspace assertion failed before the old contract was removed";
    if (!saw("final")) return "the workspace assertion did not pass on the final commits";
    for (const id of essential) if (!w.members.some((m) => m.id === id && m.head !== m.base) || !saw("without", id)) return `the workspace assertion did not show that the change to ${id} was needed`;
  }
  if (w.command_sha256 !== undefined && (!shaOk(w.command_sha256) || !saw("command"))) return "the workspace integration command did not pass on the final commits";
  if (w.compatibility !== undefined) {
    const { script_sha256, path_sha256, assertion, order } = w.compatibility;
    const path = compatibilityPath(w.members, order);
    if (!path || !w.proof || !shaOk(script_sha256) || !shaOk(path_sha256) || typeof assertion !== "string" || !assertion || assertion !== assertion.trim() || /[\r\n\0]/.test(assertion) || assertion.length > 256)
      return "the compatibility check or delivery order is incomplete";
    for (const r of path) if (!saw(r.phase, undefined, r)) return `compatibility not shown ${r.step ? "after " + (r.phase === "reverse" ? "undoing " : "") + r.step : "at the starting revisions"}`;
  }
  if (w.observations.length !== i) return "unexpected workspace evidence";
  return w.members.some((m) => m.expanded) && !w.compatibility ? MISSING_COMPATIBILITY : null;
}
export interface ProgramComposite {
  /** Digest of the agreed expectation. Does not assert that the target was achieved. */
  expectation_sha256?: string;
  /** Captured at sealing. A restarted coordinator must not reset the start of the goal. */
  goal_context?: { opened_at: string; plan_sha256?: string; frozen_sha256?: string; approved_revision?: string; hub_plan_sha256?: string; workspace_approval?: WorkspaceApproval; receiver_sha256?: string; workspace_sha256?: string };
  workspace?: WorkspaceEvidence;
  schema: typeof PROGRAM_COMPOSITE_SCHEMA;
  run_id: string;
  goal_sha256: string;
  /** In merge and deploy order. */
  steps: ProgramStep[];
  rollback_order: string[];
  calls: { from: string; to: string; kind: string; name: string; path: string; line: number;
    http?: "literal"; python?: "module"; incompleteFor?: string[] }[];
  interface_tests: { line: string; needs: string[]; passed: boolean }[];
  verdict: Verified | "NOT_PROVEN" | "FAILED";
  label_definition_version: number;
}
type ProgramRows = Pick<ProgramComposite, "steps" | "calls" | "interface_tests" | "workspace" | "goal_context">;
export function writerWorkspaceEvidenceMatches(pin: string, approval: WorkspaceApproval | undefined,
    workspace: WorkspaceEvidence | undefined, steps: readonly ProgramStep[]): boolean {
  if (!approval || !workspace || !workspaceWriterApprovalMatches(pin, approval) ||
      workspace.revision !== approval.revision || workspace.pull_requests !== false ||
      !Array.isArray(workspace.members) || workspace.members.length !== approval.members.length ||
      !Array.isArray(workspace.proof?.essential) || workspace.proof.essential.length !== approval.members.length ||
      steps.length !== approval.members.length) return false;
  return approval.members.every(member => {
    const observed = workspace.members.find(row => row?.key === member.alias);
    const step = steps.find(row => row?.name === member.alias);
    return !!observed && observed.id === member.repo && observed.base === member.base_sha &&
      observed.head !== member.start_sha && observed.expanded === undefined &&
      workspace.proof!.essential.includes(member.repo) && !!step && step.origin === member.repo &&
      step.base === member.base_ref.slice("refs/heads/".length) && step.head === observed.head &&
      Array.isArray(step.proofs) && step.proofs.length > 0 && step.proofs.every(p => p?.phase !== "contract");
  });
}
export function workspaceWriterHeadsDigest(pin: string, approval: WorkspaceApproval | undefined,
    workspace: WorkspaceEvidence | undefined, steps: readonly ProgramStep[]): string | null {
  if (!approval || !workspace || !writerWorkspaceEvidenceMatches(pin, approval, workspace, steps)) return null;
  const heads = new Map(workspace.members.map(member => [member.key, member.head]));
  return sha(JSON.stringify(["loki.goal.writer-heads/1", approval.members.map(member =>
    [member.alias, member.repo, heads.get(member.alias)])]));
}
/** Why the statement is not VERIFIED, from its own rows; [] when it is. */
/** The same rule an outside pull request meets (knowledge/workflows.ts): a call that would fail holds, whether or not a check ran. */
export const callHolds = (calls: ProgramComposite["calls"], changed: ReadonlySet<string>): string[] =>
  calls.filter((e) => e.kind === "workflow_break" && (changed.has(e.from) || changed.has(e.to))).map((e) => `${e.from} calls ${e.to} through ${e.name} (${e.path}:${e.line})`);
export function programHolds(c: ProgramRows): string[] {
  const missing: string[] = [];
  return [...checkProgramRows(c, missing), ...new Set(missing)];
}

function checkProgramRows(c: ProgramRows, missing: string[]): string[] {
  const out = c.steps.filter((s) => s.label !== "VERIFIED").map((s) => `${s.title} is ${labelWords(s.label)}`);
  if (c.steps.length === 0) out.push("no repository was changed");
  for (const s of c.steps) if (s.proofs.length === 0) out.push(`${s.title} has no proof of its own`);
  for (const s of c.steps) for (const p of s.proofs) if (p.verdict !== "VERIFIED") out.push(`the proof of part ${p.part} in ${s.title} is ${typeof p.verdict === "string" ? labelWords(p.verdict) : "not judged"}`);
    else if (p.proof !== undefined) { const why = notCounted(p); if (why) out.push(`the proof of part ${p.part} in ${s.title} is not counted: ${why}`); }
  for (const t of c.interface_tests) if (t.passed !== true) out.push(`${t.line} did not pass with ${t.needs.join(" and ")} side by side`);
  const changed = new Set(c.steps.map((s) => s.name));
  if (c.goal_context?.receiver_sha256 !== undefined) {
    const approval = c.goal_context.workspace_approval, w = c.workspace;
    const writer = w?.members[0], peer = w?.members[1];
    if (!c.goal_context.hub_plan_sha256 || !approval || !receiverApprovalMatches(c.goal_context.receiver_sha256, approval) ||
        !w || !w.proof || w.revision !== approval.revision || w.pull_requests !== false || w.members.length !== 2 ||
        c.steps.length !== 1 || c.steps[0]?.name !== "." || writer?.key !== "." ||
        writer.id !== approval.members[0]!.repo || writer.base !== approval.members[0]!.base_sha ||
        !peer || peer.key !== approval.members[1]!.alias || peer.id !== approval.members[1]!.repo ||
        peer.head !== approval.members[1]!.start_sha || peer.base !== peer.head)
      out.push("the signed workspace must prove the approved writer with the exact unchanged receiver");
  }
  if (c.goal_context?.workspace_sha256 !== undefined &&
      (!c.goal_context.hub_plan_sha256 || c.goal_context.receiver_sha256 !== undefined ||
      !writerWorkspaceEvidenceMatches(c.goal_context.workspace_sha256, c.goal_context.workspace_approval, c.workspace, c.steps)))
    out.push("every approved workspace writer needs its exact changed head and joint proof");
  if (c.workspace) {
    if (changed.size !== c.steps.length) out.push("a workspace delivery step was repeated");
    const w = c.workspace, hold = workspaceHold(w);
    if (hold) out.push(hold);
    if (w.goal_verdict !== "VERIFIED") out.push("the full goal has not been proven");
    const parts = new Set<string>(), files = new Set<string>(), hashes = new Set<string>();
    for (const p of c.steps.flatMap((s) => s.proofs)) {
      if (!p.part || !p.receipt || !p.receipt_sha256 || !p.proof || parts.has(p.part) || files.has(p.receipt) || hashes.has(p.receipt_sha256))
        out.push("each workspace part needs its own receipt and proof");
      parts.add(p.part); files.add(p.receipt); hashes.add(p.receipt_sha256);
    }
    const byKey = new Map(w.members.map((m) => [m.key, m]));
    if (w.compatibility && (!Array.isArray(w.compatibility.order) || w.compatibility.order.length !== c.steps.length || c.steps.some((s, i) => s.name !== w.compatibility!.order[i])))
      out.push("the compatibility checks used a different delivery order");
    const retire = new Map(w.members.filter((m) => m.expanded).map((m) => [retirementOf(m), m]));
    for (const t of c.interface_tests) {
      if (!t.line || !t.needs.length || t.needs.some((n) => !byKey.has(n) && !retire.has(n)) || new Set(t.needs).size !== t.needs.length)
        out.push("an interface check names a missing or repeated service");
    }
    const checksTogether = (key: string) => c.interface_tests.some((t) => t.passed === true && t.needs.includes(key) &&
      t.needs.some((n) => n !== key && byKey.has(n) && (changed.size === 1 || changed.has(n))));
    let retiring = false;
    for (const step of c.steps) {
      const m = byKey.get(step.name), removal = retire.get(step.name);
      if (m && retiring) out.push(`the contract was retired before ${m.id} migrated`);
      if (removal) retiring = true;
      if (step.head !== (m?.expanded ?? m?.head ?? removal?.head) || !step.head)
        out.push(`the workspace did not check the recorded head of ${step.name}`);
    }
    for (const m of w.members) {
      if ((m.base !== m.head) !== changed.has(m.key)) out.push(`the delivery step for ${m.id} differs from the workspace change`);
      if (!!m.expanded !== changed.has(retirementOf(m))) out.push(`the contract step of ${m.id} differs from its recorded commits`);
      if (m.expanded && !w.proof) out.push(`the expanded version of ${m.id} needs an observed check before retirement`);
      if (changed.has(m.key) && !w.proof?.essential.includes(m.id) && !checksTogether(m.key))
        out.push(`${m.key} has no passing check with another workspace member`);
    }
  }
  out.push(...callHolds(c.calls, changed));
  const covered = (e: { from: string; to: string }): boolean => c.interface_tests.some((t) => t.needs.includes(e.from) && t.needs.includes(e.to));
  // A planner wait is not evidence of a successful migration. Recheck the signed
  // steps in delivery order, including callers that never received a work order.
  const migrations = new Set<string>();
  for (const step of c.steps) {
    if (step.name.endsWith("~contract") || step.proofs.some(p => p.phase === "contract")) {
      const provider = step.name === "home~contract" ? "." : step.name.replace(/~contract$/, "");
      for (const e of c.calls) {
        const partial = e.from !== provider && e.incompleteFor?.includes(provider);
        if (!partial && e.to !== provider) continue;
        const hint = e.http === "literal" || e.python === "module";
        if (e.kind === "unresolved" && !hint && !partial) {
          out.push(`review the dependencies of ${provider} before removing the old interface. ${e.name} (${e.path}${e.line ? `:${e.line}` : ""})`);
          continue;
        }
        const together = c.interface_tests.some(t => t.passed === true && t.needs.includes(e.from) && t.needs.includes(provider));
        if (!migrations.has(e.from) || !together || ((hint || partial) && !c.workspace?.compatibility))
          missing.push(`${e.from} must migrate and pass a joint check with ${provider} (${e.path}:${e.line})`);
      }
    }
    if (step.label === "VERIFIED" && step.proofs.some(p => p.phase === "migrate" && p.verdict === "VERIFIED" && p.proof))
      migrations.add(step.name);
  }
  const open = c.calls.filter((e) => e.kind !== "unresolved" && changed.has(e.from) && changed.has(e.to) && !covered(e)).map((e) => `no check ran with ${e.from} and ${e.to} side by side, and ${e.from} uses ${e.name}`);
  return [...out, ...new Set(open)];
}
const programWord = (c: Pick<ProgramComposite, "steps" | "calls" | "interface_tests" | "workspace">): "VERIFIED" | "NOT_PROVEN" | "FAILED" => {
  if (programHolds(c).length === 0) return "VERIFIED";
  return c.steps.length > 0 && c.steps.some((s) => s.label !== "FAILED") ? "NOT_PROVEN" : "FAILED";
};
export const programVerdict = (c: Pick<ProgramComposite, "steps" | "calls" | "interface_tests" | "workspace">): ProgramComposite["verdict"] => label(programWord(c), partsOf(c.steps.flatMap((s) => s.proofs)));
/** The statement as it is written: hashed, and signed with the key every receipt of this machine is signed with. */
export function sealProgramComposite(body: Omit<ProgramComposite, "schema" | "verdict" | "label_definition_version">): Record<string, unknown> & ProgramComposite {
  const full: ProgramComposite = { schema: PROGRAM_COMPOSITE_SCHEMA, ...body, verdict: programVerdict(body), label_definition_version: LABEL_DEFINITION_VERSION };
  const hash = compositeHash(full as unknown as Record<string, unknown>);
  const sig = signReceipt(body.run_id, hash);
  return { ...full, composite_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } };
}
const approvalShapeOk = (c: ProgramComposite): boolean => {
  const a = c.goal_context?.workspace_approval;
  if (a === undefined) return c.goal_context?.receiver_sha256 === undefined && c.goal_context?.workspace_sha256 === undefined;
  if (!isObj(a)) return false;
  const commit = (v: unknown) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v) && !/^0+$/.test(v);
  const transitions = a.transitions;
  return !!c.goal_context?.hub_plan_sha256 &&
    (c.goal_context.workspace_sha256 === undefined ||
      (c.goal_context.receiver_sha256 === undefined && workspaceWriterApprovalMatches(c.goal_context.workspace_sha256, a))) &&
    Object.keys(a).length === (transitions === undefined ? 2 : 3) &&
    shaOk(a.revision) && a.revision === c.workspace?.revision && Array.isArray(a.members) && a.members.length > 0 &&
    a.members.every((m, i) => isObj(m) && Object.keys(m).length === 6 && typeof m.alias === "string" &&
      (!i || a.members[i - 1]!.alias < m.alias) && typeof m.host === "string" && cleanHost(m.host) === m.host &&
      typeof m.repo === "string" && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(m.repo) &&
      typeof m.base_ref === "string" && m.base_ref.startsWith("refs/heads/") && commit(m.base_sha) && commit(m.start_sha)) &&
    a.members.some(m => m.alias === ".") && new Set(a.members.map(m => `${m.host}/${m.repo}`)).size === a.members.length &&
    (transitions === undefined || (Array.isArray(transitions) && transitions.length > 0 &&
      transitions.every((item, i) => {
        if (!isObj(item) || Object.keys(item).length !== 5 || typeof item.alias !== "string" || typeof item.member !== "string" ||
            (i > 0 && transitions[i - 1]!.alias >= item.alias) || item.alias !== contractStep(item.member) ||
            typeof item.base_ref !== "string" || !/^refs\/heads\/loki\/prog-[a-f0-9]{16}$/.test(item.base_ref)) return false;
        const member = a.members.find(member => member.alias === item.member);
        return !!member && (item.base_sha === null || item.base_sha === member.start_sha) &&
          (item.start_sha === null || (item.base_sha !== null && commit(item.start_sha)));
      })));
};
const programShapeOk = (c: ProgramComposite): boolean =>
  (c.expectation_sha256 === undefined || (typeof c.expectation_sha256 === "string" && /^[a-f0-9]{64}$/.test(c.expectation_sha256))) &&
  (c.goal_context === undefined || (!!c.expectation_sha256 && isObj(c.goal_context) &&
    typeof c.goal_context.opened_at === "string" && Number.isFinite(Date.parse(c.goal_context.opened_at)) &&
    new Date(c.goal_context.opened_at).toISOString() === c.goal_context.opened_at &&
    (c.goal_context.hub_plan_sha256 === undefined || (!!c.goal_context.approved_revision &&
     !!c.goal_context.plan_sha256 && !!c.goal_context.frozen_sha256)) &&
    Object.entries(c.goal_context).every(([key, value]) => key === "opened_at" || key === "workspace_approval" ||
      (["plan_sha256", "frozen_sha256", "approved_revision", "hub_plan_sha256", "receiver_sha256", "workspace_sha256"].includes(key) && typeof value === "string" && shaOk(value) && !/^0+$/.test(value))))) &&
  approvalShapeOk(c) &&
  Array.isArray(c.steps) && Array.isArray(c.calls) && Array.isArray(c.interface_tests) && Array.isArray(c.rollback_order) &&
  c.steps.every((s) => isObj(s) && Array.isArray(s.owners) && Array.isArray(s.proofs) && s.proofs.every((p) => isObj(p) && typeof p.receipt === "string" && relOk(p.receipt))) &&
  c.calls.every((e) => isObj(e) && (e.incompleteFor === undefined || (Array.isArray(e.incompleteFor) && e.incompleteFor.every(n => typeof n === "string")))) && c.interface_tests.every((t) => isObj(t) && Array.isArray(t.needs));
function verifyProgramComposite(path: string, receipt: Record<string, unknown>, rh: RecHash): { problem: { verdict: "TAMPERED" | "UNCHECKED"; reason: string } | null; verdict: string } {
  const c = receipt as unknown as ProgramComposite;
  const bad = (reason: string) => ({ problem: { verdict: "TAMPERED" as const, reason: `composite: ${reason}` }, verdict: "FAILED" });
  if (!programShapeOk(c)) return bad("body malformed");
  if (c.workspace !== undefined) {
    try {
      if (!isObj(c.workspace) || !Array.isArray(c.workspace.members) || !Array.isArray(c.workspace.observations)) return bad("workspace malformed");
      if (c.rollback_order.length !== c.steps.length || c.rollback_order.some((name, i) => name !== c.steps[c.steps.length - 1 - i]!.name)) return bad("rollback order does not reverse delivery");
      workspaceHold(c.workspace);
    } catch { return bad("workspace malformed"); }
  }
  let expect: string;
  try {
    // Older, non-workspace statements may predate proof blocks.
    expect = c.workspace || c.steps.some((s) => s.proofs.some((p) => p.proof !== undefined)) ? programVerdict(c) : programWord(c);
  } catch { return bad("body malformed"); }
  // An older signed expansion can be intact while lacking intermediate checks. Keep its historical
  // signature readable, report NOT_PROVEN today and never excuse another missing or inconsistent row.
  if (c.verdict !== expect) {
    // Previous writers did not record review hints or require explicit migration proofs.
    // Such a signature can still be intact, but its outcome stays NOT_PROVEN.
    const older = c.calls.every(e => e.http === undefined && e.python === undefined && e.incompleteFor === undefined);
    const migration: string[] = [];
    const other = checkProgramRows(c, migration);
    const compatible = (older && migration.length > 0 && other.length === 0) ||
      (!migration.length && other.length === 1 && other[0] === MISSING_COMPATIBILITY &&
        c.workspace && c.workspace.held === undefined && c.workspace.compatibility === undefined);
    if (!compatible || c.verdict !== "VERIFIED" || expect !== "NOT_PROVEN" ||
        label("VERIFIED", partsOf(c.steps.flatMap((s) => s.proofs))) !== c.verdict)
      return bad(`recorded verdict ${text(c.verdict, 20)} differs from its own rows (${expect})`);
  }
  // Older statements can have an intact signature and no proof to count today.
  let missing = 0, unproven = openFindings(c).length > 0;
  for (const p of c.steps.flatMap((s) => s.proofs)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dirname(path), p.receipt));
    } catch {
      missing += 1;
      continue;
    }
    if (sha(bytes) !== p.receipt_sha256) return bad(`the receipt of part ${text(p.part, 80)} does not match its recorded hash (swapped or edited)`);
    // Parse the exact bytes just measured, even if another process replaces the file now.
    let own: unknown;
    try { own = JSON.parse(bytes.toString("utf8")); } catch { return bad("a child receipt is not JSON"); }
    if (!isObj(own) || (own["verdict"] !== p.verdict && readVerdict(own).verdict !== p.verdict)) return bad(`the receipt of part ${text(p.part, 80)} does not say ${text(p.verdict, 20)}`);
    if (jsonTooDeep(own) || (own["receipt_sha256"] !== undefined && rh(own) !== own["receipt_sha256"])) return bad(`the receipt of part ${text(p.part, 80)} does not recompute to its own hash`);
    if (((c.workspace || p.proof !== undefined) && canonicalJson(readProof(own)) !== canonicalJson(readProof(p))) ||
        (c.workspace && c.verdict === "VERIFIED" && readVerdict(own).verdict !== "VERIFIED"))
      return bad(`the proof of part ${text(p.part, 80)} differs from its receipt`);
    if (!p.proof || readVerdict(own).verdict !== "VERIFIED") unproven = true;
  }
  return { problem: missing > 0 ? { verdict: "UNCHECKED", reason: `composite: ${missing} of the receipts it names ${missing === 1 ? "is" : "are"} not on this machine` } : null, verdict: unproven ? label(expect, { children: [] }) : expect };
}
export function programCompositeLines(c: ProgramComposite): string[] {
  return [
    `Composite statement: ${labelWords(text(c.verdict, 20))} over ${c.steps.length} change${c.steps.length === 1 ? "" : "s"}, in merge and deploy order`,
    ...(c.expectation_sha256 ? [`  Customer target: ${c.expectation_sha256} (expectation only, no observed result)`] : []),
    ...c.steps.map((s, i) => `  ${i + 1}. ${text(s.title, 120)}: ${text(s.branch, 80)} at ${text(s.head, 12)}: ${labelWords(text(s.label, 20))}${s.owners.length > 0 ? `; owned by ${s.owners.map((o) => text(o, 60)).join(" ")}` : ""}`),
    ...(c.workspace ? [`  Workspace ${text(c.workspace.name, 80)}: ${c.workspace.members.length} repositories, ${c.workspace.observations.length} recorded checks`] : []),
    `  Roll back in this order: ${c.rollback_order.map((n) => text(c.steps.find((s) => s.name === n)?.title ?? n, 120)).join(", then ")}`,
    ...programHolds(c).map((h) => `  Held: ${text(h, 240)}`),
  ];
}
