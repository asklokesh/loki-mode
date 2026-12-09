// Hash routes: #needs #running #delivered #all #causes #spend #setup (also #settings) and #run/<source>/<run>[/<section>] (section: promised, open, change, cost). #runs/<source>/<run> is the link the CLI prints (runPageUrl).
// Lane E1/E2: #overview, #changes, #change/<id>[/<section>] (section: runs, record) and #org[/<tab>] (tab: members, tokens, audit). Every older hash parses as before.
import { useEffect, useState } from "react";
import { isChangeSection, isOrgTab, isSection, type ChangeSection, type OrgTab, type RunSection, type View } from "./model";

export type Route = { view: View; run: { source: string; run: string; section: RunSection } | null; change?: { id: string; section: ChangeSection } | null; org?: OrgTab };
const VIEW_SET = new Set<string>(["needs", "running", "delivered", "all", "causes", "spend", "setup", "overview", "changes"]);

export function parse(hash: string): Route {
  const p = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if ((p[0] === "run" || p[0] === "runs") && p[1] && p[2]) return { view: "all", run: { source: p[1], run: p[2], section: isSection(p[3]) ? p[3] : "overview" } };
  if (p[0] === "settings") return { view: "setup", run: null }; // #743: #settings is the page's name since it became Settings
  if (p[0] === "change" && p[1]) return { view: "changes", run: null, change: { id: p[1], section: isChangeSection(p[2]) ? p[2] : "overview" } };
  if (p[0] === "org") return { view: "org", run: null, org: isOrgTab(p[1]) ? p[1] : "members" };
  return { view: VIEW_SET.has(p[0] ?? "") ? (p[0] as View) : "needs", run: null };
}
export const href = {
  view: (v: View): string => `#${v}`,
  run: (source: string, run: string, section: RunSection = "overview"): string => `#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}${section === "overview" ? "" : `/${section}`}`,
  change: (id: string, section: ChangeSection = "overview"): string => `#change/${encodeURIComponent(id)}${section === "overview" ? "" : `/${section}`}`,
  org: (tab: OrgTab = "members"): string => `#org/${tab}`,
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
