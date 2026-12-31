/**
 * Autonomi SDK - Main Client
 *
 * Core client class for interacting with the Autonomi Control Plane API.
 * Uses Node.js built-in fetch (Node 18+). No external dependencies.
 */

import type {
  ClientOptions,
  Project,
  Task,
  ApiKey,
  AuditEntry,
  AuditQueryParams,
  AuditVerifyResult,
  Run,
  RunEvent,
  Tenant,
} from './types.js';

import {
  AutonomiError,
  AuthenticationError,
  ForbiddenError,
  NotFoundError,
  NotAvailableOnControlPlaneError,
} from './errors.js';

/** The Control Plane (`loki dashboard`). The classic dashboard server on port 57374 was removed. */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:47821';

const envOf = (): Record<string, string | undefined> =>
  ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env) ?? {};

/** LOKI_CONTROL_URL, else http://127.0.0.1:${LOKI_CONTROL_PORT} (default 47821). */
export function defaultBaseUrl(env: Record<string, string | undefined> = envOf()): string {
  const url = (env.LOKI_CONTROL_URL ?? '').trim();
  if (url) return url;
  const port = (env.LOKI_CONTROL_PORT ?? '').trim();
  return /^\d+$/.test(port) && port !== '0' ? `http://127.0.0.1:${port}` : DEFAULT_BASE_URL;
}

/** The recorded address and your token (~/.loki/control/token) when `url` is the Hub you started on this machine, else `url` alone. The token goes only to
 *  the address recorded beside it while that process runs, so no other program on the port receives it. Outside Node it is always `url` alone. */
async function ownHub(url: string): Promise<{ url: string; token?: string }> {
  type Node = { kill(pid: number, signal: 0): boolean; versions?: { node?: string } };
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i, port = loopback.exec(url)?.[1], proc = (globalThis as { process?: Node }).process;
  if (!port || !proc?.versions?.node) return { url };
  const load = (name: string): Promise<any> => import(name); // a name in a variable: a browser bundler leaves it alone
  try {
    const [fs, os] = [await load('node:fs'), await load('node:os')], read = (name: string): string => fs.readFileSync(`${os.homedir()}/.loki/control/${name}`, 'utf8');
    for (const name of ['instance.json', 'instance.throwaway.json']) {
      try {
        const rec = JSON.parse(read(name)) as { pid?: unknown; url?: unknown }, own = String(rec.url).replace(/\/+$/, '');
        if (loopback.exec(own)?.[1] === port && Number.isInteger(rec.pid) && proc.kill(rec.pid as number, 0)) return { url: own, token: read('token').trim() || undefined };
      } catch { /* no such record, or that Hub is gone */ }
    }
  } catch { /* no file system here */ }
  return { url };
}

const NO_PROJECTS = 'runs are grouped by repository, not projects; use listRuns()';
const NO_TENANTS = 'the Control Plane serves one local user and has no tenants';
const ONE_TOKEN = 'the Control Plane uses one bearer token, set by LOKI_CONTROL_TOKEN where it runs';
const NO_QUEUE = 'the Control Plane has no task queue; use listRuns() for runs and GET /v1/queue/items for queued work';

/** A run as /v1/runs answers it; the SDK names it "source:run". */
type CpRun = Run & { source_id: string; run_id: string };
const named = (r: CpRun): Run => ({ ...r, id: `${r.source_id}:${r.run_id}` });

/** A rejected promise, before any request, for a method with no Control Plane equivalent. */
function unavailable<T>(method: string, instead: string): Promise<T> {
  return Promise.reject(new NotAvailableOnControlPlaneError(0, method, undefined, instead));
}

/** Advisory check result for the requested revisions. */
export type PrDecision = {
  version: 1;
  head: string | null;
  base: string | null;
  target: string | null;
  evidence_ref: string;
  outcome: 'verified' | 'failed' | 'unproven' | 'blocked' | 'stalled' | 'stale';
  basis: string;
  follow_up: string;
  merge_authorized: false;
  requested?: { head: string; base: string };
} | { outcome: 'unknown'; merge_authorized: false };

