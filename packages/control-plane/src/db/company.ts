// A company over several organisations, and people held to a team or to single repositories (#1028). New file: tenancy.ts owns organisations, roles and
// tokens; nothing owned the level above an organisation, or the two below it as something that limits what a person sees.
//
// Four scopes, widest first: company, organisation, team, repository.
//   company       a person of the company reads the runs and figures of each organisation in it. Never a fact, a setting or a member list of one, and never
//                 a write: those stay with the organisation's own people. A company holds no record.
//   organisation  what a member's role allows, over every repository of the organisation. This is what a member has when nothing narrower is set.
//   team          the repositories the organisation put in that team, now. For a team the identity provider keeps, only while the person is in it.
//   repository    that repository.
// A person held to teams or repositories keeps their role, for those repositories only, and reaches no route that spans the organisation.
import { and, eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { Db } from "./migrate.ts";
import { companies, companyMembers, memberScopes, memberships, orgs, teamMembers, teamRepos, teams } from "./schema.ts";
import { orgRepos, TenancyError, withdrawConsent } from "./tenancy.ts";

const refuse = (m: string): never => { throw new TenancyError(m); };
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** What a caller may read. repos null: every repository of those organisations. */
export interface View {
  orgs: readonly string[];
  repos: readonly string[] | null;
}
/** The one condition every list and every lookup of runs, changes and queue items uses. */
export function within(v: View, org: AnyColumn, repo: AnyColumn): SQL {
  const mine = v.orgs.length > 0 ? inArray(org, [...v.orgs]) : sql`1 = 0`;
  if (v.repos === null) return mine;
  return v.repos.length > 0 ? and(mine, inArray(sql`lower(${repo})`, [...v.repos]))! : sql`1 = 0`;
}
export const covers = (v: View, org: string | null, repo: string | null): boolean => org !== null && v.orgs.includes(org) && (v.repos === null || (repo !== null && v.repos.includes(repo.toLowerCase())));

// ---- the company ----
export const COMPANY_ROLES = ["admin", "viewer"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];
export interface CompanyPlace {
  id: string;
  role: CompanyRole;
  orgs: string[];
}
const need = (db: Db, id: string): void => { if (!db.select().from(companies).where(eq(companies.id, id)).get()) refuse(`no company ${id}`); };

export function createCompany(db: Db, o: { id: string; name?: string; at?: Date }): void {
  if (!ID.test(o.id)) refuse(`company id '${o.id}' must be 1 to 40 of a-z 0-9 -`);
  if (db.select().from(companies).where(eq(companies.id, o.id)).get()) refuse(`company ${o.id} already exists`);
  db.insert(companies).values({ id: o.id, name: (o.name ?? o.id).slice(0, 120), createdAt: (o.at ?? new Date()).toISOString() }).run();
}
/** Puts an organisation in a company, or takes it out (company null). An organisation is in one company at most; the owner's own is in none, because it holds
 *  what no organisation claimed. */
export function placeOrg(db: Db, org: string, company: string | null): void {
  const row = db.select().from(orgs).where(eq(orgs.id, org)).get() ?? refuse(`no organisation ${org}`);
  if (company !== null) {
    need(db, company);
    if (row.owner === 1) refuse(`${org} is this Hub's own organisation, which holds every record no other one does; a company is made of the others`);
    if (row.companyId !== null && row.companyId !== company) refuse(`${org} is already in company ${row.companyId}; take it out first`);
  }
  db.update(orgs).set({ companyId: company }).where(eq(orgs.id, org)).run();
  endCompanyRoles(db);
}
/** Ends the company roles of everybody who is a member of none of the company's organisations any more, so that coming back later does not bring the role back. */
export function endCompanyRoles(db: Db): void {
  db.delete(companyMembers).where(sql`not exists (select 1 from ${memberships} join ${orgs} on ${orgs.id} = ${memberships.orgId} where ${memberships.userId} = ${companyMembers.userId} and ${orgs.companyId} = ${companyMembers.companyId})`).run();
}
export const companyOrgs = (db: Db, company: string): string[] => db.select({ id: orgs.id }).from(orgs).where(eq(orgs.companyId, company)).orderBy(orgs.id).all().map((o) => o.id);
/** Gives a person a role in the company, or takes it away (role null). They must be a member of one of its organisations: a company makes nobody a member. */
export function setCompanyMember(db: Db, o: { company: string; userId: string; role: string | null; at?: Date }): void {
  need(db, o.company);
  const one = and(eq(companyMembers.companyId, o.company), eq(companyMembers.userId, o.userId));
  if (o.role === null) {
    if (db.delete(companyMembers).where(one).returning().all().length === 0) refuse(`${o.userId} has no role in company ${o.company}`);
    return;
  }
  if (!(COMPANY_ROLES as readonly string[]).includes(o.role)) refuse(`role must be one of ${COMPANY_ROLES.join(", ")}, or none`);
  const inside = companyOrgs(db, o.company);
  const member = inside.length > 0 && db.select().from(memberships).where(and(eq(memberships.userId, o.userId), inArray(memberships.orgId, inside))).get();
  if (!member) refuse(`${o.userId} is not a member of an organisation of ${o.company}`);
  const row = { companyId: o.company, userId: o.userId, role: o.role, createdAt: (o.at ?? new Date()).toISOString() };
  db.insert(companyMembers).values(row).onConflictDoUpdate({ target: [companyMembers.companyId, companyMembers.userId], set: { role: o.role } }).run();
}
/** The company role of a person signed in to this organisation, or null. A person held to single repositories has none while they are. */
export function companyPlace(db: Db, org: string, userId: string): CompanyPlace | null {
  const company = db.select({ c: orgs.companyId }).from(orgs).where(eq(orgs.id, org)).get()?.c;
  if (!company) return null;
  const role = db.select({ r: companyMembers.role }).from(companyMembers).where(and(eq(companyMembers.companyId, company), eq(companyMembers.userId, userId))).get()?.r;
  return role === "admin" || role === "viewer" ? { id: company, role, orgs: companyOrgs(db, company) } : null;
}
export function describeCompany(db: Db, company: string) {
  const c = db.select().from(companies).where(eq(companies.id, company)).get() ?? refuse(`no company ${company}`);
  const list = db.select({ id: orgs.id, name: orgs.name }).from(orgs).where(eq(orgs.companyId, company)).orderBy(orgs.id).all();
  const members = db.select({ user: companyMembers.userId, role: companyMembers.role }).from(companyMembers).where(eq(companyMembers.companyId, company)).orderBy(companyMembers.userId).all();
  return { id: c.id, name: c.name, organisations: list, members };
}
export const listCompanies = (db: Db) => db.select().from(companies).orderBy(companies.id).all().map((c) => describeCompany(db, c.id));

// ---- a person held to teams or repositories ----
export interface Held {
  teams: string[];
  /** Named one by one. */
  named: string[];
  /** Everything they may see: the repositories named, and those of the teams, that the organisation has now. */
  repos: string[];
  /** Teams of this hold the identity provider keeps and the person is not in now: they give nothing. */
  waiting: string[];
}
/** What a member is held to, or null for the whole organisation. A team that is gone, or a repository that left, gives nothing: it never widens. */
export function heldTo(db: Db, org: string, userId: string): Held | null {
  const rows = db.select().from(memberScopes).where(and(eq(memberScopes.orgId, org), eq(memberScopes.userId, userId))).all();
  if (rows.length === 0) return null;
  const of = (scope: string): string[] => rows.filter((r) => r.scope === scope).map((r) => r.subject).sort();
  const [inTeams, named] = [of("team"), of("repository")];
  // team_members is the one list of who is in a team the identity provider keeps; a team made by hand counts by the hold itself
  const kept = inTeams.length > 0 ? db.select({ id: teams.id, p: teams.provisioned }).from(teams).where(and(eq(teams.orgId, org), inArray(teams.id, inTeams))).all() : [];
  const isIn = new Set(db.select({ t: teamMembers.teamId }).from(teamMembers).where(and(eq(teamMembers.orgId, org), eq(teamMembers.userId, userId))).all().map((x) => x.t));
  const waiting = kept.filter((t) => t.p === 1 && !isIn.has(t.id)).map((t) => t.id).sort();
  const counted = kept.map((t) => t.id).filter((t) => !waiting.includes(t));
  const theirs = counted.length > 0 ? db.select({ r: teamRepos.repo }).from(teamRepos).where(and(eq(teamRepos.orgId, org), inArray(teamRepos.teamId, counted))).all().map((x) => x.r.toLowerCase()) : [];
  const now = new Set(orgRepos(db, org));
  return { teams: inTeams, named, repos: [...new Set([...named, ...theirs])].filter((r) => now.has(r)).sort(), waiting };
}
/** Holds a member to these teams and repositories, in place of what was set; none of either gives back the whole organisation. */
export function holdTo(db: Db, o: { org: string; userId: string; teams: readonly string[]; repos: readonly string[]; by: string; at?: Date; /** a person approving access again: the rows are written even when nothing changed, under their name */ approve?: boolean }): void {
  if (!db.select().from(memberships).where(and(eq(memberships.orgId, o.org), eq(memberships.userId, o.userId))).get()) refuse(`${o.userId} is not a member of ${o.org}`);
  const role = db.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, o.org), eq(memberships.userId, o.userId))).get()!.r;
  if (o.teams.length + o.repos.length > 0 && role === "owner") refuse(`${o.userId} is an owner of ${o.org}; give another role first`);
  for (const t of o.teams) if (!db.select().from(teams).where(and(eq(teams.orgId, o.org), eq(teams.id, t))).get()) refuse(`no team ${o.org}/${t}`);
  const now = new Set(orgRepos(db, o.org));
  const repos = o.repos.map((r) => r.toLowerCase());
  for (const r of repos) if (!now.has(r)) refuse(`${r} is not a repository of ${o.org}`);
  db.transaction((t) => {
    // for a team made by hand, the hold and the membership are one act; a provisioned team's members stay the identity provider's
    const tx = t as unknown as Db, was = heldTo(tx, o.org, o.userId);
    const byHand = new Set(t.select({ id: teams.id }).from(teams).where(and(eq(teams.orgId, o.org), eq(teams.provisioned, 0))).all().map((x) => x.id));
    const rows = t.select().from(memberScopes).where(and(eq(memberScopes.orgId, o.org), eq(memberScopes.userId, o.userId))).all();
    const wanted = new Set([...o.teams.map((x) => `team:${x}`), ...repos.map((x) => `repository:${x}`)]);
    const joined = new Set(t.select({ t: teamMembers.teamId }).from(teamMembers).where(and(eq(teamMembers.orgId, o.org), eq(teamMembers.userId, o.userId))).all().map((x) => x.t));
    // the same hold saved again writes nothing: a new time or name on the rows would end what was agreed under them
    if (!o.approve && rows.length === wanted.size && rows.every((r) => wanted.has(`${r.scope}:${r.subject}`)) && o.teams.every((x) => !byHand.has(x) || joined.has(x))) return;
    const before = rows.filter((r) => r.scope === "team").map((r) => r.subject);
    for (const team of before) if (byHand.has(team) && !o.teams.includes(team)) t.delete(teamMembers).where(and(eq(teamMembers.orgId, o.org), eq(teamMembers.teamId, team), eq(teamMembers.userId, o.userId))).run();
    for (const team of o.teams) if (byHand.has(team)) t.insert(teamMembers).values({ orgId: o.org, teamId: team, userId: o.userId }).onConflictDoNothing().run();
    t.delete(memberScopes).where(and(eq(memberScopes.orgId, o.org), eq(memberScopes.userId, o.userId))).run();
    const at = (o.at ?? new Date()).toISOString();
    for (const [scope, subjects] of [["team", o.teams], ["repository", repos]] as const) {
      for (const subject of new Set(subjects)) t.insert(memberScopes).values({ orgId: o.org, userId: o.userId, scope, subject, setBy: o.by, setAt: at }).run();
    }
    const is = heldTo(tx, o.org, o.userId);
    if (is && (!was || was.repos.some((r) => !is.repos.includes(r)) || was.teams.some((x) => !is.teams.includes(x)))) withdrawConsent(tx, o.org, o.userId, "held to less", o.at);
  });
}
/** A held person who joins a team is held to it too. A person with no hold keeps the whole organisation. */
export function teamJoined(db: Db, org: string, team: string, userId: string, by: string): void {
  const rows = db.select().from(memberScopes).where(and(eq(memberScopes.orgId, org), eq(memberScopes.userId, userId))).all();
  if (rows.length === 0 || rows.some((r) => r.scope === "team" && r.subject === team)) return;
  db.insert(memberScopes).values({ orgId: org, userId, scope: "team", subject: team, setBy: by, setAt: new Date().toISOString() }).run();
}
