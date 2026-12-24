// The real parts of the delivery line: the code host, the deploy targets, the app and the record on this machine. New file: no module holds the real deps
// of the line, as wide/local_deps.ts does for wide. ship/deliver.ts decides what happens; nothing here decides, it asks or does one thing.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { endLeftClones, followUpPass, stopPass, type FollowState } from "../commands/issues_watch.ts";
import { applyUndo } from "../commands/undo_apply.ts";
import { readEvents } from "../engine10/events.ts";
import { STATUS_NAME, allowedKinds, answeredFor, deliverLine, deliverOff, deliverSay, deliverState, mergeAnswer, takeBackAlone, type DeliverState, type HeadChecks } from "./merge_policy.ts";
import { codeHost } from "../integrations/code_hosts.ts";
import { unsupported, type AdapterResult } from "../integrations/adapter.ts";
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
import { actAt, goesBackTo, linesFor, moveTo, placeOf, rollBack, verifiedReceipt, yesLine, type Place } from "./environments.ts";
import type { TargetSpec } from "./targets.ts";
import { liveBefore, readShip, shipRecordDir, standings, type Environment, type Standing } from "./ledger.ts";
import { JOURNEYS_EVERY, ended, endUnknown, liveFails, mayBeArmed, mayKey, newRecord, notAllBack, readRecords, stateSay, step, undoOf, writeRecord, type DeliverDeps, type DeliverStep, type DeliverStateName, type DeliveryRecord, type JourneysAsked, type LiveFail } from "./deliver.ts";
import { NONE_CONFIRMED, checkJourneys, journeysAnswer, journeysState, livedOn, passedIn } from "./journeys.ts";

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
const thereIn = (p: Place, t: TargetSpec, environment: Environment): Standing | undefined => standings(linesFor(p.lines, t)).find((s) => s.target === t.name && s.environment === environment);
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
    const url = liveUrl(t, where, there?.url ?? null);
    if (!url) {
      unsure = `${t.name} has no live address`;
      continue;
    }
    const build = there?.commit ?? null;
    const answer = await checkJourneys(repoDir, { at: "live", url, target: t.name, build }, env);
    if (answer.reasons.length === 1 && answer.reasons[0] === NONE_CONFIRMED) {
      unsure = `No journey counts here, so Loki cannot tell whether ${t.name} works. Confirm one with: loki journeys confirm ID --by NAME`;
      continue;
    }
    // a squash leaves another commit on the base than the one the journeys ran on, and the record knows both
    const merged = readRecords(shipRecordDir(repoDir, env));
    const inBuild = (c: string): boolean => build !== null && (holds(repoDir, build, c) === true || merged.some((r) => r.head === c && r.merge_commit !== null && holds(repoDir, build, r.merge_commit) === true));
    const counting = journeysState(repoDir, env).journeys.filter((j) => j.state === "confirmed" && j.counts && !j.flaky);
    const failed = counting.filter((j) => j.live?.ok === false && j.live.at >= looked_at); // a result kept from an earlier look is not this one
    const bad = failed.filter((j) => passedIn(repoDir, j.id, inBuild, env));
    const early = failed.filter((j) => !bad.includes(j));
    if (bad.length) fails.push(blamable(repoDir, env, p, t, where, build!, bad.map((j) => j.id), new Set(bad.filter((j) => j.live!.dropped).map((j) => j.id))));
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
  const before = liveBefore(linesFor(p.lines, t), t.name, environment, build);
  if (before === null) return not(`No build was live on ${t.name} before this one.`);
  if (tryGit(repoDir, "rev-parse", "--verify", "--quiet", `${build}^1`) !== before) return not(`More than this change arrived on ${t.name} with this build.`);
  const lived = failing.map((id) => ({ id, on: livedOn(repoDir, id, env) }));
  const passedBefore = lived.filter((j) => j.on.includes(before));
  if (!passedBefore.length) return not(`It never passed on the build that was live on ${t.name} before.`);
  const ids = passedBefore.filter((j) => !j.on.some((c) => holds(repoDir, c, build) !== false)).map((j) => j.id);
  const wrong = ids.filter((id) => !dropped.has(id)); // a wrong answer counts by itself; only dropped connections are marked
  return ids.length ? { target: t.name, environment, build, ids: wrong.length ? wrong : ids, why: null, ...(wrong.length ? {} : { dropped: true as const }) } : not("It passed on this build earlier.");
}

