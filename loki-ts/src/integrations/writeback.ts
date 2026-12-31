// B6: opt-in Jira / Linear write-back. One shared call serves every intake origin and phase (started, blocked, done, failed, stopped): a comment with the outcome,
// plus an optional status move on started, blocked or a proven done (LOKI_JIRA_{STARTED,BLOCKED,DONE}_TRANSITION ids, LOKI_LINEAR_{STARTED,BLOCKED,DONE}_STATE state ids).
// Off unless the env config is complete (no network call otherwise). Failures warn on stderr and never change a verdict or exit code. Tokens are never logged.
// A3: this file is the Jira and Linear adapter (adapter.ts TicketingAdapter) and the one ticketing dispatch the core calls. With LOKI_OUTBOX unset and no
// ServiceNow settings, writeBack makes exactly the calls it made before, in the same order, with the same warnings. LOKI_OUTBOX=1 routes each call through
// the durable spool (util/outbox.ts): one attempt now, the rest retried with backoff by the next writeBack in any later process. ServiceNow (servicenow.ts)
// joins only for a ServiceNow number in LOKI_WRITEBACK_ISSUE; a ServiceNow number never reaches Jira or Linear and a Jira key never reaches ServiceNow.
import { randomUUID } from "node:crypto";
import { type AdapterResult, type TicketRef, type TicketingAdapter, httpFailure, instanceOf, secretFingerprint, secureUrl, shown, thrownFailure, provenVerdict } from "./adapter.ts";
import { serviceNowAdapter, serviceNowKeyOf, serviceNowWriteback } from "./servicenow.ts";
import { type DeliverFor, type OutboxKind, type SpoolEntry, drain, enqueue, idempotencyKey, listSpool, outboxOn, spoolDir } from "../util/outbox.ts";

export type WritebackPhase = "started" | "blocked" | "done" | "failed" | "stopped";
export interface WritebackInput {
  verdict: string;
  prUrl: string | null;
  receiptSha256: string | null;
  task: string;
  phase?: WritebackPhase;
  reason?: string;
  origin?: { kind: "jira" | "linear" | "github"; ref: string };
  /** The Hub page where what waits for a person is answered; writeBack finds it. */
  needsUrl?: string | null;
}
type Env = Record<string, string | undefined>;
const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/;
const TIMEOUT_MS = 10_000;
const BODY_MS = 2_000; // a Linear response body read

/** Issue key: the origin ref, then LOKI_WRITEBACK_ISSUE, else (legacy opt-in only, see writeBack) the first KEY-123 reference in the brief. */
export function issueKeyOf(task: string, env: Env = process.env, origin?: WritebackInput["origin"], useTask = true): string | null {
  return (origin?.ref ?? "").match(KEY_RE)?.[0] ?? (env.LOKI_WRITEBACK_ISSUE ?? "").match(KEY_RE)?.[0] ?? (useTask ? task.match(KEY_RE)?.[0] ?? null : null);
}
/** True for an update a person has something to do about: a question, a failure, a label below VERIFIED, or a pull request to review. */
const needsPerson = (i: WritebackInput): boolean => i.phase === "blocked" || i.phase === "failed" || ((i.phase ?? "done") === "done" && (!!i.prUrl || !provenVerdict(i.verdict)));
export function commentText(i: WritebackInput): string {
  const said = outcomeText(i);
  return i.needsUrl && needsPerson(i) ? `${said}\nEverything waiting for you: ${i.needsUrl}` : said;
}
function outcomeText(i: WritebackInput): string {
  const phase = i.phase ?? "done";
  const reason = i.reason ? `Reason: ${i.reason}` : null;
  if (phase === "started") return "Loki started work on this issue.";
  if (phase === "stopped" && i.reason === "paused at a usage limit") return ["Loki paused work on this issue at a usage limit. The run can be resumed.", i.prUrl ? `PR: ${i.prUrl}` : null].filter(Boolean).join("\n"); // a pause is not an end
  if (phase === "stopped") return ["Loki stopped work on this issue before it finished.", reason, i.prUrl ? `PR: ${i.prUrl}` : null].filter(Boolean).join("\n");
  if (phase === "blocked") return ["Loki is blocked and needs input.", reason].filter(Boolean).join("\n");
  if (phase === "failed") return [i.prUrl ? `Loki run failed; its committed work is in draft PR ${i.prUrl}.` : "Loki run failed without a PR.", reason].filter(Boolean).join("\n"); // FAILED-PR: a failed run with committed work opens a draft PR
  return [`Loki outcome: ${i.verdict}`, `PR: ${i.prUrl ?? "none"}`, `Receipt sha256: ${i.receiptSha256 ?? "unavailable"}`].join("\n");
}

