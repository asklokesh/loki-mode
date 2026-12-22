// The plan a long goal shows before it builds, on the goal's page: its lines, each one to change or drop, how long Loki waits before it builds by itself, and one Go.
// New file: Goals.tsx owns the goal page and is long already, and no component owns this step (the words go to the goal's record through POST /v1/programs/:id/plan).
// PlanView is pure in its props (tests draw every state from fixed data); PlanStep reads the plan, keeps it fresh while it waits, and sends the words.
import { useCallback, useEffect, useRef, useState } from "react";
import { getGoalPlan, HttpError, sendGoalPlan, type GoalPlan, type PlanLine } from "../api";
import { ago } from "../lib/model";
import { labelClass } from "../lib/pages";
import { Icon } from "./Icon";
import { Loading, Say } from "./Shell";

/** The time left before Loki builds by itself, in words; "now" once it is up. null: no time was set. */
export function leftOf(until: string | null | undefined, now: number): string | null {
  const t = until ? Date.parse(until) : NaN;
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.ceil((t - now) / 1000));
  if (s === 0) return "now";
  return s >= 60 ? `${Math.floor(s / 60)}\u00a0min ${String(s % 60).padStart(2, "0")}\u00a0s` : `${s}\u00a0s`; // no break inside a time
}
const ONE = (t: string): string => t.replace(/\s+/g, " ").trim();
const WHERE = { terminal: "in a terminal", record: "in the goal's record" } as const;

export interface PlanViewProps {
  plan: GoalPlan | null; err: { status: number; message: string } | null; loading: boolean; now: number; busy: boolean;
  /** nothing works on the goal: it was held until somebody says go, and is continued after that */ held?: boolean;
  /** what the last send came to, and the words that were sent and are not read yet */
  said: { t: string; bad: boolean } | null; sent: readonly string[];
  /** the words, as `loki answer` takes them; the view says which line they are about */
  onSend: (words: { change: string } | { go: true }, about: string) => void; onRetry: () => void;
}
/** Nothing more comes of asking again: a plan that was shown does not wait any more, or this goal cannot be read here. A changed line takes the plan off the page
 *  until Loki has planned again, and then it waits once more. Pure. */
export const planOver = (plan: GoalPlan | null, err: PlanViewProps["err"]): boolean => (plan === null ? err?.status === 403 || err?.status === 404 : !!plan.shown && !plan.waiting);
type Edit = { id: string; kind: "change" | "drop" } | "add" | null;

function Line({ l, edit, text, busy, setEdit, setText, send }: { l: PlanLine; edit: Edit; text: string; busy: boolean; setEdit: (e: Edit) => void; setText: (t: string) => void; send: () => void }) {
  const dropped = l.state === "dropped", mine = edit !== null && edit !== "add" && edit.id === l.id ? edit : null, f = `plan-${l.id}`;
  return (
    <li className="ln">
      <span className={`st ${dropped ? "idle" : l.state === "proven" ? "ok" : "idle"}`}>{dropped ? <Icon id="x" /> : l.state === "proven" ? <Icon id="done" /> : null}</span>
      <span className="clip" style={dropped ? { textDecoration: "line-through" } : undefined}><b>{l.id}</b> {l.text}</span>
      <span className="ev" style={{ fontFamily: "var(--sans)" }}>{dropped ? "Dropped" : l.state === "proven" ? "Proven" : "Will be built"}</span>
      {dropped ? null : (
        <span className="why">
          {mine ? (
            <form onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEdit(null); } }}>
              <label className="f" htmlFor={f} style={{ marginTop: 6 }}>{mine.kind === "change" ? `New words for ${l.id}` : `Why drop ${l.id}`}</label>
              <input className="inp" id={f} type="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
              <span className="btns" style={{ marginTop: 8 }}>
                <button type="submit" className={mine.kind === "drop" ? "btn bad" : "btn pri"} disabled={busy || !ONE(text)}>{mine.kind === "change" ? "Change the line" : "Drop the line"}</button>
                <button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button>
              </span>
            </form>
          ) : (
            <>
              <button type="button" className="linkish" style={{ marginTop: 0, marginRight: 14 }} disabled={busy} aria-label={`Change line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "change" }); setText(l.text); }}>Change</button>
              <button type="button" className="linkish" style={{ marginTop: 0 }} disabled={busy} aria-label={`Drop line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "drop" }); setText(""); }}>Drop</button>
            </>
          )}
        </span>
      )}
    </li>
  );
}

