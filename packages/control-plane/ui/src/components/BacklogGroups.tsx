// The open issues of a repository, sorted into groups, above the issue list. New file: no component shows the sorted backlog.
import { useEffect, useRef, useState } from "react";
import { getBacklog, offerTake, putTake, sortBacklog, stopTake, type BacklogAnswer, type BacklogRow } from "../lib/backlog";
import { Button, CopyButton, Fold, TextField } from "./Controls";
import { ErrorNote, Loading } from "./Status";
import { DataTable, usePhone, type Column } from "./Table";

const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const columnsFor = (grp: string): Column<BacklogRow>[] => [
  { key: "issue", label: "Issue", w: 80, cell: (r) => `#${r.issue}` },
  { key: "title", label: "Title", cell: (r) => r.title },
  { key: "why", label: grp === "ask" ? "Question" : "Why", cell: (r) => r.question ? <span>{r.question} <CopyButton small text={r.question} what="the question" /></span> : r.reason },
  ...(grp === "ready" ? [{ key: "expected", label: "Expected", cell: (r: BacklogRow) => r.expected?.text ?? "No estimate" }] : []),
];

const TAKE_GROUPS: readonly [string, string][] = [["ready", "Ready"], ["ask", "Needs one answer"], ["split", "Too big for one run"]];

/** One standing order: up to this many issues a day. The sentence shown is what the yes counts for. */
function StandingTake({ a, onDone }: { a: BacklogAnswer; onDone: (next: BacklogAnswer) => void }) {
  const [per, setPer] = useState(a.take ? String(a.take.per_day) : ""), [groups, setGroups] = useState<string[]>(a.take?.groups ?? ["ready"]);
  const [quoted, setQuote] = useState<{ key: string; offer: BacklogAnswer["take_offer"] } | null>(null), [error, setError] = useState<string | null>(null);
  const [comments, setComments] = useState(a.take?.comments === true), [itself, setItself] = useState(a.take?.itself === true);
  const [busy, setBusy] = useState(false), [retry, setRetry] = useState(0), pending = useRef(false);
  const n = Number(per), picked = groups.join(","), good = Number.isSafeInteger(n) && n > 0 && picked !== "";
  const quoteKey = JSON.stringify([a.repo, n, picked, comments, itself, retry]);
  const offer = good && quoted?.key === quoteKey ? quoted.offer : null;
  useEffect(() => {
    let live = true;
    setQuote(null);
    setError(null);
    if (good) offerTake(a.repo, n, picked.split(","), comments, itself).then((r) => { if (live) setQuote({ key: quoteKey, offer: r.can.take ? r.take_offer : undefined }); }).catch((e: unknown) => { if (live) setError(said(e)); });
    return () => { live = false; };
  }, [a.repo, n, picked, good, comments, itself, quoteKey]);
  const act = (start: () => Promise<BacklogAnswer>): void => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    start().then(onDone).catch((e: unknown) => { setQuote(null); setError(said(e)); })
      .finally(() => { pending.current = false; setBusy(false); });
  };
  return (
    <div data-testid="standing-take">
      <p><strong>Standing take</strong>: {a.take ? `up to ${a.take.per_day} a day, ${a.take.taken_today} taken today. ${a.take.last_say ?? ""}` : "off"}</p>
      <details><summary className="lk-tap">{a.take ? "Change or stop it" : "Set it up"}</summary>
      <TextField kind="code" label="Issues a day" value={per} onChange={(e) => setPer(e.target.value)} />
      <span className="lk-line">{TAKE_GROUPS.map(([grp, name]) => <label key={grp} className="lk-tap"><input type="checkbox" checked={groups.includes(grp)} onChange={(e) => setGroups((g) => (e.target.checked ? [...g, grp] : g.filter((x) => x !== grp)))} /> {name}</label>)}</span>
      <div><label className="lk-tap"><input type="checkbox" data-testid="take-comments" checked={comments} onChange={(e) => setComments(e.target.checked)} /> Also go on when people write on Loki's pull requests, inside the same number a day.</label></div>
      <div><label className="lk-tap"><input type="checkbox" data-testid="take-itself" checked={itself} onChange={(e) => setItself(e.target.checked)} /> Also go on when the repository's checks fail on Loki's pull request, or when the next step is Loki's own, inside the same number a day.</label></div>
      {offer ? <p className="lk-f2" role="status">{offer.sentence}</p> : null}
      <span className="lk-line">
        <Button small className="lk-tap" busy={busy} disabled={!offer} reason="Enter a daily limit, choose a group and review the offer"
          onClick={() => { if (offer) act(() => putTake(a.repo, n, groups, offer.shown, comments, itself)); }}>Agree and start taking</Button>
        {a.take ? <Button small className="lk-tap" disabled={busy} onClick={() => act(() => stopTake(a.repo))}>Stop taking</Button> : null}
      </span>
      </details>
      {error ? <ErrorNote what={error} action={<Button small onClick={() => setRetry(n => n + 1)}>Read offer again</Button>} /> : null}
    </div>
  );
}

export function BacklogGroups({ repo }: { repo: string }) {
  return <CurrentBacklog key={repo} repo={repo} />;
}

function CurrentBacklog({ repo }: { repo: string }) {
  const [a, setA] = useState<BacklogAnswer | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [shut, setShut] = useState<Record<string, boolean>>({}), [again, setAgain] = useState(0);
  const phone = usePhone();
  useEffect(() => {
    let live = true;
    setA(null);
    setError(null);
    getBacklog(repo).then((r) => { if (live) setA(r); }).catch((e: unknown) => { if (live) setError(said(e)); });
    return () => { live = false; };
  }, [repo, again]);
  const sort = (): void => {
    setBusy(true);
    setError(null);
    sortBacklog(repo).then(setA).catch((e: unknown) => setError(said(e))).finally(() => setBusy(false));
  };
  if (error && !a) return <div className="lk-pad"><ErrorNote what="The sorted backlog could not be read." details={error} action={<Button small onClick={() => setAgain((n) => n + 1)}>Try again</Button>} /></div>;
  if (!a) return <Loading what="Reading the sorted backlog" />;
  return (
    <div className="lk-pad"><section className="lk-sect" data-testid="backlog-groups">
      <h2>Backlog sort</h2>
      <p className="lk-f2">{a.say}</p>
      {a.can.sort ? <Button busy={busy} onClick={sort}>{a.sorted_at ? "Sort again" : "Sort"}</Button> : null}
      {error ? <ErrorNote what={error} /> : null}
      {a.can.take ? <StandingTake key={a.repo} a={a} onDone={setA} /> : null}
      {a.groups.map((g) => (
        <div key={g.grp}>
          {phone ? <h3><Fold label={g.name} count={g.rows.length} open={!shut[g.grp]} onToggle={() => setShut((o) => ({ ...o, [g.grp]: !o[g.grp] }))} /></h3> : <h3>{g.name} <span className="lk-f3">{g.rows.length}</span></h3>}
          {phone && shut[g.grp] ? null : <DataTable label={g.name} columns={columnsFor(g.grp)} rows={g.rows} rowId={(r) => r.issue} flush wrap
            summary={(r) => ({ title: `#${r.issue} ${r.title}`, facts: [r.question ?? r.reason, g.grp === "ready" ? r.expected?.text ?? "No estimate" : null].filter(Boolean).join(" · "), right: r.question ? <CopyButton small text={r.question} what="the question" /> : undefined })} />}
        </div>))}
      {a.answered_week ? <p className="lk-f2">{a.answered_week === 1 ? "1 question was" : `${a.answered_week} questions were`} answered on the issue this week.</p> : null}
    </section></div>
  );
}
