// Stations: a company's own step in the line. Each is told about a change before a person is asked, answers pass or hold, and a person may pass a hold.
// New file: no route owns stations and their answers. An ask never ends by a clock; it waits until it is answered or lifted.
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { addressRefusal, eventOf, sendEvent } from "../../../../../loki-ts/src/integrations/events_out.ts";
import { askOf, otherHead, verifyAnswer } from "../../../../../loki-ts/src/integrations/station.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { readSecret } from "../../db/people.ts";
import type { Db } from "../../db/migrate.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { liveInfo, loadEvents } from "../runs.ts";
import { stoppedFor } from "../stopper.ts";
import { rangeOfRun, tipOf, waitingChanges } from "./changes.ts";
import { actRefusal, mayAct } from "./decisions.ts";
import { hubAddress, networkAddresses, readShare } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";
import { hubOwner, keyRef } from "./tools.ts";

const SWITCH = "stations";
const EVERY_MS = 5_000, FIRST_PAUSE_MS = 30_000, LONGEST_PAUSE_MS = 3_600_000;
const NOT_SENT = "The ask has not arrived: ";
const NO_ADDRESS = `${NOT_SENT}the Hub does not know the address a station answers at; open the Hub once, or give it a public address`;
const MOVED = "the branch was brought up to date after this station was asked, so its answer is about an older head";
/** One ask per station, change and head, also when two Hubs share one store. */
const askId = (org: string, station: string, change: string, head: string): string => `sa_${createHash("sha256").update([org, station, change, head].join("\0")).digest("hex").slice(0, 32)}`;
interface Station { id: string; org_id: string; name: string; address: string; secret_ref: string | null; state: "on" | "off"; last_test: string | null; last_test_ok: number | null }
interface Ask { id: string; org_id: string; station_id: string; change_id: string; head: string; state: "asked" | "pass" | "hold" | "lifted"; note: string | null; asked_at: string; answered_at: string | null; trace_id: string | null }

/** The hold that stands on this change at this head, if any station that is on has one. A hold is told before an ask that is still open. */
export function stationHold(sqlite: Database, org: string, changeId: string, head: string): { ask: string; station: string; note: string | null; state: "asked" | "hold" } | null {
  if (!switchOn(sqlite, org, SWITCH)) return null;
  return sqlite.query("select a.id as ask, s.name as station, a.note as note, a.state as state from station_asks a join stations s on s.id = a.station_id and s.org_id = a.org_id where a.org_id = ? and a.change_id = ? and a.head = ? and s.state = 'on' and a.state in ('asked', 'hold') order by case a.state when 'hold' then 0 else 1 end, a.asked_at limit 1")
    .get(org, changeId, head) as { ask: string; station: string; note: string | null; state: "asked" | "hold" } | null;
}
/** Why a yes to this run waits for a station, or null. Every road to a yes asks this, not only the card. */
export function runHold(db: Db, source: string, run: string): string | null {
  const w = db.$client.query("select change_id, org_id from work_index where latest_source = ? and latest_run = ?").get(source, run) as { change_id: string | null; org_id: string | null } | null;
  const org = w?.org_id ?? ownerOrg(db);
  if (!w?.change_id || !org || !switchOn(db.$client, org, SWITCH)) return null;
  const range = rangeOfRun(db.$client, source, run), head = range ? tipOf(db.$client, org, w.change_id, range).head : null; // the same reading the ask was made from
  const hold = head ? stationHold(db.$client, org, w.change_id, head) : null;
  return hold ? `This change waits for ${hold.station}${hold.note ? `: ${hold.note}` : ""}. A person can pass it anyway on Needs you.` : null;
}
/** Loki pushed a newer head to this change: an answer about the head before does not count for it. The hold stands until askAgain knows the new head. */
export function headMoved(sqlite: Database, org: string, changeId: string): void {
  sqlite.query("update station_asks set note = case when state = 'hold' then ? || '. Before that it said: ' || coalesce(note, 'hold') else ? end, state = 'hold', answered_at = ? where org_id = ? and change_id = ? and (state in ('asked', 'pass') or (state = 'hold' and coalesce(note, '') not like ?))").run(MOVED, MOVED, new Date().toISOString(), org, changeId, `${MOVED}%`);
}
/** Every station that is on is asked about the new head, before the change is read at that head, so there is no moment without a hold. The pass below sends the asks. */
export function askAgain(sqlite: Database, org: string, changeId: string, tip: { base: string; head: string; was: string }, note: string): void {
  const at = new Date().toISOString();
  if (switchOn(sqlite, org, SWITCH)) for (const s of stationsOf(sqlite, org).filter((x) => x.state === "on")) {
    const id = askId(org, s.id, changeId, tip.head);
    sqlite.query("insert into station_asks (id, org_id, station_id, change_id, head, state, note, asked_at, answered_at, lifted_by, trace_id) values (?, ?, ?, ?, ?, 'asked', ?, ?, null, null, ?) on conflict do nothing")
      .run(id, org, s.id, changeId, tip.head, `${NOT_SENT}it is being sent`, at, traceOfAct(null, `station:${org}:${id}`));
  }
  sqlite.query("insert into change_updates (org_id, change_id, base, at, result, note, head, was) values (?, ?, ?, ?, 'ok', ?, ?, ?) on conflict (org_id, change_id, base) do update set at = excluded.at, result = 'ok', note = excluded.note, head = excluded.head, was = excluded.was")
    .run(org, changeId, tip.base, at, note, tip.head, tip.was);
  sqlite.query("update station_asks set state = 'lifted', note = ? where org_id = ? and change_id = ? and head <> ? and state <> 'lifted'").run("The branch was brought up to date, so this station was asked again about the new head.", org, changeId, tip.head);
}

