// Work proposed from business signals, and the address that receives them. New file: no screen showed a signal.
// Proposals self-reads GET /v1/proposals and draws incidents first, as cards. A start shows its text and expected cost before the yes. SignalDoor shows the sources, their addresses and the last signals.
import { amountText } from "../lib/model";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { authToken, base, get, HttpError } from "../api";
import { decideProposal, forgetSourceSecret, getFeedbackEvidence, getLook, getProposals, getSources, pinFeedbackEvidence, pressChoice, startLook, type FeedbackEvidence as FeedbackEvidenceResult, type IncidentChoice, type IncidentStep, type Look, type LookKind, putSource, removeSource, testSource, type Proposal, type ProposalsAnswer, type SignalSourceRow, type SourcesAnswer } from "../lib/signals";
import { Field, Button, ConfirmDialog, CopyButton, Dialog, Select, TextField, toast } from "./Controls";
import { Empty, Loading, Note, plainTimes, Tag, Time, Unread } from "./Status";
import { href, useRoute, withQuery } from "../lib/router";
import { useLive } from "../lib/touch";
import { Timeline } from "./Timeline";

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A switch that is off answers 404 with code "off": the part then shows nothing on the work list. */
const isOff = (e: string): boolean => /signals are off/i.test(e);

function useProposals() {
  const [data, setData] = useState<ProposalsAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [reading, setReading] = useState(false), turn = useRef(0);
  const load = useCallback(() => {
    const mine = ++turn.current;
    setReading(true);
    getProposals().then(d => { if (turn.current === mine) { setData(d); setErr(null); setHidden(false); } }).catch((e: unknown) => {
      if (turn.current !== mine) return;
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) { setData(null); setHidden(true); return; }
      setErr(msg(e));
    }).finally(() => { if (turn.current === mine) setReading(false); });
  }, []);
  useEffect(() => { load(); return () => { turn.current++; }; }, [load]);
  // an incident that arrives while the page is open shows without a reload
  useLive(load, 30_000, true);
  return { data, err, setData, setErr, load, hidden, reading };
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
      <div role="status">{look ? <div className="lk-field">
        <div className="lk-f3 lk-sm">{look.by} asked <Time at={look.at} />.{look.commit ? ` Read the checkout at commit ${look.commit.slice(0, 12)}, with what is not committed there.` : ""}</div>
        {look.state === "running" ? <div>{look.why ?? "Looking..."}</div> : <>
          {look.answer ? <div style={{ whiteSpace: "pre-wrap" }}>{look.answer}</div> : null}
          {look.state === "failed" ? <Note tone="bad">{look.why ?? "It could not look."}</Note> : null}
          <div className="lk-f3 lk-sm">{typeof look.usd === "number" ? `Cost ${amountText(look.usd)}` : "Cost not measured"}</div>
        </>}
      </div> : null}</div>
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
      if (p.feedback && (!d.brief || !/^[a-f0-9]{64}$/.test(d.seen ?? ""))) throw new Error("The Hub did not confirm the exact example for review.");
      setShown({ brief: d.brief ?? "", seen: d.seen ?? "" });
      setCost(d.expected ?? "The expected cost is not known.");
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const start = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try { onDone(await send({ repo, yes: true, seen: shown?.seen })); } catch (e) { setErr(msg(e)); setCost(null); setBusy(false); }
  };
  return (
    <Dialog title={title} onClose={onClose} foot={cost ? <Button kind="main" busy={busy} onClick={() => void start()}>{p.feedback ? "Approve and queue example" : "Yes, start it"}</Button> : <Button kind="main" busy={busy} disabled={!repo} onClick={() => void check()}>See the expected cost</Button>}>
      <p>{p.title}</p>
      {p.feedback && p.repo ? <p>Review the redacted example for <strong>{p.repo}</strong>, release <code className="lk-long">{p.feedback.release}</code>. Approval queues this example for incident <code className="lk-long">{p.feedback.incident}</code>.</p>
        : p.repo ? <p>These signals came from a source that is about {p.repo}.</p> : null}
      {fixedRepo ? null : repos.length ? <Field label="Repository">{(f) => <Select id={f.id} label="Repository" value={repo} placeholder="Choose a repository" onChange={pick} options={[{ value: "", label: "Choose a repository" }, ...repos.map((r) => ({ value: r, label: r }))]} />}</Field> : <TextField label="Repository (owner/name)" kind="code" value={repo} onChange={(e) => pick(e.target.value)} />}
      {cost && shown ? <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{shown.brief}</pre> : null}
      {cost && shown && p.feedback ? <Note>Approval requests an extra check that can take more time. An unchanged test must fail on the original code and pass after the fix. A newly added test alone leaves the customer outcome unconfirmed.</Note> : null}
      {cost ? <Note tone="ok">{cost}</Note> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

const FEEDBACK_EVIDENCE: Record<string, string> = {
  approval_missing: "An accepted regression task is required.",
  repository_unavailable: "The authorized repository could not be read.",
  incident_unconfirmed: "The original incident and release could not be confirmed.",
  incident_unbound: "This historical proposal lacks its original deployment approval. Review the original incident before opening a new proposal.",
  run_unconfirmed: "A completed run for the approved task could not be confirmed.",
  run_ambiguous: "More than one run claims the approved task.",
  regression_unconfirmed: "A signed run receipt showing the reviewed regression fail before the change and pass afterward is required.",
  original_expectation_unavailable: "The original signed incident has no readable payment expectation for this environment.",
  queue_completion_unconfirmed: "The queue has not confirmed the approved task and its exact run.",
  deployment_unconfirmed: "A current accepted deployment of the exact verified follow-up could not be confirmed.",
  observer_unconfirmed: "The outcome needs distinct observer signers independent of the run receipt and deployment.",
  attachment_needed: "Review the exact deployment and observation boundary before attaching it.",
  attachment_ambiguous: "More than one approval claims this observation boundary.",
  observation_ready: "Fresh signed evidence is available. Record this observation to retain its generation.",
  observation_unconfirmed: "The attachment needs fresh, independently signed sender and receiver observations.",
  evidence_unavailable: "The Hub could not read the current signed evidence. Check the original deployment and the observer reports.",
  outstanding: "The current signed payment observation still shows outstanding effects.",
  observed_clear: "The current signed payment observation matched the expected effects.",
};

const deploymentKey = /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/;
const hexDigest = /^[a-f0-9]{64}$/;
const feedbackPath = (id: string) => withQuery(href.home(), { flow: "needs", proposal: id });
const deploymentPath = (repo: string, deploy: string, env: string, incident?: string) =>
  withQuery("#live/history", { repo, open: `app:${repo}|${deploy}`, at: env, incident });

function FeedbackEvidence({ id, work, card, repo, incident, release, accepted, can }: { id: string; work: string | null; card: string; repo: string | null; incident: string; release: string; accepted: boolean; can: boolean }) {
  const [retained, setCurrent] = useState<{ token: string | null; hub: string; value: FeedbackEvidenceResult } | null>(null);
  const current = retained?.token === authToken() && retained?.hub === base() ? retained.value : null;
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [, update] = useState(0);
  const turn = useRef(0), pending = useRef(false);
  useEffect(() => {
    const reset = () => { turn.current++; pending.current = false; setCurrent(null); setError(false); setBusy(false); };
    const onVisible = () => { if (document.visibilityState === "visible") reset(); };
    window.addEventListener("loki-hub-changed", reset);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      turn.current++;
      pending.current = false;
      window.removeEventListener("loki-hub-changed", reset);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  useEffect(() => {
    if (!current?.expires_at) return;
    const t = setTimeout(() => update(n => n + 1), Math.max(0, Date.parse(current.expires_at) - Date.now()) + 1);
    return () => clearTimeout(t);
  }, [current?.expires_at]);
  const read = async (decision?: { act: "pin_outcome" | "record_outcome"; seen: string }): Promise<void> => {
    if (pending.current || (decision && (!can || !current || retained?.token !== authToken() || retained?.hub !== base()))) return;
    pending.current = true;
    const mine = ++turn.current, token = authToken(), hub = base();
    const stillHere = () => turn.current === mine && token === authToken() && hub === base();
    setCurrent(null); setError(false); setBusy(true);
    try {
      const result = await (decision ? pinFeedbackEvidence(id, decision.act, decision.seen, card) : getFeedbackEvidence(id));
      if (stillHere()) setCurrent({ token, hub, value: result });
    } catch { if (stillHere()) setError(true); }
    finally { if (turn.current === mine) { pending.current = false; setBusy(false); } }
  };
  const origin = current?.origin;
  const sameCard = current?.proposal_id === id && current.work_id === work && current.card_sha256 === card && hexDigest.test(card);
  const matchesOrigin = sameCard && origin?.incident === incident && hexDigest.test(origin.incident) && origin.release === release &&
    typeof repo === "string" && origin.repo_key === `github.com/${repo.toLowerCase()}` && deploymentKey.test(origin.deployment) && ["preview", "staging", "production"].includes(origin.environment);
  const candidate = current?.offer;
  const observed = Date.parse(current?.observed_at ?? ""), expires = Date.parse(current?.expires_at ?? "");
  const observedWindow = observed <= Date.now() && expires > observed;
  const mismatched = !sameCard || (origin !== undefined && !matchesOrigin) || (!!candidate && (!matchesOrigin || !accepted || !work ||
    candidate.deployment === origin.deployment || candidate.environment !== origin.environment ||
    !deploymentKey.test(candidate.deployment) || !hexDigest.test(candidate.binding) || !hexDigest.test(candidate.boundary_sha256))) ||
    ((current?.customer === "confirmed" || current?.code === "observed_clear") &&
      (!matchesOrigin || !candidate || !observedWindow || current?.code !== "observed_clear" || current.customer !== "confirmed")) ||
    (current?.code === "outstanding" && (!candidate || !observedWindow));
  const offer = matchesOrigin && !mismatched ? current?.offer : undefined;
  const expired = observedWindow && expires <= Date.now();
  const priorAt = current?.prior_attachment_at, prior = Date.parse(priorAt ?? "");
  const hasPrior = !!offer && !!priorAt && prior <= Date.now() && new Date(prior).toISOString() === priorAt;
  return <div className="lk-field">
    <Button small busy={busy} onClick={() => void read()}>{accepted ? "Check outcome evidence" : "Check original incident"}</Button>
    {error ? <p role="alert">The outcome could not be read. Check the current proposal and try again.</p> : null}
    {accepted && !current && !busy && !error ? <p>Customer outcome unconfirmed.</p> : null}
    {current ? <p role="status">{mismatched ? "The observation does not match this incident and release. Reopen the original proposal."
      : expired ? "The previous observation expired. Check for a fresh report."
      : FEEDBACK_EVIDENCE[current.code] ?? "A current independent outcome could not be confirmed."}</p> : null}
    {matchesOrigin ? <div>Original deployment <code className="lk-long">{origin.deployment}</code> in {origin.environment}.{" "}
      <a className="lk-link" href={deploymentPath(origin.repo_key, origin.deployment, origin.environment, origin.incident)}>Open original payment incident</a>
    </div> : null}
    {hasPrior ? <p>Earlier observation boundary attached <Time at={priorAt} ago={false} />. This is historical.
      {current?.code === "attachment_needed" ? " Review the follow-up deployment and attach the current boundary before requesting fresh signed reports." : ""}</p> : null}
    {offer && !expired ? <>
      <div>Follow-up deployment <a className="lk-link lk-long" href={deploymentPath(origin!.repo_key, offer.deployment, offer.environment)}>{offer.deployment}</a> in {offer.environment}</div>
      <div>Sender <code>{offer.sender}</code> · Receiver <code>{offer.receiver}</code></div>
      <div>Observation boundary <code className="lk-long">{offer.boundary_sha256}</code>
        <CopyButton small text={offer.boundary_sha256} what="observation boundary" /></div>
      {can && current?.code === "attachment_needed" ? <Button small disabled={busy} onClick={() => void read({ act: "pin_outcome", seen: offer.binding })}>Attach observation boundary</Button> : null}
      {can && current?.code === "observation_ready" && hexDigest.test(current.observation_sha256 ?? "") ? <Button small disabled={busy}
        onClick={() => void read({ act: "record_outcome", seen: current.observation_sha256! })}>Record signed observation</Button> : null}
    </> : null}
  </div>;
}

/** Read only when opened. A Hub that has no timeline to give (404, signals off, an older server) draws nothing. */
export function RequestTimeline({ id, can = false }: { id: string; can?: boolean }): ReactNode {
  const [open, setOpen] = useState(false), [state, setState] = useState<"reading" | "show" | "denied" | "absent">("reading");
  useEffect(() => {
    if (!open) return;
    let live = true;
    setState("reading");
    // any other failure is the timeline's own to say, with its retry
    get<{ rows?: unknown }>(`/v1/proposals?timeline=${encodeURIComponent(id)}`).then((d) => { if (live) setState(Array.isArray(d.rows) ? "show" : "absent"); },
      (e: unknown) => { const status = e instanceof HttpError ? e.status : 0; if (live) setState(status === 404 ? "absent" : status === 403 ? "denied" : "show"); });
    return () => { live = false; };
  }, [open, id]);
  if (state === "absent") return null;
  return <div><Button small onClick={() => setOpen(!open)}>{open ? "Hide the timeline" : "Show the timeline"}</Button>
    {!open ? null : state === "reading" ? <Loading what="the timeline" /> : state === "denied" ? <Note>The timeline is not shown from here.</Note> : <Timeline request={id} canState={can} />}
  </div>;
}

/** How the accepted work stands: the link to it and how it ended. */
function Outcome({ p, can = false }: { p: Proposal; can?: boolean }): ReactNode {
  const first = p.feedback?.first_decision;
  return (
    <>
      {p.feedback ? <div className="lk-field" style={{ overflowWrap: "anywhere" }}>
        <div>Proposal <a className="lk-link" href={feedbackPath(p.id)}><code>{p.id}</code></a></div>
        <div>Team {p.feedback.team} · Release <code>{p.feedback.release}</code></div>
        <div>Incident <code>{p.feedback.incident}</code></div>
        {first ? <div>First decision {first.state} {first.at ? <Time at={first.at} /> : null}
          {first.work && first.work !== p.work ? <> · First task <code>{first.work}</code></> : null}</div> : null}
        {p.feedback.decided_at && p.feedback.decided_at !== first?.at && p.state !== "proposed" ? <div>Current decision {p.state} <Time at={p.feedback.decided_at} /></div> : null}
        {p.state === "rejected" ? <p>This decision started no work.</p> : null}
        {p.state === "proposed" && !p.feedback.can_review ? <p>The original deployment approval is missing. Check the original incident before proposing a new example.</p> : null}
        {p.state === "proposed" && p.feedback.last_unstarted ? <div>The last approved task did not start. Review the example again.</div> : null}
        {p.work ? <div>Current regression task <code>{p.work}</code> {p.work_source && p.work_run ?
          <a className="lk-link" href={href.run(p.work_source, p.work_run)}>Inspect the regression run</a> : p.end ? null : "No linked run recorded yet."}</div>
          : p.state === "accepted" ? <div>No regression task is linked to this decision yet.</div> : null}
        {hexDigest.test(p.feedback.card_sha256) ? <FeedbackEvidence key={p.feedback.card_sha256} id={p.id} work={p.work} card={p.feedback.card_sha256}
          repo={p.repo} incident={p.feedback.incident} release={p.feedback.release} accepted={p.state === "accepted"} can={can} /> : null}
      </div> : p.state === "accepted" && p.work ? <div>{p.work_run ? <a className="lk-link" href={href.work(p.work_run)}>See the work</a> : <a className="lk-link" href="#work">Queued, not started yet. See Work</a>}</div> : null}
      {p.end ? <div style={{ overflowWrap: "anywhere" }}>{p.end}</div> : null}
      <RequestTimeline id={p.id} can={can} />
    </>
  );
}
const stateName = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const STEP_NAME: Record<IncidentStep["id"], string> = { reported: "Reported", cause: "Cause", fix: "Fix", case: "Test that catches it", review: "Reviewed", live: "On production", recovered: "Recovered" };
const STEP_WORD: Record<IncidentStep["state"], string> = { done: "Done", waiting: "Waiting", failed: "Failed", unknown: "Unknown" };
/** The seven steps in their fixed order; one the server left out is unknown, never skipped. */
const allSteps = (got: IncidentStep[]): IncidentStep[] => (Object.keys(STEP_NAME) as IncidentStep["id"][])
  .map((id) => got.find((s) => s.id === id) ?? { id, state: "unknown", say: "This Hub sent nothing for this step.", at: null, by: null, link: null });

/** One incident. Every sentence and every choice is the server's; text from outside is drawn as text. */
export function IncidentCard({ p, can, busy, said, onChoice, onReject, onWithdraw }: { p: Proposal; can: boolean; /** a press of this card is in flight */ busy?: IncidentChoice["id"] | null; said?: { say: string; bad: boolean } | null; onChoice: (c: IncidentChoice) => void; onReject: () => void; onWithdraw?: () => void }): ReactNode {
  const i = p.incident;
  if (!i) return null;
  const steps = i.steps?.length ? allSteps(i.steps) : [], current = steps.findIndex((s) => s.state !== "done");
  return (
    <li className="lk-block" style={{ overflowWrap: "anywhere" }}>
      <strong>{p.title}</strong> <Tag>{stateName(p.state)}</Tag> {i.again ? <Tag>Came back</Tag> : null}
      <p>{i.story}</p>
      {steps.length ? <ol>{steps.map((s, n) => (
        <li key={s.id} aria-current={n === current ? "step" : undefined}>
          <strong>{STEP_NAME[s.id]}</strong> <Tag>{STEP_WORD[s.state] ?? "Unknown"}</Tag>{" "}
          {s.link?.startsWith("https://") ? <a className="lk-link" href={s.link} target="_blank" rel="noreferrer">{s.say}</a> : s.say}
          {s.at ? <> <Time at={s.at} /></> : null}{s.by ? <> by {s.by}</> : null}
        </li>
      ))}</ol> : <p>This Hub does not send the steps of an incident. Update it.</p>}
      <Outcome p={p} can={can} />
      {can && i.choices?.length ? <div className="lk-choices">{i.choices.map((c) => (
        <div key={c.id} className="lk-field">
          {c.path?.startsWith("/v1/") && !c.instead ? <div><Button className="lk-tap" busy={busy === c.id} disabled={!!busy} onClick={() => onChoice(c)}>{c.label}</Button></div> : <div>{c.label}</div>}
          <div className="lk-f3 lk-sm">{c.instead || c.does}</div>
        </div>
      ))}</div> : null}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.say}</Note> : null}
      {can ? <div className="lk-door">
        {p.state === "proposed" ? <Button disabled={!!busy} onClick={onReject}>This is not a problem</Button> : null}
        {p.state === "accepted" || p.state === "rejected" ? <Button disabled={!!busy} onClick={onWithdraw}>Take back</Button> : null}
      </div> : null}
      {can && p.state === "proposed" ? <LookFirst kind="proposal" id={p.id} about={p.title} /> : null}
    </li>
  );
}

export function Proposals() {
  const { data, err, setData, setErr, load, hidden, reading } = useProposals();
  const selected = useRoute().query?.proposal;
  const [accepting, setAccepting] = useState<{ p: Proposal; choice?: IncidentChoice } | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; choice: IncidentChoice } | null>(null);
  const [pressing, setPressing] = useState<Record<string, IncidentChoice["id"] | null>>({});
  const [said, setSaid] = useState<Record<string, { say: string; bad: boolean } | null>>({});
  const decisions = useRef(new Set<string>());
  if (hidden || (err && isOff(err))) return selected ? <div className="lk-pad"><Note>This proposal is unavailable to the current sign-in.</Note></div> : null;
  if (!data) return <div className="lk-pad">{err ? <Unread what="Proposals could not be read." details={err} retry={load} /> : <Loading what="Reading the proposals" />}</div>;
  const mayDecide = data.can.decide && !err && !reading;
  const decide = (p: Proposal, act: "reject" | "withdraw"): void => {
    if (!mayDecide || decisions.current.has(p.id)) return;
    const card = p.feedback?.card_sha256;
    if ((p.kind === "feedback" || p.feedback) && (!card || !hexDigest.test(card))) return;
    decisions.current.add(p.id);
    void decideProposal(p.id, { act, ...(card ? { card } : {}) }).then(d => { setData(d); setErr(null); }, (e: unknown) => setErr(msg(e)))
      .finally(() => { decisions.current.delete(p.id); });
  };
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
  const rows = data.proposals.filter(p => selected === undefined || (p.id === selected && (/^p-[a-f0-9]{16}$/.test(selected) || (/^feedback-[a-f0-9]{64}$/.test(selected) && (p.kind === "feedback" || !!p.feedback)))))
    .sort((a, b) => Number(!!b.incident) - Number(!!a.incident));
  const repair = accepting?.choice;
  const fixedRepo = accepting?.p.feedback ? accepting.p.repo ?? undefined : typeof repair?.body.repo === "string" ? repair.body.repo : undefined;
  const review = accepting && mayDecide && (!accepting.p.feedback || rows.some(p => p.id === accepting.p.id && p.state === "proposed" && p.feedback?.card_sha256 === accepting.p.feedback?.card_sha256)) ? accepting : null;
  // a refused start (a repair that exists) may have moved the card: read it again
  const closeAccept = (): void => { setAccepting(null); if (repair) load(); };
  return (
    <div className="lk-pad"><section className="lk-sect">
      <h2>Proposed from signals</h2>
      <p>{data.say}</p>
      {selected !== undefined ? <a className="lk-link" href={withQuery(href.home(), { flow: "needs" })}>Show all proposals</a> : null}
      {err ? <Note tone="bad">{err} <Button small onClick={load}>Refresh proposals</Button></Note> : null}
      {rows.length ? <ol className="lk-blocks">{rows.map((p) => p.incident ? (
        <IncidentCard key={p.id} p={p} can={mayDecide} busy={pressing[p.id]} said={said[p.id]} onChoice={(c) => choose(p, c)} onReject={() => decide(p, "reject")} onWithdraw={() => decide(p, "withdraw")} />
      ) : (
        <li key={p.id} className="lk-block">
          <strong>{p.title}</strong> <Tag>{stateName(p.state)}</Tag>
          <div>{p.why.replace(/\.?\s*$/, ".")} {p.sources.length ? `From ${p.sources.join(", ")}. ` : ""}<Time at={p.at} />{p.repo ? ` ${p.repo}` : ""}</div>
          <Outcome p={p} can={mayDecide} />
          {p.kind === "feedback" && !p.feedback ? <p>The redacted report could not be confirmed. Review the original incident.</p> : null}
          {mayDecide && (p.kind !== "feedback" && !p.feedback || (p.feedback && hexDigest.test(p.feedback.card_sha256))) ? <div className="lk-door">
            {p.state === "proposed" ? <>{p.feedback ? p.feedback.can_review ? <Button onClick={() => setAccepting({ p })}>Review example</Button> : null : <Button onClick={() => setAccepting({ p })}>Accept</Button>} <Button onClick={() => decide(p, "reject")}>Reject</Button></> : null}
            {(p.state === "accepted" || p.state === "rejected") && (!p.feedback || p.feedback.can_withdraw) ? <Button onClick={() => decide(p, "withdraw")}>Take back</Button> : null}
          </div> : null}
          {p.feedback && p.state === "accepted" && !p.feedback.can_withdraw ? <p>The Hub cannot confirm this task is untouched. Review the original task or run before taking further action.</p> : null}
          {mayDecide && p.state === "proposed" && p.kind !== "feedback" && !p.feedback ? <LookFirst kind="proposal" id={p.id} about={p.title} /> : null}
        </li>
      ))}</ol> : selected !== undefined ? <Empty small title="This proposal is unavailable to the current sign-in" /> : <Empty small title="No proposal yet">Send signals to the address shown in Settings.</Empty>}
      {review ? <Accept p={review.p} repos={data.repos} title={repair ? repair.label : review.p.feedback ? "Review the redacted example" : "Accept this proposal"} fixedRepo={fixedRepo}
        send={(m) => repair ? pressChoice<ProposalsAnswer>(repair, { ...(fixedRepo ? {} : { repo: m.repo }), ...(m.yes ? { yes: true, seen: m.seen } : {}) }) : decideProposal(review.p.id, { act: "accept", ...m, ...(review.p.feedback ? { card: review.p.feedback.card_sha256 } : {}) })}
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
  const [replacing, setReplacing] = useState(false);
  const load = useCallback(() => { getSources().then((d) => { setData(d); setErr(null); }).catch((e: unknown) => setErr(msg(e))); }, []);
  useEffect(load, [load]);
  const run = (p: Promise<SourcesAnswer>, then?: () => void): void => { p.then((d) => { setData(d); setErr(null); then?.(); }).catch((e: unknown) => setErr(msg(e))); };
  if (!data) return err ? <Unread what="The signal sources could not be read." details={err} retry={load} /> : <Loading what="Reading the signal sources" />;
  const remove = (s: SignalSourceRow): void => run(removeSource(s.id), () => toast({ text: `Removed ${s.name}.`, undo: () => run(putSource({ kind: s.kind, name: s.name, secret_ref: s.secret_ref ?? "", ...(s.repo ? { repo: s.repo } : {}), ...(s.label ? { label: s.label } : {}), ...(s.rule ? { rule: s.rule } : {}) })) }));
  const add = (): void => run(putSource({ kind, name, ...(secret ? { secret } : { secret_ref: ref }), ...(repo ? { repo } : {}), ...(kind === "github" ? { label } : {}), ...(kind === "rule" ? { rule: rule.trim() } : {}) }), () => { setName(""); setSecret(""); setRef(""); setRepo(""); setLabel(""); setRule(""); });
  // saving under a name in use replaces that source: its sender, secret and settings
  const taken = data.sources.some((s) => !s.removed && s.name === name.trim());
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
      ))}{data.sources.filter((s) => s.removed && s.secret_from === "kept here").map((s) => (
        <li key={s.id} className="lk-block">
          <strong>{s.name}</strong> <Tag>Removed</Tag>
          <div>Its address refuses every post. Its secret is still kept on this Hub.</div>
          {data.can.add ? <div className="lk-door"><Button onClick={() => run(forgetSourceSecret(s.id))}>Forget the secret</Button></div> : null}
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
        {replacing ? <ConfirmDialog title={`Replace ${name.trim()}?`} say={`A source named ${name.trim()} exists. Saving replaces its sender, secret and settings. Its address stays the same.`} verb="Replace source" onClose={() => setReplacing(false)} onConfirm={() => { setReplacing(false); add(); }} /> : null}
        <Button kind="main" disabled={!kind || !name || (!secret && !ref) || (kind === "github" && (!repo || !label)) || (kind === "rule" && !rule.trim())} onClick={() => (taken ? setReplacing(true) : add())}>Add source</Button>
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
        {data.recent.length && (data.recent_total ?? 0) > data.recent.length ? <p>Showing {data.recent.length} of {data.recent_total} signals, newest first.</p> : null}
        {data.recent.length ? <ul>{data.recent.map((s) => (
          <li key={s.id}><Tag>{s.mark === "stand-in" ? "test copy, not run" : "real"}</Tag> {s.source}{s.customer ? `, ${s.customer}` : ""}: {s.text} <Time at={s.at} /></li>
        ))}</ul> : <Empty small title="Nothing received yet">The last signals will be listed here.</Empty>}
      </>}
    </section>
  );
}
