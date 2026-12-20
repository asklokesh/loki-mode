// Pure view logic for the work views: which bucket a run is in, its chip, its stage bar and the weekly spend table. No fetches, no React.
import { effectiveVerdict, type ChangeDetail, type ChangeFact, type ChangeRow, type RunRow, type WorkCaps, type WorkCounts, type WorkItem } from "../api";

export type View = "needs" | "running" | "delivered" | "all" | "causes" | "spend" | "setup" | "overview" | "changes" | "org";
export const VIEWS: Record<"needs" | "running" | "delivered" | "all", [string, string]> = {
  needs: ["Needs you", "Decisions waiting on you"],
  running: ["Running", "Work in progress"],
  delivered: ["Delivered", "Finished, stopped or handed back"],
  all: ["All work", "Every run Loki has recorded"],
};
export const TITLES: Record<View, string> = { needs: "Needs you", running: "Running", delivered: "Delivered", all: "All work", causes: "Why runs fail", spend: "Spend", setup: "Settings", overview: "Overview", changes: "Changes", org: "Organisation" };

export const STAGES = ["Preflight", "Contract", "Build", "Verify", "Deliver"] as const;
/** The one table that maps engine stage names onto the five shown stages. A name not listed folds into the stage before it. */
export const STAGE_MAP: Record<string, number> = {
  start: 0, boot: 0, intake: 0, already_done: 0, preflight: 0,
  plan: 1, planned: 1, spec_interrogation: 1, contract: 1, wall: 1, // wall writes the tests first, beside plan and before implement (engine10 FLOW)
  implement: 2, fix: 2, agent: 2,
  prove: 3, verify: 3, review: 3, test_suite: 3, code_review: 3,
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

/** #760 F2: the label a person reads: the server's display label when the verdict is PARTIAL (READY FOR REVIEW or PARTIAL), else the verdict. Buckets,
 *  filters and every count keep reading verdictOf, so a READY FOR REVIEW run stays in Needs you and under the "Not verified" filter. */
export const labelOf = (r: RunRow): string | null => { const v = verdictOf(r); return String(v ?? "").toUpperCase() === "PARTIAL" && r.display_label ? r.display_label : v; };
export const chipText = (r: RunRow): string => (isRunning(r) ? (r.current_stage ?? "working") : String(labelOf(r) ?? "")).toUpperCase().replace(/_/g, " ");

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

const semver = (v: string): number[] | null => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim()); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
/** E3: "11.220.0 is available; this Hub runs 11.212.1" when the server reports a newer published release than the one it runs, else null
 *  (unknown, the same, older, a prerelease or the check off). */
