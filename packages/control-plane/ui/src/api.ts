// The only file that talks to the control service. Shapes mirror packages/control-plane/src/server/runs.ts (parseRun, listRuns, runDetail).
import type { GoalRow } from "./lib/model";

export type Verdict = "VERIFIED" | "NOT_PROVEN" | "FAILED" | "SPEC_CONFLICT" | string;

/** A run sealed VERIFIED that reads lower under today's rule: the server's three texts (server integrity.ts readResult). */
export interface Lowered { sentence: string; why: string; todo: string }
export interface RunRow {
  source_id: string;
  run_id: string;
  origin_repo: string | null;
  issue_ref: string | null;
  folder?: string; // set by lib/data.ts: the folder the run was made in, when it names no repository and this machine knows the folder
  change_id?: string; // the piece of work this run belongs to (#work/<change_id>); absent on an older server
  runner?: { id: string; name: string | null; where: string | null; pool: string | null; version: string | null } | null; // RELEASE C: as run.started recorded it; null on an older Loki's run
  actor?: string | null; started_by?: string | null; // RELEASE C: the person (LOKI_ACTOR or git user.name) and hub:<who>, queue:<item> or cli
  title?: string | null; // intake task title (or issue title); null until intake completes
  title_full?: string; // E1: the uncut title when `title` was cut at a word with "..." (the work page heading shows it)
  task_source: string | null;
  provider: string | null;
  model: string | null;
  started_at: string | null;
  ended_at: string | null;
  verdict: Verdict | null; // null while the run is still in progress
  pr_url: string | null;
  pr_draft: boolean | null;
  pr_state?: PrStateEntry | null; // what GitHub said about pr_url when the Hub last read it; null: not read yet
  cost_usd: number | null; // null when any session was unpriced: show "not measured", never 0
  partial_usd: number | null;
  measured_sessions: number;
  total_sessions: number;
  token_sessions?: number | null; // cost events that carried usage; fewer than total_sessions means partial
  input_tokens: number | null;
  output_tokens: number | null;
  wall_s: number | null;
  last_seq: number;
  last_event_at: string | null;
  tampered: boolean;
  conflict: boolean;
  // EL-FC08b: integrity verified at ingest. Optional so older captures still type-check; absent attested reads as the raw verdict.
  attested?: boolean;
  sig_checked?: boolean;
  integrity_reasons?: string[];
  effective_verdict?: string | null;
  lowered?: Lowered | null;
  /** #760 F2: the display label of a finished run (TESTED for a NOT PROVEN receipt that only needs a person to check a few items) and its one-clause reason. Display only. */
  display_label?: string | null;
  display_reason?: string | null;
  // Live view: status is "running" until run.completed arrives. Optional so older captures still type-check.
  status?: "running" | "completed";
  elapsed_s?: number | null;
  current_stage?: string | null;
  files_touched?: string[];
  /** Receipt base..head numstat (server-side git); null when unmeasurable or the run is still running. */
  diff_stat?: { base: string; head: string; files: { path: string; added: number | null; removed: number | null }[]; added: number; removed: number } | null;
}

/** GET /v1/runs: total is the filtered count, next_cursor an opaque offset. */
export interface RunsResponse { runs: RunRow[]; total: number; next_cursor: string | null }

/** status is the stage event suffix: "started" while open, else "completed" / "failed" / ... */
export interface TimelineStage { stage: string; started_at: string | null; ended_at: string | null; status: string; reason?: string | null }

/** GET /v1/runs/:source/:run: the summary row, flat, plus the folded detail. */
export interface RunDetailResponse extends RunRow, Omit<RunStatement, "model"> {
  stages: TimelineStage[];
  stages_completed: string[];
  receipt: { sha256: string | null; signed: boolean; verdict: string | null; path: string | null; /** whose key sealed it, in one sentence; absent when no sentence is true of it */ signer_say?: string; /** what ran before the label (the review among it) and what proved the change; null when this Hub does not hold the receipt, proved_by null when the result does not read proven */ verified_by?: { ran: string[]; proved_by: string | null } | null } | null;
  not_proven: string[];
  blocked_question?: string | null; // set when the run is BLOCKED on a question
}

export interface RunFilters { verdict?: string; repo?: string; since?: string }

export const base = (): string => (globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? "";

const TOKEN_KEY = "loki-control-token";

/** The sign-in of this browser: kept in localStorage, so every tab and window of the browser (and a restart of it) holds the same one. A `#token=` fragment (the token field of the
 *  sign-in page) is taken once and stripped from the address bar. It is kept when this browser holds no sign-in; else it takes the place of the kept one only
 *  when the Hub no longer takes that one (401), so a link from outside does not replace a live sign-in. A tab that still holds a token in sessionStorage from an older Hub keeps working with it until
 *  moveToken has swapped it for a sign-in of this browser. */
export function authToken(): string | null {
  try {
    const kept = (): string | null => localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY);
    const m = /[#&]token=([^&]+)/.exec(globalThis.location?.hash ?? "");
    if (m?.[1]) {
      globalThis.history?.replaceState(null, "", globalThis.location.pathname + globalThis.location.search);
      const offered = decodeURIComponent(m[1]), old = kept();
      if (!old) localStorage.setItem(TOKEN_KEY, offered);
      else if (old !== offered) void whoamiWith(old).then((status) => { if (status === 401 && kept() === old) { keepToken(offered); globalThis.location.reload(); } });
    }
    return kept();
  } catch {
    return null;
  }
}
/** Keep a sign-in for this browser (every tab reads it). */
export function keepToken(token: string): void {
  try {
    if ((localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY)) !== token) forgetRetries();
    localStorage.setItem(TOKEN_KEY, token);
    sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage blocked: this tab cannot keep a sign-in */ }
}
/** Another tab of this browser signed in or out: this one follows, so all of them show the same. */
export function followSignIn(): () => void {
  const on = (e: StorageEvent): void => { if (e.key === TOKEN_KEY && e.oldValue !== e.newValue) globalThis.location.reload(); };
  globalThis.addEventListener("storage", on);
  return () => globalThis.removeEventListener("storage", on);
}
/** Forget the sign-in of this browser. */
export function dropToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    for (const k of Object.keys(localStorage)) if (k.startsWith("loki.kept.")) localStorage.removeItem(k); // the lists this browser kept (lib/data.ts) go with the sign-in
  } catch { /* storage blocked */ }
  forgetRetries();
  forgetAnswers();
}
/** A tab that holds a token in sessionStorage (opened by an older link) trades it, once, for a sign-in of this browser: POST /v1/sessions, kept in localStorage, sessionStorage cleared.
 *  Any failure leaves the old token in place, so the tab keeps working. */
let moving = false;
export async function moveToken(): Promise<void> {
  let old: string | null = null;
  try { old = sessionStorage.getItem(TOKEN_KEY); } catch { return; }
  if (!old || moving) return;
  try { if (localStorage.getItem(TOKEN_KEY)) { sessionStorage.removeItem(TOKEN_KEY); return; } } catch { return; }
  moving = true;
  try {
    const res = await fetch(`${base()}/v1/sessions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${old}` }, body: "{}" });
    const j = res.ok ? ((await res.json().catch(() => ({}))) as { token?: unknown }) : {};
    if (typeof j.token === "string" && j.token) keepToken(j.token);
  } catch { /* no answer: the old token stays, and the next load tries again */ }
  finally { moving = false; }
}

const authHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
  const t = authToken();
  return t ? { ...extra, authorization: `Bearer ${t}` } : extra;
};

/** Raised for any non-2xx answer. message is always a sentence a person can act on, never a bare "HTTP 404". */
export class HttpError extends Error {
  /** code: the server's machine-readable reason when it sent one (scope_missing, owner_no_org, change_not_found, ...), so a view can word it.
   *  parts: the four things the server sends apart with every error (src/server/error_words.ts); absent on an older server.
   *  body: the whole answer, for a route that says more than one sentence (merge-many names each change it left). */
  constructor(readonly status: number, message: string, readonly code?: string, readonly parts?: ErrorParts, readonly body?: Record<string, unknown>) { super(message); }
}

/** What an error shows: one plain sentence, who fixes it, what they do, and the route's own text for a Details fold. */
export interface ErrorParts { plain: string; who_fixes: "you" | "admin" | "owner" | "loki"; action: string; raw: string }
const WHO = new Set(["you", "admin", "owner", "loki"]);
const partsOf = (j: Record<string, unknown>): ErrorParts | undefined => (typeof j.plain === "string" && typeof j.action === "string" && typeof j.raw === "string" && typeof j.who_fixes === "string" && WHO.has(j.who_fixes) ? { plain: j.plain, who_fixes: j.who_fixes as ErrorParts["who_fixes"], action: j.action, raw: j.raw } : undefined);

const RESTART = "Run `loki dashboard` to replace it, then reload this page.";

/** A 404 the server marks with a code is a known route with a missing record: name what is missing, never blame an old process. */
export function missingSentence(code: string | undefined, repo?: string): string | null {
  if (code === "repo_unknown") return `Loki has no record of ${repo || "this repository"} on this machine yet: run \`loki start\` on it once.`;
  if (code === "run_not_found") return "No run with this id on this machine.";
  if (code === "change_not_found") return "No change with this id on this machine.";
  return null;
}

/** The sentence for a failed call. A coded 404 names what is missing. Any other 404 or 405 asks /health, and only a running version that differs from the installed one is called out of date. */
export async function explainHttp(status: number, serverMessage?: string, code?: string, repo?: string): Promise<string> {
  const missing = status === 404 ? missingSentence(code, repo) : null;
  if (missing) return missing;
  // A coded 404 is a known route naming what is missing (repo_not_local, contract_not_found, runner_not_found): its own sentence is the plain reason.
  if (status === 404 && code && serverMessage) return serverMessage;
  if (serverMessage && status !== 404) return serverMessage;
  if (status === 404 || status === 405) {
    try {
      const h = (await (await fetch(`${base()}/health`, { headers: authHeaders(), signal: AbortSignal.timeout(5000) })).json()) as { version?: string; installed_version?: string };
      if (h.version && h.installed_version && h.installed_version !== "unknown" && h.version !== h.installed_version) {
        return `This control service is out of date (running ${h.version}, installed ${h.installed_version}) and does not know this action. ${RESTART}`;
      }
    } catch { /* health unreachable: fall through to the generic sentence */ }
    return `The control service could not find this request${serverMessage ? ` (${serverMessage})` : ""}. Reload this page and try again; if it keeps happening, restart it with \`loki control serve\`.`;
  }
  if (status === 401) return "Your sign-in ended. Sign in again.";
  if (status === 403) return "You do not have the rights for this. Ask an admin of this Hub.";
  if (status >= 500) return "The control service hit an error. Try again, and check the terminal running `loki control serve` if it keeps happening.";
  return "The control service could not complete this request. Reload this page and try again.";
}

/** A refusal (409) always says what to do next: one whose sentence names no step gets the general one. The CLI's own refusal of a start (cli_refused) is
 *  left as it came, for the start form words it (lib/issues.ts plainRefusal). */
export function refusalSentence(m: string): string {
  const said = m.trim();
  if (/\b(again|instead|first|then|pick|choose|change it|check the|open|ask|wait|sign in|reload|press|look|send|remove|add|turn it|answer it|use|run loki)\b|run `/i.test(said)) return said;
  return `${/[.!?]$/.test(said) ? said : `${said}.`} Reload the page to see where it stands.`;
}

/** What a loki command printed when it failed, by the sentence the page shows for it: every place that draws such a sentence folds the raw text under it (Status.tsx CommandSaid). */
const printed = new Map<string, string>();
export function keepCommand(sentence: unknown, raw: unknown): void {
  if (typeof sentence !== "string" || typeof raw !== "string" || !sentence.trim() || !raw.trim()) return;
  if (printed.size > 50) printed.clear();
  printed.set(sentence, raw);
}
export const commandSaid = (text: string): string | null => [...printed].reverse().find(([sentence]) => text.includes(sentence))?.[1] ?? null;

/** Throws HttpError for a non-ok response, reading an {error, code, repo} body when there is one; a route that answers with say or message alone is read too. */
export async function failIfNotOk(res: Response): Promise<void> {
  if (res.ok) return;
  const j = (await res.clone().json().catch(() => ({}))) as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const said = str(j.error) ?? str(j.say) ?? str(j.message), code = str(j.code), sentence = await explainHttp(res.status, said, code, str(j.repo));
  const shown = res.status === 409 && said && code !== "cli_refused" ? refusalSentence(sentence) : sentence;
  keepCommand(said, j.command_said);
  throw new HttpError(res.status, shown, code, partsOf(j), j);
}

// ---- The one read: one request on its way per sign-in and path, a time limit, and the last answer under its ETag (in memory, never across a sign-in). ----
export const READ_TIMEOUT_MS = 20_000;
const KEPT_ANSWERS = 50;
export interface ReadOptions { timeoutMs?: number; /** a read after a change: never a promise that began before this call */ fresh?: boolean }
interface Answer { status: number; text: string }
interface Flight { p: Promise<Answer>; /** the writes done when it began */ writes: number; /** the read queued behind it */ next?: Promise<Answer> }
const flights = new Map<string, Flight>(), answers = new Map<string, { etag: string; text: string }>(), opened = new WeakMap<Promise<Answer>, Promise<unknown>>();
let writes = 0, answersFor = "", polled = 0;
let accessRevision = 0;
/** Forget every kept answer and every read on its way (sign-out; lib/data.ts clearKept). */
export function forgetAnswers(): void {
  accessRevision++;
  flights.clear();
  answers.clear();
  for (const [key, retry] of pendingRetries) if (!retry.flight && retry.persisted) pendingRetries.delete(key);
}
/** The Hub's record changed without a request of this tab (a run event, another tab): a read that began before is not shared with one that starts now. */
export const recordMoved = (): void => { writes++; };
/** Reads that f starts before it returns take this time limit (lib/touch.ts, for a polled read). */
export function within<T>(ms: number, f: () => T): T { const was = polled; polled = ms; try { return f(); } finally { polled = was; } }
/** A request that changes something: once it is answered, no read that began before it is shared again. */
const write = (url: string, init: RequestInit): Promise<Response> => fetch(url, init).finally(() => { writes++; });

async function send(path: string, key: string, token: string, signal: AbortSignal): Promise<Answer> {
  await refuseOwnerOnly(path);
  const had = answers.get(key);
  const res = await fetch(`${base()}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(had ? { "if-none-match": had.etag } : {}) }, signal });
  if (res.status === 304 && had) return { status: 200, text: had.text };
  const text = await res.text(), etag = res.headers.get("etag");
  if (res.status === 401) answers.clear();
  answers.delete(key);
  if (res.ok && etag && (authToken() ?? "") === token) {
    answers.set(key, { etag, text });
    if (answers.size > KEPT_ANSWERS) answers.delete(answers.keys().next().value!);
  }
  return { status: res.status, text };
}
function start(path: string, key: string, token: string, ms: number): Promise<Answer> {
  const ctl = new AbortController(), began = writes;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => { ctl.abort(); no(new HttpError(0, `The Hub did not answer in ${ms / 1000} seconds.`, "timeout")); }, ms); });
  const p: Promise<Answer> = Promise.race([send(path, key, token, ctl.signal), late]).finally(() => {
    clearTimeout(timer);
    const f = flights.get(key);
    if (f?.p === p && !f.next) flights.delete(key);
  });
  flights.set(key, { p, writes: began });
  return p;
}
function ask(path: string, o: ReadOptions = {}): Promise<Answer> {
  const token = authToken() ?? "";
  if (token !== answersFor) { answers.clear(); answersFor = token; }
  const key = `${token}\n${path}`, ms = o.timeoutMs ?? (polled || READ_TIMEOUT_MS), f = flights.get(key);
  if (!f) return start(path, key, token, ms);
  if (f.next) return f.next;
  if (!o.fresh && f.writes === writes) return f.p;
  const after = (): Promise<Answer> => start(path, key, token, ms);
  return (f.next = f.p.then(after, after));
}
async function open(a: Answer): Promise<unknown> {
  if (a.status < 200 || a.status >= 300) await failIfNotOk(new Response(a.text, { status: a.status }));
  return JSON.parse(a.text);
}
/** GET one route. A second caller of a path on its way gets the same promise. */
export function get<T>(path: string, o?: ReadOptions): Promise<T> {
  const answer = ask(path, o);
  let p = opened.get(answer);
  if (!p) opened.set(answer, (p = answer.then(open)));
  return p as Promise<T>;
}

export interface Health { service?: string; version?: string; installed_version?: string; pid?: number; keeper_pid?: number | null; supervised?: boolean }
export const getHealth = (): Promise<Health> => get<Health>("/health");

/** GET /v1/work/counts?by=repo: each repository's pieces of work counted by the server, under the reader's own scope. proven: pieces that are Verified with no signature the Hub could not check. */
export interface RepoCountsAnswer { repos: { repo: string; waiting: number; ready: number; running: number; all: number; proven: number; last: string | null }[] }

/** #743: the service itself, for Settings. restarts are the wrapper's recent restarts (requested ones flagged), newest last. */
export interface ServiceRestart { at: string; exit: number | null; signal: string | null; requested?: boolean }
export interface ServiceInfo { pid: number; keeper_pid: number | null; supervised: boolean; version: string; installed_version: string; latest_version?: string | null; started_at: string | null; restarts: ServiceRestart[]; stopped: null; failed: { at: string; reason: string } | null; /** what starts the Hub after a restart of the computer; absent on an older server */ at_login?: "service" | "helper" | null; /** the version this Hub replaced when it was updated; absent or null when it was not */ updated_from?: string | null }
export const getService = (): Promise<ServiceInfo> => get<ServiceInfo>("/v1/service");
/** Ask the service to restart itself (its wrapper starts a new server on the same port; runs keep going). Resolves with the pid that is leaving. */
export const restartService = (): Promise<{ ok: true; pid: number }> => postJson("/v1/service/restart", {});
/** Stop the service; it stays down until the next `loki start` or `loki dashboard`. */
export const stopService = (): Promise<{ ok: true; pid: number }> => postJson("/v1/service/stop", {});

/** POST the answer to a BLOCKED run; resolves with the file it was written to. queued: true when a runner takes it, a sentence when it could not be sent to one. */
export async function postAnswer(source: string, run: string, answer: string | { decide: true } | { choose: number }, revision?: string): Promise<{ path: string; resume: string; queued: boolean | string; /** the Hub let the run go on by itself (true) or tried and could not (false); absent: it did not try */ resumed?: boolean; resume_error?: string }> { // #746: { decide: true } is Let Loki decide
  const res = await write(`${base()}/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/answer`, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ ...(typeof answer === "string" ? { answer } : answer), revision }) });
  await failIfNotOk(res);
  const j = (await res.json()) as { path?: string; resume?: string; queued?: object | null; queue_error?: string; resumed?: unknown; resume_error?: unknown };
  return {
    path: j.path ?? "", resume: j.resume ?? "", queued: j.queued ? true : j.queue_error ?? false,
    resumed: typeof j.resumed === "boolean" ? j.resumed : undefined, resume_error: typeof j.resume_error === "string" ? j.resume_error : undefined,
  };
}

