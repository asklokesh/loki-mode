// Repo + .loki path resolution.
// Mirrors autonomy/loki:67-91 (find_skill_dir) and :128 (LOKI_DIR default).
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));

// Walk up from the bundle/source location until we find a directory
// containing both VERSION and autonomy/loki -- the repo root marker.
// This works for both `bun src/cli.ts` (HERE = loki-ts/src/util) and
// `bun loki-ts/dist/loki.js` (HERE = loki-ts/dist), avoiding the bug
// where a hardcoded depth resolved to the wrong directory in dist mode.
function findRepoRoot(): string {
  let dir = HERE;
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, "VERSION")) && existsSync(resolve(dir, "autonomy/loki"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fallback (older behavior) -- 3 levels up from src/util/paths.ts.
  return resolve(HERE, "..", "..", "..");
}

export const REPO_ROOT = findRepoRoot();
/** Where the session image holds its own Loki (docker/Dockerfile.sandbox). */
export const IMAGE_ROOT = "/opt/loki-mode";

/** Left in a kept copy of the package that a run works from (util/engine_copy.ts). */
export const KEPT_COPY_MARK = ".loki-kept-copy";
/** The installed package: REPO_ROOT, except in a run that works from a kept copy, where what belongs to the install (the Hub it starts, the
 *  update command it names) still means the folder the person installed. */
export function installRoot(): string {
  const from = process.env["LOKI_INSTALL_ROOT"];
  return from && existsSync(resolve(REPO_ROOT, KEPT_COPY_MARK)) ? from : REPO_ROOT;
}

// Public marker-walk helper for callers that need to start from a specific
// HERE (e.g., version.ts handles its own import.meta.url for deferred lookup).
export function findRepoRootForVersion(here: string): string {
  let dir = here;
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, "VERSION")) && existsSync(resolve(dir, "autonomy/loki"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(here, "..", "..", "..");
}

// Honor LOKI_DIR env var; default to ./.loki relative to cwd (bash idiom).
export function lokiDirFor(cwd: string): string {
  return process.env["LOKI_DIR"] ?? resolve(cwd, ".loki");
}

export function lokiDir(): string {
  return lokiDirFor(process.cwd());
}

export function homeLokiDir(): string {
  return resolve(homedir(), ".loki");
}

/** A PATH with its absolute folders only. Bun 1.4 answers a relative entry with an absolute file, so the answer alone no longer shows where it came from. */
export const absoluteEntries = (path: string): string => path.split(delimiter).filter((d) => isAbsolute(d)).join(delimiter);
