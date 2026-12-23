// The kept environment of a repository: a box's image with its installed packages, saved once and started from by later runs.
// New file: no file owns a kept environment.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "../../util/atomic.ts";
import { sandboxImage } from "../providers.ts";
import { spawnExec } from "./container.ts";
import type { CheckResult } from "./conformance.ts";
import type { Exec } from "./types.ts";

export interface EnvRef { repo: string; commit: string; ref: string; store: string; size_bytes: number | null; at: string; kept_by: "run" | "person" }
export interface EnvStore { name: string; save(repo: string, commit: string, image: string, keptBy?: EnvRef["kept_by"]): Promise<EnvRef>; restore(repo: string): Promise<{ image: string; ref: EnvRef } | null>; age(repo: string): EnvRef | null; forget(repo: string): Promise<void> }

export const ENV_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const dec = new TextDecoder();
/** The kept environment was made at another commit than the one this run started from. */
export function stale(ref: EnvRef, base: string): boolean { return ref.commit !== base; }
const keyOf = (repo: string): string => {
  if (!ENV_REPO.test(repo) || repo.split("/").includes("..")) throw new Error(`not a repository name: ${repo.slice(0, 80)}`);
  return repo.replace("/", "__");
};
export const envStoreDir = (env: NodeJS.ProcessEnv = process.env): string => (env["LOKI_ENV_STORE"] ?? "").trim() || join(env["HOME"] || homedir(), ".loki", "envs");

export function folderStore(dir: string, exec: Exec = spawnExec): EnvStore {
  const folder = (repo: string): string => join(dir, keyOf(repo));
  const age = (repo: string): EnvRef | null => {
    try {
      const r = JSON.parse(readFileSync(join(folder(repo), "env.json"), "utf8")) as EnvRef;
      return typeof r.ref === "string" && typeof r.commit === "string" ? { ...r, kept_by: r.kept_by === "run" ? "run" : "person" } : null;
    } catch { return null; }
  };
  return {
    name: "folder",
    age,
    async save(repo, commit, image, keptBy = "person") {
      const old = age(repo);
      const at = folder(repo), tar = join(at, "image.tar"), part = join(at, `image.tar.${process.pid}.part`);
      mkdirSync(at, { recursive: true, mode: 0o700 });
      const r = await exec(["docker", "save", "-o", part, image]);
      if (r.code !== 0) {
        rmSync(part, { force: true });
        throw new Error(`the image could not be saved: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
      }
      const moved = await exec(["mv", "-f", part, tar]);
      if (moved.code !== 0) throw new Error("the saved image could not be put in place");
      let size: number | null = null;
      try { size = statSync(tar).size; } catch { /* a stand-in writes no file */ }
      const ref: EnvRef = { repo, commit, ref: image, store: dir, size_bytes: size, at: new Date().toISOString(), kept_by: keptBy };
      atomicWriteJson(join(at, "env.json"), ref);
      // One image a repository: the one this replaces is dropped from the engine once the new one is written whole.
      if (old && old.ref !== image) await exec(["docker", "rmi", old.ref]).catch(() => undefined);
      return ref;
    },
    async restore(repo) {
      try {
        const ref = age(repo), tar = join(folder(repo), "image.tar");
        if (!ref || !existsSync(tar)) return null;
        const r = await exec(["docker", "load", "-i", tar]);
        if (r.code !== 0) return null;
        const loaded = /Loaded image(?: ID)?:\s*(\S+)/.exec(dec.decode(r.stdout))?.[1];
        return loaded ? { image: loaded, ref } : null;
      } catch { return null; }
    },
    async forget(repo) { rmSync(folder(repo), { recursive: true, force: true }); },
  };
}

/** The store of this machine; null when its folder does not exist, so nothing changes for a run. */
export function envStoreOf(env: NodeJS.ProcessEnv = process.env): EnvStore | null {
  const dir = envStoreDir(env);
  try { readdirSync(dir); } catch { return null; }
  return folderStore(dir);
}

export async function conformance(s: EnvStore): Promise<CheckResult[]> {
  const repo = `conformance/env-${randomBytes(4).toString("hex")}`, image = sandboxImage(process.env), out: CheckResult[] = [];
  const check = async (id: number, name: string, f: () => Promise<boolean>): Promise<void> => {
    try {
      const ok = await f();
      out.push({ id, name, result: ok ? "pass" : "fail", why: ok ? "as expected" : "not as expected" });
    } catch (e) {
      out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) });
    }
  };
  await check(1, "save", async () => (await s.save(repo, "0".repeat(40), image)).repo === repo);
  await check(2, "age", async () => s.age(repo)?.commit === "0".repeat(40));
  await check(3, "restore", async () => !!(await s.restore(repo))?.image);
  await check(4, "forget", async () => { await s.forget(repo); return s.age(repo) === null; });
  await check(5, "restore after forget", async () => (await s.restore(repo)) === null);
  return out;
}