/** #1030: who answered the question the run waits on. conflict: two people said different things, and the run waits until one is chosen. */
export interface RunAnswer { id: number; by: string; at: string; answer: string | null; decide: boolean; state: string; decided_by: string | null; yours: boolean }
export interface RunAnswers { question: string | null; answers: RunAnswer[]; conflict: boolean }
export const getAnswers = (source: string, run: string): Promise<RunAnswers> => get<RunAnswers>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/answers`);

export async function sendJson<T>(method: "POST" | "PUT" | "DELETE", path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await write(`${base()}${path}`, { method, headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  await failIfNotOk(res);
  return (await res.json().catch(() => ({}))) as T;
}
const postJson = <T,>(path: string, body: unknown): Promise<T> => sendJson<T>("POST", path, body);

const RETRY_PATH = /^\/v1\/runs\/[^/]+\/[^/]+\/retry$/;
interface PendingRetry { id: string; fingerprint: string | null; expires: number; persisted?: boolean; flight?: Promise<StartAck> }
const pendingRetries = new Map<string, PendingRetry>();
const preparingRetries = new Set<string>();
const RETRY_STORAGE = "loki.retry.v1.";
const RETRY_TTL = 24 * 60 * 60 * 1000;
const retryMessage = "The Hub did not confirm the retry. Check the run before resubmitting the same inputs.";

function forgetRetries(): void {
  pendingRetries.clear();
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(RETRY_STORAGE)) sessionStorage.removeItem(key);
  } catch { /* storage blocked */ }
}

async function retryDigest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function readRetry(key: string): PendingRetry | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as PendingRetry | null;
    if (saved && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(saved.id) &&
        typeof saved.fingerprint === "string" && /^[\da-f]{64}$/.test(saved.fingerprint) && Number.isFinite(saved.expires)) {
      return { id: saved.id, fingerprint: saved.fingerprint, expires: saved.expires, persisted: true };
    }
  } catch { /* storage blocked or an invalid record */ }
}

export function newRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function postRetry(path: string, body: Record<string, unknown>): Promise<StartAck> {
  const key = base() + path;
  if (preparingRetries.has(key)) throw new Error("The first retry is being prepared.");
  preparingRetries.add(key);
  try { return await prepareRetry(path, body); }
  finally { preparingRetries.delete(key); }
}

/** Same-tab reconciliation stores request identity and fingerprints only. */
async function prepareRetry(path: string, body: Record<string, unknown>): Promise<StartAck> {
  const revision = accessRevision, origin = base(), token = authToken();
  const payloadFields = Object.fromEntries(Object.keys(body).sort().filter(key => key !== "request_id").map(key => [key, body[key]]));
  const payload = JSON.stringify(payloadFields);
  const storedKey = crypto.subtle ? RETRY_STORAGE + await retryDigest(JSON.stringify([origin, path, token])) : null;
  const fingerprint = storedKey ? await retryDigest(JSON.stringify([storedKey, token, payload])) : payload === "{}" ? "" : null;
  if (revision !== accessRevision || origin !== base() || token !== authToken()) throw new Error("The Hub connection changed. Open the run again before retrying.");
  const key = storedKey ?? origin + path;
  const prior = pendingRetries.get(key) ?? (storedKey ? readRetry(storedKey) : undefined);
  const finish = () => {
    pendingRetries.delete(key);
    if (storedKey) try { sessionStorage.removeItem(storedKey); } catch { /* storage blocked */ }
  };
  if (prior && !prior.flight && Date.now() >= prior.expires) {
    finish();
    throw new Error("The earlier retry is unconfirmed and has expired. Check the run in the Hub before requesting a new retry.");
  }
  if (prior && (fingerprint === null || prior.fingerprint !== fingerprint)) {
    throw new Error(fingerprint === null && prior.fingerprint === null
      ? "The earlier retry is unconfirmed. Check the run in the Hub before sending inputs again."
      : "The earlier retry is unconfirmed. Restore its original inputs before submitting again.");
  }
  if (prior?.flight) return prior.flight;
  const pending: PendingRetry = prior ?? { id: newRequestId(), fingerprint, expires: Date.now() + RETRY_TTL };
  pendingRetries.set(key, pending);
  if (storedKey && !pending.persisted) {
    try {
      const { id, expires } = pending;
      sessionStorage.setItem(storedKey, JSON.stringify({ id, fingerprint, expires }));
      pending.persisted = true;
    } catch { /* keep the active attempt in memory */ }
  }
  const finishIfCurrent = () => { if (pendingRetries.get(key) === pending) finish(); };
  const flight = write(origin + path, { method: "POST", headers: authHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ request_id: pending.id, ...payloadFields }), signal: AbortSignal.timeout(READ_TIMEOUT_MS) }).then(async res => {
    await failIfNotOk(res);
    const ack = await res.json() as StartAck;
    if (!ack || typeof ack !== "object" || (!ack.state && !ack.item_id && !ack.ok && !ack.say)) throw new Error(retryMessage);
    finishIfCurrent();
    return ack;
  }).catch((e: unknown) => {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408) {
      if (!prior || (e.code && ["dedupe_conflict", "retry_reserved", "already_queued", "retry_unavailable"].includes(e.code))) finishIfCurrent();
      throw e;
    }
    throw new Error(retryMessage);
  }).finally(() => { delete pending.flight; });
  pending.flight = flight;
  return flight;
}

/** Start a run: target is owner/repo#N or a plain task. */
export type RoleModels = Partial<Record<"plan" | "dev" | "test" | "review" | "advisor", string>>;
export interface StartOptions { repo: string; provider?: string; model?: string; budget?: string; roles?: RoleModels; split?: boolean; program?: boolean; hub?: boolean; no_limit?: boolean; resume_goal?: { program_id: string; revision: string; request_ref?: string } }
export const startRun = (target: string, o: StartOptions): Promise<StartAck & { ok: true; pid: number; command: string }> => postJson("/v1/start", { target, ...o });

/** Remove one run and its events. Resolves with what the server says was removed; rejects with the server's own error text. */
export async function deleteRun(source: string, run: string): Promise<{ ok: true; removed: { runs: number; events: number; sources: number }; remaining_runs: number }> {
  const res = await write(`${base()}/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}`, { method: "DELETE", headers: authHeaders({ "content-type": "application/json" }) });
  await failIfNotOk(res);
  const j = (await res.json().catch(() => ({}))) as { removed?: { runs: number; events: number; sources: number }; remaining_runs?: number };
  return { ok: true, removed: j.removed ?? { runs: 0, events: 0, sources: 0 }, remaining_runs: j.remaining_runs ?? 0 };
}

// What the work views read beyond a run's own row: the acceptance table, the stop reason, a repository's knowledge, providers and outcome metrics.
export interface AcceptanceRow { line: string; status: "met" | "unmet" | "waiting"; checks: number; reason: string | null }
/** RELEASE B: what a run with no acceptance list of its own promised before the build (server runs.ts promiseView), or why no list was written. Shown apart from acceptance: no line of it is proved by the run. */
export type PromiseView = { source: string; lines: { line: string; check: string }[] } | { none: string };
export interface RunDetail extends RunDetailResponse { asked?: string /* CLEAN-TITLE: a free-text run's whole request (the heading is its short title) */; split_note?: string /* #815: the judge read the task as several pieces of work */; acceptance?: AcceptanceRow[]; acceptance_source?: "issue" | "plan" | "spec"; promise?: PromiseView; reading?: { lines: string[] } /* how the plan stage read the request (server runs.ts readingView) */; proof?: { round: number; exit: number | null; proved: number; failed: number; seconds: number } | null; stop_reason?: string | null }
export const getRunDetail = (source: string, run: string, fresh = false): Promise<RunDetail> => get<RunDetail>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}`, { fresh });

/** Every run, page by page through next_cursor (200 a page). */
export async function listAllRuns(f: RunFilters = {}, maxPages = 10): Promise<RunsResponse> {
  const all: RunRow[] = [];
  let cursor: string | null = null, total = 0;
  for (let i = 0; i < maxPages; i++) {
    const q = new URLSearchParams({ limit: "200" });
    for (const [k, v] of Object.entries(f)) if (v) q.set(k, v);
    if (cursor) q.set("cursor", cursor);
    const page: RunsResponse = await get<RunsResponse>(`/v1/runs?${q.toString()}`);
    all.push(...page.runs); total = page.total; cursor = page.next_cursor;
    if (!cursor) break;
  }
  return { runs: all, total, next_cursor: cursor };
}

/** GET /v1/repos (loopback): the discovered checkouts' folder names and the folder name of the directory the service runs in. added:
 *  owner/name of the ones copied in by Add a repository; absent when there are none. */
export interface ReposResponse { repos: string[]; default_repo: string | null; added?: string[] }
export const getRepos = (): Promise<ReposResponse> => get<ReposResponse>("/v1/repos");
/** folders: source id to folder name, for runs that name no repository. recorded: owner/name of every repository this machine has a Loki record of. Both
 *  absent on an older server. */
export interface Workspace { repos: string[]; folders?: Record<string, string>; recorded?: string[] }
export const getWorkspace = (): Promise<Workspace> => get<Workspace>("/v1/workspace");
export interface RepoKnowledge { repo: string; instructions: { path: string; bytes: number; truncated: boolean; text: string }[]; notes: { path: string; bytes: number; preview: string }[]; /** the files about what the repository cares about; missing: an older Hub */ cares?: { path: string; found: boolean; bytes: number }[]; /** how many tests gave two results on one commit */ unsteady?: number }
export const getKnowledge = (repo: string): Promise<RepoKnowledge> => get<RepoKnowledge>(`/v1/repo/knowledge?repo=${encodeURIComponent(repo)}`);
/** A run loaded from another machine's export. result and cost_usd are what that machine's record says; signature is what this machine checked. */
export interface ImportedRun { run_id: string; asked: string | null; result: string; cost_usd: number | null; model: string | null; reasons: string[]; from: { machine: string; file: string; exported_at: string }; signature: { state: string; say: string } }
export const getImported = (repo: string): Promise<{ runs: ImportedRun[] }> => get<{ runs: ImportedRun[] }>(`/v1/repo/imported?repo=${encodeURIComponent(repo)}`);

// ---- What Loki learned in one repository and what it may do alone there (server routes/improve.ts, 13.22.0). The page draws the answer: the sentences, the counts
// and the buttons (`can`) are the server's; the page offers no button the server did not. ----
export interface Tally { runs: string[]; n: number; recurred: number; verified: number; settled: number; kept: number; taken_back: number }
export interface CandidateView { id: string; state: "observe" | "ready" | "trial" | "kept" | "rolled_back" | "retired"; state_say: string; kind: string; kind_say: string; text: string; evidence: string; observe: Tally; trial: Tally; can: ("try" | "accept" | "refuse" | "take_back")[]; why: string | null; created_at: string }
export interface LoopView { mode: string; mode_say: string; runs_read: number; candidates: CandidateView[]; waiting: number; say: string; note: string }
export interface EarnRecord { category: string; settled: number; kept: number; taken_back: number; meets: boolean; say: string }
export interface AloneKind { category: string; allowed: boolean; by: string | null; at: string | null; taken_back: { at: string; why: string; pr_url: string | null; by: string | null } | null; record: EarnRecord; can: ("allow" | "take_back")[]; say: string }
export interface AloneLine { at: string; act: "allow" | "take_back"; category: string; by: string | null; why: string | null; pr_url: string | null; record: EarnRecord | null }
export interface AloneState { repo: string; kinds: AloneKind[]; say: string; log: AloneLine[] }
export interface PeopleRecord { since: string | null; merged: number; reverted: number; say: string }
export type Learning = { repo: string; local: true; /** null with its _say: that part could not be read */ loop: LoopView | null; loop_say?: string; alone: AloneState | null; alone_say?: string; people: PeopleRecord | null; people_say?: string; can_act: boolean } | { repo: string; local: false; say: string };
export const getLearning = (repo: string): Promise<Learning> => get<Learning>(`/v1/learning?repo=${encodeURIComponent(repo)}`);
export interface OfflineLearningObservation {
  scope: "offline_simulation"; repo: string; item_id: string; invocation_id: string; trace_id: string; evidence_sha256: string;
  retained_failure_sha256: string; measurement_sha256: string;
  metric: "order_errors"; before_errors: number; after_errors: number; window_seconds: number;
  recovery: {
    hold: string; miss: string; repair: string; effect: string;
    action_sha256: string; authority_id: string; authority_at: string; actor: string; project: string;
    move: string; release_sha256: string; order_ref: string; boundary_sha256: string; installation_sha256: string; evidence_sha256: string;
  };
}
export const getOfflineLearning = (repo: string, item?: string): Promise<{ state: "unavailable" | "held" | "observed" | "pending"; observations: OfflineLearningObservation[] }> =>
  get(`/v1/learning/rehearsals?repo=${encodeURIComponent(repo)}${item === undefined ? "" : `&item=${encodeURIComponent(item)}`}`);
export interface LearningDone { ok: true; say: string; reach_complete?: boolean }
/** What a person says with the yes: the approved notes this one replaces, and when it ends (a day, or package@version). */
export interface NoteSaid { replaces?: string[]; until?: string }
/** A person's yes to a note from a review; shown is the hash of the words that were on the page. */
export const approveReviewNote = (repo: string, id: string, shown: string, said: NoteSaid = {}): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/reviews/${encodeURIComponent(id)}/approve`, { repo, shown, ...said });
/** The yes is taken back: the note waits again, and what it replaced is read again. */
export const takeBackReviewNote = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/reviews/${encodeURIComponent(id)}/approve`, { repo, undo: true });
/** A person's no: the note is removed and no run reads it. */
export const dropReviewNote = (repo: string, id: string, shown: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/reviews/${encodeURIComponent(id)}/drop`, { repo, shown });
/** Brings a dropped note back; it waits for a yes again. */
export const bringBackReviewNote = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/reviews/${encodeURIComponent(id)}/drop`, { repo, undo: true });
/** A person's yes to a taken back change as a test for the reviewer; shown is the hash of the case that was on the page. */
export const confirmReviewCase = (repo: string, id: string, shown: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/reviews/${encodeURIComponent(id)}/case`, { repo, shown });
export const tryLesson = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/lessons/${encodeURIComponent(id)}/try`, { repo });
export const acceptLesson = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/lessons/${encodeURIComponent(id)}/accept`, { repo });
export const refuseLesson = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/lessons/${encodeURIComponent(id)}/refuse`, { repo });
export const takeBackLesson = (repo: string, id: string): Promise<LearningDone> => postJson<LearningDone>(`/v1/learning/lessons/${encodeURIComponent(id)}/take-back`, { repo });
export const allowAlone = (repo: string, kind: string): Promise<LearningDone> => postJson<LearningDone>("/v1/learning/alone/allow", { repo, kind });
export const takeBackAlone = (repo: string, kind: string): Promise<LearningDone> => postJson<LearningDone>("/v1/learning/alone/take-back", { repo, kind });

/** in_image: the agent is in Loki's sandbox image, not on this machine; it can be used once its API key is set. */
export interface ProviderRow { id: string; installed: boolean; in_image?: boolean; version: string | null; auth_present: boolean; tiers: Record<string, string | null>; /** what a run on it cannot do, as loki doctor says it */ cannot?: string[] }
export const getProviders = (): Promise<{ providers: ProviderRow[]; catalog_updated: string | null }> => get("/v1/providers");

/** GET /v1/pr-state: the last GitHub state read for each run's pull request. A url absent from states is unknown (or being checked while `checking` is true). */
export interface PrStateEntry { state: "merged" | "open" | "closed"; merged_at: string | null; checked_at: string }
export interface PrStates { states: Record<string, PrStateEntry>; checking: boolean }
export const getPrState = (): Promise<PrStates> => get<PrStates>("/v1/pr-state");

