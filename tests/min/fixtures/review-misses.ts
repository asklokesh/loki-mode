import "./home-guard.ts";
// `loki review eval misses`: each bug fix traced to the change that let the bug in and to its checks. No stub and no model: a throwaway git
// repository, its case files and a run record written here. New file: review-eval.ts holds the cases' own command and writes no run record.
// Legs:
//   M1 a fixed line listed as not entered reads no
//   M2 a fixed line listed as run reads yes
//   M3 unentered null and the line not listed as run reads not known
//   M4 a squash commit is tied to its run by the outcome's merge_sha
//   M5 a change with no run has run_id null, no check, and says so
//   M6 an unconfirmed case says so with the confirm command
//   M7 a run fixed later with no case is a row whose checks read not known
//   M8 a delivered commit whose fixed file differs from the change reads not known
// Usage: HOME=<throwaway> bun review-misses.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const HOME = join(TMP, "home"), REPO = join(TMP, "repo");
mkdirSync(HOME, { recursive: true });
mkdirSync(REPO, { recursive: true });
process.env.HOME = HOME;
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const ev = await import(`${ROOT}/loki-ts/src/commands/review_eval.ts`);
const rr = await import(`${ROOT}/loki-ts/src/util/repo_record.ts`);
const { missRows } = await import(`${ROOT}/loki-ts/src/commands/review_misses.ts`);
const git = (...a: string[]): string => execFileSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
const commit = (name: string, text: string, msg: string): string => { writeFileSync(join(REPO, name), text); git("add", name); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };

git("init", "-q", "-b", "main");
git("remote", "add", "origin", "https://github.com/o/r.git");
const base = commit("calc.ts", "a\nb\nc\n", "start");
const delivered = commit("calc.ts", "a\nB\nc\n", "the work of the run");
const squash = commit("other.ts", "x\n", "Change b (#1)"); // same calc.ts as delivered, another commit id
const bare = commit("calc.ts", "a\nB\nC\n", "Change c");
const later = commit("calc.ts", "a\nB\nD\n", "Change d (#3)");
const record = rr.repoRecord(REPO).dir, fixed = "f".repeat(40);

const check = (id: string, over: object): object => ({ id, reading: "test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: [], ...over });
const run = (id: string, num: number, receipt: object, outcome: object): void => {
  const copy = join("runs", id), url = `https://github.com/o/r/pull/${num}`;
  mkdirSync(join(record, copy), { recursive: true });
  writeFileSync(join(record, copy, "receipt.json"), JSON.stringify(receipt));
  rr.appendRun(record, { ev: "start", run_id: id, host_id: "h", source_id: "s", path: join(TMP, "gone"), kind: "managed", issue: null, branch: "b", started_at: `2026-01-0${num}T00:00:00Z` });
  rr.appendRun(record, { ev: "end", run_id: id, host_id: "h", ended_at: `2026-01-0${num}T01:00:00Z`, verdict: "VERIFIED", pr_url: url, pushed: true, worktree: "removed", kept_reason: null, copy });
  rr.appendOutcome(record, { v: 1, run_id: id, pr_url: url, read_at: "2026-02-01T00:00:00Z", verdict: "VERIFIED", state: "merged", merged_at: "2026-01-05T00:00:00Z", delivered_head: null, final_head: null, edit: { kind: "unknown", commits: null, base_merges: null, files: null, added: null, deleted: null, names: [] }, reverted: false, checks: null, ...outcome });
};
run("e10-1", 1, { head_sha: delivered, proof: { candidates: [check("skips", { unentered: ["calc.ts:2 if (b)"] }), check("runs", { kept_lines_ran: ["calc.ts:2"], unentered: [] }), check("unmeasured", { kept_lines_ran: ["calc.ts:1"], unentered: null })] } }, { merge_sha: squash });
run("e10-2", 2, { head_sha: base, verdict: "VERIFIED", checks: [{ name: "suite", result: "pass" }, { name: "lint", result: "fail" }] }, { merge_sha: "e".repeat(40), later_fix: { sha: fixed } });
run("e10-3", 3, { head_sha: base, proof: { candidates: [check("elsewhere", { kept_lines_ran: ["calc.ts:2"] })] } }, { merge_sha: later });

const dir = join(ev.evalHome(REPO), "cases");
mkdirSync(dir, { recursive: true });
const put = (id: string, head: string, line: number, confirmed: boolean): void => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ format: ev.CASE_FORMAT, id, repository: "o/r", base, head, kind: "bug", bug: "x", fix: { commit: fixed, files: [{ path: "calc.ts", lines: [[line, line]] }] }, source: "s", held_back: false, date: "2026-01-01", confirmed, method: "person" }));
put("squashed", squash, 2, true);
put("norun", bare, 3, false);
put("moved", later, 2, true);

type Row = { case_id: string | null; run_id: string | null; verdict: string | null; say: string; checks: { id: string; entered: string }[] };
const got = await missRows(REPO) as { rows: Row[] };
const row = (id: string | null): Row | undefined => got.rows?.find((r) => r.case_id === id);
const entered = (r: Row | undefined, id: string): string | undefined => r?.checks.find((c) => c.id === id)?.entered;
const s = row("squashed"), n = row("norun"), own = row(null), moved = row("moved");
say("M1 an unentered line reads no", entered(s, "skips") === "no", s);
say("M2 a line that ran reads yes", entered(s, "runs") === "yes", s);
say("M3 unentered null reads not known", entered(s, "unmeasured") === "not known", s);
say("M4 a squash is tied to its run by merge_sha", s?.run_id === "e10-1", got);
say("M5 no run is said", n?.run_id === null && n.checks.length === 0 && n.say.includes("No run of Loki was found"), n);
say("M6 an unconfirmed case gives the confirm command", n?.say.includes("loki review eval confirm norun") && !s?.say.includes("confirm"), [n, s]);
say("M7 a run fixed later with no case reads not known", own?.run_id === "e10-2" && own.checks.length === 1 && own.checks[0]?.id === "suite" && own.checks[0]?.entered === "not known", own);
say("M8 a delivered commit that differs in the fixed file reads not known", moved?.run_id === "e10-3" && entered(moved, "elsewhere") === "not known", moved);
say("M9 a run recorded VERIFIED whose receipt no longer reads so is labelled as it reads today", own?.verdict === "NOT_PROVEN", own);
