// The menu: three entries, in this order, the links under More, and which one an address belongs to. No file owned this before; Shell draws it, the palette lists the same pages.
// A page is added only when no page can hold it (docs/dev/ui-rule.md). A saved view is a link into Work, not an entry.
import type { IconId } from "../components/Icon";
import type { SavedView } from "../api";
import { href, HUB_TITLES, WORK_STATES, type Route } from "./router";

export type MenuId = "home" | "work" | "repos";

export const MENU: readonly { id: MenuId; label: string; href: string; icon: IconId }[] = [
  { id: "home", label: "Home", href: "#home", icon: "home" },
  { id: "work", label: "Work", href: "#work", icon: "work" },
  { id: "repos", label: "Repositories", href: "#repos", icon: "repo" },
];
/** The pages under More. */
export const MORE_LINKS: readonly { label: string; href: string; icon: IconId }[] = [
  { label: "Montrics", href: "#montrics", icon: "chart" },
  { label: "Live", href: "#live", icon: "ship" },
  { label: "Settings", href: "#settings", icon: "gear" },
];

/** The entry an address is marked under, or "more". A piece of work, a run, a goal and a wide change belong to Work; a repository and the four pages over all repositories to Repositories. */
export const menuOf = (r: Route): MenuId | "more" => {
  if (r.run || r.work || r.goal) return "work";
  switch (r.hub) {
    case "home": return "home";
    case "repos": case "holes": case "repo": case "checks": case "knowledge": case "moves": return "repos";
    case "deploys": case "montrics": case "settings": case "runners": case "setup": case "connect": return "more";
    case "goals": case "wide": return "work";
    default: return r.view === "needs" ? "home" : "work";
  }
};

/** The phone bar: two places, then New work and More (rule 13). */
export const PHONE: readonly MenuId[] = ["home", "work"];
export const entryOf = (id: MenuId): (typeof MENU)[number] => MENU.find((m) => m.id === id)!;

/** A saved view is an address of Work with a name: a person's own (GET /v1/views?page=work). Its query is the state and the filters of WORK_QUERY_KEYS. */
export type ViewLink = { label: string; href: string; icon: IconId };
export const viewLink = (v: Pick<SavedView, "name" | "query">): ViewLink => {
  const { state, ...rest } = Object.fromEntries(Object.entries(v.query).filter((e): e is [string, string] => typeof e[1] === "string"));
  const name = state === "done" ? "delivered" : WORK_STATES.find((s) => s === state) ?? "all";
  return { label: v.name, href: href.state(name, rest), icon: "save" };
};

/** One part of the breadcrumbs: its words, and where it leads (the last part leads nowhere). */
export type Crumb = { label: string; href?: string };
/** Where you are, for an address that is under another: a piece of work, a run or a goal under Work, a repository under Repositories. The page knows the repository
 *  and the title of the one thing it shows, so it passes them. A page of the menu itself returns null: its title stands alone in the top bar. */
export const crumbsOf = (r: Route, tail: { repo?: string | null; title?: string | null } = {}): readonly Crumb[] | null => {
  const last = (fallback: string): Crumb => ({ label: tail.title || fallback });
  if (r.run || r.work || r.goal) return [{ label: "Work", href: "#work" }, ...(tail.repo ? [{ label: tail.repo.split("/").pop()!, href: href.repo(tail.repo) }] : []), last(r.goal ? "Goal" : "One piece of work")];
  if (r.hub === "repo" && r.repo) return [{ label: "Repositories", href: "#repos" }, { label: r.repo }];
  if (r.hub === "checks" || r.hub === "knowledge" || r.hub === "moves" || r.hub === "holes") return [{ label: "Repositories", href: "#repos" }, { label: HUB_TITLES[r.hub] }];
  return null;
};
