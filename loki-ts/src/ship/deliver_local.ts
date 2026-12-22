// The real parts of the delivery line: the code host, the deploy targets, the app and the record on this machine. New file: no module holds the real deps
// of the line, as wide/local_deps.ts does for wide. ship/deliver.ts decides what happens; nothing here decides, it asks or does one thing.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { followUpPass } from "../commands/issues_watch.ts";
import { applyUndo } from "../commands/undo_apply.ts";
import { readEvents } from "../engine10/events.ts";
import { STATUS_NAME, deliverLine, deliverOff, deliverSay, deliverState, mergeAnswer, takeBackAlone, type DeliverState } from "./merge_policy.ts";
import { codeHost } from "../integrations/code_hosts.ts";
import { unsupported, type AdapterResult } from "../integrations/adapter.ts";
import { appendDeliveryEvent, originRepo } from "../integrations/delivery.ts";
import { sendShip } from "../trace/send.ts";
import { appProbe, stopApp } from "../util/app_probe.ts";
import { runCost } from "../util/child_ledger.ts";
import { isLokiPrBranch } from "../util/pr_lessons.ts";
import { redactSecrets } from "../util/redact.ts";
import { ensureSub, repoId } from "../util/repo_record.ts";
import { safeGit } from "../util/safe_git.ts";
import { liveUrl } from "./after_deploy.ts";
import { actAt, moveTo, placeOf, rollBack, verifiedReceipt, yesLine } from "./environments.ts";
import { alive, shipRecordDir, standings, type Environment, type Standing } from "./ledger.ts";
import { ended, newRecord, readRecords, stateSay, step, undoOf, writeRecord, type DeliverDeps, type DeliverStep, type DeliverStateName, type DeliveryRecord } from "./deliver.ts";
import { checkJourneys, journeysState } from "./journeys.ts";

const no = (reason: string, unsure = false): { ok: false; reason: string; retryable: boolean; unsure?: true } => ({ ok: false, reason, retryable: true, ...(unsure ? { unsure: true as const } : {}) });
const yes = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const done: { ok: true; value: undefined } = { ok: true, value: undefined };
const OFF = "Delivery is off for this repository, so nothing was sent.";
const said = (e: unknown): string => redactSecrets((e as Error).message).split("\n")[0]!.slice(0, 300);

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
/** The place runs this commit: this very build, or a later healthy one that contains it. One yes for a batch covers every change in the build it names. */
const carries = (repoDir: string, there: Standing | undefined, commit: string): boolean =>
  there?.state === "live" && !!there.commit && (there.commit === commit || (there.healthy && tryGit(repoDir, "merge-base", "--is-ancestor", commit, there.commit) !== null));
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

/** Runs the journeys on what is live in each target. A check that could not tell is never read as a failure, and a failure never as cannot tell. */
async function journeysLive(repoDir: string, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ may: boolean; reasons: string[] }>> {
  const p = placeOf(repoDir, env);
  const targets = deliverState(repoDir, env).targets.flatMap((n) => p.policy.targets.find((t) => t.name === n) ?? []);
  if (!targets.length) return no("no target of delivery is in the policy file", true);
  const failing: string[] = [];
  let unsure: string | null = null;
  for (const t of targets) {
    const where: Environment = t.environments.includes("production") ? "production" : "staging";
    const url = liveUrl(t, where, standings(p.lines).find((s) => s.target === t.name && s.environment === where)?.url ?? null);
    if (!url) {
      unsure = `${t.name} has no live address`;
      continue;
    }
    const answer = await checkJourneys(repoDir, { at: "live", url, target: t.name }, env);
    const counting = journeysState(repoDir, env).journeys.filter((j) => j.state === "confirmed" && j.counts && !j.flaky);
    const bad = counting.filter((j) => j.live?.ok === false);
    if (bad.length) failing.push(...bad.map((j) => `${j.words}: fails: ${j.live!.say}`));
    else if (!answer.confirmed || counting.some((j) => !j.live || j.live.ok === null)) unsure = `the journeys on ${t.name} could not all be told`;
  }
  if (failing.length) return yes({ may: false, reasons: failing });
  return unsure ? no(unsure, true) : yes({ may: true, reasons: [] });
}

