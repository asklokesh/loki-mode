// The front end of `loki start --workspace NAME` and `loki start --deploy ...`: a workspace run, and a deploy as its own step after the build.
// The build (and every check session under it) is started with an environment that holds no deploy credential: they are taken out of the
// process environment first (credentials.ts) and come back only inside the provider commands the deploy step spawns. Ported from the
// front-end block of cmd_start in autonomy/loki. --workspace and --deploy can be combined: the change of a finished workspace goal is deployed by the
// road of a finished program (`loki deploy program`, program_deploy.ts), or by `loki deploy to` when it changed one repository.

import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { holdDeployCredentials, withoutDeployCredentials } from "./credentials.ts";
import { parseDeployArgs, runDeploy, runPreview } from "./deploy.ts";
import { builtCommit } from "./gate.ts";
import type { PreviewResult } from "./adapters/hosted_preview.ts";
import type { WorkspaceGoal } from "../workspace/index.ts";
import { NC, RED } from "./record.ts";

export interface FrontArgs {
  workspace: string; deploy: boolean; healthUrl: string; healthMatch: string; autoRollback: boolean; destination: string; canary: boolean;
  envFile: string; domain: string; target: string; github: boolean; rest: string[];
}
export interface FrontDeps {
  /** The start without the front flags. Gets the environment the build and its check sessions run in. */
  build(rest: string[], env: NodeJS.ProcessEnv): Promise<number>;
  workspace(name: string, brief: string): Promise<{ rc: number; goal: WorkspaceGoal | null }>;
  deploy(args: string[]): Promise<number>;
  /** The live preview step. Its `url` is the live address: what proves the app's lines again on the live link takes it from here.
   *  `build`: the commit to show, or when the build began (its newest run then names the commit). */
  preview(args: string[], build: string | number): Promise<Pick<PreviewResult, "rc" | "url">>;
  publish(): Promise<number>;
}

/** True when the start line carries a front-end flag. */
export function hasFrontFlag(args: readonly string[]): boolean {
  return args.some((a) => a === "--workspace" || a === "--deploy" || /^--(workspace|health-url|health-match|destination|domain)=/.test(a) || ["--health-url", "--health-match", "--auto-rollback", "--destination", "--canary", "--domain"].includes(a));
}

const VALUE_FLAGS = new Set(["--provider", "--brief", "--budget", "--cost", "--prd", "--issue", "--isolation", "--compliance", "--max-duration", "--max-time", "--log-level", "--bmad-project", "--openspec", "--mirofish-rounds", "--mirofish-timeout", "--output", "--config", "--vars", "--env-file", "--remote", "--attempts", "--mirofish-docker"]);
const BOOL_FLAGS = new Set(["--parallel", "--allow-haiku", "--regen-prd", "--regenerate-prd", "--regen", "--fresh-prd", "--bg", "--background", "--simple", "--complex", "--github", "--no-dashboard", "--api", "--sandbox", "--skip-memory", "--yes", "-y", "--quiet", "--mirofish-bg", "--no-mirofish", "--no-plan", "--fast", "--repo-fast", "--full", "--repo-full", "--dry-run", "--no-start", "--worktree", "-w", "--pr", "--prepare-pr", "--ship", "--detach", "-d", "--help", "-h", "--resume", "--"]);

const fail = (msg: string, code = 2): { error: string; code: number } => ({ error: `${RED}${msg}${NC}\n`, code });

