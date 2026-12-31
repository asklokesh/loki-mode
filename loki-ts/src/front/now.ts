// `loki` alone at a terminal: what needs the person now and the one next step, from the records on this machine. No server is started and nothing is written.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { registeredProjects, summarize } from "../commands/run_status.ts";
import { programStatus } from "../commands/status.ts";
import { fold, questionOf, readEvents } from "../engine10/events.ts";
import { labelOf } from "../engine10/hold_labels.ts";
import { formatDuration, plainLine } from "../engine10/output.ts";
import { slugOnHost } from "../util/code_host.ts";
import { firstRunOpen, roadNext, type RoadFacts } from "../util/first_label.ts";
import { readOutcomes, recordDir, repoId, repoRuns } from "../util/repo_record.ts";
import { readRunControl } from "../util/run_control.ts";
import { resultOfRun, statusNextStep } from "../util/run_outputs.ts";
import { runOwnerAlive } from "../util/run_pid.ts";

type Env = NodeJS.ProcessEnv;
export interface Need { say: string; next: string }
export interface Now { needs: Need[]; working: string | null; last: string | null; blocked: { run: string; choices: number } | null; paused: boolean }

const LOOK = 15, FRESH_MS = 14 * 86_400_000; // the newest runs, and how long a finished one still asks for something

/** Whether a start can go on with this run; null when only cutting its half-written last line would tell. */
async function goes(runDir: string, id: string): Promise<boolean | null> {
  const log = join(runDir, "events.jsonl");
  if (!existsSync(log) || runOwnerAlive(runDir)) return false;
  if (!readFileSync(log, "utf8").endsWith("\n")) return null;
  return (await import("../commands/issues_run.ts")).canGoOn({ checkout: resolve(runDir, "../../.."), run_id: id } as Parameters<typeof import("../commands/issues_run.ts").canGoOn>[0]);
}

/** What the runs of one folder's repository want from the person, the newest run of each task only: an older one was followed by another try. */
export async function nowIn(dir: string, env: Env = process.env, look = LOOK): Promise<Now> {
  const out: Now = { needs: [], working: null, last: null, blocked: null, paused: false }, at = Date.now(), seen = new Set<string>();
  const goal = await programStatus(dir, env, at).catch(() => null);
  // a stopped goal takes no answer until it is started again, and a bare start does not do that
  const halted = goal?.status.wanted === "stopped" ? `loki start --program '${goal.status.goal.replaceAll("'", "'\\''")}'` : null;
  for (const q of goal?.status.questions ?? []) out.needs.push({ say: `A part of "${plainLine(goal!.status.goal, 80)}" asks: ${plainLine(q.question, 200)}`, next: halted ?? q.answer_with });
  let ended: ReturnType<typeof readOutcomes> = new Map();
  try { ended = readOutcomes(recordDir(repoId(dir), env)); } catch { /* no record yet */ }
  for (const r of repoRuns(dir, undefined, env).reverse().slice(0, look)) {
    const events = readEvents(join(r.dir, "events.jsonl"));
    if (events.length === 0) continue;
    const s = summarize(r.id, events, dirname(r.dir), at), task = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["task"];
    const name = s.ref ?? (typeof task === "string" ? plainLine(task, 80) : r.id);
    if (seen.has(name)) continue;
    seen.add(name);
    if (runOwnerAlive(r.dir)) {
      if (readRunControl(r.dir) === "pause") { out.paused = true; out.needs.push({ say: `Paused: ${name}`, next: "loki resume" }); }
      else out.working ??= `${name}${s.stage ? `, ${s.stage}` : ""}, ${formatDuration(s.elapsed_s ?? 0)}`;
      continue;
    }
    if (s.blockers.length) {
      const card = questionOf(events), many = card?.choices ?? [];
      out.blocked ??= { run: r.id, choices: many.length };
      out.needs.push({ say: [`A question about ${name}: ${card?.summary ?? plainLine(s.blockers[0]!.replace(/^spec_conflict: /, ""), 240)}`, ...many.map((c, i) => `     ${i + 1}  ${c}`)].join("\n"), next: `loki answer ${r.id} ${many.length ? "--choice <number>" : '"<your answer>"'}` });
      continue;
    }
    const done = fold(events).run.completed, result = done ? resultOfRun(r.dir, r.id) : null, old = at - Date.parse(events.at(-1)!.ts) > FRESH_MS;
    if (result) out.last ??= `${name}: ${labelOf(result.label).words}`;
    if (old || ["merged", "closed"].includes(ended.get(r.id)?.state ?? "")) continue;
    if (result?.who === "you") out.needs.push({ say: `${name}: ${labelOf(result.label).words}. ${plainLine(result.next.say, 240)}`, next: result.next.command ?? result.pr_url ?? `loki status ${r.id}` });
    else if (!done && statusNextStep(dir, dirname(r.dir), r.id, events)) {
      // `loki start` is offered only for what it goes on with: this run, or the open goal it is a part of
      const part = String(events.find((e) => e.type === "run.started")?.data["change_id"] ?? "").startsWith("program-");
      // canGoOn cuts a half-written last line, and this screen writes nothing: such a run points at its status instead
      // a bare start continues the open goal first, then the newest run that can go on (a half-written newer log may be it); any other run is named
      const open = goal !== null && goal.status.state !== "finished" && !halted;
      let next = part && open ? "loki start" : `loki status ${r.id}`;
      if (!part && await goes(r.dir, r.id) === true) {
        let newest = !open;
        for (const x of repoRuns(dir, undefined, env).reverse()) { if (!newest || x.id === r.id) break; newest = await goes(x.dir, x.id) === false; }
        if (newest) next = "loki start";
        else if (resolve(r.dir, "../../..") === resolve(dir)) next = `loki start --resume ${r.id}`; // --resume finds only this folder's runs
      }
      out.needs.push({ say: `Stopped before its end: ${name}`, next });
    }
  }
  return out;
}

