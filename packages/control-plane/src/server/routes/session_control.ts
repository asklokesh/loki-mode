// CPE24-P4: session control, ported from dashboard/server.py (/api/control/{pause,resume,stop}). The Completion Council reads (/v1/council/*) were
// removed with the legacy loop that wrote .loki/council/.
// Trust (HIGH tier): control accepts only the fixed ACTIONS enum, never a command string, and acts on the repository's live Loki 10 run the
// way the CLI does (loki-ts/src/util/run_control.ts): pause and resume write the run's stage-boundary request, stop sends SIGTERM to the pid in
// its run.pid after verifyRunPid's checks. It never signals by name or pattern. (Until this change it wrote .loki/PAUSE and .loki/STOP, which only
// the removed legacy loop read, so these actions did nothing to a Loki 10 run.)
import { join } from "node:path";
import { liveRun, readRunControl, stopRunNow, writeRunControl } from "../../../../../loki-ts/src/util/run_control.ts";
import type { Context } from "hono";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import type { Db } from "../../db/migrate.ts";
import type { RouteCtx } from "./index.ts";
import { lokiDirOf } from "./cost_ledger.ts";

type Rec = Record<string, unknown>;

export const ACTIONS = ["pause", "resume", "stop", "council-review"] as const;
export type ControlAction = (typeof ACTIONS)[number];
export const isAction = (v: string): v is ControlAction => (ACTIONS as readonly string[]).includes(v);

/** A browser Origin, when present, must be this server's own host; a cross-site fetch is refused. Absent Origin (curl, the CLI, the extension host) is allowed. */
export function sameOrigin(c: { req: { header: (n: string) => string | undefined } }): boolean {
  if (c.req.header("sec-fetch-site") === "cross-site") return false;
  const origin = c.req.header("origin");
  if (origin === undefined) return true;
  try { return new URL(origin).host.toLowerCase() === (c.req.header("host") ?? "").toLowerCase(); } catch { return false; }
}

export interface ControlResult { status: 200 | 409 | 410 | 503; body: Rec }
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Applies one enum action to the repository's live Loki 10 run (the newest run whose supervisor is alive). Pause and resume take effect at the
 *  run's next stage boundary; stop ends it now. */
export function applyControl(repoDir: string, action: ControlAction, runId?: string): ControlResult {
  if (action === "council-review") return { status: 410, body: { success: false, message: "The completion council belonged to the removed legacy loop; a Loki 10 run reviews its own change before it seals" } };
  if (!runId || !RUN_ID.test(runId)) return { status: 409, body: { success: false, code: "run_required", message: "Name the intended run in run_id." } };
  const live = liveRun(join(lokiDirOf(repoDir), "runs"));
  if (live?.id !== runId) return { status: 409, body: { success: false, code: "run_changed", message: "The requested run is no longer current. Check its status before acting again.", run_id: runId } };
  if (action === "stop") {
    const r = stopRunNow(live.dir, live.id, { by: actorLabel(), from: "hub" });
    return r.ok ? { status: 200, body: { success: true, message: `Stopped run ${live.id}`, run_id: live.id, process_verified: true } }
      : { status: 503, body: { success: false, message: r.reason, run_id: live.id } };
  }
  if (action === "resume" && readRunControl(live.dir) !== "pause") return { status: 409, body: { success: false, message: `Run ${live.id} is not paused`, run_id: live.id } };
  writeRunControl(live.dir, action);
  return { status: 200, body: { success: true, message: `${action === "pause" ? "Pause" : "Resume"} requested for run ${live.id}; it takes effect at the next stage boundary`, run_id: live.id, process_verified: true } };
}

/** Runs the guarded, audited control action; used by /v1/control/:action. */
export async function runControl(db: Db, repoDir: string, action: ControlAction, c: Context, via: string): Promise<Response> {
  if (!sameOrigin(c)) { audit(db, { kind: `session.${action}`, target: via, result: "refused", detail: "origin not allowed" }); return c.json({ error: "origin not allowed" }, 403); }
  const body = await c.req.json<{ run_id?: unknown }>().catch(() => null);
  const r = applyControl(repoDir, action, typeof body?.run_id === "string" ? body.run_id : undefined);
  audit(db, { kind: `session.${action}`, target: via, result: r.status === 200 ? "ok" : "unverified" });
  return c.json(r.body, r.status);
}

export function mount(ctx: RouteCtx): void {
  // Control: registered on `act` (loopback-bound servers only); real loopback peer plus JSON content type (ctx.local), the CP bearer via tokenGuard, and same-origin.
  ctx.act.post("/v1/control/:action", (c) => {
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const action = c.req.param("action");
    if (!isAction(action)) return c.json({ error: `action must be one of ${ACTIONS.join(", ")}` }, 400);
    return runControl(ctx.db, ctx.repoDir, action, c, "v1");
  });
}
