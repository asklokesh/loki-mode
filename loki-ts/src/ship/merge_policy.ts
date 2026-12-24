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
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeGit } from "../util/safe_git.ts";
import { readOutcomes, recordDir as recordDirOf, repoId, writeAtomic, type RunOutcome } from "../util/repo_record.ts";
import { isSettled, kept, settledOf, takenBack } from "../measures/kept.ts";
import type { CardRow } from "../metrics/scorecard.ts";
import { actIds, appendShip, newShipId, personOf, readShip, sessionProblem, shipFile, shipRecordDir, type ActIds, type ReadLine } from "./ledger.ts";
import { CATEGORIES, categoryOf, changeOf, type Category } from "./change.ts";
import { uncovered, verifiedReceipt, type Place } from "./environments.ts";
import { judgeDir } from "./after_deploy.ts";
import { holdsOf, holdStates, moreHolds, waitingFor } from "./holds.ts";
import { POLICY_FILE, productionPolicy } from "./targets.ts";
import { journeysAnswer } from "./journeys.ts";

export const STATUS_NAME = "Loki merge policy";
export interface MergeAnswer { may: boolean; category: Category; head: string; reasons: string[] }

export const EARN_BAR = { window: 10, kept: 9, taken_back: 0 } as const; // of the newest 10 settled changes of the kind by Loki here
export const NEVER_ALONE: readonly Category[] = ["schema"];
const NEVER_SAY = "A change to data always needs a person.";
export interface EarnRecord { category: Category; settled: number; kept: number; taken_back: number; meets: boolean; say: string }
export interface AloneKind { category: Category; allowed: boolean; by: string | null; at: string | null; taken_back: { at: string; why: string; pr_url: string | null; by: string | null } | null; record: EarnRecord; can: ("allow" | "take_back")[]; say: string }
export interface AloneLine { at: string; act: "allow" | "take_back"; category: string; by: string | null; why: string | null; pr_url: string | null; record: EarnRecord | null }
export interface AloneState { repo: string; kinds: AloneKind[]; say: string; log: AloneLine[] }

const rowsOf = async (repoDir: string, env: NodeJS.ProcessEnv, now = new Date()): Promise<CardRow[]> => {
  const { cardParts } = await import("../metrics/scorecard.ts");
  return (await cardParts(repoDir, env, now))?.rows ?? [];
};

/** The record of one kind: the newest EARN_BAR.window settled changes of it that Loki made here. */
function earnRecord(category: Category, rows: readonly CardRow[]): EarnRecord {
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
  const meets = settled >= EARN_BAR.window && stood >= EARN_BAR.kept && back <= EARN_BAR.taken_back;
  const counts = `${stood} reviewed or checked and stood, ${back || "none"} taken back`;
  const say = settled < EARN_BAR.window
    ? `${category}: ${settled} of the ${EARN_BAR.window} settled changes that are needed; ${counts}. Not enough yet.`
    : `${category}: ${stood} of the newest ${settled} were reviewed or checked and stood, ${back || "none"} taken back.${meets ? "" : ` Under the bar: ${EARN_BAR.kept} are needed and none taken back.`}`;
  return { category, settled, kept: stood, taken_back: back, meets, say };
}

/** The signed lines about one kind or all, in file order. A line whose signature does not hold is not here. */
const aloneLines = (lines: readonly ReadLine[], category?: string): ReadLine[] => lines.filter((l) => l.kind === "alone" && l.trusted && (category === undefined || l.data["category"] === category));
const newestAct = (lines: readonly ReadLine[], category: string): ReadLine | null => aloneLines(lines, category).at(-1) ?? null;
/** An allow signed before reviews were counted: no longer in force, and nothing is written about it. */
const olderAllow = (line: ReadLine | null): boolean => line?.data["act"] === "allow" && line.data["rule"] !== 2;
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
    const never = NEVER_ALONE.includes(category);
    const back = last?.data["act"] === "take_back" ? { at: last.at, why: String(last.data["why"]), pr_url: textOr(last.data["pr_url"]), by: last.by } : null;
    const counts = record.say.slice(category.length + 2); // the sentence names the kind already
    const say = never
      ? `${category} always needs a reviewer. ${NEVER_SAY}`
      : allowed
        ? record.meets
          ? `${category} may merge without a reviewer, allowed by ${last!.by} on ${last!.at.slice(0, 10)}. ${counts}`
          : `${category} needs a reviewer: allowed by ${last!.by}, but the record is under the bar now. ${counts}`
        : olderAllow(last)
          ? `${category}: allowed before reviews were counted. It must earn it again: ${record.kept} of the newest ${record.settled} were reviewed or checked and stood.`
        : back
          ? `${category} needs a reviewer: taken back on ${back.at.slice(0, 10)} (${back.why}). ${counts}`
          : named.includes(category)
            ? `${category} needs a reviewer: the policy file names it, but no person allowed it here. ${counts}`
            : `${category} needs a reviewer. ${counts}`;
    return { category, allowed, by: allowed ? last!.by : null, at: allowed ? last!.at : null, taken_back: back, record, can: allowed ? ["take_back"] : !never && record.meets ? ["allow"] : [], say };
  });
  const on = kinds.filter((k) => k.allowed && k.record.meets).map((k) => k.category);
  const log = aloneLines(lines).map((l): AloneLine => ({ at: l.at, act: l.data["act"] as AloneLine["act"], category: String(l.data["category"]), by: l.by, why: textOr(l.data["why"]), pr_url: textOr(l.data["pr_url"]), record: (l.data["record"] as EarnRecord | null) ?? null }));
  return { repo: repoId(repoDir).key, kinds, say: on.length ? `${on.join(", ")} changes may merge without a reviewer here when VERIFIED and not held.` : "Every change needs a reviewer here.", log };
}

