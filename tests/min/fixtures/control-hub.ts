// Driver for tests/min/control-ui.sh: the Loki Hub server routes (GET /v1/work, GET /v1/runners, GET /v1/runs/:source/:run/checks and the run
// detail's merge field). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-ui.ts drives the dashboard's view logic and control-tenancy.ts the auth and tokens; no fixture owns the Hub's read routes.
// Everything runs in-process on SQLite files and git repositories under the temp directory given as argv[3]; no server is bound, nothing is
// spawned but git in those scratch repositories.
// Usage: bun control-hub.ts <repo root> <temp dir>
//
// Planted defects used to prove these legs can fail (each applied to one file after the commit that added this driver, then restored; every
// one turned its leg red; files are packages/control-plane/src/server/):
//   H1 routes/work.ts listWork: group every run by run (ignore issue_ref), the grouping leg fails.
//   H2 routes/work.ts hiddenRun: drop the issueRef/prUrl/receipt guards, the hidden-rule leg fails.
//   H3 routes/work.ts runChecks: key de-duplication on the raw line instead of the file, the checks leg fails.
//   H4 diffstat.ts fileDiffFor: drop the DIFF_MAX_LINES cap, the checks leg fails.
//   H5 diffstat.ts fileDiffFor: drop the "is the file in git's changed list" check, the outside-path leg fails.
//   H6 diffstat.ts mergeFor: read the receipt before merge-state.json, the merge leg fails.
//   H7 routes/work.ts mount: pass no repos for a scoped token, the tenancy leg fails.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const work = await import(join(CP, "server/routes/work.ts"));
const ds = await import(join(CP, "server/diffstat.ts"));
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, () => void>)[k] = () => {};
process.stderr.write = (() => true) as typeof process.stderr.write;

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

const OWNER = "owner-test-token-hub";
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
let n = 0;
const mk = (o: { token?: string; tenancy?: boolean } = {}) => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: o.token, tenancy: o.tenancy });
};
type App = ReturnType<typeof mk>;
const call = async (t: App, path: string, tok?: string) => {
  const headers: Record<string, string> = { host: "127.0.0.1" };
  if (tok) headers.authorization = `Bearer ${tok}`;
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { headers }), LOOP);
  const text = await r.text();
  let json: Record<string, unknown> = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json: json as any };
};
let clock = 0;
const ts = () => new Date(Date.UTC(2026, 11, 1, 0, 0, clock++)).toISOString();
const ev = (run: string, seq: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: ts(), run, type, stage, data });
/** One finished run: run.started, the intake title, an optional pull request and receipt, then run.completed with its verdict and not_proven. */
const runEvents = (run: string, o: { repo?: string; issue?: string; title?: string; verdict?: string; pr?: string; sealed?: boolean; notProven?: string[]; running?: boolean; source?: string }) => {
  const e = [ev(run, 0, "run.started", { provider: "claude", model: "haiku", task_source: o.issue ? "issue" : "text", ...(o.repo ? { origin_repo: o.repo } : {}), ...(o.issue ? { issue_ref: o.issue } : {}) })];
  if (o.title) e.push(ev(run, e.length, "stage.completed", { title: o.title }, "intake"));
  if (o.running) { e.push(ev(run, e.length, "stage.started", {}, "implement")); return e; }
  if (o.pr) e.push(ev(run, e.length, "pr.opened", { url: o.pr, draft: false }));
  if (o.sealed) e.push(ev(run, e.length, "receipt.sealed", { verdict: o.verdict ?? "FAILED", signed: false, receipt_sha256: null, path: null, not_proven: [] }, "seal"));
  e.push(ev(run, e.length, "run.completed", { verdict: o.verdict ?? "FAILED", not_proven: o.notProven ?? [], ...(o.pr ? { pr_url: o.pr } : {}) }));
  return e;
};
const put = async (t: App, source: string, run: string, o: Parameters<typeof runEvents>[1], tok?: string) => {
  const headers: Record<string, string> = { host: "127.0.0.1", "content-type": "application/json" };
  if (tok) headers.authorization = `Bearer ${tok}`;
  const r = await t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers, body: JSON.stringify({ source, run_id: run, events: runEvents(run, o) }) }), LOOP);
  ok(r.status === 200, `ingest ${run}: ${r.status} ${await r.text()}`);
};
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: T } }).trim();
/** A git repository with a base and a head commit (src/a.ts grows by 300 lines, src/b.ts changes by one) and the run directory's receipt naming them. */
const repoFor = (t: App, source: string, run: string, receiptExtra: Record<string, unknown> = {}) => {
  const dir = join(T, `repo-${source}`); mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n"); writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  git(dir, "add", "src"); git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "src/a.ts"), Array.from({ length: 301 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n");
  writeFileSync(join(dir, "src/b.ts"), "export const b = 2;\n");
  git(dir, "add", "src"); git(dir, "commit", "-qm", "head");
  const head = git(dir, "rev-parse", "HEAD");
  const runDir = join(dir, ".loki", "runs", run); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "receipt.json"), JSON.stringify({ base_sha: base, head_sha: head, ...receiptExtra }));
  t.db.insert(schema.localRepos).values({ sourceId: source, realpath: dir, name: `checkout-${source}`, discoveredAt: ts() }).run();
  return { dir, runDir };
};

