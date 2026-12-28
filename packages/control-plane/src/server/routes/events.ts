// Events out: one address an administrator names, and the pump that sends it what happened in the Hub. New file: no route owns events sent out.
// The pump reads the actions the Hub already writes down (server/audit.ts) and sends each once; a failed one is kept and sent again with a growing pause until it arrives or a person stops it.
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { addressRefusal, eventOf, sendEvent } from "../../../../../loki-ts/src/integrations/events_out.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { readSecret } from "../../db/people.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { stoppedFor } from "../stopper.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";
import { hubOwner, keyRef } from "./tools.ts";

const SWITCH = "events_out";
const EVERY_MS = 5_000, BATCH = 50, FIRST_PAUSE_MS = 30_000, LONGEST_PAUSE_MS = 3_600_000;
interface Out { org_id: string; address: string; secret_ref: string | null; last_test: string | null; cursor_at: string }
interface Kept { id: string; type: string; subject: string; tries: number }
interface Act { id: number; ts: string; kind: string; target: string; result: string; detail: string | null }

const outOf = (sqlite: Database, org: string): Out | null => sqlite.query("select org_id, address, secret_ref, last_test, cursor_at from events_out where org_id = ?").get(org) as Out | null;
/** The secret is read by its name at send time; it is never stored or logged. */
const secretOf = (ref: string | null): { key: string | null } | { no: string } => {
  try { return { key: readSecret(ref) ?? null }; } catch { return { no: `the Hub has no secret at ${ref}` }; }
};
const dataOf = (a: Act): Record<string, unknown> => {
  let d: Record<string, unknown> = {};
  try { d = (JSON.parse(a.detail ?? "") ?? {}) as Record<string, unknown>; } catch { /* a detail that is a sentence has no ids */ }
  const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return { result: a.result, work: text(d["work"]), run: text(d["run"]), trace_id: text(d["trace_id"]) };
};

async function deliver(out: Out, e: ReturnType<typeof eventOf>): Promise<{ ok: boolean; note: string }> {
  const secret = secretOf(out.secret_ref);
  if ("no" in secret) return { ok: false, note: secret.no };
  const r = await sendEvent(out.address, secret.key, e);
  return r.ok ? { ok: true, note: "the address took the event" } : { ok: false, note: r.reason };
}

/** How one try ended. A failed one is due again after a pause that doubles each time. */
function settle(sqlite: Database, org: string, id: string, tries: number, r: { ok: boolean; note: string }): void {
  const next = r.ok ? null : new Date(Date.now() + Math.min(FIRST_PAUSE_MS * 2 ** Math.max(0, tries - 1), LONGEST_PAUSE_MS)).toISOString();
  sqlite.query("update events_sent set state = ?, note = ?, tries = ?, next_try_at = ? where id = ? and org_id = ?").run(r.ok ? "sent" : "failed", r.note, tries, next, id, org);
}

/** Sends one kept event again, rebuilt from the action it was made from. Null when it cannot be rebuilt or another pass holds it. */
async function again(ctx: RouteCtx, sqlite: Database, org: string, out: Out, k: Kept): Promise<{ ok: boolean; note: string } | null> {
  const a = sqlite.query("select id, ts, kind, target, result, detail from actions where org_id = ? and id = ?").get(org, Number(k.id.replace(/^audit-/, ""))) as Act | null;
  if (!a) {
    sqlite.query("update events_sent set stopped = 1, note = 'what this event told of is no longer kept' where id = ? and org_id = ?").run(k.id, org);
    return null;
  }
  if (!sqlite.query("update events_sent set state = 'pending' where id = ? and org_id = ? and state = 'failed'").run(k.id, org).changes) return null;
  const r = await deliver(out, { ...eventOf(ctx.publicUrl ?? "", a.kind, redactSecrets(a.target ?? ""), dataOf(a), new Date(a.ts)), id: k.id });
  settle(sqlite, org, k.id, k.tries + 1, r);
  return r;
}

