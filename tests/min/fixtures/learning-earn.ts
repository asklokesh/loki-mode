import "./home-guard.ts";
// What Loki may do alone (13.22.0, loki-ts/src/ship/merge_policy.ts). New file: the night rows run one fixture per lane. Hermetic: a throwaway HOME, throwaway
// repositories, no network. Usage: HOME=<tmp>/home bun --no-env-file learning-earn.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
if (!process.env["HOME"]!.startsWith(T)) {
  console.log(`bad home guard: HOME is not under ${T}`);
  process.exit(1);
}
delete process.env["LOKI_E10_STAGE"];
delete process.env["LOKI_ACTOR"];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const merge = await import(src("ship/merge_policy.ts"));
const envs = await import(src("ship/environments.ts"));
const ledger = await import(src("ship/ledger.ts"));
const record = await import(src("util/repo_record.ts"));
const journeys = await import(src("ship/journeys.ts"));
const guard = await import(src("util/test_guard.ts"));
const planting = await import(src("commands/verify_pr_planted.ts"));

let failed = 0;
const row = async (name: string, f: () => Promise<void>): Promise<void> => {
  try {
    await f();
    console.log(`ok ${name}`);
  } catch (e) {
    failed++;
    console.log(`bad ${name}: ${(e as Error).message.slice(0, 500)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (dir: string, path: string, text: string): string => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
  git(dir, "add", path);
  git(dir, "commit", "-qm", "change");
  return git(dir, "rev-parse", "HEAD");
};

const plantedDir = (dir: string): string => join(dir, ".loki", "verify-pr", "planted", git(dir, "config", "--get", "remote.origin.url").replace(/^https:\/\/github\.com\/|\.git$/g, "").replace("/", "__"));
/** Planted versions: wrong ones the check caught, unless a field says otherwise. */
const versions = (n: number, more: Record<string, unknown> = {}): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => ({ pr: 1, id: `m${i}`, kind: "removed", file: null, lines: null, wrong: true, suite: "fail", check: "failed", reason: null, seconds: 1, ...more }));
/** One planted run of this repository, as the job and its pull request file leave it. */
const plant = (dir: string, rows: Record<string, unknown>[], job: Record<string, unknown> = {}): void => {
  const at = plantedDir(dir), repo = git(dir, "config", "--get", "remote.origin.url").replace(/^https:\/\/github\.com\/|\.git$/g, "");
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "job.json"), JSON.stringify({ schema: "loki.verify-pr-planted/1", repo, pid: 0, started_at: "2026-11-01T00:00:00Z", ended_at: "2026-11-01T01:00:00Z", prs: [1], versions: null, ...job }));
  const pr = (job["prs"] as number[] | undefined)?.[0] ?? 1;
  writeFileSync(join(at, `pr-${pr}.json`), JSON.stringify({ pr, done: true, not_made: 0, rows }));
};

let repos = 0;
const mkRepo = (named: string[] = []): string => {
  const dir = join(T, `earn-${++repos}`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  put(dir, "app.js", `// ${repos}\n`);
  git(dir, "remote", "add", "origin", `https://github.com/acme/earn-${repos}.git`);
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { merge_without_review: named } }));
  plant(dir, versions(10)); // every case below stands on a clean planted record unless it writes its own
  return dir;
};
const FILE = { docs: (i: number) => `docs/n${i}.md`, code: (i: number) => `src/n${i}.js` };
type How = "kept" | "edited" | "reverted" | "open";
let prs = 0;
/** Adds changes of one kind to the record, oldest first; returns their outcomes. */
const made = (dir: string, kind: keyof typeof FILE, hows: How[]): Record<string, any>[] => {
  const rec = record.repoRecord(dir).dir;
  const slug = git(dir, "config", "--get", "remote.origin.url").replace(/^https:\/\/|\.git$/g, "");
  return hows.map((how) => {
    const n = ++prs;
    const before = git(dir, "rev-parse", "HEAD");
    const sha = put(dir, FILE[kind](n), `${n}\n`);
    git(dir, "reset", "-q", "--hard", before);
    const id = `e10-earn-${n}`;
    const day = new Date(Date.parse("2026-09-01T00:00:00Z") + n * 3_600_000).toISOString();
    const url = `https://${slug}/pull/${n}`;
    mkdirSync(join(dir, ".loki", "runs", id), { recursive: true });
    writeFileSync(join(dir, ".loki", "runs", id, "receipt.json"), JSON.stringify({ base_sha: before, head_sha: sha }));
    record.appendRun(rec, { ev: "start", run_id: id, host_id: "h", source_id: "0123456789abcdef", path: dir, kind: "user", issue: null, branch: id, started_at: day });
    record.appendRun(rec, { ev: "end", run_id: id, host_id: "h", ended_at: day, verdict: "VERIFIED", pr_url: url, pushed: true, worktree: "none", kept_reason: null, copy: null });
    const open = how === "open";
    const o = { v: 1, run_id: id, pr_url: url, read_at: "2026-11-30T00:00:00Z", verdict: "VERIFIED", state: open ? "open" : "merged", merged_at: open ? null : day, delivered_head: sha, final_head: sha, edit: { kind: how === "edited" ? "edited" : "as-delivered", commits: how === "edited" ? 1 : 0, base_merges: 0, files: 1, added: 1, deleted: 0, names: [] }, reverted: how === "reverted" ? { sha } : false, checks: null, review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: 60 }, later_fix: false };
    record.appendOutcome(rec, o);
    return o;
  });
};
const times = (n: number, how: How): How[] => Array<How>(n).fill(how);
/** Stores what became of one change afterwards, as the follower does. */
const later = (dir: string, o: Record<string, any>, more: Record<string, unknown>): any => {
  const next = { ...o, ...more };
  record.appendOutcome(record.repoRecord(dir).dir, next);
  return next;
};
const kindOf = async (dir: string, kind: string): Promise<any> => (await merge.aloneState(dir)).kinds.find((k: { category: string }) => k.category === kind);
const takeBacks = async (dir: string): Promise<any[]> => (await merge.aloneState(dir)).log.filter((l: { act: string }) => l.act === "take_back");
const reasons = async (dir: string): Promise<string> => {
  const base = git(dir, "rev-parse", "HEAD");
  const head = put(dir, `docs/ask-${++prs}.md`, "x\n");
  return (await merge.mergeAnswer(envs.placeOf(dir), base, head)).reasons.join(" | ");
};
const allowed = async (kind: keyof typeof FILE = "docs"): Promise<{ dir: string; os: Record<string, any>[] }> => {
  const dir = mkRepo();
  const os = made(dir, kind, times(10, "kept"));
  const r = await merge.allowAlone(dir, kind, "Lee");
  if (!r.ok) throw new Error(r.say);
  return { dir, os };
};

