/**
 * Autonomi SDK - TypeScript Interfaces
 *
 * Core data types for the Autonomi Control Plane API.
 */
export interface Project {
    id: number;
    name: string;
    description?: string;
    status: string;
    tenant_id?: number;
    created_at: string;
    updated_at: string;
}
export interface Task {
    id: number;
    project_id: number;
    title: string;
    description?: string;
    status: string;
    priority: string;
}
export interface Run {
    /** The Control Plane names a run "source:run". */
    id: number | string;
    project_id: number;
    status: string;
    trigger: string;
    config?: Record<string, unknown>;
    started_at: string;
    ended_at?: string;
    source_id?: string;
    run_id?: string;
    origin_repo?: string | null;
    verdict?: string | null;
    effective_verdict?: string | null;
    provider?: string | null;
    model?: string | null;
    title?: string | null;
    pr_url?: string | null;
    cost_usd?: number | null;
}
export interface RunEvent {
    /** The event's sequence number within its run. */
    id: number;
    run_id: number | string;
    event_type: string;
    phase?: string;
    details?: Record<string, unknown>;
    timestamp: string;
}
export interface Tenant {
    id: number;
    name: string;
    slug: string;
    description?: string;
    created_at: string;
}
export interface ApiKey {
    id: string;
    name: string;
    scopes: string[];
    role?: string;
    created_at: string;
    expires_at?: string;
    last_used?: string;
}
export interface AuditEntry {
    timestamp: string;
    action: string;
    resource_type: string;
    resource_id?: string;
    user_id?: string;
    success: boolean;
}
export interface AuditQueryParams {
    start_date?: string;
    end_date?: string;
    action?: string;
    limit?: number;
}
export interface AuditVerifyResult {
    valid: boolean;
    entries_checked: number;
}
export interface ClientOptions {
    /** Default: LOKI_CONTROL_URL, else http://127.0.0.1:${LOKI_CONTROL_PORT:-47821} (the Control Plane). */
    baseUrl?: string;
    /** Default: LOKI_CONTROL_TOKEN. */
    token?: string;
    timeout?: number;
}
//# sourceMappingURL=types.d.ts.map