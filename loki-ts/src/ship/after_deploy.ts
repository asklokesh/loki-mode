// Checks after a deploy (#1014): the health probe, the read-only acceptance scripts against the live address, and a watch on the company's own error
// count. What each found is measured by code; whether to accept, hold or roll back is one question to a model that reads those findings, with a fixed
// rule when no model answers. New file: the bash deploy has a health probe only.
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { judge, type JudgeCtx } from "../features/opus_consult.ts";
import type { Environment } from "./ledger.ts";
import { maskValues, runStep } from "./secrets.ts";
import type { ErrorsSpec, TargetSpec } from "./targets.ts";

export interface HealthResult { status: "healthy" | "FAILED_HEALTH" | "unchecked"; url: string | null; http: number | null; attempts: number; note: string }
export interface ScriptResult { script: string; ok: boolean; exit: number; writes_refused: number; note: string }
export interface ErrorsResult { state: "watched" | "not connected" | "not read"; before: number | null; after: number | null; new_errors: number | null; allowed: number | null; window_s: number | null; note: string }
export interface AfterDeploy { health: HealthResult; scripts: ScriptResult[]; errors: ErrorsResult }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const whole = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => (/^\d{1,6}$/.test(env[name] ?? "") ? Number(env[name]) : fallback);

/** Asks the address until it answers 2xx, a bounded number of times. With no address the health is unchecked, never healthy. */
export async function probeHealth(url: string | null, env: NodeJS.ProcessEnv = process.env): Promise<HealthResult> {
  if (!url) return { status: "unchecked", url: null, http: null, attempts: 0, note: "no address is set for this environment, so nobody knows whether it answers" };
  const attempts = Math.max(1, whole(env, "LOKI_DEPLOY_HEALTH_ATTEMPTS", 5));
  let http: number | null = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      http = r.status;
      await r.body?.cancel();
      if (r.ok) return { status: "healthy", url, http, attempts: i, note: `answered ${http}` };
    } catch {
      http = null;
    }
    if (i < attempts) await sleep(whole(env, "LOKI_DEPLOY_HEALTH_INTERVAL", 3) * 1000);
  }
  return { status: "FAILED_HEALTH", url, http, attempts, note: http === null ? "did not answer" : `answered ${http}` };
}

