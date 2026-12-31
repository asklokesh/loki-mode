// Settings, Connections: every outside system the Hub and the loki command use (where the code lives, where apps go, databases, where keys are kept, where you are told,
// model endpoints), one row each, from GET /v1/connections. One table: name, kind, state in a word, last tested and one action. A row opens a panel with what the part
// does, its limits, where its key goes and the buttons the server lists for it (test, remove, put back). Under the table: where this person is told, and a fold with what
// the Loki verify check sends (NETWORK_LINES and NETWORK_NOTE, the same words as docs/verify-pr.md) and the three ways to run the Hub. Every command named there exists in
// this tree: `loki control serve` (loki-ts/src/commands/control.ts), docker/Dockerfile.control-plane, the chart at deploy/helm/control-plane, and the runner settings
// LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN (loki-ts/src/e10ext/ship_hook.ts).
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PartFacts as Statements } from "../../../../../loki-ts/src/util/part_words";
import { PartFacts } from "./PartFacts";
import { getConnections, getNoticeChoice, HttpError, putNoticeChoice, removeConnection, restoreConnection, testConnection, testNotices, type Connections, type ConnectionRow, type NoticeChoice, type NoticeRecord, type NoticeTest, type PartKind } from "../api";
import { ago, dot, plainScope } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { useDo } from "./Admin";
import { Button, ConfirmDialog, Fold, ReorderList, SidePanel } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { DataTable, FilterBar, type Column } from "./Table";
import { Empty, FactList, Loading, Note, Tag, Time, Unread } from "./Status";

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

/** The foot of the page, one fold: what the check sends and where, and the three ways to run the Hub. */
export function ConnectDetails({ startOpen = false }: { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <section className="lk-sect" id="net-details">
      <Fold label="What leaves this Hub, and how to run it" open={open} onToggle={() => setOpen(!open)} />
      {open ? (
        <>
          <h2>What the Loki verify check sends, and where</h2>
          <ul>{NETWORK_LINES.map((n) => <li key={n.line}>{n.line} <a href={`https://github.com/asklokesh/loki-mode/blob/main/${n.file}`} target="_blank" rel="noreferrer">{n.file}</a></li>)}</ul>
          <p className="lk-f2">{NETWORK_NOTE}</p>
          <h2>Ways to run the Hub</h2>
          <p className="lk-f2">One machine, listening on this machine only:</p>
          <pre className="lk-code" tabIndex={0}>loki control serve</pre>
          <p className="lk-f2">A container, with one volume for the record (built from this repository, no image is published). It listens on every address, so it refuses to start without LOKI_CONTROL_TOKEN:</p>
          <pre className="lk-code" tabIndex={0}>{"docker build -f docker/Dockerfile.control-plane -t loki-control-plane .\ndocker run -p 47821:47821 -e LOKI_CONTROL_TOKEN -v loki-control:/data loki-control-plane"}</pre>
          <p className="lk-f2">A cluster, with the chart in this repository (not yet tried on a real cluster):</p>
          <pre className="lk-code" tabIndex={0}>{"kubectl create secret generic loki-control-token --from-literal=LOKI_CONTROL_TOKEN=...\nhelm install loki-control deploy/helm/control-plane --set controlToken.existingSecret=loki-control-token"}</pre>
          <p className="lk-f2">A run never waits for the Hub. It keeps its record and signed receipt on disk, and <code>loki control backfill</code> sends whatever did not arrive. To point a runner here, see <a href={href.settings("runners")}>Runners</a>.</p>
        </>
      ) : null}
    </section>
  );
}

export const NOT_ALLOWED = "An admin of the organisation, or the owner of this Hub, sets connections.";
export const SHARED_HUB = "This Hub serves more than one organisation, so only its owner sets connections.";
export const NO_PARTS = "No outside systems were found on this Hub.";

