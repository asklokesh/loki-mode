// Readiness of every repository one owner has: clone shallow, install, build, start the tests in the check box, keep the recipe. No model call and no fix.
// New file: repo_profile.ts reads one repository and knowledge/connect_many.ts adds many for knowledge; nothing scans many for readiness.
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerLister } from "../integrations/code_hosts.ts";
import type { Listed } from "../integrations/adapter.ts";
import { buildProfile, discoverCommands, rootManifestInstall } from "./repo_profile.ts";
import { checkCommand, dockerClientEnv, extraLabelArgs, runLabel, sandboxRefused } from "./container_check.ts";
import { DEFAULT_REGISTRIES, egressDown, egressLog, egressUp, registryPlan } from "./container_network.ts";
import { IN_SESSION_CONTAINER_ENV, sandboxHardeningFlags, sandboxImage } from "./providers.ts";
import { startFacts, suiteFacts, isStartFailure, stripAnsi } from "../util/check_result.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { redactSecrets } from "../util/redact.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { lokiDir } from "../util/paths.ts";

export type OrgState = "ready" | "not_yet" | "not_read";
export interface OrgRecipe { repo: string; commit: string; image: string; install: string | null; hosts: string[]; build: string | null; test: string | null; facts: { key: string; value: string; evidence: string }[] }
export interface OrgRow { repo: string; state: OrgState; first_error: string | null; build_cmd: string | null; test_cmd: string | null; commit: string | null; recipe: OrgRecipe | null; missing_secret: string | null }
export type OrgStep = "clone" | "install" | "build" | "test";
export interface ScanOwnerOpts { env?: NodeJS.ProcessEnv; only?: readonly string[]; onListed?: (repos: string[]) => void | Promise<void>; onRow?: (r: OrgRow) => void | Promise<void>; onStep?: (repo: string, step: OrgStep) => void | Promise<void> }
export interface InstallPlan { cmd: string; hosts: string[]; missing_secret: string | null }

const NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const KEPT = 200_000;
export const recipeFile = (repo: string): string => `.loki/onboard/${repo}.json`;

const clip = (s: string): string => redactSecrets(s).replace(/\s+/g, " ").trim().slice(0, 200);
/** The first failing line of a run in plain words, clipped. */
export function firstError(out: string): string {
  const lines = stripAnsi(out).split("\n").map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => isStartFailure(l)) ?? lines.find((l) => /error|failed|fatal|panic|exception/i.test(l)) ?? lines.at(-1);
  return clip(hit ?? "it stopped without saying why");
}

