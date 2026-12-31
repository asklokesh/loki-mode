// Tenancy store (lane A4): organisations, teams, users, memberships with a role, project repositories, and API tokens with scopes.
// New file: no existing db module owns these tables (prune.ts owns run removal, migrate.ts opening the store).
// On by default (#991; LOKI_TENANCY=0 turns it off, tenancyOn below). Every record belongs to one tenant (org_id): the organisation whose project holds its
// repository, else the owner's tenant (ownerOrg), which the person who runs this Hub gets on the first start. A token is stored only as the sha256 of its secret: the secret is printed once by
// createToken's caller and is never stored, logged, returned by a list or written to an audit row.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { hasColumn, type Db } from "./migrate.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agentSeated } from "../../../../loki-ts/src/util/agent_identity.ts";
import { dropMember, getProvider, giveRole, removeProvider, setProvider } from "./people.ts";
import { listCaps, setCap } from "./caps.ts";
import { companyPlace, createCompany, endCompanyRoles, heldTo, holdTo, listCompanies, placeOrg, setCompanyMember, teamJoined, type CompanyPlace, type View } from "./company.ts";
import { listEndpoints, setCheckerCount, setEndpoint } from "./endpoints.ts";
import { dropSeen, getRetention, RETENTION_KINDS, setRetention } from "./prune.ts";
import { actions, apiTokens, askThreads, audit, campaigns, changes, identities, memberScopes, memberships, orgs, projectRepos, projects, queueItems, runs, scorecards, teamMembers, teamRepos, teams, users } from "./schema.ts";

/** Tenancy is on unless LOKI_TENANCY turns it off (server and CLI). Off: only the owner token is answered and `loki control tenancy` refuses to write. */
// Exactly the values autonomy/loki _loki_tenancy_on reads as off, so the two never disagree.
export const tenancyOn = (env: Record<string, string | undefined>): boolean => !["0", "false", "FALSE", "False", "off"].includes(env.LOKI_TENANCY ?? "");

export const ROLES = ["owner", "admin", "operator", "member", "viewer", "worker", "intake", "provisioner"] as const;
export type Role = (typeof ROLES)[number];
/** What a scoped token can be granted. `machine` (this machine's settings, runs started here, cross-organisation views) is never granted to a
 *  role: only the LOKI_CONTROL_TOKEN holder (the owner of this Control Plane) has it. */
// `runs:ingest` (#792) is never granted to a role either: only a run token a queue worker derives for one item (mintRunToken) holds it, so an
// API token can never ingest. It reaches POST /v1/ingest, POST /v1/runners/report and GET /v1/cost/usage (auth.ts ROUTE_SCOPES).
// #828: `queue:work` (lease, heartbeat, complete, fail, release; lease is limited to the token's organisation's repositories) and `queue:stats`
// (queue depth only, for an autoscaler) belong to the one role `worker` and to no other role, so no existing token or default token widens.
// #828: `queue:enqueue` (POST /v1/queue/items, /v1/knowledge/push and /v1/signals only, for its own organisation) belongs to the one role `intake`: what a webhook
// receiver holds instead of the owner token. No other role gains it.
// #860: `work:start` (start and cancel work for the organisation's repositories, on a Hub that hands work to runners) belongs to operator, admin and owner;
// `org:provision` (/scim/v2 only) to the one role `provisioner`: what an identity provider holds to keep people and groups.
// `fleet:stop` (POST /v1/stop inside the token's organisation; never a lift) belongs to operator, admin and owner. A token asked with that scope alone
// holds nothing else: what an outside monitor gets.
export const SCOPES = ["runs:read", "runs:write", "org:read", "org:admin", "work:start", "org:provision", "runs:ingest", "queue:work", "queue:stats", "queue:enqueue", "fleet:stop", "machine"] as const;
export type Scope = (typeof SCOPES)[number];
/** The most a role allows. A token's scopes are always intersected with its role's, so demoting a member narrows their tokens at once. */
export const ROLE_SCOPES: Readonly<Record<Role, readonly Scope[]>> = {
  owner: ["runs:read", "runs:write", "org:read", "work:start", "org:admin", "fleet:stop"],
  admin: ["runs:read", "runs:write", "org:read", "work:start", "org:admin", "fleet:stop"],
  operator: ["runs:read", "runs:write", "org:read", "work:start", "fleet:stop"],
  member: ["runs:read", "runs:write", "org:read"],
  viewer: ["runs:read", "org:read"],
  worker: ["queue:work", "queue:stats"], // #828: a queue worker's service token: create it with --role worker
  intake: ["queue:enqueue"], // #828: a webhook receiver's service token: create it with --role intake
  provisioner: ["org:provision"], // #860: an identity provider's service token: create it with --role provisioner
};
export const isRole = (r: unknown): r is Role => typeof r === "string" && (ROLES as readonly string[]).includes(r);
export const isScope = (s: unknown): s is Scope => typeof s === "string" && (SCOPES as readonly string[]).includes(s);

/** Token text: lkt_<12 hex id>_<43 base64url secret>. The id finds the row; only the secret's sha256 is stored. */
export const TOKEN_PREFIX = "lkt_";
const TOKEN_RE = /^lkt_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ORG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/; // the workspace.json id rule (routes/workspace.ts parseWorkspace), so a UI save never refuses a stored org
export const USER_ID = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Constant-time comparison of two sha256 hex digests. Both sides are hashed again to a fixed length first, so unequal lengths are safe too. */
export function digestEqual(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

/** review 4 item 11: an expiry that is present but empty or not a full UTC timestamp reads as expired, as does one at or before `at`. */
const FULL_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const tokenExpired = (expiresAt: string | null, at: number): boolean => expiresAt !== null && (!FULL_TS.test(expiresAt) || !(Date.parse(expiresAt) > at));
/** Stored scopes as a string list; anything that is not a JSON list of strings reads as null (the token is then unusable: 401). */
const storedScopes = (raw: string): string[] | null => { try { const v: unknown = JSON.parse(raw); return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null; } catch { return null; } };

export class TenancyError extends Error {}
const fail = (m: string): never => { throw new TenancyError(m); };
const now = (d?: Date): string => (d ?? new Date()).toISOString();

export function createOrg(db: Db, o: { id: string; name?: string; at?: Date }): void {
  if (!ORG_ID.test(o.id)) fail(`organisation id '${o.id}' must be 1 to 40 of a-z 0-9 - (starting with a letter or digit)`);
  if (db.select().from(orgs).where(eq(orgs.id, o.id)).get()) fail(`organisation ${o.id} already exists`);
  db.insert(orgs).values({ id: o.id, name: (o.name ?? o.id).slice(0, 120), createdAt: now(o.at) }).run();
}
const needOrg = (db: Db, id: string): void => { if (!db.select().from(orgs).where(eq(orgs.id, id)).get()) fail(`no organisation ${id}`); };
const needUser = (db: Db, id: string): void => { if (!db.select().from(users).where(eq(users.id, id)).get()) fail(`no user ${id}`); };

export function createTeam(db: Db, o: { orgId: string; id: string; name?: string; at?: Date }): void {
  needOrg(db, o.orgId);
  if (!SLUG.test(o.id)) fail(`team id '${o.id}' must be a lowercase slug`);
  if (db.select().from(teams).where(and(eq(teams.orgId, o.orgId), eq(teams.id, o.id))).get()) fail(`team ${o.orgId}/${o.id} already exists`);
  db.insert(teams).values({ orgId: o.orgId, id: o.id, name: (o.name ?? o.id).slice(0, 120), createdAt: now(o.at) }).run();
}
export function addTeamMember(db: Db, o: { orgId: string; teamId: string; userId: string }): void {
  if (!db.select().from(teams).where(and(eq(teams.orgId, o.orgId), eq(teams.id, o.teamId))).get()) fail(`no team ${o.orgId}/${o.teamId}`);
  if (!db.select().from(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, o.userId))).get()) fail(`user ${o.userId} is not a member of ${o.orgId}`);
  db.insert(teamMembers).values(o).onConflictDoNothing().run();
  teamJoined(db, o.orgId, o.teamId, o.userId, "command line");
}

export function createUser(db: Db, o: { id: string; email?: string; name?: string; at?: Date }): void {
  if (!USER_ID.test(o.id)) fail(`user id '${o.id}' must be 1 to 128 of A-Z a-z 0-9 . _ @ + -`);
  if (db.select().from(users).where(eq(users.id, o.id)).get()) fail(`user ${o.id} already exists`);
  db.insert(users).values({ id: o.id, email: o.email?.slice(0, 200) ?? null, name: o.name?.slice(0, 120) ?? null, createdAt: now(o.at) }).run();
}

// ---- Withdrawn consent ----
/** Consent is read against a person's newest member.scope action. A permission taken away writes one under this name, which matches no hold anybody
 *  set: what was agreed before stays refused when the permission comes back, until somebody sets the person's access again. */
export const AUTHORITY_ACTOR = "service:authority";
/** Call in the transaction that takes a permission away. */
export function withdrawConsent(db: Db, orgId: string, userId: string, why: string, at?: Date): void {
  db.insert(actions).values({ ts: now(at), actor: AUTHORITY_ACTOR, kind: "member.scope", target: userId, result: "ok", detail: `consent withdrawn: ${why}`, orgId }).run();
}
const BEFORE_RECORDS_WHY = "recorded before this Hub kept withdrawals";
/** For a consent already known to be withdrawn: true when only the upgrade boundary did it, so nothing was taken from the person. */
export function onlyBeforeRecords(sqlite: Db["$client"], orgId: string, userId: string, since: number | string): boolean {
  return !sqlite.query(`select 1 from actions where org_id = ? and target = ? and kind = 'member.scope' and actor = ? and ${typeof since === "number" ? "id > ?" : "ts >= ?"} and coalesce(detail, '') <> ? limit 1`)
    .get(orgId, userId, AUTHORITY_ACTOR, since, `consent withdrawn: ${BEFORE_RECORDS_WHY}`);
}
/** Was any permission of this person taken away after the consent? since: the consent's own actions id (exact), or its ISO time (a tie counts as after).
 *  The Hub's own owner never is. */
export function consentWithdrawn(sqlite: Db["$client"], orgId: string, userId: string, since: number | string): boolean {
  return !!sqlite.query(`select 1 from actions where org_id = ? and target = ? and kind = 'member.scope' and actor = ? and ${typeof since === "number" ? "id > ?" : "ts >= ?"} limit 1`)
    .get(orgId, userId, AUTHORITY_ACTOR, since);
}
/** Withdraws from everybody held to this team or this repository. */
export function withdrawHeld(db: Db, orgId: string, scope: "team" | "repository", subject: string, why: string): void {
  const held = db.select({ u: memberScopes.userId }).from(memberScopes).where(and(eq(memberScopes.orgId, orgId), eq(memberScopes.scope, scope), eq(memberScopes.subject, subject))).all();
  for (const u of new Set(held.map((x) => x.u))) withdrawConsent(db, orgId, u, why);
}
/** A store of an older version kept no record of a permission taken away and given back, so nothing agreed before this start is carried over. Once. */
function withdrawBeforeBoundary(db: Db, owner: string, org: string, at?: Date): void {
  if (db.select({ id: actions.id }).from(actions).where(eq(actions.kind, "authority.boundary")).limit(1).get()) return;
  for (const m of db.select().from(memberships).all()) if (m.userId !== "owner" && m.userId !== owner) withdrawConsent(db, m.orgId, m.userId, BEFORE_RECORDS_WHY, at);
  db.insert(actions).values({ ts: now(at), actor: AUTHORITY_ACTOR, kind: "authority.boundary", target: null, result: "recorded", orgId: org,
    detail: "this Hub began keeping withdrawn permissions: a consent agreed before this is not carried over" }).run();
}

/** Adds a user to an organisation or changes their role there. */
export function setMembership(db: Db, o: { orgId: string; userId: string; role: string; at?: Date }): void {
  needOrg(db, o.orgId); needUser(db, o.userId);
  if (!isRole(o.role)) fail(`role must be one of ${ROLES.join(", ")}`);
  // "owner" is the key of the Hub's own owner (personKey, startRight): nobody else gets it, or they would keep the owner's right after they left
  if (o.userId === "owner" && !db.select({ u: memberships.userId }).from(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, "owner"))).get()) fail("owner is the name of this Hub's own owner; use another user name");
  db.transaction((t) => {
    const tx = t as unknown as Db;
    const was = tx.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, o.userId))).get()?.r;
    tx.insert(memberships).values({ orgId: o.orgId, userId: o.userId, role: o.role, createdAt: now(o.at) })
      .onConflictDoUpdate({ target: [memberships.orgId, memberships.userId], set: { role: o.role } }).run();
    // every way a member is raised to admin leaves this row, which audit retention keeps: a production approval refuses a role newer than its request
    if (was && was !== o.role && o.role === "admin") tx.insert(actions).values({ ts: now(o.at), actor: AUTHORITY_ACTOR, kind: "recovery.role", target: o.userId, result: "ok", orgId: o.orgId,
      detail: `role ${was} became ${o.role}` }).run();
    // the same role, or one that keeps every scope of the old one, takes nothing away
    if (was && isRole(was) && ROLE_SCOPES[was].some((s) => !ROLE_SCOPES[o.role as Role].includes(s))) withdrawConsent(tx, o.orgId, o.userId, `role ${was} became ${o.role}`, o.at);
  });
}
/** Removes a membership and revokes the user's tokens in that organisation, so adding the user back later never revives an old token. */
export function removeMembership(db: Db, o: { orgId: string; userId: string; at?: Date }): boolean {
  return db.transaction((t) => {
    const tx = t as unknown as Db;
    tx.update(apiTokens).set({ revokedAt: now(o.at) }).where(and(eq(apiTokens.orgId, o.orgId), eq(apiTokens.userId, o.userId), isNull(apiTokens.revokedAt))).run();
    tx.delete(teamMembers).where(and(eq(teamMembers.orgId, o.orgId), eq(teamMembers.userId, o.userId))).run();
    const gone = tx.delete(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, o.userId))).returning().all().length > 0;
    if (gone) {
      withdrawConsent(tx, o.orgId, o.userId, "membership removed", o.at);
      // what reaches the person or speaks for them: their devices, chat name, notice channels and linked accounts. Adding them back links them anew
      for (const t of ["push_subs", "chat_people", "notice_choices"]) tx.run(sql`delete from ${sql.identifier(t)} where org_id = ${o.orgId} and person = ${o.userId}`);
      tx.run(sql`delete from knowledge_identities where tenant = ${o.orgId} and person = ${o.userId}`);
    }
    endCompanyRoles(tx);
    return gone;
  });
}
export const listMembers = (db: Db, orgId: string) =>
  db.select({ user_id: memberships.userId, role: memberships.role, email: sql<string | null>`coalesce(${identities.email}, ${users.email})`, name: sql<string | null>`coalesce(${identities.name}, ${users.name})` }).from(memberships)
    .leftJoin(users, eq(users.id, memberships.userId)).leftJoin(identities, and(eq(identities.orgId, memberships.orgId), eq(identities.userId, memberships.userId))).where(eq(memberships.orgId, orgId)).orderBy(memberships.userId).all();

