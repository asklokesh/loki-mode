// The estate: the versions each repository declares (put by the command from a checkout) and the rules a person wrote about them.
// New file: no route owns what version each repository is on.
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { askOf, complies, type Rule } from "../../../../../loki-ts/src/wide/standing.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";

const KEY = /^(runtime|library|image):\S+$/;
const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, n) : "");
type Row = { repo: string; key: string; value: string; evidence: string; at: string };

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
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
    const standing = sqlite.query("select id, kind, key, version, by from standing_rules where org_id = ? and removed_at is null order by key").all(org) as (Rule & { by: string })[];
    const rules = standing.map((r) => {
      const judged = rows.map((x) => ({ repo: x.repo, is: complies(x.facts.find((f) => f.key === r.key)?.value ?? null, r.version) }));
      const no = judged.filter((j) => j.is === "no").map((j) => j.repo);
      return { id: r.id, key: r.key, version: r.version, by: r.by, yes: judged.filter((j) => j.is === "yes").length, no: no.length, not_read: judged.filter((j) => j.is === "not read").length, ask: maskForModel(askOf(r, no)) };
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
    const org = orgOfCaller(sqlite), scan = `scan-${randomBytes(8).toString("hex")}`, at = new Date().toISOString();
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
    return c.json({ ...answer(sqlite), say: kept.size === 0 ? `Nothing about versions was read in ${repo}.` : `${kept.size} facts kept for ${repo}.` });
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
