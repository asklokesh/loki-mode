// Trust of a run (13.3.0): a person marks a run not trusted, and what it made is withdrawn from every later run. New file: no route owns a run's trust.
// The Hub keeps the state (run_trust) and the audit row; when the run's repository is on this machine, the local ledger (loki-ts util/provenance.ts)
// withdraws what the run made and answers which runs used any of it. An agent's credential reads and nothing else, so it can never get here.
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { distrustRun, standingOf } from "../../../../../loki-ts/src/util/provenance.ts";
import { and, eq } from "drizzle-orm";
import { runs } from "../../db/schema.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { recordAction } from "../audit.ts";
import { runInOrg } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { runFolderOf } from "../repos.ts";
import { sameOrigin } from "./session_control.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export interface RunTrust { state: "trusted" | "not_trusted"; why: string | null; by: string | null; at: string | null }
export interface DistrustAnswer extends RunTrust { withdrawn: string[]; used_by: string[]; local: boolean }

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql: Database = ctx.sqlite ?? (db as unknown as { $client: Database }).$client;
  const ids = (c: Context): { source: string; run: string } | null => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    return ID.test(source) && ID.test(run) && !source.includes("..") && !run.includes("..") ? { source, run } : null;
  };
  const heldOut = (c: Context, r: { source: string; run: string }, write: boolean): Response | null => {
    const a = currentActor();
    if (a && a.kind !== "owner" && !runInOrg(db, r.source, r.run, a, write)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    return null;
  };
  const runOf = (r: { source: string; run: string }) => db.select({ org: runs.orgId }).from(runs)
    .where(and(eq(runs.sourceId, r.source), eq(runs.runId, r.run))).get();
  const missing = (c: Context): Response => c.json({ error: "run not found", code: "run_not_found" }, 404);
  const trustOf = (r: { source: string; run: string }): RunTrust => {
    const row = sql.query("select state, why, marked_by, marked_at from run_trust where source_id = ? and run_id = ?").get(r.source, r.run) as { state: string; why: string | null; marked_by: string; marked_at: string } | null;
    return row && row.state === "not_trusted" ? { state: "not_trusted", why: row.why, by: row.marked_by, at: row.marked_at } : { state: "trusted", why: null, by: null, at: null };
  };

  app.get("/v1/runs/:source/:run/trust", (c) => {
    const r = ids(c);
    if (!r) return c.json({ error: "bad run id", code: "bad_id" }, 400);
    const out = heldOut(c, r, false);
    if (out) return out;
    if (!runOf(r)) return missing(c);
    return c.json(trustOf(r));
  });

  app.post("/v1/runs/:source/:run/distrust", async (c) => {
    const r = ids(c);
    if (!r) return c.json({ error: "bad run id", code: "bad_id" }, 400);
    const a = currentActor();
    if (!a || a.kind === "service") return c.json({ error: "only a person can mark a run as not trusted", code: "person_only" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json", code: "bad_content_type" }, 400);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    const out = heldOut(c, r, true);
    if (out) return out;
    let body: Record<string, unknown> = {};
    try { const v = await c.req.json() as unknown; if (v && typeof v === "object" && !Array.isArray(v)) body = v as Record<string, unknown>; } catch { /* no body: no reason */ }
    const why = typeof body["why"] === "string" ? body["why"].replace(/\s+/g, " ").trim().slice(0, 500) : "";
    if (!why) return c.json({ error: "say why the run is not trusted", code: "why_required" }, 400);
    const at = new Date().toISOString(), by = actorLabel();
    const stillAllowed = heldOut(c, r, true);
    if (stillAllowed) return stillAllowed;
    const row = runOf(r);
    if (!row) return missing(c);
    const org = row.org ?? (a.kind === "owner" ? null : a.orgId || null);
    sql.query("insert into run_trust (source_id, run_id, org_id, state, why, marked_by, marked_at) values (?, ?, ?, 'not_trusted', ?, ?, ?) on conflict (source_id, run_id) do update set state = 'not_trusted', why = excluded.why, marked_by = excluded.marked_by, marked_at = excluded.marked_at")
      .run(r.source, r.run, org, why, by, at);
    recordAction(sql, { kind: "run.distrust", target: `${r.source}/${r.run}`, result: "ok", detail: why, org: org ?? undefined });
    let withdrawn: string[] = [], used_by: string[] = [], local = false;
    try {
      const dir = runFolderOf(db, r.source, r.run);
      if (dir) {
        const effect = distrustRun(dir, r.run, by, why);
        if (standingOf(dir).run(r.run) === "not_trusted") ({ withdrawn, used_by, local } = { ...effect, local: true });
      }
    } catch { /* the Hub state is kept; the local withdrawal is reported as not done */ }
    const answer: DistrustAnswer = { state: "not_trusted", why, by, at, withdrawn, used_by, local };
    return c.json(answer);
  });
}
