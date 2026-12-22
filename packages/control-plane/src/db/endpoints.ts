// The model endpoints an organisation lets its code be sent to, and the held-out counts of the checker models it uses in place of Loki's (#997). New file:
// caps.ts owns limits on dollars; nothing owned where code may go. The run asks when it starts (GET /v1/caps/check, loki-ts util/company_endpoints.ts).
import { and, eq } from "drizzle-orm";
import { LABEL_DEFINITION_VERSION } from "../../../../loki-ts/src/engine10/types.ts";
import { cleanRule, passes, type CompanyPolicy } from "../../../../loki-ts/src/util/company_endpoints.ts";
import { hasTable, type Db } from "./migrate.ts";
import { checkerCounts, modelEndpoints } from "./schema.ts";
import { TenancyError } from "./tenancy.ts";

const MAX_ENDPOINTS = 200;
const refuse = (m: string): never => { throw new TenancyError(m); };

/** Lists a host, or takes it off the list. The first host listed turns the list on: from then on a run to any other endpoint is refused. */
export function setEndpoint(db: Db, org: string, b: { host?: unknown; allowed?: unknown }, by: string, at = new Date()): void {
  const host = typeof b.host === "string" ? cleanRule(b.host) : null;
  if (host === null) return refuse("host must be a host name such as llm.example.com, with a port when only that port is meant, or *.example.com for every host under it: no scheme, user or path");
  const one = and(eq(modelEndpoints.orgId, org), eq(modelEndpoints.host, host));
  if (b.allowed === false) {
    if (db.delete(modelEndpoints).where(one).returning().all().length === 0) refuse(`${host} is not on the list of ${org}`);
    return;
  }
  if (db.select().from(modelEndpoints).where(eq(modelEndpoints.orgId, org)).all().length >= MAX_ENDPOINTS) refuse(`at most ${MAX_ENDPOINTS} endpoints`);
  db.insert(modelEndpoints).values({ orgId: org, host, setBy: by, setAt: at.toISOString() }).onConflictDoNothing().run();
}

const whole = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1_000_000;
/** Records how a checker model did on wrong changes it had never seen, under the label definitions in use. The count is the organisation's own statement:
 *  who recorded it and where it can be read are kept with it. */
export function setCheckerCount(db: Db, org: string, b: { model?: unknown; wrong_cases?: unknown; wrong_verified?: unknown; source?: unknown }, by: string, at = new Date()): void {
  const model = typeof b.model === "string" ? b.model.trim() : "";
  const source = typeof b.source === "string" ? b.source.trim() : "";
  if (model === "" || model.length > 200) return refuse("model must be the model id the checker runs with");
  if (!whole(b.wrong_cases) || !whole(b.wrong_verified) || b.wrong_verified > b.wrong_cases) return refuse("wrong_cases and wrong_verified must be whole numbers: how many wrong changes were tried, and how many of them read VERIFIED");
  if (source === "" || source.length > 500) return refuse("source must say where the count can be read (a link or a file)");
  const row = { orgId: org, model, labelVersion: LABEL_DEFINITION_VERSION, wrongCases: b.wrong_cases, wrongVerified: b.wrong_verified, source, setBy: by, setAt: at.toISOString() };
  db.insert(checkerCounts).values(row).onConflictDoUpdate({ target: [checkerCounts.orgId, checkerCounts.model, checkerCounts.labelVersion], set: row }).run();
}

const countsOf = (db: Db, org: string) => db.select().from(checkerCounts).where(eq(checkerCounts.orgId, org)).orderBy(checkerCounts.model, checkerCounts.labelVersion).all()
  .map((c) => ({ model: c.model, label_version: c.labelVersion, wrong_cases: c.wrongCases, wrong_verified: c.wrongVerified, source: c.source, set_by: c.setBy, set_at: c.setAt }));

export function listEndpoints(db: Db, org: string) {
  const rows = db.select().from(modelEndpoints).where(eq(modelEndpoints.orgId, org)).orderBy(modelEndpoints.host).all();
  return { company_mode: rows.length > 0, endpoints: rows.map((r) => ({ host: r.host, set_by: r.setBy, set_at: r.setAt })), checkers: countsOf(db, org).map((c) => ({ ...c, calibrated: passes(c) })) };
}
// ---- a person's yes to a stand-in model on another host: one per organisation and host (table stand_in_yes) ----
const yesOrg = (org: string | null): string => org ?? "";
/** The hosts this organisation said yes to; "" is the organisation of a Hub that has none. Another organisation's yes is never in it. */
export function standInYes(db: Db, org: string | null): string[] {
  if (!hasTable(db.$client, "stand_in_yes")) return [];
  return (db.$client.query("select host from stand_in_yes where org_id = ? order by host").all(yesOrg(org)) as { host: string }[]).map((r) => r.host);
}
/** Records the yes. A host that is not a host name is refused. False when the table is not there (a store this version has not updated). */
export function sayStandInYes(db: Db, org: string | null, host: unknown, by: string, at = new Date()): boolean {
  const h = typeof host === "string" ? cleanRule(host) : null;
  if (h === null) return refuse("host must be a host name such as llm.example.com, with a port when only that port is meant: no scheme, user or path");
  if (!hasTable(db.$client, "stand_in_yes")) return false;
  db.$client.query("insert into stand_in_yes (org_id, host, said_by, said_at) values (?, ?, ?, ?) on conflict (org_id, host) do nothing").run(yesOrg(org), h, by, at.toISOString());
  return true;
}
/** Takes the yes back. True when there was one. */
export function takeStandInYesBack(db: Db, org: string | null, host: unknown): boolean {
  const h = typeof host === "string" ? cleanRule(host) : null;
  if (h === null || !hasTable(db.$client, "stand_in_yes")) return false;
  return db.$client.query("delete from stand_in_yes where org_id = ? and host = ? returning host").all(yesOrg(org), h).length > 0;
}

/** What a run of this organisation is held to. */
export function policyFor(db: Db, org: string | null): CompanyPolicy | null {
  const yes = standInYes(db, org);
  const said = yes.length ? { stand_in_yes: yes } : {};
  if (!org) return yes.length ? { org: "", hosts: null, checkers: [], ...said } : null;
  const rows = db.select({ host: modelEndpoints.host }).from(modelEndpoints).where(eq(modelEndpoints.orgId, org)).orderBy(modelEndpoints.host).all();
  return { org, hosts: rows.length > 0 ? rows.map((r) => r.host) : null, checkers: countsOf(db, org).map(({ set_by: _by, set_at: _at, ...c }) => c), ...said };
}
