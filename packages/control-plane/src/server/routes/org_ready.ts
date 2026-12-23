// Which repositories of an owner build and start their tests. New file: nothing on the Hub kept readiness per repository.
//
//   GET    /v1/org/ready          rows, counts, whether a scan is running, and what this viewer may do
//   PUT    /v1/org/ready          the command's rows replace that owner's rows (partial: only the repositories sent); `scan` reports a step
//   POST   /v1/org/ready/stop     { repo }: ends the recorded scan process of that repository
//   POST   /v1/org/ready/scan     { owner }: starts `loki onboard org <owner>` on this machine
//   DELETE /v1/org/ready?repo=    forgets one row
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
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

interface Stored { org_id: string; owner: string; repo: string; commit_sha: string | null; state: "ready" | "not_yet" | "not_read"; first_error: string | null; build_cmd: string | null; test_cmd: string | null; recipe: string | null; at: string; missing_secret: string | null }
interface Scan { id: string; org_id: string; owner: string; repo: string; state: "running" | "done" | "stopped" | "closed"; step: string | null; pid: number | null; started_at: string; note: string | null }
const STEPS = new Set(["clone", "install", "build", "test"]);
const RESTARTED = "The Hub restarted while this was being read; it was not finished.";
const ENDED = "The scan ended before this was finished.";
const STOPPED = "It was stopped before it was finished.";
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
/** A recorded pid may have been handed to another program since: only a process that is still an onboard scan is signalled. */
const isScan = (pid: number): boolean => /\bonboard\b/.test(spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "");

const clip = (v: unknown, n: number): string | null => (typeof v === "string" && v !== "" ? v.slice(0, n) : null);
const mayAdmin = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };

