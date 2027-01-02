// Add many repositories in one act (server routes/knowledge.ts, /v1/knowledge/connect). New file: api.ts holds the routes of runs and goals and is edited
// elsewhere; the words of the list live here so they are pure and a leg can draw each state from fixed data.
import { authToken, base, probeWhoami, sendJson, type WhoAmI } from "../api";
import { hubGet } from "./pages";

// The shapes of knowledge/connect_many.ts as the server sends them (a row's folder is always null here: the page never gets a path). Written out, not
// imported: that file reaches server code the page build does not compile.
export type ManyState = "to_add" | "added" | "already" | "skipped" | "failed" | "waiting";
export interface ManyRow { name: string; address: string | null; folder: null; archived: boolean; fork: boolean; empty: boolean; size_kb: number | null; state: ManyState; why: string | null }
export interface ManyRecord { schema: 1; id: string; place: string; kind: "folder" | "owner" | "file"; org: string | null; by: string; at: string; listed: number; rows: ManyRow[]; need_kb: number | null; free_kb: number; said: string | null; done_at: string | null; review_token?: string; factory?: ApplicationPolicy }
export type ManyCounts = Record<ManyState, number>;
/** A list as the server answers it for one id: the record, its counts, and whether this Hub is adding it now. */
export type ManyView = ManyRecord & { counts?: ManyCounts; running?: boolean; /** why the last add stopped, when it did */ error?: string | null };
export interface ManyOpen { id: string; place: string; listed: number; counts: ManyCounts; done_at: string | null; running: boolean }
export interface ManyNew { place: string; new_rows: ManyRow[] }
export interface ManyOpenAnswer { open: ManyOpen[]; new: ManyNew[]; looked_at: string | null }

export const listMany = (place: string, addAnyway: readonly string[]): Promise<ManyRecord> => sendJson("POST", "/v1/knowledge/connect", { place, ...(addAnyway.length ? { add_anyway: addAnyway } : {}) });
export const addMany = (id: string, review_token: string): Promise<{ id: string; state?: "done" | "running" }> =>
  sendJson("POST", "/v1/knowledge/connect", { go: true, id, review_token });
export const getMany = (id: string): Promise<ManyView> => hubGet(`/v1/knowledge/connect/${encodeURIComponent(id)}`, { fresh: true });
export const getManyOpen = (pendingOnly = false): Promise<ManyOpenAnswer> => hubGet(`/v1/knowledge/connect${pendingOnly ? "?pending_only=1" : ""}`, { fresh: true });

interface ApplicationBranches { integration: string; supported?: string[] }
interface ApplicationPlan {
  branches?: ApplicationBranches & { hotfixBase?: string; forwardPort?: string; backport?: string };
  versions?: { serviceVersion: string; releaseMode: string };
  services?: Record<string, { repo: string; path?: string; branchMap?: ApplicationBranches; versionScheme?: string }>;
  changes?: Record<string, { proofRefs: string[]; requireReproduction?: boolean; approvalRef?: string }>;
  verification?: { checks: Record<string, { kind: string; repo: string; assertion: string }> };
}

/** The Hub resolves the customer file. A preview is not permission to start work. */
export interface ApplicationPolicy {
  id: string; name: string; scopeRef: string; repositories: string[]; yaml: string;
  revision: string; previous_revision: string | null; review_token: string;
  requestedMode: string; effectiveMode: "observe"; warnings: string[];
  state: "preview" | "running" | "done" | "held"; error?: string | null;
  saved_by?: string; saved_at?: string; planning?: ApplicationPlan;
  order?: string[]; edges: { from: string; to: string; contract: string }[];
  connected?: { repository: string; source_id: string; commit_sha: string }[];
}

export interface OverviewRepository {
  repository: string; startRepo: string | null; saved: string | null; indexed: string | null;
  freshness: "indexed" | "changed" | "missing" | "stale" | "unknown";
  work: { all: number; running: number; waiting: number; ready: number; queued: number; costUsd: number | null } | null;
}
export interface Overview {
  id: string; revision: string; changed: string; state: "held" | "running" | "done"; effectiveMode: "observe";
  baseline_token?: string | null; repositories: OverviewRepository[]; order: string[]; impact: string[]; warnings: string[]; next: string[];
  checks: { id: string; kind: string; repo: string; assertion: string | null }[];
}

