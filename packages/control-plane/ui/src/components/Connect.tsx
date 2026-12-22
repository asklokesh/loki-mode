// Settings, Connections: every outside part the Hub and the loki command use (where the code lives, where apps go, databases, where keys are kept, where you are told,
// model endpoints), one row each, from GET /v1/connections. A person tests a part, removes it and puts it back, and sends a test notice; the buttons are drawn only
// for the actions the server lists for the row. Under Details at the foot: what the Loki verify check sends and where (NETWORK_LINES and NETWORK_NOTE, the same words as
// docs/verify-pr.md), how the Hub fits with the machines that run Loki, and the three ways to run it. Every command there exists in this tree: `loki control serve`
// (loki-ts/src/commands/control.ts), docker/Dockerfile.control-plane, the chart at deploy/helm/control-plane, and the runner settings LOKI_CONTROL_URL and
// LOKI_CONTROL_TOKEN (loki-ts/src/e10ext/ship_hook.ts).
import { useEffect, useRef, useState } from "react";
import { getConnections, getNoticeChoice, HttpError, putNoticeChoice, removeConnection, restoreConnection, testConnection, testNotices, type Connections, type ConnectionRow, type NoticeChoice, type NoticeRecord, type NoticeTest, type PartMark } from "../api";
import { useAct } from "../lib/data";
import { dot, plainScope } from "../lib/model";
import { labelClass } from "../lib/pages";
import { href } from "../lib/router";
import { Icon } from "./Icon";
import { EmptyState, Loading, Said, Say } from "./Shell";

/** What leaves the network when the check runs, one line each, and the file in the loki-mode repository that shows it. docs/verify-pr.md has the same
 *  lines: change both together. A line that is not proven is taken out, not softened. */
export const NETWORK_LINES: readonly { line: string; file: string }[] = [
  { line: "It runs on your GitHub runners. Your code is fetched there and stays there.", file: ".github/workflows/loki-verify-pr.yml" },
  { line: "It downloads loki-mode from the npm registry, Bun from GitHub or the npm registry, a container image from Docker Hub, and your own dependencies from the package registries your project uses. Packages your repository already lets run install scripts may download their own files.", file: "loki-ts/src/commands/verify_pr.ts" },
  { line: "The pull request's code runs in containers with no network and no token.", file: "scripts/verify-pr-sandbox.sh" },
  { line: "It writes one check on the pull request, through GitHub.", file: ".github/workflows/loki-verify-pr.yml" },
  { line: "It calls no model. It sends nothing to Loki's makers.", file: "autonomy/telemetry.sh" },
  { line: "This Hub reads the checks from GitHub with the login of the machine it runs on, and stores none of them.", file: "packages/control-plane/src/server/repos.ts" },
];

/** The paragraph under the lines, also the same words as docs/verify-pr.md: what the check's text can hold, and what GitHub keeps. */
export const NETWORK_NOTE = "The check's text can hold the first error of a run and a test the pull request adds. GitHub also keeps the result with the workflow run (the short file stores it as an artifact for 7 days). The readable result page and that same result are also in the run's `loki-proof` artifact for 30 days, and the check links the run. Anyone who can read the repository's workflow runs can open them.";


const Node = ({ b, s }: { b: string; s: string }) => <div className="node"><b>{b}</b><span>{s}</span></div>;

