// Hash routes. Six pages: #needs, #work[/all|queued|running|needs|ready|delivered|history|recurring] (the six states of a piece of work, plus All and Recurring; needs is the state Waiting), #repos (and #repo/<name>[/work|issues|checks|knowledge|moves|holes]), #deploys[/history], #montrics[?period=&org=&team=&repo=&by=&open=<rows address>], #settings[/hub|connections|runners|people|access|audit|real|start].
// A list's view lives in the query so it can be linked: #work/running?person=me&sort=updated&dir=desc&cols=state,title&open=<id> (WORK_QUERY_KEYS).
// Every older address still opens its page (contract 6): #results and its tabs, #spend, #causes, #org/company and #deploys?tab=scorecard open Montrics at the figure they were about, #needs/answer, #running #delivered #history #all, #checks #knowledge #moves (under Repositories), #spend, #causes, #deploys?tab=scorecard, #org/<tab>, #runners (#setup now opens the first-visit set-up, not Settings).
// The door: #signin?why=<ended|link_used|invite_used|sso_failed|sso_old|not_allowed|wrong_address|setup>&detail=&to=<the page to open after sign-in> (the Hub sends people here), #join/<invite token>, #link/<sign-in link token>, #setup (the first visit of a Hub) and #connect/<code> (a computer asks to use this Hub as you).
// #run/<source>/<run>[/<section>] (also #runs/..., the link the CLI prints), #work/<change_id>[/<section>] (one piece of work) and #goal/<id> are unchanged. #wide and #wide/<id> open one change in every repository, under Work. A hash that names no page opens Needs you.
// A page sets route.hub (and route.repo for #repo); a #work list sets route.show; view stays a list view so every older consumer keeps working.
import { useEffect, useState } from "react";
import { isOrgTab, isSection, type ListView, type OrgTab, type RunSection, type View } from "./model";

export type HubPage = "repo" | "runners" | "checks" | "goals" | "needs" | "knowledge" | "deploys" | "moves" | "repos" | "montrics" | "settings" | "holes" | "wide" | "signin" | "join" | "link" | "setup" | "connect";
export const HUB_TITLES: Record<HubPage, string> = { repo: "Repository", runners: "Runners", checks: "Pull request checks", goals: "Goal", needs: "Needs you", knowledge: "Knowledge", deploys: "Deploys", moves: "Moves", repos: "Repositories", montrics: "Montrics", settings: "Settings", holes: "Known holes", wide: "Wide change", signin: "Sign in", join: "Join", link: "Sign in", setup: "Set up", connect: "Connect this computer" };
const HUB_SET = new Set<string>(["checks", "knowledge", "moves", "deploys", "repos", "holes", "montrics", "results", "settings"]);
const SHOWS = new Set<string>(["running", "delivered", "history", "all"]);
/** The tabs of the Work page: the six states of a piece of work (needs is Waiting; delivered is Merged; history is Closed), then All and Recurring. */
export const WORK_STATES = ["all", "queued", "running", "needs", "ready", "delivered", "history", "recurring"] as const;
export type WorkState = (typeof WORK_STATES)[number];
const STATE_SET = new Set<string>(WORK_STATES);
/** What a Work address may carry after the "?": the filters, the one sort, the columns, the saved view and the row open in the panel. */
export const WORK_QUERY_KEYS = ["person", "repo", "proof", "age", "q", "hidden", "view", "sort", "dir", "cols", "open"] as const;
const REPO_TABS = new Set<string>(["work", "issues", "checks", "delivery", "knowledge", "moves", "holes", "assessment", "book"]);
/** The rows a figure opens: the Montrics address of one measure; the page adds the period and filters it is showing. */
export const montricsRows = (measure: string): string => `/v1/montrics/rows?measure=${measure}`;
const RESULT_OPENS: Record<string, string | null> = { spend: "spent", failures: "not_delivered", delivery: "standing_known", company: null };
const SETTINGS_TABS = new Set<string>(["hub", "connections", "runners", "people", "access", "audit", "real", "start"]);

