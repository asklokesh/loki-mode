// Entry for `loki control serve` (bundled to dist/server.js). Config comes from env: PORT, LOKI_CONTROL_DB (a SQLite file, or a postgres:// URL).
// Binds loopback unless LOKI_CONTROL_HOST is set (the container image sets 0.0.0.0). It binds PORT or nothing: a taken port is never swapped for a
// random one. It exits 3 then (the wrapper decides: the Hub already running there is used, or one plain sentence says who holds the port).
// Second entry: with --ask-tools it only serves the read only Ask tools on stdio (ask/tools_server.ts); no Hub starts.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createApp } from "./app.ts";
import { rehearsalCatalog } from "./rehearsal_catalog.ts";
import { localPrProofSource } from "./repos.ts";
import { configuredIncidentAuthority, incidentReaderOptions } from "../../../../loki-ts/src/util/incident_connector.ts";
import { postgresRefusal, storeLabel } from "../db/migrate.ts";
import { background, failureOf } from "./error_words.ts";
import { queueOn } from "./routes/queue.ts";
import { freshCert, readShare } from "./routes/door.ts";
import { bindRefusal, isLoopbackHost, tenancyOn } from "./auth.ts";
import { hubTokenFile, keptToken } from "../../../../loki-ts/src/util/credential_env.ts";
import { hubOwner } from "../../../../loki-ts/src/util/run_identity.ts";
import { latestReader } from "../../../../loki-ts/src/util/update_check.ts";
import { ASK_TOOLS_ARG } from "../ask/policy.ts";
import { runAskTools } from "../ask/tools_server.ts";

if (process.argv.includes(ASK_TOOLS_ARG)) {
  await runAskTools();
  process.exit(0);
}

// A non-loopback bind needs LOKI_CONTROL_TOKEN. Refuse before opening the DB or binding.
const refusal = bindRefusal(process.env) ?? postgresRefusal(process.env.LOKI_CONTROL_DB, process.env.LOKI_CONTROL_REQUIRE_POSTGRES);
if (refusal) {
  console.error(refusal);
  process.exit(2);
}
const bindHost = process.env.LOKI_CONTROL_HOST || "127.0.0.1";
// An error nobody was waiting for never ends the Hub without a word: it is one line in the log and the Hub goes on. It ends only when it can no longer work.
// The default file is for a Hub that was run; a mere import of this entry leaves no database in the current folder.
const dbPath = process.env.LOKI_CONTROL_DB ?? (import.meta.main ? "control.db" : ":memory:");
const storeName = storeLabel(dbPath);
let hubDb: { query: (q: string) => { get: () => unknown } } | null = null;
// exit 2: the wrapper does not start it again, so a removed database is never quietly replaced by an empty one
const cannotWork = (why: string, err?: unknown): never => { console.error(`loki control: the Hub stopped: ${why}. Nothing was deleted by the Hub. Check the database file and its disk, then start it again with: loki control serve. ${process.env.LOKI_DEBUG === "1" ? String((err as Error | undefined)?.stack ?? "") : "To see the details, start it with LOKI_DEBUG=1."}`); process.exit(2); };
const unexpected = (where: string) => (err: unknown): void => {
  if (!hubDb) cannotWork(`it could not start (${String((err as Error | null)?.message ?? err).split("\n")[0]}; database ${storeName})`, err);
  try { hubDb!.query("select 1 from sources limit 1").get(); } catch (e) { if (failureOf(e) !== null) cannotWork(`its database cannot be read (${(e as Error).message.split("\n")[0]})`, e); }
  background(where, err);
};
process.on("uncaughtException", unexpected("background work"));
process.on("unhandledRejection", unexpected("background work"));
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
const loopbackBind = isLoopbackHost(bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost);
// share.json (routes/door.ts) sits beside the token file; the keeper passes its place. A Hub with its own token in the environment (a service) is shared by its bind address, not by this file.
const shareFile = process.env.LOKI_CONTROL_SHARE_FILE || (loopbackBind && !process.env.LOKI_CONTROL_TOKEN ? join(dirname(hubTokenFile(process.env)), "share.json") : null);
// a certificate for the one listener of a service Hub (the share listener takes its own from share.json)
const tlsPair = (cert: string, key: string) => ({ cert: Bun.file(cert), key: Bun.file(key) });
const tlsOf = (cert: string | undefined, key: string | undefined): { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> } | undefined => {
  if (!cert && !key) return undefined;
  if (!cert || !key || !existsSync(cert) || !existsSync(key)) { console.error("loki-control: refusing to start: the certificate and its key must both be given, and both files must exist"); process.exit(2); }
  return tlsPair(cert, key);
};
// the address people open this Hub on (a server, a container): links the Hub makes begin with it
let publicUrl: string | null = null;
if (process.env.LOKI_CONTROL_PUBLIC_URL) { try { publicUrl = new URL(process.env.LOKI_CONTROL_PUBLIC_URL).origin; } catch { console.error("loki-control: LOKI_CONTROL_PUBLIC_URL is not an address such as https://loki.example.com; it is not used"); } }
const shareState: { problem: string | null } = { problem: null };
const proofDir = process.env.LOKI_CONTROL_PR_PROOF_DIR;
const prProofSource = loopbackBind && tenancyOn(process.env) && proofDir ? localPrProofSource(proofDir) : undefined;
// Use only an explicitly configured private connector on the authenticated, local Hub.
// No provider credentials or tenant grants come from this option.
const incidentAccess = loopbackBind && token && tenancyOn(process.env) ? configuredIncidentAuthority(process.env) : undefined;
if (!incidentAccess && (process.env.LOKI_INCIDENT_DIR || process.env.LOKI_INCIDENT_KEY_SHA256)) {
  process.stderr.write("loki control: Enterprise incident reads are unavailable. Check local binding, tenancy and the signed enrollment.\n");
}
const catalogPin = process.env.LOKI_HUB_REHEARSAL_CATALOG_SHA256;
const localOutcomeCorrection = loopbackBind && token && tenancyOn(process.env) && queueOn(process.env) &&
  process.env.LOKI_HUB_GOALS === "1" && catalogPin ? rehearsalCatalog(catalogPin) : undefined;