function repoScopeSnapshot(db: Db, repos: ReadonlySet<string>): Map<string, string[][]> {
  const result = new Map<string, string[][]>();
  for (const row of db.select().from(projectRepos).orderBy(projectRepos.orgId, projectRepos.projectId, projectRepos.repo).all()) {
    const repo = row.repo.toLowerCase();
    if (!repos.has(repo) || !REPO.test(repo)) continue;
    const list = result.get(repo) ?? [];
    list.push([row.orgId, row.projectId]);
    result.set(repo, list);
  }
  return result;
}

/** A scan must distinguish a continuous grant from an identical regrant. Record actual scope changes in the grant transaction. */
function recordRepoScopeChanges(db: Db, repos: ReadonlySet<string>, before: Map<string, string[][]>, org: string | null): void {
  const after = repoScopeSnapshot(db, repos);
  for (const repo of repos) {
    const previous = before.get(repo) ?? [], current = after.get(repo) ?? [];
    if (JSON.stringify(previous) === JSON.stringify(current)) continue;
    const left = previous.filter(([o, p]) => !current.some(([co, cp]) => co === o && cp === p));
    for (const was of new Set(left.map(([o]) => o!))) {
      withdrawHeld(db, was, "repository", repo, `repository ${repo} removed`);
      for (const { t } of db.select({ t: teamRepos.teamId }).from(teamRepos).where(and(eq(teamRepos.orgId, was), eq(teamRepos.repo, repo))).all()) withdrawHeld(db, was, "team", t, `repository ${repo} removed`);
    }
    db.insert(actions).values({ ts: now(), actor: "service:tenancy", kind: "repo.scope_changed", target: repo,
      orgId: org, result: "recorded" }).run();
  }
}

/** Puts repositories (owner/repo) into a project of an organisation, creating the project when needed. */
export function addProjectRepos(db: Db, o: { orgId: string; projectId?: string; projectName?: string; repos: string[]; at?: Date }): void {
  needOrg(db, o.orgId);
  const pid = o.projectId ?? "default";
  if (!ORG_ID.test(pid)) fail(`project id '${pid}' must be 1 to 40 of a-z 0-9 -`);
  for (const r of o.repos) if (!REPO.test(r)) fail(`repository '${r}' must be owner/repo`);
  for (const r of o.repos) { const other = repoOrgOf(db, r); if (other && other !== o.orgId) fail(`repository ${r} already belongs to organisation ${other}; a repository grants access to one organisation`); }
  db.transaction((tx) => {
    const store = tx as unknown as Db, affected = new Set(o.repos.map(r => r.toLowerCase()));
    const before = repoScopeSnapshot(store, affected);
    tx.insert(projects).values({ orgId: o.orgId, id: pid, name: (o.projectName ?? pid).slice(0, 120), createdAt: now(o.at) }).onConflictDoNothing().run();
    for (const r of o.repos) tx.insert(projectRepos).values({ orgId: o.orgId, projectId: pid, repo: r }).onConflictDoNothing().run();
    recordRepoScopeChanges(store, affected, before, o.orgId);
    restampTenants(store);
  });
}
/** The repositories (owner/repo, lower case) whose runs belong to an organisation. Entries without an owner are grouping only and grant nothing:
 *  a short name like "api" would match every owner's "api". */
export function orgRepos(db: Db, orgId: string): string[] {
  const rows = db.select({ r: projectRepos.repo }).from(projectRepos).where(eq(projectRepos.orgId, orgId)).all();
  return [...new Set(rows.map((x) => x.r.toLowerCase()).filter((r) => REPO.test(r)))].sort();
}

/** Every organisation with how many people and which repositories it has; the owner's own first. */
export function listOrgs(db: Db): { id: string; name: string; owner: boolean; people: number; repos: string[] }[] {
  const people = new Map(db.select({ org: memberships.orgId, n: sql<number>`count(*)` }).from(memberships).groupBy(memberships.orgId).all().map((r) => [r.org, Number(r.n)]));
  return db.select().from(orgs).orderBy(desc(orgs.owner), orgs.id).all().map((o) => ({ id: o.id, name: o.name, owner: o.owner === 1, people: people.get(o.id) ?? 0, repos: orgRepos(db, o.id) }));
}

/** What signing in proves about a member when a permission snapshot is read (loki-ts knowledge/access.ts): the organisation, and their teams. */
export function holdsOf(db: Db, orgId: string, userId: string): string[] {
  const mine = db.select({ t: teamMembers.teamId }).from(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.userId, userId))).all();
  return ["org", ...mine.map((x) => `team:${x.t}`)];
}

// ---- The tenant of a record (#991) ----
/** The owner's tenant: the one organisation marked owner, or null in a store that never had tenancy on. */
export const ownerOrg = (db: Db): string | null => db.select({ id: orgs.id }).from(orgs).where(eq(orgs.owner, 1)).get()?.id ?? null;
// Region pin. One Hub keeps its records in one place, and its operator says which with LOKI_HUB_REGION. A Hub that does not say it is in a pinned
// organisation's region refuses that organisation's run records and queued work and starts none of it. What it already stores stays. No pin, which is the
// start, changes nothing. A pin is an audit row, so an organisation's copy carries it. Its kind is a "retention." one: those are never pruned (db/prune.ts),
// by a Hub of an earlier version on the same database either.
export const REGION_KIND = "retention.region_pin";
export const ONE_PLACE = "One Hub keeps its records in one place: the run records, logs and files of every organisation are in its one database and disk.";
const REGION = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The region a pin row names. A row that cannot be read pins to nowhere a Hub can be, so it refuses until the pin is set again. */
export function pinOf(detail: unknown): string | null {
  try {
    const r = (JSON.parse(String(detail)) as { region?: unknown }).region;
    if (r === null) return null;
    if (typeof r === "string" && REGION.test(r)) return r;
  } catch { /* unreadable */ }
  return "unreadable";
}
export function regionPin(client: Db["$client"], org: string): string | null {
  const row = client.query("select detail from actions where kind = ? and target = ? and org_id = ? order by id desc limit 1").get(REGION_KIND, org, org) as { detail: string | null } | null;
  return row ? pinOf(row.detail) : null;
}
/** Why a Hub in this environment may not take or run this organisation's work, or null. */
export function pinRefusal(org: string, pin: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const here = (env.LOKI_HUB_REGION ?? "").trim();
  if (pin === null || pin === here) return null;
  return `${org} is pinned to ${pin === "unreadable" ? "a region that cannot be read" : `region ${pin}`}, and this Hub ${here ? `keeps its records in ${here}` : "does not say where it keeps its records (LOKI_HUB_REGION)"}, so it refuses new run records and queued work for ${org} and starts none of its work`;
}
/** The regions of the organisation's enrolled workers that are not the pinned one; null when the worker settings cannot be read. */
function placedOutside(client: Db["$client"], org: string, pin: string): string[] | null {
  const row = client.query("select detail from actions where kind = 'hub.queue_settings' and target = ? order by id desc limit 1").get(org) as { detail: string | null } | null;
  try {
    const placed = (JSON.parse(row?.detail ?? "{}") as { regions?: unknown }).regions ?? [];
    return (placed as { region?: unknown }[]).map((p) => String(p.region)).filter((r) => r !== pin);
  } catch { return null; }
}
/** Why this Hub may not store or run this organisation's work: the Hub is elsewhere, or the organisation's workers are. Null with no pin. */
function orgOutside(client: Db["$client"], org: string, env: Record<string, string | undefined>): string | null {
  const pin = regionPin(client, org);
  if (pin === null) return null;
  const hub = pinRefusal(org, pin, env);
  if (hub) return hub;
  const other = placedOutside(client, org, pin);
  if (other === null) return `${org} is pinned to region ${pin}, and its worker regions cannot be read`;
  return other.length ? `${org} is pinned to region ${pin}, and it has workers enrolled in ${other.join(", ")}, so this Hub starts and leases none of its work` : null;
}
export const regionRefusal = (db: Db, org: string | null, env: Record<string, string | undefined> = process.env): string | null => (org ? orgOutside(db.$client, org, env) : null);
/** Why this Hub may not store what arrives for an organisation: the Hub itself is elsewhere. Null with no pin, and where only a worker is elsewhere. */
export const storeRefusal = (client: Db["$client"], org: string, env: Record<string, string | undefined> = process.env): string | null => pinRefusal(org, regionPin(client, org), env);
/** The organisations with a pin that `why` refuses, each with its sentence. Empty, without asking anything else of the store, when nothing is pinned. */
function refusedOrgs(client: Db["$client"], why: (org: string) => string | null): Map<string, string> {
  const pinned = client.query("select distinct target from actions where kind = ?").all(REGION_KIND) as { target: string }[];
  return new Map(pinned.flatMap((p) => { const no = why(p.target); return no ? [[p.target, no] as const] : []; }));
}
/** The organisations whose records this Hub may not store. */
export const pinnedElsewhere = (client: Db["$client"], env: Record<string, string | undefined> = process.env): Map<string, string> => refusedOrgs(client, (org) => storeRefusal(client, org, env));
/** The organisations whose work this Hub may not run: it is elsewhere, or their workers are. */
export const heldByRegion = (client: Db["$client"], env: Record<string, string | undefined> = process.env): Map<string, string> => refusedOrgs(client, (org) => orgOutside(client, org, env));
/** One refusal for each organisation of a store that a Hub in this environment may not hold. */
export const regionsOutside = (client: Db["$client"], env: Record<string, string | undefined> = process.env): string[] => [...heldByRegion(client, env).values()];
/** Pins an organisation to a region, or takes the pin away with null. Refused when this environment, or an enrolled worker, is somewhere else. */
export function setRegionPin(db: Db, org: string, region: string | null, by: string, at = new Date(), env: Record<string, string | undefined> = process.env): void {
  needOrg(db, org);
  if (region !== null) {
    if (!REGION.test(region)) fail("a region is up to 40 characters of a-z, 0-9 and -, or none");
    const no = pinRefusal(org, region, env);
    if ((env.LOKI_HUB_REGION ?? "").trim() && no) fail(`${no}. Pin it on the Hub in ${region}`);
    const other = placedOutside(db.$client, org, region);
    if (other === null) fail(`the worker regions of ${org} cannot be read; save them again first`);
    else if (other.length) fail(`${org} has workers enrolled in ${other.join(", ")}; move them to ${region} first`);
  }
  db.insert(actions).values({ orgId: org, ts: at.toISOString(), actor: by, kind: REGION_KIND, target: org, result: "ok", detail: JSON.stringify({ region }) }).run();
}
/** PostgreSQL aborts a transaction on a missing relation. Check the original
 * tenancy tables before ingest. information_schema hides tables on denied
 * access, so inspect the catalogue directly and require a visible runs table. */
export function ingestTenancy(client: Db["$client"]): "present" | "absent" {
  const names = "('runs','api_tokens','memberships','orgs','project_repos','projects','team_members','teams','users')";
  const rows = client.query<{ name: string; active: number }, []>(client instanceof Database
    ? `select lower(name) as name, type = 'table' as active from main.sqlite_master where lower(name) in ${names}
       union all select lower(name), 0 from sqlite_temp_master where lower(name) in ${names}`
    : `select c.relname as name, case when n.nspname = current_schema() and c.relkind in ('r','p')
         and pg_catalog.pg_table_is_visible(c.oid) and pg_catalog.has_table_privilege(c.oid, 'SELECT')
         and not pg_catalog.row_security_active(c.oid) then 1 else 0 end as active
       from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where c.relname in ${names}`).all();
  const active = new Set(rows.filter(r => r.active === 1).map(r => r.name));
  if (active.size === 9 && (!(client instanceof Database) || rows.length === 9)) return "present";
  if (rows.length === 1 && active.has("runs")) return "absent";
  throw new Error("The Hub tenancy schema is incomplete or unavailable.");
}

/** A failed lookup must abort ingest instead of changing the record's owner. */
export function assignedTenant(db: Db, repo: string | null | undefined): string | null {
  const held = repo && REPO.test(repo) ? db.select({ o: sql<string | null>`min(${projectRepos.orgId})` }).from(projectRepos).where(sql`lower(${projectRepos.repo}) = ${repo.toLowerCase()}`).get()?.o : null;
  return held ?? ownerOrg(db);
}
/** Best-effort lookup for existing readers. Ingest checks the schema separately. */
export function tenantOf(db: Db, repo: string | null | undefined): string | null {
  try { return assignedTenant(db, repo); } catch { return null; }
}
/** Whether the repository is this organisation's. A Hub with no organisations (LOKI_TENANCY=0) calls its one tenant "", and every repository is in it. */
export const inOrg = (db: Db, repo: string | null | undefined, org: string): boolean => {
  try { return (assignedTenant(db, repo) ?? "") === org; } catch { return false; } // a lookup that failed is nobody's, never the organisation ""
};
/** True when a record of this tenant is not one the run token of this queue item (mintRunToken) speaks for: the item is of another organisation. An item
 *  that is gone, or a tenant nobody knows, says nothing. */
export function outsideItem(db: Db, item: string, tenant: string | null): boolean {
  const own = db.select({ o: queueItems.orgId }).from(queueItems).where(eq(queueItems.id, item)).get()?.o;
  return !!own && !!tenant && own !== tenant;
}
// A worker claim can precede a lost dispatch reply. Match the item and its
// original tenant together, even if only the later drive record survives.
export const REPO_LEFT = "The repository was taken out of this organisation. Cancel this item, or put the repository back and ask again.";
export const REPO_LEFT_RUNNING = "The repository was taken out of this organisation while a runner had this item. Check the repository for what it already sent, then cancel it, or put the repository back and release it.";
export const RETURNED_RUNNING = "The repository left the organisation whose runner had this item. Check the repository for what it already sent, then cancel it or release it.";
/** A fence clears the lease, so the hold says when the old one was to end. SQL over the row before the write: empty unless it was leased. */
export const OLD_LEASE = "case when state = 'leased' and lease_expires_at is not null then ' The old lease was to end at ' || substr(lease_expires_at, 1, 10) || ' ' || substr(lease_expires_at, 12, 5) || ' UTC. Its runner may work until it hears that it lost the item.' else '' end";
export const GOAL_REVIEW = "Review the original goal assignment before dispatching any replacement.";
export const RETAINED_GOAL = `(queue_items.org_id is not null and (queue_items.org_id, queue_items.id) in
  (select g.org_id, g.target from actions g where g.kind in ('goal.paired_reserved','learning.offline_admission','goal.receiver_scope',
    'goal.worker_claim','goal.start','goal.resume','goal.drive','goal.output')
    and g.org_id is not null and g.target is not null))`;

