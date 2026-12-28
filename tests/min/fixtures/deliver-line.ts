// Drives the delivery line (loki-ts/src/ship/deliver.ts) with fake deps; run by tests/min/delivery.sh. New file: no fixture drives the line.
// Hermetic: no host, no deploy target, no model. Prints "PASS <case>: expected .. got .." or "FAIL ..".
// Usage: HOME=<tmp>/home bun deliver-line.ts <repo root> <tmp dir>
import { join } from "node:path";

const [ROOT] = process.argv.slice(2) as [string];
const line = await import(join(ROOT, "loki-ts/src/ship/deliver.ts"));

const ok = <T>(value: T) => ({ ok: true as const, value });
const unsure = { ok: false as const, reason: "The host did not answer clearly.", retryable: false, unsure: true as const };

const refused = { ok: false as const, reason: "The host refused.", retryable: false };

function world() {
  const w = {
    on: true, offAfter: Infinity, asked: 0, limit: null as number | null, spent: 0, now: Date.parse("2026-01-01T00:00:00Z"),
    look: { state: "open", head: "aaa" as string | null, merge_commit: null as string | null, merged_by: null as string | null, checks: "green", behind: false, open_remarks: 0, armed: false },
    unreadable: false, live: true, may: true, yes: null as string | null, die: false as boolean | string, unmeasured: false, there: null as boolean | null, newest: true, open: null as string | null, told: [] as string[], cut: null as string | null, acts: [] as string[], saved: null as any,
    deps: null as any,
  };
  const act = (name: string) => {
    w.acts.push(name);
    if (w.die === true || w.die === name) throw new Error("killed");
  };
  w.deps = {
    now: () => new Date(w.now),
    state: () => ({ on: w.on && w.asked++ < w.offAfter, targets: ["web"], until: null, limit_usd: w.limit, spent_usd: w.spent, unmeasured: w.unmeasured }),
    save: (r: any) => { w.saved = structuredClone(r); },
    emit: () => {},
    mergeTurn: () => true,
    newest: () => w.newest,
    look: async () => (w.unreadable ? unsure : ok({ ...w.look })),
    rules: async () => ok({ requires_status: true, auto_merge: true, say: "" }),
    answer: async () => { act("answer"); const behind = w.look.behind; w.look = { ...w.look, head: "bbb", behind: false, checks: "green" }; if (behind) w.acts.push("updated"); return ok({ head: "bbb", usd: 1, left: 0 }); },
    sealed: async () => ok({ verified: true, why: null }),
    journeys: async (at: string) => ok({ may: at === "live" ? w.live : w.may, reasons: ["No journey is confirmed for this repository, so a person merges every change."] }),
    mergeAnswer: async () => { act("post_answer"); return ok({ may: w.may, category: "fix", reasons: w.may ? [] : ["No journey is confirmed for this repository, so a person merges every change."] }); },
    arm: async () => { act("arm"); w.look.armed = true; return w.cut === "arm" ? unsure : ok(undefined); },
    disarm: async () => { act("disarm"); if (w.cut === "disarm") return refused; w.look.armed = false; return ok(undefined); },
    deploy: async (environment: string) => { act(`deploy_${environment}`); return ok({ end: "accepted", say: "" }); },
    yes: () => ok(w.yes === null ? null : { by: w.yes }),
    takeBack: async () => { act("take_back"); if (w.cut === "take_back") return refused; w.live = true; return ok({ say: "" }); },
    revert: async () => { act("revert"); return ok({ pr_url: "https://example.test/pr/2" }); },
    reverted: async () => (w.unreadable ? unsure : ok(w.open === null ? null : { pr_url: w.open })),
    takeKindBack: async () => { act("take_kind_back"); return ok(undefined); },
    pause: () => { act("pause"); return ok(undefined); },
    there: () => w.there,
    spent: (usd: number | null) => {
      w.spent += usd ?? 0;
      w.unmeasured ||= usd === null;
    },
    tell: async (_r: any, sentence: string) => void w.told.push(sentence),
  };
  return w;
}

