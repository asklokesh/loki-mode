// One time target per organisation and the plain verdict on it after 30 days, against a baseline measured once when it was set. Nothing is turned on, off or changed by a verdict.
// New file: montrics.ts only reads what was recorded and no route owns a target a person sets.
import type { Context } from "hono";
import { durText, figure } from "../../../../../loki-ts/src/measures/compute.ts";
import { lastDays, type Period, type Scope } from "../../../../../loki-ts/src/measures/types.ts";
import type { View } from "../../db/company.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, tenancyOn, viewOf } from "../auth.ts";
import { factsOf } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import { shipRecords } from "./ship.ts";
import { goalsSeenBy } from "./work.ts";

const DAY_MS = 86_400_000, DAYS = 30;
const SPEEDS = ["time_to_delivered", "opened_to_live"] as const;
type Speed = (typeof SPEEDS)[number];
type Verdict = "none" | "too_early" | "met_held" | "met_worse" | "missed_held" | "missed_worse" | "not_measured";
type Measured = { ms: number | null; n: number; back: number; settled: number };
type Row = { speed: Speed; goal_ms: number; base_ms: number | null; base_n: number; base_back: number; base_settled: number; by: string; at: string };

export interface TargetView {
  set: boolean;
  speed: Speed;
  goal_ms: number | null;
  goal_text: string;
  base: Measured & { text: string };
  now: Measured & { text: string };
  day: number;
  days: 30;
  verdict: Verdict;
  say: string;
  by: string | null;
  at: string | null;
  can: { set: boolean };
}

const SAY_NONE = "No target is set.";
const sayTooEarly = (day: number, now: string, base: string): string => `Day ${day} of 30. So far: ${now}, against ${base} before.`;
const SAY_MET_HELD = "The time target is met and no more changes were taken back. Go wider: more repositories or more kinds of change.";
const SAY_MET_WORSE = "The time target is met but more changes were taken back. Add checks for what was missed before going wider.";
const SAY_MISSED_HELD = "The time target is not met and no more changes were taken back. Look again at the longest wait.";
const SAY_MISSED_WORSE = "The time target is not met and more changes were taken back. Go back to looking at each change yourself.";
const SAY_NOT_MEASURED = "There is not enough delivered work to say.";
const SAYS: Record<Exclude<Verdict, "none" | "too_early">, string> = { met_held: SAY_MET_HELD, met_worse: SAY_MET_WORSE, missed_held: SAY_MISSED_HELD, missed_worse: SAY_MISSED_WORSE, not_measured: SAY_NOT_MEASURED };

const textOf = (m: Measured): Measured & { text: string } => ({ ...m, text: `${durText(m.ms)}${m.settled ? `, ${m.back} of ${m.settled} taken back` : ""}` });
const EMPTY: Measured & { text: string } = { ms: null, n: 0, back: 0, settled: 0, text: "not measured" };

