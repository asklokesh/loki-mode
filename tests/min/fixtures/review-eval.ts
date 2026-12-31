import "./home-guard.ts";
// `loki review eval` on a taken back change (13.52.0): propose, confirm and the score. No stub and no model: a throwaway git repository and its note.
// New file: the command's other rows (tests/min/engine10-e2e-stub.sh) start a stub command line; these need none.
// Legs (a leg turns red only on its own plant):
//   E1 a squash commit, its revert and a "tb-" note give one unconfirmed case: base, head, the reverted lines
//   E2 a second propose writes nothing
//   E3 a rolled back note with no revert gives no case and the sentence
//   E4 scores.json counts a confirmed case and not an unconfirmed one
//   E5 confirm as an agent is refused and the file is unchanged; a person's confirm sets the sentence
//   E6 a case first reviewed in a later results folder is judged by its own runs, and that folder adds no false spread
//   E7 build writes over no confirmed case, and no file holds the token of the remote's address
//   H1 to H6 arm H on canned gh replies: a comment on the fixed line is caught (person and bot named); one elsewhere is not; one after the merge
//   does not count; no pull request or unreadable reviews is not measured, never missed; no reviewer session starts; build reads the same replies
// Usage: HOME=<throwaway> bun review-eval.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const HOME = join(TMP, "home"), REPO = join(TMP, "repo");
mkdirSync(HOME, { recursive: true });
mkdirSync(REPO, { recursive: true });
process.env.HOME = HOME;
delete process.env.LOKI_AGENT_ROLE;
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const ev = await import(`${ROOT}/loki-ts/src/commands/review_eval.ts`);
const pl = await import(`${ROOT}/loki-ts/src/util/pr_lessons.ts`);
const git = (...a: string[]): string => execFileSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
const commit = (text: string, msg: string): string => { writeFileSync(join(REPO, "calc.ts"), text); git("add", "calc.ts"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };

git("init", "-q");
const base = commit("a\nb\nc\n", "start");
const landed = commit("a\nB\nc\n", "Change b (#41)");
git("revert", "--no-edit", landed);
commit("a\nb\nc\nd\n", "Change d (#42)");
for (const [n, how] of [[41, "reverted"], [42, "rolled back"]] as const) pl.proposeFromTakenBack(REPO, { run_id: "r1", pr: `o/r#${n}`, pr_url: `https://github.com/o/r/pull/${n}`, how, title: "Change", files: ["calc.ts"] });

let out = "", err = "";
const cli = async (args: string[], env: NodeJS.ProcessEnv = {}): Promise<number> => { out = ""; err = ""; return ev.runReviewEval(args, { out: (s: string) => { out += s; }, err: (s: string) => { err += s; }, cwd: REPO, env }); };
await cli(["propose", "--json"]);
const first = JSON.parse(out);
const id: string = first.proposed[0];
const file = join(ev.evalHome(REPO), "cases", `${id}.json`);
const c = JSON.parse(readFileSync(file, "utf8"));
say("E1 one unconfirmed case from the revert", first.proposed.length === 1 && c.base === base && c.head === landed && c.confirmed === false && c.method === "taken-back" && JSON.stringify(c.fix.files) === JSON.stringify([{ path: "calc.ts", lines: [[2, 2]] }]), [first, c]);
say("E3 a rolled back note with no revert gives the sentence", first.skipped.length === 1 && first.skipped[0] === "No case for #42: it was rolled back with no revert commit, so there are no lines to blame.", first.skipped);
await cli(["propose", "--json"]);
say("E2 a second propose writes nothing", JSON.parse(out).proposed.length === 0, out);

const recs = [{ case: id, kind: "bug", arm: "A", run: 1, ok: true, findings: [{ text: "x", severity: "important", files: ["calc.ts"], lines: [2] }], usd: null, seconds: 1, model: "m" }];
const res = join(ev.evalHome(REPO), "results", "r1");
mkdirSync(res, { recursive: true });
writeFileSync(join(res, "cases.json"), JSON.stringify([c]));
writeFileSync(join(res, "reviews.jsonl"), `${JSON.stringify(recs[0])}\n`);
const scores = (): { cases: number; rows: { found: number; of: number; model: string }[] } => JSON.parse(readFileSync(join(ev.evalHome(REPO), "scores.json"), "utf8"));
await cli(["report"]);
const before = scores();
const unchanged = readFileSync(file, "utf8");
const refused = await cli(["confirm", id], { LOKI_AGENT_ROLE: (await import(`${ROOT}/loki-ts/src/util/safe_types.ts`)).AGENT_ROLES[0] });
say("E5 confirm as an agent is refused and the file is unchanged", refused === 1 && err === "Only a person can confirm a case.\n" && readFileSync(file, "utf8") === unchanged, [refused, err]);
await cli(["confirm", id, "--bug", "b was upper case"]);
await cli(["permit", id]);
await cli(["report"]);
const after = scores();
say("E4 the score counts a confirmed case only", before.cases === 0 && before.rows.length === 0 && after.cases === 1 && after.rows[0]?.found === 1 && after.rows[0]?.of === 1 && after.rows[0]?.model === "m" && JSON.parse(readFileSync(file, "utf8")).bug === "b was upper case", [before, after]);

const newer = { ...c, id: "newer", confirmed: true }, rec = (k: string, run: number) => ({ ...recs[0], case: k, run });
const row = ev.armReport([{ ...c, confirmed: true }, newer], [rec(id, 1), rec(id, 2), rec(id, 3), rec("newer", 4), rec("newer", 5), rec("newer", 6)], "A", "m");
say("E6 a newer case is judged by its own runs", row.caught.length === 2 && row.recall_spread === null, row);

git("remote", "add", "origin", "https://user:not-a-real-token@example.invalid/o/r.git");
commit("a\nX\nc\nd\n", "Change b again");
commit("a\nb\nc\nd\n", "fix b being wrong");
await cli(["build"]);
const dir = join(ev.evalHome(REPO), "cases"), mined = readdirSync(dir).find((f) => f.startsWith("bug-"))!;
await cli(["confirm", mined.replace(/\.json$/, ""), "--bug", "read by a person"]);
await cli(["build"]);
const text = readFileSync(join(dir, mined), "utf8");
say("E7 build keeps a confirmed case, and the token is in no file", JSON.parse(text).confirmed === true && JSON.parse(text).bug === "read by a person" && JSON.parse(text).repository === "https://example.invalid/o/r.git" && !readdirSync(dir).some((f) => readFileSync(join(dir, f), "utf8").includes("not-a-real-token")), text);

// E9 to E11: what a finding and a diff are read as
say("E9 a removed line that starts with two dashes drops no later hunk", JSON.stringify(ev.changedOldLines("diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1 +0,0 @@\n--- old comment\n@@ -9 +8 @@\n-x\n+y\n").get("q.sql")) === "[[1,1],[9,9]]", "q.sql lost its second hunk");
say("E10 a file name two changed files share names neither", JSON.stringify(ev.placesIn("src/a/index.ts:12 is wrong", ["src/a/index.ts", "src/b/index.ts"]).files) === '["src/a/index.ts"]' && ev.placesIn("see reindex.ts", ["src/index.ts"]).files.length === 0 && JSON.stringify(ev.placesIn("a/index.ts:12", ["src/a/index.ts", "src/b/index.ts"]).files) === '["src/a/index.ts"]', ev.placesIn("src/a/index.ts:12", ["src/a/index.ts", "src/b/index.ts"]));
const failed = ev.scoresOf([{ ...c, confirmed: true, permission: "granted" }], [{ ...recs[0], ok: false, findings: [] }], "o/r", "t");
say("E11 an arm whose every review failed has no score row", failed.rows.length === 0, failed.rows);

// E8: a healthy case needs a review by somebody else and 14 days
const at = Date.parse(git("show", "-s", "--format=%cI", "HEAD")), day = 86_400_000;
const mine = (days: number, reviewed: boolean) => ev.buildCases(REPO, { max: 50, healthy: 1, reviewed: () => reviewed, now: at + days * day });
const old = mine(15, true), young = mine(13, true), unread = mine(15, false);
const healthy = (r: { cases: { kind: string }[] }): number => r.cases.filter((x) => x.kind === "healthy").length;
say("E8 only a reviewed change 14 days old is a healthy case", healthy(old) === 1 && healthy(young) === 0 && young.left_out.young > 0 && healthy(unread) === 0 && unread.left_out.unreviewed > 0, [old.left_out, young.left_out, unread.left_out]);

// A diff too long to be one argument (Linux bounds one at 128 KiB) still reaches the reviewer: it goes on stdin.
{
  const big = join(TMP, "big-diff"), gitIn = (...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: big, encoding: "utf8" }).trim();
  mkdirSync(big, { recursive: true });
  gitIn("init", "-q"); writeFileSync(join(big, "a.txt"), "one\n"); gitIn("add", "-A"); gitIn("commit", "-qm", "base");
  const base = gitIn("rev-parse", "HEAD"); writeFileSync(join(big, "a.txt"), "a changed line of text\n".repeat(12_000)); gitIn("commit", "-qam", "big");
  const stub = join(big, "reviewer.sh"), had = process.env.LOKI_CLAUDE_CLI;
  writeFileSync(stub, "#!/bin/sh\ncat >/dev/null\nexit 7\n", { mode: 0o755 }); process.env.LOKI_CLAUDE_CLI = stub;
  const r = await ev.reviewCase(big, { id: "big", kind: "healthy", base, head: gitIn("rev-parse", "HEAD") }, "B", 1, null);
  if (had === undefined) delete process.env.LOKI_CLAUDE_CLI; else process.env.LOKI_CLAUDE_CLI = had;
  say("E12 a diff over 128 KiB reaches the reviewer", r.reason === "the reviewer exited 7", r.reason);
}
// H1 to H6: the reviews the pull requests had. gh is canned; "claude" on this path only leaves a mark, and arm H must leave none.
const HR = join(TMP, "past"), BIN = join(TMP, "bin"), mark = join(TMP, "reviewer-ran");
mkdirSync(HR, { recursive: true }); mkdirSync(BIN, { recursive: true });
writeFileSync(join(BIN, "claude"), `#!/bin/sh\ntouch '${mark}'\nexit 1\n`, { mode: 0o755 });
process.env.LOKI_CLAUDE_CLI = join(BIN, "claude"); process.env.PATH = `${BIN}:${process.env.PATH}`;
const hg = (...a: string[]): string => execFileSync("git", ["-C", HR, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
const put = (name: string, text: string, msg: string): string => { writeFileSync(join(HR, name), text); hg("add", name); hg("commit", "-q", "-m", msg); return hg("rev-parse", "HEAD"); };
hg("init", "-q"); hg("remote", "add", "origin", "https://github.com/o/r.git");
const lines = Array.from({ length: 30 }, (_, i) => `v${i + 1}`), joined = (l: string[]): string => `${l.join("\n")}\n`;
const past: { c: Record<string, unknown>; num: number }[] = [];
for (const [id, num] of [["on", 1], ["off", 2], ["late", 3], ["nopr", 0], ["unread", 4]] as const) {
  const name = `${id}.ts`, from = put(name, joined(lines), `start ${id}`);
  const head = put(name, joined(lines.map((l) => (l === "v20" ? "wrong" : l))), num ? `Change ${id} (#${num})` : `Change ${id}`);
  past.push({ num, c: { ...c, id, base: from, head, confirmed: true, permission: "granted", fix: { commit: head, files: [{ path: name, lines: [[20, 20]] }] } } });
}
const casesDir = join(TMP, "past-cases"), resH = join(TMP, "past-res");
mkdirSync(casesDir, { recursive: true });
for (const p of past) writeFileSync(join(casesDir, `${p.c.id}.json`), JSON.stringify(p.c));
const before_merge = "2026-01-01T00:00:00Z", MERGED = "2026-01-02T00:00:00Z", after_merge = "2026-01-03T00:00:00Z";
const bo = { login: "bo", type: "User" }, ci = { login: "ci[bot]", type: "Bot" }, amy = { login: "amy", type: "User" };
// the host numbers a comment by the commit it was made on (here 4 lines lower than the merged file); the text of the line places it
const on = (path: string, line: string, told: number, at: string, user = bo): object => ({ user, path, side: "RIGHT", line: null, original_line: told, diff_hunk: `@@ -1 +1 @@\n+a[0][1]\n+${line}`, body: "this looks off", created_at: at });
const said: Record<number, { reviews: object[]; comments: object[] }> = {
  1: { reviews: [{ user: bo, body: "", submitted_at: before_merge }], comments: [on("on.ts", "wrong", 24, before_merge), on("on.ts", "wrong", 20, before_merge, ci), on("on.ts", "wrong", 20, before_merge, amy)] },
  2: { reviews: [{ user: ci, body: "off.ts:2 could be clearer", submitted_at: before_merge }], comments: [on("off.ts", "v3", 3, before_merge)] },
  3: { reviews: [{ user: bo, body: "late.ts:20 is wrong", submitted_at: after_merge }], comments: [on("late.ts", "wrong", 20, after_merge)] },
};
const asked: string[][] = [];
const gh = (args: string[]): string => {
  asked.push(args);
  const m = /^repos\/o\/r\/pulls\/(\d+)(\/reviews|\/comments)?$/.exec(args.at(-1)!)!, num = Number(m[1]), had = said[num];
  if (!had) throw new Error("HTTP 403");
  if (!m[2]) return JSON.stringify({ user: amy, merged_at: MERGED, merge_commit_sha: past.find((p) => p.num === num)!.c.head });
  return JSON.stringify(m[2] === "/reviews" ? had.reviews : had.comments);
};
let hout = "";
const past_cli = async (args: string[]): Promise<number> => { hout = ""; return ev.runReviewEval(args, { out: (s: string) => { hout += s; }, err: (s: string) => { hout += s; }, cwd: HR, env: {}, gh }); };
const rc = await past_cli(["run", "--arm", "H", "--cases", casesDir, "--out", resH]);
const had: Record<string, { ok: boolean; reason?: string; usd: unknown; findings: { lines: number[] }[] }> = existsSync(join(resH, "reviews.jsonl")) ? Object.fromEntries(readFileSync(join(resH, "reviews.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((r) => [r.case, r])) : {};
await past_cli(["report", "--results", resH, "--out", join(TMP, "past-rep")]);
const md = hout, row0 = existsSync(join(TMP, "past-rep", "report.json")) ? JSON.parse(readFileSync(join(TMP, "past-rep", "report.json"), "utf8"))[0] : undefined;
say("H1 a comment on the fixed line is caught, by a person and a bot, and the author is not counted", rc === 0 && JSON.stringify(row0?.caught) === '["on"]' && had.on!.findings.length === 2 && md.includes("on: bo (a person), ci[bot] (a bot)") && md.includes("## The reviews your pull requests had"), [rc, row0, had.on, md]);
say("H2 a comment elsewhere is not a catch", had.off?.ok === true && had.off.findings.length === 2 && !row0?.caught.includes("off"), [had.off, row0?.caught]);
say("H3 a comment after the merge does not count", had.late?.ok === true && had.late.findings.length === 0 && !row0?.caught.includes("late"), had.late);
// a second reading of the same results adds runs, and the one that could not be read must still not become a miss
await past_cli(["report", "--results", resH, "--results", resH, "--out", join(TMP, "past-twice")]);
say("H4 no pull request and unreadable reviews are not measured, never missed", had.nopr?.ok === false && had.nopr.reason === "no pull request is named by its commit" && had.unread?.ok === false && /#4 could not be read/.test(had.unread.reason ?? "") && row0?.bug_cases === 3 && md.includes("1 of 3 bug cases") && md.includes("Not measured, and not counted as missed: 2") && hout.includes("1 of 3 bug cases"), [had.nopr, had.unread, row0, hout]);
const hs = JSON.parse(readFileSync(join(ev.evalHome(HR), "scores.json"), "utf8"));
say("H5 no reviewer session starts, nothing is spent, gh only reads, and the score row is in plain words", !existsSync(mark) && Object.values(had).every((r) => r.usd === null) && asked.every((a) => a[0] === "api" && a.slice(1, -1).every((x) => x === "--paginate")) && hs.rows[0]?.model === "the reviews your pull requests had" && hs.rows[0]?.of === 3, [existsSync(mark), asked.slice(0, 3), hs]);
hout = "";
await ev.runReviewEval(["build", "--out", join(TMP, "past-built")], { out: (s: string) => { hout += s; }, err: () => {}, cwd: HR, env: {}, gh, now: () => Date.now() + 30 * 86_400_000 });
say("H6 build asks the same reader who reviewed", asked.some((a) => a.at(-1) === "repos/o/r/pulls/3/reviews") && /healthy case/.test(hout) && /[1-9]\d* healthy case/.test(hout), hout);
