import "./home-guard.ts";
// Guard legs for the `package` deploy target (loki-ts/src/ship/adapters/change_package.ts). Hermetic: a throwaway git repository under the work dir.
// Usage: bun estate-package.ts <repo root> <work dir>. Prints "OK <leg>" or "NO <leg>".
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [ROOT, WORK] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const { DEPLOY_ADAPTERS, deployConformance } = await import(src("ship/adapters/index.ts"));
const p = DEPLOY_ADAPTERS["package"];
mkdirSync(WORK, { recursive: true });
const T = mkdtempSync(join(WORK, "package-"));
const repo = join(T, "repo");
mkdirSync(repo, { recursive: true });
const git = (...args: string[]): string => {
  const g = spawnSync("git", ["-c", "user.name=Loki Test", "-c", "user.email=loki-test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  if (g.status !== 0) throw new Error(`git ${args.join(" ")}: ${g.stderr}`);
  return g.stdout.trim();
};
const commit = (files: Record<string, string>): string => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
};
/** Every file under a folder with a digest of its bytes. */
const held = (dir: string): string => !existsSync(dir) ? "" : (readdirSync(dir, { recursive: true }) as string[]).sort()
  .filter((f) => statSync(join(dir, f)).isFile()).map((f) => `${f} ${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}`).join("\n");
let n = 0;
const fresh = (): string => join(T, `record-${++n}`);
const request = (recordDir: string, at: string, environment = "staging") => ({ id: "d1", repoDir: repo, recordDir, environment, commit: at, secrets: {}, env: {},
  target: { name: "erp", provider: "package", environments: ["staging", "production"], approvers: ["Ada"] } });
const manifest = (ref: string) => JSON.parse(readFileSync(join(ref, "manifest.json"), "utf8"));
const leg = async (name: string, f: () => Promise<boolean>): Promise<void> => {
  let ok = false;
  try { ok = await f(); } catch (e) { console.error((e as Error).message); }
  console.log(`${ok ? "OK" : "NO"} ${name}`);
};

git("init", "-q", "-b", "main");
const A = commit({ "src/zcl_a.clas.abap": "one\n", "note.txt": "n\n" });
const B = commit({ "src/zcl_a.clas.abap": "two\n" });
git("checkout", "-q", "-b", "other", A);
const C = commit({ "src/zcl_a.clas.abap": "three\n" });

await leg("conforms", async () => {
  const dir = fresh();
  return (await deployConformance(p, request(dir, A), { snapshot: () => held(dir) })).length === 0;
});
await leg("package holds the change and is unseen", async () => {
  const got = await p.deploy(request(fresh(), A));
  const m = manifest(got.ref);
  return got.ok && got.unseen === true && got.note === `ready at ${got.ref}; Ada releases it` && m.base === null && m.release_by[0] === "Ada" &&
    readFileSync(join(got.ref, "files/note.txt"), "utf8") === "n\n" && readFileSync(join(got.ref, "objects.txt"), "utf8") === "CLAS ZCL_A\n";
});
await leg("twice writes the same bytes", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B));
  const one = held(dir);
  return (await p.deploy(request(dir, B))).ok && held(dir) === one;
});
await leg("plan writes no package", async () => {
  const dir = fresh();
  const got = await p.plan(request(dir, A));
  return got.ok && got.changes.length > 0 && held(dir) === "";
});
await leg("out of order refused", async () => {
  const dir = fresh();
  await p.deploy(request(dir, B));
  const before = held(dir);
  const same = await p.deploy(request(dir, A)), other = await p.deploy(request(dir, C, "production"));
  return !same.ok && !other.ok && same.ref === null && held(dir) === before;
});
await leg("a repeat is refused once another environment is ahead", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B, "production"));
  const before = held(dir);
  return !(await p.deploy(request(dir, A))).ok && held(dir) === before;
});
await leg("take-back writes the earlier files and names the package it goes behind", async () => {
  const dir = fresh();
  await p.deploy(request(dir, A));
  await p.deploy(request(dir, B));
  const got = await p.rollback(request(dir, A));
  const m = manifest(got.ref);
  return got.ok && m.base === B && m.earlier.some((e: { commit: string; released: string }) => e.commit === B && e.released === "unknown") &&
    readFileSync(join(got.ref, "files/src/zcl_a.clas.abap"), "utf8") === "one\n";
});
rmSync(T, { recursive: true, force: true });
