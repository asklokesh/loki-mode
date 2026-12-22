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
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const [TMP, KEYFILE] = process.argv.slice(2) as [string, string];
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const repos = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
const stats = await import(join(ROOT, "packages/control-plane/src/server/routes/stats.ts"));
const { requiredScope } = await import(join(ROOT, "packages/control-plane/src/server/auth.ts"));
const { changes, prOutcomes } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
const { eq: deq } = await import("drizzle-orm");
const { drizzle } = await import("drizzle-orm/bun-sqlite");
const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
// the exit status follows the legs: any FAIL exits 1. AL_SELFTEST_FAIL=1 runs one planted failing leg and nothing else, so the suite can prove it.
const finishOut = (): void => { console.log(out.join("\n")); process.exitCode = out.some((l) => l.startsWith("FAIL ")) ? 1 : 0; };
if (process.env.AL_SELFTEST_FAIL === "1") { await leg("selftest a planted failing leg", () => ok(false, "planted")); finishOut(); process.exit(); }

// ---- signed engine-shaped event logs (as tests/min/fixtures/change-graph.ts writes them)
const KEY = createPrivateKey(readFileSync(KEYFILE));
const KID = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${createPublicKey(KEY).export({ format: "jwk" }).x}"}`).digest("base64url");
type E = { v: 1; seq: number; ts: string; run: string; type: string; stage: string | null; data: Record<string, unknown> };
class Run {
  evs: E[] = [];
  // runs finish in December 2025, before every merge the stub reports, unless a month is given (a run that finished after a merge)
  constructor(readonly id: string, readonly day: number, readonly month = "2025-12") {}
  add(type: string, data: Record<string, unknown> = {}, stage: string | null = null): this {
    const n = this.evs.length;
    this.evs.push({ v: 1, seq: n, ts: `${this.month}-${String(this.day).padStart(2, "0")}T10:00:${String(n).padStart(2, "0")}.000Z`, run: this.id, type, stage, data });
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
const NS = [1, 2, 3, 6, 7, 8, 10, 11, 12, 21, 22, 23, 24, 25, 26, 27, 28, 29, 34, 36];
const M = Object.fromEntries(NS.map((n) => [n, sha(`merge-${n}`)])), HD = Object.fromEntries(NS.map((n) => [n, sha(`head-${n}`)]));
const R1 = sha("revert-1"), R10 = sha("revert-10");

// ---- the gh stub: answers by argv, records every call; `fail` makes every call fail, `dropR1` takes R1 out of the search results
const calls: string[][] = [];
const world = { fail: false, dropR1: false, r26: true, rvNow: "2026-12-01T00:00:00.000Z", onSearch: null as null | ((repo: string) => void) };
const inRepo = (repo: string, x: { sha: string; commit: unknown }) => ({ ...x, repository: { fullName: repo } });
const rpr = (number: number, state: string, createdAt: string, mergedAt: string | null, lines: string[]) => ({ number, state, createdAt, mergedAt, lines, refs: lines.flatMap((l) => [...l.matchAll(/[Rr]everts +([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#([0-9]+)/g)].map((m) => [m[1], m[2]])) });
const merged = (n: number, at: string, base: string) => ({ number: n, state: "MERGED", mergedAt: at, mergeCommit: { oid: M[n] }, headRefOid: HD[n], baseRefName: base });
const fullPrPage = Array.from({ length: 100 }, (_, i) => rpr(9000 + i, "MERGED", new Date(Date.parse("2026-10-30T00:00:00Z") - i * 86_400_000 * 0.9).toISOString(), "2026-11-20T00:00:00Z", [`Reverts lk/prs#${5000 + i}`]));
const bigHits = Array.from({ length: 100 }, (_, i) => inRepo("lk/big", { sha: sha(`big-${i}`), commit: { message: `Revert "x${i}"\n\nThis reverts commit ${sha(`elsewhere-${i}`)}.`, committer: { date: `2026-${String(6 + Math.floor(i / 20)).padStart(2, "0")}-01T00:00:00Z` } } }));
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
    if (repo === "lk/rev") return j([...[21, 22, 23, 24, 25, 26, 28, 29].map((n) => merged(n, `2026-10-${String(n - 20).padStart(2, "0")}T00:00:00Z`, "main")), merged(27, new Date(Date.parse(world.rvNow) - 60_000).toISOString(), "main"), merged(34, "2026-10-14T00:00:00Z", "main"), { number: 35, state: "OPEN", mergedAt: null, mergeCommit: null, headRefOid: sha("head-35"), baseRefName: "main" }, merged(36, "2026-10-16T00:00:00Z", "main")]);
    return j([]);
  }
  if (argv[0] === "pr" && argv[1] === "view") return repo === "lk/svc" && argv[2] === "10" ? j(merged(10, "2026-11-16T00:00:00Z", "main")) : { code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a PullRequest" };
  if (argv[0] === "search" && argv[1] === "commits") {
    world.onSearch?.(repo!);
    if (repo === "lk/svc") return j([...(world.dropR1 ? [] : [inRepo("lk/svc", { sha: R1, commit: { message: `Revert "<script>alert(1)</script> $(touch /tmp/x)"\n\nThis reverts commit ${M[1]}.\n${"y".repeat(50_000)}`, committer: { date: "2026-11-15T00:00:00Z" } } })]), inRepo("lk/svc", { sha: R10, commit: { message: `Revert "ten"\n\nThis reverts commit ${M[10]}.`, committer: { date: "2026-11-17T00:00:00Z" } } })]);
    if (repo === "lk/rev") return j([
      inRepo("lk/rev", { sha: sha("c-changelog"), commit: { message: `Changelog: we decided NOT to revert.\nNote: This reverts commit ${M[21]} was proposed\n  > This reverts commit ${M[21]}.`, committer: { date: "2026-10-20T00:00:00Z" } } }),
      inRepo("lk/rev", { sha: sha("c-before"), commit: { message: `This reverts commit ${M[22]}.`, committer: { date: "2025-12-01T00:00:00Z" } } }),
      inRepo("lk/rev", { sha: sha("c-head"), commit: { message: `This reverts commit ${HD[22]}.`, committer: { date: "2026-10-20T00:00:00Z" } } }),
      inRepo("other/repo", { sha: sha("c-other"), commit: { message: `This reverts commit ${M[25]}.`, committer: { date: "2026-10-20T00:00:00Z" } } }),
      ...(world.r26 ? [inRepo("lk/rev", { sha: sha("r26"), commit: { message: `Revert "x"\n\nThis reverts commit ${M[26]}.`, committer: { date: "2026-10-10T00:00:00Z" } } })] : []),
      inRepo("lk/rev", { sha: sha("r29"), commit: { message: `Revert "Merge pull request #29"\n\nThis reverts commit ${M[29]}, reversing\nchanges made to ${sha("p29")}.`, committer: { date: "2026-10-12T00:00:00Z" } } }),
    ]);
    if (repo === "lk/big") return j(bigHits);
    return j([]);
  }
  if (a.startsWith("pr list") && a.includes("--state merged")) {
    if (!argv.includes("--jq") || argv[argv.indexOf("--jq") + 1] !== repos.REVERT_PR_JQ) return { code: 2, stdout: "", stderr: "stub: expected the REVERT_PR_JQ filter" };
    if (repo === "lk/svc") return j([rpr(9, "MERGED", "2026-11-13T12:00:00Z", "2026-11-14T00:00:00Z", ["Reverts lk/svc#3"])]);
    if (repo === "lk/rev") return j([
      rpr(30, "MERGED", "2026-08-30T00:00:00Z", "2026-09-01T00:00:00Z", ["Reverts lk/rev#23"]),
      rpr(23, "MERGED", "2026-09-30T00:00:00Z", "2026-10-03T00:00:01Z", ["Reverts lk/rev#23"]),
      rpr(31, "OPEN", "2026-10-20T00:00:00Z", null, ["Reverts lk/rev#23"]),
      rpr(32, "MERGED", "2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z", ["Unreverts lk/rev#24", "> Reverts lk/rev#24 was proposed and rejected", "Preverts lk/rev#24"]),
      rpr(33, "CLOSED", "2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z", ["Reverts lk/rev#25"]),
    ]);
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
  eq([v.merge_rate.text, v.revert_rate.text], ["5 of 6 known, 1 unknown, 0 open, 1 with no pull request", `1 of 4 known, 1 unknown, 0 too recent; kept = no revert found within 14 days of merge as of ${A.refresh.last_checked_at}`], "rate texts name the unknowns");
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
  eq([nine.revert_rate.value, nine.revert_rate.label, nine.revert_rate.text], [null, "below minimum sample", "1 of 9 known, 0 unknown, 0 too recent; kept = no revert found within 14 days of merge as of (never checked)"], "9 known");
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
await leg("D18 REVERT_PR_JQ, run by the real jq on a sample list, yields number, state, times and the lines starting Reverts, and no body", () => {
  const sample = [{ number: 9, createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", body: "Reverts lk/svc#3\n\nAlso reverts Other/Repo#12; <b>not</b> a ref: lk/svc#x", title: "t" }, { number: 4, createdAt: "2026-11-01T00:00:00Z", mergedAt: null, body: null }];
  const r = Bun.spawnSync(["jq", "-c", repos.REVERT_PR_JQ], { stdin: new TextEncoder().encode(JSON.stringify(sample)) });
  eq(r.exitCode, 0, `jq: ${r.stderr.toString()}`);
  eq(JSON.parse(r.stdout.toString()), [{ number: 9, state: null, createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", lines: ["Reverts lk/svc#3"] }, { number: 4, state: null, createdAt: "2026-11-01T00:00:00Z", mergedAt: null, lines: [] }], "jq output");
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
  ok(/accuracy ledger refresh: \d+ of \d+ GitHub call\(s\) failed(, GitHub asked to slow down: no call for any repository for \d+ s)?, previous values kept \(gh [a-z]+ [a-z]+ exited 1\)\n$/.test(lines[0]!), lines[0]!);
  eq(snap(), before, "pr_outcomes after the failing pass");
  // the search stops returning R1 (an index drop): the revert stays recorded
  t += repos.ACC.REPO_INTERVAL_MS + 1;
  world.dropR1 = true;
  await repos.refreshAccuracy(cp.db, gh, st, now);
  world.dropR1 = false;
  eq((await rowsOf())["chg-a"]?.outcome, "reverted", "chg-a after R1 left the search results");
});

await leg("D7c a revert another process records while this pass runs is never overwritten by this pass's \"none\"", async () => {
  t += repos.ACC.REPO_INTERVAL_MS + 1;
  const b = PR("lk/svc", 2);
  world.onSearch = (repo) => { if (repo === "lk/svc") cp.db.update(prOutcomes).set({ revert: "reverted", revertRule: "revert_pr", revertRef: "77", revertAt: "2026-11-20T00:00:00.000Z" }).where(deq(prOutcomes.prUrl, b)).run(); };
  try { await repos.refreshAccuracy(cp.db, gh, st, now); } finally { world.onSearch = null; }
  const row = cp.db.select().from(prOutcomes).where(deq(prOutcomes.prUrl, b)).get();
  eq([row?.revert, row?.revertRef], ["reverted", "77"], "chg-b after the concurrent write");
  cp.db.update(prOutcomes).set({ revert: "none", revertRule: null, revertRef: null, revertAt: null }).where(deq(prOutcomes.prUrl, b)).run();
});

await leg("D-kill a gh that ignores TERM is killed at its timeout; a call that never returns ends the pass at its deadline with one line, and the next pass runs", async () => {
  ok(typeof repos.ghRunner === "function", "repos.ghRunner exists");
  const bin = join(TMP, "gh-ignores-term.sh");
  writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\nsleep 30\n", { mode: 0o755 });
  const t0 = performance.now();
  const r = await Promise.race([repos.ghRunner(bin, 300)(["pr", "list"]), Bun.sleep(6000).then(() => null)]);
  const ms = performance.now() - t0;
  ok(r !== null && r.code !== 0 && ms < 4000, `a TERM-ignoring gh ended after ${ms.toFixed(0)} ms: ${JSON.stringify(r)}`);
  const hangGh = async (argv: string[]) => (argv[0] === "search" ? new Promise<never>(() => {}) : gh(argv));
  const hs = repos.accuracyState(), lines: string[] = [], w = process.stderr.write;
  t += repos.ACC.REPO_INTERVAL_MS + 1;
  process.stderr.write = ((x: string) => { lines.push(String(x)); return true; }) as typeof w;
  let p: { failed: number } | null = null;
  const t1 = performance.now();
  try { p = await Promise.race([repos.accuracyTick(cp.db, hangGh, hs, now, { deadlineMs: 300 }), Bun.sleep(6000).then(() => null)]); } finally { process.stderr.write = w; }
  ok(p !== null && performance.now() - t1 < 4000, `the pass with a hung call returned: ${JSON.stringify(p)}`);
  eq([lines.length, /pass deadline reached/.test(lines[0] ?? "")], [1, true], `stderr ${JSON.stringify(lines)}`);
  eq(hs.inflight, false, "the next pass is not blocked");
});

await leg("E a rate limit backs off every repository: no call until the wait ends, the wait doubles to a one-hour cap, and a clean pass resets it", async () => {
  const es = repos.accuracyState();
  let limited = true, n = 0;
  const rl = async (argv: string[]) => { n++; return limited ? { code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded for user" } : gh(argv); };
  let T = Date.parse("2026-12-05T00:00:00Z");
  const at = () => T, pass = async () => { const n0 = n; await repos.refreshAccuracy(cp.db, rl, es, at); return n - n0; };
  const seq: number[] = [];
  seq.push(await pass());
  T += 30_000; seq.push(await pass());
  T += 31_000; seq.push(await pass());
  T += 60_000; seq.push(await pass());
  T += 61_000; seq.push(await pass());
  eq(seq, [1, 0, 1, 0, 1], "calls per pass: one, then none inside the 60 s wait, one, none inside the doubled 120 s wait, one");
  for (let i = 0; i < 8; i++) { T += 3_600_001; await pass(); }
  eq(es.rateMs, 3_600_000, "the wait stops at one hour");
  limited = false; T += 3_600_001;
  ok((await pass()) > 0 && es.rateMs === 0, `a clean pass resets the wait: ${es.rateMs}`);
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
await leg("D10 /v1/stats/accuracy is read with the scope of /v1/stats/outcomes (both of the caller's organisation, control-tenancy.ts), and corrected by the owner only", () => {
  eq([requiredScope("GET", "/v1/stats/accuracy"), requiredScope("GET", "/v1/stats/outcomes"), requiredScope("POST", "/v1/stats/accuracy/override")], ["runs:read", "runs:read", "machine"], "scopes");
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

// ---- review fixes (lead review of 6f1f9e258): their own store and clock, repo lk/rev, every Change VERIFIED
const rv = createApp({ dbPath: join(TMP, "review.db"), loopbackOnly: true, accuracy: true, ghImpl: gh, repoDir: TMP });
const rvApp = rv.app as App;
let tr = Date.parse(world.rvNow);
const rnow = () => tr, rst = repos.accuracyState();
const rvRuns: Run[] = [];
const rmk = (n: number, change: string, pr: string, verdict = "VERIFIED") => { const r = new Run(rid(n), 20).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: change, origin_repo: "lk/rev" }).seal(verdict, pr); rvRuns.push(r); return r; };
[[21, "rv-1"], [22, "rv-2"], [23, "rv-3"], [24, "rv-4"], [25, "rv-5"], [26, "rv-6"], [27, "rv-7"], [29, "rv-9"]].forEach(([n, c], i) => rmk(40 + i, c as string, PR("lk/rev", n as number)));
rmk(50, "rv-8a", "https://github.com/LK/Rev/pull/28/files");
rmk(51, "rv-8b", "https://github.com/lk/rev/pull/28?diff=split");
// rv-r: VERIFIED opens #34 (merged), then a FAILED run opens #35 (open). rv-s: VERIFIED opens #36 (merged), then a FAILED run carrying #36
// finishes after the merge (October 2026)
rvRuns.push(new Run(rid(52), 1).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: "rv-r", origin_repo: "lk/rev" }).seal("VERIFIED", PR("lk/rev", 34)));
rvRuns.push(new Run(rid(53), 2).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: "rv-r", origin_repo: "lk/rev" }).seal("FAILED", PR("lk/rev", 35)));
rvRuns.push(new Run(rid(54), 3).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: "rv-s", origin_repo: "lk/rev" }).seal("VERIFIED", PR("lk/rev", 36)));
rvRuns.push(new Run(rid(55), 20, "2026-10").add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: "rv-s", origin_repo: "lk/rev" }).seal("FAILED", PR("lk/rev", 36)));
for (const r of rvRuns) await ingest(rvApp, r);
const rvPass = async () => repos.refreshAccuracy(rv.db, gh, rst, rnow);
await rvPass();
const rvRows = () => Object.fromEntries(stats.ledgerRows(rv.db, null, null, tr).filter((r: any) => r.change_id !== "rv-r").map((r: any) => [r.change_id, r]));
const RV = rvRows(), RVA = stats.accuracyReport(rv.db, null, null, tr);
await leg("A a Change keeps a row for every pull request its runs opened, each labelled by the latest run carrying it that finished by its merge", () => {
  const rows = stats.ledgerRows(rv.db, null, null, tr).filter((r: any) => r.change_id === "rv-r" || r.change_id === "rv-s").map((r: any) => [r.change_id, r.pr_key, r.label, r.outcome]);
  eq(rows.sort(), [["rv-r", "lk/rev#34", "VERIFIED", "kept"], ["rv-r", "lk/rev#35", "FAILED", "open"], ["rv-s", "lk/rev#36", "VERIFIED", "kept"]], "rows");
  eq([RVA.by_label.FAILED?.changes, RVA.by_label.FAILED?.open], [1, 1], "the FAILED attempt is its own row");
});
await leg("B a pull request of another repository than the Change's is pr_other_repo, in no rate, even when it merged and was kept", async () => {
  const x = new Run(rid(56), 4).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: "rv-x", origin_repo: "lk/rev" }).seal("VERIFIED", "https://github.com/x/y/pull/1");
  await ingest(rvApp, x);
  rv.db.insert(prOutcomes).values({ prUrl: "https://github.com/x/y/pull/1", repo: "x/y", state: "merged", mergedAt: "2026-10-01T00:00:00.000Z", mergeSha: sha("xy1"), baseDefault: 1, revert: "none", revertCheckedAt: world.rvNow, checkedAt: world.rvNow }).run();
  const before = stats.accuracyReport(rv.db, null, null, tr).by_label.VERIFIED;
  const row = stats.ledgerRows(rv.db, null, null, tr).find((r: any) => r.change_id === "rv-x");
  eq([row?.outcome, before.pr_other_repo, before.kept], ["pr_other_repo", 1, RVA.by_label.VERIFIED.kept], "rv-x");
  rv.db.$client.exec("delete from pr_outcomes where pr_url = 'https://github.com/x/y/pull/1'");
  rv.db.$client.exec(`delete from runs where run_id = '${rid(56)}'`); rv.db.$client.exec("delete from changes where change_id = 'rv-x'");
});
await leg("R1 only git's own trailer line counts: a changelog or quoted line naming the merge commit is not a revert; git's merge form (\", reversing\") is", () => {
  eq(RV["rv-1"]?.outcome, "kept", "rv-1 (changelog and quoted lines)");
  eq([RV["rv-9"]?.outcome, RV["rv-9"]?.revert_ref], ["reverted", sha("r29")], "rv-9 (git revert -m 1 of a merge commit)");
});
await leg("R2 a revert counts only after the merge, from the merge commit only; a revert pull request must be merged, after the target, and not the target itself", () => {
  eq([RV["rv-2"]?.outcome, RV["rv-3"]?.outcome], ["kept", "kept"], "rv-2 (commit dated before the merge; a commit naming the head sha), rv-3 (revert PR merged before; self; open)");
});
await leg("R5 results outside the repository or in the wrong state are dropped (search commits repository.fullName, pr list state)", () => {
  eq(RV["rv-5"]?.outcome, "kept", "rv-5 (a commit of other/repo; a CLOSED revert pull request)");
});
await leg("R6 \"Reverts owner/name#N\" counts only as a whole line of its own (Unreverts, a quoted line, Preverts do not), matched again in TypeScript", () => {
  eq(RV["rv-4"]?.outcome, "kept", "rv-4");
  const sample = [{ number: 9, state: "MERGED", createdAt: "2026-11-13T12:00:00Z", mergedAt: "2026-11-14T00:00:00Z", body: "Reverts lk/svc#3\r\n\nUnreverts q/x#1\n> Reverts q/x#2 was proposed and rejected\nPreverts a/b#3", title: "t" }, { number: 4, state: "OPEN", createdAt: "2026-11-01T00:00:00Z", mergedAt: null, body: null }];
  const r = Bun.spawnSync(["jq", "-c", repos.REVERT_PR_JQ], { stdin: new TextEncoder().encode(JSON.stringify(sample)) });
  eq(r.exitCode, 0, `jq: ${r.stderr.toString()}`);
  const outj = JSON.parse(r.stdout.toString());
  eq(outj.map((x: any) => [x.number, x.state, x.lines]), [[9, "MERGED", ["Reverts lk/svc#3\r"]], [4, "OPEN", []]], "jq keeps only lines that start with Reverts, and no body");
  eq([repos.revertRefOf("Reverts lk/svc#3\r"), repos.revertRefOf("> Reverts q/x#2"), repos.revertRefOf("Unreverts q/x#1"), repos.revertRefOf("Reverts lk/svc#3 and more")], [["lk/svc", 3], null, null, null], "revertRefOf");
});
await leg("R7 one pull request under URL variants is one outcome: every Change on it is resolved, and it counts once in every rate", () => {
  eq([RV["rv-8a"]?.outcome, RV["rv-8b"]?.outcome, RV["rv-8a"]?.pr_key], ["kept", "kept", "lk/rev#28"], "rv-8a, rv-8b");
  eq(RV["rv-8a"]?.pr_changes, ["rv-8a", "rv-8b"], "the detail lists the Changes that share it");
  const v = RVA.by_label.VERIFIED;
  eq([v.changes, v.pull_requests, v.changes_sharing_a_pr, v.merged], [12, 11, 2, 11], "Changes 12, pull requests 11");
});
await leg("R4 a merge younger than the minimum age is \"too recent\", in no rate; kept means no revert found within N days of the merge", () => {
  eq([RV["rv-7"]?.outcome, RVA.min_age_days], ["merged_too_recent", 14], "rv-7 merged a minute before the scan");
  const v = RVA.by_label.VERIFIED;
  eq(v.too_recent, 1, "too_recent count");
  ok(v.revert_rate.text.includes(`no revert found within 14 days of merge as of ${RVA.refresh.last_checked_at}`), v.revert_rate.text);
  ok(RVA.definitions.revert_rate.includes("14 days"), RVA.definitions.revert_rate);
  // eight days on with no rescan, it is still not kept: the last scan saw it a minute old
  eq(stats.ledgerRows(rv.db, null, null, tr + 15 * 86_400_000).find((r: any) => r.change_id === "rv-7")?.outcome, "merged_revert_unknown", "rv-7 later, not rescanned");
});
await leg("R3 a revert that disappears from two consecutive complete scans is withdrawn (recorded with its time); one miss or a failed scan changes nothing", async () => {
  eq(RV["rv-6"]?.outcome, "reverted", "rv-6 first");
  world.r26 = false;
  tr += repos.ACC.REPO_INTERVAL_MS + 1; await rvPass();
  eq(rvRows()["rv-6"]?.outcome, "reverted", "after one clean scan");
  world.fail = true; tr += repos.ACC.REPO_INTERVAL_MS + 1; await rvPass(); world.fail = false;
  eq(rvRows()["rv-6"]?.outcome, "reverted", "after a failed scan");
  tr += repos.ACC.REPO_INTERVAL_MS + 1; await rvPass();
  const w = rvRows()["rv-6"];
  eq([w?.outcome, w?.withdrawn?.ref, w?.withdrawn?.rule, typeof w?.withdrawn?.at], ["kept", sha("r26"), "trailer", "string"], `withdrawn: ${JSON.stringify(w)}`);
  world.r26 = true;
});
await leg("R3b an owner override is recorded with who, when and why, shown as an override, audited, and never applied silently", async () => {
  const post = (body: unknown, h: Record<string, string> = {}) => rvApp.request("/v1/stats/accuracy/override", { method: "POST", headers: { ...H, "content-type": "application/json", ...h }, body: JSON.stringify(body) });
  eq((await post({ pr_url: PR("lk/rev", 26), outcome: "reverted", reason: "reverted by hand in a squash with another fix", by: "qa-lead" })).status, 200, "override");
  eq((await post({ pr_url: PR("lk/rev", 26), outcome: "maybe", reason: "x" })).status, 400, "bad outcome");
  eq((await post({ pr_url: "https://example.com/x/y/pull/1", outcome: "reverted", reason: "x" })).status, 400, "not a GitHub pull request");
  eq((await post({ pr_url: PR("lk/rev", 26), outcome: "reverted", reason: "x" }, { origin: "https://evil.example" })).status, 403, "cross-site origin");
  eq(requiredScope("POST", "/v1/stats/accuracy/override"), "machine", "owner only");
  const r = (await getJ(rvApp, "/v1/stats/accuracy?limit=1000")).body.changes.find((x: any) => x.change_id === "rv-6");
  eq([r?.outcome, r?.source, r?.override?.outcome, r?.override?.by, r?.override?.reason, typeof r?.override?.at], ["reverted", "override", "reverted", "owner (qa-lead)", "reverted by hand in a squash with another fix", "string"], `row ${JSON.stringify(r)}`);
  eq(stats.accuracyReport(rv.db, null, null, tr).by_label.VERIFIED.overridden, 1, "the block counts overrides");
  ok((rv.db.$client.query("select kind, target from actions where kind = 'accuracy.override'").all() as unknown[]).length === 1, "audited");
  eq((await post({ pr_url: PR("lk/rev", 26), outcome: "clear", reason: "the scan is right after all" })).status, 200, "clear");
  eq(stats.ledgerRows(rv.db, null, null, tr).find((x: any) => x.change_id === "rv-6")?.source, "pr_outcomes", "cleared");
  // E4: a realistic reason (double quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, two lines) is accepted as one line.
  // Red if stats.ts drops the line-break fold before the printable-character check (the second line made it a 400).
  const S = `Reverted by hand: it's the "auth" fix (see src/auth/session.ts)... squashed into #31.\nThe scan missed it.`;
  const rs = await post({ pr_url: PR("lk/rev", 26), outcome: "reverted", reason: S });
  eq([rs.status, (await rs.json() as { reason?: string }).reason], [200, S.replace("\n", " ")], "two-line reason accepted as one line");
  eq((await post({ pr_url: PR("lk/rev", 26), outcome: "clear", reason: "back to the scan" })).status, 200, "cleared again");
});
await leg("R9 a GitHub failure prints the exit code and a fixed reason, never gh's own text", async () => {
  const lines: string[] = [], w = process.stderr.write;
  process.stderr.write = ((s: string) => { lines.push(String(s)); return true; }) as typeof w;
  world.fail = true; tr += repos.ACC.REPO_INTERVAL_MS + 1;
  try { await repos.accuracyTick(rv.db, gh, rst, rnow); } finally { process.stderr.write = w; world.fail = false; }
  eq(lines.length, 1, JSON.stringify(lines));
  ok(!/rate limit|HTTP 403|API/.test(lines[0]!) && /exited 1/.test(lines[0]!), lines[0]!);
});
await leg("R8 the merge rate text names the Changes with no pull request; the block counts VERIFIED Changes with an earlier attempt that was not VERIFIED", () => {
  ok(A.by_label.VERIFIED.merge_rate.text.endsWith(", 1 with no pull request"), A.by_label.VERIFIED.merge_rate.text);
  eq(A.by_label.VERIFIED.prior_attempts_not_verified, 1, "chg-f: FAILED, then VERIFIED");
  ok(A.definitions.label.includes("earlier"), A.definitions.label);
});
await leg("F a third figure shows selection: merged over every Change with the label; definitions and the CLI say what kept cannot see", async () => {
  const m = A.by_label.VERIFIED.merged_of_all;
  eq([m?.value, m?.label, m?.n, m?.text], [null, "below minimum sample", 8, "5 of 8 Changes with this label have a merged pull request, 1 with no pull request"], "merged_of_all");
  ok(/two text rules/.test(A.definitions.revert_rate) && /later fix/.test(A.definitions.revert_rate) && /force-push/.test(A.definitions.revert_rate), A.definitions.revert_rate);
  ok(/non-default branch/.test(A.definitions.merge_rate), A.definitions.merge_rate);
  const text = (await import(join(ROOT, "loki-ts/src/commands/trust.ts"))).formatLedger({ url: "http://x", accuracy: A });
  ok(text.includes("merged of all below minimum sample (5 of 8 Changes with this label have a merged pull request, 1 with no pull request)") && /force-push/.test(text), text);
});
await leg("H a hostile repository name or label is printed with no control characters and at most 100 characters", async () => {
  const { formatLedger } = await import(join(ROOT, "loki-ts/src/commands/trust.ts"));
  const b = A.by_label.VERIFIED, evil = `evil\u001b[31m\n\rrepo\u0007${"x".repeat(300)}`;
  const text: string = formatLedger({ url: "http://x", accuracy: { ...A, by_label: { [`VER\u001bIFIED`]: b }, by_repo: { [evil]: { VERIFIED: b } } } });
  ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text), `control characters printed: ${JSON.stringify(text.slice(0, 400))}`);
  const heading = text.split("\n").find((l) => l.includes("evil"))!;
  ok(heading.length <= 104, `heading length ${heading.length}`);
});
await leg("R10 migration journal: idx unique and `when` strictly rising with idx across every entry", () => {
  const e = JSON.parse(readFileSync(join(ROOT, "packages/control-plane/drizzle/meta/_journal.json"), "utf8")).entries as Array<{ idx: number; when: number; tag: string }>;
  const s2 = [...e].sort((a, b) => a.idx - b.idx);
  eq(new Set(e.map((x) => x.idx)).size, e.length, "idx unique");
  const bad = s2.filter((x, i) => i > 0 && x.when <= s2[i - 1]!.when).map((x) => x.tag);
  eq(bad, [], "entries whose when is not above the previous idx");
  ok(existsSync(join(ROOT, "packages/control-plane/drizzle/meta/0013_snapshot.json")) && JSON.parse(readFileSync(join(ROOT, "packages/control-plane/drizzle/meta/0013_snapshot.json"), "utf8")).tables.pr_outcomes, "0013 snapshot holds pr_outcomes");
});
// the reviewer's four cases, each on its own store, written out for the report
await leg("R11 the reviewer's cases: ten fresh merges; twelve with ten no-PR; FAILED, NOT_PROVEN, VERIFIED; two Changes on one pull request", async () => {
  const cases: Record<string, unknown> = {};
  const base = Date.parse("2026-12-01T00:00:00Z");
  const mkCase = async (name: string, runsFor: (k: number) => Run[], rows: Array<{ pr: string; merged: string; revert: string | null; checked: string }>) => {
    const c = createApp({ dbPath: join(TMP, `case-${name}.db`), repoDir: TMP });
    for (const r of runsFor(0)) await ingest(c.app as App, r);
    for (const x of rows) c.db.insert(prOutcomes).values({ prUrl: x.pr, repo: "lk/case", state: "merged", mergedAt: x.merged, mergeSha: sha(x.pr), baseDefault: 1, revert: x.revert, revertCheckedAt: x.checked, checkedAt: x.checked }).run();
    const r = stats.accuracyReport(c.db, null, null, base);
    cases[name] = { by_label: r.by_label, min_age_days: r.min_age_days, min_sample: r.min_sample };
    c.close();
    return r;
  };
  let n = 100;
  const one = (change: string, verdict: string, pr: string | null, day = 20) => new Run(rid(n++), day).add("run.started", { task_source: "text", provider: "claude", model: "sonnet", change_id: change, origin_repo: "lk/case" }).seal(verdict, pr);
  const fresh = new Date(base - 60_000).toISOString(), now0 = new Date(base).toISOString();
  const a = await mkCase("ten_fresh_merges", () => Array.from({ length: 10 }, (_, i) => one(`f${i}`, "VERIFIED", PR("lk/case", i + 1))), Array.from({ length: 10 }, (_, i) => ({ pr: PR("lk/case", i + 1), merged: fresh, revert: "none", checked: now0 })));
  const av = a.by_label.VERIFIED;
  eq([av.merged, av.too_recent, av.kept, av.revert_rate.value, av.revert_rate.label], [10, 10, 0, null, "not measured"], "ten fresh merges");
  const old = "2026-10-01T00:00:00.000Z";
  const b = await mkCase("twelve_ten_without_pr", () => [...Array.from({ length: 10 }, (_, i) => one(`n${i}`, "VERIFIED", null)), one("p0", "VERIFIED", PR("lk/case", 50)), one("p1", "VERIFIED", PR("lk/case", 51))], [50, 51].map((k) => ({ pr: PR("lk/case", k), merged: old, revert: "none", checked: now0 })));
  eq(b.by_label.VERIFIED.merge_rate.text, "2 of 2 known, 0 unknown, 0 open, 10 with no pull request", "twelve with ten without a pull request");
  const c = await mkCase("failed_partial_verified", () => [one("x", "FAILED", null, 10), one("x", "NOT_PROVEN", null, 11), one("x", "VERIFIED", PR("lk/case", 60), 12)], [{ pr: PR("lk/case", 60), merged: old, revert: "none", checked: now0 }]);
  eq([c.by_label.VERIFIED.changes, c.by_label.VERIFIED.prior_attempts_not_verified, c.by_label.FAILED, c.by_label.NOT_PROVEN], [1, 1, undefined, undefined], "FAILED, NOT_PROVEN, VERIFIED");
  const d = await mkCase("two_changes_one_pr", () => [one("s1", "VERIFIED", PR("lk/case", 70)), one("s2", "VERIFIED", `${PR("lk/case", 70)}/files`)], [{ pr: PR("lk/case", 70), merged: old, revert: "reverted", checked: now0 }]);
  eq([d.by_label.VERIFIED.changes, d.by_label.VERIFIED.pull_requests, d.by_label.VERIFIED.reverted, d.by_label.VERIFIED.changes_sharing_a_pr], [2, 1, 1, 2], "two Changes on one pull request");
  writeFileSync(join(TMP, "review-cases.json"), JSON.stringify(cases, null, 2));
});
rv.close();

// ---- CLI: the real bin/loki against this process's server (LOKI_CONTROL_URL), in a checkout with an empty .loki
const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => app.request(new URL(req.url).pathname + new URL(req.url).search, { method: req.method, headers: req.headers, ...(req.method === "GET" ? {} : { body: await req.text() }) }) });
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
    if (k === "trust --check") eq(d.e, off[k]!.e, "--check stderr is the unset one (it reads no Control Plane)");
    else ok(/no accuracy ledger|nothing was read/.test(d.e), `${k} names the fallback on stderr: ${d.e}`);
  }
});
await leg("D13 switch on: loki trust appends the ledger, --json adds accuracy_ledger, loki outcomes prints the Control Plane ledger", async () => {
  const on = { LOKI_CONTROL_URL: url, LOKI_OUTCOMES_SOURCE: "control" };
  const tt = await sh(["trust"], on);
  ok(tt.rc === 0 && norm(tt.o).startsWith(norm(off["trust"]!.o)) && /Accuracy ledger \(Control Plane http:\/\/127\.0\.0\.1:\d+\)/.test(tt.o), `trust text: ${tt.o.slice(-600)} ${tt.e}`);
  ok(tt.o.includes("VERIFIED: 8 Changes, 1 with no pull request; merged below minimum sample (5 of 6 known, 1 unknown, 0 open, 1 with no pull request); reverted below minimum sample (1 of 4 known, 1 unknown, 0 too recent; kept = no revert found within 14 days of merge as of "), `trust VERIFIED line: ${tt.o.slice(-900)}`);
  const tj = JSON.parse((await sh(["trust", "--json"], on)).o);
  eq([tj.accuracy_ledger?.by_label?.VERIFIED?.reverted, tj.accuracy_ledger?.control_url], [1, url], "trust --json accuracy_ledger");
  const oj = await sh(["outcomes", "--json"], on);
  eq([oj.rc, JSON.parse(oj.o).source, JSON.parse(oj.o).by_label.VERIFIED.changes, JSON.parse(oj.o).by_label.TAMPERED.reverted], [0, "control", 8, 1], "outcomes --json");
  const ot = await sh(["outcomes"], on);
  ok(ot.rc === 0 && ot.o.startsWith("Accuracy ledger") && ot.o.includes("  lk/big:"), `outcomes text: ${ot.o}`);
  const oe = await sh(["outcomes", "--run-id", "x"], on), ol = await sh(["outcomes", "--run-id", "x"], {});
  eq([oe.o, oe.rc], [ol.o, ol.rc], "outcomes --run-id reads no Control Plane");
});
await leg("D14 switch on: loki trust --check keeps its stdout, exit code and stderr byte for byte and reads no Control Plane (a server that never answers costs nothing)", async () => {
  let hits = 0;
  const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits++; return new Promise<Response>(() => {}); } });
  try {
    const t0 = performance.now();
    const c = await sh(["trust", "--check"], { LOKI_CONTROL_URL: `http://127.0.0.1:${hang.port}`, LOKI_OUTCOMES_SOURCE: "control" }, PATHS);
    const ms = performance.now() - t0;
    eq([c.o, c.rc, c.e], [off["trust --check"]!.o, off["trust --check"]!.rc, off["trust --check"]!.e], "--check stdout, exit and stderr");
    ok(c.o.split("\n").filter(Boolean).every((l) => /^(ok|refuse)\t/.test(l)), `--check stdout lines: ${c.o}`);
    eq(hits, 0, "requests to the Control Plane");
    ok(ms < 2500, `--check took ${ms.toFixed(0)} ms`);
  } finally { hang.stop(true); }
});
await leg("R3c loki outcomes override records an owner correction through the CLI (switch on), refuses bad usage, and does nothing new with the switch unset", async () => {
  const on = { LOKI_CONTROL_URL: url, LOKI_OUTCOMES_SOURCE: "control", USER: "qa-lead" };
  const o = await sh(["outcomes", "override", PR("lk/svc", 2), "--not-reverted", "--reason", "checked by hand"], on);
  eq(o.rc, 0, `override rc: ${o.e}`);
  ok(/^override recorded: lk\/svc#2 -> not_reverted by owner \(qa-lead\) at \d{4}-/.test(o.o), o.o);
  const r = (await rowsOf())["chg-b"];
  eq([r?.source, r?.override?.outcome, r?.override?.reason], ["override", "not_reverted", "checked by hand"], "chg-b row");
  eq((await sh(["outcomes", "override", PR("lk/svc", 2), "--reverted", "--not-reverted", "--reason", "x"], on)).rc, 2, "two outcomes: usage");
  eq((await sh(["outcomes", "override", PR("lk/svc", 2), "--reverted", "--reason", "x"], { ...on, LOKI_CONTROL_URL: dead })).rc, 1, "no Control Plane: exit 1, never the local ledger");
  const u = await sh(["outcomes", "override", PR("lk/svc", 2), "--reverted", "--reason", "x"], { LOKI_CONTROL_URL: url });
  eq([u.o, u.rc], [off["outcomes"]!.o, off["outcomes"]!.rc], "switch unset: the pointer to the scorecard, as for any other outcomes call");
  eq((await rowsOf())["chg-b"]?.override?.outcome, "not_reverted", "the unset call recorded nothing");
  eq((await sh(["outcomes", "override", PR("lk/svc", 2), "--clear", "--reason", "done"], on)).rc, 0, "clear");
  eq((await rowsOf())["chg-b"]?.source, "pr_outcomes", "cleared");
});
srv.stop(true);
cp.close();
writeFileSync(join(TMP, "calls.json"), JSON.stringify(calls));
finishOut();
