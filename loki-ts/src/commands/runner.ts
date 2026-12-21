// `loki runner`: a machine that is always on takes work from the Hub and keeps at it while the laptop is closed (#955, #828, docs/runner.md). It is the queue
// worker of commands/queue.ts (`loki queue work --any-repo`) under one name, with what a runner adds kept in util/runner_work.ts: a restart goes on with the
// item it held, a stop names who gave it, a run handed over keeps its record.
//   loki runner start [--once] [--no-pr] [--max-total-cost <usd>]   take work from the Hub until stopped
//   loki runner give [<run id>] [--no-pr]                           hand this folder's run to a runner; it goes on there
//   loki runner listen [--port <n>] [--host <h>]                    start work, answer, approve and stop from team chat and the tracker
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlInject, Cp } from "./queue.ts";
import type { StopOrder } from "../util/run_control.ts";

const USAGE = `usage: loki runner start [--once] [--no-pr] [--max-total-cost <usd>]
       loki runner give [<run id>] [--no-pr]
       loki runner listen [--port <n>] [--host <address>]
`;
const say = (s: string): void => void process.stdout.write(`${s}\n`);
const warn = (s: string): void => void process.stderr.write(`loki runner: ${s}\n`);

/** The person at this command line, as a run's record names them (util/run_identity.ts actorOf). */
export async function commandLinePerson(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<StopOrder> {
  const { actorOf } = await import("../util/run_identity.ts");
  return { by: actorOf(repoDir, null, env).who ?? "the person at this machine", from: "cli" };
}

/** The file that says a run of this folder goes on elsewhere (util/run_outputs.ts isDiscarded reads it, so nothing here goes on with it too). */
export const GIVEN_FILE = "given.json";
export interface Given { item_id: string; hub: string; run_link: string; at: string }
export function readGiven(runDir: string): Given | null {
  try { return JSON.parse(readFileSync(join(runDir, GIVEN_FILE), "utf8")) as Given; } catch { return null; }
}

/** What `loki start` says instead of starting: a run of this goal was handed to a runner and its item is still open there. null when none was, when it has
 *  ended, or when the Hub cannot be asked (the start then reads this folder's own record, as before). */
export async function onRunner(runDirs: readonly (string | null | undefined)[], env: NodeJS.ProcessEnv = process.env): Promise<Given | null> {
  const given = runDirs.map((d) => (d ? readGiven(d) : null)).findLast((g) => g !== null);
  if (!given) return null;
  const cp = await (await import("./queue.ts")).controlPlane(env, fetch);
  if (typeof cp === "string") return null;
  try {
    const r = await cp.call("GET", `/v1/queue/items/${encodeURIComponent(given.item_id)}`);
    const state = (r.body["item"] as { state?: unknown } | undefined)?.state;
    return state === "queued" || state === "leased" ? given : null;
  } catch { return null; }
}

/** Stops this folder's live run and waits until its process is gone, so its record is closed before it moves. */
async function settle(runDir: string, runId: string, order: StopOrder, waitMs: number): Promise<string | null> {
  const { stopRunNow } = await import("../util/run_control.ts"), { processStartTime, runOwnerAlive } = await import("../util/run_pid.ts");
  if (!runOwnerAlive(runDir)) return null;
  const r = stopRunNow(runDir, runId, order);
  if (!r.ok) return r.reason;
  const until = Date.now() + waitMs;
  const alive = (): boolean => processStartTime(r.pid) !== null; // the process, not its run.pid: it puts the checkout back on its branch after it removes that
  while (alive() && Date.now() < until) await new Promise((x) => setTimeout(x, 200));
  return alive() ? `run ${runId} did not stop within ${Math.round(waitMs / 1000)} seconds` : null;
}

export async function giveRun(args: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd(), fetchImpl: typeof fetch = fetch): Promise<number> {
  const noPr = args.includes("--no-pr"), odd = args.find((a) => a.startsWith("-") && a !== "--no-pr"), named = args.find((a) => !a.startsWith("-"));
  if (odd || args.filter((a) => !a.startsWith("-")).length > 1) { process.stderr.write(USAGE); return 2; }
  const { safeGit } = await import("../util/safe_git.ts");
  let repoDir: string;
  try { repoDir = safeGit(cwd, ["rev-parse", "--show-toplevel"]).trim(); } catch { warn("this is not a git repository"); return 2; }
  const q = await import("./queue.ts");
  const cp = await q.controlPlane(env, fetchImpl);
  if (typeof cp === "string") { warn(`${cp}. Nothing was handed over; the run stays here`); return 1; }

  const { liveRun } = await import("../util/run_control.ts"), ro = await import("../util/run_outputs.ts"), root = join(repoDir, ".loki", "runs");
  const live = liveRun(root), runId = named ?? live?.id ?? ro.findInterrupted(repoDir, undefined, true)?.runId;
  if (!runId) { warn("there is no run to hand over in this folder; start one, or start the goal from the Hub"); return 3; }
  const runDir = join(root, runId);
  const already = readGiven(runDir);
  if (already) { say(await onRunner([runDir], env) ? `Run ${runId} already runs on the runner: ${already.run_link}` : `Run ${runId} was handed to a runner before; what became of it: ${already.run_link}`); return 0; }
  const stuck = await settle(runDir, runId, await commandLinePerson(repoDir, env), 60_000);
  if (stuck !== null) { warn(`${stuck}. Nothing was handed over`); return 1; }

  const why: { reason?: string } = {}, it = ro.findInterrupted(repoDir, runId, true, why);
  if (!it) { warn(`run ${runId} has nothing left to go on with${why.reason ? ` (${why.reason})` : ""}`); return 3; }
  if (it.phase === "publish") { warn(`run ${runId} is finished and only its pull request is left: loki start --resume ${runId} opens it from here`); return 3; }
  await sealFirst(runDir, runId, it.events);
  const sent = await sendRun({ repoDir, runId, runDir, events: it.events, cp, env, noPr });
  if ("fail" in sent) { warn(`${sent.fail}. The run stays here: loki start --resume ${runId}`); return 1; }
  writeFileSync(join(runDir, GIVEN_FILE), `${JSON.stringify(sent.given)}\n`);
  say(`Run ${runId} goes on on the runner; this machine can be closed.`);
  say(`  See it:  ${sent.given.run_link}`);
  say(`  Stop it: loki stop ${runId}`);
  return 0;
}

type Events = import("../engine10/types.ts").EventEnvelope[];
/** A run stopped before this machine ever signed a receipt has an end nobody sealed. A runner that has a key would read that as a removed seal and refuse the
 *  run, so the key is made now and the log sealed as this machine left it. A log that was sealed, or should have been, is left alone. */
async function sealFirst(runDir: string, runId: string, events: Events): Promise<void> {
  const { loadSigningKey } = await import("../util/receipt_signer.ts");
  if (events.at(-1)?.type !== "run.completed" || events.some((e) => e.type === "log.sealed") || loadSigningKey(false) !== null) return;
  if (loadSigningKey(true) === null) return;
  const { SupervisorLog } = await import("../engine10/supervisor.ts");
  new SupervisorLog(join(runDir, "events.jsonl"), runId).sealLog();
}
/** Puts the run's branch and its record on origin and one item in the queue that names them. */
async function sendRun(o: { repoDir: string; runId: string; runDir: string; events: Events; cp: Cp; env: NodeJS.ProcessEnv; noPr: boolean }): Promise<{ given: Given } | { fail: string }> {
  const { readOriginUrl, githubRepoFromUrl } = await import("../util/engine_origin.ts"), { partOriginOk } = await import("../../../packages/control-plane/src/server/routes/queue.ts");
  const origin = readOriginUrl(o.repoDir);
  if (!origin) return { fail: "this repository has no origin remote, so a runner could not get the run" };
  if (!partOriginOk(origin)) return { fail: "the origin remote is not an address a runner can take (https, ssh or an absolute path, with no credential in it)" };
  const { safeGit } = await import("../util/safe_git.ts"), gi = await import("../util/group_integrate.ts"), ir = await import("./issues_run.ts"), cf = await import("../e10ext/commit_filter.ts");
  const { fold } = await import("../engine10/events.ts");
  const branch = `loki/${o.runId}`, folded = fold(o.events), intake = folded.stages["intake"]?.data as Record<string, unknown> | undefined;
  const { currentBranch } = await import("../e10ext/stop_restore.ts");
  if (currentBranch(o.repoDir) === branch) cf.commitUnsealedWork(true, o.repoDir, { ...o.env }, o.runId, intake); // a run that was killed left its work uncommitted here; one that was stopped has it on its branch
  let head: string;
  try { head = safeGit(o.repoDir, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]).trim(); } catch { return { fail: `its branch ${branch} is gone` }; }
  const idn = ir.managedIdentity(ir.checkoutBase(o.repoDir, o.env));
  if (!idn.ok) return { fail: idn.error };
  const pr = await import("../engine10/stages/pr.ts"), base = typeof intake?.["base_sha"] === "string" ? intake["base_sha"] : null;
  const scan = await pr.scanBeforePush({ repoDir: o.repoDir, base, ref: `refs/heads/${branch}`, branch });
  if (scan.refusal) return { fail: (await import("../engine10/stages/seal.ts")).secretPushLine({ ...scan.refusal, command: `git push origin ${branch}` }) };
  if (scan.note) process.stderr.write(pr.pushScanNoteLine(scan.note, branch));
  const evidence = `refs/loki/evidence/${o.runId}`;
  const ev = await gi.evidenceCommit(o.repoDir, o.runId, head, ["-c", `user.name=${idn.name}`, "-c", `user.email=${idn.email}`]);
  if ("why" in ev) return { fail: ev.why };
  const before = await gi.remoteTip(o.repoDir, origin, `refs/heads/${branch}`, o.env);
  if (before === null) return { fail: `origin ${origin} cannot be read` };
  const pushed = await gi.pushAttemptResult(o.repoDir, origin, { branch, evidence }, before, head, ev.sha, o.env);
  if (!pushed.ok) return { fail: pushed.why };

  const { runSource } = await import("../../../packages/control-plane/src/shipper/ship.ts"), { signingKeyClaim } = await import("../e10ext/runner_report.ts");
  const key = await signingKeyClaim(), source = runSource(o.runDir, o.repoDir);
  const change = o.events.find((e) => e.type === "run.started")?.data["change_id"], repo = githubRepoFromUrl(origin)?.toLowerCase().replace(/\.git$/, "") ?? await (await import("./queue.ts")).checkoutRepo(o.repoDir, o.env);
  const resume = { run_id: o.runId, origin, branch, evidence, head, source, ...(typeof change === "string" ? { change_id: change } : {}), ...(key ? { signer: { kid: key.kid, x: key.jwk.x } } : {}), ...(o.noPr ? { no_pr: true } : {}) };
  let r: { status: number; body: Record<string, unknown> };
  try { r = await o.cp.call("POST", "/v1/queue/items", { kind: "start", ref: `run:${o.runId}`, repo, request: { resume }, dedupe_key: `run:${o.runId}:${head.slice(0, 12)}` }); } catch (e) { return { fail: `the Hub did not answer (${e instanceof Error ? e.message : String(e)})` }; }
  if (r.status !== 200 && r.status !== 201) return { fail: `the Hub refused the run (HTTP ${r.status}${typeof r.body["error"] === "string" ? `: ${r.body["error"]}` : ""})` };
  return { given: { item_id: String((r.body["item"] as { id?: unknown })?.id ?? ""), hub: o.cp.url, run_link: `${o.cp.url}/#/runs/${source}/${o.runId}`, at: new Date().toISOString() } };
}

