// The merge policy of a team with no reviewer (#1011). The team names the kinds of VERIFIED change that may merge without one; Loki answers yes or no for
// one commit and can report that answer as a commit status. The code host does the merging, through a branch rule that requires the status: Loki never
// merges by itself; with delivery on it asks the host to arm the host's own merge. A change in a hold class is never a yes until its named approver
// answered. `loki merge pr` is a merge a person asked for, and where delivery is on it asks this same rule.
// A kind is allowed only by a named person, on a record of kept (reviewed or checked) changes above EARN_BAR, and the first bad result takes it back (13.22.0).
// What "may this merge without a reviewer" asks, each judged:
//   the policy file names the kind: keep (the half a reader of the repository sees; folding it into the signed line is named under later)
//   the signed allow line: keep. The earn bar: keep. Never alone for data: keep.
//   guarded paths: keep; it already matches every file under .loki/, so the journey files need no row of their own
//   a VERIFIED receipt and the holds: keep
//   no commit of anybody else under it (13.23.1): the receipts reach down to the base without a gap
//   a confirmed journey passes on this commit (13.23.0): a check that runs, not a case a reader judges
// The delivery switch lives here too: off unless the newest signed deliver line of a person says on. Anything that cannot be read is off.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { githubAppId } from "../integrations/adapter.ts";
import { safeGit } from "../util/safe_git.ts";
import { classifyRisk, criticalRules, diffFilesFromPatch, type RiskTier } from "../util/check_result.ts";
import { classSetting, mergeLimit } from "../util/grants.ts";
import { readOutcomes, recordDir as recordDirOf, repoId, withGate, writeAtomic, type RunOutcome } from "../util/repo_record.ts";
import { isSettled, kept, settledOf, takenBack } from "../measures/kept.ts";
import type { CardRow } from "../metrics/scorecard.ts";
import { actIds, appendShip, newShipId, personOf, readShip, sessionProblem, shipFile, shipRecordDir, type ActIds, type ReadLine } from "./ledger.ts";
import { deliveryJournal, deliveryReview, UNREADABLE_DELIVERIES, type DeliveryRecord } from "./deliver.ts";
import { CATEGORIES, categoryOf, changeOf, type Category } from "./change.ts";
import { mergeEvidence, yesTo, type Place } from "./environments.ts";
import { judgeDir } from "./after_deploy.ts";
import { holdsOf, holdStates, moreHolds, waitingFor } from "./holds.ts";
import { judgeOff } from "../features/opus_consult.ts";
import { POLICY_FILE, productionPolicy, distinctRehearsals } from "./targets.ts";
import { customerProof, journeysAnswer } from "./journeys.ts";
import type { PlantedRecord } from "../commands/verify_pr_planted.ts";

export const STATUS_NAME = "Loki merge policy";
export interface MergeAnswer { hold_review_unavailable?: true; receipt_pin?: string; customer_pin?: string; may: boolean; category: Category; head: string; reasons: string[] }

export const EARN_BAR = { window: 10, kept: 9, taken_back: 0 } as const; // of the newest 10 settled changes of the kind by Loki here
/** And of the wrong versions planted in this repository (loki verify-pr --history planted): this many judged, and none let through. */
export const PLANT_BAR = { judged: 10, let_through: 0 } as const;
export const NEVER_ALONE: readonly Category[] = ["schema"];
const NEVER_SAY = "A change to data always needs a person.";
export interface PlantedCount { judged: number; let_through: number; not_judged: number; /** false: no wrong version is in a file of this kind, so every one of the repository counts */ own: boolean }
export interface EarnRecord { category: Category; settled: number; kept: number; taken_back: number; meets: boolean; say: string; planted?: PlantedCount | null }
export interface AloneKind { category: Category; queue?: QueueGrant; github_app_id?: number | null; allowed: boolean; by: string | null; at: string | null; taken_back: { at: string; why: string; pr_url: string | null; by: string | null } | null; record: EarnRecord; can: ("allow" | "take_back")[]; say: string }
export interface AloneLine { at: string; github_app_id?: number | null; act: "allow" | "take_back"; category: string; by: string | null; why: string | null; pr_url: string | null; record: EarnRecord | null }
export interface AloneState { repo: string; kinds: AloneKind[]; say: string; log: AloneLine[] }

interface History { rows: CardRow[]; complete: boolean; planted: PlantedRecord | null }
const rowsOf = async (repoDir: string, env: NodeJS.ProcessEnv, now = new Date()): Promise<History> => {
  const { cardRows } = await import("../metrics/scorecard.ts");
  const { plantedRecord } = await import("../commands/verify_pr_planted.ts");
  return { ...((await cardRows(repoDir, env, now)) ?? { rows: [], complete: true }), planted: plantedRecord(repoDir) };
};

const UNJUDGED: readonly unknown[] = [null, "blocked", "stalled", "stale"];
/** The planted versions that count for one kind, and what they say about it. */
function plantedOf(category: Category, planted: PlantedRecord | null): { count: PlantedCount | null; meets: boolean; say: string; passed: PlantedRecord["rows"][number] | null } {
  if (!planted) return { count: null, meets: false, say: "No wrong versions are planted here yet (`loki verify-pr --history planted`).", passed: null };
  const wrong = [...planted.rows, ...planted.earlier].filter((r) => r.wrong === true), mine = wrong.filter((r) => r.file !== null && categoryOf([r.file]) === category);
  const own = mine.length > 0, rows = own ? [...mine, ...wrong.filter((r) => r.file === null)] : wrong;
  const judged = rows.filter((r) => !planted.earlier.includes(r) && !UNJUDGED.includes(r.check ?? null)).length;
  const through = rows.filter((r) => r.check === "verified").sort((a, b) => a.pr - b.pr);
  const count = { judged, let_through: through.length, not_judged: rows.filter((r) => UNJUDGED.includes(r.check ?? null)).length, own };
  const passed = through[0] ?? null;
  const every = own ? "" : ` No wrong version is in a ${category} file, so every one of this repository counts.`;
  const meets = !planted.unreadable.length && judged >= PLANT_BAR.judged && through.length <= PLANT_BAR.let_through;
  const say = passed
    ? `A planted wrong version of pull request #${passed.pr} passed the check (${passed.file === null ? "several files" : `${passed.file}, lines ${passed.lines ?? "unknown"}`}).`
    : planted.unreadable.length
      ? `The planted record does not count: ${planted.unreadable.join(", ")} could not be read.`
      : judged < PLANT_BAR.judged
        ? `${judged} of the ${PLANT_BAR.judged} planted wrong versions that are needed were judged.`
        : `${judged} planted wrong versions were judged and none passed.`;
  return { count, meets, say: say.replace(/[\r\n]+/g, " ") + every, passed };
}

