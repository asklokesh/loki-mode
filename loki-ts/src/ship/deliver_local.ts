// The real parts of the delivery line: the code host, the deploy targets, the app and the record on this machine. New file: no module holds the real deps
// of the line, as wide/local_deps.ts does for wide. ship/deliver.ts decides what happens; nothing here decides, it asks or does one thing.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename, isAbsolute, join } from "node:path";
import { endLeftClones, followUpPass, stopPass, type FollowState } from "../commands/issues_watch.ts";
import { applyUndo } from "../commands/undo_apply.ts";
import { readEvents } from "../engine10/events.ts";
import { STATUS_NAME, answeredFor, customerHold, deliverLine, deliverOff, deliverSay, deliverState, historyHold, mergeAnswer, takeBackAlone, trustedApp, type DeliverState, type HeadChecks } from "./merge_policy.ts";
import { STAND_IN_APP_ID, type StandInForge } from "../integrations/git_plain.ts";
import { codeHost } from "../integrations/code_hosts.ts";
import { unsupported, type AdapterResult, type SourceControlAdapter } from "../integrations/adapter.ts";
import { appendDeliveryEvent, originRepo } from "../integrations/delivery.ts";
import { sendShip } from "../trace/send.ts";
import { appProbe, stopApp } from "../util/app_probe.ts";
import { mergeState } from "../util/base_guard.ts";
import { runCost } from "../util/child_ledger.ts";
import { isLokiPrBranch } from "../util/pr_lessons.ts";
import { cleanQuoted, redactSecrets } from "../util/redact.ts";
import { rawHostId } from "../util/outbox.ts";
import { deliveredHeadOf, outcomeRows, prRefOf } from "../util/receipt_record.ts";
import { createExclusive, ensureSub, holderLive, listRuns, recordDir, repoId, withGate } from "../util/repo_record.ts";
import { processStartTime, runOwnerAlive } from "../util/run_pid.ts";
import { safeGit } from "../util/safe_git.ts";
import { liveUrl } from "./after_deploy.ts";
import { NEEDS, actAt, atSetup, goesBackTo, linesFor, moveTo, placeOf, rehearsalMatches, rollBack, verifiedReceipt, yesLine, yesTo, type Place } from "./environments.ts";
import { productionPolicy, type TargetSpec } from "./targets.ts";
import { liveBefore, readShipJournal, shipFile, shipRecordDir, standings, type Environment, type Standing } from "./ledger.ts";
import { AUTO_OVER, BY_PERSON, JOURNEYS_EVERY, approvedArm, automaticArms, automaticRequests, deliveryJournal, UNREADABLE_DELIVERIES, ended, endUnknown, liveFails, mayBeArmed, mayKey, newRecord, notAllBack, programMergeTurn, type ProgramActIds, type ProgramPull, readRecords, rehearsalOnly, stateSay, step, undoOf, writeRecord, type DeliverDeps, type DeliverStep, type DeliverStateName, type DeliveryRecord, type JourneysAsked, type LiveFail } from "./deliver.ts";
import { NONE_CONFIRMED, checkBuildJourneys, checkJourneys, checkPromotionExamples, journeysAnswer, journeysState, livedOn, passedIn, type JourneyResult } from "./journeys.ts";

