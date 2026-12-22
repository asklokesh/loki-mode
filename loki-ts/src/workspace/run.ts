// Workspaces: one issue across several repos. Each repo gets its own worktree and its own engine run; repos with no pending `after` run in
// parallel up to the concurrency; a failing repo does not stop the others (its dependents are SKIPPED); after every repo has finished the
// integration command runs once and its evidence lands in .loki/workspaces/<name>/<run-id>/integration.json, which a signed composite binds.
// Ported from autonomy/lib/workspace.py (run_workspace and what it calls). Exit: 0 all ok and integration not failed; 3 when the only non-ok
// outcomes are budget stops; 1 otherwise; 2 usage or config.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import type { RepoEntry, Workspace, Workspaces } from "./config.ts";
import { postComments, findPrs } from "./comment.ts";
import type { Evidence, PrLink } from "./comment.ts";
import { compose, layersOf, localRoots, orderRepos, REF_RE, selectAffected, slugOf } from "./select.ts";
import type { Selection } from "./select.ts";

export const BUDGET_EXIT = 3;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** JSON with sorted keys and two-space indent, as the evidence files have always been written. */
export function stableJson(v: unknown): string {
  const sort = (x: unknown): unknown => (Array.isArray(x) ? x.map(sort) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x);
  return JSON.stringify(sort(v), null, 2);
}
function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

