// #743: the server's own lifecycle, for the Settings page. New file: no route file owns the service itself (routes/control.ts is run control).
// GET /v1/service reads; POST /v1/service/restart and /v1/service/stop are on the loopback-only router (never registered on a non-loopback bind).
// Neither POST sends a signal: the server exits (75 = start me again, 0 = stay down) and its `loki control serve` wrapper acts on the code.
import { existsSync } from "node:fs";
import type { Context } from "hono";
import { helperStartsHub, inContainer, unattendedFiles } from "../../../../../loki-ts/src/commands/control.ts";
import { audit } from "../audit.ts";
import { readService, writeService } from "../../shipper/discover.ts";
import { originOk } from "./start.ts";
import { hubNow } from "../hub_health.ts";
import type { RouteCtx } from "./index.ts";

/** The youngest a server may be and still be asked to restart or stop: a page cannot loop restarts faster than this. */
export const MIN_UPTIME_MS = 10_000;

/** What starts this Hub after a restart of the computer: its own service, else the login helper, else nothing (null). Undefined, and so left out of the answer, where
 *  Loki cannot tell or has no helper to offer: in a container its own restart rule decides, and only macOS and Linux have the helper. */
export function atLogin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): "service" | "helper" | null | undefined {
  const hub = unattendedFiles(env, platform, "hub");
  if (hub === null || (platform === "linux" && inContainer(env))) return undefined;
  return hub.some((f) => existsSync(f)) ? "service" : helperStartsHub(env, platform) ? "helper" : null;
}

export function mount(ctx: RouteCtx): void {
  const { app, act, db, local } = ctx, svc = ctx.service;
  const supervised = (): boolean => typeof svc?.keeperPid === "number";
  let asked = false; // a restart or stop already accepted: the server is on its way out
  app.get("/v1/service", async (c) => {
    const st = svc?.stateFile ? readService(svc.stateFile) : null;
    return c.json({ pid: process.pid, keeper_pid: svc?.keeperPid ?? null, supervised: supervised(), ...(ctx.versions?.() ?? { version: "unknown", installed_version: "unknown", latest_version: null }), started_at: svc ? new Date(svc.startedAt).toISOString() : null, restarts: st?.restarts ?? [], stopped: null, failed: st?.failed ?? null, at_login: atLogin(), health: (await hubNow(ctx)).facts });
  });
  // The /v1/start guards plus one: an Origin, when a browser sends one, must be this very host (a page on another localhost port is refused too).
  const guard = async (c: Context, kind: string): Promise<Response | null> => {
    const refuse = (status: 400 | 403 | 409 | 413 | 429, error: string, result = "refused"): Response => { audit(db, { kind, result, detail: `${status} ${error}` }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    const origin = c.req.header("origin");
    if (!originOk(origin)) return refuse(403, "origin not allowed");
    if (origin !== undefined) { let oh = ""; try { oh = new URL(origin).host.toLowerCase(); } catch { /* refused below */ } if (!oh || oh !== (c.req.header("host") ?? "").toLowerCase()) return refuse(403, "origin not allowed"); }
    const text = await c.req.text();
    if (text.length > 1000) return refuse(413, "body too large");
    try { JSON.parse(text || "{}"); } catch { return refuse(400, "invalid JSON"); }
    if (!svc || !supervised()) return refuse(409, "This dashboard was not started by loki, so it cannot restart itself. Run `loki dashboard` in a terminal.");
    if (asked || svc.leaving?.() || Date.now() - svc.startedAt < MIN_UPTIME_MS) return refuse(429, "It started moments ago or is already restarting; try again in a few seconds.", "limited");
    return null;
  };
  act.post("/v1/service/restart", async (c) => {
    const no = await guard(c, "service.restart");
    if (no) return no;
    asked = true;
    audit(db, { kind: "service.restart", result: "accepted", detail: `pid ${process.pid}` });
    setTimeout(() => svc!.exit(75), 250); // after the answer has gone out
    return c.json({ ok: true, pid: process.pid });
  });
  act.post("/v1/service/stop", async (c) => {
    const no = await guard(c, "service.stop");
    if (no) return no;
    asked = true;
    // the stop record first, so the wrapper does not start it again and nothing automatic does until the next loki start
    if (svc!.stateFile) writeService(svc!.stateFile, (s) => (s.stopped ? {} : { stopped: { at: new Date().toISOString(), by: "ui" } }));
    audit(db, { kind: "service.stop", result: "accepted", detail: `pid ${process.pid}` });
    setTimeout(() => svc!.exit(0), 250);
    return c.json({ ok: true, pid: process.pid });
  });
}
