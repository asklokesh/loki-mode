// The organisation's switches for what may start work, open an address or reach outside; no row means off. New file: montrics_settings holds one
// column about names and routes/config.ts is the repository's loki.yaml, so no existing store holds an organisation level setting by name.
//
//   GET /v1/switches        every switch, its state, who set it and what this viewer may do
//   PUT /v1/switches/:name  { on } by an administrator who is a person; one audit row per change
//   POST /v1/switches/setup       { profile, names, yes, shown } turns on the parts a person picked from a profile
//   POST /v1/switches/setup/undo  { id } puts them back
import { fromAhead } from "../../db/reads.ts";
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, personKey, viewOf } from "../auth.ts";
import { mayAct } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";

export type SwitchName = "chat" | "choose_model" | "tools" | "signals" | "a2a" | "saved_env" | "footprint" | "backlog" | "preview" | "numbers" | "events_out" | "keep_up" | "stations" | "repair" | "estate" | "after_restart";
const NAMES: readonly SwitchName[] = ["chat", "choose_model", "tools", "signals", "a2a", "saved_env", "footprint", "backlog", "preview", "numbers", "events_out", "keep_up", "stations", "repair", "estate", "after_restart"];
const SAY: Record<SwitchName, string> = {
  chat: "Matched people may ask questions and ask for work from chat.",
  choose_model: "Loki may choose the model for a piece of work.",
  tools: "Runs may call the company's tools.",
  signals: "Other systems may send signals that become proposals.",
  a2a: "Other agents may ask this Hub for work.",
  saved_env: "A set-up environment may be saved for a repository, kept by a run by itself and started from.",
  footprint: "Work that touches the same files as running work waits for it, and work that touches none of them may run beside it.",
  backlog: "Loki may read and sort a repository's open issues, start the number a day you set for it, and read a member's answer on an issue.",
  preview: "A running preview of an app may be shown, and what people point at in it kept.",
  numbers: "A named number may be read from a connected source before and after a change.",
  events_out: "This Hub may send events to the address you set.",
  keep_up: "Loki may update its open changes by itself when the main branch moves.",
  stations: "A company's own step may be asked about each open change and may hold it.",
  repair: "Loki may start one repair when it took a change back.",
  estate: "Loki may open the change of a version rule when repositories fall below it.",
  after_restart: "Loki may go on with work that was cut off when this computer restarted.",
};

type GroupKey = "starts" | "builds" | "lands" | "leaves";
export const SWITCH_GROUPS: readonly { key: GroupKey; label: string; names: readonly SwitchName[] }[] = [
  { key: "starts", label: "How work starts", names: ["backlog", "chat", "signals", "a2a", "estate", "after_restart"] },
  { key: "builds", label: "How Loki builds", names: ["choose_model", "saved_env", "footprint", "tools", "preview"] },
  { key: "lands", label: "How changes land", names: ["keep_up", "stations", "repair"] },
  { key: "leaves", label: "What leaves this Hub", names: ["events_out", "numbers"] },
];
/** These do nothing until a person gives them an address, a key or a source. */
const CONNECT: ReadonlySet<SwitchName> = new Set<SwitchName>(["chat", "tools", "signals", "a2a", "numbers", "events_out", "stations"]);
const SPENDS: Partial<Record<SwitchName, string>> = {
  saved_env: "It uses disk, one image per repository.",
  keep_up: "The code host runs its checks again each time the base of a waiting change moves.",
  backlog: "Sorting is a model call per repository.",
  choose_model: "Runs may use another model than the one you set.",
  repair: "One run for each change Loki takes back.",
  footprint: "Work that touches other files runs at the same time, so more sessions run at once.",
  preview: "A running app is shown on an address of this Hub.",
  estate: "Reading the scope of such a change is a model call for each repository.",
  after_restart: "It spends what the rest of the run takes, with no press.",
};
const LABEL: Record<SwitchName, string> = {
  chat: "Chat",
  choose_model: "Choose for me",
  tools: "Company tools",
  signals: "Signals",
  a2a: "Other agents",
  saved_env: "Environments",
  footprint: "Overlapping work",
  backlog: "Backlog",
  preview: "Preview pointing",
  numbers: "Numbers after release",
  events_out: "Events out",
  keep_up: "Changes kept up to date",
  stations: "Your own steps",
  repair: "Repair after a take-back",
  estate: "Version rules",
  after_restart: "Go on after a restart",
};

/** The switches that spend by themselves. */
const BY_ITSELF: ReadonlySet<SwitchName> = new Set<SwitchName>(["repair", "estate", "after_restart"]);

