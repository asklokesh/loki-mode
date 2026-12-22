// Runs a check command (a test file, a suite, a proof script, a build) in a container when the run's sessions are in one, so repository code runs behind
// the same boundary whoever starts it: the same image and hardening flags, no network, no token, the installed dependencies read-only (as
// scripts/verify-pr-sandbox.sh gives them), and every path at the place it has on this machine, so a report file is read where the command wrote it.
// New file: the check spawns sit in ten modules (util, project_model, engine10) that must not load engine10/session.ts, which owns the session container.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { secretShapedName } from "../util/credential_env.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { egressDown, egressPlan, egressUp, registryEnv } from "./container_network.ts";
import { BOX_LABEL, installId, labelArgs } from "./box/labels.ts";
import { containerAsked, IN_SESSION_CONTAINER_ENV, sandboxHardeningFlags, sandboxImage } from "./providers.ts";

/** Said by a check that a container could not run, so a hold it causes is counted as the sandbox's (hold_labels.ts "sandbox"). */
export const SANDBOX_HOLD = "the container sandbox";
/** True when the output of a check says it was the sandbox that could not run it: Loki's own refusal, or docker's before the command began. */
export const sandboxRefused = (out: string, exitCode: number | null): boolean => out.includes(`${SANDBOX_HOLD} could not run this check`) || (exitCode === 125 && /^docker: /m.test(out));
/** The run's label on every container Loki starts for it: what is left when the run ends is removed by it. */
export const RUN_LABEL = "loki.run";
export const runLabel = (env: NodeJS.ProcessEnv = process.env): string => `${RUN_LABEL}=${env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`}`;
/** How long a session or check container's loki.end label reaches: a ceiling the age sweep reads (it also needs the run to be known and ended), not a time limit. */
const LABEL_END_SECONDS = 86_400;
/** The labels a box carries besides the run's: install, org, attempt, role and end (box/labels.ts). org is "local" and attempt "0" until a Hub gives them. */
export function extraLabelArgs(role: "box" | "check", env: NodeJS.ProcessEnv = process.env, given: { org?: string; attempt?: string } = {}): string[] {
  const all = labelArgs({ install: installId(env), org: given.org ?? "local", run: env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`, attempt: given.attempt ?? "0", role }, Math.floor(Date.now() / 1000) + LABEL_END_SECONDS);
  const out: string[] = [];
  for (let i = 0; i < all.length; i += 2) if (!all[i + 1]!.startsWith(`${BOX_LABEL.run}=`)) out.push(all[i]!, all[i + 1]!); // the run's own label is runLabel's, unchanged
  return out;
}
/** True when this run's checks go in a container: its sessions do (the supervisor settled LOKI_ISOLATION), and this process is not in one already. */
export const checksInContainer = (env: NodeJS.ProcessEnv = process.env): boolean => containerAsked(env) && env[IN_SESSION_CONTAINER_ENV] !== "1";

const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Ends as soon as the docker client is told to stop: the container ends with its first command, and everything the check started with it. */
const KEEPER = "trap 'exit 143' TERM INT HUP; \"$@\" <&0 & wait $!";
/** Folders a test runner writes inside node_modules: each is a fresh one in memory, so the packages themselves stay read-only. */
const RUNNER_CACHES = [".cache", ".vite", ".vite-temp"];
/** Names the container sets itself, that only mean something on this machine, or that belong to a model session or a login and never to a check. */
const HOST_ONLY = /^(PATH|HOME|TMPDIR|TMP|TEMP|PWD|OLDPWD|SHELL|USER|LOGNAME|SHLVL|_|DOCKER_.*|SSH_.*|DYLD_.*|LD_.*|__CF.*|XPC_.*|LOKI_CLAUDE_CLI|LOKI_SDK_NODE_MODULES|LOKI_ISOLATION.*|CLAUDE.*|ANTHROPIC_.*|AI_AGENT|OPENCODE_.*|GH_.*|GITHUB_.*|_LOKI_.*|GIT_CONFIG.*)$/;
/** Settings whose value names a folder Loki made for the check: that folder is shown to it. */
const NAMES_FOLDER = /^(LOKI_|PROVE_|XDG_|PYTHONPYCACHEPREFIX$|TMPDIR$)/;

