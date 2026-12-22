// The work detail's pill tabs. New file: the tab bar is shared by the finished and running layouts of WorkDetail.tsx and owns only its markup.
// Every tab is a link (#work/<id>/<section>), so it can be opened in a new tab, sent to a colleague, and the back button works.

export interface RunTab { key: string; label: string; count?: string | number | null; hot?: boolean; href: string }

export function RunTabs({ tabs, active }: { tabs: RunTab[]; active: string }) {
  return (
    <>
    <nav className="tabs" aria-label="Sections of this work">
      {tabs.map((t, i) => {
        const count = t.count === null || t.count === undefined || t.count === "" ? null : <i className={t.hot ? "hot" : undefined}>{t.count}</i>;
        return <a key={t.key} href={t.href} aria-current={active === t.key ? "page" : undefined} title={`Press ${i + 1}`}>{t.label}{count}</a>;
      })}
    </nav>
    </>
  );
}
