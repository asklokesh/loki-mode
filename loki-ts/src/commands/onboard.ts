// `loki onboard org <owner>` reports which repositories of an owner build and start their tests (runner/org_scan.ts).
// `loki onboard pr` (ADR-0007, Defaults, consent and opt-outs): prepares ONE pull request that turns on what Loki needs the repository's
// consent for, written out so a reviewer sees every default: loki.yaml (knowledge.write true, the receipt and draft defaults), a CODEOWNERS
// line for /.loki-knowledge/, and the loki/** ruleset guidance in the body. Nothing happens unless the user runs it. It writes through the
// GitHub API on a branch of its own (never loki/, which is the run index), so the local checkout is not touched.
// Plain `loki onboard` inspects the current folder before any host or provider setup.
import { IMAGE_PROVIDERS, protocolKeyName, PROVIDERS } from "../runner/types.ts";
import { execFile, spawnSync } from "node:child_process";
import { githubRepoOf } from "../util/receipt_record.ts";
import { hostname } from "node:os";
import { readdirSync } from "node:fs";
import { connectAgain, hubHeaders, namedHub } from "../util/credential_env.ts";
import { recipeFile, scanOwner, type OrgRow } from "../runner/org_scan.ts";
import { codeHostAccess, NARROW_HOW, repoAccessRequired } from "../runner/github_token.ts";

const HELP = "Usage: loki onboard [--json] [--preflight]\n  --preflight checks local verify-pr tools and Docker without checking logins or pulling images.\n  Read stack and test hints from the current folder without installing dependencies or running project code.\n  loki onboard access [owner/repo] [--require] [--json]  Say how far the code host sign-in reaches.\n  loki onboard pilot-summary FILE  Summarize consented first-use observations locally.\n  loki onboard pilot-summary --this-machine  Summarize the first-use attempts recorded on this machine.\n  loki onboard org <owner>  Scan repositories using the code host and a container.\n  loki onboard pr           Open a setup pull request.\n";
const PILOT_HELP = "Usage: loki onboard pilot-summary FILE | --this-machine\n  Summarize loki.first-use-pilot/1 observations from a local JSON file.\n  Report ready and blocked cohorts, including attempts without a useful result.\n  See docs/QUICKSTART.md for the input format.\n  --this-machine summarizes the connect and first question attempts recorded here, failed and abandoned included.\n  The records stay on this machine and are not sent.\n";

const cohorts = ["ready", "blocked"] as const;
const unfinished = ["prerequisite", "stopped", "time_limit", "no_useful_result"] as const;
interface PilotAttempt {
  id: string;
  cohort: typeof cohorts[number];
  elapsed_seconds: number;
  outcome: "useful" | typeof unfinished[number];
}

/** The same summary from this machine's own records. Cohort is not recorded, so none is assigned. */
async function machineSummary(): Promise<number> {
  const { readFirstUse, FIRST_USE_STEPS } = await import("../util/funnel.ts");
  let records: Awaited<ReturnType<typeof readFirstUse>>;
  try { records = await readFirstUse(); }
  catch {
    process.stderr.write("loki onboard: the first-use records on this machine could not be read\n");
    return 2;
  }
  const by_step = records && FIRST_USE_STEPS.map(step => {
    const rows = records.attempts.filter(a => a.step === step);
    const count = (end: typeof rows[number]["end"]) => rows.filter(a => a.end === end).length;
    const done = rows.find(a => a.end === "completed");
    return { step, recorded_attempts: rows.length, completed: count("completed"), failed: count("failed"),
      abandoned: count("abandoned"), no_end_recorded: count("no_end_recorded"),
      seconds_to_first_completed: done?.ended_at ? Math.max(0, Math.round((Date.parse(done.ended_at) - Date.parse(rows[0]!.at)) / 1000)) : null };
  });
  process.stdout.write(JSON.stringify({ schema: "loki.first-use-local/1", source: "this_machine", status: records ? "recorded" : "no_records",
    cohort: "not_recorded", records_since: records?.attempts[0]?.at ?? null, unreadable_lines: records?.unreadable_lines ?? null, by_step,
    evidence: { basis: "local_records", qualification: "not_established" } }) + "\n");
  return 0;
}

