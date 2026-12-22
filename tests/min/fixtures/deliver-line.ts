// Drives the delivery line (loki-ts/src/ship/deliver.ts) with fake deps; run by tests/min/delivery.sh. New file: no fixture drives the line.
// Hermetic: no host, no deploy target, no model. Prints "PASS <case>: expected .. got .." or "FAIL ..".
// Usage: HOME=<tmp>/home bun deliver-line.ts <repo root> <tmp dir>
import { join } from "node:path";

const [ROOT] = process.argv.slice(2) as [string];
const line = await import(join(ROOT, "loki-ts/src/ship/deliver.ts"));

const ok = <T>(value: T) => ({ ok: true as const, value });
const unsure = { ok: false as const, reason: "The host did not answer clearly.", retryable: false, unsure: true as const };

function world() {
  const w = {
    on: true, offAfter: Infinity, asked: 0, limit: null as number | null, spent: 0, now: Date.parse("2026-01-01T00:00:00Z"),
    look: { state: "open", head: "aaa", merge_commit: null as string | null, merged_by: null as string | null, checks: "green", behind: false, open_remarks: 0, armed: false },
    unreadable: false, live: true, may: true, yes: null as string | null, die: false, acts: [] as string[], saved: null as any,
    deps: null as any,
  };
  const act = (name: string) => {
    w.acts.push(name);
    if (w.die) throw new Error("killed");
  };
  w.deps = {
    now: () => new Date(w.now),
    state: () => ({ on: w.on && w.asked++ < w.offAfter, targets: ["web"], until: null, limit_usd: w.limit, spent_usd: w.spent }),
    save: (r: any) => { w.saved = structuredClone(r); },
    emit: () => {},
    mergeTurn: () => true,
    look: async () => (w.unreadable ? unsure : ok({ ...w.look })),
    rules: async () => ok({ requires_status: true, auto_merge: true, say: "" }),
    answer: async () => { act("answer"); const behind = w.look.behind; w.look = { ...w.look, head: "bbb", behind: false, checks: "green" }; if (behind) w.acts.push("updated"); return ok({ head: "bbb", usd: 1, left: 0 }); },
    sealed: async () => ok({ verified: true, why: null }),
    journeys: async (at: string) => ok({ may: at === "live" ? w.live : w.may, reasons: ["No journey is confirmed for this repository, so a person merges every change."] }),
    mergeAnswer: async () => { act("post_answer"); return ok({ may: w.may, category: "fix", reasons: w.may ? [] : ["No journey is confirmed for this repository, so a person merges every change."] }); },
    arm: async () => { act("arm"); w.look.armed = true; return ok(undefined); },
    disarm: async () => { act("disarm"); w.look.armed = false; return ok(undefined); },
    deploy: async (environment: string) => { act(`deploy_${environment}`); return ok({ end: "accepted", say: "" }); },
    yes: () => ok(w.yes === null ? null : { by: w.yes }),
    takeBack: async () => { act("take_back"); w.live = true; return ok({ say: "" }); },
    revert: async () => { act("revert"); return ok({ pr_url: "https://example.test/pr/2" }); },
    takeKindBack: async () => { act("take_kind_back"); return ok(undefined); },
    pause: () => { act("pause"); return ok(undefined); },
    spent: (usd: number) => { w.spent += usd; },
    tell: async () => {},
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
  w.look.checks = "red";
  const r = await line.step(fresh(), w.deps);
  row("a red check is answered", ["answering", ["answer"]], [r.state, w.acts]);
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
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.die = true;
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
  row("a reached money limit starts no run and still takes back", [[], ["take_back"]], [before, w.acts]);
}
{
  const w = world();
  let r = await watched(w);
  w.live = false;
  w.acts.length = 0;
  r = await walk(w, r, "taken_back");
  row("a journey breaking live takes back in order", ["taken_back", ["take_back", "revert", "take_kind_back", "pause"]], [r.state, w.acts]);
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