/** Stop a run: signals only the pid the run recorded (loopback POST route). */
export const stopRun = (source: string, run: string): Promise<{ ok?: boolean }> => postJson(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/stop`, {});
/** #687: continue a run's open draft. The retry route starts `loki start <issue>` again, which continues that issue's open Loki draft on its branch and pull request. */
export const continueRun = (source: string, run: string): Promise<StartAck> => postRetry(runPath(source, run, "retry"), {});
/** What Loki would write on the issue of a run whose pull request is merged, and with `pr` (the one that was shown) the close itself. */
export interface IssueClose { closed: boolean; already?: boolean; labels_set?: boolean; issue: string; url: string; pr: { number: number; url: string }; open: number[]; labels: string[]; drop: string[]; body: string }
export const closeIssue = (source: string, run: string, pr?: number): Promise<IssueClose> => postJson(runPath(source, run, "close"), pr === undefined ? {} : { yes: true, pr });
/** The same retry with a person's words, which the new run reads as a direction. */
export const remarkRun = (source: string, run: string, note: string): Promise<StartAck> => postRetry(runPath(source, run, "retry"), { note });

/** What every Hub start click answers once the CLI has had a moment (HUB-ACTIONS): starting or running with the new run, or exited. A refusal is a
 *  409 (code cli_refused) and throws HttpError with the CLI's own sentence, so it never reads as started. poll: GET it for the state later. */
export interface StartAck { ok?: boolean; request_id?: string; client_request_id?: string; state?: "starting" | "running" | "exited" | "refused" | "queued"; run_id?: string | null; source_id?: string | null; pid?: number; command?: string; poll?: string; change_id?: string; queued?: boolean; item_id?: string; item?: { worker_wait?: string }; deduped?: boolean; folder?: string; app?: string; code?: string; retry_after_s?: number; /** which runner a queued start waits for */ waits?: string; /** a retry that makes fewer tries than the first start asked for says so */ tries_note?: string; /** started on the computer of the Hub from another device: say is the sentence, and there is no poll address */ here?: boolean; say?: string; /** the private repository that was made for a new app, and what is said about it */ repo_url?: string | null; repo_say?: string | null }
/** GET /v1/start-requests/:id: one start's state now. reason: why it was refused or exited, in the CLI's words when it said one. */
export interface StartRequestState { id: string; kind: string; state: "starting" | "running" | "refused" | "exited"; run_id: string | null; source_id: string | null; issue_runs?: IssueRunReference[]; reason: string | null; /** what the command printed, when reason is not all of it */ command_said?: string; exit: number | null; tail: string[] }
/** Reads a start's state from the poll path the click answered with (only a /v1/start-requests/ path is read). */
export function getStartRequest(poll: string, fresh = false): Promise<StartRequestState> {
  if (!/^\/v1\/start-requests\/[A-Za-z0-9._-]{1,128}$/.test(poll)) return Promise.reject(new Error("The start did not name where to read its state."));
  return get<StartRequestState>(poll, { fresh }).then((r) => { keepCommand(r.reason, r.command_said); return r; });
}
export interface DurableStartReceipt {
  state: "unconfirmed" | "recorded" | "accepted" | "refused";
  mode?: "local" | "queued" | "remote" | "wide";
  item_id?: string;
  work_id?: string;
  wide_id?: string;
  source_id?: string;
  run_id?: string;
}
export const getStartReceipt = (id: string, playbook?: string): Promise<DurableStartReceipt> =>
  get(`/v1/start-receipts/${encodeURIComponent(id)}${playbook ? `?playbook=${encodeURIComponent(playbook)}` : ""}`, { fresh: true });

/** #746: a BLOCKED run's question in plain words (loki-ts/src/engine10/events.ts QuestionCard), and each not-proven line with its plain sentence. */
export interface QuestionCard { summary: string; choices: string[]; details: string; source: "model" | "harness" | "fallback"; decidable: boolean; revision?: string; can_answer?: boolean }
export interface PlainHold { kind: string; plain: string; holds: "yes" | "no" | "unknown"; raw: string }
export interface RunDetail { question?: QuestionCard | null; not_proven_plain?: PlainHold[]; checks_said?: { about: string; ran: string; printed: string; file: string | null }[] }
/** #746: start the BLOCKED run again after its answer is saved (loopback route, runs `loki answer <run>`). Never throws: the caller words the outcome from status. */
export async function resumeRun(source: string, run: string): Promise<{ ok: boolean; status: number; error: string | null }> {
  try {
    if (!(await ownsHub())) return { ok: false, status: 403, error: null };
    const res = await write(`${base()}/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/resume`, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: "{}" });
    const j = (await res.json().catch(() => ({}))) as { ok?: unknown; error?: unknown };
    return { ok: res.ok && j.ok === true, status: res.status, error: typeof j.error === "string" ? j.error : null };
  } catch (e) { return { ok: false, status: 0, error: (e as Error).message }; }
}

// ---- Changes (lane A1, GET /v1/changes and /v1/changes/:id; owner only when tenancy is on) and the overview's counts (GET /v1/stats) ----
/** One Change as GET /v1/changes/:id returns it. verdict is the effective verdict of its last finished run; tampered is true when ANY of its runs is tampered.
 *  cost_usd is null when any run is unpriced: show "not measured", never a sum. decision_count and approval_count count only events in a signed, untampered log. */
export interface ChangeRow {
  change_id: string; request_ref: string | null; repo: string | null; status: string; pr_url: string | null;
  pr_state: { state: string; merged_at: string | null; checked_at: string } | null; verdict: string | null; lowered?: Lowered | null; last_run: { source_id: string; run_id: string } | null;
  run_count: number; tampered: boolean; cost_usd: number | null; partial_usd: number | null; measured_sessions: number; total_sessions: number;
  decision_count: number; approval_count: number; deploy: { status: string; environment: string | null; at: string | null } | null; first_seen: string | null; last_seen: string | null;
}
/** A change event (policy.decided, approval.recorded, deploy.recorded, change.linked). in_signed_log true only inside a signed, untampered run log; signed true for an entry verified signed outside a run log (a deploy record). */
export interface ChangeFact { ts: string; source_id: string; run_id: string; seq: number; from_stream: boolean; counted: boolean; in_signed_log?: boolean; signed?: boolean; data: Record<string, unknown> }
export interface ChangeDetail extends ChangeRow {
  runs: RunRow[]; runs_truncated: boolean;
  unsigned_decision_count: number; unsigned_approval_count: number; unsigned_deploy_count: number; unsigned_link_count: number;
  policy_decisions: ChangeFact[]; approvals: ChangeFact[]; deploys: ChangeFact[]; links: ChangeFact[];
}
export const getChange = (id: string): Promise<ChangeDetail> => get<ChangeDetail>(`/v1/changes/${encodeURIComponent(id)}`);
/** HUB FILTERS R2: a list route's query string from the filters a view sets (empty values dropped), "" when none. */
export type ViewFilter = Readonly<Partial<Record<"repo" | "runner" | "actor" | "model" | "since" | "until" | "kind" | "label", string>>>;
export const filterQs = (f: ViewFilter = {}, extra: Record<string, string | null | undefined> = {}): string => { const p = new URLSearchParams(); for (const [k, v] of Object.entries({ ...extra, ...f })) if (v) p.set(k, v); const s = p.toString(); return s ? `?${s}` : ""; };

// ---- Organisation (mounted only with LOKI_TENANCY=1). `org` is asked for by the Hub's owner, who may open any; a token's own is used whatever is asked. ----
export interface WhoAmI { kind: "owner" | "user" | "service"; actor?: string; org?: string; user?: string | null; role?: string; scopes?: string[]; token_id?: string; /** the repositories they are held to; null: all of the organisation's */ held_to?: string[] | null; can_read_app_checks?: boolean; company?: { id: string; role: string } | null }
/** What GET /v1/whoami said: status and body, with no /health follow-up, so tenancy off costs one request and nothing else. */
export async function probeWhoami(): Promise<{ status: number; body: unknown }> {
  try {
    const { status, text } = await ask("/v1/whoami");
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* no JSON: the status says it */ }
    return { status, body };
  } catch { return { status: 0, body: null }; }
}
/** The reads only the Hub's owner may make (server/auth.ts "machine"). A person of an organisation is told so here, as the server would tell them, and nothing is sent. */
const OWNER_ONLY = /^\/v1\/(backup|config|doctor|programs|providers(?!\/stand-ins)|repo\/knowledge|knowledge\/folder|repos|service|share|ship\/(history|look-after|place|plan)|transforms|verify-pr\/(checks|setup)|workspace)([/?]|$)/;
// Preview files and the proof page are local. A shared Hub can also report a runner's check to a reader.
const RUN_FILE = /^\/v1\/runs\/[^/]+\/[^/]+\/(previews|app-proof)(\?|$)/;
const APP_CHECK = /^\/v1\/runs\/[^/]+\/[^/]+\/app-proof\/run(\?|$)/;
// The Hub also refuses these reads to a person restricted to specific teams or repositories (server/auth.ts HELD_ROUTES).
const WHOLE_ORG = /^\/v1\/(backlog\/answers|jobs|proposals|runners|stop|unreadable)([/?]|$)/;
export const scopedSignIn = (): boolean => authToken()?.startsWith("lkt_") === true;
type Rights = { owner: boolean; held: boolean; queueDepth: boolean; canReadAppChecks?: boolean; revision: string };
let signedAs: { token: string; rights: Promise<Rights> } | null = null;
const revision = (b: Partial<WhoAmI>) => JSON.stringify([b.kind, b.org, b.user, b.role, b.scopes, b.held_to, b.company]);
/** Ask once per token. A missing or older route leaves the decision to the server. */
function rights(): Promise<Rights> {
  const token = authToken() ?? "";
  if (signedAs?.token !== token) {
    const mine = { token, rights: probeWhoami().then(({ status, body }) => {
      if (status !== 200 && status !== 403 && status !== 404 && signedAs === mine) signedAs = null;
      const b = (body ?? {}) as Partial<WhoAmI> & { code?: string };
      const owner = !(status === 200 && !!b.kind && b.kind !== "owner") && !(status === 403 && (b.code === "scope_missing" || b.code === "scope_undeclared"));
      return { owner, held: status === 200 && Array.isArray(b.held_to), queueDepth: !(status === 200 && !!b.kind && b.kind !== "owner" && !b.scopes?.includes("queue:stats")), canReadAppChecks: b.can_read_app_checks, revision: revision(b) };
    }) };
    signedAs = mine;
  }
  return signedAs.rights;
}
export const ownsHub = async (): Promise<boolean> => (await rights()).owner;
/** Check again after a disconnected or sleeping tab returns. The stream might have missed a change of access. */
export async function checkAccess(): Promise<"changed" | "ended" | null> {
  const before = signedAs;
  if (!before?.token || (await before.rights).owner) return null;
  const { status, body } = await probeWhoami();
  if (before !== signedAs || authToken() !== before.token) return null;
  if (status === 401) return "ended";
  return status === 200 && body && revision(body as WhoAmI) !== (await before.rights).revision ? "changed" : null;
}
export async function refuseOwnerOnly(path: string): Promise<void> {
  if (((OWNER_ONLY.test(path) || RUN_FILE.test(path)) && !(await ownsHub())) ||
      (APP_CHECK.test(path) && (await rights()).canReadAppChecks === false) ||
      (path === "/v1/queue/stats" && !(await rights()).queueDepth)) throw new HttpError(403, "this token lacks the machine scope", "scope_missing");
  if (WHOLE_ORG.test(path) && (await rights()).held) throw new HttpError(403, "This needs access to the whole organisation.", "whole_organisation");
}
/** What GET /v1/whoami says to this very token; 0: no answer. */
async function whoamiWith(token: string): Promise<number> {
  try { return (await fetch(`${base()}/v1/whoami`, { headers: { authorization: `Bearer ${token}` } })).status; } catch { return 0; }
}
/** Does the Hub take this token? Read with the token itself, so a typo is told before anything is kept. */
export async function tokenWorks(token: string): Promise<boolean | "restarting"> {
  const status = await whoamiWith(token);
  return status === 0 || isRestarting(status) ? "restarting" : status >= 200 && status < 300;
}
/** Who is signed in and their own choices: GET /v1/me. name is the person's name, or "Local owner" for the Hub's own token. */
export interface Viewer { name: string; kind: "owner" | "user" | "service"; role: string; org: string | null; /** what the organisation is called */ org_name?: string | null; density: "comfortable" | "compact"; theme: "system" | "light" | "dark"; /** false only when this person has not asked for work yet; null: it cannot be told */ started?: boolean | null }
export const getMe = (): Promise<Viewer> => get<Viewer>("/v1/me");
export const putMe = (c: Partial<Pick<Viewer, "density" | "theme">>): Promise<Pick<Viewer, "density" | "theme">> => sendJson("PUT", "/v1/me", c);
/** Ends this sign-in on the server and in this browser (every tab of it), then draws the sign-in page. A Hub that cannot be reached does not keep a person signed in. */
export async function signOut(): Promise<void> {
  const id = await currentSessionId();
  if (id) await sendJson("DELETE", `/v1/sessions/${encodeURIComponent(id)}`, {}).catch(() => undefined);
  dropToken();
  location.hash = "#signin";
  location.reload();
}
/** The id of the sign-in this tab uses: the server marks it current in its list; a browser sign-in (lkb_<id>.<secret>) also carries it in its name. */
async function currentSessionId(): Promise<string | null> {
  try {
    const list = await get<{ sessions: { id: string; current: boolean }[] }>("/v1/sessions");
    const own = list.sessions.find((x) => x.current);
    if (own) return own.id;
  } catch { /* an older Hub: no list */ }
  return /^lkb_([0-9a-f]+)\./.exec(authToken() ?? "")?.[1] ?? null;
}
// ---- The door: how a person gets in. These routes answer before any sign-in, so they are called without a token (a stale one must not decide the answer). ----
/** GET /auth/door: what this Hub offers a person who is not signed in. here: the page is open on the Hub's own computer. ways: how a new browser may be allowed (a window on the
 *  computer, or a tab where the Hub is already open). setup: nobody has set the Hub up yet. company: the company sign-ins; discover: it can find one from a work e-mail address. */
export interface Door { here: boolean; ways: ("tab" | "screen")[]; setup: boolean; shared: boolean; company: { org: string; name: string; url: string }[]; discover: boolean; hub: string | null }
/** An older Hub has no door: the address says whether this is its own computer, and the token field is the way in. */
export const noDoor = (): Door => ({ here: /^(127\.|localhost$|\[::1\]$)/.test(globalThis.location?.hostname ?? ""), ways: [], setup: false, shared: false, company: [], discover: false, hub: null });
/** Reads a public route: the answer's status and JSON body; status 0 when there was no answer at all. */
async function publicCall(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const res = await write(`${base()}${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch { return { status: 0, body: {} }; }
}
/** No answer, a bad gateway or an unavailable service: the Hub is starting again, which is never a reason to sign anybody out. */
export const isRestarting = (status: number): boolean => status === 0 || status === 502 || status === 503;
export async function getDoor(): Promise<Door | "restarting"> {
  const r = await publicCall("GET", "/auth/door");
  if (isRestarting(r.status)) return "restarting";
  return r.status === 200 ? (r.body as unknown as Door) : noDoor();
}
/** Ask for the company sign-in of a work e-mail address: its address, null when none is set up, or an unavailable result. */
export async function discoverCompany(email: string): Promise<string | null | false> {
  const r = await publicCall("POST", "/auth/discover", { email });
  if (r.status !== 200) return false;
  return typeof r.body.url === "string" ? r.body.url : null;
}
/** A request to open this Hub from this browser (kind browser) or from a terminal's program (kind computer). */
export interface OpenAsk { id: string; code: string; secret: string; expires_at: string; ways: ("tab" | "screen")[] }
/** Why the Hub refused to ask at all, or that another request is still waiting. */
export type AskRefusal = "not_this_machine" | "other_user" | "from_a_run" | "driven" | "ask_waiting" | "other";
export async function askToOpen(kind: "browser" | "computer", name: string): Promise<{ ask: OpenAsk } | { refused: AskRefusal } | { restarting: true }> {
  const r = await publicCall("POST", "/open/ask", { kind, name });
  if (isRestarting(r.status)) return { restarting: true };
  if (r.status === 200) return { ask: r.body as unknown as OpenAsk };
  const c = String(r.body.code ?? "");
  return { refused: c === "not_this_machine" || c === "other_user" || c === "from_a_run" || c === "driven" || c === "ask_waiting" ? c : "other" };
}
/** The person who asked presses Cancel: the question ends everywhere and its window closes. */
export const endAsk = (id: string, secret: string): Promise<unknown> => write(`${base()}/open/ask/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-ask-secret": secret } }).catch(() => undefined);
/** Where a request stands. The token comes once, with state allowed. */
export async function readAsk(id: string, secret: string): Promise<{ state: "waiting" | "allowed" | "refused" | "ended"; token?: string } | null> {
  const r = await publicCall("GET", `/open/ask/${encodeURIComponent(id)}`, undefined, { "x-ask-secret": secret });
  if (r.status !== 200) return r.status === 404 || r.status === 410 ? { state: "ended" } : null;
  const state = String(r.body.state);
  return { state: state === "allowed" || state === "refused" || state === "ended" ? state : "waiting", ...(typeof r.body.token === "string" ? { token: r.body.token } : {}) };
}
/** What the Hub holds for the person to answer: a browser asking to open the Hub, or a computer asking to use it as them. */
export interface PendingAsk { id: string; kind: "browser" | "computer"; code: string; program: string; name: string; asked_at: string }
/** code: the one of the computer being connected; a person is shown that ask alone, the owner every browser's. */
export const getAsks = (code?: string): Promise<{ asks: PendingAsk[] }> => get(`/v1/open/asks${code ? `?code=${encodeURIComponent(code)}` : ""}`);
export const answerAsk = (id: string, allow: boolean, code?: string): Promise<unknown> => sendJson("POST", `/v1/open/asks/${encodeURIComponent(id)}`, { allow, ...(code ? { code } : {}) });
/** An invite, as the link names it. */
export interface InviteInfo { state: "open" | "used" | "taken back" | "ended"; org: string; org_name: string; role: string; ends_at: string; by: string; /** why the invite cannot be taken, in the server's words */ error?: string }
export async function getInviteInfo(token: string): Promise<InviteInfo | "restarting" | null> {
  const r = await publicCall("GET", `/auth/invite/${encodeURIComponent(token)}`);
  if (isRestarting(r.status)) return "restarting";
  return r.status === 200 ? (r.body as unknown as InviteInfo) : null;
}
/** Take an invite: a name and an e-mail address make the person's sign-in. */
export async function joinWithInvite(token: string, name: string, email: string): Promise<{ token: string } | { error: string }> {
  const r = await publicCall("POST", `/invite/${encodeURIComponent(token)}`, { name, email });
  if (r.status === 200 && typeof r.body.token === "string") return { token: r.body.token };
  return { error: typeof r.body.error === "string" ? r.body.error : isRestarting(r.status) ? "The Hub did not answer. Try again in a moment." : "This invite could not be used." };
}
/** Use a sign-in link: only this press spends it. */
export async function signInWithLink(token: string): Promise<{ token: string } | { error: string }> {
  const r = await publicCall("POST", `/link/${encodeURIComponent(token)}`, {});
  if (r.status === 200 && typeof r.body.token === "string") return { token: r.body.token };
  return { error: typeof r.body.error === "string" ? r.body.error : isRestarting(r.status) ? "The Hub did not answer. Try again in a moment." : "This link could not be used." };
}
/** Ask /health until the Hub answers, then call on. Stops when stop() is called. */
export function waitForHub(on: () => void, everyMs = 2000): () => void {
  let live = true, t: ReturnType<typeof setTimeout> | undefined;
  const ask = async (): Promise<void> => { const r = await publicCall("GET", "/health"); if (!live) return; if (isRestarting(r.status)) t = setTimeout(() => void ask(), everyMs); else on(); };
  t = setTimeout(() => void ask(), everyMs);
  return () => { live = false; if (t) clearTimeout(t); };
}
/** A saved filter on one page. mine: it is the viewer's own; by: whose it is when it is not. */
export interface SavedView { id: string; page: string; name: string; query: Record<string, unknown>; shared: boolean; mine: boolean; by: string | null; updated_at: string }
export const getViews = (page: string): Promise<{ views: SavedView[] }> => get(`/v1/views${filterQs({}, { page })}`);
/** A new view, or with id one of the viewer's own changed. */
export const saveView = (v: { id?: string; page: string; name: string; query: Record<string, unknown>; shared?: boolean }): Promise<{ view: SavedView }> => sendJson("PUT", "/v1/views", v);
export const deleteView = (id: string): Promise<unknown> => sendJson("DELETE", `/v1/views/${encodeURIComponent(id)}`, {});
/** Who is in the organisation: last seen (null: never) and what they spent this month. */
export interface Person extends Member { last_seen: string | null; spent_usd: number; unpriced_runs: number }
export const getPeople = (org?: InOrg): Promise<{ org: string; month: string; people: Person[] }> => get(`/v1/org/people${filterQs({}, { org })}`);
/** An invite link made here: shown once (url), kept only as a hash. */
export interface InviteRow { id: string; role: string; invited_by: string; created_at: string; expires_at: string; state: "open" | "used" | "taken back" | "ended"; used_by: string | null; used_at: string | null }
export const getInvites = (org?: InOrg): Promise<{ org: string; invites: InviteRow[] }> => get(`/v1/org/invites${filterQs({}, { org })}`);
export const makeInvite = (org: InOrg, role: string, expiresHours?: number): Promise<{ id: string; role: string; expires_at: string; url: string; /** only the Hub's own computer can open this link */ only_here?: boolean }> => sendJson("POST", `/v1/org/invites${filterQs({}, { org })}`, { role, ...(expiresHours ? { expires_hours: expiresHours } : {}) });
export const takeBackInvite = (org: InOrg, id: string): Promise<unknown> => sendJson("DELETE", `/v1/org/invites/${encodeURIComponent(id)}${filterQs({}, { org })}`, {});
export interface Member { user_id: string; role: string; email: string | null; name: string | null }
type InOrg = string | undefined;
/** add: a person this Hub does not know yet is added; without it they are refused. */
export const setRole = (org: InOrg, user: string, role: string, add = false): Promise<unknown> => sendJson("PUT", `/v1/org/members/${encodeURIComponent(user)}${filterQs({}, { org })}`, { role, ...(add ? { add } : {}) });
export const removeMember = (org: InOrg, user: string): Promise<{ remains?: string[] }> => sendJson("DELETE", `/v1/org/members/${encodeURIComponent(user)}${filterQs({}, { org })}`, {});
export interface AllowedEndpoint { host: string; set_by: string; set_at: string }
export const getEndpoints = (org?: InOrg): Promise<{ org: string; endpoints: AllowedEndpoint[] }> => get(`/v1/org/endpoints${filterQs({}, { org })}`);
/** Lists one host, or takes it off the list. */
export const setEndpoint = (org: InOrg, host: string, allowed: boolean): Promise<{ endpoints: AllowedEndpoint[] }> => sendJson("PUT", `/v1/org/endpoints${filterQs({}, { org })}`, { host, allowed });
/** Days each kind of record is kept; null: until somebody sets it. */
export type Retention = Record<"runs" | "events" | "audit" | "facts", number | null>;
export const getRetention = (org?: InOrg): Promise<{ org: string; retention: Retention }> => get(`/v1/org/retention${filterQs({}, { org })}`);
/** expected: the retention that was read; the Hub refuses (409) when it has changed since. */
export const setRetention = (org: InOrg, r: Partial<Retention>, expected: Retention): Promise<{ retention: Retention }> => sendJson("PUT", `/v1/org/retention${filterQs({}, { org })}`, { ...r, expected });
export interface Tenant { id: string; name: string; owner: boolean; people: number; repos: string[] }
export const getTenants = (): Promise<{ orgs: Tenant[] }> => get("/v1/orgs");
export const addTenant = (id: string, name: string): Promise<{ orgs: Tenant[] }> => sendJson("POST", "/v1/orgs", { id, name });
export const addTenantRepo = (id: string, repo: string): Promise<{ orgs: Tenant[] }> => sendJson("POST", `/v1/orgs/${encodeURIComponent(id)}/repos`, { repo });
export const removeTenantRepo = (id: string, repo: string): Promise<{ orgs: Tenant[]; stopped: string[]; not_reached: string[]; remains: string[] }> =>
  sendJson("DELETE", `/v1/orgs/${encodeURIComponent(id)}/repos?repo=${encodeURIComponent(repo)}`, {});
/** Never a token value or its hash: the server stores only the hash and returns neither. */
export interface TokenRow { id: string; name: string; org_id: string; user_id: string | null; role: string | null; scopes: string[]; created_at: string; expires_at: string | null; revoked_at: string | null; last_used_at: string | null }
export const getTokens = (org?: InOrg): Promise<{ org: string; tokens: TokenRow[] }> => get(`/v1/org/tokens${filterQs({}, { org })}`);
/** Revokes a key, or ends a sign-in; answers the organisation's rows as they are now. */
export const revokeKey = (org: string | undefined, id: string): Promise<{ org: string; tokens: TokenRow[] }> =>
  sendJson("POST", `/v1/org/tokens/${encodeURIComponent(id)}/revoke${filterQs({}, { org })}`, {});
/** One record of the audit export (server audit_export.ts FIELDS): the same rows `loki audit export` writes. */
export interface AuditRecord {
  type: string; ts: string; id: string | null; actor: string | null; action: string | null; target: string | null; result: string | null; detail: string | null; repo: string | null; issue: string | null; started_by: string | null; session: string | null;
  trigger: string | null; login_kind: string | null; runner: string | null; provider: string | null; model: string | null; loki_version: string | null; pr_url: string | null; cost_usd: number | null;
}
export interface AuditFilter { person?: string; run?: string; action?: string; since?: string }
export interface AuditPage { records: AuditRecord[]; next_cursor: string | null; facets?: { people: string[]; actions: string[] } }
const auditQs = (f: AuditFilter, extra: Record<string, string | null | undefined>): string => filterQs({}, { person: f.person, run: f.run, action: f.action, since: f.since, ...extra });
export const getAuditRecords = (f: AuditFilter = {}, cursor: string | null = null, org?: InOrg): Promise<AuditPage> => get(`/v1/audit/records${auditQs(f, { cursor, org })}`);
/** Bytes the page holds, as a file the browser saves. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
/** The Hub may close a view while a response is in transit. A later save belongs to the same sign-in and access only. */
export async function saveExport(name: string, read: () => Promise<Blob>): Promise<void> {
  const revision = accessRevision, token = authToken();
  const file = await read();
  if (revision !== accessRevision || token !== authToken()) throw new Error("Your access changed. Reload your work before exporting again.");
  saveBlob(file, name);
}
export const downloadFile = (path: string, name: string): Promise<void> => saveExport(name, async () => {
  const res = await fetch(`${base()}${path}`, { headers: authHeaders() });
  await failIfNotOk(res);
  return res.blob();
});
/** The records that match, as a file the browser saves; with no filter, every row `loki audit export` writes. A plain link would carry no sign-in. */
export const downloadAudit = (format: "csv" | "jsonl", f: AuditFilter = {}, org?: InOrg): Promise<void> =>
  downloadFile(`/v1/audit/export${auditQs(f, { format, org })}`, `loki-audit.${format}`);

// Loki Hub contract (fixed API; the Server lane implements the routes). Every call rejects with HttpError, and a view reads status 404 as
// "this control service does not serve this yet": an older server answers 404 for all four, and the page says so instead of crashing.
export type WorkBucket = "needs" | "running" | "delivered" | "history" | "all";
/** What built a run, as its statement names it (server runs.ts statementOf). Every field is null or absent when the run's Loki did not record it. */
export interface RunStatement { adapter?: string | null; adapter_version?: string | null; model?: string | null; endpoint?: string | null; isolation_tier?: string | null; label_version?: string | null }
export interface WorkAttempt extends RunStatement { source_id: string; run_id: string; change_id?: string; started_at: string | null; label: string; cost_usd: number | null; elapsed_s: number | null }
export interface WorkLatest extends RunStatement { source_id: string; run_id: string; status: string; current_stage: string | null; started_at: string | null; ended_at: string | null; cost_usd: number | null; elapsed_s: number | null; pr_url: string | null; /** the recurring job that started it */ job?: string; /** why Loki or the Hub started it; self: nobody pressed */ started?: { self: boolean; say: string } | null }
/** The pull request of a piece of work: the newest attempt's that has one. state null: GitHub has not been read yet. */
export interface WorkPr { url: string; state: "merged" | "open" | "closed" | null; draft: boolean | null; checked_at: string | null; /** when GitHub says it was merged; null or absent: unknown */ merged_at?: string | null }
/** One piece of work: every run that shares an issue_ref, or one run with none. label is the latest attempt's display label, or RUNNING. runs are newest first: at most 50 from GET /v1/work/:id,
 *  3 in a list row, which carries no lines and no holds either. */
export interface WorkItem {
  id: string; change_id?: string; issue_ref: string | null; title: string; origin_repo: string | null; label: string; reason: string | null; lowered?: Lowered | null;
  folder?: string; // as RunRow.folder
  /** The items that hold a NOT PROVEN latest attempt's label (kind and raw line, the server's holdingItems); null on any other label or an older server. */
  holds?: HoldRef[] | null;
  /** The list it is on, decided by the server (routes/work.ts waitingOf); waiting says on what and why in one sentence, null when it waits on nobody; ack is who marked the newest attempt as seen. */
  bucket: Exclude<WorkBucket, "all">; waiting?: { on: string; why: string } | null; ack?: { by: string; at: string } | null; pr?: WorkPr | null; attempts: number; cost_usd_total: number | null; latest: WorkLatest; /** the attempt the work is told by: the merged one, whatever a later one did; absent on an older server */ shown?: { source_id: string; run_id: string }; runs: WorkAttempt[];
  /** The engine's four lines for a finished run (rows of the page only), and the odd thing about it (an edited record, a pause, refused requests). */
  lines?: ResultLines | null; odd?: Odd | null; app: AppRef | null; trust: "not_trusted" | null;
  /** The queue holds it for a person (held, unknown) or comes back to it by itself (not_now). */
  queue?: { ending: "held" | "unknown" | "not_now"; item: string; why: string; since: string; until: string | null } | null;
  /** From the work index (rows of an indexed list): the one state, the proof with its count, who asked, and when it last changed. */
  state?: PieceState; closed_because?: ClosedBecause | null; proof?: WorkProof; asked_by?: string | null; started_at?: string | null; updated_at?: string; state_since?: string; risk?: "high" | "medium" | "low" | null; harm?: "record" | "refused" | "secret" | null; due_at?: string | null; goal_id?: string | null;
}
/** The six words of a piece of work (PLAN 5.2), one for one state, everywhere. The six counts add up to all. */
export type PieceState = "queued" | "running" | "waiting" | "ready" | "merged" | "closed";
export type ClosedBecause = "stopped" | "done" | "given_up" | "pr_closed" | "seen";
export type ProofLabel = "verified" | "tested" | "not_proven" | "failed" | "not_checked";
/** sig: whether this Hub checked the signature of the run. missing: on a row whose promises are all met and which is still no pass, what the run names as missing; null when it names nothing, absent on every other row. */
export interface WorkProof { label: ProofLabel; proven: number; total: number; sig?: "checked" | "not_checked"; missing?: string | null }
export type WorkCounts = Record<WorkBucket, number> & { held_deploys?: number; odd?: number };
/** The pieces of work of a period and what they came to: the one count of what was verified. cost_per_verified_usd is what all finished, fully priced work cost over the pieces of it that were verified, cost_per_verified_n says how many. */
export interface WorkResults { since: string | null; pieces: number; ended: number; running: number; verified: number; /** say VERIFIED, with a signature this Hub did not check: not counted as verified */ unchecked: number; spend_usd: number; unpriced: number; cost_per_verified_usd: number | null; cost_per_verified_n: number }
/** Every person, model, runner and repository the store holds (more: the store holds more than it lists). */
export interface Facet { values: { value: string; n: number; name?: string | null }[]; more: boolean }
export type WorkFacets = Record<"actors" | "models" | "runners" | "repos", Facet>;
/** hidden: rows that are not work (a Loki command line recorded as a run); never a run with an issue_ref, a pull request or a receipt. */
/** What this Hub can do from this page (routes/work.ts WorkCaps): act routes registered and the caller on this machine, the queue on, and for one
 *  attempt whether its repository folder is on this machine (null: not asked). Absent on an older server: every control is drawn as before. */
export interface WorkCaps { assigned_goals?: boolean; local_goal_consent?: boolean; act: boolean; queue: boolean; repo_local: boolean | null; /** this viewer may start something from this page; absent on an older server */ start?: boolean; /** when start is false: one line that says who can */ start_who?: string | null }
/** total and runs: the pieces of work this list holds and the runs behind them, over every page; next_cursor: where the next page starts, null at the end. goals: the long goals of this list
 *  (first page). facets: first page. checking: the Hub is reading pull requests from GitHub right now, so a later answer may differ. */
export interface WorkResponse {
  work: WorkItem[]; goals?: GoalRow[]; counts: WorkCounts; results?: WorkResults; total: number; runs?: number; next_cursor: string | null; facets?: WorkFacets; checking?: boolean;
  hidden: { count: number; examples: string[] }; caps?: WorkCaps;
}
/** GET /v1/work/:id: one piece of work by any attempt's change id, with every attempt and the caps. */
/** What this Hub can do (the caps GET /v1/work sends), read from the smallest list. Null from an older server that sends none. */
export const getWorkCaps = (): Promise<WorkCaps | null> => getWorkIndex({ state: "running", limit: 1 }).then((w) => w.caps ?? null);
export interface WorkGoalAssignmentLink {
  program_id: string; checkout: string; repo: string; item_id: string; assignment_sha256: string;
  change_id: string; source_id: string; run_id: string;
}
export const getWorkItem = (id: string, fresh = false): Promise<{ work: WorkItem; caps?: WorkCaps; checking?: boolean; goal_assignment_link?: WorkGoalAssignmentLink }> => get(`/v1/work/${encodeURIComponent(id)}`, { fresh });
export interface RequestedGoal {
  item_id: string; request_ref: string; repo: string; project: string; title: string;
  repo_key?: string;
  receiver?: GoalReceiverOffer | null;
  dependency?: { read_only: true; state: "required" | "confirmed" | "unconfirmed" };
  created_at: string; updated_at: string;
  phase: "queued" | "claimed" | "accepted" | "planning" | "approved" | "resuming" | "executing" | "committed" | "settled" | "reconcile" | "cancelled";
  agreement: { metric: string; baseline: number; direction: "increase" | "decrease"; target: number; window_seconds: number };
  agreement_sha256: string;
  observer_configured: boolean;
  rehearsal_delivery?: { scope: "rehearsal"; item_id: string; request_ref: string; agreement_sha256: string;
    stages: { environment: "preview" | "staging"; recorded_at: string; receipt_sha256: string }[] };
  outcome_history?: { scope: "rehearsal"; environment: "preview" | "staging"; state: "met" | "missed"; generation: number;
    value: number; samples: number; observed_at: string; expires_at: string; prior_misses: number;
    agreement_sha256: string; evidence_sha256: string };
  rehearsal_evidence?: { agreement_sha256: string; evidence_sha256: string; installation_sha256: string;
    release_sha256: string; deployed_at: string;
    incident?: { state: "awaiting_observation" | "target_restored"; miss_sha256: string; missed_at: string;
      repair_sha256: string; reported_at: string; restored_sha256?: string; restored_at?: string } };
}
export function getRequestedGoals(pins?: { item: string; request: string } | { cursor: string }): Promise<{ requests: RequestedGoal[]; limited: boolean; next_cursor?: string | null }> {
  const query = pins ? "?" + new URLSearchParams(pins).toString() : "";
  return get(`/v1/work/assigned-requests${query}`, { fresh: true });
}
export interface WorkQuery { bucket?: WorkBucket; repo?: string | null; q?: string; include_hidden?: boolean; runner?: string; actor?: string; model?: string; since?: string; label?: string; limit?: number; cursor?: string }
/** GET /v1/work. */
export function getWork(w: WorkQuery = {}): Promise<WorkResponse> {
  const q = new URLSearchParams();
  if (w.bucket) q.set("bucket", w.bucket);
  if (w.repo) q.set("repo", w.repo);
  if (w.q && w.q.trim()) q.set("q", w.q.trim());
  if (w.include_hidden !== undefined) q.set("include_hidden", w.include_hidden ? "1" : "0");
  for (const k of ["runner", "actor", "model", "since", "label", "cursor"] as const) if (w[k]) q.set(k, w[k]!);
  if (w.limit) q.set("limit", String(w.limit));
  const s = q.toString();
  return get<WorkResponse>(`/v1/work${s ? `?${s}` : ""}`);
}
/** What the list of work is asked for by state, sort and direction (GET /v1/work, answered from the work index). */
export type WorkSort = "updated" | "started" | "cost" | "attempts" | "age" | "risk";
export interface WorkIndexQuery { state?: PieceState | "all"; sort?: WorkSort; dir?: "asc" | "desc"; repo?: string | null; person?: string | null; proof?: ProofLabel | null; q?: string; since?: string; include_hidden?: boolean; limit?: number; cursor?: string | null }
export interface WorkIndexResponse { work: WorkItem[]; /** open goals that change one repository; unread: goals that could not be compared */ goal_overlaps?: { shared: { repo: string; goals: { program_id: string; goal: string }[] }[]; unread: number }; /** by state, under the filters but the state: all is their sum */ states: Record<PieceState | "all", number>; total: number; next_cursor: string | null; hidden: { count: number }; facets?: { repos: { value: string; n: number }[]; people: { value: string; n: number }[] }; checking?: boolean; caps?: WorkCaps }
const indexQs = (w: WorkIndexQuery): string => {
  const q = new URLSearchParams({ state: w.state ?? "all" });
  for (const k of ["sort", "dir", "repo", "person", "proof", "since", "cursor"] as const) if (w[k]) q.set(k, w[k]!);
  if (w.q && w.q.trim()) q.set("q", w.q.trim());
  if (w.include_hidden !== undefined) q.set("include_hidden", w.include_hidden ? "1" : "0");
  if (w.limit) q.set("limit", String(w.limit));
  return q.toString();
};
export const getWorkIndex = (w: WorkIndexQuery = {}): Promise<WorkIndexResponse> => get<WorkIndexResponse>(`/v1/work?${indexQs(w)}`);
/** The filtered list as CSV text, every piece the filters keep, in the order asked. */
export async function getWorkCsv(w: WorkIndexQuery = {}): Promise<string> {
  const r = await fetch(`${base()}/v1/work?${indexQs({ ...w, cursor: null, limit: undefined })}&format=csv`, { headers: authHeaders() });
  await failIfNotOk(r);
  return r.text();
}
/** Two states share one header and one access check, after both reads have finished. */
export const downloadWorkCsv = (q: WorkIndexQuery, states: readonly (PieceState | "all")[]): Promise<void> => saveExport("work.csv", async () => {
  const [first, ...rest] = await Promise.all(states.map((state) => getWorkCsv({ ...q, state })));
  return new Blob([first!, ...rest.map((t) => t.slice(t.indexOf("\n") + 1))], { type: "text/csv" });
});
/** Mark a piece of work as seen, pinned to the attempt on screen. Older servers refuse the exact form. */
export const ackWork = (id: string, runId: string, sourceId?: string): Promise<{ ok: boolean; by: string; at: string }> =>
  postJson(`/v1/work/${encodeURIComponent(id)}/ack`, sourceId === undefined ? { run_id: runId } : { attempt: { source_id: sourceId, run_id: runId } });
/** Take the mark back. */
export async function unackWork(id: string, pin?: { source_id: string; run_id: string; by: string; at: string }): Promise<void> {
  const path = `/v1/work/${encodeURIComponent(id)}/ack`;
  if (pin) {
    const { source_id, run_id, by, at } = pin;
    // An older Hub ignores DELETE bodies. It refuses this POST form because it has no top-level run_id.
    await postJson(path, { attempt: { source_id, run_id }, undo: { by, at } });
    return;
  }
  await failIfNotOk(await write(`${base()}${path}`, { method: "DELETE", headers: authHeaders() }));
}

/** One thing that holds the label (holds is always true here), with the named file's change between the run's base and head: at most 200 lines and 20 kB. */
export interface CheckDiff { added: number; removed: number; truncated: boolean; lines: string[] }
/** An item that holds the label, as the work list and the run read it: its kind and the receipt's own line. */
export interface HoldRef { kind: string; raw: string }
/** id and raw: the decisions route's item id and the receipt's own line (absent from an older server). A check that did not run carries what the run
 *  recorded: cmd (the command), cwd (the folder it runs in, when its name pins one) and why (why it did not run); null when not recorded. */
export interface CheckItem { id?: string; kind: string; class?: string; plain: string; file: string | null; raw?: string; holds: true; diff: CheckDiff | null; cmd?: string | null; cwd?: string | null; why?: string | null; /** the model's advice (next, can_another_run_help, why); read with lib/model.ts adviceOf */ advice?: unknown }
/** items_cut: items past the route's cap of 200 that also hold the label but are not listed. Only the first 20 named files carry a diff. */
export interface RunChecks { items: CheckItem[]; items_cut?: number; disclosed: { count: number; groups: { kind: string; plain: string; count: number }[] } }
/** GET /v1/runs/:source/:run/checks. */
export const getRunChecks = (source: string, run: string): Promise<RunChecks> => get<RunChecks>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/checks`);

/** One live preview made of a run's build (GET /v1/runs/:source/:run/previews). label is null when this machine did not sign its state. */
export interface Preview {
  id: string; state: string; signed: boolean; label: string | null; proven: boolean; why: string; host: string; url: string;
  health: { status: string; code: string }; database: boolean; commit: string; created_at: string; removed_at: string | null;
}
export const getPreviews = (source: string, run: string): Promise<{ previews: Preview[] }> => get<{ previews: Preview[] }>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/previews`);

/** Whether the run's branch merges into its target, from the run's merge-state.json (branch_merges) or the receipt's pr_base.branch_merges. */
export interface MergeState { state: boolean | "unknown"; target: string; conflicts: string[]; behind: number | null }
// Optional: today's server does not send it, and null means neither source recorded it.
export interface RunDetail { merge?: MergeState | null; delivery?: Delivery | null; holds?: HoldRef[] | null; /** the intake event's continued_from.continues (read with lib/model.ts continuesOf) */ continued_from?: { continues?: unknown } | null }
/** Where the work is and how it reaches a pull request: the run's branch, why no pull request was opened (the receipt's own words, null when it
 *  opened or the run did not say), and the command that publishes the run from a terminal. */
export interface Delivery { branch: string | null; pr_url: string | null; not_opened: string | null; publish_command: string; published?: { url: string; draft: boolean; at: string | null } | null }
/** POST /v1/runs/:source/:run/publish {}: runs the installed loki's publish command in the run's checkout (loopback, owner or approver). On success
 *  pr_url is the pull request it opened. Refusals: pr_exists, run_not_finished, no_receipt, repo_not_local, busy, publish_failed, publish_unconfirmed. */
const publishPath = (source: string, run: string) => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/publish`;
export interface RunPublication {
  source_id: string;
  run_id: string;
  receipt_sha256: string | null;
  state: "ready" | "published" | "unconfirmed";
  pr_url?: string;
  can_reconcile?: true;
}
export const getRunPublication = (source: string, run: string): Promise<RunPublication> => get(publishPath(source, run), { fresh: true });
export const reconcileRunPublication = (source: string, run: string, receipt_sha256: string): Promise<RunPublication> =>
  postJson(`${publishPath(source, run)}/reconcile`, { receipt_sha256 });
export const publishRun = (source: string, run: string, receipt_sha256: string): Promise<{ ok: true; pr_url: string; command: string }> =>
  postJson(publishPath(source, run), { receipt_sha256 });

/** One row of the runner registry (server routes/runners.ts RunnerRow). A reporting runner has identity "reported" and an rn_ id; runs no report
 *  claimed are grouped by source as one "unnamed runner (older Loki)" row (identity "none", id source:<16 hex>, kind "unknown"). capacity and holding
 *  are a queue runner's only. state: live (heard within live_s), quiet (within gone_s), gone (older; only a gone runner can be forgotten, and a gone pod, container or CI runner is forgotten by itself). */
export type RunnerState = "live" | "quiet" | "gone";
export interface Runner {
  id: string; name: string; kind: "cli" | "queue" | "ci" | "unknown" | string; version: string | null; running: number; capacity: number | null; holding: number | null;
  last_heard_at: string; state: RunnerState; version_behind: boolean; source: string | null;
  /** reported: live reports; recorded: from its runs' run.started only; local: this Hub's own machine; none: no identity reported (RELEASE C). */
  identity: "reported" | "recorded" | "local" | "none";
  where?: string | null; pool?: string | null; repos?: string[]; runs_total?: number; last_run_at?: string | null; // RELEASE C; absent on an older server
  /** what a runner that takes no work waits for, and since when; absent on an older server */
  waits?: "sign_in" | null; waits_since?: string | null;
}
export interface RunnersResponse { runners: Runner[]; thresholds: { live_s: number; gone_s: number }; hidden_gone?: number; /** of the runners matching every filter but the state; absent on an older server */ counts?: { live: number; quiet: number; gone: number }; /** the version "behind" is compared with */ newest_version?: string | null }
export interface RunnerKeyRow { id: string; name: string; kid: string; state: "claimed" | "trusted" | "revoked"; state_at: string | null }
export const getRunnerKeys = (): Promise<{ keys: RunnerKeyRow[] }> => get("/v1/runners/keys");
/** GET /v1/queue/stats: the owner gets states, a scoped sign-in gets the two numbers at the top. */
export const getQueueStats = (): Promise<{ states?: { queued?: number; leased?: number }; queued?: number; leased?: number; halted?: boolean }> => get("/v1/queue/stats");
/** GET /v1/runners, with the RELEASE C filters (state, repo, kind, where, pool, version, q, include_gone=1); an older server ignores them. */
export const getRunners = (f: Readonly<Record<string, string | undefined>> = {}): Promise<RunnersResponse> => {
  const q = new URLSearchParams(); for (const [k, v] of Object.entries(f)) if (v) q.set(k, v);
  const s = q.toString(); return get<RunnersResponse>(`/v1/runners${s ? `?${s}` : ""}`);
};
/** DELETE /v1/runners/:id: forget a gone runner (owner only; 409 runner_not_gone, 400 unnamed_runner, 403 owner_only). The route reads a JSON content type. */
export async function forgetRunner(id: string): Promise<{ ok: true; forgotten: string }> {
  const res = await write(`${base()}/v1/runners/${encodeURIComponent(id)}`, { method: "DELETE", headers: authHeaders({ "content-type": "application/json" }) });
  await failIfNotOk(res);
  return (await res.json()) as { ok: true; forgotten: string };
}

// ---- Decisions on a finished run (server routes/decisions.ts). A person decides each item that holds TESTED, then marks the pull request ready. ----
const runPath = (source: string, run: string, tail: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/${tail}`;
export type Decision = "fair" | "not_fair";
/** One item that holds the label on the run's current receipt, with its latest decision on that receipt (null: not decided on this receipt). */
export interface Dispute { owner: string; status: "open" | "resolved" | "historical"; resolved_by_decision: number | null; evidence: { receipt_sha256: string; href: string } | null }
export interface DecisionItem { dispute?: Dispute; id: string; kind: string; plain: string; file: string | null; raw: string; decision: Decision | null; decided_by: string | null; decided_at: string | null; note: string | null; advice?: unknown }
/** One recorded decision, newest first. stale: it applied to an earlier receipt than the run's current one. */
export interface DecisionRecord { dispute?: Dispute; id: number; item_id: string; item_kind: string; item_file: string | null; decision: Decision; note: string | null; by: string; at: string; receipt_sha256: string; stale: boolean }
export interface ReadyRecord { by: string; at: string; pr_url: string; head_sha: string; comment_posted: boolean; status_set: boolean }
/** GET /v1/runs/:source/:run/decisions. decidable: finished, labelled TESTED, with a sealed receipt. */
export interface RunDecisions { source_id: string; run_id: string; display_label: string | null; decidable: boolean; receipt_sha256: string | null; pr_url: string | null; items: DecisionItem[]; all_fair: boolean; decisions: DecisionRecord[]; ready: ReadyRecord | null; /** why the work cannot be sent back: a new start would open a second pull request */ no_send_back?: string }
export const getDecisions = (source: string, run: string): Promise<RunDecisions> => get<RunDecisions>(runPath(source, run, "decisions"), { fresh: true });
/** The retry route's request the server returns with a not_fair decision. note_carried: the new run gets the note as a direction. */
export interface RetryRequest { method: "POST"; path: string; headers: Record<string, string>; body: { note?: string }; note: string; note_carried: boolean }
export interface DecisionResult { ok: true; existing: boolean; decision: Omit<DecisionRecord, "stale">; all_fair: boolean; retry?: RetryRequest; no_send_back?: string }
/** POST /v1/runs/:source/:run/decisions { item, decision, note?, receipt_sha256? }. item is the item's id. */
export const postDecision = (source: string, run: string, item: string, decision: Decision, note?: string, receipt?: string | null): Promise<DecisionResult> =>
  postJson(runPath(source, run, "decisions"), { item, decision, ...(receipt ? { receipt_sha256: receipt } : {}), ...(note && note.trim() ? { note: note.trim() } : {}) });
export interface ReadyResult { ok: true; existing: boolean; pr_url: string; was_draft?: boolean; comment_posted: boolean; status_set: boolean; by?: string; at?: string }
/** POST /v1/runs/:source/:run/ready {}: every item fair, the policy allows it, a pull request exists. Refusals: role_cannot_approve, not_ready_for_review, not_all_fair, no_pull_request, ... */
export const markReady = (source: string, run: string, receipt?: string | null): Promise<ReadyResult> => postJson(runPath(source, run, "ready"), receipt ? { receipt_sha256: receipt } : {});
/** Send the work back along the run's own retry route with the note from the decision. */
export async function sendBack(retry: RetryRequest): Promise<StartAck> {
  if (retry.method !== "POST" || !RETRY_PATH.test(retry.path)) throw new HttpError(400, "The server did not return a retry request for this run, so nothing was sent.");
  return postRetry(retry.path, retry.body ?? {});
}

// ---- Steering a running run (server routes/steer.ts, loopback only). ----
/** The CLI's own cap (server STEER_TEXT_MAX), counted in characters as the server counts them (code points). */
export const STEER_MAX = 2000;
export const steerLength = (s: string): number => [...s].length;
export interface SteerFeedItem { kind: "direction" | "stop_after_step"; id?: string; at: string; actor: string; status: string; line: string; why?: string; applied_at?: string; stage?: string | null; rev?: number; chars?: number; preview?: string; still_in_inbox?: boolean; /** a kept remark: status is kept, started or dropped; whether this caller may start it now, and the work it became */ can_start?: boolean; work?: string | null }
/** GET /v1/runs/:source/:run/steer. why_not: run_not_running, too_late, wall_frozen, direction_pending or read_only. */
export interface SteerState { feed: SteerFeedItem[]; can_steer: boolean; why_not: string | null; can_stop_after_step: boolean; /** a remark sent now is kept for after this run */ can_keep?: boolean }
export const getSteer = (source: string, run: string): Promise<SteerState> => get<SteerState>(runPath(source, run, "steer"));
export interface SteerResult { ok: true; id: string; rev: number; status: string; deduped?: boolean; chars?: number; applies?: string; feed: string }
/** POST /v1/runs/:source/:run/steer { text, request_id? }: 202 received; one direction may wait at a time (409 direction_pending). */
export const postSteer = (source: string, run: string, text: string, requestId?: string): Promise<SteerResult> => postJson(runPath(source, run, "steer"), { text, ...(requestId ? { request_id: requestId } : {}) });
/** POST /v1/runs/:source/:run/stop-after-step {}: the run stops at its next stage boundary and completes as CANCELLED. */
export const stopAfterStep = (source: string, run: string): Promise<{ ok: true; status: string; effect: string; deduped?: boolean }> => postJson(runPath(source, run, "stop-after-step"), {});

// ---- Contract before spending (server routes/contract.ts, loopback only). ----
export interface ContractOptions { provider?: string; model?: string; budget?: string; roles?: RoleModels }
export interface ContractLine { line: string; source: "issue" | "task" | "contract" | string }
export interface ContractMerges { state: "yes" | "no" | "unknown"; action: string; target: string | null; line: string | null }
/** source: "history" for runs in this repository, "other-projects" for runs of the same size elsewhere; runs: how many it was measured from. */
export interface ContractEstimate { usd_low: number; usd_high: number; minutes: number | null; source: string; runs?: number; size?: "large" }
/** POST /v1/contract and GET /v1/contract/:id: the dry run's contract, kept for 24 hours under id. command is the planned `loki start` line. */
export interface ContractView {
  ok: true; id: string; created_at: string; expires_at: string; input: string; repo: string; options: ContractOptions; command: string;
  acceptance: ContractLine[]; merges: ContractMerges | null; estimate: ContractEstimate | null; cannot: string[]; raw: Record<string, unknown>; state: "ready" | "starting" | "started";
}
/** POST /v1/contract { input, repo?, new_app?, options? }: only those keys; options only provider, model, budget, roles. A failed dry run is a 422 with the reason. */
export const previewContract = (input: string, repo: string | undefined, options: ContractOptions = {}, new_app?: string): Promise<ContractView> =>
  postJson("/v1/contract", { input, ...(repo ? { repo } : {}), ...(new_app ? { new_app } : {}), ...(Object.keys(options).length ? { options } : {}) });
/** POST /v1/contract/:id/start {}: starts exactly the previewed plan through POST /v1/start. */
export const startContract = (id: string, signal?: AbortSignal, requestId?: string): Promise<{ ok: true; pid: number; command: string; contract_id: string; already_started?: boolean }> =>
  sendJson("POST", `/v1/contract/${encodeURIComponent(id)}/start`, requestId ? { request_id: requestId } : {}, signal);
export const readStartContract = (id: string): Promise<{ state: ContractView["state"]; start?: StartAck }> =>
  get(`/v1/contract/${encodeURIComponent(id)}`, { fresh: true });

/** True when a call failed because this control service does not serve the route (an older server). */
export const notServed = (e: unknown): boolean => e instanceof HttpError && (e.status === 404 || e.status === 405) && !e.code;

// ---- Open issues of one repository and a start of several (server repos.ts and routes/start.ts, loopback only). ----
/** GET /v1/repos/issues row. leased_by is set only while a run holds the issue (live); starting while this Hub is starting a run of it (no lease yet);
 *  covered_by_pr when an open Loki pull request covers it. */
export interface IssueRow { number: number; title: string; url: string; labels: string[]; updated_at: string | null; covered_by_pr: boolean; live: boolean; starting?: boolean; leased_by: { run_id: string; host_id: string; expires_at: string } | null; last_run: string | null }
/** A folder on this machine that ran Loki on the repository and that the start route takes for where "checkout": its id and folder name (no path). */
export interface IssueCheckout { id: string; name: string; last_seen: string | null }
/** prs_checked false: gh could not list the open pull requests, so covered_by_pr is false on every row and the start route refuses until it can.
 *  truncated: GitHub has more open issues than the list shows. can_start false: this machine cannot start runs of the repository yet (cannot_start_why
 *  says why). Older servers send none of the last four, which reads as: not cut, can start, no folders. */
export interface IssuesResponse { repo: string; key: string; prs_checked: boolean; issues: IssueRow[]; truncated?: boolean; can_start?: boolean; cannot_start_why?: string | null; checkouts?: IssueCheckout[] }
/** The browser's own text for a request that never reached the service ("Failed to fetch", "Load failed") becomes a sentence a person can act on. */
const unreachable = (e: unknown, what: string): unknown => (e instanceof TypeError ? new Error(`Could not reach the Loki service. Check that it is running (loki dashboard). ${what}`) : e);
export const getRepoIssues = (repo: string, fresh = false): Promise<IssuesResponse> => get<IssuesResponse>(`/v1/repos/issues?repo=${encodeURIComponent(repo)}`, { fresh }).catch((e: unknown) => { throw unreachable(e, "Then refresh."); });
/** POST /v1/repos/start-issues body. checkout (a 16-hex source id) only with where "checkout". per_run_usd is each run's own cap; absent means no cost cap. */
export interface StartIssuesBody { repo: string; numbers: number[]; where: "managed" | "checkout"; checkout?: string; per_run_usd?: number; parallel: number; request_id?: string; /** tries for each issue; absent: one */ tries?: number }
/** One issue's answer; a leased issue also names the run that holds it (run_id) and its lease's end (until). */
export type IssueRunReference = { number: number; state: "pending" | "missing" | "ambiguous" } | { number: number; state: "exact"; source_id: string; run_id: string };
export interface IssueAnswer { number: number; status: "started" | "skipped" | "refused" | "queued"; reason: string | null; code: "in_flight" | "leased" | "covered_by_pr" | null | string; run_id?: string; item_id?: string; until?: string }
/** A local batch may report per-issue run evidence. A queued batch reports item identities until a worker starts. */
export type StartIssuesResult = { ok: true; client_request_id?: string; pid?: number; command?: string; batch?: string | null; poll?: string; issue_runs?: IssueRunReference[]; issues: IssueAnswer[] } | { ok: false; client_request_id?: string; error: string; issues: IssueAnswer[] };
export type IssueStartReceipt = { state: "unconfirmed" } | {
  state: "accepted" | "refused"; mode: "local" | "queued"; issue_batch: { issues: IssueAnswer[]; poll?: string };
  /** Accepted local receipts may link exact retained runs independently of the process watch. */
  issue_runs?: IssueRunReference[];
};
export const getIssueStartReceipt = (id: string, repo: string): Promise<IssueStartReceipt> =>
  get(`/v1/start-receipts/${encodeURIComponent(id)}?issues=${encodeURIComponent(repo)}`, { fresh: true });
/** Exact issue binding from the tenant and repository scoped queue item. Older Hubs omit it. */
export function getQueuedIssueRun(id: string): Promise<IssueRunReference | null> {
  return get<{ item: { id: string }; issue_run?: IssueRunReference }>(`/v1/queue/items/${encodeURIComponent(id)}`, { fresh: true }).then((r) => r.item?.id === id ? r.issue_run ?? null : null);
}
/** Said when the start request may have reached the service but its answer did not come back. */
export const START_UNREACHABLE = "Runs may have started: refresh to see.";
/** A 409 that lists the issues is an answer (each one skipped or refused with its reason), not a failure; every other refusal throws HttpError. A
 *  request that cannot reach the service throws a plain sentence that says runs may have started. */
export async function startIssues(body: StartIssuesBody): Promise<StartIssuesResult> {
  let res: Response;
  try { res = await write(`${base()}/v1/repos/start-issues`, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) }); } catch (e) { throw unreachable(e, START_UNREACHABLE); }
  if (res.status === 409) {
    const j = (await res.clone().json().catch(() => null)) as { error?: unknown; issues?: unknown; client_request_id?: string } | null;
    if (j && Array.isArray(j.issues)) return { ok: false, client_request_id: j.client_request_id, error: typeof j.error === "string" ? j.error : "nothing was started", issues: j.issues as IssueAnswer[] };
  }
  await failIfNotOk(res);
  return (await res.json()) as StartIssuesResult;
}

// ---- The app proof of a run and the page anyone can read (server routes/proof_page.ts, #925). ----
export type LineState = "shown" | "not_shown" | "not_runnable";
export interface ProofResult { state: LineState; reason: string; transcript: string | null; video: string | null; video_kept_back: boolean }
export interface ProofLine { n: number; line: string; state: LineState; reason: string; here: ProofResult; live: ProofResult | null }
export interface AppProofView { app: string; run_id: string; made_at: string; commit: string | null; label: string; label_version: string | null; unproven: string | null; live_url: string | null; lines: ProofLine[]; /** null: the safety list was not run; missing on a page made before 13.1 */ safety?: { open: number; accepted: { what: string; reason: string; on: string }[] } | null }
/** current: the page says what this run's proof says now. problem: why the proof cannot be relied on, so no page is made from it. videos: how many were recorded. reach: whether the page's address answers on other machines. */
export interface AppProofAnswer { proof: AppProofView | null; problem: string | null; videos: number; page: { id: string; path: string; run_id: string; videos: boolean; shared_at: string; current: boolean; withheld: boolean } | null; reach: "this_computer" | "network" }
export const getAppProof = (source: string, run: string): Promise<AppProofAnswer> => get<AppProofAnswer>(runPath(source, run, "app-proof"));
export const shareAppProof = (source: string, run: string, videos: boolean): Promise<AppProofAnswer> => sendJson("POST", runPath(source, run, "app-proof/page"), { videos });
export const unshareAppProof = (source: string, run: string): Promise<AppProofAnswer> => sendJson("DELETE", runPath(source, run, "app-proof/page"), {});


// ---- The engine's four lines for a piece of work, and what the server says a person can do about it (13.5.0 contract, server S/result_lines.ts, routes/needs.ts). ----
export type Who = "you" | "loki" | "nobody";
export interface ResultLines {
  label: string; sig?: "checked" | "not_checked"; done: string; left: string; who: Who; next: string; command: string | null;
  left_items: { id: string; what: string; question: string | null; raw: string }[]; left_raw: string | null; left_count: number; can_rerun: boolean;
  ended: "finished" | "stopped" | "not_started" | "unfinished";
  /** one row per number the work was asked to reach, from the run's record; empty when it named none */
  numbers?: { asked: string; before: string; after: string; verdict: "met" | "within_spread" | "not_met" | "not_measured"; said: string }[];
  numbers_worse?: string[];
  /** The server's one answer for the whole piece of work: the next step is nothing; and how the work reaches the repository. Absent on an older server. */ nothing?: boolean;
  no_open?: { code: string; say: string } | null; delivery?: DeliverySay;
}
export interface DeliverySay { state: "merged" | "closed" | "open" | "none" | "unchanged" | "unknown"; url: string | null; at: string | null; say: string; can_open: boolean }
export interface AppRef { name: string; folder: string }
export interface Odd { kind: "edited" | "paused" | "refused"; say: string; record?: "edited" | "unsigned"; places?: string[] }
export interface HostAsk { host: string; name: string; said: boolean; say: string; actions: NeedAction[] }
export interface NeedAction {
  id: "narrow" | "first_a" | "first_b" | "keep_both" | "go_on" | "stop" | "start_again" | "put_back" | "ask_again" | "accept" | "roll_back" | "not_trusted" | "open_pr" | "open" | "seen" | "continue" | "wrong_call" | "leave_out" | "put_staging" | "put_live" | "put_batch_live" | "take_back" | "open_app" | "off" | "on" | "run_once" | "pass_anyway" | "merge_one" | "unmerge_one" | "allow_alone" | "approve_note" | "drop_note" | "tool_done" | "tool_not_done" | "repair" | "yes_host" | "no_host" | "back_host"; label: string; primary: boolean; method: "POST" | "DELETE" | "LINK"; path: string;
  body: Record<string, unknown> | null; ask: { name: string; label: string; required: boolean }[]; confirm: string | null; instead: string | null;
}
/** The four lines, the odd thing and the actions the server sent for one run; lines is null for a run that has not ended. */
export type WorkDeploymentReference = { repo: string; id: string; target: string; environment: ShipEnvironment; commit: string };
export const getResult = (source: string, run: string, fresh = false): Promise<{ lines: ResultLines | null; odd: Odd | null; stand_in?: HostAsk | null;
  actions: NeedAction[]; deployment_history?: { source_id: string; run_id: string; deployments: WorkDeploymentReference[] } }> =>
  get(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/result`, { fresh });
/** Only Live can reconcile an uncertain deployment decision. The separate,
 * step-scoped /delivery/undo action also uses take_back and stays independent. */
export function deploymentDecisionReceipt(answer: unknown, original: string) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return;
  const { ok, expected_deploy, result_deploy, say, waits } = answer as Record<string, unknown>;
  if (ok !== true || expected_deploy !== original || !deploymentId.test(original) ||
      typeof result_deploy !== "string" || result_deploy === original || !deploymentId.test(result_deploy) ||
      typeof say !== "string" || !say.trim() || (waits !== undefined && typeof waits !== "boolean")) return;
  return { result_deploy, say, waits: waits === true };
}

