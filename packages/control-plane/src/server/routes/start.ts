// CPE-07: POST /v1/runs (and the /v1/start alias) starts a run. Registered on the loopback-only router, so a non-loopback bind never has it.
// Hub multi-issue start: POST /v1/repos/start-issues (plan 2026-12-09 section 10), on the same router and behind the same guards, in the same order.
import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import type { StartPlan } from "../spawn.ts";
import { isLoopbackHost } from "../auth.ts";
import { audit } from "../audit.ts";
import { basename, resolve } from "node:path";
import { parseRemote, writeBatch } from "../../../../../loki-ts/src/util/repo_record.ts";
import { processStartTime } from "../../../../../loki-ts/src/util/run_pid.ts";
import { checkMany, hubEnv, makeAppFolder, planMany, planStart, registryRepos, runCheck, spawnStart, START_BODY_MAX, spawnWatched, startAnswer, StartRequests, type RunOpts } from "../spawn.ts";
import { addRepo, cloneGh, defaultGh, issueKey, liveLease, openLokiPrs, rememberRepo, repoPathsByName, resolveRepo } from "../repos.ts";
import type { RouteCtx } from "./index.ts";
import { goalFolder } from "./programs.ts";
import { hubStart, hubStartIssues, type QueueResult } from "./queue.ts";

const ISSUE_TARGET = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
export { issueKey };
/** /v1/start's in-flight keys. A plain task: the folder it runs in. An issue target: its repository in that folder (two issues of one repository
 *  planned from one folder would share that checkout), plus the issue's own key, which start-issues checks too. Every owner/repo#N target is
 *  planned from the same server folder, so keying it by the folder alone made one live start block every other repository. */
export function startKeys(target: string | undefined, cwd: string): string[] {
  const m = target ? ISSUE_TARGET.exec(target.trim()) : null;
  const key = m ? parseRemote(`https://github.com/${m[1]}`)?.key : null;
  return key ? [`cwd:${cwd}|${key}`, issueKey(key, Number(m![2]))] : [`cwd:${cwd}`];
}
/** True when keys clash with a start already in flight. Same key, or one folder twice: a plain task (`cwd:X`) clashes with any issue target planned in
 *  X (`cwd:X|<repo>`) and the other way round, so one folder still runs one Hub start at a time; two issue targets of different repositories in X
 *  do not clash with each other (each holds its own `cwd:X|<repo>`). */
export function startClash(keys: readonly string[], inflight: ReadonlySet<string>): boolean {
  for (const k of keys) {
    if (inflight.has(k)) return true;
    if (!k.startsWith("cwd:")) continue;
    const bar = k.indexOf("|");
    if (bar >= 0) { if (inflight.has(k.slice(0, bar))) return true; }
    else for (const f of inflight) if (f.startsWith(`${k}|`)) return true;
  }
  return false;
}
/** One issue's answer. A leased issue also names the run holding it and when that lease runs out at the latest (the page words it). */
export type IssueAnswer = { number: number; status: "started" | "skipped" | "refused"; reason: string | null; code: string | null; run_id?: string; until?: string; pr_url?: string };

/** A browser always sends Origin on a cross-site POST. Absent is a non-browser client (allowed, the peer check still applies); present must be a loopback http(s) origin. */
export function originOk(origin: string | undefined | null): boolean {
  if (origin === undefined || origin === null) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.host);
  } catch { return false; }
}