/** Splits the front-end flags out of a start line. A flag value that starts with `-` is refused. --env-file, --target and --github are deploy flags only when --deploy is on the line. */
export function parseFront(args: readonly string[]): FrontArgs | { error: string; code: number } {
  const f: FrontArgs = { workspace: "", deploy: false, healthUrl: "", healthMatch: "", autoRollback: false, destination: "", canary: false, envFile: "", domain: "", target: "", github: false, rest: [] };
  const depIn = args.includes("--deploy");
  const takes = (a: string, i: number, what: string): string | { error: string; code: number } => {
    const n = args[i + 1];
    return n !== undefined && n !== "" && !n.startsWith("-") ? n : fail(`${a} requires ${what}`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.startsWith("--") && a.includes("=") ? a.slice(0, a.indexOf("=")) : "";
    const val = eq ? a.slice(a.indexOf("=") + 1) : "";
    const set = <K extends keyof FrontArgs>(k: K, name: string, what: string): { error: string; code: number } | null => {
      if (eq === name) { (f[k] as string) = val; return null; }
      const v = takes(a, i, what);
      if (typeof v !== "string") return v;
      (f[k] as string) = v; i++;
      return null;
    };
    let r: { error: string; code: number } | null = null;
    if (a === "--destination" || eq === "--destination") r = set("destination", "--destination", "preview, staging or production");
    else if (a === "--domain" || eq === "--domain") r = set("domain", "--domain", "a hostname");
    else if (a === "--env-file" || eq === "--env-file") { if (!depIn) { f.rest.push(a); continue; } r = set("envFile", "--env-file", "a file path"); }
    else if (a === "--target" || eq === "--target") { if (!depIn) { f.rest.push(a); continue; } r = set("target", "--target", "the name of a target in .loki/policies.json"); }
    else if (a === "--canary") f.canary = true;
    else if (a === "--github") { if (depIn) f.github = true; else f.rest.push(a); }
    else if (a === "--workspace" || eq === "--workspace") r = set("workspace", "--workspace", "a workspace name");
    else if (a === "--deploy") f.deploy = true;
    else if (a === "--health-url" || eq === "--health-url") r = set("healthUrl", "--health-url", "a URL");
    else if (a === "--health-match" || eq === "--health-match") r = set("healthMatch", "--health-match", "a string");
    else if (a === "--auto-rollback") f.autoRollback = true;
    else f.rest.push(a);
    if (r) return r;
  }
  if ((f.healthUrl || f.healthMatch || f.autoRollback || f.destination || f.canary || f.domain) && !f.deploy) return fail("--health-url, --health-match, --auto-rollback, --destination, --canary and --domain apply only with --deploy");
  if (f.deploy) {
    if (f.destination && !["preview", "staging", "production"].includes(f.destination)) return fail("loki deploy --destination must be one of: preview, staging, production");
    if (f.autoRollback && !f.healthUrl) return fail("loki deploy --auto-rollback requires --health-url (no health signal, no rollback)");
    if (f.healthMatch && !f.healthUrl) return fail("loki deploy --health-match requires --health-url");
    if (f.canary && f.destination && f.destination !== "production") return fail("loki deploy --canary only applies to --destination production");
  }
  return f;
}

/** The brief of a workspace start: the --brief value, else the words that are not flags or flag values. */
export function workspaceBrief(rest: readonly string[]): string[] | { error: string; code: number } {
  const brief: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--brief=")) brief.push(a.slice(8));
    else if (a === "--brief") { if (rest[i + 1] !== undefined) brief.push(rest[++i]!); }
    else if (a === "--session-model" || a === "--max-cost") i++; // bin/loki translates --model and forwards --max-cost; a workspace start ignores both
    else if (a.startsWith("--session-model=") || a.startsWith("--max-cost=")) continue;
    else if (a.startsWith("-")) {
      const name = a.split("=")[0]!;
      if (!VALUE_FLAGS.has(name) && !BOOL_FLAGS.has(name) && name !== "--mirofish") return { error: `${RED}Unknown option: ${a}${NC}\n`, code: 64 };
      if (a.includes("=") && a.startsWith("--")) continue;
      if (VALUE_FLAGS.has(name)) i++;
      else if (name === "--mirofish") { const n = rest[i + 1]; if (n && !n.startsWith("--")) i++; }
    } else brief.push(a);
  }
  return brief;
}