export function deploymentReview(a: NeedAction) {
  const { repo, target, environment, expected_deploy, gitops_move } = a.body ?? {};
  const accept = a.id === "accept";
  const rollback = a.id === "roll_back" || (a.id === "take_back" && a.path !== "/v1/ship/delivery/undo");
  let path: string;
  try { path = new URL(a.path, "https://hub.invalid").pathname; } catch { return null; }
  if (!accept && !rollback && expected_deploy === undefined && gitops_move === undefined &&
      !/^\/v1\/ship\/(?:accept|rollback)\/*$/.test(path)) return undefined;
  if (a.method !== "POST" || !(accept || rollback) || a.path !== (accept ? "/v1/ship/accept" : "/v1/ship/rollback") ||
      typeof repo !== "string" || !repo.trim() || repo.includes("|") ||
      typeof target !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(target) ||
      (environment !== "preview" && environment !== "staging" && environment !== "production") ||
      typeof expected_deploy !== "string" || !deploymentId.test(expected_deploy) ||
      (gitops_move !== undefined && gitops_move !== expected_deploy)) return null;
  return { repo, target, environment, expected_deploy, gitops: gitops_move !== undefined };
}
/** Take one action the server offered: POST its path with its body and what the page asked for; resolves with the sentence to show. A LINK is opened by the page, never here. */
export async function doAction(a: NeedAction, asked: Record<string, string>): Promise<string> {
  if (deploymentReview(a) !== undefined)
    throw new Error("Open Live and review the original deployment before deciding.");
  if (a.method === "LINK") return "";
  if (a.method === "POST" && /^\/v1\/work\/[^/]+\/ack$/.test(a.path) && !a.body?.attempt)
    throw new Error("This Hub did not identify the source of the attempt. Open the current work before marking it.");
  const body = { ...(a.body ?? {}), ...asked };
  if (a.method !== "DELETE" && RETRY_PATH.test(a.path)) {
    const j = await postRetry(a.path, body);
    return j.deduped ? "The Hub confirmed the original retry request. Check the run for its current state." : j.say ?? "Retry request accepted.";
  }
  const j = await sendJson<{ say?: string; message?: string; ok?: boolean }>(a.method === "DELETE" ? "DELETE" : "POST", a.path, body); // an action that names no method is a POST
  return j.say ?? j.message ?? "Done.";
}

// ---- What waits on the person who is signed in (server routes/needs.ts, #959). ----
export type NeedKind = "question" | "approval" | "hold";
export interface Need {
  id: string; kind: NeedKind; title: string; about?: string; repo: string | null; why: string; at: string | null; link: string; run: { source_id: string; run_id: string } | null;
  question: QuestionCard | null; items: { id: string; plain: string; file: string | null; receipt_sha256?: string }[]; pr_url: string | null; goal: { program_id: string; repo: string; run_id: string | null; lines: string[] } | null;
  lines?: ResultLines | null; /** the proof its row in Work shows */ proof?: WorkProof; actions?: NeedAction[]; /** a host that needs a yes before the run can go on there */ stand_in?: HostAsk; odd?: Odd | null; steps: string[]; app: AppRef | null;
  /** recurring jobs this card is about, each with its own buttons, and old schedules that became none */ jobs?: { id: string; name: string; repo: string; when: string; what: string; note: string | null; actions: NeedAction[] }[]; left_out?: { repo: string; name: string; why: string }[];
  /** the stored reading of a finished run (routes/needs.ts riskOf); null when the run has none: no reading is never "routine" */ risk?: RiskView | null;
  /** The group it stands in, the one order of the queue (server needsQueue); repeats of one cause in one repository are one row that stands for that many, with its members. */
  group?: NeedGroup; cause_key?: string | null; repeats?: number; members?: { id: string; title: string; at: string | null; run_id?: string; source_id?: string }[];
  asked_by?: string | null; owner?: string | null; stale?: boolean; due_at?: string | null; /** why it waits, in a few words */ short?: string; promises?: { proven: number; total: number } | null;
  /** what people with write access wrote on the pull request that Loki has not answered; their words, shown as text only */ wrote?: { say: string; text: string };
  /** a standing take starts this again with no press: the sentence that says so */ by_itself?: string | null;
}
export type NeedGroup = "harm" | "questions" | "yes" | "review" | "stopped" | "old";
export const NEED_GROUPS: readonly NeedGroup[] = ["harm", "questions", "yes", "review", "stopped", "old"];
export const GROUP_WORDS: Readonly<Record<NeedGroup, string>> = { harm: "Could cause harm", questions: "Questions", yes: "Waiting for your yes", review: "Ready to review", stopped: "Stopped", old: "Older than 14 days" };
/** How closely a change should be read (server risk_reading.ts). Copied from the engine's reading; the page never decides a tier. */
export interface RiskView {
  tier: "high" | "medium" | "low"; reading: "look" | "routine"; reasons: string[]; look: { path: string; line: number | null; why: string; href: string | null }[]; not_checked: string[]; kind: string;
  record: { kind: string; calls: number; wrong: number }; mine: "too_high" | "too_low" | null; wrong_call: NeedAction;
  /** after the viewer's own "too low": how to always look at that folder; absent on an older server */ protect?: { glob: string; text: string } | null;
}
export interface NeedsAnswer { /** the page of the queue in the server's order over the whole queue, repeats folded, each with its group; absent on an older server */ queue?: Need[]; /** every item of each group (a folded row counts its repeats); they add up to count */ groups?: Record<NeedGroup, number>; /** the one number named Needs you: the badge, the groups and the tile of Montrics */ count?: number; /** the finished changes that have a reading, in the server's order; sent whole on the first page only */ changes?: Need[]; items: Need[]; total: number; next_cursor: string | null; can: { answer: boolean; /** may start work from this page; absent on an older server */ start?: boolean }; others: number; odd?: Need[] }
/** Where a question's address leads (GET /v1/notices/question): waiting, or the sentence that says who answered or that nothing waits. */
export interface QuestionState { state: "waiting" | "answered" | "gone"; by: string | null; at: string | null; say: string }
export const getQuestionState = (source: string, run: string): Promise<QuestionState> => get<QuestionState>(`/v1/notices/question${filterQs({}, { source, run })}`);
export const getNeeds = (cursor: string | null = null, f: { repo?: string | null; person?: string | null } = {}): Promise<NeedsAnswer> => get<NeedsAnswer>(`/v1/needs${filterQs({}, { cursor, repo: f.repo, person: f.person })}`);
/** Many stopped or old pieces of work marked as seen at once, and the same ids put back (the undo). The answer says which were marked and which were not, and why. */
type SeenAttempt = { id: string; source_id: string; run_id: string };
const seenRows = (rows: readonly SeenAttempt[]) => ({ attempts: rows.map(({ id, source_id, run_id }) => ({ id, source_id, run_id })) });
export const markSeen = (rows: readonly SeenAttempt[]): Promise<{ ok: boolean; at: string; marked: SeenAttempt[]; skipped: { id: string; why: string }[] }> => postJson("/v1/needs/seen", seenRows(rows));
export const undoSeen = (rows: readonly SeenAttempt[], at: string): Promise<{ ok: boolean; back: string[] }> => sendJson("DELETE", "/v1/needs/seen", { ...seenRows(rows), at });
/** One action on a long goal (server routes/programs.ts). repo names its folder, because the same goal may be open in two. */
export const actOnGoal = (id: string, verb: "steer" | "answer" | "stop", repo: string, body: object): Promise<{ applies?: string; effect?: string }> => postJson(`/v1/programs/${encodeURIComponent(id)}/${verb}`, { ...body, repo });

// ---- Safety of a run, and what a goal was given leave to do (server routes/safety.ts, trust.ts, grants.ts; shapes as in the 13.3.0 contract) ----
export interface WatchCounts { refused_hosts: number; refused_requests: number; denied_commands: number; credential_reads: number; far_edits: number }
export interface RunSafety {
  trace: { id: string | null; link: string | null };
  agents: { agent_id: string; role: string; acts_for: string; stage: string | null; started: string; ended: string | null }[];
  network: { reached: { host: string; count: number; bytes: number }[]; refused: { host: string; count: number }[]; commands: number; denied: number; sessions: number; log_sha256: string | null; source: "proxy" | "none"; /** all hosts, when the lists are cut to the busiest 20; missing on an older Hub */ reached_total?: number; refused_total?: number; refused_requests?: number };
  watch: { at: string; kind: "counts" | "noted" | "paused" | "stopped"; why: string | null; counts: WatchCounts | null; decided_by: "rule" | "model" | null }[];
  trust: { state: "trusted" | "not_trusted"; why: string | null; by: string | null; at: string | null; withdrawn_note?: string | null };
  /** the run's repository as "owner/name", for a host allowance; null when the run recorded none */ repo: string | null;
  paused: boolean;
  /** ended, and this Hub may start it again */ again: boolean;
  /** every command on the run's record; null: not recorded */
  commands?: { total: number; shown: { at: string; session: string; agent: string | null; text: string; seconds: number | null }[] } | null;
}
export const getRunSafety = (source: string, run: string): Promise<RunSafety> => get<RunSafety>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/safety`, { fresh: true });
/** The facts a run made are withdrawn, and the runs that used them are named. withdrawn and used_by are empty when the run's repository is not on this machine. */
export const distrustRun = (source: string, run: string, why: string): Promise<{ ok?: boolean; withdrawn?: string[]; used_by?: string[] }> => postJson(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/distrust`, { why });
export interface Grant { id: string; org_id: string | null; goal: string; /** the goal in its own words, for the owner on this machine */ goal_words?: string | null; actions: string[]; repos: string[]; targets: string[]; until: string; limit: number; limit_usd: number | null; used: number; used_usd: number; given_by: string; given_at: string; taken_back_at: string | null; taken_back_by: string | null; /** a host row: the reason the person gave, null when it was not kept */ why?: string | null }
export interface GrantBody { goal: string; actions: string[]; repos: string[]; targets: string[]; until: string; limit: number; limit_usd?: number | null; /** how far the answer reaches */ widen?: "this_act" | "this_repository" | "this_goal" }
/** A question Loki asked for a goal that no leave answers yet; ask is the sentence a person reads. */
export interface GrantAsk { action: string; repo: string; target: string | null; at: string; ask: string }
export const listGrants = async (goal?: string): Promise<Grant[]> => { const r = await get<Grant[] | { grants: Grant[] }>(`/v1/grants${goal ? `?goal=${encodeURIComponent(goal)}` : ""}`); return Array.isArray(r) ? r : r.grants ?? []; };
export const listGrantAsks = async (goal: string): Promise<GrantAsk[]> => (await get<{ asked?: GrantAsk[] }>(`/v1/grants?goal=${encodeURIComponent(goal)}`)).asked ?? [];
export const giveGrant = (body: GrantBody): Promise<Grant> => postJson("/v1/grants", body);
export const takeBackGrant = (id: string): Promise<Grant> => postJson(`/v1/grants/${encodeURIComponent(id)}/take-back`, {});

// ---- What Loki knows (server routes/knowledge.ts, #987; this machine's own, so the owner's). ----
export type FactState = "current" | "stale" | "retired";
export interface KnownSource { id: string; name: string; kind: "code" | "code_host" | "tracker" | "documents"; synced_at: string | null; commit: string | null; items: Record<FactState, number>; behind: boolean; note: string | null; owners?: { owner: string; source: string }[] }
export interface KnownDependency { from: string; to: string; kind: string; name: string; path: string; line: number }
export interface KnownSources { sources: KnownSource[]; edges?: KnownDependency[]; unresolved?: KnownDependency[]; events?: { producer: string; consumer: string; project: string; topic: string; observed_at: string; path: string; row: number }[] }
export interface KnownFact { id: string; source: string; kind: string; title: string; text: string; date: string; commit: string | null; url: string | null; path: string | null; state: FactState; why_stale?: string }
/** measured: what `loki knowledge check` counted last on planted cases; null when it never ran here. */
export interface FactsAnswer { facts: KnownFact[]; total: number; next_cursor: string | null; measured: { at: string; stale: { cases: number; served: number }; leaks: { cases: number; served: number } } | null }
export const getKnownSources = (): Promise<KnownSources> => get("/v1/knowledge");
export const getFacts = (f: { source?: string; state?: string; q?: string }, cursor: string | null = null): Promise<FactsAnswer> => get(`/v1/knowledge/facts${filterQs({}, { ...f, cursor })}`);
/** What Loki keeps about one repository: the files of its .loki-knowledge/ folder. text is empty in the list. */
export interface FolderFile { path: string; word: "checked" | "note" | "review"; subject: string; run: string | null; commit: string | null; restsOn: string[]; old: string | null; by: string | null; committed: boolean; text: string; revision?: string }
export const getFolder = (repo: string): Promise<{ notice: string; files: FolderFile[] }> => get(`/v1/knowledge/folder?repo=${encodeURIComponent(repo)}`);
const folderFile = (repo: string, path: string): string => `/v1/knowledge/folder/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`;
export const getFolderFile = (repo: string, path: string): Promise<FolderFile> => get(folderFile(repo, path), { fresh: true });
export const correctFolderFile = (repo: string, path: string, text: string, revision: string): Promise<FolderFile> => sendJson("PUT", folderFile(repo, path), { text, revision });
export const deleteFolderFile = (repo: string, path: string, revision: string): Promise<{ deleted: true }> => sendJson("DELETE", folderFile(repo, path), { revision });
/** Reads one source again, or every one; resolves when it is done, which can take minutes. */
export const syncKnowledge = (source: string | null): Promise<{ results: unknown }> => postJson("/v1/knowledge/sync", source ? { source } : {});

// ---- What was put where, and how it held (server routes/ship.ts, #1016; the records of this machine, so the owner's). ----
export type ShipEnvironment = "preview" | "staging" | "production";
export const deploymentId = /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/;
export interface Standing { target: string; environment: ShipEnvironment; commit: string | null; state: "live" | "held" | "unknown" | "empty"; healthy: boolean; url: string | null; at: string; verified: boolean; rehearsal: boolean; database: string | null; deploy?: string; gitops?: true; controller_required?: boolean; controller_verified?: boolean; controller_observed_at?: string; controller_valid_until?: string; reversal_unconfirmed?: true; reversal_review_id?: string; reversal_blocked_before_write?: true; application_hold?: "authority_changed" | "application_unhealthy" | "reversal_reconciled"; pending_reversal?: { automatic?: true; deployment: string; acceptance: string | null; migration: string }; interrupted_reversal?: { automatic?: true; deployment: string; acceptance: string; migration: string }; accessibility?: KeptAccessibility | null }
// What was watched after a deploy: declared numbers, availability and the kept accessibility reading of one place.
export interface WatchedNumber { name: string; unit: string | null; direction: "max" | "min"; limit: number; value: number | null; state: "within" | "over" | "unknown"; note: string }
export interface Availability { target: number; ratio: number | null; samples: number; window_s: number; state: "met" | "not met" | "unknown"; note: string }
export interface AccessPageFinding { page: string; rule: string; element: string; detail: string }
export interface AccessReading { build: string | null; at: string; pages: { page: string; state: "read" | "not_a_page" | "not_read"; note: string }[]; findings: AccessPageFinding[] }
export interface KeptAccessibility { last: AccessReading; before: AccessReading | null; compared: { build: string | null; new: AccessPageFinding[]; not_compared: string[] } | null; cannot_judge: readonly string[] }
export interface DeployChecks { health: { status: string; url: string | null; note: string }; /** the app proof's own lines on the live address */ lines?: { run_id: string | null; note: string; lines: { n: number; line: string; state: LineState | "not_run"; reason: string }[] }; scripts: { script: string; ok: boolean; note: string }[]; errors: { state: string; note: string; new_errors?: number | null; allowed?: number | null }; numbers?: WatchedNumber[]; availability?: Availability }
/** One line of the ship record. data depends on the kind; every field may be missing on an older line. */
export interface ShipLine {
  /** Exact enrolled repository authority for this signed deployment, including a nondefault port. */
  incident_repo?: string;
  gitops?: { state: "unconfirmed" } | { state: "attempted"; commit: string } |
    { state: "confirmed"; commit: string; build?: string; reported?: { by: string; at: string } };
  id: string; kind: "deploy" | "rollback" | "accept" | "migration_review" | "yes" | "approval" | "database" | "incident" | "program" | "recovery"; at: string; target: string | null; environment: ShipEnvironment | null; commit: string | null; by: string | null; /** its signature holds on this machine */ trusted: boolean;
  data: { automatic?: true; observation?: "matches_before"; acceptance?: string | null; expected_deploy?: string; migration_deploy?: string; end?: string; verified?: boolean; rehearsal?: boolean; provider?: string; statement?: string; checks?: DeployChecks | null; decision?: { action?: string; reason?: string; by?: string } | null; data?: { note?: string } | null; rolled_back?: { automatic_previous_deploy?: string; ok?: boolean; to?: string | null; /** Loki put the earlier files back and cannot see when they run */ unseen?: boolean; data?: { blocked_before_write?: true; waits?: string[]; failed_migration_deploy?: string; note?: string } } | null; /** what accepting did to the data that waited for it */ data_back?: { note?: string } | null; reason?: string; class?: string; note?: string; link?: string; deploy?: string; accepts?: string; rolled_back_deploy?: string; operator_reported_configuration?: string; held_for?: string; finding?: { plain?: string }; withdrawn?: boolean; /** a yes: where it was said (for example slack:U123); present only when the person is a named approver */ via?: string };
}
/** One move or take-back of a change across repositories, as the signed record keeps it (loki-ts/src/ship/program_deploy.ts). A step names the folder it changes; ship is the id of that step's own line. */
export interface ProgramRow { step: string; ship: string | null; end: string }
export interface RecordedProbe {
  service: string; environment: ShipEnvironment; status: "healthy" | "FAILED_HEALTH"; http: number | null; attempts: number; at: string;
  /** Customer examples against this service, separate from HTTP health and signed reports of application effects. */
  customer?: { status: "passed" | "failed" | "unknown"; reads: number };
}
type OutcomeTotals = Record<"expected" | "settled" | "pending" | "failed" | "duplicate" | "unknown", number>;
type RecordedOutcome = { state: "waiting" } | { state: "outstanding" | "observed_clear"; reports_verified: true; observed_at: string; totals: OutcomeTotals };
export interface ShipProgram {
  /** Rehearsal only. The service result does not include a customer outcome. */ effects_required?: true;
  /** Individual responses recorded during this rehearsal. A staging attempt may include only preview checks. */
  phase_health?: RecordedProbe[];
  /** One later observation. The policy flag records permission only. */
  monitoring?: { at: string; state: "healthy" | "degraded" | "held"; sample: number; samples: number; auto_rollback: boolean; checks: RecordedProbe[]; outcome?: RecordedOutcome };
  id: string; kind: "program"; at: string; target: string; environment: ShipEnvironment; by: string | null; trusted: boolean;
  data: { program: string; composite_sha256?: string; release_sha256?: string; order: string[]; moved: ProgramRow[]; rolled_back: ProgramRow[]; /** true: a take-back */ reverse: boolean; rehearsal: boolean; ok: boolean; /** the step whose new build is, or may be, there and was not accepted: the steps before it stayed */ waits?: string | null; /** started: it has not ended; the rows say how far it got */ end?: "started"; trace_id?: string | null };
  /** the goal this change belongs to, in its own words; null when no folder here keeps its record */ goal_words?: string | null;
  /** each step in words, "." being the home repository (absent on an older Hub) */ titles?: Record<string, string>; /** it moves one repository in two steps, so only preview takes the whole change */ twice?: boolean;
  /** its process is still there; a move that started, did not end and does not run was cut off */ running?: boolean;
  /** on the newest move of a place: what each step's place holds today of the build it put there; gone: another build, or it was taken back by itself */ now?: Record<string, "live" | "held" | "unknown" | "empty" | "gone">;
}
/** One target's door (server routes/ship.ts): the best address, and the moves the record says may be asked. */
export interface AppDoor { target: string; open: { environment: string; url: string } | null; actions: NeedAction[] }
export interface SchemaWrite { target: string; environment: ShipEnvironment; intent: string; move: string; direction: string; migrations: string[]; snapshot: string; started_at: string; /** prints the close command and changes nothing */ command: string }
export interface ShipRepo { repo: string; /** the folder of a repository that has no code host */ name?: string; environments: Standing[]; history: ShipLine[]; /** absent on a Hub from before the delivery release */ programs?: ShipProgram[]; /** absent on a Hub from before 13.13 */ door?: AppDoor[]; /** schema writes that started and recorded no result; each holds its place */ schema_writes?: SchemaWrite[] }
/** The plan of a move and how its provider was tried (GET /v1/ship/plan). */
export interface PlanView { target: string; environment: string; provider: string; commit: string; keys_from: string; /** the declared exposure limit, and whether it can be enforced */ exposure?: string; ok: boolean; changes: string[]; note: string; unsupported?: true; /** what is missing before this build can go there */ blocked?: string[]; /** the step a person can take now */ next?: "preview" | "staging" | "yes" | null; /** this build runs there now */ there?: true; tried: { adapter: string; mark: PartMark; words: string; against: string | null; checked_at: string | null } }
export interface ShipPlanAnswer { plans: PlanView[]; digest: string; can_decide: boolean }
export type CustomerReview = { move: string; environment: ShipEnvironment; checked_at: string; plan_passed: boolean;
  /** The plan compares sender and receiver operation IDs. Only observed_clear confirms a match. */ matched_operations?: true;
  /** Both reports must match the intake list fixed before rollout. */ intake_pinned?: true;
  /** The operator fixed expected results and signer identities before rollout. */ outcome_pinned?: true } &
  ({ state: "waiting"; reports_verified?: never } | { state: "outstanding" | "observed_clear"; observed_at: string; expires_at: string;
    /** Signatures checked. The counts say whether the results match. */ reports_verified?: true;
    totals: OutcomeTotals });
export const getCustomerReview = (repo: string, p: ShipProgram): Promise<CustomerReview> =>
  get<CustomerReview>(`/v1/ship/plan${filterQs({}, { repo, target: p.target, environment: p.environment, move: p.id })}`, { fresh: true, timeoutMs: 32_000 });
export const getShipPlan = (repo: string, target: string, environment: string): Promise<ShipPlanAnswer> => get<ShipPlanAnswer>(`/v1/ship/plan${filterQs({}, { repo, target, environment })}`);
/** An app of the Hub's computer whose policy file names no place to run it. */
export interface NoPlace { repo: string; name?: string; kind: string }
export const getShipHistory = (): Promise<{ repos: ShipRepo[]; /** this viewer may accept, roll back and move a change here; the server decides it, as caps.act */ can_decide?: boolean; no_place?: NoPlace[] }> => get("/v1/ship/history");
/** One step of a program move, as `loki deploy program --json` prints it. repo_dir is a path on the machine and is never drawn. */
export interface ProgramStepMove { step: string; repo_dir: string; commit: string; ship_id: string | null; end: "accepted" | "held" | "failed" | "rolled back" | "refused" | "not reached" | string; say: string[] }
export interface ProgramMove { ok: boolean; program: string; composite_sha256?: string; target: string; environment: ShipEnvironment; order: string[]; moved: ProgramStepMove[]; rolled_back: ProgramStepMove[]; refused: string[]; rehearsal: boolean; waits?: string | null }
export interface ProgramBody { repo: string; program: string; composite_sha256?: string; target: string; environment: ShipEnvironment; /** a take-back: the reason (1 to 300 characters) and, in production, the environment's name typed */ rollback?: true; reason?: string; confirm?: string }
/** A move can take many minutes, so it runs on its own: moving says it goes on, and askMove(id) asks again. The refusal (409) of a program move is an answer: the
 *  command's own sentence, the steps as far as they went, and the command a terminal would run. Every other failure throws HttpError. */
export type ProgramAnswer = { ok: true; moving: true; id: string } | { ok: true; moving?: undefined; move: ProgramMove } | { ok: false; error: string; move: ProgramMove | null; command: string | null };
export const moveProgram = async (body: ProgramBody): Promise<ProgramAnswer> => moveAnswer(await write(`${base()}/v1/ship/program`, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) }));
export const askMove = async (id: string): Promise<ProgramAnswer> => moveAnswer(await fetch(`${base()}/v1/ship/program/${encodeURIComponent(id)}`, { headers: authHeaders() }));
async function moveAnswer(res: Response): Promise<ProgramAnswer> {
  if (res.status === 409) {
    const j = (await res.clone().json().catch(() => null)) as { error?: unknown; move?: unknown; command?: unknown } | null;
    if (j && typeof j.error === "string") return { ok: false, error: j.error, move: j.move && typeof j.move === "object" ? (j.move as ProgramMove) : null, command: typeof j.command === "string" ? j.command : null };
  }
  await failIfNotOk(res);
  const j = (await res.json()) as { moving?: true; id: string; move: ProgramMove };
  return j.moving ? { ok: true, moving: true, id: j.id } : { ok: true, move: j.move };
}

