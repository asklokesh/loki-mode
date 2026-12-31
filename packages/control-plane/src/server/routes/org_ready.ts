// Which repositories of an owner build and start their tests. New file: nothing on the Hub kept readiness per repository.
//
//   GET    /v1/org/ready          rows, counts, whether a scan is running, what this viewer may do, and how many repositories ran and delivered
//   PUT    /v1/org/ready          the command's rows replace that owner's rows (partial: only the repositories sent); `scan` reports a step
//   POST   /v1/org/ready/stop     { repo }: ends the recorded scan process of that repository
//   POST   /v1/org/ready/scan     { owner }: starts `loki onboard org <owner>` on this machine
//   DELETE /v1/org/ready?repo=    forgets one row
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { ghHost } from "../../../../../loki-ts/src/util/code_host.ts";
import { parseOnce } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { covers, type View } from "../../db/company.ts";
import { hasTable } from "../../db/migrate.ts";
import { ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import { askedView, currentActor, isLoopbackHost } from "../auth.ts";
import { spawnStart } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { queueSettings } from "./queue.ts";

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const STATES = new Set(["ready", "not_yet", "not_read"]);

interface Stored { org_id: string; owner: string; repo: string; commit_sha: string | null; state: "ready" | "not_yet" | "not_read"; first_error: string | null; build_cmd: string | null; test_cmd: string | null; recipe: string | null; at: string; missing_secret: string | null; scan_id: string }
interface Scan { id: string; org_id: string; owner: string; repo: string; state: "running" | "done" | "stopped" | "closed"; step: string | null; pid: number | null; started_at: string; note: string | null }
const STEPS = new Set(["clone", "install", "build", "test"]);
const RESTARTED = "The Hub restarted while this was being read; it was not finished.";
const ENDED = "The scan ended before this was finished.";
const STOPPED = "It was stopped before it was finished.";
const NOT_REACHED = "Listed for this owner, but no scan has reached it yet.";
const GENERATION = /^ready_[a-f0-9]{24}$/;
const SCOPED_ROOT = "repo-only";
const overlaps = (a: string, b: string): boolean => !a || !b || a === b;
const belongs = (s: Scan, generation: string): boolean => s.id === generation || s.id.startsWith(generation + ":");
type RepoScanScope = { repo: string; org: string; project: string; host: string };
type BoundRepoScan = RepoScanScope & { grant_revision: number };
const SCOPED_RESULT = "repo:";
const scopeId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f]/.test(v);
function scanSelector(value: unknown): RepoScanScope | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4) return null;
  const { repo, org, project, host } = value as Record<string, unknown>;
  if (typeof repo !== "string" || !REPO.test(repo) || repo !== repo.toLowerCase() ||
      repo.split("/").some(part => part === "." || part === "..") ||
      !scopeId(org) || !scopeId(project) || typeof host !== "string" || host.length > 255 ||
      !/^[a-z0-9][a-z0-9.:-]*$/.test(host)) return null;
  return { repo, org, project, host };
}

function retainedScanScope(sqlite: Database, root: Pick<Scan, "id" | "org_id" | "owner" | "step">): BoundRepoScan | null {
  const rows = sqlite.query("select org_id, result, detail from actions where kind='org.scan_scope' and target=? limit 2")
    .all(root.id) as { org_id: string; result: string; detail: string | null }[];
  const row = rows[0];
  if (root.step !== SCOPED_ROOT || rows.length !== 1 || !row?.detail || row.org_id !== root.org_id ||
      row.result !== "bound") return null;
  try {
    const detail = parseOnce(row.detail, "repo scan scope");
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
    const { grant_revision, ...fields } = detail as Record<string, unknown>;
    const pin = scanSelector(fields);
    return pin && pin.org === root.org_id && pin.repo.startsWith(root.owner + "/") &&
      typeof grant_revision === "number" && Number.isSafeInteger(grant_revision) && grant_revision > 0
      ? { ...pin, grant_revision } : null;
  } catch { return null; }
}

function uniqueScanScope(sqlite: Database, repo: string): RepoScanScope | null {
  const host = ghHost(), rows = sqlite.query(`select p.org_id org, p.project_id project, lower(p.repo) repo from project_repos p
    join orgs o on o.id = p.org_id join projects j on j.org_id = p.org_id and j.id = p.project_id
    where lower(p.repo)=? limit 2`).all(repo);
  return host && rows.length === 1 ? scanSelector({ ...rows[0] as object, host }) : null;
}

function rootForRepo(sqlite: Database, root: Pick<Scan, "id" | "org_id" | "owner" | "step">, repo: string): boolean {
  return root.step !== SCOPED_ROOT || retainedScanScope(sqlite, root)?.repo === repo;
}

function grantRevision(sqlite: Database, repo: string): number | undefined {
  const row = sqlite.query("select id from actions where kind='repo.scope_changed' and target=? and result='recorded' order by id desc limit 1")
    .get(repo) as { id: number } | null;
  return row && Number.isSafeInteger(row.id) && row.id > 0 ? row.id : undefined;
}

function currentlyGranted(sqlite: Database, pin: BoundRepoScan): boolean {
  return pin.grant_revision === grantRevision(sqlite, pin.repo) && sameScope(pin, uniqueScanScope(sqlite, pin.repo));
}

