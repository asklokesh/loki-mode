import "./home-guard.ts";
// Builder 2 (plan 2026-12-09 sections 5, 8 and 9): managed worktrees, the bare mirror, the cleanup checks, the issue lease and per-run caps, on real
// git with local bare origins (a GitHub URL rewritten by this run's own GIT_CONFIG_GLOBAL), a git argv log (a PATH shim) and a throwaway HOME.
// Driven by tests/min/run-safety.sh (MW_SET=cleanup) and tests/min/one-line-goal.sh (MW_SET=mirror). Prints PASS/FAIL lines in the lib.sh format.
// New file: no fixture owns the managed-worktree legs (repo-record.ts owns the record API, control-hub.ts the Hub routes).
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.env.ROOT!, T = process.env.MW_T!, SET = process.env.MW_SET ?? "cleanup", GITLOG = process.env.MW_GITLOG!;
const ir = await import(`${ROOT}/loki-ts/src/commands/issues_run.ts`);
const rr = await import(`${ROOT}/loki-ts/src/util/repo_record.ts`);
const watch = await import(`${ROOT}/loki-ts/src/commands/issues_watch.ts`);
const ok = (d: string): void => { process.stdout.write(`  PASS: ${d}\n`); };
const bad = (d: string): void => { process.stdout.write(`  FAIL: ${d}\n`); };
const check = (c: boolean, d: string, why = ""): void => (c ? ok(d) : bad(why ? `${d} (${why})` : d));
const g = (cwd: string, ...a: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=mw", "-c", "user.email=mw@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gl = (): string[] => (existsSync(GITLOG) ? readFileSync(GITLOG, "utf8").split("\n").filter(Boolean) : []);
const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8);

// one origin per repository name, with main and a .gitignore that ignores node_modules/
function origin(name: string): string {
  const o = join(T, `${name}.git`), seed = join(T, `${name}-seed`);
  if (existsSync(o)) return o;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", o]);
  mkdirSync(seed, { recursive: true }); g(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "calc.ts"), "export const add = (a: number, b: number): number => a + b;\n"); writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
  g(seed, "add", "-A"); g(seed, "commit", "-q", "-m", "base"); g(seed, "remote", "add", "origin", o); g(seed, "push", "-q", "origin", "main");
  return o;
}
const gitconfig = process.env.GIT_CONFIG_GLOBAL!;
function rewrite(slug: string): string { const o = origin(slug.replace("/", "-")); g(T, "config", "--file", gitconfig, `url.${o}.insteadOf`, `https://github.com/${slug}.git`); return o; }
function mirror(slug: string): { base: { kind: "mirror"; git: string; record: string }; sha: string } {
  rewrite(slug);
  const m = ir.mirrorBase(slug);
  if (!m.ok) throw new Error(m.error);
  return { base: m.base, sha: m.sha };
}
// a managed worktree with one committed change; push: put its branch on origin
function made(b: { kind: "mirror" | "checkout"; git: string; record: string }, sha: string, push: boolean): { wt: string; id: string; branch: string } {
  const id = ir.freshRunId(), wt = ir.addManaged(b, id, sha).path, branch = `loki/${id}`;
  writeFileSync(join(wt, "calc.ts"), readFileSync(join(wt, "calc.ts"), "utf8") + `export const mul${id.slice(-4)} = 1;\n`);
  g(wt, "commit", "-qam", "change");
  if (push) g(wt, "push", "-q", "origin", branch);
  return { wt, id, branch };
}
const PR = "https://github.com/acme/fixture/pull/1";

