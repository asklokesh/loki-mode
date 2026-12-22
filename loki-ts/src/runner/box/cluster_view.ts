// What a cluster (or this machine's container runtime) offers a box. Read only.
// A read that is refused is null or "could not tell", never a guess.
import { existsSync, readFileSync } from "node:fs";
import type { CpuKind, Exec, Isolation } from "./types.ts";

export interface ClusterView {
  where: "kubernetes" | "container" | "none";
  reachable: boolean;
  why?: string;
  namespace: string | null;
  sandbox_api: { present: boolean | null; version: string | null };
  runtime_classes: { name: string; handler: string; isolation: Isolation }[];
  chosen_runtime_class: string | null;
  isolation: Isolation;
  cpu_kinds: CpuKind[];
  network_policy: { objects: number | null; enforcer: string | null; enforced: "yes" | "no" | "could not tell" };
  admission_policy: boolean | null;
  rights: { create_sandboxes: boolean | null; read_secrets_in_box_namespace: boolean | null };
  container_runtimes: string[];
  owed: string[];
}

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
/** The pod's own namespace, or default. */
export const boxNamespace = (env: NodeJS.ProcessEnv): string => env.LOKI_BOX_NAMESPACE || (existsSync(`${SA_DIR}/namespace`) ? readFileSync(`${SA_DIR}/namespace`, "utf8").trim() : "default");
/** fetch that trusts the cluster's own certificate (LOKI_KUBE_CA_FILE, else the service account's); plain fetch when there is none. */
export function kubeFetch(env: NodeJS.ProcessEnv): typeof fetch {
  const file = env.LOKI_KUBE_CA_FILE || `${SA_DIR}/ca.crt`;
  if (!existsSync(file)) return fetch;
  const ca = readFileSync(file, "utf8");
  return ((url: string, init?: RequestInit) => fetch(url, { ...init, tls: { ca } } as RequestInit)) as typeof fetch;
}
const ENFORCERS = ["calico", "cilium", "antrea", "weave", "kube-router"];
const LIMIT_MS = 30_000;

export function levelOf(handler: string): Isolation {
  const h = handler.toLowerCase();
  if (h.includes("runsc") || h.includes("gvisor")) return "user-space-kernel";
  if (h.includes("kata") || h.includes("firecracker") || h.includes("nitro")) return "microvm";
  return "container";
}

export const defaultExec: Exec = async (argv, o) => {
  const p = Bun.spawn(argv, { stdin: o?.stdin ? new Blob([o.stdin]) : "ignore", stdout: "pipe", stderr: "pipe", env: o?.env ?? process.env, timeout: o?.timeoutMs ?? LIMIT_MS });
  const [out, err] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text()]);
  const code = await p.exited;
  return { code, stdout: new Uint8Array(out), stderr: err };
};

export interface Read { status: number; body: any }
export type Reader = (path: string) => Promise<Read>;

export function kubeReader(api: string, token: string | (() => string) | undefined, fetchImpl: typeof fetch = fetch): { get: Reader; post: (path: string, body: unknown) => Promise<Read> } {
  const call = async (method: string, path: string, body?: unknown): Promise<Read> => {
    const t = typeof token === "function" ? token() : token;
    const headers: Record<string, string> = { accept: "application/json" };
    if (t) headers.authorization = `Bearer ${t}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetchImpl(api.replace(/\/$/, "") + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(LIMIT_MS) });
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: r.status, body: parsed };
  };
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b) };
}

const ok = (r: Read): boolean => r.status >= 200 && r.status < 300;
const arch = (a: string): CpuKind | null => (a === "arm64" ? "arm64" : a === "amd64" ? "x86_64" : null);

/** Network policy facts for one namespace: shared by clusterView and the driver's egress_pin flag. */
export async function networkPolicyState(get: Reader, ns: string): Promise<ClusterView["network_policy"]> {
  const pol = await get(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`);
  const objects = ok(pol) ? ((pol.body?.items as unknown[]) ?? []).length : null;
  const ds = await get("/apis/apps/v1/namespaces/kube-system/daemonsets");
  let enforcer: string | null = null;
  if (ok(ds)) {
    const names: string[] = ((ds.body?.items as any[]) ?? []).map((i) => String(i?.metadata?.name ?? ""));
    enforcer = ENFORCERS.find((e) => names.some((n) => n.includes(e))) ?? null;
  }
  let enforced: "yes" | "no" | "could not tell" = "could not tell";
  if (objects !== null && ok(ds)) {
    if (objects === 0) enforced = "no";
    else if (enforcer) enforced = "yes";
  }
  return { objects, enforcer, enforced };
}

async function dockerView(env: NodeJS.ProcessEnv, exec: Exec, base: ClusterView): Promise<ClusterView> {
  const v: ClusterView = { ...base, where: "none", why: "no cluster address (LOKI_KUBE_API is not set); today's worker is used" };
  try {
    const r = await exec(["docker", "info", "--format", "{{json .Runtimes}}"], { env, timeoutMs: 10_000 });
    if (r.code === 0) {
      const names = Object.keys(JSON.parse(new TextDecoder().decode(r.stdout).trim() || "{}"));
      v.where = "container";
      v.reachable = true;
      v.container_runtimes = names;
      v.isolation = names.some((n) => levelOf(n) === "microvm") ? "microvm" : names.some((n) => levelOf(n) === "user-space-kernel") ? "user-space-kernel" : "container";
    }
  } catch { /* no docker: where stays none */ }
  return v;
}