/** `loki stop <run id>` for a run that is not alive in this folder: the Hub stops it on the runner it is on. */
export async function stopElsewhere(runId: string, order: StopOrder, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; say: string } | { ok: false; say: string }> {
  const { controlPlane } = await import("./queue.ts");
  const cp = await controlPlane(env, fetchImpl);
  if (typeof cp === "string") return { ok: false, say: `run ${runId} is not running in this folder, and no Hub could be asked: ${cp}` };
  try {
    const found = await cp.call("GET", `/v1/runs/${encodeURIComponent(runId)}`), source = found.body["source_id"];
    if (found.status === 200 && typeof source === "string") {
      const r = await cp.call("POST", `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(runId)}/stop`, order);
      return r.status === 200 ? { ok: true, say: String(r.body["sentence"] ?? `Stopped run ${runId}`) } : { ok: false, say: `the Hub did not stop run ${runId}: ${String(r.body["error"] ?? `HTTP ${r.status}`)}` };
    }
    return { ok: false, say: `the Hub knows no run ${runId}` };
  } catch (e) { return { ok: false, say: `the Hub did not answer (${e instanceof Error ? e.message : String(e)})` }; }
}

export async function runRunner(args: readonly string[], inject: ControlInject = {}): Promise<number> {
  const [verb, ...rest] = args;
  if (rest.some((a) => a === "--help" || a === "-h")) { process.stdout.write(USAGE); return 0; }
  if (verb === "give") return giveRun(rest, inject.env, inject.cwd, inject.fetchImpl);
  if (verb === "listen") return (await import("../features/runner_entry.ts")).runListen(rest, inject.env ?? process.env);
  if (verb !== "start") {
    const asked = verb === undefined || verb === "help" || verb === "--help" || verb === "-h";
    (asked ? process.stdout : process.stderr).write(USAGE);
    return asked ? 0 : 2;
  }
  const env = { ...(inject.env ?? process.env), LOKI_QUEUE: "control" };
  process.env.LOKI_QUEUE = "control";
  mkdirSync(join(inject.cwd ?? process.cwd(), ".loki"), { recursive: true });
  const { controlPlane, runQueue } = await import("./queue.ts");
  const cp = await controlPlane(env, inject.fetchImpl ?? fetch);
  if (typeof cp === "string") { warn(`${cp}. Set LOKI_CONTROL_URL to your Hub and LOKI_CONTROL_TOKEN to its token (docs/runner.md)`); return 1; }
  say(`Taking work from the Hub at ${cp.url}. Stop this runner at any time: it goes on with what it held when it starts again.`);
  if (!existsSync(join(inject.cwd ?? process.cwd(), ".loki", "runner"))) warn("first start here: keep this folder and ~/.loki on a volume, so a restart goes on with what was running");
  return runQueue(["work", "--any-repo", ...rest], { control: { ...inject, env } });
}