function deployArgs(f: FrontArgs): string[] {
  const a = ["--execute"];
  if (f.healthUrl) a.push("--health-url", f.healthUrl);
  if (f.healthMatch) a.push("--health-match", f.healthMatch);
  if (f.autoRollback) a.push("--auto-rollback");
  if (f.destination) a.push("--destination", f.destination);
  if (f.canary) a.push("--canary");
  if (f.envFile) a.push("--env-file", f.envFile);
  if (f.domain) a.push("--domain", f.domain);
  if (f.target) a.push("--target", f.target);
  return a;
}

/** The `loki start` exit codes after which the build is there to look at (docs/exit-codes.md): done, failed, stopped at a cap, stalled, or not proven. After any
 *  other code (usage, a contradictory request, cancelled) there is no build, so no preview either. */
const LOOKABLE = new Set([0, 1, 3, 5, 6]);

/** `build`: the commit, or when the build began. The preview is of the commit that build left, never of the checkout, which is back on the code from before it. */
async function previewStep(args: string[], build: string | number): Promise<Pick<PreviewResult, "rc" | "url">> {
  const o = parseDeployArgs(args);
  if ("done" in o) return { rc: o.done, url: "" };
  if ("error" in o) {
    process.stderr.write(`${o.error}\n`);
    return { rc: o.code, url: "" };
  }
  const commit = typeof build === "string" ? build : builtCommit(o.dir, build);
  if (commit) return runPreview(o, process.env, commit);
  process.stderr.write(`${RED}No live preview was made: this start left no commit in ${resolve(o.dir)}.${NC} If it worked in another folder, run this there, on the commit you want to see: loki deploy --execute --destination preview\n`);
  return { rc: 1, url: "" };
}

