// The Hub's answer to "which model builds this", behind the switch choose_model. New file: montrics.ts only reads and switches.ts only holds the switch;
// no route recorded a pick. The decider is loki-ts/src/measures/choose.ts; the record of a pick is its audit row (choose.pick), read back by run.
//
//   POST /v1/choose { repo, run, usual, pinned, runnable, kind?, practice? }  -> { choice, say }
//   GET  /v1/choose/of?run=                                 -> { choice | null, say }
import type { Context } from "hono";
import { builtByLine, chooseBuilder, type Choice, type ChooseIn, type PracticeBuild } from "../../../../../loki-ts/src/measures/choose.ts";
import { kindMatch, levels, scoped, type LevelRow } from "../../../../../loki-ts/src/measures/compute.ts";
import { checkerModels } from "../../../../../loki-ts/src/runner/router/policy.ts";
import { lastDays, type Scope } from "../../../../../loki-ts/src/measures/types.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { outsideItem, tenantOf } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import { address, factsOf } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import { shipRecords } from "./ship.ts";
import { switchOn } from "./switches.ts";

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const pinOf = (v: unknown): ChooseIn["pinned"] => {
  const p = v && typeof v === "object" ? (v as { model?: unknown; by?: unknown }) : null;
  return p && text(p.model) ? { model: text(p.model), by: p.by === "project" ? "project" : "person" } : null;
};

/** The run's own practice builds, as the checkout holds them; anything else in the list is left out. */
const builds = (v: unknown): PracticeBuild[] =>
  (Array.isArray(v) ? (v as (Record<string, unknown> | null)[]) : []).flatMap((x) => (x && typeof x["change"] === "number" && text(x["model"]) && typeof x["built"] === "boolean"
    ? [{ change: x["change"], model: text(x["model"]), built: x["built"], usd: typeof x["usd"] === "number" && x["usd"] > 0 ? x["usd"] : null }] : []));

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const no = (c: Context, error: string, code: string, status: 400 | 403 | 404) => c.json({ error, code }, status);

  app.post("/v1/choose", async (c) => {
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const usual = text(b?.["usual"]);
    if (!b || !usual) return no(c, "a JSON object with usual is required", "bad_body", 400);
    const repo = text(b["repo"]).toLowerCase(), run = text(b["run"]);
    const a = currentActor();
    const item = a && a.kind !== "owner" && "item" in a && typeof a.item === "string" ? a.item : null;
    if (item && outsideItem(db, item, tenantOf(db, repo || null))) return no(c, "this run token is for another organisation's work", "repo_not_in_org", 403);
    const org = a && a.kind !== "owner" && a.orgId ? a.orgId : (tenantOf(db, repo || null) ?? "");
    const on = !!ctx.sqlite && switchOn(ctx.sqlite, org, "choose_model");
    if (b["peek"] === true) return c.json({ on }); // a run asks this first, and reads its files only where the answer is yes
    let repoRows: LevelRow[] = [], orgRows: LevelRow[] = [];
    const kind = text(b["kind"]) || null;
    let agreement: ChooseIn["agreement"];
    if (on) {
      // a run's token reads its organisation's counts per model; a person's token reads what that person may see
      const view = a && a.kind !== "owner" && !item ? (viewOf(a) ?? { orgs: [], repos: null }) : { orgs: [org], repos: null };
      const facts = factsOf(db, view, undefined, [], shipRecords), period = lastDays(30, Date.now()); // the period of the level table
      const rows = (scope: Scope, byKind = false): LevelRow[] => levels(facts, scope, period, address(scope, period), byKind);
      if (repo) repoRows = rows({ org, repo }, kind !== null);
      if (repo && kind) agreement = kindMatch(scoped(facts, { org, repo }).pieces);
      orgRows = rows({ org });
    }
    const runnable = Array.isArray(b["runnable"]) ? b["runnable"].filter((m): m is string => typeof m === "string") : [];
    const never = Object.values(checkerModels(process.env, "claude", "")).map((m) => m.model).filter(Boolean);
    const choice = chooseBuilder({ on, pinned: pinOf(b["pinned"]), usual, runnable, never, repoRows, orgRows, kind, agreement, practice: builds(b["practice"]) });
    if (on) audit(db, { kind: "choose.pick", target: run, result: "ok", org: org || undefined, detail: JSON.stringify({ goal: null, work: item, run: run || null, session: null, trace_id: traceOfAct(null, `choose.pick:${run}:${Date.now()}`), choice }) });
    return c.json({ choice, say: builtByLine(choice) });
  });

  app.get("/v1/choose/of", (c) => {
    const run = c.req.query("run") ?? "";
    const view = viewOf(currentActor());
    const found = run && ctx.sqlite ? (ctx.sqlite.query("select org_id, detail from actions where kind = 'choose.pick' and target = ? order by id desc").all(run) as { org_id: string | null; detail: string | null }[]) : [];
    const row = view === null ? undefined : found.find((r) => view === undefined || view.orgs.includes(r.org_id ?? ""));
    const org = row?.org_id ?? view?.orgs[0] ?? tenantOf(db, null) ?? "";
    if (!ctx.sqlite || !switchOn(ctx.sqlite, org, "choose_model")) return no(c, "Choosing a model is turned off; an administrator can turn it on in Settings.", "off", 404);
    let choice: Choice | null = null;
    try { choice = (JSON.parse(row?.detail ?? "null") as { choice?: Choice } | null)?.choice ?? null; } catch { /* an unreadable row is no choice */ }
    return c.json({ choice, say: choice ? builtByLine(choice) : "" });
  });
}
