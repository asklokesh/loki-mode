// The sorted backlog calls (routes/backlog.ts). New file: no lib owns this route.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface BacklogRow { issue: string; title: string; reason: string; question: string | null; same_as: string | null; expected: Expected | null }
export interface BacklogAnswer { repo: string; groups: { grp: string; name: string; rows: BacklogRow[] }[]; sorted_at: string | null; on: boolean; say: string; can: { sort: boolean } }
export const getBacklog = (repo: string): Promise<BacklogAnswer> => hubGet<BacklogAnswer>(`/v1/backlog?repo=${encodeURIComponent(repo)}`);
export const sortBacklog = (repo: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("POST", "/v1/backlog/sort", { repo });
