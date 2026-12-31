// A3: ServiceNow adapter (adapter.ts TicketingAdapter) for incidents and change requests, through the Table API only. Exercised against a stub server only;
// never run against a real instance. Field names and endpoints come from ServiceNow's own documentation:
//   Table API (GET /api/now/table/{tableName} with sysparm_query, sysparm_fields, sysparm_limit; PATCH /api/now/table/{tableName}/{sys_id};
//   POST /api/now/table/{tableName}; GET returns { result: [...] }, 200 with an empty array or, on version 1, 404 for no match; PATCH 200; POST 201):
//     https://developer.servicenow.com/print_page.do?category=reference&identifier=c_TableAPI&module=api&release=australia
//   Incident fields number, state, work_notes, comments, short_description, description, correlation_id: the incident record in that page's
//   GET /now/table/{tableName}/{sys_id} example; comments written by PATCH: that page's PATCH example. work_notes is internal and comments is
//   customer visible: https://support.servicenow.com/kb?id=kb_article_view&sysparm_article=KB0860915 (Work Notes and Additional Comments).
//   Change request fields short_description, description, type (normal, standard, emergency), state (values defined by the change model, so never
//   hardcoded here), work_notes, comments, correlation_id ("GUID of a matching change request record in a third-party system", at most 100 characters)
//   and correlation_display (at most 100): https://developer.servicenow.com/print_page.do?category=reference&identifier=change-management-api&module=api&release=australia
//   Authentication, Basic (a sys_user name and password) or an OAuth bearer token: https://support.servicenow.com/kb?id=kb_article_view&sysparm_article=KB0793963
// Settings (all by environment name, read at call time, never logged or written to a file):
//   LOKI_SERVICENOW_URL                         instance base URL, for example https://acme.service-now.com
//   LOKI_SERVICENOW_TOKEN                       OAuth bearer token, or
//   LOKI_SERVICENOW_USER + LOKI_SERVICENOW_PASSWORD   Basic authentication
//   LOKI_SERVICENOW_ACCOUNT                     optional account name for the outbox; with a token and no user, set it so queued updates survive a token renewal
//   LOKI_WRITEBACK_ISSUE                        the record a run reports to: an incident (INC...) or change request (CHG...) number
//   LOKI_SERVICENOW_{STARTED,BLOCKED,DONE}_STATE   state value to set on that phase (the instance's own value; unset sets none)
//   LOKI_SERVICENOW_NOTE_FIELD                  work_notes (default) or comments
//   LOKI_SERVICENOW_CHANGE=1                    on a finished run with a pull request, create one change_request (type LOKI_SERVICENOW_CHANGE_TYPE, default normal)
//   LOKI_SERVICENOW_DELIVERY_MARKER=0           with LOKI_OUTBOX=1, send spooled notes without the "[loki-delivery <key>]" line and skip the duplicate
//                                               probe and read-back (delivery is then at least once). The line is visible to the customer when
//                                               LOKI_SERVICENOW_NOTE_FIELD=comments.
// Off unless LOKI_SERVICENOW_URL (https, or http only to a loopback host) and a credential are set and LOKI_WRITEBACK_ISSUE holds a ServiceNow
// number. Requests never follow a redirect. Never throws.
import { createHash } from "node:crypto";
import { type AdapterResult, type ChangeRecordInput, type Ticket, type TicketRef, type TicketingAdapter, httpFailure, instanceOf, secretFingerprint, secureUrl, shown, thrownFailure, provenVerdict } from "./adapter.ts";
import { type OutboxKind, idempotencyKey } from "../util/outbox.ts";

type Env = Record<string, string | undefined>;
const PROBE_MAX_BYTES = 256 * 1024; // the most of a record's journal the duplicate probe reads
const TIMEOUT_MS = 5_000; // per call; a phase makes at most four calls (lookup, PATCH, change probe, POST), plus a note-only PATCH after a refused state
/** Default number formats: a three-letter prefix and seven or more digits. Only these two tables are ever addressed. */
const NUMBER_RE = /^(INC|CHG)\d{7,10}$/;
const TABLE: Record<string, "incident" | "change_request"> = { INC: "incident", CHG: "change_request" };
const SYS_ID_RE = /^[0-9a-f]{32}$/;
const CORRELATION_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const CHANGE_TYPES = new Set(["normal", "standard", "emergency"]);

/** The ServiceNow number this run reports to, from LOKI_WRITEBACK_ISSUE only (never scanned from task text). */
export function serviceNowKeyOf(env: Env = process.env, _origin?: unknown): string | null {
  const v = (env.LOKI_WRITEBACK_ISSUE ?? "").trim();
  return NUMBER_RE.test(v) ? v : null;
}
const tableOf = (key: string): "incident" | "change_request" => TABLE[key.slice(0, 3)]!;

