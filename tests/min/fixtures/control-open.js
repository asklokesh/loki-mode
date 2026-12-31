import "./home-guard.ts";
// Driver for the dashboard legs of tests/min/cli-entrypoints.sh: which running Control Plane `loki dashboard`,
// `loki control open` and the console's `o` key may reuse, and what replaces one that is stale.
// Every leg runs against a throwaway HOME (the caller's, tests/min/lib.sh), LOKI_CONTROL_PORT=0 or a free test port as
// LOKI_CONTROL_DEFAULT_PORT (the default port 47821 is never probed) and a stand-in server on a free port; the only processes
// signalled are the children this file starts and records (the hub-port legs start real `loki control serve` wrappers). No browser is opened.
// (New file: these legs need live stand-in servers and child processes, which no existing fixture provides.)
// Usage: bun control-open.js <repo root> [leg ...]   prints "PASS <leg>" or "FAIL <leg>: <why>" per leg.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2], only = process.argv.slice(3);
const cp = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
// The legs below judge instance.json, the record a normal install uses. A checkout under the OS temp dir (a run-owned clone, CI) is a throwaway
// install, which reads instance.throwaway.json while instance.json names a live process of another install, so pin throwaway: false here; the
// throwaway leg runs the real CLI with LOKI_CONTROL_THROWAWAY_INSTALL=1 and is not affected.
const control = { ...cp, liveControlPlane: (e, o = {}) => cp.liveControlPlane(e, { throwaway: false, ...o }), ensureControlPlane: (e, o = {}) => cp.ensureControlPlane(e, { throwaway: false, ...o }) };
const HOME = process.env.HOME;
if (!HOME || !/loki-min\./.test(HOME)) { process.stdout.write("FAIL setup: HOME is not the test's throwaway home\n"); process.exit(1); }
// These legs check what an install does with a Hub of another folder; a checkout leaves such a Hub alone unless told by name (cli-entrypoints.sh HG legs), so they say it.
process.env.LOKI_CONTROL_FROM_SOURCE = "1";
const env = () => ({ LOKI_CONTROL_FROM_SOURCE: "1", HOME, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", TMPDIR: process.env.TMPDIR ?? HOME, PATH: process.env.PATH, LOKI_CONTROL: "1", LOKI_CONTROL_PORT: "0" });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const mine = []; // the sleep children started here: the only PIDs this file may signal
const tmp = (name) => mkdtempSync(join(HOME, `${name}.`));
/** An install directory, with or without the built dashboard page. */
function install(withPage = true) { const d = tmp("install"); if (withPage) { mkdirSync(join(d, "packages/control-plane/ui/dist"), { recursive: true }); writeFileSync(join(d, "packages/control-plane/ui/dist/index.html"), "<html>dashboard</html>"); } return d; }
/** A stand-in Control Plane: /health answers as one, a `sleep` child is the process its record names. */
function standIn(health, record = {}) {
  const proc = spawn("sleep", ["300"], { stdio: "ignore" }); mine.push(proc.pid);
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/health" ? Response.json({ service: "loki-control", pid: proc.pid, ...health }) : new Response("not found", { status: 404 })) });
  const url = `http://127.0.0.1:${srv.port}`;
  mkdirSync(join(HOME, ".loki/control"), { recursive: true });
  writeFileSync(join(HOME, ".loki/control/instance.json"), `${JSON.stringify({ pid: proc.pid, port: srv.port, url, ...record })}\n`);
  return { url, pid: proc.pid, stop: () => { srv.stop(true); if (alive(proc.pid)) process.kill(proc.pid, "SIGKILL"); rmSync(join(HOME, ".loki/control/instance.json"), { force: true }); } };
}
/** Runs fn with process.stderr captured; returns [result, stderr text]. */
async function withStderr(fn) { const keep = process.stderr.write; let text = ""; process.stderr.write = (c) => { text += String(c); return true; }; try { return [await fn(), text]; } finally { process.stderr.write = keep; } }
const gone = async (pid) => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };
// #743 helpers. svcMain/svcOwn: the person's and a throwaway install's service state in this HOME. kenv: a sandbox where an automatic start is
// allowed (temp HOME plus LOKI_CONTROL_ALLOW_TMP=1). quiet: stderr and stdout swallowed. sup: superviseChild seams with a scripted list of exits.
const disc = await import(join(ROOT, "packages/control-plane/src/shipper/discover.ts"));
const svcMain = join(HOME, ".loki/control/service.json"), svcOwn = join(HOME, ".loki/control/service.throwaway.json");
mkdirSync(join(HOME, ".loki/control"), { recursive: true });
const kenv = () => ({ ...env(), LOKI_CONTROL_ALLOW_TMP: "1" });
async function quiet(fn) { const e = process.stderr.write, o = process.stdout.write; process.stderr.write = () => true; process.stdout.write = () => true; try { return await fn(); } finally { process.stderr.write = e; process.stdout.write = o; } }
function sup(exits, o = {}) {
  const r = { spawns: 0, sleeps: [], state: { stopped: null, failed: null, restarts: [], pending: null } };
  let t = Date.parse("2026-11-29T00:00:00Z");
  r.deps = {
    spawn: () => { const code = exits[r.spawns++] ?? 0; t += o.gapMs ?? 1000; return { exited: Promise.resolve({ code, signal: null }), kill: () => {} }; },
    sleep: async (ms, cut) => { r.sleeps.push(ms); o.onSleep?.(r.state); t += ms; void cut; },
    now: () => t, readState: () => r.state, writeState: (p) => { Object.assign(r.state, typeof p === "function" ? p(r.state) : p); },
    stopping: o.stopping ?? (() => false), log: () => {}, ...(o.max !== undefined ? { max: o.max } : {}),
  };
  return r;
}

// hub-port helpers. denv: the default port is a free test port (LOKI_CONTROL_DEFAULT_PORT), never 47821, and no LOKI_CONTROL_PORT (that would be
// an explicit port). hubStart: a real `loki control serve` wrapper from this checkout, recorded in `mine` with its server. oldHub: /health exactly as
// an 11.212.0 Hub answers it (no db), its keeper a process this file started; it stops answering once that keeper is gone.
const freePort = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") }); const p = s.port; s.stop(true); return p === 47821 ? freePort() : p; };
const denv = (port) => { if (port === 47821) throw new Error("a test must never use port 47821"); return { LOKI_CONTROL_FROM_SOURCE: "1", HOME, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", TMPDIR: process.env.TMPDIR ?? HOME, PATH: process.env.PATH, LOKI_CONTROL: "1", LOKI_CONTROL_DEFAULT_PORT: String(port), LOKI_CONTROL_AUTOINGEST: "0", LOKI_NO_BROWSER: "1", LOKI_CONTROL_ORPHAN_CHECK_MS: "500", LOKI_CONTROL_START_WAIT_MS: "30000" }; };
const health = async (url) => { try { const h = await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })).json(); return h?.service === "loki-control" ? h : null; } catch { return null; } };
const recPid = () => { try { return JSON.parse(readFileSync(join(HOME, ".loki/control/instance.json"), "utf8")).pid; } catch { return null; } };
const cliArgv = (args) => ["bun", "--no-env-file", "--config=/dev/null", join(ROOT, "loki-ts/src/cli.ts"), ...args];
/** Runs one CLI command to its end, at most 30 s: a `serve` that wrongly starts a second Hub runs in the foreground, so it is stopped (code "timeout"). */
async function cliRun(e, ...args) {
  const p = Bun.spawn(cliArgv(args), { cwd: HOME, env: e, stdin: "ignore", stdout: "pipe", stderr: "pipe" }); mine.push(p.pid);
  let late = false; const t = setTimeout(() => { late = true; try { p.kill("SIGTERM"); } catch { /* gone */ } }, 30_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); clearTimeout(t);
  return { out, err, code: late ? "timeout" : code };
}
async function hubStart(e, ...args) {
  const log = join(HOME, `hub.${process.hrtime.bigint()}.log`), fd = openSync(log, "a"), argv = cliArgv(args);
  const p = spawn(argv[0], argv.slice(1), { cwd: HOME, env: e, stdio: ["ignore", fd, fd] }); closeSync(fd); mine.push(p.pid);
  const text = () => { try { return readFileSync(log, "utf8"); } catch { return ""; } };
  const r = { pid: p.pid, url: null, server: null, why: () => text().slice(-400) };
  for (let i = 0; i < 300 && alive(p.pid) && !r.url; i++) {
    const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(text()), h = m ? await health(m[1]) : null;
    if (h && h.keeper_pid === p.pid) { r.url = m[1]; r.server = h.pid; mine.push(h.pid); } else await new Promise((res) => setTimeout(res, 100));
  }
  return r;
}
async function hubStop(r) { if (!r) return; for (const pid of [r.pid, r.server]) if (pid && alive(pid)) { process.kill(pid, "SIGTERM"); if (!(await gone(pid))) process.kill(pid, "SIGKILL"); } }
function oldHub(port, o = {}) {
  const k = o.ignoreTerm ? spawn("sh", ["-c", "trap '' TERM; echo ready; exec sleep 300"], { stdio: ["ignore", "pipe", "ignore"] }) : spawn("sleep", ["300"], { stdio: "ignore" }); mine.push(k.pid);
  const ready = o.ignoreTerm ? new Promise((res) => { k.stdout.once("data", () => res()); setTimeout(res, 5000); }) : Promise.resolve();
  const srv = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/health" ? Response.json({ service: "loki-control", pid: k.pid, install_path: join(ROOT, "packages/control-plane/dist"), version: "11.212.0", installed_version: "11.212.1", ui: true, keeper_pid: k.pid, supervised: true }) : new Response("not found", { status: 404 })) });
  const t = setInterval(() => { if (!alive(k.pid)) { srv.stop(true); clearInterval(t); } }, 50);
  return { keeper: k.pid, ready, stop: () => { clearInterval(t); srv.stop(true); if (alive(k.pid)) process.kill(k.pid, "SIGKILL"); } };
}
const logListening = (port) => appendFileSync(join(HOME, ".loki/control/serve.log"), `loki-control listening on http://127.0.0.1:${port}/\n`);

