// The safety of one run on its page: one plain sentence first (which sessions reached which hosts, what was refused), the detail on expand, and the run's trust state.
// New file: no component owns what a run reached or whether its facts may be trusted. Reads GET /v1/runs/:source/:run/safety; marking a run not trusted is a person's act.
// A refused host is allowed here, or on the card of a paused run (PausedPlaces.tsx), by one press of a person: POST /v1/grants, then the run goes on or starts again.
import { useEffect, useRef, useState } from "react";
import { distrustRun, get, getRunSafety, probeWhoami, sendJson, type Grant, type RunSafety, type WhoAmI } from "../api";
import { useAct } from "../lib/data";
import { ago, safeHttpsHref } from "../lib/model";
import { Button, CopyButton, Field, Fold, Select, TextArea, TextField } from "./Controls";
import { ErrorNote, Loading, Note } from "./Status";

const s = (n: number): string => (n === 1 ? "" : "s");
const COUNT_WORDS: [keyof NonNullable<RunSafety["watch"][number]["counts"]>, string][] = [["refused_hosts", "refused host"], ["refused_requests", "refused request"], ["denied_commands", "denied command"], ["credential_reads", "credential read"], ["far_edits", "edit far from the task"]];

/** The first line, in plain words. A process-tier run kept no network record: it says so and never shows an empty table. */
export function safetySentence(x: RunSafety): string {
  const n = x.agents.length, sessions = `${n} session${s(n)}`;
  if (x.network.source === "none") return `${n === 0 ? "No session was recorded" : sessions}; this run's network was not recorded, so what it reached is not known.`;
  const hosts = x.network.reached_total ?? x.network.reached.length, refused = x.network.refused_total ?? x.network.refused.length;
  const refusedTimes = x.network.refused_requests ?? x.network.refused.reduce((a, r) => a + r.count, 0);
  const reached = `${sessions} reached ${hosts} host${s(hosts)}`;
  if (refused === 0) return `${reached}; nothing was refused.`;
  return `${reached}; ${refused === 1 ? "1 host was" : `${refused} hosts were`} refused ${refusedTimes} time${s(refusedTimes)}.`;
}

/** Said when the Hub sent only the busiest of the hosts. */
export function Cut({ shown, total }: { shown: number; total: number | undefined }) {
  return total !== undefined && total > shown ? <p className="lk-f3 lk-sm">Showing {shown} of {total} hosts, those with the most requests.</p> : null;
}

function Hosts({ title, rows, total, bytes }: { title: string; rows: { host: string; count: number; bytes?: number }[]; total?: number; bytes?: boolean }) {
  return (
    <div className="lk-sect">
      <h2 className="lk-h2">{title}</h2>
      <Cut shown={rows.length} total={total} />
      {rows.length === 0 ? <p className="lk-f3 lk-sm">None.</p> : (
        <ul className="lk-text">{rows.map((r) => <li key={r.host}><span className="lk-mono">{r.host}</span>: {r.count} request{s(r.count)}{bytes ? `, ${r.bytes ?? 0} bytes` : ""}</li>)}</ul>
      )}
    </div>
  );
}

export type Then = "go_on" | "again" | null;
type Send = (method: "POST", path: string, body: unknown) => Promise<unknown>;

const day = (iso: string): string => iso.slice(0, 10);
const liveGrant = (g: Grant, now = Date.now()): boolean => !g.taken_back_at && Date.parse(g.until) > now;
const ENDS = [{ value: "1", label: "Tomorrow" }, { value: "7", label: "In 7 days" }, { value: "30", label: "In 30 days" }, { value: "90", label: "In 90 days" }];

/** One press: the allowance first, then what the button named. A refused second call leaves the allowance, and both are said. */
export async function pressAllow(send: Send, p: { source: string; run: string; repo: string; host: string; then: Then; until: string; why: string }): Promise<string> {
  const given = (await send("POST", "/v1/grants", { actions: ["host.reach"], repos: [p.repo], targets: [p.host], until: p.until, why: p.why })) as { grant?: Grant; /** it was allowed before: the row that stands, with its own end */ note?: string };
  const said = given.note ?? `Allowed until ${day(given.grant?.until ?? p.until)}.`;
  if (!p.then) return said;
  let went: { state?: string } | null;
  try {
    went = (await send("POST", `/v1/runs/${encodeURIComponent(p.source)}/${encodeURIComponent(p.run)}/${p.then === "go_on" ? "resume" : "retry"}`, {})) as { state?: string } | null;
  } catch (e) {
    return `${said} It was not started: ${(e as Error).message}`;
  }
  return p.then === "go_on" ? `${said} The run goes on; its next stage can reach ${p.host}.` : went?.state === "queued" ? `${said} It is in the queue again and waits for a runner.` : `${said} Started again.`;
}