await row("E1 9 of 10 kept meets the bar; 8 of 10, one taken back and 9 settled do not", async () => {
  const of = async (hows: How[]): Promise<boolean> => {
    const dir = mkRepo();
    made(dir, "docs", hows);
    return (await kindOf(dir, "docs")).record.meets;
  };
  eq([await of([...times(9, "kept"), "edited"]), await of([...times(8, "kept"), "edited", "edited"]), await of([...times(9, "kept"), "reverted"]), await of([...times(9, "kept"), "open"])], [true, false, false, false], "meets");
});
await row("E2 allow under the bar is refused and says the count", async () => {
  const dir = mkRepo();
  made(dir, "docs", times(3, "kept"));
  const r = await merge.allowAlone(dir, "docs", "Lee");
  eq([r.ok, r.say], [false, "docs: 3 of the 10 settled changes that are needed; 3 reviewed or checked and stood, none taken back. Not enough yet. 10 planted wrong versions were judged and none passed. No wrong version is in a docs file, so every one of this repository counts."], "refused");
  eq(JSON.parse(readFileSync(join(dir, ".loki/policies.json"), "utf8")).production.merge_without_review, [], "the file is untouched");
});
await row("E2b the help states the planted rule with the settled one", async () => {
  const r = spawnSync("bun", [src("cli.ts"), "internal", "merge-policy", "--help"], { cwd: T, encoding: "utf8" });
  eq([r.status, r.stdout.includes("wrong versions planted here")], [0, true], `help: ${r.stdout}${r.stderr}`);
});

