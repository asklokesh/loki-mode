// Company tools in the Hub: one table of the connections and their state, adding one from the catalog or by address, a panel per connection with its
// read and write tools, and the calls of one run. Buttons come from the server's `can`. A tool not known to be read only counts as a write.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { HttpError } from "../api";
import { useRoute } from "../lib/router";
import { chooseStatusTool, decideToolCall, forgetToolKey, getToolCalls, getTools, removeTool, restoreTool, saveTool, setToolRule, setToolUses, signInTool, testTool, type CatalogRow, type ToolCallsAnswer, type ToolRow, type ToolSave, type ToolsAnswer, type ToolServerRow, type ToolState, type ToolUses, type ToolVerdict } from "../lib/tools";
import { Button, ConfirmDialog, Field, Segmented, Select, SidePanel, Switch, TextField, CopyButton, Tip } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { DataTable, FilterBar } from "./Table";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const otherHost = (address: string): string | null => {
  try { const u = new URL(address); return u.hostname === "localhost" || u.hostname === "[::1]" || /^127\./.test(u.hostname) ? null : u.host; } catch { return null; }
};

const STATE: Record<ToolState, { word: string; weight?: Weight }> = {
  working: { word: "Working" }, not_signed_in: { word: "Not signed in", weight: "look" }, not_approved: { word: "Not approved", weight: "look" },
  not_reachable: { word: "Not reachable", weight: "look" }, not_tested: { word: "Not tested yet", weight: "quiet" },
};
const stateOf = (s: ToolServerRow): { word: string; weight?: Weight } => (s.removed ? { word: "Removed", weight: "quiet" } : STATE[s.state] ?? { word: "Unknown", weight: "quiet" });
const sentence = (s: ToolServerRow): string => (s.removed || s.state === "working" ? "" : s.do ?? "");

interface Ask { say: string; go: () => void }

const UNSURE = "Sent, no answer came back. It may or may not have happened. It is not sent again until a person says.";
/** A call with no answer time may still be on its way, so it is not said to have come back empty. */
const NO_ANSWER_YET = "No answer is recorded yet. It may or may not have happened. It is not sent again until a person says.";
type Call = ToolCallsAnswer["calls"][number];
const VERDICT: Record<ToolVerdict, { verb: string; say: string }> = {
  done: { verb: "It happened", say: "The call is recorded as done. It is never sent again." },
  not_done: { verb: "It did not happen", say: "The call is recorded as not done. The same call may be sent again." },
};
/** A call with no answer time that a person frees may still arrive; one recorded as done with none was never answered. */
export const verdictSay = (verdict: ToolVerdict, ms: number | null): string => verdict === "not_done" && ms === null ? `No end of this send is recorded, so it may still arrive. Check the service first. ${VERDICT.not_done.say}` : VERDICT[verdict].say;
export const answeredWords = (ms: number | null): string => (ms === null ? "Recorded as done. No answer was recorded." : "Answered");
/** The calls of one run, or of every run, and a person's word on an unsure one. After any answer the calls are read again. */
function useCalls(runId: string | undefined) {
  const [data, setData] = useState<ToolCallsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ call: Call; verdict: ToolVerdict } | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback((live: () => boolean = () => true) => getToolCalls(runId).then((d) => { if (live()) { setData(d); setError(null); } }, (e) => { if (live()) setError(words(e)); }), [runId]);
  useEffect(() => {
    let live = true;
    setData(null); setError(null); setSaid(null); setAsk(null);
    void read(() => live);
    return () => { live = false; };
  }, [read]);
  const decide = async (): Promise<void> => {
    if (!ask) return;
    setBusy(true);
    try { setSaid((await decideToolCall(ask.call.id, ask.verdict, ask.verdict === "not_done" && ask.call.ms === null)).say); } catch (e) { setSaid(words(e)); }
    await read();
    setAsk(null); setBusy(false);
  };
  const buttons = (r: Call): ReactNode => r.outcome === "unsure" && data?.can?.decide === true ? (
    <span className="lk-acts">{(["done", "not_done"] as const).map((v) => <Button key={v} small aria-label={`${VERDICT[v].verb}: ${r.server}: ${r.tool}`} disabled={busy} onClick={() => setAsk({ call: r, verdict: v })}>{VERDICT[v].verb}</Button>)}</span>
  ) : null;
  const dialog: ReactNode = <>
    {said ? <p className="lk-f2" role="status">{said}</p> : null}
    {ask ? <ConfirmDialog title={`${VERDICT[ask.verdict].verb}: ${ask.call.server}: ${ask.call.tool}`} say={verdictSay(ask.verdict, ask.call.ms)} verb={VERDICT[ask.verdict].verb} busy={busy} onClose={() => setAsk(null)} onConfirm={() => void decide()} /> : null}
  </>;
  return { data, error, buttons, dialog };
}

