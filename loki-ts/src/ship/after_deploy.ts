// Checks after a deploy (#1014): the health probe, the lines of the build's own app proof and the company's read-only scripts against the live address, and
// a watch on the company's own error count, declared numbers and availability (watched_numbers.ts). What each found is measured by code; whether to accept, hold or roll back is one question to a model that reads those findings, with a fixed
// rule when no model answers. New file: record.ts has the health probe only.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { recordDir, repoId } from "../util/repo_record.ts";
import { accessibilityFile, accessibilityLines, checkAccessibility, type AccessibilityResult } from "./accessibility.ts";
import { APP_PROOF_DIR, proofOfRun, rerunLine, type LineState } from "../features/app_proof.ts";
import { judge, type JudgeCtx } from "../features/opus_consult.ts";
import { NO_BROWSER } from "../util/own_browser.ts";
import { bindingReceipts } from "./gate.ts";
import type { Environment } from "./ledger.ts";
import { probeHealth as probe } from "./record.ts";
import { maskValues, runStep, secretsFor } from "./secrets.ts";
import type { ErrorsSpec, TargetSpec } from "./targets.ts";
import type { WriteLine } from "./preview_host.ts";
import { readField, watchAvailability, seriesOf, watchNumbers, type AvailabilityResult, type NumberResult } from "./watched_numbers.ts";

export interface HealthResult { status: "healthy" | "FAILED_HEALTH" | "unchecked"; url: string | null; http: number | null; attempts: number; note: string }
export interface ScriptResult { script: string; ok: boolean; exit: number; writes_refused: number; note: string }
export interface ErrorsResult { state: "watched" | "not connected" | "not read"; before: number | null; after: number | null; new_errors: number | null; allowed: number | null; window_s: number | null; note: string }
/** One line of the app proof on the live address. not_run: it says nothing about the live app, and why. */
export interface LineAfter { n: number; line: string; state: LineState | "not_run"; reason: string }
export interface LinesResult { run_id: string | null; lines: LineAfter[]; note: string; observation: "shown" | "partial" | "failed" | "unknown" }
/** lines is missing in a record made before 13.1. */
export interface PreviewWrites { state: WriteLine["state"]; lines: WriteLine[]; note: string; approved_by: string; target_sha256: string }
/** numbers and availability are there only for a target that declares them. */
export interface AfterDeploy { health: HealthResult; lines?: LinesResult; scripts: ScriptResult[]; errors: ErrorsResult; preview_writes?: PreviewWrites; numbers?: NumberResult[]; availability?: AvailabilityResult }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Asks the address until it answers 2xx, a bounded number of times (record.ts probeHealth). With no address the health is unchecked, never healthy. */
export async function probeHealth(url: string | null, env: NodeJS.ProcessEnv = process.env): Promise<HealthResult> {
  if (!url) return { status: "unchecked", url: null, http: null, attempts: 0, note: "no address is set for this environment, so nobody knows whether it answers" };
  const h = await probe(url, "", env);
  const http = h.code === "000" ? null : Number(h.code);
  return { status: h.ok ? "healthy" : "FAILED_HEALTH", url, http, attempts: h.attempts, note: http === null ? "did not answer" : `answered ${http}` };
}

