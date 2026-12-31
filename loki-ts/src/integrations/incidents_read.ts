// Open and recent incidents, read through the ticketing adapter with the rights its account already has. Only the id, the service name, the times
// and a link are asked for, so no description is received. This file only reads: it writes nowhere, logs nothing and starts no work.
// A read that was refused or that may have left records out says so; `incidents` is null when nothing could be established.
import type { AdapterResult } from "./adapter.ts";
import { serviceNowAdapter } from "./servicenow.ts";

/** A time is ISO 8601 in UTC, null when the record has none or the account was not given it (the read then says which fields were not returned). */
export interface Incident { id: string; service: string | null; opened_at: string | null; resolved_at: string | null; closed_at: string | null; open: boolean | null; url: string | null }
export interface IncidentRead {
  /** complete: every record the instance counted for this question was returned. partial: some records or fields may be missing. refused: the account may
   *  not read them. failed: the answer could not be had. off: no ticketing connection is set. not_available: the connection cannot list incidents. */
  status: "complete" | "partial" | "refused" | "failed" | "off" | "not_available";
  incidents: Incident[] | null;
  why: string[];
  read_at: string;
}
export interface IncidentPage { status: number; rows: unknown[] | null; total: number | null }
export interface IncidentSource {
  enabled(): boolean;
  incidentPage?(query: string, fields: string, offset: number, size: number): Promise<AdapterResult<IncidentPage>>;
  incidentUrl?(sysId: string): string | null;
}

const PAGE = 100; // records per request; every page is read
const TIMES = ["opened_at", "resolved_at", "closed_at"] as const;
const FIELDS = ["sys_id", "number", "active", "business_service.name", ...TIMES];
const clean = (v: unknown): string | null => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim() : "") || null;
/** The Table API's stored form, UTC: "YYYY-MM-DD HH:MM:SS". Anything else is not guessed at. */
const time = (v: unknown): string | null => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v)) return null;
  const at = new Date(`${v.replace(" ", "T")}Z`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

/** Every active incident and every one opened in the last `recentDays` days. The caller chooses the window. */
export async function readIncidents(recentDays: number, source: IncidentSource = serviceNowAdapter(), now: Date = new Date()): Promise<IncidentRead> {
  const read_at = now.toISOString();
  const none = (status: IncidentRead["status"], why: string): IncidentRead => ({ status, incidents: null, why: [why], read_at });
  if (!source.enabled()) return none("off", "no ticketing connection is set");
  if (!source.incidentPage) return none("not_available", "this ticketing connection cannot list incidents");
  if (!Number.isSafeInteger(recentDays) || recentDays < 1) return none("failed", "the number of recent days must be a whole number of 1 or more");
  const query = `active=true^ORopened_at>=javascript:gs.daysAgoStart(${recentDays})^ORDERBYsys_id`;
  const found = new Map<string, Incident>(), why = new Set<string>(), hidden = new Set<string>();
  let total: number | null = null, stopped: "refused" | "failed" | null = null;
  for (let offset = 0; ; offset += PAGE) {
    const r = await source.incidentPage(query, FIELDS.join(","), offset, PAGE);
    if (!r.ok) {
      stopped = "status" in r && (r.status === 401 || r.status === 403) ? "refused" : "failed";
      why.add(r.reason);
      break;
    }
    const page = r.value;
    if (!page.rows) { stopped = "failed"; why.add(`incident list unreadable (HTTP ${page.status})`); break; }
    total = page.total;
    let added = 0;
    for (const raw of page.rows) {
      const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const sys = row["sys_id"];
      if (typeof sys !== "string" || !/^[0-9a-f]{32}$/.test(sys)) { why.add("a record without a usable id was left out"); continue; }
      if (found.has(sys)) continue;
      added++;
      for (const f of FIELDS) if (!(f in row)) hidden.add(f);
      for (const f of TIMES) if (row[f] && !time(row[f])) why.add(`a ${f} value could not be read as a time`);
      const number = clean(row["number"]);
      found.set(sys, {
        id: number && /^[A-Za-z0-9_-]{1,40}$/.test(number) ? number : sys,
        service: clean(row["business_service.name"]),
        opened_at: time(row["opened_at"]), resolved_at: time(row["resolved_at"]), closed_at: time(row["closed_at"]),
        open: row["active"] === "true" ? true : row["active"] === "false" ? false : null,
        url: source.incidentUrl?.(sys) ?? null,
      });
    }
    // With a total, pages the account may not see can come back short or empty while later ones hold records, so the total decides the end.
    // Without one, the end is the first page that adds nothing.
    if (total === null ? added === 0 : offset + PAGE >= total) break;
  }
  if (hidden.size) why.add(`fields not returned to this account: ${[...hidden].join(", ")}`);
  if (!stopped && total === null) why.add("the instance gave no record count, so records may be missing");
  if (!stopped && total !== null && found.size < total) why.add(`${total - found.size} of ${total} records were not returned to this account`);
  const incidents = [...found.values()];
  if (!why.size) return { status: "complete", incidents, why: [], read_at };
  if (incidents.length) return { status: "partial", incidents, why: [...why], read_at };
  return { status: stopped ?? (total ? "refused" : "partial"), incidents: null, why: [...why], read_at };
}
