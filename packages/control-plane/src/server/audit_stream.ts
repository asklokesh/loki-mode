// The audit records sent to a security team's own system as they come (#861): a webhook or a syslog collector, the same records as the export
// (audit_export.ts). New file: nothing sent anything out of the Hub on its own.
//
// Delivery: at least once and in order. A sink keeps the place of the last record that was taken from each source; a batch that is not taken is sent again
// with growing pauses, at most an hour apart, and nothing after it is sent before it. Two Hubs on one database take turns on a sink. Secrets: every text of
// a record goes through the redactor, and the sink's own secret is read from where its settings say, at each send.
import { createHash, createHmac } from "node:crypto";
import { connect as tcp, type Socket } from "node:net";
import { hostname } from "node:os";
import { connect as tls } from "node:tls";
import type { Database } from "bun:sqlite";
import { readSecret, secretPlaceRefusal } from "../db/people.ts";
import { TenancyError } from "../db/tenancy.ts";
import { SOURCES, type AuditRecord, type Mark } from "./audit_export.ts";

const BATCH = 200, SEND_MS = 15_000, CLAIM_MS = 60_000, MAX_PAUSE_MS = 3_600_000;
/** Rows younger than this wait for the next pass: one written a moment earlier by another Hub may not be visible yet, and would be passed by. */
const SETTLE_MS = 5_000;
type Row = { id: string; org_id: string; url: string; secret_ref: string | null; auth_header: string | null; marks: string; failures: number; next_at: string; last_ok_at: string | null; last_error: string | null; created_at: string };

const refuse = (m: string): never => { throw new TenancyError(m); };
export interface SinkIn { url?: unknown; org?: unknown; secret?: unknown; auth_header?: unknown; since?: unknown }
export function putSink(sqlite: Database, id: string, b: SinkIn, now = new Date()): void {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) refuse("a stream's name is 1 to 40 of a-z 0-9 -");
  const raw = typeof b.url === "string" ? b.url.trim() : "", org = typeof b.org === "string" ? b.org : "";
  let u: URL;
  try { u = new URL(raw); } catch { return refuse("give the address to send to: https://..., syslog://host:port or syslog+tls://host:port"); }
  const here = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (!["https:", "http:", "syslog:", "syslog+tls:"].includes(u.protocol)) refuse("the address must be https://, syslog:// or syslog+tls://");
  if (u.protocol === "http:" && !here) refuse("a webhook must be https");
  if (u.username || u.password) refuse("the address must not carry a user or a password; use --secret env:NAME or file:/path");
  if (u.protocol.startsWith("syslog") && !u.port) refuse("a syslog address needs its port, for example syslog+tls://logs.example.com:6514");
  if (org && !sqlite.query("select 1 x from orgs where id = ?").get(org)) refuse(`no organisation ${org}`);
  const secret = typeof b.secret === "string" && b.secret ? b.secret : null, header = typeof b.auth_header === "string" && b.auth_header ? b.auth_header : null;
  const no = secret && secretPlaceRefusal(secret); if (no) refuse(`secret: ${no}`);
  if (header && (!secret || !/^[A-Za-z0-9-]{1,64}$/.test(header))) refuse("an auth header needs a header name and a secret");
  const since = b.since === undefined ? now.toISOString() : typeof b.since === "string" && !Number.isNaN(Date.parse(b.since)) ? new Date(Date.parse(b.since)).toISOString() : refuse("since must be an ISO date");
  const had = sqlite.query("select marks, created_at from audit_sinks where id = ?").get(id) as { marks: string; created_at: string } | null; // changed settings go on from where the stream was, unless a time is given
  // a place that cannot be read is replaced by the day the stream was added: records are sent again rather than passed by
  const from = had && b.since === undefined ? had.created_at : since;
  const marks = had && b.since === undefined && marksOf(had.marks) ? had.marks : JSON.stringify(Object.fromEntries(SOURCES.map((s) => [s.name, [from, ""]])));
  sqlite.transaction(() => {
    sqlite.query("delete from audit_sinks where id = ?").run(id);
    sqlite.query("insert into audit_sinks (id, org_id, url, secret_ref, auth_header, marks, failures, next_at, created_at) values (?, ?, ?, ?, ?, ?, 0, ?, ?)").run(id, org, raw, secret, header, marks, now.toISOString(), now.toISOString());
  }).immediate();
}
export const removeSink = (sqlite: Database, id: string): boolean => sqlite.query("delete from audit_sinks where id = ?").run(id).changes > 0;
const MARKS_LOST = "the place this stream had reached could not be read from the Hub's database, so nothing is sent there; add the stream again to send from the day it was added";
/** How far each kind of record was sent, or null when the stored cell is not that: sending from a guessed place would skip records or repeat them. */
function marksOf(raw: unknown): Record<string, Mark> | null {
  try {
    const m = JSON.parse(String(raw)) as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || Array.isArray(m)) return null;
    const known = SOURCES.filter((s) => Object.hasOwn(m, s.name));
    return known.length && known.every((s) => { const x = m[s.name]; return Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === "string"); }) ? m as Record<string, Mark> : null;
  } catch { return null; }
}
/** The sinks for a person to read; an organisation sees its own. */
export function listSinks(sqlite: Database, org?: string) {
  return (sqlite.query("select * from audit_sinks order by id").all() as Row[]).filter((r) => org === undefined || r.org_id === org)
    .map((r) => {
      const lost = !marksOf(r.marks), failures = lost ? Math.max(1, r.failures) : r.failures;
      return { id: r.id, org: r.org_id || null, url: r.url, secret: r.secret_ref, auth_header: r.auth_header, last_ok_at: r.last_ok_at, failures, last_error: lost ? MARKS_LOST : r.last_error, next_try_at: failures ? r.next_at : null };
    });
}

