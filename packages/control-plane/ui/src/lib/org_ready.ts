// The shapes and calls of the organisation readiness part. New file: no ui/src/lib module reads /v1/org/ready.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface RepoScanScope { repo: string; org: string; project: string; host: string }
export interface OrgReadyRow { repo: string; state: "ready" | "not_yet" | "not_read"; first_error: string | null; build_cmd: string | null; test_cmd: string | null; recipe_file: string | null; commit: string | null; at: string; running_since: string | null; step: "clone" | "install" | "build" | "test" | null; missing_secret: string | null; can_stop: boolean; scan_id?: string | null; completed_scan_id?: string; scan_scope?: RepoScanScope; inspection?: "static_manifest" }
export interface OrgReadyAnswer { owner: string | null; rows: OrgReadyRow[]; counts: { ready: number; not_yet: number; not_read: number }; /** the latest scan of each repository */ attempts?: { total: number; running: number; finished: number; stopped: number; closed_without_result: number; /** tries a later one replaced */ earlier?: { total: number; finished: number; stopped: number; closed_without_result: number } }; /** from the run records; null is not known; absent on an older Hub */ repositories?: { ran: number | null; delivered: number | null; delivery_unread: number | null; say: string }; scanning: boolean; say: string; can: { scan: boolean; forget: boolean; scan_repo?: boolean }; scan_scope?: RepoScanScope; scoped_scan?: RepoScanScope; scan_host?: string; generation?: string | null }

export const getOrgReady = (org?: string, repo?: string, fresh = false): Promise<OrgReadyAnswer> => {
  const qs = new URLSearchParams();
  if (org) qs.set("org", org);
  if (repo) qs.set("repo", repo);
  return hubGet(`/v1/org/ready${qs.size ? `?${qs}` : ""}`, { fresh });
};
export const scanOrg = (owner: string, host: string): Promise<OrgReadyAnswer> =>
  sendJson("POST", "/v1/org/ready/scan", { owner, host }, AbortSignal.timeout(15_000));
export const scanRepo = (only: RepoScanScope): Promise<OrgReadyAnswer> =>
  sendJson("POST", "/v1/org/ready/scan", { only }, AbortSignal.timeout(15_000));
export const stopRepo = (repo: string, scanId?: string | null): Promise<OrgReadyAnswer> => sendJson("POST", "/v1/org/ready/stop", { repo, ...(scanId ? { scan_id: scanId } : {}) });
export const forgetRepo = (repo: string): Promise<OrgReadyAnswer> => sendJson("DELETE", `/v1/org/ready?repo=${encodeURIComponent(repo)}`, {});
