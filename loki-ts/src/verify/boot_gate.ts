// The runtime gate of `loki verify`: a project that serves HTTP is started, asked for one page and stopped. A library or a command line tool gets no row
// at all. New file: util/app_probe.ts boots through autonomy/app-runner.sh and keeps its state under .loki/app-runner; this gate starts what
// the project names, on this machine, and leaves only its log and answer beside the evidence.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { extname, join, resolve } from "node:path";
import { envWithPwd, killGroup } from "../runner/worker_proc.ts";
import { lastLines, onPath, runGate } from "./gate_run.ts";
import type { Findings } from "./gates.ts";

interface App {
  command: string;
  port: string;
}

const text = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  }
  catch {
    return "";
  }
};

const HTTP_DEPENDENCY = /"(express|fastify|koa|hapi|@hapi\/hapi|next|nuxt|@nestjs\/core|@nestjs\/platform-express|http-server|connect|restify|polka|@sveltejs\/kit|vite)"\s*:/;
const HTTP_SERVER = /https?\.createServer|http2\.createServer|net\.createServer|Bun\.serve\(|Deno\.serve\(/;
const NOT_THE_APP: ReadonlySet<string> = new Set(["node_modules", ".git", "test", "tests", "__tests__", "examples", "example", "dist", "build", "spec"]);

/** True when a source file outside tests and examples makes a server. A bare `.listen(` is not enough: tests do that too. */
function makesServer(dir: string): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  }
  catch {
    return false;
  }
  return entries.some((e) => {
    if (e.isDirectory()) return !NOT_THE_APP.has(e.name) && makesServer(join(dir, e.name));
    return e.isFile() && [".js", ".ts", ".mjs", ".cjs"].includes(extname(e.name)) && HTTP_SERVER.test(text(join(dir, e.name)));
  });
}

/** What an earlier run that booted the app wrote down. */
function savedRecipe(tree: string): App | null {
  try {
    const d = JSON.parse(text(join(tree, ".loki", "setup-recipe.json"))) as Record<string, unknown>;
    const command = [d["start"], d["start_command"], d["run"]].find((v) => typeof v === "string" && v.trim() !== "");
    return typeof command === "string" ? { command: command.trim(), port: String(d["port"] ?? "").trim() } : null;
  }
  catch {
    return null;
  }
}

/** Whether package.json has scripts.<name>; the same key elsewhere is not a script. A file that does not parse is read by the key alone. */
export function hasScript(pkg: string, name: string): boolean {
  try {
    return typeof (JSON.parse(pkg) as { scripts?: Record<string, unknown> } | null)?.scripts?.[name] === "string";
  }
  catch {
    return new RegExp(`"${name}"\\s*:`).test(pkg);
  }
}

function startCommand(tree: string): string {
  const pkg = text(join(tree, "package.json"));
  if (pkg && (HTTP_DEPENDENCY.test(pkg) || makesServer(tree))) {
    if (hasScript(pkg, "dev")) return "npm run dev";
    if (hasScript(pkg, "start")) return "npm start";
  }
  const web = /^web:\s*(.+)$/m.exec(text(join(tree, "Procfile")))?.[1];
  if (web) return web;
  const make = text(join(tree, "Makefile"));
  if (/^run:/m.test(make)) return "make run";
  if (/^serve:/m.test(make)) return "make serve";
  if (existsSync(join(tree, "manage.py"))) return "python manage.py runserver";
  const fastapi = /from\s+fastapi|import\s+FastAPI/;
  const app = text(join(tree, "app.py"));
  if (fastapi.test(app)) return "uvicorn app:app --host 127.0.0.1 --port 8000";
  if (/from\s+flask|import\s+Flask/.test(app)) return "flask run --host 127.0.0.1 --port 5000";
  return fastapi.test(text(join(tree, "main.py"))) ? "uvicorn main:app --host 127.0.0.1 --port 8000" : "";
}

function usualPort(command: string): string {
  if (command.includes("manage.py")) return "8000";
  if (command.includes("flask")) return "5000";
  if (/uvicorn|fastapi|main\.py/.test(command)) return "8000";
  return /npm|next|node/.test(command) ? "3000" : "8080";
}