// ---- one word for the state of a part ----
export interface PartState { word: string; weight?: Weight; action: "Test" | "Connect" | "Fix" | "Put back" | null }
/** The state of a row in one word, from what the server says it last saw; a part that was not tested yet reads so, and never "Connected". */
export function stateOf(r: ConnectionRow): PartState {
  const can = r.actions;
  if (r.off) return { word: "Removed", weight: "quiet", action: can.includes("put_back") ? "Put back" : null };
  if (r.last_answer === "did not answer") return { word: "Failed", weight: "look", action: "Fix" };
  if (r.last_answer === "answered") return { word: r.stand_in || r.mark === "stand-in" ? "Works on a test copy" : "Connected", action: can.includes("test") ? "Test" : null };
  if (r.last_answer === "not called") return { word: "Nothing missing", action: can.includes("test") ? "Test" : null };
  return { word: "Not tested yet", weight: "quiet", action: can.includes("test") ? "Test" : "Connect" };
}
/** What stops working when a part is removed, in one sentence from the row's own words. */
export const removeAsk = (r: ConnectionRow): string => `${r.can[0] ? `What it does for you stops until you put it back: ${r.can[0]}` : "What it does for you stops until you put it back."}`;

const KIND_WORD: Record<PartKind, string> = { "code-host": "Code host", deploy: "Deploys", database: "Database", secrets: "Keys", notices: "Notices", model: "Model", trigger: "Triggers" };

// ---- notices ----
export const noticeWords: Record<NoticeRecord["outcome"], string> = { delivered: "delivered", failed: "failed", unknown: "not known" };
export const NO_CHANNEL = "No channel is set, so there is nowhere to send a notice. Set a webhook, an email address, Slack or Teams for this Hub, then try again.";
export function NoticeLines({ out }: { out: NoticeTest | null }) {
  if (!out) return null;
  const silent = out.silent ?? [];
  if (out.results.length === 0 && silent.length === 0) return <Note tone="warn" icon="alert">{NO_CHANNEL}</Note>;
  return <ul>{out.results.map((n) => <li key={n.channel}><b>{n.channel}</b>: {noticeWords[n.outcome]}. {dot(n.note)}{n.stand_in ? " This was a test copy, not the real service." : ""}</li>)}{silent.map((n) => <li key={n.channel}><b>{n.channel}</b>: nothing sent. {dot(n.note)}</li>)}</ul>;
}
export const TELL_NOWHERE = "No channel is chosen, so Loki tells you nowhere. Use one below, then save.";
export const NO_SET_CHANNEL = "No channel is set for this Hub, so there is nowhere to be told. Set a webhook, an email address, Slack or Teams first.";
/** The channels that can be used: only channels that are set and not removed. */
export const usable = (c: NoticeChoice): string[] => c.available.filter((x) => x.set && !x.off).map((x) => x.channel);

export interface TellHereProps { c: NoticeChoice | null; order: readonly string[]; error: string | null; busy: boolean; notice: NoticeTest | null; on: { reorder: (ids: string[]) => void; use: (ch: string) => void; leave: (ch: string) => void; save: () => void; test: () => void; retry: () => void } }
/** Where this person is told, in their order: the first channel that takes a question gets it. The delivery record is under a fold. */
export function TellHereView({ c, order, error, busy, notice, on }: TellHereProps) {
  const [fold, setFold] = useState(false);
  if (!c) return error ? <Unread what="Where you are told could not be read." details={error} retry={on.retry} /> : <Loading what="Reading where you are told" rows={2} />;
  const can = usable(c), spare = can.filter((x) => !order.includes(x)), where = (ch: string): string => c.available.find((x) => x.channel === ch)?.where ?? "";
  const same = order.length === c.channels.length && order.every((x, i) => x === c.channels[i]);
  return (
    <section className="lk-sect" aria-label="Where you are told">
      <h2>Where you are told</h2>
      {c.say ? <p className="lk-f2">{c.say}</p> : can.length === 0 ? <p className="lk-f2">{NO_SET_CHANNEL}</p> : (
        <>
          <p className="lk-f2">{order.length === 0 ? TELL_NOWHERE : "When Loki needs an answer from you, it tries these in this order and stops at the first one that takes it."}</p>
          {order.length > 0 ? <ReorderList label="Channels, in the order Loki tries them" items={order.map((ch) => ({ id: ch, label: ch, act: <Button small kind="plain" disabled={busy} aria-label={`Do not use ${ch}`} onClick={() => on.leave(ch)}>Leave out</Button> }))} onChange={on.reorder} /> : null}
          {spare.map((ch) => <p key={ch} className="lk-line"><span className="lk-grow">{ch} is set and not used.</span><Button small disabled={busy} aria-label={`Use ${ch}`} onClick={() => on.use(ch)}>Use it</Button></p>)}
          <div className="lk-acts"><Button kind="main" busy={busy} disabled={same} onClick={on.save}>Save</Button><Button disabled={busy} onClick={on.test}>Send a test notice</Button></div>
        </>
      )}
      <NoticeLines out={notice} />
      <Fold label="Where each is set, and what was sent to you" open={fold} onToggle={() => setFold(!fold)} />
      {fold ? (
        <>
          {can.some(where) ? <ul>{can.filter(where).map((ch) => <li key={ch}>{ch} is set by <code>{where(ch)}</code></li>)}</ul> : null}
          {c.record.length === 0 ? <p className="lk-f2">No notice has been sent to you yet.</p> : (
            <ul>{c.record.map((r, i) => <li key={`${r.question_key} ${r.channel} ${i}`}><b>{r.channel}</b>: {noticeWords[r.outcome]}, <Time at={r.at} />.{r.note ? ` ${dot(r.note)}` : ""}{r.stand_in ? " This was a test copy, not the real service." : ""}{r.run ? <> <a href={href.run(r.run.source_id, r.run.run_id)}>Open the run</a></> : null}</li>)}</ul>
          )}
        </>
      ) : null}
    </section>
  );
}

