// Who built a run and why it took what it took: each round with what went back to the builder, each move to another model with its reason, and dollars per
// round and in total (#949). New file: the Cost tab (WorkDetail.tsx) splits money by stage, which says nothing about rounds. Drawn from the run's events
// (lib/detail.ts roundsOf) and its statement; a test's own content is never here, only that it did not pass.
import { FactList } from "./Status";
import type { RunDetail, RunRow, RunStatement } from "../api";
import { NEXT_STEP, prNumber, roundMoney, roundTotal, type Round, type RoundMove, type Story, type StoryAskedItem, type StoryRound } from "../lib/detail";
import { safeHttpsHref } from "../lib/model";
import { firstSentence } from "./QuestionCard";

const s = (n: number): string => (n === 1 ? "" : "s");
/** A reason ends in one full stop, whoever wrote it. */
const ended = (t: string): string => `${firstSentence(t, 280).replace(/[.\s]+$/, "")}.`;

function Move({ m }: { m: RoundMove }) {
  return (
    <p className="lk-text lk-long"><b>Changed model{m.from ? <> from {m.from}</> : null} to {m.to}.</b> {m.reason ? ended(m.reason) : "The run recorded no reason."}{m.by === "model" ? " A model decided this." : m.by === "rule" ? " Loki's own rule decided this." : ""}</p>
  );
}

function One({ r, last, running }: { r: Round; last: boolean; running: boolean }) {
  const went = r.sent_back.length;
  const next = r.next ? NEXT_STEP[r.next.step] : undefined;
  return (
    <li className="lk-sect">
      <div className="lk-line">
        <h2>{r.n === 1 ? "Round 1: the build" : `Round ${r.n}: sent back to the builder`}</h2>
        <span className="lk-mono">{roundMoney(r)}</span>
      </div>
      <p className="lk-f3 lk-sm">{r.model ? `Built by ${r.model}. ` : ""}{r.sessions ? `${r.sessions} session${s(r.sessions)}.` : ""}</p>
      {r.moves.map((m, i) => <Move key={i} m={m} />)}
      {r.n > 1 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">What was sent back</h2>
          {went ? <ul className="lk-text">{r.sent_back.map((g) => <li key={g.name} className="lk-long">{g.name}{g.count > 1 ? ` (${g.count} times)` : ""}</li>)}</ul> : null}
          {r.withheld ? <p className="lk-text">{r.withheld} independent check{s(r.withheld)} did not pass. The builder was told only that, so what {r.withheld === 1 ? "it runs" : "they run"} is not shown here.</p> : null}
          {!went && !r.withheld ? <p className="lk-text">{last && running ? "It is written down when the round ends." : "The run did not record what went back."}</p> : null}
        </div>
      ) : null}
      {next ? <p className="lk-text"><b>Then: {next.toLowerCase()}.</b>{r.next!.reason ? ` ${ended(r.next!.reason)}` : ""}{r.next!.by === "rule" ? " Loki's own rule decided this." : r.next!.by === "model" ? " A model decided this from the evidence." : ""}</p> : null}
    </li>
  );
}

const sizeWords = (z: StoryRound["size"]): string => (z ? `${z.files} file${s(z.files)}, +${z.added} -${z.removed} lines` : "not measured");
/** One argued round, from the numbers the engine stored; nothing is counted here. */
function Argued({ r }: { r: StoryRound }) {
  return (
    <li>{r.loop === "review" ? "After review" : "To close open items"} (round {r.n}): {r.raised} raised, {r.closed === null ? "closed not measured" : `${r.closed} closed`}, {r.declined} declined. Size {sizeWords(r.size)}.{r.again.length > 0 ? <> Changed again: <span className="lk-mono">{r.again.join(", ")}</span>.</> : null}{r.kept ? "" : " Undone."}</li>
  );
}
function Held({ f }: { f: StoryAskedItem }) { return <li className="lk-long">{f.words}{f.why_not ? ` (${f.why_not})` : ""}</li>; }