export function releaseLine(s: { version: string; latest_version?: string | null } | null | undefined): string | null {
  const l = s?.latest_version ? semver(s.latest_version) : null, c = s ? semver(s.version) : null;
  if (!l || !c) return null;
  const newer = l[0]! !== c[0]! ? l[0]! > c[0]! : l[1]! !== c[1]! ? l[1]! > c[1]! : l[2]! > c[2]!;
  return newer ? `${s!.latest_version} is available; this Hub runs ${s!.version}` : null;
}
type CostFacts = Pick<RunRow, "cost_usd" | "partial_usd" | "measured_sessions" | "total_sessions" | "input_tokens" | "output_tokens" | "token_sessions" | "status">;
const tokenCount = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} million` : n >= 1000 ? `${Math.round(n / 1000).toLocaleString("en-US")} thousand` : String(n));
/** E2: the usage a run recorded, in words ("12 thousand tokens in and 40 thousand out"); null when no session recorded tokens. Measured, never priced. */
export function usageWords(r: Pick<RunRow, "input_tokens" | "output_tokens" | "token_sessions">): string | null {
  const i = typeof r.input_tokens === "number" ? r.input_tokens : 0, o = typeof r.output_tokens === "number" ? r.output_tokens : 0;
  return r.token_sessions === 0 || i + o <= 0 ? null : `${tokenCount(i)} tokens in and ${tokenCount(o)} out`;
}
/** E2: why a run shows no full dollar figure, in plain words, with the usage it did record. Null when the run is priced. Never a guessed price:
 *  a session on a subscription, or on a provider that reports no price, records no dollars, and Loki shows none rather than an estimate. */
export function unpricedWhy(r: CostFacts): string | null {
  if (typeof r.cost_usd === "number") return null;
  const use = usageWords(r), used = use ? ` It used ${use}.` : "";
  if (r.total_sessions === 0) return r.status === "running" ? "No model session has finished yet, so nothing is measured so far." : `No model session recorded a cost for this run.${used}`;
  const why = "a run on a subscription has no dollar price, and some providers report none";
  if (r.measured_sessions > 0) return `${r.measured_sessions} of ${r.total_sessions} sessions reported a dollar price, so ${money(r)} is the least this run cost. The others reported none: ${why}.${used}`;
  return `No session reported a dollar price: ${why}. Loki shows no figure rather than a guess.${used}`;
}
/** E2: a run's spend as a short phrase for a header ("$1.20 spent", "12 thousand tokens in and 40 thousand out, no dollar price"), never "unpriced spent". */
export function spentPhrase(r: CostFacts): string {
  if (typeof r.cost_usd === "number" || (typeof r.partial_usd === "number" && r.partial_usd > 0)) return `${money(r)} spent`;
  const use = usageWords(r);
  return use ? `${use}, no dollar price` : r.status === "running" && r.total_sessions === 0 ? "nothing measured yet" : "no dollar price";
}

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
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
};
export const runTitle = (r: Pick<RunRow, "title" | "issue_ref" | "run_id">): string => r.title || r.issue_ref || r.run_id;
/** The repository a run or a piece of work names, else the folder it was made in (folder, from lib/data.ts), else "unknown". */
export const repoName = (r: Pick<RunRow, "origin_repo" | "issue_ref" | "folder">): string =>
  r.origin_repo ?? (r.issue_ref && /^[^/\s]+\/[^#\s]+#\d+$/.test(r.issue_ref) ? r.issue_ref.split("#")[0]! : r.folder ?? "unknown");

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

/** #743: the sentences about the service behind this Hub, in one place so they are tested without a browser. Words between backticks are a command
 *  (Shell.tsx Say draws them as one). */
export type ServicePhase = "idle" | "restarting" | "back" | "timeout" | "unsupervised" | "stopping" | "stopped" | "error";
export const SERVICE_HINT = "Runs keep going; only this Hub restarts.";
export const SERVICE_DOWN = "This Hub is not answering. After a crash it restarts by itself and this page reconnects; if it was stopped, or this stays, run `loki dashboard` in a terminal.";
export function serviceText(p: ServicePhase, o: { version?: string; since?: string | null; error?: string } = {}): string {
  switch (p) {
    case "idle": return "";
    case "restarting": return "Restarting...";
    case "back": return `Restarted. Running ${o.version ?? "this Hub"}${o.since ? ` since ${new Date(o.since).toLocaleTimeString()}` : ""}.`;
    case "timeout": return "It did not come back at this address within 30 seconds. Run `loki dashboard` in a terminal.";
    case "unsupervised": return "This Hub was not started by the loki command, so it cannot restart itself. Run `loki dashboard` in a terminal.";
    case "stopping": return "Stopping...";
    case "stopped": return "Stopped. It stays down until the next `loki start` or `loki dashboard`.";
    case "error": return o.error ?? "This Hub did not take the request.";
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
// ---- Hub: what holds a run's label, grouped by kind. The one reading the work list row, the Overview headline, the To check badge and tab use. ----
/** The receipt line seal writes when the pull request was not opened. A delivery fact, never a thing to check: it is never an item. */
export const PR_NOT_OPENED = /^PR not opened:\s*/;
/** A reviewer finding the fix round left open, as the receipt words it. */
export const REVIEW_FINDING = /^reviewer finding still open after the fix:\s*/i;
export type HoldKindKey = "finding" | "notrun" | "other";
export interface HoldKindGroup<T> { key: string; kind: HoldKindKey; title: string; items: T[] }
/** The words for a kind with n items: "2 reviewer findings are still open", "1 check did not run". */
function kindWords(kind: HoldKindKey, n: number, first: { kind: string; plain?: string; raw?: string }): string {
  if (kind === "finding") return n === 1 ? "1 reviewer finding is still open" : `${n} reviewer findings are still open`;
  if (kind === "notrun") return n === 1 ? "1 check did not run" : `${n} checks did not run`;
  const what = String(first.plain ?? first.raw ?? first.kind ?? "something else").replace(/[.\s]+$/, "").slice(0, 160);
  return n === 1 ? what.charAt(0).toLowerCase() + what.slice(1) : `${what.charAt(0).toLowerCase() + what.slice(1)} (${n})`;
}
/** The kind an item belongs to: a reviewer finding, a check that did not run, or its own kind. */
export function holdKindOf(h: { kind: string; raw?: string; plain?: string }): { key: string; kind: HoldKindKey } {
  const raw = h.raw ?? h.plain ?? "";
  if (REVIEW_FINDING.test(raw) || h.kind === "review block or UNMET" || h.kind === "review open") return { key: "finding", kind: "finding" };
  if (h.kind === "check not run") return { key: "notrun", kind: "notrun" };
  // "other" and "disclosure" name no kind (a line no rule knows): each such line is its own thing, never folded with another under one title.
  return { key: h.kind && h.kind !== "other" && h.kind !== "disclosure" ? `kind:${h.kind}` : `line:${raw}`, kind: "other" };
}
/** The items that hold the label, grouped by kind: reviewer findings first, then checks that did not run, then every other kind in the run's own
 *  order. "PR not opened" is never an item (it is shown as delivery). The count is the items (holdingCount), the groups are only the display. */
export function groupHolding<T extends { kind: string; raw?: string; plain?: string }>(items: readonly T[]): HoldKindGroup<T>[] {
  const groups = new Map<string, HoldKindGroup<T>>();
  for (const it of items) {
    if (PR_NOT_OPENED.test(it.raw ?? it.plain ?? "")) continue;
    const k = holdKindOf(it);
    let g = groups.get(k.key);
    if (!g) groups.set(k.key, (g = { key: k.key, kind: k.kind, title: "", items: [] }));
    g.items.push(it);
  }
  const rank = (g: HoldKindGroup<T>): number => (g.kind === "finding" ? 0 : g.kind === "notrun" ? 1 : 2);
  const out = [...groups.values()].sort((a, b) => rank(a) - rank(b));
  for (const g of out) { const w = kindWords(g.kind, g.items.length, g.items[0]!); g.title = w.charAt(0).toUpperCase() + w.slice(1); }
  return out;
}
/** The one count the Hub shows for a run: the holding items (the server's holdingItems), never the kinds they are grouped under. */
export const holdingCount = (groups: readonly HoldKindGroup<unknown>[]): number => groups.reduce((n, g) => n + g.items.length, 0);
/** One sentence that counts the items and names every kind: "3 things keep it from verified: 2 reviewer findings are still open, and 1 check did not run." */
export function holdingLine(groups: readonly HoldKindGroup<{ kind: string; raw?: string; plain?: string }>[]): string {
  if (groups.length === 0) return "";
  const n = holdingCount(groups);
  const parts = groups.map((g) => kindWords(g.kind, g.items.length, g.items[0]!));
  const list = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  return n === 1 ? `One thing keeps it from verified: ${list}.` : `${n} things keep it from verified: ${list}.`;
}
/** The work list row's sentence: the latest attempt's holding items named by kind (the same reading as its run page), else the server's reason. */
export const workReason = (i: Pick<WorkItem, "reason" | "holds">): string | null => { const g = groupHolding(i.holds ?? []); return g.length ? holdingLine(g) : i.reason; };
/** A reviewer finding as a person reads it: its tag (DEFECT, UNMET, ...) apart, the text without the engine's prefix, a short form cut at a word, and
 *  whether the run's own record of it was cut short (it does not end a sentence), so the page can say there is no more to read. */
export function findingOf(raw: string): { tag: string | null; text: string; short: string; more: boolean; cut: boolean } {
  const body = raw.replace(REVIEW_FINDING, "").trim();
  const m = /^([A-Z][A-Z ]{1,20}):\s*/.exec(body);
  const tag = m ? m[1]!.trim() : null, text = m ? body.slice(m[0].length).trim() : body;
  const first = /^(.{20,220}?[.!?])(\s|$)/.exec(text)?.[1] ?? null;
  let short = first ?? text;
  if (short.length > 220) { const at = short.lastIndexOf(" ", 200); short = `${short.slice(0, at > 80 ? at : 200).replace(/[,;:\s]+$/, "")}...`; }
  return { tag, text, short, more: short !== text, cut: !/[.!?)"'`\]]$/.test(text) };
}
/** Why a check did not run, in plain words, from what the run recorded (test.result reason). Unknown wording is shown as recorded. */
export function notRunWhy(why: string | null | undefined): string | null {
  const w = (why ?? "").trim();
  if (!w) return null;
  if (/ran 0 tests|no tests executed/i.test(w)) return "The file ran, but no test in it ran: it has no tests, or every test in it was skipped.";
  if (/timed? ?out|time limit/i.test(w)) return `It was stopped before it finished (${w}).`;
  return `Loki recorded: ${w}`;
}
/** The generic reading of a failed push: the run's own line says no more, so the page shows that line open beside it. */
export const PUSH_FAILED = "Loki could not push the branch to GitHub: the push was refused or failed.";
/** Why the pull request was not opened, in plain words, from the receipt's own line (the words themselves are shown beside it). */
export function notOpenedPlain(line: string | null | undefined): string {
  const w = (line ?? "").toLowerCase();
  if (!w) return "The run did not say why.";
  if (w.includes("secret")) return "The branch was not pushed because something in it looks like a secret.";
  if (w.includes("push refused or failed") || w.includes("push failed") || w.includes("rejected")) return PUSH_FAILED;
  if (w.includes("gh ") || w.includes("auth")) return "Loki could not reach GitHub with this machine's login.";
  return "Loki could not open it.";
}
/** The single most useful next action for a finished run, in this order: open the pull request when none exists, have Loki fix the open reviewer
 *  findings, check the items, mark the pull request ready. Null when none applies. */