/** The repository's host rows, read again when `tick` changes. rows is null until the first answer. The safety part offers no button until then; the paused places list does, and the server still checks. */
export function useHostGrants(repo: string | null | undefined, tick: unknown): { rows: Grant[] | null; error: string | null } {
  const [read, setRead] = useState<{ repo: string; rows: Grant[] | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!repo) return;
    let live = true;
    get<{ grants: Grant[] }>(`/v1/grants?host_repo=${encodeURIComponent(repo)}`).then((r) => { if (live) setRead({ repo, rows: r.grants ?? [], error: null }); }).catch((e: Error) => { if (live) setRead({ repo, rows: null, error: e.message }); });
    return () => { live = false; };
  }, [repo, tick]);
  return read && read.repo === repo ? read : { rows: null, error: null };
}

/** What stands beside a host. The sentence of a press holds until the rows are read again; after that the row decides. */
export function hostShows(pressed: boolean, readAgain: boolean, live: boolean): { sentence: boolean; row: boolean; button: boolean } {
  if (pressed && !readAgain) return { sentence: true, row: false, button: false };
  // under a live row the sentence stays: it alone says whether the run was started
  if (live) return { sentence: pressed, row: true, button: false };
  return { sentence: false, row: false, button: true };
}

/** Whether the rows were read since the press. A read that failed (null) is none: the button would come back, and a second press starts the run a second time. */
export const readSince = (held: Grant[] | null, read: Grant[] | null): boolean => held !== null && read !== null && held !== read;

/** An empty list has one identity, so that a new render is not taken for a new read. */
const NONE: Grant[] = [];

/** Beside one refused host: who allowed it, or the button, or what the press did. */
function AllowHost({ source, run, repo, host, then, grant, read, onDone }: { source: string; run: string; repo: string; host: string; then: Then; grant: Grant | undefined; read: Grant[] | null; onDone: () => void }) {
  const [open, setOpen] = useState(false), [days, setDays] = useState<string | null>(null), [why, setWhy] = useState("");
  const { busy, said, act } = useAct(onDone);
  const now = useRef(read);
  now.current = read;
  const [held, setHeld] = useState<Grant[] | null>(null);
  const shows = hostShows(said !== null && !said.bad, readSince(held, read), grant !== undefined);
  const sentence = shows.sentence && said ? <Note tone="ok">{said.t}</Note> : null;
  if (shows.row && grant) return <>{sentence}<p className="lk-f3 lk-sm">allowed until {day(grant.until)} by {grant.given_by}</p></>;
  if (!shows.button) return sentence;
  if (!open) return <div className="lk-line"><Button small aria-label={`Allow ${host}`} onClick={() => setOpen(true)}>Allow</Button></div>;
  const go = (): void => {
    setHeld(null);
    void act(() => pressAllow(sendJson, { source, run, repo, host, then, until: new Date(Date.now() + Number(days) * 86_400_000 - 60_000).toISOString(), why: why.trim() })).then((ok) => {
      if (!ok) return;
      setHeld(now.current ?? NONE);
      setOpen(false);
    });
  };
  return (
    <div className="lk-sect">
      <p className="lk-text">Every run of <span className="lk-long">{repo}</span> will be able to send to and fetch from <span className="lk-mono lk-long">{host}</span> until the day you choose. Loki still refuses every other place.</p>
      <Field label="Until">{(p) => <Select id={p.id} label="Until" value={days} options={ENDS} onChange={setDays} />}</Field>
      <TextField label="Why" required value={why} onChange={(e) => setWhy(e.target.value)} maxLength={500} />
      <div className="lk-line">
        <Button busy={busy} disabled={!days || why.trim() === ""} reason="Choose an end and say why" onClick={go}>{then === "go_on" ? "Allow and let it go on" : then === "again" ? "Allow and start it again" : "Allow"}</Button>
        <Button disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
      </div>
      {said ? <Note tone="bad">{said.t}</Note> : null}
    </div>
  );
}

