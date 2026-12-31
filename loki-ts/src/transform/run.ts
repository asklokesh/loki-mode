// transform/run.ts: a whole transformation: inventory, slices, every slice's tests recorded from the old system, and only then, one slice at a
// time, the new code, its proof and its place on the branch. Each step is in the event log, so a stopped transformation goes on where it was.
import { usdText } from "../measures/compute.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { excludeLokiDir } from "../engine10/stages/intake.ts";
import { namesAndMore, quoteSafe } from "../engine10/hold_labels.ts";
import { labelWords } from "../engine10/output.ts";
import { runPrReady, runScannedPushPr } from "../engine10/stages/pr.ts";
import { maskOutbound } from "../util/redact.ts";
import { type Builder, buildSlice, landSlice, startBuilder } from "./build.ts";
import { oldRuntime, type Propose, readInputs, recordBehaviour, type Runtime, sealedTests, sealTests } from "./capture.ts";
import { assess, assessmentText } from "./assess.ts";
import { inventoryText, takeInventory } from "./inventory.ts";
import { prepareSlice, testsPath } from "./prepare.ts";
import { SessionFailed, sessionPropose } from "./propose.ts";
import type { CaseInput } from "./replay.ts";
import { type Neighbour, notRunAsProgram, type Proof, proveSlice, writeStatement } from "./prove.ts";
import { branchName, headCommit, makeTransformId, newestTransform, type Plan, readInventory, readPlan, readStatus, sha256, type SliceStatus, transformDir, TransformLog, transformEvents, type TransformStatus, treeDir } from "./record.ts";
import { cutSlices, newPath, planText, type Slice } from "./slices.ts";
import { commitOf, git, gitOk, openTree, repoProblem, withCheckout } from "./tree.ts";

export interface RunOptions {
  repoDir: string;
  to: string;
  resume: string | null;
  /** plan: read only. capture: also record the tests. build: everything. */
  until: "plan" | "capture" | "build";
  /** Only this slice (its id, or one of its files). */
  only: string | null;
  casesFile: string | null;
  budgetUsd: number | null;
  provider: string | null;
  pr: boolean;
}
/** The two steps that use a model, replaceable in tests. */
export interface Deps { build?: Builder; propose?: (slice: Slice, tree: string) => Propose | null; id?: string }

const say = (line: string): void => void process.stdout.write(`${line}\n`);
const problem = (line: string): void => void process.stderr.write(`loki modernize: ${line}\n`);

/** Dollars left under --budget; null when none was given. A step whose cost was not measured ends the budget: what is left is then not known. */
class Purse {
  private spent = 0;
  private steps = 0;
  private unknown = 0;
  private answered = 0;
  private note: ((usd: number | null) => void) | null = null;
  constructor(readonly limit: number | null) {}
  add(usd: number | null): void {
    this.steps++;
    if (usd === null) this.unknown++;
    else this.spent += usd;
    this.note?.(usd);
  }
  /** An unmeasured step a person has answered by giving the limit again: it blocks nothing, and it is still said to be unmeasured. */
  unmeasuredBefore(): void {
    this.steps++;
    this.answered++;
  }
  record(note: (usd: number | null) => void): void {
    this.note = note;
  }
  left(): number | null {
    return this.limit === null ? null : this.unknown > 0 ? 0 : Math.max(0, this.limit - this.spent);
  }
  text(): string | null {
    if (this.steps === 0) return null;
    return `Cost: $${this.spent.toFixed(2)} for ${this.steps} model step(s)${this.unknown + this.answered > 0 ? `, ${this.unknown + this.answered} of them not measured` : ""}`;
  }
  stop(): string | null {
    if (this.limit === null || this.left()! > 0) return null;
    return this.unknown > 0 ? "the last step's cost was not measured, so the budget cannot be kept" : `the budget of ${usdText(this.limit)} is used up`;
  }
}

/** The purse of one command: the limit is --budget, else the one recorded for this transformation, and what earlier commands spent counts. A limit given
 *  again starts from the measured dollars alone; a carried one does not guess what an unmeasured step cost. */
