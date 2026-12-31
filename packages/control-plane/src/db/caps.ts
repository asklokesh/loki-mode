// Spend caps an organisation's admin sets, per person and per project and calendar month (#862). New file: usage.ts adds up what was spent; nothing
// owned a limit. Loki has no limit of its own: with no cap set, nothing here ever stops or warns.
//
// The spend is the metering's (usage.ts usageOf): the priced dollars of the runs that started in the month. A run asks before it spends (GET /v1/caps/check,
// loki-ts e10ext/budget_cap.ts) and may then spend no more than what is left; the queue hands out no work of a project that has reached its cap.
// A run that is about to spend (POST /v1/caps/hold) with a limit of its own has what it is granted set aside in the same transaction, and every other
// grant counts against it, so the Hub alone grants and no two runs with a limit are promised the same dollars. A run or a planning session with no limit
// sets nothing aside: it is held to what is left at its start and its spend counts as it is reported, so several of them together can pass a cap. A part of a goal that only its siblings' running grants keep out waits for them
// instead of stopping. A hold ends when its run has ended since the grant with a known cost; a run that ended without one, or never reported, keeps it
// until the month ends or an admin releases it, and one still reported as running keeps it past the month. A planning hold has no run: it is money set
// aside, never something to wait for.
import { usdText } from "../../../../loki-ts/src/measures/compute.ts";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { and, eq, gte, inArray, isNull, ne, lt, notInArray, or, sql } from "drizzle-orm";
import { actorOf } from "../../../../loki-ts/src/util/run_identity.ts";
import { dbOf, type Db } from "./migrate.ts";
import { budgetReservations, identities, projectRepos, projects, queueItems, runs, spendCaps, teamRepos, teams, users } from "./schema.ts";
import { heldByRegion, listMembers, ownerOrg, regionRefusal, tenantOf, TenancyError } from "./tenancy.ts";
import { previewAge } from "./prune.ts";
import { meterPeriod, usageOf } from "./usage.ts";

export const SCOPES_OF_CAPS = ["person", "project"] as const;
type CapScope = (typeof SCOPES_OF_CAPS)[number];
type Cap = typeof spendCaps.$inferSelect;
const EACH = "*", REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const refuse = (m: string): never => { throw new TenancyError(m); };
const dollars = (micros: number): number => Math.round(micros / 10_000) / 100;
const money = (micros: number): string => usdText(micros / 1e6);

export interface CapIn { scope?: unknown; subject?: unknown; usd?: unknown; warn_pct?: unknown }
/** Sets one cap, or takes it away with usd null. */
export function setCap(db: Db, org: string, b: CapIn, by: string, at = new Date()): void {
  const scope = (SCOPES_OF_CAPS as readonly unknown[]).includes(b.scope) ? b.scope as CapScope : refuse("scope must be person or project");
  const raw = typeof b.subject === "string" ? b.subject.trim() : "", subject = scope === "project" || raw.includes("@") ? raw.toLowerCase() : raw;
  if (!subject || subject.length > 200) refuse(`name the ${scope} the cap is for, or * for each one`);
  if (scope === "project" && subject !== EACH) {
    if (REPO.test(subject)) { if (tenantOf(db, subject) !== org) refuse(`${subject} is not a repository of ${org}`); } else if (!db.select().from(projects).where(and(eq(projects.orgId, org), eq(projects.id, subject))).get()) refuse(`${org} has no project ${subject}; name one of its projects or a repository (owner/repo)`);
  }
  const one = and(eq(spendCaps.orgId, org), eq(spendCaps.scope, scope), eq(spendCaps.subject, subject));
  if (b.usd === null) {
    if (db.delete(spendCaps).where(one).returning().all().length === 0) refuse(`there is no cap for ${scope} ${subject}`);
    return;
  }
  if (typeof b.usd !== "number" || !Number.isFinite(b.usd) || b.usd < 0 || b.usd > 1e9) refuse("usd must be an amount from 0, or null (none on the command line) for no cap");
  const warn = b.warn_pct ?? 80;
  if (!Number.isInteger(warn) || (warn as number) < 1 || (warn as number) > 100) refuse("the warning must be a whole percentage from 1 to 100");
  const row = { orgId: org, scope, subject, usdMicros: Math.round((b.usd as number) * 1e6), warnPct: warn as number, setBy: by, setAt: at.toISOString() };
  db.insert(spendCaps).values(row).onConflictDoUpdate({ target: [spendCaps.orgId, spendCaps.scope, spendCaps.subject], set: row }).run();
}