const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isOwnDir = (p: string): boolean => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const canRun = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
const git = (cwd: string, args: string[]): string => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : "";
};
interface Tree { top: string; common: string }
const trees = new Map<string, Tree>();
function treeOf(cwd: string): Tree {
  let t = trees.get(cwd);
  if (!t) {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]), below = real(cwd).slice(real(top || cwd).length);
    const spelled = cwd.endsWith(below) ? cwd.slice(0, cwd.length - below.length) : cwd; // git answers with links resolved (macOS: /private/var for /var), and the command runs at the path it was given
    t = { top: top && within(real(cwd), real(top)) ? (real(spelled) === real(top) ? spelled : top) : cwd, common: git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) };
    trees.set(cwd, t);
  }
  return t;
}
const DEPS = ["node_modules", ".venv", "venv"];
/** The trees of the same repository whose installed packages a tree borrows by link: a base or attempt worktree Loki made has its run's own packages linked in
 *  (util/mutation_proof.ts linkDeps, util/base_guard.ts baseDepsLinker and baseDepsView). dirs: the folders to look in. A link to anywhere else is not
 *  followed, so a repository cannot have a folder of this machine shown to its tests. */
export function borrowedTrees(dirs: readonly string[]): string[] {
  const out = new Set<string>();
  const from = (link: string): void => {
    let to = "";
    try { to = resolve(dirname(link), readlinkSync(link)); } catch { return; }
    const own = treeOf(dirname(link)), other = treeOf(dirname(to));
    if (other.common && real(other.common) === real(own.common) && real(other.top) !== real(own.top)) out.add(within(to, other.top) ? other.top : dirname(to));
  };
  for (const d of dirs) {
    for (const deps of DEPS) {
      const at = join(d, deps);
      if (!isOwnDir(at)) {
        from(at);
        continue;
      }
      if (deps !== "node_modules") continue;
      let names: string[] = [];
      try { names = readdirSync(at); } catch { /* unreadable: nothing borrowed that can be seen */ }
      const entry = names.map((n) => join(at, n)).find((p) => { try { return isAbsolute(readlinkSync(p)); } catch { return false; } }); // baseDepsView: a folder of links, each to the same tree
      if (entry) from(entry);
    }
  }
  return [...out];
}
/** The absolute paths a command line or a setting names. */
const pathsIn = (text: string): string[] => [...text.matchAll(/(?<![\w.:/-])\/[^\s"'`=:;,|&<>()$*?]+/g)].map((m) => m[0]);

export interface CheckPlan { cmd: string; args: string[]; env: NodeJS.ProcessEnv; name: string }
/** The docker command line for one check. Pure but for the folders it makes under node_modules and an empty file a report is bound to. */
export function checkRunArgv(o: { cmd: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; image: string; hardening: readonly string[]; label: string; name: string; clientEnv?: NodeJS.ProcessEnv; stdin?: boolean }): CheckPlan {
  const cwd = resolve(o.cwd), tree = treeOf(cwd), tmpRoots = [...new Set([tmpdir(), "/tmp"].flatMap((d) => [d, real(d)]))];
  const mounts = new Map<string, { src: string; ro: boolean }>(), memory: string[] = [];
  const add = (dst: string, ro: boolean): void => {
    if (/[,\n]/.test(dst)) throw new Error(`a mounted path holds a comma or a newline: ${dst}`);
    if (!mounts.has(dst)) mounts.set(dst, { src: real(dst), ro });
  };
  add(tree.top, false);
  if (real(tree.top) !== tree.top) mounts.set(real(tree.top), { src: real(tree.top), ro: false });
  if (tree.common) add(tree.common, true);
  for (const top of new Set([tree.top, real(tree.top)])) if (existsSync(join(top, ".git"))) add(join(top, ".git"), true); // a worktree's is a file that names its git folder: rewritten, git on this machine would run what it names
  const upTo = (from: string): string[] => {
    const dirs: string[] = [];
    for (let d = from; within(d, tree.top); d = dirname(d)) {
      dirs.push(d);
      if (d === tree.top || d === dirname(d)) break;
    }
    return dirs;
  };
  const inMemory = (packages: string): void => {
    for (const c of RUNNER_CACHES) {
      try { mkdirSync(join(packages, c), { recursive: true }); } catch { continue; }
      if (!memory.includes(join(packages, c))) memory.push(join(packages, c));
    }
  };
  for (const d of upTo(cwd)) {
    for (const deps of DEPS) {
      const at = join(d, deps);
      if (!isOwnDir(at)) continue;
      if (deps === "node_modules") inMemory(at);
      add(at, true);
    }
  }
  // The packages are linked in from the run's own tree: without that tree the command would fail on its first import, which reads as a failure of the code.
  const linked = [...new Set([cwd, ...o.args.filter((a) => !a.startsWith("-") && !/[\s\n]/.test(a)).map((a) => dirname(resolve(cwd, a)))].flatMap(upTo))];
  for (const top of borrowedTrees(linked)) {
    add(top, true);
    for (const d of linked) {
      const packages = join(top, relative(tree.top, d), "node_modules");
      if (isOwnDir(packages)) inMemory(packages);
    }
  }
  const seen = (p: string): boolean => [...mounts.keys()].some((m) => within(p, m));
  /** A path outside the tree the command needs: Loki's own scripts read-only, a folder of its own under the temp root, or one report file there. */
  const reach = (p: string): void => {
    if (seen(p)) return;
    if (within(p, REPO_ROOT)) return add(REPO_ROOT, true);
    const root = tmpRoots.find((r) => within(p, r) && p !== r);
    if (!root) return;
    const own = join(root, p.slice(root.length + 1).split("/")[0]!);
    if (isDir(own)) return add(own, false);
    if (own !== p) return;
    try { if (!existsSync(p)) writeFileSync(p, "", { mode: 0o600 }); } catch { return; }
    add(p, false);
  };
  for (const a of [o.cmd, ...o.args]) pathsIn(a).forEach(reach);
  const names: string[] = [];
  for (const [k, v] of Object.entries(o.env)) if (v?.startsWith("/") && !v.includes(":") && NAMES_FOLDER.test(k)) reach(v);
  const tmp = o.env["TMPDIR"], inside = tmp && !tmpRoots.includes(tmp.replace(/\/$/, "")) && seen(tmp) ? tmp : "/tmp"; // a scratch folder of the check's own, where Loki put what it needs
  for (const [k, v] of Object.entries(o.env)) {
    if (v === undefined || HOST_ONLY.test(k) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || (secretShapedName(k, v) && !k.startsWith("LOKI_PROOF_"))) continue; // LOKI_PROOF_TOKEN is the mark of this one re-run, not a login
    if (v.startsWith("/") && !v.includes(":") && !seen(v)) continue;
    names.push(k);
  }
  names.sort();
  /** A tool named by its place on this machine is found by its name in the image. */
  const tool = (a: string): string => a.startsWith("/") && !seen(a) && canRun(a) ? basename(a) : a;
  const ownBins = (o.env["PATH"] ?? "").split(":").filter((d) => d.startsWith("/") && seen(d));
  const limit = o.timeoutMs !== undefined && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? ["timeout", "-k", "2", String(Math.ceil(o.timeoutMs / 1000) + 5)] : [];
  const ordered = [...mounts].sort(([a], [b]) => a.length - b.length);
  const clientEnv: NodeJS.ProcessEnv = { ...(o.clientEnv ?? dockerClientEnv()), ...Object.fromEntries(names.map((k) => [k, o.env[k]])) };
  const args = ["run", "--rm", "--init", ...(o.stdin ? ["--interactive"] : []), "--name", o.name, "--label", o.label, ...extraLabelArgs("check"), "--log-driver", "none", ...o.hardening, "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777",
    "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, "--network", "none", "--workdir", cwd,
    ...ordered.flatMap(([dst, m]) => ["--mount", `type=bind,src=${m.src},dst=${dst}${m.ro ? ",readonly" : ""}`]),
    ...memory.flatMap((dst) => ["--mount", `type=tmpfs,dst=${dst},tmpfs-mode=1777`]),
    "--env", "HOME=/tmp", "--env", `TMPDIR=${inside}`, "--env", `PATH=${[...ownBins, IMAGE_PATH].join(":")}`, "--env", `${IN_SESSION_CONTAINER_ENV}=1`, ...names.flatMap((k) => ["--env", k]),
    "--entrypoint", "bash", o.image, "-c", KEEPER, "loki-check", ...limit, tool(o.cmd), ...o.args.map(tool)];
  return { cmd: "docker", args, env: clientEnv, name: o.name };
}
/** What the docker client itself needs: never a name of the session or the check. */
export function dockerClientEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: process.env["PATH"], HOME: process.env["HOME"] };
  for (const k of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"]) if (process.env[k]) out[k] = process.env[k];
  return out;
}
/** stdin: the command reads what the caller writes to it. */
export interface CheckOpts { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: boolean }
/** The command as given on a run whose sessions are on this machine; else the same command in a container. Fails closed: without the hardening flags the
 *  command that comes back prints why and exits 126, which every reader takes for a check that could not start. */
export function checkCommand(cmd: string, args: readonly string[], o: CheckOpts = {}): { cmd: string; args: string[]; env?: NodeJS.ProcessEnv } {
  if (!checksInContainer()) return { cmd, args: [...args], ...(o.env ? { env: o.env } : {}) };
  const refuse = (why: string): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } => ({ cmd: "sh", args: ["-c", 'echo "$1" >&2; exit 126', "sh", `${SANDBOX_HOLD} could not run this check: ${why}`], env: { PATH: process.env["PATH"] } });
  const hardening = sandboxHardeningFlags();
  if (typeof hardening === "string") return refuse(hardening);
  try {
    return checkRunArgv({ cmd, args, cwd: o.cwd ?? process.cwd(), env: o.env ?? process.env, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}), ...(o.stdin ? { stdin: true } : {}), image: sandboxImage(process.env), hardening, label: runLabel(), name: `loki-check-${randomBytes(6).toString("hex")}` });
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
}
/** checkCommand as one argv, for the callers that spawn a list. */
export function checkArgv(argv: readonly string[], o: CheckOpts = {}): { argv: string[]; env?: NodeJS.ProcessEnv } {
  const c = checkCommand(argv[0]!, argv.slice(1), o);
  return { argv: [c.cmd, ...c.args], ...(c.env ? { env: c.env } : {}) };
}
/** Removes every container of a run that is still there: a check whose docker client was killed outright, or a session of a worker that died. */
export function sweepRunContainers(runId: string): void {
  const env = dockerClientEnv(), r = spawnSync("docker", ["ps", "-aq", "--filter", `label=${RUN_LABEL}=${runId}`], { env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
  const ids = (r.stdout ?? "").split(/\s+/).filter((x) => /^[0-9a-f]{6,}$/.test(x));
  if (ids.length > 0) spawnSync("docker", ["rm", "-f", ...ids], { env, stdio: "ignore", timeout: 60_000 });
}

// ---- whether a repository's own tools are in the image ---------------------------------------------------------------------
/** What a manifest needs to be built or tested. A repository whose toolchain the image lacks is not run in it by default: every check would fail there. */
const NEEDS: readonly (readonly [RegExp, string])[] = [
  [/(^|\/)package\.json$/, "node"], [/(^|\/)pnpm-lock\.yaml$/, "pnpm"], [/(^|\/)yarn\.lock$/, "yarn"], [/(^|\/)bun\.lockb?$/, "bun"],
  [/(^|\/)(pyproject\.toml|setup\.py|requirements[\w.-]*\.txt)$/, "python3"], [/(^|\/)go\.mod$/, "go"], [/(^|\/)Cargo\.toml$/, "cargo"],
  [/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/, "java"], [/(^|\/)Gemfile$/, "ruby"], [/(^|\/)composer\.json$/, "php"], [/\.(sln|slnx|csproj)$/, "dotnet"],
  [/(^|\/)mix\.exs$/, "mix"], [/(^|\/)Package\.swift$/, "swift"], [/(^|\/)pubspec\.yaml$/, "dart"], [/(^|\/)CMakeLists\.txt$/, "cmake"], [/^Makefile$/, "make"],
];
const FIT_SCRIPT = 'for t in "$@"; do case "$t" in venv:*) "${t#venv:}/bin/python" -c "import encodings" >/dev/null 2>&1 || echo "$t" ;; pytest) python3 -c "import pytest" >/dev/null 2>&1 || echo "$t" ;; *) command -v "$t" >/dev/null 2>&1 || echo "$t" ;; esac; done; echo loki-fit-end';
/** The tools the tracked manifests up to two folders deep call for. */
export function neededTools(repoDir: string): string[] {
  const files = git(repoDir, ["ls-files"]).split("\n").filter((f) => f.split("/").length <= 3), out = new Set<string>();
  for (const f of files) for (const [re, tool] of NEEDS) if (re.test(f)) out.add(tool);
  if (out.has("python3")) {
    const venv = [".venv", "venv"].find((d) => existsSync(join(repoDir, d, "bin", "python")));
    out.add(venv ? `venv:${join(repoDir, venv)}` : "pytest");
  }
  return [...out].sort();
}
/** Why this repository cannot be worked on in the session image, or null. ownTree: the run has a worktree of its own, whose packages can be installed for
 *  the container; a person's checkout is never touched, so packages built for another system rule the container out there. */
export function repoUnfit(repoDir: string, ownTree: boolean, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null {
  if (!ownTree && platform !== "linux" && existsSync(join(repoDir, "node_modules"))) return `the packages installed in this checkout are built for ${platform}, and the container runs linux`;
  const tools = neededTools(repoDir), hardening = sandboxHardeningFlags(), image = sandboxImage(env);
  if (tools.length === 0 || typeof hardening === "string") return null;
  const top = real(repoDir), r = spawnSync("docker", ["run", "--rm", "--label", runLabel(env), ...hardening, "--read-only", "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, "--network", "none",
    "--mount", `type=bind,src=${top},dst=${repoDir},readonly`, "--entrypoint", "sh", image, "-c", FIT_SCRIPT, "loki-fit", ...tools], { env: dockerClientEnv(), encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
  const lines = (r.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.pop() !== "loki-fit-end") return `the image ${image} did not start on this repository`;
  if (lines.length === 0) return null;
  const said = lines.map((t) => t === "pytest" ? "pytest (this repository has no virtual environment to bring one)" : t.startsWith("venv:") ? "a Python that can use this repository's virtual environment" : t);
  return `this repository needs ${said.join(", ")}, which the image ${image} does not have (build your own on it and name it in LOKI_SANDBOX_IMAGE)`;
}

// ---- a worktree's packages, installed for the container ----------------------------------------------------------------------
const INSTALLS: readonly (readonly [string, string])[] = [
  ["package-lock.json", "npm ci --no-audit --no-fund"], ["npm-shrinkwrap.json", "npm ci --no-audit --no-fund"], ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"], ["bun.lock", "bun install --frozen-lockfile"], ["bun.lockb", "bun install --frozen-lockfile"],
];
/** A run-owned worktree's node_modules, copied from a checkout on another system, replaced by an install inside the container from the same lockfiles, with
 *  the registries as its only way out. What it did, in one line, or null when there was nothing to do. The checkout the packages were copied from is not touched. */
export function installForContainer(worktree: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null {
  if (platform === "linux" || !existsSync(join(worktree, "node_modules"))) return null;
  const locks = git(worktree, ["ls-files"]).split("\n").flatMap((f) => { const i = INSTALLS.find(([l]) => basename(f) === l); return i && !f.includes("node_modules/") ? [{ dir: dirname(f), cmd: i[1] }] : []; });
  if (locks.length === 0) return "the packages copied into the worktree are built for this machine and there is no lockfile to install them again from; the session installs what it needs";
  const hardening = sandboxHardeningFlags(), image = sandboxImage(env);
  if (typeof hardening === "string") return null;
  const found = spawnSync("find", [worktree, "-name", "node_modules", "-type", "d", "-prune"], { encoding: "utf8", timeout: 60_000 });
  for (const d of (found.stdout ?? "").split("\n").filter((p) => p.startsWith(`${worktree}/`))) rmSync(d, { recursive: true, force: true });
  const name = `loki-session-packages-${randomBytes(6).toString("hex")}`, plan = egressPlan({ endpoint: "" }, worktree, env), up = egressUp(name, plan, image, env);
  try {
    const own = registryEnv(plan.logins, up.proxy), script = locks.map((l) => `cd "${worktree}/${l.dir}" && ${l.cmd}`).join(" && ");
    const r = spawnSync("docker", ["run", "--rm", "--init", "--name", name, "--label", runLabel(env), ...hardening, "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g,mode=1777", "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      ...up.args, "--mount", `type=bind,src=${real(worktree)},dst=${worktree}`, "--env", "HOME=/tmp", "--env", "CI=1", ...Object.entries(own).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--entrypoint", "bash", image, "-c", script],
      { env: dockerClientEnv(), encoding: "utf8", timeout: 900_000, stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0) return "the worktree's packages were installed again inside the container (the ones in your checkout are built for this machine)";
    return `the worktree's packages could not be installed inside the container (${(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 160) || `exit ${r.status}`}); the session installs what it needs`;
  } finally {
    egressDown(name, env);
  }
}
