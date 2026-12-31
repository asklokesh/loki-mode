// transform/cli.ts: `loki modernize`: moves an existing system to a new form in slices, each proven equal to what the old code did.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveRunProvider } from "../runner/state.ts";
import { unsupportedProviderMessage, VALID_PROVIDERS } from "../runner/types.ts";
import { originSlug } from "../features/speed/run_group.ts";
import { recordDir, repoId, writeAtomic } from "../util/repo_record.ts";
import { sessionProblem } from "../ship/ledger.ts";
import { connectAgain, hubHeaders, namedHub } from "../util/credential_env.ts";
import { assess, assessmentText } from "./assess.ts";
import { caseLines, compareInRegion, regionConformance, regionProof, standInRegion } from "./region.ts";
import type { CaseInput } from "./replay.ts";
import { type EdgeResult, recordEdge, replayEdge } from "./edge.ts";
import { type CutoverInput, switchSlice, TARGETS, type Target } from "./cutover.ts";
import { isTransformId, makeTransformId, newestTransform, readPlan, readStatus, sha256, type Side, TransformLog } from "./record.ts";
import { type Deps, type RunOptions, runTransform, checkSlice, statusText } from "./run.ts";
import { inventoryText, takeInventory } from "./inventory.ts";
import { retireCommand } from "./retire.ts";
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
  loki modernize edge record --old <address> --port N             a service in any language: keep what it answers, through 127.0.0.1:N, until Ctrl-C. A GET is asked twice: a field
                                                                 the old service changes by itself, a time or an id, is then named and not compared
  loki modernize edge replay --new <address> [--header "Name: value"]
                                                                 really send the recorded requests, POST too, to the new service and show what differs; use a test address.
                                                                 --header goes with every request, for a sign-in, and is kept nowhere; give it more than once for more
  loki modernize edge show                                       the recording of this folder and its last replay
  loki modernize region check --stand-in DIR                     does the region runner keep its contract
  loki modernize region compare --cases FILE --stand-in DIR [--commit SHA [--repo DIR]] [--json]
                                                                 compare recorded cases on the old and new code of a test region; exit 0 only when equal.
                                                                 Only a stand-in exists: files in DIR (region.json, old.jsonl, new.jsonl), no real region is called.
                                                                 With --commit, region.json must name that commit as "commit".
                                                                 --commit, a full commit of --repo (default: this folder): also run each wrong version in
                                                                 DIR/planted/<name>.jsonl, keep the proof for that commit, and exit 0 only when equal and each is caught
  loki modernize retire plan <plan.json>                         a plan to retire a system: the users to move, the data kept and removed. Nothing is torn down or deleted
  loki modernize retire users --new FILE [--old FILE] [--id <id>]    count the planned users against lists exported from the new and old system
  loki modernize retire cost before|after --source FILE [--id <id>]  record one reading of the cost, from a file
  loki modernize retire status [--id <id>] [--json]

