// The signed record of one piece of work (a tab of the work page): the decisions, approvals, deploys and links of its change (GET /v1/changes/:id), the ones
// counted in a signed, untampered run log first and the ones that are not in a separate closed group, so nothing is hidden and nothing unsigned counts.
// New file: it replaces the Changes pages; no other component owns the signed record. Every server string is rendered as text. Read only.
import { useEffect, useState } from "react";
import { getChange, HttpError, type ChangeDetail, type ChangeFact } from "../api";
import { accessText, ago, factFields, signedLine, splitFacts, UNSIGNED_KIND, type KindFact } from "../lib/model";
import { Button } from "./Controls";
import { Empty, ErrorNote, Loading, Note } from "./Status";

const GROUP_PAGE = 25;
const OWNER_ONLY = "the owner of this Control Plane (its LOKI_CONTROL_TOKEN) only";
type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });

/** Event lines, a page at a time. The signed group words each event; the unsigned group names it as a claim and shows its fields as text, in grey. */
function FactLines({ items, signedGroup }: { items: KindFact[]; signedGroup: boolean }) {
  const [n, setN] = useState(GROUP_PAGE);
  if (items.length === 0) return null;
  return (
    <div data-group={signedGroup ? "signed" : "unsigned"}>
      {items.slice(0, n).map((x, i) => (
        <div className="lk-line" key={i}>
          <span>{signedGroup ? signedLine(x) : UNSIGNED_KIND[x.kind]}</span>
          <span className="lk-f3 lk-sm">{ago(x.f.ts)}</span>
          {!signedGroup ? <span className="lk-f3 lk-mono lk-long lk-cut">{factFields(x.f.data).map(([k, v]) => `${k}: ${v}`).join("  ")}</span> : null}
        </div>
      ))}
      {items.length > n ? <Button small onClick={() => setN((k) => k + GROUP_PAGE)}>{`Show ${Math.min(GROUP_PAGE, items.length - n)} more of ${items.length - n}`}</Button> : null}
    </div>
  );
}

/** The record, pure in its props: the signed entries, then the others under a closed fold. c null: still reading, or err says why not. */
export function RecordView({ c, err, onRetry }: { c: ChangeDetail | null; err: Err | null; onRetry?: () => void }) {
  if (!c) return err ? <ErrorNote title="The signed record could not be read" what={accessText("the signed record", OWNER_ONLY, err)} action={onRetry ? <Button onClick={onRetry}>Refresh record</Button> : undefined} /> : <Loading what="Reading the signed record" rows={3} />;
  const { signed, unsigned } = splitFacts(c);
  return (
    <>
      {c.tampered ? <Note tone="bad" icon="alert"><span>A run log of this change was changed after it was sealed. Its label and its record cannot be trusted.</span></Note> : null}
      <div className="lk-sect">
        <h2 className="lk-h2">Signed record <span className="lk-f3">{signed.length} entr{signed.length === 1 ? "y" : "ies"} from signed, untampered run logs</span></h2>
        <FactLines items={signed} signedGroup />
        {signed.length === 0 ? <p className="lk-f3 lk-sm">No decision, approval, deploy or link of this change is in a signed run log.</p> : null}
      </div>
      {c.deploy ? <p className="lk-f2">Reported deployment: {c.deploy.status}{c.deploy.environment ? ` in ${c.deploy.environment}` : ""}. Check the signed entries for deployment evidence.</p> : null}
      {c.runs_truncated ? <p className="lk-f2">The Hub returned only part of the run history.</p> : null}
      {unsigned.length > 0 ? (
        <details>
          <summary className="lk-tap">Not part of the signed record ({unsigned.length})</summary>
          <p className="lk-f3 lk-sm">These entries are not in a signed, untampered run log. They are listed so nothing is hidden; none counts as a decision, an approval or a deploy.</p>
          <FactLines items={unsigned} signedGroup={false} />
        </details>
      ) : null}
    </>
  );
}

/** The change ids a piece of work's record is read from: its own, and each attempt's (an attempt from before change ids were recorded carries its run id). */
export const recordIds = (w: { id: string; change_id?: string; runs: readonly { change_id?: string }[] }): string[] => [...new Set([w.change_id ?? w.id, ...w.runs.flatMap((x) => (x.change_id ? [x.change_id] : []))])];

/** One record from several: a piece of work whose attempts carry different change ids (an old attempt's change is its run id) shows them all as one list. */
export function mergeChanges(cs: readonly ChangeDetail[]): ChangeDetail {
  const cat = <K extends "policy_decisions" | "approvals" | "deploys" | "links">(k: K): ChangeFact[] => cs.flatMap((c) => c[k] ?? []);
  return { ...cs[0]!, tampered: cs.some((c) => c.tampered), runs_truncated: cs.some(c => c.runs_truncated), deploy: cs.find((c) => c.deploy)?.deploy ?? null, policy_decisions: cat("policy_decisions"), approvals: cat("approvals"), deploys: cat("deploys"), links: cat("links") };
}

/** Reads the record of each change id of the piece of work when the tab is open, and again when the runs change (tick). */
export function Record(props: { ids: readonly string[]; tick: number }) {
  if (!props.ids.length) return <Empty title="No change records were named" />;
  return <RecordRead key={JSON.stringify(props.ids)} {...props} />;
}

function RecordRead({ ids, tick }: { ids: readonly string[]; tick: number }) {
  const [c, setC] = useState<ChangeDetail | null>(null);
  const [err, setErr] = useState<Err | null>(null), [none, setNone] = useState(false);
  const [again, retry] = useState(0);
  const onRetry = (): void => retry(n => n + 1);
  const key = JSON.stringify(ids);
  useEffect(() => {
    let live = true;
    Promise.allSettled(ids.map(getChange)).then((rs) => {
      if (!live) return;
      const ok = rs.flatMap((x) => (x.status === "fulfilled" ? [x.value] : [])), bad = rs.find((x) => x.status === "rejected") as PromiseRejectedResult | undefined;
      // No change row this reader may see: the runs are still theirs, so this is not a failure.
      setNone(rs.every((x) => x.status === "rejected" && x.reason instanceof HttpError && x.reason.code === "change_not_found"));
      setC(ok.length ? mergeChanges(ok) : null); setErr(bad ? errOf(bad.reason) : null);
    });
    return () => { live = false; };
  }, [key, tick, again]); // eslint-disable-line react-hooks/exhaustive-deps -- key is ids
  if (none) return <Empty title="No change record to show for this work" />;
  return <><RecordView c={c} err={err} onRetry={onRetry} />{c && err ? <p className="lk-f2" role="status">{ids.length > 1 ? "Part of the record could not be read. " : ""}{accessText("the signed record", OWNER_ONLY, err)} <Button small onClick={onRetry}>Refresh record</Button></p> : null}</>;
}
