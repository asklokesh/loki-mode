import "./home-guard.ts";
// Driver for the check that names drift (loki-ts/src/drift/check.ts): a runs row whose cost was changed is named and mended, a Hub that holds lines 4 to 8
// of 8 is named with "send the missing lines" and not called edited, a clean store says "Everything agrees", a run that lives on another machine is
// "not compared". Prints "PASS <leg>" or "FAIL <leg>: <why>". Hermetic: in-process SQLite files and scratch folders under the temp directory in argv[3], no
// server is bound, nothing is spawned, no network. Run it with a throwaway HOME.
// Usage: bun drift.ts <repo root> <temp dir>
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { sourceId } = await import(join(CP, "shipper/ship.ts"));
const { checkHub, checkLocal, renderReport } = await import(join(ROOT, "loki-ts/src/drift/check.ts"));
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, () => void>)[k] = () => {};
process.stderr.write = (() => true) as typeof process.stderr.write;

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
let n = 0;
const mk = () => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ghImpl: (async () => ({ code: 1, stdout: "", stderr: "stub" })) as never });
};
type App = ReturnType<typeof mk>;
const ev = (run: string, seq: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(), run, type, stage, data });
/** Eight lines: started, intake, pull request, a cost line, two more, the receipt, the end (cost 2). */
const eight = (run: string) => [
  ev(run, 0, "run.started", { provider: "claude", model: "haiku", task_source: "text", origin_repo: "acme/api" }),
  ev(run, 1, "stage.completed", { title: "Add paging" }, "intake"),
  ev(run, 2, "stage.started", {}, "implement"),
  ev(run, 3, "cost", { usd: 2, input_tokens: 10, output_tokens: 5, model: "haiku" }, "implement"),
  ev(run, 4, "stage.completed", {}, "implement"),
  ev(run, 5, "pr.opened", { url: "https://github.com/acme/api/pull/1", draft: false }),
  ev(run, 6, "receipt.sealed", { verdict: "FAILED", signed: false, receipt_sha256: null, path: null, not_proven: [] }, "seal"),
  ev(run, 7, "run.completed", { verdict: "FAILED", not_proven: [], cost_usd: 2, pr_url: "https://github.com/acme/api/pull/1" }),
];
const send = async (t: App, source: string, run: string, events: unknown[]) => {
  const r = await t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ source, run_id: run, events }) }), LOOP);
  ok(r.status === 200, `ingest ${source}/${run}: ${r.status} ${await r.text()}`);
};
const fetchVia = (t: App) => (async (url: string | URL | Request, init?: RequestInit) => t.app.fetch(new Request(String(url), { headers: { host: "127.0.0.1", ...(init?.headers as Record<string, string> | undefined) } }), LOOP)) as unknown as typeof fetch;
const HUB = { url: "http://127.0.0.1", headers: {} as Record<string, string> };

await leg("a clean store says Everything agrees", async () => {
  const t = mk();
  await send(t, "aaaaaaaaaaaaaaaa", "r1", eight("r1"));
  await send(t, "aaaaaaaaaaaaaaaa", "r2", eight("r2"));
  const r = checkHub(t.db);
  eq([r.say, r.differences.length], ["Everything agrees", 0], "report");
  ok(r.compared >= 2, `compared ${r.compared}`);
});

