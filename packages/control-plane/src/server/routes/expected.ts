// GET /v1/expected?repo=&text=   the expected cost and time of an ask, before the yes. New file: the one route for it with a normal scope, so it answers from another computer.
// Read from the Hub's own store (finished work and the kept assessment): no checkout, nothing run, no model, and no audit row for a read.
import { expectedOf, type Expected, type PastRun } from "../../../../../loki-ts/src/measures/expected.ts";
import type { Piece } from "../../../../../loki-ts/src/measures/types.ts";
import type { View } from "../../db/company.ts";
import type { Db } from "../../db/migrate.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { currentActor, viewOf } from "../auth.ts";
import { factsOf } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";

const REPO = /^[\w.-]+(\/[\w.-]+)?$/;

/** What the caller may read (as routes/montrics.ts), narrowed to one organisation when one is named. A caller with no person behind it (the chat door) reads that organisation only. */
function viewFor(org: string | null): View | undefined {
  const a = currentActor();
  if (!a || a.kind === "owner") return org === null ? undefined : { orgs: [org], repos: null };
  const v = a.repos === null && a.company ? { orgs: a.company.orgs, repos: null } : viewOf(a) ?? { orgs: [], repos: null };
  return org === null ? v : { orgs: v.orgs.filter((o) => o === org), repos: v.repos };
}

/** One finished piece of work as one past run: all of its tries. Null while any try is not ended, or the work goes on. */
function pastOf(p: Piece): PastRun | null {
  if (p.goes_on || p.tries.length === 0 || p.tries.some((t) => t.state !== "ended")) return null;
  const usd = p.tries.every((t) => t.usd !== null) ? p.tries.reduce((s, t) => s + t.usd!, 0) : null;
  const timed = p.tries.every((t) => t.started_at !== null && t.ended_at !== null);
  const ms = timed ? p.tries.reduce((s, t) => s + (Date.parse(t.ended_at!) - Date.parse(t.started_at!)), 0) : null;
  return { usd, ms: ms !== null && ms > 0 ? ms : null };
}

export function expectedFor(db: Db, org: string | null, repo: string | null, text: string): Expected {
  const name = repo ? normRepo(repo) : null;
  const pieces = factsOf(db, viewFor(org)).pieces;
  const past = (list: readonly Piece[]): PastRun[] => list.flatMap((p) => pastOf(p) ?? []);
  const newest = pieces.flatMap((p) => p.tries).filter((t) => t.model !== null).sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))[0];
  // the size is the one read by an assessment; org_ready keeps no size
  const row = name ? (db.$client.query("select body from assessments where org_id = ? and repo = ?").get(org ?? "", name) as { body: string } | null) : null;
  const parts = row ? (JSON.parse(row.body) as { parts: { files: number; lines: number }[] }).parts : null;
  const size = parts ? { files: parts.reduce((s, p) => s + p.files, 0), lines: parts.reduce((s, p) => s + p.lines, 0), askChars: text.length, movable: true } : null;
  return expectedOf({ here: name ? past(pieces.filter((p) => p.repo?.toLowerCase() === name.toLowerCase())) : [], org: past(pieces), size, model: newest?.model ?? null });
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/expected", (c) => {
    const named = c.req.query("repo") ?? "", a = currentActor();
    if (named && !REPO.test(named)) return c.json({ error: "repo is owner/name", code: "bad_repo" }, 400);
    const repo = named ? normRepo(named) : null;
    const org = repo ? tenantOf(db, repo) ?? "" : null;
    const narrowed = a && a.kind !== "owner" ? a : null;
    if (repo && narrowed && ((org !== narrowed.orgId && !narrowed.company?.orgs.includes(org!)) || (narrowed.repos !== null && !narrowed.repos.includes(repo)))) return c.json({ error: `${repo} is not a repository of your organisation`, code: "repo_not_in_org" }, 403);
    const expected = expectedFor(db, org, repo, c.req.query("text") ?? "");
    return c.json({ expected, say: expected.text });
  });
}
