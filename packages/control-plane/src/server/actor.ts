// The actor of the request being handled (tenancy, lane A4). New file: auth.ts sets it; audit.ts and routes/stream.ts read it directly, and
// app.ts and routes/workspace.ts through auth.ts. It lives apart so audit.ts (which the bundled CLI also pulls in) does not import the guards.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ScopedActor } from "../db/tenancy.ts";

/** Who a request is. The owner holds the owner token (the person's token file, or LOKI_CONTROL_TOKEN) and is named when the server starts; a scoped
 *  actor holds an API token of one organisation, or a run token. */
export type Actor = { kind: "owner"; label: string; /** the id of the browser sign-in this came with; none for the owner token itself */ browser?: string } | ScopedActor;
export const actorStore = new AsyncLocalStorage<Actor>();
/** The actor of the request being handled. Every /v1 request has one (auth.ts apiGuard); null outside a request. */
export const currentActor = (): Actor | null => actorStore.getStore() ?? null;
/** Set while a request that came through the away address is handled (routes/door.ts cameAway), so its audit rows say so. */
export const awayStore = new AsyncLocalStorage<true>();
/** What the Hub itself is called when it acts outside a request (a timer, a start). */
export const HUB_SERVICE = "service:loki-hub";
/** The name recorded for the current request: the signed-in person or the named service whose token it carries; outside a request, the Hub itself.
 *  There is no shared name to fall back on (#991). Never a token, an id prefix of one, or a hash. */
export const actorLabel = (): string => actorStore.getStore()?.label ?? HUB_SERVICE;
