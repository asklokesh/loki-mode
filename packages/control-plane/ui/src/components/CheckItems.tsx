// What holds the label, one item per file, each with its plain reading and the edit itself (GET /v1/runs/:source/:run/checks). New file: the To check
// tab and the overview's lead card both draw these items, and WorkDetail.tsx stays the page that arranges them. The reading is factual only: lines
// added and removed. Loki never judges whether an edit is fair here; that is the person's call. On a READY FOR REVIEW run the person records that call
// per item (GET and POST /v1/runs/:source/:run/decisions), marks the pull request ready once every item is fair (POST .../ready), or sends the work
// back through the retry request the decisions route returns. Every button calls one of those routes; a refusal is shown in the server's words.
import { useEffect, useState } from "react";
import { getDecisions, markReady, postDecision, sendBack, type CheckItem, type Decision, type DecisionItem, type DecisionRecord, type RetryRequest, type RunDecisions } from "../api";
import { diffReading } from "../lib/detail";
import { ago } from "../lib/model";

/** What to do with an item, in one sentence, by kind. Only a person can judge intent, so every sentence asks for a read, never for a verdict. */
function todo(it: CheckItem): string {
  const k = it.kind.toLowerCase();
  if (k.includes("weaken") || k.includes("changed test")) return "Read the edit. If the test still checks what it used to, this is fine.";
  if (k.includes("scope")) return "Read the edit and decide whether it belongs in this change.";
  if (k.includes("fail")) return "Read why it failed before sending the work back.";
  return "Read it and decide whether it should keep the label where it is.";
}