// ---------------------------------------------------------------------------------------------------------------------------------------------
await leg("grouping: runs that share an issue ref are one piece of work, newest attempt first, its label the latest attempt's", async () => {
  const t = mk();
  await put(t, "s1", "w-a1", { repo: "acme/api", issue: "acme/api#1", title: "Add paging", verdict: "FAILED" });
  await put(t, "s1", "w-a2", { repo: "acme/api", issue: "acme/api#1", title: "Add paging", verdict: "SPEC_CONFLICT" });
  await put(t, "s1", "w-a3", { repo: "acme/api", issue: "acme/api#1", title: "Add paging", verdict: "FAILED" });
  await put(t, "s1", "w-b1", { repo: "acme/api", issue: "acme/api#2", title: "Fix search", verdict: "ALREADY_SATISFIED" });
  await put(t, "s1", "w-r1", { repo: "acme/api", running: true, issue: "acme/api#3", title: "Ship it" });
  const r = await call(t, "/v1/work");
  eq(r.status, 200, "status");
  const one = r.json.work.find((w: any) => w.issue_ref === "acme/api#1");
  ok(one, "acme/api#1 item missing");
  eq([one.attempts, one.runs.map((x: any) => x.run_id), one.latest.run_id, one.label, one.bucket, one.title], [3, ["w-a3", "w-a2", "w-a1"], "w-a3", "FAILED", "needs", "Add paging"], "issue #1 item");
  eq(r.json.work.length, 3, "three pieces of work");
  const running = r.json.work.find((w: any) => w.issue_ref === "acme/api#3");
  eq([running.label, running.bucket, running.latest.current_stage, running.latest.status], ["RUNNING", "running", "implement", "running"], "running item");
  // these fixture runs carry no seal, so ALREADY_SATISFIED does not read as a success: the label is the run list's effective verdict, and it waits on the person
  const eff = (await call(t, "/v1/runs?limit=10")).json.runs.find((x: any) => x.run_id === "w-b1").effective_verdict;
  ok(eff !== "ALREADY_SATISFIED", `effective verdict ${eff}`);
  eq(r.json.work.find((w: any) => w.issue_ref === "acme/api#2").label, eff, "label is the effective verdict");
  eq(r.json.counts, { needs: 2, running: 1, delivered: 0, all: 3 }, "counts");
  eq([r.json.considered, r.json.truncated], [5, false], "considered");
  eq((await call(t, "/v1/work?bucket=running")).json.work.map((w: any) => w.issue_ref), ["acme/api#3"], "bucket filter");
  eq((await call(t, "/v1/work?q=SEARCH")).json.work.map((w: any) => w.issue_ref), ["acme/api#2"], "text search");
  eq((await call(t, "/v1/work?bucket=nope")).status, 400, "a bad bucket is a 400");
  t.close();
});

await leg("a run with no issue ref is its own piece of work, even with the same title as another", async () => {
  const t = mk();
  await put(t, "s1", "w-t1", { repo: "acme/api", title: "fix the login bug" });
  await put(t, "s1", "w-t2", { repo: "acme/api", title: "fix the login bug" });
  const r = await call(t, "/v1/work");
  eq(r.json.work.map((w: any) => [w.id, w.attempts, w.issue_ref]), [["run:s1/w-t2", 1, null], ["run:s1/w-t1", 1, null]], "two items");
  t.close();
});

