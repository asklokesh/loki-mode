// Work proposed from business signals, and the address that receives them. New file: no screen showed a signal.
// Proposals self-reads GET /v1/proposals. Accept shows the text and the expected cost first, then sends yes to that text. SignalDoor shows the sources, their addresses and the last signals.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { decideProposal, forgetSourceSecret, getLook, getProposals, getSources, startLook, type Look, type LookKind, putSource, removeSource, testSource, type Proposal, type ProposalsAnswer, type SignalSourceRow, type SourcesAnswer } from "../lib/signals";
import { Field, Button, Dialog, Select, TextField, toast } from "./Controls";
import { Empty, Loading, Note, plainTimes, Tag, Time, Unread } from "./Status";
import { href } from "../lib/router";
import { useLive } from "../lib/touch";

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

/** "Look into this first": one read-only model session in the repository, and its kept answer. The answer is text from a model, shown as text. */
export function LookFirst({ kind, id, about }: { kind: LookKind; id: string; about: string }): ReactNode {
  const [look, setLook] = useState<Look | null | undefined>(undefined); // undefined: not read yet
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const load = useCallback(() => {
    getLook(kind, id).then((l) => { setLook(l); setUnread(null); }).catch((e: unknown) => setUnread(msg(e)));
  }, [kind, id]);
  useEffect(load, [load]);
  const running = look?.state === "running";
  useLive(load, 30_000, running);
  const press = (): void => {
    setBusy(true); setErr(null);
    startLook(kind, id).then((r) => setLook(r.look)).catch((e: unknown) => setErr(msg(e))).finally(() => setBusy(false));
  };
  return (
    <div className="lk-field" style={{ overflowWrap: "anywhere" }}>
      <div><Button small className="lk-tap" busy={busy} disabled={running} aria-label={`${look ? "Look again" : "Look into this first"}: ${about}`} onClick={press}>{look ? "Look again" : "Look into this first"}</Button></div>
      <div className="lk-f3 lk-sm">One read-only model session in the repository. Its cost shows with the answer.</div>
      {err ? <Note tone="bad">{err}</Note> : null}
      {unread ? <Unread what="The last look could not be read." details={unread} retry={load} /> : null}
      {!unread && look === undefined ? <div className="lk-f3 lk-sm" role="status">Reading the last look.</div> : null}
      {look ? <div className="lk-field">
        <div className="lk-f3 lk-sm">{look.by} asked <Time at={look.at} />.{look.commit ? ` Read the checkout at commit ${look.commit.slice(0, 12)}, with what is not committed there.` : ""}</div>
        {look.state === "running" ? <div>{look.why ?? "Looking..."}</div> : <>
          {look.answer ? <div style={{ whiteSpace: "pre-wrap" }}>{look.answer}</div> : null}
          {look.state === "failed" ? <Note tone="bad">{look.why ?? "It could not look."}</Note> : null}
          <div className="lk-f3 lk-sm">{typeof look.usd === "number" ? `Cost $${look.usd.toFixed(2)}` : "Cost not measured"}</div>
        </>}
      </div> : null}
    </div>
  );
}

