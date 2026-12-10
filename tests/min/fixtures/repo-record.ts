// Driver for tests/min/repo-record.sh: loki-ts/src/util/repo_record.ts against throwaway git repositories under a throwaway HOME.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Usage: HOME=<tmp>/home bun repo-record.ts <repo root> <tmp dir>
// Child modes (spawned by the race legs): --child-lease <record dir> <issue> <run id> <go file>; --child-append <record dir> <tag> <count> <go file>
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const [, self, a1, a2, a3, a4, a5] = process.argv;
const ROOT = a1 === "--child-lease" || a1 === "--child-append" ? join(self!, "../../../..") : a1!;
const rr = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
const { processStartTime } = await import(join(ROOT, "loki-ts/src/util/run_pid.ts"));
const { rawHostId } = await import(join(ROOT, "loki-ts/src/util/outbox.ts"));
const { sourceId } = await import(join(ROOT, "packages/control-plane/src/shipper/ship.ts"));
const { repoName, cardDir, readLocalCard } = await import(join(ROOT, "loki-ts/src/e10ext/repomemory.ts"));
const { improveDir } = await import(join(ROOT, "loki-ts/src/metrics/improve.ts"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (f: string) => { for (let i = 0; i < 400 && !existsSync(f); i++) await sleep(10); };

if (a1 === "--child-lease") {
  await waitFor(a5!);
  const r = rr.takeLease(a2!, Number(a3), a4!, "/tmp/run-" + a4);
  process.stdout.write(r.ok ? "WON\n" : "LOST\n");
  await sleep(1500); // stay alive so the winner's lease is still live when the other taker judges it
  process.exit(0);
}
if (a1 === "--child-append") {
  await waitFor(a5!);
  for (let i = 0; i < Number(a4); i++) rr.appendRun(a2!, { ev: "start", run_id: `${a3}-${i}`, host_id: "h", source_id: "0123456789abcdef", path: "/x/" + "p".repeat(200), kind: "user", issue: null, branch: "loki/" + a3, started_at: new Date().toISOString() });
  process.exit(0);
}

const T = a2!, HOME = process.env["HOME"]!;
const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const yes = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const throws = (f: () => unknown, w: string) => { try { f(); } catch { return; } throw new Error(`${w}: did not throw`); };
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
const g = (cwd: string, ...args: string[]) => { const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const mkRepo = (name: string, commit = true, remote?: string) => {
  const d = join(T, name); mkdirSync(d, { recursive: true }); g(d, "init", "-q");
  if (commit) { writeFileSync(join(d, "a.txt"), name + "\n"); g(d, "add", "a.txt"); g(d, "commit", "-qm", "init"); }
  if (remote) g(d, "remote", "add", "origin", remote);
  return realpathSync(d);
};
const mode = (p: string) => (lstatSync(p).mode & 0o777).toString(8);

// HOME guard: nothing below may write outside the throwaway HOME.
const probe = rr.recordDir("github.com/owner/name");
if (!HOME.startsWith(T) || !probe.startsWith(join(HOME, ".loki", "repos") + "/")) { console.log(`FAIL home guard: HOME=${HOME} recordDir=${probe} (not under ${T}); refusing to run`); process.exit(1); }

// ---- identity ----
await leg("A1 ssh, https, git://, upper case, .git, userinfo and port all give one key", () => {
  for (const u of ["git@GitHub.com:Owner/Name.git", "ssh://git@github.com:22/owner/name", "https://user:tok@github.com/Owner/Name.git/", "git://github.com/owner/name", "https://github.com:443/OWNER/name", "ssh://git@GITHUB.COM/Owner/Name/"])
    eq(rr.parseRemote(u)?.key, "github.com/owner/name", u);
  eq(rr.parseRemote("https://gitlab.com/Group/Sub1/Sub2/Name.git")?.segments, ["group", "sub1", "sub2", "name"], "4 segments (GitLab subgroups)");
});
await leg("A2 bad remotes refused: .., dash-leading, 1 or 5 segments, file and path remotes, host named local", () => {
  for (const u of ["https://github.com/../x", "https://github.com/owner/..", "https://github.com/-owner/name", "git@github.com:owner/-name.git", "https://github.com/name", "https://gitlab.com/a/b/c/d/e",
    "file:///tmp/x/y", "/abs/owner/name", "./rel/name", "https://local/a/b", "https://github.com/a//b", "https://github.com/a/b c", ""])
    eq(rr.parseRemote(u), null, JSON.stringify(u));
});
await leg("A3 recordDir refuses a key that is not a record key and sits under HOME/.loki/repos", () => {
  throws(() => rr.recordDir("github.com/../x"), "dotdot key"); throws(() => rr.recordDir("local/zz"), "bad local key"); throws(() => rr.recordDir("github.com/one"), "one segment");
  eq(rr.recordDir("github.com/o/n"), join(HOME, ".loki/repos/github.com/o/n"), "path");
});

// ---- local identity ----
const base = mkRepo("base");
const clone2 = join(T, "clone2"); g(T, "clone", "-q", base, clone2);
await leg("B1 two clones with no usable remote unify by root commit", () => {
  const root = g(base, "rev-list", "--max-parents=0", "HEAD");
  eq(rr.repoId(base).key, `local/${root}`, "base"); eq(rr.repoId(clone2).key, `local/${root}`, "clone (origin is a path: no remote)");
});
await leg("B2 a repository with no commit gets local/path-*, and links after its first commit", () => {
  const d = mkRepo("nocommit", false), id0 = rr.repoId(d);
  yes(/^local\/path-[0-9a-f]{24}$/.test(id0.key), `key ${id0.key}`);
  const r0 = rr.repoRecord(d); yes(r0.created, "created");
  writeFileSync(join(d, "f"), "x\n"); g(d, "add", "f"); g(d, "commit", "-qm", "first");
  const r1 = rr.repoRecord(d);
  yes(r1.record.id.startsWith("local/") && !r1.record.id.includes("path-"), `new key ${r1.record.id}`);
  yes(r1.record.aliases.includes(id0.key), `new record aliases ${JSON.stringify(r1.record.aliases)}`);
  const old = JSON.parse(readFileSync(join(r0.dir, "record.json"), "utf8"));
  yes(old.aliases.includes(r1.record.id), "old record names the new key");
});

// ---- record ----
const repo = mkRepo("app", true, "https://x-access-token:ghp_SECRET123@ghe.example.com/Owner/Name.git");
g(repo, "remote", "add", "upstream", "git@ghe.example.com:Parent/Name.git");
let recDir = "";
await leg("C1 record created: key, remote without userinfo (no token), display as spelled, upstream from the upstream remote", () => {
  const r = rr.repoRecord(repo); recDir = r.dir;
  yes(r.created && r.imported, "created and imported");
  eq(r.dir, join(HOME, ".loki/repos/ghe.example.com/owner/name"), "dir");
  eq([r.record.id, r.record.remote, r.record.display, r.record.upstream, r.record.node_id], ["ghe.example.com/owner/name", "https://ghe.example.com/Owner/Name.git", "Owner/Name", "ghe.example.com/parent/name", null], "fields");
  const raw = readFileSync(join(r.dir, "record.json"), "utf8");
  yes(!raw.includes("ghp_SECRET123") && !raw.includes("x-access-token"), "token reached record.json");
  eq(readFileSync(join(r.dir, "VERSION"), "utf8"), "1\n", "VERSION");
});
await leg("C2 a second call is not created and not imported; the checkout is registered", () => {
  const r = rr.repoRecord(repo); yes(!r.created && !r.imported, "second call");
  const c = JSON.parse(readFileSync(join(recDir, "checkouts", `${sourceId(repo)}.json`), "utf8"));
  eq([c.path, c.kind, c.source_id, c.head], [repo, "user", sourceId(repo), g(repo, "rev-parse", "HEAD")], "checkout");
});
await leg("C3 every directory 0700 and every file 0600, including ~/.loki/repos created here", () => {
  rr.appendRun(recDir, { ev: "start", run_id: "m1", host_id: "h", source_id: sourceId(repo), path: repo, kind: "user", issue: 7, branch: "b", started_at: "2026-12-09T00:00:00Z" });
  rr.updateIssue(recDir, 7, (r: any) => r); rr.takeLease(recDir, 7, "m1", join(T, "run")); rr.writeBatch(recDir, { id: "b1", numbers: [7], per_run_usd: 1, parallel: 1, pid: process.pid, pid_start: "x", created_at: "t", where: "managed", checkout: null });
  const bad: string[] = [];
  const walk = (p: string) => { for (const n of readdirSync(p)) { const c = join(p, n), st = lstatSync(c); if (st.isDirectory()) { if (mode(c) !== "700") bad.push(`${c} ${mode(c)}`); walk(c); } else if (mode(c) !== "600") bad.push(`${c} ${mode(c)}`); } };
  for (const d of [join(HOME, ".loki"), join(HOME, ".loki/repos")]) if (mode(d) !== "700") bad.push(`${d} ${mode(d)}`);
  walk(join(HOME, ".loki/repos"));
  rr.releaseLease(recDir, 7, "m1");
  eq(bad, [], "wrong modes");
});
await leg("C4 corrupt record.json reads as absent and is rebuilt, never a throw", () => {
  writeFileSync(join(recDir, "record.json"), "{not json");
  const r = rr.repoRecord(repo); yes(r.created && r.record.id === "ghe.example.com/owner/name", "rebuilt");
});
const binDir = join(T, "bin"); mkdirSync(binDir, { recursive: true });
writeFileSync(join(binDir, "gh"), "#!/bin/sh\nprintf 'R_kgNode42\\tParentOrg/Tool\\n'\n"); chmodSync(join(binDir, "gh"), 0o755);
const ghEnv = { ...process.env, PATH: `${binDir}:${process.env["PATH"]}` };
await leg("C5 fork upstream and node_id from gh (stubbed); a renamed repository's old record is linked by node_id both ways", () => {
  const oldR = rr.repoRecord(mkRepo("oldname", true, "git@github.com:acme/oldname.git"), { env: ghEnv });
  eq([oldR.record.node_id, oldR.record.upstream], ["R_kgNode42", "github.com/parentorg/tool"], "old record");
  const newR = rr.repoRecord(mkRepo("newname", true, "https://github.com/Acme/NewName"), { env: ghEnv });
  yes(newR.record.aliases.includes("github.com/acme/oldname"), `new aliases ${JSON.stringify(newR.record.aliases)}`);
  yes(JSON.parse(readFileSync(join(oldR.dir, "record.json"), "utf8")).aliases.includes("github.com/acme/newname"), "old record lacks the new key");
});
await leg("C6 LOKI_RECORD_LOOKUP=0 makes no gh call (node_id stays null)", () => {
  const r = rr.repoRecord(mkRepo("nolookup", true, "https://github.com/acme/nolookup"), { env: { ...ghEnv, LOKI_RECORD_LOOKUP: "0" } });
  eq(r.record.node_id, null, "node_id");
});

// ---- import ----
await leg("D1 import once: legacy card and improve data copied, legacy left in place, import.done written", () => {
  const d = mkRepo("legacy", true, "https://ghe.example.com/team/legacy.git"), sha = createHash("sha256").update(repoName(d)).digest("hex");
  const card = join(HOME, ".loki/repo-cards", sha), imp = join(HOME, ".loki/improve", sha);
  mkdirSync(card, { recursive: true }); mkdirSync(join(imp, "sub"), { recursive: true });
  writeFileSync(join(card, "card.json"), '{"v":1,"repo":"x","facts":[]}\n'); writeFileSync(join(imp, "labels.jsonl"), "l1\n"); writeFileSync(join(imp, "sub", "s.bin"), Buffer.from([0, 255, 128, 10]));
  const r = rr.repoRecord(d);
  yes(r.imported, "imported");
  eq(readFileSync(join(r.dir, "card", "card.json"), "utf8"), '{"v":1,"repo":"x","facts":[]}\n', "card copy");
  eq(readFileSync(join(r.dir, "improve", "labels.jsonl"), "utf8"), "l1\n", "improve copy");
  eq([...readFileSync(join(r.dir, "improve", "sub", "s.bin"))], [0, 255, 128, 10], "binary copy");
  yes(existsSync(join(card, "card.json")) && existsSync(join(imp, "labels.jsonl")) && existsSync(join(imp, "sub", "s.bin")), "legacy files moved away");
  eq([r.record.legacy.card_sha, r.record.legacy.improve_sha], [sha, sha], "legacy shas");
  yes(existsSync(join(r.dir, "import.done")), "import.done");
  eq([mode(join(r.dir, "card")), mode(join(r.dir, "card", "card.json")), mode(join(r.dir, "improve", "sub")), mode(join(r.dir, "improve", "sub", "s.bin"))], ["700", "600", "700", "600"], "copy modes");
  writeFileSync(join(card, "card.json"), '{"v":1,"repo":"changed","facts":[]}\n');
  const r2 = rr.repoRecord(d);
  yes(!r2.imported, "second call imported again");
  eq(readFileSync(join(r.dir, "card", "card.json"), "utf8"), '{"v":1,"repo":"x","facts":[]}\n', "copy changed by a second call");
});

// ---- stores: the repo card and improve data read the record first, the legacy dir as fallback ----
const cardJson = (repo: string) => JSON.stringify({ v: 1, repo, facts: [{ kind: "quirk", key: "k", text: "t", sha: "s", lock: "", commit_time: 1, run: "r" }] }) + "\n";
await leg("J1 a machine with only the legacy card (no record) still reads it", () => {
  const d = mkRepo("legacyonly", true, "https://ghe.example.com/team/legacyonly.git"), sha = createHash("sha256").update(repoName(d)).digest("hex");
  const legacy = join(HOME, ".loki/repo-cards", sha); mkdirSync(legacy, { recursive: true }); writeFileSync(join(legacy, "card.json"), cardJson("legacy-only"));
  eq([cardDir(d), readLocalCard(d)?.repo], [legacy, "legacy-only"], "legacy read");
  yes(!existsSync(join(HOME, ".loki/repos/ghe.example.com/team/legacyonly")), "reading the card created a record");
});
await leg("J2 two clones of one repository (no remote) share one card and one improve dir through the record", () => {
  const src = mkRepo("shared-src"), cA = join(T, "shared-a"), cB = join(T, "shared-b");
  g(T, "clone", "-q", src, cA); g(T, "clone", "-q", src, cB); g(cA, "remote", "remove", "origin"); g(cB, "remote", "remove", "origin");
  yes(cardDir(cA) !== cardDir(cB), "without a record the legacy dirs are per folder");
  const ra = rr.repoRecord(cA); rr.repoRecord(cB);
  eq([cardDir(cA), cardDir(cB)], [join(ra.dir, "card"), join(ra.dir, "card")], "card dirs");
  writeFileSync(join(cardDir(cA), "card.json"), cardJson("from-a"));
  eq(readLocalCard(cB)?.repo, "from-a", "clone B reads clone A's card");
  eq([improveDir(cA), improveDir(cB)], [join(ra.dir, "improve"), join(ra.dir, "improve")], "improve dirs");
  eq([mode(join(ra.dir, "card")), mode(join(ra.dir, "improve"))], ["700", "700"], "store modes");
});
await leg("J3 after the import the record copy is read first, not the legacy card", () => {
  const d = join(T, "legacy"), sha = createHash("sha256").update(repoName(d)).digest("hex"), r = rr.repoRecord(d);
  eq([cardDir(d), readLocalCard(d)?.repo, improveDir(d)], [join(r.dir, "card"), "x", join(r.dir, "improve")], "record first");
  yes(readFileSync(join(HOME, ".loki/repo-cards", sha, "card.json"), "utf8").includes("changed"), "legacy card touched");
});

// ---- runs ----
await leg("E1 listRuns pairs start and end lines; a corrupt line is skipped", () => {
  const d = rr.repoRecord(clone2).dir, s = (id: string) => ({ ev: "start" as const, run_id: id, host_id: "h1", source_id: sourceId(clone2), path: clone2, kind: "user" as const, issue: null, branch: `loki/${id}`, started_at: "2026-12-09T01:00:00Z" });
  rr.appendRun(d, s("r1")); writeFileSync(join(d, "runs.jsonl"), readFileSync(join(d, "runs.jsonl"), "utf8") + "{broken\n");
  rr.appendRun(d, s("r2"));
  rr.appendRun(d, { ev: "end", run_id: "r1", host_id: "h1", ended_at: "2026-12-09T02:00:00Z", verdict: "VERIFIED", pr_url: null, pushed: null, worktree: "none", kept_reason: null, copy: null });
  rr.appendRun(d, { ev: "end", run_id: "r9", host_id: "h1", ended_at: "x", verdict: null, pr_url: null, pushed: null, worktree: "none", kept_reason: null, copy: null });
  const l = rr.listRuns(d);
  eq(l.map((p: any) => [p.start.run_id, p.end?.verdict ?? null]), [["r1", "VERIFIED"], ["r2", null]], "pairs");
  eq(mode(join(d, "runs.jsonl")), "600", "runs.jsonl mode");
  throws(() => rr.appendRun(d, { ev: "start", run_id: 5 } as any), "malformed line");
});
await leg("E2 two processes appending at once keep every line intact", async () => {
  const d = rr.repoRecord(mkRepo("appendrepo")).dir, go = join(T, "go-append");
  const kids = ["x", "y"].map((tag) => spawn(process.execPath, [self!, "--child-append", d, tag, "300", go], { stdio: "ignore" }));
  await sleep(300); writeFileSync(go, "");
  await Promise.all(kids.map((k) => new Promise((r) => k.on("exit", r))));
  const lines = readFileSync(join(d, "runs.jsonl"), "utf8").split("\n").filter(Boolean);
  let okLines = 0; for (const l of lines) { try { JSON.parse(l); okLines++; } catch { /* torn */ } }
  eq([lines.length, okLines, rr.listRuns(d).length], [600, 600, 600], "lines, parsed, listed");
});

// ---- findRun ----
await leg("F1 findRun: a run in the registered checkout and one in a managed worktree are found", () => {
  const wt = join(recDir, "worktrees", "slot1"); mkdirSync(wt, { recursive: true, mode: 0o700 });
  rr.appendRun(recDir, { ev: "start", run_id: "f1", host_id: "h", source_id: sourceId(repo), path: repo, kind: "user", issue: null, branch: "b", started_at: "t" });
  rr.appendRun(recDir, { ev: "start", run_id: "f2", host_id: "h", source_id: sourceId(wt), path: wt, kind: "managed", issue: 3, branch: "b", started_at: "t" });
  eq(rr.findRun(sourceId(repo), "f1")?.dir, recDir, "checkout run"); eq(rr.findRun(sourceId(wt), "f2")?.start.path, wt, "worktree run");
});
await leg("F2 findRun refuses a path outside the record and its registered checkouts, and a forged source", () => {
  const other = join(T, "elsewhere"); mkdirSync(other);
  rr.appendRun(recDir, { ev: "start", run_id: "f3", host_id: "h", source_id: sourceId(other), path: other, kind: "user", issue: null, branch: "b", started_at: "t" });
  rr.appendRun(recDir, { ev: "start", run_id: "f4", host_id: "h", source_id: sourceId(repo), path: other, kind: "user", issue: null, branch: "b", started_at: "t" });
  eq(rr.findRun(sourceId(other), "f3"), null, "unregistered folder"); eq(rr.findRun(sourceId(repo), "f4"), null, "forged source"); eq(rr.findRun("nothex", "f1"), null, "bad source");
});

await leg("F3 findRun resolves a run of a repository with no remote (local/<root> record)", () => {
  const d = rr.repoRecord(base).dir;
  rr.appendRun(d, { ev: "start", run_id: "loc1", host_id: "h", source_id: sourceId(base), path: base, kind: "user", issue: null, branch: "b", started_at: "t" });
  eq(rr.findRun(sourceId(base), "loc1")?.dir, d, "local record run");
});

// ---- issues ----
await leg("G1 updateIssue writes, readIssue reads; a corrupt issue file reads as none and is rebuilt", () => {
  const r = rr.updateIssue(recDir, 12, (x: any) => ({ ...x, status: "running", attempts: [...x.attempts, { run_id: "r", host_id: "h", started_at: "t", ended_at: null, verdict: null, pr_url: null }] }));
  eq([r.status, r.attempts.length, rr.readIssue(recDir, 12)?.status], ["running", 1, "running"], "issue");
  writeFileSync(join(recDir, "issues", "12.json"), "[[[");
  eq(rr.readIssue(recDir, 12), null, "corrupt read"); eq(rr.updateIssue(recDir, 12, (x: any) => x).status, "open", "rebuilt");
  throws(() => rr.updateIssue(recDir, 12, (x: any) => ({ ...x, status: "bogus" })), "invalid status");
});

// ---- leases ----
const leaseFile = (n: number) => join(recDir, "issues", `${n}.lease`);
const writeLease = (n: number, o: Record<string, unknown>) => writeFileSync(leaseFile(n), JSON.stringify({ v: 1, host_id: rawHostId(), pid: 999999, pid_start: "x", run_id: "other", run_dir: "/r", heartbeat_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), ...o }), { mode: 0o600 });
const liveChild = () => { const c = spawn("sleep", ["30"], { stdio: "ignore" }); return c; };
await leg("H1 exclusive create; a second taker is refused with the holder named", () => {
  const a = rr.takeLease(recDir, 21, "runA", join(T, "runA")); yes(a.ok, "first take");
  const b = rr.takeLease(recDir, 21, "runB", join(T, "runB"));
  yes(!b.ok && b.holder.run_id === "runA" && b.holder.pid === process.pid, `second take ${JSON.stringify(b)}`);
  eq(mode(leaseFile(21)), "600", "lease mode");
});
await leg("H2 a live holder on this host (pid alive, start time matches) is refused", async () => {
  const c = liveChild(); await sleep(200);
  writeLease(22, { pid: c.pid, pid_start: processStartTime(c.pid!) });
  const r = rr.takeLease(recDir, 22, "me", "/r"); c.kill();
  yes(!r.ok && r.holder.pid === c.pid, `taken from a live holder: ${JSON.stringify(r)}`);
});
await leg("H3 a dead holder on this host (pid gone, or pid reused) is taken over", async () => {
  const c = liveChild(); await sleep(200); const st = processStartTime(c.pid!); c.kill(); await new Promise((r) => c.on("exit", r)); await sleep(100);
  writeLease(23, { pid: c.pid, pid_start: st }); yes(rr.takeLease(recDir, 23, "me23", "/r").ok, "dead pid");
  writeLease(24, { pid: process.pid, pid_start: "Mon Jan  1 00:00:00 2001" }); yes(rr.takeLease(recDir, 24, "me24", "/r").ok, "reused pid (start differs)");
});
await leg("H4 another host's lease is refused until expires_at, then taken over", () => {
  writeLease(25, { host_id: "elsewhere/boot", pid: 4242, pid_start: "x", expires_at: "2026-12-09T10:10:00.000Z" });
  const before = rr.takeLease(recDir, 25, "me25", "/r", new Date("2026-12-09T10:05:00Z"));
  yes(!before.ok && before.holder.host_id === "elsewhere/boot", "taken before expiry");
  eq(rr.readLease(recDir, 25, new Date("2026-12-09T10:05:00Z"))?.live, true, "live before expiry");
  yes(rr.takeLease(recDir, 25, "me25", "/r", new Date("2026-12-09T10:11:00Z")).ok, "not taken after expiry");
});
await leg("H5 release only by the holder; beat only by the holder", () => {
  writeLease(26, { host_id: "elsewhere/boot" }); rr.releaseLease(recDir, 26, "other"); yes(existsSync(leaseFile(26)), "released by a non-holder");
  yes(!rr.beatLease(recDir, 26, "other"), "beat by a non-holder");
  yes(rr.takeLease(recDir, 27, "mine", "/r", new Date("2026-12-09T10:00:00Z")).ok, "take 27");
  yes(rr.beatLease(recDir, 27, "mine", new Date("2026-12-09T10:05:00Z")), "beat by the holder");
  eq(JSON.parse(readFileSync(leaseFile(27), "utf8")).expires_at, "2026-12-09T10:15:00.000Z", "expiry moved");
  rr.releaseLease(recDir, 27, "not-mine"); yes(existsSync(leaseFile(27)), "released for another run id");
  rr.releaseLease(recDir, 27, "mine"); yes(!existsSync(leaseFile(27)), "holder release");
});
await leg("H6 a corrupt lease reads as none and is taken", () => {
  writeFileSync(leaseFile(28), "{{{"); eq(rr.readLease(recDir, 28), null, "corrupt read");
  yes(rr.takeLease(recDir, 28, "me28", "/r").ok, "take over corrupt");
});
await leg("H7 two simultaneous takers of a dead lease: exactly one wins", async () => {
  for (let round = 0; round < 3; round++) {
    const n = 30 + round, go = join(T, `go-lease-${n}`);
    writeLease(n, { pid: 999999, pid_start: "gone" });
    const kids = [0, 1].map((i) => { const k = spawn(process.execPath, [self!, "--child-lease", recDir, String(n), `racer${i}`, go], { stdio: ["ignore", "pipe", "ignore"] }); let o = ""; k.stdout!.on("data", (b) => (o += b)); return new Promise<string>((r) => k.on("exit", () => r(o.trim()))); });
    await sleep(300); writeFileSync(go, "");
    const res = (await Promise.all(kids)).sort();
    eq(res, ["LOST", "WON"], `round ${round}`);
  }
});

// ---- limits, mirror lock, batch, safety ----
await leg("I1 limits: defaults 4 global and 3 per repository; values clamp to the ceiling of 4", () => {
  eq(rr.limits(recDir), { global: 4, repo: 3 }, "defaults");
  writeFileSync(join(HOME, ".loki/limits.json"), '{"v":1,"max_runs":9}'); writeFileSync(join(recDir, "limits.json"), '{"v":1,"max_runs":2}');
  eq(rr.limits(recDir), { global: 4, repo: 2 }, "files");
});
await leg("I2 withMirrorLock holds mirror.lock during f, is re-entrant, and releases it", () => {
  const lock = join(recDir, "mirror.lock");
  const v = rr.withMirrorLock(recDir, () => { yes(JSON.parse(readFileSync(lock, "utf8")).pid === process.pid, "lock holder"); return rr.withMirrorLock(recDir, () => 7); });
  eq([v, existsSync(lock)], [7, false], "result and release");
  writeFileSync(lock, JSON.stringify({ pid: 999999, start: "gone", host: rawHostId(), at: new Date().toISOString() }));
  eq(rr.withMirrorLock(recDir, () => 1), 1, "dead holder taken over");
});
await leg("I3 writeBatch writes batches/<id>.json 0600 and refuses a bad id", () => {
  const p = rr.writeBatch(recDir, { id: "b-2", numbers: [1, 2], per_run_usd: 2.5, parallel: 2, pid: process.pid, pid_start: "s", created_at: "t", where: "managed", checkout: null });
  eq([JSON.parse(readFileSync(p, "utf8")).numbers, mode(p)], [[1, 2], "600"], "batch"); throws(() => rr.writeBatch(recDir, { id: "../x", numbers: [1], per_run_usd: 1, parallel: 1, pid: 1, pid_start: "", created_at: "", where: "managed", checkout: null }), "bad id");
});
await leg("I4 the module never deletes a directory (no rmSync, rmdirSync or recursive removal)", () => {
  const src = readFileSync(join(ROOT, "loki-ts/src/util/repo_record.ts"), "utf8");
  for (const w of ["rmSync", "rmdirSync", "recursive", "\"rm\"", "--force"]) yes(!src.includes(w), `found ${w}`);
});
await leg("I5 doctorLines is read only: no record is created for a repository that has none", () => {
  const d = mkRepo("fresh", true, "https://ghe.example.com/team/fresh.git"), lines = rr.doctorLines(d);
  yes(lines[0]?.includes("not created yet"), `lines ${JSON.stringify(lines)}`); yes(lines.some((l: string) => l === "pending facts: 0") && lines.some((l: string) => l === "adopted: no (at HEAD)"), "fields");
  yes(!existsSync(join(HOME, ".loki/repos/ghe.example.com/team/fresh")), "doctorLines created the record");
  eq(rr.doctorLines(join(T, "elsewhere")), [], "outside a git tree");
});
await leg("I6 otherLiveRuns names a live run of this repository in another folder, and not an ended or dead one", async () => {
  const d = rr.repoRecord(base).dir, c = liveChild(); await sleep(200);
  mkdirSync(join(clone2, ".loki"), { recursive: true });
  writeFileSync(join(clone2, ".loki", "run.lock"), JSON.stringify({ pid: c.pid, start: processStartTime(c.pid!), argv: [], run_id: "live1" }));
  const s = (id: string, issue: number | null) => ({ ev: "start" as const, run_id: id, host_id: rawHostId(), source_id: sourceId(clone2), path: clone2, kind: "user" as const, issue, branch: "b", started_at: "t" });
  rr.appendRun(d, s("live1", null)); rr.appendRun(d, s("dead1", null));
  const got = rr.otherLiveRuns(base).map((r: any) => r.run_id), fromClone = rr.otherLiveRuns(clone2).map((r: any) => r.run_id);
  c.kill();
  eq(got, ["live1"], "from base"); eq(fromClone, [], "the folder itself is not 'other'");
});

for (const l of out) console.log(l);