await row("E3 allow in an agent session and allow with no name are refused", async () => {
  const dir = mkRepo();
  made(dir, "docs", times(10, "kept"));
  const session = await merge.allowAlone(dir, "docs", "Lee", { ...process.env, LOKI_E10_STAGE: "implement" });
  const nameless = await merge.allowAlone(dir, "docs", "");
  eq([session.ok, nameless.ok, (await kindOf(dir, "docs")).allowed], [false, false, false], `${session.say} / ${nameless.say}`);
});
await row("E4 a reverted change takes its kind back, one line with the pull request and by nobody, and only once", async () => {
  const { dir } = await allowed();
  const [o] = made(dir, "docs", ["edited"]); // a person reviewed it and changed it: it is taken back all the same
  const bad = later(dir, o!, { reverted: { sha: o!["final_head"] } });
  eq([await merge.takeBackOnBad(dir, bad), await merge.takeBackOnBad(dir, bad)], [["docs"], []], "taken back once");
  const lines = await takeBacks(dir);
  eq(lines.map((l) => [l.by, l.pr_url, l.why]), [[null, o!["pr_url"], `pull request #${String(o!["pr_url"]).split("/").at(-1)} was reverted`]], "the line");
});
await row("E5 a change to data is never allowed alone", async () => {
  const dir = mkRepo(["schema"]);
  const r = await merge.allowAlone(dir, "schema", "Lee");
  const k = await kindOf(dir, "schema");
  eq([r.ok, r.say, k.allowed, k.can], [false, "A change to data always needs a person.", false, []], "schema");
});
await row("E6 a kind in the policy file with no allow line is not allowed, and the answer says so", async () => {
  const dir = mkRepo(["docs"]);
  made(dir, "docs", times(10, "kept"));
  eq((await kindOf(dir, "docs")).allowed, false, "not allowed");
  const why = await reasons(dir);
  if (!why.includes("no person allowed them here")) throw new Error(why);
});
await row("E7 a line whose signature does not hold does not count", async () => {
  const dir = mkRepo(["docs"]);
  made(dir, "docs", times(10, "kept"));
  appendFileSync(ledger.shipFile(ledger.shipRecordDir(dir)), `${JSON.stringify({ v: 1, id: "ship-forged", kind: "alone", at: "2026-12-01T00:00:00Z", target: null, environment: null, commit: null, by: "Lee", data: { act: "allow", category: "docs" } })}\n`);
  eq([(await kindOf(dir, "docs")).allowed, (await merge.aloneState(dir)).log], [false, []], "forged");
});
await row("E8 after a take-back the merge needs a reviewer", async () => {
  const { dir } = await allowed();
  const before = await reasons(dir);
  if (before.includes("need a reviewer")) throw new Error(before);
  const t = await merge.takeBackAlone(dir, "docs", { by: "Lee", why: "taken back by a person" });
  const after = await reasons(dir);
  eq([t.ok, after.includes("docs changes need a reviewer")], [true, true], after);
});
await row("E9 a rollback and a linked incident take a kind back as a revert does", async () => {
  for (const [kind, words] of [["rollback", "was rolled back"], ["incident", "was linked to an incident"]] as const) {
    const { dir, os } = await allowed();
    const o = os.at(-1)!;
    const bad = later(dir, o, { after_deploy: [{ kind, at: "2026-12-01T00:00:00Z", id: "x", environment: "production", commit: o["final_head"], link: null }] });
    eq(await merge.takeBackOnBad(dir, bad), ["docs"], kind);
    const why = (await takeBacks(dir)).at(-1)!.why as string;
    if (!why.endsWith(words)) throw new Error(why);
  }
});
await row("E11 a protected file or a link needs a person whatever the kind and its record; the scorecard says allowed only with a person's allow", async () => { // plants: drop guardedFile; read the policy file alone in cardParts
  const { dir } = await allowed("code");
  const ask = async (commit: () => void): Promise<string> => {
    const base = git(dir, "rev-parse", "HEAD");
    commit();
    return (await merge.mergeAnswer(envs.placeOf(dir), base, git(dir, "rev-parse", "HEAD"))).reasons.join(" | ");
  };
  for (const path of [".github/CODEOWNERS", ".env.production", ".loki/loki.yaml", "CODEOWNERS"]) {
    const why = await ask(() => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), "x\n"); git(dir, "add", "-f", path); git(dir, "commit", "-qm", "guarded"); });
    if (!why.includes(`${path} is a protected file`)) throw new Error(`${path}: ${why}`);
  }
  const link = await ask(() => { symlinkSync("app.js", join(dir, "alias.js")); git(dir, "add", "alias.js"); git(dir, "commit", "-qm", "link"); });
  if (!link.includes("alias.js is a link")) throw new Error(link);
  const plain = await ask(() => { put(dir, "src/plain.js", "x\n"); });
  if (/protected file|is a link/.test(plain)) throw new Error(plain);
  eq([merge.allowedKinds(dir), merge.allowedKinds(mkRepo(["docs"]))], [["code"], []], "allowed kinds");
});
// planted faults: earnRecord counts a merge nobody reviewed (E12); allowedNow drops `rule === 2` (E13); mergeAnswer drops checkReasons (E14) or its STATUS_NAME filter (E15)
await row("E12 10 merges whose reviews were not read do not meet the bar, and allow is refused with the count", async () => {
  const dir = mkRepo();
  for (const o of made(dir, "docs", times(10, "kept"))) later(dir, o, { review: null });
  const r = await merge.allowAlone(dir, "docs", "Lee");
  eq([(await kindOf(dir, "docs")).record.meets, r.ok, r.say.includes("0 ")], [false, false, true], r.say);
});
await row("E13 an allow signed before reviews were counted is not in force, says it must be earned again, and takes nothing back", async () => {
  const { dir } = await allowed();
  const ledger = await import("../../../loki-ts/src/ship/ledger.ts");
  ledger.appendShip(ledger.shipRecordDir(dir, process.env), { id: ledger.newShipId(new Date()), kind: "alone", at: new Date().toISOString(), target: null, environment: null, commit: null, by: "Lee", data: { act: "allow", category: "docs", why: null, pr_url: null, record: null, trace_id: null } });
  const k = await kindOf(dir, "docs");
  eq([k.allowed, merge.allowedKinds(dir), k.say, (await takeBacks(dir)).length], [false, [], "docs: allowed before reviews were counted. It must earn it again: 10 of the newest 10 were reviewed or checked and stood.", 0], "older allow");
});
await row("E14 and E15 a red host check gives a no with its sentence first; Loki's own status adds no reason", async () => {
  const { dir } = await allowed();
  const base = git(dir, "rev-parse", "HEAD"), head = put(dir, "docs/red.md", "x\n");
  const red = await merge.mergeAnswer(envs.placeOf(dir), base, head, { red: ["build"], running: [] });
  const own = await merge.mergeAnswer(envs.placeOf(dir), base, head, { red: [merge.STATUS_NAME], running: [] });
  eq([red.may, red.reasons[0], own.reasons.filter((x: string) => x.startsWith("A host check"))], [false, "A host check is red: build.", []], red.reasons.join(" | "));
});
await row("E10 the record of one kind does not count for another", async () => {
  const dir = mkRepo();
  made(dir, "docs", times(10, "kept"));
  const r = await merge.allowAlone(dir, "code", "Lee");
  eq([r.ok, (await kindOf(dir, "code")).record.settled], [false, 0], r.say);
});

