// What Loki may do alone (13.22.0, loki-ts/src/ship/merge_policy.ts). New file: the night rows run one fixture per lane. Hermetic: a throwaway HOME, throwaway
// repositories, no network. Usage: HOME=<tmp>/home bun --no-env-file learning-earn.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

let repos = 0;
const mkRepo = (named: string[] = []): string => {
  const dir = join(T, `earn-${++repos}`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  put(dir, "app.js", `// ${repos}\n`);
  git(dir, "remote", "add", "origin", `https://github.com/acme/earn-${repos}.git`);
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { merge_without_review: named } }));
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
    const o = { v: 1, run_id: id, pr_url: url, read_at: "2026-11-30T00:00:00Z", verdict: "VERIFIED", state: open ? "open" : "merged", merged_at: open ? null : day, delivered_head: sha, final_head: sha, edit: { kind: how === "edited" ? "edited" : "as-delivered", commits: how === "edited" ? 1 : 0, base_merges: 0, files: 1, added: 1, deleted: 0, names: [] }, reverted: how === "reverted" ? { sha } : false, checks: null };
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
  eq([r.ok, r.say], [false, "docs: 3 of the 10 settled changes that are needed; 3 merged as delivered and stayed, none taken back. Not enough yet."], "refused");
  eq(JSON.parse(readFileSync(join(dir, ".loki/policies.json"), "utf8")).production.merge_without_review, [], "the file is untouched");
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
await row("E10 the record of one kind does not count for another", async () => {
  const dir = mkRepo();
  made(dir, "docs", times(10, "kept"));
  const r = await merge.allowAlone(dir, "code", "Lee");
  eq([r.ok, (await kindOf(dir, "code")).record.settled], [false, 0], r.say);
});

process.exit(failed ? 1 : 0);
