// The four lines the engine gives for a piece of work: what is done, what is left, who does it, what next. New file: no component draws the engine's
// result as one list; the work page, Needs you and the rows of the work list all read ResultLines through it. Pure in its props.
import type { ResultLines, Who } from "../api";
import { labelClass, labelText } from "../lib/pages";

const WHO: Record<Who, string> = { you: "You", loki: "Loki", nobody: "Nobody, it is finished" };

/** chip false: the label is already beside the title. compact: one line "Next: ..." with the label chip, for a row. Full: Done, Left, Who and Next as a list. */
export function FourLines({ lines, compact = false, chip: withChip = true }: { lines: ResultLines; compact?: boolean; chip?: boolean }) {
  const chip = <span className={labelClass(lines.label)}>{labelText(lines.label)}</span>;
  if (compact) return <span className="fourlines compact">{chip} <span>Next: {lines.next}</span></span>;
  return (
    <div className="fourlines">
      {withChip ? <div className="fl-chip">{chip}</div> : null}
      <dl className="kv">
        <dt>Done</dt><dd>{lines.done}</dd>
        <dt>Left</dt><dd>{lines.left}</dd>
        <dt>Who does it</dt><dd>{WHO[lines.who]}</dd>
        <dt>Next</dt><dd>{lines.next}</dd>
      </dl>
    </div>
  );
}