const month = (at: Date): { since: string; until: string } => meterPeriod("month", at.getTime())!;
// ---- which names are one person ----
const logins = new Map<string, string | null>();
/** The code host login gh is signed in with on this machine, which is what a run started in a terminal here carries as its actor. Read once per home. */
function machineLogin(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = JSON.stringify([env.HOME, env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME]);
  if (!logins.has(key)) { const a = actorOf(env.HOME || "/", null, { ...env, LOKI_ACTOR: "" }); logins.set(key, a.proof === "github" ? a.who : null); }
  return logins.get(key)!;
}
/** The member who runs this Hub: the one owner of its own organisation that no provider and no e-mail address names. Null elsewhere, and when two could be it. */
export function ownerMember(db: Db, org: string): string | null {
  if (ownerOrg(db) !== org) return null;
  const known = new Set([...db.select({ u: identities.userId }).from(identities).where(eq(identities.orgId, org)).all().map((x) => x.u), ...db.select({ u: users.id }).from(users).where(sql`${users.email} is not null`).all().map((x) => x.u)]);
  const own = listMembers(db, org).filter((m) => m.role === "owner" && !known.has(m.user_id));
  return own.length === 1 ? own[0]!.user_id : null;
}
/** For each member the names (lower case) a run may carry for them: their id, their e-mail address and, for the one who runs this Hub, this machine's code host
 *  login. A name belongs to one member only (ids first, then addresses, then the login), so no run is counted for two. */
export function memberNames(db: Db, org: string): Map<string, string[]> {
  const members = listMembers(db, org), out = new Map<string, string[]>(members.map((m) => [m.user_id, []])), taken = new Set<string>();
  const give = (user: string, name: string | null | undefined): void => { const k = name?.toLowerCase(); if (k && !taken.has(k)) { taken.add(k); out.get(user)!.push(k); } };
  for (const m of members) give(m.user_id, m.user_id);
  for (const m of members) give(m.user_id, m.email);
  const owner = ownerMember(db, org);
  if (owner) give(owner, machineLogin());
  return out;
}
/** Every name of the person one name belongs to, itself always among them. */
function namesOf(db: Db, org: string, name: string, members = memberNames(db, org)): string[] {
  const k = name.toLowerCase();
  return [...members.values()].find((n) => n.includes(k)) ?? [k];
}
const inMonth = (org: string, at: Date) => { const w = month(at); return and(eq(runs.orgId, org), gte(runs.startedAt, w.since), lt(runs.startedAt, w.until))!; };
const total = (a: ReturnType<typeof usageOf>): { micros: number; unpriced: number } => ({ micros: Number(a.pricedMicros) + Number(a.partialMicros), unpriced: Number(a.unpriced) });
/** What the month's runs that match no member spent: with the members' own figures it adds up to the organisation's. */
export function unmatchedSpent(db: Db, org: string, at: Date, members = memberNames(db, org)): { micros: number; unpriced: number } {
  const names = [...members.values()].flat();
  return total(usageOf(db, and(inMonth(org, at), or(isNull(runs.actor), notInArray(sql`lower(${runs.actor})`, names)))!));
}

/** The dollars one person or one project spent in the month, in micro-dollars, and how many of the runs had no price. */
export function spent(db: Db, org: string, scope: CapScope, subject: string, at: Date, members?: Map<string, string[]>): { micros: number; unpriced: number } {
  const ofPerson = (): ReturnType<typeof inArray> => inArray(sql`lower(${runs.actor})`, namesOf(db, org, subject, members));
  const ofProject = REPO.test(subject) ? sql`lower(${runs.originRepo}) = ${subject.toLowerCase()}` : sql`lower(${runs.originRepo}) in (select lower(${projectRepos.repo}) from ${projectRepos} where ${projectRepos.orgId} = ${org} and ${projectRepos.projectId} = ${subject})`;
  return total(usageOf(db, and(inMonth(org, at), scope === "person" ? ofPerson() : ofProject)!));
}
// ---- what is set aside for runs ----
export interface Held { run_id: string; group: string; person: string | null; repo: string | null; micros: number; live: boolean }
/** What the run of this id has reported so far. */
const reportOf = (db: Db, org: string, run: string) => db.select({ cost: runs.costUsd, partial: runs.partialUsd, ended: runs.endedAt, measured: runs.measuredSessions, sessions: runs.totalSessions, tampered: runs.tampered }).from(runs)
  .where(and(eq(runs.orgId, org), eq(runs.runId, run))).all();