// ---- The plan a long goal shows before it builds (server routes/programs.ts; this machine's owner only). ----
export interface PlanLine { id: string; text: string; state: "open" | "proven" | "dropped" | string }
/** shown: when and where the plan was shown, whether Loki waits, and until when; null before any plan was shown. waiting: it is waiting now. how: the words a person may write instead. */
export interface GoalOutcomeInput {
  goal_sha256: string; request_ref: string; owner: string; metric: string;
  baseline: number; direction: "increase" | "decrease"; target: number; window_seconds: number;
}
export interface GoalOutcomeView extends GoalOutcomeInput {
  id: string;
  observer?: { observer_sha256?: string; target: string; environment: string; min_samples: number; max_age_s: number };
}
export interface GoalWorkspaceMember { alias: string; host: string; repo: string; base_ref: string; base_sha: string; start_sha: string }
export interface GoalWorkspaceOffer { workspace_sha256: string; members: GoalWorkspaceMember[] }
export interface GoalReceiverOffer { receiver_sha256: string; members: [GoalWorkspaceMember, GoalWorkspaceMember] }
export interface GoalAssignmentOffer {
  assignment_sha256: string; repo: string; item_id: string; request_ref: string; operator: string; worker: string;
  lease_epoch: number; expires_at: string; goal: string; provider: string; model: string | null; program_id: string;
  agreement: GoalOutcomeView; action: "accept" | "review" | "resume" | "running" | "reconcile"; approved_revision?: string;
  workspace?: GoalWorkspaceOffer;
  receiver?: GoalReceiverOffer;
}
export interface GoalAssignmentSettlement {
  review_sha256: string; result_sha256: string; integrated_head: string; composite_sha256: string;
  plan_revision: string; worker: string; lease_epoch: 1;
  workspace?: GoalWorkspaceOffer; heads_sha256?: string;
  receiver?: GoalReceiverOffer;
}
type GoalSettlementRequest = { item_id: string; review_sha256: string };
export type GoalSettlementReceipt = GoalSettlementRequest & {
  settled: true; assignment_sha256: string; result_sha256: string;
};
export type GoalPlanningClosure = GoalSettlementRequest & { closed: true; assignment_sha256: string };
export interface GoalAssignmentRecovery {
  item_id: string; repo: string; request_ref?: string; operator?: string; updated_at: string;
  phase: NonNullable<GoalAssignmentWork["progress"]>["phase"] | "unknown";
  program_id?: string; assignment_sha256?: string;
  settlement?: GoalAssignmentSettlement;
  close_without_replay?: GoalCloseReview;
  planning_close?: { review_sha256: string; worker: string; lease_epoch: 1; plan_revision: string; start_watch: string };
  output_hold?: {
    reason: "missing_authorized_output"; disposition: "reconcile_without_replay";
    worker: string; lease_epoch: 1; plan_revision: string; resume_watch: string; receiver: GoalReceiverOffer;
  };
}
/** One owner decision for a goal nothing else can finish: it runs nothing again and claims nothing about effects. */
export interface GoalCloseReview { item_id: string; lease_epoch: number; assignment_sha256: string; review_sha256: string; worker: string | null; released_repositories: string[]; released_repositories_complete: boolean; warning: string }
export const closeGoalWithoutReplay = ({ item_id, lease_epoch, assignment_sha256, review_sha256 }: GoalCloseReview, reason: string): Promise<{ closed: { by: string; at: string } }> =>
  postJson(`/v1/queue/items/${encodeURIComponent(item_id)}/cancel`, { close_without_replay: true, lease_epoch, assignment_sha256, review_sha256, reason });
