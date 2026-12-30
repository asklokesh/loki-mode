// Where a preview runs. The app of one commit is started from a clean copy with services of its own (startFresh), and a loopback-only proxy in front of it
// adds the Point script to html answers. New file: nothing owned a place where a preview runs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFresh, type FreshApp } from "../commands/app_proof.ts";
import { PROOF_HELPER, PROOF_HELPER_SH } from "../engine10/proof_rerun.ts";
import { databaseHostsOf } from "../features/app_safety.ts";
import type { CheckResult } from "../runner/box/conformance.ts";
import { plainTestEnv } from "../util/check_result.ts";
import { safeGit } from "../util/safe_git.ts";
import { NO_PG, PG_NAMES } from "./database.ts";
import { POINT_SCRIPT, readPoint, type Point } from "./point.ts";
import type { TargetSpec } from "./targets.ts";

export interface PreviewHost { name: string; front(appAddress: string, port: number): Promise<{ address: string; stop(): Promise<void> }> }
export type OnPoint = (p: Point) => Promise<{ ok: boolean; say: string }>;

const TAG = '<script src="/__loki/point.js"></script>';
const freePort = (): Promise<number> => new Promise((ok, no) => {
  const s = createTcp();
  s.once("error", no);
  s.listen(0, "127.0.0.1", () => {
    const a = s.address();
    const port = a && typeof a === "object" ? a.port : 0;
    s.close(() => ok(port));
  });
});