const reportedMicros = (seen: ReturnType<typeof reportOf>): number => seen.reduce((n, x) => n + Math.round((x.cost ?? x.partial) * 1e6), 0);
/** Every hold of the organisation with what its run has reported, in one read: the lease asks this under the writer's lock. released: its run has ended
 *  since the grant with a known cost, so it holds nothing from here on. */
function heldRows(db: Db, org: string) {
  const rows = db.select({ hold: budgetReservations.runId, grp: budgetReservations.grp, person: budgetReservations.person, repo: budgetReservations.repo, usdMicros: budgetReservations.usdMicros,
    seenMicros: budgetReservations.seenMicros, endedSeen: budgetReservations.endedSeen, month: budgetReservations.month, run: runs.runId, cost: runs.costUsd, partial: runs.partialUsd, ended: runs.endedAt,
    measured: runs.measuredSessions, sessions: runs.totalSessions, tampered: runs.tampered }).from(budgetReservations)
    .leftJoin(runs, and(eq(runs.orgId, budgetReservations.orgId), eq(runs.runId, budgetReservations.runId))).where(eq(budgetReservations.orgId, org)).all();
  const by = new Map<string, typeof rows>();
  for (const x of rows) { const same = by.get(x.hold); if (same) same.push(x); else by.set(x.hold, [x]); } // one run id may be reported by several sources
  return [...by.values()].map((joined) => {
    const r = joined[0]!, seen = joined.flatMap((x) => (x.run === null ? [] : [{ cost: x.cost, partial: x.partial!, ended: x.ended, measured: x.measured!, sessions: x.sessions!, tampered: x.tampered! }]));
    const ended = seen.some((x) => x.ended !== r.endedSeen && x.ended !== null);
    return { r, seen, ended, released: ended && seen.every((x) => x.ended !== null && x.cost !== null && x.measured === x.sessions && x.tampered === 0) };
  });
}
/** Each of the month's holds, less what its run has reported since it was granted (spent() counts all of that; what it had reported before is not in the grant).
 *  live: its run has not ended, so its report can still free it. */
function openHolds(db: Db, org: string, at: Date): Held[] {
  const since = month(at).since;
  return heldRows(db, org).flatMap(({ r, seen, ended, released }) => {
    if (released) return [];
    const running = seen.length > 0 && !ended; // its own report says it is going on
    if (r.month !== since && !(r.month < since && running)) return [];
    const micros = r.usdMicros - Math.max(0, reportedMicros(seen) - r.seenMicros);
    return micros > 0 ? [{ run_id: r.hold, group: r.grp, person: r.person, repo: r.repo, micros, live: !ended && !r.hold.startsWith("plan-") }] : [];
  });
}
/** What others hold: the asker's own run left out; with `group`, also what the running parts of its goal hold (what waiting for them could free). */
const outstanding = (holds: readonly Held[], own?: Own): Held[] => holds.filter((h) => h.run_id !== own?.run && !(h.live && h.group === own?.group));
const sum = (held: readonly Held[]): number => held.reduce((n, h) => n + h.micros, 0);
function heldFor(db: Db, org: string, scope: CapScope, subject: string, held: readonly Held[]): Held[] {
  if (held.length === 0) return [];
  if (scope === "person") {
    const names = namesOf(db, org, subject);
    return held.filter((h) => h.person !== null && names.includes(h.person));
  }
  const repos = REPO.test(subject) ? [subject.toLowerCase()]
    : db.select({ r: projectRepos.repo }).from(projectRepos).where(and(eq(projectRepos.orgId, org), eq(projectRepos.projectId, subject))).all().map((x) => x.r.toLowerCase());
  return held.filter((h) => h.repo !== null && repos.includes(h.repo));
}
/** An admin gives back what a run that will not report still holds. Its reported spend stays counted. */
export function releaseReservation(db: Db, org: string, run: string): void {
  if (db.delete(budgetReservations).where(and(eq(budgetReservations.orgId, org), eq(budgetReservations.runId, run))).returning().all().length === 0) refuse(`nothing is set aside for run ${run}`);
}