/** One HTTP call; the reason text is the warning writeBack has always printed after "writeback: ". strict (LOKI_OUTBOX=1): https or loopback only,
 *  and a redirect is an error. Without it the call is exactly the pre-A3 one (redirects followed, http accepted), since existing users may rely on it. */
async function call(url: string, init: RequestInit, what: string, strict = false, stop?: AbortSignal): Promise<AdapterResult<Response>> {
  if (strict && !secureUrl(url)) return { ok: false, reason: `${what} refused: the URL must be https (http only to a loopback host)`, retryable: false };
  try {
    const r = await fetch(url, { ...init, signal: stop ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), stop]) : AbortSignal.timeout(TIMEOUT_MS), ...(strict ? { redirect: "error" as const } : {}) }); // stop: a spool drain's deadline (absent on the single-attempt path)
    return r.ok ? { ok: true, value: r } : httpFailure(what, r.status);
  } catch (e) {
    return thrownFailure(what, e);
  }
}
const done = <T>(r: AdapterResult<T>): AdapterResult => (r.ok ? { ok: true, value: undefined } : r);

/** Jira Cloud REST v3 (issue comment, issue transition). Settings: LOKI_JIRA_URL|JIRA_BASE_URL, LOKI_JIRA_TOKEN|JIRA_API_TOKEN, LOKI_JIRA_EMAIL|JIRA_EMAIL. */
export function jiraAdapter(env: Env = process.env, stop?: AbortSignal): TicketingAdapter {
  const cfg = () => ({ base: env.LOKI_JIRA_URL ?? env.JIRA_BASE_URL, token: env.LOKI_JIRA_TOKEN ?? env.JIRA_API_TOKEN, email: env.LOKI_JIRA_EMAIL ?? env.JIRA_EMAIL });
  const issueUrl = (key: string) => `${cfg().base!.replace(/\/+$/, "")}/rest/api/3/issue/${encodeURIComponent(key)}`;
  const headers = () => { const c = cfg(); return { "content-type": "application/json", accept: "application/json", authorization: `Basic ${Buffer.from(`${c.email}:${c.token}`).toString("base64")}` }; };
  return {
    system: "jira",
    enabled: () => { const c = cfg(); return !!(c.base && c.token && c.email); },
    instance: () => instanceOf(cfg().base, (cfg().email ?? "").trim().toLowerCase()),
    owns: (k) => new RegExp(`^${KEY_RE.source.replace(/\\b/g, "")}$`).test(k),
    async read(ref) {
      try {
        const t = await (await import("../features/tracker_intake.ts")).fetchTrackerIssue({ source: "jira", key: ref.key }, fetch, env as NodeJS.ProcessEnv);
        return { ok: true, value: { ref, title: t.title, body: t.body, state: null, url: t.url || null } };
      } catch (e) { return thrownFailure("Jira read", e); }
    },
    async comment(ref, text) {
      const body = { body: { type: "doc", version: 1, content: text.split("\n").map((l) => ({ type: "paragraph", content: [{ type: "text", text: l }] })) } };
      return done(await call(`${issueUrl(ref.key)}/comment`, { method: "POST", headers: headers(), body: JSON.stringify(body) }, "Jira comment", outboxOn(env as NodeJS.ProcessEnv), stop));
    },
    async setStatus(ref, id) {
      return done(await call(`${issueUrl(ref.key)}/transitions`, { method: "POST", headers: headers(), body: JSON.stringify({ transition: { id } }) }, "Jira transition", outboxOn(env as NodeJS.ProcessEnv), stop));
    },
  };
}