/** Loads the person's choice and keeps their edit until Save. */
export function TellHere() {
  const [c, setC] = useState<NoticeChoice | null>(null), [order, setOrder] = useState<string[]>([]), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<NoticeTest | null>(null);
  const { busy, run } = useDo();
  const take = (x: NoticeChoice): void => { setC(x); setOrder(x.channels.filter((ch) => x.available.some((a) => a.channel === ch && a.set && !a.off))); };
  const load = (): void => { getNoticeChoice().then((x) => { take(x); setError(null); }, (e: Error) => setError(plainScope(e.message))); };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps
  const on = {
    reorder: setOrder, use: (ch: string) => setOrder((o) => [...o, ch]), leave: (ch: string) => setOrder((o) => o.filter((x) => x !== ch)),
    save: () => void run(async () => { take(await putNoticeChoice(order)); return order.length === 0 ? "Saved. Loki tells you nowhere." : "Saved."; }),
    test: () => void run(async () => { const a = await testNotices(); setNotice(a); const sent = a.results.filter((n) => n.outcome === "delivered").length; return a.none_set ? "No test notice was sent." : sent === 0 ? "The test notice was not delivered. Each channel says why below." : sent === a.results.length ? "The test notice was delivered." : `The test notice was delivered on ${sent} of ${a.results.length} channels.`; }),
    retry: load,
  };
  return <TellHereView c={c} order={order} error={error} busy={busy} notice={notice} on={on} />;
}