// ---- Team pools: one monthly budget a team shares, with one owner (routes/team_pools.ts writes team_pools). The caps above stay as guards inside it.
/** The teams of the organisation a repository is in; it may be in several. */
export function teamsOfRepo(db: Db, org: string, repo: string): string[] {
  return db.select({ t: teamRepos.teamId }).from(teamRepos).where(and(eq(teamRepos.orgId, org), sql`lower(${teamRepos.repo}) = ${repo.toLowerCase()}`)).all().map((x) => x.t).sort();
}
/** What one team's repositories spent in the month, counted from the same run rows as spent(). `covered`: runs still going under money set aside for them. */
export function teamSpent(db: Db, org: string, team: string, at: Date, covered: readonly string[] = []): { micros: number; unpriced: number } {
  const ofTeam = sql`lower(${runs.originRepo}) in (select lower(${teamRepos.repo}) from ${teamRepos} where ${teamRepos.orgId} = ${org} and ${teamRepos.teamId} = ${team})`;
  const where = and(inMonth(org, at), ofTeam)!;
  // unpriced: every run whose spend is not fully known, by the rule a reservation is kept by, so a partial sum never reads as the total
  const unknown = and(isNull(runs.costUsd), or(sql`${runs.endedAt} is not null`, notInArray(runs.runId, [...covered])));
  const unpriced = db.select({ n: sql<number>`count(*)` }).from(runs).where(and(where, or(unknown, ne(runs.measuredSessions, runs.totalSessions), ne(runs.tampered, 0)))).get()!.n;
  return { micros: total(usageOf(db, where)).micros, unpriced: Number(unpriced) };
}
/** `covered`: runs still going whose cost has not arrived and that have money set aside. Their set-aside is counted against the pool, so their missing
 *  figure does not hold it; a finished session with no price, a finished run with no cost and a run with nothing set aside still do. */
function teamFacts(db: Db, org: string, team: string, at: Date, covered: readonly string[] = []) {
  const sqlite = db.$client;
  if (!sqlite.query("select 1 from teams where org_id = ? and id = ?").get(org, team)) return null;
  const repos = sqlite.query("select repo from team_repos where org_id = ? and team_id = ? order by repo")
    .all(org, team) as { repo: string }[];
  const incomplete = !repos.length || repos.some(({ repo }) => !REPO.test(repo) || tenantOf(db, repo) !== org ||
    teamsOfRepo(db, org, repo).length !== 1) || sqlite.query(`
    with scope as (select lower(repo) as repo from team_repos where org_id = ? and team_id = ?)
    select 1 from runs
    where (org_id is null and lower(trim(origin_repo)) in (select repo from scope))
       or (org_id = ? and nullif(trim(origin_repo), '') is null)
       or (org_id = ? and lower(trim(origin_repo)) in (select repo from scope) and
          (origin_repo <> trim(origin_repo) or julianday(started_at) is null or
           (ended_at is not null and (julianday(ended_at) is null or julianday(ended_at) < julianday(started_at))) or
           (last_event_at is not null and (julianday(last_event_at) is null or julianday(last_event_at) < julianday(started_at)))))
    limit 1`).get(org, team, org, org);
  // The existing cap uses text bounds. A date-only or offset timestamp
  // crossing a month boundary can disagree with the UTC calendar.
  const { since, until } = month(at);
  const uncertain = incomplete ? [] : sqlite.query(`
    select run_id from runs where org_id = ?
      and lower(origin_repo) in (select lower(repo) from team_repos where org_id = ? and team_id = ?)
      and ((started_at >= ? and started_at < ?) <>
          (julianday(started_at) >= julianday(?) and julianday(started_at) < julianday(?))
        or (started_at >= ? and started_at < ? and
            (tampered <> 0 or conflict <> 0 or cost_usd < 0 or cost_usd > 9007199254 or
             measured_sessions <> total_sessions or
             (cost_usd is null and (ended_at is not null or run_id not in (select value from json_each(?)))))))
    limit 5`).all(org, org, team, since, until, since, until, since, until, JSON.stringify(covered)) as { run_id: string }[];
  const spend = incomplete || uncertain.length ? null : teamSpent(db, org, team, at, covered);
  const priced = spend && Number.isSafeInteger(spend.micros) && !spend.unpriced ? spend : null;
  return { incomplete, priced, since, repos: repos.map(r => r.repo), uncertain: uncertain.map((r) => r.run_id) };
}

