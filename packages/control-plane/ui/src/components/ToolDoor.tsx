// Company tools in the Hub: the servers, an allow or refuse choice for each tool, where the key lives, and the calls of one run. New file: no
// part shows a customer's tool server. Buttons come from the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { forgetToolKey, getToolCalls, getTools, removeTool, restoreTool, saveTool, setToolRule, testTool, type ToolCallsAnswer, type ToolsAnswer } from "../lib/tools";
import { Button, ConfirmDialog, Segmented, TextField, CopyButton, Tip } from "./Controls";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";
import { DataTable } from "./Table";

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const otherHost = (address: string): string | null => {
  try { const u = new URL(address); return u.hostname === "localhost" || u.hostname === "[::1]" || /^127\./.test(u.hostname) ? null : u.host; } catch { return null; }
};

export function ToolDoor() {
  const [data, setData] = useState<ToolsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(""), [address, setAddress] = useState(""), [key, setKey] = useState(""), [keyRef, setKeyRef] = useState("");
  const [ask, setAsk] = useState<string | null>(null);
  const run = useCallback(async (f: () => Promise<ToolsAnswer>): Promise<boolean> => {
    setBusy(true);
    try { setData(await f()); setError(null); return true; } catch (e) { setError(words(e)); return false; } finally { setBusy(false); }
  }, []);
  useEffect(() => { void run(getTools); }, [run]);

  const save = async (yes: boolean): Promise<void> => {
    const host = otherHost(address);
    if (host && !yes) { setAsk(host); return; }
    setAsk(null);
    if (await run(() => saveTool({ name, address, key_ref: keyRef || null, ...(key ? { key } : {}), ...(yes ? { yes } : {}) }))) { setName(""); setAddress(""); setKey(""); setKeyRef(""); }
  };

  if (!data) return error ? <Unread what="The company tools could not be read." details={error} retry={() => void run(getTools)} /> : <Loading what="Loading company tools" />;
  const change = data.can.change;
  return (
    <section className="lk-blocks" data-testid="tool-door">
      <p className="lk-f2">{data.say}</p>
      {error ? <Note tone="bad">{error}</Note> : null}
      {data.servers.length === 0 ? <Empty small title="No tool server">Add one below. Its key stays with the Hub.</Empty> : null}
      {data.servers.map((s) => (
        <div key={s.id} className="lk-block" data-testid="tool-server">
          <h3>{s.name}</h3>
          <p className="lk-f3 lk-sm" data-testid="tool-mark">{plainTimes(s.mark)}</p>
          <p className="lk-f2 lk-sm"><span className="lk-long">{s.address}</span> <CopyButton text={s.address} small what={`the address of ${s.name}`} /> {s.key_kept ? "Its key is kept on the Hub." : s.key_ref ? `Key from the environment variable ${s.key_ref.replace(/^env:/, "")}.` : "No key."} {s.calls_7d} calls in 7 days.{s.last_test ? ` ${plainTimes(s.last_test)}` : ""}</p>
          {s.removed ? (change ? <Button small busy={busy} onClick={() => void run(() => restoreTool(s.id))}>Restore</Button> : <p className="lk-f3">Removed</p>) : (
            <>
              {s.tools.map((t) => (
                <div key={t.name} className="lk-line">
                  {t.description ? <Tip text={t.description}><span className="lk-long">{t.name}</span></Tip> : <span className="lk-long">{t.name}</span>}
                  {change
                    ? <Segmented label={`Rule for ${t.name}`} value={t.rule} options={[{ value: "allow", label: "Allow" }, { value: "refuse", label: "Refuse" }]} onChange={(v) => void run(() => setToolRule(s.id, t.name, v as "allow" | "refuse"))} />
                    : <span className="lk-f3">{t.rule === "allow" ? "Allowed" : "Refused"}</span>}
                </div>
              ))}
              {change ? <div className="lk-line"><Button small busy={busy} onClick={() => void run(() => testTool(s.id))}>Test</Button>{s.key_kept ? <Button small busy={busy} onClick={() => void run(() => forgetToolKey(s.id))}>Forget the key</Button> : null}<Button small kind="harm" busy={busy} onClick={() => void run(() => removeTool(s.id))}>Remove</Button></div> : null}
            </>
          )}
        </div>
      ))}
      {change ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); void save(false); }}>
          <TextField kind="name" label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField kind="url" label="Address" value={address} onChange={(e) => setAddress(e.target.value)} help="The server's address. A server on another host is named before it is saved." />
          <TextField kind="secret" label="Key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} help="Leave it empty when the server needs none. It is kept on this Hub and never shown again." />
          <details><summary>Read the key from an environment variable instead</summary>
            <TextField kind="code" label="Environment variable" value={keyRef} disabled={!!key} onChange={(e) => setKeyRef(e.target.value)} help="Its name, never the key itself." />
          </details>
          <Button type="submit" kind="main" busy={busy} disabled={!name || !address}>Add server</Button>
        </form>
      ) : null}
      {ask ? <ConfirmDialog title="Another host" say={`This server is on ${ask}. Calls and the key go there.`} verb="Save" busy={busy} onClose={() => setAsk(null)} onConfirm={() => void save(true)} /> : null}
    </section>
  );
}

export function ToolCalls({ runId }: { runId: string }) {
  const [data, setData] = useState<ToolCallsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    getToolCalls(runId).then((d) => { if (live) setData(d); }, (e) => { if (live) setError(words(e)); });
    return () => { live = false; };
  }, [runId]);
  // the switch is off or this viewer may not read: the run page stays as it was
  if (error) return /turned off/.test(error) ? null : <Unread what="The tool calls could not be read." details={error} />;
  if (!data) return <Loading what="Loading tool calls" rows={1} />;
  if (!data.calls.length) return <section className="lk-sect"><h2>Tool calls</h2><p className="lk-f3 lk-sm">{data.say}</p></section>;
  return (
    <section className="lk-sect"><h2>Tool calls</h2><DataTable label="Tool calls" rows={data.calls} rowId={(r) => r.id} columns={[
      { key: "tool", label: "Tool", cell: (r) => `${r.server}: ${r.tool}` },
      { key: "outcome", label: "Outcome", w: 200, cell: (r) => r.outcome === "allowed" ? "Answered"
        : r.outcome === "refused" ? "Held by tool policy. Check its Allow or Refuse rule."
          : r.outcome === "failed" && r.ms === null ? "No reply recorded. Check the connection and the run."
            : r.outcome === "failed" ? "The tool call failed." : "Outcome unknown" },
      { key: "ms", label: "Time taken", w: 100, num: true, cell: (r) => (r.ms === null ? "" : `${r.ms} ms`) },
      { key: "at", label: "When", w: 100, cell: (r) => <Time at={r.at} /> },
    ]} /></section>
  );
}
