import "./home-guard.ts";
// Legs for the deploy and database adapters (loki-ts/src/ship/adapters), run by tests/min/delivery.sh. Hermetic: a throwaway HOME, the rehearsal pair as the
// stand-in with its faults, a stand-in kubectl script on PATH, and a private PostgreSQL cluster for the real adapter. Prints "PASS <leg>", "SKIP <leg>: <why>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun ship-adapters.ts <repo root> <tmp dir>
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const adapters = await import(src("ship/adapters/index.ts"));
const prov = await import(src("ship/providers.ts"));

const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>, evidence = "stand-in"): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name} (${evidence})`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.split("\n").slice(0, 3).join(" / ").slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};

let n = 0;
const fresh = (faults?: Record<string, number>): string => {
  const dir = join(T, `adapters-${++n}`);
  mkdirSync(join(dir, "rehearsal"), { recursive: true });
  if (faults) writeFileSync(join(dir, "rehearsal", "faults.json"), JSON.stringify(faults));
  return dir;
};
const target = { name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal", url: { staging: "https://staging.example.test" } };
const request = (recordDir: string, extra: Record<string, unknown> = {}) => ({ id: "dep-1", repoDir: T, recordDir, target, environment: "staging", commit: "a".repeat(40), secrets: {}, env: process.env, ...extra });
const place = (recordDir: string, extra: Record<string, unknown> = {}) => ({ recordDir, target: { ...target, database: { provider: "rehearsal" } }, environment: "staging", secrets: {}, ...extra });

await leg("T1 the rehearsal deploy conforms with no faults", async () => {
  eq(await adapters.deployConformance(prov.rehearsalDeploy, request(fresh())), [], "conformance");
});
await leg("T2 the rehearsal database conforms with no faults", async () => {
  eq(await adapters.databaseConformance(prov.rehearsalDatabase, place(fresh())), [], "conformance");
});
await leg("T3 fail 2 makes the next two calls fail with the provider's sentence and nothing is kept as live", async () => {
  const dir = fresh({ fail: 2 });
  const a = await prov.rehearsalDeploy.deploy(request(dir));
  const b = await prov.rehearsalDeploy.deploy(request(dir));
  yes(!a.ok && !b.ok && /503/.test(a.note) && /503/.test(b.note), `both calls fail: ${a.note} / ${b.note}`);
  eq(prov.rehearsedCommit(dir, "web", "staging"), null, "nothing recorded as live");
  const c = await prov.rehearsalDeploy.deploy(request(dir));
  yes(c.ok && prov.rehearsedCommit(dir, "web", "staging") === "a".repeat(40), "the third call works, the count was used up");
  const d = fresh({ fail: 1 });
  yes((await adapters.databaseConformance(prov.rehearsalDatabase, place(d))).some((x: string) => x.includes("503")), "the database stand-in fails the same way");
});
await leg("T4 slow_ms makes every call wait and the wait is told, and the call still ends", async () => {
  const dir = fresh({ slow_ms: 120 });
  const t0 = Date.now();
  const r = await prov.rehearsalDeploy.deploy(request(dir));
  yes(r.ok && Date.now() - t0 >= 100 && r.note.includes("waited 120 ms"), `slow and told: ${r.note}`);
});
await leg("T5 forget 1 loses what was kept, and the check says a live deploy is found gone", async () => {
  const dir = fresh({ forget: 1 });
  const found = await adapters.deployConformance(prov.rehearsalDeploy, request(dir));
  yes(found.some((x: string) => x.includes("found gone")), `said so: ${JSON.stringify(found)}`);
  const lone = fresh({ forget: 1 });
  yes((await prov.rehearsalDeploy.deploy(request(lone))).ok, "the call itself works");
  eq(prov.rehearsedCommit(lone, "web", "staging"), null, "gone");
  const d = fresh({ forget: 1 });
  const made = await prov.rehearsalDatabase.create(place(d));
  yes(!existsSync(join(d, "rehearsal", `${made.id}.sqlite`)), "the database file is gone after its one call");
});
await leg("T6 kubernetes deploy and rollback test and write one installation at a time, with a stand-in kubectl", async () => {
  const bin = join(T, "k8s-bin"), log = join(T, "kubectl.log"), state = join(T, "deployment.json");
  mkdirSync(bin, { recursive: true });
  const marker = "autonomi.dev/deployment-id", uidTag = "autonomi.dev/deployment-uid";
  const image = (commit: string) => "registry.example.test/web:" + commit;
  const workload = () => ({
    apiVersion: "apps/v1", kind: "Deployment", metadata: { namespace: "shop", name: "web", resourceVersion: "104", generation: 1, uid: "uid-one" },
    spec: { replicas: 2, template: {
      metadata: { labels: { app: "web" }, annotations: { keep: "existing", other: "private-annotation" } as Record<string, string> },
      spec: { containers: [{ name: "sidecar", image: "other:1" }, { name: "web", image: image("0".repeat(40)) }] },
    } },
    status: { observedGeneration: 1, replicas: 2, updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 },
  });
  const save = (deployment: ReturnType<typeof workload>, fault = "") => writeFileSync(state, JSON.stringify({ deployment, fault }));
  const current = (): ReturnType<typeof workload> => JSON.parse(readFileSync(state, "utf8")).deployment;
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((s) => JSON.parse(s) as string[]);
  // Apply JSON Patch to a copy and persist only after all tests pass. A competing writer can move the resource before or after the patch.
  writeFileSync(join(bin, "kubectl"), `#!/usr/bin/env bun
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const file = ${JSON.stringify(state)}, args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const { deployment: d, fault } = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify({ deployment: d, fault }));
const fail = () => { console.error("private-server-message"); process.exit(1); };
const [flag, namespace, verb, item, ...rest] = args;
if (flag !== "-n" || namespace !== d.metadata.namespace) fail();
const tags = d.spec.template.metadata.annotations, marker = ${JSON.stringify(marker)};
if (verb === "get" && item === "deployment" && rest.join(" ") === "web -o json") {
  if (fault === "unreadable") fail();
  console.log(JSON.stringify(d));
} else if (verb === "patch" && item === "deployment/web" && rest[0] === "--type=json" && rest.at(-2) === "-p") {
  if (fault === "race" || fault === "version") {
    if (fault === "race") tags[marker] = "competitor";
    d.metadata.resourceVersion = String(Number(d.metadata.resourceVersion) + 1);
    save();
  }
  for (const { op, path, value } of JSON.parse(rest.at(-1))) {
    const keys = path.slice(1).split("/").map(k => k.replaceAll("~1", "/").replaceAll("~0", "~"));
    const key = keys.pop(), base = keys.reduce((o, k) => o[k], d);
    if (op === "test") { if (base[key] !== value) fail(); }
    else if (op === "add" || (op === "replace" && key in base)) base[key] = value;
    else fail();
  }
  d.metadata.resourceVersion = String(Number(d.metadata.resourceVersion) + 1);
  d.metadata.generation++;
  if (fault === "admission") d.spec.template.metadata.labels.managed = "admitted";
  save();
  if (rest.slice(1, 3).join(" ") === "-o json" && fault !== "lost") {
    if (fault === "mismatch") d.spec.template.spec.containers[1].image = "wrong:1";
    console.log(JSON.stringify(d));
  }
} else if (verb === "rollout" && item === "status" && rest[0] === "deployment/web") {
  if (fault === "timeout") fail();
  if (fault === "template" || fault === "scale") {
    d.metadata.generation++;
    if (fault === "template") d.spec.template.spec.containers[0].image = "replacement:1";
    else d.spec.replicas = d.status.replicas = d.status.updatedReplicas = d.status.readyReplicas = d.status.availableReplicas = 3;
  }
  if (fault !== "stale") d.status.observedGeneration = d.metadata.generation;
  if (fault === "unhealthy") d.status.availableReplicas = 1;
  if (fault === "recreated") d.metadata.uid = "uid-two";
  if (fault === "superseded") tags[marker] = "another";
  if (fault === "image") d.spec.template.spec.containers[1].image = "other:2";
  save();
} else fail();
`);
  chmodSync(join(bin, "kubectl"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}` };
  const k = { ...target, provider: "kubernetes", kubernetes: { namespace: "shop", deployment: "web", image: "registry.example.test/web:{commit}" } };
  const { refusedBeforePatch } = await import(src("ship/adapters/kubernetes.ts"));
  const provider = adapters.DEPLOY_ADAPTERS.kubernetes, req = request(fresh(), { target: k, env });
  save(workload());
  const plan = await provider.plan(req);
  yes(plan.ok && plan.changes[0].includes(image(req.commit)) && calls().length === 1 && calls()[0]![2] === "get", "planning is read only");
  const forward: string[] = [];
  const r = await provider.deploy({ ...req, kubernetesForward: {
    authorize: () => { forward.push("consume:" + calls().length); return true; },
    refresh: async () => { forward.push("queue:" + calls().length); return true; },
    current: () => { forward.push("current:" + calls().length); return true; },
  } });
  yes(r.ok && r.ref === req.id, r.note);
  eq(forward, ["queue:2", "consume:2", "current:2"], "refresh the queue after get, then confirm policy and local authority before the patch");
  const live = current(), template = live.spec.template;
  eq(template.spec.containers.map(c => c.image), ["other:1", image(req.commit)], "only the named container changes");
  eq(template.metadata.annotations, { keep: "existing", other: "private-annotation", [marker]: req.id, [uidTag]: live.metadata.uid }, "existing annotations stay");
  eq(calls().slice(1).map(a => a[2]), ["get", "patch", "rollout", "get"], "one mutation and final read");
  const tests = () => JSON.parse(calls().filter(a => a[2] === "patch").at(-1)!.at(-1)!).filter((p: any) => p.op === "test").map((p: any) => p.path);
  eq(tests(), ["/metadata/uid", "/metadata/resourceVersion", "/spec/template/spec/containers/1/name", "/spec/template/spec/containers/1/image"], "guard before mutation");
  yes(provider.guardedRollback(k) && await provider.owns(req) && !(await provider.owns({ ...req, id: "other" })), "only this installation owns the active deployment");
  yes(/^[a-f0-9]{64}$/.test(r.template_sha256), "an admitted template has a portable fingerprint");
  const expectedDeployment = { commit: req.commit, deploy: req.id, template_sha256: r.template_sha256 };
  const back = { ...req, commit: "b".repeat(40), id: "dep-2", expectedDeployment };
  for (const guard of [{}, { kubernetesForward: { authorize: () => true, current: () => { throw new Error("unreadable approval"); } } }]) {
    const start = calls().length;
    const refused = await provider.deploy({ ...back, ...guard, kubernetesAdmitted: () => true });
    yes(!refused.ok && refused.note.includes("before the Kubernetes write"), "a journalled deployment requires its forward guard");
    eq(calls().slice(start).map(a => a[2]), ["get"], "missing or unreadable authority refuses a guarded replacement");
  }
  const stagesInOrder = ["queue", "consume", "current"];
  for (const loss of stagesInOrder) {
    const start = calls().length, stages: string[] = [];
    const mark = (stage: string) => { stages.push(stage); return stage !== loss; };
    const refused = await provider.deploy({ ...back, kubernetesForward: {
      authorize: () => mark("consume"), refresh: async () => mark("queue"), current: () => mark("current"),
    } });
    yes(!refused.ok && refusedBeforePatch(provider, refused) && !refusedBeforePatch(provider, { ...refused }),
      "only the original adapter refusal proves that no patch was submitted");
    eq(stages, stagesInOrder.slice(0, stagesInOrder.indexOf(loss) + 1), "stop on the first refusal without consuming approval again");
    eq(calls().slice(start).map(a => a[2]), ["get"], "refusal never submits a patch");
  }
  const { deployPolicyInputs } = await import(src("ship/targets.ts"));
  const policyRepo = fresh(), policyData = fresh();
  mkdirSync(join(policyRepo, ".loki"));
  const projectPolicy = join(policyRepo, ".loki", "policies.json");
  const globalPolicy = join(policyData, "policies.yaml");
  writeFileSync(projectPolicy, '{"actions":{"deploy":"allow"}}');
  for (const edit of [
    () => writeFileSync(projectPolicy, '{"actions":{"deploy":"deny"}}'),
    () => writeFileSync(globalPolicy, "actions:\n  deploy: deny\n"),
  ]) {
    const start = calls().length;
    const policyCurrent = deployPolicyInputs(policyRepo, { ...env, LOKI_DATA_DIR: policyData });
    const stopped = await provider.deploy({ ...back, kubernetesForward: {
      authorize: () => policyCurrent(),
      refresh: async () => { edit(); return true; },
      current: () => policyCurrent(),
    } });
    yes(refusedBeforePatch(provider, stopped), "a rules-only policy change during the remote refresh blocks deployment");
    eq(calls().slice(start).map(a => a[2]), ["get"], "policy drift submits no patch");
  }
  const pinned = { ...req, template_sha256: r.template_sha256 };
  const unchanged = await provider.plan({ ...req, expectedDeployment });
  const next = await provider.plan({ ...req, id: "next", expectedDeployment });
  yes(unchanged.ok && unchanged.changes.length === 0 && next.ok && next.changes.length === 1,
    "a second authorized installation of one image rolls the template");
  const unpinned = { ...back, expectedDeployment: { commit: req.commit, deploy: req.id } };
  const markerCheck = calls().length;
  yes(!(await provider.plan(req)).ok && !(await provider.plan({ ...req, id: "next" })).ok && !(await provider.plan(unpinned)).ok &&
    !(await provider.deploy(unpinned)).ok && !(await provider.rollback(unpinned)).ok,
    "markers alone cannot authorize a rollout or its reversal");
  yes(calls().slice(markerCheck).every(a => a[2] === "get"), "no writes without the original admitted template");
  const changed = structuredClone(live);
  changed.spec.template.spec.containers[0]!.image = "other:2";
  changed.status.observedGeneration = ++changed.metadata.generation;
  save(changed);
  const checkpoint = calls().length;
  yes(!await provider.owns(pinned) && !(await provider.plan({ ...req, expectedDeployment })).ok &&
    !(await provider.plan(back)).ok && !(await provider.rollback(back)).ok && !(await provider.deploy(back)).ok,
    "a later sidecar replacement invalidates ownership even when the image, UID and installation markers survive");
  yes(calls().slice(checkpoint).every(a => a[2] === "get"), "no patch against changed template");
  const scaled = structuredClone(live);
  scaled.status.observedGeneration = ++scaled.metadata.generation;
  scaled.spec.replicas = scaled.status.replicas = scaled.status.updatedReplicas = scaled.status.readyReplicas = scaled.status.availableReplicas = 3;
  save(scaled);
  yes(await provider.owns(pinned) && (await provider.plan({ ...req, expectedDeployment })).ok && (await provider.plan(back)).ok,
    "a healthy replica-only scale preserves admitted ownership and allows planning");
  const pendingScale = structuredClone(scaled);
  pendingScale.status.observedGeneration--;
  save(pendingScale);
  yes(!(await provider.plan({ ...req, expectedDeployment })).ok && !(await provider.owns(pinned)),
    "an unobserved generation cannot confirm the installation");
  save(scaled);
  const scaledRollback = await provider.rollback(back);
  yes(scaledRollback.ok && current().spec.replicas === 3 && await provider.owns({ ...back, template_sha256: scaledRollback.template_sha256 }),
    "an authorized rollback leaves the other controller's replica count intact");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("T6_OWNERSHIP replica_scale_preserved");
  save(scaled);
  // Start a new monitor process with only the signed on-disk installation,
  // then exercise the automatic rollback boundary against the same stand-in.
  const { placeOf, yesTo, moveTo } = await import(src("ship/environments.ts"));
  const { appendShip, shipFile, standings } = await import(src("ship/ledger.ts"));
  const { OWNER_CHANGED, NONE_CONFIRMED } = await import(src("ship/journeys.ts"));
  const recorded = (fingerprint?: string, production = false) => {
    const environment = production ? "production" : "staging";
    const dir = fresh();
    mkdirSync(join(dir, ".loki"), { recursive: true });
    const spec = { ...k, environments: [environment], url: { [environment]: k.url.staging },
      ...(production ? { errors: { url: "https://monitor.example.test/count", field: "count", window_s: 60, max_new: 1 } } : {}) };
    writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ production: { targets: [spec] } }));
    const p = placeOf(dir, env), setup = yesTo(p.policy.targets[0]).setup;
    for (const [id, commit] of [["prior", back.commit], [req.id, req.commit]]) {
      appendShip(p.recordDir, { id, kind: "deploy", at: new Date().toISOString(), target: k.name, environment, commit, by: "Dana",
        data: { end: "accepted", provider: k.provider, rehearsal: false, target_sha256: setup, verified: true,
          now: { commit, state: "live", healthy: true, url: k.url.staging, ...(id === req.id && fingerprint ? { template_sha256: fingerprint } : {}) } } });
    }
    return dir;
  };
  const restart = (dir: string, reverse: boolean, withdrawBeforePatch = false, interrupt = false) => {
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `
      globalThis.fetch = async () => { throw new Error("unexpected request"); };
      const { placeOf, rollBack } = await import(${JSON.stringify(src("ship/environments.ts"))});
      const { targetJourneys } = await import(${JSON.stringify(src("ship/deliver_local.ts"))});
      const p = placeOf(process.cwd());
      const observed = await targetJourneys(p, p.policy.targets[0], "staging");
      if (${interrupt}) {
        const { DEPLOY_ADAPTERS } = await import(${JSON.stringify(src("ship/adapters/index.ts"))});
        const real = DEPLOY_ADAPTERS.kubernetes;
        DEPLOY_ADAPTERS.kubernetes = { ...real, rollback: r => real.rollback({ ...r, kubernetesAdmitted: evidence => {
          if (!r.kubernetesAdmitted(evidence)) throw new Error("missing rollback admission");
          throw new Error("interrupted after admission");
        } }) };
      }
      let checks = 0;
      const back = ${reverse} ? await rollBack(p, { target: "web", environment: "staging", by: "Dana", reason: "monitor",
        deliveryOn: () => ++checks < 3 || !${withdrawBeforePatch} }).catch(e => {
          if (!${interrupt} || e.message !== "interrupted after admission") throw e;
          return null;
        }) : null;
      console.log(JSON.stringify({ reasons: observed?.reasons, rollback: back && [back.ok, ...back.refused, ...back.say] }));
    `], { cwd: dir, env, timeout: 30_000 });
    yes(child.exitCode === 0, "monitor did not restart: " + child.stderr.toString().slice(-400));
    return JSON.parse(child.stdout.toString());
  };
  const monitored = recorded(r.template_sha256);
  const monitorStart = calls().length;
  eq(restart(monitored, false).reasons, [NONE_CONFIRMED], "scale preserves ownership but cannot supply customer checks");
  const driftStart = calls().length;
  yes(driftStart > monitorStart, "the restarted monitor observed the scaled installation");
  save(changed);
  const lost = restart(monitored, true);
  eq(lost.reasons, [OWNER_CHANGED], "a fresh monitor rejects a changed sidecar");
  eq(lost.rollback, [false, OWNER_CHANGED], "the rollback independently checks ownership before reservation");
  yes(calls().length >= driftStart + 2 && !placeOf(monitored, env).lines.some((l: any) => l.kind === "rollback"),
    "both readers observed drift and no rollback was reserved");
  yes(calls().slice(driftStart).every(a => a[2] === "get"), "the restarted monitor sent no patch after sidecar drift");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("T6_OWNERSHIP restarted_sidecar_no_patch");
  // The stand-in records get before it replies. Withdraw one source of approval at that boundary.
  const { safeGit } = await import(src("util/safe_git.ts"));
  for (const loss of ["delivery", "queue", "window"]) {
    const dir = fresh();
    safeGit(dir, ["init", "-q"]);
    safeGit(dir, ["-c", "user.name=T6", "-c", "user.email=t6@example.test", "commit", "--allow-empty", "-qm", "candidate " + loss]);
    const commit = safeGit(dir, ["rev-parse", "HEAD"]).trim();
    mkdirSync(join(dir, ".loki"), { recursive: true });
    const spec = { name: k.name, provider: k.provider, kubernetes: k.kubernetes, environments: ["preview"] };
    const config = join(dir, ".loki/policies.json");
    writeFileSync(config, JSON.stringify({ production: { targets: [spec] } }));
    save(workload());
    const start = calls().length;
    const result = await moveTo(placeOf(dir, env), { target: k.name, environment: "preview", commit,
      deliveryOn: () => loss !== "delivery" || calls().length === start,
      queueApprovalCurrent: async () => {
        if (calls().length === start) return true;
        if (loss === "window") writeFileSync(config, JSON.stringify({ production: { targets: [{
          ...spec, change_windows: [{ start: "2000-01-01T00:00:00Z", end: "2000-01-02T00:00:00Z" }],
        }] } }));
        return loss !== "queue";
      },
    });
    const reason = loss === "queue" ? "original GitHub queue result" : loss === "window" ? "policy or approval changed" : "Delivery stopped";
    yes(!result.ok && result.refused.join(" ").includes(reason), loss + " withdrawal is reported before activation");
    eq(calls().slice(start).map(a => a[2]), ["get"], loss + " withdrawal sends no patch or rollback");
    eq(current(), workload(), "the prior workload did not change");
    const rows = placeOf(dir, env).lines.filter((row: any) => row.kind === "deploy");
    eq(rows.map((row: any) => [row.trusted, row.id === rows[0].id, row.data.end, row.data.provider_write ?? null]),
      [[true, true, "started", null], [true, true, "withdrawn", "blocked"]], "only the signed pending reservation is closed");
  }
  save(live);
  const withdrawn = restart(recorded(r.template_sha256), true, true);
  yes(withdrawn.rollback[0] === false && withdrawn.rollback.join(" ").includes("before the Kubernetes write"),
    "a stopped authorization after reservation and final provider read sends no patch");
  const legacy = restart(recorded(), true);
  yes(legacy.rollback[0] === false && legacy.rollback.join(" ").includes("template fingerprint"), "markers alone never authorize automatic rollback");
  const torn = recorded(r.template_sha256), file = shipFile(placeOf(torn, env).recordDir);
  writeFileSync(file, readFileSync(file, "utf8") + '{"id":"later"');
  eq(restart(torn, true).rollback, [false, OWNER_CHANGED], "a torn newer record cannot authorize recovery from the previous snapshot");
  yes(!placeOf(torn, env).lines.some((l: any) => l.kind === "rollback"), "no reservation on incomplete evidence");
  const production = recorded(r.template_sha256, true);
  const delayed = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `
    const { placeOf, yesTo } = await import(${JSON.stringify(src("ship/environments.ts"))});
    const { appendShip, newShipId } = await import(${JSON.stringify(src("ship/ledger.ts"))});
    const { newRecord, step } = await import(${JSON.stringify(src("ship/deliver.ts"))});
    const { repoId } = await import(${JSON.stringify(src("util/repo_record.ts"))});
    const { liveNowAndThen, localDeps } = await import(${JSON.stringify(src("ship/deliver_local.ts"))});
    const dir = process.cwd(), p = placeOf(dir);
    const RealDate = Date;
    let clock = Date.now(), count = 10, reads = 0;
    globalThis.Date = new Proxy(RealDate, {
      construct: (C, args) => Reflect.construct(C, args.length ? args : [clock]),
      get: (C, k) => k === "now" ? () => clock : Reflect.get(C, k),
    });
    globalThis.fetch = async url => {
      if (String(url) !== "https://monitor.example.test/count") throw new Error("unexpected address");
      reads++;
      return Response.json({ count });
    };
    const switchTo = act => appendShip(p.recordDir, { id: newShipId(new Date()), kind: "deliver", at: new Date().toISOString(),
      target: null, environment: null, commit: null, by: "Dana",
      data: { act, targets: ["web"], target_sha256: [yesTo(p.policy.targets[0]).setup] } });
    switchTo("on");
    const deps = localDeps(dir);
    const ask = liveNowAndThen(dir, process.env, p.recordDir, deps.journeys);
    const build = ${JSON.stringify(req.commit)};
    const change = newRecord({ repo: repoId(dir).key, change: "1", pr_url: "https://forge.example.test/web/pull/1",
      branch: "loki/web", base: "main", title: "Web change", head: build, run_id: null,
      ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: ["web"], now: new Date() });
    Object.assign(change, { state: "watching", merge_commit: build, done: ["deploy_production:web:" + build] });
    const baseline = await ask("live");
    count = 14;
    await ask("live");
    const early = reads;
    clock += 60_000;
    const held = await step(change, { ...deps, journeys: ask, save: () => {}, tell: async () => {} });
    const repeat = await ask("live");
    clock += 180_000;
    const stale = await ask("live");
    switchTo("off");
    await ask("live");
    console.log(JSON.stringify([baseline.reason?.includes("No journey counts"), early,
      held.state === "watching" && held.waits?.includes("exceeded the configured allowance"), repeat.reason === held.waits,
      !stale.ok && stale.reason.includes("could not be compared"), reads]));
  `], { cwd: production, env: { ...env, LOKI_JOURNEYS_EVERY: "1" }, timeout: 30_000 });
  yes(delayed.exitCode === 0, "delayed production watch failed: " + delayed.stderr.toString().slice(-400));
  eq(JSON.parse(delayed.stdout.toString()), [true, 1, true, true, true, 3],
    "the periodic watch holds for a delayed spike, ignores stale baselines, and stops reading when off");
  const monitorCalls = calls().slice(monitorStart);
  yes(monitorCalls.every(a => a[2] === "get"), "monitor restarts and blocked rollbacks send zero patches");
  const interrupted = recorded(r.template_sha256), start = calls().length;
  eq(restart(interrupted, true, false, true).rollback, null, "interrupted before rollout health");
  const pending = standings(placeOf(interrupted, env).lines)[0];
  eq([pending.commit, pending.state, pending.healthy], [back.commit, "unknown", false], "retain the admitted staging rollback without recovery credit");
  const late = current();
  late.status.observedGeneration = late.metadata.generation;
  save(late);
  const admitted = { ...back, id: pending.deploy, template_sha256: pending.template_sha256 };
  yes(admitted.template_sha256 && await provider.owns(admitted), "a new process can identify the pending installation");
  late.spec.template.spec.containers[0]!.image = "other:3";
  late.status.observedGeneration = ++late.metadata.generation;
  save(late);
  yes(!await provider.owns(admitted), "the interrupted installation cannot inherit an external sidecar change");
  yes(!restart(interrupted, true).rollback[0], "no automatic reversal of an interrupted rollout");
  eq(calls().slice(start).filter(a => a[2] !== "get").map(a => a[2]), ["patch"], "one admitted change, no second write or rollout");
  save(live);
  const unexpected: string[] = [];
  for (const missing of ["", marker, uidTag]) {
    const marked = structuredClone(live), start = calls().length;
    if (missing) delete marked.spec.template.metadata.annotations[missing];
    save(marked);
    const clash = await provider.deploy({ ...req, id: "new-record" });
    if (clash.ok || calls().slice(start).some(a => a[2] !== "get")) unexpected.push("overwrote " + (missing || "both markers"));
  }
  for (const fault of ["template", "lost", "mismatch"]) {
    save(live, fault);
    const result = await provider.rollback(back);
    if (result.ok || !result.unsure || result.note.includes("private-annotation")) unexpected.push("confirmed " + fault);
    const start = calls().length;
    const retry = await provider.rollback(back);
    if (retry.ok || calls().slice(start).some(a => a[2] !== "get")) unexpected.push("retried " + fault);
  }
  for (const fault of ["admission", "scale"]) {
    save(live, fault);
    const result = await provider.deploy(back);
    if (!result.ok || !result.template_sha256 || !await provider.owns({ ...back, template_sha256: result.template_sha256 })) unexpected.push("rejected " + fault);
  }
  eq(unexpected, [], "ownership before the write and exact admitted template after it");
  save(live);
  const prior = calls().length;
  for (const guard of [undefined, { ...expectedDeployment, commit: back.commit }, { ...expectedDeployment, deploy: "other" }]) {
    yes(!(await provider.rollback({ ...back, expectedDeployment: guard })).ok, "rollback needs the exact prior installation");
  }
  yes(!(await provider.deploy({ ...back, expectedDeployment: { ...expectedDeployment, deploy: "other" } })).ok, "a guarded deploy cannot overwrite another installation");
  const clone = current();
  clone.metadata.uid = "replacement";
  save(clone);
  yes(!(await provider.owns(req)) && !(await provider.rollback(back)).ok, "a recreated workload cannot inherit ownership");
  yes(calls().slice(prior).every(a => a[2] === "get"), "no write to the wrong installation");
  save(live, "version");
  yes(!(await provider.deploy(back)).ok && current().spec.template.metadata.annotations[marker] === req.id, "a concurrent resourceVersion change prevents the deploy");
  save(live, "race");
  const raced = await provider.rollback(back);
  yes(!raced.ok && !raced.note.includes("private-server-message") && current().spec.template.metadata.annotations[marker] === "competitor", "no overwrite after concurrent same-image update");
  yes(tests().includes("/spec/template/metadata/annotations/autonomi.dev~1deployment-id"), "the write itself checks the previous installation ID");
  save(live);
  const restored = await provider.rollback(back);
  yes(restored.ok && await provider.owns(back) && !(await provider.owns(req)), "rollback installs the earlier image with its new identity");
  for (const fault of ["stale", "unhealthy", "recreated", "superseded", "image", "timeout"]) {
    save(live, fault);
    const result = await provider.rollback(back);
    yes(!result.ok && result.unsure && !result.note.includes("private-server-message") && !(await provider.owns(back)), "no confirmation after " + fault);
    if (fault === "timeout") {
      const late = current();
      late.status.observedGeneration = late.metadata.generation;
      save(late);
      yes(result.template_sha256 && result.template_sha256 !== r.template_sha256 &&
        await provider.owns({ ...back, template_sha256: result.template_sha256 }), "a late rollout matches the admitted rollback fingerprint");
    }
  }
  const signed = { ...req, target: { ...k, kubernetes: { ...k.kubernetes, image_signer: "builder" } } };
  const firstPin = "sha256:" + "a".repeat(64), secondPin = "sha256:" + "b".repeat(64);
  const firstSigned = { ...signed, image_digest: firstPin };
  save(workload());
  const before = calls().length;
  for (const image_digest of [undefined, firstPin.toUpperCase(), firstPin + "\n", firstPin.slice(1)]) {
    yes(!(await provider.deploy({ ...signed, image_digest })).ok, "a signed target requires an exact digest");
  }
  yes(calls().length === before, "invalid digests stop before kubectl");
  const installed = await provider.deploy(firstSigned);
  yes(installed.ok && installed.image_digest === firstPin && installed.template_sha256 &&
    current().spec.template.spec.containers[1].image === image(req.commit) + "@" + firstPin, "the admitted image and evidence carry the digest");
  yes(await provider.owns(firstSigned) && !(await provider.owns({ ...firstSigned, image_digest: secondPin })), "ownership checks the exact digest");
  const previous = { ...expectedDeployment, image_digest: firstPin, template_sha256: installed.template_sha256 };
  const rollback = { ...back, target: signed.target, image_digest: secondPin, expectedDeployment: previous };
  const beforeRollback = calls().length;
  yes(!(await provider.rollback({ ...rollback, image_digest: undefined })).ok, "rollback needs the destination digest");
  yes(!(await provider.rollback({ ...rollback, expectedDeployment: { ...previous, image_digest: secondPin } })).ok, "rollback checks the active digest");
  yes(calls().slice(beforeRollback).every(a => a[2] === "get"), "a failed digest check never writes");
  const rolledBack = await provider.rollback(rollback);
  yes(rolledBack.ok && rolledBack.image_digest === secondPin && await provider.owns(rollback), "rollback restores the requested digest");
  save(workload(), "mismatch");
  const mismatch = await provider.deploy(firstSigned);
  yes(!mismatch.ok && mismatch.unsure, "an admission response with a different image cannot confirm deployment");
  save(live, "unreadable");
  const unreadable = await provider.plan(req);
  yes(!(await provider.deploy(req)).ok && !(await provider.owns(req)) && !unreadable.ok && !unreadable.changes.length &&
    !unreadable.note.includes("private-server-message"), "unreadable workloads never confirm an installation or print server output");
  yes(!readFileSync(log, "utf8").includes("private-annotation"), "unrelated annotation values stay off the command line");
  const each = { ...k, environments: ["preview", "production"], kubernetes: { ...k.kubernetes, namespace: "shop-{environment}" } };
  const empty = workload();
  empty.metadata.namespace = "shop-staging";
  Reflect.deleteProperty(empty.spec.template.metadata, "annotations");
  save(empty);
  const first = await provider.deploy({ ...req, target: each });
  yes(first.ok && first.note.includes("which bytes the pods run is not confirmed") && first.note.includes("shop-staging") && current().spec.template.metadata.annotations[marker] === req.id, "{environment} is filled in and annotations can be created");
  const absent = await adapters.DEPLOY_ADAPTERS.kubernetes.plan(request(fresh(), { target: k, env: { ...process.env, PATH: join(T, "no-programs") } }));
  yes(!absent.ok && /kubectl/.test(absent.note), `a plan with no kubectl on this machine is not a plan: ${JSON.stringify(absent)}`);
  // the policy refuses a target whose environments would all roll the same deployment, and one whose builds share an image
  const { policyRefusal } = await import(src("ship/targets.ts"));
  const held = (t: unknown): string | null => {
    const dir = fresh();
    mkdirSync(join(dir, ".loki"), { recursive: true });
    writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [t] } }));
    return policyRefusal(dir, { target: "web", environment: "preview", commit: "a".repeat(40) });
  };
  yes(held(k)?.includes("{environment}"), `one deployment for three environments: ${held(k)}`);
  yes(held({ ...each, kubernetes: { ...each.kubernetes, image: "registry.example.test/web:latest" } })?.includes("{commit}"), "an image without {commit}");
  const mine = { name: "web", environments: ["preview"], provider: "local", local: { start: ["node", "server.js"], port: 4100 } };
  yes(held({ ...mine, url: { preview: "https://other.example" } })?.includes(".url does not go with provider local") && !held(mine)?.includes(".url"), `a local app checked at an address that is not its own: ${held(mine)}`);
  yes(held({ ...each, kubernetes: { ...each.kubernetes, context: "--server=x" } })?.includes("dash"), "a context that is an option");
  eq(held(each), null, "a target with {environment} is taken");
  const none = await adapters.DEPLOY_ADAPTERS.kubernetes.deploy(request(fresh(), { env }));
  yes(!none.ok && none.note.includes("kubernetes block"), "a target with no kubernetes block is refused in a sentence");
});
await leg("T7 no core file holds a vendor name", async () => {
  const vendors = /vercel|neon|netlify|\bfly\b|flyctl|wrangler|cloudflare/i;
  for (const f of ["ship/database.ts", "ship/providers.ts", "ship/credentials.ts", "ship/targets.ts", "ship/environments.ts", "ship/deploy.ts", "ship/help.ts", "commands/rollback.ts", "transform/cutover.ts"]) {
    const hit = readFileSync(src(f), "utf8").split("\n").findIndex((l) => vendors.test(l));
    yes(hit < 0, `${f} line ${hit + 1} holds a vendor name`);
  }
});