/** Stop everything ends the scans too: each recorded process on this machine that is still a scan, once. Returns what could not be reached. */
export function stopScans(sqlite: Database, org: string | null): string[] {
  const running = (sqlite.query("select id, org_id, owner, repo, pid from org_scans where state = 'running'").all() as Scan[]).filter((s) => org === null || s.org_id === org);
  const missed = new Set<string>(), signalled = new Set<number>();
  for (const s of running) {
    if (s.pid === null) { missed.add(`the scan of ${s.owner}: it runs on another machine, or has only just started`); continue; }
    if (!signalled.has(s.pid) && alive(s.pid)) {
      if (!isScan(s.pid)) { missed.add(`the scan of ${s.owner}: its recorded process is no longer the scan`); continue; }
      try { process.kill(s.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    }
    signalled.add(s.pid);
    sqlite.query("update org_scans set state = 'stopped', note = ?, ended_at = ? where id = ?").run(STOPPED, new Date().toISOString(), s.id);
  }
  return [...missed];
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = () => ctx.sqlite!;
  /** A scan runs on this machine with its code host sign-in, so it is for the organisation that owns this Hub, not for another one's admin. */
  const mayScan = (): boolean => { const a = currentActor(); return mayAdmin() && (!a || a.kind === "owner" || a.orgId === ownerOrg(db)); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  const mine = (org: string, repo: string): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (org === a.orgId && (a.repos === null || a.repos.includes(repo))); };

  const SCAN = "select id, org_id, owner, repo, state, step, pid, started_at, note from org_scans";
  const scansOf = (owner: string): Scan[] => sqlite().query(`${SCAN} where lower(owner) = ?`).all(owner.toLowerCase()) as Scan[];
  const end = (id: string, state: "done" | "stopped" | "closed", note: string | null): void => { sqlite().query("update org_scans set state = ?, note = ?, ended_at = ? where id = ?").run(state, note, new Date().toISOString(), id); };
  /** One row per organisation and repository; repo "" is the scan itself, before and between repositories. */
  const record = (org: string, owner: string, repo: string, step: string | null, pid: number | null): void => {
    const old = sqlite().query(`${SCAN} where org_id = ? and lower(repo) = ? and lower(owner) = ?`).get(org, repo.toLowerCase(), owner.toLowerCase()) as Scan | null;
    if (old && old.state === "stopped" && old.pid === pid) return;
    const started = old && old.state === "running" ? old.started_at : new Date().toISOString();
    if (old) sqlite().query("delete from org_scans where id = ?").run(old.id);
    sqlite().query("insert into org_scans (id, org_id, owner, repo, state, step, pid, started_at, ended_at, note) values (?,?,?,?,?,?,?,?,?,?)")
      .run(`scan_${randomBytes(8).toString("hex")}`, org, owner, repo, "running", step, pid, started, null, null);
  };
  const closeRunning = (owner: string, note: string, its: (s: Scan) => boolean = () => true): void => { for (const s of scansOf(owner)) if (s.state === "running" && its(s)) end(s.id, s.repo === "" ? "done" : "closed", note); };
  // What was running when the Hub went down: a process still alive keeps running, anything else is closed.
  if (ctx.sqlite) for (const s of sqlite().query(`${SCAN} where state = 'running'`).all() as Scan[]) if (s.pid === null || !alive(s.pid)) end(s.id, "closed", RESTARTED);

  const answer = (view: View | undefined, asked: string | null) => {
    const all = (sqlite().query("select org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, at, missing_secret from org_ready order by at desc, repo").all() as Stored[])
      .filter((r) => !view || covers(view, r.org_id, r.repo));
    const scans = (sqlite().query(`${SCAN} order by started_at desc`).all() as Scan[]).filter((s) => !view || (s.repo === "" ? s.org_id === "" || view.orgs.includes(s.org_id) : covers(view, s.org_id, s.repo)));
    const owner = asked ?? scans[0]?.owner ?? all[0]?.owner ?? null;
    const mineNow = scans.filter((s) => s.owner.toLowerCase() === owner?.toLowerCase());
    for (const s of mineNow) if (s.state === "running" && s.pid !== null && !alive(s.pid)) { end(s.id, "closed", ENDED); s.state = "closed"; s.note = ENDED; }
    const may = mayAdmin() && currentActor()?.kind !== "service";
    const kept = new Map(all.filter((r) => r.owner.toLowerCase() === owner?.toLowerCase()).map((r) => [r.repo.toLowerCase(), {
      repo: r.repo, state: r.state, first_error: r.first_error, build_cmd: r.build_cmd, test_cmd: r.test_cmd, recipe_file: r.recipe ? `.loki/onboard/${r.repo}.json` : null, commit: r.commit_sha, at: r.at,
      running_since: null as string | null, step: null as string | null, missing_secret: r.missing_secret, can_stop: false,
    }]));
    for (const s of mineNow) {
      if (s.repo === "" || s.state === "done") continue;
      const key = s.repo.toLowerCase(), old = kept.get(key);
      const blank = { repo: s.repo, state: "not_read" as const, first_error: null as string | null, build_cmd: null, test_cmd: null, recipe_file: null, commit: null, at: s.started_at, running_since: null as string | null, step: null as string | null, missing_secret: null, can_stop: false };
      if (s.state === "running") kept.set(key, { ...(old ?? blank), running_since: s.started_at, step: s.step, can_stop: may && s.pid !== null });
      else if (!old || old.at < s.started_at) kept.set(key, { ...blank, first_error: s.note });
    }
    const rows = [...kept.values()].sort((a, b) => a.repo.localeCompare(b.repo));
    const counts = { ready: rows.filter((r) => r.state === "ready").length, not_yet: rows.filter((r) => r.state === "not_yet").length, not_read: rows.filter((r) => r.state === "not_read").length };
    const busy = mineNow.some((s) => s.state === "running");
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
    const orgOf = (repo: string): string => { const by = currentActor(); return repo !== "" ? tenantOf(db, repo) ?? "" : by && by.kind !== "owner" ? by.orgId : ""; };
    const step = b.scan && typeof b.scan === "object" ? b.scan as Record<string, unknown> : null;
    if (step) {
      const repo = typeof step.repo === "string" && REPO.test(step.repo) && step.repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`) ? step.repo : "";
      if (repo && !mine(orgOf(repo), repo)) return bad(c, `${repo} is not a repository of your organisation`, "repo_not_in_org", 403);
      // A pid means something only on this machine: a scan run elsewhere is shown, and has no Stop here.
      const pid = Number.isInteger(step.pid) && (step.pid as number) > 1 && step.host === hostname() ? step.pid as number : null;
      record(orgOf(repo), owner, repo, STEPS.has(String(step.step)) ? String(step.step) : null, pid);
      const seen = askedView(c, db);
      return c.json(answer(seen instanceof Response ? { orgs: [], repos: null } : seen.view, owner));
    }
    const id = `scan_${randomBytes(8).toString("hex")}`, at = new Date().toISOString(), a = currentActor();
    const s = sqlite();
    s.transaction(() => {
      if (b.partial !== true) {
        const old = s.query("select org_id, repo from org_ready where lower(owner) = ?").all(owner.toLowerCase()) as { org_id: string; repo: string }[];
        for (const o of old) if (!a || a.kind === "owner" || mine(o.org_id, o.repo)) s.query("delete from org_ready where org_id = ? and repo = ?").run(o.org_id, o.repo);
      }
      for (const { r, repo, org } of held) {
        s.query("delete from org_ready where org_id = ? and repo = ?").run(org, repo);
        s.query("insert into org_ready (org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, scan_id, at, missing_secret) values (?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(org, owner, repo, clip(r.commit, 80), String(r.state), clip(r.first_error, 200), clip(r.build_cmd, 500), clip(r.test_cmd, 500), r.recipe && typeof r.recipe === "object" ? clip(JSON.stringify(r.recipe), 20_000) : null, id, at, clip(r.missing_secret, 120));
        for (const sc of scansOf(owner)) if (sc.org_id === org && sc.repo.toLowerCase() === repo.toLowerCase() && sc.state === "running") end(sc.id, "done", null);
      }
    })();
    if (b.done === true) closeRunning(owner, ENDED, (x) => mine(x.org_id, x.repo)); // never another organisation's scan
    const trace_id = traceOfAct(b.trace_id, id);
    if (b.done === true || b.partial !== true) audit(db, { kind: "org.scan", target: owner, result: "ok", detail: JSON.stringify({ goal: null, work: null, run: id, session: null, trace_id }), org: held[0]?.org || (a && a.kind !== "owner" ? a.orgId : "") || undefined });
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
    if (scansOf(owner).some((s) => s.state === "running" && (s.pid === null || alive(s.pid)))) return c.json(answer(v.view, owner));
    const org = v.view?.orgs[0] ?? "";
    record(org, owner, "", null, null);
    const trace_id = traceOfAct(undefined, `scan:${owner.toLowerCase()}:${Date.now()}`);
    audit(db, { kind: "org.scan", target: owner, result: "asked", detail: JSON.stringify({ goal: `${actorLabel()} asked for a scan`, work: null, run: null, session: null, trace_id }), org: org || undefined });
    const done = await (ctx.spawnImpl ?? spawnStart)([ctx.startBin ?? "loki", "onboard", "org", owner], ctx.repoDir, () => { closeRunning(owner, ENDED); }, { LOKI_CONTROL_URL: new URL(c.req.url).origin });
    if ("error" in done) {
      closeRunning(owner, ENDED);
      return bad(c, done.error, "spawn_failed", 503);
    }
    sqlite().query("update org_scans set pid = ? where lower(owner) = ? and repo = '' and state = 'running' and pid is null").run(done.pid || null, owner.toLowerCase());
    return c.json(answer(v.view, owner));
  });

  app.post("/v1/org/ready/stop", async (c) => {
    if (currentActor()?.kind === "service") return bad(c, "A person stops a scan, not a token.", "person_only", 403);
    if (!mayAdmin()) return bad(c, "An admin of the organisation stops a scan.", "role_cannot", 403);
    const b = await json(c), repo = typeof b?.repo === "string" && REPO.test(b.repo) ? b.repo : "";
    if (!repo) return bad(c, "repo is owner/name", "bad_repo");
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    const row = (sqlite().query(`${SCAN} where lower(repo) = ? and state = 'running'`).all(repo.toLowerCase()) as Scan[]).find((s) => mine(s.org_id, s.repo));
    if (!row) return bad(c, "that repository is not being read now", "not_running", 404);
    if (row.pid === null) return bad(c, "That scan runs on another machine. Stop it there.", "not_local", 409);
    if (alive(row.pid)) {
      if (!isScan(row.pid)) return bad(c, "The recorded process is no longer the scan, so nothing was signalled.", "not_the_scan", 409);
      try { process.kill(row.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    }
    end(row.id, "stopped", STOPPED);
    // One process reads the owner's repositories one after another, so the scan itself ends with it.
    for (const s of scansOf(row.owner)) if (s.state === "running" && s.pid === row.pid) end(s.id, "stopped", STOPPED);
    const trace_id = traceOfAct(undefined, `stop:${row.repo}:${Date.now()}`);
    audit(db, { kind: "org.stop", target: row.repo, result: "ok", detail: JSON.stringify({ goal: null, work: null, run: row.id, session: null, trace_id }), org: row.org_id || undefined });
    return c.json({ ...answer(v.view, row.owner), say: `Stopped reading ${row.repo}. The rest of the scan of ${row.owner} stopped with it.` });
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