function scopedReadback(sqlite: Database, row: {
  scan_id: string | null; org_id: string; owner: string | null; repo: string; commit_sha: string | null; state: Stored["state"] | null;
}): boolean | "static_manifest" {
  if (!row.scan_id?.startsWith(SCOPED_RESULT)) return true;
  const id = row.scan_id.slice(SCOPED_RESULT.length);
  const pin = row.owner && GENERATION.test(id) && retainedScanScope(sqlite, { id, org_id: row.org_id, owner: row.owner, step: SCOPED_ROOT });
  if (!pin || pin.repo !== row.repo || !currentlyGranted(sqlite, pin)) return false;
  const records = sqlite.query(`select outcome.org_id, outcome.result, outcome.detail, outcome.actor,
      (select actor from actions where kind='org.scan_scope' and target=outcome.target limit 1) scope_actor
    from actions outcome where outcome.kind='org.scan_result' and outcome.target=? limit 2`)
    .all(id) as { org_id: string; result: string; detail: string | null; actor: string; scope_actor: string | null }[];
  const record = records[0], exact = { ...pin, commit: row.commit_sha, state: row.state };
  if (records.length !== 1 || record?.org_id !== pin.org || record.result !== "recorded" ||
      !record.detail || !record.actor || record.actor !== record.scope_actor) return false;
  if (record.detail === JSON.stringify(exact)) return true;
  if (row.state !== "not_read" || !row.commit_sha) return false;
  try {
    const inspection = parseOnce(record.detail, "scoped inspection") as Record<string, unknown>;
    const hash = inspection?.inspection_sha256;
    return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) && !/^0+$/.test(hash) &&
      record.detail === JSON.stringify({ ...exact, inspection: "static_manifest", inspection_sha256: hash }) ? "static_manifest" : false;
  } catch { return false; }
}

/** Start with the current inventory so a repository without scan evidence stays visible. */
export function companyReadiness(sqlite: Database, company: string) {
  if (!["org_ready", "org_scans", "project_repos", "teams", "team_repos"].every(table => hasTable(sqlite, table))) return null;
  return sqlite.transaction(() => {
    const inventory = sqlite.query(`select distinct p.org_id, lower(p.repo) repo, r.owner, r.at, r.scan_id, r.state, r.commit_sha
      from project_repos p join orgs o on o.id = p.org_id
      left join org_ready r on r.org_id = p.org_id and r.repo = lower(p.repo)
      where o.company_id = ?`).all(company) as (Pick<Stored, "org_id" | "repo" | "commit_sha"> & { owner: string | null; at: string | null; scan_id: string | null; state: Stored["state"] | null })[];
    const scans = sqlite.query(`select s.id, s.org_id, s.owner, lower(s.repo) repo, s.state, s.started_at, s.step
      from org_scans s where s.org_id = '' or s.org_id in (select id from orgs where company_id = ?)
      order by s.started_at desc`).all(company) as Pick<Scan, "id" | "org_id" | "owner" | "repo" | "state" | "started_at" | "step">[];
    const counts = { ready: 0, not_yet: 0, not_read: 0 };
    let inspected = 0;
    const observed = new Set<string>();
    const key = (org: string, name: string) => JSON.stringify([org, name]);
    for (const row of inventory) {
      const scoped = scans.filter(s => s.owner.toLowerCase() === row.owner?.toLowerCase() && overlaps(s.org_id, row.org_id));
      const repoScan = scoped.find(s => s.repo === row.repo);
      const generation = scoped.find(s => s.repo === "" && GENERATION.test(s.id) && rootForRepo(sqlite, s, row.repo));
      const incomplete = (repoScan && repoScan.state !== "done" && (repoScan.state === "running" || repoScan.started_at >= (row.at ?? ""))) ||
        (generation && generation.id !== row.scan_id && (generation.state === "running" ||
          (generation.state !== "done" && generation.started_at >= (row.at ?? ""))));
      const current = !incomplete && scopedReadback(sqlite, row);
      if (current === "static_manifest") inspected++;
      const state = current === true && (row.state === "ready" || row.state === "not_yet") ? row.state : "not_read";
      counts[state]++;
      if (state !== "not_read") observed.add(key(row.org_id, row.repo));
    }
    const teams = sqlite.query(`select t.org_id, t.id, lower(r.repo) repo from teams t
      join orgs o on o.id = t.org_id left join team_repos r on r.org_id = t.org_id and r.team_id = t.id
      where o.company_id = ?`).all(company) as { org_id: string; id: string; repo: string | null }[];
    const allTeams = new Set(teams.map(t => key(t.org_id, t.id)));
    const incompleteTeams = new Set(teams.filter(t => t.repo === null || !observed.has(key(t.org_id, t.repo))).map(t => key(t.org_id, t.id)));
    return { repos: inventory.length, ...counts, teams: allTeams.size, incomplete_teams: incompleteTeams.size,
      ...(inspected ? { static_manifest_observed: inspected, static_manifest_unread: inventory.length - inspected } : {}) };
  })();
}
export interface RepositoryCounts { ran: number | null; delivered: number | null; delivery_unread: number | null; say: string }
const UNKNOWN_COUNTS: RepositoryCounts = { ran: null, delivered: null, delivery_unread: null, say: "How many repositories ran or delivered is not known." };

/** Distinct repositories in the run records this caller may read: with a run, and with a merged pull request. A repository whose pull request state was
 *  never read, and has no other merged one, is counted apart: it is neither delivered nor known not to be. Null when the records cannot be read. */
