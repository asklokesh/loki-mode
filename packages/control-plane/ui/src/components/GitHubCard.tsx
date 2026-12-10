// The On GitHub card: whether the branch merges into its target (the run's merge field) and the pull request's state (GET /v1/pr-state, which
// records only open, merged or closed). New file: the card reads two sources the rest of the detail does not, and draws nothing it was not told.
import type { Delivery, MergeState, PrStateEntry } from "../api";
import { ago, hostOf, notOpenedPlain, PUSH_FAILED, safeHttpsHref } from "../lib/model";
import { prNumber, shortSha } from "../lib/detail";
import { CopyCommand } from "./CheckItems";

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

/** Open the pull request: whether the server would take it (and why not), and its state on this page. */
export interface PublishAction { can: boolean; whyNot: string | null; busy: boolean; msg: { t: string; bad: boolean } | null; onPublish: () => void }

/** Delivery, at the top of a finished run on every tab: the pull request as a link with its state, or, when none was opened, that it was not, why
 *  (the run's own words beside the plain sentence), the branch and commit the work is on, the command that publishes it, and Open the pull request. */
export function DeliveryCard({ prUrl, prDraft, prState, checking, delivery, head, publish, primary }: {
  prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean; delivery: Delivery | null | undefined; head: string | null; publish: PublishAction; primary: boolean;
}) {
  if (prUrl) return <div className="card"><h3>Pull request</h3><PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} />{publish.msg ? <p className={`msg${publish.msg.bad ? " bad" : ""}`} role="status">{publish.msg.t}</p> : null}</div>;
  const why = delivery?.not_opened ?? null, plain = notOpenedPlain(why);
  // The generic reason says little on its own, so the run's own line is shown open beside it.
  const generic = plain === PUSH_FAILED;
  return (
    <div className="card">
      <h3>Pull request</h3>
      <div className="gh"><span className="dot b" /><span><b>No pull request was opened.</b> {why ? plain : "The run did not say why."}</span><span /></div>
      <p className="plain">{delivery?.branch ? <>Branch <span className="mono">{delivery.branch}</span>{head ? <> at commit <span className="mono">{shortSha(head)}</span></> : null}, in this machine's checkout.</> : "The run did not record its branch."}</p>
      {why ? <details open={generic}><summary>What the run recorded</summary><div className="raw">{why}</div></details> : null}
      <div className="btns">
        <button className={`btn${primary ? " pri" : ""}`} disabled={!publish.can || publish.busy} title={publish.can ? undefined : publish.whyNot ?? undefined} onClick={publish.onPublish}>{publish.busy ? "Opening the pull request" : "Open the pull request"}</button>
      </div>
      {!publish.can && publish.whyNot ? <p className="note">{publish.whyNot}</p> : null}
      {publish.msg ? <p className={`msg${publish.msg.bad ? " bad" : ""}`} role="status">{publish.msg.t}</p> : null}
      {delivery?.publish_command ? <><p className="note">Or from a terminal in the repository:</p><CopyCommand cmd={delivery.publish_command} /></> : null}
    </div>
  );
}
