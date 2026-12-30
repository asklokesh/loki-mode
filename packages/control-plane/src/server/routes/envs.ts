// The saved environment of each repository: when it was saved, what its last start took, and forgetting it.
// New file: no route owns saved environments.
//
//   GET    /v1/envs          scoped rows, with the caller's organisation as the default
//   GET    /v1/envs/keep     whether a run keeps its environment here: all a run token may read
//   PUT    /v1/envs          what `loki control env save` or a run kept (switch saved_env, the owner organisation; a run token: only what its own run kept)
//   PUT    /v1/envs/used     { repo, ms, fell_back, run, saved }: a restore attempt pinned to the saved commit, ref and store
//   GET    /v1/envs/of?run=  one sentence on where that run started from, or null
//   DELETE /v1/envs?repo=    forgets one in the selected organisation (a person)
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
interface Stored { repo: string; commit_sha: string; ref: string; store: string; state: string; size_bytes: number | null; at: string; last_start_ms: number | null; last_used_at: string | null; fell_back: number; note: string | null; kept_by: string | null }

export function mount(ctx: RouteCtx): void {
  type Lease = { repo: string; org_id: string; lease_expires_at: string; leased_at: string };
  type Runtime = { repo: string; org: string; box: string; run: string; head: string; observed_at: string; expires_at: string;
    saved: { commit: string; ref: string; store: string; at: string }; ended: boolean };
  const { app, db } = ctx;
  const started = Date.now();
  const observations = new Map<string, Runtime>();
  // Run tokens bind an item, not its lease epoch. Later leases cannot use this readback.
  // Records and replay fences are local to this Hub process. Older reports cannot reopen after restart.
  const lease = (sqlite: Database, item: string, now: string): Lease | null => sqlite.query(
    "select repo, org_id, leased_at, lease_expires_at from queue_items where id = ? and state = 'leased' and lease_epoch = 1 and lease_expires_at > ?"
  ).get(item, now) as Lease | null;
  const time = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
  const fullSha = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value);
  const prune = (sqlite: Database, now: string): void => {
    // Keep ended or expired observations as replay fences for the remainder of this lease.
    for (const [item, observation] of observations) {
      const active = lease(sqlite, item, now);
      if (active?.org_id !== observation.org || active.repo !== observation.repo) observations.delete(item);
    }
  };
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
  const mayForget = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.repos === null && a.scopes.includes("org:admin")); };
  const selectedOrg = (c: Context, sqlite: Database): string | Response => {
    const own = orgOfCaller(sqlite), selected = c.req.query("org"), a = currentActor();
    if (selected === undefined || (selected === own && selected !== "")) return own;
    if (a?.kind === "owner" && typeof selected === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(selected) &&
        sqlite.query("select 1 from orgs where id = ?").get(selected)) return selected;
    return bad(c, "Saved environments are unavailable for the selected organisation.", "env_org_unavailable", 404);
  };
  const answer = (sqlite: Database, org = orgOfCaller(sqlite)) => {
    const hostOrg = ownerOrg(db) ?? "";
    const on = switchOn(sqlite, org, "saved_env");
    const read_at = new Date().toISOString();
    prune(sqlite, read_at);
    const rows = (sqlite.query("select repo, commit_sha, ref, store, state, size_bytes, at, last_start_ms, last_used_at, fell_back, note, kept_by from saved_envs where org_id = ? order by repo").all(org) as Stored[])
      .filter(r => held(r.repo))
      .map(r => {
        const current = [...observations.values()].filter(o => !o.ended && o.expires_at > read_at &&
          o.org === org && o.repo === r.repo && o.saved.at === r.at &&
          o.saved.commit === r.commit_sha && o.saved.ref === r.ref && o.saved.store === r.store);
        const box = on && r.state === "saved" && current.length === 1 ? current[0] : undefined;
        const runtime = box ? { state: "worker_reported", environment: "worker_box", head: box.head, run: box.run, box: box.box,
          observed_at: box.observed_at, expires_at: box.expires_at }
          : { state: "unconfirmed", reason: current.length > 1 ? "multiple_worker_boxes" : "no_fresh_worker_observation" };
        return { repo: r.repo, commit: r.commit_sha, ref: r.ref, store: r.store, state: r.state, size_bytes: r.size_bytes, at: r.at,
          last_start_ms: r.last_start_ms, last_used_at: r.last_used_at, fell_back: r.fell_back === 1, note: r.note,
          kept_by: r.kept_by === "run" ? "run" : r.kept_by ?? "person", runtime };
      });
    const total_bytes = rows.reduce((n, r) => n + (r.size_bytes ?? 0), 0);
    const say = !on ? "Environments is off." : rows.length === 0 ? "No environment is saved yet." : `${rows.length} saved environment${rows.length === 1 ? "" : "s"}.`;
    // keep is what a runner reads before it keeps a run's environment; it is the same switch.
    return { org_id: org, rows, on, say, total_bytes, read_at, runtime: { scope: "worker_box", deployment_state: "unconfirmed" }, keep: on,
      can: { forget: mayForget(), keep: org === hostOrg && org === orgOfCaller(sqlite) && mayForget() } };
  };
  const record = (kind: string, repo: string, org: string, result: "intent" | "ok" | "failed", trace_id: string): void => {
    audit(db, { kind, target: repo, result, detail: JSON.stringify({ by: actorLabel(), work: null, run: null, trace_id }), org: org || undefined });
  };

  app.get("/v1/envs", (c) => {
    c.header("Cache-Control", "no-store");
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const org = selectedOrg(c, sqlite);
    return org instanceof Response ? org : c.json(answer(sqlite, org));
  });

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
    return c.json({ say: r.fell_back === 1 ? "The saved environment restore failed, so this run took the regular startup path." : `The saved environment restore was reported in ${Math.round((r.last_start_ms ?? 0) / 1000)} s.` });
  });

  const runtimeReport = (c: Context, sqlite: Database, b: Record<string, unknown>): Response => {
    const actor = currentActor(), item = actor?.kind === "service" ? actor.item : undefined;
    const now = new Date().toISOString();
    const active = item ? lease(sqlite, item, now) : null;
    if (!item || !active || !active.org_id || !time(active.leased_at) || !time(active.lease_expires_at) || active.repo !== b.repo)
      return bad(c, "Runtime reports require the repository's current first lease.", "run_token_scope", 403);
    if (!switchOn(sqlite, active.org_id, "saved_env")) return bad(c, "Environments is off.", "off", 404);
    const { repo, box, run, head, observed_at, expires_at, action, saved: raw } = b;
    if (typeof repo !== "string" || b.environment !== "worker_box" || (typeof box !== "string" || !/^loki-box-[0-9a-f]{20}$/.test(box)) || !safeId(run) || !fullSha(head) ||
        !time(observed_at) || !time(expires_at) || observed_at < active.leased_at || Date.parse(observed_at) <= started ||
        observed_at > now || expires_at <= observed_at || (action !== "observed" && action !== "ended") ||
        !raw || typeof raw !== "object" || Array.isArray(raw)) return bad(c, "Invalid worker runtime observation.");
    const { commit, ref, store } = raw as Record<string, unknown>;
    if (!fullSha(commit) || typeof ref !== "string" || typeof store !== "string" || !ref || !store || ref.length > 300 || store.length > 500)
      return bad(c, "Invalid saved environment identity.");
    prune(sqlite, now);
    const prior = observations.get(item), same = prior && prior.box === box && prior.run === run && prior.head === head &&
      prior.observed_at === observed_at && prior.saved.commit === commit && prior.saved.ref === ref && prior.saved.store === store;
    if (action === "ended") {
      if (same) prior.ended = true;
      return c.json({ recorded: !!same });
    }
    if (same) return c.json({ recorded: !prior.ended && prior.expires_at > now });
    if ((prior && (!prior.ended || prior.observed_at >= observed_at || prior.box === box)) ||
        (!prior && observations.size >= 1024)) return c.json({ recorded: false });
    const saved = sqlite.query("select at from saved_envs where org_id = ? and repo = ? and commit_sha = ? and ref = ? and store = ? and state = 'saved'")
      .get(active.org_id, repo, commit, ref, store) as { at: string } | null;
    const expiry = [expires_at, active.lease_expires_at, new Date(Date.parse(observed_at) + 120_000).toISOString()].sort()[0]!;
    if (!saved || observed_at < saved.at || expiry <= now) return c.json({ recorded: false });
    observations.set(item, { repo, org: active.org_id, box, run, head, observed_at, expires_at: expiry, saved: { commit, ref, store, at: saved.at }, ended: false });
    return c.json({ recorded: true });
  };

  app.put("/v1/envs", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const b = await json(c);
    if (b?.kind === "worker_runtime") return runtimeReport(c, sqlite, b);
    const org = orgOfSaver(sqlite);
    if (!switchOn(sqlite, org, "saved_env")) return bad(c, "Environments is off.", "off", 404);
    if (org !== (ownerOrg(db) ?? "")) return bad(c, "Only the organisation that runs this Hub saves environments.", "owner_only", 403);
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
      // Preserve restore history only if the same saved image is kept again.
      const old = keptBy === "run" ? sqlite.query("select last_start_ms, last_used_at, fell_back, last_run from saved_envs where org_id = ? and repo = ? and commit_sha = ? and ref = ? and store = ?")
        .get(org, repo, commit, ref, store) as { last_start_ms: number | null; last_used_at: string | null; fell_back: number; last_run: string | null } | null : null;
      sqlite.query("delete from saved_envs where org_id = ? and repo = ?").run(org, repo);
      sqlite.query("insert into saved_envs (org_id, repo, commit_sha, ref, store, size_bytes, state, note, \"by\", at, last_start_ms, last_used_at, fell_back, last_run, kept_by) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(org, repo, commit, ref, store, size, "saved", null, actorLabel(), new Date().toISOString(), old?.last_start_ms ?? null, old?.last_used_at ?? null, old?.fell_back ?? 0, old?.last_run ?? null, keptBy);
    })();
    record("env.save", repo, org, "ok", trace_id);
    // A run token may not read the list.
    return c.json(a && a.kind !== "owner" && typeof a.item === "string" ? { say: "The environment is in the list." } : answer(sqlite));
  });

  app.put("/v1/envs/used", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    const b = await json(c), repo = typeof b?.["repo"] === "string" && REPO.test(b["repo"]) ? b["repo"] : "";
    const ms = Number.isSafeInteger(b?.["ms"]) ? b!["ms"] as number : null;
    if (!repo || ms === null) return bad(c, "repo and ms are required");
    const actor = currentActor(), item = actor && actor.kind !== "owner" && typeof actor.item === "string" ? itemOfCaller(sqlite) : null;
    if (actor && actor.kind !== "owner" && typeof actor.item === "string" && item?.repo?.toLowerCase() !== repo.toLowerCase())
      return bad(c, "A run reports only its own repository's restore attempt.", "run_token_scope", 403);
    const org = item ? orgOfSaver(sqlite) : orgOfCaller(sqlite);
    if (!held(repo) || !sqlite.query("select 1 from saved_envs where org_id = ? and repo = ?").get(org, repo)) return bad(c, "There is no saved environment of that repository.", "not_found", 404);
    const run = typeof b?.["run"] === "string" ? b["run"].slice(0, 200) : null;
    const saved = b?.["saved"] as Record<string, unknown> | undefined;
    const { commit, ref, store } = saved ?? {};
    const recorded = typeof commit === "string" && typeof ref === "string" && typeof store === "string" &&
      sqlite.query("update saved_envs set last_start_ms = ?, last_used_at = ?, fell_back = ?, last_run = ? where org_id = ? and repo = ? and commit_sha = ? and ref = ? and store = ?")
        .run(ms, new Date().toISOString(), b?.["fell_back"] === true ? 1 : 0, run, org, repo, commit, ref, store).changes === 1;
    return c.json(item ? { recorded } : { ...answer(sqlite), recorded });
  });

  app.delete("/v1/envs", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep saved environments.", "no_store", 503);
    if (!mayForget()) return bad(c, "An administrator with access to the whole organisation may forget an environment.", "person_only", 403);
    const org = selectedOrg(c, sqlite), repo = c.req.query("repo") ?? "";
    if (org instanceof Response) return org;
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
    return c.json(answer(sqlite, org));
  });
}
