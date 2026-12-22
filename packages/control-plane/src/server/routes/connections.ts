// Settings, Connections (contract C6). New file: no route owned the parts of a Hub. The list, Test, Remove and Put back are the loki binary's own
// commands (`doctor --parts`, `control notify test`), run with a fixed argv and no shell, so the command line and the Hub say the same thing.
// This file adds only what the Hub itself saw (src/db/connections.ts) and the actions each row may offer. Output that is not the expected JSON is a
// 502, never an invented row. A key is never read here: key_where names a place, and nothing a part says is shown as more than text.
import { spawn } from "node:child_process";
import type { Context } from "hono";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { orgs } from "../../db/schema.ts";
import { clearRemoved, markRemoved, readConnections, recordAnswer } from "../../db/connections.ts";
import { childEnv } from "../spawn.ts";
import { ttlCache, type RouteCtx } from "./index.ts";
import { originOk } from "./start.ts";

const KINDS = ["code-host", "deploy", "database", "secrets", "notices", "model"] as const;
type Kind = (typeof KINDS)[number];
const GROUPS: { kind: Kind; title: string }[] = [
  { kind: "code-host", title: "Where the code lives" },
  { kind: "deploy", title: "Where apps go" },
  { kind: "database", title: "Databases" },
  { kind: "secrets", title: "Where keys are kept" },
  { kind: "notices", title: "Where you are told" },
  { kind: "model", title: "Model endpoints" },
];
const MARK_WORDS: Record<string, string> = { real: "passed on the real system", "stand-in": "passed on a stand-in", "not run": "not run" };
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const OUTCOMES = new Set(["delivered", "failed", "unknown"]);
const MAX_OUT = 1_000_000;
const LIST_TTL_MS = 3_000;
const BAD = "loki did not return the parts in a form the Hub can read, so none are shown";

export interface ConnectionRow {
  id: string; kind: Kind; name: string; title: string; is_default: boolean; stand_in: boolean;
  can: string[]; cannot: { call: string; why: string }[]; key_where: string | null;
  mark: "real" | "stand-in" | "not run"; mark_words: string; against: string | null; checked_at: string | null;
  last_answered_at: string | null; last_answer: "answered" | "did not answer" | null; last_note: string | null;
  off: boolean; actions: ("test" | "remove" | "put_back")[]; remove_instead: string | null;
}

/** Run `<bin> <argv>` and return stdout. A part's command exits non-zero when a test fails, so the exit code is not the signal; the JSON is. */
function runLoki(bin: string, argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let child: ReturnType<typeof spawn>;
    try { child = spawn(bin, argv, { stdio: ["ignore", "pipe", "ignore"], shell: false, env: childEnv() }); } catch (e) { return reject(new Error(`could not run loki: ${(e as Error).message}`)); }
    child.stdout?.on("data", (d: Buffer) => { if (out.length < MAX_OUT) out += d.toString("utf8"); });
    child.on("error", (e) => reject(new Error(`could not run loki: ${e.message}`)));
    child.on("close", () => resolve(out));
  });
}

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function parseJson(raw: string): Record<string, unknown> {
  try { const j = obj(JSON.parse(raw)); if (j) return j; } catch { /* falls through */ }
  throw new Error(BAD);
}