export type ServiceNowAdapter = TicketingAdapter & {
  /** Whether the record's work notes or comments contain this text, read with sysparm_display_value=true (which returns the full journal text,
   *  KB0860915): "found", "absent", or "unknown" when the instance returned no journal field or the body passed the read cap without the text. */
  hasNote(ref: TicketRef, text: string): Promise<AdapterResult<"found" | "absent" | "unknown">>;
  /** One PATCH carrying the note and, when given, the state: a single update so a phase is one write. */
  noteAndState(ref: TicketRef, text: string, state: string | null, internal?: boolean, probe?: () => Promise<"found" | "absent" | "unknown">): Promise<AdapterResult>;
  /** One page of the incident table, read only. total is the instance's X-Total-Count header, null when it sends none. */
  incidentPage(query: string, fields: string, offset: number, size: number): Promise<AdapterResult<{ status: number; rows: unknown[] | null; total: number | null }>>;
  /** The record's page on the instance, without any user name or password the base URL may carry. */
  incidentUrl(sysId: string): string | null;
};

export function serviceNowAdapter(env: Env = process.env, stop?: AbortSignal): ServiceNowAdapter {
  const base = () => (env.LOKI_SERVICENOW_URL ?? "").trim().replace(/\/+$/, "");
  const auth = (): string | null => {
    const t = env.LOKI_SERVICENOW_TOKEN, u = env.LOKI_SERVICENOW_USER, p = env.LOKI_SERVICENOW_PASSWORD;
    if (t) return `Bearer ${t}`;
    return u && p ? `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}` : null;
  };
  const enabled = (): boolean => secureUrl(base()) && auth() !== null; // https, or http only to loopback
  /** maxBytes: read at most this much of the body (the journal probe); a longer body comes back as text with truncated set and json null. */
  const req = async (method: string, path: string, what: string, body?: unknown, maxBytes?: number): Promise<AdapterResult<{ status: number; json: unknown; text?: string; truncated?: boolean; total?: number | null }>> => {
    try {
      const r = await fetch(`${base()}${path}`, {
        method, signal: stop ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), stop]) : AbortSignal.timeout(TIMEOUT_MS), redirect: "error", // stop: a spool drain's deadline // a redirect would carry the body (and on a same-host hop the credentials) elsewhere
        headers: { accept: "application/json", authorization: auth()!, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!r.ok && r.status !== 404) return httpFailure(what, r.status);
      if (maxBytes !== undefined && r.body) {
        const reader = r.body.getReader(), parts: Uint8Array[] = []; let n = 0, truncated = false;
        for (;;) { const c = await reader.read(); if (c.done) break; parts.push(c.value); n += c.value.length; if (n > maxBytes) { truncated = true; await reader.cancel(); break; } }
        const text = Buffer.concat(parts).toString("utf8", 0, Math.min(n, maxBytes));
        if (truncated) return { ok: true, value: { status: r.status, json: null, text, truncated } };
        try { return { ok: true, value: { status: r.status, json: JSON.parse(text), text } }; } catch { return { ok: true, value: { status: r.status, json: null, text } }; }
      }
      let json: unknown = null;
      try { json = await r.json(); } catch { /* no body */ }
      const count = r.headers.get("x-total-count");
      return { ok: true, value: { status: r.status, json, total: count && /^\d+$/.test(count) ? Number(count) : null } };
    } catch (e) { return thrownFailure(what, e); }
  };
  type Row = Record<string, unknown>;
  const rowOf = (j: unknown): Row | null => { const r = (j as { result?: unknown } | null)?.result; return r && typeof r === "object" && !Array.isArray(r) ? (r as Row) : null; };
  /** GET by an exact field value. Not found (404 or an empty result) is a final failure, not a retry. */
  const findOne = async (table: string, field: "number" | "correlation_id", value: string, fields: string, what: string): Promise<AdapterResult<Row | null>> => {
    const q = new URLSearchParams({ sysparm_query: `${field}=${value}`, sysparm_limit: "1", sysparm_fields: fields, sysparm_exclude_reference_link: "true" });
    const r = await req("GET", `/api/now/table/${table}?${q.toString()}`, what);
    if (!r.ok) return r;
    if (r.value.status === 404) return { ok: true, value: null };
    const list = (r.value.json as { result?: unknown } | null)?.result;
    if (!Array.isArray(list)) return { ok: false, reason: `${what} unreadable (HTTP ${r.value.status} without a result list)`, retryable: true }; // a login or hibernation page is not "no record"
    const row = list.length > 0 && typeof list[0] === "object" ? (list[0] as Row) : null;
    return { ok: true, value: row && typeof row["sys_id"] === "string" && SYS_ID_RE.test(row["sys_id"]) ? row : null };
  };
  const lookup = async (ref: TicketRef, what: string): Promise<AdapterResult<Row>> => {
    if (!NUMBER_RE.test(ref.key)) return { ok: false, reason: `${what}: not a ServiceNow number`, retryable: false };
    const r = await findOne(tableOf(ref.key), "number", ref.key, "sys_id,number,short_description,description,state", `${what} lookup`);
    if (!r.ok) return r;
    if (r.value && r.value["number"] !== ref.key) return { ok: false, reason: `${what}: the returned record does not match the ticket number`, retryable: false };
    return r.value ? { ok: true, value: r.value } : { ok: false, reason: `${what}: ${ref.key} not found`, retryable: false };
  };
  /** One PATCH; the record as returned (sys_id and state, sysparm_fields) once the sys_id matches. */
  const patchRow = async (ref: TicketRef, fields: Record<string, string>, what: string, sysId?: string): Promise<AdapterResult<Row> & { status?: number }> => {
    let id = sysId;
    if (id === undefined) { const row = await lookup(ref, what); if (!row.ok) return row; id = row.value["sys_id"] as string; }
    const r = await req("PATCH", `/api/now/table/${tableOf(ref.key)}/${id}?sysparm_fields=sys_id,state`, what, fields);
    if (!r.ok) return r;
    if (r.value.status === 404) return { ok: false, reason: `${what}: ${ref.key} not found`, retryable: false };
    const row = rowOf(r.value.json);
    return row?.["sys_id"] === id ? { ok: true, value: row } : { ok: false, reason: `${what} not confirmed`, retryable: true };
  };
  const patch = async (ref: TicketRef, fields: Record<string, string>, what: string): Promise<AdapterResult> => { const r = await patchRow(ref, fields, what); return r.ok ? { ok: true, value: undefined } : r; };
  /** The note and the phase state in one PATCH, then the state the record reports is compared with the one asked for. The Table API documents
   *  400 for a bad request on PATCH; it does not say whether an instance rejects an unknown state value with 400, stores it, or keeps the old
   *  state, and business rules or data policies may refuse the update with other codes. A definitive 4xx can fall back to the note alone.
   *  With a marker probe, a 5xx requires read-back before retrying either part of a combined update. */
  const noteAndState = async (ref: TicketRef, text: string, state: string | null, internal?: boolean, probe?: () => Promise<"found" | "absent" | "unknown">): Promise<AdapterResult> => {
    const field = noteField(internal);
    if (!state) return patch(ref, { [field]: text }, "ServiceNow note");
    const row = await lookup(ref, "ServiceNow note and state change");
    if (!row.ok) return { ...row, unwritten: true };
    const id = row.value["sys_id"] as string, r = await patchRow(ref, { [field]: text, state }, "ServiceNow note and state change", id);
    if (r.ok) return String(r.value["state"] ?? "") === state ? { ok: true, value: undefined } : { ok: false, reason: `ServiceNow state ${state} not applied (the note was saved; the record reports state ${shown(r.value["state"])})`, retryable: false };
    const st = (r as { status?: number }).status;
    if (st !== undefined && st >= 500) { // the state may be what the instance chokes on: save the note alone, then try the state on its own
      if (probe) {
        const seen = await probe();
        if (seen === "unknown") return { ok: false, reason: `ServiceNow note and state for ${ref.key} unconfirmed after HTTP ${st}`, retryable: true, unsure: true };
        const current = await lookup(ref, "ServiceNow state recovery");
        if (!current.ok) return current;
        if (current.value["sys_id"] !== id) return { ok: false, reason: "ServiceNow state recovery stopped because the ticket identity changed", retryable: false };
        if (seen === "absent") {
          const note = await patchRow(ref, { [field]: text }, "ServiceNow note", id);
          if (!note.ok) return note;
          return String(note.value["state"] ?? "") === state ? { ok: true, value: undefined }
            : { ok: false, reason: `ServiceNow state ${state} held after an unconfirmed update; the note was saved without changing state`, retryable: false };
        }
        return String(current.value["state"] ?? "") === state ? { ok: true, value: undefined }
          : { ok: false, reason: `ServiceNow state ${state} not applied (the note was saved; the record now reports state ${shown(current.value["state"])})`, retryable: false };
      }
      const note = await patchRow(ref, { [field]: text }, "ServiceNow note", id);
      if (!note.ok) return note;
      const s2 = await patchRow(ref, { state }, "ServiceNow state change", id);
      if (!s2.ok) return { ok: false, reason: `ServiceNow state ${state} failed after the note was saved alone (${s2.reason.replace(/^ServiceNow state change /, "")})`, retryable: false };
      return String(s2.value["state"] ?? "") === state ? { ok: true, value: undefined } : { ok: false, reason: `ServiceNow state ${state} not applied (the note was saved; the record reports state ${shown(s2.value["state"])})`, retryable: false };
    }
    if (st === undefined || st < 400 || st === 404 || st === 408 || st === 429) return r;
    const alone = await patchRow(ref, { [field]: text }, "ServiceNow note", id);
    return alone.ok ? { ok: false, reason: `ServiceNow state ${state} refused (HTTP ${st}); the note was saved without it`, retryable: false } : alone;
  };
  const noteField = (internal: boolean | undefined): "work_notes" | "comments" => (internal === false || (internal === undefined && env.LOKI_SERVICENOW_NOTE_FIELD === "comments") ? "comments" : "work_notes");
  return {
    system: "servicenow",
    enabled,
    // The account: LOKI_SERVICENOW_ACCOUNT, else the user (also when set beside a token), else the token's fingerprint. A name survives a token
    // renewal; a fingerprint changes with the token, so updates queued under the old one wait (and say why) until they are cleared or expire.
    instance: () => instanceOf(base(), (env.LOKI_SERVICENOW_ACCOUNT ?? "").trim().toLowerCase() || (env.LOKI_SERVICENOW_USER ?? "").trim().toLowerCase() || secretFingerprint(env.LOKI_SERVICENOW_TOKEN ?? "")),
    owns: (k) => NUMBER_RE.test(k),
    async read(ref): Promise<AdapterResult<Ticket>> {
      const r = await lookup(ref, "ServiceNow read");
      if (!r.ok) return r;
      const s = (k: string): string => (typeof r.value[k] === "string" ? (r.value[k] as string) : "");
      return { ok: true, value: { ref, title: s("short_description"), body: s("description"), state: s("state") || null, url: null } };
    },
    async hasNote(ref, text) {
      if (!NUMBER_RE.test(ref.key)) return { ok: false, reason: "ServiceNow note probe: not a ServiceNow number", retryable: false };
      const q = new URLSearchParams({ sysparm_query: `number=${ref.key}`, sysparm_limit: "1", sysparm_fields: "sys_id,work_notes,comments", sysparm_display_value: "true" });
      // The documentation available here does not establish a contains filter on journal fields, so the record is fetched and searched, reading at most
      // PROBE_MAX_BYTES: past that, the text read so far is searched as is (a marker beyond it is missed, and the note may then be posted twice).
      const r = await req("GET", `/api/now/table/${tableOf(ref.key)}?${q.toString()}`, "ServiceNow note probe", undefined, PROBE_MAX_BYTES);
      if (!r.ok) return r;
      if (r.value.truncated) return { ok: true, value: (r.value.text ?? "").includes(text) ? "found" : "unknown" };
      const list = (r.value.json as { result?: unknown } | null)?.result;
      if (!Array.isArray(list)) return { ok: false, reason: "ServiceNow note probe unreadable", retryable: true };
      const row = (list[0] ?? {}) as Row;
      if (typeof row["work_notes"] !== "string" && typeof row["comments"] !== "string") return { ok: true, value: list.length === 0 ? "absent" : "unknown" }; // no journal returned: cannot tell
      return { ok: true, value: [row["work_notes"], row["comments"]].some((v) => typeof v === "string" && v.includes(text)) ? "found" : "absent" };
    },
    comment: (ref, text, o) => patch(ref, { [noteField(o?.internal)]: text }, "ServiceNow note"),
    async setStatus(ref, state) {
      const r = await patchRow(ref, { state }, "ServiceNow state change");
      if (!r.ok) return r;
      return String(r.value["state"] ?? "") === state ? { ok: true, value: undefined } : { ok: false, reason: `ServiceNow state ${state} not applied (the record reports state ${shown(r.value["state"])})`, retryable: false };
    },
    noteAndState,
    async incidentPage(query, fields, offset, size) {
      const q = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(size), sysparm_offset: String(offset), sysparm_exclude_reference_link: "true" });
      const r = await req("GET", `/api/now/table/incident?${q.toString()}`, "ServiceNow incident list");
      if (!r.ok) return r;
      const list = (r.value.json as { result?: unknown } | null)?.result;
      return { ok: true, value: { status: r.value.status, rows: r.value.status === 200 && Array.isArray(list) ? list : null, total: r.value.total ?? null } };
    },
    incidentUrl(sysId) {
      try { const u = new URL(base()); return `${u.origin}${u.pathname.replace(/\/+$/, "")}/nav_to.do?uri=${encodeURIComponent(`/incident.do?sys_id=${sysId}`)}`; } catch { return null; }
    },
    async createChangeRecord(input: ChangeRecordInput): Promise<AdapterResult<{ key: string; id: string }>> {
      if (!CORRELATION_RE.test(input.correlationId)) return { ok: false, reason: "ServiceNow change: bad correlation id", retryable: false };
      const pick = (row: Row): AdapterResult<{ key: string; id: string }> => typeof row["number"] === "string" ? { ok: true, value: { key: row["number"] as string, id: row["sys_id"] as string } } : { ok: false, reason: "ServiceNow change not confirmed", retryable: true };
      const had = await findOne("change_request", "correlation_id", input.correlationId, "sys_id,number", "ServiceNow change lookup"); // a replay adopts the record a lost response created
      if (!had.ok) return had;
      if (had.value) return pick(had.value);
      const type = (env.LOKI_SERVICENOW_CHANGE_TYPE ?? "normal").trim();
      const body = {
        short_description: input.title.slice(0, 160),
        description: [input.description, input.request ? `Request: ${input.request.key}` : ""].filter(Boolean).join("\n").slice(0, 4000),
        type: CHANGE_TYPES.has(type) ? type : "normal",
        correlation_id: input.correlationId,
        correlation_display: "Loki Mode",
      };
      const r = await req("POST", "/api/now/table/change_request?sysparm_fields=sys_id,number", "ServiceNow change create", body);
      if (!r.ok) return r;
      if (r.value.status === 404) return { ok: false, reason: "ServiceNow change create failed (HTTP 404)", retryable: false }; // no such table or no access: final for this run; the dead entry is re-armed and tried once by each later run for the same pull request
      const row = rowOf(r.value.json);
      return r.value.status === 201 && row && typeof row["sys_id"] === "string" && SYS_ID_RE.test(row["sys_id"]) ? pick(row) : { ok: false, reason: "ServiceNow change not confirmed", retryable: true };
    },
  };
}

