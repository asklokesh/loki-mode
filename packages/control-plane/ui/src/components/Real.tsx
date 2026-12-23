// What is real today (Settings): which parts of the Hub and which documented features are released, what shows each one works (a real run, a test suite, or code
// only), and which are not built. The rows come from the CLI's evidence registry (lib/pages.ts REAL and REAL_FEATURES, read from loki-ts/src/cli/registry.ts FEATURES, #777).
// One table: part, state and what shows it. The basis and how the part is reached are in the row's panel. Static.
import { useState } from "react";
import { EVIDENCE_WORD, REAL, REAL_FEATURES, type RealRow } from "../lib/pages";
import { setQuery, useRoute } from "../lib/router";
import { PageHead, SidePanel, Fold } from "./Controls";
import { Icon, type IconId, type Tone } from "./Icon";
import { DataTable, FilterBar, type Column, type Group, usePhone } from "./Table";
import { Empty, FactList } from "./Status";

const STATE_MARK: Record<RealRow["state"], [IconId, Tone, string]> = { live: ["check", "ok", "Live"], prev: ["half", "warn", "Preview"], none: ["dash", "f3", "Not built"] };
const WORD = { live: "Live", prev: "Preview", none: "Not built" } as const;
type Line = RealRow & { id: string; section: string };
const SECTIONS: [string, readonly RealRow[]][] = [["Hub parts", REAL], ["Features in the release notes", REAL_FEATURES]];
const LINES: Line[] = SECTIONS.flatMap(([section, rows]) => rows.map((r, i) => ({ ...r, id: `${section}:${i}:${r.part}`, section })));
const shownBy = (r: RealRow): string => (r.state === "none" ? "Not built" : `${EVIDENCE_WORD[r.evidence][0]!.toUpperCase()}${EVIDENCE_WORD[r.evidence].slice(1)}`);

export function Real() {
  const route = useRoute(), open = route.query?.["open"] ?? null;
  const [find, setFind] = useState(""), [state, setState] = useState<string[]>([]), [shut, setShut] = useState<Record<string, boolean>>({ "Features in the release notes": true });
  const q = find.trim().toLowerCase();
  const rows = LINES.filter((r) => (!q || r.part.toLowerCase().includes(q)) && (!state.length || state.includes(r.state)));
  const groups: Group<Line>[] = SECTIONS.map(([section]) => { const rs = rows.filter((r) => r.section === section); return { id: section, label: section, count: rs.length, rows: rs, fold: { open: !shut[section] || !!q || state.length > 0, onToggle: () => setShut({ ...shut, [section]: !shut[section] }) } }; }).filter((g) => g.count > 0);
  const cols: Column<Line>[] = [
    { key: "part", label: "Part", cell: (r) => <span className="lk-cut">{r.part}</span> },
    { key: "state", label: "State", w: 130, cell: (r) => { const [icon, tone, word] = STATE_MARK[r.state]; return <span className="lk-mark"><Icon id={icon} tone={tone} />{word}</span>; } },
    { key: "by", label: "Shown by", w: 200, cell: (r) => shownBy(r) },
  ];
  const one = LINES.find((r) => r.id === open) ?? null;
  // under phone the list has no group heads to fold, so a shut section keeps its rows back behind a Fold
  const phone = usePhone(), folded = phone ? groups.filter((g) => g.fold && !g.fold.open).map((g) => g.id) : [];
  return (
    <>
      <PageHead title="What is real today" facts={<span>Each part says what shows it works: a real run, a test, or only the code.</span>} />
      <FilterBar search={{ value: find, onChange: setFind, placeholder: "Search in list" }}
        filters={[{ key: "state", label: "State", options: (Object.keys(WORD) as (keyof typeof WORD)[]).map((v) => ({ value: v, label: WORD[v] })), value: state, onChange: setState }]} />
      <DataTable label="What is real today" columns={cols} rows={rows} groups={groups.filter((g) => !folded.includes(g.id))} rowId={(r) => r.id} openId={open} onPeek={(r) => setQuery({ open: r.id })} flush
        summary={(r) => ({ icon: STATE_MARK[r.state][0], tone: STATE_MARK[r.state][1], title: r.part, facts: `${STATE_MARK[r.state][2]} · ${shownBy(r)}`, right: <Icon id="right" /> })}
        empty={<Empty icon="search" title="No part matches">Try fewer letters, or clear the state filter.</Empty>} />
      {phone && !q && !state.length ? groups.map((g) => <span key={g.id} className="lk-tap"><Fold label={g.label} count={g.count} open={g.fold!.open} onToggle={g.fold!.onToggle} /></span>) : null}
      {one ? (
        <SidePanel held title={one.part} onClose={() => setQuery({ open: null })} label={`${one.part}, details`}>
          <FactList rail items={[["State", STATE_MARK[one.state][2]], ["Shown by", shownBy(one)], ["Basis", one.basis], ["How it is reached", one.behind ? <code key="b">{one.behind}</code> : ""], ["Part of", one.section]]} />
          <p className="lk-f2 lk-sm">Live means released and on. Preview means released, off until you set its switch. Not built means not in this release.</p>
        </SidePanel>
      ) : null}
    </>
  );
}