const secretOf = (ref: string | null): string | null => {
  try { return readSecret(ref) ?? null; } catch { return null; }
};
const stationsOf = (sqlite: Database, org: string): Station[] => sqlite.query("select id, org_id, name, address, secret_ref, state, last_test, last_test_ok from stations where org_id = ? order by name, id").all(org) as Station[];
const stationOf = (sqlite: Database, org: string, id: string): Station | null => sqlite.query("select id, org_id, name, address, secret_ref, state, last_test, last_test_ok from stations where org_id = ? and id = ?").get(org, id) as Station | null;

/** Sends what has not arrived: one ask per station, change and head, kept and sent again with a growing pause until the station takes it. */
async function tick(ctx: RouteCtx, sqlite: Database, address: () => string, pauses: Map<string, { tries: number; at: number }>): Promise<void> {
  const org = ownerOrg(ctx.db);
  if (!org) return;
  const may = (): boolean => switchOn(sqlite, org, SWITCH) && !stoppedFor(sqlite, { org });
  if (!may()) return;
  const on = stationsOf(sqlite, org).filter((s) => s.state === "on");
  if (!on.length) return;
  for (const change of waitingChanges(sqlite, org)) {
    for (const s of on) {
      if (!may()) return;
      const have = sqlite.query("select id, state, note from station_asks where org_id = ? and station_id = ? and change_id = ? and head = ?").get(org, s.id, change.id, change.head) as { id: string; state: string; note: string | null } | null;
      if (have && !(have.state === "asked" && have.note?.startsWith(NOT_SENT))) continue;
      const id = have?.id ?? askId(org, s.id, change.id, change.head), hub = address(), pause = pauses.get(id);
      if (pause && Date.now() < pause.at) continue;
      const detail = JSON.stringify({ work: change.id, run: null, trace_id: traceOfAct(null, `station:${org}:${id}`) });
      if (!hub && have) continue;
      if (hub && !audit(ctx.db, { kind: "station.ask", target: s.name, result: "intent", detail, org })) continue;
      if (!have) {
        sqlite.query("insert into station_asks (id, org_id, station_id, change_id, head, state, note, asked_at, answered_at, lifted_by, trace_id) values (?, ?, ?, ?, ?, 'asked', ?, ?, null, null, ?) on conflict do nothing")
          .run(id, org, s.id, change.id, change.head, hub ? `${NOT_SENT}it is being sent` : NO_ADDRESS, new Date().toISOString(), (JSON.parse(detail) as { trace_id: string }).trace_id);
      }
      if (!hub) continue; // the ask is kept, and goes out once the address is known
      const last = sqlite.query("select last_source_id as source, last_run_id as run from changes where change_id = ?").get(change.id) as { source: string | null; run: string | null } | null;
      const files = last?.source && last.run ? liveInfo(loadEvents(ctx.db, last.source, last.run)).files_touched : [];
      const secret = secretOf(s.secret_ref);
      const r = secret
        ? await sendEvent(s.address, secret, askOf(hub, { ask: id, id: change.id, repo: change.repo, base: change.base, head: change.head, pr_url: change.pr_url, files }))
        : { ok: false as const, reason: `the Hub has no secret at ${s.secret_ref}` };
      // an answer may have come in while the ask was on its way: only an open, unsent ask takes this note
      sqlite.query("update station_asks set note = ? where id = ? and org_id = ? and state = 'asked' and note like ?").run(r.ok ? null : `${NOT_SENT}${r.reason}`, id, org, `${NOT_SENT}%`);
      if (r.ok) pauses.delete(id);
      else {
        const tries = (pause?.tries ?? 0) + 1;
        pauses.set(id, { tries, at: Date.now() + Math.min(FIRST_PAUSE_MS * 2 ** (tries - 1), LONGEST_PAUSE_MS) });
      }
      audit(ctx.db, { kind: "station.ask", target: s.name, result: r.ok ? "ok" : "failed", detail, org });
    }
  }
}

