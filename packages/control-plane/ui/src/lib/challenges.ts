// A goal's challenged readings and runbook proposals (server/routes/decisions.ts): the four calls and their types.
// New file: no file in lib holds these calls, and api.ts has no function for them.
import { get, HttpError, sendJson } from "../api";

export type Which = "current" | "miss" | "first_after_replacement";
export type Resolution = "upheld" | "rejected" | "withdrawn";
export interface ReadingRef { record: string; sha256: string; which: Which }
export interface Challenge {
  id: number; record: string; sha256: string; reason: string; by: string; at: string; resolver: string;
  state: "open" | Resolution; resolved_by: string | null; resolved_at: string | null; resolution_reason: string | null;
  /** null: the goal could not be read, so whether that reading is still shown is not known */
  reading_shown: boolean | null;
}
export interface Proposal {
  miss: string; metric: string; direction: string; target: number; value: number | null; change: string; proposed_at: string;
  state: "proposed" | "accepted" | "declined"; decided_by: string | null; decided_at: string | null; note: string | null;
}
export interface Challenges { outcome_read: "read" | "not available"; readings: ReadingRef[]; disputed: boolean; challenges: Challenge[]; proposals: Proposal[] }

const path = (id: string, repo: string, tail: string): string => `/v1/goals/${encodeURIComponent(id)}/${tail}?repo=${encodeURIComponent(repo)}`;
export const getChallenges = (id: string, repo: string): Promise<Challenges> => get<Challenges>(path(id, repo, "challenges"), { fresh: true });
export const challengeReading = (id: string, repo: string, body: { record: string; sha256: string; reason: string; resolver: string }): Promise<unknown> =>
  sendJson("POST", path(id, repo, "challenges"), body);
export const resolveChallenge = (id: string, repo: string, n: number, body: { resolution: Resolution; reason: string }): Promise<unknown> =>
  sendJson("POST", path(id, repo, `challenges/${n}/resolve`), body);
export const decideProposal = (id: string, repo: string, miss: string, body: { decision: "accept" | "decline"; note?: string }): Promise<unknown> =>
  sendJson("POST", path(id, repo, `runbook-proposals/${encodeURIComponent(miss)}/decide`), body);

/** What a failed call means for the page. A 409 is read again; a 403 takes the forms away. */
export function refusalOf(e: unknown): { say: string; reread: boolean; denied: boolean } {
  const status = e instanceof HttpError ? e.status : 0;
  const sent = e instanceof HttpError ? e.body?.["error"] : undefined;
  return { say: typeof sent === "string" && sent ? sent : e instanceof Error ? e.message : String(e), reread: status === 409, denied: status === 403 };
}