/** Linear GraphQL (commentCreate, issueUpdate stateId). Settings: LOKI_LINEAR_TOKEN|LINEAR_API_KEY, optional LOKI_LINEAR_URL. A 200 counts only when the
 *  mutation's own success field is true (GraphQL reports errors with a 200), with or without the spool; the body read is bounded at BODY_MS. */
export function linearAdapter(env: Env = process.env, stop?: AbortSignal): TicketingAdapter {
  const token = () => env.LOKI_LINEAR_TOKEN ?? env.LINEAR_API_KEY;
  const gql = async (query: string, variables: Record<string, string>, field: string, what: string): Promise<AdapterResult> => {
    const r = await call(env.LOKI_LINEAR_URL ?? "https://api.linear.app/graphql", { method: "POST", headers: { "content-type": "application/json", authorization: token()! }, body: JSON.stringify({ query, variables }) }, what, outboxOn(env as NodeJS.ProcessEnv), stop);
    if (!r.ok) return r;
    let success: unknown = null, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const body = await Promise.race([r.value.json(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("body timeout")), BODY_MS); })]);
      success = (body as { data?: Record<string, { success?: unknown } | null> }).data?.[field]?.success;
    } catch { try { await r.value.body?.cancel(); } catch { /* already closed */ } return { ok: false, reason: `${what} response unreadable`, retryable: true }; } finally { clearTimeout(timer); }
    return success === true ? { ok: true, value: undefined } : { ok: false, reason: `${what} not confirmed`, retryable: false };
  };
  return {
    system: "linear",
    enabled: () => !!token(),
    instance: () => instanceOf(env.LOKI_LINEAR_URL ?? "https://api.linear.app/graphql", (env.LOKI_LINEAR_ACCOUNT ?? "").trim().toLowerCase() || secretFingerprint(token() ?? "")), // LOKI_LINEAR_ACCOUNT survives a token renewal; else the token's fingerprint names the workspace
    owns: (k) => new RegExp(`^${KEY_RE.source.replace(/\\b/g, "")}$`).test(k),
    async read(ref) {
      try {
        const t = await (await import("../features/tracker_intake.ts")).fetchTrackerIssue({ source: "linear", key: ref.key }, fetch, env as NodeJS.ProcessEnv);
        return { ok: true, value: { ref, title: t.title, body: t.body, state: null, url: t.url || null } };
      } catch (e) { return thrownFailure("Linear read", e); }
    },
    comment(ref, text) {
      // The inbound comment parser skips Loki's own messages, including lifecycle writebacks.
      const body = text.startsWith("<!-- loki-") ? text : `<!-- loki-writeback -->\n${text}`;
      return gql("mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body }) { success } }", { issueId: ref.key, body }, "commentCreate", "Linear comment");
    },
    setStatus: (ref, sid) => gql("mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }", { id: ref.key, stateId: sid }, "issueUpdate", "Linear state change"),
  };
}

const warnedOther = new Set<string>();
/** The adapter for a spooled entry, or null when its target is not configured in this process or points at another instance or account (the entry
 *  waits, and that is said once per entry per process). */
