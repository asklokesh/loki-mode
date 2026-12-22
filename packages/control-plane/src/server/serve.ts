// Entry for `loki control serve` (bundled to dist/server.js). Config comes from env: PORT, LOKI_CONTROL_DB (a SQLite file, or a postgres:// URL).
// Binds loopback unless LOKI_CONTROL_HOST is set (the container image sets 0.0.0.0). It binds PORT or nothing: a taken port is never swapped for a
// random one. It exits 3 then (the wrapper decides: the Hub already running there is used, or one plain sentence says who holds the port).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { queueOn } from "./routes/queue.ts";
import { bindRefusal, isLoopbackHost, tenancyOn } from "./auth.ts";
import { hubTokenFile, keptToken } from "../../../../loki-ts/src/util/credential_env.ts";
import { hubOwner } from "../../../../loki-ts/src/util/run_identity.ts";
import { latestReader } from "../../../../loki-ts/src/util/update_check.ts";

// A non-loopback bind needs LOKI_CONTROL_TOKEN. Refuse before opening the DB or binding.
const refusal = bindRefusal(process.env);
if (refusal) {
  console.error(refusal);
  process.exit(2);
}
const bindHost = process.env.LOKI_CONTROL_HOST || "127.0.0.1";
// A server whose install directory was deleted keeps answering /health from memory while every page fails, so nothing replaces it (one ran for 26 hours
// after a test install was removed). It stops itself: on the first page request that finds the install gone, and on a timer.
let leaving = false;
const installGone = (): void => { if (leaving) return; leaving = true; console.error(`loki-control: the install this dashboard was started from (${import.meta.dir}) no longer exists; stopping`); setTimeout(() => process.exit(0), 250); };
setInterval(() => { if (!existsSync(import.meta.dir)) installGone(); }, Number(process.env.LOKI_CONTROL_INSTALL_CHECK_MS) || 30_000).unref();
// #743: a server started by `loki control serve` knows its wrapper (LOKI_CONTROL_KEEPER_PID). It never outlives it: once its parent is no longer
// that wrapper (the wrapper was killed with SIGKILL), it stops itself, so no record ever names a dead PID while something still answers.
const keeper = /^\d+$/.test(process.env.LOKI_CONTROL_KEEPER_PID ?? "") ? Number(process.env.LOKI_CONTROL_KEEPER_PID) : null;
if (keeper !== null) {
  const parentAtStart = process.ppid; // the wrapper, or a launcher between it and this process: the parent changing is what counts
  const keeperAlive = (): boolean => { try { process.kill(keeper, 0); return true; } catch { return false; } };
  setInterval(() => {
    if ((process.ppid === parentAtStart && keeperAlive()) || leaving) return;
    leaving = true; console.error(`loki-control: the loki control serve process that started this server (pid ${keeper}) is gone; stopping`); process.exit(0);
  }, Number(process.env.LOKI_CONTROL_ORPHAN_CHECK_MS) || 5000).unref();
}
// Restart and stop from the dashboard are exits: 75 asks the wrapper for a new server on the same port, 0 ends it. No signal is ever sent.
const service = { keeperPid: keeper, stateFile: process.env.LOKI_CONTROL_STATE_FILE || undefined, startedAt: Date.now(), exit: (code: number): void => { if (leaving) return; leaving = true; setTimeout(() => process.exit(code), 250); }, leaving: () => leaving };
const latestVersion = latestReader(); // E3: one cache read at boot, which starts the day's registry read when the cache is stale
latestVersion();
let token = process.env.LOKI_CONTROL_TOKEN ?? "";
if (!token) {
  try { token = keptToken(hubTokenFile(process.env)); } catch (e) { console.error(`loki-control: refusing to start: the sign-in token cannot be kept in ${hubTokenFile(process.env)} (${(e as Error).message.split("\n")[0]}). Set LOKI_CONTROL_TOKEN and start it again.`); process.exit(2); }
}
// The Hub starts the Loki it was installed with (dist/ and src/server/ lie at two depths), so a second install that comes first on the PATH never does its work.
const startBin = ["../../../bin/loki", "../../../../bin/loki"].map((p) => join(import.meta.dir, p)).find((p) => existsSync(p));
const start = (o: Parameters<typeof createApp>[0]): ReturnType<typeof createApp> => {
  // #835: a database URL connects, or the Hub says why in one line and does not start
  try { return createApp(o); } catch (e) { if (!/:\/\//.test(o.dbPath)) throw e; process.stderr.write(`loki control: ${(e as Error).message.split("\n")[0]}\n`); process.exit(2); }
};
const { app } = start({ startBin, latestVersion, service, installDir: import.meta.dir, onInstallGone: installGone, dbPath: process.env.LOKI_CONTROL_DB ?? "control.db", token, owner: hubOwner(process.env), tenancy: tenancyOn(process.env), queue: queueOn(process.env), accuracy: process.env.LOKI_CP_ACCURACY === "1", loopbackOnly: isLoopbackHost(bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost) });
// Bun ends a request that is silent for 10 seconds; a preview, a copy of a repository, an undo and a rollback take longer. 255 is the most it allows.
const serve = (port: number) => Bun.serve({ port, idleTimeout: 255, hostname: process.env.LOKI_CONTROL_HOST || "127.0.0.1", fetch: app.fetch });
let s: ReturnType<typeof serve>;
try {
  s = serve(Number(process.env.PORT ?? 0));
} catch (e) {
  if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
  console.error(`loki-control: port ${process.env.PORT} is already in use`);
  process.exit(3); // PORT_IN_USE_EXIT in loki-ts/src/commands/control.ts
}
console.log(`loki-control listening on ${s.url}`);
