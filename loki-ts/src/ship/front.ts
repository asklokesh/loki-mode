// The front end of `loki start --workspace NAME` and `loki start --deploy ...`: a workspace run, and a deploy as its own step after the build.
// The build (and every check session under it) is started with an environment that holds no deploy credential: they are taken out of the
// process environment first (credentials.ts) and come back only inside the provider commands the deploy step spawns. Ported from the
// front-end block of cmd_start in autonomy/loki. --workspace and --deploy can now be combined: after a workspace run that ended 0, each
// repo that has a deployable project is deployed from its own worktree, on its own receipt.

import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { holdDeployCredentials, withoutDeployCredentials } from "./credentials.ts";
import { parseDeployArgs, runDeploy, runPreview } from "./deploy.ts";
import { builtCommit } from "./gate.ts";
import { detectType } from "./providers.ts";
import type { PreviewResult } from "./adapters/hosted_preview.ts";
import { NC, RED } from "./record.ts";

export interface FrontArgs {
  workspace: string; deploy: boolean; healthUrl: string; healthMatch: string; autoRollback: boolean; destination: string; canary: boolean;
  envFile: string; domain: string; target: string; github: boolean; rest: string[];
}
export interface FrontDeps {
  /** The start without the front flags. Gets the environment the build and its check sessions run in. */
  build(rest: string[], env: NodeJS.ProcessEnv): Promise<number>;
  workspace(name: string, brief: string): Promise<{ rc: number; worktrees: Record<string, string>; ordered: string[] }>;
  deploy(args: string[]): Promise<number>;
  /** The live preview step. Its `url` is the live address: what proves the app's lines again on the live link takes it from here. */
  preview(args: string[], sinceMs: number): Promise<Pick<PreviewResult, "rc" | "url">>;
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

/** `sinceMs`: when the build began. The preview is of the commit that build left, never of the checkout, which is back on the code from before it. */
async function previewStep(args: string[], sinceMs: number): Promise<Pick<PreviewResult, "rc" | "url">> {
  const o = parseDeployArgs(args);
  if ("done" in o) return { rc: o.done, url: "" };
  if ("error" in o) {
    process.stderr.write(`${o.error}\n`);
    return { rc: o.code, url: "" };
  }
  const commit = builtCommit(o.dir, sinceMs);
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
      const r = await runWorkspaceStart(name, brief);
      return { rc: r.rc, worktrees: r.worktrees, ordered: r.ordered };
    },
    deploy: (args) => runDeploy(args),
    preview: previewStep,
    publish: () => spawnInherit("bash", [join(REPO_ROOT, "autonomy", "loki"), "github", "publish"], process.env),
  };
}

/** `loki start` with --workspace and/or --deploy. Returns the exit code. */
export async function runFront(args: readonly string[], deps: FrontDeps = productionDeps(), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const f = parseFront(args);
  if ("error" in f) { process.stderr.write(f.error); return f.code; }
  // Before any build or check session starts: the deploy credentials leave this environment and wait for the deploy step.
  if (f.deploy) holdDeployCredentials(env);
  const preview = f.deploy && f.destination === "preview";
  let rc = 0;
  let worktrees: Record<string, string> = {};
  let ordered: string[] = [];
  if (f.workspace) {
    const brief = workspaceBrief(f.rest);
    if (!Array.isArray(brief)) { process.stderr.write(brief.error); return brief.code; }
    if (brief.length === 0) { process.stderr.write(`${RED}loki start --workspace ${f.workspace} needs a brief or an issue ref${NC}\n`); return 2; }
    const w = await deps.workspace(f.workspace, brief.join(" "));
    rc = w.rc; worktrees = w.worktrees; ordered = w.ordered;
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
    const targets = ordered.filter((r) => worktrees[r] && detectType(worktrees[r]!));
    if (Object.keys(worktrees).length === 0) { // a finished goal removes its working folders (plan/driver.ts)
      process.stderr.write(`${RED}The goal of workspace ${f.workspace} is done and its working folders are removed, so nothing was deployed from here.${NC} Deploy its change with: loki deploy program <id> --target T --environment E\n`);
      return 1;
    }
    if (!targets.length) { process.stderr.write(`${RED}--deploy found no repo of workspace ${f.workspace} with a deployable project; nothing was deployed${NC}\n`); return 1; }
    for (const r of targets) {
      process.stdout.write(`Deploying ${r} from ${worktrees[r]}\n`);
      drc = await deps.deploy([...deployArgs(f), "--dir", worktrees[r]!]);
      if (drc !== 0) { process.stderr.write(`${RED}deploy of ${r} exited ${drc}; the repos after it were not deployed${NC}\n`); return drc; }
    }
  } else {
    drc = await deps.deploy(deployArgs(f));
    if (drc !== 0) return drc;
  }
  if (f.github) drc = await deps.publish();
  return drc;
}
