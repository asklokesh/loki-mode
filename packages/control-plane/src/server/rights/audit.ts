// The scope of the audit route that server/auth.ts ROUTE_SCOPES takes from here: an organisation's admin, or the Hub's owner.
import type { Scope } from "../../db/tenancy.ts";

export const AUDIT_ROUTE_SCOPES: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> = [["GET", "/v1/audit/statement", "org:admin"]];
