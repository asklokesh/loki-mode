import "./home-guard.ts";
// New file: newcomer-path.sh owns first use but is hermetic and offline; this driver needs Docker and the network, and runs only as
// `bash tests/min/newcomer-path.sh --rehearsal [--package checkout|published] [--only name,name]`.
// Follows docs/QUICKSTART.md in one fresh container per repository (Node.js 22, git and curl; no Python, no jq, no model program, no key).
// The clock runs from `npm install -g loki-mode` to the first answer about the repository that needs no model (`loki onboard`).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const LIMIT_S = 600;
// name, repository, pinned commit, language, the stack onboard must name, a test command it must list. Predeclared: change the product, not these.
const REPOS: [string, string, string, string, string, RegExp][] = [
  ["is-plain-obj", "sindresorhus/is-plain-obj", "666df7c10035f7e26f27ec214fe5ae3173435f34", "JavaScript", "node", /npm test/],
  ["defu", "unjs/defu", "82632b66f5914e9946edce300e10633a3d5c0cb7", "TypeScript", "node", /(?:pnpm|npm|yarn) test/],
  ["itsdangerous", "pallets/itsdangerous", "672971d66a2ef9f85151e53283113f33d642dabd", "Python", "python", /pytest/],
  ["uuid", "google/uuid", "2d3c2a9cc518326daf99a383f07c4d3c44317e4d", "Go", "go", /go test/],
  ["itoa", "dtolnay/itoa", "9339ca99a43c550b5ee36e2afe524d1c90413461", "Rust", "rust", /cargo test/],
  ["typetools", "jhalterman/typetools", "e692e82b39a70ab48176b65ccca44ad9eba7e760", "Java", "jvm", /mvnw? .*test/],
  ["colormath", "ajalt/colormath", "eedcb975df46a5dde00e58210b17b91d9e0d68f2", "Kotlin", "jvm", /gradlew? .*test/i],
  ["serilog", "serilog/serilog", "f951c20cbccf2154eb09920437bd95e8b37f75c0", "C#", "dotnet", /dotnet test/],
  ["Version", "mxcl/Version", "1e7e6f818221788f7eaaefb677343ce4d8f4f5e2", "Swift", "swift", /swift test/],
  ["rack-test", "rack/rack-test", "4c7f756702107e96d99028ee1c7dc7d5bccbb740", "Ruby", "ruby", /bundle exec (?:rake|rspec)/],
  ["phpdotenv", "vlucas/phpdotenv", "ba37876e98122ca15151247ce1187d20ee8bf4e0", "PHP", "php", /phpunit|composer .*test/],
  ["poison", "devinus/poison", "ffb05bab421b6c29d7e2f0663a0b821bd5fa163a", "Elixir", "elixir", /mix test/],
  ["cJSON", "DaveGamble/cJSON", "6d9f2443ab071f86e5d9b43025a40929ec41c46c", "C", "cmake", /ctest|make (?:test|check)/],
  ["fmt", "fmtlib/fmt", "a2d597b3260d4073e9714aca7bc02bedce138701", "C++", "cmake", /ctest/],
  ["rbenv", "rbenv/rbenv", "305403b95d9676f60218904ea7bdd33694ba366e", "Shell", "shell", /\bbats\b/],
];
// The documented commands after the first answer that need no model, with the exit code each must give on a machine with no model program
// and no gh, and words its output must hold. Left out: `loki tour --live` and the two `loki start` routes (a model), and `loki verify` (a run).
const AFTER: [string, string, number, RegExp][] = [
  ["doctor --fix", "cd /work/your-repo && loki doctor --fix", 1, /npm install -g @anthropic-ai\/claude-code/],
  ["onboard --json", "cd /work/your-repo && loki onboard --json", 0, /"executed": false/],
  ["onboard --preflight", "cd /work/your-repo && loki onboard --preflight", 2, /Local PR prerequisites: blocked/],
  ["onboard access", "cd /work/your-repo && loki onboard access owner/repo", 1, /gh sign-in/],
  ["tour", "cd /work/your-repo && loki tour", 0, /TAMPERED/],
  ["tour --delivery", "cd /work/your-repo && loki tour --delivery", 0, /back at its starting point/],
  ["route start prd.md", "cd /work/your-repo && printf 'Add rate limiting to /api/login.\\n' > prd.md && loki route start prd.md; r=$?; rm prd.md; exit $r", 0, /prd\.md/],
  ["start outside a repo", "mkdir -p /work/empty && cd /work/empty && loki start", 0, /sample/i],
  ["--why", "cd /work/your-repo && script -qec 'loki --why fix the login bug' /dev/null", 0, /fix the login bug/],
  ["stop the run", "cd /work/your-repo && script -qec 'loki stop the run' /dev/null", 0, /./],
  ["loki alone", "cd /work/your-repo && script -qec loki /dev/null", 0, /./],
  // Step 3 word for word at a terminal, pressing Enter (the default answer is no): it must stop and say what to do first.
  ["step 3, Enter", "cd /work/your-repo && printf '\\n' | script -qec 'loki \"add rate limiting to /api/login\"' /dev/null", 2, /Do this first|claude/i],
];

