// "Search or do anything": a modal list of every place in the Hub, the actions that work from here, and a search of work and goals by title and issue.
// Opens on K and Cmd or Ctrl K (App.tsx). A native modal dialog keeps focus inside it; arrow keys move, Enter opens, Escape closes.
import { PARTS } from "../lib/switches";
import { useEffect, useId, useRef, useState } from "react";
import { getWork } from "../api";
import { workHref, workTitle } from "../lib/model";
import { href, montricsRows } from "../lib/router";
import { MENU, MORE_LINKS } from "../lib/nav";
import { Button, Dialog } from "./Controls";
import { NEW_WORK } from "./Shell";
import { Empty, Loading } from "./Status";
import { Icon, type IconId } from "./Icon";

export interface PaletteAction { group: string; label: string; icon?: IconId; /** for a Keys row: the key (the Keys dialog of App.tsx lists them; the search does not) */ cli?: string; go: () => void; words?: string }


/** The fixed entries: the pages and their parts, New work, Stop everything and the theme switch. The pages come from MENU and MORE_LINKS (lib/nav.ts), so the palette cannot list a page the menu lacks.
 *  org the People and Access parts only for an admin with tenancy on. onStop only for a viewer who may stop everything. */
export function paletteActions(o: { repos: string[]; org?: boolean; onNew: () => void; onToggleTheme: () => void; onStop?: () => void }): PaletteAction[] {
  const to = (h: string) => () => { location.hash = h; };
  const a: PaletteAction[] = [
    // One row for Start: the contract preview is a button inside it, so a second row that opened the same dialog was a duplicate.
    { group: "Do", icon: "plus", label: `${NEW_WORK}: an issue, a PRD or one line`, go: o.onNew, words: "new start build fix dry run preflight check contract estimate preview promises spending" },
    { group: "Do", icon: "sun", label: "Switch between light and dark", go: o.onToggleTheme, words: "theme dark light" },
  ];
  if (o.onStop) a.push({ group: "Do", icon: "stop", label: "Stop everything", go: o.onStop, words: "halt kill switch pause runs" });
  const words: Record<string, string> = { Home: "inbox needs you waiting questions approvals approve holds queue answer first run setup get started", Work: "runs list running delivered done history all", Repositories: "repository repo issues pull request checks knowledge moves", Live: "deploys production staging preview rollback environments", Metrics: "montrics numbers results money cost budget spend failures delivery delivered week measures", Settings: "config providers about version connect runners people access" };
  for (const m of [...MENU, ...MORE_LINKS]) a.push({ group: "Go to", label: m.label, icon: m.icon, go: to(m.href), words: words[m.label] });
  const tabs: [string, string, string][] = [
    ["Running work", href.state("running"), "running now"], ["Done work", href.state("delivered"), "delivered finished merged verified"], ["Closed work", href.state("history"), "history failed stopped closed seen"],
    ["Pull request checks", href.hub("checks"), "pull request verify check github merge"],
    ["Knowledge", href.hub("knowledge"), "facts sources stale repositories tracker documents"],
    ["Moves", href.hub("moves"), "transform modernize migrate slices equivalence cut over old system"],
    ["Known holes", href.hub("holes"), "security gaps weaknesses"],
    ["Spend", href.montrics(montricsRows("spent")), "money cost budget"], ["Why work was not delivered", href.montrics(montricsRows("not_delivered")), "causes failures"], ["Still standing after the merge", href.montrics(montricsRows("standing_known")), "scorecard outcomes stayed taken back"], ["Kept: reviewed or checked, and stood", href.montrics(montricsRows("kept")), "kept settled edited reverted cost"],
    ["Connections", href.settings("connections"), "outside systems parts test remove put back notice webhook email slack teams deploy database secrets code host model"], ["Runners", href.settings("runners"), "machines fleet"], ["What is real today", href.settings("about"), "features code only proven"], ["Audit log", href.settings("audit"), "audit export records who did what"],
  ];
  for (const [label, h, w] of tabs) a.push({ group: "Go to", label, go: to(h), words: w });
  for (const [name, label] of PARTS) a.push({ group: "Go to", label: `Settings: ${label}`, go: to(`#settings/connections?part=${name}`), words: "switch turn on off part connections" });
  if (o.org) { a.push({ group: "Go to", label: "People and roles", go: to("#settings/people"), words: "organisation admin members" }); a.push({ group: "Go to", label: "Access and endpoints", go: to("#settings/access"), words: "endpoints retention tenants tokens" }); }
  for (const [label, cli] of [["Move down and up the list", "j and k"], ["Open the row in focus", "Enter"], ["Back to the list from a piece of work", "Escape"], ["Open one tab of a piece of work", "1 to 3"], [NEW_WORK, "n"], ["Open this search", "/, Shift K or Ctrl K"], ["Show these keys", "?"]] as const)
    a.push({ group: "Keys", label, cli, go: () => undefined });
  for (const r of o.repos) a.push({ group: "Repositories", label: r, icon: "repo", go: to(href.repo(r)), words: "repository repo" });
  return a;
}

