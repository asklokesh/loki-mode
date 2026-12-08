// GET /v1/improve/causes: the "Why runs fail" view of the dashboard (loki improve). CORE ships the mount; the TRIAGE lane registers the read-only
// route, computed from the events the dashboard already stores. New file: no route owns cross-run failure causes.
import type { RouteCtx } from "./index.ts";

export function mount(_ctx: RouteCtx): void {
  // Registers nothing in this build.
}
