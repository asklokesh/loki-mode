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
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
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

const KEY = /^(runtime|library|image):\S+$/;
const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, n) : "");
/** The text a yes to a start counts for: the words and the repositories. */
const shownOf = (s: { words: string; repos: string[] }): string => createHash("sha256").update(`${s.words}\n${s.repos.join("\n")}`).digest("hex");
type Row = { repo: string; key: string; value: string; evidence: string; at: string };

/** Replaces what is kept for one repository; answers how many facts were kept. The command's put and the Hub's own reading both store here. */
function store(sqlite: Database, org: string, repo: string, facts: readonly unknown[], at: string): number {
  const scan = `scan-${randomBytes(8).toString("hex")}`;
  const kept = new Map<string, { value: string; evidence: string }>();
  for (const f of facts as Record<string, unknown>[]) {
    const key = clip(f?.["key"], 300), value = clip(f?.["value"], 200), evidence = clip(f?.["evidence"], 500);
    if (KEY.test(key) && value && evidence) kept.set(key, { value, evidence });
  }
  sqlite.transaction(() => {
    sqlite.query("delete from estate_rows where org_id = ? and repo = ?").run(org, repo);
    const put = sqlite.query("insert into estate_rows (org_id, repo, key, value, evidence, scan_id, at) values (?, ?, ?, ?, ?, ?, ?)");
    for (const [key, f] of kept) put.run(org, repo, key, f.value, f.evidence, scan, at);
  })();
  return kept.size;
}

/** How old a reading of a checkout may get before the Hub reads it again. */
const READ_AGAIN_MS = 6 * 3_600_000;
/** What the Hub remembers between ticks: a folder's repository name, when it was last tried (a repository with no facts keeps no row), and what was said. */
interface Reading { ctx: RouteCtx; names: Map<string, string>; tried: Map<string, number>; said: Set<string> }
const mounted = new WeakMap<object, Reading>();

