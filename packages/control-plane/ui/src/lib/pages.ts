// Pure helpers for the Hub pages (Repo, Runners, Spend, Get started, What is real today): label colours, totals from GET /v1/work, the first-run
// step states and the release's live, preview and not built list. New file: model.ts owns one run's words; these read the Hub contract's shapes.
// Only hubGet fetches; everything else is pure, so each page's numbers can be checked from fixed inputs.
import { authToken, failIfNotOk, type WorkItem } from "../api";

/** GET a route api.ts has no function for (doctor, fleet summary), with the same token header and the same error sentences api.ts uses. */
export async function hubGet<T>(path: string): Promise<T> {
  const t = authToken();
  const res = await fetch(`${(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}${path}`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  await failIfNotOk(res);
  return (await res.json()) as T;
}
export interface DoctorCheck { name: string; status: "pass" | "warn" | "fail"; detail: string }

/** The chip class for a display label (VERIFIED, READY FOR REVIEW, PARTIAL, FAILED, TAMPERED, RUNNING, ...). Colour only: nothing gates on it. */
export function labelClass(label: string | null | undefined): string {
  const v = String(label ?? "").toUpperCase().replace(/_/g, " ").trim();
  if (v === "RUNNING") return "chip run";
  if (v === "VERIFIED" || v.startsWith("ALREADY")) return "chip ok";
  if (v.startsWith("READY FOR REVIEW")) return "chip c-rev";
  if (/^(PARTIAL|SPEC CONFLICT|UNVERIFIED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "chip warn";
  if (/^(FAILED|TAMPERED)/.test(v)) return "chip bad";
  return "chip idle";
}
/** The words on a chip: the label as the server sent it, upper case, underscores as spaces. */
export const labelText = (label: string | null | undefined): string => String(label ?? "no label").toUpperCase().replace(/_/g, " ");

export const usd = (n: number): string => `$${n.toFixed(2)}`;
const isVerified = (w: Pick<WorkItem, "label">): boolean => String(w.label).toUpperCase().replace(/_/g, " ").trim() === "VERIFIED";
const isReview = (w: Pick<WorkItem, "label">): boolean => String(w.label).toUpperCase().startsWith("READY FOR REVIEW");

export interface WorkTotals {
  pieces: number; runs: number; verified: number; review: number; needs: number; running: number;
  /** Sum of the priced pieces; null when no piece has a price. */
  spend: number | null; unpriced: number;
  /** Spend divided by verified pieces; null unless at least one piece is verified and some spend is priced. */
  perVerified: number | null;
}
/** Totals for a set of pieces of work. A piece with no price is counted apart, never as $0. */
export function workTotals(work: readonly Pick<WorkItem, "label" | "bucket" | "attempts" | "cost_usd_total">[]): WorkTotals {
  let runs = 0, verified = 0, review = 0, needs = 0, running = 0, spend = 0, priced = 0, unpriced = 0;
  for (const w of work) {
    runs += Number.isFinite(w.attempts) ? w.attempts : 0;
    if (isVerified(w)) verified++;
    if (isReview(w)) review++;
    if (w.bucket === "needs" && !isReview(w)) needs++;
    if (w.bucket === "running") running++;
    if (typeof w.cost_usd_total === "number" && Number.isFinite(w.cost_usd_total)) { spend += w.cost_usd_total; priced++; } else unpriced++;
  }
  const s = priced > 0 ? spend : null;
  return { pieces: work.length, runs, verified, review, needs, running, spend: s, unpriced, perVerified: verified > 0 && s !== null ? s / verified : null };
}
/** The caption under Pieces of work: only the counts that are not zero. */
export function piecesCaption(t: WorkTotals): string {
  const parts = [`${t.verified} verified`, t.review ? `${t.review} ready for review` : "", t.needs ? `${t.needs} need work` : "", t.running ? `${t.running} running` : ""].filter(Boolean);
  return parts.join(", ");
}
/** The caption under Spent: cost per verified change only when something is verified, and the unpriced pieces named. */
export function spentCaption(t: WorkTotals): string {
  const head = t.perVerified !== null ? `${usd(t.perVerified)} per verified change` : t.verified === 0 ? "nothing verified yet" : "no priced spend";
  return t.unpriced ? `${head}; ${t.unpriced} piece${t.unpriced === 1 ? "" : "s"} not priced` : head;
}
/** A piece of work's money: its priced total, or "unpriced". */
export const workMoney = (w: Pick<WorkItem, "cost_usd_total">): string => (typeof w.cost_usd_total === "number" ? usd(w.cost_usd_total) : "unpriced");
/** The latest attempt's money. */
export const latestMoney = (w: Pick<WorkItem, "latest">): string => (typeof w.latest?.cost_usd === "number" ? usd(w.latest.cost_usd) : "unpriced");

/** The first-run steps' state from what the server knows. null: the server could not say (the step shows no tick and no claim). */
export interface StepFacts { doctor: { fail: number; warn: number; pass: number } | null; reporters: number | null; runs: number | null; finished: number | null }
export interface StepState { machine: boolean | null; connected: boolean | null; handedIn: boolean | null; decided: boolean | null }
export function stepStates(f: StepFacts): StepState {
  return {
    machine: f.doctor ? f.doctor.fail === 0 : null,
    connected: f.reporters !== null ? f.reporters > 0 : f.runs !== null ? f.runs > 0 : null,
    handedIn: f.runs !== null ? f.runs > 0 : null,
    decided: f.finished !== null ? f.finished > 0 : null,
  };
}

/** What each label means, in the order a person meets them. */
export const GLOSSARY: [string, string][] = [
  ["VERIFIED", "Every promise is proven and nothing is open. The only label that says ready to merge."],
  ["READY FOR REVIEW", "The work is done and proven. A short list of things needs a person, such as an edited test."],
  ["PARTIAL", "Work is unfinished or unproven. The reason says what, for example how many acceptance lines are not met."],
  ["FAILED", "The change broke something, or Loki could not produce one."],
  ["SPEC_CONFLICT", "Loki stopped on a question about the request. Answer it to let the run go on."],
  ["ALREADY_SATISFIED", "What was asked is already true on the target branch, so nothing was built."],
  ["TAMPERED", "The run's files no longer match its signed receipt. Nothing it says can be trusted."],
];

export type RealState = "live" | "prev" | "none";
/** The release as it is: [part, state, what is behind it]. Preview switch names are the ones the code reads (queue.ts queueOn, tenancy.ts
 *  tenancyOn, serve.ts LOKI_CP_ACCURACY, ask.ts askEnabled, outbox.ts outboxOn). */
export const REAL: [string, RealState, string][] = [
  ["Runs, labels, acceptance lines, proof, cost and signed receipts", "live", "GET /v1/runs, /v1/runs/:source/:run"],
  ["Live progress of a run", "live", "GET /v1/runs/:source/:run/events, /v1/runs/:source/:run/stream"],
  ["Stop, retry and answer a question from a run's page", "live", "POST /v1/runs/:source/:run/stop, /retry, /answer"],
  ["Start new work", "live", "POST /v1/start"],
  ["See the contract before spending, then start with it", "live", "POST /v1/contract, /v1/contract/:id/start (loki start --dry-run --json; loopback bind)"],
  ["One row per piece of work, earlier attempts folded in", "live", "GET /v1/work"],
  ["Loki commands recorded as runs kept out of the work list", "live", "GET /v1/work (hidden)"],
  ["What holds a label, with each named file's change", "live", "GET /v1/runs/:source/:run/checks"],
  ["Whether a run's branch merges into its target", "live", "merge in GET /v1/runs/:source/:run"],
  ["Runner registry: kind, version and version behind, running and capacity, last heard, live, quiet or gone", "live", "GET /v1/runners, POST /v1/runners/report, DELETE /v1/runners/:id"],
  ["Decide each item that holds READY FOR REVIEW, then mark the pull request ready", "live", "GET and POST /v1/runs/:source/:run/decisions, POST /v1/runs/:source/:run/ready (ready: loopback bind)"],
  ["Tell a running run something, or stop it after its current step", "live", "POST /v1/runs/:source/:run/steer, /stop-after-step (loopback bind)"],
  ["Spend, cost per verified change and cost per repository", "live", "GET /v1/stats, /v1/stats/outcomes, /v1/cost/repos"],
  ["Why runs fail", "live", "GET /v1/improve/causes"],
  ["Checking this machine", "live", "GET /v1/doctor (loki doctor --json)"],
  ["A CLI reporting to a remote Hub", "live", "LOKI_CONTROL_URL, LOKI_CONTROL_TOKEN; loki control backfill"],
  ["Changes and the leader overview", "live", "GET /v1/changes, /v1/changes/:id, /v1/stats"],
  ["Work queue that workers lease from, and campaigns", "prev", "LOKI_QUEUE=control on the Hub"],
  ["Organisations, roles, scoped tokens and the audit list", "prev", "LOKI_TENANCY=1 on the Hub"],
  ["Did merged changes last", "prev", "LOKI_CP_ACCURACY=1 on the Hub"],
  ["Ask Loki about the record", "prev", "LOKI_CP_ASK=1 on the Hub"],
  ["Tracker and pull request updates survive an outage", "prev", "LOKI_OUTBOX=1 on the runner"],
  ["A container image of the Hub", "prev", "deploy/hub/Dockerfile and deploy/hub/compose.yaml; built from this repository, not published"],
  ["Helm chart for the Hub", "prev", "deploy/helm/control-plane; not exercised on a real cluster"],
  ["Editing a contract's acceptance lines in the Hub", "none", "not built; the engine reads them from the issue or task, so edit the issue and preview again"],
  ["A note carried by Send back", "none", "not built; the retry route starts the same issue or task and reads no note"],
  ["Repository rules edited from the Hub", "none", "not built"],
  ["Single sign-on", "none", "not built"],
  ["A database other than the local file", "none", "not built"],
];
export const REAL_WORD: Record<RealState, string> = { live: "live", prev: "preview", none: "not built" };
