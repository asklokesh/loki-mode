// The line that says what was started and links to it. It lives outside the start box, so it is still there when Home draws
// again or the dialog has closed (lib/started.ts keeps the start and reads its poll address until the run is known).
import { useState } from "react";
import { clearStarted, requestedGoalHref, useStarted } from "../lib/started";
import { href } from "../lib/router";
import { CopyButton, Fold, IconButton } from "./Controls";
import { CommandSaid } from "./Status";

export function StartedLine({ onFollow }: { onFollow?: () => void }) {
  const s = useStarted(), [more, setMore] = useState(false);
  if (!s) return null;
  const bad = s.phase === "refused" || s.phase === "exited";
  // a long goal is followed as a goal, on All work, where its row comes first: the run that is known first is only one of its parts, and while its plan waits for a go it is not under Running
  const link = s.kind === "goal" ? href.view("all") : s.run ? href.run(s.run.source_id, s.run.run_id) : href.view("running");
  const said = `"${s.what.replace(/[.!?]+$/, "")}"`;
  const verb = s.kind === "issue" ? "working on" : "building";
  return (
    <div className="lk-sect" role="status" data-testid="started">
      <div className="lk-line">
        <p className={`lk-grow${bad ? " lk-name" : ""}`}>
          {bad ? `${s.said ?? "The start did not go through."} Nothing is running for ${said}.`
            : s.phase === "queued" ? <>{s.said ?? "Queued."} {said}. <a href={s.requestedGoal ? requestedGoalHref(s.requestedGoal) : "#work/queued"}
              onClick={() => onFollow?.()}>{s.requestedGoal ? "Open original goal request" : "Open queued work"}</a></>
            : s.said ? <>{s.said} {said}. <a href={link} onClick={() => onFollow?.()}>Follow it</a></>
            : <>Loki is {verb} {said}{s.where ? ` in ${s.where}` : ""}. {s.phase === "starting" ? "It is starting. " : ""}<a href={link} onClick={() => onFollow?.()}>Follow it</a></>}
        </p>
        <IconButton label="Close this line" icon="x" onClick={clearStarted} />
      </div>
      {bad ? <CommandSaid of={s.said} /> : null}
      {s.folder || s.where ? <><Fold label="Details" open={more} onToggle={() => setMore(!more)} />{more ? <><pre className="lk-code">{s.folder ? `folder ${s.folder}` : `in ${s.where}`}</pre><div><CopyButton small text={(s.folder || s.where)!} what="the folder" /></div></> : null}</> : null}
    </div>
  );
}
