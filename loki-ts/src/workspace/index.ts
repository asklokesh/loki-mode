// `loki workspace ...` and the workspace half of `loki start --workspace`. A run is one goal (plan/driver.ts startProgram); this file is the command surface:
//   loki workspace list | show <name> | infer <name> | impact <name> <repo> | run <name> <issue-ref | task text> | status [<run-id>]
// Which repositories a change touches is `loki wide`, which asks the knowledge layer.
// On by default; LOKI_WORKSPACES=0 turns it off. Ported from main() and the printers in autonomy/lib/workspace.py.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { oneLine, workspaceOf } from "../plan/orders.ts";
import { programKey, readProgram } from "../plan/record.ts";
import { hostUrl } from "../util/code_host.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { maskForModel } from "../util/redact.ts";
import { cleanHead, ownersOf } from "../knowledge/edges.ts";
import { budgetStart, parseCapUsd, resolveCap, unenforceableNote } from "../e10ext/budget_cap.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { agentModelVar, unsupportedProviderMessage, VALID_PROVIDERS } from "../runner/types.ts";
import { canonicalSessionPin } from "../util/claude_model.ts";
import { checkoutOf, reviewSources, factoryDependencies, orderByDependencies, inferEdges, localRoots, orderRepos, REF_RE } from "./select.ts";
import type { RepoEntry } from "./config.ts";
import { loadSchema, loadWorkspaces, unusedKeys, workspaceEnabled } from "./config.ts";
import type { Workspaces } from "./config.ts";

