// Composite receipt code, moved out of features/speed/seal_group.ts: features/ (D66) and engine10/ (D29) are both at their
// line caps, and util/ is uncapped. Reuses seal_group's exported helpers; no second sealer.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalJson, collectToolchain, jsonTooDeep, signReceipt, TOOLCHAIN_KEYS, type Toolchain } from "./receipt_signer.ts";
import { compositeVerdict, dirNames, ID_RE, isObj, readJson, sha, text, type RecHash, type VerifyOne } from "../features/speed/seal_group.ts";
import { labelWords } from "../engine10/output.ts";
import { currentLabel, LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import type { VerifyDeps } from "../engine10/verify_cmd.ts";
import { type Facts, label, notCounted, openFindings, partsOf, readVerdict, type ProofBlock, proofBlock, type Verified } from "./label_gate.ts";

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
export interface ProgramComposite {
  schema: typeof PROGRAM_COMPOSITE_SCHEMA;
  run_id: string;
  goal_sha256: string;
  /** In merge and deploy order. */
  steps: ProgramStep[];
  rollback_order: string[];
  calls: { from: string; to: string; kind: string; name: string; path: string; line: number }[];
  interface_tests: { line: string; needs: string[]; passed: boolean }[];
  verdict: Verified | "NOT_PROVEN" | "FAILED";
  label_definition_version: number;
}
/** Why the statement is not VERIFIED, from its own rows; [] when it is. */
export function programHolds(c: Pick<ProgramComposite, "steps" | "calls" | "interface_tests">): string[] {
  const out = c.steps.filter((s) => s.label !== "VERIFIED").map((s) => `${s.title} is ${labelWords(s.label)}`);
  if (c.steps.length === 0) out.push("no repository was changed");
  for (const s of c.steps) if (s.proofs.length === 0) out.push(`${s.title} has no proof of its own`);
  for (const s of c.steps) for (const p of s.proofs) if (p.verdict !== "VERIFIED") out.push(`the proof of part ${p.part} in ${s.title} is ${typeof p.verdict === "string" ? labelWords(p.verdict) : "not judged"}`);
    else if (p.proof !== undefined) { const why = notCounted(p); if (why) out.push(`the proof of part ${p.part} in ${s.title} is not counted: ${why}`); }
  for (const t of c.interface_tests) if (!t.passed) out.push(`${t.line} did not pass with ${t.needs.join(" and ")} side by side`);
  const changed = new Set(c.steps.map((s) => s.name));
  const covered = (e: { from: string; to: string }): boolean => c.interface_tests.some((t) => t.needs.includes(e.from) && t.needs.includes(e.to));
  const open = c.calls.filter((e) => changed.has(e.from) && changed.has(e.to) && !covered(e)).map((e) => `no check ran with ${e.from} and ${e.to} side by side, and ${e.from} uses ${e.name}`);
  return [...out, ...new Set(open)];
}
const programWord = (c: Pick<ProgramComposite, "steps" | "calls" | "interface_tests">): "VERIFIED" | "NOT_PROVEN" | "FAILED" => {
  if (programHolds(c).length === 0) return "VERIFIED";
  return c.steps.length > 0 && c.steps.some((s) => s.label !== "FAILED") ? "NOT_PROVEN" : "FAILED";
};
export const programVerdict = (c: Pick<ProgramComposite, "steps" | "calls" | "interface_tests">): ProgramComposite["verdict"] => label(programWord(c), partsOf(c.steps.flatMap((s) => s.proofs)));
/** The statement as it is written: hashed, and signed with the key every receipt of this machine is signed with. */
export function sealProgramComposite(body: Omit<ProgramComposite, "schema" | "verdict" | "label_definition_version">): Record<string, unknown> & ProgramComposite {
  const full: ProgramComposite = { schema: PROGRAM_COMPOSITE_SCHEMA, ...body, verdict: programVerdict(body), label_definition_version: LABEL_DEFINITION_VERSION };
  const hash = compositeHash(full as unknown as Record<string, unknown>);
  const sig = signReceipt(body.run_id, hash);
  return { ...full, composite_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } };
}
const programShapeOk = (c: ProgramComposite): boolean =>
  Array.isArray(c.steps) && Array.isArray(c.calls) && Array.isArray(c.interface_tests) && Array.isArray(c.rollback_order) &&
  c.steps.every((s) => isObj(s) && Array.isArray(s.owners) && Array.isArray(s.proofs) && s.proofs.every((p) => isObj(p) && typeof p.receipt === "string" && relOk(p.receipt))) &&
  c.calls.every((e) => isObj(e)) && c.interface_tests.every((t) => isObj(t) && Array.isArray(t.needs));
function verifyProgramComposite(path: string, receipt: Record<string, unknown>, rh: RecHash): { problem: { verdict: "TAMPERED" | "UNCHECKED"; reason: string } | null; verdict: string } {
  const c = receipt as unknown as ProgramComposite;
  const bad = (reason: string) => ({ problem: { verdict: "TAMPERED" as const, reason: `composite: ${reason}` }, verdict: "FAILED" });
  if (!programShapeOk(c)) return bad("body malformed");
  const expect: string = c.steps.some((s) => s.proofs.some((p) => p.proof !== undefined)) ? programVerdict(c) : programWord(c); // a statement sealed before its rows recorded their proof is read by the rule it was sealed under
  if (c.verdict !== expect) return bad(`recorded verdict ${text(c.verdict, 20)} differs from its own rows (${expect})`);
  let missing = 0, finding = false; // finding: a receipt it names leaves a reviewer finding open
  for (const p of c.steps.flatMap((s) => s.proofs)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dirname(path), p.receipt));
    } catch {
      missing += 1;
      continue;
    }
    if (sha(bytes) !== p.receipt_sha256) return bad(`the receipt of part ${text(p.part, 80)} does not match its recorded hash (swapped or edited)`);
    const own = readJson(join(dirname(path), p.receipt));
    if (!isObj(own) || (own["verdict"] !== p.verdict && readVerdict(own).verdict !== p.verdict)) return bad(`the receipt of part ${text(p.part, 80)} does not say ${text(p.verdict, 20)}`);
    if (jsonTooDeep(own) || (own["receipt_sha256"] !== undefined && rh(own) !== own["receipt_sha256"])) return bad(`the receipt of part ${text(p.part, 80)} does not recompute to its own hash`);
    if (openFindings(own).length > 0) finding = true;
  }
  return { problem: missing > 0 ? { verdict: "UNCHECKED", reason: `composite: ${missing} of the receipts it names ${missing === 1 ? "is" : "are"} not on this machine` } : null, verdict: finding ? label(expect as string, { children: [] }) : expect };
}
export function programCompositeLines(c: ProgramComposite): string[] {
  return [
    `Composite statement: ${labelWords(text(c.verdict, 20))} over ${c.steps.length} pull request${c.steps.length === 1 ? "" : "s"}, in merge and deploy order`,
    ...c.steps.map((s, i) => `  ${i + 1}. ${text(s.title, 120)}: ${text(s.branch, 80)} at ${text(s.head, 12)}: ${labelWords(text(s.label, 20))}${s.owners.length > 0 ? `; owned by ${s.owners.map((o) => text(o, 60)).join(" ")}` : ""}`),
    `  Roll back in this order: ${c.rollback_order.map((n) => text(c.steps.find((s) => s.name === n)?.title ?? n, 120)).join(", then ")}`,
    ...programHolds(c).map((h) => `  Held: ${text(h, 240)}`),
  ];
}
