// `loki doctor --fix`: apply safe automatic fixes, print exact commands for
// anything that needs sudo, a system package manager or a network install.
// Safe = local, reversible, inside the user's own home or project dir.

import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { writeExclusiveTmp } from "../util/atomic.ts";
import { shellQuote } from "../util/shell.ts";
import { PROVIDERS } from "../runner/types.ts";
import { GITHUB, ghHost, loginCommand } from "../util/code_host.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { BUN_FIX, claudeAuthStatusLoggedIn, evaluateClaudeLogin } from "./doctor.ts";

export interface FixResult {
  applied: string[];
  manual: string[];
  /** Required fixes that could not be completed. */
  failed: string[];
}

export interface StepOutcome {
  status: number | null;
  stderr: string;
}

/** Runs one command (argv[0] plus args). Injectable so tests never install anything. */
export type StepRunner = (argv: readonly string[]) => StepOutcome;

export interface FixDeps {
  has?: (cmd: string) => boolean;
  runner?: StepRunner;
  tty?: boolean;
  yes?: boolean;
  confirm?: (question: string) => boolean;
  loggedIn?: () => "yes" | "no" | "";
  ghLoggedIn?: () => "yes" | "no" | "";
  json?: boolean;
}

const PROVIDER_CLIS = PROVIDERS;
const CLAUDE_INSTALL = ["npm", "install", "-g", "@anthropic-ai/claude-code"] as const;
const CLAUDE_LOGIN = ["claude", "auth", "login"] as const;

const defaultRunner = (argv: readonly string[], json = false): StepOutcome => {
  const [cmd, ...args] = argv;
  const login = args[0] === "auth" && args[1] === "login"; // a sign-in writes its code and its questions to stderr, so the person has to see it
  const r = spawnSync(cmd!, args, { stdio: json ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", login ? "inherit" : "pipe"], encoding: "utf8", env: tokenFreeEnv() });
  if (r.error) return { status: null, stderr: String(r.error.message) };
  return { status: r.status, stderr: r.stderr ?? "" };
};

/** Runs one consented command and records it: true when it worked, false when it failed. */
function runStep(argv: readonly string[], runner: StepRunner, out: Pick<FixResult, "applied" | "failed">): boolean {
  const r = runner(argv);
  const cmd = argv.join(" ");
  if (r.status === 0) {
    out.applied.push(cmd);
    return true;
  }
  out.failed.push(`${cmd}: ${firstLine(r.stderr, `exit ${r.status}`)}`);
  return false;
}

/** A start check Loki can repair itself when a person says yes (engine10/preflight.ts assertPreflight). */
export type PreflightFix = "git_identity" | "claude_install" | "claude_login" | "gh_login";
/** One question, one line back; null when the person ended it (Ctrl-C or Ctrl-D). */
export type FixAsk = (question: string) => Promise<string | null>;

const defaultAsk: FixAsk = async (question) => {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) => {
    rl.once("close", () => done(null));
    rl.question(question, (answer) => { done(answer); rl.close(); });
  });
};

/** Offers one fix, default no. True only when the person agreed and every command of it worked. */
export async function offerPreflightFix(fix: PreflightFix, o: { repoDir: string; env: Record<string, string | undefined>; ask?: FixAsk; runner?: StepRunner }): Promise<boolean> {
  const ask = o.ask ?? defaultAsk;
  const runner = o.runner ?? ((argv) => defaultRunner(argv));
  const out: Pick<FixResult, "applied" | "failed"> = { applied: [], failed: [] };
  const agreed = async (question: string): Promise<boolean> => /^\s*y(es)?\s*$/i.test((await ask(`${question} [y/N] `)) ?? "");
  const step = (argv: readonly string[]): boolean => {
    const ok = runStep(argv, runner, out);
    if (!ok) process.stderr.write(`loki: that did not work: ${out.failed.at(-1)}\n`);
    return ok;
  };
  if (fix === "git_identity") {
    if (!(await agreed("git has no name or email for commits. Set them for this repository only?"))) return false;
    const name = (await ask("Your name for commits: "))?.trim();
    if (!name) return false;
    const email = (await ask("Your email for commits: "))?.trim();
    if (!email) return false;
    const git = ["git", "-C", o.repoDir, "config", "--local"];
    return step([...git, "user.name", name]) && step([...git, "user.email", email]);
  }
  const argv = fix === "claude_install" ? CLAUDE_INSTALL : fix === "claude_login" ? CLAUDE_LOGIN : loginCommand(ghHost(o.env)).split(" ");
  const what = fix === "claude_install" ? "claude is not installed" : fix === "claude_login" ? "claude is not signed in" : "gh is not signed in";
  return (await agreed(`${what}. Run ${argv.join(" ")} now?`)) && step(argv);
}