export type Route = { view: View; run: { source: string; run: string; section: RunSection } | null; work?: { id: string; section: RunSection } | null; org?: OrgTab; hub?: HubPage; repo?: string; /** #goal/<id>: one goal; hub is "goals" too */ goal?: string; /** #wide/<id>: one change in every repository (hub is "wide"); null: the page of all of them */ wide?: string | null;
  /** #work/<pill>: which list the Work page shows (default all); the tabs that older code does not know show All */ show?: ListView;
  /** #work/<state>: the tab of the Work page, one of the six states, All or Recurring */ state?: WorkState;
  /** #join/<token> (the invite), #link/<token> (a sign-in link) and #connect/<code> (the code a computer shows) */ code?: string;
  /** the tab of #repo or #settings; a name the page does not have is dropped (the page opens its first tab) */ tab?: string;
  /** RELEASE C: list filters after the path, #all?repo=a%2Fb&runner=rn_x, so a filtered list can be linked. Absent when the hash has no "?". */
  query?: Record<string, string> };

/** The filters after "?" in a hash: keys and values decoded, empty values dropped, at most 20 keys of at most 200 characters. */
export function parseQuery(qs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(qs)) if (k && v && k.length <= 40 && v.length <= (k === "open" ? 1500 : 200) /* open holds the address of a list of rows */ && Object.keys(out).length < 20) out[k] = v;
  return out;
}
/** A hash with its filters: the path as given, then "?" and the non-empty values (none: the path alone). */
export function withQuery(path: string, q: Readonly<Record<string, string | null | undefined>>): string {
  const sp = new URLSearchParams(); for (const [k, v] of Object.entries(q)) if (v) sp.set(k, v);
  const s = sp.toString(); return s ? `${path.split("?")[0]}?${s}` : path.split("?")[0]!;
}
/** #needs/answer?run=source/run: the question an old notice link names, or null. The page asks the server what became of it. */
export function questionOf(r: Route): { source: string; run: string } | null {
  const v = r.hub === "needs" ? r.query?.["run"] : undefined, at = v ? v.indexOf("/") : -1;
  return v && at > 0 && at < v.length - 1 ? { source: v.slice(0, at), run: v.slice(at + 1) } : null;
}
export function parse(hash: string): Route {
  const at = hash.indexOf("?"), r = parsePath(at < 0 ? hash : hash.slice(0, at)), q = at < 0 ? {} : parseQuery(hash.slice(at + 1));
  // the old Deploys scorecard tab is now Montrics, opened at the figure about what stayed
  if (r.hub === "deploys" && q["tab"] === "scorecard") { const { tab: _t, ...rest } = q; return { ...r, hub: "montrics", query: { ...rest, open: montricsRows("standing_known") } }; }
  if (r.hub === "montrics" && r.tab !== undefined) { const { tab, ...route } = r, m = RESULT_OPENS[tab]; return { ...route, query: { ...q, ...(m && !q["open"] ? { open: montricsRows(m) } : {}) } }; }
  return Object.keys(q).length ? { ...r, query: q } : r;
}
const page = (hub: HubPage, tab?: string, more: Partial<Route> = {}): Route => ({ view: "all", run: null, hub, ...(tab ? { tab } : {}), ...more });
function parsePath(hash: string): Route {
  const p = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const [a, b] = p;
  if ((a === "run" || a === "runs") && p[1] && p[2]) return { view: "all", run: { source: p[1], run: p[2], section: isSection(p[3]) ? p[3] : "overview" } };
  if (a === "work" && b && !SHOWS.has(b) && !STATE_SET.has(b)) return { view: "all", run: null, work: { id: b, section: isSection(p[2]) ? p[2] : "overview" } };
  if (a === "work" || (a !== undefined && SHOWS.has(a))) {
    const word = a === "work" ? b : a, show = (word && SHOWS.has(word) ? word : "all") as ListView;
    return { view: show, run: null, show, ...(word && STATE_SET.has(word) ? { state: word as WorkState } : {}) };
  }
  // A repository name may hold a slash (owner/name): href.repo encodes it as one segment, and a hand-typed #repo/owner/name joins the rest. A last part that names a tab is the tab.
  if (a === "repo" && b) { const last = p.length > 2 ? p[p.length - 1]! : ""; const tab = REPO_TABS.has(last) ? last : undefined; return page("repo", tab, { repo: p.slice(1, tab ? -1 : undefined).join("/") }); }
  if (a === "goal" && b) return { view: "all", run: null, hub: "goals", goal: b };
  if (a === "wide") return page("wide", undefined, { wide: b ?? null });
  if (a === "needs") return { view: "needs", run: null, hub: "needs" };
  if (a === "runners") return page("settings", "runners");
  if (a === "spend") return page("montrics", "spend");
  if (a === "causes") return page("montrics", "failures");
  if (a === "signin") return page("signin");
  if (a === "join" && b) return page("join", undefined, { code: b });
  if (a === "link" && b) return page("link", undefined, { code: b });
  if (a === "setup") return page("setup");
  if (a === "connect" && b) return page("connect", undefined, { code: b });
  if (a === "org") {
    const t = isOrgTab(b) ? b : "members";
    return t === "company" ? page("montrics", "company") : t === "members" ? page("settings", "people", { org: t }) : page("settings", "access", { org: t });
  }
  if (HUB_SET.has(a ?? "")) {
    const hub = (a === "results" ? "montrics" : a) as HubPage;
    return page(hub, hub === "settings" ? (SETTINGS_TABS.has(b ?? "") ? b : "hub") : hub === "deploys" ? (b === "history" ? b : undefined) : a === "results" && b && b in RESULT_OPENS ? b : undefined);
  }
  return { view: "needs", run: null, hub: "needs" };
}
const VIEW_HREF: Record<View, string> = { needs: "#needs", running: "#work/running", delivered: "#work/delivered", history: "#work/history", all: "#work", setup: "#settings/hub", org: "#settings/people" };
export const href = {
  /** a list pill of Work, or a page that used to be a view; each address is the new one */
  view: (v: View): string => VIEW_HREF[v],
  /** a tab of the Work page, with the view in its query (the filters, sort and columns of WORK_QUERY_KEYS) */
  state: (s: WorkState, q: Readonly<Record<string, string | null | undefined>> = {}): string => withQuery(s === "all" ? "#work" : `#work/${s}`, q),
  run: (source: string, run: string, section: RunSection = "overview"): string => `#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}${section === "overview" ? "" : `/${section}`}`,
  work: (id: string, section: RunSection = "overview"): string => `#work/${encodeURIComponent(id)}${section === "overview" ? "" : `/${section}`}`,
  org: (tab: OrgTab = "members"): string => (tab === "company" ? "#montrics" : tab === "members" ? "#settings/people" : `#settings/access`),
  repo: (name: string, tab?: string): string => `#repo/${encodeURIComponent(name)}${tab && tab !== "work" ? `/${tab}` : ""}`,
  hub: (page: Exclude<HubPage, "repo">): string => (page === "needs" ? "#needs" : page === "runners" ? "#settings/runners" : page === "goals" ? "#work" : `#${page}`),
  /** Montrics, optionally opened at one measure's rows (an address a figure carried, or montricsRows(measure)) */
  montrics: (open?: string): string => withQuery("#montrics", { open }),
  settings: (tab: string = "hub"): string => `#settings/${tab}`,
  goal: (id: string): string => `#goal/${encodeURIComponent(id)}`,
  /** the sign-in page, with why it is shown and the page to open after it */
  signin: (q: Readonly<Record<string, string | null | undefined>> = {}): string => withQuery("#signin", q),
  /** one change in every repository, or the page of all of them */
  wide: (id?: string): string => (id ? `#wide/${encodeURIComponent(id)}` : "#wide"),
};
/** Rewrites the current hash's filters, keeping its path (a list's filter bar calls this). The page hears of it at once, not on the browser's later event:
 *  a box whose words are kept in the address would otherwise be set back to the old words between two keys, and lose what was typed. */
