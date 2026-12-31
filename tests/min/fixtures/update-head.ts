import "./home-guard.ts";
// Update and check again (loki address <pr> --update, util/pr_lessons.ts respondToReview with update true): a pull request behind its target gets one
// run that merges the target into the branch, the existing VERIFIED gate, a fast-forward and a plain push. Everything here is a local bare repository
// (the stand-in host) and a stub run that writes its own receipt; no model, no network, no real pull request.
// Legs (a leg turns red only on its own plant):
//   U1 behind becomes a new head: a merge commit on top of the old head that holds the target, a new receipt of its own, one comment with the marker
//   U2 the old receipt is refused for the new head (it measures from the old tip)
//   U3 a run that is not VERIFIED pushes nothing and says the first error
//   U4 a conflict (the host says so) starts no run and pushes nothing; a conflict the run meets itself pushes nothing either
//   U4 a VERIFIED run that did not merge the target pushes nothing
//   U5 no forced push is ever given to git (every git argument is read)
//   U6 up to date: no run, no push, no comment
//   U7 the words are exactly one of the three sentences of updateWords
//   U8 a cut in the middle (the push fails) leaves nothing pushed and says not updated with the error
//   U9 a run that leaves its receipt in the repository's record only (a run works in a worktree of its own) updates the branch the same way
//   U10 a NOT PROVEN run is pushed only when its receipt was judged from the merge of the two with nothing of its own in it (judged_from), git says the same of its head, and every check that ran passed; the sentence says what the receipt reads
//   U13 the receipt as seal writes it (a hold's name is in `rule`): a check that failed before the merge too and a suite whose result could not be read do not stop the plain merge
//       and are named; a check only the merge made fail, a suite that did not run, or an open review does; the gate a deploy reads takes neither
//   U11 a target name that cleaning would change, and a pull request from a fork, start no run and push nothing
//   U12 what fails after the push is in the sentence, and a branch that moved is never called as it was
// Usage: HOME=<throwaway> bun update-head.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const HOME = join(TMP, "home");
mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const m = await import(`${ROOT}/loki-ts/src/util/pr_lessons.ts`);
const rr = await import(`${ROOT}/loki-ts/src/util/repo_record.ts`);
const { safeGit } = await import(`${ROOT}/loki-ts/src/util/safe_git.ts`);

