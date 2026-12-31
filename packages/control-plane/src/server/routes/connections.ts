// Settings, Connections (contract C6). New file: no route owned the parts of a Hub. The list, Test, Remove and Put back are the loki binary's own
// commands (`doctor --parts`, `control notify test`), run with a fixed argv and no shell, so the command line and the Hub say the same thing.
// This file adds only what the Hub itself saw (src/db/connections.ts) and the actions each row may offer. Output that is not the expected JSON is a
// 502, never an invented row. A key is never given back: key_where names a place, and nothing a part says is shown as more than text. S13: a person may
// hand over the key of one connection (PUT .../key); it goes to the key store the Hub already has (ship/secret_stores.ts), is never in an answer, a log, an event
// or an audit row, and is passed to the part's own test as the setting the part reads. Test all runs every test one after another.
import { factsOf, type PartFacts } from "../../../../../loki-ts/src/util/part_words.ts";
import { spawn } from "node:child_process";
import type { Context } from "hono";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { orgs } from "../../db/schema.ts";
import { clearRemoved, deliveriesOf, markRemoved, readChoice, readConnections, recordAnswer, writeChoice } from "../../db/connections.ts";
import { outsideItem, ownerOrg } from "../../db/tenancy.ts";
import { NOTIFIERS, ASKS, cleanLink, noticeOrder, type Notice, type NoticeIds } from "../../../../../loki-ts/src/util/notify.ts";
import { partOff } from "../../../../../loki-ts/src/util/parts_off.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { needsYouLink } from "../../shipper/discover.ts";
import { channelsOf, EVERYONE, questionLink, questionState, sendForQuestion } from "../notices.ts";
import { childEnv } from "../spawn.ts";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { audit } from "../audit.ts";
import { ttlCache, type RouteCtx } from "./index.ts";
import { noteItems } from "./tool_items.ts";
import { originOk } from "./start.ts";

