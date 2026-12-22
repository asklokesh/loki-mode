// The "Loki verify on pull requests" card of a repository's page: is its file there (GET /v1/verify-pr/setup), and if not, the file that turns it
// on and the three steps to a first result, with no terminal. New file beside Repo.tsx: the card has its own loading, error and copy state, and
// Get started points at it. VerifySetupView is pure in its props so a test draws each state from fixed data; VerifySetup loads. It writes
// nothing: the person adds the file on GitHub.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { HttpError, notServed } from "../api";
import { releaseLine } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, withQuery } from "../lib/router";
import { Icon } from "./Icon";

/** The workflow file on the default branch. version is null when it names no loki-mode version. no_action: it is the longer file. runs_on and require_verified
 *  are its own settings, which the server has then already written into file and file_no_action. All three are absent from a server that does not read them. */
export interface Installed { version: string | null; no_action?: boolean; runs_on?: string | null; require_verified?: boolean }
/** GET /v1/verify-pr/setup. */
export interface Setup { repo: string; default_branch: string; installed: Installed | null; file: string; file_no_action: string; link: string; fit: string[] | null }
export interface SetupState { data: Setup | null; err: ReactNode; loading: boolean }

export const WORKFLOW_PATH = ".github/workflows/loki-verify.yml";
export const NOT_HERE = "This page reads GitHub with the login of the machine that serves the Hub, so it works only when you open the Hub on that machine.";