// ---- the panel of one part ----
// The four statements of a part's result file, as the server sends them on its row; an older Hub sends none.
declare module "../api" { interface ConnectionRow extends Partial<Statements> {} }
export interface PartPanelProps { r: ConnectionRow; says: string | null; busy: boolean; on: { test: () => void; remove: () => void; restore: () => void; close: () => void } }
export function PartPanel({ r, says, busy, on }: PartPanelProps) {
  const [ask, setAsk] = useState(false), st = stateOf(r), can = r.actions, note = says ?? r.last_note;
  return (
    <SidePanel held title={r.title} onClose={on.close} label={`${r.title}, details`}>
      <p className="lk-line"><StateWord word={st.word} weight={st.weight} />{r.last_answered_at ? <span className="lk-f3">tested <Time at={r.last_answered_at} /></span> : null}</p>
      {note ? <p className="lk-f2">{dot(note)}</p> : null}
      <p>{r.can[0] ?? "What it does is not described yet."}</p>
      {r.can.length > 1 ? <ul>{r.can.slice(1).map((c) => <li key={c}>{c}</li>)}</ul> : null}
      {r.cannot.length ? <ul>{r.cannot.map((c) => <li key={c.call}>{c.call}: {c.why}</li>)}</ul> : null}
      <PartFacts part={r} />
      {r.stand_in ? <Note tone="warn" icon="alert">This is a test copy, not the real system.</Note> : r.mark === "stand-in" ? <Note tone="warn" icon="alert">So far it was tried on a test copy, not on the real system.</Note> : null}
      <FactList rail items={[["Where the key goes", r.key_where ?? "It needs no key"], ["Tried before release", r.mark_words || (r.mark === "real" ? "passed on the real system" : r.mark === "stand-in" ? "passed on a test copy" : "not run")], ["Ran against", r.against ?? "Nothing yet"], ["Checked", r.checked_at ? <Time key="c" at={r.checked_at} /> : "Not checked in this build"], ["Address", <code key="a">{r.id}</code>]]} />
      {r.kind === "model" ? <p className="lk-f2">To test one by its address, run: <code>loki doctor --model http://localhost:11434</code></p> : null}
      {r.remove_instead && !can.includes("remove") && !r.off ? <p className="lk-f2">{r.remove_instead}</p> : null}
      <div className="lk-acts">
        {can.includes("test") ? <Button kind="main" busy={busy} aria-label={`Test ${r.title}`} onClick={on.test}>Test</Button> : null}
        {can.includes("put_back") ? <Button kind="main" busy={busy} aria-label={`Put back ${r.title}`} onClick={on.restore}>Put back</Button> : null}
        {can.includes("remove") ? <Button kind="harm" disabled={busy} aria-label={`Remove ${r.title}`} onClick={() => setAsk(true)}>Remove</Button> : null}
      </div>
      {ask ? <ConfirmDialog title={`Remove ${r.title}?`} say={removeAsk(r)} verb="Remove it" busy={busy} onClose={() => setAsk(false)} onConfirm={() => { setAsk(false); on.remove(); }} /> : null}
    </SidePanel>
  );
}

// ---- the table ----
export interface ConnectionTableProps { data: Connections; open: string | null; busy: boolean; find: string; kind: string[]; state: string[]; on: { test: (r: ConnectionRow) => void; peek: (r: ConnectionRow) => void } }
export function ConnectionTable({ data, open, busy, find, kind, state, on }: ConnectionTableProps) {
  const q = find.trim().toLowerCase();
  const rows = data.rows.filter((r) => (!q || `${r.title} ${KIND_WORD[r.kind] ?? r.kind}`.toLowerCase().includes(q)) && (!kind.length || kind.includes(r.kind)) && (!state.length || state.includes(stateOf(r).word)));
  const act = (r: ConnectionRow): ReactNode => {
    const a = stateOf(r).action;
    return a ? <Button small kind={a === "Fix" ? "quiet" : "plain"} busy={busy && a === "Test"} aria-label={`${a} ${r.title}`} onClick={() => (a === "Test" ? on.test(r) : on.peek(r))}>{a}</Button> : null;
  };
  const cols: Column<ConnectionRow>[] = [
    { key: "name", label: "Name", cell: (r) => <span className="lk-line"><b className="lk-name lk-cut">{r.title}</b>{r.stand_in ? <Tag>Test copy</Tag> : null}</span> },
    { key: "kind", label: "Kind", from: 1280, w: 140, cell: (r) => KIND_WORD[r.kind] ?? r.kind },
    { key: "state", label: "State", w: 190, cell: (r) => { const s = stateOf(r); return <StateWord word={s.word} weight={s.weight} />; } },
    { key: "tested", label: "Last tested", w: 120, num: true, cell: (r) => (r.last_answered_at ? <Time at={r.last_answered_at} /> : null) },
    { key: "do", label: "", w: 110, num: true, cell: act },
  ];
  return (
    <DataTable label="Connections" columns={cols} rows={rows} rowId={(r) => r.id} openId={open} onPeek={on.peek} flush
      summary={(r) => { const s = stateOf(r); return { title: r.title, facts: `${KIND_WORD[r.kind] ?? r.kind}${r.last_answered_at ? `, tested ${ago(r.last_answered_at)}` : ""}`, right: <StateWord word={s.word} weight={s.weight} /> }; }}
      empty={<Empty icon="plug" title="No connection matches">Try fewer letters, or clear a filter.</Empty>} />
  );
}

const STATES = ["Connected", "Works on a test copy", "Nothing missing", "Not tested yet", "Failed", "Removed"];
/** The page: reads the list, and reads it again after every action. */
export function Connect() {
  const route = useRoute(), open = route.query?.["open"] ?? null;
  const [data, setData] = useState<Connections | null>(null);
  const [err, setErr] = useState<{ text: string; denied: boolean } | null>(null);
  const [says, setSays] = useState<Record<string, string>>({});
  // the search and filters are in the address, so a reload and a shared link keep them; own keys, because Runners below reads q and state
  const set = (q: Record<string, string | null>): void => setQuery({ ...route.query, ...q });
  const find = route.query?.["cq"] ?? "", kind = route.query?.["ckind"] ? [route.query["ckind"]] : [], state = route.query?.["cstate"] ? [route.query["cstate"]] : [];
  const setFind = (v: string): void => set({ cq: v || null }), setKind = (v: string[]): void => set({ ckind: v[0] ?? null }), setState = (v: string[]): void => set({ cstate: v[0] ?? null });
  const { busy, run } = useDo();
  const alive = useRef(true);
  const load = (): Promise<void> => getConnections().then((d) => { if (alive.current) { setData(d); setErr(null); } }).catch((e: Error) => { if (alive.current) setErr({ text: e instanceof HttpError && e.status === 403 ? plainScope(e.message) : "", denied: e instanceof HttpError && e.status === 403 }); });
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const then = (f: () => Promise<string>): void => void run(async () => { const t = await f(); await load(); return t; });
  const on = {
    test: (r: ConnectionRow) => then(async () => { const a = await testConnection(r); setSays((s) => ({ ...s, [r.id]: a.note })); return a.called === false ? `Nothing ${r.title} needs is missing here. It was not called.` : a.ok ? `${r.title} passed its test.` : `${r.title} did not pass its test.`; }),
    remove: (r: ConnectionRow) => then(async () => { await removeConnection(r); setSays((s) => ({ ...s, [r.id]: "Loki does not use it until you put it back." })); return `${r.title} is removed.`; }),
    restore: (r: ConnectionRow) => then(async () => { await restoreConnection(r); setSays((s) => ({ ...s, [r.id]: "Loki may use it again." })); return `${r.title} is back.`; }),
    all: () => then(async () => { const t = (data?.rows ?? []).filter((r) => r.actions.includes("test")); let ok = 0; for (const r of t) { try { const a = await testConnection(r); setSays((s) => ({ ...s, [r.id]: a.note })); if (a.ok) ok += 1; } catch { /* the row says it did not answer on the next read */ } } return `${ok} of ${t.length} passed their test.`; }),
  };
  if (err?.denied) return <Empty icon="lock" title="You may not set connections">{/only its owner/.test(err.text) ? SHARED_HUB : NOT_ALLOWED}</Empty>;
  const kinds = data ? data.groups.filter((g) => data.rows.some((r) => r.kind === g.kind)).map((g) => ({ value: g.kind, label: g.title })) : [];
  const openRow = data?.rows.find((r) => r.id === open) ?? null;
  const tests = (data?.rows ?? []).filter((r) => r.actions.includes("test")).length;
  const body = err ? <Unread what="The outside systems could not be read." details="Check the connection to this Hub and try again." retry={() => void load()} />
    : data === null ? <Loading what="Reading the outside systems this Hub uses" rows={4} />
    : data.rows.length === 0 ? <Empty icon="plug" title={NO_PARTS} action={<Button onClick={() => void load()}>Read again</Button>} />
    : <ConnectionTable data={data} open={open} busy={busy} find={find} kind={kind} state={state} on={{ test: on.test, peek: (r) => set({ open: r.id }) }} />;
  return (
    <>
      <div className="lk-line lk-outside"><div className="lk-grow"><h2 className="lk-h2">Outside systems</h2>{data ? <p className="lk-f2">{data.rows.length} outside system{data.rows.length === 1 ? "" : "s"}, {tests} you can test</p> : null}</div>{!err && tests > 0 ? <Button busy={busy} onClick={on.all}>Test all</Button> : null}</div>
      <FilterBar search={{ value: find, onChange: setFind, placeholder: "Search in list" }}
        filters={[{ key: "kind", label: "Kind", options: kinds, value: kind, onChange: setKind }, { key: "state", label: "State", options: STATES.map((s) => ({ value: s, label: s })), value: state, onChange: setState }]} />
      {body}
      {!err && data && data.groups.some((g) => g.kind === "notices") ? <TellHere /> : null}
      <ConnectDetails />
      {!err && openRow ? <PartPanel key={openRow.id} r={openRow} says={says[openRow.id] ?? null} busy={busy} on={{ test: () => on.test(openRow), remove: () => on.remove(openRow), restore: () => on.restore(openRow), close: () => set({ open: null }) }} /> : null}
    </>
  );
}

/** Shown to anyone who opens #settings/connections and may not change connections: one sentence and a way back. */
export const ConnectNotAllowed = () => <Empty icon="lock" title="You may not set connections" action={<Button href={href.settings("hub")}>Go to This Hub</Button>}>{NOT_ALLOWED}</Empty>;