export function ticketDeliverer(env: Env = process.env): DeliverFor {
  return (entry) => {
    const t = entry.target, found: TicketingAdapter | null = t === "jira" ? jiraAdapter(env) : t === "linear" ? linearAdapter(env) : t === "servicenow" ? serviceNowAdapter(env) : null;
    if (!found || !found.enabled()) return null;
    const now = found.instance();
    if (!entry.instance || now !== entry.instance) {
      if (!warnedOther.has(entry.key)) {
        warnedOther.add(entry.key);
        const cut = (x: string): [string, string] => { const i = x.lastIndexOf("#"); return i < 0 ? [x, ""] : [x.slice(0, i), x.slice(i + 1)]; };
        const [wasAt, wasWho] = cut(entry.instance ?? ""), [nowAt] = cut(now ?? ""), name = t === "linear" ? "LOKI_LINEAR_ACCOUNT" : t === "servicenow" ? "LOKI_SERVICENOW_ACCOUNT" : null;
        process.stderr.write(wasAt === nowAt && wasWho.startsWith("h:") && name
          ? `writeback: a spooled ${entry.kind} for ${entry.payload["ref"] ?? "?"} is not delivered: the credential changed since this was queued; set ${name} to keep queued updates across a token renewal, or clear them with loki outbox clear\n`
          : `writeback: a spooled ${entry.kind} for ${entry.payload["ref"] ?? "?"} was made for another ${t} instance or account; not delivered with the current settings\n`);
      }
      return null;
    }
    return async (e: SpoolEntry, ctx: { replay: boolean; unsent?: boolean; signal?: AbortSignal }): Promise<AdapterResult<Record<string, string> | undefined>> => {
      const a: TicketingAdapter = !ctx.signal ? found : t === "jira" ? jiraAdapter(env, ctx.signal) : t === "linear" ? linearAdapter(env, ctx.signal) : serviceNowAdapter(env, ctx.signal); // every request honours the drain deadline
      const ref: TicketRef = { system: a.system, key: e.payload["ref"] ?? "" };
      if (!a.owns(ref.key)) return { ok: false, reason: `${a.system}: not a ${a.system} key`, retryable: false };
      if (e.kind === "ticket.comment") return a.comment(ref, e.payload["text"] ?? "", { internal: e.payload["internal"] === "1" });
      if (e.kind === "ticket.status" && a.setStatus) return a.setStatus(ref, e.payload["status"] ?? "");
      if (e.kind === "ticket.note_status" && a.system === "servicenow") { // the marker line lets a replay find a note that landed before a crash
        const s = serviceNowAdapter(env, ctx.signal), marker = `[loki-delivery ${e.key.slice(0, 16)}]`, internal = e.payload["internal"] !== "0";
        if (env.LOKI_SERVICENOW_DELIVERY_MARKER === "0") return s.noteAndState(ref, e.payload["text"] ?? "", e.payload["status"] || null, internal); // no marker: no probe and no read-back, at least once
        const retry = ctx.replay || (e.attempts > 0 && !ctx.unsent), want = e.payload["status"] || null;
        let probeFailed: string | null = null; // a duplicate check that failed for good: the note is posted anyway, and that is said once the post is known
        if (retry) {
          const seen = await s.hasNote(ref, marker);
          if (!seen.ok && seen.retryable) return seen; // cannot tell yet: retry later rather than risk a second note
          if (!seen.ok) probeFailed = seen.reason.replace(/^ServiceNow note probe /, "");
          else if (seen.value === "unknown") return { ok: false, reason: `ServiceNow note for ${ref.key} is unconfirmed; the journal did not establish whether it landed`, retryable: true, unsure: true };
          else if (seen.value === "found") { // the note landed earlier; the state it carried must still be checked, or a refused state would vanish
            if (want) {
              const rec = await s.read!(ref); // the raw state (the probe reads display values)
              if (!rec.ok) return rec;
              if (rec.value.state !== want) return { ok: false, reason: `ServiceNow state ${want} not applied (the note was saved earlier; the record reports state ${shown(rec.value.state)})`, retryable: false };
            }
            return { ok: true, value: { probe: "found" } };
          }
        }
        // A later attempt after a possible write only retries the note; one whose earlier attempts wrote nothing is still the first delivery.
        const sent = await s.noteAndState(ref, `${e.payload["text"] ?? ""}\n${marker}`, retry ? null : want, internal, async () => { const p = await s.hasNote(ref, marker); return p.ok ? p.value : "unknown"; });
        if (probeFailed !== null) process.stderr.write(sent.ok
          ? `writeback: ServiceNow duplicate check for ${ref.key} ${probeFailed}; posted the note anyway (at least once beats never; it may appear twice)\n`
          : `writeback: ServiceNow duplicate check for ${ref.key} ${probeFailed}, and posting the note failed too (${sent.reason})\n`);
        if (!sent.ok) return sent;
        if (retry && want) {
          const current = await s.read!(ref);
          if (!current.ok) return current;
          if (current.value.state !== want) return { ok: false, reason: `ServiceNow state ${want} held after an unconfirmed earlier update (the note was sent; the record reports state ${shown(current.value.state)})`, retryable: false };
        }
        // The PATCH response carries sys_id and state only, so a 200 that dropped the note would pass: read the marker back. A failed read is not
        // proof either way and the PATCH was accepted, so the entry stands as delivered.
        // At most one re-send: absent after the first send retries once; absent after that, or "unknown" (the instance returns no journal text) at
        // any point, stops with the note sent but unconfirmed, so an instance that hides journal fields never gets eight copies.
        const back = await s.hasNote(ref, marker);
        if (!back.ok || back.value === "found") return sent;
        if (back.value === "absent" && e.attempts === 0) return { ok: false, reason: `ServiceNow note for ${ref.key} not confirmed (the record does not show it)`, retryable: true };
        process.stderr.write(`writeback: ServiceNow note for ${ref.key} sent ${e.attempts === 0 ? "once" : "twice at most"} and not confirmed by read-back (${back.value === "unknown" ? "the instance returns no journal text to check" : "the record does not show it"})\n`);
        return { ok: true, value: { confirm: "sent, not confirmed by read-back" } };
      }
      if (e.kind === "ticket.change" && a.createChangeRecord) {
        const r = await a.createChangeRecord({ correlationId: e.payload["correlation_id"] ?? "", title: e.payload["title"] ?? "", description: e.payload["text"] ?? "", request: ref.key ? ref : undefined });
        return r.ok ? { ok: true, value: { key: r.value.key, id: r.value.id } } : r;
      }
      return { ok: false, reason: `${a.system}: cannot deliver ${e.kind}`, retryable: false };
    };
  };
}