export function detectApp(tree: string): App | null {
  const named = process.env["LOKI_APP_COMMAND"];
  const saved = named ? null : savedRecipe(tree);
  const command = named || saved?.command || startCommand(tree);
  if (!command) return null;
  return { command, port: process.env["LOKI_APP_PORT"] || saved?.port || usualPort(command) };
}

/** The port the app says it listens on. Only a line that names this machine counts, never another address the app printed. */
export function announcedPort(log: string): string {
  for (const line of log.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n")) {
    const url = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})/i.exec(line)?.[1];
    const said = url ?? /listening on(?: port)?[\s:]*(?:[0-9.]+:)?(\d{2,5})/i.exec(line)?.[1];
    if (said) return said;
  }
  return "";
}

async function httpStatus(url: string): Promise<number> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3_000) });
    await r.body?.cancel();
    return r.status;
  }
  catch {
    return 0;
  }
}

/** True when a program already listens on the port. An answer from there says nothing about the app under check. */
const taken = (port: string): Promise<boolean> => new Promise((done) => {
  if (!/^\d+$/.test(port)) return done(false);
  const s = connect({ host: "127.0.0.1", port: Number(port) });
  const end = (yes: boolean): void => {
    s.destroy();
    done(yes);
  };
  s.once("connect", () => end(true));
  s.once("error", () => end(false));
  s.setTimeout(1_000, () => end(false));
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const ps = (args: string[]): string => spawnSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout?.trim() ?? "";

/** The mark this run gave the app is in the process's environment. It outlives a daemon that made a session of its own; anything unclear is no. */
function hasMark(pid: number, mark: string): boolean {
  const want = `LOKI_VERIFY_RUN_TOKEN=${mark}`;
  if (existsSync(`/proc/${pid}`)) return text(`/proc/${pid}/environ`).split("\0").includes(want);
  return ps(["-E", "-ww", "-o", "command=", "-p", String(pid)]).split(" ").includes(want);
}

/** Every process that carries this run's mark, listening or not yet: a daemon the app started in a session of its own is in no group of ours. */
function marked(mark: string): number[] {
  if (existsSync("/proc/self/environ")) return readdirSync("/proc").map(Number).filter((n) => n > 1 && n !== process.pid && hasMark(n, mark));
  const want = `LOKI_VERIFY_RUN_TOKEN=${mark}`;
  return ps(["-E", "-ww", "-ax", "-o", "pid=,command="]).split("\n").filter((l) => l.split(" ").includes(want)).map((l) => Number.parseInt(l, 10)).filter((n) => n > 1 && n !== process.pid);
}

/** Ends the app: its process group, then every other process that carries the mark. A program this run did not start is left alone. */
async function stopApp(pid: number, mark: string): Promise<void> {
  killGroup(pid, "SIGTERM");
  for (let i = 0; i < 30; i++) {
    try {
      process.kill(-pid, 0);
    }
    catch {
      break;
    }
    await sleep(100);
  }
  killGroup(pid, "SIGKILL");
  for (const left of marked(mark)) {
    try {
      process.kill(left, "SIGKILL");
    }
    catch {
      // gone
    }
  }
}

const SCREENSHOT = `const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(process.argv[1], { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.screenshot({ path: process.argv[2], fullPage: false });
  }
  finally {
    await browser.close();
  }
})().catch(() => process.exit(1));`;

/** A picture of the page, when the project has playwright. Without one the gate says the same. */
async function screenshot(tree: string, url: string, out: string): Promise<string> {
  if (!onPath("node") || !existsSync(join(tree, "node_modules", "playwright"))) return "";
  const r = await runGate(["node", "-e", SCREENSHOT, url, resolve(out)], tree, 30);
  return r.code === 0 && existsSync(out) ? out : "";
}

/** How the app was brought up, for the next run to start from. The names of its settings only, never a value. */
function writeRecipe(tree: string, app: App, port: string, healthPath: string): void {
  const has = (f: string): boolean => existsSync(join(tree, f));
  const installs: [string, string][] = [["package-lock.json", "npm ci"], ["package.json", "npm install"], ["requirements.txt", "pip install -r requirements.txt"], ["go.mod", "go mod download"], ["Cargo.toml", "cargo fetch"]];
  const settings = has(".env.example") ? ".env.example" : ".env";
  const names = text(join(tree, settings)).split("\n").map((l) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)?.[1]).filter((n) => n !== undefined);
  const recipe = {
    install: installs.find(([f]) => has(f))?.[1] ?? "",
    seed: hasScript(text(join(tree, "package.json")), "seed") ? "npm run seed" : "",
    env_keys: [...new Set(names)],
    start: app.command,
    health_path: healthPath || "/",
    port,
  };
  try {
    mkdirSync(join(tree, ".loki"), { recursive: true });
    writeFileSync(join(tree, ".loki", "setup-recipe.json"), `${JSON.stringify(recipe, null, 2)}\n`);
  }
  catch {
    // the next run looks for the command again
  }
}

export async function bootGate(tree: string, outDir: string, f: Findings): Promise<void> {
  if (process.env["LOKI_RUNTIME_GATE"] === "0") return;
  const app = detectApp(tree);
  if (!app) return;
  const limitS = Number(process.env["LOKI_RUNTIME_BOOT_TIMEOUT"] || 45) || 45;
  const healthPath = process.env["LOKI_RUNTIME_HEALTH_PATH"] || "/";
  const dir = join(outDir, "runtime");
  mkdirSync(dir, { recursive: true });
  const logFile = join(dir, "boot.log");
  const mark = `verify-${process.pid}-${randomBytes(12).toString("hex")}`;
  const held = await taken(app.port);
  const fd = openSync(logFile, "w");
  const child = spawn("sh", ["-c", app.command], { cwd: tree, env: { ...envWithPwd(process.env, tree), PORT: app.port, LOKI_VERIFY_RUN_TOKEN: mark }, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  const stopWithLoki = (): void => killGroup(child.pid, "SIGKILL");
  process.once("exit", stopWithLoki);
  let ended = false;
  child.once("exit", () => {
    ended = true;
  });
  child.once("error", () => {
    ended = true;
  });
  let port = app.port;
  let status = 0;
  let picture = "";
  let url = `http://127.0.0.1:${port}${healthPath}`;
  const deadline = Date.now() + limitS * 1000;
  try {
    while (Date.now() < deadline) {
      port = announcedPort(text(logFile)) || app.port; // a dev server that ignores PORT says where it went
      url = `http://127.0.0.1:${port}${healthPath}`;
      const last = ended; // read before the question: a program that made a daemon and ended may still answer once
      status = held && port === app.port ? 0 : await httpStatus(url);
      if (status || last) break;
      await sleep(1_000);
    }
    if (status) picture = await screenshot(tree, url, join(dir, `boot-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}.png`));
  }
  finally {
    if (child.pid) await stopApp(child.pid, mark);
    process.removeListener("exit", stopWithLoki);
  }
  if (!status && held && port === app.port)
    return f.gate("runtime", "inconclusive", "boot", `port ${port} is in use by another program, so '${app.command}' could not be checked; stop that program or set LOKI_APP_PORT`);
  if (!status) {
    const waited = ended ? "before its start command ended" : `within ${limitS}s`;
    f.gate("runtime", "fail", "boot", `app detected ('${app.command}') but did not answer ${url} ${waited} (see ${logFile})`);
    f.finding("High", "runtime", "deterministic:runtime-boot", "", `Runtime boot smoke failed: '${app.command}' did not serve ${url} ${waited}. ${lastLines(text(logFile))}`);
    return;
  }
  const said = `booted; GET ${healthPath} -> HTTP ${status}${picture ? `; screenshot ${picture}` : ""}`;
  if (status >= 500) {
    f.gate("runtime", "fail", "boot", `${said} (server error)`);
    f.finding("High", "runtime", "deterministic:runtime-boot", "", `Runtime boot smoke failed: '${app.command}' booted but returned HTTP ${status} on ${url} (server error).`);
  }
  else { // an answer of 4xx is a server that runs: many APIs have nothing at /
    f.gate("runtime", "pass", "boot", said);
    writeRecipe(tree, app, port, healthPath);
  }
  const note = { start_command: app.command, url, http_status: String(status), screenshot: picture || null, boot_timeout_s: limitS, reproducible: true };
  writeFileSync(join(dir, "runtime.json"), `${JSON.stringify(note, null, 2)}\n`);
}
