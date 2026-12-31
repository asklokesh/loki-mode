// A person's own notice subscriptions and the tick that sends "Loki needs you". New file: no route owns a person's notice subscriptions.
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { hubTokenFile } from "../../../../../loki-ts/src/util/credential_env.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import type { Db } from "../../db/migrate.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, personKey } from "../auth.ts";
import { background } from "../error_words.ts";
import { endpointRefusal, sendPush, vapidKeys, type VapidKeys } from "../push.ts";
import { stoppedFor } from "../stopper.ts";
import { awaySecure, madeHere, readShare } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { runFolderOf } from "../repos.ts";
import { syncWork } from "../work_index.ts";
import { needsFor } from "./needs.ts";

const TICK_MS = 15_000, FIRST_PAUSE_MS = 30_000, LONGEST_PAUSE_MS = 3_600_000;
/** The contact a push service is given for the sender: a public page, nothing about this Hub or its people. */
const SUBJECT = "https://www.autonomi.dev/";
const NO_TRUST = "Notices need the Hub on an address with a trusted certificate: use the away address or your own certificate.";
/** How long after its claim the worker is given the news of work that ended. */
const NEWS_MS = 120_000;
/** Why a closed piece of work ended, in words. */
const ENDED: Readonly<Record<string, string>> = { stopped: "stopped", done: "done", given_up: "given up", pr_closed: "the pull request was closed", seen: "closed" };
type Sub = { id: string; org_id: string; person: string; endpoint: string; label: string; at: string; ends: number; last_ok_at: string | null; last_error: string | null };

/** Work of this person that ended after `since` and that they were not told of. A run names whoever its machine is signed in as, so the owner's is also what ran in a folder of this computer
 *  under a name that is no other member's, and work nobody is named on. ownerName: the name the owner's token stands for, which is a member too. */