const aloneLine = (repoDir: string, env: NodeJS.ProcessEnv, by: string | null, data: { act: AloneLine["act"]; category: string; why: string | null; pr_url: string | null; record: EarnRecord | null; rule?: 2 }): void => {
  appendShip(shipRecordDir(repoDir, env), { id: newShipId(new Date()), kind: "alone", at: new Date().toISOString(), target: null, environment: null, commit: null, by, data: { ...data, ids: actIds(env), trace_id: null } });
};

export async function allowAlone(repoDir: string, category: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  const session = sessionProblem(env);
  if (session) return no(session);
  const who = personOf(by, env);
  if (who.startsWith("error:")) return no(who.slice(7));
  if (!(CATEGORIES as readonly string[]).includes(category)) return no(`unknown kind of change: ${category} (there are: ${CATEGORIES.join(", ")})`);
  const kind = category as Category;
  if (NEVER_ALONE.includes(kind)) return no(NEVER_SAY);
  const record = earnRecord(kind, await rowsOf(repoDir, env));
  if (!record.meets) return no(record.say);
  try {
    setCategories(repoDir, [...productionPolicy(repoDir).merge_without_review, kind]);
    aloneLine(repoDir, env, who, { act: "allow", category: kind, why: null, pr_url: null, record, rule: 2 });
  } catch (e) {
    return no((e as Error).message);
  }
  return { ok: true, say: `${kind} may now merge without a reviewer when VERIFIED and not held. ${record.say}` };
}

/** The changes of this kind that may be about to merge: the code host is told no first, then the merge is disarmed. What could not be done, one sentence each. */
async function reachOpen(repoDir: string, category: string, by: string | null, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { needReviewer } = await import("./deliver_local.ts"); // it reads this module, so it is loaded here
    return (await needReviewer(repoDir, category, by, env)).map((x) => ` ${x}`).join("");
  } catch (e) {
    return ` Loki could not look for a merge that is armed already: ${(e as Error).message.split("\n")[0]}. Look at the open pull requests.`;
  }
}

/** by null: Loki did it itself. Either the policy file or the signed line is enough to end the allow, so each is tried on its own. A change of the kind that is
 *  armed already is reached at once: the code host could merge it before the next pass. */
export async function takeBackAlone(repoDir: string, category: string, a: { by: string | null; why: string; pr_url?: string | null }, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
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
  if (!named.includes(category) && !allowed) return { ok: false, say: `${category} already needs a reviewer.${await reachOpen(repoDir, category, who, env)}` };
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
  return { ok: true, say: `${category} needs a reviewer again.${failed.length ? ` Not all of it was written: ${failed[0]}` : ""}${await reachOpen(repoDir, category, who, env)}` };
}