/** The story of how the change was argued over: each round on expand, the findings that hold it and where they point, and what the asked reader said. */
function Argument({ story, prUrl }: { story: Story; prUrl: string | null }) {
  const files = safeHttpsHref(prUrl && prNumber(prUrl) ? `${prUrl.replace(/[/?#]*$/, "")}/files` : prUrl);
  const a = story.asked;
  return (
    <>
      {story.rounds && story.rounds.rounds.length > 0 ? (
        <details><summary className="lk-tap">Each round</summary><ol className="lk-text">{story.rounds.rounds.map((r) => <Argued key={`${r.loop}${r.n}`} r={r} />)}</ol></details>
      ) : null}
      {story.findings.length > 0 ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Findings that hold this change</h2>
          <ul className="lk-text">{story.findings.map((f, i) => {
            const at = f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : null;
            return <li key={i}>{f.text} {at ? (files ? <a className="lk-link lk-mono" href={files} target="_blank" rel="noopener noreferrer">{at}</a> : <span className="lk-mono lk-long">{at}</span>) : <span>({f.says})</span>}</li>;
          })}</ul>
        </div>
      ) : null}
      {a ? (
        <div className="lk-sect">
          <h2 className="lk-h2">Is this what was asked</h2>
          <p className="lk-text">{a.read ? a.say : `The reader did not read this change: ${a.why ?? "no reason was recorded"}.`}</p>
          {a.read && (a.held.length > 0 || a.said.length > 0 || a.unsure.length > 0) ? (
            <details><summary className="lk-tap">Details</summary>
              {a.held.length > 0 ? <><p className="lk-f3 lk-sm">Held</p><ul className="lk-text">{a.held.map((f, i) => <Held key={i} f={f} />)}</ul></> : null}
              {a.said.length > 0 ? <><p className="lk-f3 lk-sm">Said, held nothing</p><ul className="lk-text">{a.said.map((f, i) => <Held key={i} f={f} />)}</ul></> : null}
              {a.unsure.length > 0 ? <><p className="lk-f3 lk-sm">Unsure</p><ul className="lk-text">{a.unsure.map((t, i) => <li key={i} className="lk-cut">{t}</li>)}</ul></> : null}
            </details>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** The Rounds tab, pure in its props. built: the run, for what its statement says built it. cut: more events than the page reads, so the figures may be low. */
export function Rounds({ rounds, built, running, cut, story = null }: { rounds: readonly Round[]; built: RunDetail | RunRow; running: boolean; cut: boolean; story?: Story | null }) {
  const st = built as RunStatement;
  const moves = rounds.reduce((t, r) => t + r.moves.length, 0);
  const back = Math.max(0, rounds.length - 1);
  const total = roundTotal(rounds);
  const engine = story?.rounds?.line ?? null; // the engine's own sentence; the page words it only for runs sealed by an older Loki
  const prUrl = (built as RunRow).pr_url ?? (built as RunDetail).delivery?.pr_url ?? null;
  return (
    <>
      <div className="lk-sect">
        <h2>Why it took what it took</h2>
        {engine ? (
          <p className="lk-text">{engine}{back < 1 ? "" : ` The list below shows the ${back === 1 ? "one time" : `${back} times`} it went back to repair a failed check or close an open item.`}{moves === 0 ? "" : ` It changed models ${moves === 1 ? "once" : `${moves} times`}.`}</p>
        ) : rounds.length === 0 ? <p className="lk-text">No build round was recorded in the available events.</p> : (
          <p className="lk-text">{back === 0 ? "One build round was recorded." : `Work went back to the builder ${back === 1 ? "once" : `${back} times`}.`} {moves === 0 ? "No model changes were recorded." : `It changed models ${moves === 1 ? "once" : `${moves} times`}.`}</p>
        )}
        {story ? <Argument story={story} prUrl={prUrl} /> : null}
        <FactList items={[
          ["Built with", st.adapter ? `${st.adapter}${st.adapter_version ? ` ${st.adapter_version}` : ""}` : "not recorded"], ["Model", built.model ?? "not recorded"], ["Built at", st.endpoint ?? "not recorded"], ["Label rules", st.label_version ?? "not recorded"], [running ? "Spent so far" : "Spent", rounds.length ? roundMoney(total) : "not measured"], ["Odd input", story?.odd_input ?? null]]} />
        {cut ? <p className="lk-f3 lk-sm">This run has more events than the page reads, so rounds and dollars may be missing.</p> : null}
      </div>
      <ol className="lk-rows">{rounds.map((r, i) => <One key={r.n} r={r} last={i === rounds.length - 1} running={running} />)}</ol>
    </>
  );
}