/** Items that name the same file are one item: the server de-duplicates by file, and this keeps an older answer from showing a file twice. */
export function dedupeByFile(items: readonly CheckItem[]): CheckItem[] {
  const seen = new Set<string>(), out: CheckItem[] = [];
  for (const it of items) {
    const key = it.file ? `f:${it.file}` : `p:${it.kind}:${it.plain}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push(it);
  }
  return out;
}

function Diff({ it }: { it: CheckItem }) {
  if (!it.diff || it.diff.lines.length === 0) return null;
  return (
    <div className="diff" role="region" aria-label={`The edit to ${it.file ?? "this file"}`}>
      <div className="cap">{diffReading(it.diff)}</div>
      {it.diff.lines.map((l, i) => <div key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "a" : l.startsWith("-") && !l.startsWith("---") ? "d" : l.startsWith("@@") ? "h" : undefined}>{l || " "}</div>)}
      {it.diff.truncated ? <div className="h">The rest of this edit is longer than the page shows. Open the pull request to read all of it.</div> : null}
    </div>
  );
}

/** full: the To check tab (the reading, the edit, Details). Otherwise the short form for the overview's lead card. */
export function CheckItems({ items, full }: { items: readonly CheckItem[]; full: boolean }) {
  return (
    <>
      {dedupeByFile(items).map((it, i) => {
        const reading = diffReading(it.diff);
        return (
          <div className="item" key={`${it.file ?? it.plain}-${i}`}>
            <span className="num">{i + 1}</span>
            <div>
              <b>{it.file ? it.plain.replace(/[.\s]+$/, "") : it.plain}{it.file ? <>: <span className="mono">{it.file}</span></> : null}</b>
              <div className="do">{reading ? `${reading} ` : ""}{todo(it)}</div>
              {full ? <Diff it={it} /> : null}
              {full ? <details><summary>Details</summary><div className="raw">{`kind: ${it.kind}\nfile: ${it.file ?? "none named"}\nholds the label: yes`}</div></details> : null}
            </div>
          </div>
        );
      })}
    </>
  );
}

/** Who decided, in words: the server records "local" for the owner of this Control Plane, as its ready route words it. */
export const whoWord = (by: string | null): string => (!by ? "someone" : by === "local" ? "the owner of this Control Plane" : by);
const when = (at: string | null): string => (at ? `${ago(at)} (${at.slice(0, 16).replace("T", " ")} UTC)` : "");

/** The one line under an item: its decision on the current receipt, else a stale decision on an earlier receipt, else not decided. */
export function decisionLine(it: DecisionItem, history: readonly DecisionRecord[]): { text: string; tone: "ok" | "warn" | "stale" | "open" } {
  if (it.decision === "fair") return { text: `Decided fair by ${whoWord(it.decided_by)}, ${when(it.decided_at)}.${it.note ? ` Note: ${it.note}` : ""}`, tone: "ok" };
  if (it.decision === "not_fair") return { text: `Decided not fair by ${whoWord(it.decided_by)}, ${when(it.decided_at)}.${it.note ? ` Note: ${it.note}` : ""}`, tone: "warn" };
  const old = history.find((h) => h.item_id === it.id && h.stale);
  if (old) return { text: `Stale: ${whoWord(old.by)} decided ${old.decision === "fair" ? "fair" : "not fair"} ${when(old.at)}, on an earlier receipt. The run was sealed again since, so decide again.`, tone: "stale" };
  return { text: "Not decided yet.", tone: "open" };
}

export interface DecisionsProps {
  dec: RunDecisions; checks: readonly CheckItem[]; busy: boolean; msg: { t: string; bad: boolean } | null;
  onDecide: (id: string, d: Decision) => void; onReady: () => void; onSendBack: (id: string) => void;
}

/** The To check list with a decision per item, pure in its props. Buttons render only while the server says the run is decidable. */
export function DecisionsView({ dec, checks, busy, msg, onDecide, onReady, onSendBack }: DecisionsProps) {
  const diffOf = (it: DecisionItem): CheckItem | null => (it.file ? checks.find((c) => c.file === it.file) ?? null : null);
  const fair = dec.items.filter((i) => i.decision === "fair").length;
  const canReady = dec.decidable && dec.all_fair && dec.ready === null;
  return (
    <div className="dec">
      {dec.items.map((it, i) => {
        const c = diffOf(it), line = decisionLine(it, dec.decisions);
        return (
          <div className="item" key={it.id}>
            <span className="num">{i + 1}</span>
            <div>
              <b>{it.file ? it.plain.replace(/[.\s]+$/, "") : it.plain}{it.file ? <>: <span className="mono">{it.file}</span></> : null}</b>
              <div className="do">{c && diffReading(c.diff) ? `${diffReading(c.diff)} ` : ""}{todo({ kind: it.kind, plain: it.plain, file: it.file, holds: true, diff: null })}</div>
              {c ? <Diff it={c} /> : null}
              <p className={`dline ${line.tone}`}>{line.text}</p>
              {dec.decidable ? (
                <div className="btns">
                  <button className={`btn${it.decision === "fair" ? " on" : ""}`} disabled={busy} aria-pressed={it.decision === "fair"} onClick={() => onDecide(it.id, "fair")}>It is fair</button>
                  <button className={`btn${it.decision === "not_fair" ? " on" : ""}`} disabled={busy} aria-pressed={it.decision === "not_fair"} onClick={() => onDecide(it.id, "not_fair")}>Not fair</button>
                  {it.decision === "not_fair" ? <button className="btn" disabled={busy} onClick={() => onSendBack(it.id)}>Send back: restore the original test and rerun</button> : null}
                </div>
              ) : null}
              {it.decision === "not_fair" ? <p className="note">Send back starts this work again from its issue or task. It does not carry a note, so say what to change in the issue itself.</p> : null}
              <details><summary>Details</summary><div className="raw">{`kind: ${it.kind}\nfile: ${it.file ?? "none named"}\nitem id: ${it.id}\nline as the receipt has it: ${it.raw}`}</div></details>
            </div>
          </div>
        );
      })}
      <div className="blk">
        {dec.ready ? <p className="plain"><b>Marked ready</b> by {whoWord(dec.ready.by)}, {when(dec.ready.at)}.{dec.ready.comment_posted ? " A comment on the pull request names who accepted which items." : " The comment on the pull request was not posted."}{dec.ready.status_set ? " The loki/receipt status says the items were accepted and it is ready to merge on your review." : ""}</p>
          : !dec.decidable ? <p className="plain">Only a finished run labelled READY FOR REVIEW with a sealed receipt takes decisions. This one reads {dec.display_label ?? "no label"}.</p>
          : <p className="plain">{fair} of {dec.items.length} decided fair.{canReady ? " Every item is fair, so the pull request can be marked ready." : " Mark the pull request ready once every item is fair."} The signed receipt and its verdict do not change.</p>}
        {canReady ? <div className="btns"><button className="btn pri" disabled={busy} onClick={onReady}>Mark the pull request ready</button></div> : null}
      </div>
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
  );
}

/** The stateful To check decisions: reads GET decisions, posts each call, then reads the decisions again. null until the route answers; a route an
 *  older server does not serve (or any read failure) leaves the plain item list in place (onAbsent). */
export function Decisions({ source, run, checks, initial, onAbsent }: { source: string; run: string; checks: readonly CheckItem[]; initial?: RunDecisions | null; onAbsent?: () => void }) {
  const [dec, setDec] = useState<RunDecisions | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [retry, setRetry] = useState<Record<string, RetryRequest>>({});
  const reload = (): Promise<void> => getDecisions(source, run).then((d) => setDec(d));
  useEffect(() => { setMsg(null); setRetry({}); reload().catch(() => { setDec(null); onAbsent?.(); }); }, [source, run]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!dec) return null;
  const act = async (f: () => Promise<string>): Promise<void> => {
    setBusy(true);
    try { const t = await f(); setMsg({ t, bad: false }); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); }
    try { await reload(); } catch { /* keep what is shown; the message says what happened */ }
    setBusy(false);
  };
  return <DecisionsView dec={dec} checks={checks} busy={busy} msg={msg}
    onDecide={(id, d) => void act(async () => { const r = await postDecision(source, run, id, d); if (r.retry) setRetry((o) => ({ ...o, [id]: r.retry! })); return d === "fair" ? "Recorded: it is fair." : "Recorded: not fair. You can send the work back."; })}
    onReady={() => void act(async () => { const r = await markReady(source, run); return r.existing ? "This pull request was already marked ready on this receipt." : `The pull request is marked ready for review.${r.comment_posted ? " A comment on it names the accepted items." : ""}`; })}
    onSendBack={(id) => void act(async () => {
      // The retry request comes with a not_fair decision; after a reload it is asked for again by re-sending the same decision (a no-op on the server).
      let r = retry[id];
      if (!r) { const it = dec.items.find((x) => x.id === id); r = (await postDecision(source, run, id, "not_fair", it?.note ?? undefined)).retry as RetryRequest; }
      if (!r) throw new Error("The server did not return a retry request for this item, so nothing was sent.");
      await sendBack(r);
      return "Sent back: a new run started from the same issue or task.";
    })} />;
}
