// Reads about one goal that the goal page asks for when a person is about to act on it.
import { filterQs, get } from "../api";

export interface StopConsumer { repo: string; via: string; possible: boolean }
/** GET /v1/programs/:id/if-stopped (server/goal_reach.ts goalStopEffects). `effects` is null when the goal has no plan that can be read, and nothing else is sent then. */
export type IfStopped = { program_id: string; complete: boolean; say: string } & (
  | { effects: null }
  | {
    finished: boolean; stopped: boolean; what_stop_does: string[];
    effects: { part: string; title: string; repo: string | null; state: string; run_id: string | null; branch: string | null; say: string }[];
    effects_outside: { state: "unknown"; say: string };
    pull_requests: { repo: string | null; url: string; draft: boolean | null }[];
    queued: { item: string; repo: string | null; state: string }[] | null;
    dependants: {
      parts: { part: string; title: string; waits_on: string[] }[];
      lines_open: { id: string; text: string }[];
      repositories: { of: string; state: "known" | "unknown"; list: StopConsumer[]; say: string }[];
      other_goals: { state: "unknown"; say: string };
    };
    money: { cap_usd: number | null; spent_usd: number | null; not_spent_usd: number | null; held_on_hub_usd: number | null; released_by_stop_usd: null; say: string };
    reversal: string; owner: string;
  });

export const getIfStopped = (programId: string, repo?: string): Promise<IfStopped> => get<IfStopped>(`/v1/programs/${encodeURIComponent(programId)}/if-stopped${filterQs({}, { repo })}`);