/** Keep the answer tied to the reviewed scope, even when two requests finish out of order. */
export function reviewedOverview(policy: ApplicationPolicy, changed: string, view: Overview): boolean {
  if (policy.state === "preview" || policy.effectiveMode !== "observe" || view?.id !== policy.id ||
      view.revision !== policy.revision || view.changed !== changed || view.effectiveMode !== "observe") return false;
  const scope = new Set(policy.repositories);
  const covers = (names: string[]) => names.length === scope.size && new Set(names).size === scope.size && names.every(r => scope.has(r));
  if (!scope.has(changed) || !Array.isArray(view.order) || !covers(view.order) ||
      (policy.order && (policy.order.length !== scope.size || policy.order.some((name, i) => name !== view.order[i]))) ||
      !Array.isArray(view.repositories) || !covers(view.repositories.map(r => r.repository)) ||
      !Array.isArray(view.impact) || !view.impact.includes(changed) ||
      !Array.isArray(view.checks) || !view.checks.every(c => scope.has(c.repo)) ||
      !Array.isArray(view.next) || !Array.isArray(view.warnings)) return false;
  const affected = new Set([changed]);
  const downstream = new Map<string, string[]>();
  for (const { from, to } of policy.edges) {
    if (!downstream.has(from)) downstream.set(from, []);
    downstream.get(from)!.push(to);
  }
  for (const repo of affected) for (const consumer of downstream.get(repo) ?? []) affected.add(consumer);
  return affected.size === view.impact.length && view.order.filter(r => affected.has(r)).every((r, i) => r === view.impact[i]);
}

export async function getOverview(policy: ApplicationPolicy, changed: string): Promise<Overview> {
  const path = "/v1/knowledge/connect/" + encodeURIComponent(policy.id) + "/overview?changed=" + encodeURIComponent(changed);
  const answer = await hubGet<Overview>(path, { fresh: true });
  if (!reviewedOverview(policy, changed, answer)) throw new Error("The selection or configuration changed. Refresh the application before continuing.");
  return answer;
}

const commit = (s: string | null) => typeof s === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s) && !/^0+$/.test(s);

/** Plain text only. Even repository names can contain private folder names. R1 is the first affected row. */
export function ticketReview(policy: ApplicationPolicy, view: Overview): string | null {
  if (!reviewedOverview(policy, view.changed, view) || !commit(view.revision) || view.revision.length !== 64) return null;
  const repos = new Map(view.repositories.map(r => [r.repository, r]));
  const rows = view.impact.map(repo => repos.get(repo)!);
  const affected = new Set(view.impact);
  const checks = view.checks.filter(c => affected.has(c.repo));
  const required = new Set(Object.values(policy.planning?.changes ?? {}).flatMap(c => c.proofRefs));
  const unresolved = rows.findIndex(r => !commit(r.indexed) || r.freshness === "missing" || r.freshness === "stale");
  const unknown = rows.findIndex(r => !commit(r.saved) || r.freshness === "unknown");
  const moved = rows.findIndex(r => r.saved !== r.indexed || r.freshness === "changed");
  const question = unresolved >= 0 ? `Which commit should R${unresolved + 1} show after refreshing its index?`
    : view.state !== "done" ? "Who can finish the import and confirm the indexed commits?"
    : unknown >= 0 ? `Which commit should be the comparison baseline for R${unknown + 1}?`
    : moved >= 0 ? `Should the indexed change in R${moved + 1} be included in the comparison baseline?`
    : !checks.length ? "Which outcome check should demonstrate that this change works?"
    : rows.length === 1 && view.order.length > 1 ? "Which downstream consumers, if any, need to be added to this review?"
    : "Where is the evidence that the declared checks passed on these commits?";
  const hash = (value: string | null) => commit(value) ? value : "unknown";
  const revisions = rows.map((r, i) => {
    const state = r.freshness === "stale" ? "stale" : r.freshness === "missing" ? "missing" :
      !commit(r.indexed) || !commit(r.saved) || r.freshness === "unknown" ? "unknown" :
      r.saved === r.indexed && r.freshness === "indexed" ? "matches" : "changed";
    return `R${i + 1} (${state})  ${hash(r.saved)} -> ${hash(r.indexed)}`;
  });
  return [
    question,
    `Declared impact of R${view.impact.indexOf(view.changed) + 1}: ${rows.length} of ${view.order.length} repositories in dependency order.`,
    `Checks in scope: ${checks.length} declared, ${checks.filter(c => required.has(c.id)).length} required for at least one change type. None run by this review.`,
    `Application revision: ${view.revision}`,
    "Comparison baseline -> indexed commit",
    ...revisions,
    "Hub index snapshot only. Live branches, deployments and undeclared consumers are unverified. No approval granted.",
  ].join("\n");
}

