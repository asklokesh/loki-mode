// Practice on past work, in the Hub: GET /v1/repo/practice (what the last job said and the price now), POST /v1/repo/practice (a person's
// second press starts `loki practice N`) and POST /v1/repo/practice/stop. A file of its own: no route file owns a job of a repository that
// spends. The job and its files are ENG/commands/practice.ts's; this file reads them and runs that command, nothing else.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { practiceDir, practiceLines, practicePrice, practiceSummary, type PracticePrice, type PracticeSummary } from "../../../../../loki-ts/src/commands/practice.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { hubEnv, runCheck, spawnStart } from "../spawn.ts";
import { stoppedFor } from "../stopper.ts";
import { mayAct } from "./decisions.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { queueSettings } from "./queue.ts";
import { sameOrigin } from "./session_control.ts";
import { repoDirsOf } from "./workspace.ts";

const STOPPED = "Everything on this Hub is stopped, so nothing starts until a person lifts the stop.";
const NOT_YOURS = "You may not start work on this Hub.";
const RUNNING = "Practice is already running on this repository.";
const UNKNOWN = "Loki has not seen this repository on this machine.";
const IDLE = "Nothing is practising here.";
const NO_PRICE: PracticePrice = { usd: null, minutes: null, runs: 0, basis: "" };

type Rec = Record<string, unknown>;
const isMachine = (): boolean => { const a = currentActor(); return !!a && (isAgentActor(a) || a.kind === "service"); };
const mayStart = (): boolean => { const a = currentActor(); return !isMachine() && (!a || a.kind === "owner" || (a.scopes.includes("work:start") && mayAct(a, "retry").ok)); };
/** A signed-in person held to some repositories sees no other one. */
const held = (repo: string): boolean => { const a = currentActor(); return !!a && a.kind !== "owner" && !!a.repos && !a.repos.includes(repo.toLowerCase()); };
const wholeFrom1 = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const samePrice = (now: PracticePrice["usd"], seen: unknown): boolean =>
  now === null ? seen === null : Array.isArray(seen) && seen.length === 2 && seen[0] === now[0] && seen[1] === now[1];

export function registerPractice(ctx: RouteCtx): void {
  const { act, app, db } = ctx;
  const people = ctx.tenancy ? app : act;
  const inflight = ctx.inflight ?? new Set<string>();
  const bin = (): string => ctx.startBin ?? "loki";
  // "owner/repo" only: the name is one argument of the command, and it must not read as a flag
  const dirsOf = (repo: string): string[] => (/^[^-/\s][^/\s]*\/[^-/\s][^/\s]*$/.test(repo) && !held(repo) ? repoDirsOf(db, repo) : []);
  const stopOpen = (): boolean => {
    const a = currentActor();
    const org = a && a.kind !== "owner" ? a.orgId : ownerOrg(db);
    return stoppedFor(db.$client, { org }) !== null || queueSettings(db.$client).halted;
  };
  const running = (repo: string, s: PracticeSummary | null): boolean => !!s?.running || inflight.has(`practice:${repo}`);
  const whyNot = (repo: string, s: PracticeSummary | null): string | null => (running(repo, s) ? RUNNING : !mayStart() ? NOT_YOURS : stopOpen() ? STOPPED : null);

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
    const n = wholeFrom1(asked) ? asked : summary?.asked;
    const price = n ? practicePrice(dir, n) : NO_PRICE;
    const why = whyNot(repo, summary);
    return c.json({ summary, price, can_start: why === null, why_not: why, lines: summary ? practiceLines(summary) : [] });
  });

  people.post("/v1/repo/practice", async (c) => {
    const o = await opened(c);
    if (o instanceof Response) return o;
    const { repo: name, n, price_seen: seen } = o.b;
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
    if (!mayStart()) return no(403, NOT_YOURS, "role_cannot");
    if (stopOpen()) return no(409, STOPPED, "stopped");
    if (running(repo, practiceSummary(practiceDir(dir, repo)))) return no(409, RUNNING, "practice_running");
    const usd = practicePrice(dir, n).usd;
    if (!samePrice(usd, seen)) {
      const now = usd ? `about $${usd[0].toFixed(2)} to $${usd[1].toFixed(2)}` : "not measured";
      return no(409, `The price changed since you looked. It is now ${now}. Press Start again if that is right.`, "price_changed");
    }
    // nothing is awaited between the checks and this claim, so two presses at once make one start
    const key = `practice:${repo}`;
    inflight.add(key);
    const log = (result: string, detail: string): boolean => audit(db, { kind: "repo.practice_start", target: repo, result, detail });
    if (!log("intent", `${actorLabel()}: ${n} changes`)) {
      inflight.delete(key);
      return c.json({ error: "the start could not be recorded, so nothing was started", code: "audit_failed" }, 500);
    }
    const res = await (ctx.spawnImpl ?? spawnStart)([bin(), "practice", String(n), repo, "--yes"], dir, () => inflight.delete(key), hubEnv(c.req.url));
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