/** The static foot of the section, one block under Details: what the check sends, how the Hub fits with runners, the ways to run the Hub. Pure. */
export function ConnectDetails() {
  return (
    <details className="card" id="net-details"><summary><b>Details</b></summary>
      <div>
<p className="plain">The Hub is one small service. Runners do the work wherever the code is allowed to be, and report to it.</p>
        <section className="card" aria-labelledby="net-h">
          <h2 id="net-h">What the Loki verify check sends, and where</h2>
          <ul className="plainlist">{NETWORK_LINES.map((n) => <li key={n.line}>{n.line}</li>)}</ul>
          <p className="plain">{NETWORK_NOTE}</p>
          <details><summary>Where to check each line</summary>
            <p className="plain">In the loki-mode repository on GitHub:</p>
            <ol className="plainlist">{NETWORK_LINES.map((n) => <li key={n.line}><a className="mono" style={{ overflowWrap: "anywhere" }} href={`https://github.com/asklokesh/loki-mode/blob/main/${n.file}`} target="_blank" rel="noreferrer">{n.file}</a></li>)}</ol>
          </details>
        </section>
        <div className="card">
          <h2>How the Hub fits with your runners</h2>
          <div className="arch">
            <div className="col"><h3>Where work runs</h3>
              <Node b="A person's CLI" s="loki start, on a laptop" />
              <Node b="CI or a container" s="any job that runs loki start with the two settings" />
              <Node b="Queue workers" s="loki queue work, taking items from the Hub's queue (preview)" />
            </div>
            <div className="arrow"><Icon id="arrow" /></div>
            <div className="col"><h3>Loki Hub</h3>
              <div className="hub col">
                <Node b="This page" s="work, runs, runners, spend" />
                <Node b="API" s="run events in, decisions out, live streams" />
                <Node b="Record" s="runs, costs, signed receipts, audit list" />
                <Node b="Access" s="an owner token; roles and scoped tokens in preview" />
              </div>
            </div>
            <div className="arrow"><Icon id="arrow" /></div>
            <div className="col"><h3>What runners talk to</h3>
              <Node b="Source control" s="GitHub pull requests and issues" />
              <Node b="Model providers" s="called by the runner doing the work" />
            </div>
          </div>
          <p className="note">A run never waits for the Hub. It keeps its record and signed receipt on disk, and <span className="cmd">loki control backfill</span> sends whatever did not arrive.</p>
        </div>
        <div className="grid3">
          <div className="card">
            <h2>On one machine</h2>
            <p className="plain">What serves this page when you run Loki locally. It listens on this machine only.</p>
            <pre className="cmd" tabIndex={0}>loki control serve</pre>
            <p className="note">To let other machines report here, give it an address and a token:</p>
            <pre className="cmd" tabIndex={0}>LOKI_CONTROL_HOST=0.0.0.0 \{"\n"}LOKI_CONTROL_TOKEN=&lt;token&gt; \{"\n"}loki control serve</pre>
          </div>
          <div className="card">
            <h2>In a container</h2>
            <p className="plain">One process and one volume for the record. Built from this repository; no image is published.</p>
            <pre className="cmd" tabIndex={0}>docker build -f docker/Dockerfile.control-plane \{"\n"}  -t loki-control-plane .{"\n"}docker run -p 47821:47821 \{"\n"}  -e LOKI_CONTROL_TOKEN \{"\n"}  -v loki-control:/data \{"\n"}  loki-control-plane</pre>
            <p className="note">The image listens on every address, so it refuses to start without LOKI_CONTROL_TOKEN.</p>
          </div>
          <div className="card">
            <h2>In a cluster</h2>
            <p className="plain">The chart in this repository. Not yet exercised on a real cluster.</p>
            <pre className="cmd" tabIndex={0}>kubectl create secret generic \{"\n"}  loki-control-token \{"\n"}  --from-literal=LOKI_CONTROL_TOKEN=...{"\n"}helm install loki-control \{"\n"}  deploy/helm/control-plane \{"\n"}  --set controlToken.existingSecret=loki-control-token</pre>
          </div>
        </div>
        <div className="card">
          <h2>Point a runner at it</h2>
          <p className="plain">On each machine that runs Loki, set the Hub's address and a token it accepts. Runs then report here as they go.</p>
          <pre className="cmd" tabIndex={0}>export LOKI_CONTROL_URL=https://your-hub:47821{"\n"}export LOKI_CONTROL_TOKEN=...</pre>
        </div>
      </div>
    </details>
  );
}

/** The chip's class for a mark: the one chip rule (labelClass), asked with the nearest run label; a part that was not run is idle. */
const MARK_LABEL: Record<PartMark, string> = { real: "VERIFIED", "stand-in": "TESTED", "not run": "" };
const markClass = (m: PartMark): string => labelClass(MARK_LABEL[m]);
const MARK_FALLBACK: Record<PartMark, string> = { real: "passed on the real system", "stand-in": "passed on a stand-in", "not run": "not run" };

