// loki-ts/src/engine10/modernize/routes.ts -- M-19: strangler routing state (docs/v10/MODERNIZE.md
// section 8). routes.json maps a unit (Python) or module (Java) id to its current route status.
// Load/save and the switch guard are generic across targets; python3.ts and java21.ts own their
// own status vocabularies and how a status turns into build/test config.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { routesPath } from "./types.ts";

export interface RouteEntry {
  status: string;
  proven: boolean; // the wave that set this status is fully proven: switching back is refused
}
export type RouteMap = Record<string, RouteEntry>;

export function saveRoutes(repoDir: string, mid: string, routes: RouteMap): void {
  const path = routesPath(repoDir, mid);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(routes, null, 2));
}

export interface SwitchResult {
  routes: RouteMap;
  ok: boolean;
  reason?: string; // set when ok is false
}

/** Section 8: "Switching back is always allowed until the wave is fully proven." `validStatuses`
 *  gives the target's status order (e.g. python3.PY_ROUTE_STATUSES); once an entry is proven,
 *  only a forward move through that order is allowed. */
export function switchRoute(
  routes: RouteMap, key: string, to: string, validStatuses: readonly string[],
): SwitchResult {
  if (!validStatuses.includes(to)) return { routes, ok: false, reason: `unknown status ${to}` };
  const current = routes[key];
  if (current?.proven) {
    const fromIdx = validStatuses.indexOf(current.status);
    const toIdx = validStatuses.indexOf(to);
    if (toIdx < fromIdx) {
      return { routes, ok: false, reason: `${key} is proven; cannot switch back from ${current.status} to ${to}` };
    }
  }
  return { routes: { ...routes, [key]: { status: to, proven: current?.proven ?? false } }, ok: true };
}
