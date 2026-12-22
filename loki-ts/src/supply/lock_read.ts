// Reads the packages out of dependency files, for the scan for known holes only. New file: util/lock_ecosystems.ts owns which lockfile belongs to which
// tool, and no file reads what one holds. Declarations only so far: every function throws.

export type Ecosystem = "npm" | "PyPI" | "Go" | "crates.io";
/** One file. text null: it is there and could not be read (binary, too large, no access), so it is never taken for an empty one. */
export interface LockText { path: string; text: string | null }
export type Origin = "public" | "private" | "unknown";
export interface Pkg { ecosystem: Ecosystem; name: string; version: string; file: string; direct: boolean | null; dev: boolean | null; /** the direct packages that bring it in */ via: string[]; origin: Origin }
/** ecosystem null: one Loki does not read at all. withheld: names in this file that sendable() keeps back; more than 0 makes it partial. */
export interface FileRead { path: string; ecosystem: Ecosystem | null; state: "read" | "partial" | "unread"; why: string; packages: number; withheld: number }
export interface PrivateNames { isPrivate(e: Ecosystem, name: string): boolean; send_unknown: boolean }

/** The user's own registry settings and the Go tool's, `go env -w` values included (hence async), plus the organisation's prefixes. rule null: no prefixes, unknown not sent.
 *  userConfigPrivate and goPrivate (supply_guard.ts) name the ecosystems npm, pypi, go, cargo. o.goEnv: a fixture's answer in place of `go env`. */
export async function privateNames(repoDir: string, env: NodeJS.ProcessEnv, rule: { private_prefixes: string[]; send_unknown: boolean } | null, o?: { goEnv?: Record<string, string> }): Promise<PrivateNames> { throw new Error("not built"); }
/** public, or unknown with send_unknown on; never private. */
export function sendable(p: Pick<Pkg, "ecosystem" | "name" | "origin">, priv: PrivateNames): boolean { throw new Error("not built"); }
/** Every dependency file, manifests and files of ecosystems Loki does not read included. commit null: the working tree; else git show, nothing is checked out.
 *  null: the commit or the folder could not be read. [] means there is no such file. */
export function depFilesAt(repoDir: string, commit: string | null): LockText[] | null { throw new Error("not built"); }
/** Pure. One FileRead for each file handed in. */
export function readDeps(files: readonly LockText[], priv: PrivateNames): { packages: Pkg[]; reads: FileRead[] } { throw new Error("not built"); }
/** Below, equal, above as -1, 0, 1. null: cannot be ordered. */
export function cmpVersion(e: Ecosystem, a: string, b: string): number | null { throw new Error("not built"); }
/** true across a major, across a minor below 1.0, across a patch below 0.1. null: cannot be ordered; the caller treats that as breaking. */
export function breaking(e: Ecosystem, from: string, to: string): boolean | null { throw new Error("not built"); }
