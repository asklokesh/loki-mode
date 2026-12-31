// CP-02: live shipping hook (docs/v10/CONTROL-PLANE.md section 5), started by supervisor.ts unless LOKI_CONTROL=0. Ships when LOKI_CONTROL_URL is set
// or a live local instance is discovered; fire-and-forget (never throws), and `loki control backfill` replays whatever is unshipped at exit.
import { basename, dirname } from "node:path";
import { discoverControlUrl, discoveryRefusal, gitOrigin } from "../../../packages/control-plane/src/shipper/discover.ts";
import { hubToken, hubUrl } from "../util/credential_env.ts";
import { runSource, shipEnabled, shipRun, startShipLoop } from "../../../packages/control-plane/src/shipper/ship.ts";
async function target(repoDir: string, eventsPath: string, env: NodeJS.ProcessEnv) {
  let url = shipEnabled(env);
  if (url) url = hubUrl(env, url);
  else {
    if (discoveryRefusal(repoDir, gitOrigin(repoDir, env), env) !== null) return null; // P0: never auto-ship a temp or fixture repo to a live local instance
    url = await discoverControlUrl(env); // C2: a live local instance.json counts; never starts a server
  }
  if (!url) return null;
  const runDir = dirname(eventsPath), source = runSource(runDir, repoDir);
  return { runDir, url, source, token: hubToken(env, url) };
}
/** Sends what the Hub has not had yet, once, and never throws: before a resume asks for money and after a run ends, so the Hub's hold follows the run. */
export async function shipOnce(repoDir: string, eventsPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const t = await target(repoDir, eventsPath, env);
    if (t) await shipRun(t);
  } catch { /* what was not sent stays for the loop and `loki control backfill` */ }
}
export async function startShip(repoDir: string, eventsPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const t = await target(repoDir, eventsPath, env);
  if (!t) return;
  const { url, source, runDir } = t;
  startShipLoop(t);
  // Runner registry (RELEASE C): to an operator-named Control Plane (LOKI_CONTROL_URL), or to a discovered Hub on a loopback address (this machine)
  void import("./runner_report.ts").then((m) => m.startRunReports({ env, source, runId: basename(runDir), discovered: shipEnabled(env) ? null : url })).catch(() => {});
}
