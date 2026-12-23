// What a new service answered against the old one's recorded HTTP edge: counts, one line and the two addresses, per repository.
// New file: no route owns an edge replay (assess.ts reads code, deploys.ts puts it somewhere).
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";

const REPO = /^[\w.-]+\/[\w.-]+$/;
const ID = /^[\w-]{1,64}$/;
type Row = { id: string; cases: number; same: number; differ: number; first_diff: string | null; old_address: string; new_address: string; at: string };

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  /** The caller's organisation and the repository, or the answer that refuses: another organisation's repository is not found. */
  const held = (c: Context, sqlite: Database, named: unknown): { repo: string; org: string } | Response => {
    if (typeof named !== "string" || !REPO.test(named)) return c.json({ error: "repo is owner/name", code: "bad_repo" }, 400);
    const repo = normRepo(named), a = currentActor(), org = orgOfCaller(sqlite);
    if (a && a.kind !== "owner" && ((tenantOf(db, repo) ?? "") !== org || (a.repos !== null && !a.repos.includes(repo)))) return c.json({ error: "There is no such repository.", code: "not_found" }, 404);
    return { repo, org };
  };
  const answer = (sqlite: Database, repo: string, org: string) => {
    const moves = sqlite.query("select id, cases, same, differ, first_diff, old_address, new_address, at from edge_moves where org_id = ? and repo = ? order by at desc").all(org, repo) as Row[];
    const last = moves[0];
    return { repo, moves, say: last ? `In the last replay ${last.same} of ${last.cases} answers were the same.` : "No replay has been sent for this repository." };
  };

  app.get("/v1/edge", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return c.json({ error: "This Hub cannot keep replays.", code: "no_store" }, 503);
    const h = held(c, sqlite, c.req.query("repo"));
    return h instanceof Response ? h : c.json(answer(sqlite, h.repo, h.org));
  });

  act.put("/v1/edge", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return c.json({ error: "This Hub cannot keep replays.", code: "no_store" }, 503);
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const h = held(c, sqlite, b?.["repo"]);
    if (h instanceof Response) return h;
    const count = (k: string): number | null => (Number.isSafeInteger(b?.[k]) && (b![k] as number) >= 0 ? (b![k] as number) : null);
    const text = (k: string): string => (typeof b?.[k] === "string" ? redactSecrets((b[k] as string).replace(/[\x00-\x1f\x7f]+/g, " ")).slice(0, 300) : "");
    const id = text("id"), cases = count("cases"), same = count("same"), differ = count("differ"), from = text("old_address"), to = text("new_address"), first = text("first_diff") || null;
    if (!ID.test(id) || cases === null || same === null || differ === null || same + differ !== cases || !from || !to) return c.json({ error: "A replay names its id, its counts and the two addresses.", code: "bad_body" }, 400);
    const note = (result: "intent" | "ok"): void => {
      audit(db, { kind: "edge.replay", target: h.repo, result, detail: JSON.stringify({ work: null, run: id, trace_id: traceOfAct(null, `edge.replay:${h.org}:${h.repo}:${id}`) }), org: h.org || undefined });
    };
    note("intent");
    sqlite.query("insert into edge_moves (org_id, repo, id, cases, same, differ, first_diff, old_address, new_address, by, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (org_id, repo, id) do update set cases = excluded.cases, same = excluded.same, differ = excluded.differ, first_diff = excluded.first_diff, old_address = excluded.old_address, new_address = excluded.new_address, by = excluded.by, at = excluded.at")
      .run(h.org, h.repo, id, cases, same, differ, first, from, to, actorLabel(), new Date().toISOString());
    note("ok");
    return c.json(answer(sqlite, h.repo, h.org));
  });
}