await row("E16 two spellings of one pull request do not earn two changes", async () => {
  const dir = mkRepo(), os = made(dir, "docs", times(10, "kept")), rec = record.repoRecord(dir).dir;
  const alias = os[0]!.pr_url.replace("/acme/", "/AcMe/") + "/";
  for (const name of ["runs.jsonl", "outcomes.jsonl"]) {
    const file = join(rec, name);
    writeFileSync(file, readFileSync(file, "utf8").replace(os[9]!.pr_url, alias));
  }
  const grant = await merge.allowAlone(dir, "docs", "Lee");
  eq([grant.ok, (await kindOf(dir, "docs")).record.settled], [false, 9], "only nine distinct changes");
  made(dir, "docs", ["kept"]);
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, true, "a tenth distinct change suffices");
});
await row("E17 a mismatched pull request cannot supply another change's outcome", async () => {
  const dir = mkRepo(), os = made(dir, "docs", times(10, "kept"));
  later(dir, os[0]!, { pr_url: os[1]!.pr_url });
  const grant = await merge.allowAlone(dir, "docs", "Lee");
  eq(grant.ok, false, "the run and outcome must name the same pull request");
  eq(JSON.parse(readFileSync(join(dir, ".loki/policies.json"), "utf8")).production.merge_without_review, [], "no grant written");
});
await row("E18 an incomplete run or outcome history stops an existing grant without hiding readable history", async () => {
  const { dir } = await allowed(), rec = record.repoRecord(dir).dir;
  for (const name of ["runs.jsonl", "outcomes.jsonl"]) {
    const file = join(rec, name), saved = readFileSync(file, "utf8");
    for (const damage of [saved + '{"v":1', saved.slice(0, -1), "{}\n" + saved]) {
      writeFileSync(file, damage);
      const grant = await merge.allowAlone(dir, "docs", "Lee");
      eq([grant.ok, /history/.test(grant.say), (await kindOf(dir, "docs")).record.meets], [false, true, false], name);
    }
    const why = await reasons(dir);
    eq(/history/.test(why), true, why);
    eq([record.listRuns(rec).length, record.readOutcomes(rec).size], [10, 10], "display remains readable");
    writeFileSync(file, saved);
  }
  eq((await kindOf(dir, "docs")).record.meets, true, "clean history usable again");
});
await row("E19 a newer reading with a URL alias still takes the kind back and never counts twice", async () => {
  const { dir, os } = await allowed();
  const prev = os[0]!, bad = later(dir, prev, { pr_url: prev.pr_url + "/", reverted: { sha: prev.final_head } });
  eq((await kindOf(dir, "docs")).record.taken_back, 1, "latest confirmed reversion");
  eq(await merge.takeBackOnBad(dir, { ...bad, pr_url: prev.pr_url }), ["docs"], "canonical revocation");
  later(dir, prev, { reverted: false });
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, false, "contradictory later reading cannot erase reversion");
});
await row("E20 a late revert of the earlier run of a pull request cannot be hidden by its next run", async () => {
  const dir = mkRepo(), os = made(dir, "docs", times(11, "kept")), rec = record.repoRecord(dir).dir;
  for (const name of ["runs.jsonl", "outcomes.jsonl"]) {
    const file = join(rec, name);
    writeFileSync(file, readFileSync(file, "utf8").replace(os[10]!.pr_url, os[0]!.pr_url));
  }
  later(dir, os[0]!, { reverted: { sha: os[0]!.final_head } });
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, false, "all observations must agree on a reversion");
});
await row("E21 repeated readings, resumed runs and a missing run are distinct", async () => {
  const dir = mkRepo(), os = made(dir, "docs", times(10, "kept")), rec = record.repoRecord(dir).dir;
  const file = join(rec, "runs.jsonl"), saved = readFileSync(file, "utf8"), lines = saved.trim().split("\n");
  appendFileSync(file, lines[1] + "\n");
  later(dir, os[0]!, { pr_url: os[0]!.pr_url + "/" });
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, true, "resuming an existing run and re-reading the same PR is allowed");
  writeFileSync(file, saved.replace('{"ev":"start"', '{"ev":"end","ev":"start"'));
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, false, "a repeated field makes history ambiguous");
  writeFileSync(file, lines.slice(2).join("\n") + "\n");
  made(dir, "docs", ["kept"]);
  eq((await merge.allowAlone(dir, "docs", "Lee")).ok, false, "an outcome with no matching run");
});

