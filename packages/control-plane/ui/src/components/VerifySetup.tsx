// The "Loki verify on pull requests" card of a repository's page: is its file there (GET /v1/verify-pr/setup), and if not, the file that turns it
// on and the three steps to a first result, with no terminal. New file beside Repo.tsx: the card has its own loading, error and copy state, and
// Get started points at it. VerifySetupView is pure in its props so a test draws each state from fixed data; VerifySetup loads. The setup part
// writes nothing: the person adds the file on GitHub. The "Planted wrong versions" part (PlantedView) starts and stops a run on the Hub's machine.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { authToken, base, getMe, HttpError, notServed, sendJson } from "../api";
import { plainScope, releaseLine } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, useRoute, withQuery } from "../lib/router";
import { Button, Checkbox, SidePanel, TextField, CopyButton } from "./Controls";
import { useLive } from "../lib/touch";
import { Note } from "./Status";
import { StateWord } from "./LabelWord";

/** The workflow file on the default branch. version is null when it names no loki-mode version. no_action: it is the longer file. runs_on and require_verified
 *  are its own settings, which the server has then already written into file and file_no_action. All three are absent from a server that does not read them. */
export interface Installed { version: string | null; no_action?: boolean; runs_on?: string | null; require_verified?: boolean }
/** GET /v1/verify-pr/setup. */
export interface Setup { repo: string; default_branch: string; installed: Installed | null; file: string; file_no_action: string; link: string; fit: string[] | null }
export interface SetupState { data: Setup | null; err: ReactNode; loading: boolean; previewAfterWorkflowFailure?: boolean }

export const WORKFLOW_PATH = ".github/workflows/loki-verify.yml";
export const NOT_HERE = "This page reads GitHub with the login of the machine that serves the Hub, so it works only when you open the Hub on that machine.";
const publicGitHub = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i;

