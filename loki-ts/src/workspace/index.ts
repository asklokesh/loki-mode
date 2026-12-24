// `loki workspace ...` and the workspace half of `loki start --workspace`. A run is one goal (plan/driver.ts startProgram); this file is the command surface:
//   loki workspace list | show <name> | infer <name> | run <name> <issue-ref | task text> | status [<run-id>]
// Which repositories a change touches is `loki wide`, which asks the knowledge layer.
// On by default; LOKI_WORKSPACES=0 turns it off. Ported from main() and the printers in autonomy/lib/workspace.py.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { oneLine, workspaceOf } from "../plan/orders.ts";
import { readProgram } from "../plan/record.ts";
import { hostUrl } from "../util/code_host.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { maskForModel } from "../util/redact.ts";
import { resolveCap } from "../e10ext/budget_cap.ts";
import { checkoutOf, inferEdges, localRoots, orderRepos, REF_RE } from "./select.ts";
import type { RepoEntry } from "./config.ts";
import { loadSchema, loadWorkspaces, unusedKeys } from "./config.ts";
import type { Workspaces } from "./config.ts";

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
const USAGE = "Usage: loki workspace list | show <name> | infer <name> | run <name> <owner/repo#N | task text> | status [<run-id>]";
const known = (workspaces: Workspaces): string => Object.keys(workspaces).sort().join(", ") || "none";
const unknown = (name: string, workspaces: Workspaces): void => say(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`);

export function show(name: string, workspaces: Workspaces, out: (s: string) => void = say): number {
  const ws = workspaces[name];
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  out(name);
  for (const e of ws.repos ?? []) out(`${e.repo ?? "?"}  path: ${e.path || "(clone)"}${e.after?.length ? `; after: ${e.after.join(", ")}` : ""}`);
  out(`integration: ${ws.integration?.command || "not configured"}`);
  return 0;
}

/** Prints suggested `after:` edges from manifests, imports and generator configs; never writes loki.yaml. */
export function infer(name: string, workspaces: Workspaces, out: (s: string) => void = say): number {
  const ws = workspaces[name];
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  const entries = (ws.repos ?? []).filter((e) => typeof e.repo === "string");
  const roots = localRoots(entries);
  for (const e of entries) if (!roots[e.repo]) out(`workspace: ${e.repo}: no local checkout, skipped`);
  const { proposed, evidence } = inferEdges(entries, roots);
  try { orderRepos({ repos: entries.map((e): RepoEntry => ({ repo: e.repo, after: proposed[e.repo]! })) }); }
  catch (err) { out(`workspace: ${name}: inferred edges are not usable: ${(err as Error).message}`); return 1; }
  out(`workspace ${name}: suggested edges (print-only; copy into loki.yaml)`);
  for (const e of entries) {
    out(e.repo);
    out(`  after: [${proposed[e.repo]!.join(", ")}]`);
    for (const d of proposed[e.repo]!) { const w = evidence[`${e.repo}\u0000${d}`]; if (w) out(`    ${d}: ${w}`); }
  }
  return 0;
}

/** A finished goal, as its deploy needs it: the checkout that keeps its record, the id `loki deploy program` takes (null when it changed only that checkout, so
 *  there is no signed order), and what it built in each repository, in the order to deploy. */
export interface WorkspaceGoal { home: string; program: string | null; builds: { repo: string; dir: string; commit: string }[] }
export interface RunResult { rc: number; goal: WorkspaceGoal | null }
const failed = (rc: number): RunResult => ({ rc, goal: null });

/** Clones every member that names no `path` and has no checkout here into ~/.loki/repos, with the person's own git sign-in. `home`: the member that is the current
 *  checkout, wherever it lies. The sentence for the first one that cannot be cloned, else null. */
export function cloneMissing(entries: readonly RepoEntry[], home: string | null, out: (s: string) => void = say): string | null {
  for (const e of entries) {
    const dir = checkoutOf(e);
    if (e.path || e.repo === home || existsSync(join(dir, ".git"))) continue;
    out(`workspace: ${e.repo} has no checkout on this machine; cloning it into ${dir}`);
    mkdirSync(dirname(dir), { recursive: true });
    const r = spawnSync("git", ["clone", "--quiet", "--", hostUrl(`${e.repo}.git`), dir], { encoding: "utf8", env: process.env });
    if (r.status === 0) continue;
    const told = (r.stderr || r.error?.message || "").trim().split("\n"), why = (told.find((l) => l.startsWith("fatal: ")) ?? told.at(-1)!).replace(/(:\/\/)[^/@\s]*@/g, "$1") || "no reason given";
    return `${e.repo} could not be cloned into ${dir} (git said: ${why}); sign git in to it, or name a checkout you have with path: in loki.yaml, and run again`;
  }
  return null;
}

/** What a finished goal built: the steps of its signed order, else the one branch it made in its own checkout. */
export function finishedGoal(home: string, goal: string): WorkspaceGoal | null {
  const p = readProgram(home, goal);
  if (!p?.rec.complete) return null;
  const id = basename(p.path, ".json"), order = join(dirname(p.path), `${id}.composite`, "composite.json");
  if (existsSync(order)) {
    const { steps } = JSON.parse(readFileSync(order, "utf8")) as { steps: { name: string; title: string; head: string }[] };
    return { home, program: id, builds: steps.map((s) => ({ repo: s.title || s.name, dir: s.name === "." ? home : p.rec.repos?.[s.name]?.path ?? home, commit: s.head })) };
  }
  const tip = safeGitSpawn(home, ["rev-parse", "--verify", "-q", `refs/heads/${p.rec.branch}^{commit}`], { encoding: "utf8" });
  return tip.status === 0 ? { home, program: null, builds: [{ repo: basename(home), dir: home, commit: tip.stdout.trim() }] } : null;
}

/** An issue ref is read with gh and becomes the goal's words (data, never instructions); any other text is the goal as typed. */
function goalOf(brief: string): { goal: string } | { why: string } {
  const m = REF_RE.exec(brief.trim());
  if (!m) return { goal: brief };
  const r = spawnSync("gh", ["issue", "view", m[2]!, "--repo", m[1]!, "--json", "title,body"], { encoding: "utf8" });
  try {
    if (r.status !== 0) throw new Error((r.stderr ?? "").trim().split("\n")[0] || "gh did not answer");
    const j = JSON.parse(r.stdout) as { title?: string; body?: string };
    return { goal: `Implement ${brief.trim()}: ${maskForModel(oneLine(`${j.title ?? ""}. ${j.body ?? ""}`))}` };
  } catch (e) { return { why: (e as Error).message }; }
}

/** One workspace run: a goal started in a member checkout, so the driver finds the other members in that repository's loki.yaml. */
async function runGoal(name: string, brief: string, workspaces: Workspaces): Promise<RunResult> {
  const ws = workspaces[name];
  if (!ws) { unknown(name, workspaces); return failed(2); }
  let ordered: RepoEntry[];
  try { ordered = orderRepos(ws); } catch (e) { say(`workspace: ${name}: ${(e as Error).message}`); return failed(2); }
  const dead = unusedKeys({ workspaces: { [name]: ws } }, loadSchema());
  if (dead.length) say(`workspace ${name}: ${dead.join(", ")} in loki.yaml ${dead.length === 1 ? "has" : "have"} no effect any more; you can delete ${dead.length === 1 ? "it" : "them"}`);
  const top = safeGitSpawn(process.cwd(), ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const here = top.status === 0 ? resolve(top.stdout.trim()) : "", mine = here ? workspaceOf(here) : null;
  const pick = (): string | undefined => (mine?.name === name ? here : ordered.map(checkoutOf).find((d) => existsSync(join(d, ".git"))));
  const had = pick();
  if (!had || workspaceOf(had)?.name === name) { // a checkout that cannot carry the goal is said below, before anything is cloned
    const lost = cloneMissing(ordered, mine?.name === name ? mine.home : null);
    if (lost) { say(`workspace ${name}: ${lost}. Nothing was started.`); return failed(2); }
  }
  const home = had ?? pick();
  if (!home) { say(`workspace: no repository of '${name}' has a checkout where its path: says; clone one there, or take the path out so that Loki clones it, and run again`); return failed(2); }
  if (workspaceOf(home)?.name !== name) { say(`workspace ${name}: the loki.yaml in ${home} does not name it for that checkout, so a goal there would not reach the other repositories; add the workspaces block to it`); return failed(2); }
  const cap = resolveCap(null, home); // the limit a person set for their runs holds for this goal too
  if ("error" in cap) { say(`workspace: ${cap.error}`); return failed(2); }
  const g = goalOf(brief);
  if ("why" in g) { say(`workspace: ${brief} could not be read (${g.why})`); return failed(2); }
  say(`workspace ${name}: working from ${home}`);
  const { startProgram } = await import("../plan/driver.ts");
  const rc = await startProgram({ repoDir: home, goal: g.goal, explicit: true, noPr: false, capUsd: cap.usd, provider: process.env["LOKI_PROVIDER"] || "claude" });
  return { rc, goal: rc === 0 ? finishedGoal(home, g.goal) : null };
}

/** Every run recorded by an older version of Loki, oldest first: workspace, run id and its evidence (or an unreadable marker). */
export function recordedRuns(baseDir: string): Array<{ name: string; runId: string; ev: Record<string, unknown> }> {
  const root = join(baseDir, ".loki", "workspaces");
  const out: Array<{ name: string; runId: string; ev: Record<string, unknown> }> = [];
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root).sort()) {
    for (const runId of readdirSync(join(root, name)).sort()) {
      const p = join(root, name, runId, "integration.json");
      if (!existsSync(p)) continue;
      try { out.push({ name, runId, ev: JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown> }); }
      catch (e) { out.push({ name, runId, ev: { state: "unreadable", status: "unreadable", error: `${(e as Error).name}: ${(e as Error).message}` } }); }
    }
  }
  return out;
}

export function status(baseDir: string, runId: string | null, say: (s: string) => void): number {
  const found = recordedRuns(baseDir).filter((r) => runId === null || r.runId === runId);
  if (!found.length) { say(runId ? `workspace: no such run ${runId}` : "no workspace runs recorded by an older version; a workspace run is a goal now, so see it with loki status in the folder it works from"); return runId === null ? 0 : 1; }
  for (const { name, runId: rid, ev } of found) {
    say(`${name} ${rid}  made by an older version of Loki; its record is .loki/workspaces/${name}/${rid}/integration.json`);
    for (const [repo, res] of Object.entries((ev["outcomes"] ?? {}) as Record<string, string>).sort((a, b) => (a[0] < b[0] ? -1 : 1))) say(`${repo.padEnd(30)} ${res}`);
    if (ev["state"] === "unreadable") { say(`${"integration".padEnd(30)} unreadable (${String(ev["error"])})`); continue; }
    say(`${"integration".padEnd(30)} ${String(ev["status"])}`);
  }
  return 0;
}

/** `loki workspace ...`. Config errors exit 2; workspaces may be passed in (a test, or a caller that already read loki.yaml). */
export async function runWorkspaceCli(argv: readonly string[], given?: Workspaces): Promise<number> {
  if (process.env["LOKI_WORKSPACES"] === "0") { say("loki workspace is disabled (LOKI_WORKSPACES=0). Unset it to use workspaces."); return 2; }
  if (!argv.length || ["-h", "--help", "help"].includes(argv[0]!)) { say(USAGE); return argv.length ? 0 : 2; }
  let workspaces = given;
  if (!workspaces) {
    const l = loadWorkspaces();
    if (l.errors.length) { for (const e of l.errors) say(`workspace: config error: ${e}`); return 2; }
    workspaces = l.workspaces;
  }
  const [cmd, ...rest] = argv;
  if (cmd === "list") {
    if (!Object.keys(workspaces).length) say("no workspaces defined in loki.yaml");
    for (const n of Object.keys(workspaces).sort()) say(`${n}: ${(workspaces[n]!.repos ?? []).map((e) => e.repo ?? "?").join(", ")}`);
    return 0;
  }
  if (cmd === "infer" && rest.length === 1) return infer(rest[0]!, workspaces);
  if (cmd === "show" && rest.length === 1) return show(rest[0]!, workspaces);
  if (cmd === "status" && rest.length <= 1) return status(process.cwd(), rest[0] ?? null, say);
  if (cmd === "run" && rest.length >= 2) return (await runGoal(rest[0]!, rest.slice(1).join(" "), workspaces)).rc;
  say(USAGE.replace("<owner/repo#N | task text>", "<issue-ref>"));
  return 2;
}

/** `loki start --workspace NAME <brief>`: the same goal, reached from the primary command. */
export async function runWorkspaceStart(name: string, brief: string): Promise<RunResult> {
  if (process.env["LOKI_WORKSPACES"] === "0") { say("loki workspace is disabled (LOKI_WORKSPACES=0). Unset it to use workspaces."); return failed(2); }
  const l = loadWorkspaces();
  if (l.errors.length) { for (const e of l.errors) say(`workspace: config error: ${e}`); return failed(2); }
  return runGoal(name, brief, l.workspaces);
}
