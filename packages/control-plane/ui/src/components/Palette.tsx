// "Search or do anything": a modal list of every place in the Hub, the actions that work from here, and a search of work by title and issue.
// Each entry shows the command that does the same from a terminal, where one exists in this tree. Opens on K and Cmd or Ctrl K (App.tsx).
// A native modal dialog keeps focus inside it; arrow keys move, Enter opens, Escape closes.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getWork } from "../api";
import { workHref, workTitle } from "../lib/model";
import { href, montricsRows } from "../lib/router";
import { MENU } from "../lib/nav";

export interface PaletteAction { group: string; label: string; cli: string; go: () => void; words?: string }

/** The fixed entries: the six pages and their tabs, Start, and the theme switch. The pages come from MENU (lib/nav.ts), so the palette cannot list a page the menu lacks.
 *  org the People and Access tabs only for an admin with tenancy on. */
export function paletteActions(o: { repos: string[]; org?: boolean; onNew: () => void; onToggleTheme: () => void }): PaletteAction[] {
  const to = (h: string) => () => { location.hash = h; };
  const a: PaletteAction[] = [
    // One row for Start: the contract preview is a button inside it, so a second row that opened the same dialog was a duplicate.
    { group: "Do", label: "Start work from an issue, a PRD or one line (it can show what Loki promises before spending)", cli: "loki start <input>", go: o.onNew, words: "new start build fix dry run preflight check contract estimate" },
    { group: "Do", label: "Switch between light and dark", cli: "", go: o.onToggleTheme, words: "theme dark light" },
  ];
  const words: Record<string, string> = { needs: "inbox waiting questions approvals approve holds queue answer", work: "runs list running delivered history all", repos: "repository repo issues pull request checks knowledge moves", deploys: "production staging preview rollback environments live", montrics: "numbers results money cost budget spend failures delivery delivered week measures", settings: "config providers about version connect runners people access" };
  const cli: Record<string, string> = { needs: "loki status", work: "loki status", repos: "", deploys: "loki deploy history", montrics: "loki metrics", settings: "" };
  for (const m of MENU) a.push({ group: "Go to", label: m.label, cli: cli[m.id] ?? "", go: to(m.href), words: words[m.id] });
  const tabs: [string, string, string, string][] = [
    ["Running work", "#work/running", "", "running now"], ["Delivered work", "#work/delivered", "", "done finished merged verified"], ["Work history", "#work/history", "", "failed stopped closed seen"],
    ["Pull request checks", "#checks", "loki verify-pr", "pull request verify check github merge"],
    ["Knowledge", "#knowledge", "loki knowledge sources", "facts sources stale repositories tracker documents"],
    ["Moves", "#moves", "loki modernize status", "transform modernize migrate slices equivalence cut over old system"],
    ["Spend", href.montrics(montricsRows("spent")), "loki cost", "money cost budget"], ["Why work was not delivered", href.montrics(montricsRows("not_delivered")), "loki improve", "causes failures"], ["Still standing after the merge", href.montrics(montricsRows("standing_known")), "", "scorecard outcomes stayed taken back"],
    ["Connections", "#settings/connections", "loki doctor --parts", "outside parts test remove put back notice webhook email slack teams deploy database secrets code host model"], ["Runners", "#settings/runners", "", "machines fleet"], ["What is real today", "#settings/real", "", "features code only proven"], ["Get started", "#settings/start", "", "first run setup connect"],
  ];
  for (const [label, h, c, w] of tabs) a.push({ group: "Go to", label, cli: c, go: to(h), words: w });
  if (o.org) { a.push({ group: "Go to", label: "People and roles", cli: "loki control tenancy help", go: to("#settings/people"), words: "organisation admin members" }); a.push({ group: "Go to", label: "Access, endpoints and audit", cli: "", go: to("#settings/access"), words: "endpoints retention tenants tokens audit export" }); }
  // The keys the list pages answer to, so a person can find them without reading the code.
  for (const [label, cli] of [["Move down and up the list", "j and k"], ["Open the row in focus", "Enter"], ["Back to the list from a piece of work", "Escape"], ["Open one tab of a piece of work", "1 to 4"], ["Start work", "n"], ["Open this search", "/, Shift K or Ctrl K"], ["Show these keys", "?"]] as const)
    a.push({ group: "Keys", label, cli, go: () => undefined });
  for (const r of o.repos) a.push({ group: "Repositories", label: r, cli: "", go: to(href.repo(r)), words: "repository repo" });
  return a;
}

export interface Hit { label: string; sub: string; open: string }
const MAX_HITS = 8;

/** Work matching q, from GET /v1/work. failed is true when the search did not answer, so that is said and never read as no match. */
export async function findWork(q: string, get: typeof getWork = getWork): Promise<{ hits: Hit[]; failed: boolean }> {
  try {
    const w = await get({ bucket: "all", q, limit: MAX_HITS });
    return { hits: w.work.slice(0, MAX_HITS).map((x) => ({ label: workTitle(x), sub: [x.issue_ref, `${x.attempts} attempt${x.attempts === 1 ? "" : "s"}`].filter(Boolean).join(" · "), open: workHref(x) })), failed: false };
  } catch { return { hits: [], failed: true }; }
}

