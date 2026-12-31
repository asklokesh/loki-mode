// `loki compare-fixes`: two or more candidate fixes on one frozen base commit with one set of check commands, written down as compare.json and compare.md.
// A new file: attempts.ts compares tries made inside one run, and verify_pr.ts judges one pull request; no existing file compares candidates from outside.
// Every candidate, and the base itself, runs only in the container that `loki verify-pr` uses for untrusted pull requests (defaultSandbox): no network,
// no token, a read-only mount. When that container cannot be used, nothing is run.
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultCheckout, defaultInstall, defaultPrMeta, defaultSandbox, ensureImage, parsePrRef, pickImage, runnerConfigChanged, type Checkout, type PrMeta, type PrRef, type SandboxOpts } from "../commands/verify_pr.ts";
import { ghHost, GITHUB } from "../util/code_host.ts";
import { redactSecrets } from "../util/redact.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { isProofSidePath, protectedClass, steersRunner } from "./runner_config.ts";

export const COMPARE_USAGE = `Usage: loki compare-fixes --repo OWNER/NAME [--base SHA] --check CMD [--check CMD ...]
       [--pr N|URL ...] [--patch FILE ...] [--out DIR]
Compares two or more candidate fixes (pull requests, patch files) on one base commit with the same checks, each in a container with no network.
--base may be left out when there is a pull request: the tip of the branch the first one goes into is used and recorded.`;

export type Outcome = "pass" | "fail" | "unknown";
export interface CheckRead { check: string; outcome: Outcome; detail: string }
export interface Candidate {
  name: string; source: "pull request" | "patch"; head: string | null;
  status: "compared" | "not compared"; reason: string;
  results: CheckRead[];
  /** Counts over the check set; null when the candidate was not run. */
  passed: number | null; failed: number | null; unknown: number | null;
  /** Checks that fail on the base and pass here, and the other way round. A check unknown on either side is in neither. */
  fixed: string[]; broke: string[];
  set_back: string[]; dependency_files_changed: string[]; changed_files: string[]; diff: string | null;
}
export interface Comparison { version: 1; created_at: string; repo: string; base: string; image: string; checks: string[]; checks_sha256: string; base_results: CheckRead[]; candidates: Candidate[] }

interface Args { repo: string; host: string; base: string | null; checks: string[]; prs: string[]; patches: string[]; out: string | null }
export function parseCompareArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Args | string {
  const a: Args = { repo: "", host: ghHost(env) ?? GITHUB, base: null, checks: [], prs: [], patches: [], out: null };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!, v = argv[i + 1];
    if (v === undefined || v === "") return `${flag} needs a value`;
    if (flag === "--repo") a.repo = v;
    else if (flag === "--base") a.base = v;
    else if (flag === "--check") a.checks.push(v);
    else if (flag === "--pr") a.prs.push(v);
    else if (flag === "--patch") a.patches.push(v);
    else if (flag === "--out") a.out = v;
    else return `unknown argument: ${flag}`;
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(a.repo)) return "--repo OWNER/NAME is required";
  if (a.base !== null && !/^[0-9a-f]{40}$/.test(a.base)) return "--base must be a full 40 character commit id";
  if (a.checks.length === 0) return "at least one --check command is required";
  if (a.prs.length + a.patches.length < 2) return "at least two candidates (--pr or --patch) are required";
  if (a.base === null && a.prs.length === 0) return "--base is required when there is no pull request";
  return a;
}

const DEP_FILE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.(?:txt|in)|pyproject\.toml|setup\.py|setup\.cfg|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|go\.mod|go\.sum)$/;

/** True when no parent of `rel` under `root` is a link or a file, so a write or read at `rel` stays inside `root`. */
function plainParents(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/").slice(0, -1)) {
    at = join(at, part);
    try { if (!lstatSync(at).isDirectory()) return false; } catch { return true; }
  }
  return !rel.split("/").includes("..");
}
const textAt = (root: string, rel: string): string => {
  try { return plainParents(root, rel) && lstatSync(join(root, rel)).isFile() ? readFileSync(join(root, rel), "utf8") : ""; } catch { return ""; }
};
const there = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

