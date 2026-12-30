// Practice on past work, in the Hub: GET /v1/repo/practice (what the last job said and the price now), POST /v1/repo/practice (a person's
// second press starts `loki practice N`) and POST /v1/repo/practice/stop. A file of its own: no route file owns a job of a repository that
// spends. The job and its files are ENG/commands/practice.ts's; this file reads them and runs that command, nothing else.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { privateCases, practiceDir, practiceLines, practicePrice, practiceSummary, priceSentence, stopPractice, type PracticePrice, type PracticeSummary } from "../../../../../loki-ts/src/commands/practice.ts";
import type { Db } from "../../db/migrate.ts";
import { getRetention, pastRetention } from "../../db/prune.ts";
import { holdsOf, orgRepos, startRight, teamRepoList, tenantOf } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit, recordAction } from "../audit.ts";
import { hubEnv, logTail, runCheck, spawnStart, StartRequests } from "../spawn.ts";
import { stoppedFor } from "../stopper.ts";
import { mayAct } from "./decisions.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { queueSettings } from "./queue.ts";
import { sameOrigin } from "./session_control.ts";
import { mayStartWork, NOT_YOURS, STOPPED } from "./steer.ts";
import { repoDirsOf } from "./workspace.ts";

const RUNNING = "Practice is already running on this repository.";
const UNKNOWN = "Loki has not seen this repository on this machine.";
const IDLE = "Nothing is practising here.";
const NO_PRICE: PracticePrice = { usd: null, minutes: null, runs: 0, basis: "" };

type Rec = Record<string, unknown>;
const isMachine = (): boolean => { const a = currentActor(); return !!a && (isAgentActor(a) || a.kind === "service"); };
/** A signed-in person sees the repositories of their own organisation, and one held to some of them sees no other. */
const held = (db: Db, repo: string): boolean => { const a = currentActor(); return !!a && a.kind !== "owner" && (tenantOf(db, repo) !== a.orgId || (!!a.repos && !a.repos.includes(repo.toLowerCase()))); };
const wholeFrom1 = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const samePrice = (now: PracticePrice["usd"], seen: unknown): boolean =>
  now === null ? seen === null : Array.isArray(seen) && seen.length === 2 && seen[0] === now[0] && seen[1] === now[1];

/** Stop everything ends a running practice too, started here or in a terminal; org null is every organisation. Returns what could not be reached. */
export function endPractices(db: Db, org: string | null): string[] {
  const missed: string[] = [];
  const known = (db.$client.query("select distinct realpath d from local_repos").all() as { d: string }[]).map((r) => r.d);
  const begun = (db.$client.query("select distinct target t from actions where kind = 'repo.practice_start' and result = 'ok'").all() as { t: string }[]).flatMap((r) => repoDirsOf(db, r.t));
  for (const dir of new Set([...known, ...begun])) {
    let jobs: string[] = [];
    try { jobs = readdirSync(join(dir, ".loki", "practice")); } catch { continue; /* nobody practised there */ }
    for (const name of jobs) {
      try {
        const at = join(dir, ".loki", "practice", name), s = practiceSummary(at);
        if (s?.running && (org === null || tenantOf(db, s.repo) === org)) stopPractice(at);
      } catch (e) { missed.push(`practice in ${name}: ${(e as Error).message.slice(0, 200)}`); }
    }
  }
  return missed;
}