type Family = keyof typeof DEFAULT_REGISTRIES;
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const textOf = (dir: string, f: string): string => { try { return lstatSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), "utf8") : ""; } catch { return ""; } };
/** The host of an address, without any login or port written before or after it. */
const hostOf = (url: string): string => (/^[a-z+]+:\/\/(?:[^/\s"']*@)?([^/:\s"'#?]+)/i.exec(url)?.[1] ?? "").toLowerCase();
const found = (text: string, re: RegExp): string[] => [...text.matchAll(re)].map((m) => hostOf(m[1]!));
const isPublic = (h: string): boolean => Object.values(DEFAULT_REGISTRIES).some((list) => list.includes(h as never));

/** The registries the project's own settings and lock files name; `whole` when one of them stands for every package (not only a scope or an extra). */
function namedRegistries(dir: string, family: Family): { hosts: string[]; whole: boolean } {
  const hosts: string[] = [];
  let whole = false;
  const add = (list: string[], all: boolean): void => { hosts.push(...list); if (all && list.length > 0) whole = true; };
  if (family === "npm" || family === "yarn") {
    const npmrc = textOf(dir, ".npmrc"), yarnrc = textOf(dir, ".yarnrc.yml");
    add(found(npmrc, /^\s*registry\s*=\s*"?(\S+?)"?\s*$/gm), true);
    add(found(npmrc, /^\s*@[^:=\s]+:registry\s*=\s*"?(\S+?)"?\s*$/gm), false);
    add(found(textOf(dir, ".yarnrc"), /^\s*"?registry"?\s+"?([^"\s]+)/gm), true);
    add(found(yarnrc, /^npmRegistryServer:\s*"?([^"\s]+)/gm), true);
    add(found(yarnrc, /^\s+npmRegistryServer:\s*"?([^"\s]+)/gm), false);
    add(found(textOf(dir, "package-lock.json"), /"resolved":\s*"(https?:\/\/[^"]+)"/g), true);
    add(found(textOf(dir, "yarn.lock"), /^\s+resolved\s+"?(https?:\/\/[^"\s]+)/gm), true);
    add(found(textOf(dir, "pnpm-lock.yaml"), /tarball:\s*(https?:\/\/[^\s,}]+)/g), true);
    add(found(textOf(dir, "bun.lock"), /"(https?:\/\/[^"]+)"/g), false);
  } else if (family === "python") {
    for (const f of ["requirements.txt", "pip.conf"]) {
      const t = textOf(dir, f);
      add(found(t, /^\s*(?:--index-url|-i|index-url\s*=)[ =]*(\S+)/gm), true);
      add(found(t, /^\s*(?:--extra-index-url|extra-index-url\s*=)[ =]*(\S+)/gm), false);
    }
    add(found(textOf(dir, "pyproject.toml"), /^\[\[tool\.(?:poetry\.source|uv\.index)\]\][^[]*?^url\s*=\s*"([^"]+)"/gm), false);
    add(found(textOf(dir, "uv.lock"), /registry\s*=\s*"(https?:\/\/[^"]+)"/g), true);
    add(found(textOf(dir, "poetry.lock"), /^url\s*=\s*"(https?:\/\/[^"]+)"/gm), false);
  } else if (family === "cargo") {
    add(found(textOf(dir, "Cargo.lock"), /source\s*=\s*"(?:registry|sparse)\+(https?:\/\/(?!github\.com\/rust-lang\/crates\.io-index)[^"]+)"/g), false);
  }
  return { hosts: [...new Set(hosts.filter((h) => HOSTNAME.test(h) && !/^[0-9.]+$/.test(h)))], whole };
}

/** The name of the login a private registry of this project needs, as its own settings file writes it, or null. A login line for a public registry is for publishing. */
function neededLogin(dir: string, family: Family): string | null {
  const named = (value: string, otherwise: string): string => /\$\{?([A-Za-z_]\w*)/.exec(value)?.[1] ?? otherwise;
  if (family === "npm" || family === "yarn") {
    for (const m of textOf(dir, ".npmrc").matchAll(/^\s*\/\/([^/:=\s]+)[^=\s]*:_(?:authToken|auth|password)\s*=\s*(.*)$/gm)) if (!isPublic(m[1]!.toLowerCase())) return named(m[2]!, `_authToken for ${m[1]}`);
    const y = textOf(dir, ".yarnrc.yml"), token = /^\s*npmAuth(?:Token|Ident):\s*"?([^"\n]+)/m.exec(y);
    if (token && namedRegistries(dir, family).hosts.some((h) => !isPublic(h))) return named(token[1]!, "npmAuthToken");
  }
  if (family === "python") {
    for (const f of ["requirements.txt", "pip.conf"]) {
      const m = /(?:index-url)[ =]+[a-z]+:\/\/([^/\s]*)@([^/:\s]+)/.exec(textOf(dir, f));
      if (m) return named(m[1]!, `login for ${m[2]}`);
    }
  }
  return null;
}