/** Paths that differ between two folders of `work`, by name. Throws when git cannot say. */
function changedPaths(work: string, base: string, cand: string): string[] {
  const r = safeGitSpawn(work, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, cand], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0 && r.status !== 1) throw new Error("git could not list what the candidate changes");
  const parts = String(r.stdout ?? "").split("\0"), out = new Set<string>();
  for (let i = 0; i + 1 < parts.length; i += 2) out.add(parts[i + 1]!.slice(parts[i + 1]!.indexOf("/") + 1));
  return [...out].sort();
}
/** null when git cannot print it: an unread diff is never shown as an empty one. */
function diffText(work: string, base: string, cand: string): string | null {
  const r = safeGitSpawn(work, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--no-prefix", base, cand], { encoding: "utf8", maxBuffer: 64 << 20 });
  return r.status === 0 || r.status === 1 ? redactSecrets(String(r.stdout ?? "")) : null;
}

/** Files that decide how the checks run are put back as the base has them, so every candidate is read by the same checks. */
export function setBackPaths(changed: readonly string[], checks: readonly string[], baseDir: string, candDir: string): string[] {
  const config = new Set(runnerConfigChanged(changed, candDir, baseDir));
  return changed.filter((f) => isProofSidePath(f) || config.has(f) || checks.some((c) => c.includes(f)) || protectedClass(f) === "build file"
    || (protectedClass(f) === "runner config" && steersRunner(f, textAt(baseDir, f), textAt(candDir, f))));
}
function setBack(baseDir: string, candDir: string, paths: readonly string[]): boolean {
  for (const f of paths) {
    if (!plainParents(candDir, f) || !plainParents(baseDir, f)) return false;
    const to = join(candDir, f), from = join(baseDir, f);
    rmSync(to, { recursive: true, force: true });
    if (there(from)) { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { recursive: true, verbatimSymlinks: true }); }
  }
  return true;
}

export interface CompareDeps {
  meta: (ref: PrRef) => PrMeta;
  checkout: (ref: PrRef, meta: PrMeta, workDir: string) => Checkout;
  sandbox: (dir: string, cmd: string, opts?: SandboxOpts) => ReturnType<typeof defaultSandbox>;
  image: (baseDir: string, changed: readonly string[]) => ReturnType<typeof pickImage>;
  ensure: (image: string, pinned: boolean) => ReturnType<typeof ensureImage>;
  install: typeof defaultInstall;
}
const realDeps = (env: NodeJS.ProcessEnv): CompareDeps => ({
  meta: (ref) => defaultPrMeta(ref, env), checkout: (ref, meta, dir) => defaultCheckout(ref, meta, dir, env),
  sandbox: (dir, cmd, opts) => defaultSandbox(dir, cmd, env, opts), image: (dir, changed) => pickImage(dir, changed, env),
  ensure: (image, pinned) => ensureImage(image, pinned, env), install: defaultInstall,
});

function readCheck(check: string, r: ReturnType<typeof defaultSandbox>): CheckRead {
  const tail = redactSecrets((r.output ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-5).join(" | ")).slice(0, 500);
  if (r.status !== "COMPLETED" || r.exit_code === null) return { check, outcome: "unknown", detail: `did not finish (${r.status}${r.detail && r.detail !== "ok" ? `: ${r.detail}` : ""})` };
  if (r.exit_code === 126 || r.exit_code === 127) return { check, outcome: "unknown", detail: `the command could not be started (exit ${r.exit_code}) ${tail}`.trim() };
  return r.exit_code === 0 ? { check, outcome: "pass", detail: "exit 0" } : { check, outcome: "fail", detail: `exit ${r.exit_code} ${tail}`.trim() };
}

/** Fills the counts of a candidate from its reads and the base's. */
export function scoreCandidate(c: Candidate, base: readonly CheckRead[]): void {
  const n = (o: Outcome): number => c.results.filter((r) => r.outcome === o).length;
  c.passed = n("pass"); c.failed = n("fail"); c.unknown = n("unknown");
  const was = (i: number): Outcome => base[i]?.outcome ?? "unknown";
  c.fixed = c.results.filter((r, i) => was(i) === "fail" && r.outcome === "pass").map((r) => r.check);
  c.broke = c.results.filter((r, i) => was(i) === "pass" && r.outcome === "fail").map((r) => r.check);
}

