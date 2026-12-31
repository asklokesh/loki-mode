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
import { StateWord, type Weight } from "./LabelWord";
import { Empty, ErrorNote, Loading, Note } from "./Status";
import { DataTable, type Column } from "./Table";

const s = (n: number): string => (n === 1 ? "" : "s");
const STEP: Record<MoveSlice["step"], [word: string, weight?: Weight]> = { planned: ["Not started", "quiet"], captured: ["Tests recorded"], held: ["On hold", "look"], proven: ["Proven equal"] };
const comparedOf = (x: MoveSlice): number => {
  const n = x.proven?.compared ?? 0;
  return x.step === "proven" && Number.isSafeInteger(n) && n > 0 ? n : 0;
};
const stepOf = (x: MoveSlice): [string, Weight?] => x.step === "proven" && !comparedOf(x) ? ["Proof unavailable", "look"] : STEP[x.step];
const cutoverLine = (x: MoveSlice): string => x.targets.length
  ? x.targets.map((t) => `${t.target}: ${t.side} code recorded ${day(t.at)}, by ${t.by}${t.commit ? ` at revision ${t.commit}` : ""}`).join(". ")
  : "No target cutover recorded.";

/** What is known about whether the new code does what the old code did. */
function equalLine(x: MoveSlice): string {
  const compared = comparedOf(x);
  if (x.step === "proven") return compared ? `All ${compared} recorded test${s(compared)} gave the same result with the old code deleted.` : "No qualifying comparison receipt is shown.";
  if (x.step === "held") return `It stopped: ${(x.held?.reasons[0] ?? "no reason was recorded").replace(/[.\s]+$/, "")}.`;
  if (x.step === "captured") return x.built ? "New code was written and is not proven yet." : "The new code is not written yet.";
  return "Nothing was recorded from the old code yet.";
}
const newOn = (x: MoveSlice): string[] => x.targets.filter((t) => t.side === "new").map((t) => t.target);

const sliceColumns: Column<MoveSlice>[] = [
  { key: "slice", label: "Slice", cell: (x) => {
    const more = x.held && x.held.reasons.length > 1 ? x.held.reasons.slice(1) : [];
    const facts = [x.runtime ? `Tests recorded with ${x.runtime}` : null, x.branch_pct === null ? null : `The tests reach ${Math.round(x.branch_pct)}% of the old code's branches`, x.held_out ? `${x.held_out} test${s(x.held_out)} kept from the session that writes the new code` : null, x.built?.run_id ? `Built by run ${x.built.run_id}` : null, x.proven?.commit ? `Comparison revision ${x.proven.commit}` : null].filter((f): f is string => f !== null);
    return <><span className="lk-name lk-long">{x.slice.replace(/_/g, " ")}</span>{facts.length || more.length ? <details><summary className="lk-tap">Slice evidence</summary><pre className="lk-code lk-long">{[...facts, ...more].join("\n")}</pre></details> : null}</>;
  } },
  { key: "tests", label: "Tests recorded", w: 136, num: true, from: 1280, cell: (x) => x.tests ?? <Tip text="None yet"><span className="lk-f3">-</span></Tip> },
  { key: "equal", label: "Comparison", w: 300, cell: (x) => <><StateWord word={stepOf(x)[0]} weight={stepOf(x)[1]} /><span className="lk-f3 lk-xs lk-line lk-long">{equalLine(x)}</span></> },
  { key: "runs", label: "Recorded cutover", w: 240, cell: (x) => <span className="lk-long">{cutoverLine(x)}</span> },
];

function Move({ m }: { m: MoveOf }) {
  const proven = m.slices.filter((x) => comparedOf(x) > 0).length;
  const over = m.slices.filter((x) => newOn(x).length > 0).length;
  const pr = safeHttpsHref(m.pr_url);
  return (
    <section className="lk-sect" aria-label={`${m.repo} to ${m.to}`}>
      <h2>{m.repo} to {m.to}</h2>
      <p className="lk-f2">{m.slices.length === 0 ? "It is not cut into slices yet." : `${proven} of ${m.slices.length} slice${s(m.slices.length)} proven equal. ${over} with a recorded cutover to new code.`} Started {day(m.started_at)}.</p>
      {m.slices.length ? <><p>Cutover records show the selected side. Check the target to confirm what is serving now.</p>
        <DataTable label={`Slices of ${m.repo}`} flush wrap columns={sliceColumns} rows={m.slices} rowId={(x) => x.slice} summary={(x) => ({
          title: x.slice.replace(/_/g, " "), facts: [x.tests === null ? "Test count unavailable" : `${x.tests} tests`, equalLine(x), cutoverLine(x)].join(" "),
          right: <StateWord word={stepOf(x)[0]} weight={stepOf(x)[1]} />,
        })} /></> : null}
      {pr ? <div><Button href={pr} icon="ext" target="_blank" rel="noopener noreferrer">Open the pull request</Button></div> : null}
      <details><summary className="lk-tap">Details</summary><pre className="lk-code lk-long">{`${m.id}\nbranch ${m.branch}\nold code at ${m.old_commit}`}</pre></details>
    </section>
  );
}

