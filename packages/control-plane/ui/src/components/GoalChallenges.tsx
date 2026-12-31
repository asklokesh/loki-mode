// On the goal page: the owner challenges an outcome reading, settles a challenge and decides a proposed runbook change.
// The reading itself is drawn by Goals.tsx and is never restated here.
// New file: Goals.tsx draws the goal, not the record of challenges and proposals.
import { useCallback, useEffect, useRef, useState } from "react";
import { challengeReading, decideProposal, getChallenges, refusalOf, resolveChallenge, type Challenge, type Challenges, type Proposal, type ReadingRef, type Resolution, type Which } from "../lib/challenges";
import { Button, TextArea, TextField } from "./Controls";
import { Note, Time } from "./Status";

const WHICH: Record<Which, string> = { current: "This window", miss: "The window that missed", first_after_replacement: "The first window after the replacement" };
const STATE: Record<Resolution, string> = { upheld: "Upheld", rejected: "Rejected", withdrawn: "Withdrawn" };
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export interface Acts {
  challenge: (reading: ReadingRef, reason: string, resolver: string) => void;
  resolve: (n: number, resolution: Resolution, reason: string) => void;
  decide: (miss: string, decision: "accept" | "decline", note: string) => void;
}

function ChallengeForm({ reading, busy, act }: { reading: ReadingRef; busy: boolean; act: Acts }) {
  const [reason, setReason] = useState(""), [resolver, setResolver] = useState("");
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (!busy && reason.trim() && resolver.trim()) act.challenge(reading, reason, resolver); }}>
      <TextArea label="Why this result is wrong" required value={reason} onChange={(e) => setReason(e.target.value)} />
      <TextField label="Who resolves it" required value={resolver} onChange={(e) => setResolver(e.target.value)} />
      <Button type="submit" small busy={busy} disabled={!reason.trim() || !resolver.trim()} reason="Give a reason and who resolves it.">Challenge this result</Button>
    </form>
  );
}

function ResolveForm({ n, busy, act }: { n: number; busy: boolean; act: Acts }) {
  const [reason, setReason] = useState("");
  return (
    <form onSubmit={(e) => e.preventDefault()}>
      <TextArea label="Reason for the resolution" required value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="lk-line">
        {(Object.keys(STATE) as Resolution[]).map((r) => (
          <Button key={r} small busy={busy} disabled={!reason.trim()} reason="Give a reason." onClick={() => act.resolve(n, r, reason)}>{STATE[r]}</Button>
        ))}
      </div>
    </form>
  );
}

function DecideForm({ miss, busy, act }: { miss: string; busy: boolean; act: Acts }) {
  const [note, setNote] = useState("");
  return (
    <form onSubmit={(e) => e.preventDefault()}>
      <TextField label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="lk-line">
        <Button small busy={busy} onClick={() => act.decide(miss, "accept", note)}>Accept</Button>
        <Button small busy={busy} onClick={() => act.decide(miss, "decline", note)}>Decline</Button>
      </div>
    </form>
  );
}

function ChallengeRow({ c, readings, forms, busy, act }: { c: Challenge; readings: ReadingRef[]; forms: boolean; busy: boolean; act: Acts }) {
  const about = readings.find((r) => r.record === c.record && r.sha256 === c.sha256);
  return (
    <li className="lk-long">
      {about ? <p className="lk-f2">{WHICH[about.which]}</p> : null}
      {c.state === "open"
        ? <p>Disputed by {c.by}: {sentence(c.reason)} {c.resolver} resolves it.</p>
        : <><p>Challenge by {c.by}: {sentence(c.reason)}</p>
            <p>{STATE[c.state]} by {c.resolved_by ?? "not known"}{c.resolved_at ? <> <Time at={c.resolved_at} /></> : ", time not known"}: {sentence(c.resolution_reason ?? "reason not known")}</p></>}
      {c.reading_shown === false ? <p className="lk-f2">The reading it disputes is no longer the one shown.</p> : null}
      {c.reading_shown === null ? <p className="lk-f2">Whether the reading it disputes is still the one shown is not known.</p> : null}
      {c.state === "open" && forms ? <ResolveForm n={c.id} busy={busy} act={act} /> : null}
    </li>
  );
}

