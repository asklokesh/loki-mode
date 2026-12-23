// The plan a long goal shows before it builds, on the goal's page: its lines, each one to change or drop, how long Loki waits before it builds by itself, and one Go.
// New file: Goals.tsx owns the goal page and is long already, and no component owns this step (the words go to the goal's record through POST /v1/programs/:id/plan).
// PlanView is pure in its props (tests draw every state from fixed data); PlanStep reads the plan, keeps it fresh while it waits, and sends the words.
import { useCallback, useEffect, useRef, useState } from "react";
import { getGoalPlan, HttpError, sendGoalPlan, type GoalPlan, type PlanLine } from "../api";
import { ago } from "../lib/model";
import { useLive } from "../lib/touch";
import { Button, TextField } from "./Controls";
import { Icon } from "./Icon";
import { Say } from "./Shell";
import { ErrorNote, Loading, Note, StateMark } from "./Status";
import { usePhone } from "./Table";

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
  const dropped = l.state === "dropped", mine = edit !== null && edit !== "add" && edit.id === l.id ? edit : null;
  return (
    <li data-testid="plan-line">
      <Icon id={dropped ? "x" : l.state === "proven" ? "check" : "dash"} tone={l.state === "proven" ? "ok" : "f3"} />
      <div>
        <span className={dropped ? "lk-f3" : undefined}><b>{l.id}</b> {dropped ? <s>{l.text}</s> : l.text}</span>
        {mine ? (
          <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEdit(null); } }}>
            <TextField label={mine.kind === "change" ? `New words for ${l.id}` : `Why drop ${l.id}`} kind="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
            <div className="lk-line">
              <Button type="submit" kind={mine.kind === "drop" ? "harm" : "quiet"} disabled={busy || !ONE(text)}>{mine.kind === "change" ? "Change the line" : "Drop the line"}</Button>
              <Button kind="plain" onClick={() => setEdit(null)}>Cancel</Button>
            </div>
          </form>
        ) : null}
      </div>
      {dropped ? <span className="lk-sm lk-f3">Dropped</span> : mine ? <span /> : (
        <span className="lk-line">
          <Button kind="plain" small className="lk-tap" disabled={busy} aria-label={`Change line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "change" }); setText(l.text); }}>Change</Button>
          <Button kind="plain" small className="lk-tap" disabled={busy} aria-label={`Drop line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "drop" }); setText(""); }}>Drop</Button>
        </span>
      )}
    </li>
  );
}

