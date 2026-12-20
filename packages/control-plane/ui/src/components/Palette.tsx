// "Search or do anything": a modal list of every place in the Hub, the actions that work from here, and a search of work by title and issue.
// Each entry shows the command that does the same from a terminal, where one exists in this tree. Opens on K and Cmd or Ctrl K (App.tsx).
// A native modal dialog keeps focus inside it; arrow keys move, Enter opens, Escape closes.
import { useEffect, useMemo, useRef, useState } from "react";
import { getWork, notServed, type RunRow } from "../api";
import { groupRuns, repoName, runTitle, workHref } from "../lib/model";
import { href } from "../lib/router";

export interface PaletteAction { group: string; label: string; cli: string; go: () => void; words?: string }

/** The fixed entries: every view the shell reaches, plus New work and the theme switch. org adds Organisation only when tenancy is on. */
export function paletteActions(o: { repos: string[]; org: boolean; onNew: () => void; onToggleTheme: () => void }): PaletteAction[] {
  const to = (h: string) => () => { location.hash = h; };
  const a: PaletteAction[] = [
    // One row for New work: the contract preview is a button inside it, so a second row that opened the same dialog was a duplicate.
    { group: "Do", label: "Start new work from an issue, a PRD or one line (it can show the contract before spending)", cli: "loki start <input>", go: o.onNew, words: "new start build fix dry run preflight check contract estimate" },
    { group: "Do", label: "Switch between light and dark", cli: "", go: o.onToggleTheme, words: "theme dark light" },
    { group: "Go to", label: "Needs you", cli: "loki status", go: to(href.view("needs")), words: "inbox waiting" },
    { group: "Go to", label: "Running", cli: "loki status", go: to(href.view("running")) },
    { group: "Go to", label: "Delivered", cli: "", go: to(href.view("delivered")), words: "done finished" },
    { group: "Go to", label: "All work", cli: "", go: to(href.view("all")), words: "runs list" },
    { group: "Go to", label: "Pull request checks", cli: "loki verify-pr", go: to(href.hub("checks")), words: "pull request verify check github merge" },
    { group: "Go to", label: "Goals", cli: "loki status", go: to(href.hub("goals")), words: "goal long program parts plan" },
    { group: "Go to", label: "Changes", cli: "", go: to(href.view("overview")), words: "changes overview deployed approvals decisions" },
    { group: "Go to", label: "Runners", cli: "", go: to(href.hub("runners")), words: "machines fleet" },
    { group: "Go to", label: "Spend and results", cli: "loki cost", go: to(href.view("spend")), words: "money cost budget" },
    { group: "Go to", label: "Why runs fail", cli: "loki improve", go: to(href.view("causes")), words: "causes failures" },
    { group: "Go to", label: "Get started", cli: "loki doctor", go: to(href.hub("get-started")), words: "setup help learn" },
    { group: "Go to", label: "Deploy and connect", cli: "loki control serve", go: to(href.hub("connect")), words: "hub install deploy" },
    { group: "Go to", label: "What is real today", cli: "", go: to(href.hub("real")), words: "status built preview" },
    { group: "Go to", label: "Settings", cli: "", go: to(href.view("setup")), words: "settings config providers" },
  ];
  if (o.org) a.push({ group: "Go to", label: "Organisation", cli: "loki control tenancy help", go: to(href.org()), words: "members tokens audit" });
  for (const r of o.repos) a.push({ group: "Repositories", label: r, cli: "", go: to(href.repo(r)), words: "repository repo" });
  return a;
}

interface Hit { label: string; sub: string; open: string }
const MAX_HITS = 8;

/** Work matching q, from GET /v1/work when this service serves it, else from the runs already loaded (grouped the same way as the list). */
function useWorkHits(q: string, runs: readonly RunRow[]): Hit[] {
  const [server, setServer] = useState<Hit[] | null>(null);
  const [served, setServed] = useState(true);
  const s = q.trim();
  useEffect(() => {
    if (!s || !served) { setServer(null); return; }
    let alive = true;
    const t = setTimeout(() => {
      getWork({ bucket: "all", q: s }).then((w) => {
        if (alive) setServer(w.work.slice(0, MAX_HITS).map((x) => ({ label: x.title, sub: [x.issue_ref, `${x.attempts} attempt${x.attempts === 1 ? "" : "s"}`].filter(Boolean).join(" · "), open: workHref(x) })));
      }).catch((e: unknown) => { if (!alive) return; if (notServed(e)) setServed(false); setServer(null); });
    }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [s, served]);
  const local = useMemo(() => {
    if (!s) return [];
    const n = s.toLowerCase();
    return groupRuns(runs).filter((g) => `${runTitle(g.latest)} ${g.latest.issue_ref ?? ""} ${repoName(g.latest)}`.toLowerCase().includes(n)).slice(0, MAX_HITS)
      .map((g) => ({ label: runTitle(g.latest), sub: [g.latest.issue_ref ?? repoName(g.latest), `${g.earlier.length + 1} attempt${g.earlier.length ? "s" : ""}`].join(" · "), open: href.run(g.latest.source_id, g.latest.run_id) }));
  }, [s, runs]);
  return server ?? local;
}

export function Palette({ open, onClose, actions, runs }: { open: boolean; onClose: () => void; actions: PaletteAction[]; runs: readonly RunRow[] }) {
  if (!open) return null;
  return <PaletteDialog onClose={onClose} actions={actions} runs={runs} />;
}

function PaletteDialog({ onClose, actions, runs }: { onClose: () => void; actions: PaletteAction[]; runs: readonly RunRow[] }) {
  const dlg = useRef<HTMLDialogElement>(null), inp = useRef<HTMLInputElement>(null), res = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const hits = useWorkHits(q, runs);
  useEffect(() => {
    const d = dlg.current;
    if (d && !d.open) { try { d.showModal(); } catch { d.setAttribute("open", ""); } }
    inp.current?.focus();
    return () => { if (d?.open) d.close(); };
  }, []);
  const n = q.trim().toLowerCase();
  const acts = n ? actions.filter((a) => `${a.label} ${a.cli} ${a.group} ${a.words ?? ""}`.toLowerCase().includes(n)) : actions;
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
        {items.length === 0 ? <div className="pgrp">Nothing matches. Try fewer words.</div> : items.map((it, i) => {
          const head = it.group !== last ? <div className="pgrp" key={`g-${it.group}`}>{it.group}</div> : null;
          last = it.group;
          return [head, (
            <button key={`i-${i}`} id={`pal-${i}`} data-i={i} role="option" tabIndex={-1} aria-selected={i === at} className={i === at ? "sel" : ""} onMouseMove={() => { if (i !== at) setSel(i); }} onClick={() => pick(i)}>
              <span>{it.label}</span>{it.right ? <span className={it.group === "Work" ? "sub" : "cli"}>{it.right}</span> : <span />}
            </button>
          )];
        })}
      </div>
    </dialog>
  );
}