if (SET === "cleanup") {
  const { base, sha } = mirror("acme/fixture");
  const rec = base.record;
  check(existsSync(join(rec, "mirror.git")) && g(join(rec, "mirror.git"), "config", "--get-all", "remote.origin.fetch") === "+refs/heads/*:refs/remotes/origin/*" && g(join(rec, "mirror.git"), "rev-parse", "--is-bare-repository") === "true",
    "MW mirror: mirror.git is a bare clone fetching +refs/heads/*:refs/remotes/origin/* (never --mirror)");
  check(!JSON.stringify(g(join(rec, "mirror.git"), "config", "--get", "remote.origin.url")).includes("@"), "MW mirror: the mirror's origin URL carries no userinfo or token");
  // removed: pushed, PR, clean (an excluded .loki/ and an ignored node_modules/ are present: a plain worktree remove still takes them)
  const a = made(base, sha, true);
  mkdirSync(join(a.wt, ".loki", "runs", a.id), { recursive: true }); writeFileSync(join(a.wt, ".loki", "runs", a.id, "x.json"), "{}\n");
  mkdirSync(join(a.wt, "node_modules", "dep"), { recursive: true }); writeFileSync(join(a.wt, "node_modules", "dep", "i.js"), "1\n");
  const ca = ir.managedCleanup({ record: rec, base: base.git, wt: a.wt, branch: a.branch, prUrl: PR });
  check(ca.removed === true && !existsSync(a.wt) && !g(base.git, "worktree", "list", "--porcelain").includes(a.wt) && g(base.git, "rev-parse", "--verify", `refs/heads/${a.branch}`).length === 40,
    "MW cleanup: a pushed, clean run with a pull request is removed (with its excluded .loki/ and ignored node_modules/), git no longer lists it, the local branch stays", JSON.stringify(ca));
  // refusals, each with its reason, each leaving the folder in place
  const leg = (label: string, o: Parameters<typeof ir.managedCleanup>[0], want: string, stays: string): void => {
    const r = ir.managedCleanup(o);
    check(r.removed === false && "reason" in r && r.reason === want && existsSync(stays), `MW cleanup refuses ${label}: kept, reason ${want}`, JSON.stringify(r));
  };
  const outside = join(T, "outside-wt"); g(base.git, "worktree", "add", "-q", "-b", "loki/outside", outside, sha);
  leg("a worktree outside <record>/worktrees", { record: rec, base: base.git, wt: outside, branch: "loki/outside", prUrl: PR }, "not_managed", outside);
  const user = join(T, "user-checkout"); execFileSync("git", ["clone", "-q", origin("acme-fixture"), user]);
  leg("a user checkout", { record: rec, base: base.git, wt: user, branch: "main", prUrl: PR }, "not_managed", join(user, "calc.ts"));
  leg("a user checkout named as the base", { record: rec, base: user, wt: user, branch: "main", prUrl: PR }, "not_managed", join(user, "calc.ts"));
  const target = made(base, sha, true), link = join(rec, "worktrees", "e10-20990101T000000Z-1111"); symlinkSync(target.wt, link);
  leg("a symbolic link under <record>/worktrees", { record: rec, base: base.git, wt: link, branch: target.branch, prUrl: PR }, "not_managed", target.wt);
  const plain = join(rec, "worktrees", "e10-20990101T000000Z-2222"); mkdirSync(plain); writeFileSync(join(plain, "keep.txt"), "mine\n");
  leg("a folder git does not list as a worktree", { record: rec, base: base.git, wt: plain, branch: "loki/x", prUrl: PR }, "not_managed", join(plain, "keep.txt"));
  const np = made(base, sha, true);
  leg("a run with no pull request", { record: rec, base: base.git, wt: np.wt, branch: np.branch, prUrl: null }, "no_pr", np.wt);
  const up = made(base, sha, false);
  leg("a branch not on origin", { record: rec, base: base.git, wt: up.wt, branch: up.branch, prUrl: PR }, "not_pushed", up.wt);
  const df = made(base, sha, true); writeFileSync(join(df.wt, "calc.ts"), readFileSync(join(df.wt, "calc.ts"), "utf8") + "export const late = 2;\n"); g(df.wt, "commit", "-qam", "after push");
  leg("a worktree ahead of origin's copy of its branch", { record: rec, base: base.git, wt: df.wt, branch: df.branch, prUrl: PR }, "push_differs", df.wt);
  const dt = made(base, sha, true); writeFileSync(join(dt.wt, "calc.ts"), "// edited, not committed\n");
  leg("a dirty tracked file", { record: rec, base: base.git, wt: dt.wt, branch: dt.branch, prUrl: PR }, "dirty", join(dt.wt, "calc.ts"));
  const du = made(base, sha, true); writeFileSync(join(du.wt, "notes.txt"), "untracked\n");
  leg("an untracked file", { record: rec, base: base.git, wt: du.wt, branch: du.branch, prUrl: PR }, "dirty", join(du.wt, "notes.txt"));
  // finishManaged: a FAILED run keeps its worktree and says why; a pushed run with a pull request is removed; both get one end line and a copy
  const host = (await import(`${ROOT}/loki-ts/src/util/outbox.ts`)).rawHostId();
  const startLine = (w: { wt: string; id: string; branch: string }, n: number): void => rr.appendRun(rec, { ev: "start", run_id: w.id, host_id: host, source_id: "0000000000000000", path: w.wt, kind: "managed", issue: n, branch: w.branch, started_at: new Date().toISOString() });
  const events = (w: { wt: string; id: string }, ev: object[]): void => { const d = join(w.wt, ".loki", "runs", w.id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "events.jsonl"), ev.map((e) => JSON.stringify(e)).join("\n") + "\n"); writeFileSync(join(d, "receipt.json"), "{}\n"); };
  const fl = made(base, sha, false); startLine(fl, 41); events(fl, [{ type: "run.started", data: {} }, { type: "run.completed", data: { verdict: "FAILED" } }]);
  const ff = ir.finishManaged(base, fl.wt, fl.id, { deepPids: () => [] });
  const endOf = (id: string) => rr.listRuns(rec).find((x: { start: { run_id: string } }) => x.start.run_id === id)?.end ?? null;
  const fe = endOf(fl.id);
  check(ff.worktree === "kept" && existsSync(fl.wt) && /^Worktree: kept at .* \(branch loki\/e10-[^)]+\): no pull request was opened \(no_pr\)/.test(ff.line) && fe?.worktree === "kept" && fe?.kept_reason === "no_pr" && fe?.verdict === "FAILED"
    && existsSync(join(rec, "runs", fl.id, "events.jsonl")) && g(fl.wt, "symbolic-ref", "--short", "HEAD") === fl.branch,
    "MW finish: a FAILED run keeps its worktree on its branch, says why, and its one end line records kept / no_pr; the run dir is copied to <record>/runs", `${ff.line} ${JSON.stringify(fe)}`);
  const fp = made(base, sha, true); startLine(fp, 42); events(fp, [{ type: "run.started", data: {} }, { type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  const fpr = ir.finishManaged(base, fp.wt, fp.id, { deepPids: () => [] }), fpe = endOf(fp.id);
  check(fpr.worktree === "removed" && !existsSync(fp.wt) && fpe?.worktree === "removed" && fpe?.kept_reason === null && fpe?.pushed === true && fpe?.pr_url === PR && fpe?.copy === `runs/${fp.id}` && existsSync(join(rec, "runs", fp.id, "receipt.json")),
    "MW finish: a pushed run with a pull request is removed, its receipt is in <record>/runs/<run id>, its end line says removed and pushed", `${fpr.line} ${JSON.stringify(fpe)}`);
  check(rr.readIssue(rec, 41)?.status === "failed" && rr.readIssue(rec, 42)?.status === "pr_open" && rr.readIssue(rec, 42)?.pr_url === PR, "MW finish: the issue records read failed (no pull request) and pr_open (with its URL)", `${rr.readIssue(rec, 41)?.status} ${rr.readIssue(rec, 42)?.status}`);
  check(rr.listRuns(rec).filter((x: { start: { run_id: string } }) => x.start.run_id === fp.id).length === 1 && readFileSync(join(rec, "runs.jsonl"), "utf8").split("\n").filter((l) => l.includes(`"end"`) && l.includes(fp.id)).length === 1, "MW finish: exactly one end line per run");
  // a live deep verify defers removal to the detached reaper, which waits for it, then writes the end line
  const fd = made(base, sha, true); startLine(fd, 43); events(fd, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  let spawned: string[] = [];
  const fdr = ir.finishManaged(base, fd.wt, fd.id, { deepPids: () => [999999], spawn: (a: string[]) => { spawned = a; return 4242; } });
  check(fdr.worktree === "deferred" && existsSync(fd.wt) && endOf(fd.id) === null && spawned.includes("reap-managed") && spawned.includes(fd.wt) && spawned.at(-1) === "999999",
    "MW finish: a live deep verify defers the removal to a detached reaper (no end line yet)", `${fdr.line} ${spawned.join(" ")}`);
  let polls = 0;
  const rc = await ir.reapManaged([rec, base.git, fd.wt, fd.id, "999999"], { alive: () => polls++ < 2, sleep: async () => {} });
  check(rc === 0 && polls === 3 && !existsSync(fd.wt) && endOf(fd.id)?.worktree === "removed", "MW reaper: waits for the deep verify pid, then removes through the same checks and writes the end line", `rc ${rc} polls ${polls} ${JSON.stringify(endOf(fd.id))}`);
  check((await ir.reapManaged([join(T, "not-a-record"), base.git, fd.wt, fd.id])) === 2, "MW reaper: a record outside ~/.loki/repos is refused");
  // lead ruling 2: a continued draft pushes the draft's own branch (continue.json); cleanup compares that branch's remote tip, and an unreadable one keeps
  const cd = made(base, sha, false), draftBr = "loki/e10-20990101T000000Z-d0d0"; g(cd.wt, "push", "-q", "origin", `HEAD:refs/heads/${draftBr}`); startLine(cd, 44);
  events(cd, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  writeFileSync(join(cd.wt, ".loki", "runs", cd.id, "continue.json"), JSON.stringify({ pr_url: PR, branch: draftBr, head_sha: sha, base_sha: sha, holds: [], holds_from: "e10-20990101T000000Z-d0d0" }));
  const cdr = ir.finishManaged(base, cd.wt, cd.id, { deepPids: () => [] });
  check(cdr.worktree === "removed" && !existsSync(cd.wt) && endOf(cd.id)?.worktree === "removed", "MW continue: a continued draft's worktree is checked against the draft branch it pushed (continue.json), not loki/<run id>, and removed", `${cdr.line} ${JSON.stringify(endOf(cd.id))}`);
  const cu = made(base, sha, true); startLine(cu, 45); events(cu, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  writeFileSync(join(cu.wt, ".loki", "runs", cu.id, "continue.json"), "{not json");
  const cur = ir.finishManaged(base, cu.wt, cu.id, { deepPids: () => [] });
  check(cur.worktree === "kept" && existsSync(cu.wt) && endOf(cu.id)?.kept_reason === "branch_unknown", "MW continue: a pull request whose pushed branch cannot be read from the run directory keeps the worktree (branch_unknown)", `${cur.line} ${JSON.stringify(endOf(cu.id))}`);
  // lead ruling 5: ALREADY_SATISFIED with HEAD exactly at the base and a clean tree is removed; with a commit beyond the base it is kept
  const sat = (commit: boolean): { r: ReturnType<typeof ir.finishManaged>; w: { wt: string; id: string; branch: string } } => {
    const id = ir.freshRunId(), wt = ir.addManaged(base, id, sha).path, w = { wt, id, branch: `loki/${id}` };
    if (commit) { writeFileSync(join(wt, "calc.ts"), readFileSync(join(wt, "calc.ts"), "utf8") + "export const extra = 1;\n"); g(wt, "commit", "-qam", "beyond base"); }
    startLine(w, 46); events(w, [{ type: "stage.completed", stage: "intake", data: { base_sha: sha } }, { type: "run.completed", data: { verdict: "ALREADY_SATISFIED" } }]);
    return { r: ir.finishManaged(base, wt, id, { deepPids: () => [] }), w };
  };
  const s1 = sat(false), s2 = sat(true);
  check(s1.r.worktree === "removed" && !existsSync(s1.w.wt) && endOf(s1.w.id)?.worktree === "removed" && endOf(s1.w.id)?.pushed === null && /already-satisfied/.test(s1.r.line), "MW satisfied: an ALREADY_SATISFIED run at exactly its base with a clean tree is removed (end line removed, pushed null)", `${s1.r.line} ${JSON.stringify(endOf(s1.w.id))}`);
  check(s2.r.worktree === "kept" && existsSync(s2.w.wt) && endOf(s2.w.id)?.kept_reason === "no_pr", "MW satisfied: an ALREADY_SATISFIED run with a commit beyond its base is kept (no_pr)", `${s2.r.line} ${JSON.stringify(endOf(s2.w.id))}`);
  // lead ruling 6: a run whose copy in <record>/runs cannot be made keeps its worktree (copy_failed) on every removal path: a pushed run with a pull
  // request, an ALREADY_SATISFIED run at its base, and the detached reaper; the end line is still written
  const cfPr = made(base, sha, true); startLine(cfPr, 47); events(cfPr, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  const cfSatId = ir.freshRunId(), cfSat = { wt: ir.addManaged(base, cfSatId, sha).path, id: cfSatId, branch: `loki/${cfSatId}` }; startLine(cfSat, 48);
  events(cfSat, [{ type: "stage.completed", stage: "intake", data: { base_sha: sha } }, { type: "run.completed", data: { verdict: "ALREADY_SATISFIED" } }]);
  const cfRp = made(base, sha, true); startLine(cfRp, 49); events(cfRp, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  chmodSync(join(rec, "runs"), 0o500);
  let cfOut: string[] = [];
  try {
    const r1 = ir.finishManaged(base, cfPr.wt, cfPr.id, { deepPids: () => [] }), r2 = ir.finishManaged(base, cfSat.wt, cfSat.id, { deepPids: () => [] });
    await ir.reapManaged([rec, base.git, cfRp.wt, cfRp.id], { alive: () => false, sleep: async () => {} });
    cfOut = [r1.worktree, String(r1.reason), r2.worktree, String(r2.reason), /could not be copied/.test(r1.line) ? "words" : "nowords"];
  } finally { chmodSync(join(rec, "runs"), 0o700); }
  const survived = (w: { wt: string; id: string }): boolean => existsSync(join(w.wt, ".loki", "runs", w.id, "events.jsonl")) && existsSync(join(w.wt, ".loki", "runs", w.id, "receipt.json"));
  const cfEnds = [cfPr, cfSat, cfRp].map((w) => `${endOf(w.id)?.worktree}/${endOf(w.id)?.kept_reason}/${endOf(w.id)?.copy}`);
  check(cfOut.join(",") === "kept,copy_failed,kept,copy_failed,words" && [cfPr, cfSat, cfRp].every(survived) && cfEnds.every((e) => e === "kept/copy_failed/null"),
    "MW copy: with <record>/runs unwritable, a pushed run, an ALREADY_SATISFIED run and the reaper's run all keep their worktree and .loki/runs/<id> (copy_failed), each with its end line", `${cfOut} ${cfEnds}`);
  // lead ruling 7: the never-started exception and the reaper's hidden argv refuse a worktree that is not a direct child of <record>/worktrees of a
  // trusted base before anything is removed: a clean linked worktree of another repository survives both
  const other = join(T, "other-wt"); g(user, "worktree", "add", "-q", "-b", "other-branch", other, "HEAD");
  const otherCount = g(user, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
  const r7a = ir.finishManaged({ kind: "checkout", git: user, record: rec }, other, "e10-20990103T000000Z-7a7a", { deepPids: () => [] });
  const r7b = await ir.reapManaged([rec, user, other, "e10-20990103T000000Z-7b7b"], { alive: () => false, sleep: async () => {} });
  const r7c = ir.finishManaged(base, other, "e10-20990103T000000Z-7c7c", { deepPids: () => [] });
  check(existsSync(join(other, "calc.ts")) && g(user, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length === otherCount && r7a.reason === "not_managed" && r7c.reason === "not_managed" && r7b === 0,
    "MW gate: a clean linked worktree of another repository is never removed through finishManaged's never-started exception or the reaper's argv (not_managed, before anything is read or removed)", `${r7a.line} | ${r7c.line}`);
  // lead ruling 10: a partial copy (one file that cannot be read) is a failed copy: the worktree is kept (copy_failed)
  const pc = made(base, sha, true); startLine(pc, 50); events(pc, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  const locked = join(pc.wt, ".loki", "runs", pc.id, "locked.txt"); writeFileSync(locked, "x\n"); chmodSync(locked, 0o000);
  let pcr: ReturnType<typeof ir.finishManaged>; try { pcr = ir.finishManaged(base, pc.wt, pc.id, { deepPids: () => [] }); } finally { try { chmodSync(locked, 0o600); } catch { /* removed with the worktree */ } }
  check(pcr.worktree === "kept" && pcr.reason === "copy_failed" && existsSync(pc.wt) && endOf(pc.id)?.kept_reason === "copy_failed", "MW copy: a partial copy of the run directory (one unreadable file) keeps the worktree (copy_failed)", `${pcr.line}`);
  // lead ruling 12: a live deep verify whose reaper cannot be started keeps the worktree (verify_running), never removed under it
  const vr = made(base, sha, true); startLine(vr, 51); events(vr, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "VERIFIED" } }]);
  const vrr = ir.finishManaged(base, vr.wt, vr.id, { deepPids: () => [process.pid], spawn: () => null });
  check(vrr.worktree === "kept" && vrr.reason === "verify_running" && existsSync(vr.wt) && endOf(vr.id)?.kept_reason === "verify_running", "MW reaper: a deep verify still running whose reaper cannot be started keeps the worktree (verify_running)", `${vrr.line}`);
  // a run that is BLOCKED on a question goes on in its own worktree when it is answered: kept (waits_for_answer) though its draft is pushed, and it says how to answer
  const qa = made(base, sha, true); startLine(qa, 52); events(qa, [{ type: "pr.opened", data: { url: PR } }, { type: "run.completed", data: { verdict: "SPEC_CONFLICT" } }]);
  const qar = ir.finishManaged(base, qa.wt, qa.id, { deepPids: () => [] });
  check(qar.worktree === "kept" && qar.reason === "waits_for_answer" && existsSync(join(qa.wt, ".loki", "runs", qa.id, "events.jsonl")) && endOf(qa.id)?.kept_reason === "waits_for_answer" && qar.line.includes(`loki answer ${qa.id} `), "MW answer: a run that waits for an answer keeps its worktree although its draft is on origin (waits_for_answer), and the line says how to answer", `${qar.line} ${JSON.stringify(endOf(qa.id))}`);
  // never --force, never rm, never branch -D on a managed path
  const removes = gl().filter((l) => / worktree remove /.test(` ${l} `));
  check(removes.length >= 3 && removes.every((l) => !/(^| )(--force|-f)( |$)/.test(l)) && !gl().some((l) => / branch -D /.test(` ${l} `)), "MW cleanup: every git worktree remove ran without --force, and no branch was deleted", removes.join(" | "));
  // a fetch keeps every local loki/* branch (also one deleted on origin)
  const before = g(base.git, "for-each-ref", "--format=%(refname)", "refs/heads/loki/").split("\n").filter(Boolean);
  g(origin("acme-fixture"), "branch", "-D", np.branch);
  const again = watch.ensureMirror(rec, "https://github.com/acme/fixture.git");
  const after = g(base.git, "for-each-ref", "--format=%(refname)", "refs/heads/loki/").split("\n").filter(Boolean);
  check(again.ok && before.length >= 5 && JSON.stringify(after) === JSON.stringify(before) && !g(base.git, "for-each-ref", "refs/remotes/origin/").includes(np.branch), "MW mirror: a fetch with prune keeps every local loki/* branch (also one deleted on origin), pruning only origin's copies", `${before.length} -> ${after.length}`);
  // worktree_prep.py: ~/.loki/repos is 0700 and a bare base works as the source
  const wp = join(ROOT, "autonomy", "lib", "worktree_prep.py"), home2 = join(T, "wp-home"), dest = join(T, "wp-wt");
  mkdirSync(home2);
  const out = execFileSync("python3", ["-I", wp, base.git, dest, "loki/wp-test", "--base", sha], { encoding: "utf8", env: { ...process.env, HOME: home2 } });
  const made2 = JSON.parse(out.trim().split("\n").pop()!) as { path?: string; left_out_changes?: number; deps?: string };
  check(mode(join(home2, ".loki", "repos")) === "700" && mode(join(home2, ".loki")) === "700", "MW worktree_prep: creates ~/.loki and ~/.loki/repos with mode 0700", `${mode(join(home2, ".loki"))} ${mode(join(home2, ".loki", "repos"))}`);
  check(made2.path === dest && made2.left_out_changes === 0 && made2.deps === "none" && g(dest, "rev-parse", "HEAD") === sha, "MW worktree_prep: a bare mirror as the source gives a worktree at the base, nothing left out, no deps to copy", out.trim());
}
if (SET === "serialize-child") { // one of two starters at once: a fetch of the shared mirror (the git shim sleeps inside fetch and logs its span)
  const r = watch.ensureMirror(process.env.MW_REC!, "https://github.com/acme/fixture.git");
  process.stdout.write(r.ok ? "SER-OK\n" : `SER-ERR ${r.error}\n`);
  process.exit(0);
}

if (SET === "mirror") {
  rewrite("acme/fixture");
  const env = process.env, host = (await import(`${ROOT}/loki-ts/src/util/outbox.ts`)).rawHostId();
  const { processStartTime } = await import(`${ROOT}/loki-ts/src/util/run_pid.ts`);
  // where=checkout: the user's checkout is on a feature branch with an unpushed commit, an uncommitted edit and an untracked file
  const user = join(T, "user"); execFileSync("git", ["clone", "-q", "https://github.com/acme/fixture.git", user], { env });
  const mainSha = g(user, "rev-parse", "origin/main");
  g(user, "checkout", "-q", "-b", "feature/x"); writeFileSync(join(user, "feature.txt"), "mine\n"); g(user, "add", "feature.txt"); g(user, "commit", "-q", "-m", "unpushed");
  writeFileSync(join(user, "calc.ts"), readFileSync(join(user, "calc.ts"), "utf8") + "// my uncommitted edit\n"); writeFileSync(join(user, "scratch.txt"), "untracked\n");
  const state = (): string => [g(user, "rev-parse", "HEAD"), g(user, "symbolic-ref", "--short", "HEAD"), g(user, "status", "--porcelain=v1", "--untracked-files=all"), g(user, "stash", "list"), readFileSync(join(user, "calc.ts"), "utf8"), readFileSync(join(user, "scratch.txt"), "utf8"),
    g(user, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/").split("\n").filter((l) => !l.startsWith("refs/heads/loki/")).join(",")].join("|");
  const before = state();
  const cb = ir.checkoutBase(user), st = ir.freshStart(cb);
  const made = st.ok ? ir.addManaged(cb, ir.freshRunId(), st.sha, { prep: true }) : null;
  check(st.ok && st.sha === mainSha && st.ref === "origin/main" && !!made && g(made.path, "rev-parse", "HEAD") === mainSha && !existsSync(join(made.path, "feature.txt")) && !readFileSync(join(made.path, "calc.ts"), "utf8").includes("uncommitted"),
    "MW base: a worktree started from a user checkout on a feature branch is based on origin's default branch, never its HEAD, unpushed commit or edits", JSON.stringify({ st, made }));
  check(state() === before && made!.leftOut === 2, "MW base: the user's HEAD, branch, branches, status, stash and file bytes are unchanged, and the 2 left-out changes are counted", `${made?.leftOut}`);
  check(!!made && made.path.startsWith(join(cb.record, "worktrees") + "/") && !made.path.startsWith((await import("node:os")).tmpdir()), "MW base: the worktree is under <record>/worktrees, not the OS temp dir", made?.path ?? "");
  // two starters on one base serialize on mirror.lock: their fetches never overlap
  const m = ir.mirrorBase("acme/fixture"); if (!m.ok) throw new Error(m.error);
  const rec = m.base.record, spans = join(T, "fetch-spans.log");
  writeFileSync(spans, "");
  const kid = (): Promise<string> => new Promise((res) => { let o = ""; const c = spawn(process.execPath, ["--no-env-file", "--config=/dev/null", join(ROOT, "tests", "min", "fixtures", "managed-worktrees.ts")], { env: { ...env, MW_SET: "serialize-child", MW_REC: rec, MW_FETCH_SLEEP: "1", MW_SPANS: spans }, stdio: ["ignore", "pipe", "pipe"] }); c.stdout.on("data", (d) => { o += d; }); c.stderr.on("data", (d) => { o += d; }); c.on("exit", () => res(o.trim())); });
  const outs = await Promise.all([kid(), kid()]);
  const sp = readFileSync(spans, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ").map(Number)).filter((x) => x.length === 2).sort((x, y) => x[0]! - y[0]!);
  check(outs.every((o) => o === "SER-OK") && sp.length === 2 && sp[0]![1]! <= sp[1]![0]!, "MW lock: two starters on one mirror serialize on mirror.lock (the second fetch starts after the first ends)", `${outs.join(",")} ${JSON.stringify(sp)}`);
  // a batch: two issues each get their own worktree, the lease (held by the child for its run), and their own cap
  const gh = (a: string[]) => { const j = (o: unknown) => ({ rc: 0, stdout: JSON.stringify(o), stderr: "" }); return a[0] === "issue" && a[1] === "view" ? j({ number: Number(a[2]), title: `t${a[2]}`, body: "", labels: [] }) : j([]); };
  const seen: { ref: string; cwd: string; id: string; cap: string | undefined; ledger: string | undefined; end: string | undefined; iso: string | undefined; leaseLive: boolean; resolved: number }[] = [];
  const { resolveCap } = await import(`${ROOT}/loki-ts/src/e10ext/budget_cap.ts`);
  let live = 0, peak = 0;
  const runner = async (ref: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    live++; peak = Math.max(peak, live);
    const cwd = opts.cwd!, id = opts.env?.[ir.PRESET_RUN_ENV] ?? "", runDir = join(cwd, ".loki", "runs", id);
    mkdirSync(runDir, { recursive: true });
    const sess = ir.recordSession({ repoDir: cwd, runId: id, runDir, task: ref, isIssue: true, parentEnds: opts.env?.[ir.RECORD_END_ENV] === "parent" });
    if (sess && !("refused" in sess)) sess.start(`loki/${id}`);
    const n = Number(ref.split("#")[1]), childCap = resolveCap(null, cwd, { ...env, ...opts.env });
    await new Promise((r) => setTimeout(r, 150));
    seen.push({ ref, cwd, id, cap: opts.env?.LOKI_BUDGET_LIMIT, ledger: opts.env?.LOKI_BUDGET_LEDGER, end: opts.env?.[ir.RECORD_END_ENV], iso: opts.env?.LOKI_ISOLATED_WORKTREE, leaseLive: rr.readLease(rec, n)?.live === true && rr.readLease(rec, n)?.lease.run_id === id, resolved: "usd" in childCap ? childCap.usd : -1 });
    writeFileSync(join(runDir, "events.jsonl"), JSON.stringify({ type: "run.completed", data: { verdict: "FAILED" } }) + "\n");
    if (sess && !("refused" in sess)) sess.end({ verdict: "FAILED", prUrl: null });
    live--;
    return { rc: 1, output: "stub run", verdict: "FAILED", costUsd: 1.5, runId: id };
  };
  const quiet = { out: () => {}, err: () => {}, sleep: async () => {}, estimate: () => ({ ok: false, reason: "stub" }) };
  const startOne = async (numbers: number[], parallel: number, capUsd: number, extraEnv: NodeJS.ProcessEnv) => ir.startMany({ repoDir: rec, slug: "acme/fixture", numbers, label: null, noPr: true, capUsd, parallel, env: { ...env, ...extraEnv }, managed: m.base, inject: { gh, runner, ...quiet } });
  await startOne([11, 12], 2, 4, { LOKI_START_RUN_CAP_USD: "2" });
  const b2 = seen.splice(0);
  const wts = b2.map((x) => x.cwd);
  check(b2.length === 2 && new Set(wts).size === 2 && b2.every((x) => x.cwd === join(rec, "worktrees", x.id) && ir.RUN_ID_RE.test(x.id) && x.iso === "1" && x.end === "parent") && peak === 2,
    "MW batch: two issues run at once, each in its own worktree <record>/worktrees/<run id> named after the run id its child is told", JSON.stringify(b2));
  check(b2.every((x) => x.leaseLive), "MW batch: each child holds its own issue's lease while it runs", JSON.stringify(b2.map((x) => x.leaseLive)));
  check(b2.every((x) => x.cap === "2.00" && x.ledger === "" && x.resolved === 2), "MW batch: LOKI_START_RUN_CAP_USD reaches each child as its own cap (resolveCap reads $2 from the child env) and no child shares a ledger", JSON.stringify(b2.map((x) => [x.cap, x.ledger, x.resolved])));
  const runs = rr.listRuns(rec).filter((x: { start: { issue: number | null } }) => x.start.issue === 11 || x.start.issue === 12);
  check(runs.length === 2 && runs.every((x: { end: { worktree: string; kept_reason: string | null } | null }) => x.end?.worktree === "kept" && x.end?.kept_reason === "no_pr") && rr.readLease(rec, 11) === null && rr.readLease(rec, 12) === null
    && wts.every((w) => existsSync(w)) && readdirSync(join(rec, "runs")).filter((d) => b2.some((x) => x.id === d)).length === 2,
    "MW batch: each run has one start and one end line (kept, no_pr: a failed run keeps its worktree), its run dir copied, and both leases released", JSON.stringify(runs.map((x: { end: unknown }) => x.end)));
  // the shared total, kept by reservation: per run $2, $5 in all, three at once: caps 2, 2 and 1; one at a time after $1.50 each: 2, 2, 2
  await startOne([21, 22, 23], 3, 5, { LOKI_START_RUN_CAP_USD: "2" });
  const c3 = seen.splice(0).map((x) => x.cap).sort();
  await startOne([31, 32, 33], 1, 5, { LOKI_START_RUN_CAP_USD: "2" });
  const c1 = seen.splice(0).map((x) => x.cap);
  check(JSON.stringify(c3) === JSON.stringify(["1.00", "2.00", "2.00"]) && JSON.stringify(c1) === JSON.stringify(["2.00", "2.00", "2.00"]), "MW caps: the total is kept by reservation (2, 2, 1 at once; 2, 2, 2 one at a time after $1.50 each), never by a shared ledger a sibling's spend could exhaust", `${c3} / ${c1}`);
  // without LOKI_START_RUN_CAP_USD: the old shared ledger and one total cap
  await startOne([41, 42], 2, 4, {});
  const old = seen.splice(0);
  check(old.length === 2 && old.every((x) => x.cap === undefined && x.ledger === undefined), "MW caps: with no per-run cap no child gets a cap or ledger of its own (the batch keeps its one shared total, as before)", JSON.stringify(old.map((x) => [x.cap, x.ledger])));
  // NOCAP: `loki start <ref...> --parallel K` with no --max-cost (capUsd 0) and no LOKI_START_RUN_CAP_USD: no pool, no shared total, no ledger, every issue runs
  await startOne([43, 44], 2, 0, {});
  const nocap = seen.splice(0);
  check(nocap.length === 2 && nocap.every((x) => x.cap === undefined && x.ledger === undefined && x.resolved === 0) && ir.runCapPool({}, 0) === null && ir.runCapPool({}, 5) === null
    && (await import(`${ROOT}/loki-ts/src/e10ext/budget_cap.ts`)).groupEnv({ HOME: "/h" }, 0, rec).LOKI_BUDGET_LIMIT === undefined, // the env every child gets: no cap, no ledger
    "MW NOCAP: no cap given: both issues run, no child gets LOKI_BUDGET_LIMIT or a ledger, resolveCap reads no cap, and no CapPool is made", JSON.stringify(nocap.map((x) => [x.ref, x.cap, x.ledger, x.resolved])));
  { // NOCAP capMeter: with no cap (LOKI_E10_MAX_COST_USD 0) an inherited LOKI_BUDGET_LEDGER, usable or not, never reads as over; with a cap, an unusable one still fails closed
    const bc = await import(`${ROOT}/loki-ts/src/e10ext/budget_cap.ts`), noop = () => {};
    const good = join(T, "nocap-ledger.jsonl"); writeFileSync(good, JSON.stringify({ pid: 1, usd: 99 }) + "\n");
    const bad = join(T, "nocap-not-a-dir", "x", "ledger"); writeFileSync(join(T, "nocap-not-a-dir"), "file");
    const reserved = (part: string) => bc.capMeter(noop, {
      LOKI_E10_MAX_COST_USD: "1", LOKI_PROGRAM_PART_LIMIT: part, LOKI_BUDGET_LEDGER: join(T, "reserve.jsonl"),
    });
    const tiny = reserved(String(1e-7)), priced = reserved("0.50");
    const emit = priced.emit as (...a: any[]) => void;
    emit("cost", "implement", { usd: 0 });
    const zero = priced.remaining();
    emit("cost", "implement", { usd: null });
    check(tiny.remaining() === 1e-7 && reserved("unset").over() && zero === 0.5 && priced.over() && priced.remaining() === 0,
      "MW caps: a tiny share survives string conversion, invalid and unmeasured shares stop, measured zero stays zero", JSON.stringify([tiny.remaining(), zero, priced.remaining()]));
    const active = reserved("0.25");
    (active.emit as (...a: any[]) => void)("cost", "implement", { usd: 0.25 });
    const full = bc.capMeter(noop, { LOKI_E10_MAX_COST_USD: "5", LOKI_BUDGET_LEDGER: good });
    check(priced.costStop() === "unpriced" && reserved("unset").costStop() === "ledger"
      && active.costStop() === "share" && full.costStop() === "cost" && !reserved("1").over(),
      "MW caps: a missing price, broken record, reserved share and whole budget produce distinct stops", JSON.stringify([priced.costStop(), active.costStop(), full.costStop()]));
    const cl = await import(`${ROOT}/loki-ts/src/util/child_ledger.ts`);
    const sub = join(T, "child-meter"), env = {
      LOKI_E10_MAX_COST_USD: "5", LOKI_PROGRAM_PART_LIMIT: "2", LOKI_BUDGET_LEDGER: join(T, "child-meter.jsonl")
    };
    mkdirSync(join(sub, "metrics"), { recursive: true });
    const childFile = join(sub, "metrics", "child-sessions.jsonl");
    const child = (run_id: string, usd: number | null) => JSON.stringify({ run_id, usd, output_tokens: 2, ...(usd === null && { cost_status: "unmeasured" }) }) + "\n";
    writeFileSync(childFile, child("other", null) + child("job", 0.5));
    const limit = bc.capMeter(noop, env, undefined, cl.childSpendDelta(sub, "job"));
    const left = limit.remaining();
    writeFileSync(childFile, child("job", 0.25) + child("job", null), { flag: "a" });
    const marker = reserved("0.5");
    (marker.emit as (...a: any[]) => void)("cost", "implement", { source: "cli-invoker-unmetered", usd: 0 });
    check(left === 2 && limit.costStop() === "unpriced" && limit.remaining() === 0 && limit.over()
      && bc.ledgerSum(env.LOKI_BUDGET_LEDGER) === 0.25 && marker.costStop() === "unpriced",
      "MW caps: a missing child price or unmetered zero stops a share without losing or repeating any known charge",
      JSON.stringify([left, limit.costStop(), limit.remaining(), marker.costStop(), bc.ledgerSum(env.LOKI_BUDGET_LEDGER)]));
    // These are the same tool-less requests the worker makes at seal, after the last ordinary stage boundary.
    const savedRun = process.env.LOKI_E10_RUN_ID;
    try {
      process.env.LOKI_E10_RUN_ID = "job";
      const childMeter = (id: string, share: number, limit = 5) => {
        const root = join(T, "seal-" + id), ledger = root + ".ledger";
        const meter = bc.capMeter(noop, { LOKI_E10_MAX_COST_USD: String(limit), LOKI_PROGRAM_PART_LIMIT: String(share), LOKI_BUDGET_LEDGER: ledger }, undefined, cl.childSpendDelta(root, "job"));
        const sent: number[] = [];
        const ask = cl.withChildLedger(async (amount: number | null, failure = false) => {
          sent.push(sent.length + 1);
          await Promise.resolve();
          return { exitCode: failure ? 1 : 0, stdout: JSON.stringify({ total_cost_usd: amount, is_error: failure, usage: { input_tokens: 1, output_tokens: 1 } }) };
        }, root, "issue-acceptance");
        const batch = (...calls: [number | null, boolean?][]) => cl.withChildBudget(meter.remaining, () => Promise.allSettled(calls.map((a) => ask(...a))));
        return { meter, root, sent, batch, sum: () => bc.ledgerSum(ledger) };
      };
      const first = childMeter("parallel", 0.5);
      const settled = await first.batch([0], [0.25, true], [0.25], [1]);
      check(first.sent.length === 3 && settled[3]?.status === "rejected" && first.sum() === 0.5 && first.meter.costStop() === "share" && first.sum() === 0.5,
        "MW child cap: measured zero continues, a priced failure counts, and an exact share stops the queued request without double billing");
      const resumed = childMeter("parallel", 2, 0.75);
      await resumed.batch([0.25], [1]);
      check(resumed.sent.length === 1 && resumed.sum() === 0.75 && resumed.meter.costStop() === "cost",
        "MW child cap: restart keeps the shared total and only adds new calls");
      const unknown = childMeter("missing", 2);
      await unknown.batch([0.125], [null], [1]);
      const retry = childMeter("missing", 2);
      await retry.batch([1]);
      check(unknown.sent.length === 2 && retry.sent.length === 0 && retry.sum() === 0.125 && retry.meter.costStop() === "unpriced",
        "MW child cap: missing prices stop the next call and retry, keeping the known amount");
      const torn = childMeter("partial", 2);
      await torn.batch([0.125]);
      writeFileSync(join(torn.root, "metrics", "child-sessions.jsonl"), '{"run_id":"job"', { flag: "a" });
      await torn.batch([1]);
      check(torn.sent.length === 1 && torn.sum() === 0.125 && torn.meter.costStop() === "unpriced",
        "MW child cap: an interrupted entry blocks more work without erasing paid calls");
      const exact = childMeter("decimal", 0.1);
      await exact.batch(...Array.from({ length: 11 }, (): [number] => [0.01]));
      check(exact.sent.length === 10 && exact.meter.remaining() === 0 && exact.meter.costStop() === "share",
        "MW child cap: ten cents spent a cent at a time cannot authorize another call", String(exact.sent.length));
      // Exercise the real provider gates using only a local CLI script and in-memory SDKs.
      const inv = await import(`${ROOT}/loki-ts/src/runner/sdk_invoker.ts`);
      const saved = { ...process.env };
      let alarm: ReturnType<typeof setTimeout> | undefined;
      try {
        for (const k of ["ANTHROPIC_API_KEY", "LOKI_SDK_OAUTH_DEV", "LOKI_E10_MAX_COST_USD"]) delete process.env[k];
        const model = "claude-haiku-4-5", args = (root: string) => ({ model, prompt: "small", system: "test", maxTokens: 200, timeoutMs: 5000, thinking: "off" as const, ledger: { lokiDir: root, phase: "reader" } });
        const routes = async () => {
          const cli = join(T, "budget-cli");
          process.env.LOKI_CLAUDE_CLI = cli;
          writeFileSync(cli, `#!/bin/sh
if [ "$1" = "--help" ]; then echo '  --max-budget-usd <n>'; exit; fi
test "$1" = "-p" || exit 1
while [ "$#" -gt 0 ] && [ "$1" != "--max-budget-usd" ]; do shift; done
printf '{"result":"%s","total_cost_usd":0.125,"usage":{"input_tokens":1}}\\n' "$2"
`, { mode: 0o700 });
          const cliPart = childMeter("cli", 0.25);
          const reads = await cl.withChildBudget(cliPart.meter.remaining, () => Promise.all([1,2,3].map(() => inv.toolLessViaCli(args(cliPart.root)))));
          check(reads[0]?.text === "0.25" && reads[1]?.text === "0.125" && reads[2]?.outcome === "budget" && cliPart.sum() === 0.25,
            "MW child cap: Claude print calls see each live residual and the queued third request is blocked", JSON.stringify(reads));
          const noFlag = join(T, "without-flag");
          writeFileSync(noFlag, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "  --print"; else printf "%s" "$*"; fi\n', { mode: 0o700 });
          const passthrough = (argv: string[]) => cl.withChildBudget(() => 0.5, () => cl.runChildCli(argv));
          const foreign = await passthrough([noFlag, "-p", "hello"]);
          process.env.LOKI_CLAUDE_CLI = noFlag;
          const unsupported = await passthrough([noFlag, "-p", "hello"]);
          check(foreign.stdout === "-p hello" && unsupported.stdout === "-p hello",
            "MW child cap: no Claude budget flag for another reader or a CLI that does not advertise it");
          process.env.LOKI_CLAUDE_CLI = cli;
          inv.__resetSdkClientForTests();
          inv.__setToolLessBackoffForTests(() => 0);
          const budgets: unknown[] = [];
          inv.__setToolLessQueryForTests(async function* (q: { options: Record<string, unknown> }) {
            budgets.push(q.options.maxBudgetUsd);
            if (budgets.length > 1) throw Object.assign(new Error("rate limit"), { status: 429 });
            yield { type: "result", subtype: "success", result: "yes", total_cost_usd: 0.125, usage: { input_tokens: 1 } };
          });
          const agent = childMeter("agent", 0.1250001);
          await cl.withChildBudget(agent.meter.remaining, () => Promise.all([1,2,3].map(() => inv.toolLessCall(args(agent.root)))));
          check(budgets.length === 2 && budgets[0] === 0.1250001 && budgets[1] === 0.1250001 - 0.125 && agent.sum() === 0.125 && agent.meter.costStop() === "unpriced",
            "MW child cap: SDK receives the unrounded residue and a missing charge blocks retry", JSON.stringify(budgets));
          let calls = 0;
          inv.__setTokenCounterForTests(async () => 1);
          inv.__setSdkClientForTests({ messages: { create: async () => ({ model, content: [{ type: "text", text: "yes" }], stop_reason: ++calls === 1 ? "max_tokens" : "end_turn", usage: { input_tokens: 100, output_tokens: 1 } }) } });
          const judge = childMeter("judge", 1);
          const replies: import("../../../loki-ts/src/runner/sdk_invoker.ts").ToolLessResult[] = await cl.withChildBudget(judge.meter.remaining, () => Promise.all([1,2].map(() => inv.toolLessCall(args(judge.root)))));
          check(calls === 3 && replies.length === 2 && replies.every(r => r.outcome.kind === "ok" && r.usd !== null) &&
            replies.reduce((sum, reply) => sum + (reply.usd ?? NaN), 0) === judge.sum(),
            "MW child cap: the API retry completes and queued requests report only their own costs", JSON.stringify([calls, replies, judge.sum()]));
          calls = 0;
          const tiny = childMeter("retry", 1e-7);
          const held = await cl.withChildBudget(tiny.meter.remaining, () => inv.toolLessCall(args(tiny.root)));
          check(calls === 1 && held.outcome.kind === "budget" && tiny.meter.costStop() === "share",
            "MW child cap: a priced truncation crossing the reservation cannot retry");
          calls = 0;
          inv.__setSdkClientForTests({ baseURL: "https://api.anthropic.com", messages: { create: async () => ({
            model, content: [{ type: "text", text: "ok" }], stop_reason: ++calls === 1 ? "refusal" : "end_turn", usage: { input_tokens: 100, output_tokens: 1 },
          }) } });
          const fallback = childMeter("fallback", 1);
          const retryResult = await cl.withChildBudget(fallback.meter.remaining, () => inv.toolLessCall({ ...args(fallback.root), model: "claude-opus-5" }));
          check(calls === 2 && retryResult.outcome.kind === "ok" && retryResult.usd === fallback.sum(),
            "MW child cap: API refusal fallback settles without reentering its queue", JSON.stringify([calls, retryResult, fallback.sum()]));
          let entered = 0, both!: () => void;
          const parallel = new Promise<void>((resolve) => { both = resolve; });
          await cl.withChildBudget(() => null, () => Promise.all([1,2].map(() => cl.budgetedChild(async () => { if (++entered === 2) both(); await parallel; }))));
          check(entered === 2, "MW child cap: uncapped readers still enter in parallel");
        };
        await Promise.race([routes(), new Promise<never>((_, reject) => { alarm = setTimeout(() => reject(new Error("child budget queue stalled")), 15000); })]);
      } finally {
        clearTimeout(alarm);
        inv.__resetSdkClientForTests(); inv.__setToolLessQueryForTests(null); inv.__setToolLessBackoffForTests(null); inv.__setTokenCounterForTests(null);
        for (const k of ["ANTHROPIC_API_KEY", "LOKI_SDK_OAUTH_DEV", "LOKI_E10_MAX_COST_USD", "LOKI_CLAUDE_CLI"]) {
          if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
        }
      }
    } finally {
      if (savedRun === undefined) delete process.env.LOKI_E10_RUN_ID; else process.env.LOKI_E10_RUN_ID = savedRun;
    }
    const ov = (cap: string, ledger: string) => bc.capMeter(noop as never, { LOKI_E10_MAX_COST_USD: cap, LOKI_BUDGET_LEDGER: ledger }).over();
    check([ov("0", good), ov("0", bad), ov("", bad), ov("5", bad), ov("5", good)].join() === "false,false,false,true,true",
      "MW NOCAP capMeter: no cap never stops for an inherited ledger (usable or unusable); a cap still stops at the ledger total and fails closed on an unusable ledger", [ov("0", good), ov("0", bad), ov("", bad), ov("5", bad), ov("5", good)].join());
  }
  // a live lease on an issue: that issue is not started and no worktree is made for it; the other issue runs
  const holder = rr.takeLease(rec, 51, "e10-20991231T000000Z-aaaa", join(T, "elsewhere"));
  const nWt = readdirSync(join(rec, "worktrees")).length;
  await startOne([51, 52], 2, 0, {});
  const l5 = seen.splice(0);
  check(holder.ok && l5.length === 1 && l5[0]!.ref.endsWith("#52") && readdirSync(join(rec, "worktrees")).length === nWt + 1 && rr.readLease(rec, 51)?.lease.run_id === "e10-20991231T000000Z-aaaa",
    "MW lease: an issue whose lease a live run holds is not started (no worktree, its holder's lease untouched); the other issue runs", JSON.stringify(l5.map((x) => x.ref)));
  check(/^Run e10-20991231T000000Z-aaaa is working on this now \(\S+, last seen 20\S+\), so nothing was started$/.test(ir.leaseHolderLine(rec, 51) ?? ""), "MW lease: the refusal names the holder's run and folder in plain words", ir.leaseHolderLine(rec, 51) ?? "");
  rr.releaseLease(rec, 51, "e10-20991231T000000Z-aaaa");
  // lead ruling 1: a later plain run's branch sweep in the user checkout never deletes a run branch the record still needs (started with no end line,
  // or ended with its worktree kept); a pushed and removed run's branch is swept as before
  const { sweepRunBranches } = await import(`${ROOT}/loki-ts/src/util/base_guard.ts`);
  const urec = ir.checkoutBase(user).record, keepIds = ["e10-20990102T000000Z-aaa1", "e10-20990102T000000Z-aaa2"], goneId = "e10-20990102T000000Z-aaa3";
  for (const id of [...keepIds, goneId]) { g(user, "branch", `loki/${id}`, mainSha); rr.appendRun(urec, { ev: "start", run_id: id, host_id: host, source_id: "0000000000000000", path: join(urec, "worktrees", id), kind: "managed", issue: null, branch: `loki/${id}`, started_at: new Date().toISOString() }); }
  rr.appendRun(urec, { ev: "end", run_id: keepIds[0]!, host_id: host, ended_at: new Date().toISOString(), verdict: "FAILED", pr_url: null, pushed: null, worktree: "kept", kept_reason: "no_pr", copy: null });
  rr.appendRun(urec, { ev: "end", run_id: goneId, host_id: host, ended_at: new Date().toISOString(), verdict: "VERIFIED", pr_url: PR, pushed: true, worktree: "removed", kept_reason: null, copy: null });
  const swEnv = { ...env }; delete swEnv.LOKI_KEEP_RUN_BRANCH;
  sweepRunBranches(user, swEnv);
  const has = (id: string): boolean => { try { g(user, "rev-parse", "--verify", "-q", `refs/heads/loki/${id}`); return true; } catch { return false; } };
  check(has(keepIds[0]!) && has(keepIds[1]!) && !has(goneId), "MW sweep: the branch sweep keeps a run branch whose record line is kept or has no end yet, and sweeps a pushed, removed run's branch as before", `${keepIds.map(has)} ${has(goneId)}`);
  // lead ruling 4: the commit identity of a managed run
  const ghStub = (out: string, code = 0) => () => ({ code, out });
  const inc = join(T, "inc.gitconfig"); writeFileSync(inc, "[user]\n\tname = Work Me\n\temail = me@work.example\n");
  const gcBefore = readFileSync(gitconfig, "utf8"); g(T, "config", "--file", gitconfig, `includeIf.gitdir:${user}/.path`, inc);
  const gcWith = readFileSync(gitconfig, "utf8"), ucfg = readFileSync(join(user, ".git", "config"), "utf8");
  const i1 = ir.managedIdentity(ir.checkoutBase(user), ghStub("", 1));
  check(i1.ok && i1.name === "Work Me" && i1.email === "me@work.example" && i1.env.GIT_AUTHOR_EMAIL === "me@work.example" && i1.env.GIT_COMMITTER_NAME === "Work Me" && readFileSync(gitconfig, "utf8") === gcWith && readFileSync(join(user, ".git", "config"), "utf8") === ucfg,
    "MW identity: a checkout-based run carries the checkout's effective identity (an includeIf for its folder) to the child as GIT_AUTHOR/COMMITTER, writing no config", JSON.stringify(i1));
  writeFileSync(gitconfig, gcBefore);
  const noId = join(T, "noid.gitconfig"); writeFileSync(noId, readFileSync(gitconfig, "utf8").replace(/\[user\][^[]*/, ""));
  process.env.GIT_CONFIG_GLOBAL = noId; rewrite("acme/ident"); g(T, "config", "--file", noId, `url.${origin("acme-ident")}.insteadOf`, "https://github.com/acme/ident.git");
  const mi = ir.mirrorBase("acme/ident"); if (!mi.ok) throw new Error(mi.error);
  const noIdBefore = readFileSync(noId, "utf8");
  const i3 = ir.managedIdentity(mi.base, ghStub("", 1));
  const i2 = ir.managedIdentity(mi.base, ghStub("octo-cat\t42"));
  check(!i3.ok && /set them with git config --global user.name/.test(i3.error), "MW identity: no identity anywhere and gh not signed in is refused in one plain sentence", JSON.stringify(i3));
  check(i2.ok && i2.source === "gh" && i2.name === "octo-cat" && i2.email === "42+octo-cat@users.noreply.github.com" && g(mi.base.git, "config", "--local", "user.email") === i2.email && readFileSync(noId, "utf8") === noIdBefore,
    "MW identity: a mirror run with no global identity takes the gh login and its noreply address, written only into Loki's mirror.git config", JSON.stringify(i2));
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  // lead rulings 8 and 9: same host, a live pid: a matching start time keeps the lease live past expires_at (a suspended run); an unknown start time
  // (written as such, or ps cannot answer now) is live until expires_at and then dead; a lease is never written with an empty pid_start
  const sl = spawn("sleep", ["60"]), spid = sl.pid!, sstart = processStartTime(spid)!;
  const writeL = (n: number, start: string, expiresIn: number): void => writeFileSync(join(rec, "issues", `${n}.lease`), JSON.stringify({ v: 1, host_id: host, pid: spid, pid_start: start, run_id: `e10-20990104T000000Z-${String(n).padStart(4, "0")}`, run_dir: join(T, "x"), heartbeat_at: new Date().toISOString(), expires_at: new Date(Date.now() + expiresIn).toISOString() }) + "\n");
  writeL(71, sstart, -600_000); writeL(72, rr.START_UNKNOWN, 600_000); writeL(73, rr.START_UNKNOWN, -1000);
  const l71 = rr.readLease(rec, 71)?.live, l72 = rr.readLease(rec, 72)?.live, l73 = rr.readLease(rec, 73)?.live, t71 = rr.takeLease(rec, 71, "e10-20990104T000000Z-ffff", join(T, "y")).ok;
  check(l71 === true && t71 === false && l72 === true && l73 === false, "MW lease: same host, the holder alive with its start time: live past expires_at and not taken; an unknown start time: live until expires_at, then dead", JSON.stringify([l71, t71, l72, l73]));
  writeL(74, sstart, 600_000);
  const savedPath = process.env.PATH; const nops = join(T, "nops"); mkdirSync(nops, { recursive: true }); symlinkSync((execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" })).trim(), join(nops, "git"));
  process.env.PATH = nops; // no ps: the start time cannot be read
  let l74: boolean | undefined, newStart = "";
  try { l74 = rr.readLease(rec, 74)?.live; const tk = rr.takeLease(rec, 75, "e10-20990104T000000Z-0075", join(T, "z")); newStart = tk.ok ? tk.lease.pid_start : "refused"; } finally { process.env.PATH = savedPath; }
  check(l74 === true && newStart === rr.START_UNKNOWN, "MW lease: with ps failing, a live holder's lease reads live (unknown, not dead) and a new lease is written with pid_start unknown, never empty", JSON.stringify([l74, newStart]));
  rr.releaseLease(rec, 75, "e10-20990104T000000Z-0075"); sl.kill();
  // a dead holder's lease is taken over: same host, a pid that has exited
  const dead = spawn("true"); const dpid = dead.pid!; await new Promise((r) => dead.on("exit", r));
  writeFileSync(join(rec, "issues", "61.lease"), JSON.stringify({ v: 1, host_id: host, pid: dpid, pid_start: "Mon Jan  1 00:00:00 2024", run_id: "e10-20990101T000000Z-dead", run_dir: join(T, "gone"), heartbeat_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString() }) + "\n");
  await startOne([61], 1, 0, {});
  const d6 = seen.splice(0);
  check(ir.leaseHolderLine(rec, 61) === null && d6.length === 1 && d6[0]!.leaseLive && rr.readLease(rec, 61) === null, "MW lease: a dead holder's lease (same host, its process gone) is taken over by the next start, which then releases it", JSON.stringify(d6));
}
process.stdout.write("MW-DONE\n");
