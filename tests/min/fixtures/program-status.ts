import "./home-guard.ts";
// What `loki status` says about a long goal run as a program: its pull request and each part's label (loki-ts/src/commands/status.ts programStatus).
// Real git, real sealed and signed receipts (stages/seal.ts receiptSha256, util/receipt_signer.ts) under a throwaway HOME, the real printer
// (commands/run_status.ts runModernStatus). Driven by tests/min/decompose-and-intake.sh. Prints PASS/FAIL lines in the lib.sh format.
// New file: the program legs in decompose-and-intake.sh drive startProgram on receipts with no seal, and no fixture owns what status reads back.
// Planted defects, each run and seen red, then restored: the label taken from the part's state or from the record's own verdict (S2); the receipt's seal
// or its signature not checked (S2b); the run id not compared (S2c); a pull request with no recorded draft flag read as ready (S1); a field dropped (S3);
// an unsigned receipt, or one by an unknown key, read as if it had verified (S2d, S2e); loki.yaml's keys not read (S2e); an older finished goal shown in
// place of the stopped one (S4); a stopped goal shown before an open one (S4a); a dropped line listed as proven (S5).
import { execFileSync, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { PROOF } from "./proof.ts";

const ROOT = process.env.ROOT!, D = process.env.PS_T!, HOME = process.env.HOME ?? "";
if (!D || !HOME.startsWith(D)) { process.stdout.write("  FAIL: program status fixture: HOME must be inside PS_T (it makes a signing key)\n"); process.exit(1); }
const src = `${ROOT}/loki-ts/src`;
const rg = await import(`${src}/plan/record.ts`), st = await import(`${src}/commands/status.ts`), rs = await import(`${src}/commands/run_status.ts`);
const seal = await import(`${src}/engine10/stages/seal.ts`), ev = await import(`${src}/engine10/events.ts`), signer = await import(`${src}/util/receipt_signer.ts`);
const check = (c: boolean, d: string, why = ""): void => { process.stdout.write(c ? `  PASS: ${d}\n` : `  FAIL: ${d}${why ? ` (${why})` : ""}\n`); };
const j = (x: unknown): string => JSON.stringify(x);
const g = (cwd: string, ...a: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = (n: string): string => { const r = join(D, n); mkdirSync(r, { recursive: true }); g(r, "init", "-q", "-b", "main"); g(r, "commit", "-q", "--allow-empty", "-m", "base"); return r; };
const print = async (r: string, argv: string[]): Promise<string> => {
  const w = process.stdout.write.bind(process.stdout); let o = "";
  process.stdout.write = ((s: string) => { o += s; return true; }) as typeof process.stdout.write;
  try { await rs.runModernStatus(argv, { LOKI_CONTROL: "0", LOKI_E10_REPO_DIR: r, HOME }); } finally { process.stdout.write = w; }
  return o;
};
const sha = async (s: string): Promise<string> => new Bun.CryptoHasher("sha256").update(s).digest("hex");
/** A run folder whose receipt is sealed as a run seals it: bound to its event log, hashed, then signed (or not). Returns the receipt's path in the repository. */
async function sealed(r: string, run: string, verdict: string, signed = true): Promise<string> {
  const rel = `.loki/runs/${run}/receipt.json`, log = new ev.EventLog(join(r, ".loki/runs", run, "events.jsonl"), run);
  log.append("run.started", null, {});
  const body = { schema: "loki.v10.receipt/1", run_id: run, verdict, proof: PROOF, head_sha: g(r, "rev-parse", "HEAD"), checks: [], not_proven: [], time: { stages: {} }, events_sha256: await sha(readFileSync(log.path, "utf8")) };
  const hash = seal.receiptSha256(body), sig = signed ? signer.signReceipt(run, hash) : { jwt: null, kid: null };
  writeFileSync(join(r, rel), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } }));
  return rel;
}
const edit = (r: string, rel: string, f: (x: Record<string, any>) => void): void => { const x = JSON.parse(readFileSync(join(r, rel), "utf8")); f(x); writeFileSync(join(r, rel), JSON.stringify(x)); };