// ---- sending ----
export type Send = (sink: Pick<Row, "url" | "secret_ref" | "auth_header">, records: AuditRecord[]) => Promise<void>;
async function toWebhook(sink: Parameters<Send>[0], records: AuditRecord[]): Promise<void> {
  const body = JSON.stringify({ source: "loki-hub", records }), secret = readSecret(sink.secret_ref);
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "loki-hub", "x-loki-delivery": createHash("sha256").update(body).digest("hex").slice(0, 32) }; // the same batch sent again has the same id
  if (secret && sink.auth_header) headers[sink.auth_header.toLowerCase()] = secret;
  else if (secret) headers["x-loki-signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const r = await fetch(sink.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(SEND_MS) });
  await r.body?.cancel();
  if (!r.ok) throw new Error(`answered ${r.status}`);
}
/** One RFC 5424 message, facility 13 (audit), severity 6, the record as JSON. */
export function syslogLine(r: AuditRecord, host = hostname()): string {
  const word = (v: string): string => v.replace(/[^\x21-\x7e]/g, "").slice(0, 32) || "-", at = r.ts && !Number.isNaN(Date.parse(String(r.ts))) ? new Date(String(r.ts)).toISOString() : "-";
  return `<110>1 ${at} ${host.replace(/[^\x21-\x7e]/g, "").slice(0, 255) || "-"} loki-hub - ${word(String(r.action ?? r.type))} - ${JSON.stringify(r)}`;
}
/** Over one connection, each message with its length before it (RFC 6587, 5425). A collector never answers, so taken means
 *  written to it without an error; a webhook is the one that says it has a batch. */
function toSyslog(sink: Parameters<Send>[0], records: AuditRecord[]): Promise<void> {
  const u = new URL(sink.url), host = u.hostname.replace(/^\[|\]$/g, ""), port = Number(u.port);
  const text = records.map((r) => { const line = syslogLine(r); return `${Buffer.byteLength(line)} ${line}`; }).join("");
  return new Promise((done, fail) => {
    const send = (): void => { s.end(text); };
    const s: Socket = u.protocol === "syslog+tls:" ? tls({ host, port, servername: host }, send) : tcp({ host, port }, send);
    s.setTimeout(SEND_MS, () => s.destroy(new Error("no answer in time")));
    s.on("error", fail);
    s.on("data", () => { /* a collector says nothing back */ });
    s.on("close", (bad) => { if (!bad) done(); });
  });
}
export const send: Send = (sink, records) => (sink.url.startsWith("syslog") ? toSyslog(sink, records) : toWebhook(sink, records));

const pause = (failures: number): number => Math.min(MAX_PAUSE_MS, 5_000 * 2 ** Math.min(failures - 1, 20));
/** One pass over the sinks that are due. Returns how many records each took. */
export async function streamTick(sqlite: Database, o: { now?: Date; send?: Send } = {}): Promise<Record<string, number>> {
  const took: Record<string, number> = {}, clock = (): Date => o.now ?? new Date();
  for (const { id } of sqlite.query("select id from audit_sinks where next_at <= ? order by id").all(clock().toISOString()) as { id: string }[]) {
    const now = clock();
    // taken for a minute, so another Hub on this database passes it by; a Hub that dies here gives it back then
    if (sqlite.query("update audit_sinks set next_at = ? where id = ? and next_at <= ?").run(new Date(now.getTime() + CLAIM_MS).toISOString(), id, now.toISOString()).changes !== 1) continue;
    const sink = sqlite.query("select * from audit_sinks where id = ?").get(id) as Row, marks = marksOf(sink.marks), until = new Date(now.getTime() - SETTLE_MS).toISOString();
    if (!marks) {
      sqlite.query("update audit_sinks set failures = ?, last_error = ?, next_at = ? where id = ?").run(sink.failures + 1, MARKS_LOST, new Date(now.getTime() + pause(sink.failures + 1)).toISOString(), id);
      continue;
    }
    let error: string | null = null, sent = 0;
    for (const s of SOURCES) {
      for (;;) {
        const page = s.arrived(sqlite, { org: sink.org_id || undefined, after: marks[s.name] ?? [sink.created_at, ""], until, limit: BATCH });
        if (page.length === 0) break;
        try { await (o.send ?? send)(sink, page.map((p) => p.record)); } catch (e) { error = (e as Error).message.split("\n")[0]!.slice(0, 300) || "not taken"; break; }
        marks[s.name] = page.at(-1)!.mark;
        sent += page.length;
        sqlite.query("update audit_sinks set marks = ?, next_at = ? where id = ?").run(JSON.stringify(marks), new Date(clock().getTime() + CLAIM_MS).toISOString(), id);
        if (page.length < BATCH) break;
      }
      if (error) break;
    }
    const failures = error ? sink.failures + 1 : 0, at = clock();
    sqlite.query("update audit_sinks set failures = ?, last_error = ?, last_ok_at = coalesce(?, last_ok_at), next_at = ? where id = ?").run(failures, error, sent > 0 && !error ? at.toISOString() : null, new Date(at.getTime() + (error ? pause(failures) : 0)).toISOString(), id);
    if (sent > 0) took[id] = sent;
  }
  return took;
}