function useWorkHits(q: string): { hits: Hit[]; failed: boolean } {
  const [found, setFound] = useState<{ hits: Hit[]; failed: boolean }>({ hits: [], failed: false });
  const s = q.trim();
  useEffect(() => {
    if (!s) { setFound({ hits: [], failed: false }); return; }
    let alive = true;
    const t = setTimeout(() => { void findWork(s).then((r) => { if (alive) setFound(r); }); }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [s]);
  return found;
}
export function Palette({ open, onClose, actions }: { open: boolean; onClose: () => void; actions: PaletteAction[] }) {
  if (!open) return null;
  return <PaletteDialog onClose={onClose} actions={actions} />;
}

/** The dialog; search is the work search (a test hands in its own answer). */
export function PaletteDialog({ onClose, actions, search = useWorkHits }: { onClose: () => void; actions: PaletteAction[]; search?: (q: string) => { hits: Hit[]; failed: boolean } }) {
  const dlg = useRef<HTMLDialogElement>(null), inp = useRef<HTMLInputElement>(null), res = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const { hits, failed } = search(q);
  // a layout effect: its clean-up closes the dialog while it is still on the page, so the browser gives the focus back to what opened it
  useLayoutEffect(() => {
    const d = dlg.current;
    if (d && !d.open) { try { d.showModal(); } catch { d.setAttribute("open", ""); } }
    inp.current?.focus();
    return () => { if (d?.open) d.close(); };
  }, []);
  const n = q.trim().toLowerCase();
  const found = n ? actions.filter((a) => `${a.label} ${a.cli} ${a.group} ${a.words ?? ""}`.toLowerCase().includes(n)) : actions;
  const order = [...new Set(found.map((a) => a.group))], rank = (a: PaletteAction): number => order.indexOf(a.group) * 2 + (n && a.label.toLowerCase().startsWith(n) ? 0 : 1); // in each group a page named by the typed letters comes before one that only mentions them
  const acts = found.filter((a) => a.group !== "Keys").sort((x, y) => rank(x) - rank(y)), keys = found.filter((a) => a.group === "Keys"); // the keys are text to read, not rows to choose
  const items: { group: string; label: string; right: string; run: () => void }[] = [
    ...hits.map((h) => ({ group: "Work", label: h.label, right: h.sub, run: () => { location.hash = h.open; } })),
    ...acts.map((a) => ({ group: a.group, label: a.label, right: a.cli, run: a.go })),
  ];
  const at = Math.min(sel, Math.max(0, items.length - 1));
  useEffect(() => { res.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" }); }, [at]);
  const pick = (i: number): void => { const it = items[i]; if (!it) return; onClose(); it.run(); };
  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel(Math.min(at + 1, items.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(Math.max(at - 1, 0)); }
    else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); pick(at); }
  };
  let last = "";
  return (
    <dialog ref={dlg} className="pal" aria-label="Search or do anything" onCancel={(e) => { e.preventDefault(); onClose(); }} onKeyDown={onKey}
      onClick={(e) => { if (e.target === dlg.current) onClose(); }}>
      <input ref={inp} value={q} onChange={(e) => { setQ(e.target.value); setSel(0); }} placeholder="Type what you want to do, or search work" autoComplete="off"
        aria-label="Search or do anything" role="combobox" aria-expanded="true" aria-controls="pal-res" aria-activedescendant={items.length ? `pal-${at}` : undefined} />
      <div className="res" id="pal-res" ref={res} role="listbox" aria-label="Results">
        {failed ? <div className="pgrp" role="alert">The search did not answer. Try again.</div> : null}
        {items.length === 0 && keys.length === 0 && !failed ? <div className="pgrp">Nothing matches. Try fewer words.</div> : items.map((it, i) => {
          const head = it.group !== last ? <div className="pgrp" key={`g-${it.group}`}>{it.group}</div> : null;
          last = it.group;
          return [head, (
            <button key={`i-${i}`} id={`pal-${i}`} data-i={i} role="option" tabIndex={-1} aria-selected={i === at} className={i === at ? "sel" : ""} onMouseMove={() => { if (i !== at) setSel(i); }} onClick={() => pick(i)}>
              <span>{it.label}</span>{it.right ? <span className={it.group === "Work" ? "sub" : "cli"}>{it.right}</span> : <span />}
            </button>
          )];
        })}
      </div>
      {keys.length > 0 ? <div className="pkeys"><div className="pgrp">Keys</div>{keys.map((k) => <div key={k.label} className="pkey"><span>{k.label}</span><span className="cli">{k.cli}</span></div>)}</div> : null}
    </dialog>
  );
}