const say = (s: string): void => { process.stdout.write(`${s}\n`); };
const USAGE = `Usage: loki workspace factory <factory.yaml> [--root DIR] [--changed owner/repo] [--expect DIGEST] [--replay FILE | --before DIR --probe FILE [--isolate-changes]] [--qualify FILE] [--delivery FILE]
  loki workspace compare <factory.yaml> --before DIR --probe FILE --candidate NAME DIR --candidate NAME DIR [--expect DIGEST]
  loki workspace list | show <name> | infer <name> | impact <name> <owner/repo> [--json] | run <name> <owner/repo#N | task text> | status [<run-id>]
Run options: --no-pr | --pr, --fresh, --parallel N, --max-cost USD (or --budget or --budget-limit),
  --provider NAME, --session-model TIER | --model NAME, --brief TEXT | -- TEXT
Use --no-pr to keep changes on local branches. Issue lookup, missing clones and provider calls may still use the network.
Use --brief or -- to treat an issue reference as literal task text. See docs/WORKSPACES.md.`;
const known = (workspaces: Workspaces): string => Object.keys(workspaces).sort().join(", ") || "none";
const unknown = (name: string, workspaces: Workspaces): void => say(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`);

/** One parser for both workspace entry points. A build constraint must either reach the driver or stop the run here. */
export interface WorkspaceOptions {
  provider?: string; sessionModel?: string; model?: string; maxCost?: string; noPr?: boolean; fresh?: boolean; parallel?: number; literal?: boolean;
}
type Request = { brief: string; options: WorkspaceOptions } | { error: string; code: number };
export function workspaceRequest(args: readonly string[]): Request {
  const options: WorkspaceOptions = {}, words: string[] = [];
  const fail = (error: string, code = 2): Request => ({ error, code });
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { options.literal = true; words.push(...args.slice(i + 1)); break; }
    if (!a.startsWith("-")) { words.push(a); continue; }
    if (a === "--no-pr" || a === "--pr") {
      if (options.noPr !== undefined) return fail("choose --pr or --no-pr once");
      options.noPr = a === "--no-pr"; continue;
    }
    if (a === "--fresh") { options.fresh = true; continue; }
    const eq = a.indexOf("="), key = eq < 0 ? a : a.slice(0, eq);
    if (!["--brief", "--provider", "--session-model", "--model", "--max-cost", "--budget-limit", "--budget", "--parallel"].includes(key)) return fail(`does not support ${key}`, 64);
    const v = eq < 0 ? args[++i] : a.slice(eq + 1);
    if (!v?.trim() || v.trim().startsWith("-")) return fail(`${key} requires a value`);
    if (key === "--brief") {
      if (options.literal) return fail("--brief may be given only once");
      options.literal = true; words.push(v);
    } else if (key === "--provider") {
      if (options.provider) return fail("--provider may be given only once");
      if (!VALID_PROVIDERS.has(v)) return fail(unsupportedProviderMessage("workspace", "--provider", v).trim());
      options.provider = v;
    } else if (key === "--session-model" || key === "--model") {
      if (options.model || options.sessionModel) return fail("choose a model once");
      if (key === "--model") options.model = v.trim();
      else try { options.sessionModel = canonicalSessionPin(v); } catch (e) { return fail((e as Error).message); }
    } else if (key === "--parallel") {
      if (options.parallel || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return fail("--parallel needs one positive integer");
      options.parallel = Number(v);
    } else {
      if (options.maxCost) return fail("choose one cost limit");
      if (parseCapUsd(v) === null) return fail("--max-cost must be a positive number of US dollars");
      options.maxCost = v;
    }
  }
  const brief = words.join(" ").trim();
  return brief ? { brief, options } : fail("needs a brief or an issue ref");
}

/** Resolve the same provider precedence as a single-repository start, without changing another concurrent run's environment. */
export function workspaceRunOptions(home: string, opts: WorkspaceOptions, source: NodeJS.ProcessEnv = process.env) {
  const { provider, refusal } = resolveRunProvider(opts.provider, source, home);
  if (refusal || !VALID_PROVIDERS.has(provider)) return { error: refusal || unsupportedProviderMessage("workspace", "provider", provider).trim() };
  const cap = resolveCap(opts.maxCost ?? null, home, source);
  if ("error" in cap) return cap;
  const warning = unenforceableNote(provider, cap.usd);
  if (warning) return { error: warning.replace(/^warning: /, "") };
  const env: NodeJS.ProcessEnv = { ...source, LOKI_PROVIDER: provider };
  const agentVar = agentModelVar(provider);
  if (agentVar) {
    if (opts.sessionModel) return { error: `--session-model requires claude, use --model for ${provider}` };
    if (opts.model) env[agentVar] = opts.model;
  } else {
    let tier = opts.sessionModel;
    if (opts.model) {
      if (/^(small|medium|high|planning|development|fast|opus|sonnet|haiku|fable)$/i.test(opts.model)) tier = opts.model;
      else if (/^(openrouter|ollama|lmstudio|llamacpp|vllm|custom)\//.test(opts.model)) env.LOKI_MODEL_ROUTE = opts.model;
      else env.LOKI_MODEL_OVERRIDE = opts.model;
    }
    if ((tier && (env.LOKI_MODEL_OVERRIDE || env.LOKI_MODEL_ROUTE)) || (opts.model && env.LOKI_MODEL_OVERRIDE && env.LOKI_MODEL_ROUTE))
      return { error: "the requested model conflicts with a configured model route or override" };
    try {
      const pin = canonicalSessionPin(tier ?? env.LOKI_SESSION_MODEL);
      if (pin) env.LOKI_SESSION_MODEL = pin;
    } catch (e) { return { error: (e as Error).message }; }
  }
  return { provider, capUsd: cap.usd, capSource: cap.source, env, noPr: opts.noPr ?? false, parallel: opts.parallel, fresh: opts.fresh };
}

export function show(name: string, workspaces: Workspaces, out: (s: string) => void = say): number {
  const ws = Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  out(name);
  for (const e of ws.repos ?? []) out(`${e.repo ?? "?"}  path: ${e.path || "(clone)"}${e.after?.length ? `; after: ${e.after.join(", ")}` : ""}`);
  out(`integration: ${ws.integration?.command || "not configured"}`);
  if (ws.integration?.proof) out(`proof: ${ws.integration.proof.script} (${ws.integration.proof.assertion})`);
  if (ws.integration?.compatibility) out(`compatibility: ${ws.integration.compatibility.script} (${ws.integration.compatibility.assertion})`);
  return 0;
}

/** Read-only snapshot shared with the Hub. Include unaffected heads in the
 * review pin because a new dependency can appear outside the proposed scope. */
export function workspaceImpact(name: string, seed: string, ws: Workspaces[string]) {
  const entries = ws.repos ?? [];
  if (!entries.some(e => e.repo === seed)) throw new Error("The starting repository is outside this workspace.");
  orderRepos(ws);
  const roots = localRoots(entries);
  const heads = new Map(entries.map(({ repo }) => [repo, roots[repo] ? cleanHead(roots[repo]!) : null]));
  const { proposed, evidence, review } = inferEdges(entries, roots);
  const ordered = orderRepos({ repos: entries.map(e => ({ ...e, after: proposed[e.repo]! })) });
  const layers = new Map<string, number>();
  const affected = [];
  for (const { repo } of ordered) {
    const via = [...new Set(proposed[repo])].filter(d => layers.has(d));
    if (repo !== seed && !via.length) continue;
    const step = via.reduce((n, d) => Math.max(n, layers.get(d)! + 1), 1);
    layers.set(repo, step);
    affected.push({ repo, step, head: heads.get(repo), owners: roots[repo] ? ownersOf(roots[repo]!) : [],
      reasons: via.map(d => ({ repo: d, basis: evidence[repo + "\0" + d] ?? "configured order" })) });
  }
  const { leads, events } = reviewSources(roots, proposed, new Set(layers.keys()));
  const unconfirmed = entries.filter(({ repo }) => !heads.get(repo) || cleanHead(roots[repo]!) !== heads.get(repo)).map(e => e.repo);
  const preview = { workspace: name, seed, affected, unconfirmed, review: [...review, ...leads, ...events], advisory: true };
  return { preview, revisions: [...heads] };
}

/** A local planning preview. A declared order is a reason to check a consumer, never proof of a runtime call. */
function impact(name: string, seed: string, workspaces: Workspaces, json: boolean): number {
  const fail = (error: string, code: number) => { say(json ? JSON.stringify({ error }) : "workspace: " + error); return code; };
  if (!Object.hasOwn(workspaces, name)) return fail("unknown workspace", 2);
  const ws = workspaces[name]!;
  const entries = ws.repos ?? [];
  if (!entries.some(e => e.repo === seed)) return fail("the starting repository must be a member of this workspace", 2);
  try {
    const { preview } = workspaceImpact(name, seed, ws);
    const { affected, unconfirmed } = preview;
    if (json) say(JSON.stringify(preview));
    else {
      say("Suggested checks in dependency order. No changes or approvals.");
      for (const item of affected) {
        say(`${item.step}. ${item.repo} (${item.owners.map(o => o.owner).join(", ") || "owner unknown"})`);
        for (const r of item.reasons) say(`   after ${r.repo}: ${oneLine(r.basis)}`);
      }
      for (const repo of unconfirmed) say("Review checkout: " + repo);
      for (const line of preview.review) say("Review: " + oneLine(line));
    }
    return 0;
  } catch (err) { return fail(oneLine((err as Error).message), 1); }
}

/** Prints suggested `after:` edges from manifests, imports and generator configs; never writes loki.yaml. */
export function infer(name: string, workspaces: Workspaces, out: (s: string) => void = say): number {
  const ws = Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
  if (!ws) { out(`workspace: unknown workspace '${name}' (known: ${known(workspaces)})`); return 2; }
  const entries = (ws.repos ?? []).filter((e) => typeof e.repo === "string");
  const roots = localRoots(entries);
  for (const e of entries) if (!roots[e.repo]) out(`workspace: ${e.repo}: no local checkout, skipped`);
  const { proposed, evidence, review } = inferEdges(entries, roots);
  try { orderRepos({ repos: entries.map((e): RepoEntry => ({ repo: e.repo, after: proposed[e.repo]! })) }); }
  catch (err) { out(`workspace: ${name}: inferred edges are not usable: ${(err as Error).message}`); return 1; }
  out(`workspace ${name}: suggested edges (print-only; copy into loki.yaml)`);
  for (const e of entries) {
    out(e.repo);
    out(`  after: [${proposed[e.repo]!.join(", ")}]`);
    for (const d of proposed[e.repo]!) { const w = evidence[`${e.repo}\u0000${d}`]; if (w) out(`    ${d}: ${w}`); }
  }
  if (review.length) {
    out("\nSource imports to review. These do not change the order.");
    for (const line of review) out("  " + line);
  }
  const { leads, events, unread } = reviewSources(roots, proposed);
  for (const line of unread) out(`workspace: ${line}`);
  if (events.length) {
    out("\nEvent contracts to review. These do not change the order.");
    for (const event of events) out("  " + event);
  }
  if (leads.length) {
    out("\nEarlier client settings to review. These do not change the order.");
    for (const lead of leads) out("  " + lead);
    out("Check whether the client still uses this service and request an independent test before implementation.");
  }
  return 0;
}

/** A workspace always carries its program id, including a change in its home repository alone.
 *  A single-repository goal without a signed order uses the legacy null path. */
export interface WorkspaceGoal { home: string; program: string | null; composite_sha256?: string; builds: { repo: string; dir: string; commit: string }[] }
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
export async function finishedGoal(home: string, goal: string): Promise<WorkspaceGoal | null> {
  const p = readProgram(home, goal);
  if (!p?.rec.complete) return null;
  const id = basename(p.path, ".json"), order = join(dirname(p.path), `${id}.composite`, "composite.json");
  const { commitOf } = await import("../ship/change.ts");
  if (p.rec.workspace || p.rec.workspace_result || Object.keys(p.rec.repos ?? {}).length || existsSync(order)) {
    const { readProgramBuilds } = await import("../ship/program_deploy.ts");
    const { statement, dirs, refused, digest } = await readProgramBuilds(home, { program: id }, process.env);
    if (refused.length || !digest || statement.verdict !== "VERIFIED" || statement.goal_sha256 !== programKey(goal)) return null;
    const builds: WorkspaceGoal["builds"] = [];
    for (const s of statement.steps) {
      const dir = dirs.get(s.name);
      if (!dir || commitOf(dir, s.head) !== s.head || commitOf(dir, `refs/heads/${s.branch}`) !== s.head) return null;
      builds.push({ repo: s.title || s.name, dir, commit: s.head });
    }
    return builds.length ? { home, program: id, composite_sha256: digest, builds } : null;
  }
  const tip = p.rec.branch ? commitOf(home, `refs/heads/${p.rec.branch}`) : null;
  return tip && tip === p.rec.label_on?.tree ? { home, program: null, builds: [{ repo: basename(home), dir: home, commit: tip }] } : null;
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
async function runGoal(name: string, brief: string, workspaces: Workspaces, options: WorkspaceOptions): Promise<RunResult> {
  try { return await checkedGoal(name, brief, workspaces, options); }
  catch (e) { say(`workspace: ${(e as Error).message.split("\n")[0]}`); return failed(2); }
}
async function checkedGoal(name: string, brief: string, workspaces: Workspaces, options: WorkspaceOptions): Promise<RunResult> {
  const ws = Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
  if (!ws) { unknown(name, workspaces); return failed(2); }
  let ordered: RepoEntry[];
  try { ordered = orderRepos(ws); } catch (e) { say(`workspace: ${name}: ${(e as Error).message}`); return failed(2); }
  const dead = unusedKeys({ workspaces: { [name]: ws } }, loadSchema());
  if (dead.length) say(`workspace ${name}: ${dead.join(", ")} in loki.yaml ${dead.length === 1 ? "has" : "have"} no effect any more; you can delete ${dead.length === 1 ? "it" : "them"}`);
  const top = safeGitSpawn(process.cwd(), ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const here = top.status === 0 ? resolve(top.stdout.trim()) : "", mine = here ? workspaceOf(here, process.env, name) : null;
  const pick = (): string | undefined => mine ? here : ordered.map((e) => checkoutOf(e)).find((d) => existsSync(join(d, ".git")));
  const had = pick();
  // Check supplied constraints before a clone, issue lookup or model call. A newly cloned member may then lower the cap.
  const preliminary = workspaceRunOptions(had ?? process.cwd(), options);
  if ("error" in preliminary) { say(`workspace: ${preliminary.error}`); return failed(2); }
  if (had && !workspaceOf(had, process.env, name)) {
    say(`workspace ${name}: the configuration in ${had} does not name it for that checkout. Add the workspaces block there`); return failed(2);
  }
  const lost = cloneMissing(ordered, mine?.home ?? null);
  if (lost) { say(`workspace ${name}: ${lost}. Nothing was started.`); return failed(2); }
  const home = had ?? pick();
  if (!home) { say(`workspace: no repository of '${name}' has a checkout where its path: says. Clone one there or remove path: and run again`); return failed(2); }
  const workspace = workspaceOf(home, process.env, name);
  if (!workspace) { say(`workspace ${name}: the configuration in ${home} does not name it for that checkout. Add the workspaces block there`); return failed(2); }
  if (workspace.missing.length || workspace.outside.length) {
    say(`workspace ${name}: missing or outside the allowed folders: ${[...workspace.missing, ...workspace.outside].join(", ")}`); return failed(2);
  }
  const effective = workspaceRunOptions(home, options);
  if ("error" in effective) { say(`workspace: ${effective.error}`); return failed(2); }
  const same = (w: typeof ws) => {
    const { command, proof, compatibility } = w.integration ?? {};
    return JSON.stringify([orderRepos(w).map((e) => [e.repo, checkoutOf(e), e.after ?? []]), command,
      proof && [proof.script, proof.assertion, proof.essential], compatibility && [compatibility.script, compatibility.assertion]]);
  };
  if (same(workspace.config) !== same(ws)) { say(`workspace ${name}: the selected configuration and the one in ${home} disagree. Resolve the difference and run again`); return failed(2); }
  const g = options.literal ? { goal: brief } : goalOf(brief);
  if ("why" in g) { say(`workspace: ${brief} could not be read (${g.why})`); return failed(2); }
  say(`workspace ${name}: working from ${home}`);
  const { startProgram } = await import("../plan/driver.ts");
  const { capSource, ...run } = effective, cap = { usd: run.capUsd, source: capSource };
  const stopped = await budgetStart(home, `prog-${programKey(g.goal).slice(0, 16)}`, cap, run.env, { provider: run.provider });
  if (stopped !== null) return failed(stopped);
  const warning = unenforceableNote(run.provider, cap.usd);
  if (warning) { say(`workspace: ${warning}`); return failed(2); }
  const rc = await startProgram({ repoDir: home, goal: g.goal, explicit: true, ...run, capUsd: cap.usd, workspace });
  return { rc, goal: rc === 0 ? await finishedGoal(home, g.goal) : null };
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

// A factory root supplies inventory and dependency declarations only. Operator
// settings and permissions never come from the document being inspected.
async function factoryCommand(args: readonly string[], compare = false): Promise<number> {
  const { parseFactoryYaml, MAX_FACTORY_BYTES } = await import("../factory.ts");
  const { approvedSlugOnHost } = await import("../util/code_host.ts");
  const { createHash } = await import("node:crypto");
  const { realpathSync, lstatSync } = await import("node:fs");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const flags = new Map<string, string>();
  const candidates = new Map<string, string>();
  const file = args[0];
  if (!file || file.startsWith("-")) { say(USAGE); return 2; }
  for (let i = 1; i < args.length; i++) {
    const key = args[i]!;
    if (compare && key === "--candidate") {
      const label = args[++i], dir = args[++i];
      if (!label || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label) || candidates.has(label) ||
          !dir || dir.startsWith("--") || candidates.size >= 6) { say(USAGE); return 2; }
      candidates.set(label, dir);
      continue;
    }
    if (compare && !["--before", "--probe", "--expect"].includes(key)) { say(USAGE); return 2; }
    if (key === "--isolate-changes" && !flags.has(key)) {
      flags.set(key, "true");
      continue;
    }
    const value = args[++i];
    if (!["--root", "--changed", "--expect", "--replay", "--before", "--probe", "--qualify", "--delivery"].includes(key) || !value || value.startsWith("--") || flags.has(key)) {
      say(USAGE); return 2;
    }
    flags.set(key, value);
  }
  const read = () => {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_FACTORY_BYTES) throw new Error("Expected a regular factory.yaml up to 256 KiB.");
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  };
  try {
    const raw = read(), factory = parseFactoryYaml(raw);
    const { profile, repositories, name, warnings } = factory;
    const root = flags.get("--root");
    const base = root ? realpathSync(root) : null;
    const seed = flags.get("--changed");
    if (seed && !repositories.includes(seed)) throw new Error("The changed repository is outside this application.");
    const { dependencies, edges } = factoryDependencies(repositories, profile.services ?? {}, profile.contracts ?? {});
    const members = (base: string | null) => repositories.map(repo => {
      const after = dependencies[repo]!;
      if (!base) return { repo, after, path: undefined };
      const choices = [join(base, repo), join(base, basename(repo))].filter(p => existsSync(join(p, ".git")));
      if (choices.length !== 1 || realpathSync(choices[0]!) !== choices[0]) throw new Error("Use one non-linked checkout under --root for " + repo);
      return { repo, after, path: choices[0]! };
    });
    const repos = members(base);
    const ordered = base ? orderRepos({ repos }) : orderByDependencies(repos);
    const inspect = (entries = ordered) => entries.map(({ repo, path }) => {
      if (!path) return [repo, null];
      const origin = safeGitSpawn(path, ["config", "--local", "--get-all", "remote.origin.url"], { encoding: "utf8" });
      const top = safeGitSpawn(path, ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
      if (origin.status !== 0 || top.status !== 0 || top.stdout.trim() !== path || realpathSync(path) !== path ||
          approvedSlugOnHost(origin.stdout)?.toLowerCase() !== repo.toLowerCase()) throw new Error("Checkout identity mismatch for " + repo);
      const head = cleanHead(path);
      if (!head) throw new Error("Missing or modified tracked revision for " + repo);
      // Candidate comparison checks a stricter inventory in versions() on every snapshot.
      if (!compare && flags.has("--probe")) {
        const untracked = safeGitSpawn(path, ["ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory"], { encoding: "utf8" });
        if (untracked.status !== 0 || untracked.stdout) throw new Error("Probe needs clean checkouts without untracked files: " + repo);
      }
      return [repo, head];
    });
    if (compare) {
      const before = flags.get("--before"), probe = flags.get("--probe");
      if (!before || !probe || candidates.size < 2) { say(USAGE); return 2; }
      const { compareCandidates } = await import("./candidates.ts");
      const comparison = await compareCandidates({
        raw, read, before, probe, candidates, expect: flags.get("--expect"),
        snapshot: dir => {
          const rows = orderRepos({ repos: members(realpathSync(dir)) });
          return { dirs: Object.fromEntries(rows.map(e => [e.repo, e.path!])), revisions: inspect(rows) };
        },
      });
      say(JSON.stringify(comparison, null, 2));
      return comparison.preferred.length ? 0 : 1;
    }
    const revisions = inspect();
    const impact = seed && base ? workspaceImpact(name, seed, { repos }) : undefined;
    if (impact?.preview.unconfirmed.length || raw !== read() || JSON.stringify(revisions) !== JSON.stringify(inspect()))
      throw new Error("Application inputs changed during inspection. Replan.");
    const hit = new Set(seed ? [seed] : repositories);
    for (const { repo, after } of ordered) if (after?.some(d => hit.has(d))) hit.add(repo);
    const services = Object.entries(profile.services ?? {}).map(([id, service]) => ({
      id, repo: service.repo, path: service.path ?? ".", branches: service.branchMap ?? profile.branches ?? null,
      version: service.versionScheme ?? profile.versions?.serviceVersion ?? null,
    }));
    const unresolved = Object.entries(profile.contracts ?? {}).map(([contract, c]) =>
      ({ contract, coverageRef: c.coverageRef ?? null, replayEvidenceRef: c.replayEvidenceRef ?? null }));
    const report = { application: name, scope: factory.scopeRef, requestedMode: factory.requestedMode, effectiveMode: "observe",
      config: sha(raw), revisions, services, edges, changed: seed ?? null,
      declaredImpact: ordered.filter(e => hit.has(e.repo)).map(e => e.repo),
      checkScope: repositories, unresolved, observedImpact: impact?.preview ?? null,
      topology: { workspaces: { [name]: { repos: ordered } } },
      warnings: [...warnings, "Planning only. Consumer coverage, deployment state, checks and permissions are unverified. Verify the entire scope."],
    };
    const digest = sha(JSON.stringify(report));
    if (flags.has("--expect") && (!base || digest !== flags.get("--expect"))) throw new Error("Application plan changed or --root missing. Replan.");
    const evidence = flags.get("--replay"), cohort = flags.get("--qualify"), rollout = flags.get("--delivery");
    const probe = flags.get("--probe"), prior = flags.get("--before");
    if (!!probe !== !!prior || (probe && evidence)) throw new Error("Use --before with --probe instead of --replay.");
    const isolate = flags.has("--isolate-changes");
    if (isolate && !probe) throw new Error("--isolate-changes requires --before and --probe.");
    if ((evidence || cohort || rollout || probe) && !base) throw new Error("Evidence comparison requires local checkouts under --root.");
    const earlier = prior ? orderRepos({ repos: members(realpathSync(prior)) }) : null;
    const initial = earlier && inspect(earlier);
    const dirs = (rows: RepoEntry[]) => Object.fromEntries(rows.map(e => [e.repo, e.path!]));
    const recheck = () => {
      if (earlier && JSON.stringify(initial) !== JSON.stringify(inspect(earlier))) throw new Error("Baseline changed during comparison.");
      if (raw !== read() || JSON.stringify(revisions) !== JSON.stringify(inspect()))
        throw new Error("Changed during comparison. Replan.");
    };
    const [replay, qualification, delivery] = await Promise.all([
      probe && earlier && initial ? import("./replay.ts").then(m => m.runComparison(probe, raw,
        { dirs: dirs(earlier), revisions: initial }, { dirs: dirs(ordered), revisions }, isolate ? { recheck, seed } : undefined)) :
      evidence ? import("./replay.ts").then(m => m.evaluateReplay(evidence, raw, revisions)) : undefined,
      cohort ? import("./qualify.ts").then(m => m.evaluateModels(cohort, raw, revisions)) : undefined,
      rollout ? import("./delivery.ts").then(m => m.evaluateDelivery(rollout, raw, revisions)) : undefined,
    ]);
    if (probe || evidence || cohort || rollout) recheck();
    // An impact seed is a hypothesis until a comparison is requested.
    // A downstream-only change cannot prove that its producer was changed.
    if (seed && replay?.passed && !replay.changed.includes(seed)) {
      replay.passed = false;
      replay.reasons.push("The --changed repository has identical baseline and candidate revisions.");
    }
    say(JSON.stringify({ ...report, digest, replay, qualification, delivery }, null, 2));
    return [replay, qualification, delivery].some(r => r && !r.passed) ? 1 : 0;
  } catch (e) {
    if (e instanceof (await import("./replay.ts")).IncompleteIsolation)
      say(JSON.stringify({ replay: e.diagnostic }, null, 2));
    const why = e instanceof Error && !("code" in e) ? e.message : "Cannot read the profile or checkout.";
    process.stderr.write((compare ? "workspace compare: " : "workspace factory: ") + why + "\n");
    return 2;
  }
}

/** `loki workspace ...`. Config errors exit 2; workspaces may be passed in (a test, or a caller that already read loki.yaml). */
export async function runWorkspaceCli(argv: readonly string[], given?: Workspaces): Promise<number> {
  if (!workspaceEnabled()) { say("loki workspace is disabled (LOKI_WORKSPACES=0). Unset it to use workspaces."); return 2; }
  if (!argv.length || ["-h", "--help", "help"].includes(argv[0]!)) { say(USAGE); return argv.length ? 0 : 2; }
  if (argv[0] === "factory" || argv[0] === "compare") return factoryCommand(argv.slice(1), argv[0] === "compare");
  // The Hub runs the scan in a bounded child. Never consult a user's
  // fallback configuration for a workspace selected in the local checkout.
  if (argv[0] === "impact" && argv.length === 4 && argv[3] === "--snapshot-json") {
    const [name, seed] = [argv[1]!, argv[2]!];
    const config = loadWorkspaces(undefined, process.cwd(), null);
    if (config.errors.length || !config.source || !Object.hasOwn(config.workspaces, name)) return 2;
    const ws = config.workspaces[name]!;
    if (!ws.repos?.length || ws.repos.length > 20) return 2;
    const offline = { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
    const previous = Object.entries(offline).map(([k, v]) => {
      const old = process.env[k];
      process.env[k] = v;
      return [k, old] as const;
    });
    try {
      const snapshot = workspaceImpact(name, seed, ws);
      if (loadWorkspaces(undefined, process.cwd(), null).source?.sha256 !== config.source.sha256) return 1;
      say(JSON.stringify({ ...snapshot, config: config.source.sha256 }));
      return 0;
    } catch { return 1; }
    finally {
      for (const [k, value] of previous) {
        if (value === undefined) delete process.env[k];
        else process.env[k] = value;
      }
    }
  }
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
  if (cmd === "impact" && (rest.length === 2 || (rest.length === 3 && rest[2] === "--json"))) return impact(rest[0]!, rest[1]!, workspaces, rest.length === 3);
  if (cmd === "show" && rest.length === 1) return show(rest[0]!, workspaces);
  if (cmd === "status" && rest.length <= 1) return status(process.cwd(), rest[0] ?? null, say);
  if (cmd === "run" && rest.length >= 2) {
    const req = workspaceRequest(rest.slice(1));
    if ("error" in req) { say(`workspace: ${req.error}`); return req.code; }
    return (await runGoal(rest[0]!, req.brief, workspaces, req.options)).rc;
  }
  say(USAGE.replace("<owner/repo#N | task text>", "<issue-ref>"));
  return 2;
}

/** `loki start --workspace NAME <brief>`: the same goal, reached from the primary command. */
export async function runWorkspaceStart(name: string, brief: string, options: WorkspaceOptions = {}): Promise<RunResult> {
  if (!workspaceEnabled()) { say("loki workspace is disabled (LOKI_WORKSPACES=0). Unset it to use workspaces."); return failed(2); }
  const l = loadWorkspaces();
  if (l.errors.length) { for (const e of l.errors) say(`workspace: config error: ${e}`); return failed(2); }
  return runGoal(name, brief, l.workspaces, options);
}
