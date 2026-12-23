// A number a person names for a shipped change, read before and after it went live. New file: no route holds a number source or a watched number.
// The reader is loki-ts/src/ship/number.ts. It only reads.
//
//   GET  /v1/numbers?repo=            sources and watched numbers, each with its one line
//   PUT  /v1/numbers/sources          add or change a source (the owner organisation, a person)
//   POST /v1/numbers/sources/:id/test one read of the query "1"
//   PUT  /v1/numbers                  watch a number for a repository
//   POST /v1/numbers/:id/read         read the window before the change went live and the same window ending now
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { httpSource, movedLine, addressRefusal } from "../../../../../loki-ts/src/ship/number.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { readSecret } from "../../db/people.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { stoppedFor } from "../stopper.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";
import { switchOn } from "./switches.ts";
import { hubOwner, keyRef } from "./tools.ts";

interface Source { id: string; org_id: string; name: string; address: string; key_ref: string | null; removed_at: string | null; last_test: string | null }
interface Watched { id: string; org_id: string; source_id: string; repo: string | null; work: string | null; query: string; window_min: number; live_at: string | null; before_value: string | null; after_value: string | null; state: string; note: string | null; trace_id: string; at: string }
interface Test { say: string; mark: "stand-in" | "real" | "not run" }
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const testOf = (s: string | null): Test | null => { try { return s ? (JSON.parse(s) as Test) : null; } catch { return null; } };
const num = (v: string | null): number | null => (v === null || v === "" ? null : Number(v));
const plain = (v: unknown): string => (typeof v === "string" ? v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim() : "");
const loopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\./.test(host);

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const orgNow = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sql().query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const person = (): boolean => currentActor()?.kind !== "service";
  const may = (scope: "org:admin" | "runs:write"): boolean => { const a = currentActor(); return !a || a.kind === "owner" || a.scopes.includes(scope); };
  const owns = (org: string): boolean => org === (ownerOrg(db) ?? "");
  const no = (c: Context, error: string, code: string, status: 400 | 403 | 404 | 409) => c.json({ error, code, say: error }, status);
  const off = (c: Context): Response | null => (switchOn(sql(), orgNow(), "numbers") ? null : no(c, "Reading numbers is turned off; an administrator can turn it on in Settings.", "off", 404));
  const notOwner = (c: Context): Response | null => (owns(orgNow()) ? null : no(c, "Only the Hub owner's organisation can do this.", "owner_only", 403));
  const notPerson = (c: Context): Response | null => (person() ? null : no(c, "Only a person can do this.", "person_only", 403));
  const stopped = (c: Context): Response | null => (stoppedFor(sql(), { org: orgNow() }) ? no(c, "Everything is stopped; nothing is read until the stop is lifted.", "stopped", 409) : null);
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
  };
  const record = (kind: string, target: string, result: string, org: string, trace: string, work: string | null = null): void => {
    audit(db, { kind, target, result, org, detail: JSON.stringify({ by: actorLabel(), work, run: null, trace_id: trace }) });
  };
  const sourceOf = (org: string, id: string): Source | null => sql().query("select * from number_sources where org_id = ? and id = ? and removed_at is null").get(org, id) as Source | null;
  const keyOf = (s: Source): { key: string | null } | { no: string } => {
    try { return { key: readSecret(s.key_ref) ?? null }; } catch { return { no: `The Hub has no secret at ${s.key_ref}.` }; }
  };
  const hidden = (text: string, key: string | null): string => maskForModel(key ? text.split(key).join("[hidden]") : text).slice(0, 300);

  const answer = (c: Context, say?: string) => {
    const org = orgNow(), repo = c.req.query("repo");
    // A person held to some repositories sees the numbers of those only, and no source: a source belongs to the whole organisation.
    const a = currentActor();
    const held = a && a.kind !== "owner" ? a.repos : null;
    const sources = sql().query("select * from number_sources where org_id = ? and removed_at is null order by name").all(org) as Source[];
    const found = sql().query(`select * from watched_numbers where org_id = ?${repo ? " and repo = ?" : ""} order by at desc`).all(...(repo ? [org, normRepo(repo)] : [org])) as Watched[];
    const rows = held === null ? found : found.filter((w) => w.repo !== null && held.includes(w.repo));
    const watched = rows.map((w) => ({
      id: w.id, repo: w.repo, work: w.work, query: w.query, state: w.state, before: num(w.before_value), after: num(w.after_value), at: w.at,
      line: w.state === "read" ? `${movedLine(w.query, num(w.before_value), num(w.after_value))}${w.note ? `, ${w.note}` : ""}` : w.state === "failed" ? `${w.query} could not be read: ${w.note ?? "no reason was given"}` : `${w.query} has not been read yet`,
    }));
    const marks = sources.map((s) => testOf(s.last_test)?.mark);
    const on = switchOn(sql(), org, "numbers");
    return c.json({
      sources: (held === null ? sources : []).map((s) => ({ id: s.id, name: s.name, address: s.address, key_ref: s.key_ref, last_test: testOf(s.last_test)?.say ?? null })),
      watched, on,
      say: say ?? (!on ? "Reading numbers is turned off." : watched.length ? `${watched.length} number${watched.length === 1 ? "" : "s"} watched.` : "No number is watched."),
      can: { source: held === null && person() && may("org:admin") && owns(org), watch: held === null && may("runs:write") && sources.length > 0 },
      mark: marks.includes("real") ? "real" : marks.includes("stand-in") ? "stand-in" : "not run",
    });
  };

  app.get("/v1/numbers", (c) => answer(c));

  app.put("/v1/numbers/sources", async (c) => {
    const x = notOwner(c) ?? notPerson(c);
    if (x) return x;
    const b = await body(c), name = typeof b?.["name"] === "string" && NAME.test(b["name"]) ? b["name"] : null;
    if (!b || !name) return no(c, "name is 1 to 64 letters, digits, dots, dashes or underscores", "bad_body", 400);
    const address = plain(b["address"]), refused = await addressRefusal(address);
    if (refused) return no(c, refused, "bad_address", 400);
    const k = keyRef(b["key_ref"]);
    if ("no" in k) return no(c, k.no.replace("a tool server", "a number source"), "bad_key_ref", 400);
    const url = new URL(address);
    if ((k.ref || loopback(url.hostname)) && !hubOwner(sql())) return no(c, "Only the owner of this Hub names one of its secrets or a source on this machine.", "owner_only", 403);
    if (k.ref && url.protocol === "http:" && !loopback(url.hostname)) return no(c, "a key is sent over https only, except to this machine", "bad_address", 400);
    const org = orgNow(), at = new Date().toISOString(), trace = traceOfAct(b["trace_id"], `number.source:${org}:${name}:${at}`);
    record("number.source", name, "intent", org, trace);
    const have = sql().query("select * from number_sources where org_id = ? and name = ?").get(org, name) as Source | null;
    // a kept test belongs to the address it was made against
    if (have) sql().query("update number_sources set address = ?, key_ref = ?, removed_at = null, last_test = ? where org_id = ? and id = ?").run(url.href, k.ref, have.address === url.href ? have.last_test : null, org, have.id);
    else sql().query("insert into number_sources (id, org_id, name, address, key_ref, by, at, removed_at, last_test) values (?, ?, ?, ?, ?, ?, ?, null, null)").run(randomBytes(8).toString("hex"), org, name, url.href, k.ref, actorLabel(), at);
    record("number.source", name, "ok", org, trace);
    return answer(c, `Saved ${name} at ${url.host}. ${k.ref ? `The key stays on the Hub at ${k.ref}.` : "No key is sent."}`);
  });

  app.post("/v1/numbers/sources/:id/test", async (c) => {
    const x = off(c) ?? notOwner(c) ?? stopped(c);
    if (x) return x;
    const org = orgNow(), s = sourceOf(org, c.req.param("id"));
    if (!s) return no(c, "no such number source", "not_found", 404);
    const k = keyOf(s);
    if ("no" in k) return no(c, k.no, "no_secret", 409);
    const trace = traceOfAct(null, `number.test:${s.id}:${Date.now()}`);
    record("number.test", s.name, "intent", org, trace);
    const r = await httpSource().read(s.address, k.key, "1", new Date().toISOString(), 1);
    const good = r.ok && r.value.value === 1;
    const mark = !good ? "not run" as const : loopback(new URL(s.address).hostname) ? "stand-in" as const : "real" as const;
    const say = good ? `${s.name} answered.` : `The test failed: ${hidden(r.ok ? "the query 1 did not answer 1" : r.reason, k.key)}`;
    sql().query("update number_sources set last_test = ? where org_id = ? and id = ?").run(JSON.stringify({ say, mark } satisfies Test), org, s.id);
    record("number.test", s.name, good ? "ok" : "failed", org, trace);
    return answer(c, say);
  });

  app.put("/v1/numbers", async (c) => {
    const b = await body(c);
    const org = orgNow(), repo = typeof b?.["repo"] === "string" && REPO.test(b["repo"]) ? normRepo(b["repo"]) : null;
    const query = plain(b?.["query"]), windowMin = b?.["window_min"];
    if (!b || !repo || !query || typeof windowMin !== "number" || !Number.isInteger(windowMin) || windowMin < 1) return no(c, "send source, repo, query and window_min (whole minutes)", "bad_body", 400);
    const key = plain(b["source"]);
    const s = sql().query("select * from number_sources where org_id = ? and (id = ? or name = ?) and removed_at is null").get(org, key, key) as Source | null;
    if (!s) return no(c, "no such number source", "not_found", 404);
    const live = b["live_at"] === undefined || b["live_at"] === null ? null : Date.parse(String(b["live_at"]));
    if (live !== null && !Number.isFinite(live)) return no(c, "live_at is a date and time", "bad_body", 400);
    const id = randomBytes(8).toString("hex"), trace = traceOfAct(b["trace_id"], id), work = plain(b["work"]) || null;
    record("number.watch", id, "intent", org, trace, work);
    sql().query("insert into watched_numbers (id, org_id, source_id, repo, work, proposal_id, query, window_min, live_at, before_value, after_value, state, note, by, trace_id, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, 'watching', null, ?, ?, ?)")
      .run(id, org, s.id, repo, work, plain(b["proposal_id"]) || null, query, windowMin, live === null ? null : new Date(live).toISOString(), actorLabel(), trace, new Date().toISOString());
    record("number.watch", id, "ok", org, trace, work);
    return answer(c, `Watching ${query} on ${repo}.`);
  });

  app.post("/v1/numbers/:id/read", async (c) => {
    const x = off(c) ?? notOwner(c) ?? stopped(c);
    if (x) return x;
    const b = await body(c), org = orgNow();
    const w = sql().query("select * from watched_numbers where org_id = ? and id = ?").get(org, c.req.param("id")) as Watched | null;
    if (!w) return no(c, "no such watched number", "not_found", 404);
    const s = sourceOf(org, w.source_id);
    if (!s) return no(c, "its number source was removed", "not_found", 404);
    const given = b?.["live_at"] === undefined ? null : Date.parse(String(b["live_at"]));
    if (given !== null && !Number.isFinite(given)) return no(c, "live_at is a date and time", "bad_body", 400);
    const liveAt = given === null ? w.live_at : new Date(given).toISOString();
    if (!liveAt) return no(c, "Say when the change went live, then read again.", "not_live", 409);
    if (Date.parse(liveAt) > Date.now()) return no(c, "The change is not live yet, so there is no number after it.", "not_live", 409);
    const k = keyOf(s);
    if ("no" in k) return no(c, k.no, "no_secret", 409);
    record("number.read", w.id, "intent", org, w.trace_id, w.work);
    const src = httpSource();
    const before = await src.read(s.address, k.key, w.query, liveAt, w.window_min);
    const after = await src.read(s.address, k.key, w.query, new Date().toISOString(), w.window_min);
    const bad = !before.ok ? before.reason : !after.ok ? after.reason : null;
    const early = Date.now() - Date.parse(liveAt) < w.window_min * 60_000 ? "read before a whole window had passed since it went live" : null;
    const b0 = before.ok ? before.value.value : null, a0 = after.ok ? after.value.value : null;
    sql().query("update watched_numbers set live_at = ?, before_value = ?, after_value = ?, state = ?, note = ? where org_id = ? and id = ?")
      .run(liveAt, b0 === null ? null : String(b0), a0 === null ? null : String(a0), bad ? "failed" : "read", bad ? hidden(bad, k.key) : early, org, w.id);
    record("number.read", w.id, bad ? "failed" : "ok", org, w.trace_id, w.work);
    return answer(c, bad ? `The read failed: ${hidden(bad, k.key)}` : `${movedLine(w.query, b0, a0)}.${early ? ` It was ${early}.` : ""}`);
  });
}