export const NOT_ALLOWED = "An admin of the organisation, or the owner of this Hub, sets connections.";
export const SHARED_HUB = "This Hub serves more than one organisation, so only its owner sets connections.";
export const NO_PARTS = "No outside parts were found on this Hub.";
const when = (iso: string): string => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(); };

/** What stops working when a part is removed, in one sentence from the row's own words. */
export const removeAsk = (r: ConnectionRow): string => `Remove ${r.title}? ${r.can[0] ? `What it does for you stops until you put it back: ${r.can[0]}` : "What it does for you stops until you put it back."}`;

/** One row of the table. Pure: the answer sentence and the open question come in as props. */
function PartRow({ r, says, asking, busy, on }: { r: ConnectionRow; says: string | null; asking: boolean; busy: boolean; on: { test: () => void; ask: () => void; keep: () => void; remove: () => void; restore: () => void } }) {
  const can = r.actions;
  const note = says ?? r.last_note;
  return (
    <tr>
      <td data-label="Part">
        <b>{r.title}</b>{r.off ? <> <span className="chip idle">Removed</span></> : null}
        <p className="sub">{r.can[0] ?? "What it does is not described yet."}{r.cannot[0] ? ` Its limit: ${r.cannot[0].why}` : ""}</p>
        {r.stand_in ? <p className="sub">This is a stand-in, not the real system.</p> : r.mark === "stand-in" ? <p className="sub">So far it was tried on a stand-in, not on the real system.</p> : null}
        {note ? <p className="msg" role="status">{note}</p> : null}
        {r.kind === "model" ? <p className="sub"><Say text="Test one from a terminal, by its address: `loki doctor --model http://localhost:11434`" /></p> : null}
        {r.remove_instead && !can.includes("remove") && !r.off ? <p className="sub">{r.remove_instead}</p> : null}
        <details><summary>Details</summary>
          {r.can.length > 1 ? <ul className="plainlist">{r.can.slice(1).map((c) => <li key={c}>{c}</li>)}</ul> : null}
          {r.cannot.length ? <ul className="plainlist">{r.cannot.map((c) => <li key={c.call}>{c.call}: {c.why}</li>)}</ul> : null}
          <dl className="kv"><dt>Ran against</dt><dd>{r.against ?? "nothing yet"}</dd><dt>Checked</dt><dd>{r.checked_at ? when(r.checked_at) : "not checked in this build"}</dd><dt>Address</dt><dd className="mono">{r.id}</dd></dl>
        </details>
      </td>
      <td data-label="Key">{r.key_where ?? "Needs no key"}</td>
      <td data-label="Last tested">{r.last_answered_at ? r.last_answer === "not called" ? `${when(r.last_answered_at)}: nothing is missing, but it was not called` : `${when(r.last_answered_at)}, and it ${r.last_answer === "did not answer" ? "did not pass" : "passed"}` : "Not tested yet"}</td>
      <td data-label="Tried before release"><span className={markClass(r.mark)}>{r.mark_words || MARK_FALLBACK[r.mark]}</span></td>
      <td data-label="Actions">
        {asking ? (
          <div className="acts" role="group" aria-label={`Remove ${r.title}`}>
            <p className="plain" role="alert">{removeAsk(r)}</p>
            <button type="button" className="btn bad" disabled={busy} onClick={on.remove}>Remove it</button>
            <button type="button" className="btn" onClick={on.keep}>Keep it</button>
          </div>
        ) : (
          <div className="acts">
            {can.includes("test") ? <button type="button" className="btn" disabled={busy} aria-label={`Test ${r.title}`} onClick={on.test}>Test</button> : null}
            {can.includes("remove") ? <button type="button" className="btn" disabled={busy} aria-label={`Remove ${r.title}`} onClick={on.ask}>Remove</button> : null}
            {can.includes("put_back") ? <button type="button" className="btn pri" disabled={busy} aria-label={`Put back ${r.title}`} onClick={on.restore}>Put back</button> : null}
          </div>
        )}
      </td>
    </tr>
  );
}

