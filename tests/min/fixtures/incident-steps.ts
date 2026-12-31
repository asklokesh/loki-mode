import "./home-guard.ts";
// The steps of an incident of GET /v1/proposals (server/incident_steps.ts): `bun incident-steps.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>".
// Real records in a throwaway home: runs ingested into a Hub store, receipts in a scratch git repository, its delivery records and signed deploy lines.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env["LOKI_CONTROL_ALLOW_TEMP_SOURCES"] = "1";
const CP = join(ROOT, "packages/control-plane/src"), SRC = join(ROOT, "loki-ts/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { incidentSteps, recoveredStep } = await import(join(CP, "server/incident_steps.ts"));
const { tenantOf } = await import(join(CP, "db/tenancy.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const { computeReceiptHash } = await import(join(SRC, "engine10/verify_cmd.ts"));
const { newRecord, writeRecord } = await import(join(SRC, "ship/deliver.ts"));
const { appendShip, newShipId, shipRecordDir } = await import(join(SRC, "ship/ledger.ts"));

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };

const app = createApp({ dbPath: join(T, "control.db"), repoDir: T, loopbackOnly: true });
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };

interface RunSpec { pr?: boolean; running?: boolean; receipt?: "tests" | "no tests" | "absent" | "unsigned" | "oversize" | "missing" }
interface Scene { state?: string; item?: string | null; runs?: RunSpec[]; record?: { by?: string | null; merged?: boolean; takenBack?: boolean } | null; deploy?: { by: string | null } | null; folder?: boolean }
let n = 0;
/** One repository with its repair runs (oldest first), its delivery record of the newest run and the deploy that carried the fix. */
async function scene(o: Scene) {
  const k = ++n, repo = `acme/inc${k}`, dir = join(T, `repo-${k}`), source = k.toString(16).padStart(16, "0");
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=s", "-c", "user.email=s@invalid", ...a], { cwd: dir, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  git("commit", "-q", "--allow-empty", "-m", "fix");
  const sha = git("rev-parse", "HEAD"), item = o.item === undefined ? `q-${k}` : o.item;
  app.db.insert(schema.localRepos).values({ sourceId: source, realpath: dir, name: `checkout-${k}`, discoveredAt: new Date().toISOString() }).run();
  let newest = "";
  for (const [i, r] of (o.runs ?? []).entries()) {
    const run = `e10-${k}-${i}`, kind = r.receipt ?? "tests", at = (s: number) => new Date(Date.UTC(2026, 11, 1, i, 0, s)).toISOString();
    newest = run;
    const body: Record<string, unknown> = { run_id: run, verdict: "NOT_PROVEN", ...(kind === "absent" ? {} : { fail_before: [{ test: "t", class: "assertion", counted: kind !== "no tests" }, { test: "u", class: "import", counted: true }] }),
      ...(kind === "oversize" ? { padding: "x".repeat(4 * 1024 * 1024) } : {}) };
    const sha256 = computeReceiptHash(body);
    mkdirSync(join(dir, ".loki", "runs", run), { recursive: true });
    if (kind !== "missing") writeFileSync(join(dir, ".loki", "runs", run, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: sha256 }));
    const ev = (seq: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: at(seq), run, type, stage, data });
    const events = [ev(0, "run.started", { task_source: "text", origin_repo: repo, started_by: `queue:${item}` }),
      ...(r.running ? [] : [ev(1, "receipt.sealed", { verdict: "NOT_PROVEN", signed: kind !== "unsigned", receipt_sha256: sha256, not_proven: [] }, "seal"),
        ev(2, "run.completed", { verdict: "NOT_PROVEN", not_proven: [], ...(r.pr ? { pr_url: `https://github.com/${repo}/pull/8` } : {}) })])];
    // a signed receipt needs the log's seal after the run's end, or the Hub reads the log as changed; the Hub holds no key for it, so it checks the hash alone
    if (!r.running && kind !== "unsigned") {
      const sum = createHash("sha256").update(events.map((e) => `${JSON.stringify(e)}\n`).join("")).digest("hex");
      events.push(ev(3, "log.sealed", { kid: "suite", events_sha256: sum, tampered: false, sig: Buffer.alloc(64).toString("base64url") }));
    }
    const res = await app.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ source, run_id: run, events }) }), LOOP);
    eq(res.status, 200, `ingest ${run}`);
  }
  const records = shipRecordDir(dir, process.env), when = new Date(Date.now() - 600_000);
  if (o.record !== null) {
    const rec = newRecord({ repo, change: "8", pr_url: `https://github.com/${repo}/pull/8`, branch: "loki/fix", base: "main", title: "Fix", head: sha, run_id: newest, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: ["prod"], now: when });
    const merged = o.record?.merged !== false;
    writeRecord(records, { ...rec, state: o.record?.takenBack ? "taken_back" : merged ? "watching" : "opened", merge_commit: merged ? sha : null, merged_at: merged ? when.toISOString() : null,
      merged_by: merged ? (o.record?.by === undefined ? "ana" : o.record.by) : null });
  }
  if (o.deploy) appendShip(records, { id: newShipId(when), kind: "deploy", at: when.toISOString(), target: "prod", environment: "production", commit: sha, by: o.deploy.by, data: { end: "accepted", rehearsal: false, now: { commit: sha, state: "live", healthy: true, url: null } } });
  const cause = { build: sha, live_at: when.toISOString(), target: "prod", deploy_id: "ship-x", environment: "production", named_by: "deployment", evidence: [], say: "The cause.",
    changes: [{ change: "7", title: "Paging", pr_url: `https://github.com/${repo}/pull/7`, run_id: null, state: "watching", live_at: null, undo_step: null }] };
  const read = (named: boolean = true, end: unknown = null) => incidentSteps({ sqlite: app.db.$client, org: tenantOf(app.db, repo) ?? "", folderOf: () => (o.folder === false ? null : dir),
    proposal: { state: o.state ?? "accepted", repo, item_id: item, decided_by: "owner" }, headline: "2 error reports.", first_at: "2026-12-01T00:00:00Z",
    cause: named ? cause : { ...cause, named_by: null, changes: [] }, end: end as never });
  const later = (commit: string) => appendShip(records, { id: newShipId(new Date()), kind: "deploy", at: new Date().toISOString(), target: "prod", environment: "production", commit, by: "bo", data: { end: "accepted", rehearsal: false, now: { commit, state: "live", healthy: true, url: null } } });
  const before = () => { git("checkout", "-q", "--orphan", "other"); git("commit", "-q", "--allow-empty", "-m", "without the fix"); return git("rev-parse", "HEAD"); };
  return { read, repo, later, before };
}
const row = (got: { steps: { id: string; state: string }[] }, id: string) => got.steps.find((s) => s.id === id) as { id: string; state: string; say: string; at: string | null; by: string | null; link: string | null };

