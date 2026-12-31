// The estate calls and their shape. New file: the calls of routes/estate.ts have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface EstateRule { id: string; key: string; version: string; by: string; yes: number; no: number; not_read: number; ask: string; repos?: string[]; shown?: string; started?: { wide_id: string | null; state: string; at: string; by: string; note: string | null } | null; can?: { start: boolean }; fell?: string[]; alone?: string | null }
export interface EstateRow { repo: string; facts: { key: string; value: string; evidence: string }[]; at: string; /** the last reading of the checkout failed */ failed?: boolean; /** what the reading could not read */ not_read?: string }
export interface EstateAnswer { rules: EstateRule[]; rows: EstateRow[]; say: string; can: { rule: boolean } }

export const getEstate = (): Promise<EstateAnswer> => hubGet<EstateAnswer>("/v1/estate");
export const addRule = (key: string, version: string): Promise<EstateAnswer> => sendJson("PUT", "/v1/estate/rules", { key, version });
export const removeRule = (id: string): Promise<EstateAnswer> => sendJson("DELETE", `/v1/estate/rules/${encodeURIComponent(id)}`, {});
export const startRule = (id: string, shown: string): Promise<EstateAnswer> => sendJson("POST", `/v1/estate/rules/${encodeURIComponent(id)}/start`, { yes: true, shown });