export function mount(ctx: RouteCtx): void {
  const { app } = ctx;
  // the address a station answers to: the public one, else the one this Hub was last opened on
  let seen = ctx.publicUrl ?? "";
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const owners = (org: string): boolean => org === (ownerOrg(ctx.db) ?? "");
  const maySet = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 401 | 403 | 404 | 409 | 503 = 400) => c.json({ error, code }, status);
  const noStore = (c: Context) => bad(c, "This Hub cannot keep stations.", "no_store", 503);
  const notWritten = (c: Context) => bad(c, "This could not be written down, so it was not done.", "not_written", 503);
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    try { const b = JSON.parse((await c.req.text()) || "{}") as unknown; return b && typeof b === "object" ? (b as Record<string, unknown>) : null; } catch { return null; }
  };
  const address = (): string => {
    const share = readShare(ctx.shareFile);
    return ctx.publicUrl ?? (share.on ? share.public_url ?? share.away_url : null) ?? (seen || (share.on ? networkAddresses(share)[0]?.url : "") || "");
  };
  const answer = (sqlite: Database, c: Context) => {
    seen = hubAddress(ctx, c).url;
    const org = orgOfCaller(sqlite), on = switchOn(sqlite, org, SWITCH), stations = stationsOf(sqlite, org);
    const asks = sqlite.query("select a.id, s.name as station, a.change_id, a.head, a.state, a.note, a.asked_at, a.answered_at from station_asks a join stations s on s.id = a.station_id and s.org_id = a.org_id where a.org_id = ? order by case when a.state in ('asked', 'hold') then 0 else 1 end, a.asked_at desc limit 50").all(org);
    const lastAnswer = (id: string): unknown => sqlite.query("select state, note, answered_at as at from station_asks where org_id = ? and station_id = ? and answered_at is not null order by answered_at desc limit 1").get(org, id);
    const say = !stations.length ? "No step of your own is set." : !on ? "Your own steps are off, so no station is asked." : stoppedFor(sqlite, { org }) ? "Work is stopped, so no station is asked." : "Each station is asked about a change before a person is.";
    return {
      stations: stations.map((s) => ({ id: s.id, name: s.name, address: s.address, secret_ref: s.secret_ref, state: s.state, last_test: s.last_test, last_test_ok: s.last_test_ok === null ? null : s.last_test_ok === 1, last_answer: lastAnswer(s.id) })),
      asks, on, say, can: { set: maySet() && owners(org), lift: mayAct(currentActor(), "approve").ok },
    };
  };
  /** The gate of every write: a person, the owner organisation. */
  const gate = (c: Context, sqlite: Database): Response | null => {
    if (currentActor()?.kind === "service") return bad(c, "A person sets the stations; an agent cannot.", "person_only", 403);
    return owners(orgOfCaller(sqlite)) ? null : bad(c, "Only the organisation that owns this Hub keeps stations.", "owner_only", 403);
  };
  const intent = (kind: string, target: string, org: string, work: string | null = null): ((ok: boolean) => void) | null => {
    const detail = JSON.stringify({ by: actorLabel(), work, run: null, trace_id: traceOfAct(null, `${kind}:${org}:${Date.now()}`) });
    if (!audit(ctx.db, { kind, target, result: "intent", detail, org: org || undefined })) return null;
    return (ok) => { audit(ctx.db, { kind, target, result: ok ? "ok" : "failed", detail, org: org || undefined }); };
  };

  app.get("/v1/stations", (c) => (ctx.sqlite ? c.json(answer(ctx.sqlite, c)) : noStore(c)));

  app.put("/v1/stations", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const g = gate(c, sqlite);
    if (g) return g;
    const org = orgOfCaller(sqlite);
    if (!switchOn(sqlite, org, SWITCH)) return bad(c, "Your own steps are off.", "off", 404);
    const b = await body(c);
    if (!b) return bad(c, "A JSON object is required.");
    const id = typeof b["id"] === "string" ? b["id"] : null, have = id ? stationOf(sqlite, org, id) : null;
    if (id && !have) return bad(c, "No such station.", "not_found", 404);
    const name = typeof b["name"] === "string" ? b["name"].trim() : have?.name ?? "";
    const address = typeof b["address"] === "string" ? b["address"].trim() : have?.address ?? "";
    if (!name) return bad(c, "Name the station.");
    if (!address) return bad(c, "Name the address the station is asked at.", "bad_address");
    const no = await addressRefusal(address);
    if (no) return bad(c, `That address is refused: ${no}.`, "bad_address");
    const k = keyRef(b["secret_ref"] ?? have?.secret_ref);
    if ("no" in k) return bad(c, k.no.replace("a tool server", "a station"), "bad_secret_ref");
    if (!k.ref) return bad(c, "Name the secret the station signs its answers with.", "bad_secret_ref");
    if (!hubOwner(sqlite)) return bad(c, "Only the owner of this Hub names one of its secrets.", "owner_only", 403);
    const state = b["state"] === "off" ? "off" : b["state"] === "on" ? "on" : have?.state ?? "on";
    const done = intent("station.set", name, org);
    if (!done) return notWritten(c);
    const at = new Date().toISOString();
    if (have) sqlite.query("update stations set name = ?, address = ?, secret_ref = ?, state = ?, by = ?, at = ? where id = ? and org_id = ?").run(name, address, k.ref, state, actorLabel(), at, have.id, org);
    else sqlite.query("insert into stations (id, org_id, name, address, secret_ref, state, by, at, last_test, last_test_ok) values (?, ?, ?, ?, ?, ?, ?, ?, null, null)").run(randomUUID(), org, name, address, k.ref, state, actorLabel(), at);
    done(true);
    return c.json(answer(sqlite, c));
  });

  app.delete("/v1/stations", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const g = gate(c, sqlite);
    if (g) return g;
    const org = orgOfCaller(sqlite), b = await body(c), s = typeof b?.["id"] === "string" ? stationOf(sqlite, org, b["id"]) : null;
    if (!s) return bad(c, "No such station.", "not_found", 404);
    const done = intent("station.remove", s.name, org);
    if (!done) return notWritten(c);
    sqlite.query("delete from stations where id = ? and org_id = ?").run(s.id, org);
    done(true);
    return c.json(answer(sqlite, c));
  });

  app.post("/v1/stations/:id/test", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const org = orgOfCaller(sqlite);
    if (!switchOn(sqlite, org, SWITCH)) return bad(c, "Your own steps are off.", "off", 404);
    const g = gate(c, sqlite);
    if (g) return g;
    if (stoppedFor(sqlite, { org })) return bad(c, "Work is stopped, so nothing is sent.", "stopped", 409);
    const s = stationOf(sqlite, org, c.req.param("id"));
    if (!s) return bad(c, "No such station.", "not_found", 404);
    const done = intent("station.test", s.name, org);
    if (!done) return notWritten(c);
    const secret = secretOf(s.secret_ref);
    const r = secret ? await sendEvent(s.address, secret, eventOf(address(), "station.test", "hub", {})) : { ok: false as const, reason: `the Hub has no secret at ${s.secret_ref}` };
    const said = r.ok ? "The station took the test." : `The test failed: ${r.reason}.`;
    sqlite.query("update stations set last_test = ?, last_test_ok = ? where id = ? and org_id = ?").run(`${new Date().toISOString()}: ${said}`, r.ok ? 1 : 0, s.id, org);
    done(r.ok);
    return c.json({ ...answer(sqlite, c), say: said });
  });

  // Answered without sign-in: the caller is named by the signature of the station's shared secret.
  app.post("/v1/stations/answer/:ask", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const ask = sqlite.query("select id, org_id, station_id, change_id, head, state, note, asked_at, answered_at, trace_id from station_asks where id = ?").get(c.req.param("ask")) as Ask | null;
    if (!ask) return bad(c, "No such ask.", "not_found", 404);
    if (!switchOn(sqlite, ask.org_id, SWITCH)) return bad(c, "Your own steps are off.", "off", 404);
    const s = stationOf(sqlite, ask.org_id, ask.station_id), secret = s ? secretOf(s.secret_ref) : null;
    if (!s || !secret) return bad(c, "invalid signature", "bad_signature", 401);
    const a = verifyAnswer(secret, await c.req.text(), c.req.raw.headers);
    if (!a.ok) return a.signed ? bad(c, a.why) : bad(c, "invalid signature", "bad_signature", 401);
    if (a.ask !== ask.id) return bad(c, "invalid signature", "bad_signature", 401);
    if (stoppedFor(sqlite, { org: ask.org_id })) return bad(c, "Work is stopped, so no answer is taken.", "stopped", 409);
    const now = waitingChanges(sqlite, ask.org_id).find((w) => w.id === ask.change_id);
    if (ask.note?.startsWith(MOVED) || otherHead(a.head, ask.head) || (now && now.head !== ask.head)) return bad(c, "The change has moved on from the head this ask was about.", "head_moved", 409);
    if (ask.state !== "asked" && ask.state !== "hold") return bad(c, "This ask is closed.", "closed", 409);
    const detail = JSON.stringify({ by: s.name, work: ask.change_id, run: null, trace_id: ask.trace_id });
    if (!audit(ctx.db, { kind: "station.answer", target: s.name, result: "intent", detail, org: ask.org_id })) return notWritten(c);
    const done = sqlite.query("update station_asks set state = ?, note = ?, answered_at = ? where id = ? and org_id = ? and state in ('asked', 'hold')")
      .run(a.result, a.note === null ? null : redactSecrets(a.note).slice(0, 4000), new Date().toISOString(), ask.id, ask.org_id);
    audit(ctx.db, { kind: "station.answer", target: s.name, result: done.changes ? "ok" : "failed", detail, org: ask.org_id });
    return done.changes ? c.json({ ok: true }) : bad(c, "This ask is closed.", "closed", 409);
  });

  app.post("/v1/stations/asks/:id/lift", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return noStore(c);
    const org = orgOfCaller(sqlite);
    if (!switchOn(sqlite, org, SWITCH)) return bad(c, "Your own steps are off.", "off", 404);
    if (currentActor()?.kind === "service") return bad(c, "A person passes a hold; an agent cannot.", "person_only", 403);
    const ask = sqlite.query("select id, change_id, state from station_asks where id = ? and org_id = ?").get(c.req.param("id"), org) as { id: string; change_id: string; state: string } | null;
    if (!ask) return bad(c, "No such ask.", "not_found", 404);
    const no = actRefusal(ctx.db, "approve", ask.change_id);
    if (no) return c.json(no.body, no.status);
    if (ask.state !== "asked" && ask.state !== "hold") return bad(c, "This ask is closed.", "closed", 409);
    const done = intent("station.lift", ask.id, org, ask.change_id);
    if (!done) return notWritten(c);
    sqlite.query("update station_asks set state = 'lifted', lifted_by = ? where id = ? and org_id = ?").run(actorLabel(), ask.id, org);
    done(true);
    return c.json({ ...answer(sqlite, c), say: "Passed. The change no longer waits for this station." });
  });

  const sqlite = ctx.sqlite;
  if (!sqlite || ctx.far) return;
  const pauses = new Map<string, { tries: number; at: number }>();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void tick(ctx, sqlite, address, pauses)
      .catch((e) => {
        if (/closed database|database is closed/i.test(String(e))) clearInterval(timer);
      })
      .finally(() => { busy = false; });
  }, EVERY_MS);
  timer.unref();
  ctx.onClose?.(() => clearInterval(timer));
}
