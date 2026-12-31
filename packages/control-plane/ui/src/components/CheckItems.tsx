// What holds the label, one item per file, each with its plain reading and the edit itself (GET /v1/runs/:source/:run/checks). New file: the To check
// tab and the overview's lead card both draw these items, and WorkDetail.tsx stays the page that arranges them. The reading is factual only: lines
// added and removed. Loki never judges whether an edit is fair here; that is the person's call. On a TESTED run the person records that call
// per item (GET and POST /v1/runs/:source/:run/decisions), marks the pull request ready once every item is fair (POST .../ready), or sends the work
// back through the retry request the decisions route returns. Every button calls one of those routes; a refusal is shown in the server's words.
import { Button, CopyButton } from "./Controls";
import { Loading, Note, Tag } from "./Status";
import { useEffect, useRef, useState } from "react";
import { get, getDecisions, HttpError, markReady, postDecision, sendBack, type CheckItem, type Decision, type DecisionItem, type DecisionRecord, type RunDecisions } from "../api";
import { diffReading, type RunEvent } from "../lib/detail";
import { adviceOf, advisedGroups, ago, findingOf, groupHolding, holdKindOf, noRunHelps, noRunLine, notRunWhy, type HoldKindGroup, type StartPhase } from "../lib/model";
import { actionFailure } from "../lib/data";

/** Why an item matters, in one sentence, by kind. Only a person can judge intent, so a sentence asks for a read, never for a verdict. */
function why(it: { kind: string; raw?: string; plain?: string }): string {
  const k = holdKindOf(it).kind, kind = it.kind.toLowerCase();
  if (k === "finding") return "The reviewer says this is still wrong after Loki's fix round, so the work is not verified until it is fixed or you accept it.";
  if (k === "notrun") return "Nothing has proven what this check covers, so the work is not verified until it runs and passes.";
  if (kind.includes("weaken") || kind.includes("changed test")) return "Read the edit. If the test still checks what it used to, this is fine.";
  if (kind.includes("scope")) return "Read the edit and decide whether it belongs in this change.";
  if (kind.includes("fail") && !kind.startsWith("no fail")) return "Read why it failed before sending the work back.";
  return ""; // it is on the list because Loki counts it: the list says so once
}
const COUNTS = "Loki counts each of these as a reason the work is not verified.";
/** The sentence that stands once above a list: the one every item of it would say, or, when only some have a sentence of their own, what the others are. */
export function sharedStep(items: readonly CheckItem[]): string {
  const said = items.map(nextStep);
  if (items.length < 2) return "";
  if (said.every((x) => x === said[0])) return said[0]!;
  return said.some((x) => x === "") ? COUNTS : "";
}

/** The next step under an item: the model's advice when it gave one (items[].advice.next), else the fixed sentence by kind. */
export const nextStep = (it: CheckItem): string => adviceOf(it)?.next ?? why(it);
/** The line an item shows when the advice says another run cannot help it (its fix is not offered). */
function NoRun({ it, said }: { it: CheckItem; /** the list says above it that no run helps: only the reason stands here */ said: boolean }) {
  const why = adviceOf(it)?.why ?? "", line = !noRunHelps(it) ? "" : said ? why && `${why.charAt(0).toUpperCase()}${why.slice(1).replace(/[.\s]+$/, "")}.` : noRunLine(it);
  return line ? <p className="lk-text">{line}</p> : null;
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
    <div role="region" aria-label={`The edit to ${it.file ?? "this file"}`}>
      <p className="lk-f2 lk-sm">{diffReading(it.diff)}</p>
      <div className="lk-code lk-tall" tabIndex={0} role="group" aria-label="Lines of the edit">
        {it.diff.lines.map((l, i) => {
          const add = l.startsWith("+") && !l.startsWith("+++"), del = l.startsWith("-") && !l.startsWith("---");
          return <div key={i} className={`lk-dl${add ? " is-add" : del ? " is-del" : ""}`}><span /><span>{add ? "+" : del ? "-" : ""}</span><span>{add || del ? l.slice(1) : l || " "}</span></div>;
        })}
      </div>
      {it.diff.truncated ? <p className="lk-f3 lk-sm">The rest of this edit is longer than the page shows. Open the pull request to read all of it.</p> : null}
    </div>
  );
}

