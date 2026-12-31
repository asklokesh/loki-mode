// Hash routes. #home (also an empty hash and a hash that names no page), #work[/needs|running|done][?state=queued|ready|history], #repos, #repo/<name>[/work|issues|about|move|guide|checks|holes|knowledge|live],
// #live[/history], #montrics[?period=&org=&team=&repo=&by=&open=<rows address>], #settings[/hub|connections|people|audit|about|runners|access].
// A list's view lives in the query so it can be linked: #work/running?person=me&sort=updated&dir=desc&cols=state,title&open=<id> (WORK_QUERY_KEYS).
// Every older address is still read and opens the place that holds its content, never rewritten: #needs and #settings/start are Home; #work/delivered|ready|queued|history|recurring and #delivered #history #running #all are Work with its tab and filter;
// #repo/<name>/book|delivery|moves|assessment, #deploys, #results and its tabs, #spend, #causes, #org/<tab>, #runners, #deploys?tab=scorecard, #needs/answer and #checks #knowledge #moves (under Repositories).
// The door: #signin?why=<ended|link_used|invite_used|sso_failed|sso_old|not_allowed|wrong_address|setup>&detail=&to=<the page to open after sign-in> (the Hub sends people here), #join/<invite token>, #link/<sign-in link token>, #setup (the first visit of a Hub) and #connect/<code> (a computer asks to use this Hub as you).
// #run/<source>/<run>[/<section>] (also #runs/..., the link the CLI prints), #work/<change_id>[/<section>] (one piece of work) and #goal/<id> are unchanged. #wide and #wide/<id> open one change in every repository, under Work.
// A page sets route.hub (and route.repo for #repo); a #work list sets route.show; view stays a list view so every older consumer keeps working.
import { useMemo, useSyncExternalStore } from "react";
import { isOrgTab, isSection, type ListView, type OrgTab, type RunSection, type View } from "./model";

export type HubPage = "repo" | "runners" | "checks" | "goals" | "home" | "knowledge" | "deploys" | "moves" | "repos" | "montrics" | "settings" | "holes" | "wide" | "signin" | "join" | "link" | "setup" | "connect";
export const HUB_TITLES: Record<HubPage, string> = { repo: "Repository", runners: "Runners", checks: "Pull request checks", goals: "Goal", home: "Home", knowledge: "Knowledge", deploys: "Live", moves: "Moves", repos: "Repositories", montrics: "Metrics", settings: "Settings", holes: "Known holes", wide: "Wide change", signin: "Sign in", join: "Join", link: "Sign in", setup: "Set up", connect: "Connect this computer" };
const HUB_SET = new Set<string>(["checks", "knowledge", "moves", "deploys", "live", "repos", "holes", "montrics", "results", "settings"]);
const SHOWS = new Set<string>(["running", "delivered", "history", "all"]);
/** The names a list of work is asked for by (href.state) and the State filter offers: the six states of a piece of work (needs is Waiting; delivered is Merged; history is Closed), then All and Recurring. */
export const WORK_STATES = ["all", "queued", "running", "needs", "ready", "delivered", "history", "recurring"] as const;
export type WorkState = (typeof WORK_STATES)[number];
/** The tabs of the Work page. */
export const WORK_TABS = ["all", "needs", "running", "done"] as const;
export type WorkTab = (typeof WORK_TABS)[number];
/** Where each word of a Work address lands: its tab, and the filter the word stands for. The parser and href.state both read this, so they cannot drift. */
const STATE_AT: Record<WorkState | "done", { tab: WorkTab; q?: Record<string, string> }> = {
  all: { tab: "all" },
  needs: { tab: "needs" },
  running: { tab: "running" },
  done: { tab: "done" },
  delivered: { tab: "done" },
  ready: { tab: "needs", q: { state: "ready" } },
  queued: { tab: "all", q: { state: "queued" } },
  history: { tab: "all", q: { state: "history" } },
  recurring: { tab: "all", q: { view: "jobs" } },
};
const isStateWord = (w: string): w is keyof typeof STATE_AT => Object.hasOwn(STATE_AT, w);
/** What a Work address may carry after the "?": the filters, the one sort, the columns, the saved view and the row open in the panel. */
export const WORK_QUERY_KEYS = ["person", "repo", "proof", "age", "q", "hidden", "view", "sort", "dir", "cols", "open", "state", "table"] as const;
export type RepoTab = "work" | "issues" | "about" | "move";
export type AboutPart = "guide" | "checks" | "holes" | "knowledge" | "live";
/** The last word of a repository address: the tab, and for About the line that stands open. */
const REPO_AT: Record<string, { tab: RepoTab; part?: AboutPart }> = {
  work: { tab: "work" }, issues: { tab: "issues" }, about: { tab: "about" },
  guide: { tab: "about", part: "guide" }, book: { tab: "about", part: "guide" },
  checks: { tab: "about", part: "checks" }, holes: { tab: "about", part: "holes" }, knowledge: { tab: "about", part: "knowledge" },
  live: { tab: "about", part: "live" }, delivery: { tab: "about", part: "live" },
  move: { tab: "move" }, moves: { tab: "move" }, assessment: { tab: "move" },
};
/** The rows a figure opens: the Montrics address of one measure; the page adds the period and filters it is showing. */
export const montricsRows = (measure: string): string => `/v1/montrics/rows?measure=${measure}`;
const RESULT_OPENS: Record<string, string | null> = { spend: "spent", failures: "not_delivered", delivery: "standing_known", company: null };
export type SettingsTab = "hub" | "connections" | "people" | "audit" | "about";
export type SettingsPart = "runners" | "access";
const SETTINGS_AT: Record<string, { tab: SettingsTab; part?: SettingsPart }> = {
  hub: { tab: "hub" }, connections: { tab: "connections" }, people: { tab: "people" }, audit: { tab: "audit" }, about: { tab: "about" },
  real: { tab: "about" }, runners: { tab: "connections", part: "runners" }, access: { tab: "people", part: "access" },
};

