// Hash routes: #needs #running #delivered #all #causes #spend #setup (also #settings) and #run/<source>/<run>[/<section>] (section: promised, open, change, cost). #runs/<source>/<run> is the link the CLI prints (runPageUrl).
// Lane E1/E2: #overview, #changes, #change/<id>[/<section>] (section: runs, record) and #org[/<tab>] (tab: members, tokens, audit). Every older hash parses as before.
// Hub: #work/<change_id>[/<section>] (one piece of work, its latest attempt in full; route.work, view "all"), #repo/<name>, #runners, #get-started, #connect, #real. A Hub page sets route.hub (and route.repo for #repo); view stays a list view so every older consumer keeps working.
import { useEffect, useState } from "react";
import { isChangeSection, isOrgTab, isSection, type ChangeSection, type OrgTab, type RunSection, type View } from "./model";

export type HubPage = "repo" | "runners" | "get-started" | "connect" | "real";
export const HUB_TITLES: Record<HubPage, string> = { repo: "Repository", runners: "Runners", "get-started": "Get started", connect: "Deploy and connect", real: "What is real today" };
const HUB_SET = new Set<string>(["runners", "get-started", "connect", "real"]);

export type Route = { view: View; run: { source: string; run: string; section: RunSection } | null; change?: { id: string; section: ChangeSection } | null; work?: { id: string; section: RunSection } | null; org?: OrgTab; hub?: HubPage; repo?: string };
const VIEW_SET = new Set<string>(["needs", "running", "delivered", "all", "causes", "spend", "setup", "overview", "changes"]);

export function parse(hash: string): Route {
  const p = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if ((p[0] === "run" || p[0] === "runs") && p[1] && p[2]) return { view: "all", run: { source: p[1], run: p[2], section: isSection(p[3]) ? p[3] : "overview" } };
  if (p[0] === "work" && p[1]) return { view: "all", run: null, work: { id: p[1], section: isSection(p[2]) ? p[2] : "overview" } };
  if (p[0] === "settings") return { view: "setup", run: null }; // #743: #settings is the page's name since it became Settings
  if (p[0] === "change" && p[1]) return { view: "changes", run: null, change: { id: p[1], section: isChangeSection(p[2]) ? p[2] : "overview" } };
  if (p[0] === "org") return { view: "org", run: null, org: isOrgTab(p[1]) ? p[1] : "members" };
  // A repository name may hold a slash (owner/name): href.repo encodes it as one segment, and a hand-typed #repo/owner/name joins the rest.
  if (p[0] === "repo" && p[1]) return { view: "all", run: null, hub: "repo", repo: p.slice(1).join("/") };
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
};
export function useRoute(): Route {
  const [r, set] = useState<Route>(() => parse(location.hash));
  useEffect(() => {
    const on = (): void => set(parse(location.hash));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return r;
}