/** The unsure calls of every run. Nothing is drawn when none waits, or when the Hub does not say. */
function WaitingCalls() {
  return <WaitingList {...useCalls(undefined)} />;
}

export function WaitingList({ data, error, buttons, dialog }: ReturnType<typeof useCalls>) {
  const rows = data?.calls.filter((r) => r.outcome === "unsure") ?? [], waiting = data?.waiting ?? 0;
  // a read that failed is said: it is not the same as nothing waiting, and older rows are not offered for a word
  if (error) return /turned off/.test(error) ? null : <><Unread what="The calls waiting for your word could not be read." details={error} />{dialog}</>;
  if (!data?.can || waiting <= 0) return <>{dialog}</>;
  return (
    <div className="lk-blocks" data-testid="tool-waiting">
      <h3>Calls that need your word</h3>
      <p className="lk-f2">{rows.some((r) => r.ms === null) ? NO_ANSWER_YET : UNSURE}</p>
      {rows.map((r) => <div key={r.id} className="lk-line"><span className="lk-long">{r.server}: {r.tool}</span> <Time at={r.at} />{buttons(r)}</div>)}
      {waiting > rows.length ? <p className="lk-f3">{waiting - rows.length} more are waiting.</p> : null}
      {dialog}
    </div>
  );
}