/** The same route without a review only previews: nothing is changed. */
export const previewGoalClose = (item: string): Promise<{ close_without_replay?: GoalCloseReview }> => postJson(`/v1/queue/items/${encodeURIComponent(item)}/cancel`, { close_without_replay: true });
export interface OwnGoalItem { id: string; repo: string | null; state: string; held_cause: string | null; lease_expires_at: string | null; updated_at: string; request: { by?: string; /** what was asked, in the person's words */ brief?: string } | null; /** -100..100, higher first */ priority?: number }
export const getOpenGoalItems = (): Promise<{ items: OwnGoalItem[]; next_cursor: string | null }> => get("/v1/queue/items?kind=goal&state=queued,leased&limit=200", { fresh: true });
/** Goals handed to the signed-in person that they have not started. A Hub that does not know the question answers with its whole list, without handed_to. */
export const getHandedGoals = (): Promise<{ handed_to?: string; items: (OwnGoalItem & { handover?: { from: string; by: string; at: string; reason?: string } })[] }> => get("/v1/queue/items?handed_to=me", { fresh: true });
export const setItemPriority = (item: string, priority: number): Promise<unknown> => postJson(`/v1/queue/items/${encodeURIComponent(item)}/priority`, { priority });
export const handOverGoal = (item: string, to: string, reason: string): Promise<unknown> => postJson(`/v1/queue/items/${encodeURIComponent(item)}/handover`, { to, ...(reason ? { reason } : {}) });
export interface GoalOutputEvidence {
  state: "local_only" | "unconfirmed"; item_id: string; assignment_sha256: string;
  plan_revision: string; resume_watch: string; receiver_sha256: string;
}
export type GoalRecentDecision = {
  kind: "planning_closure" | "settlement"; item_id: string; finished_at: string;
} & ({ confirmed: false } | {
  confirmed: true; assignment_sha256: string; review_sha256: string; program_id: string; repo: string;
  result_sha256?: string;
});
export interface GoalCompletedAssignment {
  item_id: string; repo: string; program_id: string; assignment_sha256: string; result_sha256: string; finished_at: string;
}
export interface GoalAssignmentInbox {
  lookup_item?: string;
  enabled: boolean; offers: GoalAssignmentOffer[]; recovery?: GoalAssignmentRecovery[];
  recovery_more?: boolean; recovery_unavailable?: boolean;
  recent_decisions?: GoalRecentDecision[]; recent_more?: boolean; recent_unavailable?: boolean;
  completed_assignment?: GoalCompletedAssignment;
}
export function goalAssignmentInboxAvailable(data?: GoalAssignmentInbox): boolean {
  return data?.enabled === true || data?.recovery_more === true || data?.recovery_unavailable === true ||
    data?.recent_more === true || data?.recent_unavailable === true ||
    (Array.isArray(data?.recent_decisions) && data.recent_decisions.length > 0) ||
    (Array.isArray(data?.recovery) && data.recovery.length > 0);
}
export const isGoalItem = (v: unknown): v is string =>
  typeof v === "string" && /^q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);