export function teamProposal(db: Db, org: string, team: string, usd: number, days: number, at = new Date(), inventory?: unknown) {
  const facts = teamFacts(db, org, team, at);
  if (!facts) return null;
  const { incomplete, priced, since, repos } = facts, sqlite = db.$client;
  const cap = Math.round(usd * 1e6);
  const { retirement, ...age } = incomplete ? { retirement: null, aged: null, expiring: null, protected: null,
    expiring_logs: null, protected_logs: null, hold_status: "scope_unavailable" } :
    previewAge(sqlite, org, team, days, at, repos, inventory);
  const prior = sqlite.query("select id from actions where org_id = ? and target = ? and kind = 'retention.team_applied' order by id desc limit 1").get(org, team);
  const pool = sqlite.query("select usd, owner, at from team_pools where org_id = ? and team = ?").get(org, team);
  const preview_sha256 = retirement && priced ? createHash("sha256").update(JSON.stringify([
    org, team, repos, days, cap, since, priced.micros, pool, prior, retirement.snapshot,
  ])).digest("hex") : null;
  const preview = { org, team, repos, days, usd: cap / 1e6, spent: priced ? priced.micros / 1e6 : null,
    reached: priced ? priced.micros >= cap : null, ...age, preview_sha256 };
  return { preview, retirement };
}

export function previewTeam(db: Db, org: string, team: string, usd: number, days: number, at = new Date(), inventory?: unknown) {
  return teamProposal(db, org, team, usd, days, at, inventory)?.preview ?? null;
}

/** The pools a repository draws on: one for each of its teams that has a team_pools row. */
function poolsFor(db: Db, org: string, repo: string | null): { team: string; name: string; micros: number; owner: string }[] {
  if (!repo) return [];
  return teamsOfRepo(db, org, repo).flatMap((team) => {
    const row = db.$client.query("select usd, owner from team_pools where org_id = ? and team = ?").get(org, team) as { usd: number; owner: string } | null;
    if (!row) return [];
    const name = db.select({ n: teams.name }).from(teams).where(and(eq(teams.orgId, org), eq(teams.id, team))).get()?.n ?? team;
    return [{ team, name, micros: Number(row.usd), owner: row.owner }];
  });
}

export function listCaps(db: Db, org: string, at = new Date()) {
  const rows = db.select().from(spendCaps).where(eq(spendCaps.orgId, org)).orderBy(spendCaps.scope, spendCaps.subject).all();
  return {
    month: month(at).since.slice(0, 7),
    reserved: openHolds(db, org, at).map((h) => ({ run_id: h.run_id, person: h.person, repo: h.repo, usd: dollars(h.micros) })),
    caps: rows.map((c) => {
      const s = c.subject === EACH ? null : spent(db, org, c.scope as CapScope, c.subject, at); // each one's own figure is their own row's
      return { scope: c.scope, subject: c.subject, usd: dollars(c.usdMicros), warn_pct: c.warnPct, spent_usd: s ? dollars(s.micros) : null, unpriced_runs: s ? s.unpriced : null, reached: s ? s.micros >= c.usdMicros : null, set_by: c.setBy, set_at: c.setAt };
    }),
  };
}

