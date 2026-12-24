// `loki workspace ...` and the workspace half of `loki start --workspace`. A run is one goal (plan/driver.ts startProgram); this file is the command surface:
//   loki workspace list | show <name> | infer <name> | run <name> <issue-ref | task text> | status [<run-id>]
// Which repositories a change touches is `loki wide`, which asks the knowledge layer.
// On by default; LOKI_WORKSPACES=0 turns it off. Ported from main() and the printers in autonomy/lib/workspace.py.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { oneLine, workspaceOf } from "../plan/orders.ts";
import { readProgram } from "../plan/record.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { cmdSilenceS } from "../engine10/types.ts";
import { maskForModel } from "../util/redact.ts";
import { resolveCap } from "../e10ext/budget_cap.ts";
import { goalTerms, inferEdges, localRoots, orderRepos, REF_RE } from "./select.ts";
import type { RepoEntry } from "./config.ts";
import { loadWorkspaces } from "./config.ts";
import type { Workspaces } from "./config.ts";

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
const USAGE = "Usage: loki workspace list | show <name> | infer <name> | run <name> <owner/repo#N | task text> | status [<run-id>]";
const known = (workspaces: Workspaces): string => Object.keys(workspaces).sort().join(", ") || "none";
const unknown = (name: string, workspaces: Workspaces): void => say(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`);

export function show(name: string, workspaces: Workspaces, out: (s: string) => void = say): number {
  const ws = workspaces[name];
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  out(`${name} (concurrency ${ws.concurrency || 2})`);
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

export interface RunResult { rc: number; evidencePath: string | null; worktrees: Record<string, string>; ordered: string[]; runDir: string | null }
const failed = (rc: number): RunResult => ({ rc, evidencePath: null, worktrees: {}, ordered: [], runDir: null });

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
  const roots = localRoots(ordered);
  const top = safeGitSpawn(process.cwd(), ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const here = top.status === 0 ? resolve(top.stdout.trim()) : "";
  const home = here && workspaceOf(here)?.name === name ? here : ordered.map((e) => roots[e.repo]).find((d) => d && existsSync(join(d, ".git")));
  if (!home) { say(`workspace: no repository of '${name}' has a checkout on this machine; clone one and run again`); return failed(2); }
  const seen = workspaceOf(home);
  if (seen?.name !== name) { say(`workspace ${name}: the loki.yaml in ${home} does not name it for that checkout, so a goal there would not reach the other repositories; add the workspaces block to it`); return failed(2); }
  const integ = ws.integration;
  if (integ?.timeout_s !== undefined) say(`workspace ${name}: integration.timeout_s is not applied to a goal; the check is stopped only when it prints nothing for ${cmdSilenceS()}s`);
  if (integ?.per_stage) say(`workspace ${name}: integration.per_stage is not used; the check runs once, on the final trees`);
  const cap = resolveCap(null, home); // the limit a person set for their runs holds for this goal too
  if ("error" in cap) { say(`workspace: ${cap.error}`); return failed(2); }
  const g = goalOf(brief);
  if ("why" in g) { say(`workspace: ${brief} could not be read (${g.why})`); return failed(2); }
  say(`workspace ${name}: working from ${home}`);
  const { startProgram } = await import("../plan/driver.ts");
  const rc = await startProgram({ repoDir: home, goal: g.goal, explicit: true, noPr: false, capUsd: cap.usd, provider: process.env["LOKI_PROVIDER"] || "claude" });
  const p = readProgram(home, g.goal);
  if (!p) return failed(rc);
  const valueOf = (nm: string): string => (nm === "." ? seen.home : ordered.find((e) => e.repo !== seen.home && e.repo.split("/").pop() === nm)?.repo ?? nm);
  const trees: [string, string | undefined][] = [[".", p.rec.integration?.worktree], ...Object.entries(p.rec.repos ?? {}).map(([nm, r]): [string, string | undefined] => [nm, r.integration?.worktree])];
  const worktrees = Object.fromEntries(trees.flatMap(([nm, d]) => (d && existsSync(d) ? [[valueOf(nm), d]] : [])));
  const receipt = p.rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => x.closing && x.result?.receipt).at(-1)?.result?.receipt;
  return { rc, evidencePath: receipt ? resolve(home, receipt) : null, worktrees, ordered: ordered.map((e) => e.repo), runDir: dirname(p.path) };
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

export { goalTerms };
