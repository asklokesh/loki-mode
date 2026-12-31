// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> } = {
  routes: [
    ["GET", "/v1/customer-effect", "runs:read"], // the statements of the Changes the caller may read
  ],
};
