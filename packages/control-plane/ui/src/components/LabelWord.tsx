// The one way a label word is written: the word by its weight, then the figure. New file: it replaces Proof in Status.tsx, which draws a coloured icon.
// LabelWord {label, proven?, total?}   label: a word of the work index ("not_proven"), of a receipt ("NOT PROVEN") or of the Hub ("Not proven").
//   Only Verified is heavy. No label, or a word that is no label, reads "No record". The figure is left out when a number is missing.
import { proofWord, type ProofLabel } from "./Status";

const LOOK: Record<ProofLabel, string> = { Verified: "is-verified", Tested: "is-tested", "Not proven": "is-open", Failed: "is-failed", "Not checked yet": "is-none", "Did not start": "is-stopped" };

export function LabelWord({ label, proven, total }: { label: string | null | undefined; proven?: number | null; total?: number | null }) {
  const word = proofWord(label), counted = word && typeof proven === "number" && typeof total === "number" && Number.isFinite(proven) && Number.isFinite(total) && total > 0;
  return (
    <span className={`lk-lw ${word ? LOOK[word] : "is-none"}`} data-testid="label-word" data-proof={word}>
      <b>{word ?? "No record"}</b>
      {counted ? <span className="lk-fig"><span aria-hidden="true">{proven}/{total}</span><span className="lk-sr">{proven} of {total}</span></span> : null}
    </span>
  );
}

/** The state of a thing that is no piece of work (a runner, a deploy, a source): only its word. look: a person should look at it. quiet: there is nothing to see. */
export type Weight = "look" | "quiet" | undefined;
export const StateWord = ({ word, weight, ...data }: { word: string; weight?: Weight; "data-testid"?: string }) => <span className={`lk-lw${weight ? ` is-${weight}` : ""}`} data-testid="state-word" data-state={word} {...data}><b>{word}</b></span>;