const legs = {
  // The founder's case: the install the server was started from was deleted; /health still answers, same version.
  "stale-install-gone-is-replaced": async () => {
    const dir = install(); rmSync(dir, { recursive: true });
    const s = standIn({ version: "9.9.9", install_path: join(dir, "packages/control-plane/src/server") }, { version: "9.9.9", install_path: dir });
    try {
      const [url, err] = await withStderr(() => control.liveControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 4000 }));
      if (url !== null) return `a server whose install is gone was reused: ${url}`;
      if (!(await gone(s.pid))) return "the stale server's recorded PID was not stopped";
      return /no longer exists/.test(err) ? null : `the reason was not printed: ${err}`;
    } finally { s.stop(); }
  },
  "version-mismatch-is-replaced": async () => {
    const dir = install();
    const s = standIn({ version: "1.0.0", install_path: join(dir, "packages/control-plane/src/server"), ui: true }, { version: "1.0.0", install_path: dir });
    try {
      const [url, err] = await withStderr(() => control.liveControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 4000 }));
      if (url !== null) return `a server of another version was reused: ${url}`;
      if (!(await gone(s.pid))) return "the old server's recorded PID was not stopped";
      return /running 1\.0\.0, installed 9\.9\.9/.test(err) ? null : `the reason was not printed: ${err}`;
    } finally { s.stop(); }
  },
  "healthy-matching-is-reused": async () => {
    const dir = install();
    const s = standIn({ version: "9.9.9", install_path: join(dir, "packages/control-plane/src/server"), ui: true }, { version: "9.9.9", install_path: dir });
    try {
      const [url, err] = await withStderr(() => control.liveControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 1000 }));
      if (url !== s.url) return `want ${s.url}, got ${url}`;
      if (!alive(s.pid)) return "a healthy matching server was stopped";
      return err === "" ? null : `it printed: ${err}`;
    } finally { s.stop(); }
  },
  // The dashboard page is gone from the server's install (a half-removed install). Replaced when this install has the page; when
  // this install has none either (a checkout with no UI build) there is nothing better to start, so it is reused.
  "missing-page-is-replaced": async () => {
    for (const [ownUi, reuse] of [[true, false], [false, true]]) {
      const dir = install(false);
      const s = standIn({ version: "9.9.9", install_path: join(dir, "packages/control-plane/src/server"), ui: false }, { version: "9.9.9", install_path: dir });
      try {
        const [url] = await withStderr(() => control.liveControlPlane(env(), { current: "9.9.9", ownUi, waitMs: 4000 }));
        if (reuse ? url !== s.url : url !== null) return `this install ${ownUi ? "has" : "has no"} dashboard page: got ${url}`;
        if (reuse ? !alive(s.pid) : !(await gone(s.pid))) return `this install ${ownUi ? "has" : "has no"} dashboard page: the server was ${reuse ? "stopped" : "left running"}`;
      } finally { s.stop(); }
    }
    return null;
  },
  // An explicit LOKI_CONTROL_URL is the operator's server: used as it is, never stopped. LOKI_CONTROL=0 finds nothing and stops nothing.
  "explicit-url-and-off-switch-stop-nothing": async () => {
    const dir = install(); rmSync(dir, { recursive: true });
    const s = standIn({ version: "1.0.0", install_path: dir }, { version: "1.0.0", install_path: dir });
    try {
      const [a] = await withStderr(() => control.liveControlPlane({ ...env(), LOKI_CONTROL_URL: `${s.url}/` }, { current: "9.9.9", ownUi: true, waitMs: 500 }));
      const [b] = await withStderr(() => control.liveControlPlane({ ...env(), LOKI_CONTROL: "0" }, { current: "9.9.9", ownUi: true, waitMs: 500 }));
      if (a !== s.url) return `LOKI_CONTROL_URL: want ${s.url}, got ${a}`;
      if (b !== null) return `LOKI_CONTROL=0: want null, got ${b}`;
      return alive(s.pid) ? null : "the server was stopped";
    } finally { s.stop(); }
  },
  // A server that answers on the configured port but has no record (instance.json is gone): reused when it is this install's, and
  // when it is stale it is neither reused nor signalled, since only a PID recorded in instance.json is ever stopped.
  "no-record-is-never-signalled": async () => {
    for (const [version, reuse] of [["9.9.9", true], ["1.0.0", false]]) {
      const dir = install(), s = standIn({ version, install_path: join(dir, "packages/control-plane/src/server"), ui: true });
      rmSync(join(HOME, ".loki/control/instance.json"), { force: true });
      try {
        const [url] = await withStderr(() => control.liveControlPlane({ ...env(), LOKI_CONTROL_PORT: String(new URL(s.url).port) }, { current: "9.9.9", ownUi: true, waitMs: 500 }));
        if (url !== (reuse ? s.url : null)) return `version ${version}: got ${url}`;
        await new Promise((r) => setTimeout(r, 300));
        if (!alive(s.pid)) return `version ${version}: a process with no record was stopped`;
      } finally { s.stop(); }
    }
    return null;
  },
  // An install in a throwaway path (a test or CI install; said here with LOKI_CONTROL_THROWAWAY_INSTALL=1) of another version meets the
  // person's healthy recorded dashboard: it must not signal it and must not rewrite its record. It starts its own on another port, finds
  // it again on the next call, and its `control stop` stops only its own. This leg runs the real commands (a real server on a free port).
  "throwaway-install-leaves-the-real-dashboard-alone": async () => {
    const dir = install(), s = standIn({ version: "0.0.1", install_path: join(dir, "packages/control-plane/src/server"), ui: true }, { version: "0.0.1", install_path: dir });
    const rec = join(HOME, ".loki/control/instance.json"), own = join(HOME, ".loki/control/instance.throwaway.json"), before = readFileSync(rec, "utf8");
    const cli = async (...args) => { const p = Bun.spawn(["bun", "--no-env-file", "--config=/dev/null", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { cwd: HOME, env: { ...env(), LOKI_CONTROL_THROWAWAY_INSTALL: "1", LOKI_CONTROL_AUTOINGEST: "0", LOKI_CONTROL_START_WAIT_MS: "30000", LOKI_NO_BROWSER: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }); const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { out, err, code }; };
    let ownPid = null;
    try {
      const a = await cli("open", "--no-open"), url = a.out.split("\n")[0];
      try { ownPid = JSON.parse(readFileSync(own, "utf8")).pid; } catch { /* reported below */ }
      if (a.code !== 0 || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return `control open: exit ${a.code}, printed "${a.out.slice(0, 200)}" ${a.err.slice(0, 200)}`;
      if (url === `${s.url}/` || url.includes(":47821/")) return `it used ${url} (the recorded dashboard is ${s.url})`;
      if (!alive(s.pid)) return "the recorded dashboard of the other install was stopped";
      if (readFileSync(rec, "utf8") !== before) return "instance.json was rewritten";
      if (!Number.isInteger(ownPid) || !alive(ownPid)) return "its own server is not recorded in instance.throwaway.json";
      const b = await cli("open", "--no-open"); if (b.out.split("\n")[0] !== url || /Started the dashboard/.test(b.out)) return `a second call did not reuse its own server: ${b.out.slice(0, 200)}`;
      const c = await cli("stop"); if (c.code !== 0 || !(await gone(ownPid))) return `control stop: exit ${c.code}, its own server ${alive(ownPid) ? "still runs" : "stopped"}: ${c.out}${c.err}`;
      if (!alive(s.pid) || readFileSync(rec, "utf8") !== before) return "control stop touched the other install's dashboard or its record";
      return null;
    } finally {
      // whatever went wrong, the real server this leg started must not outlive it: it is the process either record names that is not the stand-in
      for (const f of [own, rec]) { try { const r = JSON.parse(readFileSync(f, "utf8")); if (Number.isInteger(r.pid) && r.pid !== s.pid && r.install_path === ROOT && alive(r.pid)) { process.kill(r.pid, "SIGTERM"); await gone(r.pid); } } catch { /* no such record */ } }
      s.stop(); rmSync(own, { force: true });
    }
  },
  // The server itself: a page request after its dashboard page or its whole install was removed gets one plain sentence, never a raw
  // file error, and the server is told to stop only when the whole install is gone.
  "server-answers-a-missing-install-in-plain-words": async () => {
    const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
    const dir = install(); let stops = 0;
    const { app, close } = createApp({ dbPath: ":memory:", uiDir: join(dir, "packages/control-plane/ui/dist"), installDir: dir, onInstallGone: () => { stops++; } });
    try {
      const get = async (p) => { const r = await app.fetch(new Request(`http://127.0.0.1${p}`)); return { status: r.status, text: await r.text() }; };
      const ok = await get("/"); if (ok.status !== 200 || !ok.text.includes("dashboard")) return `with the page on disk: ${ok.status} ${ok.text.slice(0, 80)}`;
      if (JSON.parse((await get("/health")).text).ui !== true) return "/health does not report ui: true";
      rmSync(join(dir, "packages/control-plane/ui/dist/index.html"));
      const half = await get("/"); if (half.status !== 503 || !/no longer exists in full/.test(half.text) || /ENOENT/.test(half.text) || stops !== 0) return `page removed: ${half.status} "${half.text.trim()}" stops=${stops}`;
      rmSync(dir, { recursive: true });
      const none = await get("/runs/x"); if (none.status !== 503 || !none.text.startsWith("This dashboard was started from an install that no longer exists; run `loki dashboard`") || stops !== 1) return `install removed: ${none.status} "${none.text.trim()}" stops=${stops}`;
      if (JSON.parse((await get("/health")).text).ui !== false) return "/health still reports ui: true";
      return (await get("/v1/runs")).status === 200 ? null : "the API stopped answering";
    } finally { close(); }
  },
  // `loki control open` and the o key share ensureControlPlane: nothing running, so one is started (the start is recorded here, not real)
  // in the given directory with the browser switched off for the server itself, and its URL comes back once it answers.
  "none-running-so-one-is-started": async () => {
    const dir = install(), calls = []; let s = null;
    try {
      const [r] = await withStderr(() => control.ensureControlPlane(env(), { current: "9.9.9", ownUi: true, cwd: dir, waitMs: 3000, startImpl: (argv, o) => { calls.push({ argv, o }); s = standIn({ version: "9.9.9", install_path: dir, ui: true }, { version: "9.9.9", install_path: dir }); return s.pid; } }));
      if (calls.length !== 1) return `the server was started ${calls.length} times, want 1`;
      const { argv, o } = calls[0];
      if (argv.slice(-2).join(" ") !== "control serve" || argv[0] !== "bun") return `started with: ${argv.join(" ")}`;
      if (o.cwd !== dir || o.env.LOKI_NO_BROWSER !== "1" || o.env.HOME !== HOME || !o.log.startsWith(join(HOME, ".loki/control"))) return `started with cwd ${o.cwd}, LOKI_NO_BROWSER=${o.env.LOKI_NO_BROWSER}, log ${o.log}`;
      return r.url === s.url && r.started === true ? null : `got ${JSON.stringify(r)}, want ${s.url} started`;
    } finally { s?.stop(); }
  },
  // The founder's case end to end: the stale server is stopped and the caller's own is started in its place.
  "stale-one-is-stopped-and-a-new-one-started": async () => {
    const dead = install(); rmSync(dead, { recursive: true });
    const old = standIn({ version: "9.9.9", install_path: join(dead, "packages/control-plane/src/server") }, { version: "9.9.9", install_path: dead });
    const dir = install(); let fresh = null, starts = 0;
    try {
      const [r] = await withStderr(() => control.ensureControlPlane(env(), { current: "9.9.9", ownUi: true, cwd: dir, waitMs: 3000, startImpl: () => { starts++; fresh = standIn({ version: "9.9.9", install_path: dir, ui: true }, { version: "9.9.9", install_path: dir }); return fresh.pid; } }));
      if (!(await gone(old.pid))) return "the stale server was left running";
      return starts === 1 && r.url === fresh.url && r.url !== old.url ? null : `starts=${starts}, got ${r.url}, stale was ${old.url}`;
    } finally { old.stop(); fresh?.stop(); }
  },
  // It cannot start: one short reason each time, never a hang, and LOKI_CONTROL=0 starts nothing.
  "cannot-start-gives-one-short-reason": async () => {
    const reason = async (e, o) => { try { await withStderr(() => control.ensureControlPlane(e, { current: "9.9.9", ownUi: true, ...o })); return "(no error)"; } catch (x) { return x.message; } };
    let starts = 0; const t0 = Date.now();
    const off = await reason({ ...env(), LOKI_CONTROL: "0" }, { startImpl: () => { starts++; return undefined; } });
    if (off !== "the Control Plane is off (LOKI_CONTROL=0)" || starts !== 0) return `LOKI_CONTROL=0: "${off}", starts=${starts}`;
    const died = await reason(env(), { waitMs: 3000, startImpl: () => { const c = spawn("true", [], { stdio: "ignore" }); return c.pid; } });
    if (!/^it stopped as it started \(see ~\/\.loki\/control\/serve\.log\)$/.test(died)) return `a server that exits at once: "${died}"`;
    const idle = spawn("sleep", ["300"], { stdio: "ignore" }); mine.push(idle.pid);
    const mute = await reason(env(), { waitMs: 700, startImpl: () => idle.pid });
    process.kill(idle.pid, "SIGKILL");
    if (!/^it did not answer within 1 s \(see ~\/\.loki\/control\/serve\.log\)$/.test(mute)) return `a server that never answers: "${mute}"`;
    const thrown = await reason(env(), { startImpl: () => { throw new Error("spawn bun ENOENT"); } });
    if (thrown !== "it could not be started (spawn bun ENOENT)") return `a start that throws: "${thrown}"`;
    return Date.now() - t0 < 8000 ? null : `the four failures took ${Date.now() - t0} ms`;
  },
  // When a browser is opened and with what: argv only, and never under an opt-out, CI, SSH, no terminal or no display.
  "browser-rules": () => {
    const url = "http://127.0.0.1:1234/#/runs/abcdef0123456789/e10-run-1", have = () => "/usr/bin/x", mac = { platform: "darwin", tty: true, which: have }, lin = { platform: "linux", tty: true, which: have };
    const rows = [
      ["macOS", {}, mac, ["open", url]], ["Linux with a display", { DISPLAY: ":0" }, lin, ["xdg-open", url]], ["Linux on Wayland", { WAYLAND_DISPLAY: "wayland-0" }, lin, ["xdg-open", url]],
      ["Windows", {}, { platform: "win32", tty: true, which: have }, ["cmd", "/c", "start", "", url]],
      ["LOKI_NO_BROWSER=1", { LOKI_NO_BROWSER: "1" }, mac, null], ["LOKI_NO_AUTO_OPEN=1", { LOKI_NO_AUTO_OPEN: "1" }, mac, null], ["LOKI_HEADLESS=1", { LOKI_HEADLESS: "1" }, mac, null],
      ["CI", { CI: "true" }, mac, null], ["SSH", { SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" }, mac, null], ["no terminal", {}, { ...mac, tty: false }, null],
      ["Linux, no display", {}, lin, null], ["no opener on PATH", {}, { ...mac, which: () => null }, null],
    ];
    for (const [name, e, o, want] of rows) { const got = control.browserArgv(url, e, o); if (JSON.stringify(got) !== JSON.stringify(want)) return `${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`; }
    for (const bad of ["http://127.0.0.1:1/ a", "http://127.0.0.1:1/\"x", "file:///etc/passwd", "http://127.0.0.1:1/&calc", "javascript:alert(1)"]) if (control.browserArgv(bad, {}, mac) !== null) return `a browser would be opened for ${bad}`;
    const spawned = [];
    if (control.openBrowser(url, {}, { ...mac, spawnImpl: (a) => spawned.push(a) }) !== true || spawned.length !== 1 || spawned[0].join(" ") !== `open ${url}`) return `openBrowser spawned ${JSON.stringify(spawned)}`;
    if (control.openBrowser(url, { LOKI_NO_BROWSER: "1" }, { ...mac, spawnImpl: (a) => spawned.push(a) }) !== false || spawned.length !== 1) return "openBrowser spawned something under LOKI_NO_BROWSER=1";
    return control.openBrowser(url, {}, { ...mac, spawnImpl: () => { throw new Error("ENOENT"); } }) === false ? null : "an opener that cannot start was reported as opened";
  },

  // ---- #743: the wrapper keeps its server up (superviseChild, with seams: no real time, no real process) ----
  "keeper-respawns-a-crashed-child": async () => {
    const r = sup([1, 0]);
    const code = await cp.superviseChild(r.deps);
    if (code !== 0 || r.spawns !== 2) return `exit ${code}, ${r.spawns} spawns (want 0 and 2: one crash, one respawn that ended cleanly)`;
    return r.state.restarts.length === 1 && r.state.restarts[0].exit === 1 && r.state.failed === null ? null : `state ${JSON.stringify(r.state)}`;
  },
  "backoff-doubles-and-the-6th-crash-gives-up": async () => {
    const r = sup([1, 1, 1, 1, 1, 1, 1, 1]);
    const code = await cp.superviseChild(r.deps);
    if (JSON.stringify(r.sleeps) !== "[1000,2000,4000,8000,16000]") return `backoff ${JSON.stringify(r.sleeps)}`;
    if (code !== 1 || r.spawns !== 6) return `exit ${code} after ${r.spawns} spawns (want 1 after 6)`;
    return r.state.failed && /stopped after 5 restarts in 10 minutes \(last exit 1\)/.test(r.state.failed.reason) && r.state.pending === null ? null : `failed ${JSON.stringify(r.state.failed)}`;
  },
  "a-day-allows-20-crashes": async () => {
    const r = sup(Array(30).fill(1), { gapMs: 11 * 60_000 }); // spaced so the 10-minute cap never trips
    const code = await cp.superviseChild(r.deps);
    return code === 1 && r.spawns === 21 && /stopped after 20 restarts in 24 hours/.test(r.state.failed?.reason ?? "") ? null : `exit ${code} after ${r.spawns} spawns, failed ${JSON.stringify(r.state.failed)}`;
  },
  "exit-0-and-exit-2-are-never-respawned": async () => {
    const a = sup([0]), b = sup([2]);
    const [ca, cb] = [await cp.superviseChild(a.deps), await cp.superviseChild(b.deps)];
    if (ca !== 0 || a.spawns !== 1 || a.state.failed) return `exit 0: wrapper ${ca}, ${a.spawns} spawns`;
    return cb === 2 && b.spawns === 1 && /would not fix/.test(b.state.failed?.reason ?? "") && !/configuration/.test(b.state.failed.reason) ? null : `exit 2: wrapper ${cb}, ${b.spawns} spawns, ${JSON.stringify(b.state.failed)}`;
  },
  "a-requested-restart-is-not-a-crash": async () => {
    const r = sup([75, 75, 75, 75, 75, 75, 75, 0]);
    const code = await cp.superviseChild(r.deps);
    return code === 0 && r.spawns === 8 && r.state.failed === null && r.state.restarts.filter((x) => x.requested).length === 7 && r.sleeps.every((ms) => ms === 200) ? null : `exit ${code}, ${r.spawns} spawns, sleeps ${JSON.stringify(r.sleeps)}, ${JSON.stringify(r.state)}`;
  },
  "a-stop-during-the-backoff-prevents-the-respawn": async () => {
    let stopping = false;
    const r = sup([1, 1], { onSleep: () => { stopping = true; }, stopping: () => stopping });
    const code = await cp.superviseChild(r.deps);
    return code === 0 && r.spawns === 1 ? null : `exit ${code}, ${r.spawns} spawns after a stop during the wait`;
  },
  "a-stop-record-prevents-the-respawn": async () => {
    const r = sup([1, 1], { onSleep: (st) => { st.stopped = { at: new Date().toISOString(), by: "cli" }; } });
    const code = await cp.superviseChild(r.deps);
    return code === 0 && r.spawns === 1 ? null : `exit ${code}, ${r.spawns} spawns after a stop record`;
  },
  "restarts-off-gives-up-at-the-first-crash": async () => {
    const r = sup([1, 1], { max: 0 });
    const code = await cp.superviseChild(r.deps);
    return code === 1 && r.spawns === 1 && /restarts are off/.test(r.state.failed?.reason ?? "") ? null : `exit ${code}, ${r.spawns} spawns, ${JSON.stringify(r.state.failed)}`;
  },

  // ---- #743: a user stop is recorded first, kept, and never crosses from a test install to the person's ----
  "control-stop-records-the-stop-before-the-signal": async () => {
    rmSync(svcMain, { force: true });
    const none = await quiet(() => cp.stopControlPlane(env(), { throwaway: false }));
    if (none !== 0 || disc.readService(svcMain).stopped?.by !== "cli") return `with nothing running: exit ${none}, ${JSON.stringify(disc.readService(svcMain).stopped)}`;
    rmSync(svcMain, { force: true });
    const dir = install(), s = standIn({ version: "9.9.9", install_path: dir, ui: true }, { version: "9.9.9", install_path: dir });
    try {
      let seen = "unset";
      const code = await quiet(() => cp.stopControlPlane(env(), { throwaway: false, waitMs: 3000, kill: (pid, sig) => { seen = disc.readService(svcMain).stopped?.by ?? "none"; process.kill(pid, sig); } }));
      if (code !== 0 || !(await gone(s.pid))) return `exit ${code}, stand-in ${alive(s.pid) ? "still runs" : "stopped"}`;
      return seen === "cli" ? null : `when the signal was sent the stop record read: ${seen}`;
    } finally { s.stop(); rmSync(svcMain, { force: true }); }
  },
  "a-second-stop-writer-keeps-the-first": async () => {
    rmSync(svcMain, { force: true });
    await quiet(() => cp.stopControlPlane(env(), { throwaway: false }));
    await quiet(() => cp.stopControlPlane(env(), { throwaway: false, by: "signal" }));
    const by = disc.readService(svcMain).stopped?.by; rmSync(svcMain, { force: true });
    return by === "cli" ? null : `stopped.by is ${by}, want cli`;
  },
  "a-throwaway-stop-never-touches-the-persons-stop-record": async () => {
    const tenv = { ...env(), LOKI_CONTROL_THROWAWAY_INSTALL: "1" }, before = `${JSON.stringify({ stopped: null, failed: null, restarts: [] })}\n`;
    const dir = install(), s = standIn({ version: "0.0.1", install_path: dir, ui: true }, { version: "0.0.1", install_path: dir });
    try {
      for (const live of [true, false]) {
        if (!live) s.stop(); // no live record at all: recordFile falls back to instance.json, the state file must not
        writeFileSync(svcMain, before); rmSync(svcOwn, { force: true });
        await quiet(() => cp.stopControlPlane(tenv, { waitMs: 500 }));
        if (readFileSync(svcMain, "utf8") !== before) return `${live ? "with" : "without"} a live record: service.json changed: ${readFileSync(svcMain, "utf8")}`;
        if (disc.readService(svcOwn).stopped?.by !== "cli") return `${live ? "with" : "without"} a live record: service.throwaway.json has no stop`;
        if (live && !alive(s.pid)) return "the other install's dashboard was stopped";
      }
      writeFileSync(svcMain, `${JSON.stringify({ stopped: { at: "2026-11-29T00:00:00Z", by: "cli" }, failed: null, restarts: [] })}\n`);
      cp.clearStop(tenv); // what a throwaway `control open` or `loki start` does first
      return disc.readService(svcMain).stopped?.by === "cli" ? null : "a throwaway start cleared the person's stop";
    } finally { s.stop(); rmSync(svcMain, { force: true }); rmSync(svcOwn, { force: true }); }
  },
  "stop-and-replace-refuse-a-pid-the-server-does-not-name": async () => {
    const dir = install();
    const s = standIn({ version: "1.0.0", install_path: dir, ui: true, keeper_pid: 999_999 }, { version: "1.0.0", install_path: dir });
    try {
      let signals = 0;
      const kill = () => { signals++; };
      const stop = await quiet(() => cp.stopControlPlane(env(), { throwaway: false, waitMs: 300, kill }));
      const repl = await quiet(() => cp.restartStaleControlPlane(env(), "9.9.9", { throwaway: false, ownUi: true, waitMs: 300, kill }));
      if (stop !== 1 || repl !== null || signals !== 0) return `stop exit ${stop}, replace ${repl}, ${signals} signals`;
      return alive(s.pid) ? null : "the stand-in's process was stopped";
    } finally { s.stop(); rmSync(svcMain, { force: true }); }
  },
  "a-stale-replacement-announces-itself": async () => {
    rmSync(svcMain, { force: true });
    const dir = install(), s = standIn({ version: "1.0.0", install_path: dir, ui: true, keeper_pid: null }, { version: "1.0.0", install_path: dir, supervised: true, state_file: svcMain });
    try {
      const repl = await quiet(() => cp.restartStaleControlPlane(env(), "9.9.9", { throwaway: false, ownUi: true, waitMs: 3000 }));
      const st = disc.readService(svcMain);
      if (repl !== s.pid || !(await gone(s.pid))) return `replace returned ${repl}`;
      return st.replacing && Date.now() - Date.parse(st.replacing) < 15_000 && st.stopped === null ? null : `state ${JSON.stringify(st)}`;
    } finally { s.stop(); rmSync(svcMain, { force: true }); }
  },
  "a-wrapper-waiting-to-restart-is-not-doubled": async () => {
    rmSync(svcMain, { force: true });
    const w = spawn("sleep", ["300"], { stdio: "ignore" }); mine.push(w.pid);
    writeFileSync(join(HOME, ".loki/control/instance.json"), `${JSON.stringify({ pid: w.pid, port: 9, url: "http://127.0.0.1:9", install_path: ROOT, supervised: true, state_file: svcMain })}\n`);
    disc.writeService(svcMain, { pending: { at: new Date(Date.now() + 2000).toISOString(), pid: w.pid } });
    let starts = 0;
    const startImpl = () => { starts++; return undefined; };
    try {
      const k = await cp.keepControlPlane(kenv(), { repoDir: HOME, why: "tick", throwaway: false, startImpl });
      let why = "";
      try { await quiet(() => control.ensureControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 400, startImpl })); } catch (e) { why = e.message; }
      if (k.action !== "restarting" || starts !== 0 || !/restarting after a crash/.test(why)) return `tick ${JSON.stringify(k)}, ensure "${why}", ${starts} starts`;
      let signals = 0;
      setTimeout(() => process.kill(w.pid, "SIGKILL"), 300); // the wrapper reads the stop after its wait and exits by itself
      const code = await quiet(() => cp.stopControlPlane(env(), { throwaway: false, waitMs: 3000, kill: () => { signals++; } }));
      return code === 0 && signals === 0 ? null : `stop during the wait: exit ${code}, ${signals} signals`;
    } finally { if (alive(w.pid)) process.kill(w.pid, "SIGKILL"); rmSync(join(HOME, ".loki/control/instance.json"), { force: true }); rmSync(svcMain, { force: true }); }
  },

  // ---- #743: what one `loki start` does (keepControlPlane): refused for tests, never replaces another install's, a tick replaces none ----
  "keep-refuses-tests-temp-and-throwaway": async () => {
    let starts = 0;
    const startImpl = () => { starts++; return undefined; };
    const real = "/nonexistent-home-743", repo = "/nonexistent-home-743/projects/app";
    const rows = [
      ["LOKI_CONTROL=0", { ...env(), LOKI_CONTROL: "0" }, {}], ["LOKI_CONTROL_AUTOSTART=0", { ...env(), LOKI_CONTROL_AUTOSTART: "0" }, {}], ["LOKI_CONTROL_URL", { ...env(), LOKI_CONTROL_URL: "http://127.0.0.1:9" }, {}],
      ["throwaway install", env(), { throwaway: true, repoDir: repo, origin: null }], ["temp repo", env(), { throwaway: false, repoDir: HOME, origin: null }],
      ["fixture origin", env(), { throwaway: false, repoDir: repo, origin: "git@github.com:acme/widget.git" }], ["CI", { ...env(), CI: "true" }, { throwaway: false, repoDir: repo, origin: null }],
      ["ALLOW_TMP, real HOME, throwaway install", { ...env(), HOME: real, LOKI_CONTROL_ALLOW_TMP: "1" }, { throwaway: true, repoDir: repo, origin: null }],
      ["ALLOW_TMP, real HOME, temp repo", { ...env(), HOME: real, LOKI_CONTROL_ALLOW_TMP: "1" }, { throwaway: false, repoDir: HOME, origin: null }],
      ["ALLOW_TMP, real HOME, fixture origin", { ...env(), HOME: real, LOKI_CONTROL_ALLOW_TMP: "1" }, { throwaway: false, repoDir: repo, origin: "https://github.com/acme/widget" }],
      ["ALLOW_TMP, real HOME, CI", { ...env(), HOME: real, LOKI_CONTROL_ALLOW_TMP: "1", CI: "true" }, { throwaway: false, repoDir: repo, origin: null }],
    ];
    for (const [name, e, o] of rows) for (const why of ["start", "tick"]) {
      const r = await quiet(() => cp.keepControlPlane(e, { repoDir: HOME, why, startImpl, current: "9.9.9", ownUi: true, waitMs: 300, ...o }));
      if (r.action !== "refused") return `${name} (${why}): ${JSON.stringify(r)}`;
    }
    if (starts !== 0) return `${starts} starts`;
    let s = null; // and the same machinery does start one in a sandbox (temp HOME, ALLOW_TMP=1), so the table above is not vacuous
    try {
      const r = await quiet(() => cp.keepControlPlane(kenv(), { repoDir: HOME, why: "start", throwaway: false, current: "9.9.9", ownUi: true, waitMs: 3000, startImpl: () => { starts++; s = standIn({ version: "9.9.9", install_path: ROOT, ui: true }, { version: "9.9.9", install_path: ROOT }); return s.pid; } }));
      return r.action === "started" && starts === 1 ? null : `sandbox start: ${JSON.stringify(r)}, ${starts} starts`;
    } finally { s?.stop(); }
  },
  "start-clears-a-stop-and-a-tick-honours-it": async () => {
    let starts = 0, s = null;
    const startImpl = () => { starts++; s = standIn({ version: "9.9.9", install_path: ROOT, ui: true }, { version: "9.9.9", install_path: ROOT }); return s.pid; };
    const o = { repoDir: HOME, throwaway: false, current: "9.9.9", ownUi: true, waitMs: 3000, startImpl };
    try {
      disc.writeService(svcMain, { stopped: { at: new Date().toISOString(), by: "cli" } });
      const t = await quiet(() => cp.keepControlPlane(kenv(), { ...o, why: "tick" }));
      if (t.action !== "refused" || starts !== 0) return `tick under a stop: ${JSON.stringify(t)}, ${starts} starts`;
      disc.writeService(svcMain, { stopped: null, failed: { at: new Date().toISOString(), reason: "stopped after 5 restarts in 10 minutes (last exit 1)" } });
      const f = await quiet(() => cp.keepControlPlane(kenv(), { ...o, why: "tick" }));
      if (f.action !== "refused" || starts !== 0) return `tick after a give-up: ${JSON.stringify(f)}, ${starts} starts`;
      disc.writeService(svcMain, { stopped: { at: new Date().toISOString(), by: "cli" } });
      const st = await quiet(() => cp.keepControlPlane(kenv(), { ...o, why: "start" }));
      const after = disc.readService(svcMain);
      return st.action === "started" && starts === 1 && after.stopped === null && after.failed === null ? null : `start: ${JSON.stringify(st)}, ${starts} starts, ${JSON.stringify(after)}`;
    } finally { s?.stop(); rmSync(svcMain, { force: true }); }
  },
  "a-stop-between-a-ticks-decision-and-its-spawn-wins": async () => {
    rmSync(svcMain, { force: true });
    let starts = 0;
    const r = await quiet(() => cp.keepControlPlane(kenv(), { repoDir: HOME, why: "tick", throwaway: false, current: "9.9.9", ownUi: true, waitMs: 500, startImpl: () => { starts++; return undefined; }, afterDecide: () => { disc.writeService(svcMain, { stopped: { at: new Date().toISOString(), by: "cli" } }); } }));
    const st = disc.readService(svcMain); rmSync(svcMain, { force: true });
    return starts === 0 && st.stopped?.by === "cli" ? null : `${starts} starts, ${JSON.stringify(r)}, stop ${JSON.stringify(st.stopped)}`;
  },
  "another-installs-dashboard-is-used-and-never-signalled": async () => {
    const dir = install(), s = standIn({ version: "1.0.0", install_path: join(dir, "packages/control-plane/src/server"), ui: true }, { version: "1.0.0", install_path: dir });
    let starts = 0, signals = 0;
    try {
      for (const why of ["start", "tick"]) {
        const r = await quiet(() => cp.keepControlPlane(kenv(), { repoDir: HOME, why, throwaway: false, current: "9.9.9", ownUi: true, waitMs: 500, startImpl: () => { starts++; return undefined; }, kill: () => { signals++; } }));
        if (r.action !== "reused" || r.url !== s.url) return `${why}: ${JSON.stringify(r)}`;
      }
      return starts === 0 && signals === 0 && alive(s.pid) ? null : `${starts} starts, ${signals} signals, alive ${alive(s.pid)}`;
    } finally { s.stop(); rmSync(svcMain, { force: true }); }
  },
  "this-installs-stale-one-is-replaced-on-start-only": async () => {
    const old = standIn({ version: "1.0.0", install_path: join(ROOT, "packages/control-plane/src/server"), ui: true }, { version: "1.0.0", install_path: ROOT });
    let starts = 0, fresh = null;
    const o = { repoDir: HOME, throwaway: false, current: "9.9.9", ownUi: true, waitMs: 3000, startImpl: () => { starts++; fresh = standIn({ version: "9.9.9", install_path: ROOT, ui: true }, { version: "9.9.9", install_path: ROOT }); return fresh.pid; } };
    try {
      const t = await quiet(() => cp.keepControlPlane(kenv(), { ...o, why: "tick" }));
      if (t.action !== "reused" || !alive(old.pid) || starts !== 0) return `tick: ${JSON.stringify(t)}, old alive ${alive(old.pid)}, ${starts} starts`;
      const st = await quiet(() => cp.keepControlPlane(kenv(), { ...o, why: "start" }));
      if (!(await gone(old.pid))) return "start left this install's stale dashboard running";
      return st.action === "started" && starts === 1 ? null : `start: ${JSON.stringify(st)}, ${starts} starts`;
    } finally { old.stop(); fresh?.stop(); rmSync(svcMain, { force: true }); }
  },
  "two-concurrent-starts-start-one": async () => {
    let starts = 0, s = null;
    const startImpl = () => { starts++; s = standIn({ version: "9.9.9", install_path: ROOT, ui: true }, { version: "9.9.9", install_path: ROOT }); return s.pid; };
    try {
      const [a, b] = await quiet(() => Promise.all([0, 1].map(() => control.ensureControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 3000, startImpl }))));
      return starts === 1 && a.url === s.url && b.url === s.url && !existsSync(join(HOME, ".loki/control/start.lock")) ? null : `${starts} starts, ${a.url} ${b.url}`;
    } finally { s?.stop(); }
  },
  "a-dead-lock-holder-is-taken-over": async () => {
    const dead = spawn("true", [], { stdio: "ignore" }); await new Promise((r) => dead.on("exit", r));
    mkdirSync(join(HOME, ".loki/control/start.lock"), { recursive: true });
    writeFileSync(join(HOME, ".loki/control/start.lock/holder"), `${dead.pid} ${Date.now() - 5000}\n`);
    let starts = 0, s = null;
    try {
      const r = await quiet(() => control.ensureControlPlane(env(), { current: "9.9.9", ownUi: true, waitMs: 3000, startImpl: () => { starts++; s = standIn({ version: "9.9.9", install_path: ROOT, ui: true }, { version: "9.9.9", install_path: ROOT }); return s.pid; } }));
      return starts === 1 && r.started === true ? null : `${starts} starts, ${JSON.stringify(r)}`;
    } finally { s?.stop(); rmSync(join(HOME, ".loki/control/start.lock"), { recursive: true, force: true }); }
  },
  "a-failed-automatic-start-is-one-line": async () => {
    const lines = [];
    const stop = cp.startKeeping(kenv(), HOME, { throwaway: false, current: "9.9.9", ownUi: true, waitMs: 300, startImpl: () => { throw new Error("spawn bun ENOENT"); }, write: (t) => lines.push(t) });
    for (let i = 0; i < 40 && lines.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    stop();
    return lines.length === 1 && lines[0] === "loki: the dashboard did not start: it could not be started (spawn bun ENOENT) (log: ~/.loki/control/serve.log). The run continues. Start it: loki dashboard\n" ? null : `printed ${JSON.stringify(lines)}`;
  },
  "a-tick-starts-at-most-three-times": async () => {
    let starts = 0;
    const r = await quiet(() => cp.keepControlPlane(kenv(), { repoDir: HOME, why: "tick", starts: 3, throwaway: false, current: "9.9.9", ownUi: true, waitMs: 300, startImpl: () => { starts++; return undefined; } }));
    return r.action === "refused" && starts === 0 ? null : `${JSON.stringify(r)}, ${starts} starts`;
  },
  // rel-cpint: the container bind and token rule, decided by containerPublishPlan with injected probes (no Docker, no server).
  "container-bind-decision": async () => {
    const none = () => false, dockerenv = (p) => p === "/.dockerenv", podman = (p) => p === "/run/.containerenv";
    const errs = [];
    const want = (label, got, exp) => { if (JSON.stringify(got) !== JSON.stringify(exp)) errs.push(`${label}: ${JSON.stringify(got)}`); };
    want("outside a container, asked", cp.containerPublishPlan({}, { cwd: "/w", asked: true, exists: none }), null);
    want("LOKI_IN_CONTAINER=0 beats /.dockerenv", cp.containerPublishPlan({ LOKI_IN_CONTAINER: "0" }, { cwd: "/w", asked: true, exists: dockerenv }), null);
    want("in a container, not asked", cp.containerPublishPlan({}, { cwd: "/w", asked: false, exists: dockerenv }), null);
    want("an explicit LOKI_CONTROL_HOST is kept", cp.containerPublishPlan({ LOKI_CONTROL_HOST: "127.0.0.1" }, { cwd: "/w", asked: true, exists: dockerenv }), null);
    want("docker, asked", cp.containerPublishPlan({}, { cwd: "/w", asked: true, exists: dockerenv }), { host: "0.0.0.0", tokenFile: "/w/.loki/dashboard/control-token", publicUrl: null });
    want("podman, public URL", cp.containerPublishPlan({ LOKI_CONTROL_PUBLIC_URL: "http://localhost:47822/" }, { cwd: "/w", asked: true, exists: podman }), { host: "0.0.0.0", tokenFile: "/w/.loki/dashboard/control-token", publicUrl: "http://localhost:47822" });
    want("a public URL that is not plain http(s) is dropped", cp.containerPublishPlan({ LOKI_IN_CONTAINER: "1", LOKI_CONTROL_PUBLIC_URL: "javascript:alert(1)" }, { cwd: "/w", asked: true, exists: none })?.publicUrl, null);
    want("inContainer env 1", cp.inContainer({ LOKI_IN_CONTAINER: "1" }, none), true);
    want("asked: LOKI_START_API is not read", cp.dashboardAsked({ LOKI_START_API: "true" }), false);
    want("asked: LOKI_DASHBOARD=true", cp.dashboardAsked({ LOKI_DASHBOARD: "true" }), true);
    want("asked: unset or false", [cp.dashboardAsked({}), cp.dashboardAsked({ LOKI_DASHBOARD: "false" })], [false, false]);
    // compose and sandbox reach the server through loki start's keep call: a container run in its workspace must not be refused there
    want("keepRefusal: a container run in /workspace", cp.keepRefusal({ LOKI_IN_CONTAINER: "1", LOKI_DASHBOARD: "true" }, "/workspace", { throwaway: false, origin: null, tmpRoots: ["/tmp"] }), null);
    return errs.length ? errs.join("; ") : null;
  },
  "container-token-file": async () => {
    const w = tmp("cpint"), f = join(w, ".loki/dashboard/control-token");
    const t1 = cp.containerToken(f), mode = (await import("node:fs")).statSync(f).mode & 0o777;
    const gi = readFileSync(join(w, ".loki/.gitignore"), "utf8");
    const t2 = cp.containerToken(f);
    writeFileSync(f, "not a token\n");
    const t3 = cp.containerToken(f);
    const fs = await import("node:fs");
    fs.chmodSync(f, 0o000); // unreadable (as a file another owner left behind would be): replaced, never a hard failure
    let t4 = "", m4 = 0; try { t4 = cp.containerToken(f); m4 = fs.statSync(f).mode & 0o777; } catch (e) { t4 = `threw ${e.message}`; }
    const w2 = tmp("cpint-link"), f2 = join(w2, ".loki/dashboard/control-token");
    mkdirSync(join(w2, ".loki/dashboard"), { recursive: true });
    fs.symlinkSync(join(w2, "elsewhere"), f2);
    let refused = ""; try { cp.containerToken(f2); } catch (e) { refused = e.message; }
    rmSync(w, { recursive: true, force: true }); rmSync(w2, { recursive: true, force: true });
    if (!/^[0-9a-f]{64}$/.test(t1)) return `token shape: ${t1.length} chars`;
    if (mode !== 0o600) return `mode ${mode.toString(8)}`;
    if (gi !== "*\n") return `.loki/.gitignore holds ${JSON.stringify(gi)}`;
    if (t2 !== t1) return "a second start did not reuse the token";
    if (!/^[0-9a-f]{64}$/.test(t3) || t3 === t1) return "a file that holds no token was not replaced";
    if (!/^[0-9a-f]{64}$/.test(t4) || t4 === t3 || m4 !== 0o600) return `an unreadable token file was not replaced (${t4.slice(0, 80)}, mode ${m4.toString(8)})`;
    return /not a regular file/.test(refused) ? null : `a symlinked token file was not refused (${refused || "accepted"})`;
  },
  "publish-notice-never-holds-the-token": async () => {
    const n = cp.publishNotice({ published: { host: "0.0.0.0", port: 47821, token_file: "/workspace/.loki/dashboard/control-token", public_url: "http://localhost:47822" } }) ?? "";
    const n2 = cp.publishNotice({ published: { host: "0.0.0.0", port: 47821, token_file: null, public_url: null } }) ?? "";
    const errs = [];
    if (!n.includes("http://localhost:47822/#token=<token>") || !n.includes("/workspace/.loki/dashboard/control-token")) errs.push(`file notice: ${JSON.stringify(n)}`);
    if (!n2.includes("container port 47821") || !n2.includes("the LOKI_CONTROL_TOKEN you set")) errs.push(`env notice: ${JSON.stringify(n2)}`);
    if (![...n.split("\n"), ...n2.split("\n")].filter(Boolean).every((l) => l.startsWith("loki dashboard: "))) errs.push("a line without the loki dashboard: prefix run.sh keeps");
    if (cp.publishNotice({ url: "http://127.0.0.1:1" }) !== null) errs.push("a loopback record printed a notice");
    return errs.length ? errs.join("; ") : null;
  },
  // ---- One Hub per database on one fixed port (hub-port). The "default port" here is a free test port given as LOKI_CONTROL_DEFAULT_PORT
  // (never 47821); real Hubs are `loki control serve` wrappers from this checkout, old Hubs answer /health exactly as 11.212.0 does (no db). ----
  "hub-port-a-second-serve-uses-the-running-one": async () => {
    const P = freePort(), e = denv(P), a = await hubStart(e, "control", "serve");
    try {
      if (!a.url) return `the first serve did not answer on ${P}: ${a.why()}`;
      const r = await cliRun(e, "control", "serve"), o = await cliRun(e, "control", "open", "--no-open");
      if (r.code !== 0 || !r.out.includes(`the Hub is already running at http://127.0.0.1:${P}/`)) return `second serve: exit ${r.code}: ${(r.out + r.err).slice(0, 300)}`;
      if (o.code !== 0 || o.out.split("\n")[0] !== `http://127.0.0.1:${P}/`) return `control open: exit ${o.code}: ${(o.out + o.err).slice(0, 300)}`;
      return alive(a.pid) && recPid() === a.pid ? null : `the first Hub (pid ${a.pid}) was replaced: record ${recPid()}`;
    } finally { await hubStop(a); }
  },
  "hub-port-another-version-is-replaced-for-real": async () => {
    const P = freePort(), e = denv(P), a = await hubStart(e, "control", "serve");
    try {
      if (!a.url) return `the Hub did not answer on ${P}: ${a.why()}`;
      const child = (await health(a.url))?.pid;
      const plan = await quiet(() => cp.claimHubPort(e, cp.controlDb(e), { current: "9.9.9", throwaway: false, replaceWaitMs: 8000 }));
      if (plan.kind !== "bind" || plan.port !== P) return `plan ${JSON.stringify(plan)}`;
      if (alive(a.pid) || (child && alive(child)) || !(await cp.portFree(P))) return `the old Hub is still there: wrapper ${alive(a.pid)}, server ${child && alive(child)}, port free ${await cp.portFree(P)}`;
      const st = disc.readService(svcMain);
      if (st.stopped !== null) return `the replacement was recorded as a user stop: ${JSON.stringify(st.stopped)}`;
    } finally { await hubStop(a); }
    // An old Hub whose wrapper ignores the stop: one sentence with its pid and the command, and nothing else is started.
    const old = oldHub(P, { ignoreTerm: true }); logListening(P);
    try {
      await old.ready; // the keeper ignores SIGTERM only once its shell has run the trap
      const plan = await quiet(() => cp.claimHubPort(e, cp.controlDb(e), { current: "9.9.9", throwaway: false, replaceWaitMs: 1000 }));
      if (plan.kind !== "blocked" || !new RegExp(`^the Hub on port ${P} \\(pid ${old.keeper}, version 11\\.212\\.0\\) is out of date and did not stop within 1 s; stop it with: kill ${old.keeper}$`).test(plan.reason)) return `a Hub that will not stop: ${JSON.stringify(plan)}`;
      return alive(old.keeper) ? null : "the stubborn keeper is gone";
    } finally { old.stop(); rmSync(join(HOME, ".loki/control/serve.log"), { force: true }); rmSync(svcMain, { force: true }); }
  },
  "hub-port-a-port-held-by-something-else-is-one-sentence": async () => {
    const P = freePort(), e = denv(P), other = Bun.serve({ port: P, hostname: "127.0.0.1", fetch: () => new Response("not a hub", { status: 404 }) });
    try {
      const plan = await cp.claimHubPort(e, cp.controlDb(e), { throwaway: false });
      const want = new RegExp(`^port ${P} is in use by (pid ${process.pid} \\(bun\\)|another program), which is not a Loki Hub; choose another port: loki control serve --port N \\(or set LOKI_CONTROL_PORT=N\\)$`);
      if (plan.kind !== "blocked" || !want.test(plan.reason)) return `claim: ${JSON.stringify(plan)}`;
      const r = await cliRun(e, "control", "serve");
      if (r.code !== 1 || r.err.trim() !== `loki control: ${plan.reason}` || existsSync(join(HOME, ".loki/control/instance.json"))) return `serve: exit ${r.code}, stderr ${JSON.stringify(r.err.slice(0, 300))}, record ${existsSync(join(HOME, ".loki/control/instance.json"))}`;
      const lines = [];
      const stop = cp.startKeeping({ ...e, LOKI_CONTROL_ALLOW_TMP: "1" }, HOME, { throwaway: false, waitMs: 3000, write: (t) => lines.push(t) });
      for (let i = 0; i < 100 && lines.length === 0; i++) await new Promise((res) => setTimeout(res, 50));
      stop();
      return lines.length === 1 && lines[0] === `loki: the dashboard did not start: ${plan.reason} (log: ~/.loki/control/serve.log). The run continues. Start it: loki dashboard\n` ? null : `loki start printed ${JSON.stringify(lines)}`;
    } finally { other.stop(true); }
  },
  "hub-port-one-hub-per-database": async () => {
    const P = freePort(), P1 = freePort(), e = denv(P), a = await hubStart(e, "control", "serve", "--port", String(P1));
    let b = null;
    try {
      if (!a.url) return `the Hub on --port ${P1} did not answer: ${a.why()}`;
      const r = await cliRun(e, "control", "serve");
      if (r.code !== 0 || !r.out.includes(`the Hub is already running at http://127.0.0.1:${P1}/`)) return `a second serve on the same database: exit ${r.code}: ${(r.out + r.err).slice(0, 300)}`;
      if (!(await cp.portFree(P)) || recPid() !== a.pid) return `a second Hub was started on ${P} (record ${recPid()})`;
      b = await hubStart(e, "control", "serve", "--db", join(HOME, "other.db")); // another database is another Hub: it takes the default port
      const hb = b.url ? await health(b.url) : null;
      return b.url === `http://127.0.0.1:${P}` && typeof hb?.db === "string" && hb.db.endsWith("/other.db") ? null : `--db other.db: ${b.url} ${JSON.stringify(hb)} ${b.why()}`;
    } finally { await hubStop(b); await hubStop(a); }
  },
  "hub-port-unproven-hub-is-named-and-left-alone": async () => {
    const P = freePort(), e = denv(P), old = oldHub(P);
    let signals = 0;
    try {
      const plan = await quiet(() => cp.claimHubPort(e, cp.controlDb(e), { current: "9.9.9", throwaway: false, replaceWaitMs: 1000, kill: () => { signals++; } }));
      if (plan.kind !== "blocked" || !plan.reason.startsWith(`port ${P} is used by a Loki Hub (pid ${old.keeper}, version 11.212.0) that this install cannot prove is yours, so it was left running; stop it with: kill ${old.keeper}, or choose another port`)) return `claim: ${JSON.stringify(plan)}`;
      return signals === 0 && alive(old.keeper) ? null : `${signals} signals, keeper alive ${alive(old.keeper)}`;
    } finally { old.stop(); }
  },
  // The founder's machine after the upgrade: an old Hub on the default port that no record names, another found only in serve.log, and the
  // one the record names on a third port. The next start retires the three and binds the default port: exactly one Hub, on it.
  "hub-port-three-hubs-after-upgrade-end-as-one": async () => {
    const P = freePort(), e = denv(P), a = await hubStart(e, "control", "serve");
    const P2 = freePort(), P3 = freePort(), b = oldHub(P2), c = oldHub(P3);
    let n = null;
    try {
      if (!a.url) return `the Hub on ${P} did not answer: ${a.why()}`;
      logListening(P2);
      writeFileSync(join(HOME, ".loki/control/instance.json"), `${JSON.stringify({ pid: c.keeper, port: P3, url: `http://127.0.0.1:${P3}`, version: "11.212.0", install_path: ROOT, supervised: true, state_file: svcMain })}\n`);
      const plan = await quiet(() => cp.claimHubPort(e, cp.controlDb(e), { current: "9.9.9", throwaway: false, replaceWaitMs: 8000 }));
      if (plan.kind !== "bind" || plan.port !== P) return `plan ${JSON.stringify(plan)}`;
      if (alive(a.pid) || alive(b.keeper) || alive(c.keeper)) return `left running: A ${alive(a.pid)}, B ${alive(b.keeper)}, C ${alive(c.keeper)}`;
      rmSync(join(HOME, ".loki/control/instance.json"), { force: true });
      n = await hubStart(e, "control", "serve");
      const h = n.url ? await health(n.url) : null;
      return n.url === `http://127.0.0.1:${P}` && h?.keeper_pid === n.pid && recPid() === n.pid ? null : `after: ${n.url} ${JSON.stringify(h)} record ${recPid()} ${n.why()}`;
    } finally { b.stop(); c.stop(); await hubStop(n); await hubStop(a); rmSync(join(HOME, ".loki/control/serve.log"), { force: true }); rmSync(svcMain, { force: true }); }
  },
  // A second tab, a second window and a restart of the Hub all read one sign-in: the browser holds its own lkb_ in localStorage (one origin, every tab), the Hub keeps its row, and the Hub's token is in no page.
  "one browser sign-in reads in every tab and survives a restart": async () => {
    const P = freePort(), e = denv(P), a = await hubStart(e, "control", "serve");
    try {
      if (!a.url) return `no Hub: ${a.why()}`;
      const tok = readFileSync(join(HOME, ".loki/control/token"), "utf8").trim(), cp = await import(join(ROOT, "loki-ts/src/commands/control.ts")), au = await import(join(ROOT, "packages/control-plane/src/server/auth.ts"));
      const page = await (await fetch(cp.signInLink(`${a.url}/`, e))).text(), lkb = /lkb_[0-9a-f]{12}\.[A-Za-z0-9_-]{43}/.exec(page)?.[0];
      if (!lkb || page.includes(tok) || !page.includes("localStorage.setItem")) return `the page: ${page.slice(0, 200)}`;
      const reads = async () => [(await fetch(`${a.url}/v1/runs`, { headers: { authorization: `Bearer ${lkb}` } })).status, (await fetch(`${a.url}/v1/runs`, { headers: { authorization: `Bearer ${lkb}` } })).status];
      if (JSON.stringify(await reads()) !== "[200,200]") return `two tabs: ${await reads()}`;
      const named = await fetch(`${a.url.replace("127.0.0.1", "localhost")}/some/page?x=1`, { redirect: "manual" });
      if (named.status !== 307 || named.headers.get("location") !== `${a.url}/some/page?x=1`) return `localhost: ${named.status} ${named.headers.get("location")}`;
      const again = await fetch(au.openLink(a.url, tok, ""), { redirect: "manual" });
      if (again.status !== 200 || (await again.text()).includes(tok)) return "a fresh link did not make another sign-in without the token";
      await hubStop(a); a.url = null;
      const b = await hubStart(e, "control", "serve"); Object.assign(a, b);
      return b.url && JSON.stringify(await reads()) === "[200,200]" ? null : `after a restart: ${b.url} ${b.why()}`;
    } finally { await hubStop(a); rmSync(join(HOME, ".loki/control/serve.log"), { force: true }); }
  },
};
const out = [];
for (const [name, fn] of Object.entries(legs)) {
  if (only.length && !only.includes(name)) continue;
  let bad; try { bad = await fn(); } catch (e) { bad = `threw: ${e && e.stack ? e.stack.split("\n").slice(0, 3).join(" / ") : e}`; }
  out.push(bad ? `FAIL ${name}: ${bad}` : `PASS ${name}`);
}
for (const pid of mine) if (alive(pid)) process.kill(pid, "SIGKILL");
for (const f of ["serve.pid", "serve.log", "instance.json", "service.json", "service.throwaway.json"]) rmSync(join(HOME, ".loki/control", f), { force: true }); // what the legs above wrote
process.stdout.write(`${out.join("\n")}\n`);
process.exit(0);