const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] ?? ""; };
const pkg = opt("--package", "checkout"), only = opt("--only", "").split(",").filter(Boolean);
if (!["checkout", "published"].includes(pkg)) { console.error("--package is checkout or published"); process.exit(64); }
const chosen = REPOS.filter((r) => !only.length || only.includes(r[0]));
if (!chosen.length) { console.error("--only names no repository of this rehearsal"); process.exit(64); }

const work = mkdtempSync(join(tmpdir(), "loki-rehearsal-"));
const tag = `loki-rehearsal-${process.pid}-${Date.now()}`;
const sh = (cmd: string, argv: string[], cwd = work): string => execFileSync(cmd, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
let built = false, running = "";
/** Not synchronous, so SIGINT and SIGTERM are handled while a container works. */
const run = (cmd: string, argv: string[]): Promise<string> => new Promise((done) => {
  const child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "ignore"], timeout: LIMIT_S * 2 * 1000 });
  let text = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => { text += d; });
  child.on("close", () => done(text));
});
function cleanup(): void {
  if (running) spawnSync("docker", ["rm", "-f", running], { stdio: "ignore" });
  if (built) spawnSync("docker", ["image", "rm", "-f", tag], { stdio: "ignore" });
  rmSync(work, { recursive: true, force: true });
}
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { cleanup(); process.exit(130); });

// A machine behind a proxy keeps its proxy and certificate inside the containers; nothing else of the host's environment goes in.
const ca = process.env["NODE_EXTRA_CA_CERTS"] || process.env["SSL_CERT_FILE"] || "";
const netArgs: string[] = [];
const proxies = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"].filter((n) => process.env[n]);
if (proxies.length) netArgs.push("--network", "host", ...proxies.flatMap((n) => ["-e", n]));
if (ca) netArgs.push("-v", `${ca}:/ca.pem:ro`, "-e", "NODE_EXTRA_CA_CERTS=/ca.pem", "-e", "npm_config_cafile=/ca.pem", "-e", "SSL_CERT_FILE=/ca.pem", "-e", "CURL_CA_BUNDLE=/ca.pem", "-e", "GIT_SSL_CAINFO=/ca.pem");

