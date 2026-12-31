import "./home-guard.ts";
// Legs of the stored risk reading (server/risk_reading.ts, POST /v1/needs/wrong-call) and of opening an app (GET /v1/ship/plan, POST /v1/ship/to).
// Hermetic: a throwaway HOME, a throwaway database and repository, a stand-in `loki` that prints a plan. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun look-and-app.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
writeFileSync(bin, `#!/usr/bin/env bash\necho "$*" >> "${T}/asked"; case "$2" in plan) cat "${T}/plan.json"; [ -f "${T}/next.json" ] && mv "${T}/next.json" "${T}/plan.json"; exit 0;; to) echo "Put build abc1234 in $3."; bun "${T}/moved.ts" "$3" "$7" "$9" ;; program) bun "${T}/program.ts" "$@" ;; rollback) echo "Rollback of staging: the repository was asked"; echo "  merge the change there"; bun "${T}/held.ts" "$@"; exit 1 ;; esac\n`);
// The real command ends by naming its signed record. Exercise missing, unrelated and unsigned records too.
writeFileSync(join(T, "moved.ts"), `const { appendShip, shipFile } = await import(${JSON.stringify(join(ROOT, "loki-ts/src/ship/ledger.ts"))}), { recordDir, repoId } = await import(${JSON.stringify(join(ROOT, "loki-ts/src/util/repo_record.ts"))});
const fs = await import("node:fs"), dir = recordDir(repoId(process.cwd()).key), [environment, commit, who] = process.argv.slice(2);
fs.mkdirSync(dir, { recursive: true });
const what = fs.readFileSync("${T}/outcome", "utf8"), id = "ship-test-" + Date.now(), statement = "deploys/" + id + ".json";
const line = { id, kind: "deploy", at: new Date().toISOString(), target: "web", environment, commit, by: null,
  data: { end: what === "started" ? "started" : "accepted", asked_by: who, statement, rehearsal: what === "rehearsal", now: { state: "live", commit: what === "other" ? "badcafe" : commit, healthy: true, url: null } } };
if (what === "unsigned") fs.appendFileSync(shipFile(dir), JSON.stringify({ v: 1, ...line }) + "\\n");
else if (what !== "missing") appendShip(dir, line);
console.log("  statement: " + dir + "/" + (what === "unrelated" ? "deploys/another.json" : statement));\n`);
const outcome = (what: string): void => writeFileSync(join(T, "outcome"), what);
outcome("accepted");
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
await leg("an approver is told what the reach needs a yes for and could not read, and the tier stands", () => {
  reading("reach", "o1", r("low", "routine"));
  const data = { systems: null, counts: { units: 1, dependents: 0, unread: 1, elsewhere: 2 }, needs_yes: [{ why: "removed", what: "class ZCL_A", detail: "gone" }, { why: "not_read", what: "src/b.abap", detail: "not parsed" }], unread: [{ kind: "abap", file: "src/b.abap", line: 4, why: "not parsed" }], elsewhere: [], removed: [], units: [] };
  put("events", { source_id: "s", run_id: "reach", seq: 2, ts: "2026-12-22T00:00:00Z", type: "estate.reach", stage: "pr", data: JSON.stringify(data), line_sha256: "y", received_at: "2026-12-22T00:00:00Z" });
  const v = riskOf(app.db, "s", "reach", null, null)!;
  eq([v.tier, v.reading, v.not_checked], ["low", "routine", ["a check", "What this change reaches in the systems Loki reads is unknown.", "Needs a yes: class ZCL_A: removed, gone", "Not read: src/b.abap:4: not parsed", "Not read in files this change did not touch: 2."]], "added lines only");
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
await leg("a command saying success needs its own signed end for this build, and a rehearsal never reports a live build", async () => {
  plan([row()]);
  const { digest } = await (await at("/v1/ship/plan?target=web&environment=staging")).json() as { digest: string };
  const move = async () => {
    const r = await at("/v1/ship/to", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, target: "web", environment: "staging", digest }) });
    const j = await r.json() as { code?: string; say?: string };
    return [r.status, j.code ?? j.say];
  };
  for (const what of ["missing", "unsigned", "started", "unrelated", "other"]) {
    outcome(what);
    eq(await move(), [409, "outcome_unknown"], what);
  }
  outcome("rehearsal");
  eq(await move(), [200, "The rehearsal in staging went through. Nothing left this machine."], "local only");
  outcome("accepted");
});
await leg("a cross-repository production move needs its own confirmation and respects a Hub stop", async () => {
  const asked = (confirm?: string) => at("/v1/ship/program", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, program: "orders", target: "web", environment: "production", confirm }) });
  const before = readFileSync(join(T, "asked"), "utf8");
  sq.query("insert into stops (id, kind, target, stopped_at, stopped_by) values ('ship-program', 'all', '', '2026-01-01', 'owner')").run();
  try {
    eq([(await asked()).status, (await asked("staging")).status], [400, 400], "confirmation");
    const held = await asked("production");
    eq([held.status, ((await held.json()) as { code: string }).code], [409, "stopped"], "Hub stop");
    eq(readFileSync(join(T, "asked"), "utf8"), before, "no command was asked");
  } finally { sq.query("delete from stops where id = 'ship-program'").run(); }
});
await leg("workspace moves bind the reviewed statement and confirm the exact signed result in each direction", async () => {
  const { appendShip } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts")), { recordDir } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const key = repositories(repo, null)[0]!.key, proof = "b".repeat(64), program = "cart", dir = recordDir(key);
  const base = { program, target: "web", environment: "staging", repo: key };
  const ask = async (rollback: boolean, composite_sha256?: string) => {
    let res = await at("/v1/ship/program", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...base, composite_sha256, rollback, reason: "Review" }) });
    for (let i = 0; i < 100 && res.status === 202; i++) {
      const { id } = await res.json() as { id: string };
      await Bun.sleep(30); res = await at("/v1/ship/program/" + id);
    }
    return { status: res.status, body: await res.json() as { code?: string; error?: string; move?: { rehearsal?: boolean } } };
  };
  appendShip(dir, { id: "ship-workspace", at: new Date().toISOString(), kind: "program", commit: null, target: "web", environment: "staging", by: "owner",
    data: { program, composite_sha256: proof, order: [".", "web"], moved: [], rolled_back: [], ok: true, reverse: false, rehearsal: true, waits: null } });
  const before = readFileSync(join(T, "asked"), "utf8");
  for (const back of [false, true]) for (const stale of [undefined, "", "a".repeat(64), proof.slice(0, 12)]) {
    const r = await ask(back, stale);
    eq([r.status, r.body.code], [409, "program_changed"], "the reviewed statement is required");
  }
  eq(readFileSync(join(T, "asked"), "utf8"), before, "no stale request started");
  // Only the local test command runs. Its signed record and what it prints can disagree.
  writeFileSync(join(T, "program.ts"), `const { appendShip } = await import(${JSON.stringify(join(ROOT, "loki-ts/src/ship/ledger.ts"))});
const args = process.argv.slice(2), flag = (name) => args[args.indexOf(name) + 1], back = args.includes("--rollback");
if (!args.includes("--require-workspace-digest") || flag("--sha256") !== "${proof}") process.exit(3);
const what = (await import("node:fs")).readFileSync("${T}/outcome", "utf8"), id = "ship-p-" + Date.now();
const order = back ? ["web", "."] : [".", "web"], steps = order.map((step, i) => ({ step, ship_id: "ship-" + i, end: back ? "rolled back" : "accepted", say: [] }));
const facts = { program: args[2], composite_sha256: flag("--sha256"), order, rehearsal: true, ok: true, waits: null };
if (what === "incomplete") steps.pop();
if (what === "no-output") process.exit(0);
const signed = steps.map((x) => ({ step: x.step, ship: x.ship_id, end: x.end }));
const target = flag("--target"), environment = flag("--environment");
if (what !== "missing") appendShip(${JSON.stringify(dir)}, { id, at: new Date().toISOString(), kind: "program", target, environment, commit: null, by: flag("--by"),
  data: { ...facts, reverse: back, moved: back ? [] : signed, rolled_back: back ? signed : [], ...(what === "started" ? { end: "started" } : {}) } });
if (what === "step") steps[0].ship_id = "other";
console.log(JSON.stringify({ ...facts, target, environment, rehearsal: what !== "invented-live", move_id: what === "other" ? "ship-workspace" : id, moved: back ? [] : steps, rolled_back: back ? steps : [], refused: [] }));
`);
  for (const what of ["missing", "started", "other", "step", "invented-live", "incomplete", "no-output"]) {
    outcome(what);
    const r = await ask(false, proof);
    eq([r.status, r.body.error?.includes("could not be confirmed"), r.body.move], [409, true, undefined], "no success for " + what);
  }
  outcome("accepted");
  for (const back of [false, true]) {
    const r = await ask(back, proof);
    eq([r.status, r.body.move?.rehearsal], [200, true], "signed " + (back ? "rollback" : "move"));
  }
});
await leg("even an unchanged plan cannot move the wrong build or a production build whose checks or approval are missing", async () => {
  const count = () => readFileSync(join(T, "asked"), "utf8").split("\n").filter((s) => s.startsWith("deploy to")).length;
  const before = count();
  for (const changes of [{ target: "other" }, { environment: "staging" }, { next: "yes" }, { blocked: ["staging is not healthy"] }, { unsupported: true }, { there: true }, { ok: false }]) {
    plan([row({ environment: "production", ...changes })]);
    const { digest } = await (await at("/v1/ship/plan?target=web&environment=production")).json() as { digest: string };
    const r = await at("/v1/ship/to", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repositories(repo, null)[0]!.key, target: "web", environment: "production", digest, confirm: "production" }) });
    eq([r.status, count()], [409, before], JSON.stringify(changes));
  }
});
await leg("a move that waits for a person to look is no refusal: the page gets a yes that says what waits, and only a line of this move says so", async () => {
  const ledger = join(ROOT, "loki-ts/src/ship/ledger.ts");
  const { appendShip, gitopsSource, readShip, shipFile } = await import(ledger);
  const { completed, yesTo } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
  const { productionPolicy } = await import(join(ROOT, "loki-ts/src/ship/targets.ts"));
  const { recordDir } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const repoKey = repositories(repo, null)[0]!.key, root = recordDir(repoKey), journal = shipFile(root);
  const before = readFileSync(journal);
  const expected_deploy = "ship-20261222T100000Z-aaaabc", from = "a".repeat(40), to = "b".repeat(40);
  const reason = "the app is slow", configuration_commit = "c".repeat(40);
  const policy = join(repo, ".loki", "policies.json"), policyBefore = existsSync(policy) ? readFileSync(policy) : null;
  const config = { name: "web", provider: "gitops", environments: ["staging"],
    gitops: { repo: join(T, "unused-config.git"), path: "web", image: "registry.example.test/web:{commit}", port: 80 } };
  const source = gitopsSource(repo);
  if (!source) throw new Error("The fixture checkout cannot be pinned.");
  let pins = { provider: "gitops", rehearsal: false, target_sha256: "", gitops_source_sha256: source };
  const held = (unseen: boolean): void => writeFileSync(join(T, "held.ts"), `
const { appendShip, newShipId, writeStatement } = await import(${JSON.stringify(ledger)});
const args = process.argv.slice(2), flag = (name) => args[args.indexOf(name) + 1];
if (flag("--expected-deploy") !== ${JSON.stringify(expected_deploy)}) process.exit(3);
const root = ${JSON.stringify(root)}, when = new Date(), id = newShipId(when), at = when.toISOString();
const pins = ${JSON.stringify(pins)}, to = ${JSON.stringify(to)}, from = ${JSON.stringify(from)}, unseen = ${unseen};
const configuration_commit = ${JSON.stringify(configuration_commit)}, reason = flag("--reason"), by = flag("--by");
const statement = writeStatement(root, id, { ...pins, id, kind: "rollback", target: "web", destination: "staging", head_sha: from,
  asked_by: by, reason, finished_at: at, recorded_at: at, rolled_back_deploy: flag("--expected-deploy"), exit_code: unseen ? 0 : 1,
  rollback_exit: 1, rollback: { ok: false, commit: to, code: { ok: unseen, unseen, configuration_commit } } });
appendShip(root, { id, at, kind: "rollback", target: "web", environment: "staging", commit: from, by, data: {
  ...pins, statement: "deploys/" + id + ".json", end: "held", reason, configuration_commit, rolled_back_deploy: flag("--expected-deploy"),
  now: { commit: to, state: "held", healthy: false, url: null }, rolled_back: { ok: false, to, unseen } } });
console.log("  statement: " + statement);\n`);
  const take = async (fields: object = { expected_deploy }): Promise<[number, unknown, unknown, unknown?]> => {
    const r = await at("/v1/ship/rollback", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: repoKey, target: "web", environment: "staging", reason, ...fields }) });
    const j = await r.json() as Record<string, unknown>;
    const result: [number, unknown, unknown, unknown?] = [r.status, j["waits"] ?? false, j["code"] ?? j["say"] ?? j["error"]];
    if (r.status === 200) result.push([j["expected_deploy"], j["result_deploy"]]);
    return result;
  };
  try {
    mkdirSync(join(repo, ".loki"), { recursive: true });
    writeFileSync(policy, JSON.stringify({ production: { targets: [config] } }));
    pins = { ...pins, target_sha256: yesTo(productionPolicy(repo).targets[0]).setup };
    writeFileSync(journal, "");
    appendShip(root, { id: expected_deploy, kind: "deploy", at: new Date().toISOString(), target: "web", environment: "staging", commit: from,
      by: null, data: { ...pins, end: "held", configuration_commit: "e".repeat(40), checks: {},
        now: { commit: from, state: "held", healthy: false, url: null } } });
    const original = readFileSync(journal);
    held(true);
    const calls = readFileSync(join(T, "asked"), "utf8");
    for (const pin of [{}, { expected_deploy: "ship-20261222T100000Z-cccccc" }]) {
      eq(await take(pin), [409, false, "move_changed"], "the selected GitOps target still needs its exact original move");
      eq([readFileSync(join(T, "asked"), "utf8"), readFileSync(journal).equals(original)], [calls, true], "refusal is before dispatch");
    }
    const acknowledgment = await take();
    const reversal = readShip(root).findLast((line: { kind: string }) => line.kind === "rollback");
    if (!reversal || !completed(readShip(root), reversal.id)) throw new Error("Expected a signed rollback for the displayed move.");
    eq(acknowledgment, [200, true, "Rollback of staging: the repository was asked. Merge the change there.",
      [expected_deploy, reversal.id]], "the held rollback returns the original and exact signed result IDs");
    const operator = "Dana", reportAt = new Date().toISOString();
    appendShip(root, { id: "ship-20261222T110000Z-aabbcc", at: reportAt, kind: "accept", target: "web", environment: "staging",
      commit: to, by: operator, data: { ...pins, end: "accepted", accepts: reversal.id,
        reason: "Reviewed applied configuration " + configuration_commit, operator_reported_configuration: configuration_commit,
        now: { commit: to, state: "live", healthy: true, url: "https://fixture.example.test" } } });
    const history = await at("/v1/ship/history?" + new URLSearchParams({ repo: repoKey }));
    const view = (await history.json()) as { repos: {
      repo: string; environments: { environment: string; state: string; commit: string | null; healthy: boolean; url: string | null; controller_verified?: boolean }[];
      history: { id: string; gitops?: { reported?: { by: string; at: string } } }[];
    }[] };
    const scoped = view.repos.find(r => r.repo === repoKey);
    const stage = scoped?.environments.find(e => e.environment === "staging");
    const recordedOperator = scoped?.history.find(line => line.id === reversal.id)?.gitops?.reported;
    eq([history.status, stage?.state, stage?.commit, stage?.healthy, stage?.url, stage?.controller_verified, recordedOperator],
      [200, "unknown", null, false, null, false, { by: operator, at: reportAt }],
      "signed human readback remains visible without claiming current serving state");
    writeFileSync(journal, original);
    held(false);
    eq((await take()).slice(0, 2), [409, false], "one that did not work is still refused");
  } finally {
    writeFileSync(journal, before);
    if (policyBefore) writeFileSync(policy, policyBefore);
    else if (existsSync(policy)) unlinkSync(policy);
  }
});
await leg("Take back is one button for each place with an earlier build, and says which place and build", () => {
  const here = ["preview", "staging", "production"].map((environment, i) => ({ target: "web", environment, state: "live",
    commit: "b".repeat(40), healthy: true, url: null, deploy: `ship-20261222T10000${i}Z-aaaabc` }));
  const backs = (to: (t: string, e: string) => string | null) => doorsOf("r", here as never, true, to)[0]!.actions.filter((a: { id: string }) => a.id === "take_back");
  eq(backs(() => null).length, 0, "nothing to go back to");
  const two = backs((_t, e) => (e === "preview" ? null : "a".repeat(40)));
  eq(two.map((a: { label: string; body: { environment: string; expected_deploy: string } }) => [a.label, a.body.environment, a.body.expected_deploy]),
    [["Take back staging", "staging", here[1]!.deploy], ["Take back live", "production", here[2]!.deploy]], "one action pinned to each eligible deployment");
  eq(/in staging back to build aaaaaaaaaaaa,/.test(two[0]!.confirm), true, two[0]!.confirm);
});
await leg("S9 deploys: a place the app does not have is not offered, a build that is live at the head is not offered again, and each place reads in one of six words with who and how long", () => {
  const sha = (c: string) => c.repeat(40), now = (commit: string, state = "live") => ({ commit, state, healthy: true, url: null });
  const L = (id: string, kind: string, at: string, environment: string, commit: string, data: Record<string, unknown>, by: string | null = "ann") => ({ v: 1, id, kind, at, target: "web", environment, commit, by, data, trusted: true });
  const lines = [
    L("s1", "deploy", "2026-12-22T10:00:00.000Z", "staging", sha("a"), { end: "started", pid: 1, now: now(sha("a"), "unknown") }),
    L("s1", "deploy", "2026-12-22T10:00:42.000Z", "staging", sha("a"), { end: "accepted", asked_by: "maren", now: now(sha("a")) }),
    L("p1", "deploy", "2026-12-22T10:05:00.000Z", "production", sha("a"), { end: "accepted", now: now(sha("a")) }),
    L("ship-20261222T101000Z-aaaabc", "rollback", "2026-12-22T10:10:00.000Z", "production", sha("b"), { end: "rolled back", reason: "slow", now: now(sha("a")) }),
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
await leg("recovery separates local service health from the current application's own report", async () => {
  const { appendShip, newShipId, shipFile } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { deliveryIo } = await import(cp("server/routes/ship.ts"));
  const { recordDir } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const key = repositories(repo, null)[0]!.key, dir = recordDir(key), run = deliveryIo.run;
  const program = "checkout", environment = "staging", target = "orders", proof = "6".repeat(64), move = newShipId(new Date());
  const row = (id: string, add: object = {}) => appendShip(dir, { id, at: new Date().toISOString(), kind: "program", commit: null,
    target, environment, by: "owner", data: { program, composite_sha256: proof, order: ["."], moved: [], rolled_back: [],
      ok: false, reverse: false, rehearsal: true, observations: [{ file: "private-path" }], ...add } });
  const probe = { service: "local/billing", environment: "preview", status: "healthy", http: 204, attempts: 1, at: new Date().toISOString() };
  const failed = { ...probe, service: "local/orders", environment, status: "FAILED_HEALTH", http: null, attempts: 3 };
  const evidence = { commit: "a".repeat(40), deploy: newShipId(new Date()), url: "http://127.0.0.1/private-health", log: "private-path" };
  const checks = [{ ...probe, ...evidence }, { ...failed, ...evidence }];
  const withheld = [];
  for (const bad of [{ service: "/private-path/file" }, { service: "../orders" }, { attempts: 0 }, { commit: "old" },
    { deploy: "" }, { at: "now" }, { status: "healthy" }, { http: 200 }, { environment: "production" }]) {
    const id = newShipId(new Date());
    row(id, { phase_health: [checks[0], { ...checks[1], ...bad }] });
    withheld.push(id);
  }
  const previewOnly = newShipId(new Date());
  row(previewOnly, { phase_health: [checks[0]] });
  row(move, { phase_health: checks });
  const url = "/v1/ship/plan?" + new URLSearchParams({ repo: key, target, environment, move });
  const totals = { expected: 3, settled: 1, pending: 2, failed: 0, duplicate: 0, unknown: 0 };
  const report = { environment, move_id: move, source: "operator_report", state: "outstanding", max_age_s: 60,
    file: "private-path", reason: "private-log", observed_at: new Date().toISOString(), boundary_sha256: "c".repeat(64), totals };
  const plan = { mode: "local_review", program, authorized: false, target, environment, signed_verdict: "VERIFIED",
    outcome: "VERIFIED", rehearsal: true, ok: false, refused: ["private-log"], composite_sha256: proof, reconciliation: [report] };
  let calls = 0, reply: Record<string, unknown> & { ok: boolean } = plan, interleave = false;
  deliveryIo.run = async (argv: string[], folder: string) => {
    calls++;
    eq(folder, repo, "owner folder");
    eq(argv, [bin, "deploy", "program", program, "--plan", "--target", target, "--environment", environment,
      "--sha256", proof, "--require-workspace-digest", "--json"], "only a pinned review");
    if (interleave) row(newShipId(new Date()), { end: "started" });
    return { exit: reply.ok ? 0 : 1, stdout: JSON.stringify(reply), stderr: "private-log" };
  };
  try {
    const history = await (await at("/v1/ship/history")).text();
    eq([history.includes('"effects_required":true'), history.includes("private-path")], [true, false], "only a flag in history");
    const programs = (JSON.parse(history).repos as { repo: string; programs: { id: string; titles: Record<string, string>; phase_health?: unknown; data: object }[] }[])
      .find(r => r.repo === key)!.programs;
    const programRow = programs.find(p => p.id === move);
    eq([programRow?.phase_health, programs.find(p => p.id === previewOnly)?.phase_health], [[probe, failed], [probe]], "only the recorded responses and their own environment");
    eq([history.includes("private-health"), programs.some(p => "phase_health" in p.data),
      programs.some(p => withheld.includes(p.id) && p.phase_health !== undefined)], [false, false, false], "no raw probes or selective successes from a malformed group");
    eq(programRow?.titles["."], "repo", "the home step uses the local name");
    for (const bad of [url + "&move=old", url.replace(move, "unknown"), url.replace("staging", "production")])
      eq((await at(bad)).ok, false, "no fallback to a different plan");
    eq(calls, 0, "no invalid call");
    const res = await at(url), text = await res.text();
    eq([res.status, res.headers.get("cache-control")?.includes("no-store"), text.includes("private-")], [200, true, false], "private result");
    const legacy = JSON.parse(text);
    eq([legacy.plan_passed, legacy.totals, "matched_operations" in legacy, "intake_pinned" in legacy], [false, totals, false, false], "legacy report, two pending despite service rollback");
    const clear = { ...report, state: "observed_clear", totals: { ...totals, settled: 3, pending: 0 } };
    const pair = { ...report, source: "operation_pair", receiver_file: "private-receiver", operation_ids: ["private-operation"] };
    const intake = "e1".repeat(32);
    for (const pinned of [false, true]) {
      for (const [state, ready] of [["waiting", false], ["outstanding", false], ["observed_clear", false], ["observed_clear", true]] as const) {
        const counts = state === "waiting" ? undefined : state === "outstanding" ? totals : clear.totals;
        const observation = { ...pair, state, totals: counts, ...(pinned ? { expected_operations_sha256: intake } : {}) };
        reply = { ...plan, ok: ready, refused: ready ? [] : plan.refused, reconciliation: [observation] };
        const response = await at(url), body = await response.text(), review = JSON.parse(body);
        eq([response.status, body.includes("private-"), body.includes(pair.boundary_sha256), body.includes(intake)], [200, false, false, false], "keep both paths, IDs and digests private");
        eq([review.matched_operations, review.state, review.plan_passed, review.totals], [true, state, ready, counts], "report matching is separate from permission to move");
        eq(["intake_pinned" in review, review.intake_pinned], [pinned, pinned ? true : undefined], "only an intake check has a pin flag");
        eq(["outcome_pinned" in review, "reports_verified" in review], [false, false], "matching IDs alone makes no signed result claim");
      }
    }
    const pinnedPair = { ...pair, expected_operations_sha256: intake, outcome_pinned: true,
      sender_key: "private-sender", receiver_key: "private-receiver", signature: "private-signature",
      operations: [{ id: "private-operation", result: "private-result" }] };
    const wrongResult = { ...totals, settled: 2, pending: 0, failed: 1 };
    for (const [state, ready] of [["waiting", false], ["outstanding", false], ["observed_clear", false], ["observed_clear", true]] as const) {
      const counts = state === "waiting" ? undefined : state === "outstanding" ? wrongResult : clear.totals;
      const observation = { ...pinnedPair, state, totals: counts, ...(counts ? { reports_verified: true } : {}) };
      reply = { ...plan, ok: ready, refused: ready ? [] : plan.refused, reconciliation: [observation] };
      const response = await at(url), body = await response.text(), review = JSON.parse(body);
      eq([response.status, body.includes("private-"), body.includes(intake), body.includes(pair.boundary_sha256)],
        [200, false, false, false], "only public flags and totals cross the signed report boundary");
      eq([review.matched_operations, review.intake_pinned, review.outcome_pinned, "reports_verified" in review, review.reports_verified],
        [true, true, true, !!counts, counts ? true : undefined], "waiting for signatures is distinct from verifying them");
      eq([review.state, review.plan_passed, review.totals], [state, ready, counts], "a wrong result is a failure even with both signatures");
    }
    const signed = { ...pinnedPair, reports_verified: true, totals: wrongResult };
    for (const change of [{ source: "operator_report" }, { expected_operations_sha256: undefined }, { outcome_pinned: false },
      { outcome_pinned: undefined }, { outcome_pinned: "true" }, { reports_verified: undefined }, { reports_verified: false },
      { reports_verified: "true" }, { state: "waiting", totals: undefined }, { state: "unrecognized" },
      { state: "observed_clear" }, { state: "waiting", reports_verified: undefined, totals: null }]) {
      reply = { ...plan, reconciliation: [{ ...signed, ...change }] };
      eq((await at(url)).status, 409, "inconsistent signed outcome claim rejected");
    }
    for (const expected_operations_sha256 of [null, 1, [intake], intake.toUpperCase(), intake.slice(1), intake + "0", "g".repeat(64)]) {
      reply = { ...plan, reconciliation: [{ ...pair, state: "waiting", totals: undefined, expected_operations_sha256 }] };
      eq((await at(url)).status, 409, "reject malformed intake pins even before reports arrive");
    }
    for (const bad of [{ target: "old" }, { authorized: true }, { composite_sha256: "0".repeat(64) },
      { reconciliation: [{ ...pair, source: "unrecognized" }] },
      { reconciliation: [{ ...report, expected_operations_sha256: intake }] },
      { ok: true, refused: [], reconciliation: [{ ...pair, state: "observed_clear", totals: { ...clear.totals, expected: 0, settled: 0 } }] },
      { reconciliation: [report, report] }, { reconciliation: [{ ...clear, environment: "preview" }] },
      { reconciliation: [{ ...report, move_id: newShipId(new Date()) }] }, { reconciliation: [{ ...report, observed_at: new Date(0).toISOString() }] },
      { reconciliation: [{ ...report, boundary_sha256: null }] }, { ok: true, refused: [] },
      { reconciliation: [{ ...report, totals: { ...totals, pending: 0 } }] }]) {
      reply = { ...plan, ...bad };
      eq((await at(url)).status, 409, "stale, contradictory or unrelated report");
    }
    reply = { ...plan, reconciliation: [clear] };
    eq((await (await at(url)).json() as { plan_passed: boolean }).plan_passed, false, "a settled report cannot release a separate hold");
    reply = { ...reply, ok: true, refused: [] };
    eq((await (await at(url)).json() as { plan_passed: boolean }).plan_passed, true, "new plan read");
    interleave = true;
    eq((await at(url)).status, 409, "newer start during read");
    const n = calls;
    eq([(await at(url)).status, calls], [409, n], "no old result after a newer start");
    interleave = false;
    const log = shipFile(dir);
    appendFileSync(log, JSON.stringify({ v: 1, id: newShipId(new Date()), at: new Date().toISOString(), kind: "program",
      commit: null, target, environment, by: "unsigned", phase_health: checks, data: { program, rehearsal: true, phase_health: checks } }) + "\n");
    const after = await (await at("/v1/ship/history")).text();
    eq([after.includes("private-health"), (after.match(/"phase_health"/g) ?? []).length], [false, 2], "unsigned service reports cannot appear in history");
    const later = newShipId(new Date());
    row(later);
    const newer = url.replace(move, later);
    eq([(await at(newer)).status, calls], [409, n], "an unsigned event invalidates a later read for that same target");
  } finally { deliveryIo.run = run; }
});
await leg("monitoring history links a signed sample to its earlier successful rehearsal only", async () => {
  const { appendShip, newShipId, shipFile } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { recordDir } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const key = repositories(repo, null)[0]!.key, dir = recordDir(key);
  // The report was fresh at the sample, but is no longer a current report when history is read.
  const next = () => newShipId(new Date()), move = next(), when = new Date(Date.now() - 120_000).toISOString();
  const owner = { commit: null, by: "Alex", environment: "staging" as const, target: "checkout", at: when };
  const release = { program: "receipts", composite_sha256: "c".repeat(64), rehearsal: true };
  const service = { service: "local/invoices", environment: "staging", status: "healthy", http: 200, attempts: 1, at: when };
  const observed = { ...service, commit: "a".repeat(40), deploy: next(), url: "http://127.0.0.1/private-probe" };
  const install = (id: string, add = {}) => appendShip(dir, { ...owner, id, kind: "program", data: {
    ...release, ok: true, reverse: false, order: ["."], moved: [{ step: ".", ship: observed.deploy, end: "accepted" }],
    rolled_back: [], phase_health: [observed], ...add } });
  const healthy = { ...release, move, state: "healthy", sample: 1, samples: 3, auto_rollback: false, phase_health: [observed] };
  const boundary = "d4".repeat(32), intake = "b4".repeat(32);
  const pin = "da".repeat(32), observations_sha256 = "db".repeat(32);
  const check = (data: object, fields = {}) => appendShip(dir, { ...owner, kind: "program_check", id: next(), data, ...fields });
  const result = async (id: string) => {
    const text = await (await at("/v1/ship/history")).text();
    eq(/program_check|private-probe/.test(text) || [boundary, intake, pin, observations_sha256].some(d => text.includes(d)), false,
      "raw monitor records, report digests, operations and URLs are private");
    return JSON.parse(text).repos.find((r: any) => r.repo === key).programs.find((p: any) => p.id === id);
  };
  const rehearsal = async (checks: unknown[], local = true) => {
    const id = next();
    appendShip(dir, { ...owner, environment: "production", id, kind: "program",
      data: { ...release, rehearsal: local, ok: true, reverse: false, order: ["."], moved: [], rolled_back: [], phase_health: checks } });
    return (await result(id)).phase_health;
  };
  const final = { ...observed, environment: "production" };
  eq(await rehearsal([observed, final]), [service, { ...service, environment: "production" }], "a rehearsal retains both stages without raw evidence");
  eq(await rehearsal([final], false), undefined, "real deployments cannot claim rehearsal evidence");
  eq(await rehearsal([{ ...observed, environment: "preview" }, final]), undefined, "preview cannot stand in for staging");
  check(healthy);
  install(move);
  eq((await result(move)).monitoring, undefined, "a future rollout cannot inherit a check");
  check(healthy);
  eq((await result(move)).monitoring.state, "healthy", "a signed matching check");
  const merged = next(), release_sha256 = "af".repeat(32);
  install(merged, { release_sha256 });
  const matching = { ...healthy, move: merged, release_sha256 };
  check(matching);
  eq((await result(merged)).monitoring.state, "healthy", "the sample names the exact merged release");
  for (const sample of [{ ...healthy, move: merged }, { ...matching, release_sha256: "ce".repeat(32) }]) {
    check(matching);
    check(sample);
    eq((await result(merged)).monitoring, undefined, "a missing or different release invalidates the latest sample");
  }
  for (const invalid of [null, 42, "a".repeat(63), "g".repeat(64), release_sha256.toUpperCase()]) {
    const id = next();
    install(id, { release_sha256: invalid });
    check({ ...healthy, move: id, release_sha256: invalid });
    eq((await result(id)).monitoring, undefined, "matching malformed release digests are not evidence");
  }
  check({ ...healthy, release_sha256 });
  eq((await result(move)).monitoring, undefined, "an unmerged rehearsal cannot use a merged sample");
  check(healthy);
  eq((await result(move)).monitoring.state, "healthy", "an unmerged sample remains valid without a release digest");
  const failed = { ...service, status: "FAILED_HEALTH", http: 503 };
  const examples = next(), passed = { status: "passed", reads: 4, pin, observations_sha256 };
  install(examples, { release_sha256, phase_health: [{ ...observed, customer: passed }] });
  const observe = async (state: string, customer: unknown, change = {}) => {
    check({ ...matching, move: examples, state, phase_health: [{ ...observed, customer, ...change }] });
    return (await result(examples)).monitoring;
  };
  for (const [state, status, reads] of [["healthy", "passed", 4], ["degraded", "failed", 4], ["held", "unknown", 0]] as const) {
    const sample = await observe(state, { ...passed, status, reads });
    eq([sample.state, sample.checks], [state, [{ ...service, customer: { status, reads } }]], "only customer status and reads accompany the service response");
  }
  eq((await result(examples)).phase_health, [{ ...service, customer: { status: "passed", reads: 4 } }], "installation examples remain separate");
  eq((await observe("degraded", undefined, failed)).checks, [failed], "HTTP failure skips customer reads");
  eq(await observe("degraded", passed, failed), undefined, "a failed service cannot supply examples");
  eq(await observe("degraded", { ...passed, status: "unknown" }), undefined, "incomplete customer checks must be held");
  for (const bad of [undefined, null, ...[{ pin: "cc".repeat(32) }, { observations_sha256: "bad" }, { status: "unknown" },
    { status: "failed" }, { status: "invalid" }, { reads: -1 }, { reads: 0 }, { reads: 1.5 }, { reads: 2 }].map(change => ({ ...passed, ...change }))]) {
    eq(await observe("healthy", bad), undefined, "healthy samples require complete, matching customer evidence");
  }
  check({ ...matching, phase_health: [{ ...observed, customer: passed }] });
  eq((await result(merged)).monitoring, undefined, "a sample cannot introduce examples missing from its baseline");
  const unconfirmed = next();
  install(unconfirmed, { release_sha256, phase_health: [{ ...observed, customer: { ...passed, status: "unknown", reads: 0 } }] });
  check({ ...matching, move: unconfirmed, phase_health: [{ ...observed, customer: passed }] });
  eq((await result(unconfirmed)).monitoring, undefined, "later samples require confirmed baseline examples");
  eq(await rehearsal([{ ...final, customer: passed }]), undefined, "customer examples need a signed merged release");
  check({ ...healthy, state: "degraded", sample: 2, auto_rollback: true, phase_health: [{ ...observed, ...failed }] });
  check({ ...healthy, composite_sha256: "9".repeat(64) });
  check({ ...healthy, program: "another" });
  check(healthy, { target: "other" });
  check(healthy, { environment: "preview" });
  appendFileSync(shipFile(dir), JSON.stringify({ ...owner, v: 1, id: next(), kind: "program_check", data: healthy }) + "\n");
  const latest = await result(move);
  eq([latest.phase_health, latest.monitoring], [[service], { at: when, state: "degraded", sample: 2, samples: 3, auto_rollback: true, checks: [failed] }],
    "the later failure stays separate from installation despite unrelated and unsigned reports");
  check({ ...healthy, sample: 3, state: "held", phase_health: [] });
  eq((await result(move)).monitoring.state, "held", "a check can be held before the first response");
  for (const change of [{ sample: 0 }, { sample: 4 }, { state: "degraded" }, { phase_health: [{ ...observed, ...failed }] },
    { samples: 121 }, { samples: 1, auto_rollback: true }, { phase_health: [observed, observed] },
    { phase_health: [{ ...observed, deploy: next() }] }, { phase_health: [{ ...observed, commit: "b".repeat(40) }] },
    { phase_health: [{ ...observed, service: "local/other" }] },
    { phase_health: [{ ...observed, environment: "preview" }] }, { phase_health: [{ ...observed, service: "/private-probe" }] }]) {
    check(healthy);
    check({ ...healthy, ...change });
    eq((await result(move)).monitoring, undefined, "a malformed sample cannot leave an old success on screen");
  }
  const group = next();
  install(group, { phase_health: [observed, { ...observed, service: "local/cart" }] });
  check({ ...healthy, move: group });
  eq((await result(group)).monitoring, undefined, "an incomplete sample cannot confirm the whole group");
  check({ ...healthy, move: group, state: "held" });
  eq((await result(group)).monitoring.state, "held", "a held check can show partial responses");
  const customer = next();
  install(customer, { observations: [] });
  const request = { ...healthy, move: customer };
  const awaiting = { source: "operation_pair", state: "waiting", environment: owner.environment, move_id: customer, max_age_s: 60,
    outcome_pinned: true, expected_operations_sha256: intake, boundary_sha256: boundary, file: "private-probe",
    operations: [{ id: "private-probe", result: "private-probe" }], signature: "private-probe" };
  const counts = { expected: 3, settled: 3, pending: 0, failed: 0, duplicate: 0, unknown: 0 };
  const clear = { ...awaiting, state: "observed_clear", reports_verified: true, observed_at: when, totals: counts };
  const outstanding = { ...clear, state: "outstanding", totals: { ...counts, settled: 2, failed: 1 } };
  const laterAt = (seconds: number) => new Date(Date.parse(when) + seconds * 1000).toISOString();
  for (const [report, httpFails] of [[clear, false], [clear, true], [outstanding, false], [outstanding, true]] as const) {
    const state = httpFails || report === outstanding ? "degraded" : "healthy";
    check({ ...request, state, observations: [report], phase_health: [httpFails ? { ...observed, ...failed } : observed] }, { at: laterAt(2) });
    const sample = (await result(customer)).monitoring;
    eq([sample.state, sample.outcome], [state, { state: report.state, reports_verified: true, observed_at: when, totals: report.totals }],
      "a signed customer failure and a service failure are each sufficient for a degraded sample");
  }
  check({ ...request, state: "held", observations: [awaiting] });
  eq((await result(customer)).monitoring.outcome, { state: "waiting" }, "no signature or settled count while held for reports");
  check({ ...request, state: "held", phase_health: [], observations: [clear] });
  eq((await result(customer)).monitoring.state, "held", "matching results cannot complete a missing service check");
  for (const change of [{ observations: undefined }, { observations: [] }, { observations: [clear, clear] },
    { auto_rollback: true }, { state: "degraded" }, { observations: [outstanding] }, { observations: [awaiting] },
    { state: "degraded", observations: [awaiting], phase_health: [{ ...observed, ...failed }] },
    ...[{ move_id: move }, { environment: "preview" }, { reports_verified: undefined }, { outcome_pinned: undefined },
      { expected_operations_sha256: undefined }, { source: "operator_report" }, { observed_at: laterAt(-1) }, { observed_at: laterAt(1) },
      { state: "foreign" }, { totals: outstanding.totals }].map(override => ({ observations: [{ ...clear, ...override }] }))]) {
    check({ ...request, observations: [clear], ...change });
    eq((await result(customer)).monitoring, undefined, "ignore contradictory, incomplete, unsigned and unrelated sample reports");
  }
  check({ ...request, observations: [clear] }, { at: laterAt(60) });
  eq((await result(customer)).monitoring, undefined, "a report expired at sampling cannot prove success");
  check({ ...healthy, observations: [{ ...clear, move_id: move }] });
  eq((await result(move)).monitoring, undefined, "a service-only rehearsal cannot acquire signed customer results");
  for (const change of [{ ok: false }, { reverse: true }, { end: "started" }, { rehearsal: false }]) {
    const id = next();
    install(id, change);
    check({ ...healthy, move: id });
    eq((await result(id)).monitoring, undefined, "only a completed forward rehearsal accepts monitoring");
  }
});
void hub.stop(true);
console.log(lines.join("\n"));
app.close();
