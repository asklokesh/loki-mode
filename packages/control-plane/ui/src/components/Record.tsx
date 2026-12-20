// The signed record of one piece of work (a tab of the work page): the decisions, approvals, deploys and links of its change (GET /v1/changes/:id), the ones
// counted in a signed, untampered run log first and the ones that are not in a separate closed group, so nothing is hidden and nothing unsigned counts.
// New file: it replaces the Changes pages; no other component owns the signed record. Every server string is rendered as text. Read only.
import { useEffect, useState } from "react";
import { getChange, HttpError, type ChangeDetail } from "../api";
import { accessText, ago, factFields, signedLine, splitFacts, UNSIGNED_KIND, type KindFact } from "../lib/model";
import { Icon } from "./Icon";
import { Loading } from "./Shell";

const GROUP_PAGE = 25;
const OWNER_ONLY = "the owner of this Control Plane (its LOKI_CONTROL_TOKEN) only";
type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });

/** Event lines, a page at a time. The signed group words each event; the unsigned group names it as a claim and shows its fields as text, in grey. */
function FactLines({ items, signedGroup }: { items: KindFact[]; signedGroup: boolean }) {
  const [n, setN] = useState(GROUP_PAGE);
  if (items.length === 0) return null;
  return (
    <div className="lines" data-group={signedGroup ? "signed" : "unsigned"}>
      {items.slice(0, n).map((x, i) => (
        <div className="ln" key={i}>
          <span className={`st ${signedGroup ? "ok" : "idle"}`}>{signedGroup ? <Icon id="done" /> : null}</span>
          <span>{signedGroup ? signedLine(x) : UNSIGNED_KIND[x.kind]}</span>
          <span className="ev">{ago(x.f.ts)}</span>
          {!signedGroup ? <span className="why mono">{factFields(x.f.data).map(([k, v]) => `${k}: ${v}`).join("  ")}</span> : null}
        </div>
      ))}
      {items.length > n ? <button className="more" onClick={() => setN((k) => k + GROUP_PAGE)}>Show {Math.min(GROUP_PAGE, items.length - n)} more of {items.length - n}</button> : null}
    </div>
  );
}

/** The record, pure in its props: the signed entries, then the others under a closed fold. c null: still reading, or err says why not. */
export function RecordView({ c, err }: { c: ChangeDetail | null; err: Err | null }) {
  if (!c) return err ? <div className="err" role="status">{accessText("the signed record", OWNER_ONLY, err)}</div> : <Loading what="Reading the signed record" rows={3} />;
  const { signed, unsigned } = splitFacts(c);
  return (
    <>
      {c.tampered ? <div className="blk first"><h4>Why this label</h4><div className="find"><span className="k DEFECT">TAMPERED</span><span>A run log of this change was changed after it was sealed. Its label and its record cannot be trusted.</span></div></div> : null}
      <div className="blk first">
        <h4>Signed record <span>{signed.length} entr{signed.length === 1 ? "y" : "ies"} from signed, untampered run logs</span></h4>
        <FactLines items={signed} signedGroup />
        {signed.length === 0 ? <p className="note">No decision, approval, deploy or link of this change is in a signed run log.</p> : null}
        {c.deploy ? <p className="plain">Deploy {c.deploy.status}{c.deploy.environment ? ` in ${c.deploy.environment}` : ""}.</p> : null}
      </div>
      {unsigned.length > 0 ? (
        <details className="grp unsigned">
          <summary><span className="gt">Not part of the signed record</span><span className="gc">{unsigned.length}</span>
            <span className="gn">These entries are not in a signed, untampered run log. They are listed so nothing is hidden; none counts as a decision, an approval or a deploy.</span></summary>
          <FactLines items={unsigned} signedGroup={false} />
        </details>
      ) : null}
    </>
  );
}

/** Reads the change's record when the tab is open, and again when the runs change (tick). */
export function Record({ id, tick }: { id: string; tick: number }) {
  const [c, setC] = useState<ChangeDetail | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  useEffect(() => { setC(null); setErr(null); }, [id]);
  useEffect(() => {
    let live = true;
    getChange(id).then((x) => { if (live) { setC(x); setErr(null); } }).catch((e) => { if (live) setErr(errOf(e)); });
    return () => { live = false; };
  }, [id, tick]);
  return <RecordView c={c} err={err} />;
}
