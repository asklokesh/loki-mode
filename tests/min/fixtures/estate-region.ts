import "./home-guard.ts";
// Guard cases for loki-ts/src/transform/region.ts: a region that is or may be production is never run in, and a case that differs or did not run is
// never "equal", the reasons hold no recorded value or error text, and nothing is "unchanged" unless each planted wrong version is caught. Run as: bun tests/min/fixtures/estate-region.ts <repo root> <work dir>. It prints "OK <leg>" or "NO <leg>".
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RegionRunner } from "../../../loki-ts/src/transform/region.ts";

const [root, work] = process.argv.slice(2);
if (!root || !work) throw new Error("usage: estate-region.ts <repo root> <work dir>");
const { compareInRegion, regionProof, standInRegion } = (await import(join(resolve(root), "loki-ts/src/transform/region.ts"))) as typeof import("../../../loki-ts/src/transform/region.ts");
const { main } = (await import(join(resolve(root), "loki-ts/src/transform/cli.ts"))) as typeof import("../../../loki-ts/src/transform/cli.ts");
const { recordDir, repoId } = (await import(join(resolve(root), "loki-ts/src/util/repo_record.ts"))) as typeof import("../../../loki-ts/src/util/repo_record.ts");

let failed = 0;
const leg = (ok: boolean, name: string): void => {
  if (!ok) failed++;
  console.log(`${ok ? "OK" : "NO"} ${name}`);
};
const line = (id: string, v: string): string => JSON.stringify({ case: id, got: { return: { t: "text", v } } });
const cases = [{ case: "a" }, { case: "b" }];
const same = [line("a", "1"), line("b", "2")];

/** A stand-in from these lines, and the sides it was asked to run, in order. */
function region(name: string, production: unknown, old: string[], next: string[], planted: Record<string, string[]> = {}, commit = "0".repeat(40)): { dir: string; runner: RegionRunner; ran: string[] } {
  const dir = join(resolve(work!), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "region.json"), JSON.stringify({ name, production, commit }));
  writeFileSync(join(dir, "old.jsonl"), old.join("\n"));
  writeFileSync(join(dir, "new.jsonl"), next.join("\n"));
  for (const [wrong, lines] of Object.entries(planted)) {
    mkdirSync(join(dir, "planted"), { recursive: true });
    writeFileSync(join(dir, "planted", `${wrong}.jsonl`), lines.join("\n"));
  }
  const inner = standInRegion(dir);
  const ran: string[] = [];
  return { dir, ran, runner: { ...inner, run: (side, list) => (ran.push(side), inner.run(side, list)) } };
}

const good = region("equal", false, same, same);
const g = await compareInRegion(good.runner, cases);
leg(g.equal && g.compared === 2 && good.ran.join() === "old,new", "the same results are equal, old then new, once each");

for (const [name, production] of [["production", true], ["unknown", null]] as const) {
  const r = region(name, production, same, same);
  const got = await compareInRegion(r.runner, cases);
  leg(!got.equal && got.compared === 0 && got.not_run.length === 2 && r.ran.length === 0, `production ${production} is refused before any run`);
}

const one = await compareInRegion(region("differs", false, same, [line("a", "1"), line("b", "3")]).runner, cases);
leg(!one.equal && one.differ.join() === "b" && one.compared === 2, "one case that differs is not equal");

for (const side of ["old", "new"] as const) {
  const r = region(`missing-${side}`, false, side === "old" ? [line("a", "1")] : same, side === "new" ? [line("a", "1")] : same);
  const got = await compareInRegion(r.runner, cases);
  leg(!got.equal && got.not_run.join() === "b" && got.compared === 1, `a case with no ${side} result is not run, and not equal`);
}

const none = await compareInRegion(region("none", false, [], []).runner, []);
leg(!none.equal && none.compared === 0 && none.reasons.length > 0, "zero cases are not equal");

const told = await compareInRegion(region("told", false, [line("a", "old-secret"), line("b", "2")], [line("a", "new-secret"), JSON.stringify({ case: "b", error: "error-secret" })]).runner, cases);
leg(told.differ.join() === "a" && told.not_run.join() === "b" && !JSON.stringify(told).includes("secret"), "a difference and an error are named without their text");

const sha = "0".repeat(40);
const wrong = [line("a", "1"), line("b", "9")];

const bare = await regionProof(region("bare", false, same, same).runner, cases, sha);
leg(bare.comparison.equal && !bare.unchanged && bare.planted.length === 0 && bare.reasons.includes("no wrong version was planted, so nothing shows these cases would notice one"), "equal with no wrong version planted is not shown unchanged");

const missed = region("missed", false, same, same, { caught: wrong, missed: same });
const m = await regionProof(missed.runner, cases, sha);
leg(!m.unchanged && m.planted.map((x) => `${x.name}:${x.caught}:${x.by.join()}`).join(" ") === "caught:true:b missed:false:" && missed.ran.join() === "old,new,planted:caught,planted:missed", "a planted version no case notices is not shown unchanged, and each side runs once");

const short = await regionProof(region("short", false, same, same, { half: [line("a", "1")] }).runner, cases, sha);
leg(!short.unchanged && short.planted.length === 1 && short.planted[0]!.caught === null, "a planted case that did not run gives unknown, not caught and not missed");

const unsure = region("unsure", null, same, same, { caught: wrong });
const u = await regionProof(unsure.runner, cases, sha);
leg(!u.unchanged && u.planted.length === 0 && unsure.ran.length === 0, "a proof in a region not known to be test is refused before any run");

// a commit of its own: only the full id of a real commit gets a proof kept
const repo = join(resolve(work), "repo");
const git = (...args: string[]): string => String(spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).stdout ?? "").trim();
mkdirSync(repo, { recursive: true });
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "base");
const head = git("rev-parse", "HEAD");
const list = join(resolve(work), "cases.jsonl");
writeFileSync(list, cases.map((c) => JSON.stringify(c)).join("\n"));
const proven = region("proven", false, same, same, { caught: wrong }, head);
const compare = (commit: string): Promise<number> => main(["region", "compare", "--cases", list, "--stand-in", proven.dir, "--commit", commit, "--repo", repo]);
const at = (commit: string): string => join(recordDir(repoId(repo)), "region", `${commit}.json`);
const codes = [await compare(head), await compare(sha), await compare(head.slice(0, 12))];
const kept = existsSync(at(head)) ? (JSON.parse(readFileSync(at(head), "utf8")) as { commit?: string; unchanged?: boolean; stand_in?: boolean }) : {};
leg(codes[0] === 0 && kept.commit === head && kept.unchanged === true && kept.stand_in === true, "a proof is kept for the commit, and says it ran on a stand-in");
leg(codes[0] === 0 && codes[1] !== 0 && codes[2] !== 0 && !existsSync(at(sha)) && !existsSync(at(head.slice(0, 12))), "an unknown or short commit writes nothing");
const stale = region("stale", false, same, same, { caught: wrong });
const code = await main(["region", "compare", "--cases", list, "--stand-in", stale.dir, "--commit", head, "--repo", repo]);
const other = JSON.parse(readFileSync(at(head), "utf8")) as { commit?: string; unchanged?: boolean; cases_sha256?: string };
leg(code !== 0 && other.unchanged === false && other.commit === sha && /^[0-9a-f]{64}$/.test(other.cases_sha256 ?? ""), "a region running another commit is not shown unchanged");

process.exit(failed ? 1 : 0);