export type NextAction = "publish" | "fix" | "check" | "ready" | null;
export function nextAction(o: { canPublish: boolean; canFix: boolean; findings: number; holding: number; canReady: boolean }): NextAction {
  if (o.canPublish) return "publish";
  if (o.canFix && o.findings > 0) return "fix";
  if (o.holding > 0 && !o.canReady) return "check";
  if (o.canReady) return "ready";
  return null;
}
/** Whether a finished run has something to publish: a sealed result Loki stands behind (verified, ready for review, or partial) with a change.
 *  files: the changed files counted, or 1 when the change was not measured (an unmeasured change is not called empty). */
export const publishable = (label: string | null | undefined, files: number): boolean => files > 0 && ["VERIFIED", "READY FOR REVIEW", "PARTIAL"].includes(String(label ?? "").toUpperCase().replace(/_/g, " "));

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

// ---- Changes (lane E2): a Change folds the runs and change events of one request. Pure, so each rule is tested without a browser. ----
/** The label a Change shows. A tampered Change reads TAMPERED whatever its last run's verdict: the server's verdict is the last finished run's, its
 *  tampered flag covers every run. Null while no run has finished. */
export const changeVerdict = (c: Pick<ChangeRow, "verdict" | "tampered">): string | null => (c.tampered ? "TAMPERED" : c.verdict);
/** The colour of a Change's label: its verdict alone (TAMPERED first). A deploy's outcome is said in the status words, never by colouring the label:
 *  the server writes deploy_<status> for any status but "succeeded", and "started" is not a failure. */