/** The caps one start falls under: the person's own or the one for each person, and every one its repository is in. */
function capsFor(db: Db, org: string, who: { person: string | null; repo: string | null }): { cap: Cap; subject: string }[] {
  const all = db.select().from(spendCaps).where(eq(spendCaps.orgId, org)).all(), out: { cap: Cap; subject: string }[] = [];
  if (all.length === 0) return out;
  const person = who.person?.toLowerCase(), repo = who.repo?.toLowerCase();
  if (person) {
    // a cap under any of the person's names holds them; the one for each person still holds a name that has none of its own, so a match never loosens a cap
    const names = namesOf(db, org, person), own = all.filter((c) => c.scope === "person" && c.subject !== EACH && names.includes(c.subject.toLowerCase()));
    const each = own.some((c) => c.subject.toLowerCase() === person) ? undefined : all.find((c) => c.scope === "person" && c.subject === EACH);
    out.push(...[...own, ...(each ? [each] : [])].map((cap) => ({ cap, subject: who.person! })));
  }
  if (repo) {
    const held = db.select({ p: projectRepos.projectId }).from(projectRepos).where(and(eq(projectRepos.orgId, org), sql`lower(${projectRepos.repo}) = ${repo}`)).all().map((x) => x.p);
    const own = all.filter((c) => c.scope === "project" && (c.subject === repo || held.includes(c.subject)));
    out.push(...own.map((cap) => ({ cap, subject: cap.subject })));
    const each = all.find((c) => c.scope === "project" && c.subject === EACH);
    if (each && own.length === 0) out.push({ cap: each, subject: repo });
  }
  return out;
}
export interface CapCheck { /** nothing is free now only because running parts of the same goal hold it */ wait?: boolean; org: string | null; /** what may still be spent, the least of the caps; null: no cap applies */ left_usd: number | null; /** why nothing may start */ stop: string | null; warnings: string[] }
export interface Who { person: string | null; repo: string | null; org?: string | null }
export interface Own { run?: string; group?: string }
/** A run that is about to spend. `group`: the goal it is a part of. `caller`: who asked, "run:<item>" for a run token. */
export interface Hold { run: string; usd: number | null; group?: string; caller?: string }
/** The group and the named run of a queue item, for a run token, which speaks for that item alone. A part's item carries its goal's change id. */
export function itemRun(db: Db, item: string): { group: string; named: string | null; org: string | null; repo: string | null; by: string | null } {
  const row = db.select({ change: queueItems.changeId, request: queueItems.request, org: queueItems.orgId, repo: queueItems.repo }).from(queueItems).where(eq(queueItems.id, item)).get();
  let rq: { run_id?: unknown; run?: unknown; resume?: { run_id?: unknown }; by?: unknown } | null = null;
  try { rq = JSON.parse(row?.request ?? "null"); } catch { /* an item whose request cannot be read names no run */ }
  const named = rq?.run_id ?? rq?.resume?.run_id ?? rq?.run;
  return { group: row?.change ? `change:${row.change}` : `item:${item}`, named: typeof named === "string" ? named : null, org: row?.org ?? null, repo: row?.repo ?? null, by: typeof rq?.by === "string" && rq.by ? rq.by : null };
}
/** Whether a caller other than the owner may hold under this run id. A run token: the run its item names, or one that no other caller holds or has
 *  reported. Any other token (item null): one that no other caller holds. */
export function mayHold(db: Db, caller: string, item: string | null, run: string): boolean {
  if (item !== null && itemRun(db, item).named === run) return true;
  return !db.select().from(budgetReservations).where(and(eq(budgetReservations.runId, run), ne(budgetReservations.caller, caller))).get() &&
    (item === null || !db.select({ r: runs.runId }).from(runs).where(and(eq(runs.runId, run), sql`coalesce(${runs.startedBy}, '') <> ${`queue:${item}`}`)).get());
}
/** What a start by this person in this repository may spend now, in plain sentences for the person who asked. With `hold`, the run is about to spend: what
 *  it is granted under its own limit `usd` is set aside in the same transaction, under the store's write lock on every Hub; with no limit nothing is
 *  set aside. `who.org`: the organisation of a run token's item, else the repository's. Asking again for
 *  the same run replaces its hold, so a repeated request sets nothing more aside. `own` leaves the asker's own holds out of a read. */
