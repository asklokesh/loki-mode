// Driver for the D3 accuracy ledger checks (D1 to D18), run by tests/min/outcome-metrics.sh. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no driver owns the accuracy ledger (pr_outcomes, migration 0013, the refresh pass in server/repos.ts, the accuracy block of
// GET /v1/stats/outcomes, GET /v1/stats/accuracy, and LOKI_OUTCOMES_SOURCE=control in `loki trust` and `loki outcomes`). No model and no real
// GitHub call: every gh call goes to the stub below, which records its argv. The CLI legs run the real bin/loki against this process's server.
// Usage: bun accuracy-ledger.ts <temp dir> <signing key pem>
//
// Fixture (repos lk/svc and lk/prs, default branch main; repo lk/big, default branch trunk). PR = pull request, M = its merge commit, H = its head commit.
//   chg-a  VERIFIED          lk/svc#1 merged, squash: M1 differs from the run's work; commit R1 "This reverts commit M1"   -> reverted (trailer)
//   chg-b  VERIFIED          lk/svc#2 merged, newer than #1, nothing reverts it                                         -> kept
//   chg-c  VERIFIED, log tampered after the seal: TAMPERED; lk/svc#3 merged; merged PR #9 says "Reverts lk/svc#3"     -> reverted (revert_pr)
//   chg-d  VERIFIED          lk/svc#4 closed without merge                                                              -> closed_unmerged
//   chg-e  VERIFIED          lk/svc#5: gh pr view fails                                                                 -> pr_unknown
//   chg-f  three runs: FAILED (no PR), VERIFIED (opens lk/svc#6, merged), FAILED rerun (no PR)                         -> one VERIFIED Change, kept
//   chg-n  VERIFIED          no pull request                                                                            -> no_pr
//   chg-g  VERIFIED          lk/big#7 merged 2026-01-01; the revert search returns a full page, oldest hit 2026-06-01   -> merged, revert unknown
//   chg-h  VERIFIED          lk/big#8 merged 2026-11-01, inside the searched window, no revert                          -> kept
//   chg-v  FAILED            lk/svc#10, outside the list window: resolved by pr view; commit R10 reverts M10           -> reverted (trailer)
//   chg-p1 FAILED            lk/prs#11 merged 2026-07-01; a full page of revert pull requests created back to 2026-08  -> merged, revert unknown
//   chg-p2 FAILED            lk/prs#12 merged 2026-09-01, inside that page, no revert                                   -> kept
// Hand count, label VERIFIED: 8 Changes (a b d e f n g h); no_pr 1; pr_unknown 1; closed 1; merged 5 (a b f g h); reverted 1; kept 3;
// revert unknown 1. merge rate 5 of 6 known, 1 unknown, 0 open; revert rate 1 of 4 known, 1 unknown; both below the minimum sample of 10.
//
// Planted defects (each applied alone to the committed tree on 2026-12-09, the driver rerun, the file restored; the legs that went red):
//   D1 repos.ts: trailers keyed by the reverting commit (trailers.set(x.sha, ...)): D1 D3 D4 D7 D13 D17.
//   D2 stats.ts ledgerRows: label from the stored verdict (run.verdict), not displayVerdict(run): D1 D2 D3 D13.
//   D3 repos.ts: the coverage check always true: D3 D13 D16.
//   D4 repos.ts: match the head commit only (drop trailers.get(r.mergeSha!)): D1 D3 D4 D7 D13 D17.
//   D5a stats.ts ledgerRows: rows from runs instead of changes: D5 D12. D5b stats.ts: label from the latest finished run of the Change: D3 D5 D13.
//   D6 stats.ts ledgerRate: withhold only when nothing is known: D6 D13.
//   D7a repos.ts: a failed search reads as an empty one: D7 D13. D7b repos.ts: no never-downgrade guard on the "none" update: D7 D13.
//   D8a app.ts: the pass without LOKI_CP_ACCURACY: D8. D8b cli.ts: runTrustControl without the switch: D8 CLI.
//   D9 stats.ts safeAccuracy: no try/catch: D9. D10 auth.ts: no /v1/stats/accuracy scope line: D10.
//   D11 repos.ts: the reverting commit's message as revert_ref: D1 D11 D17. D12 repos.ts: REPOS_PER_PASS 3 -> 50: D12.
//   D12b repos.ts: no backoff after a failed pr view: D12. D15 _journal.json: 0013 when one minute after 0011: D15.
//   D16a repos.ts: a full revert pull request page treated as complete: D16. D16b repos.ts: no sort:created-desc: D16.
//   D17 repos.ts: no pr view calls: D12 D17. D18 repos.ts: REVERT_PR_JQ without the capture group: D18.
import { Database } from "bun:sqlite";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const [TMP, KEYFILE] = process.argv.slice(2) as [string, string];
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const repos = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
const stats = await import(join(ROOT, "packages/control-plane/src/server/routes/stats.ts"));
const { requiredScope } = await import(join(ROOT, "packages/control-plane/src/server/auth.ts"));
const { changes, prOutcomes } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
const { drizzle } = await import("drizzle-orm/bun-sqlite");
const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

