// Pure view logic for the work views: which bucket a run is in, its chip, its stage bar and the weekly spend table. No fetches, no React.
import { effectiveVerdict, type RunRow } from "../api";

export type View = "needs" | "running" | "delivered" | "all" | "causes" | "spend" | "setup";
export const VIEWS: Record<"needs" | "running" | "delivered" | "all", [string, string]> = {
  needs: ["Needs you", "Decisions waiting on you"],
  running: ["Running", "Work in progress"],
  delivered: ["Delivered", "Finished, stopped or handed back"],
  all: ["All work", "Every run Loki has recorded"],
};
export const TITLES: Record<View, string> = { needs: "Needs you", running: "Running", delivered: "Delivered", all: "All work", causes: "Why runs fail", spend: "Spend", setup: "Settings" };

export const STAGES = ["Preflight", "Contract", "Build", "Verify", "Deliver"] as const;
/** The one table that maps engine stage names onto the five shown stages. A name not listed folds into the stage before it. */
export const STAGE_MAP: Record<string, number> = {
  start: 0, boot: 0, intake: 0, already_done: 0, preflight: 0,
  plan: 1, planned: 1, spec_interrogation: 1, contract: 1,
  implement: 2, fix: 2, agent: 2,
  prove: 3, verify: 3, review: 3, test_suite: 3, code_review: 3, wall: 3,
  commit: 4, seal: 4, pr: 4, teardown: 4,
};
export function stageIndex(name: string | null | undefined, prev = 0): number {
  if (!name) return prev;
  const i = STAGE_MAP[name.toLowerCase()];
  return i === undefined ? prev : i;
}
/** The stage a run is in, or stopped at: the furthest mapped stage among those it recorded and its current one. */
export function stageNow(stages: { stage: string }[], current: string | null | undefined): number {
  let at = 0;
  for (const s of stages) at = Math.max(at, stageIndex(s.stage, at));
  return current ? Math.max(at, stageIndex(current, at)) : at;
}

export type Tone = "ok" | "warn" | "bad" | "run" | "idle";
export const isRunning = (r: Pick<RunRow, "status" | "verdict">): boolean => r.status === "running" || r.verdict === null;
/** #687: a finished issue run whose pull request is still a draft can be continued: `loki start <issue>` picks up the draft's open holds on its branch. */
export const canContinue = (r: Pick<RunRow, "status" | "verdict" | "pr_url" | "pr_draft" | "issue_ref">): boolean => !isRunning(r) && !!r.pr_url && r.pr_draft === true && !!(r.issue_ref ?? "").trim();
export const verdictOf = (r: RunRow): string | null => r.effective_verdict ?? effectiveVerdict(r);
const up = (r: RunRow): string => String(verdictOf(r) ?? "").toUpperCase();