export function matchesGoalLookup(inbox: GoalAssignmentInbox, item?: string): boolean {
  if (item === undefined) return !!inbox && inbox.lookup_item === undefined && inbox.completed_assignment === undefined;
  if (!isGoalItem(item) || inbox?.lookup_item !== item || !Array.isArray(inbox.offers) ||
      !Array.isArray(inbox.recovery) || !Array.isArray(inbox.recent_decisions) ||
      inbox.recovery_more || inbox.recent_more) return false;
  const matches = [...inbox.offers, ...inbox.recovery, ...inbox.recent_decisions];
  if (inbox.completed_assignment !== undefined) {
    const completed = inbox.completed_assignment;
    if (!completed || matches.length || inbox.recovery_unavailable || inbox.recent_unavailable ||
        completed.item_id !== item || typeof completed.repo !== "string" ||
        !/^[a-z0-9_][a-z0-9_.-]{0,99}\/(?!\.\.?$)[a-z0-9_.-]{1,100}$/.test(completed.repo) ||
        typeof completed.program_id !== "string" || !/^[a-f0-9]{16}$/.test(completed.program_id) ||
        ![completed.assignment_sha256, completed.result_sha256].every(v => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v)) ||
        typeof completed.finished_at !== "string") return false;
    const at = Date.parse(completed.finished_at);
    return Number.isFinite(at) && at <= Date.now() && new Date(at).toISOString() === completed.finished_at;
  }
  return matches.length <= 1 && matches.every(r => r?.item_id === item);
}

export async function getGoalAssignments(item?: string): Promise<GoalAssignmentInbox> {
  if (item !== undefined && !isGoalItem(item)) throw new Error("Invalid assignment item.");
  const inbox = await get<GoalAssignmentInbox>("/v1/programs/assignments" +
    (item ? "?item=" + encodeURIComponent(item) : ""), { fresh: true });
  if (!matchesGoalLookup(inbox, item)) throw new Error("The Hub did not confirm the requested assignment.");
  return inbox;
}
/** Production learning of one goal (local owner only): what may be done now, and the saved examples, all of them history. */
export interface LearningExample { example_sha256: string; scope: "production" | "rehearsal"; recorded_at: string; review_by?: string; review_due?: boolean; metric?: string; target?: string; miss?: string; missed_at?: string; allowed_by?: string; /** the proposed regression check */ proposal_id?: string }
export interface ProductionRepair { target: string; move: string; miss: string; missed_at: string; repair: { record: string; reference: string; by: string; reported_at: string; allowed_by?: string } }
export interface ProductionLearningRead { held?: string; authorize?: ProductionRepair; save?: ProductionRepair & { allowed_by?: string; authorized_at: string; authorized_by: string; restored: { sha256: string; started_at: string; ended_at: string } }; saved_examples: LearningExample[] | null }
export const getProductionLearning = (program: string, repo: string): Promise<ProductionLearningRead> => get(`/v1/programs/${encodeURIComponent(program)}/plan-delivery?environment=production&repo=${encodeURIComponent(repo)}`, { fresh: true, timeoutMs: 32_000 });
export const actOnProductionLearning = (program: string, repo: string, act: { act: "authorize"; miss: string; repair: string; allowed_by?: string } | { act: "save"; evidence_sha256: string; review_by: string } | { act: "erase"; example_sha256: string }): Promise<unknown> =>
  postJson(`/v1/programs/${encodeURIComponent(program)}/regression-example?repo=${encodeURIComponent(repo)}`, { environment: "production", ...act });
export const startGoalAssignment = (assignment: string, choice: { action: "accept" } | { action: "resume"; approved_revision: string }): Promise<StartAck> =>
  postJson(`/v1/programs/assignments/${encodeURIComponent(assignment)}/start`, choice);
export const settleGoalAssignment = (assignment: string, request: GoalSettlementRequest): Promise<GoalSettlementReceipt> =>
  postJson(`/v1/programs/assignments/${encodeURIComponent(assignment)}/settle`, request);
export const readGoalSettlement = (assignment: string, request: GoalSettlementRequest): Promise<GoalSettlementReceipt> =>
  postJson(`/v1/programs/assignments/${encodeURIComponent(assignment)}/settlement`, request);
export const closeGoalPlanning = (assignment: string, request: GoalSettlementRequest): Promise<GoalPlanningClosure> =>
  postJson(`/v1/programs/assignments/${encodeURIComponent(assignment)}/close-planning`, request);
export const readGoalPlanningClosure = (assignment: string, request: GoalSettlementRequest): Promise<GoalPlanningClosure> =>
  postJson(`/v1/programs/assignments/${encodeURIComponent(assignment)}/planning-closure`, request);
export interface GoalAssignmentWork {
  repo: string; item_id: string; change_id?: string; operator: string; request_ref: string; assignment_sha256: string;
  program_id?: string; workspace_sha256?: string; receiver_sha256?: string;
  receiver?: GoalReceiverOffer;
  scope_kind?: "single_repository" | "paired_receiver"; single_sha256?: string; composite_sha256?: string; program_head?: string; base_sha?: string;
  state: "leased" | "waiting" | "held" | "paused" | "access_unavailable" | "done" | "failed" | "cancelled" | "unknown";
  agreement?: GoalOutcomeView;
  approval_history?: { state: "retained"; revision: string; outcome_id: string };
  progress?: {
    phase: "claimed" | "accepted" | "planning" | "approved" | "resuming" | "executing" | "committed" | "settled" | "reconcile" | "cancelled";
    lease_epoch: number; worker_claim_sha256: string; start_watch?: string; resume_watch?: string;
    plan_revision?: string; hub_plan_sha256?: string; result_sha256?: string; review_sha256?: string; heads_sha256?: string; updated_at: string;
    terminal?: { assignment_sha256: string; outcome_id: string; output_sha256: string; receipt_target: string; receipt_digest: string };
  };
}
export type GoalRehearsalStage = "preview" | "staging";
export type GoalRehearsalScopePin =
  { scope_kind?: never; single_sha256?: never; receiver_sha256?: never; workspace_sha256: string; heads_sha256: string } |
  { scope_kind: "single_repository"; single_sha256: string; receiver_sha256?: never; workspace_sha256?: never; heads_sha256?: never } |
  { scope_kind: "paired_receiver"; single_sha256: string; receiver_sha256: string; workspace_sha256?: never; heads_sha256?: never };
export type GoalRehearsalApproval = GoalRehearsalScopePin & {
  environment: GoalRehearsalStage; target: string; review_sha256: string; protected_sha256: string; assignment_sha256: string;
  composite_sha256: string;
};
export type GoalRehearsalReceipt = GoalRehearsalApproval & {
  rehearsed: true; program: string; move_id: string;
};
export type GoalRegressionExample =
  { scope: "rehearsal"; state: "available"; evidence_sha256: string } |
  { scope: "rehearsal"; state: "retained"; evidence_sha256: string; example_sha256: string; recorded_at: string };
export type GoalLocalCorrection = {
  state: "available" | "reserved" | "unconfirmed" | "applied"; review_sha256: string; miss: string;
  description: string; reference: string; action_sha256?: string;
};
export type GoalCorrectionEffect = { hold: string; action_sha256: string } &
  ({ state: "awaiting_effect" } | { state: "applied"; record: string; observed_at: string });
export interface GoalDependencyRequest {
  schema: "loki.receiver-request/1";
  enrollment_sha256: string; receiver_sha256: string; installation_sha256: string; reader_scope_action: number;
  item: string; program: string; assignment_sha256: string; integrated_head: string;
  result_sha256: string; composite_sha256: string; finished_at: string;
}
export interface GoalRehearsalPlan {
  program: string; target: string; targets: string[]; environment: GoalRehearsalStage;
  rehearsal: true; ready: boolean; held: string | null;
  scope_kind?: "single_repository" | "paired_receiver"; single_sha256?: string; receiver_sha256?: string; receiver?: GoalReceiverOffer;
  steps: { service: string; commit: string }[];
  approval?: GoalRehearsalApproval; receipt?: GoalRehearsalReceipt;
  review_only?: GoalRehearsalApproval & { confirm_move: string };
  protected_members?: { alias: string; host: string; repo: string; base_ref: string; base_sha: string;
    start_sha: string; head: string; tree: string; archive_sha256: string }[];
  writer_evidence?: { repo: string; item_id: string; result_sha256: string; scope_kind?: "single_repository" | "paired_receiver"; single_sha256?: string; receiver_sha256?: string };
  regression_example?: GoalRegressionExample;
  dependency?: { read_only: true; confirmed: boolean; request: GoalDependencyRequest };
  observation?: {
    boundary_sha256: string; goal_sha256: string; expectation_sha256: string; observer_sha256: string;
    release_sha256: string; installation_sha256: string; deployed_at: string; next_generation: number;
    promotion_hold?: "missing" | "stale" | "missed" | "simulation";
    observation: "pending" | "missed" | "met" | "stale"; measurement?: unknown; replacement?: unknown;
    correction?: GoalLocalCorrection;
    request_history?: { state: "confirmed" | "unavailable" | "awaiting_window" } |
      { state: "pending"; kind: "window" | "repair"; review_sha256: string };
  };
}
export interface SignedGoalWindow {
  schema: "loki.outcome-window/1"; boundary_sha256: string; generation: number;
  started_at: string; ended_at: string; observed_at: string; samples: number; value: number;
  complete: true; signature: string;
}
export type GoalObservationInput = {
  receipt: GoalRehearsalReceipt; expectation_sha256: string; boundary_sha256: string;
} & ({ report: SignedGoalWindow } | { repair: { miss: string; reference: string; from_move?: string } } | { reconcile_sha256: string });
export const recordGoalObservation = (program: string, input: GoalObservationInput): Promise<GoalRehearsalPlan> =>
  postJson(`/v1/programs/${encodeURIComponent(program)}/observation`, input);
export const requestGoalCorrection = (program: string, input: {
  receipt: GoalRehearsalReceipt; expectation_sha256: string; boundary_sha256: string;
  miss: string; review_sha256: string; mode: "apply" | "resume" | "reconcile";
}): Promise<GoalRehearsalPlan> => postJson(`/v1/programs/${encodeURIComponent(program)}/local-correction`, input);
export const getGoalRehearsal = (program: string, environment: GoalRehearsalStage, target?: string, assignment?: string): Promise<GoalRehearsalPlan> =>
  get(`/v1/programs/${encodeURIComponent(program)}/plan-delivery${filterQs({}, { environment, target, assignment })}`, { fresh: true, timeoutMs: 32_000 });
export const retainGoalRegressionExample = (program: string, consent: Pick<GoalRehearsalReceipt,
  "target" | "environment" | "assignment_sha256" | "review_sha256"> & { evidence_sha256: string }): Promise<GoalRegressionExample> =>
  postJson(`/v1/programs/${encodeURIComponent(program)}/regression-example`, consent);
export const rehearseGoal = (program: string, approval: GoalRehearsalApproval): Promise<GoalRehearsalReceipt> =>
  postJson(`/v1/programs/${encodeURIComponent(program)}/rehearse`, approval);
export interface GoalPlanDecisionReadback {
  state: "pending_retention" | "retained";
  item_id: string; operator: string; request_ref: string; assignment_sha256: string; revision: string; outcome_id: string;
}
export interface GoalPlan {
  decision_readback?: GoalPlanDecisionReadback;
  workspace_approval?: {
    revision: string;
    members: GoalWorkspaceMember[];
    transitions?: { alias: string; member: string; base_ref: string; base_sha: string | null; start_sha: string | null }[];
  };
  workspace_changed?: boolean;
  assignment_work?: GoalAssignmentWork;
  hub_request?: { owner: "owner"; request_ref: string; assignment?: {
    owner: string; request_ref: string; expectation_sha256: string; assignment_sha256: string;
    receiver_sha256?: string; workspace_sha256?: string;
  } }; request_unavailable?: boolean; assigned_outcome?: GoalOutcomeView;
  program_id: string; revision?: string | null; text: string; lines: PlanLine[];
  shown: { at: string; on: "terminal" | "record"; waits: boolean; until: string | null } | null; waiting: boolean; how: string[];
  goal_sha256?: string; outcome_state?: "absent" | "confirmed" | "invalid"; outcome?: GoalOutcomeView;
}
export type GoalPlanWords = { change: string } |
  ({ go: true } & ({ outcome?: never; outcome_id?: never } | { outcome: GoalOutcomeInput; outcome_id?: never } | { outcome?: never; outcome_id: string }));
export const getGoalPlan = (id: string, repo: string): Promise<GoalPlan> => get(`/v1/programs/${encodeURIComponent(id)}/plan?repo=${encodeURIComponent(repo)}`, { fresh: true });
export const sendGoalPlan = (id: string, repo: string, revision: string, words: GoalPlanWords): Promise<{ ok: true; applies?: string; outcome_id?: string }> => postJson(`/v1/programs/${encodeURIComponent(id)}/plan`, { ...words, repo, revision });
export const retainGoalPlan = (id: string, repo: string, revision: string, outcome_id: string): Promise<{ ok: true; decision_readback: GoalPlanDecisionReadback }> =>
  postJson(`/v1/programs/${encodeURIComponent(id)}/plan`, { repo, revision, go: true, outcome_id, retain_only: true });

// ---- An old system moved slice by slice (server routes/moves.ts, #1024). ----
export interface MoveSlice {
  slice: string; step: "planned" | "captured" | "held" | "proven"; tests: number | null; held_out: number | null; branch_pct: number | null; runtime: string | null; built: { run_id: string | null; verdict: string | null } | null;
  proven: { compared: number; commit: string } | null; held: { at_step: string; reasons: string[] } | null; targets: { target: string; side: "old" | "new"; at: string; by: string; commit?: string | null }[];
}
export interface MoveOf { id: string; repo: string; to: string; branch: string; old_commit: string; started_at: string; pr_url: string | null; slices: MoveSlice[] }
export const getMoves = (repo?: string): Promise<{ scope?: string | null; moves: MoveOf[]; unread: { repo: string; id: string }[] }> =>
  get(`/v1/transforms${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`, { fresh: true });