const spawnInherit = (cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> =>
  new Promise((res) => {
    const child = spawn(cmd, args, { env, stdio: "inherit" });
    child.on("error", () => res(1));
    child.on("close", (code) => res(code ?? 1));
  });

export function productionDeps(): FrontDeps {
  return {
    build: (rest, env) => spawnInherit(join(REPO_ROOT, "bin", "loki"), ["start", ...rest], env),
    workspace: async (name, brief) => {
      const { runWorkspaceStart } = await import("../workspace/index.ts");
      return await runWorkspaceStart(name, brief);
    },
    deploy: (args) => runDeploy(args),
    preview: previewStep,
    publish: () => spawnInherit("bash", [join(REPO_ROOT, "autonomy", "loki"), "github", "publish"], process.env),
  };
}

/** Why the change of a workspace goal could never be deployed with these flags, known before the goal is started; null when it can be. */
function workspaceDeployRefusal(f: FrontArgs): string | null {
  const one = ([["--health-url", f.healthUrl], ["--health-match", f.healthMatch], ["--auto-rollback", f.autoRollback], ["--canary", f.canary], ["--env-file", f.envFile], ["--domain", f.domain]] as const).filter(([, v]) => v).map(([k]) => k);
  if (f.target && one.length) return `${one.join(", ")} ${one.length === 1 ? "is" : "are"} for the deploy of one repository; for a workspace set the address and the health path of each target in .loki/policies.json and its secrets with loki deploy secrets, and start again without ${one.length === 1 ? "it" : "them"}`;
  if (!f.target && f.destination !== "preview") return `--deploy of a workspace to ${f.destination || "production"} needs --target NAME, a target listed in .loki/policies.json of each repository it changes; add it, or use --destination preview`;
  return null;
}

/** Deploys the change of a finished workspace goal. With a target: every gate, yes and hold of `loki deploy`, in the order of the goal. With none: a live preview
 *  of each repository that a host can run. */
async function deployGoal(f: FrontArgs, goal: WorkspaceGoal, deps: FrontDeps): Promise<number> {
  const environment = f.destination || "production";
  if (f.target) {
    const args = goal.program ? ["program", goal.program, "--target", f.target, "--environment", environment, "--dir", goal.home] : ["to", environment, "--target", f.target, "--commit", goal.builds[0]!.commit, "--dir", goal.home];
    const rc = await deps.deploy(args);
    if (rc !== 0) process.stderr.write(`${RED}The goal of workspace ${f.workspace} is done, but its deploy to ${environment} of ${f.target} did not finish, for the reasons above.${NC} When they are settled, run: loki deploy ${args.map((a) => (/^[\w./:@=-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ")}\n`);
    return rc;
  }
  const { typeAt } = await import("./adapters/hosted_preview.ts");
  const shown = goal.builds.filter((b) => typeAt(b.dir, b.commit) !== "");
  if (!shown.length) { process.stderr.write(`${RED}--deploy found no repository this goal changed in workspace ${f.workspace} with a deployable project; nothing was deployed${NC}\n`); return 1; }
  for (const b of shown) {
    process.stdout.write(`Making a preview of ${b.repo} at ${b.commit.slice(0, 12)}\n`);
    const made = await deps.preview([...deployArgs(f), "--dir", b.dir], b.commit);
    if (made.rc !== 0) { process.stderr.write(`${RED}the preview of ${b.repo} exited ${made.rc}; the repositories after it got none${NC}\n`); return made.rc; }
  }
  return 0;
}

/** `loki start` with --workspace and/or --deploy. Returns the exit code. */
export async function runFront(args: readonly string[], deps: FrontDeps = productionDeps(), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const f = parseFront(args);
  if ("error" in f) { process.stderr.write(f.error); return f.code; }
  const never = f.workspace && f.deploy ? workspaceDeployRefusal(f) : null;
  if (never) { process.stderr.write(`${RED}loki start --workspace ${f.workspace}: ${never}. Nothing was started.${NC}\n`); return 2; }
  // Before any build or check session starts: the deploy credentials leave this environment and wait for the deploy step.
  if (f.deploy) holdDeployCredentials(env);
  const preview = f.deploy && f.destination === "preview";
  let rc = 0;
  let goal: WorkspaceGoal | null = null;
  if (f.workspace) {
    const brief = workspaceBrief(f.rest);
    if (!Array.isArray(brief)) { process.stderr.write(brief.error); return brief.code; }
    if (brief.length === 0) { process.stderr.write(`${RED}loki start --workspace ${f.workspace} needs a brief or an issue ref${NC}\n`); return 2; }
    const w = await deps.workspace(f.workspace, brief.join(" "));
    rc = w.rc; goal = w.goal;
    if (!f.deploy) return rc;
    if (rc !== 0) { process.stderr.write(`${RED}workspace exited ${rc}: not deploying${NC}\n`); return rc; }
  } else {
    const began = Date.now();
    rc = await deps.build(f.rest, withoutDeployCredentials(env));
    if (preview && LOOKABLE.has(rc)) {
      // A preview is made of any build that starts; one that is not VERIFIED is labelled so. The run's own code stays the answer when it is not 0.
      if (rc !== 0) process.stdout.write(`start exited ${rc}: this build is not proven, and a preview of it says so\n`);
      const made = await deps.preview(deployArgs(f), began);
      if (rc !== 0 || made.rc !== 0) return rc || made.rc;
      return f.github ? await deps.publish() : 0;
    }
    if (rc !== 0) { process.stderr.write(`${RED}start exited ${rc}: not deploying${NC}\n`); return rc; }
  }
  let drc = 0;
  if (f.workspace) {
    if (!goal) { process.stderr.write(`${RED}The record of the goal of workspace ${f.workspace} does not say it is finished, so nothing was deployed; see it with loki status${NC}\n`); return 1; }
    drc = await deployGoal(f, goal, deps);
    if (drc !== 0) return drc;
  } else {
    drc = await deps.deploy(deployArgs(f));
    if (drc !== 0) return drc;
  }
  if (f.github) drc = await deps.publish();
  return drc;
}
