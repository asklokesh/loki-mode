// One row per team: what it spent of its shared monthly budget and who owns it. New file: no screen part shows a team's shared budget.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { getPools, removePool, setPool, type PoolRow, type PoolsAnswer } from "../lib/teams";
import { useDo } from "./Admin";
import { Button, SidePanel, TextField } from "./Controls";
import { Empty, ErrorNote, Loading } from "./Status";
import { DataTable, type Column } from "./Table";

const money = (v: number): string => `$${v.toFixed(2)}`;
const used = (r: PoolRow): string => (r.pool_usd === null ? "no pool is set" : `${money(r.spent_usd ?? 0)} of ${money(r.pool_usd)} this month`);

export function TeamPools() {
  const [data, setData] = useState<PoolsAnswer | null>(null), [err, setErr] = useState<string | null>(null), [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getPools().then(setData, (e) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(load, [load]);
  if (err) return <ErrorNote what="The team budgets could not be read." details={err} action={<Button onClick={load}>Try again</Button>} />;
  if (!data) return <Loading what="Reading the team budgets" />;
  const columns: Column<PoolRow>[] = [
    { key: "name", label: "Team", cell: (r) => <span className="lk-long">{r.name}</span> },
    { key: "used", label: "Spent of pool", cell: (r) => used(r) },
    { key: "owner", label: "Owner", cell: (r) => r.owner ?? "" },
    { key: "people", label: "People", num: true, cell: (r) => r.people },
    { key: "repos", label: "Repositories", num: true, cell: (r) => r.repos },
  ];
  const row = data.teams.find((t) => t.team === open) ?? null;
  return (
    <section className="lk-sect" aria-label="Team budgets">
      <h2>Team budgets</h2>
      <p className="lk-f2">{data.say}</p>
      {data.teams.length === 0
        ? <Empty title="No teams yet">A team with repositories can share one monthly budget.</Empty>
        : <DataTable label="Team budgets" columns={columns} rows={data.teams} rowId={(r) => r.team} openId={open ?? undefined} onPeek={(r) => setOpen(r.team)} wrap />}
      {row ? <PoolPanel key={row.team} row={row} can={data.can.set} onClose={() => setOpen(null)} onSaved={setData} /> : null}
    </section>
  );
}

function PoolPanel({ row, can, onClose, onSaved }: { row: PoolRow; can: boolean; onClose: () => void; onSaved: (a: PoolsAnswer) => void }) {
  const [usd, setUsd] = useState(row.pool_usd === null ? "" : String(row.pool_usd)), [owner, setOwner] = useState(row.owner ?? "");
  const { busy, run } = useDo();
  const value = Number(usd), ok = Number.isFinite(value) && value > 0 && owner.trim() !== "";
  const save = async (): Promise<string> => {
    const a = await setPool(row.team, value, owner.trim());
    onSaved(a);
    return a.say;
  };
  const remove = async (): Promise<string> => {
    const a = await removePool(row.team);
    onSaved(a);
    setUsd("");
    setOwner("");
    return a.say;
  };
  return (
    <SidePanel title={row.name} onClose={onClose} label={`${row.name}, shared budget`}>
      <section className="lk-sect"><h2>Shared monthly budget</h2>
        <p className="lk-f2">{used(row)}.</p>
        {can ? (
          <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (ok && !busy) void run(save); }}>
            <TextField kind="number" label="Dollars a month" type="number" min="0.01" step="0.01" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} width="s" />
            <TextField kind="name" label="Owner (name or email)" value={owner} onChange={(e) => setOwner(e.target.value)} />
            <Button type="submit" kind="main" disabled={busy || !ok}>Save</Button>
            {row.pool_usd !== null ? <Button disabled={busy} onClick={() => void run(remove)}>Remove pool</Button> : null}
          </form>
        ) : <p className="lk-f2">{row.owner ? `Owned by ${row.owner}.` : "An administrator sets this."}</p>}
      </section>
    </SidePanel>
  );
}
