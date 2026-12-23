// Progress classes + stall watchdog (P12-12, B04). Pure and clock-injected: the session heartbeat
// feeds it one observation per tick; no runner module owned liveness before this.
import { loopKillS, SILENCE_KILL_S } from "../engine10/types.ts";
export type ProgressClass = "progressing" | "idle" | "looping" | "stalled";
export const DEFAULT_STALL_S = 900; // below the 1800s run_outputs STALE_S
export const IDLE_S = 120;
export const LOOP_TICKS = 3;

const warned = new Set<string>();
function warnInvalid(name: string, raw: string, used: number): void {
  const key = `${name}=${raw}`;
  if (warned.has(key)) return;
  warned.add(key);
  process.stderr.write(`loki: ignoring invalid ${name}="${raw}" (need a number > 0); using ${used}${used === 0 ? " (off)" : "s"}\n`);
}

function positiveEnv(name: string, env: string | undefined, dflt: number): number {
  if (env === undefined || env.trim() === "") return dflt;
  const n = Number(env);
  if (Number.isFinite(n) && n > 0) return n;
  warnInvalid(name, env, dflt);
  return dflt;
}

export function stallThresholdS(env: string | undefined = process.env["LOKI_E10_STALL_S"]): number {
  return positiveEnv("LOKI_E10_STALL_S", env, DEFAULT_STALL_S);
}

/** LOKI_E10_STALL_KILL_S: idle seconds after which the session's own child is terminated. Unset or blank means `dflt`: 0 (off) under a time budget, and
 *  SILENCE_KILL_S (1800) for a session with no time limit (NO-DEFAULT-BUDGET, session.ts); non-numeric or <= 0 also means `dflt` and warns once on stderr. */
export function stallKillS(env: string | undefined = process.env["LOKI_E10_STALL_KILL_S"], dflt = 0): number {
  return positiveEnv("LOKI_E10_STALL_KILL_S", env, dflt);
}

/** NO-DEFAULT-BUDGET: the kills one session runs under. A session with no time limit (limitS Infinity) ends on silence (SILENCE_KILL_S, 1800 s) or on output with
 *  no tree change (LOOP_KILL_S, 3600 s); one with a limit keeps the old default (no kill) and its limit ends it. LOKI_E10_STALL_KILL_S / LOKI_E10_LOOP_KILL_S win. */
export function sessionKillsS(limitS: number, env: NodeJS.ProcessEnv = process.env): { stallS: number; loopS: number } {
  const noLimit = !Number.isFinite(limitS);
  return { stallS: stallKillS(env["LOKI_E10_STALL_KILL_S"], noLimit ? SILENCE_KILL_S : 0), loopS: noLimit ? loopKillS(env) : 0 };
}
export interface Watchdog {
  /** One observation: cumulative output bytes and a diff signature. `alive` (BARE-SESSION C3, engine10/session.ts): the session is waiting on a running tool whose
   *  progress frames are fresh, which counts as activity for the silence clock (never for the loop clock).
   *  `working`: a command is running and the session's process tree is not judged hung, so the tick reads "progressing" and flags no stall. It changes the class
   *  only: `idleS` and `diffIdleS`, which the two stops read, are the same numbers with or without it. */
  tick(bytes: number, diff: string, alive?: boolean, working?: boolean): { cls: ProgressClass; idleS: number; stalledNow: boolean; diffIdleS: number };
}

/** HOST-SLEEP: a gap between two of a clock's own ticks of more than SUSPEND_TICKS times its normal gap is a host suspend (a laptop asleep), not silence. */
export const SUSPEND_TICKS = 3;
export interface SuspendClock {
  /** Feed one tick's time; returns how many ms of the gap since the previous tick were a suspend (the gap less one normal tick), else 0. */
  gap(t: number): number;
}
const SUSPEND_SAMPLES = 5;
/** `knownMs`: the caller's own poll period when it has one; it is then the normal gap, fixed (the supervisor's hang beat). Without it the normal gap is
 *  learned from the clock's own ticks (the watchdog, ticked by session.ts's heartbeat) as the median of the last SUSPEND_SAMPLES gaps that were not a
 *  suspend (the lower middle while there are two), so neither one short gap (a slow git call before one tick, a fast one before the next) nor one long one
 *  moves it, and a first gap that held a sleep is outvoted by the next normal tick. Limit: ticks that slow down past SUSPEND_TICKS times the median at once
 *  (a starved event loop) also read as a suspend, so the silence clock waits longer rather than killing early. */
export function createSuspendClock(knownMs?: number): SuspendClock {
  const fixed = knownMs !== undefined && knownMs > 0 ? knownMs : null, seen: number[] = [];
  let last: number | null = null;
  const normal = (): number | null => { if (fixed !== null) return fixed; if (seen.length === 0) return null; const o = [...seen].sort((x, y) => x - y); return o[Math.floor((o.length - 1) / 2)]!; };
  return {
    gap(t) {
      if (last === null) { last = t; return 0; }
      const d = t - last; last = t;
      if (!(d > 0)) return 0;
      const n = normal();
      if (n !== null && d > SUSPEND_TICKS * n) return d - n;
      if (fixed === null) { seen.push(d); if (seen.length > SUSPEND_SAMPLES) seen.shift(); }
      return 0;
    },
  };
}

export function createWatchdog(now: () => number, stallS: number = stallThresholdS()): Watchdog {
  let lastBytes = 0, lastDiff = "", lastChange = now(), lastDiffChange = now(), loopTicks = 0, stalled = false; // lastDiffChange: NO-DEFAULT-BUDGET loop guard (output alone is not progress)
  const suspend = createSuspendClock(); suspend.gap(lastChange); // HOST-SLEEP: the creation time is the first tick
  return {
    tick(bytes, diff, alive = false, working = false) {
      const t = now(), slept = suspend.gap(t);
      if (slept > 0) { lastChange = Math.min(t, lastChange + slept); lastDiffChange = Math.min(t, lastDiffChange + slept); } // HOST-SLEEP: time asleep is neither silence nor looping
      const moreOutput = bytes > lastBytes, diffMoved = diff !== lastDiff;
      lastBytes = bytes;
      if (diffMoved) { lastDiff = diff; loopTicks = 0; lastChange = t; lastDiffChange = t; stalled = false; }
      else if (moreOutput || alive) { if (moreOutput) loopTicks++; lastChange = t; stalled = false; } // streamed output is progress; "looping" only labels it, a silent static session still stalls
      else loopTicks = 0;
      const idleS = (t - lastChange) / 1000, diffIdleS = (t - lastDiffChange) / 1000;
      if (working) return { cls: "progressing", idleS, stalledNow: false, diffIdleS };
      if (idleS >= stallS) { const stalledNow = !stalled; stalled = true; return { cls: "stalled", idleS, stalledNow, diffIdleS }; }
      if (loopTicks >= LOOP_TICKS) return { cls: "looping", idleS, stalledNow: false, diffIdleS };
      if (!moreOutput && !diffMoved && idleS >= IDLE_S) return { cls: "idle", idleS, stalledNow: false, diffIdleS };
      return { cls: "progressing", idleS, stalledNow: false, diffIdleS };
    },
  };
}
