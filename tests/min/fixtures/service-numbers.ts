import "./home-guard.ts";
// The series of watched numbers and availability (loki-ts/src/ship/watched_numbers.ts) as the Hub's service record reads it.
// Usage: bun service-numbers.ts <repo root> <scratch dir>   Prints PASS or FAIL lines.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!, scratch = process.argv[3]!;
const W = await import(`${root}/loki-ts/src/ship/watched_numbers.ts`);
const { recordDir, repoId } = await import(`${root}/loki-ts/src/util/repo_record.ts`);
const S = await import(`${root}/packages/control-plane/src/server/service_record.ts`);
const say = (name: string, ok: unknown, got?: unknown): void => console.log(ok ? `PASS ${name}` : `FAIL ${name}: ${JSON.stringify(got)?.slice(0, 500)}`);

const dir = join(scratch, "shop");
mkdirSync(join(dir, ".loki"), { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main", dir]);
const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ p95: 120 }) });
const live = "http://127.0.0.1:9";
const number = { name: "latency", url: `http://127.0.0.1:${app.port}/n`, field: "p95", direction: "max", limit: 200, unit: "ms" };
const web = { name: "web", environments: ["production"], provider: "rehearsal", url: { production: live } };
const policy = (target: Record<string, unknown>): void => writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [target] } }));
const key = repoId(dir).key, series = W.seriesOf(recordDir(key), "web", live);
const rowOf = async (): Promise<any> => (await S.serviceRecord([{ key, dir }])).services[0];

policy({ ...web, numbers: [number], availability: { target: 0.99, window_s: 60 } });
let row = await rowOf();
say("with no series file every reading is not read yet", row?.numbers?.[0]?.state === "not read yet" && row.availability?.state === "not read yet" && row.numbers[0].value === null, row);

const read = (url: string) => W.watchNumbers([{ ...number, url }], { errors: undefined, secrets: {}, series, after: Promise.resolve() });
await W.watchNumbers([number], { errors: undefined, secrets: {}, series, after: Promise.resolve() });
row = await rowOf();
say("a reading under the limit is within, with no earlier one", row.numbers[0].state === "within" && row.numbers[0].value === 120 && row.numbers[0].previous === null, row.numbers[0]);

appendFileSync(series.file, '{"key":"cut');
app.stop(true);
const failed = await read(number.url);
row = await rowOf();
say("an address that cannot be read is unknown, never within or 0, and a cut line costs nothing", failed[0].state === "unknown" && row.numbers[0].state === "unknown" && row.numbers[0].value === null && row.numbers[0].previous?.value === 120, row.numbers[0]);

await W.watchAvailability({ target: 0.99 }, { url: live, window_s: 0, series, env: { ...process.env, LOKI_DEPLOY_HEALTH_INTERVAL: "1" }, once: true });
row = await rowOf();
say("one health sample is unknown against the target and says whether it answered", row.availability.state === "unknown" && row.availability.answered === false && row.availability.value === null, row.availability);
say("another installation of the same target has its own series", W.keptReadings(W.seriesOf(recordDir(key), "web", "http://127.0.0.1:10"), "latency", W.numberSource(number))?.length === 0);

const A = await import(`${root}/loki-ts/src/ship/after_deploy.ts`);
say("the health address a rollback records is not asked with health_path twice", A.healthUrl({ health_path: "/health" }, A.installedUrl({ health_path: "/health" }, "https://shop.example/health")) === "https://shop.example/health" && A.installedUrl({}, "https://shop.example") === "https://shop.example");

policy(web);
row = await rowOf();
say("a number removed from the policy, and a target without the fields, show nothing", row.numbers.length === 0 && row.availability === null, row);

const shop = [{ key: "github.com/red/shop", dir }], actor = (orgId: string) => ({ kind: "user", orgId, userId: "u", tokenId: "t", role: "admin" });
const { openDb } = await import(`${root}/packages/control-plane/src/db/migrate.ts`), tn = await import(`${root}/packages/control-plane/src/db/tenancy.ts`);
const { db } = openDb(":memory:");
for (const org of ["red", "blue"]) tn.createOrg(db, { id: org });
tn.addProjectRepos(db, { orgId: "red", repos: ["red/shop"] });
say("a reader of another organisation gets no service of this one", S.reposSeen(db, shop, actor("blue")).length === 0 && S.reposSeen(db, shop, actor("red")).length === 1);