/** The step, drawn. Five states: reading, could not read, planning again (what was sent stays on the page), nothing waiting (a plan was shown and the build went on), and the plan itself. A goal with no plan shown draws nothing. */
export function PlanView({ plan, err, loading, now, busy, held, said, sent, onSend, onRetry }: PlanViewProps) {
  const [edit, setEdit] = useState<Edit>(null), [text, setText] = useState("");
  const phone = usePhone();
  if (err && (err.status === 403 || err.status === 404)) return null; // the goal page says where goals can be read
  if (!plan && err) return <section className="lk-sect" aria-label="The plan" data-testid="goal-plan"><ErrorNote title="The plan could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /></section>;
  if (!plan) return loading ? <section className="lk-sect" aria-label="The plan" data-testid="goal-plan"><Loading what="Reading the plan" rows={2} /></section> : null;
  if (!plan.waiting) return plan.shown ? <p className="lk-f3 lk-sm" data-testid="goal-plan">No plan is waiting for your go. It was shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : said && !said.bad ? <Note tone="ok">Loki is planning again with your change. The new plan shows here, and its time starts over.</Note> : null;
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
    <section className="lk-sect" aria-labelledby="plan-h" data-testid="goal-plan">
      <h2 id="plan-h">The plan, before it builds <StateMark state="waiting" sub="for your go" /></h2>
      <p>
        Loki shows its plan first, so you can change a line or drop it. {left === null ? (held ? "Press Go, then continue the goal below: it builds after that." : "It builds when you say go.") : left === "now" ? "The time is up, so it starts building about now." : <>It builds by itself in <b role="timer">{left}</b>.</>}{" "}
        {held ? "A changed line makes Loki plan again when you continue the goal." : `A changed line makes Loki plan again${left === null ? "" : ", and the time starts over"}.`}
      </p>
      {plan.lines.length === 0 ? <p className="lk-f2">The plan has no line to show yet.</p> : <ul className="lk-left" aria-label="The plan, line by line">{plan.lines.map((l) => <Line key={l.id} l={l} edit={edit} text={text} busy={busy} setEdit={setEdit} setText={setText} send={send} />)}</ul>}
      {edit === "add" ? (
        <form className="lk-sect lk-read" onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEdit(null); } }}>
          <TextField label="The new line, in your words" kind="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
          <div className="lk-line"><Button type="submit" disabled={busy || !ONE(text)}>Add the line</Button><Button kind="plain" onClick={() => setEdit(null)}>Cancel</Button></div>
        </form>
      ) : null}
      <div className={phone ? "lk-sect" : "lk-line"}>
        <Button kind="main" full={phone} icon="play" busy={busy} disabled={live === 0} onClick={() => onSend({ go: true }, "go")}>{busy ? "Sending" : "Go"}</Button>
        {edit === "add" ? null : <Button full={phone} disabled={busy} onClick={() => { setEdit("add"); setText(""); }}>Add a line</Button>}
      </div>
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {sent.length ? <p className="lk-f3 lk-sm">Sent, not read yet: {sent.join(", ")}.</p> : null}
      {plan.text || plan.how.length ? (
        <details><summary className="lk-tap">The whole plan, and the words Loki reads</summary>
          {plan.text ? <pre className="lk-code lk-long">{plan.text}</pre> : null}
          {plan.how.length ? <p className="lk-f2">Or write it yourself in the message box, in these words: {plan.how.map((h, i) => <span key={h}>{i ? ", " : ""}<Say text={`\`${h}\``} /></span>)}.</p> : null}
          {plan.shown ? <p className="lk-f3 lk-sm">Shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : null}
        </details>
      ) : null}
    </section>
  );
}

const POLL_MS = 5000;
/** Reads the plan of one goal, again every few seconds until it is over (planOver), and sends the words. stamp changes when the goal's own read changes, which reads the plan once more. */
export function PlanStep({ id, repo, stamp, held, waits, onMoved, onSent }: { id: string; repo: string; stamp: string; held?: boolean; /** what the goal's own read says: its plan waits for a go */ waits?: boolean; /** told when the plan says something else than that read, or was made again, so the page reads the goal at once and both say the same */ onMoved?: () => void; /** told when a go or a changed line was sent, so the page drops the plan it had read before */ onSent?: () => void }) {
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
  // rejects when the read failed, so useLive does not count it as a read that succeeded
  const read = useCallback((): Promise<void> => {
    return getGoalPlan(id, repo).then((p) => { setPlan(p); setErr(null); setLoading(false); if (p.shown?.at !== shownAt.current || !p.waiting) { shownAt.current = p.shown?.at ?? null; setSent([]); } })
      .catch((e: unknown) => { setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); setLoading(false); throw e; });
  }, [id, repo]);
  const again = useCallback((): void => { read().catch(() => undefined); }, [read]);
  useEffect(() => { again(); }, [again, stamp]);
  useLive(read, POLL_MS, !over);
  useEffect(() => { if (!waiting) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [waiting]);
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 300); return () => clearTimeout(t); }, []);
  const onSend = (words: { change: string } | { go: true }, about: string): void => {
    setBusy(true); setSaid(null);
    sendGoalPlan(id, repo, words).then((r) => { setSaid({ t: `Sent. ${r.applies ?? ""}`.trim(), bad: false }); setSent((x) => [...x, about]); onSent?.(); told.current?.(); setTimeout(again, 1500); })
      .catch((e: unknown) => { setSaid({ t: (e as Error).message, bad: true }); if (e instanceof HttpError && e.status === 409) again(); })
      .finally(() => setBusy(false));
  };
  return <PlanView plan={plan} err={err} loading={loading && late} now={now} busy={busy} held={held} said={said} sent={sent} onSend={onSend} onRetry={() => { setLoading(true); setErr(null); again(); }} />;
}
