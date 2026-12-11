// CPE24-P4: legacy (port 57374) mappings for session control. They share the /v1 implementation in
// routes/session_control.ts (fixed action enum, signal files only, same-origin check, audit row). The shim guard (CP token or loopback peer) has already run.
import type { Context } from "hono";
import { isLoopbackHost, peerIsLoopback } from "../auth.ts";
import type { Db } from "../../db/migrate.ts";
import { runControl } from "../routes/session_control.ts";

export function controlMapped(db: Db, repoDir: string): Record<string, (c: Context) => Response> {
  // State-changing legacy calls need a loopback peer AND a loopback Host, like /v1 (no JSON requirement: legacy callers send none).
  const ctl = (action: Parameters<typeof runControl>[2]) => (c: Context) => (peerIsLoopback(c) && isLoopbackHost(c.req.header("host"))
    ? runControl(db, repoDir, action, c, "legacy") : c.json({ error: "loopback only" }, 403));
  return {
    "POST /api/control/pause": ctl("pause"),
    "POST /api/control/resume": ctl("resume"),
    "POST /api/control/stop": ctl("stop"),
    "POST /api/council/force-review": ctl("council-review"),
  };
}
