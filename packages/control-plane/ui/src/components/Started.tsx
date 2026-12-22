// The line that says what was started and links to it. It lives outside the start box, so it is still there when the first screen turns into
// Needs you or the dialog has closed (lib/started.ts keeps the start and reads its poll address until the run is known).
import { clearStarted, useStarted } from "../lib/started";
import { href } from "../lib/router";
import { Icon } from "./Icon";

export function StartedLine({ onFollow }: { onFollow?: () => void }) {
  const s = useStarted();
  if (!s) return null;
  const bad = s.phase === "refused" || s.phase === "exited";
  // a long goal is followed as a goal, on All work, where its row comes first: the run that is known first is only one of its parts, and while its plan waits for a go it is not under Running
  const link = s.kind === "goal" ? href.view("all") : s.run ? href.run(s.run.source_id, s.run.run_id) : href.view("running");
  const said = `"${s.what.replace(/[.!?]+$/, "")}"`;
  const verb = s.kind === "issue" ? "working on" : "building";
  return (
    <div className="card" role="status" style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10, justifyContent: "space-between" }}>
        <p className={`plain${bad ? " bad" : ""}`} style={{ margin: 0, overflowWrap: "anywhere", minWidth: 0 }}>
          {bad ? `${s.said ?? "The start did not go through."} Nothing is running for ${said}.`
            : s.phase === "queued" ? `${s.said ?? "Queued."} ${said}`
            : <>Loki is {verb} {said}{s.where ? ` in ${s.where}` : ""}. {s.phase === "starting" ? "It is starting. " : ""}<a href={link} onClick={() => onFollow?.()} style={{ textDecoration: "underline" }}>Follow it</a></>}
        </p>
        <button type="button" className="iconbtn" aria-label="Close this line" onClick={clearStarted}><Icon id="x" /></button>
      </div>
      {s.folder || s.where ? <details><summary>Details</summary><pre className="checkout">{s.folder ? `folder ${s.folder}` : `in ${s.where}`}</pre></details> : null}
    </div>
  );
}