const no = (reason: string, unsure = false): { ok: false; reason: string; retryable: boolean; unsure?: true } => ({ ok: false, reason, retryable: true, ...(unsure ? { unsure: true as const } : {}) });
/** Refused for good: asking again changes nothing. */
const never = (reason: string): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable: false });
const yes = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const done: { ok: true; value: undefined } = { ok: true, value: undefined };
const OFF = "Delivery is off for this repository, so nothing was sent.";
/** The sentence may be posted on the pull request, so no folder of this machine is in it, and it is the same sentence each time. */
const said = (e: unknown): string => {
  const line = redactSecrets((e as Error).message).split("\n")[0]!;
  if (/^Command failed: git\b/.test(line)) return "a git command could not finish on this machine";
  return line.replace(/(?<![:\w/])\/(?:[^\s'"`:,;()/]+\/)+[^\s'"`:,;()]*/g, "a folder on this machine").slice(0, 300);
};

const git = (repoDir: string, ...args: string[]): string => safeGit(repoDir, args).trim();
const tryGit = (repoDir: string, ...args: string[]): string | null => {
  try {
    return git(repoDir, ...args);
  } catch {
    return null;
  }
};
/** A commit the host named may not be here yet. A name that is not a branch or a full commit is never handed to git. */
const fetched = (repoDir: string, ref: string): void => {
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(ref)) tryGit(repoDir, "fetch", "--quiet", "origin", ref);
};
/** A cached tracking ref cannot attest to the target after a failed fetch. Ask for the branch, never a tag of the same name. */
function currentBase(repoDir: string, branch: string): string | null {
  if (!/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch)) return null;
  if (tryGit(repoDir, "fetch", "--quiet", "--no-tags", "origin", `refs/heads/${branch}`) === null) return null;
  const tip = tryGit(repoDir, "rev-parse", "--verify", "FETCH_HEAD^{commit}");
  return tip && tip === tryGit(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`) ? tip : null;
}
/** A fast-forward merge has no commit of its own: git on this machine, not the host, says the head was once the tip of the base. A head that came in under a merge
 *  commit is in the base too, but that build never was the base, so being an ancestor is not enough. */
const wasTip = (repoDir: string, head: string, base: string): boolean => {
  if (tryGit(repoDir, "merge-base", "--is-ancestor", head, base) === null) return false;
  const since = tryGit(repoDir, "rev-list", "--first-parent", "--parents", `${head}..${base}`);
  if (since === null) return false;
  return since === "" || since.split("\n").at(-1)!.split(" ")[1] === head;
};
/** Whether build `big` holds commit `small`; null when either is not here to be asked. */
const holds = (repoDir: string, big: string, small: string): boolean | null => {
  if (big === small) return true;
  const here = (c: string): boolean => tryGit(repoDir, "cat-file", "-e", `${c}^{commit}`) !== null;
  for (const c of [big, small]) {
    if (here(c)) continue;
    fetched(repoDir, c);
    if (!here(c)) return null;
  }
  return tryGit(repoDir, "merge-base", "--is-ancestor", small, big) !== null;
};
/** What is in a place, as the record counts for the target the way it is set up now: a rehearsal put nothing in a real place. */
const thereIn = (p: Place, t: TargetSpec, environment: Environment): Standing | undefined => standings(linesFor(p.lines, t)).find((s) => s.target === t.name && s.environment === environment && atSetup(p.lines, t, s));
/** The place runs this commit: this very build, or a later healthy one that contains it. One yes for a batch covers every change in the build it names. */
const carries = (repoDir: string, there: Standing | undefined, commit: string): boolean =>
  there?.state === "live" && !!there.commit && (there.commit === commit || (there.healthy && holds(repoDir, there.commit, commit) === true));
const originOf = (repoDir: string): string => tryGit(repoDir, "config", "--get", "remote.origin.url") ?? "";

/** The app of exactly one commit, started from a detached checkout under the record folder, and stopped and removed however `use` ends. */
export async function withAppAt<T>(repoDir: string, commit: string, env: NodeJS.ProcessEnv, use: (url: string) => Promise<T>): Promise<AdapterResult<T>> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return no("a full commit is needed to start the app", true);
  const dir = join(ensureSub(shipRecordDir(repoDir, env), "deliver"), `app-${commit.slice(0, 12)}-${randomBytes(3).toString("hex")}`);
  const ownProject = `loki-deliver-${randomBytes(6).toString("hex")}`;
  try {
    fetched(repoDir, commit);
    git(repoDir, "worktree", "add", "--quiet", "--detach", dir, commit);
    const probe = await appProbe(dir, join(dir, ".loki"), { skipStop: true, ownProject, timeoutMs: 180_000 });
    const booted = probe.checks.find((c) => c.name === "app boot")?.result === "pass";
    if (!booted || !probe.url) return no("the app of this commit could not be started here", true);
    return yes(await use(probe.url));
  } catch (e) {
    return no(said(e), true);
  } finally {
    if (existsSync(dir)) {
      stopApp(dir, { ownProject });
      tryGit(repoDir, "worktree", "remove", "--force", dir);
    }
  }
}

/** Only a configured rehearsal can receive extra customer examples. Recheck its signed deployment across every read. */
function rehearsalGuard(p: Place, t: TargetSpec, environment: Environment, there: Standing | undefined, url: string) {
  const setup = yesTo(t).setup;
  return (): boolean => {
    if (t.provider !== "rehearsal" || t.url?.[environment] !== url || !there?.deploy || !there.commit || !there.rehearsal) return false;
    const journal = readShipJournal(p.recordDir);
    if (!journal.complete) return false;
    const latest = { ...p, lines: journal.lines, policy: productionPolicy(p.repoDir) };
    const spec = latest.policy.targets.find(x => x.name === t.name);
    if (!spec || yesTo(spec).setup !== setup) return false;
    const now = thereIn(latest, spec, environment);
    return now?.deploy === there.deploy && now.commit === there.commit &&
      rehearsalMatches(latest, { target: t.name, environment }, now);
  };
}

export function targetJourneys(p: Place, t: TargetSpec, environment: Environment, observations?: Map<string, JourneyResult>) {
  const there = thereIn(p, t, environment);
  const url = liveUrl(t, environment, there?.url ?? null);
  if (!url) return null;
  const setup = yesTo(t).setup, rehearsal = t.provider === "rehearsal";
  const matches = rehearsalGuard(p, t, environment, there, url);
  const currentRehearsal = () => matches() && (!observations || deliverState(p.repoDir, p.env).targets.includes(t.name));
  // A manual check can display the result, but cannot add a destination to automatic rollback history.
  return checkJourneys(p.repoDir, { at: "live", url, target: t.name, environment, setup, rehearsal, currentRehearsal,
    observations, deploy: there?.deploy, build: observations ? there?.commit : null }, p.env);
}

/** Runs the journeys on what is live in each target. A check that could not tell is never read as a failure, and a failure never as cannot tell. A failure counts
 *  only for a journey that passed on a commit the live build holds: one of a feature that is still on its way takes nothing back.
 *  first: asked before a production deploy, so an empty place and a feature that is not there yet do not hold it. */
async function journeysLive(repoDir: string, env: NodeJS.ProcessEnv, first = false): Promise<AdapterResult<JourneysAsked>> {
  const p = placeOf(repoDir, env);
  const targets = deliverState(repoDir, env).targets.flatMap((n) => p.policy.targets.find((t) => t.name === n) ?? []);
  if (!targets.length) return no("no target of delivery is in the policy file", true);
  const failing: string[] = [], fails: LiveFail[] = [];
  const looked_at = new Date().toISOString();
  let unsure: string | null = null;
  for (const t of targets) {
    const where: Environment = t.environments.includes("production") ? "production" : "staging";
    const there = thereIn(p, t, where);
    if (first && where === "production" && (there === undefined || there.state === "empty")) continue; // the first build of this target: a person's yes decides
    const observations = new Map<string, JourneyResult>();
    const answer = await targetJourneys(p, t, where, observations);
    if (!answer) {
      unsure = `${t.name} has no live address`;
      continue;
    }
    const build = there?.commit ?? null;
    const site = { target: t.name, environment: where, setup: yesTo(t).setup, rehearsal: t.provider === "rehearsal" };
    if (answer.reasons.length === 1 && answer.reasons[0] === NONE_CONFIRMED) {
      unsure = `No journey counts here, so Loki cannot tell whether ${t.name} works. Confirm one with: loki journeys confirm ID --by NAME`;
      continue;
    }
    // a squash leaves another commit on the base than the one the journeys ran on, and the record knows both
    const merged = readRecords(shipRecordDir(repoDir, env));
    const inBuild = (c: string): boolean => build !== null && (holds(repoDir, build, c) === true || merged.some((r) => r.head === c && r.merge_commit !== null && holds(repoDir, build, r.merge_commit) === true));
    const counting = journeysState(repoDir, env).journeys.filter((j) => j.state === "confirmed" && j.counts && !j.flaky);
    const failed = counting.filter((j) => j.confirmation && observations.get(j.confirmation)?.ok === false);
    const bad = failed.filter((j) => passedIn(repoDir, j.id, inBuild, env, site));
    const early = failed.filter((j) => !bad.includes(j));
    if (bad.length) {
      const fail = blamable(repoDir, env, p, t, where, build!, bad.map((j) => j.id), new Set(bad.filter((j) => observations.get(j.confirmation!)?.dropped).map((j) => j.id)));
      // Reusing a commit or journey name after its deployment or checks changed starts a new pair of observations.
      if (there?.deploy) fail.scope = createHash("sha256").update(JSON.stringify([
        yesTo(t).setup, there.deploy, counting.map((j) => [j.id, j.confirmation, !!j.coverage]),
      ])).digest("hex");
      fails.push(fail);
    }
    if (bad.length) failing.push(`On ${t.name}, where build ${build!.slice(0, 12)} is live, this fails: ${bad.map((j) => j.words.replace(/[.\s]+$/, "")).join("; ")}.`); // not the words of the script: they change, and the sentence is posted
    else if (early.length && !first) unsure = `${early[0]!.words}: fails on ${t.name}, and it never passed on a build that is there, so Loki cannot tell whether something broke`;
    else if (answer.reasons.length > early.length) unsure = answer.reasons.find((x) => x !== NONE_CONFIRMED && !early.some((j) => x.startsWith(`${j.words}: fails`))) ?? `the journeys on ${t.name} could not all be told`;
  }
  if (failing.length) return yes({ may: false, reasons: failing, fails, looked_at });
  return unsure ? no(unsure, true) : yes({ may: true, reasons: [] });
}

/** Which failing journeys a live build can be blamed for: the build before it is known, is its first parent (so nothing else arrived with it), the journey passed
 *  there while it was live, and it never passed on this build or one that holds it. */
function blamable(repoDir: string, env: NodeJS.ProcessEnv, p: Place, t: TargetSpec, environment: Environment, build: string, failing: string[], dropped: ReadonlySet<string>): LiveFail {
  const not = (why: string): LiveFail => ({ target: t.name, environment, build, ids: [], why });
  const current = thereIn(p, t, environment);
  const prior = current?.commit === build ? liveBefore(linesFor(p.lines, t), t.name, environment, current.deploy) : null;
  const before = prior?.commit;
  if (!prior || !before) return not(`No build was live on ${t.name} before this one.`);
  if (tryGit(repoDir, "rev-parse", "--verify", "--quiet", `${build}^1`) !== before) return not(`More than this change arrived on ${t.name} with this build.`);
  const site = { target: t.name, environment, setup: yesTo(t).setup, rehearsal: t.provider === "rehearsal", previous: { commit: before, deploy: prior.deploy } };
  const lived = failing.map((id) => ({ id, on: livedOn(repoDir, id, site, env) }));
  const passedBefore = lived.filter((j) => j.on.includes(before));
  if (!passedBefore.length) return not(`It never passed on the build that was live on ${t.name} before.`);
  const ids = passedBefore.filter((j) => !j.on.some((c) => holds(repoDir, c, build) !== false)).map((j) => j.id);
  const wrong = ids.filter((id) => !dropped.has(id)); // a wrong answer counts by itself; only dropped connections are marked
  return ids.length ? { target: t.name, environment, build, ids: wrong.length ? wrong : ids, why: null, ...(wrong.length ? {} : { dropped: true as const }) } : not("It passed on this build earlier.");
}

/** Takes one change's build out of a place, for Loki or for a person. A later build that holds it is taken back too; a build that does not hold it is left
 *  alone, and nothing goes back to an earlier build that still holds it. */
export async function takeBackBuild(repoDir: string, env: NodeJS.ProcessEnv, a: { environment: Environment; target: string; commit: string; by: string; reason: string; deliveryOn?: () => boolean }): Promise<AdapterResult<{ say: string; moved?: false }>> {
  const p = placeOf(repoDir, env);
  const where = `${a.environment} of ${a.target}`;
  const t = p.policy.targets.find((x) => x.name === a.target);
  if (!t) return never(`no target ${a.target} is set up in .loki/policies.json`);
  const there = thereIn(p, t, a.environment);
  if (!there?.commit) return never(`nothing Loki put there is in ${where}`);
  const held = holds(repoDir, there.commit, a.commit);
  if (held === false) return yes({ say: `This change is not in ${where} any more, so nothing was moved.`, moved: false });
  if (held === null) return never(`Loki cannot tell whether this change is in ${where}, so a person takes it back`);
  const to = goesBackTo(p.lines, t, a.environment);
  if (to !== null && holds(repoDir, to, a.commit) !== false) return never(`the earlier build of ${where} may hold this change too, so a person takes it back`);
  const m = await rollBack(p, { target: a.target, environment: a.environment, by: a.by, reason: a.reason, ...(a.deliveryOn ? { deliveryOn: a.deliveryOn } : {}) });
  const say = [...m.refused, ...m.say].join("; ");
  if (m.ok) return yes({ say });
  if (m.refused.length) return / is moving a build to /.test(say) ? no(say) : never(say);
  return m.unsure ? no(say, true) : never(say);
}

/** The revert pull request of a merged change: applyUndo makes the branch, the host opens it. Never a revert of a revert. */
export async function revertPull(repoDir: string, r: DeliveryRecord, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ pr_url: string }>> {
  if (r.branch.startsWith("loki/undo-") || /^revert\b/i.test(r.title)) return never("this change is itself a revert, and Loki does not revert a revert");
  if (!r.merge_commit) return never("this change has no merge commit, so there is nothing to revert");
  try {
    fetched(repoDir, r.base);
    fetched(repoDir, r.merge_commit);
    const parents = git(repoDir, "rev-list", "--parents", "-n", "1", r.merge_commit).split(" ").slice(1);
    let shas = [r.merge_commit];
    if (parents.length > 1) shas = git(repoDir, "rev-list", "--no-merges", `${parents[0]}..${parents[1]}`).split("\n").filter(Boolean);
    else if (r.head === r.merge_commit) {
      // a fast forward: only the trailer of the run says which commits were this change's
      const rows = git(repoDir, "log", "-n", "200", "--format=%H%x09%(trailers:key=Loki-Run,valueonly,separator=%x2c)", r.merge_commit).split("\n").map((l) => l.split("\t"));
      const end = rows.findIndex((x) => x[1] !== r.run_id);
      shas = rows.slice(0, end < 0 ? rows.length : end).map((x) => x[0]!);
      if (!r.run_id || !shas.length) return never("Loki cannot tell which commits this change added, so a person reverts it");
    } else if (r.head) {
      // a rebase left each of the change's commits on the base; a squash left one
      fetched(repoDir, r.head);
      const log = (...args: string[]): string => tryGit(repoDir, "log", "--format=%s%x00%an%x00%at", ...args) ?? "";
      const own = log(`${r.merge_commit}..${r.head}`, "--no-merges", `^${parents[0]}`);
      const count = own ? own.split("\n").length : 1;
      if (count > 1 && log("-n", String(count), r.merge_commit) === own) shas = git(repoDir, "rev-list", "-n", String(count), r.merge_commit).split("\n");
    }
    const id = `deliver-${r.change}`;
    const branch = `loki/undo-${id}`;
    const dir = ensureSub(shipRecordDir(repoDir, env), "deliver");
    const made = tryGit(repoDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    // a branch that adds nothing is what a process left that died before it wrote the revert
    const empty = made !== null && tryGit(repoDir, "rev-list", "--count", `origin/${r.base}..${branch}`) === "0";
    if (empty) git(repoDir, "update-ref", "-d", `refs/heads/${branch}`, made!);
    if (made === null || empty) {
      const out: string[] = [];
      const code = await applyUndo(
        { run_id: id, verdict: "UNCHECKED" as never, base_sha: parents[0]!, head_sha: r.merge_commit, branch: r.branch, branch_local: false, remote_branches: [], default_branch: `origin/${r.base}`, pr_url: r.pr_url, commits: shas.map((sha) => ({ sha, subject: r.title, state: "on-default" as const })), excluded_other_runs: 0, branch_extra_commits: 0, actions: [`revert ${r.pr_url}`], warnings: [] },
        { repoDir, undoDir: dir, yes: true, closePr: false, out: (s) => void out.push(s), err: (s) => void out.push(s) } as Parameters<typeof applyUndo>[1],
      );
      if (code !== 0) return never(`the revert could not be made: ${redactSecrets(out.join(" ")).replace(/\s+/g, " ").slice(-300)}`);
    }
    const bodyFile = join(dir, `${r.change}.revert.md`);
    writeFileSync(bodyFile, `Reverts ${r.pr_url}.\n`, { mode: 0o600 });
    const pinnedOrigin = originOf(repoDir);
    const opened = await codeHost(pinnedOrigin, env).openOrUpdatePr({ repoDir, branch, title: `Revert: ${redactSecrets(r.title).slice(0, 200)}`, bodyFile, draft: false, pinnedOrigin, base: r.base, env });
    if (!opened.ok) return opened;
    writeFileSync(join(dir, `${r.change}.revert-url`), opened.value.url, { mode: 0o600 });
    return yes({ pr_url: opened.value.url });
  } catch (e) {
    return no(said(e));
  }
}

/** The revert pull request that is open for a change, from what was kept here or from the host. */
async function revertOpen(repoDir: string, r: DeliveryRecord, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ pr_url: string } | null>> {
  const kept = revertUrl(shipRecordDir(repoDir, env), r.change);
  if (kept) return yes({ pr_url: kept });
  const pinnedOrigin = originOf(repoDir);
  const open = await codeHost(pinnedOrigin, env).listChanges({ repoDir, pinnedOrigin, env, branchPrefix: "loki/undo-" });
  if (!open.ok) return open;
  const url = open.value.find((c) => c.head === `loki/undo-deliver-${r.change}` && !c.fork)?.url;
  return yes(url ? { pr_url: url } : null);
}
const revertUrl = (record: string, change: string): string | null => {
  try {
    return readFileSync(join(record, "deliver", `${change}.revert-url`), "utf8").trim() || null;
  } catch {
    return null;
  }
};

/** What one run cost, agent sessions and judge calls together: the total it wrote when it ended, or for a run that was cut off what its log shows so far. */
function wholeCost(log: string): number | null {
  const events = readEvents(log), end = events.filter((e) => e.type === "run.completed").at(-1);
  if (end && "cost_usd" in end.data) return typeof end.data["cost_usd"] === "number" ? end.data["cost_usd"] : null;
  return runCost(events.map((e) => (e.type === "model.call" ? { ...e, type: "cost" } : e)) as Parameters<typeof runCost>[0]).usd;
}
/** What the address runs that were kept under `root` since `before` cost; null when one of them has no measured cost. A run in a worktree of its own has its log in the record. */
export function addressCost(record: string, root: string, before: ReadonlySet<string>): number | null {
  const kept = join(root, "kept");
  let usd = 0;
  for (const clone of existsSync(kept) ? readdirSync(kept) : []) {
    const runs = join(kept, clone, "runs");
    if (before.has(clone) || !existsSync(runs)) continue;
    for (const id of readdirSync(runs)) {
      const log = [join(runs, id, "events.jsonl"), join(record, "runs", id, "events.jsonl")].find((f) => existsSync(f));
      if (!log) continue; // it stopped before it began
      const one = wholeCost(log);
      if (one === null) return null;
      usd += one;
    }
  }
  return usd;
}

// ---------- merge one: a person's yes for one change at one commit ----------

/** The arm is over without anybody taking it back: the change merged or closed, or the host refused. */
const ARM_OVER = "by_person_over";
const UNCHECKED = "This pull request has commits that Loki did not check, so it is not merged by this press. Look at them, or let Loki run on it again.";
/** The changes a person armed and nobody took back, each with the commit the yes was for. */
export function personArms(record: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of deliveryJournal(record).lines) {
    const change = l.data["change"], head = l.data["head"];
    if (l.kind !== "deliver" || !l.trusted || typeof change !== "string" || (l.data["about"] !== BY_PERSON && l.data["about"] !== ARM_OVER)) continue;
    if (l.data["act"] === "arm" && typeof head === "string") out.set(change, head);
    else out.delete(change);
  }
  return out;
}

/** Whether `head` is the commit of the run's own sealed tests on top of the commit it sealed (LOKI_COMMIT_WALL): the rule the Hub's yes to merge uses. */
async function sealedChild(run: { path: string; run_id: string }, sealed: string, head: string): Promise<boolean> {
  if (!run.path) return false;
  const { headCovered, sealedHeadOf } = await import("../util/sealed_head.ts");
  const own = sealedHeadOf(run.path, run.run_id, null);
  return !("error" in own) && own.head === sealed && headCovered(run.path, run.run_id, own, head);
}

/** What Loki's own record says of this pull request: why nothing is armed, or whether Loki checked this very commit. It reads a verdict and writes none. */
async function checkedByLoki(repoDir: string, change: string, head: string, env: NodeJS.ProcessEnv): Promise<{ refuse: string } | { checked: boolean }> {
  const unreadable = (why: string) => ({ refuse: `Loki's record of this repository could not be read (${why}), so nothing was armed.` });
  try {
    const rec = await outcomeRows(repoDir, env);
    const id = repoId(repoDir);
    if (id.local || id.segments.length !== 2) return { checked: false };
    const dir = recordDir(id, env);
    // outcomeRows and listRuns both swallow a read error, which must not pass for "Loki never ran here"
    if (existsSync(join(dir, "runs.jsonl"))) readFileSync(join(dir, "runs.jsonl"));
    if (!rec) return existsSync(join(dir, "record.json")) ? unreadable("a file in it is damaged or closed to you") : { checked: false };
    // oldest first by the time in the run id: a run read in from another machine is written down later than it ran
    const when = (p: { start: { run_id: string; started_at: string } }): string => /^e10-(\d{8}T\d{6})Z/.exec(p.start.run_id)?.[1] ?? p.start.started_at.replace(/[-:]/g, "").slice(0, 15);
    const all = listRuns(rec.dir).sort((a, b) => when(a).localeCompare(when(b)));
    // the number alone: this is the record of one repository, and one that was renamed has its older address in it
    const onThis = (url: string | null | undefined): boolean => (url ? prRefOf(url)?.number === Number(change) : false);
    const mine = all.filter((p) => onThis(p.end?.pr_url));
    // a run still going has no address yet: it is this pull request's by its branch or its issue
    const same = (p: (typeof all)[number]): boolean => mine.some((m) => m.start.branch === p.start.branch || (m.start.issue !== null && m.start.issue === p.start.issue));
    // a run that died wrote no end and pushes nothing more: the run before it speaks, and only for the commit it sealed
    const going = (p: (typeof all)[number]): boolean => !p.end && (p.start.host_id !== rawHostId() || runOwnerAlive(join(p.start.path, ".loki", "runs", p.start.run_id)));
    const run = [...all].reverse().find((p) => onThis(p.end?.pr_url) || (going(p) && same(p)));
    if (!run) return { checked: false };
    if (!run.end) return { refuse: "Loki is still working on this pull request, so nothing was armed." };
    if (run.end.verdict !== "VERIFIED") return { refuse: `Loki's last run on this pull request ended ${run.end.verdict ?? "with no verdict"}, not VERIFIED, so nothing was armed. Merge it on the code host yourself if you have checked it.` };
    const sealed = deliveredHeadOf(rec.dir, run);
    if (sealed === null) return { refuse: "The commit Loki checked could not be read on this machine, so nothing was armed." };
    if (sealed !== head && !(await sealedChild(run.start, sealed, head))) return { refuse: `Loki checked commit ${sealed.slice(0, 7)}; the pull request is now at ${head.slice(0, 7)}. Run it again, or merge it on the code host yourself.` };
    return { checked: true };
  } catch (e) {
    return unreadable(said(e));
  }
}

/** The code host is asked to merge this one change at this one commit when the branch's rules pass. Delivery need not be on; Loki never merges itself. */
export async function armByPerson(repoDir: string, change: string, head: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string }> {
  const refused = (say: string) => ({ ok: false, say });
  const record = shipRecordDir(repoDir, env);
  if (readRecords(record).unreadable) return refused(UNREADABLE_DELIVERIES);
  const { stopMarkerPath } = await import("../commands/control.ts");
  if (existsSync(stopMarkerPath(env))) return refused("Stop everything is in force on this machine, so nothing was armed. Lift it with: loki control unattended resume");
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  const can = (await host.can(pinnedOrigin, env))["armMerge"];
  if (can !== true || typeof host.armMerge !== "function") return refused(String(can ?? "This repository has no code host Loki can ask to merge."));
  const ask = { repoDir, pinnedOrigin, env, change };
  const seen = await host.mergeState(ask);
  if (!seen.ok) return refused(seen.reason);
  if (seen.value.state !== "open") return refused(`This pull request is ${seen.value.state}, so there is nothing to arm.`);
  if (seen.value.draft) return refused("This pull request is a draft. Mark it ready before arming a merge.");
  if (seen.value.head !== head) return refused(UNCHECKED);
  const loki = await checkedByLoki(repoDir, change, head, env);
  if ("refuse" in loki) return refused(loki.refuse);
  const checks = await headChecks(repoDir, change, env); // a branch with no rules merges at once, so a red check is asked for here too; a host that does not answer is left to its rules
  if (checks.ok && checks.value.red.length) return refused(`A check is red: ${checks.value.red[0]!.split(/[\r\n]/)[0]}. Do not merge yet.`);
  const unchecked = loki.checked ? "" : " Loki did not build or check this pull request.";
  if (readRecords(record).unreadable) return refused(UNREADABLE_DELIVERIES);
  const had = personArms(record).has(change); // a second press the host refuses does not end the first
  const over = (): void => deliverLine(repoDir, "Loki", { act: "disarm", change, head, about: ARM_OVER }, env);
  // written before the host is asked: when this process dies, or the answer is cut off, Stop everything and a later push still find the merge
  deliverLine(repoDir, by, { act: "arm", change, head, about: BY_PERSON }, env);
  const got = await host.armMerge({ ...ask, head });
  if (!got.ok && "unsure" in got && got.unsure) return refused(got.reason);
  if (!got.ok || !got.value.armed) {
    if (!had) over();
    return refused(got.ok ? "the host did not arm the merge" : got.reason);
  }
  const damaged = readRecords(record).unreadable;
  if (damaged || personArms(record).get(change) !== head || existsSync(stopMarkerPath(env))) {
    const back = await disarmByPerson(repoDir, change, "Loki", env);
    return refused(`${damaged ? UNREADABLE_DELIVERIES : "This was stopped or taken back while the code host was being asked."} ${back.say}`);
  }
  const now = await host.mergeState(ask);
  if (now.ok && now.value.state === "merged") {
    over();
    return { ok: true, say: `Change ${change} is merged at ${head.slice(0, 12)}: no rule of the branch was left to wait for.${unchecked}` };
  }
  const watched = deliverState(repoDir, env).on && readRecords(record).some((r) => r.change === change && !ended(r));
  return { ok: true, say: `The code host merges change ${change} at ${head.slice(0, 12)} when the rules of the branch pass. ${watched ? "If delivery sees a later push before then, it takes this back." : "A later push is checked by the rules of the branch, not by Loki."}${unchecked}` };
}

/** Takes the arm back. Nothing but the host itself can refuse this. */
export async function disarmByPerson(repoDir: string, change: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; over?: true }> {
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  if (typeof host.disarmMerge !== "function") return { ok: false, say: `${host.title ?? host.system} cannot disarm a merge.` };
  const ask = { repoDir, pinnedOrigin, env, change };
  const got = await host.disarmMerge(ask);
  if (!got.ok) {
    const now = await host.mergeState(ask);
    if (!now.ok || (now.value.state !== "merged" && now.value.state !== "closed")) return { ok: false, say: got.reason };
    const record = shipRecordDir(repoDir, env);
    if (personArms(record).has(change)) deliverLine(repoDir, "Loki", { act: "disarm", change, about: ARM_OVER }, env);
    if (automaticArms(deliveryJournal(record).lines).has(change)) deliverLine(repoDir, "Loki", { act: "disarm", change, about: AUTO_OVER }, env);
    return { ok: false, over: true, say: `Change ${change} is ${now.value.state} already, so there is nothing to take back.` };
  }
  deliverLine(repoDir, by, { act: "disarm", change, about: BY_PERSON }, env);
  return { ok: true, say: `Taken back: the code host will not merge change ${change} by itself.` };
}

/** Turning delivery off and Stop everything take back every merge a person armed too. Returns a sentence for each one that may still merge. */
export async function disarmAllByPerson(repoDir: string, by: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const failed: string[] = [];
  for (const change of personArms(shipRecordDir(repoDir, env)).keys()) {
    try {
      const got = await disarmByPerson(repoDir, change, by, env);
      if (!got.ok && !got.over) failed.push(`Change ${change} may still merge by itself, because it could not be disarmed: ${got.say}`);
    } catch (e) {
      failed.push(`Change ${change} may still merge by itself: ${said(e)}`);
    }
  }
  return failed;
}

/** The host's own checks of a change as they are now. Loki's own answer is not one of them. */
export async function headChecks(repoDir: string, change: string, env: NodeJS.ProcessEnv, host?: SourceControlAdapter): Promise<AdapterResult<NonNullable<HeadChecks>>> {
  const pinnedOrigin = originOf(repoDir);
  const seen = await (host ?? codeHost(pinnedOrigin, env)).checks({ repoDir, pinnedOrigin, env, change, ignore: [STATUS_NAME] });
  if (!seen.ok) return seen;
  const { state, red, running } = seen.value;
  const unnamed = "its name was not read"; // a host that gives no names
  return yes({ red: red ?? (state === "red" ? [unnamed] : []), running: running ?? (state === "pending" ? [unnamed] : []) });
}

/** Loki's own statuses on the commit: no failed check to answer. The merge answer (headChecks) leaves out only the first, so a receipt that is not VERIFIED still stops a merge. */
const OWN_STATUSES = [STATUS_NAME, "loki/receipt"];
/** Whether the branch only needs its target merged in. A branch that conflicts with it goes the way of the remarks and checks, where the conflict is resolved. */
export const onlyBehind = (repoDir: string, seen: { behind: boolean; head: string | null }, base: string): boolean =>
  seen.behind && !(seen.head !== null && mergeState(repoDir, seen.head, `origin/${base}`).state === false);

/** Before local admission there is no delivery record yet. Check the same branch rules and signed App binding. */
async function localRules(ask: { repoDir: string; env: NodeJS.ProcessEnv; pinnedOrigin: string }, host: SourceControlAdapter,
    r: DeliveryRecord | Pick<DeliveryRecord, "base" | "repo" | "category">): ReturnType<DeliverDeps["rules"]> {
  const { repoDir, env } = ask;
  const blocked = (say: string) => yes({ requires_status: false, auto_merge: false, say });
  if (r.repo !== repoId(repoDir).key) return blocked("The repository differs from the one reviewed. A person reviews this change.");
  if (typeof host.branchRules !== "function") return unsupported((host.title ?? host.system) + " cannot read branch rules.");
  const b = await host.branchRules({ ...ask, branch: r.base });
  if (!b.ok) return blocked("The host's branch rules could not be confirmed. A person reviews this change.");
  if (b.value.branch !== r.base || !b.value.pull_request) return blocked(`No pull request rule was confirmed for ${r.base}.`);
  if (!b.value.required_statuses.includes(STATUS_NAME)) return blocked(`The rule of ${r.base} does not require the status "${STATUS_NAME}".`);
  if (!b.value.strict_statuses?.includes(STATUS_NAME)) return blocked(`The rule for "${STATUS_NAME}" must require an up-to-date branch on ${r.base}.`);
  const app = trustedApp(repoDir, r.category, env);
  if (!app) return blocked("No trusted GitHub App ID is signed for this kind of change. A person reviews and merges it.");
  // GitHub's commit status context is case-insensitive. A differently cased second source counts too.
  const pins = b.value.status_sources?.filter((s) => s.context.toLowerCase() === STATUS_NAME.toLowerCase());
  if (!pins?.length || pins.some((s) => s.integration_id !== app)) return blocked(`Every rule for "${STATUS_NAME}" must require GitHub App ${app}. A person reviews this change.`);
  if ("done" in r && r.done.includes(mayKey(r)) && r.status_app_id !== app) return blocked("The previous status was not approved for this GitHub App. A person reviews this change.");
  return yes({ requires_status: true, auto_merge: b.value.auto_merge, say: b.value.auto_merge ? `${r.base} merges when its required statuses pass.` : "Auto-merge is off for this repository." });
}

export function localDeps(repoDir: string, env: NodeJS.ProcessEnv = process.env, host = codeHost(originOf(repoDir), env)): DeliverDeps {
  const pinnedOrigin = originOf(repoDir);
  const ask = { repoDir, pinnedOrigin, env };
  const record = shipRecordDir(repoDir, env);
  const on = (): boolean => deliverState(repoDir, env).on && !readRecords(record).unreadable; // recheck before an outside act
  const noConflict = (matches: (other: DeliveryRecord) => boolean): boolean => {
    const rows = readRecords(record);
    return !rows.unreadable && !rows.some(matches);
  };
  const lacks = (call: "armMerge" | "disarmMerge", words: string) => (typeof host[call] === "function" ? null : unsupported(`${host.title ?? host.system} cannot ${words}.`));
  const comment = async (change: string, marker: string, body: string): Promise<void> => void (await host.comment({ ...ask, change, marker, body: cleanQuoted(body, 2000) }));
  const look: DeliverDeps["look"] = async (r) => {
    const m = await host.mergeState({ ...ask, change: r.change });
    if (!m.ok) return m;
    if (m.value.state === "open" && (host.system === "github" || host.system === "stand-in")) {
      if (m.value.draft) return no("This pull request is a draft. Loki waits for it to be ready.");
      if (m.value.fork) return no("This branch belongs to another repository. A person reviews it there.");
      if (!m.value.base || m.value.draft !== false || m.value.fork !== false) return no("The target, draft status or source repository of this pull request could not be confirmed.");
    }
    const [checks, reviews] = [await host.checks({ ...ask, change: r.change, ignore: OWN_STATUSES }), await host.reviews({ ...ask, change: r.change })];
    if (m.value.state === "open" && !checks.ok) return checks;
    if (m.value.state === "open" && !reviews.ok) return reviews;
    const base = m.value.base ?? r.base;
    const tip = currentBase(repoDir, base);
    if (m.value.state === "open" && !tip) return no(`The latest commit of the target branch ${base} could not be read.`);
    fetched(repoDir, r.branch);
    const last = new Map<string, string>();
    for (const v of reviews.ok ? reviews.value : []) if (v.state !== "comment") last.set(v.by, v.state);
    const forward = m.value.state === "merged" && !m.value.merge_commit && m.value.head !== null && tip !== null && wasTip(repoDir, m.value.head, tip);
    const commit = forward ? m.value.head : (m.value.merge_commit ?? null);
    const behind = m.value.state === "open" && m.value.head !== null && tip !== null && tryGit(repoDir, "merge-base", "--is-ancestor", tip, m.value.head) === null;
    let armed = m.value.armed === true;
    // a person's yes is for one commit, and the host does not promise to drop it on a later push: a pass that sees a moved head takes it back
    const theirs = armed && r.armed_head === null ? personArms(record).get(r.change) : undefined;
    if (theirs !== undefined && m.value.head !== null && m.value.head !== theirs) {
      const back = typeof host.disarmMerge === "function" ? await host.disarmMerge({ ...ask, change: r.change }) : null;
      if (!back?.ok) return back ?? unsupported(`${host.title ?? host.system} cannot disarm a merge.`);
      deliverLine(repoDir, "Loki", { act: "disarm", change: r.change, head: m.value.head, about: BY_PERSON }, env);
      armed = false;
    }
    return yes({ state: m.value.state, head: m.value.head, merge_commit: commit, merged_by: r.armed_head !== null ? null : (m.value.merged_by ?? null) /* an armed merge is the host's: GitHub names the account that armed it */, checks: checks.ok ? checks.value.state : "none", behind, open_remarks: [...last.values()].filter((s) => s === "changes").length, armed, base });
  };
  const rules: DeliverDeps["rules"] = r => localRules(ask, host, r);
  return {
    now: () => new Date(),
    state: () => deliverState(repoDir, env),
    save: (r) => {
      const rows = readRecords(record), kept = rows.find((x) => x.change === r.change);
      if (rows.unreadable && !kept) throw new Error(UNREADABLE_DELIVERIES);
      // a disarm written while this pass held an older copy (needReviewer takes no pass lock): the step and the no that came with it stay
      const missed = kept?.steps.filter((s) => s.act === "disarm" && !r.steps.some((x) => x.at === s.at && x.act === s.act)) ?? [];
      if (missed.length && mayBeArmed(r) && !r.steps.some((s) => s.act === "arm" && s.ok && s.at > missed.at(-1)!.at)) {
        // the host no longer holds it armed by Loki: kept armed, the next pass would read it as a person's disarm and never arm that commit again
        Object.assign(r, { armed_head: kept!.armed_head, intent: kept!.intent, state: kept!.state, waits: kept!.waits });
        r.steps.push(...missed.map((s, i) => ({ ...s, n: r.steps.length + i + 1 })));
        r.done = r.done.filter((k) => k !== mayKey(r));
      }
      // a person's undo or off wrote a step meanwhile: theirs stands, unless the merge may be armed, which has to stay known until it is disarmed
      if (!mayBeArmed(r) && kept?.intent?.press && !r.intent?.press) throw new Error("a person is undoing a step of this delivery, so this step was dropped");
      if (!mayBeArmed(r) && kept?.steps.some((s, i) => r.steps[i]?.at !== s.at || r.steps[i]?.by !== s.by)) throw new Error("a person changed this delivery meanwhile, so this step was dropped");
      writeRecord(record, r);
    },
    emit: (r, s) => {
      appendDeliveryEvent(repoDir, { repo: r.repo, change: r.change, pr_url: r.pr_url, state: s.state, act: s.act, by: s.by, say: s.say, ok: s.ok, n: s.n, ids: s.ids, trace_id: s.trace_id }, () => new Date(), "delivery.step");
      if (s.ok && (s.act === "arm" || s.act === "disarm" || s.act === "answer" || s.act === "revert"))
        deliverLine(repoDir, s.by, { act: s.act, change: r.change, head: r.head, ids: s.ids, trace_id: s.trace_id,
          ...(s.act === "arm" && r.customer_pin && r.customer_base && r.status_app_id ?
            { customer_pin: r.customer_pin, customer_base: r.customer_base, status_app_id: r.status_app_id, targets: r.targets } : {}) }, env);
    },
    // two changes that are both answered would hold each other for ever: the one opened first goes first
    mergeTurn: (r) => noConflict((o) => o.repo === r.repo && o.change !== r.change && (o.state === "armed" || (o.state === "answered" && `${o.opened_at} ${o.change}` < `${r.opened_at} ${r.change}`))),
    newest: (r) => noConflict((o) => o.repo === r.repo && o.change !== r.change && (o.state === "live" || o.state === "watching") && `${o.merged_at ?? ""} ${o.change}` > `${r.merged_at ?? ""} ${r.change}`),
    look,
    rules,
    answer: async (r) => {
      if (!on()) return no(OFF);
      const slug = originRepo(repoDir);
      if (!slug) return unsupported(`Loki does not answer remarks or failed checks on ${host.title ?? host.system} yet. Answer them there; delivery goes on when the change is merged.`);
      if (!r.head) return no("the head of the pull request is not known", true);
      const now = await look(r);
      if (!now.ok) return now;
      const root = join(ensureSub(record, "deliver"), "address");
      const before = new Set(existsSync(join(root, "kept")) ? readdirSync(join(root, "kept")) : []);
      const number = Number(r.change);
      const ctl: FollowState["ctl"] = { stopping: false, child: null };
      // delivery off and Stop everything end the run they find, not only the next one
      let told: FollowState["ctl"]["child"] = null;
      const still = setInterval(() => {
        if (!ctl.stopping && on()) return;
        ctl.stopping = true;
        if (ctl.child === told) return;
        told = ctl.child;
        stopPass(told);
      }, 2000);
      const st: FollowState = { lastPrint: new Map(), tries: new Map(), say: (s) => void process.stderr.write(`${redactSecrets(s)}\n`), ctl, out: 2, update: onlyBehind(repoDir, now.value, now.value.base ?? r.base) /* an update answers nothing else, so remarks and checks are the next run */ };
      const code = await followUpPass({ slug, dir: root }, [{ number, head: r.branch, oid: r.head, print: `${r.head} ${Date.now()}` }], st, true, root).finally(() => clearInterval(still));
      const after = await look(r);
      const usd = addressCost(record, root, before); // the run is over and its cost counts, however it ended
      const moved = after.ok && after.value.head !== r.head;
      if (code !== 0 && !moved) return yes({ head: null, usd, left: 1, unfinished: { tried: st.ran === true && !ctl.stopping } });
      if (!after.ok) return yes({ head: null, usd, left: 1 }); // the next step looks again
      return yes({ head: after.value.head, usd, left: after.value.open_remarks + (after.value.behind ? 1 : 0) + (after.value.checks === "red" ? 1 : 0) });
    },
    sealed: async (commit) => {
      try {
        fetched(repoDir, commit);
        const got = await verifiedReceipt(repoDir, record, commit);
        return yes({ verified: !("why" in got), why: "why" in got ? got.why : null });
      } catch (e) {
        return no(said(e), true);
      }
    },
    journeys: async (at, first) => {
      if (at === "live") return journeysLive(repoDir, env, first);
      if (journeysState(repoDir, env).confirmed === 0) {
        const none = journeysAnswer(repoDir, at, env); // nothing to run, so the app is not started
        return yes({ may: none.may, reasons: none.reasons });
      }
      const ran = await checkBuildJourneys(repoDir, at, env);
      return ran.ok ? yes({ may: ran.value.may, reasons: ran.value.reasons }) : ran;
    },
    mergeAnswer: async (r, head) => {
      try {
        const base = currentBase(repoDir, r.base);
        if (!base) return no(`The latest commit of the target branch ${r.base} could not be read.`);
        fetched(repoDir, head);
        const checks = await headChecks(repoDir, r.change, env, host);
        if (!checks.ok) return checks;
        // the answer is given once the checks have ended: a no because one still runs would send the change to a person for good. An armed merge waits for them on the host.
        if (checks.value.running.length && !checks.value.red.length && r.armed_head === null) return no("The checks on the code host are still running.");
        const a = await mergeAnswer(placeOf(repoDir, env), base, head, { red: checks.value.red, running: [] });
        if (!on()) return no(OFF);
        if (a.may && r.done.includes(mayKey(r)) && (r.customer_pin !== a.customer_pin || (a.customer_pin && r.customer_base !== base))) {
          a.may = false;
          a.reasons.push("The confirmed customer examples changed after the merge status. A person reviews this change.");
        }
        const app = a.may ? trustedApp(repoDir, a.category, env) : null;
        const answer = { may: a.may, category: a.category as string, reasons: a.reasons, ...(a.customer_pin ? { customer_pin: a.customer_pin, customer_base: base } : {}), ...(app ? { status_app_id: app } : {}) };
        const manual = (why: string) => yes({ may: false, category: a.category, reasons: [why] });
        // The status is scoped to a commit. Never let a cached yes or an in-flight post transfer to a new sender, target or head.
        const changed = async (): Promise<string | null> => {
          const gate = await rules({ ...r, category: a.category });
          if (!gate.ok) return "The host's branch rules could not be confirmed. A person reviews this change.";
          if (!gate.value.requires_status || !gate.value.auto_merge) return gate.value.say;
          const pr = await host.mergeState({ ...ask, change: r.change });
          if (!pr.ok || pr.value.state !== "open" || pr.value.head !== head || pr.value.base !== r.base || pr.value.fork !== false || pr.value.draft !== false || currentBase(repoDir, r.base) !== base)
            return "The pull request changed or could not be confirmed while checking the merge status.";
          const hold = await historyHold(repoDir, a.category, env);
          if (hold) return hold;
          if (!app || trustedApp(repoDir, a.category, env) !== app) return againSay(a.category);
          return on() ? customerHold(repoDir, base, head, a.customer_pin, env) : OFF;
        };
        if (a.may) {
          const why = await changed();
          if (why) return manual(why);
          if (r.done.includes(mayKey(r))) return yes(answer);
        }
        const post = (state: "success" | "failure", description: string) => host.setStatus({ repoDir, sha: head, state, context: STATUS_NAME, description: description.slice(0, 139), pinnedOrigin, env });
        const told = await post(a.may ? "success" : "failure", a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!);
        if (!told.ok && told.unsupported && a.may) return manual("This code host cannot post the merge policy check. A person reviews and merges this change.");
        if (!told.ok && !told.unsupported) return no(told.reason); // the same status again changes nothing, so this act may be tried again
        const why = a.may ? await changed() : null;
        if (why) {
          // Withdraw the yes on the original commit only. The host remains responsible for enforcing the matching sender.
          const last = await post("failure", why);
          return last.ok ? manual(why) : no(last.reason);
        }
        return yes(answer);
      } catch (e) {
        return no(said(e));
      }
    },
    arm: async (r, head) => {
      if (!on()) return no(OFF);
      const lack = lacks("armMerge", "arm a merge");
      if (lack) return lack;
      // Re-read after the policy calculation. The host also needs to match this exact head and enforce the current base when it merges.
      const now = await look(r);
      if (!now.ok) return now;
      if (now.value.state !== "open" || now.value.head !== head || now.value.base !== r.base || now.value.behind || now.value.open_remarks || now.value.checks === "red" || now.value.checks === "pending") return no("The pull request changed before arming. Nothing was armed.");
      const gate = await rules(r);
      if (!gate.ok) return gate;
      if (!gate.value.requires_status || !gate.value.auto_merge) return no(gate.value.say);
      const hold = await historyHold(repoDir, r.category, env);
      if (hold) return no(hold);
      if (!r.status_app_id || trustedApp(repoDir, r.category, env) !== r.status_app_id) return no("The GitHub App trusted for this change could not be confirmed. A person reviews it.");
      if (!on()) return no(OFF);
      const base = currentBase(repoDir, r.base);
      if (!base || (r.customer_pin && r.customer_base !== base)) return no("The approved base could not be confirmed before arming.");
      const customer = customerHold(repoDir, base, head, r.customer_pin, env);
      if (customer) return no(customer);
      const got = await host.armMerge({ ...ask, change: r.change, head });
      return !got.ok ? got : got.value.armed ? done : no("the host did not arm the merge");
    },
    disarm: async (r) => {
      const lack = lacks("disarmMerge", "disarm a merge");
      if (lack) return lack;
      const got = await host.disarmMerge({ ...ask, change: r.change });
      return got.ok ? done : got;
    },
    deploy: async (environment, target, commit, delivery) => {
      try {
        const now = deliverState(repoDir, env);
        if (!now.on) return no(deliverSay(repoDir, env));
        if (!now.targets.includes(target)) return no(`${target} is not a target of delivery any more`);
        fetched(repoDir, commit);
        const p = placeOf(repoDir, env);
        const t = p.policy.targets.find((x) => x.name === target);
        if (!t) return no(`no target ${target} is set up in .loki/policies.json`);
        if (!t.environments.includes(environment)) return unsupported(`${target} has no ${environment}.`);
        const there = thereIn(p, t, environment);
        if (carries(repoDir, there, commit)) return yes({ end: "accepted" as const, say: `${commit.slice(0, 12)} is already in ${environment} of ${target}.` }); // nothing moves
        // rule 0e: production moves only on a signed yes for this target and build, whatever step asked for
        if (environment === "production" && !yesLine(p.lines, t, "production", commit)) return no(`production needs a yes for ${target} and build ${commit.slice(0, 12)} from a named person`);
        const customer = (): string | null => {
          if (!delivery) return null;
          const journal = deliveryJournal(record);
          if (!journal.complete) return UNREADABLE_DELIVERIES;
          const request = automaticRequests(journal.lines).get(delivery.change);
          if (request ? !approvedArm(request, delivery) || !delivery.targets.includes(target) : delivery.customer_pin)
            return "The delivery record does not match the signed automatic merge. Review the original approval before deployment.";
          if (!request && !delivery.status_app_id && !delivery.done.includes(mayKey(delivery))) return null; // a manual release
          const head = delivery.head, parent = tryGit(repoDir, "rev-parse", "--verify", commit + "^1");
          const base = delivery.customer_pin ? delivery.customer_base : parent;
          if (!head || !base || !holds(repoDir, head, base) || (commit !== head && parent !== base) ||
              tryGit(repoDir, "rev-parse", commit + "^{tree}") !== tryGit(repoDir, "rev-parse", head + "^{tree}"))
            return "This build does not match the approved customer checks.";
          return customerHold(repoDir, base, head, delivery.customer_pin, env);
        };
        const stale = customer();
        if (stale) return no(stale);
        const before = NEEDS[environment];
        let stillDeployed: (() => boolean) | undefined;
        const deliveryOn = () => deliverState(repoDir, env).targets.includes(target) && !readRecords(record).unreadable && !customer() && (!stillDeployed || stillDeployed());
        if (!deliveryOn()) return no("Review delivery status. This target is no longer enabled.");
        if (before && delivery?.customer_pin && t.provider === "rehearsal") {
          const prior = thereIn(p, t, before), url = t.url?.[before];
          if (!url || prior?.commit !== commit || !prior.deploy || !prior.healthy || prior.state !== "live")
            return no(`The approved build needs a healthy ${before} rehearsal with a local address before promotion.`);
          stillDeployed = rehearsalGuard(p, t, before, prior, url);
          const why = await checkPromotionExamples(repoDir, { target, environment: before, deploy: prior.deploy,
            commit, url, current: deliveryOn }, env);
          if (why) return no(why);
          if (!deliveryOn()) return no("The approved rehearsal changed during the customer checks.");
        }
        const m = await moveTo(p, { target, environment, commit, by: null, deliveryOn });
        if (m.refused.length || !m.end) return no(m.refused.join("; ") || "the deploy did not start");
        if (m.unsure) return no(m.say.join("; "), true);
        return yes({ end: m.end, say: m.say.join("; ") });
      } catch (e) {
        return no(said(e), true);
      }
    },
    rehearsed: (environment, target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      const there = t && thereIn(p, t, environment);
      return there?.rehearsal === true && carries(repoDir, there, commit);
    },
    yes: (target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      if (!t) return no(`no target ${target} is set up in .loki/policies.json`);
      if (!t.environments.includes("production")) return unsupported(`${target} has no production.`);
      const there = thereIn(p, t, "production");
      const line = yesLine(p.lines, t, "production", commit) ?? (carries(repoDir, there, commit) ? yesLine(p.lines, t, "production", there!.commit) : null);
      return yes(line?.by ? { by: line.by } : null);
    },
    takeBack: async (environment, target, commit, why) => {
      try {
        if (!on()) return no(OFF);
        const deliveryOn = () => deliverState(repoDir, env).targets.includes(target) && !readRecords(record).unreadable;
        if (!deliveryOn()) return no(`${target} is not a target of delivery any more`);
        return await takeBackBuild(repoDir, env, { environment, target, commit, by: "Loki", reason: why.slice(0, 300), deliveryOn });
      } catch (e) {
        return no(said(e), true);
      }
    },
    there: (environment, target, commit) => {
      const p = placeOf(repoDir, env);
      const t = p.policy.targets.find((x) => x.name === target);
      const s = t && thereIn(p, t, environment);
      if (s?.state !== "live" || !s.commit) return null;
      return carries(repoDir, s, commit) ? true : holds(repoDir, s.commit, commit) === false ? false : null;
    },
    revert: async (r) => (on() ? revertPull(repoDir, r, env) : no(OFF)),
    reverted: (r) => revertOpen(repoDir, r, env),
    takeKindBack: async (r, why) => {
      if (!r.category) return done;
      const got = await takeBackAlone(repoDir, r.category, { by: null, why, pr_url: r.pr_url }, env);
      // Report uncertain cancellation, but do not keep retrying the policy instead of pausing.
      if (got.reach_complete === false) return { ok: false, reason: got.say, retryable: false };
      return got.ok || / already needs a reviewer\./.test(got.say) ? done : no(got.say);
    },
    pause: (why) => {
      const got = deliverOff(repoDir, { by: null, why, act: "pause" }, env);
      return got.ok ? done : no(got.say);
    },
    spent: (usd, about) => deliverLine(repoDir, null, { act: "spent", usd, about }, env),
    tell: async (r, sentence) => {
      if (on()) await comment(r.change, `loki-delivery-${r.state}-${(r.head ?? "").slice(0, 12)}-${createHash("sha256").update(sentence).digest("hex").slice(0, 8)}`, sentence);
    },
  };
}

const againSay = (category: string): string => `${category} changes need a reviewer again, so a person merges this one.`;
/** A kind of change was taken back. For every open change of it that Loki said yes to: the no goes on the commit first, because that is what the code host obeys,
 *  then the merge is disarmed, then the yes is dropped. Works while delivery is off. Returns a sentence for each thing that could not be done. */
export async function needReviewer(repoDir: string, category: string, by: string | null, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const record = shipRecordDir(repoDir, env);
  const rows = readRecords(record), failed: string[] = rows.unreadable ? [UNREADABLE_DELIVERIES] : [];
  const due = rows.filter((r) => !ended(r) && r.merge_commit === null && r.category === category && (mayBeArmed(r) || r.done.includes(mayKey(r))));
  if (!due.length) return failed;
  const deps = localDeps(repoDir, env), pinnedOrigin = originOf(repoDir), host = codeHost(pinnedOrigin, env);
  const why = againSay(category);
  const because = (reason: string): string => redactSecrets(reason).replace(/\.$/, "");
  for (const r of due) {
    try {
      for (const sha of new Set([r.head, r.armed_head])) {
        if (sha === null) continue;
        try {
          const post = await host.setStatus({ repoDir, sha, state: "failure", context: STATUS_NAME, description: why.slice(0, 139), pinnedOrigin, env });
          if (!post.ok) failed.push(`The code host was not told about ${r.pr_url}: ${because(post.reason)}.`);
        } catch (e) {
          failed.push(`The code host was not told about ${r.pr_url}: ${said(e)}.`); // still attempt the disarm
        }
      }
      const off = mayBeArmed(r) ? await deps.disarm(r) : null;
      if (off && !off.ok) failed.push(`${r.pr_url} may still merge by itself, because it could not be disarmed: ${because(off.reason)}. Disarm it on the code host.`);
      const current = readRecords(record); // the host took a while, and a pass may have gone on meanwhile
      if (current.unreadable && !failed.includes(UNREADABLE_DELIVERIES)) failed.push(UNREADABLE_DELIVERIES);
      const now = current.find((x) => x.change === r.change);
      if (!now || ended(now) || now.merge_commit !== null) continue;
      now.done = now.done.filter((k) => k !== mayKey(now)); // with no yes the next pass disarms what could not be disarmed here
      if (off?.ok) {
        now.armed_head = null;
        now.intent = null;
        now.state = "waiting_for_merge";
        now.steps.push({ n: now.steps.length + 1, at: new Date().toISOString(), state: now.state, act: "disarm", by, say: why, ok: true, undo: null, undone: false, ids: now.ids, trace_id: now.trace_id });
      }
      if (now.state === "waiting_for_merge" || now.state === "answered") now.waits = why;
      writeRecord(record, now);
      if (off?.ok) deps.emit(now, now.steps.at(-1)!);
    } catch (e) {
      failed.push(`${r.pr_url}: ${said(e)}.`);
    }
  }
  return failed;
}

/** held: an act of Loki's own whose end is not known, kept under a person's press so that it is looked at afterwards. */
type Pressed = NonNullable<DeliveryRecord["intent"]> & { held?: DeliveryRecord["intent"] };
/** The process of a person's undo is still there. pid 0: the press waits for the next pass and nobody holds it. */
const pressLive = (i: NonNullable<DeliveryRecord["intent"]>): boolean => !!i.press && i.press.pid !== 0 && holderLive(i.press.host, i.press.pid, i.press.start, !(Date.now() - Date.parse(i.at) < 3_600_000));
const UNDO_ACT = { disarm: "disarm", revert: "revert", take_back_preview: "take_back", take_back_staging: "take_back", take_back_production: "take_back" } as const;
/** A person's own undo of one step. It only takes back, so it also works while delivery is off. The press is written down before the act: when this process dies the next
 *  pass finishes it (finish), and that pass acts again only when a look shows that it did not happen. */
export async function undoStep(repoDir: string, env: NodeJS.ProcessEnv, a: { change: string; n: number; by: string; finish?: boolean }): Promise<{ ok: boolean; say: string; record: DeliveryRecord | null }> {
  const record = shipRecordDir(repoDir, env);
  const refuse = (say: string): { ok: boolean; say: string; record: null } => ({ ok: false, say, record: null });
  const r = readRecords(record).find((x) => x.change === a.change);
  if (!r) return refuse(`There is no delivery of change ${a.change} here.`);
  const undo = undoOf(r, a.n);
  const target = r.steps.find((s) => s.n === a.n);
  const was: Pressed | null = r.intent;
  const held = was?.press ? (was.held ?? null) : was;
  if (was && pressLive(was)) return refuse(`${was.press!.by} is undoing a step of change ${a.change} right now. Try again when that has ended.`);
  if (!undo || !target || target.undone) {
    if (a.finish) writeRecord(record, { ...r, intent: held }); // what was pressed cannot be undone any more
    return refuse(`Step ${a.n} of change ${a.change} cannot be undone.`);
  }
  if (!a.finish && was !== null && passRuns(record)) return refuse(`Loki is in the middle of an act on change ${a.change} (${was.act.replace(/_/g, " ")}). Try again when it has ended, or turn delivery off first.`);
  const act = UNDO_ACT[undo], where = act === "take_back" ? (undo.slice("take_back_".length) as Environment) : null, commit = r.merge_commit;
  if (where && commit === null) return refuse(`The merged commit of change ${a.change} is not known, so nothing was moved.`);
  const placesIn = (e: Environment): string[] => r.targets.filter((x) => r.done.includes(`deploy_${e}:${x}:${commit}`) && !r.done.includes(`no_${e}:${x}`));
  const places = where ? placesIn(where) : [];
  if (where && !places.length) {
    if (a.finish) writeRecord(record, { ...r, intent: held });
    return refuse(`Nothing of change ${a.change} is in ${where} any more.`);
  }
  // an undo ends the record only when it undoes where the change is now: taking back an earlier place leaves the change running further on
  const furthest = (["production", "staging", "preview"] as const).find((e) => placesIn(e).length);
  const ends = where === null || where === "production" || (where === furthest && held === null);
  const deps = localDeps(repoDir, env);
  const wait = (why: string): { ok: boolean; say: string; record: DeliveryRecord } => {
    r.waits = why;
    writeRecord(record, r);
    return { ok: false, say: why, record: r };
  };
  let open: { pr_url: string } | null = null;
  if (a.finish && where && places.some((t) => deps.there(where, t, commit!) === null)) return wait(endUnknown(act));
  if (a.finish && act === "revert") {
    const seen = await deps.reverted(r);
    if (!seen.ok) return wait(seen.reason);
    open = seen.value;
  }
  const pressed: Pressed = { key: `undo:${a.n}`, act, at: new Date().toISOString(), press: { by: a.by, n: a.n, host: rawHostId(), pid: process.pid, start: processStartTime(process.pid) ?? "" }, held };
  r.intent = pressed;
  writeRecord(record, r);
  let ok = true, again = false, say = "";
  try {
    if (act === "disarm") {
      const got = await deps.disarm(r);
      ok = got.ok;
      again = !got.ok && got.retryable;
      say = got.ok ? `${a.by} disarmed the merge.` : got.reason;
    } else if (act === "revert") {
      const got: AdapterResult<{ pr_url: string }> = open ? yes(open) : await revertPull(repoDir, r, env);
      ok = got.ok;
      again = !got.ok && got.retryable;
      say = got.ok ? `${a.by} opened a revert pull request: ${got.value.pr_url}` : got.reason;
    } else {
      const heard: string[] = [];
      let moved = false;
      for (const t of places) {
        const m = await takeBackBuild(repoDir, env, { target: t, environment: where!, commit: commit!, by: a.by, reason: "undone by a person" });
        ok &&= m.ok;
        again ||= !m.ok && m.retryable && !m.unsure;
        moved ||= m.ok && m.value.moved !== false;
        heard.push(m.ok ? m.value.say : m.reason);
      }
      say = [...(!ok ? [`${where} could not be taken back.`] : moved ? [`${a.by} took ${where} back.`] : []), heard.join("; ")].join(" ");
    }
  } catch (e) {
    r.intent = held;
    writeRecord(record, r);
    throw e;
  }
  if (a.finish && !ok && again) {
    pressed.press!.pid = 0;
    return wait(say); // the press stays, and the next pass tries again
  }
  const state: DeliverStateName = !ok || !ends ? r.state : undo === "take_back_production" ? "taken_back" : "stopped";
  const s: DeliverStep = { n: r.steps.length + 1, at: new Date().toISOString(), state, act, by: a.by, say, ok, undo: null, undone: false, ids: r.ids, trace_id: r.trace_id };
  r.steps.push(s);
  r.intent = ok && ends ? null : held;
  if (ok) target.undone = true;
  if (ok && !ends && was?.press) r.waits = null; // why the press had to wait is over
  if (ok && ends) {
    r.state = state;
    r.waits = say;
    r.armed_head = null;
    r.ended_at = s.at;
  }
  writeRecord(record, r);
  deps.emit(r, s);
  return { ok, say, record: r };
}

export type PassStep = DeliverStep & { change: string; pr_url: string };

/** New open pull requests of Loki's get a record. */
async function takeIn(repoDir: string, env: NodeJS.ProcessEnv, record: string, host: SourceControlAdapter): Promise<string | null> {
  const pinnedOrigin = originOf(repoDir);
  const open = await host.listChanges({ repoDir, pinnedOrigin, env, branchPrefix: "loki/" });
  if (!open.ok) return open.reason;
  const rows = readRecords(record);
  if (rows.unreadable) return UNREADABLE_DELIVERIES;
  const known = new Set(rows.map((r) => r.change));
  const base = (tryGit(repoDir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD") ?? "origin/main").replace(/^origin\//, "");
  const p = placeOf(repoDir, env);
  for (const c of open.value) {
    if (known.has(c.change) || c.fork || !isLokiPrBranch(c.head) || !c.url) continue;
    const state = await host.mergeState({ repoDir, pinnedOrigin, env, change: c.change });
    if (!state.ok || !state.value.head) continue;
    if (readRecords(record).unreadable) return UNREADABLE_DELIVERIES;
    fetched(repoDir, c.head);
    const act = actAt(p, state.value.head);
    writeRecord(record, newRecord({ repo: repoId(repoDir).key, change: c.change, pr_url: c.url, branch: c.head, base: state.value.base ?? base, title: c.title, head: state.value.head, run_id: act.ids.run ?? (c.head.startsWith("loki/e10-") ? c.head.slice("loki/".length) : null), ids: act.ids, trace_id: act.trace_id, targets: deliverState(repoDir, env).targets, now: new Date() }), "create");
    known.add(c.change);
  }
  return null;
}

const lockOf = (record: string): string => join(ensureSub(record, "deliver"), "step.pid");
/** A pass of this repository is running: its process is there and is the one that took the lock. */
export function passRuns(record: string): boolean {
  try {
    const h = JSON.parse(readFileSync(lockOf(record), "utf8")) as { host: string; pid: number; start: string; at: number };
    return holderLive(h.host, h.pid, h.start, !(Date.now() - h.at < 6 * 3_600_000));
  } catch {
    return false; // no lock, or not one a pass wrote
  }
}

/** The journeys make real requests on the live app and a pass comes every minute, so one look holds for JOURNEYS_EVERY minutes; LOKI_JOURNEYS_EVERY=0 looks at each pass.
 *  The journeys on what is live are asked again only when the time is over, or when a build, a target or a journey changed. An answer that could not tell is not kept. */
export function liveNowAndThen(repoDir: string, env: NodeJS.ProcessEnv, record: string, ask: DeliverDeps["journeys"]): DeliverDeps["journeys"] {
  const file = join(record, "deliver", "live.seen"); // not .json: those are the changes
  const raw = (env["LOKI_JOURNEYS_EVERY"] ?? "").trim();
  const every = (/^\d{1,5}$/.test(raw) ? Number(raw) : JOURNEYS_EVERY) * 60_000;
  type Kept = Record<string, { key: string; at: number; answer: Awaited<ReturnType<DeliverDeps["journeys"]>> }>;
  const read = (): Kept => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Kept;
    } catch {
      return {};
    }
  };
  return async (at, first) => {
    if (at !== "live" || every === 0) return ask(at, first);
    const slot = first ? "before" : "watch";
    const p = placeOf(repoDir, env);
    const builds = deliverState(repoDir, env).targets.map((n) => {
      const t = p.policy.targets.find((x) => x.name === n);
      if (!t) return [n, null];
      const there = thereIn(p, t, t.environments.includes("production") ? "production" : "staging");
      return [n, yesTo(t).setup, there?.commit ?? null, there?.deploy ?? null];
    });
    const key = JSON.stringify(["customer-examples-v1", builds, journeysState(repoDir, env).journeys.map((j) => [j.id, j.confirmation, j.state, j.counts])]);
    const had = read()[slot];
    const age = had ? Date.now() - had.at : -1;
    if (had && had.key === key && age >= 0 && age < every) return had.answer;
    const answer = await ask(at, first);
    if (answer.ok) writeFileSync(file, JSON.stringify({ ...read(), [slot]: { key, at: Date.now(), answer } }), { mode: 0o600 });
    return answer;
  };
}

/** Changes that only wait for a person's merge are looked at ten in a pass, in turn, so a long list does not use up what the code host allows in an hour. */
const WAITING_PER_PASS = 10;
export function inTurn(due: readonly DeliveryRecord[], now: number): DeliveryRecord[] {
  const waiting = due.filter((r) => r.state === "waiting_for_merge" && !mayBeArmed(r) && r.intent === null);
  if (waiting.length <= WAITING_PER_PASS) return [...due];
  const from = (Math.floor(now / 60_000) * WAITING_PER_PASS) % waiting.length;
  const turn = new Set(Array.from({ length: WAITING_PER_PASS }, (_, i) => waiting[(from + i) % waiting.length]!.change));
  return due.filter((r) => !waiting.includes(r) || turn.has(r.change));
}

const sharedRecord = (r: DeliveryRecord): boolean => !!r.ids && typeof r.ids === "object" && "composite_sha256" in r.ids;
const SHARED_PASS = "A workspace release must check all its pull requests together. Resume the local rehearsal.";
function claimPass(record: string): (() => void) | null {
  const lock = lockOf(record);
  const mine = JSON.stringify({ host: rawHostId(), pid: process.pid, start: processStartTime(process.pid) ?? "", at: Date.now() });
  const taken = withGate(`${lock}.gate`, () => {
    if (passRuns(record)) return false;
    rmSync(lock, { force: true });
    return createExclusive(lock, mine);
  });
  return !taken ? null : () => withGate(`${lock}.gate`, () => {
    if (existsSync(lock) && readFileSync(lock, "utf8") === mine) rmSync(lock);
  });
}

/** One disposable, single-writer forge and its dedicated delivery worker. Pins come from
 * the verified program and its recorded publication, never from an unattended watcher. */
export interface LocalRehearsalEntry {
  sourceDir: string; workerDir: string; forge: StandInForge; pin: ProgramPull["pin"];
  branch: string; base: string; head: string; run: string;
}

type LocalRehearsal = import("./program_deploy.ts").LocalHost & {
  workers: ReadonlyMap<string, { dir: string; host: SourceControlAdapter }>;
};

/** The stand-in must retain the actual successful statuses for a completed merge.
 * Its summary flag alone cannot prove the result or the sender. */
function rehearsalStatuses(data: ReturnType<StandInForge["read"]>, entry: LocalRehearsalEntry, merged: boolean) {
  const rules = data.rules[entry.base], required = rules?.required_statuses;
  if (!rules || rules.branch !== entry.base || rules.pull_request !== true || rules.auto_merge !== true ||
      !Array.isArray(required) || !required.includes(STATUS_NAME) || !required.includes("ci") ||
      rules.status_sources?.some(s => !required.includes(s.context) || s.integration_id !== STAND_IN_APP_ID) ||
      new Set(required.map(x => x.toLowerCase())).size !== required.length) return false;
  const statuses = data.statuses.filter(s => s.sha === entry.head);
  const seen = new Set<string>();
  for (const s of statuses) {
    const key = s.context.toLowerCase();
    if (s.context !== s.context.trim() || seen.has(key) || s.state !== "success" || s.integration_id !== STAND_IN_APP_ID ||
        !required.includes(s.context)) return false;
    seen.add(key);
  }
  return { app: seen.has(STATUS_NAME.toLowerCase()) ? STAND_IN_APP_ID : null,
    complete: !merged || required.every(name => seen.has(name.toLowerCase())) };
}

/** A fresh view for each admission, merge or rollout. Empty observations or an invalid
 * stamp mean stop. Capture the raw journal too, so a broken tail cannot disappear. */
export function localRehearsalHost(queue: readonly LocalRehearsalEntry[], env: NodeJS.ProcessEnv) {
  const workers = new Map(queue.map(({ pin, workerDir: dir, forge }) => [pin.name, { dir, host: forge.adapter }]));
  const entries = queue.map(e => ({ ...e, pin: { ...e.pin }, record: shipRecordDir(e.workerDir, env),
    receipt: join(e.workerDir, ".loki", "runs", e.run, "receipt.json") }));
  const digest = (file: string, run?: string) => {
    if (!lstatSync(file).isFile()) throw new Error("Invalid rehearsal file");
    const bytes = readFileSync(file);
    if (run && JSON.parse(bytes.toString("utf8")).run_id !== run) throw new Error("The original worker receipt changed.");
    return createHash("sha256").update(bytes).digest("hex");
  };
  const take = () => entries.map(e => {
    const { pin, workerDir, sourceDir, forge, record } = e, host = workers.get(pin.name)?.host;
    if (!host || host !== forge.adapter || host.system !== "stand-in" || host.standIn !== true ||
        !isAbsolute(forge.bare) || forge.bare !== pin.origin || !host.owns(pin.origin) || !lstatSync(forge.bare).isDirectory() ||
        !isAbsolute(workerDir) || !isAbsolute(sourceDir) || workerDir === sourceDir ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(e.run) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(e.head) ||
        ![e.branch,e.base].every(ref => /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref)) ||
        pin.app !== STAND_IN_APP_ID) throw new Error("Only dedicated local stand-ins can rehearse a merge.");
    const journal = readShipJournal(record), records = readRecords(record);
    if (!journal.complete || !journal.lines.length || records.unreadable) throw new Error("Incomplete worker history");
    const [branch_tip, base_tip] = git(forge.bare, "rev-parse", "refs/heads/"+e.branch, "refs/heads/"+e.base).split("\n");
    const accepted = records[0];
    if (accepted?.done.includes(mayKey(accepted))) {
      const base = accepted.customer_base ?? (accepted.merge_commit ? git(forge.bare,"rev-parse",accepted.merge_commit+"^1") : base_tip);
      if (!base || accepted.head !== e.head || customerHold(workerDir, base, e.head, accepted.customer_pin, env))
        throw new Error("The workspace customer checks could not be confirmed.");
    }
    if (!branch_tip || !base_tip) throw new Error("No local tips");
    return { records, branch_tip, base_tip, receipt_file_sha256: digest(e.receipt, e.run), lines: journal.lines,
      files: [forge.file, shipFile(record), join(workerDir,".git","config"), join(sourceDir,".git","config"),
        join(workerDir,".loki","policies.json")].map(file => digest(file)), pin };
  });
  const snapshot = () => {
    try { return createHash("sha256").update(JSON.stringify(take())).digest("hex"); }
    catch { return ""; }
  };
  const observe = async (): Promise<ProgramPull[]> => {
    try {
      const view = take(), rows: ProgramPull[] = [];
      for (const [i, e] of entries.entries()) {
        const { forge, workerDir, pin, base } = e, host = forge.adapter;
        const { records, branch_tip, base_tip, receipt_file_sha256, lines } = view[i]!;
        const repo = repoId(workerDir).key, pinnedOrigin = originOf(workerDir);
        if (repo !== pin.repo || pinnedOrigin !== "https://" + repo + ".git" || originOf(e.sourceDir) !== pin.origin ||
            ![workerDir,e.sourceDir].every(dir => tryGit(dir,"remote","get-url","--all","origin") === pin.origin &&
              tryGit(dir,"remote","get-url","--push","--all","origin") === pin.origin &&
              tryGit(dir,"config","--get","protocol.allow") === "never" && tryGit(dir,"config","--get","protocol.file.allow") === "always")) return [];
        const ask = { repoDir: workerDir, pinnedOrigin, env };
        const pr = await host.mergeState({ ...ask, change: pin.change });
        const data = forge.read(), c = data.changes[0];
        if (!pr.ok || !c || data.changes.length !== 1 || c.id !== pin.change || c.branch !== e.branch || c.head !== e.head ||
            c.base !== base || c.state !== pr.value.state || data.checks[c.id] !== "green") return [];
        const status = rehearsalStatuses(data, e, c.state === "merged");
        if (!status || !status.complete) return [];
        const r = records[0], category = r?.category ?? "code", on = deliverState(workerDir, env);
        const rules = await localRules(ask, host, r?.category ? r : { repo, base, category });
        const tree = (commit: string) => git(forge.bare,"rev-parse",commit+"^{tree}");
        rows.push({ ...pr.value, pin: { ...pin }, repo, origin: forge.bare, change: c.id, url: "stand-in://" + c.id,
          branch: c.branch, base: pr.value.base ?? null, armed: pr.value.armed === true, base_tip, branch_tip,
          parents: git(forge.bare,"rev-list","--parents","-n1",base_tip).split(" ").slice(1),
          tree: tree(base_tip), head_tree: tree(e.head), receipt_file_sha256, merge_only: on.on && on.targets.length === 0,
          strict: rules.ok && rules.value.requires_status && rules.value.auto_merge, trusted_app: trustedApp(workerDir,category,env),
          status_app: status.app, records, arms: lines.filter(l => l.kind === "deliver" && (l.data["act"] === "arm" || l.data["act"] === "disarm")) });
      }
      return rows;
    } catch { return []; }
  };
  return { observe, snapshot, workers } satisfies LocalRehearsal;
}


/** Local workspace coordinator. A trusted fixture supplies the file-only host and its observations.
 * Reconstruct the next turn from the signed workspace and the saved per-service records every time.
 * An admission creates one row. An advance performs at most one worker step. The host owns the merge. */
export async function rehearseMergePass(home: string, ask: { program: string; composite_sha256: string },
    local: LocalRehearsal,
    mode: "plan" | "admit" | "advance", env: NodeJS.ProcessEnv): Promise<ReturnType<typeof programMergeTurn>> {
  const held = (why: string) => ({ kind: "held" as const, why });
  const { readProgramBuilds } = await import("./program_deploy.ts");
  const read = async () => {
    const proof = await readProgramBuilds(home, { ...ask, require_workspace_digest: true }, env);
    const stamp = local.snapshot(), pulls = await local.observe();
    const decide = () => programMergeTurn(proof, ask.composite_sha256, proof.workspace ? proof.workspace.hold() : SHARED_PASS, pulls);
    const current = () => /^[a-f0-9]{64}$/.test(stamp) && stamp === local.snapshot() && !proof.workspace?.hold();
    return { current, pulls, decide };
  };
  try {
    if ([...local.workers.values()].some(w => !w.host.standIn || w.host.system !== "stand-in")) return held("Use only local rehearsal workers.");
    const view = await read(), turn = view.decide();
    if (turn.kind === "held") return turn;
    const fileOnly = (p: ProgramPull) => {
      const worker = local.workers.get(p.pin.name);
      return !!worker && isAbsolute(p.origin) &&
        p.url === "stand-in://" + p.change && worker.host.owns(p.origin) && repoId(worker.dir).key === p.repo &&
        tryGit(worker.dir, "remote", "get-url", "origin") === p.origin && tryGit(worker.dir, "config", "protocol.allow") === "never";
    };
    if (local.workers.size !== view.pulls.length || !view.pulls.every(fileOnly)) return held("Use a dedicated local host for every service.");
    if (!view.current()) return held(SHARED_PASS);
    if (turn.kind === "complete" || turn.kind === "wait" || mode === "plan" || (mode === "admit" && turn.kind !== "open")) return turn;
    const { host, dir } = local.workers.get(turn.name)!, pull = view.pulls.find(p => p.pin.name === turn.name)!;
    const record = shipRecordDir(dir, env), leave = claimPass(record);
    if (!leave) return held("Another delivery pass is running.");
    try {
      const rows = readRecords(record), before = rows[0];
      if (rows.unreadable || !isDeepStrictEqual(rows, pull.records) || !view.current()) return held(SHARED_PASS);
      if (turn.kind === "open") {
        if (mode !== "admit" || rows.length) return held("Admit this pull request before advancing.");
        const act = actAt(placeOf(dir, env), turn.head);
        if (act.ids.run !== turn.run) return held(SHARED_PASS);
        const ids: ProgramActIds = { ...act.ids, goal: ask.program, composite_sha256: ask.composite_sha256, github_app_id: pull.pin.app, repo: pull.repo };
        if (!view.current()) return held(SHARED_PASS);
        writeRecord(record, newRecord({ repo: pull.repo, change: turn.change, pr_url: pull.url, branch: turn.branch, base: turn.base,
          title: turn.name, head: turn.head, run_id: turn.run, ids, trace_id: act.trace_id, targets: [], now: new Date() }), "create");
        return turn;
      }
      if (mode !== "advance" || !before || !sharedRecord(before)) return held(SHARED_PASS);
      // A persisted unfinished intent is never accepted. Only this step can temporarily own a single in-flight write.
      const check = async (act: "arm" | "post_answer", head: string): Promise<void> => {
        const fresh = await read(), p = fresh.pulls.find(x => x.pin.name === turn.name), row = p?.records[0];
        const key = (act === "arm" ? "arm:" + head : "post_answer:" + head + ":" + before.answers) + ":" + before.steps.length;
        if (!row || !p || head !== turn.head || row.intent?.act !== act || row.intent.key !== key ||
            !isDeepStrictEqual({ ...row, intent: null }, before)) throw new Error(SHARED_PASS);
        if (act === "arm" && await historyHold(dir, before.category, env)) throw new Error(SHARED_PASS);
        p.records[0] = before;
        if (!fresh.pulls.every(fileOnly) || !isDeepStrictEqual(fresh.decide(), turn) || !fresh.current()) throw new Error(SHARED_PASS);
      };
      const deps = localDeps(dir, { ...env, GIT_ALLOW_PROTOCOL: "file" }, { ...host,
        setStatus: async a => { await check("post_answer", a.sha); return host.setStatus(a); },
        armMerge: async a => { await check("arm", a.head); return host.armMerge(a); },
      });
      const after = await step(before, { ...deps, answer: async () => never("The reviewed change must be rebuilt.") });
      return after.waits || after.intent ? held(after.waits || SHARED_PASS) : turn;
    } finally { leave(); }
  } catch { return held(SHARED_PASS); }
}

/** One pass at a time per repository; each record that has not ended gets one step. */
export async function stepRepo(repoDir: string, env: NodeJS.ProcessEnv = process.env, host = codeHost(originOf(repoDir), env)): Promise<{ ok: boolean; say: string; steps: PassStep[] }> {
  const record = shipRecordDir(repoDir, env);
  const initial = readRecords(record);
  if (initial.unreadable && (!initial.length || deliverState(repoDir, env).on)) return { ok: false, say: UNREADABLE_DELIVERIES, steps: [] };
  const leave = claimPass(record);
  if (!leave) return { ok: false, say: "Another delivery pass of this repository is running.", steps: [] };
  const steps: PassStep[] = [];
  const failed: string[] = [];
  try {
    if (deliverState(repoDir, env).on && readRecords(record).some(sharedRecord))
      return { ok: false, say: SHARED_PASS, steps: [] };
    await endLeftClones(join(record, "deliver", "address")); // of a pass whose process died
    const real = localDeps(repoDir, env, host);
    const deps: DeliverDeps = { ...real, journeys: liveNowAndThen(repoDir, env, record, real.journeys) };
    if (deps.state().on) {
      const why = await takeIn(repoDir, env, record, host);
      if (why) failed.push(`The open pull requests could not be read: ${why}`);
    }
    // A damaged queue cannot authorize new work. With delivery off, keep retrying known disarms.
    const pending = (): DeliveryRecord[] => {
      const rows = readRecords(record);
      if (deps.state().on && rows.some(sharedRecord)) {
        if (!failed.includes(SHARED_PASS)) failed.push(SHARED_PASS);
        return [];
      }
      if (!rows.unreadable) return rows;
      if (!failed.some((s) => s.includes(UNREADABLE_DELIVERIES))) failed.push(UNREADABLE_DELIVERIES);
      return deps.state().on ? [] : rows.filter(mayBeArmed);
    };
    const named = (after: DeliveryRecord, before: number): PassStep[] => after.steps.slice(before).map((s) => ({ ...s, change: after.change, pr_url: after.pr_url }));
    for (const r of pending()) {
      if (!r.intent?.press || pressLive(r.intent)) continue; // a person's undo whose process died is finished first
      try {
        const got = await undoStep(repoDir, env, { change: r.change, n: r.intent.press.n, by: r.intent.press.by, finish: true });
        if (got.record) steps.push(...named(got.record, r.steps.length));
      } catch (e) {
        failed.push(`${basename(r.pr_url)}: ${said(e)}`);
      }
    }
    // the change merged last goes first: it is the one that speaks about what is live
    const due = inTurn(pending().filter((x) => !ended(x)), Date.now()).sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? "") || a.opened_at.localeCompare(b.opened_at)).map((x) => x.change);
    for (const change of due) {
      const r = pending().find((x) => x.change === change); // read again: a pass is long, and a person may have undone it meanwhile
      if (!r || ended(r) || r.intent?.press) continue;
      const before = r.steps.length;
      try {
        const after = await step(r, deps);
        steps.push(...named(after, before));
      } catch (e) {
        failed.push(`${basename(r.pr_url)}: ${said(e)}`);
      }
    }
    await sendShip([record], env);
  } finally {
    leave();
  }
  return { ok: failed.length === 0, say: failed.join(" ") || (steps.length ? `${steps.length} step(s) were taken.` : "Nothing was due."), steps };
}