/** The record of one kind: the newest EARN_BAR.window settled changes of it that Loki made here. */
function earnRecord(category: Category, { rows, complete, planted }: History): EarnRecord {
  const when = (r: CardRow): string => r.outcome.merged_at ?? r.outcome.read_at;
  const newest = rows
    .filter((r) => r.category === category)
    .sort((a, b) => Date.parse(when(b)) - Date.parse(when(a)))
    .map((r) => settledOf(r.outcome, r.stayed))
    .filter(isSettled)
    .slice(0, EARN_BAR.window);
  const settled = newest.length;
  const stood = newest.filter(kept).length;
  const back = newest.filter(takenBack).length;
  const stands = complete && settled >= EARN_BAR.window && stood >= EARN_BAR.kept && back <= EARN_BAR.taken_back;
  const plant = plantedOf(category, planted), meets = stands && plant.meets;
  const counts = `${stood} reviewed or checked and stood, ${back || "none"} taken back`;
  const say = !complete ? `${category}: the pull request history is incomplete or inconsistent. Check the run and outcome records before merging without a reviewer.` : settled < EARN_BAR.window
    ? `${category}: ${settled} of the ${EARN_BAR.window} settled changes that are needed; ${counts}. Not enough yet.`
    : `${category}: ${stood} of the newest ${settled} were reviewed or checked and stood, ${back || "none"} taken back.${stands ? "" : ` Under the bar: ${EARN_BAR.kept} are needed and none taken back.`}`;
  return { category, settled, kept: stood, taken_back: back, meets, say: `${say} ${plant.say}`, planted: plant.count };
}

/** Authority can change during a host read or status write. Check the same history as the initial grant. */
export async function historyHold(repoDir: string, category: string | null, env: NodeJS.ProcessEnv, now = new Date()): Promise<string | null> {
  if (!category || !(CATEGORIES as readonly string[]).includes(category)) return "The kind of change could not be confirmed.";
  const record = earnRecord(category as Category, await rowsOf(repoDir, env, now));
  return record.meets ? null : record.say;
}

/** The signed lines about one kind or all, in file order. A line whose signature does not hold is not here. */
const aloneLines = (lines: readonly ReadLine[], category?: string): ReadLine[] => lines.filter((l) => l.kind === "alone" && l.trusted && (category === undefined || l.data["category"] === category));
const newestAct = (lines: readonly ReadLine[], category: string): ReadLine | null => aloneLines(lines, category).at(-1) ?? null;
/** Rule 3 is queue-only. Earlier clients reject unknown rules instead of treating the grant as direct permission. */
const olderAllow = (line: ReadLine | null): boolean => line?.data["act"] === "allow" &&
  !(line.data.rule === 2 && line.data.queue === undefined ||
    line.data.rule === 3 && !!line.data.queue && validGrant(line.data.queue as QueueGrant));
/** Allowed now: the policy file names it and its newest signed line is an allow by the present rule. */
const allowedNow = (named: readonly string[], lines: readonly ReadLine[], category: string): boolean =>
  !(NEVER_ALONE as readonly string[]).includes(category) && named.includes(category) && newestAct(lines, category)?.data["act"] === "allow" && !olderAllow(newestAct(lines, category));
const namedIn = (repoDir: string): string[] => {
  try {
    return productionPolicy(repoDir).merge_without_review;
  } catch {
    return []; // a policy that cannot be read allows nothing
  }
};
/** The kinds a person allowed that the policy file still names. */
export function allowedKinds(repoDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const named = namedIn(repoDir), lines = named.length ? linesOf(repoDir, env) : [];
  return named.filter((k) => allowedNow(named, lines, k));
}
/** Never inherit an older binding when the newest signed permit omits or changes its sender. */
const appOf = (line: ReadLine | null, repo: string): number | null =>
  line?.data["repo"] === repo && typeof line.by === "string" && personOf(line.by) === line.by ? githubAppId(line.data["github_app_id"]) : null;
export function trustedApp(repoDir: string, category: string | null, env: NodeJS.ProcessEnv = process.env): number | null {
  if (!category) return null;
  const lines = linesOf(repoDir, env);
  return allowedNow(namedIn(repoDir), lines, category) ? appOf(newestAct(lines, category), repoId(repoDir).key) : null;
}
const linesOf = (repoDir: string, env: NodeJS.ProcessEnv): ReadLine[] => readShip(recordDirOf(repoId(repoDir), env));
const textOr = (v: unknown): string | null => (typeof v === "string" ? v : null);

