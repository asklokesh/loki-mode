// The saved environments as the Hub answers them. New file: no lib file reads /v1/envs.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface EnvRow { repo: string; commit: string; store: string; state: string; size_bytes: number | null; at: string; last_start_ms: number | null; last_used_at: string | null; fell_back: boolean; note: string | null }
export interface EnvsAnswer { rows: EnvRow[]; on: boolean; say: string; can: { forget: boolean } }

const query = (parts: Record<string, string | undefined>): string => {
  const q = new URLSearchParams(Object.entries(parts).filter((e): e is [string, string] => !!e[1])).toString();
  return q ? `?${q}` : "";
};
export const getEnvs = (org?: string): Promise<EnvsAnswer> => hubGet(`/v1/envs${query({ org })}`);
export const forgetEnv = (repo: string): Promise<EnvsAnswer> => sendJson("DELETE", `/v1/envs${query({ repo })}`, {});