/** The one line per channel under Send a test notice: delivered, failed or not known, and the sentence. */
export const noticeWords: Record<NoticeRecord["outcome"], string> = { delivered: "delivered", failed: "failed", unknown: "not known" };
export const NO_CHANNEL = "No channel is set, so there is nowhere to send a notice. Set a webhook, an email address, Slack or Teams for this Hub, then try again.";


export function NoticeLines({ out }: { out: NoticeTest | null }) {
  if (!out) return null;
  const silent = out.silent ?? [];
  if (out.results.length === 0 && silent.length === 0) return <p className="msg" role="status">{NO_CHANNEL}</p>;
  return <ul className="plainlist" role="status">{out.results.map((n) => <li key={n.channel}><b>{n.channel}</b>: {noticeWords[n.outcome]}. {dot(n.note)}{n.stand_in ? " This was a stand-in, not the real service." : ""}</li>)}{silent.map((n) => <li key={n.channel}><b>{n.channel}</b>: nothing sent. {dot(n.note)}</li>)}</ul>;
}

// ---- Tell me here: where this person is told, in their order. The server keeps one choice per person and sends each question once, to the first channel that takes it. ----
export const TELL_NOWHERE = "No channel is chosen, so Loki tells you nowhere. Use one below, then save.";
export const NO_SET_CHANNEL = "No channel is set for this Hub, so there is nowhere to be told. Set a webhook, an email address, Slack or Teams first.";
/** The channels that can be used, in the person's order first and then the rest: only channels that are set and not removed. Pure. */
export const usable = (c: NoticeChoice): string[] => c.available.filter((x) => x.set && !x.off).map((x) => x.channel);
const outcomeWord = (o: NoticeChoice["record"][number]["outcome"]): string => noticeWords[o];

export interface TellHereProps { c: NoticeChoice | null; order: readonly string[]; error: string | null; busy: boolean; said: { t: string; bad: boolean } | null; notice: NoticeTest | null; on: { up: (i: number) => void; down: (i: number) => void; use: (ch: string) => void; leave: (ch: string) => void; save: () => void; test: () => void; retry: () => void } }
/** The block, pure in its props. The delivery record is under Details, and a stand-in is named as one. */
export function TellHereView({ c, order, error, busy, said, notice, on }: TellHereProps) {
  if (!c) return error ? <div className="err" role="alert">{error} <button type="button" className="btn" onClick={on.retry}>Try again</button></div> : <Loading what="Reading where you are told" rows={2} />;
  const can = usable(c), spare = can.filter((x) => !order.includes(x)), where = (ch: string): string => c.available.find((x) => x.channel === ch)?.where ?? "";
  const same = order.length === c.channels.length && order.every((x, i) => x === c.channels[i]);
  return (
    <div className="card">
      <h3>Tell me here</h3>
      {c.say ? <p className="plain">{c.say}</p> : can.length === 0 ? <p className="plain">{NO_SET_CHANNEL}</p> : (
        <>
          <p className="plain">{order.length === 0 ? TELL_NOWHERE : "When Loki needs an answer from you, it tries these in this order and stops at the first one that takes it."}</p>
          {order.length > 0 ? (
            <ol className="plainlist">{order.map((ch, i) => (
              <li key={ch}><b>{ch}</b>
                <span className="acts"><button type="button" className="btn" disabled={busy || i === 0} aria-label={`Move ${ch} up`} onClick={() => on.up(i)}>Up</button><button type="button" className="btn" disabled={busy || i === order.length - 1} aria-label={`Move ${ch} down`} onClick={() => on.down(i)}>Down</button><button type="button" className="btn" disabled={busy} aria-label={`Do not use ${ch}`} onClick={() => on.leave(ch)}>Leave out</button></span>
              </li>))}
            </ol>
          ) : null}
          {spare.length > 0 ? <ul className="plainlist">{spare.map((ch) => <li key={ch}>{ch} is set and not used. <button type="button" className="btn" disabled={busy} aria-label={`Use ${ch}`} onClick={() => on.use(ch)}>Use it</button></li>)}</ul> : null}
          <div className="acts"><button type="button" className="btn pri" disabled={busy || same} onClick={on.save}>Save</button><button type="button" className="btn" disabled={busy} onClick={on.test}>Test</button></div>
        </>
      )}
      <NoticeLines out={notice} />
      {said ? <p className={`msg${said.bad ? " bad" : ""}`} role="status">{said.t}</p> : null}
      <details><summary>Details</summary>
        {can.some(where) ? <ul className="plainlist">{can.filter(where).map((ch) => <li key={ch}>{ch} is set by <span className="mono">{where(ch)}</span></li>)}</ul> : null}
        {c.record.length === 0 ? <p className="plain">No notice has been sent to you yet.</p> : (
          <ul className="plainlist">{c.record.map((r, i) => (
            <li key={`${r.question_key} ${r.channel} ${i}`}><b>{r.channel}</b>: {outcomeWord(r.outcome)}, {when(r.at)}.{r.note ? ` ${dot(r.note)}` : ""}{r.stand_in ? " This was a stand-in, not the real service." : ""}{r.run ? <> <a className="lnk" href={href.run(r.run.source_id, r.run.run_id)}>Open the run</a></> : null}</li>))}
          </ul>
        )}
      </details>
    </div>
  );
}