/** quiet: drawn inside Deploys, so with no move, while reading, and on a failed read nothing about moves appears at all. */
export interface MovesViewProps { moves: readonly MoveOf[] | null; unread: readonly { repo: string; id: string }[]; err: { status: number; message: string } | null; onRetry: () => void; quiet?: boolean; /** the folder name of one repository: only its moves are in moves and unread, and the page says so */ folder?: string }
/** The page, pure in its props. A plan nobody went on with is folded away, so a dry run never hides a move under way. */
export function MovesView({ moves, unread, err, onRetry, quiet = false, folder }: MovesViewProps) {
  if (quiet && !folder && (err || !moves || (moves.length === 0 && unread.length === 0))) return null;
  const begun = (moves ?? []).filter((m) => m.slices.some((x) => x.step !== "planned"));
  const plans = (moves ?? []).filter((m) => !begun.includes(m));
  let body: ReactNode;
  if (err && ([401, 403, 404].includes(err.status))) body = <Empty icon="lock" title="Not shown from here" action={<Button href="#work">See all work</Button>}>Moves are read from the folders of the computer that runs this Hub. Open the Hub there.</Empty>;
  else if (err && [400, 409].includes(err.status)) body = <Note tone="warn">{err.message} <Button small href="#moves">Open local Moves</Button></Note>;
  else if (err) body = <ErrorNote what={err.message} who="The Hub may be down." action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (!moves) body = <Loading what="Reading the moves on this computer" />;
  else if (folder && moves.length === 0 && unread.length === 0) body = <Empty small icon="move" title="No move records for this repository" action={<Button small href="#moves">See local Moves</Button>}>No matching checkout on this Hub has a readable move record.</Empty>;
  else if (moves.length === 0 && unread.length === 0) body = <Empty icon="move" title="No old system is being moved" action={<Button href="#repos">See the repositories</Button>}>A move is listed here when Loki starts to move an old system slice by slice on this computer.</Empty>;
  else body = (
    <>
      {unread.map((u) => <Note key={JSON.stringify([u.repo, u.id])} tone="warn">A move in {u.repo} could not be read ({u.id}). Its log may be cut off.</Note>)}
      {begun.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}
      {plans.length === 0 ? null : begun.length === 0 ? plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />) : <details><summary className="lk-tap">{plans.length} plan{s(plans.length)} nobody went on with</summary>{plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}</details>}
    </>
  );
  if (quiet) return <section aria-label="Moves"><h2>Moves</h2>{body}</section>;
  return <div className="lk-scroll"><div className="lk-pad">{body}</div></div>;
}

const moveScope = (repo: string): string => {
  const key = repo.trim().toLowerCase();
  return key.split("/").length === 2 && !/^local\/(?:[a-f0-9]{40}|[a-f0-9]{64}|path-[a-f0-9]{24})$/.test(key) ? `github.com/${key}` : key;
};

/** Whether this repository has a move or an assessment to show: null while reading. */
export function useHasMove(repo: string): boolean | null {
  const [has, setHas] = useState<{ repo: string; v: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    const put = (v: boolean): void => { if (live) setHas({ repo, v }); };
    const moves = getMoves(repo).then((m) => m.scope === moveScope(repo) && (m.moves.length > 0 || m.unread.length > 0),
      (e: unknown) => e instanceof HttpError && e.status === 409);
    Promise.allSettled([moves, getAssessment(repo)]).then(([m, a]) => put((m.status === "fulfilled" && m.value) || (a.status === "fulfilled" && a.value.assessment !== null)));
    return () => { live = false; };
  }, [repo]);
  return has?.repo === repo ? has.v : null;
}

/** The Move tab of one repository: the assessment is step 1, then the moves. */
export function MoveTab({ repo }: { repo: string; folder: boolean }) {
  return (
    <div className="lk-scroll" tabIndex={0} role="group" aria-label="Moving this repository"><div className="lk-pad">
      <Assessment key={repo} repo={repo} />
      <EdgeMoves key={`edge:${repo}`} repo={repo} />
      <Moves quiet repo={repo} />
    </div></div>
  );
}

/** For a repository tab, require the server to confirm the exact scope. */
export function Moves({ quiet = false, repo }: { quiet?: boolean; repo?: string } = {}) {
  return <MovesForScope key={repo ?? ""} quiet={quiet} repo={repo} />;
}

function MovesForScope({ quiet, repo }: { quiet: boolean; repo?: string }) {
  const [got, setGot] = useState<Awaited<ReturnType<typeof getMoves>> | null>(null);
  const [err, setErr] = useState<MovesViewProps["err"]>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setErr(null);
    setGot(null);
    getMoves(repo).then((x) => {
      if (!live) return;
      if (repo && x.scope !== moveScope(repo)) setErr({ status: 409, message: "Hub could not confirm the repository scope for these move records." });
      else setGot(x);
    }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again, repo]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  return <MovesView moves={got?.moves ?? null} unread={got?.unread ?? []} err={err} onRetry={retry} quiet={quiet} folder={repo} />;
}