await leg("six steps in order, reported done, cause unknown with the pull request of one matched change", async () => {
  const s = await scene({ state: "proposed", item: null, record: null });
  const got = s.read();
  eq(got.steps.map((x: { id: string }) => x.id), ["reported", "cause", "fix", "case", "review", "live"], "order");
  eq([row(got, "reported").state, row(got, "reported").say, row(got, "reported").at], ["done", "2 error reports.", "2026-12-01T00:00:00Z"], "reported");
  eq([row(got, "cause").state, row(got, "cause").link], ["unknown", `https://github.com/${s.repo}/pull/7`], "cause");
  eq([row(s.read(false), "cause").state, row(s.read(false), "cause").link], ["unknown", null], "no named deployment");
  eq([row(got, "fix").state, row(got, "case").state, row(got, "review").state, row(got, "live").state], ["waiting", "unknown", "waiting", "waiting"], "nothing accepted");
});
await leg("a finished repair: fix, test, review and release done", async () => {
  const got = (await scene({ runs: [{ pr: true }], deploy: { by: "bo" } })).read();
  eq([row(got, "fix").state, row(got, "fix").by], ["done", "owner"], "fix");
  eq([row(got, "case").state, row(got, "case").say], ["done", "The fix has 1 test that fails on the code before the fix."], "case");
  eq([row(got, "review").state, row(got, "review").by], ["done", "ana"], "review");
  eq([row(got, "live").state, row(got, "live").by], ["done", "bo"], "live");
  eq([got.fix.merged, got.fix.live.state], [true, "yes"], "recovery counts from the release");
});
await leg("a running repair waits, one that ended without a pull request failed, one with no item is unknown", async () => {
  eq(row((await scene({ runs: [{ running: true }], record: null })).read(), "fix").state, "waiting", "running");
  eq(row((await scene({ runs: [{}], record: null })).read(), "fix").state, "failed", "no pull request");
  eq(row((await scene({ item: null, record: null })).read(), "fix").state, "unknown", "no item");
});
await leg("a repair stopped on a question waits, and merged work with no repair run is unknown", async () => {
  const asked = (await scene({ runs: [{}], record: null })).read(true, { say: "Loki has a question before it can go on.", ended: null, merged: false, over: false, asks: { source: "s", run: "r", question: "q" } });
  eq([row(asked, "fix").state, row(asked, "fix").say], ["waiting", "Loki has a question before it can go on."], "question");
  const lost = (await scene({ record: null })).read(true, { say: "The work ended: merged.", ended: null, merged: true, over: true, asks: null });
  eq([row(lost, "fix").state, row(lost, "fix").say], ["unknown", "The work is merged, and the repair run is not in the record."], "merged, no run");
});
await leg("of two repairs the newest is read", async () => {
  const got = (await scene({ runs: [{ pr: true }, { receipt: "no tests" }] })).read();
  eq([row(got, "fix").state, row(got, "case").state], ["failed", "failed"], "the older run's pull request and test do not count");
});
await leg("a receipt with no such test failed; a missing, unsigned or oversize one is unknown", async () => {
  eq(row((await scene({ runs: [{ pr: true, receipt: "no tests" }] })).read(), "case").say, "The fix has no test that fails on the code before the fix.", "no test");
  eq([row((await scene({ runs: [{ pr: true, receipt: "absent" }] })).read(), "case").state, row((await scene({ runs: [{ pr: true, receipt: "absent" }] })).read(), "case").say], ["unknown", "The receipt does not record whether a test fails without the fix."], "nothing measured");
  for (const receipt of ["missing", "unsigned", "oversize"] as const) eq(row((await scene({ runs: [{ pr: true, receipt }] })).read(), "case").state, "unknown", receipt);
});
await leg("review and release: not merged waits, a missing name is unknown, taken back failed, no folder unknown", async () => {
  const open = (await scene({ runs: [{ pr: true }], record: { merged: false } })).read();
  eq([row(open, "review").state, row(open, "live").state, open.fix.live.state], ["waiting", "waiting", "no"], "not merged");
  const anon = (await scene({ runs: [{ pr: true }], record: { by: null }, deploy: { by: null } })).read();
  eq([row(anon, "review").state, row(anon, "review").say, row(anon, "live").state, anon.fix.live.state], ["unknown", "Who merged it is not in the record.", "unknown", "yes"], "no names");
  const merged = (await scene({ runs: [{ pr: true }] })).read();
  eq([row(merged, "live").state, merged.fix.merged, merged.fix.live.state], ["waiting", true, "no"], "merged, not on production");
  eq(row((await scene({ runs: [{ pr: true }], record: { takenBack: true }, deploy: { by: "bo" } })).read(), "live").state, "failed", "taken back");
  const none = (await scene({ runs: [{ pr: true }], folder: false })).read();
  eq([row(none, "review").state, row(none, "live").state, none.fix.live.state], ["unknown", "unknown", "unknown"], "no folder");
});
await leg("a fix a later deploy took off is failed, and a merge only the work shows is unknown", async () => {
  const s = await scene({ runs: [{ pr: true }], deploy: { by: "bo" } });
  s.later(s.before());
  const off = s.read();
  eq([row(off, "live").state, off.fix.live.state], ["failed", "no"], "rolled off");
  const hand = (await scene({ runs: [{ pr: true }], record: null })).read(true, { say: "The work ended.", ended: null, merged: true, over: true, asks: null });
  eq([row(hand, "review").state, row(hand, "live").state, hand.fix.live.state], ["unknown", "unknown", "unknown"], "merged by hand");
});
await leg("the recovery step is what the wellness reading says", async () => {
  eq(["well", "not yet", "not measured"].map((state) => recoveredStep({ state: state as "well", say: "s" }).state), ["done", "failed", "unknown"], "states");
});
// This Hub has no organisations (tenancy off). Plant: signals.ts taking an error in only for tenantOf(db, repo) === org, which is null against "".
await leg("a Hub with no organisations raises the incident of its own repository", async () => {
  const s = await scene({ item: null, record: null });
  const ask = async (method: string, path: string, body?: unknown) => {
    const res = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
    const text = await res.text();
    eq(res.status, 200, `${method} ${path} ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
  process.env["LOKI_CONTROL_ALLOW_TMP"] = "1"; // the scene's checkouts are in a temporary folder, which the Hub does not list otherwise
  await ask("PUT", "/v1/switches/signals", { on: true });
  await ask("POST", "/v1/signals", [{ id: "no-org-1", source: "desk", text: "Paging failed", repo: s.repo, kind: "error", at: new Date().toISOString() }]);
  const got = (await ask("GET", "/v1/proposals")) as { proposals: { repo: string | null; incident?: unknown }[] };
  eq(got.proposals.filter((p) => p.repo === s.repo && p.incident).length, 1, "the incident");
  const raised = (got.proposals as { id?: string; repo: string | null }[]).find((p) => p.repo === s.repo)!;
  await ask("GET", `/v1/proposals?timeline=${raised.id}`); // Plant: timeline.ts seeing a repository only for tenantOf(db, repo) === org
});
process.exit(failed ? 1 : 0);
