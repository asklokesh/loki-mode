// The text of .github/workflows/loki-verify.yml for this service: the one generator (initWorkflow in loki-ts/src/commands/verify_pr.ts), pinned
// to the repository's VERSION file as it was when this service was built (a text import, so the bundle carries it).
import VERSION from "../../../VERSION" with { type: "text" };
import { initWorkflow } from "../../../loki-ts/src/commands/verify_pr.ts";

// The generator is gaining a second argument in another lane; until that lands the call still type-checks through this cast.
const generate = initWorkflow as unknown as (version: string, o?: { host?: string; runsOn?: string }) => string;

export const loki_version = (): string => VERSION.trim();
export const workflowText = (o: { host?: string | undefined; runsOn?: string | undefined } = {}): string =>
  generate(loki_version(), { ...(o.host ? { host: o.host } : {}), ...(o.runsOn ? { runsOn: o.runsOn } : {}) });