export async function aloneState(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<AloneState> {
  const rows = await rowsOf(repoDir, env);
  const lines = linesOf(repoDir, env);
  const named = namedIn(repoDir);
  const kinds = CATEGORIES.map((category): AloneKind => {
    const record = earnRecord(category, rows);
    const last = newestAct(lines, category);
    const allowed = allowedNow(named, lines, category);
    const app = allowed ? appOf(last, repoId(repoDir).key) : null;
    const queue = allowed && last?.data.rule === 3 ? last.data.queue as QueueGrant : null;
    const never = NEVER_ALONE.includes(category);
    const back = last?.data["act"] === "take_back" ? { at: last.at, why: String(last.data["why"]), pr_url: textOr(last.data["pr_url"]), by: last.by } : null;
    const counts = record.say.slice(category.length + 2); // the sentence names the kind already
    const say = never
      ? `${category} always needs a reviewer. ${NEVER_SAY}`
      : allowed
        ? record.meets
          ? `${category} meets the policy allowed by ${last!.by} on ${last!.at.slice(0, 10)}. ${app ? `Requires GitHub App ${app} for unattended merging.${queue ? ` Queue only on ${queue.branch} with ${queue.policy_source} group policy. Loki verify must come from App ${queue.check_app_id}.` : ""}` : `A person merges until a GitHub App ID is signed: ${signApp(category)}.`} ${counts}`
          : `${category} needs a reviewer: allowed by ${last!.by}, but the record is under the bar now. ${counts}`
        : olderAllow(last)
          ? `${category}: allowed before reviews were counted. It must earn it again: ${record.kept} of the newest ${record.settled} were reviewed or checked and stood.`
        : back
          ? `${category} needs a reviewer: taken back on ${back.at.slice(0, 10)} (${back.why}). ${counts}`
          : named.includes(category)
            ? `${category} needs a reviewer: the policy file names it, but no person allowed it here. ${counts}`
            : `${category} needs a reviewer. ${counts}`;
    return { category, allowed, ...(queue ? { queue } : {}), github_app_id: app, by: allowed ? last!.by : null, at: allowed ? last!.at : null, taken_back: back, record, can: allowed ? ["take_back"] : !never && record.meets ? ["allow"] : [], say };
  });
  const on = kinds.filter((k) => k.allowed && k.record.meets && k.github_app_id).map((k) => k.category);
  const log = aloneLines(lines).map((l): AloneLine => ({ at: l.at, github_app_id: githubAppId(l.data["github_app_id"]), act: l.data["act"] as AloneLine["act"], category: String(l.data["category"]), by: l.by, why: textOr(l.data["why"]), pr_url: textOr(l.data["pr_url"]), record: (l.data["record"] as EarnRecord | null) ?? null }));
  return { repo: repoId(repoDir).key, kinds, say: on.length ? `${on.join(", ")} changes may merge unattended when VERIFIED, free of holds and protected by the matching GitHub App rule.${idle(repoDir, env)}` : "Every change needs a reviewer here.", log };
}

const signApp = (kind: string): string => `loki merge policy allow ${kind} --by NAME --github-app-id N`;
/** Only delivery asks the code host to merge, so a permission says when it is off. */
const idle = (repoDir: string, env: NodeJS.ProcessEnv): string => (deliverState(repoDir, env).on ? "" : " Delivery is off here, so Loki asks for no merge: loki deliver on --by NAME.");

const aloneLine = (repoDir: string, env: NodeJS.ProcessEnv, by: string | null, data: { act: AloneLine["act"]; category: string; why: string | null; pr_url: string | null; record: EarnRecord | null; rule?: 2 | 3; github_app_id?: number; repo?: string; queue?: QueueGrant }): void => {
  appendShip(shipRecordDir(repoDir, env), { id: newShipId(new Date()), kind: "alone", at: new Date().toISOString(), target: null, environment: null, commit: null, by, data: { ...data, ids: actIds(env), trace_id: null } });
};

export interface QueueGrant { branch: string; check_app_id: number; policy_source: "external" | "worker"; public_key: string }
export function queueGrant(repoDir: string, category: string | null, env: NodeJS.ProcessEnv): QueueGrant | null {
  if (!category) return null;
  const lines = linesOf(repoDir, env), permit = newestAct(lines, category);
  if (!permit || !allowedNow(namedIn(repoDir), lines, category) || !appOf(permit, repoId(repoDir).key)) return null;
  const grant = permit.data.queue as QueueGrant | undefined;
  if (grant === undefined) return null;
  if (!grant || !validGrant(grant)) throw new Error("Invalid signed queue permission.");
  return grant;
}
/** Revocation can consult the signer of the original queue request even
 * after a policy change. Never substitute a newer key or use this to grant. */
export function originalQueueGrant(lines: readonly ReadLine[], r: DeliveryRecord): QueueGrant | null {
  const q = r.queue_request, binding = q?.github;
  if (!q || !binding || !r.category || !r.status_app_id) return null;
  let ids: unknown;
  try { ids = JSON.parse(binding.authority); } catch { return null; }
  if (!Array.isArray(ids) || ids.length !== 2 || typeof ids[1] !== "string") return null;
  const permitId = ids[1];
  const permit = aloneLines(lines, r.category).filter(line => line.id === permitId);
  const line = permit[0], grant = line?.data.queue as QueueGrant | undefined;
  return permit.length === 1 && line && line.data.act === "allow" && line.data.rule === 3 &&
    appOf(line, q.repo) === r.status_app_id && grant && validGrant(grant) && grant.branch === q.base &&
    grant.policy_source === binding.policy_source ? grant : null;
}

function validGrant(grant: QueueGrant): boolean {
  return (grant.policy_source === "external" || grant.policy_source === "worker") && !!githubAppId(grant.check_app_id) && typeof grant.branch === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(grant.branch) &&
    !grant.branch.includes("..") && grant.branch.split("/").every(p => p && !p.startsWith(".") && !p.endsWith(".lock") && !p.endsWith(".")) &&
    typeof grant.public_key === "string" && /^[0-9a-f]{64}$/.test(grant.public_key) && !/^0+$/.test(grant.public_key);
}

export async function allowAlone(repoDir: string, category: string, by: string, env: NodeJS.ProcessEnv = process.env, app?: number, queue?: QueueGrant): Promise<{ ok: boolean; say: string }> {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  const session = sessionProblem(env);
  if (session) return no(session);
  const who = personOf(by, env);
  if (who.startsWith("error:")) return no(who.slice(7));
  if (!(CATEGORIES as readonly string[]).includes(category)) return no(`unknown kind of change: ${category} (there are: ${CATEGORIES.join(", ")})`);
  if (queue && (!app || !validGrant(queue))) return no("A queue grant needs a branch, policy and verification App IDs, and a public verification key.");
  if (app !== undefined && !githubAppId(app)) return no("Supply a positive GitHub App ID.");
  const kind = category as Category;
  if (NEVER_ALONE.includes(kind)) return no(NEVER_SAY);
  const repo = repoId(repoDir).key;
  const record = earnRecord(kind, await rowsOf(repoDir, env));
  if (!record.meets) return no(record.say);
  try {
    if (repoId(repoDir).key !== repo) return no("The repository changed while its history was being checked.");
    setCategories(repoDir, [...productionPolicy(repoDir).merge_without_review, kind]);
    aloneLine(repoDir, env, who, { act: "allow", category: kind, why: null, pr_url: null, record, rule: queue ? 3 : 2, ...(app ? { github_app_id: app, repo } : {}), ...(queue ? { queue } : {}) });
  } catch (e) {
    return no((e as Error).message);
  }
  if (queue) return { ok: true, say: `${kind} allowed only through the ${queue.branch} merge queue with GitHub App ${app}. ${record.say}${idle(repoDir, env)}` };
  return { ok: true, say: `${kind} allowed. ${app ? `Unattended merging requires GitHub App ${app}.` : `A person merges until a GitHub App ID is signed: ${signApp(kind)}.`} ${record.say}${app ? idle(repoDir, env) : ""}` };
}

/** Revoking a policy and reaching every known pending request are independent outcomes. */
async function reachOpen(repoDir: string, category: string, by: string | null, env: NodeJS.ProcessEnv, ok: boolean, say: string) {
  let issues: string[];
  try {
    const { needReviewer } = await import("./deliver_local.ts"); // it reads this module, so it is loaded here
    issues = await needReviewer(repoDir, category, by, env);
  } catch (e) {
    issues = [`Loki could not look for a merge that is armed already: ${(e as Error).message.split("\n")[0]}. Check open pull requests on the code host.`];
  }
  return { ok, reach_complete: issues.length === 0, say: [say, ...issues].join(" ") };
}

/** by null: Loki did it itself. Either the policy file or the signed line is enough to end the allow, so each is tried on its own. A change of the kind that is
 *  armed already is reached at once: the code host could merge it before the next pass. */
export async function takeBackAlone(repoDir: string, category: string, a: { by: string | null; why: string; pr_url?: string | null }, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; reach_complete?: boolean }> {
  let who: string | null = null;
  if (a.by !== null) {
    const session = sessionProblem(env);
    if (session) return { ok: false, say: session };
    who = personOf(a.by, env);
    if (who.startsWith("error:")) return { ok: false, say: who.slice(7) };
  }
  if (!(CATEGORIES as readonly string[]).includes(category)) return { ok: false, say: `unknown kind of change: ${category} (there are: ${CATEGORIES.join(", ")})` };
  const named = namedIn(repoDir);
  const allowed = newestAct(linesOf(repoDir, env), category)?.data["act"] === "allow";
  if (!named.includes(category) && !allowed) return reachOpen(repoDir, category, who, env, false, `${category} already needs a reviewer.`);
  const failed: string[] = [];
  if (named.includes(category)) {
    try {
      setCategories(repoDir, named.filter((n) => n !== category));
    } catch (e) {
      failed.push((e as Error).message);
    }
  }
  try {
    aloneLine(repoDir, env, who, { act: "take_back", category, why: a.why, pr_url: a.pr_url ?? null, record: null });
  } catch (e) {
    failed.push((e as Error).message);
  }
  // one of the two done: the kind is not allowed any more
  if (failed.length > 1) return { ok: false, say: failed.join("; ") };
  return reachOpen(repoDir, category, who, env, true, `${category} needs a reviewer again.${failed.length ? ` Not all of it was written: ${failed[0]}` : ""}`);
}

/** The first bad result takes a kind back: a revert, a rollback or a linked incident of a change of that kind. Returns the kinds it took back. */
export async function takeBackOnBad(repoDir: string, o: RunOutcome, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const after = o.after_deploy?.[0];
  if (!o.reverted && !after) return [];
  const { pullIdentity } = await import("../util/receipt_record.ts");
  const key = pullIdentity(o.pr_url);
  if (!key) return [];
  const category = (await rowsOf(repoDir, env)).rows.find((r) => pullIdentity(r.pr_url) === key)?.category;
  if (category === undefined || category === "unknown") return [];
  const lines = linesOf(repoDir, env);
  if (!allowedNow(namedIn(repoDir), lines, category)) return [];
  const why = `pull request #${/(\d+)\/?$/.exec(o.pr_url)?.[1] ?? "unknown"} was ${o.reverted ? "reverted" : after!.kind === "rollback" ? "rolled back" : "linked to an incident"}`;
  // a person who allowed the kind again after this result already answered it
  if (aloneLines(lines, category).some((l) => pullIdentity(String(l.data["pr_url"])) === key && l.data["why"] === why)) return [];
  return (await takeBackAlone(repoDir, category, { by: null, why, pr_url: o.pr_url }, env)).ok ? [category] : [];
}

/** A planted wrong version that passed the check ends the allow of every kind it counts for. Nothing gives it back: a person allows the kind again. */
export async function takeBackOnPlanted(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const named = namedIn(repoDir), lines = named.length ? linesOf(repoDir, env) : [];
  const allowed = CATEGORIES.filter((c) => allowedNow(named, lines, c));
  if (!allowed.length) return [];
  const { plantedRecord } = await import("../commands/verify_pr_planted.ts");
  const planted = plantedRecord(repoDir), taken: string[] = [];
  for (const category of allowed) {
    const passed = plantedOf(category, planted).passed;
    if (!passed) continue;
    const why = `a planted wrong version of pull request #${passed.pr} passed the check (run of ${planted!.started_at?.slice(0, 10) ?? "unknown date"})`;
    if (aloneLines(linesOf(repoDir, env), category).some((l) => l.data["act"] === "take_back" && l.data["why"] === why)) continue;
    if ((await takeBackAlone(repoDir, category, { by: null, why }, env)).ok) taken.push(category);
  }
  return taken;
}

// Files that decide what may merge, run or be read: a person always looks at a change to one, whatever its kind and record.
const GUARDED = /^\.(github|loki)\/|(^|\/)\.env(rc$|\..*$|$)|^(docs\/)?codeowners$/i;
/** Why a person must look at one of its files, or null: a guarded file, or a link or another repository inside this one, which can point anywhere. */
function guardedFile(repoDir: string, from: string, head: string, files: readonly { path: string }[]): string | null {
  const file = files.find((f) => GUARDED.test(f.path));
  if (file) return `${file.path} is a protected file, so a person always looks at a change to it`;
  // records of two parts: ":<old mode> <new mode> ..." and the path; without renames a moved link is one deleted and one added
  const raw = safeGit(repoDir, ["diff", "--raw", "--no-renames", "-z", from, head]).split("\0");
  for (let i = 0; i + 1 < raw.length; i += 2) if (/^:(120000|160000) |^:\d+ (120000|160000) /.test(raw[i]!)) return `${raw[i + 1]} is a link or another repository, so a person always looks at a change to it`;
  return null;
}

/** The computed risk tier of a change, which no environment setting lowers; null when it could not be measured. */
function tierOf(repoDir: string, from: string, head: string): RiskTier | null {
  try {
    const patch = safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-color", "--no-ext-diff", "-U0", from, head, "--", ".", ":(exclude).loki"]);
    return classifyRisk(diffFilesFromPatch(patch, criticalRules(repoDir, from)), {}, { gate: true }).computed;
  } catch {
    return null;
  }
}

/** Whether this commit may merge without a reviewer under the team's own policy, with a sentence for each thing against it. */
export type HeadChecks = { red: string[]; running: string[] } | null;
const UNNAMED = "its name was not read";
/** What the last outcome read stored of the host's checks of this commit; it holds counts, so no names. null: nothing was read. */
function storedChecks(p: Place, head: string): HeadChecks {
  const c = [...readOutcomes(p.recordDir).values()].find((o) => o.checks?.sha === head)?.checks;
  return c ? { red: c.failed ? [UNNAMED] : [], running: c.pending ? [UNNAMED] : [] } : null;
}
/** One sentence per red or running host check. Loki's own status is left out by name, or its no would keep itself red. A name is text of the host: one line. */
function checkReasons(c: HeadChecks): string[] {
  const names = (xs: readonly string[]): string[] => xs.filter((n) => n !== STATUS_NAME).map((n) => n.split(/[\r\n]/)[0]!);
  return c ? [...names(c.red).map((n) => `A host check is red: ${n}.`), ...names(c.running).map((n) => `A host check is still running: ${n}.`)] : [];
}

const runtimeFiles = (files: readonly { path: string }[]) => files.map(f => f.path).filter(p => !["docs","tests"].includes(categoryOf([p])));

/** Re-read the customer's signed decision after asynchronous host calls, also when restoring an older delivery. */
export function approvedCustomer(repoDir: string, base: string, head: string, pin: string | undefined, env: NodeJS.ProcessEnv): ReturnType<typeof customerProof> {
  const j = journeysAnswer(repoDir, head, env);
  if (!j.may) return { why: j.reasons[0] ?? "The customer checks could not be confirmed." };
  const changed = changeOf(repoDir, base, head);
  if (!changed.files.length) return { why: "The changed files could not be confirmed." };
  const proof = customerProof(repoDir, head, runtimeFiles(changed.files), env);
  return proof.why || proof.pin === pin ? proof : { why: "Customer approval changed. Run the checks again before automatic merge." };
}

export function customerHold(repoDir: string, base: string, head: string, pin: string | undefined, env: NodeJS.ProcessEnv): string | null {
  return approvedCustomer(repoDir, base, head, pin, env).why ?? null;
}

export const RECEIPT_CHANGED = "The verified receipts or the target commit changed. Verify the change again before automatic merge.";

export async function mergeAnswer(p: Place, base: string, head: string, checks?: HeadChecks, queueBranch?: string): Promise<MergeAnswer> {
  const from = safeGit(p.repoDir, ["merge-base", base, head]).trim();
  const change = changeOf(p.repoDir, from, head);
  const category = categoryOf(change.files.map((f) => f.path));
  const reasons: string[] = checkReasons(checks === undefined ? storedChecks(p, head) : checks);
  if (from !== safeGit(p.repoDir, ["rev-parse", "--verify", `${base}^{commit}`]).trim()) reasons.push("The branch is behind its target. Update it and verify the result before merging.");
  if (!change.files.length) reasons.push("the change is empty");
  const named = p.policy.merge_without_review;
  const permit = newestAct(p.lines, category);
  if (permit?.data.rule === 3 && (!queueBranch || queueGrant(p.repoDir, category, p.env)?.branch !== queueBranch))
    reasons.push("This permission only covers the signed GitHub merge queue branch.");
  if (NEVER_ALONE.includes(category)) reasons.push(NEVER_SAY);
  else if (!named.includes(category)) reasons.push(`${category} changes need a reviewer: your policy lets ${named.filter((k) => allowedNow(named, p.lines, k)).join(", ") || "no kind of change"} merge without one`);
  else if (olderAllow(newestAct(p.lines, category))) reasons.push(`${category} changes need a reviewer: allowed before reviews were counted. It must earn it again (loki merge policy allow ${category} --by NAME)`);
  else if (!allowedNow(named, p.lines, category)) reasons.push(`${category} changes need a reviewer: the policy file names them, but no person allowed them here (loki merge policy allow ${category} --by NAME)`);
  else {
    const why = await historyHold(p.repoDir, category, p.env, p.now());
    if (why) reasons.push(`${category} changes need a reviewer: the record is under the bar now. ${why}`);
  }
  const guarded = guardedFile(p.repoDir, from, head, change.files);
  if (guarded) reasons.push(guarded);
  const dataClass = classSetting(p.policy.data_class);
  const limited = mergeLimit(dataClass, dataClass === null ? null : tierOf(p.repoDir, from, head));
  if (limited) reasons.push(limited);
  const evidence = await mergeEvidence(p.repoDir, p.recordDir, base, head);
  if (evidence.why) reasons.push(evidence.why);
  const asked = evidence.asked;
  const found = holdsOf(change, asked);
  // the same reading a production deploy gets, asked only when nothing else already needs a reviewer
  const more = reasons.length ? [] : await moreHolds({ runDir: judgeDir(p.recordDir, head.slice(0, 12)), repoDir: p.repoDir }, change, asked, found, p.env);
  const states = holdStates([...found, ...(more ?? [])], head, p.policy, p.lines);
  reasons.push(...waitingFor(states, head, p.policy));
  const j = journeysAnswer(p.repoDir, head, p.env);
  if (!j.may) reasons.push(...j.reasons);
  const customer = j.may ? customerProof(p.repoDir, head, runtimeFiles(change.files), p.env) : {};
  if (customer.why) reasons.push(customer.why);
  if (!reasons.length && !evidence.current?.()) reasons.push(RECEIPT_CHANGED);
  return { may: reasons.length === 0, category, head, reasons, ...(more === null ? { hold_review_unavailable: true as const } : {}), ...(!reasons.length ? { receipt_pin: evidence.pin } : {}), ...(customer.pin && !reasons.length ? { customer_pin: customer.pin } : {}) };
}

// ---------- the delivery switch ----------

export interface DeliverState { auto_rehearse?: { switch_id: string; decision_id: string; by: string }; on: boolean; by: string | null; targets: string[]; until: string | null; limit_usd: number | null; spent_usd: number; unmeasured?: true /* a run since then has no measured cost */ }
type DeliverAct = "on" | "off" | "pause" | "spent" | "arm_request" | "arm" | "disarm" | "answer" | "revert" | "wrong_call";

const SWITCH_ACTS: readonly string[] = ["on", "off", "pause"];
export const lastSwitch = (lines: readonly ReadLine[]) => lines.findLast(l => l.kind === "deliver" && SWITCH_ACTS.includes(String(l.data["act"]))) ?? null;
const deliverOffState = (): DeliverState => ({ on: false, by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 });
/** A date alone runs to the end of that day, UTC. NaN when it is no date, so it never reads as still running. */
const endOf = (until: string): number => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59.999Z` : until);

/** The lines and the newest one that turned delivery on, off or paused. Null: the record cannot be read, its last line is torn, or a line that would decide is not signed. */
function deliverSwitch(repoDir: string, env: NodeJS.ProcessEnv) {
  try {
    const repo = repoId(repoDir), record = recordDirOf(repo, env);
    const { lines, complete } = deliveryJournal(record);
    if (!complete) return null;
    const last = lastSwitch(lines);
    return { lines, last, repo: repo.key, record };
  } catch {
    return null;
  }
}

/** A signed switch approves only its selected destinations as configured at that time. An older target name alone grants nothing. */
function targetProblem(repoDir: string, d: ReadLine["data"]): string | null {
  const names = d["targets"], pins = d["target_sha256"];
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string" || !n)) return "Delivery is off. Review the target list before enabling delivery.";
  if (!names.length) return null;
  const review = (targets: string[]) => `Delivery is off. Review the changed or unconfirmed delivery targets (${targets.join(", ")}) and any pending merges. A new configuration needs a fresh delivery decision.`;
  if (!Array.isArray(pins) || pins.length !== names.length) return review(names);
  try {
    const current = productionPolicy(repoDir).targets;
    const bad = names.filter((name, i) => {
      const t = current.find((x) => x.name === name);
      return !t || yesTo(t).setup !== pins[i];
    });
    return bad.length ? review(bad) : null;
  } catch { return review(names); }
}

// Rehearsal consent is independent of the code host switch. Its lifetime cannot span a stop,
// a new activation or an intervening decision. It never starts a run or resets spending.
function lastRehearsal(lines: readonly ReadLine[], on: ReadLine): ReadLine | undefined {
  return lines.findLast(l => l.kind === "deliver" && l.data["act"] === "rehearsal" && l.data["switch_id"] === on.id);
}

export function deliverState(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date(), expectedSwitch?: string): DeliverState {
  return stateOf(repoDir, deliverSwitch(repoDir, env), now, expectedSwitch);
}

function stateOf(repoDir: string, s: ReturnType<typeof deliverSwitch>, now: Date, expectedSwitch?: string): DeliverState {
  if (!s?.last || s.last.data["act"] !== "on" || s.last.by === null || (expectedSwitch && s.last.id !== expectedSwitch)) return deliverOffState();
  const d = s.last.data;
  const until = textOr(d["until"]);
  if (until !== null && !(endOf(until) > now.getTime())) return deliverOffState();
  if (targetProblem(repoDir, d)) return deliverOffState();
  const spends = s.lines.slice(s.lines.lastIndexOf(s.last) + 1).filter((l) => l.kind === "deliver" && l.trusted && l.data["act"] === "spent");
  const spent = spends.reduce((sum, l) => sum + (typeof l.data["usd"] === "number" && l.data["usd"] > 0 ? l.data["usd"] : 0), 0);
  const targets = Array.isArray(d["targets"]) ? d["targets"].filter((t): t is string => typeof t === "string") : [];
  const decision = lastRehearsal(s.lines, s.last);
  const auto = decision?.trusted && decision.by && decision.data["enabled"] === true &&
    decision.data["repo"] === s.repo && targets.length === 1 && decision.target === targets[0] &&
    Array.isArray(d["target_sha256"]) && decision.data["target_sha256"] === d["target_sha256"][0] &&
    s.lines.indexOf(decision) > s.lines.indexOf(s.last);
  return { on: true, by: s.last.by, targets, until, ...(auto ? { auto_rehearse: { switch_id: s.last.id, decision_id: decision.id, by: decision.by! } } : {}), limit_usd: typeof d["limit_usd"] === "number" ? d["limit_usd"] : null, spent_usd: spent, ...(spends.some((l) => typeof l.data["usd"] !== "number") ? { unmeasured: true as const } : {}) };
}

/** Identify the exact signed policy generations behind a head status. */
export function queuePolicyIdentity(repoDir: string, env: NodeJS.ProcessEnv,
    r: Pick<DeliveryRecord, "repo" | "category" | "status_app_id" | "targets">): string | null {
  const s = deliverSwitch(repoDir, env);
  if (!s?.last || !r.category || r.repo !== s.repo || !r.status_app_id || !r.targets.length) return null;
  const state = stateOf(repoDir, s, new Date());
  const permit = newestAct(s.lines, r.category);
  if (!state.on || !state.by || !permit || !allowedNow(namedIn(repoDir), s.lines, r.category) ||
      appOf(permit, s.repo) !== r.status_app_id || JSON.stringify(state.targets) !== JSON.stringify(r.targets)) return null;
  return JSON.stringify([s.last.id, permit.id]);
}

export function queueHeadProof(r: Pick<DeliveryRecord, "repo" | "change" | "base" | "head" | "category" |
    "receipt_pin" | "customer_pin" | "customer_base" | "status_app_id">, authority: string) {
  return { act: "queue_head_approval", repo: r.repo, change: r.change, base: r.base, head: r.head,
    category: r.category, authority, receipt_pin: r.receipt_pin ?? null, customer_pin: r.customer_pin ?? null,
    customer_base: r.customer_base ?? null, status_app_id: r.status_app_id ?? null };
}

/** A queued approval must still be under the same switch and permit as its
 * status or its previously signed dispatch request. */
export function queueAuthority(repoDir: string, env: NodeJS.ProcessEnv, r: DeliveryRecord): string | null {
  if (!r.head || !r.customer_base || !r.receipt_pin || !r.done.includes(`may:${r.base}:${r.head}`)) return null;
  const current = queuePolicyIdentity(repoDir, env, r);
  if (!current) return null;
  if (r.queue_request?.github) return r.queue_request.github.authority === current ? current : null;
  if (!queueGrant(repoDir, r.category, env)) return r.queue_approval === undefined ? current : null;
  if (r.queue_approval !== current) return null;
  const journal = deliveryJournal(recordDirOf(repoId(repoDir), env));
  const status = journal.lines.findLast(line => line.kind === "deliver" && line.trusted && line.data.act === "queue_head_approval" &&
    line.data.repo === r.repo && line.data.change === r.change);
  return journal.complete && status?.by === null && status.commit === r.head &&
    isDeepStrictEqual(status.data, queueHeadProof(r, current)) ? current : null;
}

/** The day on the clock of this machine, as the person who reads it counts days. */
const dayOf = (at: string): string => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** A person answered for a change that was taken back: they said the call was wrong, or turned delivery on again after it. */
export function answeredFor(repoDir: string, env: NodeJS.ProcessEnv = process.env): (change: string, at: string) => boolean {
  const said = (deliverSwitch(repoDir, env)?.lines ?? []).filter((l) => l.kind === "deliver" && l.trusted && l.by !== null);
  return (change, at) => said.some((l) => (l.data["act"] === "wrong_call" && l.data["change"] === change) || (l.data["act"] === "on" && l.at > at));
}

export function deliverSay(repoDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const s = deliverSwitch(repoDir, env);
  if (!s) return "Whether delivery is on for this repository could not be read, so it is off.";
  const l = s.last;
  if (!l) return "Delivery was never turned on for this repository.";
  const day = dayOf(l.at);
  if (l.data["act"] === "pause") return `Delivery is off: Loki paused it on ${day} because ${String(l.data["why"] ?? "").replace(/\s+/g, " ").trim().slice(0, 200).replace(/\.$/, "") || "no reason was written"}.`;
  if (l.data["act"] === "off") return `Delivery is off, turned off by ${l.by} on ${day}.`;
  const until = textOr(l.data["until"]);
  if (until !== null && !(endOf(until) > Date.now())) return `Delivery is off: it ended on ${until.slice(0, 10)}. ${l.by} had turned it on.`;
  const problem = targetProblem(repoDir, l.data);
  if (problem) return problem;
  const rehearsal = stateOf(repoDir, s, new Date()).auto_rehearse ? " Eligible builds can finish a local production rehearsal automatically. Real production still needs approval." : "";
  return `Delivery is on, turned on by ${l.by} since ${day}${until === null ? "" : `, until ${until.slice(0, 10)}`}.${rehearsal}`;
}

interface RecoveryPause { repo: string; change: string; commit: string | null; run_id: string | null; at: string; intent_at?: string }

/** A completed recovery may hand off to the Hub after a crash. Never infer that authority from the pause sentence. */
export function recoveryPause(record: string, r: DeliveryRecord): string | null {
  if (r.recovery?.ok !== true || !r.merge_commit) return null;
  const journal = deliveryJournal(record), pause = journal.complete && lastSwitch(journal.lines);
  if (!pause || pause.by !== null || pause.data["act"] !== "pause") return null;
  const prior = lastSwitch(journal.lines.slice(0, journal.lines.indexOf(pause)));
  const proof = pause.data["recovery"] as RecoveryPause | undefined;
  if (!prior?.by || prior.data["act"] !== "on" || !proof?.intent_at || proof.repo !== r.repo ||
      proof.change !== r.change || proof.run_id !== r.run_id || proof.commit !== r.merge_commit || proof.at !== r.recovery.at ||
      !(Date.parse(prior.at) <= Date.parse(proof.at) && Date.parse(proof.at) <= Date.parse(proof.intent_at) &&
        Date.parse(proof.intent_at) <= Date.parse(pause.at))) return null;
  if (r.intent) {
    if (r.intent.act !== "pause" || r.intent.key !== `pause:${r.change}` || r.intent.press || r.intent.at !== proof.intent_at) return null;
  } else if (r.state !== "taken_back" || r.steps.at(-1)?.act !== "pause") return null;
  return pause.id;
}

function appendDeliver(repoDir: string, env: NodeJS.ProcessEnv, by: string | null, data: { act: DeliverAct; recovery?: RecoveryPause; targets?: string[]; target_sha256?: string[]; until?: string | null; limit_usd?: number | null; why?: string | null; change?: string; head?: string | null; usd?: number | null; about?: string; ids?: ActIds; trace_id?: string | null }): void {
  const record = shipRecordDir(repoDir, env), file = shipFile(record);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(UNREADABLE_DELIVERIES);
  const now = new Date();
  appendShip(record, { id: newShipId(now), kind: "deliver", at: now.toISOString(), target: null, environment: null, commit: null, by, data: { targets: [], until: null, limit_usd: null, usd: null, about: null, why: null, change: null, head: null, ...data, ids: data.ids ?? actIds(env), trace_id: data.trace_id ?? null } });
}

function rehearsalOffer(repoDir: string, by: string, env: NodeJS.ProcessEnv) {
  if (sessionProblem(env) || personOf(by, env) !== by) return null;
  const journal = deliverSwitch(repoDir, env);
  if (!journal?.last || journal.last.data["act"] !== "on") return null;
  const { repo, record, last: on } = journal;
  const state = stateOf(repoDir, journal, new Date());
  if (!state.on || state.targets.length !== 1) return null;
  const policy = productionPolicy(repoDir), target = policy.targets.find(t => t.name === state.targets[0]);
  if (!distinctRehearsals(target)) return null;
  const enabled = !!state.auto_rehearse;
  // Revoking a permission must remain possible during a hold or after removal from the approver list.
  if (!enabled && (!judgeOff(env) || !policy.approvers.some(a => a.name === by) || deliveryReview(record).hold)) return null;
  const target_sha256 = yesTo(target).setup;
  const prior = lastRehearsal(journal.lines, on)?.id ?? null;
  const review = createHash("sha256").update(JSON.stringify(["local-rehearsal/1", repo, on.id, prior, by,
    target.name, target_sha256, policy.approvers, policy.team, enabled])).digest("hex");
  return { control: { target: target.name, target_sha256, enabled, review }, record, repo, switch_id: on.id };
}

export function rehearsalControl(repoDir: string, by: string, env: NodeJS.ProcessEnv = process.env) {
  try { return rehearsalOffer(repoDir, by, env)?.control ?? null; } catch { return null; }
}

export function decideRehearsal(repoDir: string, by: string, enabled: boolean, review: string, env: NodeJS.ProcessEnv = process.env) {
  const stale = { ok: false, say: "Rehearsal settings or permissions changed. Refresh and review them again." };
  if (sessionProblem(env) || !/^[a-f0-9]{64}$/.test(review)) return stale;
  const record = recordDirOf(repoId(repoDir), env);
  if (!existsSync(shipFile(record))) return stale;
  return withGate(join(record, "rehearsal.gate"), () => {
    const offer = rehearsalOffer(repoDir, by, env);
    if (!offer || offer.record !== record || offer.control.review !== review || enabled === offer.control.enabled) return stale;
    const { target, target_sha256 } = offer.control, now = new Date();
    const stat = lstatSync(shipFile(record));
    if (!stat.isFile() || stat.nlink !== 1 || !readFileSync(shipFile(record), "utf8").endsWith("\n")) return stale;
    // Use the reviewed record even if the checkout is repointed. A different switch cannot consume this decision.
    const decision = appendShip(record, { id: newShipId(now), kind: "deliver", at: now.toISOString(), target, environment: null,
      commit: null, by, data: { act: "rehearsal", enabled, review, switch_id: offer.switch_id, repo: offer.repo, target_sha256, ids: actIds(env) } });
    const after = deliverSwitch(repoDir, env);
    if (!after?.last || after.last.id !== offer.switch_id || lastRehearsal(after.lines, after.last)?.id !== decision.id) return stale;
    return { ok: true, say: enabled ? "Automatic local rehearsals are on for eligible future changes. Merge settings are unchanged."
      : "Automatic local rehearsals are off. Delivery and merge settings are unchanged." };
  });
}

export async function deliverOn(repoDir: string, a: { by: string; targets?: string[]; target_sha256?: string[]; until?: string | null; limit_usd?: number | null }, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  const session = sessionProblem(env);
  if (session) return no(session);
  const who = personOf(a.by, env);
  if (who.startsWith("error:")) return no(who.slice(7));
  if ("auto_rehearse" in a) return no("Review automatic local rehearsal separately. Delivery was not enabled.");
  const limit = a.limit_usd ?? null;
  if (limit !== null && !(Number.isFinite(limit) && limit > 0)) return no("The money limit must be a positive number.");
  const until = a.until ?? null;
  if (until !== null && !(endOf(until) > Date.now())) return no(`The end date must be a date that has not passed: ${until}`);
  try {
    const policy = productionPolicy(repoDir), configured = policy.targets;
    const targets = a.targets?.length ? [...new Set(a.targets)] : configured.map((t) => t.name);
    const unknown = targets.filter((n) => !configured.some((t) => t.name === n));
    if (unknown.length) return no(`Not a target of the policy file (${POLICY_FILE}): ${unknown.join(", ")}`);
    const target_sha256 = targets.map((n) => yesTo(configured.find((t) => t.name === n)!).setup);
    if (a.target_sha256 && JSON.stringify(a.target_sha256) !== JSON.stringify(target_sha256)) return no("The targets differ from those reviewed. Review the current destinations before enabling delivery.");
    const { hold } = deliveryReview(recordDirOf(repoId(repoDir), env));
    if (hold) return no(hold.say);
    appendDeliver(repoDir, env, who, { act: "on", targets, target_sha256, until, limit_usd: limit });
  } catch (e) {
    return no((e as Error).message);
  }
  if (!deliverState(repoDir, env).on) return no(`The line was written, but delivery still reads as off. ${deliverSay(repoDir, env)}`);
  return { ok: true, say: deliverSay(repoDir, env) };
}

/** by null: Loki paused it. */
export function deliverOff(repoDir: string, a: { by: string | null; why: string; act?: "off" | "pause"; recovery?: RecoveryPause }, env: NodeJS.ProcessEnv = process.env): { ok: boolean; say: string; unwritten?: true } {
  let who: string | null = null;
  if (a.by !== null) {
    const session = sessionProblem(env);
    if (session) return { ok: false, say: session };
    who = personOf(a.by, env);
    if (who.startsWith("error:")) return { ok: false, say: who.slice(7) };
  }
  try {
    appendDeliver(repoDir, env, who, { act: a.by === null ? "pause" : (a.act ?? "off"), why: a.why,
      ...(a.by === null && a.recovery ? { recovery: a.recovery } : {}) });
  } catch (e) {
    return { ok: false, unwritten: true, say: "The stop could not be recorded. " + (e as Error).message };
  }
  return { ok: true, say: deliverSay(repoDir, env) };
}

export function deliverLine(repoDir: string, by: string | null, data: { act: Exclude<DeliverAct, "on" | "off" | "pause">; base?: string; target_sha?: string; branch?: string; repo?: string; run_id?: string | null; receipt_pin?: string; customer_pin?: string; customer_base?: string; status_app_id?: number; targets?: string[]; change?: string; head?: string | null; usd?: number | null; about?: string; ids?: ActIds; trace_id?: string | null }, env: NodeJS.ProcessEnv = process.env): void {
  // the type keeps on, off and pause out; a caller past the type does not turn delivery on either
  if (SWITCH_ACTS.includes(data.act)) throw new Error("this line cannot turn delivery on or off");
  appendDeliver(repoDir, env, by, data);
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
export const branchRule = (branch: string, app?: number): unknown => ({
  name: STATUS_NAME,
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
  rules: [
    { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true } },
    { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: STATUS_NAME, ...(githubAppId(app) ? { integration_id: app } : {}) }] } },
  ],
});

/** The gh arguments that report an answer on the commit itself, so a push after it needs a new answer. */
export const statusArgs = (repo: string, a: MergeAnswer): string[] => ["api", "--method", "POST", `repos/${repo}/statuses/${a.head}`, "-f", `state=${a.may ? "success" : "failure"}`, "-f", `context=${STATUS_NAME}`, "-f", `description=${(a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!).slice(0, 139)}`];