/** The refused hosts, each with its press. The name is an agent's choice: shown as text, in full. */
export function RefusedHosts({ source, run, repo, rows, then, grants, onDone, mayGrant = true }: { source: string; run: string; repo: string | null | undefined; rows: { host: string; count?: number }[]; then: Then; /** null while they are not read, or could not be */ grants: Grant[] | null; onDone: () => void; mayGrant?: boolean }) {
  const read = grants?.length === 0 ? NONE : grants;
  return (
    <>
      <ul className="lk-text">{rows.map((r) => (
        <li key={r.host}>
          <span className="lk-mono lk-long">{r.host}</span>{r.count === undefined ? "" : `: ${r.count} request${s(r.count)}`}
          {r.host.split(".").some((l) => l.startsWith("xn--")) ? <p className="lk-sm">This name has letters that are not plain Latin. Read it letter by letter before you allow it.</p> : null}
          {repo && mayGrant ? <AllowHost key={JSON.stringify([source, run, repo, r.host])} source={source} run={run} repo={repo} host={r.host} then={then} grant={grants?.find((g) => g.targets[0] === r.host.toLowerCase() && liveGrant(g))} read={read} onDone={onDone} /> : null}
        </li>
      ))}</ul>
      {repo ? null : <p className="lk-f3 lk-sm">This run recorded no repository, so a host cannot be allowed for it from here.</p>}
    </>
  );
}

/** What is allowed for the repository: the live rows with "Take back", then the newest five that ended or were taken back. */
export function AllowedRows({ rows, onDone, now = Date.now(), mayGrant = true }: { rows: Grant[]; onDone: () => void; now?: number; mayGrant?: boolean }) {
  const { busy, said, act } = useAct(onDone);
  const live = rows.filter((g) => liveGrant(g, now)), ended = rows.filter((g) => !liveGrant(g, now)), over = ended.slice(0, 5);
  const words = (g: Grant) => <><span className="lk-mono lk-long">{g.targets[0]}</span>, until {day(g.until)}, allowed by {g.given_by}: <span className="lk-long">{g.why ?? "no reason kept"}</span></>;
  const back = (id: string): void => void act(async () => {
    await sendJson("POST", `/v1/grants/${encodeURIComponent(id)}/take-back`, {});
    return "Taken back. A stage that is running keeps it until it ends; the next one does not.";
  });
  return (
    <div className="lk-sect">
      <h2 className="lk-h2">Allowed for this repository</h2>
      {rows.length === 0 ? <p className="lk-f3 lk-sm">None.</p> : (
        <ul className="lk-text">
          {live.map((g) => <li key={g.id}>{words(g)} {mayGrant ? <Button small busy={busy} aria-label={`Take back ${g.targets[0]}`} onClick={() => back(g.id)}>Take back</Button> : null}</li>)}
          {over.map((g) => <li key={g.id} className="lk-f3">{words(g)} ({g.taken_back_at ? "taken back" : "ended"})</li>)}
        </ul>
      )}
      {ended.length > over.length ? <p className="lk-f3 lk-sm">Showing {over.length} of {ended.length} that ended or were taken back.</p> : null}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
    </div>
  );
}

function Trust({ source, run, x, onDone, mayDistrust }: { source: string; run: string; x: RunSafety["trust"]; onDone: () => void; mayDistrust: boolean }) {
  const [asking, setAsking] = useState(false), [why, setWhy] = useState("");
  const [after, setAfter] = useState<{ withdrawn: string[]; used_by: string[] } | null>(null);
  const { busy, said, act } = useAct(onDone);
  if (x.state === "not_trusted") {
    return <div className="lk-sect"><h2 className="lk-h2">Trust</h2><p className="lk-text">Marked as not trusted{x.by ? ` by ${x.by}` : ""}{x.at ? `, ${ago(x.at)}` : ""}{x.why ? `: ${x.why}` : "."}</p>{after ? <Withdrawn a={after} /> : null}</div>;
  }
  const go = (): void => void act(async () => {
    const r = await distrustRun(source, run, why.trim());
    setAfter({ withdrawn: r.withdrawn ?? [], used_by: r.used_by ?? [] });
    setAsking(false);
    return "Marked as not trusted.";
  });
  return (
    <div className="lk-sect"><h2 className="lk-h2">Trust</h2>
      <p className="lk-text">Nothing has marked this run as not trusted.</p>
      {!mayDistrust ? null : asking ? (
        <>
          <TextArea kind="text" label="Why is it not trusted?" value={why} onChange={(e) => setWhy(e.target.value)} maxLength={500} />
          <div className="lk-line"><Button kind="harm" busy={busy} disabled={why.trim() === ""} reason="Say why first" onClick={go}>Mark as not trusted</Button><Button disabled={busy} onClick={() => setAsking(false)}>Cancel</Button></div>
        </>
      ) : <div className="lk-line"><Button kind="harm" onClick={() => setAsking(true)}>Mark as not trusted</Button></div>}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {after ? <Withdrawn a={after} /> : null}
    </div>
  );
}

