// Other agents: the card address, the services that may start work inside a limit, the tasks they sent with who called and where each stands, and Cancel. New file: no screen part shows calls from another platform.
import { amountText } from "../lib/model";
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { cancelA2aTask, getA2aTasks, putA2aCaller, removeA2aCaller, type A2aAnswer } from "../lib/a2a";
import { Button, TextField } from "./Controls";
import { Loading, Note, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";
import { byName } from "../lib/wide";

const WORD: Record<string, string> = {
  TASK_STATE_INPUT_REQUIRED: "Waiting for a yes", TASK_STATE_SUBMITTED: "Queued", TASK_STATE_WORKING: "Running",
  TASK_STATE_COMPLETED: "Done", TASK_STATE_FAILED: "Failed", TASK_STATE_CANCELED: "Cancelled",
};
const OPEN = ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"];
type Row = A2aAnswer["tasks"][number];

export function A2aDoor() {
  const [a, setA] = useState<A2aAnswer | null>(null), [error, setError] = useState<{ off: boolean; message: string } | null>(null), [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const acting = useRef(false);
  const load = useCallback((): void => { getA2aTasks().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ off: e instanceof HttpError && e.code === "off", message: (e as Error).message })); }, []);
  useEffect(() => { load(); }, [load]);
  const [name, setName] = useState(""), [limit, setLimit] = useState(""), [undo, setUndo] = useState<{ say: string; back: () => Promise<unknown> } | null>(null);
  const act = (send: () => Promise<unknown>, after: () => void): void => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setActionError(null);
    void Promise.resolve().then(send).then(() => { after(); load(); }, (e: unknown) => {
      setActionError(`${(e as Error).message} Refresh the task list to check its current state.`);
    }).finally(() => { acting.current = false; setBusy(false); });
  };
  const add = (): void => {
    const who = name.trim(), had = a?.callers?.find((x) => x.caller === who && !x.removed);
    act(() => putA2aCaller(who, limit.trim()), () => {
      setUndo({ say: `${who} may start work up to ${amountText(Number(limit.trim()))}.`, back: () => (had ? putA2aCaller(who, had.limit_usd) : removeA2aCaller(who)) });
      setName("");
      setLimit("");
    });
  };
  const remove = (who: string, was: string): void => act(() => removeA2aCaller(who), () => setUndo({ say: `${who} may no longer start work.`, back: () => putA2aCaller(who, was) }));
  const callerCols: Column<A2aAnswer["callers"][number]>[] = [
    { key: "caller", label: "Service", cell: (r) => <span className="lk-cut">{r.caller}</span> },
    { key: "limit", label: "Limit", w: 110, cell: (r) => amountText(Number(r.limit_usd)) },
    { key: "spent", label: "Spent", w: 110, cell: (r) => amountText(Number(r.spent_usd)) },
    { key: "act", label: "", w: 100, cell: (r) => <Button small disabled={busy} aria-label={`Remove ${r.caller}`} onClick={() => remove(r.caller, r.limit_usd)}>Remove</Button> },
  ];
  const live = a?.callers?.filter((x) => !x.removed) ?? [];
  const cancel = (id: string): void => act(() => cancelA2aTask(id), () => {});
  const cols: Column<Row>[] = [
    { key: "caller", label: "Who called", w: 180, cell: (r) => <span className="lk-cut" title={r.caller}>{byName(r.caller)}</span> },
    { key: "text", label: "Task", cell: (r) => <span className="lk-cut">{r.text}</span> },
    { key: "state", label: "State", w: 160, cell: (r) => WORD[r.state] ?? r.state },
    { key: "at", label: "Sent", w: 110, cell: (r) => <Time at={r.at} /> },
    { key: "act", label: "", w: 100, cell: (r) => (a?.can.cancel && OPEN.includes(r.state) ? <Button small disabled={busy} aria-label={`Cancel the task: ${r.text}`} onClick={() => cancel(r.id)}>Cancel</Button> : null) },
  ];
  return (
    <section className="lk-sect" aria-label="Other agents">
      {error?.off ? <p className="lk-f2">{error.message}</p>
        : error ? <Unread what="The tasks from other agents could not be read." details={error.message} retry={load} />
        : !a ? <Loading what="Reading the tasks from other agents" rows={2} />
        : <>
          <div role="status">{actionError ? <Note tone="bad">{actionError}</Note> : null}</div>
          {actionError ? <Button small disabled={busy} onClick={() => { setActionError(null); load(); }}>Refresh task list</Button> : null}
          <p className="lk-f2">An agent on another platform reads this card: {a.card_address}{a.card_mark ? ` (${a.card_mark})` : ""}</p>
          {a.can.change ? <>
            <h3>Services that may start work</h3>
            {live.length === 0 ? <p className="lk-f2">None. A person says yes to each task.</p> : <DataTable label="Services that may start work" columns={callerCols} rows={live} rowId={(r) => r.caller} flush wrap />}
            <div className="lk-line">
              <TextField kind="name" label="Service name" value={name} onChange={(e) => setName(e.target.value)} />
              <TextField kind="number" label="Limit in dollars" width="s" type="text" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
              <Button disabled={busy || !name.trim() || !limit.trim()} onClick={add}>Add</Button>
            </div>
            {undo ? <div className="lk-line"><span className="lk-f2">{undo.say}</span><Button small disabled={busy} onClick={() => act(undo.back, () => setUndo(null))}>Undo</Button></div> : null}
          </> : null}
          {a.tasks.length === 0 ? <p className="lk-f2" role="status" data-testid="empty">{a.say}</p> : <DataTable label="Tasks from other agents" columns={cols} rows={a.tasks} rowId={(r) => r.id} flush wrap />}
        </>}
    </section>
  );
}
