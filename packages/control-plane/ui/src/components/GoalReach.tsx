// Who this reaches, read before a person gives the go on a plan. New file: PlanStep.tsx draws the plan only.
// GoalReachView is pure in its props (tests draw every answer from fixed data); GoalReach reads, and nothing waits for it.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { getGoalReach, type GoalReachRead, type ReachOwners } from "../client/goal_reach";
import { FactList, Loading, Unread } from "./Status";

export type ReachState = { read: GoalReachRead } | { refused: string } | { failed: string } | null;

const owned = (o: ReachOwners): string => {
  const names = [...o.teams.map((t) => t.name), ...o.declared.map((d) => d.owner)];
  return o.state === "known" && names.length ? `Owned by ${[...new Set(names)].join(", ")}` : "Owner unknown";
};

export function GoalReachView({ state, onRetry }: { state: ReachState; onRetry: () => void }) {
  if (state && "refused" in state) return <p className="lk-line lk-f2 lk-sm" data-testid="goal-reach">{state.refused}</p>;
  return (
    <section className="lk-sect lk-read" aria-label="Who this reaches" data-testid="goal-reach">
      <h3>Who this reaches</h3>
      {!state ? <Loading what="Reading who this reaches" rows={2} />
        : "failed" in state ? <Unread what="Who this reaches could not be read." details={state.failed} retry={onRetry} />
        : <>
          <p className="lk-f2">{state.read.say}</p>
          {state.read.repositories?.map((r) => (
            <section key={r.repo ?? r.name} aria-label={r.repo ?? r.name}>
              <h4 className="lk-long">{r.repo ?? (r.name === "." ? "This goal's own repository" : r.name)}</h4>
              <p>{owned(r.owners)}</p>
              <p className="lk-f3 lk-sm">Used by</p>
              {r.consumers.list.length ? <ul>{r.consumers.list.map((c) => (
                <li key={c.repo} className="lk-long">{c.repo}{c.possible ? " (possible)" : ""}: {owned(c.owners)}</li>
              ))}</ul> : null}
              <p className="lk-f2">{r.consumers.say}</p>
            </section>
          ))}
        </>}
    </section>
  );
}

/** A refusal (403, 404) is the server's sentence; anything else is a read that failed, which can be tried again. */
export const reachFailure = (e: unknown): ReachState => {
  const message = (e as Error).message;
  return e instanceof HttpError && (e.status === 403 || e.status === 404) ? { refused: message } : { failed: message };
};

/** stamp changes when the goal or its plan changes, which reads again. */
export function GoalReach({ id, repo, stamp }: { id: string; repo: string; stamp: string }) {
  const [state, setState] = useState<ReachState>(null);
  const turn = useRef(0);
  const read = useCallback((): void => {
    const mine = ++turn.current;
    setState(null);
    getGoalReach(id, repo).then(
      (r) => { if (mine === turn.current) setState({ read: r }); },
      (e: unknown) => { if (mine === turn.current) setState(reachFailure(e)); });
  }, [id, repo]);
  useEffect(() => { read(); return () => { turn.current++; }; }, [read, stamp]);
  return <GoalReachView state={state} onRetry={read} />;
}
