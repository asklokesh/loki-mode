// E-10: commit and Seal (docs/v10/ENGINE.md sections 4, 9). Writes receipt.json and receipt.md, computes receipt_sha256, and signs natively with node:crypto Ed25519 (A-121; no python, no
// `cryptography`). The key is the A-120 local key, created on first use. An empty token means UNSIGNED, never presented as attested.
import { usdText } from "../../measures/compute.ts";
import { dependencyNote, missingDependency } from "../../util/stack_tools.ts";
import { statementBlocks, statementLines } from "../../util/statement_blocks.ts";
import { hostileFiles, hostileNote, unrunRows } from "../../features/hostile_input.ts";
import { labelWords, NO_MODEL_COST, pushByHand } from "../output.ts"; import { REVIEWER_ITEM } from "../../util/check_result.ts"; import { noModelUsed } from "../../util/child_ledger.ts";
import { loadProjectApi } from "../../project_model/resolve.ts";
import { isOff } from "../../council/role_agents.ts";
import { roleModelsReceiptBlock } from "../../util/claude_model.ts";
import { capFenceVerdict, fencedInCommit, fenceNotes, fenceTask, readFenceRecord } from "../../util/config_fence.ts";
import { maskOutbound, redactSecrets, sanitizeReason } from "../../util/redact.ts";
import { driftOf, driftOn, FRESH_INSTALL_ASK, issueAcceptanceCapOn, issueAcceptanceOf, issueAcceptanceStatus, type NamesRead, notAddressedNotes, readingReceiptBlock, runNames, runReading } from "../../util/intent_card.ts"; import { specReceiptBlock, specSnapshot } from "../../util/spec_file.ts"; import { ranUnder } from "../../util/run_outputs.ts"; import { triageReceiptBlock } from "../../features/triage.ts"; import { staleAtSeal, staleReason } from "../../util/steer.ts"; import { seededCorpusBlock, intentRevisionsBlock, sealAccuracyBlock } from "../../util/run_outputs.ts"; import { contextCoverageBlock } from "../../util/context_pack.ts";
import { gaugeProof, needNumbers } from "../proof_rerun.ts"; import { gaugesBlock, receiptNumbers } from "../../util/run_outputs.ts";
import { createHash } from "node:crypto"; import { execFileSync } from "node:child_process"; import { unitSpecReceiptBlock } from "../../features/speed/unit_mode.ts";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"; import { tmpdir } from "node:os";
import { withheldFile, withheldName } from "../../util/withheld.ts";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"; import { recordedAsksMore, recordedProgram, TESTS_DIR } from "../../transform/prepare.ts"; import { aiTrailers } from "../pr_body.ts"; import { builderNameOf } from "../../util/reviewer_brief.ts";
import { type AssertionProbe, assertionProbe, priorAssertionLines, type FailBefore, mutationProof, NO_RESULT, PROOF_RUN_ENV, proofTestSideOn, testSideSupport, type MutationProof, type ProofBefore, type SupportFile } from "../../util/mutation_proof.ts";
import { lookAlikes, markBranches, neighboursOf, type Stub, stubsFor, withoutMadeUp } from "../../util/base_stubs.ts";
import { escapeRegex } from "../../util/regex_escape.ts";
import { addedLinesOf, changedLinesRan, type CoverageRun, type LinesRan } from "../../util/test_coverage.ts";
import { type CaseBook, casePassed, reportsCases } from "../../util/test_report.ts";
import { directCargoCases, diffTestConfig, spawnCollect } from "../../util/check_result.ts";
import { mergeResultCheck, passesOnTarget } from "../merge_result.ts";
import { isTestSidePath } from "../../util/test_file_text.ts";
import { RealBaseTestRunner, type DiffRunner, loadTaskText } from "./wall.ts"; import { defectPinEdits, defectPinNote, pinDroppedNotes, pinnedUpdateNotes, weakenExcuse, takeWeakMockRefusals, testWeakening, testWeakeningOn, weakeningHeldFiles, type PinnedTestUpdate } from "../../util/test_guard.ts";
import { assertDeltaNotes } from "../../e10ext/assert_delta.ts"; import { runnerConfigNotes } from "../../features/runner_config.ts";
import { discardIfSatisfied } from "../../e10ext/discard.ts";
import { stoppedEditNotes } from "../../e10ext/preexisting_dirty.ts";
import { buildArtifactNotes, dropSet, formatChangedRecord, guardRegenDrops, needDropNote, needDrops, parseStaged, regenDropNote, regenDrops, regenKeptNote } from "../../e10ext/commit_filter.ts";
import { releaseRefsReceiptBlock, type SelfReviewRecord, selfReviewReceiptBlock, turnGuardNote } from "../../features/self_review.ts";
import { crossPackageTestEdits, crossPackageTestNote, flagOutsideScope, outsideScope, scopeTestDropEnabled } from "../../e10ext/scope.ts";
import { canonicalJson, collectToolchain, kidOf, loadSigningKey, signReceipt } from "../../util/receipt_signer.ts";
import { appendReceiptFact, recordRunVerdict } from "../../util/pr_lessons.ts"; import { getVersion } from "../../version.ts";
import { sealEvidence } from "../../features/visual_evidence.ts";
import { buildTestMap, cargoTargets, estateUnchecked, impactedRefs, isTestFile, rootCargoPassed } from "../testmap.ts";
import { askedCarried, askedLineOf, askedNotes, askedReader, askedReaderOn, askedResult, READ_IN_PARTS } from "../quoted.ts"; import { askedRows, maskAsked, storedOdd, storyBody, storyFacts, storyNotes } from "../receipt_story.ts"; import { UNRELATED_LEAD } from "./verify.ts";
import { coverageMerged, crossReview, reviewGapNotes, reviewGaps, sawAllCode, type CrossReview, issueLineCheck, isUnmetNote, readCosts, minVerdict, modelReviewRan, reviewExtraLimitS, reviewOfChange, reviewReceipt, sameChange, splitFlags, buildReviewOf, changedSinceReview, noReviewNote, defectsOfState, editedBetween, isPreRedInfo, mergeDefects, placeEdits, readLedger, readOn, sameForFinding, reviewKindOf, sameFinding, saveLedger } from "./xreview.ts";
import { cascadeV0On } from "../../util/wall_knobs.ts"; import { unreproducedAtSeal } from "../../util/wall_cases.ts";
import { LABEL_DEFINITION_VERSION, STAGE_BUDGETS, type RunnerName, type Obj, type PushRefusal, type Receipt, type ReceiptCheck, type RunContext, type Stage, type StageName, type StageResult, type TestRef, type Verdict, type Wanted } from "../types.ts";
import { policyInForce, policyPrLine, policyStatement, policyStatementLines } from "../../runner/router/policy.ts";
import { judgeModel, judgeOff } from "../../features/opus_consult.ts";
import { ranModel, receiptBlock, recordRun } from "../../runner/router/cost_preview.ts";

import { commandFor, suiteSkipHolds, SUITE_FIX_SKIP_NOTE, sealedWallDir, checkProvenance, checkResultLabel, SKIPPED_BY_REPO, publishableWall, publishWall, commitWallEnabled, wallChild, deepGaps, hasExecutedProof, hasExogenousProof, changedSymbols, codeText, holdsCode, OTHER_CODE_EXT, inertCodeFiles, sameCode, TEST_SUPPORT_PATH, symbolGap, proofReachOn, reachesChanged, declaredNames, declaresName, addedPublicFunctions, API_FILE_EXT, exercisedViaCallers, callerFiles, notApiFile, identifierSet, moduleToken, isExecutedProof, CODE_FILE_EXT, reportedErrors, type ReportedErrors, NO_TESTS_REASON, type ProvenanceCtx, UNCONFIRMED_REASON, UNMEASURED_REASON } from "../../util/check_result.ts";
import { type ContractSnapshot, sealContract, splitLinks } from "../../features/contract.ts";
import { capGroupVerdict, sealGroup } from "../../features/speed/seal_group.ts"; import { readChecklist } from "../../features/checklist.ts";
import { holeCandidates, installNeededFor } from "../../supply/hole_proof.ts";
import { readDeclared, supplyGuard, supplyVerdict } from "../../supply/supply_guard.ts";
import { hooks } from "../hooks.ts"; import { readEvents } from "../events.ts"; import { type Cause, causeOfKind, holdBasis, NO_MERGE_NOTE, QUESTION_OPEN } from "../hold_labels.ts"; import { partialCostText } from "../output.ts"; import { COULD_NOT_RUN_LEAD, LOKI_OWN_LEAD, verifiedReceiptBlock, type CapReason, ruleOf, notesCapped, reviewHoldsAfter, reviewNoteBody, reviewReread, verificationStamp, failureClasses, fileOfCheck, fullPassGap, wallCheckNames } from "../closure.ts";
import { HUNG_LEAD } from "../../runner/worker_proc.ts";
import { atomicWriteText } from "../../util/atomic.ts";
import { type Candidate, carriedFindings, type Defect, defectId, defectLine, label, openDefects, type ProofBlock, proofBlock, proofStands, readProof, showsNot, storedDefects, whyNot } from "../../util/label_gate.ts";
import { type ChangedFile, type ChangeNames, changeNames, failingCases, heldFirst, tapStack, keptLines, oldTestIndependent, primaryTestIndependent, type Reach, saysName, stepCandidate, taskNames, testCandidates, type TestFiles } from "../../util/proof_facts.ts";
import { collapseNotProven } from "../../util/term_width.ts";
import { consultNotes, neverStopNotes } from "../../features/opus_consult.ts"; import { namedSiteNotes, namedUnchangedOf, unfinishedNotes } from "../../util/conflict_resume.ts"; import { envCardReceiptBlock, neededOrUnread, UNREAD_SERVICE } from "../../util/stack_tools.ts"; import { rememberedNumbers, updateRepoCard, worseNotes } from "../../e10ext/repomemory.ts"; import { notAllThere } from "../already_done.ts"; import { ownProofOf, servedLikeCheck, codeArgs, NOT_HERE, PROOF_SCRIPT, baseFacts, cachedRerun, fallbackLines, noOwnProofNotes, proofBaseCapOn, proofBaseOn, proofFacts, proofOnBase, proofRerunOn, proofRerunS, provesNothing, provesNothingReason, ranNoTest, rerunProof, settleCheck, testFileResult, ruleStatus, unusedNewFileNote, unusedNewFiles, ownProofOn, beyondByText, callsName, type Outside, outsideOf, effectObligations, type BoundaryCheck, unenteredOf, proofWithoutChange, stepNamesFile, issueRowBasis, type OwnProof, type ProofRerun, type StepJudge } from "../proof_rerun.ts"; import { issueRunBrief } from "../types.ts"; import { NOT_RUN_HERE_EXIT, type ProveRecord, proveDisclosures, proveNotes, proveReceiptBlock } from "./prove.ts";
import { attemptsReceiptBlock } from "../../features/attempts.ts";
import { commitHookBypassOn, harnessRestoredPaths, resultTree, type SafeGitKeep, safeGit, safeGitRun } from "../../util/safe_git.ts"; import { addedSymlinkNotes, capLateRecovery, MERGE_ONLY_NOTE, MERGE_UNREAD_NOTE, mergedIn, readAgainst, recoverRunWork, sealPrScope, splitDeclaredAdvisories, unreadBaseNotes, unverifiedRecovered, workRecoveryNotes } from "../../util/base_guard.ts"; import { readPlanScope } from "../../util/run_cap.ts"; import { toolchainDropNotes } from "../../util/lock_ecosystems.ts"; import { conventionsBlock, fragmentNoticeLine, misplacedNamedNotes, releaseNoteSkipBlock } from "../../project_model/conventions.ts"; import { declaresPythonEnv } from "../../util/python.ts"; import { testFileWeakened } from "../../util/test_guard.ts";
import { exogenousRedOn, holdsPartial, loadProfile, unrunnableCheckOn, type ExogenousAttribution } from "../../runner/repo_profile.ts"; // EXOGENOUS-RED, UNRUNNABLE-CHECK
const SYSTEM_INTERP = "tests ran on the system interpreter", SYSTEM_INTERP_SUFFIX = " (the repo declares no Python dependencies, so this is its interpreter; informational, does not cap)"; // verify.ts writes the note
import { systemProvidesDeclared, systemProvidesOn } from "../../util/python.ts"; // SYSTEM-PROVIDES-DEPS
import { plainTestEnv, resolveTool } from "../../util/check_result.ts"; // SYSTEM-PROVIDES-DEPS: the interpreter and env verify ran the tests with
const SYSTEM_PROVIDES_SUFFIX = " (this interpreter has every runtime requirement the repo declares; informational, does not cap)";

export const SIGNING_UNAVAILABLE = "receipt signing unavailable (no usable signing key: invalid key or unwritable ~/.loki/keys)", AGENT_ONLY_REASON = "only agent-authored tests executed (no agent-independent proof)", WALL_GREEN_ON_BASE_REASON = "Wall green on base: no Wall test discriminates the change"; // TEN-GATES-02

const EXCLUDE_LOKI = ":(exclude).loki";
/** OUTBOUND-EVIDENCE-MASK (#682): the copy of the acceptance rows that leaves the machine (receipt, seal event, drift report). Evidence, reason and reviewer
 *  note go through maskOutbound, whoever wrote the row (the count rule or the model-written line check); line, status, by and the flags are kept. New
 *  objects only: the rows the verdict was computed from are never written. */
export const maskRows = <T extends object>(rows: readonly T[]): T[] => rows.map((r) => { const o = r as Record<string, unknown>; return { ...r, ...(typeof o["evidence"] === "string" ? { evidence: maskOutbound(o["evidence"]) } : {}), ...(typeof o["reason"] === "string" ? { reason: maskOutbound(o["reason"]) } : {}), ...(typeof o["note"] === "string" ? { note: maskOutbound(o["note"]) } : {}) }; });
/** The own proof as the receipt carries it: every string that came from the run's own output through maskOutbound, through the same function so
 *  steps[i] and before[].step stay equal strings (receipt_surface.ts proofCardOf pairs them). */
export const maskOwnProof = (p: OwnProof): OwnProof => ({
  ...p, steps: p.steps.map(maskOutbound), ...(p.why ? { why: maskOutbound(p.why) } : {}),
  ...(p.without_checks ? { without_checks: p.without_checks.map((w) => ({
    ...w, what: maskOutbound(w.what), ...(w.runs ? { runs: w.runs.map((r) => ({
      ...r, executable: maskOutbound(r.executable), argv: r.argv.map(maskOutbound), cwd: r.cwd && maskOutbound(r.cwd),
      expected: maskOutbound(r.expected), ...(r.reason ? { reason: maskOutbound(r.reason) } : {}),
    })) } : {}),
  })) } : {}),
  ...(p.before ? { before: p.before.map((b) => ({ step: maskOutbound(b.step), lines: b.lines.map(maskOutbound) })) } : {}),
});
/** The last rule's record as the receipt carries it: test names, steps and statements through maskOutbound; nothing the rule reads is changed. */
export const maskProof = (p: ProofBlock): ProofBlock => ({ ...p, by: p.by === null ? null : maskOutbound(p.by), why: maskOutbound(p.why), candidates: p.candidates.map((c) => ({ ...c, id: maskOutbound(c.id), ...(c.obligations ? { obligations: c.obligations.map((o) => ({
  source: maskOutbound(o.source), owner: maskOutbound(o.owner), counterexample: maskOutbound(o.counterexample),
  observation: o.observation && maskOutbound(o.observation), ...(o.unresolved ? { unresolved: maskOutbound(o.unresolved) } : {}),
})) } : {}), statement: c.statement && { ...c.statement, text: maskOutbound(c.statement.text) } })) });
/** The receipt's copy of the proof run's output: the stored 8000-character tail masked first, then its last 2000 characters kept (#682). */
export const receiptTail = (tail: string): string => maskOutbound(tail).slice(-2000);
export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
export const EXTERNAL_MODEL_LABEL = "external (no Loki implement session)", EXTERNAL_DIFF_NOT_ISOLATED = "Wall author not filesystem-isolated from the external diff", EXTERNAL_NO_WALL = "external diff sealed with no Wall file that ran; the only checks are the repo's existing tests"; // CW-12 B2/B3
const externalRun = (o: Partial<Record<StageName, Record<string, unknown>>>): boolean => o.implement?.exit === "external";
/** The line an UNMET review note names: the note ("cross-review block (claude): UNMET: <line>") or the reviewer's bare reason ("UNMET: <line>"), without its lead. */
const unmetText = (n: string): string => n.replace(/^cross-review \w+ \([^)]*\):\s*/, "").replace(/^\s*\**UNMET\b\**\s*[:-]?\s*/, "").replace(/\*+$/, "");
const sameLine = (a: string, b: string): boolean => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();
/** A line Loki's checks call met but the reviewer's open UNMET note names (same text after trim and case fold) is marked disputed on the display row. The verdict reads issueSt, never these rows. */
export const markDisputed = <T extends { status?: string; line?: string }>(rows: T[] | null | undefined, notes: readonly string[]): T[] | null | undefined => { const unmet = notes.filter((n) => isUnmetNote(n) || /^\s*\**UNMET\b/.test(n)).map(unmetText).filter(Boolean); return rows ? rows.map((r) => (r.status === "met" && typeof r.line === "string" && unmet.some((u) => sameLine(u, r.line!)) ? { ...r, disputed: true } : r)) : rows; };
/** What the reviewer found, for the receipt: every reason that is not an UNMET line, at most 20, redacted and cut like the other public text. */
export const reviewFindings = (reasons: readonly string[] | undefined): string[] => (reasons ?? []).filter((r) => r !== "no reason given" && !/^\s*\**UNMET\b/.test(r)).slice(0, 20).map((r) => redactSecrets(r.replace(/[\x00-\x1f\x7f]+/g, " ").trim()).slice(0, 600)).filter(Boolean);
/** SEAL-REUSE (#702, #691): true only when the implement loop's last review read exactly the tree being sealed and said block. Label file: it can only keep or lower a label (minVerdict turns a block into NOT PROVEN). LOKI_E10_SEAL_REVIEW_REUSE=0 turns it off. Pure. */
export function sealReuse(s: unknown, tree: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_SEAL_REVIEW_REUSE"] ?? "").trim())) return false;
  if (!s || typeof s !== "object") return false;
  const o = s as Record<string, unknown>, read = o["read"];
  if (o["level"] !== "block" || o["changed_unread"] !== false || typeof o["tree"] !== "string" || o["tree"] === "" || typeof tree !== "string" || o["tree"] !== tree) return false;
  if (!read || typeof read !== "object") return false;
  const notes = (read as Record<string, unknown>)["notes"];
  return Array.isArray(notes) && notes.length > 0 && notes.every((n) => typeof n === "string");
}
/** SEAL-REUSE: the review rebuilt from the implement loop's last read (a block, from a model read); no model call. */
export const reusedReview = (read: Obj): CrossReview => ({ provider: String(read["provider"] ?? "claude") as CrossReview["provider"], level: "block", notes: (read["notes"] as string[]).slice(0, 5), reasons: Array.isArray(read["reasons"]) ? (read["reasons"] as unknown[]).filter((r): r is string => typeof r === "string") : [], reviewed_by: "model", ...(typeof read["reviewer_model"] === "string" ? { reviewer_model: read["reviewer_model"] } : {}), ...(read["same_vendor_default"] === true ? { same_vendor_default: true } : {}), reused: "implement loop" });
export const LEAN_NO_SYMBOL = "no passing check references a changed symbol and no Wall file ran";
/** G3 (a): the same finding beside the change's own fail-before, pass-after proof. It is disclosed and does not hold the label (closure.ts NO_CAP reads "does not cap"). */
export const LEAN_PROVED_LEAD = "changed symbol named by no passing check (disclosed, does not cap: the change's own test fails without the change and passes with it): ";
export const NO_FAIL_THEN_PASS = "no test shown to fail on the base commit and pass on the change";
export const ownForRows = (ownRan: boolean, ftpOk: boolean | null, env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_E10_OWN_PROOF_ROWS"] === "1" || ownRan || ftpOk !== true; // the without-change copies are started for the per-row "met by this change" split only when they already ran or fail-then-pass did not prove the change; LOKI_E10_OWN_PROOF_ROWS=1 always runs them
/** Wall-off verdict (EVAL-2026-11-05-3): an agent-authored or edited test is proof only when the HARNESS shows it fails on the base commit with the head's test bytes and passes on the change (util/mutation_proof.ts, the same base-worktree run T2 uses). An edited file's own base version must be green on the base first, so a pre-existing red file never reads as discriminating. */
/** True when every changed file, a deleted one included, is prose: codeFilesOf knows only the languages Loki can test, so a Ruby, shell or YAML change is not "text only". */
const PROSE_FILE = /(?:\.(?:md|markdown|rst|adoc|txt)|(?:^|\/)(?:LICENSE|NOTICE|AUTHORS|CONTRIBUTORS|CHANGELOG|README))$/i, NOT_PROSE = /(?:^|\/)(?:requirements[^/]*|constraints[^/]*|CMakeLists)\.txt$|(?:^|\/)robots\.txt$/i;
export const textOnlyChange = (rawDiff: readonly string[]): boolean => rawDiff.length >= 2 && rawDiff.every((f, i) => i % 2 === 0 || f === "" || (PROSE_FILE.test(f) && !NOT_PROSE.test(f) && !isTestFile(f)));
/** The non-test code files the diff adds or modifies (not deleted), from the `--raw -z` listing: what codeSymbols reads and what PROOF-REACH follows calls through. */
const codeFilesOf = (rawDiff: readonly string[]): string[] => { const code: string[] = []; for (let i = 0; i + 1 < rawDiff.length; i += 2) { const st = rawDiff[i]!.trim().split(" ").pop() ?? "", f = rawDiff[i + 1]!; if (st !== "D" && CODE_FILE_EXT.test(f) && !isTestFile(f)) code.push(f); } return code; };
/** The symbols the diff declares or modifies in non-test code files (the lean rule and the last rule share it), and those files as both commits have them, a removed
 *  one included: a name that moved to another file is one the base commit declares. `inert`: the code files in which it declares or modifies none (inertCodeFiles
 *  over one diff per file; a file whose diff cannot be read is one); failThenPass sends them to the base worktree (proofSupport). */
export async function codeSymbols(ctx: RunContext, rawDiff: string[], head: string): Promise<{ all: string[]; files: ChangedFile[]; inert: Set<string>; commentsOnly: boolean; other: OtherCode }> {
  const code = codeFilesOf(rawDiff), files: ChangedFile[] = [], other = await otherCode(ctx, rawDiff, head);
  let commentsOnly = code.length > 0 && rawDiff.every((f, i) => i % 2 === 0 || code.includes(f) || isTestFile(f) || /\.(?:md|mdx|txt|rst)$/i.test(f));
  const rd = (p: string): string => readFileSync(join(ctx.repoDir, p), "utf8"); // ENCLOSING-DECL: the committed head is the worktree here
  for (let i = 0; i + 1 < rawDiff.length; i += 2) {
    const f = rawDiff[i + 1]!, st = rawDiff[i]!.trim().split(" ").pop() ?? "";
    if (!code.includes(f) && (st !== "D" || !CODE_FILE_EXT.test(f) || isTestFile(f))) continue;
    const b = st === "A" ? null : await safeGitRun(ctx.repoDir, ["show", `${ctx.baseSha}:${f}`], { timeoutMs: 20000 }), now = st === "D" ? null : (() => { try { return rd(f); } catch { return ""; } })();
    files.push({ path: f, base: b?.exitCode === 0 ? b.stdout : null, head: now });
    if (st !== "M" || b?.exitCode !== 0 || !sameCode(b.stdout, now ?? "", f)) commentsOnly = false;
  }
  if (code.length === 0) return { all: [], files, inert: new Set(), commentsOnly: false, other };
  const d = await safeGitRun(ctx.repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ctx.baseSha, head, "--", ...code], { timeoutMs: 20000 });
  const own = new Map<string, string | null>(); for (const f of code) { const r = await safeGitRun(ctx.repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ctx.baseSha, head, "--", f], { timeoutMs: 20000 }); own.set(f, r.exitCode === 0 ? r.stdout : null); } // PROOF-TEST-SIDE: one diff per file, so a quoted or tab-ended `+++` path never decides
  return { all: d.exitCode === 0 ? changedSymbols(d.stdout, rd) : [], files, inert: inertCodeFiles(own, rd), commentsOnly, other };
}
interface OtherCode { names: string[]; files: ChangedFile[] }
/** The changed source files in a language with no reader of its own (Rust, Java, C#, Ruby ...), and their names for the last rule: what the diff declares or edits, and
 *  every word a file did not have before. A word too many can only keep a check of the change from counting. */
async function otherCode(ctx: RunContext, rawDiff: readonly string[], head: string): Promise<OtherCode> {
  const paths = rawDiff.filter((f, i) => i % 2 === 1 && OTHER_CODE_EXT.test(f) && !isTestFile(f) && !isTestSidePath(f));
  if (paths.length === 0) return { names: [], files: [] };
  const at = async (sha: string, f: string): Promise<string | null> => { const r = await safeGitRun(ctx.repoDir, ["show", `${sha}:${f}`], { timeoutMs: 20000 }); return r.exitCode === 0 ? r.stdout : null; };
  const files: ChangedFile[] = []; for (const f of paths) files.push({ path: f, base: await at(ctx.baseSha, f), head: await at(head, f) });
  const d = await safeGitRun(ctx.repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ctx.baseSha, head, "--", ...paths], { timeoutMs: 20000 });
  const words = (f: ChangedFile, side: "base" | "head"): Set<string> => new Set((f[side] === null ? "" : codeText(f[side]!, f.path)).match(/[A-Za-z_$][\w$]*/g) ?? []), had = new Set(files.flatMap((f) => [...words(f, "base")]));
  return { files, names: [...new Set([...(d.exitCode === 0 ? changedSymbols(d.stdout, (p) => files.find((f) => f.path === p)?.head ?? null) : []), ...files.flatMap((f) => [...words(f, "head")].filter((w) => !had.has(w)))])] };
}
/** What the last rule reads of one change (util/proof_facts.ts): its names split into those the task or the base commit has and those it made up, the test side of
 *  the commit, and which kept names a text reaches through the changed code (PROOF-REACH). */
export function changeFacts(ctx: Pick<RunContext, "repoDir"> & { baseSha?: string }, cs: { all: readonly string[]; files: readonly ChangedFile[]; other?: OtherCode }, task: string, head: string, sideAtHead = false): { change: ChangeNames; files: TestFiles; reaches: Reach } {
  const product = cs.files.filter((f) => !isTestSidePath(f.path)), ofTests = new Set(!sideAtHead ? [] : cs.files.flatMap((f) => (isTestSidePath(f.path) && f.head !== null ? [...declaredNames(f.path, f.head)] : []))); // sideAtHead: the run had the change's test side in place, so a helper declared there is no name the code before the change lacks
  for (const f of ofTests.size > 0 ? product : []) if (f.head !== null) for (const n of declaredNames(f.path, f.head)) ofTests.delete(n);
  const change = changeNames([...new Set([...cs.all.filter((n) => !ofTests.has(n.slice(n.lastIndexOf(".") + 1))), ...(cs.other?.names ?? [])])], [...product, ...(cs.other?.files ?? [])], task), at = new Map<string, string | null>();
  const read = (p: string): string | null => { if (!at.has(p)) { let t: string | null = null; if (!isAbsolute(p) && !p.split("/").includes("..")) { try { t = execFileSync("git", ["-C", ctx.repoDir, "show", `${head}:${p}`], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }); } catch { /* not in this commit */ } } at.set(p, t); } return at.get(p)!; };
  const heads = product.flatMap((f) => (f.head === null ? [] : [{ path: f.path, src: f.head }])), onBase = new Set(product.flatMap((f) => (f.base === null ? [] : [...declaredNames(f.path, f.base)])));
  const reaches: Reach = (text, test) => { const via = (names: string[]): boolean => proofReachOn() && reachesChanged(names, text, heads, onBase, test || undefined); return via(change.kept) ? change.kept.slice(0, 40).filter((k) => via([k])) : []; };
  const listed = new Map<string, boolean>();
  const isSecond = (path: string, name: string): boolean => { // a file loaded by its place (a route, a page) has others of its name beside it, and nothing names it
    const key = `${path}\0${name}`, had = listed.get(key); if (had !== undefined) return had;
    const grep = (word: string, at: string): string[] => { try { return execFileSync("git", ["-C", ctx.repoDir, "grep", "-l", "-w", "-F", "-e", word, at], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean).map((l) => l.slice(at.length + 1)).filter((p) => p !== path && !isTestSidePath(p) && (CODE_FILE_EXT.test(p) || OTHER_CODE_EXT.test(p))); } catch { return []; } };
    const token = moduleToken(path), file = path.slice(path.lastIndexOf("/") + 1), at = ctx.baseSha;
    const second = at !== undefined && !taskNames(task, token) && !task.includes(file) && grep(token, head).length === 0
      && grep(name, at).slice(0, 40).some((p) => { let t: string; try { t = execFileSync("git", ["-C", ctx.repoDir, "show", `${at}:${p}`], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }); } catch { return false; } return !p.endsWith(`/${file}`) && p !== file && declaresName(p, t, name); });
    listed.set(key, second);
    return second;
  };
  return { change, files: { read, isSecond, isTestSide: (p) => (isTestSidePath(p) || TEST_SUPPORT_PATH.test(p)) && !product.some((f) => f.path === p) }, reaches };
}
/** PROOF-TEST-SIDE (off by default, LOKI_E10_PROOF_TEST_SIDE=1 opts in): what the fail-then-pass base worktree gets beside the files that ran, so base and head differ only in the change's code.
 *  The test side is isTestSidePath or TEST_SUPPORT_PATH (conftest.py, fixtures/, mocks/, testing/ ...: a case module there is test data, so it never stays at base while
 *  its result line in tests/ is applied). Once the test side is non-empty the change's other non-code files go too (fixtures/cases.txt beside tests/results.txt). A changed
 *  code file in which the diff declares or modifies no symbol (`inert`: a new case in data/cases.py) goes always and never widens: such an edit may be data. It may
 *  also be code (K = 1 in config.py), so supportProof confirms every proof that rests on it with the inert files left at base. */
export function proofSupport(rawDiff: readonly string[], files: readonly string[], inert: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): SupportFile[] {
  const isSide = (p: string): boolean => isTestSidePath(p) || TEST_SUPPORT_PATH.test(p), wide = testSideSupport(rawDiff, files, isSide, env).length > 0;
  return testSideSupport(rawDiff, files, (p) => inert.has(p) || (wide && (isSide(p) || !CODE_FILE_EXT.test(p))), env);
}
/** PROOF-TEST-SIDE: the fail-then-pass base run over proofSupport. An inert file is data (its head bytes belong on base) or code (its base bytes do), and the diff cannot
 *  say which, so when the inert set changes the support list and the first run reads yes, a second run over proofSupport with no inert set confirms it: a file counts
 *  only when it fails by assertion under both. A split no-op (K = 2 to 1 in config.py, x * K to x * K * 2 in calc.py) reads yes on the first run alone, a false
 *  VERIFIED. This only withholds a proof. Cost: a real fix whose inert file only imports, re-exports or registers a name the fix adds fails to import on the first run,
 *  so it loses its proof (NOT PROVEN, never a false VERIFIED). */
