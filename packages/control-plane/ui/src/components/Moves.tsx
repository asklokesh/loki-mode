// An old system moved slice by slice (#moves, and the Moves tab of one repository): for each slice, the tests recorded from the old code, whether the new code is proven equal,
// and which side each target runs. Drawn from GET /v1/transforms. Nothing here cuts over: that is a person's yes for one target, and a slice goes back the same way.
// Deploys draws it (quiet) only when a move exists.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { getMoves, HttpError, type MoveOf, type MoveSlice } from "../api";
import { day, safeHttpsHref } from "../lib/model";
import { getAssessment } from "../lib/assess";
import { Assessment } from "./Assessment";
import { Button, Tip } from "./Controls";
import { EdgeMoves } from "./EdgeMoves";
import { Icon, type IconId, type Tone } from "./Icon";
import { Empty, ErrorNote, Loading, Note } from "./Status";
import { DataTable, type Column } from "./Table";

const s = (n: number): string => (n === 1 ? "" : "s");
const STEP: Record<MoveSlice["step"], [word: string, icon: IconId, tone: Tone]> = { planned: ["Not started", "queued", "f3"], captured: ["Tests recorded", "check", "f2"], held: ["On hold", "half", "warn"], proven: ["Proven equal", "check", "ok"] };

/** What is known about whether the new code does what the old code did. */
function equalLine(x: MoveSlice): string {
  if (x.step === "proven" && x.proven) return `All ${x.proven.compared} recorded test${s(x.proven.compared)} gave the same result with the old code deleted.`;
  if (x.step === "held") return `It stopped: ${(x.held?.reasons[0] ?? "no reason was recorded").replace(/[.\s]+$/, "")}.`;
  if (x.step === "captured") return x.built ? "New code was written and is not proven yet." : "The new code is not written yet.";
  return "Nothing was recorded from the old code yet.";
}
const newOn = (x: MoveSlice): string[] => x.targets.filter((t) => t.side === "new").map((t) => t.target);

const sliceColumns: Column<MoveSlice>[] = [
  { key: "slice", label: "Slice", cell: (x) => {
    const more = x.held && x.held.reasons.length > 1 ? x.held.reasons.slice(1) : [];
    const facts = [x.runtime ? `recorded with ${x.runtime}` : null, x.branch_pct === null ? null : `the tests reach ${Math.round(x.branch_pct)}% of the old code's branches`, x.held_out ? `${x.held_out} test${s(x.held_out)} kept from the session that writes the new code` : null, x.built?.run_id ? `built by run ${x.built.run_id}` : null].filter((f): f is string => f !== null);
    return <><span className="lk-name">{x.slice.replace(/_/g, " ")}</span>{facts.length || more.length ? <details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{[...facts, ...more].join("\n")}</pre></details> : null}</>;
  } },
  { key: "tests", label: "Tests recorded", w: 136, num: true, from: 1280, cell: (x) => x.tests ?? <Tip text="None yet"><span className="lk-f3">-</span></Tip> },
  { key: "equal", label: "Equal", w: 340, cell: (x) => <><span className="lk-mark"><Icon id={STEP[x.step][1]} tone={STEP[x.step][2]} /><span>{STEP[x.step][0]}</span></span><span className="lk-f3 lk-xs lk-line">{equalLine(x)}</span></> },
  { key: "runs", label: "Runs now", w: 260, from: 1400, cell: (x) => (x.targets.length === 0 ? "The old code everywhere" : x.targets.map((t) => <div key={t.target}>{t.target}: the {t.side} code since {day(t.at)}, by {t.by}</div>)) },
];

function Move({ m }: { m: MoveOf }) {
  const proven = m.slices.filter((x) => x.step === "proven").length;
  const over = m.slices.filter((x) => newOn(x).length > 0).length;
  const live = m.slices.filter((x) => newOn(x).some((t) => t === "production" || t === "live")).length;
  const pr = safeHttpsHref(m.pr_url);
  return (
    <section className="lk-sect" aria-label={`${m.repo} to ${m.to}`}>
      <h2>{m.repo} to {m.to}</h2>
      <p className="lk-f2">{m.slices.length === 0 ? "It is not cut into slices yet." : `${proven} of ${m.slices.length} slice${s(m.slices.length)} proven equal. ${over === 0 ? "None runs its new code anywhere yet." : `${over} ${over === 1 ? "runs its" : "run their"} new code somewhere, ${live} of them in production.`}`} Started {day(m.started_at)}.</p>
      {m.slices.length ? <DataTable label={`Slices of ${m.repo}`} flush wrap columns={sliceColumns} rows={m.slices} rowId={(x) => x.slice} summary={(x) => ({ icon: STEP[x.step][1], tone: STEP[x.step][2], title: x.slice.replace(/_/g, " "), facts: `${STEP[x.step][0]} · ${x.tests ?? 0} tests` })} /> : null}
      {pr ? <div><Button href={pr} icon="ext" target="_blank" rel="noopener noreferrer">Open the pull request</Button></div> : null}
      <details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{`${m.id}\nbranch ${m.branch}\nold code at ${m.old_commit}`}</pre></details>
    </section>
  );
}

