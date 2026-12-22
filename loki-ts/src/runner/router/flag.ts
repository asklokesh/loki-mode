/**
 * LOKI_ROUTER (also --haiku and --cost lean): the cheap-first start. The build starts on LOKI_ROUTER_EXECUTOR, else Haiku, else Sonnet when
 * LOKI_ALLOW_HAIKU=false, and policy.ts moves it up when work stalls. An Opus plan session runs only on a hard task (sizing.ts hardReason), and the
 * advisor stays on plan and fix. 1 and auto mean the same; anything else is off.
 */
export const routerEnabled = (env: Record<string, string | undefined> = process.env): boolean => ["1", "true", "on", "auto"].includes((env.LOKI_ROUTER ?? "").trim().toLowerCase());
export function presetExecutor(env: Record<string, string | undefined> = process.env): { model: string; reason: string } {
  const by = `LOKI_ROUTER=${(env.LOKI_ROUTER ?? "").trim() || "auto"}`;
  const fixed = (env.LOKI_ROUTER_EXECUTOR ?? "").trim();
  if (fixed) return { model: fixed, reason: `${by}, executor from LOKI_ROUTER_EXECUTOR` };
  return env.LOKI_ALLOW_HAIKU === "false"
    ? { model: "sonnet", reason: `${by} with LOKI_ALLOW_HAIKU=false: Sonnet executes implement and fix` }
    : { model: "haiku", reason: `${by}: Haiku executes implement and fix` };
}

/**
 * #246: the advisor alone, without the cheap-first start. LOKI_ADVISOR=1 attaches the Opus advisor to a session and changes nothing else,
 * so a parity run can compare advisor on against router off. Unset or 0 is off: the default flips only on a measured win
 * (benchmarks/bench/equivalence_report.py advisor verdict).
 */
export function advisorOnlyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.LOKI_ADVISOR ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

/** True when a session plan applies: the cheap-first start is on, or the advisor was asked for on its own. */
export const sessionPlanEnabled = (env: Record<string, string | undefined> = process.env): boolean => routerEnabled(env) || advisorOnlyEnabled(env);
