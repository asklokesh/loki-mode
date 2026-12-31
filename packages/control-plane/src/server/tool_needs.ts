// A writing tool call with no settling answer (tool_effects.ts) as a card of Needs you, decided by POST /v1/tools/calls/:id/decide. New file: no module turns tool calls into needs.
// A card is for a person who may press its buttons, and never holds the call's arguments or result.
import { isAgentActor } from "./agent_actor.ts";
import { awayStore, type Actor } from "./actor.ts";
import { hasTable } from "../db/migrate.ts";
import { isOperation } from "./tool_effects.ts";
import { switchOn } from "./routes/switches.ts";
import { sending } from "./routes/tools.ts";
import type { Need, NeedAction } from "./routes/needs.ts";
import type { RouteCtx } from "./routes/index.ts";

interface Row { id: string; tool: string; at: string; ms: number | null; source_id: string | null; run_id: string | null; name: string | null; removed_at: string | null }

/** One card for each unsure call of the caller's organisation, oldest first. Nobody else: not an agent, a service, a run token, a person without
 *  org:admin or held to some repositories, and nobody through the away address, where the decide route refuses the press. */
export function toolNeeds(ctx: RouteCtx, actor: Actor | null): Need[] {
  const sqlite = ctx.sqlite;
  if (!sqlite || awayStore.getStore() || isAgentActor(actor)) return [];
  if (actor && actor.kind !== "owner" && (actor.kind !== "user" || actor.repos !== null || !actor.scopes.includes("org:admin"))) return [];
  // a store that cannot be read throws: an error, never an empty list that reads as nothing to decide
  if (!hasTable(sqlite, "tool_calls")) return [];
  // the organisation the decide route reads for this caller (routes/tools.ts)
  const org = actor && actor.kind !== "owner" ? actor.orgId : (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  if (!switchOn(sqlite, org || null, "tools")) return [];
  const rows = sqlite.query("select t.id, t.tool, t.at, t.ms, t.source_id, t.run_id, s.name, s.removed_at from tool_calls t left join tool_servers s on s.id = t.server_id and s.org_id = t.org_id where t.org_id = ? and t.outcome = 'unsure' order by t.at, t.id")
    .all(org) as Row[];
  // the decide route takes operation ids only and refuses a call still being sent; a button for either could only be refused
  return rows.filter((r) => isOperation(r.id) && !sending.has(r.id)).map((r): Need => {
    const id = `tool:${r.id}`, run = r.source_id && r.run_id ? { source_id: r.source_id, run_id: r.run_id } : null;
    // no end of the send is recorded: it may still arrive, so freeing the call says so first and sends the second yes the decide route can ask for
    const open = r.ms === null;
    const act = (kind: "tool_done" | "tool_not_done", label: string, verdict: "done" | "not_done", confirm: string | null): NeedAction =>
      ({ id: kind, label, primary: verdict === "done", method: "POST", path: `/v1/tools/calls/${encodeURIComponent(r.id)}/decide`, body: verdict === "not_done" && open ? { verdict, confirm_unfinished: true } : { verdict }, ask: [], confirm, instead: null });
    return { id, kind: "hold", title: `Did ${r.tool} on ${r.name === null || r.removed_at !== null ? "a removed tool server" : r.name} happen?`, repo: null, at: r.at,
      why: "Loki called it and got no answer that says whether it happened. It is not sent again until you say.",
      link: run ? `#run/${encodeURIComponent(run.source_id)}/${encodeURIComponent(run.run_id)}` : `#needs?open=${encodeURIComponent(id)}`,
      run, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
      actions: [act("tool_done", "It happened", "done", null), act("tool_not_done", "It did not happen", "not_done", open ? "No end of this send is recorded, so it may still arrive. Check the service first. The same call may be sent again." : "The same call may be sent again.")] };
  });
}
