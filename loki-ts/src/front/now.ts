// `loki` alone at a terminal: what needs the person now and the one next step, from the records on this machine. No server is started and nothing is written.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { discoverControlUrl, instancePath, NEEDS_PAGE } from "../../../packages/control-plane/src/shipper/discover.ts";
import { knownFolders, summarize } from "../commands/run_status.ts";
import { programStatus } from "../commands/status.ts";
import { fold, questionOf, readEvents } from "../engine10/events.ts";
import { asksPerson, labelOf } from "../engine10/hold_labels.ts";
import { formatDuration, plainLine } from "../engine10/output.ts";
import { slugOnHost } from "../util/code_host.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { firstRunOpen, roadNext, type RoadFacts } from "../util/first_label.ts";
import { readOutcomes, recordDir, repoId, repoRuns } from "../util/repo_record.ts";
import { readRunControl } from "../util/run_control.ts";
import { resultOfRun, statusNextStep } from "../util/run_outputs.ts";
import { runOwnerAlive } from "../util/run_pid.ts";

type Env = NodeJS.ProcessEnv;
export interface Need { say: string; next: string; /** the run it is about, so the Hub's card for it is not listed a second time */ run?: string }
export interface Now { needs: Need[]; working: string | null; last: string | null; blocked: { run: string; choices: number } | null; paused: boolean; merged: string[] }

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
  const out: Now = { needs: [], working: null, last: null, blocked: null, paused: false, merged: [] }, at = Date.now(), seen = new Set<string>();
  const goal = await programStatus(dir, env, at).catch(() => null);
  // a stopped goal takes no answer until it is started again, and a bare start does not do that
  const halted = goal?.status.wanted === "stopped" ? `loki start --program '${goal.status.goal.replaceAll("'", "'\\''")}'` : null;
  for (const q of goal?.status.questions ?? []) out.needs.push({ say: `A part of "${plainLine(goal!.status.goal, 80)}" asks: ${plainLine(q.question, 200)}`, next: halted ?? q.answer_with, run: q.run_id });
  let ended: ReturnType<typeof readOutcomes> = new Map();
  try { ended = readOutcomes(recordDir(repoId(dir), env)); } catch { /* no record yet */ }
  for (const r of repoRuns(dir, undefined, env).reverse().slice(0, look)) {
    const events = readEvents(join(r.dir, "events.jsonl"));
    if (events.length === 0) continue;
    const s = summarize(r.id, events, dirname(r.dir), at), task = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["task"];
    const name = s.ref ?? (typeof task === "string" ? plainLine(task, 80) : r.id);
    if (seen.has(name)) continue;
    seen.add(name);
    if (ended.get(r.id)?.state === "merged" && out.merged.length < 3) out.merged.push(name);
    if (runOwnerAlive(r.dir)) {
      if (readRunControl(r.dir) === "pause") { out.paused = true; out.needs.push({ say: `Paused: ${name}`, next: "loki resume", run: r.id }); }
      else out.working ??= `${name}${s.stage ? `, ${s.stage}` : ""}, ${formatDuration(s.elapsed_s ?? 0)}`;
      continue;
    }
    if (s.blockers.length) {
      const card = questionOf(events), many = card?.choices ?? [];
      out.blocked ??= { run: r.id, choices: many.length };
      if ((await import("../features/blocked_answer.ts")).answerWaits(env, resolve(r.dir, "../../.."), r.id)) { out.needs.push({ say: `You answered the question about ${name} on the Hub. The run has not gone on with it yet`, next: `loki answer ${r.id}`, run: r.id }); continue; }
      out.needs.push({ say: [`A question about ${name}: ${card?.summary ?? plainLine(s.blockers[0]!.replace(/^spec_conflict: /, ""), 240)}`, ...many.map((c, i) => `     ${i + 1}  ${c}`)].join("\n"), next: `loki answer ${r.id} ${many.length ? "--choice <number>" : '"<your answer>"'}`, run: r.id });
      continue;
    }
    const done = fold(events).run.completed, result = done ? resultOfRun(r.dir, r.id) : null, old = at - Date.parse(events.at(-1)!.ts) > FRESH_MS;
    if (result) out.last ??= `${name}: ${labelOf(result.label).words}`;
    if (old || ["merged", "closed"].includes(ended.get(r.id)?.state ?? "")) continue;
    const answered = result?.who === "you" && result.left.every(asksPerson) ? await (await import("../features/blocked_answer.ts")).reviewAnswered(r.id, r.dir, result.left) : null;
    if (answered?.said) out.needs.push({ say: `${name}: ${plainLine(answered.said, 240)}. No run has worked on that yet`, next: s.ref ? `loki start ${s.ref}` : `loki status ${r.id}`, run: r.id });
    else if (answered) { if (result!.pr_url) out.needs.push({ say: `${name}: you accepted what was asked. The pull request is yours to look at`, next: result!.pr_url, run: r.id }); }
    else if (result?.who === "you") out.needs.push({ say: `${name}: ${labelOf(result.label).words}. ${plainLine(result.next.say, 240)}`, next: result.next.command ?? result.pr_url ?? `loki status ${r.id}`, run: r.id });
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
      out.needs.push({ say: `Stopped before its end: ${name}`, next, run: r.id });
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

/** Other folders on this machine where something waits for the person, read from their newest runs; `unread` counts the folders not looked into, which is not the same as nothing there. */
async function elsewhere(here: string, env: Env, shown: ReadonlySet<string | undefined>): Promise<{ waiting: string[]; unread: number }> {
  const waiting: string[] = [], real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  // newest work first, so the folders past the limit are the longest idle
  const at = (p: string): number => { try { return statSync(join(p, ".loki", "runs")).mtimeMs; } catch { return 0; } };
  const mine = real(here), others = knownFolders(env).filter((x) => existsSync(x.path) && real(x.path) !== mine).map((x) => ({ path: x.path, at: at(x.path) })).sort((x, y) => y.at - x.at);
  let unread = Math.max(0, others.length - 12);
  // another checkout of this repository reads the same record: what is already listed here is not listed again
  for (const p of others.slice(0, 12)) {
    try { if ((await nowIn(p.path, env, 3)).needs.some((x) => x.run === undefined || !shown.has(x.run))) waiting.push(p.path); } catch { unread++; }
  }
  return { waiting, unread };
}

interface HubAsk { title: string; repo: string | null; run?: { run_id: string } | null; goal?: { run_id: string | null } | null }
/** What the Hub holds for this person (GET /v1/needs, the list its main screen shows). null: no Hub was used here. asks null: what waits there is unknown (no answer, or `refused`).
 *  others: what waits on other people, for a sign-in that may answer nothing. */
async function hubAsks(env: Env): Promise<{ url: string | null; asks: HubAsk[] | null; total: number; others?: number; refused?: boolean } | null> {
  if (env.LOKI_CONTROL === "0") return null;
  const url = await discoverControlUrl(env).catch(() => null);
  if (url === null) return env.LOKI_CONTROL_URL || existsSync(instancePath(env)) ? { url: null, asks: null, total: 0 } : null;
  try {
    const res = await fetch(`${url}/v1/needs`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(3000) });
    if (res.status === 401 || res.status === 403) return { url, asks: null, total: 0, refused: true };
    const body = (await res.json()) as { queue?: HubAsk[]; total?: unknown; others?: unknown; can?: { answer?: boolean } };
    if (!res.ok || !Array.isArray(body.queue) || typeof body.total !== "number") return { url, asks: null, total: 0 };
    if (body.can?.answer === false) return { url, asks: [], total: 0, others: typeof body.others === "number" ? body.others : 0 };
    return { url, asks: body.queue, total: body.total };
  } catch { return { url, asks: null, total: 0 }; }
}