async function pilotSummary(file: string): Promise<number> {
  try {
    const { snapshot } = await import("../util/funnel.ts");
    const { parseOnce } = await import("../util/receipt_signer.ts");
    const input = parseOnce(await snapshot(file, 1024 * 1024), "first-use pilot") as
      { schema?: unknown; source?: string; attempts: PilotAttempt[] } | null;
    const attempts = input?.attempts;
    if (input?.schema !== "loki.first-use-pilot/1" || typeof input.source !== "string" ||
        !["rehearsal", "consented_pilot"].includes(input.source) ||
        !Array.isArray(attempts) || attempts.length === 0) throw Error();
    const ids = new Set<string>();
    for (const attempt of attempts) {
      if (typeof attempt?.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(attempt.id) || ids.has(attempt.id) ||
          !cohorts.includes(attempt.cohort) || !Number.isFinite(attempt.elapsed_seconds) || attempt.elapsed_seconds < 0 ||
          (attempt.outcome !== "useful" && !unfinished.includes(attempt.outcome))) throw Error();
      ids.add(attempt.id);
    }
    const by_cohort = cohorts.map(cohort => {
      const rows = attempts.filter(a => a.cohort === cohort);
      const times = rows.filter(a => a.outcome === "useful").map(a => a.elapsed_seconds).sort((a, b) => a - b);
      const n = times.length, middle = Math.floor(n / 2);
      const median = n === 0 ? null : n % 2 === 1 ? times[middle]! : (times[middle - 1]! / 2 + times[middle]! / 2);
      const useful_within_600_seconds = times.filter(t => t < 600).length;
      return { cohort, enrolled: rows.length, useful: n, unfinished: rows.length - n,
        unfinished_by_reason: Object.fromEntries(unfinished.map(reason => [reason, rows.filter(a => a.outcome === reason).length])),
        completed_median_seconds: median, useful_within_600_seconds };
    });
    const ready = by_cohort[0]!;
    const majority = ready.useful_within_600_seconds > ready.enrolled / 2;
    process.stdout.write(JSON.stringify({ schema: "loki.first-use-summary/1", source: input.source, by_cohort,
      ready_majority_under_ten_minutes: majority,
      ready_ten_minute_result: ready.enrolled === 0 ? "no_ready_observations" : majority ? "majority_observed" : "majority_not_observed",
      evidence: { basis: "supplied_observations", qualification: "not_established" } }) + "\n");
    return 0;
  } catch {
    process.stderr.write("loki onboard: unreadable or invalid loki.first-use-pilot/1 file\n");
    return 2;
  }
}

export async function localPreflight(git: boolean) {
  const { dockerBin } = await import("./verify_pr.ts");
  const docker = Bun.which(dockerBin(process.env));
  const missing_tools = [...(git ? [] : ["git"]), ...(Bun.which("gh") ? [] : ["gh"]), ...(docker ? [] : ["docker"])];
  let daemon = "not_checked";
  if (docker) {
    // Keep credentials and remote Docker contexts out of the local probe.
    const host = process.env.DOCKER_HOST || "unix:///var/run/docker.sock";
    if ((process.env.DOCKER_CONTEXT || "default") !== "default" || !host.startsWith("unix:///")) daemon = "unsupported_context";
    else {
      // A stopped Docker daemon must not block unrelated Hub requests.
      daemon = await new Promise<string>(resolve => {
        execFile(docker, ["info", "--format", "{{.ServerVersion}}"], {
          env: { PATH: process.env.PATH, DOCKER_HOST: host }, cwd: "/", timeout: 5000, killSignal: "SIGKILL",
          encoding: "utf8", maxBuffer: 4096,
        }, (err, stdout) => resolve(!err && /^\d+\.\d+\.\d+\S*$/.test(stdout.trim()) ? "running" : "unreachable"));
      });
    }
  }
  const modelHint = !!process.env.ANTHROPIC_API_KEY?.trim() || PROVIDERS.some(p => Bun.which(p)) ||
    IMAGE_PROVIDERS.some(p => protocolKeyName(p, process.env));
  const next = [
    ...(missing_tools.length ? [`Make ${missing_tools.join(", ")} available on PATH.`] : []),
    ...(daemon === "unsupported_context" ? ["Select the default local Docker context with a Unix socket."] :
      daemon === "unreachable" ? ["Start Docker or check access to its local socket."] : []),
  ];
  return { ready: !missing_tools.length && daemon === "running", missing_tools, docker_daemon: daemon,
    ...(next.length ? { next: next.join(" ") + " Retry loki onboard --preflight." } : {}),
    model: { required: false, setup_detected: modelHint } };
}