/** The revert pull request of a merged change: applyUndo makes the branch, the host opens it. Never a revert of a revert. */
export async function revertPull(repoDir: string, r: DeliveryRecord, env: NodeJS.ProcessEnv): Promise<AdapterResult<{ pr_url: string }>> {
  if (r.branch.startsWith("loki/undo-") || /^revert\b/i.test(r.title)) return no("this change is itself a revert, and Loki does not revert a revert");
  if (!r.merge_commit) return no("this change has no merge commit, so there is nothing to revert");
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
      if (!r.run_id || !shas.length) return no("Loki cannot tell which commits this change added, so a person reverts it");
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
    if (tryGit(repoDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) === null) {
      const out: string[] = [];
      const code = await applyUndo(
        { run_id: id, verdict: "UNCHECKED" as never, base_sha: parents[0]!, head_sha: r.merge_commit, branch: r.branch, branch_local: false, remote_branches: [], default_branch: `origin/${r.base}`, pr_url: r.pr_url, commits: shas.map((sha) => ({ sha, subject: r.title, state: "on-default" as const })), excluded_other_runs: 0, branch_extra_commits: 0, actions: [`revert ${r.pr_url}`], warnings: [] },
        { repoDir, undoDir: dir, yes: true, closePr: false, out: (s) => void out.push(s), err: (s) => void out.push(s) } as Parameters<typeof applyUndo>[1],
      );
      if (code !== 0) return no(`the revert could not be made: ${redactSecrets(out.join(" ")).replace(/\s+/g, " ").slice(-300)}`);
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

/** What the address runs that were kept under `root` since `before` cost; null when one of them has no measured cost. */
function addressCost(root: string, before: ReadonlySet<string>): number | null {
  const kept = join(root, "kept");
  let usd = 0;
  for (const clone of existsSync(kept) ? readdirSync(kept) : []) {
    const runs = join(kept, clone, "runs");
    if (before.has(clone) || !existsSync(runs)) continue;
    for (const id of readdirSync(runs)) {
      const one = runCost(readEvents(join(runs, id, "events.jsonl")) as Parameters<typeof runCost>[0]).usd;
      if (one === null) return null;
      usd += one;
    }
  }
  return usd;
}

export function localDeps(repoDir: string, env: NodeJS.ProcessEnv = process.env): DeliverDeps {
  const pinnedOrigin = originOf(repoDir);
  const host = codeHost(pinnedOrigin, env);
  const ask = { repoDir, pinnedOrigin, env };
  const record = shipRecordDir(repoDir, env);
  const on = (): boolean => deliverState(repoDir, env).on; // rule 0d: read from the ledger again before an outside act
  const lacks = (call: "branchRules" | "armMerge" | "disarmMerge", words: string) => (typeof host[call] === "function" ? null : unsupported(`${host.title ?? host.system} cannot ${words}.`));
  const comment = async (change: string, marker: string, body: string): Promise<void> => void (await host.comment({ ...ask, change, marker, body: redactSecrets(body) }));
  const look: DeliverDeps["look"] = async (r) => {
    const m = await host.mergeState({ ...ask, change: r.change });
    if (!m.ok) return m;
    const [checks, reviews] = [await host.checks({ ...ask, change: r.change }), await host.reviews({ ...ask, change: r.change })];
    if (m.value.state === "open" && !checks.ok) return checks;
    if (m.value.state === "open" && !reviews.ok) return reviews;
    fetched(repoDir, r.base);
    fetched(repoDir, r.branch);
    const last = new Map<string, string>();
    for (const v of reviews.ok ? reviews.value : []) if (v.state !== "comment") last.set(v.by, v.state);
    const behind = m.value.state === "open" && m.value.head !== null && tryGit(repoDir, "merge-base", "--is-ancestor", `origin/${r.base}`, m.value.head) === null;
    return yes({ state: m.value.state, head: m.value.head, merge_commit: m.value.merge_commit ?? null, merged_by: r.armed_head !== null ? null : (m.value.merged_by ?? null) /* an armed merge is the host's: GitHub names the account that armed it */, checks: checks.ok ? checks.value.state : "none", behind, open_remarks: [...last.values()].filter((s) => s === "changes").length, armed: m.value.armed === true });
  };
  return {
    now: () => new Date(),
    state: () => deliverState(repoDir, env),
    save: (r) => writeRecord(record, r),
    emit: (r, s) => {
      appendDeliveryEvent(repoDir, { repo: r.repo, change: r.change, pr_url: r.pr_url, state: s.state, act: s.act, by: s.by, say: s.say, ok: s.ok, n: s.n, ids: s.ids, trace_id: s.trace_id }, () => new Date(), "delivery.step");
      if (s.ok && (s.act === "arm" || s.act === "disarm" || s.act === "answer" || s.act === "revert")) deliverLine(repoDir, s.by, { act: s.act, change: r.change, head: r.head, ids: s.ids, trace_id: s.trace_id }, env);
    },
    // two changes that are both answered would hold each other for ever: the one opened first goes first
    mergeTurn: (r) => !readRecords(record).some((o) => o.repo === r.repo && o.change !== r.change && (o.state === "armed" || (o.state === "answered" && `${o.opened_at} ${o.change}` < `${r.opened_at} ${r.change}`))),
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
      if (!slug) return unsupported("Loki answers review comments on GitHub only.");
      if (!r.head) return no("the head of the pull request is not known", true);
      const now = await look(r);
      if (!now.ok) return now;
      const root = join(ensureSub(record, "deliver"), "address");
      const before = new Set(existsSync(join(root, "kept")) ? readdirSync(join(root, "kept")) : []);
      const number = Number(r.change);
      let heard = "";
      const code = await followUpPass({ slug, dir: root }, [{ number, head: r.branch, oid: r.head, print: `${r.head} ${Date.now()}` }], { lastPrint: new Map(), tries: new Map(), say: (s) => void (heard = s), ctl: { stopping: false, child: null }, out: 2, update: now.value.behind /* an update answers nothing else, so remarks and checks are the next run */ }, true, root);
      const after = await look(r);
      if (!after.ok) return after;
      if (code !== null && code !== 0 && after.value.head === r.head && addressCost(root, before) === 0) return no(`the address run did not finish: ${redactSecrets(heard).slice(0, 200)}`);
      return yes({ head: after.value.head, usd: addressCost(root, before), left: after.value.open_remarks + (after.value.behind ? 1 : 0) + (after.value.checks === "red" ? 1 : 0) });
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
    journeys: async (at) => {
      if (at === "live") return journeysLive(repoDir, env);
      const ran = await withAppAt(repoDir, at, env, (url) => checkJourneys(repoDir, { at, url, prove: true }, env));
      return ran.ok ? yes({ may: ran.value.may, reasons: ran.value.reasons }) : ran;
    },
    mergeAnswer: async (r, head) => {
      try {
        fetched(repoDir, r.base);
        fetched(repoDir, head);
        const a = await mergeAnswer(placeOf(repoDir, env), git(repoDir, "rev-parse", `origin/${r.base}`), head);
        if (!on()) return no(OFF);
        const post = await host.setStatus({ repoDir, sha: head, state: a.may ? "success" : "failure", context: STATUS_NAME, description: (a.may ? `${a.category}: VERIFIED, no reviewer needed` : a.reasons[0]!).slice(0, 139), pinnedOrigin, env });
        if (!post.ok) return post;
        return yes({ may: a.may, category: a.category, reasons: a.reasons });
      } catch (e) {
        return no(said(e), true);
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
        if (!on()) return no(OFF);
        fetched(repoDir, commit);
        const p = placeOf(repoDir, env);
        const t = p.policy.targets.find((x) => x.name === target);
        if (!t) return no(`no target ${target} is set up in .loki/policies.json`);
        if (!t.environments.includes(environment)) return unsupported(`${target} has no ${environment}.`);
        const there = standings(p.lines).find((s) => s.target === target && s.environment === environment);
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
      const there = standings(p.lines).find((s) => s.target === target && s.environment === "production");
      const line = yesLine(p.lines, t, "production", commit) ?? (carries(repoDir, there, commit) ? yesLine(p.lines, t, "production", there!.commit) : null);
      return yes(line?.by ? { by: line.by } : null);
    },
    takeBack: async (environment, target, why) => {
      try {
        if (!on()) return no(OFF);
        const m = await rollBack(placeOf(repoDir, env), { target, environment, by: "Loki", reason: why.slice(0, 300) });
        return m.ok ? yes({ say: m.say.join("; ") }) : no([...m.refused, ...m.say].join("; "), m.end !== null);
      } catch (e) {
        return no(said(e), true);
      }
    },
    revert: async (r) => (on() ? revertPull(repoDir, r, env) : no(OFF)),
    takeKindBack: async (r, why) => {
      if (!r.category) return done;
      const got = await takeBackAlone(repoDir, r.category, { by: null, why, pr_url: r.pr_url }, env);
      return got.ok || / already needs a reviewer\.$/.test(got.say) ? done : no(got.say);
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
    if (known.has(c.change) || !isLokiPrBranch(c.head) || !c.url) continue;
    const state = await host.mergeState({ repoDir, pinnedOrigin, env, change: c.change });
    if (!state.ok || !state.value.head) continue;
    fetched(repoDir, c.head);
    const act = actAt(p, state.value.head);
    writeRecord(record, newRecord({ repo: repoId(repoDir).key, change: c.change, pr_url: c.url, branch: c.head, base, title: c.title, head: state.value.head, run_id: act.ids.run ?? (c.head.startsWith("loki/e10-") ? c.head.slice("loki/".length) : null), ids: act.ids, trace_id: act.trace_id, targets: deliverState(repoDir, env).targets, now: new Date() }));
  }
  return null;
}

/** One pass at a time per repository; each record that has not ended gets one step. */
export async function stepRepo(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; say: string; steps: PassStep[] }> {
  const record = shipRecordDir(repoDir, env);
  const lock = join(ensureSub(record, "deliver"), "step.pid");
  const take = (): boolean => {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };
  if (!take()) {
    let held = 0;
    try { held = Number(readFileSync(lock, "utf8")); } catch { /* gone meanwhile */ }
    if (held !== process.pid && alive(held)) return { ok: false, say: "Another delivery pass of this repository is running.", steps: [] };
    rmSync(lock, { force: true });
    if (!take()) return { ok: false, say: "Another delivery pass of this repository is running.", steps: [] };
  }
  const steps: PassStep[] = [];
  const failed: string[] = [];
  try {
    const deps = localDeps(repoDir, env);
    if (deps.state().on) {
      const why = await takeIn(repoDir, env, record);
      if (why) failed.push(`The open pull requests could not be read: ${why}`);
    }
    // the change merged last goes first: it is the build that is there now, so a journey that breaks is laid to it and not to an older change
    for (const r of readRecords(record).filter((x) => !ended(x)).sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? "") || a.opened_at.localeCompare(b.opened_at))) {
      const before = r.steps.length;
      try {
        const after = await step(r, deps);
        steps.push(...after.steps.slice(before).map((s) => ({ ...s, change: after.change, pr_url: after.pr_url })));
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
export interface DeliveryView { repo: string; state: DeliverState; say: string; will: string[]; still_yours: string[]; price: { per_change_usd: number | null; say: string }; limit_say: string; journeys: { confirmed: number; shown_to_fail: number; say: string }; host: { can_arm: boolean; say: string }; changes: DeliveryChangeView[]; batches: { target: string; commit: string; changes: string[]; say: string }[]; taken_back: { change: string; pr_url: string; at: string; say: string; revert_url: string | null }[]; can: ("on" | "off")[] }

export const WILL: readonly string[] = [
  "Answer review comments and failed checks on the pull requests Loki opened, and keep their branches up to date.",
  "Report on each commit whether it may merge without a reviewer, and ask the code host to merge it when your rules allow that.",
  "Put a merged and VERIFIED build in preview and then staging, and watch it once it is live.",
  "Take a build back, open a revert pull request and pause delivery when a confirmed journey fails on what is live.",
];
export const STILL_YOURS: readonly string[] = [
  "Saying yes to every production deploy.",
  "Confirming the journeys and allowing which kinds of change may merge without a reviewer.",
  "Reviewing every change your policy does not let merge alone.",
  "Turning delivery off at any time.",
];

async function priceOf(repoDir: string, env: NodeJS.ProcessEnv): Promise<DeliveryView["price"]> {
  let usd: number[] = [];
  try {
    const { cardParts } = await import("../metrics/scorecard.ts");
    usd = ((await cardParts(repoDir, env, new Date()))?.rows ?? []).flatMap((r) => (r.usd === null ? [] : [r.usd])).sort((a, b) => a - b);
  } catch { /* no past run can be read: not measured */ }
  if (!usd.length) return { per_change_usd: null, say: "Cost per change: not measured here yet." };
  const mid = Math.round(((usd[Math.floor((usd.length - 1) / 2)]! + usd[Math.ceil((usd.length - 1) / 2)]!) / 2) * 100) / 100;
  return { per_change_usd: mid, say: `A change here has cost ${mid} USD in model calls (the middle of ${usd.length}).` };
}

/** The one view the command and the Hub both show. */
export async function deliveryOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<DeliveryView> {
  const record = shipRecordDir(repoDir, env);
  const state = deliverState(repoDir, env);
  const records = readRecords(record).sort((a, b) => b.opened_at.localeCompare(a.opened_at));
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
  let batches: DeliveryView["batches"] = [];
  const waiting = records.filter((r) => r.state === "waiting_for_yes");
  if (waiting.length) {
    const now = standings(placeOf(repoDir, env).lines);
    batches = [...new Set(waiting.flatMap((r) => r.targets))].flatMap((target) => {
      const commit = now.find((s) => s.target === target && s.environment === "staging")?.commit;
      const changes = waiting.filter((r) => r.targets.includes(target)).map((r) => r.change);
      return commit ? [{ target, commit, changes, say: `${changes.length} change(s) are on staging of ${target} and wait for a yes.` }] : [];
    });
  }
  const revertUrl = (change: string): string | null => {
    try {
      return readFileSync(join(record, "deliver", `${change}.revert-url`), "utf8").trim() || null;
    } catch {
      return null;
    }
  };
  return {
    repo: repoId(repoDir).key,
    state,
    say: deliverSay(repoDir, env),
    will: [...WILL],
    still_yours: [...STILL_YOURS],
    price: await priceOf(repoDir, env),
    limit_say: state.limit_usd === null ? "not set" : `${state.limit_usd} USD, of which ${state.spent_usd} USD is spent`,
    journeys,
    host,
    changes: records.map((r) => ({ change: r.change, pr_url: r.pr_url, title: r.title, state: r.state, say: stateSay(r), waits: r.waits, run_id: r.run_id, trace_id: r.trace_id, steps: r.steps.map((s) => ({ ...s, can_undo: !s.undone && undoOf(r, s.n) !== null })) })),
    batches,
    taken_back: records.filter((r) => r.state === "taken_back").map((r) => ({ change: r.change, pr_url: r.pr_url, at: r.ended_at ?? r.opened_at, say: stateSay(r), revert_url: revertUrl(r.change) })),
    can: state.on ? ["off"] : ["on"],
  };
}