export interface DeliveryChangeView { change: string; pr_url: string; title: string; state: DeliverStateName; say: string; waits: string | null; run_id: string | null; trace_id: string | null; head?: string | null; armed_head?: string | null; merge_commit?: string | null; merged_at?: string | null; live_at?: string | null; rehearsal?: boolean; steps: (DeliverStep & { can_undo: boolean })[] }
export interface DeliveryView { unreadable?: number; repo: string; state: DeliverState; available_targets?: { name: string; target_sha256: string; rehearsal: boolean }[]; say: string; will: string[]; still_yours: string[]; price: { per_change_usd: number | null; say: string }; limit_say: string; journeys: { confirmed: number; shown_to_fail: number; say: string }; host: { can_arm: boolean; say: string }; changes: DeliveryChangeView[]; batches: { target: string; commit: string; target_sha256?: string; rehearsal?: boolean; changes: string[]; /** the people whose yes counts, by name */ approvers: string[]; say: string }[]; taken_back: { change: string; pr_url: string; at: string; say: string; revert_url: string | null; /** a person said what they think of it */ answered: boolean }[]; /** a journey fails on what is live: the change that says so, and the step whose undo takes it back */ failing: { change: string; pr_url: string; at: string; say: string; step: number | null }[]; can: ("on" | "off")[] }
/** What delivery asks of a person, read from this machine alone: no code host and no cost of past runs. */
export type DeliveryAsks = Pick<DeliveryView, "unreadable" | "repo" | "state" | "available_targets" | "say" | "changes" | "batches" | "taken_back" | "failing" | "can">;