/** What installs this repository's packages and what that install may reach; null when nothing is declared. */
export function installPlan(dir: string): InstallPlan | null {
  const detected = rootManifestInstall(dir)?.cmd ?? (/^\s*require\b/m.test(textOf(dir, "go.mod")) ? "go mod download" : textOf(dir, "Cargo.toml") ? "cargo fetch" : null);
  if (!detected) return null;
  const family: Family = detected.startsWith("yarn") ? "yarn" : /^(npm|pnpm|bun) /.test(detected) ? "npm" : detected.startsWith("cargo") ? "cargo" : detected.startsWith("go ") ? "go" : "python";
  // The box's own Python is read-only: a pip install goes into a virtual environment inside the clone.
  const cmd = detected.startsWith("python3 -m pip ") ? `python3 -m venv --system-site-packages .venv && .venv/bin/${detected.replace("python3", "python")}` : detected;
  const named = namedRegistries(dir, family);
  const hosts = new Set(named.whole ? named.hosts : [...named.hosts, ...DEFAULT_REGISTRIES[family]]);
  if (hosts.has("pypi.org")) hosts.add("files.pythonhosted.org");
  return { cmd, hosts: [...hosts], missing_secret: neededLogin(dir, family) };
}

/** Package caches kept inside the clone, so what the install fetched is there for the build and the tests. */
const depsEnv = (dir: string): Record<string, string> => ({ GOMODCACHE: join(dir, ".loki-deps", "go"), GOFLAGS: "-modcacherw", CARGO_HOME: join(dir, ".loki-deps", "cargo"), UV_LINK_MODE: "copy", POETRY_VIRTUALENVS_IN_PROJECT: "true", YARN_ENABLE_GLOBAL_CACHE: "false" });

/** What is running right now, ended when a person stops the scan. */
const live = new Set<() => void>();

/** The install in a box of its own: the clone writable, its .git not, the registries as the only way out, and no name of this machine's environment. */
async function installBoxed(plan: InstallPlan, dir: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; hosts: string[] }> {
  const hardening = sandboxHardeningFlags(), image = sandboxImage(env);
  if (typeof hardening === "string") return { code: 125, out: hardening, hosts: [] };
  const name = `loki-session-packages-${randomBytes(6).toString("hex")}`;
  const down = (): void => {
    spawnSync("docker", ["rm", "-f", name], { env: dockerClientEnv(), stdio: "ignore" });
    egressDown(name, env);
  };
  let up: { args: string[]; proxy: string };
  try { up = egressUp(name, registryPlan(plan.hosts), image, env); } catch (e) { down(); return { code: 125, out: e instanceof Error ? e.message : String(e), hosts: [] }; }
  live.add(down);
  try {
    const src = realpathSync(dir);
    const vars = Object.entries({ ...depsEnv(dir), HOME: "/tmp", CI: "1" }).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
    const args = ["run", "--rm", "--init", "--name", name, "--label", runLabel(env), ...extraLabelArgs("check"), ...hardening, "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777",
      "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, ...up.args, "--mount", `type=bind,src=${src},dst=${dir}`, "--mount", `type=bind,src=${join(src, ".git")},dst=${join(dir, ".git")},readonly`,
      "--workdir", dir, ...vars, "--entrypoint", "bash", image, "-c", plan.cmd];
    const r = await ran("docker", args, dir, dockerClientEnv());
    const hosts = [...new Set(egressLog(name, env).filter((l) => l.allowed).map((l) => l.host))];
    return { ...r, hosts };
  } finally {
    live.delete(down);
    down();
  }
}

function ran(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    let out = "";
    const keep = (d: Buffer): void => { out = (out + d.toString("utf8")).slice(-KEPT); };
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const end = (): void => { child.kill("SIGTERM"); };
    live.add(end);
    const finish = (code: number | null, text: string): void => { live.delete(end); done({ code, out: text }); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.once("error", (e) => finish(127, `${out}\n${e.message}`));
    child.once("close", (code) => finish(code, out));
  });
}

function runBoxed(cmd: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const c = checkCommand("sh", ["-c", cmd], { cwd, env });
  return ran(c.cmd, c.args, cwd, c.env ?? env);
}

