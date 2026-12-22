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

let n = 0; // run ids are never used twice
type Mode = "ok" | "not-verified" | "conflicts" | "no-merge";
/** The host (a gh stand-in) and the run (a stub that writes its own receipt) for one checkout. */
function world(dir: string, o: { mode: Mode; mergeable?: boolean | null; pushFails?: boolean }) {
  const gitArgs: string[][] = [], pushes: string[][] = [], comments: string[] = []; let fixes = 0;
  const head = (): string => git(BARE, "rev-parse", "refs/heads/loki/e10-orig");
  const gh = async (args: string[]) => {
    const a = args.join(" "), J = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    if (a === "api repos/acme/calc/pulls/5") return J({ head: { ref: "loki/e10-orig", sha: head() }, base: { ref: "main" }, state: "open", user: { login: "lokibot" }, mergeable: o.mergeable ?? true });
    if (a === "api --paginate repos/acme/calc/issues/5/comments") return J([{ id: 1, user: { login: "lokibot" }, body: "<!-- loki-receipt -->\n- Verify: `loki verify e10-orig`\n" }]);
    if (a.startsWith("api repos/acme/calc/compare/main...")) return J({ behind_by: Number(git(BARE, "rev-list", "--count", `${head()}..refs/heads/main`)), base_commit: { sha: git(BARE, "rev-parse", "refs/heads/main") } });
    if (a.startsWith("api -X POST repos/acme/calc/issues/5/comments")) { comments.push(args[args.length - 1]!.replace(/^body=/, "")); return J({}); }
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
    const tip = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "loki/e10-orig");
    if (!merged) return { runId: id, outcome: "FAILED", receiptSha256: null };
    const sha = createHash("sha256").update(`${id}:${tip}`).digest("hex");
    mkdirSync(join(dir, ".loki", "runs", id), { recursive: true });
    writeFileSync(join(dir, ".loki", "runs", id, "receipt.json"), JSON.stringify({ run_id: id, verdict: "VERIFIED", head_sha: tip, base_sha: pre, receipt_sha256: sha }));
    return { runId: id, outcome: o.mode === "not-verified" ? "NOT_VERIFIED" : "VERIFIED", receiptSha256: sha };
  };
  const verify = async (p: string) => ({ verdict: "VERIFIED", receiptSha256: String(JSON.parse(readFileSync(p, "utf8")).receipt_sha256) });
  const push = (h: string): void => {
    pushes.push(["push", "origin", h]);
    if (o.pushFails) throw new m.GhError("the host refused the push");
    execFileSync("git", ["-C", dir, "push", "-q", "origin", h], { stdio: "ignore" });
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
say("U4 a conflict the host reports starts no run, pushes nothing and names loki address --post", r4.update?.state === "not_updated" && w4.fixes() === 0 && w4.pushes.length === 0 && w4.head() === before4 && /loki address acme\/calc#5 --post/.test(String(r4.update.reason)), r4.update);
const w4b = world(C, { mode: "conflicts", mergeable: null }), r4b = await m.respondToReview(C, "acme/calc#5", w4b.deps);
say("U4 a conflict the run meets itself pushes nothing", r4b.update?.state === "not_updated" && w4b.fixes() === 1 && w4b.pushes.length === 0 && w4b.comments.length === 0 && w4b.head() === before4, r4b.update);
say("U5 no forced push in the other legs either", !forced([...w3.gitArgs, ...w3.pushes, ...w4.gitArgs, ...w4b.gitArgs, ...w4b.pushes]), null);

// U8: cut in the middle, the push itself fails
const D = checkout("work-d");
mainMoves("e.txt", "main moved a third time\n");
const w8 = world(D, { mode: "ok", pushFails: true }), before8 = w8.head(), r8 = await m.respondToReview(D, "acme/calc#5", w8.deps);
say("U8 a push that fails leaves the host as it was and says not updated with the error", r8.update?.state === "not_updated" && /the host refused the push/.test(String(r8.update.reason)) && w8.head() === before8 && w8.comments.length === 0 && r8.posted === false, r8.update);
