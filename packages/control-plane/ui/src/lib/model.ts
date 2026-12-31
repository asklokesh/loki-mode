// Pure view logic for the work views: which bucket a run is in, its chip, its stage bar and its words. No fetches, no React.
import type { ChangeDetail, ChangeFact, RunRow, RunStatement, WhoAmI, WorkCaps, WorkItem, WorkPr, WorkProof } from "../api";

/** Which files to read first and why, from the run's reading.order event (GET /v1/runs/:source/:run); null when the run recorded none. */
export interface ReadingOrder { rows: { path: string; added: number; deleted: number; why: string }[]; more: number }
/** True where a page must say beside Verified that the signature was not checked here. */
export const sigUnchecked = (p: WorkProof | null | undefined): boolean => p?.label === "verified" && p.sig === "not_checked";
/** What moved since the last review, from the run's review.since and review.moved events; null when no follow-up review ran. read: how much of the change the newest review read; untouched: open findings nobody touched. settled: the threads closed on the pull request; unsettled: how many could not be closed, and the first reason. */
export interface ReviewSince { closed: string[]; open: string[]; new: string[]; settled?: number; unsettled?: { n: number; why: string }; read?: string | null; untouched?: string[] }
declare module "../api" {
  interface RunDetail { reading_order?: ReadingOrder | null; review_since?: ReviewSince | null }
}

export type ListView = "needs" | "running" | "delivered" | "history" | "all";
export type View = ListView | "setup" | "org";
export const VIEWS: Record<ListView, [string, string]> = {
  needs: ["Needs you", "Decisions waiting on you"],
  running: ["Running", "Work in progress"],
  delivered: ["Delivered", "Verified, or merged on GitHub"],
  history: ["History", "Failed, stopped or closed, and what someone marked as seen"],
  all: ["All work", "Every run Loki has recorded"],
};
/** The browser tab's title: how many pieces of work wait on a person, then the page, so a tab in the background says when it is needed. */
export const tabTitle = (needs: number | null | undefined, page: string, unread = false): string => `${needs ? `(${needs}) ` : unread ? "(?) " : ""}${page} - Loki Hub`;
export const TITLES: Record<View, string> = { needs: "Needs you", running: "Running", delivered: "Delivered", history: "History", all: "All work", setup: "Settings", org: "Organisation" };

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
/** The label the server decided (server integrity.ts readResult); this page never works one out. */
export const verdictOf = (r: RunRow): string | null => r.effective_verdict ?? null;
const up = (r: RunRow): string => String(verdictOf(r) ?? "").toUpperCase();

/** The one display mapper (label definition version 1): the four labels, and the words for a run that ended without one (hold_labels.ts LABELS has the same). */
export const LABEL_WORDS = ["VERIFIED", "TESTED", "NOT PROVEN", "FAILED", "ALREADY DONE", "NEEDS ANSWER", "STOPPED"] as const;
export type LabelWord = (typeof LABEL_WORDS)[number];
/** The words for a run that has not ended, as the server decides them (routes/work.ts doingOf): they are no labels, and each stays as it is. */
export const LIVE_WORDS = ["RUNNING", "PAUSED", "HELD", "WAITING", "ANSWERED"] as const;
export type LiveWord = (typeof LIVE_WORDS)[number];
export const isLiveWord = (v: string | null | undefined): v is LiveWord => (LIVE_WORDS as readonly string[]).includes(v ?? "");
/** The word for any label a receipt, statement or older Loki wrote. The retired words read as the engine reads them (engine10/types.ts RETIRED_LABELS): READY FOR
 *  REVIEW is TESTED and PARTIAL is NOT PROVEN. TAMPERED reads FAILED. A word this page does not know reads NOT PROVEN, because it claims nothing.
 *  A live word stays what it is and no label stays "". Display only: buckets, filters and decisions keep reading the raw label. Old receipts keep their words. */
