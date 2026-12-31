// The team budget calls and their shape. New file: the calls of routes/team_pools.ts have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface PoolRow { team: string; name: string; spent_usd: number | null; /** above 0, spent_usd is only the known part */ unpriced_runs?: number; pool_usd: number | null; owner: string | null; people: number; repos: number; regional_capacity?: { region: string; repos: number; authorized: number; recently_polling: number; free_slots: number | null }[] | null }
export interface PoolsAnswer { teams: PoolRow[]; /** the organisation these teams are of */ org?: string; month: string; say: string; can: { set: boolean } }

export const getPools = (): Promise<PoolsAnswer> => hubGet<PoolsAnswer>("/v1/teams/pools");
/** expected: the budget as it was read; the server answers 409 with the current one when it changed since. */
export interface Budget { usd: number | null; owner: string | null }
export const setPool = (team: string, usd: number, owner: string, expected?: Budget): Promise<PoolsAnswer> => sendJson("PUT", "/v1/teams/pools", { team, usd, owner, expected });
export const removePool = (team: string, expected?: Budget): Promise<PoolsAnswer> => sendJson("DELETE", `/v1/teams/pools?team=${encodeURIComponent(team)}`, { expected });