function purseFor(repoDir: string, id: string, given: number | null, log: TransformLog): Purse {
  const events = transformEvents(repoDir, id), at = events.findLastIndex((e) => e.type === "budget.set"), set = events[at]?.data["usd"];
  const purse = new Purse(given ?? (typeof set === "number" && set > 0 ? set : null));
  // an unmeasured step from before a person last gave the limit is one they have answered
  events.forEach((e, i) => { if (e.type === "step.cost") { const usd = e.data["usd"]; if (typeof usd === "number") purse.add(usd); else if (given === null && i > at) purse.add(null); else purse.unmeasuredBefore(); } });
  if (given !== null) log.append("budget.set", { usd: given });
  purse.record((usd) => void log.append("step.cost", { usd }));
  return purse;
}

const pick = (plan: Plan, only: string | null): Slice[] => (only === null ? plan.slices : plan.slices.filter((s) => s.id === only || s.files.includes(only)));

interface Work { o: RunOptions; id: string; to: string; plan: Plan; oldCommit: string; log: TransformLog; purse: Purse; deps: Deps }
const statusOf = (w: Work, slice: Slice): SliceStatus => readStatus(w.o.repoDir, w.id)!.slices.find((s) => s.slice === slice.id)!;

/** Reads the system at HEAD and cuts it. Nothing is built or changed. */
function begin(o: RunOptions, id: string): void {
  const commit = commitOf(o.repoDir, "HEAD")!;
  excludeLokiDir(o.repoDir);
  const log = new TransformLog(o.repoDir, id);
  log.append("transform.started", { to: o.to, old_commit: commit, branch: branchName(id) });
  withCheckout(o.repoDir, commit, (dir) => {
    const inventory = takeInventory(dir, commit);
    const write = (name: string, data: unknown): string => {
      const text = `${JSON.stringify(data, null, 2)}\n`;
      writeFileSync(join(transformDir(o.repoDir, id), name), text);
      return sha256(text);
    };
    log.append("inventory.recorded", { commit, sha256: write("inventory.json", inventory) });
    const plan = cutSlices(dir, inventory);
    log.append("slices.planned", { sha256: write("plan.json", plan), slices: plan.slices.map((s) => s.id), left: plan.left.length });
  });
}

const runtimeFor = (w: Work, dir: string, slice: Slice): Runtime | { why: string } =>
  slice.kind === "command" && slice.runner !== "python" ? { python: "python3", python2: false } : oldRuntime(w.o.repoDir, dir, slice.files);

/** Records why a slice stops here. With `tree`, the branch goes back to before this slice; a run's own branch keeps what it wrote. */
function hold(w: Work, slice: Slice, step: string, reasons: string[], tree: string | null = null): void {
  w.log.append("slice.held", { slice: slice.id, at_step: step, reasons });
  if (tree !== null) git(tree, ["reset", "-q", "--hard", headCommit(w.o.repoDir, w.id)!]);
  say(`${slice.id}: held at ${step}: ${reasons[0]}`);
  for (const r of reasons.slice(1)) say(`  ${r}`);
}

/** Records the tests of every slice that has none, from the old commit. Returns the reason it had to stop early, or null. */
async function capture(w: Work, slices: readonly Slice[]): Promise<string | null> {
  const casesText = w.o.casesFile === null ? "" : readFileSync(w.o.casesFile, "utf8");
  return withCheckout(w.o.repoDir, w.oldCommit, async (dir) => {
    for (const slice of slices) {
      if (statusOf(w, slice).captured) continue;
      const stop = w.purse.stop();
      if (stop) return stop;
      const runtime = runtimeFor(w, dir, slice);
      if ("why" in runtime) {
        hold(w, slice, "recording", [runtime.why]);
        continue;
      }
      const given: CaseInput[] = readInputs(slice, casesText, true);
      const chooser = sessionPropose({
        repoDir: w.o.repoDir, id: w.id, tree: dir, slice, provider: w.o.provider ?? "claude", remaining: () => w.purse.left(), spent: (usd) => w.purse.add(usd),
      });
      let asked = false;
      let failed: SessionFailed | null = null;
      const propose: Propose | null = w.deps.propose ? w.deps.propose(slice, dir) : chooser;
      const recording = await recordBehaviour({ tree: dir, slice, runtime, given, propose: propose && ((ask) => {
        asked = true;
        if (failed !== null || w.purse.stop()) return Promise.resolve([]);
        return propose(ask).catch((e: unknown) => {
          if (!(e instanceof SessionFailed)) throw e;
          failed = e;
          return [];
        });
      }) });
      if (recording.short_of.length > 0) {
        const session = failed as SessionFailed | null;
        hold(w, slice, "recording", [...(session ? [session.message] : []), ...recording.short_of, ...recording.dropped.slice(0, 5).map((d) => `not usable: ${d.input}: ${d.why}`)]);
        if (session?.everyone) return session.message;
        continue;
      }
      const inputsFrom = [...(given.length ? ["a person's case file"] : []), ...(asked ? ["a session that saw only the old code and wrote no code"] : [])].join(" and ");
      const c = sealTests({ repoDir: w.o.repoDir, id: w.id, slice, log: w.log, tree: dir, oldCommit: w.oldCommit, recording, runtime, inputsFrom });
      say(`${slice.id}: ${c.tests} tests recorded from the old code (${c.runtime}${c.branch_pct === null ? "" : `, ${c.branch_pct}% of its branches`}), sha256 ${c.sha256.slice(0, 12)}`);
    }
    return null;
  });
}

