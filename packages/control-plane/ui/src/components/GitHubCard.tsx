// The On GitHub card: whether the branch merges into its target (the run's merge field) and the pull request's state (GET /v1/pr-state, which
// records only open, merged or closed). New file: the card reads two sources the rest of the detail does not, and draws nothing it was not told.
import type { MergeState, PrStateEntry } from "../api";
import { ago, hostOf, safeHttpsHref } from "../lib/model";
import { prNumber } from "../lib/detail";

function MergeRow({ m }: { m: MergeState }) {
  const behind = typeof m.behind === "number" && m.behind > 0 ? ` ${m.target} has ${m.behind} commit${m.behind === 1 ? "" : "s"} this branch does not.` : "";
  if (m.state === true) return <div className="gh"><span className="dot" /><span><b>Merges into {m.target}.</b>{behind}</span><span className="dim">no conflicts</span></div>;
  if (m.state === false) {
    const shown = m.conflicts.slice(0, 5);
    return (
      <div className="gh"><span className="dot b" />
        <span><b>Does not merge into {m.target} as it stands.</b> {m.conflicts.length ? <>Conflicts in {shown.map((f, i) => <span key={f}>{i ? ", " : ""}<span className="mono">{f}</span></span>)}{m.conflicts.length > shown.length ? ` and ${m.conflicts.length - shown.length} more` : ""}.</> : "Git reported a conflict."}{behind}</span>
        <span className="dim">{m.conflicts.length} conflict{m.conflicts.length === 1 ? "" : "s"}</span></div>
    );
  }
  return <div className="gh"><span className="dot i" /><span>Loki could not tell whether this merges into {m.target}.{behind}</span><span className="dim">not measured</span></div>;
}

function PrRow({ url, draft, state, checking }: { url: string; draft: boolean | null; state: PrStateEntry | null; checking: boolean }) {
  const safe = safeHttpsHref(url), num = prNumber(url), name = `${draft ? "draft " : ""}pull request${num ? ` #${num}` : ""}`;
  const link = safe ? <a href={safe} target="_blank" rel="noopener noreferrer">{name} on {hostOf(safe)}</a> : <span className="clip">{name}</span>;
  if (!state) return <div className="gh"><span className="dot i" /><span>{checking ? "Reading this pull request's state from GitHub." : "Loki has not read this pull request's state from GitHub yet."}</span><span className="dim">{link}</span></div>;
  if (state.state === "merged") return <div className="gh"><span className="dot" /><span><b>Merged</b>{state.merged_at ? ` ${ago(state.merged_at)}` : ""}.</span><span className="dim">{link}</span></div>;
  if (state.state === "closed") return <div className="gh"><span className="dot b" /><span><b>Closed without merging.</b></span><span className="dim">{link}</span></div>;
  return <div className="gh"><span className="dot i" /><span><b>Open{draft ? ", as a draft" : ""}.</b> Waiting for a person to review and merge it.</span><span className="dim">{link}</span></div>;
}

/** Nothing to say (no merge record and no pull request): no card. */
export function GitHubCard({ merge, prUrl, prDraft, prState, checking }: { merge: MergeState | null | undefined; prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean }) {
  if (!merge && !prUrl) return null;
  return (
    <div className="card">
      <h3>On GitHub</h3>
      {merge ? <MergeRow m={merge} /> : null}
      {prUrl ? <PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} /> : null}
      {prState ? <p className="note">GitHub state read {ago(prState.checked_at)}.</p> : null}
    </div>
  );
}
