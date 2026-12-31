import "../home-guard.ts";
// Driver for the loki improve DATA checks (D1 to D9: marks, agreement, the training export), run by tests/min/redaction.sh. Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: no driver owns marks or the training export. No model, no network; every run folder, key and mark is written under
// the temp dir given, and the driver refuses to start unless HOME is inside that temp dir's parent (marks and keys live under HOME).
// Usage: bun data.ts <temp dir>
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, RunBuilder, fixtureRuns, receipt, runIdOf, writeRun, type Ev, type FixtureRun } from "./runs.ts";

const TMP = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !resolve(homedir()).startsWith(dirname(TMP) + "/")) { console.log(`FAIL setup: HOME must be inside ${dirname(TMP)} (it is ${homedir()})`); process.exit(0); }
mkdirSync(TMP, { recursive: true });
const src = (p: string) => join(ROOT, "loki-ts/src", p);
const data = await import(src("metrics/improve_data.ts"));
const imp = await import(src("metrics/improve.ts"));
const blame = await import(src("metrics/blame.ts"));
const cmd = await import(src("commands/improve.ts"));
const { maskOutbound } = await import(src("util/redact.ts"));
const { signReceipt } = await import(src("util/receipt_signer.ts"));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
/** JSON with object keys sorted, so a comparison does not depend on the order a report happened to build its keys in. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : x));
const eq = (a: unknown, b: unknown, w: string) => { if (canon(a) !== canon(b)) throw new Error(`${w}: got ${canon(a)} want ${canon(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const NOW = "2026-11-30T00:00:00.000Z";

// Keys: A is this machine's key (inline, so nothing is generated under HOME); B is a key this machine does not have.
const pem = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const KEY_A = pem(), KEY_B = pem();
process.env["LOKI_RECEIPT_SIGNING_KEY"] = KEY_A;
delete process.env["LOKI_RECEIPT_SIGNING_KEY_FILE"]; delete process.env["LOKI_RECEIPT_RETIRED_PUBKEYS"]; delete process.env["LOKI_DIR"]; delete process.env["LOKI_RUN_KIND"];

/** Runs `loki improve ...` in-process from `cwd` (the lanes read process.cwd()), capturing what it printed. */
async function improve(argv: string[], cwd: string, env: Record<string, string> = {}): Promise<{ rc: number; stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  const ow = process.stdout.write.bind(process.stdout), ew = process.stderr.write.bind(process.stderr), here = process.cwd(), saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  process.stdout.write = ((s: string | Uint8Array) => { stdout += String(s); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { stderr += String(s); return true; }) as typeof process.stderr.write;
  try { process.chdir(cwd); const rc = await cmd.runImprove(argv, cwd); return { rc, stdout, stderr }; }
  finally { process.stdout.write = ow; process.stderr.write = ew; process.chdir(here); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const git = (dir: string, ...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
const mkRepo = (name: string, origin: string | null): string => { const r = join(TMP, name); mkdirSync(r, { recursive: true }); git(r, "init", "-q"); if (origin) git(r, "remote", "add", "origin", origin); return r; };
const runsOf = (repo: string) => join(repo, ".loki", "runs");

// Secrets and home paths, assembled at run time so this file holds no credential-shaped literal.
const GH = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8", ANT = "sk-" + "ant-" + "api03-" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8Nn7Mm6Ll5Kk4Jj3Ii2Hh1Gg0Ff9Ee8Dd7Cc6Bb5Aa4", AWS = "AKIA" + "QWERTYUIOP123456";
const OTHER_HOME = "/Users/" + "alicew", FLAG_HOME = "-I/home/" + "bobw" + "/include", MY_HOME = homedir();

interface SignedOpts {
  n: number; tag?: string; start?: string; run_kind?: string | null; model?: string; loki_version?: string | null; base_sha?: string | null; task?: string; task_sha?: string;
  cost?: "metered" | "unmetered"; verdict?: string; cancelled?: boolean; sign?: "a" | "b" | "none"; edit_after?: boolean; no_receipt?: boolean; corrupt_receipt?: boolean; check_name?: string;
}
/** One run folder whose receipt verifyReceipt can check: events_sha256 binds the event log, time.stages is present, and the receipt is signed with key A
 *  (or key B, or not at all). Returns the run id. */
function signedRun(repo: string, o: SignedOpts): string {
  const id = runIdOf(o.n, o.tag ?? "dt00"), b = new RunBuilder(id, { start: o.start ?? new Date(Date.parse("2026-12-01T00:00:00Z") + o.n * 3600_000).toISOString(), run_kind: o.run_kind === undefined ? "user" : o.run_kind, model: o.model ?? "claude-sonnet-5-5" });
  const check = o.check_name ?? "bun:calc.test.ts";
  b.started().intake(o.task_sha ?? createHash("sha256").update(`task ${o.n}`).digest("hex"), { task: o.task ?? `add multiply to calc.ts (${o.n})` });
  b.session("implement").cost(0.5, o.model ?? "claude-sonnet-5-5", "implement", o.cost === "unmetered" ? "cli-invoker-unmetered" : "result").stage("implement");
  b.verify([{ name: check, result: "fail", first_error: "expected 12, got 7" }], { introduced_checks: [check] }).sealed([], o.verdict ?? "FAILED");
  b.completed(o.verdict ?? "FAILED", o.cancelled ? { cancelled: true, signal: "SIGTERM", outcome: "CANCELLED" } : {});
  const evText = b.events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const over: Record<string, unknown> = { verdict: o.verdict ?? "FAILED", model: o.model ?? "claude-sonnet-5-5", events_sha256: createHash("sha256").update(evText).digest("hex"), time: { stages: { implement: 1 } },
    checks: [{ name: check, cmd: "test", result: "fail", duration_s: 1 }, { name: "bun:other.test.ts", cmd: "test", result: "pass", duration_s: 1 }],
    held_by: [{ kind: "check fails", detail: check }], failure_classes: { introduced: [check], pre_existing: [], unknown: [] } };
  if (o.loki_version !== undefined) over["loki_version"] = o.loki_version ?? undefined;
  if (o.base_sha !== undefined) over["base_sha"] = o.base_sha ?? undefined;
  const rc = receipt(id, over);
  if ((o.sign ?? "a") !== "none") {
    if (o.sign === "b") process.env["LOKI_RECEIPT_SIGNING_KEY"] = KEY_B;
    try { const s = signReceipt(id, String(rc["receipt_sha256"])); rc["verification"] = { jwt: s.jwt, kid: s.kid }; } finally { process.env["LOKI_RECEIPT_SIGNING_KEY"] = KEY_A; }
  }
  let events: Ev[] = b.events;
  if (o.edit_after) events = b.events.map((e) => (e.type === "cost" ? { ...e, data: { ...e.data, usd: 0.75 } } : e)); // changed after signing: the bound hash no longer matches
  writeRun(runsOf(repo), id, { events, ...(o.no_receipt ? {} : o.corrupt_receipt ? { receiptRaw: "{ not json" } : { receipt: rc }) });
  return id;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The export repository: one run per rule of 2.7 that it alone breaks, two eligible runs, one duplicate, one with planted secrets.
const ORIGIN = "https://example.com/acme/calc.git";
const repo = mkRepo("export-repo", ORIGIN);
const R: Record<string, string> = {};
const SECRET_TASK = `add multiply; token ${GH} key ${ANT} aws ${AWS}; notes in ${OTHER_HOME}/notes.md and ${MY_HOME}/calc/plan.md, built with ${FLAG_HOME}`;
R["eligible"] = signedRun(repo, { n: 1, task_sha: "1".repeat(64) });
R["duplicate"] = signedRun(repo, { n: 2, task_sha: "1".repeat(64) });   // newer than n 1, same dedupe key: n 2 is kept, n 1 is dropped
R["secrets"] = signedRun(repo, { n: 3, task: SECRET_TASK, check_name: `bun:${GH}.test.ts` });
R["no stamp"] = signedRun(repo, { n: 4, run_kind: null });
R["stamp eval"] = signedRun(repo, { n: 5, run_kind: "eval" });
R["stamp test"] = signedRun(repo, { n: 6, run_kind: "test" });
R["unsigned"] = signedRun(repo, { n: 7, sign: "none" });
R["signed by an unknown key"] = signedRun(repo, { n: 8, sign: "b" });
R["changed after signing"] = signedRun(repo, { n: 9, edit_after: true });
R["no receipt"] = signedRun(repo, { n: 10, no_receipt: true });
R["no loki_version"] = signedRun(repo, { n: 11, loki_version: null });
R["model label"] = signedRun(repo, { n: 12, model: "claude (provider default)" });
R["model alias sonnet"] = signedRun(repo, { n: 13, model: "sonnet" });
R["no base commit"] = signedRun(repo, { n: 14, base_sha: null });
R["cancelled"] = signedRun(repo, { n: 15, cancelled: true });
R["every cost unmetered"] = signedRun(repo, { n: 16, cost: "unmetered" });
R["started before the allow"] = signedRun(repo, { n: 17, start: "2026-11-29T00:00:00.000Z" });
R["corrupt receipt"] = signedRun(repo, { n: 18, corrupt_receipt: true });
const WANT: Record<string, string | null> = {
  eligible: "duplicate", duplicate: null, secrets: null, "no stamp": "no_stamp", "stamp eval": "eval_or_test", "stamp test": "eval_or_test", unsigned: "unsigned",
  "signed by an unknown key": "not_verified", "changed after signing": "not_verified", "no receipt": "no_receipt", "no loki_version": "no_loki_version",
  "model label": "model_label", "model alias sonnet": "model_alias", "no base commit": "no_base_commit", cancelled: "cancelled", "every cost unmetered": "unmetered",
  "started before the allow": "before_allow", "corrupt receipt": "unreadable",
};
// A second checkout of the same origin (it shares the improve folder): an evaluation-shaped run, signed by this machine's key, a real model id,
// stamped user, in a kept directory, never allowed.
const evalRepo = mkRepo("eval-copy", ORIGIN);
const EVAL_RUN = signedRun(evalRepo, { n: 30, tag: "ev00" });
const notTemp = () => false;

// ---- D3 opt-in (through the real command dispatch)
await leg("D3 no --training: exit 2 and no file", async () => {
  const f = join(TMP, "d3-a.jsonl"), r = await improve(["export", "--out", f], repo);
  eq(r.rc, 2, "exit"); ok(!existsSync(f), "file written");
});
await leg("D3 no --out: exit 2", async () => { const r = await improve(["export", "--training"], repo); eq(r.rc, 2, "exit"); });
await leg("D3 an existing file: exit 2 and its bytes unchanged", async () => {
  const f = join(TMP, "d3-existing.jsonl"); writeFileSync(f, "keep me\n");
  const r = await improve(["export", "--training", "--out", f], repo);
  eq(r.rc, 2, "exit"); eq(readFileSync(f, "utf8"), "keep me\n", "bytes");
});
await leg("D3 LOKI_IMPROVE_EXPORT=1 alone: exit 2 and no file", async () => {
  const f = join(TMP, "d3-env.jsonl");
  const a = await improve(["export"], repo, { LOKI_IMPROVE_EXPORT: "1" }), b = await improve(["export", "--out", f], repo, { LOKI_IMPROVE_EXPORT: "1" });
  eq([a.rc, b.rc], [2, 2], "exit"); ok(!existsSync(f), "file written");
});
await leg("D3 allow and deny print plain text and the known limit", async () => {
  const a = await improve(["export", "allow"], repo), d = await improve(["export", "deny"], repo);
  eq([a.rc, d.rc], [0, 0], "exit"); ok(/LOKI_RUN_KIND=bench/.test(a.stdout), `allow text: ${a.stdout}`); ok(!existsSync(data.exportAllowPath(repo)), "deny left the allow file");
});

// ---- D4 fail closed: no allow file first, then the allow (dated before the fixture runs)
await leg("D4 no allow file excludes every run", async () => {
  const p = await data.planExport(repo, { isTemp: notTemp });
  eq(p.rows.length, 0, "rows"); eq(p.excluded.no_allow ?? 0, p.read - (p.excluded.cancelled ?? 0) - (p.excluded.unreadable ?? 0), "no_allow count");
});
eq((await data.exportIn(repo, ["allow"], { now: () => NOW })).code, 0, "allow");
const plan = await data.planExport(repo, { isTemp: notTemp });
const whyOf = new Map<string, string>(plan.why.map((w: { run_id: string; reason: string }) => [w.run_id, w.reason]));
for (const [name, want] of Object.entries(WANT)) {
  if (want === null || want === "duplicate") continue;
  await leg(`D4 ${name} is excluded: ${want}`, () => eq(whyOf.get(R[name]!) ?? "exported", want, name));
}
await leg("D4 the eligible runs are exported", () => eq(plan.rows.map((r: { run_id: string }) => r.run_id).sort(), [R["duplicate"], R["secrets"]].sort(), "exported runs"));
await leg("D4 an evaluation-shaped run in another checkout of the same repository is excluded: no_allow", async () => {
  const p = await data.planExport(evalRepo, { isTemp: notTemp });
  eq(p.rows.length, 0, "rows"); eq(p.why, [{ run_id: EVAL_RUN, reason: "no_allow" }], "why");
});
await leg("D4 the real command inside the suite's temp directory exports zero rows: temporary directory", async () => {
  const f = join(TMP, "d4-real.jsonl"), r = await improve(["export", "--training", "--out", f, "--json"], repo);
  eq(r.rc, 0, "exit"); const j = JSON.parse(r.stdout);
  eq([j.rows, j.written, j.excluded.temporary_directory], [0, false, j.read], "summary"); ok(j.read > 0, "read no runs"); ok(!existsSync(f), "file written");
});

// ---- D5 to D7: one real file, written with the path test injected
const OUT = join(TMP, "training.jsonl");
const ex = await data.exportIn(repo, ["--training", "--out", OUT], { isTemp: notTemp });
const fileText = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
const rows = fileText.split("\n").filter(Boolean).map((l) => JSON.parse(l));
await leg("D3 the file written has mode 0600", () => { eq(ex.code, 0, `exit (${ex.stderr})`); eq((statSync(OUT).mode & 0o777).toString(8), "600", "mode"); });
await leg("D5 secrets and home paths are not in the file", () => {
  ok(rows.length === 2, `rows ${rows.length}`);
  for (const s of [GH, ANT, AWS, OTHER_HOME, MY_HOME, "bobw"]) ok(!fileText.includes(s), `found ${s.slice(0, 12)}...`);
  ok(rows.some((r) => typeof r.task === "string" && r.task.includes("add multiply")), "task text lost");
});
await leg("D5 every string in the file equals maskOutbound of itself", () => {
  const bad: string[] = [];
  const walk = (v: unknown): void => { if (typeof v === "string") { if (maskOutbound(v) !== v) bad.push(v); } else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") for (const [k, w] of Object.entries(v)) { walk(k); walk(w); } };
  rows.forEach(walk); eq(bad, [], "strings maskOutbound changes");
});
await leg("D6 two runs equal on the dedupe key give one row and say so", () => {
  eq(plan.duplicates, 1, "duplicates"); ok(rows.filter((r) => r.task_sha256 === "1".repeat(64)).length === 1, "two rows for one key");
  ok(ex.stdout.includes("1 duplicate dropped"), `summary: ${ex.stdout}`); ok(/Do not commit it\.\n$/.test(ex.stdout), "last line");
});
await leg("D7 every row has a Loki version, a model id and a base commit", () => {
  for (const r of rows) for (const k of ["loki_version", "model", "base_commit"]) ok(typeof r[k] === "string" && r[k].trim() !== "", `${r.run_id} ${k}`);
  eq(rows.map((r) => [r.schema, r.checks]), rows.map(() => ["loki.improve.training/1", { pass: 1, fail: 1, not_run: 0 }]), "schema and checks");
});
await leg("D8 a corrupt receipt is excluded as unreadable and the command exits 0", () => { eq(whyOf.get(R["corrupt receipt"]!), "unreadable", "reason"); eq(ex.code, 0, "exit"); });
await leg("D8 a torn events file and an empty run folder do not break the export", async () => {
  const r2 = mkRepo("broken-repo", null); mkdirSync(join(runsOf(r2), runIdOf(1, "br00")), { recursive: true }); writeRun(runsOf(r2), runIdOf(2, "br00"), { eventsRaw: '{"v":1,"seq":0,' });
  const o = await data.exportIn(r2, ["--training", "--out", join(TMP, "d8.jsonl"), "--json"], { isTemp: notTemp });
  eq(o.code, 0, "exit"); eq(JSON.parse(o.stdout).rows, 0, "rows");
});

// ---- D1 marks (in the export repository)
const recIn = (r: string, id: string) => imp.recordOf(imp.readRunDir(runsOf(r), id));
const marksFile = imp.marksPath(repo);
const lines = () => (existsSync(marksFile) ? readFileSync(marksFile, "utf8").split("\n").filter(Boolean).length : 0);
await leg("D1 a mark appends one line at marksPath", () => {
  const before = lines(), o = data.markIn(repo, [R["eligible"]!, "blame", "wrong", "--note", `wrong layer, see ${GH}`], { now: () => NOW });
  eq(o.code, 0, `exit (${o.stderr})`); eq(lines(), before + 1, "lines");
  const m = JSON.parse(readFileSync(marksFile, "utf8").trim().split("\n").at(-1)!);
  eq([m.run_id, m.target, m.mark, m.key, m.rules_v], [R["eligible"], "blame", "wrong", blame.blameKey(recIn(repo, R["eligible"]!).blame), blame.BLAME_RULES_V], "line"); ok(!String(m.note).includes(GH), "note keeps a secret");
});
await leg("D1 an unknown run or item exits 2 and writes nothing", () => {
  const before = lines(), raw = existsSync(marksFile) ? readFileSync(marksFile, "utf8") : "";
  const codes = [data.markIn(repo, ["e10-nope", "blame", "right"]).code, data.markIn(repo, ["../x", "blame", "right"]).code, data.markIn(repo, [R["eligible"]!, "7", "right"]).code,
    data.markIn(repo, [R["eligible"]!, "blam", "right"]).code, data.markIn(repo, [R["eligible"]!, "blame", "maybe"]).code, data.markIn(repo, [R["eligible"]!, "blame"]).code];
  eq(codes, [2, 2, 2, 2, 2, 2], "exits"); eq(lines(), before, "lines"); eq(existsSync(marksFile) ? readFileSync(marksFile, "utf8") : "", raw, "bytes");
});
await leg("D1 a mark on a run with a corrupt receipt or a torn event log does not throw", () => {
  const broken = mkRepo("mark-broken", "https://example.com/acme/broken.git"), torn = runIdOf(2, "mb00");
  const good = signedRun(broken, { n: 1, tag: "mb00", corrupt_receipt: true }); writeRun(runsOf(broken), torn, { eventsRaw: '{"v":1,"seq":0,' });
  const a = data.markIn(broken, [good, "blame", "right"], { now: () => NOW }), b = data.markIn(broken, [torn, "blame", "right"], { now: () => NOW });
  eq([a.code, b.code], [0, 2], `exits (${a.stderr} ${b.stderr})`); ok(/no blame to mark/.test(b.stderr), `torn text: ${b.stderr}`);
});
await leg("D1 wrongBlameRuns follows the newest mark", () => {
  const cur = new Map([[R["eligible"]!, blame.blameKey(recIn(repo, R["eligible"]!).blame)]]);
  ok(imp.wrongBlameRuns(repo, cur).has(R["eligible"]!), "wrong mark not seen");
  eq(data.markIn(repo, [R["eligible"]!, "blame", "right"], { now: () => NOW }).code, 0, "second mark");
  ok(!imp.wrongBlameRuns(repo, cur).has(R["eligible"]!), "right mark did not win");
  eq(data.agreementOf(repo, { min: 1 }).blame.all, { n: 1, right: 1, wrong: 0, out_of_date: 0, rate: 1, enough: true }, "the second mark wins in the report");
});
await leg("D1 the export row carries the newest current mark", async () => {
  const p = await data.planExport(repo, { isTemp: notTemp }), row = p.rows.find((r: { run_id: string }) => r.run_id === R["duplicate"]);
  eq(row?.marks, { blame: null, findings: { right: 0, wrong: 0 } }, "unmarked run");
});

// ---- D2 agreement: hand table over the shared fixture runs
const agRepo = mkRepo("agreement-repo", "https://example.com/acme/agree.git");
const shared = fixtureRuns(), byName = new Map(shared.map((r: FixtureRun) => [r.name, r]));
for (const r of shared) writeRun(runsOf(agRepo), r.id, { events: r.events, receipt: r.receipt, files: r.files });
const id = (name: string) => { const r = byName.get(name); if (!r) throw new Error(`no fixture ${name}`); return r.id; };
const mark = (name: string, item: string, v: string) => { const o = data.markIn(agRepo, [id(name), item, v], { now: () => NOW }); if (o.code !== 0) throw new Error(`mark ${name}: ${o.stderr}`); };
const raw = (run: string, target: string, key: string, v: string, rules_v = 1) => writeFileSync(imp.marksPath(agRepo), JSON.stringify({ v: 1, at: NOW, run_id: run, target, key, mark: v, rules_v, layer: "model", note: null }) + "\n", { flag: "a" });
await leg("D2 the hand table", () => {
  mark("intake dirty tree", "blame", "right");                                     // environment, recorded
  mark("verify at its limit, sealed NOT PROVEN", "blame", "wrong");                   // harness, mapped, verify reached its time limit
  mark("introduced check after two fix rounds, stalled", "blame", "wrong");
  mark("introduced check after two fix rounds, stalled", "blame", "right");        // model, recorded: the newest mark wins
  mark("held_by check fails", "blame", "right");                                   // model, recorded
  mark("failing check, FAILED, no base comparison", "blame", "wrong");             // unknown: no base comparison
  mark("25 failing checks", "blame", "right");                                     // model, recorded
  mark("spec conflict", "blame", "right");                                         // task, recorded
  mark("check that ran no tests", "blame", "wrong");                               // tool, mapped
  mark("empty spec_conflict_reason", "blame", "right");                            // model, recorded
  mark("default pins only, then a failing check", "blame", "right");               // model, recorded
  mark("priced run with a reviewer flag and an applied lesson", "blame", "right"); // model, recorded
  mark("priced run with a reviewer flag and an applied lesson", "1", "right");     // the one reviewer finding
  raw(id("implement at its limit"), "blame", "B99:no record says why", "wrong");   // out of date: not the blame the run has now
  raw(id("pre-existing failing check"), "blame", "B07:a failing check also fails without the change", "wrong", 0);   // out of date: an older rules version
  raw("e10-20261201T999999Z-gone", "blame", "B07:a check fails", "right");         // out of date: the run is gone
  raw(id("priced run with a reviewer flag and an applied lesson"), "finding", "000000000000", "wrong");   // out of date: no such finding now
  const r = data.agreementOf(agRepo, { min: 10 });
  const A = (n: number, right: number, wrong: number, out_of_date: number, min = 10) => ({ n, right, wrong, out_of_date, rate: n >= min && n > 0 ? right / n : null, enough: n >= min });
  eq(r.blame.all, A(11, 8, 3, 3), "all");
  eq(r.blame.by_layer, { environment: A(1, 1, 0, 0), harness: A(1, 0, 1, 0), model: A(6, 6, 0, 0), task: A(1, 1, 0, 0), tool: A(1, 0, 1, 0), unknown: A(1, 0, 1, 0) }, "by layer");
  eq(r.blame.by_confidence, { recorded: A(8, 8, 0, 0), mapped: A(2, 0, 2, 0) }, "by confidence");
  eq(r.blame.most_wrong, [{ cause: "a check did not run", wrong: 1, n: 1 }, { cause: "a failing check Loki could not compare with the base", wrong: 1, n: 1 }, { cause: "verify reached its time limit", wrong: 1, n: 1 }], "most wrong");
  eq(r.findings, A(1, 1, 0, 1), "findings");
  const text = data.renderAgreement(r);
  const coded = data.renderAgreement({ ...r, blame: { ...r.blame, most_wrong: [{ cause: "dirty_tracked_tree", wrong: 1, n: 1 }] } });
  ok(coded.includes("dirty tracked tree: wrong 1 of 1") && !coded.includes("dirty_tracked_tree"), `a stop code in the plain text: ${coded}`);
  ok(text.includes("right 8 of 11 (73%)"), `all line: ${text}`); ok(text.includes("not enough labels (6 of 10)"), "model line"); ok(text.includes("4 marks are about"), "out-of-date line");
});
await leg("D2 under the minimum: not enough labels (4 of 10), no percentage, JSON rate null", async () => {
  const small = mkRepo("agreement-small", "https://example.com/acme/small.git");
  for (const r of shared) writeRun(runsOf(small), r.id, { events: r.events, receipt: r.receipt, files: r.files });
  for (const n of ["intake dirty tree", "spec conflict", "25 failing checks", "held_by check fails"]) eq(data.markIn(small, [id(n), "blame", "right"]).code, 0, "mark");
  const t = await improve(["agreement"], small), j = await improve(["agreement", "--json"], small);
  eq([t.rc, j.rc], [0, 0], "exit"); ok(t.stdout.includes("not enough labels (4 of 10)"), `text: ${t.stdout}`); ok(!t.stdout.includes("%"), "a percentage under the minimum");
  const o = JSON.parse(j.stdout); eq([o.schema, o.blame.all.rate, o.blame.all.enough, o.blame.all.n], ["loki.improve.agreement/1", null, false, 4], "json");
});
await leg("D2 an out-of-date mark is counted apart and in no rate", () => {
  const r = data.agreementOf(agRepo, { min: 1 });
  eq([r.blame.all.out_of_date, r.blame.all.n, r.findings.out_of_date, r.findings.n], [3, 11, 1, 1], "counts");
});

// ---- D9 local only
await leg("D9 improve_data.ts has no network call and no session or provider import", () => {
  const s = readFileSync(src("metrics/improve_data.ts"), "utf8");
  ok(!/\bfetch\(/.test(s), "fetch("); ok(!/\b(spawn|exec)(Sync)?\(/.test(s), "a process call");
  const imports = [...s.matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)].map((m) => m[1]!);
  eq(imports.filter((p) => /provider|session|invoker|claude|opencode|runner\//i.test(p)), [], "session or provider imports");
});

await leg("D1 a run kept in the repository record, not in this checkout's .loki, can be marked and counts in agreement", async () => {
  const rr = await import(src("util/repo_record.ts")), r = mkRepo("record-runs", "https://example.com/acme/record.git"), id = signedRun(r, { n: 90, tag: "rc00" });
  const kept = join(rr.repoRecord(r).dir, "runs");
  mkdirSync(kept, { recursive: true }); renameSync(join(runsOf(r), id), join(kept, id));
  const o = data.markIn(r, ["latest", "blame", "right"], { now: () => NOW });
  eq(o.code, 0, `mark (${o.stderr})`);
  eq(data.agreementOf(r, { min: 1 }).blame.all.n, 1, "counted");
});

for (const l of out) console.log(l);
