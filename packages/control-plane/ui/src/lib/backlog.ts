// The sorted backlog calls (routes/backlog.ts). New file: no lib owns this route.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet, type FirstAnswer } from "./pages";

export interface BacklogRow { issue: string; title: string; reason: string; question: string | null; same_as: string | null; expected: Expected | null }
export interface Take { per_day: number; groups: string[]; taken_today: number; last_say: string | null; /** also go on when people write on its pull requests */ comments?: boolean; /** also go on when checks fail or the next step is Loki's own */ itself?: boolean }
export interface BacklogAnswer { take?: Take | null; take_offer?: { sentence: string; shown: string }; repo: string; groups: { grp: string; name: string; rows: BacklogRow[] }[]; sorted_at: string | null; on: boolean; say: string; can: { sort: boolean; take?: boolean }; answered_week?: number; /** the first piece of work the Hub proposes; an older server sends none */ first?: FirstAnswer }
export const getBacklog = (repo: string): Promise<BacklogAnswer> => hubGet<BacklogAnswer>(`/v1/backlog?repo=${encodeURIComponent(repo)}`);
export interface IssueAnswer { issue_url: string | null; answered: { by: string; at: string; url: string | null } | null; waiting_other: boolean; say: string | null }
export const getIssueAnswer = (run: string): Promise<IssueAnswer> => hubGet<IssueAnswer>(`/v1/backlog/answers?run=${encodeURIComponent(run)}`);
export const sortBacklog = (repo: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("POST", "/v1/backlog/sort", { repo });
export const offerTake = (repo: string, perDay: number, groups: string[], comments: boolean, itself: boolean): Promise<BacklogAnswer> => hubGet<BacklogAnswer>(`/v1/backlog?repo=${encodeURIComponent(repo)}&per_day=${perDay}&groups=${encodeURIComponent(groups.join(","))}${comments ? "&comments=1" : ""}${itself ? "&itself=1" : ""}`);
export const putTake = (repo: string, per_day: number, groups: string[], shown: string, comments: boolean, itself: boolean): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("PUT", "/v1/backlog/take", { repo, per_day, groups, yes: true, shown, comments, itself });
export const stopTake = (repo: string): Promise<BacklogAnswer> => sendJson<BacklogAnswer>("DELETE", `/v1/backlog/take?repo=${encodeURIComponent(repo)}`, {});