/** True when the tests got going: they passed, or they ran and reported, rather than stopping on something missing. */
function started(code: number | null, out: string): boolean {
  if (code === 0) return true;
  if (code === 126 || code === 127) return false;
  const facts = startFacts(out);
  if (facts.passed || facts.assertion) return true;
  const ran = suiteFacts(out).executed ?? 0;
  return ran > 0 && !stripAnsi(out).split("\n").some((l) => isStartFailure(l));
}

async function scanOne(l: Listed, work: string, env: NodeJS.ProcessEnv, onStep: (step: OrgStep) => void | Promise<void>): Promise<OrgRow> {
  const row: OrgRow = { repo: l.name, state: "not_read", first_error: null, build_cmd: null, test_cmd: null, commit: null, recipe: null, missing_secret: null };
  const not = (why: string): OrgRow => ({ ...row, first_error: clip(why) });
  if (l.archived) return not("the repository is archived");
  if (l.empty) return not("the repository has no commits");
  const from = l.folder ?? l.address;
  if (!from) return not("the host gave no address to clone from");
  const dir = join(work, l.name.replace("/", "__"));
  await onStep("clone");
  const cloned = safeGitSpawn(work, ["clone", "--quiet", "--depth", "1", "--", from, dir], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, allowToken: true, encoding: "utf8" });
  if (cloned.status !== 0) return not(`it could not be cloned: ${firstError(cloned.stderr ?? "")}`);
  try {
    row.commit = safeGit(dir, ["rev-parse", "HEAD"]).trim() || null;
    const profile = buildProfile({ repoRoot: dir, lokiDirOverride: join(work, "profile") });
    // Read the repository before its install runs: what an install writes is never read as the repository's own word.
    const commands = discoverCommands(dir);
    row.build_cmd = commands.find((c) => c.kind === "build")?.cmd ?? null;
    row.test_cmd = commands.find((c) => c.kind === "test")?.cmd ?? null;
    // Inside a session container there is no second box to hold the install to the registries, so none is run there.
    const plan = env[IN_SESSION_CONTAINER_ENV] === "1" ? null : installPlan(dir);
    row.recipe = { repo: l.name, commit: row.commit ?? "", image: sandboxImage(env), install: plan?.cmd ?? null, hosts: [], build: row.build_cmd, test: row.test_cmd, facts: profile.facts.map((f) => ({ key: f.key, value: f.value, evidence: f.evidence })) };
    atomicWriteRecipe(row.recipe);
    if (!row.test_cmd) return not("no test command was found in it");
    let checkEnv = env;
    if (plan) {
      if (plan.missing_secret) return { ...row, state: "not_yet", missing_secret: plan.missing_secret, first_error: clip(`${plan.missing_secret} is missing on the Hub, so the private packages this project names were not installed.`) };
      await onStep("install");
      mkdirSync(join(dir, ".loki-deps"), { recursive: true });
      const r = await installBoxed(plan, dir, env);
      row.recipe.hosts = r.hosts;
      atomicWriteRecipe(row.recipe);
      if (r.code === 125) return not(firstError(r.out));
      if (r.code !== 0) return { ...row, state: "not_yet", first_error: firstError(r.out) };
      checkEnv = { ...env, ...depsEnv(dir), CARGO_NET_OFFLINE: "true" };
      // A virtual environment the install made holds the packages; its python is a link that only resolves inside the box.
      if (readdirSync(dir).includes(".venv")) {
        const inVenv = (c: string | null): string | null => c?.replace(/^python3 /, ".venv/bin/python ") ?? null;
        row.build_cmd = row.recipe.build = inVenv(row.build_cmd);
        row.test_cmd = row.recipe.test = inVenv(row.test_cmd);
        atomicWriteRecipe(row.recipe);
      }
    }
    for (const cmd of [row.build_cmd, row.test_cmd]) {
      if (!cmd) continue;
      await onStep(cmd === row.test_cmd ? "test" : "build");
      const r = await runBoxed(cmd, dir, checkEnv);
      if (sandboxRefused(r.out, r.code) || r.code === 125) return not(firstError(r.out));
      const good = cmd === row.test_cmd ? started(r.code, r.out) : r.code === 0;
      if (!good) return { ...row, state: "not_yet", first_error: firstError(r.out) };
    }
    return { ...row, state: "ready" };
  } catch (e) {
    return not(e instanceof Error ? e.message : String(e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function atomicWriteRecipe(r: OrgRecipe): void {
  const file = join(lokiDir(), "onboard", `${r.repo}.json`);
  mkdirSync(join(file, ".."), { recursive: true });
  atomicWriteJson(file, r);
}

/** Every repository the owner has on its host, one at a time. Throws one plain sentence when the list itself cannot be had. */
export async function scanOwner(owner: string, o: ScanOwnerOpts = {}): Promise<OrgRow[]> {
  const env = o.env ?? process.env;
  const parts = owner.split("/");
  const host = parts.length > 1 ? parts.shift()! : (env["GH_HOST"] || "github.com");
  const name = parts.join("/");
  const lister = ownerLister(host, name);
  if (!lister?.listRepositories) throw new Error(`Loki cannot list the repositories of an owner on ${host}`);
  const listed = await lister.listRepositories({ host, owner: name, env });
  if (!listed.ok) {
    const { reason } = listed as { reason: string };
    // 127: gh could not be started at all (integrations/github.ts)
    throw new Error(reason.endsWith("(gh exit 127)") ? "GitHub's command line tool (gh) could not be started on this machine. Install it, sign in with: gh auth login, then scan again." : reason);
  }
  const only = new Set((o.only ?? []).map((n) => n.toLowerCase()));
  const wanted = listed.value.filter((l) => NAME.test(l.name) && !l.name.split("/").includes("..") && (only.size === 0 || only.has(l.name.toLowerCase()) || only.has(l.name.split("/")[1]!.toLowerCase())));
  // The box is not optional here: these are many repositories nobody has read, so their commands never run as processes of this machine.
  const before = process.env["LOKI_ISOLATION"];
  if (process.env[IN_SESSION_CONTAINER_ENV] !== "1") process.env["LOKI_ISOLATION"] = "container";
  const work = mkdtempSync(join(tmpdir(), "loki-org-"));
  const rows: OrgRow[] = [];
  // A person's stop arrives as a signal: what runs in a box is ended with this process, and the clones are removed.
  const stopped = (code: number) => (): void => {
    for (const end of [...live]) end();
    rmSync(work, { recursive: true, force: true });
    process.exit(code);
  };
  // A hang-up is taken only when output goes to a terminal: a handler would undo the ignore that nohup set, and BSD nohup leaves stdin on the terminal.
  const stops: [NodeJS.Signals, () => void][] = [["SIGINT", stopped(130)], ["SIGTERM", stopped(143)]];
  if (process.stdout.isTTY || process.stderr.isTTY) stops.push(["SIGHUP", stopped(129)]);
  const flags = globalThis as Record<symbol, unknown>, owns = Symbol.for("loki.ownsStopSignals"), owned = flags[owns];
  flags[owns] = true; // cli.ts's blanket exit(130/143) stands down, or nothing here would be cleaned up
  for (const [sig, stop] of stops) process.once(sig, stop);
  try {
    // Every name first: a scan that is stopped or dies part way still shows what it did not reach.
    await o.onListed?.(wanted.map((l) => l.name));
    for (const l of wanted) {
      const row = await scanOne(l, work, { ...env, ...(process.env["LOKI_ISOLATION"] ? { LOKI_ISOLATION: process.env["LOKI_ISOLATION"] } : {}) }, (step) => o.onStep?.(l.name, step));
      rows.push(row);
      await o.onRow?.(row);
    }
  } finally {
    for (const [sig, stop] of stops) process.removeListener(sig, stop);
    flags[owns] = owned;
    if (before === undefined) delete process.env["LOKI_ISOLATION"];
    else process.env["LOKI_ISOLATION"] = before;
    rmSync(work, { recursive: true, force: true });
  }
  return rows;
}
