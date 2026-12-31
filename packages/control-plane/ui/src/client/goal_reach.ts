// Who a long goal's change reaches: GET /v1/programs/:id/reach (server/goal_reach.ts goalReach). Unknown stays "unknown": never none, never zero.
// New file: no client file holds this read.
import { get } from "../api";

export interface ReachOwners { state: "known" | "unknown"; teams: { id: string; name: string }[]; declared: { owner: string; source: string }[] }
export interface ReachConsumer { repo: string; via: string; possible: boolean; owners: ReachOwners }
export interface ReachRepository { repo: string | null; name: string; owners: ReachOwners; consumers: { state: "known" | "unknown"; list: ReachConsumer[]; say: string } }
export interface GoalReachRead { program_id: string; complete: boolean; repositories: ReachRepository[] | null; say: string }

export const getGoalReach = (id: string, repo: string): Promise<GoalReachRead> =>
  get(`/v1/programs/${encodeURIComponent(id)}/reach?repo=${encodeURIComponent(repo)}`, { fresh: true });