/** Move ordinary records with the repository. A local goal belongs to the
 * original tenant from intake, including before the first worker claims it. */
/** What an assignment took from the owner's organisation, one record per repository and new holder, so that a removal gives back exactly that. */
export const HISTORY_MOVED = "tenancy.history_moved";
interface Taken { repo: string; runs: [string, string][]; changes: string[]; items: string[]; card: string | null }
type Tenancy = { movable: (org: unknown) => ReturnType<typeof sql>; of: (repo: unknown) => ReturnType<typeof sql>; retained: ReturnType<typeof sql> };
/** Returns the Changes it took, to be folded again. */
function recordTaken(db: Db, owner: string, { movable, of, retained }: Tenancy): string[] {
  const taken = new Map<string, { org: string; d: Taken }>();
  const at = (org: string, repo: string) => {
    const key = `${org} ${repo.toLowerCase()}`;
    return (taken.get(key) ?? taken.set(key, { org, d: { repo: repo.toLowerCase(), runs: [], changes: [], items: [], card: null } }).get(key)!).d;
  };
  for (const r of db.select({ s: runs.sourceId, r: runs.runId, repo: runs.originRepo, to: sql<string>`${of(sql`runs.origin_repo`)}` }).from(runs).where(movable(sql`runs.org_id`)).all())
    if (r.repo && r.to !== owner) at(r.to, r.repo).runs.push([r.s, r.r]);
  for (const c of db.select({ id: changes.changeId, repo: changes.repo, to: sql<string>`${of(sql`changes.repo`)}` }).from(changes).where(movable(sql`changes.org_id`)).all())
    if (c.repo && c.to !== owner) at(c.to, c.repo).changes.push(c.id);
  for (const q of db.select({ id: queueItems.id, repo: queueItems.repo, to: sql<string>`${of(sql`queue_items.repo`)}` }).from(queueItems).where(sql`not ${retained} and ${movable(sql`queue_items.org_id`)}`).all())
    if (q.repo && q.to !== owner) at(q.to, q.repo).items.push(q.id);
  for (const c of db.select({ repo: scorecards.repo, sent: scorecards.sentAt, to: sql<string>`${of(sql`scorecards.repo`)}` }).from(scorecards).where(eq(scorecards.orgId, owner)).all())
    if (c.to !== owner) at(c.to, c.repo).card = c.sent;
  // as many records as the move needs, so that no one field grows with it
  const piece = 1000;
  for (const { org, d } of taken.values()) for (let i = 0; i === 0 || i < Math.max(d.runs.length, d.changes.length, d.items.length); i += piece)
    db.insert(actions).values({ ts: now(), actor: "service:tenancy", orgId: owner, kind: HISTORY_MOVED, target: org, result: "recorded",
      detail: JSON.stringify({ repo: d.repo, runs: d.runs.slice(i, i + piece), changes: d.changes.slice(i, i + piece), items: d.items.slice(i, i + piece), card: i === 0 ? d.card : null }) }).run();
  return [...taken.values()].flatMap((t) => t.d.changes);
}
/** Returns what was taken for a repository its holder no longer has. What the holder made itself is in no record and stays. */
const HISTORY_UNREADABLE = "tenancy.history_unreadable";
function readTaken(detail: string | null): Taken | null {
  try {
    const d = JSON.parse(detail ?? "") as Taken;
    return typeof d?.repo === "string" && Array.isArray(d.runs) && d.runs.every(Array.isArray) && Array.isArray(d.changes) && Array.isArray(d.items ?? []) &&
      (d.card === null || typeof d.card === "string") ? d : null;
  } catch { return null; }
}
/** The records of what moved to an organisation that cannot be read, with the stored text as it is. */
function unreadableTaken(db: Db, org: string): { id: number; ts: string; detail: string | null }[] {
  return db.select({ id: actions.id, ts: actions.ts, detail: actions.detail, result: actions.result }).from(actions)
    .where(and(eq(actions.kind, HISTORY_MOVED), eq(actions.target, org), inArray(actions.result, ["recorded", "unreadable"]))).orderBy(actions.id).all()
    .filter((r) => r.result === "unreadable" || readTaken(r.detail) === null);
}
const HISTORY_LEFT = "tenancy.history_left";
/** A person who has looked at an unreadable record leaves what it names where it is. Nothing is moved and the stored text is kept; the record
 *  stops blocking the organisation's deletion. */
function leaveTaken(db: Db, o: { org: string; record: string; by: string; at?: Date; env?: NodeJS.ProcessEnv }): number {
  const env = o.env ?? process.env;
  if (agentSeated(env) || env.LOKI_E10_STAGE) fail("a person does this; an agent's session cannot");
  return db.transaction((t) => {
    const tx = t as unknown as Db;
    const row = unreadableTaken(tx, o.org).find((r) => String(r.id) === o.record) ?? fail(`${o.org} has no unreadable record ${o.record}`);
    tx.update(actions).set({ result: "left" }).where(eq(actions.id, row.id)).run();
    tx.insert(actions).values({ ts: now(o.at), actor: o.by, orgId: ownerOrg(tx), kind: HISTORY_LEFT, target: o.org, result: "ok", detail: JSON.stringify({ record: row.id }) }).run();
    return row.id;
  });
}
/** The records of this organisation a person has left: still unreadable, with the stored text kept. */
function leftTaken(db: Db, org: string): { id: number; ts: string; detail: string | null }[] {
  return db.select({ id: actions.id, ts: actions.ts, detail: actions.detail }).from(actions)
    .where(and(eq(actions.kind, HISTORY_MOVED), eq(actions.target, org), eq(actions.result, "left"))).orderBy(actions.id).all();
}
/** What deleting an organisation would take with it because a record was left unread, or null. */
function leftTakenLine(db: Db, org: string): string | null {
  const ids = leftTaken(db, org).map((r) => r.id);
  return ids.length ? `Record(s) ${ids.join(", ")} of what moved to ${org} could not be read and were left in place by a person. Whatever they name that is still in ${org} is deleted with it.` : null;
}
function giveBack(db: Db, owner: string, gone?: string): string[] {
  const touched: string[] = [];
  for (const row of db.select({ id: actions.id, org: actions.target, detail: actions.detail }).from(actions)
    .where(and(eq(actions.kind, HISTORY_MOVED), eq(actions.result, "recorded"), gone === undefined ? undefined : eq(actions.target, gone))).orderBy(actions.id).all()) {
    const org = row.org!, d = readTaken(row.detail);
    if (d === null) {
      const why = `record ${row.id} of what moved to ${org} cannot be read, so that history was not returned to its owner`;
      // a delete would destroy what the record names, so it is refused and nothing is marked
      if (gone !== undefined) throw new Error(`${why}; see it with loki control tenancy org history ${org}`);
      db.update(actions).set({ result: "unreadable" }).where(eq(actions.id, row.id)).run();
      db.insert(actions).values({ ts: now(), actor: "service:tenancy", orgId: owner, kind: HISTORY_UNREADABLE, target: org, result: "failed", detail: why }).run();
      try { process.stderr.write(`loki-control: ${why}\n`); } catch { /* the row says it */ }
      continue;
    }
    if (gone === undefined && db.select({ r: projectRepos.repo }).from(projectRepos).where(and(eq(projectRepos.orgId, org), sql`lower(${projectRepos.repo}) = ${d.repo}`)).limit(1).get()) continue;
    for (const [s, r] of d.runs) for (const back of db.update(runs).set({ orgId: owner }).where(and(eq(runs.orgId, org), eq(runs.sourceId, s), eq(runs.runId, r))).returning({ c: runs.changeId }).all()) if (back.c) touched.push(back.c);
    for (const id of d.items ?? []) {
      // a retained goal stays with the records that fence it; a delete leaves a leased item where it blocks the delete
      const where = sql`queue_items.org_id = ${org} and queue_items.id = ${id} and not ${sql.raw(RETAINED_GOAL)}${gone === undefined ? sql`` : sql` and queue_items.state <> 'leased'`}`;
      // the other organisation's runner loses its lease and nobody leases the item until a person has looked: what it already did is unknown
      const stamp = now(), fenced = db.update(queueItems).set({ orgId: owner, state: "queued", leaseOwner: null, leaseTokenSha256: null, leaseExpiresAt: null, leasedAt: null,
        attempts: sql`case when substr(coalesce(dedupe_key, ''), 1, 12) = 'provider-op:' then 1 else attempts end` as unknown as number,
        heldReason: sql`${RETURNED_RUNNING} || ${sql.raw(OLD_LEASE)}` as unknown as string, heldCause: "unknown_act", heldAt: stamp, updatedAt: stamp }).where(sql`${where} and queue_items.state = 'leased'`)
        .returning({ id: queueItems.id, why: queueItems.heldReason }).all();
      if (fenced.length) db.insert(actions).values({ ts: stamp, actor: "service:tenancy", orgId: owner, kind: "queue.hold", target: id, result: "held",
        detail: JSON.stringify({ cause: "unknown_act", reason: fenced[0]!.why }) }).run();
      else db.update(queueItems).set({ orgId: owner }).where(where).run();
    }
    for (const id of d.changes) for (const back of db.update(changes).set({ orgId: owner }).where(and(eq(changes.orgId, org), eq(changes.changeId, id))).returning({ c: changes.changeId }).all()) touched.push(back.c);
    // only the very card that was moved: one the holder has sent since is theirs
    if (d.card !== null) db.update(scorecards).set({ orgId: owner }).where(sql`scorecards.org_id = ${org} and lower(scorecards.repo) = ${d.repo} and scorecards.sent_at = ${d.card}
      and not exists (select 1 from scorecards s where s.repo = scorecards.repo and s.org_id = ${owner})`).run();
    // a record acts once: it stays as history, and a later assignment writes its own
    db.update(actions).set({ result: "returned" }).where(eq(actions.id, row.id)).run();
  }
  return touched;
}
export function restampTenants(db: Db): void {
  const owner = ownerOrg(db);
  const of = (repo: unknown) => sql`coalesce((select min(p.org_id) from project_repos p where lower(p.repo) = lower(${repo}) and p.repo like '%/%'), ${owner})`;
  // History and open work stay with the organisation that made them. Only what has none, or is the owner's, follows an assignment.
  const movable = (org: unknown) => sql`coalesce(${org}, '') in ('', coalesce(${owner}, ''))`;
  const retained = sql`(queue_items.kind = 'goal' or ${sql.raw(RETAINED_GOAL)})`, stamp = now();
  // what was taken goes back first, so a repository moving on to another holder takes only the owner's rows with it
  const touched = owner === null ? [] : [...giveBack(db, owner), ...recordTaken(db, owner, { movable, of, retained })];
  db.update(runs).set({ orgId: of(sql`runs.origin_repo`) }).where(movable(sql`runs.org_id`)).run();
  db.update(changes).set({ orgId: of(sql`changes.repo`) }).where(movable(sql`changes.org_id`)).run();
  const held = db.update(queueItems).set({ state: "queued", leaseTokenSha256: null, leaseExpiresAt: null,
    heldReason: GOAL_REVIEW, heldCause: "unknown_act", heldAt: stamp, updatedAt: stamp })
    .where(sql`state in ('queued','leased') and ${retained}
      and (state = 'leased' or coalesce(held_reason,'') <> ${GOAL_REVIEW})
      and (not exists (select 1 from project_repos p where p.org_id = queue_items.org_id and lower(p.repo) = lower(queue_items.repo))
        or (queue_items.kind = 'goal' and not exists (select 1 from project_repos p where p.org_id = queue_items.org_id
          and lower(p.repo) = lower(queue_items.repo)
          and p.project_id = json_extract(case when json_valid(queue_items.request) then queue_items.request end, '$.local_goal.project')))
        or exists (select 1 from actions g where g.org_id = queue_items.org_id and g.target = queue_items.id
          and g.kind in ('goal.paired_reserved','learning.offline_admission','goal.receiver_scope','goal.worker_claim')
          and not exists (select 1 from project_repos p where p.org_id = queue_items.org_id and lower(p.repo) = lower(queue_items.repo)
            and p.project_id = json_extract(case when json_valid(g.detail) then g.detail end, '$.project'))))`)
    .returning({ id: queueItems.id, orgId: queueItems.orgId }).all();
  for (const row of held) db.insert(actions).values({ ts: stamp, actor: "service:tenancy", orgId: row.orgId,
    kind: "queue.hold", target: row.id, result: "held",
    detail: JSON.stringify({ cause: "unknown_act", reason: GOAL_REVIEW, transition: "project_removed" }) }).run();
  // Open work of an organisation whose repository is no longer there is held, whether it went to nobody or to another organisation.
  // An unknown_act hold is stronger and stays as it is.
  const left = sql`queue_items.repo is not null and not (${movable(sql`queue_items.org_id`)}) and not ${retained}
    and not exists (select 1 from project_repos p where p.org_id = queue_items.org_id and lower(p.repo) = lower(queue_items.repo))`;
  const hold = (where: ReturnType<typeof sql>, reason: string, cause: "access_refused" | "unknown_act", fence: Partial<typeof queueItems.$inferInsert> = {}): void => {
    const rows = db.update(queueItems).set({ heldReason: reason, ...fence, heldCause: cause, heldAt: stamp, updatedAt: stamp }).where(where)
      .returning({ id: queueItems.id, orgId: queueItems.orgId, why: queueItems.heldReason }).all();
    for (const row of rows) db.insert(actions).values({ ts: stamp, actor: "service:tenancy", orgId: row.orgId, kind: "queue.hold", target: row.id, result: "held",
      detail: JSON.stringify({ cause, reason: row.why }) }).run();
  };
  // A running one loses its lease, so its runner's next report is refused and no expiry path can clear the hold. What it already did is unknown.
  // A provider operation spent its one attempt with that lease.
  hold(sql`queue_items.state = 'leased' and ${left}`, REPO_LEFT_RUNNING, "unknown_act", { state: "queued", leaseOwner: null, leaseTokenSha256: null, leaseExpiresAt: null, leasedAt: null,
    heldReason: sql`${REPO_LEFT_RUNNING} || ${sql.raw(OLD_LEASE)}` as unknown as string,
    attempts: sql`case when substr(coalesce(dedupe_key, ''), 1, 12) = 'provider-op:' then 1 else attempts end` as unknown as number });
  hold(sql`queue_items.state = 'queued' and ${left} and coalesce(held_cause, '') <> 'unknown_act' and coalesce(held_reason, '') <> ${REPO_LEFT}`, REPO_LEFT, "access_refused");
  db.update(queueItems).set({ orgId: of(sql`queue_items.repo`) }).where(sql`not ${retained} and ${movable(sql`queue_items.org_id`)}`).run();
  // #1029: a repository's figures. A card the new holder already has is newer for them and stays; the owner's goes before one with no organisation.
  if (owner !== null) for (const from of [owner, ""]) db.update(scorecards).set({ orgId: sql`${of(sql`scorecards.repo`)}` })
    .where(sql`scorecards.org_id = ${from} and not exists (select 1 from scorecards s where s.repo = scorecards.repo and s.org_id = ${of(sql`scorecards.repo`)})`).run();
  if (!touched.length) return;
  // a Change that moved either way adds up its own organisation's runs only, so it is folded again (required here: changes.ts reads this module)
  const { refoldSafely } = require("../server/changes.ts") as typeof import("../server/changes.ts");
  for (const id of new Set(touched)) refoldSafely(db, id);
}
/** The tenant named in a scoped actor's label (user:<id>@<org>, service:<name>@<org>), or null. */
const labelOrg = (label: string): string | null => /^(?:user|service):.+@([a-z0-9][a-z0-9-]{0,39})$/.exec(label)?.[1] ?? null;
/** The knowledge tables and the column that names a row's source or item (migration 0020_knowledge): their tenant is an organisation's id. */
const KNOWLEDGE_TABLES = [["knowledge_sources", "id"], ["knowledge_snapshots", "source_id"], ["knowledge_identities", "source_id"], ["knowledge_items", "id"], ["knowledge_pushes", "source_id"]] as const;
export interface TenantMove { org: string; created: boolean; runs: number; changes: number; actions: number; audit: number; other: number }
/** Gives the owner their tenant and puts every record that has none in one. Runs at every start; after the first it finds nothing to move. A store
 *  of an older Loki keeps every row: only org_id is written. */
