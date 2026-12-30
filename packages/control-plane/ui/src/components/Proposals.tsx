// Work proposed from business signals, and the address that receives them. New file: no screen showed a signal.
// Proposals self-reads GET /v1/proposals and draws incidents first, as cards. A start shows its text and expected cost before the yes. SignalDoor shows the sources, their addresses and the last signals.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { HttpError } from "../api";
import { decideProposal, forgetSourceSecret, getLook, getProposals, getSources, pressChoice, startLook, type IncidentChoice, type Look, type LookKind, putSource, removeSource, testSource, type Proposal, type ProposalsAnswer, type SignalSourceRow, type SourcesAnswer } from "../lib/signals";
import { Field, Button, ConfirmDialog, Dialog, Select, TextField, toast } from "./Controls";
import { Empty, Loading, Note, plainTimes, Tag, Time, Unread } from "./Status";
import { href } from "../lib/router";
import { useLive } from "../lib/touch";

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A switch that is off answers 404 with code "off": the part then shows nothing on the work list. */
const isOff = (e: string): boolean => /signals are off/i.test(e);

function useProposals() {
  const [data, setData] = useState<ProposalsAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const load = useCallback(() => { getProposals().then((d) => { setData(d); setErr(null); }).catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 401 || e.status === 403)) { setData(null); setHidden(true); return; }
    setErr(msg(e));
  }); }, []);
  useEffect(load, [load]);
  return { data, err, setData, setErr, load, hidden };
}