export function labelWord(label: string | null | undefined): LabelWord | LiveWord | "" {
  const v = String(label ?? "").trim().toUpperCase().replace(/_/g, " ");
  if (!v) return "";
  if (isLiveWord(v) || v === "VERIFIED") return v;
  if (v.startsWith("ALREADY")) return "ALREADY DONE";
  if (/^(TESTED|READY FOR REVIEW)/.test(v)) return "TESTED";
  if (/^(FAILED|TAMPERED|STALLED)/.test(v)) return "FAILED";
  if (/^(SPEC CONFLICT|BLOCKED|NEEDS ANSWER)/.test(v)) return "NEEDS ANSWER";
  if (/^(CANCELLED|BUDGET STOP|STOPPED)/.test(v)) return "STOPPED";
  return "NOT PROVEN";
}
/** The colour for a four-label word, one per label. */
const WORD_TONE: Record<string, WorkTone> = { RUNNING: "run", ANSWERED: "run", PAUSED: "warn", HELD: "warn", WAITING: "idle", VERIFIED: "ok", TESTED: "rev", "NOT PROVEN": "warn", FAILED: "bad", "ALREADY DONE": "ok", "NEEDS ANSWER": "warn", STOPPED: "warn" };

export function tone(r: RunRow): Tone {
  if (isRunning(r)) return "run";
  const v = up(r);
  if (v === "VERIFIED") return "ok";
  if (/^(NOT_PROVEN|NOT PROVEN|SPEC_CONFLICT|UNVERIFIED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "warn";
  if (/^(FAILED|TAMPERED)/.test(v)) return "bad";
  return "idle";
}

/** #760 F2: the label a person reads: the server's display label when the verdict is NOT PROVEN (TESTED or NOT PROVEN), else the verdict. Buckets,
 *  filters and every count keep reading verdictOf, so a TESTED run stays in Needs you and under the "Not verified" filter. */
export const labelOf = (r: RunRow): string | null => { const v = verdictOf(r); return String(v ?? "").toUpperCase() === "NOT_PROVEN" && r.display_label ? r.display_label : v; };
export const chipText = (r: RunRow): string => (isRunning(r) ? (r.current_stage ?? "working").toUpperCase().replace(/_/g, " ") : labelWord(labelOf(r)));

export const runKey = (r: Pick<RunRow, "source_id" | "run_id">): string => `${r.source_id}/${r.run_id}`;

/** $ and two places; a tile shortens above $10,000. The pages' copy of usdText (measures/compute.ts). */
export function amountText(usd: number, tile = false): string {
  if (tile && Math.abs(usd) >= 10_000) return `$${(usd / 1000).toFixed(1)}k`;
  if (usd > 0 && usd < 0.005) return "under $0.01";
  return `${usd < 0 ? "-" : ""}$${Math.abs(usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
/** The one way a cost is written. A price nobody measured is said so, never $0.00 and never a guess: 0 counts only when the row recorded tokens. */
export function moneyText(usd: number | null | undefined, o: { partial?: number | null; tokens?: number | null } = {}): string {
  if (typeof usd === "number" && Number.isFinite(usd)) {
    if (usd > 0) return amountText(usd);
    return usd === 0 && (o.tokens ?? 0) > 0 ? "$0.00" : "not measured";
  }
  return typeof o.partial === "number" && o.partial > 0 ? `${amountText(o.partial)} so far, not all measured` : "not measured";
}
const tokensOf = (r: Partial<Pick<RunRow, "input_tokens" | "output_tokens">>): number | null =>
  typeof r.input_tokens === "number" && typeof r.output_tokens === "number" ? r.input_tokens + r.output_tokens : null;
export const money = (r: Pick<RunRow, "cost_usd" | "partial_usd"> & Partial<Pick<RunRow, "input_tokens" | "output_tokens">>): string =>
  moneyText(r.cost_usd, { partial: r.partial_usd, tokens: tokensOf(r) });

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
  if (r.measured_sessions > 0) return `${r.measured_sessions} of ${r.total_sessions} sessions reported a dollar price, so ${moneyText(r.partial_usd)} is the least this run cost. The others reported none: ${why}.${used}`;
  return `No session reported a dollar price: ${why}. Loki shows no figure rather than a guess.${used}`;
}
/** E2: a run's spend as a short phrase for a header ("$1.20 spent", "12 thousand tokens in and 40 thousand out, no dollar price"), never "not measured spent". */
export function spentPhrase(r: CostFacts): string {
  const said = money(r);
  if (said !== "not measured") return typeof r.cost_usd === "number" ? `${said} spent` : said;
  const use = usageWords(r);
  return use ? `${use}, no dollar price` : r.status === "running" && r.total_sessions === 0 ? "nothing measured yet" : "no dollar price";
}

export const ago = (iso: string | null | undefined, now = Date.now()): string => {
  if (!iso) return "";
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
export const duration = (s: number | null | undefined): string => {
  if (typeof s !== "number" || !Number.isFinite(s)) return "";
  const t = Math.round(s), m = Math.floor(t / 60), sec = t % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
};
export const runTitle = (r: Pick<RunRow, "title" | "issue_ref" | "run_id"> & { ended_at?: string | null }): string => (r.title !== r.run_id && r.title) || r.issue_ref || (r.ended_at ? "Ended before its task was read" : "Reading its task");
/** The repository a run or a piece of work names, else the folder it was made in (folder, from lib/data.ts), else "unknown". */
export const repoName = (r: Pick<RunRow, "origin_repo" | "issue_ref" | "folder"> & { app?: { name: string } | null }): string =>
  r.origin_repo ?? (r.issue_ref && /^[^/\s]+\/[^#\s]+#\d+$/.test(r.issue_ref) ? r.issue_ref.split("#")[0]! : r.app?.name ?? r.folder ?? "unknown");
/** A server refusal that names a missing scope, in plain words for the person who got it; any other text is returned as it came. */
export const plainScope = (msg: string): string =>
  /lacks the \S+ scope|scope_|machine scope/i.test(msg) ? "This sign-in may not do that here. Ask the owner of this Hub to give you access." : msg;

/** A row's words for its pull request, from what the server last read on GitHub; "" when the work has none. */
export const prWords = (pr: WorkPr | null | undefined): string => (!pr ? "" : pr.state === "merged" ? "PR merged" : pr.state === "closed" ? "PR closed" : pr.state === "open" ? (pr.draft ? "draft PR open" : "PR open") : "PR not read yet");
/** #743: the sentences about the service behind this Hub, in one place so they are tested without a browser. Words between backticks are a command
 *  (Shell.tsx Say draws them as one). */
export type ServicePhase = "idle" | "restarting" | "back" | "timeout" | "unsupervised" | "stopping" | "stopped" | "error";
export const SERVICE_HINT = "Runs keep going; only this Hub restarts.";
export const SERVICE_DOWN = "This Hub is not answering. After a crash it restarts by itself and this page reconnects. If it was stopped, start it again with `loki dashboard`, or run it as a service so it is always up.";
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
export type RunSection = "overview" | "promised" | "open" | "change" | "activity" | "proof" | "rounds" | "cost" | "history" | "record";
const OLD_SECTIONS: readonly string[] = ["overview", "promised", "open", "change", "activity", "proof", "rounds", "cost", "history", "record"];
/** Every address ever drawn still opens: the old names are accepted, and pieceTab (lib/detail.ts) puts each on its tab. */
export const isSection = (s: string | undefined): s is RunSection => !!s && OLD_SECTIONS.includes(s);
export interface HoldItem { kind: string; plain: string; holds: "yes" | "no" | "unknown"; raw: string }
export interface HoldGroup { key: string; title: string; note: string; holds: "yes" | "no" | "unknown"; items: { text: string; h: HoldItem }[] }
/** Kinds the product words itself: a line that starts with one of these prefixes belongs to that group and is shown without the prefix. */
const HOLD_PREFIX: [RegExp, string, string, string][] = [
  [/^pre red:\s*/i, "pre-red", "Tests that were already failing before this change", "Not caused by this run. Listed so nothing is hidden."],
  [/^outside stated scope:\s*/i, "outside-scope", "Files changed outside the stated scope", "Worth a look. They do not lower the label."],
];
const HOLD_RANK = { yes: 0, unknown: 1, no: 2 } as const;
/** A text with its own stop at the end, so the next one never runs into it. */
export const dot = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);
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
export const PUSH_FAILED = "Loki could not push the branch: the push was refused or failed.";
/** Why the pull request was not opened, in plain words, from the receipt's own line (the words themselves are shown beside it). */
export function notOpenedPlain(line: string | null | undefined): string {
  const w = (line ?? "").toLowerCase();
  if (!w) return "The run did not say why.";
  if (w.includes("secret")) return "The branch was not pushed because something in it looks like a secret.";
  if (w.includes("push refused or failed") || w.includes("push failed") || w.includes("rejected")) return PUSH_FAILED;
  if (w.includes("gh ") || w.includes("auth")) return "Loki could not reach GitHub with this machine's login.";
  return "Loki could not open it.";
}
/** What to press when a run ended with a change and no pull request: one sentence, from the same receipt line notOpenedPlain reads. Empty: nothing can be pressed. */
export function notOpenedDo(line: string | null | undefined, o: { canPublish: boolean; gone: boolean }): string {
  const w = (line ?? "").toLowerCase();
  if (o.gone) return "The branch is not on this computer, so start the work again from New work.";
  if (w.includes("secret")) return o.canPublish ? "Take the secret out of the branch, then press Open the pull request." : "Take the secret out of the branch in a terminal on the machine that ran it.";
  if (!o.canPublish) return "";
  const pushed = w.includes("push refused or failed") || w.includes("push failed") || w.includes("rejected");
  if (!pushed && (w.includes("gh ") || w.includes("auth"))) return "Sign in to GitHub on this machine with gh auth login, then press Open the pull request.";
  return "Press Open the pull request.";
}
/** Whether a run's next step is the Hub's own sentence for a run it cannot start again (server work.ts goneNext). */
export const isGoneNext = (next: string): boolean => next.startsWith("This Hub no longer knows the repository") || next.startsWith("This task ran in Loki's own copy");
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
/** Whether a finished run has something to publish: a sealed result Loki stands behind (VERIFIED, TESTED or NOT PROVEN) with a change.
 *  files: the changed files counted, or 1 when the change was not measured (an unmeasured change is not called empty). */
export const publishable = (label: string | null | undefined, files: number): boolean => files > 0 && ["VERIFIED", "TESTED", "NOT PROVEN"].includes(String(label ?? "").toUpperCase().replace(/_/g, " "));

/** Whether a finished run found any of its lines met or unmet; with none, "0 of 5 proven" would read as five that failed. */
export const measuredAny = (lines: readonly { status: string }[]): boolean => lines.some((l) => l.status === "met" || l.status === "unmet");
export const NOT_BY_LINE = "Not checked line by line";
/** "17 of 17 promises proven": promises are the acceptance lines only, never the information lines. */
export const promisedText = (proven: number, total: number): string => (total === 0 ? "No promise list" : `${proven} of ${total} promise${total === 1 ? "" : "s"} proven`);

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
  if (x.kind === "deploy") return `Deploy ${field(d, "status") || "recorded"}${field(d, "environment") ? ` in ${field(d, "environment")}` : ""}${field(d, "preview") ? ` (${field(d, "preview")})` : ""}`;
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

// ---- Organisation (lane E1): shown only when the server reports tenancy on. ----
/** Whether tenancy is on, from GET /v1/whoami: 200 with a kind, or a 403 that the tenancy guard wrote (scope_missing or scope_undeclared). A 404 (the
 *  route is not mounted), a 401, a host-guard 403 or no answer reads off: the Organisation area then does not appear. */
export function tenancyFrom(status: number, body: unknown): boolean {
  const b = (typeof body === "object" && body !== null ? body : {}) as { kind?: unknown; code?: unknown };
  if (status === 200) return typeof b.kind === "string";
  return status === 403 && (b.code === "scope_missing" || b.code === "scope_undeclared");
}
export type OrgTab = "members" | "endpoints" | "retention" | "tenants" | "tokens" | "audit" | "company";
export const ORG_TABS: [OrgTab, string][] = [["members", "People and roles"], ["endpoints", "Allowed endpoints"], ["retention", "Retention"], ["tenants", "Organisations"], ["tokens", "API tokens"], ["audit", "Audit"], ["company", "Company"]];
export const isOrgTab = (s: string | undefined): s is OrgTab => ORG_TABS.some(([k]) => k === s);
/** Whether these pages are for the person signed in: the Hub's owner, or somebody whose role holds org:admin. The server refuses the rest as well; this keeps a
 *  person who may not use them from being shown a way in. */
export const mayAdminister = (who: WhoAmI | null): boolean => who?.kind === "owner" || (who?.scopes ?? []).includes("org:admin");
/** Where those commands must run. Without the Hub's own store setting they read the default file, which may not be what the Hub uses. */
export const AT_HUB_STORE = "on the Hub's machine, with the same LOKI_CONTROL_DB (or --db) the Hub runs with";
/** The terminal command that does what a page does not. */
export const ORG_CLI: Record<"members" | "tokens", string> = {
  members: "loki control tenancy member add <org> <user> --role <owner|admin|operator|member|viewer>",
  tokens: "loki control tenancy token create <name> --org <org> --user <user>",
};
/** What a view says when its route refuses: who may see it, never a blank page. what: "the member list"; need: who the route is open to. */
export function accessText(what: string, need: string, e: { status: number; code?: string; message?: string }): string {
  if (e.status === 401) return `Sign in to see ${what}.`;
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
/** The colour of a piece of work's label as the server wrote it (the latest attempt's display label, or RUNNING), through the one display mapper. */
export function workTone(label: string | null | undefined): WorkTone {
  return WORD_TONE[labelWord(label)] ?? "idle";
}
/** A work label in the one spelling the chip shows: one of the four labels (labelWord), RUNNING, or "" when the server sent none. */
export function workLabelText(label: string | null | undefined): string { return labelWord(label); }
/** The chip class for a work label: ok, warn, bad, run and idle are the run chip's classes; TESTED uses the accent (c-rev). */

/** What built a run, in one short line from its statement fields ("opencode 1.4 on gpt-5, isolation container"); a field the run did not record says "not recorded". */
export function builtBy(s: Pick<RunStatement, "adapter" | "adapter_version" | "model" | "isolation_tier">): string {
  const adapter = s.adapter ? `${s.adapter}${s.adapter_version ? ` ${s.adapter_version}` : ""}` : "adapter not recorded";
  return `${adapter} on ${s.model || "model not recorded"}, isolation ${s.isolation_tier || "not recorded"}`;
}
/** The models line the run's pull request carries (who took over when a model stopped, a checker that is not Loki's own), or null when the run recorded none. */
export const modelsLine = (events: readonly { type: string; data: Record<string, unknown> }[] | null): string | null => { const l = [...(events ?? [])].reverse().find((e) => e.type === "receipt.sealed")?.data?.["route_line"]; return typeof l === "string" && l !== "" ? l : null; };
/** A piece of work's title. Work whose run has read no task yet has none (the server sends the run's id then): that is said in words, the id stands in the line below. */
export const untitled = (i: Pick<WorkItem, "title" | "issue_ref" | "latest">): boolean => !i.issue_ref && (!i.title || i.title === i.latest.run_id);
export const workTitle = (i: Pick<WorkItem, "title" | "issue_ref" | "latest">): string => (untitled(i) ? (i.latest.ended_at ? "Ended before its task was read" : "Reading its task") : i.title || i.issue_ref!);
/** The line under a list's heading, from the server's totals: "3 pieces of work, 11 attempts." */
export function workSub(items: number, runs: number, fallback: string, goals = 0): string {
  const g = goals > 0 ? `${goals} long goal${goals === 1 ? "" : "s"}` : "";
  if (items === 0) return g ? `${g}.` : fallback;
  return `${g ? `${g} and ` : ""}${items} piece${items === 1 ? "" : "s"} of work${runs > items ? `, ${runs} attempts` : ""}.`;
}
// ---- The work page (#work/<change_id>): what a control can do, the three item groups, a start's state, a continued attempt ----
export type WorkAction = "fix" | "continue" | "again" | "stop" | "publish" | "delete" | "start";
const NO_ACT = "this Hub is not open on the machine that serves it with actions on, so it can only show work";
/** Whether a control can succeed, from the server's capability flags (GET /v1/work and /v1/work/:id caps). No caps (an older server): every control
 *  is drawn as before. A retry of an issue run is never disabled for a missing folder: the server starts it in Loki's own copy instead. */
export function canDo(action: WorkAction, caps: WorkCaps | null | undefined, o: { running?: boolean; issue?: boolean } = {}): { ok: boolean; why: string | null } {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why: `Cannot ${action === "start" ? "start" : "do this"} because ${why}.` });
  const retry = action === "fix" || action === "continue" || action === "again";
  if (retry && o.running) return no("the latest attempt is still running");
  if (action === "publish" && o.running) return no("the run is still running");
  if (!caps) return { ok: true, why: null };
  if (action === "start" && caps.start === false) return { ok: false, why: caps.start_who ?? "You cannot start from this page." };
  if (action === "start") return caps.act || caps.queue ? { ok: true, why: null } : no(NO_ACT);
  if (!caps.act) return no(NO_ACT);
  if (retry && caps.repo_local === false && !o.issue) return no("this run's work is gone from this Hub's computer and from its runner");
  if ((action === "stop" || action === "publish") && caps.repo_local === false) return no("this run's work is gone from this Hub's computer and from its runner");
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

/** The note under the fix button, worded from the real pull request state. */
export function fixNote(o: { can: boolean; whyNot: string | null; prUrl: string | null; prDraft: boolean | null; prState: "open" | "merged" | "closed" | null; issue: boolean; n: number }): string {
  if (!o.can) return o.whyNot ?? "Cannot start because this Hub cannot start runs from here.";
  const these = o.n === 1 ? "this item" : `these ${o.n} items`;
  if (o.prUrl && o.prDraft === true && o.prState !== "merged" && o.prState !== "closed" && o.issue) return `This continues the draft pull request with ${these}: the new attempt works on its branch and takes ${these} as its task.`;
  if (o.prUrl && o.prState !== "merged" && o.prState !== "closed" && !o.issue) return `This goes on with the open pull request with ${these}: the new attempt works on its branch and takes ${these} as its task.`;
  const why = o.prState === "merged" ? "the pull request is merged" : o.prState === "closed" ? "the pull request is closed" : o.prUrl ? "the pull request is not a draft Loki can continue" : "there is no draft pull request to continue";
  return `This starts fresh from the ${o.issue ? "issue" : "task"}, because ${why}. The new attempt is checked from the start.`;
}

/** A start's state on screen. Only a run that began is "running"; a refusal or an exit before a run began says so in the CLI's words. */
/** "queued": the work queue took the start (the server answers state "queued"); a runner picks it up, so nothing on this screen waits for it. */
export type StartPhase = "starting" | "running" | "refused" | "exited" | "queued";
export const QUEUED_TEXT = "Queued. A runner will pick this up.";
export function startView(a: { state?: string; run_id?: string | null; source_id?: string | null; reason?: string | null; tail?: string[]; queued?: boolean; tries_note?: string; here?: boolean; say?: string; item?: { worker_wait?: string } } | null, error: string | null = null): { phase: StartPhase; text: string; run: { source_id: string; run_id: string } | null } {
  const last = (a?.tail ?? []).filter((l) => l.trim()).slice(-1)[0] ?? null;
  const note = a?.tries_note ? ` ${a.tries_note}` : "";
  if (error) return { phase: "refused", text: error, run: null };
  if ((a?.state === "queued" || (a?.queued === true && a?.state !== "refused")) && !a?.run_id) return { phase: "queued", text: `${a?.item?.worker_wait ?? QUEUED_TEXT}${note}`, run: null };
  if (a?.state === "refused") return { phase: "refused", text: a.reason ?? last ?? "Loki refused to start this.", run: null };
  if (a?.state === "exited" && !a.run_id) { const why = a.reason ?? last; return { phase: "exited", text: `The start ended before a run began${why ? `: ${why}` : "."}`, run: null }; }
  if ((a?.state === "running" || a?.state === "exited") && a.run_id && a.source_id) return { phase: "running", text: "The new attempt is running.", run: { source_id: a.source_id, run_id: a.run_id } };
  if (a?.here === true && a.say) return { phase: "running", text: a.say, run: null };
  return { phase: "starting", text: `Starting. Waiting for Loki to begin the run.${note}`, run: null };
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

/** A finished run's Result: what is done, then what is left only when something is. */
export function resultSay(l: { done: string; left: string }): string {
  const up = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1), when = (t: string): string => t.replace(/\b\d{4}-\d\d-\d\dT[\d:.]+Z/g, (s) => ago(s)), done = when(up(l.done.trim())), left = when(l.left.trim());
  if (!left || left.toLowerCase() === "nothing") return done;
  return done ? `${done.replace(/\.$/, "")}. Left: ${left}` : `Left: ${left}`;
}

/** The address of a piece of work: its work page when the server gave a change id, else its latest run's page. */
export const workHref = (w: { id?: string; issue_ref?: string | null; change_id?: string; latest: { source_id: string; run_id: string } }): string => {
  const id = w.id?.startsWith("issue:scope-") ? w.id : w.issue_ref ? undefined : w.change_id;
  return id ? `#work/${encodeURIComponent(id)}` : `#run/${encodeURIComponent(w.latest.source_id)}/${encodeURIComponent(w.latest.run_id)}`;
};
// ---- Goals (a long goal run as a program): what the frame needs of one, read from GET /v1/programs (lib/data.ts readGoals). The Goals page draws the rest. ----
/** One goal as GET /v1/programs sends it: `loki status --json`'s program object, plus the repository it was read in and its change id. Only what the frame reads is typed. */
export interface GoalRow {
  program_id: string; goal: string; /** the list it is on, decided by the server (routes/programs.ts goalBucket) */ bucket: WorkItem["bucket"]; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null;
  questions: { part: string; run_id: string; question: string; answer_with: string }[];
  repo?: string; change_id?: string;
  /** The record's own words: running, held or stopped, and why (the route sends both). Absent from an older route. */
  wanted?: "running" | "held" | "stopped" | null; stop_reason?: string | null;
  /** Its plan is shown and waits for a person's go, by the record (routes/programs.ts planWaits). */ plan_waits?: boolean;
  /** owner/name of the folder's origin, when the route sends it; repo is the folder's name. */
  origin?: string | null;
  outcome_required?: boolean;
  outcome_finish?: GoalOutcomeFinish | null;
}
export interface GoalOutcomeFinish {
  state: "met" | "missed" | "rehearsal" | "pending" | "unavailable" | "stale" | "stale_missed";
  environment: "preview" | "staging" | "production" | null;
  expires_at?: string;
  /** set once the next window is overdue: a new reading is needed, which is not a miss */ reading_due_at?: string;
  /** the last signed reading, never a claim about now; missed_at: the original miss, kept */
  last?: { metric: string; value: number; target: number; direction: "increase" | "decrease"; observed_at: string; missed_at?: string; /** read in a rehearsal, never from a deployment */ rehearsal?: true };
}
/** The last reading in words, "" without one. A miss stays beside the recovery; preview and staging are named, so neither reads as a customer result. */
export function outcomeReading(f: GoalOutcomeFinish | null | undefined): string {
  const l = f?.last;
  const due = f?.reading_due_at ? `Needs a new reading since ${day(f.reading_due_at)}.` : "";
  if (!l) return due;
  const meets = l.direction === "increase" ? l.value >= l.target : l.value <= l.target;
  const where = f?.environment ? ` in ${f.environment}` : "";
  const missed = !l.missed_at ? "" : meets ? ` It missed the target on ${day(l.missed_at)}; this later reading meets it.` : ` It first missed on ${day(l.missed_at)}.`;
  return `${l.rehearsal ? "Rehearsal only. " : ""}Last reading${where}, ${day(l.observed_at)}: ${l.metric} was ${l.value}, ${meets ? "meeting" : "missing"} the target of ${l.direction === "increase" ? "at least" : "at most"} ${l.target}.${missed}${due ? ` ${due}` : ""}`;
}
/** Wording for a completed build with an explicit agreement. Validity can end while a view stays open. */
export function finishedGoalOutcome(g: Partial<Pick<GoalRow, "state" | "outcome_required" | "outcome_finish">> & { outcome_breach?: { environment: string; unread?: true } }, now = Date.now()) {
  if (g.state !== "finished" || (!g.outcome_required && !g.outcome_finish)) return null;
  const f = g.outcome_finish;
  const expires = f?.expires_at ? Date.parse(f.expires_at) : NaN;
  const current = Number.isFinite(expires) && expires > now;
  const state = f?.state === "missed" && !current ? "stale_missed" :
    (f?.state === "met" || f?.state === "rehearsal") && !current ? "stale" : f?.state ?? "unavailable";
  const place = f?.environment ? ` in ${f.environment}` : "";
  // a signed miss with no later passing window stays open, whatever the newest reading says of itself
  if (g.outcome_breach && state !== "missed") return { state: "stale_missed" as const, sentence: g.outcome_breach.unread
    ? `Code finished. Whether a signed miss is still open in ${g.outcome_breach.environment} could not be read.`
    : `Code finished. The target was missed in ${g.outcome_breach.environment} and no later reading has passed. Deploy the repaired change, then submit a signed window for it.` };
  const sentence = {
    met: `Code finished. The measured target was met${place}.`,
    missed: `Code finished. The measured target was missed${place}.`,
    rehearsal: `Code finished. The target was met in rehearsal${place}.`,
    pending: "Code finished. The outcome is awaiting measurement.",
    unavailable: "Code finished. The outcome could not be confirmed.",
    stale: "Code finished. A current measurement is unavailable.",
    stale_missed: "Code finished. The last measurement missed the target. Open the goal for current evidence.",
  }[state];
  return { state, sentence: f?.reading_due_at && (state === "stale" || state === "stale_missed") ? "Code finished. The outcome needs a new reading." : sentence };
}
/** The goal a change belongs to: its change id is program-<first 16 characters of the program id> (the id every part run is tagged with), else null. */
export const goalIdOf = (changeId: string | null | undefined): string | null => /^program-([0-9a-f]{16})$/.exec(changeId ?? "")?.[1] ?? null;
/** The first sentence of a goal, cut at a word when it is long: the row's title. */
export function goalTitle(goal: string): string {
  const one = goal.replace(/\s+/g, " ").trim(), end = /[.!?](\s|$)/.exec(one), s = end ? one.slice(0, end.index + 1) : one;
  return s.length > 110 ? `${s.slice(0, 110).replace(/\s+\S*$/, "")}...` : s;
}
/** What a person has to do before the goal can go on: say, the words after "Waiting for you:", and how, the step to take. */
export interface GoalWait { kind: "question" | "folder" | "login" | "credit" | "limit" | "plan" | "ask" | "hold"; say: string; how: string }
type Waits = Pick<GoalRow, "waiting_for"> & Partial<Pick<GoalRow, "bucket" | "state" | "wanted" | "stop_reason" | "plan_waits">> & {
  questions?: readonly { run_id?: string; /** answered on this page, and the machine still lists it */ answered?: string }[]; held?: string | null;
  ledger?: { lines: readonly { proposed_drop?: string }[]; asks: { open: readonly { kind: string }[] } } | null;
};
/** What the goal waits for a person to do, or null: the one reading of it, for its row, its page and the card on both. The server decides that it waits (bucket needs, goalBucket);
 *  this names for what. A goal whose process ended with a question open waits for the answer; one that was stopped waits for nothing: it takes an answer only after someone continues it. */
export function goalWait(g: Waits): GoalWait | null {
  if (g.state === "finished" || g.wanted === "stopped") return null;
  const many = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`, still = g.state === "stopped";
  const all = g.questions ?? [], qs = all.filter((q) => q.answered === undefined).length, on = still ? "then continue the goal here" : "and the goal goes on", why = `${g.waiting_for?.reason ?? ""} ${g.stop_reason ?? ""}`;
  if (qs) return { kind: "question", say: many(qs, "question"), how: still ? "Answer below, then continue the goal." : "Answer below. Parts that do not depend on it go on." };
  if (g.held) return { kind: "folder", say: "a decision about a repository", how: `See below what it needs, ${on}. Finished parts are kept.` };
  if (/\blogin\b/.test(why)) return { kind: "login", say: "sign in to your AI provider again", how: `Open a terminal on this computer and sign in to the AI tool Loki uses there (for Claude, run claude auth login), ${on}. Finished parts are kept.` };
  if (/provider credit/.test(why)) return { kind: "credit", say: "add credit with your AI provider", how: `The account Loki uses has none left. Add some on your AI provider's billing page, ${on}. Finished parts are kept.` };
  if (/the user's cap/.test(why)) return { kind: "limit", say: "the spending limit you set is used up", how: "Set a new limit below to go on. Finished parts are kept." };
  if (g.plan_waits) return { kind: "plan", say: "its plan, before it builds", how: `${still ? "Its plan waits" : "A plan waits"} for your go. Read it below, change or drop a line if you want, ${still ? "press Go, and then continue the goal." : "then press Go. It builds by itself when the time is up."}` };
  const asks = (g.ledger?.asks.open ?? []).filter((a) => a.kind === "drop" || a.kind === "question"), drops = g.ledger?.lines.filter((l) => l.proposed_drop).length ?? 0;
  if (asks.length) return { kind: "ask", say: asks.some((a) => a.kind === "drop") ? `${many(drops || 1, "line")} Loki wants to leave out` : many(asks.length, "question"), how: "Answer it on Needs you. What does not depend on it goes on." };
  if (g.bucket !== "needs" || all.length) return null; // every question was answered here; the machine says so at its next read
  return g.waiting_for?.reason === "an answer" ? { kind: "question", say: "an answer", how: "Answer it on Needs you." } : { kind: "hold", say: "it is on hold", how: `See below why, ${on}.` };
}
/** The one plain sentence of a goal that waits on a person. */
export const goalWaitLine = (g: Waits): string => `Waiting for you: ${goalWait({ ...g, bucket: "needs" })?.say ?? "an answer"}.`;
/** The one plain sentence under a goal's row, by the list it is on. The goal's own page says the rest. */
export function goalLine(g: Waits & Pick<GoalRow, "bucket" | "outcome_required" | "outcome_finish">): string {
  const outcome = finishedGoalOutcome(g);
  if (outcome) return [outcome.sentence, outcomeReading(g.outcome_finish)].filter(Boolean).join(" ");
  if (g.bucket === "needs") return goalWaitLine(g);
  if (g.bucket === "delivered") return "Finished.";
  if (g.bucket === "history") return "Stopped.";
  return g.waiting_for?.reason === "usage_limit" ? "Waiting for your AI provider's usage limit to reset." : "Working on it in parts.";
}