export function ensureOwnerTenant(db: Db, owner: string, at?: Date): TenantMove {
  return db.transaction((t) => {
    const tx = t as unknown as Db, had = ownerOrg(tx);
    let org = had;
    if (!org) {
      const taken = new Set(tx.select({ id: orgs.id }).from(orgs).all().map((o) => o.id));
      org = ["main", "owner"].find((id) => !taken.has(id)) ?? `owner-${randomBytes(4).toString("hex")}`;
      tx.insert(orgs).values({ id: org, name: USER_ID.test(owner) ? `${owner} (this Hub)`.slice(0, 120) : "This Hub", createdAt: now(at), owner: 1 }).run();
    }
    if (USER_ID.test(owner)) {
      tx.insert(users).values({ id: owner, email: null, name: null, createdAt: now(at) }).onConflictDoNothing().run();
      tx.insert(memberships).values({ orgId: org, userId: owner, role: "owner", createdAt: now(at) }).onConflictDoNothing().run();
    }
    const none = (table: typeof runs | typeof changes | typeof actions | typeof audit | typeof queueItems | typeof campaigns | typeof askThreads): number =>
      Number(tx.select({ n: sql<number>`count(*)` }).from(table).where(isNull(table.orgId)).get()?.n ?? 0);
    const move: TenantMove = { org, created: !had, runs: none(runs), changes: none(changes), actions: none(actions), audit: none(audit), other: none(queueItems) + none(campaigns) + none(askThreads) };
    if (move.runs + move.changes + move.other > 0) restampTenants(tx);
    if (move.actions > 0) {
      const known = new Set(tx.select({ id: orgs.id }).from(orgs).all().map((o) => o.id));
      for (const { a } of tx.selectDistinct({ a: actions.actor }).from(actions).where(isNull(actions.orgId)).all()) {
        const named = labelOrg(a);
        if (named && known.has(named)) tx.update(actions).set({ orgId: named }).where(and(isNull(actions.orgId), eq(actions.actor, a))).run();
      }
      // an action on one run ("source/run") belongs to that run's tenant
      tx.update(actions).set({ orgId: sql`coalesce((select r.org_id from runs r where r.source_id || '/' || r.run_id = actions.target), ${org})` }).where(isNull(actions.orgId)).run();
    }
    withdrawBeforeBoundary(tx, owner, org, at);
    tx.update(audit).set({ orgId: org }).where(isNull(audit.orgId)).run();
    tx.update(campaigns).set({ orgId: org }).where(isNull(campaigns.orgId)).run();
    tx.update(askThreads).set({ orgId: org }).where(isNull(askThreads.orgId)).run();
    // what was connected on this machine before this Hub had an organisation (loki-ts/src/knowledge/store.ts openKnowledge)
    for (const [table, key] of KNOWLEDGE_TABLES) tx.run(sql`update ${sql.identifier(table)} set tenant = ${org} where tenant = '' and ${sql.identifier(key)} not in (select ${sql.identifier(key)} from ${sql.identifier(table)} where tenant = ${org})`);
    return move;
  });
}
/** What a start says after it moved records, or null when there was nothing to move. */
export function tenantMoveLine(m: TenantMove): string | null {
  if (m.runs + m.changes + m.actions + m.audit + m.other === 0) return null;
  const part = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
  return `organisations are on: ${part(m.runs, "run")}, ${part(m.changes, "change")}, ${part(m.actions, "action")}, ${part(m.audit, "audit row")} and ${part(m.other, "other record")} now belong to an organisation; those of no other are in yours, "${m.org}". Nothing was removed`;
}

/** B3: puts repositories into a team. Each must already be one of the organisation's repositories (project_repos); a repository may be in
 *  several teams. All or nothing: one transaction, so a refused repository adds none of the list. */
export function addTeamRepos(db: Db, o: { orgId: string; teamId: string; repos: string[] }): void {
  if (!db.select().from(teams).where(and(eq(teams.orgId, o.orgId), eq(teams.id, o.teamId))).get()) fail(`no team ${o.orgId}/${o.teamId}`);
  const mine = new Set(orgRepos(db, o.orgId));
  for (const r of o.repos) if (!mine.has(r.toLowerCase())) fail(`repository ${r} is not a repository of ${o.orgId} (add it first: loki control tenancy org repos ${o.orgId} --add ${r})`);
  db.transaction((tx) => { for (const r of o.repos) tx.insert(teamRepos).values({ orgId: o.orgId, teamId: o.teamId, repo: r.toLowerCase() }).onConflictDoNothing().run(); });
}
/** B3: the repositories (owner/repo, lower case) whose runs are a team's. */
export function teamRepoList(db: Db, orgId: string, teamId: string): string[] {
  return db.select({ r: teamRepos.repo }).from(teamRepos).where(and(eq(teamRepos.orgId, orgId), eq(teamRepos.teamId, teamId))).all().map((x) => x.r).sort();
}

export interface CreatedToken { id: string; name: string; org_id: string; user_id: string | null; role: Role; scopes: Scope[]; expires_at: string | null; token: string }
/** Creates a token and returns its text once. User token: o.userId (must be a member; scopes capped by the member's role). Service token:
 *  o.role and no user. Scopes default to everything the role allows; asking for more than the role allows is refused, never silently cut. */
export function createToken(db: Db, o: { orgId: string; name: string; userId?: string; role?: string; scopes?: string[]; expiresDays?: number; /** instead of days: a sign-in's session */ expiresMs?: number; at?: Date }): CreatedToken {
  needOrg(db, o.orgId);
  if (!SLUG.test(o.name)) fail(`token name '${o.name}' must be a lowercase slug`);
  let role: Role;
  if (o.userId) {
    if (o.role) fail("a user token takes its role from the membership; give --user or --role, not both");
    const m = db.select().from(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, o.userId))).get();
    if (!m || !isRole(m.role)) fail(`user ${o.userId} is not a member of ${o.orgId}`);
    role = m!.role as Role;
  } else {
    if (!isRole(o.role)) fail(`a service token needs --role (${ROLES.join(", ")}) or a --user`);
    role = o.role as Role;
  }
  const allowed = ROLE_SCOPES[role];
  const scopes = o.scopes && o.scopes.length ? [...new Set(o.scopes)] : [...allowed];
  for (const s of scopes) {
    if (!isScope(s)) fail(`unknown scope '${s}' (known: ${SCOPES.join(", ")})`);
    if (!allowed.includes(s as Scope)) fail(`scope ${s} is more than the ${role} role allows (${allowed.join(", ")})`);
  }
  if (o.expiresDays !== undefined && !(Number.isInteger(o.expiresDays) && o.expiresDays > 0 && o.expiresDays <= 3650)) fail("--expires must be a whole number of days from 1 to 3650");
  if (db.select().from(apiTokens).where(and(eq(apiTokens.orgId, o.orgId), eq(apiTokens.name, o.name))).get()) fail(`a token named ${o.name} already exists in ${o.orgId}`);
  const at = o.at ?? new Date();
  const id = randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url");
  const life = o.expiresMs ?? (o.expiresDays ? o.expiresDays * 86_400_000 : 0), expires = life ? new Date(at.getTime() + life).toISOString() : null;
  db.insert(apiTokens).values({ id, name: o.name, orgId: o.orgId, userId: o.userId ?? null, role: o.userId ? null : role, scopes: JSON.stringify(scopes),
    secretSha256: sha256hex(secret), createdAt: now(at), expiresAt: expires, revokedAt: null, lastUsedAt: null }).run();
  return { id, name: o.name, org_id: o.orgId, user_id: o.userId ?? null, role, scopes: scopes as Scope[], expires_at: expires, token: `${TOKEN_PREFIX}${id}_${secret}` };
}

/** Token rows for display: never the hash, never the secret. */
export function listTokens(db: Db, o: { orgId?: string; all?: boolean } = {}) {
  const rows = db.select().from(apiTokens).where(and(o.orgId ? eq(apiTokens.orgId, o.orgId) : undefined, o.all ? undefined : isNull(apiTokens.revokedAt))).orderBy(apiTokens.orgId, apiTokens.name).all();
  return rows.map((r) => ({ id: r.id, name: r.name, org_id: r.orgId, user_id: r.userId, role: r.role, scopes: storedScopes(r.scopes) ?? [], created_at: r.createdAt, expires_at: r.expiresAt, revoked_at: r.revokedAt, last_used_at: r.lastUsedAt }));
}

/** Private, domain-separated key of one enrolled service's latest queue poll. */
export const regionalPollKey = (org: string, id: string) => sha256hex(JSON.stringify(["loki.regional-poll/1", org, id]));

/** Revokes by id, or by name (with orgId when the name exists in more than one organisation). Returns the revoked id. */
export function revokeToken(db: Db, o: { ref: string; orgId?: string; at?: Date }): string {
  const byId = db.select().from(apiTokens).where(and(eq(apiTokens.id, o.ref), o.orgId ? eq(apiTokens.orgId, o.orgId) : undefined)).all();
  const rows = byId.length ? byId : db.select().from(apiTokens).where(and(eq(apiTokens.name, o.ref), o.orgId ? eq(apiTokens.orgId, o.orgId) : undefined)).all();
  if (rows.length === 0) fail(`no token ${o.ref}${o.orgId ? ` in ${o.orgId}` : ""}`);
  if (rows.length > 1) fail(`${rows.length} tokens are named ${o.ref}; add --org`);
  const t = rows[0]!;
  const revoke = () => {
    if (!t.revokedAt) db.update(apiTokens).set({ revokedAt: now(o.at) }).where(and(eq(apiTokens.id, t.id), isNull(apiTokens.revokedAt))).run();
  };
  if (t.role !== "worker" || t.userId !== null) revoke();
  else db.$client.transaction(() => {
    revoke();
    // Serialize with lease polling. An unavailable cache must never veto the
    // revocation, including on PostgreSQL where a failed query needs rollback.
    try {
      db.$client.transaction(() => db.$client.query("delete from queue_operation_keys where digest=?")
        .run(regionalPollKey(t.orgId, t.id)))();
    } catch { /* Readers independently require an active credential. */ }
  }).immediate();
  return t.id;
}

export interface ScopedActor { kind: "user" | "service"; label: string; orgId: string; tokenId: string; userId: string | null; role: Role; scopes: Scope[]; item?: string;
  /** #1028: the repositories (owner/repo, lower case) this person is held to; null: every one of the organisation */ repos: string[] | null;
  /** their role in the company the organisation is in */ company: CompanyPlace | null }

/** RUN TOKEN (#792): what a queue worker hands the run it starts, in place of its own Hub token: lkr_<item id>.<expiry, epoch seconds>.<mac>, where mac is
 *  HMAC-SHA256 over "lkr1|<item>|<expiry>" keyed by the sha256 of the owner token, so the server needs only that hash, never the raw token, and no row is
 *  stored. It holds the one scope runs:ingest. Limits: the guard checks routes; ingest (server/ingest.ts strayRun) refuses a run of
 *  another organisation than the item's, but not another run of the same one; and it ends when its item is no longer leased (auth.ts apiGuard) or when it expires. */
