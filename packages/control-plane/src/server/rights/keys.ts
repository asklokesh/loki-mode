// The right each route about keys and sign-ins needs, in the shape of auth.ts ROUTE_SCOPES, which lists it.
import type { Scope } from "../../db/tenancy.ts";

export const KEY_RIGHTS: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> = [
  ["POST", "/v1/org/tokens/:id/revoke", "org:admin"],
];
