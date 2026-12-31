// Judges altered copies (verify_pr_plant.ts) of merged pull requests and writes one row per copy. New file: no file joins the altered trees
// and the judge; verify_pr.ts is over 3,000 lines and verify_pr_plant.ts only builds the copies.
import { spawnSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { plantedStatement } from "../engine10/check_statement.ts";
import { signStatement } from "../features/receipt_dsse.ts";
import { ownedTempDir } from "../util/credential_env.ts";
import { GITHUB } from "../util/code_host.ts";
import { kidOf, loadSigningKey, signingKeyProblem } from "../util/receipt_signer.ts";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { repoId } from "../util/repo_record.ts";
import { isTestFile } from "../util/test_file_text.ts";
import { historyDir } from "./verify_pr_history.ts";
import {
  blockedParent, type Checkout, defaultCheckout, defaultInstall, defaultPackageSuites, defaultPrMeta, defaultSandbox, dockerBin, ensureImage,
  judgeMerged, ownTestGroups, pickImage, type PrMeta, type PrRef, prRoute, type VerifyPrDeps, type VerifyPrResult,
} from "./verify_pr.ts";
import { type PlantCopy, withPlantCopies } from "./verify_pr_plant.ts";

export interface PlantedJob { schema: "loki.verify-pr-planted/1"; repo: string; host?: string; pid: number; started_at: string; ended_at: string | null; prs: number[]; versions: number | null }
/** null is unknown, never a pass and never 0. */
export interface PlantedRow {
  pr: number; id: string; kind: PlantCopy["kind"];
  /** The one path the copy leaves something out of; null when there are several. */
  file: string | null;
  /** The lines of the merged tree the copy leaves out, "12" or "12-14"; "after 12" when lines were only put back. */
  lines: string | null;
  wrong: boolean | null; suite: "pass" | "fail" | null; check: ReturnType<typeof prRoute>["outcome"] | null; reason: string | null; seconds: number;
}
export interface PlantedPr { pr: number; done: boolean; not_made: number | null; rows: PlantedRow[] }
export interface PlantedDeps {
  env: NodeJS.ProcessEnv;
  docker: () => boolean;
  prMeta: (ref: PrRef) => PrMeta;
  checkout: (ref: PrRef, meta: PrMeta, workDir: string) => Checkout;
  image: VerifyPrDeps["image"];
  install: VerifyPrDeps["install"];
  sandbox: VerifyPrDeps["sandbox"];
  packageSuites: VerifyPrDeps["packageSuites"];
  judge: (ref: PrRef, inject: Partial<VerifyPrDeps>) => Promise<VerifyPrResult>;
}

export function productionPlantedDeps(env: NodeJS.ProcessEnv): PlantedDeps {
  const sandbox: VerifyPrDeps["sandbox"] = (d, c, o) => defaultSandbox(d, c, env, o);
  return {
    env, sandbox,
    docker: () => spawnSync(dockerBin(env), ["version"], { env: tokenFreeEnv(env), stdio: "ignore" }).status === 0,
    prMeta: (ref) => defaultPrMeta(ref, env, true),
    checkout: (ref, meta, workDir) => defaultCheckout(ref, meta, workDir, env),
    image: (dir, changed) => { const p = pickImage(dir, changed, env), e = ensureImage(p.image, p.pinned, env); return "blocked" in e ? e : { image: p.image, kind: p.kind }; },
    install: (dir, side, changed, kind, image, workDir, baseDir) => defaultInstall(dir, side, changed, kind, image, workDir, sandbox, baseDir),
    packageSuites: defaultPackageSuites,
    judge: (ref, inject) => judgeMerged(ref, env, inject),
  };
}

type Outcome = "pass" | "fail" | "unknown";
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const readJson = <T>(path: string): T | null => { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; } };
const writeWhole = (path: string, value: unknown): void => { writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`); renameSync(`${path}.tmp`, path); };
/** What stands at `f`, to tell two trees apart; a link is compared, never followed. */
function stateOf(root: string, f: string): string {
  if (blockedParent(root, f) !== null) return "absent";
  try {
    const st = lstatSync(join(root, f));
    if (st.isSymbolicLink()) return `link:${readlinkSync(join(root, f))}`;
    return st.isFile() ? `file:${Number(st.mode) & 0o111}:${readFileSync(join(root, f)).toString("base64")}` : "dir";
  } catch { return "absent"; }
}
function placeOf(c: PlantCopy): Pick<PlantedRow, "file" | "lines"> {
  const paths = [...new Set(c.leftOut.map((l) => l.path))], one = c.leftOut.length === 1 ? c.leftOut[0]! : null;
  const { start, count } = one ?? {};
  const lines = start === undefined || count === undefined ? null : count === 0 ? `after ${start}` : count === 1 ? `${start}` : `${start}-${start + count - 1}`;
  return { file: paths.length === 1 ? paths[0]! : null, lines };
}

/** Runs `cmd` on a copy after installing its dependencies. Unknown when the run did not complete. */
function runOn(deps: PlantedDeps, co: Checkout, dir: string, cmd: string, image: { image: string; kind: Parameters<VerifyPrDeps["install"]>[3] }, work: string): { outcome: Outcome; reason: string | null } {
  // base first, as judgePr does: a copy with other manifests takes the built native files from base's install
  const base = deps.install(co.baseDir, "base", co.changed, image.kind, image.image, work);
  const inst = "blocked" in base ? base : deps.install(dir, "head", co.changed, image.kind, image.image, work, co.baseDir);
  if ("blocked" in inst) return { outcome: "unknown", reason: inst.blocked };
  const r = deps.sandbox(dir, cmd, { image: image.image, deps: inst.deps });
  if (r.status !== "COMPLETED") return { outcome: "unknown", reason: `${r.status}${r.detail ? `: ${r.detail}` : ""}` };
  return { outcome: r.exit_code === 0 ? "pass" : "fail", reason: null };
}

/** One pull request. False when the stop file ended it early. */
async function judgeCopies(dir: string, job: PlantedJob, number: number, deps: PlantedDeps, work: string): Promise<boolean> {
  const path = join(dir, `pr-${number}.json`), old = readJson<PlantedPr>(path), stopped = (): boolean => existsSync(join(dir, "stop"));
  const rows = new Map((old?.rows ?? []).map((r) => [r.id, r]));
  // blocked, stalled and stale can be a passing fault of docker or GitHub: such a row is judged again
  const kept = new Set([...rows.values()].filter((r) => r.check !== null && r.check !== "blocked" && r.check !== "stalled" && r.check !== "stale").map((r) => r.id));
  // nothing was left to make and every row is kept: no need to fetch it again
  if (old?.done && old.not_made === 0 && kept.size === rows.size) return true;
  let notMade: number | null = old?.not_made ?? null;
  const save = (done: boolean): void => writeWhole(path, { pr: number, done, not_made: notMade, rows: [...rows.values()] } satisfies PlantedPr);

  const ref: PrRef = { repo: job.repo, number, ...(job.host ? { host: job.host } : {}) };
  const meta = deps.prMeta(ref), co = deps.checkout(ref, meta, work);
  let image: ReturnType<VerifyPrDeps["image"]> | null = null;
  const imageOf = (): ReturnType<VerifyPrDeps["image"]> => {
    try { return (image ??= deps.image(co.headDir, co.changed)); } catch (e) { return (image = { blocked: why(e) }); }
  };
  const tested = new Map<string, { wrong: boolean | null; reason: string | null; seconds: number }>();
  const edited = co.changed.filter((f) => isTestFile(f) && existsSync(join(co.headDir, f)));

  // once per command on the unaltered merged tree: where it does not pass there, its result on a copy says nothing
  const controls = new Map<string, string | null>();
  const onCopy = (copy: string, cmd: string, img: Parameters<typeof runOn>[4]): ReturnType<typeof runOn> => {
    let bad = controls.get(cmd);
    if (bad === undefined) {
      const got = runOn(deps, co, co.headDir, cmd, img, work);
      controls.set(cmd, (bad = got.outcome === "pass" ? null : `\`${cmd}\` does not pass on the unaltered merged tree: ${got.reason ?? got.outcome}`));
    }
    return bad === null ? runOn(deps, co, copy, cmd, img, work) : { outcome: "unknown", reason: bad };
  };

  const passing = (copy: string, tests: readonly string[]): readonly string[] => {
    const id = basename(copy); // withPlantCopies names a copy's folder by its id
    if (kept.has(id) || stopped()) return tests;
    const began = Date.now(), results = new Map<string, Outcome>();
    let reason: string | null = null;
    for (const test of tests) {
      let got: { outcome: Outcome; reason: string | null } = { outcome: "unknown", reason: `no runner for ${test}` };
      try {
        const group = ownTestGroups(co.baseDir, copy, [test]).groups[0], img = imageOf();
        if (group) got = "blocked" in img ? { outcome: "unknown", reason: img.blocked } : onCopy(copy, group.cmd, img);
      } catch (e) { got = { outcome: "unknown", reason: why(e) }; }
      results.set(test, got.outcome);
      reason ??= got.reason;
    }
    const all = [...results.values()];
    const wrong = all.includes("fail") ? true : edited.length > 0 && edited.every((t) => results.get(t) === "pass") ? false : null;
    // a second call, for restored earlier tests, adds its time and keeps the first verdict
    const first = tested.get(id), spent = (Date.now() - began) / 1000;
    tested.set(id, first ? { ...first, seconds: first.seconds + spent } : { wrong, reason, seconds: spent });
    return tests.filter((t) => results.get(t) === "pass");
  };

  const suiteOf = (copy: string): { suite: PlantedRow["suite"]; reason: string | null } => {
    try {
      const { suites } = deps.packageSuites(co.baseDir, copy, co.changed), img = suites.length ? imageOf() : null;
      if (!img || "blocked" in img) return { suite: null, reason: img ? img.blocked : null };
      const all = suites.map((cmd) => onCopy(copy, cmd, img));
      const suite = all.some((r) => r.outcome === "fail") ? "fail" : all.every((r) => r.outcome === "pass") ? "pass" : null;
      return { suite, reason: suite === null ? (all.find((r) => r.reason !== null)?.reason ?? null) : null };
    } catch (e) { return { suite: null, reason: why(e) }; }
  };

  return withPlantCopies({ before: co.baseDir, after: co.headDir, changed: co.changed, max: job.versions ?? Infinity, passing, env: deps.env }, async (plants) => {
    notMade = plants.notMade;
    for (const c of plants.copies) {
      if (kept.has(c.id)) continue;
      if (stopped()) { save(false); return false; }
      const began = Date.now(), t = tested.get(c.id), ran = suiteOf(c.dir), baseDir = join(work, `base-${c.id}`);
      let check: PlantedRow["check"] = null, reason: string | null = null;
      try { // the judge comes last: it may write into its trees
        cpSync(co.baseDir, baseDir, { recursive: true, verbatimSymlinks: true });
        const changed = co.changed.filter((f) => stateOf(baseDir, f) !== stateOf(c.dir, f));
        const result = await deps.judge(ref, {
          prMeta: () => meta,
          current: () => ({ head: meta.headSha, target: meta.targetSha ?? meta.baseSha }),
          checkout: () => ({ baseDir, headDir: c.dir, changed, merge: { state: "same" } }),
        });
        check = prRoute(result).outcome;
        reason = result.reasons[0] ?? null;
      } catch (e) {
        reason = `the check did not finish: ${why(e)}`;
      } finally {
        rmSync(baseDir, { recursive: true, force: true });
      }
      const wrong = t?.wrong ?? null;
      rows.set(c.id, { pr: number, id: c.id, kind: c.kind, ...placeOf(c), wrong, suite: ran.suite, check, reason: (wrong === null ? t?.reason : null) ?? ran.reason ?? reason, seconds: Math.round((t?.seconds ?? 0) + (Date.now() - began) / 1000) });
      save(false);
    }
    // a stop during the test runs leaves copies untested, so the pull request is not done
    const done = plants.copies.every((c) => rows.has(c.id));
    save(done);
    return done;
  });
}

