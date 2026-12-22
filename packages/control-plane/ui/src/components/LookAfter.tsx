// Look after this app: one switch on the app's card. On, an alert sender's call about the app starts work that proposes a fix, and this shows each problem, how often it came, where
// it stands and the work and pull request for it. Off is the undo. New file: no existing component owns what happens after an app is live. Every word and number is the server's
// (GET /v1/ship/look-after); an alert's title is outside text, so it is cut, stripped of control characters and shown quoted.
import { useCallback, useEffect, useState } from "react";
import { HttpError } from "../api";
import { getLookAfter, setLookAfter, type JobShown, type LookAfterAnswer, type ProblemView } from "../lib/calls";
import { useAct } from "../lib/data";
import { ago, safeHttpsHref } from "../lib/model";
import { labelClass } from "../lib/pages";
import { href } from "../lib/router";
import { EmptyState, Loading, Said } from "./Shell";

export const LOOK_AFTER_NOT_ALLOWED = "Your sign-in may not read this part of the Hub. Ask the person who runs it.";
export const LOOK_AFTER_EMPTY = "No problem has come in for this app yet. When one does, it is listed here.";
const MARK: Record<LookAfterAnswer["mark"], string> = { "stand-in": "Loki has taken alerts only from a test sender so far, not a real one.", real: "Loki has taken alerts from a real sender.", "not run": "Loki has not taken an alert from any sender yet." };
const CHIP: Record<ProblemView["state"], [string, string]> = { watching: ["WATCHING", ""], fix_proposed: ["FIX PROPOSED", "NOT_PROVEN"], live: ["FIX LIVE", "NOT_PROVEN"], stopped: ["STOPPED", "VERIFIED"], still_happening: ["STILL HAPPENING", "FAILED"], cannot_tell: ["CANNOT TELL", "NOT_PROVEN"] };
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const clean = (s: string): string => { const t = s.replace(CONTROL, " ").replace(/\s+/g, " ").trim(); return t.length > 200 ? `${t.slice(0, 200)}...` : t; };
const num = (n: number | null): string => (n === null ? "not read" : String(n));

function Problem({ p }: { p: ProblemView }) {
  const [word, label] = CHIP[p.state], pr = safeHttpsHref(p.work?.pr_url ?? null);
  return (
    <li className="ln">
      <span className={labelClass(label)}>{word}</span>
      <span className="clip">"{clean(p.title)}", came {p.times} time{p.times === 1 ? "" : "s"}. {clean(p.say)}{" "}
        {p.work?.source_id && p.work.run_id ? <a className="lnk" href={href.run(p.work.source_id, p.work.run_id)}>Open the work</a> : null}{p.work?.source_id && p.work.run_id && pr ? ", " : null}
        {pr ? <a className="lnk" href={pr} target="_blank" rel="noopener noreferrer">Open the pull request</a> : null}</span>
      <details style={{ gridColumn: "2 / -1" }}><summary>Details</summary>
        <dl className="kv" style={{ marginTop: 8 }}><dt>Errors before the fix</dt><dd>{num(p.before)}</dd><dt>Errors after</dt><dd>{num(p.after)}</dd><dt>Checked</dt><dd>{p.checked_at ? ago(p.checked_at) : "not checked yet"}</dd><dt>Fix live since</dt><dd>{p.live_at ? ago(p.live_at) : "not live"}</dd><dt>First came</dt><dd>{ago(p.first_at)}</dd><dt>Last came</dt><dd>{ago(p.last_at)}</dd></dl>
      </details>
    </li>
  );
}

