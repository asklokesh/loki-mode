// The branch part of a piece of work: whether the branch merges into its target (the run's merge field) and the pull request's state (GET /v1/pr-state, which
// records only open, merged or closed). Also the delivery part (the pull request, or why none was opened) and the live previews. Each draws nothing it was not told.
import { useEffect, useState } from "react";
import type { Delivery, DeliverySay, MergeState, Preview, PrStateEntry } from "../api";
import { ago, hostOf, notOpenedPlain, PUSH_FAILED, safeHttpsHref } from "../lib/model";
import { prNumber, shortSha } from "../lib/detail";
import { Button, CopyButton, TextField } from "./Controls";
import { sendJson } from "../api";
import { hubGet } from "../lib/pages";
import { withQuery } from "../lib/router";
import { Note } from "./Status";
import { UpdateOnMain } from "./UpdateOnMain";

const Command = ({ cmd }: { cmd: string }) => <div><pre className="lk-code">{cmd}</pre><CopyButton text={cmd} label="Copy the command" small /></div>;

/** One fact about the branch: the sentence, and what is quiet beside it. */
function Fact({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return <p className="lk-line" data-testid="branch-fact"><span className="lk-long">{children}{aside ? <span className="lk-f3 lk-xs"> {aside}</span> : null}</span></p>;
}

function MergeRow({ m }: { m: MergeState }) {
  const behind = typeof m.behind === "number" && m.behind > 0 ? ` ${m.target} has ${m.behind} commit${m.behind === 1 ? "" : "s"} this branch does not.` : "";
  if (m.state === true) return <Fact><b>No conflicts with {m.target}.</b>{behind}</Fact>;
  if (m.state === false) {
    const shown = m.conflicts.slice(0, 5);
    return (
      <Fact aside={`${m.conflicts.length} conflict${m.conflicts.length === 1 ? "" : "s"}`}><b>Does not merge into {m.target} as it stands.</b> {m.conflicts.length ? <>Conflicts in {shown.map((f, i) => <span key={f}>{i ? ", " : ""}<span className="lk-mono">{f}</span></span>)}{m.conflicts.length > shown.length ? ` and ${m.conflicts.length - shown.length} more` : ""}.</> : "Git reported a conflict."}{behind}</Fact>
    );
  }
  return <Fact aside="not measured">Loki could not tell whether this merges into {m.target}.{behind}</Fact>;
}

/** The Hub updates a pull request on github.com only. Its state is read on other hosts too, and each sentence names the host from the link. */
const onGitHub = (url: string): boolean => hostOf(safeHttpsHref(url) ?? "") === "github.com";
function PrRow({ url, draft, state, checking }: { url: string; draft: boolean | null; state: PrStateEntry | null; checking: boolean }) {
  const safe = safeHttpsHref(url), num = prNumber(url), over = state?.state === "merged" || state?.state === "closed", name = `${draft && !over ? "draft " : ""}pull request${num ? ` #${num}` : ""}`;
  const link = safe ? <a href={safe} target="_blank" rel="noopener noreferrer">{name} on {hostOf(safe)}</a> : <span>{name}</span>;
  const at = safe && !onGitHub(url) ? hostOf(safe) : null;
  if (!state) return <Fact aside={link}>{checking ? `Reading this pull request's state from ${at ?? "GitHub"}.` : at ? `Loki has not read this pull request on ${at}. It is read when this Hub's machine has a checkout of the repository and a key for that host.` : "Loki has not read this pull request's state from GitHub yet."}</Fact>;
  if (state.state === "merged") return <Fact aside={link}><b>Merged</b>{state.merged_at ? ` ${ago(state.merged_at)}` : ""}.</Fact>;
  if (state.state === "closed") return <Fact aside={link}><b>Closed without merging.</b></Fact>;
  return <Fact aside={link}><b>Open{draft ? ", as a draft" : ""}.</b></Fact>;
}

/** Nothing to say (no merge record and no pull request): no part. */
export function GitHubCard({ merge, prUrl, prDraft, prState, checking }: { merge: MergeState | null | undefined; prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean }) {
  if (!merge && !prUrl) return null;
  return (
    <section className="lk-sect" aria-label="The branch">
      <h2>The branch</h2>
      {merge ? <MergeRow m={merge} /> : null}
      {prUrl ? <PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} /> : null}
      {prState ? <p className="lk-f3 lk-xs">{prUrl && safeHttpsHref(prUrl) && !onGitHub(prUrl) ? `State read from ${hostOf(safeHttpsHref(prUrl)!)}` : "GitHub state read"} {ago(prState.checked_at)}.</p> : null}
    </section>
  );
}

