// The organisation's switches for what may start work, open an address or reach outside; no row means off. New file: montrics_settings holds one
// column about names and routes/config.ts is the repository's loki.yaml, so no existing store holds an organisation level setting by name.
//
//   GET /v1/switches        every switch, its state, who set it and what this viewer may do
//   PUT /v1/switches/:name  { on } by an administrator who is a person; one audit row per change
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import { mayAct } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";

export type SwitchName = "chat" | "choose_model" | "tools" | "signals" | "a2a" | "saved_env" | "footprint" | "backlog" | "preview" | "numbers" | "events_out" | "env_keep" | "take" | "keep_up" | "stations";
const NAMES: readonly SwitchName[] = ["chat", "choose_model", "tools", "signals", "a2a", "saved_env", "footprint", "backlog", "preview", "numbers", "events_out", "env_keep", "take", "keep_up", "stations"];
const SAY: Record<SwitchName, string> = {
  chat: "Matched people may ask questions and ask for work from chat.",
  choose_model: "Loki may choose the model for a piece of work.",
  tools: "Runs may call the company's tools.",
  signals: "Other systems may send signals that become proposals.",
  a2a: "Other agents may ask this Hub for work.",
  saved_env: "A set-up environment may be saved for a repository and started again.",
  footprint: "Work that touches the same files as running work waits for it, and work that touches none of them may run beside it.",
  backlog: "Loki may read a repository's open issues and sort them.",
  preview: "A running preview of an app may be shown, and what people point at in it kept.",
  numbers: "A named number may be read from a connected source before and after a change.",
  events_out: "This Hub may send events to the address you set.",
  env_keep: "A run may keep its set-up environment by itself, so the next one starts from it.",
  take: "Loki may start ready issues of a repository by itself, up to the number a day you set.",
  keep_up: "Loki may update its open changes by itself when the main branch moves.",
  stations: "A company's own step may be asked about each open change and may hold it.",
};

const ownerId = (sqlite: Database): string => (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";

export function switchOn(sqlite: Database, org: string | null, name: SwitchName): boolean {
  const row = sqlite.query("select state from org_switches where org_id = ? and name = ?").get(org || ownerId(sqlite), name) as { state: string } | null;
  return row?.state === "on";
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = db.$client;
  const orgOf = (c: Context): string | null => {
    const a = currentActor();
    const view = viewOf(a, c.req.query("org") || undefined);
    if (view === null) return null;
    return view?.orgs[0] ?? tenantOf(db, null) ?? "";
  };
  const maySet = (): boolean => {
    const a = currentActor();
    return !a || (a.kind !== "service" && mayAct(a, "publish").ok);
  };
  const answer = (org: string) => {
    const rows = sqlite.query("select name, state, by, at from org_switches where org_id = ?").all(org) as { name: string; state: string; by: string; at: string }[];
    return {
      switches: NAMES.map((name) => {
        const r = rows.find((x) => x.name === name);
        return { name, on: r?.state === "on", by: r?.by ?? null, at: r?.at ?? null, say: SAY[name] };
      }),
      can: { set: maySet() },
    };
  };
  const noOrg = (c: Context) => c.json({ error: "no such organisation in your company", code: "org_not_found" }, 404);
  app.get("/v1/switches", (c) => {
    const org = orgOf(c);
    return org === null ? noOrg(c) : c.json(answer(org));
  });
  app.put("/v1/switches/:name", async (c) => {
    const org = orgOf(c);
    if (org === null) return noOrg(c);
    const name = NAMES.find((n) => n === c.req.param("name"));
    if (!name) return c.json({ error: "no such switch", code: "no_switch" }, 404);
    if (!maySet()) {
      audit(db, { kind: "switch.set", target: name, result: "refused", detail: actorLabel(), org: org || undefined });
      return c.json({ error: "An admin of the organisation sets a switch, and it is a person, not a token.", code: "person_only" }, 403);
    }
    const b: unknown = await c.req.json().catch(() => null);
    const on = b && typeof b === "object" ? (b as Record<string, unknown>)["on"] : undefined;
    if (typeof on !== "boolean") return c.json({ error: "the body is { \"on\": true } or { \"on\": false }", code: "bad_body" }, 400);
    const state = on ? "on" : "off";
    sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, ?, ?, ?, ?) on conflict (org_id, name) do update set state = excluded.state, by = excluded.by, at = excluded.at")
      .run(org, name, state, actorLabel(), new Date().toISOString());
    audit(db, { kind: "switch.set", target: name, result: "ok", detail: `${actorLabel()} set ${state}`, org: org || undefined });
    return c.json(answer(org));
  });
}
