// E-164: a task's own setup step (npm install) can rewrite a tracked lockfile before the run starts.
// Lockfile-only modifications are allowed at intake and recorded as pre-existing; any other dirty tracked file still refuses. Lives outside engine10 core to keep it under its line cap.
import { existsSync, lstatSync } from "node:fs"; import { dirname, join } from "node:path";
import { safeGit } from "../util/safe_git.ts";

// FC-42: the machine-written lockfile family by name, not a hand-kept list of seven: *.lock, *.lockb, *.lockfile, *-lock.{json,yaml,yml}, go.sum, npm-shrinkwrap.json, Package.resolved.
const LOCKFILE = /(^|\/)([^/]+\.lockb?|[^/]*\.lockfile|lockfile|[^/]+-lock\.(json|ya?ml)|go\.sum|npm-shrinkwrap\.json|Package\.resolved)$/;

// --no-filters: never run a clean filter from the agent-writable .git/config; stderr silenced so a deleted recorded file prints no `fatal:`
export const blob = (repoDir: string, path: string, env: NodeJS.ProcessEnv = process.env): string =>
  safeGit(repoDir, ["hash-object", "-w", "--no-filters", "--", path], { env }).trim();

/** Splits `git status --porcelain` lines into blocking ones and {lockfile path: blob sha} for modified lockfiles. */
export function splitDirty(repoDir: string, lines: string[]): { blocking: string[]; preexisting: Record<string, string> } {
  const blocking: string[] = [];
  const preexisting: Record<string, string> = {};
  for (const l of lines) {
    // the caller trims the whole status output, so the first line may have lost its leading space
    const m = /^([ MADRCU?!]{1,2}) (.+)$/.exec(l);
    if (m && /^(M|MM)$/.test(m[1]!.trim()) && LOCKFILE.test(m[2]!)) preexisting[m[2]!] = blob(repoDir, m[2]!);
    else blocking.push(l);
  }
  return { blocking, preexisting };
}

/** D50-F1 r2: untracked, non-ignored paths present at intake. A discard must never delete or stage them. */
export function untrackedAtIntake(repoDir: string): string[] {
  return safeGit(repoDir, ["ls-files", "-o", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
}

/** D50-F1 r3: path -> "<blob> <octal mode>" for every untracked file at intake (blob written to the object store);
 *  "!<size>:<mtimeMs>:<ctimeMs>" when it cannot be snapshotted (over 50MB, not a regular file, hash failure). */
export function snapshotUntracked(repoDir: string): Record<string, string> {
  const out: Record<string, string> = {}; const mx = Number(process.env.LOKI_E10_SNAPSHOT_MAX), cap = mx > 0 && Number.isFinite(mx) ? mx : 50e6; // bad value -> 50MB default
  for (const p of untrackedAtIntake(repoDir)) {
    let st; try { st = lstatSync(join(repoDir, p)); } catch { out[p] = "!gone"; continue; }
    try { if (!st.isFile() || st.size > cap) throw new Error("skip"); out[p] = `${blob(repoDir, p)} ${(st.mode & 0o777).toString(8)}`; } catch { out[p] = `!${st.size}:${st.mtimeMs}:${st.ctimeMs}`; }
  }
  return out;
}

export function untouchedSinceIntake(repoDir: string, recorded: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!recorded || typeof recorded !== "object") return [];
  return Object.entries(recorded as Record<string, unknown>)
    .filter(([p, h]) => {
      if (h === GONE) return !existsSync(join(repoDir, p));
      try { return blob(repoDir, p, env) === h; } catch { return false; }
    })
    .map(([p]) => p);
}

/** A file of words only (a note, a readme): nothing a check runs reads it, so work that is there is there without it. A list of packages or build rules is
 *  not that, whatever its ending. */
export function wordsOnly(path: string): boolean {
  if (/(^|\/)(requirements|constraints)[^/]*\.txt$|(^|\/)CMakeLists\.txt$/i.test(path)) return false;
  return /\.(md|markdown|rst|adoc|txt)$/i.test(path);
}
/** A recorded tracked path that was deleted, where a file has its blob. */
const GONE = "!deleted";
export interface StoppedEdits { tracked: Record<string, string>; untracked: Record<string, string> }
/** #353: what someone changed in this folder after a run in it was killed, so a resumed run never takes it in as its own work. A killed run beats once
 *  every ALIVE_BEAT_MS (util/run_pid.ts), so a path whose inode changed later than one beat after its last sign of life was not written by it. Tracked
 *  paths as {path: blob}, untracked ones as snapshotUntracked records them; both join the intake record (withStoppedEdits), whose rules the commit
 *  stage, the backstop commit and the run-end commit already follow. A deletion has no inode: its folder's change time stands for it. */
export function editsWhileStopped(repoDir: string, stoppedAtMs: number, graceMs: number): StoppedEdits | null {
  const limit = stoppedAtMs + graceMs;
  const tracked: Record<string, string> = {};
  const untracked: Record<string, string> = {};
  const changedAfter = (path: string): boolean => {
    try { return lstatSync(path).ctimeMs > limit; } catch { return false; }
  };
  const paths = safeGit(repoDir, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ".", ":(exclude).loki"]).split("\0").filter(Boolean);
  for (const p of paths) {
    const full = join(repoDir, p);
    if (!existsSync(full)) {
      let dir = dirname(full);
      while (!existsSync(dir) && dir !== dirname(dir)) dir = dirname(dir); // a removed folder has no change time: the nearest one still there does
      if (changedAfter(dir)) tracked[p] = GONE;
      continue;
    }
    if (changedAfter(full)) tracked[p] = blob(repoDir, p);
  }
  const fresh = snapshotUntracked(repoDir);
  for (const [p, v] of Object.entries(fresh)) if (!p.startsWith(".loki/") && changedAfter(join(repoDir, p))) untracked[p] = v;
  return Object.keys(tracked).length + Object.keys(untracked).length > 0 ? { tracked, untracked } : null;
}

