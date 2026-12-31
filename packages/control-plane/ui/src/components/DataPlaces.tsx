// "Where data goes": the region the records are pinned to, the places code is sent to and the places audit records are sent to, on one screen. No other screen file owns these:
// the region pin and the audit streams had commands only. Each part reads alone and fails alone; the server refuses whoever may not.
import { useState, type ReactNode } from "react";
import { get, getEndpoints, sendJson, setEndpoint, type AllowedEndpoint } from "../api";
import { Endpoints, useDo } from "./Admin";
import { Button, ConfirmDialog, TextField } from "./Controls";
import { useRead, type Err } from "./Org";
import { Loading, Note, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

interface ModelUse { provider: string | null; model: string | null; runs: number; last_started_at: string | null }
interface Places { org: string; store: { says: string; hub_region: string | null; pin: string | null; refusal: string | null }; models: ModelUse[] }
interface Stream { id: string; org: string | null; url: string; secret: string | null; auth_header: string | null; last_ok_at: string | null; failures: number; last_error: string | null; next_try_at: string | null }
type Read<T> = { data: T | null; err: Err | null; again: () => void };

const orgQs = (org: string | undefined): string => (org ? `?org=${encodeURIComponent(org)}` : "");
const getStreams = (org: string | undefined): Promise<Stream[]> => get<{ streams: Stream[] }>(`/v1/audit/streams${orgQs(org)}`).then((r) => r.streams);
const streamPath = (id: string, org: string | undefined): string => `/v1/audit/streams/${encodeURIComponent(id)}${orgQs(org)}`;

function Reading<T>({ read, what, draw }: { read: Read<T>; what: string; draw: (d: T) => ReactNode }) {
  if (read.err) return <Unread what={`${what[0]!.toUpperCase()}${what.slice(1)} could not be read. ${read.err.message ?? ""}`} retry={read.again} details={read.err.message} />;
  return read.data === null ? <Loading what={`Reading ${what}`} rows={2} /> : draw(read.data);
}

function Records({ places, org, owner }: { places: Read<Places>; org: string | undefined; owner: boolean }) {
  const [region, setRegion] = useState(""), [ask, setAsk] = useState<{ region: string | null } | null>(null);
  const { busy, run } = useDo();
  const save = (to: string | null): void => void run(async () => {
    await sendJson("PUT", `/v1/org/region${orgQs(org)}`, { region: to });
    setAsk(null); setRegion(""); places.again();
    return to === null ? "The pin is taken away." : `Pinned to ${to}.`;
  });
  return (
    <section className="lk-sect" aria-label="Records">
      <h3>Records</h3>
      <Reading read={places} what="where the records are kept" draw={({ store }) => (
        <>
          <p>{store.says}</p>
          <p className="lk-f2">{store.hub_region === null ? "This Hub does not say where it is (LOKI_HUB_REGION)" : `This Hub's region: ${store.hub_region}`}</p>
          <p className="lk-f2">{store.pin === null ? "Not pinned" : `Pinned to ${store.pin}`}</p>
          {store.refusal ? <Note tone="warn">{store.refusal}</Note> : null}
          {owner ? (
            <form className="lk-line" onSubmit={(e) => { e.preventDefault(); if (region.trim() && !busy) setAsk({ region: region.trim() }); }}>
              <TextField kind="code" label="Region" value={region} autoComplete="off" onChange={(e) => setRegion(e.target.value)} width="m" />
              <Button type="submit" disabled={busy || !region.trim()}>Pin</Button>
              <Button kind="plain" disabled={busy || store.pin === null} onClick={() => setAsk({ region: null })}>Take the pin away</Button>
            </form>
          ) : null}
          {owner && ask ? <ConfirmDialog
            title={ask.region === null ? "Take the pin away?" : `Pin the records to ${ask.region}?`}
            say={ask.region === null
              ? "A Hub elsewhere then no longer refuses new records and work for this organisation. What is stored stays where it is."
              : `A Hub elsewhere then refuses new records and work for this organisation.${store.hub_region === null ? " This Hub does not say where it is, so it refuses them too, at once." : ""} What is stored stays where it is.`}
            verb={ask.region === null ? "Take the pin away" : "Pin"} busy={busy} onClose={() => setAsk(null)} onConfirm={() => save(ask.region)} /> : null}
        </>
      )} />
    </section>
  );
}

function Models({ models }: { models: ModelUse[] }) {
  const known = (v: string | null): string => v ?? "not recorded";
  const last = (m: ModelUse) => (m.last_started_at === null ? "not recorded" : <Time at={m.last_started_at} />);
  const cols: Column<ModelUse>[] = [
    { key: "provider", label: "Provider", w: 160, cell: (m) => known(m.provider) },
    { key: "model", label: "Model", cell: (m) => <code className="lk-long">{known(m.model)}</code> },
    { key: "runs", label: "Runs", w: 80, num: true, cell: (m) => m.runs },
    { key: "last", label: "Last started", w: 140, cell: last },
  ];
  return (
    <>
      <p className="lk-f2 lk-sm">Providers and models of the runs started in the last 30 days.</p>
      {models.length === 0 ? <p className="lk-f2">No runs started in the last 30 days.</p> : <DataTable label="Models used in the last 30 days" columns={cols} rows={models} rowId={(m) => JSON.stringify([m.provider, m.model])} flush
        summary={(m) => ({ title: `${known(m.provider)}, ${known(m.model)}`, facts: `${m.runs} ${m.runs === 1 ? "run" : "runs"}`, right: last(m) })} />}
    </>
  );
}

function CodeSent({ places, org, tick }: { places: Read<Places>; org: string | undefined; tick: number }) {
  const ends = useRead<AllowedEndpoint[]>(() => getEndpoints(org).then((r) => r.endpoints), [org, tick], org ?? "");
  return (
    <section className="lk-sect" aria-label="Code is sent to">
      <h3>Code is sent to</h3>
      <Reading read={ends} what="the allowed endpoints" draw={(d) => <Endpoints endpoints={d} onSet={async (host, allowed) => { ends.set((await setEndpoint(org, host, allowed)).endpoints); }} />} />
      <Reading read={places} what="the models used" draw={(d) => <Models models={d.models} />} />
    </section>
  );
}

function delivery(s: Stream) {
  if (s.failures > 0) return <>not taken {s.failures} {s.failures === 1 ? "time" : "times"} in a row: {s.last_error ?? "reason not recorded"}; next try {s.next_try_at === null ? "not known" : <Time at={s.next_try_at} />}</>;
  return s.last_ok_at === null ? "nothing taken yet" : <>last taken <Time at={s.last_ok_at} /></>;
}

function AddStream({ org, onAdded }: { org: string | undefined; onAdded: () => void }) {
  const [name, setName] = useState(""), [url, setUrl] = useState(""), [secret, setSecret] = useState(""), [header, setHeader] = useState("");
  const { busy, run } = useDo();
  const place = secret.trim(), wrong = place !== "" && !/^(env:.|file:\/.)/.test(place);
  const ready = !!name.trim() && !!url.trim() && !wrong;
  const add = (): void => void run(async () => {
    const id = name.trim();
    // a PUT on a name that exists replaces that stream, its organisation too: read the list again just before, and stop there
    if ((await getStreams(org)).some((s) => s.id === id)) { onAdded(); throw new Error(`A stream named ${id} already exists. Remove it first, or pick another name.`); }
    await sendJson("PUT", streamPath(id, org), { url: url.trim(), ...(place ? { secret: place } : {}), ...(header.trim() ? { auth_header: header.trim() } : {}) });
    setName(""); setUrl(""); setSecret(""); setHeader(""); onAdded();
    return "Stream added.";
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ready && !busy) add(); }}>
      <p className="lk-f2 lk-sm">A stream added here takes the records of every organisation.</p>
      <TextField kind="code" label="Name" value={name} autoComplete="off" onChange={(e) => setName(e.target.value)} help="1 to 40 of a-z, 0-9 and -." width="m" />
      <TextField kind="code" label="Address" value={url} autoComplete="off" onChange={(e) => setUrl(e.target.value)} help="https://..., syslog://host:port or syslog+tls://host:port" width="m" />
      <TextField kind="code" label="Where the secret is (optional, never the secret itself)" value={secret} autoComplete="off" onChange={(e) => setSecret(e.target.value)} help="env:NAME or file:/PATH, read on the Hub." error={wrong ? "Write env:NAME or file:/PATH. Do not paste the secret." : undefined} width="m" />
      <TextField kind="code" label="Header for the secret (optional)" value={header} autoComplete="off" onChange={(e) => setHeader(e.target.value)} width="m" />
      <Button type="submit" disabled={busy || !ready}>Add stream</Button>
    </form>
  );
}