function Accept({ p, repos, onClose, onDone }: { p: Proposal; repos: string[]; onClose: () => void; onDone: (d: ProposalsAnswer) => void }) {
  // the proposal's own repository, else the only one; else a person chooses
  const [repo, setRepo] = useState(p.repo && (!repos.length || repos.includes(p.repo)) ? p.repo : repos.length === 1 ? repos[0]! : "");
  const [cost, setCost] = useState<string | null>(null);
  const [shown, setShown] = useState<{ brief: string; seen: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pick = (v: string): void => { setRepo(v); setCost(null); };
  const check = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const d = await decideProposal(p.id, { act: "accept", repo });
      setShown({ brief: d.brief ?? "", seen: d.seen ?? "" });
      setCost(d.expected ?? "The expected cost is not known.");
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const start = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try { onDone(await decideProposal(p.id, { act: "accept", repo, yes: true, seen: shown?.seen })); } catch (e) { setErr(msg(e)); setCost(null); setBusy(false); }
  };
  return (
    <Dialog title="Accept this proposal" onClose={onClose} foot={cost ? <Button kind="main" busy={busy} onClick={() => void start()}>Yes, start it</Button> : <Button kind="main" busy={busy} disabled={!repo} onClick={() => void check()}>See the expected cost</Button>}>
      <p>{p.title}</p>
      {p.repo ? <p>These signals came from a source that is about {p.repo}.</p> : null}
      {repos.length ? <Field label="Repository">{(f) => <Select id={f.id} label="Repository" value={repo} placeholder="Choose a repository" onChange={pick} options={[{ value: "", label: "Choose a repository" }, ...repos.map((r) => ({ value: r, label: r }))]} />}</Field> : <TextField label="Repository (owner/name)" kind="code" value={repo} onChange={(e) => pick(e.target.value)} />}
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
  if (!data) return <div className="lk-pad">{err ? <Unread what="Proposals could not be read." details={err} retry={load} /> : <Loading what="Reading the proposals" />}</div>;
  const decide = (id: string, act: "reject" | "withdraw"): void => { decideProposal(id, { act }).then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); };
  return (
    <div className="lk-pad"><section className="lk-sect">
      <h2>Proposed from signals</h2>
      <p>{data.say}</p>
      {err ? <Note tone="bad">{err}</Note> : null}
      {data.proposals.length ? <ol className="lk-blocks">{data.proposals.map((p) => (
        <li key={p.id} className="lk-block">
          <strong>{p.title}</strong> <Tag>{p.state.charAt(0).toUpperCase() + p.state.slice(1)}</Tag>
          <div>{p.why.replace(/\.?\s*$/, ".")} {p.sources.length ? `From ${p.sources.join(", ")}. ` : ""}<Time at={p.at} />{p.repo ? ` ${p.repo}` : ""}</div>
          {p.state === "accepted" && p.work ? <div>{p.work_run ? <a className="lk-link" href={href.work(p.work_run)}>See the work</a> : <a className="lk-link" href="#work">Queued, not started yet. See Work</a>}</div> : null}
          {p.end ? <div style={{ overflowWrap: "anywhere" }}>{p.end}</div> : null}
          {data.can.decide ? <div className="lk-door">
            {p.state === "proposed" ? <><Button onClick={() => setAccepting(p)}>Accept</Button> <Button onClick={() => decide(p.id, "reject")}>Reject</Button></> : null}
            {p.state === "accepted" || p.state === "rejected" ? <Button onClick={() => decide(p.id, "withdraw")}>Take back</Button> : null}
          </div> : null}
          {data.can.decide && p.state === "proposed" ? <LookFirst kind="proposal" id={p.id} about={p.title} /> : null}
        </li>
      ))}</ol> : <Empty small title="No proposal yet">Send signals to the address shown in Settings.</Empty>}
      {accepting ? <Accept p={accepting} repos={data.repos} onClose={() => setAccepting(null)} onDone={(d) => { setData(d); setAccepting(null); }} /> : null}
    </section></div>
  );
}

