// 13.2.0 grants: what a person has allowed a goal's runs to do alone, for a while, in named places. Raw SQL on the `grants` table (drizzle 0030).
// Give and take-back are for a person only: a run token, an agent credential or a service token (kind "service") never makes, widens or renews one.
import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { GRANT_ACTION_RE, covers, neverGranted, type Act, type Grant, type GrantAnswer } from "../../../../../loki-ts/src/util/grants.ts";
import { currentActor } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import type { RouteCtx } from "./index.ts";

interface Row { id: string; org_id: string | null; goal: string; actions: string; repos: string; targets: string; until: string; limit_count: number; limit_usd: number | null; used_count: number; used_usd: number; given_by: string; given_at: string; taken_back_at: string | null; taken_back_by: string | null }
const list = (s: string): string[] => { try { const v = JSON.parse(s) as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
const toGrant = (r: Row): Grant => ({ id: r.id, org_id: r.org_id, goal: r.goal, actions: list(r.actions), repos: list(r.repos), targets: list(r.targets), until: r.until, limit: r.limit_count, limit_usd: r.limit_usd, used: r.used_count, used_usd: r.used_usd, given_by: r.given_by, given_at: r.given_at, taken_back_at: r.taken_back_at, taken_back_by: r.taken_back_by });
const strings = (v: unknown, max: number): string[] | null => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200) ? (v as string[]) : null;
const DAY = 86_400_000;

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite!;
  /** The organisation every query is held to: a scoped actor's own; the owner's, the owner organisation (null when there is none). */
  const orgOf = (): string | null => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId || null;
    return (sqlite.query("select id o from orgs where owner = 1").get() as { o: string } | null)?.o ?? null;
  };
  const personOnly = (c: Context, what: string): Response | null => {
    const a = currentActor();
    if (a && (a.kind === "owner" || a.kind === "user")) return null;
    audit(ctx.db, { kind: `grant.${what}`, target: "-", result: "refused", detail: "person_only" });
    return c.json({ error: "only a person can do this; a run, an agent or a service cannot", code: "person_only" }, 403);
  };
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    const b: unknown = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") ? await c.req.json().catch(() => null) : null;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  };
  const mine = (id: string): Row | null => sqlite.query("select * from grants where id = ? and (org_id is ? or org_id = ?)").get(id, orgOf(), orgOf()) as Row | null;

  ctx.app.get("/v1/grants", (c) => {
    const goal = (c.req.query("goal") ?? "").trim().slice(0, 200), org = orgOf();
    const rows = (goal ? sqlite.query("select * from grants where goal = ? and (org_id is ? or org_id = ?) order by given_at desc, rowid desc").all(goal, org, org) : sqlite.query("select * from grants where (org_id is ? or org_id = ?) order by given_at desc, rowid desc").all(org, org)) as Row[];
    return c.json({ grants: rows.map(toGrant) });
  });

  ctx.app.post("/v1/grants", async (c) => {
    const no = personOnly(c, "give"); if (no) return no;
    const b = await body(c); if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const actions = strings(b["actions"], 20), repos = strings(b["repos"], 50), targets = strings(b["targets"] ?? [], 50);
    const goal = typeof b["goal"] === "string" ? b["goal"].trim() : "", until = typeof b["until"] === "string" ? Date.parse(b["until"]) : NaN;
    const limit = Number(b["limit"]), usd = b["limit_usd"] === undefined || b["limit_usd"] === null ? null : Number(b["limit_usd"]);
    const bad = (m: string) => c.json({ error: m, code: "refused" }, 400);
    if (!goal || goal.length > 200) return bad("goal is required");
    if (!actions || actions.length === 0) return bad("actions must be a list of at least one action");
    if (!repos || repos.length === 0 || repos.some((r) => r.includes("*"))) return bad("repos must name each repository; a wildcard is never allowed");
    if (!targets) return bad("targets must be a list of names");
    for (const x of actions) {
      if (!GRANT_ACTION_RE.test(x)) return bad(`the action ${x.slice(0, 60)} is not one a grant can cover`);
      const n = neverGranted({ action: x }); if (n) return bad(n);
    }
    for (const t of targets) { const n = neverGranted({ action: "pr.open", environment: t }); if (n) return bad(`target ${t.slice(0, 60)}: ${n}`); }
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now) return bad("until must be a time in the future");
    if (until > now + 90 * DAY) return bad("until must be within 90 days");
    if (!Number.isInteger(limit) || limit < 1) return bad("limit must be at least 1");
    if (usd !== null && (!Number.isFinite(usd) || usd < 0)) return bad("limit_usd must be a number of dollars, 0 or more");
    const id = `gr_${randomUUID().replace(/-/g, "").slice(0, 16)}`, a = currentActor();
    sqlite.query("insert into grants (id, org_id, goal, actions, repos, targets, until, limit_count, limit_usd, used_count, used_usd, given_by, given_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)")
      .run(id, orgOf(), goal, JSON.stringify(actions), JSON.stringify(repos), JSON.stringify(targets), new Date(until).toISOString(), limit, usd, a?.label ?? "unknown", new Date(now).toISOString());
    audit(ctx.db, { kind: "grant.give", target: id, result: "ok", detail: `goal ${goal}; ${actions.join(", ")}; ${repos.join(", ")}; until ${new Date(until).toISOString()}; ${limit} uses` });
    return c.json({ ok: true, grant: toGrant(mine(id)!) });
  });

  ctx.app.post("/v1/grants/check", async (c) => {
    const b = await body(c); if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const str = (k: string): string => (typeof b[k] === "string" ? (b[k] as string).slice(0, 300) : "");
    const act: Act = { goal: str("goal"), action: str("action"), repo: str("repo"), target: str("target") || null, environment: str("environment") || null, usd: typeof b["usd"] === "number" && Number.isFinite(b["usd"]) && b["usd"] > 0 ? b["usd"] : 0, run: str("run") || undefined, agent: str("agent") || undefined };
    const refuse = (why: string): Response => c.json({ allowed: false, why, ask: `Loki wants to ${act.action || "do something"} for goal ${act.goal || "(none)"} and may not: ${why}. Give a grant with loki control grants give, or do it yourself.` } satisfies GrantAnswer);
    if (!act.goal || !act.action || !act.repo) return refuse("the request did not name a goal, an action and a repository");
    const never = neverGranted(act); if (never) return refuse(never);
    const org = orgOf(), now = new Date();
    // one immediate transaction: the use is counted and the audit row written together, so two runs cannot both take the last use
    const answer = sqlite.transaction((): GrantAnswer => {
      const rows = sqlite.query("select * from grants where goal = ? and (org_id is ? or org_id = ?) order by given_at, rowid").all(act.goal, org, org) as Row[];
      let why = "no grant for this goal";
      for (const r of rows) {
        const no = covers(toGrant(r), act, now);
        if (no) { why = `the grant ${r.id} does not cover it: ${no}`; continue; }
        sqlite.query("update grants set used_count = used_count + 1, used_usd = used_usd + ? where id = ?").run(act.usd ?? 0, r.id);
        recordAction(sqlite, { kind: "grant.used", target: r.id, result: "ok", detail: `${act.action}; ${act.repo}; run ${act.run ?? "-"}; agent ${act.agent ?? "-"}` });
        return { allowed: true, grant: r.id };
      }
      return { allowed: false, why, ask: `Loki wants to ${act.action} on ${act.repo} for goal ${act.goal} and may not: ${why}. Give a grant with loki control grants give, or do it yourself.` };
    }).immediate();
    return c.json(answer);
  });

  ctx.app.post("/v1/grants/:id/take-back", (c) => {
    const no = personOnly(c, "take-back"); if (no) return no;
    const id = c.req.param("id"), r = mine(id);
    if (!r) return c.json({ error: "no such grant", code: "not_found" }, 404);
    if (r.taken_back_at) return c.json({ ok: true, grant: toGrant(r) });
    sqlite.query("update grants set taken_back_at = ?, taken_back_by = ? where id = ?").run(new Date().toISOString(), currentActor()?.label ?? "unknown", id);
    audit(ctx.db, { kind: "grant.take-back", target: id, result: "ok", detail: `goal ${r.goal}` });
    return c.json({ ok: true, grant: toGrant(mine(id)!) });
  });
}
