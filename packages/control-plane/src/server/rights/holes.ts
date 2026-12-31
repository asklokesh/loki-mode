// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

export const rights: { routes: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]>; held: readonly RegExp[] } = {
  routes: [
    ["GET", "/v1/holes/drift", "runs:read"],
  ],
  held: [/^\/v1\/holes\/drift$/],
};
