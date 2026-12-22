// GET /v1/montrics/check answers the stored report and makes a new one when the stored one is older than an hour (no timer: the read is the trigger).
// POST /v1/montrics/check makes one now, mends what can be counted again from stored events in the runs the caller may write, and stores it in montrics_checks.
// The check itself is loki-ts/src/drift/check.ts; this file only stores, serves and holds the answer to the caller's organisation.
import { checkHub, loadKit, reportFresh, type DriftReport, type Kit } from "../../../../../loki-ts/src/drift/check.ts";
import type { Db } from "../../db/migrate.ts";
import { audit } from "../audit.ts";
import { currentActor, runInOrg } from "../auth.ts";
import type { RouteCtx } from "./index.ts";

export interface LastCheck { checked_at: string | null; differences: number | null; say: string }

interface StoredRow { checked_at: string; differences: number; body: string }
const newest = (db: Db): StoredRow | null => (db.$client.query("select checked_at, differences, body from montrics_checks order by id desc limit 1").get() as StoredRow | null) ?? null;

/** The newest report's time and count as MontricsPage.check shows them, held to what the caller may see, so the count and the list behind it agree. */
export function lastCheck(db: Db): LastCheck {
  let row: StoredRow | null = null;
  try { row = newest(db); } catch { row = null; }
  if (!row) return { checked_at: null, differences: null, say: "Not checked yet" };
  const report = parse(row);
  if (!report) return { checked_at: null, differences: null, say: "Not checked yet" };
  const held = heldTo(db, report);
  return { checked_at: row.checked_at, differences: held.differences.length, say: held.say };
}

function store(db: Db, report: DriftReport): void {
  db.$client.query("insert into montrics_checks (checked_at, differences, body) values (?, ?, ?)").run(report.checked_at, report.differences.length, JSON.stringify(report));
}

/** Makes a new report and keeps it. A check that throws stores nothing and changes no number. */
export async function makeReport(db: Db, mend: boolean | ((sourceId: string, runId: string) => boolean), now: number = Date.now(), kit?: Kit): Promise<DriftReport> {
  const report = checkHub(db, { mend, now, kit: kit ?? (await loadKit()) });
  store(db, report);
  return report;
}

const parse = (row: StoredRow): DriftReport | null => { try { const r = JSON.parse(row.body) as DriftReport; return Array.isArray(r.differences) ? r : null; } catch { return null; } };

/** A person held to one organisation sees only the differences of runs that organisation may read; a difference with no run in it belongs to the Hub as a whole and is kept for the owner. */
export function heldTo(db: Db, report: DriftReport): DriftReport {
  const who = currentActor();
  if (!who || who.kind === "owner") return report;
  const kept = report.differences.filter((d) => {
    const at = /^([0-9a-f]{16})\/([^:\s]+):/.exec(d.what);
    return at !== null && runInOrg(db, at[1]!, at[2]!, who);
  });
  return { ...report, differences: kept, say: kept.length === 0 ? (report.differences.length === 0 ? "Everything agrees" : "Nothing differs in the runs you may read") : kept.length === 1 ? "1 difference" : `${kept.length} differences` };
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/montrics/check", async (c) => {
    let row: StoredRow | null = null;
    try { row = newest(db); } catch { row = null; }
    const stored = row && reportFresh(row.checked_at) ? parse(row) : null;
    try { return c.json(heldTo(db, stored ?? (await makeReport(db, false)))); }
    catch { return row && parse(row) ? c.json(heldTo(db, parse(row)!)) : c.json({ error: "the check could not run", code: "check_failed" }, 500); }
  });
  app.post("/v1/montrics/check", async (c) => {
    try {
      const who = currentActor(), mine = !who || who.kind === "owner" ? true : (s: string, r: string): boolean => runInOrg(db, s, r, who, true);
      const report = await makeReport(db, mine);
      audit(db, { kind: "montrics.check", target: "montrics", result: report.say });
      return c.json(heldTo(db, report));
    } catch { return c.json({ error: "the check could not run", code: "check_failed" }, 500); }
  });
}
