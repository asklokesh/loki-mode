// The actor of the request being handled (tenancy, lane A4). New file: auth.ts sets it; audit.ts and routes/stream.ts read it directly, and
// app.ts and routes/workspace.ts through auth.ts. It lives apart so audit.ts (which the bundled CLI also pulls in) does not import the guards.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ScopedActor } from "../db/tenancy.ts";

/** Who a request is. The owner holds LOKI_CONTROL_TOKEN (or is anyone, on a server with no token); a scoped actor holds an API token of one organisation. */
export type Actor = { kind: "owner" } | ScopedActor;
export const actorStore = new AsyncLocalStorage<Actor>();
/** The actor of the request being handled, or null outside a tenancy request (tenancy off). */
export const currentActor = (): Actor | null => actorStore.getStore() ?? null;
/** The audit actor for the current request: a scoped actor's label (user:<id>@<org> or service:<name>@<org>), else the caller's fallback, which
 *  is what audit rows held before tenancy. Never a token, an id prefix of one, or a hash. */
export const actorLabel = (fallback: string): string => { const a = actorStore.getStore(); return a && a.kind !== "owner" ? a.label : fallback; };