export function mount(ctx: RouteCtx): void {
  const { act, db, repoDir, local } = ctx;
  // one registry for every Hub start (this file, control.ts retry and resume, and the issues list's "starting now" mark): routes/index.ts makes it
  const inflight = ctx.inflight ?? new Set<string>();
  const requests = ctx.requests ?? new StartRequests(null), watch = { requests, spawnImpl: ctx.spawnImpl ?? spawnStart, watchMs: ctx.startWatchMs ?? 0 };
  // The guards and planning both routes share: loopback JSON only, same-origin, a bounded body, a validated plan. A Response is a refusal.
  // HUB-QUEUE: after the loopback and origin guards, a start the queue takes (routes/queue.ts hubQueues) is enqueued, audited, and answered queued.
  const queued = async (c: Context, kind: string, f: (b: unknown) => QueueResult | null): Promise<Response | null> => {
    if (!ctx.queue || !local(c) || !originOk(c.req.header("origin"))) return null;
    const text = await c.req.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { return null; }
    const r = text.length > START_BODY_MAX ? null : f(body);
    if (!r) return null;
    audit(db, { kind, target: typeof (body as { target?: unknown; repo?: unknown } | null)?.target === "string" ? (body as { target: string }).target : String((body as { repo?: unknown } | null)?.repo ?? ""), result: r.status === 200 ? "queued" : "refused", detail: JSON.stringify(r.body).slice(0, 500) });
    return c.json(r.body, r.status);
  };
  const prepare = async (c: Context, kind: string): Promise<{ plan: Extract<StartPlan, { ok: true }>; target: string | undefined; body: unknown } | Response> => {
    if (!local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return c.json({ error: "body too large" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    const target = typeof (body as { target?: unknown } | null)?.target === "string" ? (body as { target: string }).target : undefined;
    // The dashboard sends the repository's name as it shows it (the GitHub name). When no known folder has that name, the name is resolved through the
    // checkouts Loki has seen and the origins their runs recorded; one match becomes the path, several stay ambiguous, none is refused as before.
    const b = body as { repo?: unknown; program?: unknown } | null, known = [repoDir, ...registryRepos()];
    // a goal that is continued goes on in the folder that holds its record, also when two folders share that name (the Goals page then sends x/good) or the Hub has not listed it yet
    if (b?.program === true && typeof b.repo === "string" && b.repo !== "" && target) { const at = goalFolder(db, repoDir, b.repo, target); if (at) { known.push(at); b.repo = at; } }
    if (b && typeof b.repo === "string" && b.repo !== "" && !b.repo.includes("/") && !known.some((k) => basename(resolve(k)) === b.repo)) {
      const hits = repoPathsByName(db, b.repo);
      if (hits.length === 1) { known.push(hits[0]!); b.repo = hits[0]!; }
      else if (hits.length > 1) { audit(db, { kind, target, result: "refused", detail: `${hits.length} checkouts match ${b.repo}` }); return c.json({ error: `${hits.length} checkouts on this machine belong to ${b.repo}; start the run from the one you mean with loki start` }, 400); }
    }
    const plan = planStart(body, known, ctx.startBin);
    if (!plan.ok) { audit(db, { kind, target, result: "refused", detail: plan.error }); return c.json({ error: plan.error }, plan.status ?? 400); }
    return { plan, target, body };
  };
  const handler = async (c: Context) => {
    const q = await queued(c, "run.start", (b) => ((b as RunOpts | null)?.program === true || typeof (b as { new_app?: unknown } | null)?.new_app === "string" ? null : hubStart(ctx, b))); // a new app is made in a folder on this machine, so it never goes to the queue; HUB-QUEUE: a start for the work queue (routes/queue.ts); null: spawn here. A queue item is one run, so a long goal never goes there
    if (q) return q;
    const p = await prepare(c, "run.start");
    if (p instanceof Response) return p;
    const { plan, target } = p;
    const keys = startKeys(target, plan.cwd), free = () => { for (const k of keys) inflight.delete(k); };
    if (startClash(keys, inflight)) { audit(db, { kind: "run.start", target, result: "conflict", detail: "start already in flight" }); return c.json({ error: keys.length > 1 ? "a run of this repository is already starting or running from this folder, or this issue is already starting from this Hub" : "a run is already starting or running in this repo", code: "start_busy", retry_after_s: 20 }, 409); }
    for (const k of keys) inflight.add(k); // before the folder is made, so two presses at once cannot both start in it
    if (plan.newApp) {
      const made = await makeAppFolder(plan.cwd);
      if (!made.ok) { free(); audit(db, { kind: "run.start", target, result: "refused", detail: made.error }); return c.json({ error: made.error }, 409); }
      rememberRepo(db, plan.cwd);
    }
    const issueM = target ? ISSUE_TARGET.exec(target.trim()) : null;
    const b = p.body as RunOpts;
    const req = requests.open({ kind: "run.start", target: target ?? null, cwd: plan.cwd, issues: issueM ? [Number(issueM[2])] : [], opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles } });
    const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...hubEnv(c.req.url) }, free);
    if ("error" in r) { free(); audit(db, { kind: "run.start", target, result: "error", detail: r.error }); return c.json({ error: r.error }, 500); }
    const a = startAnswer(r.view, plan.newApp ? { folder: plan.cwd, app: plan.newApp } : {});
    audit(db, { kind: "run.start", target, result: r.view.state === "refused" ? "refused" : "started", detail: `pid ${r.view.pid}; request ${req.id}; ${r.view.command}${r.view.state === "refused" ? `; ${r.view.reason ?? ""}` : ""}`.slice(0, 2000) });
    return c.json(a.body, a.status);
  };
  // Check first: the same plan with --dry-run (flags validated, preflight run, provider, model and cap printed; no model call, nothing started).
  // An owner/repo#N target takes the route-only preview of bin/loki, which prints the route and does not read the issue or validate role values.
  act.post("/v1/start/check", async (c: Context) => {
    const p = await prepare(c, "run.check");
    if (p instanceof Response) return p;
    const { plan, target } = p;
    if (plan.argv[1] === "workspace") return c.json({ error: "Check first is not available for workspace runs" }, 400);
    if (plan.newApp) { const made = await makeAppFolder(plan.cwd); if (!made.ok) return c.json({ error: made.error }, 409); }
    const goal = plan.argv.at(-1) === "--program"; // the CLI's dry run has no goal preview and refuses the flag: the other options are checked, and the answer says so
    const r = await (ctx.checkImpl ?? runCheck)([...(goal ? plan.argv.slice(0, -1) : plan.argv), "--dry-run"], plan.cwd, plan.env);
    audit(db, { kind: "run.check", target, result: r.exit === 0 ? "ok" : "failed", detail: `exit ${r.exit}` });
    return c.json({ ok: r.exit === 0, exit: r.exit, output: goal ? `${r.output}\nA long goal has no preview: Loki plans its parts after you start it. Only the options above were checked.` : r.output });
  });
  act.post("/v1/runs", handler);
  act.post("/v1/start", handler);

  // POST /v1/repos/add {repo: "owner/name"} -> gh repo clone into the apps folder, so Start can pick it. 200 {repo, folder}; 409 {error} in gh's own words,
  // or "This repository is already on this machine." Loopback, same-origin, JSON, audited.
  act.post("/v1/repos/add", async (c: Context) => {
    const refuse = (status: 400 | 403 | 409 | 413, error: string, target?: string) => { audit(db, { kind: "repo.add", target, result: "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    if (typeof repo !== "string") return refuse(400, "Name the repository as owner/name, then press Add again.");
    const r = await addRepo(db, ctx.ghImpl ?? cloneGh, repo);
    audit(db, { kind: "repo.add", target: repo.slice(0, 200), result: r.ok ? "added" : "refused", detail: r.ok ? "cloned" : r.error });
    return r.ok ? c.json({ repo: r.repo, folder: r.folder }) : c.json({ error: r.error }, r.status);
  });

  // POST /v1/repos/start-issues {repo, numbers[], where: "managed"|"checkout", checkout?, per_run_usd? (absent, null or empty: no cost cap), parallel?}
  //   -> 200 {ok: true, pid, command, batch, issues: IssueAnswer[]} when at least one issue started (one detached loki start for all of them),
  //   -> 409 {ok: false, error, issues: IssueAnswer[]} when none did (each refused or skipped with its reason), other refusals {error} with 400/403/413/502/500.
  // Per issue: refused when it is already starting from this Hub (key: repository and number) or a live lease in the record holds it; skipped when an
  // open Loki pull request covers it (fail closed: no start when gh cannot list the open pull requests). One audit row per issue.
  act.post("/v1/repos/start-issues", async (c: Context) => {
    const kind = "run.start_issues";
    const q = await queued(c, kind, (b) => hubStartIssues(ctx, b)); // HUB-QUEUE: one queue item per issue instead of a spawn here
    if (q) return q;
    const refuse = (status: 400 | 403 | 413 | 500 | 502, error: string, target?: string) => { audit(db, { kind, target, result: status === 500 || status === 502 ? "error" : "refused", detail: error }); return c.json({ error }, status); };
    if (!local(c)) return refuse(403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(403, "origin not allowed");
    const text = await c.req.text();
    if (text.length > START_BODY_MAX) return refuse(413, "body too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "invalid JSON"); }
    const repo = (body as { repo?: unknown } | null)?.repo;
    const known = typeof repo === "string" ? resolveRepo(db, repo) : null;
    if (!known || !known.ownerName) return refuse(400, "repo is not a GitHub repository this machine knows", typeof repo === "string" ? repo.slice(0, 200) : undefined);
    const target = known.ownerName;
    const first = planMany(body, known.dir ? [known.dir] : [], ctx.startBin);
    if (!first.ok) return refuse(400, first.error, target);
    const m = checkMany(body);
    if (!m.ok) return refuse(400, m.error, target);
    const covered = await openLokiPrs(ctx.ghImpl ?? defaultGh, known.ownerName);
    if (!covered) return refuse(502, "could not list the open pull requests with gh, so a start could open a duplicate; nothing was started", target);
    const answers: IssueAnswer[] = [], go: number[] = [];
    for (const n of m.b.numbers) {
      const lease = liveLease(known.dir, n), pr = covered.get(n);
      if (inflight.has(issueKey(known.key, n))) answers.push({ number: n, status: "refused", reason: "this issue is already starting or running from this Hub", code: "in_flight" });
      else if (lease) answers.push({ number: n, status: "refused", reason: `run ${lease.run_id} holds this issue (until ${lease.expires_at})`, code: "leased", run_id: lease.run_id, until: lease.expires_at });
      else if (pr?.cover === "ready") answers.push({ number: n, status: "skipped", reason: `its Loki pull request ${pr.url} is ready for review; review it there`, code: "covered_by_pr", pr_url: pr.url });
      else if (pr?.cover === "nothing_open") answers.push({ number: n, status: "skipped", reason: `its draft pull request ${pr.url} lists nothing left open; finish it or mark it ready there`, code: "draft_nothing_open", pr_url: pr.url });
      else if (pr) { answers.push({ number: n, status: "started", reason: `continues the draft ${pr.url} (${pr.open_holds} open item${pr.open_holds === 1 ? "" : "s"})`, code: "continue_draft", pr_url: pr.url }); go.push(n); }
      else { answers.push({ number: n, status: "started", reason: null, code: null }); go.push(n); }
    }
    const each = (result: (a: IssueAnswer) => string, detail: (a: IssueAnswer) => string) => { for (const a of answers) audit(db, { kind: "run.start_issue", target: `${target}#${a.number}`, result: result(a), detail: detail(a) }); };
    if (go.length === 0) {
      each((a) => a.status, (a) => a.reason ?? "");
      return c.json({ ok: false, error: "nothing was started", issues: answers }, 409);
    }
    const plan = planMany({ ...(body as object), numbers: go }, [known.dir!], ctx.startBin);
    if (!plan.ok) return refuse(400, plan.error, target);
    const keys = go.map((n) => issueKey(known.key, n));
    for (const k of keys) inflight.add(k);
    const req = requests.open({ kind: "run.start_issues", target, cwd: plan.cwd, recordDir: known.dir, issues: go, opts: m.b.per_run_usd === null ? {} : { budget: m.b.per_run_usd } });
    const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...hubEnv(c.req.url) }, () => { for (const k of keys) inflight.delete(k); });
    if ("error" in r) {
      for (const k of keys) inflight.delete(k);
      each((a) => (a.status === "started" ? "error" : a.status), (a) => (a.status === "started" ? r.error : a.reason ?? ""));
      return c.json({ error: r.error }, 500);
    }
    const v = r.view, shown = v.command;
    if (v.state === "refused") { // the CLI refused at once: no issue of this click started, and each says so in the CLI's own words
      for (const a of answers) if (a.status === "started") { a.status = "refused"; a.reason = v.reason; a.code = "cli_refused"; }
      each((a) => a.status, (a) => (a.code === "cli_refused" ? `request ${req.id}; ${a.reason ?? ""}` : a.reason ?? ""));
      const x = startAnswer(v, { issues: answers });
      return c.json(x.body, x.status);
    }
    let batch: string | null = `hub-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
    try { writeBatch(known.dir!, { id: batch, numbers: go, per_run_usd: m.b.per_run_usd, parallel: m.b.parallel, pid: v.pid, pid_start: processStartTime(v.pid) ?? "", created_at: new Date().toISOString(), where: m.b.where, checkout: m.b.checkout }); } catch { batch = null; }
    each((a) => a.status, (a) => (a.status === "started" ? `pid ${v.pid}; request ${req.id}; batch ${batch ?? "not written"}; ${shown}` : a.reason ?? ""));
    const x = startAnswer(v, { batch, issues: answers });
    return c.json(x.body, x.status);
  });

  // GET /v1/start-requests/:id: what became of one start this Hub spawned (spawn.ts StartView). Loopback only, on the same router as the starts,
  // declared machine in auth.ts (its output is this machine's). 404 code request_not_found once the Hub restarted or it aged out (newest 200 kept).
  act.get("/v1/start-requests/:id", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only", code: "loopback_only" }, 403);
    const r = requests.get(c.req.param("id") ?? "");
    if (!r) return c.json({ error: "this start is not known to this Hub (it restarted since, or the start is older than its last 200)", code: "request_not_found" }, 404);
    requests.look(r);
    return c.json(requests.view(r));
  });
}
