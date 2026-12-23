// "Search or do anything": a modal list of every place in the Hub, the actions that work from here, and a search of work and goals by title and issue.
// Opens on K and Cmd or Ctrl K (App.tsx). A native modal dialog keeps focus inside it; arrow keys move, Enter opens, Escape closes.
import { useEffect, useRef, useState } from "react";
import { getWork } from "../api";
import { workHref, workTitle } from "../lib/model";
import { href, montricsRows } from "../lib/router";
import { MENU } from "../lib/nav";
import { Dialog } from "./Controls";
import { Empty, Loading } from "./Status";
import { Icon } from "./Icon";

export interface PaletteAction { group: string; label: string; /** for a Keys row: the key (the Keys dialog of App.tsx lists them; the search does not) */ cli?: string; go: () => void; words?: string }

/** The parts of Connections behind an organisation switch: the name the server knows and the words a person reads. */
export const PARTS: readonly (readonly [string, string])[] = [
  ["backlog", "Backlog"], ["chat", "Chat"], ["signals", "Signals"], ["a2a", "Other agents"],
  ["choose_model", "Choose for me"], ["saved_env", "Environments"], ["footprint", "Overlapping work"], ["tools", "Company tools"], ["preview", "Preview pointing"],
  ["keep_up", "Changes kept up to date"], ["stations", "Your own steps"],
  ["events_out", "Events out"], ["numbers", "Numbers after release"],
];

/** The fixed entries: the six pages and their tabs, Start, and the theme switch. The pages come from MENU (lib/nav.ts), so the palette cannot list a page the menu lacks.
 *  org the People and Access tabs only for an admin with tenancy on. */
