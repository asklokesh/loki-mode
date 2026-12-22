// Box driver on the agent-sandbox objects. Objects through the API (fetch); work inside a box
// through the injected Exec (default: kubectl exec). Never applied to a real cluster by this code
// path in tests: see tests/min/fixtures/runtime-kube.ts (stand-in API server only).
import { BOX_LABEL, boxIdFor, labelMap } from "./labels.ts";
import { JOB_DIR, fetchArgv, jobLogs, jobStart, jobStatus, newJobId, parseJobStatus, putArgv } from "./jobs.ts";
import { BoxError } from "./types.ts";
import type { Box, BoxDriver, BoxFlags, BoxSpec, CpuKind, Exec, Isolation, Job, JobStatus } from "./types.ts";
import { defaultExec, levelOf, networkPolicyState } from "./cluster_view.ts";

const LIMIT_MS = 30_000;
const SANDBOX_ANNOTATION = "loki.dev/key";

export function kubernetesDriver(o: { install: string; api: string; token?: string | (() => string); namespace: string; runtimeClass: string | null; nodeSelector?: Record<string, string>; tolerations?: unknown[]; sandboxApi?: string; fetchImpl?: typeof fetch; exec?: Exec; jobDir?: string }): BoxDriver {
  const f = o.fetchImpl ?? fetch;
  const exec = o.exec ?? defaultExec;
  const ns = o.namespace;
  const sandboxApi = o.sandboxApi ?? "agents.x-k8s.io/v1beta1";
  const sbBase = `/apis/${sandboxApi}/namespaces/${ns}/sandboxes`;
  const jobDir = o.jobDir ?? JOB_DIR;
  const dec = new TextDecoder();

  async function call(method: string, path: string, body?: unknown, contentType = "application/json"): Promise<{ status: number; body: any }> {
    const t = typeof o.token === "function" ? o.token() : o.token;
    const headers: Record<string, string> = { accept: "application/json" };
    if (t) headers.authorization = `Bearer ${t}`;
    if (body !== undefined) headers["content-type"] = contentType;
    let r: Response;
    try {
      r = await f(o.api.replace(/\/$/, "") + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(LIMIT_MS) });
    } catch (e) {
      throw new BoxError("unreachable", `the cluster did not answer ${method} ${path}: ${String((e as Error)?.message ?? e)}`);
    }
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (r.status === 401 || r.status === 403) throw new BoxError("refused", `the cluster refused ${method} ${path} (${r.status})`);
    return { status: r.status, body: parsed };
  }
  const good = (s: number): boolean => s >= 200 && s < 300;

  async function handlerOf(cls: string | null): Promise<string | null> {
    if (!cls) return null;
    const r = await call("GET", "/apis/node.k8s.io/v1/runtimeclasses");
    const hit = good(r.status) ? ((r.body?.items as any[]) ?? []).find((i) => i?.metadata?.name === cls) : null;
    return hit ? String(hit.handler ?? "") : null;
  }
  async function isolationOf(cls: string | null | undefined): Promise<Isolation> {
    if (!cls) return "container";
    const h = await handlerOf(cls);
    return h === null ? "container" : levelOf(h);
  }

  function sandboxObject(spec: BoxSpec): Record<string, unknown> {
    const name = boxIdFor(spec.key);
    const labels = labelMap({ ...spec.labels, install: o.install }, spec.key); // always this install's own id: list and stop look for no other
    const env = Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value }));
    return {
      apiVersion: sandboxApi,
      kind: "Sandbox",
      metadata: { name, namespace: ns, labels, annotations: { [SANDBOX_ANNOTATION]: spec.key } },
      spec: {
        shutdownTime: spec.end_time,
        shutdownPolicy: "Delete",
        podTemplate: {
          metadata: { labels },
          spec: {
            ...(o.runtimeClass ? { runtimeClassName: o.runtimeClass } : {}),
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            restartPolicy: "Never",
            ...(o.nodeSelector ? { nodeSelector: { ...o.nodeSelector, "kubernetes.io/arch": spec.cpu_kind === "arm64" ? "arm64" : "amd64" } } : { nodeSelector: { "kubernetes.io/arch": spec.cpu_kind === "arm64" ? "arm64" : "amd64" } }),
            ...(o.tolerations ? { tolerations: o.tolerations } : {}),
            securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "box",
              image: spec.image,
              command: ["sleep", "infinity"],
              ...(env.length ? { env } : {}),
              resources: { requests: { cpu: String(spec.size.cpu), memory: `${spec.size.memory_mb}Mi` }, limits: { cpu: String(spec.size.cpu), memory: `${spec.size.memory_mb}Mi` } },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
              volumeMounts: [{ name: "work", mountPath: "/work" }],
            }],
            volumes: [{ name: "work", emptyDir: { sizeLimit: `${spec.size.disk_mb ?? 2048}Mi` } }],
          },
        },
      },
    };
  }

  async function podFor(sb: any): Promise<any | null> {
    const k = sb?.metadata?.labels?.[BOX_LABEL.key];
    if (!k) return null;
    const r = await call("GET", `/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`${BOX_LABEL.key}=${k}`)}`);
    return good(r.status) ? ((r.body?.items as any[]) ?? [])[0] ?? null : null;
  }

  async function toBox(sb: any): Promise<Box> {
    const pod = await podFor(sb);
    const cls: string | undefined = pod ? pod.spec?.runtimeClassName : sb?.spec?.podTemplate?.spec?.runtimeClassName;
    const phase: string | undefined = pod?.status?.phase;
    const state: Box["state"] = !pod ? "starting" : phase === "Running" ? "running" : phase === "Succeeded" || phase === "Failed" ? "stopped" : "starting";
    return {
      id: String(sb.metadata.name),
      key: sb.metadata?.annotations?.[SANDBOX_ANNOTATION] ?? null,
      kind: "box",
      state,
      labels: sb.metadata?.labels ?? {},
      end_time: sb.spec?.shutdownTime ?? null,
      isolation: await isolationOf(cls).catch(() => null), // the stopper account may not read runtime classes: not known, and the box is still listed and stopped
    };
  }

  async function getSandbox(box: string): Promise<any | null> {
    const r = await call("GET", `${sbBase}/${encodeURIComponent(box)}`);
    if (r.status === 404) return null;
    if (!good(r.status)) throw new BoxError("unreachable", `reading ${box} answered ${r.status}`);
    return r.body;
  }
  async function needPod(box: string): Promise<string> {
    const sb = await getSandbox(box);
    if (!sb) throw new BoxError("not_found", `no box ${box}`);
    const pod = await podFor(sb);
    if (!pod) throw new BoxError("not_found", `box ${box} has no pod yet`);
    return String(pod.metadata.name);
  }
  const kexec = (pod: string, argv: string[]): string[] => ["kubectl", "exec", "-n", ns, pod, "-c", "box", "--", ...argv];
  async function inBox(pod: string, argv: string[], stdin?: Uint8Array): Promise<{ code: number | null; stdout: Uint8Array; stderr: string }> {
    try { return await exec(kexec(pod, argv), { stdin, timeoutMs: LIMIT_MS }); }
    catch (e) { throw new BoxError("unreachable", `exec in ${pod} failed: ${String((e as Error)?.message ?? e)}`); }
  }

  async function patch(box: string, body: unknown): Promise<boolean> {
    const r = await call("PATCH", `${sbBase}/${encodeURIComponent(box)}`, body, "application/merge-patch+json");
    if (r.status === 404) return false;
    if (!good(r.status)) throw new BoxError("unreachable", `changing ${box} answered ${r.status}`);
    return true;
  }

  const driver: BoxDriver = {
    name: "kubernetes",
    async capabilities(): Promise<BoxFlags> {
      const readable = (e: unknown): null => { if (e instanceof BoxError && e.code === "refused") return null; throw e; }; // these reads are cluster-wide, and a namespaced account is refused them
      const isolation = (await isolationOf(o.runtimeClass).catch(readable)) ?? "container"; // the least it can be, never more than was read
      const kinds = new Set<CpuKind>();
      const nodes = (await call("GET", "/api/v1/nodes").catch(readable)) ?? { status: 403, body: null };
      if (good(nodes.status)) {
        for (const n of (nodes.body?.items as any[]) ?? []) {
          const a = n?.metadata?.labels?.["kubernetes.io/arch"];
          if (a === "arm64") kinds.add("arm64"); else if (a === "amd64") kinds.add("x86_64");
        }
      }
      let pin = false;
      try {
        pin = (await networkPolicyState(async (p) => { const r = await call("GET", p).catch(() => ({ status: 0, body: null })); return r; }, ns)).enforced === "yes";
      } catch { pin = false; }
      return { isolation, max_life_seconds: null, end_notice_seconds: 30, cpu_kinds: [...kinds], docker_inside: false, egress_pin: pin, can_list: "all", ambient_identity: null, box_can_change_its_network: false };
    },

    async create(spec: BoxSpec): Promise<Box> {
      if (spec.network !== undefined) throw new BoxError("unsupported", "network limits for a Kubernetes box need a NetworkPolicy, which this driver does not create yet");
      const obj = sandboxObject(spec);
      const r = await call("POST", sbBase, obj);
      if (r.status === 409) {
        const have = await getSandbox(boxIdFor(spec.key));
        if (!have) throw new BoxError("unreachable", "the cluster said the box exists, then said it does not");
        return toBox(have);
      }
      if (!good(r.status)) throw new BoxError(r.status === 422 || r.status === 400 ? "invalid" : "unreachable", `creating the box answered ${r.status}`);
      return toBox(r.body);
    },

    async get(box: string): Promise<Box | null> {
      const sb = await getSandbox(box);
      return sb ? toBox(sb) : null;
    },

    async list(kind, labels): Promise<Box[]> {
      if (labels.install !== undefined && labels.install !== o.install) throw new BoxError("invalid", "another install's boxes cannot be listed");
      const sel: string[] = [`${BOX_LABEL.install}=${o.install}`];
      const m: Record<string, string | undefined> = { [BOX_LABEL.org]: labels.org, [BOX_LABEL.run]: labels.run, [BOX_LABEL.attempt]: labels.attempt, [BOX_LABEL.role]: labels.role };
      for (const [k, v] of Object.entries(m)) if (v !== undefined) sel.push(`${k}=${v}`);
      const q = `?labelSelector=${encodeURIComponent(sel.join(","))}`;
      if (kind === "disk") {
        const r = await call("GET", `/api/v1/namespaces/${ns}/persistentvolumeclaims${q}`);
        if (!good(r.status)) throw new BoxError("unreachable", `listing disks answered ${r.status}`);
        return ((r.body?.items as any[]) ?? []).map((p) => ({ id: String(p.metadata.name), key: p.metadata?.annotations?.[SANDBOX_ANNOTATION] ?? null, kind: "disk" as const, state: "stopped" as const, labels: p.metadata?.labels ?? {}, end_time: p.metadata?.labels?.[BOX_LABEL.end] ?? null, isolation: null }));
      }
      const r = await call("GET", `${sbBase}${q}`);
      if (!good(r.status)) throw new BoxError("unreachable", `listing boxes answered ${r.status}`);
      const out: Box[] = [];
      for (const sb of (r.body?.items as any[]) ?? []) out.push(await toBox(sb));
      return out;
    },

    async run(box, command): Promise<Job> {
      const pod = await needPod(box);
      const id = newJobId();
      const r = await inBox(pod, jobStart(id, command, jobDir));
      if (r.code !== 0) throw new BoxError("refused", `starting the job failed: ${r.stderr.slice(0, 200)}`);
      return { id, box };
    },

    async status(job): Promise<JobStatus> {
      const pod = await needPod(job.box);
      const r = await inBox(pod, jobStatus(job.id, jobDir));
      return parseJobStatus(dec.decode(r.stdout));
    },

    async logs(job, offset) {
      const pod = await needPod(job.box);
      const r = await inBox(pod, jobLogs(job.id, offset, jobDir));
      return { text: dec.decode(r.stdout), next: offset + r.stdout.length };
    },

    async put(box, tar, dir) {
      const pod = await needPod(box);
      const r = await inBox(pod, putArgv(dir), tar);
      if (r.code !== 0) throw new BoxError("refused", `putting files failed: ${r.stderr.slice(0, 200)}`);
    },

    async fetch(box, path) {
      const pod = await needPod(box);
      const r = await inBox(pod, fetchArgv(path));
      if (r.code !== 0) throw new BoxError("not_found", `fetching ${path} failed: ${r.stderr.slice(0, 200)}`);
      return r.stdout;
    },

    async renew(box, end_time) {
      if (!(await patch(box, { spec: { shutdownTime: end_time } }))) throw new BoxError("not_found", `no box ${box}`);
    },

    async stop(box) {
      await patch(box, { spec: { shutdownTime: new Date().toISOString() } });
    },

    async delete(box) {
      const sb = await getSandbox(box).catch(() => null);
      await call("DELETE", `${sbBase}/${encodeURIComponent(box)}`, { propagationPolicy: "Background" }); // the request is sent and answered; the pod going away is not waited for
      const k = sb?.metadata?.labels?.[BOX_LABEL.key];
      if (k) {
        const pv = await call("GET", `/api/v1/namespaces/${ns}/persistentvolumeclaims?labelSelector=${encodeURIComponent(`${BOX_LABEL.key}=${k}`)}`).catch(() => null);
        for (const p of (pv?.body?.items as any[]) ?? []) void call("DELETE", `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(p.metadata.name)}`).catch(() => null);
      }
    },
  };
  return driver;
}