export function changeTone(c: Pick<ChangeRow, "verdict" | "tampered" | "status">): Tone {
  const v = String(changeVerdict(c) ?? "").toUpperCase();
  if (!v) return c.status === "running" ? "run" : "idle";
  if (/^(FAILED|TAMPERED)/.test(v)) return "bad";
  if (v === "VERIFIED") return "ok";
  if (/^(PARTIAL|SPEC_CONFLICT|UNVERIFIED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "warn";
  return "idle";
}
export const changeChip = (c: Pick<ChangeRow, "verdict" | "tampered" | "status">): string => String(changeVerdict(c) ?? (c.status === "running" ? "running" : "no label")).toUpperCase().replace(/_/g, " ");
/** A Change's cost: the server's sum when every run was priced, else "unknown" (never $0, never a sum the server did not give). */
export const changeCost = (c: Pick<ChangeRow, "cost_usd">): string => (typeof c.cost_usd === "number" ? `$${c.cost_usd.toFixed(2)}` : "unknown");
const STATUS_WORDS: Record<string, string> = { running: "Running", pr_opened: "Pull request opened", completed: "Finished, no pull request", recorded: "Recorded, no run yet", deployed: "Deployed" };
/** The status in words. pr_opened means a pull request was opened and no signed deploy is recorded (the pull request may since be merged or
 *  closed); deploy_<x> is the last signed deploy's status when it is not "succeeded". An unknown status is shown as the server sent it. */
export const changeStatusText = (s: string): string => STATUS_WORDS[s] ?? (s.startsWith("deploy_") ? `Deploy ${s.slice(7).replace(/_/g, " ")}` : s.replace(/_/g, " "));
export const CHANGE_STATUSES: [string, string][] = [["", "All"], ["running", "Running"], ["pr_opened", "Pull request opened"], ["deployed", "Deployed"], ["completed", "No pull request"]];
export const changeTitle = (c: Pick<ChangeRow, "request_ref" | "change_id">): string => c.request_ref || c.change_id;
/** Client search over the changes already on the page (the route has no text filter). */
export const changeMatches = (c: ChangeRow, q: string): boolean => { const s = q.trim().toLowerCase(); return !s || `${c.request_ref ?? ""} ${c.repo ?? ""} ${c.change_id} ${c.status}`.toLowerCase().includes(s); };

export type ChangeSection = "overview" | "runs" | "record";
export const CHANGE_SECTIONS: [ChangeSection, string][] = [["overview", "Overview"], ["runs", "Runs"], ["record", "Decisions and deploys"]];
export const isChangeSection = (s: string | undefined): s is ChangeSection => CHANGE_SECTIONS.some(([k]) => k === s);

export type FactKind = "decision" | "approval" | "deploy" | "link";
export interface KindFact { kind: FactKind; f: ChangeFact }
/** Splits a Change's events into the signed record and everything else. An entry is signed only when the server counted it and it is in a signed
 *  run log (in_signed_log === true) or was verified signed outside a run log (signed === true, a deploy record). A missing or false field (an older
 *  server, a running or unsigned run, a change stream) is unsigned. Nothing unsigned may be shown or counted as a decision, approval or deploy. */
export function splitFacts(d: Pick<ChangeDetail, "policy_decisions" | "approvals" | "deploys" | "links">): { signed: KindFact[]; unsigned: KindFact[] } {
  const all: KindFact[] = [
    ...(d.policy_decisions ?? []).map((f) => ({ kind: "decision" as const, f })), ...(d.approvals ?? []).map((f) => ({ kind: "approval" as const, f })),
    ...(d.deploys ?? []).map((f) => ({ kind: "deploy" as const, f })), ...(d.links ?? []).map((f) => ({ kind: "link" as const, f })),
  ].sort((a, b) => String(a.f.ts).localeCompare(String(b.f.ts)));
  // counted is required with either signed flag: a server that splits them must never promote an uncounted entry
  const isSigned = (x: KindFact): boolean => x.f.counted === true && (x.f.in_signed_log === true || x.f.signed === true);
  return { signed: all.filter(isSigned), unsigned: all.filter((x) => !isSigned(x)) };
}
const clipText = (v: unknown, n = 160): string => { const s = typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v) ?? ""; return s.length > n ? `${s.slice(0, n)}...` : s; };
const field = (d: Record<string, unknown>, k: string): string => clipText(d[k], 120);
/** One signed event in a plain sentence. Every value is text from the run log, shown as text. */
export function signedLine(x: KindFact): string {
  const d = x.f.data ?? {};
  if (x.kind === "decision") return `Policy decision: ${field(d, "decision") || "recorded"} for ${field(d, "action") || "an action"}`;
  if (x.kind === "approval") return `Approval: ${field(d, "decision") || "recorded"} by ${field(d, "approver") || "someone"} for ${field(d, "action") || "an action"}`;
  if (x.kind === "deploy") return `Deploy ${field(d, "status") || "recorded"}${field(d, "environment") ? ` in ${field(d, "environment")}` : ""}`;
  return `Linked ${field(d, "rel") || "item"}: ${field(d, "ref") || field(d, "url")}`;
}
/** What an unsigned entry claims to be. Never the word for the signed thing alone: an unsigned approval is a claim, not an approval. */
export const UNSIGNED_KIND: Record<FactKind, string> = { decision: "Unsigned policy entry", approval: "Unsigned approval claim", deploy: "Unsigned deploy entry", link: "Unsigned link" };
/** An event's fields as key and text pairs, at most 8 keys of at most 160 characters each. */
export const factFields = (d: Record<string, unknown> | null | undefined): [string, string][] =>
  Object.entries(d ?? {}).filter(([k]) => k !== "change_id").slice(0, 8).map(([k, v]) => [clipText(k, 40), clipText(v)]);

/** A link target taken from stored run data: only an https URL with no credentials in it, else null. Used where the URL may be any forge's
 *  pull or merge request page, so the path is not judged; the caller shows the host beside the link. */
export function safeHttpsHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password && u.host !== "" ? u.href : null; } catch { return null; }
}
export const hostOf = (href: string): string => { try { return new URL(href).host; } catch { return ""; } };
/** A pull request link only for an https URL whose path is a pull request (owner/repo/pull/N); anything else (a bare ref, javascript:, a relative path) is text. */
export function safePrHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password && /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(u.pathname) ? u.href : null; } catch { return null; }
}

/** The overview's period in days, and the ISO start a route takes as since. */
export const PERIODS: [number, string][] = [[7, "7 days"], [30, "30 days"], [90, "90 days"]];
export const sinceOf = (days: number, now = Date.now()): string => new Date(now - days * 86_400_000).toISOString();

// ---- Organisation (lane E1): shown only when the server reports tenancy on. ----
/** Whether tenancy is on, from GET /v1/whoami: 200 with a kind, or a 403 that the tenancy guard wrote (scope_missing or scope_undeclared). A 404 (the
 *  route is not mounted), a 401, a host-guard 403 or no answer reads off: the Organisation area then does not appear. */
export function tenancyFrom(status: number, body: unknown): boolean {
  const b = (typeof body === "object" && body !== null ? body : {}) as { kind?: unknown; code?: unknown };
  if (status === 200) return typeof b.kind === "string";
  return status === 403 && (b.code === "scope_missing" || b.code === "scope_undeclared");
}
export type OrgTab = "members" | "tokens" | "audit";
export const ORG_TABS: [OrgTab, string][] = [["members", "Members"], ["tokens", "API tokens"], ["audit", "Audit"]];
export const isOrgTab = (s: string | undefined): s is OrgTab => ORG_TABS.some(([k]) => k === s);
/** The terminal command that does what the read-only views cannot (no HTTP route writes members or tokens in this release). */
export const ORG_CLI: Record<"members" | "tokens", string> = {
  members: "loki control tenancy member add <org> <user> --role <owner|admin|member|viewer>",
  tokens: "loki control tenancy token create <name> --org <org> --user <user>",
};
/** What a view says when its route refuses: who may see it, never a blank page. what: "the member list"; need: who the route is open to. */
export function accessText(what: string, need: string, e: { status: number; code?: string; message?: string }): string {
  if (e.status === 401) return `Sign in to see ${what}: open the link printed by \`loki control serve\`, which carries a token.`;
  if (e.status === 403) return `The signed-in token may not see ${what}. It is open to ${need}.`;
  if (e.status === 400 && e.code === "owner_no_org") return `You are signed in as the owner of this Control Plane. The owner belongs to no organisation, so ${what} cannot be shown here. Use the command below on the Control Plane's machine.`;
  if (e.status === 404 && e.code === "change_not_found") return "No change with this id on this machine.";
  if (e.status === 404) return `This Control Plane does not serve ${what}. It may be an older version, or tenancy is off.`;
  return e.message || `Could not load ${what}.`;
}
/** A token's state now: revoked, expired or active. */
export const tokenState = (t: { revoked_at: string | null; expires_at: string | null }, now = Date.now()): "revoked" | "expired" | "active" =>
  t.revoked_at ? "revoked" : t.expires_at && Date.parse(t.expires_at) <= now ? "expired" : "active";