const allowed = (l: JobShown["leave"]): string => [l.actions.length ? l.actions.join(", ") : "nothing", ...(l.until ? [`until ${l.until}`] : []), ...(l.limit !== undefined ? [`${l.limit} times at most`] : []), ...(l.limit_usd !== undefined ? [`up to $${l.limit_usd}`] : [])].join(", ");
/** A job file that is not the one Loki writes: its words are read before the yes, and the button says yes to that version alone. */
function Shown({ s, can, busy, onYes }: { s: JobShown; can: boolean; busy: boolean; onYes: (sha256: string) => void }) {
  return (
    <div className="blk">
      <dl className="kv"><dt>File</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{s.file}</dd><dt>What it does</dt><dd style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{s.what.replace(CONTROL, " ")}</dd><dt>Where</dt><dd>{s.where === "." ? "this repository" : s.where}</dd><dt>Who may send alerts</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{s.senders.join(", ") || "nobody"}</dd><dt>May do by itself</dt><dd>{allowed(s.leave)}</dd><dt>Belongs to</dt><dd>{s.owner}, then {s.stand_in}</dd></dl>
      {can ? <div className="btns"><button type="button" className="btn" disabled={busy} onClick={() => onYes(s.sha256)}>Yes, turn on this version</button></div> : null}
    </div>
  );
}

export interface LookAfterViewProps { a: LookAfterAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onSwitch: (on: boolean, sha256?: string) => void; busy?: boolean; said?: { t: string; bad: boolean } | null }
/** The block, pure in its props. */
export function LookAfterView({ a, error, onRetry, onSwitch, busy = false, said = null }: LookAfterViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <EmptyState say={LOOK_AFTER_NOT_ALLOWED} />;
  if (!a) return error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading what is watched" rows={2} />;
  return (
    <div className="blk" role="group" aria-label="Look after this app">
      <label className="plain" style={{ display: "flex", gap: 10, alignItems: "center", cursor: a.can.switch ? "pointer" : "default", flexWrap: "wrap" }}>
        <input type="checkbox" checked={a.on} disabled={!a.can.switch || busy || (!a.on && !!a.shown)} onChange={(e) => onSwitch(e.target.checked)} style={{ width: 16, height: 16 }} />Look after this app
      </label>
      <p className="plain">{clean(a.say)}</p>
      {a.shown ? <Shown s={a.shown} can={a.can.switch} busy={busy} onYes={(sha) => onSwitch(true, sha)} /> : null}
      {!a.can.switch ? <p className="note">Only a person who may change this app can turn this on or off.</p> : null}
      <p className="note">{MARK[a.mark]}</p>
      <Said said={said} />
      {a.problems.length > 0 ? <ul className="lines" style={{ listStyle: "none", padding: 0 }}>{a.problems.map((p) => <Problem key={p.id} p={p} />)}</ul> : a.on ? <EmptyState say={LOOK_AFTER_EMPTY} /> : null}
      {a.address || a.sender_at ? <details><summary>Details</summary><dl className="kv">{a.address ? <><dt>Alerts go to</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{a.address}</dd></> : null}{a.sender_at ? <><dt>The secret it presents is in</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{a.sender_at}</dd><dt>How to send it</dt><dd>As a bearer token: the header Authorization: Bearer, then the secret.</dd></> : null}{a.job ? <><dt>Job</dt><dd className="mono" style={{ overflowWrap: "anywhere" }}>{a.job}</dd></> : null}</dl></details> : null}
    </div>
  );
}

/** Reads the answer, and again after the switch. */
export function LookAfter({ target, repo }: { target: string; repo: string | null }) {
  const [a, setA] = useState<LookAfterAnswer | null>(null), [error, setError] = useState<LookAfterViewProps["error"]>(null);
  const load = useCallback((): void => { getLookAfter(target, repo).then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, [target, repo]);
  useEffect(() => { load(); }, [load]);
  const { busy, said, act } = useAct();
  return <LookAfterView a={a} error={error} onRetry={load} busy={busy} said={said} onSwitch={(on, sha256) => void act(async () => { const x = await setLookAfter(target, repo, on, sha256 ?? null).catch((e: unknown) => { load(); throw e; }); setA(x); return on ? "Looking after this app." : "Stopped looking after this app."; })} />;
}
