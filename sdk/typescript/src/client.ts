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

const NO_PROJECTS = 'runs are grouped by repository, not projects; use listRuns()';
const NO_TENANTS = 'the Control Plane serves one local user and has no tenants';
const ONE_TOKEN = 'the Control Plane uses one bearer token, set by LOKI_CONTROL_TOKEN where it runs';
const NO_QUEUE = 'the Control Plane has no task queue; listTasks() reads the current run\'s tasks (read-only)';

/** A rejected promise, before any request, for a method with no Control Plane equivalent. */
function unavailable<T>(method: string, instead: string): Promise<T> {
  return Promise.reject(new NotAvailableOnControlPlaneError(0, method, undefined, instead));
}

export class AutonomiClient {
  private baseUrl: string;
  private token?: string;
  private timeout: number;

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

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new AutonomiError(msg, 0);
    } finally {
      clearTimeout(timeoutId);
    }

    const responseText = await response.text();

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

    return JSON.parse(responseText) as T;
  }

  // ------------------------------------------------------------------
  // Status
  // ------------------------------------------------------------------

  async getStatus(): Promise<Record<string, unknown>> {
    return this._request<Record<string, unknown>>('GET', '/api/status');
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

  async listTasks(projectId?: number, status?: string): Promise<Task[]> {
    const params: Record<string, string> = {};
    if (projectId !== undefined) params.project_id = String(projectId);
    if (status !== undefined) params.status = status;
    return this._request<Task[]>('GET', '/api/tasks', undefined, params);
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

  /** Runs, newest first; status is running or completed. A projectId is refused: runs are not grouped into projects. */
  async listRuns(projectId?: number, status?: string): Promise<Run[]> {
    if (projectId !== undefined) return unavailable('listRuns(projectId)', 'runs are not grouped into projects; omit projectId');
    const params: Record<string, string> = {};
    if (status !== undefined) params.status = status;
    return this._request<Run[]>('GET', '/api/v2/runs', undefined, params);
  }

  /** runId: "source:run" (as listRuns returns it) or a bare run id. */
  async getRun(runId: number | string): Promise<Run> {
    return this._request<Run>('GET', `/api/v2/runs/${encodeURIComponent(String(runId))}`);
  }

  async cancelRun(_runId: number): Promise<Run> {
    return unavailable('cancelRun', 'run `loki stop` in the run\'s repository (or POST /v1/control/stop on a loopback Control Plane)');
  }

  async replayRun(_runId: number): Promise<Run> {
    return unavailable('replayRun', 'start a new run with `loki start` (or POST /v1/start on a loopback Control Plane)');
  }

  /** A run's events, oldest first (the Control Plane answers {run_id, events: [{seq, ts, type, stage}]}). */
  async getRunTimeline(runId: number | string): Promise<RunEvent[]> {
    type CpEvent = { seq: number; ts: string; type: string; stage?: string | null };
    const r = await this._request<{ run_id?: string; events?: CpEvent[] } | RunEvent[]>('GET', `/api/v2/runs/${encodeURIComponent(String(runId))}/timeline`);
    if (Array.isArray(r)) return r;
    const rid = r?.run_id ?? runId;
    return (r?.events ?? []).map((e) => ({ id: e.seq, run_id: rid, event_type: e.type, ...(e.stage ? { phase: e.stage } : {}), timestamp: e.ts }));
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
      const page: { actions?: CpAction[]; next_cursor?: string | null } = await this._request('GET', '/v1/audit', undefined, { limit: '200', cursor });
      for (const a of page?.actions ?? []) {
        const ts = a.ts ?? '';
        if (params?.action !== undefined && a.kind !== params.action) continue;
        if (params?.start_date !== undefined && ts < params.start_date) continue;
        if (params?.end_date !== undefined && ts >= `${params.end_date}\uffff`) continue;
        out.push({ timestamp: ts, action: a.kind ?? '', resource_type: '', resource_id: a.target ?? '', ...(a.actor ? { user_id: a.actor } : {}), success: a.result === 'ok' });
      }
      cursor = page?.next_cursor ?? null;
    }
    return out.slice(0, limit);
  }

  async verifyAudit(): Promise<AuditVerifyResult> {
    return unavailable('verifyAudit', 'the Control Plane audit log has no hash chain to verify; `loki verify` checks a run\'s own sealed event log');
  }
}