export function checkCaps(db: Db, who: Who, at = new Date(), hold?: Hold, own?: Own): CapCheck {
  if (!hold) return answer(db, who, at, own).out;
  const known = who.org ?? tenantOf(db, who.repo), group = hold.group ?? hold.run;
  if (known) memberNames(db, known); // reads this machine's code host login once, outside the lock
  return db.$client.transaction(() => {
    const { out, left } = answer(db, who, at, { run: hold.run, group });
    if (!out.org || out.stop !== null || !Number.isFinite(left)) return out;
    // a row of 0 sets nothing aside; it keeps the id the caller's, and a planning row keeps what it was granted to bound its settlement
    const granted = Math.floor(Math.min(left, hold.usd === null ? left : hold.usd * 1e6)), micros = hold.usd === null ? 0 : granted, since = month(at).since, seen = reportOf(db, out.org, hold.run);
    const row = { orgId: out.org, runId: hold.run, grp: group, caller: hold.caller ?? "owner", person: who.person?.toLowerCase() ?? null, repo: who.repo?.toLowerCase() ?? null,
      usdMicros: micros, seenMicros: hold.run.startsWith("plan-") ? granted : reportedMicros(seen), endedSeen: seen.find((x) => x.ended !== null)?.ended ?? null, month: since, createdAt: at.toISOString() };
    db.delete(budgetReservations).where(and(eq(budgetReservations.orgId, out.org), lt(budgetReservations.month, since), // a run still going keeps its hold
      notInArray(budgetReservations.runId, db.select({ r: runs.runId }).from(runs).where(and(eq(runs.orgId, out.org), isNull(runs.endedAt)))))).run();
    const freed = heldRows(db, out.org).filter((h) => h.released).map((h) => h.r.hold); // a released hold is dropped, so later reads do not walk it
    if (freed.length) db.delete(budgetReservations).where(and(eq(budgetReservations.orgId, out.org), inArray(budgetReservations.runId, freed))).run();
    db.insert(budgetReservations).values(row).onConflictDoUpdate({ target: [budgetReservations.orgId, budgetReservations.runId], set: row }).run();
    out.left_usd = Math.floor(granted / 10_000) / 100;
    return out;
  }).immediate();
}
/** What is free for the asker once every other grant is counted, and whether a refusal would end by waiting for its goal's running parts. */
function answer(db: Db, who: Who, at: Date, own?: Own): { out: CapCheck; left: number } {
  const r = weigh(db, who, at, { run: own?.run });
  if (r.out.stop !== null && own?.group && weigh(db, who, at, own).out.stop === null) r.out.wait = true;
  return r;
}
/** A goal's planning is no run, so no report ends its hold: it is settled to what the session cost, which then counts until the month ends. Any caller
 *  but the owner settles to no more than it was granted. */