export const PLANTED_STATEMENT = "planted-statement.dsse.json";

/** Signs what the folder holds at the end of a run. `through` is false when the run did not go through its list. A failure is one line and changes nothing else. */
function writeStatement(dir: string, job: PlantedJob, ended_at: string, through: boolean, out: (s: string) => void): void {
  try {
    const key = loadSigningKey();
    if (!key) return out(`no signed record was written: ${signingKeyProblem() ?? "there is no signing key"}\n`);
    const files = job.prs.flatMap((n) => { const f = readJson<PlantedPr>(join(dir, `pr-${n}.json`)); return f && Array.isArray(f.rows) ? [f] : []; });
    const every = files.length === job.prs.length;
    const statement = plantedStatement({
      repository: job.repo, host: job.host ?? GITHUB, started_at: job.started_at, ended_at,
      complete: through && !existsSync(join(dir, "stop")) && every && files.every((f) => f.done === true),
      pull_requests: job.prs,
      not_made: files.length && every && files.every((f) => typeof f.not_made === "number") ? files.reduce((a, f) => a + f.not_made!, 0) : null,
      rows: files.flatMap((f) => f.rows).map(({ reason: _reason, seconds: _seconds, ...row }) => row),
    });
    writeWhole(join(dir, PLANTED_STATEMENT), signStatement(statement, key, kidOf(createPublicKey(key))));
  } catch (e) { out(`no signed record was written: ${signingKeyProblem() ?? why(e)}\n`); }
}

