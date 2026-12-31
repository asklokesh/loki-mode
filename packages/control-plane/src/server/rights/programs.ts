// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> } = {
  routes: [
    ["GET", "/v1/goals/:id/challenges", "machine"], // a goal's disputed readings (routes/decisions.ts): the goal page's own access
    ["POST", "/v1/goals/:id/challenges", "machine"],
    ["POST", "/v1/goals/:id/challenges/:challenge/resolve", "machine"],
    ["POST", "/v1/goals/:id/runbook-proposals/:miss/decide", "machine"],
  ],
};
