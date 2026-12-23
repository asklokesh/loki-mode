// The saved environment of each repository: when it was saved, what its last start took, and forgetting it.
// New file: no route owns saved environments.
//
//   GET    /v1/envs          the rows of the caller's organisation
//   GET    /v1/envs/keep     whether a run keeps its environment here: all a run token may read
//   PUT    /v1/envs          what `loki control env save` or a run kept (switch saved_env, the owner organisation; a run token: only what its own run kept)
//   PUT    /v1/envs/used     { repo, ms, fell_back, run }: a run's last start
//   GET    /v1/envs/of?run=  one sentence on where that run started from, or null
//   DELETE /v1/envs?repo=    forgets one (a person)
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { envStoreOf } from "../../../../../loki-ts/src/runner/box/env_store.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
interface Stored { repo: string; commit_sha: string; store: string; state: string; size_bytes: number | null; at: string; last_start_ms: number | null; last_used_at: string | null; fell_back: number; note: string | null; kept_by: string | null }

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const held = (repo: string): boolean => { const a = currentActor(); return !a || a.kind === "owner" || a.repos === null || a.repos.includes(repo); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 503 = 400) => c.json({ error, code }, status);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  // A run token names no organisation and no repository: its work item does.
  const itemOfCaller = (sqlite: Database): { repo: string | null; org_id: string | null } | null => {
    const a = currentActor();
    return a && a.kind !== "owner" && typeof a.item === "string" ? sqlite.query("select repo, org_id from queue_items where id = ?").get(a.item) as { repo: string | null; org_id: string | null } | null : null;
  };
  const orgOfSaver = (sqlite: Database): string => {
    const a = currentActor();
    return a && a.kind !== "owner" && typeof a.item === "string" ? itemOfCaller(sqlite)?.org_id ?? ownerOrg(db) ?? "" : orgOfCaller(sqlite);
  };
  const mayForget = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite), on = switchOn(sqlite, org, "saved_env");
    const rows = (sqlite.query("select repo, commit_sha, store, state, size_bytes, at, last_start_ms, last_used_at, fell_back, note, kept_by from saved_envs where org_id = ? order by repo").all(org) as Stored[])
      .filter((r) => held(r.repo))
      .map((r) => ({ repo: r.repo, commit: r.commit_sha, store: r.store, state: r.state, size_bytes: r.size_bytes, at: r.at, last_start_ms: r.last_start_ms, last_used_at: r.last_used_at, fell_back: r.fell_back === 1, note: r.note, kept_by: r.kept_by === "run" ? "run" : r.kept_by ?? "person" }));
    const total_bytes = rows.reduce((n, r) => n + (r.size_bytes ?? 0), 0);
    const say = !on ? "Environments is off." : rows.length === 0 ? "No environment is saved yet." : `${rows.length} saved environment${rows.length === 1 ? "" : "s"}.`;
    // keep is what a runner reads before it keeps a run's environment; it is the same switch.
    return { rows, on, say, total_bytes, keep: on, can: { forget: mayForget(), keep: mayForget() } };
  };
  const record = (kind: string, repo: string, org: string, result: "intent" | "ok" | "failed", trace_id: string): void => {
    audit(db, { kind, target: repo, result, detail: JSON.stringify({ by: actorLabel(), work: null, run: null, trace_id }), org: org || undefined });
  };

  app.get("/v1/envs", (c) => (ctx.sqlite ? c.json(answer(ctx.sqlite)) : bad(c, "This Hub cannot keep saved environments.", "no_store", 503)));

  app.get("/v1/envs/keep", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    return c.json({ keep: switchOn(sqlite, orgOfSaver(sqlite), "saved_env") });
  });

  app.get("/v1/envs/of", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const run = c.req.query("run") ?? "";
    const r = run ? sqlite.query("select repo, last_start_ms, fell_back from saved_envs where org_id = ? and last_run = ?").get(orgOfCaller(sqlite), run) as { repo: string; last_start_ms: number | null; fell_back: number } | null : null;
    if (!r || !held(r.repo)) return c.json({ say: null });
    return c.json({ say: r.fell_back === 1 ? "The saved environment could not be restored, so this run installed again." : `Started from the saved environment in ${Math.round((r.last_start_ms ?? 0) / 1000)} s.` });
  });

  act.put("/v1/envs", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const org = orgOfSaver(sqlite);
    if (!switchOn(sqlite, org, "saved_env")) return bad(c, "Environments is off.", "off", 404);
    if (org !== (ownerOrg(db) ?? "")) return bad(c, "Only the organisation that runs this Hub saves environments.", "owner_only", 403);
    const b = await json(c);
    const repo = typeof b?.["repo"] === "string" && REPO.test(b["repo"]) ? b["repo"] : "";
    const text = (k: string, n: number): string => (typeof b?.[k] === "string" ? (b[k] as string).slice(0, n) : "");
    const commit = text("commit", 80), ref = text("ref", 300), store = text("store", 500);
    if (!repo || !commit || !ref || !store) return bad(c, "repo, commit, ref and store are required");
    if (!held(repo)) return bad(c, "That is not a repository of yours.", "repo_not_in_org", 403);
    // Without runs:write (a run token) the only row written is what that run kept of its own repository.
    const a = currentActor();
    if (a && a.kind !== "owner" && !a.scopes.includes("runs:write") && (b?.["kept_by"] !== "run" || itemOfCaller(sqlite)?.repo?.toLowerCase() !== repo.toLowerCase())) return bad(c, "A run saves only the environment it kept, of its own repository.", "run_token_scope", 403);
    const size = Number.isSafeInteger(b?.["size_bytes"]) ? b!["size_bytes"] as number : null;
    const keptBy = b?.["kept_by"] === "run" ? "run" : actorLabel();
    const trace_id = traceOfAct(null, `env.save:${repo}:${Date.now()}`);
    record("env.save", repo, org, "intent", trace_id);
    sqlite.transaction(() => {
      // A run that keeps its environment replaces the image; what its start took stays on the row.
      const old = keptBy === "run" ? sqlite.query("select last_start_ms, last_used_at, fell_back, last_run from saved_envs where org_id = ? and repo = ?").get(org, repo) as { last_start_ms: number | null; last_used_at: string | null; fell_back: number; last_run: string | null } | null : null;
      sqlite.query("delete from saved_envs where org_id = ? and repo = ?").run(org, repo);
      sqlite.query("insert into saved_envs (org_id, repo, commit_sha, ref, store, size_bytes, state, note, \"by\", at, last_start_ms, last_used_at, fell_back, last_run, kept_by) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(org, repo, commit, ref, store, size, "saved", null, actorLabel(), new Date().toISOString(), old?.last_start_ms ?? null, old?.last_used_at ?? null, old?.fell_back ?? 0, old?.last_run ?? null, keptBy);
    })();
    record("env.save", repo, org, "ok", trace_id);
    // A run token may not read the list.
    return c.json(a && a.kind !== "owner" && typeof a.item === "string" ? { say: "The environment is in the list." } : answer(sqlite));
  });

  act.put("/v1/envs/used", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const b = await json(c), repo = typeof b?.["repo"] === "string" && REPO.test(b["repo"]) ? b["repo"] : "";
    const ms = Number.isSafeInteger(b?.["ms"]) ? b!["ms"] as number : null;
    if (!repo || ms === null) return bad(c, "repo and ms are required");
    const org = orgOfCaller(sqlite);
    if (!held(repo) || !sqlite.query("select 1 from saved_envs where org_id = ? and repo = ?").get(org, repo)) return bad(c, "There is no saved environment of that repository.", "not_found", 404);
    const run = typeof b?.["run"] === "string" ? b["run"].slice(0, 200) : null;
    sqlite.query("update saved_envs set last_start_ms = ?, last_used_at = ?, fell_back = ?, last_run = ? where org_id = ? and repo = ?").run(ms, new Date().toISOString(), b?.["fell_back"] === true ? 1 : 0, run, org, repo);
    return c.json(answer(sqlite));
  });

  act.delete("/v1/envs", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    if (currentActor()?.kind === "service") return bad(c, "A person forgets an environment, not a token.", "person_only", 403);
    const org = orgOfCaller(sqlite), repo = c.req.query("repo") ?? "";
    if (!REPO.test(repo) || !held(repo) || !sqlite.query("select 1 from saved_envs where org_id = ? and repo = ?").get(org, repo)) return bad(c, "There is no saved environment of that repository.", "not_found", 404);
    const trace_id = traceOfAct(null, `env.forget:${repo}:${Date.now()}`);
    record("env.forget", repo, org, "intent", trace_id);
    try {
      // The files are this machine's own, so only its owner organisation removes them.
      if (org === (ownerOrg(db) ?? "")) await envStoreOf(process.env)?.forget(repo);
      sqlite.query("delete from saved_envs where org_id = ? and repo = ?").run(org, repo);
      record("env.forget", repo, org, "ok", trace_id);
    } catch (e) {
      record("env.forget", repo, org, "failed", trace_id);
      return bad(c, "The saved files could not be removed.", "forget_failed", 503);
    }
    return c.json(answer(sqlite));
  });
}
