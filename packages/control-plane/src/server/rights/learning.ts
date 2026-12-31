// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> } = {
  routes: [
    ["POST", "/v1/learning/lessons/:id/replay", "work:start"],
    ["POST", "/v1/learning/lessons/:id/keep", "work:start"],
  ],
};
