// The calls that decide a deploy and undo a change from the pages (server routes/ship.ts and routes/undo.ts). New file: api.ts holds reads and
// the generic senders; these are one feature. Each returns the answer or throws HttpError, whose message is the command's own sentence.
import { getShipPlan, sendJson, type DeliveryChangeView, type DeliveryView, type ShipPlanAnswer } from "../api";

/** A repository as the cards and the delivery read name it: the code host, when there is one, dropped. */
export const cardRepo = (repo: string): string => { const p = repo.split("/"); return p.length >= 3 ? p.slice(1).join("/") : repo; };

/** Older servers only report a count. Never infer that delivery is clear from an empty list. */
export function deliveryHold(v: DeliveryView): DeliveryView["hold"] {
  return v.hold ?? (v.unreadable ? { kind: "unreadable", change: null,
    say: "Some delivery records could not be read. Check open pull requests on the code host and restore the missing history." } : undefined);
}

/** A run's verdict, a host's ability to merge, and a request to merge this exact revision are separate facts. */
export function deliveryLine(c: DeliveryChangeView): string {
  if (c.waits) return c.waits;
  if (c.state === "armed") {
    if (c.armed_head === undefined) return c.say; // older Hub
    return c.head && c.armed_head === c.head
      ? "Loki requested automatic merge. The code host has not confirmed the merge yet."
      : "The automatic merge request cannot be matched to this revision. Check the pull request.";
  }
  if (c.state === "answered") return "Loki answered the checks. Automatic merge is not confirmed.";
  if (c.rehearsal && ["live", "watching", "stayed"].includes(c.state)) return "This was a local rehearsal. It does not confirm a production deployment.";
  if (c.state === "waiting_for_yes" && c.auto_rehearse) return c.say;
  if (c.state === "waiting_for_yes") return c.rehearsal ? "The production rehearsal needs approval." : "Production needs approval for the staged build.";
  if (["live", "watching", "stayed"].includes(c.state) && !c.live_at) return "No production deployment was recorded for this change.";
  return c.say;
}

export interface DecideBody { repo: string; target: string; environment: string; reason: string; /** production rollback only: the environment's name, typed */ confirm?: string; gitops_move?: string; expected_deploy: string }
export interface UndoPlanOf { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string }

export const acceptDeploy = (b: DecideBody): Promise<unknown> => sendJson("POST", "/v1/ship/accept", b);
export const rollBackDeploy = (b: DecideBody): Promise<unknown> => sendJson("POST", "/v1/ship/rollback", b);
const runPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/undo`;
export const planUndo = (source: string, run: string): Promise<{ plan: UndoPlanOf }> => sendJson("POST", runPath(source, run), {});
export const applyUndo = (source: string, run: string): Promise<{ ok: true; say: string }> => sendJson("POST", runPath(source, run), { apply: true });
/** The plan of a move, read before anyone says yes (GET /v1/ship/plan). */
export const planDeploy = getShipPlan;
/** The yes: sends the digest of the plan that was read. A changed plan answers 409 plan_changed (HttpError.code), and the page reads the plan again. */
export const moveDeploy = (b: { repo: string; target: string; environment: string; digest: string; confirm?: string }): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/to", b);
/** A named approver's yes to one build in production (the same route a yes from chat takes). */
export const sayYes = (b: { repo: string; target: string; environment: string; commit: string; by: string; via: string }): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/yes", b);