type ProfileKey = "me" | "team" | "company";
const ME: readonly SwitchName[] = ["backlog", "keep_up", "footprint", "saved_env"];
const TEAM: readonly SwitchName[] = [...ME, "preview"];
const PROFILES: readonly { key: ProfileKey; label: string; say: string; turns_on: readonly SwitchName[]; offers: readonly SwitchName[] }[] = [
  { key: "me", label: "Just me, on this computer", say: "The parts one person working alone gets use from.", turns_on: ME, offers: [] },
  { key: "team", label: "A team that shares this Hub", say: "The same, and a preview people can point at.", turns_on: TEAM, offers: ["chat"] },
  { key: "company", label: "A company with many repositories", say: "The same, and the connections to set up afterwards.", turns_on: TEAM, offers: ["chat", "tools", "signals", "a2a", "numbers", "events_out", "stations"] },
];

/** The exact lines a yes is for. */
const textFor = (names: readonly SwitchName[]): string => names.map((n) => `${LABEL[n]}: ${SAY[n]}${SPENDS[n] ? ` ${SPENDS[n]}` : ""}`).join("\n");
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

type Held = { name: SwitchName; state: string; by: string; at: string } | { name: SwitchName; state: null };
type SetUp = { id: string; profile: string; names: string; before: string; by: string; at: string };