const git = (cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync("git", args, { cwd, env: process.env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const lastLine = (s: string, dflt: string): string => s.trim().split("\n").filter(Boolean).pop() ?? dflt;

/** The local checkout for a repo entry: its `path`, else a clone in ~/.loki/repos/<slug>. */
export function sourceCheckout(entry: RepoEntry): string {
  if (entry.path) return resolve(entry.path.startsWith("~/") ? join(homedir(), entry.path.slice(2)) : entry.path);
  const dest = join(homedir(), ".loki", "repos", slugOf(entry.repo));
  if (!existsSync(join(dest, ".git"))) {
    mkdirSync(dirname(dest), { recursive: true });
    const r = git(process.cwd(), ["clone", `https://github.com/${entry.repo}.git`, dest]);
    if (r.status !== 0) throw new Error(`clone failed: ${lastLine(r.stderr, "git error")}`);
  }
  return dest;
}

/** A worktree on `branch` from a clean start point (never the checkout's uncommitted edits), through the shared worktree_prep.py. */
export function prepareWorktree(source: string, dest: string, branch: string, setup?: string): string {
  const prep = join(REPO_ROOT, "autonomy", "lib", "worktree_prep.py");
  const py = spawnSync("python3", ["-I", "-c", "import sys; sys.exit(0)"], { encoding: "utf8" });
  if (!py.error && py.status === 0 && existsSync(prep)) {
    const r = spawnSync("python3", [prep, source, dest, branch, ...(setup ? ["--setup", setup] : [])], { encoding: "utf8", env: process.env });
    if (r.stderr) process.stderr.write(r.stderr);
    try {
      const j = JSON.parse(r.stdout || "{}") as { path?: string; error?: string };
      if (r.status === 0 && j.path) return j.path;
      throw new Error(j.error ?? "worktree preparation failed");
    } catch (e) { if (e instanceof SyntaxError) throw new Error("worktree preparation failed"); throw e; }
  }
  mkdirSync(dirname(dest), { recursive: true });
  const r = git(source, ["worktree", "add", "-B", branch, dest, "HEAD"]);
  if (r.status !== 0) throw new Error(`worktree: ${lastLine(r.stderr, "git error")}`);
  if (setup) {
    const s = spawnSync(setup, { shell: true, cwd: dest, encoding: "utf8" });
    if (s.status !== 0) throw new Error(`setup failed: ${lastLine(s.stderr ?? "", "no output")}`);
  }
  return dest;
}

/** Per-repo task text from run_dir/plan.json. Any problem gives an empty plan and the reason. */
export function loadPlan(runDir: string, repos: Set<string>): { plan: Record<string, string>; reason: string | null } {
  const path = join(runDir, "plan.json");
  let plan: unknown;
  try { plan = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    return { plan: {}, reason: (e as NodeJS.ErrnoException).code === "ENOENT" ? "plan.json was not written" : `plan.json unreadable (${(e as Error).name})` };
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan) || !Object.keys(plan).length) return { plan: {}, reason: "plan.json is not a non-empty object" };
  const p = plan as Record<string, unknown>;
  const unknown = Object.keys(p).filter((k) => !repos.has(k)).sort();
  if (unknown.length) return { plan: {}, reason: `plan.json names repos outside the workspace: ${unknown.join(", ")}` };
  const empty = Object.keys(p).filter((k) => typeof p[k] !== "string" || !(p[k] as string).trim()).sort();
  if (empty.length) return { plan: {}, reason: `plan.json has empty task text for: ${empty.join(", ")}` };
  return { plan: p as Record<string, string>, reason: null };
}

function requestPlan(ordered: RepoEntry[], ref: string, runDir: string, launcher: string, env: NodeJS.ProcessEnv): { plan: Record<string, string>; reason: string | null } {
  const repos = ordered.map((e) => e.repo);
  const out = join(runDir, "plan.json");
  const prompt = `Plan the change described by ${ref} across the repos ${repos.join(", ")}. Write JSON to ${out} mapping each repo that needs work to its own task text. Do not edit any repo.`;
  const t = Number.parseInt(process.env["LOKI_WORKSPACE_PLAN_TIMEOUT"] ?? "", 10);
  const r = spawnSync(launcher, [prompt], { cwd: runDir, env: { ...env, LOKI_E10_TASK_TEXT: prompt, LOKI_WORKSPACE_PLAN_OUT: out }, stdio: "ignore", timeout: (Number.isFinite(t) && t > 0 ? t : 600) * 1000 });
  if (r.error) return { plan: {}, reason: `plan call failed (${(r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "TimeoutExpired" : r.error.name})` };
  return loadPlan(runDir, new Set(repos));
}

/** The launcher argument and extra env for a repo: its planned task, else the issue ref when it lives here, else task text. */
export function taskFor(entry: RepoEntry, ref: string, siblings: string[], plan?: Record<string, string>): { arg: string; extra: Record<string, string> } {
  const sib = siblings.join(", ") || "none";
  if (plan && plan[entry.repo]) {
    const text = `${plan[entry.repo]!.trim()}\n\nPart of: ${ref}. Sibling worktrees (read-only context, do not edit): ${sib}`;
    return { arg: text, extra: { LOKI_E10_TASK_TEXT: text } };
  }
  const m = REF_RE.exec(ref);
  if (m && m[1] === entry.repo) return { arg: ref, extra: {} };
  const text = `Implement the change described by ${ref} for the repo ${entry.repo}. Sibling worktrees (read-only context, do not edit): ${sib}`;
  return { arg: text, extra: { LOKI_E10_TASK_TEXT: text } };
}

const headsOf = (worktrees: Record<string, string>): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  for (const [repo, wt] of Object.entries(worktrees)) { const r = git(wt, ["rev-parse", "HEAD"]); out[repo] = r.status === 0 ? r.stdout.trim() : null; }
  return out;
};

/** Runs the integration command once and returns the evidence. extraDirs: unchanged checkouts exported read-only for repos that did not run. */
export async function runIntegration(ws: Workspace, runDir: string, worktrees: Record<string, string>, heads: Record<string, string | null>, extraDirs: Record<string, string> = {}): Promise<Evidence> {
  const integ = ws.integration ?? {};
  const ev: Evidence = { heads, exit_code: null, log_sha256: null, status: "not_configured" };
  if (!integ.command) return ev;
  const timeout = integ.timeout_s ?? 900;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [repo, wt] of [...Object.entries(extraDirs), ...Object.entries(worktrees)]) env[`LOKI_WS_DIR_${repo.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`] = wt;
  const logPath = join(runDir, "integration.log");
  const fd = openSync(logPath, "w");
  let rc: number;
  try {
    const p = spawn(integ.command, { shell: true, cwd: runDir, env, stdio: ["ignore", fd, fd], detached: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-p.pid!, "SIGKILL"); } catch { /* gone */ } }, timeout * 1000);
    const code = await new Promise<number>((res) => { p.on("error", () => res(127)); p.on("close", (c, sig) => res(c ?? (sig ? 128 : 1))); });
    clearTimeout(timer);
    if (timedOut) { rc = 124; ev.status = "failed"; ev["note"] = `timeout after ${timeout}s`; } else { rc = code; ev.status = rc === 0 ? "passed" : "failed"; }
  } finally { closeSync(fd); }
  ev.exit_code = rc;
  ev.log_sha256 = createHash("sha256").update(readFileSync(logPath)).digest("hex");
  return ev;
}