export interface PlantedRecord { started_at: string | null; rows: PlantedRow[]; /** passed wrong versions of pull requests the newest job does not name */ earlier: PlantedRow[]; unreadable: string[] }
/** What the planted runs of this repository hold: the rows of the pull requests job.json names, and every passed wrong version in any other
 *  pull request file, so a later run does not forget one; null when there is no job here. A file that is there and cannot be read is named in
 *  `unreadable`, never counted as nothing planted. A pull request with no file yet has not been judged. */
export function plantedRecord(repoDir: string): PlantedRecord | null {
  const id = repoId(repoDir), repo = id.segments.join("/"), dir = historyDir(repoDir, repo, "planted");
  const file = join(dir, "job.json");
  if (!existsSync(file)) return null;
  const job = readJson<PlantedJob>(file);
  if (!job || job.schema !== "loki.verify-pr-planted/1" || !Array.isArray(job.prs) || typeof job.repo !== "string" || typeof job.started_at !== "string") return { started_at: null, rows: [], earlier: [], unreadable: ["job.json"] };
  if (!sameRepo(job, id)) return null;
  const rows: PlantedRow[] = [], earlier: PlantedRow[] = [], unreadable: string[] = [], named = new Set(job.prs.map((n) => `pr-${n}.json`));
  for (const name of readdirSync(dir).filter((f) => /^pr-\d+\.json$/.test(f)).sort()) {
    const got = readJson<PlantedPr>(join(dir, name));
    if (!got || !Array.isArray(got.rows) || !got.rows.every((r) => !!r && typeof r === "object" && (r.file === null || typeof r.file === "string"))) unreadable.push(name);
    else if (named.has(name)) rows.push(...got.rows);
    else earlier.push(...got.rows.filter((r) => r.wrong === true && r.check === "verified"));
  }
  return { started_at: job.started_at, rows, earlier, unreadable };
}
const sameRepo = (job: Pick<PlantedJob, "repo" | "host">, id: ReturnType<typeof repoId>): boolean =>
  job.repo.toLowerCase() === id.segments.join("/") && (job.host ?? "github.com").toLowerCase() === id.host.toLowerCase();