function answer(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A point from the page: only from this preview's own origin. */
function takePoint(req: IncomingMessage, res: ServerResponse, origin: string[], onPoint: OnPoint): void {
  if (!origin.includes(String(req.headers.origin ?? "")) || !String(req.headers["content-type"] ?? "").startsWith("application/json")) return answer(res, 403, { error: "A point is sent by the preview's own page." });
  let raw = "";
  req.on("data", (d) => {
    raw += String(d);
    if (raw.length > 20_000) req.destroy();
  });
  req.on("end", () => {
    let body: unknown = null;
    try { body = JSON.parse(raw); } catch { /* read below as a refused point */ }
    const p = readPoint(body);
    if ("error" in p) return answer(res, 400, p);
    onPoint(p).then((r) => answer(res, r.ok ? 200 : 409, r.ok ? { say: r.say } : { error: r.say }), () => answer(res, 502, { error: "The point could not be kept." }));
  });
}

export function localHost(onPoint: OnPoint): PreviewHost {
  return {
    name: "local",
    async front(appAddress, port) {
      const app = new URL(appAddress), appHost = app.hostname.replace(/^\[|\]$/g, ""), appPort = Number(app.port || 80);
      let origins: string[] = [];
      let hosts: string[] = [];
      const server = createServer((req, res) => {
        if (!hosts.includes(String(req.headers.host ?? ""))) return answer(res, 403, { error: "This preview answers on this machine only." });
        const path = (req.url ?? "/").split("?")[0];
        if (path === "/__loki/point.js") {
          res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
          return void res.end(POINT_SCRIPT);
        }
        if (path === "/__loki/point" && req.method === "POST") return takePoint(req, res, origins, onPoint);
        const out = request({ host: appHost, port: appPort, method: req.method, path: req.url, headers: { ...req.headers, "accept-encoding": "identity" } }, (up) => {
          if (!String(up.headers["content-type"] ?? "").includes("text/html")) {
            res.writeHead(up.statusCode ?? 502, up.headers);
            return void up.pipe(res);
          }
          const parts: Buffer[] = [];
          up.on("data", (d: Buffer) => parts.push(d));
          up.on("end", () => {
            const html = Buffer.concat(parts).toString("utf8");
            const at = html.lastIndexOf("</body>");
            const body = at < 0 ? html + TAG : html.slice(0, at) + TAG + html.slice(at);
            const headers = { ...up.headers };
            delete headers["content-length"];
            delete headers["transfer-encoding"];
            delete headers["etag"];
            res.writeHead(up.statusCode ?? 200, headers);
            res.end(req.method === "HEAD" ? undefined : body);
          });
        });
        out.on("error", () => answer(res, 502, { error: "The app is not answering yet. Reload in a moment." }));
        req.pipe(out);
      });
      // Live reload of a dev server: pass the upgrade through to the app.
      server.on("upgrade", (req, socket, head) => {
        if (!hosts.includes(String(req.headers.host ?? ""))) return void socket.destroy();
        const up = connect(appPort, appHost, () => {
          const lines = Object.entries(req.headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
          up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
          up.write(head);
          up.pipe(socket);
          socket.pipe(up);
        });
        up.on("error", () => socket.destroy());
        socket.on("error", () => up.destroy());
      });
      await new Promise<void>((ok, no) => {
        server.once("error", no);
        server.listen(port, "127.0.0.1", () => ok());
      });
      const a = server.address();
      const mine = a && typeof a === "object" ? a.port : port;
      hosts = [`127.0.0.1:${mine}`, `localhost:${mine}`];
      origins = hosts.map((h) => `http://${h}`);
      return {
        address: `http://127.0.0.1:${mine}`,
        async stop() {
          server.closeAllConnections();
          server.close();
        },
      };
    },
  };
}

/** The names Loki gives the database it starts for one preview. */
const OWN_PG = ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "DB_URL"];
const COMPOSE = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

/** Why this checkout gets no preview: a tracked environment file points it at a database Loki does not replace, on another host or a person's own on this one. */
function elsewhere(dir: string, ownPg: boolean, contained: boolean): string | null {
  const compose = COMPOSE.map((f) => read(join(dir, f))).join("\n");
  for (const { file, host } of databaseHostsOf(dir)) {
    const name = host.replace(/:\d+$/, "");
    // Inside a container of this start, this computer is the container.
    if (contained && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(name)) continue;
    // A service of the repository's own compose file is a container of this start.
    if (compose.split("\n").some((l) => l.trimEnd() === `  ${name}:`)) continue;
    const names = read(join(dir, file)).split("\n").filter((l) => l.toLowerCase().includes(host)).map((l) => /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(l)?.[1]).filter((n): n is string => !!n);
    if (ownPg && names.length && names.every((n) => OWN_PG.includes(n))) continue;
    return `The file ${file} points this app at a database on ${host}. Loki starts no preview that could reach it.`;
  }
  return null;
}

/** Starts one of the proof's own throwaway services under `folder`. The names it exports are the answer. */
function service(folder: string, fn: "loki_pg_start" | "loki_redis_start", names: string[]): Record<string, string> | null {
  const script = `source "$1" && ${fn} "$2" 1>&2 && for n in ${names.join(" ")}; do printf '%s=%s\\n' "$n" "\${!n}"; done`;
  const x = spawnSync("bash", ["-c", script, "preview", join(folder, PROOF_HELPER), folder], { env: plainTestEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (x.status !== 0) return null;
  return Object.fromEntries(x.stdout.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

/** Fills the new database with the repository's own command, when it names one. Says what is in it. */
function seeded(dir: string, env: Record<string, string>): string {
  let scripts: Record<string, unknown> = {};
  try { scripts = (JSON.parse(read(join(dir, "package.json"))) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* no manifest, so no command */ }
  const script = ["seed", "db:seed"].find((n) => typeof scripts[n] === "string");
  if (!script) return "Its database is new and empty: the repository names no command that fills it.";
  const pm = existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "yarn.lock")) ? "yarn" : "npm";
  const x = spawnSync(pm, ["run", script], { cwd: dir, env: { ...plainTestEnv(), ...env }, stdio: "inherit" });
  return x.status === 0 ? `The data in it was made up by the repository's own command: ${pm} run ${script}.` : `Its database is new: the repository's own command ${pm} run ${script} failed, so it may be empty.`;
}

export type CleanStart = { url: string; data: string; pid: number | null; stop(): void } | { why: string };

/** Trusted, operator-pinned HTTP fixture and checks only. Node permissions reduce ambient access. They are not an untrusted-code sandbox.
 *  No app server is started. Each pass gets an empty directory, a local Request handler and an in-process fetch that cannot address the deployed app. */
const REPLAY_WRITE = String.raw`
import { writeSync } from "node:fs";
if (!process.allowedNodeEnvironmentFlags.has("--allow-net") || !process.permission ||
    ["net", "child", "worker", "addons", "fs.read", "fs.write"].some(k => process.permission.has(k))) process.exit(3);
const { default: serve } = await import("./handler.mjs");
if (typeof serve !== "function") process.exit(3);
const routes = new Set(JSON.parse(process.env.ROUTES));
const dropped = process.env.DROP === "1";
let writes = 0, denied = 0, pending = 0, refused = false;
process.on("exit", () => writeSync(1, "\n" + JSON.stringify({writes, denied, pending, refused, left: routes.size})));
const declared = new Set(routes);
globalThis.fetch = async (input, init) => {
  const r = new Request(input, init);
  const u = new URL(r.url), route = r.method + " " + u.pathname;
  const write = !["GET", "HEAD", "OPTIONS"].includes(r.method);
  if (u.origin !== process.env.APP_URL || (write && !declared.has(route))) {
    refused = true;
    throw Error("outside this fixture");
  }
  if (write && dropped) { denied++; return new Response(null, {status: 404}); }
  pending++;
  const response = await serve(r);
  if (!(response instanceof Response)) throw Error("no Response");
  if (write && response.ok) { writes++; routes.delete(route); }
  pending--;
  return response;
};
await import("./check.mjs");
`;

export interface WriteLine { n: number; state: "shown" | "failed" | "unknown"; writes: number; reason: string; check: string }

/** The same approved check twice. The second pass must see a refused write and fail. Neither pass takes a URL, a credential or a working copy. */
export function replayWrite(repo: string, commit: string, approved: NonNullable<TargetSpec["preview_writes"]>, script: string, expected: string, n: number, routes: string[], until: number): WriteLine {
  const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
  const check = hash(script);
  const unknown = (reason: string): WriteLine => ({ n, check, state: "unknown", writes: 0, reason });
  const node = typeof Bun === "undefined" ? process.execPath : Bun.which("node");
  if (!node || check !== expected || !approved.checks.includes(check)) return unknown("Node or the approved check is missing");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || !routes.length || !routes.every((route) => /^(POST|PUT|PATCH|DELETE) \/[^?#\s]*$/.test(route))) return unknown("the commit or write routes are not supported");
  try {
    const handler = safeGit(repo, ["cat-file", "blob", `${commit}:${approved.handler}`], { maxBuffer: 1_048_576 });
    if (hash(handler) !== approved.sha256) return unknown("the fixture changed since it was approved");
    const run = (drop: boolean) => {
      const remaining = until - Date.now();
      if (remaining < 1) return null;
      const cwd = mkdtempSync(join(realpathSync(tmpdir()), "loki-preview-write-"));
      try {
        writeFileSync(join(cwd, "handler.mjs"), handler, { mode: 0o600 });
        writeFileSync(join(cwd, "check.mjs"), script, { mode: 0o600 });
        const p = spawnSync(node, ["--permission", `--allow-fs-read=${cwd}`, `--allow-fs-write=${cwd}`, "--input-type=module", "-e", REPLAY_WRITE], {
          cwd, env: { HOME: cwd, TMPDIR: cwd, APP_URL: "http://preview.invalid", RECORD_DIR: cwd, DROP: drop ? "1" : "0", ROUTES: JSON.stringify(routes) },
          encoding: "utf8", timeout: Math.min(15_000, remaining), killSignal: "SIGKILL", maxBuffer: 1_048_576, stdio: ["ignore", "pipe", "ignore"],
        });
        if (p.error || (p.status !== 0 && p.status !== 1)) return null;
        const r = JSON.parse(p.stdout.trim().split("\n").at(-1)!) as { refused: boolean; pending: number; writes: number; denied: number; left: number };
        return r.refused === false && r.pending === 0 ? { ...r, exit: p.status } : null;
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    };
    const test = run(false);
    if (!test) return unknown("the restricted check could not run to completion");
    if (test.exit !== 0) return { n, check, state: "failed", writes: test.writes, reason: "the approved check failed on the isolated fixture" };
    if (!test.writes || test.left) return unknown("the check did not exercise every declared write");
    const control = run(true);
    if (!control || control.exit !== 1 || !control.denied) return unknown("the check did not fail when the writes were refused");
    return { n, check, state: "shown", writes: test.writes, reason: "the approved check passed and failed when writes were refused" };
  } catch {
    return unknown("the approved fixture, runner or result was unavailable");
  }
}

/** The app of one commit, from a clean copy, with services of its own and no key. Everything it makes is under one folder, which stop removes. */
export async function cleanStart(repo: string, commit: string, signal?: AbortSignal): Promise<CleanStart> {
  try {
    commit = safeGit(repo, ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`]).trim();
    if (!/^(?!0+$)[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) return { why: "The preview commit could not be confirmed." };
  } catch {
    return { why: "The preview commit could not be confirmed." };
  }
  const root = realpathSync(tmpdir());
  const folder = mkdtempSync(join(root, "loki-preview-")); // the one folder this start removes
  const started: Record<string, string> = {};
  let app: FreshApp | null = null;
  const stop = (): void => {
    app?.stop();
    if (started["LOKI_PG_DATA"] || started["LOKI_REDIS_PID"]) spawnSync("bash", ["-c", 'source "$1" && loki_services_stop', "preview", join(folder, PROOF_HELPER)], { env: { ...plainTestEnv(), ...started }, stdio: "ignore" });
    if (folder.startsWith(join(root, "loki-preview-"))) rmSync(folder, { recursive: true, force: true });
  };
  const no = (why: string): CleanStart => { stop(); return { why }; };
  const names = (pattern: string): boolean => spawnSync("git", ["-C", repo, "grep", "-q", "-E", pattern, commit, "--", ".", ":(exclude)*.md", ":(exclude)*lock*"], { stdio: "ignore" }).status === 0;
  const boxFiles = spawnSync("git", ["-C", repo, "ls-tree", "--name-only", commit, "--", ...COMPOSE, "Dockerfile"], { encoding: "utf8" }).stdout?.trim() !== "";
  // With Docker not running the app is started on this computer itself, so it needs services of its own like any other.
  const composed = boxFiles && spawnSync("docker", ["info"], { env: plainTestEnv(), stdio: "ignore" }).status === 0;
  const hasCompose = composed && COMPOSE.some((f) => spawnSync("git", ["-C", repo, "cat-file", "-e", `${commit}:./${f}`], { stdio: "ignore" }).status === 0);
  const wantsPg = names(PG_NAMES);
  const given: Record<string, string> = {};
  // Secret-shaped names of the shell that asked for the preview reach the app empty. The code host's names keep the stand-ins plainTestEnv sets.
  for (const k of Object.keys(plainTestEnv())) if (/TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL/i.test(k) && !/^(GH|GITHUB|GIT)_/.test(k)) given[k] = "";
  try {
    writeFileSync(join(folder, PROOF_HELPER), PROOF_HELPER_SH, { mode: 0o600 });
    // A compose app brings its own containers and volumes under this start's own project name.
    let ownPg = false;
    if (!composed && wantsPg) {
      const pg = service(folder, "loki_pg_start", ["LOKI_PG_DATA", "LOKI_PG_CTL", "PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "DATABASE_URL"]);
      if (!pg) return no(NO_PG);
      Object.assign(started, pg);
      const { LOKI_PG_DATA: _data, LOKI_PG_CTL: _ctl, ...mine } = pg;
      Object.assign(given, mine, Object.fromEntries(OWN_PG.map((n) => [n, pg["DATABASE_URL"]!])));
      ownPg = true;
    }
    if (!composed && names("REDIS_(URL|HOST|PORT)")) {
      const redis = service(folder, "loki_redis_start", ["LOKI_REDIS_PID", "REDIS_HOST", "REDIS_PORT", "REDIS_URL"]);
      if (!redis) return no("This app asks for a Redis database and none is installed on this computer, so no preview was started. Install Redis, or run the preview on a computer that has it.");
      Object.assign(started, redis);
      const { LOKI_REDIS_PID: _pid, ...mine } = redis;
      Object.assign(given, mine);
    }
    if (!composed) given["LOKI_APP_PORT"] = String(await freePort()); // never another app that already holds the usual port
    if (signal?.aborted) return no("the preview was stopped before the app started");
    let refused: string | null = null;
    app = await startFresh(repo, commit, folder, join(folder, ".loki"), given, { limitMs: null, signal, refuse: (dir) => (refused = elsewhere(dir, ownPg, composed)) });
    if (refused) return no(refused);
    if (!app.url) return no(`Loki found no documented way to start this app: ${app.result}`);
    const data = ownPg ? seeded(app.dir, given) : wantsPg && hasCompose ? "Its database is new and empty." : wantsPg ? "Loki made no database for it: it runs in its own container." : started["LOKI_REDIS_PID"] ? "Its database is new and empty." : "This app asked for no database.";
    return { url: app.url, data, pid: app.pid ?? null, stop };
  } catch (e) {
    return no(e instanceof Error ? e.message : String(e));
  }
}

/** What any preview host must hold, and what the clean start in front of it must hold. Written, not run. */
export async function conformance(h: PreviewHost): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const check = (id: number, name: string, ok: boolean, why: string): void => { out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "" : why }); };
  const dir = mkdtempSync(join(tmpdir(), "loki-preview-check-"));
  const git = (...args: string[]): void => { spawnSync("git", ["-C", dir, "-c", "user.name=check", "-c", "user.email=check@localhost", ...args], { stdio: "ignore" }); };
  const folders = (): number => readdirSync(tmpdir()).filter((f) => /^loki-preview-(?!check-)/.test(f)).length;
  writeFileSync(join(dir, "package.json"), '{ "scripts": { "start": "node app.js" } }\n');
  writeFileSync(join(dir, "app.js"), 'require("node:http").createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<body>env:" + Object.entries(process.env).filter(([, v]) => v).map(([k]) => k).join(",") + "</body>"); }).listen(Number(process.env.PORT || process.env.LOKI_APP_PORT));\n');
  try {
    git("init", "-q");
    git("add", "package.json", "app.js");
    git("commit", "-q", "-m", "app");
    const before = folders();
    const app = await cleanStart(dir, "HEAD");
    if ("why" in app) {
      check(2, "the app's environment has no secret", false, app.why);
    } else {
      try {
        const p = await h.front(app.url, 0);
        try {
          const html = await (await fetch(p.address)).text();
          check(1, "html answers carry the Point script", html.includes("/__loki/point.js"), "no script tag");
          check(2, "the app's environment has no secret", !/(?<!GH_|GITHUB_|GIT_\w{0,20})(SECRET|API_KEY|PASSWORD)/i.test(html), "a secret-shaped name reached the app");
          check(3, "the address is loopback", /^http:\/\/(127\.0\.0\.1|localhost):/.test(p.address), p.address);
        } finally {
          await p.stop();
        }
        check(4, "stop ends the preview", !(await fetch(p.address).then(() => true, () => false)), "the address still answers");
      } finally {
        app.stop();
      }
    }
    check(6, "stop leaves no folder", folders() === before, "a preview folder is left");
    writeFileSync(join(dir, ".env"), "MAIN_DB=1\nSUPABASE_URL=https://db.example.test\n");
    git("add", ".env");
    git("commit", "-q", "-m", "points away");
    const away = await cleanStart(dir, "HEAD");
    if (!("why" in away)) away.stop();
    check(5, "a database on another host starts nothing", "why" in away && away.why.includes("Loki starts no preview that could reach it."), "why" in away ? away.why : "the app started");
    writeFileSync(join(dir, ".env"), "SUPABASE_URL=http://localhost:54321\n");
    git("commit", "-q", "-a", "-m", "points at this computer");
    const near = await cleanStart(dir, "HEAD");
    if (!("why" in near)) near.stop();
    check(7, "a person's own database on this computer starts nothing", "why" in near && near.why.includes("Loki starts no preview that could reach it."), "why" in near ? near.why : "the app started");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}