export async function supportProof(run: (supportFiles: SupportFile[]) => Promise<MutationProof>, rawDiff: readonly string[], files: readonly string[], inert: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): Promise<MutationProof> {
  const support = proofSupport(rawDiff, files, inert, env), first = await run(support);
  const plain = proofSupport(rawDiff, files, new Set(), env), key = (l: SupportFile[]): string => l.map((x) => x.path).sort().join("\0");
  if (first.outcome !== "yes" || key(support) === key(plain)) return first;
  const second = await run(plain), both = (first.failed ?? []).filter((f) => second.outcome === "yes" && (second.failed ?? []).includes(f));
  if (both.length === (first.failed ?? []).length) return first;
  const atBase = support.filter((x) => !plain.some((y) => y.path === x.path)).map((x) => x.path).join(", ");
  return { ...first, failed: both, line: `${first.line}; with ${atBase} at base: ${second.line}` };
}
/** The fail-then-pass base runner. Every file it runs already passed on the head under this same interpreter, so a base assertion failure under it is a like-for-like difference: trustSystem is on even when the repo declares a Python environment (4 of 4 more-itertools runs read inconclusive without it). */
/** PROOF-PROJECT-API (LOKI_E10_PROOF_PROJECT_API, default on, =0 opts out): the fail-then-pass proof runs each test with the real repo's Project Model. RealBaseTestRunner
 *  otherwise reads the model from the temporary base worktree, which has no .loki/, so in a multi-package repo a frontend vitest file ran from the repo root
 *  (no vitest there) and the proof read "inconclusive (the Wall command did not execute to a result)". Package roots are repo-relative, so they hold in the worktree. */
export const proofProjectApiOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_PROJECT_API"] ?? "").trim());
export const baseProofRunner = (ms: number, reported: ReportedErrors = { observed: [], wanted: [] }, repoDir?: string, diff?: DiffRunner): RealBaseTestRunner => new RealBaseTestRunner(repoDir && proofProjectApiOn() ? loadProjectApi(repoDir) : undefined, ms, PROOF_RUN_ENV, true, reported, diff); // PROOF-PROJECT-API: the Project Model of the real repo (the base worktree has no .loki/), so a package's test runs in its package dir; // reported: the errors the issue quotes (reportedErrors), a base failure raising exactly one counts like an assertion
/** #890: the base commit's code files with a stand-in for every name the change adds to them (util/base_stubs.ts). */
export const addedStubs = (files: readonly ChangedFile[]): Stub[] => stubsFor(files.flatMap((f) => (f.head === null ? [] : [{ path: f.path, base: f.base, head: f.head }])));
/** The two runs that tell what a check looks at (util/mutation_proof.ts `looks`, `madeUp`): the base commit's code made to look like the change, the change's own new
 *  files that are no code with it, and the change without what it made up beside itself. A change of comments alone, or of no code, has only its text to show. */
export function lookRuns(ctx: Pick<RunContext, "repoDir">, cs: { all: readonly string[]; files: readonly ChangedFile[]; other?: OtherCode; commentsOnly?: boolean }, rawDiff: readonly string[], head: string, task: string): { stubs: Stub[]; looks?: true; madeUp?: { path: string; text: string }[] } {
  const code = [...cs.files, ...(cs.other?.files ?? [])].filter((f) => f.head !== null && !isTestSidePath(f.path));
  if (code.length === 0 || cs.commentsOnly) return { stubs: addedStubs(cs.files) };
  const plainNew = rawDiff.filter((f, i) => i % 2 === 1 && /^:0{6} 100\d{3} .* A$/.test(rawDiff[i - 1]!.trim()) && !isTestFile(f) && !isTestSidePath(f) && !code.some((c) => c.path === f)).flatMap((path) => { try { return [{ path, text: execFileSync("git", ["-C", ctx.repoDir, "show", `${head}:${path}`], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }), names: [] }]; } catch { return []; } }).filter((f) => !f.text.includes("\0"));
  const change = changeNames(cs.all, code, task), tests = rawDiff.filter((f, i) => i % 2 === 1 && (isTestFile(f) || isTestSidePath(f)) && existsSync(join(ctx.repoDir, f))).map((f) => { try { return readFileSync(join(ctx.repoDir, f), "utf8"); } catch { return ""; } }).join("\n");
  return { stubs: [...lookAlikes(code), ...plainNew], looks: true, madeUp: withoutMadeUp(code, change.invented, (n) => saysName(change.task, n), (n) => new RegExp(`(?<![\\w$])${escapeRegex(n)}(?![\\w$])`).test(tests)) };
}
/** The receipt's words for why each of the change's tests did or did not count as a fail-before. */
export const failBeforeWords = (l: readonly FailBefore[]): string => l.map((f) => `${f.test}: ${f.class}${f.with_stubs === undefined ? "" : f.with_stubs === "stub run not supported" ? `, ${f.with_stubs}` : `, with stand-ins for the added names: ${f.with_stubs}`}`).join("; ");
/** #873: the changed lines that the failing cases of the test file `f` run on the change, measured in one more run of them. */
async function linesRunBy(ctx: RunContext, vraw: readonly Obj[], rawDiff: readonly string[], head: string, f: string, cases: readonly string[]): Promise<LinesRan> {
  const name = vraw.map((c) => String(c.name ?? "")).find((n) => n.endsWith(`:${f}`));
  const runner = name?.slice(0, name.indexOf(":")) as RunnerName | undefined;
  const code = codeFilesOf(rawDiff);
  if (!runner || code.length === 0) return { lines: [], why: "" };
  const d = await safeGitRun(ctx.repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ctx.baseSha, head, "--", ...code], { timeoutMs: 20000 });
  const served = servedLikeCheck(ctx.repoDir, ctx.runDir)(f);
  const run: CoverageRun = served ?? ((c) => spawnCollect(c.cmd, c.args, { cwd: c.cwd, env: { ...plainTestEnv(), ...c.env }, timeoutMs: c.ms }));
  return changedLinesRan({ repoDir: ctx.repoDir, runner, test: f, cases, changed: addedLinesOf(d.stdout), command: commandFor({ runner, path: f }, ctx.repoDir, loadProjectApi(ctx.repoDir)), run, ms: 60_000 });
}
interface OwnTests { ok: boolean; line: string; files: string[]; candidates: Candidate[]; before?: ProofBefore[]; fail_before?: FailBefore[] }
const HELD_WHY = "the lines a case runs are measured for its first few only", MEASURED_CASES = 4;
/** The change's own tests on the base commit: one check per failing case, each with the statement it failed on (util/proof_facts.ts). Nothing here decides: util/label_gate.ts does. */
export async function failThenPass(ctx: RunContext, vraw: Obj[], pctx: ProvenanceCtx, head: string, cs: { all: string[]; files: ChangedFile[]; inert: ReadonlySet<string>; other?: OtherCode }, task: string, rewritten: ReadonlySet<string> = new Set(), rawDiff: readonly string[] = []): Promise<OwnTests> {
  const files = [...new Set(vraw.filter((c) => isExecutedProof(c as { result?: unknown; n?: unknown }) && checkProvenance(String(c.name ?? ""), pctx) === "agent_authored").map((c) => String(c.name).slice(String(c.name).indexOf(":") + 1)))];
  if (files.length === 0) return { ok: false, line: "", files: [], candidates: [] };
  // Keep the author even when a new integration test demonstrates the repair.
  const crate = files.every((f) => pctx.addedFiles.includes(f) && vraw.some((c) => c.name === "cargo:" + f)) &&
    cargoComparison(ctx.repoDir, head, rawDiff) ? buildTestMap(ctx.repoDir, { cargoProof: true }) : null;
  const cargo = !!crate && files.every((f) => crate.tests.some((t) => t.runner === "cargo" && t.path === f));
  const contrast = lookRuns(ctx, cs, rawDiff, head, task), prior: CaseBook = new Map(), current: CaseBook = new Map();
  const prove = (supportFiles: SupportFile[]): Promise<MutationProof> => mutationProof({ repoDir: ctx.repoDir, baseSha: ctx.baseSha, runDir: ctx.runDir, wallFiles: files.map((path) => ({ path })), checks: vraw as { name: string }[], runner: (ms: number) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir, cargo ? { oldCargo: true, cases: prior } : undefined),
    headRunner: cargo ? (ms) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir, { cases: current }) : undefined, headSha: head, requireAssertion: true, baseMustPass: files.filter((f) => pctx.modifiedFiles?.includes(f)),
    supportFiles, ...contrast, served: servedLikeCheck(ctx.repoDir, ctx.runDir) });
  const mp = await supportProof(prove, rawDiff, files, cs.inert), side = mp.outcome === "yes" && !proofTestSideOn() ? sharedTestSide(rawDiff, files) : [], shared = side.length > 0 ? await prove(side) : null, byShared = (f: string): boolean => shared !== null && shared.runs?.[f] === undefined; // byShared: with the helpers and data the change wrote for its tests in place, the file was not seen to fail without the change's code, so they may be what made it pass // PROOF-TEST-SIDE: the change's other test-side paths (data files, deletions, conftest.py, fixtures/), with any of them its other non-code files, and its code files with no changed symbol (confirmed with those at base), so base and head differ only in the change's code
  const facts = changeFacts(ctx, cs, task, head), { change } = facts, all = testCandidates({ mp, tests: testsOf(vraw, files), reading: "own-test", author: "change", ...facts });
  for (const c of all) if (c.before === "assertion") {
    if (byShared(c.test)) c.before = "pass";
    else if (cargo) {
      const run = mp.runs?.[c.test];
      if (!run?.exactHead || !mp.fail_before?.some((f) => f.test === c.test && f.class === "assertion" && f.counted) ||
          !casePassed(prior, current, c.test, c.name, c.standin === "assertion", !!run.there && !!contrast.madeUp?.length)) c.after = "case unconfirmed";
    }
  }
  // COVERAGE (#873): a case that names nothing of the change is about it only when it runs a changed line that was asked for (util/test_coverage.ts). Measured one case at a time, so a line is never another case's.
  const why = new Map<string, string>();
  if (proofReachOn() && !all.some((c) => showsNot(c) === "")) for (const [k, c] of all.filter((x) => x.before === "assertion" && x.statement && x.rests_on && x.rests_on.kept.length + x.rests_on.invented.length === 0 && !rewritten.has(x.test)).entries()) {
    if (k >= MEASURED_CASES) { why.set(c.test, why.get(c.test) ?? HELD_WHY); break; }
    const ran = await linesRunBy(ctx, vraw, rawDiff, head, c.test, [mp.ids?.[c.test]?.find((id) => id === c.name || id.endsWith(c.name)) ?? c.name]);
    c.kept_lines_ran = keptLines(ran.lines, change).slice(0, 20);
    if (c.kept_lines_ran.length > 0) break;
    why.set(c.test, ran.why || "it runs only lines of names the change made up");
  }
  const standing = all.filter((c) => showsNot(c) === ""), counted = [...new Set(standing.map((c) => c.test))], proofFiles = counted.filter((f) => !rewritten.has(f)); // E4: a test file whose pinned assertion was rewritten fails on the base, which shows the pin was real, but it is never the proof itself
  for (const f of mp.failed ?? []) ctx.emit("proof.relevance", "seal", { file: f, counts: counted.includes(f), cases: all.filter((c) => c.test === f).length, standing: standing.filter((c) => c.test === f).length, ...(why.has(f) ? { why: why.get(f) } : {}) });
  const first = all.find((c) => (mp.failed ?? []).includes(c.test)), silent = (mp.failed ?? []).filter((f) => all.filter((c) => c.test === f).every((c) => c.rests_on !== null && c.rests_on.kept.length + c.rests_on.invented.length === 0));
  const not = mp.outcome !== "yes" || proofFiles.length > 0 ? "" : counted.length > 0 ? `; not counted: a rewritten pinned assertion is never the proof itself` : silent.length > 0 ? `; not counted: no failing test names or reaches a symbol this change declares or modifies (${silent.map((f) => `${f}${why.has(f) ? `: ${why.get(f)}` : ""}`).join(", ")})` : first ? `; not counted: ${first.id}: ${showsNot(first)}` : `; not counted: no test failed there by an assertion (a build, import or crash error on the base is not read as the change's behavior)${mp.fail_before?.length ? ` (${failBeforeWords(mp.fail_before)})` : ""}`; // RECALL-LINE: the receipt said "yes" and held the label with no reason
  const byLines = standing.filter((c) => (c.kept_lines_ran ?? []).length > 0).map((c) => `${c.test} runs ${c.kept_lines_ran!.slice(0, 3).join(", ")}`), before = (mp.before ?? []).filter((b) => proofFiles.includes(b.file)); // AWE-2: output lines only for the files that are the proof
  return { ok: proofFiles.length > 0, line: `${counted.length > 0 ? `${mp.line} (${counted.join(", ")})` : mp.line}${byLines.length ? `; it names nothing of the change, and counts by the changed lines it ran: ${byLines.join("; ")}` : ""}${not}`, files: counted, candidates: plain(all.filter((c) => !rewritten.has(c.test))), ...(before.length ? { before } : {}), ...(mp.fail_before?.length ? { fail_before: mp.fail_before.map((f) => ({ ...f, counted: f.counted && proofFiles.includes(f.test) })) } : {}) };
}
/** The code and data the change's tests share (a base class, a helper, a fixture) as the change leaves them: every changed test-side path but `tests`; [] when only test files changed. */
function sharedTestSide(rawDiff: readonly string[], tests: readonly string[]): SupportFile[] {
  const side = testSideSupport(rawDiff, tests, (p) => isTestSidePath(p) || TEST_SUPPORT_PATH.test(p), { LOKI_E10_PROOF_TEST_SIDE: "1" });
  return side.some((f) => !isTestFile(f.path)) ? side : [];
}
/** The recorded command's runner of each of these test files. */
const testsOf = (vraw: readonly Obj[], files: readonly string[]): { runner: string; path: string }[] => files.flatMap((path) => { const n = vraw.map((c) => String(c.name ?? "")).find((x) => x.endsWith(`:${path}`)); return n === undefined ? [] : [{ runner: n.slice(0, n.indexOf(":")), path }]; });
const plain = (cs: readonly (Candidate & { test: string; name: string })[]): Candidate[] => cs.map(({ test: _t, name: _n, ...c }) => c);
const OLD_TESTS = 8;
type DirectChecks = { failed: string[]; existing: string[]; missing: string[]; unconfirmed: string[]; remaining: number };
export interface ChangeSearch { existing: number; considered: number; changed: number; changed_considered: number; prior_unconfirmed?: string[]; direct?: DirectChecks }
interface DiscoverTests { cases: CaseBook; vitestConfig?: string; files: TestRef[]; required: number; missing: Set<string>; run: (files: TestRef[]) => Obj[]; report?: (count: number) => void }

const safeTestPath = (path: string) => maskOutbound(path).replace(/[\x00-\x1f]/g, " ").slice(0, 240);
const sameCase = (r: { id: string; at: string }, q: { id: string; at: string }) => r.id === q.id && r.at === q.at;

// Keep the negative comparison separate from proof. A passing example cannot
// cancel an unchanged assertion which passed at the base and now fails.
function nodeFailures(dir: string, path: string, output: string): Map<string, number> {
  const lines = new Map<string, number>();
  for (const f of failingCases("node", output)) {
    const at = tapStack(f.text)[0];
    if (f.id && f.cls === "assertion" && at && resolve(dir, at.path) === join(dir, path))
      lines.set(f.id, lines.has(f.id) ? 0 : at.line);
  }
  return lines;
}
async function directChecks(ctx: RunContext, head: string, red: Map<string, Map<string, number>>, after: CaseBook, remaining: number, until: number): Promise<DirectChecks> {
  const result: DirectChecks = { failed: [], existing: [], missing: [], unconfirmed: [], remaining };
  const base: CaseBook = new Map(), old = new Map<string, Map<string, number>>();
  const files = [...red.keys()].map((path) => ({ path }));
  if (files.length && performance.now() < until) await mutationProof({
    repoDir: ctx.repoDir, runDir: ctx.runDir, baseSha: ctx.baseSha, headSha: head, wallFiles: files,
    checks: files.map((f) => ({ name: "node:" + f.path })), remainingMs: () => Math.floor(until - performance.now()),
    runner: ms => ({ run(dir, tests) {
      const path = tests[0]?.path;
      if (!path || tests.length !== 1 || !plainNode(dir, path, ctx.repoDir)) return { pass: 0, fail: 0, not_run: 1 };
      const runner = baseProofRunner(ms, undefined, ctx.repoDir, { cases: base });
      const x = runner.run(dir, [{ runner: "node", path }]);
      if (x.fail) old.set(path, nodeFailures(dir, path, runner.lastOut[path] ?? ""));
      return x;
    } }),
  });
  for (const [path, lines] of red) {
    const ids = [...lines.keys()], prior = base.get(path), current = after.get(path);
    // Permanently skipped tests never supplied a positive or negative claim.
    if (!ids.length && prior?.length === 1 && current?.length === 1 && prior[0]!.length && prior[0]!.length === current[0]!.length &&
        prior[0]!.every((r) => r.status === "skipped" && current[0]!.some((q) => q.status === "skipped" && sameCase(r, q)))) continue;
    const matched = (id: string) => {
      const a = prior?.[0]?.filter((r) => r.id === id), b = current?.[0]?.filter((r) => r.id === id);
      return prior?.length === 1 && current?.length === 1 && a?.length === 1 && b?.length === 1 &&
        a[0]!.at === b[0]!.at && a[0]!.status === "failed" && b[0]!.status === "failed" &&
        lines.get(id)! > 0 && old.get(path)?.get(id) === lines.get(id);
    };
    const status = ids.some((id) => lines.get(id)! > 0 && casePassed(after, base, path, id, false, false)) ? "failed"
      : ids.length && ids.every(matched) && current?.[0]?.every((q) => q.status !== "failed" || lines.has(q.id)) ? "existing" : "unconfirmed";
    // A repeated failure can share a file with an active check the change
    // stopped running. Keep both observations.
    if (status === "existing" && prior?.[0]?.some((r) => r.id && r.status !== "skipped" &&
        !current?.[0]?.some((q) => sameCase(r, q) && q.status !== "skipped"))) result.missing.push(safeTestPath(path));
    result[status].push(safeTestPath(path));
  }
  return result;
}
// Never expand the search or add a base invocation through a package script,
// project-specific launcher or setup hook. Check each tree's actual command.
function plainNode(dir: string, path: string, repo: string): boolean {
  const { cmd, args, cwd } = commandFor({ path, runner: "node" }, dir, loadProjectApi(proofProjectApiOn() ? repo : dir));
  return cmd === "node" && args.length === 2 && args[0] === "--test" && args[1] === "./" + relative(cwd, join(dir, path)) &&
    resolve(cwd, args[1]) === join(dir, path) && !relative(dir, cwd).startsWith("..") && !relative(cwd, join(dir, path)).startsWith("..");
}
/** What the last rule asks of test files from outside the session that wrote the change: whether each asks more than the request's example, and, when one stands so, which branches of the change
 *  they do not enter, from one run of them on the change with a mark in each (null when a mark could not be put in or they do not pass so: not measured). */