/** Open the pull request: whether the server would take it (and why not), and its state on this page. */
export interface PublishAction { can: boolean; whyNot: string | null; busy: boolean; msg: { t: string; bad: boolean } | null; onPublish: () => void }

/** Delivery, at the top of a finished run on every tab: the pull request as a link with its state, or, when none was opened, that it was not, why
 *  (the run's own words beside the plain sentence), the branch and commit the work is on, the command that publishes it, and Open the pull request. */
export function DeliveryCard({ prUrl, prDraft, prState, checking, delivery, say, head, publish, gone, primary, changeId, todo = "" }: {
  prUrl: string | null; prDraft: boolean | null; prState: PrStateEntry | null; checking: boolean; delivery: Delivery | null | undefined; /** the server's one answer on how this work was delivered; absent on an older server */ say?: DeliverySay; head: string | null; publish: PublishAction; /** the work of this run is not on this Hub's computer any more */ gone: boolean; /** what to press or do about it (lib/model.ts notOpenedDo) */ todo?: string; primary: boolean; /** the piece of work, whose pull request can be brought up to date from here */ changeId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const said = publish.msg ? <Note tone={publish.msg.bad ? "bad" : "ok"}>{publish.msg.t}</Note> : null;
  if (prUrl) return <section className="lk-sect" aria-label="Pull request"><PrRow url={prUrl} draft={prDraft} state={prState} checking={checking} />{changeId && onGitHub(prUrl) && prState?.state !== "merged" && prState?.state !== "closed" ? <UpdateOnMain changeId={changeId} /> : null}{said}</section>;
  if (say && (say.state === "unchanged" || say.state === "unknown") && !publish.can) return <section className="lk-sect" aria-label="Pull request"><Fact>{say.say}</Fact></section>;
  if (gone) return <section className="lk-sect" aria-label="Pull request"><Fact>{todo || <b>No pull request was opened.</b>}</Fact></section>; // nothing can be done about it here: one sentence
  const why = delivery?.not_opened ?? null, plain = notOpenedPlain(why);
  // The generic reason says little on its own, so the run's own line is shown open beside it.
  const generic = plain === PUSH_FAILED;
  return (
    <section className="lk-sect" aria-label="Pull request">
      <Fact><b>No pull request was opened.</b> {why ? plain : publish.whyNot ?? ""} {todo}</Fact>
      <p className="lk-text lk-f2 lk-long">{delivery?.branch ? <>Branch <span className="lk-mono">{delivery.branch}</span>{head ? <> at commit <span className="lk-mono">{shortSha(head)}</span></> : null}, in this machine's checkout.</> : "The run did not record its branch."}</p>
      {why ? <details open={generic || open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}><summary className="lk-tap">What the run recorded</summary><pre className="lk-code">{why}</pre></details> : null}
      {publish.can ? <div><Button kind={primary ? "main" : "quiet"} busy={publish.busy} onClick={publish.onPublish}>{publish.busy ? "Opening the pull request" : "Open the pull request"}</Button></div> : why && publish.whyNot ? <p className="lk-f2">{publish.whyNot}</p> : null}
      {said}
      {delivery?.publish_command && (say ? say.can_open : true) ? <details><summary className="lk-tap">Or from a terminal in the repository</summary><Command cmd={delivery.publish_command} /></details> : null}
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
            <Fact aside={live && safe ? <a href={safe} target="_blank" rel="noopener noreferrer">Open on {hostOf(safe)}</a> : null}>
              <b>{p.label ? `${p.label.charAt(0).toUpperCase()}${p.label.slice(1)}.` : "This preview's record is not signed by this machine."}</b> {p.why}{" "}
              {live ? `On ${p.host}, a preview and not production.` : p.state === "removed" ? `Removed ${p.removed_at ? ago(p.removed_at) : ""}.` : `State: ${p.state}.`}
            </Fact>
            <p className="lk-f3 lk-xs">Commit <span className="lk-mono">{shortSha(p.commit)}</span>, made {ago(p.created_at)}. Address: {p.health.status}{p.health.code ? ` (HTTP ${p.health.code})` : ""}. {p.database ? "It has its own database, deleted with it." : "It has no database."}</p>
            {p.state !== "removed" ? <details><summary className="lk-tap">Take it down</summary><Command cmd={`loki deploy down ${p.id}`} /></details> : null}
          </div>
        );
      })}
    </section>
  );
}