const fence = (text: string): string => "~".repeat(Math.max(3, ...[...text.matchAll(/~+/g)].map((m) => m[0].length + 1)));
export function compareMarkdown(c: Comparison): string {
  const score = (x: Candidate): string => x.passed === null ? "not run" : `${x.passed} of ${c.checks.length} passed, ${x.failed} failed, ${x.unknown} unknown`;
  const block = (text: string, lang = ""): string => { const f = fence(text); return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`; };
  return [
    `# Candidate fixes for ${c.repo}`,
    `Base commit: ${c.base}\nContainer image: ${c.image}\nCheck set (sha256 ${c.checks_sha256}):`,
    block(c.checks.join("\n")),
    `Each check ran once, in a container with no network, with the base commit's dependencies. Test and test runner files a candidate changes were set back to the base's. A passing check says only that the check passed.`,
    "## Base",
    block(c.base_results.map((r) => `${r.outcome}: ${r.check} (${r.detail})`).join("\n")),
    ...c.candidates.flatMap((x) => [
      `## ${x.name}`,
      [`Source: ${x.source}${x.head ? ` ${x.head}` : ""}`, `Score: ${score(x)}`, `Reason: ${x.reason}`,
        ...(x.fixed.length ? [`Fails on the base and passes here: ${x.fixed.join("; ")}`] : []),
        ...(x.broke.length ? [`Passes on the base and fails here: ${x.broke.join("; ")}`] : []),
        ...(x.set_back.length ? [`Set back to the base before the checks: ${x.set_back.join(", ")}`] : []),
        ...(x.dependency_files_changed.length ? [`Changes dependency files, which were not installed: ${x.dependency_files_changed.join(", ")}`] : [])].join("\n\n"),
      ...(x.results.length ? [block(x.results.map((r) => `${r.outcome}: ${r.check} (${r.detail})`).join("\n"))] : []),
      x.diff === null ? "Diff: not available." : block(x.diff, "diff"),
    ]),
  ].join("\n\n") + "\n";
}

