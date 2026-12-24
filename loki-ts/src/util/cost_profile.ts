// The lean-calls knob: which optional model calls run.

/** LOKI_E10_LEAN_CALLS (default on; =0/off/false opts out): skips the coverage claim re-ask "-c2", whose result changed no outcome on the
 *  20-task Haiku bench (v11.137.1, patch off: 11 of 11 sessions edited nothing, and 3 of 3 on v11.137.0; 4.6% of the arm's dollars).
 *  An explicit LOKI_E10_CLAIM_CHECK=1 keeps the call; =0 still turns it off. The same knob also sets the defaults of: the Opus consult and never-stop (off; features/opus_consult.ts, LOKI_E10_OPUS_CONSULT=1 keeps them), the exec-spec generator call (off; features/exec_spec.ts,
 *  LOKI_E10_EXEC_SPEC=1 keeps it) and the coverage requirement folded into the implement brief instead of a separate turn (util/conflict_resume.ts, LOKI_E10_COVERAGE_RESUME=1 keeps
 *  the turn). LOKI_E10_LEAN_CALLS=0 restores all four v11.138.0 defaults. */
export const leanCallsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !["0", "off", "false", "no"].includes((env.LOKI_E10_LEAN_CALLS ?? "").trim().toLowerCase());
/** A model call gated by its own knob `v` under LOKI_E10_LEAN_CALLS: an off value turns it off, any other set value turns it on, unset follows the lean knob (off when lean). */
export const keptUnderLean = (v: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean => {
  const s = (v ?? "").trim().toLowerCase();
  if (["0", "off", "false", "no"].includes(s)) return false;
  return s !== "" || !leanCallsEnabled(env);
};