export function settlePlanning(db: Db, run: string, caller: string, usd: number): void {
  const row = and(eq(budgetReservations.runId, run), eq(budgetReservations.caller, caller));
  if (!run.startsWith("plan-")) return;
  const micros = Math.round(usd * 1e6);
  if (usd > 0) db.update(budgetReservations).set({ usdMicros: caller === "owner" ? micros : sql`case when ${budgetReservations.seenMicros} < ${micros} then ${budgetReservations.seenMicros} else ${micros} end`, grp: run }).where(row).run();
  else db.delete(budgetReservations).where(row).run();
}
/** A read that does not depend on which repository is asked about. `each` reads every time; reachedRepos keeps what it read for its one pass. */
type Once = <T>(key: readonly unknown[], read: () => T) => T;
const each: Once = (_, read) => read();
/** left: micro-dollars the least of the caps still has free; Infinity when none applies. */
function weigh(db: Db, who: Who, at: Date, own?: Own, once: Once = each): { out: CapCheck; left: number } {
  const org = who.org ?? tenantOf(db, who.repo), out: CapCheck = { org, left_usd: null, stop: null, warnings: [] };
  if (!org) return { out, left: Infinity };
  const outside = once(["region", org], () => regionRefusal(db, org));
  if (outside) return { out: { ...out, left_usd: 0, stop: outside }, left: 0 };
  const holds = once(["holds", org], () => openHolds(db, org, at)), held = outstanding(holds, own);
  // a run that died without reporting its cost keeps its hold, since what it spent is unknown; the sentence says who can give it back and how
  const aside = (by: readonly Held[]): string => (by.length > 0 ? `, and ${money(sum(by))} more is set aside for runs that have not reported their cost, or was spent planning goals (${by.slice(0, 5).map((h) => h.run_id).join(", ")}${by.length > 5 ? ` and ${by.length - 5} more` : ""}). For one that will not report, an admin can release its hold: PUT /v1/org/caps with {"release": "<run id>"} (GET /v1/org/caps lists them)` : "");
  const over = new Date(month(at).until).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  let left = Infinity;
  for (const { cap, subject } of capsFor(db, org, who)) {
    const s = once(["spent", org, cap.scope, subject], () => spent(db, org, cap.scope as CapScope, subject, at)), mine = heldFor(db, org, cap.scope as CapScope, subject, held), promised = sum(mine), rest = cap.usdMicros - s.micros - promised, pct = cap.usdMicros > 0 ? Math.floor((s.micros / cap.usdMicros) * 100) : 100;
    left = Math.min(left, Math.max(0, rest));
    if (rest <= 0) out.stop ??= `${subject} has spent ${money(s.micros)} of the ${money(cap.usdMicros)} a month an admin of ${org} allows${aside(mine)}. It can start again ${promised > 0 ? "when those runs end, " : ""}on ${over}, or when an admin raises it`;
    else if (pct >= cap.warnPct) out.warnings.push(`${subject} has spent ${money(s.micros)} of the ${money(cap.usdMicros)} a month an admin of ${org} allows (${pct}%); ${money(rest)} is left until ${over}`);
    if (s.unpriced > 0) out.warnings.push(`${s.unpriced} of ${subject}'s runs this month have no price, so the true figure is higher than the one the cap is held against`);
  }
  const pools = poolsFor(db, org, who.repo);
  const covered = pools.length ? holds.filter((h) => h.live).map((h) => h.run_id) : [];
  for (const pool of pools) {
    const facts = once(["team", org, pool.team], () => teamFacts(db, org, pool.team, at, covered)), s = facts?.priced;
    if (!s || !Number.isSafeInteger(pool.micros) || pool.micros <= 0) {
      const named = facts?.uncertain.length ? ` The cost of ${facts.uncertain.join(", ")} is not fully known.` : "";
      out.stop ??= `The team ${pool.name} has incomplete spending or repository attribution.${named} Review the shared budget before starting more work.`;
      left = 0;
      continue;
    }
    const repos = db.select({ r: teamRepos.repo }).from(teamRepos).where(and(eq(teamRepos.orgId, org), eq(teamRepos.teamId, pool.team))).all().map((x) => x.r.toLowerCase());
    const mine = held.filter((h) => h.repo !== null && repos.includes(h.repo)), promised = sum(mine), rest = pool.micros - s.micros - promised;
    left = Math.min(left, Math.max(0, rest));
    if (rest <= 0) out.stop ??= `The team ${pool.name} has spent ${money(s.micros)} of its ${money(pool.micros)} shared budget for this month${aside(mine)}; its owner is ${pool.owner}, work can start again on ${over} or when an admin of ${org} raises it`;
  }
  if (Number.isFinite(left)) out.left_usd = Math.floor(left / 10_000) / 100;
  return { out, left };
}
/** The repositories with work in the queue that may not start now, each with why: their organisation is pinned to another region than this Hub's, or
 *  their project or team has reached its budget. Their items wait (routes/queue.ts lease). */
export function reachedRepos(sqlite: Database, at = new Date()): Map<string, "spend_cap" | "region_pin"> {
  const held = heldByRegion(sqlite), why = new Map<string, "spend_cap" | "region_pin">();
  if (!held.size && !sqlite.query("select 1 x from spend_caps where scope = 'project' limit 1").get() && !sqlite.query("select 1 x from team_pools limit 1").get()) return why;
  const db = dbOf(sqlite), waiting = sqlite.query("select distinct repo from queue_items where state = 'queued' and repo is not null").all() as { repo: string }[];
  // many repositories wait under one organisation, project and team: each of those is added up once in this pass, which only reads
  const read = new Map<string, unknown>();
  const once: Once = <T>(key: readonly unknown[], f: () => T): T => { const k = JSON.stringify(key); if (!read.has(k)) read.set(k, f()); return read.get(k) as T; };
  for (const { repo } of waiting) {
    if (held.size && held.has(tenantOf(db, repo) ?? "")) why.set(repo, "region_pin");
    else if (weigh(db, { person: null, repo }, at, undefined, once).out.stop !== null) why.set(repo, "spend_cap");
  }
  return why;
}
