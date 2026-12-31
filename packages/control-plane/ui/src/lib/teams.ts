// The team budget calls and their shape. New file: the calls of routes/team_pools.ts have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface PoolRow { team: string; name: string; spent_usd: number | null; /** above 0, spent_usd is only the known part */ unpriced_runs?: number; pool_usd: number | null; owner: string | null; people: number; repos: number; regional_capacity?: { region: string; repos: number; authorized: number; recently_polling: number; free_slots: number | null }[] | null }
export interface PoolsAnswer { teams: PoolRow[]; month: string; say: string; can: { set: boolean } }

export const getPools = (): Promise<PoolsAnswer> => hubGet<PoolsAnswer>("/v1/teams/pools");
export const setPool = (team: string, usd: number, owner: string): Promise<PoolsAnswer> => sendJson("PUT", "/v1/teams/pools", { team, usd, owner });
export const removePool = (team: string): Promise<PoolsAnswer> => sendJson("DELETE", `/v1/teams/pools?team=${encodeURIComponent(team)}`, {});
