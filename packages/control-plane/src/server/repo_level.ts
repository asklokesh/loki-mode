// The level one repository is at, worked out from the settings in force, and the one action that lowers it. New file: the settings it reads live in
// four modules (the stops, the merge policy, the delivery switch and the grants) and none of them owns the question across all four.
//
//   GET  /v1/repo-level?repo=owner/name        the level, why, the data class, and what one press would lower it to
//   POST /v1/repo-level/lower { repo, from }   a person lowers it one step; raising stays in the existing settings with their approvals
//
// The data class of a repository is read here too, for the grant check (grantLimit and mergeLimit in loki-ts/src/util/grants.ts).
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { DATA_CLASSES, classSetting, mergeLimit, type ClassSetting } from "../../../../loki-ts/src/util/grants.ts";
import { disarmAllByPerson } from "../../../../loki-ts/src/ship/deliver_local.ts";
import { personOf, readShipJournal } from "../../../../loki-ts/src/ship/ledger.ts";
import { allowedKinds, deliverOff, deliverState, takeBackAlone, trustedApp } from "../../../../loki-ts/src/ship/merge_policy.ts";
import { POLICY_FILE, productionPolicy } from "../../../../loki-ts/src/ship/targets.ts";
import { recordDir, repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { tenantOf } from "../db/tenancy.ts";
import { actorLabel, currentActor } from "./actor.ts";
import { isAgentActor } from "./agent_actor.ts";
import { audit } from "./audit.ts";
import { stoppedFor } from "./stopper.ts";
import type { RouteCtx } from "./routes/index.ts";
import { sameOrigin } from "./routes/session_control.ts";
import { repoDirsOf } from "./routes/workspace.ts";

export type Level = "observe" | "isolated" | "supervised" | "unattended" | "unknown";
export interface LevelRead {
  repo: string;
  level: Level;
  why: string[];
  data_class: ClassSetting;
  /** What one press lowers it to, or null when there is nothing here to turn down or this sign-in may not. */
  lower: "supervised" | "isolated" | null;
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const WHY = "level lowered in the Hub";

/** Whether a policy file of this checkout names a data class. A file that is there and cannot be read counts as naming one. */
function namesDataClass(dir: string): boolean {
  return [POLICY_FILE, POLICY_FILE.replace(/json$/, "yaml")].some((f) => {
    try {
      return readFileSync(join(dir, f), "utf8").includes("data_class");
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });
}
function classOfDir(dir: string): ClassSetting {
  try {
    return classSetting((productionPolicy(dir) as { data_class?: unknown }).data_class);
  } catch {
    return namesDataClass(dir) ? "unreadable" : null;
  }
}
const STRICTNESS: readonly ClassSetting[] = [null, ...DATA_CLASSES, "unreadable"];
/** The strictest data class any checkout of this repository on this machine sets. No checkout: null, since no setting was found to hold anyone to. */
export function dataClassOf(dirs: readonly string[]): ClassSetting {
  return dirs.map(classOfDir).reduce<ClassSetting>((a, b) => (STRICTNESS.indexOf(b) > STRICTNESS.indexOf(a) ? b : a), null);
}
export function repoDataClass(ctx: Pick<RouteCtx, "db" | "repoDir">, repo: string): ClassSetting {
  return dataClassOf(repoDirsOf(ctx.db, repo, ctx.repoDir));
}

/** The kinds whose newest signed line is an allow, read from the record so that they can be taken back when the policy file cannot be read. */
function permitted(dir: string, env: NodeJS.ProcessEnv): string[] {
  const newest = new Map<string, unknown>();
  for (const l of readShipJournal(recordDir(repoId(dir), env)).lines) if (l.kind === "alone" && l.trusted) newest.set(String(l.data["category"]), l.data["act"]);
  return [...newest].filter(([, act]) => act === "allow").map(([k]) => k);
}

interface Settings { readable: boolean; allowed: string[]; unattended: string[]; delivering: boolean }
function settingsOf(dirs: readonly string[], env: NodeJS.ProcessEnv): Settings {
  const allowed = new Set<string>(), unattended = new Set<string>();
  let readable = dirs.length > 0, delivering = false;
  for (const dir of dirs) {
    try {
      productionPolicy(dir); // throws when the file cannot be read whole; the readers below answer "nothing allowed" then
      if (!readShipJournal(recordDir(repoId(dir), env)).complete) readable = false;
      if (deliverState(dir, env).on) delivering = true;
      for (const k of allowedKinds(dir, env)) {
        allowed.add(k);
        if (trustedApp(dir, k, env) !== null) unattended.add(k);
      }
    } catch {
      readable = false;
    }
  }
  return { readable, allowed: [...allowed], unattended: [...unattended], delivering };
}

interface GrantRow { id: string; org_id: string | null; actions: string; repos: string; until: string; limit_count: number; used_count: number }
const list = (s: string): string[] => { try { const v = JSON.parse(s) as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
/** The grants that let a preview of this repository be deployed now: the owner's view is every organisation, anyone else's their own. Null: not readable. */
function deployGrants(ctx: RouteCtx, repo: string): GrantRow[] | null {
  const a = currentActor(), mine = a && a.kind !== "owner" ? [a.orgId] : [];
  try {
    const rows = ctx.sqlite!.query(`select id, org_id, actions, repos, until, limit_count, used_count from grants where taken_back_at is null${mine.length ? " and org_id = ?" : ""}`).all(...mine) as GrantRow[];
    return rows.filter((r) => list(r.actions).includes("deploy.preview") && list(r.repos).some((x) => x.toLowerCase() === repo.toLowerCase()) && Date.parse(r.until) > Date.now() && r.used_count < r.limit_count);
  } catch {
    return null;
  }
}

/** A person who may start work, and so may lower. Never a run, an agent or a service. */
function mayLower(): boolean {
  const a = currentActor();
  return !!a && !isAgentActor(a) && (a.kind === "owner" || (a.kind === "user" && a.scopes.includes("work:start")));
}

export function levelOf(ctx: RouteCtx, repo: string, env: NodeJS.ProcessEnv = process.env): LevelRead {
  const dirs = repoDirsOf(ctx.db, repo, ctx.repoDir);
  const data_class = dataClassOf(dirs);
  const out = (level: Level, why: string[], lower: LevelRead["lower"] = null): LevelRead => ({ repo, level, why, data_class, lower: mayLower() ? lower : null });
  let stopped: boolean;
  try {
    stopped = !!stoppedFor(ctx.sqlite!, { org: tenantOf(ctx.db, repo) });
  } catch {
    return out("unknown", ["Whether a stop is in force could not be read."]);
  }
  if (!dirs.length) return out("unknown", ["This repository has no checkout on the machine that serves this page, so its merge policy and delivery switch cannot be read here."]);
  const s = settingsOf(dirs, env), grants = deployGrants(ctx, repo);
  if (!s.readable || grants === null) return out("unknown", ["A setting of this repository could not be read."], "isolated");
  const why: string[] = stopped ? ["A stop is in force, so nothing new starts here."] : [];
  // a data class can take a preview grant out of force and can keep every merge with a reviewer
  const previews = data_class === null || data_class === "public" || data_class === "internal" ? grants.length : 0;
  const alone = mergeLimit(data_class, "low") === null ? s.unattended : [];
  if (s.delivering) why.push("Delivery is on.");
  if (previews) why.push(`${previews} grant${previews === 1 ? " lets" : "s let"} a preview be deployed.`);
  if (alone.length) why.push(`${alone.join(", ")} changes may merge without a reviewer.`);
  else if (s.allowed.length) why.push(`${s.allowed.join(", ")} changes are allowed by the merge policy, and a person still merges them.`);
  if (data_class !== null) why.push(`The data class is ${data_class}.`);
  const supervising = s.delivering || previews > 0;
  if (alone.length) return out("unattended", why, supervising ? "supervised" : "isolated");
  if (supervising) return out("supervised", why, "isolated");
  // a stop does not reach the merge policy or the delivery switch, so it reads as observe only when neither can change anything
  if (stopped) return out("observe", why);
  why.push("Changes are made on branches, and a person merges them.");
  return out("isolated", why);
}

/** The name an act is signed under, as the learning routes sign it: a signed-in person's own, the owner's, or this machine's account. */
function signer(env: NodeJS.ProcessEnv): string {
  const a = currentActor(), name = a?.kind === "user" && a.userId ? a.userId : actorLabel();
  return a?.kind !== "user" && personOf(name, env).startsWith("error:") ? userInfo().username : name;
}

/** Turns down what keeps the level above `to`, and names what could not be turned down. */
async function lowerTo(ctx: RouteCtx, repo: string, to: "supervised" | "isolated", env: NodeJS.ProcessEnv): Promise<string[]> {
  const failed: string[] = [], by = signer(env);
  for (const dir of repoDirsOf(ctx.db, repo, ctx.repoDir)) {
    try {
      for (const kind of new Set([...allowedKinds(dir, env), ...permitted(dir, env)])) {
        const r = await takeBackAlone(dir, kind, { by, why: WHY }, env);
        if (!r.ok) failed.push(r.say);
      }
      if (to !== "isolated" || (!deliverState(dir, env).on && readShipJournal(recordDir(repoId(dir), env)).complete)) continue;
      const off = deliverOff(dir, { by, why: WHY, act: "off" }, env);
      if (!off.ok) failed.push(off.say);
      // an authorised stop still cancels what was already asked of the code host, even when its own line could not be written
      if (off.ok || off.unwritten) failed.push(...(await disarmAllByPerson(dir, by, env)));
    } catch (e) {
      failed.push((e as Error).message);
    }
  }
  if (to !== "isolated") return failed;
  const a = currentActor(), held = a?.kind === "user" ? a.repos : null;
  const grants = deployGrants(ctx, repo);
  if (grants === null) return [...failed, "The grants could not be read."];
  for (const g of grants) {
    if (held && !list(g.repos).every((x) => held.includes(x.toLowerCase()))) { failed.push(`The grant ${g.id} also covers a repository you are not held to; someone who sees all of it has to take it back.`); continue; }
    ctx.sqlite!.query("update grants set taken_back_at = ?, taken_back_by = ? where id = ?").run(new Date().toISOString(), a?.label ?? "unknown", g.id);
    audit(ctx.db, { kind: "grant.take-back", target: g.id, result: "ok", org: g.org_id, detail: `${WHY}; ${repo}` });
  }
  return failed;
}

export function mount(ctx: RouteCtx): void {
  /** A repository of the caller's organisation, and one of theirs where they are held to some. */
  const reaches = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (!!a.orgId && tenantOf(ctx.db, repo) === a.orgId && !(a.kind === "user" && a.repos && !a.repos.includes(repo.toLowerCase())));
  };
  const notFound = { error: "repository not found", code: "repo_not_found" };
  const unnamed = { error: "name the repository as owner/name", code: "repo_required" };

  ctx.app.get("/v1/repo-level", (c) => {
    const repo = c.req.query("repo") ?? "";
    if (!REPO_NAME.test(repo)) return c.json(unnamed, 400);
    return reaches(repo) ? c.json(levelOf(ctx, repo)) : c.json(notFound, 404);
  });

  ctx.app.post("/v1/repo-level/lower", async (c) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json", code: "bad_content_type" }, 400);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    if (!mayLower()) {
      audit(ctx.db, { kind: "repo_level.lower", target: "-", result: "refused", detail: "person_only" });
      return c.json({ error: "only a person who may start work can do this; a run, an agent or a service cannot", code: "person_only" }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown; from?: unknown } | null;
    const repo = typeof body?.repo === "string" && REPO_NAME.test(body.repo) ? body.repo : "";
    if (!repo) return c.json(unnamed, 400);
    if (!reaches(repo)) return c.json(notFound, 404);
    const before = levelOf(ctx, repo);
    if (body?.from !== before.level) return c.json({ error: "The level changed since you read it. Read it again.", code: "refused" }, 409);
    if (!before.lower) return c.json({ error: "There is nothing here to turn down for this repository.", code: "refused" }, 409);
    const not_done = await lowerTo(ctx, repo, before.lower, process.env);
    const after = levelOf(ctx, repo);
    audit(ctx.db, { kind: "repo_level.lower", target: repo, result: not_done.length ? "failed" : "ok", org: tenantOf(ctx.db, repo), detail: `from ${before.level} to ${after.level}${not_done.length ? `; ${not_done.length} not done` : ""}` });
    return c.json({ ok: not_done.length === 0, not_done, ...after });
  });
}