export function ToolDoor() {
  const [data, setData] = useState<ToolsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  // the vendor's page sends the browser back here with how the sign-in went
  const back = useRoute().query;
  const run = useCallback(async (f: () => Promise<ToolsAnswer>): Promise<boolean> => {
    setBusy(true);
    try { setData(await f()); setError(null); return true; } catch (e) { setError(words(e)); return false; } finally { setBusy(false); }
  }, []);
  useEffect(() => { void run(getTools); }, [run]);
  // a sign-in finishes in another tab: read again when this one is looked at
  useEffect(() => {
    const again = (): void => { getTools().then(setData, () => undefined); };
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);

  // the tab is opened by the press itself, before any wait, or a browser blocks it
  const tab = (): Window | null => { const w = window.open("about:blank", "_blank"); if (w) w.opener = null; return w; };
  const signIn = async (id: string, w: Window | null): Promise<void> => {
    setBusy(true); setLink(null);
    try {
      const a = await signInTool(id);
      if (!/^https?:\/\//i.test(a.open)) throw new Error("The Hub did not answer with a web address to sign in at.");
      if (w) w.location.href = a.open; else setLink(a.open);
      setError(null);
    } catch (e) { w?.close(); setError(words(e)); } finally { setBusy(false); }
  };
  /** Saves; another host is named and asked about first. With a sign-in, its tab opens for the connection that was made. */
  const save = async (b: ToolSave, sign: boolean, done: () => void): Promise<void> => {
    const w = sign ? tab() : null, before = new Set(data?.servers.map((s) => s.id));
    setBusy(true); setAsk(null);
    try {
      const d = await saveTool(b);
      setData(d); setError(null); done();
      if (!sign) return;
      const made = d.servers.find((s) => !before.has(s.id));
      if (made) await signIn(made.id, w); else w?.close();
    } catch (e) {
      w?.close();
      if (e instanceof HttpError && e.code === "confirm_host") setAsk({ say: e.message, go: () => void save({ ...b, yes: true }, sign, done) });
      else setError(words(e));
    } finally { setBusy(false); }
  };

  if (!data) return error ? <Unread what="The company tools could not be read." details={error} retry={() => void run(getTools)} /> : <Loading what="Loading company tools" />;
  const change = data.can.change;
  const act = (s: ToolServerRow): ReactNode => {
    if (!change) return null;
    const what = s.removed ? "Restore" : s.state === "not_signed_in" && s.catalog ? "Sign in" : "Test";
    return <Button small busy={busy} aria-label={`${what} ${s.name}`} onClick={() => (what === "Sign in" ? void signIn(s.id, tab()) : void run(() => (what === "Test" ? testTool(s.id) : restoreTool(s.id))))}>{what}</Button>;
  };
  const shown = data.servers.find((s) => s.id === open) ?? null;
  // said on the page and in the open panel, which covers the page on a phone
  const signed = back?.["sign_in"] === "done" ? <p className="lk-f2" role="status">Signed in to {back["server"] ?? "the tool"}. Press Test to list its tools.</p>
    : back?.["sign_in"] === "failed" ? <Note tone="bad">{back["why"] ?? "The sign-in did not work. Start it again."}</Note> : null;
  const said = <>{error ? <Note tone="bad">{error}</Note> : null}{link ? <p className="lk-f2"><a href={link} target="_blank" rel="noreferrer">Open the sign-in page</a></p> : null}</>;
  return (
    <section className="lk-blocks" data-testid="tool-door">
      <p className="lk-f2">{data.say}</p>
      {signed}
      {said}
      <WaitingCalls />
      <DataTable label="Tool connections" rows={data.servers} rowId={(s) => s.id} openId={open} onPeek={(s) => setOpen(s.id)} wrap
        columns={[
          { key: "name", label: "Name", cell: (s) => <span><Button kind="plain" small className="lk-tap lk-name lk-long" onClick={() => setOpen(s.id)}>{s.name}</Button>{sentence(s) ? <><br /><span className="lk-f3 lk-sm">{sentence(s)}</span></> : null}</span> },
          { key: "state", label: "State", w: 160, cell: (s) => { const t = stateOf(s); return <StateWord word={t.word} weight={t.weight} />; } },
          { key: "calls", label: "Calls in 7 days", w: 130, num: true, cell: (s) => s.calls_7d },
          { key: "act", label: "", w: 110, num: true, cell: act },
        ]}
        summary={(s) => { const t = stateOf(s); return { title: s.name, facts: sentence(s) || `${s.calls_7d} calls in 7 days`, right: <StateWord word={t.word} weight={t.weight} /> }; }}
        empty={<Empty small title="No tool server">{change ? "Add one below. Its key stays with the Hub." : "An admin adds one."}</Empty>} />
      {shown ? <ToolPanel key={shown.id} s={shown} change={change} busy={busy} act={act(shown)} said={said} run={run} onClose={() => setOpen(null)} /> : null}
      {change ? <AddTool catalog={data.catalog ?? []} busy={busy} save={save} /> : null}
      {ask ? <ConfirmDialog title="Another host" say={ask.say} verb="Save" busy={busy} onClose={() => setAsk(null)} onConfirm={ask.go} /> : null}
    </section>
  );
}

function AddTool({ catalog, busy, save }: { catalog: CatalogRow[]; busy: boolean; save: (b: ToolSave, sign: boolean, done: () => void) => Promise<void> }) {
  const [find, setFind] = useState(""), [pick, setPick] = useState<string | null>(null), [typed, setTyped] = useState<Record<string, string>>({});
  const [name, setName] = useState(""), [address, setAddress] = useState(""), [key, setKey] = useState(""), [keyRef, setKeyRef] = useState("");
  const [ask, setAsk] = useState<string | null>(null);
  const q = find.trim().toLowerCase();
  const rows = catalog.filter((r) => !q || r.title.toLowerCase().includes(q));
  const row = catalog.find((r) => r.id === pick) ?? null;
  const pasted = !!row && row.client.includes("pasted");
  // one list for every box the chosen row asks for; a name that starts with a colon is not one of the row's own fields
  const boxes = row ? [
    ...row.fields.map((f) => ({ ...f, secret: false, need: true })),
    ...(pasted ? [{ name: ":id", label: "Client id", secret: false, need: row.client.length === 1 && !typed[":key"] }, { name: ":secret", label: "Client secret", secret: true, need: false }] : []),
    // the row's `key` is the header word sent before it, not a name for the box; left empty, the person signs in
    ...(row.key ? [{ name: ":key", label: "Access key", secret: true, need: false }] : []),
  ] : [];
  // the Hub takes a key or a client, never both
  const keyed = !!row?.key && !!typed[":key"];
  const add = (): void => {
    if (!row) return;
    void save({
      catalog: row.id, fields: Object.fromEntries(row.fields.map((f) => [f.name, typed[f.name] ?? ""])),
      ...(keyed ? { key: typed[":key"] } : {}),
      ...(!keyed && pasted && typed[":id"] ? { client_id: typed[":id"] } : {}), ...(!keyed && pasted && typed[":secret"] ? { client_secret: typed[":secret"] } : {}),
    }, !keyed, () => { setPick(null); setTyped({}); });
  };
  const own = (yes: boolean): void => {
    const host = otherHost(address);
    if (host && !yes) { setAsk(host); return; }
    setAsk(null);
    void save({ name, address, key_ref: keyRef || null, ...(key ? { key } : {}), ...(yes ? { yes } : {}) }, false, () => { setName(""); setAddress(""); setKey(""); setKeyRef(""); });
  };
  return (
    <div className="lk-blocks">
      {catalog.length ? (
        <>
          <h3>Add a tool</h3>
          <FilterBar filters={[]} search={{ value: find, onChange: setFind, placeholder: "Filter tools" }} />
          <div className="lk-acts">{rows.map((r) => <Button key={r.id} small active={r.id === pick} aria-pressed={r.id === pick} onClick={() => { setPick(r.id); setTyped({}); }}>{r.title}</Button>)}</div>
          {rows.length === 0 ? <p className="lk-f3">No tool matches.</p> : null}
        </>
      ) : null}
      {row ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); add(); }}>
          {row.approve ? <p className="lk-f2">{row.approve}</p> : null}
          {row.notes.map((n) => <p key={n} className="lk-f2">{n}</p>)}
          <p className="lk-f2">{row.unattended.say}</p>
          {boxes.map((b) => <TextField key={`${row.id} ${b.name}`} kind={b.secret ? "secret" : "code"} type={b.secret ? "password" : "text"} autoComplete="off" label={b.label} value={typed[b.name] ?? ""} onChange={(e) => { const v = e.target.value; setTyped((t) => ({ ...t, [b.name]: v })); }} />)}
          <Button type="submit" kind="main" busy={busy} disabled={boxes.some((b) => b.need && !typed[b.name])}>{keyed ? "Add" : "Sign in"}</Button>
        </form>
      ) : null}
      <details>
        <summary>Your own server</summary>
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); own(false); }}>
          <TextField kind="name" label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField kind="url" label="Address" value={address} onChange={(e) => setAddress(e.target.value)} help="The server's address. A server on another host is named before it is saved." />
          <TextField kind="secret" label="Key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} help="Leave it empty when the server needs none. It is kept on this Hub and never shown again." />
          <details><summary>Read the key from an environment variable instead</summary>
            <TextField kind="code" label="Environment variable" value={keyRef} disabled={!!key} onChange={(e) => setKeyRef(e.target.value)} help="Its name, never the key itself." />
          </details>
          <Button type="submit" kind="main" busy={busy} disabled={!name || !address}>Add server</Button>
        </form>
      </details>
      {ask ? <ConfirmDialog title="Another host" say={`This server is on ${ask}. Calls and the key go there.`} verb="Save" busy={busy} onClose={() => setAsk(null)} onConfirm={() => own(true)} /> : null}
    </div>
  );
}

