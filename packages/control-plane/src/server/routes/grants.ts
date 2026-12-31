// 13.3.0 grants: what a person has allowed a goal's runs to do alone, for a while, in named places. Raw SQL on the `grants` table (drizzle 0030).
// A host row (13.53.0) lets the sessions of one repository reach one host until a day a person chose; its reason and its giver's key are in the audit rows the give writes.
// Give and take-back are for a person only: a run token, an agent credential or a service token (kind "service") never makes, widens or renews one.
import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { GRANT_ACTION_RE, HOST_REACH, PACKAGE_TARGET_RE, actWords, askWords, covers, grantLimit, hostRefusal, neverGranted, type Act, type Grant, type GrantAnswer, type Widen } from "../../../../../loki-ts/src/util/grants.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import type { RiskTier } from "../../../../../loki-ts/src/util/check_result.ts";
import { startRight, tenantOf } from "../../db/tenancy.ts";
import { repoDataClass } from "../repo_level.ts";
import { currentActor } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import { personKey } from "../auth.ts";
import { stoppedFor } from "../stopper.ts";
import type { RouteCtx } from "./index.ts";
import { goalWords } from "./programs.ts";
import { ownerHere } from "./work.ts";
import { sameOrigin } from "./session_control.ts";

interface Row { id: string; org_id: string | null; goal: string; actions: string; repos: string; targets: string; until: string; limit_count: number; limit_usd: number | null; used_count: number; used_usd: number; given_by: string; given_at: string; taken_back_at: string | null; taken_back_by: string | null }
const list = (s: string): string[] => { try { const v = JSON.parse(s) as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
const toGrant = (r: Row): Grant => ({ id: r.id, org_id: r.org_id, goal: r.goal, actions: list(r.actions), repos: list(r.repos), targets: list(r.targets), until: r.until, limit: r.limit_count, limit_usd: r.limit_usd, used: r.used_count, used_usd: r.used_usd, given_by: r.given_by, given_at: r.given_at, taken_back_at: r.taken_back_at, taken_back_by: r.taken_back_by });
const strings = (v: unknown, max: number): string[] | null => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200) ? (v as string[]) : null;
const DAY = 86_400_000;
const HOST_ACTIONS = JSON.stringify([HOST_REACH]);
const REPO_NAME = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/;
const WHY = "; why: ";
const WIDEN: readonly string[] = ["this_act", "this_repository", "this_goal"] satisfies Widen[];

export function mount(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite!;
  /** The organisation a grant for this repository belongs to, and the one a check of it is held to: a person's own; a run token's, that of the queue item it was
   *  made for (its actor names no organisation); for the owner, whose runs are of every organisation, the repository's. */
  const orgOf = (repo: string): string | null => {
    const a = currentActor();
    if (!a || a.kind === "owner") return tenantOf(ctx.db, repo);
    if (a.orgId) return a.orgId;
    return a.item ? (sqlite.query("select org_id o from queue_items where id = ?").get(a.item) as { o: string | null } | null)?.o ?? tenantOf(ctx.db, null) : null;
  };
  /** What a list or a take-back may touch: the owner, every organisation, as in the rest of the Hub; anyone else, their own. */
  const held = (): { sql: string; args: string[] } => {
    const a = currentActor();
    return !a || a.kind === "owner" ? { sql: "1 = 1", args: [] } : { sql: "org_id = ?", args: [a.orgId] };
  };
  const personOnly = (c: Context, what: string): Response | null => {
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    const a = currentActor();
    if (a && (a.kind === "owner" || a.kind === "user")) return null;
    audit(ctx.db, { kind: `grant.${what}`, target: "-", result: "refused", detail: "person_only" });
    return c.json({ error: "only a person can do this; a run, an agent or a service cannot", code: "person_only" }, 403);
  };
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    const b: unknown = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") ? await c.req.json().catch(() => null) : null;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  };
  /** A person held to some repositories sees and takes back only what is for those. */
  const sees = (r: Row): boolean => {
    const a = currentActor(), own = a?.kind === "user" ? a.repos : null;
    return !own || list(r.repos).every((x) => own.includes(x.toLowerCase()));
  };
  const mine = (id: string): Row | null => { const h = held(), r = sqlite.query(`select * from grants where id = ? and ${h.sql}`).get(id, ...h.args) as Row | null; return r && sees(r) ? r : null; };

  /** A host row's reason, from the audit row the give wrote. A press from away gets ", away" behind the detail (audit.ts). */
  const whyOf = (id: string): string | null => {
    const d = (sqlite.query("select detail d from actions where kind = 'grant.give' and target = ? order by id limit 1").get(id) as { d: string | null } | null)?.d ?? "";
    const at = d.indexOf(WHY);
    return at < 0 ? null : d.slice(at + WHY.length).replace(/, away$/, "");
  };
  const shown = (r: Row): Grant => (r.actions === HOST_ACTIONS ? { ...toGrant(r), why: whyOf(r.id) } : toGrant(r));
  /** May this person still start work in this repository? Anything that cannot be read says no. */
  const mayStill = (org: string | null, person: string, repo: string): boolean => {
    try { return startRight(ctx.db, org ?? "", person, [repo]) === "ok"; } catch { return false; }
  };
  /** The rows of this repository and organisation that stand now and whose giver may still start work; a giver who may not is written down once a day. */
  const liveHosts = (org: string | null, repo: string): (Row & { host: string })[] => {
    const now = new Date(), day = now.toISOString().slice(0, 10);
    const rows = sqlite.query("select * from grants where actions = ? and org_id is ? and taken_back_at is null order by given_at desc, id desc").all(HOST_ACTIONS, org) as Row[];
    return rows.flatMap((r) => {
      const host = list(r.targets)[0];
      if (!host || !list(r.repos).some((x) => x.toLowerCase() === repo.toLowerCase()) || !(Date.parse(r.until) > now.getTime())) return [];
      // given_by is a label a person reads; the key the members table knows is in the row the give wrote beside it
      const by = (sqlite.query("select detail d from actions where kind = 'grant.by' and target = ? order by id limit 1").get(r.id) as { d: string | null } | null)?.d?.replace(/, away$/, "");
      if (by && mayStill(r.org_id, by, repo)) return [{ ...r, host }];
      if (!sqlite.query("select 1 x from actions where kind = 'grant.host' and target = ? and ts >= ? limit 1").get(r.id, day))
        audit(ctx.db, { kind: "grant.host", target: r.id, result: "left_out", org: r.org_id, detail: `${host}; ${repo}; ${r.given_by} may no longer start work` });
      return [];
    });
  };
  /** The give of a host row. A person pressed: personOnly has run. */
  const giveHost = (c: Context, b: Record<string, unknown>): Response => {
    const bad = (m: string) => c.json({ error: m, code: "refused" }, 400);
    const only = (v: unknown): string => (Array.isArray(v) && v.length === 1 && typeof v[0] === "string" ? v[0].trim() : "");
    if (only(b["actions"]) !== HOST_REACH) return bad("Allow a host by itself.");
    const repo = only(b["repos"]), host = only(b["targets"]).toLowerCase(), why = typeof b["why"] === "string" ? b["why"].trim() : "", until = typeof b["until"] === "string" ? Date.parse(b["until"]) : NaN;
    if (repo.length > 200 || !REPO_NAME.test(repo)) return bad("Name one repository as owner/name; a wildcard is never allowed.");
    const no = hostRefusal(host); if (no) return bad(no);
    if (!why || why.length > 500) return bad("Say why, in a few words. The reason is kept with your name.");
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now) return bad("until must be a time in the future");
    if (until > now + 90 * DAY) return bad("until must be within 90 days");
    const a = currentActor(), org = orgOf(repo), home = tenantOf(ctx.db, repo), key = personKey(a);
    if (a?.kind === "user" && home !== null && home !== org) return bad("That repository is not one of your organisation.");
    if (!mayStill(org, key, repo)) return bad("A person who may start work on this Hub allows a host.");
    const day = new Date(until).toISOString(), by = a?.label ?? "unknown";
    return sqlite.transaction((): Response => {
      const have = liveHosts(org, repo).find((r) => r.host === host);
      if (have) return c.json({ ok: true, grant: shown(have), note: `This host is already allowed for ${repo} until ${have.until.slice(0, 10)}.` });
      const id = `gr_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      sqlite.query("insert into grants (id, org_id, goal, actions, repos, targets, until, limit_count, limit_usd, used_count, used_usd, given_by, given_at) values (?, ?, '', ?, ?, ?, ?, 0, null, 0, 0, ?, ?)")
        .run(id, org, HOST_ACTIONS, JSON.stringify([repo]), JSON.stringify([host]), day, by, new Date(now).toISOString());
      recordAction(sqlite, { kind: "grant.give", target: id, result: "ok", org, detail: `${HOST_REACH} ${host}; ${repo}; until ${day}${WHY}${why}` });
      recordAction(sqlite, { kind: "grant.by", target: id, result: "ok", org, detail: key });
      return c.json({ ok: true, grant: shown(mine(id)!) });
    }).immediate();
  };

  /** The questions of a goal nobody has answered: the newest of each, unless a grant given after it covers the act (one whose uses are spent since was still an answer). */
  const askedFor = (goal: string, rows: Row[]) => {
    const h = held(), now = new Date();
    const asks = sqlite.query(`select ts, detail, org_id from actions where ${h.sql} and kind = 'grant.asked' and target = ? order by id`).all(...h.args, goal) as { ts: string; detail: string | null; org_id: string | null }[];
    const own = currentActor(), repos = own?.kind === "user" ? own.repos : null;
    const newest = new Map(asks.map((q) => [`${q.org_id ?? ""} ${(q.detail ?? "").replace(/, away$/, "")}`, q]));
    return [...newest.values()].flatMap((q) => {
      const [action = "", repo = "", ...rest] = (q.detail ?? "").replace(/, away$/, "").split("; ");
      const t = rest.join("; "), act = { goal, action, repo, target: t === "-" || t === "" ? null : t };
      if (repos && !repos.includes(repo.toLowerCase())) return [];
      if (rows.some((r) => r.org_id === q.org_id && r.given_at > q.ts && covers({ ...toGrant(r), used: 0, used_usd: 0 }, act, now) === null)) return [];
      return [{ action, repo, target: act.target, at: q.ts, ask: `Loki asks: may it ${actWords(act)}? Asked ${q.ts.slice(0, 10)}.` }];
    });
  };

  ctx.app.get("/v1/grants", (c) => {
    const repo = (c.req.query("host_repo") ?? "").trim().toLowerCase();
    if (repo) {
      const h = held();
      const rows = sqlite.query(`select * from grants where ${h.sql} and actions = ? order by given_at desc, id desc`).all(...h.args, HOST_ACTIONS) as Row[];
      return c.json({ grants: rows.filter((r) => sees(r) && list(r.repos).some((x) => x.toLowerCase() === repo)).map(shown) });
    }
    const goal = (c.req.query("goal") ?? "").trim().slice(0, 200), h = held();
    const rows = sqlite.query(`select * from grants where ${h.sql}${goal ? " and goal = ?" : ""} order by given_at desc, id desc`).all(...h.args, ...(goal ? [goal] : [])) as Row[];
    const words = ownerHere(ctx, c) ? goalWords(ctx.db, ctx.repoDir) : () => null; // the goal's own words are of this machine, so its owner alone reads them
    return c.json({ grants: rows.filter(sees).map((r) => ({ ...shown(r), goal_words: words(r.goal) })), ...(goal ? { asked: askedFor(goal, rows) } : {}) });
  });

  ctx.app.post("/v1/grants", async (c) => {
    const no = personOnly(c, "give"); if (no) return no;
    const b = await body(c); if (!b) return c.json({ error: "a JSON object is required" }, 400);
    if (Array.isArray(b["actions"]) && b["actions"].includes(HOST_REACH)) return giveHost(c, b);
    const actions = strings(b["actions"], 20), repos = strings(b["repos"], 50);
    let targets = strings(b["targets"] ?? [], 50);
    const widen = b["widen"] === undefined ? null : String(b["widen"]);
    const goal = typeof b["goal"] === "string" ? b["goal"].trim() : "", until = typeof b["until"] === "string" ? Date.parse(b["until"]) : NaN;
    const limit = widen === "this_act" ? 1 : Number(b["limit"]), usd = b["limit_usd"] === undefined || b["limit_usd"] === null ? null : Number(b["limit_usd"]);
    const bad = (m: string) => c.json({ error: m, code: "refused" }, 400);
    if (widen !== null && !WIDEN.includes(widen)) return bad("widen must be this_act, this_repository or this_goal");
    if (!goal || goal.length > 200) return bad("goal is required");
    if (!actions || actions.length === 0) return bad("actions must be a list of at least one action");
    if (!repos || repos.length === 0 || repos.some((r) => r.includes("*"))) return bad("repos must name each repository; a wildcard is never allowed");
    if (!targets) return bad("targets must be a list of names");
    if (widen === "this_act") {
      if (actions.length !== 1 || repos.length !== 1) return bad("Only this once covers one action in one repository.");
      if (actions[0] === "package.add" && !(targets.length === 1 && PACKAGE_TARGET_RE.test(targets[0]!))) return bad("Name the package as ecosystem:name, such as npm:left-pad.");
      if (actions[0] === "pr.open") targets = []; // a pull request has no target, so a grant that named one would never cover it
      else if (targets.length !== 1) return bad("Only this once needs the one target.");
    } else if (widen !== null) {
      if (widen === "this_repository" && repos.length !== 1) return bad("For this repository covers one repository.");
      targets = [];
    }
    for (const x of actions) {
      if (!GRANT_ACTION_RE.test(x)) return bad(`the action ${x.slice(0, 60)} is not one a grant can cover`);
      const n = neverGranted({ action: x }); if (n) return bad(n);
    }
    for (const t of actions.every((x) => x === "package.add") ? [] : targets) { const n = neverGranted({ action: "pr.open", environment: t }); if (n) return bad(`target ${t.slice(0, 60)}: ${n}`); }
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now) return bad("until must be a time in the future");
    if (until > now + 90 * DAY) return bad("until must be within 90 days");
    if (!Number.isInteger(limit) || limit < 1) return bad("limit must be at least 1");
    if (usd !== null && (!Number.isFinite(usd) || usd < 0)) return bad("limit_usd must be a number of dollars, 0 or more");
    const org = orgOf(repos[0]!);
    if (repos.some((r) => orgOf(r) !== org)) return bad("the repositories belong to more than one organisation; give one grant for each");
    const id = `gr_${randomUUID().replace(/-/g, "").slice(0, 16)}`, a = currentActor();
    sqlite.query("insert into grants (id, org_id, goal, actions, repos, targets, until, limit_count, limit_usd, used_count, used_usd, given_by, given_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)")
      .run(id, org, goal, JSON.stringify(actions), JSON.stringify(repos), JSON.stringify(targets), new Date(until).toISOString(), limit, usd, a?.label ?? "unknown", new Date(now).toISOString());
    audit(ctx.db, { kind: "grant.give", target: id, result: "ok", org, detail: `goal ${goal}; ${actions.join(", ")}; ${repos.join(", ")}; until ${new Date(until).toISOString()}; ${limit} uses${widen ? `; ${widen}` : ""}` });
    return c.json({ ok: true, grant: toGrant(mine(id)!) });
  });

  ctx.app.post("/v1/grants/check", async (c) => {
    const b = await body(c); if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const str = (k: string): string => (typeof b[k] === "string" ? (b[k] as string).slice(0, 300) : "");
    const act: Act = { goal: str("goal"), action: str("action"), repo: str("repo"), target: str("target") || null, environment: str("environment") || null, usd: typeof b["usd"] === "number" && Number.isFinite(b["usd"]) && b["usd"] > 0 ? b["usd"] : 0, run: str("run") || undefined, agent: str("agent") || undefined, tier: (["low", "medium", "high"] as const).find((t: RiskTier) => t === str("tier")) };
    const refuse = (why: string): Response => c.json({ allowed: false, why, ask: askWords({ ...act, repo: "" }, why) } satisfies GrantAnswer);
    if (!act.goal || !act.action || !act.repo) return refuse("the request did not name a goal, an action and a repository");
    const never = neverGranted({ action: act.action, environment: `${act.environment ?? ""} ${act.action === "package.add" ? "" : act.target ?? ""}` }); if (never) return refuse(never); // a target may be the one that says production; a package name (npm:jsonwebtoken) is no place
    const org = orgOf(act.repo), now = new Date();
    // the class is named only to the organisation the repository belongs to
    const limited = grantLimit(repoDataClass(ctx, act.repo), act);
    if (limited) {
      const why = org === tenantOf(ctx.db, act.repo) ? limited : "this repository does not allow it";
      recordAction(sqlite, { kind: "grant.refused", target: act.goal, result: "refused", detail: `${act.action}; ${act.repo}; run ${act.run ?? "-"}; ${why}`, org });
      return refuse(why);
    }
    const detail = `${act.action}${act.target ? ` ${act.target}` : ""}; ${act.repo}; run ${act.run ?? "-"}; agent ${act.agent ?? "-"}`;
    // one immediate transaction: the use is counted and the audit row written together, so two runs cannot both take the last use
    const answer = sqlite.transaction((): GrantAnswer => {
      if (stoppedFor(sqlite, { org, run: act.run, goal: act.goal })) return { allowed: false, why: "a person stopped this work", ask: `Loki wants to ${actWords(act)}, and a person stopped this work. It waits until a person lifts the stop.` };
      const rows = sqlite.query("select * from grants where goal = ? and org_id is ? order by given_at, id").all(act.goal, org) as Row[];
      let why = "no grant for this goal";
      for (const r of rows) {
        // a run that stopped and goes on asks again for the same pull request: that is the use already counted, not another one
        const again = !!act.run && !!sqlite.query("select 1 x from actions where kind = 'grant.used' and target = ? and (detail = ? or detail = ?) limit 1").get(r.id, detail, `${detail}, away`);
        const no = covers(again ? { ...toGrant(r), used: 0, used_usd: 0 } : toGrant(r), act, now);
        if (no) { why = `the grant ${r.id} does not cover it: ${no}`; continue; }
        if (again) return { allowed: true, grant: r.id };
        sqlite.query("update grants set used_count = used_count + 1, used_usd = used_usd + ? where id = ?").run(act.usd ?? 0, r.id);
        recordAction(sqlite, { kind: "grant.used", target: r.id, result: "ok", detail, org });
        return { allowed: true, grant: r.id };
      }
      if (rows.length === 0) return { allowed: false, why, ask: askWords(act, why), code: "no_grants" }; // nobody set a limit: the caller goes on as its policy says, so nothing is open to answer
      // asked once: the question is kept as a row, and the goal's page shows it until a person answers it; a refusal after that answer is a new question
      const asked = redactSecrets(`${act.action}; ${act.repo}; ${act.target ?? "-"}`);
      if (!sqlite.query("select 1 x from actions where kind = 'grant.asked' and target = ? and org_id is ? and (detail = ? or detail = ?) and ts >= ? limit 1").get(act.goal, org, asked, `${asked}, away`, rows.at(-1)!.given_at))
        recordAction(sqlite, { kind: "grant.asked", target: act.goal, result: "open", detail: asked, org });
      return { allowed: false, why, ask: askWords(act, why) };
    }).immediate();
    return c.json(answer);
  });

  // What a run asks before a stage: the hosts that stand for this repository now.
  ctx.app.post("/v1/grants/hosts", async (c) => {
    const b = await body(c); if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const repo = typeof b["repo"] === "string" ? b["repo"].trim() : "";
    if (repo.length > 200 || !REPO_NAME.test(repo)) return c.json({ error: "repo must be owner/name", code: "refused" }, 400);
    if (grantLimit(repoDataClass(ctx, repo), { action: HOST_REACH })) return c.json({ hosts: [] });
    return c.json({ hosts: liveHosts(orgOf(repo), repo).map((r) => ({ host: r.host, by: r.given_by, until: r.until, grant: r.id })) });
  });

  ctx.app.post("/v1/grants/:id/take-back", (c) => {
    const no = personOnly(c, "take-back"); if (no) return no;
    const id = c.req.param("id"), r = mine(id);
    if (!r) return c.json({ error: "no such grant", code: "not_found" }, 404);
    if (r.taken_back_at) return c.json({ ok: true, grant: shown(r) });
    sqlite.query("update grants set taken_back_at = ?, taken_back_by = ? where id = ?").run(new Date().toISOString(), currentActor()?.label ?? "unknown", id);
    audit(ctx.db, { kind: "grant.take-back", target: id, result: "ok", org: r.org_id, detail: r.actions === HOST_ACTIONS ? `${HOST_REACH} ${list(r.targets)[0] ?? ""}; ${list(r.repos)[0] ?? ""}` : `goal ${r.goal}` });
    return c.json({ ok: true, grant: shown(mine(id)!) });
  });
}