/** Loads the person's choice and keeps their edit until Save. */
export function TellHere() {
  const [c, setC] = useState<NoticeChoice | null>(null), [order, setOrder] = useState<string[]>([]), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<NoticeTest | null>(null);
  const { busy, said, act } = useAct();
  const take = (x: NoticeChoice): void => { setC(x); setOrder(x.channels.filter((ch) => x.available.some((a) => a.channel === ch && a.set && !a.off))); };
  const load = (): void => { getNoticeChoice().then((x) => { take(x); setError(null); }, (e: Error) => setError(plainScope(e.message))); };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps
  const swap = (i: number, j: number): void => setOrder((o) => { const n = [...o]; [n[i], n[j]] = [n[j]!, n[i]!]; return n; });
  const on = {
    up: (i: number) => swap(i, i - 1), down: (i: number) => swap(i, i + 1),
    use: (ch: string) => setOrder((o) => [...o, ch]), leave: (ch: string) => setOrder((o) => o.filter((x) => x !== ch)),
    save: () => void act(async () => { take(await putNoticeChoice(order)); return order.length === 0 ? "Saved. Loki tells you nowhere." : "Saved."; }),
    test: () => void act(async () => { const a = await testNotices(); setNotice(a); return a.none_set ? "No test notice was sent." : "The test notice was sent. Each channel says how it went above."; }),
    retry: load,
  };
  return <TellHereView c={c} order={order} error={error} busy={busy} said={said} notice={notice} on={on} />;
}

/** The groups and their rows, in the server's order with the server's titles. Pure: every state comes in as props. */
export function ConnectionTable({ data, says, asking, busy, notice, on }: {
  data: Connections; says: Record<string, string>; asking: string | null; busy: boolean; notice: NoticeTest | null;
  on: { test: (r: ConnectionRow) => void; ask: (r: ConnectionRow) => void; keep: () => void; remove: (r: ConnectionRow) => void; restore: (r: ConnectionRow) => void; notify: () => void };
}) {
  return (
    <>
      {data.groups.map((g) => {
        const rows = data.rows.filter((r) => r.kind === g.kind);
        if (rows.length === 0) return null;
        return (
          <section key={g.kind} className="card" aria-labelledby={`cx-${g.kind}`}>
            <h2 id={`cx-${g.kind}`}>{g.title}</h2>
            <div className="tw"><table><caption className="sr">{g.title}</caption>
              <thead><tr><th>Part</th><th>Key</th><th>Last tested</th><th>Tried before release</th><th>Actions</th></tr></thead>
              <tbody>{rows.map((r) => <PartRow key={r.id} r={r} says={says[r.id] ?? null} asking={asking === r.id} busy={busy} on={{ test: () => on.test(r), ask: () => on.ask(r), keep: on.keep, remove: () => on.remove(r), restore: () => on.restore(r) }} />)}</tbody>
            </table></div>
            {g.kind === "notices" ? (
              <div>
                <div className="acts"><button type="button" className="btn pri" disabled={busy} onClick={on.notify}>Send a test notice</button></div>
                <NoticeLines out={notice} />
                <TellHere />
              </div>
            ) : null}
          </section>
        );
      })}
    </>
  );
}