function ProposalRow({ p, forms, busy, act }: { p: Proposal; forms: boolean; busy: boolean; act: Acts }) {
  return (
    <li className="lk-long">
      <pre className="lk-code">{p.change}</pre>
      <p className="lk-f2">Miss: {p.metric}, the target was to {p.direction} to {p.target}, value {p.value ?? "unknown"}.</p>
      {p.state === "proposed"
        ? forms ? <DecideForm miss={p.miss} busy={busy} act={act} /> : <p>Not decided.</p>
        : <><p>{p.state === "accepted" ? "Accepted" : "Declined"} by {p.decided_by ?? "not known"}{p.decided_at ? <> <Time at={p.decided_at} /></> : ", time not known"}{p.note ? `: ${sentence(p.note)}` : "."}</p>
            <p className="lk-f2">Recorded. No file or system was changed.</p></>}
    </li>
  );
}

/** The record as last read. say: what the last call was refused with. denied: a 403, so no form is drawn. noOutcome: the goal is known to have no outcome
 *  agreement, so there is no reading to call unavailable. */
export function ChallengeRecord({ data, say, denied, busy, act, noOutcome }: { data: Challenges | null; say: string | null; denied: boolean; busy: boolean; act: Acts; noOutcome?: boolean }) {
  const read = data?.outcome_read === "read", forms = read && !denied;
  if (!say && (!data || (!data.challenges.length && !data.proposals.length && (read ? !data.readings.length : noOutcome)))) return null;
  const open = (r: ReadingRef): boolean => !!data?.challenges.some((c) => c.state === "open" && c.record === r.record && c.sha256 === r.sha256);
  return (
    <section className="lk-sect" aria-label="Challenges and runbook proposals" data-testid="goal-challenges">
      {say ? <Note>{say}</Note> : null}
      {data && !read ? <p className="lk-f2">The outcome reading is not available.</p> : null}
      {forms ? data!.readings.filter((r) => !open(r)).map((r) => (
        <div key={`${r.record} ${r.sha256}`}>
          <h2 className="lk-name">{WHICH[r.which]}</h2>
          <ChallengeForm reading={r} busy={busy} act={act} />
        </div>
      )) : null}
      {data?.challenges.length ? <><h2 className="lk-name">Challenged results</h2>
        <ul>{data.challenges.map((c) => <ChallengeRow key={c.id} c={c} readings={data.readings} forms={forms} busy={busy} act={act} />)}</ul></> : null}
      {data?.proposals.length ? <><h2 className="lk-name">Proposed runbook changes</h2>
        <ul>{data.proposals.map((p) => <ProposalRow key={p.miss} p={p} forms={forms} busy={busy} act={act} />)}</ul></> : null}
    </section>
  );
}

/** `stamp` names the readings the page shows: when it changes the record is read again, so a form never points at an older window. */
export function GoalChallenges({ id, repo, stamp, noOutcome }: { id: string; repo: string; stamp: string; noOutcome?: boolean }) {
  const [data, setData] = useState<Challenges | null>(null), [say, setSay] = useState<string | null>(null);
  const [denied, setDenied] = useState(false), [busy, setBusy] = useState(false), writing = useRef(false);
  const asked = useRef(0);
  /** Null when read. A failed read draws no record: an older one is not shown as current. */
  const load = useCallback(async (): Promise<string | null> => {
    const turn = ++asked.current;
    try { const read = await getChallenges(id, repo); if (turn === asked.current) setData(read); return null; }
    catch (e) { const no = refusalOf(e); if (turn === asked.current) { setData(null); if (no.denied) setDenied(true); setSay(no.say); } return no.say; }
  }, [id, repo, stamp]);
  useEffect(() => { setSay(null); void load(); }, [load]);
  const write = async (call: () => Promise<unknown>): Promise<void> => {
    if (writing.current) return;
    writing.current = true; setBusy(true); setSay(null);
    try { await call(); const unread = await load(); if (unread) setSay(`Recorded, but the record could not be read again: ${unread}`); }
    catch (e) { const no = refusalOf(e); setSay(no.say); if (no.denied) setDenied(true); if (no.reread) await load(); }
    finally { writing.current = false; setBusy(false); }
  };
  const act: Acts = {
    challenge: (r, reason, resolver) => void write(() => challengeReading(id, repo, { record: r.record, sha256: r.sha256, reason, resolver })),
    resolve: (n, resolution, reason) => void write(() => resolveChallenge(id, repo, n, { resolution, reason })),
    decide: (miss, decision, note) => void write(() => decideProposal(id, repo, miss, { decision, ...(note.trim() ? { note } : {}) })),
  };
  return <ChallengeRecord data={data} say={say} denied={denied} busy={busy} act={act} noOutcome={noOutcome} />;
}