/** "owner/name" from what a person types or pastes (a name, or a github.com address), or null. */
export function ownerName(text: string): string | null {
  const value = text.trim().replace(/[?#].*$/, "");
  const t = (publicGitHub.test(value) ? value.replace(publicGitHub, "").split("/").slice(0, 2).join("/") : value).replace(/\.git$/i, "");
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(t) ? t : null;
}

/** Preserve the selection on the repository page without starting a check. */
export function setupLocation(text: string): string | null {
  const value = text.trim();
  const found = /^(?:https:\/\/(?:www\.)?github\.com\/)?([a-z\d-]+\/[\w.-]+)(?:\/pull\/|#)([1-9]\d{0,15})(?:\/(?:files|commits|checks))?\/?(?:[?#].*)?$/i.exec(value);
  if (found) {
    const repo = ownerName(found[1]!);
    return repo && Number.isSafeInteger(Number(found[2])) ? withQuery(href.repo(repo, "checks"), { pr: found[2] }) : null;
  }
  if (/\/pull(?:\/|$)|#\d/i.test(value) || (value.includes("://") && !/^https?:\/\/(?:www\.)?github\.com\//i.test(value))) return null;
  const repo = ownerName(value);
  return repo ? href.repo(repo, "checks") : null;
}

/** Why the card cannot say, in words with a next step. 403 without a code, or a page opened from another machine that gets a 404, means the Hub
 *  was not opened on the machine that serves it (the route exists only for that machine). */
export function setupError(e: unknown, host: string): ReactNode {
  const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
  if ((e instanceof HttpError && e.status === 403 && !e.code) || (notServed(e) && !here)) return NOT_HERE;
  if (notServed(e)) return <>This control service does not set up the check yet. Update Loki and restart it with <code className="lk-mono">loki dashboard</code>.</>;
  const text = (e as Error).message || "GitHub could not be read.";
  if (!(e instanceof HttpError && e.status === 502)) return plainScope(text);
  // 502 is what gh said. Signing in again is the advice only when the sign-in is the problem: not for a missing permission, a network that is down or a slow GitHub.
  if (/gh auth/.test(text)) return `${text} Do that on the machine that serves this page.`;
  if (/not signed in|sign-in has expired/i.test(text)) return <>{text} Sign in with <code className="lk-mono">gh auth login</code> on the machine that serves this page.</>;
  if (/may not read this/.test(text)) return `${text} Ask an admin of the organisation to allow it.`;
  return /^GitHub could not/.test(text) ? `${text.replace(/[.\s]+$/, "")}. Try Refresh in a moment.` : text;
}

const pinnedIn = (file: string): string | null => /(?:loki-verify-pr\.yml@v|loki-mode@)([\w.-]+)/.exec(file)?.[1] ?? null;

/** What `loki verify-pr init` prints about the repository, its words unchanged: "name   value" lines as a list, anything else as a sentence. */
function Fit({ lines }: { lines: readonly string[] }) {
  const rows = lines.slice(1).map((l) => /^\s*(\S.*?) {2,}(\S.*)$/.exec(l));
  return (
    <>
      <p className="lk-text">{lines[0]}</p>
      {lines.slice(1).map((l, i) => (rows[i] ? null : <p key={i} className="lk-text">{l.trim()}</p>))}
      {rows.map((r, i) => (r ? <p key={i} className="lk-text"><b>{r[1]}</b>: {r[2]}</p> : null))}
    </>
  );
}

/** One planted version of GET /v1/verify-pr/planted. null is not known. */
export interface PlantedRow { id: string | number; pr: number | null; kind: string | null; file: string | null; lines: string | number | null; wrong: boolean | null; suite: "pass" | "fail" | null; check: string | null; reason: string | null }
export type Planted =
  | { state: "no_checkout"; say: string }
  | { state: "none" | "running" | "stopping" | "stopped" | "done"; repo: string; sentence: string; prs: number | null; prs_done: number | null; not_made: number | null; rows: PlantedRow[]; per_version_s: number | null };
/** said: what the last Start or Stop answered. busy: that request, or the read after it, is on its way. */
export interface PlantedState { data: Planted | null; err: ReactNode; loading: boolean; busy: "start" | "stop" | null; said: string | null }

const PLANTED_WORD = { no_checkout: "No checkout", none: "Not run", running: "Running", stopping: "Stopping", stopped: "Stopped", done: "Done" } as const;
/** Each row is in the first group that takes it. */
const PLANTED_GROUPS: [string, (r: PlantedRow) => boolean][] = [
  ["Wrong, and the Loki check let it through", (r) => r.wrong === true && r.check === "verified"],
  ["Wrong, passed the tests, not the Loki check", (r) => r.wrong === true && r.check !== "verified" && r.suite === "pass"],
  ["Other wrong ones", (r) => r.wrong === true && r.check !== "verified" && r.suite !== "pass"],
  ["Not shown wrong", (r) => r.wrong === false],
  ["Unknown", (r) => r.wrong !== true && r.wrong !== false],
];
const known = (v: string | number | null | undefined): string => (v === null || v === undefined || v === "" ? "unknown" : String(v));

/** "Planted wrong versions", pure in its props. canAct: the viewer is the owner, who alone may start or stop. Draws nothing before the first answer, and nothing from a Hub without the route. */
export function PlantedView({ st, canAct, onStart, onStop }: { st: PlantedState; canAct: boolean; onStart: () => void; onStop: () => void }) {
  const d = st.data;
  const run = d && d.state !== "no_checkout" ? d : null;
  const canStart = !!run && (run.state === "none" || run.state === "stopped" || run.state === "done");
  const action = !canAct ? null : canStart ? "start" : run?.state === "running" ? "stop" : null;
  // When the focused button goes away, focus moves to the state line instead of the page body.
  const line = useRef<HTMLParagraphElement>(null), held = useRef(false);
  useEffect(() => { if (!action && held.current) { held.current = false; line.current?.focus(); } }, [action]);
  if (!d && !st.err) return null;
  const state = d ? PLANTED_WORD[d.state] : "Not read";
  const per = run?.per_version_s;
  return (
    <section className="lk-field" aria-label="Planted wrong versions" data-testid="planted">
      <h3 className="lk-label">Planted wrong versions</h3>
      <p className="lk-line" ref={line} tabIndex={-1}><StateWord word={state} weight={state === "Running" || state === "Stopping" ? undefined : "quiet"} /></p>
      {st.err ? <p className="lk-text" role="alert">{st.err}</p> : null}
      {d?.state === "no_checkout" ? <p className="lk-text lk-long">{d.say}</p> : null}
      {run?.sentence ? <p className="lk-text lk-long">{run.sentence}</p> : null}
      {run && run.state !== "none" ? <p className="lk-f2">Pull requests done: {known(run.prs_done)} of {known(run.prs)}{run.not_made === 0 ? "" : `. Versions not made: ${known(run.not_made)}`}</p> : null}
      {canStart ? <>
        <p className="lk-text">Loki makes wrong versions of merged pull requests on purpose, then counts which ones the tests and the Loki check let through. It needs Docker on the machine that serves the Hub. It calls no AI model and posts nothing.</p>
        <p className="lk-f2">Time per version: {per === null || per === undefined ? "not measured here yet" : per < 1 ? "under 1 second" : `${Math.round(per)} ${Math.round(per) === 1 ? "second" : "seconds"}`}. The number of versions is known only once it runs.</p>
      </> : null}
      {action ? <div onFocus={() => { held.current = true; }} onBlur={() => { held.current = false; }}><Button small className="lk-tap" busy={!!st.busy || st.loading} onClick={action === "start" ? onStart : onStop}>{action === "stop" ? "Stop" : st.busy === "start" ? "Starting" : "Start"}</Button></div> : null}
      {run?.state === "stopping" ? <p className="lk-text">Stopping after the version now running</p> : null}
      <p className="lk-text lk-long" role="status">{st.said}</p>
      {run && run.rows.length ? (
        <details><summary className="lk-tap">Versions ({run.rows.length})</summary>
          {PLANTED_GROUPS.map(([title, takes]) => {
            const rows = run.rows.filter(takes);
            return rows.length ? (
              <section key={title}><h4 className="lk-label">{`${title} (${rows.length})`}</h4>
                <ul>{rows.map((r) => <li key={r.id} className="lk-text lk-long">{`#${known(r.pr)}, ${known(r.kind)}, `}<span className="lk-mono">{known(r.file)}</span>{`, lines ${known(r.lines)}, tests ${known(r.suite)}, check ${known(r.check)}: ${known(r.reason)}`}</li>)}</ul>
              </section>
            ) : null;
          })}
        </details>
      ) : null}
      <p className="lk-f2">Planted versions are easier to catch than real mistakes. Counts, not an accuracy rate. Read a change before you merge it.</p>
    </section>
  );
}

export interface SetupViewProps { /** the "Planted wrong versions" part, drawn for a repository with a name */ planted?: ReactNode; selectedPr?: string; repo: string; st: SetupState; noAction: boolean; onNoAction: (on: boolean) => void; onRefresh: () => void; onOpen?: () => void; /** draw it with the panel open */ startOpen?: boolean }

/** The row, pure in its props: one line with the state (On, Off) and the act that opens the panel with the file. repo is what the page calls the repository; a name with no owner is said plainly
 *  and nothing is asked of GitHub. onOpen: the person went to GitHub with one of the panel's links. */
export function VerifySetupView({ planted, selectedPr, repo, st, noAction, onNoAction, onRefresh, onOpen, startOpen = false }: SetupViewProps) {
  const slug = ownerName(repo), otherHost = !slug && repo.trim().split("/").length > 2;
  // The last answer stays while it is read again, so an open panel and typed text stay; the state and its sentence say Reading until the new answer is in.
  const d = !slug || st.err ? null : st.data, on = d?.installed ?? null;
  const [panel, setPanel] = useState(startOpen);
  const file = d ? (noAction ? d.file_no_action : d.file) : "";
  const pinned = d ? pinnedIn(d.file) : null;
  const runsOn = /^ {4}runs-on: (.+)$/m.exec(file)?.[1] ?? "the label in it";
  // init's line for a repository with no test the check can run: said first, because then every result is "No proof".
  const none = d?.fit?.slice(1).find((l) => /^\s*No tests for a supported runner were detected\./.test(l)), fit = d?.fit?.filter((l) => l !== none) ?? null;
  const keeps = on ? [...(on.require_verified ? ["require-verified"] : []), ...(noAction && on.runs_on ? [`the runner label ${on.runs_on}`] : [])] : [];
  const newer = !!on?.version && !!pinned && releaseLine({ version: on.version, latest_version: pinned }) !== null;
  const checkRepo = d?.repo ?? slug;
  const checks = withQuery(href.hub("checks"), { repo: checkRepo, pr: checkRepo && selectedPr ? `${checkRepo}#${selectedPr}` : undefined });
  const previewAvailable = !!slug && (!!d || st.previewAfterWorkflowFailure === true);
  // GitHub's own pages. The longer file does not fit in a link, so that one opens the empty new-file page with only the path filled in.
  const newPage = d ? (noAction ? d.link.split("&value=")[0]! : d.link) : "";
  const editPage = d ? `${d.link.split("/new/")[0]}/edit/${d.default_branch.split("/").map(encodeURIComponent).join("/")}/${WORKFLOW_PATH}` : "";
  const theFile = (open: string, label: string, copyFirst: boolean): ReactNode => {
    const go = <Button key="open" kind={copyFirst ? "quiet" : "main"} icon="ext" href={open} target="_blank" rel="noreferrer" onClick={onOpen}>{label}</Button>;
    const cp = <CopyButton key="copy" text={file} label="Copy the file" />;
    return (
      <>
        <Checkbox label="My organisation allows only its own actions" checked={noAction} onChange={onNoAction} />
        <p className="lk-f3 lk-xs">Not sure? On GitHub, open your organisation's Settings, then Actions, then General. Tick this unless all actions are allowed there.</p>
        {noAction ? <p className="lk-text">This longer file uses no one else's actions. {runsOn === "ubuntu-latest"
          ? <>It runs on GitHub's own machines. If you use your own runners, replace <code className="lk-mono">ubuntu-latest</code> with their label everywhere in the file. They need Docker and Node 20 or later.</>
          : <>It runs on your own runners with the label <code className="lk-mono">{runsOn}</code>, which need Docker and Node 20 or later. To use GitHub's own machines, replace that label with <code className="lk-mono">ubuntu-latest</code> everywhere in the file.</>}</p> : null}
        <div className="lk-line">{copyFirst ? [cp, go] : [go, cp]}</div>
        <pre className="lk-code lk-long" tabIndex={0} role="region" aria-label={`The file ${WORKFLOW_PATH}`}>{file}</pre>
      </>
    );
  };
  const state = !slug ? "Not known" : !d || st.loading ? (st.err && !st.loading ? "Not read" : "Reading") : on ? "Workflow found" : "Workflow missing";
  const sentence = otherHost ? <>Workflow setup in Hub reads github.com. For this repository, use <code>loki verify-pr</code> with the full pull request URL from your code host.</>
    : !slug ? "The check works on repositories on GitHub, and Loki does not know this one's owner and name there."
    : !d || st.loading ? (!st.loading && st.err ? st.err : "Reading GitHub")
    : !on ? "This repository does not run the check yet."
    : on.version ? `The file is on ${d.default_branch}. It uses loki-mode ${on.version}.${newer ? " A newer file is available." : ""}` : `The file is on ${d.default_branch}. It does not say which version of loki-mode it uses.${newer ? " A newer file is available." : ""}`;
  return (
    <section className="lk-sect" aria-label="Loki verify on pull requests" data-testid="verify-setup">
      <p className="lk-line">
        <b>Loki verify on pull requests</b><StateWord word={state} weight={state === "Workflow found" ? undefined : "quiet"} /><span className="lk-grow" />
        {slug ? <Button small className="lk-tap" busy={st.loading} onClick={() => { if (!st.loading) onRefresh(); }}>{st.loading ? "Reading" : "Refresh"}</Button> : null}
        {d && !on ? <Button small className="lk-tap" onClick={() => setPanel(true)}>Turn on</Button> : null}
        {d && on ? <Button small className="lk-tap" onClick={() => setPanel(true)}>{newer ? "Update the file" : "Replace the file"}</Button> : null}
      </p>
      <p className="lk-text lk-f2 lk-long" role="status">{sentence}</p>
      {!slug && !otherHost ? <PickRepo /> : null}
      {d && on && !st.loading ? <p className="lk-f2">This confirms the workflow file on the default branch. Check the target pull request to see whether its current revision ran and what it proved.</p> : null}
      {none ? <Note tone="warn">{none.trim()} Before treating a check as proof, add a supported runner and declare its test dependencies on the base branch. <a href="https://github.com/asklokesh/loki-mode/blob/main/docs/verify-pr.md#runner-capabilities">See supported runners</a>.</Note> : null}
      {previewAvailable && slug ? <>
        {!d ? <p className="lk-f2">Workflow status is unknown. You can still preview an authorized pull request for local verification. A preview checks revisions before you run anything.</p> : null}
        <Preview key={slug + ":" + (selectedPr ?? "")} repo={slug} selectedPr={selectedPr} />
      </> : null}
      {d && on ? <div><Button small className="lk-tap" href={checks}>See its results on Pull request checks</Button></div> : null}
      {slug ? planted : null}
      {panel && d ? (
        <SidePanel label="Loki verify on pull requests" title="Loki verify on pull requests" onClose={() => setPanel(false)} foot={on ? <Button href={checks}>See its results</Button> : undefined}>
          {!on ? (
            <>
              <p className="lk-text">It runs a pull request's tests on GitHub Actions and writes what it saw on the pull request. It can run vitest, jest, pytest and bun tests. With other tests it says "No proof". It uses no AI model. It uses your Actions minutes, which GitHub may charge for on private repositories. <a href={href.view("setup")}>What it sends, and where, in Settings</a></p>
              <section className="lk-field"><h3 className="lk-label">1. Add the file</h3>
                <p className="lk-text">Add this file as <span className="lk-mono">{WORKFLOW_PATH}</span> on {d.default_branch}.</p>
                {theFile(newPage, noAction ? "Open GitHub and paste it" : "Open GitHub with the file filled in", noAction)}
                <p className="lk-text lk-f2">On GitHub, read it and commit it. If GitHub opens a pull request for it, merge that first. When you come back here, this page looks again.</p></section>
              <section className="lk-field"><h3 className="lk-label">2. See a result now</h3><p className="lk-text">When the file is on {d.default_branch}, close and reopen an open pull request that has no merge conflict. New pull requests are checked by themselves.</p></section>
              <section className="lk-field"><h3 className="lk-label">3. Read the result</h3><p className="lk-text">Under <a href={checks}>Pull request checks</a>, or on the pull request.</p></section>
            </>
          ) : (
            <>
              <p className="lk-text">New pull requests should get a check named Loki verify. If one gets none, open the repository's Actions tab on GitHub. If it says the workflow is not allowed, replace the file below and tick the box. If there is no Actions tab, Actions is turned off for this repository.</p>
              <section className="lk-field"><h3 className="lk-label">{newer ? "Update the file" : "Replace the file"}</h3>
                <p className="lk-text">Open the file on GitHub, replace all of it with this one, and commit.{keeps.length ? ` This one keeps ${keeps.join(" and ")} from your file.` : ""} {on.no_action === undefined
                  ? "Look at the old file first. If loki-verify-pr.yml is not in it, tick the box below. If it has its own runner label (runs-on) or require-verified, make the same change here."
                  : "If you changed anything else in the old file, make the same change here."}</p>
                {theFile(editPage, "Open the file on GitHub", true)}</section>
            </>
          )}
          {fit?.length !== 1 ? (
            <details open={!on}><summary className="lk-tap">Detected test setup</summary>
              {fit ? <Fit lines={fit} />
                : <p className="lk-text">Loki has no copy of this repository on this machine, so it cannot read its files here. To see this, run <code className="lk-mono">loki verify-pr init</code> inside a copy of the repository. It also writes the file there if it is missing.</p>}
            </details>
          ) : null}
        </SidePanel>
      ) : null}
    </section>
  );
}

interface PullPreview {
  repo: string; number: number; head: string; base: string; branch: string; files: number;
  preflight?: { ready: boolean; missing_tools: string[]; docker_daemon: string };
  handoff?: string;
}

export function previewCommand({ repo, number, head, base }: PullPreview): string {
  return `loki verify-pr 'https://github.com/${repo}/pull/${number}' --json --expect-head ${head} --expect-base ${base}`;
}

function Preview({ repo, selectedPr }: { repo: string; selectedPr?: string }) {
  const [pr, setPr] = useState(selectedPr ?? ""), [preview, setPreview] = useState<PullPreview | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<ReactNode>(null);
  const [command, setCommand] = useState("");
  const [manual, setManual] = useState(false);
  const [retried, setRetried] = useState(false);
  const blocked = preview?.preflight?.ready === false;
  const shown = preview?.handoff && !manual ? command + " --from-hub=" + preview.handoff : command;
  const read = async (pins?: PullPreview) => {
    if (busy || (pins && blocked && retried)) return;
    setRetried(!!pins && blocked);
    setBusy(true);
    setError(null);
    setCommand("");
    setManual(false);
    if (!pins) setPreview(null);
    const token = authToken(), hub = base(), sameViewer = () => token === authToken() && hub === base();
    const query = new URLSearchParams({ repo, pr });
    if (pins) {
      query.set("head", pins.head);
      query.set("base", pins.base);
      query.set("preflight", "1");
    }
    try {
      const p = await hubGet<PullPreview>(`/v1/verify-pr/preview?${query}`, { fresh: true });
      if (!sameViewer()) return;
      if (p.repo !== repo || !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repo) || !Number.isSafeInteger(p.number) ||
          String(p.number) !== pr || ![p.head, p.base].every(s => /^[0-9a-f]{40}$/.test(s)) ||
          (p.handoff !== undefined && (typeof p.handoff !== "string" || !/^[0-9a-f]{32}$/.test(p.handoff))) ||
          (pins && (pins.head !== p.head || pins.base !== p.base || pins.branch !== p.branch))) {
        throw new Error("Could not confirm the selected pull request. Preview it again.");
      }
      const setup = p.preflight;
      if (pins && (!setup || typeof setup.ready !== "boolean" || !Array.isArray(setup.missing_tools) ||
          !setup.missing_tools.every(t => ["git", "gh", "docker"].includes(t)) ||
          (setup.ready && (setup.missing_tools.length > 0 || setup.docker_daemon !== "running")))) {
        throw new Error("The Hub could not confirm local setup. Check the Hub version and preview again.");
      }
      setPreview(p);
      if (pins && setup?.ready) setCommand(previewCommand(p));
    } catch (e) {
      if (!sameViewer()) return;
      if (!(e instanceof HttpError && e.status === 502)) setPreview(null);
      setError(setupError(e, location.hostname));
    }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={e => { e.preventDefault(); if (!busy) void read(); }}>
      <TextField label="Open pull request number" required pattern="[1-9][0-9]*" inputMode="numeric" readOnly={busy}
        value={pr} onChange={e => { setPr(e.target.value); setPreview(null); setCommand(""); setError(null); }} />
      <Button type="submit" busy={busy} disabled={busy}>Preview pull request</Button>
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <p className="lk-text">{repo} #{preview.number} changes {preview.files} files. Loki checks the pull request's tests and the merge result against {preview.branch}.</p>
        <p className="lk-long">Base <code>{preview.base}</code><br />Head <code>{preview.head}</code></p>
        <p className="lk-text">Run the command locally with Git, a running Docker engine and <code>gh</code> signed in to GitHub.com. Private repositories require Git 2.31 or later.</p>
        <p className="lk-text">Each test run times out after 15 minutes by default. Setup and multiple runs can take longer. The command may download container images and dependencies.</p>
        {blocked && <p role="alert">
          {preview.preflight?.missing_tools.length ? `Install or restore ${preview.preflight.missing_tools.join(", ")} on this machine.`
            : preview.preflight?.docker_daemon === "unsupported_context" ? "Select the default local Docker context with a Unix socket."
            : "Start Docker on this machine."} {retried ? "Preview the pull request again after setup." : "Your selection is saved. Retry after setup."}
        </p>}
        {!blocked || !retried ? <Button type="button" disabled={busy} onClick={() => void read(preview)}>
          {blocked ? "Retry local setup and recheck revisions" : "Recheck revisions for local verification"}
        </Button> : null}
        {command && <>
          {preview.handoff && <p className="lk-text">{manual ? "Run the pinned command directly." : "Run this once on the Hub computer within ten minutes."}</p>}
          <pre className="lk-code lk-long">{shown}</pre>
          <CopyButton text={shown} />
          <p className="lk-f2">Local setup passed. Read the command’s result for these revisions after it runs. This preview records no verification result.</p>
          {preview.handoff && <Button type="button" onClick={() => setManual(!manual)}>{manual ? "Use local Hub selection" : "Use manual command"}</Button>}
        </>}
      </>}
    </form>
  );
}

/** Loads the card on mount, on Refresh, and when the person comes back from GitHub after opening one of the card's links (refresh=1: past the answer the server
 *  keeps for a minute; each read asks GitHub twice, so never on a timer). The planted part is read on mount, on Refresh and after Start or Stop, never on a
 *  timer. An answer for another repository is dropped. */
export function VerifySetup({ repo }: { repo: string }) {
  return <SetupRead key={repo} repo={repo} />;
}

function SetupRead({ repo }: { repo: string }) {
  const route = useRoute();
  const [st, setSt] = useState<SetupState>({ data: null, err: null, loading: true });
  const [pick, setPick] = useState<boolean | null>(null); // the switch as the person set it; until then it is the kind of file the repository has
  const seq = useRef(0), busy = useRef(false), away = useRef(false), slug = ownerName(repo);
  const [planted, setPlanted] = useState<PlantedState>({ data: null, err: null, loading: true, busy: null, said: null });
  const plantedSeq = useRef(0), acting = useRef(false);
  const [owner, setOwner] = useState(false); // false until the Hub says who is looking
  useEffect(() => { let live = true; getMe().then((v) => { if (live) setOwner(v.kind === "owner"); }, () => undefined); return () => { live = false; }; }, []);
  const readPlanted = useCallback(async (): Promise<void> => {
    if (!slug) return;
    const my = ++plantedSeq.current;
    setPlanted((o) => ({ ...o, loading: true }));
    try {
      const data = await hubGet<Planted>(`/v1/verify-pr/planted?repo=${encodeURIComponent(slug)}`, { fresh: true });
      if (my === plantedSeq.current) setPlanted((o) => ({ ...o, data, err: null, loading: false }));
    } catch (e) {
      if (my === plantedSeq.current) setPlanted((o) => ({ ...o, data: null, err: notServed(e) ? null : setupError(e, location.hostname), loading: false }));
    }
  }, [slug]);
  const actPlanted = async (what: "start" | "stop"): Promise<void> => {
    if (!slug || acting.current) return;
    acting.current = true;
    setPlanted((o) => ({ ...o, busy: what, said: null, err: null }));
    let failed: ReactNode = null;
    try {
      const { said } = await sendJson<{ ok: boolean; said: string }>("POST", `/v1/verify-pr/planted${what === "stop" ? "/stop" : ""}`, { repo: slug });
      setPlanted((o) => ({ ...o, said }));
    } catch (e) {
      if (!notServed(e)) failed = setupError(e, location.hostname);
    }
    // Read again also after a failure: a request with no answer may still have been taken.
    await readPlanted();
    acting.current = false;
    setPlanted((o) => ({ ...o, busy: null, err: failed ?? o.err }));
  };
  useEffect(() => { void readPlanted(); return () => { plantedSeq.current++; }; }, [readPlanted]);
  const load = useCallback((again = false): void => {
    const my = ++seq.current;
    if (!slug) return;
    busy.current = true;
    setSt((o) => ({ ...o, loading: true }));
    hubGet<Setup>(`/v1/verify-pr/setup?repo=${encodeURIComponent(slug)}${again ? "&refresh=1" : ""}`)
      .then((data) => { if (my === seq.current) { busy.current = false; if (data.installed && data.installed.version === pinnedIn(data.file)) away.current = false; setSt({ data, err: null, loading: false }); } })
      .catch((e: unknown) => {
        if (my === seq.current) {
          busy.current = false;
          setSt({ data: null, err: setupError(e, location.hostname), loading: false,
            previewAfterWorkflowFailure: e instanceof HttpError && e.status === 502 });
        }
      });
  }, [slug]);
  useEffect(() => { setSt({ data: null, err: null, loading: true }); setPick(null); away.current = false; load(); return () => { seq.current++; }; }, [load]);
  // Only after one of the card's links was opened; the interval is the longest a timer takes, because a read asks GitHub and is never on a timer.
  useLive(() => { if (away.current && !busy.current) load(true); }, 2_147_483_647);
  const pr = slug && route.hub === "repo" && route.repo && ownerName(route.repo)?.toLowerCase() === slug.toLowerCase()
    ? route.query?.["pr"] : undefined;
  return <VerifySetupView selectedPr={pr && /^[1-9]\d{0,15}$/.test(pr) && Number.isSafeInteger(Number(pr)) ? pr : undefined} repo={repo} st={st} noAction={pick ?? st.data?.installed?.no_action ?? false} onNoAction={setPick} onRefresh={() => { load(true); setPlanted((o) => ({ ...o, said: null })); void readPlanted(); }} planted={<PlantedView st={planted} canAct={owner} onStart={() => void actPlanted("start")} onStop={() => void actPlanted("stop")} />} onOpen={() => { away.current = true; }} />;
}

/** Names a repository on GitHub and opens its page, where the check is set up. For a first visit, when the Hub knows no repository yet, or another one. */
export function PickRepo() {
  const [text, setText] = useState(""), [bad, setBad] = useState(false);
  const go = (e: FormEvent): void => { e.preventDefault(); const target = setupLocation(text); if (target) location.hash = target; else setBad(true); };
  return (
    <form onSubmit={go}>
      <TextField label="Repository on GitHub, as owner/name" help="You can also paste a GitHub.com pull request link or owner/name#123." kind="code" autoComplete="off" value={text} aria-invalid={bad} error={bad ? "Give it as owner/name, or paste its GitHub address." : undefined} onChange={(e) => { setText(e.target.value); setBad(false); }} />
      <div><Button type="submit" kind="main">Set it up</Button></div>
    </form>
  );
}