export const RUN_TOKEN_PREFIX = "lkr_";
const RUN_TOKEN_RE = /^lkr_([A-Za-z0-9-]{1,64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;
const runMac = (ownerSha256: string, item: string, exp: string): Buffer => createHmac("sha256", ownerSha256).update(`lkr1|${item}|${exp}`).digest();
/** The run token for one item, valid until expiresAt; null when there is no owner token or the item id is not one the token can carry. */
export function mintRunToken(ownerToken: string | undefined, item: string, expiresAt: Date): string | null {
  if (!ownerToken || !/^[A-Za-z0-9-]{1,64}$/.test(item)) return null;
  const exp = String(Math.floor(expiresAt.getTime() / 1000)); if (!/^\d{10}$/.test(exp)) return null;
  return `${RUN_TOKEN_PREFIX}${item}.${exp}.${runMac(sha256hex(ownerToken), item, exp).toString("base64url")}`;
}
/** The item id a presented run token stands for, or null (malformed, expired, or not made with this owner token's hash). The expiry is checked
 *  before the mac; the mac is compared with timingSafeEqual on two 32-byte buffers. The caller answers every null with the same 401. */
export function runTokenItem(ownerSha256: string | undefined, presented: string, at: Date = new Date()): string | null {
  const m = RUN_TOKEN_RE.exec(presented);
  if (!m || !ownerSha256) return null;
  if (!(Number(m[2]) * 1000 > at.getTime())) return null;
  const got = Buffer.from(m[3]!, "base64url"), want = runMac(ownerSha256, m[1]!, m[2]!);
  return got.length === want.length && timingSafeEqual(got, want) ? m[1]! : null;
}
/** The owner token's hash, the key a run token is checked with. */
export const ownerTokenSha256 = (ownerToken: string | undefined): string | undefined => (ownerToken ? sha256hex(ownerToken) : undefined);
/** The actor a presented token stands for, or null (malformed, unknown, revoked, expired, or a user token whose membership is gone). The secret is
 *  compared only through digestEqual (constant time); an unknown id still pays for one comparison. Never logs; the caller answers 401 with no reason. */
export function resolveToken(db: Db, presented: string, at: Date = new Date(), equal: (a: string, b: string) => boolean = digestEqual, trackUse = true): ScopedActor | null {
  const m = TOKEN_RE.exec(presented);
  const row = m ? db.select().from(apiTokens).where(eq(apiTokens.id, m[1]!)).get() : undefined;
  const ok = equal(sha256hex(m?.[2] ?? ""), row?.secretSha256 ?? "0".repeat(64));
  if (!m || !row || !ok) return null;
  if (row.revokedAt) return null;
  if (tokenExpired(row.expiresAt, at.getTime())) return null;
  let role: string | null = row.role;
  if (row.userId) role = db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.orgId, row.orgId), eq(memberships.userId, row.userId))).get()?.role ?? null;
  if (!isRole(role)) return null;
  const allowed = ROLE_SCOPES[role];
  const stored = storedScopes(row.scopes); if (!stored) return null;
  const scopes = stored.filter((s): s is Scope => isScope(s) && allowed.includes(s));
  // last_used_at at most once a minute, so a busy token does not write on every request
  if (trackUse && (!row.lastUsedAt || at.getTime() - Date.parse(row.lastUsedAt) > 60_000)) { try { db.update(apiTokens).set({ lastUsedAt: at.toISOString() }).where(eq(apiTokens.id, row.id)).run(); } catch { /* best effort */ } }
  return { ...standingNow(db, row.orgId, row.userId), kind: row.userId ? "user" : "service", label: row.userId ? `user:${row.userId}@${row.orgId}` : `service:${row.name}@${row.orgId}`, orgId: row.orgId, tokenId: row.id, userId: row.userId, role, scopes };
}

/** Where a person stands in the organisation and its company right now. A person held to repositories has no company role while they are. */
export function standingNow(db: Db, orgId: string, userId: string | null): { repos: string[] | null; company: CompanyPlace | null } {
  const held = userId === null ? null : heldTo(db, orgId, userId);
  return { repos: held?.repos ?? null, company: userId === null || held !== null ? null : companyPlace(db, orgId, userId) };
}
/** May work still be started for a person who set a rule, a take or a switch? The Hub's owner always may; a caller that binds the owner to an organisation asks that itself. */
export function startRight(db: Db, org: string, person: string, repos: readonly string[], roleMay: (role: Role) => boolean = (role) => ROLE_SCOPES[role].includes("work:start")): "ok" | "gone" | "no_right" {
  if (person === "owner") return "ok";
  const role = db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.orgId, org), eq(memberships.userId, person))).get()?.role;
  if (!role) return "gone";
  if (!isRole(role) || !roleMay(role)) return "no_right";
  const held = standingNow(db, org, person).repos;
  return held === null || repos.every((r) => held.includes(r.toLowerCase())) ? "ok" : "no_right";
}
/** What a token may read right now, for a request that outlives its check; null once it may read no run. */
export function viewNow(db: Db, tokenId: string, at: Date = new Date()): View | null {
  if (!tokenScopesNow(db, tokenId, at)?.includes("runs:read")) return null;
  const row = db.select({ org: apiTokens.orgId, user: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.id, tokenId)).get()!;
  return { orgs: [row.org], repos: standingNow(db, row.org, row.user).repos };
}

/** A token's scopes right now (revoked, expired or a user token whose membership is gone: null). For a request that outlives its check, such as
 *  an open stream, which re-asks on every tick. Never compares a secret: the token id is not one. */
export function tokenScopesNow(db: Db, tokenId: string, at: Date = new Date()): Scope[] | null {
  const row = db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)).get();
  if (!row || row.revokedAt) return null;
  if (tokenExpired(row.expiresAt, at.getTime())) return null;
  const role = row.userId ? db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.orgId, row.orgId), eq(memberships.userId, row.userId))).get()?.role ?? null : row.role;
  if (!isRole(role)) return null;
  const stored = storedScopes(row.scopes); if (!stored) return null;
  return stored.filter((s): s is Scope => isScope(s) && ROLE_SCOPES[role].includes(s));
}

/** Organisations and projects from the store, in the workspace.json shape, or null when the store holds none beside the owner's. The owner's tenant is
 *  listed only once it has projects of its own; without them it just holds what no other organisation does. */
export function storeWorkspaceOrgs(db: Db): { id: string; name: string; projects: { id: string; name: string; repos: string[] }[] }[] | null {
  const all = db.select().from(orgs).orderBy(orgs.id).all();
  if (!all.some((o) => o.owner === 0)) return null;
  const ps = db.select().from(projects).orderBy(projects.orgId, projects.id).all(), os = all.filter((o) => o.owner === 0 || ps.some((p) => p.orgId === o.id)), rs = db.select().from(projectRepos).orderBy(projectRepos.repo).all();
  return os.map((o) => ({ id: o.id, name: o.name, projects: ps.filter((p) => p.orgId === o.id).map((p) => ({ id: p.id, name: p.name, repos: rs.filter((r) => r.orgId === o.id && r.projectId === p.id).map((r) => r.repo) })) }));
}
/** The organisation whose projects hold this owner/repo (case-insensitive), or null. */
export function repoOrgOf(db: Db, repo: string): string | null {
  const r = repo.toLowerCase();
  return db.select({ o: projectRepos.orgId, r: projectRepos.repo }).from(projectRepos).all().find((x) => x.r.toLowerCase() === r)?.o ?? null;
}
/** owner/repo entries a UI save would give to two organisations, as "org:repo", sorted: listed by another organisation in the same save, or
 *  held in the store by an organisation the save does not include. (Moving one from an included organisation drops it there: repoAccessLost.) */
export function repoConflicts(db: Db, list: { id: string; projects: { repos: string[] }[] }[]): string[] {
  const full = (o: { projects: { repos: string[] }[] }) => new Set(o.projects.flatMap((p) => p.repos).filter((x) => REPO.test(x)).map((x) => x.toLowerCase()));
  const sets = list.map((o) => ({ id: o.id, repos: full(o) })), ids = new Set(list.map((o) => o.id)), out: string[] = [];
  for (const o of sets) for (const r of o.repos) {
    const stored = repoOrgOf(db, r);
    if (sets.some((x) => x.id !== o.id && x.repos.has(r)) || (stored && stored !== o.id && !ids.has(stored))) out.push(`${o.id}:${r}`);
  }
  return out.sort();
}
/** The owner/repo entries (access-granting) the store holds for the organisations in a UI save that the save no longer lists, sorted. A save
 *  that would drop one is refused by the caller: repository access is removed with the CLI, never as a side effect of regrouping in the UI. */
export function repoAccessLost(db: Db, list: { id: string; projects: { repos: string[] }[] }[]): string[] {
  const lost: string[] = [];
  for (const o of list) {
    const keep = new Set(o.projects.flatMap((p) => p.repos.map((r) => r.toLowerCase())));
    for (const r of orgRepos(db, o.id)) if (!keep.has(r)) lost.push(`${o.id}:${r}`);
  }
  return lost.sort();
}
/** Saves the UI's workspace into the store: each organisation named is created or renamed and its projects replaced. An organisation the UI no
 *  longer lists is kept (it may hold members and tokens); remove it with the CLI. */
export function saveWorkspaceOrgs(db: Db, list: { id: string; name: string; projects: { id: string; name: string; repos: string[] }[] }[], at?: Date): void {
  db.transaction((tx) => {
    const store = tx as unknown as Db;
    const affected = new Set(list.flatMap(o => [...orgRepos(store, o.id), ...o.projects.flatMap(p => p.repos.map(r => r.toLowerCase()))]));
    const before = repoScopeSnapshot(store, affected);
    for (const o of list) {
      tx.insert(orgs).values({ id: o.id, name: o.name, createdAt: now(at) }).onConflictDoUpdate({ target: orgs.id, set: { name: o.name } }).run();
      tx.delete(projectRepos).where(eq(projectRepos.orgId, o.id)).run();
      tx.delete(projects).where(eq(projects.orgId, o.id)).run();
      for (const p of o.projects) {
        tx.insert(projects).values({ orgId: o.id, id: p.id, name: p.name, createdAt: now(at) }).run();
        for (const r of new Set(p.repos)) tx.insert(projectRepos).values({ orgId: o.id, projectId: p.id, repo: r }).run();
      }
    }
    recordRepoScopeChanges(store, affected, before, ownerOrg(store));
    restampTenants(store);
  });
}

// ---- What stays after somebody or something is disconnected ----
const counted = (db: Db, q: ReturnType<typeof sql>): number => Number((db.all(q) as { n: number }[])[0]?.n ?? 0);
const lines = (found: readonly (readonly [number, string])[], always: string): string[] => [...found.filter(([n]) => n > 0).map(([n, say]) => `${n} ${say}`), always];
/** Said when a member is removed, so "removed" is never read as "everything of theirs is gone". */
export function leftByPerson(db: Db, org: string, user: string, held: readonly string[]): string[] {
  const label = `user:${user}@${org}`, by = (col: string) => sql`${sql.identifier(col)} in (${user}, ${label})`;
  return lines([
    [held.length, `open item(s) could not be cancelled and are held for a person: ${held.join(", ")}.`],
    [counted(db, sql`select count(*) as n from grants where org_id = ${org} and taken_back_at is null and julianday(until) > julianday('now') and ${by("given_by")}`), "allowance(s) they gave are still listed: take them back."],
    [counted(db, sql`select count(*) as n from standing_rules where org_id = ${org} and removed_at is null and ${by("by")}`), "standing rule(s) they set stay."],
    [counted(db, sql`select count(*) as n from lines where org_id = ${org} and off = 0 and ${by("approved_by")}`), "scheduled job(s) they turned on stay on: turn them off or have somebody else approve them."],
    [counted(db, sql`select count(*) as n from signal_sources where org_id = ${org} and removed_at is null and ${by("by")}`), "signal source(s) they connected stay connected."],
    [counted(db, sql`select count(*) as n from a2a_callers where org_id = ${org} and removed_at is null and ${by("by")}`), "outside service(s) they allowed to start work stay allowed."],
  ], "Their tokens, sessions, devices and chat link are gone. Their accounts at the identity provider and the code host, and any copy on their own machine, are not Loki's to remove.");
}
/** Said when repositories leave an organisation. */
export function leftByRepos(db: Db, org: string, repos: readonly string[]): string[] {
  const names = sql.join(repos.map((r) => sql`${r.toLowerCase()}`), sql`, `);
  // The owner organisation holds what no organisation claims, so taking a repository out of its list stops none of its work.
  const own = ownerOrg(db) === org;
  const items = counted(db, sql`select count(*) as n from queue_items where org_id = ${org} and lower(repo) in (${names})
    and ${own ? sql`state in ('queued','leased') and held_reason is null` : sql`state = 'queued' and held_reason is not null`}`);
  // Elsewhere, what an assignment took from the owner's organisation is back with it (giveBack), and a queued item there can be leased again.
  const back = (held: boolean): number => own ? 0 : counted(db, sql`select count(*) as n from queue_items where org_id = ${ownerOrg(db)} and lower(repo) in (${names})
    and state in ('queued','leased') and ${held ? sql`held_reason is not null` : sql`held_reason is null`}`);
  return lines([
    [back(false), "open item(s) for them are under the Hub owner's organisation, not held, so a runner can still take or finish them: cancel any that should not run."],
    [back(true), "held item(s) for them are under the Hub owner's organisation and wait for a person."],
    [items, own ? "open item(s) for them stay with this organisation and still run: cancel them in the Hub."
      : "open item(s) for them are held. A runner that had one stops its run at its next check-in with this Hub; what it already sent to the code host or elsewhere stays."],
    [counted(db, sql`select count(*) as n from knowledge_sources where tenant = ${org} and lower(location) in (${names})`), "knowledge source(s) still hold what was read from them: loki knowledge remove."],
    [counted(db, sql`select count(*) as n from lines where org_id = ${org} and off = 0 and lower(repo) in (${names})`),
      own ? "scheduled job(s) for them stay with this organisation and still start work: turn them off." : "scheduled job(s) for them stay listed and start nothing."],
    [counted(db, sql`select count(*) as n from signal_sources where org_id = ${org} and removed_at is null and lower(repo) in (${names})`), "signal source(s) for them stay connected."],
  ], `${own ? "Their past runs, changes and figures stay with this organisation."
    : "The runs, changes and figures this organisation made for them stay with it. What came over from the Hub owner's organisation when they were assigned goes back to it."} At the code host the check workflow, webhooks, branch rules and open pull requests stay; checkouts, run records and kept keys stay on the machines that have them.`);
}

