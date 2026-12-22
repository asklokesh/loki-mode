// New file: no existing part owns a repository's notes and allowances (Knowledge.tsx is the facts read from sources; nothing draws GET /v1/learning).
// Drawn on the Knowledge tab of one repository. The sentences, counts and buttons are the server's: a button shows only when `can` offers it and can_act is true.
// Text that came from outside (note words, reasons, names) is drawn as text nodes, a link only when it is https.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { allowAlone, getLearning, HttpError, takeBackAlone, takeBackLesson, tryLesson, type AloneKind, type AloneLine, type CandidateView, type Learning as Answer, type LearningDone, type Tally } from "../api";
import { useAct, type Said as SaidLine } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { Button } from "./Controls";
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

/** The three sections, pure in their props. */
export function LearningView({ data, err, busy, said, onRetry, onAct }: { data: Answer | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: (a: LearningAct, id: string) => void }) {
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
  return <LearningView data={data} err={err} busy={busy} said={said} onRetry={retry} onAct={(a, id) => { if (!busy) void act(async () => (await CALL[a](repo, id)).say); }} />;
}