function ToolPanel({ s, change, busy, act, said, run, onClose }: { s: ToolServerRow; change: boolean; busy: boolean; act: ReactNode; said: ReactNode; run: (f: () => Promise<ToolsAnswer>) => Promise<boolean>; onClose: () => void }) {
  const writes = s.writes === true, state = stateOf(s), edit = change && !s.removed;
  const [noStatus, setNoStatus] = useState(false);
  const askWith = (t: ToolRow, status: string | null): void => void run(() => chooseStatusTool(s.id, t.name, status).catch((e: unknown) => {
    if (e instanceof HttpError && e.code === "not_available") { setNoStatus(true); throw new Error("Not available on this Hub yet"); }
    throw e;
  }));
  const tool = (t: ToolRow): ReactNode => {
    const blocked = t.read_only !== true && !writes;
    return (
      <div key={t.name}>
        <div className="lk-line">
          {t.description ? <Tip text={t.description}><span className="lk-long">{t.name}</span></Tip> : <span className="lk-long">{t.name}</span>}
          {edit ? (
            <fieldset disabled={blocked || busy} style={{ border: 0, padding: 0, margin: 0 }}>
              <Segmented label={`Rule for ${t.name}`} value={blocked ? "refuse" : t.rule} options={[{ value: "allow", label: "Allow" }, { value: "refuse", label: "Refuse" }]} onChange={(v) => void run(() => setToolRule(s.id, { tool: t.name, rule: v as "allow" | "refuse" }))} />
            </fieldset>
          ) : <span className="lk-f3">{t.rule === "allow" && !blocked ? "Allowed" : "Refused"}</span>}
        </div>
        {edit && t.read_only !== true && t.status_tool !== undefined ? (
          <Field label="Ask this tool what happened" help={noStatus ? "Not available on this Hub yet" : undefined}>{(f) => <Select id={f.id} label={`Ask this tool what happened to ${t.name}`} value={t.status_tool ?? ""} disabled={noStatus || busy || blocked || (t.held !== null && t.held !== undefined)}
            options={[{ value: "", label: "None" }, ...s.tools.filter((o) => o.name !== t.name).map((o) => ({ value: o.name, label: o.name }))]} onChange={(x) => askWith(t, x || null)} />}</Field>
        ) : null}
        {t.held !== null && t.held !== undefined ? (
          <Note tone="warn" icon="alert">
            This tool's description changed. Before: {t.description || "none"}. Now: {t.held || "none"}.
            {edit ? <> <Button small busy={busy} aria-label={`I have looked at ${t.name}`} onClick={() => void run(() => setToolRule(s.id, { tool: t.name, seen: t.held_mark ?? "" }))}>I have looked</Button></> : null}
          </Note>
        ) : null}
      </div>
    );
  };
  const reads = s.tools.filter((t) => t.read_only === true), others = s.tools.filter((t) => t.read_only !== true);
  return (
    <SidePanel title={s.name} onClose={onClose} label={`${s.name}, details`}>
      <p className="lk-line"><StateWord word={state.word} weight={state.weight} /></p>
      {sentence(s) ? <p className="lk-f2">{sentence(s)}</p> : null}
      {said}
      {s.mark ? <p className="lk-f3 lk-sm" data-testid="tool-mark">{plainTimes(s.mark)}</p> : null}
      <p className="lk-f2 lk-sm"><span className="lk-long">{s.address}</span> <CopyButton text={s.address} small what={`the address of ${s.name}`} /> {s.key_kept ? "Its key is kept on the Hub." : s.key_ref ? `Key from the environment variable ${s.key_ref.replace(/^env:/, "")}.` : ""}{s.last_test ? ` ${plainTimes(s.last_test)}` : ""}</p>
      <h3>Reads</h3>
      {reads.length ? reads.map(tool) : <p className="lk-f3">None listed.</p>}
      <h3>Writes</h3>
      <p className="lk-line">{edit ? <Switch label="Writes" checked={writes} disabled={busy} onChange={(v) => void run(() => setToolRule(s.id, { writes: v }))} /> : null}<span className="lk-f2">{writes ? "Writes are on." : "Writes are off. No write tool is allowed."}</span></p>
      {others.map(tool)}
      {edit ? <ToolUsesForm s={s} writes={writes} busy={busy} run={run} /> : null}
      {change && !s.removed && (s.key_kept || s.signed_in) ? <p className="lk-f3 lk-sm">Forget deletes what the Hub keeps to sign in. Runs then stop using this tool, and no note is written to it, until someone signs in or adds a key again.</p> : null}
      {change ? (
        <div className="lk-acts">
          {act}
          {/* the row offers Sign in there, and a server with a corrected key still has to be tested */}
          {!s.removed && s.state === "not_signed_in" && s.catalog ? <Button busy={busy} aria-label={`Test ${s.name}`} onClick={() => void run(() => testTool(s.id))}>Test</Button> : null}
          {s.removed ? null : <>{s.key_kept || s.signed_in ? <Button busy={busy} onClick={() => void run(() => forgetToolKey(s.id))}>{s.key_kept ? "Forget the key" : "Forget the sign-in"}</Button> : null}<Button kind="harm" busy={busy} onClick={() => void run(() => removeTool(s.id))}>Remove</Button></>}
        </div>
      ) : null}
    </SidePanel>
  );
}