// ---- Deleting an organisation ----
// Every table of the store is one of three kinds, read from the store itself: it names the organisation (org_id or tenant), it belongs to a row that does
// (BELONGS), or it is the Hub's (HUBS). A table that is none of these stops the delete, so a new one is never left behind unnoticed.
const OF_RUN = (t: string): string => `exists (select 1 from runs r where r.org_id = ? and r.source_id = ${t}.source_id and r.run_id = ${t}.run_id)`;
const OF_STORE_RUN = "run in (select run from store_leases where org_id = ? union select run_id from runs where org_id = ?)";
const OF_REPOS = "lower(repo) in (select lower(repo) from project_repos where org_id = ?)";
const OF_THREADS = "thread_id in (select id from ask_threads where org_id = ?)";
/** In the order they are deleted: each is read through rows that are still there. */
const BELONGS: Readonly<Record<string, string>> = {
  ask_events: `message_id in (select id from ask_messages where ${OF_THREADS})`,
  ask_messages: OF_THREADS,
  campaign_items: "campaign_id in (select id from campaigns where org_id = ?)",
  events: "exists (select 1 from runs r where r.org_id = ? and r.source_id = events.source_id and (r.run_id = events.run_id or 'merge-queue-' || r.run_id = events.run_id))",
  run_decisions: OF_RUN("run_decisions"), run_lines: OF_RUN("run_lines"), run_ready: OF_RUN("run_ready"), work_acks: OF_RUN("work_acks"), work_runs: OF_RUN("work_runs"),
  store_events: OF_STORE_RUN, store_inbox: OF_STORE_RUN, store_late: OF_STORE_RUN, store_timers: OF_STORE_RUN,
  tool_rules: "server_id in (select id from tool_servers where org_id = ?)",
  tool_status_reads: "server_id in (select id from tool_servers where org_id = ?)",
  pr_state: `pr_url in (select pr_url from pr_outcomes where ${OF_REPOS})`,
  pr_outcomes: OF_REPOS,
  users: `id <> 'owner' and id in (select user_id from memberships where org_id = ? union select user_id from identities where org_id = ?)
    and not exists (select 1 from memberships m where m.user_id = users.id and m.org_id <> ?) and not exists (select 1 from identities i where i.user_id = users.id and i.org_id <> ?)`,
  company_members: `company_id in (select company_id from orgs where id = ?) and user_id in (select user_id from memberships where org_id = ?)
    and not exists (select 1 from memberships m join orgs o on o.id = m.org_id where m.user_id = company_members.user_id and o.company_id = company_members.company_id and o.id <> ?)`,
};
/** The Hub's own: they name no organisation and stay. queue_operation_keys keeps its keys, so no request is ever sent a second time; its values are
 *  cleared by receiptsOf. */
const HUBS = new Set(["__drizzle_migrations", "companies", "connections", "hub_browsers", "local_repos", "machine_repos", "montrics_checks", "orgs", "queue_operation_keys", "sources", "work_meta"]);
/** How each table of the store is read for one organisation, for the delete and for what a copy of one organisation leaves behind. */
function orgScope(client: Db["$client"], org: string) {
  const all = tableNames(client), column = new Map<string, string>();
  for (const t of all) {
    const c = ["org_id", "tenant"].find((x) => hasColumn(client, t, x));
    if (c) column.set(t, c);
  }
  const unknown = all.filter((t) => !column.has(t) && !(t in BELONGS) && !HUBS.has(t));
  const where = new Map<string, string>([...Object.entries(BELONGS).filter(([t]) => all.includes(t)), ...[...column].map(([t, c]) => [t, `${c} = ?`] as [string, string]), ["orgs", "id = ?"]]);
  const args = (sqlText: string): string[] => Array<string>(sqlText.split("?").length - 1).fill(org);
  const count = (t: string, w: string): number => Number((client.query(`select count(*) as n from "${t}" where ${w}`).get(...args(w)) as { n: number }).n);
  return { all, unknown, where, args, count };
}
/** The rows the store holds for one organisation, table by table. Reads only. A table this cannot attribute has rows null. */
export function orgRowCounts(client: Db["$client"], org: string): { table: string; rows: number | null }[] {
  const { all, where, count } = orgScope(client, org);
  return all.filter((t) => !HUBS.has(t) || t === "orgs").map((t) => ({ table: t, rows: where.has(t) ? count(t, where.get(t)!) : null }));
}
/** Work that is running, or an act outside the Hub whose result nobody confirmed. */
const UNSETTLED: readonly (readonly [string, string, string])[] = [
  ["queue_items", "state = 'leased'", "work item(s) leased to a worker"],
  ["queue_items", "state = 'queued' and finished_at is null and held_cause = 'unknown_act'", "work item(s) whose outside effect is unconfirmed"],
  ["store_leases", "holder is not null and julianday(expires_at) > julianday('now')", "run(s) a worker holds now"],
  ["events_sent", "state = 'pending'", "event(s) being sent"],
  ["looks", "state = 'running'", "look(s) running"],
  ["org_scans", "state = 'running'", "scan(s) running"],
  ["proof_asks", "state = 'running'", "proof(s) running"],
  ["previews", "state in ('starting', 'up')", "preview(s) running"],
  ["estate_starts", "state = 'claimed'", "start(s) by a standing rule not confirmed"],
];
const tableNames = (client: Db["$client"]): string[] => (client.query(client instanceof Database
  ? "select name from sqlite_master where type = 'table' and name not like 'sqlite!_%' escape '!'"
  : "select table_name as name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'").all() as { name: string }[])
  // the search index of the facts follows knowledge_items by itself
  .map((r) => r.name).filter((t) => !t.startsWith("knowledge_fts")).sort();

/** The saved request values (queue_operation_keys) of an organisation. No column says whose one is: it is this organisation's when its key is one that
 *  its actions or tokens record, or it names one of its items, repositories, digests or its id. untied: values that say this of no organisation. shared: values another organisation can claim
 *  too (a repository that moved, for example): they stay, because clearing them would break that one's records. Read before the rows are deleted. */
function receiptsOf(db: Db, org: string): { mine: string[]; untied: number; shared: number } {
  const client = db.$client;
  let rows = client.query("select digest, start_receipt as value from queue_operation_keys where start_receipt is not null").all() as { digest: string; value: string }[];
  // a runner's poll is numbers and a hash, never content; it is cleared with its token and counts as nobody's content
  const loose = new Set(rows.filter((r) => !r.value.startsWith("[")).map((r) => r.digest)), mine: string[] = [], others = new Set<string>();
  const column = (q: string, id: string): string[] => (client.query(q).all(id) as { v: string | null }[]).flatMap((x) => (x.v ? [x.v] : []));
  for (const { id } of db.select({ id: orgs.id }).from(orgs).all()) {
    const details = new Set(column("select detail as v from actions where org_id = ?", id));
    const digests = new Set([...column("select result as v from actions where org_id = ?", id).filter((v) => /^[0-9a-f]{64}$/.test(v)),
      ...column("select id as v from api_tokens where org_id = ?", id).map((t) => regionalPollKey(id, t))]);
    const items = new Set([...column("select id as v from queue_items where org_id = ?", id), ...column("select target as v from actions where org_id = ?", id).filter((v) => v.startsWith("q-"))]);
    const repos = [...new Set([...orgRepos(db, id), ...["select origin_repo as v from runs", "select repo as v from queue_items", "select repo as v from changes"]
      .flatMap((q) => column(`${q} where org_id = ?`, id)).map((v) => v.toLowerCase())])];
    const says = (r: { digest: string; value: string }): boolean => digests.has(r.digest) || details.has(r.value) || details.has(sha256hex(r.value))
      || (r.value.match(/[0-9a-f]{64}|q-[0-9a-f-]{36}/g) ?? []).some((x) => digests.has(x) || items.has(x))
      || r.value.includes(`"org":"${id}"`) || repos.some((repo) => r.value.toLowerCase().includes(`"${repo}"`));
    for (const r of rows.filter(says)) { loose.delete(r.digest); if (id === org) mine.push(r.digest); else others.add(r.digest); }
  }
  const only = mine.filter((d) => !others.has(d));
  return { mine: only, untied: loose.size, shared: mine.length - only.length };
}

export interface OrgDeletion { org: string; tables: { table: string; rows: number | null }[]; receipts: { cleared: number; untied: number; shared: number }; blocked: string[]; deleted: boolean; unrecorded: string | null; folders: { removed: number; left: string[] } }
/** Counts what deleting an organisation removes (rows null: the Hub's own, kept), and removes it when confirm is its id, all in one transaction. */
export function deleteOrg(db: Db, o: { org: string; confirm?: string; by: string; at?: Date; env?: NodeJS.ProcessEnv }): OrgDeletion {
  const env = o.env ?? process.env, client = db.$client;
  if (agentSeated(env) || env.LOKI_E10_STAGE) fail("a person does this; an agent's session cannot");
  if (o.confirm !== undefined && o.confirm !== o.org) fail(`--confirm must be the organisation's id, ${o.org}: nothing was deleted`);
  // the store's folder, as prune resolves it; a shared database keeps what runners sent under this machine's home
  const file = client instanceof Database ? client.filename : "", home = file && file !== ":memory:" ? dirname(resolve(file)) : join(env.HOME || homedir(), ".loki", "control");
  let sent: { source_id: string; run_id: string }[] = [];
  // a dry run returns the owner's history too, so it counts what would really go, and then rolls all of it back
  let dry: OrgDeletion | null = null;
  const rollback = new Error("dry run");
  const work = client.transaction((): OrgDeletion => {
    const row = db.select().from(orgs).where(eq(orgs.id, o.org)).get() ?? fail(`no organisation ${o.org}`);
    if (row.owner === 1) fail(`${o.org} is this Hub's own organisation and cannot be deleted`);
    const owner = ownerOrg(db);
    const returning = <T>(f: () => T): T => {
      try { return f(); } catch (err) { return fail(`the history that moved to ${o.org} could not be returned to its owner (${err instanceof Error ? err.message : String(err)}): nothing was deleted`); }
    };
    // what an assignment moved here is the owner's: it goes back before anything is counted or deleted
    const touched = owner === null ? [] : returning(() => {
      const lost = db.select({ id: actions.id }).from(actions).where(and(eq(actions.kind, HISTORY_MOVED), eq(actions.result, "unreadable"), eq(actions.target, o.org))).get();
      if (lost) throw new Error(`record ${lost.id} of what moved there cannot be read; see it with loki control tenancy org history ${o.org}`);
      return giveBack(db, owner, o.org);
    });
    const { all, unknown, where, args, count } = orgScope(client, o.org);
    if (unknown.length) fail(`this command does not know how to delete from ${unknown.join(", ")}: nothing was deleted`);
    const tables = all.map((t) => ({ table: t, rows: where.has(t) ? count(t, where.get(t)!) : null }));
    const blocked = UNSETTLED.flatMap(([t, w, what]) => { const n = count(t, `org_id = ? and ${w}`); return n ? [`${n} ${what}`] : []; });
    const saved = receiptsOf(db, o.org), receipts = { cleared: saved.mine.length, untied: saved.untied, shared: saved.shared };
    const folders = { removed: 0, left: [] as string[] };
    // what an assignment moved before this Hub kept a record of it cannot be told from the organisation's own: said, never guessed
    const since = db.select({ ts: actions.ts }).from(actions).where(eq(actions.kind, HISTORY_MOVED)).orderBy(actions.id).limit(1).get()?.ts ?? null;
    // two whole statements: each is read by the Postgres check (tests/min/fixtures/control-store.ts), and a run with no readable time counts as older
    const older = Number(((since === null ? client.query("select count(*) as n from runs where org_id = ?").get(o.org)
      : client.query("select count(*) as n from runs where org_id = ? and coalesce(julianday(coalesce(started_at, last_event_at)) < julianday(?), true)").get(o.org, since)) as { n: number }).n);
    const before = older === 0 ? null : since === null
      ? `Loki has no record of what any assignment moved, so it cannot tell which of its ${older} run(s) came from this Hub's owner. Deleting the organisation deletes them.`
      : `${older} of its run(s) are older than the first record of what an assignment moved. Loki cannot tell whether they came from this Hub's owner, and deleting the organisation deletes them.`;
    const unrecorded = [before, leftTakenLine(db, o.org)].filter(Boolean).join("\n") || null;
    if (o.confirm === undefined) { dry = { org: o.org, tables, receipts, blocked, deleted: false, folders, unrecorded }; throw rollback; }
    if (blocked.length) fail(`${o.org} has ${blocked.join(", ")}: settle that first. Nothing was deleted`);
    // the replay fences stay; what they say about this organisation's work goes
    for (const digest of saved.mine) client.query("update queue_operation_keys set start_receipt = null where digest = ?").run(digest);
    // what its runners sent is found by these pairs only, so they are read before the run rows go
    sent = client.query("select source_id, run_id from runs where org_id = ?").all(o.org) as typeof sent;
    for (const [t, w] of where) client.query(`delete from "${t}" where ${w}`).run(...args(w));
    db.insert(actions).values({ orgId: ownerOrg(db), ts: now(o.at), actor: o.by, kind: "tenancy.org.deleted", target: o.org, result: "ok",
      detail: JSON.stringify({ ...Object.fromEntries(tables.filter((x) => x.rows).map((x) => [x.table, x.rows])), saved_values_cleared: receipts.cleared, saved_values_untied: receipts.untied, saved_values_shared: receipts.shared }) }).run();
    // only now do the returned Changes have the owner's runs alone to add up; a failure here undoes the whole delete
    const { rebuildChange } = require("../server/changes.ts") as typeof import("../server/changes.ts");
    returning(() => { for (const id of new Set(touched)) rebuildChange(db, id); });
    return { org: o.org, tables, receipts, blocked, deleted: true, folders, unrecorded };
  });
  let done: OrgDeletion;
  try { done = work.immediate(); } catch (err) {
    if (err === rollback) return dry!;
    throw err;
  }
  // after the commit, as prune does: only the folder of each pair, and only where it really is inside the store
  for (const k of sent) {
    const at = join(home, "seen", k.source_id, k.run_id);
    try {
      if (!existsSync(at)) continue;
      if (realpathSync(dirname(at)) !== join(realpathSync(home), "seen", k.source_id)) throw new Error("it is not inside the store folder");
      dropSeen(home, [k]);
      if (existsSync(at)) throw new Error("its name is not one the Hub writes");
      done.folders.removed++;
    } catch (e) {
      done.folders.left.push(`${at} (${(e as Error).message.split("\n")[0]})`);
    }
  }
  return done;
}
const AFTER_DELETE = `Not removed by this command: run folders, records and logs on the machines that did the work (reading them again brings those runs back, into your own
organisation); the knowledge index files beside the store; kept keys; copies and backups of the store; database server logs and dumps; what was already
sent to an audit sink, a code host or a model provider. People who belong to another organisation stay.`;

