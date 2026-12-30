/**
 * Loki Mode SDK - Public API
 *
 * loki-mode-sdk - TypeScript/Node.js SDK for the Loki Mode Control Plane API.
 *
 * Usage:
 *   import { AutonomiClient } from 'loki-mode-sdk';
 *   // Defaults: LOKI_CONTROL_URL, else http://127.0.0.1:47821 (the Control Plane); token: LOKI_CONTROL_TOKEN.
 *   const client = new AutonomiClient();
 *   const runs = await client.listRuns();
 */
export { AutonomiClient, DEFAULT_BASE_URL, defaultBaseUrl } from './client.js';
export type { PrDecision } from './client.js';
export type { ClientOptions, Project, Task, Run, RunEvent, Tenant, ApiKey, AuditEntry, AuditQueryParams, AuditVerifyResult, } from './types.js';
export { AutonomiError, AuthenticationError, ForbiddenError, NotFoundError, NotAvailableOnControlPlaneError, } from './errors.js';
//# sourceMappingURL=index.d.ts.map