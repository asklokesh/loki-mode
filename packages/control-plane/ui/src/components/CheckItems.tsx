// What holds the label, one item per file, each with its plain reading and the edit itself (GET /v1/runs/:source/:run/checks). New file: the To check
// tab and the overview's lead card both draw these items, and WorkDetail.tsx stays the page that arranges them. The reading is factual only: lines
// added and removed. Loki never judges whether an edit is fair here; that is the person's call. On a TESTED run the person records that call
// per item (GET and POST /v1/runs/:source/:run/decisions), marks the pull request ready once every item is fair (POST .../ready), or sends the work
// back through the retry request the decisions route returns. Every button calls one of those routes; a refusal is shown in the server's words.
import { useEffect, useState } from "react";
import { getDecisions, markReady, postDecision, sendBack, type CheckItem, type Decision, type DecisionItem, type DecisionRecord, type RetryRequest, type RunDecisions } from "../api";
import { diffReading } from "../lib/detail";
import { adviceOf, advisedGroups, ago, findingOf, groupHolding, holdKindOf, noRunHelps, noRunLine, notRunWhy, type HoldKindGroup, type StartPhase } from "../lib/model";

/** Why an item matters, in one sentence, by kind. Only a person can judge intent, so a sentence asks for a read, never for a verdict. */
function why(it: { kind: string; raw?: string; plain?: string }): string {
  const k = holdKindOf(it).kind, kind = it.kind.toLowerCase();
  if (k === "finding") return "The reviewer says this is still wrong after Loki's fix round, so the work is not verified until it is fixed or you accept it.";
  if (k === "notrun") return "Nothing has proven what this check covers, so the work is not verified until it runs and passes.";
  if (kind.includes("weaken") || kind.includes("changed test")) return "Read the edit. If the test still checks what it used to, this is fine.";
  if (kind.includes("scope")) return "Read the edit and decide whether it belongs in this change.";
  if (kind.includes("fail")) return "Read why it failed before sending the work back.";
  return "Loki counts this as a reason the work is not verified.";
}

/** The next step under an item: the model's advice when it gave one (items[].advice.next), else the fixed sentence by kind. */
export const nextStep = (it: CheckItem): string => adviceOf(it)?.next ?? why(it);
/** The line an item shows when the advice says another run cannot help it (its fix is not offered). */
function NoRun({ it }: { it: CheckItem }) {
  return noRunHelps(it) ? <p className="note warn">{noRunLine(it)}</p> : null;
}

/** Items that name the same file are one item: the server de-duplicates by file, and this keeps an older answer from showing a file twice. */
export function dedupeByFile(items: readonly CheckItem[]): CheckItem[] {
  const seen = new Set<string>(), out: CheckItem[] = [];
  for (const it of items) {
    const key = it.file ? `f:${it.file}` : `p:${it.kind}:${it.raw ?? it.plain}`;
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

/** A command to run in a terminal, with a copy button. The command is shown whole; copying never changes it. */
export function CopyCommand({ cmd, cwd = null, label = "Copy the command" }: { cmd: string; cwd?: string | null; label?: string }) {
  const [said, setSaid] = useState<string | null>(null);
  const text = cwd ? `cd ${/^[A-Za-z0-9._/-]+$/.test(cwd) ? cwd : `'${cwd.replace(/'/g, "'\\''")}'`} && ${cmd}` : cmd;
  const copy = (): void => {
    const done = (ok: boolean): void => setSaid(ok ? "Copied." : "Your browser did not allow copying. Select the command and copy it.");
    try { void navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); } catch { done(false); }
  };
  return (
    <div>
      <div className="raw" aria-label="Command">{text}</div>
      <div className="btns"><button type="button" className="btn" onClick={copy}>{label}</button></div>
      {said ? <p className="msg" role="status">{said}</p> : null}
    </div>
  );
}

/** What one item is, in plain words, by kind: a reviewer finding as readable text with its tag, a check that did not run with why and the command
 *  that runs it, anything else with its plain sentence and (full) its edit. */