await leg("a run sealed with a trusted runner's key agrees on a Hub that lists other keys", async () => { // plant: projectRun in drift/check.ts without hubKeys
  const { createHash, createPublicKey, generateKeyPairSync, sign } = await import("node:crypto");
  const { kidOf } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
  const key = generateKeyPairSync("ed25519").privateKey, pub = createPublicKey(key), kid = kidOf(pub);
  const jwk = pub.export({ format: "jwk" }), pem = join(T, "listed.pem"), was = process.env["LOKI_CP_RECEIPT_PUBKEYS"];
  writeFileSync(pem, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  process.env["LOKI_CP_RECEIPT_PUBKEYS"] = pem;
  try {
    const t = mk();
    t.db.$client.query("insert into runners (org_id, id, name, kind, key_kid, key_jwk, key_state, first_seen, last_heard_at) values ('', 'k1', 'box', 'runner', ?, ?, 'trusted', ?, ?)").run(kid, JSON.stringify(jwk), "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
    const lines = eight("k1").slice(0, 6);
    const sealed = () => {
      const sum = createHash("sha256").update(lines.map((e) => `${JSON.stringify(e)}\n`).join("")).digest("hex");
      lines.push(ev("k1", lines.length, "log.sealed", { kid, events_sha256: sum, tampered: false, sig: sign(null, Buffer.from(`${sum}:false`), key).toString("base64url") }));
    };
    lines.push(ev("k1", 6, "receipt.sealed", { verdict: "FAILED", signed: true, kid, receipt_sha256: "a".repeat(64), path: null, not_proven: [] }, "seal"));
    sealed();
    lines.push(ev("k1", 8, "run.completed", { verdict: "FAILED", not_proven: [], cost_usd: 3, pr_url: "https://github.com/acme/api/pull/1" }));
    sealed();
    await send(t, "aaaaaaaaaaaaaaaa", "k1", lines);
    eq(t.db.$client.query("select tampered, sig_checked, cost_usd from runs where run_id = 'k1'").get(), { tampered: 0, sig_checked: 1, cost_usd: 3 }, "row");
    eq(checkHub(t.db).say, "Everything agrees", "report");
  } finally {
    if (was === undefined) delete process.env["LOKI_CP_RECEIPT_PUBKEYS"];
    else process.env["LOKI_CP_RECEIPT_PUBKEYS"] = was;
  }
});

await leg("a runs row with a changed cost is named with both values and mended from its events", async () => {
  const t = mk();
  await send(t, "aaaaaaaaaaaaaaaa", "r1", eight("r1"));
  t.db.$client.query("update runs set cost_usd = 9 where run_id = 'r1'").run();
  const named = checkHub(t.db);
  const d = named.differences.find((x: { what: string }) => x.what.endsWith("r1: cost"));
  ok(d, `no cost difference: ${JSON.stringify(named.differences.map((x: { what: string }) => x.what))}`);
  eq([d.a.value, d.b.value, d.mend, d.mended], ["$9.00", "$2.00", "counted again from its events", false], "named, not mended");
  ok(/9/.test(d.say) && /2/.test(d.say), `sentence ${d.say}`);
  const mended = checkHub(t.db, { mend: true });
  ok(mended.differences.length > 0 && mended.differences.every((x: { mended: boolean }) => x.mended), "mended flag");
  const after = checkHub(t.db);
  eq([after.say, (t.db.$client.query("select cost_usd c from runs where run_id = 'r1'").get() as { c: number }).c], ["Everything agrees", 2], "after the mend");
});

const local = join(T, "local"); mkdirSync(join(local, ".loki", "runs", "rl"), { recursive: true });
writeFileSync(join(local, ".loki", "runs", "rl", "events.jsonl"), eight("rl").map((e) => JSON.stringify(e)).join("\n") + "\n");
const SRC = sourceId(local);

await leg("a Hub that holds lines 4 to 8 of 8 is told to be sent the missing lines, and the record is not called edited", async () => {
  const t = mk();
  await send(t, SRC, "rl", eight("rl").slice(3));
  const r = await checkLocal(local, HUB, { env: {}, fetchImpl: fetchVia(t) });
  const d = r.differences.find((x: { what: string }) => x.what.includes("lines on the Hub"));
  ok(d, `no lines difference: ${JSON.stringify(r)}`);
  eq([d.mend, d.a.value, d.b.value], ["send the missing lines", "8 lines", "5 lines"], "values");
  ok(/send the missing lines/.test(d.say), `sentence ${d.say}`);
  ok(!/edited|changed|tamper/i.test(d.say.replace("is not edited", "")), `called edited: ${d.say}`);
  ok(/\bnot edited\b/.test(d.say), "says the record is not edited");
  ok(renderReport(r).includes("send the missing lines"), "plain list");
  await send(t, SRC, "rl", eight("rl").slice(0, 3));
  eq((await checkLocal(local, HUB, { env: {}, fetchImpl: fetchVia(t) })).say, "Everything agrees", "after the lines are sent");
});

await leg("a run that lives on another machine is not compared, never agrees", async () => {
  const t = mk();
  await send(t, SRC, "rl", eight("rl"));
  await send(t, "ffffffffffffffff", "elsewhere", eight("elsewhere"));
  const r = await checkLocal(local, HUB, { env: {}, fetchImpl: fetchVia(t) });
  ok(r.not_compared >= 1, `not_compared ${r.not_compared}`);
  ok(!r.differences.some((x: { what: string }) => x.what.includes("elsewhere")), "named as a difference");
  eq(r.compared, 1, "only the run held here is compared");
});

await leg("a Hub that answers nothing is Not compared, never Everything agrees", async () => {
  const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  const r = await checkLocal(local, HUB, { env: {}, fetchImpl: down });
  eq([r.say, r.compared, r.differences.length], ["Not compared", 0, 0], "report");
  ok(r.not_compared >= 1, `not_compared ${r.not_compared}`);
});

await leg("loki doctor does not pass a check that compared nothing", async () => {
  const { numbersCheck } = await import(join(ROOT, "loki-ts/src/commands/doctor.ts"));
  const real = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  try {
    const r = await numbersCheck({ LOKI_CONTROL_URL: HUB.url }, local);
    eq([r?.status, r?.say], ["warn", "Not compared"], "row");
  } finally { globalThis.fetch = real; }
});

await leg("a person held to one organisation reads Not compared, not Everything agrees", async () => {
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  const { heldTo } = await import(join(CP, "server/routes/drift.ts"));
  const report = { checked_at: new Date().toISOString(), compared: 0, not_compared: 1, differences: [], say: "Not compared" };
  eq(actorStore.run({ kind: "user", orgId: "o1", repos: null, company: null }, () => heldTo(mk().db, report)).say, "Not compared", "say");
});

await leg("a run on another machine is found past the first page of the Hub's list, and a refused list is not compared", async () => {
  const t = mk();
  await send(t, SRC, "rl", eight("rl"));
  await send(t, "ffffffffffffffff", "zz-elsewhere", eight("zz-elsewhere")); // sorts after "rl", so it is on the second page
  const via = fetchVia(t);
  const paged = (async (url: string, init?: RequestInit) => via(url.replace("limit=500", "limit=1"), init)) as unknown as typeof fetch;
  eq((await checkLocal(local, HUB, { env: {}, fetchImpl: paged })).not_compared, 1, "second page");
  const refused = (async (url: string, init?: RequestInit) => (url.includes("/v1/runs?") ? new Response("{}", { status: 500 }) : via(url, init))) as unknown as typeof fetch;
  eq((await checkLocal(local, HUB, { env: {}, fetchImpl: refused })).not_compared, 1, "refused list");
});

await leg("a log that cannot be read is not compared, and the other runs still are", async () => {
  const dir = join(T, "unreadable");
  mkdirSync(join(dir, ".loki", "runs", "bad", "events.jsonl"), { recursive: true }); // a folder where the log belongs: reading it throws
  mkdirSync(join(dir, ".loki", "runs", "rl"), { recursive: true });
  writeFileSync(join(dir, ".loki", "runs", "rl", "events.jsonl"), eight("rl").map((e) => JSON.stringify(e)).join("\n") + "\n");
  const t = mk();
  await send(t, sourceId(dir), "rl", eight("rl"));
  const r = await checkLocal(dir, HUB, { env: {}, fetchImpl: fetchVia(t) });
  eq([r.compared, r.not_compared, r.differences.length], [1, 1, 0], "report");
});

await leg("runs older than the newest ones checked are counted as not compared", async () => {
  const one = mk(), two = mk();
  await send(one, "aaaaaaaaaaaaaaaa", "r1", eight("r1"));
  await send(two, "aaaaaaaaaaaaaaaa", "r1", eight("r1"));
  await send(two, "aaaaaaaaaaaaaaaa", "r2", eight("r2"));
  eq(checkHub(two.db, { newest: 1 }).not_compared, checkHub(one.db).not_compared + 1, "not compared");
});

process.stdout.write(out.join("\n") + "\n");
