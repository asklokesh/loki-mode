// CP-02: live shipping hook (docs/v10/CONTROL-PLANE.md section 5), started by supervisor.ts unless LOKI_CONTROL=0. Ships when LOKI_CONTROL_URL is set
// or a live local instance is discovered; fire-and-forget (never throws), and `loki control backfill` replays whatever is unshipped at exit.
import { basename, dirname } from "node:path";
import { discoverControlUrl, discoveryRefusal, gitOrigin } from "../../../packages/control-plane/src/shipper/discover.ts";
import { hubToken, hubUrl } from "../util/credential_env.ts";
import { shipEnabled, sourceId, startShipLoop } from "../../../packages/control-plane/src/shipper/ship.ts";
export async function startShip(repoDir: string, eventsPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  let url = shipEnabled(env);
  if (url) env = { ...env, LOKI_CONTROL_URL: (url = hubUrl(env, url)) }; // the runner reports below read it too
  else {
    if (discoveryRefusal(repoDir, gitOrigin(repoDir, env), env) !== null) return; // P0: never auto-ship a temp or fixture repo to a live local instance
    url = await discoverControlUrl(env); // C2: a live local instance.json counts; never starts a server
  }
  if (!url) return;
  startShipLoop({ runDir: dirname(eventsPath), url, source: sourceId(repoDir), token: hubToken(env, url) });
  // Runner registry (RELEASE C): to an operator-named Control Plane (LOKI_CONTROL_URL), or to a discovered Hub on a loopback address (this machine)
  void import("./runner_report.ts").then((m) => m.startRunReports({ env: { ...env, LOKI_CONTROL_TOKEN: hubToken(env, url) }, source: sourceId(repoDir), runId: basename(dirname(eventsPath)), discovered: shipEnabled(env) ? null : url })).catch(() => {});
}
