// The sorted backlog calls (routes/backlog.ts). New file: no lib owns this route.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface BacklogRow { issue: string; title: string; reason: string; question: string | null; same_as: string | null; expected: Expected | null }
export interface Take { per_day: number; groups: string[]; taken_today: number; last_say: string | null }
export interface BacklogAnswer { take?: Take | null; take_offer?: { sentence: string; shown: string }; repo: string; groups: { grp: string; name: string; rows: BacklogRow[] }[]; sorted_at: string | null; on: boolean; say: string; can: { sort: boolean; take?: boolean } }
export const getBacklog = (repo: string): Promise<BacklogAnswer> => hubGet<BacklogAnswer>(`/v1/backlog?repo=${encodeURIComponent(repo)}`);
export const sortBacklog = (repo: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("POST", "/v1/backlog/sort", { repo });
export const offerTake = (repo: string, perDay: number, groups: string[]): Promise<BacklogAnswer> => hubGet<BacklogAnswer>(`/v1/backlog?repo=${encodeURIComponent(repo)}&per_day=${perDay}&groups=${encodeURIComponent(groups.join(","))}`);
export const putTake = (repo: string, per_day: number, groups: string[], shown: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("PUT", "/v1/backlog/take", { repo, per_day, groups, yes: true, shown });
export const stopTake = (repo: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("DELETE", `/v1/backlog/take?repo=${encodeURIComponent(repo)}`, {});
