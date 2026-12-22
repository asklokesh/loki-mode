// New file: no existing part owns a repository's notes and allowances (Knowledge.tsx is the facts read from sources; nothing draws GET /v1/learning).
// Drawn on the Knowledge tab of one repository. The sentences, counts and buttons are the server's: a button shows only when `can` offers it and can_act is true.
// Text that came from outside (note words, reasons, names) is drawn as text nodes, a link only when it is https.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { allowAlone, deliveryOff, deliveryOn, getDelivery, getLearning, HttpError, takeBackAlone, takeBackLesson, tryLesson, type DeliveryOnAsk, type DeliveryView, type AloneKind, type AloneLine, type CandidateView, type Learning as Answer, type LearningDone, type Tally } from "../api";
import { useAct, type Said as SaidLine } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { Button, Switch, TextField } from "./Controls";
import { Said } from "./Shell";
import { Empty, ErrorNote, Loading, NotAllowed, Note } from "./Status";

/** What a person allows, said before the Allow button. */
export const ALLOW_MEANS = "If you allow a kind, Loki answers yes on such a change by itself and your branch rule merges it; the first revert, rollback or incident takes it back.";

export type LearningAct = "try" | "take_back" | "allow" | "take_back_alone";

const link = (url: string | null): ReactNode => { const h = safeHttpsHref(url ?? undefined); return h ? <a href={h} target="_blank" rel="noopener noreferrer">the pull request</a> : null; };
const counts = (label: string, t: Tally): string => `${label}: ${t.n} runs, the mistake came back in ${t.recurred}, ${t.verified} VERIFIED, ${t.settled} settled, ${t.kept} merged as delivered and stood, ${t.taken_back} taken back.`;

function NoteRow({ c, act, busy, onAct }: { c: CandidateView; act: boolean; busy: boolean; onAct: (a: LearningAct, id: string) => void }) {
  return (
    <div className="lk-sect lk-each" data-testid="learned-note">
      <p>&ldquo;{c.text}&rdquo;</p>
      <p className="lk-f2 lk-sm">{c.state_say} · {c.kind_say}</p>
      <p className="lk-f2 lk-sm">{c.evidence}</p>
      {act && c.can.length ? <p className="lk-line">
        {c.can.includes("try") ? <Button small busy={busy} onClick={() => onAct("try", c.id)}>Try it</Button> : null}
        {c.can.includes("take_back") ? <Button small busy={busy} onClick={() => onAct("take_back", c.id)}>Take it back</Button> : null}
      </p> : null}
      <details><summary>Details</summary><p className="lk-f3 lk-xs">{counts("Watched", c.observe)}</p>{c.trial.n ? <p className="lk-f3 lk-xs">{counts("Tried", c.trial)}</p> : null}{c.why ? <p className="lk-f3 lk-xs">{c.why}</p> : null}</details>
    </div>
  );
}

function KindRow({ k, log, act, busy, onAct }: { k: AloneKind; log: AloneLine[]; act: boolean; busy: boolean; onAct: (a: LearningAct, id: string) => void }) {
  return (
    <div className="lk-sect lk-each" data-testid="alone-kind">
      <p className="lk-name">{k.category}</p>
      <p>{k.say}</p>
      {k.taken_back && link(k.taken_back.pr_url) ? <p className="lk-f2 lk-sm">It was taken back because of {link(k.taken_back.pr_url)}.</p> : null}
      {act && k.can.length ? <p className="lk-line">
        {k.can.includes("allow") ? <Button small busy={busy} onClick={() => onAct("allow", k.category)}>Allow</Button> : null}
        {k.can.includes("take_back") ? <Button small busy={busy} onClick={() => onAct("take_back_alone", k.category)}>Take back</Button> : null}
      </p> : null}
      {log.length ? <details><summary>Details</summary>{log.map((l, i) => <p key={i} className="lk-f3 lk-xs">{day(l.at)}: {l.act === "allow" ? "allowed" : "taken back"}{l.by ? ` by ${l.by}` : ""}{l.why ? `, ${l.why}` : ""}{l.record ? `. ${l.record.say}` : ""} {link(l.pr_url)}</p>)}</details> : null}
    </div>
  );
}

const list = (title: string, items: string[]): ReactNode => (items.length ? <><p className="lk-f2 lk-sm">{title}</p><ul>{items.map((x, i) => <li key={i} className="lk-sm">{x}</li>)}</ul></> : null);
/** What the fields of the switch ask for; an empty field asks for nothing, and a limit that is not a number above zero is left out. */
export function onAsk(limit: string, until: string, targets: string): DeliveryOnAsk {
  const t = targets.split(",").map((x) => x.trim()).filter(Boolean), n = Number(limit);
  return { ...(t.length ? { targets: t } : {}), ...(until ? { until } : {}), ...(limit.trim() && Number.isFinite(n) && n > 0 ? { limit_usd: n } : {}) };
}

