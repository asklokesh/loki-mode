// First run (#923): the clock from a fresh install to the first labelled result. Each step of docs/QUICKSTART.md says how long it has been, and the run that
// gives the first label says the total; after that nothing is ever printed again. New file: repo_record.ts and first_run_repo.ts are about a repository, and
// nothing owned a machine's first run. Kept on this machine only (~/.loki/first-label.json); it is never sent anywhere.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { installRoot } from "./paths.ts";

export interface FirstLabel { started_at: string; since: "the install" | "the first timed step" | "your first Loki command"; steps: { step: string; at: string }[]; label?: string; seconds?: number }
export interface ClockEnv { env?: NodeJS.ProcessEnv; now?: number; root?: string }

/** A clock older than this measures a night's sleep, not a first run. */
const WINDOW_MS = 24 * 3600_000;
/** What a machine that has run Loki before holds; a new install there is an upgrade, never a first run. */
const USED = ["repos", "keys", "control.db", "runs"];
const LABELS = new Set(["VERIFIED", "TESTED", "NOT PROVEN", "FAILED", "ALREADY_SATISFIED"]);

const homeOf = (env: NodeJS.ProcessEnv): string => join(env["HOME"] || homedir(), ".loki");
const words = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
};

/** When this copy was installed: the time its folder was made, for a package manager's copy made in the last day. Null when that cannot be told. */
function installedAt(root: string, now: number): number | null {
  if (!/[\\/]node_modules[\\/]/.test(`${root}/`)) return null;
  try {
    const made = statSync(root).birthtimeMs;
    return made > now - WINDOW_MS && made <= now ? made : null;
  } catch { return null; }
}

function open(o: ClockEnv): { file: string; clock: FirstLabel; now: number } | null {
  const env = o.env ?? process.env, now = o.now ?? Date.now();
  if (env["CI"]) return null;
  const home = homeOf(env), file = join(home, "first-label.json");
  if (existsSync(file)) {
    let clock: FirstLabel;
    try { clock = JSON.parse(readFileSync(file, "utf8")) as FirstLabel; } catch { return null; }
    const elapsed = now - Date.parse(clock.started_at);
    if (clock.label || !Array.isArray(clock.steps) || !(elapsed >= 0 && elapsed < WINDOW_MS)) return null;
    if (clock.since === "your first Loki command") clock.since = "the first timed step";
    if (clock.since !== "the install" && clock.since !== "the first timed step") return null;
    return { file, clock, now };
  }
  if (USED.some((x) => existsSync(join(home, x)))) return null;
  const made = installedAt(o.root ?? installRoot(), now);
  return { file, clock: { started_at: new Date(made ?? now).toISOString(), since: made === null ? "the first timed step" : "the install", steps: [] }, now };
}

function save(file: string, clock: FirstLabel): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(clock, null, 2)}\n`);
}

/** True while this is still a first run. Writes nothing. */
export function firstRunOpen(o: ClockEnv = {}): boolean {
  try {
    return open(o) !== null;
  } catch { return false; }
}

export interface RoadFacts { git: boolean; model: "ok" | "no" | "unknown"; host: "ok" | "no" | "none"; inRepo: boolean; hub: boolean | null }

/** The one next step of a person who has finished nothing yet: one sentence and at most one command. Pure. */
export function roadNext(f: RoadFacts): { say: string; run: string | null } {
  if (!f.git) return { say: "Git is missing. Install Git, then check again:", run: "loki doctor" };
  if (f.model === "no") return { say: "The model is not signed in. Sign in:", run: "claude auth login" };
  if (f.host === "no") return { say: "Pull requests need gh, the code host's command line tool. Install it, then check again:", run: "loki doctor" };
  return { say: "Open the Hub:", run: "loki dashboard" };
}

/** A refused start with several things to fix, told as the first one to do. Any other text comes back unchanged. Pure. */
export function firstFix(fatal: string): string {
  const m = /^(\d+) things to fix before this run can start:\n  1\. (.+)$/m.exec(fatal);
  return m ? `Do this first: ${m[2]}\nand ${Number(m[1]) - 1} more after this. Loki names the next one when you start again.` : fatal;
}

/** What a refused start prints: the first thing to do on a first run; the whole list on any later run and in CI. loki start --dry-run always lists all. */
export const refusalText = (fatal: string): string => (firstRunOpen() ? firstFix(fatal) : fatal);

/** Starts the clock on a machine that has never run Loki. Called before a command does anything, because its own first files would make the machine look used. */
export function startFirstRunClock(o: ClockEnv = {}): void {
  try {
    const at = open(o);
    if (at && !existsSync(at.file)) save(at.file, at.clock);
  } catch { /* no clock, no line */ }
}

/** Notes a step of the first run and returns the line to print; null on any later run, in CI, or when the clock cannot be kept. */
export function firstRunStep(step: string, next: string, o: ClockEnv = {}): string | null {
  try {
    const at = open(o);
    if (!at) return null;
    at.clock.steps.push({ step, at: new Date(at.now).toISOString() });
    save(at.file, at.clock);
    return `First run: ${words(at.now - Date.parse(at.clock.started_at))} since ${at.clock.since}. ${next}`;
  } catch { return null; }
}

/** How to read this run's receipt from the folder the person typed in. A run in a worktree of its own is named by its run id (the folder's name), so
 *  another repository's newest run is never shown. One in Loki's own copy of a repository has no checkout to ask from: no command is offered. */
function receiptHint(cwd: string): string {
  const id = basename(cwd);
  if (basename(dirname(cwd)) !== "worktrees" || !/^e10-[A-Za-z0-9-]+$/.test(id)) return " Read its receipt: loki receipt show";
  try { if (readFileSync(join(cwd, ".git"), "utf8").includes("/mirror.git/worktrees/")) return ""; } catch { return ""; }
  return ` Read its receipt: loki receipt show ${id}`;
}

/** The run ended with `label`: the total, once. Null when this is not the first label, or the run ended without one (stopped, blocked, out of budget). */
export function firstLabelLine(label: string, o: ClockEnv & { cwd?: string } = {}): string | null {
  if (!LABELS.has(label)) return null;
  try {
    const at = open(o);
    if (!at) return null;
    const ms = at.now - Date.parse(at.clock.started_at);
    save(at.file, { ...at.clock, label, seconds: Math.round(ms / 1000) });
    // FAILED can end without a sealed receipt (supervisor backstop), so only the other labels point at one
    return `First label: ${label.replace("_", " ")}, ${words(ms)} after ${at.clock.since}.${label === "FAILED" ? "" : receiptHint(o.cwd ?? process.cwd())}`;
  } catch { return null; }
}