/** quiet: drawn inside Deploys, so with no move, while reading, and on a failed read nothing about moves appears at all. */
export interface MovesViewProps { moves: readonly MoveOf[] | null; unread: readonly { repo: string; id: string }[]; err: { status: number; message: string } | null; onRetry: () => void; quiet?: boolean; /** the folder name of one repository: only its moves are in moves and unread, and the page says so */ folder?: string }
/** The page, pure in its props. A plan nobody went on with is folded away, so a dry run never hides a move under way. */
export function MovesView({ moves, unread, err, onRetry, quiet = false, folder }: MovesViewProps) {
  if (quiet && (err || !moves || (moves.length === 0 && unread.length === 0))) return null;
  const begun = (moves ?? []).filter((m) => m.slices.some((x) => x.step !== "planned"));
  const plans = (moves ?? []).filter((m) => !begun.includes(m));
  let body: ReactNode;
  if (err && (err.status === 403 || err.status === 404)) body = <Empty icon="lock" title="Not shown from here" action={<Button href="#work">See all work</Button>}>Moves are read from the folders of the computer that runs this Hub. Open the Hub there.</Empty>;
  else if (err) body = <ErrorNote what={err.message} who="The Hub may be down." action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (!moves) body = <Loading what="Reading the moves on this computer" />;
  else if (folder && moves.length === 0 && unread.length === 0) body = <Empty icon="move" title="No move in this folder" action={<Button href="#moves">See every move</Button>}>{`No old system is being moved in a folder called ${folder} on this computer.`}</Empty>;
  else if (moves.length === 0 && unread.length === 0) body = <Empty icon="move" title="No old system is being moved" action={<Button href="#repos">See the repositories</Button>}>A move is listed here when Loki starts to move an old system slice by slice on this computer.</Empty>;
  else body = (
    <>
      {unread.map((u) => <Note key={u.id} tone="warn">A move in {u.repo} could not be read ({u.id}). Its log may be cut off.</Note>)}
      {begun.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}
      {plans.length === 0 ? null : begun.length === 0 ? plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />) : <details><summary className="lk-tap">{plans.length} plan{s(plans.length)} nobody went on with</summary>{plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}</details>}
    </>
  );
  if (quiet) return <section aria-label="Moves"><h2>Moves</h2>{body}</section>;
  return <div className="lk-scroll"><div className="lk-pad">{body}</div></div>;
}

/** A move is kept by the name of its folder. */
const inFolder = (folder: string | undefined, x: { repo: string }): boolean => !folder || x.repo.toLowerCase() === folder.toLowerCase();

/** Whether this repository has a move or an assessment to show: null while reading. */
export function useHasMove(repo: string): boolean | null {
  const [has, setHas] = useState<{ repo: string; v: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    const folder = repo.split("/").pop();
    const put = (v: boolean): void => { if (live) setHas({ repo, v }); };
    Promise.allSettled([getMoves(), getAssessment(repo)]).then(([m, a]) => put((m.status === "fulfilled" && [...m.value.moves, ...m.value.unread].some((x) => inFolder(folder, x))) || (a.status === "fulfilled" && a.value.assessment !== null)));
    return () => { live = false; };
  }, [repo]);
  return has?.repo === repo ? has.v : null;
}

/** The Move tab of one repository: the assessment is step 1, then the moves. */
export function MoveTab({ repo }: { repo: string; folder: boolean }) {
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Moving this repository"><div className="lk-pad">
      <Assessment key={repo} repo={repo} />
      <EdgeMoves key={`edge:${repo}`} repo={repo} />
      <Moves quiet repo={repo} />
    </div></div>
  );
}

/** repo: one repository. A move is kept by the name of its folder, so the ones of a folder with the repository's name are shown. */
export function Moves({ quiet = false, repo }: { quiet?: boolean; repo?: string } = {}) {
  const [got, setGot] = useState<{ moves: MoveOf[]; unread: { repo: string; id: string }[] } | null>(null);
  const [err, setErr] = useState<MovesViewProps["err"]>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setErr(null);
    getMoves().then((x) => { if (live) setGot(x); }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  const folder = repo?.split("/").pop(), mine = (x: { repo: string }): boolean => inFolder(folder, x);
  return <MovesView moves={got?.moves.filter(mine) ?? null} unread={got?.unread.filter(mine) ?? []} err={err} onRetry={retry} quiet={quiet} folder={folder} />;
}
