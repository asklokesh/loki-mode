// The shapes and calls of the organisation readiness part. New file: no ui/src/lib module reads /v1/org/ready.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface OrgReadyRow { repo: string; state: "ready" | "not_yet" | "not_read"; first_error: string | null; build_cmd: string | null; test_cmd: string | null; recipe_file: string | null; commit: string | null; at: string; running_since: string | null; step: "clone" | "install" | "build" | "test" | null; missing_secret: string | null; can_stop: boolean }
export interface OrgReadyAnswer { owner: string | null; rows: OrgReadyRow[]; counts: { ready: number; not_yet: number; not_read: number }; scanning: boolean; say: string; can: { scan: boolean; forget: boolean } }

const scoped = (org?: string): string => (org ? `?org=${encodeURIComponent(org)}` : "");
export const getOrgReady = (org?: string): Promise<OrgReadyAnswer> => hubGet(`/v1/org/ready${scoped(org)}`);
export const scanOrg = (owner: string): Promise<OrgReadyAnswer> => sendJson("POST", "/v1/org/ready/scan", { owner });
export const stopRepo = (repo: string): Promise<OrgReadyAnswer> => sendJson("POST", "/v1/org/ready/stop", { repo });
export const forgetRepo = (repo: string): Promise<OrgReadyAnswer> => sendJson("DELETE", `/v1/org/ready?repo=${encodeURIComponent(repo)}`, {});