if (catalogPin && !localOutcomeCorrection)
  process.stderr.write("loki control: Local release catalog unavailable. Check local binding, tenancy, queue, goals and the private enrollment.\n");
const { app, db } = start({ ...(incidentAccess ? incidentReaderOptions(incidentAccess) : {}), localOutcomeCorrection, prProofSource, shareFile, shareState, publicUrl, startBin, latestVersion, service, installDir: import.meta.dir, onInstallGone: installGone, dbPath, token, owner: hubOwner(process.env), tenancy: tenancyOn(process.env), queue: queueOn(process.env), accuracy: process.env.LOKI_CP_ACCURACY === "1", loopbackOnly: loopbackBind });
hubDb = db.$client;
// A database file that is removed or replaced while the Hub runs still takes writes, into a file nobody can open again: the Hub says so and stops.
if (dbPath !== ":memory:" && !/:\/\//.test(dbPath)) {
  const born = statSync(dbPath).ino;
  setInterval(() => {
    let now: number | null = null;
    try { now = statSync(dbPath).ino; } catch { /* gone */ }
    if (now !== born && !leaving) cannotWork(`its database file ${dbPath} was ${now === null ? "removed" : "replaced"} while it ran`);
  }, Number(process.env.LOKI_CONTROL_DB_CHECK_MS) || 5000).unref();
}
// A newer version may change the store while this Hub runs (a rolling update, a newer loki on the same file): an older Hub then writes rows that lack what
// the newer one relies on, so it stops. A read that fails is no finding: the paths for a lost database own that case. It only reads.
export function newerStoreCheck(o: { db: string; read: () => unknown; kept: boolean; running: string; installed: () => string; leaving: () => boolean; say: (line: string) => void; exit: (code: number) => void }): (() => void) | null {
  if (o.db === ":memory:") return null;
  const made = (): number | null => { try { return Number((o.read() as { m: unknown }).m ?? 0); } catch { return null; } };
  let baseline = made();
  return () => {
    const now = made();
    if (now === null || o.leaving()) return;
    if (baseline === null) { baseline = now; return; }
    if (now <= baseline) return;
    o.say(`loki control: a newer version of Loki changed this Hub's data. This older Hub (${o.running}) stops so that it writes nothing more. Start the newer version.`);
    // 75 only where a wrapper can start a different installed version; one that is still too old ends at openDb's refusal (exit 2), so there is no loop
    const installed = o.installed();
    o.exit(o.kept && installed !== "unknown" && installed !== o.running ? 75 : 2);
  };
}
// read as app.ts reads them
const readInstalled = (): string => { for (const f of [process.env.LOKI_VERSION_FILE, join(import.meta.dir, "../../../../VERSION")]) { try { if (f) return readFileSync(f, "utf8").trim() || "unknown"; } catch { /* next */ } } return "unknown"; };
const newerStore = newerStoreCheck({ db: dbPath, read: () => hubDb!.query("select max(created_at) m from __drizzle_migrations").get(), kept: keeper !== null, running: process.env.LOKI_CONTROL_VERSION || readInstalled(), installed: readInstalled, leaving: service.leaving, say: (line) => console.error(line), exit: service.exit });
if (newerStore) setInterval(newerStore, Number(process.env.LOKI_CONTROL_DB_CHECK_MS) || 5000).unref();
// Bun ends a request that is silent for 10 seconds; a preview, a copy of a repository, an undo and a rollback take longer. 255 is the most it allows.
const tls = loopbackBind ? undefined : tlsOf(process.env.LOKI_CONTROL_TLS_CERT, process.env.LOKI_CONTROL_TLS_KEY);
const serve = (port: number) => Bun.serve({ port, idleTimeout: 255, hostname: process.env.LOKI_CONTROL_HOST || "127.0.0.1", fetch: app.fetch, ...(tls ? { tls } : {}) });
let s: ReturnType<typeof serve>;
try {
  s = serve(Number(process.env.PORT ?? 0));
} catch (e) {
  if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
  console.error(`loki-control: port ${process.env.PORT} is already in use`);
  process.exit(3); // PORT_IN_USE_EXIT in loki-ts/src/commands/control.ts
}
console.log(`loki-control listening on ${s.url}`);
// serve.log is read days later: when this server started, and the time on every line it says from now on. The line above keeps its shape, others read it.
console.log(`loki-control: started ${new Date().toISOString()}, pid ${process.pid}`);
for (const k of ["log", "warn", "error"] as const) {
  const say = console[k].bind(console);
  console[k] = (...a: unknown[]): void => say(new Date().toISOString(), ...a);
}
const wrote = process.stderr.write.bind(process.stderr) as (chunk: unknown, ...rest: unknown[]) => boolean; // error_words.ts writes its one line here
process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => wrote(typeof chunk === "string" && chunk.startsWith("loki") ? `${new Date().toISOString()} ${chunk}` : chunk, ...rest)) as typeof process.stderr.write;
// Sharing on: a second listener on every address, served by a second app of this process. That app takes neither the owner token nor a browser's
// sign-in made here (a phone signs in with a link of its own, over https), and answers only a Host that names this machine (routes/door.ts farHosts). The local listener above is as it was.
const share = loopbackBind ? readShare(shareFile) : null;
if (share?.on) {
  try {
    // only a certificate this computer made; one the owner gave is left as it is. When it cannot be made again the one that is there goes on
    try { freshCert(shareFile!, share); } catch (e) { console.error(`loki-control: the certificate was not made again: ${(e as Error).message.split("\n")[0]}`); }
    const far = start({ far: { names: share.names, public_url: share.public_url, secure: !!(share.cert_file && share.key_file), shared: { db, sqlite: db.$client } }, startBin, latestVersion, service, installDir: import.meta.dir, onInstallGone: installGone, dbPath, token, owner: hubOwner(process.env), tenancy: tenancyOn(process.env), queue: queueOn(process.env), loopbackOnly: false });
    const { cert_file: cert, key_file: key } = share, gone = [cert, key].find((f) => f && !existsSync(f));
    if (gone) throw new Error(`The certificate file ${gone} is not there any more.`); // never http where the owner asked for https; the Hub of this computer still starts
    const secure = cert && key ? tlsPair(cert, key) : undefined;
    const f = Bun.serve({ port: share.port, idleTimeout: 255, hostname: "0.0.0.0", fetch: far.app.fetch, ...(secure ? { tls: secure } : {}) });
    console.log(`loki-control sharing on ${f.url}`);
  } catch (e) {
    shareState.problem = (e as { code?: string }).code === "EADDRINUSE" ? `Another program uses port ${share.port} on this computer.` : (e as Error).message.split("\n")[0]!;
    console.error(`loki-control: not shared: ${shareState.problem}`);
  }
}