function AuditSent({ org, owner, tick }: { org: string | undefined; owner: boolean; tick: number }) {
  const streams = useRead(() => getStreams(org), [org, tick], org ?? "");
  const [removing, setRemoving] = useState<string | null>(null);
  const { busy, run } = useDo();
  return (
    <section className="lk-sect" aria-label="Audit records are sent to">
      <h3>Audit records are sent to</h3>
      <Reading read={streams} what="the audit streams" draw={(list) => (
        <>
          {list.length === 0 ? <p className="lk-f2">{owner ? "Audit records are not sent anywhere." : "No stream of this organisation alone is set."}</p> : (
            <ul className="lk-left">{list.map((s) => (
              <li key={s.id}>
                <b className="lk-name">{s.id}</b> <code className="lk-long">{s.url}</code>
                <p className="lk-f2 lk-sm">{s.org === null ? "every organisation" : s.org}. {delivery(s)}</p>
                {owner ? <Button small kind="plain" disabled={busy} aria-label={`Remove ${s.id}`} onClick={() => setRemoving(s.id)}>Remove</Button> : null}
              </li>
            ))}</ul>
          )}
          {owner ? null : <p className="lk-f2">The owner of this Hub may also send every organisation's records elsewhere; that is not listed here.</p>}
          {owner ? <AddStream key={org ?? ""} org={org} onAdded={streams.again} /> : null}
          {owner && removing && list.some((s) => s.id === removing) ? <ConfirmDialog key={removing} title={`Remove the stream ${removing}?`}
            say="Audit records are then no longer sent to this address. The records stay in this Hub." verb="Remove stream" busy={busy} onClose={() => setRemoving(null)}
            onConfirm={() => void run(async () => { await sendJson("DELETE", streamPath(removing, org), {}); setRemoving(null); streams.again(); return "Stream removed."; })} /> : null}
        </>
      )} />
    </section>
  );
}

export function DataPlaces({ org, owner, tick = 0 }: { org: string | undefined; owner: boolean; tick?: number }) {
  const places = useRead(() => get<Places>(`/v1/org/places${orgQs(org)}`), [org, tick], org ?? "");
  return (
    <>
      <div className="lk-list-head"><h2>Where data goes</h2></div>
      <Records key={org ?? ""} places={places} org={org} owner={owner} />
      <CodeSent key={`code ${org ?? ""}`} places={places} org={org} tick={tick} />
      <AuditSent key={`audit ${org ?? ""}`} org={org} owner={owner} tick={tick} />
    </>
  );
}