// ---- `loki control tenancy ...` (and `loki enterprise ...`) ----
export const TENANCY_USAGE = `Usage: loki control tenancy <command> [--db PATH]   (off when LOKI_TENANCY=0)

  org create <id> [--name NAME]                 Create an organisation
  org region <org> [REGION|none]                Pin where the organisation's records and work may be. A Hub says where it is with
                                                LOKI_HUB_REGION; one that is elsewhere, or does not say, refuses new run records and queued
                                                work and starts none of it. What it already stores stays. Upgrade every Hub first.
                                                With no region: what is set
  org list                                      List organisations
  org repos <org> --add OWNER/REPO[,..] [--project ID]
                                                Put repositories in a project (default: default); runs of these
                                                repositories belong to the organisation (owner/repo only)
  org repos <org> --remove OWNER/REPO[,..]      Take repositories out of every project of the organisation
  org delete <org> [--confirm <org>]            Without --confirm: every table with the rows that would go; nothing changes. With it, the
                                                organisation's rows are deleted. Saved request values that name no organisation, or another one too, stay and are counted. Keep a copy first:
                                                loki control backup <file> --org <org>
  org history <org> [--leave RECORD]            The records of what an assignment moved there that cannot be read, with their stored text; one blocks
                                                org delete. --leave: you have looked, what it names stays where it is and the record stops blocking
  team create <org> <id> [--name NAME]          Create a team
  team add <org> <team> <user>                  Add a member to a team
  team repos <org> <team> OWNER/REPO...         Put organisation repositories in a team (a repository may be in
                                                several teams); team budgets and team metering count their runs
  team repos <org> <team> --remove OWNER/REPO[,..]
                                                Take repositories out of the team
  user create <id> [--email E] [--name NAME]    Create a user
  user list                                     List users
  member add <org> <user> --role ROLE           Add a member or change their role (${ROLES.join(", ")})
  member remove <org> <user>                    Remove a member (their tokens there stop working)
  member list <org>                             List members
  company create <id> [--name NAME] | list      A company over several organisations
  company org <company> --add ORG[,..] | --remove ORG[,..]
                                                Which organisations are in it. It holds no record of its own
  company member <company> <user> --role admin|viewer|none
                                                Who reads the runs and figures of every organisation in it; never their facts, people or settings
  scope <org> <user> [--team TEAM[,..]] [--repo OWNER/REPO[,..]] | --whole
                                                Hold a member to teams' repositories, or to single ones; --whole gives the organisation back. With no
                                                option, what they are held to
  sign-in set <org> oidc --issuer URL --client-id ID [--client-secret env:NAME|file:/PATH] --base-url URL
  sign-in set <org> saml --issuer ENTITY-ID --sso-url URL --idp-cert FILE --base-url URL
                        [--default-role ROLE|none] [--group-role GROUP=ROLE]... [--group-claim NAME]
                                                People of the organisation sign in to the Hub at URL through their identity
                                                provider; their groups can give them a role. The secret itself is never stored
  sign-in show <org> | remove <org>             What is set, with the addresses the provider asks for
  cap <org> --person NAME|--project OWNER/REPO|PROJECT-ID [--usd AMOUNT|none] [--warn PERCENT]
                                                What a person or a project may spend in a calendar month (UTC); * is each one without a
                                                cap of its own. With no option: every cap and what was spent. There is none until you set one
  endpoint <org> [--add HOST[,..]] [--remove HOST[,..]]
                                                The model endpoints code may be sent to. Once one is listed, a run to any other does not start
  endpoint <org> --checker MODEL --wrong N --verified N --source WHERE
                                                How a checker model of your own did on wrong changes it had not seen: N tried, N read VERIFIED, and
                                                where the count can be read. Statements say "not calibrated" until 60 were tried and none was
  retention <org> [--runs DAYS|keep] [--events DAYS|keep] [--audit DAYS|keep] [--facts DAYS|keep]
                                                For how many days each kind of record is kept (counted from a run's last event); with no
                                                option, what is set. Everything is kept until you say otherwise
  token create <name> --org ORG (--user USER | --role ROLE) [--scopes a,b] [--expires DAYS]
                                                Create a token; it is printed once and stored only as a hash
  token create monitor --org ORG --role operator --scopes fleet:stop
                                                A token that can only stop, inside ORG; it never lifts
  token list [--org ORG] [--all] [--json]       List tokens (never the token or its hash)
  token revoke <id|name> [--org ORG]            Revoke a token (the record is kept)

Scopes: ${SCOPES.filter((s) => s !== "machine" && s !== "runs:ingest").join(", ")}. Roles allow: ${ROLES.map((r) => `${r} = ${ROLE_SCOPES[r].join(" ")}`).join("; ")}.
The LOKI_CONTROL_TOKEN holder is the owner of the Control Plane and can do everything, including what no role allows (machine).
`;

function opt(args: string[], name: string): string | undefined { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }
function positional(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) { const a = args[i]!; if (valued.includes(a)) { i++; continue; } if (!a.startsWith("--")) out.push(a); }
  return out;
}

// review 4 item 7: the commands that change the store, each recorded as one actions row (GET /v1/audit). Lists are not recorded.
const CHANGING = new Set(["org create", "org repos", "team create", "team add", "team repos", "user create", "member add", "member remove", "token create", "token generate", "token new", "token revoke", "sign-in set", "sign-in remove", "retention", "cap", "endpoint", "scope", "company create", "company org", "company member"]);
const osUser = (): string => { try { return userInfo().username || "unknown"; } catch { return "unknown"; } };

/** Runs one tenancy command against an open store. Returns the exit code; writes only to out and err. A command that changes the store
 *  writes one actions row: actor cli:<OS user>, kind tenancy.<group>.<verb>, the target, ok or refused, and the arguments as given (they
 *  never hold a token: tokens are generated, never passed in; the command's output, which holds a new token once, is not recorded). */
export function runTenancyCommand(db: Db, args: string[], io: { out: (s: string) => void; err: (s: string) => void }, at?: Date): number {
  let errText = "";
  const code = runTenancyInner(db, args, { out: io.out, err: (s) => { errText += s; io.err(s); } }, at);
  const settings = ["retention", "cap", "endpoint", "scope"].includes(args[0] ?? ""); // `<word> <org>` with an option sets, without one shows
  const key = settings ? (args.some((a) => a.startsWith("--") && a !== "--db") ? args[0]! : "") : `${args[0] ?? ""} ${args[1] ?? ""}`;
  if (CHANGING.has(key) && (code === 0 || code === 1)) {
    const target = args.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--")).join("/").slice(0, 500);
    try {
      const named = settings ? args[1] : ["org", "team", "member", "sign-in"].includes(args[0]!) ? args[2] : opt(args, "--org"), org = named && db.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, named)).get()?.id;
      db.insert(actions).values({ orgId: org || ownerOrg(db), ts: (at ?? new Date()).toISOString(), actor: `cli:${osUser()}`, kind: settings ? `${key}.set` : `tenancy.${key.replace(/ (generate|new)$/, " create").replace(" ", ".")}`, target, result: code === 0 ? "ok" : "refused",
        detail: (code === 0 ? args.join(" ") : errText.trim()).slice(0, 2000) }).run();
    } catch { /* an audit failure never changes the command's result */ }
  }
  return code;
}

/** What one organisation's sign-in is set to, and what to enter at the identity provider. */
function signInLines(db: Db, org: string): string {
  const p = getProvider(db, org);
  if (!p) return `${org}: no sign-in is set up (loki control tenancy sign-in set ${org} oidc|saml ...)\n`;
  const at = p.kind === "oidc" ? [["Redirect URI", `${p.baseUrl}/auth/oidc/callback`]] : [["Assertion consumer URL", `${p.baseUrl}/auth/saml/${org}/acs`], ["Entity id and metadata", `${p.baseUrl}/auth/saml/${org}/metadata`]];
  const roles = Object.entries(p.groupRoles).map(([g, r]) => `${g} = ${r}`).join(", ");
  return [`${org}: ${p.kind === "oidc" ? "OIDC" : "SAML"} through ${p.issuer}`, `  People sign in at ${p.baseUrl}/auth/login?org=${org}`, ...at.map(([k, v]) => `  ${k}: ${v}`), `  Role: ${roles ? `${roles}; ` : ""}${p.defaultRole ? `everyone else ${p.defaultRole}` : "nobody else"}`, ...(p.kind === "oidc" ? [`  Client secret: ${p.secretRef ? `read from ${p.secretRef} at each sign-in` : "none"}`] : []), ""].join("\n");
}

