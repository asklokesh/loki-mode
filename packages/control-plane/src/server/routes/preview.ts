// A local preview and what a person points at in it: the previews, the points said, and the yes that starts one as work. New file: no route owned input from a preview.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { pointBrief, readPoint } from "../../../../../loki-ts/src/ship/point.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { PgDatabase, rowTie } from "../../db/pg.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, personKey } from "../auth.ts";
import { defaultGh, openLokiPrs } from "../repos.ts";
import { loadEvents } from "../runs.ts";
import { hubEnv } from "../spawn.ts";
import { stoppedFor } from "../stopper.ts";
import { syncWork } from "../work_index.ts";
import { checkoutOf } from "./assess.ts";
import { startAgain } from "./control.ts";
import { mayAct } from "./decisions.ts";
import { expectedFor } from "./expected.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";
import { canStart, startBrief, workEndSay } from "./start.ts";
import { switchOn } from "./switches.ts";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ADDRESS = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/;
type Preview = { id: string; org_id: string; work: string | null; repo: string; address: string; state: string; by: string; at: string; why: string | null; data: string | null; commit_sha: string | null; pid: number | null };
type Work = { repo: string | null; change: string | null; source: string; run: string; pr: string | null; pr_state: string | null; head: string | null };
type PointRow = { id: string; org_id: string; preview_id: string; route: string; element: string; text: string; area: string | null; by: string; state: string; item_id: string | null; trace_id: string; at: string; repo: string; work: string | null; commit_sha: string | null };