const fresh = () => line.newRecord({ repo: "o/n", change: "1", pr_url: "https://example.test/pr/1", branch: "loki/x", base: "main", title: "A change", head: "aaa", run_id: null, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: ["web"], now: new Date("2026-01-01T00:00:00Z") });
async function walk(w: ReturnType<typeof world>, r: any, until: string, n = 20): Promise<any> {
  for (let i = 0; i < n && r.state !== until; i++) r = await line.step(r, w.deps);
  return r;
}
const merge = (w: ReturnType<typeof world>) => { w.look = { ...w.look, state: "merged", merge_commit: "ccc", armed: false }; };
async function armed(w: ReturnType<typeof world>) { return walk(w, fresh(), "armed"); }
async function watched(w: ReturnType<typeof world>) {
  let r = await armed(w);
  merge(w);
  w.yes = "Ana";
  return walk(w, r, "watching");
}
/** A take-back that had begun: the build is out of one of two places, and the rest is still to do. */
async function begun(w: ReturnType<typeof world>) {
  const r = await watched(w);
  r.targets = ["api", "web"];
  r.done.push("deploy_production:api:ccc", "take_back:production:api:ccc");
  w.live = false;
  w.acts.length = 0;
  return r;
}
function row(name: string, expected: unknown, got: unknown): void {
  const e = JSON.stringify(expected), g = JSON.stringify(got);
  console.log(`${e === g ? "PASS" : "FAIL"} ${name}: expected ${e} got ${g}`);
}