async function measuredOutside(ctx: RunContext, vraw: Obj[], head: string, task: string, facts: Outside | null, cs: readonly Candidate[], tests: readonly { path: string }[], vitestConfig?: string, oldCargo = false): Promise<Candidate[]> {
  const whole = tests.map((t) => { try { return readFileSync(join(ctx.repoDir, t.path), "utf8"); } catch { return ""; } }), unasked = (facts?.named ?? []).filter((n) => !whole.some((t) => callsName(n, t)));
  const recorded = (p: string, text: string): boolean => { // a slice's recorded test (loki modernize): its inputs are in the file beside it, and count when that folder is, byte for byte, what stood there before the change
    const top = dirname(dirname(p)); if (basename(top) !== TESTS_DIR) return false;
    try { execFileSync("git", ["-C", ctx.repoDir, "diff", "--quiet", "--no-ext-diff", "--no-textconv", ctx.baseSha, "--", `:(literal)${top}`], { timeout: 20_000, stdio: "ignore" }); return recordedAsksMore(text, readFileSync(join(ctx.repoDir, dirname(p), "cases.jsonl"), "utf8"), task); } catch { return false; }
  };
  const read = cs.map((c): Candidate => { const p = tests.find((t) => c.id === t.path || c.id.startsWith(`${t.path} > `))?.path; let around = ""; try { around = p ? readFileSync(join(ctx.repoDir, p), "utf8") : ""; } catch { /* the statement alone is read */ } return { ...c, beyond: facts && p && recorded(p, around) ? "asks no example" : facts ? beyondByText(facts.stated, c.statement?.text ?? "", around, facts.prose) : "not known", unentered: null, ...(facts ? { unasked } : {}) }; });
  if (!facts || tests.length === 0 || !read.some((c) => whyNot(c) === "")) return read;
  const dir = mkdtempSync(join(tmpdir(), "loki-branches-")), log = join(dir, "entered");
  try {
    const m = await markBranches(facts.marked.files, log); if (m.unread.length + facts.marked.unread.length > 0) return read.map((c) => ({ ...c, unread: [...m.unread, ...facts.marked.unread] }));
    const on = (overlay: { path: string; text: string }[], requireAssertion = false): Promise<MutationProof> => mutationProof({ requireAssertion, repoDir: ctx.repoDir, baseSha: head, runDir: ctx.runDir, wallFiles: tests.map(({ path }) => ({ path })), checks: vraw as { name: string }[], runner: (ms: number) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir, { vitestConfig, oldCargo }), served: servedLikeCheck(ctx.repoDir, ctx.runDir), overlay });
    const r = m.branches.length === 0 ? null : await on(m.texts), left = r === null ? [] : r.outcome === "no" ? unenteredOf(m.branches, log) : null;
    // a near neighbour of the change (base_stubs.ts neighboursOf) under which they pass too is one they do not tell from it, and so is one whose run gave no answer; Go or Rust that does not build is no program they could take for the change
    const alike: string[] = [], boundaries: BoundaryCheck[] = [];
    if (left !== null) for (const n of await neighboursOf(facts.marked.files)) {
      const limit = n.name.includes("limit");
      const x = await on([{ path: n.path, text: n.text }], limit || !!n.requireAssertion);
      // A runner crash can report a failure while no assertion failed.
      const witnessed = x.outcome === "yes" && (!n.requireAssertion || !!x.failed?.length);
      if (!witnessed && (n.requireAssertion || !(/\.(?:go|rs)$/.test(n.path) && x.line.includes(NO_RESULT)))) alike.push(n.name);
      if (limit) boundaries.push({ path: n.path, line: n.line, name: n.name, observation: x.outcome === "yes" ? x.failed?.[0] ?? null : null });
    }
    const obligations = await effectObligations(facts, async (files) => {
      const run = await on(files, true);
      return run.outcome === "yes" ? run.failed?.[0] ?? null : null;
    }, boundaries);
    return read.map((c) => ({ ...c, unentered: left, ...(obligations.length ? { obligations } : {}), ...(left === null ? {} : { alike: [...new Set(alike)] }) }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
function failuresAt(runner: string, path: string, line: number, output: string, marker?: string) {
  return failingCases(runner, output).filter(f => (runner === "node" ? tapStack(f.text, marker) : f.frames)
    .some(p => p.path.replace(/^\.\//, "") === path && p.line === line));
}
/** A negative control may only withhold credit after the original test
 * passed. Require the same named case, line and a fresh diagnostic. */
async function checkOnHead(ctx: RunContext, head: string, runner: string, path: string, probe: AssertionProbe,
  cases: CaseBook, until: number, vitestConfig?: string) {
  return mutationProof({ repoDir: ctx.repoDir, runDir: ctx.runDir, baseSha: head, headSha: head,
    wallFiles: [{ path }], checks: [{ name: runner + ":" + path }], probe,
    remainingMs: () => Math.floor(until - performance.now()),
    runner: ms => baseProofRunner(ms, undefined, ctx.repoDir, { cases, vitestConfig }) });
}
async function reached(ctx: RunContext, head: string, runner: string, path: string, line: number, probe: AssertionProbe,
  passed: CaseBook, until: number, vitestConfig?: string, expected?: string): Promise<boolean> {
  if (performance.now() + 1000 >= until) return false;
  const cases: CaseBook = new Map(), check = await checkOnHead(ctx, head, runner, path, probe, cases, until, vitestConfig);
  const at = failuresAt(runner, path, line, check.runs?.[path]?.first ?? "", probe.marker)
    .filter(f => expected === undefined || f.id === expected);
  return performance.now() < until && check.outcome === "yes" && at.length === 1 && at[0]!.text.includes(probe.marker) &&
    casePassed(cases, passed, path, at[0]!.id, false, false);
}
/** A new standalone target need not hide a regression in an untouched one.
 * Never extend this to edits, helpers, links or build configuration. */
function cargoComparison(repoDir: string, head: string, raw: readonly string[], checks?: Obj[]): boolean {
  const paths = raw.filter((p, i) => i % 2 === 1 && p !== ""), added = cargoTargets(paths);
  return !!added && added.every((path) => {
    if (!/^:000000 100644 .* A$/.test(raw[2 * paths.indexOf(path)]!.trim())) return false;
    if (checks && !checks.some((c) => rootCargoPassed(c, path))) return false;
    try {
      return directCargoCases(safeGit(repoDir, ["show", head + ":" + path], { maxBuffer: 200_000, timeout: 5000 })).length > 0;
    } catch { return false; }
  });
}
/** Tests that were there before the change and that it did not touch, on the base commit: one that failed there and passes now was red for what the change repairs. */
async function oldTests(ctx: RunContext, vraw: Obj[], pctx: ProvenanceCtx, head: string, cs: { all: string[]; files: ChangedFile[]; other?: OtherCode }, task: string, rawDiff: readonly string[], at?: string, discover?: DiscoverTests): Promise<Candidate[]> {
  const touched = new Set(rawDiff.filter((_, i) => i % 2 === 1)), wall = pctx.wallFiles ?? [];
  const fromChecks = (rows: Obj[]) => testsOf(rows, [...new Set(rows.filter((c) => isExecutedProof(c as { result?: unknown; n?: unknown }) && String(c.name).includes(":") && !String(c.name).startsWith("full suite")).map((c) => String(c.name).slice(String(c.name).indexOf(":") + 1)))].filter((f) => isTestFile(f) && !touched.has(f) && !wall.some((w) => w === f || w.endsWith(`/${f}`))));
  const cargo = !!discover || (vraw.some((c) => rootCargoPassed(c)) && cargoComparison(ctx.repoDir, head, rawDiff, vraw));
  const available = discover?.files ?? fromChecks(vraw).filter((t) => t.runner !== "cargo" || (cargo && vraw.some((c) => rootCargoPassed(c, t.path))));
  const found: Candidate[] = [];
  // Keep the original first group. Try another group only while proof is missing.
  // Bound both large suites and slow commands. Expiry never counts as evidence.
  const until = performance.now() + 60_000;
  let examined = 0;
  while (examined < Math.min(available.length, OLD_TESTS * 4)) {
    if (examined && (performance.now() >= until || (examined >= (discover?.required ?? 0) && proofStands(found).ok))) break;
    const batch = available.slice(examined, examined + OLD_TESTS);
    const checks = discover ? discover.run(discover.files.slice(examined, examined + batch.length)) : vraw;
    const tests = discover ? fromChecks(checks) : batch;
    examined += batch.length;
    if (!tests.length) continue;
    const before: CaseBook = new Map(), after: CaseBook = discover?.cases ?? new Map();
    const contrast = lookRuns(ctx, cs, rawDiff, head, task);
    const side = sharedTestSide(rawDiff, tests.map((t) => t.path)), run = (supportFiles: SupportFile[]): Promise<MutationProof> => mutationProof({ repoDir: ctx.repoDir, baseSha: ctx.baseSha, runDir: ctx.runDir, wallFiles: tests.map(({ path }) => ({ path })), checks: checks as { name: string }[], runner: (ms: number) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir, { oldCargo: cargo && !side.length, vitestConfig: discover?.vitestConfig, cases: !side.length ? before : undefined }),
      headRunner: !discover && !side.length ? (ms) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir, { cases: after }) : undefined,
      remainingMs: () => Math.floor(until - performance.now()), headSha: head, requireAssertion: true, ...contrast, served: servedLikeCheck(ctx.repoDir, ctx.runDir), supportFiles });
    // A change that touches what tests share wrote a part of every test that reads it: such a test runs without the change's code and with its shared side, and the change is its author. Where that side holds data, the test has to fail with the data of the base commit too.
    const mp = await run(side), both = side.some((f) => !CODE_FILE_EXT.test(f.path)) ? Object.keys((await run([])).runs ?? {}) : null;
    const facts = changeFacts(ctx, cs, task, head, side.length > 0);
    const candidates = testCandidates({ mp, tests: both === null ? tests : tests.filter((t) => both.includes(t.path)), ...(side.length > 0 ? { reading: "own-test", author: "change" } as const : { reading: "old-test", author: "old" } as const), ...facts });
    if (!side.length) for (const c of candidates) {
      if (c.after !== "pass" || (c.before !== "assertion" && c.before !== "missing name")) continue;
      const runner = tests.find((t) => t.path === c.test)?.runner ?? "", run = mp.runs?.[c.test];
      const separate = !!run?.there && (!!discover || !!contrast.madeUp?.length);
      const program = !discover && rawDiff.length === 2 && /^:000000 100755 .* A$/.test(rawDiff[0]!.trim()) &&
        recordedProgram(c.test, rawDiff[1]!, facts.files.read) ? rawDiff[1] : undefined;
      if (!reportsCases(runner)) c.after = "unsupported case";
      else if (!discover && !primaryTestIndependent(c.test, facts, touched, ctx.repoDir, ctx.baseSha, runner, program)) c.after = "inputs unconfirmed";
      else if ((!discover && !run?.exactHead) || !casePassed(before, after, c.test, c.name, c.standin === "assertion", separate)) c.after = "case unconfirmed";
      else {
        const line = c.statement?.line ?? 0, probe = assertionProbe(runner, facts.files.read(c.test), line);
        if (probe === "straight") continue;
        c.after = "case unconfirmed";
        if (!probe || !run || performance.now() + 1000 >= until) continue;
        const failedAt = (output: string) => failuresAt(runner, c.test, line, output).some(f => f.id === c.name);
        if (!failedAt(run.first) && !failedAt(run.stubbed ?? "")) continue;
        if (await reached(ctx, head, runner, c.test, line, probe, after, until, discover?.vitestConfig, c.name)) c.after = "pass";
      }
    }
    if (discover && !side.length) {
      for (const c of candidates)
        if (c.name && c.statement && c.before === "assertion" && c.after === "case unconfirmed" &&
            c.rests_on?.kept.some((name) => facts.change.modified.includes(name))) discover.missing.add(c.test);
      // A test file can still pass when a separate, formerly active case was
      // skipped or removed. Compare only the cases captured in these runs.
      for (const t of tests) if (t.runner === "node") {
        const active = before.get(t.path)?.[0]?.filter((r) => r.id && r.status === "passed");
        const now = after.get(t.path)?.[0];
        if (active?.some((r) => !now?.some((q) => sameCase(r, q) && q.status === "passed"))) discover.missing.add(t.path);
      }
    }
    const read = plain(candidates);
    // Keep Cargo's source-checked assertion reader for the same unchanged tests on each comparison.
    found.push(...(side.length > 0 ? read : await measuredOutside(ctx, checks, head, task, outsideOf(ctx.repoDir, ctx.baseSha, task, at), read, tests, discover?.vitestConfig, cargo)));
  }
  if (discover) discover.report?.(examined);
  else if (examined < available.length) ctx.emit("proof.search", "seal", { examined, available: available.length });
  return found;
}
const CHANGE_TESTS = 20;
/** Test changes can veto an approval, never earn one. Pair only unique
 *  byte-identical moves in the same directory. Reuse the single-file probe
 *  to run the original test against the change in a disposable checkout. */
function previousTests(raw: string[]) {
  const rows = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const path = raw[i + 1]!;
    if (!isTestFile(path)) continue;
    const [before, after, old, now, status] = raw[i]!.trim().split(" ");
    rows.push({ path, before, after, old, now, status });
  }
  const added = new Map<string, string | null>(), removed = new Set<string>();
  for (const r of rows) {
    if (r.status === "A" && /^100(?:644|755)$/.test(r.after ?? "") && r.now)
      added.set(r.now, added.has(r.now) ? null : r.path);
    if (r.status === "D" && r.old) {
      if (removed.has(r.old)) added.set(r.old, null);
      removed.add(r.old);
    }
  }
  return rows.filter(r => r.status !== "A").map(r => {
    const to = r.status === "D" && r.old ? added.get(r.old) : r.status === "M" && /^100(?:644|755)$/.test(r.after ?? "") ? r.path : null;
    return { path: r.path, target: to && dirname(to) === dirname(r.path) && /^:100(?:644|755)$/.test(r.before ?? "") ? to : null };
  });
}
async function unconfirmedEdits(ctx: RunContext, head: string, edits: ReturnType<typeof previousTests>, mine: TestRef[], ran: CaseBook,
  independent: (path: string, text: string) => boolean, until: number, vitestConfig?: string): Promise<string[]> {
  const failures: string[] = [];
  const active = (book: CaseBook, path: string) => {
    const records = book.get(path), list = records?.[0];
    if (records?.length !== 1 || !list?.length || list.some(r => !r.id || r.status !== "passed")) return null;
    const cases = new Map(list.map(r => [r.id, r]));
    return cases.size === list.length ? cases : null;
  };
  const blob = (sha: string, path: string) => safeGit(ctx.repoDir, ["show", sha + ":" + path], { maxBuffer: 200_000, timeout: 5000 });
  for (const { path, target } of edits) {
    if (failures.length >= CHANGE_TESTS) break;
    const t = mine.find(x => x.path === target), current = target && active(ran, target);
    const confirm = async () => {
      if (!t || !current || !reportsCases(t.runner) || performance.now() + 1000 >= until ||
          (t.runner === "node" && !plainNode(ctx.repoDir, t.path, ctx.repoDir))) return false;
      const text = blob(ctx.baseSha, path), source = blob(head, t.path);
      if (!text || /[\0\uFFFD]/.test(text + source) || !independent(path, text) ||
          (path !== t.path ? text !== source : testFileWeakened(ctx.repoDir, ctx.baseSha, head, path, "M"))) return false;
      const lines = priorAssertionLines(t.runner, text);
      if (!lines) return false;
      const original: CaseBook = new Map();
      const check = await checkOnHead(ctx, head, t.runner, t.path, { source, text, marker: "" }, original, until, vitestConfig);
      const prior = active(original, t.path);
      if (check.outcome !== "no" || performance.now() >= until || !prior ||
          [...prior.values()].some(r => !current.has(r.id) || (path !== t.path && !sameCase(r, current.get(r.id)!)))) return false;
      for (const line of lines) {
        const probe = assertionProbe(t.runner, text, line);
        if (probe === "straight") continue;
        if (!probe || !await reached(ctx, head, t.runner, t.path, line, { ...probe, source }, original, until, vitestConfig)) return false;
      }
      return true;
    };
    if (!await confirm().catch(() => false)) failures.push(safeTestPath(path));
  }
  return failures;
}

/** The checks of a change that no run of this engine made (`loki verify <base>`): each test file the change adds or edits, then the tests that were there and read
 *  the changed code, run on the change and on the code before it. Both hand in what the last rule reads (util/label_gate.ts); the first that stands ends it. */
export async function changeChecks(repoDir: string, baseSha: string, head: string, runDir: string, report?: (scope: ChangeSearch) => void, passedRunner?: string): Promise<Candidate[]> {
  const ctx = { repoDir, baseSha, runDir, emit: () => {} } as unknown as RunContext; // the readers below take these four of it
  const listing = await safeGitRun(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", baseSha, head], { timeoutMs: 20000 });
  if (listing.exitCode !== 0 || !listing.stdout.endsWith("\0")) return [];
  const rawDiff = listing.stdout.split("\0"), at = (st: string): string[] => rawDiff.filter((f, i) => i % 2 === 1 && f && rawDiff[i - 1]!.trim().split(" ").pop() === st);
  const added = at("A"), modified = at("M"), cs = await codeSymbols(ctx, rawDiff, head), paths = rawDiff.filter((f, i) => i % 2 === 1 && f);
  const map = buildTestMap(repoDir, { cargoProof: passedRunner === "cargo-test" && cargoComparison(repoDir, head, rawDiff) });
  const runner = passedRunner?.replace(/-test$/, "");
  const refs = impactedRefs(map, paths).filter((t) => !runner || t.runner === runner);
  const edits = passedRunner ? previousTests(rawDiff) : [], priority = new Set(edits.map(e => e.target));
  const touched = new Set([...added, ...modified]), changed = refs.filter((r) => touched.has(r.path));
  if (priority.size) changed.sort((a, b) => Number(priority.has(b.path)) - Number(priority.has(a.path)));
  const mine = changed.slice(0, CHANGE_TESTS);
  const { vitestConfig, globals } = diffTestConfig(repoDir, baseSha, paths, refs.length ? passedRunner : undefined, refs);
  const facts = changeFacts(ctx, cs, "", head);
  const independent = (t: TestRef) => !passedRunner || oldTestIndependent(t.path, facts, globals, paths);
  const old = refs.filter((r) => !touched.has(r.path)), pctx: ProvenanceCtx = { addedFiles: added, modifiedFiles: modified, wallFiles: [] };
  const importsChange = (path: string) => (map.jsImports?.[path] ?? map.pyImports?.[path])?.files.some((p) => touched.has(p) && !isTestSidePath(p));
  const exact = runner === "node" ? old.filter((r) => importsChange(r.path)) : [];
  const limit = OLD_TESTS * 4, overflow = Math.max(0, exact.length - limit);
  const direct = new Set(exact.slice(0, limit).filter((r) => plainNode(repoDir, r.path, repoDir)).map((r) => r.path));
  // Exact imports first. A basename match is useful for discovery, never a
  // reason to hold an otherwise valid change for a different package.
  if (direct.size) old.sort((a, b) => Number(direct.has(b.path)) - Number(direct.has(a.path)));
  const missing = new Set<string>(), cases: CaseBook = new Map(), red = new Map<string, Map<string, number>>();
  const edited: CaseBook = new Map(), until = performance.now() + 60_000;
  const onHead = (l: typeof refs, book?: CaseBook): Obj[] => l.map((r) => {
    const capture = book === edited && !priority.has(r.path) ? undefined : book;
    const ms = capture ? Math.floor(until - performance.now()) : 60_000;
    if (ms < 1000) {
      if (direct.has(r.path)) red.set(r.path, new Map());
      return { name: r.runner + ":" + r.path, result: "not run", n: 0 };
    }
    const reader = baseProofRunner(ms, undefined, repoDir, { vitestConfig, cases: capture });
    const x = reader.run(repoDir, [r]);
    if (capture === edited && (!x.pass || x.fail || x.not_run || reader.lastClass[r.path])) edited.delete(r.path);
    if (capture && direct.has(r.path) && (!x.pass || x.fail || reader.lastClass[r.path] || !capture.get(r.path)?.[0]?.some((c) => c.status === "passed"))) {
      red.set(r.path, nodeFailures(repoDir, r.path, reader.lastOut[r.path] ?? ""));
      return { name: r.runner + ":" + r.path, result: "fail", n: x.pass + x.fail };
    }
    return { name: `${r.runner}:${r.path}`, result: x.pass > 0 && x.fail === 0 ? "pass" : "fail", n: x.pass + x.fail };
  });
  const own = (await failThenPass(ctx, onHead(mine, edited), pctx, head, cs, "", new Set(), rawDiff)).candidates;
  const scope: ChangeSearch = { existing: old.length, considered: 0, changed: changed.length, changed_considered: mine.length };
  if (direct.size || !proofStands(own).ok) own.push(...await oldTests(ctx, [], pctx, head, cs, "", rawDiff, head, {
    files: old, required: direct.size, missing, run: (files) => onHead(files.filter(independent), cases), report: (n) => { scope.considered = n; }, vitestConfig, cases,
  }));
  // A weaker passing example cannot discharge a separate, previously failing
  // comparison if the same named check no longer demonstrably runs.
  const lost = proofStands(own).ok ? [...missing].filter(importsChange) : [];
  if (red.size || scope.considered < direct.size || overflow || lost.length) {
    scope.direct = await directChecks(ctx, head, red, cases, overflow + Math.max(0, direct.size - scope.considered), until);
    scope.direct.missing.push(...lost.map(safeTestPath));
  }
  if (edits.length && proofStands(own).ok) {
    const prior = (path: string, text: string) => oldTestIndependent(path, {
      change: facts.change, files: { ...facts.files, read: p => p === path ? text : facts.files.read(p) },
    }, globals, paths);
    const unresolved = await unconfirmedEdits(ctx, head, edits, mine, edited, prior, until, vitestConfig);
    if (unresolved.length) scope.prior_unconfirmed = unresolved;
  }
  report?.(scope);
  return own;
}
/** #769: which test files a round of work on a finding changed that fail, on an assertion, on the code as it was before that round (`from`) and passed in the last
 *  verify, on the code after it (`head`). [] when none does or it could not be measured. */
export async function shownByRound(ctx: RunContext, from: string, head: string): Promise<string[]> {
  const verify = ctx.outputs().verify, checks = (Array.isArray(verify?.checks) ? verify.checks : []) as { name: string; result?: unknown; n?: unknown }[];
  const changed = (await safeGitRun(ctx.repoDir, ["diff", "--name-only", "--diff-filter=AM", from, head, "--", ".", ":(exclude).loki"], { timeoutMs: 20000 }).catch(() => null))?.stdout.split("\n").filter((f) => f && isTestFile(f)) ?? [];
  const passed = changed.filter((f) => checks.some((c) => c.name.endsWith(`:${f}`) && isExecutedProof(c)));
  if (passed.length === 0) return [];
  const task = loadTaskText(ctx, String(ctx.outputs().intake?.task ?? ""));
  const mp = await mutationProof({ repoDir: ctx.repoDir, baseSha: from, runDir: ctx.runDir, wallFiles: passed.map((path) => ({ path })), checks, runner: (ms: number) => baseProofRunner(ms, reportedErrors(task), ctx.repoDir), headSha: head, requireAssertion: true, served: servedLikeCheck(ctx.repoDir, ctx.runDir) });
  return mp.outcome === "yes" ? mp.failed ?? [] : [];
}
/** #841: the proof Loki counted was written by an independent prover session (implement proof_author status "script", THIN-WRAP), not by the session that
 *  wrote the code. A script reused from an earlier attempt (reused_from) counts only when that attempt recorded that such a session wrote it (outside). Pure. */
export const proverWroteProof = (implement: Obj | undefined): boolean => { const pa = implement?.proof_author as { status?: unknown; reused_from?: unknown; outside?: unknown } | undefined; return pa?.status === "script" && (pa.reused_from === undefined || pa.outside === true); };
export const UNEXERCISED_PUBLIC = "no agent-independent passing test calls these added public functions";
/** The two symbol rules, from one read of the diff and the passing checks.
 *  lean (FC-LEAN-VERIFIED-WITHOUT-CHANGED-SYMBOL): with no Wall file that ran, the changed code is exercised only if a passing test source names a symbol the diff declares or modifies; the unreferenced symbols, or [].
 *  pub (HONEST-VERIFIED-2): every public function the run ADDS (util/check_result.ts addedPublicFunctions) must be named, directly or through a covered caller, by an agent-independent passing test: a Wall file that passed, a test file the run did not touch (a full-suite pass that counted tests contributes every untouched test file), Tests the implementer wrote or edited never clear it. Off by default; LOKI_E10_PUBLIC_GAP=1 turns it on.
 *  Both are [] for an external run (its own rule) and an already-satisfied claim. */
const CALLER_SCAN = 3000, CALLER_MAX_BYTES = 200_000;
async function symbolGaps(ctx: RunContext, o: Partial<Record<StageName, Obj>>, rawDiff: string[], head: string, vraw: Obj[], wallOff: { pctx: ProvenanceCtx; ftp: () => Promise<boolean>; proved?: string[] } | null = null): Promise<{ lean: string[]; pub: string[] }> {
  const none = { lean: [], pub: [] };
  if (externalRun(o) || o.intake?.already_satisfied === true || o.implement?.exit === "already_done") return none;
  const touched = new Set<string>(), code: string[] = [], added: string[] = [];
  for (let i = 0; i + 1 < rawDiff.length; i += 2) { const st = rawDiff[i]!.trim().split(" ").pop() ?? "", f = rawDiff[i + 1]!; touched.add(f); if (st !== "D" && (CODE_FILE_EXT.test(f) || API_FILE_EXT.test(f)) && !isTestFile(f)) code.push(f); if (st === "A") added.push(f); }
  if (code.length === 0) return none;
  const read = (p: string): string => { try { return readFileSync(join(ctx.repoDir, p), "utf8"); } catch { return ""; } };
  const executed = vraw.filter((c) => isExecutedProof(c as { result?: unknown; n?: unknown })), testOf = (c: Obj): string | null => { const n = String(c.name ?? ""), p = n.slice(n.indexOf(":") + 1); return n.includes(":") && !n.startsWith("full suite:") && isTestFile(p) ? p : null; };
  const allSources = (wallOff ? executed.filter((c) => checkProvenance(String(c.name ?? ""), wallOff.pctx) !== "agent_authored") : executed).map(testOf).filter((p): p is string => p !== null).map(read); // Wall off: a test the run wrote or edited names the symbol trivially, so it counts only through the fail-then-pass proof below
  const ranWall = Array.isArray(o.wall?.files) && o.wall.files.length > 0, leanFiles = code.filter((f) => CODE_FILE_EXT.test(f));
  let lean: string[] = [];
  if (!ranWall && leanFiles.length) { const d = await safeGitRun(ctx.repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ctx.baseSha, head, "--", ...leanFiles], { timeoutMs: 20000 }); lean = d.exitCode !== 0 ? ["not read, git could not show the change"] : symbolGap(changedSymbols(d.stdout, read), allSources); if (lean.length > 0 && wallOff && await wallOff.ftp()) { wallOff.proved = lean; lean = []; } } // OWN-PROOF (G3): beside the change's own fail-before, pass-after proof the gap is a disclosed note (wallOff.proved), never a hold
  if (process.env["LOKI_E10_PUBLIC_GAP"] !== "1") return { lean, pub: [] }; // off by default: the span lines of a file with multi-line docstrings or template literals shift against the stripped text (follow-up task)
  const files = code.filter((f) => API_FILE_EXT.test(f)).map((path) => ({ path, src: read(path) }));
  const fns: string[] = [];
  for (const f of files) { const base = added.includes(f.path) ? "" : (await safeGitRun(ctx.repoDir, ["show", `${ctx.baseSha}:${f.path}`], { timeoutMs: 20000 })); const b = typeof base === "string" ? base : base.exitCode === 0 ? base.stdout : null; if (b !== null) fns.push(...addedPublicFunctions(f.path, f.src, b)); }
  if (fns.length === 0) return { lean, pub: [] };
  const wall = new Set(((o.wall?.files as { path: string }[] | undefined) ?? []).map((f) => (isAbsolute(f.path) ? relative(ctx.repoDir, f.path) : f.path)));
  const paths = new Set(executed.map(testOf).filter((p): p is string => p !== null && (wall.has(p) || !touched.has(p))));
  const ls = await safeGitRun(ctx.repoDir, ["ls-files", "-z"], { timeoutMs: 20000 }), tracked = ls.exitCode === 0 ? ls.stdout.split("\0").filter((t) => t && !touched.has(t)) : [];
  if (executed.some((c) => String(c.name ?? "").startsWith("full suite:"))) for (const t of tracked) if (isTestFile(t)) paths.add(t);
  const texts = [...paths].map(read), idents = texts.map((t) => identifierSet(t)), imports = texts.map((t) => identifierSet(t, true)), named = new Set(fns.filter((f) => idents.some((st) => st.has(f))));
  const pending = [...new Set(fns)].filter((f) => !named.has(f));
  if (pending.length === 0) return { lean, pub: [] };
  // Untouched callers of the changed files (bounded: CALLER_SCAN files of at most CALLER_MAX_BYTES each), so coverage through code the run did not edit counts.
  const candidates = tracked.filter((t) => !notApiFile(t)).slice(0, CALLER_SCAN).map((path) => ({ path, src: read(path) })).filter((f) => f.src.length <= CALLER_MAX_BYTES && !notApiFile(f.path, f.src));
  // A function of a changed file is seeded by a test naming it; a function of an untouched caller only by a test that also names its module (a test calling subprocess.run( does not exercise an unrelated run() elsewhere).
  const changedPaths = new Set(files.map((f) => f.path)), seed = (name: string, path: string): boolean => idents.some((st, i) => st.has(name) && (changedPaths.has(path) || imports[i]!.has(moduleToken(path))));
  return { lean, pub: exercisedViaCallers(pending, seed, [...files, ...callerFiles(files, candidates)]) };
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);

/** sha256 over the canonical receipt with `verification` AND `receipt_sha256` removed (the hash cannot contain itself). */
export function receiptSha256(r: Omit<Receipt, "receipt_sha256" | "verification"> & Partial<Receipt>): string {
  const { verification: _v, receipt_sha256: _h, ...body } = r;
  return sha256(canonicalJson(body));
}

export { canonicalJson, kidOf, loadSigningKey, signReceipt }; // moved to util/receipt_signer.ts (core line budget)

// Worker side (token withheld, the agent already has exec): the seal add keeps the repo's content drivers, and the seal commit also keeps the user's hooks and commit signing, so pre-commit scanners
// and "require signed commits" still apply. safeGitRun strips the token from the env either way.
const g = (ctx: RunContext) => (a: string[]): Promise<{ out: string; code: number }> => git(ctx, a);
async function git(ctx: RunContext, args: string[], keep: SafeGitKeep = {}, timeoutMs = 20000): Promise<{ out: string; code: number; err: string }> {
  const r = await safeGitRun(ctx.repoDir, args, { timeoutMs, ...keep });
  return { out: r.stdout, code: r.exitCode, err: String(r.stderr ?? "") };
}
/** The last few non-empty lines of a git error, for the receipt (bounded, one line). */
export const gitErrorLine = (err: string): string => err.split("\n").map((l) => l.trim()).filter(Boolean).slice(-4).join(" | ").slice(0, 400) || "no error output";
export const HOOK_REFUSED = "the repository's commit hook refused this change, so it is not committed";
/** Where refused work is: a ref no branch and no push carries, so it outlives a worktree that is removed when its part ends. */
export const refusedRef = (runId: string): string => `refs/loki/refused/${runId}`;
/** The hook's words and the one next step. `round`: a closure round's edits, taken back out of the folder; else the whole change, still staged there. */
export const refusedText = (words: string, runId: string, round = false): string => `${words}. ${round ? "That round's edits are" : "The work is staged in the run's folder and"} kept as ${refusedRef(runId)}: bring it into a clean checkout with git cherry-pick -n ${refusedRef(runId)}, then commit it the way the hook asks`;
/** What a refusal says, so two can be compared. A word that names a file of the repository stays; any other word with a digit is a number, a time or an id;
 *  and a word the hook did not say in both of its runs on the same tree changes by itself, so it is left out. */
export function refusalKey(repoDir: string, first: string, second: string): string {
  const isFile = (f: string): boolean => { try { const p = resolve(repoDir, f), rel = relative(repoDir, p); return rel !== "" && !rel.startsWith("..") && statSync(p).isFile(); } catch { return false; } };
  const words = (s: string): string[] => s.replace(/\x1b\[[0-9;]*m/g, "").split(/\s+/).filter(Boolean).map((w) => { const f = w.replace(/^[("'`[]+|[)"'`\],;:]+$/g, "").replace(/(?::\d+){1,2}$/, ""); return f && isFile(f) ? f : w.replace(/\S*\d\S*/, "#"); });
  const both = new Set(words(first)); return words(second).filter((w) => both.has(w)).join(" ");
}
export const hookBypassNote = (err: string): string => `the repository's commit hook refused Loki's commit (${gitErrorLine(err)}); committed with hooks off because LOKI_E10_COMMIT_HOOK_BYPASS=1 is set, signing kept`;
/** The second form of Loki's commit subject, for a repository whose commit rule asks for a typed one ("fix: ..."): the rule is followed, never turned off. */
export const typedSubject = (title: string): string => `${/\b(?:fix(?:es|ed)?|bugs?|errors?|fails?|broken|crash(?:es)?|wrong)\b/i.test(title) ? "fix" : "feat"}: ${title.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase()).replace(/\.$/, "")}`;

/** MARK-1: the receipt path relative to the repo, for the Loki-Receipt trailer; falls back to the standard run location. */
const receiptRel = (ctx: RunContext): string => { const r = relative(ctx.repoDir, join(ctx.runDir, "receipt.json")); return r.startsWith("..") || isAbsolute(r) ? `.loki/runs/${ctx.runId}/receipt.json` : r; };

/** acc-170 guard: reruns the targeted tests verify passed (never a full suite or lint; at most 6, about 20 s in all) on the current tree. True when one fails,
 *  or when none of them could run to a result (fail safe: the caller then keeps what it was about to drop); false when none exist. */
const REGEN_GUARD_MAX = 6, REGEN_GUARD_MS = 20_000;
export function targetedBreak(ctx: RunContext, runner: (ms: number) => { run(dir: string, files: TestRef[]): { pass: number; fail: number } } = (ms) => new RealBaseTestRunner(undefined, ms)): boolean {
  const checks = (Array.isArray(ctx.outputs().verify?.checks) ? (ctx.outputs().verify!.checks as Obj[]) : []).filter((c) => c.result === "pass" && typeof c.name === "string" && /^[a-z]+:[^ ]/.test(c.name as string) && !/^(?:lint|full suite|typecheck|build|holdout|patch|turn):/.test(c.name as string));
  const refs = [...new Map(checks.map((c) => { const n = String(c.name), i = n.indexOf(":"); return [n.slice(i + 1), { runner: n.slice(0, i) as RunnerName, path: n.slice(i + 1) }] as const; })).values()].slice(0, REGEN_GUARD_MAX);
  if (!refs.length) return false;
  const t0 = Date.now(); let ran = 0;
  for (const r of refs) { const left = REGEN_GUARD_MS - (Date.now() - t0); if (left < 1000) break; const x = runner(left).run(ctx.repoDir, [r]); if (x.fail > 0) return true; if (x.pass > 0) ran++; }
  return ran === 0;
}
/** Section 4 Commit: `git add -A` minus .loki/, Wall files and stray lockfiles, commit `loki: <title>` with a Loki-Run trailer. An empty diff commits nothing (head stays at base). */
/** Z2: the receipt block of the tests implement updated to the issue's stated behavior; {} (key omitted, hash unchanged) when none. */
const pinnedUpdatesOf = (implement: Obj | undefined): PinnedTestUpdate[] => (Array.isArray(implement?.pinned_test_updates) ? (implement!.pinned_test_updates as PinnedTestUpdate[]) : []);
export const pinnedUpdatesBlock = (implement: Obj | undefined): { pinned_test_updates?: PinnedTestUpdate[] } => { const xs = pinnedUpdatesOf(implement); return xs.length ? { pinned_test_updates: xs } : {}; };
export const commitStage: Stage = {
  name: "commit",
  ...STAGE_BUDGETS.commit,
  async run(ctx: RunContext): Promise<StageResult> {
    // A-104/G2: stage all, unstage .loki/, Wall files (sealed under runDir/wall) and a NEW lockfile with no manifest change in its own directory (judged against baseSha).
    if (!ctx.baseSha || (await git(ctx, ["rev-parse", "--verify", "-q", `${ctx.baseSha}^{commit}`])).code !== 0) return { status: "failed", data: {}, reason: "base commit not resolvable" }; // A-104b r2: fail closed, every later reset and diff is judged against the base
    const realBase = ctx.baseSha; ctx = readAgainst(ctx, mergedIn(ctx.repoDir, ctx.baseSha, () => resultTree(ctx.repoDir), ctx.outputs().intake)); // MERGED-IN: a file the target brought in is not the run's to drop, format or put back
    // WORK-RECOVERY: before anything decides there is nothing to commit, the run's own work that is not on the tree comes back: the checkout returns to the run
    // branch when a session left it elsewhere, and a stash entry a session made on the run branch is restored (util/base_guard.ts). Never the user's: see recoverRunWork.
    const rec = recoverRunWork({ repoDir: ctx.repoDir, runDir: ctx.runDir, branch: ctx.branch, stage: "commit", where: "commit", moveBranch: true });
    if (rec.recovered.length > 0) ctx.emit("work.recovered" as never, "commit", { files: rec.recovered.reduce((n, x) => n + x.files, 0), stashes: rec.recovered.map((x) => x.sha), from: "stash", when: "commit" });
    if (rec.kept.length > 0) ctx.emit("work.kept" as never, "commit", { stashes: rec.kept.map((x) => ({ ref: x.sha, reason: x.reason })) });
    if (rec.moved) ctx.emit("work.branch" as never, "commit", { note: rec.moved });
    const unverified = unverifiedRecovered(ctx.runDir, ctx.repoDir, ctx.outputs().verify), late = unverified.length > 0 ? { work_unverified: unverified } : {}; // LATE-RECOVERY: read before the formatter can rewrite a restored file; seal holds the label at NOT PROVEN (capLateRecovery)
    if ((await git(ctx, ["add", "-A", "--", "."], { repoDrivers: true })).code !== 0) return { status: "failed", data: {}, reason: "git add failed" };
    const sd = await git(ctx, ["diff", "--cached", "--name-status", "--no-renames", "-z", ctx.baseSha]); if (sd.code !== 0) return { status: "failed", data: {}, reason: "git diff against base failed" };
    const staged = parseStaged(sd.out);
    const drop0 = dropSet(ctx.repoDir, staged, ctx.outputs().intake?.preexisting_dirty, process.env, ctx.outputs().intake?.install_created, ctx.outputs().intake?.preexisting_untracked_blobs, ctx.baseSha, str(ctx.outputs().intake?.task) ?? undefined);
    const theirs = new Set([...((ctx.outputs().intake?.preexisting_untracked as string[] | undefined) ?? []), ...Object.keys((ctx.outputs().intake?.preexisting_untracked_blobs as object | undefined) ?? {})]); // a file the person had untracked before the run is left out of the change, never deleted
    const regen0 = regenDrops(ctx.runDir, staged.filter(({ f }) => !drop0.some((d) => d.f === f)), str(ctx.outputs().intake?.task) ?? "", (f) => { try { return safeGit(ctx.repoDir, ["diff", "--no-color", "-U0", ctx.baseSha!, "--", f]).split("\n").filter((l) => /^[+-](?![+-]{2})/.test(l)); } catch { return []; } }); // RD
    const regenG = guardRegenDrops(ctx.repoDir, ctx.baseSha, regen0.filter(({ f }) => !theirs.has(f)), () => targetedBreak(ctx)), regen = [...regenG.dropped, ...regen0.filter(({ f }) => theirs.has(f))]; // theirs: left out, never touched on disk // acc-170: the picked paths go to base on disk, the targeted tests rerun, and a path a test needs is restored and kept
    const rest = staged.filter(({ f }) => !drop0.some((d) => d.f === f) && !regen.some((d) => d.f === f));
    const need = needDrops(rest, str(ctx.outputs().intake?.task) ?? "", (f) => { let base: string | null = null, head: string | null = null; try { base = safeGit(ctx.repoDir, ["show", `${ctx.baseSha}:./${f}`], { maxBuffer: 64 << 20 }); } catch { /* new on this run */ } try { head = readFileSync(join(ctx.repoDir, f), "utf8"); } catch { /* gone */ } return { base, head }; }, (() => { try { return outsideScope(ctx.outputs(), rest); } catch { return null; } })(), process.env, runReading(ctx.outputs().intake)); // DN
    const drop = [...drop0, ...regen, ...need];
    const sat = await discardIfSatisfied((a) => git(ctx, a), realBase, ctx.outputs(), staged, new Set(drop.filter(({ st }) => st === "L").map(({ f }) => f)), ctx.repoDir); if (sat) return sat; // D50-F1
    if (drop.length > 0 && (await git(ctx, ["--literal-pathspecs", "reset", "-q", ctx.baseSha, "--", ...drop.map(({ f }) => f)])).code !== 0) return { status: "failed", data: {}, reason: "git reset failed" }; // A-104b: reset to the run base (not HEAD) so a path committed in implement leaves the diff too; literal, so ":(top)x" is a filename
    // J3 LOKI_E10_SCOPE_TEST_DROP: a test-only edit in a package the change does not touch goes back to base (index and tree), with a NOT PROVEN note; source files are never touched
    const xpkg = scopeTestDropEnabled() ? crossPackageTestEdits(ctx.repoDir, staged.filter(({ f }) => !drop.some((d) => d.f === f)), str(ctx.outputs().intake?.task) ?? "", (await git(ctx, ["ls-files", "-z"])).out.split("\0").filter(Boolean), (() => { try { return readFileSync(withheldFile(ctx.runDir, PROOF_SCRIPT), "utf8"); } catch { return ""; } })()) : []; // F2: the kept proof script; a test it names is never reset
    if (xpkg.length > 0) {
      if ((await git(ctx, ["--literal-pathspecs", "reset", "-q", ctx.baseSha, "--", ...xpkg])).code !== 0) return { status: "failed", data: {}, reason: "git reset failed" };
      const mod = xpkg.filter((f) => staged.find((x) => x.f === f)?.st === "M"); if (mod.length > 0) await git(ctx, ["--literal-pathspecs", "checkout", "-q", ctx.baseSha, "--", ...mod]);
      for (const f of xpkg) if (staged.find((x) => x.f === f)?.st === "A" && !theirs.has(f)) { try { rmSync(join(ctx.repoDir, f)); } catch { /* already gone */ } }
    }
    const dropped = new Set([...drop.map(({ f }) => f), ...xpkg]), fmtRec = formatChangedRecord(ctx.repoDir, staged, dropped, process.env, ctx.baseSha), fmt = fmtRec.formatted; // TEN-QUALITY-16: only the run's own kept files; J1: the resolved binary, base-clean files only, recorded
    if (fmt.length > 0) await git(ctx, ["--literal-pathspecs", "add", "--", ...fmt], { repoDrivers: true }); // re-stage what the repo's formatter rewrote
    const notes = [...xpkg.map((f) => crossPackageTestNote(f) + (theirs.has(f) ? "; your untracked file stays on disk, with the run's edit" : "")), ...flagOutsideScope(ctx.outputs(), staged.filter(({ f }) => !dropped.has(f)), ctx.runDir, ctx.repoDir), ...toolchainDropNotes(ctx.repoDir, drop.filter(({ st }) => st === "A").map(({ f }) => f), ctx.baseSha), ...buildArtifactNotes(ctx.repoDir, drop.filter(({ st }) => st === "A").map(({ f }) => f), ctx.baseSha, str(ctx.outputs().intake?.task) ?? undefined), ...regen.map(({ f }) => regenDropNote(f) + (theirs.has(f) ? "; your untracked file stays on disk, with the run's edit" : "")), ...regenG.kept.map(({ f }) => regenKeptNote(f)), ...need.map(needDropNote), ...workRecoveryNotes(ctx.runDir, ctx.repoDir, unverified), ...stoppedEditNotes(readEvents(join(ctx.runDir, "events.jsonl"))).disclosed]; // WORK-RECOVERY: what was restored, what was kept and where it is // D76: advisory, nothing is reverted
    const format = fmtRec.records.length ? { format: fmtRec.records } : {};
    if ((await git(ctx, ["diff", "--cached", "--quiet"])).code === 0) return { status: "completed", data: { committed: false, scope_notes: notes, ...late, ...format } };
    const title = maskOutbound((str(ctx.outputs().intake?.title) ?? `run ${ctx.runId}`).split("\n")[0]!.slice(0, 72)); // #741: a commit message is pushed with its commit
    const trailers = [`Loki-Run: ${ctx.runId}`, ...aiTrailers({ runId: ctx.runId, provider: ctx.provider, model: externalRun(ctx.outputs()) ? EXTERNAL_MODEL_LABEL : ctx.model, receiptRel: receiptRel(ctx), agent: builderNameOf(readEvents(join(ctx.runDir, "events.jsonl"))) })].join("\n");
    const verified = (await git(ctx, ["write-tree"])).out.trim(), kept = staged.filter(({ f, st }) => !dropped.has(f) && st !== "D").map(({ f }) => f); // the tree verify judged, before any hook can restage it
    const commit = (subject: string, hooks = true) => git(ctx, [...(hooks ? [] : ["-c", "core.hooksPath=/dev/null"]), "commit", "-q", "-m", subject, "-m", trailers], { repoDrivers: true, userHooks: true }, 120000); // a repo pre-commit hook (lint-staged) can take longer than 20 s
    const putBack = async (): Promise<void> => { // a hook that ran a formatter and restaged leaves the index changed: the verified tree and the run's own files, never a dropped (user) file
      await git(ctx, ["read-tree", verified]);
      for (let i = 0; i < kept.length; i += 200) await git(ctx, ["checkout-index", "-f", "--", ...kept.slice(i, i + 200)], { repoDrivers: true });
    };
    // THE REPOSITORY'S COMMIT HOOK decides: a refusal is obeyed. A commit object of the same tree that no branch points at, signed as the person's
    // own would be, only shows that a hook was the cause (a signing or git fault is not one). Then the subject is tried once in the typed form many commit rules ask for; a hook that still refuses is handed
    // back to the session in its own words (machine.ts), and holds the change when the session cannot satisfy it. Only an operator's own
    // LOKI_E10_COMMIT_HOOK_BYPASS=1 commits past it.
    let hookNote: string[] = [], c = await commit(`loki: ${title}`);
    if (c.code !== 0) {
      const error = gitErrorLine(c.err), failed = (data: Obj): StageResult => ({ status: "failed", data: { commit_error: error, ...data }, reason: data.hook_refused ? "the repository's commit hook refused the change" : "git commit failed" });
      if (!/^[0-9a-f]{40,64}$/.test(verified)) return failed({});
      await putBack();
      const sign = (await git(ctx, ["config", "--type=bool", "commit.gpgSign"], { userHooks: true })).out.trim() === "true" ? ["-S"] : [];
      const loose = await git(ctx, ["commit-tree", ...sign, "-p", "HEAD", "-m", `loki: ${title}`, verified], { userHooks: true }); if (loose.code !== 0) return failed({});
      if (commitHookBypassOn()) { if ((await commit(`loki: ${title}`, false)).code !== 0) return failed({}); hookNote = [hookBypassNote(c.err)]; }
      else {
        const first = c.err; c = await commit(typedSubject(title));
        if (c.code !== 0) { const words = gitErrorLine(c.err); await putBack(); await git(ctx, ["update-ref", refusedRef(ctx.runId), loose.out.trim()]); return failed({ hook_refused: words, hook_key: refusalKey(ctx.repoDir, first, c.err), refused_sha: loose.out.trim() }); }
      }
    }
    await git(ctx, ["update-ref", "-d", refusedRef(ctx.runId)]); // an earlier refusal of this run that the hook now took
    const rewritten = !hookNote.length && (await git(ctx, ["rev-parse", "HEAD^{tree}"])).out.trim() !== verified; // a hook that formats and restages: what is delivered is not what verify read, so machine.ts verifies again
    return { status: "completed", data: { committed: true, head_sha: (await git(ctx, ["rev-parse", "HEAD"])).out.trim(), scope_notes: [...notes, ...hookNote], ...(hookNote.length ? { hooks_bypassed: true } : {}), ...(rewritten ? { hook_rewrote: true } : {}), ...late, ...format } };
  },
};

// Stage outputs read by seal. Only keys in the ENGINE.md section 4 table (plus duration_s from section 5) are trusted; any other key seal reads puts a "not recorded" entry on NOT PROVEN when absent, so a producer cannot silently shape the receipt.
export const wallGreenOnBaseOf = (o: Partial<Record<StageName, Obj>>): boolean => { const b = (o.wall?.base_run ?? {}) as Obj; return typeof b.pass === "number" && b.pass > 0 && b.fail === 0 && (typeof b.not_run === "number" ? b.not_run : 0) === 0; }; // D42 (3)/B1 (r2): green only with real passes, no failure, no not_run; shared by seal, wall.ts runWall
/** BACKSTOP-SEAL: set by the supervisor's seal pass after a backstop kill (supervisor.ts). */
export const sealOnlyPass = (env: NodeJS.ProcessEnv = process.env): boolean => env["LOKI_E10_SEAL_ONLY"] === "1";
export const TIME_RAN_OUT_NOTE = "time ran out: the run was stopped at its time limit before it finished; this receipt seals the tree as it was then";
/** SECRET-PUSH: the push refusal when the final verify's security scan failed on a secret match (an added line, or a file named like a secret file):
 *  that change must not leave the machine until a person reviewed it. Fail-safe: a failed scan that recorded no secret_matches refuses too;
 *  a scan failed only by a secure-scan HIGH finding (secret_matches []) does not. Null when nothing refuses. */
export function secretPushRefusal(verify: Obj | undefined, runId: string, intake?: Obj): PushRefusal | null {
  const c = (Array.isArray(verify?.checks) ? (verify.checks as Obj[]) : []).find((x) => x?.name === "security scan" && x?.result === "fail");
  if (!c) return null;
  const m = Array.isArray(c.secret_matches) ? (c.secret_matches as unknown[]).filter((x): x is string => typeof x === "string" && x !== "") : null;
  if (m !== null && m.length === 0 && (c.secret_matches as unknown[]).length === 0) return null;
  return { check: "security scan", matches: m && m.length ? m : ["(where it matched was not recorded)"], command: pushByHand(`loki/${runId}`, str((intake?.continued_from as Obj | undefined)?.branch) ?? null) };
}
/** SECRET-PUSH: the one line a refused push prints (and the receipt's NOT PROVEN entry). */
export const secretPushLine = (r: PushRefusal): string => `not pushed: the ${r.check} matched a secret at ${r.matches.join(", ")}; review it, then push by hand: ${r.command}`;
/** LIMIT-NOT-FAILED (hm155462 on 11.158.0: both Loki arms sealed FAILED on a passing change because verify reached its 900 s limit): a verify Loki itself
 *  stopped (its time limit or the run cap) never attributed its red tests to the change or to the base, so a failing pre-existing repo test (exogenous
 *  provenance, a runner check) is unattributed: it holds the label at NOT PROVEN, never FAILED. A failing Wall, holdout, or test the run wrote or edited, and a
 *  failing lint, typecheck or scan, are the change's own and stay FAILED. */
export function unattributedRed(o: Partial<Record<StageName, Obj>>, c: Pick<ReceiptCheck, "name" | "provenance">): boolean {
  const cut = o.verify?.stopped_at === "limit" || o.verify?.stopped_at === "cap", head = c.name.split(":")[0]!;
  if (c.provenance !== "exogenous" || !c.name.includes(":") || /^(lint|typecheck|holdout|select-tests|build|patch|turn)$/.test(head)) return false;
  // EXOGENOUS-RED (repo_profile.ts exogenousState): verify's record for this check says whether the failure is attributed to the change. With no record the
  // old rule stands: unattributed only when verify itself was stopped. Off (LOKI_E10_EXOGENOUS_RED=0) reads no record.
  const a = exogenousRedOn() ? (o.verify?.exogenous_attribution as Record<string, ExogenousAttribution> | undefined)?.[c.name] : undefined;
  return a ? holdsPartial(a) : cut;
}
/** MEASURED-LABELS (G4; LOKI_E10_MEASURED_LABELS, default on, =0/off/false/no restores the marker rule): a label comes only from what Loki measured, never
 *  from what a session claims. A LOKI_SPEC_CONFLICT (an implement stop, or a fix round's that machine.ts pinned) seals
 *  SPEC_CONFLICT only when measuredConflictOf finds the conflict in the last verify. Otherwise the claim is disclosed and the
 *  run is labeled exactly as the same outputs with no claim would be. An "already done" claim is measured by Loki's own proof
 *  re-run (ALREADY-DONE-SHOWN below) and a "pre-existing on base" one by verify's base comparison (machine.ts onlyBaseRed); both are unchanged here.
 *  The plan's out-of-repo stop (machine.ts FC-OUT-OF-REPO) is a question asked before any work, not a label on finished work, and keeps SPEC_CONFLICT. */
export const measuredLabelsOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_MEASURED_LABELS"] ?? "").trim());
const rawChecks = (o: Partial<Record<StageName, Obj>>): Obj[] => (Array.isArray(o.verify?.checks) ? (o.verify!.checks as Obj[]) : []);
/** The failing check that shows the claimed conflict, or null. On the last verify (not stopped, so it ran on the delivered tree): a Wall file the Wall stage
 *  reproduced red on base passed with n > 0, so the change satisfies the issue; a check the run did not write fails and verify attributes it to the change
 *  (its base run passed, or a failing id is not red on base), so satisfying the issue broke it; and the claim names that check's file (for a full suite,
 *  the file of one of its failing ids that is not red on base, never an id that already failed there). */
export function measuredConflictOf(o: Partial<Record<StageName, Obj>>): string | null {
  const v = o.verify, w = o.wall, reason = String(o.implement?.spec_conflict_reason ?? "");
  if (!v || v.stopped_at || !w || w.already_satisfied === true || w.reproduction_green_on_base === true || reason === "") return null;
  const wall = wallCheckNames(o), raw = rawChecks(o), pre = new Set(strs(v.pre_red_checks)), targets = new Set(strs(v.target_checks)), introduced = new Set(strs(v.introduced_checks));
  if (!raw.some((c) => wall.has(String(c.name)) && hasExecutedProof([c]))) return null;
  const attr = (v.exogenous_attribution ?? {}) as Record<string, ExogenousAttribution>, changed = new Set(strs(v.changed_files));
  // the path as a whole word of the claim: at its start or after a space, quote, backtick or bracket, and followed by its end or a non-path character
  const at = (f: string): boolean => { for (let i = reason.indexOf(f); i >= 0; i = reason.indexOf(f, i + 1)) { const b = i === 0 ? " " : reason[i - 1]!, e = reason[i + f.length] ?? " "; if (/[\s'"`(\[]/.test(b) && !/[\w./-]/.test(e)) return true; } return false; };
  const namedFile = (f: string): boolean => { const tail = f.split("/").slice(1).join("/"); return f !== "" && (at(f) || (tail.includes("/") && at(tail))); };
  // a per-file check is named by its file; a full suite by the file of one of its FRESH failing ids, the ones not red on base ("calc.test.ts::add",
  // "src/a.test.tsx > Suite > case"): the record's fresh_ids, or every id when the suite was green on base (introduced). With neither, a full suite names no file.
  const idFile = (i: string): string => i.split("::")[0]!.split(" > ")[0]!.trim();
  const files = (c: Obj): string[] => { const n = String(c.name); if (!n.startsWith("full suite")) return [fileOfCheck(n)]; const fr = attr[n]?.fresh_ids; return (Array.isArray(fr) ? fr : introduced.has(n) ? strs(c.ids) : []).map(idFile); };
  const hit = raw.find((c) => { const n = String(c.name); return c.result === "fail" && n.includes(":") && !wall.has(n) && !targets.has(n) && !pre.has(n) && files(c).every((f) => !changed.has(f)) && (introduced.has(n) || (attr[n]?.state === "compared" && (attr[n]?.fresh ?? 0) >= 1)) && files(c).some(namedFile); });
  return hit ? String(hit.name) : null;
}
export const CLAIM_NOT_MEASURED = "conflict claimed by the session and not measured by Loki, so it labels nothing";
export const CLAIM_REFUTED = "conflict claimed by the session; these failing checks label the run FAILED, as they would with no claim";

/** ALREADY-DONE-SHOWN (FireLater#24 on 11.162.0): a run whose implement session found the work already done (or whose intake found it already satisfied),
 *  whose verify agreed and whose commit changed nothing seals ALREADY_SATISFIED only on Loki's own evidence: its own re-run of the session's kept proof script on
 *  the unchanged tree passed (exit 0, at least one line proved, none failed). verify runs no check on that path, so before this the label could only be NOT PROVEN
 *  "no tests to run". The session's word alone never labels it. */
export const alreadyDoneClaimed = (o: Partial<Record<StageName, Obj>>): boolean => (o.implement?.exit === "already_done" || o.intake?.already_satisfied === true) && o.verify?.already_satisfied === true && o.commit?.failed !== true;
export const alreadyDoneShown = (o: Partial<Record<StageName, Obj>>, run: { refused?: string; exit: number | null; proved: number; failed: number } | null): boolean =>
  alreadyDoneClaimed(o) && !!run && !run.refused && run.exit === 0 && run.proved > 0 && run.failed === 0;
/** ADS-LINES (Fable review of 11.167.0): the re-run alone is not enough. A session-written proof with 1 proved step and 10 acceptance lines sealed ALREADY_SATISFIED.
 *  The run must have acceptance lines (the issue's own, or the plan's for a prose issue), and that same re-run must meet every required one by the rule seal already
 *  uses for an issue run (ruleStatus: a proved check for the line and no failed one). With no acceptance lines the run stays NOT PROVEN, as before. */
/** ADS-REAL: on the already-done path a line counts as met only when at least one of its passing steps ran something of the repository's (proof_rerun.ts
 *  realStep: a loki_http request the app answered, or a loki_cmd naming the repository's runner or one of its paths). One `true` per line no longer meets them. */
/*  The fresh-install line Loki adds (FRESH_INSTALL_ASK) is about the app installing and answering: it counts as having a real step when the same re-run has at
 *  least one passing loki_http request anywhere, since its own checks read what the installed app left behind (FireLater#24: a registered tenant, migrated tables). */
/*  A line that writes a call with its values ("total(0.1, 0.2) returns 0.3") is not shown by steps that make that call with other values only. */
const CALLED = /([A-Za-z_$][\w$]*)\(([^()]*\d[^()]*|[^()]*["'][^()]*)\)/g, valuesIn = (args: string): string[] => args.match(/-?\d+(?:\.\d+)?|"[^"]*"|'[^']*'/g)?.map((v) => v.replace(/^["']|["']$/g, "")) ?? [];
const otherValues = (line: string, item: string, checks: readonly { ok: boolean; item: string; cmd?: string; kind?: string }[] | undefined): boolean => {
  const steps = (checks ?? []).filter((c) => c.ok && c.item === item && c.cmd && c.kind !== "other").map((c) => [...c.cmd!.matchAll(CALLED)].map((m) => [m[1]!, valuesIn(m[2]!)] as const)), calls = [...line.matchAll(CALLED)].map((m) => [m[1]!, valuesIn(m[2]!)] as const).filter(([, v]) => v.length > 0);
  return calls.length > 0 && steps.length > 0 && steps.every((s) => s.some(([f]) => calls.some(([g]) => f === g)) && !s.some(([f, v]) => calls.some(([g, w]) => f === g && w.every((x) => v.includes(x)))));
};
export const alreadyRealLines = <T extends { line: string; status: string; reason?: string }>(st: T[], run: { lines: Record<string, { real?: number; http?: number }>; checks?: readonly { ok: boolean; item: string; cmd?: string; kind?: string }[] }): T[] => {
  const answered = Object.values(run.lines).some((l) => (l.http ?? 0) > 0);
  return st.map((x, i) => (x.status === "met" && otherValues(x.line, String(i + 1), run.checks) ? { ...x, status: "unmet", reason: "the steps for this line make its call with other values than the line has" } : x.status === "met" && !((run.lines[String(i + 1)]?.real ?? 0) > 0) && !(x.line === FRESH_INSTALL_ASK && answered) ? { ...x, status: "unmet", reason: x.line === FRESH_INSTALL_ASK ? "the fresh-install line has no passing step that ran repository code and no request the app answered in this re-run" : "no passing step for this line ran repository code (only shell builtins or commands outside the repository)" } : x));
};
export const alreadyLinesMet = (st: { status: string; optional?: true }[]): boolean => st.some((x) => x.status === "met") && st.every((x) => x.status === "met" || x.optional === true);
export const alreadyDoneNotShownNote = (run: { refused?: string; exit: number | null; proved: number; failed: number } | null): string =>
  `already done claimed; Loki's own re-run of the kept proof script did not show it (${!run ? "no proof script was kept" : run.refused ? `not run: ${run.refused}` : `exit ${run.exit === null ? "none" : run.exit}, ${run.proved} proved, ${run.failed} failed`})`;
export const alreadyLinesNote = (st: { line: string; status: string; optional?: true }[]): string => {
  const req = st.filter((x) => !x.optional), met = req.filter((x) => x.status === "met").length, first = req.find((x) => x.status !== "met");
  return st.length === 0 ? "already done claimed; Loki's own re-run of the kept proof script passed, but the run has no acceptance lines to check it against" : `already done claimed; Loki's own re-run of the kept proof script met ${met} of ${req.length} acceptance line(s)${first ? `; first unmet: ${first.line.slice(0, 160)}` : ""}`;
};
/** The plan stopped the run before any work: the task is not in this repository (out_of_repo), or a question only the person can answer blocks it
 *  (question_blocked, the same stop). Pure. */
export const planStop = (o: Partial<Record<StageName, Obj>>): boolean => o.plan?.out_of_repo === true || o.plan?.question_blocked === true || o.implement?.asked_person === true; // or Loki itself stopped the work with a question (machine.ts askPerson): the run waits for the answer, whatever its checks say
/** What ended the run because the work was there: a merged pull request that is on this base, or the code itself (stages/plan.ts). It is a finding with its evidence,
 *  not a check of the work: the receipt says the same as the result, and names when no test ran (thereNotes). */
const thereStop = (o: Partial<Record<StageName, Obj>>): { kind?: unknown; pr?: unknown; shown?: unknown; lines?: unknown } | null => { const s = (o.intake?.issue_preflight as { stop?: unknown } | undefined)?.stop; return o.intake?.already_satisfied === true && s && typeof s === "object" ? s as { kind?: unknown; pr?: unknown; shown?: unknown; lines?: unknown } : null; };
/** What Loki's own run of the checks beside a claim leaves open: each required line they do not show, or that the run did not pass. [] when they show all of it; null when
 *  no check was kept, so nothing was measured line by line. */
export function claimOpen(asks: readonly string[], run: Parameters<typeof alreadyDoneNotShownNote>[0] & { lines?: Record<string, { real?: number; http?: number }> } | null, read?: NamesRead): string[] | null {
  if (!run) return null;
  const open = alreadyRealLines(ruleStatus([...asks], run as never, null, read), run as never).filter((x) => x.status !== "met" && !(x as { optional?: true }).optional).map((x) => x.line);
  return open.length ? open : run.refused || run.exit !== 0 || run.failed > 0 || (run as { not_run_hung?: number }).not_run_hung || run.proved < 1 ? ["the checks that came with it did not pass"] : [];
}
/** The state of each line of a run that ended because the work was there: met where the named place does it and a test of it ran and passed on this code, not checked
 *  where only the reading says so. null when the stop holds no lines. Pure. */
export function thereRows(asks: readonly string[], stop: { lines?: unknown } | null): { line: string; status: "met" | "not_checked"; code: string; test?: string; evidence?: string; reason?: string; by?: "before" }[] | null {
  const ls = (Array.isArray(stop?.lines) ? stop!.lines : []) as { line: string; code: string; test: string | null }[]; if (!ls.length || ls.length !== asks.length) return null;
  return asks.map((line, i) => { const l = ls.find((x) => x.line === line) ?? ls[i]!; return l.test ? { line, status: "met", code: l.code, test: l.test, evidence: `${l.code} does it; ${l.test} ran and passed`, by: "before" } : { line, status: "not_checked", code: l.code, reason: `read at ${l.code}; no test of it ran` }; });
}
const unshown = (o: Partial<Record<StageName, Obj>>): boolean => thereStop(o)?.shown === false;
export const thereNotes = (o: Partial<Record<StageName, Obj>>, checks: readonly { result?: unknown }[]): string[] => { const s = thereStop(o); return s && s.shown !== false && !checks.some((c) => c.result === "pass") ? [`no test ran on this code: that the work is there rests on ${s.kind === "merged_pr" && Number.isInteger(s.pr) ? `merged pull request #${s.pr as number}, which is on this base` : "reading the code"} (disclosed, does not cap)`] : []; };
/** What the checks, the commit and the Wall ask for. A VERIFIED here is only a request: whether a check shows the change is the last rule's (util/label_gate.ts), in
 *  evaluateSeal. `there`: for a claim that the work was already done, whether Loki's own evidence shows it. */
export function verdictOf(o: Partial<Record<StageName, Obj>>, checks: ReceiptCheck[], emptyDiff: boolean, verifyNotProven: boolean, wallGreenOnBase: boolean, there: boolean, targetProof = false, uncovered: string[] = [], leanGap: string[] = [], copyGap: string[] = [], clauseGap: string[] = []): Wanted {
  const exit = o.implement?.exit;
  // FC-16: no success verdict without a Loki-executed check with n>0 and a pass; otherwise NOT PROVEN (NOT PROVEN, "no tests executed").
  if (o.commit?.failed !== true && strs(o.commit?.not_proven).length === 0 && (o.intake?.already_satisfied === true || exit === "already_done")) return (thereStop(o) && !unshown(o)) || ((there || (wallGreenOnBase && !unshown(o))) && o.wall?.reproduction_green_on_base !== true) ? "ALREADY_SATISFIED" : "NOT_PROVEN"; // FC-VACUOUS-WALL-GREEN: a Wall green on base proves a claim, never makes the claim itself; GAME10-08b: recorded runtime evidence the Wall did not reproduce is never "already satisfied"
  // MEASURED-LABELS: a conflict claim labels the run only when Loki measured the conflict (the plan's stop before any work, out of repository or on a blocking
  // question, is unchanged: planStop). Otherwise every rule below reads the checks exactly as for the same outputs with no claim, so the claim never moves the label.
  if (exit === "spec_conflict" && (!measuredLabelsOn() || planStop(o) || measuredConflictOf(o) !== null)) return "SPEC_CONFLICT";
  if (typeof o.commit?.hook_refused === "string") return checks.some((c) => c.result === "fail" && !unattributedRed(o, c)) ? "FAILED" : "NOT_PROVEN"; // the change is whole and checked, the repository's own rule did not let it in: a hold, with the rule's words
  if (o.commit?.failed === true || strs(o.commit?.not_proven).length > 0) return "FAILED"; // r3: an unrestored user file is never a clean verdict; A-104b r2: a failed commit never seals VERIFIED
  // Section 2: an empty diff without the LOKI_ALREADY_DONE marker is FAILED, never VERIFIED.
  if (emptyDiff) return "FAILED";
  // FC-21b (1): a limit-killed implement is VERIFIED only when the harness itself ran every check green, a Wall or task-named test passed with n>0 (targetProof), and the limit was recorded.
  if (exit === "killed") return typeof o.implement?.limit_s === "number" && targetProof && uncovered.length === 0 && copyGap.length === 0 && leanGap.length === 0 && clauseGap.length === 0 && !wallGreenOnBase && !verifyNotProven && checks.length > 0 && checks.every((c) => c.result === "pass") ? "VERIFIED" : "NOT_PROVEN";
  if (typeof o.implement?.limit_s === "number") return "NOT_PROVEN"; // A1: a limit that did not kill the session (an error or a throw) is never a clean verdict
  if (checks.some((c) => c.result === "fail" && !unattributedRed(o, c))) return "FAILED";
  // E-98a B1: verify's own NOT PROVEN (e.g. a system interpreter) downgrades too -- never a silent VERIFIED.
  if (exit === "external" && !(Array.isArray(o.wall?.files) && o.wall.files.length > 0)) return "NOT_PROVEN"; // FC-EXTERNAL-SEAL-WITHOUT-WALL-VERIFIED: an external diff has no watched implement session, so with no Wall file that ran it is never VERIFIED
  if (copyGap.length > 0 || clauseGap.length > 0) return "NOT_PROVEN"; // FALSEVER-SEALCOPY: a Wall file whose sealed copy is missing or not the sealed bytes cannot be shown to be what ran; FALSEVER-CLAUSE: a spec acceptance clause no passing sealed Wall file proves (a marker plus an assertion) is likewise never VERIFIED
  if (leanGap.length > 0) return "NOT_PROVEN"; // FC-LEAN-VERIFIED-WITHOUT-CHANGED-SYMBOL (no Wall file ran and no passing check references a changed symbol) and HONEST-VERIFIED-2 (an added public function no agent-independent passing test names): nothing independent exercised the change
  if (exit === "killed" || checks.length === 0 || checks.some((c) => c.result !== "pass") || verifyNotProven || wallGreenOnBase) return "NOT_PROVEN"; // FC-VACUOUS-WALL-GREEN: a Wall green on base discriminates nothing, so a changed tree is never VERIFIED on it
  return "VERIFIED";
}

/** UNRUNNABLE-CHECK (LOKI_E10_UNRUNNABLE_CHECK, default on, =0 opts out; runner/repo_profile.ts). The checks verify listed could_not_run that are still on the
 *  receipt in the state the rule covers: a failed full suite whose attribution record holds it at NOT PROVEN, or a check sealed not_run. [] with the knob off,
 *  when a limit stopped verify or implement, or when verify was a quick one. It reads verify's list only, never unattributedRed: that rule also answers for a
 *  base run that was cut or never started, and such a check must keep holding the label. */
export function unrunnableCandidates(o: Partial<Record<StageName, Obj>>, checks: readonly Pick<ReceiptCheck, "name" | "result">[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (!unrunnableCheckOn(env)) return [];
  const v = o.verify;
  if (!v || v.stopped_at !== undefined || v.verify_scope !== "complete" || typeof o.implement?.limit_s === "number") return [];
  const listed = new Set([...strs(v.could_not_run), ...Object.keys((v.could_not_run_if_proved ?? {}) as Obj)]), attr = (v.exogenous_attribution ?? {}) as Record<string, ExogenousAttribution>;
  return [...checks.filter((c) => listed.has(c.name) && (c.result === "fail" ? c.name.startsWith("full suite") && !!attr[c.name] && holdsPartial(attr[c.name]!) : c.result === "not_run")).map((c) => c.name),
    ...[...listed].filter((n) => n.startsWith("install:") && !checks.some((c) => c.name === n))]; // an install step is on the receipt as its line only, never as a check
}
/** The rule itself (founder decision 2026-11-20): the candidates that stop holding the label, or []. All of: the label is NOT PROVEN; the change's own proof
 *  holds (`proof.ok`: a test the change added or edited fails before the change and passes after it, in the same environment); that test ran as its own
 *  targeted check or proof step, not inside a candidate and not as a full suite; and with the candidates and their own lines taken out, `rest` (the label rule
 *  over everything else) reads VERIFIED, so nothing else holds the label. The machine's "fix round skipped" note goes with them only when no other full suite
 *  still fails. A lifted check keeps its result on the receipt, is never excused, and is listed "could not run here". */
export function unrunnableLifted(a: { o: Partial<Record<StageName, Obj>>; checks: ReceiptCheck[]; vraw: readonly Obj[]; verdict: Wanted; proof: { ok: boolean; files: string[]; steps?: number } | null; notes: readonly string[]; rest: (checks: ReceiptCheck[], notes: string[]) => Wanted }, env: NodeJS.ProcessEnv = process.env): { names: string[]; notes: string[] } {
  const cand = unrunnableCandidates(a.o, a.checks, env), no = { names: [], notes: [] };
  if (cand.length === 0 || a.verdict !== "NOT_PROVEN" || a.proof?.ok !== true) return no;
  const own = (c: Obj): boolean => isExecutedProof(c as { result?: unknown; n?: unknown }) && !String(c.name).startsWith("full suite") && !cand.includes(String(c.name));
  if (!((a.proof.steps ?? 0) > 0) && !a.proof.files.some((f) => a.vraw.some((c) => own(c) && String(c.name).endsWith(`:${f}`)))) return no;
  const need = (a.o.verify?.could_not_run_if_proved ?? {}) as Record<string, unknown>; // Point 2: a check with changed test files in its package is lifted only when each of them is a proved test
  if (cand.some((n) => n in need && !strs(need[n]).every((f) => a.proof!.files.includes(f)))) return no;
  const left = a.checks.filter((c) => !cand.includes(c.name)), gone = new Set(strs(a.o.verify?.could_not_run_notes));
  if (!left.some((c) => c.result === "fail" && c.name.startsWith("full suite"))) gone.add(SUITE_FIX_SKIP_NOTE);
  return a.rest(left, a.notes.filter((n) => !gone.has(n))) === "VERIFIED" ? { names: cand, notes: [...gone] } : no; // notes: the lines that said these checks hold the label, which no longer describe the receipt
}

/** FALSEVER-OPEN-DECISION (LOKI_E10_OPEN_DECISION_CAP, default on, =0 opts out): NOT PROVEN lines for what the run decided without the issue deciding it.
 *  An intake assumption (an either/or the vote or the model picked), a no-regression change the issue does not decide (advisory), and a differential that did not run or complete. */
/** An intake open-choice line the run settled itself: no evidence picked an option, or the precedent vote did. A choice the task, a maintainer or an existing test settles, and any other assumption (a brief's defaults), is not one. */
export const runPickedChoice = (a: string): boolean => /^Open choice: .* -> (?:no evidence picks one|implement option \d+: .*Evidence \((?:precedent|none)\))/s.test(a);
export function openDecisionNotes(o: Partial<Record<StageName, Obj>>, env: NodeJS.ProcessEnv = process.env): string[] {
  if (["0", "off", "false", "no"].includes((env.LOKI_E10_OPEN_DECISION_CAP ?? "").trim().toLowerCase())) return [];
  const nrd = ((o.implement?.no_regression as { receipt?: unknown } | undefined)?.receipt), lines = Array.isArray(nrd) ? nrd.map(String) : [];
  return [...strs(o.intake?.assumptions).filter(runPickedChoice).map((a) => `open choice the issue does not decide, picked by the run: ${a}`),
    ...lines.filter((l) => l.startsWith("advisory:")).map((l) => `behavior change the issue does not decide: ${l.slice("advisory:".length).trim()}`),
    ...lines.filter((l) => l.startsWith("NOT PROVEN:"))];
}

/** What an earlier attempt on this pull request asked a person, and nobody answered: each line holds this run's label too, until this run measured that it is
 *  settled. That is only so for a choice this run's intake now reads as settled the way the change has it (the same option), and for what a no-regression
 *  comparison found when this run made a whole comparison of its own. A line this run raised again itself is not listed twice. */
export function carriedDecisions(o: Partial<Record<StageName, Obj>>): string[] {
  const own = new Set([...neverStopNotes(o.implement), ...openDecisionNotes(o)]), nrd = (o.implement?.no_regression as { receipt?: unknown } | undefined)?.receipt, compared = Array.isArray(nrd) && nrd.length > 0 && !nrd.some((l) => String(l).startsWith("NOT PROVEN:"));
  const choice = (l: string): { of: string; option: string } | null => { const m = /Open choice: (.*?) -> implement (option \d+):/s.exec(l); return m ? { of: m[1]!, option: m[2]! } : null; };
  const settled = strs(o.intake?.assumptions).filter((a) => !runPickedChoice(a)).map(choice);
  return strs((o.intake?.continued_from as Obj | undefined)?.["for_person"]).filter((l) => {
    if (own.has(l) || (compared && /^(?:behavior change the issue does not decide: |NOT PROVEN:)/.test(l))) return false;
    const c = choice(l); return !c || !settled.some((x) => x?.of === c.of && x.option === c.option);
  });
}
/** FC-21b: verify's target_checks (Wall and task-named relevant tests) names a test that ran n>0 and passed; read from verify's raw checks, never from prose. */
export function targetProofOf(v: Obj | undefined): boolean {
  const names = new Set(strs(v?.target_checks)), raw = Array.isArray(v?.checks) ? (v.checks as Obj[]) : [];
  return raw.some((c) => names.has(String(c.name)) && hasExecutedProof([c]));
}

/** SCAN-WHY: a failed security scan keeps where it matched and why on the receipt, each match with its own line so a person can judge it. Only names stay:
 *  everything after the first = or : or a password word is masked whatever its length, and so is any quoted text, any word with a digit and any long run. */
export const maskedLine = (line: string): string => maskOutbound(line).replace(/(["'`])(?:(?!\1).)*\1/g, () => "***").replace(/(:=|=|:|\b(?:pass(?:word|wd|phrase)?|pwd|secret|token|bearer|basic|key)(?=\s+[^\s:=]))(\s*)\S.*$/i, (_m, at: string, gap: string) => `${at}${gap}***`)
  .replace(/[^\s:=*]{6,}/g, (w) => (/\d/.test(w) || (w.length >= 20 && !/^[A-Z_.]+$|^[a-z_.]+$/.test(w)) ? "***" : w)).trim().slice(0, 120);
export const scanWhy = (c: Obj, lineAt: (f: string, n: number) => string = () => ""): { secret_matches?: string[]; reason?: string } => c.name !== "security scan" || c.result !== "fail" ? {} : {
  ...(Array.isArray(c.secret_matches) ? { secret_matches: (c.secret_matches as unknown[]).filter((x): x is string => typeof x === "string") } : {}),
  ...(typeof c.reason === "string" && c.reason ? { reason: [...(strs(c.secret_matches).length ? [`secret match: ${strs(c.secret_matches).map((m) => { const at = /^(.*):(\d+)$/.exec(m), l = at ? maskedLine(lineAt(at[1]!, Number(at[2]))) : ""; return l ? `${m} (${l})` : m; }).join(", ")}`] : []), ...scanRules(c).map((x) => `secure-scan: ${x}`)].join("; ") || c.reason } : {}),
};
/** The HIGH rules a failed scan names ("shell-injection: agent.ts:2"), apart from its secret matches. */
const scanRules = (c: { reason?: unknown }): string[] => { const m = /(?:^|; )secure-scan: (.*)$/s.exec(String(c.reason ?? "")); return m ? [m[1]!] : []; };
function checksOf(v: unknown, pc: ProvenanceCtx, preRed: readonly string[] = [], repoSkipped: readonly string[] = [], lineAt?: (f: string, n: number) => string): ReceiptCheck[] { // TEN-GATES-02: each check carries who authored its evidence (additive key)
  if (!Array.isArray(v)) return [];
  return v.filter((c): c is Obj => !!c && typeof c === "object").map((c) => ({
    name: String(c.name ?? ""),
    cmd: String(c.cmd ?? ""),
    ...(typeof c.cwd === "string" && c.cwd ? { cwd: c.cwd } : {}),
    ...(Array.isArray(c.argv) && c.argv.length && c.argv.every((a) => typeof a === "string") ? { argv: c.argv } : {}),
    result: c.result === "pass" || (c.result === "fail" && c.owner !== "harness") ? c.result : "not_run" as const, // never-worse-than-raw floor: a gate that failed for a harness reason is not a code failure; it seals not_run (NOT PROVEN), never FAILED
    ...(typeof c.duration_s === "number" ? { duration_s: c.duration_s } : {}), ...(c.owner === "harness" && c.result !== "pass" ? { owner: "harness" as const } : {}), provenance: checkProvenance(String(c.name ?? ""), pc), ...(typeof c.n === "number" ? { n: c.n } : {}), ...(typeof c.count === "string" ? { count: c.count } : {}), ...(c.result === "fail" && preRed.includes(String(c.name ?? "")) ? { pre_red: true as const } : {}), ...(c.result !== "pass" && c.result !== "fail" && repoSkipped.includes(String(c.name ?? "")) ? { repo_skipped: true as const } : {}), ...scanWhy(c, lineAt), // pre_red (FC-PR-BODY-PUBLIC-HYGIENE); n: TEN-GATES-03-F1 verify --require-exogenous counts only executed proof (n > 0); additive like provenance
  } as ReceiptCheck)); // a duration is the check's own measured time, or it is left out
}

/** An existing named assertion must stand alone and match the actual file
 *  check. The sealer and the signed receipt reader use the same test. */
export function priorCase(proof: ProofBlock, checks: readonly ReceiptCheck[], required?: string): string | null {
  const measured = readProof({ proof });
  if (proof.children !== undefined || proof.stands !== true || !measured?.stands || measured.by !== proof.by) return null;
  for (const c of proof.candidates) {
    if (required !== undefined && c.id !== required) continue;
    if (c.reading !== "old-test" || c.author !== "old" || c.before !== "assertion" || c.after !== "pass" ||
        !c.statement?.text.trim() || !Number.isSafeInteger(c.statement.line) || c.statement.line < 1 || !c.rests_on?.kept.some((s) => s.trim()) ||
        c.rests_on.invented.length || !Array.isArray(c.unentered) || !proofStands([c]).ok) continue;
    if (proof.candidates.filter((other) => other.id === c.id).length !== 1) continue;
    const files = checks.filter((check) => {
      const at = check.name.indexOf(":"), file = check.name.slice(at + 1);
      return at > 0 && reportsCases(check.name.slice(0, at)) && !!file && c.id.startsWith(file + " > ") && c.id.slice(file.length + 3).trim();
    });
    const check = files[0];
    if (files.length === 1 && check?.provenance === "exogenous" && isExecutedProof(check) && Number.isSafeInteger(check.n) && !check.repo_skipped && !check.pre_red) return c.id;
  }
  return null;
}

/** The entire request must be one explicit link. A partial title, another
 *  line, an extra link or even a sentence before the link adds other work. */
export function soleCheck(task: string): string | undefined {
  if (!task.startsWith("[check: ") || task.length > 500 || /[^\S ]|[\p{Cc}\p{Cf}]/u.test(task)) return undefined;
  const { text, links } = splitLinks(task), id = links[0];
  return !text && links.length === 1 && id && task === `[check: ${id}]` && /^[^\s>\[\]]+ > [^\s\[\]](?:[^\[\]]*[^\s\[\]])?$/.test(id) ? id : undefined;
}

export function renderReceiptMd(r: Receipt): string {
  const sig = r.verification.jwt ? `SIGNED (kid ${r.verification.kid})` : "UNSIGNED", ln = (c: ReceiptCheck): string => `- ${checkResultLabel(c.result, c.pre_red === true, c.repo_skipped === true)}: ${c.name} (\`${c.cmd}\`${typeof c.duration_s === "number" ? `, ${c.duration_s}s` : ""})`, sec = (h: string, cs: ReceiptCheck[]): string[] => [h, ...(cs.length ? cs.map(ln) : ["- none"])], indep = (c: ReceiptCheck): boolean => c.provenance === "exogenous" || c.provenance === "independent"; // TEN-GATES-02: a receipt without provenance keeps the single Checks section
  // E-69: never $0.00 for an unpriced run; "partial" when some but not all sessions were priced.
  const usd = r.cost.usd === 0 && r.cost.total_sessions === 0 ? NO_MODEL_COST : r.cost.usd !== null
    ? usdText(r.cost.usd)
    : r.cost.measured_sessions > 0
      ? partialCostText(r.cost.partial_usd, r.cost.measured_sessions, r.cost.total_sessions)
      : "not measured";
  const listSec = (title: string, lines: readonly string[] | undefined): string[] => (lines?.length ? ["", title, ...lines.map((l) => `- ${sanitizeReason(l)}`)] : []);
  const numbers = receiptNumbers(r);
  return [
    `## Loki receipt: ${labelWords(r.verdict)}`,
    "",
    ...(r.own_proof?.ok ? [`- Proof of the change: ${r.own_proof.steps.length} step(s) of the proof script pass on the change and fail in a copy of the checkout without it${r.own_proof.built ? " (after a build there)" : ""}: ${r.own_proof.steps.slice(0, 3).join("; ")}`] : []),
    ...(r.could_not_run?.length ? [`- Could not run here, on the original code either: ${r.could_not_run.join(", ")} (the change is proved by its own test, which fails before the change and passes after it)`] : []),
    ...(r.verdict === "SPEC_CONFLICT" && r.spec_conflict_reason ? [`- Reason: \`${r.spec_conflict_reason}\``] : []),
    `- Run: ${r.run_id}`,
    ...statementLines(r),
    ...(r.verified_by ? [
      ...((r.verdict === "VERIFIED" || r.verdict === "ALREADY_SATISFIED") && r.verified_by.proved_by !== "none"
        ? [`- Verified by: ${r.verified_by.proved_by}`] : []),
      `- Checks run: ${r.verified_by.ran.join(", ")}`,
    ] : []),
    `- Base: ${r.base_sha}  Head: ${r.head_sha}`,
    `- receipt_sha256: ${r.receipt_sha256}`,
    `- Signature: ${sig}`,
    `- Provider: ${r.provider} (${r.model})  Cost: ${usd}${storedOdd(r.cost) ? ` (${storedOdd(r.cost)!.text})` : ""}  Wall: ${r.time.wall_s}s (stages)  Total to seal: ${hooks.time?.reconciled(r.time) ?? "NOT RECORDED"}${(hooks.time?.reconciled(r.time) ?? null) === null ? "" : "s"}`,
    ...(r.cost.tokens_measured ? [`- Tokens: partial: ${r.cost.input_tokens} input / ${r.cost.output_tokens} output for ${r.cost.tokens_measured.k} of ${r.cost.tokens_measured.n} sessions`] : []),
    ...(r.mutation_proof ? [`- ${r.mutation_proof}`] : []),
    ...listSec("### Implement attempts", r.attempts),
    ...listSec("### Numbers", numbers.said),
    ...listSec("### Numbers that got worse", numbers.worse),
    ...(r.model_policy ? policyStatementLines(r.model_policy) : []),
    "",
    ...(r.checks.some((c) => c.provenance !== undefined) ? [...sec("### Agent-independent checks", r.checks.filter(indep)), "", ...sec("### Agent-authored / advisory checks", r.checks.filter((c) => !indep(c)))] : sec("### Checks", r.checks)),
    "",
    ...(r.evidence.length ? ["### Evidence (already-satisfied)", ...r.evidence.map((e) => `- ${e}`), ""] : []),
    "### NOT PROVEN",
    ...collapseNotProven(r.not_proven).map((n) => `- ${sanitizeReason(n)}`), ...(r.not_applicable?.length ? ["", "### N/A (not applicable, or not selected by risk tier)", ...r.not_applicable.map((n) => `- ${sanitizeReason(n)}`)] : []),
    "",
  ].join("\n");
}

/** The .txt files that say what an install or a build does. */
export const installText = (f: string): boolean => /(?:^|\/)(?:[^/]*(?:requirements|constraints)[^/]*\.txt|(?:requirements|constraints)\/[^/]*\.txt|CMakeLists\.txt)$/i.test(f);
/** A review hold the reviewer and the builder could not settle is the person's question; every other one is about the change. */
const reviewCause = (note: string): Cause => (note.startsWith(QUESTION_OPEN) ? "person" : "change");
/** Why verify left a line unproven: the rule that knows it, else what the line itself says; what neither names is Loki's own to explain. */
const verifyCause = (n: string): Cause => causeOfKind(ruleOf(n) ?? "") ?? (/^fix round\b.* changed nothing|: failed in an earlier verify |^holdout check failed/.test(n) ? "change" : /\bbase\b|not run here|\binstall|not found/i.test(n) ? "environment" : "loki");
/** Why a check gave no result. The machine's only when the reason shows it; Loki's when it stopped or could not read the check itself. Anything else (a test that
 *  never ended, a file whose tests are all skipped, a failure with its service up) was not measured without the change, so it is the change's to answer. */
export const notRunCause = (c: { owner?: unknown; reason?: unknown } | undefined): Cause => { const r = String(c?.reason ?? ""); return c?.owner === "harness" ? "loki" : NOT_HERE.test(r) ? "environment" : r.startsWith(NO_TESTS_REASON) || r.startsWith(HUNG_LEAD) || /^(?:stopped after|timed out)|^Loki (?:started|ran) /.test(r) ? "change" : "loki"; };
/** E5: the harness session stops (implement, then each fix round) for the receipt. */
export const sessionCaps = (o: Partial<Record<string, Obj>>): string[] => [...(typeof o.implement?.session_cap === "string" ? [`implement: ${o.implement.session_cap}`] : []), ...strs(o.fix?.session_caps)];
export const sealStage: Stage = {
  name: "seal",
  ...STAGE_BUDGETS.seal,
  extraLimitS: (c) => reviewExtraLimitS(c) + (proofRerunOn() && existsSync(withheldFile(c.runDir, PROOF_SCRIPT)) ? proofRerunS() + 60 + (proofBaseOn() ? proofRerunS() + 240 : 0) : 0) + 260, // lazy: xreview and seal import each other transitively; plus Loki's own proof re-run and the acceptance line check (two calls at most)
  async run(ctx: RunContext, signal?: AbortSignal): Promise<StageResult> { const ev = await evaluateSeal(ctx, signal, await (await import("../review_since.ts")).reviewSince(ctx)); return "failed" in ev ? ev.failed : ev.publish(); },
};
/** RW-03: what evaluateSeal hands back. `verdict` is the label before publish (publish can only lower it: a Wall test that fails at its committed path);
 *  `reasons` are the structured kinds that held it below VERIFIED; `notProven` the open lines known at that point (the receipt's full list, disclosures
 *  included, is assembled at publish). `publish` runs once: the Wall child commit and its re-run, the repo card, the receipt files and signature, the run
 *  history row, the lesson records, the sealed hook and receipt.sealed. Calling evaluateSeal again without publishing writes none of those. */
export interface SealEvaluation { verdict: Verdict; reasons: CapReason[]; notProven: string[]; publish(): Promise<StageResult>; review: SealReview | null; defects: Defect[] /* the ledger as this reading left it, also when no review stands behind it */ }
/** CLOSURE-FOLLOW (#842): the review one reading hands the next, so the reading after a closure round reads only what the round changed. Set only when a model
 *  read the whole change at `head` (a full read, or a follow-up merged onto one: followMerged). `depth`: follow-ups since the full read; `costs`: their reviewer
 *  cost ids, so the published reading still counts what the earlier reads cost. */
export interface SealReview { head: string; xr: CrossReview; depth: number; costs: string[]; defects: Defect[] /* the ledger of reviewer findings as this reading left it: the next reading starts from it, and a finding is closed only by an edit of its place or a check Loki ran */ }
/** REVIEW-REREAD: only a delta that touches a file of the change is read again. The recorded tree is the worktree's (implement), the sealed one the commit's,
 *  so files the commit left out differ with no code change; a reviewer told "the author changed the code" over such a delta could close a hold whose code
 *  never moved. False when the delta cannot be computed. */
async function rereadTouchesChange(repoDir: string, from: string, head: string, rawDiff: readonly string[]): Promise<boolean> {
  const d = await safeGitRun(repoDir, ["diff", "--name-only", "-z", "--no-renames", from, head, "--", ".", EXCLUDE_LOKI], { timeoutMs: 20000 }).catch(() => null);
  if (!d || d.exitCode !== 0) return false;
  const changed = new Set(rawDiff.filter((_, i) => i % 2 === 1));
  return d.stdout.split("\0").some((f) => f !== "" && changed.has(f));
}
/** REVIEW-REREAD: one read per run for the same recorded tree, findings and sealed head, so a second reading of an unchanged head (closure, publish) gets the
 *  same answer and a reviewer's variance never reads as progress. Only a usable read is kept. */
const REREAD_SEEN = new Map<string, CrossReview>();
async function rereadOnce(runDir: string, rr: { from: string; findings: readonly string[] }, head: string, read: () => Promise<CrossReview | null>): Promise<CrossReview | null> {
  const key = JSON.stringify([runDir, rr.from, head, rr.findings]), had = REREAD_SEEN.get(key); if (had) return had;
  const r = await read(); if (modelReviewRan(r)) REREAD_SEEN.set(key, r); return r;
}
const LEVEL_RANK: Record<string, number> = { pass: 0, flag: 1, block: 2 };
/** CLOSURE-FOLLOW (#842): the earlier reading's review `prev` carried through the follow-up read `fr` of what changed since it. Each earlier note the follow-up
 *  lists as still open is kept word for word with its kind (so a round that closed nothing reads the same holds), then the follow-up's own notes; the level is
 *  the worse of the follow-up's and, when an earlier note stays open, the earlier one. Null (read the whole change again) when the follow-up did not run, was
 *  not a model read, or did not say which earlier notes stay open, or when the earlier review may hold findings its capped notes do not show (notesCapped), or
 *  was a flag or a block with no note to keep or close (nothing to re-judge: a clean follow-up would lift a hold it never judged). Pure. */
export function followMerged(prev: CrossReview, fr: CrossReview | null): CrossReview | null {
  if (!modelReviewRan(fr) || (prev.notes.length > 0 && !Array.isArray(fr.still_open)) || notesCapped(prev.notes.length, prev.reasons?.length ?? 0) || (prev.level !== "pass" && prev.notes.length === 0)) return null; // the notes are a capped view (parseReview MAX_NOTES): a finding past the cap could never be named still open
  const keep = new Set(fr.still_open ?? []), kept = prev.notes.flatMap((_, i) => (keep.has(i + 1) ? [i] : [])), { still_open: _so, places: _pl, coverage: _c, ...rest } = fr, coverage = coverageMerged(prev.coverage, fr.coverage);
  const level = kept.length && (LEVEL_RANK[prev.level] ?? 0) > (LEVEL_RANK[fr.level] ?? 0) ? prev.level : fr.level, reasons = [...(kept.length ? prev.reasons ?? [] : []), ...(fr.reasons ?? [])];
  const places = [...kept.flatMap((i, k) => (prev.places ?? []).filter((p) => p.n === i + 1).map((p) => ({ ...p, n: k + 1 }))), ...(fr.places ?? []).map((p) => ({ ...p, n: p.n + kept.length }))]; // n is the note's place in the merged list
  return { ...rest, ...(coverage ? { coverage } : {}), level, notes: [...kept.map((i) => prev.notes[i]!), ...fr.notes], ...(prev.kinds || fr.kinds ? { kinds: [...kept.map((i) => prev.kinds?.[i] ?? null), ...fr.notes.map((_, i) => fr.kinds?.[i] ?? null)] } : {}), ...(reasons.length ? { reasons } : {}), ...(places.length ? { places } : {}) };
}
/** verify's checks as they stand on the sealed tree: a test file of the change that ran no test in verify gets the result Loki's own run of the proof has for
 *  it (proof_rerun.ts testFileResult). The stored outputs are never written. */
async function settleUnrun(ctx: RunContext, rawDiff: readonly string[], wall: readonly string[], rerun: () => Promise<unknown>, signal?: AbortSignal): Promise<Obj[]> {
  const raw = rawChecks(ctx.outputs()), own = new Set(rawDiff.filter((f, i) => i % 2 === 1 && isTestFile(f) && !wall.some((w) => w.endsWith(f)))), todo = raw.filter((c) => ranNoTest(c) && own.has(fileOfCheck(String(c.name))));
  if (!todo.length) return raw;
  await rerun(); const tree = resultTree(ctx.repoDir), api = loadProjectApi(ctx.repoDir), out = new Map<Obj, Obj>();
  for (const c of todo) { const path = fileOfCheck(String(c.name)), tc = commandFor({ runner: String(c.name).split(":")[0] as RunnerName, path }, ctx.repoDir, api), x = { ...c }; settleCheck(ctx, "seal", x, await testFileResult(ctx.repoDir, ctx.runDir, tree, { path, cmd: tc.cmd, args: tc.args, cwd: tc.cwd }, signal)); out.set(c, x); }
  return raw.map((c) => out.get(c) ?? c);
}
/** `since`: CLOSURE-FOLLOW, the review of the reading a closure round started from (machine.ts closeOpenItems); absent, the whole change is read. */
export async function evaluateSeal(ctx: RunContext, signal?: AbortSignal, since?: SealReview | null): Promise<{ failed: StageResult } | SealEvaluation> {
    const sealSteps: { step: string; seconds: number; reused?: true }[] = [], timed = async <T>(step: string, fn: () => Promise<T>): Promise<T> => { const t0 = Date.now(); try { return await fn(); } finally { sealSteps.push({ step, seconds: Math.round((Date.now() - t0) / 100) / 10 }); } }; // D6: what seal reran, and for how long
    const o = ctx.outputs(), stale = staleAtSeal(ctx.repoDir, ctx); if (stale.length) return { failed: { status: "failed", data: { stale_wall_revisions: stale.map((r) => r.rev) }, reason: staleReason(stale) } };
    const refused = str(o.commit?.refused_sha), top = refused ?? (await git(ctx, ["rev-parse", "HEAD"])).out.trim(), /* a change the commit hook refused is read as the commit it would have been, never as an empty one */ wallDone = refused === null && await wallChild(g(ctx), ctx.runId, ctx.repoDir, o.wall?.files); // FC-VERIFIED-PR-WITHOUT-ITS-TEST: a re-seal after the Wall child commit binds the product head again
    const head = wallDone ? (await git(ctx, ["rev-parse", "HEAD^"])).out.trim() : top;
    const tree = (await git(ctx, ["rev-parse", `${head}^{tree}`])).out.trim();
    // Plumbing, so repo/global config (diff.noprefix, color, textconv, ext diff, quotepath) cannot change the hash. A verifier recomputes it with exactly: git diff-tree -r -z --raw --no-renames --no-abbrev -O/dev/null <base> <head> -- . ':(exclude).loki'
    const diff = await safeGitRun(ctx.repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "-O/dev/null", ctx.baseSha, head, "--", ".", EXCLUDE_LOKI], { timeoutMs: 20000 });
    const diffOk = diff.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(head);
    // G5: the suite-skip note holds the run only while the skipped full-suite red holds a NEW failing id; once every id is excused as red on base the skip was right.
    // MERGED-IN (util/base_guard.ts mergedIn): what the run merged in from its target is not its change. From here on the change is read against the tree git writes for that merge, and
    // `whole` is the run on its real base, which the receipt's base and diff hash name. A merge with nothing of the run's own in it proves nothing, so it is never VERIFIED.
    const whole = ctx, unread: string[] = [], merged = diffOk ? mergedIn(ctx.repoDir, ctx.baseSha, head, o.intake, (why) => unread.push(MERGE_UNREAD_NOTE + why)) : null, mergeOnly = merged?.from.own_files.length === 0; ctx = readAgainst(ctx, merged);
    const ownDiff = merged ? await safeGitRun(ctx.repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "-O/dev/null", merged.base, head, "--", ".", EXCLUDE_LOKI], { timeoutMs: 20000 }) : diff;
    if (ownDiff.exitCode !== 0) return { failed: { status: "failed", data: {}, reason: "git could not compare the change with the merge it is built on" } };
    const verifyNotProven = [...unread, ...estateUnchecked(strs(o.verify?.changed_files), ctx.repoDir), ...(mergeOnly ? [MERGE_ONLY_NOTE] : merged?.lost ?? []), ...strs(o.verify?.not_proven).filter((n) => !(n === SUITE_FIX_SKIP_NOTE && !suiteSkipHolds(o.verify)))]; // E-98a B1: a section 4 key, trusted like checks/flaky below
    // D42 (3)/B1 (r2): not_run must never seal ALREADY_SATISFIED, same weight as a real base-tree failure.
    const base = (o.wall?.base_run ?? {}) as Obj;
    const wallNotRun = typeof base.not_run === "number" ? base.not_run : 0;
    const wallGreenOnBase = wallGreenOnBaseOf(o);
    // An uncomputable diff is treated like an empty one: nothing is proven changed.
    const oldRed = strs(o.verify?.pre_red_checks).filter((n) => n !== "holdout" && !n.startsWith("holdout:")), fineThere = merged && !mergeOnly && oldRed.length > 0 ? await timed("failing checks on the merged in target", () => passesOnTarget(whole, merged.from.theirs, rawChecks(o).filter((c) => c.result === "fail" && oldRed.includes(String(c.name))), signal ?? new AbortController().signal)) : [];
    const preRedChecks = oldRed.filter((n) => !fineThere.includes(n)); // a check the branch failed and the target passed is not old: the resolution had both sides to keep // A-112: recorded as fail, skipped by the verdict; a held-out Wall check is never excused as pre-existing red
    const wallRel = (Array.isArray(o.wall?.files) ? (o.wall.files as Obj[]) : []).map((f) => String(f.path)), repoSkipped = strs(o.verify?.skipped_on_base).filter((n) => !wallRel.some((w) => w === n.slice(n.indexOf(":") + 1) || w.endsWith(`/${n.slice(n.indexOf(":") + 1)}`))); // FC-REPO-SKIPPED-TEST-DOWNGRADES: verify measured zero tests on base and head for an untouched file; a Wall file is never excused, even if listed
    let rerunMemo: Promise<ProofRerun | null> | null = null; const rerun = (): Promise<ProofRerun | null> => (rerunMemo ??= (async () => { const c = cachedRerun(ctx.repoDir, ctx.runDir); if (c) { sealSteps.push({ step: "proof script on the change", seconds: 0, reused: true }); return c; } return timed("proof script on the change", () => rerunProof(ctx.repoDir, ctx.runDir, signal)); })()); // one re-run of the kept script on the change, shared by the acceptance lines and the own proof
    const lineOf = (f: string, n: number): string => { try { return readFileSync(join(ctx.repoDir, f), "utf8").split("\n")[n - 1] ?? ""; } catch { return ""; } };
    // A-119 (EXP-0001): a delete, rename (--no-renames shows D plus A) or weakening edit of a pre-existing test file is NOT VERIFIED; an added case is not.
    const rawDiff = diffOk ? ownDiff.stdout.split("\0").filter(Boolean) : [], pctx: ProvenanceCtx = { addedFiles: rawDiff.flatMap((m, i) => (i % 2 === 0 && m.trim().split(" ").pop() === "A" && rawDiff[i + 1] ? [rawDiff[i + 1]!] : [])), wallFiles: Array.isArray(o.wall?.files) ? (o.wall.files as Obj[]).map((f) => String(f.path)) : [], modifiedFiles: rawDiff.flatMap((m, i) => (i % 2 === 0 && m.trim().split(" ").pop() !== "A" && rawDiff[i + 1] && isTestFile(rawDiff[i + 1]!) ? [rawDiff[i + 1]!] : [])) }, vraw = await settleUnrun(ctx, rawDiff, pctx.wallFiles, rerun, signal), checks = checksOf(vraw, pctx, preRedChecks, repoSkipped, lineOf); // TEN-GATES-02: A = added in this run
    const weakTests: string[] = [];
    for (let i = 0; i + 1 < rawDiff.length; i += 2) { const st = rawDiff[i]!.trim().split(" ").pop() ?? ""; if (st !== "A" && isTestFile(rawDiff[i + 1]!) && testFileWeakened(ctx.repoDir, ctx.baseSha, head, rawDiff[i + 1]!, st, loadTaskText(ctx, str(o.intake?.task) ?? undefined))) weakTests.push(rawDiff[i + 1]!); } // an edit that only adds cases or tightens assertions is kept and uncapped (EXP-0001)
    const twOn = testWeakeningOn(), tw = twOn ? testWeakening(ctx.repoDir, ctx.baseSha, head, rawDiff.flatMap((m, i) => (i % 2 === 0 && rawDiff[i + 1] ? [{ status: m.trim().split(" ").pop() ?? "", rel: rawDiff[i + 1]! }] : []))) : []; // E10 TEST WEAKENING (LOKI_E10_TEST_WEAKENING=0 opts out): a deleted or skipped pre-existing case with no replacement holds; the rest is reported
    for (const f of weakeningHeldFiles(tw)) if (!weakTests.includes(f)) weakTests.push(f);
    if (twOn) ctx.emit("test.weakening", "seal", { findings: tw.length, held: weakeningHeldFiles(tw).length, ...((r) => (r.length ? { new_mock_refused: r } : {}))(takeWeakMockRefusals()) }); // new_mock_refused: why the tightened new-module mock rule kept the cap (LOKI_E10_WEAK_MOCK_NEW)
    const rcNotes = diffOk ? [...runnerConfigNotes(ctx.repoDir, ctx.baseSha, head, rawDiff.filter((_, i) => i % 2 === 1), signal), ...addedSymlinkNotes(rawDiff, str(o.plan?.plan)), ...misplacedNamedNotes(str(o.intake?.task) ?? "", rawDiff, ctx.repoDir, head)] : []; // D86 FC-09: runner config or a file it loads changed
    // Class C: an advisory for a change the plan declared, or a link a passing Wall requires, is disclosed (suffix below), never a cap; any undeclared change keeps capping.
    const decl = splitDeclaredAdvisories([...rcNotes, ...verifyNotProven], { repoDir: ctx.repoDir, runDir: ctx.runDir, baseSha: ctx.baseSha, rawDiff, planFiles: readPlanScope(ctx.runDir), wallPaths: wallRel, task: str(o.intake?.task) ?? "", head, wallPassedN: o.verify?.wall_passed === true && vraw.some((c) => c.result === "pass" && typeof c.n === "number" && c.n > 0 && wallRel.some((w) => String(c.name).endsWith(`:${w}`) || String(c.name).includes(w))) });
    const sysProvided = (): boolean => { if (!systemProvidesOn()) return false; const [py, kind] = resolveTool(ctx.repoDir, "python", "python3", "python", "pytest"); return kind === "system" && systemProvidesDeclared(ctx.repoDir, head, py, plainTestEnv()); }; // SYSTEM-PROVIDES-DEPS: the same resolution runnerCmd gave the pytest checks; lifts only on the system interpreter
    const sysCase: "none" | "provided" | null = !verifyNotProven.includes(SYSTEM_INTERP) ? null : !declaresPythonEnv(ctx.repoDir, head) ? "none" : sysProvided() ? "provided" : null;
    const sysInfo = sysCase ? SYSTEM_INTERP : null; // HONEST-VERIFIED: no dependency manifest means the system interpreter is the project's own, so a pass on it is a pass (informational, never a cap); SYSTEM-PROVIDES-DEPS: so is one that meets every declared runtime requirement
    const disclosedSet = new Set(decl.disclosed), capRc = rcNotes.filter((n) => !disclosedSet.has(n)), capVerify = verifyNotProven.filter((n) => !disclosedSet.has(n) && n !== sysInfo); const DECLARED_SUFFIX = " (declared by the plan or required by the passing Wall; disclosed, does not cap)";
    const grp = sealGroup(ctx.runDir, receiptSha256 as never); // D61-13: inert without group/manifest.json
    const live = checks.filter((c) => !(c.result === "fail" && preRedChecks.includes(c.name)) && c.repo_skipped !== true), executed = hasExecutedProof(vraw), noWall = !(Array.isArray(o.wall?.files) && o.wall.files.length > 0);
    const vCand = unrunnableCandidates(o, live); // UNRUNNABLE-CHECK: [] with the knob off; a candidate does not shut the fail-then-pass gate below, since that proof is what the rule requires
    const ftpGate = diffOk && !mergeOnly && !externalRun(o) && o.intake?.already_satisfied !== true && o.implement?.exit !== "already_done" && weakTests.length === 0 && !live.some((c) => c.result === "fail" && !vCand.includes(c.name)); // only a run that could still read VERIFIED pays for the base-tree runs; a check red on the base too (pre_red) is not this change failing, exactly as verdictOf reads it (FireLater#24 s1: a red frontend suite on base shut this gate, so the new backend tests never earned their fail-then-pass proof and a clean slice read NOT PROVEN)
    // E4 defect pin: a pure value replacement of an existing assertion that pins the wrong value the issue reports is listed as "value change (defect pin)", not weakened. It never counts as proof (an edited pre-existing test is agent-authored).
    const pinEdits = diffOk ? rawDiff.flatMap((m, i) => { const st = m.trim().split(" ").pop() ?? ""; const f = rawDiff[i + 1]; return i % 2 === 0 && st === "M" && f && isTestFile(f) && !weakTests.includes(f) ? defectPinEdits(ctx.repoDir, ctx.baseSha, head, f, loadTaskText(ctx, str(o.intake?.task) ?? undefined)) : []; }) : [];
    const pinFiles = new Set(pinEdits.map((e) => e.file));
    let csMemo: ReturnType<typeof codeSymbols> | null = null; const csOf = (): ReturnType<typeof codeSymbols> => (csMemo ??= codeSymbols(ctx, rawDiff, head));
    let ftpMemo: ReturnType<typeof failThenPass> | null = null; const ftp = (): ReturnType<typeof failThenPass> => (ftpMemo ??= csOf().then((cs) => timed("the change's own tests on the base commit", () => failThenPass(ctx, vraw, pctx, head, cs, loadTaskText(ctx, str(o.intake?.task) ?? undefined), pinFiles, rawDiff))));
    const listed = issueAcceptanceCapOn() ? issueAcceptanceOf(o.intake) : [], fromPlan = !mergeOnly && issueAcceptanceCapOn() && listed.length === 0 && issueRunBrief(ctx.provider, o.intake?.source, process.env) ? fallbackLines(o.plan, o.intake).lines : []; // an issue written in prose has no checklist: the plan's own acceptance lines stand in, so the same check, proof re-run and table apply; the receipt says which list was used
    const issueOwn = listed.length ? listed : fromPlan, needs = issueOwn.length ? neededOrUnread(ctx.repoDir) : []; // ISSUE-ACCEPTANCE (on by default, LOKI_E10_ISSUE_ACCEPTANCE=0 opts out): the issue's own lines decide the label
    const freshCan = !diffOk || rawDiff.some((f, i) => i % 2 === 1 && !isTestFile(f) && (!/\.(?:md|mdx|txt|rst)$/i.test(f) || installText(f))), issueAsks = issueOwn.length && needs.length && freshCan ? [...issueOwn, FRESH_INSTALL_ASK] : issueOwn; // no change, or one to tests or text alone, cannot break an install, so the line does not judge it (a diff that could not be read may); a repository that needs a database gets one more required line: the change works on a fresh install (the false VERIFIED of 2026-11-16 broke new-tenant creation and no diff reader could see it)
    const alreadyRun = alreadyDoneClaimed(o) && (!diffOk || diff.stdout === "") ? await rerunProof(ctx.repoDir, ctx.runDir, signal) : null;
    if (alreadyRun && issueAsks.length) { try { await gaugeProof(ctx.repoDir, ctx.runDir, ctx.baseSha, alreadyRun, issueAsks, signal); } catch { /* the number lines then read not measured */ } } // sets alreadyRun.gauges before the rule reads it
    const alreadyLines = alreadyRun ? alreadyRealLines(ruleStatus(issueAsks, alreadyRun, null, runNames(o.intake)), alreadyRun) : [], alreadyOk = alreadyDoneShown(o, alreadyRun) && alreadyLinesMet(alreadyLines); // ALREADY-DONE-SHOWN: Loki's own re-run on the unchanged tree
    { const s = unshown(o) ? null : thereStop(o), open = s && claimOpen(issueAsks, alreadyRun, runNames(o.intake)); if (s && open?.length) o.intake = { ...o.intake, issue_preflight: { ...(o.intake!.issue_preflight as Obj), stop: { ...s, shown: false, reason: notAllThere(open) } } }; } // a check that ran decides before a reading does: one line not shown, and the work is not "already there"
    // OWN-PROOF (G3 (a), LOKI_E10_OWN_PROOF, default on): the proof for any tool. Only for a run that could still read VERIFIED (the fail-then-pass gate) and only
    // when the runner-read proof found nothing: the kept proof script must pass on the change, pass in an untouched copy of the checkout, and print FAILED for a
    // repository-running step in a copy whose non-test files are put back to the base commit (proof_rerun.ts proofWithoutChange).
    const ownRevert = rawDiff.flatMap((m, i) => { const f = rawDiff[i + 1]; return i % 2 === 0 && f && !isTestFile(f) ? [{ path: f, added: (m.trim().split(" ").pop() ?? "") === "A" }] : []; });
    // OWN-PROOF-KEPT (#840), HIDDEN-START (#742): each step is handed to the last rule with who wrote it and what its command and its failure rest on (util/proof_facts.ts stepCandidate).
    const taskText = loadTaskText(ctx, str(o.intake?.task) ?? undefined), factsOf = async (): Promise<ReturnType<typeof changeFacts>> => changeFacts(ctx, await csOf(), taskText, head);
    const stepJudge = async (author: "separate" | "change" = proverWroteProof(o.implement) ? "separate" : "change"): Promise<StepJudge> => { const facts = await factsOf(); return (c, outcome, said, standIn, there) => stepCandidate({ cmd: c.cmd ?? "", args: codeArgs(c.cmd ?? ""), what: c.what, outcome, said, standIn, ...(there === undefined ? {} : { there }), author, ...facts }); };
    let ownMemo: Promise<OwnProof | null> | null = null; const own = (): Promise<OwnProof | null> => (ownMemo ??= (async () => { if (!(ftpGate && !alreadyRun && diff.stdout !== "" && ownProofOn())) return null; const h = await rerun(), judge = await stepJudge(), textOnly = !rawDiff.some((f, i) => i % 2 === 1 && holdsCode(f) && !isTestFile(f)) || ((await csOf()).commentsOnly && proverWroteProof(o.implement)); /* #826: a step that only reads a file shows a change of comments, when a session that did not write the change wrote it; the author's own never counts */ const looks = textOnly ? {} : lookRuns(ctx, await csOf(), rawDiff, head, taskText); return timed("proof script in copies of the checkout, with and without the change", () => proofWithoutChange(ctx.repoDir, ctx.runDir, ctx.baseSha, h, ownRevert, (loadProfile(ctx.repoDir)?.commands ?? []).filter((c) => c.kind === "build").slice(0, 1).map((c) => ({ cmd: c.cmd, cwd: "." })), signal, process.env, { readersCount: textOnly, judge, ...looks, undecided: strs((o.implement?.proof_author as Obj | undefined)?.undecided), outside: !proverWroteProof(o.implement) ? null : textOnly && outsideFacts() ? { ...outsideFacts()!, stated: [] } : outsideFacts() })); })());
    // THE WALL, on the base commit: written from the task before the code, so it is a check a separate session wrote. Its files passed on the change under this same interpreter, as failThenPass's did.
    let wallMemo: Promise<MutationProof> | null = null; const wallFilesOf = Array.isArray(o.wall?.files) ? (o.wall.files as { path: string }[]) : [], wallProof = (): Promise<MutationProof> => (wallMemo ??= csOf().then((cs) => mutationProof({ repoDir: ctx.repoDir, baseSha: ctx.baseSha, runDir: ctx.runDir, wallFiles: wallFilesOf, checks: vraw as { name: string }[], runner: (ms: number) => baseProofRunner(ms, reportedErrors(taskText), ctx.repoDir), stubs: addedStubs(cs.files) })));
    let factsMemo: { v: Outside | null } | null = null; const outsideFacts = (): Outside | null => (factsMemo ??= { v: outsideOf(ctx.repoDir, ctx.baseSha, taskText) }).v;
    const measured = (cs: readonly Candidate[], tests: readonly { path: string }[]): Promise<Candidate[]> => measuredOutside(ctx, vraw, head, taskText, outsideFacts(), cs, tests);
    const wallChecks = async (): Promise<Candidate[]> => { const passed = new Set(vraw.filter((c) => isExecutedProof(c as { result?: unknown; n?: unknown })).map((c) => String(c.name))), tests = testsOf(vraw, wallFilesOf.map((f) => (isAbsolute(f.path) ? relative(ctx.repoDir, f.path) : f.path))).filter((t) => passed.has(`${t.runner}:${t.path}`)); return tests.length === 0 ? [] : measured(plain(testCandidates({ mp: await wallProof(), tests, reading: "wall", author: "separate", ...(await factsOf()) })), tests); };
    // THE PROVE STAGE's scripts: a session that did not write the change wrote one for each ask, and each ran on the change and on a checkout of the base commit.
    const proveChecks = async (): Promise<Candidate[]> => { const r = o.prove as Partial<ProveRecord> | undefined, asks = r?.status === "ran" && r.base === "run" ? (r.asks ?? []).flatMap((a) => (a.result === "proved" && typeof a.base === "object" && typeof a.base.exit === "number" && a.base.exit !== NOT_RUN_HERE_EXIT ? [{ c: { item: a.id, what: a.text, ok: true, real: true as const, cmd: a.cmd_line, kind: "runner" as const }, base: a.base }] : [])) : []; if (asks.length === 0) return []; const head = asks.map((a) => a.c); return ownProofOf(head, head, asks.map(({ c, base }) => ({ item: c.item, what: c.what, ok: base.exit === 0, exit: Number(base.exit), out: base.tail, printed: base.tail })), false, 0, true, await stepJudge("separate")).candidates?.map((c) => { const a = asks.find((x) => c.id.endsWith(x.c.what.slice(0, 120))); return { ...c, beyond: beyondByText(outsideFacts()?.stated ?? [], a?.c.cmd ?? c.statement?.text ?? "", "", outsideFacts()?.prose ?? { values: ["?"], names: [] }), unentered: null }; }) ?? []; };
    // THE CHECKS FOR THE LAST RULE (util/label_gate.ts), cheapest first and no further than the first that stands: the Wall, the prove stage's scripts, the change's own tests, the steps of the kept proof script, then the tests that were there before.
    const held: Candidate[] = [], stands = (): boolean => proofStands(held).ok;
    let priorMemo: Promise<Candidate[]> | undefined;
    const requested = o.intake?.source === "text" && o.intake.task_sha256 === sha256(taskText) ? soleCheck(taskText) : undefined;
    const priorTests = () => priorMemo ??= timed("tests from before the change on the base commit", async () => {
      // An earlier batch can stop the search once a different case stands.
      const suffix = requested && ":" + requested.split(" > ")[0];
      const rows = suffix ? [...vraw].sort((a, b) => Number(String(b.name).endsWith(suffix)) - Number(String(a.name).endsWith(suffix))) : vraw;
      const found = await oldTests(ctx, rows, pctx, head, await csOf(), taskText, rawDiff);
      return requested ? found.sort((a, b) => Number(b.id === requested) - Number(a.id === requested)) : found;
    });
    let gatherMemo: Promise<boolean> | null = null; const gather = (): Promise<boolean> => (gatherMemo ??= (async () => {
      const take = (cs: readonly Candidate[]): boolean => { held.push(...cs.map((c) => (c.author === "change" ? c : { ...c, beyond: c.beyond ?? "not known" as const, unentered: c.unentered ?? null }))); return stands(); }; // what nobody measured is said to be unmeasured, so the last rule holds it
      const wall = noWall ? [] : await wallChecks();
      if (take(wall) || take(await proveChecks())) return true;
      if (!ftpGate) return stands();
      if (take((await own())?.candidates ?? []) || take((await ftp()).candidates)) return true;
      return take(await priorTests());
    })());
    const exoProof = hasExogenousProof(vraw, pctx), there = alreadyOk || (exoProof && !unshown(o)); // `there`: for a claim that the work was already done only, FC-16: an executed pass that no agent of this run wrote (TEN-GATES-02, D104). It also passes without a change, so it never shows one
    const pinLift = !isOff(process.env["LOKI_E10_DEFECT_PIN"]); // on by default, =0 opts out: lifts the cap only for the exact pinned file:line of a pure value replacement; the rewritten file never counts as proof and the receipt note is always on
    const pinDropped = pinDroppedNotes(verifyNotProven, pinEdits, pinLift);
    const uncoveredAfterLimit = o.implement?.exit === "killed" ? strs(o.verify?.uncovered_changed) : []; // FC-21b: changed code no passing impacted check covered; limit path only
    const leanCtx: { pctx: ProvenanceCtx; ftp: () => Promise<boolean>; proved?: string[] } | null = noWall ? { pctx, ftp: gather } : null;
    const { lean: leanGap, pub: pubGap } = diffOk ? await symbolGaps(ctx, o, rawDiff, head, vraw, leanCtx) : { lean: [], pub: [] }, leanProved = leanCtx?.proved ?? []; // FC-LEAN-VERIFIED-WITHOUT-CHANGED-SYMBOL; HONEST-VERIFIED-2
    const wpAll = publishableWall(ctx.repoDir, ctx.runDir, o, process.env, loadTaskText(ctx, str(o.intake?.task) ?? undefined)); // pure read of the sealed copies; publishing still happens only on VERIFIED
    // LINT-OWN: a run whose only red checks are lint errors its own change introduced (verify's own_lint), with a passing test and no other red, is held at NOT PROVEN
    // with each lint line in NOT PROVEN: verdictOf reads those checks as not passed (never VERIFIED) instead of failed (never FAILED on a change every test passes).
    const scan = live.find((c) => c.name === "security scan" && c.result === "fail"), scanOnlySecrets = !!scan?.secret_matches?.length && scanRules(scan).length === 0, ownLint = new Set([...strs(o.verify?.own_lint), ...(scanOnlySecrets ? ["security scan"] : [])]), openLint = live.filter((c) => c.result === "fail" && ownLint.has(c.name));
    const lintOnly = openLint.length > 0 && live.every((c) => c.result !== "fail" || ownLint.has(c.name)) && live.some((c) => c.result === "pass" && !c.name.startsWith("lint:"));
    const liveV = lintOnly ? live.map((c) => (openLint.includes(c) ? { ...c, result: "not_run" as const } : c)) : live;
    const lintOpenNotes = lintOnly ? openLint.filter((c) => c !== scan).map((c) => `lint error the change introduced, still failing after the fix rounds: ${c.name}: ${String(((Array.isArray(o.verify?.checks) ? (o.verify!.checks as Obj[]) : []).find((x) => x.name === c.name)?.first_error) ?? "see the check output").slice(0, 200)} (every test passed; the label is held at NOT PROVEN)`) : [];
    const scanNotes = scan ? [...(scan.secret_matches?.length ? [`the security scan found a possible secret at ${String(scan.reason ?? "").split("; secure-scan: ")[0]!.replace(/^secret match: /, "")}. Loki does not push this change. If it is a real key, take it out and replace it; if it is not, look at the line and push the branch by hand`] : []), ...scanRules(scan).map((x) => `the security scan found a high risk pattern: ${x}. Change that line, then run loki start on this task again`)] : [];
    const verdict0a: Wanted = capGroupVerdict(verdictOf(o, liveV, !diffOk || diff.stdout === "", capVerify.some((n) => !pinDropped.has(n)) || weakTests.length > 0 || capRc.length > 0, wallGreenOnBase, there, targetProofOf(o.verify), uncoveredAfterLimit, [...leanGap, ...pubGap], wpAll.notes, wpAll.clauseGap), grp);
    // UNRUNNABLE-CHECK: applied here, before every later step, so supply, review, open notes and the publish can still only lower the label.
    const vLifted = vCand.length > 0 && verdict0a === "NOT_PROVEN" && ftpGate ? unrunnableLifted({ o, checks: liveV, vraw, verdict: verdict0a, proof: await (async () => { const f = await ftp(); if (f.ok) return f; const w = await own(); return w?.ok ? { ok: true, files: rawDiff.filter((x, i) => i % 2 === 1 && isTestFile(x) && w.cmds.some((c) => stepNamesFile(c, x))), steps: w.steps.length } : f; })() /* own proof: the changed test files a counted step's command names are the proved ones */, notes: capVerify.filter((n) => !pinDropped.has(n)),
      rest: (cs, ns) => capGroupVerdict(verdictOf(o, cs, !diffOk || diff.stdout === "", ns.length > 0 || weakTests.length > 0 || capRc.length > 0, wallGreenOnBase, there, targetProofOf(o.verify), uncoveredAfterLimit, [...leanGap, ...pubGap], wpAll.notes, wpAll.clauseGap), grp) }) : { names: [], notes: [] };
    const vLift = vLifted.names, wanted: Wanted = vLift.length > 0 ? "VERIFIED" : verdict0a;
    // T10: supply-chain guard, and the known-holes proof of the same change (supply/hole_proof.ts). Asked before the label so that a scan can hand in its check; it can only lower.
    const changedNow = rawDiff.filter((_, i) => i % 2 === 1), depsRec = o.verify?.deps_fresh as { needed?: unknown; fresh?: unknown; ok?: unknown } | undefined;
    const supply = await supplyGuard(ctx.repoDir, changedNow, readDeclared(ctx.repoDir), process.env, { holes: { base: ctx.baseSha, task: taskText ?? null, install: depsRec ? { needed: depsRec.needed === true, fresh: depsRec.fresh === true, ok: depsRec.ok === true } : { needed: installNeededFor(changedNow), fresh: false, ok: false }, rule: null, checks: { green: vraw.some((c) => c.result === "pass") && !vraw.some((c) => c.result === "fail") } } });
    if (supply.block?.holes) held.push(...(holeCandidates(supply.block.holes) as Candidate[]));
    if (wanted === "VERIFIED" || (!there && ftpGate)) await gather();
    const verdict0: Verdict = label(wanted, held); // asked here so that a change with no such check pays for no review; the last word is verdict3
    const fc = failureClasses(o); // recorded on the receipt, never read by the label
    // T10: supply-chain guard. A nonexistent new dependency blocks VERIFIED (a too-new one only warns unless LOKI_SUPPLY_MIN_AGE_DAYS is set); an unreachable registry only records NOT PROVEN.
    const verdict1: Verdict = sealOnlyPass() && verdict0 === "VERIFIED" ? "NOT_PROVEN" : supplyVerdict(verdict0, supply); // BACKSTOP-SEAL: a tree sealed after a time-limit kill is never VERIFIED
    // REVIEW-REREAD (#842): the implement loop's open review findings whose code changed after its last read are read again, from that read's tree to this one; without a usable read they hold as before (closure.ts reviewHoldsAfter)
    // THE LEDGER of reviewer findings (util/label_gate.ts): what the earlier reading, the build loop, an earlier receipt of this change and the pull request this run goes on with left open, whole and by id. A follow-up read is given each by id and, where a check of this run carries the id, that check.
    const changeFiles = rawDiff.filter((_, i) => i % 2 === 1), goneOn = await import("../../commands/issues_run.ts").then((m) => m.readContinue(ctx.runDir)).catch(() => null);
    const before = o.implement?.checked_change as import("./xreview.ts").CheckedChange | undefined, brought = mergeDefects(before?.defects ?? [], !goneOn ? [] : goneOn.defects ? storedDefects(goneOn.defects, goneOn.head_sha) : carriedFindings({ tree: goneOn.head_sha, not_proven: goneOn.holds }));
    const earlierL = mergeDefects(mergeDefects(mergeDefects(readLedger(ctx.runDir), since?.defects ?? []), defectsOfState(o.implement?.review_state)), brought);
    const sameFiles = sameForFinding(ctx.repoDir, changeFiles);
    const checkOf = (d: Defect): Candidate | undefined => held.find((x) => x.id.includes(d.id) && whyNot(x) === ""), defectChecks = new Map<string, string>(); for (const d of earlierL) { const c = checkOf(d); if (c) defectChecks.set(d.id, `${c.statement?.text ?? c.id} (it fails without the change and passes with it)`); }
    // What a reader can settle now: a finding still open here (also one closed on other files than these) whose place was edited since it was last found, or that has a check of its own. Each is asked by id, once per reading.
    const due = openDefects(earlierL, tree, held, sameFiles).filter((d) => defectChecks.has(d.id) || placeEdits(ctx.repoDir, d, tree, changeFiles).length > 0).map((d) => ({ ...d, closed: null })), askedOf = (texts: readonly string[]): Defect[] => due.filter((d) => texts.some((t) => sameFinding(t, d.text)));
    const rsState = o.implement?.review_state, rsRe = reviewReread(rsState, tree), rsRead = rsRe && (await rereadTouchesChange(ctx.repoDir, rsRe.from, head, rawDiff)) ? await rereadOnce(ctx.runDir, rsRe, head, () => timed("review of the code changed after the run's last review", () => crossReview(ctx, verdict1, head, signal, false, { from: rsRe.from, earlier: rsRe.findings, n: 90, defects: due, checks: defectChecks }))) : null, revHolds = reviewHoldsAfter(rsState, rsRe, rsRead);
    const reusedRead = sealReuse(o.implement?.review_state, tree, process.env) ? (o.implement!.review_state as { read: Obj }).read : null; // SEAL-REUSE (#702, #691): the implement loop's last read saw this tree and blocked it; the label is held, so no second review is paid for
    const unchanged = !reusedRead && sameChange(ctx.repoDir, before, ctx.baseSha, head), carried = unchanged && sawAllCode(before!.review?.coverage) ? reviewOfChange(before!) : null; // a run that only checks an unchanged change again
    const follow = !reusedRead && !carried && since && modelReviewRan(since.xr) && sawAllCode(since.xr.coverage) ? since : null, sameRead = follow?.head === head ? follow.xr : null; // sameRead: this very commit was read whole by the reading before (the full pass measures again, it changes no line), so its review stands and none is paid for twice
    if (reusedRead || carried || sameRead) sealSteps.push({ step: "cross review", seconds: 0, reused: true });
    const followAsks = follow ? [...follow.xr.notes.map(reviewNoteBody), ...due.filter((d) => !(rsRead && askedOf(rsRe!.findings).includes(d)) && !follow.xr.notes.some((n) => sameFinding(n, d.text))).map((d) => d.text)] : []; // the notes first: followMerged numbers them
    const followRead = follow && !sameRead ? await timed("cross review of the round's change", () => crossReview(ctx, verdict1, head, signal, false, { from: follow.head, earlier: followAsks, n: 100 + follow.depth, defects: due, checks: defectChecks })) : null, sinceXr = sameRead ?? (followRead ? followMerged(follow!.xr, followRead) : null); // CLOSURE-FOLLOW (#842): after a closure round only what it changed is read, and each earlier note is kept or closed by name
    if (follow && !sinceXr) (await import("../review_since.ts")).readWhole(ctx); // the whole change is read below: the pull request must not say only what moved was
    const rest = due.filter((d) => !(rsRead && askedOf(rsRe!.findings).includes(d)) && !(followRead && askedOf(followAsks).includes(d))), restFrom = rest.find((d) => brought.some((b) => b.id === d.id))?.tree ?? rest[0]?.tree ?? "";
    const restRead = rest.length ? await rereadOnce(ctx.runDir, { from: restFrom, findings: rest.map((d) => `${d.id}${defectChecks.get(d.id) ?? ""}`) }, head, () => timed("review of the findings whose place changed", () => crossReview(ctx, verdict1, head, signal, false, { from: restFrom, earlier: rest.map((d) => d.text), n: 200 + REREAD_SEEN.size, defects: rest, checks: defectChecks }))) : null; // the findings no other read of this reading was asked about
    const xr = reusedRead ? reusedReview(reusedRead) : carried ?? sinceXr ?? await timed("cross review", () => crossReview(ctx, verdict1, head, signal)), verdict2 = minVerdict(verdict1, xr); const labelRules: string[] = [], flagSplit = splitFlags(xr, { touched: rawDiff.filter((_, i) => i % 2 === 1), preRedFiles: preRedChecks.map(fileOfCheck) }); // LOKI_E10_REVIEW_KINDS (#717): flagSplit.held is what is a finding (DEFECT, UNMET, no kind); LIMIT, INFO and QUESTION are notes. A DEFECT or a no-kind line is held by the ledger below, UNMET by its two readers rule, a block by its level. // B4: opt-in second-provider review, downgrade only
    const readNow = [rsRead, followRead, restRead, ...(xr !== sinceXr ? [xr] : [])], stated = mergeDefects(earlierL, readNow.flatMap((r) => r?.defects ?? []), true); // sameRead: what it stated is on the ledger it came with
    { // a held note no read put on the ledger is put there now, so the ledger is never shorter than what the receipt shows
      const by = xr ? `${xr.provider}${xr.reviewer_model ? ` ${xr.reviewer_model}` : ""}` : ""; for (const n of flagSplit.held) if (/^cross-review (?:flag|block) \(/.test(n) && !isUnmetNote(n) && !stated.some((d) => sameFinding(n, d.text))) { const text = reviewNoteBody(n); stated.push({ id: defectId(tree, text), text, kind: reviewKindOf(text) === "DEFECT" ? "DEFECT" : "NO_KIND", by, tree, place: null, expect: null, handed: false, closed: null }); }
    }
    const ledger = stated.filter((d) => !(d.kind === "NO_KIND" && !d.closed && isPreRedInfo(d.text, changeFiles, preRedChecks.map(fileOfCheck)))); // a no-kind line that only names a failure already red before the change states no defect of it
    for (const r of [rsRead, followRead, restRead]) readOn(ledger, r, { repoDir: ctx.repoDir, tree, change: changeFiles, check: (d) => checkOf(d)?.id ?? null });
    for (const d of ledger) if (d.closed && d.closed.tree !== tree && sameFiles(d.closed.tree, tree, d)) d.closed = { ...d.closed, tree }; // closed on the tree of the build loop: the files of the change are the same here
    saveLedger(ctx.runDir, ledger);
    const openD = openDefects(ledger, tree, held), defectNote = (n: string): boolean => !isUnmetNote(n) && ledger.some((d) => sameFinding(n, d.text)); // the held notes the ledger speaks for
    const defectCause = (d: Defect): Cause => (d.handed ? "person" : "change");
    // T2: mutation proof always runs after VERIFIED. "no" (Wall passed without the fix) warns; it downgrades to NOT PROVEN only with a plan-declared behavior change (never a harness heuristic). "yes" and inconclusive never change the verdict.
    const mp0 = verdict2 === "VERIFIED" ? await wallProof() : null; // PROOF-PROJECT-API
    // The gather stops at the first check that stands, so another session's proof can leave the change's own tests unrun on the base commit. What they did there is a fact of the receipt: it is measured here and never handed to the last rule.
    if (verdict2 === "VERIFIED" && noWall && ftpGate) await ftp();
    const ftpRes = await (ftpMemo as ReturnType<typeof failThenPass> | null),
      ftpWord = ftpRes && ftpRes.line ? (/^test fails without the fix: (yes|no|inconclusive)/.exec(ftpRes.line)?.[1] ?? "inconclusive") : null,
      mp: MutationProof | null = ftpRes?.ok && verdict2 === "VERIFIED" && noWall ? { outcome: "yes" as const, line: ftpRes.line, ...(ftpRes.before ? { before: ftpRes.before } : {}) }
        : noWall && verdict2 === "VERIFIED" && ftpRes && ftpWord ? { outcome: (ftpWord === "yes" ? "inconclusive" : ftpWord) as MutationProof["outcome"], line: ftpWord === "yes" ? "test fails without the fix: inconclusive (a test fails on the base code, but none that counts as this change's proof)" : ftpRes.line }
        : noWall && mp0 && / \(no Wall tests\)$/.test(mp0.line) ? { ...mp0, line: "test fails without the fix: inconclusive (the change has no test of its own that Loki ran on the base code)" }
        : mp0; // Wall off: the fail-then-pass run is the receipt's proof line (one source: the proof section, the terminal line and the reviewer brief read it)
    const fenceLedger = readFenceRecord(ctx.runDir), fenceKept = fencedInCommit(fenceLedger, rawDiff.filter((_, i) => i % 2 === 1 && (rawDiff[i - 1]!.trim().split(" ").pop() ?? "") !== "D"), fenceTask(process.env, ctx.runDir)), fenceRec = fenceNotes(fenceLedger, executed, fenceKept); // E1: what the config write fence restored, and any allowlist a spec conflict earned (caps below VERIFIED)
    const arbCap = Array.isArray(o.wall?.arbitrated) && (o.wall!.arbitrated as unknown[]).length > 0 && (verdict2 === "VERIFIED" || verdict2 === "ALREADY_SATISFIED"), mutCap = !noWall && mp0?.outcome === "no" && o.plan?.behavior_change === true, verdict3a: Verdict = capLateRecovery(capFenceVerdict(mutCap || arbCap ? "NOT_PROVEN" : verdict2, fenceRec), strs(o.commit?.work_unverified)); // an arbitrated replacement passed only syntactic validators and two referees, so it never carries a success verdict; FC-69: a Wall test that did not execute is disclosed (not_proven), never a verdict downgrade (CTO ruling; D95 THIN)
    const namedOpen = mergeOnly ? [] : namedUnchangedOf(ctx.repoDir, ctx.baseSha, o.implement); // R2: named sites the final diff leaves unchanged; an unexplained one caps VERIFIED below
    const stoppedByHarness = (((o.implement?.scratch_cleanup as Obj | undefined)?.stopped ?? []) as Obj[]).map((p) => `${String(p.name)}${p.port ? ` on port ${String(p.port)}` : ""}`);
    const lineFacts = issueAsks.length ? [...(needs.length ? [`This repository needs: ${needs.join(", ")}.`] : []), stoppedByHarness.length ? `Processes this run started that Loki found still running and stopped after the session: ${[...new Set(stoppedByHarness)].join(", ")}.` : "Loki found no process of this run still running after the session (the session may have stopped its own, or started none).", `The implement session ended: ${String(o.implement?.exit ?? "unknown")}.`, ...(Array.isArray(o.fix?.fix_rounds) && (o.fix!.fix_rounds as unknown[]).length ? [`After the session's own proof, ${(o.fix!.fix_rounds as unknown[]).length} fix round(s) changed the code again; a result the reply shows from before those rounds does not prove the lines the fix touched.`] : [])] : [];
    const outsider = o.implement?.proof_author != null, proofRun = alreadyRun ?? ((issueAsks.length || outsider) /* a proof another session wrote is run and read also when the label has no list of its own */ && diffOk && diff.stdout !== "" ? await rerun() : null); if (issueAsks.length) lineFacts.push(...proofFacts(ctx.runDir, proofRun, true)); // REPO CARD: what this run verified is kept for the next run in this repository (e10ext/repomemory.ts) // PROOF RE-RUN: Loki runs the session's proof script itself, after every fix round, so the evidence is a fact the harness holds
    const proofBase = issueAsks.length && proofRun && !alreadyRun ? await timed("proof script on the base commit", () => proofOnBase(ctx.repoDir, ctx.runDir, ctx.baseSha, proofRun, signal)) : null, baseEmpty = provesNothing(issueAsks, proofRun, proofBase); lineFacts.push(...baseFacts(issueAsks, proofRun, proofBase)); // PROVES THE CHANGE: the same script against the base commit (the implement loop's result is reused when the script did not change); a line whose passing checks all pass there too is told to the reviewer and disclosed, and is not met under LOKI_E10_PROOF_BASE_CAP=1
    const baseNotes = !proofBase ? [] : !proofBase.available ? [`proof not compared with the base commit: ${proofBase.why ?? "not available"} (disclosed, does not cap: Loki could not show that these checks fail without the change)`] : proofBaseCapOn() ? [] : baseEmpty.map((n) => `acceptance line ${n} (${issueAsks[n - 1]!.slice(0, 80)}): ${provesNothingReason(proofBase, n)} (disclosed, does not cap; LOKI_E10_PROOF_BASE_CAP=1 makes it a cap)`);
    // GAUGE: each number a line asks for, measured on the change and the base commit before the rule reads the lines. A measurement that fails leaves those lines not measured.
    const gauges = issueAsks.length ? await timed("numbers measured on both commits", () => gaugeProof(ctx.repoDir, ctx.runDir, ctx.baseSha, proofRun, issueAsks, signal)).catch(() => []) : [];
    const gaugesWorse = gauges.length ? (() => { try { return worseNotes(rememberedNumbers(ctx.repoDir), gauges); } catch { return []; } })() : []; // read before updateRepoCard overwrites what was remembered
    // THE READER on an unchanged change: the hold the earlier receipt recorded stands (a second look at the same change never drops it); a line it quotes that was edited since is read again
    const askedBefore = unchanged && askedReaderOn() ? askedCarried(before?.asked, issueAsks) : null;
    // The change as a unified diff, which is what a reader quotes from (`diff` above is git's raw list of files, it holds no lines)
    const askedFor = async (): Promise<ReturnType<typeof askedReader> | undefined> => {
      if (!askedReaderOn()) return undefined;
      const p = await safeGitRun(ctx.repoDir, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ctx.baseSha, head, "--", ".", EXCLUDE_LOKI], { timeoutMs: 20000 });
      return p.exitCode === 0 ? askedReader(issueAsks, p.stdout, isTestFile) : undefined;
    };
    const lineCheck = issueAsks.length && !((reusedRead || (unchanged && askedBefore !== "read again")) && proofRun) && diffOk && diff.stdout !== "" && (verdict3a === "VERIFIED" || verdict3a === "NOT_PROVEN") ? await timed("acceptance line check", async () => issueLineCheck(ctx, issueAsks, head, vraw.map((c) => ({ name: String(c.name), result: String(c.result) })), typeof o.implement?.final_reply === "string" ? o.implement.final_reply : "", lineFacts, await askedFor())) : null; // runs on NOT PROVEN too, so every pull request shows each line's status
    const byRule = issueAsks.length && (proofRun || o.intake?.spec_sha256) ? ruleStatus(issueAsks, proofRun, proofBaseCapOn() ? proofBase : null, runNames(o.intake), o.intake?.spec_sha256) : null, byReader = issueAsks.length ? issueAcceptanceStatus(issueAsks, lineCheck?.marks, lineCheck?.evidence, lineCheck?.reasons) : null, advisory = byReader && !byRule ? needNumbers(byReader, null) /* no measurement stands behind a reading */ : byReader; // FIXED RULE: when Loki ran the proof itself, a line is met by count (a passing check of Loki's own helper for its number, none failing); the model's reading is a note beside it, never the verdict
    const thereRead = !byRule && !unshown(o) ? thereRows(issueAsks, thereStop(o)) : null, thereSt = thereRead ? needNumbers(thereRead, alreadyRun) /* a number read in the code is not a measured one */ : null;
    const issueSt0 = thereSt ?? (byRule ? byRule.map((r, i) => ({ ...r, ...(advisory && advisory[i]!.status === "unmet" && r.status === "met" ? { note: `reviewer note: ${advisory[i]!.reason ?? ""}`.slice(0, 300) } : {}) })) : advisory);
    const asked = maskAsked(!lineCheck && askedBefore && askedBefore !== "read again" ? askedBefore : askedResult(lineCheck?.readings, !issueAsks.length ? undefined : !askedReaderOn() ? "the asked reader is off" : lineCheck?.parts ? READ_IN_PARTS : lineCheck?.not_reviewed ?? (lineCheck && !lineCheck.readings ? "the change could not be read" : undefined))), askedN = askedNotes(asked);
    // Evidence can come from the code, the executed proof or a review. Only
    // the first form requires a code location.
    type IssueRow = NonNullable<typeof issueSt0>[number];
    const readRows = askedRows<IssueRow>(issueSt0, askedN.unmet);
    // A single explicit check can be the whole task. The unchanged case
    // already ran in both trees. A model reading or a different passing
    // case cannot supply the missing execution.
    const single = !process.env.LOKI_UNIT_ID && !process.env.LOKI_SPLIT_PART && !process.env.LOKI_MILESTONE &&
      diffOk && !merged && !refused && !wallDone && !externalRun(o);
    const observed = requested && single && verdict3a === "VERIFIED" && !grp.section && !grp.problems &&
      o.verify?.tree === tree && o.verify.verify_scope === "complete" && o.intake?.base_sha === ctx.baseSha
      ? priorCase(maskProof(proofBlock(await priorTests().catch(() => []))), checks, requested) : null;
    const author = o.implement?.proof_author as Obj | undefined;
    const sole = observed && noWall && !proofRun && o.implement?.exit === "done" && author?.status === "no script" &&
      !author.reuse_failed && Array.isArray(author.iteration_ids) && author.iteration_ids.length > 0 &&
      Array.isArray(author.restored) && !author.restored.length && Array.isArray(author.created) && !author.created.length &&
      !listed.length && issueAsks.length === 1 && issueAsks[0] === taskText && fallbackLines(o.plan, o.intake).source === "title" &&
      lineCheck && !lineCheck.not_reviewed && readRows?.length === 1 && readRows[0]?.status === "met" ? observed : null;
    const issueSt = sole ? readRows!.map(r => ({ ...r, test: sole, evidence: `Loki ran ${sole}. Its assertion failed before the change and passed afterward.` })) : readRows;
    const storyDir = verdict3a === "SPEC_CONFLICT" || verdict3a === "ALREADY_SATISFIED" ? null : ctx.runDir, issueNotes = !issueSt || verdict3a === "SPEC_CONFLICT" || verdict3a === "ALREADY_SATISFIED" || unshown(o) ? [] /* every line that is not met is an open item, whatever else holds the label */ : !byRule && lineCheck?.not_reviewed ? [`acceptance not reviewed: ${lineCheck.not_reviewed}`] : notAddressedNotes(issueSt);
    const ownL = issueSt && byRule && noWall && ownForRows(ownMemo !== null, ftpRes ? ftpRes.ok : null) ? await own() : null, split = ownL?.by_item, addedPaths = rawDiff.flatMap((m, i) => (i % 2 === 0 && rawDiff[i + 1] && (m.trim().split(" ").pop() ?? "") === "A" ? [rawDiff[i + 1]!] : [])), issueRows0 = issueSt && split ? issueSt.map((r, i) => { if (r.status !== "met") return r; const s = split[String(i + 1)], e = proofRun?.lines[String(i + 1)], counted = e ? e.proved - (e.inert ?? 0) : 0; const by = issueRowBasis(s, counted, proofRun?.checks, String(i + 1), addedPaths, isTestFile); return by ? { ...r, by } : r; }) : issueSt, issueRows = markDisputed(issueRows0, [...(xr?.notes ?? []).filter(isUnmetNote), ...(xr?.reasons ?? [])]); // D2: met by this change, or already met before it (never when a step reads a file the change added, #679); the verdict still reads issueSt
    const allLinesMet = !!issueSt && (byRule ? true : !!lineCheck && !lineCheck.not_reviewed) && notAddressedNotes(issueSt).length === 0, unfinished = unfinishedNotes(o.implement); // #841: with every acceptance line met on a proof an independent prover wrote, work the session left undone outside them is disclosed; when the session that wrote the code also wrote the proof, it caps at NOT PROVEN
    // the fresh-install step the prover wrote for a change that cannot break an install: a failure there alone was not caused by this change
    const freshOnly = !freshCan && needs.length > 0 && !!proofRun && proofRun.failed > 0 && Object.entries(proofRun.lines).every(([n, l]) => l.failed === 0 || Number(n) === issueOwn.length + 1);
    const proofNotes = proofRun && proofRun.exit !== 0 && !freshOnly ? [`Loki's own re-run of the session's proof script did not pass (exit ${proofRun.exit === null ? "none" : proofRun.exit}, ${proofRun.failed} FAILED line(s))`] : [];
    const droppedNotes = (proofRun?.dropped ?? []).map((d) => `check not counted: it read nothing of the product or the tree when it ran: ${maskOutbound(d)} (disclosed, does not cap by itself: a line with no other passing check reads NOT MET)`);
    if (freshOnly) droppedNotes.push("the fresh-install step failed, and this change touches nothing an install reads, so it was already broken before it (disclosed, does not cap)");
    // ---- RW-02 ONE ROAD (lane rw-02, one line): a text task with its own acceptance list and no run of Loki's own is held below VERIFIED (proof_rerun.ts noOwnProofNotes) ----
    const ownProofNotes = thereStop(o) || sole ? [] : noOwnProofNotes(o.intake?.source, listed.length, proofRun, process.env, outsider, Math.max(issueAsks.length, outsider ? 1 : 0)); // THIN-WRAP (#712): a run proved by an independent session that left no script is held too, whatever its source and lines
    // A receipt bearing a spec digest must account for every frozen criterion.
    // Model readings and an independent check of only the first line do not suffice.
    let specHold: string | null = null;
    if (o.intake?.spec_sha256 || process.env.LOKI_E10_SPEC_SHA256) {
      const hash = process.env.LOKI_E10_SPEC_SHA256;
      const spec = hash && hash === o.intake?.spec_sha256 && process.env.LOKI_E10_SPEC_PATH && process.env.LOKI_E10_SPEC_PATH === o.intake?.spec_path ? specSnapshot(ctx.runDir, hash) : null;
      if (!spec || listed.length !== spec.criteria.length || spec.criteria.some((line, i) => line !== listed[i]))
        specHold = "The frozen specification is missing, changed or was not checked.";
      else if (!proverWroteProof(o.implement) || spec.criteria.some((_, i) => byRule?.[i]?.status !== "met"))
        specHold = "Every acceptance criterion of the specification needs an independent passing check.";
      if (specHold) ownProofNotes.push(specHold);
    }
    if (requested && !observed && verdict3a === "VERIFIED")
      ownProofNotes.push("The requested prior test did not independently show a failing assertion before the change and a pass afterward.");
    // ---- end RW-02 ----
    // TWO READERS: the count decides, with one exception. A check can pass for a line it does not prove (an API response counted for "build the UI"): when the
    // acceptance check and the independent review, two separate readings, both find the same line not delivered, the label is held and both reasons are shown.
    // One reader alone stays a note, because a single reading varied from run to run on the same evidence.
    // NO SECOND READER: when the acceptance check did not answer (its reply was cut, or the call failed), nothing contradicts the independent review, so its
    // UNMET holds the label too. A run sealed VERIFIED with two UNMET lines from the review while the acceptance check had returned "truncated" twice.
    const noSecond = !!lineCheck?.not_reviewed;
    const twoReaders = (xr?.notes ?? []).filter(isUnmetNote).filter((n) => noSecond || issueAsks.some((_line, i) => advisory?.[i]?.status === "unmet" && askedLineOf(n, issueAsks).includes(i + 1))).map((n) => noSecond ? `${n} (the acceptance check did not answer, ${lineCheck!.not_reviewed}, so nothing contradicts the review and the count does not carry this line)` : `${n} (the acceptance check also reads this line as not delivered: two readers agree, so the count does not carry it)`);
    const unusedNotes = issueAsks.length ? (await unusedNewFiles(ctx.repoDir, ctx.baseSha, head)).map(unusedNewFileNote) : []; // an issue run only: a new source file nothing names is work a user cannot reach, whatever its own tests say
    const prScopeSeal = sealPrScope(ctx.repoDir, o.intake, whole.baseSha, head); // PR-BASE (util/base_guard.ts): what a pull request into the recorded target would hold against what this receipt measured; one open note, a cap toward NOT PROVEN only
    const mergeRes = await timed("the change merged with its target", () => mergeResultCheck(whole, head, vraw.filter((c) => c.result === "pass").map((c) => ({ name: String(c.name) })), verdict3a === "VERIFIED", signal ?? new AbortController().signal)); // #889: a label holds for the merge with the target as it is now, never for the change alone
    const named = namedSiteNotes(namedOpen, allLinesMet && proofRun?.exit === 0);
    const because = (cause: Cause, xs: readonly string[]): { note: string; cause: Cause }[] => xs.map((note) => ({ note, cause }));
    const vTree = typeof o.verify?.tree === "string" ? o.verify.tree : null, fullGap = o.verify?.verify_scope === undefined && vTree === null ? null /* a verify of a build that does not record its scope: judged as before */ : fullPassGap(vTree !== null && editedBetween(ctx.repoDir, vTree, tree, changeFiles, null)?.length === 0 ? { ...o.verify, tree } : o.verify, tree); // measured on the same bytes of every file of the change
    const open = [...(mergeRes?.notes ?? []).map((note) => ({ note, cause: (mergeRes!.check.result === "fail" || mergeRes!.check.state === "conflict" ? "change" : "loki") as Cause })), ...prScopeSeal.notes.map((note) => ({ note, cause: (note.startsWith(NO_MERGE_NOTE) ? "change" : "loki") as Cause })), ...because("environment", unreadBaseNotes(readEvents(join(ctx.runDir, "events.jsonl")))), ...because("person", stoppedEditNotes(readEvents(join(ctx.runDir, "events.jsonl"))).held), ...because(byRule ? "change" : lineCheck?.not_reviewed ? "loki" : "change", issueNotes), ...because(proofRun?.exit === null ? "loki" : "change", proofNotes), ...because("loki", ownProofNotes), ...because("person", neverStopNotes(o.implement)), ...because("person", strs((o.implement?.proof_author as Obj | undefined)?.held)), // a reader of the value ask is against the change and no second one agrees: only a person can say what the request means
      ...because("change", askedN.beside.map((b) => `${UNRELATED_LEAD}${b.path}: ${b.text}`)), ...because("change", allLinesMet && proverWroteProof(o.implement) ? [] : unfinished), ...proveNotes(ctx.provider, o, process.env, ctx.runDir).map((note) => ({ note, cause: (/: not run here: /.test(note) ? "environment" : /^not proved: the prove stage /.test(note) ? "loki" : "change") as Cause })),
      ...because("change", allLinesMet && proofRun?.exit === 0 ? twoReaders : (xr?.notes ?? []).filter(isUnmetNote)), /* one judge for the acceptance lines: when every line is met on evidence from Loki's own passing re-run, a reviewer UNMET (it reads the diff only and cannot see that run) is disclosed on the receipt, not a cap */
      ...openD.map((d) => ({ note: defectLine(d), cause: defectCause(d) })), ...because("loki", fullGap === null ? [] : [fullGap]), // every open reviewer finding lowers the label: handed to the builder once (cause change), then the person's (cause person)
      ...because("loki", reviewGapNotes(reviewGaps(xr, changeFiles))), // a changed code file no reviewer saw
      ...because("person", [...openDecisionNotes(o), ...carriedDecisions(o).filter((l) => !revHolds.includes(l))]), ...revHolds.map((note) => ({ note, cause: reviewCause(note) })), ...because("change", named.holds)];
    const openNotes = open.map((x) => x.note);
    const missingProof = (openNotes.length > 0 && verdict3a === "VERIFIED") || (specHold && verdict3a === "ALREADY_SATISFIED");
    const verdictAll: Verdict = label(missingProof ? "NOT_PROVEN" : verdict3a, held), shows = proofBlock(heldFirst(held, (c) => whyNot(c) === ""), { defects: ledger, tree }); // shows: the record with the ledger, which is what the receipt carries // THE LAST RULE (util/label_gate.ts): VERIFIED only on a check that failed before the change, on what it asserts, for a reason the change did not make up. FALSEVER-OPEN-DECISION: an open either/or the run picked itself, or a behavior change or regression check the run could not settle, is never VERIFIED
    const again = verdictAll === "VERIFIED" ? readProof({ proof: maskProof(shows), supply: supply.block, tree }) : null; // the record is judged again as a reader of the receipt will judge it
    const keptOff = again && !again.stands ? `Loki could not finish checking: the checks the receipt keeps read differently from all it ran: ${again.why}` : null, verdict3: Verdict = keptOff === null ? verdictAll : "NOT_PROVEN";
    const built = modelReviewRan(xr) ? null : buildReviewOf(o.implement, ctx.runId), editedAfter = built ? changedSinceReview(ctx.repoDir, built.tree, head) : null, covered = !!built && editedAfter?.length === 0; // the review of the build stands for this head only when nothing changed after it
    const deepG = deepGaps(o.verify?.risk, vraw, Array.isArray(o.deep?.checks) ? (o.deep.checks as Obj[]) : [], modelReviewRan(xr) || covered), notProven = new Set<string>([...(sealOnlyPass() ? [TIME_RAN_OUT_NOTE] : []), ...deepG.notProven, ...supply.notProven, ...grp.notProven, ...flagSplit.held.filter((n) => !defectNote(n)), ...flagSplit.disclosed, ...ledger.filter((d) => d.closed).map((d) => `a reviewer's finding was closed (${d.id}, ${d.by}): ${d.text} (disclosed, does not cap: ${d.closed!.how === "fixed" ? `its place was edited (${d.closed!.edited.join(", ")})` : `Loki ran a check that shows it is wrong (${d.closed!.check})`})`), ...reviewReceipt(ctx.provider, xr).notProven, ...openNotes, ...strs((o.implement?.proof_author as Obj | undefined)?.notes).map((n) => `${n} (disclosed, does not cap by itself)`), ...(keptOff === null ? [] : [keptOff])]); for (const l of storyNotes({ asked })) notProven.add(l); // the reader's own notes: disclosed, never a hold
    if (notProven.delete(REVIEWER_ITEM)) notProven.add(noReviewNote(built, editedAfter));
    // A check that did not pass because a dependency is not there: name it, from the tools' own error lines.
    const unpassed = (Array.isArray(o.verify?.checks) ? (o.verify.checks as Obj[]) : []).filter((c) => (c.result === "fail" || c.result === "not_run") && !String(c.name).startsWith("lint:"));
    const gone = unpassed.map((c) => (typeof c.needs === "string" ? c.needs : missingDependency(String(c.first_error ?? "")))).find(Boolean); if (gone) notProven.add(dependencyNote(gone));
    for (const n of vLift) notProven.add(`${COULD_NOT_RUN_LEAD}${n}`); // UNRUNNABLE-CHECK: one line per check that stayed failed or not run and did not hold the label
    const reasons: CapReason[] = [], rz = (kind: string, xs: readonly string[], cause: Cause | ((detail: string) => Cause) = "change"): void => { for (const d of xs) reasons.push({ kind, detail: d, cause: typeof cause === "string" ? cause : cause(d) }); }; // RW-03: read-only, from the values the verdict above was computed from
    const notRun = (n: string): Cause => notRunCause(vraw.find((c) => String(c.name) === n)), noRun = live.filter((c) => c.result === "not_run").map((c) => notRun(c.name));
    if (typeof o.commit?.hook_refused === "string") rz("commit hook refused", [refusedText(o.commit.hook_refused, ctx.runId)]);
    rz("check fails", live.filter((c) => c.result === "fail").map((c) => c.name), (n) => (unattributedRed(o, live.find((c) => c.name === n)!) ? "loki" : "change")); rz("check not run", live.filter((c) => c.result === "not_run").map((c) => c.name), notRun); rz("verify not proven", capVerify.filter((n) => !pinDropped.has(n)), verifyCause); rz("weakened test", weakTests); rz("runner config", capRc, (n) => causeOfKind(ruleOf(n) ?? "runner config") ?? "change");
    const testRed = !executed && live.some((c) => c.result === "fail" && vraw.some((v) => String(v.name) === c.name && (Number(v.n) > 0 || strs(v.ids).length > 0))); // a test ran and failed: its own "check fails" line says it, never "no tests executed"
    if (!there && !stands() && !testRed) rz("no agent-independent proof", [executed ? AGENT_ONLY_REASON : NO_TESTS_REASON], (!executed && noRun.length && !noRun.includes("change") ? noRun[0]! : "change")); if (keptOff !== null) rz("open note", [keptOff], "loki"); // WHY NO CHECK COUNTS, first and once: judged on every check; another session's check is not named, because a builder reads this
    const lacks = gatherMemo !== null && !stands() ? proofStands(held.map((c) => (c.author === "separate" ? { ...c, id: "a check from outside the session" } : c))).why.replace(/\.$/, "") : "", ownLine = ftpRes?.line ?? "", ownNo = ownLine.startsWith("test fails without the fix: no"); // a "no" stays first: util/pr_lessons.ts reads it there
    const follows = [...(!there && !testRed && executed ? [AGENT_ONLY_REASON] : []), ...(leanGap.length ? [`${LEAN_NO_SYMBOL}: ${leanGap.join(", ")}`] : [])];
    const noProof = `${ownNo ? `${ownLine}. Why no check counts: ${lacks}` : ownLine ? `${lacks}. The change's own tests: ${ownLine}` : lacks}${follows.length ? `. Follows from the same missing proof: ${follows.join("; ")}` : ""}`;
    if (gatherMemo !== null && !stands()) rz("no fail-then-pass test", [noProof]); if (wallGreenOnBase) rz("Wall green on base", [WALL_GREEN_ON_BASE_REASON], "loki"); if (fenceKept.length) rz("config in commit", fenceKept);
    rz("changed symbol not referenced", leanGap); rz("public function not exercised", pubGap); rz("Wall copy or clause", [...wpAll.notes, ...wpAll.clauseGap], "loki"); rz(xr?.level === "block" ? "review block" : "review note", flagSplit.held.filter((n) => !(xr?.level === "block" ? defectNote(n) && openD.some((d) => sameFinding(n, d.text)) : defectNote(n)))); /* a BLOCK note leaves only when an open finding holds it below */ rz("review defect", openD.map((d) => `${d.id}: ${d.text}`), (detail) => { const d = openD.find((x) => detail.startsWith(`${x.id}: `)); return d ? defectCause(d) : "change"; }); const defectLines = new Set(openD.map(defectLine)); for (const x of open) if (!revHolds.includes(x.note) && !flagSplit.held.includes(x.note) && !defectLines.has(x.note)) rz(x.note.startsWith("review did not run: ") ? "review did not run" : "open note", [x.note], x.cause); rz("review open", revHolds, reviewCause);
    // The base commit's checklist items this diff fired; verify already added a failing "checklist" check.
    const clRes = (Array.isArray(o.verify?.checklist) ? (o.verify!.checklist as { id: string; result: string; detail: string }[]) : []), clItems = new Map(readChecklist(ctx.repoDir, ctx.baseSha).items.map((i) => [i.id, i] as const));
    const clFail = clRes.filter((r) => r.result === "fail"), checklistNotes = [
      ...clFail.map((r) => `checklist item ${r.id} failed: ${r.detail} (taught by ${clItems.get(r.id)?.taught_by ?? "unknown"})`),
      ...clRes.filter((r) => r.result === "not_run").map((r) => `checklist item ${r.id} not run: ${r.detail} (disclosed, does not cap)`),
      ...(typeof o.verify?.checklist_problem === "string" ? [`checklist not read: ${o.verify.checklist_problem} (disclosed, does not cap)`] : []),
      ...(strs(o.verify?.changed_files).includes(".loki-checklist.json") ? ["checklist file changed by this change; the base commit's version was used (disclosed, does not cap)"] : [])];
    const stopped: StageResult = { status: "failed", data: {}, reason: "Verification stopped before the receipt could be signed." };
    if (signal?.aborted) return { failed: stopped };
    const publish = async (): Promise<StageResult> => {
    if (signal?.aborted) return stopped;
    for (const d of strs(o.fix?.hook_refused)) reasons.push({ kind: "commit hook refused", detail: d, cause: "change" }); // a closure round's, known only after this reading was made (machine.ts)
    { const cu = issueAsks.length ? updateRepoCard({ repoDir: ctx.repoDir, runId: ctx.runId, baseSha: whole.baseSha, headSha: head, script: (() => { try { return readFileSync(withheldFile(ctx.runDir, PROOF_SCRIPT), "utf8"); } catch { return null; } })(), proof: proofRun, gauges, checks: (Array.isArray(o.verify?.checks) ? (o.verify!.checks as Obj[]) : []).map((c) => ({ name: String(c.name), cmd: String(c.cmd ?? ""), result: String(c.result) })), needs: needs.filter((n) => n !== UNREAD_SERVICE) }) : null; if (cu) ctx.emit("repo.card", "seal", { when: "written", wrote: cu.wrote, facts: cu.facts, setup: cu.setup, ...(cu.why ? { why: cu.why } : {}) }); } // REPO CARD: written at publish, once per run
    const wp = verdict3 === "VERIFIED" && commitWallEnabled() ? wpAll : { files: [], notes: wpAll.notes }, wallKept = verdict3 === "VERIFIED" && !commitWallEnabled() ? wpAll.files : []; // J2: off by default, the sealed copy, its hash and the rerun command stay in the run dir and the receipt for (const n of wp.notes) notProven.add(n); if (verdict3 === "NOT_PROVEN") for (const n of wpAll.clauseGap) notProven.add(n); // FC-VERIFIED-PR-WITHOUT-ITS-TEST: only on VERIFIED, after the receipt's head, tree and diff are fixed
    const wallPub0 = wp.files.length > 0 ? await publishWall(g(ctx), ctx.runId, ctx.repoDir, wp.files, wallDone) : false; if (wp.files.length > 0 && !wallPub0) notProven.add("Wall tests not published (child commit failed or committed bytes differ from the sealed copy)");
    // #238: the Wall proof counts only at the committed path: re-run each published file where the tree holds it, with the runner that owns it. A failure there is NOT PROVEN, named by path, and the verdict is NOT PROVEN.
    const reproved = wallPub0 ? new RealBaseTestRunner().runEach(ctx.repoDir, wp.files.map((f) => ({ runner: f.runner as RunnerName, path: f.rel })), 2, true) : null, reprovedBad = reproved ? (await reproved).flatMap((r, i) => (r.pass === 1 ? [] : [wp.files[i]!.rel])) : [];
    for (const rel of reprovedBad) { notProven.add(`Wall test fails at its committed path: ${rel}`); reasons.push({ kind: "Wall test fails at its committed path", detail: rel, cause: "loki" }); } // held_by names this hold too: it is the one publish adds
    if (reprovedBad.length > 0 && !wallDone) { await g(ctx)(["update-ref", "HEAD", "HEAD^"]); await g(ctx)(["read-tree", "HEAD"]); } // drop the child: nothing unproven is published
    const wallPub = wallPub0 && reprovedBad.length === 0; let verdict: Verdict = reprovedBad.length > 0 ? "NOT_PROVEN" : verdict3;
    for (const n of [...unusedNotes, ...named.notes]) notProven.add(n);
    for (const n of baseNotes) notProven.add(n); for (const n of droppedNotes) notProven.add(n);
    if (allLinesMet && proverWroteProof(o.implement)) for (const n of unfinished) notProven.add(`${n} (outside the acceptance lines, every one of which is met by a proof an independent session wrote; disclosed, does not cap)`); // #841
    for (const n of proveDisclosures(o)) notProven.add(n); // Q1 PROVE: the tree put back after the prover or its scripts touched it; a disclosure, never a cap
    const hostileRan = (proofRun?.checks ?? []).map((c) => c.what), hostileOpen = hostileNote(hostileFiles(ctx.repoDir, ctx.baseSha), hostileRan, unrunRows(ctx.runDir, proofRun?.rows ?? "", (() => { try { return readFileSync(withheldFile(ctx.runDir, PROOF_SCRIPT), "utf8"); } catch { return ""; } })())); // #689: a disclosure, after the verdict is decided; read from the run the label rests on, not the cache, which a review of this very seal outdates
    if (hostileOpen) notProven.add(hostileOpen);
    for (const n of consultNotes(ctx.runDir)) notProven.add(n); // LOKI_E10_OPUS_CONSULT: what each consult cost and said, a disclosure only (the verdict is already decided)
    if (verdict === "VERIFIED") for (const n of wpAll.weak) notProven.add(n); // WALL-ASSERT-STRENGTH: a disclosure on the final VERIFIED verdict only, never an input to it
    if (wallGreenOnBase && verdict === "NOT_PROVEN" && o.intake?.already_satisfied !== true && o.implement?.exit !== "already_done") notProven.add(WALL_GREEN_ON_BASE_REASON);
    if (o.implement?.exit === "spec_conflict" && verdict !== "SPEC_CONFLICT" && measuredLabelsOn() && !planStop(o)) { // MEASURED-LABELS: what the session claimed, and what Loki did with it
      const why = sanitizeReason(String(o.implement?.spec_conflict_reason ?? "no reason given")).slice(0, 400), own = liveV.filter((c) => c.result === "fail" && !unattributedRed(o, c)).map((c) => c.name);
      notProven.add(`${CLAIM_NOT_MEASURED}: ${why}`); if (verdict === "FAILED" && own.length) notProven.add(`${CLAIM_REFUTED}: ${own.join(", ")}`);
    }
    if (alreadyDoneClaimed(o) && !alreadyOk && verdict === "NOT_PROVEN") notProven.add(alreadyDoneShown(o, alreadyRun) ? alreadyLinesNote(alreadyLines) : alreadyDoneNotShownNote(alreadyRun)); // ALREADY-DONE-SHOWN: why a run that found the work done is held
    if (!there && !stands() && !(wallGreenOnBase && verdict === "ALREADY_SATISFIED") && (verdict === "NOT_PROVEN" || verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED")) { const vc = vraw; notProven.add(executed ? AGENT_ONLY_REASON : vc.length > 0 && vc.every((c) => c.n !== 0 && String(c.reason ?? "").startsWith(UNMEASURED_REASON)) ? UNMEASURED_REASON : vc.length > 0 && vc.every((c) => c.n !== 0 && String(c.reason ?? "").startsWith(UNCONFIRMED_REASON)) ? UNCONFIRMED_REASON : NO_TESTS_REASON); } // an unparsed count is never reported as "no tests executed"
    if (gatherMemo !== null && !stands() && verdict === "NOT_PROVEN") notProven.add(`${NO_FAIL_THEN_PASS}${ownLine.startsWith("test fails without the fix: yes") ? ", by a check that counts" : ""}: ${noProof}`); // only when the harness actually ran it and nothing discriminated
    if (wallNotRun > 0) notProven.add(`wall base run not_run: ${wallNotRun}`);
    for (const n of strs(o.wall?.not_proven)) notProven.add(n);
    { const unreproduced = unreproducedAtSeal(o.intake?.runtime_evidence, o.wall, notProven); if (unreproduced) notProven.add(unreproduced); }
    for (const n of strs(o.fix?.not_proven)) notProven.add(n); // E5: a fix session the harness stopped
    if (typeof o.verify?.wall_failure_tail === "string" && o.verify.wall_passed === false) notProven.add(`Wall failure output kept: ${withheldName(ctx.runDir, basename(o.verify.wall_failure_tail))}`); // WALL-FAILOUT: names the file only, below the home folder (this line reaches the public PR body); the verdict is already decided
    for (const x of Array.isArray(o.wall?.arbitrated) ? (o.wall!.arbitrated as Obj[]) : []) notProven.add(`Wall assertion arbitrated (${x.kind === "legacy" ? "legacy re-author, no referees, no validation" : "spec clause, two referees"}): ${String(x.check)} test ${String(x.test)}: old assertion ${JSON.stringify(x.old_assertion)} replaced by ${JSON.stringify(x.new_assertion)}; spec quote ${JSON.stringify(x.spec_quote)}${arbCap ? "; verdict capped at NOT PROVEN" : ""}`); // listed here and capped at NOT PROVEN above (verdict3): a replacement test body is validated syntactically, not per-test against the base // TEN-COST-09: a skipped Wall is disclosed, never read as passed
    for (const d of Array.isArray(o.wall?.discarded) ? (o.wall!.discarded as Obj[]) : []) notProven.add(`wall test discarded: ${String(d.file)} (${String(d.reason)})`); // FC-23
    for (const d of Array.isArray(o.wall?.not_run_files) ? (o.wall!.not_run_files as Obj[]) : []) notProven.add(`Wall test not executed: ${String(d.file)}: ${String(d.reason)}`); // FC-69: never silent, on the receipt and the console NOT PROVEN line
    if (wallNotRun > 0 && ![...notProven].some((n) => n.startsWith("Wall test not executed:") || n.startsWith("wall test discarded:")) && !(Array.isArray(o.wall?.discarded) && (o.wall!.discarded as unknown[]).length > 0)) notProven.add(`Wall test not executed: ${wallNotRun} file(s), no reason recorded`);
    if (wallNotRun > 0) { // A-103b: wall.ts keeps each sealed copy (sealedWallDir); a copy absent from wall.files was discarded (class not_run: no real base result)
      try { const kept = new Set((Array.isArray(o.wall?.files) ? (o.wall!.files as Obj[]) : []).map((f) => basename(String(f.path)))); for (const n of readdirSync(sealedWallDir(ctx.runDir)).sort()) if (!kept.has(n)) notProven.add(`wall test discarded: ${n} (not_run)`); } catch { /* no sealed wall dir: count line only */ }
    }
    if (!diffOk) notProven.add(`${LOKI_OWN_LEAD}diff not computed (git diff-tree failed)`); // RW-03: wording only, the verdict rule is unchanged
    // E-55: any status other than A means the path existed at base_sha (M, D, or T typechange, e.g. a symlink).
    // D50-F2r3: re-run the classifier on the COMMITTED blob (clean filters run at commit) with verify's counts; any mismatch drops verify's labels, "weakened test" stays.
    const dropped = new Set<string>(); const tcs = (o.verify as Obj | undefined)?.["test_counts"] as Obj | undefined;
    const cnt = (x: unknown): { run: number; skipped: number } | undefined => { const c = x as Obj | undefined; return c && typeof c.run === "number" && typeof c.skipped === "number" ? { run: c.run, skipped: c.skipped } : undefined; };
    for (const t of weakTests) {
      notProven.add(`weakened test: ${t}`);
      const vl = verifyNotProven.filter((v) => v.startsWith(`assertion value changed (not shown to be required by the task): ${t}:`)); if (!vl.length) continue;
      const tc = tcs?.[t] as Obj | undefined; const mine = assertDeltaNotes(ctx.repoDir, ctx.baseSha, head, t, str(o.intake?.task) ?? "", cnt(tc?.b), cnt(tc?.h));
      if (!mine || mine.length !== vl.length || mine.some((n) => !vl.includes(n))) for (const v of vl) dropped.add(v);
    }
    for (let i = 0; i + 1 < rawDiff.length; i += 2) { const st = rawDiff[i]!.trim().split(" ").pop() ?? "", f = rawDiff[i + 1]!; if (st === "M" && isTestFile(f) && !weakTests.includes(f)) { const why = weakenExcuse(ctx.repoDir, ctx.baseSha, head, f, loadTaskText(ctx, str(o.intake?.task) ?? undefined)); if (why) notProven.add(`edited test kept uncapped (${why}): ${f}`); } } // FL24-WEAK: an excuse is always on the receipt, never silent
    for (const e of pinEdits) notProven.add(defectPinNote(e));
    for (const v of pinDropped) dropped.add(v);
    if (verdict !== "VERIFIED") for (const f of uncoveredAfterLimit) notProven.add(`changed, untested after limit: ${f}`);
    for (const c of checks) if (c.result === "not_run" && c.repo_skipped !== true) notProven.add(`not run: ${c.name}`); for (const n of repoSkipped) notProven.add(`${SKIPPED_BY_REPO}: ${n}`); // FC-ZERO-ON-BASE: zero on the pristine base too, file untouched: one informational line
    for (const f of strs(o.verify?.flaky)) notProven.add(`flaky test: ${f}`);
    for (const n of verifyNotProven) if (!dropped.has(n)) notProven.add(disclosedSet.has(n) ? n + DECLARED_SUFFIX : n === sysInfo ? n + (sysCase === "provided" ? SYSTEM_PROVIDES_SUFFIX : SYSTEM_INTERP_SUFFIX) : n);
    for (const n of rcNotes) notProven.add(disclosedSet.has(n) ? n + DECLARED_SUFFIX : n); for (const n of decl.extra ?? []) notProven.add(n);
    for (const n of fenceRec.notProven) notProven.add(n); { const hr = harnessRestoredPaths(ctx.runDir); if (hr.length) notProven.add(`Loki's own commands (the setup check, its run of the proof script) changed tracked files and Loki put them back: ${hr.join(", ")} (disclosed, does not cap)`); }
    for (const n of pinnedUpdateNotes(pinnedUpdatesOf(o.implement))) notProven.add(n); // Z2: a reported test update the harness could not check
    for (const n of [...strs(o.commit?.not_proven), ...strs(o.commit?.scope_notes), ...(typeof o.commit?.hook_refused === "string" ? [`${HOOK_REFUSED}: ${refusedText(o.commit.hook_refused, ctx.runId)}`] : o.commit?.failed === true ? [`${LOKI_OWN_LEAD}git commit failed: ${str(o.commit?.commit_error) ?? "no error recorded"}`] : [])]) notProven.add(n); // D58: scope_notes = edits flagged outside stated scope (never reverted) or scope undetermined; separate key so they never force FAILED
    for (const id of strs(o.verify?.pre_red)) notProven.add(`pre red: ${id}`); // A-112: listed, never downgrades (not via verifyNotProven)
    if (typeof o.verify?.baseline_line === "string" && strs(o.verify?.pre_red).length) notProven.add(o.verify.baseline_line); // REPOMEM: the one-line pre-existing vs introduced split; listed only when a baseline failure was excused, never downgrades
    for (const n of checklistNotes) notProven.add(n); // VERIFY-PLAN V10
    for (const n of strs(o.verify?.base_copies)) notProven.add(n); // #888: the base commit's tests on the change
    for (const n of [...lintOpenNotes, ...scanNotes]) notProven.add(n); // LINT-OWN, SCAN-WHY
    for (const n of strs(o.verify?.lint_untouched)) notProven.add(`lint red only in files the change did not touch (disclosed, not blocking): ${n}`); // LINT-UNTOUCHED: never silent
    for (const n of strs(o.verify?.not_excused)) notProven.add(n); // why a failing full-suite check was not excused as pre-existing; the check already blocks, this only names the rule
    if (leanGap.length > 0) notProven.add(`${LEAN_NO_SYMBOL}: ${leanGap.join(", ")}`);
    if (leanProved.length > 0) notProven.add(`${LEAN_PROVED_LEAD}${leanProved.join(", ")}`); // G3 (a): a disclosed note, never a hold
    for (const n of strs((o.implement?.review_state as { disclosed?: unknown } | undefined)?.disclosed)) notProven.add(n); // the reviewer notes the implement stage disclosed (a missing field adds nothing)
    const ownP = ownMemo ? await ownMemo : null; if (ownP && !ownP.ok && ownP.why && !stands()) notProven.add(`${ownP.checks_without + ownP.checks_control === 0 ? "Loki did not compare the proof script with the code before the change" : "Loki ran the proof script without the change and it did not show the change"}: ${ownP.why} (disclosed, does not cap by itself: the missing proof holds the label)`);
    if (pubGap.length > 0) notProven.add(`${UNEXERCISED_PUBLIC}: ${pubGap.join(", ")}`);
    if (externalRun(o) && !(Array.isArray(o.wall?.files) && o.wall.files.length > 0)) notProven.add(EXTERNAL_NO_WALL); // FC-EXTERNAL-SEAL-WITHOUT-WALL-VERIFIED
    if (externalRun(o)) notProven.add(EXTERNAL_DIFF_NOT_ISOLATED); // CW-12 B2: the Wall author runs on disk beside the external diff until cw01 confinement covers it
    for (const t of strs(o.implement?.tests_reverted)) notProven.add(`reverted test edit: ${t}`);
    for (const n of turnGuardNote((o.implement?.self_review as SelfReviewRecord | undefined)?.turn_guard)) notProven.add(n); // TG: a review turn taken back for breaking a test that passed before it
    { const sc = o.implement?.scaffold as { path?: unknown } | undefined; if (typeof sc?.path === "string") notProven.add(fragmentNoticeLine(sc.path)); } // L3 fragment writer: a disclosure, never a verdict input
    if (ctx.provider !== "claude") notProven.add("kill blocking not enforced");
    // Section 7: model_override_applied lives on run.started, which outputs() never carries.
    if (process.env["LOKI_MODEL_OVERRIDE"]?.trim() && ctx.provider !== "claude") notProven.add("model override not applied");
    const source = o.intake?.source;
    if (source !== "text" && source !== "issue") notProven.add("task source not recorded by intake");
    // Keys below are outside the section 4 table: absent means NOT PROVEN, never a default claim.
    const repo = str(o.intake?.repo);
    if (!noWall && mp?.outcome === "no") notProven.add(`Wall tests passed without the fix (mutation proof)${mutCap ? "; held at NOT PROVEN because the plan declares a behavior change" : ""}`);
    for (const n of thereNotes(o, checks)) notProven.add(n);
    if (repo === null) notProven.add(o.intake && "repo" in o.intake ? "repo identity unknown: the repo has no origin remote (run: git remote add origin <url>)" : "repo not recorded by intake"); // intake wrote repo:null for a repo with no origin; absent means intake never recorded it
    if (typeof o.intake?.resumed !== "boolean") notProven.add("resume state not recorded by intake");
    const pushRefused = secretPushRefusal(o.verify, ctx.runId, o.intake); if (pushRefused) notProven.add(secretPushLine(pushRefused)); // SECRET-PUSH: the receipt says why the branch stays local

    const stages: Partial<Record<StageName, number>> = {};
    for (const [s, d] of Object.entries(o)) if (typeof d?.duration_s === "number") stages[s as StageName] = d.duration_s;
    const T = hooks.time, time = T ? T.build(ctx, stages, T.firstEventMs(join(ctx.runDir, "events.jsonl"))) : { wall_s: Object.values(stages).reduce((a, b) => a + (b ?? 0), 0), stages }, totalS = T?.reconciled(time) ?? null;
    const iterIds = [...new Set([...Object.values(o).flatMap((d) => [...strs(d?.iteration_ids), ...strs([d?.iteration_id])]), ...(ctx.sessionIds?.() ?? []), ...readCosts(xr), ...(follow ? follow.costs : []), ...readCosts(followRead), ...readCosts(restRead), ...readCosts(rsRead)])]; // CLOSURE-FOLLOW and REVIEW-REREAD: the earlier reads this reading rests on are counted too // a killed or failed stage's data is dropped by the machine, so its sessions come from the launch record
    const read = ctx.cost.read(ctx.repoDir, iterIds), noModel = iterIds.length === 0 && (read.totalCount ?? 0) === 0 && noModelUsed(readEvents(join(ctx.runDir, "events.jsonl")), join(ctx.repoDir, ".loki")), cost = noModel ? { ...read, usd: 0 } : read, odd = storedOdd(cost.records); // no session and no call: it cost nothing
    for (const l of storyNotes({ runDir: storyDir, odd })) notProven.add(l); // the odd input count (the total is unchanged) and the rounds: read here, because a closure round writes its facts after the reading it is about
    if (iterIds.length === 0 && !noModel) notProven.add("cost not measured (no iteration ids recorded)");
    if (cost.unmetered) notProven.add("cost not measured for one or more CLI sessions");
    // ponytail: events.jsonl is supervisor-written and may lag the worker; the supervisor re-hashes at receipt.sealed if exactness matters
    const eventsPath = join(ctx.runDir, "events.jsonl");
    const wallFiles = Array.isArray(o.wall?.files) ? (o.wall.files as { path: string; sha256: string }[]) : [];
    const wallPassed = typeof o.verify?.wall_passed === "boolean" ? o.verify.wall_passed : null;
    if (wallFiles.length > 0 && wallPassed === null) notProven.add("wall result not recorded by verify");

    // MODEL POLICY: what the run could build with, the checker's own models, and each move to a stronger model with its cost on both sides
    const models = externalRun(o) ? null : policyStatement(policyInForce(ctx.provider, ctx.model), judgeOff() ? null : judgeModel(), readEvents(eventsPath));

    if (vLift.length > 0) for (const n of vLifted.notes) notProven.delete(n); // UNRUNNABLE-CHECK: a line that says a lifted check holds the label is replaced by its "could not run here" line
    // Include the requested case in the signed receipt without repeating its comparison.
    const prior = single && verdict === "VERIFIED" && (observed || process.env.LOKI_RECORD_PRIOR_TEST === "1")
      ? await priorTests().then(cs => observed ? cs.filter(c => c.id === observed) : cs).catch(() => null) : null;
    const body: Omit<Receipt, "receipt_sha256" | "verification"> = {
      ...(prior ? { prior_test: { schema: "loki.prior-test/1" as const, base_sha: ctx.baseSha, head_sha: head, tree, proof: maskProof(proofBlock(prior)) } } : {}),
      schema: "loki.v10.receipt/1",
      ...(vLift.length > 0 ? { could_not_run: vLift } : {}),
      ...(gatherMemo !== null || ledger.length > 0 ? { proof: maskProof(shows) } : {}), // the record of the last rule: which check the label rests on, or what each one lacks
      ...(ownP ? { own_proof: ((m) => ({ ok: m.ok, steps: m.steps.slice(0, 20), seconds: ownP.seconds, checks_control: ownP.checks_control, checks_without: ownP.checks_without, ...(ownP.built ? { built: true as const } : {}), ...(m.why ? { why: m.why } : {}), ...(ownP.by_item ? { by_item: ownP.by_item } : {}), ...(m.without_checks?.length ? { without_checks: m.without_checks } : {}), ...(m.before?.length ? { before: m.before } : {}) }))(maskOwnProof(ownP)) } : {}), ...gaugesBlock(gauges, issueAsks, gaugesWorse, (s) => maskOutbound(redactSecrets(s))), ...(sealSteps.some((s) => s.seconds >= 1 || s.reused) ? { seal_steps: sealSteps.filter((s) => s.seconds >= 1 || s.reused) } : {}), // OWN-PROOF: Loki's run of the proof script in a copy of the checkout without the change
      run_id: ctx.runId, ran_under: { ...ranUnder(ctx.repoDir, ctx.provider, process.env, ctx.model), ...((by) => (by.length > 0 ? { answered_by: by } : {}))([...new Set(readEvents(eventsPath).flatMap((e) => (e.type === "cost" && Array.isArray(e.data["answered_by"]) ? (e.data["answered_by"] as string[]) : [])))]) },
      ...statementBlocks({ provider: ctx.provider, model: ctx.model, external: externalRun(o), events: readEvents(eventsPath), wallRan: wallFiles.length > 0, lineMappingModel: lineCheck?.calls ? lineCheck.model : null }), // #337: adapter, model and endpoint, isolation tier, checker models
      task: { source: source === "issue" ? "issue" : "text", sha256: str(o.intake?.task_sha256) ?? "" },
      repo: repo ?? "",
      base_sha: whole.baseSha,
      head_sha: head,
      tree,
      diff_sha256: sha256(diffOk ? diff.stdout : ""),
      ...(merged ? { judged_from: merged.from } : {}),
      wall: { files: wallFiles.map((f) => ({ path: String(f.path), sha256: String(f.sha256) })), passed: wallPassed, ...(typeof o.wall?.manifest_sha256 === "string" && /^[0-9a-f]{64}$/.test(o.wall.manifest_sha256) ? { manifest_sha256: o.wall.manifest_sha256 } : {}) },
      checks,
      not_proven: [],
      ...(Array.isArray(o.verify?.protected_files) && o.verify.protected_files.length > 0 ? { protected_files: { files: o.verify.protected_files as { path: string; class: string; renamed_to?: string; diff?: string }[], accepted_by: null } } : {}), // #888: a person has to accept them
      ...(mergeRes ? { merge_check: mergeRes.check } : {}), // #889: both commit ids, the merged tree, and what voids the label
      ...(ftpRes?.fail_before?.length ? { fail_before: ftpRes.fail_before } : {}), // #890: the class of each of the change's tests on the base commit
      ...(verdict !== "VERIFIED" && reasons.length ? { held_by: reasons.map((r) => ({ ...r, ...holdBasis(r.kind, r.detail, (issueRows ?? null) as never) })) } : {}), // F0: the structured holds that kept the verdict below VERIFIED, as evaluateSeal computed them (absent on a VERIFIED receipt)
      verified_by: verificationStamp({
        verdict, unchanged: diffOk && diff.stdout === "", alreadyOk, there, checks,
        // Use the same masked, ledger-checked evidence as the signed receipt.
        by: again?.stands ? again.candidates.find(c => c.id === again.by && whyNot(c) === "") ?? null : null,
        review: modelReviewRan(xr) ? `review by ${xr.provider}${xr.reviewer_model ? ` (${xr.reviewer_model})` : ""}` : covered ? `review by ${built!.provider}${built!.reviewer_model ? ` (${built!.reviewer_model})` : ""} while the change was built` : "no review",
        wallFiles: wallFiles.length,
        proofRun: proofRun ? { exit: proofRun.exit, proved: proofRun.proved, failed: proofRun.failed } : null,
        ownProof: ownP ? { ok: ownP.ok, steps: ownP.steps.length } : null,
        ftp: ftpRes ? { ok: ftpRes.ok, files: ftpRes.files } : null,
      }),
      ...((fc.introduced.length || fc.pre_existing.length || fc.unknown.length) ? { failure_classes: fc } : {}), // VERIFY-PLAN V2
      ...(diffOk && diff.stdout !== "" && textOnlyChange(rawDiff) ? { text_only: true } : {}), // every changed file is text for people: shown as one plain item (hold_labels.ts TEXT_ONLY_WHAT); the verdict is not changed
      verdict, label_definition_version: LABEL_DEFINITION_VERSION, ...(sessionCaps(o).length ? { session_caps: sessionCaps(o) } : {}), ...(typeof o.implement?.limit_s === "number" ? { implement_limit: { limit_s: o.implement.limit_s, elapsed_s: typeof o.implement.elapsed_s === "number" ? o.implement.elapsed_s : 0, ...(o.implement.stop_cause === "max_turns" ? { stop_cause: "max_turns" as const, owner: "harness" as const } : {}) } } : {}), ...(grp.section ? { group: grp.section } : {}), ...(ctx.failovers && ctx.failovers().length > 0 ? { failover: ctx.failovers() } : {}),
      ...(str(o.implement?.spec_conflict_reason) !== null
        ? { spec_conflict_reason: sanitizeReason(str(o.implement?.spec_conflict_reason)!) }
        : {}),
      ...prScopeSeal.receipt, // PR-BASE: target ref, merge base, the pull request's file count and the measured file count, one line (key absent outside PR mode)
      evidence: strs(o.intake?.evidence).map(maskOutbound), ...(strs(o.intake?.assumptions).length > 0 ? { assumptions: strs(o.intake?.assumptions) } : {}),...(o.intake?.preexisting_dirty ? { pre_existing_dirty: Object.keys(o.intake.preexisting_dirty as object) } : {}),
      cost: {
        usd: cost.usd, input_tokens: cost.inputTokens, output_tokens: cost.outputTokens,
        ...(cost.tokensMeasured && cost.tokensMeasured.k < cost.tokensMeasured.n ? { tokens_measured: cost.tokensMeasured } : {}),
        ...(typeof cost.cacheReadTokens === "number" && cost.cacheReadSeen !== false ? { cache_read_tokens: cost.cacheReadTokens } : {}), ...(typeof cost.cacheCreationTokens === "number" && cost.cacheCreationSeen !== false ? { cache_creation_tokens: cost.cacheCreationTokens } : {}), ...(typeof cost.durationMs === "number" ? { sdk_duration_ms: cost.durationMs } : {}), ...(cost.records ?? {}),
        measured_sessions: cost.measuredCount ?? 0, total_sessions: cost.totalCount ?? 0, partial_usd: cost.partialUsd ?? 0,
        ...(cost.unmetered ? { source: "cli-invoker-unmetered" } : {}), ...(cost.children ? { children: cost.children } : {}),
        ...(Array.isArray(o.fix?.fix_rounds) ? { fix_rounds: o.fix.fix_rounds } : {}), // MW-2: engine-recorded per-round fix_resume + cache_read_tokens, never read from a transcript
      },
      time,
      provider: ctx.provider,
      model: externalRun(o) ? EXTERNAL_MODEL_LABEL : ctx.model, // CW-12 B3: no Loki session wrote this code, so no implementing model is named
      ...(strs(o.wall?.iteration_ids).length ? { wall_oracle: { cost_usd: ctx.cost.read(ctx.repoDir, strs(o.wall?.iteration_ids)).usd, duration_s: typeof o.wall?.duration_s === "number" ? o.wall.duration_s : null } } : {}), // CASCADE-V0: the oracle's own price and time, per run
      ...(cascadeV0On() ? { cascade: (() => { const c = ((o.implement?.attempts ?? {}) as Obj).cascade as Obj | undefined; return c ? { fired: true, from: str(c.from) ?? null, to: str(c.to) ?? null } : { fired: false }; })() } : {}), // CASCADE-V0: whether it escalated, from which model to which
      ...(!externalRun(o) && /^(explicit|default|provider|policy)$/.test(process.env.LOKI_SESSION_MODEL_SOURCE ?? "") ? { model_source: process.env.LOKI_SESSION_MODEL_SOURCE as "explicit" | "default" | "provider" | "policy" } : {}), // acc-156: who chose the model (explicit flag or env, Loki's default, or the CLI's own default)
      ...(!externalRun(o) ? roleModelsReceiptBlock() : {}), // ROLE-MODELS: { models_by_role } only when a role is set (util/claude_model.ts), so a run with no role keeps its receipt bytes
      ...(externalRun(o) ? { implement: { exit: "external" as const, patch_sha256: str(o.implement?.patch_sha256) ?? "" } } : {}),
      resumed: readEvents(join(ctx.runDir, "events.jsonl")).some((e) => e.type === "run.resumed"),
      events_sha256: sha256(existsSync(eventsPath) ? readFileSync(eventsPath) : ""),
      ...(await sealEvidence(ctx.repoDir, ctx.runDir, { ...o, until: (ctx as { lookUntilMs?: number }).lookUntilMs }, notProven, signal, ctx.emit, whole.baseSha)),
      log_seal: true, toolchain: collectToolchain(), loki_version: getVersion(), // TEN-GATES-22: tool versions that ran the checks, absent tools null; covered by receipt_sha256. loki_version keys the replay of an identical rerun (util/pr_lessons.ts knownVerdict)
      ...receiptBlock(process.env, cost.usd, cost.unmetered === true, totalS), ...storyBody(storyDir, asked),
      ...(reviewReceipt(ctx.provider, xr).review ? { review: { ...reviewReceipt(ctx.provider, xr).review, ...(reviewFindings(xr?.reasons).length ? { findings: reviewFindings(xr?.reasons) } : {}) } as Receipt["review"] } : {}), ...(covered ? { review: { provider: built!.provider, vendor_differs: false, level: built!.level, during_build: true, run_id: built!.run_id, tree: built!.tree, ran: `reviewer${built!.reviewer_model ? ` (${built!.reviewer_model})` : ""}, while run ${built!.run_id} built this change` } as Receipt["review"] } : {}),
      ...(mp ? { mutation_proof: mp.line, mutation_outcome: mp.outcome, ...(mp.outcome === "yes" && mp.before?.length ? { mutation_before: mp.before } : {}) } : {}), ...conventionsBlock(o), // AWE-2/AWE-3: display-only keys, omitted when absent so other receipts stay byte-stable; verdictOf never reads them
      ...(models ? { model_policy: models } : {}), ...(pushRefused ? { push_refused: pushRefused } : {}),
      ...(supply.block ? { supply: supply.block } : {}), ...verifiedReceiptBlock(), // RW-03: present only under LOKI_VERIFIED=1, so every other receipt is byte-stable
      ...(tw.length ? { test_weakening: { findings: tw, held: weakeningHeldFiles(tw) } } : {}), ...(driftOn() && issueRows ? ((d) => { ctx.emit("drift.report", "seal", { decided: d?.decided_on_its_own.length ?? 0, differently: d?.done_differently.length ?? 0, missing: d?.asked_but_missing.length ?? 0, closing_table: d?.closing_table ?? "none" }); return d ? { drift: { ...d, ...(o.implement?.contract ? { contract: true } : {}) } } : {}; })(driftOf({ reply: str(o.implement?.final_reply) ?? "", asks: maskRows(issueRows as object[]) as never, scopeNotes: [...strs(o.commit?.scope_notes), ...strs(o.commit?.not_proven)] })) : {}), // E10 TEST WEAKENING and DRIFT: report only
      ...(o.intake?.issue_preflight ? { issue_preflight: o.intake.issue_preflight } : {}), ...pinnedUpdatesBlock(o.implement), ...releaseNoteSkipBlock(o.implement), ...selfReviewReceiptBlock(o.implement), ...readingReceiptBlock(o.intake), ...releaseRefsReceiptBlock(o.implement), ...(o.implement?.scratch_cleanup ? { scratch_cleanup: o.implement.scratch_cleanup } : {}), ...(issueSt ? { issue_acceptance: maskRows(issueRows as object[]), issue_acceptance_source: o.intake?.spec_sha256 ? "spec" : listed.length ? "issue" : fallbackLines(o.plan, o.intake).source, issue_acceptance_judge: byRule || sole ? "count of Loki-run checks" : "model reading (no proof run)" } : {}), ...(proofRun ? { proof_rerun: { exit: proofRun.exit, seconds: proofRun.seconds, proved: proofRun.proved, failed: proofRun.failed, stopped: proofRun.stopped, left: proofRun.left, script_chars: proofRun.script_chars, tail: receiptTail(proofRun.tail), ...(proofRun.reused ? { reused: true as const, ...(proofRun.measured_at ? { measured_at: proofRun.measured_at } : {}) } : {}) } } : {}), ...(proofBase ? { proof_base: { available: proofBase.available, ...(proofBase.why ? { why: proofBase.why } : {}), seconds: proofBase.seconds, ...(proofBase.cached ? { cached: true } : {}), base_checks: proofBase.base_checks, base_proved: proofBase.base_proved, passing: proofBase.head_proved, also_pass_on_base: proofBase.same_total, lines_with_no_check_of_the_change: baseEmpty, cap: proofBaseCapOn() } } : {}), ...(lineCheck ? { issue_acceptance_check: { model: lineCheck.model, outcome: lineCheck.outcome, usd: lineCheck.usd, calls: lineCheck.calls, ...(lineCheck.votes !== undefined ? { votes: lineCheck.votes } : {}), input_chars: lineCheck.input_chars, diff_cut: lineCheck.diff_cut, diff_truncated: lineCheck.diff_truncated } } : {}), ...(namedOpen.length ? { named_unchanged: namedOpen.map((s) => ({ symbol: s.symbol, path: s.path, line: s.line, reason: s.why })) } : {}), ...specReceiptBlock(process.env), ...triageReceiptBlock(o.intake), ...unitSpecReceiptBlock(process.env), ...intentRevisionsBlock(ctx.intentRevisions), ...seededCorpusBlock(), ...sealAccuracyBlock(rawDiff.filter((_, i) => i % 2 === 1), checks, ctx.model), ...contextCoverageBlock(o.implement, rawDiff, ctx.repoDir), ...attemptsReceiptBlock(o.implement), ...envCardReceiptBlock(ctx.runDir), ...proveReceiptBlock(o), // Q1 ENV CARD and PROVE: each only when built // GAME10-03; L022 context recall and precision
    };

    for (const l of sealContract(ctx.repoDir, body, rawDiff, checks, process.env, o.intake?.contract_snapshot as ContractSnapshot | undefined)) notProven.add(l); // D65-SPEC: additive receipt.contract, LOKI_CONTRACT=1 only
    if (signal?.aborted) return stopped;
    // Sign first so a failed key lands in NOT PROVEN before hashing.
    body.not_proven = [...notProven]; const na = [...new Set([...deepG.notSelected, ...strs(o.verify?.not_applicable)])]; if (na.length) body.not_applicable = na;
    let hash = receiptSha256(body);
    const sig = signReceipt(ctx.runId, hash);
    if (!sig.jwt) {
      if (observed && verdict === "VERIFIED") {
        verdict = body.verdict = "NOT_PROVEN";
        if (body.verified_by) body.verified_by.proved_by = "none";
        body.held_by = [{ kind: "open note", cause: "loki", detail: SIGNING_UNAVAILABLE }];
      }
      body.not_proven = [...notProven, SIGNING_UNAVAILABLE];
      hash = receiptSha256(body);
    }
    const receipt: Receipt = { ...body, receipt_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } };

    mkdirSync(ctx.runDir, { recursive: true });
    const path = join(ctx.runDir, "receipt.json");
    atomicWriteText(path, JSON.stringify(receipt, null, 2) + "\n"); // temp + rename: a kill mid-write never leaves a truncated receipt
    atomicWriteText(join(ctx.runDir, "receipt.md"), renderReceiptMd(receipt));

    recordRun(process.env, ctx.repoDir, ranModel(o.implement, ctx.model, o.fix), verdict, cost.usd, cost.unmetered === true, totalS, undefined, { runDir: ctx.runDir, runId: ctx.runId }); try { hooks.sealed?.(ctx.runDir, JSON.parse(JSON.stringify(receipt), (_k, v) => (v && typeof v === "object" ? Object.freeze(v) : v))); } catch (e) { process.stderr.write(`ai-bom skipped: ${(e as Error).message}\n`); }
    const signed = sig.jwt !== null, modelsLine = models ? policyPrLine(models) : null;
    const data = { ...(wallPub ? { wall_published: { files: wp.files.map((f) => f.rel), cmds: [...new Set(wp.files.map((f) => f.cmd))] } } : {}), ...(wallKept.length ? { wall_kept: { files: wallKept.map((f) => f.rel), sha256: wallKept.map((f) => createHash("sha256").update(f.bytes).digest("hex")), cmds: [...new Set(wallKept.map((f) => f.cmd))], sealed_dir: sealedWallDir(ctx.runDir) } } : {}), receipt_path: path, receipt_sha256: hash, signed, kid: sig.kid, verdict, not_proven: receipt.not_proven, ...(issueSt ? { issue_acceptance: issueSt.map((s, i) => ({ line: s.line, status: s.status, checks: proofRun?.lines[String(i + 1)]?.proved ?? (typeof (s as { test?: unknown }).test === "string" ? 1 : 0), ...(typeof (s as { code?: unknown }).code === "string" ? { code: (s as { code?: string }).code, test: (s as { test?: string }).test ?? null } : {}), ...("reason" in s && typeof s.reason === "string" && s.reason ? { reason: maskOutbound(s.reason) } : {}) })), issue_acceptance_source: o.intake?.spec_sha256 ? "spec" : listed.length ? "issue" : fallbackLines(o.plan, o.intake).source } : {}), ...(receipt.context ? { context: receipt.context } : {}), ...(mp ? { mutation_line: mp.line } : {}), ...(modelsLine ? { route_line: modelsLine } : {}), ...storyFacts({ runDir: storyDir, held: flagSplit.held, notes: xr?.notes, places: xr?.places, asked, odd }) };
    try { recordRunVerdict(ctx.repoDir, ctx.runId, verdict); } catch { /* memory is best-effort */ }
    // v11.7 LESSONS: after the receipt files are final, outside the receipt body (receipt_sha256 is unchanged). Cited only when signed.
    if (process.env["LOKI_AUTO_LEARN_PR"] !== "0") { try { appendReceiptFact(ctx.repoDir, { runId: ctx.runId, verdict, receiptSha256: signed ? hash : null, title: str(ctx.outputs().intake?.title) ?? `run ${ctx.runId}`, headSha: receipt.head_sha, receipt, task: str(o.intake?.task) }); } catch { /* memory is best-effort */ } }
    ctx.emit("seal.steps", "seal", { steps: sealSteps, ...(flagSplit.disclosed.length ? { label_rules: [...labelRules, `LOKI_E10_REVIEW_KINDS: ${flagSplit.disclosed.length} review note(s) recorded without a hold`] } : labelRules.length ? { label_rules: labelRules } : {}) });
    ctx.emit("receipt.sealed", "seal", { path, receipt_sha256: hash, signed, kid: sig.kid, verdict, not_proven: receipt.not_proven, held_by: (receipt.held_by ?? []).map((h) => ({ kind: h.kind, cause: h.cause })), ...((receipt as { text_only?: boolean }).text_only ? { text_only: true } : {}), ...(modelsLine ? { route_line: modelsLine } : {}) });
    return { status: "completed", data: { ...data, summary: `${verdict} receipt ${hash.slice(0, 12)} ${signed ? `SIGNED kid ${sig.kid}` : "UNSIGNED"}` } };
    };
    return { verdict: verdict3, reasons, notProven: [...notProven], publish, review: modelReviewRan(xr) && !xr.reused ? { head, xr, depth: sinceXr ? follow!.depth + 1 : 0, defects: ledger, costs: [...new Set([...(follow ? follow.costs : []), ...[followRead, restRead, xr].flatMap(readCosts)])] } : null, defects: ledger };
}
export const stage = sealStage;