/** A wrong version that passed takes back what was allowed. Only for a job of the clone that holds its folder. */
async function takeBackAfter(dir: string, job: PlantedJob, env: NodeJS.ProcessEnv, out: (s: string) => void): Promise<void> {
  try {
    const clone = resolve(dir, "../../../..");
    if (!sameRepo(job, repoId(clone)) || resolve(historyDir(clone, job.repo, "planted")) !== resolve(dir)) return;
    const { takeBackOnPlanted } = await import("../ship/merge_policy.ts");
    for (const kind of await takeBackOnPlanted(clone, env)) out(`${kind} changes need a reviewer again: a planted wrong version passed the check.\n`);
  } catch (e) {
    out(`what Loki may merge alone could not be checked against this run: ${why(e)}\n`);
  }
}

/** Exit 0: every pull request was gone through, or a stop file ended the job. 1: one could not be. 2: no job or no docker. */
export async function runPlantedJob(dir: string, deps: PlantedDeps, out: (s: string) => void): Promise<number> {
  const file = join(dir, "job.json"), job = readJson<PlantedJob>(file);
  if (job?.schema !== "loki.verify-pr-planted/1" || !Array.isArray(job.prs)) { out(`no job of schema loki.verify-pr-planted/1 in ${file}\n`); return 2; }
  try { rmSync(join(dir, PLANTED_STATEMENT), { force: true }); } catch { /* status compares it with the rows, so an old one is never shown as this run's */ }
  let work: string | null = null, failed = false, through = false;
  try {
    if (!deps.docker()) { out(`docker is not available (${dockerBin(deps.env)}): no copy was judged\n`); return 2; }
    work = ownedTempDir("loki-planted-", deps.env);
    if (work === null) { out("no temp folder could be made\n"); return 1; }
    for (const number of job.prs) {
      if (existsSync(join(dir, "stop"))) break;
      const own = join(work, String(number));
      try {
        mkdirSync(own, { recursive: true });
        await judgeCopies(dir, job, number, deps, own);
      } catch (e) {
        failed = true;
        out(`#${number}: ${why(e)}\n`);
        const path = join(dir, `pr-${number}.json`), old = readJson<PlantedPr>(path);
        writeWhole(path, { pr: number, done: false, not_made: old?.not_made ?? null, rows: old?.rows ?? [] } satisfies PlantedPr);
      } finally {
        rmSync(own, { recursive: true, force: true });
      }
    }
    through = !failed;
    return failed ? 1 : 0;
  } finally {
    if (work !== null) rmSync(work, { recursive: true, force: true });
    const ended_at = new Date().toISOString();
    writeWhole(file, { ...job, ended_at });
    writeStatement(dir, job, ended_at, through, out);
    await takeBackAfter(dir, job, deps.env, out);
  }
}
