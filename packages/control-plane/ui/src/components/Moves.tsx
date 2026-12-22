// An old system moved slice by slice (#1024): for each slice, the tests recorded from the old code, whether the new code is proven equal, and which side each
// target runs. New file: no page showed a transformation (loki-ts/src/transform/). Drawn from GET /v1/transforms. Nothing here cuts over: that is a
// person's yes for one target, and a slice goes back the same way. Deploys draws it (quiet) only when a move exists.
import { useCallback, useEffect, useState } from "react";
import { getMoves, HttpError, type MoveOf, type MoveSlice } from "../api";
import { day, safeHttpsHref } from "../lib/model";
import { labelClass } from "../lib/pages";
import { EmptyState, Loading, Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const STEP: Record<MoveSlice["step"], [word: string, cls: string]> = { planned: ["NOT STARTED", labelClass("")], captured: ["TESTS RECORDED", labelClass("TESTED")], held: ["ON HOLD", labelClass("NOT_PROVEN")], proven: ["PROVEN EQUAL", labelClass("VERIFIED")] };

/** What is known about whether the new code does what the old code did. */
function equalLine(x: MoveSlice): string {
  if (x.step === "proven" && x.proven) return `All ${x.proven.compared} recorded test${s(x.proven.compared)} gave the same result with the old code deleted.`;
  if (x.step === "held") return `It stopped: ${(x.held?.reasons[0] ?? "no reason was recorded").replace(/[.\s]+$/, "")}.`;
  if (x.step === "captured") return x.built ? "New code was written and is not proven yet." : "The new code is not written yet.";
  return "Nothing was recorded from the old code yet.";
}
const newOn = (x: MoveSlice): string[] => x.targets.filter((t) => t.side === "new").map((t) => t.target);

function Row({ x }: { x: MoveSlice }) {
  const more = x.held && x.held.reasons.length > 1 ? x.held.reasons.slice(1) : [];
  const facts = [x.runtime ? `recorded with ${x.runtime}` : null, x.branch_pct === null ? null : `the tests reach ${Math.round(x.branch_pct)}% of the old code's branches`, x.held_out ? `${x.held_out} test${s(x.held_out)} kept from the session that writes the new code` : null, x.built?.run_id ? `built by run ${x.built.run_id}` : null].filter((f): f is string => f !== null);
  return (
    <tr>
      <td>{x.slice.replace(/_/g, " ")}{facts.length || more.length ? <details><summary>Details</summary><div className="raw">{[...facts, ...more].join("\n")}</div></details> : null}</td>
      <td className="num">{x.tests ?? "none yet"}</td>
      <td><span className={STEP[x.step][1]}>{STEP[x.step][0]}</span><div className="sub">{equalLine(x)}</div></td>
      <td>{x.targets.length === 0 ? "The old code everywhere" : x.targets.map((t) => <div key={t.target}>{t.target}: the {t.side} code since {day(t.at)}, by {t.by}</div>)}</td>
    </tr>
  );
}

function Move({ m }: { m: MoveOf }) {
  const proven = m.slices.filter((x) => x.step === "proven").length;
  const over = m.slices.filter((x) => newOn(x).length > 0).length;
  const live = m.slices.filter((x) => newOn(x).some((t) => t === "production" || t === "live")).length;
  const pr = safeHttpsHref(m.pr_url);
  return (
    <div className="card">
      <div className="ihead" style={{ flexWrap: "wrap" }}><h2>{m.repo} to {m.to}</h2><span className="sub">started {day(m.started_at)}</span></div>
      <p className="plain">{m.slices.length === 0 ? "It is not cut into slices yet." : `${proven} of ${m.slices.length} slice${s(m.slices.length)} proven equal. ${over === 0 ? "None runs its new code anywhere yet." : `${over} ${over === 1 ? "runs its" : "run their"} new code somewhere, ${live} of them in production.`}`}</p>
      {m.slices.length ? <div className="tw"><table>
        <thead><tr><th>Slice</th><th className="num">Tests recorded</th><th>Equal</th><th>Runs now</th></tr></thead>
        <tbody>{m.slices.map((x) => <Row key={x.slice} x={x} />)}</tbody>
      </table></div> : null}
      {pr ? <div className="btns"><a className="btn" href={pr} target="_blank" rel="noopener noreferrer">Open the pull request</a></div> : null}
      <details><summary>Details</summary><div className="raw">{`${m.id}\nbranch ${m.branch}\nold code at ${m.old_commit}`}</div></details>
    </div>
  );
}

/** quiet: drawn inside Deploys, so with no move, while reading, and on a failed read nothing about moves appears at all. */
export interface MovesViewProps { moves: readonly MoveOf[] | null; unread: readonly { repo: string; id: string }[]; err: { status: number; message: string } | null; onRetry: () => void; quiet?: boolean; /** the folder name of one repository: only its moves are in moves and unread, and the page says so */ folder?: string }
/** The page, pure in its props. A plan nobody went on with is folded away, so a dry run never hides a move under way. */
export function MovesView({ moves, unread, err, onRetry, quiet = false, folder }: MovesViewProps) {
  if (quiet && (err || !moves || (moves.length === 0 && unread.length === 0))) return null;
  const begun = (moves ?? []).filter((m) => m.slices.some((x) => x.step !== "planned"));
  const plans = (moves ?? []).filter((m) => !begun.includes(m));
  let body: React.ReactNode;
  if (err && (err.status === 403 || err.status === 404)) body = <EmptyState say="Moves are read from the folders of the computer that runs this Hub. Open the Hub there." next={<a className="btn" href="#all">See all work</a>} />;
  else if (err) body = <div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  else if (!moves) body = <Loading what="Reading the moves on this computer" />;
  else if (folder && moves.length === 0 && unread.length === 0) body = <EmptyState say={`No old system is being moved in a folder called ${folder} on this computer.`} next={<a className="btn" href="#moves">See every move</a>} />;
  else if (moves.length === 0 && unread.length === 0) body = <EmptyState say="No old system is being moved on this computer." next={<p className="plain"><Say text="To see what a move would take, and change nothing, run `loki modernize . --to python3 --dry-run` in its folder." /></p>} />;
  else body = <>
    {unread.map((u) => <div key={u.id} className="note warn" role="status">A move in {u.repo} could not be read ({u.id}). Its log may be cut off.</div>)}
    {begun.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}
    {plans.length === 0 ? null : begun.length === 0 ? plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />) : <details><summary>{plans.length} plan{s(plans.length)} nobody went on with</summary>{plans.map((m) => <Move key={`${m.repo} ${m.id}`} m={m} />)}</details>}
  </>;
  const lede = <p className="lede">An old system moved in slices: each is proven to do what the old code did before anything runs it.</p>;
  if (quiet) return <section aria-label="Moves"><h2>Moves</h2>{lede}{body}</section>;
  if (folder) return <div>{lede}{body}</div>;
  return <section className="page"><div className="dwrap">{lede}{body}</div></section>;
}

/** repo: one repository (its page draws this under its Moves tab). A move is kept by the name of its folder, so the ones of a folder with the repository's name are shown. */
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
  const folder = repo?.split("/").pop(), mine = (x: { repo: string }): boolean => !folder || x.repo.toLowerCase() === folder.toLowerCase();
  return <MovesView moves={got?.moves.filter(mine) ?? null} unread={got?.unread.filter(mine) ?? []} err={err} onRetry={retry} quiet={quiet} folder={folder} />;
}