export const day = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : "");
/** One page of a list the server returns whole: rows page*size to page*size+size, and how many pages there are. */
export function pageOf<T>(list: readonly T[], page: number, size = 50): { rows: T[]; pages: number; page: number } {
  const pages = Math.max(1, Math.ceil(list.length / size)), p = Math.min(Math.max(0, page), pages - 1);
  return { rows: list.slice(p * size, p * size + size), pages, page: p };
}

// ---- Hub work list (GET /v1/work): one row per piece of work. The server buckets and labels; these only word and colour what it sent. ----
export type WorkTone = Tone | "rev";
/** The colour of a piece of work's label as the server wrote it (the latest attempt's display label, or RUNNING). Same rule as tone, plus READY FOR REVIEW. */
export function workTone(label: string | null | undefined): WorkTone {
  const v = workLabelText(label);
  if (v === "RUNNING") return "run";
  if (v === "READY FOR REVIEW") return "rev";
  if (v === "VERIFIED") return "ok";
  if (/^(PARTIAL|SPEC CONFLICT|UNVERIFIED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "warn";
  if (/^(FAILED|TAMPERED)/.test(v)) return "bad";
  return "idle";
}
/** A work label in the one spelling the chip shows (upper case, spaces for underscores); "" when the server sent none. */
export function workLabelText(label: string | null | undefined): string { return String(label ?? "").trim().toUpperCase().replace(/_/g, " "); }
/** The chip class for a work label: ok, warn, bad, run and idle are the run chip's classes; READY FOR REVIEW uses the accent (c-rev). */
export const workChipClass = (label: string | null | undefined): string => { const t = workTone(label); return t === "rev" ? "chip c-rev" : `chip ${t}`; };

/** The label pills over a list. They filter the rows the server returned (the route takes no label parameter). */
export type WorkFilter = "all" | "review" | "work" | "verified";
export const WORK_FILTERS: [WorkFilter, string][] = [["all", "All"], ["review", "Ready for review"], ["work", "Needs work"], ["verified", "Verified"]];
export function workMatches(label: string | null | undefined, f: WorkFilter): boolean {
  const t = workTone(label);
  if (f === "review") return t === "rev";
  if (f === "work") return t === "warn" || t === "bad";
  if (f === "verified") return t === "ok";
  return true;
}
/** The list a piece of work is in once "Mark as seen" is applied: a Needs you item whose latest run the person marked seen is delivered, the rule
 *  bucket() applies to runs. A newer attempt has a new run key, so the work comes back. The seen set lives in this browser, so the server cannot apply it. */
export function workBucketSeen(i: Pick<WorkItem, "bucket" | "latest">, seen: ReadonlySet<string>): Bucket {
  return i.bucket === "needs" && seen.has(`${i.latest.source_id}/${i.latest.run_id}`) ? "delivered" : i.bucket;
}
/** The sidebar counts from the pieces of work GET /v1/work?bucket=all returned, with "Mark as seen" applied: the same units and rule as the list. */
export function workCountsSeen(items: readonly Pick<WorkItem, "bucket" | "latest" | "change_id">[], seen: ReadonlySet<string>, goals?: readonly (GoalWaitFields & Pick<GoalRow, "program_id">)[] | null): WorkCounts {
  const c: WorkCounts = { needs: 0, running: 0, delivered: 0, all: items.length };
  for (const i of items) { const b = workBucketSeen(i, seen); if (b === "needs" && heldByGoal(i.change_id, goals)) continue; c[b]++; } // a waiting goal's own part is the goal's row, not a second one
  return c;
}
/** A piece of work is in a repository given by its full name (owner/name) or its short name (a checkout folder) when its origin, the repository
 *  its issue names, or the folder it was made in, is that name or ends in /name. */
export const workInRepo = (i: Pick<WorkItem, "origin_repo" | "issue_ref" | "folder">, name: string): boolean => { const r = repoName(i); return r === name || r.endsWith(`/${name}`); };
/** Total spend of a piece of work: the server's sum, or "unpriced" when it sent none (never $0 for an unpriced attempt). */
export const workMoney = (usd: number | null | undefined): string => (typeof usd === "number" && Number.isFinite(usd) ? `$${usd.toFixed(2)} in all` : "unpriced");
export const attemptsText = (n: number): string => `${n} attempt${n === 1 ? "" : "s"}`;
/** The list a title names (App passes the VIEWS titles), or null for any other title. */
export const bucketOfTitle = (title: string): "needs" | "running" | "delivered" | "all" | null =>
  (Object.entries(VIEWS) as ["needs" | "running" | "delivered" | "all", [string, string]][]).find(([, v]) => v[0] === title)?.[0] ?? null;
/** The line under a list's heading from the rows on screen: "3 pieces of work. The 11 runs behind them are folded into these 3." */
export function workSub(items: number, runs: number, fallback: string, goals = 0): string {
  const g = goals > 0 ? `${goals} long goal${goals === 1 ? "" : "s"}` : "";
  if (items === 0) return g ? `${g}.` : fallback;
  const head = `${g ? `${g} and ` : ""}${items} piece${items === 1 ? "" : "s"} of work.`;
  return runs > items ? `${head} The ${runs} runs behind ${items === 1 ? "it are folded into this one" : `them are folded into these ${items}`}.` : head;
}
/** The line for rows that are not work (a Loki command recorded as a run). */
export const hiddenText = (count: number, shown: boolean): string =>
  shown ? `Showing ${count} row${count === 1 ? "" : "s"} that ${count === 1 ? "is" : "are"} not work.` : `Hidden: ${count} row${count === 1 ? "" : "s"} that ${count === 1 ? "is" : "are"} not work.`;
/** A string that changes when any run on screen changes: refetch on it, never on a rows array (App makes a new one each render). */
export const rowsSignature = (rows: readonly Pick<RunRow, "source_id" | "run_id" | "last_seq" | "status" | "verdict">[]): string =>
  rows.map((r) => `${r.source_id}/${r.run_id}:${r.last_seq}:${r.status ?? ""}:${r.verdict ?? ""}`).join("|");

// ---- The work page (#work/<change_id>): what a control can do, the three item groups, a start's state, a continued attempt ----
export type WorkAction = "fix" | "continue" | "again" | "stop" | "publish" | "delete" | "start";
const NO_ACT = "this Hub is not open on the machine that serves it with actions on, so it can only show work. Open it there, or run the command in a terminal";
/** Whether a control can succeed, from the server's capability flags (GET /v1/work and /v1/work/:id caps). No caps (an older server): every control
 *  is drawn as before. A retry of an issue run is never disabled for a missing folder: the server starts it in Loki's own copy instead. */
export function canDo(action: WorkAction, caps: WorkCaps | null | undefined, o: { running?: boolean; issue?: boolean } = {}): { ok: boolean; why: string | null } {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why: `Cannot ${action === "start" ? "start" : "do this"} because ${why}.` });
  const retry = action === "fix" || action === "continue" || action === "again";
  if (retry && o.running) return no("the latest attempt is still running");
  if (action === "publish" && o.running) return no("the run is still running");
  if (!caps) return { ok: true, why: null };
  if (action === "start") return caps.act || caps.queue ? { ok: true, why: null } : no(NO_ACT);
  if (!caps.act) return no(NO_ACT);
  if (retry && caps.repo_local === false && !o.issue) return no("this task ran from a folder that is not on this machine, so it can only be started again where it ran");
  if ((action === "stop" || action === "publish") && caps.repo_local === false) return no("this run's repository folder is not on this machine");
  return { ok: true, why: null };
}

