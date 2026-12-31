// The estate: the versions each repository declares (read by the Hub from the checkouts on its machine, or put by the command from a checkout elsewhere)
// and the rules a person wrote about them.
// New file: no route owns what version each repository is on.
import { createHash, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { repoNameOf } from "../../../../../loki-ts/src/commands/holes.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { estateOf } from "../../../../../loki-ts/src/wide/estate.ts";
import { open as openWide } from "../../../../../loki-ts/src/wide/machine.ts";
import { load as loadWide } from "../../../../../loki-ts/src/wide/record.ts";
import { complies, startOf, type Rule } from "../../../../../loki-ts/src/wide/standing.ts";
import { ownerOrg, startRight, tenantOf } from "../../db/tenancy.ts";
import { rowTie } from "../../db/pg.ts";
import { listedRepos } from "../repos.ts";
import { TASK_MAX } from "../spawn.ts";
import { actorLabel } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { stoppedFor } from "../stopper.ts";
import { hubDeps } from "../wide_deps.ts";
import type { RouteCtx } from "./index.ts";
import { mutationAllowed } from "./memory.ts";
import { normRepo } from "./queue.ts";
import { switchOn } from "./switches.ts";

const KEY = /^(runtime|library|image):\S+$/;
const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, n) : "");
/** The text a yes to a start counts for: the words and the repositories. */
const shownOf = (s: { words: string; repos: string[] }): string => createHash("sha256").update(`${s.words}\n${s.repos.join("\n")}`).digest("hex");
type Row = { repo: string; key: string; value: string; evidence: string; at: string };
/** The row that keeps a repository in the list when it has no version, or not all of it was read. No rule names this key, so it meets none. */
const MARK = "repo:read";
/** The last reading of a checkout failed: what was read before stays, with what it could not read, and the repository says so. */
function markFailed(sqlite: Database, org: string, repo: string, at: string): void {
  sqlite.transaction(() => {
    if (sqlite.query("update estate_rows set value = 'failed', at = ? where org_id = ? and repo = ? and key = ?").run(at, org, repo, MARK).changes) return;
    sqlite.query("insert into estate_rows (org_id, repo, key, value, evidence, scan_id, at) values (?, ?, ?, 'failed', '', ?, ?)").run(org, repo, MARK, `scan-${randomBytes(8).toString("hex")}`, at);
  })();
}

/** Replaces what is kept for one repository; answers how many facts were kept. The command's put and the Hub's own reading both store here. */
function store(sqlite: Database, org: string, repo: string, facts: readonly unknown[], at: string): number {
  const scan = `scan-${randomBytes(8).toString("hex")}`;
  const kept = new Map<string, { value: string; evidence: string }>();
  let unread = "";
  for (const f of facts as Record<string, unknown>[]) {
    if (f?.["key"] === "repo:not-read") { unread = clip(f["evidence"], 500); continue; }
    const key = clip(f?.["key"], 300), value = clip(f?.["value"], 200), evidence = clip(f?.["evidence"], 500);
    if (KEY.test(key) && value && evidence) kept.set(key, { value, evidence });
  }
  sqlite.transaction(() => {
    sqlite.query("delete from estate_rows where org_id = ? and repo = ?").run(org, repo);
    const put = sqlite.query("insert into estate_rows (org_id, repo, key, value, evidence, scan_id, at) values (?, ?, ?, ?, ?, ?, ?)");
    for (const [key, f] of kept) put.run(org, repo, key, f.value, f.evidence, scan, at);
    if (kept.size === 0 || unread) put.run(org, repo, MARK, "read", unread, scan, at);
  })();
  return kept.size;
}

/** How old a reading of a checkout may get before the Hub reads it again. */
const READ_AGAIN_MS = 6 * 3_600_000;
/** What the Hub remembers between ticks: a folder's repository name, when it was last tried, and what was said. */
interface Reading { ctx: RouteCtx; names: Map<string, string>; tried: Map<string, number>; said: Set<string> }
const mounted = new WeakMap<object, Reading>();

