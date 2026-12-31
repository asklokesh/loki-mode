// Look after this app: one switch on the app's card. On, an alert sender's call about the app starts work that proposes a fix, and this shows each problem, how often it came, where
// it stands and the work and pull request for it. Off is the undo. New file: no existing component owns what happens after an app is live. Every word and number is the server's
// (GET /v1/ship/look-after); an alert's title is outside text, so it is cut, stripped of control characters and shown quoted.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { getLookAfter, setLookAfter, type JobShown, type LookAfterAnswer, type ProblemView } from "../lib/calls";
import { useAct } from "../lib/data";
import { ago, safeHttpsHref } from "../lib/model";
import { href, withQuery } from "../lib/router";
import { Button, CopyButton, Switch } from "./Controls";
import { usePhone } from "./Table";
import { StateWord, type Weight } from "./LabelWord";
import { Empty, ErrorNote, FactList, Loading, Note, NotAllowed, Time } from "./Status";

export const LOOK_AFTER_NOT_ALLOWED = "Your sign-in may not read this part of the Hub. Ask the person who runs it.";
export const LOOK_AFTER_EMPTY = "No problem has come in for this app yet. When one does, it is listed here.";
const MARK: Record<LookAfterAnswer["mark"], string> = { "stand-in": "Loki has taken alerts only from a test sender so far, not a real one.", real: "Loki has taken alerts from a real sender.", "not run": "Loki has not taken an alert from any sender yet." };
const STATE: Record<ProblemView["state"], [string, Weight]> = { watching: ["Watching", undefined], fix_proposed: ["Fix proposed", "look"], live: ["Fix deployed", "look"], stopped: ["Alert stopped", undefined], still_happening: ["Still happening", "look"], cannot_tell: ["Cannot tell", "look"] };
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const clean = (s: string): string => { const t = s.replace(CONTROL, " ").replace(/\s+/g, " ").trim(); return t.length > 200 ? `${t.slice(0, 200)}...` : t; };
const num = (n: number | null): string => (n === null ? "not read" : String(n));

function Problem({ p }: { p: ProblemView }) {
  const [word, weight] = STATE[p.state], pr = safeHttpsHref(p.work?.pr_url ?? null), deploy = p.deployment;
  const deployment = deploy ? withQuery("#live/history", { repo: deploy.repo, open: `app:${deploy.repo}|${deploy.id}`, at: deploy.environment }) : null;
  return (
    <div role="listitem" className="lk-sect">
      <div className="lk-line"><StateWord word={word} weight={weight} /><span className="lk-long">"{clean(p.title)}", came {p.times} time{p.times === 1 ? "" : "s"}.</span></div>
      <p className="lk-f2 lk-sm">{clean(p.say)}</p>
      {p.state === "stopped" && p.checked_at && deploy ? <p className="lk-f3 lk-sm">The monitor checked that the alert stopped <Time at={p.checked_at} />.</p>
        : p.live_at && p.state !== "still_happening" ? <p className="lk-f3 lk-sm">Recovery is unconfirmed.</p> : null}
      <div className="lk-line">
        {deployment ? <Button small href={deployment}>Inspect fix deployment</Button> : null}
        {p.work?.source_id && p.work.run_id ? <Button small href={href.run(p.work.source_id, p.work.run_id)}>Open the work</Button> : null}
        {pr ? <Button small className="lk-tap" icon="ext" href={pr} target="_blank" rel="noopener noreferrer">Open the pull request</Button> : null}
      </div>
      <details><summary className="lk-tap">Alert evidence</summary>
        <FactList items={[["Deployment", deploy ? `${deploy.id} in ${deploy.environment} for ${deploy.target}` : "No exact deployment recorded"], ["Build", deploy?.commit ?? null], ["Errors before the fix", num(p.before)], ["Errors after", num(p.after)], ["Checked", p.checked_at ? ago(p.checked_at) : "not checked yet"], ["Fix live since", p.live_at ? ago(p.live_at) : "not live"], ["First came", ago(p.first_at)], ["Last came", ago(p.last_at)]]} />
      </details>
    </div>
  );
}