/** The commit with the switch and the tests, made now when the branch does not hold it yet. Null when the old code fails its own tests there. */
function prepared(w: Work, tree: string | null, slice: Slice): string | null {
  let s = statusOf(w, slice);
  if (s.prepared && tree !== null && s.prepared === headCommit(w.o.repoDir, w.id) && !gitOk(tree, ["cat-file", "-e", `${s.prepared}:${testsPath(slice)}/test_behaviour.py`])) {
    hold(w, slice, "the switch", ["an earlier Loki prepared this part without a test file: its commit is made again"], tree);
    s = statusOf(w, slice);
  }
  if (s.prepared || tree === null) return s.prepared;
  const r = prepareSlice({ repoDir: w.o.repoDir, tree, slice, captured: s.captured!, tests: sealedTests(w.id, s.captured!) });
  if ("why" in r) {
    hold(w, slice, "the switch", r.why);
    return null;
  }
  w.log.append("slice.prepared", { slice: slice.id, commit: r.commit, old_side_equal: s.captured!.tests });
  return r.commit;
}

function check(w: Work, slice: Slice, preparedAt: string, commit: string): Proof {
  const captured = statusOf(w, slice).captured!;
  const others = readStatus(w.o.repoDir, w.id)!.slices.flatMap((s): Neighbour[] => {
    const own = s.captured;
    if (own === null || s.slice === slice.id) return [];
    return [{ slice: w.plan.slices.find((x) => x.id === s.slice)!, captured: own, tests: () => sealedTests(w.id, own), prepared: s.prepared, proven: s.proven?.commit ?? null }];
  });
  return proveSlice({
    repoDir: w.o.repoDir, slices: w.plan.slices, slice, captured, tests: sealedTests(w.id, captured), prepared: preparedAt, head: headCommit(w.o.repoDir, w.id)!, commit, others,
  });
}

/** The worktree with the branch checked out where Loki left it, or null (and the reason is said) when it holds changes Loki did not make.
 *  `recover`: a run that was stopped can leave the worktree on its own branch. Only the command that starts the runs may take it back from there. */
function landingTree(w: Work, recover: boolean): string | null {
  const tree = openTree(w.o.repoDir, w.id, w.oldCommit);
  const changed = git(tree, ["status", "--porcelain", "--untracked-files=no"]) !== "";
  if (!changed && recover) git(tree, ["checkout", "-q", branchName(w.id)]);
  if (!changed && commitOf(tree, "HEAD") === headCommit(w.o.repoDir, w.id)) return tree;
  problem(recover || changed ? `${tree} holds changes Loki did not make: move them to a branch of their own first` : `a run is at work in ${tree}, or was stopped there: wait for it, or go on with --resume ${w.id}`);
  return null;
}