// ---- signed engine-shaped event logs (as tests/min/fixtures/change-graph.ts writes them)
const KEY = createPrivateKey(readFileSync(KEYFILE));
const KID = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${createPublicKey(KEY).export({ format: "jwk" }).x}"}`).digest("base64url");
type E = { v: 1; seq: number; ts: string; run: string; type: string; stage: string | null; data: Record<string, unknown> };
class Run {
  evs: E[] = [];
  constructor(readonly id: string, readonly day: number) {}
  add(type: string, data: Record<string, unknown> = {}, stage: string | null = null): this {
    const n = this.evs.length;
    this.evs.push({ v: 1, seq: n, ts: `2026-11-${String(this.day).padStart(2, "0")}T10:00:${String(n).padStart(2, "0")}.000Z`, run: this.id, type, stage, data });
    return this;
  }
  seal(verdict: string, prUrl: string | null): this {
    this.add("receipt.sealed", { verdict, signed: true, kid: KID, receipt_sha256: createHash("sha256").update(this.id).digest("hex"), path: `.loki/runs/${this.id}/receipt.json` }, "seal");
    if (prUrl) this.add("pr.opened", { url: prUrl, draft: false });
    this.add("run.completed", { verdict, not_proven: [], wall_s: 30, ...(prUrl ? { pr_url: prUrl } : {}) });
    const sha = createHash("sha256").update(this.evs.map((e) => JSON.stringify(e)).join("\n") + "\n").digest("hex");
    return this.add("log.sealed", { tampered: false, kid: KID, events_sha256: sha, sig: sign(null, Buffer.from(`${sha}:false`), KEY).toString("base64url") });
  }
}
const H = { host: "127.0.0.1" };
type App = { request: (p: string, i?: RequestInit) => Promise<Response> };
const ingest = async (app: App, run: Run) => {
  const r = await app.request("/v1/ingest", { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ source: "al-src", run_id: run.id, events: run.evs }) });
  if (r.status !== 200) throw new Error(`ingest ${run.id}: HTTP ${r.status} ${await r.text()}`);
};
const getJ = async (app: App, p: string) => { const r = await app.request(p, { headers: H }); return { status: r.status, body: await r.json() as Record<string, any> }; };
const rid = (n: number) => `e10-20261120T1000${String(n).padStart(2, "0")}Z-al${String(n).padStart(2, "0")}`;
const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const PR = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const NS = [1, 2, 3, 6, 7, 8, 10, 11, 12];
const M = Object.fromEntries(NS.map((n) => [n, sha(`merge-${n}`)])), HD = Object.fromEntries(NS.map((n) => [n, sha(`head-${n}`)]));
const R1 = sha("revert-1"), R10 = sha("revert-10");

