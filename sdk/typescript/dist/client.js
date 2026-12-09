"use strict";
/**
 * Autonomi SDK - Main Client
 *
 * Core client class for interacting with the Autonomi Control Plane API.
 * Uses Node.js built-in fetch (Node 18+). No external dependencies.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.AutonomiClient = exports.DEFAULT_BASE_URL = void 0;
exports.defaultBaseUrl = defaultBaseUrl;
const errors_js_1 = require("./errors.js");
/** The Control Plane (`loki dashboard`). The classic dashboard server on port 57374 was removed. */
exports.DEFAULT_BASE_URL = 'http://127.0.0.1:47821';
const envOf = () => (globalThis.process?.env) ?? {};
/** LOKI_CONTROL_URL, else http://127.0.0.1:${LOKI_CONTROL_PORT} (default 47821). */
function defaultBaseUrl(env = envOf()) {
    const url = (env.LOKI_CONTROL_URL ?? '').trim();
    if (url)
        return url;
    const port = (env.LOKI_CONTROL_PORT ?? '').trim();
    return /^\d+$/.test(port) && port !== '0' ? `http://127.0.0.1:${port}` : exports.DEFAULT_BASE_URL;
}
const NO_PROJECTS = 'runs are grouped by repository, not projects; use listRuns()';
const NO_TENANTS = 'the Control Plane serves one local user and has no tenants';
const ONE_TOKEN = 'the Control Plane uses one bearer token, set by LOKI_CONTROL_TOKEN where it runs';
const NO_QUEUE = 'the Control Plane has no task queue; listTasks() reads the current run\'s tasks (read-only)';
/** A rejected promise, before any request, for a method with no Control Plane equivalent. */
function unavailable(method, instead) {
    return Promise.reject(new errors_js_1.NotAvailableOnControlPlaneError(0, method, undefined, instead));
}
class AutonomiClient {
    baseUrl;
    token;
    timeout;
    constructor(options = {}) {
        this.baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/$/, '');
        this.token = options.token ?? (envOf().LOKI_CONTROL_TOKEN || undefined);
        this.timeout = options.timeout ?? 30000;
    }
    // ------------------------------------------------------------------
    // Private request helper
    // ------------------------------------------------------------------
    async _request(method, path, body, params) {
        let url = `${this.baseUrl}${path}`;
        if (params && Object.keys(params).length > 0) {
            const search = new URLSearchParams(params);
            url += `?${search.toString()}`;
        }
        const headers = {
            'Content-Type': 'application/json',
        };
        if (this.token) {
            headers['Authorization'] = `Bearer ${this.token}`;
        }
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);
        let response;
        try {
            response = await fetch(url, {
                method,
                headers,
                body: body != null ? JSON.stringify(body) : undefined,
                signal: controller.signal,
            });
        }
        catch (err) {
            clearTimeout(timeoutId);
            const msg = err instanceof Error ? err.message : 'Network error';
            throw new errors_js_1.AutonomiError(msg, 0);
        }
        finally {
            clearTimeout(timeoutId);
        }
        const responseText = await response.text();
        if (!response.ok) {
            const statusCode = response.status;
            let message = responseText;
            try {
                const parsed = JSON.parse(responseText);
                message = parsed.error || parsed.message || parsed.detail || responseText;
            }
            catch {
                // use raw text
            }
            switch (statusCode) {
                case 401:
                    throw new errors_js_1.AuthenticationError(message, responseText);
                case 403:
                    throw new errors_js_1.ForbiddenError(message, responseText);
                case 404:
                    throw new errors_js_1.NotFoundError(message, responseText);
                case 410:
                case 501:
                    throw new errors_js_1.NotAvailableOnControlPlaneError(statusCode, `${method} ${path}`, responseText);
                default:
                    throw new errors_js_1.AutonomiError(message, statusCode, responseText);
            }
        }
        if (responseText.length === 0) {
            return undefined;
        }
        return JSON.parse(responseText);
    }
    // ------------------------------------------------------------------
    // Status
    // ------------------------------------------------------------------
    async getStatus() {
        return this._request('GET', '/api/status');
    }
    // ------------------------------------------------------------------
    // Projects
    // ------------------------------------------------------------------
    async listProjects() {
        return unavailable('listProjects', NO_PROJECTS);
    }
    async getProject(_projectId) {
        return unavailable('getProject', NO_PROJECTS);
    }
    async createProject(_name, _description) {
        return unavailable('createProject', NO_PROJECTS);
    }
    // ------------------------------------------------------------------
    // Tasks
    // ------------------------------------------------------------------
    async listTasks(projectId, status) {
        const params = {};
        if (projectId !== undefined)
            params.project_id = String(projectId);
        if (status !== undefined)
            params.status = status;
        return this._request('GET', '/api/tasks', undefined, params);
    }
    async getTask(_taskId) {
        return unavailable('getTask', NO_QUEUE);
    }
    async createTask(_projectId, _title, _description) {
        return unavailable('createTask', NO_QUEUE);
    }
    // ------------------------------------------------------------------
    // API Keys
    // ------------------------------------------------------------------
    async listApiKeys() {
        return unavailable('listApiKeys', ONE_TOKEN);
    }
    async createApiKey(_name, _role) {
        return unavailable('createApiKey', ONE_TOKEN);
    }
    async rotateApiKey(_identifier, _gracePeriodHours) {
        return unavailable('rotateApiKey', ONE_TOKEN);
    }
    async deleteApiKey(_identifier) {
        return unavailable('deleteApiKey', ONE_TOKEN);
    }
    // ------------------------------------------------------------------
    // Runs
    // ------------------------------------------------------------------
    /** Runs, newest first; status is running or completed. A projectId is refused: runs are not grouped into projects. */
    async listRuns(projectId, status) {
        if (projectId !== undefined)
            return unavailable('listRuns(projectId)', 'runs are not grouped into projects; omit projectId');
        const params = {};
        if (status !== undefined)
            params.status = status;
        return this._request('GET', '/api/v2/runs', undefined, params);
    }
    /** runId: "source:run" (as listRuns returns it) or a bare run id. */
    async getRun(runId) {
        return this._request('GET', `/api/v2/runs/${encodeURIComponent(String(runId))}`);
    }
    async cancelRun(_runId) {
        return unavailable('cancelRun', 'run `loki stop` in the run\'s repository (or POST /v1/control/stop on a loopback Control Plane)');
    }
    async replayRun(_runId) {
        return unavailable('replayRun', 'start a new run with `loki start` (or POST /v1/start on a loopback Control Plane)');
    }
    /** A run's events, oldest first (the Control Plane answers {run_id, events: [{seq, ts, type, stage}]}). */
    async getRunTimeline(runId) {
        const r = await this._request('GET', `/api/v2/runs/${encodeURIComponent(String(runId))}/timeline`);
        if (Array.isArray(r))
            return r;
        const rid = r?.run_id ?? runId;
        return (r?.events ?? []).map((e) => ({ id: e.seq, run_id: rid, event_type: e.type, ...(e.stage ? { phase: e.stage } : {}), timestamp: e.ts }));
    }
    // ------------------------------------------------------------------
    // Tenants
    // ------------------------------------------------------------------
    async listTenants() {
        return unavailable('listTenants', NO_TENANTS);
    }
    async getTenant(_tenantId) {
        return unavailable('getTenant', NO_TENANTS);
    }
    async createTenant(_name, _description) {
        return unavailable('createTenant', NO_TENANTS);
    }
    async deleteTenant(_tenantId) {
        return unavailable('deleteTenant', NO_TENANTS);
    }
    // ------------------------------------------------------------------
    // Audit
    // ------------------------------------------------------------------
    /**
     * The Control Plane's audit log of operator actions (GET /v1/audit), newest first. action matches the entry's kind (for example
     * session.stop); start_date and end_date (inclusive, ISO dates) bound its timestamp. The route pages by cursor, so the filters apply here.
     */
    async queryAudit(params) {
        const limit = params?.limit ?? 100, out = [];
        let cursor = '0';
        for (let i = 0; i < 100 && cursor !== null && out.length < limit; i++) {
            const page = await this._request('GET', '/v1/audit', undefined, { limit: '200', cursor });
            for (const a of page?.actions ?? []) {
                const ts = a.ts ?? '';
                if (params?.action !== undefined && a.kind !== params.action)
                    continue;
                if (params?.start_date !== undefined && ts < params.start_date)
                    continue;
                if (params?.end_date !== undefined && ts >= `${params.end_date}\uffff`)
                    continue;
                out.push({ timestamp: ts, action: a.kind ?? '', resource_type: '', resource_id: a.target ?? '', ...(a.actor ? { user_id: a.actor } : {}), success: a.result === 'ok' });
            }
            cursor = page?.next_cursor ?? null;
        }
        return out.slice(0, limit);
    }
    async verifyAudit() {
        return unavailable('verifyAudit', 'the Control Plane audit log has no hash chain to verify; `loki verify` checks a run\'s own sealed event log');
    }
}
exports.AutonomiClient = AutonomiClient;
//# sourceMappingURL=client.js.map