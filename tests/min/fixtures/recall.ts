import "./home-guard.ts";
// A check found wrong: `loki undo --distrust --check` says which merged changes had a label resting on it, and never shows unknown as held.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME: the run record lives under it.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "recall-")));
process.env["HOME"] = join(root, "home");
process.env["LOKI_RECORD_LOOKUP"] = "0";
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const repo = join(root, "repo");
try {
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", repo]);
  spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/recall.git"]);
  const rr = await import("../../../loki-ts/src/util/repo_record.ts");
  const { checkRuns, recallCheck, runChecks } = await import("../../../loki-ts/src/util/recall.ts");
  const { computeReceiptHash } = await import("../../../loki-ts/src/engine10/verify_cmd.ts");
  const { signReceipt } = await import("../../../loki-ts/src/util/receipt_signer.ts");
  const record = rr.repoRecord(repo).dir;

  const WRONG = "test/wrong.test.ts";
  const cand = (id: string) => ({ id, reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: { kept: [], invented: [] }, kept_lines_ran: null });
  const flat = (...ids: string[]) => ({ stands: true, by: ids[0], why: "", candidates: ids.map(cand) });
  let n = 0;
  const run = (id: string, more: Record<string, unknown>, state: "merged" | "closed" | null, edit?: (r: Record<string, unknown>) => void, again = false): void => {
    const pr = `https://github.com/acme/recall/pull/${again ? n : ++n}`;
    const body: Record<string, unknown> = { schema: "loki.v10.receipt/1", run_id: id, verdict: "VERIFIED", checks: [], ...more };
    const hash = computeReceiptHash(body), signed = signReceipt(id, hash);
    const receipt = { ...body, receipt_sha256: hash, verification: { jwt: signed.jwt, kid: signed.kid } };
    edit?.(receipt);
    rr.appendRun(record, { ev: "start", run_id: id, host_id: "h", source_id: "0123456789abcdef", path: "", kind: "user", issue: 1, branch: "loki/issue-1", started_at: "2026-12-01T00:00:00Z" });
    mkdirSync(join(record, "runs", id), { recursive: true });
    writeFileSync(join(record, "runs", id, "receipt.json"), JSON.stringify(receipt));
    rr.appendRun(record, { ev: "end", run_id: id, host_id: "h", ended_at: "2026-12-01T01:00:00Z", verdict: "VERIFIED", pr_url: pr, pushed: true, worktree: "none", kept_reason: null, copy: `runs/${id}` });
    if (state) rr.appendOutcome(record, { v: 1, run_id: id, pr_url: pr, read_at: "2026-12-02T00:00:00Z", verdict: "VERIFIED", state, merged_at: state === "merged" ? "2026-12-01T02:00:00Z" : null, delivered_head: null, final_head: null, edit: { kind: "unknown", commits: null, base_merges: null, files: null, added: null, deleted: null, names: [] }, reverted: null, checks: null });
  };
  run("e10-second", { proof: flat(`${WRONG} > adds`, "test/other.test.ts") }, "merged");
  run("e10-nothing", { proof: flat(WRONG) }, "merged");
  run("e10-parts", { proof: { stands: true, by: null, why: "", candidates: [], children: [flat(WRONG, "test/a.test.ts"), flat(WRONG, "test/b.test.ts")] } }, "merged");
  run("e10-part-left", { proof: { stands: true, by: null, why: "", candidates: [], children: [flat(WRONG, "test/a.test.ts"), flat(WRONG)] } }, "merged");
  run("e10-closed", { proof: flat(WRONG) }, "closed");
  run("e10-edited", { proof: flat(WRONG, "test/other.test.ts") }, "merged", (r) => { r["verdict"] = "TESTED"; });
  run("e10-unmatched", { proof: flat("test/other.test.ts", `${WRONG}x`) }, "merged");
  run("e10-unread", { proof: flat(WRONG, "test/other.test.ts") }, null);
  run("e10-noproof", { checks: [{ name: `repo-tests:${WRONG}`, cmd: "bun test", result: "pass" }] }, "merged");

  run("e10-first", { proof: flat(WRONG) }, null);
  run("e10-later", { proof: flat("test/other.test.ts") }, "merged", undefined, true);

  const r = await recallCheck(repo, WRONG);
  if ("error" in r) throw new Error(r.error);
  const ids = (xs: { run_id: string }[]): string => xs.map((x) => x.run_id).sort().join();
  check("a second check holds, in a flat proof and in every part of a composite", ids(r.held) === "e10-parts,e10-second" && r.held.find((x) => x.run_id === "e10-second")?.held_by === "test/other.test.ts" && r.held.find((x) => x.run_id === "e10-parts")?.held_by === "test/a.test.ts, test/b.test.ts");
  check("nothing left, also when one part of a composite has no other check", ids(r.nothing) === "e10-nothing,e10-part-left" && r.nothing.every((x) => !!x.why));
  check("an edited receipt, an unread outcome and a passed check with no proof block are unknown", ids(r.unknown) === "e10-edited,e10-later,e10-noproof,e10-unread" && r.unknown.every((x) => !!x.why && x.held_by === undefined));
  check("an unmerged change and one with no match are in no list", ![...r.held, ...r.nothing, ...r.unknown].some((x) => x.run_id === "e10-closed" || x.run_id === "e10-unmatched"));
  check("a run's checks are its candidate ids and check names", runChecks(repo, "e10-noproof")?.join() === `repo-tests:${WRONG}` && runChecks(repo, "e10-second")?.length === 2 && runChecks(repo, "e10-absent") === null);
  const byName = await recallCheck(repo, `bun:${WRONG}`);
  check("the name a receipt shows, runner:path, asks about the same test", !("error" in byName) && ids(byName.held) === ids(r.held) && ids(byName.nothing) === ids(r.nothing));
  const none = await recallCheck(repo, "test/never.test.ts");
  check("a text nothing matches lists only the edited receipt, as unknown", !("error" in none) && none.held.length === 0 && none.nothing.length === 0 && ids(none.unknown) === "e10-edited" && none.complete === r.complete);

  run("e10-timed", { checks: [{ name: "lint", cmd: "l", result: "pass", duration_s: 2.5 }, { name: "types", cmd: "t", result: "fail" }] }, "merged");
  run("e10-unsigned", { checks: [{ name: "only-unsigned", cmd: "u", result: "pass" }] }, "merged", (x) => { delete x["verification"]; });
  run("e10-noreceipt", {}, "merged");
  rmSync(join(record, "runs", "e10-noreceipt", "receipt.json"));
  const c = (await checkRuns(repo))!;
  const of = (name: string) => c.runs.filter((x) => x.name === name).map((x) => [x.run_id, x.result, x.seconds, x.pr?.split("#")[0]]);
  check("a signed receipt's checks are listed with their time, unknown time as null", JSON.stringify([of("lint"), of("types")]) === JSON.stringify([[["e10-timed", "pass", 2.5, "github.com/acme/recall"]], [["e10-timed", "fail", null, "github.com/acme/recall"]]]));
  check("an unsigned, an edited and a missing receipt are not counted, and said", of("only-unsigned").length === 0 && !c.runs.some((x) => x.run_id === "e10-edited" || x.run_id === "e10-noreceipt") && c.not_read === 3 && c.read === 11);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
