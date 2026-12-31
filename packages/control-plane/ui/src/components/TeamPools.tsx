// One row per team: what it spent of its shared monthly budget and who owns it. New file: no screen part shows a team's shared budget.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { amountText, moneyText } from "../lib/model";
import { downloadFile, get, HttpError } from "../api";
import { useCallback, useEffect, useRef, useState } from "react";
import { removePool, setPool, type Budget, type PoolRow, type PoolsAnswer } from "../lib/teams";
import { useDo } from "./Admin";
import { Button, ConfirmDialog, SidePanel, TextField } from "./Controls";
import { Empty, Loading, Note, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

/** A pool is an amount a person typed; what was spent is a cost. */
const amount = (v: number): string => amountText(v);
/** The runs behind a team's figure for the month, as rows. */
export const teamRuns = (team: string, month: string, today: string, org?: string): string =>
  `#montrics?period=dates&from=${month}-01&to=${today}&team=${encodeURIComponent(team)}${org ? `&org=${encodeURIComponent(org)}` : ""}`;
/** What a team spent this month, said the one way here and on Metrics: a part that is not fully priced is "at least", and a sum of nothing is not measured. */
export const poolSpent = (spent: number | null, unpriced: number | null | undefined): string => ((unpriced ?? 0) > 0 ? `at least ${amount(spent ?? 0)}` : moneyText(spent));
const used = (r: PoolRow): string => {
  const n = r.unpriced_runs ?? 0, more = n > 0 ? `, ${n} ${n === 1 ? "run has" : "runs have"} no full price` : "";
  if (r.pool_usd === null) return `no pool is set${more}`;
  return `${poolSpent(r.spent_usd, n)} of ${amount(r.pool_usd)} this month${more}`;
};
/** A region's idle workers; null is not known, never 0. */
export const idleWords = (n: number | null): string => (n === null ? "idle count unknown" : `${n} idle`);

export function TeamPools() {
  const [data, setData] = useState<PoolsAnswer | null>(null), [err, setErr] = useState<string | null>(null), [open, setOpen] = useState<string | null>(null);
  const [refreshed, setRefreshed] = useState<string>();
  const request = useRef(0);
  const saving = useDo();
  const show = (answer: PoolsAnswer) => { setData(answer); setRefreshed(new Date().toISOString()); };
  const load = useCallback(() => {
    const n = ++request.current;
    setErr(null);
    setData(null);
    get<PoolsAnswer>("/v1/teams/pools", { fresh: true }).then((answer) => { if (n === request.current) show(answer); },
      (e) => { if (n === request.current) setErr(e instanceof Error ? e.message : String(e)); });
  }, []);
  useEffect(() => { load(); return () => { request.current++; }; }, [load]);
  if (err) return <Unread what="The team budgets could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the team budgets" />;
  const columns: Column<PoolRow>[] = [
    { key: "name", label: "Team", cell: (r) => <span className="lk-long">{r.name}</span> },
    { key: "used", label: "Spent of pool", cell: (r) => used(r) },
    { key: "owner", label: "Owner", cell: (r) => <span className="lk-long">{r.owner ?? "Unassigned"}</span> },
    { key: "people", label: "People", num: true, cell: (r) => r.people },
    { key: "repos", label: "Repositories", num: true, cell: (r) => r.repos },
  ];
  const regional = data.teams.some(team => team.regional_capacity !== undefined);
  if (regional) {
    columns.push({ key: "workers", label: "Regional workers", cell: (r) =>
      r.regional_capacity == null ? "Placement policy unavailable" : !r.regional_capacity.length ?
        "No regional assignment for repositories in view" : <ul className="lk-long">{r.regional_capacity.map(p => (
          <li key={p.region}>{p.region}: {p.recently_polling === 0 ? "no recent polls" : `${p.recently_polling} recently polling`},
            {" "}{idleWords(p.free_slots)},
            {" "}{p.authorized} authorized across {p.repos} {p.repos === 1 ? "repository" : "repositories"}</li>
        ))}</ul> });
  }
  const row = data.teams.find((t) => t.team === open) ?? null;
  return (
    <section className="lk-sect" aria-label="Team budgets">
      <h2>Team budgets</h2>
      {data.teams.length ? <p className="lk-f2">{data.say}</p> : null}
      {regional ? <>
        <p className="lk-f2">The Hub counts each authorized worker credential once across servers sharing this store. Recent polls cover up to three minutes under the current regional settings. An idle worker recently asked for work and holds none. Its provider usage limit is not checked, so it may still wait before it takes a goal.</p>
        <div className="lk-line">
          {refreshed ? <span>Read <time dateTime={refreshed}>{refreshed.slice(11, 19)} UTC</time></span> : null}
          <Button small onClick={load}>Refresh regional workers</Button>
        </div>
      </> : null}
      {data.teams.length === 0
        ? <Empty small title="No teams yet">A team with repositories can share one monthly budget.</Empty>
        : <DataTable label="Team budgets" columns={columns} rows={data.teams} rowId={(r) => r.team} openId={open ?? undefined} onPeek={(r) => setOpen(r.team)} wrap />}
      {data.can.set && data.teams.length ? <div><Button small disabled={saving.busy} aria-label={`Save spend as a table, every team, ${data.month} (UTC)`}
        onClick={() => void saving.run(async () => { await downloadFile("/v1/cost/metering?by=team&period=month&format=csv", `loki-team-spend-${data.month}.csv`); return "Saved to your downloads."; })}>Save spend as a table</Button></div> : null}
      {row ? <PoolPanel key={row.team} row={row} runs={teamRuns(row.team, data.month, new Date().toISOString().slice(0, 10), data.org)} can={data.can.set} onClose={() => setOpen(null)} onSaved={show} onRefresh={load} /> : null}
    </section>
  );
}

function PoolPanel({ row, runs, can, onClose, onSaved, onRefresh }: { row: PoolRow; runs: string; can: boolean; onClose: () => void; onSaved: (a: PoolsAnswer) => void; onRefresh: () => void }) {
  const [usd, setUsd] = useState(row.pool_usd === null ? "" : String(row.pool_usd)), [owner, setOwner] = useState(row.owner ?? "");
  const [confirm, setConfirm] = useState(false), [failed, setFailed] = useState(false);
  // what was read when the panel opened; a save names it, so a budget changed since is not overwritten
  const [base, setBase] = useState<Budget>({ usd: row.pool_usd, owner: row.owner }), [moved, setMoved] = useState<Budget | null>(null);
  const guard = async <T,>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) {
      const now = e instanceof HttpError && e.body?.["code"] === "changed" ? e.body["current"] as Budget : null;
      if (now) { setBase(now); setMoved(now); }
      throw e;
    }
  };
  const { busy, run } = useDo();
  const value = Number(usd), ok = Number.isFinite(value) && value > 0 && owner.trim() !== "";
  const save = async (): Promise<string> => {
    const a = await guard(() => setPool(row.team, value, owner.trim(), base));
    const saved = a.teams?.find((t) => t.team === row.team);
    if (saved) setBase({ usd: saved.pool_usd, owner: saved.owner });
    setMoved(null);
    onSaved(a);
    return a.say;
  };
  const remove = async (): Promise<string> => {
    const a = await guard(() => removePool(row.team, base));
    setBase({ usd: null, owner: null });
    setMoved(null);
    onSaved(a);
    setConfirm(false);
    setUsd("");
    setOwner("");
    return a.say;
  };
  return (
    <SidePanel title={row.name} onClose={onClose} label={`${row.name}, shared budget`}>
      <section className="lk-sect"><h2>Shared monthly budget</h2>
        <p className="lk-f2 lk-long">{row.name} · {row.people} people · {row.repos} repositories</p>
        <p className="lk-f2">{used(row)}.</p>
        <p className="lk-f2 lk-sm"><a className="lk-link lk-tap" href={runs}>Open these runs</a> This figure counts runs whose record was edited and Metrics leaves their money out, so the two can differ.</p>
        {can ? (
          <form className="lk-fields" onSubmit={(e) => { e.preventDefault(); if (ok && !busy && !failed && !confirm) void run(() => save().catch((e: unknown) => { if (!(e instanceof HttpError && e.status === 409)) setFailed(true); throw e; })); }}>
            <TextField kind="number" label="Dollars a month" type="number" min="0.01" step="0.01" inputMode="decimal" value={usd} required disabled={busy} onChange={(e) => { setUsd(e.target.value); }} width="s" />
            <TextField kind="name" label="Owner (name or email)" value={owner} required disabled={busy} onChange={(e) => { setOwner(e.target.value); }} />
            {moved ? <div role="status"><Note tone="warn" icon="alert">{moved.usd === null ? "The budget changed since you opened it: there is none now." : `The budget changed since you opened it: it is now ${amount(moved.usd)} a month, owned by ${moved.owner}.`} Your entry is kept. Save again to replace it.</Note></div> : null}
            {failed ? <Note tone="bad">The budget change could not be confirmed. <Button type="button" small onClick={onRefresh}>Reload team budget</Button> before making another change.</Note> : null}
            <div className="lk-acts"><Button type="submit" kind="main" disabled={busy || failed || !ok}>Save team budget</Button>
              {base.usd !== null ? <Button disabled={busy || failed} onClick={() => setConfirm(true)}>Remove shared budget</Button> : null}</div>
          </form>
        ) : <p className="lk-f2">{row.owner ? `Owned by ${row.owner}.` : "An administrator sets this."}</p>}
      </section>
      {can && confirm && base.usd !== null ? <ConfirmDialog title={`Remove the shared budget for ${row.name}?`}
        say={`${row.name} will no longer share the ${amount(base.usd)} monthly cap. Other policy limits still apply.`}
        verb="Remove shared budget" busy={busy} onClose={() => { if (!busy) setConfirm(false); }}
        onConfirm={() => void run(() => remove().catch((e: unknown) => { setConfirm(false); if (!(e instanceof HttpError && e.status === 409)) setFailed(true); throw e; }))} /> : null}
    </SidePanel>
  );
}