/** One slice: its commit with the tests, runs that write the new code until it is equal or an attempt gets no closer, and the landing. Returns why the whole transformation must stop, or null. */
async function buildOne(w: Work, tree: string, slice: Slice): Promise<string | null> {
  const last = statusOf(w, slice).held;
  const at = prepared(w, tree, slice);
  if (at === null) return null;
  const captured = statusOf(w, slice).captured!;
  let held = last?.at_step === "proof" ? last.reasons : [];
  for (let differing = Infinity; ;) {
    const stop = w.purse.stop();
    if (stop) {
      hold(w, slice, "build", [stop], tree);
      return stop;
    }
    const left = w.purse.left();
    const flags = [...(w.o.provider ? ["--provider", w.o.provider] : []), ...(left === null ? [] : ["--max-cost", String(left)])];
    say(`${slice.id}: a run writes the new code`);
    const b = await buildSlice({ repoDir: w.o.repoDir, tree, branch: branchName(w.id), id: w.id, slice, to: w.to, captured, held, flags, build: w.deps.build ?? startBuilder });
    w.purse.add(b.usd);
    w.log.append("slice.built", { slice: slice.id, run_id: b.runId, verdict: b.verdict, commit: b.commit, cost_usd: b.usd });
    if (b.commit === null) {
      hold(w, slice, "build", [`the run ended ${labelWords(b.verdict ?? "with no result")} and left no new code`], tree);
      return null;
    }
    const proof = check(w, slice, at, b.commit);
    if (proof.equal && b.verdict === "VERIFIED" && b.runId && b.receiptSha) {
      landSlice(tree, b.runId, b.commit);
      const statement = writeStatement({ repoDir: w.o.repoDir, slice, captured, prepared: at, id: w.id, to: w.to, proof, run: { id: b.runId, receipt_sha256: b.receiptSha } });
      w.log.append("slice.proven", { slice: slice.id, commit: b.commit, compared: proof.compared, statement, sha256: sha256(readFileSync(statement)) });
      say(`${slice.id}: proven equal: ${proof.compared} of ${proof.compared} recorded tests, old code deleted (loki verify ${statement})`);
      if (captured.program_runs === 0) say(`  not known: ${notRunAsProgram(slice)}`);
      return null;
    }
    if (proof.equal) {
      hold(w, slice, "build", [`all ${proof.compared} recorded tests are equal, but the run that wrote the code ${b.verdict === "VERIFIED" ? "left no receipt" : `ended ${labelWords(b.verdict ?? "with no result")}, not VERIFIED`} (its branch: loki/${b.runId})`], tree);
      return null;
    }
    const now = proof.compared === 0 ? Infinity : proof.compared - proof.new_equal;
    if (now >= differing || now === Infinity) {
      hold(w, slice, "proof", [...proof.reasons, `the last attempt is on branch loki/${b.runId}`], tree);
      return null;
    }
    differing = now;
    held = proof.reasons;
    say(`${slice.id}: not equal yet, sent back: ${proof.reasons[0]}`);
  }
}

/** What the signed statement of each proven slice says was not compared, by slice. A statement that cannot be read says so in its place. */
function notCompared(slices: readonly SliceStatus[]): Record<string, string[]> {
  return Object.fromEntries(slices.flatMap((s) => {
    if (s.proven === null) return [];
    try {
      const list = (JSON.parse(readFileSync(s.proven.statement, "utf8")) as { not_compared?: unknown }).not_compared;
      if (Array.isArray(list)) return [[s.slice, list.map(String)]];
    } catch { /* said below */ }
    return [[s.slice, ["not known: its signed statement could not be read"]]];
  }));
}

/** What the pull request leaves for a person: the parts of the old system no slice holds, each with its reason, and what no recorded test compared. */
function leftText(left: Plan["left"], uncompared: Readonly<Record<string, readonly string[]>>): string[] {
  const why = new Map<string, string[]>();
  for (const l of left) why.set(l.why, [...(why.get(l.why) ?? []), ...l.files]);
  const names = Object.keys(uncompared), lines = [...new Set(Object.values(uncompared).flat())];
  const files = [...why.values()].reduce((n, f) => n + f.length, 0);
  return [
    ...(files > 0 ? [`**Not moved:** ${files} code file(s) are in no slice and stay as they are.`, ...[...why].map(([w, f]) => quoteSafe(`- ${namesAndMore(f, 10)}: ${w}`)), ""] : []),
    ...(lines.length > 0 ? ["**Not compared**, so look at these yourself before you switch a slice over:", ...lines.map((l) => {
      const of = names.filter((n) => uncompared[n]!.includes(l));
      return quoteSafe(`- ${l}${of.length === names.length ? "" : ` (${of.join(", ")})`}`);
    }), ""] : []),
  ];
}

/** Masked as a whole (#741): a reason can quote what the old system or a test printed. */
export function pullRequestText(status: Pick<TransformStatus, "to" | "old_commit" | "slices">, id: string, left: Plan["left"] = [], uncompared: Readonly<Record<string, readonly string[]>> = {}): string {
  const proven = status.slices.filter((s) => s.step === "proven");
  return maskOutbound([
    `Moves ${proven.length} of ${status.slices.length} slices to ${status.to}. The old code stays and still runs until a slice is switched over.`, "",
    "| Slice | Result | Tests recorded from the old code |", "| --- | --- | --- |",
    ...status.slices.map((s) => `| ${s.slice} | ${s.step === "proven" ? "proven equal" : `not proven: ${s.held?.reasons[0] ?? s.step}`.replace(/\|/g, "\\|") } | ${s.captured?.tests ?? 0} |`), "",
    ...leftText(left, uncompared),
    `Old system: ${status.old_commit}. Transformation: ${id}.`,
  ].join("\n"));
}