/** "Look into this first": one read-only model session in the repository, and its kept answer. The answer is text from a model, shown as text. */
export function LookFirst({ kind, id, about }: { kind: LookKind; id: string; about: string }): ReactNode {
  const [look, setLook] = useState<Look | null | undefined>(undefined); // undefined: not read yet
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const load = useCallback((): Promise<void> => getLook(kind, id).then((l) => { setLook(l); setUnread(null); }).catch((e: unknown) => setUnread(msg(e))), [kind, id]);
  useEffect(() => { void load(); }, [load]);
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

type AcceptMore = { repo: string; yes?: boolean; seen?: string };
function Accept({ p, repos, title, fixedRepo, send, onClose, onDone }: { p: Proposal; repos: string[]; title: string; /** the repository the server named: no field, never overridden */ fixedRepo?: string; send: (more: AcceptMore) => Promise<ProposalsAnswer>; onClose: () => void; onDone: (d: ProposalsAnswer) => void }) {
  // the proposal's own repository, else the only one; else a person chooses
  const [repo, setRepo] = useState(fixedRepo ? fixedRepo : p.repo && (!repos.length || repos.includes(p.repo)) ? p.repo : repos.length === 1 ? repos[0]! : "");
  const [cost, setCost] = useState<string | null>(null);
  const [shown, setShown] = useState<{ brief: string; seen: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pick = (v: string): void => { setRepo(v); setCost(null); };
  const check = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const d = await send({ repo });
      setShown({ brief: d.brief ?? "", seen: d.seen ?? "" });
      setCost(d.expected ?? "The expected cost is not known.");
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const start = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try { onDone(await send({ repo, yes: true, seen: shown?.seen })); } catch (e) { setErr(msg(e)); setCost(null); setBusy(false); }
  };
  return (
    <Dialog title={title} onClose={onClose} foot={cost ? <Button kind="main" busy={busy} onClick={() => void start()}>Yes, start it</Button> : <Button kind="main" busy={busy} disabled={!repo} onClick={() => void check()}>See the expected cost</Button>}>
      <p>{p.title}</p>
      {p.repo ? <p>These signals came from a source that is about {p.repo}.</p> : null}
      {fixedRepo ? null : repos.length ? <Field label="Repository">{(f) => <Select id={f.id} label="Repository" value={repo} placeholder="Choose a repository" onChange={pick} options={[{ value: "", label: "Choose a repository" }, ...repos.map((r) => ({ value: r, label: r }))]} />}</Field> : <TextField label="Repository (owner/name)" kind="code" value={repo} onChange={(e) => pick(e.target.value)} />}
      {cost && shown ? <pre style={{ whiteSpace: "pre-wrap" }}>{shown.brief}</pre> : null}
      {cost ? <Note tone="ok">{cost}</Note> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

/** How the accepted work stands: the link to it and how it ended. */
function Outcome({ p }: { p: Proposal }): ReactNode {
  return (
    <>
      {p.feedback ? <div className="lk-field" style={{ overflowWrap: "anywhere" }}>
        <div>Team {p.feedback.team} · Release <code>{p.feedback.release}</code></div>
        <div>Incident <code>{p.feedback.incident}</code></div>
        {p.feedback.first_decision ? <div>First decision {p.feedback.first_decision.state} {p.feedback.first_decision.at ? <Time at={p.feedback.first_decision.at} /> : null}</div> : null}
        {p.state === "proposed" && p.feedback.last_unstarted ? <div>The last approved task did not start. Review the example again.</div> : null}
        {p.work ? <div>Task <code>{p.work}</code> {p.work_source && p.work_run ?
          <a className="lk-link" href={href.run(p.work_source, p.work_run)}>Inspect the regression run</a> : "No linked run recorded yet."}</div> : null}
      </div> : p.state === "accepted" && p.work ? <div>{p.work_run ? <a className="lk-link" href={href.work(p.work_run)}>See the work</a> : <a className="lk-link" href="#work">Queued, not started yet. See Work</a>}</div> : null}
      {p.end ? <div style={{ overflowWrap: "anywhere" }}>{p.end}</div> : null}
    </>
  );
}
const stateName = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const WELL: Record<string, string> = { well: "Well again", "not yet": "Not well yet", "not measured": "Not measured" };

/** One incident. Every sentence and every choice is the server's; text from outside is drawn as text. */
export function IncidentCard({ p, can, busy, said, onChoice, onReject, onWithdraw }: { p: Proposal; can: boolean; /** a press of this card is in flight */ busy?: IncidentChoice["id"] | null; said?: { say: string; bad: boolean } | null; onChoice: (c: IncidentChoice) => void; onReject: () => void; onWithdraw?: () => void }): ReactNode {
  const i = p.incident;
  if (!i) return null;
  const well = i.well ? WELL[i.well.state] : undefined;
  return (
    <li className="lk-block" style={{ overflowWrap: "anywhere" }}>
      <strong>{p.title}</strong> <Tag>{stateName(p.state)}</Tag> {i.again ? <Tag>Came back</Tag> : null}
      <p>{i.story}</p>
      {(i.cause?.changes ?? []).map((c) => <div key={c.change}>{c.pr_url?.startsWith("https://") ? <a className="lk-link" href={c.pr_url} target="_blank" rel="noreferrer">{c.title}</a> : c.title}</div>)}
      <Outcome p={p} />
      {can && i.choices?.length ? <div className="lk-choices">{i.choices.map((c) => (
        <div key={c.id} className="lk-field">
          {c.path?.startsWith("/v1/") && !c.instead ? <div><Button className="lk-tap" busy={busy === c.id} disabled={!!busy} onClick={() => onChoice(c)}>{c.label}</Button></div> : <div>{c.label}</div>}
          <div className="lk-f3 lk-sm">{c.instead || c.does}</div>
        </div>
      ))}</div> : null}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.say}</Note> : null}
      <div>{well ? <Tag>{well}</Tag> : null} {i.well?.say}</div>
      {can ? <div className="lk-door">
        {p.state === "proposed" ? <Button disabled={!!busy} onClick={onReject}>This is not a problem</Button> : null}
        {p.state === "accepted" || p.state === "rejected" ? <Button disabled={!!busy} onClick={onWithdraw}>Take back</Button> : null}
      </div> : null}
      {can && p.state === "proposed" ? <LookFirst kind="proposal" id={p.id} about={p.title} /> : null}
    </li>
  );
}

export function Proposals() {
  const { data, err, setData, setErr, load, hidden } = useProposals();
  const [accepting, setAccepting] = useState<{ p: Proposal; choice?: IncidentChoice } | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; choice: IncidentChoice } | null>(null);
  const [pressing, setPressing] = useState<Record<string, IncidentChoice["id"] | null>>({});
  const [said, setSaid] = useState<Record<string, { say: string; bad: boolean } | null>>({});
  if (hidden || (err && isOff(err))) return null;
  if (!data) return <div className="lk-pad">{err ? <Unread what="Proposals could not be read." details={err} retry={load} /> : <Loading what="Reading the proposals" />}</div>;
  const decide = (id: string, act: "reject" | "withdraw"): void => { decideProposal(id, { act }).then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); };
  const press = (id: string, choice: IncidentChoice): void => {
    setPressing((m) => ({ ...m, [id]: choice.id }));
    setSaid((m) => ({ ...m, [id]: null }));
    pressChoice<{ ok?: boolean; say?: string }>(choice)
      .then((r) => { if (typeof r.say === "string" && r.say) setSaid((m) => ({ ...m, [id]: { say: r.say!, bad: r.ok === false } })); })
      .catch((e: unknown) => setSaid((m) => ({ ...m, [id]: { say: msg(e), bad: true } })))
      .finally(() => { setPressing((m) => ({ ...m, [id]: null })); load(); });
  };
  const choose = (p: Proposal, choice: IncidentChoice): void => {
    if (choice.id === "repair") setAccepting({ p, choice });
    else if (choice.confirm) setConfirming({ id: p.id, choice });
    else press(p.id, choice);
  };
  const rows = [...data.proposals].sort((a, b) => Number(!!b.incident) - Number(!!a.incident));
  const repair = accepting?.choice;
  const fixedRepo = accepting?.p.feedback ? accepting.p.repo ?? undefined : typeof repair?.body.repo === "string" ? repair.body.repo : undefined;
  // a refused start (a repair that exists) may have moved the card: read it again
  const closeAccept = (): void => { setAccepting(null); if (repair) load(); };
  return (
    <div className="lk-pad"><section className="lk-sect">
      <h2>Proposed from signals</h2>
      <p>{data.say}</p>
      {err ? <Note tone="bad">{err}</Note> : null}
      {data.proposals.length ? <ol className="lk-blocks">{rows.map((p) => p.incident ? (
        <IncidentCard key={p.id} p={p} can={data.can.decide} busy={pressing[p.id]} said={said[p.id]} onChoice={(c) => choose(p, c)} onReject={() => decide(p.id, "reject")} onWithdraw={() => decide(p.id, "withdraw")} />
      ) : (
        <li key={p.id} className="lk-block">
          <strong>{p.title}</strong> <Tag>{stateName(p.state)}</Tag>
          <div>{p.why.replace(/\.?\s*$/, ".")} {p.sources.length ? `From ${p.sources.join(", ")}. ` : ""}<Time at={p.at} />{p.repo ? ` ${p.repo}` : ""}</div>
          <Outcome p={p} />
          {data.can.decide ? <div className="lk-door">
            {p.state === "proposed" ? <><Button onClick={() => setAccepting({ p })}>Accept</Button> <Button onClick={() => decide(p.id, "reject")}>Reject</Button></> : null}
            {p.state === "accepted" || p.state === "rejected" ? <Button onClick={() => decide(p.id, "withdraw")}>Take back</Button> : null}
          </div> : null}
          {data.can.decide && p.state === "proposed" ? <LookFirst kind="proposal" id={p.id} about={p.title} /> : null}
        </li>
      ))}</ol> : <Empty small title="No proposal yet">Send signals to the address shown in Settings.</Empty>}
      {accepting ? <Accept p={accepting.p} repos={data.repos} title={repair ? repair.label : "Accept this proposal"} fixedRepo={fixedRepo}
        send={(m) => repair ? pressChoice<ProposalsAnswer>(repair, { ...(fixedRepo ? {} : { repo: m.repo }), ...(m.yes ? { yes: true, seen: m.seen } : {}) }) : decideProposal(accepting.p.id, { act: "accept", ...m })}
        onClose={closeAccept} onDone={(d) => { if (repair) closeAccept(); else { setData(d); setAccepting(null); } }} /> : null}
      {confirming ? <ConfirmDialog title={confirming.choice.label} say={confirming.choice.confirm ?? ""} verb={confirming.choice.label} onClose={() => setConfirming(null)} onConfirm={() => { setConfirming(null); press(confirming.id, confirming.choice); }} /> : null}
    </section></div>
  );
}