export function rowsOf(raw: string, stored: ReturnType<typeof readConnections>): ConnectionRow[] {
  const j = parseJson(raw);
  if (!Array.isArray(j.parts)) throw new Error(BAD);
  const rows: ConnectionRow[] = [];
  for (const p of j.parts) {
    const o = obj(p);
    const id = str(o?.id), kind = str(o?.contract), name = str(o?.adapter), title = str(o?.title), mark = str(o?.mark);
    if (!o || !id || !kind || !name || !title || !mark || !(KINDS as readonly string[]).includes(kind) || id !== `${kind}/${name}` || !(mark in MARK_WORDS)) throw new Error(BAD);
    const s = stored.get(id);
    const off = o.off === true, def = o.default === true, removable = o.removable === true;
    const answer = s?.lastAnswer === "answered" || s?.lastAnswer === "did not answer" ? s.lastAnswer : null;
    rows.push({
      id, kind: kind as Kind, name, title, is_default: def, stand_in: o.stand_in === true, can: strs(o.can),
      cannot: (Array.isArray(o.cannot) ? o.cannot : []).flatMap((c) => { const x = obj(c); const call = str(x?.call), why = str(x?.why); return call !== null && why !== null ? [{ call, why }] : []; }),
      key_where: str(o.key_where), mark: mark as ConnectionRow["mark"], mark_words: MARK_WORDS[mark]!, against: str(o.against), checked_at: str(o.checked_at),
      last_answered_at: s?.lastAnsweredAt ?? null, last_answer: answer, last_note: s?.lastNote ?? null, off,
      actions: [...(kind === "model" ? [] : ["test" as const]), ...(removable && !def && !off ? ["remove" as const] : []), ...(off ? ["put_back" as const] : [])],
      remove_instead: str(o.remove_instead),
    });
  }
  return rows;
}

const asBad = (m: string): Error => new Error(m);