/** The line under a Start button when the work queue is on: a start may go to a runner rather than start on this machine. */
export const RUNNER_PICKS_UP = "A runner will pick this up.";
export const startQueueLine = (caps: WorkCaps | null | undefined): string | null =>
  !caps?.queue ? null : caps.act ? `The work queue is on. ${RUNNER_PICKS_UP.replace(/\.$/, "")} when this machine does not start it itself.` : RUNNER_PICKS_UP;

/** The model's advice on one open item (items[].advice: next, can_another_run_help, why), read defensively: a field of the wrong type is dropped, and
 *  only a literal false withholds the fix. Null when the item carries no usable advice, so the fixed sentence is shown instead. */
export interface ItemAdvice { next: string | null; canHelp: boolean | null; why: string | null }
export function adviceOf(it: { advice?: unknown } | null | undefined): ItemAdvice | null {
  const a = it?.advice;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const o = a as Record<string, unknown>, s = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 600) : null);
  const out: ItemAdvice = { next: s(o["next"]), canHelp: typeof o["can_another_run_help"] === "boolean" ? (o["can_another_run_help"] as boolean) : null, why: s(o["why"]) };
  return out.next === null && out.canHelp === null && out.why === null ? null : out;
}
/** True when the advice says another run cannot help this item, so its fix is not offered. */
export const noRunHelps = (it: { advice?: unknown }): boolean => adviceOf(it)?.canHelp === false;
/** The line an item shows when another run cannot help it: the model's reason, else a plain fallback. */
export const noRunLine = (it: { advice?: unknown }): string => { const w = adviceOf(it)?.why; return `Another run cannot fix this${w ? `: ${w.replace(/[.\s]+$/, "")}` : ""}. It needs your decision.`; };

export type ItemClass = "work" | "proof" | "decision" | "disclosure";
const CLASSES = new Set<string>(["work", "proof", "decision", "disclosure"]);
const DECIDE_KINDS = /weaken|changed test|open choice|open note|config in commit/i;
/** An item's class: the server's (checks route class), else read from its kind the way hold_labels.ts HOLD_CLASS does. A "review question" is always
 *  the person's decision. */
export function itemClass(it: { kind: string; class?: string; raw?: string; plain?: string }): ItemClass {
  if (it.kind.trim().toLowerCase() === "review question") return "decision";
  if (it.class && CLASSES.has(it.class)) return it.class as ItemClass;
  const k = holdKindOf(it).kind;
  if (k === "finding") return "work";
  if (k === "notrun") return "proof";
  if (it.kind === "disclosure") return "disclosure";
  return DECIDE_KINDS.test(it.kind) ? "decision" : "work";
}
/** The three groups the To check tab shows. "Loki can fix": work, and proof (a check that did not run: a new attempt runs it). "Needs your decision":
 *  decision, never with a fix button. "Notes": disclosures, shown collapsed as a count. */
export function itemGroups<T extends { kind: string; class?: string; raw?: string; plain?: string }>(items: readonly T[]): { fix: T[]; decide: T[]; notes: T[] } {
  const g = { fix: [] as T[], decide: [] as T[], notes: [] as T[] };
  for (const it of items) { const c = itemClass(it); (c === "decision" ? g.decide : c === "disclosure" ? g.notes : g.fix).push(it); }
  return g;
}
/** The three groups with the model's advice applied: a "Loki can fix" item whose advice says another run cannot help moves to "Needs your decision",
 *  so the list, the fix button and the header count the same items. */
export function advisedGroups<T extends { kind: string; class?: string; raw?: string; plain?: string; advice?: unknown }>(items: readonly T[]): { fix: T[]; decide: T[]; notes: T[] } {
  const g = itemGroups(items);
  return { fix: g.fix.filter((it) => !noRunHelps(it)), decide: [...g.decide, ...g.fix.filter(noRunHelps)], notes: g.notes };
}
/** The "Loki can fix" items a new attempt can help: the advice did not say another run cannot. These are what the fix button and its count use. */
export const fixableItems = <T extends { kind: string; class?: string; raw?: string; plain?: string; advice?: unknown }>(items: readonly T[]): T[] => advisedGroups(items).fix;

/** The one calm status sentence of a finished run, from its item groups (advisedGroups). Notes are never counted; every item decided fair (allFair)
 *  leaves nothing open. Null while the run is running, before its detail loads, when items are cut from the list, or on an earlier attempt
 *  (pinned). "Ready to merge" only when nothing is open, the label is VERIFIED or READY FOR REVIEW, and there is an open pull request whose branch is
 *  not known to conflict (mergeable); otherwise nothing is said rather than a sentence that could be false. */
