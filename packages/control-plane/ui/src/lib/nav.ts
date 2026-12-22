// The menu: six entries, in this order, and which one an address belongs to. No file owned this before; Shell draws it, the palette lists the same pages.
// A page is added only when no page can hold it (docs/dev/ui-rule.md).
import type { IconId } from "../components/Icon";
import type { Route } from "./router";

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
    case "goals": case "wide": return "work";
    default: return r.view === "needs" ? "needs" : "work";
  }
};