export const WILL: readonly string[] = [
  "Answer review comments and failed checks on the pull requests Loki opened, and keep their branches up to date.",
  "Report on each commit whether it may merge without a reviewer, and ask the code host to merge it when your rules allow that.",
  "Put a merged and VERIFIED build in preview and then staging, and run its journeys on the live app every 10 minutes once it is there.",
  "When a confirmed journey fails on the live app, take the change back by itself only when it failed on two separate looks on the very build this change put live and passed on the build before. That takes it back from every target the change was put on, not only the one that fails. In every other case, a dropped connection included, stop and ask you.",
];
export const STILL_YOURS: readonly string[] = [
  "Saying yes to every production deploy.",
  "Confirming the journeys and allowing which kinds of change may merge without a reviewer.",
  "Reviewing every change your policy does not let merge alone.",
  "Turning delivery off at any time.",
];

const money = (usd: number): string => usd.toFixed(2);
async function priceOf(repoDir: string, env: NodeJS.ProcessEnv): Promise<DeliveryView["price"]> {
  let usd: number[] = [];
  try {
    const { cardParts } = await import("../metrics/scorecard.ts");
    usd = ((await cardParts(repoDir, env, new Date()))?.rows ?? []).flatMap((r) => (r.usd === null ? [] : [r.usd])).sort((a, b) => a - b);
  } catch { /* no past run can be read: not measured */ }
  if (!usd.length) return { per_change_usd: null, say: "Cost per change: not measured here yet." };
  const mid = Math.round(((usd[Math.floor((usd.length - 1) / 2)]! + usd[Math.ceil((usd.length - 1) / 2)]!) / 2) * 100) / 100;
  const of = usd.length === 1 ? "that is the one past change with a known cost" : `half of the ${usd.length} past changes with a known cost took less, half took more`;
  return { per_change_usd: mid, say: `A change here has cost about ${money(mid)} USD in model calls: ${of}.` };
}