// A review's audit id is the one-use handle. Pruning the review invalidates
// the handle even if a later access record survives.
function privatePractice(db: Db, b: Rec) {
  const a = currentActor();
  const { repo, team, action, purpose, version, review } = b;
  if (a?.kind !== "user" || !a.userId || a.role !== "owner" || !mayStartWork() ||
      typeof repo !== "string" || typeof team !== "string" || !/^[a-z0-9-]{1,64}$/.test(team) ||
      held(db, repo)) return null;
  const org = a.orgId, sql = db.$client;
  return sql.transaction(() => {
    if (startRight(db, org, a.userId!, [repo], role => role === "owner") !== "ok") return null;
    if (!holdsOf(db, org, a.userId!).includes(`team:${team}`) || !orgRepos(db, org).includes(repo) ||
        !teamRepoList(db, org, team).includes(repo) || stoppedFor(sql, { org }) || queueSettings(sql).halted) return null;
    const now = new Date(), ts = now.toISOString(), days = getRetention(sql, org).audit;
    const target = `practice:${team}:${repo}`;
    if (target.length > 500) return null;
    const log = (kind: string, result: string, detail?: string) =>
      recordAction(sql, { org, ts, target, kind: `practice.${kind}`, result, detail });
    const rows = sql.query("select id, ts, kind, result, detail from actions where org_id = ? and target = ? and kind like 'practice.%' order by id")
      .all(org, target) as { id: number; ts: string; kind: string; result: string; detail: string }[];
    // recordAction marks requests through the away address in JSON details.
    for (const row of rows) {
      if (row.detail?.startsWith('{"from":"away",')) row.detail = "{" + row.detail.slice('{"from":"away",'.length);
    }
    const retained = (time: string) => Date.parse(time) <= now.getTime() &&
      (days === null || Date.parse(time) >= now.getTime() - days * 86400000) && !pastRetention(sql, org, time, now);
    const reviews = new Map(rows.filter(r => r.kind === "practice.review").map(r => [String(r.id), r]));
    const retired = new Set(rows.filter(r => r.kind === "practice.retire").map(r => r.result));
    const consumed = new Set(rows.filter(r => r.kind === "practice.practice" || r.kind === "practice.evaluate").map(r => r.result));
    // The owner supplies both answers and predictions. Only a trusted runner
    // could establish independent evidence, so no caller can claim it here.
    const provenance = { prediction_source: "owner_submitted", independent: false };
    if (action === "report") {
      const report = { ...provenance, runs: 0, total: 0, correct: 0 };
      for (const row of rows) {
        if (row.kind !== "practice.evaluate" || !retained(row.ts)) continue;
        const approved = reviews.get(row.result);
        if (!approved || retired.has(row.result) || !retained(approved.ts)) continue;
        const { total, correct, prediction_source, independent } = JSON.parse(row.detail);
        if (prediction_source !== provenance.prediction_source || independent !== false) continue;
        if (!wholeFrom1(total) || !Number.isSafeInteger(correct) || correct < 0 || correct > total) return null;
        report.runs++;
        report.total += total;
        report.correct += correct;
      }
      log("report", "ok");
      return report;
    }
    if (action === "retire" && wholeFrom1(review) && reviews.has(String(review))) {
      log("retire", String(review));
      return { ok: true };
    }
    if ((purpose !== "practice" && purpose !== "evaluation") || !wholeFrom1(version)) return null;
    const cases = privateCases(b, JSON.stringify([org, target]));
    if (!cases) return null;
    const detail = JSON.stringify({ consent: true, purpose, version, commitment: cases.commitment });
    if (action === "review") {
      if (b.consent !== true || rows.some(r => r.kind === "practice.review" && JSON.parse(r.detail).commitment === cases.commitment)) return null;
      return { review: log("review", "ok", detail) };
    }
    const approved = reviews.get(String(review));
    if (!wholeFrom1(review) || !approved || approved.detail !== detail || !retained(approved.ts) ||
        retired.has(String(review)) || consumed.has(String(review))) return null;
    if (action === "practice" && purpose === "practice") {
      log("practice", String(review));
      return { source: cases.source };
    }
    if (action !== "evaluate" || purpose !== "evaluation") return null;
    const score = cases.score(b.predictions);
    if (!score) return null;
    log("evaluate", String(review), JSON.stringify({ ...provenance, ...score }));
    return { ok: true, ...provenance };
  }).immediate();
}