function defaultConfirm(question: string): boolean {
  process.stdout.write(`${question} [y/N] `);
  const buf = Buffer.alloc(256);
  let n = 0;
  try {
    n = readSync(0, buf, 0, buf.length, null);
  } catch {
    return false;
  }
  return /^\s*y(es)?\s*$/i.test(buf.toString("utf8", 0, n));
}

function firstLine(text: string, fallback: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
  return (line ?? fallback).slice(0, 200);
}

/** The same bounded local question preflight's ghReady asks; no answer is unknown, never "no". */
function ghAuthStatus(): "yes" | "no" | "" {
  const host = ghHost() ?? GITHUB;
  const r = spawnSync("gh", ["auth", "status", ...(host === GITHUB ? [] : ["--hostname", host])], { stdio: "ignore", timeout: 10000 });
  return r.status === 0 ? "yes" : r.status === null ? "" : "no";
}

function defaultHas(cmd: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore", env: { PATH: process.env.PATH ?? "" } }).status === 0;
}

const MANUAL: Record<string, string> = {
  node: "Install Node.js 20+: https://nodejs.org (or: brew install node)",
  python3: "Install Python 3.8+: brew install python3 (macOS) or your distro package manager",
  jq: "Install jq: brew install jq (macOS) or apt install jq / dnf install jq (Linux)",
  git: "Install git: brew install git (macOS) or apt install git (Linux)",
  curl: "Install curl: brew install curl (macOS) or apt install curl (Linux)",
};