const pgExecutables = ["initdb", "pg_ctl", "postgres"];
const missing = pgExecutables.filter(name => !Bun.which(name));
if (missing.length && process.env.LOKI_ENTERPRISE_SIMULATION !== "1") {
  lines.push("SKIP T8 the postgres adapter conformance: missing local " + missing.join(", "));
} else await leg("T8 the postgres adapter conforms on a private loopback cluster", async () => {
  yes(missing.length === 0, "missing required local PostgreSQL tools: " + missing.join(", "));
  const dir = mkdtempSync(join(T, "postgres-conformance-")), data = join(dir, "data"), pwfile = join(dir, "pw");
  const host = "127.0.0.1", password = randomBytes(24).toString("hex");
  const local = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    local.once("error", reject);
    local.listen(0, host, () => {
      const address = local.address();
      local.close(error => error ? reject(error) : typeof address === "object" && address ? resolve(address.port) : reject(Error("no loopback port")));
    });
  });
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, TMPDIR: dir, LC_ALL: "C" };
  const run = (argv: string[]) => Bun.spawnSync(argv, { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 35_000 });
  writeFileSync(pwfile, password + "\n", { flag: "wx", mode: 0o600 });
  const stop = () => !existsSync(join(data, "postmaster.pid")) ||
    run(["pg_ctl", "-D", data, "-m", "immediate", "-w", "-t", "20", "stop"]).exitCode === 0;
  const interrupt = () => { stop(); process.exit(130); };
  const terminate = () => { stop(); process.exit(143); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    const init = run(["initdb", "-D", data, "--no-locale", "-E", "UTF8", "-U", "drill",
      "--auth-host=scram-sha-256", "--auth-local=trust", "--pwfile", pwfile]);
    yes(init.exitCode === 0, "private initdb failed");
  } finally { unlinkSync(pwfile); }
  try {
    const started = run(["pg_ctl", "-D", data, "-l", join(dir, "postgres.log"), "-w", "-t", "20",
      "-o", `-h ${host} -p ${port} -c unix_socket_directories=''`, "start"]);
    yes(started.exitCode === 0, "private PostgreSQL did not become ready");
    const url = `postgres://drill:${password}@${host}:${port}/postgres`;
    const p = place(fresh(), { target: { ...target, database: { provider: "postgres" } }, secrets: { POSTGRES_ADMIN_URL: url } });
    const findings = await adapters.databaseConformance(adapters.DATABASE_ADAPTERS.postgres, p);
    eq(findings.map((finding: string) => finding.split(password).join("[redacted]")), [], "conformance");
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    yes(stop(), "private PostgreSQL did not stop");
  }
}, "local PostgreSQL");
console.log(lines.join("\n"));
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