/** The one view the command and the Hub both show. */
export async function deliveryOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<DeliveryView> {
  const asks = deliveryAsks(repoDir, env);
  const state = asks.state;
  const pinnedOrigin = originOf(repoDir);
  let host = { can_arm: false, say: "This repository has no code host Loki can ask to merge." };
  try {
    const h = codeHost(pinnedOrigin, env);
    const can = (await h.can(pinnedOrigin, env))["armMerge"];
    host = { can_arm: can === true, say: can === true ? `${h.title ?? h.system} can be asked to merge when your rules are met.` : String(can ?? host.say) };
  } catch { /* the sentence above stands */ }
  let journeys = { confirmed: 0, shown_to_fail: 0, say: "The journeys of this repository could not be read." };
  try {
    const j = journeysState(repoDir, env);
    journeys = { confirmed: j.confirmed, shown_to_fail: j.shown_to_fail, say: j.say };
  } catch { /* the sentence above stands */ }
  return {
    ...asks,
    will: [...WILL],
    still_yours: [...STILL_YOURS],
    price: await priceOf(repoDir, env),
    limit_say: state.limit_usd === null ? "not set" : `${money(state.limit_usd)} USD, of which ${money(state.spent_usd)} USD is spent`,
    journeys,
    host,
  };
}