const refused = async (dir: string, words: string, kind: keyof typeof FILE = "docs"): Promise<void> => {
  const r = await merge.allowAlone(dir, kind, "Lee"), k = await kindOf(dir, kind);
  eq([r.ok, k.record.meets, r.say.includes(words), k.say.includes(words)], [false, false, true, true], `${r.say} / ${k.say}`);
};
const earned = (): string => { const dir = mkRepo(); made(dir, "docs", times(10, "kept")); return dir; };
await row("P1 no planted run: the bar is not met, and allow, the state and the merge answer say none is planted", async () => {
  const dir = earned(), before = await allowed();
  rmSync(plantedDir(dir), { recursive: true });
  await refused(dir, "No wrong versions are planted here yet (`loki verify-pr --history planted`).");
  eq((await kindOf(dir, "docs")).record.planted, null, "unknown, not zero");
  rmSync(plantedDir(before.dir), { recursive: true }); // an earlier allow waits for a planted run
  const why = await reasons(before.dir);
  eq([why.includes("No wrong versions are planted here yet"), (await merge.historyHold(before.dir, "docs", process.env))?.includes("No wrong versions are planted here yet")], [true, true], why);
});
await row("P2 nine judged do not meet it; a blocked, stalled, stale or unjudged version is not one of the ten", async () => {
  const dir = earned();
  plant(dir, [...versions(9), ...[null, "blocked", "stalled", "stale"].map((check, i) => ({ ...versions(1, { check })[0], id: `u${i}` }))]);
  await refused(dir, "9 of the 10 planted wrong versions that are needed were judged.");
  eq((await kindOf(dir, "docs")).record.planted, { judged: 9, let_through: 0, not_judged: 4, own: false }, "counts");
});
await row("P3 one that passed refuses the allow and takes an earlier one back once; a later clean run gives nothing back", async () => {
  const { dir } = await allowed();
  plant(dir, [...versions(10), { ...versions(1, { check: "verified", file: "docs/a.md", lines: "3-4" })[0], id: "v", pr: 7 }]);
  eq(await merge.takeBackOnPlanted(dir), ["docs"], "taken back");
  eq(await merge.takeBackOnPlanted(dir), [], "once");
  eq((await takeBacks(dir)).map((l) => [l.by, l.why]), [[null, "a planted wrong version of pull request #7 passed the check (run of 2026-11-01)"]], "the line");
  await refused(dir, "A planted wrong version of pull request #7 passed the check (docs/a.md, lines 3-4).");
  plant(dir, versions(10), { started_at: "2026-11-02T00:00:00Z" });
  eq([(await kindOf(dir, "docs")).allowed, await merge.takeBackOnPlanted(dir)], [false, []], "a person allows it again");
});
await row("P3b a later job that names other pull requests does not forget one that passed", async () => {
  const { dir } = await allowed();
  plant(dir, [...versions(10), { ...versions(1, { check: "verified" })[0], id: "v" }]);
  plant(dir, versions(10), { prs: [2], started_at: "2026-11-02T00:00:00Z" });
  eq([await merge.takeBackOnPlanted(dir), (await kindOf(dir, "docs")).record.planted], [["docs"], { judged: 10, let_through: 1, not_judged: 0, own: false }], "still counted");
  await refused(dir, "A planted wrong version of pull request #1 passed the check");
});
await row("P4 a version that passed in another kind's file does not count for a kind with its own", async () => {
  const { dir } = await allowed();
  plant(dir, [...versions(10, { file: "docs/a.md" }), { ...versions(1, { check: "verified", file: "src/a.js", lines: "1" })[0], id: "v" }]);
  eq([await merge.takeBackOnPlanted(dir), (await kindOf(dir, "docs")).record.meets, (await kindOf(dir, "docs")).record.planted], [[], true, { judged: 10, let_through: 0, not_judged: 0, own: true }], "docs stands");
  eq((await kindOf(dir, "code")).record.planted?.let_through, 1, "code does not");
});
await row("P5 a pull request file or a job that cannot be read does not meet it, and says so", async () => {
  const dir = earned();
  writeFileSync(join(plantedDir(dir), "pr-1.json"), "{");
  await refused(dir, "pr-1.json could not be read");
  writeFileSync(join(plantedDir(dir), "job.json"), "{");
  await refused(dir, "job.json could not be read");
});
await row("P6 a job still running counts what it has; a version not known to be wrong counts for nothing", async () => {
  const dir = earned();
  plant(dir, versions(10), { prs: [1, 2], ended_at: null });
  eq((await kindOf(dir, "docs")).record.meets, true, "the pull request with no file yet is not judged");
  plant(dir, [...versions(9), { ...versions(1, { wrong: null, check: "verified" })[0], id: "n" }, { ...versions(1, { wrong: false, check: "verified" })[0], id: "f" }]);
  eq((await kindOf(dir, "docs")).record.planted, { judged: 9, let_through: 0, not_judged: 0, own: false }, "only wrong ones");
});
await row("P7 a planted run of another repository is not read, from a clone of this one or at the end of its job", async () => {
  const { dir } = await allowed();
  plant(dir, versions(10, { check: "verified" }), { repo: "acme/other" });
  eq([planting.plantedRecord(dir), await merge.takeBackOnPlanted(dir)], [null, []], "not this repository");
  await planting.runPlantedJob(plantedDir(dir), { env: process.env, docker: () => false } as never, () => {});
  eq((await takeBacks(dir)).length, 0, "nothing taken back");
});
await row("P8 the end of a planted job takes the kind back", async () => {
  const { dir } = await allowed();
  plant(dir, [...versions(10), { ...versions(1, { check: "verified" })[0], id: "v" }]);
  let said = "";
  await planting.runPlantedJob(plantedDir(dir), { env: process.env, docker: () => false } as never, (s: string) => { said += s; });
  eq([(await takeBacks(dir)).length, said.includes("docs changes need a reviewer again")], [1, true], said);
});
await row("P9 a change to data is still refused on a clean planted record", async () => {
  const r = await merge.allowAlone(mkRepo(), "schema", "Lee");
  eq([r.ok, r.say], [false, "A change to data always needs a person."], r.say);
});