/** Takes one change's build out of a place, for Loki or for a person. A later build that holds it is taken back too; a build that does not hold it is left
 *  alone, and nothing goes back to an earlier build that still holds it. */
export async function takeBackBuild(repoDir: string, env: NodeJS.ProcessEnv, a: { environment: Environment; target: string; commit: string; by: string; reason: string }): Promise<AdapterResult<{ say: string; moved?: false }>> {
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
  const m = await rollBack(p, { target: a.target, environment: a.environment, by: a.by, reason: a.reason });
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

const BY_PERSON = "by_person";
/** The arm is over without anybody taking it back: the change merged or closed, or the host refused. */
const ARM_OVER = "by_person_over";
const UNCHECKED = "This pull request has commits that Loki did not check, so it is not merged by this press. Look at them, or let Loki run on it again.";
/** The changes a person armed and nobody took back, each with the commit the yes was for. */
export function personArms(record: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of readShip(record)) {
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
  if (seen.value.head !== head) return refused(UNCHECKED);
  const loki = await checkedByLoki(repoDir, change, head, env);
  if ("refuse" in loki) return refused(loki.refuse);
  const checks = await headChecks(repoDir, change, env); // a branch with no rules merges at once, so a red check is asked for here too; a host that does not answer is left to its rules
  if (checks.ok && checks.value.red.length) return refused(`A check is red: ${checks.value.red[0]!.split(/[\r\n]/)[0]}. Do not merge yet.`);
  const unchecked = loki.checked ? "" : " Loki did not build or check this pull request.";
  const record = shipRecordDir(repoDir, env);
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
  if (personArms(record).get(change) !== head || existsSync(stopMarkerPath(env))) {
    const back = await disarmByPerson(repoDir, change, "Loki", env);
    return refused(`This was stopped or taken back while the code host was being asked. ${back.say}`);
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
    if (!now.ok || now.value.state === "open") return { ok: false, say: got.reason };
    if (personArms(shipRecordDir(repoDir, env)).has(change)) deliverLine(repoDir, "Loki", { act: "disarm", change, about: ARM_OVER }, env);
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
export async function headChecks(repoDir: string, change: string, env: NodeJS.ProcessEnv): Promise<AdapterResult<NonNullable<HeadChecks>>> {
  const pinnedOrigin = originOf(repoDir);
  const seen = await codeHost(pinnedOrigin, env).checks({ repoDir, pinnedOrigin, env, change, ignore: [STATUS_NAME] });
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

export function localDeps(repoDir: string, env: NodeJS.ProcessEnv = process.env): DeliverDeps {
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  const ask = { repoDir, pinnedOrigin, env };
  const record = shipRecordDir(repoDir, env);
  const on = (): boolean => deliverState(repoDir, env).on; // rule 0d: read from the ledger again before an outside act
  const lacks = (call: "branchRules" | "armMerge" | "disarmMerge", words: string) => (typeof host[call] === "function" ? null : unsupported(`${host.title ?? host.system} cannot ${words}.`));
  const comment = async (change: string, marker: string, body: string): Promise<void> => void (await host.comment({ ...ask, change, marker, body: cleanQuoted(body, 2000) }));
  const look: DeliverDeps["look"] = async (r) => {
    const m = await host.mergeState({ ...ask, change: r.change });
    if (!m.ok) return m;
    const [checks, reviews] = [await host.checks({ ...ask, change: r.change, ignore: OWN_STATUSES }), await host.reviews({ ...ask, change: r.change })];
    if (m.value.state === "open" && !checks.ok) return checks;
    if (m.value.state === "open" && !reviews.ok) return reviews;
    const base = m.value.base ?? r.base;
    fetched(repoDir, base);
    fetched(repoDir, r.branch);
    const last = new Map<string, string>();
    for (const v of reviews.ok ? reviews.value : []) if (v.state !== "comment") last.set(v.by, v.state);
    const forward = m.value.state === "merged" && !m.value.merge_commit && m.value.head !== null && wasTip(repoDir, m.value.head, `origin/${base}`);
    const commit = forward ? m.value.head : (m.value.merge_commit ?? null);
    const behind = m.value.state === "open" && m.value.head !== null && tryGit(repoDir, "merge-base", "--is-ancestor", `origin/${base}`, m.value.head) === null;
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
  return {
    now: () => new Date(),
    state: () => deliverState(repoDir, env),
    save: (r) => {
      const kept = readRecords(record).find((x) => x.change === r.change);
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
      if (s.ok && (s.act === "arm" || s.act === "disarm" || s.act === "answer" || s.act === "revert")) deliverLine(repoDir, s.by, { act: s.act, change: r.change, head: r.head, ids: s.ids, trace_id: s.trace_id }, env);
    },
    // two changes that are both answered would hold each other for ever: the one opened first goes first
    mergeTurn: (r) => !readRecords(record).some((o) => o.repo === r.repo && o.change !== r.change && (o.state === "armed" || (o.state === "answered" && `${o.opened_at} ${o.change}` < `${r.opened_at} ${r.change}`))),
    newest: (r) => !readRecords(record).some((o) => o.repo === r.repo && o.change !== r.change && (o.state === "live" || o.state === "watching") && `${o.merged_at ?? ""} ${o.change}` > `${r.merged_at ?? ""} ${r.change}`),
    look,
    rules: async (r) => {
      const lack = lacks("branchRules", "read branch rules");
      if (lack) return lack;
      const b = await host.branchRules({ ...ask, branch: r.base });
      if (!b.ok) return b;
      const requires = b.value.required_statuses.includes(STATUS_NAME);
      return yes({ requires_status: requires, auto_merge: b.value.auto_merge, say: !requires ? `The rule of ${r.base} does not require the status "${STATUS_NAME}".` : b.value.auto_merge ? `${r.base} merges when its required statuses pass.` : "Auto-merge is off for this repository." });
    },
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
      const ran = await withAppAt(repoDir, at, env, (url) => checkJourneys(repoDir, { at, url, prove: true }, env));
      return ran.ok ? yes({ may: ran.value.may, reasons: ran.value.reasons }) : ran;
    },
    mergeAnswer: async (r, head) => {
      try {
        fetched(repoDir, r.base);
        fetched(repoDir, head);
        const checks = await headChecks(repoDir, r.change, env);
        if (!checks.ok) return checks;
        // the answer is given once the checks have ended: a no because one still runs would send the change to a person for good. An armed merge waits for them on the host.
        if (checks.value.running.length && !checks.value.red.length && r.armed_head === null) return no("The checks on the code host are still running.");
        const a = await mergeAnswer(placeOf(repoDir, env), git(repoDir, "rev-parse", `origin/${r.base}`), head, { red: checks.value.red, running: [] });
        if (!on()) return no(OFF);
        const answer = { may: a.may, category: a.category as string, reasons: a.reasons };
        if (a.may && r.done.includes(mayKey(r))) return yes(answer); // the commit says so already
        const post = (state: "success" | "failure", description: string) => host.setStatus({ repoDir, sha: head, state, context: STATUS_NAME, description: description.slice(0, 139), pinnedOrigin, env });
        const told = await post(a.may ? "success" : "failure", a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!);
        if (!told.ok && !told.unsupported) return no(told.reason); // the same status again changes nothing, so this act may be tried again
        if (a.may && !allowedKinds(repoDir, env).includes(a.category)) {
          // taken back while the host was being told yes: the last word on the commit is the no
          const why = againSay(a.category);
          const last = await post("failure", why);
          return last.ok || last.unsupported ? yes({ ...answer, may: false, reasons: [why] }) : no(last.reason);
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
      const got = await host.armMerge({ ...ask, change: r.change, head });
      return !got.ok ? got : got.value.armed ? done : no("the host did not arm the merge");
    },
    disarm: async (r) => {
      const lack = lacks("disarmMerge", "disarm a merge");
      if (lack) return lack;
      const got = await host.disarmMerge({ ...ask, change: r.change });
      return got.ok ? done : got;
    },
    deploy: async (environment, target, commit) => {
      try {
        const now = deliverState(repoDir, env);
        if (!now.on) return no(OFF);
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
        const m = await moveTo(p, { target, environment, commit, by: null });
        if (m.refused.length || !m.end) return no(m.refused.join("; ") || "the deploy did not start");
        if (m.unsure) return no(m.say.join("; "), true);
        return yes({ end: m.end, say: m.say.join("; ") });
      } catch (e) {
        return no(said(e), true);
      }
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
        return await takeBackBuild(repoDir, env, { environment, target, commit, by: "Loki", reason: why.slice(0, 300) });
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
  const due = readRecords(record).filter((r) => !ended(r) && r.merge_commit === null && r.category === category && (mayBeArmed(r) || r.done.includes(mayKey(r))));
  if (!due.length) return [];
  const deps = localDeps(repoDir, env), pinnedOrigin = originOf(repoDir), host = codeHost(pinnedOrigin, env);
  const why = againSay(category), failed: string[] = [];
  const because = (reason: string): string => redactSecrets(reason).replace(/\.$/, "");
  for (const r of due) {
    try {
      for (const sha of new Set([r.head, r.armed_head])) {
        if (sha === null) continue;
        const post = await host.setStatus({ repoDir, sha, state: "failure", context: STATUS_NAME, description: why.slice(0, 139), pinnedOrigin, env });
        if (!post.ok && !post.unsupported) failed.push(`The code host was not told about ${r.pr_url}: ${because(post.reason)}.`);
      }
      const off = mayBeArmed(r) ? await deps.disarm(r) : null;
      if (off && !off.ok) failed.push(`${r.pr_url} may still merge by itself, because it could not be disarmed: ${because(off.reason)}. Disarm it on the code host.`);
      const now = readRecords(record).find((x) => x.change === r.change); // the host took a while, and a pass may have gone on meanwhile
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
async function takeIn(repoDir: string, env: NodeJS.ProcessEnv, record: string): Promise<string | null> {
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  const open = await host.listChanges({ repoDir, pinnedOrigin, env, branchPrefix: "loki/" });
  if (!open.ok) return open.reason;
  const known = new Set(readRecords(record).map((r) => r.change));
  const base = (tryGit(repoDir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD") ?? "origin/main").replace(/^origin\//, "");
  const p = placeOf(repoDir, env);
  for (const c of open.value) {
    if (known.has(c.change) || c.fork || !isLokiPrBranch(c.head) || !c.url) continue;
    const state = await host.mergeState({ repoDir, pinnedOrigin, env, change: c.change });
    if (!state.ok || !state.value.head) continue;
    fetched(repoDir, c.head);
    const act = actAt(p, state.value.head);
    writeRecord(record, newRecord({ repo: repoId(repoDir).key, change: c.change, pr_url: c.url, branch: c.head, base: state.value.base ?? base, title: c.title, head: state.value.head, run_id: act.ids.run ?? (c.head.startsWith("loki/e10-") ? c.head.slice("loki/".length) : null), ids: act.ids, trace_id: act.trace_id, targets: deliverState(repoDir, env).targets, now: new Date() }));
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
      return [n, t ? (thereIn(p, t, t.environments.includes("production") ? "production" : "staging")?.commit ?? null) : null];
    });
    const key = JSON.stringify([builds, journeysState(repoDir, env).journeys.map((j) => [j.id, j.sha256, j.state, j.counts])]);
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

/** One pass at a time per repository; each record that has not ended gets one step. */
export async function stepRepo(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; steps: PassStep[] }> {
  const record = shipRecordDir(repoDir, env);
  const lock = lockOf(record);
  const mine = JSON.stringify({ host: rawHostId(), pid: process.pid, start: processStartTime(process.pid) ?? "", at: Date.now() });
  const taken = withGate(`${lock}.gate`, () => {
    if (passRuns(record)) return false;
    rmSync(lock, { force: true });
    return createExclusive(lock, mine);
  });
  if (!taken) return { ok: false, say: "Another delivery pass of this repository is running.", steps: [] };
  const steps: PassStep[] = [];
  const failed: string[] = [];
  try {
    await endLeftClones(join(record, "deliver", "address")); // of a pass whose process died
    const real = localDeps(repoDir, env);
    const deps: DeliverDeps = { ...real, journeys: liveNowAndThen(repoDir, env, record, real.journeys) };
    if (deps.state().on) {
      const why = await takeIn(repoDir, env, record);
      if (why) failed.push(`The open pull requests could not be read: ${why}`);
    }
    const named = (after: DeliveryRecord, before: number): PassStep[] => after.steps.slice(before).map((s) => ({ ...s, change: after.change, pr_url: after.pr_url }));
    for (const r of readRecords(record)) {
      if (!r.intent?.press || pressLive(r.intent)) continue; // a person's undo whose process died is finished first
      try {
        const got = await undoStep(repoDir, env, { change: r.change, n: r.intent.press.n, by: r.intent.press.by, finish: true });
        if (got.record) steps.push(...named(got.record, r.steps.length));
      } catch (e) {
        failed.push(`${basename(r.pr_url)}: ${said(e)}`);
      }
    }
    // the change merged last goes first: it is the one that speaks about what is live
    const due = inTurn(readRecords(record).filter((x) => !ended(x)), Date.now()).sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? "") || a.opened_at.localeCompare(b.opened_at)).map((x) => x.change);
    for (const change of due) {
      const r = readRecords(record).find((x) => x.change === change); // read again: a pass is long, and a person may have undone it meanwhile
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
    rmSync(lock, { force: true });
  }
  return { ok: failed.length === 0, say: failed.join(" ") || (steps.length ? `${steps.length} step(s) were taken.` : "Nothing was due."), steps };
}

export interface DeliveryChangeView { change: string; pr_url: string; title: string; state: DeliverStateName; say: string; waits: string | null; run_id: string | null; trace_id: string | null; steps: (DeliverStep & { can_undo: boolean })[] }
export interface DeliveryView { repo: string; state: DeliverState; say: string; will: string[]; still_yours: string[]; price: { per_change_usd: number | null; say: string }; limit_say: string; journeys: { confirmed: number; shown_to_fail: number; say: string }; host: { can_arm: boolean; say: string }; changes: DeliveryChangeView[]; batches: { target: string; commit: string; changes: string[]; /** the people whose yes counts, by name */ approvers: string[]; say: string }[]; taken_back: { change: string; pr_url: string; at: string; say: string; revert_url: string | null; /** a person said what they think of it */ answered: boolean }[]; /** a journey fails on what is live: the change that says so, and the step whose undo takes it back */ failing: { change: string; pr_url: string; at: string; say: string; step: number | null }[]; can: ("on" | "off")[] }
/** What delivery asks of a person, read from this machine alone: no code host and no cost of past runs. */
export type DeliveryAsks = Pick<DeliveryView, "repo" | "state" | "say" | "changes" | "batches" | "taken_back" | "failing" | "can">;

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
  let batches: DeliveryView["batches"] = [];
  const waiting = records.filter((r) => r.state === "waiting_for_yes");
  if (waiting.length) {
    const p = placeOf(repoDir, env);
    // only what a yes would put live: this target has a production, staging runs the build and is healthy, and the build holds the change
    batches = p.policy.targets.filter((t) => t.environments.includes("production")).flatMap((t) => {
      const there = thereIn(p, t, "staging");
      if (there?.state !== "live" || !there.healthy || !there.commit) return [];
      const changes = waiting.filter((r) => r.targets.includes(t.name) && r.merge_commit !== null && !r.done.includes(`deploy_production:${t.name}:${r.merge_commit}`) && carries(repoDir, there, r.merge_commit)).map((r) => r.change);
      return changes.length ? [{ target: t.name, commit: there.commit, changes, approvers: p.policy.approvers.map((x) => x.name), say: changes.length === 1 ? `1 change is on staging of ${t.name} and waits for a yes.` : `${changes.length} changes are on staging of ${t.name} and wait for a yes.` }] : [];
    });
  }
  return {
    repo: repoId(repoDir).key,
    state,
    say: deliverSay(repoDir, env),
    changes: records.map((r) => ({ change: r.change, pr_url: r.pr_url, title: r.title, state: r.state, say: stateSay(r), waits: r.waits, run_id: r.run_id, trace_id: r.trace_id, steps: r.steps.map((s) => ({ ...s, can_undo: !s.undone && undoOf(r, s.n) !== null })) })),
    batches,
    taken_back: records.filter((r) => r.state === "taken_back" || notAllBack({ state: r.state, say: r.waits })).map((r) => ({ change: r.change, pr_url: r.pr_url, at: r.ended_at ?? r.opened_at, say: stateSay(r), revert_url: revertUrl(record, r.change), answered: (r.state === "taken_back" && !!r.steps.at(-1)?.by) /* a person took it back themselves */ || answered(r.change, r.ended_at ?? r.opened_at) })),
    failing: records.flatMap((r) => { const f = liveFails(r); return f ? [{ change: r.change, pr_url: r.pr_url, ...f, merged_at: r.merged_at ?? "" }] : []; }).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, 1).map(({ merged_at: _, ...f }) => f),
    can: state.on ? ["off"] : ["on"],
  };
}