export function deliveryAsks(repoDir: string, env: NodeJS.ProcessEnv = process.env): DeliveryAsks {
  const record = shipRecordDir(repoDir, env);
  const state = deliverState(repoDir, env);
  const records = readRecords(record).sort((a, b) => b.opened_at.localeCompare(a.opened_at));
  const answered = answeredFor(repoDir, env);
  // Unreadable policy omits the list. An empty list is an explicit, readable repository with no destinations.
  let available: DeliveryView["available_targets"];
  try {
    available = productionPolicy(repoDir).targets.map((t) => ({ name: t.name, target_sha256: yesTo(t).setup, rehearsal: t.provider === "rehearsal" }));
  } catch { /* the operator must repair the policy before enabling delivery */ }
  let batches: DeliveryView["batches"] = [];
  const waiting = records.filter((r) => r.state === "waiting_for_yes");
  if (state.on && !records.unreadable && waiting.length) {
    const p = placeOf(repoDir, env);
    // only what a yes would put live: this target has a production, staging runs the build and is healthy, and the build holds the change
    batches = p.policy.targets.filter((t) => state.targets.includes(t.name) && t.environments.includes("production")).flatMap((t) => {
      const there = thereIn(p, t, "staging");
      if (there?.state !== "live" || !there.healthy || !there.commit) return [];
      const changes = waiting.filter((r) => r.targets.includes(t.name) && r.merge_commit !== null && !r.done.includes(`deploy_production:${t.name}:${r.merge_commit}`) && carries(repoDir, there, r.merge_commit)).map((r) => r.change);
      return changes.length ? [{ target: t.name, commit: there.commit, target_sha256: yesTo(t).setup, rehearsal: there.rehearsal, changes, approvers: p.policy.approvers.map((x) => x.name), say: there.rehearsal ? `The staging rehearsal of ${t.name} passed. A named approval is required for the production rehearsal.` : changes.length === 1 ? `1 change is on staging of ${t.name} and waits for a yes.` : `${changes.length} changes are on staging of ${t.name} and wait for a yes.` }] : [];
    });
  }
  return {
    repo: repoId(repoDir).key,
    state,
    say: deliverSay(repoDir, env) + (records.unreadable ? " " + UNREADABLE_DELIVERIES : ""),
    ...(records.unreadable ? { unreadable: records.unreadable } : {}),
    ...(available ? { available_targets: available } : {}),
    changes: records.map((r) => ({ change: r.change, pr_url: r.pr_url, title: r.title, state: r.state, say: stateSay(r), waits: r.waits, run_id: r.run_id, trace_id: r.trace_id, head: r.head, armed_head: r.armed_head, merge_commit: r.merge_commit, merged_at: r.merged_at, live_at: r.live_at, rehearsal: rehearsalOnly(r), steps: r.steps.map((s) => ({ ...s, can_undo: !s.undone && undoOf(r, s.n) !== null })) })),
    batches,
    taken_back: records.filter((r) => r.state === "taken_back" || notAllBack({ state: r.state, say: r.waits })).map((r) => ({ change: r.change, pr_url: r.pr_url, at: r.ended_at ?? r.opened_at, say: stateSay(r), revert_url: revertUrl(record, r.change), answered: (r.state === "taken_back" && !!r.steps.at(-1)?.by) /* a person took it back themselves */ || answered(r.change, r.ended_at ?? r.opened_at) })),
    failing: records.flatMap((r) => { const f = liveFails(r); return f ? [{ change: r.change, pr_url: r.pr_url, ...f, merged_at: r.merged_at ?? "" }] : []; }).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, 1).map(({ merged_at: _, ...f }) => f),
    can: state.on ? ["off"] : records.unreadable ? [] : ["on"],
  };
}
