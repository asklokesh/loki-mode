// The "Loki verify on pull requests" card of a repository's page: is the check on (GET /v1/verify-pr/setup), and if not, the file that turns it
// on and the three steps to a first result, with no terminal. New file beside Repo.tsx: the card has its own loading, error and copy state, and
// Get started points at it. VerifySetupView is pure in its props so a test draws each state from fixed data; VerifySetup loads. It writes
// nothing: the person adds the file on GitHub.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { HttpError, notServed } from "../api";
import { releaseLine } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, withQuery } from "../lib/router";
import { Icon } from "./Icon";

/** GET /v1/verify-pr/setup. installed.version is null when the file on GitHub names no loki-mode version. */
export interface Setup { repo: string; default_branch: string; installed: { version: string | null } | null; file: string; file_no_action: string; link: string; fit: string[] | null }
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
  // 502 is what gh said. Its own "run gh auth login" needs only the place; a slow GitHub or an empty repository is not a sign-in problem.
  if (e instanceof HttpError && e.status === 502 && /gh auth/.test(text)) return `${text} Do that on the machine that serves this page.`;
  if (e instanceof HttpError && e.status === 502 && /sign(ed|-)? ?in|GitHub could not/i.test(text)) return <>{text} Sign in with <span className="cmd">gh auth login</span> on the machine that serves this page.</>;
  return text;
}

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

export interface SetupViewProps { repo: string; st: SetupState; noAction: boolean; onNoAction: (on: boolean) => void; onRefresh: () => void }

/** The card, pure in its props. repo is what the page calls the repository; a name with no owner is said plainly and nothing is asked of GitHub. */
export function VerifySetupView({ repo, st, noAction, onNoAction, onRefresh }: SetupViewProps) {
  const d = st.data, on = d?.installed ?? null, slug = ownerName(repo);
  const file = d ? (noAction ? d.file_no_action : d.file) : "";
  const pinned = d ? /(?:loki-verify-pr\.yml@v|loki-mode@)([\w.-]+)/.exec(d.file)?.[1] ?? null : null;
  const runsOn = /^ {4}runs-on: (.+)$/m.exec(file)?.[1] ?? "the label in it";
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
    const go = <a key="open" className={copyFirst ? "btn qbtn" : "btn pri qbtn"} href={open} target="_blank" rel="noreferrer">{label}<Icon id="ext" /></a>;
    const cp = <button key="copy" type="button" className={copyFirst ? "btn pri qbtn" : "btn qbtn"} onClick={copy}>Copy the file</button>;
    return (
      <>
        <p className="plain"><label><input type="checkbox" checked={noAction} onChange={(e) => onNoAction(e.target.checked)} /> My organization allows only its own actions</label></p>
        {noAction ? <p className="plain">This longer file calls no action. It runs on runners labelled <span className="cmd">{runsOn}</span>, which need Docker and Node 20 or later. If yours have another label, change it everywhere in the file.</p> : null}
        <div className="btns">{copyFirst ? [cp, go] : [go, cp]}</div>
        <p className="msg" role="status">{said.file === file ? said.text : ""}</p>
        <pre className="cmd" tabIndex={0} role="region" aria-label={`The file ${WORKFLOW_PATH}`} style={{ maxHeight: 340 }}>{file}</pre>
      </>
    );
  };
  return (
    <section className="card" aria-labelledby="vs-h">
      <div className="ihead">
        <h3 id="vs-h">Loki verify on pull requests</h3>
        {slug ? <button type="button" className="btn ghost" onClick={onRefresh} disabled={st.loading}>{st.loading ? "Reading" : "Refresh"}</button> : null}
      </div>
      <p className="plain" role="status">
        {!slug ? "The check works on repositories on GitHub, and Loki does not know this one's owner and name there."
          : !d ? (st.err ?? "Reading GitHub")
          : !on ? "This repository does not run the check yet."
          : on.version ? `The check is on, pinned to loki-mode ${on.version}.` : "The check is on. Its file does not say which version of loki-mode it uses."}
        {newer ? " A newer file is available." : ""}
      </p>
      {!slug ? <p className="plain">Open <a href={href.hub("get-started")}>Get started</a> and give it as owner/name.</p> : null}
      {d && st.err ? <p className="plain">This is from the last time GitHub answered. {st.err}</p> : null}
      {d && !on ? (
        <>
          <p className="plain">It runs a pull request's tests on your GitHub runners and writes what it saw on the pull request. It calls no model. Like any workflow, it uses your Actions minutes.</p>
          <p className="plain"><a href={href.hub("connect")}>What it sends, and where</a></p>
          <ol className="steps">
            <li><div>
              <b>Add this file as <span className="mono">{WORKFLOW_PATH}</span> on {d.default_branch}.</b>
              {theFile(newPage, noAction ? "Open GitHub and paste it" : "Open GitHub with the file filled in", noAction)}
              <p className="plain">On GitHub, read it and commit it. Once it is on {d.default_branch}, new pull requests are checked.</p>
            </div></li>
            <li><div><b>Close and reopen a pull request that is already open to see a result now.</b></div></li>
            <li><div><b>Read the result here under <a href={checks}>Pull request checks</a>, or on the pull request.</b></div></li>
          </ol>
        </>
      ) : null}
      {d && on ? <div className="btns"><a className="btn" href={checks}>See its results on Pull request checks</a></div> : null}
      {d && on && newer ? (
        <details><summary>Update the file</summary>
          <p className="plain">Open the file on GitHub, replace all of it with this one, and commit. If you changed a setting in the old file, such as require-verified, make the same change here.</p>
          {theFile(editPage, "Open the file on GitHub", true)}
        </details>
      ) : null}
      {d ? (
        <details open={!on}><summary>What the check can run here</summary>
          {d.fit ? <Fit lines={d.fit} />
            : <p className="plain">Loki has no checkout of this repository on this machine, so it cannot read its files here. Run <span className="cmd">loki verify-pr init</span> inside a clone to see this.</p>}
        </details>
      ) : null}
    </section>
  );
}

/** Loads the card on mount and on Refresh (refresh=1: past the answer the server keeps for a minute; each read asks GitHub twice, so never on a timer). An answer for another repository is dropped. */
export function VerifySetup({ repo }: { repo: string }) {
  const [st, setSt] = useState<SetupState>({ data: null, err: null, loading: true });
  const [noAction, setNoAction] = useState(false);
  const seq = useRef(0), slug = ownerName(repo);
  const load = useCallback((again = false): void => {
    const my = ++seq.current;
    if (!slug) return;
    setSt((o) => ({ ...o, loading: true }));
    hubGet<Setup>(`/v1/verify-pr/setup?repo=${encodeURIComponent(slug)}${again ? "&refresh=1" : ""}`)
      .then((data) => { if (my === seq.current) setSt({ data, err: null, loading: false }); })
      .catch((e: unknown) => { if (my === seq.current) setSt((o) => ({ ...o, err: setupError(e, location.hostname), loading: false })); });
  }, [slug]);
  useEffect(() => { setSt({ data: null, err: null, loading: true }); setNoAction(false); load(); return () => { seq.current++; }; }, [load]);
  return <VerifySetupView repo={repo} st={st} noAction={noAction} onNoAction={setNoAction} onRefresh={() => load(true)} />;
}