function runTenancyInner(db: Db, args: string[], io: { out: (s: string) => void; err: (s: string) => void }, at?: Date): number {
  const valued = ["--name", "--email", "--role", "--org", "--user", "--scopes", "--expires", "--project", "--add", "--remove", "--db", "--issuer", "--client-id", "--client-secret", "--sso-url", "--idp-cert", "--base-url", "--default-role", "--group-role", "--group-claim", "--person", "--project", "--usd", "--warn", "--checker", "--wrong", "--verified", "--source", "--team", "--repo", "--confirm", "--leave"];
  const [group, verb] = args;
  const rest = args.slice(2);
  for (const v of valued) { const i = rest.indexOf(v); if (i >= 0 && (rest[i + 1] === undefined || rest[i + 1]!.startsWith("--"))) { io.err(`loki tenancy: ${v} needs a value\n`); return 2; } }
  // an option this command does not know is refused: ignored, a mistyped --dry-run would still remove. retention takes its own --<kind> options.
  const unknown = group === "retention" ? undefined : rest.find((a) => a.startsWith("--") && !valued.includes(a) && !["--all", "--json", "--whole"].includes(a));
  if (unknown !== undefined) { io.err(`loki tenancy: unknown option ${unknown}; nothing was changed\n`); return 2; }
  const pos = positional(rest, valued);
  try {
    if (group === "cap" && verb) {
      needOrg(db, verb);
      const person = opt(rest, "--person"), project = opt(rest, "--project"), usd = opt(rest, "--usd"), warn = opt(rest, "--warn");
      if (person !== undefined || project !== undefined) setCap(db, verb, { scope: person !== undefined ? "person" : "project", subject: person ?? project, usd: usd === "none" ? null : usd === undefined ? undefined : Number(usd), ...(warn === undefined ? {} : { warn_pct: Number(warn) }) }, `cli:${osUser()}`, at);
      else if (rest.some((a) => a !== "--db" && a.startsWith("--"))) fail("name who the cap is for: --person NAME or --project OWNER/REPO");
      const { caps, month } = listCaps(db, verb, at);
      io.out(caps.length ? caps.map((c) => `${c.scope} ${c.subject}  $${c.usd.toFixed(2)} a month, warns at ${c.warn_pct}%${c.spent_usd === null ? "" : `, $${c.spent_usd.toFixed(2)} spent in ${month}`}\n`).join("") : `${verb}: no spend caps\n`);
      return 0;
    }
    if (group === "scope" && verb) {
      const user = pos[0], list = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      needOrg(db, verb);
      if (!user) return fail("say who: scope <org> <user>");
      const inTeams = list(opt(rest, "--team")), repos = list(opt(rest, "--repo"));
      if (rest.includes("--whole") && inTeams.length + repos.length > 0) fail("--whole gives everything back; it goes with no --team and no --repo");
      if (rest.includes("--whole") || inTeams.length + repos.length > 0) holdTo(db, { org: verb, userId: user, teams: inTeams, repos, by: `cli:${osUser()}`, at });
      const h = heldTo(db, verb, user);
      io.out(h === null ? `${user} sees every repository of ${verb}, as their role allows\n` : `${user} sees ${h.repos.length ? h.repos.join(", ") : "no repository"} of ${verb}${h.teams.length ? ` (teams: ${h.teams.join(", ")})` : ""}\n`);
      return 0;
    }
    if (group === "endpoint" && verb) {
      needOrg(db, verb);
      const by = `cli:${osUser()}`, names = (v: string | undefined): string[] => (v ?? "").split(",").map((h) => h.trim()).filter(Boolean), model = opt(rest, "--checker");
      if (model !== undefined) setCheckerCount(db, verb, { model, wrong_cases: Number(opt(rest, "--wrong") ?? NaN), wrong_verified: Number(opt(rest, "--verified") ?? NaN), source: opt(rest, "--source") }, by, at);
      db.transaction((tx) => {
        for (const host of names(opt(rest, "--add"))) setEndpoint(tx as unknown as Db, verb, { host }, by, at);
        for (const host of names(opt(rest, "--remove"))) setEndpoint(tx as unknown as Db, verb, { host, allowed: false }, by, at);
      });
      const e = listEndpoints(db, verb);
      io.out(e.company_mode ? `${verb} sends code to these model endpoints only:\n${e.endpoints.map((x) => `  ${x.host}\n`).join("")}` : `${verb}: no list, so code goes to whatever endpoint a run names\n`);
      io.out(e.checkers.map((x) => `checker ${x.model}: ${x.wrong_verified} of ${x.wrong_cases} wrong changes read VERIFIED under label definitions ${x.label_version}, ${x.calibrated ? "calibrated" : "not calibrated"} (${x.source})\n`).join(""));
      return 0;
    }
    if (group === "retention" && verb) {
      needOrg(db, verb);
      const set: Record<string, unknown> = {};
      for (let i = 0; i < rest.length; i += 2) {
        const kind = rest[i]!.replace(/^--/, ""), v = rest[i + 1] ?? "";
        if (rest[i] === "--db") continue;
        if (!rest[i]!.startsWith("--") || !/^(keep|\d+)$/.test(v)) fail(`${rest[i]} needs a whole number of days, or keep`);
        set[kind] = v === "keep" ? null : Number(v);
      }
      const no = Object.keys(set).length ? setRetention(db.$client, verb, set, `cli:${osUser()}`, at) : null;
      if (no) fail(no);
      const now = getRetention(db.$client, verb);
      io.out(`${verb}: ${RETENTION_KINDS.map((k) => `${k} ${now[k] === null ? "kept" : `${now[k]} days`}`).join(", ")}\n`);
      return 0;
    }
    switch (`${group ?? ""} ${verb ?? ""}`) {
      case "org region": {
        const [org, region] = pos; if (!org) break;
        needOrg(db, org);
        if (region !== undefined) setRegionPin(db, org, region === "none" ? null : region, `cli:${osUser()}`, at);
        const pin = regionPin(db.$client, org), no = pinRefusal(org, pin);
        io.out(`${org}: ${pin === null ? "not pinned to a region" : `pinned to ${pin}`}\n${no ? `${no}.\n` : ""}${ONE_PLACE}\n${pin === null ? "" : `Start the Hub that holds it with LOKI_HUB_REGION=${pin}.\nWhat is already stored stays where it is. A Hub of an earlier version does not know the pin: upgrade every Hub of this database before you rely on it.\n`}`);
        return 0;
      }
      case "org create": if (!pos[0]) break; createOrg(db, { id: pos[0], name: opt(rest, "--name"), at }); io.out(`Created organisation ${pos[0]}\n`); return 0;
      case "org list": {
        const own = db.select().from(orgs).where(eq(orgs.owner, 1)).get(), ws = (storeWorkspaceOrgs(db) ?? []).filter((o) => o.id !== own?.id);
        if (own) io.out(`${own.id}  ${own.name}  yours: every record no other organisation holds\n`);
        io.out(ws.length ? ws.map((o) => `${o.id}  ${o.name}  ${o.projects.length} project(s)\n`).join("") : own ? "" : "(no organisations)\n");
        return 0;
      }
      case "org repos": {
        const org = pos[0], add = opt(rest, "--add"), del = opt(rest, "--remove"); if (!org || (!add && !del)) break;
        const list = (v: string) => v.split(",").map((r) => r.trim()).filter(Boolean);
        if (add) { addProjectRepos(db, { orgId: org, projectId: opt(rest, "--project"), repos: list(add), at }); io.out(`Added ${list(add).length} repository(s) to ${org}\n`); }
        if (del) {
          // review 2 item 6: access matches case-insensitively, so removal does too; a removal that changed nothing is an error, not a quiet 0
          needOrg(db, org);
          const want = new Set(list(del).map((r) => r.toLowerCase()));
          const hit = db.select().from(projectRepos).where(eq(projectRepos.orgId, org)).all().filter((x) => want.has(x.repo.toLowerCase()));
          if (hit.length) db.transaction(tx => {
            const store = tx as unknown as Db, before = repoScopeSnapshot(store, want);
            for (const x of hit) tx.delete(projectRepos).where(and(eq(projectRepos.orgId, x.orgId), eq(projectRepos.projectId, x.projectId), eq(projectRepos.repo, x.repo))).run();
            recordRepoScopeChanges(store, want, before, org);
            restampTenants(store);
          });
          try { const still = new Set(orgRepos(db, org)); for (const x of hit) if (!still.has(x.repo.toLowerCase())) db.delete(teamRepos).where(and(eq(teamRepos.orgId, org), eq(teamRepos.repo, x.repo.toLowerCase()))).run(); } catch (e) { io.err(`loki tenancy: team repositories not updated (${(e as Error).message.split("\n")[0]})\n`); } // B3: a repository that left the organisation leaves its teams too; a team_repos failure never fails org repos
          if (!hit.length) { io.err(`loki tenancy: none of ${[...want].join(", ")} is a repository of ${org}\n`); return 1; }
          io.out(`Removed ${hit.length} repository entry(s) from ${org}\n${leftByRepos(db, org, [...want]).map((l) => `  ${l}\n`).join("")}`);
        }
        return 0;
      }
      case "org delete": {
        if (!pos[0]) break;
        const r = deleteOrg(db, { org: pos[0], confirm: opt(rest, "--confirm"), by: `cli:${osUser()}`, at });
        const rows = r.tables.map((x) => `  ${x.table}  ${x.rows === null ? "kept (the Hub's)" : x.rows}\n`).join("");
        const values = `  saved request values  ${r.receipts.cleared} cleared (their keys stay, so no request is sent twice)\n`;
        const kept = r.receipts.untied ? `Not a full erasure: ${r.receipts.untied} saved request value(s) name no organisation and stay. They may hold content of ${r.org}.\n` : "";
        const both = r.receipts.shared ? `Not a full erasure: ${r.receipts.shared} saved request value(s) also belong to another organisation's records and stay.\n` : "";
        io.out(r.deleted ? `Deleted the rows of organisation ${r.org}:\n${rows}${values}${kept}${both}`
          : `Dry run: nothing was changed. Keep a copy first: loki control backup <file> --org ${r.org} (it carries the main records, not every table below).\n${rows}${values}${kept}${both}${r.unrecorded ? `${r.unrecorded}\n` : ""}${r.blocked.length ? `Cannot be deleted now: ${r.blocked.join(", ")}.\n` : `To delete: loki control tenancy org delete ${r.org} --confirm ${r.org}\n`}`);
        if (r.deleted) io.out(`Removed ${r.folders.removed} folder(s) of logs, receipts and pictures its runners had sent to this Hub.\n`);
        if (r.folders.left.length) io.err(`loki tenancy: not a full erasure, these folders could not be removed. Remove them by hand:\n${r.folders.left.map((x) => `  ${x}\n`).join("")}`);
        io.out(`${AFTER_DELETE}\n`);
        return 0;
      }
      case "org history": {
        const org = pos[0], record = opt(rest, "--leave"); if (!org) break;
        needOrg(db, org);
        if (record !== undefined) {
          const id = leaveTaken(db, { org, record, by: `cli:${osUser()}`, at });
          io.out(`Record ${id} is left as it is: nothing was moved.\n${leftTakenLine(db, org)}\n`);
          return 0;
        }
        const lost = unreadableTaken(db, org), left = leftTaken(db, org);
        const shown = (r: { id: number; ts: string; detail: string | null }, how: string) => `record ${r.id}, written ${r.ts}, ${how}. Stored text:\n  ${JSON.stringify(r.detail)}\n`;
        io.out(left.map((r) => shown(r, "cannot be read and was left in place by a person")).join("") + (left.length ? `${leftTakenLine(db, org)}\n` : ""));
        if (lost.length) io.out(`${lost.map((r) => shown(r, "cannot be read")).join("")}Check what belongs to whom before going on. To leave what a record names where it is: loki control tenancy org history ${org} --leave RECORD\n`);
        else if (!left.length) io.out(`${org}: every record of what moved there can be read\n`);
        return 0;
      }
      case "team create": if (!pos[0] || !pos[1]) break; createTeam(db, { orgId: pos[0], id: pos[1], name: opt(rest, "--name"), at }); io.out(`Created team ${pos[0]}/${pos[1]}\n`); return 0;
      case "team add": if (!pos[0] || !pos[1] || !pos[2]) break; addTeamMember(db, { orgId: pos[0], teamId: pos[1], userId: pos[2] }); io.out(`Added ${pos[2]} to ${pos[0]}/${pos[1]}\n`); return 0;
      case "team repos": { // B3: `team repos <org> <team> OWNER/REPO...` (or --add a,b) adds; --remove a,b takes out
        const del = opt(rest, "--remove"), list = (v: string) => v.split(",").map((r) => r.trim()).filter(Boolean);
        const add = [...pos.slice(2), ...list(opt(rest, "--add") ?? "")]; if (!pos[0] || !pos[1] || (!add.length && !del)) break;
        if (add.length) { addTeamRepos(db, { orgId: pos[0], teamId: pos[1], repos: add }); io.out(`Added ${add.length} repository(s) to ${pos[0]}/${pos[1]}\n`); }
        if (del) {
          const want = list(del).map((r) => r.toLowerCase()), have = new Set(teamRepoList(db, pos[0], pos[1])), hit = want.filter((r) => have.has(r));
          if (!hit.length) { io.err(`loki tenancy: none of ${want.join(", ")} is a repository of ${pos[0]}/${pos[1]}\n`); return 1; }
          db.transaction((t) => {
            const tx = t as unknown as Db;
            for (const r of hit) tx.delete(teamRepos).where(and(eq(teamRepos.orgId, pos[0]!), eq(teamRepos.teamId, pos[1]!), eq(teamRepos.repo, r))).run();
            withdrawHeld(tx, pos[0]!, "team", pos[1]!, `team ${pos[1]} lost a repository`);
          });
          io.out(`Removed ${hit.length} repository(s) from ${pos[0]}/${pos[1]}\n`);
        }
        return 0;
      }
      case "user create": if (!pos[0]) break; createUser(db, { id: pos[0], email: opt(rest, "--email"), name: opt(rest, "--name"), at }); io.out(`Created user ${pos[0]}\n`); return 0;
      case "user list": { const us = db.select().from(users).orderBy(users.id).all(); io.out(us.length ? us.map((u) => `${u.id}${u.email ? `  ${u.email}` : ""}\n`).join("") : "(no users)\n"); return 0; }
      case "member add": { const role = opt(rest, "--role"); if (!pos[0] || !pos[1] || !role) break; giveRole(db, { orgId: pos[0], userId: pos[1], role, at }); io.out(`${pos[1]} is ${role} of ${pos[0]}\n`); return 0; }
      case "member remove": { if (!pos[0] || !pos[1]) break; const held = dropMember(db, { orgId: pos[0], userId: pos[1], at }); if (!held) { io.err(`loki tenancy: ${pos[1]} is not a member of ${pos[0]}\n`); return 1; } io.out(`Removed ${pos[1]} from ${pos[0]}\n${leftByPerson(db, pos[0], pos[1], held).map((l) => `  ${l}\n`).join("")}`); return 0; }
      case "member list": { if (!pos[0]) break; const ms = listMembers(db, pos[0]); io.out(ms.length ? ms.map((m) => `${m.user_id}  ${m.role}\n`).join("") : "(no members)\n"); return 0; }
      case "company create": if (!pos[0]) break; createCompany(db, { id: pos[0], name: opt(rest, "--name"), at }); io.out(`Created company ${pos[0]}\n`); return 0;
      case "company list": {
        const all = listCompanies(db);
        io.out(all.length ? all.map((c) => `${c.id}  ${c.name}: ${c.organisations.map((o) => o.id).join(", ") || "no organisation yet"}${c.members.length ? `; read by ${c.members.map((m) => `${m.user} (${m.role})`).join(", ")}` : ""}\n`).join("") : "(no companies)\n");
        return 0;
      }
      case "company org": {
        const add = opt(rest, "--add"), del = opt(rest, "--remove"); if (!pos[0] || (!add && !del)) break;
        const list = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean), company = pos[0];
        db.transaction((t) => {
          const tx = t as unknown as Db;
          for (const o of list(add)) placeOrg(tx, o, company);
          for (const o of list(del)) { if (tx.select({ c: orgs.companyId }).from(orgs).where(eq(orgs.id, o)).get()?.c !== company) fail(`${o} is not in company ${company}`); placeOrg(tx, o, null); }
        });
        const now = listCompanies(db).find((c) => c.id === company);
        io.out(`${company}: ${now?.organisations.map((o) => o.id).join(", ") || "no organisation"}\n`);
        return 0;
      }
      case "company member": {
        const role = opt(rest, "--role"); if (!pos[0] || !pos[1] || !role) break;
        setCompanyMember(db, { company: pos[0], userId: pos[1], role: role === "none" ? null : role, at });
        io.out(role === "none" ? `${pos[1]} has no role in company ${pos[0]} any more\n` : `${pos[1]} is ${role} of company ${pos[0]}\n`);
        return 0;
      }
      case "sign-in set": {
        const [org, kind] = pos, cert = opt(rest, "--idp-cert"); if (!org || !kind) break;
        needOrg(db, org);
        const groups = rest.flatMap((a, i) => (a === "--group-role" ? [rest[i + 1]!] : [])), bad = groups.find((g) => !/.=[a-z]+$/.test(g));
        if (bad) fail(`--group-role must be GROUP=ROLE, got '${bad}'`);
        let pem: string | undefined;
        if (cert) { try { pem = readFileSync(cert, "utf8"); } catch { fail(`--idp-cert: cannot read ${cert}`); } }
        setProvider(db, org, { kind, issuer: opt(rest, "--issuer"), client_id: opt(rest, "--client-id"), client_secret: opt(rest, "--client-secret"), sso_url: opt(rest, "--sso-url"), idp_cert: pem, base_url: opt(rest, "--base-url"), default_role: opt(rest, "--default-role"), group_claim: opt(rest, "--group-claim"), group_roles: Object.fromEntries(groups.map((g) => [g.slice(0, g.lastIndexOf("=")), g.slice(g.lastIndexOf("=") + 1)])) }, at);
        io.out(signInLines(db, org)); return 0;
      }
      case "sign-in show": if (!pos[0]) break; needOrg(db, pos[0]); io.out(signInLines(db, pos[0])); return 0;
      case "sign-in remove": if (!pos[0]) break; if (!removeProvider(db, pos[0])) { io.err(`loki tenancy: ${pos[0]} has no sign-in set up\n`); return 1; } io.out(`${pos[0]}: nobody signs in through an identity provider any more; sessions that are open end within 12 hours\n`); return 0;
      case "token create": case "token generate": case "token new": {
        const org = opt(rest, "--org"); if (!pos[0] || !org) break;
        const exp = opt(rest, "--expires"), sc = opt(rest, "--scopes");
        if (exp !== undefined && !/^\d+$/.test(exp)) { io.err("loki tenancy: --expires must be a whole number of days\n"); return 2; }
        const t = createToken(db, { orgId: org, name: pos[0], userId: opt(rest, "--user"), role: opt(rest, "--role"), scopes: sc === undefined || sc === "*" ? undefined : sc.split(",").map((s) => s.trim()).filter(Boolean), expiresDays: exp === undefined ? undefined : Number(exp), at });
        io.out(`Token created: ${t.name} (id ${t.id}) in ${t.org_id}, ${t.user_id ? `user ${t.user_id}` : "service"}, role ${t.role}\nScopes: ${t.scopes.join(", ")}\n${t.expires_at ? `Expires: ${t.expires_at}\n` : ""}\nToken (shown only once; it is stored only as a hash):\n  ${t.token}\n`);
        return 0;
      }
      case "token list": case "token ls": {
        const ts = listTokens(db, { orgId: opt(rest, "--org"), all: rest.includes("--all") });
        if (rest.includes("--json")) { io.out(JSON.stringify(ts) + "\n"); return 0; }
        const t0 = (at ?? new Date()).getTime();
        io.out(ts.length ? ts.map((t) => `${t.revoked_at ? "[REVOKED]" : tokenExpired(t.expires_at, t0) ? "[EXPIRED]" : "[OK]"} ${t.name} (${t.id}) org ${t.org_id} ${t.user_id ? `user ${t.user_id}` : `service ${t.role}`}\n    Scopes: ${t.scopes.join(", ")}${t.expires_at ? `\n    Expires: ${t.expires_at}` : ""}${t.last_used_at ? `\n    Last used: ${t.last_used_at}` : ""}\n`).join("") : "(no tokens)\n");
        return 0;
      }
      case "token revoke": if (!pos[0]) break; io.out(`Revoked ${revokeToken(db, { ref: pos[0], orgId: opt(rest, "--org"), at })}\n`); return 0;
      default: break;
    }
  } catch (e) {
    if (e instanceof TenancyError) { io.err(`loki tenancy: ${e.message}\n`); return 1; }
    throw e;
  }
  io.err(TENANCY_USAGE);
  return 2;
}
