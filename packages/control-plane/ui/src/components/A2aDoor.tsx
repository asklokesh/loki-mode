// Other agents: the card address, the tasks they sent with who called and where each stands, and Cancel. New file: no screen part shows calls from another platform.
import { useCallback, useEffect, useState } from "react";
import { HttpError } from "../api";
import { cancelA2aTask, getA2aTasks, type A2aAnswer } from "../lib/a2a";
import { Button } from "./Controls";
import { Empty, ErrorNote, Loading, Time } from "./Status";
import { DataTable, type Column } from "./Table";

const WORD: Record<string, string> = {
  TASK_STATE_INPUT_REQUIRED: "Waiting for a yes", TASK_STATE_SUBMITTED: "Queued", TASK_STATE_WORKING: "Running",
  TASK_STATE_COMPLETED: "Done", TASK_STATE_FAILED: "Failed", TASK_STATE_CANCELED: "Cancelled",
};
const OPEN = ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"];
type Row = A2aAnswer["tasks"][number];

export function A2aDoor() {
  const [a, setA] = useState<A2aAnswer | null>(null), [error, setError] = useState<{ off: boolean; message: string } | null>(null), [busy, setBusy] = useState(false);
  const load = useCallback((): void => { getA2aTasks().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ off: e instanceof HttpError && e.code === "off", message: (e as Error).message })); }, []);
  useEffect(() => { load(); }, [load]);
  const cancel = (id: string): void => {
    setBusy(true);
    cancelA2aTask(id).then(load, (e: unknown) => setError({ off: false, message: (e as Error).message })).finally(() => setBusy(false));
  };
  const cols: Column<Row>[] = [
    { key: "caller", label: "Who called", w: 180, cell: (r) => <span className="lk-cut">{r.caller}</span> },
    { key: "text", label: "Task", cell: (r) => <span className="lk-cut">{r.text}</span> },
    { key: "state", label: "State", w: 160, cell: (r) => WORD[r.state] ?? r.state },
    { key: "at", label: "Sent", w: 110, cell: (r) => <Time at={r.at} /> },
    { key: "act", label: "", w: 100, cell: (r) => (a?.can.cancel && OPEN.includes(r.state) ? <Button small disabled={busy} onClick={() => cancel(r.id)}>Cancel</Button> : null) },
  ];
  return (
    <section className="lk-sect" aria-label="Other agents">
      <h2>Other agents</h2>
      {error?.off ? <p className="lk-f2">{error.message}</p>
        : error ? <ErrorNote what="The tasks from other agents could not be read." who={error.message} action={<Button onClick={load}>Try again</Button>} />
        : !a ? <Loading what="Reading the tasks from other agents" rows={2} />
        : <>
          <p className="lk-f2">An agent on another platform reads this card: {a.card_address}</p>
          {a.tasks.length === 0 ? <Empty icon="list" title="No task yet">{a.say}</Empty> : <DataTable label="Tasks from other agents" columns={cols} rows={a.tasks} rowId={(r) => r.id} flush wrap />}
        </>}
    </section>
  );
}
