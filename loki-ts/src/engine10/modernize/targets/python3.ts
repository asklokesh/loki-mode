// loki-ts/src/engine10/modernize/targets/python3.ts -- M-19: Python 2 to 3 strangler target
// (docs/v10/MODERNIZE.md section 8). Route status is py2/dual/py3 per unit; the generated
// tox.ini envs run the suite on each interpreter a unit currently claims.
import type { RouteMap } from "../routes.ts";

export const PY_ROUTE_STATUSES = ["py2", "dual", "py3"] as const;
export type PyRouteStatus = (typeof PY_ROUTE_STATUSES)[number];

const ENVS_FOR_STATUS: Record<PyRouteStatus, readonly string[]> = {
  py2: ["py27"],
  dual: ["py27", "py3"],
  py3: ["py3"],
};

/** The tox envs a unit's current route claims to run clean on. No route yet defaults to py2
 *  (nothing has moved off the old interpreter). */
export function envsForUnit(routes: RouteMap, unitId: string): readonly string[] {
  const status = routes[unitId]?.status as PyRouteStatus | undefined;
  return ENVS_FOR_STATUS[status ?? "py2"];
}