const R = repo("prog"), head = g(R, "rev-parse", "HEAD"), p = rg.openProgram(R, "move the billing pages to the new design");
const ids = ["ok", "held", "lost", "unsigned", "partial", "running", "edited", "resigned", "gone", "broken", "again", "copied", "none", "close", "stripped", "stranger"];
rg.addProgramWave(p, ids.map((id) => ({ id, title: `part ${id}`, slice: "s" })));
const run = (id: string): string => `e10-20261219T010000Z-${id}`;
const end = (id: string, verdict: string, receipt: string | null): void => rg.finishPart(R, p, id, { run_id: run(id), verdict, rc: verdict === "VERIFIED" ? 0 : 1, head_sha: head, receipt }, "HEAD");
end("ok", "VERIFIED", await sealed(R, run("ok"), "VERIFIED"));
// held although its receipt says VERIFIED (it did not merge); the record says VERIFIED where the receipt says NOT PROVEN; done and then lost
end("held", "VERIFIED", await sealed(R, run("held"), "VERIFIED")); rg.findPart(p.rec, "held").state = "held";
end("lost", "VERIFIED", await sealed(R, run("lost"), "VERIFIED")); rg.findPart(p.rec, "lost").state = "lost";
end("partial", "VERIFIED", await sealed(R, run("partial"), "NOT_PROVEN"));
// never signed; signed, then its verdict changed, its hash worked out again and its signature removed; signed by a key this machine does not know
end("unsigned", "VERIFIED", await sealed(R, run("unsigned"), "VERIFIED", false));
end("stripped", "VERIFIED", await sealed(R, run("stripped"), "NOT_PROVEN")); edit(R, rg.findPart(p.rec, "stripped").result.receipt, (x) => { x.verdict = "VERIFIED"; x.receipt_sha256 = seal.receiptSha256(x); x.verification = { jwt: null, kid: null }; });
const other = generateKeyPairSync("ed25519"); writeFileSync(join(D, "other.pem"), other.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
process.env.LOKI_RECEIPT_SIGNING_KEY_FILE = join(D, "other.pem"); end("stranger", "VERIFIED", await sealed(R, run("stranger"), "VERIFIED")); delete process.env.LOKI_RECEIPT_SIGNING_KEY_FILE;
rg.startPart(p, "running", { run_id: run("running"), worktree: null });
// done in the record, but no receipt that can stand for it: edited after the seal, signed for another receipt, missing, not JSON, or another run's
end("edited", "VERIFIED", await sealed(R, run("edited"), "NOT_PROVEN")); edit(R, rg.findPart(p.rec, "edited").result.receipt, (x) => { x.verdict = "VERIFIED"; });
end("resigned", "VERIFIED", await sealed(R, run("resigned"), "NOT_PROVEN")); edit(R, rg.findPart(p.rec, "resigned").result.receipt, (x) => { x.verdict = "VERIFIED"; x.receipt_sha256 = seal.receiptSha256(x); });
end("gone", "VERIFIED", ".loki/runs/gone/receipt.json");
end("broken", "VERIFIED", await sealed(R, run("broken"), "VERIFIED")); writeFileSync(join(R, rg.findPart(p.rec, "broken").result.receipt), "{");
end("again", "VERIFIED", await sealed(R, run("again"), "VERIFIED")); rg.startPart(p, "again", { run_id: `${run("again")}2`, worktree: null }); // a second attempt is running; the record still names the first one's receipt
end("copied", "VERIFIED", await sealed(R, run("other"), "VERIFIED"));
end("none", "VERIFIED", null);
writeFileSync(p.path.replace(/\.json$/, ".close-1.json"), JSON.stringify({ verdict: "VERIFIED", lines: [] })); end("close", "VERIFIED", `.loki/milestones/${p.rec.spec_sha256.slice(0, 16)}.close-1.json`); // the closing check writes a plain file, not a receipt
rg.writeProgram(p.path, p.rec);

const before = await print(R, []), s1 = JSON.parse(await print(R, ["--json"])).program;
const at = (s: any, id: string): any => s.parts.find((x: any) => x.id === id), lab = (...xs: string[]): string => xs.map((id) => `${id}:${at(s1, id).state}:${at(s1, id).label}`).join(" ");
check(lab("ok", "held", "lost", "partial") === "ok:done:VERIFIED held:held:VERIFIED lost:lost:VERIFIED partial:done:NOT_PROVEN", "program status S2: a part's label is the verdict its signed receipt holds, not its state and not the record's own note of it (a held or lost part keeps VERIFIED, a NOT PROVEN receipt the record calls VERIFIED reads NOT PROVEN)", lab("ok", "held", "lost", "partial"));
check(lab("running", "none", "gone", "broken", "close") === "running:running:null none:done:null gone:done:null broken:done:null close:done:null", "program status S2a: no receipt, a missing one, one that is not JSON and the closing check's plain file give no label, even for a part that is done", lab("running", "none", "gone", "broken", "close"));
check(lab("edited", "resigned") === "edited:done:null resigned:done:null", "program status S2b: a receipt edited after its seal gives no label, also when its hash was worked out again but its signature was not", lab("edited", "resigned"));
check(lab("again", "copied") === "again:running:null copied:done:null", "program status S2c: a receipt of another run gives no label (a second attempt does not show the first one's verdict)", lab("again", "copied"));
check(lab("stripped", "unsigned") === "stripped:done:null unsigned:done:null", "program status S2d: a receipt with no signature gives no label, whether it never had one or its verdict was changed and its signature removed", lab("stripped", "unsigned"));
const stranger = async (): Promise<string | null> => at((await st.programStatus(R)).status, "stranger").label, unknown = at(s1, "stranger").label;
writeFileSync(join(R, "loki.yaml"), `receipts:\n  trusted_keys:\n    - '${j(createPublicKey(other.publicKey.export({ type: "spki", format: "pem" })).export({ format: "jwk" }))}'\n`); const listed = await stranger(), own = at((await st.programStatus(R)).status, "ok").label; writeFileSync(join(R, "loki.yaml"), "");
check(unknown === null && listed === "VERIFIED" && own === "VERIFIED", "program status S2e: a receipt signed by a key this machine does not know gives no label; once loki.yaml receipts.trusted_keys lists that key it does, and this machine's own receipts keep theirs", j([unknown, listed, own]));

// the pull request: null until the record names one
const prLine = (t: string): string => t.split("\n").filter((l) => l.startsWith("  Pull request: ")).join("|");
p.rec.publish = { origin: "https://github.com/acme/billing.git" }; rg.writeProgram(p.path, p.rec); // one is wanted, none is open yet
const s2 = (await st.programStatus(R)).status, t2 = await print(R, []);
const URL8 = "https://github.com/acme/billing/pull/8", open = async (more: object): Promise<[any, string]> => { p.rec.publish = { origin: "https://github.com/acme/billing.git", url: URL8, ...more }; rg.writeProgram(p.path, p.rec); return [(await st.programStatus(R)).status.pull_request, prLine(await print(R, []))]; };
const draft = await open({ draft: true }), ready = await open({ draft: false }), unsaid = await open({});
check(s1.pull_request === null && prLine(before) === "" && s2.pull_request === null && prLine(t2) === "", "program status S1: pull_request is null and no line is printed before the record names a pull request", j([s1.pull_request, prLine(before), s2.pull_request, prLine(t2)]));
check(j([draft, ready, unsaid]) === j([[{ url: URL8, draft: true }, `  Pull request: ${URL8} (draft)`], [{ url: URL8, draft: false }, `  Pull request: ${URL8} (ready for review)`], [{ url: URL8, draft: true }, `  Pull request: ${URL8} (draft)`]]), "program status S1a: once recorded, the pull request is in the JSON and is one line of the text, draft or ready for review; one not recorded as ready is called a draft", j([draft, ready, unsaid]));
p.rec.repos = { lib: { path: R, branch: null, base_branch: null, integration: null, label_on: null, publish: { origin: "x", url: "https://github.com/acme/lib/pull/3", draft: true } } }; await open({ draft: false });
const s3 = (await st.programStatus(R)).status, t3 = await print(R, []);
check(s3.pull_request?.url === URL8 && j(s3.repos.map((x: any) => x.pull_request)) === j([URL8, "https://github.com/acme/lib/pull/3"]) && prLine(t3) === "" && t3.split(URL8).length === 2, "program status S1b: with several repositories pull_request is this folder's own, every repository keeps its own, and the text names each once", j([s3.pull_request, prLine(t3)]));

p.rec.calls = [{ from: ".", to: "lib" }] as any; rg.writeProgram(p.path, p.rec);
const s3m = (await st.programStatus(R)).status;
check(j(s3m.merge_order) === j(["lib", "."]) && s1.repos === undefined && s1.merge_order === undefined, "program status S1c: merge_order puts a repository another depends on first, and a goal of one repository has neither repos nor merge_order", j([s3m.merge_order, s1.merge_order]));
delete p.rec.calls; rg.writeProgram(p.path, p.rec);

// Keep the cost denominator honest when legacy, missing or invalid prices coexist with known charges.
const { goalLedger, ledgerText } = await import(`${src}/plan/ledger.ts`);
const costStart = Date.parse("2026-01-01T00:00:00.000Z");
const costs = { ...p.rec, waves: [], first_opened: new Date(costStart).toISOString(), complete: false,
  finished_at: null, plan_usd: [0.25, null, -2, Infinity, NaN] };
const partial = goalLedger(R, costs, [0, 1.5], costStart + 86_400_000);
check(j([partial.usd, partial.usd_tracked, partial.usd_unmeasured, partial.days]) === j([1.75, 7, 4, 1]) &&
  ledgerText(partial).some(line => line.includes("$1.75 known (4 of 7 tracked charges unpriced)")), "goal ledger reports known spend and unpriced denominator");
const unpriced = goalLedger(R, { ...costs, plan_usd: [null, NaN] }, [], costStart - 1);
check(unpriced.usd === null && unpriced.days === null && unpriced.usd_unmeasured === 2 &&
  !ledgerText(unpriced).some(line => line.includes("$0.00")), "unknown prices and reversed clocks stay unknown");
const zero = goalLedger(R, { ...costs, plan_usd: [0], complete: true }, [], costStart + 86_400_000);
check(zero.usd === 0 && zero.usd_unmeasured === 0 && zero.days === null, "measured zero is retained and missing finish time stays unknown");

const attempt = { ...p.rec.waves[0]!.parts.ok!, state: "held" as const, spent: [null], usd: null, spent_partial: undefined };
rg.recordAttemptSpend(attempt, 3, { usd: 2, measured: 1, total: 2 });
rg.recordAttemptSpend(attempt, null, { usd: 1.25, measured: 1, total: 3 });
rg.recordAttemptSpend(attempt, null, { usd: -3, measured: 1, total: 3 });
rg.recordAttemptSpend(attempt, null, { usd: 7, measured: 2, total: 2 });
const measuredAttempt = { ...costs, plan_usd: [], waves: [{ ...p.rec.waves[0]!, parts: { ok: attempt } }] };
const spendLedger = goalLedger(R, measuredAttempt, [], costStart);
check(j([spendLedger.usd, spendLedger.usd_partial, spendLedger.usd_tracked, spendLedger.usd_unmeasured]) === j([4.25, 1.25, 5, 4]) &&
  j(attempt.spent) === j([null, 3, null, null, null]) && attempt.usd === null && rg.spentFloor(measuredAttempt) === Infinity,
  "goal ledger keeps partial receipt money once and preserves full-spend budget holds");
const partialOnly = { ...attempt, spent: [null], spent_partial: { 0: { usd: 0.75, measured: 1, total: 2 } } };
const partialOnlyLedger = goalLedger(R, { ...measuredAttempt, waves: [{ ...p.rec.waves[0]!, parts: { ok: partialOnly } }] });
check(partialOnlyLedger.usd === 0.75 && partialOnlyLedger.usd_tracked === partialOnlyLedger.usd_unmeasured,
  "partial-only receipts contribute dollars without pricing their entire attempt");

const stateAgreement = { goal_sha256: "1".repeat(64), id: "2".repeat(64), request_ref: "request-8",
  owner: "orders", metric: "order_errors", baseline: 1, target: 0, direction: "decrease", window_seconds: 1,
  observer: { public_key: "3".repeat(64), target: "orders", environment: "staging", min_samples: 1, max_age_s: 600 } } as const;
type NextOutcome = import("../../../loki-ts/src/plan/record.ts").ProgramOutcome;
const measurement = { scope: "rehearsal", target: "orders", environment: "staging", move: "ship-20261219T120000Z-112233",
  record: "ship-20261219T120002Z-223344", expires_at: new Date(Date.now() + 600_000).toISOString(),
  composite_sha256: "3".repeat(64) } as NonNullable<NextOutcome["measurement"]>;
const next = (observation: NextOutcome["observation"], m?: NextOutcome["measurement"], replacement?: NextOutcome["replacement"]) =>
  st.completedOutcomeNext(stateAgreement.goal_sha256.slice(0, 16), { ...stateAgreement, observation, measurement: m, replacement }, true);
const moveCommand = `loki deploy outcome ${"1".repeat(16)} --move ${measurement.move} --target orders --environment staging --sha256 ${measurement.composite_sha256}`;
const incident = { state: "open" as const, miss: measurement.record, miss_sha256: "4".repeat(64), opened_at: "2026-12-19T12:00:02.000Z" };
const missed = { ...measurement, incident };
const repair = { record: "ship-20261219T120003Z-334455", reported_at: "2026-12-19T12:00:03.000Z", by: "Dana", reference: "fix-8" };
const replacement = { scope: measurement.scope, target: measurement.target, environment: measurement.environment,
  move: measurement.move, composite_sha256: measurement.composite_sha256, state: "awaiting_reference",
  source: { move: "ship-20261219T110000Z-112233", miss: "ship-20261219T110002Z-223344", composite_sha256: "5".repeat(64) } } as NonNullable<NextOutcome["replacement"]>;
const localRepair = `${moveCommand} --repair-ref REF --miss ${incident.miss} --by NAME`;
check(next("missed", missed).endsWith(localRepair) && next("stale", missed).endsWith(localRepair) &&
  !next("missed", missed).includes("--report"), "expired and current misses require the latest installation repair before a passing report");
check(next("pending", undefined, replacement).endsWith(`${moveCommand} --repair-ref REF --miss ${replacement.source.miss} --by NAME --from-move ${replacement.source.move}`) &&
  !next("unavailable", undefined, replacement).includes("--move"), "inherited repair names the new move and exact old miss only when confirmed");
check(next("pending", undefined, { ...replacement, state: "awaiting_observation", repair }).endsWith(moveCommand + " --report FILE") &&
  next("stale", { ...measurement, incident: { ...incident, state: "awaiting_observation", repair } }).endsWith(moveCommand + " --report FILE"),
  "a recorded repair on either path needs a fresh signed observation on this move");
const missedAgain = { ...replacement, state: "missed_again" as const, first_window: { state: "missed" as const,
  record: incident.miss, sha256: incident.miss_sha256, started_at: "2026-12-19T12:00:01.000Z", admitted_at: incident.opened_at } };
const recovered = { ...measurement, record: "ship-20261219T120005Z-445566", incident: { ...incident,
  state: "target_restored" as const, repair, restored_by: "ship-20261219T120005Z-445566" } };
check(next("missed", missed, missedAgain).endsWith(localRepair) &&
  next("met", recovered, missedAgain).includes("passing rehearsal") &&
  next("stale", recovered, missedAgain).endsWith(moveCommand + " --report FILE"),
  "the current outcome takes precedence over the replacement's first missed window");
check(next("stale", measurement).includes("stale") && next("unavailable").includes("unconfirmed") &&
  next("pending").includes("No observation") && st.completedOutcomeNext("a".repeat(16), null, true).includes("agreement is unconfirmed"),
  "completed build names its pending, stale and unconfirmed outcome work");
check(next("met", measurement).includes("Production measurement requires its own observation"),
  "fresh rehearsal does not qualify production");
// S3: the fields as they were on 11.250.0 (a003d2e426), all still there, and only the new ones beside them
const keys = (x: object): string => Object.keys(x).sort().join(",");
const was = ["program_id", "goal", "record", "wave", "state", "waiting_for", "counts", "parts", "acceptance", "questions", "answers", "usd_so_far", "cost_measured", "cost_runs", "elapsed_s", "opened_by", "next"], wasPart = ["id", "wave", "title", "state", "run_id", "receipt", "note"];
const more = (want: string[], got: object): string => { const k = Object.keys(got); return `missing ${want.filter((x) => !k.includes(x)).join("+") || "none"}, new ${k.filter((x) => !want.includes(x)).join("+") || "none"}`; };
check(more(was, s1) === "missing none, new goal_sha256+ledger+wanted+stop_reason+pull_request" && more(["proven", "total", "open", "dropped"], s1.acceptance) === "missing none, new lines" && more(wasPart, at(s1, "ok")) === "missing none, new label" && s1.parts.every((x: object) => keys(x) === keys(s1.parts[0])), "program status S3: loki status --json keeps every field of the program and of a part that 11.250.0 printed, and adds only the ledger, pull_request, wanted, stop_reason, the goal lines and label", `${more(was, s1)}; part ${more(wasPart, at(s1, "ok"))}`);

// S4: a goal that was stopped is still shown, with its reason and its pull request, and never gives way to an older finished one; an open goal comes first
const Q = repo("stopped"), then = (path: string, s: number): void => utimesSync(path, s, s), T0 = Math.floor(Date.now() / 1000) - 5000, gone = spawnSync("true").pid!;
const mk = (goal: string, f: (x: any) => void, s: number): any => { const x = rg.openProgram(Q, goal); rg.addProgramWave(x, [{ id: "p1", title: "part one", slice: "s" }]); f(x.rec); rg.writeProgram(x.path, x.rec); then(x.path, s); return x; };
const GOAL = "move Ann's billing pages", WHY = "2 rounds in a row closed no goal line that was open before the round", PR9 = "https://github.com/acme/billing/pull/9";
mk("rename the footer", (r) => Object.assign(r, { complete: true, wanted: "stopped", stop_reason: "complete", publish: { origin: "x", url: URL8, draft: false } }), T0);
const ended = mk(GOAL, (r) => { Object.assign(r, { wanted: "stopped", stop_reason: WHY, publish: { origin: "x", url: PR9, draft: true } }); r.opened_by = { host: hostname(), pid: gone, pid_start: "gone", at: "" }; Object.assign(r.waves[0].parts.p1, { state: "started", started_at: new Date((T0 + 40) * 1000).toISOString() }); }, T0 + 100);
const s4 = (await st.programStatus(Q)).status, t4 = await print(Q, []), cont = `loki start --program 'move Ann'\\''s billing pages'`;
check(j([s4.goal, s4.state, s4.wanted, s4.stop_reason, s4.waiting_for, s4.pull_request, s4.elapsed_s, s4.parts[0].note]) === j([GOAL, "stopped", "stopped", WHY, null, { url: PR9, draft: true }, 60, "its process is gone; it goes on once the goal is started again"])
    && s4.next === `To go on with it: ${cont}` && t4.startsWith("This folder has a long goal; it was stopped. ") && t4.includes(`\n  Why it stopped: ${WHY}\n  Goal: ${GOAL}\n`) && prLine(t4) === `  Pull request: ${PR9} (draft)` && t4.includes(`\n  Next: To go on with it: ${cont}\n`) && !/rename the footer|bare|loki start here/.test(t4),
  "program status S4: a stopped goal is shown as stopped, with why, its own pull request and the command that goes on with it, not an older finished goal; its time stops with it", j([s4.goal, s4.state, s4.stop_reason, s4.pull_request, s4.elapsed_s, s4.next, t4.split("\n").slice(0, 3)]));
Object.assign(ended.rec, { opened_by: { ...ended.rec.opened_by, host: "elsewhere" } }); rg.writeProgram(ended.path, ended.rec); const far = (await st.programStatus(Q)).status.state;
mk("an open goal", () => {}, T0 + 50); then(ended.path, T0 + 200); const s4a = (await st.programStatus(Q)).status; // written before the stop, but the one a bare start continues and an answer reaches
check(far === "stopped" && s4a.goal === "an open goal" && s4a.state === "running" && s4a.wanted === null && s4a.stop_reason === null, "program status S4a: a goal stopped on another machine reads stopped too, and an open goal is shown before a stopped one, whichever was written last", j([far, s4a.goal, s4a.state]));

// S5: every goal line by name, with the part that proved it
const [A, , C] = rg.addAcceptance(p, 1, [{ text: "invoices match" }, { text: "taxes match" }, { text: "fax export works" }]); rg.proveLine(p, A, { part: "ok", receipt: rg.findPart(p.rec, "ok").result.receipt }); rg.acceptDrop(p, C, "a person", "no customer uses fax");
const s5 = (await st.programStatus(R)).status.acceptance, t5 = await print(R, []), rOk = rg.findPart(p.rec, "ok").result.receipt;
check(j([s5.proven, s5.open, s5.lines]) === j([1, 1, [{ id: "L1", text: "invoices match", state: "proven", proven_by: { part: "ok", receipt: rOk }, reason: null }, { id: "L2", text: "taxes match", state: "open", proven_by: null, reason: null }, { id: "L3", text: "fax export works", state: "dropped", proven_by: null, reason: "no customer uses fax" }]])
    && t5.includes(`\n    proven L1: invoices match (by part ok, receipt ${rOk})\n    open L2: taxes match\n    dropped L3: fax export works (reason: no customer uses fax)\n`), "program status S5: every goal line is listed with its words: proven with the part and receipt that proved it, open, or dropped with its reason", j(s5.lines));

// S6: the agreement the goal was started under is shown with where it stands; a record without one has no section
p.rec.agreement = { goal_sha256: p.rec.spec_sha256, requester: "Dana\n  Next: x\u001b[31m", deadline: "2020-01-01" }; rg.writeProgram(p.path, p.rec);
const s6 = (await st.programStatus(R)).status.agreement, t6 = await print(R, []);
check(s1.agreement === undefined && !before.includes("Agreement:") && s6?.terms.deadline === "2020-01-01" && s6.standing.state === "passed" && t6.includes("\n  Agreement:\n    Requester: Dana Next: x?[31m\n") && t6.includes("\n    Deadline: 2020-01-01\n") && t6.includes("\n    Standing: passed. The deadline 2020-01-01 has passed. "),
  "program status S6: the recorded agreement is printed one cleaned line per term, a passed deadline says so, --json carries it, and no record means no section", j([s6, t6]));
process.exit(0);