const ownerId = (sqlite: Database): string => (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";

export function switchOn(sqlite: Database, org: string | null, name: SwitchName): boolean {
  const of = org || fromAhead(sqlite, "owner org", () => ownerId(sqlite));
  const row = fromAhead(sqlite, `switch ${of} ${name}`, () => sqlite.query("select state from org_switches where org_id = ? and name = ?").get(of, name) as { state: string } | null);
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
  const rowsOf = (org: string): { name: string; state: string; by: string; at: string }[] =>
    sqlite.query("select name, state, by, at from org_switches where org_id = ?").all(org) as { name: string; state: string; by: string; at: string }[];
  const write = (org: string, name: SwitchName, state: string, by: string, at: string): void => {
    sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, ?, ?, ?, ?) on conflict (org_id, name) do update set state = excluded.state, by = excluded.by, at = excluded.at")
      .run(org, name, state, by, at);
  };
  const answer = (org: string) => {
    const rows = rowsOf(org);
    const on = (name: SwitchName): boolean => rows.find((x) => x.name === name)?.state === "on";
    const last = sqlite.query("select id, profile, names, by, at from switch_setups where org_id = ? and undone_at is null order by at desc limit 1").get(org) as Omit<SetUp, "before"> | null;
    return {
      switches: NAMES.map((name) => {
        const r = rows.find((x) => x.name === name);
        return {
          name,
          on: on(name),
          by: r?.by ?? null,
          at: r?.at ?? null,
          say: SAY[name],
          group: SWITCH_GROUPS.find((g) => g.names.includes(name))!.key,
          kind: CONNECT.has(name) ? "connect" as const : "switch" as const,
          spends: SPENDS[name] ?? null,
        };
      }),
      groups: SWITCH_GROUPS,
      profiles: PROFILES.map((p) => {
        const text = textFor(p.turns_on.filter((n) => !on(n)));
        return { ...p, text, shown: sha(text) };
      }),
      last_setup: last ? { id: last.id, profile: last.profile, names: JSON.parse(last.names) as SwitchName[], by: last.by, at: last.at, can_undo: maySet() } : null,
      can: { set: maySet() },
    };
  };
  const personOnly = (c: Context, kind: string, target: string, org: string) => {
    audit(db, { kind, target, result: "refused", detail: actorLabel(), org: org || undefined });
    return c.json({ error: "An admin of the organisation sets a switch, and it is a person, not a token.", code: "person_only" }, 403);
  };
  const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
    const b: unknown = await c.req.json().catch(() => null);
    return b && typeof b === "object" ? b as Record<string, unknown> : {};
  };
  const noOrg = (c: Context) => c.json({ error: "no such organisation in your company", code: "org_not_found" }, 404);
  app.get("/v1/switches", (c) => {
    const org = orgOf(c);
    return org === null ? noOrg(c) : c.json(answer(org));
  });
  // The two set-up routes are POST; "/v1/switches/:name" answers PUT only, so "setup" is never read as a switch name.
  app.post("/v1/switches/setup", async (c) => {
    const org = orgOf(c);
    if (org === null) return noOrg(c);
    if (!maySet()) return personOnly(c, "switch.setup", "setup", org);
    const b = await bodyOf(c);
    const profile = PROFILES.find((p) => p.key === b["profile"]);
    const given = b["names"];
    if (!profile || !Array.isArray(given) || given.length === 0 || !given.every((n) => profile.turns_on.some((t) => t === n)) || b["yes"] !== true) {
      return c.json({ error: "the body is { \"profile\", \"names\": parts that profile turns on, \"yes\": true, \"shown\" }", code: "bad_body" }, 400);
    }
    const names = profile.turns_on.filter((n) => given.includes(n));
    if (b["shown"] !== sha(textFor(names))) return c.json({ error: "What you agreed to is not what this would turn on now. Read it again.", code: "text_changed" }, 409);
    const rows = rowsOf(org);
    const off = names.filter((n) => rows.find((r) => r.name === n)?.state !== "on");
    if (off.length === 0) return c.json({ ...answer(org), say: "Those parts are already on." });
    const by = actorLabel(), at = new Date().toISOString(), id = randomUUID();
    const before: Held[] = off.map((name) => {
      const r = rows.find((x) => x.name === name);
      return r ? { name, state: r.state, by: r.by, at: r.at } : { name, state: null };
    });
    audit(db, { kind: "switch.setup", target: profile.key, result: "intent", detail: `${by} turns on ${off.join(", ")}`, org: org || undefined });
    sqlite.transaction(() => {
      sqlite.query("insert into switch_setups (id, org_id, profile, names, before, by, at) values (?, ?, ?, ?, ?, ?, ?)")
        .run(id, org, profile.key, JSON.stringify(off), JSON.stringify(before), by, at);
      for (const name of off) write(org, name, "on", by, at);
    })();
    for (const name of off) audit(db, { kind: "switch.set", target: name, result: "ok", detail: `${by} set on`, org: org || undefined });
    audit(db, { kind: "switch.setup", target: profile.key, result: "ok", detail: `${by} turned on ${off.join(", ")}`, org: org || undefined });
    return c.json({ ...answer(org), say: `Turned on: ${off.map((n) => LABEL[n]).join(", ")}.` });
  });
  app.post("/v1/switches/setup/undo", async (c) => {
    const org = orgOf(c);
    if (org === null) return noOrg(c);
    if (!maySet()) return personOnly(c, "switch.setup", "undo", org);
    const id = (await bodyOf(c))["id"];
    if (typeof id !== "string") return c.json({ error: "the body is { \"id\" }", code: "bad_body" }, 400);
    const s = sqlite.query("select id, profile, names, before, by, at from switch_setups where org_id = ? and id = ? and undone_at is null").get(org, id) as SetUp | null;
    if (!s) return c.json({ error: "no such set-up to put back", code: "no_setup" }, 404);
    const rows = rowsOf(org);
    const held = JSON.parse(s.before) as Held[];
    const back = held.filter((h) => rows.some((r) => r.name === h.name && r.state === "on" && r.at === s.at));
    const left = held.filter((h) => !back.includes(h));
    const by = actorLabel(), at = new Date().toISOString();
    audit(db, { kind: "switch.setup", target: s.profile, result: "intent", detail: `${by} puts back ${back.map((h) => h.name).join(", ")}`, org: org || undefined });
    sqlite.transaction(() => {
      sqlite.query("update switch_setups set undone_at = ? where org_id = ? and id = ?").run(at, org, s.id);
      for (const h of back) {
        if (h.state === null) sqlite.query("delete from org_switches where org_id = ? and name = ?").run(org, h.name);
        else write(org, h.name, h.state, h.by, h.at);
      }
    })();
    for (const h of back) audit(db, { kind: "switch.set", target: h.name, result: "ok", detail: `${by} set off`, org: org || undefined });
    audit(db, { kind: "switch.setup", target: s.profile, result: "ok", detail: `${by} put back ${back.map((h) => h.name).join(", ")}`, org: org || undefined });
    const put = back.length > 0 ? `Put back: ${back.map((h) => LABEL[h.name]).join(", ")}.` : "Nothing was put back.";
    const kept = left.length > 0 ? ` Left as they are, because they changed since: ${left.map((h) => LABEL[h.name]).join(", ")}.` : "";
    return c.json({ ...answer(org), say: put + kept });
  });
  app.put("/v1/switches/:name", async (c) => {
    const org = orgOf(c);
    if (org === null) return noOrg(c);
    const name = NAMES.find((n) => n === c.req.param("name"));
    if (!name) return c.json({ error: "no such switch", code: "no_switch" }, 404);
    if (!maySet()) return personOnly(c, "switch.set", name, org);
    const on = (await bodyOf(c))["on"];
    if (typeof on !== "boolean") return c.json({ error: "the body is { \"on\": true } or { \"on\": false }", code: "bad_body" }, 400);
    const state = on ? "on" : "off";
    write(org, name, state, actorLabel(), new Date().toISOString());
    // the label above cannot be checked against the members, so a switch that spends by itself also keeps the person's key
    if (BY_ITSELF.has(name) && on) audit(db, { kind: `switch.${name}_by`, target: name, result: "ok", detail: personKey(currentActor()), org: org || undefined });
    audit(db, { kind: "switch.set", target: name, result: "ok", detail: `${actorLabel()} set ${state}`, org: org || undefined });
    return c.json(answer(org));
  });
}