export function tone(r: RunRow): Tone {
  if (isRunning(r)) return "run";
  const v = up(r);
  if (v === "VERIFIED") return "ok";
  if (/^(PARTIAL|SPEC_CONFLICT|UNVERIFIED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "warn";
  if (/^(FAILED|TAMPERED)/.test(v)) return "bad";
  return "idle";
}

export const chipText = (r: RunRow): string => (isRunning(r) ? (r.current_stage ?? "working") : String(verdictOf(r) ?? "")).toUpperCase().replace(/_/g, " ");

const NEEDS_VERDICT = /^(PARTIAL|FAILED|SPEC_CONFLICT|UNVERIFIED|TAMPERED)/;
export const runKey = (r: Pick<RunRow, "source_id" | "run_id">): string => `${r.source_id}/${r.run_id}`;

export type Bucket = "needs" | "running" | "delivered";
/** blocked: runs known to hold a question for the person; seen: runs the person dismissed from Needs you. */
export function bucket(r: RunRow, blocked: ReadonlySet<string>, seen: ReadonlySet<string>, pr: PrView | null = null): Bucket {
  const k = runKey(r);
  if (blocked.has(k)) return "needs";
  if (isRunning(r)) return "running";
  if (seen.has(k)) return "delivered";
  const v = up(r);
  if (NEEDS_VERDICT.test(v)) return "needs";
  // A VERIFIED run waits on its PR while the PR is open, unknown or being checked; a PR known merged or closed unmerged has nothing left to review.
  if (v === "VERIFIED" && r.pr_url) { const k = prKind(r, pr); return k === "merged" || k === "closed" ? "delivered" : "needs"; }
  return "delivered";
}

export const money = (r: Pick<RunRow, "cost_usd" | "partial_usd">): string =>
  typeof r.cost_usd === "number" ? `$${r.cost_usd.toFixed(2)}` : typeof r.partial_usd === "number" && r.partial_usd > 0 ? `$${r.partial_usd.toFixed(2)}+` : "unpriced";

/** A cause group's cost in words: the sum with how many runs had a measured price, or "not measured". Never $0 for an unpriced group. */
export function causeCost(g: { count: number; cost: { usd: number | null; priced: number } }): string {
  if (g.cost.usd === null) return "not measured";
  const left = g.count - g.cost.priced;
  return `$${g.cost.usd.toFixed(2)} over ${g.cost.priced} priced run${g.cost.priced === 1 ? "" : "s"}${left > 0 ? ` (${left} not measured)` : ""}`;
}
/** A cause whose subjects are check names (blame rules B07, B08, B11; loki-ts metrics/improve_causes.ts CHECK_RULES): those show by default. Any other
 *  subject is a stop code or a stage name, and shows only under Details. */
export const checkCause = (g: { rules: string[] }): boolean => g.rules.length > 0 && g.rules.every((r) => r === "B07" || r === "B08" || r === "B11");
/** How often, in words: "3 runs on 2 tasks". */
export const causeHowOften = (g: { count: number; tasks: number }): string => `${g.count} run${g.count === 1 ? "" : "s"} on ${g.tasks} task${g.tasks === 1 ? "" : "s"}`;

export const ago = (iso: string | null | undefined, now = Date.now()): string => {
  if (!iso) return "";
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
export const duration = (s: number | null | undefined): string => {
  if (typeof s !== "number" || !Number.isFinite(s)) return "";
  const m = Math.floor(s / 60), sec = Math.round(s % 60);
  return m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
};
export const runTitle = (r: Pick<RunRow, "title" | "issue_ref" | "run_id">): string => r.title || r.issue_ref || r.run_id;
export const repoName = (r: Pick<RunRow, "origin_repo" | "issue_ref">): string =>
  r.origin_repo ?? (r.issue_ref && /^[^/\s]+\/[^#\s]+#\d+$/.test(r.issue_ref) ? r.issue_ref.split("#")[0]! : "unknown");

export interface Week { label: string; start: number; runs: number; verified: number; partial: number; failed: number; usd: number; unpriced: number }
/** Runs grouped by local calendar week (Monday start), newest first. usd sums fully priced runs only; unpriced runs are counted apart, never as $0. */
export function weekly(rows: RunRow[], now = Date.now()): Week[] {
  const start = (t: number): number => { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); };
  const cur = start(now), by = new Map<number, Week>();
  for (const r of rows) {
    const t = r.started_at ? Date.parse(r.started_at) : NaN;
    if (!Number.isFinite(t)) continue;
    const s = start(t);
    let w = by.get(s);
    if (!w) {
      const n = Math.round((cur - s) / (7 * 86400000));
      w = { label: n <= 0 ? "This week" : n === 1 ? "Last week" : `${n} weeks ago`, start: s, runs: 0, verified: 0, partial: 0, failed: 0, usd: 0, unpriced: 0 };
      by.set(s, w);
    }
    w.runs++;
    if (!isRunning(r)) {
      const v = up(r);
      if (v === "VERIFIED") w.verified++; else if (v.startsWith("PARTIAL")) w.partial++; else if (/^(FAILED|TAMPERED)/.test(v)) w.failed++;
    }
    if (typeof r.cost_usd === "number") w.usd += r.cost_usd; else w.unpriced++;
  }
  return [...by.values()].sort((a, b) => b.start - a.start);
}

/** What is known of a run's pull request. "none": the run has no PR link (not counted in any rate). "checking": GitHub is being asked. "unknown": the lookup gave no answer (never read as not merged). */
export type PrKind = "merged" | "open" | "closed" | "none" | "checking" | "unknown";
export interface PrView { states: Record<string, { state: "merged" | "open" | "closed" }>; checking: boolean }
export function prKind(r: Pick<RunRow, "pr_url">, pr: PrView | null): PrKind {
  if (!r.pr_url) return "none";
  const s = pr?.states[r.pr_url];
  if (s) return s.state;
  return pr === null || pr.checking ? "checking" : "unknown";
}
export interface MergeWeek { merged: number; open: number; closed: number; none: number; unknown: number; checking: number; rate: number | null }
/** Per week (keyed by the week start `weekly` uses) the finished runs by pull request state. Running runs are not delivered yet and are left out.
 *  rate = merged / (merged + open + closed): runs with no PR, unknown or still checking are not in it, and it is null when no PR state is known. */
export function mergeWeekly(rows: RunRow[], pr: PrView | null): Map<number, MergeWeek> {
  const by = new Map<number, MergeWeek>();
  for (const r of rows) {
    const t = r.started_at ? Date.parse(r.started_at) : NaN;
    if (!Number.isFinite(t) || isRunning(r)) continue;
    const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const w = by.get(d.getTime()) ?? { merged: 0, open: 0, closed: 0, none: 0, unknown: 0, checking: 0, rate: null };
    w[prKind(r, pr)]++;
    by.set(d.getTime(), w);
  }
  for (const w of by.values()) { const n = w.merged + w.open + w.closed; w.rate = n > 0 ? w.merged / n : null; }
  return by;
}

/** #743: the Settings page's sentences for the dashboard service, in one place so they are tested without a browser. */
export type ServicePhase = "idle" | "restarting" | "back" | "timeout" | "unsupervised" | "stopping" | "stopped" | "error";
export const SERVICE_HINT = "Runs keep going; only this page's service restarts.";
export const SERVICE_DOWN = "The dashboard service is not answering. After a crash it restarts by itself and this page reconnects; if it was stopped, or this stays, run `loki dashboard` in a terminal.";
export function serviceText(p: ServicePhase, o: { version?: string; since?: string | null; error?: string } = {}): string {
  switch (p) {
    case "idle": return "";
    case "restarting": return "Restarting...";
    case "back": return `Restarted. Running ${o.version ?? "the dashboard"}${o.since ? ` since ${new Date(o.since).toLocaleTimeString()}` : ""}.`;
    case "timeout": return "It did not come back at this address within 30 seconds. Run `loki dashboard` in a terminal.";
    case "unsupervised": return "This dashboard was not started by loki, so it cannot restart itself. Run `loki dashboard` in a terminal.";
    case "stopping": return "Stopping...";
    case "stopped": return "Stopped. It stays down until the next `loki start` or `loki dashboard`.";
    case "error": return o.error ?? "The service did not take the request.";
  }
}
/** "Restarted N times in the last 10 minutes, last at T (exit 1)", or "" when it has not restarted in that time. */
export function restartsLine(rs: { at: string; exit: number | null; signal: string | null; requested?: boolean }[], now = Date.now()): string {
  const recent = rs.filter((r) => now - Date.parse(r.at) < 600_000);
  if (recent.length === 0) return "";
  const l = recent[recent.length - 1]!, how = l.requested ? "requested" : l.signal ? `signal ${l.signal}` : `exit ${l.exit}`;
  return `Restarted ${recent.length} time${recent.length === 1 ? "" : "s"} in the last 10 minutes, last at ${new Date(l.at).toLocaleTimeString()} (${how}).`;
}

// ---- Run page sections and grouping (the run page shows the big picture first; each section has its own address) ----
export type RunSection = "overview" | "promised" | "open" | "change" | "cost";
export const SECTIONS: [RunSection, string][] = [["overview", "Overview"], ["promised", "Promised"], ["open", "Open items"], ["change", "Change"], ["cost", "Cost and time"]];
export const isSection = (s: string | undefined): s is RunSection => SECTIONS.some(([k]) => k === s);

export interface HoldItem { kind: string; plain: string; holds: "yes" | "no" | "unknown"; raw: string }
export interface HoldGroup { key: string; title: string; note: string; holds: "yes" | "no" | "unknown"; items: { text: string; h: HoldItem }[] }
/** Kinds the product words itself: a line that starts with one of these prefixes belongs to that group and is shown without the prefix. */
const HOLD_PREFIX: [RegExp, string, string, string][] = [
  [/^pre red:\s*/i, "pre-red", "Tests that were already failing before this change", "Not caused by this run. Listed so nothing is hidden."],
  [/^outside stated scope:\s*/i, "outside-scope", "Files changed outside the stated scope", "Worth a look. They do not lower the label."],
];
const HOLD_RANK = { yes: 0, unknown: 1, no: 2 } as const;
const sentence = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** The not-proven lines of a run as groups: what holds the label first, then what Loki could not class, then what is only for information. Order inside a group is the run's own. */
export function groupHolds(list: readonly HoldItem[]): HoldGroup[] {
  const groups = new Map<string, HoldGroup>();
  for (const h of list) {
    const hit = HOLD_PREFIX.find(([re]) => re.test(h.plain));
    const key = `${h.holds}|${hit ? hit[1] : h.kind || "other"}`;
    let g = groups.get(key);
    if (!g) {
      const title = hit ? hit[2] : h.holds === "yes" ? sentence(h.kind || "Other") : h.kind === "disclosure" ? "Other things Loki is telling you" : sentence(h.kind || "Other");
      const note = hit ? hit[3] : h.holds === "yes" ? "This is why the label is not VERIFIED." : h.holds === "unknown" ? "Loki could not tell whether this lowers the label." : "For your information. It does not lower the label.";
      g = { key, title, note, holds: h.holds, items: [] };
      groups.set(key, g);
    }
    g.items.push({ text: hit ? h.plain.replace(hit[0], "") : h.plain, h });
  }
  return [...groups.values()].sort((a, b) => HOLD_RANK[a.holds] - HOLD_RANK[b.holds]);
}
export const holdCounts = (list: readonly HoldItem[]): { holding: number; unknown: number; info: number } => ({
  holding: list.filter((h) => h.holds === "yes").length, unknown: list.filter((h) => h.holds === "unknown").length, info: list.filter((h) => h.holds === "no").length,
});
/** "17 of 17 promises proven": promises are the acceptance lines only, never the information lines. */
export const promisedText = (proven: number, total: number): string => (total === 0 ? "No promise list" : `${proven} of ${total} promise${total === 1 ? "" : "s"} proven`);

// ---- Work list: one row per piece of work, with its earlier attempts folded under it ----
export interface WorkGroup { key: string; latest: RunRow; earlier: RunRow[] }
const workKey = (r: RunRow): string => `${repoName(r)}|${r.issue_ref ?? (r.title ? `t:${r.title}` : `r:${r.run_id}`)}`;
/** Rows arrive newest first; the first row of a key is the latest attempt and the rest fold under it. A row with no issue and no title stands alone. */
export function groupRuns(rows: readonly RunRow[]): WorkGroup[] {
  const by = new Map<string, WorkGroup>();
  for (const r of rows) {
    const k = workKey(r), g = by.get(k);
    if (g) g.earlier.push(r); else by.set(k, { key: k, latest: r, earlier: [] });
  }
  return [...by.values()];
}
export type ListFilter = "all" | "attention" | "verified" | "running";
export const LIST_FILTERS: [ListFilter, string][] = [["all", "All"], ["attention", "Not verified"], ["verified", "Verified"], ["running", "Running"]];
export function matchesFilter(r: RunRow, f: ListFilter, q: string): boolean {
  const t = tone(r);
  if (f === "attention" && !(t === "warn" || t === "bad")) return false;
  if (f === "verified" && t !== "ok") return false;
  if (f === "running" && t !== "run") return false;
  const s = q.trim().toLowerCase();
  return !s || `${runTitle(r)} ${repoName(r)} ${r.issue_ref ?? ""} ${r.run_id}`.toLowerCase().includes(s);
}