/** "owner/name" from what a person types or pastes (a name, or a github.com address), or null. */
export function ownerName(text: string): string | null {
  const t = text.trim().replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/[?#].*$/, "").split("/").slice(0, 2).join("/").replace(/\.git$/i, "");
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(t) ? t : null;
}

/** Why the card cannot say, in words with a next step. 403 without a code, or a page opened from another machine that gets a 404, means the Hub
 *  was not opened on the machine that serves it (the route exists only for that machine). */
export function setupError(e: unknown, host: string): ReactNode {
  const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
  if ((e instanceof HttpError && e.status === 403 && !e.code) || (notServed(e) && !here)) return NOT_HERE;
  if (notServed(e)) return <>This control service does not set up the check yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</>;
  const text = (e as Error).message || "GitHub could not be read.";
  if (!(e instanceof HttpError && e.status === 502)) return text;
  // 502 is what gh said. Signing in again is the advice only when the sign-in is the problem: not for a missing permission, a network that is down or a slow GitHub.
  if (/gh auth/.test(text)) return `${text} Do that on the machine that serves this page.`;
  if (/not signed in|sign-in has expired/i.test(text)) return <>{text} Sign in with <span className="cmd">gh auth login</span> on the machine that serves this page.</>;
  if (/may not read this/.test(text)) return `${text} Ask an admin of the organization to allow it.`;
  return /^GitHub could not/.test(text) ? `${text.replace(/[.\s]+$/, "")}. Try Refresh in a moment.` : text;
}

const pinnedIn = (file: string): string | null => /(?:loki-verify-pr\.yml@v|loki-mode@)([\w.-]+)/.exec(file)?.[1] ?? null;

/** What `loki verify-pr init` prints about the repository, its words unchanged: "name   value" lines as a list, anything else as a sentence. */
function Fit({ lines }: { lines: readonly string[] }) {
  const rows = lines.slice(1).map((l) => /^\s*(\S.*?) {2,}(\S.*)$/.exec(l));
  return (
    <>
      <p className="plain">{lines[0]}</p>
      {lines.slice(1).map((l, i) => (rows[i] ? null : <p key={i} className="plain">{l.trim()}</p>))}
      {rows.some(Boolean) ? <ul className="plainlist">{rows.map((r, i) => (r ? <li key={i}><b>{r[1]}</b>: {r[2]}</li> : null))}</ul> : null}
    </>
  );
}

export interface SetupViewProps { repo: string; st: SetupState; noAction: boolean; onNoAction: (on: boolean) => void; onRefresh: () => void; onOpen?: () => void }

/** The card, pure in its props. repo is what the page calls the repository; a name with no owner is said plainly and nothing is asked of GitHub.
 *  onOpen: the person went to GitHub with one of the card's links. */
export function VerifySetupView({ repo, st, noAction, onNoAction, onRefresh, onOpen }: SetupViewProps) {
  const d = st.data, on = d?.installed ?? null, slug = ownerName(repo);
  const file = d ? (noAction ? d.file_no_action : d.file) : "";
  const pinned = d ? pinnedIn(d.file) : null;
  const runsOn = /^ {4}runs-on: (.+)$/m.exec(file)?.[1] ?? "the label in it";
  // init's line for a repository with no test the check can run: said first, because then every result is "No proof".
  const none = d?.fit?.slice(1).find((l) => /^\s*No \S.* test was found/.test(l)), fit = d?.fit?.filter((l) => l !== none) ?? null;
  const keeps = on ? [...(on.require_verified ? ["require-verified"] : []), ...(noAction && on.runs_on ? [`the runner label ${on.runs_on}`] : [])] : [];
  const newer = !!on?.version && !!pinned && releaseLine({ version: on.version, latest_version: pinned }) !== null;
  const [said, setSaid] = useState({ file: "", text: "" }); // what Copy did, for the file it copied: the other file never shows "Copied"
  const copy = (): void => {
    const done = (ok: boolean): void => setSaid({ file, text: ok ? "Copied" : "Your browser did not allow copying. Select the text and copy it." });
    try { void navigator.clipboard.writeText(file).then(() => done(true), () => done(false)); } catch { done(false); }
  };
  const checks = withQuery(href.hub("checks"), { repo: d?.repo ?? slug });
  // GitHub's own pages. The longer file does not fit in a link, so that one opens the empty new-file page with only the path filled in.
  const newPage = d ? (noAction ? d.link.split("&value=")[0]! : d.link) : "";
  const editPage = d ? `${d.link.split("/new/")[0]}/edit/${d.default_branch.split("/").map(encodeURIComponent).join("/")}/${WORKFLOW_PATH}` : "";
  const theFile = (open: string, label: string, copyFirst: boolean): ReactNode => {
    const go = <a key="open" className={copyFirst ? "btn qbtn" : "btn pri qbtn"} href={open} target="_blank" rel="noreferrer" onClick={onOpen} onAuxClick={onOpen}>{label}<Icon id="ext" /></a>;
    const cp = <button key="copy" type="button" className={copyFirst ? "btn pri qbtn" : "btn qbtn"} onClick={copy}>Copy the file</button>;
    return (
      <>
        <p className="plain"><label><input type="checkbox" checked={noAction} onChange={(e) => onNoAction(e.target.checked)} /> My organization allows only its own actions</label></p>
        <p className="plain">Not sure? On GitHub, open your organization's Settings, then Actions, then General. Tick this unless all actions are allowed there.</p>
        {noAction ? <p className="plain">This longer file uses no one else's actions. {runsOn === "ubuntu-latest"
          ? <>It runs on GitHub's own machines. If you use your own runners, replace <span className="cmd">ubuntu-latest</span> with their label everywhere in the file. They need Docker and Node 20 or later.</>
          : <>It runs on your own runners with the label <span className="cmd">{runsOn}</span>, which need Docker and Node 20 or later. To use GitHub's own machines, replace that label with <span className="cmd">ubuntu-latest</span> everywhere in the file.</>}</p> : null}
        <div className="btns">{copyFirst ? [cp, go] : [go, cp]}</div>
        <p className="msg" role="status">{said.file === file ? said.text : ""}</p>
        <pre className="cmd" tabIndex={0} role="region" aria-label={`The file ${WORKFLOW_PATH}`} style={{ maxHeight: 340 }}>{file}</pre>
      </>
    );
  };
  return (
    <section className="card clip" aria-labelledby="vs-h">
      <div className="ihead">
        <h2 id="vs-h">Loki verify on pull requests</h2>
        {slug ? <button type="button" className="btn ghost" onClick={() => { if (!st.loading) onRefresh(); }} aria-disabled={st.loading} aria-busy={st.loading}>{st.loading ? "Reading" : "Refresh"}</button> : null}
      </div>
      <p className="plain" role="status">
        {!slug ? "The check works on repositories on GitHub, and Loki does not know this one's owner and name there."
          : !d ? (st.err ?? "Reading GitHub")
          : !on ? "This repository does not run the check yet."
          : on.version ? `The file is on ${d.default_branch}. It uses loki-mode ${on.version}.` : `The file is on ${d.default_branch}. It does not say which version of loki-mode it uses.`}
        {newer ? " A newer file is available." : ""}
      </p>
      {!slug ? <PickRepo /> : null}
      {d && st.err ? <p className="plain">This is from the last time GitHub answered. {st.err}</p> : null}
      {none ? <p className="note warn">{none.trim()}</p> : null}
      {d && !on ? (
        <>
          <p className="plain">It runs a pull request's tests on GitHub Actions and writes what it saw on the pull request. It can run vitest, jest, pytest and bun tests. With other tests it says "No proof".</p>
          <p className="plain">It uses no AI model. It uses your Actions minutes, which GitHub may charge for on private repositories.</p>
          <p className="plain"><a href={href.view("setup")}>What it sends, and where, in Settings</a></p>
          <ol className="steps">
            <li><div>
              <b>Add this file as <span className="mono">{WORKFLOW_PATH}</span> on {d.default_branch}.</b>
              {theFile(newPage, noAction ? "Open GitHub and paste it" : "Open GitHub with the file filled in", noAction)}
              <p className="plain">On GitHub, read it and commit it. If GitHub opens a pull request for it, merge that first. When you come back here, this card looks again.</p>
            </div></li>
            <li><div><b>When the file is on {d.default_branch}, close and reopen an open pull request that has no merge conflict to see a result now.</b><div className="plain">New pull requests are checked by themselves.</div></div></li>
            <li><div><b>Read the result here under <a href={checks}>Pull request checks</a>, or on the pull request.</b></div></li>
          </ol>
        </>
      ) : null}
      {d && on ? (
        <>
          <p className="plain">New pull requests should get a check named Loki verify. If one gets none, open the repository's Actions tab on GitHub. If it says the workflow is not allowed, open {newer ? "Update the file" : "Replace the file"} below and tick the box. If there is no Actions tab, Actions is turned off for this repository.</p>
          <div className="btns"><a className="btn" href={checks}>See its results on Pull request checks</a></div>
        </>
      ) : null}
      {d && on ? (
        <details><summary>{newer ? "Update the file" : "Replace the file"}</summary>
          <p className="plain">Open the file on GitHub, replace all of it with this one, and commit.{keeps.length ? ` This one keeps ${keeps.join(" and ")} from your file.` : ""} {on.no_action === undefined
            ? "Look at the old file first. If loki-verify-pr.yml is not in it, tick the box below. If it has its own runner label (runs-on) or require-verified, make the same change here."
            : "If you changed anything else in the old file, make the same change here."}</p>
          {theFile(editPage, "Open the file on GitHub", true)}
        </details>
      ) : null}
      {d && fit?.length !== 1 ? (
        <details open={!on}><summary>What the check can run here</summary>
          {fit ? <Fit lines={fit} />
            : <p className="plain">Loki has no copy of this repository on this machine, so it cannot read its files here. To see this, run <span className="cmd">loki verify-pr init</span> inside a copy of the repository. It also writes the file there if it is missing.</p>}
        </details>
      ) : null}
    </section>
  );
}

/** Loads the card on mount, on Refresh, and when the person comes back from GitHub after opening one of the card's links (refresh=1: past the answer the server
 *  keeps for a minute; each read asks GitHub twice, so never on a timer). An answer for another repository is dropped. */
export function VerifySetup({ repo }: { repo: string }) {
  const [st, setSt] = useState<SetupState>({ data: null, err: null, loading: true });
  const [pick, setPick] = useState<boolean | null>(null); // the switch as the person set it; until then it is the kind of file the repository has
  const seq = useRef(0), busy = useRef(false), away = useRef(false), slug = ownerName(repo);
  const load = useCallback((again = false): void => {
    const my = ++seq.current;
    if (!slug) return;
    busy.current = true;
    setSt((o) => ({ ...o, loading: true }));
    hubGet<Setup>(`/v1/verify-pr/setup?repo=${encodeURIComponent(slug)}${again ? "&refresh=1" : ""}`)
      .then((data) => { if (my === seq.current) { busy.current = false; if (data.installed && data.installed.version === pinnedIn(data.file)) away.current = false; setSt({ data, err: null, loading: false }); } })
      .catch((e: unknown) => { if (my === seq.current) { busy.current = false; setSt((o) => ({ ...o, err: setupError(e, location.hostname), loading: false })); } });
  }, [slug]);
  useEffect(() => { setSt({ data: null, err: null, loading: true }); setPick(null); away.current = false; load(); return () => { seq.current++; }; }, [load]);
  useEffect(() => {
    const back = (): void => { if (away.current && !busy.current && document.visibilityState === "visible") load(true); };
    window.addEventListener("focus", back); document.addEventListener("visibilitychange", back);
    return () => { window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, [load]);
  return <VerifySetupView repo={repo} st={st} noAction={pick ?? st.data?.installed?.no_action ?? false} onNoAction={setPick} onRefresh={() => load(true)} onOpen={() => { away.current = true; }} />;
}

/** Names a repository on GitHub and opens its page, where the check is set up. For a first visit, when the Hub knows no repository yet, or another one. */
export function PickRepo() {
  const [text, setText] = useState(""), [bad, setBad] = useState(false);
  const go = (e: FormEvent): void => { e.preventDefault(); const slug = ownerName(text); if (slug) location.hash = href.repo(slug, "checks"); else setBad(true); };
  return (
    <form onSubmit={go}>
      <label className="f">Repository on GitHub, as owner/name
        <input className="inp" autoCapitalize="none" autoComplete="off" spellCheck={false} value={text} aria-invalid={bad} aria-describedby="gs-repo-msg" onChange={(e) => { setText(e.target.value); setBad(false); }} />
      </label>
      <p id="gs-repo-msg" className="msg" role="status">{bad ? "Give it as owner/name, or paste its GitHub address." : ""}</p>
      <div className="btns"><button className="btn pri">Set it up</button></div>
    </form>
  );
}
