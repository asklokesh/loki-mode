// Which driver a run's boxes use, and the least isolation it will accept. LOKI_BOX_DRIVER unset or unknown is the host: today's folder and today's
// container path decide as before, and this file opens nothing. A runner or queue worker asks for more: workerBoxDefault.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Isolation as RanIn } from "../lease_identity.ts";
import { containerAvailable, parseIsolation, sessionBoundary, type ContainerProbe } from "../providers.ts";
import { containerDriver, isolationOf, type BoxLimits } from "./container.ts";
import { boxNamespace, kubeFetch } from "./cluster_view.ts";
import { kubernetesDriver } from "./kubernetes.ts";
import { installId } from "./labels.ts";
import type { BoxDriver, Isolation } from "./types.ts";

export function boxDriverName(env: NodeJS.ProcessEnv = process.env): "host" | "container" | "kubernetes" {
  const v = (env["LOKI_BOX_DRIVER"] ?? "").trim();
  return v === "container" || v === "kubernetes" ? v : "host";
}
const RANK: Record<Isolation, number> = { none: 0, container: 1, "user-space-kernel": 2, microvm: 3, vm: 4 };
/** LOKI_BOX_REQUIRE_ISOLATION; unset, "none" or unknown: no level is required. */
export function requiredIsolation(env: NodeJS.ProcessEnv = process.env): Isolation | null {
  const v = (env["LOKI_BOX_REQUIRE_ISOLATION"] ?? "").trim();
  return v in RANK && v !== "none" ? (v as Isolation) : null;
}
/** The runtime class a session's box is started with, or null. Only the container driver passes it on: a session in a plain container never gets it (session.ts sessionExecutor). */
export function sessionRuntime(env: NodeJS.ProcessEnv = process.env): string | null {
  const iso = parseIsolation((env["LOKI_ISOLATION"] ?? "").trim());
  if (boxDriverName(env) !== "container" || "error" in iso || iso.host) return null;
  return (env["LOKI_BOX_RUNTIME_CLASS"] ?? "").trim() || null;
}
/** The wall a container run has: what its runtime class gives, else the container itself. */
export const wallLevel = (env: NodeJS.ProcessEnv = process.env): Isolation => isolationOf(sessionRuntime(env) ?? undefined);
/** One line when the isolation a driver reports is below what the run needs, else null. */
export function isolationRefusal(have: Isolation, need: Isolation | null): string | null {
  return need !== null && RANK[have] < RANK[need] ? `this box gives ${have} isolation and the run needs ${need} or better (LOKI_BOX_REQUIRE_ISOLATION); nothing was started` : null;
}
/** null for the host. Kubernetes: the address, the token file and the namespace come from the names in LOKI_KUBE_API, LOKI_KUBE_TOKEN_FILE, LOKI_BOX_NAMESPACE. */
export function openDriver(env: NodeJS.ProcessEnv = process.env, limits?: BoxLimits): BoxDriver | null {
  const name = boxDriverName(env);
  if (name === "host") return null;
  const install = installId(env);
  if (name === "container") {
    const runtime = (env["LOKI_BOX_RUNTIME_CLASS"] ?? "").trim();
    return containerDriver({ install, stateDir: join(env["HOME"] || homedir(), ".loki", "box"), ...(runtime ? { runtime } : {}), ...(limits ? { limits } : {}) });
  }
  const tokenFile = env["LOKI_KUBE_TOKEN_FILE"] || "/var/run/secrets/kubernetes.io/serviceaccount/token";
  const api = env["LOKI_KUBE_API"] || "https://kubernetes.default.svc", namespace = boxNamespace(env);
  const json = (k: string): unknown => { try { return env[k] ? JSON.parse(env[k]!) : undefined; } catch { return undefined; } };
  const selector = json("LOKI_BOX_NODE_SELECTOR"), tolerations = json("LOKI_BOX_TOLERATIONS");
  return kubernetesDriver({ install, api, token: () => readFileSync(tokenFile, "utf8").trim(), namespace, runtimeClass: env["LOKI_BOX_RUNTIME_CLASS"] || null, fetchImpl: kubeFetch(env),
    ...(selector && typeof selector === "object" ? { nodeSelector: selector as Record<string, string> } : {}), ...(Array.isArray(tolerations) ? { tolerations } : {}), ...(env["LOKI_BOX_SANDBOX_API"] ? { sandboxApi: env["LOKI_BOX_SANDBOX_API"] } : {}) });
}
/** LOKI_BOX_END_MINUTES: a whole number from 1 to 1440, else 15. A session's box is renewed while Loki watches it. */
export function boxEndMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const v = (env["LOKI_BOX_END_MINUTES"] ?? "").trim();
  const n = /^\d{1,4}$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 15;
}