const ROW_KEYS = ["open", "pr"] as const;
export function setQuery(q: Readonly<Record<string, string | null | undefined>>): void {
  const next = withQuery(location.hash || "#", q);
  if (next === location.hash) return;
  // typed words replace the entry, so back does not walk through them; a tab, filter, sort or opened row is one step back
  const was = parseQuery(location.hash.split("?").slice(1).join("?")), now = parseQuery(next.split("?").slice(1).join("?"));
  const typed = [...new Set([...Object.keys(was), ...Object.keys(now)])].every((k) => k === "q" || was[k] === now[k]);
  // A sheet's own entry (lkSheet, lib/touch) becomes the new address, so closing the sheet does not take the choice back. A row opened here marks its entry (lkRow): back, or closing the sheet, leaves it.
  const { lkSheet, lkRow: _row, ...state } = (history.state ?? {}) as { lkSheet?: number; lkRow?: boolean };
  const opened = ROW_KEYS.some((k) => !was[k] && now[k]);
  history[typed || lkSheet !== undefined ? "replaceState" : "pushState"](opened && lkSheet === undefined ? { ...state, lkRow: true } : state, "", next);
  dispatchEvent(new HashChangeEvent("hashchange"));
}
export function useRoute(): Route {
  const [r, set] = useState<Route>(() => parse(location.hash));
  useEffect(() => {
    const on = (): void => set(parse(location.hash));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return r;
}
