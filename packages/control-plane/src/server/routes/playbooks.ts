// Company playbooks: a way of doing a kind of work, written once by a named person, shared with the organisation and given to every run started with it.
// New file: no route owns a named, shared way of doing work (recurring jobs are schedules).
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { prState, runs } from "../../db/schema.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { SUCCESS_VERDICTS } from "../integrity.ts";
import { fullTitleOf, loadEvents, promiseView } from "../runs.ts";
import { mayAct } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import { enqueueHubBrief, hasStartReceipts, keepStartReceipt, normRepo, queuedWithReceipt, reserveStartReceipt } from "./queue.ts";
import { canStart, startBrief } from "./start.ts";

const BODY_MAX = 4_000, GOAL_MAX = 3_500, NAME_MAX = 80;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
type PRow = { id: string; org_id: string; name: string; body: string; from_run: string | null; by: string; at: string; removed_at: string | null };

/** Keeps newlines and tabs; drops the other control characters a brief may not carry. */
const clip = (s: string, n: number): string => s.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim().slice(0, n);

/** How often each playbook was used: the queue items (each with the run it became) whose via names it. Counted here and nowhere else. */
function runCounts(sqlite: Database, org: string): Map<string, number> {
  const rows = sqlite.query("select json_extract(request, '$.via') as via, count(*) as n from queue_items where coalesce(org_id, '') = ? and json_extract(request, '$.via') like 'playbook:%' group by 1").all(org) as { via: string; n: number }[];
  return new Map(rows.map((r) => [r.via.slice("playbook:".length), r.n]));
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  const mayRun = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("work:start") && mayAct(a, "retry").ok); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite), counts = runCounts(sqlite, org);
    const rows = sqlite.query("select * from playbooks where org_id = ? order by removed_at is not null, name").all(org) as PRow[];
    const playbooks = rows.map((r) => ({ id: r.id, name: r.name, by: r.by, from_run: r.from_run, at: r.at, runs: counts.get(r.id) ?? 0, removed: r.removed_at !== null, body: r.body }));
    const live = playbooks.filter((p) => !p.removed).length;
    return { playbooks, say: live === 0 ? "No playbooks yet." : `${live} playbook${live === 1 ? "" : "s"} shared with your organisation.`, can: { write: person(), run: mayRun() && !!ctx.sqlite && canStart(ctx.sqlite, !!ctx.queue) },
      start_receipts: hasStartReceipts(sqlite) };
  };
  const note = (kind: string, target: string, org: string, id: string, extra: Record<string, unknown> = {}): void => {
    audit(db, { kind, target, result: "ok", detail: JSON.stringify({ by: actorLabel(), ...extra, trace_id: traceOfAct(null, `${kind}:${id}:${Date.now()}`) }), org: org || undefined });
  };

  /** The body of a playbook made from a good run: the goal, the plan lines and the answers a person gave, as the Hub stored them. */
  const fromRun = (org: string, sourceId: string, runId: string): { body: string; run: string } | { error: string; status: 404 | 409 } => {
    const found = db.select().from(runs).where(sourceId ? and(eq(runs.sourceId, sourceId), eq(runs.runId, runId)) : eq(runs.runId, runId)).all();
    const a = currentActor();
    const mine = found.filter((r) => {
      const repo = r.originRepo ? normRepo(r.originRepo) : "";
      if (!a || a.kind === "owner") return true;
      return !!repo && tenantOf(db, repo) === org && (a.repos === null || a.repos.includes(repo));
    });
    const r = mine[0];
    if (!r) return { error: "That run is not one of your organisation's runs.", status: 404 };
    const merged = !!r.prUrl && db.select().from(prState).where(eq(prState.prUrl, r.prUrl)).get()?.state === "merged";
    if (!r.endedAt || !(merged || SUCCESS_VERDICTS.has(r.verdict ?? ""))) return { error: "That run did not end delivered, so no playbook is made from it.", status: 409 };
    const evs = loadEvents(db, r.sourceId, r.runId);
    const intake = evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data as Record<string, unknown> | undefined;
    const goal = typeof intake?.["task"] === "string" && intake["task"].trim() ? intake["task"] : fullTitleOf(intake) ?? r.issueRef ?? "";
    const promise = promiseView(evs);
    const sealed = evs.findLast((e) => e.type === "stage.completed" && e.stage === "seal")?.data as Record<string, unknown> | undefined;
    const accepted = Array.isArray(sealed?.["issue_acceptance"]) ? (sealed["issue_acceptance"] as { line?: unknown }[]).map((x) => String(x.line ?? "")) : Array.isArray(intake?.["issue_acceptance"]) ? (intake["issue_acceptance"] as unknown[]).map(String) : [];
    const plan = (promise && "lines" in promise ? promise.lines.map((l) => l.line) : accepted).filter((l) => l.trim() !== "");
    const answers = (ctx.sqlite!.query("select answer from run_answers where source_id = ? and run_id = ? and decide = 0 and state in ('chosen', 'taken') order by id").all(r.sourceId, r.runId) as { answer: string }[]).map((x) => x.answer).filter((x) => x.trim() !== "");
    const parts = [goal ? `The goal of the run this comes from:\n${clip(goal, 1_500)}` : "", plan.length ? `Plan lines:\n${plan.map((l) => `- ${l}`).join("\n")}` : "", answers.length ? `Answers a person gave:\n${answers.map((l) => `- ${l}`).join("\n")}` : ""];
    const body = clip(maskForModel(parts.filter(Boolean).join("\n\n")), BODY_MAX);
    return body ? { body, run: `${r.sourceId}/${r.runId}` } : { error: "The Hub stored no goal, plan or answer for that run.", status: 409 };
  };

  app.get("/v1/playbooks", (c) => (ctx.sqlite ? c.json(answer(ctx.sqlite)) : bad(c, "This Hub cannot keep playbooks.", "no_store", 503)));

  app.put("/v1/playbooks", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep playbooks.", "no_store", 503);
    if (!person()) return bad(c, "A person writes a playbook; an agent cannot.", "person_only", 403);
    const b = await json(c), name = typeof b?.["name"] === "string" ? clip(b["name"], NAME_MAX).replace(/\s+/g, " ") : "";
    if (!name) return bad(c, "Give the playbook a name.");
    const org = orgOfCaller(sqlite), from = b?.["from"] && typeof b["from"] === "object" ? b["from"] as Record<string, unknown> : null;
    let body = typeof b?.["body"] === "string" ? clip(b["body"], BODY_MAX) : "", fromId: string | null = null;
    if (from) {
      const runId = typeof from["run_id"] === "string" ? from["run_id"] : "";
      if (!runId) return bad(c, "Name the run to make the playbook from.");
      const made = fromRun(org, typeof from["source_id"] === "string" ? from["source_id"] : "", runId);
      if ("error" in made) return bad(c, made.error, "not_from_run", made.status);
      body = made.body; fromId = made.run;
    }
    if (!body) return bad(c, "Write what the playbook says.");
    const id = `pb-${randomBytes(8).toString("hex")}`;
    sqlite.query("insert into playbooks (id, org_id, name, body, from_run, by, shared, at, removed_at) values (?, ?, ?, ?, ?, ?, 1, ?, null) on conflict(org_id, name) do update set body = excluded.body, from_run = excluded.from_run, by = excluded.by, at = excluded.at, removed_at = null")
      .run(id, org, name, body, fromId, actorLabel(), new Date().toISOString());
    note("playbook.write", name, org, id, { run: fromId });
    return c.json({ ...answer(sqlite), say: `The playbook ${name} is saved.` });
  });

  const setRemoved = (removed: boolean) => (c: Context): Response => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot keep playbooks.", "no_store", 503);
    if (!person()) return bad(c, "A person removes or restores a playbook; an agent cannot.", "person_only", 403);
    const org = orgOfCaller(sqlite), r = sqlite.query("select * from playbooks where org_id = ? and id = ?").get(org, c.req.param("id") ?? "") as PRow | null;
    if (!r) return bad(c, "There is no such playbook.", "not_found", 404);
    sqlite.query("update playbooks set removed_at = ? where org_id = ? and id = ?").run(removed ? new Date().toISOString() : null, org, r.id);
    note(removed ? "playbook.remove" : "playbook.restore", r.name, org, r.id);
    return c.json({ ...answer(sqlite), say: removed ? `The playbook ${r.name} is removed. Restore brings it back.` : `The playbook ${r.name} is back.` });
  };
  app.delete("/v1/playbooks/:id", setRemoved(true));
  app.post("/v1/playbooks/:id/restore", setRemoved(false));

  app.post("/v1/playbooks/:id/run", async (c) => {
    const sqlite = ctx.sqlite;
    if (!mayRun()) return bad(c, "A person who may start work on this Hub starts this.", "person_only", 403);
    if (!sqlite || !canStart(sqlite, !!ctx.queue)) return bad(c, "The queue of this Hub is off, so work cannot start from here.", "queue_off", 409);
    const b = await json(c), org = orgOfCaller(sqlite);
    const r = sqlite.query("select * from playbooks where org_id = ? and id = ? and removed_at is null").get(org, c.req.param("id") ?? "") as PRow | null;
    if (!r) return bad(c, "There is no such playbook.", "not_found", 404);
    const repo = typeof b?.["repo"] === "string" && REPO.test(b["repo"]) ? normRepo(b["repo"]) : "", goal = typeof b?.["goal"] === "string" ? clip(b["goal"], GOAL_MAX) : "";
    if (!repo || !goal) return bad(c, "Name the repository as owner/name and say the goal.");
    const a = currentActor();
    if (a && a.kind !== "owner" && (tenantOf(db, repo) !== a.orgId || (a.repos !== null && !a.repos.includes(repo)))) return bad(c, `${repo} is not a repository of your organisation.`, "repo_not_in_org", 403);
    if (b?.["yes"] !== true) return bad(c, "Look at the expected cost first, then say yes.", "not_confirmed", 409);
    const brief = maskForModel(`${goal}\n\nThe playbook "${r.name}", written by ${r.by} of your organisation:\n${r.body}`);
    const claim = reserveStartReceipt(sqlite, b["request_id"], ["playbook", r.id]);
    if ("refused" in claim) return c.json(claim.refused.body, claim.refused.status as 400 | 409);
    const retry = claim.id ? { id: `playbook-${claim.id}`, fingerprint: createHash("sha256").update(JSON.stringify([r.id, repo, brief])).digest("hex"),
      org: a?.kind === "user" ? a.orgId : null } : undefined;
    const job = { brief, repo, via: `playbook:${r.id}`, retry };
    const q = claim.id && ctx.queue
      ? queuedWithReceipt(sqlite, claim.id, repo, () => enqueueHubBrief(sqlite, job))
      : startBrief(sqlite, !!ctx.queue, job, undefined, claim.id);
    if (q.status !== 200 && q.status !== 201) {
      if (!ctx.queue && q.status >= 400 && q.status < 500) keepStartReceipt(sqlite, claim.id, { mode: "remote", repo, state: "refused" });
      return c.json({ ok: false, ...q.body }, q.status as 400);
    }
    let no: string | null | undefined;
    try { no = "begun" in q ? await (q.begun as Promise<string | null>) : undefined; }
    catch { return bad(c, "Hub could not confirm the start. Check the original request.", "start_unknown", 503); }
    if (no) return bad(c, no, "not_started", 409);
    // the queue's click answer (with a receipt) names the item beside its view; the queue's own answer names it inside the item
    const item = (q.body.item_id ?? (q.body.item as { id: string }).id) as string;
    note("playbook.run", r.name, org, r.id, { goal: goal.slice(0, 300), work: item });
    return c.json({ ok: true, item_id: item, say: `Started with the playbook ${r.name}.` });
  });
}