const NO_JOURNEY = "No journey is confirmed for this repository, so a person merges every change.";
await row("J1 an allowed kind above the bar with no confirmed journey is no, with the one sentence", async () => {
  const { dir } = await allowed();
  const base = git(dir, "rev-parse", "HEAD");
  const head = put(dir, "docs/j1.md", "x\n");
  const a = await merge.mergeAnswer(envs.placeOf(dir), base, head);
  eq([a.may, a.reasons.includes(NO_JOURNEY)], [false, true], a.reasons.join(" | "));
});
await row("J2 with a confirmed, shown to fail, passing journey the journeys say may", async () => {
  const { dir } = await allowed();
  const check = "const r = await fetch(process.env.APP_URL + '/hello'); process.exit(r.ok ? 0 : 1);\n";
  const sha256 = createHash("sha256").update(check).digest("hex");
  mkdirSync(join(dir, ".loki/journeys"), { recursive: true });
  writeFileSync(join(dir, ".loki/journeys/hello.mjs"), check);
  writeFileSync(join(dir, ".loki/journeys.json"), JSON.stringify({ v: 1, journeys: [{ id: "hello", words: "A visitor is greeted", expected: "a greeting", wrong: [], kind: "http", routes: ["/hello"], check: ".loki/journeys/hello.mjs", sha256 }] }));
  const ok = await journeys.confirmJourney(dir, "hello", "Lee");
  if (!ok.ok) throw new Error(ok.say);
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello") });
  try {
    const base = git(dir, "rev-parse", "HEAD");
    const head = put(dir, "docs/j2.md", "x\n");
    const j = await journeys.checkJourneys(dir, { at: head, url: `http://127.0.0.1:${app.port}`, prove: true });
    eq(j.may, true, j.reasons.join(" | "));
    const why = (await merge.mergeAnswer(envs.placeOf(dir), base, head)).reasons.join(" | ");
    if (/journey/i.test(why)) throw new Error(why);
  } finally {
    app.stop(true);
  }
});
const lineAt = (dir: string, by: string | null, data: Record<string, unknown>): void => {
  ledger.appendShip(ledger.shipRecordDir(dir), { id: ledger.newShipId(new Date()), kind: "deliver", at: new Date().toISOString(), target: null, environment: null, commit: null, by, data });
};
await row("D1 no deliver line is off; an unsigned on line and a torn last line are off", async () => {
  const dir = mkRepo();
  eq(merge.deliverState(dir).on, false, "never");
  const on = await merge.deliverOn(dir, { by: "Lee" });
  eq([on.ok, merge.deliverState(dir).on], [true, true], on.say);
  const file = ledger.shipFile(ledger.shipRecordDir(dir));
  appendFileSync(file, '{"v":1,"id":"ship-torn"');
  eq(merge.deliverState(dir), { on: false, by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 }, "torn");
  const other = mkRepo();
  appendFileSync(ledger.shipFile(ledger.shipRecordDir(other)), `${JSON.stringify({ v: 1, id: "ship-forged", kind: "deliver", at: "2026-12-01T00:00:00Z", target: null, environment: null, commit: null, by: "Lee", data: { act: "on" } })}\n`);
  eq(merge.deliverState(other).on, false, "unsigned");
});
await row("D2 an on line past its end date is off", async () => {
  const dir = mkRepo();
  lineAt(dir, "Lee", { act: "on", targets: [], until: "2026-01-01", limit_usd: null });
  eq(merge.deliverState(dir).on, false, "ended");
});
await row("D3 an agent session cannot turn it on, and a pause by Loki is off", async () => {
  const dir = mkRepo();
  const session = await merge.deliverOn(dir, { by: "Lee" }, { ...process.env, LOKI_E10_STAGE: "implement" });
  eq([session.ok, merge.deliverState(dir).on], [false, false], session.say);
  await merge.deliverOn(dir, { by: "Lee" });
  merge.deliverOff(dir, { by: null, why: "a journey failed on what is live" });
  eq([merge.deliverState(dir).on, merge.deliverSay(dir).includes("Loki paused it")], [false, true], merge.deliverSay(dir));
});
await row("G1 a change that edits a journey's check is one protected file line", async () => {
  const dir = mkRepo();
  const base = git(dir, "rev-parse", "HEAD");
  const head = put(dir, ".loki/journeys/x.mjs", "process.exit(0);\n");
  const want = ["protected file changed: .loki/journeys/x.mjs (confirmed journey): a person must accept it"];
  eq([guard.journeyEdits(dir, base, head), guard.journeyEdits(dir, base, null)], [want, want], "lines");
});

process.exit(failed ? 1 : 0);