function ToolUsesForm({ s, writes, busy, run }: { s: ToolServerRow; writes: boolean; busy: boolean; run: (f: () => Promise<ToolsAnswer>) => Promise<boolean> }) {
  // the Hub keeps the uses as JSON text and may answer it as it is
  const u = typeof s.uses === "string" ? (JSON.parse(s.uses) as ToolUses) : s.uses;
  const [v, setV] = useState({ prefix: u?.prefix ?? "", read: u?.read.tool ?? "", arg: u?.read.arg ?? "", write: u?.write?.tool ?? "", link: u?.write?.link_arg ?? "", text: u?.write?.text_arg ?? "" });
  const box = (k: keyof typeof v, label: string, off = false): ReactNode => <TextField kind="code" label={label} value={v[k]} disabled={off} onChange={(e) => { const x = e.target.value; setV((o) => ({ ...o, [k]: x })); }} />;
  const choose = (k: "read" | "write", label: string, tools: ToolRow[], off = false, none: string[] = []): ReactNode => (
    <Field label={label}>{(f) => <Select id={f.id} label={label} value={v[k]} disabled={off} options={[...none.map((n) => ({ value: "", label: n })), ...tools.map((t) => ({ value: t.name, label: t.name }))]} onChange={(x) => setV((o) => ({ ...o, [k]: x }))} />}</Field>
  );
  const whole = !!v.prefix && !!v.read && !!v.arg && (!v.write || (!!v.link && !!v.text));
  return (
    <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); void run(() => setToolUses(s.id, { prefix: v.prefix, read: { tool: v.read, arg: v.arg }, write: v.write ? { tool: v.write, link_arg: v.link, text_arg: v.text } : null })); }}>
      <h3>Use for goals and notes</h3>
      {box("prefix", "Link prefix")}
      {choose("read", "Read tool", s.tools.filter((t) => t.read_only === true))}
      {box("arg", "Read tool argument")}
      {writes ? null : <p className="lk-f3 lk-sm">Turn Writes on to choose where notes are written.</p>}
      {choose("write", "Write tool", s.tools.filter((t) => t.read_only !== true && (writes || t.name === v.write)), !writes && !v.write, ["None"])}
      {box("link", "Write argument for the link", !writes || !v.write)}
      {box("text", "Write argument for the text", !writes || !v.write)}
      <Button type="submit" busy={busy} disabled={!whole}>Save</Button>
    </form>
  );
}

