// Which repositories of an owner build and start their tests. New file: nothing on the Hub kept readiness per repository.
//
//   GET    /v1/org/ready          rows, counts, whether a scan is running, and what this viewer may do
//   PUT    /v1/org/ready          the command's rows replace that owner's rows (partial: only the repositories sent)
//   POST   /v1/org/ready/scan     { owner }: starts `loki onboard org <owner>` on this machine
//   DELETE /v1/org/ready?repo=    forgets one row
import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { covers, type View } from "../../db/company.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { askedView, currentActor } from "../auth.ts";
import { spawnStart } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { queueSettings } from "./queue.ts";

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const STATES = new Set(["ready", "not_yet", "not_read"]);

interface Stored { org_id: string; owner: string; repo: string; commit_sha: string | null; state: "ready" | "not_yet" | "not_read"; first_error: string | null; build_cmd: string | null; test_cmd: string | null; recipe: string | null; at: string }

const clip = (v: unknown, n: number): string | null => (typeof v === "string" && v !== "" ? v.slice(0, n) : null);
const mayAdmin = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = () => ctx.sqlite!;
  const scanning = new Set<string>();
  /** A scan runs on this machine with its code host sign-in, so it is for the organisation that owns this Hub, not for another one's admin. */
  const mayScan = (): boolean => { const a = currentActor(); return mayAdmin() && (!a || a.kind === "owner" || a.orgId === ownerOrg(db)); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  const mine = (org: string, repo: string): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (org === a.orgId && (a.repos === null || a.repos.includes(repo))); };

  const answer = (view: View | undefined, asked: string | null) => {
    const all = (sqlite().query("select org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, at from org_ready order by at desc, repo").all() as Stored[])
      .filter((r) => !view || covers(view, r.org_id, r.repo));
    const owner = asked ?? all[0]?.owner ?? null;
    const rows = all.filter((r) => r.owner === owner).sort((a, b) => a.repo.localeCompare(b.repo))
      .map((r) => ({ repo: r.repo, state: r.state, first_error: r.first_error, build_cmd: r.build_cmd, test_cmd: r.test_cmd, recipe_file: r.recipe ? `.loki/onboard/${r.repo}.json` : null, commit: r.commit_sha, at: r.at }));
    const counts = { ready: rows.filter((r) => r.state === "ready").length, not_yet: rows.filter((r) => r.state === "not_yet").length, not_read: rows.filter((r) => r.state === "not_read").length };
    const busy = owner !== null && scanning.has(owner.toLowerCase());
    const say = busy ? `Scanning the repositories of ${owner}.` : rows.length === 0 ? "No repository has been scanned yet." : `${counts.ready} ready, ${counts.not_yet} not yet, ${counts.not_read} not read, of ${rows.length}.`;
    return { owner, rows, counts, scanning: busy, say, can: { scan: mayScan() && !busy, forget: mayAdmin() } };
  };

  app.get("/v1/org/ready", (c) => {
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    return c.json(answer(v.view, c.req.query("owner") || null));
  });

  app.put("/v1/org/ready", async (c) => {
    const b = await json(c);
    const owner = typeof b?.owner === "string" && OWNER.test(b.owner) ? b.owner : "";
    if (!b || !owner || !Array.isArray(b.rows)) return bad(c, "owner and rows are required");
    const rows = (b.rows as Record<string, unknown>[]).filter((r) => r && typeof r.repo === "string" && REPO.test(r.repo) && r.repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`) && STATES.has(String(r.state)));
    const held = rows.map((r) => ({ r, repo: String(r.repo), org: tenantOf(db, String(r.repo)) ?? "" }));
    const no = held.find((h) => !mine(h.org, h.repo));
    if (no) return bad(c, `${no.repo} is not a repository of your organisation`, "repo_not_in_org", 403);
    const id = `scan_${randomBytes(8).toString("hex")}`, at = new Date().toISOString(), a = currentActor();
    const s = sqlite();
    s.transaction(() => {
      if (b.partial !== true) {
        const old = s.query("select org_id, repo from org_ready where lower(owner) = ?").all(owner.toLowerCase()) as { org_id: string; repo: string }[];
        for (const o of old) if (!a || a.kind === "owner" || mine(o.org_id, o.repo)) s.query("delete from org_ready where org_id = ? and repo = ?").run(o.org_id, o.repo);
      }
      for (const { r, repo, org } of held) {
        s.query("delete from org_ready where org_id = ? and repo = ?").run(org, repo);
        s.query("insert into org_ready (org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, scan_id, at) values (?,?,?,?,?,?,?,?,?,?,?)")
          .run(org, owner, repo, clip(r.commit, 80), String(r.state), clip(r.first_error, 200), clip(r.build_cmd, 500), clip(r.test_cmd, 500), r.recipe && typeof r.recipe === "object" ? clip(JSON.stringify(r.recipe), 20_000) : null, id, at);
      }
    })();
    const trace_id = traceOfAct(b.trace_id, id);
    audit(db, { kind: "org.scan", target: owner, result: "ok", detail: JSON.stringify({ goal: null, work: null, run: id, session: null, trace_id }), org: held[0]?.org || (a && a.kind !== "owner" ? a.orgId : "") || undefined });
    const v = askedView(c, db);
    return c.json(answer(v instanceof Response ? { orgs: [], repos: null } : v.view, owner));
  });

  app.post("/v1/org/ready/scan", async (c) => {
    if (currentActor()?.kind === "service") return bad(c, "A person starts a scan, not a token.", "person_only", 403);
    if (!mayScan()) return bad(c, "An admin of the organisation that owns this Hub starts a scan.", "role_cannot", 403);
    const b = await json(c), owner = typeof b?.owner === "string" && OWNER.test(b.owner) ? b.owner : "";
    if (!owner) return bad(c, "owner is the name of an organisation or a person", "bad_owner");
    if (!ctx.local(c)) return bad(c, `Run loki onboard org ${owner} on a machine that can clone its repositories.`, "not_local", 409);
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    if (queueSettings(sqlite()).halted) return bad(c, "Everything on this Hub is stopped. Lift the stop first.", "stopped", 409);
    const key = owner.toLowerCase();
    if (scanning.has(key)) return c.json(answer(v.view, owner));
    scanning.add(key);
    const trace_id = traceOfAct(undefined, `scan:${key}:${Date.now()}`);
    audit(db, { kind: "org.scan", target: owner, result: "asked", detail: JSON.stringify({ goal: `${actorLabel()} asked for a scan`, work: null, run: null, session: null, trace_id }), org: v.view?.orgs[0] || undefined });
    const done = await (ctx.spawnImpl ?? spawnStart)([ctx.startBin ?? "loki", "onboard", "org", owner], ctx.repoDir, () => { scanning.delete(key); }, { LOKI_CONTROL_URL: new URL(c.req.url).origin });
    if ("error" in done) {
      scanning.delete(key);
      return bad(c, done.error, "spawn_failed", 503);
    }
    return c.json(answer(v.view, owner));
  });

  app.delete("/v1/org/ready", (c) => {
    if (currentActor()?.kind === "service") return bad(c, "A person forgets a row, not a token.", "person_only", 403);
    if (!mayAdmin()) return bad(c, "An admin of the organisation forgets a row.", "role_cannot", 403);
    const repo = c.req.query("repo") ?? "";
    if (!REPO.test(repo)) return bad(c, "repo is owner/name", "bad_repo");
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    const found = (sqlite().query("select org_id, repo, owner from org_ready where lower(repo) = ?").all(repo.toLowerCase()) as { org_id: string; repo: string; owner: string }[]).find((r) => mine(r.org_id, r.repo));
    if (!found) return bad(c, "there is no row for that repository", "not_found", 404);
    sqlite().query("delete from org_ready where org_id = ? and repo = ?").run(found.org_id, found.repo);
    const trace_id = traceOfAct(undefined, `forget:${found.repo}:${Date.now()}`);
    audit(db, { kind: "org.forget", target: found.repo, result: "ok", detail: JSON.stringify({ goal: null, work: null, run: null, session: null, trace_id }), org: found.org_id || undefined });
    return c.json(answer(v.view, found.owner));
  });
}