/** What a first run still needs on this machine. Shared with `loki doctor`. Local reads only: no model call, no network, no port. */
export async function roadFacts(env: Env = process.env, dir: string = process.cwd()): Promise<RoadFacts> {
  const d = await import("../commands/doctor.ts"), provider = d.readEffectiveProvider() ?? "claude", auth = d.providerAuthPath(provider, env);
  let model: RoadFacts["model"] = "unknown";
  if (d.claudeSdkReady(env)) model = "ok";
  else if (provider === "claude" && Bun.which("claude")) {
    const li = !auth.startsWith("cli_login") && auth !== "none" ? "yes" : d.claudeLoginProbeDetailed("claude").loggedIn; // a key or token is not probed, as in preflight
    model = li === "no" ? "no" : li === "" ? "unknown" : "ok";
  }
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  const remote = git("config", "--get", "remote.origin.url"), tree = git("rev-parse", "--is-inside-work-tree");
  const host = slugOnHost(remote.stdout ?? "") === null ? "none" : Bun.which("gh") === null ? "no" : "ok";
  return { git: Bun.which("git") !== null, model, host, inRepo: (tree.stdout ?? "").trim() === "true", hub: null };
}

/** Other folders on this machine that hold a question, read from their newest runs. */
async function elsewhere(here: string, env: Env): Promise<string[]> {
  const out: string[] = [];
  for (const p of registeredProjects(env).filter((x) => x.path !== here && existsSync(x.path)).slice(0, 12)) {
    try { const n = await nowIn(p.path, env, 3); if (n.blocked || n.paused) out.push(p.path); } catch { /* an unreadable project asks for nothing */ }
  }
  return out;
}

/** True when a start would make this folder a repository itself: nothing in it but what a file browser left (util/first_run_repo.ts). */
function emptyFolder(dir: string): boolean {
  try { return readdirSync(dir).every((f) => [".DS_Store", ".localized", "Thumbs.db", "desktop.ini"].includes(f)); } catch { return false; }
}

/** The whole screen. `cd` is set when the person named another folder: the next step then starts there. */
export async function nowScreen(dir: string, cd: string | null, env: Env = process.env): Promise<string> {
  const n = await nowIn(dir, env), go = (c: string): string => (cd && c.startsWith("loki") ? `cd ${/^[\w./~-]+$/.test(cd) ? cd : `'${cd.replaceAll("'", "'\\''")}'`} && ${c}` : c), lines: string[] = [];
  const first = n.needs[0], others = await elsewhere(dir, env);
  if (first) {
    lines.push("Needs you:", ...n.needs.slice(0, 3).map((x, i) => `  ${i + 1}. ${x.say}`), ...(n.needs.length > 3 ? [`  and ${n.needs.length - 3} more`] : []));
    if (n.working) lines.push(`Working: ${n.working}`);
    lines.push("", `Next: ${go(first.next)}`);
  } else if (n.working) lines.push(`Working: ${n.working}`, "Nothing needs you.", "", `Next: ${go("loki status --follow")}`);
  else {
    const facts = n.last === null && firstRunOpen({ env }) ? await roadFacts(env, dir) : null, road = facts ? roadNext(facts) : null, fix = road?.run && road.run !== "loki dashboard" ? road : null;
    if (facts && !fix && !facts.inRepo && !emptyFolder(dir)) lines.push("This folder is not a git repository. Go to one, or run git init here, or open the Hub:", "", "Next: loki dashboard");
    else lines.push(n.last ? `Nothing needs you. Last: ${n.last}` : fix ? fix.say : "Nothing needs you. No work was started here yet.", "", `Next: ${fix ? fix.run : go('loki "<what you want done>"')}`);
  }
  if (others.length) lines.push(`Also waiting for you in: ${others.join(", ")}`);
  return `${lines.join("\n")}\n`;
}