<target> is what the new code should be, in your words: "python3", "a Go service", "TypeScript on Node 22".
Targets of a cut-over: ${TARGETS.join(", ")}. Each one needs its own yes. --deploy-target: which target of .loki/policies.json, when it lists several. status, prove, cutover and rollback run in the repository's folder.
Guide: docs/v10/GUIDE-MODERNIZE.md
`;

const REMOVED: Readonly<Record<string, string>> = {
  "--workers": "slices are built one after another on one branch, so each commit that is deployed has its own receipt",
  "--remote": "it was read and never used. Loki's workers take whole runs: loki queue work",
};
const VALUES = new Set(["--to", "--budget", "--provider", "--resume", "--cases", "--id", "--from", "--target", "--yes", "--health-url", "--health-match", "--env-file", "--deploy-target", "--repo", "--ref", "--unit", "--mid", "--old", "--new", "--port", "--header", "--stand-in", "--source", "--commit"]);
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
      out.values[a] = a === "--header" && out.values[a] !== undefined ? `${out.values[a]}\n${v}` : v;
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

/** An http or https address without a name or password in it, or null. */
function address(given: string | undefined): string | null {
  try {
    const u = new URL(given ?? "");
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

interface Edge { old?: string; next?: string; id?: string; at?: string; result?: EdgeResult }

/** modernize edge record | replay | show. The recording is this folder's, under the transform data folder; only counts and one line go to a Hub. */
async function edge(args: readonly string[]): Promise<number> {
  const p = parse(args);
  if (typeof p === "string") return fail(`${p}\n${USAGE}`);
  const [word, extra] = p.words;
  if (extra !== undefined) return fail(`unexpected: ${extra}\n${USAGE}`);
  const dir = join(process.env["LOKI_DATA_DIR"] || join(homedir(), ".loki"), "transform", "edge", sha256(process.cwd()).slice(0, 16));
  const cases = join(dir, "cases.jsonl");
  const kept = join(dir, "edge.json");
  const was: Edge = existsSync(kept) ? (JSON.parse(readFileSync(kept, "utf8")) as Edge) : {};
  const keep = (next: Edge): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(kept, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  };
  const counted = (r: EdgeResult): string => `${r.same} of ${r.cases} answers the same${r.first_diff ? `\nFirst difference: ${r.first_diff}` : ""}${r.varied?.length ? `\nNot compared, because the old service changes them by itself. Look at these yourself:\n${r.varied.map((f) => `  ${f}`).join("\n")}` : ""}\n`;
  if (word === "show") {
    if (!was.old) return fail("nothing is recorded from this folder; start with: loki modernize edge record --old <address> --port N", 1);
    process.stdout.write(`Recorded from ${was.old} in ${cases}\n${was.result ? `Replayed on ${was.next} at ${was.at}: ${counted(was.result)}` : "Not replayed yet.\n"}`);
    return 0;
  }
  if (word === "record") {
    const old = address(p.values["--old"]);
    const port = Number(p.values["--port"]);
    if (old === null) return fail("edge record: --old must be an http or https address");
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail("edge record: --port must be a port number");
    // A recording of another service starts again: two services' answers are never replayed as one.
    if (was.old !== undefined && was.old !== old) rmSync(cases, { force: true });
    keep({ old });
    const stop = new AbortController();
    const end = (): void => stop.abort();
    process.once("SIGINT", end);
    process.once("SIGTERM", end);
    process.stdout.write(`Send requests to http://127.0.0.1:${port}; each is passed to ${old} and recorded. Ctrl-C ends.\n`);
    const n = await recordEdge({ old, port, out: cases, signal: stop.signal });
    process.stdout.write(`${n} exchange(s) recorded in ${cases}\n`);
    return 0;
  }
  if (word !== "replay") return fail(`edge: record, replay or show\n${USAGE}`);
  const next = address(p.values["--new"]);
  if (next === null) return fail("edge replay: --new must be an http or https address");
  const headers: Record<string, string> = {};
  for (const line of (p.values["--header"] ?? "").split("\n").filter(Boolean)) {
    const m = /^([\w-]+):\s*(.+)$/.exec(line);
    if (!m) return fail('edge replay: --header must be "Name: value"'); // the value is not repeated: it can be a secret
    headers[m[1]!.toLowerCase()] = m[2]!;
  }
  if (!was.old || !existsSync(cases)) return fail("edge replay: nothing is recorded from this folder", 1);
  const result = await replayEdge({ cases, next, headers });
  if (result.cases === 0) return fail("edge replay: the recording holds no exchange", 1);
  const id = makeTransformId();
  keep({ old: was.old, next, id, at: new Date().toISOString(), result });
  process.stdout.write(counted(result));
  const url = namedHub(process.env);
  if (url !== null) {
    const repo = p.values["--repo"] ?? originSlug(process.cwd());
    if (!repo) process.stderr.write("Not sent to the Hub: this folder has no origin; name it with --repo owner/name\n");
    else {
      // Counts only: the recorded and new bodies stay on this machine.
      const { varied, ...counts } = result;
      const first_diff = result.first_diff?.replace(/: body .*$/s, ": the answer body differs") ?? (varied.length ? `None in what was compared; ${varied.length} field(s) the old service changes by itself were not` : null);
      const sent = await fetch(`${url}/v1/edge`, {
        method: "PUT",
        headers: { ...hubHeaders(process.env, url), "content-type": "application/json" },
        body: JSON.stringify({ repo, id, ...counts, first_diff, old_address: was.old, new_address: next }),
      }).catch(() => null);
      if (!sent?.ok) process.stderr.write(`Not sent to the Hub: ${sent ? `it answered ${sent.status}${connectAgain(process.env, url, sent.status)}` : `nothing answers at ${url}`}\n`);
    }
  }
  return result.differ === 0 ? 0 : 1;
}