function Withdrawn({ a }: { a: { withdrawn: string[]; used_by: string[] } }) {
  return (
    <>
      <p className="lk-text">{a.withdrawn.length === 0 ? "No facts were withdrawn on this machine." : `${a.withdrawn.length} fact${s(a.withdrawn.length)} this run made ${a.withdrawn.length === 1 ? "is" : "are"} withdrawn: ${a.withdrawn.join(", ")}.`}</p>
      <p className="lk-text">{a.used_by.length === 0 ? "No other run used them." : `${a.used_by.length} run${s(a.used_by.length)} used them: ${a.used_by.join(", ")}.`}</p>
    </>
  );
}

interface RecallRow { run_id: string; pr_url: string | null; signature: string; held_by?: string; why?: string }
export type Recall = { held: RecallRow[]; nothing: RecallRow[]; unknown: RecallRow[]; complete: boolean } | { local: false } | { error: string };

function NotHere({ check }: { check: string | null }) {
  const command = `loki undo --distrust --check ${check === null ? "<text>" : `'${check.replaceAll("'", "'\\''")}'`}`;
  return (
    <>
      <p className="lk-text">The record of this run's checks is not on the Hub's machine. On the machine that ran it, use this command:</p>
      <p className="lk-text"><span className="lk-mono lk-long">{command}</span></p>
      {check === null ? null : <div className="lk-line"><CopyButton small text={command} what="the command" /></div>}
    </>
  );
}

function RecallList({ title, about, rows, note }: { title: string; about?: string; rows: RecallRow[]; note: (r: RecallRow) => string | undefined }) {
  return (
    <div className="lk-sect">
      <h3>{title} <span className="lk-f3">{rows.length}</span></h3>
      {about && rows.length > 0 ? <p className="lk-f3 lk-sm">{about}</p> : null}
      {rows.length === 0 ? <p className="lk-f3 lk-sm">None.</p> : (
        <ul className="lk-text">{rows.map((r) => {
          const href = safeHttpsHref(r.pr_url), why = note(r);
          return (
            <li key={r.run_id}>
              {href ? <a className="lk-link lk-long" href={href} target="_blank" rel="noopener noreferrer">{href}</a> : <span>No pull request link on record for run <span className="lk-mono lk-long">{r.run_id}</span></span>}
              {why ? <span className="lk-long">: {why}</span> : null}
              <p className="lk-f3 lk-sm lk-long">Signature: {r.signature}</p>
            </li>
          );
        })}</ul>
      )}
    </div>
  );
}

/** What stands on one check found wrong. Pure in its props. */
export function RecallView({ check, x }: { check: string; x: Recall }) {
  if ("error" in x) return <Note tone="bad">{x.error}</Note>;
  if ("local" in x) return <NotHere check={check} />;
  if (x.held.length + x.nothing.length + x.unknown.length === 0) {
    return <p className="lk-text">{x.complete ? "No merged change rested on it." : "No merged change that rested on it can be shown here. The list may be short."}</p>;
  }
  return (
    <>
      {x.complete ? null : <p className="lk-text">The list may be short: not every record could be read or shown.</p>}
      <RecallList title="Still held up by another check" rows={x.held} note={(r) => r.held_by} />
      <RecallList title="Resting on nothing now" rows={x.nothing} note={(r) => r.why} />
      <RecallList title="Could not be told" about="These runs are not all merged, and not all are known to have rested on this check. Each says why." rows={x.unknown} note={(r) => r.why} />
    </>
  );
}