/** The Hub binds this token to the entire application, including repositories outside the changed subset. */
export function canReviewBaseline(policy: ApplicationPolicy, view: Overview): boolean {
  return policy.state === "done" && !!policy.review_token && view.state === "done" && !!view.baseline_token &&
    reviewedOverview(policy, view.changed, view) && view.repositories.some(r => r.freshness !== "indexed") &&
    view.repositories.every(r => commit(r.indexed) && (r.saved === null ? r.freshness === "unknown" :
      commit(r.saved) && r.freshness === (r.saved === r.indexed ? "indexed" : "changed")));
}

export async function acceptBaseline(policy: ApplicationPolicy, view: Overview): Promise<ApplicationPolicy> {
  if (!canReviewBaseline(policy, view)) throw new Error("Refresh the application and review the indexed commits.");
  return sendJson("POST", "/v1/knowledge/connect", { factory: "baseline", id: policy.id,
    revision: view.revision, review_token: policy.review_token, baseline_token: view.baseline_token });
}

/** Open the ordinary work form only for a unique checkout named by this Hub. Never infer a folder from a repository suffix. */
export function workDestination(view: Overview): string | null {
  const row = view.repositories.find(r => r.repository === view.changed);
  const target = row?.startRepo;
  if (view.state !== "done" || !target || !/^[a-zA-Z0-9_.-]+$/.test(target) || target === "." || target === ".." ||
      view.repositories.filter(r => r.startRepo === target).length !== 1) return null;
  const within = new Set(view.impact);
  if (view.repositories.some(r => within.has(r.repository) && (r.freshness !== "indexed" || !commit(r.indexed) || r.indexed !== r.saved))) return null;
  return target;
}

/** Rename only the single generated root key. A changed template or a saved file stays in the YAML editor. */
export function namedStarter(policy: ApplicationPolicy, name: string): string | null {
  if (policy.state !== "preview" || policy.previous_revision !== null || !policy.yaml.startsWith("schemaVersion: 0.2.0\nname: ")) return null;
  const fields = policy.yaml.match(/^name: .*$/gm);
  if (fields?.length !== 1 || ![policy.name, JSON.stringify(policy.name)].includes(fields[0].slice(6)) ||
      !policy.yaml.startsWith("schemaVersion: 0.2.0\n" + fields[0] + "\nrepositories:\n")) return null;
  if (policy.name === name) return policy.yaml;
  return policy.yaml.replace(/^name: .*$/m, () => "name: " + JSON.stringify(name));
}

export type ApplicationSummary = Pick<ApplicationPolicy, "id" | "name"> & { count: number };
export const getApplications = async (): Promise<ApplicationSummary[]> => {
  const answer = await hubGet<{ factories?: ApplicationSummary[] }>("/v1/knowledge/connect?factories=1&summary=1", { fresh: true });
  return Array.isArray(answer.factories) ? answer.factories : [];
};

export function applicationPreview(record: ManyRecord, checked: ApplicationPolicy | null): ApplicationPolicy | null {
  const policy = record.factory;
  if (!policy || policy.effectiveMode !== "observe" || !record.review_token || record.id !== policy.id || record.review_token !== policy.review_token) return null;
  if (!checked) return policy.state === "preview" ? policy : null;
  if (checked.effectiveMode !== "observe" || checked.state !== "preview" || checked.id !== policy.id || checked.scopeRef !== policy.scopeRef ||
      checked.review_token !== record.review_token || checked.previous_revision !== (policy.state === "preview" ? null : policy.revision)) return null;
  return checked;
}

/** An HTTP acknowledgement alone cannot establish that this exact application was saved. */
export function applicationSaved(view: ManyView, expected: ApplicationPolicy): boolean {
  const current = view.factory;
  return !!current && current.state !== "preview" && view.id === expected.id && current.id === expected.id &&
    current.revision === expected.revision && current.scopeRef === expected.scopeRef &&
    current.effectiveMode === "observe" && current.yaml === expected.yaml;
}

export const reviewApplication = (record: ManyRecord, yaml: string): Promise<ApplicationPolicy> =>
  sendJson("POST", "/v1/knowledge/connect", { id: record.id, review_token: record.review_token, factory: "preview", yaml,
    ...(record.factory && record.factory.state !== "preview" ? { revision: record.factory.revision } : {}) });