const SCRIPT_MS = 300_000;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A door on this machine to the live address that only reads pass through. A script is given this address, so one that writes is refused by code. */
export function readOnlyDoor(live: string): { url: string; refused: () => number; writes: () => number; reads: () => number; close: () => void } {
  let refused = 0, writes = 0, reads = 0;
  const base = new URL(live);
  const under = base.pathname.replace(/\/$/, "");
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!READS.has(req.method)) {
        refused++;
        writes++;
        return new Response("refused: only reads reach the live app from an acceptance script\n", { status: 405 });
      }
      const asked = new URL(req.url);
      const to = new URL(base);
      to.pathname = under + asked.pathname;
      to.search = asked.search;
      const headers = new Headers(req.headers);
      headers.delete("host");
      try {
        const r = await fetch(to, { method: req.method, headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
        const back = new Headers(r.headers);
        back.delete("content-encoding");
        back.delete("content-length");
        const location = back.get("location") ?? "";
        if (location) {
          const next = URL.parse(location, String(to));
          if (!next || next.origin !== base.origin || (under && next.pathname !== under && !next.pathname.startsWith(under + "/"))) {
            refused++;
            await r.body?.cancel();
            return new Response("refused: the redirect leaves the checked app\n", { status: 403 });
          }
          // An origin-relative redirect can stay as it is. No redirect grants the script a direct address.
          const path = next.pathname.slice(under.length) || "/";
          if (under || !/^\/(?![\/\\])/.test(location)) back.set("location", `http://127.0.0.1:${server.port}${path}${next.search}`);
        }
        reads++;
        return new Response(r.body, { status: r.status, headers: back });
      } catch {
        return new Response("the live app did not answer\n", { status: 502 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, refused: () => refused, writes: () => writes, reads: () => reads, close: () => void server.stop(true) };
}

/** Runs each listed script with LOKI_LIVE_URL set to the read-only door. A script outside the repository, or one that tried to write, is not a pass. */
export async function runReadOnly(repoDir: string, live: string | null, scripts: readonly string[], secrets: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Promise<ScriptResult[]> {
  const out: ScriptResult[] = [];
  for (const script of scripts) {
    let file = "", inside = false;
    try {
      file = realpathSync(resolve(repoDir, script));
      inside = file.startsWith(`${realpathSync(repoDir)}/`) && statSync(file).isFile();
    } catch { /* no script in the checkout */ }
    if (!live || !inside) {
      out.push({ script, ok: false, exit: -1, writes_refused: 0, note: live ? "the script is not a file of this repository" : "no live address to run it against" });
      continue;
    }
    const door = readOnlyDoor(live);
    try {
      const r = await runStep(["bash", file], { cwd: repoDir, secrets, extra: { LOKI_LIVE_URL: door.url }, timeoutMs: SCRIPT_MS, env });
      const refused = door.refused();
      const last = (r.stderr.trim() || r.stdout.trim()).split("\n").pop()!.slice(0, 200);
      const writes = door.writes();
      out.push({ script, ok: r.code === 0 && refused === 0, exit: r.code, writes_refused: writes, note: writes ? `it tried to write ${writes} time(s) and was refused` : refused ? "a redirect outside the app was refused" : r.code === 0 ? "passed" : last || `exit ${r.code}` });
    } finally {
      door.close();
    }
  }
  return out;
}

/** Where the app proof of a build is, and the commit that proof names. */
export interface ProofAt { runDir: string; head: string }
/** The app proof of a commit whose build has no receipt that proves it: the newest run that sealed exactly this commit. */
export function proofAtCommit(repoDir: string, commit: string, env: NodeJS.ProcessEnv = process.env): ProofAt | null {
  const receipt = bindingReceipts(repoDir, env, commit)[0];
  return receipt ? proofAtReceipt(receipt) : null;
}
/** The same for a receipt that was checked already. A run seals the commit its proof was made of, which may be another one with the same files. */
export function proofAtReceipt(receipt: string): ProofAt | null {
  try {
    const head = (JSON.parse(readFileSync(receipt, "utf8")) as { head_sha?: unknown }).head_sha;
    return typeof head === "string" ? { runDir: dirname(receipt), head } : null;
  } catch {
    return null;
  }
}

/** The browser of this computer is missing or ended (a kept look ends with 3): no word about the live app, so no reason to hold or take back a deploy. */
const noBrowser = (kind: string, reason: string): boolean => kind === "browser" && (reason.startsWith(NO_BROWSER) || /^the script ended with exit code 3\b/.test(reason));
const readsOnly = (route: string): boolean => /^(?:(?:GET|HEAD|OPTIONS)\s+)?\/\S*$/.test(route);
/** Runs each kept line script of the build's app proof against the live address, behind the read-only door. The scripts were written by a model, so they get no
 *  secret and no write reaches the app. A line that has to write, or was not shown before the deploy, is not run and is never counted as passed. */
export async function runLines(at: ProofAt | null, live: string | null, logs: string): Promise<LinesResult> {
  const proof = at ? proofOfRun(at.runDir, at.head) : null;
  if (!at || !proof) return { run_id: null, lines: [], observation: "unknown", note: "this build has no app proof, so none of its own lines were checked (loki app-proof run)" };
  if (!live) return { run_id: basename(at.runDir), lines: [], observation: "unknown", note: "no live address to check the app's own lines against" };
  const lines: LineAfter[] = [];
  for (const l of proof.lines) {
    const say = (state: LineAfter["state"], reason: string): void => void lines.push({ n: l.n, line: l.line, state, reason });
    if (l.local.state !== "shown" || l.stub_out.result !== "fails") {
      say("not_run", "it was not shown before the deploy");
      continue;
    }
    if (!l.routes.every(readsOnly)) {
      say("not_run", "it writes, so it is not run on the live app");
      continue;
    }
    let door: ReturnType<typeof readOnlyDoor> | null = null;
    try {
      door = readOnlyDoor(live);
      const r = await rerunLine(at.runDir, l, door.url, { dir: logs });
      if (door.writes()) say("not_run", "it tried to write and was refused, so it says nothing about the live app");
      else if (door.refused()) say("not_run", "a redirect outside the app was refused");
      else if (r.state === "shown" && !door.reads()) say("not_run", "the script made no observed request to the app");
      else say(r.state === "not_runnable" && noBrowser(l.kind, r.reason) ? "not_run" : r.state, r.reason);
    } catch (e) { // the build is out there already: its record must still be written
      say("not_runnable", (e as Error).message);
    } finally {
      door?.close();
    }
  }
  const ran = lines.filter((l) => l.state !== "not_run");
  const left = lines.length - ran.length;
  const shown = ran.filter((l) => l.state === "shown").length;
  const observation = ran.some((l) => l.state === "not_shown") ? "failed" : !shown ? "unknown" : shown === lines.length ? "shown" : "partial";
  return { run_id: basename(at.runDir), lines, observation, note: `${shown} of ${ran.length} lines shown on the live address${left ? `; ${left} not run there` : ""}` };
}
/** The lines that ran and did not hold, or could not be run although they ran before the deploy. */
export const failedLines = (r: LinesResult | undefined): LineAfter[] => (r?.lines ?? []).filter((l) => l.state === "not_shown" || l.state === "not_runnable");
export const lineWords = (l: LineAfter): string => `line ${l.n} (${l.line.slice(0, 120)}) ${l.state === "not_shown" ? "does not hold on the live address" : l.state === "shown" ? "holds" : "could not be run on the live address"}: ${l.reason}`;

/** A separate result, never counted as observation of the deployed app. Require a signed proof bound to a verified build and every approved check. */
export async function checkPreviewWrites(repo: string, commit: string, approved: NonNullable<TargetSpec["preview_writes"]>, at: ProofAt | null, by: string, setup: string): Promise<PreviewWrites> {
  const lines: WriteLine[] = [];
  const result = (state: WriteLine["state"], note: string): PreviewWrites => ({ state, lines, approved_by: by, target_sha256: setup, note: `isolated preview fixture: ${note}` });
  try {
    const proof = at && proofOfRun(at.runDir, at.head);
    if (!at || !proof) return result("unknown", "no signed app proof for this verified build");
    const writes = proof.lines.filter((l) => l.routes.some((r) => !readsOnly(r)));
    if (writes.length !== approved.checks.length || !approved.checks.every((k) => writes.some((l) => l.script_sha256 === k))) return result("unknown", "the write checks differ from those approved");
    const { replayWrite } = await import("./preview_host.ts");
    const until = Date.now() + 60_000;
    for (const l of writes) {
      if (l.kind !== "http" || !l.script_sha256 || l.local.state !== "shown" || l.stub_out.result !== "fails") return result("unknown", `line ${l.n} has no proven HTTP check`);
      const script = readFileSync(join(at.runDir, APP_PROOF_DIR, `line-${l.n}.mjs`), "utf8");
      const line = replayWrite(repo, commit, approved, script, l.script_sha256, l.n, l.routes.filter((r) => !readsOnly(r)), until);
      lines.push(line);
      if (line.state !== "shown" || line.check !== l.script_sha256) return result(line.state === "failed" ? "failed" : "unknown", `line ${l.n}, ${line.reason}`);
    }
    return result("shown", `${lines.length} approved check(s) passed and failed with writes refused`);
  } catch {
    return result("unknown", "the signed check could not be read");
  }
}

/** The operator controls the monitor and limits. The host supplies only the candidate URL.
 * Counts refer to production orders assigned to the two builds over one fixed interval. */
interface TrialPolicy { url: string; target: string; prior: string; min_orders: number; window_s: number; max_exposure_bps: number; max_increase_bps: number }
export function trialPolicy(raw: string, target: string): TrialPolicy | null {
  try {
    const p = JSON.parse(raw) as TrialPolicy, url = new URL(p.url);
    const int = (n: number, least: number, most: number) => Number.isSafeInteger(n) && n >= least && n <= most;
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      p.target === target && typeof p.prior === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.prior) &&
      int(p.min_orders, 1, Number.MAX_SAFE_INTEGER) && int(p.window_s, 1, 3600) &&
      int(p.max_exposure_bps, 1, 9999) && int(p.max_increase_bps, 0, 9999) ? p : null;
  } catch { return null; }
}
interface Sample { commit: string; http: number; orders: number; failed: number; start: string; end: string }
export async function observeTrial(policy: TrialPolicy, candidate: string, preview: string) {
  const { target, prior, min_orders, max_exposure_bps, max_increase_bps } = policy;
  const t = Date.now(), start = new Date(t).toISOString(), end = new Date(t + policy.window_s * 1000).toISOString();
  const facts = { target, prior, start, end, min_orders, max_exposure_bps, max_increase_bps };
  const hold = (reason: string) => ({ ...facts, ok: false, reason });
  try {
    if (candidate === prior || new URL(preview).protocol !== "https:") return hold("Distinct builds and a secure trial URL are required.");
    const url = new URL(policy.url);
    url.search = new URLSearchParams({ target, start, end, candidate, prior }).toString();
    await sleep(policy.window_s * 1000);
    if (Date.now() < Date.parse(end)) return hold("The observation window is incomplete.");
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000), cache: "no-store" });
    if (!r.ok) return hold("The trial monitor is unavailable.");
    const report = await r.json() as { target: string; preview: string; production: boolean; trial: Sample; control: Sample };
    const valid = (s: Sample, commit: string) => s?.commit === commit && s.start === start && s.end === end &&
      Number.isInteger(s.http) && s.http >= 200 && s.http < 300 && Number.isSafeInteger(s.orders) && s.orders >= 1 &&
      Number.isSafeInteger(s.failed) && s.failed >= 0 && s.failed <= s.orders;
    const a = report.trial, b = report.control;
    if (report.production !== true || report.target !== target || report.preview !== preview || !valid(a, candidate) || !valid(b, prior))
      return hold("The monitor did not confirm both healthy production cohorts in the same window.");
    const result = { ...facts, trial_orders: a.orders, trial_failed: a.failed, control_orders: b.orders, control_failed: b.failed };
    const n = BigInt(a.orders), m = BigInt(b.orders);
    const reason = n * 10000n > BigInt(max_exposure_bps) * (n + m) ? "Trial exposure exceeds the limit."
      : Math.min(a.orders, b.orders) < min_orders ? "Too few orders in one or both cohorts."
      : (BigInt(a.failed) * m - BigInt(b.failed) * n) * 10000n > BigInt(max_increase_bps) * n * m ? "Trial failed order rate exceeds the allowed increase." : "";
    return { ...result, ok: !reason, reason: reason || "Trial outcomes are within the approved limits." };
  } catch { return hold("The trial monitor returned no usable comparison."); }
}

