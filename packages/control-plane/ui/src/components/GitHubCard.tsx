// The branch part of a piece of work: whether the branch merges into its target (the run's merge field) and the pull request's state (GET /v1/pr-state, which
// records only open, merged or closed). Also the delivery part (the pull request, or why none was opened) and the live previews. Each draws nothing it was not told.
import { useState } from "react";
import type { Delivery, MergeState, Preview, PrStateEntry } from "../api";
import { ago, hostOf, notOpenedPlain, PUSH_FAILED, safeHttpsHref } from "../lib/model";
import { prNumber, shortSha } from "../lib/detail";
import { Button, toast } from "./Controls";
import { Icon, type IconId, type Tone } from "./Icon";
import { Note } from "./Status";
import { UpdateOnMain } from "./UpdateOnMain";

const copy = (text: string): void => { try { void navigator.clipboard.writeText(text).then(() => toast({ text: "Copied." }), () => toast({ text: "Your browser did not allow copying. Select the text and copy it.", error: true })); } catch { toast({ text: "Your browser did not allow copying. Select the text and copy it.", error: true }); } };
const Command = ({ cmd }: { cmd: string }) => <div><pre className="lk-code">{cmd}</pre><Button small icon="copy" onClick={() => copy(cmd)}>Copy the command</Button></div>;

const MARK: Record<"ok" | "bad" | "info", [IconId, Tone]> = { ok: ["check", "ok"], bad: ["x", "bad"], info: ["dash", "f3"] };
/** One fact about the branch: a mark, the sentence, and what is quiet beside it. */
function Fact({ tone, children, aside }: { tone: "ok" | "bad" | "info"; children: React.ReactNode; aside?: React.ReactNode }) {
  const [icon, t] = MARK[tone];
  return <p className="lk-line" data-testid="branch-fact"><Icon id={icon} tone={t} /><span>{children}</span>{aside ? <span className="lk-f3 lk-xs lk-grow">{aside}</span> : null}</p>;
}

function MergeRow({ m }: { m: MergeState }) {
  const behind = typeof m.behind === "number" && m.behind > 0 ? ` ${m.target} has ${m.behind} commit${m.behind === 1 ? "" : "s"} this branch does not.` : "";
  if (m.state === true) return <Fact tone="ok" aside="no conflicts"><b>Merges into {m.target}.</b>{behind}</Fact>;
  if (m.state === false) {
    const shown = m.conflicts.slice(0, 5);
    return (
      <Fact tone="bad" aside={`${m.conflicts.length} conflict${m.conflicts.length === 1 ? "" : "s"}`}><b>Does not merge into {m.target} as it stands.</b> {m.conflicts.length ? <>Conflicts in {shown.map((f, i) => <span key={f}>{i ? ", " : ""}<span className="lk-mono">{f}</span></span>)}{m.conflicts.length > shown.length ? ` and ${m.conflicts.length - shown.length} more` : ""}.</> : "Git reported a conflict."}{behind}</Fact>
    );
  }
  return <Fact tone="info" aside="not measured">Loki could not tell whether this merges into {m.target}.{behind}</Fact>;
}

/** The Hub reads and updates pull requests on github.com only; on any other host it shows the link the run kept and says so. */
export const NOT_READ_HERE = "Loki cannot read or update a pull request on this host yet.";
const onGitHub = (url: string): boolean => hostOf(safeHttpsHref(url) ?? "") === "github.com";
function PrRow({ url, draft, state, checking }: { url: string; draft: boolean | null; state: PrStateEntry | null; checking: boolean }) {
  const safe = safeHttpsHref(url), num = prNumber(url), name = `${draft ? "draft " : ""}pull request${num ? ` #${num}` : ""}`;
  const link = safe ? <a href={safe} target="_blank" rel="noopener noreferrer">{name} on {hostOf(safe)}</a> : <span>{name}</span>;
  if (!state && safe && !onGitHub(url)) return <Fact tone="info" aside={link}>{NOT_READ_HERE}</Fact>;
  if (!state) return <Fact tone="info" aside={link}>{checking ? "Reading this pull request's state from GitHub." : "Loki has not read this pull request's state from GitHub yet."}</Fact>;
  if (state.state === "merged") return <Fact tone="ok" aside={link}><b>Merged</b>{state.merged_at ? ` ${ago(state.merged_at)}` : ""}.</Fact>;
  if (state.state === "closed") return <Fact tone="bad" aside={link}><b>Closed without merging.</b></Fact>;
  return <Fact tone="info" aside={link}><b>Open{draft ? ", as a draft" : ""}.</b> Waiting for a person to review and merge it.</Fact>;
}

