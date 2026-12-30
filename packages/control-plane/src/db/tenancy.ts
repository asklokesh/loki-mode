// Tenancy store (lane A4): organisations, teams, users, memberships with a role, project repositories, and API tokens with scopes.
// New file: no existing db module owns these tables (prune.ts owns run removal, migrate.ts opening the store).
// On by default (#991; LOKI_TENANCY=0 turns it off, tenancyOn below). Every record belongs to one tenant (org_id): the organisation whose project holds its
// repository, else the owner's tenant (ownerOrg), which the person who runs this Hub gets on the first start. A token is stored only as the sha256 of its secret: the secret is printed once by
// createToken's caller and is never stored, logged, returned by a list or written to an audit row.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "./migrate.ts";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dropMember, getProvider, giveRole, removeProvider, setProvider } from "./people.ts";
import { listCaps, setCap } from "./caps.ts";
import { companyPlace, createCompany, endCompanyRoles, heldTo, holdTo, listCompanies, placeOrg, setCompanyMember, teamJoined, type CompanyPlace, type View } from "./company.ts";
import { listEndpoints, setCheckerCount, setEndpoint } from "./endpoints.ts";
import { getRetention, RETENTION_KINDS, setRetention } from "./prune.ts";
import { actions, apiTokens, askThreads, audit, campaigns, changes, identities, memberships, orgs, projectRepos, projects, queueItems, runs, scorecards, teamMembers, teamRepos, teams, users } from "./schema.ts";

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

/** Adds a user to an organisation or changes their role there. */
export function setMembership(db: Db, o: { orgId: string; userId: string; role: string; at?: Date }): void {
  needOrg(db, o.orgId); needUser(db, o.userId);
  if (!isRole(o.role)) fail(`role must be one of ${ROLES.join(", ")}`);
  // "owner" is the key of the Hub's own owner (personKey, startRight): nobody else gets it, or they would keep the owner's right after they left
  if (o.userId === "owner" && !db.select({ u: memberships.userId }).from(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, "owner"))).get()) fail("owner is the name of this Hub's own owner; use another user name");
  db.insert(memberships).values({ orgId: o.orgId, userId: o.userId, role: o.role, createdAt: now(o.at) })
    .onConflictDoUpdate({ target: [memberships.orgId, memberships.userId], set: { role: o.role } }).run();
}
/** Removes a membership and revokes the user's tokens in that organisation, so adding the user back later never revives an old token. */
export function removeMembership(db: Db, o: { orgId: string; userId: string; at?: Date }): boolean {
  db.update(apiTokens).set({ revokedAt: now(o.at) }).where(and(eq(apiTokens.orgId, o.orgId), eq(apiTokens.userId, o.userId), isNull(apiTokens.revokedAt))).run();
  db.delete(teamMembers).where(and(eq(teamMembers.orgId, o.orgId), eq(teamMembers.userId, o.userId))).run();
  const gone = db.delete(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.userId, o.userId))).returning().all().length > 0;
  endCompanyRoles(db);
  return gone;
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
/** True when a record of this tenant is not one the run token of this queue item (mintRunToken) speaks for: the item is of another organisation. An item
 *  that is gone, or a tenant nobody knows, says nothing. */
export function outsideItem(db: Db, item: string, tenant: string | null): boolean {
  const own = db.select({ o: queueItems.orgId }).from(queueItems).where(eq(queueItems.id, item)).get()?.o;
  return !!own && !!tenant && own !== tenant;
}
// A worker claim can precede a lost dispatch reply. Match the item and its
// original tenant together, even if only the later drive record survives.
export const GOAL_REVIEW = "Review the original goal assignment before dispatching any replacement.";
export const RETAINED_GOAL = `(queue_items.org_id is not null and (queue_items.org_id, queue_items.id) in
  (select g.org_id, g.target from actions g where g.kind in ('goal.paired_reserved','learning.offline_admission','goal.receiver_scope',
    'goal.worker_claim','goal.start','goal.resume','goal.drive','goal.output')
    and g.org_id is not null and g.target is not null))`;