/** A per-process nonce in each spool key: within a process the same call is one entry; a later run posts its own (as before the spool). */
const NONCE = randomUUID();
type Step = { kind: OutboxKind; target: TicketRef["system"]; instance: string | null; key?: string; durable?: boolean; payload: Record<string, string>; now: () => Promise<AdapterResult<unknown>> };
/** Run the steps in order. Without the spool: each once, warning on failure (the pre-A3 behaviour). With it: enqueue all, then drain them (and any older due
 *  entries whose adapter is configured), bounded so a stage time limit is never at risk; what is left is retried by a later writeBack. */
async function perform(steps: Step[], env: Env): Promise<void> {
  const spool = outboxOn(env as NodeJS.ProcessEnv);
  if (!spool && !steps.some((s) => s.durable)) {
    for (const s of steps) { const r = await s.now(); if (!r.ok) process.stderr.write(`writeback: ${r.reason}\n`); }
    return;
  }
  // A durable step (the ServiceNow change record) always takes the spool's lock, so two processes never both create it; with LOKI_OUTBOX unset the
  // other steps keep their single attempt, in order.
  const dir = spoolDir(env as NodeJS.ProcessEnv), keys: string[] = [];
  for (const s of steps) {
    if (!spool && !s.durable) { const r = await s.now(); if (!r.ok) process.stderr.write(`writeback: ${r.reason}\n`); continue; }
    const key = s.key ?? idempotencyKey(s.kind, `${s.target}:${s.payload["ref"] ?? ""}`, `${NONCE}\0${JSON.stringify(s.payload)}`);
    if (s.instance && enqueue(dir, { kind: s.kind, target: s.target, instance: s.instance, key, payload: s.payload, ...(s.durable ? { rearm: true } : {}) })) keys.push(key);
    else { const r = await s.now(); if (!r.ok) process.stderr.write(`writeback: ${r.reason}\n`); } // spool not writable: the one attempt, as before
  }
  const r = await drain(dir, ticketDeliverer(env), { deadlineMs: 20_000, max: 20, first: keys, ...(spool ? {} : { only: keys }) });
  for (const [target, h] of Object.entries(r.held)) process.stderr.write(`writeback: ${target} refused the credentials (HTTP ${h.status}); holding back ${h.count} entries for it until the next call (spool ${dir})\n`);
  const mine = new Set(keys); // name each of this call's steps that did not go out, as the single attempt always did; a deferred one is never silent
  for (const e of listSpool(dir)) {
    if (!mine.has(e.key) || e.state === "done" || r.held[e.target]) continue; // a held target was named once above
    if (e.last_error) process.stderr.write(`writeback: ${e.last_error}; ${e.state === "dead" ? "given up" : `queued for retry (spool ${dir})`}\n`);
    else process.stderr.write(`writeback: ${e.kind} for ${e.payload["ref"] ?? "?"} deferred (behind an earlier step on it, busy, or out of time); queued (spool ${dir})\n`);
  }
}