/** A command to run in a terminal, with a copy button. The command is shown whole; copying never changes it. */
export function CopyCommand({ cmd, cwd = null, label = "Copy the command" }: { cmd: string; cwd?: string | null; label?: string }) {
  const text = cwd ? `cd ${/^[A-Za-z0-9._/-]+$/.test(cwd) ? cwd : `'${cwd.replace(/'/g, "'\\''")}'`} && ${cmd}` : cmd;
  return (
    <div>
      <div className="lk-code lk-pad lk-mono" aria-label="Command">{text}</div>
      <div className="lk-line"><CopyButton text={text} label={label} /></div>
    </div>
  );
}

/** What one item is, in plain words, by kind: a reviewer finding as readable text with its tag, a check that did not run with why and the command
 *  that runs it, anything else with its plain sentence and (full) its edit. */
export function ItemReading({ it, full, shared = "", noRun = false }: { it: CheckItem; full: boolean; /** the list says above it that another run cannot fix its items */ noRun?: boolean; /** already said above the list (sharedStep) */ shared?: string }) {
  const k = holdKindOf(it).kind, step = nextStep(it) === shared ? "" : nextStep(it), line = (more: string) => (more || step ? <p className="lk-text">{[more, step].filter(Boolean).join(" ")}</p> : null);
  if (k === "finding") {
    const f = findingOf(it.raw ?? it.plain);
    return (
      <>
        <b>{f.tag ? <><Tag>{f.tag}</Tag> </> : null}{f.short}</b>
        {line("")}
        <NoRun it={it} said={noRun} />
        {f.more || f.cut ? (
          <details><summary className="lk-tap">Read the whole finding</summary>
            <div className="lk-code lk-pad lk-mono">{f.text}</div>
            {f.cut ? <p className="lk-f3 lk-sm">The run recorded only this much of the finding; it ends here in the run's own record.</p> : null}
          </details>
        ) : null}
      </>
    );
  }
  if (k === "notrun") {
    const w = notRunWhy(it.why);
    return (
      <>
        <b>A check did not run{it.file ? <>: <span className="lk-mono">{it.file}</span></> : null}</b>
        {line(w ?? "")}
        <NoRun it={it} said={noRun} />
        {it.cmd ? <><CopyCommand cmd={it.cmd} cwd={it.cwd ?? null} />{it.cwd ? <p className="lk-f3 lk-sm">It runs from the <span className="lk-mono">{it.cwd}</span> folder: the check's name puts its file there.</p> : null}</> : <p className="lk-f3 lk-sm">{it.cmd === null || it.class ? "The run did not record the command for this check." : "The command for this check is not known here."}</p>}
      </>
    );
  }
  const reading = diffReading(it.diff);
  return (
    <>
      <b>{it.file ? it.plain.replace(/[.\s]+$/, "") : it.plain}{it.file ? <>: <span className="lk-mono">{it.file}</span></> : null}</b>
      {line(reading ?? "")}
      <NoRun it={it} said={noRun} />
      {full ? <Diff it={it} /> : null}
    </>
  );
}

/** Have Loki fix the open findings: one action for every open reviewer finding of the run. The page makes one only when the server would take it. */
export interface FixAction { busy: boolean; onFix: () => void; note: string }

/** What holds the label, one entry per item (the count the whole Hub shows), grouped by kind, each with its reading. full: every edit and every finding whole.
 *  A run that takes decisions draws DecisionsView instead, whose buttons post; one that does not shows no decision button. */
export function HoldList({ items, full }: { items: readonly CheckItem[]; full: boolean }) {
  const groups: HoldKindGroup<CheckItem>[] = groupHolding(dedupeByFile(items));
  const all = sharedStep(items), noRun = items.length > 1 && items.every(noRunHelps);
  return (
    <>
      {all ? <p className="lk-f2">{all}</p> : null}
      {noRun ? <p className="lk-f2">Another run cannot fix these {items.length}. They need your decision.</p> : null}
      {groups.map((g) => { const shared = all && all !== COUNTS ? all : sharedStep(g.items); return (
        <div key={g.key}>
          {g.items.length > 1 ? <h2 className="lk-h2">{g.title}</h2> : null}
          {shared && shared !== all && shared !== COUNTS ? <p className="lk-f2">{shared}</p> : null}
          {g.items.map((it, i) => (
            <div className="lk-sect lk-long" key={`${it.id ?? it.raw ?? it.plain}-${i}`}>
              <div><ItemReading it={it} full={full} shared={shared} noRun={noRun} /></div>
            </div>
          ))}
        </div>
      ); })}
    </>
  );
}

/** What holds the label in three groups (lib/model.ts itemGroups): "Loki can fix" (work, and checks that did not run) with the one fix button and
 *  its note worded from the pull request state; "Needs your decision" (decisions and review questions: the question and the decision buttons, never
 *  a fix button); "Notes" (disclosures: collapsed, the count only). start: the fix click's state on this screen (starting, running or the refusal). */
export function ItemSections({ items, full, fix = null, primaryFix = false, start = null }: {
  items: readonly CheckItem[]; full: boolean; fix?: FixAction | null; primaryFix?: boolean; start?: { phase: StartPhase; text: string } | null;
}) {
  const g = advisedGroups(dedupeByFile(items)); // an item another run cannot help is under "Needs your decision", with its reason
  return (
    <>
      {g.fix.length > 0 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Loki can fix <span className="lk-f3">{g.fix.length}</span></h2>
          <HoldList items={g.fix} full={full} />
          <FixButton n={g.fix.length} fix={fix} primaryFix={primaryFix} start={start} />
        </div>
      ) : null}
      {g.decide.length > 0 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Needs your decision <span className="lk-f3">{g.decide.length}</span></h2>
          <HoldList items={g.decide} full={full} />
        </div>
      ) : null}
      {g.notes.length > 0 ? (
        <details className="lk-sect"><summary className="lk-tap">Notes: {g.notes.length}</summary><HoldList items={g.notes} full={full} /></details>
      ) : null}
    </>
  );
}

/** The one fix button under "Loki can fix", for the n items another run can help (lib/model.ts fixableItems). None when n is 0 or no action. */
function FixButton({ n, fix, primaryFix, start }: { n: number; fix: FixAction | null; primaryFix: boolean; start: { phase: StartPhase; text: string } | null }) {
  if (!fix || n === 0) return null;
  return (
    <div>
      <div className="lk-line">
        <Button kind={primaryFix ? "main" : "quiet"} busy={fix.busy} onClick={fix.onFix}>
          {n === 1 ? "Have Loki fix this" : `Have Loki fix these ${n}`}
        </Button>
      </div>
      <p className="lk-f3 lk-sm">{fix.note}</p>
      {start ? <Note tone={start.phase === "refused" || start.phase === "exited" ? "bad" : "ok"}>{start.text}</Note> : null}
    </div>
  );
}

/** Who decided, in words: the server records "local" for the owner of this Control Plane, as its ready route words it. */
export const whoWord = (by: string | null): string => (!by ? "someone" : by === "local" ? "the owner of this Control Plane" : by);
const when = (at: string | null): string => (at ? `${ago(at)} (${at.slice(0, 16).replace("T", " ")} UTC)` : "");

/** Read through the Hub client so a scoped session can inspect the seal without putting a token in the URL. */
function NewSeal({ href, hash }: { href: string; hash: string }) {
  const [seal, setSeal] = useState<RunEvent | null>(null);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const read = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const { events } = await get<{ events: RunEvent[] }>(href, { fresh: true });
      const e = events[0];
      if (events.length !== 1 || e.type !== "receipt.sealed" || e.data.receipt_sha256 !== hash) throw new Error();
      setSeal(e);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return seal ? <pre className="lk-code lk-pad lk-mono">{JSON.stringify(seal, null, 2)}</pre> : <>
    <Button busy={busy} onClick={read}>View the new seal</Button>
    {failed ? <Note tone="bad">Could not confirm this receipt. Refresh the run and try again.</Note> : null}
  </>;
}

/** A later receipt can remove the entire list of holding items. Its predecessor's disputes still belong to the run. */
export function DisputeHistory({ dec }: { dec: RunDecisions }) {
  const history = dec.decisions.filter(d => d.dispute?.status === "historical");
  if (!history.length) return null;
  const evidence = history[0].dispute?.evidence;
  const sealPath = `/v1/runs/${encodeURIComponent(dec.source_id)}/${encodeURIComponent(dec.run_id)}/events?after=`;
  return <details className="lk-sect">
    <summary className="lk-tap">Historical disputes ({history.length})</summary>
    {history.map(d => <p className="lk-text" key={d.id}>
      {d.item_file ?? d.item_kind} on receipt <code title={d.receipt_sha256}>{d.receipt_sha256.slice(0, 12)}</code>.
      {" "}Opened by {whoWord(d.by)}, {when(d.at)}.{d.dispute?.resolved_by_decision ? " Resolved before the new seal." : ""}
      {d.note ? ` ${d.note}` : ""}
    </p>)}
    {evidence && evidence.receipt_sha256 === dec.receipt_sha256 && evidence.href.startsWith(sealPath) && /^\d+&limit=1$/.test(evidence.href.slice(sealPath.length))
      ? <NewSeal key={evidence.href + evidence.receipt_sha256} href={evidence.href} hash={evidence.receipt_sha256} /> : null}
  </details>;
}

/** The one line under an item: its decision on the current receipt, else a stale decision on an earlier receipt, else not decided. */
export function decisionLine(it: DecisionItem, history: readonly DecisionRecord[]): { text: string; decided: boolean } {
  if (it.decision === "fair") return { text: `Decided fair by ${whoWord(it.decided_by)}, ${when(it.decided_at)}.${it.note ? ` Note: ${it.note}` : ""}`, decided: true };
  if (it.decision === "not_fair") return { text: `Decided not fair by ${whoWord(it.decided_by)}, ${when(it.decided_at)}.${it.note ? ` Note: ${it.note}` : ""}`, decided: true };
  const old = history.find((h) => h.item_id === it.id && h.stale);
  if (old) return { text: `Stale: ${whoWord(old.by)} decided ${old.decision === "fair" ? "fair" : "not fair"} ${when(old.at)}, on an earlier receipt. The run was sealed again since, so decide again.`, decided: false };
  return { text: "Not decided yet.", decided: false };
}

type Shown = { id: string; decision: Decision | null };
type Reread = () => Promise<{ items: readonly Shown[] }>;
/** The items that still stand as this page showed them, read again now: a later "fair" wins on the server, so it must not land on an objection nobody here saw. */
async function stillAsShown(shown: readonly Shown[], reread: Reread): Promise<Shown[]> {
  const now = new Map((await reread()).items.map((i) => [i.id, i.decision]));
  return shown.filter((i) => now.get(i.id) === i.decision);
}

/** Decide every item not yet decided fair, one after the other, and say how many were recorded. A refusal stops here and carries the server's reason; the ones before it stay recorded. */
export async function markAllFair(items: readonly Shown[], post: (id: string, d: Decision) => Promise<unknown>, reread?: Reread): Promise<string> {
  const todo = (reread ? await stillAsShown(items, reread) : items).filter((i) => i.decision === null);
  for (const it of todo) await post(it.id, "fair");
  return `Recorded: ${todo.length} ${todo.length === 1 ? "item is" : "items are"} fair.`;
}

export interface DecisionsProps {
  dec: RunDecisions; checks: readonly CheckItem[]; busy: boolean; msg: { t: string; bad: boolean } | null;
  onDecide: (id: string, d: Decision) => void; onReady: () => void; onSendBack: (id: string) => void;
  /** decide every item not yet decided, fair, in one press (drawn when two or more wait) */ onAll?: () => void;
  /** the one fix button under "Loki can fix" (optional: without it the groups draw no fix button) and its start's state */
  fix?: FixAction | null; primaryFix?: boolean; /** false: another button of the page is the main one */ primaryReady?: boolean; start?: { phase: StartPhase; text: string } | null;
}

/** The To check list with a decision per item, pure in its props, in the same three groups as every other run (lib/model.ts itemGroups): "Loki can
 *  fix" (with the one fix button when given), "Needs your decision", and "Notes" (collapsed, opened while any note is undecided). Every item keeps its
 *  decision buttons whichever group it is in, because marking the pull request ready needs every item decided fair. Buttons render only while the
 *  server says the run is decidable. */
export function DecisionsView({ dec, checks, busy, msg, onDecide, onReady, onSendBack, onAll, fix = null, primaryFix = false, primaryReady = true, start = null }: DecisionsProps) {
  const diffOf = (it: DecisionItem): CheckItem | null => checks.find((c) => c.id === it.id) ?? checks.find((c) => !c.id && c.file === it.file && c.raw === it.raw) ?? null;
  const fair = dec.items.filter((i) => i.decision === "fair").length;
  const canReady = dec.decidable && dec.all_fair && dec.ready === null;
  // Each decision item as the check item it is (its class and edit from the checks route), keeping the decision route's id, raw line and advice.
  const rows = dec.items.map((it) => {
    const c = diffOf(it);
    const ci: CheckItem = c ? { ...c, id: it.id, raw: it.raw, advice: it.advice ?? c.advice } : { id: it.id, kind: it.kind, plain: it.plain, file: it.file, raw: it.raw, holds: true, diff: null, advice: it.advice };
    return { it, ci };
  });
  const g = advisedGroups(rows.map((r) => ({ ...r.ci, row: r })));
  const shared = sharedStep(rows.map((r) => r.ci));
  const one = ({ row: { it, ci } }: { row: { it: DecisionItem; ci: CheckItem } }) => {
    const line = decisionLine(it, dec.decisions);
    const dispute = it.dispute;
    return (
      <div className="lk-sect lk-long" key={it.id}>
        <div>
          <ItemReading it={ci} full shared={shared} />
          <p className={line.decided ? "lk-text" : "lk-f2 lk-text"}>{line.text}</p>
          {dispute ? <p className="lk-f3 lk-sm">Dispute {dispute.status} with {whoWord(dispute.owner)}.</p> : null}
          {dec.decidable ? (
            <div className="lk-line">
              <Button active={it.decision === "fair"} disabled={busy} aria-pressed={it.decision === "fair"} onClick={() => onDecide(it.id, "fair")}>It is fair</Button>
              <Button active={it.decision === "not_fair"} disabled={busy} aria-pressed={it.decision === "not_fair"} onClick={() => onDecide(it.id, "not_fair")}>Not fair</Button>
              {it.decision === "not_fair" && !dec.no_send_back ? <Button disabled={busy} onClick={() => onSendBack(it.id)}>Send back: restore the original test and rerun</Button> : null}
            </div>
          ) : null}
          {it.decision === "not_fair" ? <p className="lk-f3 lk-sm">{dec.no_send_back ?? "Send back starts this work again from its issue or task, and the note on this decision goes to the new run as a direction it reads before its next plan or build step."}</p> : null}
          <details><summary className="lk-tap">Details</summary><div className="lk-code lk-pad lk-mono">{`kind: ${it.kind}\nfile: ${it.file ?? "none named"}\nitem id: ${it.id}\nline as the receipt has it: ${it.raw}`}</div></details>
        </div>
      </div>
    );
  };
  const openNotes = g.notes.filter((x) => x.row.it.decision === null).length, undecided = dec.items.filter((i) => i.decision === null).length;
  return (
    <div data-testid="decisions">
      <p className="lk-f2 lk-long">Receipt <code>{dec.receipt_sha256 ?? "unavailable"}</code>. Accepting review items records a human decision. The receipt's evidence and verdict stay as recorded.</p>
      <DisputeHistory dec={dec} />
      {shared ? <p className="lk-f2">{shared}</p> : null}
      {dec.decidable && onAll && undecided > 1 ? <div className="lk-line"><Button disabled={busy} onClick={onAll}>{`Mark all ${undecided} fair`}</Button></div> : null}
      {g.fix.length > 0 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Loki can fix <span className="lk-f3">{g.fix.length}</span></h2>
          {g.fix.map(one)}
          <FixButton n={g.fix.length} fix={fix} primaryFix={primaryFix} start={start} />
        </div>
      ) : null}
      {g.decide.length > 0 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Needs your decision <span className="lk-f3">{g.decide.length}</span></h2>
          {g.decide.map(one)}
        </div>
      ) : null}
      {g.notes.length > 0 ? (
        <details className="lk-sect" open={openNotes > 0}>
          <summary className="lk-tap">Notes: {g.notes.length}{openNotes > 0 ? `, ${openNotes} not decided yet` : ""}</summary>
          {g.notes.map(one)}
        </details>
      ) : null}
      <div className="lk-sect">
        {dec.ready ? <p className="lk-text"><b>Marked ready</b> by {whoWord(dec.ready.by)}, {when(dec.ready.at)}.{dec.ready.comment_posted ? " A comment on the pull request names who accepted which items." : " The comment on the pull request was not posted."}{dec.ready.status_set ? " The loki/receipt status says the items were accepted and it is ready to merge on your review." : ""}</p>
          : !dec.decidable ? <p className="lk-text">Only a finished run labelled TESTED with a sealed receipt takes decisions. This one reads {dec.display_label?.replace(/_/g, " ") ?? "no label"}.</p>
          : <p className="lk-text">{fair} of {dec.items.length} decided fair.{canReady ? " Every item is fair, so the pull request can be marked ready." : " Mark the pull request ready once every item is fair."} The signed receipt and its verdict do not change.</p>}
        {canReady ? <div className="lk-line"><Button kind={primaryReady ? "main" : "quiet"} busy={busy} onClick={onReady}>Mark the pull request ready</Button></div> : null}
      </div>
      <div role="status">{msg ? <Note tone={msg.bad ? "bad" : "ok"}>{msg.t}</Note> : null}</div>
    </div>
  );
}

