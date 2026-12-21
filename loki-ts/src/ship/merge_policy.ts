// The merge policy of a team with no reviewer (#1011). The team names the kinds of VERIFIED change that may merge without one; Loki answers yes or no for
// one commit and can report that answer as a commit status. The code host does the merging, through a branch rule that requires the status: Loki has no
// merge bot. A change in a hold class is never a yes until its named approver answered. New file: `loki merge pr` gates a merge a person asked for.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeGit } from "../util/safe_git.ts";
import { writeAtomic } from "../util/repo_record.ts";
import { CATEGORIES, categoryOf, changeOf, type Category } from "./change.ts";
import { verifiedReceipt, type Place } from "./environments.ts";
import { judgeDir } from "./after_deploy.ts";
import { holdsOf, holdStates, moreHolds, waitingFor } from "./holds.ts";
import { POLICY_FILE } from "./targets.ts";

export const STATUS_NAME = "Loki merge policy";
export interface MergeAnswer { may: boolean; category: Category; head: string; reasons: string[] }

/** Whether this commit may merge without a reviewer under the team's own policy, with a sentence for each thing against it. */
export async function mergeAnswer(p: Place, base: string, head: string): Promise<MergeAnswer> {
  const from = safeGit(p.repoDir, ["merge-base", base, head]).trim();
  const change = changeOf(p.repoDir, from, head);
  const category = categoryOf(change.files.map((f) => f.path));
  const reasons: string[] = [];
  if (!change.files.length) reasons.push("the change is empty");
  if (!p.policy.merge_without_review.includes(category)) reasons.push(`${category} changes need a reviewer: your policy lets ${p.policy.merge_without_review.join(", ") || "no kind of change"} merge without one`);
  const receipt = await verifiedReceipt(p.repoDir, p.recordDir, head);
  if ("why" in receipt) reasons.push(`only a VERIFIED change may merge without a reviewer: ${receipt.why}`);
  const asked = "why" in receipt ? "" : receipt.asked;
  const found = holdsOf(change, asked);
  // the same reading a production deploy gets, asked only when nothing else already needs a reviewer
  const more = reasons.length ? [] : await moreHolds({ runDir: judgeDir(p.recordDir, head.slice(0, 12)), repoDir: p.repoDir }, change, asked, found, p.env);
  const states = holdStates([...found, ...more], head, p.policy, p.lines);
  reasons.push(...waitingFor(states, head, p.policy));
  return { may: reasons.length === 0, category, head, reasons };
}

/** Writes the categories into the repository's policy file, keeping everything else in it. */
export function setCategories(repoDir: string, names: readonly string[]): string[] {
  const unknown = names.filter((n) => !(CATEGORIES as readonly string[]).includes(n));
  if (unknown.length) throw new Error(`unknown kind of change: ${unknown.join(", ")} (there are: ${CATEGORIES.join(", ")})`);
  const file = join(repoDir, POLICY_FILE);
  if (!existsSync(file) && existsSync(file.replace(/json$/, "yaml"))) throw new Error("this repository's policy is a YAML file: add production.merge_without_review to it by hand");
  const doc = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as Record<string, Record<string, unknown>>;
  const root = (doc["policies"] ?? doc) as Record<string, Record<string, unknown>>;
  root["production"] = { ...root["production"], merge_without_review: [...new Set(names)] };
  writeAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
  return [...new Set(names)];
}

/** The GitHub branch rule that hands the decision to the code host: a pull request, no required reviewer, and Loki's status on the newest commit. */
export const branchRule = (branch: string): unknown => ({
  name: STATUS_NAME,
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
  rules: [
    { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true } },
    { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: STATUS_NAME }] } },
  ],
});

/** The gh arguments that report an answer on the commit itself, so a push after it needs a new answer. */
export const statusArgs = (repo: string, a: MergeAnswer): string[] => ["api", "--method", "POST", `repos/${repo}/statuses/${a.head}`, "-f", `state=${a.may ? "success" : "failure"}`, "-f", `context=${STATUS_NAME}`, "-f", `description=${(a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!).slice(0, 139)}`];