export const applyApplication = (preview: ApplicationPolicy): Promise<ApplicationPolicy> =>
  sendJson("POST", "/v1/knowledge/connect", { id: preview.id, review_token: preview.review_token, factory: "apply", yaml: preview.yaml, revision: preview.revision });

/** Tabs in the same authorized import scope exchange only an invalidation notice. */
export async function importChannelName(): Promise<string | null> {
  const hub = base(), token = authToken();
  const { status, body } = await probeWhoami();
  const who = body as WhoAmI | null;
  const scope = status === 200 && who?.kind === "owner" ? ["owner"] : status === 200 && who?.kind === "user" &&
    ["admin", "owner"].includes(who.role ?? "") && who.held_to === null && who.org && who.user ? ["org", who.org, who.user] : null;
  if (!scope || !globalThis.crypto?.subtle || token !== authToken() || hub !== base()) return null;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([hub, scope])));
  if (token !== authToken() || hub !== base()) return null;
  return "loki.repository-imports." + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export function countsOf(rows: readonly ManyRow[]): ManyCounts {
  const c: ManyCounts = { to_add: 0, added: 0, already: 0, skipped: 0, failed: 0, waiting: 0 };
  for (const r of rows) c[r.state]++;
  return c;
}

/** "41 GB", "820 MB", "300 KB": sizes as the host gave them in kilobytes. */
export function sizeText(kb: number): string {
  const mb = kb / 1024, gb = mb / 1024;
  if (gb >= 1) return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return `${Math.max(1, Math.round(kb))} KB`;
}
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "19 skipped (11 archived, 6 forks, 2 empty)": the skipped rows named by the reason each carries. */
export function skippedText(rows: readonly ManyRow[]): string {
  const s = rows.filter((r) => r.state === "skipped");
  if (s.length === 0) return "";
  const by = new Map<string, number>();
  for (const r of s) by.set(r.why ?? "no reason given", (by.get(r.why ?? "no reason given") ?? 0) + 1);
  const word = (why: string, n: number): string => (why === "a fork" ? plural(n, "fork", "forks") : `${n} ${why}`);
  return `${s.length} skipped (${[...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w, n]) => word(w, n)).join(", ")})`;
}

/** The one sentence over the table. Before the add: "312 listed. 287 to add, 19 skipped (11 archived, 6 forks, 2 empty), 6 already here."
 *  While and after: "Added 120 of 287." with what failed or waits. */
export function headline(rec: Pick<ManyRecord, "listed" | "rows">, adding = false): string {
  const c = countsOf(rec.rows), todo = c.to_add + c.added + c.failed + c.waiting;
  const tail = [c.failed ? `${c.failed} could not be added` : "", c.waiting ? `${c.waiting} wait` : ""].filter(Boolean);
  if ((adding && todo > 0) || c.added > 0 || c.failed > 0 || c.waiting > 0) {
    return [`Added ${c.added} of ${todo}.`, tail.length ? `${tail.join(", ")}.` : "", c.skipped ? `${skippedText(rec.rows)}.` : "", c.already ? `${c.already} already here.` : ""].filter(Boolean).join(" ");
  }
  const parts = [plural(c.to_add, "to add", "to add"), skippedText(rec.rows), c.already ? `${c.already} already here` : ""].filter(Boolean);
  return `${rec.listed} listed. ${parts.join(", ")}.`;
}

/** The disk sentence of a list, or null when the host gave no sizes. */
export function diskText(rec: Pick<ManyRecord, "need_kb" | "free_kb">): string | null {
  if (!rec.need_kb) return null;
  return rec.need_kb > rec.free_kb
    ? `This needs about ${sizeText(rec.need_kb)} and ${sizeText(rec.free_kb)} is free. Loki adds what fits and the rest waits.`
    : `About ${sizeText(rec.need_kb)} to add, ${sizeText(rec.free_kb)} free.`;
}

/** What Loki does with a row, in words. */
export const DOES: Record<ManyState, string> = { to_add: "Will add", added: "Added", already: "Already here", skipped: "Skipped", failed: "Could not add", waiting: "Waits" };
const ORDER: ManyState[] = ["failed", "waiting", "skipped", "to_add", "added", "already"];
/** Rows with what needs a person first: failed, waiting, skipped, then the rest. Stable by name. */
export const orderRows = (rows: readonly ManyRow[]): ManyRow[] => [...rows].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.name.localeCompare(b.name));
