// The text of .github/workflows/loki-verify.yml for this service: the one generator (initWorkflow in loki-ts/src/commands/verify_pr.ts), pinned
// to the repository's VERSION file as it was when this service was built (a text import, so the bundle carries it).
import VERSION from "../../../VERSION" with { type: "text" };
import { initWorkflow } from "../../../loki-ts/src/commands/verify_pr.ts";
import { ConfigError } from "./config.ts";

/** A host or runner label the generator refuses is a setting mistake: the service must not start with it. */
export const workflowText = (o: { host?: string | undefined; runsOn?: string | undefined } = {}): string => {
  try { return initWorkflow(VERSION.trim(), { ...(o.host ? { host: o.host } : {}), ...(o.runsOn ? { runsOn: o.runsOn } : {}) }); }
  catch (e) { throw new ConfigError(`GH_HOST or RUNS_ON: ${(e as Error).message}`); }
};