const allowed = (l: JobShown["leave"]): string => [l.actions.length ? l.actions.join(", ") : "nothing", ...(l.until ? [`until ${l.until}`] : []), ...(l.limit !== undefined ? [`${l.limit} times at most`] : []), ...(l.limit_usd !== undefined ? [`up to $${l.limit_usd}`] : [])].join(", ");
/** A job file that is not the one Loki writes: its words are read before the yes, and the button says yes to that version alone. */
function Shown({ s, can, busy, onYes }: { s: JobShown; can: boolean; busy: boolean; onYes: (sha256: string) => void }) {
  return (
    <div className="lk-sect">
      <FactList items={[["File", <span className="lk-mono">{s.file}</span>], ["What it does", s.what.replace(CONTROL, " ")], ["Where", s.where === "." ? "this repository" : s.where], ["Who may send alerts", <span className="lk-mono">{s.senders.join(", ") || "nobody"}</span>], ["May do by itself", allowed(s.leave)], ["Belongs to", `${s.owner}, then ${s.stand_in}`]]} />
      {can ? <div className="lk-line"><Button disabled={busy} onClick={() => onYes(s.sha256)}>Yes, turn on this version</Button></div> : null}
    </div>
  );
}

export interface LookAfterViewProps { a: LookAfterAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onSwitch: (on: boolean, sha256?: string) => void; busy?: boolean; said?: { t: string; bad: boolean } | null }
/** An address or a path: it wraps anywhere, and on a phone it has its copy button. */
function Long({ text }: { text: string }) {
  const phone = usePhone();
  return <span className="lk-mono lk-long">{text}{phone ? <> <CopyButton text={text} small what={text} /></> : null}</span>;
}

/** The block, pure in its props. */
export function LookAfterView({ a, error, onRetry, onSwitch, busy = false, said = null }: LookAfterViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <NotAllowed>{LOOK_AFTER_NOT_ALLOWED}</NotAllowed>;
  if (error) return <ErrorNote title="Could not refresh the monitor" what={error.message} action={<Button onClick={onRetry}>Try again</Button>} />;
  if (!a) return <Loading what="Reading what is watched" rows={2} />;
  return (
    <div role="group" aria-label="Look after this app" className="lk-sect">
      <p className="lk-line"><Switch label="Look after this app" checked={a.on} disabled={!a.can.switch || busy || (!a.on && !!a.shown)} onChange={(on) => onSwitch(on)} /><span>Look after this app</span></p>
      <p className="lk-f2">{clean(a.say)}</p>
      {a.on ? <p className="lk-f2 lk-sm">Monitor owner: {a.monitor_owner ? clean(a.monitor_owner) : "unknown"}.</p> : null}
      {a.problems.length ? <p className="lk-f2 lk-sm">The Hub has no investigation assignees recorded for these alerts.</p> : null}
      {a.shown ? <Shown s={a.shown} can={a.can.switch} busy={busy} onYes={(sha) => onSwitch(true, sha)} /> : null}
      {!a.can.switch ? <NotAllowed>Only a person who may change this app can turn this on or off.</NotAllowed> : null}
      <p className="lk-f3 lk-sm">{MARK[a.mark]}</p>
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {a.problems.length > 0 ? <div role="list">{a.problems.map((p) => <Problem key={p.id} p={p} />)}</div> : a.on ? <Empty small icon="check" title={LOOK_AFTER_EMPTY} /> : null}
      {a.address || a.sender_at ? <details><summary>Details</summary><FactList items={[["Alerts go to", a.address ? <Long text={a.address} /> : null], ["The secret it presents is in", a.sender_at ? <Long text={a.sender_at} /> : null], ["How to send it", a.sender_at ? "As a bearer token: the header Authorization: Bearer, then the secret." : null], ["Job", a.job ? <span className="lk-mono">{a.job}</span> : null]]} /></details> : null}
    </div>
  );
}

/** Reads the answer, and again after the switch. */
export function LookAfter(props: { target: string; repo: string | null }) {
  return <LookAfterRead key={JSON.stringify([props.repo, props.target])} {...props} />;
}

function LookAfterRead({ target, repo }: { target: string; repo: string | null }) {
  const [a, setA] = useState<LookAfterAnswer | null>(null), [error, setError] = useState<LookAfterViewProps["error"]>(null);
  const currentRead = useRef(0);
  const load = useCallback((): void => {
    const read = ++currentRead.current;
    getLookAfter(target, repo).then((x) => {
      if (read === currentRead.current) { setA(x); setError(null); }
    }, (e: unknown) => {
      if (read === currentRead.current) setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
    });
  }, [target, repo]);
  useEffect(() => {
    setA(null); setError(null); load();
    return () => { currentRead.current++; };
  }, [load]);
  const { busy, said, act } = useAct();
  return <LookAfterView a={a} error={error} onRetry={load} busy={busy} said={said} onSwitch={(on, sha256) => void act(async () => { const read = ++currentRead.current; const x = await setLookAfter(target, repo, on, sha256 ?? null).catch((e: unknown) => { load(); throw e; }); if (read === currentRead.current) { setA(x); setError(null); } return on ? "Looking after this app." : "Stopped looking after this app."; })} />;
}
