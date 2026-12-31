import "./home-guard.ts";
// The Kubernetes box driver and the cluster view, against the stand-in API server only. Usage: bun runtime-kube.ts <repo root>
// Prints `ok <name>` / `bad <name>` lines and exits 1 on any bad. No cluster, no Docker, no network, no model.
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2];
if (!root) { console.error("usage: bun runtime-kube.ts <repo root>"); process.exit(2); }
const tmp = mkdtempSync(join(tmpdir(), "runtime-kube-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });

const { start } = await import(`${root}/tests/min/fixtures/kube-stand-in.ts`);
const { kubernetesDriver } = await import(`${root}/loki-ts/src/runner/box/kubernetes.ts`);
const { clusterView, renderClusterView } = await import(`${root}/loki-ts/src/runner/box/cluster_view.ts`);
const { BoxError } = await import(`${root}/loki-ts/src/runner/box/types.ts`);

let bad = 0;
const check = (name: string, pass: boolean, why = ""): void => { console.log(`${pass ? "ok" : "bad"} ${name}${pass ? "" : ` ${why}`}`); if (!pass) bad++; };
const dec = new TextDecoder();

// An Exec that runs the command after `kubectl exec ... --` in a temp folder per pod; the pod's own
// /work and job folder are that folder's.
const execInPod = async (argv: string[], o?: { stdin?: Uint8Array }): Promise<{ code: number | null; stdout: Uint8Array; stderr: string }> => {
  const pod = argv[4]!;
  const dir = join(tmp, "pods", pod);
  mkdirSync(dir, { recursive: true });
  const p = Bun.spawn(argv.slice(argv.indexOf("--") + 1).map((a) => (/^\/(work|tmp\/\.loki-jobs)(\/|$)/.test(a) ? dir + a : a)), { cwd: dir, stdin: o?.stdin ? new Blob([o.stdin]) : "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout: new Uint8Array(out), stderr: err };
};

const labels = (run: string) => ({ install: "inst-a", org: "local", run, attempt: "0", role: "box" as const });
const spec = (key: string, run: string, endMs = 15 * 60_000) => ({ key, image: "alpine:3", size: { cpu: 1, memory_mb: 512 }, cpu_kind: "x86_64" as const, labels: labels(run), end_time: new Date(Date.now() + endMs).toISOString() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const srv = start({ runtimeClasses: [{ name: "gvisor", handler: "runsc" }], archs: ["amd64", "arm64"], policies: 1, daemonsets: ["calico-node"], admissionPolicies: 1 });
try {
  const mk = (install: string) => kubernetesDriver({ install, api: srv.url, token: () => srv.token, namespace: "boxes", runtimeClass: "gvisor", exec: execInPod });
  const d = mk("inst-a");

  // the object
  const b1 = await d.create(spec("k1", "run1"));
  const b2 = await d.create(spec("k1", "run1"));
  check("create twice is one box", b1.id === b2.id && srv.state.sandboxes.size === 1);
  const sb = [...srv.state.sandboxes.values()][0];
  check("sandbox has shutdownTime and shutdownPolicy Delete", typeof sb.spec.shutdownTime === "string" && sb.spec.shutdownPolicy === "Delete");
  const ps = sb.spec.podTemplate.spec;
  check("sandbox pod spec: runtime class, no token, no host mount", ps.runtimeClassName === "gvisor" && ps.automountServiceAccountToken === false && !JSON.stringify(ps).includes("hostPath"));
  const pod = [...srv.state.pods.values()][0];
  const keys = Object.keys(pod.metadata.labels).sort();
  check("pod carries the six labels", keys.join(",") === ["loki.attempt", "loki.install", "loki.key", "loki.org", "loki.role", "loki.run"].join(","), keys.join(","));
  check("isolation read from the control side", b1.isolation === "user-space-kernel", String(b1.isolation));
  const flags = await d.capabilities();
  check("flags: level, list all, cpu kinds, egress pin from the view", flags.isolation === "user-space-kernel" && flags.can_list === "all" && flags.cpu_kinds.length === 2 && flags.egress_pin === true && flags.end_notice_seconds === 30);

  // list is held to the install
  await d.create(spec("k2", "run2"));
  const other = mk("inst-b");
  await other.create({ ...spec("k3", "run3"), labels: { ...labels("run3"), install: "inst-b" } });
  const mine = await d.list("box", {});
  check("list finds this install's boxes only", mine.length === 2 && mine.every((x: any) => x.labels["loki.install"] === "inst-a"), String(mine.length));
  check("a second install's driver lists nothing of the first", (await other.list("box", {})).every((x: any) => x.labels["loki.install"] === "inst-b"));
  const byRun = await d.list("box", { run: "run2" });
  check("list narrows on run", byRun.length === 1);
  let err: any = null;
  try { await d.list("box", { install: "inst-b" }); } catch (e) { err = e; }
  check("another install id in labels is BoxError invalid", err instanceof BoxError && err.code === "invalid");

  // work inside the box
  const job = await d.run(b1.id, ["sh", "-c", "echo one; sleep 1; echo two"], true);
  let st = await d.status(job);
  check("job runs after the call returns", st.state === "running");
  for (let i = 0; i < 40 && st.state === "running"; i++) { await sleep(100); st = await d.status(job); }
  check("job exits with its code", st.state === "exited" && st.exit_code === 0, JSON.stringify(st));
  const l1 = await d.logs(job, 0);
  const l2 = await d.logs(job, 4);
  check("logs from an offset have no gap and no repeat", l1.text === "one\ntwo\n" && l2.text === "two\n" && l1.next === 8, JSON.stringify([l1, l2]));
  const tarDir = join(tmp, "src");
  mkdirSync(tarDir, { recursive: true });
  await Bun.write(join(tarDir, "a.txt"), "hello kube");
  const tarOut = Bun.spawnSync(["tar", "-c", "-f", "-", "-C", tarDir, "a.txt"]).stdout;
  await d.put(b1.id, new Uint8Array(tarOut), "/work");
  const back = await d.fetch(b1.id, "/work/a.txt");
  const ex = join(tmp, "ex");
  mkdirSync(ex, { recursive: true });
  Bun.spawnSync(["tar", "-x", "-C", ex], { stdin: back });
  check("file round trip", existsSync(join(ex, "a.txt")) && (await Bun.file(join(ex, "a.txt")).text()) === "hello kube");

  // end time
  const newEnd = new Date(Date.now() + 3 * 3600_000).toISOString();
  await d.renew(b1.id, newEnd);
  check("renew moves shutdownTime", srv.state.sandboxes.get(b1.id).spec.shutdownTime === newEnd && (await d.get(b1.id))?.end_time === newEnd);
  await d.stop(b1.id);
  await d.stop(b1.id);
  check("stop twice is harmless and the box is gone at its end time", (await d.get(b1.id)) === null);
  const again = await d.create(spec("k1", "run1"));
  check("after the end, create makes the box anew", again.id === b1.id && (await d.get(again.id)) !== null);
  await d.delete(again.id);
  await d.delete(again.id);
  check("delete twice is harmless", (await d.get(again.id)) === null);
  let nf: any = null;
  try { await d.run(again.id, ["true"], true); } catch (e) { nf = e; }
  check("a call on a missing box is BoxError not_found", nf instanceof BoxError && nf.code === "not_found");
  let un: any = null;
  try { await d.create({ ...spec("k9", "run9"), network: "none" }); } catch (e) { un = e; }
  check("a network limit this driver cannot make is BoxError unsupported", un instanceof BoxError && un.code === "unsupported");

  // the request limit and the token
  const wrong = kubernetesDriver({ install: "inst-a", api: srv.url, token: "nope", namespace: "boxes", runtimeClass: null, exec: execInPod });
  let rf: any = null;
  try { await wrong.get("x"); } catch (e) { rf = e; }
  check("a request without the token is refused", rf instanceof BoxError && rf.code === "refused");

  // the conformance of the box lane, when it is in this tree
  const confFile = `${root}/loki-ts/src/runner/box/conformance.ts`;
  if (existsSync(confFile)) {
    const { conformance } = await import(confFile);
    const r = await conformance(d, { image: "alpine:3", other: mk("inst-c"), real: false });
    for (const c of r.checks) if (c.result === "not_run") console.log(`not run: conformance ${c.id} ${c.name}: ${c.why}`); else check(`conformance ${c.id} ${c.name}`, c.result === "pass", c.why);
  } else {
    console.log("note conformance.ts is not in this tree; the same call sequence was run by hand above");
  }

  // the cluster view
  const v = await clusterView({ LOKI_KUBE_API: srv.url, LOKI_KUBE_TOKEN_FILE: join(tmp, "token"), LOKI_BOX_NAMESPACE: "boxes", LOKI_BOX_RUNTIME_CLASS: "gvisor" } as any);
  check("view with the wrong token is unreadable, not guessed", v.runtime_classes.length === 0 && v.network_policy.enforced === "could not tell" && v.rights.create_sandboxes === null);
  await Bun.write(join(tmp, "token"), srv.token);
  const v2 = await clusterView({ LOKI_KUBE_API: srv.url, LOKI_KUBE_TOKEN_FILE: join(tmp, "token"), LOKI_BOX_NAMESPACE: "boxes", LOKI_BOX_RUNTIME_CLASS: "gvisor" } as any);
  const text = renderClusterView(v2);
  check("view names the runtime class and its level", v2.runtime_classes[0]?.name === "gvisor" && v2.isolation === "user-space-kernel" && text.includes("gvisor") && text.includes("user-space-kernel"));
  check("view: enforced yes with a policy and a known enforcer", v2.network_policy.enforced === "yes" && v2.network_policy.enforcer === "calico");
  check("view: sandbox api, cpu kinds, admission policy, rights", v2.sandbox_api.present === true && v2.sandbox_api.version === "v1beta1" && v2.cpu_kinds.length === 2 && v2.admission_policy === true && v2.rights.create_sandboxes === true && v2.rights.read_secrets_in_box_namespace === false);
  check("view always owes the four probes", v2.owed.includes("the four probes from a real box were not run"));

  const noEnf = start({ policies: 2, daemonsets: ["coredns"], token: "t2" });
  const noEnfEnv = { LOKI_KUBE_API: noEnf.url, LOKI_KUBE_TOKEN_FILE: join(tmp, "token2"), LOKI_BOX_NAMESPACE: "boxes" } as any;
  await Bun.write(join(tmp, "token2"), "t2");
  const v3 = await clusterView(noEnfEnv);
  check("view: policy objects without a known enforcer is not yes", v3.network_policy.enforced !== "yes" && v3.network_policy.objects === 2);
  noEnf.stop();
  const none = start({ policies: 0, daemonsets: ["calico-node"], token: "t3" });
  await Bun.write(join(tmp, "token3"), "t3");
  const v4 = await clusterView({ ...noEnfEnv, LOKI_KUBE_API: none.url, LOKI_KUBE_TOKEN_FILE: join(tmp, "token3") });
  check("view: no policy objects is not yes", v4.network_policy.enforced === "no");
  none.stop();
  const refused = start({ policies: 1, daemonsets: ["calico-node"], refuse: ["daemonsets"], token: "t4" });
  await Bun.write(join(tmp, "token4"), "t4");
  const v5 = await clusterView({ ...noEnfEnv, LOKI_KUBE_API: refused.url, LOKI_KUBE_TOKEN_FILE: join(tmp, "token4") });
  check("view: daemonset read refused says could not tell", v5.network_policy.enforced === "could not tell" && v5.network_policy.enforcer === null && renderClusterView(v5).includes("could not tell"));
  refused.stop();

  // the stopper's account may not read runtime classes or nodes: it still lists and stops
  const narrow = start({ runtimeClasses: [{ name: "gvisor", handler: "runsc" }], refuse: ["runtimeclasses", "/nodes"], token: "t5" });
  const nd = kubernetesDriver({ install: "inst-a", api: narrow.url, token: "t5", namespace: "boxes", runtimeClass: "gvisor", exec: execInPod });
  const made = await nd.create(spec("k9", "run9"));
  const seen = await nd.list("box", {});
  await nd.stop(made.id);
  const after = (await nd.list("box", {})).filter((b) => b.state === "running").length;
  const low = await nd.capabilities();
  check("an account that may not read runtime classes still lists and stops, and claims no stronger wall", seen.length === 1 && seen[0]!.isolation === null && after === 0 && low.isolation === "container", JSON.stringify({ seen, after, low }));
  narrow.stop();

  const noApi = await clusterView({} as any, { exec: async () => ({ code: 0, stdout: new TextEncoder().encode('{"runc":{},"runsc":{}}'), stderr: "" }) });
  check("view with no cluster address reads the container runtimes and says today's worker is used", noApi.where === "container" && noApi.container_runtimes.includes("runsc") && (noApi.why ?? "").includes("today's worker"));
} finally {
  srv.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log("stand-in only: no cluster was used");
process.exit(bad ? 1 : 0);