/** Waiting for a person: said, or claimed by a yes that a stopped Hub never queued. A second yes to that one meets the same open queue item. */
const WAITS = "(state = 'said' or (state = 'started' and (item_id is null or item_id like 'retry-pending:%')))";
const waits = (p: PointRow): boolean => p.state === "said" || (p.state === "started" && (p.item_id === null || p.item_id.startsWith("retry-pending:")));
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const pointRetryId = (org: string, id: string): string => {
  const h = sha(JSON.stringify(["preview-point-retry", org, id]));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const COMMIT = /^[0-9a-f]{40}$/;
const LIVE = "state in ('starting', 'up')";
const prNumber = (url: string): string => /(\d+)\/?$/.exec(url)?.[1] ?? "";
const prOpen = (w: Work): boolean => !!w.pr && w.pr_state !== "merged" && w.pr_state !== "closed";
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
/** Whether the command that holds a live row has ended. A process number says something only on the machine that gave it: on a store that several Hubs
 *  share, `why` names that machine while the row is live, and another machine's row is left to it. */
export const commandGone = (shared: boolean, host: string | null, pid: number | null): boolean => !!pid && (!shared || !host || host === hostname()) && !alive(pid);
/** What is said of a live row that this Hub leaves to another machine. That machine may be gone for good (a replaced container), and then only a
 *  person's stop ends the row. */
const heldElsewhere = (shared: boolean, p: Preview): string | null => shared && p.pid && p.why && p.why !== hostname()
  ? `The computer ${p.why} holds this preview. If it is gone, press Stop it, then open the preview again.` : null;
/** The commands this process started and that still run. Each leads its own process group, and no other number is ever signalled. */
const own = new Set<number>();
/** The command of a preview gets what is passed here and no other name of the Hub's environment. */
const startClean = (argv: string[], cwd: string, env: Record<string, string>): Promise<{ pid: number } | { error: string }> => new Promise((done) => {
  try {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: "ignore", shell: false });
    child.once("error", (e) => done({ error: `could not start loki: ${e.message}` }));
    child.once("spawn", () => {
      child.unref();
      if (child.pid) own.add(child.pid);
      done({ pid: child.pid ?? 0 });
    });
    child.once("exit", () => { if (child.pid) own.delete(child.pid); });
  } catch (e) { done({ error: `could not start loki: ${(e as Error).message}` }); }
});

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  // Process-local evidence deliberately expires on Hub restart. The stored
  // row still owns the preview until its launcher stops or a person closes it.
  const reported = new Map<string, number>();
  const recent = (p: Preview): boolean => {
    const age = Date.now() - (reported.get(p.id) ?? -Infinity);
    return age >= 0 && age < 20_000;
  };
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const sees = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || a.repos === null || a.repos.includes(repo);
  };
  const mayDecide = (): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (a.kind !== "service" && a.repos === null && a.scopes.includes("work:start") && mayAct(a, "retry").ok);
  };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try {
      const v: unknown = JSON.parse(await c.req.text());
      return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch { return null; }
  };
  const note = (kind: string, target: string, org: string, work: string | null, trace: string, result: "intent" | "ok" | "failed"): void => {
    audit(db, { kind, target, result, detail: JSON.stringify({ by: actorLabel(), work, run: null, trace_id: trace }), org: org || undefined });
  };
  /** The switch and the owner organisation, for the two routes that serve this machine's own preview. */
  const refused = (c: Context, sqlite: Database, org: string): Response | null => {
    if (!switchOn(sqlite, org, "preview")) return bad(c, "Preview is off for your organisation.", "off", 404);
    if (org !== (ownerOrg(db) ?? "")) return bad(c, "A preview runs on this Hub's own machine, for the owner organisation only.", "owner_only", 403);
    return null;
  };

  /** Presses come from any page a person signs in to; what a running preview says of itself comes from this computer only. */
  const elsewhere = (c: Context): Response | null =>
    ctx.act === app || ctx.peerIsLoopback(c) ? null : bad(c, "Only the computer that runs this Hub reports a preview.", "loopback_only", 403);

  const workOf = (sqlite: Database, org: string, id: string): Work | null => {
    if (!id) return null;
    const mine = org === (ownerOrg(db) ?? "") ? "(w.org_id = ? or w.org_id is null)" : "w.org_id = ?";
    return sqlite.query(`select w.origin_repo repo, w.change_id change, w.latest_source source, w.latest_run run, r.pr_url pr, o.state pr_state, o.head_sha head from work_index w left join runs r on r.source_id = w.latest_source and r.run_id = w.latest_run left join pr_outcomes o on o.pr_url = r.pr_url where w.id = ? and ${mine}`).get(id, org) as Work | null;
  };
  /** The head of the pull request, else the commit the newest run made. */
  const commitOf = (w: Work): string | null => {
    if (w.head && COMMIT.test(w.head)) return w.head;
    const found = loadEvents(db, w.source, w.run).findLast((e) => typeof e.data.head_sha === "string" && COMMIT.test(e.data.head_sha));
    return (found?.data.head_sha as string | undefined) ?? null;
  };
  const end = (sqlite: Database, p: Preview, state: "down" | "failed", why: string | null): void => {
    const ended = sqlite.query(`update previews set state = ?, why = ?, ended_at = ? where id = ? and org_id = ? and ${LIVE}`).run(state, why, new Date().toISOString(), p.id, p.org_id);
    if (ended.changes === 1) reported.delete(p.id);
    // An install or a start holds the command, so it cannot read "down" yet: its group is told once.
    if (state !== "down" || ended.changes !== 1 || !p.pid || !own.delete(p.pid)) return;
    try { process.kill(-p.pid, "SIGTERM"); } catch { /* it ended by itself */ }
  };
  /** A preview does not outlive a stop, its work or the command that the Hub started for it. The command reads "down" and takes the app away. */
  const settle = (sqlite: Database, org: string): void => {
    const rows = sqlite.query(`select * from previews where org_id = ? and ${LIVE}`).all(org) as Preview[];
    if (rows.length === 0) return;
    syncWork(db);
    for (const p of rows) {
      const w = p.work ? workOf(sqlite, org, p.work) : null;
      const why = stoppedFor(sqlite, { org }) ? "Everything was stopped."
        : w?.change && workEndSay(sqlite, org, w.change)?.over ? "It ended with the work."
          : commandGone(sqlite instanceof PgDatabase, p.why, p.pid) ? "The preview ended by itself." : null;
      if (why) end(sqlite, p, "down", why);
    }
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  /** Why the press to open this work does not start, or null. */
  const openNo = (sqlite: Database, org: string, w: Work, work: string): string | null => {
    if (!switchOn(sqlite, org, "preview")) return "Preview is off for your organisation.";
    if (org !== (ownerOrg(db) ?? "")) return "A preview runs on this Hub's own machine, for the owner organisation only.";
    if (!w.repo || !checkoutOf(db, w.repo)) return `This Hub's computer has no copy of ${w.repo ?? "this repository"}, so it cannot run it here. On a computer that has one, run: loki control preview up --work ${work}`;
    if (stoppedFor(sqlite, { org })) return "Everything is stopped, so no preview is started.";
    if (!mayDecide()) return "Your role does not start a preview.";
    return commitOf(w) ? null : "This work has no change yet.";
  };

  const view = (sqlite: Database, work: string) => {
    const org = orgOfCaller(sqlite);
    settle(sqlite, org);
    const found = workOf(sqlite, org, work), w = found && (!found.repo || sees(normRepo(found.repo))) ? found : null;
    const all = sqlite.query(`select * from previews where org_id = ? order by at desc, ${rowTie(sqlite)} desc`).all(org) as Preview[];
    const shownRows = all.filter((p) => sees(p.repo) && (!work || p.work === work) && p.state !== "pictures");
    const previews = shownRows.map((p) => ({ id: p.id, address: p.address, state: p.state, by: p.by, at: p.at,
      ...(p.state === "up" ? { availability: recent(p) ? "reported" : "unconfirmed" } : {}),
    }));
    const rows = sqlite.query("select p.*, v.repo as repo, v.work as work, v.commit_sha from preview_points p join previews v on v.id = p.preview_id and v.org_id = p.org_id where p.org_id = ? order by p.at desc").all(org) as PointRow[];
    const points = rows.filter((p) => sees(p.repo) && (!work || p.work === work)).map((p) => {
      const shown = pointBrief(p);
      return { id: p.id, route: p.route, element: p.element, text: p.text, by: p.by, state: waits(p) ? "said" : p.state, work: p.work, repo: p.repo, shown, seen: sha(shown), expected: waits(p) ? expectedFor(db, org, p.repo, shown) : null, at: p.at };
    });
    const waiting = points.filter((p) => p.state === "said").length;
    const say = !switchOn(sqlite, org, "preview") ? "Preview is off for your organisation."
      : previews.length === 0 && waiting === 0 ? "No preview yet."
        : waiting === 0 ? "No change is waiting for a yes." : `${waiting} change${waiting === 1 ? " is" : "s are"} waiting for a yes.`;
    const repo = w?.repo ? normRepo(w.repo) : null;
    const up = work && repo ? shownRows.find((p) => p.state === "up" && p.repo === repo) : undefined;
    const head = w ? commitOf(w) : null;
    const starting = !!(work && w) && shownRows.some((p) => p.state === "starting");
    const last = work && w ? shownRows[0] : undefined;
    const no = work && w ? openNo(sqlite, org, w, work) : null;
    const live = work && w ? all.find((p) => p.work === work && sees(p.repo) && (p.state === "starting" || p.state === "up")) : undefined;
    return {
      previews, points, say,
      held_say: live ? heldElsewhere(sqlite instanceof PgDatabase, live) : null,
      of: w ? { source: w.source, run: w.run, pr: w.pr } : null,
      running: up ? {
        id: up.id, address: up.address, by: up.by, at: up.at, data: up.data, commit: up.commit_sha,
        availability: !recent(up) || !up.commit_sha || !head ? "unconfirmed" : up.commit_sha !== head ? "superseded" : "reported",
      } : null,
      starting,
      failed: last?.state === "failed" ? { why: last.why ?? "The preview did not start." } : null,
      ended: last?.state === "down" ? { why: last.why ?? "The preview is down." } : null,
      open_say: no,
      can: {
        decide: mayDecide() && !!ctx.sqlite && canStart(ctx.sqlite, !!ctx.queue),
        open: !!w && !no && !up && !starting,
        stop: (!!up || starting) && person(),
        remark: !!w?.repo && person() && switchOn(sqlite, org, "preview") && org === (ownerOrg(db) ?? ""),
      },
    };
  };

  app.get("/v1/preview", (c) => (ctx.sqlite ? c.json(view(ctx.sqlite, c.req.query("work") ?? "")) : bad(c, "This Hub cannot keep previews.", "no_store", 503)));

  app.put("/v1/preview", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep previews.", "no_store", 503);
    const org = orgOfCaller(sqlite);
    const b = await json(c), state = b?.["state"];
    const no = refused(c, sqlite, org);
    if (no && (state !== "down" || org !== (ownerOrg(db) ?? ""))) return no;
    if (state === "down") {
      const row = sqlite.query("select * from previews where id = ? and org_id = ?").get(String(b?.["id"] ?? ""), org) as Preview | null;
      if (!row || !sees(row.repo)) return bad(c, "No such preview.", "no_preview", 404);
      const trace = traceOfAct(null, `preview.down:${row.id}`);
      note("preview.down", row.repo, org, row.work, trace, "intent");
      end(sqlite, row, "down", null);
      note("preview.down", row.repo, org, row.work, trace, "ok");
      return c.json({ id: row.id, say: "The preview is down." });
    }
    if (state === "wanted") {
      if (!person()) return bad(c, "A person opens a preview; an agent cannot.", "person_only", 403);
      if (!mayDecide()) return bad(c, "Your role does not start a preview.", "forbidden", 403);
      settle(sqlite, org);
      const work = typeof b?.["work"] === "string" ? b["work"].slice(0, 200) : "";
      syncWork(db);
      const w = workOf(sqlite, org, work);
      if (!w || (w.repo && !sees(normRepo(w.repo)))) return bad(c, "No such work.", "no_work", 404);
      const there = sqlite.query(`select * from previews where org_id = ? and work = ? and ${LIVE} order by at desc limit 1`).get(org, work) as Preview | null;
      if (there) return c.json({ id: there.id, say: heldElsewhere(sqlite instanceof PgDatabase, there) ?? "The change is starting on the Hub's computer." });
      const stop = openNo(sqlite, org, w, work);
      if (stop) return bad(c, stop, "not_started", 409);
      const repo = normRepo(w.repo!), dir = checkoutOf(db, repo)!, commit = commitOf(w)!;
      const id = `prv-${randomBytes(8).toString("hex")}`, trace = traceOfAct(null, `preview.start:${id}`);
      // The row is written before the start, so a second press meets it, also one on another Hub of this store. Until the command runs it holds this
      // Hub's own process, so a Hub that stopped halfway leaves no preview that starts for ever. On a shared store that holds only for a Hub that comes
      // back under the same host name: under another one the row stays until a person stops it (heldElsewhere says so).
      const row = sqlite.query(`insert into previews (id, org_id, work, repo, address, state, by, at, commit_sha, pid, why) select ?, ?, ?, ?, '', 'starting', ?, ?, ?, ?, ? where not exists (select 1 from previews where org_id = ? and work = ? and ${LIVE})`)
        .run(id, org, work, repo, actorLabel(), new Date().toISOString(), commit, process.pid, hostname(), org, work);
      if (row.changes !== 1) return bad(c, "This change is already starting.", "starting", 409);
      note("preview.start", repo, org, work, trace, "intent");
      const argv = [ctx.startBin ?? "loki", "control", "preview", "up", "--work", work, "--commit", commit, "--id", id];
      const env = { ...hubEnv(c.req.url), PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" };
      const res = ctx.spawnImpl ? await ctx.spawnImpl(argv, dir, () => {}, env) : await startClean(argv, dir, env);
      if ("error" in res) {
        const why = redactSecrets(res.error).slice(0, 300);
        sqlite.query(`update previews set state = 'failed', why = ?, ended_at = ? where id = ? and org_id = ? and ${LIVE}`).run(why, new Date().toISOString(), id, org);
        note("preview.start", repo, org, work, trace, "failed");
        return bad(c, why, "not_started", 409);
      }
      sqlite.query("update previews set pid = ? where id = ? and org_id = ?").run(res.pid || null, id, org);
      note("preview.start", repo, org, work, trace, "ok");
      return c.json({ id, say: "The change is starting on the Hub's computer." });
    }
    const far = elsewhere(c);
    if (far) return far;
    if (state === "heartbeat") settle(sqlite, org);
    const held = typeof b?.["id"] === "string" && b["id"] ? sqlite.query("select * from previews where id = ? and org_id = ?").get(b["id"], org) as Preview | null : null;
    if (state === "heartbeat") {
      if (!held || !sees(held.repo)) return bad(c, "No such preview.", "no_preview", 404);
      if (held.state !== "up") return bad(c, "That preview is down.", "preview_down", 409);
      if (!held.commit_sha || b?.["commit"] !== held.commit_sha || b["address"] !== held.address)
        return bad(c, "The preview address or revision changed.", "preview_changed", 409);
      reported.set(held.id, Date.now());
      return c.json({ id: held.id });
    }
    if (state === "failed") {
      if (!held || !sees(held.repo)) return bad(c, "No such preview.", "no_preview", 404);
      if (held.state !== "starting" && held.state !== "up") return bad(c, "That preview is down.", "preview_down", 409);
      const trace = traceOfAct(null, `preview.failed:${held.id}`);
      note("preview.failed", held.repo, org, held.work, trace, "intent");
      end(sqlite, held, "failed", redactSecrets(typeof b?.["why"] === "string" ? b["why"] : "The preview did not start.").slice(0, 300));
      note("preview.failed", held.repo, org, held.work, trace, "ok");
      return c.json({ id: held.id, say: "Kept why the preview did not start." });
    }
    if (state === "up" && typeof b?.["id"] === "string" && b["id"]) {
      const address = typeof b["address"] === "string" ? b["address"] : "";
      if (!held || !sees(held.repo)) return bad(c, "No such preview.", "no_preview", 404);
      if (held.state !== "starting") return bad(c, "That preview is down.", "preview_down", 409);
      if (!ADDRESS.test(address)) return bad(c, "A preview answers on a loopback address.");
      if (!held.commit_sha || b["commit"] !== held.commit_sha || typeof b["repo"] !== "string" || normRepo(b["repo"]) !== held.repo)
        return bad(c, "The reported preview repository or revision differs from the reservation.", "preview_changed", 409);
      if (stoppedFor(sqlite, { org })) return bad(c, "Everything is stopped, so no preview is added.", "stopped", 409);
      const data = typeof b["data"] === "string" ? redactSecrets(b["data"]).slice(0, 300) : null;
      const trace = traceOfAct(null, `preview.up:${held.id}`);
      note("preview.up", held.repo, org, held.work, trace, "intent");
      sqlite.query("update previews set state = 'up', address = ?, data = ? where id = ? and org_id = ?").run(address, data, held.id, org);
      reported.set(held.id, Date.now());
      note("preview.up", held.repo, org, held.work, trace, "ok");
      return c.json({ id: held.id, say: `The preview of ${held.repo} is up.` });
    }
    const named = typeof b?.["repo"] === "string" ? b["repo"] : "", address = typeof b?.["address"] === "string" ? b["address"] : "";
    const work = typeof b?.["work"] === "string" && b["work"] ? b["work"].slice(0, 200) : null;
    if (state !== "up" || !REPO.test(named) || !ADDRESS.test(address)) return bad(c, "A preview is up or down, with its repository (owner/name) and its loopback address.");
    const repo = normRepo(named);
    if (!sees(repo)) return bad(c, "No such repository.", "no_repo", 404);
    if (work && normRepo(workOf(sqlite, org, work)?.repo ?? "") !== repo)
      return bad(c, "The preview repository differs from the selected work.", "preview_changed", 409);
    if (stoppedFor(sqlite, { org })) return bad(c, "Everything is stopped, so no preview is added.", "stopped", 409);
    const id = `prv-${randomBytes(8).toString("hex")}`, trace = traceOfAct(null, `preview.up:${id}`);
    note("preview.up", repo, org, work, trace, "intent");
    const data = typeof b?.["data"] === "string" ? redactSecrets(b["data"]).slice(0, 300) : null;
    const commit = typeof b?.["commit"] === "string" && COMMIT.test(b["commit"]) ? b["commit"] : null;
    sqlite.query("insert into previews (id, org_id, work, repo, address, state, by, at, data, commit_sha) values (?, ?, ?, ?, ?, 'up', ?, ?, ?, ?)").run(id, org, work, repo, address, actorLabel(), new Date().toISOString(), data, commit);
    if (commit) reported.set(id, Date.now());
    note("preview.up", repo, org, work, trace, "ok");
    return c.json({ id, say: `The preview of ${repo} is up.` });
  });

  app.put("/v1/preview/points", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep previews.", "no_store", 503);
    const org = orgOfCaller(sqlite), no = refused(c, sqlite, org);
    if (no) return no;
    const b = await json(c);
    // A remark made on the pictures, with no preview running, names its work.
    const work = !b?.["preview_id"] && typeof b?.["work"] === "string" ? b["work"].slice(0, 200) : "";
    let row: Preview | null = null, p: ReturnType<typeof readPoint>;
    if (work) {
      if (!person()) return bad(c, "A person says what should change; an agent cannot.", "person_only", 403);
      syncWork(db);
      const w = workOf(sqlite, org, work);
      if (!w?.repo || !sees(normRepo(w.repo))) return bad(c, "No such work.", "no_work", 404);
      const route = typeof b?.["route"] === "string" ? b["route"] : "";
      p = readPoint({ ...b, element: `the picture of ${route}`.slice(0, 300), area: null });
      if ("error" in p) return bad(c, p.error);
      row = sqlite.query("select * from previews where org_id = ? and work = ? and state = 'pictures'").get(org, work) as Preview | null;
      if (!row) {
        const made = `prv-${randomBytes(8).toString("hex")}`;
        sqlite.query("insert into previews (id, org_id, work, repo, address, state, by, at) values (?, ?, ?, ?, '', 'pictures', ?, ?)").run(made, org, work, normRepo(w.repo), actorLabel(), new Date().toISOString());
        row = sqlite.query("select * from previews where id = ? and org_id = ?").get(made, org) as Preview;
      }
    } else {
      const far = elsewhere(c);
      if (far) return far;
      row = sqlite.query("select * from previews where id = ? and org_id = ?").get(String(b?.["preview_id"] ?? ""), org) as Preview | null;
      if (!row || !sees(row.repo)) return bad(c, "No such preview.", "no_preview", 404);
      if (row.state !== "up") return bad(c, "That preview is down.", "preview_down", 409);
      p = readPoint(b);
      if ("error" in p) return bad(c, p.error);
    }
    const id = `pt-${randomBytes(8).toString("hex")}`, trace = traceOfAct(null, `preview.point:${id}`);
    note("preview.point", row.repo, org, row.work, trace, "intent");
    sqlite.query("insert into preview_points (id, org_id, preview_id, route, element, text, area, by, state, item_id, trace_id, at) values (?, ?, ?, ?, ?, ?, ?, ?, 'said', null, ?, ?)")
      .run(id, org, row.id, maskForModel(p.route), maskForModel(p.element), maskForModel(p.text), p.area, actorLabel(), trace, new Date().toISOString());
    note("preview.point", row.repo, org, row.work, trace, "ok");
    return c.json({ id, say: work ? "Kept. It becomes work only after a yes." : "Kept. It starts only after a yes on the Hub." });
  });

  app.post("/v1/preview/points/:id/decide", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep previews.", "no_store", 503);
    if (currentActor()?.kind === "service") return bad(c, "A person decides on a change; an agent cannot.", "person_only", 403);
    const b = await json(c), org = orgOfCaller(sqlite), id = c.req.param("id");
    const p = sqlite.query("select p.*, v.repo as repo, v.work as work, v.commit_sha from preview_points p join previews v on v.id = p.preview_id and v.org_id = p.org_id where p.id = ? and p.org_id = ?").get(id, org) as PointRow | null;
    if (!p || !sees(p.repo)) return bad(c, "No such change.", "no_point", 404);
    const drop = b?.["drop"] === true;
    if (!drop && b?.["yes"] !== true) return bad(c, "Say yes to make the change, or drop it.");
    if (!waits(p)) return bad(c, "That change was already decided.", "decided", 409);
    if (!mayDecide()) return bad(c, "Your role does not start work.", "forbidden", 403);
    const trace = p.trace_id;
    if (drop) {
      if (sqlite.query("update preview_points set state = 'dropped' where id = ? and org_id = ? and state = 'said'").run(id, org).changes !== 1)
        return bad(c, "The original start is unconfirmed. Check its work before dropping this change.", "retry_unconfirmed", 409);
      note("preview.drop", p.repo, org, p.work, trace, "intent");
      note("preview.drop", p.repo, org, p.work, trace, "ok");
      return c.json({ say: "The change is dropped." });
    }
    const brief = pointBrief(p);
    if (b?.["shown"] !== sha(brief)) return bad(c, "The text changed since it was shown. Read it again.", "text_changed", 409);
    if (stoppedFor(sqlite, { org })) return bad(c, "Everything is stopped, so nothing starts.", "stopped", 409);
    // Work with an open pull request goes on with that pull request. It never gets a second one.
    syncWork(db);
    const w = p.work ? workOf(sqlite, org, p.work) : null, on = w && prOpen(w) ? w : null, number = on ? prNumber(on.pr!) : "";
    const original = on ? `retry-pending:${sha(JSON.stringify([on.source, on.run]))}` : null;
    if (p.item_id?.startsWith("retry-pending:") && p.item_id !== original)
      return bad(c, "The original retry is unconfirmed and its pull request changed. Check its run before starting new work.", "retry_unconfirmed", 409);
    if (p.work && (!w?.repo || normRepo(w.repo) !== p.repo || (p.commit_sha && commitOf(w) !== p.commit_sha)))
      return bad(c, "The selected work or preview revision changed. Review the current preview before starting the change.", "preview_changed", 409);
    if (on) {
      const covered = on.repo ? await openLokiPrs(ctx.ghImpl ?? defaultGh, on.repo) : null;
      if (!covered) return bad(c, `Not started: GitHub could not be read, so Loki cannot tell what is open on pull request ${number}.`, "not_started", 409);
      // The rule of a start: only a draft that lists something open is gone on with.
      if (![...covered.values()].some((x) => x.url === on.pr && x.cover === "continue")) return bad(c, `Not started: Loki goes on with a pull request only for what is open on it. Write this on pull request ${number} and Loki goes on from there.`, "not_started", 409);
      if (stoppedFor(sqlite, { org })) return bad(c, "Everything is stopped, so nothing starts.", "stopped", 409); // GitHub may have answered late
    }
    const back = (): void => {
      sqlite.query("update preview_points set state = 'said', item_id = null where id = ? and org_id = ?").run(id, org);
      note("preview.decide", p.repo, org, p.work, trace, "failed");
    };
    if (on && original) {
      if (sqlite.query(`update preview_points set state = 'started', item_id = ? where id = ? and org_id = ? and ${WAITS} and (item_id is null or item_id = ?)`).run(original, id, org, original).changes !== 1) return bad(c, "That change was already decided.", "decided", 409);
      note("preview.decide", p.repo, org, p.work, trace, "intent");
      const by = personKey(currentActor());
      const asked = JSON.stringify({ note: maskForModel(brief), request_id: pointRetryId(org, id), ...(by === personKey(null) ? {} : { by }) });
      const res = await startAgain(ctx, sqlite, on.source, on.run, asked, by === personKey(null) ? currentActor() : { kind: "owner", label: ctx.owner ?? "owner" }, c.req.url);
      const got = (await res.json().catch(() => null)) as { error?: string; code?: string; note_carried?: boolean; note_reason?: string; item?: { id?: unknown } } | null;
      if (!got || res.status >= 500 || got.code === "retry_reserved" || got.code === "dedupe_conflict")
        return bad(c, "The original retry is unconfirmed. Check its run before starting again.", "retry_unconfirmed", 409);
      // an item that was already open keeps its own request, so the remark would be lost
      if (!res.ok || got?.note_carried === false) {
        back();
        return bad(c, String(got?.error ?? got?.note_reason ?? "The start was refused."), "not_started", 409);
      }
      const item = got?.item?.id === undefined ? null : String(got.item.id);
      sqlite.query("update preview_points set item_id = ? where id = ? and org_id = ?").run(item ?? `retry:${on.run}`, id, org);
      note("preview.decide", p.repo, org, p.work, trace, "ok");
      return c.json({ say: `Loki goes on with pull request ${number} for this.`, item_id: item });
    }
    note("preview.decide", p.repo, org, p.work, trace, "intent");
    const r = startBrief(sqlite, !!ctx.queue, { brief: maskForModel(brief), repo: p.repo, via: `point:${id}` }, {
      current: () => !!sqlite.query(`select 1 from preview_points where id = ? and org_id = ? and ${WAITS} and item_id is null`).get(id, org),
      accept: (item) => {
        if (sqlite.query(`update preview_points set state = 'started', item_id = ? where id = ? and org_id = ? and ${WAITS}`).run(item, id, org).changes !== 1)
          throw new Error("Preview decision changed.");
      },
    });
    const no = r.status === 200 || r.status === 201 ? await r.begun : null;
    if (no || (r.status !== 200 && r.status !== 201)) {
      if (no) back(); // the local launcher confirmed this reserved item never started
      else note("preview.decide", p.repo, org, p.work, trace, "failed");
      return no ? bad(c, no, "not_started", 409) : c.json(r.body, r.status as 400);
    }
    const item = (r.body["item"] as { id?: unknown } | undefined)?.id;
    note("preview.decide", p.repo, org, p.work, trace, "ok");
    return c.json({ say: ctx.queue ? "The change is queued as work." : "The change runs as work on the computer that runs this Hub.", item_id: item ?? null });
  });
}