/** One pass: sends the owner organisation's newer actions in order. Nothing is sent while the switch is off, no address is set or a stop holds. */
async function pump(ctx: RouteCtx, sqlite: Database): Promise<void> {
  const org = ownerOrg(ctx.db);
  if (!org) return;
  const may = (): Out | null => (switchOn(sqlite, org, SWITCH) && !stoppedFor(sqlite, { org }) ? outOf(sqlite, org) : null);
  const first = may();
  if (!first) return;
  const due = sqlite.query("select id, type, subject, tries from events_sent where org_id = ? and state = 'failed' and stopped = 0 and next_try_at is not null and next_try_at <= ? order by next_try_at, id limit ?")
    .all(org, new Date().toISOString(), BATCH) as Kept[];
  for (const k of due) {
    const out = may();
    if (!out || out.address !== first.address) return;
    await again(ctx, sqlite, org, out, k);
  }
  // what happened while the switch was off is not sent when it comes on
  const on = (sqlite.query("select at from org_switches where org_id = ? and name = ?").get(org, SWITCH) as { at: string } | null)?.at ?? "";
  const since = on > first.cursor_at ? on : first.cursor_at;
  const acts = sqlite.query("select id, ts, kind, target, result, detail from actions where org_id = ? and ts >= ? and result <> 'intent' and not exists (select 1 from events_sent s where s.id = 'audit-' || actions.id) order by ts, id limit ?")
    .all(org, since, BATCH) as Act[];
  for (const a of acts) {
    const out = may();
    if (!out || out.address !== first.address) return;
    const e = { ...eventOf(ctx.publicUrl ?? "", a.kind, redactSecrets(a.target ?? ""), dataOf(a), new Date(a.ts)), id: `audit-${a.id}` };
    const claimed = sqlite.query("insert into events_sent (id, org_id, type, subject, state, note, at) values (?, ?, ?, ?, 'pending', null, ?) on conflict (id) do nothing").run(e.id, org, e.type, e.subject, new Date().toISOString());
    if (!claimed.changes) continue;
    const r = await deliver(out, e);
    settle(sqlite, org, e.id, 1, r);
    sqlite.query("update events_out set cursor_at = ? where org_id = ? and address = ? and cursor_at < ?").run(a.ts, org, out.address, a.ts);
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  const owners = (org: string): boolean => org === (ownerOrg(db) ?? "");
  const maySet = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const noStore = (c: Context) => bad(c, "This Hub cannot keep an events address.", "no_store", 503);
  const personOnly = (c: Context) => bad(c, "A person sets where events go; an agent cannot.", "person_only", 403);
  const ownerOnly = (c: Context) => bad(c, "Only the organisation that owns this Hub sends events out.", "owner_only", 403);
  const answer = (sqlite: Database) => {
    const org = orgOfCaller(sqlite), out = outOf(sqlite, org), on = switchOn(sqlite, org, SWITCH);
    const sent = sqlite.query("select id, type, subject, state, note, at, tries, next_try_at, stopped from events_sent where org_id = ? order by at desc, id desc limit ?").all(org, BATCH);
    const say = !out ? "No events address is set." : !on ? "Events out is off, so nothing is sent." : stoppedFor(sqlite, { org }) ? "Work is stopped, so no events are sent." : `Events are sent to ${out.address}.`;
    return { out: out ? { address: out.address, secret_ref: out.secret_ref, last_test: out.last_test } : null, sent, on, say, can: { set: maySet() && owners(org) } };
  };
  /** Writes the act down before it happens; the returned call writes how it ended. Null when it could not be written, so the act does not happen. */
  const intent = (kind: string, target: string, org: string): ((ok: boolean) => void) | null => {
    const detail = JSON.stringify({ by: actorLabel(), work: null, run: null, trace_id: traceOfAct(null, `${kind}:${org}:${Date.now()}`) });
    if (!audit(db, { kind, target, result: "intent", detail, org: org || undefined })) return null;
    return (ok) => { audit(db, { kind, target, result: ok ? "ok" : "failed", detail, org: org || undefined }); };
  };
  const notWritten = (c: Context) => bad(c, "This could not be written down, so it was not done.", "not_written", 503);

  app.get("/v1/events/out", (c) => (ctx.sqlite ? c.json(answer(ctx.sqlite)) : noStore(c)));

  app.put("/v1/events/out", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    if (!person()) return personOnly(c);
    const org = orgOfCaller(sqlite);
    if (!owners(org)) return ownerOnly(c);
    let b: Record<string, unknown>;
    try { b = (JSON.parse(await c.req.text()) ?? {}) as Record<string, unknown>; } catch { return bad(c, "A JSON object is required."); }
    const address = typeof b["address"] === "string" ? b["address"].trim() : "";
    if (!address || address.length > 2_000) return bad(c, "Name the address events are sent to.", "bad_address");
    const no = await addressRefusal(address);
    if (no) return bad(c, `That address is refused: ${no}.`, "bad_address");
    const k = keyRef(b["secret_ref"]);
    if ("no" in k) return bad(c, k.no.replace("a tool server", "an events address"), "bad_secret_ref");
    if ((k.ref || ["localhost", "127.0.0.1", "[::1]"].includes(new URL(address).hostname)) && !hubOwner(sqlite)) return bad(c, "Only the owner of this Hub names one of its secrets or an address on this machine.", "owner_only", 403);
    const at = new Date().toISOString(), done = intent("events.set", address, org);
    if (!done) return notWritten(c);
    sqlite.query("insert into events_out (org_id, address, secret_ref, by, at, last_test, cursor_at) values (?, ?, ?, ?, ?, null, ?) on conflict (org_id) do update set address = excluded.address, secret_ref = excluded.secret_ref, by = excluded.by, at = excluded.at, last_test = null, cursor_at = excluded.cursor_at")
      .run(org, address, k.ref, actorLabel(), at, at);
    done(true);
    return c.json(answer(sqlite));
  });

  app.delete("/v1/events/out", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    if (!person()) return personOnly(c);
    const org = orgOfCaller(sqlite), out = outOf(sqlite, org);
    if (!out) return bad(c, "No events address is set.", "not_found", 404);
    const done = intent("events.off", out.address, org);
    if (!done) return notWritten(c);
    sqlite.query("delete from events_out where org_id = ?").run(org);
    done(true);
    return c.json(answer(sqlite));
  });

  app.post("/v1/events/out/test", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const org = orgOfCaller(sqlite);
    if (!switchOn(sqlite, org, SWITCH)) return bad(c, "Events out is off.", "off", 404);
    if (!owners(org)) return ownerOnly(c);
    if (stoppedFor(sqlite, { org })) return bad(c, "Work is stopped, so nothing is sent.", "stopped", 409);
    const out = outOf(sqlite, org);
    if (!out) return bad(c, "No events address is set.", "not_found", 404);
    const done = intent("events.test", out.address, org);
    if (!done) return notWritten(c);
    const r = await deliver(out, eventOf(ctx.publicUrl ?? "", "test", "hub", { result: "ok", work: null, run: null, trace_id: null }));
    sqlite.query("update events_out set last_test = ? where org_id = ? and address = ?").run(`${new Date().toISOString()}: ${r.note}`, org, out.address);
    done(r.ok);
    return c.json({ ...answer(sqlite), say: r.ok ? "The test event was taken." : `The test event failed: ${r.note}.` });
  });

  app.post("/v1/events/out/sent/:id", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const org = orgOfCaller(sqlite);
    if (!switchOn(sqlite, org, SWITCH)) return bad(c, "Events out is off.", "off", 404);
    if (!person()) return personOnly(c);
    if (!owners(org)) return ownerOnly(c);
    let what: unknown;
    try { what = (JSON.parse(await c.req.text()) as Record<string, unknown> | null)?.["act"]; } catch { return bad(c, "A JSON object is required."); }
    if (what !== "again" && what !== "stop") return bad(c, "act is again or stop.");
    if (what === "again" && stoppedFor(sqlite, { org })) return bad(c, "Work is stopped, so nothing is sent.", "stopped", 409);
    const k = sqlite.query("select id, type, subject, tries from events_sent where org_id = ? and id = ? and state = 'failed'").get(org, c.req.param("id")) as Kept | null;
    if (!k) return bad(c, "No failed event of that name.", "not_found", 404);
    const out = outOf(sqlite, org);
    if (what === "again" && !out) return bad(c, "No events address is set.", "not_found", 404);
    const done = intent(`events.${what}`, k.id, org);
    if (!done) return notWritten(c);
    if (what === "stop") {
      sqlite.query("update events_sent set stopped = 1 where id = ? and org_id = ?").run(k.id, org);
      done(true);
      return c.json({ ...answer(sqlite), say: "This event is not sent again." });
    }
    sqlite.query("update events_sent set stopped = 0 where id = ? and org_id = ?").run(k.id, org);
    const r = await again(ctx, sqlite, org, out!, k);
    done(!!r?.ok);
    return c.json({ ...answer(sqlite), say: r?.ok ? "The address took the event." : `It did not arrive: ${r?.note ?? "it could not be sent"}.` });
  });

  const sqlite = ctx.sqlite;
  if (!sqlite || ctx.far) return;
  let busy = false, begun = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      // an event that was being sent when the Hub stopped has no answer: it is sent again under the same id, so the receiver can tell it is the same one
      if (!begun) sqlite.query("update events_sent set state = 'failed', note = 'the Hub stopped before the address answered', next_try_at = ? where state = 'pending'").run(new Date().toISOString());
      begun = true;
      await pump(ctx, sqlite);
    })()
      .catch((e) => {
        // The server closed its store: the pump ends with it. Anything else is tried again on the next pass.
        if (/closed database|database is closed/i.test(String(e))) clearInterval(timer);
      })
      .finally(() => { busy = false; });
  }, EVERY_MS);
  timer.unref();
  ctx.onClose?.(() => clearInterval(timer));
}