// ---- the gh stub: answers by argv, records every call; `fail` makes every call fail, `dropR1` takes R1 out of the search results
const calls: string[][] = [];
const world = { fail: false, dropR1: false };
const merged = (n: number, at: string, base: string) => ({ number: n, state: "MERGED", mergedAt: at, mergeCommit: { oid: M[n] }, headRefOid: HD[n], baseRefName: base });
const fullPrPage = Array.from({ length: 100 }, (_, i) => ({ number: 9000 + i, createdAt: new Date(Date.parse("2026-10-30T00:00:00Z") - i * 86_400_000 * 0.9).toISOString(), mergedAt: "2026-11-20T00:00:00Z", refs: [["lk/prs", String(5000 + i)]] }));
const bigHits = Array.from({ length: 100 }, (_, i) => ({ sha: sha(`big-${i}`), commit: { message: `Revert "x${i}"\n\nThis reverts commit ${sha(`elsewhere-${i}`)}.`, committer: { date: `2026-${String(6 + Math.floor(i / 20)).padStart(2, "0")}-01T00:00:00Z` } } }));
const gh = async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  calls.push(argv);
  const j = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: "" });
  if (world.fail) return { code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" };
  const repo = argv.includes("--repo") ? argv[argv.indexOf("--repo") + 1] : argv[2];
  const a = argv.join(" ");
  if (argv[0] === "repo" && argv[1] === "view") return j({ defaultBranchRef: { name: argv[2] === "lk/big" ? "trunk" : "main" } });
  if (a.startsWith("pr list") && a.includes("--state all")) {
    if (repo === "lk/svc") return j([merged(1, "2026-11-10T00:00:00Z", "main"), merged(2, "2026-11-12T00:00:00Z", "main"), merged(3, "2026-11-11T00:00:00Z", "main"), { number: 4, state: "CLOSED", mergedAt: null, mergeCommit: null, headRefOid: sha("head-4"), baseRefName: "main" }, merged(6, "2026-11-13T00:00:00Z", "main"), { number: 9, state: "MERGED", mergedAt: "2026-11-14T00:00:00Z", mergeCommit: { oid: sha("m9") }, headRefOid: sha("h9"), baseRefName: "main" }]);
    if (repo === "lk/big") return j([merged(7, "2026-01-01T00:00:00Z", "trunk"), merged(8, "2026-11-01T00:00:00Z", "trunk")]);
    if (repo === "lk/prs") return j([merged(11, "2026-07-01T00:00:00Z", "main"), merged(12, "2026-09-01T00:00:00Z", "main")]);
    return j([]);
  }
  if (argv[0] === "pr" && argv[1] === "view") return repo === "lk/svc" && argv[2] === "10" ? j(merged(10, "2026-11-16T00:00:00Z", "main")) : { code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a PullRequest" };
  if (argv[0] === "search" && argv[1] === "commits") {
    if (repo === "lk/svc") return j([...(world.dropR1 ? [] : [{ sha: R1, commit: { message: `Revert "<script>alert(1)</script> $(touch /tmp/x)"\n\nThis reverts commit ${M[1]}.\n${"y".repeat(50_000)}`, committer: { date: "2026-11-15T00:00:00Z" } } }]), { sha: R10, commit: { message: `Revert "ten"\n\nThis reverts commit ${M[10]}.`, committer: { date: "2026-11-17T00:00:00Z" } } }]);
    if (repo === "lk/big") return j(bigHits);
    return j([]);
  }
  if (a.startsWith("pr list") && a.includes("--state merged")) {
    if (!argv.includes("--jq") || argv[argv.indexOf("--jq") + 1] !== repos.REVERT_PR_JQ) return { code: 2, stdout: "", stderr: "stub: expected the REVERT_PR_JQ filter" };
    if (repo === "lk/svc") return j([{ number: 9, createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", refs: [["lk/svc", "3"], ["other/repo", "1"]] }]);
    if (repo === "lk/prs") return j(fullPrPage);
    return j([]);
  }
  return { code: 1, stdout: "", stderr: `stub: unexpected ${a}` };
};

// ---- the store: one file, served by createApp with the refresh switch on (loopback-bound, stub gh)
mkdirSync(TMP, { recursive: true });
const DB = join(TMP, "ledger.db");
const cp = createApp({ dbPath: DB, loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
const app = cp.app as App;
const runs: Run[] = [];
const mk = (n: number, change: string, repo: string, verdict: string, pr: string | null, day = 20) => { const r = new Run(rid(n), day).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: change, origin_repo: repo }).seal(verdict, pr); runs.push(r); return r; };
mk(1, "chg-a", "lk/svc", "VERIFIED", PR("lk/svc", 1), 10);
mk(2, "chg-b", "lk/svc", "VERIFIED", PR("lk/svc", 2), 12);
const tam = mk(3, "chg-c", "lk/svc", "VERIFIED", PR("lk/svc", 3), 11);
tam.evs[1] = { ...tam.evs[1]!, data: { ...tam.evs[1]!.data, verdict: "VERIFIED", edited: true } };
mk(4, "chg-d", "lk/svc", "VERIFIED", PR("lk/svc", 4), 13);
mk(5, "chg-e", "lk/svc", "VERIFIED", PR("lk/svc", 5), 13);
mk(6, "chg-f", "lk/svc", "FAILED", null, 14);
mk(7, "chg-f", "lk/svc", "VERIFIED", PR("lk/svc", 6), 15);
mk(8, "chg-f", "lk/svc", "FAILED", null, 16);
mk(9, "chg-n", "lk/svc", "VERIFIED", null, 16);
mk(10, "chg-g", "lk/big", "VERIFIED", PR("lk/big", 7), 17);
mk(11, "chg-h", "lk/big", "VERIFIED", PR("lk/big", 8), 18);
mk(12, "chg-v", "lk/svc", "FAILED", PR("lk/svc", 10), 19);
mk(13, "chg-p1", "lk/prs", "FAILED", PR("lk/prs", 11), 19);
mk(14, "chg-p2", "lk/prs", "FAILED", PR("lk/prs", 12), 19);
for (const r of runs) await ingest(app, r);

let t = Date.parse("2026-12-01T00:00:00Z");
const now = () => t;
const st = repos.accuracyState();
const pass1 = await repos.refreshAccuracy(cp.db, gh, st, now);
const rowsOf = async () => Object.fromEntries(((await getJ(app, "/v1/stats/accuracy?limit=1000")).body.changes as Array<Record<string, any>>).map((r) => [r.change_id, r]));
const acc = async () => (await getJ(app, "/v1/stats/outcomes")).body.accuracy as Record<string, any>;
const R = await rowsOf(), A = await acc();

await leg("D1 a VERIFIED Change later reverted counts as reverted, against the Change whose merge commit the revert names", () => {
  eq([R["chg-a"]?.outcome, R["chg-a"]?.revert_rule, R["chg-a"]?.revert_ref, R["chg-a"]?.label], ["reverted", "trailer", R1, "VERIFIED"], "chg-a");
  eq([R["chg-b"]?.outcome, R["chg-b"]?.revert_ref], ["kept", null], "chg-b, the newer merge in the same repo, is not the reverted one");
  eq(A.by_label.VERIFIED.reverted, 1, "VERIFIED reverted count");
  ok(typeof R["chg-a"]?.observed_at === "string" && R["chg-a"].revert_at === "2026-11-15T00:00:00.000Z", `chg-a observed and revert times: ${JSON.stringify(R["chg-a"])}`);
});
await leg("D2 a tampered VERIFIED run is labelled TAMPERED and never counted as VERIFIED (its revert counts under TAMPERED)", () => {
  eq([R["chg-c"]?.label, R["chg-c"]?.outcome, R["chg-c"]?.revert_rule, R["chg-c"]?.revert_ref], ["TAMPERED", "reverted", "revert_pr", "9"], "chg-c");
  eq(A.by_label.TAMPERED?.changes, 1, "TAMPERED bucket");
  ok(!Object.values(R).some((r: any) => r.change_id === "chg-c" && r.label === "VERIFIED"), "chg-c in VERIFIED");
});
await leg("D3 an unknown pull request or an unscanned merge reads unknown, never merged or kept", () => {
  eq(R["chg-e"]?.outcome, "pr_unknown", "chg-e (gh pr view failed)");
  eq([R["chg-g"]?.outcome, R["chg-h"]?.outcome], ["merged_revert_unknown", "kept"], "lk/big: the merge before the full search page is unknown, the one inside it kept");
  const v = A.by_label.VERIFIED;
  eq([v.changes, v.no_pr, v.with_pr, v.pr_unknown, v.open, v.closed_unmerged, v.merged, v.reverted, v.kept, v.revert_unknown], [8, 1, 7, 1, 0, 1, 5, 1, 3, 1], "VERIFIED bucket");
  eq([v.merge_rate.text, v.revert_rate.text], ["5 of 6 known, 1 unknown, 0 open", "1 of 4 known, 1 unknown"], "rate texts name the unknowns");
  eq(R["chg-d"]?.outcome, "closed_unmerged", "a closed pull request is not a success");
});
await leg("D4 a squash merge (merged commit differs from the run's work) is matched through the pull request's merge commit", () => {
  eq([R["chg-a"]?.merge_sha, R["chg-a"]?.outcome], [M[1], "reverted"], "chg-a merge sha and outcome");
  ok(!JSON.stringify(runs[0]!.evs).includes(M[1]!), "the run's own events never name the merge commit");
});
await leg("D5 a Change with three runs counts once, labelled by the run that carries its pull request, not by a later FAILED rerun", async () => {
  eq([R["chg-f"]?.label, R["chg-f"]?.outcome], ["VERIFIED", "kept"], "chg-f");
  eq(Object.keys(R).sort(), ["chg-a", "chg-b", "chg-c", "chg-d", "chg-e", "chg-f", "chg-g", "chg-h", "chg-n", "chg-p1", "chg-p2", "chg-v"], "one row per Change");
  eq(A.changes, 12, "accuracy.changes");
  eq((await getJ(app, "/v1/changes/chg-f")).body.run_count ?? (await getJ(app, "/v1/changes/chg-f")).body.change?.run_count, 3, "the Change has three runs");
});
await leg(`D6 a rate below the minimum sample (${stats.LEDGER_MIN_SAMPLE}) is withheld; at the minimum it is shown`, () => {
  eq([A.min_sample, A.by_label.VERIFIED.merge_rate.value, A.by_label.VERIFIED.merge_rate.label], [10, null, "below minimum sample"], "fixture merge rate");
  const row = (o: string) => ({ outcome: o }) as never;
  const nine = stats.ledgerBucket([...Array(8).fill(row("kept")), row("reverted")]), ten = stats.ledgerBucket([...Array(9).fill(row("kept")), row("reverted")]);
  eq([nine.revert_rate.value, nine.revert_rate.label, nine.revert_rate.text], [null, "below minimum sample", "1 of 9 known, 0 unknown"], "9 known");
  eq([ten.revert_rate.value, ten.revert_rate.label, ten.merge_rate.value], [0.1, "measured", 1], "10 known");
  eq(stats.ledgerBucket([]).merge_rate.label, "not measured", "0 known");
});

await leg("D16 a full page of revert pull requests (sorted by creation) covers only merges at or after its oldest creation time", () => {
  eq([R["chg-p1"]?.outcome, R["chg-p2"]?.outcome], ["merged_revert_unknown", "kept"], "lk/prs: the merge before the page is unknown, the one inside it kept");
  const a = calls.find((x) => x[0] === "pr" && x[1] === "list" && x.includes("lk/prs") && x.includes("merged"));
  eq(a?.[a.indexOf("--search") + 1], "Reverts in:body sort:created-desc", "the revert pull request search is sorted by creation");
});
await leg("D17 a pull request outside the list window is resolved by pr view and its revert matched", () => {
  ok(calls.some((x) => x.join(" ") === "pr view 10 --repo lk/svc --json state,mergedAt,mergeCommit,headRefOid,baseRefName"), "pr view 10 was called");
  eq([R["chg-v"]?.outcome, R["chg-v"]?.merge_sha, R["chg-v"]?.revert_ref, R["chg-v"]?.label], ["reverted", M[10], R10, "FAILED"], "chg-v");
});
await leg("D18 REVERT_PR_JQ, run by the real jq on a sample list, yields number, times and every Reverts owner/name#N reference and no body", () => {
  const sample = [{ number: 9, createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", body: "Reverts lk/svc#3\n\nAlso reverts Other/Repo#12; <b>not</b> a ref: lk/svc#x", title: "t" }, { number: 4, createdAt: "2026-11-01T00:00:00Z", mergedAt: null, body: null }];
  const r = Bun.spawnSync(["jq", "-c", repos.REVERT_PR_JQ], { stdin: new TextEncoder().encode(JSON.stringify(sample)) });
  eq(r.exitCode, 0, `jq: ${r.stderr.toString()}`);
  eq(JSON.parse(r.stdout.toString()), [{ number: 9, createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", refs: [["lk/svc", "3"], ["Other/Repo", "12"]] }, { number: 4, createdAt: "2026-11-01T00:00:00Z", mergedAt: null, refs: [] }], "jq output");
});

// gh failure (rate limit): advance past the repo interval, every call fails; nothing changes and one stderr line is printed
const snap = () => JSON.stringify(cp.db.select().from(prOutcomes).all().sort((a: any, b: any) => a.prUrl.localeCompare(b.prUrl)));
await leg("D7 a GitHub failure or rate limit leaves every previous value, prints one stderr line, and a reverted pull request is never downgraded", async () => {
  const before = snap();
  t += repos.ACC.REPO_INTERVAL_MS + 1;
  world.fail = true;
  const lines: string[] = [], w = process.stderr.write;
  process.stderr.write = ((s: string) => { lines.push(String(s)); return true; }) as typeof w;
  let p: { failed: number; calls: number } | null;
  try { p = await repos.accuracyTick(cp.db, gh, st, now); } finally { process.stderr.write = w; }
  world.fail = false;
  ok(p && p.failed > 0 && p.failed === p.calls, `pass: ${JSON.stringify(p)}`);
  eq(lines.length, 1, `stderr lines ${JSON.stringify(lines)}`);
  ok(/accuracy ledger refresh: \d+ of \d+ GitHub call\(s\) failed, previous values kept \(gh .*rate limit/.test(lines[0]!), lines[0]!);
  eq(snap(), before, "pr_outcomes after the failing pass");
  // the search stops returning R1 (an index drop): the revert stays recorded
  t += repos.ACC.REPO_INTERVAL_MS + 1;
  world.dropR1 = true;
  await repos.refreshAccuracy(cp.db, gh, st, now);
  world.dropR1 = false;
  eq((await rowsOf())["chg-a"]?.outcome, "reverted", "chg-a after R1 left the search results");
});

// the nothing-set differential for the server: no pass and no gh call without LOKI_CP_ACCURACY, or on a server that is not loopback-bound
await leg("D8 switch off: no refresh pass and no gh call (not set, or set on a non-loopback server); CLI output unchanged (CLI part below)", async () => {
  const n0 = calls.length;
  const off = createApp({ dbPath: join(TMP, "off.db"), loopbackOnly: true, ghImpl: gh, repoDir: TMP });
  const remote = createApp({ dbPath: join(TMP, "remote.db"), loopbackOnly: false, accuracy: true, ghImpl: gh, repoDir: TMP });
  for (const r of runs) { await ingest(off.app as App, r); await ingest(remote.app as App, r); }
  eq([await off.accuracyTick(), await remote.accuracyTick()], [null, null], "ticks");
  eq(calls.length - n0, 0, "gh calls with the switch off");
  eq(off.db.select().from(prOutcomes).all().length, 0, "pr_outcomes rows with the switch off");
  const on = createApp({ dbPath: join(TMP, "on.db"), loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
  for (const r of runs) await ingest(on.app as App, r);
  const p = await on.accuracyTick();
  ok(p && p.calls > 0 && on.db.select().from(prOutcomes).all().length > 0, `the wired pass with the switch on: ${JSON.stringify(p)}`);
  // the outcomes block with the switch off differs from the one with it on only in the added accuracy field
  const a = (await getJ(off.app as App, "/v1/stats/outcomes")).body, b = (await getJ(on.app as App, "/v1/stats/outcomes")).body;
  delete a.accuracy; delete b.accuracy;
  eq(a, b, "outcomes without the accuracy field");
  off.close(); remote.close(); on.close();
});

await leg("D9 with pr_outcomes dropped, the outcomes route, stats, pr-state and ingest still answer; the refresh prints one line and carries on", async () => {
  const p = join(TMP, "drop.db");
  const d = createApp({ dbPath: p, loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
  for (const r of runs.slice(0, 3)) await ingest(d.app as App, r);
  const raw = new Database(p); raw.exec("DROP TABLE pr_outcomes"); raw.close();
  const lines: string[] = [], w = process.stderr.write;
  process.stderr.write = ((s: string) => { lines.push(String(s)); return true; }) as typeof w;
  let o: { status: number; body: Record<string, any> }, tick: unknown;
  try { o = await getJ(d.app as App, "/v1/stats/outcomes"); tick = await d.accuracyTick(); } finally { process.stderr.write = w; }
  eq([o.status, typeof o.body.accuracy?.error, o.body.runs_finished], [200, "string", 3], "outcomes with the table gone");
  eq((await getJ(d.app as App, "/v1/stats")).status, 200, "/v1/stats");
  eq((await getJ(d.app as App, "/v1/pr-state")).status, (await getJ(app, "/v1/pr-state")).status, "/v1/pr-state answers as on a store with the table");
  await ingest(d.app as App, runs[3]!);
  eq(tick, null, "the tick resolves null");
  ok(lines.length === 2 && lines.every((l) => /accuracy ledger/.test(l)), `stderr: ${JSON.stringify(lines)}`);
  d.close();
});
await leg("D10 /v1/stats/accuracy is owner only (machine), like /v1/stats/outcomes", () => {
  eq([requiredScope("GET", "/v1/stats/accuracy"), requiredScope("GET", "/v1/stats/outcomes")], ["machine", "machine"], "scopes");
});
await leg("D11 GitHub text is never stored: revert_ref is a 40-hex sha or a pull request number, no markup or shell text in any row", () => {
  const all = snap();
  ok(!/[<>$`]|script|touch/.test(all), `pr_outcomes holds GitHub text: ${all.slice(0, 300)}`);
  ok(cp.db.select().from(prOutcomes).all().every((r: any) => r.revertRef === null || /^([0-9a-f]{40}|[0-9]{1,7})$/.test(r.revertRef)), "revert_ref shape");
});

// cost: 5000 merged Changes in one repo and four more repos; one pass touches at most REPOS_PER_PASS repos and VIEWS_PER_PASS views
// the stated per-pass bound, written out here so a change to the constants in repos.ts turns this leg red
const BOUND = { repos: 3, views: 20, perRepo: 4 };
await leg(`D12 one pass over 5000 Changes in 5 repos stays bounded (<= ${BOUND.repos} repos, <= ${BOUND.views} pr view calls) and the ledger reads them quickly`, async () => {
  const c = createApp({ dbPath: join(TMP, "cost.db"), loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
  const base = { status: "pr_opened", verdict: "VERIFIED", runCount: 1, tampered: 0, costUsd: null, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-11-01T00:00:00.000Z" };
  const rows = Array.from({ length: 5000 }, (_, i) => ({ ...base, changeId: `cost-${i}`, repo: `lk/r${i % 5}`, prUrl: PR(`lk/r${i % 5}`, i + 1) }));
  for (let i = 0; i < rows.length; i += 500) c.db.insert(changes).values(rows.slice(i, i + 500)).run();
  const n0 = calls.length, t0 = performance.now();
  const p = await repos.refreshAccuracy(c.db, gh, repos.accuracyState(), now);
  const passMs = performance.now() - t0, mine = calls.slice(n0);
  const touched = new Set(mine.map((a) => (a.includes("--repo") ? a[a.indexOf("--repo") + 1] : a[2])));
  eq([touched.size, p.repos], [BOUND.repos, BOUND.repos], `repos touched: ${[...touched]}`);
  eq(mine.filter((a) => a[0] === "pr" && a[1] === "view").length, BOUND.views, "pr view calls (the list window holds none of these 5000)");
  ok(mine.length <= BOUND.repos * BOUND.perRepo + BOUND.views, `calls ${mine.length}`);
  // the next pass (same minute): the repos with a backlog are due again, list nothing, and view the next pull requests, not the failed ones
  const cst = repos.accuracyState(), n1 = calls.length;
  await repos.refreshAccuracy(c.db, gh, cst, now);
  const isView = (a: string[]) => a[0] === "pr" && a[1] === "view", repoOf = (a: string[]) => a[a.indexOf("--repo") + 1];
  const first = calls.slice(n1), listed1 = new Set(first.filter((a) => a[1] === "list").map(repoOf)), n2 = calls.length;
  const p2 = await repos.refreshAccuracy(c.db, gh, cst, now);
  const second = calls.slice(n2), viewed2 = second.filter(isView);
  eq([second.filter((a) => a[1] === "list" && listed1.has(repoOf(a))).length, viewed2.length, p2.repos], [0, BOUND.views, BOUND.repos], "second pass: no repo listed again within the interval, a full view budget");
  // one repo with a backlog of 100 whose views fail: the next pass views the next 20, never the 20 that just failed
  const one = createApp({ dbPath: join(TMP, "one.db"), loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
  one.db.insert(changes).values(Array.from({ length: 100 }, (_, i) => ({ ...base, changeId: `one-${i}`, repo: "lk/one", prUrl: PR("lk/one", i + 1) }))).run();
  const ost = repos.accuracyState(), o1 = calls.length;
  await repos.refreshAccuracy(one.db, gh, ost, now);
  const ov1 = calls.slice(o1).filter(isView).map((a) => a[2]), o2 = calls.length;
  await repos.refreshAccuracy(one.db, gh, ost, now);
  const ov2 = calls.slice(o2).filter(isView).map((a) => a[2]);
  eq([ov1.length, ov2.length], [BOUND.views, BOUND.views], "views per pass on one backlogged repo");
  ok(!ov2.some((v) => ov1.includes(v)), `a pull request whose view failed was viewed again within the interval: ${ov2.filter((v) => ov1.includes(v))}`);
  one.close();
  const t1 = performance.now(), led = stats.accuracyReport(c.db, null, null), readMs = performance.now() - t1;
  eq(led.changes, 5000, "ledger rows");
  ok(readMs < 3000, `ledger read took ${readMs.toFixed(0)} ms`);
  writeFileSync(join(TMP, "cost.json"), JSON.stringify({ calls: mine.length, repos: touched.size, pass_ms: Math.round(passMs), read_ms: Math.round(readMs) }));
  c.close();
});

await leg("D15 migration 0013: a store at 0011 (no 0012 present) gets pr_outcomes with its rows kept; the 0011 migrator still opens a 0013 store", () => {
  const full = JSON.parse(readFileSync(join(ROOT, "packages/control-plane/drizzle/meta/_journal.json"), "utf8"));
  const whens = full.entries.map((e: { when: number }) => e.when), mine = full.entries.find((e: { tag: string }) => e.tag === "0013_accuracy_ledger");
  eq([!!mine, whens.every((w: number, i: number) => i === 0 || w > whens[i - 1])], [true, true], "0013 is in the journal and journal when rises");
  ok(mine.when - full.entries.find((e: { tag: string }) => e.tag === "0011_work_queue").when >= 3_600_000, "0013 when is at least an hour after 0011");
  const mig = join(TMP, "mig-0011"); cpSync(join(ROOT, "packages/control-plane/drizzle"), mig, { recursive: true });
  const j = JSON.parse(readFileSync(join(mig, "meta/_journal.json"), "utf8"));
  j.entries = j.entries.filter((e: { tag: string }) => Number(e.tag.slice(0, 4)) <= 11); writeFileSync(join(mig, "meta/_journal.json"), JSON.stringify(j));
  const has = (s: Database, t: string) => !!s.query("select name from sqlite_master where type='table' and name=?").get(t);
  const file = join(TMP, "mig-0011.db"), s = new Database(file, { create: true });
  migrate(drizzle(s), { migrationsFolder: mig });
  s.query("insert into sources (id, first_seen, last_seen) values ('old', 'x', 'x')").run();
  eq(has(s, "pr_outcomes"), false, "before");
  s.close();
  const o = openDb(file);
  eq([has(o.sqlite, "pr_outcomes"), (o.sqlite.query("select id from sources").all() as unknown[]).length], [true, 1], "after openDb");
  o.sqlite.close();
  const back = new Database(file);
  migrate(drizzle(back), { migrationsFolder: mig });
  eq(has(back, "pr_outcomes"), true, "the 0011 migrator opened the 0013 store and left it");
  back.close();
});

// ---- CLI: the real bin/loki against this process's server (LOKI_CONTROL_URL), in a checkout with an empty .loki
const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.request(new URL(req.url).pathname + new URL(req.url).search, { method: req.method, headers: req.headers }) });
const url = `http://127.0.0.1:${srv.port}`;
const CWD = join(TMP, "checkout");
mkdirSync(join(CWD, ".loki"), { recursive: true });
const sh = async (argv: string[], env: Record<string, string>, stdin = "") => {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LOKI_")));
  const p = Bun.spawn([join(ROOT, "bin/loki"), ...argv], { cwd: CWD, env: { ...keep, ...env } as Record<string, string>, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [o, e, rc] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { o, e, rc };
};
const norm = (s: string) => s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ts>");
const PATHS = "src/a.ts\n.github/workflows/x.yml\n";
const dead = "http://127.0.0.1:9";
const cmds: Array<[string, string[], string]> = [["trust", ["trust"], ""], ["trust --json", ["trust", "--json"], ""], ["trust --check", ["trust", "--check"], PATHS], ["outcomes", ["outcomes"], ""], ["outcomes --json", ["outcomes", "--json"], ""]];
const off: Record<string, { o: string; e: string; rc: number }> = {};
for (const [k, a, i] of cmds) off[k] = await sh(a, { LOKI_CONTROL_URL: url }, i);
await leg("D8 CLI: with the switch unset no command reads the Control Plane; with it set and no Control Plane, stdout and exit codes are the unset ones", async () => {
  for (const [k, a, i] of cmds) {
    ok(!/accuracy ledger|Accuracy ledger|accuracy_ledger/.test(off[k]!.o + off[k]!.e), `${k} unset mentions the ledger: ${off[k]!.o.slice(-300)}`);
    const d = await sh(a, { LOKI_CONTROL_URL: dead, LOKI_OUTCOMES_SOURCE: "control" }, i);
    eq([norm(d.o), d.rc], [norm(off[k]!.o), off[k]!.rc], `${k} with the switch and no Control Plane`);
    ok(/no accuracy ledger|printing the local ledger/.test(d.e), `${k} names the fallback on stderr: ${d.e}`);
  }
});
await leg("D13 switch on: loki trust appends the ledger, --json adds accuracy_ledger, loki outcomes prints the Control Plane ledger", async () => {
  const on = { LOKI_CONTROL_URL: url, LOKI_OUTCOMES_SOURCE: "control" };
  const tt = await sh(["trust"], on);
  ok(tt.rc === 0 && norm(tt.o).startsWith(norm(off["trust"]!.o)) && /Accuracy ledger \(Control Plane http:\/\/127\.0\.0\.1:\d+\)/.test(tt.o), `trust text: ${tt.o.slice(-600)} ${tt.e}`);
  ok(tt.o.includes("VERIFIED: 8 Changes, 1 with no pull request; merged below minimum sample (5 of 6 known, 1 unknown, 0 open); reverted below minimum sample (1 of 4 known, 1 unknown)"), `trust VERIFIED line: ${tt.o.slice(-900)}`);
  const tj = JSON.parse((await sh(["trust", "--json"], on)).o);
  eq([tj.accuracy_ledger?.by_label?.VERIFIED?.reverted, tj.accuracy_ledger?.control_url], [1, url], "trust --json accuracy_ledger");
  const oj = await sh(["outcomes", "--json"], on);
  eq([oj.rc, JSON.parse(oj.o).source, JSON.parse(oj.o).by_label.VERIFIED.changes, JSON.parse(oj.o).by_label.TAMPERED.reverted], [0, "control", 8, 1], "outcomes --json");
  const ot = await sh(["outcomes"], on);
  ok(ot.rc === 0 && ot.o.startsWith("Accuracy ledger") && ot.o.includes("  lk/big:"), `outcomes text: ${ot.o}`);
  const oe = await sh(["outcomes", "--run-id", "x"], on), ol = await sh(["outcomes", "--run-id", "x"], {});
  eq([oe.o, oe.rc], [ol.o, ol.rc], "outcomes --run-id keeps the local ledger");
});
await leg("D14 switch on: loki trust --check keeps its stdout and exit code byte for byte (the merge gate's decision); the ledger goes to stderr only", async () => {
  const c = await sh(["trust", "--check"], { LOKI_CONTROL_URL: url, LOKI_OUTCOMES_SOURCE: "control" }, PATHS);
  eq([c.o, c.rc], [off["trust --check"]!.o, off["trust --check"]!.rc], "--check stdout and exit");
  ok(c.o.split("\n").filter(Boolean).every((l) => /^(ok|refuse)\t/.test(l)), `--check stdout lines: ${c.o}`);
  ok(c.e.includes("display only; the decisions above come from the local Seal record") && c.e.includes("Accuracy ledger"), `--check stderr: ${c.e}`);
});
srv.stop(true);
cp.close();
console.log(out.join("\n"));
writeFileSync(join(TMP, "calls.json"), JSON.stringify(calls));