export function statusSentence<T extends { kind: string; class?: string; raw?: string; plain?: string; advice?: unknown }>(o: { items: readonly T[]; running: boolean; loaded: boolean; label: string | null | undefined; cut?: number; allFair?: boolean; mergeable?: boolean; pinned?: boolean }): string | null {
  if (o.running || !o.loaded || o.pinned || (o.cut ?? 0) > 0) return null;
  const g = advisedGroups(o.items), fix = o.allFair ? 0 : g.fix.length, ask = o.allFair ? 0 : g.decide.length;
  if (fix > 0) return `${fix} thing${fix === 1 ? "" : "s"} Loki can still fix`;
  if (ask > 0) return `Ready for your review: ${ask} question${ask === 1 ? "" : "s"}`;
  const l = String(o.label ?? "").toUpperCase().replace(/_/g, " ");
  return (l === "VERIFIED" || l === "READY FOR REVIEW") && o.mergeable === true ? "Ready to merge" : null;
}

/** The note under the fix button, worded from the real pull request state. */
export function fixNote(o: { can: boolean; whyNot: string | null; prUrl: string | null; prDraft: boolean | null; prState: "open" | "merged" | "closed" | null; issue: boolean; n: number }): string {
  if (!o.can) return o.whyNot ?? "Cannot start because this Hub cannot start runs from here.";
  const these = o.n === 1 ? "this item" : `these ${o.n} items`;
  if (o.prUrl && o.prDraft === true && o.prState !== "merged" && o.prState !== "closed" && o.issue) return `This continues the draft pull request with ${these}: the new attempt works on its branch and takes ${these} as its task.`;
  const why = o.prState === "merged" ? "the pull request is merged" : o.prState === "closed" ? "the pull request is closed" : o.prUrl ? "the pull request is not a draft Loki can continue" : "there is no draft pull request to continue";
  return `This starts fresh from the ${o.issue ? "issue" : "task"}, because ${why}. The new attempt is checked from the start.`;
}

/** A start's state on screen. Only a run that began is "running"; a refusal or an exit before a run began says so in the CLI's words. */
/** "queued": the work queue took the start (the server answers state "queued"); a runner picks it up, so nothing on this screen waits for it. */
export type StartPhase = "starting" | "running" | "refused" | "exited" | "queued";
export const QUEUED_TEXT = "Queued. A runner will pick this up.";
export function startView(a: { state?: string; run_id?: string | null; source_id?: string | null; reason?: string | null; tail?: string[]; queued?: boolean } | null, error: string | null = null): { phase: StartPhase; text: string; run: { source_id: string; run_id: string } | null } {
  const last = (a?.tail ?? []).filter((l) => l.trim()).slice(-1)[0] ?? null;
  if (error) return { phase: "refused", text: error, run: null };
  if ((a?.state === "queued" || (a?.queued === true && a?.state !== "refused")) && !a?.run_id) return { phase: "queued", text: QUEUED_TEXT, run: null };
  if (a?.state === "refused") return { phase: "refused", text: a.reason ?? last ?? "Loki refused to start this.", run: null };
  if (a?.state === "exited" && !a.run_id) { const why = a.reason ?? last; return { phase: "exited", text: `The start ended before a run began${why ? `: ${why}` : "."}`, run: null }; }
  if ((a?.state === "running" || a?.state === "exited") && a.run_id && a.source_id) return { phase: "running", text: "The new attempt is running.", run: { source_id: a.source_id, run_id: a.run_id } };
  return { phase: "starting", text: "Starting. Waiting for Loki to begin the run.", run: null };
}

/** What a continued attempt carries over (the intake event's continued_from.continues), when the run recorded it. */
export interface Continues { run_id: string; lines_met: number; lines_total: number; findings: number; fix_run: string | null }
/** detail: the run detail's continued_from (the server reads it from the same intake event). It is used when the events on screen do not carry
 *  the intake event: the page keeps only the newest events, so a long run's intake event can fall off. */
export function continuesOf(events: readonly { type: string; stage: string | null; data: Record<string, unknown> }[] | null, detail?: { continued_from?: unknown } | null): Continues | null {
  return continuesFrom((events ?? []).find((x) => x.type === "stage.completed" && x.stage === "intake")?.data?.["continued_from"]) ?? continuesFrom(detail?.continued_from);
}
function continuesFrom(cf: unknown): Continues | null {
  const c = cf && typeof cf === "object" ? (cf as Record<string, unknown>)["continues"] : null;
  if (!c || typeof c !== "object") return null;
  const o = c as Record<string, unknown>, n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const met = n(o["lines_met"]), total = n(o["lines_total"]), findings = n(o["findings"]), id = o["run_id"];
  if (typeof id !== "string" || !id || met === null || total === null || findings === null) return null;
  return { run_id: id.slice(0, 120), lines_met: met, lines_total: total, findings, fix_run: typeof o["fix_run"] === "string" ? (o["fix_run"] as string) : null };
}
export const continuesLine = (c: Continues): string =>
  `Continues attempt ${c.run_id}: ${c.findings} finding${c.findings === 1 ? "" : "s"} to fix; ${c.lines_met} of ${c.lines_total} line${c.lines_total === 1 ? " was" : "s were"} met there and ${c.lines_total === 1 ? "is" : "are"} checked again at the end.`;

/** The cost line of a piece of work: the total across attempts and the latest attempt's own. */
export function workCostLine(w: Pick<WorkItem, "attempts" | "cost_usd_total" | "latest">): string {
  const m = (v: number | null): string => (typeof v === "number" ? `$${v.toFixed(2)}` : "no dollar price");
  const why = typeof w.cost_usd_total === "number" ? "" : " Not every attempt reported a dollar price (a run on a subscription, or on a provider that reports none, has no price), so no total is shown.";
  return (w.attempts > 1 ? `${m(w.cost_usd_total)} across ${w.attempts} attempts; the latest attempt ${m(w.latest.cost_usd)}.` : `${m(w.cost_usd_total)}.`) + why;
}
/** The attempts of a piece of work other than the latest, newest first. */
export const earlierAttempts = (w: Pick<WorkItem, "runs" | "latest">): WorkItem["runs"] => w.runs.filter((r) => !(r.source_id === w.latest.source_id && r.run_id === w.latest.run_id));
/** The address of a piece of work: its work page when the server gave a change id, else its latest run's page. */
export const workHref = (w: { change_id?: string; latest: { source_id: string; run_id: string } }): string =>
  w.change_id ? `#work/${encodeURIComponent(w.change_id)}` : `#run/${encodeURIComponent(w.latest.source_id)}/${encodeURIComponent(w.latest.run_id)}`;