let installed = "version not read";
const results: { name: string; lang: string; install: number | null; answer: number | null; total: number | null; outcome: string; why: string }[] = [];
try {
  writeFileSync(join(work, "Dockerfile"), "FROM node:22-bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates && rm -rf /var/lib/apt/lists/*\n");
  sh("docker", ["build", "-q", ...(proxies.length ? ["--network", "host"] : []), "-t", tag, "."]);
  built = true;

  let install = "npm install -g loki-mode";
  const mounts: string[] = [];
  if (pkg === "checkout") {
    // Pack a copy of the tracked files, so prepack cannot touch this checkout. The one change to the documented line is the package's source.
    const stage = join(work, "stage");
    mkdirSync(stage);
    writeFileSync(join(work, "tracked"), sh("git", ["ls-files", "-z"], ROOT));
    sh("tar", ["--null", "-C", ROOT, "-T", join(work, "tracked"), "-cf", join(work, "tree.tar")]);
    sh("tar", ["-xf", join(work, "tree.tar"), "-C", stage]);
    sh("npm", ["pack", "--pack-destination", work], stage);
    const tgz = readdirSync(work).find((f) => f.endsWith(".tgz"))!;
    copyFileSync(join(work, tgz), join(work, "loki-mode.tgz"));
    mounts.push("-v", `${join(work, "loki-mode.tgz")}:/pkg/loki-mode.tgz:ro`);
    install = "npm install -g /pkg/loki-mode.tgz";
  }

  for (const [name, repo, commit, lang, stack, testCmd] of chosen) {
    const row = { name, lang, install: null as number | null, answer: null as number | null, total: null as number | null, outcome: "stopped", why: "" };
    results.push(row);
    const dir = join(work, "repos", name);
    mkdirSync(dir, { recursive: true });
    try {
      // The person already has the repository, so the clone is not on the clock.
      sh("git", ["init", "-q"], dir);
      sh("git", ["fetch", "-q", "--depth", "1", `https://github.com/${repo}`, commit], dir);
      sh("git", ["checkout", "-q", "FETCH_HEAD"], dir);
    } catch (e) { row.outcome = "prerequisite"; row.why = `the repository could not be fetched: ${String((e as { stderr?: string }).stderr ?? e).trim().split("\n").pop()}`; continue; }

    const step = (id: string, cmd: string): string => `s=$(date +%s%3N); ( ${cmd}\n) > /tmp/out 2>&1; rc=$?; e=$(date +%s%3N); echo "@@ ${id} $rc $((e-s))"; cat /tmp/out; echo; echo "@@end"`;
    const script = [
      "for t in python3 jq claude; do command -v $t >/dev/null && { echo \"@@ prerequisite 1 0\"; echo \"$t is installed\"; echo '@@end'; exit 1; }; done",
      "mkdir -p /work && cp -R /repo /work/your-repo && git config --global --add safe.directory /work/your-repo",
      step("install", install),
      step("version", "loki --version"),
      step("onboard", "cd /work/your-repo && loki onboard"),
      ...AFTER.map(([, cmd], i) => step(`after${i}`, cmd)),
    ].join("\n");
    running = `${tag}-${name.toLowerCase()}`;
    const out = (await run("docker", ["run", "--rm", "-t", "--name", running, ...netArgs, ...mounts, "-v", `${dir}:/repo:ro`, tag, "bash", "-c", script])).replace(/\r/g, "");
    spawnSync("docker", ["rm", "-f", running], { stdio: "ignore" });
    running = "";
    const steps = new Map([...out.matchAll(/^@@ (\S+) (\d+) (\d+)\n([\s\S]*?)^@@end$/gm)].map((m) => [m[1]!, { rc: Number(m[2]), ms: Number(m[3]), out: m[4]! }]));
    const got = steps.get("install"), ans = steps.get("onboard");
    const tail = (s: string): string => s.trim().split("\n").slice(-3).join(" | ").slice(0, 300);
    if (!got || got.rc !== 0) { row.outcome = steps.has("prerequisite") ? "prerequisite" : "stopped"; row.why = `install: ${tail(steps.get("prerequisite")?.out ?? got?.out ?? out)}`; continue; }
    row.install = got.ms / 1000;
    installed = /\d+\.\d+\.\d+/.exec(steps.get("version")?.out ?? "")?.[0] ?? installed;
    if (!ans || ans.rc !== 0) { row.why = `loki onboard: exit ${ans?.rc ?? "none"}: ${tail(ans?.out ?? out)}`; continue; }
    row.answer = ans.ms / 1000;
    row.total = (got.ms + ans.ms) / 1000;
    const stacks = /^Stack hints: (.*)$/m.exec(ans.out)?.[1] ?? "";
    const tests = [...ans.out.matchAll(/^ {2}test {2}(.*?) {2}\(/gm)].map((m) => m[1]!);
    const wrong = [...(stacks.split(", ").includes(stack) ? [] : [`stack "${stacks}" does not name ${stack}`]), ...(tests.some((t) => testCmd.test(t)) ? [] : [`no test command matching ${testCmd} (listed: ${tests.join("; ") || "none"})`])];
    row.outcome = wrong.length ? "no_useful_result" : row.total >= LIMIT_S ? "time_limit" : "useful";
    row.why = wrong.join("; ");
    const failed = AFTER.flatMap(([label, , want, says], i) => { const a = steps.get(`after${i}`); return a?.rc === want && says.test(a.out) ? [] : [`${label}: exit ${a?.rc ?? "none"}, expected ${want} and ${says}: ${tail(a?.out ?? "")}`]; });
    if (failed.length) { row.why = [row.why, ...failed].filter(Boolean).join("; "); if (row.outcome === "useful") row.outcome = "stopped"; }
    console.error(`${name}: ${row.outcome}${row.why ? ` (${row.why})` : ""}`);
  }

  const version = pkg === "published" ? "the npm registry package" : `a package packed from this checkout (${sh("git", ["rev-parse", "--short", "HEAD"], ROOT).trim()}${sh("git", ["status", "--porcelain", "-uno"], ROOT).trim() ? " plus uncommitted changes" : ""})`;
  writeFileSync(join(work, "observations.json"), JSON.stringify({ schema: "loki.first-use-pilot/1", source: "rehearsal",
    attempts: results.map((r, i) => ({ id: `r${i + 1}`, cohort: r.outcome === "prerequisite" ? "blocked" : "ready", elapsed_seconds: Math.round(r.total ?? r.install ?? 0), outcome: r.outcome })) }));
  const summary = spawnSync("bun", [join(ROOT, "loki-ts/src/cli.ts"), "onboard", "pilot-summary", join(work, "observations.json")], { encoding: "utf8" });
  const s = (v: number | null): string => (v === null ? "not measured" : v.toFixed(1));
  const useful = results.filter((r) => r.outcome === "useful").map((r) => r.total!).sort((a, b) => a - b);
  const median = useful.length ? (useful[Math.floor((useful.length - 1) / 2)]! + useful[Math.ceil((useful.length - 1) / 2)]!) / 2 : null;
  console.log(`\nOur own rehearsal on ${version}, loki ${installed}; not a customer's.\n`);
  console.log("| Language | Repository | Install s | loki onboard s | Total s | Outcome |\n|---|---|---|---|---|---|");
  for (const r of results) console.log(`| ${r.lang} | ${r.name} | ${s(r.install)} | ${s(r.answer)} | ${s(r.total)} | ${r.outcome} |`);
  console.log(`\nUseful: ${useful.length} of ${results.length}. Median of the useful attempts: ${s(median)} s (n=${useful.length}).`);
  for (const r of results.filter((x) => x.why)) console.log(`- ${r.name}: ${r.why}`);
  console.log(`\nloki onboard pilot-summary says:\n${summary.stdout || summary.stderr}`);
  if (useful.length !== results.length || median === null || median >= LIMIT_S) process.exitCode = 1;
} finally {
  cleanup();
}
