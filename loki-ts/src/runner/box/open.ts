// Which driver a run's boxes use, and the least isolation it will accept. LOKI_BOX_DRIVER unset or unknown is the host: today's folder and today's
// container path decide as before, and this file opens nothing.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseIsolation } from "../providers.ts";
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
