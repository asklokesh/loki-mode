// The work detail's pill tabs. New file: the tab bar is shared by the finished and running layouts of WorkDetail.tsx and owns only its markup.
// A tab with an address (#run/<source>/<run>/<section>) is a link, so it can be opened in a new tab and the back button works; Proof and Attempts
// have no address in the router yet, so they are buttons that switch the view in place.

export interface RunTab { key: string; label: string; count?: string | number | null; hot?: boolean; href?: string }

export function RunTabs({ tabs, active, onPick }: { tabs: RunTab[]; active: string; onPick: (key: string) => void }) {
  const linked = tabs.filter((t) => t.href); // the digit keys in App.tsx open the nth linked tab
  return (
    <nav className="tabs" aria-label="Sections of this work">
      {tabs.map((t) => {
        const count = t.count === null || t.count === undefined || t.count === "" ? null : <i className={t.hot ? "hot" : undefined}>{t.count}</i>;
        return t.href
          ? <a key={t.key} href={t.href} aria-current={active === t.key ? "page" : undefined} title={`Press ${linked.indexOf(t) + 1}`} onClick={() => onPick(t.key)}>{t.label}{count}</a>
          : <button key={t.key} type="button" aria-current={active === t.key ? "page" : undefined} onClick={() => onPick(t.key)}>{t.label}{count}</button>;
      })}
    </nav>
  );
}
