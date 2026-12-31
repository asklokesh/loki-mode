import "./home-guard.ts";
// An open pull request of a wide change that must take in its base (wide/local_deps.ts askedOf; integrations/github.ts mergeState):
// `bun wide-conflict.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>". The host is the stand-in forge; its merge read is
// GitHub's own, over a stand-in gh that gives the two words. The machine's starts are recorded, nothing runs.
// The legs give askedOf to the machine themselves; no product deps do yet (the last leg).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), SRC = join(ROOT, "loki-ts/src");
const { askedOf, localDeps } = await import(join(SRC, "wide/local_deps.ts"));
const machine = await import(join(SRC, "wide/machine.ts"));
const records = await import(join(SRC, "wide/record.ts"));
const { standInForge } = await import(join(SRC, "integrations/git_plain.ts"));
const { CODE_HOSTS } = await import(join(SRC, "integrations/code_hosts.ts"));
const { githubAdapter } = await import(join(SRC, "integrations/github.ts"));

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };
// askedOf reads a host once a minute; a leg that reads again moves the clock past that.
const real = Date.now;
let ahead = 0;
Date.now = () => real() + ahead;

/** What gh says of the pull request; null: a host that has neither field. */
type Words = { mergeable?: string; mergeStateStatus?: string; base?: string; state?: string } | null;
// the adapter answers only for the origin of the checkout it is asked from, so its read has a checkout of a github.com address
const GH_ORIGIN = "https://github.com/acme/api.git", ghDir = join(T, "gh");
mkdirSync(ghDir, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: ghDir });
execFileSync("git", ["remote", "add", "origin", GH_ORIGIN], { cwd: ghDir });
/** GitHub's own merge read of those words. */
async function gitHubSays(w: NonNullable<Words>, head: string) {
  const row = { state: w.state ?? "OPEN", headRefOid: head, baseRefName: w.base ?? "main", mergeCommit: null, mergedBy: null, autoMergeRequest: {}, isDraft: false, isCrossRepository: false, mergeable: w.mergeable, mergeStateStatus: w.mergeStateStatus };
  const gh = githubAdapter({ gh: async () => ({ code: 0, stderr: "", stdout: JSON.stringify(row) }) });
  const r = await gh.mergeState({ repoDir: ghDir, pinnedOrigin: GH_ORIGIN, env: {}, change: "1" });
  if (!r.ok) throw new Error(r.reason);
  return r.value;
}

let n = 0;
/** One repository with its open pull request, and a wide change that is done but for what stands on it. */
async function scene(words: Words, review?: string, red?: string) {
  const k = ++n, folder = join(T, `repo-${k}`), forge = standInForge(join(T, `forge-${k}`));
  const host = { words, head: "" };
  const own = forge.adapter.mergeState.bind(forge.adapter);
  forge.adapter.mergeState = async (a: never) => {
    if (host.words === null) return own(a);
    const v = await gitHubSays(host.words, host.head);
    return { ok: true as const, value: host.words.base === "" ? { ...v, base: null } : v };
  };
  (CODE_HOSTS as unknown[]).unshift(forge.adapter); // it owns only its own bare repository
  mkdirSync(folder, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=s", "-c", "user.email=s@invalid", ...a], { cwd: folder, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(folder, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", forge.bare);
  git("push", "-q", "origin", "HEAD:refs/heads/main", "HEAD:refs/heads/loki/x");
  host.head = git("rev-parse", "HEAD");
  const f = forge.read();
  f.changes.push({ id: "1", branch: "loki/x", base: "main", title: "t", draft: false, state: "open", head: host.head, armed: null, merge_commit: null, merged_by: null });
  if (review) f.reviews.push({ change: "1", by: "owner", writes: true, state: "changes", body: review });
  if (red) { f.checks["1"] = "red"; f.statuses.push({ sha: host.head, context: red, state: "failure", description: "" }); }
  forge.write(f);

  const at = new Date().toISOString(), url = "https://standin.invalid/acme/api/pull/1";
  const rec = records.create({ text: "Change a.", by: { id: "ana", name: "ana" }, org: null, asker: null, only: null, signs: [], plan: {}, at });
  rec.stage = "done";
  rec.scope_approved = { by: { id: "ana", name: "ana" }, at, items_sha256: "0".repeat(64) };
  rec.waves = [{ n: 0, repos: [], started_at: at, ended_at: at }] as never;
  const done = { n: 1, request_id: "r1", source_id: "s", run_id: "run-1", started_at: at, ended_at: at, label: "VERIFIED", pr_url: url, pr_state: "open" as const, cost_usd: null, way_sha256: null, note: null, said: null };
  rec.items = [{ repo: "acme/api", source_id: "s", folder, place: "in", placed_by: { id: "ana", name: "ana" }, reason: "", hits: [], hits_total: 0, hits_more: false, owners: [], needs: [], wave: 1, pilot_why: null, state: "ended", tries: [done], note: null }] as never;

  const briefs: string[] = [];
  const deps = {
    now: () => new Date().toISOString(), save: () => {}, emit: () => {},
    start: async (_r: unknown, _i: unknown, brief: string) => { briefs.push(brief); return { request_id: `req-${briefs.length}` }; },
    follow: async (_r: unknown, _i: unknown, t: { n: number }) => ({ ended: true, source_id: "s", run_id: `run-${t.n}`, label: "VERIFIED", pr_url: url, pr_state: "open" as const, cost_usd: null, waits: null }),
    unanswered: (_r: unknown, item: never, t: never) => askedOf(item, t),
  };
  const settle = async () => { ahead += 61_000; for (let i = 0; i < 6; i++) await machine.step(rec, deps as never); };
  const asked = () => askedOf(rec.items[0]!, done) as Promise<{ head: string; what: string } | null>;
  return { host, briefs, settle, asked };
}