export function ToolCalls({ runId }: { runId: string }) {
  return <RunCalls key={runId} runId={runId} />; // an answer for the run before never lands on this one
}

function RunCalls({ runId }: { runId: string }) {
  return <CallsTable {...useCalls(runId)} />;
}

export function CallsTable({ data, error, buttons, dialog }: ReturnType<typeof useCalls>) {
  // the switch is off or this viewer may not read: the run page stays as it was
  if (error) return /turned off/.test(error) ? null : <><Unread what="The tool calls could not be read." details={error} />{dialog}</>;
  if (!data) return <Loading what="Loading tool calls" rows={1} />;
  if (!data.calls.length) return <section className="lk-sect"><h2>Tool calls</h2><p className="lk-f3 lk-sm">{data.say}</p></section>;
  return (
    <section className="lk-sect"><h2>Tool calls</h2><DataTable label="Tool calls" rows={data.calls} rowId={(r) => r.id} columns={[
      { key: "tool", label: "Tool", cell: (r) => `${r.server}: ${r.tool}` },
      { key: "outcome", label: "Outcome", w: 200, cell: (r) => r.outcome === "allowed" ? answeredWords(r.ms)
        : r.outcome === "refused" ? "Held by tool policy. Check its Allow or Refuse rule."
          : r.outcome === "unsure" ? <>{r.ms === null ? NO_ANSWER_YET : UNSURE}{buttons(r)}</>
          : r.outcome === "failed" && r.ms === null ? "No reply recorded. Check the connection and the run."
            : r.outcome === "failed" ? "The tool call failed." : "Outcome unknown" },
      { key: "ms", label: "Time taken", w: 100, num: true, cell: (r) => (r.ms === null ? "" : `${r.ms} ms`) },
      { key: "at", label: "When", w: 100, cell: (r) => <Time at={r.at} /> },
    ]} />{dialog}</section>
  );
}
