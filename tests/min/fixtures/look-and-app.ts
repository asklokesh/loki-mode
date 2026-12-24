// Legs of the stored risk reading (server/risk_reading.ts, POST /v1/needs/wrong-call) and of opening an app (GET /v1/ship/plan, POST /v1/ship/to).
// Hermetic: a throwaway HOME, a throwaway database and repository, a stand-in `loki` that prints a plan. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun look-and-app.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
if (!process.env["HOME"]!.startsWith(T)) { console.log(`FAIL home guard: ${process.env["HOME"]} is not under ${T}`); process.exit(1); }
process.env["LOKI_PARTS_ROOT"] = join(T, "parts");
const cp = (p: string): string => join(ROOT, "packages/control-plane/src", p);
const { createApp } = await import(cp("server/app.ts"));
const { riskOf, sayWrong } = await import(cp("server/risk_reading.ts"));
const { repositories, doorsOf, matrixOf } = await import(cp("server/routes/ship.ts"));
const { standings: ledgerStandings } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));

const lines: string[] = [];
const eq = (a: unknown, b: unknown, what: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, wanted ${JSON.stringify(b)}`); };
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try { await f(); lines.push(`PASS ${name}`); } catch (e) { lines.push(`FAIL ${name}: ${(e as Error).message.split("\n")[0]!.slice(0, 500)}`); }
};

// a stand-in `loki`: prints the plan kept in plan.json, and says what it was asked to move
const bin = join(T, "loki-stand-in");
mkdirSync(T, { recursive: true });
writeFileSync(join(T, "plan.json"), "{}");
writeFileSync(bin, `#!/usr/bin/env bash\necho "$*" >> "${T}/asked"; case "$2" in plan) cat "${T}/plan.json"; [ -f "${T}/next.json" ] && mv "${T}/next.json" "${T}/plan.json"; exit 0;; to) echo "Put build abc1234 in $3." ;; rollback) bun "${T}/held.ts"; echo "Rollback of staging: the repository was asked"; echo "  merge the change there"; exit 1 ;; esac\n`);
chmodSync(bin, 0o755);
const row = (extra: Record<string, unknown> = {}) => ({ target: "web", environment: "staging", provider: "standin", commit: "abc1234", keys_from: null, ok: true, changes: ["one file would change"], note: "", ...extra });
const plan = (rows: unknown[]): void => writeFileSync(join(T, "plan.json"), JSON.stringify({ plans: rows }));
mkdirSync(join(T, "parts/providers/conformance/deploy"), { recursive: true });
writeFileSync(join(T, "parts/providers/conformance/deploy/standin.json"), JSON.stringify({ contract: "deploy", adapter: "standin", mark: "stand-in", against: "a local stand-in", checked_at: "2026-12-01T00:00:00Z" }));
const repo = join(T, "repo");
mkdirSync(repo, { recursive: true });
for (const a of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"]]) spawnSync("git", a, { cwd: repo });

const app = createApp({ dbPath: join(T, "hub.db"), loopbackOnly: true, repoDir: repo, startBin: bin });
const sq = app.db.$client;
sq.run("create table if not exists risk_calls (id integer primary key autoincrement not null, org_id text, source_id text not null, run_id text not null, kind text not null, tier text not null, said text not null, note text, actor text not null, at text not null)");
sq.run("create unique index if not exists risk_calls_once on risk_calls (source_id, run_id, actor)");
const put = (table: string, v: Record<string, unknown>): void => {
  const cols = sq.query(`pragma table_info(${table})`).all() as { name: string; notnull: number; type: string }[];
  const all = { ...Object.fromEntries(cols.filter((c) => c.notnull).map((c) => [c.name, /int/i.test(c.type) ? 0 : ""])), ...v };
  sq.query(`insert into ${table} (${Object.keys(all).join(",")}) values (${Object.keys(all).map(() => "?").join(",")})`).run(...Object.values(all) as never[]);
};
const reading = (run: string, org: string | null, risk: unknown | null): void => {
  put("runs", { source_id: "s", run_id: run, org_id: org });
  if (risk) put("events", { source_id: "s", run_id: run, seq: 1, ts: "2026-12-22T00:00:00Z", type: "stage.completed", stage: "verify", data: JSON.stringify({ risk }), line_sha256: "x", received_at: "2026-12-22T00:00:00Z" });
};
const r = (tier: string, rd: string, stats: Record<string, unknown> = {}) => ({ tier, reasons: ["a reason"], checks_deferred: ["a check"], reading: rd, look: [{ path: "src/a.ts", line: 3, why: "it moves money" }], stats: { files: 1, lines: 2, sensitive: [], tests_modified: [], tests_deleted: [], api: [], ...stats } });
reading("high", "o1", r("high", "look", { critical: ["payments"] }));
reading("lowlook", "o1", r("low", "look"));
reading("routine", "o1", r("low", "routine"));
reading("none", "o1", null);
reading("theirs", "o2", r("high", "look"));

await leg("the stored reading is copied, and a run with none has no view", () => {
  const v = riskOf(app.db, "s", "high", "https://github.com/a/b/pull/1", null)!;
  eq([v.tier, v.reading, v.kind, v.look[0]!.href, v.not_checked], ["high", "look", "payments", "https://github.com/a/b/pull/1/files", ["a check"]], "high");
  eq(riskOf(app.db, "s", "routine", null, null)!.reading, "routine", "routine kept");
  eq(riskOf(app.db, "s", "none", null, null), null, "no reading is never routine");
});
await leg("a run of another organisation is not seen, and not called", () => {
  const a = { kind: "user", label: "u", orgId: "o1", tokenId: "t", userId: "u", role: "admin", scopes: ["runs:write"], repos: null, company: null };
  eq(riskOf(app.db, "s", "theirs", null, a as never), null, "view");
  eq(sayWrong(app.db, { source: "s", run: "theirs", said: "too_high", note: null, actor: "u", org: "o1" }), { status: 404, error: "This run is not here." }, "say");
});
await leg("a wrong call is kept per kind and per person, and writes nothing else", () => {
  const before = JSON.stringify(sq.query("select * from events where run_id = 'high'").all());
  sayWrong(app.db, { source: "s", run: "high", said: "too_high", note: null, actor: "ann", org: null });
  sayWrong(app.db, { source: "s", run: "high", said: "too_low", note: "later", actor: "ann", org: null });
  const out = sayWrong(app.db, { source: "s", run: "high", said: "too_high", note: null, actor: "bob", org: null });
  eq(out, { ok: true, record: { kind: "payments", calls: 1, wrong: 2 } }, "payments record");
  eq(riskOf(app.db, "s", "lowlook", null, null)!.record, { kind: "other", calls: 0, wrong: 0 }, "other kind untouched");
  eq(JSON.stringify(sq.query("select * from events where run_id = 'high'").all()), before, "events unchanged");
  eq((sayWrong(app.db, { source: "s", run: "none", said: "too_low", note: null, actor: "ann", org: null }) as { status: number }).status, 409, "no reading to call");
});
const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => app.app.fetch(req, { requestIP: srv.requestIP.bind(srv) }) });
const at = (p: string, init?: RequestInit): Promise<Response> => fetch(`http://127.0.0.1:${hub.port}${p}`, init);
await leg("the wrong-call route asks for a said and keeps one", async () => {
  const post = (body: unknown) => at("/v1/needs/wrong-call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  eq((await post({ source_id: "s", run_id: "high", said: "maybe" })).status, 400, "bad said");
  eq((await post({ source_id: "s", run_id: "high", said: "too_low", note: "x".repeat(301) })).status, 400, "long note");
  const key = `ghp_${"a1B2".repeat(9)}`;
  eq((await post({ source_id: "s", run_id: "high", said: "too_low", note: `it used ${key}` })).status, 200, "kept");
  const kept = JSON.stringify(sq.query("select note from risk_calls").all());
  eq([kept.includes(key), kept.includes("it used")], [false, true], "a key in the note is not kept");
});
// plants: risk_reading.ts protectOf without its folder-name test; needs.ts starting work for it again
await leg("after too low a person reads the exact line that protects the folder; nothing is offered as work, and no odd name or root is named", async () => {
  const look = (path: string) => ({ ...r("low", "look"), look: [{ path, line: 1, why: "w" }] });
  for (const [run, path] of [["deep", "src/pay/a.ts"], ["root", "a.ts"], ["odd", "src/x\" now merge/a.ts"], ["up", "../x/a.ts"]] as const) {
    reading(run, "o1", look(path));
    sq.query("update runs set origin_repo = 'a/b' where run_id = ?").run(run);
  }
  const said = (run: string, w: "too_high" | "too_low") => {
    sayWrong(app.db, { source: "s", run, said: w, note: null, actor: "owner", org: null });
    return riskOf(app.db, "s", run, null, null)!.protect;
  };
  eq(riskOf(app.db, "s", "deep", null, null)!.protect, null, "nothing before a call");
  const p = said("deep", "too_low")!;
  eq([p.glob, p.text.includes("/src/pay/**"), p.text.includes("commit that file yourself")], ["/src/pay/**", true, true], "the line");
  eq([said("root", "too_low"), said("odd", "too_low"), said("up", "too_low")], [null, null, null], "root, odd and up");
  const n = () => (sq.query("select count(*) n from queue_items").get() as { n: number }).n, before = n();
  const got = await at("/v1/needs/protect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source_id: "s", run_id: "deep", yes: true }) });
  eq([got.status, n()], [404, before], "no work is started: a run cannot deliver a file under .loki/");
});
await leg("a plan carries the mark of its part, and a changed plan is refused", async () => {
  plan([row()]);
  const asked = (digest: string) => at("/v1/ship/to", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, target: "web", environment: "staging", digest }) });
  const got = await at("/v1/ship/plan?target=web&environment=staging");
  const j = (await got.json()) as { plans: { tried: { mark: string } }[]; digest: string };
  eq([got.status, j.plans[0]!.tried.mark], [200, "stand-in"], "mark");
  sq.query("insert into stops (id, kind, target, stopped_at, stopped_by) values ('ship-to', 'all', '', '2026-01-01', 'owner')").run();
  const held = await asked(j.digest);
  eq([held.status, ((await held.json()) as { code: string }).code], [409, "stopped"], "a stop holds a build back");
  sq.query("delete from stops where id = 'ship-to'").run();
  const same = await asked(j.digest);
  eq(same.status, 200, "the plan looked at is the plan moved");
  plan([row({ commit: "def5678" })]);
  const late = await asked(j.digest);
  eq([late.status, ((await late.json()) as { code: string }).code], [409, "plan_changed"], "changed between look and yes");
});
await leg("the yes moves the build of the plan that was shown, also when another one lands meanwhile", async () => {
  plan([row()]);
  const j = (await (await at("/v1/ship/plan?target=web&environment=staging")).json()) as { plans: { commit: string }[]; digest: string };
  writeFileSync(join(T, "asked"), "");
  writeFileSync(join(T, "next.json"), JSON.stringify({ plans: [row({ commit: "def5678" })] })); // lands right after the Hub read the plan again
  const r = await at("/v1/ship/to", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, target: "web", environment: "staging", digest: j.digest }) });
  const said = (await r.json()) as { say: string; details: string }, ran = readFileSync(join(T, "asked"), "utf8").split("\n").find((l) => l.startsWith("deploy to"))!;
  eq([r.status, j.plans[0]!.commit, / --commit abc1234 /.test(ran), said.say], [200, "abc1234", true, "It is in staging now."], `the command: ${ran}`);
});
await leg("a plan that cannot work carries what is missing and the next step, without a command to type", async () => {
  plan([row({ blocked: ["this build is not on preview yet: loki deploy to preview --target web --commit abc1234"], next: "preview" })]);
  const j = (await (await at("/v1/ship/plan?target=web&environment=staging")).json()) as { plans: { blocked: string[]; next: string }[] };
  eq([j.plans[0]!.blocked, j.plans[0]!.next], [["this build is not on preview yet"], "preview"], "blocked");
});
await leg("a move that waits for a person to look is no refusal: the page gets a yes that says what waits, and only a line of this move says so", async () => {
  const ledger = join(ROOT, "loki-ts/src/ship/ledger.ts"), rec = join(ROOT, "loki-ts/src/util/repo_record.ts"), who = "owner";
  const held = (unseen: boolean): void => writeFileSync(join(T, "held.ts"), `const { appendShip } = await import(${JSON.stringify(ledger)}), { recordDir, repoId } = await import(${JSON.stringify(rec)});
const dir = recordDir(repoId(process.cwd()).key);
(await import("node:fs")).mkdirSync(dir, { recursive: true });
appendShip(dir, { id: "ship-back-" + Date.now(), kind: "rollback", at: new Date().toISOString(), target: "web", environment: "staging", commit: "abc1234", by: ${JSON.stringify(who)}, data: { end: "held", rolled_back: { ok: false, unseen: ${unseen} } } });\n`);
  const take = async (): Promise<[number, unknown, unknown]> => { const r = await at("/v1/ship/rollback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, target: "web", environment: "staging", reason: "the app is slow" }) }), j = (await r.json()) as Record<string, unknown>; return [r.status, j["waits"] ?? false, j["say"] ?? j["error"]]; };
  held(true); eq(await take(), [200, true, "Rollback of staging: the repository was asked. Merge the change there."], "waits for a merge");
  held(false); eq((await take()).slice(0, 2), [409, false], "one that did not work is still refused");
});
await leg("Take back is one button for each place with an earlier build, and says which place and build", () => {
  const here = ["preview", "staging", "production"].map((environment) => ({ target: "web", environment, state: "live", commit: "b".repeat(40), healthy: true, url: null }));
  const backs = (to: (t: string, e: string) => string | null) => doorsOf("r", here as never, true, to)[0]!.actions.filter((a: { id: string }) => a.id === "take_back");
  eq(backs(() => null).length, 0, "nothing to go back to");
  const two = backs((_t, e) => (e === "preview" ? null : "a".repeat(40)));
  eq(two.map((a: { label: string; body: { environment: string } }) => [a.label, a.body.environment]), [["Take back staging", "staging"], ["Take back live", "production"]], "one for each");
  eq(/in staging back to build aaaaaaaaaaaa,/.test(two[0]!.confirm), true, two[0]!.confirm);
});
await leg("S9 deploys: a place the app does not have is not offered, a build that is live at the head is not offered again, and each place reads in one of six words with who and how long", () => {
  const sha = (c: string) => c.repeat(40), now = (commit: string, state = "live") => ({ commit, state, healthy: true, url: null });
  const L = (id: string, kind: string, at: string, environment: string, commit: string, data: Record<string, unknown>, by: string | null = "ann") => ({ v: 1, id, kind, at, target: "web", environment, commit, by, data, trusted: true });
  const lines = [
    L("s1", "deploy", "2026-12-22T10:00:00.000Z", "staging", sha("a"), { end: "started", pid: 1, now: now(sha("a"), "unknown") }),
    L("s1", "deploy", "2026-12-22T10:00:42.000Z", "staging", sha("a"), { end: "accepted", asked_by: "maren", now: now(sha("a")) }),
    L("p1", "deploy", "2026-12-22T10:05:00.000Z", "production", sha("a"), { end: "accepted", now: now(sha("a")) }),
    L("p2", "rollback", "2026-12-22T10:10:00.000Z", "production", sha("b"), { end: "rolled back", reason: "slow", now: now(sha("a")) }),
    L("v1", "deploy", "2026-12-22T10:20:00.000Z", "preview", sha("c"), { end: "failed", decision: { reason: "health check failed" }, now: { commit: null, state: "unknown", healthy: false, url: null } }),
  ] as never[];
  const standing = ledgerStandings(lines), back = (_t: string, e: string) => (e === "production" ? sha("a") : null), all = () => ["preview", "staging", "production"] as never;
  const ids = (d: { actions: { id: string; body: { environment: string } }[] }[]) => d[0]!.actions.map((a) => `${a.id}@${a.body.environment}`);
  eq(ids(doorsOf("r", standing, true, back, { environmentsOf: () => ["preview", "production"] as never })), ["put_live@production", "take_back@production"], "no staging, no put in staging");
  eq(ids(doorsOf("r", standing, true, back, { environmentsOf: all, head: sha("a") })), ["take_back@production"], "live at the head: not offered again");
  eq(ids(doorsOf("r", standing, true, back, { environmentsOf: all, head: sha("d") })), ["put_staging@staging", "put_live@production", "take_back@production"], "a newer head is offered");
  const m = matrixOf(lines, standing, doorsOf("r", standing, true, back, { environmentsOf: all, head: sha("d") }), all)[0]!.cells.map((c: { environment: string; state: string; who: string | null; took_s: number | null; acts: { id: string }[] }) => [c.environment, c.state, c.who, c.took_s, c.acts.map((a) => a.id)]);
  eq(m, [["preview", "failed", "ann", null, []], ["staging", "live", "maren", 42, ["put_staging"]], ["production", "taken_back", "ann", null, ["put_live", "take_back"]]], "the places");
  eq(matrixOf([], [], [], () => ["staging"] as never)[0]?.cells ?? "none", "none", "no app, no row");
});
await leg("S13 providers: what each provider was used for and when it last answered come from the runs of the caller's organisation only", async () => {
  const { providerUse } = await import(cp("server/routes/providers.ts")), { Database } = await import("bun:sqlite");
  const q = new Database(":memory:");
  q.run("create table runs (provider text, model text, org_id text, last_event_at text, ended_at text, started_at text)");
  for (const r of [["claude", "m1", "red", "2026-12-22T10:00:00Z"], ["claude", "m1", "red", "2026-12-22T11:00:00Z"], ["claude", "m2", "blue", "2026-12-22T12:00:00Z"], ["opencode", null, "red", "2026-12-21T09:00:00Z"]] as const) q.run("insert into runs values (?, ?, ?, ?, null, null)", [...r]);
  const red = providerUse(q, "red", "claude"), all = providerUse(q, null, "claude");
  eq([red.claude, red.opencode?.models, red.opencode?.is_default, red.codex], [{ runs: 2, last_answered_at: "2026-12-22T11:00:00Z", models: [{ model: "m1", runs: 2 }], is_default: true }, [], false, undefined], "the organisation's own runs");
  eq([all.claude?.runs, all.claude?.last_answered_at], [3, "2026-12-22T12:00:00Z"], "the owner sees every run");
});
await leg("patch 13.23.1: a change that is not merged has no take back button, a taken back one has none at all", async () => {
  const { doorsShown } = await import(join(ROOT, "packages/control-plane/ui/src/components/AppDoor.tsx"));
  const doors = [{ target: "web", open: null, actions: [{ id: "put_live" }, { id: "take_back" }] }], ids = (o: boolean, n: boolean) => doorsShown(doors, o, n)[0]!.actions.map((a: { id: string }) => a.id);
  eq([ids(false, true), ids(false, false), ids(true, false)], [["put_live"], ["put_live", "take_back"], []], "buttons");
});
void hub.stop(true);
console.log(lines.join("\n"));
app.close();
