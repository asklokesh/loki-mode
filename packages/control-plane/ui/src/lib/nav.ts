// The menu: six entries, in this order, and which one an address belongs to. No file owned this before; Shell draws it, the palette lists the same pages.
// A page is added only when no page can hold it (docs/dev/ui-rule.md). Saved views and recent repositories in the side bar are links into Work and Repositories, not entries.
import type { IconId } from "../components/Icon";
import { href, HUB_TITLES, type Route } from "./router";

export type MenuId = "needs" | "work" | "repos" | "deploys" | "montrics" | "settings";

export const MENU: readonly { id: MenuId; label: string; href: string; icon: IconId }[] = [
  { id: "needs", label: "Needs you", href: "#needs", icon: "inbox" },
  { id: "work", label: "Work", href: "#work", icon: "all" },
  { id: "repos", label: "Repositories", href: "#repos", icon: "repo" },
  { id: "deploys", label: "Deploys", href: "#deploys", icon: "arrow" },
  { id: "montrics", label: "Montrics", href: "#montrics", icon: "chart" },
  { id: "settings", label: "Settings", href: "#settings", icon: "gear" },
];

/** The entry an address is marked under. A piece of work, a run and a goal belong to Work; Pull request checks, Knowledge and Moves belong to Repositories. */
export const menuOf = (r: Route): MenuId => {
  if (r.run || r.work || r.goal) return "work";
  switch (r.hub) {
    case "needs": return "needs";
    case "repos": case "repo": case "checks": case "knowledge": case "moves": return "repos";
    case "deploys": return "deploys";
    case "montrics": return "montrics";
    case "settings": case "runners": return "settings";
    case "goals": return "work";
    default: return r.view === "needs" ? "needs" : "work";
  }
};

/** The phone bar: four places. The rest are under More (rule 13). */
export const PHONE: readonly MenuId[] = ["needs", "work", "deploys"];
export const MORE: readonly MenuId[] = ["repos", "montrics", "settings"];
export const entryOf = (id: MenuId): (typeof MENU)[number] => MENU.find((m) => m.id === id)!;

/** A saved view is an address of Work with a name. Until a person saves their own (the server keeps them per person), these three ship. */
export type SavedView = { id: string; label: string; href: string };
export const DEFAULT_VIEWS: readonly SavedView[] = [
  { id: "mine", label: "Mine", href: href.state("all", { person: "me" }) },
  { id: "ready", label: "Ready to merge", href: href.state("ready") },
  { id: "running", label: "Running", href: href.state("running") },
];

/** One part of the breadcrumbs: its words, and where it leads (the last part leads nowhere). */
export type Crumb = { label: string; href?: string };
/** Where you are, for an address that is under another: a piece of work, a run or a goal under Work, a repository under Repositories. The page knows the repository
 *  and the title of the one thing it shows, so it passes them. A page of the menu itself returns null: its title stands alone in the top bar. */
export const crumbsOf = (r: Route, tail: { repo?: string | null; title?: string | null } = {}): readonly Crumb[] | null => {
  const last = (fallback: string): Crumb => ({ label: tail.title || fallback });
  if (r.run || r.work || r.goal) return [{ label: "Work", href: "#work" }, ...(tail.repo ? [{ label: tail.repo, href: href.repo(tail.repo) }] : []), last(r.goal ? "Goal" : "One piece of work")];
  if (r.hub === "repo" && r.repo) return [{ label: "Repositories", href: "#repos" }, { label: r.repo }];
  if (r.hub === "checks" || r.hub === "knowledge" || r.hub === "moves") return [{ label: "Repositories", href: "#repos" }, { label: HUB_TITLES[r.hub] }];
  return null;
};