export async function runCompareFixes(argv: readonly string[], inject: Partial<CompareDeps> = {}, env: NodeJS.ProcessEnv = process.env,
  out: (s: string) => void = (s) => void process.stdout.write(`${s}\n`), err: (s: string) => void = (s) => void process.stderr.write(`${s}\n`)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) { out(COMPARE_USAGE); return 0; }
  const a = parseCompareArgs(argv, env);
  if (typeof a === "string") { err(`compare-fixes: ${a}\n${COMPARE_USAGE}`); return 2; }
  const deps = { ...realDeps(env), ...inject };
  const work = mkdtempSync(join(tmpdir(), "loki-compare-"));
  try {
    const refs: PrRef[] = [];
    for (const p of a.prs) {
      const ref = parsePrRef(/^\d+$/.test(p) ? `${a.repo}#${p}` : p, a.host);
      if (!ref || ref.repo.toLowerCase() !== a.repo.toLowerCase() || (ref.host ?? GITHUB) !== a.host) { err(`compare-fixes: ${p} is not a pull request of ${a.repo}`); return 2; }
      refs.push({ ...ref, ...(a.host === GITHUB ? {} : { host: a.host }) });
    }
    const metas = refs.map((ref) => deps.meta(ref));
    const base = a.base ?? metas[0]!.targetSha ?? metas[0]!.baseSha;
    const cloneUrl = `https://${a.host}/${a.repo}.git`;
    const frozen = deps.checkout({ repo: a.repo, number: refs[0]?.number ?? 0, ...(a.host === GITHUB ? {} : { host: a.host }) },
      { baseSha: base, headSha: base, targetSha: base, mergeBase: base, cloneUrl, issueRefs: [] }, join(work, "frozen")).baseDir;

    // Compose one folder per candidate before anything runs, so every candidate and the base get one image and one install.
    const prepared: { c: Candidate; dir: string | null; tree: string }[] = [];
    const add = (name: string, source: Candidate["source"], head: string | null, build: (dir: string) => string | null): void => {
      const tree = join(work, `c${prepared.length + 1}`), dir = join(tree, "head");
      const c: Candidate = { name, source, head, status: "not compared", reason: "", results: [], passed: null, failed: null, unknown: null, fixed: [], broke: [], set_back: [], dependency_files_changed: [], changed_files: [], diff: null };
      try {
        mkdirSync(tree, { recursive: true });
        cpSync(frozen, join(tree, "base"), { recursive: true, verbatimSymlinks: true });
        const why = build(dir);
        if (why !== null) { c.reason = why; prepared.push({ c, dir: null, tree }); return; }
        c.changed_files = changedPaths(tree, "base", "head");
        c.diff = diffText(tree, "base", "head");
        c.set_back = setBackPaths(c.changed_files, a.checks, frozen, dir);
        c.dependency_files_changed = c.changed_files.filter((f) => DEP_FILE.test(f));
        if (c.changed_files.length === 0) { c.reason = "it changes nothing on the base commit"; prepared.push({ c, dir: null, tree }); return; }
        if (!setBack(frozen, dir, c.set_back)) { c.reason = "a changed path goes through a link, so its test files could not be set back"; prepared.push({ c, dir: null, tree }); return; }
        prepared.push({ c, dir, tree });
      } catch (e) { c.reason = redactSecrets(String((e as Error).message).split("\n")[0]!).slice(0, 300); prepared.push({ c, dir: null, tree }); }
    };
    refs.forEach((ref, i) => {
      const meta = metas[i]!;
      add(`${a.repo}#${ref.number}`, "pull request", meta.headSha, (dir) => {
        const at = deps.checkout(ref, { ...meta, baseSha: base, targetSha: base, mergeBase: undefined }, join(work, `pr${i}`));
        if (at.merge.state === "conflict") return `it does not merge with the base commit: ${at.merge.files.slice(0, 5).join(", ")}`;
        if (at.merge.state === "unknown") return at.merge.why;
        cpSync(at.merge.state === "clean" ? at.merge.dir : at.headDir, dir, { recursive: true, verbatimSymlinks: true });
        return null;
      });
    });
    for (const file of a.patches) {
      let bytes: Buffer;
      try { bytes = readFileSync(resolve(file)); } catch { err(`compare-fixes: cannot read ${file}`); return 2; }
      add(file, "patch", `sha256:${createHash("sha256").update(bytes).digest("hex")}`, (dir) => {
        cpSync(frozen, dir, { recursive: true, verbatimSymlinks: true });
        const copy = join(dirname(dir), "candidate.patch");
        writeFileSync(copy, bytes);
        const r = safeGitSpawn(dir, ["apply", "--whitespace=nowarn", copy], { encoding: "utf8", env: { ...env, GIT_CEILING_DIRECTORIES: dirname(dir) } });
        return r.status === 0 ? null : "the patch does not apply to the base commit";
      });
    }

    const changed = [...new Set(prepared.flatMap((p) => p.c.changed_files))];
    const img = deps.image(frozen, changed);
    const have = deps.ensure(img.image, img.pinned);
    if ("blocked" in have) { err(`compare-fixes: nothing was run. Candidate code runs only in the isolation used for untrusted pull requests, and it cannot be used here: ${have.blocked}`); return 2; }
    const installed = deps.install(frozen, "base", changed, img.kind, img.image, work, (dir, cmd, opts) => deps.sandbox(dir, cmd, opts));
    if ("blocked" in installed) { err(`compare-fixes: nothing was run. The base commit's dependencies could not be installed: ${installed.blocked}`); return 2; }
    const run = (dir: string): CheckRead[] => a.checks.map((check) => readCheck(check, deps.sandbox(dir, check, { image: img.image, ...(installed.deps ? { deps: installed.deps } : {}) })));
    const baseResults = run(frozen);

    for (const p of prepared) {
      if (p.dir === null) continue;
      const c = p.c;
      c.results = run(p.dir);
      // A failure may come from what was not carried into the run, not from the fix: it is not held against the candidate.
      const held = c.dependency_files_changed.length > 0 || c.set_back.some((f) => !isProofSidePath(f));
      if (held) c.results = c.results.map((r) => r.outcome === "fail" ? { ...r, outcome: "unknown" as const, detail: `failed without the candidate's own dependency or build files: ${r.detail}` } : r);
      c.status = "compared";
      scoreCandidate(c, baseResults);
      c.reason = c.failed ? `${c.failed} of ${a.checks.length} checks fail` : c.unknown ? `${c.unknown} of ${a.checks.length} checks have no result` : "every check passed";
    }

    const report: Comparison = {
      version: 1, created_at: new Date().toISOString(), repo: a.repo, base, image: img.image, checks: a.checks,
      checks_sha256: createHash("sha256").update(JSON.stringify(a.checks)).digest("hex"), base_results: baseResults, candidates: prepared.map((p) => p.c),
    };
    const dest = resolve(a.out ?? join(".loki", "compare", report.created_at.replace(/[:.]/g, "-")));
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "compare.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(dest, "compare.md"), compareMarkdown(report));
    for (const c of report.candidates) out(`${c.name}: ${c.passed === null ? "not compared" : `${c.passed} of ${a.checks.length} passed, ${c.failed} failed, ${c.unknown} unknown`} (${c.reason})`);
    out(`Written to ${join(dest, "compare.md")}`);
    if (report.candidates.filter((c) => c.status === "compared").length >= 2) return 0;
    err("compare-fixes: fewer than two candidates could be run, so this is not a comparison");
    return 2;
  } catch (e) {
    err(`compare-fixes: ${redactSecrets(String((e as Error).message).split("\n")[0]!).slice(0, 400)}`);
    return 2;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