export function mount(ctx: RouteCtx): void {
  const bin = (): string => ctx.startBin ?? "loki";
  let cached = ttlCache<{ rows: ConnectionRow[]; groups: typeof GROUPS; read_at: string }>(LIST_TTL_MS);
  const fresh = (): void => { cached = ttlCache(LIST_TTL_MS); };
  const refuse = (c: Context, status: 400 | 403 | 404 | 409 | 502, error: string) => c.json({ error }, status);
  const err = (c: Context, e: unknown) => refuse(c, 502, (e as Error).message);
  /** The parts belong to this machine, so to every organisation the Hub serves: with another organisation beside the owner's and theirs, only the owner of the Hub
   *  sees and changes them, and no admin reads or turns off what another organisation uses. */
  const shared = (c: Context): Response | null => {
    const a = currentActor();
    if (!a || a.kind === "owner") return null;
    const others = ctx.db.select({ id: orgs.id, owner: orgs.owner }).from(orgs).all().filter((o) => o.owner !== 1 && o.id !== a.orgId);
    return others.length === 0 ? null : refuse(c, 403, "this Hub serves more than one organisation, so only its owner sets connections");
  };
  /** The guard of every state-changing route: loopback JSON like the other act routes, and a person, never an agent's credential. */
  const act = (c: Context): Response | null => {
    if (!ctx.local(c)) return refuse(c, 403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(c, 403, "origin not allowed");
    const a = currentActor();
    if (a && isAgentActor(a)) return refuse(c, 403, "an agent's credential cannot change a connection");
    return shared(c);
  };
  const target = (c: Context): { id: string; kind: Kind; name: string } | Response => {
    const kind = c.req.param("kind") ?? "", name = c.req.param("name") ?? "";
    if (!NAME_RE.test(kind) || !NAME_RE.test(name) || !(KINDS as readonly string[]).includes(kind)) return refuse(c, 404, "no such connection");
    return { id: `${kind}/${name}`, kind: kind as Kind, name };
  };
  const notices = (raw: string): { results: Record<string, unknown>[]; none_set: boolean; silent: { channel: string; note: string }[] } => {
    const j = parseJson(raw);
    if (!Array.isArray(j.results) || typeof j.none_set !== "boolean") throw asBad("the notice test did not answer in a form the Hub can read");
    const results = j.results.map((r) => {
      const o = obj(r);
      const channel = str(o?.channel), outcome = str(o?.outcome), note = str(o?.note), at = str(o?.at);
      if (!o || channel === null || outcome === null || !OUTCOMES.has(outcome) || note === null || at === null) throw asBad("the notice test did not answer in a form the Hub can read");
      return { channel, outcome, note, at, stand_in: o.stand_in === true };
    });
    const silent = (Array.isArray(j.silent) ? j.silent : []).flatMap((x) => { const o = obj(x), channel = str(o?.channel), note = str(o?.note); return channel !== null && note !== null ? [{ channel, note }] : []; });
    return { results, none_set: j.none_set, silent };
  };
  const toggled = (raw: string, id: string, off: boolean): { ok: boolean; note: string } => {
    const j = parseJson(raw);
    const note = str(j.note);
    if (j.id !== id || typeof j.ok !== "boolean" || note === null || (j.ok && j.off !== off)) throw asBad(BAD);
    return { ok: j.ok, note };
  };

  ctx.app.get("/v1/connections", async (c) => {
    const no = shared(c); if (no) return no;
    try {
      return c.json(await cached("parts", async () => ({ rows: rowsOf(await runLoki(bin(), ["doctor", "--parts", "--json"]), readConnections(ctx.db)), groups: GROUPS, read_at: new Date().toISOString() })));
    } catch (e) { return err(c, e); }
  });

  ctx.app.post("/v1/connections/:kind/:name/test", async (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    try {
      let ok: boolean, note: string, at: string;
      if (t.kind === "notices") {
        const n = notices(await runLoki(bin(), ["control", "notify", "test", "--channel", t.name, "--json"]));
        const mine = n.results.filter((r) => r["channel"] === t.name);
        ok = mine.length > 0 && mine.every((r) => r["outcome"] === "delivered");
        note = mine.length === 0 ? "that channel is not set, so nothing was sent" : mine.map((r) => String(r["note"])).join(" ");
        at = String(mine[0]?.["at"] ?? new Date().toISOString());
      } else {
        const j = parseJson(await runLoki(bin(), ["doctor", "--parts", t.id, "--test", "--json"]));
        const n = str(j.note), a = str(j.at);
        if (j.id !== t.id || typeof j.ok !== "boolean" || n === null || a === null) throw asBad("the test did not answer in a form the Hub can read");
        ok = j.ok; note = n; at = a;
      }
      recordAnswer(ctx.db, t.id, ok, note);
      fresh();
      return c.json({ id: t.id, ok, note, at });
    } catch (e) { return err(c, e); }
  });

  ctx.app.delete("/v1/connections/:kind/:name", async (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    try {
      const r = toggled(await runLoki(bin(), ["doctor", "--parts", t.id, "--off", "--json"]), t.id, true);
      if (!r.ok) return refuse(c, 409, r.note);
      markRemoved(ctx.db, t.id, actorLabel());
      fresh();
      return c.json({ id: t.id, off: true, note: r.note });
    } catch (e) { return err(c, e); }
  });

  ctx.app.post("/v1/connections/:kind/:name/restore", async (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    try {
      const r = toggled(await runLoki(bin(), ["doctor", "--parts", t.id, "--on", "--json"]), t.id, false);
      if (!r.ok) return refuse(c, 409, r.note);
      clearRemoved(ctx.db, t.id);
      fresh();
      return c.json({ id: t.id, off: false, note: r.note });
    } catch (e) { return err(c, e); }
  });

  ctx.app.post("/v1/notices/test", async (c) => {
    const no = act(c); if (no) return no;
    let channel: string | null = null;
    const text = await c.req.text();
    if (text.trim() !== "") {
      let b: Record<string, unknown> | null = null;
      try { b = obj(JSON.parse(text)); } catch { /* refused below */ }
      if (!b) return refuse(c, 400, "body must be a JSON object");
      if (b.channel !== undefined) {
        if (typeof b.channel !== "string" || !NAME_RE.test(b.channel)) return refuse(c, 400, "channel must be a channel name: lowercase letters, digits and hyphens");
        channel = b.channel;
      }
    }
    try {
      return c.json(notices(await runLoki(bin(), ["control", "notify", "test", ...(channel ? ["--channel", channel] : []), "--json"])));
    } catch (e) { return err(c, e); }
  });
}
