// The calls that decide a deploy and undo a change from the pages (server routes/ship.ts and routes/undo.ts). New file: api.ts holds reads and
// the generic senders; these are one feature. Each returns the answer or throws HttpError, whose message is the command's own sentence.
import { getShipPlan, sendJson, type ShipPlanAnswer } from "../api";
import { safeHttpsHref } from "./model";

export interface DecideBody { repo: string; target: string; environment: string; reason: string; /** production rollback only: the environment's name, typed */ confirm?: string }
export interface UndoPlanOf { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string }

export const acceptDeploy = (b: DecideBody): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/accept", b);
export const rollBackDeploy = (b: DecideBody): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/rollback", b);
const runPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/undo`;
export const planUndo = (source: string, run: string): Promise<{ plan: UndoPlanOf }> => sendJson("POST", runPath(source, run), {});
export const applyUndo = (source: string, run: string): Promise<{ ok: true; say: string }> => sendJson("POST", runPath(source, run), { apply: true });
/** The plan of a move, read before anyone says yes (GET /v1/ship/plan). */
export const planDeploy = getShipPlan;
/** The yes: sends the digest of the plan that was read. A changed plan answers 409 plan_changed (HttpError.code), and the page reads the plan again. */
export const moveDeploy = (b: { repo: string; target: string; environment: string; digest: string; confirm?: string }): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/to", b);
/** A named approver's yes to one build in production (the same route a yes from chat takes). */
export const sayYes = (b: { repo: string; target: string; environment: string; commit: string; by: string; via: string }): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/yes", b);
const BEST: readonly string[] = ["production", "staging", "preview"];
/** The address a deploy record of this repository holds, the most settled environment first; null when none holds one. */
export function appAddress(repos: readonly { repo: string; environments: readonly { environment: string; url: string | null }[] }[], repo: string): string | null {
  const name = repo.replace(/^github\.com\//, "");
  const found = repos.filter((r) => r.repo === repo || r.repo.replace(/^github\.com\//, "") === name || r.repo.endsWith(`/${name}`));
  const envs = found.flatMap((r) => r.environments).filter((e) => safeHttpsHref(e.url)).sort((a, b) => BEST.indexOf(a.environment) - BEST.indexOf(b.environment));
  return envs.length ? safeHttpsHref(envs[0]!.url) : null;
}