/** Never throws. No-op (no network) unless Jira or Linear config is complete and an issue key is found. Intake credentials (JIRA_*, LINEAR_API_KEY) also enable it, but only for an explicit origin/LOKI_WRITEBACK_ISSUE key. */
export async function writeBack(i: WritebackInput, env: Env = process.env): Promise<void> {
  /** The comment, with the Hub page to answer on when it needs a person; the Hub is looked for only once a ticket is about to be written to. */
  const comment = async (): Promise<string> => commentText({ ...i, needsUrl: i.needsUrl ?? await (await import("../../../packages/control-plane/src/shipper/discover.ts")).needsYouLink(env as NodeJS.ProcessEnv).catch(() => null) });
  try {
    const sn = serviceNowKeyOf(env, i.origin), snOn = sn !== null && serviceNowAdapter(env).enabled();
    if (sn !== null && !snOn && env.LOKI_SERVICENOW_URL && !secureUrl(env.LOKI_SERVICENOW_URL)) process.stderr.write("writeback: ServiceNow skipped: LOKI_SERVICENOW_URL must be https (http only to a loopback host)\n");
    const jira = jiraAdapter(env), linear = linearAdapter(env);
    const jiraOn = jira.enabled(), linearOn = linear.enabled();
    const steps: Step[] = [];
    if (!snOn && (jiraOn || linearOn)) { // with ServiceNow unconfigured this branch is the pre-A3 code path, unchanged
      const legacy = !!(env.LOKI_JIRA_URL && env.LOKI_JIRA_TOKEN && env.LOKI_JIRA_EMAIL) || !!env.LOKI_LINEAR_TOKEN;
      const key = issueKeyOf(i.task, env, i.origin, legacy);
      if (key) {
        const envKind = env.LOKI_WRITEBACK_KIND, kind = i.origin?.kind ?? (envKind === "jira" || envKind === "linear" ? envKind : undefined); // LOKI_WRITEBACK_KIND carries the intake source when no origin is passed
        const text = await comment();
        const P = (i.phase ?? "done").toUpperCase(), moves = P === "STARTED" || P === "BLOCKED" || (P === "DONE" && provenVerdict(i.verdict)); // lifecycle states that move the ticket
        for (const [a, on, kindSkip, statusVar] of [[jira, jiraOn, "linear", `LOKI_JIRA_${P}_TRANSITION`], [linear, linearOn, "jira", `LOKI_LINEAR_${P}_STATE`]] as const) {
          if (!on || kind === kindSkip || kind === "github") continue;
          const ref: TicketRef = { system: a.system, key };
          steps.push({ kind: "ticket.comment", target: a.system, instance: a.instance(), payload: { ref: key, text }, now: () => a.comment(ref, text) });
          const sid = moves ? env[statusVar] : undefined;
          if (sid) steps.push({ kind: "ticket.status", target: a.system, instance: a.instance(), payload: { ref: key, status: sid }, now: () => a.setStatus!(ref, sid) });
        }
      }
    }
    if (snOn && sn !== null) {
      steps.push(...serviceNowWriteback(sn, i, await comment(), env));
      const ek = env.LOKI_WRITEBACK_KIND, other = i.origin?.kind === "jira" || i.origin?.kind === "linear" ? i.origin : ek === "jira" || ek === "linear" ? { kind: ek, ref: env.LOKI_WRITEBACK_ISSUE ?? "" } : null;
      const otherOn = other?.kind === "jira" ? jiraOn : other?.kind === "linear" ? linearOn : false;
      if (other && otherOn) process.stderr.write(`writeback: update went to ServiceNow ${sn} (LOKI_WRITEBACK_ISSUE); ${other.kind === "jira" ? "Jira" : "Linear"} ${other.ref.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 40)} not updated: a run reports to one system, and ServiceNow is configured for this one\n`);
    }
    if (steps.length || outboxOn(env as NodeJS.ProcessEnv)) await perform(steps, env); // with LOKI_OUTBOX=1 every call drains (the run-start "started" call included)
  } catch {
    process.stderr.write("writeback: skipped (unexpected error)\n");
  }
}