export function endedOf(db: Db, p: { org_id: string; person: string }, since: string, ownerName = "owner"): string[] {
  const sqlite = db.$client, owner = p.person === "owner" && p.org_id === ownerOrg(db);
  if (!owner && !sqlite.query("select 1 x from memberships where org_id = ? and user_id = ?").get(p.org_id, p.person)) return [];
  const rows = sqlite.query(`select id, latest_source s, latest_run r, asked_by a from work_index w where bucket in ('delivered', 'history') and hidden = 0 and updated_at > ?
    and (org_id = ? or (org_id is null and ? = 1)) and (asked_by = ? or ? = 1)
    and not exists (select 1 from push_sent x where x.org_id = ? and x.person = ? and x.need_id = 'end:' || w.id || ':' || w.latest_run)`)
    .all(since, p.org_id, owner ? 1 : 0, p.person, owner ? 1 : 0, p.org_id, p.person) as { id: string; s: string; r: string; a: string | null }[];
  const member = sqlite.query("select 1 x from memberships m left join users u on u.id = m.user_id where m.org_id = ? and m.user_id <> ? and (m.user_id = ? or lower(u.email) = lower(?))");
  const theirs = (w: { s: string; r: string; a: string | null }): boolean =>
    w.a === p.person || w.a === null || w.a.startsWith("queue:") || (!member.get(p.org_id, ownerName, w.a, w.a) && runFolderOf(db, w.s, w.r) !== null);
  return rows.filter(theirs).map((w) => `end:${w.id}:${w.r}`);
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  let made: Promise<VapidKeys> | null = null;
  const keys = (): Promise<VapidKeys> => (made ??= vapidKeys(dirname(ctx.shareFile ?? hubTokenFile(process.env))).catch((e) => {
    made = null;
    throw e;
  }));
  const orgOfCaller = (): string => {
    const a = currentActor();
    return a && a.kind !== "owner" ? a.orgId : ownerOrg(db) ?? "";
  };
  const me = (): string => personKey(currentActor());
  const bad = (c: Context, error: string, code = "bad_body", status: 400 | 403 | 404 | 409 = 400) => c.json({ error, code }, status);
  const notPerson = (c: Context): Response | null => (currentActor()?.kind === "service" ? bad(c, "Only a person chooses their own notices.", "person_only", 403) : null);
  const mine = (sqlite: Database, org: string, person: string): Sub[] => sqlite.query("select * from push_subs where org_id = ? and person = ? order by at").all(org, person) as Sub[];
  const note = (kind: string, target: string, result: "intent" | "ok" | "failed", org: string, id: string): void => {
    audit(db, { kind, target, result, detail: JSON.stringify({ by: actorLabel(), trace_id: traceOfAct(null, `${kind}:${id}`) }), org: org || undefined });
  };
  const whyNot = (c: Context): string | null => {
    const host = new URL(c.req.url).hostname;
    if (ctx.peerIsLoopback(c) && ["localhost", "127.0.0.1", "[::1]"].includes(host)) return null;
    if (ctx.far && awaySecure(c)) return null; // the carrier's address has a certificate browsers trust
    const url = new URL(ctx.publicUrl ?? c.req.url);
    if (ctx.publicUrl) return url.protocol === "https:" ? null : NO_TRUST;
    const own = madeHere(ctx.shareFile ?? null, readShare(ctx.shareFile));
    return url.protocol === "https:" && !own ? null : NO_TRUST;
  };

  /** Sends to each device once; a device that is gone is forgotten, a failed one keeps why. */
  const sendTo = async (sqlite: Database, subs: Sub[]): Promise<{ id: string; label: string; ok: boolean; why: string | null }[]> => {
    const k = await keys();
    const out: { id: string; label: string; ok: boolean; why: string | null }[] = [];
    for (const s of subs) {
      const r = await sendPush(s, k, SUBJECT);
      if (r.gone) sqlite.query("delete from push_subs where org_id = ? and id = ?").run(s.org_id, s.id);
      else if (r.ok) sqlite.query("update push_subs set last_ok_at = ?, last_error = null where org_id = ? and id = ?").run(new Date().toISOString(), s.org_id, s.id);
      else sqlite.query("update push_subs set last_error = ? where org_id = ? and id = ?").run(r.why, s.org_id, s.id);
      out.push({ id: s.id, label: s.label, ok: r.ok, why: r.why });
    }
    return out;
  };

  /** The newest end of work this person was just told of, for the worker: a push carries no text, so it reads this after sign-in. */
  const newsOf = (sqlite: Database, org: string, person: string) => {
    const recent = sqlite.query("select need_id from push_sent where org_id = ? and person = ? and at >= ? order by at desc, need_id").all(org, person, new Date(Date.now() - NEWS_MS).toISOString()) as { need_id: string }[];
    const attention_notice = recent.some((r) => !r.need_id.startsWith("end:"));
    const end = recent.find((r) => r.need_id.startsWith("end:"));
    if (!end) return { news: null, attention_notice };
    const piece = end.need_id.slice(4, end.need_id.lastIndexOf(":"));
    const w = sqlite.query("select title, state, closed_because, change_id from work_index where id = ? and (org_id = ? or (org_id is null and ? = 'owner'))").get(piece, org, person) as { title: string; state: string; closed_because: string | null; change_id: string | null } | null;
    if (!w || !w.change_id) return { news: null, attention_notice };
    const how = w.state === "merged" ? "merged" : ENDED[w.closed_because ?? ""] ?? "closed";
    // also: something needs this person too, so the worker shows both
    return { news: { title: "Work ended", body: `${w.title}: ${how}.`, open: `#work/${encodeURIComponent(w.change_id)}`, also: attention_notice }, attention_notice };
  };

  const answer = async (c: Context, sqlite: Database) => {
    const subs = mine(sqlite, orgOfCaller(), me()).map((s) => ({ id: s.id, label: s.label, endpoint: s.endpoint, ends: s.ends === 1, last_ok_at: s.last_ok_at, last_error: s.last_error }));
    const why_not = whyNot(c);
    const ends = subs.filter((s) => s.ends).length;
    const also = ends ? ` ${ends} also when work you started ends.` : "";
    const say = why_not ?? (subs.length === 0 ? "No device of yours gets notices yet." : `${subs.length} of your devices get${subs.length === 1 ? "s" : ""} a notice when something needs you.${also}`);
    return { key: (await keys()).publicKey, subs, ...newsOf(sqlite, orgOfCaller(), me()), why_not, say, can: { subscribe: !why_not && currentActor()?.kind !== "service" } };
  };

  app.get("/v1/push", async (c) => c.json(await answer(c, ctx.sqlite!)));
  app.put("/v1/push/subs", async (c) => {
    const refused = notPerson(c);
    if (refused) return refused;
    const b = (await c.req.json().catch(() => null)) as { endpoint?: unknown; label?: unknown; ends?: unknown } | null;
    const endpoint = typeof b?.endpoint === "string" ? b.endpoint : "";
    const no = endpoint ? await endpointRefusal(endpoint) : "endpoint is required";
    if (no) return bad(c, `This device cannot be added: ${no}.`);
    const label = (typeof b?.label === "string" ? b.label.trim().slice(0, 80) : "") || "A device";
    const sqlite = ctx.sqlite!, org = orgOfCaller(), person = me(), id = randomBytes(9).toString("hex");
    note("push.subscribe", label, "intent", org, id);
    // one browser is one row: who subscribes it last is who it speaks to
    sqlite.query("delete from push_subs where org_id = ? and endpoint = ?").run(org, endpoint);
    sqlite.query("insert into push_subs (id, org_id, person, endpoint, label, at, ends) values (?, ?, ?, ?, ?, ?, ?)").run(id, org, person, endpoint, label, new Date().toISOString(), b?.ends === false ? 0 : 1);
    note("push.subscribe", label, "ok", org, id);
    return c.json(await answer(c, sqlite));
  });
  app.delete("/v1/push/subs/:id", async (c) => {
    const refused = notPerson(c);
    if (refused) return refused;
    const sqlite = ctx.sqlite!, org = orgOfCaller(), id = c.req.param("id") ?? "";
    const row = mine(sqlite, org, me()).find((s) => s.id === id);
    if (!row) return bad(c, "That device is not one of yours.", "not_found", 404);
    note("push.remove", row.label, "intent", org, id);
    sqlite.query("delete from push_subs where org_id = ? and id = ?").run(org, id);
    note("push.remove", row.label, "ok", org, id);
    return c.json(await answer(c, sqlite));
  });
  app.post("/v1/push/test", async (c) => {
    const refused = notPerson(c);
    if (refused) return refused;
    const sqlite = ctx.sqlite!, org = orgOfCaller(), person = me(), id = randomBytes(9).toString("hex");
    if (stoppedFor(sqlite, { org })) return bad(c, "Work is stopped, so nothing is sent.", "stopped", 409);
    note("push.test", person, "intent", org, id);
    const sent = await sendTo(sqlite, mine(sqlite, org, person));
    const ok = sent.filter((s) => s.ok).length;
    note("push.test", person, ok === sent.length ? "ok" : "failed", org, id);
    const say = sent.length === 0 ? "No device of yours gets notices yet." : `A test notice was taken for ${ok} of ${sent.length} devices.`;
    return c.json({ ...(await answer(c, sqlite)), sent, say });
  });

  const pauses = new Map<string, { tries: number; at: number }>();
  type Person = { org_id: string; person: string };
  const paused = (key: string): boolean => Date.now() < (pauses.get(key)?.at ?? 0);
  /** Claims what was not told yet, then sends one notice for all of it: it carries no text, so several would read the same. */
  const tellOnce = async (sqlite: Database, p: Person, key: string, ids: string[], subs: Sub[]): Promise<void> => {
    // the rows are the claim: a second Hub on this store finds them and sends nothing for the same ids
    const at = new Date().toISOString(), fresh = ids.filter((id) => sqlite.query("insert into push_sent (org_id, person, need_id, at) values (?, ?, ?, ?) on conflict do nothing").run(p.org_id, p.person, id, at).changes === 1);
    if (fresh.length === 0) return;
    const giveBack = (): void => { for (const id of fresh) sqlite.query("delete from push_sent where org_id = ? and person = ? and need_id = ? and at = ?").run(p.org_id, p.person, id, at); };
    const took = await sendTo(sqlite, subs).catch((e: unknown) => { giveBack(); throw e; });
    if (!took.some((d) => d.ok)) { // nobody was told, so it is not written down as told: tried again with a growing pause
      giveBack();
      const tries = (pauses.get(key)?.tries ?? 0) + 1;
      pauses.set(key, { tries, at: Date.now() + Math.min(FIRST_PAUSE_MS * 2 ** (tries - 1), LONGEST_PAUSE_MS) });
      return;
    }
    pauses.delete(key);
  };
  /** Work of this person that ended after the oldest of their devices that asked to hear of it. */
  const tellEnds = async (sqlite: Database, p: Person, key: string): Promise<void> => {
    const subs = mine(sqlite, p.org_id, p.person).filter((s) => s.ends === 1);
    if (subs.length === 0) return;
    syncWork(db);
    await tellOnce(sqlite, p, key, endedOf(db, p, subs[0]!.at, ctx.owner), subs);
  };
  const tick = async (sqlite: Database): Promise<void> => {
    const people = sqlite.query("select distinct org_id, person from push_subs").all() as Person[];
    for (const p of people) {
      const who = `${p.org_id}\0${p.person}`, endKey = `${who}\0end`;
      if (stoppedFor(sqlite, { org: p.org_id })) continue;
      // one person's list that cannot be read tells that person nothing this time, and does not end the round for the others
      if (!paused(who)) try {
        const needs = await needsFor(ctx, { id: p.person, org: p.org_id });
        await tellOnce(sqlite, p, who, needs.map((n) => n.id), mine(sqlite, p.org_id, p.person));
      } catch (e) { background("the notices to devices", e); }
      if (!paused(endKey)) await tellEnds(sqlite, p, endKey);
    }
  };
  if (ctx.sqlite && !ctx.far) {
    const sqlite = ctx.sqlite;
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void tick(sqlite).catch((e) => {
        // a closed database ends the loop
        if (/closed/i.test(String(e))) clearInterval(timer);
        else background("the notices to devices", e);
      }).finally(() => {
        running = false;
      });
    }, TICK_MS);
    timer.unref?.();
    ctx.onClose?.(() => clearInterval(timer));
  }
}
