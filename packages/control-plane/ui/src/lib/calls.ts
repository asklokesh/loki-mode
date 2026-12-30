// Typed calls for the four parts of the look-after train: Look after this app (GET and POST /v1/ship/look-after), Update on main (POST /v1/changes/:id/update and the
// update part of GET /v1/changes/:id), what a run costs (GET /v1/cost/run) and who steps in (GET, POST and DELETE /v1/providers/stand-ins). New file: api.ts is changed by other
// branches at the same time, and these are one feature. Each returns the answer or throws HttpError, whose message is the server's own sentence.
import { sendJson, type PartMark } from "../api";
import { hubGet } from "./pages";

const qs = (o: Record<string, string | null | undefined>): string => {
  const p = Object.entries(o).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "").map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  return p.length ? `?${p.join("&")}` : "";
};

export type ProblemState = "watching" | "fix_proposed" | "live" | "stopped" | "still_happening" | "cannot_tell";
export interface ProblemView { deployment?: { id: string; repo: string; target: string; environment: "production"; commit: string | null } | null; id: string; title: string; times: number; first_at: string; last_at: string; state: ProblemState; say: string; work: { source_id: string | null; run_id: string | null; pr_url: string | null; label: string | null } | null; live_at: string | null; before: number | null; after: number | null; checked_at: string | null }
export interface LookAfterAnswer { target: string; on: boolean; waits: boolean; job: string | null; monitor_owner?: string | null; address: string | null; sender: string; sender_at?: string | null; say: string; mark: PartMark; can: { switch: boolean }; shown?: JobShown | null; problems: ProblemView[] }
/** A job file nobody said yes to yet, as the person has to read it; the yes names its sha256. */
export interface JobShown { file: string; sha256: string; what: string; where: string; senders: string[]; leave: { actions: string[]; until?: string; limit?: number; limit_usd?: number }; owner: string; stand_in: string }
export const getLookAfter = (target: string, repo: string | null): Promise<LookAfterAnswer> => hubGet(`/v1/ship/look-after${qs({ target, repo })}`);
export const setLookAfter = (target: string, repo: string | null, on: boolean, sha256: string | null = null): Promise<LookAfterAnswer> => sendJson("POST", "/v1/ship/look-after", { target, ...(repo ? { repo } : {}), on, ...(on && sha256 ? { sha256 } : {}) });

export type UpdateState = "running" | "updated" | "not_updated" | "up_to_date";
export interface ChangeUpdate {
  can: boolean; why: string | null; last: { at: string; state: UpdateState; say: string } | null;
  start_receipts?: boolean;
  own_receipt?: { state: "unconfirmed" | "recorded" | "accepted" | "refused"; result?: Exclude<UpdateState, "running"> } | null;
}
/** The update part of GET /v1/changes/:id; null when the server (an older one) sent none. */
export const getChangeUpdate = async (changeId: string, requestId?: string): Promise<ChangeUpdate | null> =>
  ((await hubGet<{ update?: ChangeUpdate }>(`/v1/changes/${encodeURIComponent(changeId)}${requestId ? `?update_request=${encodeURIComponent(requestId)}` : ""}`, { fresh: true })).update ?? null);
export const startUpdate = (changeId: string, requestId?: string): Promise<{ ok: boolean; say: string; request: string | null }> =>
  sendJson("POST", `/v1/changes/${encodeURIComponent(changeId)}/update`, requestId ? { request_id: requestId } : {});

export interface RunCostAnswer {
  ok: true; running: boolean; spent_usd: number | null; minutes: number | null;
  spend_coverage?: "complete" | "partial" | "unknown"; spend_reason?: string | null;
  quoted: { usd_low: number; usd_high: number; from: "here" | "other-projects"; runs: number } | null;
  pace: { usd: number | null; say: string } | null;
  bought: { lines_done: number | null; per_line_usd: number | null; merged: boolean | null; tries: number; per_merged_usd: number | null; own_retries_usd: number | null; say: string } | null;
}
export const getRunCost = (source: string, run: string): Promise<RunCostAnswer> => hubGet(`/v1/cost/run${qs({ source, run })}`);

export interface StandInsAnswer { from: string; when_stops: string; can_say_yes: boolean; error: string | null; roles: { role: string; name: string; order: { model: string; endpoint: string | null; yes: "said" | "needed" | "not needed" }[] }[]; /** hosts with a yes that are in no list */ also?: string[] }
export const getStandIns = (): Promise<StandInsAnswer> => hubGet("/v1/providers/stand-ins");
export const sayStandInYes = (host: string): Promise<StandInsAnswer> => sendJson("POST", "/v1/providers/stand-ins/yes", { host });
export const takeStandInYesBack = (host: string): Promise<StandInsAnswer> => sendJson("DELETE", "/v1/providers/stand-ins/yes", { host });