await leg("hidden rule: a Loki command line recorded as a run is hidden; never one with an issue ref, a pull request or a receipt", async () => {
  for (const [s, want] of [["doctor --json", true], ["config path", true], ["status --help", true], ["route start fix-the-login-bug", true], ["loki doctor", true], ["doctor", true],
    ["fix the login bug", false], ["status page redesign", false], ["verify run tests now", false], ["Doctor --json", false], ["deploy", false], ["", false]] as const) eq(work.commandShaped(s), want, `commandShaped(${JSON.stringify(s)})`);
  const t = mk();
  await put(t, "s1", "w-h1", { repo: "acme/api", title: "doctor --json" });
  await put(t, "s1", "w-h2", { repo: "acme/api", title: "config path" });
  await put(t, "s1", "w-k1", { repo: "acme/api", issue: "acme/api#9", title: "doctor --json" });
  await put(t, "s1", "w-k2", { repo: "acme/api", title: "status --help", pr: "https://github.com/acme/api/pull/4" });
  await put(t, "s1", "w-k3", { repo: "acme/api", title: "route start fix-the-login-bug", sealed: true });
  await put(t, "s1", "w-k4", { repo: "acme/api", title: "fix the login bug" });
  const r = await call(t, "/v1/work?bucket=all");
  eq(r.json.work.map((w: any) => w.latest.run_id).sort(), ["w-k1", "w-k2", "w-k3", "w-k4"], "shown");
  eq([r.json.hidden.count, [...r.json.hidden.examples].sort()], [2, ["config path", "doctor --json"]], "hidden");
  eq(r.json.counts.all, 4, "counts leave hidden rows out");
  const all = await call(t, "/v1/work?include_hidden=1");
  eq([all.json.work.length, all.json.counts.all], [6, 6], "include_hidden=1 lists them");
  t.close();
});

const NP = ["not addressed: src/a.ts", "weakened test: src/a.ts", "not addressed: src/b.ts", "not addressed: ../outside.txt", "reviewer note: style", "reviewer note: naming"];
await leg("checks: one item per file that holds the label, the disclosures grouped, and each file's diff capped at 200 lines and 20 kB", async () => {
  const t = mk();
  await put(t, "s9", "w-c1", { repo: "acme/api", issue: "acme/api#5", verdict: "PARTIAL", notProven: NP });
  repoFor(t, "s9", "w-c1");
  const r = await call(t, "/v1/runs/s9/w-c1/checks");
  eq(r.status, 200, `status ${r.text.slice(0, 200)}`);
  eq(r.json.items.map((i: any) => [i.file, i.holds]), [["src/a.ts", true], ["src/b.ts", true], ["../outside.txt", true]], "items de-duplicated by file");
  const a = r.json.items[0].diff, b = r.json.items[1].diff;
  ok(a && b, `diffs missing: ${JSON.stringify(r.json.items)}`);
  eq([a.added, a.removed, a.truncated, a.lines.length, a.lines[0].startsWith("@@")], [301, 1, true, 200, true], "src/a.ts diff capped");
  ok(a.lines.join("\n").length <= 20_000, "diff over 20 kB");
  eq([b.added, b.removed, b.truncated, b.lines], [1, 1, false, ["@@ -1 +1 @@", "-export const b = 1;", "+export const b = 2;"]], "src/b.ts diff");
  eq(r.json.disclosed.count, 2, "disclosed count");
  eq(r.json.disclosed.groups.reduce((s: number, g: any) => s + g.count, 0), 2, "disclosed groups add up");
  eq((await call(t, "/v1/runs/s9/nope/checks")).status, 404, "unknown run");
  t.close();
});

await leg("checks: a path outside the repository is refused (no diff), whether named by a hold line, traversal, an absolute path or a symlink", async () => {
  const t = mk();
  await put(t, "s8", "w-o1", { repo: "acme/api", verdict: "PARTIAL", notProven: NP });
  const { dir } = repoFor(t, "s8", "w-o1");
  writeFileSync(join(T, "secret.txt"), "secret\n");
  const r = await call(t, "/v1/runs/s8/w-o1/checks");
  eq(r.json.items.find((i: any) => i.file === "../outside.txt")?.diff, null, "hold line naming ../outside.txt");
  for (const f of ["../secret.txt", "/etc/passwd", `${dir}/src/a.ts`, "src/../src/a.ts", "src/c.ts", "src\\a.ts"]) eq(ds.fileDiffFor(t.db, "s8", "w-o1", f), null, `fileDiffFor(${f})`);
  // a changed file that is a symlink out of the checkout at head is refused too
  rmSync(join(dir, "src/b.ts")); symlinkSync(join(T, "secret.txt"), join(dir, "src/b.ts"));
  eq(ds.fileDiffFor(t.db, "s8", "w-o1", "src/b.ts"), null, "symlink out of the repository");
  t.close();
});

