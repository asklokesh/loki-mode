// The versions each repository is on and the rules that stand. New file: no screen part shows this.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { addRule, getEstate, removeRule, type EstateAnswer, type EstateRow, type EstateRule } from "../lib/estate";
import { Button, TextField } from "./Controls";
import { Empty, ErrorNote, Loading, Note } from "./Status";
import { DataTable, type Column } from "./Table";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function Estate() {
  const [data, setData] = useState<EstateAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [filter, setFilter] = useState(""), [key, setKey] = useState(""), [version, setVersion] = useState("");
  const load = useCallback(() => { setErr(null); getEstate().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<EstateAnswer>) => void p.then((a) => { setData(a); setSaid({ ok: true, text: a.say }); }, (e) => setSaid({ ok: false, text: why(e) }));
  const copy = (ask: string) => void (async () => navigator.clipboard.writeText(ask))().then(() => setSaid({ ok: true, text: "The ask is copied." }), () => setSaid({ ok: false, text: `Copy it by hand: ${ask}` }));
  if (err) return <ErrorNote what="The versions could not be read." details={err} action={<Button onClick={load}>Try again</Button>} />;
  if (!data) return <Loading what="Reading the versions" />;
  const rules: Column<EstateRule>[] = [
    { key: "rule", label: "Rule", cell: (r) => <span title={`Written by ${r.by}`}>{r.key} at least {r.version}</span> },
    { key: "yes", label: "Meets it", num: true, cell: (r) => r.yes },
    { key: "no", label: "Below it", num: true, cell: (r) => r.no },
    { key: "not_read", label: "Not read", num: true, cell: (r) => r.not_read },
    { key: "act", label: "", cell: (r) => <span><Button small onClick={() => copy(r.ask)}>Copy the ask</Button> {data.can.rule ? <Button small onClick={() => change(removeRule(r.id))}>Remove</Button> : null}</span> },
  ];
  const want = filter.trim().toLowerCase();
  const rows = data.rows.map((r) => ({ ...r, facts: r.facts.filter((f) => f.key.toLowerCase().includes(want)) })).filter((r) => r.facts.length > 0);
  const repos: Column<EstateRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => r.repo },
    { key: "facts", label: "Versions", cell: (r) => <span>{r.facts.map((f) => <span key={f.key} title={`From ${f.evidence}`}>{f.key} {f.value}<br /></span>)}</span> },
  ];
  return (
    <section>
      <h2>Versions</h2>
      <p>{data.say}</p>
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
      {data.rules.length > 0 ? <DataTable label="Rules" columns={rules} rows={data.rules} rowId={(r) => r.id} wrap /> : null}
      {data.can.rule ? (
        <div>
          <TextField label="What (for example runtime:node)" value={key} onChange={(e) => setKey(e.target.value)} />
          <TextField label="At least version" value={version} onChange={(e) => setVersion(e.target.value)} />
          <Button disabled={!key.trim() || !version.trim()} onClick={() => change(addRule(key.trim(), version.trim()))}>Add rule</Button>
        </div>
      ) : null}
      {data.rows.length === 0
        ? <Empty title="No repository read yet">Run loki control estate scan with the folders of your checkouts.</Empty>
        : (
          <>
            <TextField label="Show only" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <DataTable label="Repositories" columns={repos} rows={rows} rowId={(r) => r.repo} wrap />
          </>
        )}
    </section>
  );
}