/** One pull request for the branch: a draft while any slice is not proven. */
async function publish(w: Work): Promise<void> {
  const status = readStatus(w.o.repoDir, w.id)!;
  const proven = status.slices.filter((s) => s.step === "proven");
  if (!w.o.pr || proven.length === 0) return;
  let origin = "";
  try {
    origin = git(w.o.repoDir, ["config", "--get", "remote.origin.url"]);
  } catch {
    say(`No origin to open a pull request on. The work is on branch ${status.branch}.`);
    return;
  }
  const body = join(transformDir(w.o.repoDir, w.id), "pull-request.md");
  writeFileSync(body, pullRequestText(status, w.id, w.plan.left, notCompared(status.slices)));
  const r = await runScannedPushPr({
    repoDir: treeDir(w.o.repoDir, w.id), branch: status.branch, title: `Move ${proven.length} slice(s) to ${status.to}`.slice(0, 120), bodyFile: body, draft: proven.length < status.slices.length, pinnedOrigin: origin, scanBase: status.old_commit,
  });
  if (!r.ok) {
    problem(`no pull request: ${r.reason}`);
    return;
  }
  if (r.existing) { // opened by an earlier start: its text and draft state follow the slices
    const ready = runPrReady({ repoDir: treeDir(w.o.repoDir, w.id), branch: status.branch, bodyFile: body, url: r.url, pinnedOrigin: origin, keepDraft: proven.length < status.slices.length });
    if (!ready.ok) problem(`the text of ${r.url} was not updated: ${ready.reason}`);
  }
  w.log.append("transform.published", { url: r.url });
  say(`Pull request: ${r.url}`);
}

export function statusText(repoDir: string, id: string): string {
  const st = readStatus(repoDir, id)!;
  const lines = [`${id}: to ${st.to}, from commit ${st.old_commit.slice(0, 12)}, branch ${st.branch}${st.pr ? `, ${st.pr}` : ""}`];
  for (const s of st.slices) {
    const tests = s.captured ? `${s.captured.tests} tests recorded` : "no tests recorded";
    const result = s.step === "proven" ? "proven equal" : s.held ? `held at ${s.held.at_step}: ${s.held.reasons[0]}` : s.step;
    const where = Object.entries(s.targets).map(([t, c]) => `${t} runs the ${c.side} code since ${c.at}`);
    lines.push(`  ${s.slice}: ${result} (${tests})${where.length ? `; ${where.join("; ")}` : "; the old code runs everywhere"}`);
  }
  return lines.join("\n");
}