export async function clusterView(env: NodeJS.ProcessEnv = process.env, d: { fetchImpl?: typeof fetch; exec?: Exec } = {}): Promise<ClusterView> {
  const chosen = env.LOKI_BOX_RUNTIME_CLASS || null;
  const base: ClusterView = {
    where: "none", reachable: false, namespace: null,
    sandbox_api: { present: null, version: null }, runtime_classes: [], chosen_runtime_class: chosen,
    isolation: "container", cpu_kinds: [],
    network_policy: { objects: null, enforcer: null, enforced: "could not tell" },
    admission_policy: null, rights: { create_sandboxes: null, read_secrets_in_box_namespace: null },
    container_runtimes: [], owed: ["the four probes from a real box were not run"],
  };
  let api = env.LOKI_KUBE_API || "";
  if (!api && env.KUBERNETES_SERVICE_HOST) api = "https://kubernetes.default.svc";
  if (!api) return dockerView(env, d.exec ?? defaultExec, base);

  const tokenFile = env.LOKI_KUBE_TOKEN_FILE || `${SA_DIR}/token`;
  const token = (): string => { try { return existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : ""; } catch { return ""; } };
  const ns = boxNamespace(env);
  const { get, post } = kubeReader(api, token, d.fetchImpl ?? kubeFetch(env));
  const v: ClusterView = { ...base, where: "kubernetes", namespace: ns };

  let rc: Read;
  try { rc = await get("/apis/node.k8s.io/v1/runtimeclasses"); }
  catch (e) { v.why = `cluster not reachable: ${String((e as Error)?.message ?? e)}`; return v; }
  v.reachable = true;
  if (rc.status === 401 || rc.status === 403) v.why = `the cluster refused the read (${rc.status}); the rest is read with the same credential`;
  if (ok(rc)) {
    v.runtime_classes = ((rc.body?.items as any[]) ?? []).map((i) => ({ name: String(i?.metadata?.name), handler: String(i?.handler ?? ""), isolation: levelOf(String(i?.handler ?? "")) }));
  }
  if (chosen) {
    const hit = v.runtime_classes.find((c) => c.name === chosen);
    if (hit) v.isolation = hit.isolation;
    else v.owed.push(`runtime class ${chosen} was not found, so its level is not known`);
  }

  const crd = await get("/apis/apiextensions.k8s.io/v1/customresourcedefinitions/sandboxes.agents.x-k8s.io");
  if (ok(crd)) {
    const vers: any[] = crd.body?.spec?.versions ?? [];
    const pick = vers.find((x) => x?.storage) ?? vers[0];
    v.sandbox_api = { present: true, version: pick?.name ? String(pick.name) : null };
  } else if (crd.status === 404) v.sandbox_api = { present: false, version: null };

  const nodes = await get("/api/v1/nodes");
  if (ok(nodes)) {
    const kinds = new Set<CpuKind>();
    for (const n of (nodes.body?.items as any[]) ?? []) { const k = arch(String(n?.metadata?.labels?.["kubernetes.io/arch"] ?? "")); if (k) kinds.add(k); }
    v.cpu_kinds = [...kinds];
  }

  v.network_policy = await networkPolicyState(get, ns);
  const vap = await get("/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies");
  if (ok(vap)) v.admission_policy = ((vap.body?.items as unknown[]) ?? []).length > 0;

  const review = async (resource: string, verb: string, group: string): Promise<boolean | null> => {
    const r = await post("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", { apiVersion: "authorization.k8s.io/v1", kind: "SelfSubjectAccessReview", spec: { resourceAttributes: { namespace: ns, verb, group, resource } } });
    return ok(r) && typeof r.body?.status?.allowed === "boolean" ? r.body.status.allowed : null;
  };
  v.rights.create_sandboxes = await review("sandboxes", "create", "agents.x-k8s.io");
  v.rights.read_secrets_in_box_namespace = await review("secrets", "get", "");
  return v;
}

const yn = (b: boolean | null): string => (b === null ? "could not tell" : b ? "yes" : "no");

export function renderClusterView(v: ClusterView): string {
  const L: string[] = [];
  L.push(`Where a box would run: ${v.where}${v.reachable ? "" : " (not reachable)"}`);
  if (v.why) L.push(`  ${v.why}`);
  if (v.where === "kubernetes") {
    L.push(`  Namespace: ${v.namespace ?? "none"}`);
    L.push(`  Sandbox objects (agents.x-k8s.io): ${v.sandbox_api.present === null ? "could not tell" : v.sandbox_api.present ? `present${v.sandbox_api.version ? `, version ${v.sandbox_api.version}` : ""}` : "not installed"}`);
    L.push(`  Runtime classes: ${v.runtime_classes.length ? v.runtime_classes.map((c) => `${c.name} (${c.handler}, ${c.isolation})`).join(", ") : "none listed"}`);
    L.push(`  Chosen runtime class: ${v.chosen_runtime_class ?? "none"}`);
    L.push(`  Isolation level: ${v.isolation}`);
    L.push(`  CPU kinds: ${v.cpu_kinds.length ? v.cpu_kinds.join(", ") : "could not tell"}`);
    const n = v.network_policy;
    L.push(`  Network policy: ${n.objects === null ? "could not tell" : `${n.objects} object(s)`}, enforcer ${n.enforcer ?? "none known"}, enforced: ${n.enforced}`);
    L.push(`  Admission policy present: ${yn(v.admission_policy)}`);
    L.push(`  This credential may create sandboxes: ${yn(v.rights.create_sandboxes)}`);
    L.push(`  This credential may read secrets in the box namespace: ${yn(v.rights.read_secrets_in_box_namespace)}`);
  } else {
    L.push(`  Container runtimes: ${v.container_runtimes.length ? v.container_runtimes.join(", ") : "none found"}`);
    L.push(`  Isolation level: ${v.isolation}`);
  }
  for (const o of v.owed) L.push(`  Owed: ${o}`);
  return L.join("\n") + "\n";
}