export interface Hit { label: string; sub: string; open: string }
const MAX_HITS = 8;

/** Work and goals matching q, from GET /v1/work (a goal is found by its words, so a long goal answers a short word). failed is true when the search did not answer, so that is said and never read as no match. */
export async function findWork(q: string, get: typeof getWork = getWork): Promise<{ hits: Hit[]; failed: boolean }> {
  try {
    const w = await get({ bucket: "all", q, limit: MAX_HITS });
    const goals: Hit[] = (w.goals ?? []).map((g) => ({ label: g.goal, sub: "Goal", open: href.goal(g.program_id) }));
    const work: Hit[] = w.work.map((x) => ({ label: workTitle(x), sub: [x.issue_ref, `${x.attempts} attempt${x.attempts === 1 ? "" : "s"}`].filter(Boolean).join(" · "), open: workHref(x) }));
    return { hits: [...goals, ...work].slice(0, MAX_HITS), failed: false };
  } catch { return { hits: [], failed: true }; }
}

function useWorkHits(q: string): { hits: Hit[]; failed: boolean; pending?: boolean; retry?: () => void } {
  const [found, setFound] = useState<{ query: string; hits: Hit[]; failed: boolean } | null>(null);
  const [attempt, refresh] = useState(0);
  const s = q.trim();
  useEffect(() => {
    setFound(null);
    if (!s) return;
    let alive = true;
    const t = setTimeout(() => { void findWork(s).then((r) => { if (alive) setFound({ ...r, query: s }); }); }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [s, attempt]);
  return found?.query === s ? { ...found, retry: () => { setFound(null); refresh((a) => a + 1); } } : { hits: [], failed: false, pending: !!s };
}
export function Palette({ open, onClose, actions }: { open: boolean; onClose: () => void; actions: PaletteAction[] }) {
  if (!open) return null;
  return <PaletteDialog onClose={onClose} actions={actions} />;
}

/** The dialog; search is the work search (a test hands in its own answer). Arrows move the selection without taking focus from the input. A late reply must never replace a selected action. */
export function PaletteDialog({ onClose, actions, search = useWorkHits }: { onClose: () => void; actions: PaletteAction[]; search?: (q: string) => { hits: Hit[]; failed: boolean; pending?: boolean; retry?: () => void } }) {
  const inp = useRef<HTMLInputElement>(null), res = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState(""), [selected, select] = useState(""), id = useId();
  const { hits, failed, pending, retry } = search(q);
  useEffect(() => { inp.current?.focus(); }, []);
  const n = q.trim().toLowerCase();
  const found = (n ? actions.filter((a) => `${a.label} ${a.group} ${a.words ?? ""}`.toLowerCase().includes(n)) : actions).filter((a) => a.group !== "Keys");
  const order = [...new Set(found.map((a) => a.group))], rank = (a: PaletteAction): number => order.indexOf(a.group) * 2 + (n && a.label.toLowerCase().startsWith(n) ? 0 : 1); // in each group a page named by the typed letters comes before one that only mentions them
  const items: { key: string; group: string; label: string; icon: IconId; right: string; run: () => void }[] = [
    ...(n && !failed && !pending ? hits : []).map((h) => ({ key: h.open, group: "Work", icon: "work" as const, label: h.label, right: h.sub, run: () => { location.hash = h.open; } })),
    ...[...found].sort((x, y) => rank(x) - rank(y)).map((a) => ({ key: a.group + "/" + a.label, group: a.group, icon: a.icon ?? "right", label: a.label, right: "", run: a.go })),
  ];
  const pick = (i: number): void => { const it = items[i]; if (!it) return; onClose(); it.run(); };
  const index = selected ? items.findIndex((it) => it.key === selected) : pending || !items.length ? -1 : 0;
  const active = index >= 0 ? id + index : undefined;
  useEffect(() => {
    if (selected) res.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    else if (res.current) res.current.scrollTop = 0;
  }, [index, selected, q]);
  const onKey = (e: React.KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? index + 1 : index < 0 ? items.length - 1 : index - 1;
      select(items[Math.max(0, Math.min(next, items.length - 1))]?.key ?? "");
    } else if (e.key === "Enter") { e.preventDefault(); pick(index); }
  };
  const groups: { label: string; start: number; rows: typeof items }[] = [];
  items.forEach((it, i) => {
    const last = groups.at(-1);
    if (last?.label === it.group) last.rows.push(it);
    else groups.push({ label: it.group, start: i, rows: [it] });
  });
  return (
    <Dialog title="Search or do anything" onClose={onClose}>
      <div className="lk-view" data-testid="palette">
        <input ref={inp} onKeyDown={onKey} role="combobox" aria-autocomplete="list" aria-expanded={!!items.length} aria-controls={id} aria-activedescendant={active} className="lk-in" value={q} onChange={(e) => { setQ(e.target.value); select(""); }} placeholder="Search work, repositories and actions" type="text" enterKeyHint="search" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="Search or do anything" data-testid="palette-input" />
        <div className="lk-line lk-sm lk-f2 lk-search-meta">
          <span role="status" aria-atomic="true">{pending ? "Searching work..." : failed
            ? (items.length ? "Work search unavailable. Other matches shown." : "Work search unavailable.")
            : items.length ? `${items.length} ${items.length === 1 ? "match" : "matches"}` : "No matches"}</span>
          {failed && retry ? <Button onClick={() => { select(""); retry(); inp.current?.focus(); }}>Retry search</Button> : null}
          {q ? <Button kind="quiet" onClick={() => { setQ(""); select(""); inp.current?.focus(); }}>Clear search</Button> : null}
        </div>
        <div ref={res} className="lk-scroll" data-testid="palette-results">
          {pending && items.length === 0 ? <Loading what="Searching work" rows={2} /> : null}
          {items.length === 0 && !failed && !pending ? <Empty icon="search" title="Try fewer words">Search a repository name, work title or action.</Empty> : null}
          <div className="lk-rows" role="listbox" aria-label="Results" id={id} aria-busy={!!pending} hidden={!items.length} tabIndex={-1}>
            {groups.map(({ label, start, rows }) => (
              <div role="group" aria-label={label} key={label}>
                <h2 aria-hidden="true">{label}</h2>
                {rows.map((it, offset) => (
                  <button key={it.key} id={id + (start + offset)} type="button" role="option" aria-selected={index === start + offset} tabIndex={-1} className="lk-row lk-row1" onMouseDown={(e) => e.preventDefault()} data-testid="palette-row" onClick={() => pick(start + offset)}>
                    <Icon id={it.icon} /><span className="lk-row1-t">{it.label}</span>{it.right ? <span className="lk-row1-m">{it.right}</span> : null}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
