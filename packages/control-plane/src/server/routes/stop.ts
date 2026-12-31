// POST /v1/stop, GET /v1/stop, POST /v1/stop/:id/lift (13.4.0 contract section 6). New file: no route owned a Hub-wide stop. Registered by the hub lane
// in routes/index.ts; auth.ts declares the scopes (fleet:stop, runs:read, org:admin). The handlers refuse again themselves, so a missing scope row is never
// the only wall: an agent's credential, a token of another organisation, scope all for a non-owner, and a lift by anything but a person.
// Also GET /v1/programs/:id/reach and /if-stopped, read-only, asked before a goal is launched or stopped: the goal read's own walls (this machine, the
// same origin, the owner, the folder found as routes/programs.ts finds it), so they answer nobody that read would refuse.
import { userInfo } from "node:os";
import type { Context } from "hono";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { goalReach, goalStopEffects, type ReadGoal } from "../goal_reach.ts";
import { reposToStop, stopDelivery } from "../follow.ts";
import { runCollect } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { endUpdates } from "./changes.ts";
import { endLooks } from "./looks.ts";
import { endChecks } from "./proof_page.ts";
import { stopScans } from "./org_ready.ts";
import { endPractices } from "./practice.ts";
import { locate } from "./programs.ts";
import { sameOrigin } from "./session_control.ts";
import { liftStop, listStops, openStopOf, StopConflict, stopNow, type StopDriver, type StopKind } from "../stopper.ts";

