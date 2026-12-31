// loki-ts/src/engine10/cache.ts -- E-18 per-repo cache (ENGINE.md section 13): repomap/testmap keyed by HEAD^{tree} and the producer fingerprint. Reads never throw (missing or corrupt = miss) and write nothing; callers time writes after the PR.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { homeLokiDir } from "../util/paths.ts"; import { producerFingerprint } from "../util/producer_fingerprint.ts";
import type { RepoMap } from "./repomap.ts";
import type { TestMap } from "./types.ts";
import { readJson } from "../util/atomic.ts";
export { readJson };
/** sha256 of the pinned origin URL, or of the absolute repo path when there  is no origin (ENGINE.md section 13). */
export function repoKey(originUrl: string | null, repoDir: string): string {
  const basis = originUrl && originUrl.trim() !== "" ? originUrl : resolve(repoDir);
  return createHash("sha256").update(basis).digest("hex");
}
/** ~/.loki/cache/v10 (ENGINE.md section 13). Callers may pass their own root  (tests do, to stay off the real home directory). */
export function defaultCacheRoot(): string { return resolve(homeLokiDir(), "cache", "v10"); }
export function repoCacheDir(key: string, cacheRoot: string = defaultCacheRoot()): string { return resolve(cacheRoot, key); }
function isRepoMap(v: unknown): v is RepoMap {
  return typeof v === "object" && v !== null && Array.isArray((v as RepoMap).files) && Array.isArray((v as RepoMap).entries);
}
function isTestMap(v: unknown): v is TestMap {
  return typeof v === "object" && v !== null && Array.isArray((v as TestMap).runners) && Array.isArray((v as TestMap).tests);
}
let tmpSeq = 0;
/** Cache files are private (dir 0700, file 0600, re-applied when the dir pre-existed loose) and land through a temp file plus rename, so a reader never sees a partial file and no temp file outlives a failed write. */
export function writeJson(path: string, dir: string, data: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${path}.${process.pid}.${tmpSeq++}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}
/** TEN-STABILITY-45: after a write keep the newest 5 `<prefix>*.json` files (the one just written always survives). Never throws. */
export function pruneCache(dir: string, prefix: string, keepPath: string, keep = prefix === "slice-" ? 500 : 5): void {
  const mt = (f: string): number => { try { return statSync(resolve(dir, f)).mtimeMs; } catch { return 0; } };
  try { readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".json") && f !== basename(keepPath)).sort((x, y) => mt(y) - mt(x) || (x < y ? 1 : -1)).slice(keep - 1).forEach((f) => { try { unlinkSync(resolve(dir, f)); } catch { /* best effort */ } }); } catch { /* prune failure never fails a write */ }
}
const LEGACY_PREFIX: Record<string, string> = { "repomap-": "repomap2-" }; // the pre-producer-binding name; nothing reads it any more, so the first write removes them all
const writeAndPrune = (path: string, dir: string, prefix: string, data: unknown): void => { writeJson(path, dir, data); pruneCache(dir, prefix, path); const old = LEGACY_PREFIX[prefix]; if (old) pruneCache(dir, old, path, 1); };
// The producer fingerprint sits in the name next to the tree hash, so a builder change is a different key, not a bumped prefix.
const BUILDER_SETTINGS = ["LOKI_E10_REPOMAP_MAX_FILES", "LOKI_E10_PY_IMPORT_RESOLVE", "LOKI_E10_JS_IMPORT_RESOLVE", "LOKI_E10_EVIDENCE_PER_PACKAGE", "LOKI_E10_PYTEST_FALLBACK"] as const; // what the builders read from the environment: set, it is part of the key
const settled = (fp: string): string => (BUILDER_SETTINGS.every((k) => !process.env[k]) ? fp : createHash("sha256").update(JSON.stringify([fp, ...BUILDER_SETTINGS.map((k) => process.env[k] ?? "")])).digest("hex"));
export const cacheFileName = (kind: "repomap" | "testmap", tree: string, fp: string = producerFingerprint()): string => `${kind}-${settled(fp).slice(0, 16)}-${tree}.json`;
export const readRepoMapCache = (dir: string, tree: string, fp: string = producerFingerprint()): RepoMap | null => readJson<RepoMap>(resolve(dir, cacheFileName("repomap", tree, fp)), isRepoMap);
export const writeRepoMapCache = (dir: string, tree: string, map: RepoMap, fp: string = producerFingerprint()): void => writeAndPrune(resolve(dir, cacheFileName("repomap", tree, fp)), dir, "repomap-", map);
export const readTestMapCache = (dir: string, tree: string, fp: string = producerFingerprint()): TestMap | null => readJson<TestMap>(resolve(dir, cacheFileName("testmap", tree, fp)), isTestMap);
export const writeTestMapCache = (dir: string, tree: string, map: TestMap, fp: string = producerFingerprint()): void => writeAndPrune(resolve(dir, cacheFileName("testmap", tree, fp)), dir, "testmap-", map);
function viaCache<T>(hit: T | null, build: () => T, save: (m: T) => void): T {
  if (hit) return hit;
  const m = build();
  try { save(m); } catch { /* an unwritable cache only costs the next round a rebuild */ }
  return m;
}
/** Same tree hash as an earlier fix round: reuse the stored map; otherwise build once and store. */
export const cachedRepoMap = (dir: string, tree: string, build: () => RepoMap, fp: string = producerFingerprint()): RepoMap => viaCache(readRepoMapCache(dir, tree, fp), build, (m) => writeRepoMapCache(dir, tree, m, fp));
export const cachedTestMap = (dir: string, tree: string, build: () => TestMap, fp: string = producerFingerprint()): TestMap => viaCache(readTestMapCache(dir, tree, fp), build, (m) => writeTestMapCache(dir, tree, m, fp));
/** #283 slice journal: sha256 of the slice card plus the base sha. A unit whose card and base are unchanged and whose result is journaled is not dispatched again. The length prefix keeps ("ab","c") and ("a","bc") apart. */
export const sliceKey = (card: string, baseSha: string): string => createHash("sha256").update(`${card.length}:${card}\0${baseSha}`).digest("hex");
export interface SliceJournalEntry { gid: string; n: number; id: string; head: string }
const isJournalEntry = (v: unknown): v is SliceJournalEntry => {
  const e = v as SliceJournalEntry | null;
  return typeof e === "object" && e !== null && typeof e.gid === "string" && typeof e.id === "string" && typeof e.head === "string" && Number.isInteger(e.n);
};
export const readSliceJournal = (dir: string, key: string): SliceJournalEntry | null => readJson<SliceJournalEntry>(resolve(dir, `slice-${key}.json`), isJournalEntry);
export const writeSliceJournal = (dir: string, key: string, entry: SliceJournalEntry): void => writeAndPrune(resolve(dir, `slice-${key}.json`), dir, "slice-", entry);
