// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> } = {
  routes: [
    ["GET", "/v1/journey-links", "runs:read"],
    ["POST", "/v1/journey-links", "work:start"], // journey_links.ts: a POST is a person's, and the handler asks again
  ],
};