/** Set by a worker on the runs it starts: the container is their default place (providers.ts isolationTier). Not a person's choice, so a repository the
 *  image cannot work on still runs on this machine and says so. */
export const WORKER_BOX_ENV = "LOKI_BOX_DEFAULT";
/** What a runner or queue worker adds to the environment of one job, and the line it says. It adds the container default only when nobody chose a
 *  place (LOKI_BOX_DRIVER, LOKI_ISOLATION naming container or host, LOKI_OS_SANDBOX) and a container session can start here now; else it adds nothing. */
export function workerBoxDefault(env: NodeJS.ProcessEnv, ctr: ContainerProbe = containerAvailable): { env: Record<string, string>; line: string } {
  const asSet = (what: string): { env: Record<string, string>; line: string } => ({ env: {}, line: `isolation: as set (${what})` });
  const driver = (env["LOKI_BOX_DRIVER"] ?? "").trim(), iso = parseIsolation((env["LOKI_ISOLATION"] ?? "").trim());
  if (driver) return asSet(`LOKI_BOX_DRIVER=${driver}`);
  if ("error" in iso || iso.container || iso.host) return asSet(`LOKI_ISOLATION=${env["LOKI_ISOLATION"]}`);
  if ((env["LOKI_PROVIDER"] || "claude") !== "claude") return { env: {}, line: "isolation: this provider's sessions run only in a container" };
  const b = sessionBoundary(env, ctr, "container");
  if (b.container) return { env: { [WORKER_BOX_ENV]: "container" }, line: "isolation: a container box by default" };
  return { env: {}, line: `isolation: no container box, the job runs as before${b.why ? ` (${b.why})` : ""}` };
}
/** The isolation each part of a job ran in, from the run's own events. A part the record says nothing about is left out, never assumed. */
export function jobIsolation(events: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[], env: NodeJS.ProcessEnv = process.env): RanIn[] {
  const out: RanIn[] = [env["KUBERNETES_SERVICE_HOST"] ? { part: "worker", kind: "kubernetes" } : { part: "worker", kind: "host" }];
  const seen = new Set<string>();
  for (const e of events) {
    const tier = e.type === "session.started" ? e.data["isolation"] : undefined;
    if (typeof tier !== "string") continue;
    const part = `session:${e.stage || "unknown"}`, kind = tier.startsWith("container") ? "container" : "host";
    if (seen.has(`${part} ${kind}`)) continue;
    seen.add(`${part} ${kind}`);
    out.push(kind === "container" ? { part, kind } : { part, kind, why: `a process beside the worker: ${tier}` });
  }
  return out;
}
/** Writes job-isolation.json into the run's folder and returns the worker's line. A write that fails is said in the line. */
export function recordJobIsolation(runDir: string, events: Parameters<typeof jobIsolation>[0], env: NodeJS.ProcessEnv = process.env): string {
  const parts = jobIsolation(events, env);
  const line = `isolation ran: ${parts.map((p) => `${p.part} ${p.kind}`).join(", ")}${parts.length === 1 ? "; sessions not recorded" : ""}; checks not recorded`;
  try { writeFileSync(join(runDir, "job-isolation.json"), `${JSON.stringify({ parts }, null, 2)}\n`, { mode: 0o600 }); }
  catch (e) { return `${line} (not saved: ${e instanceof Error ? e.message : String(e)})`; }
  return line;
}
