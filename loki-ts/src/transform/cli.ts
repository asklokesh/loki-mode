// transform/cli.ts: `loki modernize`: moves an existing system to a new form in slices, each proven equal to what the old code did.
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveRunProvider } from "../runner/state.ts";
import { unsupportedProviderMessage, VALID_PROVIDERS } from "../runner/types.ts";
import { sessionProblem } from "../ship/ledger.ts";
import { assess, assessmentText } from "./assess.ts";
import { type CutoverInput, switchSlice, TARGETS, type Target } from "./cutover.ts";
import { isTransformId, newestTransform, readPlan, readStatus, type Side, TransformLog } from "./record.ts";
import { type Deps, type RunOptions, runTransform, checkSlice, statusText } from "./run.ts";
import { inventoryText, takeInventory } from "./inventory.ts";
import { commitOf, fetchRepoRef, repoProblem, withCheckout } from "./tree.ts";

export const USAGE = `Usage:
  loki modernize <repo> --to "<target>" [--dry-run] [--cases FILE] [--budget USD] [--provider P] [--no-pr] [--resume <id>]
  loki modernize <repo> --assess [--json]                         read only: languages, parts, what stands in the way, a rough order
  loki modernize capture <repo> --to "<target>" [--cases FILE]   record the old behaviour and stop there
  loki modernize status [--id <id>] [--json]                     each slice: its tests, its result, where its new code runs
  loki modernize prove <slice> [--from <ref>] [--id <id>]        check new code written on any branch
  loki modernize cutover <slice> --target T [--yes T] [--health-url URL [--health-match STR]] [--env-file FILE] [--deploy-target NAME] [--id <id>]
  loki modernize rollback <slice> --target T [--yes T] [...]     the old code runs again on that target
  loki modernize unit --repo <owner/name> --ref <ref> --unit <slice or file> [--mid <id>] [--target <target>]

<target> is what the new code should be, in your words: "python3", "a Go service", "TypeScript on Node 22".
Targets of a cut-over: ${TARGETS.join(", ")}. Each one needs its own yes. --deploy-target: which target of .loki/policies.json, when it lists several. status, prove, cutover and rollback run in the repository's folder.
Guide: docs/v10/GUIDE-MODERNIZE.md
`;

const REMOVED: Readonly<Record<string, string>> = {
  "--workers": "slices are built one after another on one branch, so each commit that is deployed has its own receipt",
  "--remote": "it was read and never used. Loki's workers take whole runs: loki queue work",
};
const VALUES = new Set(["--to", "--budget", "--provider", "--resume", "--cases", "--id", "--from", "--target", "--yes", "--health-url", "--health-match", "--env-file", "--deploy-target", "--repo", "--ref", "--unit", "--mid"]);
const SWITCHES = new Set(["--assess", "--dry-run", "--no-pr", "--json"]);

export interface Parsed { words: string[]; values: Record<string, string>; on: Set<string> }
export function parse(args: readonly string[]): Parsed | string {
  const out: Parsed = { words: [], values: {}, on: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (Object.hasOwn(REMOVED, a)) return `${a} is gone: ${REMOVED[a]}`;
    if (SWITCHES.has(a)) out.on.add(a);
    else if (VALUES.has(a)) {
      const v = args[++i];
      if (v === undefined || v === "" || v.startsWith("--")) return `${a} needs a value`;
      out.values[a] = v;
    } else if (a.startsWith("-")) return `unknown flag: ${a}`;
    else out.words.push(a);
  }
  return out;
}

const fail = (why: string, code = 2): number => {
  process.stderr.write(`loki modernize: ${why}\n`);
  return code;
};

function runOptions(p: Parsed, repo: string | undefined, until: RunOptions["until"]): RunOptions | string {
  if (repo === undefined) return "missing <repo>";
  const repoDir = resolve(repo);
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) return `not a folder: ${repo}`;
  const v = p.values;
  const budget = v["--budget"] === undefined ? null : Number(v["--budget"]);
  if (budget !== null && !(budget > 0 && Number.isFinite(budget))) return "--budget must be a positive number of dollars";
  const resume = v["--resume"] ?? null;
  if (resume !== null && !isTransformId(resume)) return `--resume: not a transformation id: ${resume}`;
  if (!v["--to"] && resume === null) return 'missing --to "<target>"';
  if (v["--cases"] && !existsSync(v["--cases"])) return `no such file: ${v["--cases"]}`;
  const agent = resolveRunProvider(v["--provider"], process.env, repoDir);
  if (agent.refusal !== undefined || !VALID_PROVIDERS.has(agent.provider)) return agent.refusal ?? unsupportedProviderMessage("modernize", "--provider", agent.provider);
  return { repoDir, to: v["--to"] ?? "", resume, until, only: null, casesFile: v["--cases"] ?? null, budgetUsd: budget, provider: agent.provider, pr: !p.on.has("--no-pr") };
}

/** A yes names the target it is for: --yes staging never lets production through. With no --yes, a person at the terminal is asked. */
function confirmer(target: Target, yes: string | undefined): CutoverInput["confirm"] {
  return (question) => {
    if (yes !== undefined) return yes === target;
    if (!process.stdin.isTTY) return false;
    return prompt(`${question} Type ${target} to go on:`)?.trim() === target;
  };
}