const git = (dir: string, ...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const BARE = join(TMP, "o.git"), SEED = join(TMP, "seed");
mkdirSync(TMP, { recursive: true });
execFileSync("git", ["init", "-q", "--bare", "-b", "main", BARE]);
execFileSync("git", ["clone", "-q", BARE, SEED], { stdio: "ignore" });
git(SEED, "checkout", "-q", "-b", "main");
writeFileSync(join(SEED, "a.txt"), "one\n"); git(SEED, "add", "a.txt"); git(SEED, "commit", "-q", "-m", "first"); git(SEED, "push", "-q", "origin", "main");

/** One checkout of the pull request branch loki/e10-orig, one commit past main, pushed to the bare repository. */
function checkout(name: string): string {
  const dir = join(TMP, name);
  execFileSync("git", ["clone", "-q", BARE, dir], { stdio: "ignore" });
  git(dir, "checkout", "-q", "-B", "loki/e10-orig", "origin/main");
  writeFileSync(join(dir, "b.txt"), "mine\n"); git(dir, "add", "b.txt"); git(dir, "commit", "-q", "-m", "the change");
  git(dir, "push", "-q", "-f", "origin", "loki/e10-orig");
  mkdirSync(join(dir, ".loki", "runs", "e10-orig"), { recursive: true });
  writeFileSync(join(dir, ".loki", "runs", "e10-orig", "receipt.json"), JSON.stringify({ run_id: "e10-orig", verdict: "VERIFIED" }));
  return dir;
}
const mainMoves = (file: string, text: string): void => { git(SEED, "checkout", "-q", "main"); writeFileSync(join(SEED, file), text); git(SEED, "add", file); git(SEED, "commit", "-q", "-m", `main moves: ${file}`); git(SEED, "push", "-q", "origin", "main"); };

const only = { kind: "verify not proven", rule: "target merged in", detail: "the target merged in, and nothing in it is this run's" };
let n = 0; // run ids are never used twice
type Mode = "ok" | "not-verified" | "conflicts" | "no-merge" | "not-proven" | "not-proven-more";
/** The host (a gh stand-in) and the run (a stub that writes its own receipt) for one checkout. */
function world(dir: string, o: { mode: Mode; mergeable?: boolean | null; pushFails?: boolean | "after"; record?: boolean; base?: string; from?: string; mute?: boolean; held?: string; check?: string; seal?: Record<string, unknown> }) {
  const gitArgs: string[][] = [], pushes: string[][] = [], comments: string[] = []; let fixes = 0;
  const head = (): string => git(BARE, "rev-parse", "refs/heads/loki/e10-orig");
  const gh = async (args: string[]) => {
    const a = args.join(" "), J = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    if (a === "api repos/acme/calc/pulls/5") return J({ head: { ref: "loki/e10-orig", sha: head(), ...(o.from ? { repo: { full_name: o.from } } : {}) }, base: { ref: o.base ?? "main" }, state: "open", user: { login: "lokibot" }, mergeable: o.mergeable ?? true });
    if (a === "api --paginate repos/acme/calc/issues/5/comments") return J([{ id: 1, user: { login: "lokibot" }, body: "<!-- loki-receipt -->\n- Verify: `loki verify e10-orig`\n" }]);
    if (a.startsWith("api repos/acme/calc/compare/main...")) return J({ behind_by: Number(git(BARE, "rev-list", "--count", `${head()}..refs/heads/main`)), base_commit: { sha: git(BARE, "rev-parse", "refs/heads/main") } });
    if (a.startsWith("api -X POST repos/acme/calc/issues/5/comments")) { if (o.mute) return { code: 1, stdout: "", stderr: "the host takes no comment today" }; comments.push(args[args.length - 1]!.replace(/^body=/, "")); return J({}); }
    return { code: 1, stdout: "", stderr: `unexpected: ${a}` };
  };
  const vcs = (a: string[]): string => { gitArgs.push(a); return safeGit(dir, a); };
  const fix = async () => {
    fixes++;
    const pre = git(dir, "rev-parse", "HEAD"), id = `e10-new${++n}`;
    git(dir, "checkout", "-q", "-b", `loki/${id}`);
    let merged = true;
    if (o.mode === "no-merge") { writeFileSync(join(dir, "own.txt"), "other work\n"); git(dir, "add", "own.txt"); git(dir, "commit", "-q", "-m", "other work"); }
    else try { git(dir, "merge", "--no-edit", "refs/remotes/origin/main"); } catch { merged = false; try { git(dir, "merge", "--abort"); } catch { /* none to abort */ } }
    if (o.mode === "not-proven-more") { writeFileSync(join(dir, "own.txt"), "other work\n"); git(dir, "add", "own.txt"); git(dir, "commit", "-q", "--amend", "--no-edit"); }
    const tip = git(dir, "rev-parse", "HEAD"), unproven = o.mode.startsWith("not-proven");
    git(dir, "checkout", "-q", "loki/e10-orig");
    if (!merged) return { runId: id, outcome: "FAILED", receiptSha256: null };
    const sha = createHash("sha256").update(`${id}:${tip}`).digest("hex");
    const rec = rr.recordDir(rr.repoId(dir)), at = o.record ? join(rec, "worktrees", id) : dir;
    if (o.record) { mkdirSync(rec, { recursive: true }); rr.appendRun(rec, { ev: "start", run_id: id, host_id: "h", source_id: "s", path: at, kind: "managed", issue: null, branch: `loki/${id}`, started_at: new Date().toISOString() }); }
    mkdirSync(join(at, ".loki", "runs", id), { recursive: true });
    writeFileSync(join(at, ".loki", "runs", id, "receipt.json"), JSON.stringify({ run_id: id, verdict: unproven ? "NOT_PROVEN" : "VERIFIED", head_sha: tip, base_sha: pre, receipt_sha256: sha, ...(unproven ? { judged_from: { ours: pre, theirs: git(dir, "rev-parse", "refs/remotes/origin/main"), auto_tree: git(dir, "merge-tree", "--write-tree", pre, "refs/remotes/origin/main"), own_files: [] } /* also where the head holds more: git is asked again */, held_by: [only, { kind: o.held ?? "no agent-independent proof", detail: "" }], checks: [{ name: "full suite", result: o.check ?? "pass" }] } : {}), ...(o.seal ?? {}) }));
    return { runId: id, outcome: unproven ? "NOT_PROVEN" : o.mode === "not-verified" ? "NOT_VERIFIED" : "VERIFIED", receiptSha256: sha };
  };
  const verify = async (p: string) => ({ verdict: "VERIFIED", receiptSha256: String(JSON.parse(readFileSync(p, "utf8")).receipt_sha256) });
  const push = (h: string): void => {
    pushes.push(["push", "origin", h]);
    if (o.pushFails === true) throw new m.GhError("the host refused the push");
    execFileSync("git", ["-C", dir, "push", "-q", "origin", h], { stdio: "ignore" });
    if (o.pushFails) throw new m.GhError("the line went dead");
  };
  const deps = { gh, git: vcs, originUrl: () => "https://github.com/acme/calc.git", fix, verify, push, post: true, update: true, fetchBase: (b: string) => void git(dir, "fetch", "-q", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`) };
  return { deps, gitArgs, pushes, comments, fixes: () => fixes, head };
}
const forced = (all: string[][]): boolean => all.some((a) => a.some((x) => x === "-f" || x === "--force" || x.startsWith("--force-") || x === "--mirror" || (/^\+/.test(x) && x.includes(":")) || /^\+refs\//.test(x)));

// U1, U2, U5, U7: behind becomes a new head
const A = checkout("work-a");
mainMoves("c.txt", "main moved\n");
const w = world(A, { mode: "ok" }), oldHead = w.head();
const r = await m.respondToReview(A, "acme/calc#5", w.deps), u = r.update;
const newHead = w.head(), parents = git(BARE, "rev-list", "--parents", "-n", "1", newHead).split(" ");
say("U1 behind becomes a new head: updated, the head moved, a merge commit on the old head and the target", u?.state === "updated" && newHead !== oldHead && u.head === newHead && parents.length === 3 && parents.includes(oldHead) && parents.includes(git(BARE, "rev-parse", "refs/heads/main")), { u, parents });
const rec = JSON.parse(readFileSync(join(A, ".loki", "runs", String(u?.run_id), "receipt.json"), "utf8"));
say("U1 a new receipt of its own: another run id, naming the new head", u?.run_id !== "e10-orig" && /^e10-new/.test(String(u?.run_id)) && rec.head_sha === newHead && rec.base_sha === oldHead, { u, rec });
say("U1 one comment, with the marker of this head and the sentence", w.comments.length === 1 && w.comments[0]!.includes(`<!-- loki-update:${newHead} -->`) && w.comments[0]!.includes(m.updateWords(u)), w.comments);
const old = join(A, ".loki", "runs", "e10-old"); mkdirSync(old, { recursive: true });
const oldSha = createHash("sha256").update("old").digest("hex");
writeFileSync(join(old, "receipt.json"), JSON.stringify({ run_id: "e10-old", verdict: "VERIFIED", head_sha: oldHead, base_sha: oldHead, receipt_sha256: oldSha }));
const refused = await m.acceptAddressRun(A, { runId: "e10-old", outcome: "VERIFIED", receiptSha256: oldSha }, newHead, (a: string[]) => safeGit(A, a), async () => ({ verdict: "VERIFIED", receiptSha256: oldSha }), { kind: "behind", body: "", path: "" });
say("U2 the old receipt is refused for the new head", refused.ok === false && /measures from/.test(refused.reason), refused);
say("U5 no forced push is ever given to git", !forced([...w.gitArgs, ...w.pushes]) && w.pushes.length === 1, [...w.gitArgs, ...w.pushes].filter((a) => a.some((x) => /force|^-f$|^\+/.test(x))));
say("U7 the words are the first sentence of updateWords", m.updateWords(u) === `Updated on main at ${git(BARE, "rev-parse", "refs/heads/main").slice(0, 12)}. Checked again: new receipt ${u.run_id} for head ${newHead.slice(0, 12)}.`, m.updateWords(u));

// U6: up to date now
const w6 = world(A, { mode: "ok" }), r6 = await m.respondToReview(A, "acme/calc#5", w6.deps);
say("U6 up to date: no run, no push, no comment", r6.update?.state === "up_to_date" && w6.fixes() === 0 && w6.pushes.length === 0 && w6.comments.length === 0, r6.update);
say("U7 the words of up to date", m.updateWords(r6.update) === `Already up to date with main. Nothing to do.`, m.updateWords(r6.update));

// U3: a run that is not VERIFIED
const B = checkout("work-b");
mainMoves("d.txt", "main moved again\n");
const w3 = world(B, { mode: "not-verified" }), before3 = w3.head(), r3 = await m.respondToReview(B, "acme/calc#5", w3.deps);
say("U3 not VERIFIED pushes nothing, the host branch is as it was, the first error is said", r3.update?.state === "not_updated" && w3.pushes.length === 0 && w3.comments.length === 0 && w3.head() === before3 && /the fix run ended NOT_VERIFIED/.test(String(r3.update.reason)), { u: r3.update, pushes: w3.pushes });
say("U7 the words of not updated", m.updateWords(r3.update) === `Not updated: the fix run ended NOT_VERIFIED. The branch is as it was.`, m.updateWords(r3.update));

// U4: VERIFIED, and the target is not in it
const w3b = world(B, { mode: "no-merge" }), r3b = await m.respondToReview(B, "acme/calc#5", w3b.deps);
say("U4 a VERIFIED run that did not merge the target pushes nothing and says so", r3b.update?.state === "not_updated" && w3b.fixes() === 1 && w3b.pushes.length === 0 && w3b.comments.length === 0 && w3b.head() === before3 && /did not merge main/.test(String(r3b.update.reason)), r3b.update);

// U4: a conflict, said by the host, then one the run meets itself
const C = checkout("work-c");
mainMoves("b.txt", "theirs\n");
const w4 = world(C, { mode: "ok", mergeable: false }), before4 = w4.head(), r4 = await m.respondToReview(C, "acme/calc#5", w4.deps);
say("U4 a conflict the host reports starts no run, pushes nothing and names the command that works on it from any folder", r4.update?.state === "not_updated" && w4.fixes() === 0 && w4.pushes.length === 0 && w4.head() === before4 && /loki address acme\/calc#5 --watch --once --post$/.test(String(r4.update.reason)), r4.update);
const w4b = world(C, { mode: "conflicts", mergeable: null }), r4b = await m.respondToReview(C, "acme/calc#5", w4b.deps);
say("U4 a conflict the run meets itself pushes nothing", r4b.update?.state === "not_updated" && w4b.fixes() === 1 && w4b.pushes.length === 0 && w4b.comments.length === 0 && w4b.head() === before4, r4b.update);
say("U5 no forced push in the other legs either", !forced([...w3.gitArgs, ...w3.pushes, ...w4.gitArgs, ...w4b.gitArgs, ...w4b.pushes]), null);

// U8: cut in the middle, the push itself fails
const D = checkout("work-d");
mainMoves("e.txt", "main moved a third time\n");
const w8 = world(D, { mode: "ok", pushFails: true }), before8 = w8.head(), r8 = await m.respondToReview(D, "acme/calc#5", w8.deps);
say("U8 a push that fails leaves the host as it was and says not updated with the error", r8.update?.state === "not_updated" && /the host refused the push/.test(String(r8.update.reason)) && w8.head() === before8 && w8.comments.length === 0 && r8.posted === false, r8.update);

// U9: the receipt is in the repository's record, not in the checkout
const E = checkout("work-e");
mainMoves("f.txt", "main moved a fourth time\n");
const w9 = world(E, { mode: "ok", record: true }), r9 = await m.respondToReview(E, "acme/calc#5", w9.deps);
say("U9 a receipt that is only in the repository's record is found, and the branch is updated", r9.update?.state === "updated" && w9.pushes.length === 1 && w9.head() === r9.update.head, r9.update);

// U10: NOT PROVEN, and what the head is
const F = checkout("work-f");
mainMoves("g.txt", "main moved a fifth time\n");
const f0 = world(F, { mode: "ok" }).head(), held: unknown[] = [];
for (const o of [{ mode: "not-proven-more" }, { mode: "not-proven", check: "fail" }, { mode: "not-proven", held: "review block" }] as { mode: Mode; held?: string; check?: string }[]) {
  const x = world(F, o), y = await m.respondToReview(F, "acme/calc#5", x.deps);
  held.push([y.update?.state, x.fixes(), x.pushes.length, x.head() === f0, /the fix run ended NOT_PROVEN/.test(String(y.update?.reason))]);
}
say("U10 a NOT PROVEN run that holds work of its own, a check that failed or an open review pushes nothing", JSON.stringify(held) === JSON.stringify(held.map(() => ["not_updated", 1, 0, true, true])) && held.length === 3, held);
const w10 = world(F, { mode: "not-proven", record: true }), r10 = await m.respondToReview(F, "acme/calc#5", w10.deps), p10 = git(BARE, "rev-list", "--parents", "-n", "1", w10.head()).split(" ");
say("U10 a NOT PROVEN run whose head is the plain merge of the two is pushed, and the terminal and the comment say what its receipt reads", r10.update?.state === "updated" && p10.length === 3 && p10[1] === f0 && /^Updated on main at [0-9a-f]{12}\. Checked again: it is the plain merge of the two and every check that ran passes\. The new receipt e10-new\d+ for head [0-9a-f]{12} reads NOT PROVEN, because a merge brings in work it does not prove\.$/.test(m.updateWords(r10.update)) && w10.comments.length === 1 && w10.comments[0]!.includes("reads NOT PROVEN"), [r10.update, w10.comments]);

// U13: the shape of a real receipt, FireLater's update of a branch whose own test already failed and whose second suite printed no summary Loki reads
const { UNMEASURED_REASON } = await import(`${ROOT}/loki-ts/src/util/check_result.ts`);
const J = checkout("work-j");
mainMoves("j.txt", "main moved between two\n");
const generic = "verify not proven", brought = { kind: generic, rule: "protected file changed", detail: "protected file changed: ci.yml (CI file): a person must accept it" }, web = "full suite: web";
const unread = [{ kind: "check not run", rule: "check not run", detail: web }, { kind: generic, rule: "harness-owned failure", detail: `not run: ${web} (${UNMEASURED_REASON})` }];
const good = { name: "full suite: api", result: "pass" }, red = { name: "vitest:api/mail.test.ts", result: "fail" };
const real = { held_by: [only, ...unread], checks: [good, { ...red, pre_red: true }, { name: web, result: "not_run" }] };
const j0 = world(J, { mode: "ok" }).head(), stopped: unknown[] = [];
for (const seal of [{ ...real, checks: [good, red, { name: web, result: "not_run" }] }, { ...real, held_by: [only, { ...unread[0] }, { kind: generic, rule: "harness-owned failure", detail: `not run: ${web} (timed out after 60s)` }] }, { ...real, held_by: [...real.held_by, { kind: generic, rule: "review block", detail: "wrong" }] }, { ...real, checks: [{ ...red, pre_red: true }] }, { ...real, held_by: [...real.held_by, brought] }, { ...real, held_by: unread }, { ...real, judged_from: undefined }, { ...real, judged_from: { ours: j0, theirs: j0, auto_tree: j0, own_files: ["a.txt"] } }]) {
  const x = world(J, { mode: "not-proven", seal }), y = await m.respondToReview(J, "acme/calc#5", x.deps);
  stopped.push([y.update?.state, x.fixes(), x.pushes.length, x.head() === j0]);
}
say("U13 a check only the merge made fail, a suite that was stopped, an open review, a merge no check passed on, any other hold and a receipt that does not say it was judged from the merge alone push nothing", JSON.stringify(stopped) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8].map(() => ["not_updated", 1, 0, true])), stopped);
const more13 = world(J, { mode: "not-proven-more", seal: real }), rm13 = await m.respondToReview(J, "acme/calc#5", more13.deps);
say("U13 the same receipt on a head that carries work of its own pushes nothing", rm13.update?.state === "not_updated" && more13.pushes.length === 0, rm13.update);
const w13 = world(J, { mode: "not-proven", seal: real }), r13 = await m.respondToReview(J, "acme/calc#5", w13.deps), says13 = r13.update ? m.updateWords(r13.update) : "";
say("U13 the plain merge is pushed, and what does not read as passed is named", r13.update?.state === "updated" && w13.head() === r13.update.head && says13.includes("no check fails that did not fail before it (failed before it too: vitest:api/mail.test.ts; its result could not be read: full suite: web)") && /^Updated on .+? at [0-9a-f]{12}\. .*? for head [0-9a-f]{12} reads NOT PROVEN/.test(says13) && !says13.includes("every check that ran passes"), says13);
const tip13 = String(r13.update?.head), rec13 = JSON.parse(readFileSync(join(J, ".loki", "runs", String(r13.update?.run_id), "receipt.json"), "utf8")), only13 = (r: unknown) => m.targetOnly(r, (a: string[]) => safeGit(J, a), j0, tip13, "refs/remotes/origin/main");
say("U13 the gate a deploy reads takes neither: both are named, and it asks for none", only13(rec13)?.length === 2 && only13({ ...rec13, held_by: [only], checks: [good] })?.length === 0 && only13({ ...rec13, verdict: "FAILED" }) === null, [only13(rec13)]);

// U11: a name that is not what it seems, and a fork
const G = checkout("work-g");
mainMoves("h.txt", "main moved a sixth time\n");
const odd: unknown[] = [];
for (const o of [{ base: "ma@in" }, { base: "-main" }, { from: "stranger/calc" }]) { const x = world(G, { mode: "ok", ...o }); let why = ""; try { await m.respondToReview(G, "acme/calc#5", x.deps); } catch (e) { why = String((e as Error).message); } odd.push([x.fixes(), x.pushes.length, /refusing to (update|push)/.test(why)]); }
say("U11 a target name Loki would have to change, and a branch in a fork, are refused before any run", JSON.stringify(odd) === JSON.stringify([[0, 0, true], [0, 0, true], [0, 0, true]]), odd);

// U12: the push went through, and what came after it did not
const w12 = world(G, { mode: "ok", mute: true, from: "acme/calc" }), r12 = await m.respondToReview(G, "acme/calc#5", w12.deps);
say("U12 a pull request that could not be told is in the sentence", r12.update?.state === "updated" && w12.head() === r12.update.head && /^Updated on main .* The branch was pushed, but the pull request could not be told: .*takes no comment today/.test(m.updateWords(r12.update)), m.updateWords(r12.update));
const H = checkout("work-h");
mainMoves("i.txt", "main moved a seventh time\n");
const w12b = world(H, { mode: "ok", pushFails: "after" }), r12b = await m.respondToReview(H, "acme/calc#5", w12b.deps);
say("U12 a push that moved the branch and then failed is not called 'as it was'", r12b.update?.state === "updated" && w12b.head() === r12b.update.head && /could not be told: the line went dead/.test(m.updateWords(r12b.update)), m.updateWords(r12b.update));
