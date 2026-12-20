// The actor of the request being handled (tenancy, lane A4). New file: auth.ts sets it; audit.ts and routes/stream.ts read it directly, and
// app.ts and routes/workspace.ts through auth.ts. It lives apart so audit.ts (which the bundled CLI also pulls in) does not import the guards.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ScopedActor } from "../db/tenancy.ts";

/** Who a request is. The owner holds the owner token (the person's token file, or LOKI_CONTROL_TOKEN) and is named when the server starts; a scoped
 *  actor holds an API token of one organisation, or a run token. */
export type Actor = { kind: "owner"; label: string } | ScopedActor;
export const actorStore = new AsyncLocalStorage<Actor>();
/** The actor of the request being handled. Every /v1 request has one (auth.ts apiGuard); null outside a request. */
export const currentActor = (): Actor | null => actorStore.getStore() ?? null;
/** The name an audit row records for the current request; outside a request the caller's fallback. Never a token, an id prefix of one, or a hash. */
export const actorLabel = (fallback: string): string => actorStore.getStore()?.label ?? fallback;