/** One slice of a repository on GitHub, in a checkout of its own: the job a trigger server starts (autonomy/trigger-server.py). */
async function unit(p: Parsed, deps: Deps): Promise<number> {
  const v = p.values;
  for (const k of ["--repo", "--ref", "--unit"]) if (!v[k]) return fail(`unit: missing ${k}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(v["--repo"]!) || v["--repo"]!.split("/").some((s) => /^\.\.?$/.test(s))) return fail("unit: invalid --repo");
  if (!/^\w[\w./-]*$/.test(v["--ref"]!) || v["--ref"]!.includes("..")) return fail("unit: invalid --ref");
  if (v["--mid"] && !isTransformId(v["--mid"])) return fail("unit: invalid --mid");
  const dir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-unit-"));
  let code = 1;
  try {
    fetchRepoRef(v["--repo"]!, v["--ref"]!, dir);
    code = await runTransform({ repoDir: dir, to: v["--target"] ?? "python3", resume: null, until: "build", only: v["--unit"]!, casesFile: null, budgetUsd: null, provider: resolveRunProvider(undefined, process.env, dir).provider, pr: false }, { ...deps, ...(v["--mid"] ? { id: v["--mid"] } : {}) });
    if (code === 0) process.stdout.write(`unit ${v["--unit"]}: proven equal. The work is kept in ${dir}\n`);
  } catch (e) {
    fail(`unit: ${(e as Error).message}`);
  } finally {
    if (code !== 0) rmSync(dir, { recursive: true, force: true });
  }
  return code;
}

function onRecord(p: Parsed, command: string): number {
  const repoDir = process.cwd();
  const id = p.values["--id"] ?? newestTransform(repoDir);
  if (id === null) return fail("no transformation in this folder; start one with: loki modernize . --to \"<target>\"");
  const status = isTransformId(id) ? readStatus(repoDir, id) : null;
  if (!status) return fail(`there is no transformation ${id} here`);
  if (command === "status") {
    process.stdout.write(p.on.has("--json") ? `${JSON.stringify(status, null, 2)}\n` : `${statusText(repoDir, id)}\n`);
    return 0;
  }
  const slice = p.words[0];
  if (slice === undefined) return fail(`${command}: name the slice`);
  if (command === "prove") return checkSlice(repoDir, id, slice, p.values["--from"] ?? null);
  const session = sessionProblem(process.env); // --yes is a person's word for the target, and a session is not a person
  if (session) return fail(`${command}: ${session}`, 1);
  const target = p.values["--target"] as Target | undefined;
  if (!target || !TARGETS.includes(target)) return fail(`${command}: --target must be one of ${TARGETS.join(", ")}`);
  const envFile = p.values["--env-file"] ?? null;
  if (envFile !== null && !existsSync(envFile)) return fail(`no such file: ${envFile}`);
  const plan = readPlan(repoDir, id);
  const side: Side = command === "cutover" ? "new" : "old";
  const r = switchSlice({
    repoDir, id, status, plan, slice, target, side, log: new TransformLog(repoDir, id),
    confirm: confirmer(target, p.values["--yes"]), healthUrl: p.values["--health-url"] ?? null, healthMatch: p.values["--health-match"] ?? null, envFile: envFile === null ? null : resolve(envFile), deployTarget: p.values["--deploy-target"] ?? null,
  });
  if (!r.ok) {
    fail(r.reasons[0]!);
    for (const x of r.reasons.slice(1)) process.stderr.write(`  ${x}\n`);
    return 1;
  }
  process.stdout.write(`${target} runs the ${side} code of ${slice} now${r.deployRecord ? ` (${r.deployRecord})` : ""}\n`);
  return 0;
}

/** --assess: reads the commit at HEAD and prints it. Nothing is kept, built or run, and no model is asked. */
function assessment(p: Parsed): number {
  const [repo, extra] = p.words;
  if (repo === undefined) return fail(`missing <repo>\n${USAGE}`);
  if (extra !== undefined) return fail(`unexpected: ${extra}\n${USAGE}`);
  const other = [...Object.keys(p.values), ...[...p.on].filter((f) => f !== "--assess" && f !== "--json")];
  if (other.length > 0) return fail(`--assess takes only --json, not ${other.join(", ")}`);
  const repoDir = resolve(repo);
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) return fail(`not a folder: ${repo}`);
  const problem = repoProblem(repoDir);
  if (problem) return fail(problem);
  const commit = commitOf(repoDir, "HEAD")!;
  const inventory = withCheckout(repoDir, commit, (dir) => takeInventory(dir, commit), true);
  const a = assess(inventory);
  process.stdout.write(p.on.has("--json") ? `${JSON.stringify(a, null, 2)}\n` : `${inventoryText(inventory)}\n${assessmentText(a)}\n`);
  return 0;
}

export async function main(args: readonly string[], deps: Deps = {}): Promise<number> {
  try {
    return await command(args, deps);
  } catch (e) {
    return fail((e as Error).message, 1);
  }
}

async function command(args: readonly string[], deps: Deps): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  const word = ["capture", "status", "prove", "cutover", "rollback", "unit"].find((c) => c === args[0]) ?? null;
  const p = parse(word ? args.slice(1) : args);
  if (typeof p === "string") return fail(`${p}\n${USAGE}`);
  if (word === "unit") return unit(p, deps);
  if (word === null && p.on.has("--assess")) return assessment(p);
  if (p.on.has("--assess")) return fail(`${word}: --assess is not used here`);
  if (word !== null && word !== "capture") return onRecord(p, word);
  const o = runOptions(p, p.words[0], word === "capture" ? "capture" : p.on.has("--dry-run") ? "plan" : "build");
  if (typeof o === "string") return fail(`${o}\n${USAGE}`);
  if (p.words.length > 1) return fail(`unexpected: ${p.words[1]}\n${USAGE}`);
  return runTransform(o, deps);
}
