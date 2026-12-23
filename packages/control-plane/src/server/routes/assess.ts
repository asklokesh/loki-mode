// The assessment of one repository on the Hub. New file: no route owns reading a repository's code before it is modernized.
//   GET    /v1/assess?repo=   the kept assessment, or null
//   POST   /v1/assess {repo}  reads the commit at HEAD of that repository's checkout on this machine and keeps it; nothing is run, no model
//   DELETE /v1/assess?repo=   forgets it
import { existsSync } from "node:fs";
import type { Context } from "hono";
import { assess, type Assessment, withExpected } from "../../../../../loki-ts/src/transform/assess.ts";
import { takeInventory } from "../../../../../loki-ts/src/transform/inventory.ts";
import { commitOf, repoProblem, withCheckout } from "../../../../../loki-ts/src/transform/tree.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { localRepos } from "../../db/schema.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";
import { originSlug } from "./workspace.ts";

const REPO = /^[\w.-]+(\/[\w.-]+)?$/;

/** The folder on this machine that is this repository: by its origin, else, for one with no origin, by its name. */
export const checkoutOf = (db: RouteCtx["db"], repo: string): string | null => {
  const all = db.select({ p: localRepos.realpath, n: localRepos.name }).from(localRepos).all().filter((r) => existsSync(r.p));
  return (all.find((r) => originSlug(r.p)?.toLowerCase() === repo.toLowerCase()) ?? all.find((r) => r.n.toLowerCase() === repo.toLowerCase() && !originSlug(r.p)))?.p ?? null;
};
/** The repository and its organisation for this caller, or the answer that refuses. */
export const heldRepo = (db: RouteCtx["db"], c: Context, named: unknown): { repo: string; org: string } | Response => {
  if (typeof named !== "string" || !REPO.test(named)) return c.json({ error: "repo is owner/name", code: "bad_repo" }, 400);
  const repo = normRepo(named), a = currentActor(), org = tenantOf(db, repo) ?? "";
  if (a && a.kind !== "owner" && (org !== a.orgId || (a.repos !== null && !a.repos.includes(repo)))) return c.json({ error: `${repo} is not a repository of your organisation`, code: "repo_not_in_org" }, 403);
  return { repo, org };
};

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = ctx.sqlite ?? db.$client;
  const checkout = (repo: string): string | null => checkoutOf(db, repo);
  const held = (c: Context, named: unknown): { repo: string; org: string } | Response => heldRepo(db, c, named);
  const answer = (repo: string, org: string, say?: string) => {
    const row = sqlite.query("select body from assessments where org_id = ? and repo = ?").get(org, repo) as { body: string } | null;
    const assessment = row ? withExpected(JSON.parse(row.body) as Assessment) : null;
    const a = currentActor(), may = !a || a.kind === "owner" || a.scopes.includes("runs:write");
    const has = checkout(repo) !== null;
    return {
      repo,
      assessment,
      say: say ?? (assessment ? `Read from commit ${assessment.commit.slice(0, 12)}. Nothing was run or changed.` : has ? "This repository has not been assessed yet." : "This machine has no checkout of this repository to read."),
      can: { make: may && has, forget: may && assessment !== null },
    };
  };
  const record = (kind: "assess.make" | "assess.forget", repo: string, org: string): void => {
    audit(db, { kind, target: repo, result: "ok", detail: JSON.stringify({ trace_id: traceOfAct(null, `${kind}:${org}:${repo}:${Date.now()}`) }), org: org || undefined });
  };

  app.get("/v1/assess", (c) => {
    const h = held(c, c.req.query("repo"));
    return h instanceof Response ? h : c.json(answer(h.repo, h.org));
  });
  app.post("/v1/assess", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
    const h = held(c, body?.repo);
    if (h instanceof Response) return h;
    const dir = checkout(h.repo);
    if (dir === null) return c.json({ error: "This machine has no checkout of this repository to read.", code: "no_checkout" }, 409);
    const problem = repoProblem(dir);
    if (problem) return c.json({ error: problem, code: "not_readable" }, 409);
    const commit = commitOf(dir, "HEAD")!;
    const made = assess(withCheckout(dir, commit, (tree) => takeInventory(tree, commit), true));
    sqlite.query("insert into assessments (org_id, repo, commit_sha, body, by, at) values (?, ?, ?, ?, ?, ?) on conflict (org_id, repo) do update set commit_sha = excluded.commit_sha, body = excluded.body, by = excluded.by, at = excluded.at")
      .run(h.org, h.repo, commit, JSON.stringify(made), actorLabel(), new Date().toISOString());
    record("assess.make", h.repo, h.org);
    return c.json(answer(h.repo, h.org));
  });
  app.delete("/v1/assess", (c) => {
    const h = held(c, c.req.query("repo"));
    if (h instanceof Response) return h;
    sqlite.query("delete from assessments where org_id = ? and repo = ?").run(h.org, h.repo);
    record("assess.forget", h.repo, h.org);
    return c.json(answer(h.repo, h.org, "The assessment is forgotten."));
  });
}