/** The next tasks of this folder's file queue. With the Hub's queue on, they are the Hub's to say. */
async function queuedIn(dir: string, env: Env): Promise<string[]> {
  const q = await import("../commands/queue.ts");
  return q.queueControlOn(env) ? [] : q.readQueue(join(dir, ".loki")).map((i) => i.ref);
}

/** True when a start would make this folder a repository itself: nothing in it but what a file browser left (util/first_run_repo.ts). */
function emptyFolder(dir: string): boolean {
  try { return readdirSync(dir).every((f) => [".DS_Store", ".localized", "Thumbs.db", "desktop.ini"].includes(f)); } catch { return false; }
}

/** The whole screen. `cd` is set when the person named another folder: the next step then starts there. */
export async function nowScreen(dir: string, cd: string | null, env: Env = process.env): Promise<string> {
  const n = await nowIn(dir, env), go = (c: string): string => (cd && c.startsWith("loki") ? `cd ${/^[\w./~-]+$/.test(cd) ? cd : `'${cd.replaceAll("'", "'\\''")}'`} && ${c}` : c), lines: string[] = [];
  const first = n.needs[0], others = await elsewhere(dir, env, new Set(n.needs.map((x) => x.run))), hub = await hubAsks(env), queued = await queuedIn(dir, env);
  // what the lines above already say is not said twice
  const said = new Set(n.needs.map((x) => x.run)), asks = (hub?.asks ?? []).filter((a) => !said.has(a.run?.run_id ?? a.goal?.run_id ?? ""));
  const onHub = hub?.asks ? Math.max(0, hub.total - (hub.asks.length - asks.length)) : 0;
  const hubLines = onHub ? [...asks.slice(0, 3).map((a, i) => `  ${i + 1}. ${plainLine(a.title, 200)}${a.repo ? ` (${plainLine(a.repo, 80)})` : ""}`), ...(onHub > Math.min(asks.length, 3) ? [`  and ${onHub - Math.min(asks.length, 3)} more`] : [])] : [];
  // nothing is claimed beyond what was read
  const none = onHub || others.waiting.length || others.unread || (hub && !hub.asks) ? "Nothing here needs you." : "Nothing needs you.";
  const known = [...(n.merged.length ? [`Merged: ${n.merged.join(", ")}`] : []), ...(queued.length ? [`Queued next: ${queued.slice(0, 3).join(", ")}${queued.length > 3 ? ` and ${queued.length - 3} more` : ""}`] : [])];
  if (first) {
    lines.push("Needs you:", ...n.needs.slice(0, 3).map((x, i) => `  ${i + 1}. ${x.say}`), ...(n.needs.length > 3 ? [`  and ${n.needs.length - 3} more`] : []));
    if (hubLines.length) lines.push(`Also waiting for you on the Hub (${onHub}):`, ...hubLines);
    if (n.working) lines.push(`Working: ${n.working}`);
    if (n.last) lines.push(`Last finished: ${n.last}`);
    lines.push(...known, "", `Next: ${go(first.next)}`);
  } else if (hubLines.length) {
    lines.push("Needs you, on the Hub:", ...hubLines);
    if (n.working) lines.push(`Working: ${n.working}`);
    if (n.last) lines.push(`Last finished: ${n.last}`);
    lines.push(...known, "", "Next: loki dashboard");
  } else if (n.working) lines.push(`Working: ${n.working}`, none, ...(n.last ? [`Last finished: ${n.last}`] : []), ...known, "", `Next: ${go("loki status --follow")}`);
  else {
    const facts = n.last === null && firstRunOpen({ env }) ? await roadFacts(env, dir) : null, road = facts ? roadNext(facts) : null, fix = road?.run && road.run !== "loki dashboard" ? road : null;
    if (facts && !fix && !facts.inRepo && !emptyFolder(dir)) lines.push("This folder is not a git repository. Go to one, or run git init here, or open the Hub:", "", "Next: loki dashboard");
    else lines.push(n.last ? `${none} Last: ${n.last}` : fix ? fix.say : `${none} No work was started here yet.`, ...known, "", `Next: ${fix ? fix.run : go('loki "<what you want done>"')}`);
  }
  if (others.waiting.length) lines.push(`Also waiting for you in: ${others.waiting.join(", ")}`);
  if (others.unread) lines.push(`Not looked into: ${others.unread} other folder${others.unread === 1 ? "" : "s"} (loki runs lists their runs)`);
  if (hub?.others) lines.push(`On the Hub, ${hub.others} thing${hub.others === 1 ? " waits" : "s wait"} on other people.`);
  if (hub?.asks && hub.url) lines.push(`Hub: ${hub.url}/${NEEDS_PAGE}`);
  else if (hub?.refused) lines.push(`The Hub does not let this sign-in read what waits there, so it is unknown.`);
  else if (hub) lines.push(`The Hub did not answer, so what waits there is unknown.${env.LOKI_CONTROL_URL ? " Check LOKI_CONTROL_URL." : " To start it: loki dashboard"}`);
  return `${lines.join("\n")}\n`;
}