export type Route = { view: View; run: { source: string; run: string; section: RunSection } | null; work?: { id: string; section: RunSection } | null; org?: OrgTab; hub?: HubPage; repo?: string; /** #goal/<id>: one goal; hub is "goals" too */ goal?: string; /** #wide/<id>: one change in every repository (hub is "wide"); null: the page of all of them */ wide?: string | null;
  /** #work/<pill>: which list the Work page shows (default all); the tabs that older code does not know show All */ show?: ListView;
  /** #work/<tab>: the tab of the Work page */ state?: WorkTab;
  /** the line of About that stands open, or the part of a Settings tab the address names */ part?: AboutPart | SettingsPart;
  /** #join/<token> (the invite), #link/<token> (a sign-in link) and #connect/<code> (the code a computer shows) */ code?: string;
  /** the tab of #repo or #settings; a name the page does not have is dropped (the page opens its first tab) */ tab?: string;
  /** RELEASE C: list filters after the path, #all?repo=a%2Fb&runner=rn_x, so a filtered list can be linked. Absent when the hash has no "?". */
  query?: Record<string, string> };

/** The filters after "?" in a hash: keys and values decoded, empty values dropped, at most 20 keys of at most 200 characters. */
export function parseQuery(qs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(qs)) if (k && v && k.length <= 40 && v.length <= (k === "open" || k === "to" ? 1500 : 200) /* open holds the address of a list of rows, to the page to open after sign-in */ && Object.keys(out).length < 20) out[k] = v;
  return out;
}
/** A hash with its filters: the path as given, then "?" and the non-empty values (none: the path alone). */
export function withQuery(path: string, q: Readonly<Record<string, string | null | undefined>>): string {
  const sp = new URLSearchParams(); for (const [k, v] of Object.entries(q)) if (v) sp.set(k, v);
  const s = sp.toString(); return s ? `${path.split("?")[0]}?${s}` : path.split("?")[0]!;
}
/** #needs/answer?run=source/run: the question an old notice link names, or null. The page asks the server what became of it. */
export function questionOf(r: Route): { source: string; run: string } | null {
  const v = r.hub === "home" ? r.query?.["run"] : undefined, at = v ? v.indexOf("/") : -1;
  return v && at > 0 && at < v.length - 1 ? { source: v.slice(0, at), run: v.slice(at + 1) } : null;
}
export function parse(hash: string): Route {
  const at = hash.indexOf("?"), r = parsePath(at < 0 ? hash : hash.slice(0, at)), q = at < 0 ? {} : parseQuery(hash.slice(at + 1));
  // the old Deploys scorecard tab is now Montrics, opened at the figure about what stayed
  if (r.hub === "deploys" && q["tab"] === "scorecard") { const { tab: _t, ...rest } = q; return { ...r, hub: "montrics", query: { ...rest, open: montricsRows("standing_known") } }; }
  if (r.hub === "montrics" && r.tab !== undefined) { const { tab, ...route } = r, m = RESULT_OPENS[tab]; return { ...route, query: { ...q, ...(m && !q["open"] ? { open: montricsRows(m) } : {}) } }; }
  // what the path itself says wins over a typed filter of the same name
  const all = { ...q, ...r.query };
  return Object.keys(all).length ? { ...r, query: all } : r;
}
const page = (hub: HubPage, tab?: string, more: Partial<Route> = {}): Route => ({ view: "all", run: null, hub, ...(tab ? { tab } : {}), ...more });
const HOME = (): Route => ({ view: "needs", run: null, hub: "home" });
function parsePath(hash: string): Route {
  const p = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const [a, b] = p;
  if ((a === "run" || a === "runs") && p[1] && p[2]) return { view: "all", run: { source: p[1], run: p[2], section: isSection(p[3]) ? p[3] : "overview" } };
  if (a === "work" && b && !SHOWS.has(b) && !isStateWord(b)) return { view: "all", run: null, work: { id: b, section: isSection(p[2]) ? p[2] : "overview" } };
  if (a === "work" || (a !== undefined && SHOWS.has(a))) {
    const word = (a === "work" ? b : a) ?? "all", show = (word === "done" ? "delivered" : SHOWS.has(word) ? word : "all") as ListView;
    const at = isStateWord(word) ? STATE_AT[word] : STATE_AT.all;
    return { view: show, run: null, show, state: at.tab, ...(at.q ? { query: { ...at.q } } : {}) };
  }
  // A repository name may hold a slash (owner/name): href.repo encodes it as one segment, and a hand-typed #repo/owner/name joins the rest. A last part that names a tab is the tab.
  if (a === "repo" && b) {
    const last = p.length > 2 ? p[p.length - 1]! : "", at = Object.hasOwn(REPO_AT, last) ? REPO_AT[last] : undefined;
    return page("repo", at?.tab, { repo: p.slice(1, at ? -1 : undefined).join("/"), ...(at?.part ? { part: at.part } : {}) });
  }
  if (a === "goal" && b) return { view: "all", run: null, hub: "goals", goal: b };
  if (a === "wide") return page("wide", undefined, { wide: b ?? null });
  if (a === "needs" || (a === "settings" && b === "start")) return HOME();
  if (a === "runners") return settingsAt("runners");
  if (a === "spend") return page("montrics", "spend");
  if (a === "causes") return page("montrics", "failures");
  if (a === "signin") return page("signin");
  if (a === "join" && b) return page("join", undefined, { code: b });
  if (a === "link" && b) return page("link", undefined, { code: b });
  if (a === "setup") return page("setup");
  if (a === "connect" && b) return page("connect", undefined, { code: b });
  if (a === "org") {
    const t = isOrgTab(b) ? b : "members";
    return t === "company" ? page("montrics", "company") : settingsAt(t === "members" ? "people" : "access", { org: t });
  }
  if (a === "settings") return settingsAt(b ?? "hub");
  if (HUB_SET.has(a ?? "")) {
    const hub = (a === "results" ? "montrics" : a === "live" ? "deploys" : a) as HubPage;
    return page(hub, hub === "deploys" ? (b === "history" ? b : undefined) : a === "results" && b && b in RESULT_OPENS ? b : undefined);
  }
  return HOME();
}
/** A Settings address by its word; a word the page does not have opens This Hub. */
function settingsAt(word: string, more: Partial<Route> = {}): Route {
  const at = (Object.hasOwn(SETTINGS_AT, word) ? SETTINGS_AT[word] : undefined) ?? SETTINGS_AT["hub"]!;
  return page("settings", at.tab, { ...(at.part ? { part: at.part } : {}), ...more });
}
/** The address of a list of work asked for by one of its names. */
function stateHref(s: WorkState, q: Readonly<Record<string, string | null | undefined>> = {}): string {
  const at = STATE_AT[s];
  return withQuery(at.tab === "all" ? "#work" : `#work/${at.tab}`, { ...q, ...at.q });
}
const VIEW_HREF: Record<View, string> = { needs: "#home", running: "#work/running", delivered: stateHref("delivered"), history: stateHref("history"), all: "#work", setup: "#settings/hub", org: "#settings/people" };
export const href = {
  home: (): string => "#home",
  /** a list pill of Work, or a page that used to be a view; each address is the new one */
  view: (v: View): string => VIEW_HREF[v],
  /** a list of work, with the view in its query (the filters, sort and columns of WORK_QUERY_KEYS) */
  state: stateHref,
  run: (source: string, run: string, section: RunSection = "overview"): string => `#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}${section === "overview" ? "" : `/${section}`}`,
  work: (id: string, section: RunSection = "overview"): string => `#work/${encodeURIComponent(id)}${section === "overview" ? "" : `/${section}`}`,
  org: (tab: OrgTab = "members"): string => (tab === "company" ? "#montrics" : tab === "members" ? "#settings/people" : `#settings/access`),
  repo: (name: string, at?: RepoTab | AboutPart): string => `#repo/${encodeURIComponent(name)}${at && at !== "work" ? `/${at}` : ""}`,
  hub: (page: Exclude<HubPage, "repo">): string => (page === "deploys" ? "#live" : page === "runners" ? "#settings/runners" : page === "goals" ? "#work" : `#${page}`),
  /** Montrics, optionally opened at one measure's rows (an address a figure carried, or montricsRows(measure)) */
  montrics: (open?: string): string => withQuery("#montrics", { open }),
  settings: (tab: string = "hub"): string => `#settings/${tab}`,
  goal: (id: string): string => `#goal/${encodeURIComponent(id)}`,
  goalAssignments: (): string => "#goal/assignments",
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
  const typed = [...new Set([...Object.keys(was), ...Object.keys(now)])].every((k) => k === "q" || k === "cq" || was[k] === now[k]);
  // A sheet's own entry (lkSheet, lib/touch) becomes the new address, so closing the sheet does not take the choice back. A row opened here marks its entry (lkRow): back, or closing the sheet, leaves it.
  const { lkSheet, lkRow: _row, ...state } = (history.state ?? {}) as { lkSheet?: number; lkRow?: boolean };
  const opened = ROW_KEYS.some((k) => !was[k] && now[k]);
  history[typed || lkSheet !== undefined ? "replaceState" : "pushState"](opened && lkSheet === undefined ? { ...state, lkRow: true } : state, "", next);
  dispatchEvent(new HashChangeEvent("hashchange"));
}
// Every reader observes the same navigation snapshot, including filter changes via replaceState.
function subscribeHash(onChange: () => void) {
  addEventListener("hashchange", onChange);
  return () => removeEventListener("hashchange", onChange);
}
const hashNow = () => typeof location === "undefined" ? "" : location.hash;
export const useHash = () => useSyncExternalStore(subscribeHash, hashNow, hashNow);
export function useRoute(): Route {
  const hash = useHash();
  return useMemo(() => parse(hash), [hash]);
}
