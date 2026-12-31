import "./home-guard.ts";
// A stand-in Kubernetes API server for the box driver fixtures. It holds objects in memory and serves
// exactly the paths of the 13.4.0 contract (sections 2 and 8). It plays the controller: a sandbox whose
// shutdownTime has passed is removed with its pod. It is not a cluster and proves nothing about one.
export interface StandInOptions {
  token?: string;
  runtimeClasses?: { name: string; handler: string }[];
  archs?: string[];
  policies?: number;
  daemonsets?: string[];
  admissionPolicies?: number;
  crdVersion?: string | null;
  refuse?: string[]; // path substrings answered with 403
  allow?: { create_sandboxes: boolean; read_secrets: boolean };
}
type Obj = any;
export interface StandInState { sandboxes: Map<string, Obj>; pods: Map<string, Obj>; pvcs: Map<string, Obj>; requests: { method: string; path: string }[] }

const j = (code: number, body: unknown): Response => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
const status = (code: number, reason: string): Response => j(code, { kind: "Status", status: "Failure", code, reason });

function matches(labels: Record<string, string> | undefined, selector: string | null): boolean {
  if (!selector) return true;
  return selector.split(",").filter(Boolean).every((p) => { const [k, v] = p.split("="); return v === undefined ? !!labels && k in labels : labels?.[k] === v; });
}
function merge(a: any, b: any): any {
  if (b === null || typeof b !== "object" || Array.isArray(b)) return b;
  const out = { ...(a && typeof a === "object" && !Array.isArray(a) ? a : {}) };
  for (const [k, v] of Object.entries(b)) { if (v === null) delete out[k]; else out[k] = merge(out[k], v); }
  return out;
}

export function start(o: StandInOptions = {}): { url: string; token: string; state: StandInState; stop: () => void } {
  const token = o.token ?? "stand-in-token";
  const state: StandInState = { sandboxes: new Map(), pods: new Map(), pvcs: new Map(), requests: [] };
  const classes = o.runtimeClasses ?? [];
  const reap = (): void => {
    const now = Date.now();
    for (const [name, sb] of [...state.sandboxes]) {
      const t = Date.parse(sb.spec?.shutdownTime ?? "");
      if (!Number.isNaN(t) && t <= now) {
        state.sandboxes.delete(name);
        for (const [pn, p] of [...state.pods]) if (p.metadata.ownerSandbox === name) state.pods.delete(pn);
      }
    }
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const path = u.pathname;
      state.requests.push({ method: req.method, path });
      if (req.headers.get("authorization") !== `Bearer ${token}`) return status(401, "Unauthorized");
      if ((o.refuse ?? []).some((s) => path.includes(s))) return status(403, "Forbidden");
      reap();
      const sel = u.searchParams.get("labelSelector");
      const body: Obj = req.method === "POST" || req.method === "PATCH" ? await req.json().catch(() => ({})) : null;
      const m = /^\/apis\/([^/]+\/[^/]+)\/namespaces\/([^/]+)\/sandboxes(?:\/([^/]+))?$/.exec(path);
      if (m) {
        const name = m[3];
        if (req.method === "POST" && !name) {
          const n = body?.metadata?.name;
          if (!n) return status(422, "Invalid");
          if (state.sandboxes.has(n)) return status(409, "AlreadyExists");
          const sb = { ...body, metadata: { ...body.metadata, namespace: m[2], creationTimestamp: new Date().toISOString() } };
          state.sandboxes.set(n, sb);
          const t = sb.spec.podTemplate;
          state.pods.set(`${n}-pod`, { apiVersion: "v1", kind: "Pod", metadata: { name: `${n}-pod`, namespace: m[2], labels: t.metadata?.labels ?? {}, ownerSandbox: n }, spec: t.spec, status: { phase: "Running" } });
          return j(201, sb);
        }
        if (req.method === "GET" && !name) return j(200, { items: [...state.sandboxes.values()].filter((s) => matches(s.metadata.labels, sel)) });
        if (name) {
          const sb = state.sandboxes.get(name);
          if (!sb) return status(404, "NotFound");
          if (req.method === "GET") return j(200, sb);
          if (req.method === "PATCH") {
            if (!(req.headers.get("content-type") ?? "").startsWith("application/merge-patch+json")) return status(415, "UnsupportedMediaType");
            const next = merge(sb, body);
            state.sandboxes.set(name, next);
            reap();
            return j(200, next);
          }
          if (req.method === "DELETE") { state.sandboxes.delete(name); for (const [pn, p] of [...state.pods]) if (p.metadata.ownerSandbox === name) state.pods.delete(pn); return j(200, { kind: "Status", status: "Success" }); }
        }
      }
      let mm = /^\/api\/v1\/namespaces\/([^/]+)\/pods$/.exec(path);
      if (mm && req.method === "GET") return j(200, { items: [...state.pods.values()].filter((p) => matches(p.metadata.labels, sel)) });
      mm = /^\/api\/v1\/namespaces\/([^/]+)\/persistentvolumeclaims(?:\/([^/]+))?$/.exec(path);
      if (mm) {
        if (req.method === "GET" && !mm[2]) return j(200, { items: [...state.pvcs.values()].filter((p) => matches(p.metadata.labels, sel)) });
        if (req.method === "DELETE" && mm[2]) { state.pvcs.delete(mm[2]); return j(200, { kind: "Status", status: "Success" }); }
      }
      if (path === "/apis/node.k8s.io/v1/runtimeclasses" && req.method === "GET") return j(200, { items: classes.map((c) => ({ metadata: { name: c.name }, handler: c.handler })) });
      if (path === "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/sandboxes.agents.x-k8s.io" && req.method === "GET") {
        return o.crdVersion === null ? status(404, "NotFound") : j(200, { metadata: { name: "sandboxes.agents.x-k8s.io" }, spec: { versions: [{ name: o.crdVersion ?? "v1beta1", served: true, storage: true }] } });
      }
      if (path === "/api/v1/nodes" && req.method === "GET") return j(200, { items: (o.archs ?? ["amd64"]).map((a, i) => ({ metadata: { name: `node-${i}`, labels: { "kubernetes.io/arch": a } } })) });
      if (/^\/apis\/networking\.k8s\.io\/v1\/namespaces\/[^/]+\/networkpolicies$/.test(path) && req.method === "GET") return j(200, { items: Array.from({ length: o.policies ?? 0 }, (_, i) => ({ metadata: { name: `np-${i}` } })) });
      if (path === "/apis/apps/v1/namespaces/kube-system/daemonsets" && req.method === "GET") return j(200, { items: (o.daemonsets ?? []).map((n) => ({ metadata: { name: n } })) });
      if (path === "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies" && req.method === "GET") return j(200, { items: Array.from({ length: o.admissionPolicies ?? 0 }, (_, i) => ({ metadata: { name: `vap-${i}` } })) });
      if (path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" && req.method === "POST") {
        const r = body?.spec?.resourceAttributes ?? {};
        const a = o.allow ?? { create_sandboxes: true, read_secrets: false };
        return j(201, { status: { allowed: r.resource === "sandboxes" ? a.create_sandboxes : r.resource === "secrets" ? a.read_secrets : false } });
      }
      return status(404, "NotFound");
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, token, state, stop: () => { server.stop(true); } };
}
