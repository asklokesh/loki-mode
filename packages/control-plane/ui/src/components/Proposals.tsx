// Work proposed from business signals, and the address that receives them. New file: no screen showed a signal.
// Proposals self-reads GET /v1/proposals. Accept shows the text and the expected cost first (POST /v1/contract), then sends yes to that text. SignalDoor shows the address and the last signals.
import { useCallback, useEffect, useState } from "react";
import { previewContract } from "../api";
import { decideProposal, getProposals, type Proposal, type ProposalsAnswer } from "../lib/signals";
import { Button, Dialog, Select, TextField } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Tag, Time } from "./Status";

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A switch that is off answers 404 with code "off": the part then shows nothing on the work list. */
const isOff = (e: string): boolean => /signals are off/i.test(e);

function useProposals() {
  const [data, setData] = useState<ProposalsAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { getProposals().then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); }, []);
  useEffect(load, [load]);
  return { data, err, setData, setErr, load };
}

function Accept({ p, repos, onClose, onDone }: { p: Proposal; repos: string[]; onClose: () => void; onDone: (d: ProposalsAnswer) => void }) {
  const [repo, setRepo] = useState(p.repo ?? repos[0] ?? "");
  const [cost, setCost] = useState<string | null>(null);
  const [shown, setShown] = useState<{ brief: string; seen: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pick = (v: string): void => { setRepo(v); setCost(null); };
  const check = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const d = await decideProposal(p.id, { act: "accept", repo });
      const brief = d.brief ?? "";
      const said = await previewContract(brief, repo).then(({ estimate: e }) => (e ? `Expected cost: ${e.usd_low.toFixed(2)} to ${e.usd_high.toFixed(2)} USD.` : "No expected cost is known for this repository yet."), (e: unknown) => `The expected cost could not be read: ${msg(e)}`);
      setShown({ brief, seen: d.seen ?? "" });
      setCost(said);
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const start = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try { onDone(await decideProposal(p.id, { act: "accept", repo, yes: true, seen: shown?.seen })); } catch (e) { setErr(msg(e)); setCost(null); setBusy(false); }
  };
  return (
    <Dialog title="Accept this proposal" onClose={onClose} foot={cost ? <Button kind="main" busy={busy} onClick={() => void start()}>Yes, start it</Button> : <Button kind="main" busy={busy} disabled={!repo} onClick={() => void check()}>See the expected cost</Button>}>
      <p>{p.title}</p>
      {repos.length ? <Select label="Repository" value={repo} onChange={pick} options={repos.map((r) => ({ value: r, label: r }))} /> : <TextField label="Repository (owner/name)" value={repo} onChange={(e) => pick(e.target.value)} />}
      {cost && shown ? <pre style={{ whiteSpace: "pre-wrap" }}>{shown.brief}</pre> : null}
      {cost ? <Note tone="ok">{cost}</Note> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

export function Proposals() {
  const { data, err, setData, setErr, load } = useProposals();
  const [accepting, setAccepting] = useState<Proposal | null>(null);
  if (err && isOff(err)) return null;
  if (!data) return err ? <ErrorNote what={err} action={<Button onClick={load}>Try again</Button>} /> : <Loading what="proposals" />;
  const decide = (id: string, act: "reject" | "withdraw"): void => { decideProposal(id, { act }).then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); };
  return (
    <section>
      <h2>Proposed from signals</h2>
      <p>{data.say}</p>
      {err ? <Note tone="bad">{err}</Note> : null}
      {data.proposals.length ? <ol>{data.proposals.map((p) => (
        <li key={p.id}>
          <strong>{p.title}</strong> <Tag>{p.state}</Tag>
          <div>{p.why}. From {p.sources.join(", ")}. <Time at={p.at} />{p.repo ? ` ${p.repo}` : ""}</div>
          {data.can.decide ? <div>
            {p.state === "proposed" ? <><Button onClick={() => setAccepting(p)}>Accept</Button> <Button onClick={() => decide(p.id, "reject")}>Reject</Button></> : null}
            {p.state === "accepted" || p.state === "rejected" ? <Button onClick={() => decide(p.id, "withdraw")}>Take back</Button> : null}
          </div> : null}
        </li>
      ))}</ol> : <Empty title="No proposal yet">Send signals to the address shown in Settings.</Empty>}
      {accepting ? <Accept p={accepting} repos={data.repos} onClose={() => setAccepting(null)} onDone={(d) => { setData(d); setAccepting(null); }} /> : null}
    </section>
  );
}

export function SignalDoor() {
  const { data, err, load } = useProposals();
  return (
    <section>
      <h2>Business signals</h2>
      {err ? (isOff(err) ? <p>{err}</p> : <ErrorNote what={err} action={<Button onClick={load}>Try again</Button>} />) : !data ? <Loading what="signals" /> : <>
        <p>Send signals to <code>{data.address}</code> with an intake token. A JSON array or CSV with id, source, customer, text, count and at.</p>
        {data.recent.length ? <ul>{data.recent.map((s) => (
          <li key={s.id}><Tag>{s.mark === "stand-in" ? "stand-in, not run" : "real"}</Tag> {s.source}{s.customer ? `, ${s.customer}` : ""}: {s.text} <Time at={s.at} /></li>
        ))}</ul> : <Empty title="Nothing received yet">The last signals will be listed here.</Empty>}
      </>}
    </section>
  );
}