export function paletteActions(o: { repos: string[]; org?: boolean; onNew: () => void; onToggleTheme: () => void }): PaletteAction[] {
  const to = (h: string) => () => { location.hash = h; };
  const a: PaletteAction[] = [
    // One row for Start: the contract preview is a button inside it, so a second row that opened the same dialog was a duplicate.
    { group: "Do", label: "Start from an issue, a PRD or one line (it can show what Loki promises before spending)", go: o.onNew, words: "new start build fix dry run preflight check contract estimate" },
    { group: "Do", label: "Switch between light and dark", go: o.onToggleTheme, words: "theme dark light" },
  ];
  const words: Record<string, string> = { needs: "inbox waiting questions approvals approve holds queue answer", work: "runs list running delivered history all", repos: "repository repo issues pull request checks knowledge moves", deploys: "production staging preview rollback environments live", montrics: "numbers results money cost budget spend failures delivery delivered week measures", settings: "config providers about version connect runners people access" };
  for (const m of MENU) a.push({ group: "Go to", label: m.label, go: to(m.href), words: words[m.id] });
  const tabs: [string, string, string][] = [
    ["Running work", "#work/running", "running now"], ["Delivered work", "#work/delivered", "done finished merged verified"], ["Work history", "#work/history", "failed stopped closed seen"],
    ["Pull request checks", "#checks", "pull request verify check github merge"],
    ["Knowledge", "#knowledge", "facts sources stale repositories tracker documents"],
    ["Moves", "#moves", "transform modernize migrate slices equivalence cut over old system"],
    ["Spend", href.montrics(montricsRows("spent")), "money cost budget"], ["Why work was not delivered", href.montrics(montricsRows("not_delivered")), "causes failures"], ["Still standing after the merge", href.montrics(montricsRows("standing_known")), "scorecard outcomes stayed taken back"], ["Merged as delivered and stood", href.montrics(montricsRows("kept")), "kept settled edited reverted cost"],
    ["Connections", "#settings/connections", "outside parts test remove put back notice webhook email slack teams deploy database secrets code host model"], ["Runners", "#settings/runners", "machines fleet"], ["What is real today", "#settings/real", "features code only proven"], ["Get started", "#settings/start", "first run setup connect"],
  ];
  for (const [label, h, w] of tabs) a.push({ group: "Go to", label, go: to(h), words: w });
  for (const [name, label] of PARTS) a.push({ group: "Go to", label: `Settings: ${label}`, go: to(`#settings/connections?part=${name}`), words: "switch turn on off part connections" });
  if (o.org) { a.push({ group: "Go to", label: "People and roles", go: to("#settings/people"), words: "organisation admin members" }); a.push({ group: "Go to", label: "Access, endpoints and audit", go: to("#settings/access"), words: "endpoints retention tenants tokens audit export" }); }
  for (const [label, cli] of [["Move down and up the list", "j and k"], ["Open the row in focus", "Enter"], ["Back to the list from a piece of work", "Escape"], ["Open one tab of a piece of work", "1 to 4"], ["Start", "n"], ["Open this search", "/, Shift K or Ctrl K"], ["Show these keys", "?"]] as const)
    a.push({ group: "Keys", label, cli, go: () => undefined });
  for (const r of o.repos) a.push({ group: "Repositories", label: r, go: to(href.repo(r)), words: "repository repo" });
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

function useWorkHits(q: string): { hits: Hit[]; failed: boolean; pending?: boolean } {
  const [found, setFound] = useState<{ hits: Hit[]; failed: boolean; pending?: boolean }>({ hits: [], failed: false });
  const s = q.trim();
  useEffect(() => {
    if (!s) { setFound({ hits: [], failed: false }); return; }
    let alive = true;
    setFound((f) => ({ ...f, pending: true }));
    const t = setTimeout(() => { void findWork(s).then((r) => { if (alive) setFound(r); }); }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [s]);
  return found;
}
export function Palette({ open, onClose, actions }: { open: boolean; onClose: () => void; actions: PaletteAction[] }) {
  if (!open) return null;
  return <PaletteDialog onClose={onClose} actions={actions} />;
}

/** The dialog; search is the work search (a test hands in its own answer). Arrow keys move the focus down the list, Enter in the box opens the first. */
export function PaletteDialog({ onClose, actions, search = useWorkHits }: { onClose: () => void; actions: PaletteAction[]; search?: (q: string) => { hits: Hit[]; failed: boolean; pending?: boolean } }) {
  const inp = useRef<HTMLInputElement>(null), res = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const { hits, failed, pending } = search(q);
  useEffect(() => { inp.current?.focus(); }, []);
  const n = q.trim().toLowerCase();
  const found = (n ? actions.filter((a) => `${a.label} ${a.group} ${a.words ?? ""}`.toLowerCase().includes(n)) : actions).filter((a) => a.group !== "Keys");
  const order = [...new Set(found.map((a) => a.group))], rank = (a: PaletteAction): number => order.indexOf(a.group) * 2 + (n && a.label.toLowerCase().startsWith(n) ? 0 : 1); // in each group a page named by the typed letters comes before one that only mentions them
  const items: { group: string; label: string; right: string; run: () => void }[] = [
    ...hits.map((h) => ({ group: "Work", label: h.label, right: h.sub, run: () => { location.hash = h.open; } })),
    ...[...found].sort((x, y) => rank(x) - rank(y)).map((a) => ({ group: a.group, label: a.label, right: "", run: a.go })),
  ];
  const pick = (i: number): void => { const it = items[i]; if (!it) return; onClose(); it.run(); };
  const rows = (): HTMLElement[] => Array.from(res.current?.querySelectorAll<HTMLElement>("button.lk-row") ?? []);
  const onKey = (e: React.KeyboardEvent): void => {
    const list = rows(), at = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); list[Math.min(at + 1, list.length - 1)]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (at <= 0) inp.current?.focus(); else list[at - 1]?.focus(); }
    else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); pick(0); }
  };
  let last = "";
  return (
    <Dialog title="Search or do anything" onClose={onClose}>
      <div onKeyDown={onKey} data-testid="palette">
        <input ref={inp} className="lk-in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type what you want to do, or search work" type="search" enterKeyHint="search" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="Search or do anything" data-testid="palette-input" />
        <div ref={res} aria-label="Results" role="listbox" data-testid="palette-results">
          {failed ? <Empty icon="alert" title="The search did not answer">Try again.</Empty> : null}
          {pending && hits.length === 0 && items.length === 0 ? <Loading what="Searching work" rows={2} /> : null}
          {items.length === 0 && !failed && !pending ? <Empty icon="search" title="Nothing matches">Try fewer words.</Empty> : null}
          <div className="lk-rows">
            {items.map((it, i) => {
              const head = it.group !== last ? <h2 key={`g-${it.group}`}>{it.group}</h2> : null;
              last = it.group;
              return [head, (
                <button key={`i-${i}`} type="button" role="option" aria-selected={false} tabIndex={-1} className="lk-row" data-testid="palette-row" onClick={() => pick(i)}>
                  <Icon id="right" /><span className="lk-grow"><span className="lk-name lk-two2">{it.label}</span>{it.right ? <span className="lk-xs lk-f3">{it.right}</span> : null}</span>
                </button>
              )];
            })}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