export function applyDoctorFixes(cwd: string = process.cwd(), home: string = homedir(), deps: FixDeps = {}): FixResult {
  const applied: string[] = [];
  const manual: string[] = [];
  const failed: string[] = [];
  const has = deps.has ?? defaultHas;
  const runner = deps.runner ?? ((argv) => defaultRunner(argv, deps.json));
  const tty = !deps.json && (deps.tty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY));
  const yes = deps.yes === true;
  const confirm = deps.confirm ?? defaultConfirm;

  // Consent gate: --yes runs unasked, a TTY asks y/N, anything else prints the command only.
  const offer = (argv: readonly string[], question: string): boolean | null =>
    !yes && !(tty && confirm(question)) ? null : runStep(argv, runner, { applied, failed });

  // HOME holds the legacy global config file. It is never a project
  // settings directory, including when the shell reached HOME via an alias.
  let inHome: boolean;
  try { inHome = realpathSync(cwd) === realpathSync(home); }
  catch {
    failed.push("Cannot identify the home or project directory. Check HOME and the current folder, then run loki doctor --fix again.");
    return { applied, manual, failed };
  }
  const project = join(cwd, ".loki");
  const ensureDir = (dir: string): boolean => {
    try {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      if (entry?.isDirectory()) return true;
      if (entry) {
        failed.push(`${dir} is not a directory. Back up the existing entry and move it out of that path before retrying loki doctor --fix.`);
        return false;
      }
      mkdirSync(dir, { recursive: true });
      applied.push(`created ${dir}`);
      return true;
    } catch {
      failed.push(`Cannot create or access ${dir}. Check the parent directory and permissions, then run loki doctor --fix again.`);
      return false;
    }
  };
  ensureDir(join(home, ".loki"));
  ensureDir(join(home, ".config", "loki-mode"));
  const projectReady = !inHome && ensureDir(project);

  // 1b. The Loki skill link for Claude Code: create it, or repair a dangling one. Anything else at that path is the person's.
  if (has("claude") || existsSync(join(home, ".claude"))) {
    const link = join(home, ".claude", "skills", "loki-mode");
    if (!existsSync(join(link, "SKILL.md"))) {
      try {
        let dangling = false;
        try { dangling = lstatSync(link).isSymbolicLink() && !existsSync(link); } catch { /* nothing there */ }
        if (dangling) unlinkSync(link);
        if (existsSync(link)) {
          manual.push(`${link} exists without SKILL.md; move it aside, then run: loki doctor --fix`);
        } else {
          mkdirSync(dirname(link), { recursive: true });
          symlinkSync(REPO_ROOT, link);
          applied.push(`linked the Loki skill at ${link}`);
        }
      } catch (e) {
        manual.push(`ln -s ${shellQuote(REPO_ROOT)} ${shellQuote(link)} # ${firstLine((e as Error).message, "link creation failed")}`);
      }
    }
  }

  // 2. Only a project can receive project defaults. Never replace a file
  // or follow a link at the settings path, even with --yes.
  const cfgDir = join(project, "config");
  const cfgFile = join(cfgDir, "settings.json");
  if (inHome) {
    manual.push("Skipped project defaults in your home directory. Run loki doctor --fix in the project folder to create them.");
  } else if (projectReady && ensureDir(cfgDir)) {
    try {
      const entry = lstatSync(cfgFile, { throwIfNoEntry: false });
      if (!entry) {
        const seedProvider = PROVIDER_CLIS.find((c) => has(c)) ?? "claude";
        const staging = mkdtempSync(join(cfgDir, ".doctor-settings-"));
        try {
          const stagedFile = join(staging, "settings.json");
          writeExclusiveTmp(stagedFile, JSON.stringify({ provider: seedProvider }, null, 2) + "\n");
          // Publish only complete defaults. A concurrently created settings entry wins.
          linkSync(stagedFile, cfgFile);
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
        applied.push(`wrote default config ${cfgFile} (provider=${seedProvider})`);
      } else if (!entry.isFile()) {
        failed.push(`${cfgFile} must be a regular file. Preserve the existing entry and check the project settings path.`);
      } else {
        const settings: unknown = JSON.parse(readFileSync(cfgFile, "utf8"));
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Expected a settings object");
      }
    } catch {
      failed.push(`Cannot use ${cfgFile}. Check permissions and JSON syntax, keep a backup, then run loki doctor --fix again.`);
    }
  }

  // 3. Required tools and providers: never install system packages here.
  for (const tool of ["node", "python3", "jq", "git", "curl"]) {
    if (!has(tool)) manual.push(MANUAL[tool]!);
  }
  const providers = PROVIDER_CLIS;
  if (!has("claude")) {
    const installed = has("npm") ? offer(CLAUDE_INSTALL, `Install claude (${CLAUDE_INSTALL.join(" ")})?`) : null;
    if (installed === null) {
      manual.push("claude (default provider): npm install -g @anthropic-ai/claude-code   (then: claude auth login)");
    }
  }
  if (has("claude")) {
    const login = evaluateClaudeLogin((deps.loggedIn ?? (() => claudeAuthStatusLoggedIn()))());
    if (login.status === "fail" && offer(CLAUDE_LOGIN, `Run claude auth login now?`) === null) {
      manual.push("claude auth login   (or set ANTHROPIC_API_KEY)");
    }
  }
  if (has("gh") && (deps.ghLoggedIn ?? ghAuthStatus)() === "no") {
    const gh = loginCommand(ghHost());
    // A gh sign-in needs a person, so --yes without a terminal only names it.
    if (!tty || offer(gh.split(" "), `Run ${gh} now?`) === null) manual.push(gh);
  }
  if (!providers.some((c) => has(c))) {
    manual.push("No provider CLI found: install claude (above), or opencode, then log in. `loki setup` is optional: loki start needs no setup once one provider is logged in.");
  }
  if (!has("bun") && !process.versions.bun) {
    manual.push(`bun (required): ${BUN_FIX}`);
  }
  return { applied, manual, failed };
}

export function runDoctorFix(opts: FixDeps & { cwd?: string; home?: string } = {}): number {
  const result = applyDoctorFixes(opts.cwd, opts.home, opts);
  if (opts.json) process.stdout.write(JSON.stringify(result) + "\n");
  else printDoctorFixes(result, true);
  return result.failed.length > 0 ? 1 : 0;
}

export function printDoctorFixes({ applied, manual, failed }: FixResult, standalone = false): void {
  process.stdout.write(`\nloki doctor --fix\n`);
  if (applied.length === 0 && failed.length === 0) process.stdout.write(`  Nothing to fix automatically.\n`);
  for (const a of applied) process.stdout.write(`  fixed: ${a}\n`);
  if (standalone) for (const message of failed) process.stdout.write(`  failed: ${message}\n`);
  else if (failed.length) process.stdout.write(`  ${failed.length} ${failed.length === 1 ? "fix" : "fixes"} blocked. See the summary below.\n`);
  if (manual.length > 0) {
    process.stdout.write(`\nNext steps:\n`);
    for (const m of manual) process.stdout.write(`  ${m}\n`);
  }
}
