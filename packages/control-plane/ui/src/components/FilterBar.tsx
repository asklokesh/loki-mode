// Shared list filter bar (RELEASE C). New file: no component owns a filter bar; WorkList, Changes and Org each hand-roll their own. It draws one
// select per filter (and an optional text box), reads the current values from the hash query (router.ts parseQuery) and writes a change back to the
// hash (setQuery), so a filtered list survives a reload and can be linked. Pure in its props: the caller passes the values and the setter.
import { Icon } from "./Icon";

export interface FilterOption { value: string; label: string }
export interface FilterSpec { key: string; label: string; options: FilterOption[] }

/** Only the values a list may carry: keys the specs name (plus the text key), each kept as given. Pure. */
export function filterValues(specs: readonly FilterSpec[], query: Readonly<Record<string, string>> | undefined, textKey: string | null = null): Record<string, string> {
  const keys = new Set([...specs.map((s) => s.key), ...(textKey ? [textKey] : [])]), out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query ?? {})) if (keys.has(k) && v) out[k] = v;
  return out;
}

/** Since filter choices, as ISO dates computed from now (7, 30 and 90 days). Pure apart from the clock it is given. */
export function sinceOptions(now = Date.now()): FilterOption[] {
  return [7, 30, 90].map((d) => ({ value: new Date(now - d * 86_400_000).toISOString().slice(0, 10), label: `last ${d} days` }));
}

export function FilterBar({ specs, values, onChange, textKey = null, textLabel = "Search" }: {
  specs: readonly FilterSpec[]; values: Readonly<Record<string, string>>; onChange: (next: Record<string, string>) => void; textKey?: string | null; textLabel?: string;
}) {
  const set = (k: string, v: string): void => { const n = { ...values }; if (v) n[k] = v; else delete n[k]; onChange(n); };
  const active = Object.keys(values).filter((k) => values[k]);
  return (
    <div className="filter" role="group" aria-label="Filters">
      {specs.filter((s) => s.options.length > 0 || values[s.key]).map((s) => (
        <label key={s.key}>{s.label} <select value={values[s.key] ?? ""} onChange={(e) => set(s.key, e.target.value)} aria-label={`Filter by ${s.label.toLowerCase()}`}>
          <option value="">Any</option>
          {values[s.key] && !s.options.some((o) => o.value === values[s.key]) ? <option value={values[s.key]}>{values[s.key]}</option> : null}
          {s.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select></label>
      ))}
      {textKey ? <input type="search" className="lfind" style={{ margin: 0, width: 200, display: "inline-block", padding: "4px 12px" }} placeholder={textLabel} aria-label={textLabel} value={values[textKey] ?? ""} onChange={(e) => set(textKey, e.target.value)} /> : null}
      {active.length ? <button className="iconbtn" onClick={() => onChange({})} aria-label="Clear every filter" title="Clear every filter"><Icon id="x" /></button> : null}
    </div>
  );
}