/** modernize region check | compare. Only the stand-in runner exists, and each answer says so. */
async function region(args: readonly string[]): Promise<number> {
  const p = parse(args);
  if (typeof p === "string") return fail(`${p}\n${USAGE}`);
  const [word, extra] = p.words;
  if (word !== "check" && word !== "compare") return fail(`region: check or compare\n${USAGE}`);
  if (extra !== undefined) return fail(`unexpected: ${extra}\n${USAGE}`);
  const takes = word === "check" ? ["--stand-in"] : ["--stand-in", "--cases", "--json", "--commit", "--repo"];
  const other = [...Object.keys(p.values), ...p.on].filter((f) => !takes.includes(f));
  if (other.length > 0) return fail(`region ${word}: ${other.join(", ")} is not used here`);
  const dir = p.values["--stand-in"];
  if (dir === undefined) return fail(`region ${word}: missing --stand-in DIR; there is no runner for a real region`);
  const file = p.values["--cases"];
  if (word === "compare" && file === undefined) return fail("region compare: missing --cases FILE");
  const commit = p.values["--commit"];
  if (commit === undefined && p.values["--repo"] !== undefined) return fail("region compare: --repo is used only with --commit");
  const repo = resolve(p.values["--repo"] ?? process.cwd());
  // The full id only: a short name, a branch or a tag can come to mean another commit.
  if (commit !== undefined && commitOf(repo, commit) !== commit) return fail(`region compare: --commit must be the full id of a commit in ${repo}`, 1);
  const runner = standInRegion(resolve(dir));
  const note = "Ran on a stand-in: no real region was called.";
  if (word === "check") {
    const faults = await regionConformance(runner);
    process.stdout.write(`${faults.length ? faults.join("\n") : "The runner keeps the contract."}\n${note}\n`);
    return faults.length ? 1 : 0;
  }
  const cases = caseLines<CaseInput>(resolve(file!));
  if (commit !== undefined) {
    const proof = await regionProof(runner, cases, commit);
    const kept = join(recordDir(repoId(repo)), "region");
    mkdirSync(kept, { recursive: true, mode: 0o700 });
    writeAtomic(join(kept, `${commit}.json`), `${JSON.stringify(proof, null, 2)}\n`);
    const caught = proof.planted.filter((x) => x.caught === true).length;
    if (p.on.has("--json")) process.stdout.write(`${JSON.stringify(proof, null, 2)}\n`);
    else process.stdout.write(`${proof.unchanged ? `Behaviour unchanged in ${proof.region}: ${proof.comparison.compared} compared, ${caught} of ${proof.planted.length} planted versions caught` : `Not shown unchanged\n${proof.reasons.map((x) => `  ${x}`).join("\n")}`}\n${note}\n`);
    return proof.unchanged ? 0 : 1;
  }
  const r = await compareInRegion(runner, cases);
  if (p.on.has("--json")) process.stdout.write(`${JSON.stringify({ stand_in: runner.stand_in, ...r }, null, 2)}\n`);
  else process.stdout.write(`${r.equal ? "Equal" : "Not equal"} in ${r.region}: ${r.compared} compared, ${r.differ.length} differ, ${r.not_run.length} not run\n${r.reasons.map((x) => `  ${x}\n`).join("")}${note}\n`);
  return r.equal ? 0 : 1;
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
  if (args[0] === "edge") return edge(args.slice(1));
  if (args[0] === "region") return region(args.slice(1));
  if (args[0] === "retire") {
    const r = parse(args.slice(1));
    return typeof r === "string" ? fail(`${r}\n${USAGE}`) : retireCommand(process.cwd(), r.words, r.values, r.on);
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
