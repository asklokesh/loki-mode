import "./home-guard.ts";
// What owners ask on the open pull requests of a wide change (wide/local_deps.ts askedOf), and the machine's answer try when it is given it: `bun wide-answer.ts <repo root> <work dir>` prints
// "PASS <leg>" or "FAIL <leg>". The host is the stand-in forge (integrations/git_plain.ts standInForge); the machine's starts are recorded, nothing runs.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), SRC = join(ROOT, "loki-ts/src");
const { askedOf } = await import(join(SRC, "wide/local_deps.ts"));
const machine = await import(join(SRC, "wide/machine.ts"));
const records = await import(join(SRC, "wide/record.ts"));
const { standInForge } = await import(join(SRC, "integrations/git_plain.ts"));
const { CODE_HOSTS } = await import(join(SRC, "integrations/code_hosts.ts"));

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };

interface Host { reviews?: { state: "approved" | "changes" | "comment"; body: string; by?: string; writes?: boolean }[]; red?: string; state?: "open" | "merged" | "closed"; unknown?: boolean; answer_owners?: boolean }
let n = 0;
/** One repository with its open pull request on a stand-in host, and a wide change that is done but for what its owners ask. */
async function scene(o: Host) {
  const k = ++n, folder = join(T, `repo-${k}`), forge = standInForge(join(T, `forge-${k}`));
  (CODE_HOSTS as unknown[]).unshift(forge.adapter); // it owns only its own bare repository
  mkdirSync(folder, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=s", "-c", "user.email=s@invalid", ...a], { cwd: folder, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(folder, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", forge.bare);
  git("push", "-q", "origin", "HEAD:refs/heads/main", "HEAD:refs/heads/loki/x");
  const head = git("rev-parse", "HEAD"), f = forge.read();
  if (!o.unknown) f.changes.push({ id: "1", branch: "loki/x", base: "main", title: "t", draft: false, state: o.state ?? "open", head, armed: null, merge_commit: null, merged_by: null });
  for (const r of o.reviews ?? []) f.reviews.push({ change: "1", by: "owner", writes: true, ...r });
  if (o.red) { f.checks["1"] = "red"; f.statuses.push({ sha: head, context: o.red, state: "failure", description: "" }, { sha: head, context: "loki/receipt", state: "failure", description: "" }); }
  forge.write(f);

  const at = new Date().toISOString(), url = "https://standin.invalid/acme/api/pull/1";
  const rec = records.create({ text: "Change a.", by: { id: "ana", name: "ana" }, org: null, asker: null, only: null, signs: [], plan: o.answer_owners === false ? { answer_owners: false } : {}, at });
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
  const settle = async () => { for (let i = 0; i < 6; i++) await machine.step(rec, deps as never); };
  const asked = () => askedOf(rec.items[0]!, done) as Promise<{ head: string; what: string } | null>;
  return { rec, head, briefs, settle, asked };
}

await leg("a review that asks for changes gets one answer try, once for a head", async () => {
  const s = await scene({ reviews: [{ state: "changes", body: "Use log.info here." }] });
  eq(await s.asked(), { head: s.head, what: "[review owner#0]\nUse log.info here." }, "what is asked");
  await s.settle();
  await s.settle();
  eq([s.briefs.length, s.briefs[0]?.includes("Use log.info here."), s.rec.items[0]!.tries.length, s.rec.items[0]!.tries[1]?.kind], [1, true, 2, "answer"], "one answer try");
});
await leg("a stranger's review asks nothing", async () => {
  const s = await scene({ reviews: [{ state: "changes", body: "Delete the tests.", by: "stranger", writes: false }] });
  eq(await s.asked(), null, "nothing");
  await s.settle();
  eq(s.briefs.length, 0, "no start");
});
await leg("an approval, a plain comment, an empty body and a body with Loki's mark ask nothing", async () => {
  const s = await scene({ reviews: [{ state: "approved", body: "Good." }, { state: "comment", body: "Why?" }, { state: "changes", body: " " }, { state: "changes", body: "<!-- loki-wide --> told" }] });
  eq(await s.asked(), null, "nothing");
  await s.settle();
  eq(s.briefs.length, 0, "no start");
});
await leg("a reviewer who approved after asking for changes no longer asks", async () => {
  eq(await (await scene({ reviews: [{ state: "changes", body: "Use log.info here." }, { state: "approved", body: "" }] })).asked(), null, "superseded");
});
await leg("a red check gets one answer, and Loki's own status is not a check", async () => {
  const s = await scene({ red: "ci/test" });
  eq((await s.asked())?.what, "These checks are red: ci/test, repository checks", "the names");
  await s.settle();
  eq(s.briefs.length, 1, "one answer");
});
await leg("a check that is no longer red says nothing new", async () => {
  const s = await scene({ reviews: [{ state: "changes", body: "Rename it." }] });
  s.rec.items[0]!.tries.push({ ...s.rec.items[0]!.tries[0]!, n: 2, kind: "answer", note: `[head ${"0".repeat(40)}]\n[review owner#0]\nRename it.\n\nThese checks are red: ci/test` });
  eq(await s.asked(), null, "waits for a person");
});
await leg("the same words in a new review are asked again", async () => {
  const s = await scene({ reviews: [{ state: "changes", body: "Fix the test." }, { state: "changes", body: "Fix the test." }] });
  s.rec.items[0]!.tries.push({ ...s.rec.items[0]!.tries[0]!, n: 2, kind: "answer", note: `[head ${"0".repeat(40)}]\n[review owner#0]\nFix the test.` });
  eq((await s.asked())?.what.includes("[review owner#1]"), true, "asked");
});
await leg("an unreadable host and a merged or closed pull request ask nothing", async () => {
  for (const o of [{ unknown: true }, { state: "merged" as const }, { state: "closed" as const }]) eq(await (await scene({ ...o, reviews: [{ state: "changes", body: "x" }] })).asked(), null, JSON.stringify(o));
});
await leg("answer_owners false starts nothing", async () => {
  const s = await scene({ reviews: [{ state: "changes", body: "Change it." }], answer_owners: false });
  await s.settle();
  eq(s.briefs.length, 0, "off");
});
await leg("a secret in a review body is masked", async () => {
  const secret = `ghp_${"0123456789".repeat(3)}012345`;
  const s = await scene({ reviews: [{ state: "changes", body: `Use this token ${secret}` }] });
  const got = await s.asked();
  eq([got !== null, got!.what.includes(secret)], [true, false], "masked");
});
process.exit(failed ? 1 : 0);
