// Trust of a run (13.3.0): a person marks a run not trusted, and what it made is withdrawn from every later run. New file: no route owns a run's trust.
// The Hub keeps the state (run_trust) and the audit row; when the run's repository is on this machine, the local ledger (loki-ts util/provenance.ts)
// withdraws what the run made and answers which runs used any of it. An agent's credential reads and nothing else, so it can never get here.
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { distrustRun, standingOf } from "../../../../../loki-ts/src/util/provenance.ts";
import { recallCheck, runChecks, type RecallAnswer } from "../../../../../loki-ts/src/util/recall.ts";
import { and, eq, inArray } from "drizzle-orm";
import { runs } from "../../db/schema.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { recordAction } from "../audit.ts";
import { runInOrg } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { runBaseOf, runFolderOf } from "../repos.ts";
import { sameOrigin } from "./session_control.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// A receipt check name of a test file, runner:path. Proof candidates carry the path alone, so the path is what is asked.
const RUNNER_PATH = /^[A-Za-z0-9_-]+:([^\s:]*\/[^\s:]*|[^\s:]+\.[A-Za-z0-9]+)$/;
export interface RunTrust { state: "trusted" | "not_trusted"; why: string | null; by: string | null; at: string | null }
/** recall: only with ?check=. local false: this machine holds neither the run's folder nor its repository, so nothing could be asked.
 *  checks_error: the repository is here and the run's receipt could not be read. */
export interface TrustAnswer extends RunTrust { checks: string[] | null; checks_error?: string; recall?: RecallAnswer | { local: false } | { error: string } }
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

  // A row is another run: a scoped reader gets only the runs it may open, and a list with a row left out says it is not complete.
  // Each checkout and worktree has its own source, so a row is looked up under every source this repository's runs came from.
  const seenBy = (r: { source: string; run: string }, a: RecallAnswer): RecallAnswer => {
    const who = currentActor();
    if (!who || who.kind === "owner") return a;
    const repo = db.select({ repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, r.source), eq(runs.runId, r.run))).get()?.repo?.toLowerCase();
    const known = db.select({ source: runs.sourceId, run: runs.runId, repo: runs.originRepo }).from(runs)
      .where(inArray(runs.runId, [...a.held, ...a.nothing, ...a.unknown].map((x) => x.run_id))).all();
    const may = (row: { run_id: string }): boolean => known.some((k) => k.run === row.run_id
      && (k.source === r.source || (!!repo && k.repo?.toLowerCase() === repo)) && runInOrg(db, k.source, k.run, who, false));
    const held = a.held.filter(may), nothing = a.nothing.filter(may), unknown = a.unknown.filter(may);
    const all = held.length === a.held.length && nothing.length === a.nothing.length && unknown.length === a.unknown.length;
    return { held, nothing, unknown, complete: a.complete && all };
  };

  app.get("/v1/runs/:source/:run/trust", async (c) => {
    const r = ids(c);
    if (!r) return c.json({ error: "bad run id", code: "bad_id" }, 400);
    const out = heldOut(c, r, false);
    if (out) return out;
    if (!runOf(r)) return missing(c);
    const check = c.req.query("check");
    if (check !== undefined && (!check.trim() || check.length > 300)) return c.json({ error: "a check is 1 to 300 characters", code: "bad_check" }, 400);
    // A managed run's worktree goes once its pull request is open: the record's mirror or a checkout still answers.
    const dir = runFolderOf(db, r.source, r.run) ?? runBaseOf(db, r.source, r.run)?.git ?? null;
    const answer: TrustAnswer = { ...trustOf(r), checks: dir ? runChecks(dir, r.run) : null };
    if (dir && !answer.checks) answer.checks_error = "No receipt of this run could be read on the Hub's machine. The run may not have written one, or it is damaged.";
    if (check !== undefined) {
      if (!dir) answer.recall = { local: false };
      else {
        try {
          const found = await recallCheck(dir, RUNNER_PATH.exec(check)?.[1] ?? check);
          answer.recall = "error" in found ? found : seenBy(r, found);
        } catch { answer.recall = { error: "the record of this repository could not be read" }; }
      }
      // asked again: what the reader may see can change while the record is read
      const late = heldOut(c, r, false);
      if (late) return late;
    }
    return c.json(answer);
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