function Sources({ repos }: { repos: string[] }) {
  const [data, setData] = useState<SourcesAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [ref, setRef] = useState("");
  const [repo, setRepo] = useState("");
  const [label, setLabel] = useState("");
  const load = useCallback(() => { getSources().then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); }, []);
  useEffect(load, [load]);
  const run = (p: Promise<SourcesAnswer>, then?: () => void): void => { p.then((d) => { setData(d); setErr(null); then?.(); }).catch((e: unknown) => setErr(msg(e))); };
  if (!data) return err ? <Unread what="The signal sources could not be read." details={err} retry={load} /> : <Loading what="Reading the signal sources" />;
  const remove = (s: SignalSourceRow): void => run(removeSource(s.id), () => toast({ text: `Removed ${s.name}.`, undo: () => run(putSource({ kind: s.kind, name: s.name, secret_ref: s.secret_ref ?? "", ...(s.repo ? { repo: s.repo } : {}), ...(s.label ? { label: s.label } : {}) })) }));
  const add = (): void => run(putSource({ kind, name, ...(secret ? { secret } : { secret_ref: ref }), ...(repo ? { repo } : {}), ...(kind === "github" ? { label } : {}) }), () => { setName(""); setSecret(""); setRef(""); setRepo(""); setLabel(""); });
  return (
    <>
      <p>{data.say}</p>
      {err ? <Note tone="bad">{err}</Note> : null}
      <ul className="lk-blocks">{data.sources.filter((s) => !s.removed).map((s) => (
        <li key={s.id} className="lk-block">
          <strong>{s.name}</strong> <Tag>{s.kind}</Tag> <Tag>{plainTimes(s.mark)}</Tag>
          <div>Paste this address into the sender: <code className="lk-long">{s.address}</code></div>
          <div>Secret: {s.secret_from}{s.secret_from === "from the environment" ? ` (${(s.secret_ref ?? "").replace(/^env:/, "")})` : ""}. Check: {s.check}.{s.repo ? (s.kind === "github" ? ` Issues of ${s.repo} labelled ${s.label}.` : ` About ${s.repo}.`) : ""}</div>
          {s.last_test ? <div>{plainTimes(s.last_test)}</div> : null}
          {data.can.change ? <div className="lk-door"><Button onClick={() => run(testSource(s.id))}>Test</Button> {data.can.add && s.secret_from === "kept here" ? <Button onClick={() => run(forgetSourceSecret(s.id))}>Forget the secret</Button> : null} <Button onClick={() => remove(s)}>Remove</Button></div> : null}
        </li>
      ))}</ul>
      {data.can.add ? <div className="lk-blocks">
        <Field label="Sender">{(f) => <Select id={f.id} label="Sender" value={kind || null} onChange={setKind} options={data.kinds.map((k) => ({ value: k, label: k }))} />}</Field>
        <TextField label="Name" kind="name" value={name} onChange={(e) => setName(e.target.value)} />
        <TextField label="Secret" kind="secret" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} help="The secret the sender signs or sends with. It is kept on this Hub and never shown again." />
        <details><summary>Read the secret from an environment variable instead</summary>
          <TextField label="Environment variable" kind="code" value={ref} disabled={!!secret} onChange={(e) => setRef(e.target.value)} help="Its name, never the secret itself." />
        </details>
        <Field label={kind === "github" ? "Repository" : "Repository these signals are about (optional)"}>{(f) => <Select id={f.id} label={kind === "github" ? "Repository" : "Repository these signals are about (optional)"} value={repo} placeholder="Choose a repository" onChange={setRepo} options={[{ value: "", label: kind === "github" ? "Choose a repository" : "No repository" }, ...repos.map((r) => ({ value: r, label: r }))]} />}</Field>
        {kind === "github" ? <TextField label="Label" kind="code" value={label} onChange={(e) => setLabel(e.target.value)} /> : null}
        <Button kind="main" disabled={!kind || !name || (!secret && !ref) || (kind === "github" && (!repo || !label))} onClick={add}>Add source</Button>
      </div> : null}
    </>
  );
}

export function SignalDoor() {
  const { data, err, load } = useProposals();
  return (
    <section className="lk-blocks">
      {err ? (isOff(err) ? <p>{err}</p> : <Unread what="The signals could not be read." details={err} retry={load} />) : !data ? <Loading what="Reading the signals" /> : <>
        <Sources repos={data.repos} />
        <p>Any other sender: send a JSON array or CSV with id, source, customer, text, count and at to <code className="lk-long">{data.address}</code> with an intake token.</p>
        {data.recent.length ? <ul>{data.recent.map((s) => (
          <li key={s.id}><Tag>{s.mark === "stand-in" ? "test copy, not run" : "real"}</Tag> {s.source}{s.customer ? `, ${s.customer}` : ""}: {s.text} <Time at={s.at} /></li>
        ))}</ul> : <Empty small title="Nothing received yet">The last signals will be listed here.</Empty>}
      </>}
    </section>
  );
}