/** The first bad result takes a kind back: a revert, a rollback or a linked incident of a change of that kind. Returns the kinds it took back. */
export async function takeBackOnBad(repoDir: string, o: RunOutcome, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const after = o.after_deploy?.[0];
  if (!o.reverted && !after) return [];
  const category = (await rowsOf(repoDir, env)).find((r) => r.pr_url === o.pr_url)?.category;
  if (category === undefined || category === "unknown") return [];
  const lines = linesOf(repoDir, env);
  if (!allowedNow(namedIn(repoDir), lines, category)) return [];
  const why = `pull request #${/(\d+)\/?$/.exec(o.pr_url)?.[1] ?? "unknown"} was ${o.reverted ? "reverted" : after!.kind === "rollback" ? "rolled back" : "linked to an incident"}`;
  // a person who allowed the kind again after this result already answered it
  if (aloneLines(lines, category).some((l) => l.data["pr_url"] === o.pr_url && l.data["why"] === why)) return [];
  return (await takeBackAlone(repoDir, category, { by: null, why, pr_url: o.pr_url }, env)).ok ? [category] : [];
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

export async function mergeAnswer(p: Place, base: string, head: string, checks?: HeadChecks): Promise<MergeAnswer> {
  const from = safeGit(p.repoDir, ["merge-base", base, head]).trim();
  const change = changeOf(p.repoDir, from, head);
  const category = categoryOf(change.files.map((f) => f.path));
  const reasons: string[] = checkReasons(checks === undefined ? storedChecks(p, head) : checks);
  if (!change.files.length) reasons.push("the change is empty");
  const named = p.policy.merge_without_review;
  if (NEVER_ALONE.includes(category)) reasons.push(NEVER_SAY);
  else if (!named.includes(category)) reasons.push(`${category} changes need a reviewer: your policy lets ${named.filter((k) => allowedNow(named, p.lines, k)).join(", ") || "no kind of change"} merge without one`);
  else if (olderAllow(newestAct(p.lines, category))) reasons.push(`${category} changes need a reviewer: allowed before reviews were counted. It must earn it again (loki merge policy allow ${category} --by NAME)`);
  else if (!allowedNow(named, p.lines, category)) reasons.push(`${category} changes need a reviewer: the policy file names them, but no person allowed them here (loki merge policy allow ${category} --by NAME)`);
  else {
    const record = earnRecord(category, await rowsOf(p.repoDir, p.env, p.now()));
    if (!record.meets) reasons.push(`${category} changes need a reviewer: the record is under the bar now. ${record.say}`);
  }
  const guarded = guardedFile(p.repoDir, from, head, change.files);
  if (guarded) reasons.push(guarded);
  const receipt = await verifiedReceipt(p.repoDir, p.recordDir, head);
  if ("why" in receipt) reasons.push(`only a VERIFIED change may merge without a reviewer: ${receipt.why}`);
  else {
    const gap = await uncovered(p.repoDir, p.recordDir, base, head);
    if (gap) reasons.push(gap);
  }
  const asked = "why" in receipt ? "" : receipt.asked;
  const found = holdsOf(change, asked);
  // the same reading a production deploy gets, asked only when nothing else already needs a reviewer
  const more = reasons.length ? [] : await moreHolds({ runDir: judgeDir(p.recordDir, head.slice(0, 12)), repoDir: p.repoDir }, change, asked, found, p.env);
  const states = holdStates([...found, ...more], head, p.policy, p.lines);
  reasons.push(...waitingFor(states, head, p.policy));
  const j = journeysAnswer(p.repoDir, head, p.env);
  if (!j.may) reasons.push(...j.reasons);
  return { may: reasons.length === 0, category, head, reasons };
}

// ---------- the delivery switch ----------

export interface DeliverState { on: boolean; by: string | null; targets: string[]; until: string | null; limit_usd: number | null; spent_usd: number; unmeasured?: true /* a run since then has no measured cost */ }
type DeliverAct = "on" | "off" | "pause" | "spent" | "arm" | "disarm" | "answer" | "revert" | "wrong_call";

const SWITCH_ACTS: readonly string[] = ["on", "off", "pause"];
const deliverOffState = (): DeliverState => ({ on: false, by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 });
/** A date alone runs to the end of that day, UTC. NaN when it is no date, so it never reads as still running. */
const endOf = (until: string): number => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59.999Z` : until);

/** The lines and the newest one that turned delivery on, off or paused. Null: the record cannot be read, its last line is torn, or a line that would decide is not signed. */
function deliverSwitch(repoDir: string, env: NodeJS.ProcessEnv): { lines: ReadLine[]; last: ReadLine | null } | null {
  try {
    const dir = recordDirOf(repoId(repoDir), env);
    let text = "";
    try {
      text = readFileSync(shipFile(dir), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    const lines = readShip(dir);
    const end = text.split("\n").filter((l) => l.trim() !== "").at(-1);
    if (end !== undefined) {
      const id = (JSON.parse(end) as { id?: unknown }).id;
      if (!lines.some((l) => l.id === id)) return null;
    }
    const deliver = lines.filter((l) => l.kind === "deliver");
    const last = deliver.findLast((l) => SWITCH_ACTS.includes(String(l.data["act"]))) ?? null;
    if ((deliver.length && !deliver.at(-1)!.trusted) || (last && !last.trusted)) return null;
    return { lines, last };
  } catch {
    return null;
  }
}

export function deliverState(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): DeliverState {
  const s = deliverSwitch(repoDir, env);
  if (!s?.last || s.last.data["act"] !== "on" || s.last.by === null) return deliverOffState();
  const d = s.last.data;
  const until = textOr(d["until"]);
  if (until !== null && !(endOf(until) > now.getTime())) return deliverOffState();
  const spends = s.lines.slice(s.lines.lastIndexOf(s.last) + 1).filter((l) => l.kind === "deliver" && l.trusted && l.data["act"] === "spent");
  const spent = spends.reduce((sum, l) => sum + (typeof l.data["usd"] === "number" && l.data["usd"] > 0 ? l.data["usd"] : 0), 0);
  const targets = Array.isArray(d["targets"]) ? d["targets"].filter((t): t is string => typeof t === "string") : [];
  return { on: true, by: s.last.by, targets, until, limit_usd: typeof d["limit_usd"] === "number" ? d["limit_usd"] : null, spent_usd: spent, ...(spends.some((l) => typeof l.data["usd"] !== "number") ? { unmeasured: true as const } : {}) };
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
  if (until !== null && !deliverState(repoDir, env).on) return `Delivery is off: it ended on ${until.slice(0, 10)}. ${l.by} had turned it on.`;
  return `Delivery is on, turned on by ${l.by} since ${day}${until === null ? "" : `, until ${until.slice(0, 10)}`}.`;
}

function appendDeliver(repoDir: string, env: NodeJS.ProcessEnv, by: string | null, data: { act: DeliverAct; targets?: string[]; until?: string | null; limit_usd?: number | null; why?: string | null; change?: string; head?: string | null; usd?: number | null; about?: string; ids?: ActIds; trace_id?: string | null }): void {
  const now = new Date();
  appendShip(shipRecordDir(repoDir, env), { id: newShipId(now), kind: "deliver", at: now.toISOString(), target: null, environment: null, commit: null, by, data: { targets: [], until: null, limit_usd: null, usd: null, about: null, why: null, change: null, head: null, ...data, ids: data.ids ?? actIds(env), trace_id: data.trace_id ?? null } });
}

export async function deliverOn(repoDir: string, a: { by: string; targets?: string[]; until?: string | null; limit_usd?: number | null }, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  const session = sessionProblem(env);
  if (session) return no(session);
  const who = personOf(a.by, env);
  if (who.startsWith("error:")) return no(who.slice(7));
  const limit = a.limit_usd ?? null;
  if (limit !== null && !(Number.isFinite(limit) && limit > 0)) return no("The money limit must be a positive number.");
  const until = a.until ?? null;
  if (until !== null && !(endOf(until) > Date.now())) return no(`The end date must be a date that has not passed: ${until}`);
  try {
    const named = productionPolicy(repoDir).targets.map((t) => t.name);
    const unknown = (a.targets ?? []).filter((t) => !named.includes(t));
    if (unknown.length) return no(`Not a target of the policy file (${POLICY_FILE}): ${unknown.join(", ")}`);
    const file = shipFile(shipRecordDir(repoDir, env));
    // a torn last line would swallow the new one; end it, so the line a person writes now stands on its own
    if (existsSync(file) && !readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
    appendDeliver(repoDir, env, who, { act: "on", targets: a.targets?.length ? [...new Set(a.targets)] : named, until, limit_usd: limit });
  } catch (e) {
    return no((e as Error).message);
  }
  if (!deliverState(repoDir, env).on) return no(`The line was written, but delivery still reads as off. ${deliverSay(repoDir, env)}`);
  return { ok: true, say: deliverSay(repoDir, env) };
}

/** by null: Loki paused it. */
export function deliverOff(repoDir: string, a: { by: string | null; why: string; act?: "off" | "pause" }, env: NodeJS.ProcessEnv = process.env): { ok: boolean; say: string } {
  let who: string | null = null;
  if (a.by !== null) {
    const session = sessionProblem(env);
    if (session) return { ok: false, say: session };
    who = personOf(a.by, env);
    if (who.startsWith("error:")) return { ok: false, say: who.slice(7) };
  }
  try {
    appendDeliver(repoDir, env, who, { act: a.by === null ? "pause" : (a.act ?? "off"), why: a.why });
  } catch (e) {
    return { ok: false, say: (e as Error).message };
  }
  return { ok: true, say: deliverSay(repoDir, env) };
}

export function deliverLine(repoDir: string, by: string | null, data: { act: "spent" | "arm" | "disarm" | "answer" | "revert" | "wrong_call"; change?: string; head?: string | null; usd?: number | null; about?: string; ids?: ActIds; trace_id?: string | null }, env: NodeJS.ProcessEnv = process.env): void {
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
