// What the first review of a run that goes on with a pull request reads: only what moved since the commit a model passed, else the whole change.
// Its own file: xreview.ts and seal.ts decide what a review is, issues_run.ts starts runs; none of them decides how much a continued run reads.
import { join } from "node:path";
import { existsSync } from "node:fs";
import { maskOutbound } from "../util/redact.ts";
import { reviewProvider } from "../council/role_agents.ts";
import { safeGit } from "../util/safe_git.ts";
import { classifyRisk, criticalRules, diffFilesFromPatch, globToRegExp, type RiskTier } from "../util/check_result.ts";
import { protectedChanges } from "../features/runner_config.ts";
import { storedDefects, type Defect } from "../util/label_gate.ts";
import { checkedChange, configuredReviewer, realEdits, reviewOfChange, sawAllCode, type CheckedChange, type CrossReview } from "./stages/xreview.ts";
import { readReceiptJson } from "./hold_labels.ts";
import { labelAsks } from "./proof_rerun.ts";
import { faultOf } from "./receipt_story.ts";
import type { SealReview } from "./stages/seal.ts";
import type { RunContext } from "./types.ts";

export type WholeWhy = "no_earlier_review" | "base_moved" | "commit_gone" | "risk_up" | "protected_file" | "earlier_findings" | "asks_changed" | "other_reviewer" | "not_readable";
export interface MovedFacts {
  reviewed: { level: string; by_model: boolean } | null;
  /** the signature on the earlier receipt holds: a build session of this run may have reached the file */
  signed: boolean;
  /** every line asked for now was asked for when that review read the change: a read of what moved is not given the lines */
  same_asks: boolean;
  same_reviewer: boolean;
  base_then: string;
  base_now: string;
  base_merged: boolean;
  under: boolean | null;
  risk_then: string | null;
  risk_now: string | null;
  protected: readonly string[];
}
export type MovedAnswer = { read: "since" } | { read: "whole"; why: WholeWhy; say: string };

const RANKS: Record<string, number> = { low: 0, medium: 1, high: 2 };
const whole = (why: WholeWhy, reason: string): MovedAnswer => ({ read: "whole", why, say: `This review read the whole change again: ${reason}.` });
const NO_ANSWER = whole("not_readable", "the read of what moved gave no answer that could stand");

/** Pure: whole on the first reason that holds, else only what moved. */
export function movedRule(f: MovedFacts): MovedAnswer {
  if (!f.reviewed?.by_model) return whole("no_earlier_review", "no review by a model is on record for an earlier commit");
  if (!f.signed) return whole("not_readable", "the signature on the record of the earlier review could not be checked");
  if (!f.same_asks) return whole("asks_changed", "what is asked for changed since the earlier review");
  if (!f.same_reviewer) return whole("other_reviewer", "another reviewer read the earlier commit");
  if (f.base_then !== f.base_now || f.base_merged) return whole("base_moved", "the base moved");
  if (f.under !== true) return whole("commit_gone", "the reviewed commit is no longer under this branch");
  if (f.risk_then === null || f.risk_now === null) return whole("not_readable", "the risk class of the change could not be read");
  if ((RANKS[f.risk_now] ?? 2) > (RANKS[f.risk_then] ?? 0)) return whole("risk_up", `the risk class went up from ${f.risk_then} to ${f.risk_now}`);
  if (f.protected.length) return whole("protected_file", `a protected file changed (${f.protected.slice(0, 3).join(", ")})`);
  if (f.reviewed.level !== "pass") return whole("earlier_findings", "the earlier review left findings, and they are read again with the whole change");
  return { read: "since" };
}

export interface Moved {
  answer: MovedAnswer;
  from: string | null;
  change: CheckedChange | null;
  defects: readonly Defect[];
  untouched: string[];
}

const kept = new Map<string, Moved>();

const gitOr = (repoDir: string, args: readonly string[]): string | null => {
  try {
    return safeGit(repoDir, args, { maxBuffer: 64 << 20 });
  } catch {
    return null;
  }
};

