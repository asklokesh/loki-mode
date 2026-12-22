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
await leg("T6 kubernetes sets the image and waits for the rollout, with a stand-in kubectl", async () => {
  const bin = join(T, "k8s-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(T, "kubectl.log");
  writeFileSync(join(bin, "kubectl"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`);
  chmodSync(join(bin, "kubectl"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}` };
  const k = { ...target, provider: "kubernetes", kubernetes: { namespace: "shop", deployment: "web", image: "registry.example.test/web:{commit}" } };
  const r = await adapters.DEPLOY_ADAPTERS.kubernetes.deploy(request(fresh(), { target: k, env }));
  yes(r.ok, r.note);
  const text = readFileSync(log, "utf8");
  yes(text.includes(`-n shop set image deployment/web web=registry.example.test/web:${"a".repeat(40)}`) && text.includes("-n shop rollout status deployment/web"), text);
  const back = await adapters.DEPLOY_ADAPTERS.kubernetes.rollback(request(fresh(), { target: k, env, commit: "b".repeat(40) }));
  yes(back.ok && readFileSync(log, "utf8").includes(`web:${"b".repeat(40)}`), "rollback sets the earlier image");
  const each = { ...k, environments: ["preview", "production"], kubernetes: { ...k.kubernetes, namespace: "shop-{environment}" } };
  yes((await adapters.DEPLOY_ADAPTERS.kubernetes.deploy(request(fresh(), { target: each, env }))).note.includes("shop-staging"), "{environment} is filled in");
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