const MAX_BODY = 4_000;
const ID_RE = /^stp_[0-9a-f]{16}$/;
// The lift route alone also takes the UUID form: `loki control restore` and the failed-over-database stop wrote it, and a Hub holding one must still be able to lift it.
const LIFT_ID_RE = /^(stp_[0-9a-f]{16}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** The box driver of this Hub, or null. A test sets one with setStopDriver; otherwise the box lane's openDriver reads the environment. */
let override: (() => StopDriver | null) | null = null;
export const setStopDriver = (f: (() => StopDriver | null) | null): void => { override = f; };
async function driverNow(): Promise<StopDriver | null> {
  if (override) return override();
  try {
    const m = await import("../../../../../loki-ts/src/runner/box/open.ts");
    return m.openDriver(process.env) as StopDriver | null;
  } catch { return null; }
}

/** A test stands in for the command. */
export const stopIo = { run: runCollect };

/** Stop everything also turns delivery off, which disarms every armed merge, a person's own too. It stays off after the stop is lifted. A run or a goal stop reaches no repository. */
async function deliveryOff(ctx: RouteCtx, stop: { kind: StopKind; target: string }, check: () => void): Promise<{ off: string[]; not_reached: string[] }> {
  const out: { off: string[]; not_reached: string[] } = { off: [], not_reached: [] };
  if (stop.kind !== "all" && stop.kind !== "org") return out;
  const a = currentActor(), name = a?.kind === "user" && a.userId ? a.userId : actorLabel(), by = personOf(name).startsWith("error:") ? userInfo().username : name;
  try {
    const repos = reposToStop(ctx.db, process.env, out.not_reached).filter(r => stop.kind === "all" || r.org === stop.target);
    // Limit concurrent CLI processes, but do not let an unavailable host prevent independent cancellations.
    let next = 0;
    const workers = await Promise.allSettled(Array.from({ length: Math.min(repos.length, 4) }, async () => {
      for (let r = repos[next++]; r; r = repos[next++]) {
        check();
        if (stop.kind === "org" && tenantOf(ctx.db, r.repo) !== stop.target) continue;
        const label = r.ambiguous ? r.key : r.repo;
        if (await stopDelivery(stopIo.run, ctx.startBin ?? "loki", r.dir, by, r.key)) out.off.push(label);
        else out.not_reached.push(`Delivery cancellation unconfirmed for ${label}. Check pending merges on the code host.`);
      }
    }));
    for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
  } catch { out.not_reached.push("The Hub could not check every delivery. Check pending merges on the code host."); }
  return out;
}

const refuse = (c: Context, status: 400 | 403 | 404 | 409, error: string, code: string) => c.json({ error, code }, status);

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite;
  if (!sqlite) return;
  const app = ctx.app;
  const prelude = (c: Context, post: boolean): Response | null => {
    if (!sameOrigin(c)) return refuse(c, 403, "origin not allowed", "refused");
    if (post && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return refuse(c, 403, "content-type must be application/json", "refused");
    return null;
  };
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return null;
    if (text.trim() === "") return {};
    try { const v = JSON.parse(text); return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
  };

  app.post("/v1/stop", async (c) => {
    const no = prelude(c, true); if (no) return no;
    const a = currentActor();
    if (a && isAgentActor(a)) return refuse(c, 403, "an agent's credential cannot stop anything", "agent_refused");
    const b = await body(c);
    if (!b) return refuse(c, 400, "body must be a JSON object under 4000 characters", "bad_request");
    const scope = b.scope;
    if (scope !== "run" && scope !== "goal" && scope !== "org" && scope !== "all") return refuse(c, 400, "scope must be run, goal, org or all", "bad_scope");
    const own = a && a.kind !== "owner" ? a.orgId : null;
    if (scope === "all" && own !== null) return refuse(c, 403, "stopping everything is for the Hub's owner", "owner_only");
    const reason = typeof b.reason === "string" && b.reason.trim() !== "" ? b.reason.trim().slice(0, 500) : null;
    let target = "*", org: string | null = own;
    if (scope !== "all") {
      if (scope === "org" && own !== null && b.target === undefined) b.target = own;
      if (typeof b.target !== "string" || !TARGET_RE.test(b.target)) return refuse(c, 400, "target must name the run, goal or organisation", "bad_target");
      target = b.target;
      if (scope === "org") {
        if (own !== null && target !== own) return refuse(c, 403, "this token stops only inside its own organisation", "other_org");
        org = target;
      } else if (b.retry_id !== undefined) {
        // A retry inherits its recorded organisation, even when the Hub owner presses it.
        const prior = typeof b.retry_id === "string" && ID_RE.test(b.retry_id)
          ? sqlite.query("select org_id o from stops where id = ? and kind = ? and target = ? and lifted_at is null").get(b.retry_id, scope, target) as { o: string | null } | null
          : null;
        if (!prior || (own !== null && own !== prior.o)) return refuse(c, 409, "This stop is no longer active. Refresh before making another request.", "stale_stop");
        org = prior.o;
      } else {
        const held = own !== null ? " and org_id = ?" : "", mine = own !== null ? [own] : []; // two organisations may have a run of one id: only the caller's own counts
        const matches = scope === "run"
          ? sqlite.query(`select distinct org_id o from runs where run_id = ?${held} limit 2`).all(target, ...mine) as { o: string | null }[]
          : sqlite.query(`select distinct org_id o from queue_items where ref like ? escape '\\'${held} limit 2`).all(`part:${target.replace(/[\\%_]/g, (m) => `\\${m}`)}:%`, ...mine) as { o: string | null }[];
        if (own !== null && !matches.length) return refuse(c, 404, `no such ${scope} in this organisation`, "not_found");
        if (matches.length > 1) return refuse(c, 409, "This ID belongs to multiple organisations. Stop it from the intended organisation.", "ambiguous_stop");
        org = matches[0]?.o ?? own;
      }
    }
    const driver = await driverNow();
    const open = openStopOf(sqlite, scope as StopKind, target, org);
    if (b.retry_id !== undefined && (!open || b.retry_id !== open.id))
      return refuse(c, 409, "This stop is no longer active. Refresh before making another request.", "stale_stop");
    let delivery: { off: string[]; not_reached: string[] } = { off: [], not_reached: [] };
    const finish = scope !== "all" && scope !== "org" ? undefined : async (check: () => void): Promise<string[]> => {
      const tenant = scope === "org" ? target : null;
      const missed: string[] = [];
      const actions = {
        scans: () => stopScans(sqlite, tenant), updates: () => endUpdates(sqlite, ctx.requests?.dir ?? null, tenant),
        previews: () => endLooks(sqlite, tenant), checks: () => endChecks(sqlite, tenant), practices: () => endPractices(ctx.db, tenant),
      };
      for (const [name, end] of Object.entries(actions)) {
        check();
        try { if (!end().length) continue; }
        catch { /* keep cancelling the other tasks without persisting raw errors */ }
        missed.push(`The Hub could not confirm that all ${name} stopped. Check active tasks and retry.`);
      }
      delivery = await deliveryOff(ctx, { kind: scope, target }, check);
      return [...missed, ...delivery.not_reached];
    };
    try {
      const view = await stopNow(sqlite, { kind: scope as StopKind, target, org, reason, by: actorLabel(), driver, finish, ...(open ? { again: open.id } : {}) });
      return c.json({ stop: view, delivery, ...(open ? { already: true } : {}) }, 200);
    } catch (e) {
      if (e instanceof StopConflict) return refuse(c, 409, e.message, e.code);
      throw e;
    }
  });

  // the owner's, as the goal read is (auth.ts "machine"), and refused here again
  for (const [path, answer] of [["reach", goalReach], ["if-stopped", goalStopEffects]] as const) ctx.act.get(`/v1/programs/:id/${path}`, (c) => {
    if (!ctx.peerIsLoopback(c)) return refuse(c, 403, "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.", "loopback_only");
    const no = prelude(c, false); if (no) return no;
    const a = currentActor();
    if (a && a.kind !== "owner") return refuse(c, 403, "a goal is read by the Hub's owner", "owner_only");
    const id = c.req.param("id") ?? "", f = locate(ctx.db, ctx.repoDir, id, c.req.query("repo"));
    if ("error" in f) return refuse(c, f.status as 404 | 409, f.error, f.code);
    c.header("Cache-Control", "no-store");
    return c.json(answer(ctx, id, f as ReadGoal), 200);
  });

  app.get("/v1/stop", (c) => {
    const no = prelude(c, false); if (no) return no;
    const a = currentActor();
    if (a && isAgentActor(a)) return refuse(c, 403, "an agent's credential reads its own run only", "own_run_only"); // it names no organisation, so no list may answer it
    const own = a && a.kind !== "owner" ? a.orgId : null;
    return c.json({ stops: listStops(sqlite, own, 50) }, 200);
  });

  app.post("/v1/stop/:id/lift", async (c) => {
    const no = prelude(c, true); if (no) return no;
    const a = currentActor();
    const person = !a || a.kind === "owner" || (a.kind === "user" && !isAgentActor(a) && a.scopes.includes("org:admin"));
    if (!person) return c.json({ error: "only a person lifts a stop", code: "person_only" }, 403);
    const id = c.req.param("id");
    if (!LIFT_ID_RE.test(id)) return refuse(c, 404, "no such stop", "not_found");
    const row = sqlite.query("select org_id o, kind k from stops where id = ?").get(id) as { o: string | null; k: string } | null;
    if (!row) return refuse(c, 404, "no such stop", "not_found");
    const own = a && a.kind !== "owner" ? a.orgId : null;
    if (own !== null && (row.k === "all" || row.o !== own)) return refuse(c, 404, "no such stop", "not_found");
    try {
      const view = liftStop(sqlite, id, actorLabel());
      return view ? c.json({ stop: view }, 200) : refuse(c, 404, "this stop is already lifted", "already_lifted");
    } catch (e) {
      if (e instanceof StopConflict) return refuse(c, 409, e.message, e.code);
      throw e;
    }
  });
}