/** Exit code: 0 when every chosen slice got as far as it was asked to, 1 when one did not, 2 when nothing could start. */
export async function runTransform(o: RunOptions, deps: Deps = {}): Promise<number> {
  const bad = repoProblem(o.repoDir);
  if (bad) {
    problem(bad);
    return 2;
  }
  const id = o.resume ?? deps.id ?? makeTransformId();
  if (o.resume === null) {
    const last = newestTransform(o.repoDir);
    const before = last === null ? null : readStatus(o.repoDir, last);
    if (before?.slices.some((s) => s.step !== "planned") && before.slices.some((s) => s.step !== "proven")) {
      say(`${before.id} (to ${before.to}) is not finished. To go on with it instead: loki modernize ${o.repoDir} --resume ${before.id}. This starts a new one.`);
    }
    mkdirSync(transformDir(o.repoDir, id), { recursive: true });
    begin(o, id);
  }
  const status = readStatus(o.repoDir, id);
  if (!status) {
    problem(`there is no transformation ${id} here`);
    return 2;
  }
  const plan = readPlan(o.repoDir, id);
  say(o.resume === null ? inventoryText(readInventory(o.repoDir, id)) : `Going on with ${id}, to ${status.to}`);
  if (o.resume === null) say(assessmentText(assess(readInventory(o.repoDir, id))));
  say(planText(plan));
  if (o.until === "plan") {
    say(plan.slices.length === 0
      ? `Nothing was run or changed. Nothing here can be moved, so there is nothing to go on with. Read it with: loki modernize ${o.repoDir} --assess. To change it: loki start "<change>"`
      : `Nothing was run or changed. Go on with: loki modernize ${o.repoDir} --to ${JSON.stringify(status.to)} --resume ${id}`);
    return 0;
  }
  const slices = pick(plan, o.only);
  if (slices.length === 0) {
    problem(o.only === null ? "there is nothing here Loki can move yet: no public Python function and no program it can run and switch" : `no slice is or holds ${o.only}`);
    return 1;
  }
  const log = new TransformLog(o.repoDir, id), purse = purseFor(o.repoDir, id, o.budgetUsd, log);
  const w: Work = { o, id, to: status.to, plan, oldCommit: status.old_commit, log, purse, deps };
  if (o.until === "build") say(`Each slice takes one or more runs of loki start. ${purse.limit === null ? "No spend limit is set; --budget USD sets one." : `They stop at ${usdText(purse.limit)}${o.budgetUsd === null ? ", the limit set before, counting what was spent under it (--budget USD sets another)" : ""}.`}`);
  if (slices.some((s) => !statusOf(w, s).captured)) say("The old code now runs on this machine to record it. It does what it always did: keep live databases and services out of its reach.");
  let stopped = await capture(w, slices);
  if (o.until === "build" && stopped === null) {
    const tree = landingTree(w, true);
    if (tree === null) return 2;
    for (const slice of slices) {
      if (stopped !== null || !statusOf(w, slice).captured || statusOf(w, slice).proven) continue;
      stopped = await buildOne(w, tree, slice);
    }
    await publish(w);
  }
  if (stopped !== null) problem(stopped);
  say(statusText(o.repoDir, id));
  const cost = w.purse.text();
  if (cost !== null) say(cost);
  const reached = (s: Slice): boolean => (o.until === "capture" ? statusOf(w, s).captured !== null : statusOf(w, s).proven !== null);
  if (slices.every(reached)) return 0;
  say(`Go on with: loki modernize ${o.repoDir} --resume ${id}`);
  for (const s of slices) {
    const now = statusOf(w, s);
    if (now.held && now.captured && !now.proven) say(`Check new code written by hand for ${s.id}, run in ${o.repoDir}: loki modernize prove ${s.id} --from <ref> --id ${id}`);
  }
  return 1;
}

/** Checks one slice's new code wherever it was written, without landing it. A person's own code can be proven equal; only code a verified run wrote gets a statement and a cut-over. */
export function checkSlice(repoDir: string, id: string, name: string, from: string | null): number {
  const status = readStatus(repoDir, id)!;
  const plan = readPlan(repoDir, id);
  const slice = pick(plan, name)[0];
  if (!slice) {
    problem(`there is no slice ${name}: ${plan.slices.map((s) => s.id).join(", ")}`);
    return 2;
  }
  const o: RunOptions = { repoDir, to: status.to, resume: id, until: "build", only: name, casesFile: null, budgetUsd: null, provider: null, pr: false };
  const w: Work = { o, id, to: status.to, plan, oldCommit: status.old_commit, log: new TransformLog(repoDir, id), purse: new Purse(null), deps: {} };
  if (!statusOf(w, slice).captured) {
    problem(`${slice.id} has no recorded tests yet`);
    return 1;
  }
  const fresh = statusOf(w, slice).prepared === null;
  const tree = fresh ? landingTree(w, false) : null;
  if (fresh && tree === null) return 2;
  const at = prepared(w, tree, slice);
  if (at === null) return 1;
  if (fresh) say(`${slice.id}: branch ${status.branch} now holds the recorded tests and the switch (${at.slice(0, 12)}). Write ${slice.switched.map((f) => newPath(slice, f)).join(", ")} on a branch made from it.`);
  const commit = commitOf(repoDir, from ?? `refs/heads/${status.branch}`);
  if (commit === null) {
    problem(`${from} is not a commit here`);
    return 2;
  }
  const proof = check(w, slice, at, commit);
  if (proof.equal) {
    say(`${slice.id} at ${commit.slice(0, 12)}: proven equal: ${proof.compared} of ${proof.compared} recorded tests, old code deleted.${statusOf(w, slice).proven ? "" : " No run of Loki built it, so it has no signed statement and no cut-over."}`);
    return 0;
  }
  say(`${slice.id} at ${commit.slice(0, 12)}: not proven equal`);
  for (const r of proof.reasons) say(`  ${r}`);
  for (const r of proof.kept_back.slice(0, 5)) say(`  held out, shown only here: ${r}`);
  return 1;
}
