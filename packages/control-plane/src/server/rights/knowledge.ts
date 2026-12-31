// Route rights in the shape scripts/dev/split-registration.ts writes, to be gathered by ../auth.ts. A route auth.ts does not read stays closed to scoped tokens.
import type { Scope } from "../../db/tenancy.ts";

type Row = readonly [method: string, pattern: string, scope: Scope];
export const rights: { routes: ReadonlyArray<Row>; remote: ReadonlyArray<Row> } = {
  // a fact's owner and dates: this machine's owner, and on a Hub people sign in to an administrator, as adding repositories is (routes/knowledge.ts)
  routes: [["POST", "/v1/knowledge/facts/:id/terms", "machine"]],
  remote: [["POST", "/v1/knowledge/facts/:id/terms", "org:admin"]],
};