/** One reading of the company's error count: a JSON answer and the field in it (dots go deeper). Null when it cannot be read as a whole number. */
async function errorCount(spec: ErrorsSpec, secrets: Record<string, string>): Promise<number | null> {
  const v = await readField(spec.url, spec.field, secrets["MONITOR_TOKEN"]);
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** The count the deploy step reads through target.errors, read now. Null is "cannot tell", never 0: no count is connected, or it did not answer as a whole number.
 *  The token comes from the checks secrets of the target when a record directory is given, else from MONITOR_TOKEN of the environment. */
export async function readCount(target: TargetSpec, environment: Environment, env: NodeJS.ProcessEnv = process.env, recordDir?: string): Promise<number | null> {
  if (!target.errors) return null;
  let secrets: Record<string, string> = {};
  try {
    secrets = recordDir ? secretsFor({ recordDir, target: target.name, environment }, "checks", env) : env["MONITOR_TOKEN"] ? { MONITOR_TOKEN: env["MONITOR_TOKEN"] } : {};
  } catch {
    secrets = {};
  }
  return errorCount(target.errors, secrets);
}

/** Compare the cumulative count with the allowance over the measured interval. */
export function exceededErrorAllowance(spec: ErrorsSpec, before: number, after: number, elapsedMs: number): boolean {
  return after - before > (spec.max_new ?? 0) * elapsedMs / ((spec.window_s ?? 300) * 1000);
}

/** What the watch on a fix says, in the sentences the Hub card says too. */
export type Closing = { state: "live" | "stopped" | "still_happening" | "cannot_tell"; say: string; until?: string };
export function closingCheck(a: { live_at: string; now: string; window_h?: number; fired_since: number; before: number | null; after: number | null; count_read: boolean }): Closing {
  const h = a.window_h ?? 24;
  const until = new Date(Date.parse(a.live_at) + h * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const times = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
  if (a.fired_since > 0) return { state: "still_happening", say: `Still happening: the alert came ${times(a.fired_since, "time")} since the fix went live.` };
  if (Date.parse(a.now) < Date.parse(until)) return { state: "live", say: `The fix is live. Watching until ${until.slice(0, 16).replace("T", " ")} UTC.`, until };
  if (!a.count_read) return { state: "cannot_tell", say: `No alert came again in ${h} hours. Without an error count, recovery is unconfirmed.` };
  if (a.after === null) return { state: "cannot_tell", say: "Cannot tell: the error count could not be read." };
  if (a.before !== null && a.after > 0 && a.after >= a.before) return { state: "still_happening", say: `Still happening: ${a.before} errors before the fix, ${a.after} after.` };
  if (a.before === null && a.after > 0) return { state: "cannot_tell", say: `Cannot tell: no alert for it came again, but there are ${a.after} errors and the count before the fix was not read.` };
  if (a.after > 0) return { state: "stopped", say: `The alert stopped: it did not come again in ${h} hours. ${times(a.after, "error")} still counted, ${a.before} before the fix.` };
  return { state: "stopped", say: `Stopped: not seen again in ${h} hours (${a.before ?? "an unknown number of"} errors before, ${a.after} after).` };
}

const NOT_CONNECTED: ErrorsResult = { state: "not connected", before: null, after: null, new_errors: null, allowed: null, window_s: null, note: "no error count is connected for this target, so errors were not watched" };
/** Reads the error count before the deploy; the returned function waits out the window and reads it again. */
export async function watchErrors(spec: ErrorsSpec | undefined, secrets: Record<string, string>): Promise<() => Promise<ErrorsResult>> {
  if (!spec) return async () => NOT_CONNECTED;
  const before = await errorCount(spec, secrets);
  const window_s = spec.window_s ?? 300;
  const allowed = spec.max_new ?? 0;
  return async () => {
    await sleep(window_s * 1000);
    const after = await errorCount(spec, secrets);
    if (before === null || after === null) return { state: "not read", before, after, new_errors: null, allowed, window_s, note: "the error count could not be read, so nothing is known about new errors" };
    if (after < before) return { state: "not read", before, after, new_errors: null, allowed, window_s, note: "the counter fell during the watch, so the number of new errors is unknown" };
    const n = after - before;
    return { state: "watched", before, after, new_errors: n, allowed, window_s, note: `${n} new errors in ${window_s} seconds (${allowed} allowed)` };
  };
}

export const liveUrl = (t: TargetSpec, environment: Environment, deployed: string | null): string | null => t.url?.[environment] ?? deployed;
/** A rollback records the health address it asked as the installation's url, so health_path comes off again before that url is used as the live one. */
export const installedUrl = (t: TargetSpec, url: string | null): string | null => (url && t.health_path && t.health_path !== "/" && url.endsWith(t.health_path) ? url.slice(0, -t.health_path.length) || url : url);
export const healthUrl = (t: TargetSpec, live: string | null): string | null => (live ? live.replace(/\/$/, "") + (t.health_path ?? "") || live : null);

/** The accessibility of the live pages, against the prior build. A report only. */
export function checkLivePages(a: { repoDir: string; target: Pick<TargetSpec, "name">; environment: Environment; live: string | null; proof: ProofAt | null; logs: string; build: string | null; env: NodeJS.ProcessEnv }): Promise<AccessibilityResult> {
  return checkAccessibility({ repoDir: a.repoDir, live: a.live, proof: a.proof, build: a.build, keep: accessibilityFile(dirname(dirname(a.logs)), JSON.stringify([a.target.name, a.environment])), pageMs: SCRIPT_MS, env: a.env });
}

/** The same report for a deploy with no target, as lines for a person. Readings are compared by `where`: the command or preview host that put it there. */
export async function untargetedPages(a: { repoDir: string; where: string; live: string; proof: ProofAt | null; build: string | null; env: NodeJS.ProcessEnv }): Promise<string[]> {
  try {
    const logs = linesDir(recordDir(repoId(a.repoDir), a.env), "no-target");
    const said = accessibilityLines(await checkLivePages({ ...a, target: { name: `no target: ${a.where}` }, environment: "production", logs }));
    return a.build === null ? ["accessibility: which build answered is not confirmed, so this reading is filed under no commit.", ...said] : said;
  } catch (e) {
    return [`accessibility not checked: ${(e as Error).message}`];
  }
}

/** Every check, in order. The lines, the scripts and the window run only when the app answers. logs: where what the lines print is kept. */
export async function checkAfter(a: { repoDir: string; target: TargetSpec; live: string | null; proof: ProofAt | null; logs: string; secrets: Record<string, string>; errors: () => Promise<ErrorsResult>; env?: NodeJS.ProcessEnv }): Promise<AfterDeploy> {
  const env = a.env ?? process.env;
  const health = await probeHealth(healthUrl(a.target, a.live), env);
  const series = seriesOf(dirname(dirname(a.logs)), a.target.name, a.live);
  const watched = async (after: Promise<unknown>, skip?: string): Promise<Pick<AfterDeploy, "numbers" | "availability">> => {
    const spec = a.target.availability;
    const window_s = spec?.window_s ?? (a.target.errors ? a.target.errors.window_s ?? 300 : 0);
    const sampled = spec ? watchAvailability(spec, { url: healthUrl(a.target, a.live), window_s, series, env, skip }) : Promise.resolve(undefined);
    const [availability, numbers] = await Promise.all([
      sampled,
      a.target.numbers ? watchNumbers(a.target.numbers, { errors: a.target.errors, secrets: a.secrets, series, after: Promise.all([after, sampled]), skip }) : undefined,
    ]);
    return { ...(availability ? { availability } : {}), ...(numbers ? { numbers } : {}) };
  };
  if (health.status === "FAILED_HEALTH") return { health, lines: { run_id: null, lines: [], observation: "unknown", note: "the app did not answer, so its own lines were not checked" }, scripts: [], errors: { ...NOT_CONNECTED, state: "not read", note: "the app did not answer, so errors were not watched" }, ...(await watched(Promise.resolve(), "the app did not answer")) };
  const lines = await runLines(a.proof, a.live, a.logs);
  const scripts = await runReadOnly(a.repoDir, a.live, a.target.read_only_checks ?? [], a.secrets, env);
  const counted = a.errors();
  const [errors, more] = await Promise.all([counted, watched(counted)]);
  return { health, lines, scripts, errors, ...more };
}

export const ACTIONS = ["accept", "hold", "roll_back"] as const;
export type AfterAction = (typeof ACTIONS)[number];
export interface AfterDecision { action: AfterAction; reason: string; by: "model" | "rule" }

/** What the checks say with no model: a dead app goes back, a failed line or more errors than allowed is held, as is a declared number or
 *  availability that is past its limit or unknown; the rest is accepted. */
export function ruleDecision(c: AfterDeploy): AfterDecision {
  const failed = c.scripts.filter((s) => !s.ok);
  const line = failedLines(c.lines)[0];
  if (c.health.status === "FAILED_HEALTH") return { action: "roll_back", reason: `the app ${c.health.note}`, by: "rule" };
  if (c.preview_writes && c.preview_writes.state !== "shown") return { action: "hold", reason: c.preview_writes.note, by: "rule" };
  if (line) return { action: "hold", reason: lineWords(line), by: "rule" };
  if (failed.length) return { action: "hold", reason: `${failed[0]!.script}: ${failed[0]!.note}`, by: "rule" };
  if (c.errors.state === "watched" && c.errors.new_errors! > c.errors.allowed!) return { action: "roll_back", reason: c.errors.note, by: "rule" };
  if (c.errors.state === "not read") return { action: "hold", reason: c.errors.note, by: "rule" };
  const number = c.numbers?.find((n) => n.state === "over") ?? c.numbers?.find((n) => n.state !== "within");
  if (number) return { action: "hold", reason: number.note, by: "rule" };
  if (c.availability && c.availability.state !== "met") return { action: "hold", reason: c.availability.note, by: "rule" };
  if (c.health.status === "unchecked") return { action: "hold", reason: c.health.note, by: "rule" };
  return { action: "accept", reason: "the app answers and every check that ran passed", by: "rule" };
}

/** Accept, hold or roll back, read from the findings by a model. It may not accept over a check that failed: that is a measured fact, and a script's
 *  output is text from the live app, so no wording in it can open the next environment. */
export async function decideAfter(ctx: JudgeCtx, c: AfterDeploy, env: NodeJS.ProcessEnv = process.env): Promise<AfterDecision> {
  const rule = ruleDecision(c);
  const answer = await judge(ctx, {
    key: "after-deploy",
    question: 'A build was just deployed. From the measured checks below, should it be accepted, held for a person, or rolled back? Roll back when users are likely hurt now, hold when a person must look, accept when nothing measured speaks against it. Answer {"action":"accept|hold|roll_back","reason":"<one plain sentence naming the check>"}.',
    evidence: [`Health probe:\n${JSON.stringify(c.health)}`, `Lines of the app's own proof, run again on the live address:\n${JSON.stringify(c.lines ?? null)}`, `Read-only acceptance scripts:\n${JSON.stringify(c.scripts)}`, `New errors:\n${JSON.stringify(c.errors)}`,
      ...(c.numbers ? [`Declared numbers:\n${JSON.stringify(c.numbers)}`] : []), ...(c.availability ? [`Availability:\n${JSON.stringify(c.availability)}`] : [])],
    schema: (v) => {
      const a = v as { action?: unknown; reason?: unknown } | null;
      if (!(ACTIONS as readonly unknown[]).includes(a?.action) || typeof a?.reason !== "string" || !a.reason.trim()) return null;
      return { action: a.action as AfterAction, reason: maskValues(a.reason.replace(/\s+/g, " ").trim(), {}).slice(0, 300) };
    },
  }, env);
  if (!answer) return rule;
  if (answer.action === "accept" && rule.action !== "accept") return rule;
  return { ...answer, by: "model" };
}

/** Where what the lines of an app proof printed after a deploy is kept. */
export const linesDir = (recordDir: string, id: string): string => join(recordDir, "deploys", `${id}.lines`);
/** Where a deploy's judgments are kept. */
export const judgeDir = (recordDir: string, id: string): string => join(recordDir, "deploys", `${id}.judge`);