/** The timer's own entry (app.ts): reads at most one listed repository of this machine, the one never read or read longest ago. */
export function estateTick(sqlite: Database, now: Date = new Date()): void {
  const m = mounted.get(sqlite);
  if (!m) return;
  readDue(m, sqlite, now);
  openByRule(m.ctx, sqlite);
}

function readDue(m: Reading, sqlite: Database, now: Date): void {
  const last = sqlite.query("select max(at) as at from estate_rows where org_id = ? and repo = ?");
  let due: { dir: string; org: string; repo: string; key: string; at: number } | null = null;
  for (const r of listedRepos(m.ctx.db)) {
    let name = m.names.get(r.realpath);
    if (name === undefined) m.names.set(r.realpath, (name = normRepo(repoNameOf(r.realpath, process.env))));
    const org = tenantOf(m.ctx.db, name) ?? ownerOrg(m.ctx.db) ?? "";
    const key = `${org}\n${name}`;
    const kept = (last.get(org, name) as { at: string | null }).at;
    const at = Math.max(kept ? Date.parse(kept) : 0, m.tried.get(key) ?? 0);
    if (now.getTime() - at >= READ_AGAIN_MS && (!due || at < due.at)) due = { dir: r.realpath, org, repo: name, key, at };
  }
  if (!due) return;
  m.tried.set(due.key, now.getTime());
  try {
    // a folder that cannot be listed must not read as a repository with no versions
    readdirSync(due.dir);
    store(sqlite, due.org, due.repo, estateOf(due.dir), now.toISOString());
    m.said.delete(due.key);
  } catch (e) {
    try { markFailed(sqlite, due.org, due.repo, now.toISOString()); } catch { /* the store did not answer: said below */ }
    if (m.said.has(due.key)) return;
    m.said.add(due.key);
    process.stderr.write(`loki-control: versions of ${due.repo} not read, what was read before stays: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

// ---- the change of a rule: opened by a person's Start, or by the rule itself once a person has started it and turned the switch on ----
/** The words are masked: they become the text of a run. */
const startFor = (rule: Rule, no: readonly string[]): { words: string; repos: string[] } => {
  const s = startOf(rule, no);
  return { words: maskForModel(s.words), repos: s.repos };
};
const rulesOf = (sqlite: Database, org: string) => sqlite.query("select id, kind, key, version, by from standing_rules where org_id = ? and removed_at is null order by key").all(org) as (Rule & { by: string })[];
/** How a row of estate_starts names a start the rule made itself. */
const BY_RULE = "the rule, turned on by ";
const RIGHT_LOST = "Loki did not open a change: the person who turned this on may no longer start work here. It waits for you.";
/** Once a rule has been started: the repositories below it that no start of this rule ever named. A rule opens a change for a repository once. */
function fellOf(sqlite: Database, org: string, rule: string, no: readonly string[]): string[] {
  const rows = sqlite.query("select repos, state from estate_starts where org_id = ? and rule_id = ?").all(org, rule) as { repos: string; state: string }[];
  if (!rows.some((r) => r.state === "started")) return [];
  const named = new Set(rows.flatMap((r) => JSON.parse(r.repos) as string[]));
  return no.filter((repo) => !named.has(repo));
}
const changeOf = (org: string, id: string | null) => (id ? loadWide({ id, org: null }) ?? loadWide({ id, org }) : null);
/** The change of this rule that is still going, if one is. */
function goingOf(sqlite: Database, org: string, rule: string): string | null {
  const before = sqlite.query(`select wide_id from estate_starts where org_id = ? and rule_id = ? and state = 'started' order by at desc, ${rowTie(sqlite)} desc limit 1`).get(org, rule) as { wide_id: string | null } | null;
  const going = changeOf(org, before?.wide_id ?? null);
  return going && going.stage !== "done" && going.stage !== "stopped" ? going.id : null;
}
function keepStart(sqlite: Database, org: string, rule: string, repos: readonly string[], by: string, state: "claimed" | "failed" | "refused", note: string | null): string {
  const id = `es-${randomBytes(8).toString("hex")}`;
  sqlite.query("insert into estate_starts (id, org_id, rule_id, wide_id, repos, by, at, state, note) values (?, ?, ?, null, ?, ?, ?, ?, ?)").run(id, org, rule, JSON.stringify(repos), by, new Date().toISOString(), state, note);
  return id;
}
function recordStart(ctx: RouteCtx, org: string, rule: Rule, result: "intent" | "ok" | "failed" | "refused"): void {
  const detail = JSON.stringify({ work: null, run: null, trace_id: traceOfAct(null, `estate.start:${rule.id}:${Date.now()}`) });
  audit(ctx.db, { kind: "estate.start", target: `${rule.key} ${rule.version}`, result, detail, org: org || undefined });
}
type Opening = { org: string; rule: Rule; s: { words: string; repos: string[] }; by: string; person: string; asker: { org: string; userId: string | null } | null };
/** The claim row is written before the change is opened, so a crash can lose a start and never makes two. */
function openChange(ctx: RouteCtx, sqlite: Database, o: Opening): { wide: string } | { going: string } | { long: string } {
  // the look and the claim are one step, so a second Hub on this store finds the row
  const claim = sqlite.transaction((): { row: string } | { going: string } | { long: string } => {
    const going = goingOf(sqlite, o.org, o.rule.id);
    if (going) return { going };
    if (o.by.startsWith(BY_RULE) && fellOf(sqlite, o.org, o.rule.id, o.s.repos).length < o.s.repos.length) return { going: o.rule.id };
    if (o.s.words.length > TASK_MAX) return { long: `The words name too many repositories for one change: more than ${TASK_MAX} characters.` };
    return { row: keepStart(sqlite, o.org, o.rule.id, o.s.repos, o.by, "claimed", null) };
  }).immediate();
  if (!("row" in claim)) return claim;
  const row = claim.row;
  recordStart(ctx, o.org, o.rule, "intent");
  let wide: string;
  try {
    const deps = hubDeps(ctx);
    // The driver of routes/wide.ts takes it from here.
    wide = openWide({ text: o.s.words, by: { kind: "person", id: o.person }, org: o.asker?.org ?? null, asker: o.asker?.userId ?? null, only: o.s.repos, signs: [], plan: {}, at: deps.now(), example: null }, deps).id;
  } catch (e) {
    sqlite.query("update estate_starts set state = 'failed', note = ? where id = ?").run(maskForModel(e instanceof Error ? e.message : String(e)).slice(0, 300), row);
    recordStart(ctx, o.org, o.rule, "failed");
    throw e;
  }
  sqlite.query("update estate_starts set state = 'started', wide_id = ? where id = ?").run(wide, row);
  recordStart(ctx, o.org, o.rule, "ok");
  return { wide };
}

/** May the person who turned the switch on still start work in every one of these repositories? The Hub's own owner may, in the owner's organisation. */
const mayStill = (ctx: RouteCtx, org: string, person: string | null, repos: readonly string[]): boolean =>
  !!person && (person === "owner" ? org === (ownerOrg(ctx.db) ?? "") : startRight(ctx.db, org, person, repos) === "ok");

/** At most one rule a tick. The switch, the stop, the person's right and the change still going are all read again before the change is opened. */
function openByRule(ctx: RouteCtx, sqlite: Database): void {
  // a Hub that other machines reach starts no run, so a change it opened by itself could never be built here
  if (ctx.act !== ctx.app) return;
  const distrusted = (repo: string): boolean =>
    !!sqlite.query("select 1 x from run_trust t join runs r on r.source_id = t.source_id and r.run_id = t.run_id where t.state = 'not_trusted' and lower(r.origin_repo) = ? limit 1").get(repo.toLowerCase());
  for (const { org } of sqlite.query("select distinct org_id as org from standing_rules where removed_at is null").all() as { org: string }[]) {
    if (!switchOn(sqlite, org, "estate") || stoppedFor(sqlite, { org })) continue;
    for (const rule of rulesOf(sqlite, org)) {
      // the first start of a rule is a person's
      if (!sqlite.query("select 1 x from estate_starts where org_id = ? and rule_id = ? and state = 'started' and substr(by, 1, ?) <> ? limit 1").get(org, rule.id, BY_RULE.length, BY_RULE)) continue;
      const facts = sqlite.query("select repo, value from estate_rows where org_id = ? and key = ? order by repo").all(org, rule.key) as { repo: string; value: string }[];
      const fell = fellOf(sqlite, org, rule.id, facts.filter((f) => complies(f.value, rule.version) === "no").map((f) => f.repo)).filter((repo) => (tenantOf(ctx.db, repo) ?? "") === org && !distrusted(repo));
      if (fell.length === 0 || goingOf(sqlite, org, rule.id)) continue;
      const set = sqlite.query("select by from org_switches where org_id = ? and name = 'estate'").get(org) as { by: string };
      const person = (sqlite.query("select detail from actions where kind = 'switch.estate_by' and org_id = ? order by id desc limit 1").get(org) as { detail: string | null } | null)?.detail?.replace(/, away$/, "") ?? null;
      const s = startFor(rule, fell), by = `${BY_RULE}${set.by}`;
      if (!mayStill(ctx, org, person, s.repos)) {
        keepStart(sqlite, org, rule.id, s.repos, by, "refused", RIGHT_LOST);
        recordStart(ctx, org, rule, "refused");
        return;
      }
      const owner = person === "owner";
      const got = openChange(ctx, sqlite, { org, rule, s, by, person: set.by, asker: owner ? null : { org, userId: person } });
      if ("long" in got) keepStart(sqlite, org, rule.id, s.repos, by, "failed", got.long.replace(/\.$/, ""));
      return;
    }
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  if (ctx.sqlite) mounted.set(ctx.sqlite, { ctx, names: new Map(), tried: new Map(), said: new Set() });
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  /** A person held to some repositories sees and changes only those. */
  const sees = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || a.repos === null || a.repos.includes(repo);
  };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 503 = 400) => c.json({ error, code }, status);
  const noStore = (c: Context) => bad(c, "This Hub cannot keep the estate.", "no_store", 503);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try {
      const v: unknown = JSON.parse(await c.req.text());
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch { return null; }
  };

  const mayStart = (): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (a.kind === "user" && !isAgentActor(a) && a.scopes.includes("work:start"));
  };
  /** What the rule did by itself, when its newest start was its own. The second sentence of an open change stands only while it can wait for a go. */
  const aloneOf = (org: string, row: { wide_id: string | null; state: string; by: string; note: string | null; repos: string }): string | null => {
    if (!row.by.startsWith(BY_RULE)) return null;
    if (row.state === "refused") return row.note;
    if (row.state === "claimed") return "Loki began to open a change and broke off. Look in Needs you; when no change stands there, start it here.";
    if (row.state === "failed") return `The change could not be opened: ${(row.note ?? "").replace(/\.$/, "")}.`;
    const n = (JSON.parse(row.repos) as string[]).filter(sees).length;
    if (row.state !== "started" || n === 0) return null;
    const stage = changeOf(org, row.wide_id)?.stage;
    const waits = stage === "scoping" || stage === "scope_waiting" || stage === "way_waiting";
    return `Loki opened the change for ${n} ${n === 1 ? "repository" : "repositories"} that fell below this rule.${waits ? " It waits for your go in Needs you." : ""}`;
  };
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite);
    const found = (sqlite.query("select repo, key, value, evidence, at from estate_rows where org_id = ? order by repo, key").all(org) as Row[]).filter((r) => sees(r.repo));
    const byRepo = new Map<string, { repo: string; facts: { key: string; value: string; evidence: string }[]; at: string; failed?: boolean; not_read?: string }>();
    for (const r of found) {
      const row = byRepo.get(r.repo) ?? { repo: r.repo, facts: [], at: r.at };
      if (r.key === MARK) {
        if (r.value === "failed") row.failed = true;
        if (r.evidence) row.not_read = r.evidence;
      } else {
        row.facts.push({ key: r.key, value: r.value, evidence: r.evidence });
        row.at = r.at; // when the versions shown were read, not when a later reading failed
      }
      byRepo.set(r.repo, row);
    }
    const rows = [...byRepo.values()];
    const standing = rulesOf(sqlite, org);
    const rules = standing.map((r) => {
      const judged = rows.map((x) => ({ repo: x.repo, is: complies(x.facts.find((f) => f.key === r.key)?.value ?? null, r.version) }));
      const no = judged.filter((j) => j.is === "no").map((j) => j.repo);
      const s = startFor(r, no);
      const newest = sqlite.query(`select wide_id, state, at, by, note, repos from estate_starts where org_id = ? and rule_id = ? order by at desc, ${rowTie(sqlite)} desc limit 1`).get(org, r.id) as { wide_id: string | null; state: string; at: string; by: string; note: string | null; repos: string } | null;
      const mine = !!newest && (JSON.parse(newest.repos) as string[]).every(sees); // its note can name a repository this reader may not see
      const started = newest ? { wide_id: newest.wide_id, state: newest.state, at: newest.at, by: newest.by, note: mine ? newest.note : null } : null;
      const can = { start: no.length > 0 && mayStart() };
      const fell = fellOf(sqlite, org, r.id, no), alone = newest && (mine || newest.state === "started") ? aloneOf(org, newest) : null;
      return { id: r.id, key: r.key, version: r.version, by: r.by, yes: judged.filter((j) => j.is === "yes").length, no: no.length, not_read: judged.filter((j) => j.is === "not read").length, names: { yes: judged.filter((j) => j.is === "yes").map((j) => j.repo), no, not_read: judged.filter((j) => j.is === "not read").map((j) => j.repo) }, ask: s.words, repos: s.repos, shown: shownOf(s), started, can, fell, alone };
    });
    const unopened = rows.filter((x) => x.failed && x.facts.length === 0).length, read = rows.length - unopened;
    const say = rows.length === 0
      ? "No repository has been read yet."
      : `${read} ${read === 1 ? "repository" : "repositories"} read, ${rules.length} ${rules.length === 1 ? "rule" : "rules"} standing.${unopened ? ` ${unopened} could not be read.` : ""}`;
    const a = currentActor();
    return { rules, rows, say, can: { rule: !a || a.kind === "owner" || (a.kind !== "service" && a.repos === null && a.scopes.includes("org:admin")) } };
  };

  /** Written down before and after. */
  const written = (kind: string, target: string, org: string, work: () => void): void => {
    const detail = JSON.stringify({ by: actorLabel(), trace_id: traceOfAct(null, `${kind}:${target}:${Date.now()}`) });
    const note = (result: "intent" | "ok" | "failed"): void => { audit(db, { kind, target, result, detail, org: org || undefined }); };
    note("intent");
    try { work(); } catch (e) { note("failed"); throw e; }
    note("ok");
  };

  app.get("/v1/estate", (c) => (ctx.sqlite ? c.json(answer(ctx.sqlite)) : noStore(c)));

  app.put("/v1/estate", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const b = await json(c);
    const repo = normRepo(clip(b?.["repo"], 200));
    const facts = b?.["facts"];
    if (!repo || !Array.isArray(facts)) return bad(c, "Name the repository and its facts.");
    if (!sees(repo)) return bad(c, "That repository is not one you can write.", "not_found", 404);
    // the owner's own runner scans repositories of other organisations too: their versions stand where their holes stand
    const a = currentActor(), org = !a || a.kind === "owner" ? tenantOf(db, repo) ?? orgOfCaller(sqlite) : orgOfCaller(sqlite);
    const kept = store(sqlite, org, repo, facts, new Date().toISOString());
    return c.json({ ...answer(sqlite), say: kept === 0 ? `Nothing about versions was read in ${repo}.` : `${kept} facts kept for ${repo}.` });
  });

  app.put("/v1/estate/rules", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    if (!person()) return bad(c, "A person writes a rule; an agent cannot.", "person_only", 403);
    const b = await json(c);
    const key = clip(b?.["key"], 300), version = clip(b?.["version"], 60);
    if (!KEY.test(key)) return bad(c, "A rule names runtime:, library: or image: and what it is about.");
    if (complies(version, version) !== "yes") return bad(c, "Give a version in numbers, such as 20 or 3.11.");
    const org = orgOfCaller(sqlite), now = new Date().toISOString();
    written("estate.rule", `${key} ${version}`, org, () => sqlite.transaction(() => {
      // One rule stands per key: a new one replaces the old.
      sqlite.query("update standing_rules set removed_at = ? where org_id = ? and key = ? and removed_at is null").run(now, org, key);
      sqlite.query("insert into standing_rules (id, org_id, kind, key, version, by, at, removed_at) values (?, ?, 'at_least', ?, ?, ?, ?, null)").run(`sr-${randomBytes(8).toString("hex")}`, org, key, version, actorLabel(), now);
    })());
    return c.json({ ...answer(sqlite), say: `The rule ${key} at least ${version} now stands.` });
  });

  app.post("/v1/estate/rules/:id/start", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const a = currentActor();
    if (!mayStart()) return bad(c, "A person with the right to start work does this.", "person_only", 403);
    if (ctx.act === ctx.app && !mutationAllowed(ctx, c)) return bad(c, "loopback JSON requests only", "loopback_only", 403);
    const org = orgOfCaller(sqlite), id = c.req.param("id");
    const rule = rulesOf(sqlite, org).find((r) => r.id === id);
    if (!rule) return bad(c, "There is no such rule.", "not_found", 404);
    const b = await json(c);
    const facts = sqlite.query("select repo, value from estate_rows where org_id = ? and key = ? order by repo").all(org, rule.key) as { repo: string; value: string }[];
    const s = startFor(rule, facts.filter((f) => sees(f.repo) && complies(f.value, rule.version) === "no").map((f) => f.repo));
    if (s.repos.length === 0) return c.json({ error: "Every repository read so far meets this rule.", code: "nothing_to_start" }, 409);
    if (b?.["yes"] !== true || b["shown"] !== shownOf(s)) return c.json({ error: "The text changed since it was shown. Read it again.", code: "text_changed" }, 409);
    if (stoppedFor(sqlite, { org })) return c.json({ error: "Everything is stopped, so nothing starts.", code: "stopped" }, 409);
    // a second press, or a second person, opens no second change while the one of this rule is still going
    const owner = !a || a.kind === "owner";
    const got = openChange(ctx, sqlite, { org, rule, s, by: actorLabel(), person: a?.label ?? actorLabel(), asker: owner ? null : { org: a.orgId, userId: a.userId ?? null } });
    if ("going" in got) return c.json({ error: "The change of this rule is still going. Finish or stop it first.", code: "already_started", wide_id: got.going }, 409);
    if ("long" in got) return bad(c, got.long, "too_long");
    const wide = got.wide;
    return c.json({ ...answer(sqlite), wide_id: wide, say: `The change is open for ${s.repos.length} ${s.repos.length === 1 ? "repository" : "repositories"}.` });
  });

  app.delete("/v1/estate/rules/:id", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    if (!person()) return bad(c, "A person removes a rule; an agent cannot.", "person_only", 403);
    const org = orgOfCaller(sqlite), id = c.req.param("id");
    const rule = sqlite.query("select key, version from standing_rules where org_id = ? and id = ? and removed_at is null").get(org, id) as { key: string; version: string } | null;
    if (!rule) return bad(c, "There is no such rule.", "not_found", 404);
    written("estate.rule_remove", `${rule.key} ${rule.version}`, org, () => {
      sqlite.query("update standing_rules set removed_at = ? where org_id = ? and id = ?").run(new Date().toISOString(), org, id);
    });
    return c.json({ ...answer(sqlite), say: `The rule ${rule.key} at least ${rule.version} is removed.` });
  });
}