const SCRIPT_MS = 300_000;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A door on this machine to the live address that only reads pass through. A script is given this address, so one that writes is refused by code. */
export function readOnlyDoor(live: string): { url: string; refused: () => number; close: () => void } {
  let refused = 0;
  const base = new URL(live);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!READS.has(req.method)) {
        refused++;
        return new Response("refused: only reads reach the live app from an acceptance script\n", { status: 405 });
      }
      const asked = new URL(req.url);
      const to = new URL(base.pathname.replace(/\/$/, "") + asked.pathname + asked.search, base);
      const headers = new Headers(req.headers);
      headers.delete("host");
      try {
        const r = await fetch(to, { method: req.method, headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
        const back = new Headers(r.headers);
        back.delete("content-encoding");
        back.delete("content-length");
        return new Response(r.body, { status: r.status, headers: back });
      } catch {
        return new Response("the live app did not answer\n", { status: 502 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, refused: () => refused, close: () => void server.stop(true) };
}

/** Runs each listed script with LOKI_LIVE_URL set to the read-only door. A script outside the repository, or one that tried to write, is not a pass. */
export async function runReadOnly(repoDir: string, live: string | null, scripts: readonly string[], secrets: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Promise<ScriptResult[]> {
  const out: ScriptResult[] = [];
  for (const script of scripts) {
    const file = resolve(repoDir, script);
    const inside = file.startsWith(`${resolve(repoDir)}/`) && existsSync(file) && statSync(file).isFile();
    if (!live || !inside) {
      out.push({ script, ok: false, exit: -1, writes_refused: 0, note: live ? "the script is not a file of this repository" : "no live address to run it against" });
      continue;
    }
    const door = readOnlyDoor(live);
    try {
      const r = await runStep(["bash", file], { cwd: repoDir, secrets, extra: { LOKI_LIVE_URL: door.url }, timeoutMs: SCRIPT_MS, env });
      const refused = door.refused();
      const last = (r.stderr.trim() || r.stdout.trim()).split("\n").pop()!.slice(0, 200);
      out.push({ script, ok: r.code === 0 && refused === 0, exit: r.code, writes_refused: refused, note: refused ? `it tried to write ${refused} time(s) and was refused` : r.code === 0 ? "passed" : last || `exit ${r.code}` });
    } finally {
      door.close();
    }
  }
  return out;
}

/** One reading of the company's error count: a JSON answer and the field in it (dots go deeper). Null when it cannot be read as a whole number. */
async function errorCount(spec: ErrorsSpec, secrets: Record<string, string>): Promise<number | null> {
  const token = secrets["MONITOR_TOKEN"];
  try {
    const r = await fetch(spec.url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return null;
    let v: unknown = await r.json();
    for (const k of spec.field.split(".")) v = (v as Record<string, unknown> | null)?.[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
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
    const n = Math.max(0, after - before);
    return { state: "watched", before, after, new_errors: n, allowed, window_s, note: `${n} new errors in ${window_s} seconds (${allowed} allowed)` };
  };
}

export const liveUrl = (t: TargetSpec, environment: Environment, deployed: string | null): string | null => t.url?.[environment] ?? deployed;
export const healthUrl = (t: TargetSpec, live: string | null): string | null => (live ? live.replace(/\/$/, "") + (t.health_path ?? "") || live : null);

/** All three checks, in order. The scripts and the window run only when the app answers. */
export async function checkAfter(a: { repoDir: string; target: TargetSpec; live: string | null; secrets: Record<string, string>; errors: () => Promise<ErrorsResult>; env?: NodeJS.ProcessEnv }): Promise<AfterDeploy> {
  const env = a.env ?? process.env;
  const health = await probeHealth(healthUrl(a.target, a.live), env);
  if (health.status === "FAILED_HEALTH") return { health, scripts: [], errors: { ...NOT_CONNECTED, state: "not read", note: "the app did not answer, so errors were not watched" } };
  const scripts = await runReadOnly(a.repoDir, a.live, a.target.read_only_checks ?? [], a.secrets, env);
  return { health, scripts, errors: await a.errors() };
}

export const ACTIONS = ["accept", "hold", "roll_back"] as const;
export type AfterAction = (typeof ACTIONS)[number];
export interface AfterDecision { action: AfterAction; reason: string; by: "model" | "rule" }

/** What the checks say with no model: a dead app goes back, a failed line or more errors than allowed is held, the rest is accepted. */
export function ruleDecision(c: AfterDeploy): AfterDecision {
  const failed = c.scripts.filter((s) => !s.ok);
  if (c.health.status === "FAILED_HEALTH") return { action: "roll_back", reason: `the app ${c.health.note}`, by: "rule" };
  if (failed.length) return { action: "hold", reason: `${failed[0]!.script}: ${failed[0]!.note}`, by: "rule" };
  if (c.errors.state === "watched" && c.errors.new_errors! > c.errors.allowed!) return { action: "roll_back", reason: c.errors.note, by: "rule" };
  if (c.errors.state === "not read") return { action: "hold", reason: c.errors.note, by: "rule" };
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
    evidence: [`Health probe:\n${JSON.stringify(c.health)}`, `Read-only acceptance scripts:\n${JSON.stringify(c.scripts)}`, `New errors:\n${JSON.stringify(c.errors)}`],
    schema: (v) => {
      const a = v as { action?: unknown; reason?: unknown } | null;
      if (!(ACTIONS as readonly unknown[]).includes(a?.action) || typeof a?.reason !== "string" || !a.reason.trim()) return null;
      return { action: a.action as AfterAction, reason: maskValues(a.reason.replace(/\s+/g, " ").trim(), {}).slice(0, 300) };
    },
  }, env);
  if (!answer) return rule;
  const failed = c.health.status === "FAILED_HEALTH" || c.scripts.some((s) => !s.ok) || (c.errors.new_errors ?? 0) > (c.errors.allowed ?? Infinity);
  if (answer.action === "accept" && failed) return rule;
  return { ...answer, by: "model" };
}

/** Where a deploy's judgments are kept. */
export const judgeDir = (recordDir: string, id: string): string => join(recordDir, "deploys", `${id}.judge`);