function verdictOf(day: number, goal: number, base: Measured, now: Measured): Exclude<Verdict, "none"> {
  if (day < DAYS) return "too_early";
  if (now.ms === null || base.ms === null) return "not_measured";
  const met = now.ms <= goal;
  // shares compared without a division
  const worse = base.settled === 0 ? now.back > 0 : now.back * base.settled > base.back * now.settled;
  if (met) return worse ? "met_worse" : "met_held";
  return worse ? "missed_worse" : "missed_held";
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = db.$client;
  const orgOfCaller = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const maySet = (): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin"));
  };
  const rowOf = (org: string): Row | null => sqlite.query('select speed, goal_ms, base_ms, base_n, base_back, base_settled, "by", at from targets where org_id = ?').get(org) as Row | null;

  /** The three numbers over one period, from the same facts and the same figure() as the Montrics page. They are of the organisation the row belongs to,
   *  for the owner too: a baseline of one organisation is never compared with the work of several. With organisations off there is one store. */
  const measure = (c: Context, org: string, speed: Speed, p: Period): Measured => {
    const a = currentActor();
    const held = !!a && a.kind !== "owner";
    const view: View | undefined = held ? (viewOf(a) ?? { orgs: [], repos: null }) : undefined;
    const scope: Scope = held || tenancyOn(process.env) ? { org } : {};
    const f = factsOf(db, view, undefined, goalsSeenBy(ctx, c), shipRecords);
    const fig = (id: Speed | "taken_back" | "standing_known") => figure(id, f, scope, p, () => "");
    const time = fig(speed);
    return { ms: time.value === null ? null : Math.round(time.value), n: time.n, back: fig("taken_back").n, settled: fig("standing_known").n };
  };

  const answer = (c: Context, org: string): TargetView => {
    const can = { set: maySet() };
    const r = rowOf(org);
    if (!r) return { set: false, speed: "time_to_delivered", goal_ms: null, goal_text: "not set", base: EMPTY, now: EMPTY, day: 0, days: DAYS, verdict: "none", say: SAY_NONE, by: null, at: null, can };
    const to = Date.now();
    const since = Date.parse(r.at);
    const day = Math.max(0, Math.floor((to - since) / DAY_MS));
    const base = textOf({ ms: r.base_ms, n: r.base_n, back: r.base_back, settled: r.base_settled });
    const now = textOf(measure(c, org, r.speed, { from: new Date(Math.max(since, to - DAYS * DAY_MS)).toISOString(), to: new Date(to).toISOString() }));
    const verdict = verdictOf(day, r.goal_ms, base, now);
    const say = verdict === "too_early" ? sayTooEarly(day, now.text, base.text) : SAYS[verdict];
    return { set: true, speed: r.speed, goal_ms: r.goal_ms, goal_text: durText(r.goal_ms), base, now, day, days: DAYS, verdict, say, by: r.by, at: r.at, can };
  };

  const record = (kind: "target.set" | "target.removed", org: string, result: "intent" | "ok" | "failed", detail?: string): void => void audit(db, { kind, target: org, result, detail, org: org || undefined });
  const refused = (c: Context): Response => c.json({ error: "Only a person who administers the organisation sets its target.", code: "not_allowed" }, 403);

  app.get("/v1/montrics/target", (c) => c.json(answer(c, orgOfCaller())));

  app.put("/v1/montrics/target", async (c) => {
    if (!maySet()) return refused(c);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "a JSON object is required", code: "bad_body" }, 400);
    const b = (await c.req.json().catch(() => null)) as { speed?: unknown; goal_ms?: unknown } | null;
    const speed = SPEEDS.find((s) => s === b?.speed);
    if (!speed) return c.json({ error: `speed must be one of ${SPEEDS.join(", ")}`, code: "bad_speed" }, 400);
    const goal = b?.goal_ms;
    if (typeof goal !== "number" || !Number.isSafeInteger(goal) || goal <= 0) return c.json({ error: "goal_ms must be a positive whole number", code: "bad_goal" }, 400);
    const org = orgOfCaller();
    const detail = `${speed} ${goal}`;
    record("target.set", org, "intent", detail);
    try {
      const base = measure(c, org, speed, lastDays(DAYS, Date.now()));
      sqlite.query('insert into targets (org_id, speed, goal_ms, base_ms, base_n, base_back, base_settled, "by", at) values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (org_id) do update set speed = excluded.speed, goal_ms = excluded.goal_ms, base_ms = excluded.base_ms, base_n = excluded.base_n, base_back = excluded.base_back, base_settled = excluded.base_settled, "by" = excluded."by", at = excluded.at')
        .run(org, speed, goal, base.ms, base.n, base.back, base.settled, actorLabel(), new Date().toISOString());
    } catch (e) {
      record("target.set", org, "failed", detail);
      throw e;
    }
    record("target.set", org, "ok", detail);
    return c.json(answer(c, org));
  });

  app.delete("/v1/montrics/target", (c) => {
    if (!maySet()) return refused(c);
    const org = orgOfCaller();
    record("target.removed", org, "intent");
    try {
      sqlite.query("delete from targets where org_id = ?").run(org);
    } catch (e) {
      record("target.removed", org, "failed");
      throw e;
    }
    record("target.removed", org, "ok");
    return c.json(answer(c, org));
  });
}
