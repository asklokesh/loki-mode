// Legs for the deploy and database adapters (loki-ts/src/ship/adapters), run by tests/min/delivery.sh. Hermetic: a throwaway HOME, the rehearsal pair as the
// stand-in with its faults, a stand-in kubectl script on PATH, and Postgres only when LOKI_TEST_POSTGRES_URL is set. Every pass here is a stand-in pass and
// says so. Prints "PASS <leg>", "SKIP <leg>: <why>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun ship-adapters.ts <repo root> <tmp dir>
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const adapters = await import(src("ship/adapters/index.ts"));
const prov = await import(src("ship/providers.ts"));

const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name} (stand-in)`);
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
  const provider = adapters.DEPLOY_ADAPTERS.kubernetes, req = request(fresh(), { target: k, env });
  save(workload());
  const plan = await provider.plan(req);
  yes(plan.ok && plan.changes[0].includes(image(req.commit)) && calls().length === 1 && calls()[0]![2] === "get", "planning is read only");
  const r = await provider.deploy(req);
  yes(r.ok && r.ref === req.id, r.note);
  const live = current(), template = live.spec.template;
  eq(template.spec.containers.map(c => c.image), ["other:1", image(req.commit)], "only the named container changes");
  eq(template.metadata.annotations, { keep: "existing", other: "private-annotation", [marker]: req.id, [uidTag]: live.metadata.uid }, "existing annotations stay");
  eq(calls().slice(1).map(a => a[2]), ["get", "patch", "rollout", "get"], "one mutation and final read");
  const tests = () => JSON.parse(calls().filter(a => a[2] === "patch").at(-1)!.at(-1)!).filter((p: any) => p.op === "test").map((p: any) => p.path);
  eq(tests(), ["/metadata/uid", "/metadata/resourceVersion", "/spec/template/spec/containers/1/name", "/spec/template/spec/containers/1/image"], "guard before mutation");
  yes(provider.guardedRollback(k) && await provider.owns(req) && !(await provider.owns({ ...req, id: "other" })), "only this installation owns the active deployment");
  yes((await provider.plan(req)).changes.length === 0 && (await provider.plan({ ...req, id: "next" })).changes.length === 1, "a second installation of one image rolls the template");
  yes(/^[a-f0-9]{64}$/.test(r.template_sha256), "an admitted template has a portable fingerprint");
  const expectedDeployment = { commit: req.commit, deploy: req.id, template_sha256: r.template_sha256 };
  const back = { ...req, commit: "b".repeat(40), id: "dep-2", expectedDeployment };
  const pinned = { ...req, template_sha256: r.template_sha256 };
  const changed = structuredClone(live);
  changed.spec.template.spec.containers[0]!.image = "other:2";
  changed.status.observedGeneration = ++changed.metadata.generation;
  save(changed);
  const checkpoint = calls().length;
  yes(!await provider.owns(pinned) && !(await provider.rollback(back)).ok && !(await provider.deploy(back)).ok,
    "a later sidecar replacement invalidates ownership even when the image, UID and installation markers survive");
  yes(calls().slice(checkpoint).every(a => a[2] === "get"), "no patch against changed template");
  const scaled = structuredClone(live);
  scaled.status.observedGeneration = ++scaled.metadata.generation;
  scaled.spec.replicas = scaled.status.replicas = scaled.status.updatedReplicas = scaled.status.readyReplicas = scaled.status.availableReplicas = 3;
  save(scaled);
  yes(await provider.owns(pinned), "a healthy replica-only scale preserves admitted ownership");
  // Start a new monitor process with only the signed on-disk installation,
  // then exercise the automatic rollback boundary against the same stand-in.
  const { placeOf, yesTo } = await import(src("ship/environments.ts"));
  const { appendShip } = await import(src("ship/ledger.ts"));
  const { OWNER_CHANGED, NONE_CONFIRMED } = await import(src("ship/journeys.ts"));
  const recorded = (fingerprint?: string) => {
    const dir = fresh();
    mkdirSync(join(dir, ".loki"), { recursive: true });
    writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ production: { targets: [{ ...k, environments: ["staging"] }] } }));
    const p = placeOf(dir, env), setup = yesTo(p.policy.targets[0]).setup;
    for (const [id, commit] of [["prior", back.commit], [req.id, req.commit]]) {
      appendShip(p.recordDir, { id, kind: "deploy", at: new Date().toISOString(), target: k.name, environment: "staging", commit, by: "Dana",
        data: { end: "accepted", provider: k.provider, rehearsal: false, target_sha256: setup, verified: true,
          now: { commit, state: "live", healthy: true, url: k.url.staging, ...(id === req.id && fingerprint ? { template_sha256: fingerprint } : {}) } } });
    }
    return dir;
  };
  const restart = (dir: string, reverse: boolean) => {
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `
      globalThis.fetch = async () => { throw new Error("unexpected request"); };
      const { placeOf, rollBack } = await import(${JSON.stringify(src("ship/environments.ts"))});
      const { targetJourneys } = await import(${JSON.stringify(src("ship/deliver_local.ts"))});
      const p = placeOf(process.cwd());
      const observed = await targetJourneys(p, p.policy.targets[0], "staging");
      const back = ${reverse} ? await rollBack(p, { target: "web", environment: "staging", by: "Dana", reason: "monitor", deliveryOn: () => true }) : null;
      console.log(JSON.stringify({ reasons: observed.reasons, rollback: back && [back.ok, ...back.refused, ...back.say] }));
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
  save(live);
  const legacy = restart(recorded(), true);
  yes(legacy.rollback[0] === false && legacy.rollback.join(" ").includes("template fingerprint"), "markers alone never authorize automatic rollback");
  const monitorCalls = calls().slice(monitorStart);
  yes(monitorCalls.every(a => a[2] === "get"), "monitor restarts and blocked rollbacks send zero patches");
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
  yes(!(await provider.deploy(req)).ok && !(await provider.owns(req)) && !(await provider.plan(req)).note.includes("private-server-message"), "unreadable workloads never confirm an installation or print server output");
  yes(!readFileSync(log, "utf8").includes("private-annotation"), "unrelated annotation values stay off the command line");
  const each = { ...k, environments: ["preview", "production"], kubernetes: { ...k.kubernetes, namespace: "shop-{environment}" } };
  const empty = workload();
  empty.metadata.namespace = "shop-staging";
  Reflect.deleteProperty(empty.spec.template.metadata, "annotations");
  save(empty);
  const first = await provider.deploy({ ...req, target: each });
  yes(first.ok && first.note.includes("shop-staging") && current().spec.template.metadata.annotations[marker] === req.id, "{environment} is filled in and annotations can be created");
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

const url = process.env["LOKI_TEST_POSTGRES_URL"];
if (url) {
  await leg("T8 the postgres adapter conforms against the server named by LOKI_TEST_POSTGRES_URL", async () => {
    const p = place(fresh(), { target: { ...target, database: { provider: "postgres" } }, secrets: { POSTGRES_ADMIN_URL: url } });
    eq(await adapters.databaseConformance(adapters.DATABASE_ADAPTERS.postgres, p), [], "conformance");
  });
} else {
  lines.push("SKIP T8 the postgres adapter conformance: LOKI_TEST_POSTGRES_URL is not set");
}
console.log(lines.join("\n"));
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
