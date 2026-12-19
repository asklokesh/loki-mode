// The text of .github/workflows/loki-verify.yml for this service: the one generator (initWorkflow in loki-ts/src/commands/verify_pr.ts), pinned
// to the repository's VERSION file as it was when this service was built (a text import, so the bundle carries it).
import VERSION from "../../../VERSION" with { type: "text" };
import { initWorkflow } from "../../../loki-ts/src/commands/verify_pr.ts";
import { ConfigError } from "./config.ts";

type Gen = (version: string, o?: { host?: string; runsOn?: string }) => string;
// A GitHub Enterprise Server file must not point at github.com and must name the company's runner, which only a generator that takes the second
// argument can write. A generator that does not (Function.length is 1) would silently drop it, so a server setting is refused instead.
const generate = initWorkflow as unknown as Gen;
export const hostWorkflowSupported = (): boolean => generate.length >= 2;

export const loki_version = (): string => VERSION.trim();
export const workflowText = (o: { host?: string | undefined; runsOn?: string | undefined } = {}): string => {
  if ((o.host || o.runsOn) && !hostWorkflowSupported()) throw new ConfigError("GH_HOST and RUNS_ON need the workflow generator's second argument, which this build does not have; unset them to serve github.com");
  return generate(loki_version(), { ...(o.host ? { host: o.host } : {}), ...(o.runsOn ? { runsOn: o.runsOn } : {}) });
};
