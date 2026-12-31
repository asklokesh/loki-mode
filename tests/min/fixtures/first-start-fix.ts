import "./home-guard.ts";
// A first start at a terminal offers each fix Loki can run, checks again and goes on; with no person it refuses as before.
// Real checks on a throwaway repository with stand-in claude, gh and npm; the question and the command are injected, so nothing is installed or signed in.
// Prints ok/bad lines, exits 1 on any bad.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPreflight, checkPreflight, ghReady, planWithSignIn, PreflightError, type FixDoor } from "../../../loki-ts/src/engine10/preflight.ts";
import { publishPlan } from "../../../loki-ts/src/util/one_line_goal.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "first-start-fix-")));
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const realGit = Bun.which("git")!;

const CLAUDE = `#!/bin/sh\nif [ -e "$HOME/claude-in" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi\n`;
const GH = `#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then [ -e "$HOME/gh-in" ]; exit; fi\nexit 0\n`;
const script = (path: string, body: string): void => { writeFileSync(path, body); chmodSync(path, 0o755); };

/** One machine: its own HOME, PATH and repository. */
function machine(name: string, has: { claude?: boolean; signedIn?: boolean; gh?: boolean; identity?: boolean }) {
  const home = join(root, name, "home"), bin = join(root, name, "bin"), repo = join(root, name, "repo");
  for (const d of [home, bin, repo]) mkdirSync(d, { recursive: true });
  symlinkSync(realGit, join(bin, "git"));
  script(join(bin, "npm"), "#!/bin/sh\nexit 0\n");
  if (has.claude !== false) script(join(bin, "claude"), CLAUDE);
  if (has.signedIn !== false) writeFileSync(join(home, "claude-in"), "");
  if (has.gh) script(join(bin, "gh"), GH);
  const env: Record<string, string> = { HOME: home, PATH: bin, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig") };
  const git = (...a: string[]): string => spawnSync(realGit, ["-C", repo, ...a], { env, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base");
  if (has.identity !== false) { git("config", "user.name", "t"); git("config", "user.email", "t@example.com"); }
  return { home, bin, repo, env, git };
}
type Machine = ReturnType<typeof machine>;

/** The stand-in for a command: does what the real one would leave behind. `fails` exits 1 and leaves nothing; `inert` exits 0 and leaves nothing. */
function door(m: Machine, answers: (string | null)[], mode: "works" | "fails" | "inert" = "works") {
  const asked: string[] = [], ran: string[] = [];
  const d: FixDoor = {
    tty: true,
    ask: async (q) => { asked.push(q); return answers.length ? answers.shift()! : null; },
    runner: (argv) => {
      ran.push(argv.join(" "));
      if (mode === "fails") return { status: 1, stderr: "no" };
      if (mode === "inert") return { status: 0, stderr: "" };
      if (argv[0] === "npm") script(join(m.bin, "claude"), CLAUDE);
      else if (argv[0] === "claude") writeFileSync(join(m.home, "claude-in"), "");
      else if (argv[0] === "gh") writeFileSync(join(m.home, "gh-in"), "");
      else if (argv[0] === "git") spawnSync(realGit, argv.slice(1), { env: m.env });
      return { status: 0, stderr: "" };
    },
  };
  return { d, asked, ran };
}
const opts = (m: Machine, pr = false) => ({ repoDir: m.repo, provider: "claude", pr, env: m.env });
const refusal = async (m: Machine, d: FixDoor, pr = false): Promise<PreflightError | null> => {
  try { await assertPreflight(opts(m, pr), d); return null; } catch (e) { if (e instanceof PreflightError) return e; throw e; }
};
const same = async (m: Machine, e: PreflightError | null, pr = false): Promise<boolean> => {
  const r = await checkPreflight(opts(m, pr));
  return e !== null && e.message === r.fatal && e.blocker === r.blocker;
};

try {
  const all = machine("all", { claude: false, signedIn: false, gh: true, identity: false });
  all.git("remote", "add", "origin", "https://github.com/acme/first.git");
  const a = door(all, ["y", "Ada", "ada@example.com", "yes", "y", "y"]);
  check("every fix, then the same start goes on", (await refusal(all, a.d, true)) === null);
  check("each fix is asked once, in order", a.asked.length === 6 && a.ran.join("|") === [
    `git -C ${all.repo} config --local user.name Ada`, `git -C ${all.repo} config --local user.email ada@example.com`,
    "npm install -g @anthropic-ai/claude-code", "claude auth login", "gh auth login"].join("|"));
  check("identity is set in this repository only", readFileSync(join(all.repo, ".git", "config"), "utf8").includes("ada@example.com") && !existsSync(all.env["GIT_CONFIG_GLOBAL"]!));

  const no = machine("declined", { signedIn: false });
  const n = door(no, [""]);
  const ne = await refusal(no, n.d);
  check("the default answer is no and today's refusal stands", n.asked.length === 1 && n.ran.length === 0 && ne?.blocker === "not_logged_in" && (await same(no, ne)));
  const c = door(no, [null]);
  check("Ctrl-C at a question starts nothing", (await refusal(no, c.d)) !== null && c.ran.length === 0);
  const blank = machine("blank", { identity: false });
  const b = door(blank, ["y", "Ada", ""]);
  check("an empty email declines and sets neither", (await refusal(blank, b.d))?.blocker === "git_identity" && b.ran.length === 0 && blank.git("config", "--local", "user.name") === "");

  for (const mode of ["fails", "inert"] as const) {
    const m = machine(mode, { signedIn: false });
    const f = door(m, ["y", "y", "y"], mode);
    const e = await refusal(m, f.d);
    check(`a fix that ${mode === "fails" ? "exits non-zero" : "changes nothing"} is not asked again`, f.asked.length === 1 && f.ran.length === 1 && (await same(m, e)));
  }

  const quiet = machine("quiet", { signedIn: false });
  for (const [name, env, tty] of [["no terminal", {}, false], ["CI", { CI: "1" }, true], ["LOKI_NONINTERACTIVE", { LOKI_NONINTERACTIVE: "1" }, true], ["LOKI_E10_INTAKE_ASK=0", { LOKI_E10_INTAKE_ASK: "0" }, true], ["LOKI_E10_ASSUME=1", { LOKI_E10_ASSUME: "1" }, true]] as const) {
    const q = door(quiet, ["y"]);
    const m = { ...quiet, env: { ...quiet.env, ...env } };
    check(`${name}: nothing is asked`, (await refusal(m, { ...q.d, tty })) !== null && q.asked.length === 0 && q.ran.length === 0);
  }
  const dry = await checkPreflight(opts(quiet));
  check("the checks alone list the fix and never ask", dry.fixes?.join() === "claude_login" && !readFileSync(join(import.meta.dirname, "../../../loki-ts/src/commands/start.ts"), "utf8").includes("assertPreflight"));

  const asJson = door(quiet, ["y"]);
  let refused = false;
  try { await assertPreflight({ ...opts(quiet), noAsk: true }, asJson.d); } catch (e) { refused = e instanceof PreflightError; }
  check("--json or --quiet: nothing is asked", refused && asJson.asked.length === 0);

  // the path of `loki start "<goal>"`: the publish plan reads gh before any start check does
  for (const [name, answer, noAsk, noPr, times] of [["yes", "y", false, false, 1], ["no", "n", false, true, 1], ["--json", "y", true, true, 0]] as const) {
    const m = machine(`plan-${times}-${answer}`, { gh: true });
    const s = door(m, [answer]);
    const pp = await planWithSignIn(() => publishPlan("https://github.com/acme/first.git", () => ghReady(m.env), undefined, m.env), { repoDir: m.repo, env: m.env, noAsk }, s.d);
    check(`gh signed out, ${name}: ${noPr ? "no pull request, as before" : "signs in and the pull request stays on"}`, pp.noPr === noPr && (pp.reason === "gh_unauthenticated") === noPr && s.asked.length === times);
  }

  const bare = machine("no-gh", {});
  bare.git("remote", "add", "origin", "https://github.com/acme/first.git");
  const g = door(bare, ["y"]);
  const ge = await refusal(bare, g.d, true);
  check("without gh the refusal keeps its first words, says to install it, and asks nothing", !!ge?.message.startsWith("gh (GitHub CLI) is missing or not authenticated; install gh first") && g.asked.length === 0);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