/** Nothing to say (no merge record and no pull request): no part. */
export function GitHubCard({ merge, prUrl, prDraft, prState, checking }: { merge: MergeState | null | undefined; prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean }) {
  if (!merge && !prUrl) return null;
  return (
    <section className="lk-sect" aria-label="The branch">
      <h2>The branch</h2>
      {merge ? <MergeRow m={merge} /> : null}
      {prUrl ? <PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} /> : null}
      {prState ? <p className="lk-f3 lk-xs">GitHub state read {ago(prState.checked_at)}.</p> : null}
    </section>
  );
}

/** Open the pull request: whether the server would take it (and why not), and its state on this page. */
export interface PublishAction { can: boolean; whyNot: string | null; busy: boolean; msg: { t: string; bad: boolean } | null; onPublish: () => void }

/** Delivery, at the top of a finished run on every tab: the pull request as a link with its state, or, when none was opened, that it was not, why
 *  (the run's own words beside the plain sentence), the branch and commit the work is on, the command that publishes it, and Open the pull request. */
export function DeliveryCard({ prUrl, prDraft, prState, checking, delivery, head, publish, primary, changeId }: {
  prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean; delivery: Delivery | null | undefined; head: string | null; publish: PublishAction; primary: boolean; /** the piece of work, whose pull request can be brought up to date from here */ changeId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const said = publish.msg ? <Note tone={publish.msg.bad ? "bad" : "ok"}>{publish.msg.t}</Note> : null;
  if (prUrl) return <section className="lk-sect" aria-label="Pull request"><h2>Pull request</h2><PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} />{changeId && onGitHub(prUrl) && prState?.state !== "merged" && prState?.state !== "closed" ? <UpdateOnMain changeId={changeId} /> : null}{said}</section>;
  const why = delivery?.not_opened ?? null, plain = notOpenedPlain(why);
  // The generic reason says little on its own, so the run's own line is shown open beside it.
  const generic = plain === PUSH_FAILED;
  return (
    <section className="lk-sect" aria-label="Pull request">
      <h2>Pull request</h2>
      <Fact tone="bad"><b>No pull request was opened.</b> {why ? plain : "The run did not say why."}</Fact>
      <p className="lk-text lk-f2">{delivery?.branch ? <>Branch <span className="lk-mono">{delivery.branch}</span>{head ? <> at commit <span className="lk-mono">{shortSha(head)}</span></> : null}, in this machine's checkout.</> : "The run did not record its branch."}</p>
      {why ? <details open={generic || open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}><summary>What the run recorded</summary><pre className="lk-code">{why}</pre></details> : null}
      <div><Button kind={primary ? "main" : "quiet"} disabled={!publish.can} busy={publish.busy} reason={publish.whyNot ?? undefined} onClick={publish.onPublish}>{publish.busy ? "Opening the pull request" : "Open the pull request"}</Button></div>
      {!publish.can && publish.whyNot ? <p className="lk-f3 lk-xs">{publish.whyNot}</p> : null}
      {said}
      {delivery?.publish_command ? <details><summary>Or from a terminal in the repository</summary><Command cmd={delivery.publish_command} /></details> : null}
    </section>
  );
}

/** The live previews made of this run's build, newest first: the label, whether it is still there, and how to remove it. A preview of an unproven build says so
 *  before its link. Nothing was made: no part. */
export function PreviewCard({ previews }: { previews: readonly Preview[] }) {
  if (previews.length === 0) return null;
  return (
    <section className="lk-sect" aria-label="Live preview">
      <h2>Live preview</h2>
      {previews.map((p) => {
        const safe = safeHttpsHref(p.url), live = p.state === "live";
        return (
          <div key={p.id} className="lk-sect">
            <Fact tone={p.proven && live ? "ok" : live ? "info" : "bad"} aside={live && safe ? <a href={safe} target="_blank" rel="noopener noreferrer">Open on {hostOf(safe)}</a> : null}>
              <b>{p.label ? `${p.label.charAt(0).toUpperCase()}${p.label.slice(1)}.` : "This preview's record is not signed by this machine."}</b> {p.why}{" "}
              {live ? `On ${p.host}, a preview and not production.` : p.state === "removed" ? `Removed ${p.removed_at ? ago(p.removed_at) : ""}.` : `State: ${p.state}.`}
            </Fact>
            <p className="lk-f3 lk-xs">Commit <span className="lk-mono">{shortSha(p.commit)}</span>, made {ago(p.created_at)}. Address: {p.health.status}{p.health.code ? ` (HTTP ${p.health.code})` : ""}. {p.database ? "It has its own database, deleted with it." : "It has no database."}</p>
            {p.state !== "removed" ? <details><summary>Take it down</summary><Command cmd={`loki deploy down ${p.id}`} /></details> : null}
          </div>
        );
      })}
    </section>
  );
}
