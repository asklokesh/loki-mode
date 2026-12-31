// The step timer. A leaf of its own: git, the check runners and the engine all call it, so it may import nothing that imports them back.
import { redactSecrets } from "./redact.ts";

/** WHERE THE TIME GOES: one local command or wait that took a second or more, with when it began. The run that set the sink records each as a `step` event. */
export interface TimedStep { step: string; at: string; seconds: number }
let stepSink: ((s: TimedStep) => void) | null = null;
const early: TimedStep[] = []; // before the run's log exists (the worktree, preflight)
export const setStepSink = (f: (s: TimedStep) => void): void => { stepSink = f; for (const s of early.splice(0)) f(s); };
/** Short commands run back to back (a proof's parts, one after another) are one step once together they pass a second. */
let burst: { from: number; to: number; n: number; name: string } | null = null;
function record(name: string, from: number, ms: number): void {
  const s = { step: name, at: new Date(from).toISOString(), seconds: Math.round(ms / 100) / 10 };
  if (stepSink) stepSink(s); else if (early.length < 100) early.push(s);
}
/** Call when the work starts; call what it returns when it ends. `name`: the command or the wait, cut and masked here. A record that fails never fails the work. */
export function startStep(name: string, cwd?: string): () => void {
  const t0 = Date.now();
  return () => {
    const t1 = Date.now();
    try {
      const said = redactSecrets((cwd ? name.split(cwd).join(".") : name).replace(/\s+/g, " ")).slice(0, 160), what = cwd ? `${said} (in ${cwd.split("/").pop()})` : said;
      if (t1 - t0 >= 1000) { burst = null; record(what, t0, t1 - t0); return; }
      if (burst && t0 - burst.to < 500) { burst.to = t1; burst.n++; } else burst = { from: t0, to: t1, n: 1, name: what };
      if (burst.to - burst.from >= 1000) { record(`${burst.n} short commands, first: ${burst.name}`.slice(0, 200), burst.from, burst.to - burst.from); burst = null; }
    } catch { /* the work's own result stands */ }
  };
}