// ---- One stop for every runner (server routes/stop.ts). ----
export interface StopReach { gates: number; boxes: number; items: number; not_reached: string[]; still_alive: string[] }
export interface StopView { id: string; kind: "run" | "goal" | "org" | "all"; target: string; org_id: string | null; reason: string | null; by: string; at: string; lifted_at: string | null; lifted_by: string | null; reached: StopReach }
export const getStops = (): Promise<{ stops: StopView[] }> => get<{ stops: StopView[] }>("/v1/stop");
export const postStop = (scope: StopView["kind"], reason: string, target?: string, retryId?: string): Promise<{ stop: StopView }> =>
  postJson<{ stop: StopView }>("/v1/stop", { scope, reason, ...(target ? { target } : {}), ...(retryId ? { retry_id: retryId } : {}) });
export const liftStopById = (id: string): Promise<{ stop: StopView }> => postJson<{ stop: StopView }>(`/v1/stop/${encodeURIComponent(id)}/lift`, {});

// ---- Montrics: the one page of numbers (server routes/montrics.ts, drift.ts, safety.ts). Time is UTC. The browser prints these as sent and counts nothing. ----
export type Whose = "the task" | "the setup" | "the change" | "a person" | "Loki" | "not known";
export type MeasureId = "delivered" | "settled" | "kept" | "merged_unreviewed" | "standing_known" | "standing" | "taken_back" | "too_early" | "pr_not_read" | "finished_no_pr" | "waiting" | "not_now" | "not_delivered" | "time_to_delivered" | "spent" | "unpriced" | "sessions" | "running" | "lost" | "deploys" | "rollbacks" | "deploys_held" | "person_acts" | "opened_to_live" | "missed_dependencies" | "stale_links" | "regressions_prevented" | "asked" | "came_back";
export interface Period { from: string; to: string }
export interface Scope { org?: string; goal?: string; team?: string; repo?: string; model?: string; person?: string; cause?: string; wait?: string }
/** One count: the words to print, the note and the change under it, and the address of the rows it counted (n is the length of that list). */
export interface Figure { id: MeasureId; name: string; value: number | null; n: number; of: number | null; text: string; note: string; change: string | null; rows: string; unmeasured: string | null }
export interface Row { kind: "work" | "session" | "deploy"; id: string; piece_id: string | null; title: string; org: string | null; repo: string | null; result: string; tries: number; n: number | null; usd: number | null; priced: boolean; at: string | null; source_id: string | null; run_id: string | null; trace_id: string | null; pr_url: string | null; ms: number | null }
export interface Week { from: string; to: string; delivered: number; not_delivered: number; settled: number; kept: number; /** null: not measured */ spent_usd: number | null; so_far: boolean }
export interface SplitRow { key: string; name?: string; delivered: Figure; kept: Figure; not_delivered: Figure; waiting: Figure; spent: Figure; per_delivered: string; time: string }
export interface ReadAt { /** the newest run event in the answer */ runs: string; /** when the answer was read; absent on an older server */ now?: string; prs: string | null }
export interface Late { what: string; last: string }
export interface Difference { what: string; a: { where: string; value: string }; b: { where: string; value: string }; mend: "counted again from its events" | "send the missing lines" | "none"; mended: boolean; say: string }
export interface DriftReport { checked_at: string; compared: number; not_compared: number; differences: Difference[]; say: string }
/** From which day today's label rule holds on this Hub, by which version, and how many finished runs read lower because of it. */
export interface LabelRule { since: string | null; by: string; lowered: number }
type OutcomeRate = { value: number | null; of: number; missing: number };
export interface DeliveryWindow {
  deployments: number;
  delivery_minutes: OutcomeRate;
  failures: OutcomeRate & { n: number };
  recovery_minutes: OutcomeRate;
  rework: OutcomeRate & { n: number };
}
export interface TeamBaseline {
  team: string; org: string; from: number; split: number; until: number; partial: boolean;
  missing: { links: number; risk: number; history: number };
  comparisons: { target: string; environment: string; cohort: { repo: string; risk: string };
    baseline: DeliveryWindow; current: DeliveryWindow;
    delta: Record<Exclude<keyof DeliveryWindow, "deployments">, number | null> | null }[];
}
export interface MontricsPage {
  delivery_baseline?: TeamBaseline | null;
  /** what was asked and how each piece stands; absent on an older server */ account?: { asked: Figure; stands: { stand: string; n: number; rows: string }[]; came_back: Figure };
  /** absent on an older server */ rule?: LabelRule;
  /** absent on an older server */ scorecard?: Figure[];
  period: Period; before: Period; days: number; scope: Scope; tz: "UTC"; read_at: ReadAt; late: Late[]; say: string; six: Figure[]; cost_per_delivered: string; /** the server's text, printed as sent */ cost_per_kept: string;
  activity: { sessions: Figure; pieces: number; running: Figure; lost: Figure; not_now?: Figure; repositories: number; people: number };
  weeks: Week[]; causes: { cause: string; whose: Whose; n: number; rows: string }[]; waits: { on: string; n: number; oldest: string | null; rows: string }[];
  deploys: { made: Figure; taken_back: Figure; held: Figure;
    coverage?: { state: "partial" | "unavailable" | "legacy"; signed: number; attributed_legacy: number;
      reasons: ("repository_scope" | "journal_unconfirmed" | "change_unconfirmed")[];
      unclassified?: { count: number; first_at: string; last_at: string; reason: "change_unconfirmed" } } };
  /** absent on an older server */ delivery?: { person_acts: Figure; opened_to_live: Figure }; time_buckets: { label: string; n: number }[]; removed: string | null;
  check: { checked_at: string | null; differences: number | null; say: string };
  filters: { orgs: string[]; teams: string[]; repos: string[]; models: string[] }; /** id to the name people gave it */ names?: { orgs: Record<string, string>; teams: Record<string, string> }; people_names: boolean;
  definitions: { id: MeasureId; name: string; say: string; rule: string; unmeasured: string }[];
  /** absent on an older server */ outside?: { holds: HeldKind[]; verified_taken_back: { version: string | null; n: number; of: number; runs: RunRef[] }[]; definitions: Record<"wrong_holds" | "right_holds" | "verified_taken_back" | "flipped", { name: string; rule: string }> };
  /** absent on an older server */ compare?: { versions: string[]; a: string | null; b: string | null; both: number; flipped: { title: string; a: RunRef & { label: string }; b: RunRef & { label: string } }[] };
  /** absent on an older server */ versions?: { version: string | null; label_n: number; verified: number; unchecked: number; label_rate: number | null; seconds_n: number; median_s: number | null }[];
}
export interface RunRef { source: string; run: string; title: string }
export interface HeldKind { version: string | null; kind: string; against: number; agreed: number; judged: number; against_runs: RunRef[]; agreed_runs: RunRef[] }
/** GET /v1/runs/:source/:run/why: why the run was held and what a person marked (routes/improve.ts mountMarks). */
export type RunWhy =
  | { local: false; say: string }
  | { local: true; can_mark: boolean; blame: { say: string; mark: "right" | "wrong" | null } | null; findings: { n: number; say: string; mark: "right" | "wrong" | null }[]; agreement: { blame: { right: number; n: number }; findings: { right: number; n: number } } };
export const getRunWhy = (source: string, run: string): Promise<RunWhy> => get<RunWhy>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/why`);
export const postRunMark = (source: string, run: string, item: "blame" | number, mark: "right" | "wrong"): Promise<RunWhy> => sendJson<RunWhy>("POST", `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/mark`, { item, mark });
export interface MontricsRows { measure: MeasureId | "accepted_cost"; name: string; say: string; /** the period and scope of the rows; absent on an older server */ shown?: { from: string; to: string; now: boolean; scope: string }; total: number; rows: Row[]; next_cursor: string | null }
export interface RunTrace {
  trace_id: string | null; link: string | null; goal_id: string | null; work_id: string | null;
  recording?: {
    sequence: "unknown" | "gap" | "continuous"; ended: boolean;
    tool_source: "outside_log" | "session_summary" | "none"; tools_reported: number | null;
  };
  spans: { id: string; parent: string | null; kind: "goal" | "run" | "stage" | "session" | "model_call" | "tool" | "check" | "act"; name: string; start: string; end: string; /** null: no definite outcome recorded */ ok: boolean | null; usd: number | null; model: string | null; agent: string | null; session: string | null }[];
  missing: string[];
}
const mqs = (q: Record<string, string>): string => { const sp = new URLSearchParams(); for (const [k, v] of Object.entries(q)) if (v) sp.set(k, v); const s = sp.toString(); return s ? `?${s}` : ""; };
export const getMontrics = (q: Record<string, string>): Promise<MontricsPage> => get<MontricsPage>(`/v1/montrics${mqs(q)}`);
export interface InstallationDeployments {
  repo: string;
  organization: string;
  team: string;
  period: Period;
  state: "recorded" | "partial" | "unavailable";
  counts: { preview: number; staging: number; production: number; total: number } | null;
}
export const getInstallationDeployments = (repo: string, period: Period): Promise<InstallationDeployments> =>
  get(`/v1/montrics/installation${mqs({ repo, ...period })}`, { fresh: true });
export const getMontricsSplit = (q: Record<string, string>, by: string): Promise<{ by: string; rows: SplitRow[]; note: string }> => get(`/v1/montrics/split${mqs({ ...q, by })}`);
/** The address is one a figure carried (/v1/montrics/rows?...): nothing else is asked, because it comes from the page's own hash. */
export const getMontricsRows = (address: string): Promise<MontricsRows> => (/^\/v1\/montrics\/rows\?[^#]*$/.test(address) ? get<MontricsRows>(address) : Promise.reject(new Error("This link names no list of rows.")));
export const getRunTrace = (source: string, run: string): Promise<RunTrace> => get<RunTrace>(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/trace`);
export const getMontricsCheck = (): Promise<DriftReport> => get<DriftReport>("/v1/montrics/check", { fresh: true });
export const runMontricsCheck = (): Promise<DriftReport> => sendJson<DriftReport>("POST", "/v1/montrics/check", {});
export const setPeopleNames = (on: boolean): Promise<{ ok: true }> => sendJson<{ ok: true }>("PUT", "/v1/montrics/settings", { people_names: on });
/** The page's figures as a file the browser saves (a plain link would carry no sign-in). path is /v1/montrics.csv or /v1/montrics/rows.csv with the page's filters. */
export const downloadMontricsCsv = (path: string, name = "montrics.csv"): Promise<void> => downloadFile(path, name);

// Connections (Settings, Connections): every outside part, read from the server, which asks the loki command (release 13.11.0, contract C6).
export type PartKind = "code-host" | "deploy" | "database" | "secrets" | "notices" | "model" | "trigger";
export type PartMark = "real" | "stand-in" | "not run";
export interface ConnectionRow {
  id: string; kind: PartKind; name: string; title: string; is_default: boolean; stand_in: boolean; can: string[]; cannot: { call: string; why: string }[]; key_where: string | null;
  mark: PartMark; mark_words: string; against: string | null; checked_at: string | null; last_answered_at: string | null; last_answer: "answered" | "did not answer" | /** only what it needs here was looked at */ "not called" | null; last_note: string | null;
  off: boolean; actions: ("test" | "remove" | "put_back")[]; remove_instead: string | null;
}
export interface Connections { rows: ConnectionRow[]; groups: { kind: PartKind; title: string }[]; read_at: string }
export interface NoticeRecord { channel: string; outcome: "delivered" | "failed" | "unknown"; note: string; at: string; stand_in: boolean }
export interface NoticeTest { results: NoticeRecord[]; none_set: boolean; /** set by a person and still sent nothing, with the reason */ silent?: { channel: string; note: string }[] }
const partPath = (r: { kind: string; name: string }): string => `/v1/connections/${encodeURIComponent(r.kind)}/${encodeURIComponent(r.name)}`;
export const getConnections = (): Promise<Connections> => get<Connections>("/v1/connections");
export const testConnection = (r: { kind: string; name: string }): Promise<{ id: string; ok: boolean; called?: false; note: string; at: string }> => sendJson("POST", `${partPath(r)}/test`, {});
export const removeConnection = (r: { kind: string; name: string }): Promise<{ id: string; off: true; note: string }> => sendJson("DELETE", partPath(r), {});
export const restoreConnection = (r: { kind: string; name: string }): Promise<{ id: string; off: false; note: string }> => sendJson("POST", `${partPath(r)}/restore`, {});
export const testNotices = (channel?: string): Promise<NoticeTest> => sendJson("POST", "/v1/notices/test", channel ? { channel } : {});


// ---- Recurring jobs: work that starts by itself (server routes/lines.ts). ----
export interface LineRun { firing: string; due_at: string; fired_at: string | null; cause: "schedule" | "webhook" | "once"; late: boolean; state: "fired" | "refused" | "skipped_off"; note: string | null; by: string | null; run: { source_id: string; run_id: string } | null; label: string | null; lowered?: Lowered | null; usd: number | null }
export interface LineView {
  id: string; name: string; repo: string; file: string; sha256: string; when: string; what: string; where: string; leave: string; owner: string; stand_in: string; off: boolean; off_by: string | null; off_at: string | null;
  /** its file waits for a person's yes */ waits: "moved" | "new" | "changed" | null; /** who turned this version on */ on_by: string | null; next_due: string | null;
  lamp: "green" | "red" | "off" | "new" | "waits"; lamp_word: string; lamp_why: string; runs: LineRun[]; runs_total: number; usd_total: number | null; usd_runs: number; pace_usd_week: number | null; pace_say: string;
  /** where a sender posts to, for a job that starts from a web call */ call: string | null; moved_from: string | null; trace_id: string | null; actions: NeedAction[];
}
/** A job the form can start from. */
export interface JobOffer { key: string; name: string; what: string; when_say: string; repo?: string; tests?: string[] }
export interface LinesAnswer { offers?: JobOffer[]; jobs: LineView[]; bad: { repo: string; file: string; why: string }[]; read_at: string; keeper: { alive: boolean; last_tick_at: string | null } }
export const getLines = (): Promise<LinesAnswer> => get<LinesAnswer>("/v1/jobs");

// ---- Where a person is told (server routes/connections.ts, notices.ts). ----
export interface NoticeChoice {
  person: string; /** why this Hub tells this person nothing itself, or null */ say?: string | null; channels: string[]; available: { channel: string; set: boolean; off: boolean; where: string; stand_in: boolean }[];
  record: { question_key: string; channel: string; outcome: "delivered" | "failed" | "unknown"; note: string | null; stand_in: boolean; at: string; run: { source_id: string; run_id: string } | null }[];
}
export const getNoticeChoice = (): Promise<NoticeChoice> => get<NoticeChoice>("/v1/notices/choice");
export const putNoticeChoice = (channels: string[]): Promise<NoticeChoice> => sendJson("PUT", "/v1/notices/choice", { channels });


// ---- Delivery and the journeys a repository must not break (server routes/ship.ts). Buttons come only from `can` and `can_undo`; every sentence is the server's. ----
export type DeliverStateName = "opened" | "answering" | "up_to_date" | "answered" | "armed" | "waiting_for_merge" | "merged" | "preview" | "staging" | "waiting_for_yes" | "live" | "watching" | "stayed" | "taken_back" | "stopped";
export type DeliverUndo = "disarm" | "revert" | "take_back_preview" | "take_back_staging" | "take_back_production";
/** by null: Loki. */
export interface DeliverStep { n: number; at: string; state: DeliverStateName; act: string | null; by: string | null; say: string; ok: boolean; undo: DeliverUndo | null; undone: boolean; ids: Readonly<Record<string, string | null>>; trace_id: string | null }
export interface DeliveryChangeView { auto_rehearse?: boolean; change: string; pr_url: string; title: string; state: DeliverStateName; say: string; waits: string | null; run_id: string | null; trace_id: string | null; head?: string | null; armed_head?: string | null; merge_commit?: string | null; merged_at?: string | null; live_at?: string | null; rehearsal?: boolean; steps: (DeliverStep & { can_undo: boolean })[] }
export interface DeliveryState { on: boolean; by: string | null; targets: string[]; until: string | null; limit_usd: number | null; spent_usd: number }
export interface DeliveryView {
  requested_repo?: string;
  rehearsal_control?: { target: string; target_sha256: string; enabled: boolean; review: string };
  unreadable?: number;
  hold?: { kind: "unreadable" | "cancellation" | "confirmation" | "approval"; change: string | null; say: string };
  available_targets?: { name: string; target_sha256: string; rehearsal: boolean }[];
  failing?: { change: string; pr_url: string; at: string; say: string; step: number | null }[];
  repo: string; state: DeliveryState; say: string; will: string[]; still_yours: string[]; price: { per_change_usd: number | null; say: string }; limit_say: string; journeys: { confirmed: number; shown_to_fail: number; say: string }; host: { can_arm: boolean; say: string };
  changes: DeliveryChangeView[]; batches: { target: string; commit: string; changes: string[]; approvers: string[]; rehearsal?: boolean; say: string; /** who already said yes */ yes_by?: string; /** this viewer is a named approver who may press */ you?: boolean }[]; taken_back: { change: string; pr_url: string; at: string; say: string; revert_url: string | null; answered: boolean; /** what Loki did about a repair; absent on an older server */ repair?: { say: string; work: string | null; active?: boolean } | null; /** this viewer may start one now */ can_repair?: boolean }[]; can: ("on" | "off")[];
}
export interface JourneyResult { ok: boolean | null; say: string; at: string; commit: string | null }
export interface JourneyView {
  review?: string;
  coverage?: { files: string[]; path: string; input: string; limit?: number;
    range?: { min: number; max: number } & ({ kind: "threshold" } |
      { kind: "linear"; multiplier: number; offset: number; prefix: string; suffix: string });
    cases: { value: string | number; status: number; body: string }[] };
  id: string; words: string; expected: string; wrong: string[]; kind: "http" | "browser"; routes: string[]; check: string; sha256: string;
  state: "proposed" | "confirmed" | "changed"; by: string | null; at: string | null; shown_to_fail: JourneyResult | null; head: JourneyResult | null; live: (JourneyResult & { target: string }) | null; flaky: boolean; counts: boolean; can: ("confirm" | "remove" | "check")[]; say: string;
}
export interface JourneysState { repo: string; journeys: JourneyView[]; confirmed: number; shown_to_fail: number; can: "propose"[]; say: string }
export interface DeliveryOnAsk { targets?: string[]; target_sha256?: string[]; merge_only?: true; until?: string; limit_usd?: number }
/** What a press came to. A refusal the command answers with ok false is an error here, so it is never drawn as done. */
async function shipPost(path: string, body: unknown): Promise<string> {
  const j = await postJson<{ ok?: boolean; say?: string }>(path, body);
  if (j.ok === false) throw new Error(j.say ?? "Loki did not do it.");
  return j.say ?? "Done.";
}
export async function getDelivery(repo: string): Promise<DeliveryView> {
  const view = await get<DeliveryView>(`/v1/ship/delivery?repo=${encodeURIComponent(repo)}`);
  const name = repo.toLowerCase(), key = view.repo.toLowerCase();
  // Older Hubs only identify the default host. Other hosts need the server's explicit slug resolution.
  const matches = view.requested_repo === undefined
    ? key === name || key === `github.com/${name}`
    : view.requested_repo === repo && key.endsWith(`/${name}`);
  if (!matches) throw new Error("Delivery belongs to a different repository. Refresh to try again.");
  return view;
}
export const deliveryOn = (repo: string, ask: DeliveryOnAsk = {}): Promise<string> => shipPost("/v1/ship/delivery/on", { repo, ...ask });
export const setRehearsal = (repo: string, enabled: boolean, review: string): Promise<string> => shipPost("/v1/ship/delivery/rehearsal", { repo, enabled, review });
export const startRepair = (repo: string, change: string): Promise<string> => shipPost("/v1/ship/delivery/repair", { repo, change });
export const deliveryOff = (repo: string): Promise<string> => shipPost("/v1/ship/delivery/off", { repo });
export const deliveryUndo = (repo: string, change: string, step: number): Promise<string> => shipPost("/v1/ship/delivery/undo", { repo, change, step });
export const getJourneys = (repo: string): Promise<JourneysState> => get<JourneysState>(`/v1/ship/journeys?repo=${encodeURIComponent(repo)}`);
export const journeysPropose = (repo: string): Promise<string> => shipPost("/v1/ship/journeys/propose", { repo });
export const journeysConfirm = (repo: string, id: string, review: string): Promise<string> => shipPost("/v1/ship/journeys/confirm", { repo, id, review });
export const journeysRemove = (repo: string, id: string, review: string): Promise<string> => shipPost("/v1/ship/journeys/remove", { repo, id, review });
export const journeysCheck = (repo: string): Promise<string> => shipPost("/v1/ship/journeys/check", { repo });