await leg("merge: read from merge-state.json, else the receipt's pr_base.branch_merges, else null", async () => {
  const t = mk();
  await put(t, "s7", "w-m1", { repo: "acme/api", verdict: "PARTIAL" });
  const { runDir } = repoFor(t, "s7", "w-m1", { pr_base: { branch_merges: { state: true, target: "origin/main", conflicts: [], behind: 0 } } });
  writeFileSync(join(runDir, "merge-state.json"), JSON.stringify({ branch_merges: { state: false, target: "origin/main", target_sha: null, conflicts: ["src/a.ts"], behind: 3 }, phase: "seal" }));
  eq((await call(t, "/v1/runs/s7/w-m1")).json.merge, { state: false, target: "origin/main", conflicts: ["src/a.ts"], behind: 3 }, "from the file");
  rmSync(join(runDir, "merge-state.json"));
  eq((await call(t, "/v1/runs/s7/w-m1")).json.merge, { state: true, target: "origin/main", conflicts: [], behind: 0 }, "from the receipt");
  writeFileSync(join(runDir, "receipt.json"), "{}");
  eq((await call(t, "/v1/runs/s7/w-m1")).json.merge, null, "neither");
  await put(t, "s6", "w-m2", { repo: "acme/api" });
  eq((await call(t, "/v1/runs/s6/w-m2")).json.merge, null, "no local repository");
  t.close();
});

// GET /v1/runners is the runner registry (routes/runners.ts, legs in fixtures/control-runners.ts): runs no runner report claimed are one unnamed row per source.
await leg("runners: runs no runner claimed are one unnamed row per source, counted from the runs it recorded", async () => {
  const t = mk();
  await put(t, "s1", "w-u1", { repo: "acme/api" }); await put(t, "s1", "w-u2", { repo: "acme/api", running: true }); await put(t, "s2", "w-u3", { repo: "beta/web" });
  const r = await call(t, "/v1/runners");
  const by = Object.fromEntries([...r.json.runners].sort((x: any, y: any) => x.id.localeCompare(y.id)).map((x: any) => [x.id, [x.name, x.version, x.running, x.identity, typeof x.last_heard_at]]));
  const U = "unnamed runner (older Loki)";
  eq(by, { "source:s1": [U, null, 1, "none", "string"], "source:s2": [U, null, 0, "none", "string"] }, "runners");
  t.close();
});

await leg("tenancy: a scoped token sees only its organisation's work and runners, cannot read another's checks, and gets no diff", async () => {
  const t = mk({ token: OWNER, tenancy: true });
  await put(t, "sa", "w-x1", { repo: "acme/api", issue: "acme/api#1", verdict: "PARTIAL", notProven: NP }, OWNER);
  await put(t, "sb", "w-y1", { repo: "beta/web", issue: "beta/web#1", verdict: "PARTIAL", notProven: NP }, OWNER);
  await put(t, "sn", "w-z1", { title: "no repository" }, OWNER);
  repoFor(t, "sa", "w-x1");
  ten.createOrg(t.db, { id: "acme" }); ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/api"] }); ten.createUser(t.db, { id: "alice" });
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" });
  const alice = ten.createToken(t.db, { orgId: "acme", name: "alice", userId: "alice" }).token;
  const w = await call(t, "/v1/work?include_hidden=1", alice);
  eq([w.status, w.json.work.map((x: any) => x.issue_ref), w.json.counts.all], [200, ["acme/api#1"], 1], "scoped work");
  eq((await call(t, "/v1/work?repo=beta/web", alice)).json.work, [], "repo filter cannot widen the scope");
  const ru = await call(t, "/v1/runners", alice);
  eq(ru.json.runners.map((x: any) => [x.id, x.name, x.identity]), [["source:sa", "unnamed runner (older Loki)", "none"]], "scoped runners");
  eq((await call(t, "/v1/runs/sb/w-y1/checks", alice)).status, 404, "another organisation's checks");
  const own = await call(t, "/v1/runs/sa/w-x1/checks", alice);
  eq([own.status, own.json.items.every((i: any) => i.diff === null)], [200, true], "own checks without a diff");
  const ow = await call(t, "/v1/work", OWNER);
  eq(ow.json.work.length, 3, "the owner sees every piece of work");
  ok((await call(t, "/v1/runs/sa/w-x1/checks", OWNER)).json.items[0].diff, "the owner gets the diff");
  t.close();
});

for (const l of out) process.stdout.write(`${l}\n`);