type RemoteState = { has?: boolean; url?: string | null; can?: boolean; why_not?: string | null };

/** The end of the road of a finished new app: whether it has a repository on a code host, one press that makes a private one, and what to do next. */
export function AppHome({ app, source, run, recordHref }: { app: { name: string }; source: string; run: string; recordHref: string }) {
  return <AppRepository key={JSON.stringify([source, run])} app={app} source={source} run={run} recordHref={recordHref} />;
}

function AppRepository({ app, source, run, recordHref }: { app: { name: string }; source: string; run: string; recordHref: string }) {
  const [state, setState] = useState<RemoteState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [name, setName] = useState(app.name);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const read = (): Promise<void> => hubGet<RemoteState>(`/v1/repos/remote?source=${encodeURIComponent(source)}&run=${encodeURIComponent(run)}`).then((s) => { setState(s); setErr(null); }).catch((e: unknown) => { setState(null); setErr((e as Error).message); });
  useEffect(() => { setState(null); setErr(null); setSaid(null); void read(); }, [source, run]); // eslint-disable-line react-hooks/exhaustive-deps
  const make = async (): Promise<void> => {
    setBusy(true);
    setSaid(null);
    try {
      const r = await sendJson<{ pushed?: boolean; say?: string }>("POST", "/v1/repos/remote", { source, run, name: name.trim() });
      setSaid({ t: r.say ?? "", bad: r.pushed === false });
      await read();
    } catch (e) {
      setSaid({ t: (e as Error).message, bad: true });
      setState(null);
      await read();
    } finally {
      setBusy(false);
    }
  };
  const url = state?.has ? safeHttpsHref(state.url ?? null) : null;
  return (
    <div className="lk-sect">
      <p className="lk-f2">This is {app.name}, an app that lives in a folder on the machine that runs this Hub. <a className="lk-link" href={recordHref}>Its signed record is under History.</a></p>
      {!state ? <><p role="status">{err === null ? "Reading the code-host connection." : `The code-host connection could not be read: ${err}`}</p>
        {err !== null ? <Button onClick={() => { setErr(null); void read(); }}>Try again</Button> : null}</> : null}
      {state && !state.has ? <p>This app has no repository on a code host, so it has no pull request and nothing to merge.</p> : null}
      {state && !state.has && state.can ? (
        <>
          <TextField label="Private repository name" kind="code" help="The Hub uses its configured code-host connection to create the repository and push this app." value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
          <div className="lk-acts"><Button busy={busy} disabled={!name.trim()} onClick={() => void make()}>Make a private repository</Button></div>
        </>
      ) : null}
      {state && !state.has && state.why_not ? <p>{state.why_not}</p> : null}
      {state?.has ? <p>{url ? <a className="lk-link lk-long" href={url} target="_blank" rel="noopener noreferrer">{url}</a> : state.url}. The next change is built as a pull request you can merge.</p> : null}
      {said?.t ? <p className={said.bad ? "lk-note lk-bad" : undefined} role="status">{said.t}</p> : null}
      <p><a className="lk-link" href={withQuery("#deploys", { repo: app.name })}>Open it on this computer</a></p>
      <p>To change it, press New work and choose {app.name} under Where.</p>
    </div>
  );
}