function riskOf(repoDir: string, base: string, to: string): RiskTier | null {
  const patch = gitOr(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-color", "--no-ext-diff", "-U0", base, to, "--", ".", ":(exclude).loki"]);
  if (patch === null) return null;
  try {
    return classifyRisk(diffFilesFromPatch(patch, criticalRules(repoDir, base)), process.env, { gate: true }).tier;
  } catch {
    return null;
  }
}

/** The protected files that changed between the reviewed commit and the tree; null when git cannot say. */
function protectedMoved(repoDir: string, base: string, from: string, to: string): string[] | null {
  const out = gitOr(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", from, to, "--", "."]);
  if (out === null) return null;
  const changed = out.split("\0").filter(Boolean);
  const rules = criticalRules(repoDir, base).map((r) => globToRegExp(r.glob));
  const sides = { base: (p: string) => gitOr(repoDir, ["show", `${from}:${p}`]), head: (p: string) => gitOr(repoDir, ["show", `${to}:${p}`]) };
  const named = protectedChanges(changed, sides).map((p) => p.path);
  return [...new Set([...named, ...changed.filter((p) => rules.some((re) => re.test(p)))])];
}

/** The open findings nobody edited since the tree they were found on; one git cannot answer for is not claimed. */
function untouchedOf(repoDir: string, defects: readonly Defect[], tree: string): string[] {
  return defects.flatMap((d) => {
    if (d.closed !== null) return [];
    const edited = realEdits(repoDir, d.tree, tree, d.place ? [d.place.path] : undefined);
    return edited !== null && edited.length === 0 ? [maskOutbound(faultOf(d.text).first)] : [];
  });
}

/** Every line asked for now stands among the lines of the earlier receipt, and nobody edited the issue since. */
function sameAsks(ctx: RunContext, receipt: Record<string, unknown> | null, holds: readonly string[]): boolean {
  if (holds.some((h) => h.startsWith("the issue was edited"))) return false;
  const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
  const rows = receipt?.["issue_acceptance"];
  const then = new Set((Array.isArray(rows) ? (rows as ({ line?: unknown } | null)[]) : []).map((r) => flat(String(r?.line ?? ""))));
  const o = ctx.outputs();
  return labelAsks(ctx.provider, o.intake, o.plan, ctx.repoDir).asks.every((a) => then.has(flat(a)));
}

const tell = (ctx: RunContext, m: Moved, answer: MovedAnswer): void => {
  const say = answer.read === "whole" ? answer.say : `This review read only what changed since commit ${m.from}, which a model reviewed in run ${m.change!.run_id}.`;
  try {
    ctx.emit("review.moved", null, { read: answer.read, from: m.from, why: answer.read === "whole" ? answer.why : null, say: maskOutbound(say), untouched: m.untouched });
  } catch { /* the review stands without it */ }
};

/** null for a first run: nothing is read differently and nothing is said. */
export async function movedFacts(ctx: RunContext, tree: string): Promise<Moved | null> {
  const head = gitOr(ctx.repoDir, ["rev-parse", "HEAD"])?.trim() ?? null;
  const key = JSON.stringify([ctx.runDir, tree, head]);
  const had = kept.get(key);
  if (had) return had;
  const { readContinue, latestAttempt } = await import("../commands/issues_run.ts");
  const c = readContinue(ctx.runDir);
  if (!c) return null;
  const said = c.continues?.dir;
  const dir = said && existsSync(join(said, "receipt.json")) ? said : c.continues ? latestAttempt(ctx.repoDir, { runId: c.continues.run_id, branch: c.branch, headSha: c.head_sha }).dir : null;
  const file = dir ? join(dir, "receipt.json") : null;
  const receipt = readReceiptJson(file);
  const change = checkedChange(receipt);
  const reviewed = change?.review && change.run_id === c.continues?.run_id && sawAllCode(change.review.coverage) ? change : null;
  const from = reviewed?.head_sha ?? null;
  const under = from && head ? gitOr(ctx.repoDir, ["merge-base", "--is-ancestor", from, c.head_sha]) !== null &&
    gitOr(ctx.repoDir, ["merge-base", "--is-ancestor", c.head_sha, head]) !== null : null;
  const moved = from ? protectedMoved(ctx.repoDir, ctx.baseSha, from, tree) : null;
  const defects = c.defects ? storedDefects(c.defects, c.head_sha) : [];
  const reader = reviewProvider(ctx.repoDir, process.env, ctx.provider) ?? configuredReviewer(ctx.repoDir)?.provider ?? ctx.provider;
  const answer = movedRule({
    reviewed: reviewed ? { level: reviewed.review!.level, by_model: true } : null,
    signed: !!reviewed && (await (await import("./verify_cmd.ts")).verifyReceipt(file!)).verdict === "VERIFIED",
    same_asks: sameAsks(ctx, receipt, c.holds),
    same_reviewer: reviewed?.review?.provider === reader,
    base_then: reviewed?.base_sha ?? "",
    base_now: ctx.baseSha,
    base_merged: !!c.base_merge,
    under,
    risk_then: from ? riskOf(ctx.repoDir, ctx.baseSha, from) : null,
    risk_now: moved === null ? null : riskOf(ctx.repoDir, ctx.baseSha, tree),
    protected: moved ?? [],
  });
  const current = gitOr(ctx.repoDir, ["rev-parse", "HEAD"])?.trim() ?? null;
  const binding = current === head ? answer : whole("commit_gone", "the checkout head changed while the earlier review was checked");
  const m: Moved = { answer: binding, from: from?.slice(0, 12) ?? null, change: reviewed, defects, untouched: untouchedOf(ctx.repoDir, defects, tree) };
  kept.set(key, m);
  tell(ctx, m, binding);
  return m;
}

/** The earlier review as the reading the seal goes on from (seal.ts evaluateSeal `since`); null: the whole change is read. */
export async function reviewSince(ctx: RunContext): Promise<SealReview | null> {
  const tree = gitOr(ctx.repoDir, ["rev-parse", "HEAD^{tree}"])?.trim();
  const m = tree ? await movedFacts(ctx, tree).catch(() => null) : null;
  if (m?.answer.read !== "since") return null;
  return { head: m.change!.head_sha, xr: reviewOfChange(m.change!)!, depth: 0, costs: [], defects: m.defects.map((d) => ({ ...d })) };
}

/** The seal read the whole change after all: corrects the newest word on it, when that word was that only what moved is read. */
export function readWhole(ctx: RunContext): void {
  const said = [...kept].findLast(([key]) => (JSON.parse(key) as string[])[0] === ctx.runDir)?.[1];
  if (said?.answer.read === "since") tell(ctx, said, NO_ANSWER);
}

export type FollowRead = { from: string; earlier: string[]; n: number; defects: readonly Defect[] };

/** The first review of a run: of what moved, merged onto the earlier pass, else of the whole change. `discarded` gets a read of what moved that did not stand, for its cost. */
export async function firstRead(ctx: RunContext, tree: string, read: (follow?: FollowRead) => Promise<CrossReview | null>, discarded?: (xr: CrossReview) => void): Promise<CrossReview | null> {
  const m = await movedFacts(ctx, tree).catch(() => null);
  if (m?.answer.read !== "since") return read();
  const from = m.change!.head_sha;
  const prev = reviewOfChange(m.change!)!;
  const delta = gitOr(ctx.repoDir, ["diff", "--name-only", from, tree, "--", ".", ":(exclude).loki"]);
  if (delta !== null && delta.trim() === "") return prev;
  const fr = await read({ from, earlier: [], n: 80, defects: m.defects });
  const { followMerged } = await import("./stages/seal.ts");
  const merged = followMerged(prev, fr);
  if (merged) return merged;
  if (fr) discarded?.(fr);
  tell(ctx, m, NO_ANSWER);
  return read();
}