const KINDS = ["code-host", "deploy", "database", "secrets", "notices", "model", "trigger"] as const;
type Kind = (typeof KINDS)[number];
const NOT_THEIR_CHANNELS = "The channels of this Hub belong to the organisation that runs it. A run of your organisation tells you by its own channels.";
/** What the body of a webhook notice may hold (loki-ts util/slack_events.ts webhookPayload): anything else a caller adds is left out, and every text is cleaned. */
const WEBHOOK_KEYS: ReadonlySet<string> = new Set(["schema_version", "source", "event", "timestamp", "repo", "issue", "pr_url", "cost", "stage", "last_event_at", "run_id", "outcome", "ended", "left", "next_command"]);
/** A pull request address is passed on only when it is one of the repository the run works in. */
const prOf = (url: unknown, repo: string | null): boolean => { try { const u = new URL(String(url)); return u.protocol === "https:" && !u.username && !u.search && !u.hash && !!repo && u.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/`); } catch { return false; } };
const webhookBody = (b: Record<string, unknown>, repo: string | null): Record<string, unknown> => Object.fromEntries(Object.entries(b).filter(([k, v]) => WEBHOOK_KEYS.has(k) && (k !== "pr_url" || prOf(v, repo)) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")).map(([k, v]) => [k, typeof v === "string" ? redactSecrets(v.slice(0, 4000)) : v]));
const GROUPS: { kind: Kind; title: string }[] = [
  { kind: "code-host", title: "Where the code lives" },
  { kind: "deploy", title: "Where apps go" },
  { kind: "database", title: "Databases" },
  { kind: "secrets", title: "Where keys are kept" },
  { kind: "notices", title: "Where you are told" },
  { kind: "model", title: "Model endpoints" },
  { kind: "trigger", title: "When work starts by itself" },
];
const MARK_WORDS: Record<string, string> = { real: "passed on the real system", "stand-in": "passed on a test copy", "not run": "not run" };
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const OUTCOMES = new Set(["delivered", "failed", "unknown"]);
const MAX_OUT = 1_000_000;
const NOTICE_KINDS = new Set(["question", "finished", "blocked", "pr_opened", "alarm", "test"]);
const ID_KEYS = ["source_id", "run_id", "goal", "work", "session", "trace_id"] as const;
const clip = (v: unknown, n: number): string | null => (typeof v === "string" && v !== "" ? v.slice(0, n) : null);
const loopbackAddress = (a: string): boolean => { try { return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(a).hostname); } catch { return false; } };
const LIST_TTL_MS = 3_000;
const BAD = "loki did not return the parts in a form the Hub can read, so none are shown";

export interface ConnectionRow extends PartFacts {
  id: string; kind: Kind; name: string; title: string; is_default: boolean; stand_in: boolean;
  can: string[]; cannot: { call: string; why: string }[]; key_where: string | null;
  /** whether a key was handed over here for this part: never the key, and never the name of the setting it goes to */
  key_kept: boolean;
  mark: "real" | "stand-in" | "not run"; mark_words: string; against: string | null; checked_at: string | null;
  last_answered_at: string | null; last_answer: "answered" | "did not answer" | "not called" | null; last_note: string | null;
  off: boolean; actions: ("test" | "remove" | "put_back")[]; remove_instead: string | null;
}

/** Run `<bin> <argv>` and return stdout. A part's command exits non-zero when a test fails, so the exit code is not the signal; the JSON is. */
function runLoki(bin: string, argv: string[], more: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let child: ReturnType<typeof spawn>;
    try { child = spawn(bin, argv, { stdio: ["ignore", "pipe", "ignore"], shell: false, env: { ...childEnv(), ...more } }); } catch (e) { return reject(new Error(`could not run loki: ${(e as Error).message}`)); }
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

/** The setting each part of the list reads its key from (the first it names), for the key route; the list itself never says it. */
export function secretNameOf(raw: string, id: string): string | null {
  const j = parseJson(raw);
  const p = Array.isArray(j.parts) ? j.parts.map(obj).find((x) => x?.id === id) : null;
  return strs(p?.secret_names)[0] ?? null;
}
export function rowsOf(raw: string, stored: ReturnType<typeof readConnections>, kept: (id: string) => boolean = () => false): ConnectionRow[] {
  const j = parseJson(raw);
  if (!Array.isArray(j.parts)) throw new Error(BAD);
  const rows: ConnectionRow[] = [];
  for (const p of j.parts) {
    const o = obj(p);
    const id = str(o?.id), kind = str(o?.contract), name = str(o?.adapter), title = str(o?.title), mark = str(o?.mark);
    if (!o || !id || !kind || !name || !title || !mark || !(KINDS as readonly string[]).includes(kind) || id !== `${kind}/${name}` || !(mark in MARK_WORDS)) throw new Error(BAD);
    const s = stored.get(id);
    const off = o.off === true, def = o.default === true, removable = o.removable === true;
    const answer = s?.lastAnswer === "answered" || s?.lastAnswer === "did not answer" || s?.lastAnswer === "not called" ? s.lastAnswer : null;
    rows.push({
      id, kind: kind as Kind, name, title, is_default: def, stand_in: o.stand_in === true, can: strs(o.can), ...factsOf(o),
      cannot: (Array.isArray(o.cannot) ? o.cannot : []).flatMap((c) => { const x = obj(c); const call = str(x?.call), why = str(x?.why); return call !== null && why !== null ? [{ call, why }] : []; }),
      key_where: str(o.key_where), key_kept: kept(id), mark: mark as ConnectionRow["mark"], mark_words: MARK_WORDS[mark]!, against: str(o.against), checked_at: str(o.checked_at),
      last_answered_at: s?.lastAnsweredAt ?? null, last_answer: answer, last_note: s?.lastNote ?? null, off,
      actions: [...(kind === "model" ? [] : ["test" as const]), ...(removable && !def && !off ? ["remove" as const] : []), ...(off ? ["put_back" as const] : [])],
      remove_instead: str(o.remove_instead),
    });
  }
  return rows;
}

const asBad = (m: string): Error => new Error(m);

/** Where the key of one connection is kept in the key store, and the one document it is: { SETTING_NAME: value }. */
const keyOf = (id: string): string => `connections/${id.replace("/", "-")}.key`;
const SETTING = /^[A-Z][A-Z0-9_]{1,63}$/;
function keptFor(id: string): Record<string, string> {
  try {
    const doc = secretStore(process.env).read(keyOf(id));
    const j = doc ? (JSON.parse(doc) as unknown) : null;
    return j && typeof j === "object" && !Array.isArray(j) ? Object.fromEntries(Object.entries(j as Record<string, unknown>).filter((e): e is [string, string] => SETTING.test(e[0]) && typeof e[1] === "string" && e[1] !== "")) : {};
  } catch { return {}; }
}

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
      return c.json(await cached("parts", async () => ({ rows: rowsOf(await runLoki(bin(), ["doctor", "--parts", "--json"]), readConnections(ctx.db), (id) => Object.keys(keptFor(id)).length > 0), groups: GROUPS, read_at: new Date().toISOString() })));
    } catch (e) { return err(c, e); }
  });

  /** One part's own test, with the key a person handed over for it (when there is one) as the setting the part reads. The answer holds no key. */
  const testOne = async (t: { id: string; kind: Kind; name: string }): Promise<{ id: string; ok: boolean; called?: false; note: string; at: string }> => {
    const key = keptFor(t.id);
    let ok: boolean, note: string, at: string, called = true;
    if (t.kind === "notices") {
      const n = notices(await runLoki(bin(), ["control", "notify", "test", "--channel", t.name, "--json"], key));
      const mine = n.results.filter((r) => r["channel"] === t.name);
      ok = mine.length > 0 && mine.every((r) => r["outcome"] === "delivered");
      note = mine.length === 0 ? "that channel is not set, so nothing was sent" : mine.map((r) => String(r["note"])).join(" ");
      at = String(mine[0]?.["at"] ?? new Date().toISOString());
    } else {
      const j = parseJson(await runLoki(bin(), ["doctor", "--parts", t.id, "--test", "--json"], key));
      const n = str(j.note), a = str(j.at);
      if (j.id !== t.id || typeof j.ok !== "boolean" || n === null || a === null) throw asBad("the test did not answer in a form the Hub can read");
      ok = j.ok; note = n; at = a; called = !(ok && j.called === false);
    }
    // what a part says about itself may repeat a setting it was given: no value of the key leaves here
    for (const v of Object.values(key)) if (v.length >= 4) note = note.split(v).join("[kept]");
    recordAnswer(ctx.db, t.id, called ? ok : "not called", redactSecrets(note));
    fresh();
    return { id: t.id, ok, ...(called ? {} : { called: false as const }), note: redactSecrets(note), at };
  };

  ctx.app.post("/v1/connections/:kind/:name/test", async (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    try { return c.json(await testOne(t)); } catch (e) { return err(c, e); }
  });

  // Test all: every connection that can be tested, one after another (a part's test may call a real system, so none runs beside another). One that cannot be read
  // is a row with ok false and its reason; the others still run.
  ctx.app.post("/v1/connections/test", async (c) => {
    const no = act(c); if (no) return no;
    try {
      const rows = rowsOf(await runLoki(bin(), ["doctor", "--parts", "--json"]), readConnections(ctx.db)).filter((r) => r.actions.includes("test") && !r.off);
      const results: { id: string; ok: boolean; called?: false; note: string; at: string }[] = [];
      for (const r of rows) {
        try { results.push(await testOne({ id: r.id, kind: r.kind, name: r.name })); } catch (e) { results.push({ id: r.id, ok: false, note: redactSecrets((e as Error).message.slice(0, 300)), at: new Date().toISOString() }); }
      }
      return c.json({ results, at: new Date().toISOString() });
    } catch (e) { return err(c, e); }
  });

  // Hand over the key of one connection. The value goes straight to the key store and is never answered, logged, audited or put in an event; the answer says only that
  // a key is kept, and how its test went. A key that fails its test is kept all the same, so a person can see the answer and replace it; DELETE forgets it.
  ctx.app.put("/v1/connections/:kind/:name/key", async (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    let b: Record<string, unknown> | null = null;
    try { b = obj(JSON.parse(await c.req.text())); } catch { /* refused below */ }
    const value = typeof b?.value === "string" ? b.value.trim() : "";
    if (!b || !value || value.length > 8000 || /[\u0000-\u001f\u007f]/.test(value)) return refuse(c, 400, "send the key as value: one line of text, up to 8000 characters");
    try {
      const raw = await runLoki(bin(), ["doctor", "--parts", "--json"]), row = rowsOf(raw, readConnections(ctx.db)).find((r) => r.id === t.id);
      if (!row) return refuse(c, 404, "no such connection");
      const name = secretNameOf(raw, t.id);
      if (!name || !SETTING.test(name)) return refuse(c, 409, "this connection takes no key");
      const doc = { ...keptFor(t.id), [name]: value };
      try { secretStore(process.env).write(keyOf(t.id), `${JSON.stringify(doc)}\n`); } catch (e) { return refuse(c, 409, `The key could not be kept: ${redactSecrets((e as Error).message).split(value).join("[kept]").slice(0, 200)}`); }
      audit(ctx.db, { kind: "connection.key", target: t.id, result: "ok", detail: `A key was handed over for ${t.id} by ${actorLabel()}.` });
      fresh();
      let test: Awaited<ReturnType<typeof testOne>> | { ok: false; note: string } | null = null;
      if (row.actions.includes("test")) { try { test = await testOne(t); } catch (e) { test = { ok: false, note: redactSecrets((e as Error).message.split(value).join("[kept]").slice(0, 300)) }; } }
      return c.json({ id: t.id, kept: true, test });
    } catch (e) { return err(c, e); }
  });

  ctx.app.delete("/v1/connections/:kind/:name/key", (c) => {
    const no = act(c); if (no) return no;
    const t = target(c); if (t instanceof Response) return t;
    try { secretStore(process.env).remove(keyOf(t.id)); } catch (e) { return refuse(c, 409, `The key could not be forgotten: ${redactSecrets((e as Error).message).slice(0, 200)}`); }
    audit(ctx.db, { kind: "connection.key", target: t.id, result: "removed", detail: `The key was forgotten by ${actorLabel()}.` });
    fresh();
    return c.json({ id: t.id, kept: false });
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

  // One notice per question (13.12.0). Rule 1 (no agent answers or approves for a person) on every state-changing route but send, which answers nothing and
  // approves nothing; rule 2 (every query held to the caller's organisation) on all. A record of another organisation answers 404, never 403.
  const mine = (): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : null; };
  const orgKey = (): string => mine() ?? ownerOrg(ctx.db) ?? "";
  const person = (): string => { const a = currentActor(); return !a || a.kind === "owner" ? "owner" : a.userId ?? a.label; };
  const refused = (c: Context): Response | null => {
    const a = currentActor();
    if (a && isAgentActor(a)) return c.json({ error: "An agent cannot do this for a person.", code: "agent_refused" }, 403);
    if (a && a.kind === "service") return c.json({ error: "A service cannot do this for a person.", code: "agent_refused" }, 403);
    return null;
  };
  const runOrg = (source: string | null, run: string | null): { found: boolean; org: string | null; trace: string | null; repo: string | null; change: string | null } => {
    if (!run) return { found: false, org: null, trace: null, repo: null, change: null };
    const r = (source ? ctx.db.$client.query("select org_id o, trace_id t, origin_repo r, change_id c from runs where source_id = ? and run_id = ?").get(source, run) : ctx.db.$client.query("select org_id o, trace_id t, origin_repo r, change_id c from runs where run_id = ? limit 1").get(run)) as { o: string | null; t: string | null; r: string | null; c: string | null } | null;
    return { found: !!r, org: r?.o ?? null, trace: r?.t ?? null, repo: r?.r ?? null, change: r?.c ?? null };
  };
  // the Hub cannot show a notice on the screen of the person who reads it, so that channel is not one of its own
  const hubChannels = Object.keys(NOTIFIERS).filter((ch) => ch !== "desktop");
  const choiceAnswer = () => {
    const env = process.env, me = person(), org = orgKey(), theirs = !channelsOf(ctx.db, org), chosen = theirs ? [] : readChoice(ctx.db, org, me);
    // who has not chosen is told in the Hub's own order, and that is what the page says
    const all = chosen === null;
    return {
      person: me, say: theirs ? NOT_THEIR_CHANNELS : null,
      channels: chosen ?? (all ? noticeOrder(env).filter((ch) => hubChannels.includes(ch)) : []),
      available: Object.values(NOTIFIERS).filter((n) => hubChannels.includes(n.channel)).map((n) => { const to = n.address(env); return { channel: n.channel, set: !!to && !theirs, off: partOff(`notices/${n.channel}`, env), where: theirs ? "" : n.where(env), stand_in: !!to && !theirs && loopbackAddress(to) }; }),
      record: deliveriesOf(ctx.db, mine() ?? ownerOrg(ctx.db), { person: all ? EVERYONE : me, limit: 20 }).map((r) => ({ question_key: r.question_key, channel: r.channel, outcome: r.outcome, note: r.note, stand_in: r.stand_in, at: r.at, run: r.source_id && r.run_id ? { source_id: r.source_id, run_id: r.run_id } : null })),
    };
  };

  ctx.app.post("/v1/notices/send", async (c) => {
    let b: Record<string, unknown> | null = null;
    try { b = obj(await c.req.json()); } catch { /* refused below */ }
    const n = obj(b?.notice), i = obj(b?.ids);
    if (!b || !n || !i) return refuse(c, 400, "body must be { notice, ids }");
    const kind = str(n.kind), id = clip(n.id, 200), title = clip(n.title, 500);
    if (!kind || !NOTICE_KINDS.has(kind) || !id || !title || !Array.isArray(n.lines) || n.lines.length > 50) return refuse(c, 400, "notice needs an id, a kind, a title and lines");
    const lines: [string, string][] = [];
    for (const l of n.lines) { if (!Array.isArray(l) || typeof l[0] !== "string" || typeof l[1] !== "string") return refuse(c, 400, "each line is [name, text]"); lines.push([redactSecrets(l[0].slice(0, 200)), redactSecrets(l[1].slice(0, 4000))]); }
    const ids = Object.fromEntries(ID_KEYS.map((k) => [k, clip(i[k], 300)])) as unknown as NoticeIds;
    const a = currentActor(), have = runOrg(ids.source_id, ids.run_id);
    if (have.found && a && a.kind !== "owner" && a.orgId && have.org !== null && have.org !== a.orgId) return refuse(c, 404, "no such run");
    // the owner of the Hub sends for any run; the token of one work item only for that item's organisation
    if (a && a.kind !== "owner" && a.item && outsideItem(ctx.db, a.item, have.found ? have.org : a.orgId)) return refuse(c, 404, "no such run");
    const org = (have.found ? have.org : null) ?? mine() ?? ownerOrg(ctx.db);
    ids.trace_id ??= have.trace; // the run's own, as the Hub holds it; null when neither knows it
    // the address is this Hub's own page or none: nothing a caller names is passed on as a link
    let link: string | null = null;
    const hubPage = async (): Promise<string> => (await needsYouLink(process.env).catch(() => null)) ?? `${new URL(c.req.url).origin}/#needs/answer`;
    if ((ASKS as readonly string[]).includes(kind) && ids.source_id && ids.run_id) {
      link = cleanLink(questionLink(await hubPage(), ids.source_id, ids.run_id));
    } else if ((kind === "pr_opened" || kind === "finished") && have.found && have.change) {
      // a finished change links to its own card, so the person can decide from there
      link = cleanLink(`${(await hubPage()).replace(/#.*$/, "")}#work/${have.change}`);
    }
    const extra = obj(n.extra);
    const notice: Notice = { id, kind: kind as Notice["kind"], title: redactSecrets(title), lines, link, ...(extra && obj(extra.webhook) ? { extra: { webhook: webhookBody(obj(extra.webhook)!, have.repo) } } : {}) };
    const sent = await sendForQuestion(ctx.db, notice, ids, org);
    // The note to the items this run read. A run's token writes only for the run its own work item started; a person's or a service's token writes none.
    if ((kind === "pr_opened" || kind === "finished") && have.found && ids.source_id && ids.run_id && org
      && (!a || a.kind === "owner" || (!!a.item && !!ctx.db.$client.query("select run_id from runs where source_id = ? and run_id = ? and started_by = ?").get(ids.source_id, ids.run_id, `queue:${a.item}`)))) {
      const url = (extra && obj(extra.webhook)?.pr_url) ?? lines.find(([name]) => name === "Pull request")?.[1];
      void noteItems(ctx, { org, source_id: ids.source_id, run_id: ids.run_id, text: prOf(url, have.repo) ? `${notice.title}\n${String(url)}` : notice.title });
    }
    return "records" in sent ? c.json({ records: sent.records }) : c.json({ error: sent.error, code: sent.code }, sent.status);
  });

  ctx.app.get("/v1/notices/choice", (c) => c.json(choiceAnswer()));

  ctx.app.put("/v1/notices/choice", async (c) => {
    const no = refused(c); if (no) return no;
    if (!ctx.local(c)) return refuse(c, 403, "loopback JSON requests only");
    if (!originOk(c.req.header("origin"))) return refuse(c, 403, "origin not allowed");
    let b: Record<string, unknown> | null = null;
    try { b = obj(await c.req.json()); } catch { /* refused below */ }
    const ch = b?.channels;
    if (!Array.isArray(ch) || !ch.every((x) => typeof x === "string" && hubChannels.includes(x)) || new Set(ch).size !== ch.length) return refuse(c, 400, `channels is a list of channel names with no doubles; the channels are ${hubChannels.join(", ")}`);
    if (!channelsOf(ctx.db, orgKey())) return c.json({ error: NOT_THEIR_CHANNELS, code: "no_channel" }, 409);
    writeChoice(ctx.db, orgKey(), person(), ch as string[]);
    return c.json(choiceAnswer());
  });

  ctx.app.get("/v1/notices/question", (c) => {
    const source = c.req.query("source") ?? "", run = c.req.query("run") ?? "";
    const org = mine(), have = runOrg(source || null, run || null);
    if (!source || !run || !have.found || (org !== null && have.org !== org)) return refuse(c, 404, "no such run");
    return c.json(questionState(ctx.db, source, run));
  });
}
