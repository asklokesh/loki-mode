// New file: Journeys.tsx draws the journeys and their checks; nothing draws what each one is linked to. From GET /v1/journey-links.
// Every id and word here is data, drawn as text nodes.
import { useCallback, useEffect, useState } from "react";
import { get, HttpError, sendJson } from "../api";
import { useAct } from "../lib/data";
import { Button, Select, TextField } from "./Controls";
import { Said } from "./Shell";
import { ErrorNote, Loading, NotAllowed, Note, Time } from "./Status";

interface Link { id: string; from: { id: string }; to: { type: string; id: string }; kind: string; source: { type: string; record: string | null }; author: string | null; date: string; corrects: string | null; withdrawn: boolean; corrected_by: string | null }
export interface JourneyLinksAnswer { journeys: { id: string; words: string }[]; links: Link[]; stale: string[]; complete: boolean; say: string; can: string[] }

const TYPES = ["service", "contract", "artifact", "effect", "incident", "person"].map((value) => ({ value, label: value }));
const KIND_SAY: Record<string, string> = { serves: "served by", depends_on: "depends on", affected: "was hit by", prevented: "was protected at" };
const KINDS = Object.entries(KIND_SAY).map(([value, label]) => ({ value, label }));
const FROM: Record<string, string> = { delivery: "from a delivery record", incident: "from an incident record", person: "stated by a person" };

/** A Hub without this route answers 404 with no reason of its own (or says it does not serve it): nothing is drawn, and nobody is called not allowed. */
export const notServed = (status: number, code: string | undefined): boolean => status === 404 && (!code || code === "route_not_served");

export function JourneyLinks({ repo }: { repo: string }) {
  return <RepositoryLinks key={repo} repo={repo} />;
}

function RepositoryLinks({ repo }: { repo: string }) {
  const [data, setData] = useState<JourneyLinksAnswer | null>(null);
  const [err, setErr] = useState<{ status: number; code?: string; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const [journey, setJourney] = useState<string | null>(null);
  const [type, setType] = useState("service");
  const [kind, setKind] = useState("serves");
  const [id, setId] = useState("");
  const [fixing, setFixing] = useState<string | null>(null);
  const retry = useCallback((): void => { setErr(null); setAgain((n) => n + 1); }, []);
  useEffect(() => {
    let live = true;
    get<JourneyLinksAnswer>(`/v1/journey-links?repo=${encodeURIComponent(repo)}`, { fresh: again > 0 })
      .then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, code: e instanceof HttpError ? e.code : undefined, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  const { busy, said, act } = useAct();
  const send = (body: Record<string, unknown>): void => {
    if (busy) return;
    void act(() => sendJson<{ say: string }>("POST", "/v1/journey-links", { repo, ...body }).then((r) => r.say)).then((ok) => { if (ok) { setId(""); setFixing(null); } retry(); });
  };

  if (err && notServed(err.status, err.code)) return null;
  if (err?.status === 403 || err?.status === 404) return <section className="lk-pad lk-nobot"><NotAllowed>You are not allowed to read the links of these journeys. Ask an admin of this Hub.</NotAllowed></section>;
  if (err) return <section className="lk-pad lk-nobot"><ErrorNote title="The links are not available" what={err.message} action={<Button onClick={retry}>Try again</Button>} /></section>;
  if (!data) return <section className="lk-pad lk-nobot"><Loading what="Reading the links" rows={2} /></section>;
  if (!data.journeys.length && !data.links.length) return null;

  const may = data.can.includes("state");
  const words = new Map(data.journeys.map((j) => [j.id, j.words]));
  const chosen = journey ?? data.journeys[0]?.id ?? null;
  const names = [...new Set([...data.journeys.map((j) => j.id), ...data.links.map((l) => l.from.id)])];
  return (
    <section className="lk-pad lk-nobot">
      <section className="lk-sect lk-long" data-testid="journey-links" aria-label="What each journey is linked to">
        <h2>What each journey is linked to</h2>
        <Said said={said} />
        {data.complete ? <p className="lk-f2 lk-sm">{data.say}</p> : <Note>{data.say}</Note>}
        {names.map((name) => {
          const rows = data.links.filter((l) => l.from.id === name);
          if (!rows.length) return null;
          return (
            <details key={name}>
              <summary className="lk-tap">{words.get(name) ?? `${name} (no longer in the repository)`}</summary>
              <ul>{rows.map((l) => {
                const stands = l.corrected_by === null && !l.withdrawn;
                return (
                  <li key={l.id} className="lk-sm lk-long">
                    {KIND_SAY[l.kind] ?? l.kind} {l.to.type} <span className="lk-mono lk-long">{l.to.id}</span>
                    {": "}{FROM[l.source.type] ?? l.source.type}, {l.author ?? "author not known"}, <Time at={l.date} />
                    {l.withdrawn ? <strong> Withdrawn.</strong> : null}
                    {l.corrected_by !== null ? <strong> Corrected.</strong> : null}
                    {stands && data.stale.includes(l.id) ? <strong> Stale.</strong> : null}
                    {may && stands ? <>{" "}
                      <Button small className="lk-tap" busy={busy} onClick={() => { setFixing(l.id); setJourney(l.from.id); setType(l.to.type); setKind(l.kind); setId(l.to.id); }}>Correct</Button>
                      <Button small className="lk-tap" busy={busy} onClick={() => send({ corrects: l.id, withdrawn: true })}>Withdraw</Button>
                    </> : null}
                  </li>
                );
              })}</ul>
            </details>
          );
        })}
        {may && data.journeys.length ? <div className="lk-line">
          <Select label="Journey" value={chosen} options={data.journeys.map((j) => ({ value: j.id, label: j.words }))} onChange={setJourney} disabled={fixing !== null} />
          <Select label="How" value={kind} options={KINDS} onChange={setKind} />
          <Select label="Type" value={type} options={TYPES} onChange={setType} />
          <TextField label="Name or id" value={id} maxLength={300} onChange={(e) => setId(e.target.value)} />
          <Button busy={busy} disabled={!id.trim() || !chosen} onClick={() => send({ journey: chosen, type, kind, id: id.trim(), ...(fixing ? { corrects: fixing } : {}) })}>{fixing ? "Save the correction" : "Add a link"}</Button>
          {fixing ? <Button onClick={() => { setFixing(null); setId(""); }}>Cancel</Button> : null}
        </div> : null}
      </section>
    </section>
  );
}
