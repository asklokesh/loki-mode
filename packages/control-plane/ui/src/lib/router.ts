// Hash routes: #needs #running #delivered #all #causes #spend #setup (also #settings) and #run/<source>/<run>[/<section>] (section: promised, open, change, cost). #runs/<source>/<run> is the link the CLI prints (runPageUrl).
// Lane E1/E2: #overview and #changes (the two tabs of the Changes page), #change/<id>[/<section>] (section: runs, record) and #org[/<tab>] (tab: members, tokens, audit). Every older hash parses as before.
// Hub: #work/<change_id>[/<section>] (one piece of work, its latest attempt in full; route.work, view "all"), #repo/<name>, #runners, #get-started, #connect, #real, #checks (Pull request checks). A Hub page sets route.hub (and route.repo for #repo); view stays a list view so every older consumer keeps working.
import { useEffect, useState } from "react";
import { isChangeSection, isOrgTab, isSection, type ChangeSection, type OrgTab, type RunSection, type View } from "./model";

export type HubPage = "repo" | "runners" | "get-started" | "connect" | "real" | "checks" | "goals";
export const HUB_TITLES: Record<HubPage, string> = { repo: "Repository", runners: "Runners", "get-started": "Get started", connect: "Deploy and connect", real: "What is real today", checks: "Pull request checks", goals: "Goals" };
const HUB_SET = new Set<string>(["runners", "get-started", "connect", "real", "checks", "goals"]);

export type Route = { view: View; run: { source: string; run: string; section: RunSection } | null; change?: { id: string; section: ChangeSection } | null; work?: { id: string; section: RunSection } | null; org?: OrgTab; hub?: HubPage; repo?: string; /** #goal/<id>: one goal; hub is "goals" too */ goal?: string;
  /** RELEASE C: list filters after the path, #all?repo=a%2Fb&runner=rn_x, so a filtered list can be linked. Absent when the hash has no "?". */
  query?: Record<string, string> };
const VIEW_SET = new Set<string>(["needs", "running", "delivered", "all", "causes", "spend", "setup", "overview", "changes"]);

/** The filters after "?" in a hash: keys and values decoded, empty values dropped, at most 20 keys of at most 200 characters. */
export function parseQuery(qs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(qs)) if (k && v && k.length <= 40 && v.length <= 200 && Object.keys(out).length < 20) out[k] = v;
  return out;
}
/** A hash with its filters: the path as given, then "?" and the non-empty values (none: the path alone). */
export function withQuery(path: string, q: Readonly<Record<string, string | null | undefined>>): string {
  const sp = new URLSearchParams(); for (const [k, v] of Object.entries(q)) if (v) sp.set(k, v);
  const s = sp.toString(); return s ? `${path.split("?")[0]}?${s}` : path.split("?")[0]!;
}
export function parse(hash: string): Route {
  const at = hash.indexOf("?"), r = parsePath(at < 0 ? hash : hash.slice(0, at)), q = at < 0 ? {} : parseQuery(hash.slice(at + 1));
  return Object.keys(q).length ? { ...r, query: q } : r;
}
function parsePath(hash: string): Route {
  const p = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if ((p[0] === "run" || p[0] === "runs") && p[1] && p[2]) return { view: "all", run: { source: p[1], run: p[2], section: isSection(p[3]) ? p[3] : "overview" } };
  if (p[0] === "work" && p[1]) return { view: "all", run: null, work: { id: p[1], section: isSection(p[2]) ? p[2] : "overview" } };
  if (p[0] === "settings") return { view: "setup", run: null }; // #743: #settings is the page's name since it became Settings
  if (p[0] === "change" && p[1]) return { view: "changes", run: null, change: { id: p[1], section: isChangeSection(p[2]) ? p[2] : "overview" } };
  if (p[0] === "org") return { view: "org", run: null, org: isOrgTab(p[1]) ? p[1] : "members" };
  // A repository name may hold a slash (owner/name): href.repo encodes it as one segment, and a hand-typed #repo/owner/name joins the rest.
  if (p[0] === "repo" && p[1]) return { view: "all", run: null, hub: "repo", repo: p.slice(1).join("/") };
  if (p[0] === "goal" && p[1]) return { view: "all", run: null, hub: "goals", goal: p[1] };
  if (HUB_SET.has(p[0] ?? "")) return { view: "all", run: null, hub: p[0] as HubPage };
  return { view: VIEW_SET.has(p[0] ?? "") ? (p[0] as View) : "needs", run: null };
}
export const href = {
  view: (v: View): string => `#${v}`,
  run: (source: string, run: string, section: RunSection = "overview"): string => `#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}${section === "overview" ? "" : `/${section}`}`,
  change: (id: string, section: ChangeSection = "overview"): string => `#change/${encodeURIComponent(id)}${section === "overview" ? "" : `/${section}`}`,
  work: (id: string, section: RunSection = "overview"): string => `#work/${encodeURIComponent(id)}${section === "overview" ? "" : `/${section}`}`,
  org: (tab: OrgTab = "members"): string => `#org/${tab}`,
  repo: (name: string): string => `#repo/${encodeURIComponent(name)}`,
  hub: (page: Exclude<HubPage, "repo">): string => `#${page}`,
  goal: (id: string): string => `#goal/${encodeURIComponent(id)}`,
};
/** Rewrites the current hash's filters, keeping its path (a list's filter bar calls this). */
export function setQuery(q: Readonly<Record<string, string | null | undefined>>): void { location.hash = withQuery(location.hash || "#", q); }
export function useRoute(): Route {
  const [r, set] = useState<Route>(() => parse(location.hash));
  useEffect(() => {
    const on = (): void => set(parse(location.hash));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return r;
}