/** The older-server list: every run takes the bucket of its piece of work's latest attempt, so an earlier attempt never sits in another list. */
export function bucketByLatest(rows: readonly RunRow[], b: (r: RunRow) => Bucket): Map<string, Bucket> {
  const out = new Map<string, Bucket>();
  for (const g of groupRuns(rows)) { const x = b(g.latest); out.set(runKey(g.latest), x); for (const r of g.earlier) out.set(runKey(r), x); }
  return out;
}

// ---- Goals (a long goal run as a program): what the frame needs of one, read from GET /v1/programs (lib/data.ts readGoals). The Goals page draws the rest. ----
/** One goal as GET /v1/programs sends it: `loki status --json`'s program object, plus the repository it was read in and its change id. Only what the frame reads is typed. */
export interface GoalRow {
  program_id: string; goal: string; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null;
  questions: { part: string; run_id: string; question: string; answer_with: string }[];
  repo?: string; change_id?: string;
  /** The record's own words: running, held or stopped, and why (the route sends both). Absent from an older route. */
  wanted?: "running" | "held" | "stopped" | null; stop_reason?: string | null;
  /** owner/name of the folder's origin, when the route sends it; repo is the folder's name. */
  origin?: string | null;
}
/** The goal a change belongs to: its change id is program-<first 16 characters of the program id> (the id every part run is tagged with), else null. */
export const goalIdOf = (changeId: string | null | undefined): string | null => /^program-([0-9a-f]{16})$/.exec(changeId ?? "")?.[1] ?? null;
type GoalWaitFields = Pick<GoalRow, "state" | "waiting_for" | "questions" | "wanted">;
/** The goal a change is the work of, when this machine's goals say so. */
export const goalOfChange = <T extends Pick<GoalRow, "program_id">>(changeId: string | null | undefined, goals: readonly T[] | null | undefined): T | null => {
  const id = goalIdOf(changeId);
  return id ? (goals ?? []).find((g) => g.program_id === id) ?? null : null;
};
/** A goal that waits on a person, whether or not its process is still alive (`loki status` says stopped when the process is gone). A finished goal, and one the
 *  record says is stopped, wait on nobody. Otherwise an open question, a hold (login, credit, the spending cap, a repository question) or an answer it waits for is
 *  a person's turn. A usage limit is the provider's wait, not a person's. The Goals page and the frame both use this one rule. */
export const goalNeedsYou = (g: GoalWaitFields): boolean => {
  if (g.state === "finished" || g.wanted === "stopped") return false;
  return (g.questions?.length ?? 0) > 0 || g.wanted === "held" || g.waiting_for?.reason === "login" || g.waiting_for?.reason === "an answer";
};
/** The goals that wait on a person, in the order they were read. */
export const goalsNeedingYou = <T extends GoalWaitFields>(goals: readonly T[] | null | undefined): T[] => (goals ?? []).filter(goalNeedsYou);
/** True when a change is a part of a goal that is listed as waiting on a person: its part runs are that goal's own question, so they are left out of Needs you
 *  (the count and the list both ask this), and the goal's row stands for them. */
export const heldByGoal = (changeId: string | null | undefined, goals: readonly (GoalWaitFields & Pick<GoalRow, "program_id">)[] | null | undefined): boolean => {
  const id = goalIdOf(changeId);
  return !!id && goalsNeedingYou(goals).some((g) => g.program_id === id);
};
/** A goal is in a repository (given as owner/name or as a folder name) by its origin's owner/name when the route sends it, else by its folder name. */
export function goalInRepo(g: Pick<GoalRow, "repo" | "origin">, repo: string): boolean {
  if (g.origin) return g.origin === repo || g.origin.endsWith(`/${repo}`) || g.repo === repo;
  return !!g.repo && (g.repo === repo || g.repo.endsWith(`/${repo}`) || repo.endsWith(`/${g.repo}`));
}
/** The waiting goals a list shows as rows: those in the repository picked (none picked: all) whose words, folder or repository hold the search text. */
export function goalRowsShown<T extends GoalWaitFields & Pick<GoalRow, "goal" | "repo" | "origin">>(goals: readonly T[] | null | undefined, q = "", repo: string | null = null): T[] {
  const s = q.trim().toLowerCase();
  return goalsNeedingYou(goals).filter((g) => (!repo || goalInRepo(g, repo)) && (!s || `${g.goal} ${g.repo ?? ""} ${g.origin ?? ""}`.toLowerCase().includes(s)));
}
/** The sidebar counts with the waiting goals added to Needs you: one for each goal. The goal's own part runs were left out of the work counts (workCountsSeen). */
export const countsWithGoals = <C extends Record<string, number>>(counts: C, goals: readonly GoalWaitFields[] | null | undefined): C =>
  ({ ...counts, needs: (counts["needs"] ?? 0) + goalsNeedingYou(goals).length });
/** The first sentence of a goal, cut at a word when it is long: the row's title. */
export function goalTitle(goal: string): string {
  const one = goal.replace(/\s+/g, " ").trim(), end = /[.!?](\s|$)/.exec(one), s = end ? one.slice(0, end.index + 1) : one;
  return s.length > 110 ? `${s.slice(0, 110).replace(/\s+\S*$/, "")}...` : s;
}
/** The one plain sentence of a goal that waits on a person. */
export function goalWaitLine(g: Pick<GoalRow, "questions" | "waiting_for"> & Partial<Pick<GoalRow, "wanted">>): string {
  const n = g.questions?.length ?? 0;
  if (n > 0) return `Waiting for you: ${n} question${n === 1 ? "" : "s"}.`;
  if (g.waiting_for?.reason === "login") return "Waiting for you: sign in to your provider again.";
  return g.wanted === "held" && g.waiting_for?.reason !== "an answer" ? "Waiting for you: it is on hold." : "Waiting for you: an answer.";
}
