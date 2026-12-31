// The dated link row: one authored statement that two things are connected, and where that was read. Pure data and pure reading:
// no database, no file and no fetch here. The journeys, the timeline and the measures all read this one shape.
// New file: ship/journeys.ts holds what a person confirmed must keep working; no module owns a link from it to anything else.

/** What can stand at either end. "request" is the originating work or request id that a timeline follows. */
export type LinkEnd = "journey" | "request" | "service" | "contract" | "artifact" | "effect" | "incident" | "person";
export interface LinkRef { type: LinkEnd; id: string; /** the repository the id is scoped to; null: not tied to one */ repo: string | null }
/** serves: the far end serves the near end. depends_on: the near end needs it. affected: it was hit. prevented: a check stopped a regression of it.
 *  from_request: it came out of that request. */
export type LinkKind = "serves" | "depends_on" | "affected" | "prevented" | "from_request";
/** Where the row was read from. record: the id of that record, null when a person typed it. */
export interface LinkSource { type: "delivery" | "incident" | "person"; record: string | null }

export interface LinkRow {
  id: string;
  from: LinkRef;
  to: LinkRef;
  kind: LinkKind;
  source: LinkSource;
  /** who stated it; null: not known. A row filled from a record names the record's author, never a guess. */
  author: string | null;
  /** when it was stated, ISO 8601 */
  date: string;
  /** the row this one replaces; null: a first statement */
  corrects: string | null;
  /** true: the correction withdraws the link and states no new one */
  withdrawn: boolean;
}

/** A row as a reader sees it: rows are only ever appended, so who corrected it is worked out, never written back. */
export interface LinkView extends LinkRow { corrected_by: string | null }

export function withCorrections(rows: readonly LinkRow[]): LinkView[] {
  const by = new Map<string, string>();
  for (const r of rows) if (r.corrects !== null && r.corrects !== r.id) by.set(r.corrects, r.id);
  return rows.map((r) => ({ ...r, corrected_by: by.get(r.id) ?? null }));
}

/** The links that stand now: not corrected and not withdrawn. */
export function standingLinks(rows: readonly LinkRow[]): LinkView[] {
  return withCorrections(rows).filter((r) => r.corrected_by === null && !r.withdrawn);
}