/** The run's checks, read when the fold is opened; one press asks what stands on a check found wrong. Reads only. */
function RestedOn({ source, run }: { source: string; run: string }) {
  const [open, setOpen] = useState(false), [checks, setChecks] = useState<{ list: string[] | null; why?: string } | null>(null);
  const [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  const [asked, setAsked] = useState<{ check: string; x: Recall | null } | null>(null);
  const latest = useRef(0);
  const path = `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/trust`;
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    get<{ checks: string[] | null; checks_error?: string }>(path).then((r) => { if (live) setChecks({ list: r.checks, why: r.checks_error }); }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [open, path, again]);
  const ask = (check: string): void => {
    const n = ++latest.current;
    if (check.length > 300) return setAsked({ check, x: { error: "This check is too long to ask about here. Ask on the Hub's machine with: loki undo --distrust --check, followed by the check in quotes." } });
    setAsked({ check, x: null });
    const put = (x: Recall): void => { if (latest.current === n) setAsked({ check, x }); };
    get<{ recall: Recall }>(`${path}?check=${encodeURIComponent(check)}`).then((r) => put(r.recall)).catch((e: Error) => put({ error: e.message }));
  };
  return (
    <div className="lk-sect">
      <Fold label="Checks this run rested on" open={open} onToggle={() => setOpen(!open)} />
      {!open ? null : error ? <ErrorNote title="Could not read the checks of this run" what={error} action={<Button onClick={() => setAgain((n) => n + 1)}>Try again</Button>} />
        : !checks ? <Loading what="Reading the checks of this run" />
        : checks.why ? <ErrorNote title="Could not read the checks of this run" what={checks.why} action={<Button onClick={() => setAgain((n) => n + 1)}>Try again</Button>} />
        : checks.list === null ? <NotHere check={null} />
        : checks.list.length === 0 ? <p className="lk-f3 lk-sm">No check is on record for this run.</p> : (
          <ul className="lk-text">{checks.list.map((c) => (
            <li key={c}>
              <span className="lk-mono lk-long">{c}</span>
              <div className="lk-line"><Button small aria-label={`This check was wrong: ${c}`} onClick={() => ask(c)}>This check was wrong</Button></div>
              {asked?.check !== c ? null : asked.x ? <RecallView check={c} x={asked.x} /> : <Loading what="Looking for merged changes that rested on it" />}
            </li>
          ))}</ul>
        )}
    </div>
  );
}

/** How many commands ran, and each one on expand. The text is an agent's: shown as text. */
function CommandList({ run, x }: { run: string; x: NonNullable<RunSafety["commands"]> | null }) {
  if (!x) return <p className="lk-f3 lk-sm">The commands of this run were not recorded.</p>;
  const all = x.shown.length === x.total;
  return (
    <>
      <p className="lk-text">{x.total === 0 ? "No commands are on record." : x.total === 1 ? "1 command is on record." : `${x.total} commands are on record.`}</p>
      {all ? null : <p className="lk-f3 lk-sm">The Hub holds the longest of each session. The full list is on the machine that ran it: <span className="lk-mono lk-long">loki runs --network {run} --commands</span></p>}
      {x.shown.length === 0 ? null : (
        <details>
          <summary className="lk-tap">{all ? "Show all commands" : "Show the longest commands"}</summary>
          <ul className="lk-text">{x.shown.map((c, i) => <li key={`${c.session}-${i}`}><span className="lk-mono lk-long">{c.text || "not shown: this session writes independent tests"}</span>, {c.seconds === null ? "time not recorded" : `${c.seconds} s`}</li>)}</ul>
        </details>
      )}
    </>
  );
}

export interface SafetyViewProps { x: RunSafety | null; error: string | null; source: string; run: string; onChanged: () => void; mayGrant?: boolean; mayDistrust?: boolean }
/** Pure in its props. */
export function SafetyView({ x, error, source, run, onChanged, mayGrant = true, mayDistrust = true }: SafetyViewProps) {
  const grants = useHostGrants(x?.repo, x);
  if (!x) return error ? <ErrorNote title="Could not read what this run reached" what={error} action={<Button onClick={onChanged}>Try again</Button>} /> : <Loading what="Reading what this run reached" />;
  const none = x.network.source === "none";
  const note = x.trust.withdrawn_note ?? null;
  return (
    <div className="lk-sect">
      <p className="lk-text" role="status">{safetySentence(x)}{x.trust.state === "not_trusted" ? " Marked as not trusted." : ""}</p>
      {note ? <p className="lk-quiet">{note}</p> : null}
      <details>
        <summary className="lk-tap">What it reached, who acted and what was watched</summary>
        <div className="lk-sect"><h2 className="lk-h2">Agents</h2>
          {x.agents.length === 0 ? <p className="lk-f3 lk-sm">No session was recorded.</p> : (
            <ul className="lk-text">{x.agents.map((a) => <li key={a.agent_id}>{a.role} acts for {a.acts_for}{a.stage ? `, in ${a.stage}` : ""}, started {ago(a.started)}</li>)}</ul>
          )}
        </div>
        {none ? <div className="lk-sect"><h2 className="lk-h2">Network</h2><p className="lk-text">The network of this run was not recorded, because its sessions ran as plain processes. What they reached is not known.</p></div> : (
          <>
            <Hosts title="Hosts reached" rows={x.network.reached} total={x.network.reached_total} bytes />
            <div className="lk-sect">
              <h2 className="lk-h2">Hosts refused</h2>
              <Cut shown={x.network.refused.length} total={x.network.refused_total} />
              {x.network.refused.length === 0 ? <p className="lk-f3 lk-sm">None.</p> : <RefusedHosts source={source} run={run} repo={x.repo} rows={x.network.refused} then={x.paused ? "go_on" : x.again ? "again" : null} grants={grants.rows} onDone={onChanged} mayGrant={mayGrant && grants.rows !== null} />}
            </div>
            {!x.repo ? null : grants.rows ? <AllowedRows rows={grants.rows} onDone={onChanged} mayGrant={mayGrant} /> : grants.error ? <ErrorNote title="Could not read what is allowed for this repository" what={grants.error} action={<Button onClick={onChanged}>Read again</Button>} /> : <Loading what="Reading what is allowed for this repository" />}
            <p className="lk-f3 lk-sm">{x.network.denied} denied by Loki.</p>
          </>
        )}
        <div className="lk-sect"><h2 className="lk-h2">Commands</h2>
          <CommandList run={run} x={x.commands ?? null} />
        </div>
        <div className="lk-sect"><h2 className="lk-h2">What the watch noted</h2>
          {x.watch.length === 0 ? <p className="lk-f3 lk-sm">The watch noted nothing.</p> : (
            <ul className="lk-text">{x.watch.map((w, i) => (
              <li key={`${w.at}-${i}`}>{w.kind === "stopped" ? "Stopped the run" : w.kind === "paused" ? "Paused the run" : w.kind === "noted" ? "Noted" : "Counted"} {ago(w.at)}{w.why ? `: ${w.why}` : ""}{!w.why && w.counts ? `: ${COUNT_WORDS.filter(([k]) => w.counts![k] > 0).map(([k, word]) => `${w.counts![k]} ${word}${s(w.counts![k])}`).join(", ")}` : ""}</li>
            ))}</ul>
          )}
        </div>
        <p className="lk-text">The trace of this run, with its path and timeline, is on <a className="lk-link" href={`#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}/overview`}>the run's Overview</a>.</p>
        {x.network.log_sha256 ? <p className="lk-f3 lk-sm">Network log fingerprint <span className="lk-mono">{x.network.log_sha256.slice(0, 16)}</span></p> : null}
        <Trust source={source} run={run} x={x.trust} onDone={onChanged} mayDistrust={mayDistrust} />
        <RestedOn source={source} run={run} />
      </details>
    </div>
  );
}

type SafetyProps = { source: string; run: string; tick?: unknown };
export function Safety(props: SafetyProps) {
  return <CurrentSafety key={JSON.stringify([props.source, props.run])} {...props} />;
}

function CurrentSafety({ source, run, tick }: SafetyProps) {
  const [x, setX] = useState<RunSafety | null>(null), [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  const [who, setWho] = useState<WhoAmI | null>(null);
  useEffect(() => {
    let live = true;
    probeWhoami().then(({ status, body }) => { if (live) setWho(status === 200 ? body as WhoAmI : null); })
      .catch(() => { if (live) setWho(null); });
    return () => { live = false; };
  }, [again]);
  useEffect(() => {
    let live = true;
    getRunSafety(source, run).then((r) => { if (live) { setX(r); setError(null); } }).catch((e: Error) => {
      if (live) { setX(null); setError(e.message); }
    });
    return () => { live = false; };
  }, [source, run, tick, again]);
  const owner = who?.kind === "owner";
  return <SafetyView x={x} error={error} source={source} run={run} onChanged={() => setAgain((n) => n + 1)}
    mayGrant={owner || (who?.kind === "user" && who.held_to === null && who.scopes?.includes("work:start")) === true}
    mayDistrust={owner || (who?.kind === "user" && who.scopes?.includes("runs:write")) === true} />;
}