function repositoryCounts(sqlite: Database, view: View | undefined, owner: string | null, only?: { repo: string; org?: string }): RepositoryCounts {
  const a = currentActor();
  if (a && a.kind !== "owner" && !a.scopes.includes("runs:read")) return UNKNOWN_COUNTS;
  if (view && view.orgs.length === 0) return UNKNOWN_COUNTS;
  try {
    if (!["runs", "pr_state", "pr_outcomes"].every(table => hasTable(sqlite, table))) return UNKNOWN_COUNTS;
    const rows = sqlite.query(`select distinct r.org_id org, lower(r.origin_repo) repo, r.pr_url url, p.state seen, o.state outcome
      from runs r left join pr_state p on p.pr_url = r.pr_url left join pr_outcomes o on o.pr_url = r.pr_url
      where r.origin_repo is not null and r.origin_repo <> ''`)
      .all() as { org: string | null; repo: string; url: string | null; seen: string | null; outcome: string | null }[];
    const prefix = owner ? `${owner.toLowerCase()}/` : "";
    const ran = new Set<string>(), delivered = new Set<string>(), unread = new Set<string>();
    for (const r of rows) {
      if (only ? r.repo !== only.repo || (only.org !== undefined && r.org !== only.org) : !r.repo.startsWith(prefix)) continue;
      if (view && !covers(view, r.org, r.repo)) continue;
      ran.add(r.repo);
      // as in audit_export.ts: the state of a pull request counts only when its address is in the run's own repository
      if (!r.url?.toLowerCase().includes(`/${r.repo}/`)) continue;
      if (r.seen === "merged" || r.outcome === "merged") delivered.add(r.repo);
      else if (r.seen === null && r.outcome === null) unread.add(r.repo);
    }
    for (const repo of delivered) unread.delete(repo);
    const say = `Run records: ${ran.size} ${ran.size === 1 ? "repository" : "repositories"} ran, ${delivered.size} delivered a merged pull request${
      unread.size ? `, ${unread.size} with a pull request whose state has not been read` : ""}.`;
    return { ran: ran.size, delivered: delivered.size, delivery_unread: unread.size, say };
  } catch { return UNKNOWN_COUNTS; }
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
/** A recorded pid may have been handed to another program since: only a process that is still an onboard scan is signalled. */
const isScan = (pid: number): boolean => /\bonboard\b/.test(spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "");

/** Why a scan that never told the Hub stopped, from what it printed: its own last sentence, else the last line. */
function lastSaid(log: string): string | null {
  let text = "";
  try { text = readFileSync(log, "utf8"); } catch { return null; }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const said = lines.findLast((l) => l.startsWith("loki onboard org: "))?.slice("loki onboard org: ".length) ?? lines.at(-1);
  return said ? `The scan stopped before it could report: ${redactSecrets(said).slice(0, 300)}` : null;
}

const clip = (v: unknown, n: number): string | null => (typeof v === "string" && v !== "" ? v.slice(0, n) : null);
const sameScope = (a: RepoScanScope, b: RepoScanScope | null): boolean =>
  !!b && a.repo === b.repo && a.org === b.org && a.project === b.project && a.host === b.host;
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

/** A repository left its organisation: the scan reading it now is ended. One process reads an owner's repositories in turn, so that scan ends
 *  with it. Returns how many were ended and what could not be reached. */
export function stopRepoScan(sqlite: Database, org: string, repo: string): { stopped: number; missed: string[] } {
  if (!hasTable(sqlite, "org_scans")) return { stopped: 0, missed: [] };
  const running = sqlite.query("select id, org_id, owner, repo, step, pid from org_scans where state = 'running'").all() as Scan[];
  const hit = running.filter((s) => s.org_id === org && (s.repo.toLowerCase() === repo || (s.step === SCOPED_ROOT && retainedScanScope(sqlite, s)?.repo === repo)));
  const missed: string[] = [];
  let stopped = 0;
  const done = new Set<string>();
  for (const s of hit) {
    const generation = s.id.split(":")[0]!;
    if (done.has(s.id)) continue;
    if (s.pid === null) { missed.push(`the scan reading ${repo} runs on another machine, or has only just started: stop it there`); continue; }
    if (alive(s.pid)) {
      if (!isScan(s.pid)) { missed.push(`the scan reading ${repo}: its recorded process is no longer the scan`); continue; }
      try { process.kill(s.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    }
    for (const x of running) if (x.owner === s.owner && (GENERATION.test(generation) ? belongs(x, generation) : x.pid === s.pid)) {
      sqlite.query("update org_scans set state = 'stopped', note = ?, ended_at = ? where id = ?").run(STOPPED, new Date().toISOString(), x.id);
      done.add(x.id);
    }
    stopped++;
  }
  return { stopped, missed };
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
  const scope = (): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ""; };

  const SCAN = "select id, org_id, owner, repo, state, step, pid, started_at, note from org_scans";
  const scansOf = (owner: string): Scan[] => sqlite().query(`${SCAN} where lower(owner) = ?`).all(owner.toLowerCase()) as Scan[];
  const end = (id: string, state: "done" | "stopped" | "closed", note: string | null): void => { sqlite().query("update org_scans set state = ?, note = ?, ended_at = ? where id = ?").run(state, note, new Date().toISOString(), id); };
  /** One row per organisation and repository; repo "" is the scan itself, before and between repositories. */
  const record = (org: string, owner: string, repo: string, step: string | null, pid: number | null, generation?: string): void => {
    const old = sqlite().query(`${SCAN} where org_id = ? and lower(repo) = ? and lower(owner) = ?`).get(org, repo.toLowerCase(), owner.toLowerCase()) as Scan | null;
    if (old && old.state === "stopped" && old.pid === pid && (!generation || belongs(old, generation))) return;
    if (old && generation && belongs(old, generation) && old.state === "running") {
      sqlite().query("update org_scans set step = ?, pid = ? where id = ?").run(step, pid, old.id);
      return;
    }
    const started = old && old.state === "running" ? old.started_at : new Date().toISOString();
    // The row is replaced, so how the earlier try ended is kept: a retry never takes a stopped or failed try out of the count.
    if (old && old.repo !== "" && old.state !== "running")
      recordAction(sqlite(), { kind: "org.scan_replaced", target: owner.toLowerCase(), result: old.state, org: old.org_id || undefined,
        detail: JSON.stringify({ org: old.org_id, repo: old.repo.toLowerCase(), started_at: old.started_at }) });
    if (old) sqlite().query("delete from org_scans where id = ?").run(old.id);
    sqlite().query("insert into org_scans (id, org_id, owner, repo, state, step, pid, started_at, ended_at, note) values (?,?,?,?,?,?,?,?,?,?)")
      .run(generation ? repo ? `${generation}:${randomBytes(8).toString("hex")}` : generation : `scan_${randomBytes(8).toString("hex")}`, org, owner, repo, "running", step, pid, started, null, null);
  };
  /** why: a reason reported from the scanning machine. It is kept on the scan's own row only; repository rows take the fixed note. */
  const closeRunning = (owner: string, note: string, its: (s: Scan) => boolean = () => true, finished = false, why?: string): void => {
    const running = scansOf(owner).filter((s) => s.state === "running" && its(s));
    const incomplete = running.some((s) => s.repo !== "");
    for (const s of running) {
      const done = s.repo === "" && finished && !incomplete;
      end(s.id, done ? "done" : "closed", done ? null : s.repo === "" ? why ?? note : note);
    }
  };
  /** The tries a later one replaced, as this viewer may count them. */
  const earlierOf = (owner: string, view: View | undefined, only?: RepoScanScope) => {
    const past = (sqlite().query("select result, detail from actions where kind = 'org.scan_replaced' and target = ?").all(owner.toLowerCase()) as { result: string; detail: string | null }[])
      .filter((row) => {
        let d: { org?: unknown; repo?: unknown };
        try { d = JSON.parse(row.detail ?? "") as typeof d; } catch { return false; }
        if (typeof d.org !== "string" || typeof d.repo !== "string") return false;
        if (only) return d.org === only.org && d.repo === only.repo;
        return !view || covers(view, d.org, d.repo);
      });
    const ended = (state: Scan["state"]) => past.filter((row) => row.result === state).length;
    return { total: past.length, finished: ended("done"), stopped: ended("stopped"), closed_without_result: ended("closed") };
  };
  const roots = (owner: string): Scan[] => scansOf(owner).filter((s) => !s.repo && GENERATION.test(s.id));
  const begin = (owner: string, org: string, pid: number | null, replace: boolean): string | null => {
    const legacy = scansOf(owner).filter((s) => !s.repo && !GENERATION.test(s.id) && s.state === "running" && overlaps(s.org_id, org));
    if (legacy.some((s) => s.pid === null || alive(s.pid))) return null;
    const active = roots(owner).filter((s) => s.state === "running" && overlaps(s.org_id, org));
    if (active.some((s) => s.org_id !== org || !replace)) return null;
    for (const previous of active) closeRunning(owner, ENDED, (s) => belongs(s, previous.id));
    const generation = `ready_${randomBytes(12).toString("hex")}`;
    record(org, owner, "", null, pid, generation);
    return generation;
  };
  // What was running when the Hub went down: a process still alive keeps running, anything else is closed.
  if (ctx.sqlite) for (const s of sqlite().query(`${SCAN} where state = 'running'`).all() as Scan[]) if (s.pid === null || !alive(s.pid)) end(s.id, "closed", RESTARTED);

  const answer = (view: View | undefined, asked: string | null, only?: RepoScanScope, offerScopes = false, soloRepo?: string, broadHost?: string | null) => {
    const all = (sqlite().query("select org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, at, missing_secret, scan_id from org_ready order by at desc, repo").all() as Stored[])
      .filter((r) => soloRepo ? r.org_id === "" && r.repo === soloRepo : (!only || only.org === r.org_id) && (!view || covers(view, r.org_id, r.repo)));
    const scans = soloRepo ? [] : (sqlite().query(`${SCAN} order by started_at desc`).all() as Scan[]).filter((s) =>
      (!only || only.org === s.org_id) && (!view || (s.repo === "" ? s.org_id === "" || view.orgs.includes(s.org_id) : covers(view, s.org_id, s.repo))));
    const owner = asked ?? scans[0]?.owner ?? all[0]?.owner ?? null;
    const mineNow = scans.filter((s) => s.owner.toLowerCase() === owner?.toLowerCase() && (!only ||
      (s.repo ? s.repo === only.repo : rootForRepo(sqlite(), s, only.repo))));
    for (const s of mineNow) if (s.state === "running" && s.pid !== null && !alive(s.pid)) { end(s.id, "closed", ENDED); s.state = "closed"; s.note = ENDED; }
    const may = mayAdmin() && currentActor()?.kind !== "service";
    const active = mineNow.filter((s) => !s.repo && s.state === "running" && GENERATION.test(s.id));
    const kept = new Map(all.filter((r) => r.owner.toLowerCase() === owner?.toLowerCase() && (!only || r.repo === only.repo)).map((r) => {
      const readback = scopedReadback(sqlite(), r), staleScope = !readback || !!only && !r.scan_id.startsWith(SCOPED_RESULT);
      const refreshing = staleScope || active.some((s) => overlaps(s.org_id, r.org_id) && r.scan_id !== s.id && rootForRepo(sqlite(), s, r.repo));
      return [r.repo.toLowerCase(), {
        repo: r.repo, state: refreshing || soloRepo ? "not_read" as const : r.state,
        first_error: staleScope ? "The current scope or scan evidence could not be confirmed. Review the repository before scanning again." : refreshing ? null : r.first_error,
        build_cmd: refreshing ? null : r.build_cmd, test_cmd: refreshing ? null : r.test_cmd,
        recipe_file: !refreshing && !soloRepo && r.recipe ? `.loki/onboard/${r.repo}.json` : null, commit: refreshing ? null : r.commit_sha, at: r.at,
        running_since: null as string | null, step: null as string | null, missing_secret: refreshing ? null : r.missing_secret, can_stop: false as boolean, scan_id: null as string | null,
        ...(!refreshing && soloRepo ? { retained_state: r.state } : {}),
        ...(!refreshing && !soloRepo && r.scan_id.startsWith(SCOPED_RESULT) ? { completed_scan_id: r.scan_id.slice(SCOPED_RESULT.length) } : {}),
        ...(!refreshing && readback === "static_manifest" ? { inspection: readback } : {}),
      }] as const;
    }));
    for (const s of mineNow) {
      if (s.repo === "" || s.state === "done") continue;
      const key = s.repo.toLowerCase(), old = kept.get(key);
      const blank = { repo: s.repo, state: "not_read" as const, first_error: null as string | null, build_cmd: null, test_cmd: null, recipe_file: null, commit: null, at: s.started_at, running_since: null as string | null, step: null as string | null, missing_secret: null, can_stop: false, scan_id: s.id };
      if (s.state === "running") kept.set(key, { ...blank, running_since: s.started_at, step: s.step, can_stop: may && s.pid !== null });
      else if (!old || old.at <= s.started_at) kept.set(key, { ...blank, first_error: s.note });
    }
    if (only && !kept.has(only.repo)) kept.set(only.repo, { repo: only.repo, state: "not_read", first_error: null,
      build_cmd: null, test_cmd: null, recipe_file: null, commit: null, at: "", running_since: null, step: null,
      missing_secret: null, can_stop: false, scan_id: null });
    const rows = [...kept.values()].sort((a, b) => a.repo.localeCompare(b.repo)).map(row => {
      const pin = offerScopes ? uniqueScanScope(sqlite(), row.repo) : null;
      return pin ? { ...row, scan_scope: pin } : row;
    });
    const counts = { ready: rows.filter((r) => r.state === "ready").length, not_yet: rows.filter((r) => r.state === "not_yet").length, not_read: rows.filter((r) => r.state === "not_read").length };
    // Each repository's latest recorded attempt. Forgetting a row keeps its scan, so it is still counted here; the ones a retry replaced are `earlier`.
    const tried = mineNow.filter((s) => s.repo !== ""), inState = (state: Scan["state"]) => tried.filter((s) => s.state === state).length;
    const attempts = { total: tried.length, running: inState("running"), finished: inState("done"), stopped: inState("stopped"), closed_without_result: inState("closed"),
      earlier: earlierOf(soloRepo ? "" : owner ?? "", view, only) };
    const busy = mineNow.some((s) => s.state === "running");
    const latest = mineNow.find((s) => s.repo === "" && (only || s.step !== SCOPED_ROOT));
    const summary = rows.length === 0 ? "No repository has been scanned yet." : `${counts.ready} ready, ${counts.not_yet} not yet, ${counts.not_read} not read, of ${rows.length}.`;
    // A scan of no organisation is the machine owner's: its note can name their repositories or local paths, so nobody else is shown it.
    const a = currentActor(), told = !a || a.kind === "owner" || (!!latest?.org_id && !!view?.orgs.includes(latest.org_id));
    const note = !latest?.note ? null : told ? latest.note : ENDED;
    const say = soloRepo ? "This solo Hub can show retained results. Older records do not confirm the original code host or the current checkout."
      : busy ? only ? `Scanning ${only.repo}.` : `Scanning repositories for ${owner}.`
      : note ? `${note}${/[.!?]$/.test(note) ? "" : "."} ${summary}` : summary;
    const scanHost = offerScopes ? ghHost() : broadHost;
    const repositories = repositoryCounts(sqlite(), view, owner, only ? { repo: only.repo, org: only.org } : soloRepo ? { repo: soloRepo } : undefined);
    return { owner, rows, counts, attempts, repositories, scanning: busy, say, ...(only && offerScopes ? { scan_scope: only } : {}),
      ...(only ? { read_host: only.host } : {}), ...(soloRepo ? { retained_only: true } : {}),
      ...(scanHost ? { scan_host: scanHost } : {}),
      can: { scan: !soloRepo && mayScan() && !busy, forget: !soloRepo && mayAdmin(), ...(offerScopes && scanHost ? { scan_repo: true } : {}) } };
  };

  app.get("/v1/org/ready", (c) => {
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    const ownerHere = currentActor()?.kind === "owner" && ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host"));
    const canScope = !!ctx.tenancy && ownerHere;
    const repo = c.req.query("repo"), asked = c.req.query("owner") || null;
    if (repo === undefined) return c.json(answer(v.view, asked, undefined, canScope, undefined, ownerHere && ctx.local(c) && mayScan() ? ghHost() : null));
    if (c.req.queries("repo")?.length !== 1 || !REPO.test(repo) || repo !== repo.toLowerCase() ||
        (asked !== null && !repo.startsWith(asked + "/"))) return bad(c, "Use a canonical owner/repository selector.", "bad_scope");
    if (!ctx.tenancy && ownerHere && !v.view && c.req.query("org") === undefined)
      return c.json(answer(undefined, repo.split("/")[0]!, undefined, false, repo));
    const pin = uniqueScanScope(sqlite(), repo);
    if (!pin || (v.view && !covers(v.view, pin.org, repo)))
      return bad(c, "No repository in this scope.", "repo_not_in_org", 404);
    return c.json(answer(v.view, repo.split("/")[0]!, pin, canScope));
  });

  app.put("/v1/org/ready", async (c) => {
    const b = await json(c);
    const owner = typeof b?.owner === "string" && OWNER.test(b.owner) ? b.owner : "";
    if (!b || !owner || !Array.isArray(b.rows)) return bad(c, "owner and rows are required");
    const rows = (b.rows as Record<string, unknown>[]).filter((r) => r && typeof r.repo === "string" && REPO.test(r.repo) && r.repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`) && STATES.has(String(r.state)));
    if (rows.length !== b.rows.length || new Set(rows.map((r) => String(r.repo).toLowerCase())).size !== rows.length)
      return bad(c, "Supply one valid readiness row per repository of this owner.");
    const held = rows.map((r) => ({ r, repo: String(r.repo), org: tenantOf(db, String(r.repo)) ?? "" }));
    const no = held.find((h) => !mine(h.org, h.repo));
    if (no) return bad(c, `${no.repo} is not a repository of your organisation`, "repo_not_in_org", 403);
    const step = b.scan && typeof b.scan === "object" ? b.scan as Record<string, unknown> : null;
    const repo = step?.repo;
    if (step && (typeof repo !== "string" || (repo !== "" && (!REPO.test(repo) || !repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`)))))
      return bad(c, "The scan step must name a repository of this owner or an empty repository.");
    const pid = step && Number.isInteger(step.pid) && (step.pid as number) > 1 && step.host === hostname() ? step.pid as number : null;
    const s = sqlite();
    const outcome = s.transaction((): { generation: string | null } | Response => {
      const org = scope(), known = roots(owner);
      let generation = typeof b.generation === "string" ? b.generation : null;
      if (b.begin === true && (repo !== "" || held.length || b.done === true))
        return bad(c, "Begin a scan before reporting steps or results.");
      if (b.begin === true && queueSettings(s).halted) return bad(c, "Everything on this Hub is stopped.", "stopped", 409);
      if (b.begin === true && b.generation === undefined) {
        generation = begin(owner, org, pid, true);
        return generation ? { generation } : bad(c, "A scan of this owner already runs in an overlapping organisation.", "scan_busy", 409);
      }
      const root = known.find((r) => r.id === generation && r.state === "running" && (!org || r.org_id === org));
      if (b.generation !== undefined ? !root : known.some((r) => overlaps(r.org_id, org)))
        return bad(c, "This scan is no longer current. Start another scan to report new results.", "scan_changed", 409);
      const only = root?.step === SCOPED_ROOT ? retainedScanScope(s, root) : null;
      if (root?.step === SCOPED_ROOT && (currentActor()?.kind !== "owner" || !ctx.local(c) || b.partial !== true))
        return bad(c, "The repository scope no longer matches this scan.", "scan_changed", 409);
      if (root?.step === SCOPED_ROOT && (!only || !currentlyGranted(s, only))) {
        closeRunning(owner, "The repository scope changed during this scan.", (scan) => belongs(scan, root.id));
        return bad(c, "The repository scope no longer matches this scan.", "scan_changed", 409);
      }
      const allowed = (tenant: string, name: string): boolean => mine(tenant, name) &&
        (!root?.org_id || root.org_id === tenant) && (!only || name === only.repo);
      // A scan that lists no repository, or cannot list at all, says why; the reason is kept as the scan's note.
      const failed = b.done === true && !step && held.length === 0 ? clip(b.error, 300) : null;
      if (failed && only && root) {
        if (!root.pid) return bad(c, "A scoped completion requires the original process.", "scan_changed", 409);
        closeRunning(owner, ENDED, (sc) => belongs(sc, root.id), false, failed);
        audit(db, { kind: "org.scan", target: owner, result: "failed", detail: JSON.stringify({ goal: null, work: null, run: root.id, session: null, trace_id: traceOfAct(b.trace_id, root.id) }), org: only.org });
        return { generation };
      }
      if (held.some((h) => !allowed(h.org, h.repo))) return bad(c, "A result is outside this scan's organisation.", "repo_not_in_org", 403);
      if (only && ((b.done === true && held.length !== 1) || (step && (held.length !== 0 || b.done === true ||
          pid === null || (repo === "" && b.begin !== true)))))
        return bad(c, "The scoped scan must report exactly its selected repository.", "scan_changed", 409);
      if (step && typeof repo === "string") {
        const tenant = repo ? tenantOf(db, repo) ?? "" : root?.org_id ?? org;
        if (repo && !allowed(tenant, repo)) return bad(c, "The repository is outside this scan's organisation.", "repo_not_in_org", 403);
        if (root && root.pid !== null && pid !== root.pid)
          return bad(c, "This scan belongs to another process.", "scan_changed", 409);
        if (root && !repo) s.query("update org_scans set pid = coalesce(pid, ?) where id = ?").run(pid, root.id);
        else record(tenant, owner, repo, STEPS.has(String(step.step)) ? String(step.step) : null, pid, generation ?? undefined);
        return { generation };
      }
      if (only && b.done !== true) return { generation };
      if (Array.isArray(b.listed) && b.done !== true) {
        // A name with no result yet is kept as not read, so a stopped scan's total is still the owner's. An earlier result is never replaced.
        for (const name of b.listed as unknown[]) {
          if (typeof name !== "string" || !REPO.test(name) || !name.toLowerCase().startsWith(`${owner.toLowerCase()}/`)) continue;
          const tenant = tenantOf(db, name) ?? "";
          if (!allowed(tenant, name) || s.query("select 1 x from org_ready where org_id = ? and lower(repo) = ?").get(tenant, name.toLowerCase())) continue;
          s.query("insert into org_ready (org_id, owner, repo, state, first_error, scan_id, at) values (?, ?, ?, 'not_read', ?, ?, ?)")
            .run(tenant, owner, name, NOT_REACHED, generation ?? `scan_${randomBytes(8).toString("hex")}`, new Date().toISOString());
        }
        return { generation };
      }
      const selected = only && held[0]?.r;
      if (only && (!root?.pid || !selected || ((selected.state === "ready" || selected.commit != null) &&
          (typeof selected.commit !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(selected.commit)))))
        return bad(c, "A scoped completion requires the original process and a commit for ready results.", "scan_changed", 409);
      const inspection = selected && selected.inspection === "static_manifest" && selected.state === "not_read" &&
        typeof selected.commit === "string" && typeof selected.inspection_sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(selected.inspection_sha256) && !/^0+$/.test(selected.inspection_sha256)
        ? { inspection: "static_manifest", inspection_sha256: selected.inspection_sha256 } : null;
      if (held.some(({ r }) => r.inspection !== undefined || r.inspection_sha256 !== undefined) && !inspection)
        return bad(c, "Static inspection requires a scoped unread result with an exact commit and inspection digest.", "bad_inspection", 409);
      const id = generation ?? `scan_${randomBytes(8).toString("hex")}`, at = new Date().toISOString();
      if (b.partial !== true) {
        const old = s.query("select org_id, repo from org_ready where lower(owner) = ?").all(owner.toLowerCase()) as { org_id: string; repo: string }[];
        for (const o of old) if (allowed(o.org_id, o.repo)) s.query("delete from org_ready where org_id = ? and repo = ?").run(o.org_id, o.repo);
      }
      const owns = (sc: Scan): boolean => root ? belongs(sc, root.id) : !GENERATION.test(sc.id.split(":")[0]!) && mine(sc.org_id, sc.repo);
      const scans = scansOf(owner).filter(owns);
      for (const { r, repo, org } of held) {
        s.query("delete from org_ready where org_id = ? and repo = ?").run(org, repo);
        s.query("insert into org_ready (org_id, owner, repo, commit_sha, state, first_error, build_cmd, test_cmd, recipe, scan_id, at, missing_secret) values (?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(org, owner, repo, clip(r.commit, 80), String(r.state), clip(r.first_error, 200), clip(r.build_cmd, 500), clip(r.test_cmd, 500), r.recipe && typeof r.recipe === "object" ? clip(JSON.stringify(r.recipe), 20_000) : null, only ? SCOPED_RESULT + id : id, at, clip(r.missing_secret, 120));
        for (const sc of scans) if (sc.org_id === org && sc.repo.toLowerCase() === repo.toLowerCase() && sc.state === "running") end(sc.id, "done", null);
      }
      if (only && selected) recordAction(s, { kind: "org.scan_result", target: id, result: "recorded", org: only.org,
        detail: JSON.stringify({ ...only, commit: clip(selected.commit, 80), state: selected.state, ...inspection }) });
      if (b.done === true) closeRunning(owner, ENDED, owns, !failed && (b.partial !== true || held.length > 0), failed ?? undefined);
      const trace_id = traceOfAct(b.trace_id, id);
      if (b.done === true || b.partial !== true) audit(db, { kind: "org.scan", target: owner, result: failed ? "failed" : "ok", detail: JSON.stringify({ goal: null, work: null, run: id, session: null, trace_id }), org: held[0]?.org || root?.org_id || org || undefined });
      return { generation };
    }).immediate();
    if (outcome instanceof Response) return outcome;
    const v = askedView(c, db);
    return c.json({ ...answer(v instanceof Response ? { orgs: [], repos: null } : v.view, owner), generation: outcome.generation });
  });

  app.post("/v1/org/ready/scan", async (c) => {
    if (currentActor()?.kind === "service") return bad(c, "A person starts a scan, not a token.", "person_only", 403);
    if (!mayScan()) return bad(c, "An admin of the organisation that owns this Hub starts a scan.", "role_cannot", 403);
    const b = await json(c), scoped = !!b && Object.hasOwn(b, "only");
    const only = scoped ? scanSelector(b?.only) : null;
    if (scoped && (!only || Object.keys(b!).length !== 1))
      return bad(c, "Supply one exact repository scope.", "bad_scope");
    const owner = only ? only.repo.split("/")[0]! : typeof b?.owner === "string" && OWNER.test(b.owner) ? b.owner : "";
    if (!owner) return bad(c, "owner is the name of an organisation or a person", "bad_owner");
    if (!only && b && Object.hasOwn(b, "host") && (typeof b.host !== "string" || b.host !== ghHost()))
      return bad(c, "The configured code host changed. Read the scan scope again.", "scan_changed", 409);
    if (only && (!ctx.tenancy || currentActor()?.kind !== "owner"))
      return bad(c, "The machine owner starts a repository scan.", "role_cannot", 403);
    if (!ctx.local(c)) return bad(c, `Run loki onboard org ${owner} on a machine that can clone its repositories.`, "not_local", 409);
    const v = askedView(c, db);
    if (v instanceof Response) return v;
    if (queueSettings(sqlite()).halted) return bad(c, "Everything on this Hub is stopped. Lift the stop first.", "stopped", 409);
    const org = only?.org ?? scope(), s = sqlite();
    const generation = s.transaction(() => {
      if (only && (!sameScope(only, uniqueScanScope(s, only.repo)) ||
          (v.view && !covers(v.view, only.org, only.repo)))) return false;
      const id = begin(owner, org, null, false);
      if (id && only) {
        const grant_revision = grantRevision(s, only.repo) ?? recordAction(s, {
          kind: "repo.scope_changed", target: only.repo, result: "recorded", org,
        });
        s.query("update org_scans set step=? where id=?").run(SCOPED_ROOT, id);
        recordAction(s, { kind: "org.scan_scope", target: id, result: "bound", detail: JSON.stringify({ ...only, grant_revision }), org });
      }
      return id;
    }).immediate();
    if (generation === false) return bad(c, "No repository in this scope.", "repo_not_in_org", 403);
    if (!generation) return only ? bad(c, "A scan of this owner is already running.", "scan_busy", 409) : c.json(answer(v.view, owner));
    const trace_id = traceOfAct(undefined, `scan:${owner.toLowerCase()}:${Date.now()}`);
    audit(db, { kind: "org.scan", target: owner, result: "asked", detail: JSON.stringify({ goal: `${actorLabel()} asked for a scan`, work: null, run: null, session: null, trace_id }), org: org || undefined });
    // What the command prints is kept until it ends: a scan that dies before it reports has no other place to say why.
    let log: string | undefined;
    if (ctx.requestsDir) {
      try { mkdirSync(ctx.requestsDir, { recursive: true, mode: 0o700 }); log = join(ctx.requestsDir, `${generation}.log`); } catch { log = undefined; }
    }
    const close = (code?: number | null): void => {
      const why = log && code ? lastSaid(log) : null;
      if (log) rmSync(log, { force: true });
      s.transaction(() => closeRunning(owner, why ?? ENDED, (r) => belongs(r, generation))).immediate();
    };
    const args = only ? [`${only.host}/${owner}`, "--only", only.repo] : [owner];
    const done = await (ctx.spawnImpl ?? spawnStart)([ctx.startBin ?? "loki", "onboard", "org", ...args], ctx.repoDir, close,
      { LOKI_CONTROL_URL: new URL(c.req.url).origin, LOKI_CONTROL_SCAN_GENERATION: generation }, log ? { logFile: log } : {});
    if ("error" in done) {
      close();
      return bad(c, done.error, "spawn_failed", 503);
    }
    if (only) {
      const confirmed = s.transaction(() => {
        const root = roots(owner).find(row => row.id === generation);
        if (!root || !Number.isSafeInteger(done.pid) || done.pid < 2 || (root.pid !== null && root.pid !== done.pid)) {
          closeRunning(owner, ENDED, row => belongs(row, generation));
          return false;
        }
        if (root.state === "running") s.query("update org_scans set pid=? where id=?").run(done.pid, generation);
        return root.state === "running" || root.state === "done";
      }).immediate();
      if (!confirmed) return bad(c, "The repository scan process could not be confirmed.", "scan_changed", 409);
    }
    return c.json({ ...answer(v.view, owner, only ?? undefined, !!only),
      ...(only ? { scoped_scan: only, generation } : {}) });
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
    const generation = row.id.split(":")[0]!;
    if ((GENERATION.test(generation) || b?.scan_id !== undefined) && row.id !== b?.scan_id)
      return bad(c, "This scan changed. Refresh readiness before stopping it.", "scan_changed", 409);
    if (row.pid === null) return bad(c, "That scan runs on another machine. Stop it there.", "not_local", 409);
    if (alive(row.pid)) {
      if (!isScan(row.pid)) return bad(c, "The recorded process is no longer the scan, so nothing was signalled.", "not_the_scan", 409);
      try { process.kill(row.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    }
    end(row.id, "stopped", STOPPED);
    // One process reads the owner's repositories one after another, so the scan itself ends with it.
    for (const s of scansOf(row.owner)) if (s.state === "running" && (GENERATION.test(generation) ? belongs(s, generation) : s.pid === row.pid)) end(s.id, "stopped", STOPPED);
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
