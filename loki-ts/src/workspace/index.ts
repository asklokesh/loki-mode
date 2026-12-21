// `loki workspace ...` and the workspace half of `loki start --workspace`. The runner is run.ts; this file is the command surface:
//   loki workspace list | show <name> | infer <name> | affected <name> [--json] <goal> | run <name> <issue-ref | task text> | status [<run-id>]
// On by default; LOKI_WORKSPACES=0 turns it off. Ported from main() and the printers in autonomy/lib/workspace.py.

import { compose, goalTerms, inferEdges, localRoots, orderRepos, selectAffected } from "./select.ts";
import type { RepoEntry } from "./config.ts";
import { loadWorkspaces } from "./config.ts";
import type { Workspaces } from "./config.ts";
import { runWorkspace, status } from "./run.ts";
import type { RunResult } from "./run.ts";

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
const USAGE = "Usage: loki workspace list | show <name> | infer <name> | affected <name> [--json] <goal> | run <name> <owner/repo#N | task text> | status [<run-id>]";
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

/** Prints which repos a goal touches and the run order. Print-only: no model call, no files. */
export async function affected(name: string, workspaces: Workspaces, goal: string, asJson = false, out: (s: string) => void = say): Promise<number> {
  const ws = workspaces[name];
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  const sel = await selectAffected(ws, goal, out);
  let order: string[], note: string | null;
  try { const c = compose(ws, sel); note = c.note; order = orderRepos({ repos: c.repos }).map((e) => e.repo); }
  catch (e) { out(`workspace: ${name}: ${(e as Error).message}`); return 2; }
  if (asJson) { out(JSON.stringify(Object.fromEntries(Object.entries({ ...sel, order, note }).sort((a, b) => (a[0] < b[0] ? -1 : 1))), null, 2)); return 0; }
  out(`workspace ${name}: affected by "${goal}" (terms: ${sel.terms.join(", ") || "none"})`);
  for (const e of ws.repos ?? []) {
    const r = e.repo;
    out(sel.selected.includes(r) ? `${r.padEnd(30)} selected  ${sel.evidence[r] ?? ""}` : `${r.padEnd(30)} not selected (${sel.not_selected[r] ?? "no match"})`);
  }
  if (sel.fallback) out(`workspace: ${sel.fallback}`);
  if (note) out(`workspace: ${note}`);
  out(`order: ${order.join(" -> ")}`);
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
  if (cmd === "affected" && rest.length >= 2) {
    const words = rest.slice(1).filter((a) => a !== "--json");
    if (words.length) return affected(rest[0]!, workspaces, words.join(" "), rest.slice(1).includes("--json"));
  }
  if (cmd === "run" && rest.length >= 2) return (await runWorkspace(rest[0]!, rest.slice(1).join(" "), workspaces)).rc;
  say(USAGE.replace("<owner/repo#N | task text>", "<issue-ref>"));
  return 2;
}

/** `loki start --workspace NAME <brief>`: the same runner, reached from the primary command. */
export async function runWorkspaceStart(name: string, brief: string): Promise<RunResult> {
  if (process.env["LOKI_WORKSPACES"] === "0") { say("loki workspace is disabled (LOKI_WORKSPACES=0). Unset it to use workspaces."); return { rc: 2, evidencePath: null, worktrees: {}, ordered: [], runDir: null }; }
  const l = loadWorkspaces();
  if (l.errors.length) { for (const e of l.errors) say(`workspace: config error: ${e}`); return { rc: 2, evidencePath: null, worktrees: {}, ordered: [], runDir: null }; }
  return runWorkspace(name, brief, l.workspaces);
}

export { goalTerms };