{
  const w = world();
  const r = await watched(w);
  row("happy path to live", ["watching", true, 1], [r.state, r.live_at !== null, line.actsByPerson(r)]);
}
{
  const w = world();
  const r = await watched(w);
  w.now = Date.parse(r.watch_until) + 60_000;
  const unknown = await line.step(r, w.deps);
  w.there = true;
  const seen = await line.step(unknown, w.deps);
  row("the end of a watch needs an observed build", ["watching", true, "stayed"], [unknown.state, !!unknown.waits, seen.state]);
}
for (const method of ["look", "rules"]) {
  const w = world();
  const r = await armed(w);
  w.deps[method] = async () => { throw new Error("unreadable"); };
  const after = await line.step(r, w.deps).catch(() => r);
  row("an exception reading " + method + " also disarms", ["answered", null, false], [after.state, after.armed_head, w.look.armed]);
}
{
  const w = world();
  const absent = { ok: false, unsupported: true, retryable: false, reason: "web has no staging." };
  w.deps.deploy = async (env: string) => env === "preview" ? ok({ end: "accepted" }) : absent;
  w.deps.yes = () => ({ ...absent, reason: "web has no production." });
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "stopped");
  row("a preview alone claims neither staging nor production", ["stopped", null, false], [r.state, r.live_at, r.steps.some((s: any) => s.undo === "take_back_staging" || /is running on staging|is live|went live/.test(s.say))]);
}
{
  const w = world();
  w.deps.yes = () => ({ ok: false, unsupported: true, retryable: false, reason: "web has no production." });
  const r = await watched(w);
  row("a staging-only change is watched as staging", ["watching", null, true], [r.state, r.live_at, /staging/.test(line.stateSay(r))]);
}
{
  const w = world();
  let r = await watched(w);
  w.there = false;
  r = await line.step(r, w.deps);
  row("a rollback outside delivery ends the watch", ["stopped", true], [r.state, line.stateSay(r).includes("no longer")]);
}
{
  const w = world();
  let r = await armed(w);
  w.look = { ...w.look, state: "merged", merge_commit: null, armed: false };
  w.acts.length = 0;
  r = await walk(w, r, "watching");
  row("a merge whose commit cannot be read holds and builds nothing", [null, "The merged commit could not be read.", []], [r.merge_commit, r.waits, w.acts]);
  merge(w);
  w.look.merged_by = "the account that armed it";
  w.yes = "Ana";
  r = await walk(w, r, "watching");
  row("and goes on at the next pass once the host says the commit, naming nobody for a merge Loki armed", ["watching", "ccc", null], [r.state, r.merge_commit, r.merged_by]);
}
{
  const w = world();
  w.look.checks = "red";
  const r = await line.step(fresh(), w.deps);
  row("a red check is answered", ["answering", ["answer"]], [r.state, w.acts]);
}
for (const gate of ["head", "look", "rules", "status", "disabled"]) {
  const w = world();
  let r = await armed(w);
  if (gate === "head") w.look.head = null;
  if (gate === "look") w.unreadable = true;
  if (gate === "rules") w.deps.rules = async () => unsure;
  if (gate === "status" || gate === "disabled") w.deps.rules = async () => ok({ requires_status: gate !== "status", auto_merge: gate !== "disabled", say: "The rule changed." });
  r = await line.step(r, w.deps);
  row(`losing ${gate} after arming disarms without waiting for the host to merge`, [null, false, "disarm"], [r.armed_head, w.look.armed, w.acts.at(-1)]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.look.head = null;
  r = await walk(w, r, "armed", 4);
  row("an unreadable head cannot reuse the last tip", [false, false], [w.look.armed, w.acts.includes("arm")]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.checks = "red";
  r = await line.step(r, w.deps);
  w.look.checks = "green";
  w.deps.journeys = async () => ok({ may: false, reasons: ["A journey failed."] });
  r = await walk(w, r, "waiting_for_merge", 8);
  row("a failed journey replaces an earlier yes for this same head", ["waiting_for_merge", false, false], [r.state, w.look.armed, r.done.includes(line.mayKey(r))]);
}
{
  const w = world();
  w.cut = "arm";
  let r = await walk(w, fresh(), "armed", 3);
  w.look.head = "changed";
  r = await line.step(r, w.deps);
  row("a cut arm that lands on a moved branch is disarmed immediately", ["opened", null, false], [r.state, r.armed_head, w.look.armed]);
}
{
  const w = world();
  w.look.checks = "red";
  let tried = true;
  w.deps.answer = async () => { w.acts.push("answer"); return ok({ head: null, usd: 1, left: 1, unfinished: { tried } }); };
  let r = fresh();
  for (let i = 0; i < 8; i++) r = await line.step(r, w.deps);
  row("an answer that never finishes is tried three times, its cost counts and it says so twice", [3, 3, 3, 2, true], [w.acts.length, r.spent_usd, w.spent, new Set(w.told).size, /tried 3 times/.test(r.waits ?? "")]);
  w.look.head = "ddd";
  for (let i = 0; i < 6; i++) r = await line.step(r, w.deps);
  row("a new head is answered again, three times at most", 6, w.acts.length);
  w.look.head = "eee";
  tried = false;
  for (let i = 0; i < 5; i++) r = await line.step(r, w.deps);
  row("a run that a person stopped, or that never started, is no failed try", [11, false], [w.acts.length, /tried 3 times/.test(r.waits ?? "")]);
}
{
  const w = world();
  w.look.behind = true;
  const r = await walk(w, fresh(), "answered");
  row("a branch behind is updated before the answer", ["answered", ["answer", "updated", "post_answer"]], [r.state, w.acts]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.head = "ddd";
  r = await line.step(r, w.deps);
  row("a head that moved after arming disarms", ["opened", null, "disarm"], [r.state, r.armed_head, w.acts.at(-1)]);
}
{
  const w = world();
  w.may = false;
  const r = await walk(w, fresh(), "waiting_for_merge");
  row("no confirmed journey means not armed", ["waiting_for_merge", false], [r.state, w.acts.includes("arm")]);
  row("waiting for a merge does not repeat the reason said one step before", true, r.steps.at(-1).say !== r.steps.at(-2).say);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.die = "arm";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  r = await line.step(w.saved, w.deps);
  row("a kill between intent and act does not act twice", [1, "answered"], [w.acts.filter((a) => a === "arm").length, r.state]);
}
{
  const w = world();
  w.unreadable = true;
  const r = await line.step(fresh(), w.deps);
  row("an unreadable signal holds", ["opened", "The host did not answer clearly.", 0], [r.state, r.waits, w.acts.length]);
}
{
  const w = world();
  w.limit = 0;
  w.look.checks = "red";
  await line.step(fresh(), w.deps);
  const before = [...w.acts];
  w.look.checks = "green";
  const r = await watched(w);
  w.live = false;
  w.acts.length = 0;
  await line.step(r, w.deps);
  row("a reached money limit starts no run, and what is live is still watched", [[], [], 1], [before, w.acts, w.told.filter((t) => t.startsWith(line.LIVE_FAILS)).length]);
}
{
  const w = world();
  let r = await begun(w);
  r = await walk(w, r, "taken_back");
  row("a take-back that had begun goes on in order", ["taken_back", ["take_back", "revert", "take_kind_back", "pause"]], [r.state, w.acts]);
  const says: string[] = r.steps.slice(-4).map((x: any) => x.say);
  row("each act of a take-back has its own sentence", [4, true, true], [new Set(says).size, says[0]!.includes("took the build back from production of web"), says.at(-1)!.includes("delivery of this repository is paused")]);
}
{
  const w = world();
  const r = await walk(w, fresh(), "answered");
  w.acts.length = 0;
  w.asked = 0;
  w.offAfter = 1;
  await line.step(r, w.deps);
  row("delivery read as off before an act means no act", [], w.acts);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "live");
  row("production is never reached without a yes", ["waiting_for_yes", false], [r.state, w.acts.includes("deploy_production")]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.cut = "arm"; // the answer to the arm is lost, and the merge is armed
  r = await line.step(r, w.deps);
  w.on = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  const held = [line.ended(r), line.mayBeArmed(r)];
  w.cut = null;
  r = await line.step(r, w.deps);
  row("off never leaves a merge armed, also one whose arm was cut off", [[false, true], "stopped", false], [held, r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  w.on = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  row("off after the host merged stops and keeps the revert", ["stopped", "ccc", true], [r.state, r.merge_commit, r.steps.some((s: any) => line.undoOf(r, s.n) === "revert")]);
}
{
  const w = world();
  const r = await walk(w, fresh(), "answered");
  w.deps.arm = async () => { w.acts.push("arm"); w.look.armed = true; w.on = false; return ok(undefined); };
  const after = await line.step(r, w.deps);
  row("turned off while the host arms disarms at once", ["stopped", false], [after.state, w.look.armed]);
}
for (const [what, change] of [["a remark", { open_remarks: 1 }], ["a red check", { checks: "red" }], ["another base", { base: "other" }]] as const) {
  const w = world();
  let r = await armed(w);
  Object.assign(w.look, change);
  r = await line.step(r, w.deps);
  row(`${what} after arming disarms`, ["opened", false], [r.state, w.look.armed]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.look.checks = "pending";
  r = await line.step(r, w.deps);
  row("nothing is armed while checks run", ["answered", false], [r.state, w.acts.includes("arm")]);
  w.deps.mergeTurn = () => false;
  w.look.checks = "green";
  r = await line.step(r, w.deps);
  const waited = r.state;
  w.deps.mergeTurn = () => true;
  r = await line.step(r, w.deps);
  row("a change that waited its turn is armed later", ["answered", "armed"], [waited, r.state]);
}
{
  const w = world();
  w.deps.sealed = async () => ok({ verified: false, why: "Not verified." });
  let r = await walk(w, fresh(), "up_to_date");
  r = await line.step(r, w.deps);
  const held = r.state;
  w.look.head = "ddd";
  r = await line.step(r, w.deps);
  row("a build that is not verified holds, and its next commit is seen", ["up_to_date", "opened", "ddd"], [held, r.state, r.head]);
}
{
  const w = world();
  let r = await begun(w);
  w.cut = "take_back";
  r = await walk(w, r, "stopped");
  row("a take-back the target refuses still reaches the pause, and says so", [["take_back", "revert", "take_kind_back", "pause"], true], [w.acts, String(r.waits).includes("could not take all of this change back")]);
}
{
  const w = world();
  const firsts: unknown[] = [];
  const real = w.deps.journeys;
  w.deps.journeys = async (at: string, first?: boolean) => (at === "live" && firsts.push(first === true), real(at));
  let r = await watched(w);
  r = await line.step(r, w.deps);
  row("only the look before a production deploy may find the place empty", ["watching", true, false], [r.state, firsts[0], firsts.at(-1)]);
}
{
  const w = world();
  let r = fresh();
  r.targets = [];
  r = await walk(w, r, "armed");
  merge(w);
  r = await walk(w, r, "stopped");
  row("no target stops after the merge", ["stopped", false], [r.state, w.acts.some((a) => a.startsWith("deploy"))]);
}
{
  const w = world();
  w.limit = 5;
  w.look.checks = "red";
  w.deps.answer = async () => { w.acts.push("answer"); w.look.head = `h${w.acts.length}`; return ok({ head: w.look.head, usd: null, left: 1 }); };
  let r = await line.step(fresh(), w.deps);
  r = await line.step(r, w.deps);
  row("a cost nobody measured starts no second run under a limit", [1, true], [w.acts.length, String(r.waits).includes("could not be measured")]);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "merged");
  w.die = true;
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  const unknown = await line.step(w.saved, w.deps);
  w.there = true;
  r = await line.step(unknown, w.deps);
  row("a deploy that was cut off is recorded from the signed record, never repeated", ["merged", "preview", 1], [unknown.state, r.state, w.acts.filter((a) => a === "deploy_preview").length]);
}
// a kind that was taken back, and an answer that cannot be read
{
  const w = world();
  let r = await armed(w);
  w.may = false;
  w.acts.length = 0;
  r = await line.step(r, w.deps);
  row("a kind taken back while a merge is armed disarms at the next look", ["waiting_for_merge", null, false, true], [r.state, r.armed_head, w.look.armed, w.acts.includes("post_answer")]);
  w.may = true;
  r = await line.step(r, w.deps);
  row("and it is not armed again by itself", ["waiting_for_merge", false], [r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  w.deps.mergeAnswer = async () => { throw new Error("no answer"); };
  r = await line.step(r, w.deps);
  row("a merge answer that cannot be read disarms", ["answered", null, false], [r.state, r.armed_head, w.look.armed]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.may = false;
  r = await line.step(r, w.deps);
  row("a kind taken back between the answer and the arm is not armed", ["waiting_for_merge", false], [r.state, w.acts.includes("arm")]);
}
{
  const w = world();
  let r = await armed(w);
  w.may = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  const held = [r.state, w.look.armed];
  w.cut = null;
  r = await line.step(r, w.deps);
  row("a disarm the host refused is asked for again", [["armed", true], "waiting_for_merge", false], [held, r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.armed = false;
  w.acts.length = 0;
  r = await line.step(r, w.deps);
  row("a merge a person disarmed on the host is said, and holds no other change up", ["waiting_for_merge", null, true, false], [r.state, r.armed_head, line.stateSay(r).includes("disarmed on the code host"), line.mayBeArmed(r)]);
  w.look.checks = "red"; // the same commit goes round again
  w.deps.answer = async () => { w.look.checks = "green"; return ok({ head: "aaa", usd: 0, left: 0 }); };
  r = await line.step(r, w.deps);
  r = await walk(w, r, "waiting_for_merge");
  row("and that commit is never armed again by Loki", ["waiting_for_merge", "aaa", false], [r.state, r.head, w.acts.includes("arm")]);
}
// two changes are live and a journey breaks: nothing says which one made it, or whether a build a person put there did
{
  const w = world();
  w.deps.journeys = async (at: string) => ok({ may: at === "live" ? w.live : w.may, reasons: ["On web, where build ccc is live, this fails: A visitor is greeted."] });
  let r = await watched(w), older = structuredClone(r);
  w.live = false;
  w.acts.length = 0;
  w.told.length = 0;
  r = await line.step(r, w.deps);
  r = await line.step(r, w.deps);
  w.newest = false;
  older = await line.step(older, w.deps);
  row("a journey that breaks on what is live takes nothing back", [[], "watching", "watching"], [w.acts, r.state, older.state]);
  row("it is said once, with the build, the journey and one press", [1, true, true], [w.told.length, w.told[0]?.includes("build ccc is live, this fails: A visitor is greeted"), w.told[0]?.includes(`loki deliver undo 1 ${line.liveFails(r)?.step} --by NAME`)]);
  row("the press it names takes production back", "take_back_production", line.undoOf(r, line.liveFails(r)?.step ?? 0));
  row("only the change that went live last asks", [true, null], [line.liveFails(r)?.at !== undefined, line.liveFails(older)]);
  w.live = true;
  r = await line.step(r, w.deps);
  row("and it goes away when the journey passes again", ["watching", null], [r.state, r.waits]);
}
// a process that died between the intent and the act of a take-back that had begun
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  r = await line.step(w.saved, w.deps);
  row("a take-back that was cut off and shows neither holds", ["watching", "take_back", ["take_back"], true], [r.state, r.intent?.act, w.acts, r.waits.includes("its end is not known: take back")]);
  w.there = true;
  r = await line.step(r, w.deps);
  row("a take-back that did not happen is done by the next pass", [["take_back", "take_back"], null], [w.acts, r.intent]);
  r = await walk(w, r, "taken_back");
  row("and the rest follows", ["take_back", "take_back", "revert", "take_kind_back", "pause"], w.acts);
}
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = false;
  r = await line.step(w.saved, w.deps);
  row("a take-back that did happen is recorded and not repeated", [["take_back"], true, true], [w.acts, r.done.includes("take_back:production:web:ccc"), r.steps.at(-1).ok]);
}
for (const open of [null, "https://example.test/pr/2"]) {
  const w = world();
  let r = await line.step(await begun(w), w.deps);
  w.acts.length = 0;
  w.die = "revert";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.unreadable = true;
  r = await line.step(w.saved, w.deps);
  const held = [r.intent?.act, w.acts.length];
  w.unreadable = false;
  w.open = open;
  r = await line.step(r, w.deps);
  row(open ? "a revert the host has is recorded and not repeated" : "a revert the host does not have is done by the next pass", [["revert", 1], open ? 1 : 2, true, true], [held, w.acts.length, r.done.includes("revert:ccc"), r.steps.at(-1).ok]);
}
{
  const w = world();
  let r = await watched(w);
  w.live = false;
  w.there = true;
  w.acts.length = 0;
  r.intent = { key: "take_back:production:web:ccc", act: "take_back", at: "2026-01-01T00:00:00Z" }; // by an older Loki, by itself
  r = await line.step(r, w.deps);
  row("a take-back an older Loki was about to start by itself is asked of a person", [[], "watching", true], [w.acts, r.state, line.liveFails(r) !== null]);
}
row("an answered change says only what Loki read: a review that only comments is not counted", "No check fails and no review asks for changes.", line.stateSay({ state: "answered", waits: null }));
{
  const w = world();
  w.deps.takeBack = async () => ok({ say: "This change is not in production of web any more, so nothing was moved.", moved: false });
  const r = await walk(w, await begun(w), "taken_back");
  const said: string[] = r.steps.map((x: any) => x.say);
  row("a take-back that moved nothing does not say it took the build back", [false, true], [said.some((x) => x.includes("took the build back")), said.includes("A journey fails on what is live. This change is not in production of web any more, so nothing was moved.")]);
}
{
  const w = world();
  let r = await armed(w);
  const real = w.deps.mergeAnswer;
  w.deps.mergeAnswer = async () => { throw new Error("no answer"); };
  r = await line.step(r, w.deps);
  w.deps.mergeAnswer = real;
  r = await walk(w, r, "armed");
  row("one merge answer that cannot be read disarms only until the next look reads a yes", ["armed", true], [r.state, w.look.armed]);
}
// delivery turned off after an act was cut off: the end is read and told, nothing is done
for (const there of [true, null]) {
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "waiting_for_yes");
  w.yes = "Ana";
  w.die = "deploy_production";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = there;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  const once = w.acts.filter((a) => a === "deploy_production").length;
  if (there) row("off after a production deploy that happened keeps its undo", ["stopped", null, "take_back_production", true, true, 1], [r.state, r.intent, line.undoOf(r, line.pressable(r) ?? 0), r.done.includes("deploy_production:web:ccc"), String(r.waits).includes("To take this change back: loki deliver undo 1 "), once]);
  else row("off after a production deploy that cannot be read says its end is not known", ["stopped", "deploy_production", `Delivery is off for this repository. ${line.endUnknown("deploy_production")}`, 1], [r.state, r.intent?.act, r.waits, once]);
}
for (const onFirst of [false, true]) {
  const w = world();
  w.look.checks = "red";
  let unmeasured = 0;
  const real = w.deps.spent;
  w.deps.spent = (usd: number | null) => {
    if (usd === null) unmeasured++;
    real(usd);
  };
  w.die = "answer";
  await line.step(fresh(), w.deps).catch(() => {});
  w.die = false;
  let r = w.saved;
  if (onFirst) r = await line.step(r, w.deps);
  w.on = false;
  r = await line.step(r, w.deps);
  r = await line.step(r, w.deps);
  row(`a lost answer then off writes one money line${onFirst ? ", also after a pass with delivery on" : ""}`, [1, "stopped"], [unmeasured, r.state]);
}
{
  const w = world();
  let r = await begun(w);
  w.cut = "take_back";
  r = await walk(w, r, "stopped");
  row("a refused take-back is never told as taken back and keeps its undo", ["stopped", false, true, ["take_back", "revert", "take_kind_back", "pause"], true], [r.state, line.deliveredFact(r).taken_back, line.pressable(r) !== null, w.acts, String(r.waits).startsWith(line.NOT_ALL_BACK)]);
}
for (const cut of ["take_back", null]) {
  const w = world();
  let r = await begun(w);
  w.cut = cut;
  for (let i = 0; i < 10 && !w.acts.includes("take_kind_back"); i++) r = await line.step(r, w.deps);
  w.die = "pause";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  row(cut ? "off after a cut pause keeps a refused take-back stopped" : "off after a cut pause ends a whole take-back as taken back", cut ? ["stopped", false] : ["taken_back", true], [r.state, line.deliveredFact(r).taken_back]);
}
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = false;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  row("off after a take-back that happened records it and says it did not finish", ["stopped", true, true, ["take_back"]], [r.state, r.done.includes("take_back:production:web:ccc"), String(r.waits).includes("did not finish"), w.acts]);
}
