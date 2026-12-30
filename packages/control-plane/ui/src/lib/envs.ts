// The saved environments as the Hub answers them. New file: no lib file reads /v1/envs.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export type EnvRuntime = { state: "unconfirmed"; reason: "multiple_worker_boxes" | "no_fresh_worker_observation" } |
  { state: "worker_reported"; environment: "worker_box"; head: string; run: string; box: string; observed_at: string; expires_at: string };
export interface EnvRow { repo: string; commit: string; ref?: string; store: string; state: string; size_bytes: number | null; at: string; last_start_ms: number | null; last_used_at: string | null; fell_back: boolean; note: string | null; kept_by: string; runtime?: EnvRuntime }
export interface EnvsAnswer { org_id?: string; rows: EnvRow[]; on: boolean; say: string; total_bytes: number; read_at?: string; runtime?: { scope: "worker_box"; deployment_state: "unconfirmed" }; can: { forget: boolean; keep: boolean } }

const query = (parts: Record<string, string | undefined>): string => {
  const q = new URLSearchParams(Object.entries(parts).filter((e): e is [string, string] => !!e[1])).toString();
  return q ? `?${q}` : "";
};
export const getEnvs = (org?: string): Promise<EnvsAnswer> => hubGet(`/v1/envs${query({ org })}`, { fresh: true });
export const getEnvOfRun = (run: string): Promise<{ say: string | null }> => hubGet(`/v1/envs/of${query({ run })}`);
export const forgetEnv = (repo: string, org?: string): Promise<EnvsAnswer> => sendJson("DELETE", `/v1/envs${query({ repo, org })}`, {});
