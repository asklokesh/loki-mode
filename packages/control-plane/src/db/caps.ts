// Spend caps an organisation's admin sets, per person and per project and calendar month (#862). New file: usage.ts adds up what was spent; nothing
// owned a limit. Loki has no limit of its own: with no cap set, nothing here ever stops or warns.
//
// The spend is the metering's (usage.ts usageOf): the priced dollars of the runs that started in the month. A run asks before it spends (GET /v1/caps/check,
// loki-ts e10ext/budget_cap.ts) and may then spend no more than what is left; the queue hands out no work of a project that has reached its cap.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { and, eq, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { actorOf } from "../../../../loki-ts/src/util/run_identity.ts";
import { dbOf, type Db } from "./migrate.ts";
import { identities, projectRepos, projects, runs, spendCaps, teamRepos, teams, users } from "./schema.ts";
import { listMembers, ownerOrg, tenantOf, TenancyError } from "./tenancy.ts";
import { previewAge } from "./prune.ts";
import { meterPeriod, usageOf } from "./usage.ts";

export const SCOPES_OF_CAPS = ["person", "project"] as const;
type CapScope = (typeof SCOPES_OF_CAPS)[number];
type Cap = typeof spendCaps.$inferSelect;
const EACH = "*", REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const refuse = (m: string): never => { throw new TenancyError(m); };
const dollars = (micros: number): number => Math.round(micros / 10_000) / 100;
const money = (micros: number): string => `$${(micros / 1e6).toFixed(2)}`;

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
// ---- Team pools: one monthly budget a team shares, with one owner (routes/team_pools.ts writes team_pools). The caps above stay as guards inside it.
/** The teams of the organisation a repository is in; it may be in several. */
export function teamsOfRepo(db: Db, org: string, repo: string): string[] {
  return db.select({ t: teamRepos.teamId }).from(teamRepos).where(and(eq(teamRepos.orgId, org), sql`lower(${teamRepos.repo}) = ${repo.toLowerCase()}`)).all().map((x) => x.t).sort();
}
/** What one team's repositories spent in the month, counted from the same run rows as spent(). */
export function teamSpent(db: Db, org: string, team: string, at: Date): { micros: number; unpriced: number } {
  const ofTeam = sql`lower(${runs.originRepo}) in (select lower(${teamRepos.repo}) from ${teamRepos} where ${teamRepos.orgId} = ${org} and ${teamRepos.teamId} = ${team})`;
  return total(usageOf(db, and(inMonth(org, at), ofTeam)!));
}
function teamFacts(db: Db, org: string, team: string, at: Date) {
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
  const uncertainSpend = !incomplete && sqlite.query(`
    select 1 from runs where org_id = ?
      and lower(origin_repo) in (select lower(repo) from team_repos where org_id = ? and team_id = ?)
      and ((started_at >= ? and started_at < ?) <>
          (julianday(started_at) >= julianday(?) and julianday(started_at) < julianday(?))
        or (started_at >= ? and started_at < ? and
            (tampered <> 0 or conflict <> 0 or cost_usd is null or cost_usd < 0 or cost_usd > 9007199254 or
             measured_sessions <> total_sessions)))
    limit 1`).get(org, org, team, since, until, since, until, since, until);
  const spend = incomplete || uncertainSpend ? null : teamSpent(db, org, team, at);
  const priced = spend && Number.isSafeInteger(spend.micros) && !spend.unpriced ? spend : null;
  return { incomplete, priced, since, repos: repos.map(r => r.repo) };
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
export interface CapCheck { org: string | null; /** what may still be spent, the least of the caps; null: no cap applies */ left_usd: number | null; /** why nothing may start */ stop: string | null; warnings: string[] }
/** What a start by this person in this repository may spend now, in plain sentences for the person who asked. */
export function checkCaps(db: Db, who: { person: string | null; repo: string | null }, at = new Date()): CapCheck {
  const org = tenantOf(db, who.repo), out: CapCheck = { org, left_usd: null, stop: null, warnings: [] };
  if (!org) return out;
  const over = new Date(month(at).until).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  let left = Infinity;
  for (const { cap, subject } of capsFor(db, org, who)) {
    const s = spent(db, org, cap.scope as CapScope, subject, at), rest = cap.usdMicros - s.micros, pct = cap.usdMicros > 0 ? Math.floor((s.micros / cap.usdMicros) * 100) : 100;
    left = Math.min(left, Math.max(0, rest));
    if (rest <= 0) out.stop ??= `${subject} has spent ${money(s.micros)} of the ${money(cap.usdMicros)} a month an admin of ${org} allows. It can start again on ${over}, or when an admin raises it`;
    else if (pct >= cap.warnPct) out.warnings.push(`${subject} has spent ${money(s.micros)} of the ${money(cap.usdMicros)} a month an admin of ${org} allows (${pct}%); ${money(rest)} is left until ${over}`);
    if (s.unpriced > 0) out.warnings.push(`${s.unpriced} of ${subject}'s runs this month have no price, so the true figure is higher than the one the cap is held against`);
  }
  for (const pool of poolsFor(db, org, who.repo)) {
    const s = teamFacts(db, org, pool.team, at)?.priced;
    if (!s || !Number.isSafeInteger(pool.micros) || pool.micros <= 0) {
      out.stop ??= `The team ${pool.name} has incomplete spending or repository attribution. Review the shared budget before starting more work.`;
      left = 0;
      continue;
    }
    const rest = pool.micros - s.micros;
    left = Math.min(left, Math.max(0, rest));
    if (rest <= 0) out.stop ??= `The team ${pool.name} has spent ${money(s.micros)} of its ${money(pool.micros)} shared budget for this month; its owner is ${pool.owner}, work can start again on ${over} or when an admin of ${org} raises it`;
  }
  if (Number.isFinite(left)) out.left_usd = Math.floor(left / 10_000) / 100;
  return out;
}
/** The repositories with work in the queue whose project or team has reached its budget, so their items wait (routes/queue.ts lease). */
export function reachedRepos(sqlite: Database, at = new Date()): string[] {
  if (!sqlite.query("select 1 x from spend_caps where scope = 'project' limit 1").get() && !sqlite.query("select 1 x from team_pools limit 1").get()) return [];
  const db = dbOf(sqlite), waiting = sqlite.query("select distinct repo from queue_items where state = 'queued' and repo is not null").all() as { repo: string }[];
  return waiting.map((r) => r.repo).filter((repo) => checkCaps(db, { person: null, repo }, at).stop !== null);
}
