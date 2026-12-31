/**
 * Autonomi SDK - Main Client
 *
 * Core client class for interacting with the Autonomi Control Plane API.
 * Uses Node.js built-in fetch (Node 18+). No external dependencies.
 */
import type { ClientOptions, Project, Task, ApiKey, AuditEntry, AuditQueryParams, AuditVerifyResult, Run, RunEvent, Tenant } from './types.js';
/** The Control Plane (`loki dashboard`). The classic dashboard server on port 57374 was removed. */
export declare const DEFAULT_BASE_URL = "http://127.0.0.1:47821";
/** LOKI_CONTROL_URL, else http://127.0.0.1:${LOKI_CONTROL_PORT} (default 47821). */
export declare function defaultBaseUrl(env?: Record<string, string | undefined>): string;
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
    requested?: {
        head: string;
        base: string;
    };
} | {
    outcome: 'unknown';
    merge_authorized: false;
};
export declare class AutonomiClient {
    private baseUrl;
    private token?;
    private timeout;
    /** set when no token was given: looked up once, before the first request */
    private own?;
    constructor(options?: ClientOptions);
    _request<T>(method: string, path: string, body?: unknown, params?: Record<string, string>): Promise<T>;
    /** GET an answer that must carry `field`. Another program's answer is an error, never an empty list or a zero. */
    private read;
    /** The Control Plane's health and version, with status running or idle and how many runs are active. */
    getStatus(): Promise<Record<string, unknown>>;
    listProjects(): Promise<Project[]>;
    getProject(_projectId: number): Promise<Project>;
    createProject(_name: string, _description?: string): Promise<Project>;
    listTasks(_projectId?: number, _status?: string): Promise<Task[]>;
    getTask(_taskId: number): Promise<Task>;
    createTask(_projectId: number, _title: string, _description?: string): Promise<Task>;
    listApiKeys(): Promise<ApiKey[]>;
    createApiKey(_name: string, _role?: string): Promise<ApiKey & {
        token: string;
    }>;
    rotateApiKey(_identifier: string, _gracePeriodHours?: number): Promise<Record<string, unknown>>;
    deleteApiKey(_identifier: string): Promise<void>;
    /** The newest 50 runs, or the newest 50 with that status (running or completed). A projectId is refused: runs are not grouped into projects. */
    listRuns(projectId?: number, status?: string): Promise<Run[]>;
    /** Read the current check by permalink and exact pins. Missing evidence is unknown. */
    getPrDecision(repo: string, pr: number, head: string, base: string, check: string): Promise<PrDecision>;
    /** runId: "source:run" (as listRuns returns it) or a bare run id. */
    getRun(runId: number | string): Promise<Run>;
    cancelRun(_runId: number): Promise<Run>;
    replayRun(_runId: number): Promise<Run>;
    /** A run's events, oldest first. */
    getRunTimeline(runId: number | string): Promise<RunEvent[]>;
    listTenants(): Promise<Tenant[]>;
    getTenant(_tenantId: number): Promise<Tenant>;
    createTenant(_name: string, _description?: string): Promise<Tenant>;
    deleteTenant(_tenantId: number): Promise<void>;
    /**
     * The Control Plane's audit log of operator actions (GET /v1/audit), newest first. action matches the entry's kind (for example
     * session.stop); start_date and end_date (inclusive, ISO dates) bound its timestamp. The route pages by cursor, so the filters apply here.
     */
    queryAudit(params?: AuditQueryParams): Promise<AuditEntry[]>;
    verifyAudit(): Promise<AuditVerifyResult>;
}
//# sourceMappingURL=client.d.ts.map