/** key: a stable spool key (no per-process nonce). durable: always goes through the spool and its lock, even with LOKI_OUTBOX unset. */
type Step = { kind: OutboxKind; target: "servicenow"; instance: string | null; key?: string; durable?: boolean; payload: Record<string, string>; now: () => Promise<AdapterResult<unknown>> };
/** The ServiceNow calls for one writeBack phase: the note (plus the phase's state, in the same PATCH), and on a finished run with a pull request, when
 *  LOKI_SERVICENOW_CHANGE=1, one change_request keyed on the pull request so every replay and every later run finds the same record. */
export function serviceNowWriteback(key: string, i: { phase?: string; verdict: string; prUrl: string | null }, text: string, env: Env = process.env): Step[] {
  const a = serviceNowAdapter(env), ref: TicketRef = { system: "servicenow", key };
  const P = (i.phase ?? "done").toUpperCase(), state = P === "STARTED" || P === "BLOCKED" || (P === "DONE" && provenVerdict(i.verdict)) ? (env[`LOKI_SERVICENOW_${P}_STATE`] ?? "").trim() : "";
  const internal = env.LOKI_SERVICENOW_NOTE_FIELD !== "comments";
  const steps: Step[] = [{ kind: "ticket.note_status", target: "servicenow", instance: a.instance(), payload: { ref: key, text, status: state, internal: internal ? "1" : "0" }, now: () => a.noteAndState(ref, text, state || null, internal) }];
  if (env.LOKI_SERVICENOW_CHANGE === "1" && P === "DONE" && i.prUrl) {
    const correlationId = `loki-${createHash("sha256").update(i.prUrl).digest("hex").slice(0, 32)}`, title = `Loki Mode change (${i.verdict}): ${i.prUrl}`;
    // One spool key per change record across every process (no nonce), so one lock covers the probe and the create: the probe is check-then-act.
    steps.push({ kind: "ticket.change", target: "servicenow", instance: a.instance(), key: idempotencyKey("ticket.change", `servicenow:${a.instance() ?? ""}`, correlationId), durable: true, payload: { ref: key, correlation_id: correlationId, title, text }, now: () => a.createChangeRecord!({ correlationId, title, description: text, request: ref }) });
  }
  return steps;
}