/** The section: reads the list, and reads it again after every action. */
export function Connect() {
  const [data, setData] = useState<Connections | null>(null);
  const [err, setErr] = useState<{ text: string; denied: boolean } | null>(null);
  const [says, setSays] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState<string | null>(null);
  const [notice, setNotice] = useState<NoticeTest | null>(null);
  const { busy, said, act } = useAct();
  const alive = useRef(true);
  const load = (): Promise<void> => getConnections().then((d) => { if (alive.current) { setData(d); setErr(null); } }).catch((e: Error) => { if (alive.current) setErr({ text: plainScope(e.message), denied: e instanceof HttpError && e.status === 403 }); });
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const then = (f: () => Promise<string>): void => void act(async () => { const t = await f(); await load(); return t; });
  const on = {
    test: (r: ConnectionRow) => then(async () => { const a = await testConnection(r); setSays((s) => ({ ...s, [r.id]: a.note })); return a.called === false ? `Nothing ${r.title} needs is missing here. It was not called.` : a.ok ? `${r.title} passed its test.` : `${r.title} did not pass its test.`; }),
    ask: (r: ConnectionRow) => setAsking(r.id),
    keep: () => setAsking(null),
    remove: (r: ConnectionRow) => then(async () => { await removeConnection(r); setAsking(null); setSays((s) => ({ ...s, [r.id]: "Loki does not use it until you put it back." })); return `${r.title} is removed.`; }),
    restore: (r: ConnectionRow) => then(async () => { await restoreConnection(r); setSays((s) => ({ ...s, [r.id]: "Loki may use it again." })); return `${r.title} is back.`; }),
    notify: () => then(async () => { const a = await testNotices(); setNotice(a); const sent = a.results.filter((n) => n.outcome === "delivered").length; return a.none_set ? "No test notice was sent." : sent === 0 ? "The test notice was not delivered. Each channel says why above." : sent === a.results.length ? "The test notice was delivered." : `The test notice was delivered on ${sent} of ${a.results.length} channels.`; }),
  };
  let body;
  if (err?.denied) body = <EmptyState say={/only its owner/.test(err.text) ? SHARED_HUB : NOT_ALLOWED} next={<a className="btn" href="#settings/hub">Go to This Hub</a>} />;
  else if (err && !data) body = <div><div className="err" role="alert">{`The outside parts could not be read. ${err.text}`}</div><div className="btns"><button type="button" className="btn" onClick={() => void load()}>Try again</button></div></div>;
  else if (data === null) body = <Loading what="Reading the outside parts this Hub uses" rows={3} />;
  else if (data.rows.length === 0) body = <EmptyState say={NO_PARTS} next={<button type="button" className="btn" onClick={() => void load()}>Read again</button>} />;
  else body = <><p className="lede">Every outside part this Hub and the loki command use. Test one to see whether it works, remove one you do not want used, and put it back when you do.</p><ConnectionTable data={data} says={says} asking={asking} busy={busy} notice={notice} on={on} /><Said said={said} /></>;
  return (
    <section aria-label="Connections">
      {body}
      <ConnectDetails />
    </section>
  );
}

/** Shown to anyone who opens #settings/connections and may not change connections: one sentence and a way back. */
export const ConnectNotAllowed = () => <EmptyState say={NOT_ALLOWED} next={<a className="btn" href="#settings/hub">Go to This Hub</a>} />;