type LogEvent = { type: string; data: Record<string, unknown> };
/** Every edit recorded on the run's run.resumed events (the supervisor writes them), the latest record of a path winning. */
function stoppedEditsOf(events: readonly LogEvent[]): StoppedEdits {
  const all: StoppedEdits = { tracked: {}, untracked: {} };
  for (const e of events) {
    if (e.type !== "run.resumed") continue;
    const s = e.data["stopped_edits"] as Partial<StoppedEdits> | undefined;
    Object.assign(all.tracked, s?.tracked ?? {});
    Object.assign(all.untracked, s?.untracked ?? {});
  }
  return all;
}
/** The intake record with those edits joined to what was dirty or untracked at intake; the record itself when there are none. */
export function withStoppedEdits<T extends Record<string, unknown> | undefined>(intake: T, events: readonly LogEvent[]): T {
  const s = stoppedEditsOf(events);
  if (!intake || Object.keys(s.tracked).length + Object.keys(s.untracked).length === 0) return intake;
  return {
    ...intake,
    preexisting_dirty: { ...((intake["preexisting_dirty"] ?? {}) as object), ...s.tracked },
    preexisting_untracked_blobs: { ...((intake["preexisting_untracked_blobs"] ?? {}) as object), ...s.untracked },
  };
}
const named = (paths: readonly string[]): string => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;
/** The receipt's lines for them. held: files the checks ran with and the change does not carry, so the label is held: a new file of code can be what makes
 *  them pass as much as an edited one. disclosed: new files of words, which are left where they are and no check reads. */
export function stoppedEditNotes(events: readonly LogEvent[]): { held: string[]; disclosed: string[] } {
  const s = stoppedEditsOf(events), tracked = Object.keys(s.tracked), untracked = Object.keys(s.untracked);
  const code = untracked.filter((f) => !wordsOnly(f));
  const words = untracked.filter(wordsOnly);
  const both = [...tracked, ...code];
  return {
    held: both.length ? [`${named(both)} changed in this folder while the run was stopped; not taken in as the run's work, but the checks ran with it there`] : [],
    disclosed: words.length ? [`${named(words)} was added or edited in this folder while the run was stopped; not taken in as the run's work (disclosed, does not cap)`] : [],
  };
}