/** The switch for delivering this repository's changes, pure in its props: drawn only when `can` offers the press, and the sentences are the server's. */
export function DeliverSwitchView({ data, err, busy, said, onRetry, onOn, onOff }: { data: DeliveryView | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onOn: (ask: DeliveryOnAsk) => void; onOff: () => void }) {
  const [limit, setLimit] = useState(""), [until, setUntil] = useState(""), [targets, setTargets] = useState("");
  const wrap = (body: ReactNode): ReactNode => <div className="lk-sect" data-testid="delivery">{body}</div>;
  if (err?.status === 403) return wrap(<NotAllowed>You are not allowed to read whether changes are delivered here. Ask an admin of this Hub.</NotAllowed>);
  if (err && !data) return wrap(<ErrorNote title="Delivery could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading whether changes are delivered here" rows={2} />);
  const on = data.state.on, press = data.can.includes(on ? "off" : "on");
  return wrap(
    <>
      <Said said={said} />
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
      <p>{data.say}</p>
      {list("Loki will:", data.will)}
      {list("Still yours:", data.still_yours)}
      <p className="lk-f2 lk-sm">{data.price.say}</p>
      <p className="lk-f2 lk-sm">Money limit: {data.limit_say}</p>
      <p className="lk-f2 lk-sm">{data.journeys.say} {data.host.say}</p>
      {!on && press ? <>
        <TextField label="Money limit in dollars (optional)" type="number" min="0" value={limit} onChange={(e) => setLimit(e.target.value)} />
        <TextField label="End date (optional)" type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
        <TextField label="Targets, separated by commas (optional)" value={targets} onChange={(e) => setTargets(e.target.value)} autoComplete="off" />
      </> : null}
      {press ? <p className="lk-line"><Switch label="Deliver the changes of this repository" checked={on} disabled={busy} onChange={(v) => (v ? onOn(onAsk(limit, until, targets)) : onOff())} /><span>Deliver the changes of this repository</span></p> : null}
      {data.changes.length ? <>{data.changes.map((c) => <p key={c.change} className="lk-sm">{link(c.pr_url) ? <>{c.title} ({link(c.pr_url)})</> : c.title}: {c.say}</p>)}</>
        : on ? <Empty title="No change is being delivered yet" action={<Button onClick={onRetry}>Read again</Button>} /> : null}
    </>,
  );
}

function DeliverSwitch({ repo }: { repo: string }) {
  const [data, setData] = useState<DeliveryView | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    getDelivery(repo).then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  const { busy, said, act } = useAct(retry);
  return <DeliverSwitchView data={data} err={err} busy={busy} said={said} onRetry={retry} onOn={(a) => { if (!busy) void act(() => deliveryOn(repo, a)); }} onOff={() => { if (!busy) void act(() => deliveryOff(repo)); }} />;
}

/** The three sections, pure in their props. */
export function LearningView({ data, err, busy, said, onRetry, onAct, delivery = null }: { data: Answer | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: (a: LearningAct, id: string) => void; /** the delivery switch (DeliverSwitchView) */ delivery?: ReactNode }) {
  const wrap = (body: ReactNode): ReactNode => <section className="lk-pad" data-testid="learning">{body}</section>;
  if (err?.status === 403 || err?.status === 404) return wrap(<NotAllowed>You are not allowed to read what Loki learned here. Ask an admin of this Hub.</NotAllowed>);
  if (err && !data) return wrap(<ErrorNote title="What Loki learned could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading what Loki learned here" rows={3} />);
  if (!data.local) return wrap(<p className="lk-f2">{data.say}</p>);
  const { loop, alone, people, can_act: act } = data;
  const again = <Button onClick={onRetry}>Read again</Button>;
  const unread = (what: string): ReactNode => <ErrorNote title="This part could not be read" what={what} action={<Button onClick={onRetry}>Try again</Button>} />;
  return wrap(
    <>
      <Said said={said} />
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
      {act ? null : <NotAllowed>You can read this. Only the owner, or a person of this repository's organisation, can try a note or allow a kind.</NotAllowed>}
      <section className="lk-sect" aria-label="What Loki learned here">
        <h2>What Loki learned here</h2>
        {loop ? <>
          <p>{loop.say}</p>
          {loop.candidates.length ? loop.candidates.map((c) => <NoteRow key={c.id} c={c} act={act} busy={busy} onAct={onAct} />) : <Empty icon="book" title="No note yet" action={again}>{loop.mode_say}</Empty>}
          {loop.note && loop.candidates.length ? <p className="lk-f3 lk-xs">{loop.note}</p> : null}
        </> : unread(data.loop_say ?? "")}
      </section>
      <section className="lk-sect" aria-label="What Loki may do alone here">
        <h2>What Loki may do alone here</h2>
        {alone ? <>
          <p>{alone.say}</p>
          {act && alone.kinds.some((k) => k.can.includes("allow")) ? <Note>{ALLOW_MEANS}</Note> : null}
          {alone.kinds.length ? alone.kinds.map((k) => <KindRow key={k.category} k={k} log={alone.log.filter((l) => l.category === k.category)} act={act} busy={busy} onAct={onAct} />) : <Empty title="No kind of change yet" action={again}>Loki merges nothing by itself here.</Empty>}
        </> : unread(data.alone_say ?? "")}
        {delivery}
      </section>
      <section className="lk-sect" aria-label="What people's own changes show">
        <h2>What people&apos;s own changes show</h2>
        {people ? <p><span className="lk-f3">People, not Loki: </span>{people.say}</p> : data.people_say ? unread(data.people_say) : <Empty title="No record of people's changes yet" action={again}>Nothing has been read from this repository's history.</Empty>}
      </section>
    </>,
  );
}

const CALL: Record<LearningAct, (repo: string, id: string) => Promise<LearningDone>> = { try: tryLesson, take_back: takeBackLesson, allow: allowAlone, take_back_alone: takeBackAlone };

export function Learning({ repo }: { repo: string }) {
  const [data, setData] = useState<Answer | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    getLearning(repo).then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  // useAct shows the server's sentence, calls pulse() and, on success, reads again
  const { busy, said, act } = useAct(retry);
  return <LearningView delivery={<DeliverSwitch repo={repo} />} data={data} err={err} busy={busy} said={said} onRetry={retry} onAct={(a, id) => { if (!busy) void act(async () => (await CALL[a](repo, id)).say); }} />;
}