const SEAL_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SHELL", "USER", "BUN_INSTALL", "LOKI_NO_BROWSER", "LOKI_RECEIPT_SIGNING_KEY", "LOKI_RECEIPT_SIGNING_KEY_FILE", "LOKI_TS_ENTRY", "BUN_FROM_SOURCE", "LOKI_LEGACY_BASH"];

/** Seals composite.json once when every repo finished ok with a receipt; otherwise says why not. */
export function sealComposite(ordered: RepoEntry[], outcome: Record<string, string>, ev: Evidence, runDir: string, say: (s: string) => void): boolean {
  if (ev.status === "failed") { say("composite not sealed: integration failed"); return false; }
  for (const e of ordered) {
    if (outcome[e.repo] !== "ok") { say(`composite not sealed: ${e.repo} did not finish ok (${outcome[e.repo] ?? "no outcome"})`); return false; }
    const runs = join(runDir, "worktrees", slugOf(e.repo), ".loki", "runs");
    let has = false;
    try { has = readdirSync(runs).some((n) => { try { return statSync(join(runs, n, "receipt.json")).isFile(); } catch { return false; } }); } catch { has = false; }
    if (!has) { say(`composite not sealed: ${e.repo} has no receipt`); return false; }
  }
  const env: NodeJS.ProcessEnv = {};
  for (const k of SEAL_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  env["LOKI_NO_BROWSER"] = "1";
  const custom = process.env["LOKI_WORKSPACE_VERIFY"];
  const [exe, args] = custom ? [custom, ["verify", "--seal-composite", runDir]] : [process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", "engine10", "verify", "--seal-composite", runDir]];
  const r = spawnSync(exe, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  if (r.error) { say(`composite not sealed: verify could not run (${(r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "TimeoutExpired" : r.error.name})`); return false; }
  if (r.status !== 0) { say(`composite not sealed: verify exit ${r.status} (${lastLine(r.stderr ?? "", "") || lastLine(r.stdout ?? "", "no output")})`); return false; }
  say(`workspace: composite sealed: ${join(runDir, "composite.json")}`);
  return true;
}

export interface RunOpts { baseDir?: string; launcher?: string; affected?: boolean | null; say?: (s: string) => void; install?: boolean }
export interface RunResult { rc: number; evidencePath: string | null; worktrees: Record<string, string>; ordered: string[]; runDir: string | null }

/** Runs the workspace. affected true prunes to the repos the goal touches and adds inferred `after` edges; null reads the workspace key and LOKI_WORKSPACE_AFFECTED=1. */
export async function runWorkspace(name: string, ref: string, workspaces: Workspaces, o: RunOpts = {}): Promise<RunResult> {
  const say = o.say ?? ((s: string) => { process.stdout.write(`${s}\n`); });
  const fail = (rc: number): RunResult => ({ rc, evidencePath: null, worktrees: {}, ordered: [], runDir: null });
  const ws = workspaces[name];
  if (!ws) { say(`workspace: unknown workspace ${JSON.stringify(name).replace(/"/g, "'")} (known: ${Object.keys(workspaces).sort().join(", ") || "none"})`); return fail(2); }
  let ordered: RepoEntry[];
  try { ordered = orderRepos(ws); } catch (e) { say(`workspace: ${name}: ${(e as Error).message}`); return fail(2); }
  if (!ordered.length) { say(`workspace: ${name} has no repos`); return fail(2); }

  const baseDir = o.baseDir ?? process.cwd();
  const now = new Date();
  const runId = now.toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, `$1${String(process.hrtime.bigint() % 1000n).padStart(3, "0")}Z`);
  const runDir = join(baseDir, ".loki", "workspaces", name, runId);
  mkdirSync(runDir, { recursive: true });
  const launcher = o.launcher ?? process.env["LOKI_WORKSPACE_LAUNCHER"] ?? join(REPO_ROOT, "bin", "loki");
  const childEnvBase: NodeJS.ProcessEnv = { ...process.env, LOKI_NO_BROWSER: "1" };

  const on = o.affected ?? (ws.affected === true || process.env["LOKI_WORKSPACE_AFFECTED"] === "1");
  let selection: Selection | null = null;
  let extraDirs: Record<string, string> = {};
  if (on) {
    selection = await selectAffected(ws, ref, say);
    const c = compose(ws, selection);
    ordered = orderRepos({ repos: c.repos });
    for (const r of selection.selected) say(`workspace: ${r} selected (${selection.evidence[r] ?? ""})`);
    for (const [r, why] of Object.entries(selection.not_selected)) say(`workspace: ${r} not selected (${why})`);
    if (selection.fallback) say(`workspace: ${selection.fallback}`);
    if (c.note) { say(`workspace: ${c.note}`); selection.note = c.note; }
    const roots = localRoots(ws.repos ?? []);
    extraDirs = Object.fromEntries(Object.keys(selection.not_selected).filter((r) => roots[r]).map((r) => [r, roots[r]!]));
  }

  const outcome: Record<string, string> = {}, worktrees: Record<string, string> = {}, kind: Record<string, string> = {};
  const timing: Record<string, { started_at: number; finished_at?: number }> = {};
  const running = new Map<string, { p: ChildProcess; exit: number | null }>();
  const envConc = Number.parseInt(process.env["LOKI_WORKSPACE_CONCURRENCY"] ?? "", 10);
  const conc = Math.max(1, Number.isFinite(envConc) && envConc > 0 ? envConc : (ws.concurrency ?? 2) || 2);

  let plan: Record<string, string> = {};
  if (ws.plan === true || process.env["LOKI_WORKSPACE_PLAN"] === "1") {
    const r = requestPlan(ordered, ref, runDir, launcher, childEnvBase);
    plan = r.plan;
    say(r.reason ? `workspace: plan not used (${r.reason}); every repo gets the generic task` : `workspace: plan accepted for ${Object.keys(plan).sort().join(", ")}`);
  }

  const index = Object.fromEntries(ordered.map((e, i) => [e.repo, i]));
  const pending = [...ordered];
  const perStage = Boolean(ws.integration?.per_stage);
  const layer = layersOf(ordered);
  const gate: Record<number, string> = {};
  const stages: Evidence[] = [];

  const onSignal = (sig: NodeJS.Signals): void => {
    for (const { p } of running.values()) { try { process.kill(-p.pid!, "SIGTERM"); } catch { /* gone */ } }
    const t = Date.now() / 1000;
    for (const r of [...running.keys()]) { outcome[r] = "INTERRUPTED"; kind[r] = "fail"; timing[r]!.finished_at = t; }
    for (const e of pending) outcome[e.repo] ??= "INTERRUPTED (not started)";
    try {
      writeAtomic(join(runDir, "integration.json"), stableJson({ status: "interrupted", outcomes: outcome, timing: Object.fromEntries(Object.entries(timing).filter(([, v]) => v.finished_at !== undefined)) }));
    } catch { /* best effort */ }
    void sig;
    process.exit(130);
  };
  if (o.install !== false) { process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal); }

  const processGates = async (): Promise<void> => {
    const levels = [...new Set(Object.values(layer))].sort((a, b) => a - b);
    for (const lv of levels) {
      const members = Object.keys(layer).filter((r) => layer[r] === lv);
      if (lv in gate || !members.every((r) => r in kind)) continue;
      if (levels.some((l) => l < lv && !(l in gate))) continue;
      if (members.some((r) => kind[r] !== "ok")) gate[lv] = "failed";
      else {
        const sev = await runIntegration(ws, runDir, worktrees, headsOf(worktrees), extraDirs);
        sev["layer"] = lv;
        stages.push(sev);
        gate[lv] = sev.status === "failed" ? "failed" : "passed";
        say(`workspace: stage ${lv} integration ${sev.status}`);
      }
      if (gate[lv] === "failed") {
        for (const e of [...pending]) {
          if (layer[e.repo]! > lv) {
            pending.splice(pending.indexOf(e), 1);
            outcome[e.repo] = `SKIPPED (stage ${lv} integration failed)`;
            kind[e.repo] = "fail";
            say(`workspace: ${e.repo} ${outcome[e.repo]}`);
          }
        }
      }
    }
  };

  try {
    while (pending.length || running.size) {
      const before = `${pending.length}:${Object.keys(kind).length}:${Object.keys(gate).length}`;
      if (perStage) await processGates();
      for (const entry of [...pending]) {
        const failedDep = (entry.after ?? []).filter((d) => d in kind && kind[d] !== "ok");
        if (failedDep.length) {
          pending.splice(pending.indexOf(entry), 1);
          outcome[entry.repo] = `SKIPPED (predecessor failed: ${failedDep.join(", ")})`;
          kind[entry.repo] = failedDep.every((d) => kind[d] === "budget") ? "budget" : "fail";
          say(`workspace: ${entry.repo} ${outcome[entry.repo]}`);
        }
      }
      for (const entry of [...pending]) {
        const repo = entry.repo;
        if (running.size >= conc) break;
        if (!(entry.after ?? []).every((d) => kind[d] === "ok")) continue;
        if (perStage && Array.from({ length: layer[repo]! }, (_, lv) => lv).some((lv) => gate[lv] !== "passed")) continue;
        pending.splice(pending.indexOf(entry), 1);
        let wt: string;
        try {
          const src = sourceCheckout(entry);
          const dest = join(runDir, "worktrees", slugOf(repo));
          wt = prepareWorktree(src, dest, `loki/ws-${runId}-${index[repo]}`, entry.setup);
        } catch (e) { outcome[repo] = `FAILED: ${(e as Error).message}`; kind[repo] = "fail"; say(`workspace: ${repo} ${outcome[repo]}`); continue; }
        worktrees[repo] = wt;
        const siblings = ordered.filter((x) => x.repo !== repo).map((x) => join(runDir, "worktrees", slugOf(x.repo)));
        const t = taskFor(entry, ref, siblings, plan);
        const fd = openSync(join(runDir, `${slugOf(repo)}.log`), "w");
        say(`workspace: ${repo} running`);
        const p = spawn(launcher, [t.arg], { cwd: wt, env: { ...childEnvBase, ...t.extra }, stdio: ["ignore", fd, fd], detached: true });
        closeSync(fd);
        const slot = { p, exit: null as number | null };
        p.on("error", () => { slot.exit = 127; });
        p.on("close", (c, sig) => { slot.exit = c ?? (sig ? 128 + 15 : 1); });
        running.set(repo, slot);
        timing[repo] = { started_at: Date.now() / 1000 };
      }
      for (const [repo, slot] of [...running]) {
        if (slot.exit === null) continue;
        running.delete(repo);
        timing[repo]!.finished_at = Date.now() / 1000;
        if (slot.exit === 0) { outcome[repo] = "ok"; kind[repo] = "ok"; }
        else { outcome[repo] = `FAILED: exit ${slot.exit}`; kind[repo] = slot.exit === BUDGET_EXIT ? "budget" : "fail"; }
        say(`workspace: ${repo} ${outcome[repo]}`);
      }
      if (running.size) await sleep(50);
      else if (pending.length && before === `${pending.length}:${Object.keys(kind).length}:${Object.keys(gate).length}`) {
        // nothing runs and nothing moved: the repos left can never start. Say so and stop, never spin.
        for (const e of pending.splice(0)) { outcome[e.repo] = "SKIPPED (stalled: a predecessor never finished)"; kind[e.repo] = "fail"; say(`workspace: ${e.repo} ${outcome[e.repo]}`); }
      }
    }
  } finally {
    if (o.install !== false) { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); }
  }

  if (perStage) await processGates();
  const heads = headsOf(worktrees);
  let ev: Evidence;
  if (perStage && stages.length) ev = { ...stages[stages.length - 1]!, heads, stages: stages.map(({ heads: _h, ...rest }) => rest) };
  else ev = await runIntegration(ws, runDir, worktrees, heads, extraDirs);
  ev.outcomes = outcome;
  ev["timing"] = Object.fromEntries(Object.entries(timing).filter(([, v]) => v.finished_at !== undefined));
  if (selection) ev["selection"] = selection;
  const evPath = join(runDir, "integration.json");
  writeAtomic(evPath, stableJson(ev));

  sealComposite(ordered, outcome, ev, runDir, say);

  let links: Record<string, PrLink> = {};
  try { links = findPrs(worktrees); await postComments(name, runId, runDir, worktrees, ev, say, links); } catch (e) { say(`workspace: commenting skipped (${(e as Error).name})`); }

  say("");
  say(`Summary: workspace ${name} (${runId})`);
  for (const [repo, res] of Object.entries(outcome)) {
    const pr = links[repo];
    say(`${repo.padEnd(30)} ${res}${pr ? `  ${pr.url}${pr.draft ? " (draft)" : ""}` : ""}`);
  }
  say(`${"integration".padEnd(30)} ${ev.status}`);
  if (Object.keys(worktrees).length) {
    const draft = Object.values(links).filter((v) => v.draft).length;
    say(`linked PRs: ${Object.keys(links).length} of ${Object.keys(worktrees).length} repos have an open PR (${Object.keys(links).length - draft} ready, ${draft} draft)`);
  }
  const names = ordered.map((e) => e.repo);
  if (ev.status === "failed" || Object.values(kind).some((k) => k === "fail")) return { rc: 1, evidencePath: evPath, worktrees, ordered: names, runDir };
  return { rc: Object.values(kind).some((k) => k === "budget") ? 3 : 0, evidencePath: evPath, worktrees, ordered: names, runDir };
}

/** Every recorded run, oldest first: workspace, run id and its evidence (or an unreadable marker). */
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
  if (!found.length) { say(runId ? `workspace: no such run ${runId}` : "no workspace runs recorded"); return runId === null ? 0 : 1; }
  for (const { name, runId: rid, ev } of found) {
    say(`${name} ${rid}`);
    for (const [repo, res] of Object.entries((ev["outcomes"] ?? {}) as Record<string, string>).sort((a, b) => (a[0] < b[0] ? -1 : 1))) say(`${repo.padEnd(30)} ${res}`);
    if (ev["state"] === "unreadable") { say(`${"integration".padEnd(30)} unreadable (${String(ev["error"])})`); continue; }
    say(`${"integration".padEnd(30)} ${String(ev["status"])}`);
  }
  return 0;
}