/** The stateful To check decisions: reads GET decisions, posts each call, then reads the decisions again. null until the route answers; a route an
 *  older server does not serve (or any read failure) leaves the plain item list in place (onAbsent). */
interface DecisionsPanelProps {
  source: string; run: string; checks: readonly CheckItem[]; initial?: RunDecisions | null; onAbsent?: () => void; fix?: FixAction | null; primaryFix?: boolean; primaryReady?: boolean; start?: { phase: StartPhase; text: string } | null;
}

export function Decisions(props: DecisionsPanelProps) {
  return <DecisionRead key={JSON.stringify([props.source, props.run, props.initial?.receipt_sha256])} {...props} />;
}

function DecisionRead({ source, run, checks, initial, onAbsent, fix = null, primaryFix = false, primaryReady = true, start = null }: DecisionsPanelProps) {
  const [dec, setDec] = useState<RunDecisions | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const lock = useRef(false);
  const reload = async (): Promise<RunDecisions> => {
    const d = await getDecisions(source, run);
    if (d.source_id !== source || d.run_id !== run || (initial?.receipt_sha256 && d.receipt_sha256 !== initial.receipt_sha256))
      throw new Error("The receipt changed. Refresh this run before reviewing its decisions.");
    return d;
  };
  useEffect(() => {
    let live = true;
    reload().then(d => { if (live) { setDec(d); setFailed(null); } }, e => {
      if (!live) return;
      setDec(null);
      if (e instanceof HttpError && e.status === 404) onAbsent?.();
      else setFailed((e as Error).message);
    });
    return () => { live = false; };
  }, [source, run, again]); // eslint-disable-line react-hooks/exhaustive-deps -- the keyed reader owns one run and receipt
  if (!dec) return failed ? <><Note tone="warn">{failed}</Note><Button onClick={() => { setFailed(null); setAgain(n => n + 1); }}>Try again</Button><HoldList items={checks} full /></> : <Loading what="Reading the receipt decisions" rows={2} />;
  const pin = dec.receipt_sha256;
  const act = async (f: () => Promise<string>): Promise<void> => {
    if (!pin || !dec.decidable || lock.current) return;
    lock.current = true;
    setBusy(true);
    try { setMsg({ t: await f(), bad: false }); } catch (e) { setMsg({ t: actionFailure(e), bad: true }); }
    try { setDec(await reload()); } catch (e) {
      setDec(null);
      setFailed(`The current decisions could not be confirmed. ${(e as Error).message}`);
    } finally { lock.current = false; setBusy(false); }
  };
  return <DecisionsView dec={pin ? dec : { ...dec, decidable: false }} checks={checks} busy={busy} msg={msg} fix={fix} primaryFix={primaryFix} primaryReady={primaryReady} start={start}
    onDecide={(id, d) => void act(async () => {
      if (d === "fair" && !(await stillAsShown(dec.items.filter(x => x.id === id), reload)).length) return "This item was decided since this page read it. Review the latest item.";
      const r = await postDecision(source, run, id, d, undefined, dec.receipt_sha256);
      if (r.decision.decision !== d) return "The existing decision stands. Review the latest item.";
      return d === "fair" ? "Recorded: it is fair." : `Recorded: not fair. ${r.no_send_back ?? "You can send the work back."}`;
    })}
    onAll={() => void act(() => markAllFair(dec.items, (id, d) => postDecision(source, run, id, d, undefined, dec.receipt_sha256), reload))}
    onReady={() => void act(async () => { const r = await markReady(source, run, dec.receipt_sha256); return r.existing ? "This pull request was already marked ready on this receipt." : `The pull request is marked ready for review.${r.comment_posted ? " A comment on it names the accepted items." : ""}`; })}
    onSendBack={(id) => void act(async () => {
      // Never reuse a retry offer across a new seal or a later resolution.
      const it = dec.items.find(x => x.id === id);
      if (it?.decision !== "not_fair") throw new Error("Refresh this item before sending it back.");
      const r = (await postDecision(source, run, id, "not_fair", it.note ?? undefined, dec.receipt_sha256)).retry;
      if (!r) throw new Error("The server did not return a retry request for this item, so nothing was sent.");
      const sent = await sendBack(r);
      if (sent.deduped) return "The Hub confirmed the original retry request. Check the run for its current state.";
      const say = sent.say ?? (sent.queued ? "Sent back: a retry is queued." : "Sent back: the retry request was accepted.");
      return `${say}${sent.tries_note ? ` ${sent.tries_note}` : ""}`;
    })} />;
}