/** The timer's own entry (app.ts): reads at most one listed repository of this machine, the one never read or read longest ago. */
export function estateTick(sqlite: Database, now: Date = new Date()): void {
  const m = mounted.get(sqlite);
  if (!m) return;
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
    if (m.said.has(due.key)) return;
    m.said.add(due.key);
    process.stderr.write(`loki-control: versions of ${due.repo} not read, what was read before stays: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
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
  /** The words are masked: they become the text of a run. */
  const startFor = (rule: Rule, no: readonly string[]): { words: string; repos: string[] } => {
    const s = startOf(rule, no);
    return { words: maskForModel(s.words), repos: s.repos };
  };
  const rulesOf = (sqlite: Database, org: string) => sqlite.query("select id, kind, key, version, by from standing_rules where org_id = ? and removed_at is null order by key").all(org) as (Rule & { by: string })[];
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite);
    const found = (sqlite.query("select repo, key, value, evidence, at from estate_rows where org_id = ? order by repo, key").all(org) as Row[]).filter((r) => sees(r.repo));
    const byRepo = new Map<string, { repo: string; facts: { key: string; value: string; evidence: string }[]; at: string }>();
    for (const r of found) {
      const row = byRepo.get(r.repo) ?? { repo: r.repo, facts: [], at: r.at };
      row.facts.push({ key: r.key, value: r.value, evidence: r.evidence });
      byRepo.set(r.repo, row);
    }
    const rows = [...byRepo.values()];
    const standing = rulesOf(sqlite, org);
    const rules = standing.map((r) => {
      const judged = rows.map((x) => ({ repo: x.repo, is: complies(x.facts.find((f) => f.key === r.key)?.value ?? null, r.version) }));
      const no = judged.filter((j) => j.is === "no").map((j) => j.repo);
      const s = startFor(r, no);
      const started = sqlite.query("select wide_id, state, at, by, note from estate_starts where org_id = ? and rule_id = ? order by at desc limit 1").get(org, r.id) as { wide_id: string | null; state: string; at: string; by: string; note: string | null } | null;
      const can = { start: no.length > 0 && mayStart() };
      const last = sqlite.query("select repos from estate_starts where org_id = ? and rule_id = ? and state = 'started' order by at desc limit 1").get(org, r.id) as { repos: string } | null;
      const then = last ? (JSON.parse(last.repos) as string[]) : null;
      const fell = then ? no.filter((repo) => !then.includes(repo)) : [];
      return { id: r.id, key: r.key, version: r.version, by: r.by, yes: judged.filter((j) => j.is === "yes").length, no: no.length, not_read: judged.filter((j) => j.is === "not read").length, ask: s.words, repos: s.repos, shown: shownOf(s), started, can, fell };
    });
    const say = rows.length === 0
      ? "No repository has been read yet."
      : `${rows.length} ${rows.length === 1 ? "repository" : "repositories"} read, ${rules.length} ${rules.length === 1 ? "rule" : "rules"} standing.`;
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

  act.put("/v1/estate", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const b = await json(c);
    const repo = normRepo(clip(b?.["repo"], 200));
    const facts = b?.["facts"];
    if (!repo || !Array.isArray(facts)) return bad(c, "Name the repository and its facts.");
    if (!sees(repo)) return bad(c, "That repository is not one you can write.", "not_found", 404);
    const kept = store(sqlite, orgOfCaller(sqlite), repo, facts, new Date().toISOString());
    return c.json({ ...answer(sqlite), say: kept === 0 ? `Nothing about versions was read in ${repo}.` : `${kept} facts kept for ${repo}.` });
  });

  act.put("/v1/estate/rules", async (c) => {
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
    const before = sqlite.query("select wide_id from estate_starts where org_id = ? and rule_id = ? and state = 'started' order by at desc limit 1").get(org, id) as { wide_id: string | null } | null;
    const going = before?.wide_id ? loadWide({ id: before.wide_id, org: null }) ?? loadWide({ id: before.wide_id, org }) : null;
    if (going && going.stage !== "done" && going.stage !== "stopped") return c.json({ error: "The change of this rule is still going. Finish or stop it first.", code: "already_started", wide_id: going.id }, 409);
    if (s.words.length > TASK_MAX) return bad(c, `The words name too many repositories for one change: more than ${TASK_MAX} characters.`, "too_long");
    const target = `${rule.key} ${rule.version}`;
    const detail = JSON.stringify({ work: null, run: null, trace_id: traceOfAct(null, `estate.start:${id}:${Date.now()}`) });
    const record = (result: "intent" | "ok" | "failed"): void => { audit(db, { kind: "estate.start", target, result, detail, org: org || undefined }); };
    const keep = (wide: string | null, state: "started" | "failed", note: string | null): void => void sqlite.query("insert into estate_starts (id, org_id, rule_id, wide_id, repos, by, at, state, note) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(`es-${randomBytes(8).toString("hex")}`, org, id, wide, JSON.stringify(s.repos), actorLabel(), new Date().toISOString(), state, note);
    record("intent");
    let wide: string;
    try {
      const deps = hubDeps(ctx);
      const owner = !a || a.kind === "owner";
      // The driver of routes/wide.ts takes it from here.
      wide = openWide({ text: s.words, by: { kind: "person", id: a?.label ?? actorLabel() }, org: owner ? null : a.orgId, asker: owner ? null : a.userId, only: s.repos, signs: [], plan: {}, at: deps.now(), example: null }, deps).id;
    } catch (e) {
      keep(null, "failed", maskForModel(e instanceof Error ? e.message : String(e)).slice(0, 300));
      record("failed");
      throw e;
    }
    keep(wide, "started", null);
    record("ok");
    return c.json({ ...answer(sqlite), wide_id: wide, say: `The change is open for ${s.repos.length} ${s.repos.length === 1 ? "repository" : "repositories"}.` });
  });

  act.delete("/v1/estate/rules/:id", (c) => {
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
