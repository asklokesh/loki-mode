// The page of a wide change: what it applies to, the plan, the way, the board by wave and the decisions. New file: Goals.tsx draws one goal in one repository.
import type { ReactElement } from "react";

/** #wide/<id>; id null: #wide, every wide change. */
export function Wide(_p: { id: string | null }): ReactElement { throw new Error("not built"); }
/** The open wide changes as rows above the list on Work; draws nothing when there is none, or on a Hub without the route. */
export function WideRows(): ReactElement | null { throw new Error("not built"); }
/** "Wide changes that include this repository" on its page; the same silence. */
export function WideForRepo(_p: { repo: string }): ReactElement | null { throw new Error("not built"); }