/** Move ordinary records with the repository. A local goal belongs to the
 * original tenant from intake, including before the first worker claims it. */
export function restampTenants(db: Db): void {
  const owner = ownerOrg(db);
  const of = (repo: unknown) => sql`coalesce((select min(p.org_id) from project_repos p where lower(p.repo) = lower(${repo}) and p.repo like '%/%'), ${owner})`;
  db.update(runs).set({ orgId: of(sql`runs.origin_repo`) }).run();
  db.update(changes).set({ orgId: of(sql`changes.repo`) }).run();
  const retained = sql`(queue_items.kind = 'goal' or ${sql.raw(RETAINED_GOAL)})`, stamp = now();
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
  db.update(queueItems).set({ orgId: of(sql`queue_items.repo`) }).where(sql`not ${retained}`).run();
  if (owner !== null) db.update(scorecards).set({ orgId: sql`${of(sql`scorecards.repo`)}` }).run(); // #1029: a repository's figures go with it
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

// ---- `loki control tenancy ...` (and `loki enterprise ...`) ----
export const TENANCY_USAGE = `Usage: loki control tenancy <command> [--db PATH]   (off when LOKI_TENANCY=0)

  org create <id> [--name NAME]                 Create an organisation
  org list                                      List organisations
  org repos <org> --add OWNER/REPO[,..] [--project ID]
                                                Put repositories in a project (default: default); runs of these
                                                repositories belong to the organisation (owner/repo only)
  org repos <org> --remove OWNER/REPO[,..]      Take repositories out of every project of the organisation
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
  const valued = ["--name", "--email", "--role", "--org", "--user", "--scopes", "--expires", "--project", "--add", "--remove", "--db", "--issuer", "--client-id", "--client-secret", "--sso-url", "--idp-cert", "--base-url", "--default-role", "--group-role", "--group-claim", "--person", "--project", "--usd", "--warn", "--checker", "--wrong", "--verified", "--source", "--team", "--repo"];
  const [group, verb] = args;
  const rest = args.slice(2);
  for (const v of valued) { const i = rest.indexOf(v); if (i >= 0 && (rest[i + 1] === undefined || rest[i + 1]!.startsWith("--"))) { io.err(`loki tenancy: ${v} needs a value\n`); return 2; } }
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
          io.out(`Removed ${hit.length} repository entry(s) from ${org}\n`);
        }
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
          for (const r of hit) db.delete(teamRepos).where(and(eq(teamRepos.orgId, pos[0]), eq(teamRepos.teamId, pos[1]), eq(teamRepos.repo, r))).run();
          io.out(`Removed ${hit.length} repository(s) from ${pos[0]}/${pos[1]}\n`);
        }
        return 0;
      }
      case "user create": if (!pos[0]) break; createUser(db, { id: pos[0], email: opt(rest, "--email"), name: opt(rest, "--name"), at }); io.out(`Created user ${pos[0]}\n`); return 0;
      case "user list": { const us = db.select().from(users).orderBy(users.id).all(); io.out(us.length ? us.map((u) => `${u.id}${u.email ? `  ${u.email}` : ""}\n`).join("") : "(no users)\n"); return 0; }
      case "member add": { const role = opt(rest, "--role"); if (!pos[0] || !pos[1] || !role) break; giveRole(db, { orgId: pos[0], userId: pos[1], role, at }); io.out(`${pos[1]} is ${role} of ${pos[0]}\n`); return 0; }
      case "member remove": if (!pos[0] || !pos[1]) break; if (!dropMember(db, { orgId: pos[0], userId: pos[1], at })) { io.err(`loki tenancy: ${pos[1]} is not a member of ${pos[0]}\n`); return 1; } io.out(`Removed ${pos[1]} from ${pos[0]}\n`); return 0;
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