const CONFLICT = "This pull request conflicts with main. Merge main into this branch and resolve the conflicts so that the change still does what it did. Do not rebase or force-push.";
const BEHIND = "This pull request is behind main, which must be merged in before it can merge. Merge main into this branch.";
const mark = (head: string) => `[base main at ${head}]\n`;
const TAKE = "[take base]\n\n";
const dirty = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };

await leg("a conflicting pull request gets one answer try for a head, read twice, and another when a new head still conflicts", async () => {
  const s = await scene(dirty), first = s.host.head;
  eq(await s.asked(), { head: first, what: `${TAKE}${mark(first)}${CONFLICT}` }, "what is asked");
  await s.settle();
  await s.settle();
  eq([s.briefs.length, s.briefs[0]?.includes(CONFLICT)], [1, true], "one try for one head");
  eq(s.briefs[0]!.split("<asked_on_the_pull_request>")[0]!.includes("merge that base branch into this one"), true, "Loki's own ask stands outside the data");
  s.host.head = "1".repeat(40);
  await s.settle();
  await s.settle();
  eq([s.briefs.length, s.briefs[1]?.includes(mark("1".repeat(40)))], [2, true], "the new head is asked once");
});
await leg("either of GitHub's two words for a conflict is enough, and MERGEABLE says there is none", async () => {
  const head = "2".repeat(40);
  eq((await gitHubSays({ mergeable: "CONFLICTING", mergeStateStatus: "UNKNOWN" }, head)).conflicts, true, "mergeable");
  eq((await gitHubSays({ mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" }, head)).conflicts, true, "status");
  eq((await gitHubSays({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }, head)).conflicts, false, "none");
  const shut = await gitHubSays({ ...dirty, state: "CLOSED" }, head);
  eq(["conflicts" in shut, "behind" in shut], [false, false], "a closed one has neither");
});
await leg("UNKNOWN is unknown and asks nothing", async () => {
  const s = await scene({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
  eq(["conflicts" in (await gitHubSays(s.host.words!, s.host.head)), await s.asked()], [false, null], "no part");
});
await leg("MERGEABLE with BEHIND asks for the base to be merged in", async () => {
  const s = await scene({ mergeable: "MERGEABLE", mergeStateStatus: "BEHIND" });
  eq((await s.asked())?.what, `${TAKE}${mark(s.host.head)}${BEHIND}`, "behind");
});
await leg("no base name, no part", async () => {
  eq(await (await scene({ ...dirty, base: "" })).asked(), null, "nothing");
});
await leg("a host without the fields asks nothing", async () => {
  eq(await (await scene(null)).asked(), null, "nothing");
});
await leg("a review comes before the conflict, and the conflict before the red checks", async () => {
  const s = await scene(dirty, "Rename it.", "ci/test");
  eq((await s.asked())?.what, `${TAKE}[review owner#0]\nRename it.\n\n${mark(s.host.head)}${CONFLICT}\n\nThese checks are red: ci/test, repository checks`, "order");
  await s.settle();
  await s.settle();
  eq(s.briefs.length, 1, "one try for both");
});
await leg("a review that writes the marks itself does not make Loki ask for the base", async () => {
  const s = await scene({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }, `[take base]\n\n${mark("3".repeat(40))}${CONFLICT}`);
  await s.settle();
  eq([s.briefs.length, s.briefs[0]!.split("<asked_on_the_pull_request>")[0]!.includes("merge that base branch")], [1, false], "data stays data");
});
// Until a start can go on with the open pull request, giving askedOf to the machine would open a second one. Plant: set `unanswered` in either deps.
await leg("neither the command nor the Hub gives the machine what is asked", async () => {
  eq(localDeps({ PATH: process.env.PATH, HOME: process.env.HOME }).unanswered, undefined, "loki wide");
  eq(readFileSync(join(ROOT, "packages/control-plane/src/server/wide_deps.ts"), "utf8").includes("unanswered"), false, "the Hub");
});
process.exit(failed ? 1 : 0);