const ACCESS_USAGE = "Usage: loki onboard access [owner/repo] [--require] [--json]\n  Says what the code host states about the gh sign-in for one repository (this checkout's when none is named).\n  --require, or LOKI_GITHUB_ACCESS=repo, exits 2 when the sign-in is known to reach further than that repository.\n  What the host does not state is reported as not read and is not refused.\n";

export function runOnboardAccess(argv: readonly string[], o: { repoDir?: string; env?: NodeJS.ProcessEnv; gh?: Gh; out?: (s: string) => void; err?: (s: string) => void } = {}): number {
  const out = o.out ?? ((s: string) => { process.stdout.write(s); }), err = o.err ?? ((s: string) => { process.stderr.write(s); });
  const env = o.env ?? process.env, repoDir = o.repoDir ?? process.cwd();
  let named = "", json = false, required = repoAccessRequired(env);
  for (const a of argv) {
    if (a === "--help" || a === "-h") { out(ACCESS_USAGE); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--require") required = true;
    else if (!a.startsWith("-") && !named && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(a)) named = a;
    else { err(`loki onboard access: unknown argument ${a}\n`); return 1; }
  }
  const repo = named || githubRepoOf(repoDir, env);
  if (!repo) { err("loki onboard access: name a repository as owner/repo, or run this in a checkout with a GitHub origin.\n"); return 1; }
  const access = codeHostAccess(repo, o.gh ?? realGh(repoDir, env));
  if (!access) { err(`loki onboard access: could not read ${repo} with the gh sign-in. Check it with gh auth status.\n`); return 1; }
  const refused = required && access.wider.length > 0;
  if (json) out(`${JSON.stringify({ ...access, required, refused }, null, 2)}\n`);
  else out([access.say, ...access.wider.map((w) => `  wider: ${w}`),
    ...(refused ? [`Refused: this sign-in reaches further than ${repo}.`] : []),
    ...(access.wider.length ? [NARROW_HOW] : [])].join("\n") + "\n");
  return refused ? 2 : 0;
}

const PROJECT_FILE = /\.(?:sln|slnx|csproj|fsproj|vbproj)$/;
/** Test commands for build tools manifestCommands does not read, fixed by which files exist. Shown only, never run; kept out of
 *  manifestCommands so the engine's own baseline is unchanged. No text from a project file reaches the output. */
function rootTestHints(files: ReadonlyMap<string, string>, root: readonly string[]): { kind: "test"; cmd: string; source: string }[] {
  const has = new Set(root), out: { kind: "test"; cmd: string; source: string }[] = [];
  const add = (cmd: string, source: string): void => { out.push({ kind: "test", cmd, source }); };
  const first = (...names: string[]): string | undefined => names.find(n => files.has(n));
  const pom = first("pom.xml");
  if (pom) add(has.has("mvnw") ? "./mvnw -B test" : "mvn -B test", pom);
  const gradle = first("build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle");
  // A Kotlin Multiplatform build has no root `test` task; `allTests` is its aggregate.
  if (gradle) add(`${has.has("gradlew") ? "./gradlew" : "gradle"} ${/multiplatform/i.test(files.get("build.gradle.kts") ?? files.get("build.gradle") ?? "") ? "allTests" : "test"}`, gradle);
  // With two or more solution or project files, bare `dotnet test` refuses (MSB1011), so one is named: a solution first.
  const projects = root.filter(n => PROJECT_FILE.test(n)), project = projects.find(n => /\.slnx?$/.test(n)) ?? projects[0];
  const plain = project && /^[\w][\w.-]*$/.test(project) ? project : undefined;
  if (project && (projects.length === 1 || plain)) add(projects.length === 1 ? "dotnet test" : `dotnet test ${plain}`, plain ?? "project file");
  // `swift test` fails in a package that declares no test target; a Tests folder covers one declared in a versioned manifest.
  if (files.has("Package.swift") && (has.has("Tests") || /\.testTarget\s*\(/.test(files.get("Package.swift")!))) add("swift test", "Package.swift");
  if (files.has("mix.exs")) add("mix test", "mix.exs");
  if (files.has("Gemfile")) {
    if (has.has(".rspec")) add("bundle exec rspec", ".rspec");
    else {
      const rake = files.get("Rakefile") ?? "", task = /TestTask|^[ \t]*task[ \t]+["':]?test\b/m.test(rake) ? "test" : /RakeTask|^[ \t]*task[ \t]+["':]?spec\b/m.test(rake) ? "spec" : "";
      if (task) add(`bundle exec rake ${task}`, "Rakefile");
    }
  }
  if (files.has("composer.json")) {
    let script = false;
    try { script = !!(JSON.parse(files.get("composer.json")!) as { scripts?: Record<string, unknown> }).scripts?.["test"]; } catch { /* not JSON: no script to name */ }
    const phpunit = ["phpunit.xml", "phpunit.xml.dist", "phpunit.dist.xml"].find(n => has.has(n));
    if (script) add("composer test", "composer.json");
    else if (phpunit) add("vendor/bin/phpunit", phpunit);
  }
  // ctest reads a build tree, so a fresh checkout needs the configure and build first.
  if (/^[ \t]*(?:enable_testing[ \t]*\(|include[ \t]*\([ \t]*CTest)/im.test(files.get("CMakeLists.txt") ?? "")) add("cmake -B build && cmake --build build && ctest --test-dir build", "CMakeLists.txt");
  return out;
}

/** Read fixed root manifests only. Never print script bodies, workflow arguments, paths or remote URLs. */
export async function runOnboard(args: readonly string[]): Promise<number> {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) { process.stdout.write(HELP); return 0; }
  if (args[0] === "access") return runOnboardAccess(args.slice(1));
  if (args[0] === "pilot-summary") {
    if (args.length === 2 && ["--help", "-h"].includes(args[1]!)) { process.stdout.write(PILOT_HELP); return 0; }
    if (args.length === 2) return args[1] === "--this-machine" ? machineSummary() : pilotSummary(args[1]!);
    process.stderr.write(PILOT_HELP);
    return 2;
  }
  if (new Set(args).size !== args.length || args.some(a => a !== "--json" && a !== "--preflight")) { process.stderr.write(HELP); return 2; }
  const { MANIFESTS, manifestCommands } = await import("../runner/repo_profile.ts");
  const { snapshot, STACK_MARKERS } = await import("../util/funnel.ts");
  const markers: Record<string, string> = { ...STACK_MARKERS, "tsconfig.json": "typescript", "pytest.ini": "python", "conftest.py": "python", "Package.swift": "swift", "mix.exs": "elixir", "CMakeLists.txt": "cmake" };
  const files = new Map<string, string>(), skipped: string[] = [];
  let root: string[] = [];
  try { root = readdirSync(".").sort(); } catch { skipped.push("."); }
  for (const name of new Set([...MANIFESTS, ...Object.keys(markers), "Cargo.toml", "Gemfile", "Rakefile", "mix.exs", "CMakeLists.txt"])) {
    // Cargo.toml and Gemfile use their canonical spelling on case-sensitive filesystems.
    if (name === "cargo.toml" || name === "gemfile") continue;
    try { files.set(name, await snapshot(name, 1024 * 1024)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") skipped.push(name); }
  }
  if (files.has("package.json")) {
    try { const pkg = JSON.parse(files.get("package.json")!); if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw Error(); }
    catch { skipped.push("package.json"); files.delete("package.json"); }
  }
  let bats = false;
  try { bats = readdirSync("test").some(n => n.endsWith(".bats")); } catch { /* no test folder */ }
  const stacks = [...new Set([...[...files.keys()].map(f => markers[f] ?? markers[f.toLowerCase()]), ...(root.some(n => PROJECT_FILE.test(n)) ? ["dotnet"] : []), ...(bats ? ["shell"] : [])].filter(Boolean))];
  const named = manifestCommands(".", ".", name => files.get(name) ?? "").filter(c => files.has(c.source));
  const commands = [...named, ...rootTestHints(files, root), ...(bats ? [{ kind: "test" as const, cmd: "bats test", source: "test/*.bats" }] : [])];
  const checks = commands.map(({ kind, cmd, source }) => ({ kind, command: cmd, source, tool_found: !!Bun.which(cmd.split(" ")[0]!) }));
  const git = !!Bun.which("git");
  const test = checks.find(c => c.kind === "test" && c.tool_found);
  const next = test ? `Review ${test.source} and the project instructions before running ${test.command} in a trusted checkout.`
    : checks.some(c => c.kind === "test") ? "Check the missing test tool on PATH. Run loki onboard again after setup."
    : "No root test command found. Try the package folder or check the project instructions.";
  const preflight = args.includes("--preflight") ? await localPreflight(git) : undefined;
  const info = { preflight, scope: "current_folder", stacks, git_found: git, checks, skipped, executed: false, next: preflight?.next ?? next, sample: "loki tour" };
  process.stdout.write((args.includes("--json") ? JSON.stringify(info, null, 2) : [
    "Local inspection only. No model call, installation or project commands.",
    "Stack hints: " + (stacks.join(", ") || "none in this folder"),
    "Git: " + (git ? "found" : "missing from PATH"),
    ...checks.map(c => `  ${c.kind}  ${c.command}  (${c.source}, tool ${c.tool_found ? "found" : "missing"})`),
    ...(skipped.length ? [`Skipped unreadable, invalid or oversized files: ${skipped.join(", ")}`] : []),
    "Dependencies and test results are unchecked.",
    ...(preflight ? [
      `Local PR prerequisites: ${preflight.ready ? "ready" : "blocked"} (gh login unchecked)`,
      "Missing tools: " + (preflight.missing_tools.join(", ") || "none"),
      "Docker daemon: " + preflight.docker_daemon,
      "Optional model setup: " + (preflight.model.setup_detected ? "detected, unverified" : "not detected"),
    ] : []),
    "Next: " + info.next,
    ...(git && !preflight ? ['Then make a first change: loki "<what to change>" (it names anything still missing before it starts).'] : []),
    "Try a signed sample offline: loki tour",
  ].join("\n")) + "\n");
  return preflight && !preflight.ready ? 2 : 0;
}

export const ONBOARD_BRANCH = "loki-onboard";
export const ONBOARD_TITLE = "Set up Loki for this repository";

export function onboardYaml(): string {
  return [
    "# Loki settings for this repository. Schema: https://autonomi.dev/schemas/loki-yaml.schema.json",
    "knowledge:",
    "  write: true        # opt in to separate pull requests for checked facts and eligible notes under .loki-knowledge/",
    "receipts:",
    "  pr_comment: true   # one comment per run on its pull request with the signed receipt; its summary shows cost only on a private repository (the signed envelope includes it)",
    "  trusted_keys: []   # public keys from `loki keys export` whose receipts count as verified; add them by reviewed pull request",
    "",
  ].join("\n");
}
export const codeownersLine = (owner: string): string => `/.loki-knowledge/ @${owner}`;
export function onboardBody(repo: string, owner: string, codeownersPath: string): string {
  return [
    "This pull request turns on Loki for this repository. Nothing changes until it is merged, and every setting below can be changed or removed later.",
    "",
    "What it adds:",
    "",
    "- `loki.yaml` with knowledge pull requests on and the receipt comment on. Each setting has a comment saying what it does.",
    `- A line in \`${codeownersPath}\` so changes to \`.loki-knowledge/\` need a review from @${owner}. Change the owner to a team if you prefer.`,
    "",
    "Recommended, not applied by Loki: a ruleset on `refs/heads/loki/**` with Restrict creations, Restrict updates and Restrict deletions, with the Loki GitHub App as the bypass actor. It stops anyone else from taking over a Loki work branch. Skip it if people run Loki from their own machines with their own login, because the ruleset would block them.",
    "",
    `Settings, then Rules, then Rulesets in ${repo}.`,
    "",
    "To turn something off later, set `knowledge.write: false` or `receipts.pr_comment: false` in `loki.yaml`.",
    "",
  ].join("\n");
}

type Gh = (args: string[], input?: string) => { ok: boolean; out: string; err: string };
const realGh = (cwd: string, env: NodeJS.ProcessEnv): Gh => (args, input) => {
  const r = spawnSync("gh", args, { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", ...(input !== undefined ? { input } : {}) });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "" };
};

/** Every step is one gh call; any failure stops with one plain line and changes nothing more. Returns the exit code. */
export function runOnboardPr(argv: readonly string[], o: { repoDir?: string; env?: NodeJS.ProcessEnv; gh?: Gh; out?: (s: string) => void; err?: (s: string) => void } = {}): number {
  const out = o.out ?? ((s: string) => { process.stdout.write(s); }), err = o.err ?? ((s: string) => { process.stderr.write(s); });
  let dry = false, required = false;
  for (const a of argv) {
    if (a === "--dry-run") dry = true;
    else if (a === "--require") required = true;
    else if (a === "--help" || a === "-h") { out("Usage: loki onboard pr [--dry-run] [--require]\n  Opens one pull request that adds loki.yaml (knowledge writing, receipt comment and early draft settings) and a CODEOWNERS line for .loki-knowledge/.\n  --dry-run prints the files and the pull request text without changing anything.\n  --require, or LOKI_GITHUB_ACCESS=repo, changes nothing when the sign-in is known to reach further than this repository.\n  A reach the code host does not state (a fine-grained token) is reported as not read and is not refused.\n"); return 0; }
    else { err(`loki onboard pr: unknown argument ${a}\n`); return 1; }
  }
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env, gh = o.gh ?? realGh(repoDir, env);
  const repo = githubRepoOf(repoDir, env);
  if (!repo) { err("loki onboard pr: this checkout has no GitHub origin, so there is no repository to open the pull request on.\n"); return 1; }
  const me = gh(["api", "user", "--jq", ".login"]);
  if (!me.ok || !/^[A-Za-z0-9-]+$/.test(me.out)) { err("loki onboard pr: gh is not logged in (run gh auth login), so nothing was changed.\n"); return 1; }
  const info = gh(["api", `repos/${repo}`, "--jq", "[.default_branch, .owner.login] | @tsv"]);
  const [base] = info.out.split("\t");
  if (!info.ok || !base) { err(`loki onboard pr: could not read ${repo} on GitHub (${info.err || "no answer"}), so nothing was changed.\n`); return 1; }
  required ||= repoAccessRequired(env);
  const access = codeHostAccess(repo, gh);
  if (required && !access) { err(`loki onboard pr: how far the sign-in reaches could not be read for ${repo}, so nothing was changed.\n`); return 1; }
  if (access) out(`${access.say}\n`);
  if (required && access && access.wider.length) { err(`loki onboard pr: this sign-in reaches further than ${repo} (${access.wider.join("; ")}), so nothing was changed. ${NARROW_HOW}\n`); return 1; }
  const fileAt = (path: string): { sha: string; text: string } | null => {
    const r = gh(["api", `repos/${repo}/contents/${path}?ref=${encodeURIComponent(base)}`, "--jq", "[.sha, .content] | @tsv"]);
    if (!r.ok) return null;
    const [sha, b64] = r.out.split("\t");
    return sha ? { sha, text: Buffer.from((b64 ?? "").replace(/\\n/g, ""), "base64").toString("utf8") } : null;
  };
  if (fileAt("loki.yaml") || fileAt("loki.yml")) { err(`loki onboard pr: ${repo} already has a loki.yaml on ${base}. Add these settings to it by hand:\n\n${onboardYaml()}\n`); return 1; }
  const coPath = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((p) => fileAt(p) !== null) ?? ".github/CODEOWNERS";
  const co = fileAt(coPath), line = codeownersLine(me.out);
  const coText = co ? (co.text.split("\n").some((l) => l.trim().startsWith("/.loki-knowledge/")) ? null : `${co.text.replace(/\n*$/, "\n")}${line}\n`) : `${line}\n`;
  const body = onboardBody(repo, me.out, coPath);
  if (dry) { out(`Would open a pull request on ${repo} from ${ONBOARD_BRANCH} into ${base}: ${ONBOARD_TITLE}\n\n--- loki.yaml ---\n${onboardYaml()}\n--- ${coPath} ---\n${coText ?? "(already has a .loki-knowledge/ line; left as it is)\n"}\n--- pull request text ---\n${body}`); return 0; }
  const open = gh(["pr", "list", "--repo", repo, "--head", ONBOARD_BRANCH, "--state", "open", "--json", "url", "--jq", ".[0].url // \"\""]);
  if (open.ok && open.out) { out(`The onboarding pull request is already open: ${open.out}\n`); return 0; }
  const baseSha = gh(["api", `repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`, "--jq", ".object.sha"]);
  if (!baseSha.ok || !/^[0-9a-f]{40,64}$/.test(baseSha.out)) { err(`loki onboard pr: could not read the tip of ${base} (${baseSha.err || "no answer"}), so nothing was changed.\n`); return 1; }
  const mk = gh(["api", "-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${ONBOARD_BRANCH}`, "-f", `sha=${baseSha.out}`]);
  if (!mk.ok) { err(`loki onboard pr: could not create the branch ${ONBOARD_BRANCH} (${mk.err || "no answer"}). If it is left from an earlier try, delete it and run this again.\n`); return 1; }
  const put = (path: string, text: string, sha: string | null, msg: string): boolean => gh(["api", "-X", "PUT", `repos/${repo}/contents/${path}`, "-f", `message=${msg}`, "-f", `branch=${ONBOARD_BRANCH}`, "-f", `content=${Buffer.from(text, "utf8").toString("base64")}`, ...(sha ? ["-f", `sha=${sha}`] : [])]).ok;
  if (!put("loki.yaml", onboardYaml(), null, "Add loki.yaml")) { err(`loki onboard pr: could not add loki.yaml on ${ONBOARD_BRANCH}; the branch is left for you to delete.\n`); return 1; }
  if (coText !== null && !put(coPath, coText, co?.sha ?? null, "Require review for .loki-knowledge/")) err(`loki onboard pr: could not update ${coPath}; the pull request has loki.yaml only. Add this line by hand: ${line}\n`);
  const pr = gh(["pr", "create", "--repo", repo, "--head", ONBOARD_BRANCH, "--base", base, "--title", ONBOARD_TITLE, "--body-file", "-"], body);
  if (!pr.ok) { err(`loki onboard pr: the branch ${ONBOARD_BRANCH} is ready but the pull request was not opened (${pr.err || "no answer"}). Open it from that branch.\n`); return 1; }
  out(`Opened the onboarding pull request: ${pr.out.split("\n").pop()}\n`);
  return 0;
}

const ORG_USAGE = "Usage: loki onboard org <owner> [--json] [--only a,b] | --stop <owner/name>\n  Clones each repository of the owner shallow, installs its packages with only its registries reachable, then builds it\n  and starts its tests in a container with no network and no token. --stop asks the Hub to stop the scan of that repository.\n  Prints one line per repository and the counts, writes each recipe under .loki/onboard/, and sends the rows to the Hub when one is set.\n";
const STATE_WORD: Record<OrgRow["state"], string> = { ready: "ready", not_yet: "not yet", not_read: "not read" };
const noneListed = (owner: string, only: readonly string[]): string => only.length
  ? `None of ${only.join(", ")} was listed for ${owner}. Check the names given to --only.`
  : `No repository of ${owner} was listed. Check the name, and that this sign-in can see its repositories.`;

type Tally = { total: number; finished: number; stopped: number; closed_without_result: number };
type ScanAttempts = Tally & { running: number; earlier?: Tally };
const tally = (t: Tally): string => `${t.finished} finished, ${t.stopped} stopped, ${t.closed_without_result} closed without a result`;
const attemptsLine = (a: ScanAttempts): string => `On the Hub, latest try of each repository: ${a.total} tried, ${tally(a)}, ${a.running} running.${a.earlier?.total ? ` Earlier tries: ${a.earlier.total}, ${tally(a.earlier)}.` : ""}`;

export async function runOnboardOrg(argv: readonly string[], o: { env?: NodeJS.ProcessEnv; out?: (s: string) => void; err?: (s: string) => void } = {}): Promise<number> {
  const out = o.out ?? ((s: string) => { process.stdout.write(s); }), err = o.err ?? ((s: string) => { process.stderr.write(s); });
  const env = o.env ?? process.env;
  let owner = "", json = false, stop = "";
  const only: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") { out(ORG_USAGE); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--stop" && argv[i + 1]) stop = argv[++i]!;
    else if (a === "--only" && argv[i + 1]) only.push(...argv[++i]!.split(",").map((n) => n.trim()).filter(Boolean));
    else if (!a.startsWith("-") && !owner) owner = a;
    else { err(`loki onboard org: unknown argument ${a}\n`); return 1; }
  }
  if (!owner) { err(ORG_USAGE); return 1; }
  const url = namedHub(env), name = owner.split("/").pop()!;
  const send = (method: string, path: string, body: unknown): Promise<Response> => fetch(`${url}${path}`, { method, headers: { ...hubHeaders(env, url!), "content-type": "application/json" }, body: JSON.stringify(body) });
  if (stop) {
    if (!url) { err("loki onboard org: --stop goes through the Hub, and no Hub is set.\n"); return 1; }
    try {
      const repo = stop.includes("/") ? stop : `${name}/${stop}`;
      const ready = await fetch(`${url}/v1/org/ready?owner=${encodeURIComponent(repo.split("/")[0]!)}`, { headers: hubHeaders(env, url) });
      if (!ready.ok) { err(`loki onboard org: could not read the scan (HTTP ${ready.status}).\n`); return 1; }
      const view = await ready.json() as { rows?: { repo: string; scan_id?: string | null; running_since?: string | null }[] };
      const row = view.rows?.find(r => r.repo.toLowerCase() === repo.toLowerCase() && r.running_since);
      if (!row) { err(`loki onboard org: no active scan for ${repo}.\n`); return 1; }
      const res = await send("POST", "/v1/org/ready/stop", { repo, ...(row.scan_id ? { scan_id: row.scan_id } : {}) });
      const said = await res.json().catch(() => ({})) as { say?: string; error?: string };
      if (!res.ok) { err(`loki onboard org: ${said.error ?? `the Hub answered HTTP ${res.status}`}\n`); return 1; }
      out(`${said.say ?? "Stopped."}\n`);
      return 0;
    } catch {
      err("loki onboard org: the Hub did not answer.\n");
      return 1;
    }
  }
  let generation = env.LOKI_CONTROL_SCAN_GENERATION, reporting = false;
  const scan = (repo: string, step: string | null) => ({ repo, step, pid: process.pid, host: hostname() });
  if (url) {
    const begin = await send("PUT", "/v1/org/ready", { owner: name, partial: true, rows: [], begin: true,
      scan: scan("", null), ...(generation ? { generation } : {}) }).catch(() => null);
    if (begin?.ok) {
      const reply = await begin.json().catch(() => null) as { generation?: string | null } | null;
      if (generation && reply?.generation !== generation) { err("loki onboard org: the Hub did not confirm this scan.\n"); return 1; }
      generation = reply?.generation ?? undefined;
      reporting = reply !== null;
    } else if (begin || generation) {
      const why = ((await begin?.json().catch(() => null)) as { error?: string } | null | undefined)?.error;
      err(`loki onboard org: the Hub did not start this scan${begin ? ` (HTTP ${begin.status}${why ? `: ${why}` : ""})${connectAgain(env, url, begin.status)}` : `: it did not answer at ${url}`}.\n`);
      return 1;
    }
  }
  // A transient reporting error still lets the local scan finish. A replaced scan can no longer change the Hub's results.
  const tell = async (body: Record<string, unknown>): Promise<void> => {
    if (!reporting) return;
    const response = await send("PUT", "/v1/org/ready", { owner: name, partial: true, rows: [], ...(generation ? { generation } : {}), ...body }).catch(() => null);
    if (response?.status === 409) { reporting = false; throw new Error("the scan changed on the Hub"); }
  };
  const mark = (repo: string, step: string | null): Promise<void> => tell({ scan: scan(repo, step) });
  let rows: OrgRow[];
  try {
    rows = await scanOwner(owner, { env, only, onListed: (listed) => tell({ listed }), onStep: mark, onRow: async (r) => { if (!json) out(`${r.repo}  ${STATE_WORD[r.state]}${r.first_error ? `  ${r.first_error}` : ""}\n`); await tell({ rows: [r] }); } });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    await tell({ done: true, error: why }).catch(() => undefined); // the Hub's Scan button has no terminal: this is the only place the reason can be read
    err(`loki onboard org: ${why}\n`);
    return 1;
  }
  const count = (s: OrgRow["state"]): number => rows.filter((r) => r.state === s).length;
  if (json) out(`${JSON.stringify(rows.map((r) => ({ ...r, recipe_file: r.recipe ? recipeFile(r.repo) : null })), null, 2)}\n`);
  else {
    const ready = rows.find((r) => r.state === "ready");
    out(`${count("ready")} ready, ${count("not_yet")} not yet, ${count("not_read")} not read, of ${rows.length}.\n`);
    out(rows.length === 0 ? `${noneListed(name, only)}\n`
      : ready ? `Next: in a checkout of ${ready.repo}, run: loki "<what to change>"\n`
      : `Next: clear the error shown for a repository, then run: loki onboard org ${owner} --only <owner/name>\n`);
  }
  if (!url) return 0;
  if (!reporting) { err(`loki onboard org: the Hub at ${url} did not register the scan, so the rows are only printed here. Run this again when it answers.\n`); return 1; }
  try {
    const res = await send("PUT", "/v1/org/ready", { owner: name, partial: only.length > 0, rows, done: true, ...(rows.length === 0 ? { error: noneListed(name, only) } : {}), ...(generation ? { generation } : {}) });
    if (!res.ok) { err(`loki onboard org: the Hub did not take the rows (HTTP ${res.status})${connectAgain(env, url, res.status)}.\n`); return 1; }
    const kept = ((await res.json().catch(() => null)) as { attempts?: ScanAttempts } | null)?.attempts;
    if (!json && kept?.total) out(`${attemptsLine(kept)}\n`);
  } catch {
    err("loki onboard org: the Hub did not answer, so the rows are only printed here.\n");
    return 1;
  }
  return 0;
}
