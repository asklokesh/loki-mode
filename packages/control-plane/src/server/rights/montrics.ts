// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> } = {
  routes: [
    ["PUT", "/v1/montrics/cost-limit", "org:admin"], // a limit on the cost of one accepted change (routes/targets.ts)
    ["DELETE", "/v1/montrics/cost-limit", "org:admin"],
  ],
};