const KIND_NAME: Record<string, string> = { plain: "Plain webhook", otlp: "OpenTelemetry logs", rule: "Log line rule" };

function Sources({ repos }: { repos: string[] }) {
  const [data, setData] = useState<SourcesAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [ref, setRef] = useState("");
  const [repo, setRepo] = useState("");
  const [label, setLabel] = useState("");
  const [rule, setRule] = useState("");
  const load = useCallback(() => { getSources().then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); }, []);
  useEffect(load, [load]);
  const run = (p: Promise<SourcesAnswer>, then?: () => void): void => { p.then((d) => { setData(d); setErr(null); then?.(); }).catch((e: unknown) => setErr(msg(e))); };
  if (!data) return err ? <Unread what="The signal sources could not be read." details={err} retry={load} /> : <Loading what="Reading the signal sources" />;
  const remove = (s: SignalSourceRow): void => run(removeSource(s.id), () => toast({ text: `Removed ${s.name}.`, undo: () => run(putSource({ kind: s.kind, name: s.name, secret_ref: s.secret_ref ?? "", ...(s.repo ? { repo: s.repo } : {}), ...(s.label ? { label: s.label } : {}), ...(s.rule ? { rule: s.rule } : {}) })) }));
  const add = (): void => run(putSource({ kind, name, ...(secret ? { secret } : { secret_ref: ref }), ...(repo ? { repo } : {}), ...(kind === "github" ? { label } : {}), ...(kind === "rule" ? { rule: rule.trim() } : {}) }), () => { setName(""); setSecret(""); setRef(""); setRepo(""); setLabel(""); setRule(""); });
  return (
    <>
      <p>{data.say}</p>
      {err ? <Note tone="bad">{err}</Note> : null}
      <ul className="lk-blocks">{data.sources.filter((s) => !s.removed).map((s) => (
        <li key={s.id} className="lk-block">
          <strong>{s.name}</strong> <Tag>{KIND_NAME[s.kind] ?? s.kind}</Tag> <Tag>{plainTimes(s.mark)}</Tag>
          <div>Paste this address into the sender: <code className="lk-long">{s.address}</code></div>
          <div>Secret: {s.secret_from}{s.secret_from === "from the environment" ? ` (${(s.secret_ref ?? "").replace(/^env:/, "")})` : ""}. Check: {s.check}.{s.repo ? (s.kind === "github" ? ` Issues of ${s.repo} labelled ${s.label}.` : ` About ${s.repo}.`) : ""}</div>
          {s.rule ? <div style={{ overflowWrap: "anywhere" }}>Words a line must hold: {s.rule}.</div> : null}
          {s.last_test ? <div>{plainTimes(s.last_test)}</div> : null}
          {data.can.change ? <div className="lk-door"><Button onClick={() => run(testSource(s.id))}>Test</Button> {data.can.add && s.secret_from === "kept here" ? <Button onClick={() => run(forgetSourceSecret(s.id))}>Forget the secret</Button> : null} <Button onClick={() => remove(s)}>Remove</Button></div> : null}
        </li>
      ))}</ul>
      {data.can.add ? <div className="lk-blocks">
        <Field label="Sender">{(f) => <Select id={f.id} label="Sender" value={kind || null} onChange={setKind} options={data.kinds.map((k) => ({ value: k, label: KIND_NAME[k] ?? k }))} />}</Field>
        <TextField label="Name" kind="name" value={name} onChange={(e) => setName(e.target.value)} />
        {kind === "rule" ? <TextField label="Words a line must hold" kind="text" value={rule} onChange={(e) => setRule(e.target.value)} /> : null}
        <TextField label="Secret" kind="secret" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} help="The secret the sender signs or sends with. It is kept on this Hub and never shown again." />
        <details><summary>Read the secret from an environment variable instead</summary>
          <TextField label="Environment variable" kind="code" value={ref} disabled={!!secret} onChange={(e) => setRef(e.target.value)} help="Its name, never the secret itself." />
        </details>
        <Field label={kind === "github" ? "Repository" : "Repository these signals are about (optional)"}>{(f) => <Select id={f.id} label={kind === "github" ? "Repository" : "Repository these signals are about (optional)"} value={repo} placeholder="Choose a repository" onChange={setRepo} options={[{ value: "", label: kind === "github" ? "Choose a repository" : "No repository" }, ...repos.map((r) => ({ value: r, label: r }))]} />}</Field>
        {kind === "github" ? <TextField label="Label" kind="code" value={label} onChange={(e) => setLabel(e.target.value)} /> : null}
        <Button kind="main" disabled={!kind || !name || (!secret && !ref) || (kind === "github" && (!repo || !label)) || (kind === "rule" && !rule.trim())} onClick={add}>Add source</Button>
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