/** The step, drawn. Five states: reading, could not read, planning again (what was sent stays on the page), nothing waiting (a plan was shown and the build went on), and the plan itself. A goal with no plan shown draws nothing. */
export function PlanView({ plan, err, loading, now, busy, held, said, sent, onSend, onRetry }: PlanViewProps) {
  const [edit, setEdit] = useState<Edit>(null), [text, setText] = useState("");
  if (err && (err.status === 403 || err.status === 404)) return null; // the goal page says where goals can be read
  if (!plan && err) return <div className="card"><h3>The plan</h3><div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div></div>;
  if (!plan) return loading ? <div className="card"><Loading what="Reading the plan" rows={2} /></div> : null;
  if (!plan.waiting) return plan.shown ? <p className="note">No plan is waiting for your go. It was shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : said && !said.bad ? <p className="note" role="status">Loki is planning again with your change. The new plan shows here, and its time starts over.</p> : null;
  const left = leftOf(plan.shown?.until, now), live = plan.lines.filter((l) => l.state !== "dropped").length;
  const send = (): void => {
    if (!edit || busy) return;
    const t = ONE(text);
    if (!t) return;
    const words = edit === "add" ? `add line: ${t}` : `${edit.kind} ${edit.id}: ${t}`;
    onSend({ change: words }, edit === "add" ? "add a line" : `${edit.kind} ${edit.id}`);
    setEdit(null); setText("");
  };
  return (
    <div className="card lead" aria-labelledby="plan-h">
      <div className="ihead"><h3 id="plan-h">The plan, before it builds</h3><span className={labelClass("BLOCKED")}>Waiting for your go</span></div>
      <p className="plain">
        Loki shows its plan first, so you can change a line or drop it. {left === null ? (held ? "Press Go, then continue the goal below: it builds after that." : "It builds when you say go.") : left === "now" ? "The time is up, so it starts building about now." : <>It builds by itself in <b role="timer">{left}</b>.</>}{" "}
        {held ? "A changed line makes Loki plan again when you continue the goal." : `A changed line makes Loki plan again${left === null ? "" : ", and the time starts over"}.`}
      </p>
      {plan.lines.length === 0 ? <p className="plain">The plan has no line to show yet.</p> : <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{plan.lines.map((l) => <Line key={l.id} l={l} edit={edit} text={text} busy={busy} setEdit={setEdit} setText={setText} send={send} />)}</ul>}
      {edit === "add" ? (
        <form onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEdit(null); } }}>
          <label className="f" htmlFor="plan-add">The new line, in your words</label>
          <input className="inp" id="plan-add" type="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
          <div className="btns"><button type="submit" className="btn pri" disabled={busy || !ONE(text)}>Add the line</button><button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
        </form>
      ) : null}
      <div className="btns">
        <button type="button" className="btn pri" disabled={busy || live === 0} onClick={() => onSend({ go: true }, "go")}><Icon id="run" />{busy ? "Sending" : "Go"}</button>
        {edit === "add" ? null : <button type="button" className="btn" disabled={busy} onClick={() => { setEdit("add"); setText(""); }}>Add a line</button>}
      </div>
      {said ? <p className={`msg${said.bad ? " bad" : ""}`} role={said.bad ? "alert" : "status"}>{said.t}</p> : null}
      {sent.length ? <p className="note">Sent, not read yet: {sent.join(", ")}.</p> : null}
      {plan.text || plan.how.length ? (
        <details><summary>The whole plan, and the words Loki reads</summary>
          {plan.text ? <div className="raw">{plan.text}</div> : null}
          {plan.how.length ? <p className="plain">Or write it yourself in the message box, in these words: {plan.how.map((h, i) => <span key={h}>{i ? ", " : ""}<Say text={`\`${h}\``} /></span>)}.</p> : null}
          {plan.shown ? <p className="note">Shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : null}
        </details>
      ) : null}
    </div>
  );
}

const POLL_MS = 5000;
/** Reads the plan of one goal, again every few seconds until it is over (planOver), and sends the words. stamp changes when the goal's own read changes, which reads the plan once more. */
export function PlanStep({ id, repo, stamp, held, waits, onMoved }: { id: string; repo: string; stamp: string; held?: boolean; /** what the goal's own read says: its plan waits for a go */ waits?: boolean; /** told when the plan says something else than that read, or was made again, so the page reads the goal at once and both say the same */ onMoved?: () => void }) {
  const [plan, setPlan] = useState<GoalPlan | null>(null), [err, setErr] = useState<PlanViewProps["err"]>(null), [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now()), [busy, setBusy] = useState(false), [said, setSaid] = useState<PlanViewProps["said"]>(null), [sent, setSent] = useState<string[]>([]);
  const waiting = plan?.waiting === true, over = planOver(plan, err), shownAt = useRef<string | null>(null);
  const seen = useRef<string | null>(null), told = useRef(onMoved); told.current = onMoved;
  useEffect(() => {
    if (!plan) return;
    const at = plan.shown?.at ?? "", moved = seen.current !== null && seen.current !== at;
    seen.current = at;
    if (moved || plan.waiting !== (waits === true)) told.current?.();
  }, [plan]); // eslint-disable-line react-hooks/exhaustive-deps
  const read = useCallback((): void => {
    getGoalPlan(id, repo).then((p) => { setPlan(p); setErr(null); setLoading(false); if (p.shown?.at !== shownAt.current || !p.waiting) { shownAt.current = p.shown?.at ?? null; setSent([]); } })
      .catch((e: unknown) => { setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); setLoading(false); });
  }, [id, repo]);
  useEffect(() => { read(); }, [read, stamp]);
  useEffect(() => { if (over) return; const t = setInterval(read, POLL_MS); return () => clearInterval(t); }, [over, read]);
  useEffect(() => { if (!waiting) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [waiting]);
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 300); return () => clearTimeout(t); }, []);
  const onSend = (words: { change: string } | { go: true }, about: string): void => {
    setBusy(true); setSaid(null);
    sendGoalPlan(id, repo, words).then((r) => { setSaid({ t: `Sent. ${r.applies ?? ""}`.trim(), bad: false }); setSent((x) => [...x, about]); told.current?.(); setTimeout(read, 1500); })
      .catch((e: unknown) => { setSaid({ t: (e as Error).message, bad: true }); if (e instanceof HttpError && e.status === 409) read(); })
      .finally(() => setBusy(false));
  };
  return <PlanView plan={plan} err={err} loading={loading && late} now={now} busy={busy} held={held} said={said} sent={sent} onSend={onSend} onRetry={() => { setLoading(true); setErr(null); read(); }} />;
}
