// The preview of a piece of work and the changes pointed at in it. New file: no screen part showed input from a preview.
// Built from the shared parts only (Status, Controls). Buttons follow the server's `can`.
import { byName } from "../lib/wide";
import { useCallback, useEffect, useState } from "react";
import { dropChange, getPreview, makeChange, type PreviewAnswer } from "../lib/preview";
import { Button, CopyButton } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const STATE: Record<string, string> = { said: "Waiting for a yes", started: "Started", dropped: "Dropped" };

export function PreviewPoint({ workId }: { workId: string }) {
  const [data, setData] = useState<PreviewAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr(null);
    getPreview(workId).then(setData, (e) => setErr(why(e)));
  }, [workId]);
  useEffect(load, [load]);
  const decide = (p: Promise<{ say: string }>) => {
    setBusy(true);
    void p.then((a) => setSaid(a.say), (e) => setSaid(why(e))).finally(() => {
      setBusy(false);
      load();
    });
  };
  if (err) return <ErrorNote what="The preview could not be read." details={err} action={<Button onClick={load}>Try again</Button>} />;
  if (!data) return <Loading what="Reading the preview" />;
  return (
    <section className="lk-sect">
      <h2>Preview</h2>
      <p>{data.say}</p>
      {said ? <Note tone="ok">{said}</Note> : null}
      {data.previews.length === 0 && data.points.length === 0
        ? <Empty title="No preview of this work">To start one on the Hub's machine, run: loki control preview up &lt;dir&gt; --work {workId}</Empty>
        : null}
      {data.previews.filter((p) => p.state === "up").map((p) => (
        <p key={p.id} className="lk-long"><a href={p.address} target="_blank" rel="noreferrer">{p.address}</a>, started by {byName(p.by)}, <Time at={p.at} /> <CopyButton text={p.address} label="Copy the address" small iconOnly /></p>
      ))}
      {data.points.map((p) => (
        <div key={p.id}>
          <p>{STATE[p.state] ?? p.state}. Said by {byName(p.by)}, <Time at={p.at} />{p.repo ? `, for ${p.repo}` : ""}</p>
          <pre>{p.shown}</pre>
          {p.expected ? <p className="lk-f3 lk-sm">{p.expected.text}</p> : null}
          {p.state === "said" && data.can.decide
            ? <span><Button small kind="main" busy={busy} onClick={() => decide(makeChange(p.id, p.seen))}>Make this change</Button> <Button small disabled={busy} onClick={() => decide(dropChange(p.id))}>Drop</Button></span>
            : null}
        </div>
      ))}
    </section>
  );
}