export function registerPractice(ctx: RouteCtx): void {
  const { act, app, db } = ctx;
  const people = ctx.tenancy ? app : act;
  const inflight = ctx.inflight ?? new Set<string>(), requests = ctx.requests ?? new StartRequests(null);
  /** Why the last press on a repository started nothing, in the command's own words, until the next press. */
  const failed = new Map<string, string>();
  const bin = (): string => ctx.startBin ?? "loki";
  // "owner/repo" only: the name is one argument of the command, and it must not read as a flag
  const dirsOf = (repo: string): string[] => (/^[^-/\s][^/\s]*\/[^-/\s][^/\s]*$/.test(repo) && !held(db, repo) ? repoDirsOf(db, repo) : []);
  const stopOpen = (repo: string): boolean => stoppedFor(db.$client, { org: tenantOf(db, repo) }) !== null || queueSettings(db.$client).halted;
  const running = (repo: string, s: PracticeSummary | null): boolean => !!s?.running || inflight.has(`practice:${repo}`);
  const whyNot = (repo: string, s: PracticeSummary | null): string | null => (running(repo, s) ? RUNNING : !mayStartWork() ? NOT_YOURS : stopOpen(repo) ? STOPPED : null);

  /** The guard of a press: JSON from this origin, and on a bind without sign-in from this machine only. */
  const opened = async (c: Context): Promise<{ b: Rec } | Response> => {
    const a = currentActor();
    const json = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
    if (a !== null && a.kind !== "owner" ? !json : !ctx.local(c)) return c.json({ error: "loopback JSON requests only", code: "loopback_only" }, 403);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    if (isMachine()) return c.json({ error: "A person does this.", code: "person_only" }, 403);
    const b = (await c.req.json().catch(() => null)) as Rec | null;
    return { b: b ?? {} };
  };

  app.get("/v1/repo/practice", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback requests only", code: "loopback_only" }, 403);
    const repo = c.req.query("repo") ?? "";
    const dir = dirsOf(repo)[0];
    if (!dir) return c.json({ error: UNKNOWN, code: "repo_unknown" }, 404);
    const summary = practiceSummary(practiceDir(dir, repo));
    const asked = Number(c.req.query("n"));
    const n = wholeFrom1(asked) ? asked : summary ? summary.asked / (summary.models?.length ?? 1) : undefined; // changes, not builds
    const price = n ? practicePrice(dir, n) : NO_PRICE;
    const why = whyNot(repo, summary);
    // starting: the command still lists the merged changes, so neither a job nor a refusal is there yet
    const starting = inflight.has(`practice:${repo}`) && !summary?.running;
    return c.json({ summary, starting, start_failed: starting || summary?.running ? null : (failed.get(repo) ?? null), price, price_text: n ? priceSentence(price, n, repo) : "", can_start: why === null, why_not: why, lines: summary ? practiceLines(summary) : [] });
  });

  people.post("/v1/repo/practice", async (c) => {
    const o = await opened(c);
    if (o instanceof Response) return o;
    if ("action" in o.b) {
      c.header("Cache-Control", "no-store");
      try {
        const result = ctx.tenancy && privatePractice(db, o.b);
        if (result) return c.json(result);
      } catch { /* never send request data or store errors back */ }
      return c.json({ error: "Private practice refused." }, 403);
    }
    const { repo: name, n, price_seen: seen, unreviewed } = o.b;
    const repo = typeof name === "string" ? name : "";
    const no = (status: 400 | 403 | 404 | 409 | 500, error: string, code: string): Response => {
      audit(db, { kind: "repo.practice_start", target: repo.slice(0, 200), result: "refused", detail: code });
      return c.json({ error, code }, status);
    };
    if (!wholeFrom1(n)) return no(400, "Write a whole number, 1 or more.", "bad_number");
    const dirs = dirsOf(repo);
    const dir = dirs[0];
    if (!dir) return no(404, UNKNOWN, "repo_unknown");
    if (dirs.length > 1) return no(409, `${dirs.length} checkouts on this machine are named ${repo}. Start it in the terminal of the one you mean: loki practice ${n}`, "many_checkouts");
    if (!mayStartWork()) return no(403, NOT_YOURS, "role_cannot");
    if (stopOpen(repo)) return no(409, STOPPED, "stopped");
    if (running(repo, practiceSummary(practiceDir(dir, repo)))) return no(409, RUNNING, "practice_running");
    const usd = practicePrice(dir, n).usd;
    if (!samePrice(usd, seen)) {
      const now = usd ? `about $${usd[0].toFixed(2)} to $${usd[1].toFixed(2)}` : "not known";
      return no(409, `The price changed since you looked. It is now ${now}. Press Start again if that is right.`, "price_changed");
    }
    // nothing is awaited between the checks and this claim, so two presses at once make one start
    const key = `practice:${repo}`;
    inflight.add(key);
    failed.delete(repo);
    const log = (result: string, detail: string): boolean => audit(db, { kind: "repo.practice_start", target: repo, result, detail });
    if (!log("intent", `${actorLabel()}: ${n} changes`)) {
      inflight.delete(key);
      return c.json({ error: "the start could not be recorded, so nothing was started", code: "audit_failed" }, 500);
    }
    const out = requests.open({ kind: "practice", target: repo, cwd: dir }).log;
    const ended = (code?: number | null, signal?: NodeJS.Signals | null): void => {
      inflight.delete(key);
      if (code || signal) {
        const said = logTail(out).filter((l) => l.startsWith("loki practice: ")).at(-1)?.slice("loki practice: ".length);
        const why = `Practice did not start: ${said ? said.replace(/[.\s]*$/, "") : `the command ended with ${signal ?? `code ${code}`} and gave no reason`}.`;
        failed.set(repo, why);
        log("failed", why);
      }
      // a stop pressed after the check above and before the job was claimed found no job to end
      try { if (stopOpen(repo)) stopPractice(practiceDir(dir, repo)); } catch { /* the Hub is closing */ }
    };
    const res = await (ctx.spawnImpl ?? spawnStart)([bin(), "practice", String(n), repo, ...(unreviewed === true ? ["--unreviewed"] : []), "--yes"], dir, ended, hubEnv(c.req.url), out ? { logFile: out } : {});
    if ("error" in res) {
      inflight.delete(key);
      log("failed", res.error);
      return c.json({ error: res.error, code: "not_started" }, 409);
    }
    log("ok", `pid ${res.pid}`);
    return c.json({ ok: true }, 202);
  });

  people.post("/v1/repo/practice/stop", async (c) => {
    const o = await opened(c);
    if (o instanceof Response) return o;
    const repo = typeof o.b.repo === "string" ? o.b.repo : "";
    const no = (status: 403 | 404 | 409, error: string, code: string): Response => {
      audit(db, { kind: "repo.practice_stop", target: repo.slice(0, 200), result: "refused", detail: code });
      return c.json({ error, code }, status);
    };
    const right = mayAct(currentActor(), "stop");
    if (!right.ok) return no(403, right.why, right.code);
    const dirs = dirsOf(repo);
    if (!dirs.length) return no(404, UNKNOWN, "repo_unknown");
    // several checkouts of one name: stop the one that has a job running
    const dir = dirs.find((d) => practiceSummary(practiceDir(d, repo))?.running);
    if (!dir) return no(409, IDLE, "no_job");
    const out = await runCheck([bin(), "practice", "stop", repo], dir);
    let stoppedAt: unknown = null;
    try { stoppedAt = (JSON.parse(readFileSync(join(practiceDir(dir, repo), "job.json"), "utf8")) as Rec).stopped_at; } catch { /* no job file to read */ }
    if (out.exit !== 0 || typeof stoppedAt !== "string") return no(409, out.output || "Practice did not stop.", "not_stopped");
    audit(db, { kind: "repo.practice_stop", target: repo, result: "ok", detail: stoppedAt });
    return c.json({ ok: true, stopped_at: stoppedAt });
  });
}
