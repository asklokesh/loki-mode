// POST /v1/stop, GET /v1/stop, POST /v1/stop/:id/lift (13.4.0 contract section 6). New file: no route owned a Hub-wide stop. Registered by the hub lane
// in routes/index.ts; auth.ts declares the scopes (fleet:stop, runs:read, org:admin). The handlers refuse again themselves, so a missing scope row is never
// the only wall: an agent's credential, a token of another organisation, scope all for a non-owner, and a lift by anything but a person.
import { userInfo } from "node:os";
import type { Context } from "hono";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { cliAnswer, reposToStop } from "../follow.ts";
import { runCollect } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { endUpdates } from "./changes.ts";
import { endLooks } from "./looks.ts";
import { endChecks } from "./proof_page.ts";
import { stopScans } from "./org_ready.ts";
import { endPractices } from "./practice.ts";
import { sameOrigin } from "./session_control.ts";
import { liftStop, listStops, openStopOf, stopNow, type StopDriver, type StopKind } from "../stopper.ts";

const MAX_BODY = 4_000;
const ID_RE = /^stp_[0-9a-f]{16}$/;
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
async function deliveryOff(ctx: RouteCtx, stop: { kind: StopKind; target: string }): Promise<{ off: string[]; not_reached: string[] }> {
  const out: { off: string[]; not_reached: string[] } = { off: [], not_reached: [] };
  if (stop.kind !== "all" && stop.kind !== "org") return out;
  const a = currentActor(), name = a?.kind === "user" && a.userId ? a.userId : actorLabel(), by = personOf(name).startsWith("error:") ? userInfo().username : name;
  try {
    for (const r of reposToStop(ctx.db)) {
      if (stop.kind === "org" && r.org !== stop.target) continue;
      const got = cliAnswer(await stopIo.run([ctx.startBin ?? "loki", "deliver", "off", "--by", by, "--why", "Stop everything", "--json"], r.dir, 0));
      if (got.ok) out.off.push(r.repo);
      else out.not_reached.push(`delivery of ${r.repo}: ${got.say}`);
    }
  } catch (e) { out.not_reached.push(`delivery: ${e instanceof Error ? e.message : String(e)}`); }
  return out;
}

const refuse = (c: Context, status: 400 | 403 | 404, error: string, code: string) => c.json({ error, code }, status);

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
      } else {
        const held = own !== null ? " and org_id = ?" : "", mine = own !== null ? [own] : []; // two organisations may have a run of one id: only the caller's own counts
        const where = scope === "run"
          ? sqlite.query(`select org_id o from runs where run_id = ?${held} limit 1`).get(target, ...mine) as { o: string | null } | null
          : sqlite.query(`select org_id o from queue_items where ref like ? escape '\\'${held} limit 1`).get(`part:${target.replace(/[\\%_]/g, (m) => `\\${m}`)}:%`, ...mine) as { o: string | null } | null;
        if (own !== null && !where) return refuse(c, 404, `no such ${scope} in this organisation`, "not_found");
        if (where?.o) org = where.o;
      }
    }
    const driver = await driverNow(); // read first: nothing may run between the look for an open stop and the row stopNow writes
    const open = openStopOf(sqlite, scope as StopKind, target, org);
    const view = await stopNow(sqlite, { kind: scope as StopKind, target, org, within: own, reason, by: actorLabel(), driver, ...(open ? { again: open.id } : {}) });
    const delivery = await deliveryOff(ctx, { kind: scope as StopKind, target });
    view.reached.not_reached.push(...delivery.not_reached);
    if (scope === "all" || scope === "org") view.reached.not_reached.push(...stopScans(sqlite, scope === "org" ? target : null), ...endUpdates(sqlite, ctx.requests?.dir ?? null, scope === "org" ? target : null), ...endLooks(sqlite, scope === "org" ? target : null), ...endChecks(sqlite, scope === "org" ? target : null), ...endPractices(ctx.db, scope === "org" ? target : null));
    return c.json({ stop: view, delivery, ...(open ? { already: true } : {}) }, 200);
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
    if (!ID_RE.test(id)) return refuse(c, 404, "no such stop", "not_found");
    const row = sqlite.query("select org_id o, kind k from stops where id = ?").get(id) as { o: string | null; k: string } | null;
    if (!row) return refuse(c, 404, "no such stop", "not_found");
    const own = a && a.kind !== "owner" ? a.orgId : null;
    if (own !== null && (row.k === "all" || row.o !== own)) return refuse(c, 404, "no such stop", "not_found");
    const view = liftStop(sqlite, id, actorLabel());
    return view ? c.json({ stop: view }, 200) : refuse(c, 404, "this stop is already lifted", "already_lifted");
  });
}