export function ItemReading({ it, full }: { it: CheckItem; full: boolean }) {
  const k = holdKindOf(it).kind;
  if (k === "finding") {
    const f = findingOf(it.raw ?? it.plain);
    return (
      <>
        <b>{f.tag ? <><span className={`k ${f.tag}`}>{f.tag}</span> </> : null}{f.short}</b>
        <div className="do">{nextStep(it)}</div>
        <NoRun it={it} />
        {f.more || f.cut ? (
          <details><summary>Read the whole finding</summary>
            <div className="raw">{f.text}</div>
            {f.cut ? <p className="note">The run recorded only this much of the finding; it ends here in the run's own record.</p> : null}
          </details>
        ) : null}
      </>
    );
  }
  if (k === "notrun") {
    const w = notRunWhy(it.why);
    return (
      <>
        <b>A check did not run{it.file ? <>: <span className="mono">{it.file}</span></> : null}</b>
        <div className="do">{w ? `${w} ` : ""}{nextStep(it)}</div>
        <NoRun it={it} />
        {it.cmd ? <><CopyCommand cmd={it.cmd} cwd={it.cwd ?? null} />{it.cwd ? <p className="note">It runs from the <span className="mono">{it.cwd}</span> folder: the check's name puts its file there.</p> : null}</> : <p className="note">The run did not record the command for this check.</p>}
      </>
    );
  }
  const reading = diffReading(it.diff);
  return (
    <>
      <b>{it.file ? it.plain.replace(/[.\s]+$/, "") : it.plain}{it.file ? <>: <span className="mono">{it.file}</span></> : null}</b>
      <div className="do">{reading ? `${reading} ` : ""}{nextStep(it)}</div>
      <NoRun it={it} />
      {full ? <Diff it={it} /> : null}
    </>
  );
}

/** Have Loki fix the open findings: one action for every open reviewer finding of the run, with whether the server would take it. */
export interface FixAction { can: boolean; whyNot: string | null; busy: boolean; onFix: () => void; note: string }

/** What holds the label, one numbered entry per item (the count the whole Hub shows), grouped by kind, each with its reading and its controls. full: the To check
 *  tab (edits, every finding whole, the decision buttons). Otherwise the short form for the Overview's lead card. */
/** decideOff: the decisions route refuses this run (it takes decisions only on TESTED), so each item's decision buttons are drawn off with
 *  this reason. A run that takes decisions draws DecisionsView instead, whose buttons post. */
export function HoldList({ items, full, fix = null, decideOff = null, primaryFix = false }: { items: readonly CheckItem[]; full: boolean; fix?: FixAction | null; decideOff?: string | null; primaryFix?: boolean }) {
  const groups: HoldKindGroup<CheckItem>[] = groupHolding(dedupeByFile(items));
  let n = 0; // every item has its own number (the count the Hub shows); items of one kind stay together under the kind's title
  return (
    <>
      {full && decideOff ? <p className="note">{decideOff}</p> : null}
      {groups.map((g) => (
        <div key={g.key}>
          {g.items.length > 1 ? <div className="verdict" style={{ fontSize: 16, marginTop: 14 }}>{g.title}</div> : null}
          {g.items.map((it, i) => (
            <div className="item" key={`${it.id ?? it.raw ?? it.plain}-${i}`}>
              <span className="num">{++n}</span>
              <div>
                <ItemReading it={it} full={full} />
                {full && decideOff ? (
                  <div className="btns">
                    <button className="btn" disabled title={decideOff}>{g.kind === "finding" ? "It is fair as it is" : "It is fair"}</button>
                    <button className="btn" disabled title={decideOff}>Not fair</button>
                  </div>
                ) : null}
              </div>
            </div>
          ))}
          {g.kind === "finding" && fix && g.items.some((it) => !noRunHelps(it)) ? (
            <div style={{ marginLeft: 38, marginBottom: 14 }}>
              <div className="btns">
                <button className={`btn${primaryFix ? " pri" : ""}`} disabled={!fix.can || fix.busy} title={fix.can ? undefined : fix.whyNot ?? undefined} onClick={fix.onFix}>
                  {g.items.filter((it) => !noRunHelps(it)).length === 1 ? "Have Loki fix this" : `Have Loki fix these ${g.items.filter((it) => !noRunHelps(it)).length} findings`}
                </button>
              </div>
              <p className="note">{fix.can ? fix.note : fix.whyNot}</p>
            </div>
          ) : null}
        </div>
      ))}
    </>
  );
}

/** What holds the label in three groups (lib/model.ts itemGroups): "Loki can fix" (work, and checks that did not run) with the one fix button and
 *  its note worded from the pull request state; "Needs your decision" (decisions and review questions: the question and the decision buttons, never
 *  a fix button); "Notes" (disclosures: collapsed, the count only). start: the fix click's state on this screen (starting, running or the refusal). */
export function ItemSections({ items, full, fix = null, decideOff = null, primaryFix = false, start = null }: {
  items: readonly CheckItem[]; full: boolean; fix?: FixAction | null; decideOff?: string | null; primaryFix?: boolean; start?: { phase: StartPhase; text: string } | null;
}) {
  const g = advisedGroups(dedupeByFile(items)); // an item another run cannot help is under "Needs your decision", with its reason
  return (
    <>
      {g.fix.length > 0 ? (
        <div className="blk">
          <h4>Loki can fix <span>{g.fix.length}</span></h4>
          <HoldList items={g.fix} full={full} />
          <FixButton n={g.fix.length} fix={fix} primaryFix={primaryFix} start={start} />
        </div>
      ) : null}
      {g.decide.length > 0 ? (
        <div className="blk">
          <h4>Needs your decision <span>{g.decide.length}</span></h4>
          <HoldList items={g.decide} full={full} decideOff={decideOff} />
        </div>
      ) : null}
      {g.notes.length > 0 ? (
        <details className="blk"><summary>Notes: {g.notes.length}</summary><HoldList items={g.notes} full={full} /></details>
      ) : null}
    </>
  );
}

/** The one fix button under "Loki can fix", for the n items another run can help (lib/model.ts fixableItems). None when n is 0 or no action. */
function FixButton({ n, fix, primaryFix, start }: { n: number; fix: FixAction | null; primaryFix: boolean; start: { phase: StartPhase; text: string } | null }) {
  if (!fix || n === 0) return null;
  return (
    <div style={{ marginLeft: 38, marginBottom: 14 }}>
      <div className="btns">
        <button className={`btn${primaryFix ? " pri" : ""}`} disabled={!fix.can || fix.busy} title={fix.can ? undefined : fix.whyNot ?? undefined} onClick={fix.onFix}>
          {n === 1 ? "Have Loki fix this" : `Have Loki fix these ${n}`}
        </button>
      </div>
      <p className="note">{fix.note}</p>
      {start ? <p className={`msg${start.phase === "refused" || start.phase === "exited" ? " bad" : ""}`} role="status">{start.text}</p> : null}
    </div>
  );
}

/** The short list the Overview's lead card used before the Hub actions: kept for callers that draw items without controls. */
export function CheckItems({ items, full }: { items: readonly CheckItem[]; full: boolean }) {
  return <HoldList items={items} full={full} />;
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

/** Decide every item not yet decided fair, one after the other, and say how many were recorded. A refusal stops here and carries the server's reason; the ones before it stay recorded. */
export async function markAllFair(items: readonly { id: string; decision: Decision | null }[], post: (id: string, d: Decision) => Promise<unknown>): Promise<string> {
  const todo = items.filter((i) => i.decision === null);
  for (const it of todo) await post(it.id, "fair");
  return `Recorded: ${todo.length} items are fair.`;
}

export interface DecisionsProps {
  dec: RunDecisions; checks: readonly CheckItem[]; busy: boolean; msg: { t: string; bad: boolean } | null;
  onDecide: (id: string, d: Decision) => void; onReady: () => void; onSendBack: (id: string) => void;
  /** decide every item not yet decided, fair, in one press (drawn when two or more wait) */ onAll?: () => void;
  /** the one fix button under "Loki can fix" (optional: without it the groups draw no fix button) and its start's state */
  fix?: FixAction | null; primaryFix?: boolean; start?: { phase: StartPhase; text: string } | null;
}

/** The To check list with a decision per item, pure in its props, in the same three groups as every other run (lib/model.ts itemGroups): "Loki can
 *  fix" (with the one fix button when given), "Needs your decision", and "Notes" (collapsed, opened while any note is undecided). Every item keeps its
 *  decision buttons whichever group it is in, because marking the pull request ready needs every item decided fair. Buttons render only while the
 *  server says the run is decidable. */
export function DecisionsView({ dec, checks, busy, msg, onDecide, onReady, onSendBack, onAll, fix = null, primaryFix = false, start = null }: DecisionsProps) {
  const diffOf = (it: DecisionItem): CheckItem | null => checks.find((c) => c.id === it.id) ?? (it.file ? checks.find((c) => c.file === it.file) ?? null : null);
  const fair = dec.items.filter((i) => i.decision === "fair").length;
  const canReady = dec.decidable && dec.all_fair && dec.ready === null;
  // Each decision item as the check item it is (its class and edit from the checks route), keeping the decision route's id, raw line and advice.
  const rows = dec.items.map((it) => {
    const c = diffOf(it);
    const ci: CheckItem = c ? { ...c, id: it.id, raw: it.raw, advice: it.advice ?? c.advice } : { id: it.id, kind: it.kind, plain: it.plain, file: it.file, raw: it.raw, holds: true, diff: null, advice: it.advice };
    return { it, ci };
  });
  const g = advisedGroups(rows.map((r) => ({ ...r.ci, row: r })));
  let n = 0;
  const one = ({ row: { it, ci } }: { row: { it: DecisionItem; ci: CheckItem } }) => {
    const line = decisionLine(it, dec.decisions);
    return (
      <div className="item" key={it.id}>
        <span className="num">{++n}</span>
        <div>
          <ItemReading it={ci} full />
          <p className={`dline ${line.tone}`}>{line.text}</p>
          {dec.decidable ? (
            <div className="btns">
              <button className={`btn${it.decision === "fair" ? " on" : ""}`} disabled={busy} aria-pressed={it.decision === "fair"} onClick={() => onDecide(it.id, "fair")}>It is fair</button>
              <button className={`btn${it.decision === "not_fair" ? " on" : ""}`} disabled={busy} aria-pressed={it.decision === "not_fair"} onClick={() => onDecide(it.id, "not_fair")}>Not fair</button>
              {it.decision === "not_fair" && !dec.no_send_back ? <button className="btn" disabled={busy} onClick={() => onSendBack(it.id)}>Send back: restore the original test and rerun</button> : null}
            </div>
          ) : null}
          {it.decision === "not_fair" ? <p className="note">{dec.no_send_back ?? "Send back starts this work again from its issue or task, and the note on this decision goes to the new run as a direction it reads before its next plan or build step."}</p> : null}
          <details><summary>Details</summary><div className="raw">{`kind: ${it.kind}\nfile: ${it.file ?? "none named"}\nitem id: ${it.id}\nline as the receipt has it: ${it.raw}`}</div></details>
        </div>
      </div>
    );
  };
  const openNotes = g.notes.filter((x) => x.row.it.decision === null).length, undecided = dec.items.filter((i) => i.decision === null).length;
  return (
    <div className="dec">
      {dec.decidable && onAll && undecided > 1 ? <div className="btns"><button className="btn" disabled={busy} onClick={onAll}>Mark all {undecided} fair</button></div> : null}
      {g.fix.length > 0 ? (
        <div className="blk">
          <h4>Loki can fix <span>{g.fix.length}</span></h4>
          {g.fix.map(one)}
          <FixButton n={g.fix.length} fix={fix} primaryFix={primaryFix} start={start} />
        </div>
      ) : null}
      {g.decide.length > 0 ? (
        <div className="blk">
          <h4>Needs your decision <span>{g.decide.length}</span></h4>
          {g.decide.map(one)}
        </div>
      ) : null}
      {g.notes.length > 0 ? (
        <details className="blk" open={openNotes > 0}>
          <summary>Notes: {g.notes.length}{openNotes > 0 ? `, ${openNotes} not decided yet` : ""}</summary>
          {g.notes.map(one)}
        </details>
      ) : null}
      <div className="blk">
        {dec.ready ? <p className="plain"><b>Marked ready</b> by {whoWord(dec.ready.by)}, {when(dec.ready.at)}.{dec.ready.comment_posted ? " A comment on the pull request names who accepted which items." : " The comment on the pull request was not posted."}{dec.ready.status_set ? " The loki/receipt status says the items were accepted and it is ready to merge on your review." : ""}</p>
          : !dec.decidable ? <p className="plain">Only a finished run labelled TESTED with a sealed receipt takes decisions. This one reads {dec.display_label?.replace(/_/g, " ") ?? "no label"}.</p>
          : <p className="plain">{fair} of {dec.items.length} decided fair.{canReady ? " Every item is fair, so the pull request can be marked ready." : " Mark the pull request ready once every item is fair."} The signed receipt and its verdict do not change.</p>}
        {canReady ? <div className="btns"><button className="btn pri" disabled={busy} onClick={onReady}>Mark the pull request ready</button></div> : null}
      </div>
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
  );
}

/** The stateful To check decisions: reads GET decisions, posts each call, then reads the decisions again. null until the route answers; a route an
 *  older server does not serve (or any read failure) leaves the plain item list in place (onAbsent). */
export function Decisions({ source, run, checks, initial, onAbsent, fix = null, primaryFix = false, start = null }: {
  source: string; run: string; checks: readonly CheckItem[]; initial?: RunDecisions | null; onAbsent?: () => void; fix?: FixAction | null; primaryFix?: boolean; start?: { phase: StartPhase; text: string } | null;
}) {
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
  return <DecisionsView dec={dec} checks={checks} busy={busy} msg={msg} fix={fix} primaryFix={primaryFix} start={start}
    onDecide={(id, d) => void act(async () => { const r = await postDecision(source, run, id, d); if (r.retry) setRetry((o) => ({ ...o, [id]: r.retry! })); return d === "fair" ? "Recorded: it is fair." : `Recorded: not fair. ${r.no_send_back ?? "You can send the work back."}`; })}
    onAll={() => void act(() => markAllFair(dec.items, (id, d) => postDecision(source, run, id, d)))}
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
