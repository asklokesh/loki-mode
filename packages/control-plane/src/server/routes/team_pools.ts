// A team's shared monthly budget: one pool, one owner. New file: no route owns a team's shared budget. db/caps.ts holds work to it.
import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { privateReport } from "../../../../../loki-ts/src/ship/ledger.ts";
import { repeatedName } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { regionalCapacity } from "./queue.ts";
import { previewTeam, teamProposal, teamSpent } from "../../db/caps.ts";
import { retireTeam } from "../../db/prune.ts";
import { meterPeriod } from "../../db/usage.ts";
import { actorLabel } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import { browserEnded, currentActor } from "../auth.ts";
import { tokenScopesNow, viewNow } from "../../db/tenancy.ts";
import type { RouteCtx } from "./index.ts";

const dollars = (micros: number): number => Math.round(micros / 10_000) / 100;

// Only the Hub operator can choose the private input. A request supplies no
// hold facts or file names. Re-read each time so replacing the file takes effect.
function evidenceInventory(): unknown {
  const file = process.env.LOKI_CONTROL_EVIDENCE_HOLDS;
  if (!file) return undefined;
  try {
    if (!isAbsolute(file) || realpathSync(file) !== file) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(privateReport(file, 1 << 20));
    return repeatedName(text) === null ? JSON.parse(text) : null;
  } catch { return null; }
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  const maySet = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 503 = 400) => c.json({ error, code }, status);
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite), at = new Date(), month = meterPeriod("month", at.getTime())!.since.slice(0, 7);
    const list = sqlite.query("select id, name from teams where org_id = ? order by name, id").all(org) as { id: string; name: string }[];
    const count = (table: "team_members" | "team_repos", team: string): number => Number((sqlite.query(`select count(*) as n from ${table} where org_id = ? and team_id = ?`).get(org, team) as { n: number }).n);
    const teams = list.map((t) => {
      const pool = sqlite.query("select usd, owner from team_pools where org_id = ? and team = ?").get(org, t.id) as { usd: number; owner: string } | null;
      const repos = sqlite.query("select repo from team_repos where org_id = ? and team_id = ?").all(org, t.id) as { repo: string }[];
      const actor = currentActor(), allowed = actor?.kind !== "owner" ? actor?.repos : null;
      const visible = repos.map(r => r.repo.toLowerCase()).filter(repo => allowed?.includes(repo) ?? true);
      const spend = teamSpent(db, org, t.id, at);
      // spent_usd is the known part only; with unpriced_runs above 0 it is a floor, and a pool limit stops new work (db/caps.ts teamFacts)
      return { team: t.id, name: t.name, spent_usd: dollars(spend.micros), unpriced_runs: spend.unpriced, pool_usd: pool ? dollars(Number(pool.usd)) : null, owner: pool?.owner ?? null, people: count("team_members", t.id), repos: repos.length,
        ...(ctx.queue ? { regional_capacity: regionalCapacity(sqlite, org, visible, at) } : {}) };
    });
    const set = teams.filter((t) => t.pool_usd !== null).length;
    const say = teams.length === 0 ? "No teams yet." : set === 0 ? "No team has a shared budget yet." : `${set} of ${teams.length} team${teams.length === 1 ? "" : "s"} ${set === 1 ? "has" : "have"} a shared budget.`;
    return { org, teams, month, say, can: { set: maySet() } };
  };
  /** Written down first, then done, then written down again with how it ended. */
  const written = (kind: string, team: string, org: string, extra: Record<string, unknown>, write: () => void): void => {
    const detail = JSON.stringify({ by: actorLabel(), ...extra, trace_id: traceOfAct(null, `${kind}:${team}:${Date.now()}`) });
    const row = (result: "intent" | "ok" | "failed") => audit(db, { kind, target: team, result, detail, org: org || undefined });
    row("intent");
    try {
      write();
    } catch (e) {
      row("failed");
      throw e;
    }
    row("ok");
  };
  // Optional `expected` {usd, owner}: what the caller read. Checked under the write lock, so a budget changed since is not overwritten.
  class Changed extends Error {}
  const budgetOf = (sqlite: Database, org: string, team: string): { usd: number | null; owner: string | null } => {
    const p = sqlite.query("select usd, owner from team_pools where org_id = ? and team = ?").get(org, team) as { usd: number; owner: string } | null;
    return { usd: p ? dollars(Number(p.usd)) : null, owner: p?.owner ?? null };
  };
  const guarded = (sqlite: Database, org: string, team: string, expected: unknown, write: () => void) => (): void => {
    if (expected === undefined) return write();
    sqlite.transaction(() => {
      const e = (expected ?? {}) as { usd?: unknown; owner?: unknown }, now = budgetOf(sqlite, org, team);
      if (e.usd !== now.usd || e.owner !== now.owner) throw new Changed();
      write();
    }).immediate();
  };
  const changed = (c: Context, sqlite: Database, org: string, team: string) =>
    c.json({ error: "This team budget changed since you read it, so nothing was saved.", code: "changed", current: budgetOf(sqlite, org, team) }, 409);
  const teamOf = (sqlite: Database, org: string, id: string): { name: string } | null => sqlite.query("select name from teams where org_id = ? and id = ?").get(org, id) as { name: string } | null;

  app.get("/v1/teams/pools", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep team budgets.", "no_store", 503);
    if (c.req.query("preview") === undefined) return c.json(answer(sqlite));
    const actor = currentActor();
    if (!ctx.tenancy || !actor || actor.kind === "service" ||
        (actor.kind !== "owner" && (!actor.scopes.includes("org:admin") || actor.repos !== null)))
      return c.json({ error: "Organisation administrator required" }, 403);
    const org = orgOfCaller(sqlite);
    const { team, usd, days } = c.req.query();
    const amount = Number(usd), age = Number(days);
    if (!org || !team || !/^\d+(\.\d{1,6})?$/.test(usd ?? "") || amount <= 0 || amount > 1e9 ||
        !/^\d+$/.test(days ?? "") || age < 1 || age > 36500)
      return c.json({ error: "Invalid team, monthly budget or retention days" }, 400);
    const inventory = evidenceInventory();
    const preview = sqlite.transaction(() => previewTeam(db, org, team, amount, age, new Date(), inventory))();
    return preview ? c.json({ preview }) : c.json({ error: "Unknown team" }, 404);
  });
  app.put("/v1/teams/pools", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep team budgets.", "no_store", 503);
    if (!person()) return bad(c, "A person sets a team's budget; an agent cannot.", "person_only", 403);
    let b: Record<string, unknown> | null = null;
    if ((c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      try {
        const v: unknown = JSON.parse(await c.req.text());
        if (v && typeof v === "object" && !Array.isArray(v)) b = v as Record<string, unknown>;
      } catch { b = null; }
    }
    if (!b || Array.isArray(b)) return bad(c, "A JSON object is required.");
    const org = orgOfCaller(sqlite), team = typeof b["team"] === "string" ? b["team"].trim() : "", usd = b["usd"], who = typeof b["owner"] === "string" ? b["owner"].trim().toLowerCase() : "";
    const found = teamOf(sqlite, org, team);
    if (!found) return bad(c, "There is no such team.", "not_found", 404);
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > 1e9) return bad(c, "The budget must be an amount of dollars above zero.");
    const owner = sqlite.query("select u.id as id from memberships m join users u on u.id = m.user_id where m.org_id = ? and (lower(u.id) = ? or lower(u.email) = ?) order by case when lower(u.id) = ? then 0 else 1 end limit 1").get(org, who, who, who) as { id: string } | null;
    if (!owner) return bad(c, "The owner must be a member of your organisation.", "not_member");
    const micros = Math.round(usd * 1e6);
    if (micros < 1) return bad(c, "The budget must be at least one micro-dollar.");
    const setPool = () => {
      sqlite.query("insert into team_pools (org_id, team, usd, owner, by, at) values (?, ?, ?, ?, ?, ?) on conflict(org_id, team) do update set usd = excluded.usd, owner = excluded.owner, by = excluded.by, at = excluded.at")
        .run(org, team, micros, owner.id, actorLabel(), new Date().toISOString());
    };
    // The existing cap-only request cannot activate retention. The explicit
    // action requires another current, complete reading under the write lock.
    if ("days" in b || "preview_sha256" in b || "apply_retention" in b) {
      const actor = currentActor(), days = b.days, pin = b.preview_sha256;
      if (!ctx.tenancy || !actor || actor.kind === "service" ||
          (actor.kind !== "owner" && (!actor.scopes.includes("org:admin") || actor.repos !== null)))
        return bad(c, "Organisation administrator required", "admin_required", 403);
      if (b.apply_retention !== true || typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 36500 ||
          typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin) || usd !== micros / 1e6 ||
          Object.keys(b).some(k => !["team", "owner", "usd", "days", "preview_sha256", "apply_retention"].includes(k)))
        return bad(c, "Supply the exact reviewed team budget, days and preview digest.");
      try {
        const applied = sqlite.transaction(() => {
          const now = new Date();
          if (orgOfCaller(sqlite) !== org || browserEnded(db, actor)) return null;
          if (actor.kind !== "owner") {
            const view = viewNow(db, actor.tokenId, now);
            if (!view || view.orgs[0] !== org || view.repos !== null ||
                !tokenScopesNow(db, actor.tokenId, now)?.includes("org:admin") ||
                !sqlite.query("select 1 from api_tokens where id = ? and user_id = ? and org_id = ?").get(actor.tokenId, actor.userId, org))
              return null;
          }
          const inventory = evidenceInventory();
          const proposal = teamProposal(db, org, team, usd, days, now, inventory);
          if (!proposal?.retirement || proposal.preview.preview_sha256 !== pin ||
              !sqlite.query("select 1 from memberships where org_id = ? and user_id = ?").get(org, owner.id)) return null;
          const counts = retireTeam(sqlite, proposal.retirement);
          if (!("hold_expires_at" in proposal.preview) || Date.parse(String(proposal.preview.hold_expires_at)) <= Date.now() ||
              JSON.stringify(evidenceInventory()) !== JSON.stringify(inventory)) throw new Error("Evidence changed");
          setPool();
          for (const repo of proposal.preview.repos) {
            if (!sqlite.query("select 1 from actions where org_id = ? and kind = 'retention.team_repo' and lower(target) = ?").get(org, repo.toLowerCase()))
              recordAction(sqlite, { kind: "retention.team_repo", target: repo, org, result: "ok", detail: JSON.stringify({ team }) });
          }
          recordAction(sqlite, { kind: "retention.team_applied", target: team, org, result: "ok",
            detail: JSON.stringify({ days, usd, owner: owner.id, preview_sha256: pin, counts }) });
          return counts;
        }).immediate();
        if (!applied) return c.json({ error: "Team policy or evidence changed. Preview the current scope again.", code: "preview_changed" }, 409);
        return c.json({ ...answer(sqlite), applied, say: "The reviewed team budget and retention action were applied." });
      } catch {
        return c.json({ error: "The team policy could not be applied safely. Check for shared evidence and review the preview.", code: "retention_held" }, 409);
      }
    }
    try {
      written("team.pool_set", team, org, { usd, owner: owner.id }, guarded(sqlite, org, team, b["expected"], setPool));
    } catch (e) {
      if (e instanceof Changed) return changed(c, sqlite, org, team);
      throw e;
    }
    return c.json({ ...answer(sqlite), say: `The team ${found.name} shares $${(micros / 1e6).toFixed(2)} a month, owned by ${owner.id}.` });
  });

  app.delete("/v1/teams/pools", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep team budgets.", "no_store", 503);
    if (!person()) return bad(c, "A person removes a team's budget; an agent cannot.", "person_only", 403);
    const org = orgOfCaller(sqlite), team = c.req.query("team") ?? "", found = teamOf(sqlite, org, team);
    if (!found || !sqlite.query("select 1 as x from team_pools where org_id = ? and team = ?").get(org, team)) return bad(c, "There is no budget for that team.", "not_found", 404);
    const sent = (await c.req.json().catch(() => null)) as { expected?: unknown } | null;
    try {
      written("team.pool_remove", team, org, {}, guarded(sqlite, org, team, sent?.expected, () => {
        sqlite.query("delete from team_pools where org_id = ? and team = ?").run(org, team);
      }));
    } catch (e) {
      if (e instanceof Changed) return changed(c, sqlite, org, team);
      throw e;
    }
    return c.json({ ...answer(sqlite), say: `The team ${found.name} has no shared budget any more.` });
  });
}