// The words the Hub's audit log writes for an action that was done. Any other word reads as not done.
const DONE = new Set([
  'ok', 'saved', 'updated', 'removed', 'delivered', 'published', 'done', 'added', 'lifted', 'claimed',
  'stopped', 'cancelled', 'queued', 'already queued', 'started', 'accepted', 'recorded', 'revoked', 'trusted', 'allowed',
  'verified', 'made', 'pushed', 'armed', 'posted', 'registered', 'deleted', 'asked', 'paused', 'running',
  'requeued', 'deferred', 'bound', 'sealed', 'settled', 'leased', 'permanently_voided', 'repeat', 'unchanged', 'deduped',
  'undone',
]);
// These kinds record a stage, a checkpoint name or a digest where the result word goes: the row itself is the done action.
const NO_WORD = new Set(['queue.stage', 'queue.checkpoint', 'queue.finish_receipt']);
// run.answer and chat.answer record the HTTP status.
const succeeded = (a: { kind?: string; result?: string }): boolean =>
  /^\d{3}$/.test(a.result ?? '') ? a.result!.startsWith('2') : DONE.has(a.result ?? '') || NO_WORD.has(a.kind ?? '');

export class AutonomiClient {
  private baseUrl: string;
  private token?: string;
  private timeout: number;
  /** set when no token was given: looked up once, before the first request */
  private own?: Promise<void>;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/$/, '');
    this.token = options.token ?? (envOf().LOKI_CONTROL_TOKEN || undefined);
    this.timeout = options.timeout ?? 30000;
  }

  // ------------------------------------------------------------------
  // Private request helper
  // ------------------------------------------------------------------

  async _request<T>(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>
  ): Promise<T> {
    if (this.token === undefined) await (this.own ??= ownHub(this.baseUrl).then((h) => { this.baseUrl = h.url; this.token = h.token; }));
    let url = `${this.baseUrl}${path}`;

    if (params && Object.keys(params).length > 0) {
      const search = new URLSearchParams(params);
      url += `?${search.toString()}`;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    let response: Response, responseText: string;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timeoutId); // the timeout is for the answer to begin, as before
      responseText = await response.text();
    } catch (err) {
      const e = err as { message?: string; cause?: { code?: string; message?: string } };
      throw new AutonomiError(`${method} ${path} got no answer: ${e.cause?.code || e.cause?.message || e.message || 'network error'}`, 0);
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      const statusCode = response.status;
      let message = responseText;
      try {
        const parsed = JSON.parse(responseText);
        message = parsed.error || parsed.message || parsed.detail || responseText;
      } catch {
        // use raw text
      }

      switch (statusCode) {
        case 401:
          throw new AuthenticationError(message, responseText);
        case 403:
          throw new ForbiddenError(message, responseText);
        case 404:
          throw new NotFoundError(message, responseText);
        case 410:
        case 501:
          throw new NotAvailableOnControlPlaneError(statusCode, `${method} ${path}`, responseText);
        default:
          throw new AutonomiError(message, statusCode, responseText);
      }
    }

    if (responseText.length === 0) {
      return undefined as unknown as T;
    }

    try {
      return JSON.parse(responseText) as T;
    } catch {
      throw new AutonomiError(`${method} ${path} did not answer with JSON: is ${this.baseUrl} a Loki Hub?`, response.status, responseText);
    }
  }

  /** GET an answer that must carry `field`. Another program's answer is an error, never an empty list or a zero. */
  private async read<T>(path: string, field: string, kind: 'array' | 'number' | 'string', params?: Record<string, string>): Promise<T> {
    const answer = await this._request<Record<string, unknown> | undefined>('GET', path, undefined, params), v = answer?.[field];
    if (kind === 'array' ? !Array.isArray(v) : typeof v !== kind) throw new AutonomiError(`GET ${path} answered without ${field}: is ${this.baseUrl} a Loki Hub?`, 0);
    return answer as T;
  }

  // ------------------------------------------------------------------
  // Status
  // ------------------------------------------------------------------

  /** The Control Plane's health and version, with status running or idle and how many runs are active. */
  async getStatus(): Promise<Record<string, unknown>> {
    const { runs_running: active } = await this.read<{ runs_running: number }>('/v1/stats', 'runs_running', 'number');
    return { ...(await this.read<Record<string, unknown>>('/health', 'service', 'string')), status: active ? 'running' : 'idle', active_sessions: active };
  }

  // ------------------------------------------------------------------
  // Projects
  // ------------------------------------------------------------------

  async listProjects(): Promise<Project[]> {
    return unavailable('listProjects', NO_PROJECTS);
  }

  async getProject(_projectId: number): Promise<Project> {
    return unavailable('getProject', NO_PROJECTS);
  }

  async createProject(_name: string, _description?: string): Promise<Project> {
    return unavailable('createProject', NO_PROJECTS);
  }

  // ------------------------------------------------------------------
  // Tasks
  // ------------------------------------------------------------------

  async listTasks(_projectId?: number, _status?: string): Promise<Task[]> {
    return unavailable('listTasks', NO_QUEUE);
  }

  async getTask(_taskId: number): Promise<Task> {
    return unavailable('getTask', NO_QUEUE);
  }

  async createTask(_projectId: number, _title: string, _description?: string): Promise<Task> {
    return unavailable('createTask', NO_QUEUE);
  }

  // ------------------------------------------------------------------
  // API Keys
  // ------------------------------------------------------------------

  async listApiKeys(): Promise<ApiKey[]> {
    return unavailable('listApiKeys', ONE_TOKEN);
  }

  async createApiKey(_name: string, _role?: string): Promise<ApiKey & { token: string }> {
    return unavailable('createApiKey', ONE_TOKEN);
  }

  async rotateApiKey(_identifier: string, _gracePeriodHours?: number): Promise<Record<string, unknown>> {
    return unavailable('rotateApiKey', ONE_TOKEN);
  }

  async deleteApiKey(_identifier: string): Promise<void> {
    return unavailable('deleteApiKey', ONE_TOKEN);
  }

  // ------------------------------------------------------------------
  // Runs
  // ------------------------------------------------------------------

  /** The newest 50 runs, or the newest 50 with that status (running or completed). A projectId is refused: runs are not grouped into projects. */
  async listRuns(projectId?: number, status?: string): Promise<Run[]> {
    if (projectId !== undefined) return unavailable('listRuns(projectId)', 'runs are not grouped into projects; omit projectId');
    if (status !== undefined && status !== 'running' && status !== 'completed') throw new AutonomiError('status must be running or completed', 0);
    const out: Run[] = [];
    for (let cursor: string | null = '0'; cursor !== null && out.length < 50;) {
      const page: { runs: CpRun[]; next_cursor: string | null } = await this.read('/v1/runs', 'runs', 'array', { limit: status === undefined ? '50' : '200', cursor });
      out.push(...page.runs.filter((r) => status === undefined || r.status === status).map(named));
      cursor = page.next_cursor;
    }
    return out.slice(0, 50);
  }

  /** Read the current check by permalink and exact pins. Missing evidence is unknown. */
  async getPrDecision(repo: string, pr: number, head: string, base: string, check: string): Promise<PrDecision> {
    const unknown = { outcome: 'unknown', merge_authorized: false } as const;
    let response: { decision?: Exclude<PrDecision, typeof unknown>; requested?: { head: string; base: string } };
    try {
      response = await this._request('GET', '/v1/verify-pr/proof', undefined,
        { repo, pr: String(pr), head, base, check, decision: '1' });
    } catch (err) {
      if (err instanceof NotFoundError) return unknown;
      throw err;
    }
    const d = response?.decision;
    const staleRequest = d?.outcome === 'stale' && d.head === null && d.base === null && d.target === null &&
      response.requested?.head === head && response.requested.base === base;
    if (d?.version !== 1 || (!staleRequest && (d.head !== head || d.base !== base)) || d.merge_authorized !== false ||
        (d.target !== null && d.target !== base) || typeof d.basis !== 'string' || !d.basis ||
        typeof d.follow_up !== 'string' || !d.follow_up ||
        typeof d.evidence_ref !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(d.evidence_ref) ||
        !['verified', 'failed', 'unproven', 'blocked', 'stalled', 'stale'].includes(d.outcome)) return unknown;
    if (d.outcome === 'verified' && (d.target !== base || d.basis !== 'independent_check')) return unknown;
    return staleRequest ? { ...d, requested: { head, base } } : d;
  }

  /** runId: "source:run" (as listRuns returns it) or a bare run id. */
  async getRun(runId: number | string): Promise<Run> {
    return named(await this.read<CpRun>(`/v1/runs/${encodeURIComponent(String(runId))}`, 'run_id', 'string'));
  }

  async cancelRun(_runId: number): Promise<Run> {
    return unavailable('cancelRun', 'POST /v1/control/stop with {"run_id":"<run ID>"} on a loopback Control Plane, or run `loki stop` in the repository');
  }

  async replayRun(_runId: number): Promise<Run> {
    return unavailable('replayRun', 'start a new run with `loki start` (or POST /v1/start on a loopback Control Plane)');
  }

  /** A run's events, oldest first. */
  async getRunTimeline(runId: number | string): Promise<RunEvent[]> {
    type CpEvent = { seq: number; ts: string; type: string; stage: string | null; data: Record<string, unknown> };
    const key = String(runId).includes(':') ? String(runId) : String((await this.getRun(runId)).id), i = key.indexOf(':'), out: RunEvent[] = [];
    const path = `/v1/runs/${encodeURIComponent(key.slice(0, i))}/${encodeURIComponent(key.slice(i + 1))}/events`;
    for (let after: number | null = -1; after !== null;) {
      const page: { events: CpEvent[]; next_after: number | null; has_more: boolean } = await this.read(path, 'events', 'array', { limit: '500', ...(after >= 0 ? { after: String(after) } : {}) });
      out.push(...page.events.map((e) => ({ id: e.seq, run_id: key, event_type: e.type, ...(e.stage ? { phase: e.stage } : {}), details: e.data, timestamp: e.ts })));
      after = page.has_more ? page.next_after : null;
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Tenants
  // ------------------------------------------------------------------

  async listTenants(): Promise<Tenant[]> {
    return unavailable('listTenants', NO_TENANTS);
  }

  async getTenant(_tenantId: number): Promise<Tenant> {
    return unavailable('getTenant', NO_TENANTS);
  }

  async createTenant(_name: string, _description?: string): Promise<Tenant> {
    return unavailable('createTenant', NO_TENANTS);
  }

  async deleteTenant(_tenantId: number): Promise<void> {
    return unavailable('deleteTenant', NO_TENANTS);
  }

  // ------------------------------------------------------------------
  // Audit
  // ------------------------------------------------------------------

  /**
   * The Control Plane's audit log of operator actions (GET /v1/audit), newest first. action matches the entry's kind (for example
   * session.stop); start_date and end_date (inclusive, ISO dates) bound its timestamp. The route pages by cursor, so the filters apply here.
   */
  async queryAudit(params?: AuditQueryParams): Promise<AuditEntry[]> {
    type CpAction = { ts?: string; actor?: string; kind?: string; target?: string | null; result?: string };
    const limit = params?.limit ?? 100, out: AuditEntry[] = [];
    let cursor: string | null = '0';
    for (let i = 0; i < 100 && cursor !== null && out.length < limit; i++) {
      const page: { actions: CpAction[]; next_cursor?: string | null } = await this.read('/v1/audit', 'actions', 'array', { limit: '200', cursor });
      for (const a of page.actions) {
        const ts = a.ts ?? '';
        if (params?.action !== undefined && a.kind !== params.action) continue;
        if (params?.start_date !== undefined && ts < params.start_date) continue;
        if (params?.end_date !== undefined && ts >= `${params.end_date}\uffff`) continue;
        out.push({ timestamp: ts, action: a.kind ?? '', resource_type: '', resource_id: a.target ?? '', ...(a.actor ? { user_id: a.actor } : {}), success: succeeded(a) });
      }
      cursor = page.next_cursor ?? null;
    }
    return out.slice(0, limit);
  }

  async verifyAudit(): Promise<AuditVerifyResult> {
    return unavailable('verifyAudit', 'the Control Plane audit log has no hash chain to verify; `loki verify` checks a run\'s own sealed event log');
  }
}
