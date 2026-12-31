// The versions each repository is on and the rules that stand. New file: no screen part shows this.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { addRule, getEstate, removeRule, startRule, type EstateAnswer, type EstateRow, type EstateRule } from "../lib/estate";
import { Button, TextField, Tip } from "./Controls";
import { Empty, Loading, Note, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";
import { ago } from "../lib/model";

declare module "../lib/estate" {
  /** The repositories behind the three counts, only those this sign-in sees; absent on an older server. */
  interface EstateRule { names?: { yes: string[]; no: string[]; not_read: string[] } }
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Which repositories fell out of a rule since its last start. The row holds only how many; the names stand under the table. */
const fellSay = (fell: readonly string[]): string =>
  `${fell.length} ${fell.length === 1 ? "repository" : "repositories"} stopped meeting this rule since it was last started: ${fell.join(", ")}.`;

/** What a repository's row says beside its versions: none read, a reading that failed, and parts not read. */
export const readSay = (r: EstateRow): string[] => [
  ...(r.facts.length ? [] : ["no version read"]),
  ...(r.failed ? ["The last reading of this repository failed."] : []),
  ...(r.not_read ? [`Not read: ${r.not_read}`] : []),
];

/** A person's Start that did not open its change. A start the rule made itself is already said by `alone`. */
export const startSay = (r: EstateRule): string | null => {
  const s = r.started;
  if (!s || r.alone || s.state === "started") return null;
  const what = s.state === "claimed" ? "did not finish" : s.state === "refused" ? "was refused" : "failed";
  return `The last start, by ${s.by}, ${what}${s.note ? `: ${s.note.replace(/\.$/, "")}` : ""}.`;
};

export function Estate() {
  const [data, setData] = useState<EstateAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [filter, setFilter] = useState(""), [asking, setAsking] = useState<string | null>(null), [key, setKey] = useState(""), [version, setVersion] = useState("");
  const load = useCallback(() => { setErr(null); getEstate().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<EstateAnswer>) => void p.then((a) => { setData(a); setSaid({ ok: true, text: a.say }); }, (e) => setSaid({ ok: false, text: why(e) }));
  if (err) return <Unread what="The versions could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the versions" />;
  // The button shows the words and the repositories first; the second press is the yes to that text.
  const starting = data.rules.find((r) => r.id === asking);
  const acts = (r: EstateRule) => <span className="lk-line">{r.started?.wide_id ? <a className="lk-tap" href={`#wide/${r.started.wide_id}`}>Change started</a> : null}{r.can?.start ? <Button small className="lk-tap" onClick={() => setAsking(r.id)}>Start this change</Button> : null}{data.can.rule ? <Button small className="lk-tap" onClick={() => change(removeRule(r.id))}>Remove</Button> : null}</span>;
  const rules: Column<EstateRule>[] = [
    { key: "rule", label: "Rule", cell: (r) => <span><Tip text={`Written by ${r.by}`}><span className="lk-long">{r.key} at least {r.version}</span></Tip>{r.fell?.length ? <><br /><span className="lk-f2 lk-sm">{r.fell.length} fell below since the last start</span></> : null}</span> },
    { key: "yes", label: "Meets it", num: true, cell: (r) => r.yes },
    { key: "no", label: "Below it", num: true, cell: (r) => r.no },
    { key: "not_read", label: "Not read", num: true, cell: (r) => r.not_read },
    { key: "act", label: "", cell: (r) => acts(r) },
  ];
  const want = filter.trim().toLowerCase();
  const rows = data.rows.map((r) => ({ ...r, facts: r.repo.toLowerCase().includes(want) ? r.facts :
    r.facts.filter((f) => `${f.key} ${f.value}`.toLowerCase().includes(want)) })).filter((r) => r.facts.length > 0 || r.repo.toLowerCase().includes(want));
  const repos: Column<EstateRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => <span className="lk-long">{r.repo}</span> },
    { key: "facts", label: "Versions", cell: (r) => <span>{r.facts.map((f) => <span key={f.key}><Tip text={`From ${f.evidence}`}><span className="lk-long">{f.key} {f.value}</span></Tip><br /></span>)}{readSay(r).map((s) => <span key={s} className="lk-long lk-f2">{s}<br /></span>)}</span> },
    { key: "at", label: "Read", w: 120, cell: (r) => <Time at={r.at} /> },
  ];
  return (
    <section className="lk-sect">
      <h2>Versions</h2>
      <p>{data.say}</p>
      <p className="lk-f2">The table shows recorded version evidence for repositories visible to this sign-in. Check the evidence source before starting a change.</p>
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
      {data.rules.length > 0 ? <DataTable label="Rules" columns={rules} rows={data.rules} rowId={(r) => r.id} wrap
        summary={(r) => ({ title: `${r.key} at least ${r.version}`, facts: `Meets it ${r.yes} · Below it ${r.no} · Not read ${r.not_read}`, right: acts(r) })} /> : null}
      {data.rules.filter((r) => r.names).map((r) => (
        <details key={`${r.id}-names`}>
          <summary>Repositories for {r.key} at least {r.version}</summary>
          {([["Meets it", r.names!.yes], ["Below it", r.names!.no], ["Not read", r.names!.not_read]] as const).map(([label, list]) => <p key={label} className="lk-long">{label}: {list.length ? list.join(", ") : "none"}</p>)}
        </details>
      ))}
      {data.rules.filter((r) => r.fell?.length).map((r) => <p key={r.id} className="lk-long">{r.key} at least {r.version}: {fellSay(r.fell!)}</p>)}
      {data.rules.filter((r) => r.alone).map((r) => <p key={`${r.id}-alone`} className="lk-long">{r.key} at least {r.version}: {r.alone}</p>)}
      {data.rules.filter((r) => startSay(r)).map((r) => <p key={`${r.id}-start`} className="lk-long">{r.key} at least {r.version}: {startSay(r)}</p>)}
      {starting?.shown && starting.can?.start ? (
        <div>
          <p className="lk-long">{starting.ask}</p>
          <span className="lk-line">
            <Button small className="lk-tap" onClick={() => { setAsking(null); change(startRule(starting.id, starting.shown!)); }}>Yes, start</Button>
            <Button small className="lk-tap" onClick={() => setAsking(null)}>Not now</Button>
          </span>
        </div>
      ) : null}
      {data.can.rule ? (
        <div>
          <TextField kind="code" label="What (for example runtime:node)" value={key} onChange={(e) => setKey(e.target.value)} />
          <TextField kind="code" label="At least version" value={version} onChange={(e) => setVersion(e.target.value)} />
          <Button disabled={!key.trim() || !version.trim()} onClick={() => change(addRule(key.trim(), version.trim()))}>Add rule</Button>
        </div>
      ) : null}
      {data.rows.length === 0
        ? <Empty small title="No repository read yet">Loki reads the versions of every repository on this Hub's machine by itself. For a repository on another machine, its versions come with each scan for known holes.</Empty>
        : (
          <>
            <TextField kind="search" label="Filter by repository or version" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <DataTable label="Repositories" columns={repos} rows={rows} rowId={(r) => r.repo} wrap
              empty={<Empty small title="No matching versions" action={<Button onClick={() => setFilter("")}>Clear filter</Button>} />}
              summary={(r) => ({ title: r.repo, facts: `Read ${ago(r.at)} · ${r.facts.map((f) => `${f.key} ${f.value} (from ${f.evidence})`).concat(readSay(r)).join(" · ")}` })} />
          </>
        )}
    </section>
  );
}
