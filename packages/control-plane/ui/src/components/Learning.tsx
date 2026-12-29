// New file: no existing part owns a repository's notes and allowances (Knowledge.tsx is the facts read from sources; nothing draws GET /v1/learning).
// Drawn on the Knowledge tab of one repository, and Delivery on its Delivery tab. The sentences, counts and buttons are the server's: a button shows only when `can` offers it and can_act is true.
// Text that came from outside (note words, reasons, names) is drawn as text nodes, a link only when it is https.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { allowAlone, deliveryOff, deliveryOn, setRehearsal, getDelivery, getLearning, HttpError, startRepair, takeBackAlone, takeBackLesson, tryLesson, acceptLesson, refuseLesson, approveReviewNote, takeBackReviewNote, type NoteSaid, bringBackReviewNote, dropReviewNote, confirmReviewCase, type DeliveryChangeView, type DeliveryOnAsk, type DeliveryView, type AloneKind, type AloneLine, type CandidateView, type Learning as Answer, type LearningDone, type Tally } from "../api";
import { useAct, type Said as SaidLine } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { href, withQuery } from "../lib/router";
import { deliveryHold, deliveryLine } from "../lib/ship";
import { shortSha } from "../lib/detail";
import { Button, Checkbox, ConfirmDialog, Switch, TextField } from "./Controls";
import { Icon } from "./Icon";
import { Said } from "./Shell";
import { DataTable, type Column } from "./Table";
import { Empty, ErrorNote, FactList, Loading, Money, NotAllowed, Note } from "./Status";
import { Mark, type MarkState } from "./Mark";

/** What a person allows, said before the Allow button. */
export const ALLOW_MEANS = "If you allow a kind, Loki answers yes on such a change by itself and your branch rule merges it; the first revert, rollback or incident ends this permission.";

/** The one question asked before a kind is allowed: what it allows and how to take it back. */
export const allowSay = (kind: string): string => `From now on a ${kind} change that is VERIFIED and not held is merged without a reviewer. To take this back, press Take back on the ${kind} row here; the first revert, rollback or incident also ends it.`;

export type LearningAct = "try" | "accept" | "refuse" | "take_back" | "allow" | "take_back_alone";

const link = (url: string | null): ReactNode => { const h = safeHttpsHref(url ?? undefined); return h ? <a href={h} target="_blank" rel="noopener noreferrer">the pull request</a> : null; };
const counts = (label: string, t: Tally): string => `${label}: ${t.n} runs, the mistake came back in ${t.recurred}, ${t.verified} VERIFIED, ${t.settled} settled, ${t.kept} reviewed or checked and stood, ${t.taken_back} taken back.`;

function NoteRow({ c, act, busy, onAct }: { c: CandidateView; act: boolean; busy: boolean; onAct: (a: LearningAct, id: string) => void }) {
  return (
    <div className="lk-sect lk-each" data-testid="learned-note">
      <p>&ldquo;{c.text}&rdquo;</p>
      <p className="lk-f2 lk-sm">{c.state_say} · {c.kind_say}</p>
      <p className="lk-f2 lk-sm">{c.evidence}</p>
      {act && c.can.length ? <p className="lk-line">
        {c.can.includes("try") ? <Button small busy={busy} onClick={() => onAct("try", c.id)}>Try it</Button> : null}
        {c.can.includes("accept") ? <Button small busy={busy} onClick={() => onAct("accept", c.id)}>I did this</Button> : null}
        {c.can.includes("refuse") ? <Button small busy={busy} onClick={() => onAct("refuse", c.id)}>Refuse</Button> : null}
        {c.can.includes("take_back") ? <Button small busy={busy} onClick={() => onAct("take_back", c.id)}>Take back</Button> : null}
      </p> : null}
      <details><summary className="lk-tap">Details</summary><p className="lk-f3 lk-xs">{counts("Watched", c.observe)}</p>{c.trial.n ? <p className="lk-f3 lk-xs">{counts("Tried", c.trial)}</p> : null}{c.why ? <p className="lk-f3 lk-xs">{c.why}</p> : null}</details>
    </div>
  );
}

/** A kind with no record at all: said once for all of them, not a row each. A kind that always needs a person says so in its own row. */
const isNew = (k: AloneKind, log: readonly AloneLine[]): boolean => !k.allowed && !k.can.length && !k.taken_back && k.record.settled === 0 && /settled/.test(k.say) && !log.some((l) => l.category === k.category);

function KindRow({ k, log, act, busy, onAct }: { k: AloneKind; log: AloneLine[]; act: boolean; busy: boolean; onAct: (a: LearningAct, id: string) => void }) {
  const [asked, setAsked] = useState(false);
  return (
    <div className="lk-sect lk-each" data-testid="alone-kind">
      <p className="lk-name">{k.category}</p>
      <p>{k.say}</p>
      {k.taken_back && link(k.taken_back.pr_url) ? <p className="lk-f2 lk-sm">It was taken back because of {link(k.taken_back.pr_url)}.</p> : null}
      {act && k.can.length ? <p className="lk-line">
        {k.can.includes("allow") ? <Button small busy={busy} onClick={() => setAsked(true)}>Allow</Button> : null}
        {k.can.includes("take_back") ? <Button small busy={busy} onClick={() => onAct("take_back_alone", k.category)}>Take back</Button> : null}
      </p> : null}
      {asked ? <ConfirmDialog title={`Allow ${k.category} changes to merge without a reviewer?`} say={allowSay(k.category)} verb="Allow" busy={busy} onClose={() => setAsked(false)} onConfirm={() => { setAsked(false); onAct("allow", k.category); }} /> : null}
      {log.length ? <details><summary className="lk-tap">Details</summary>{log.map((l, i) => <p key={i} className="lk-f3 lk-xs">{day(l.at)}: {l.act === "allow" ? "allowed" : "taken back"}{l.by ? ` by ${l.by}` : ""}{l.why ? `, ${l.why}` : ""}{l.record ? `. ${l.record.say}` : ""} {link(l.pr_url)}</p>)}</details> : null}
    </div>
  );
}

const list = (title: string, items: string[]): ReactNode => (items.length ? <><p className="lk-f2 lk-sm">{title}</p><ul className="lk-left">{items.map((x, i) => <li key={i} className="lk-sm"><Icon id="dash" /><span>{x}</span><span /></li>)}</ul></> : null);
/** What the fields of the switch ask for; an empty field asks for nothing, and a limit that is not a number above zero is left out (the view says so and holds the switch). */
export function onAsk(limit: string, until: string, targets: string): DeliveryOnAsk {
  const t = targets.trim() ? targets.split(",").map((x) => x.trim()) : [], n = Number(limit);
  return { ...(t.length ? { targets: t } : {}), ...(until ? { until } : {}), ...(limit.trim() && Number.isFinite(n) && n > 0 ? { limit_usd: n } : {}) };
}
/** An empty input selects every target visible on this page, never a target added after it was read. */
export function reviewedTargets(available: DeliveryView["available_targets"], ask: DeliveryOnAsk): DeliveryOnAsk | string {
  if (!available || available.some((t) => !t.name || !/^[0-9a-f]{64}$/.test(t.target_sha256) || typeof t.rehearsal !== "boolean"))
    return "This Hub did not report the deployment settings. Refresh before turning delivery on.";
  const choices = new Map(available.map((t) => [t.name, t.target_sha256]));
  const targets = ask.targets ?? [...choices.keys()];
  if ((targets.length === 0 && available.length > 0) || choices.size !== available.length || new Set(targets).size !== targets.length || targets.some((t) => !choices.has(t)))
    return "Use each listed target at most once. Refresh if a target is missing.";
  return targets.length ? { ...ask, targets, target_sha256: targets.map((t) => choices.get(t)!) } : { ...ask, merge_only: true };
}
const over = (c: DeliveryChangeView): boolean => c.state === "stayed" || c.state === "stopped";
type Repair = NonNullable<DeliveryView["taken_back"][number]["repair"]>;
/** Only older Hubs identify active repairs by their start message. */
const waitsOnPerson = (c: DeliveryChangeView, repair?: Repair): boolean => !!c.waits || (c.state === "waiting_for_yes" && !c.auto_rehearse) || c.state === "waiting_for_merge" || (c.state === "taken_back" && !(repair?.active ?? repair?.say.startsWith("Loki started a repair for this change")));

/** The seal of a change: it holds no count of its lines, so the ring stays dotted. A change that was stopped or taken back is never drawn as merged. */
const markOf = (c: DeliveryChangeView, repair?: Repair): MarkState => (waitsOnPerson(c, repair) ? "waiting" : c.state === "stayed" ? "merged" : c.state === "stopped" || c.state === "taken_back" ? "closed" : "running");

/** The press for a change that was taken back, also by a person: such a change has no card in Needs you. */
function RepairPress({ busy, onRepair }: { busy: boolean; onRepair: () => void }) {
  const [asked, setAsked] = useState(false);
  return <><br /><Button small className="lk-tap" busy={busy} onClick={() => setAsked(true)}>Start a repair</Button>
    {asked ? <ConfirmDialog title="Start a repair?" say="Loki starts one piece of work that looks for the cause and proposes a fix as a new pull request. It costs one run." verb="Start a repair" busy={busy} onClose={() => setAsked(false)} onConfirm={() => { setAsked(false); onRepair(); }} /> : null}</>;
}

function ChangeLines({ rows, reverts, repairs, can, busy, onRepair, held }: { held?: boolean; rows: readonly DeliveryChangeView[]; reverts: ReadonlyMap<string, string | null>; repairs: ReadonlyMap<string, Repair>; /** the changes this viewer may start a repair for */ can: ReadonlySet<string>; busy: boolean; onRepair?: ((change: string) => void) | undefined }) {
  return <ul className="lk-left">{rows.map((c) => {
    const pr = safeHttpsHref(c.pr_url), back = safeHttpsHref(reverts.get(c.change) ?? undefined), repair = repairs.get(c.change);
    return (
      <li key={c.change}><Mark state={markOf(c, repair)} />
        <span>{c.run_id ? <a className="lk-link" href={href.work(c.run_id)}>{c.title}</a> : c.title}{pr ? <> <a className="lk-link lk-sm" href={pr} target="_blank" rel="noopener noreferrer" aria-label={`Pull request of ${c.title}`}>Pull request</a></> : null}<br /><span className="lk-f2 lk-sm">{held && c.state === "waiting_for_yes" ? "Approval is paused until delivery review is complete." : deliveryLine(c)}{back ? <> <a className="lk-link" href={back} target="_blank" rel="noopener noreferrer">The pull request that reverts it</a></> : null}</span>{repair ? <><br /><span className="lk-f2 lk-sm">{repair.say}{repair.work ? <> <a className="lk-link" href={href.work(repair.work)}>Open the repair</a></> : null}</span></> : null}{onRepair && can.has(c.change) ? <RepairPress busy={busy} onRepair={() => onRepair(c.change)} /> : null}</span><span /></li>
    );
  })}</ul>;
}

const holdTitles = {
  cancellation: "Confirm merge cancellation",
  confirmation: "Waiting for confirmation",
  approval: "Approval needs review",
  unreadable: "Delivery history needs review",
};

function DeliveryReview({ data, hold, onRetry }: { data: DeliveryView; hold: NonNullable<DeliveryView["hold"]>; onRetry: () => void }) {
  const row = data.changes.find(c => c.change === hold.change);
  const link = safeHttpsHref(row?.pr_url);
  const revision = (sha?: string | null) => sha ? <span title={sha} className="lk-mono">{shortSha(sha)}</span> : null;
  return <section className="lk-note lk-sect" aria-label="Delivery review">
    <h3>{holdTitles[hold.kind]}</h3>
    <p role="status">{hold.say}</p>
    {row ? <>
      <p className="lk-long">{row.run_id ? <a className="lk-link" href={href.work(row.run_id)}>{row.title}</a> : row.title}</p>
      <FactList items={[
        ["Pull request", link ? <a className="lk-link" href={link} target="_blank" rel="noopener noreferrer">#{row.change}</a> : "#" + row.change],
        ["PR revision", revision(row.head)], ["Merge requested", row.armed_head !== row.head ? revision(row.armed_head) : null],
        ["Merged commit", revision(row.merge_commit)],
      ]} />
    </> : null}
    <p className="lk-f2 lk-sm">Production approval and new repairs wait until this is resolved.</p>
    <div className="lk-line"><Button small onClick={onRetry}>Refresh delivery</Button>
      <a className="lk-link lk-sm" href={withQuery(href.hub("deploys"), { repo: data.repo.replace(/^github\.com\//, "") })}>Review deployments</a>
    </div>
  </section>;
}

type ChangeRehearsal = (enabled: boolean, review: string) => void;

function RehearsalControl({ data, busy, onChange }: { data: DeliveryView; busy: boolean; onChange: ChangeRehearsal }) {
  const choice = data.rehearsal_control;
  if (!choice || typeof choice.enabled !== "boolean" || !/^[a-f0-9]{64}$/.test(choice.review)) return null;
  const { enabled, target, target_sha256, review } = choice;
  // A hold prevents new permissions. Keep the separate revocation available.
  if (!enabled && (deliveryHold(data) || !target || !/^[a-f0-9]{64}$/.test(target_sha256) ||
      data.state.targets.length !== 1 || data.state.targets[0] !== target ||
      !data.available_targets?.some(t => t.name === target && t.rehearsal && t.target_sha256 === target_sha256))) return null;
  return <section aria-label="Automatic local rehearsal" className="lk-rehearsal lk-sect">
    <h3>Automatic local rehearsal <span className="lk-f2">{enabled ? "On" : "Off"}</span></h3>
    <p className="lk-sm lk-long lk-f2">{data.repo} / {target}</p>
    {enabled ? <div className="lk-line">
      <Button small busy={busy} onClick={() => onChange(false, review)}>Disable automatic rehearsal</Button>
      <span className="lk-sm lk-f2">Delivery stays on.</span>
    </div> : <details key={review}>
      <summary className="lk-tap">Review automatic rehearsal</summary>
      <div className="lk-sect">
        <p>For each future build with one eligible change, Loki reruns customer checks on staging. If they pass, it rehearses the rollout locally.</p>
        <p>Delivery and merge rules stay the same. This grants no permission to deploy to production.</p>
        <p className="lk-sm lk-long">Target SHA-256 <code className="lk-mono">{target_sha256}</code></p>
        <div className="lk-line"><Button small kind="main" busy={busy} onClick={() => onChange(true, review)}>Enable automatic rehearsal</Button></div>
      </div>
    </details>}
  </section>;
}

/** Delivery of one repository (the Live line of its About), pure in its props: what it is doing now, what it spent and the switch come first while it is on; what the press will mean comes first while it is
 *  off. The switch is drawn only when `can` offers the press, and the sentences are the server's. */
export function DeliverSwitchView({ data, err, busy, said, onRetry, onOn, onOff, onRepair, onRehearsal }: { data: DeliveryView | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onOn: (ask: DeliveryOnAsk) => void; onOff: () => void; onRehearsal?: ChangeRehearsal | undefined; onRepair?: (change: string) => void }) {
  const [limit, setLimit] = useState(""), [badLimit, setBadLimit] = useState(false), [until, setUntil] = useState(""), [targets, setTargets] = useState("");
  const wrap = (body: ReactNode): ReactNode => <section className="lk-pad"><section className="lk-sect" data-testid="delivery" aria-label="Delivery"><h2>Delivery</h2>{body}</section></section>;
  if (err?.status === 403 || err?.status === 404) return wrap(<NotAllowed>You are not allowed to read whether changes are delivered here. Ask an admin of this Hub.</NotAllowed>);
  if (err) return wrap(<ErrorNote title="Delivery could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading whether changes are delivered here" rows={2} />);
  const hold = deliveryHold(data);
  const on = data.state.on, press = (on || !hold) && data.can.includes(on ? "off" : "on");
  // a limit that would be left out is never a yes to spending without one
  const wrongLimit = badLimit || (limit.trim() !== "" && onAsk(limit, "", "").limit_usd === undefined);
  const ask = reviewedTargets(data.available_targets, onAsk(limit, until, targets));
  const flip = press ? <p className="lk-line"><Switch label="Deliver the changes of this repository" checked={on} disabled={busy || (!on && (wrongLimit || typeof ask === "string"))} onChange={(v) => { if (!v) onOff(); else if (typeof ask !== "string" && !wrongLimit) onOn(ask); }} /><span>Deliver the changes of this repository{on ? <span className="lk-f2 lk-sm"> (switch it off to stop)</span> : null}</span></p>
    : (hold && !on) || /An administrator can turn it on/.test(data.say) ? null : <NotAllowed>You can read this. An administrator turns delivery on; a person who may start here can turn it off.</NotAllowed>;
  const means = <>{list("Loki will:", data.will)}{list("Still yours:", data.still_yours)}</>;
  const facts = (
    <>
      <p className="lk-f2 lk-sm">Money limit: {data.limit_say}.{on && data.state.limit_usd === null ? <> Spent since it was turned on: <Money usd={data.state.spent_usd} />.</> : null}</p>
      <p className="lk-f2 lk-sm">{data.price.say}</p>
      {on ? <p className="lk-f2 lk-sm">{data.state.targets.length ? `Deploys to: ${data.state.targets.join(", ")}.` : "No deploy target is set, so Loki stops at the merge."}</p> : null}
      <p className="lk-f2 lk-sm">Journeys: {data.journeys.say} <a className="lk-link" href={href.repo(data.repo.replace(/^github\.com\//, ""), "checks")}>See the journeys</a></p>
      <p className="lk-f2 lk-sm">{data.host.say}</p>
    </>
  );
  const reverts = new Map(data.taken_back.map((t) => [t.change, t.revert_url]));
  const repairs = new Map(data.taken_back.flatMap((t) => (t.repair ? [[t.change, t.repair] as const] : [])));
  const can = new Set(data.taken_back.filter((t) => !hold && t.can_repair === true).map((t) => t.change));
  const now = data.changes.filter((c) => !over(c)), past = data.changes.filter(over);
  const work = (
    <>
      {!hold && data.batches.map((b) => <Note key={`${b.target} ${b.commit}`}>{b.say}{data.can.includes("off") ? <>{" "}<a className="lk-link" href={`#home?open=${encodeURIComponent(`delivery:${data.repo.replace(/^github\.com\//, "")}:${b.target}:${b.commit}`)}`}>{b.rehearsal ? "Review this rehearsal" : "Say yes or look first"}</a></> : null}</Note>)}
      {now.length ? <><h3 className="lk-h2">Changes</h3><ChangeLines held={!!hold} rows={now} reverts={reverts} repairs={repairs} can={can} busy={busy} onRepair={onRepair} /></> : on && !hold ? <Empty small title="No change is being delivered now" action={<Button onClick={onRetry}>Read again</Button>}>The next pull request Loki opens here shows up in this place.</Empty> : null}
      {past.length ? <details><summary className="lk-tap">Finished ({past.length})</summary><ChangeLines rows={past} reverts={reverts} repairs={repairs} can={can} busy={busy} onRepair={onRepair} /></details> : null}
    </>
  );
  return wrap(
    <>
      <Said said={said && !said.bad && said.t.trim() === data.say.trim() ? null : said} />
      {hold ? <DeliveryReview data={data} hold={hold} onRetry={onRetry} /> : null}
      {(!hold || !data.say.includes(hold.say)) ? <p role="status">{data.say}</p> : null}
      {on ? <>{flip}{facts}</> : <>
        {work}{means}{facts}
        {press ? <>
          <TextField label="Money limit in dollars (optional)" help="Empty means no limit. At the limit Loki starts no new run here." error={wrongLimit ? "Write a number above zero, or leave it empty for no limit." : undefined} type="number" min="0" step="any" value={limit} onChange={(e) => { setLimit(e.target.value); setBadLimit(e.target.validity?.badInput === true); }} />
          <TextField label="End date (optional)" help="Empty means it stays on until somebody turns it off." type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
          {data.available_targets?.length ? <>
            <TextField label="Where to deploy (optional)" help="Separate target names with commas. Leave blank to include every target listed below." kind="code" value={targets} onChange={(e) => setTargets(e.target.value)} autoComplete="off" />
            <ul className="lk-left">{data.available_targets.map((t) => <li key={t.name}><span className="lk-long">{t.name} {t.rehearsal ? "(rehearsal only)" : "(deployment)"}</span><code title={t.target_sha256}>{t.target_sha256.slice(0, 12)}</code></li>)}</ul>
          </> : data.available_targets ? <p>No deploy targets. Delivery stops at the merge.</p> : null}
          {typeof ask === "string" ? <Note tone="bad">{ask} <Button small onClick={onRetry}>Refresh targets</Button></Note> : null}
        </> : null}
        {flip}
      </>}
      {on && onRehearsal ? <RehearsalControl data={data} busy={busy} onChange={onRehearsal} /> : null}
      {on ? work : null}
      {on ? <details><summary className="lk-tap">What Loki does and what stays yours</summary>{means}</details> : null}
    </>,
  );
}

/** The Delivery tab of one repository. */
export function Delivery({ repo }: { repo: string }) {
  const [result, setResult] = useState<{ repo: string; data: DeliveryView; read: number } | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    getDelivery(repo).then((data) => {
      if (live) { setResult({ repo, data, read: again }); setErr(null); }
    }, (e: unknown) => {
      if (live) { setResult(null); setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); }
    });
    return () => { live = false; };
  }, [repo, again]);
  const { busy, said, act } = useAct(retry);
  // Success refreshes through useAct. Also discard the reviewed decision on refusal or lost response.
  const rehearsal: ChangeRehearsal = (enabled, review) => {
    if (!busy) void act(() => setRehearsal(repo, enabled, review)).then(ok => { if (!ok) retry(); });
  };
  return <DeliverSwitchView key={repo} onRehearsal={result?.read === again ? rehearsal : undefined} data={result?.repo === repo ? result.data : null} err={err} busy={busy} said={said} onRetry={retry} onOn={(a) => { if (!busy) void act(() => deliveryOn(repo, a)); }} onOff={() => { if (!busy) void act(() => deliveryOff(repo)); }} onRepair={(change) => { if (!busy) void act(() => startRepair(repo, change)); }} />;
}

/** What GET /v1/learning adds about the reviews it read by itself. */
type NoteCase = { id: string; state: "proposed" | "confirmed"; bug: string; shown: string; since?: string | null };
type ScoreRow = { arm: string; model: string | null; runs: number; found: number; of: number; extra: number | null; usd: number | null };
type Scores = { at: string; cases: number; rows: ScoreRow[] };
type Reviews = { read?: { say: string }; review_notes?: { id: string; text: string; pr_url: string; number: number; shown?: string; from?: "review" | "taken_back" | "closed"; case?: NoteCase | null }[]; reviewer_scores?: Scores | null; /** notes a person dropped, their words outside text */ dropped?: { id: string; text: string; dropped_at: string }[]; /** notes a person said yes to, and whether a run reads each */ approved?: ApprovedNote[] };
type ApprovedNote = { id: string; text: string; read: boolean; say: string };
const brief = (s: string): string => (s.length > 120 ? `${s.slice(0, 117)}...` : s);

const shortDay = (iso: string): string => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? day(iso) : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }); };

const SCORE_COLUMNS: Column<ScoreRow>[] = [
  { key: "model", label: "Model", cell: (r) => `${r.model ?? "model not recorded"}${r.arm === "B" ? ", plain instruction" : ""}` },
  { key: "found", label: "Found", w: 110, num: true, cell: (r) => (r.of ? `${r.found} of ${r.of}` : "not measured") },
  { key: "extra", label: "Extra findings", w: 130, num: true, cell: (r) => (r.extra === null ? "not measured" : r.extra.toFixed(1)) },
  { key: "usd", label: "Cost for each review", w: 170, num: true, cell: (r) => <Money usd={r.usd} /> },
  { key: "runs", label: "Runs", w: 80, num: true, cell: (r) => r.runs },
];

/** What `loki review eval report` measured on the confirmed cases; the Hub calls no model. */
function ReviewerScore({ scores }: { scores: Scores | null }) {
  return (
    <div className="lk-sect" data-testid="reviewer-score">
      <p className="lk-name">How the reviewer does on this repository&apos;s own taken back changes</p>
      {scores && scores.rows.length ? <>
        <DataTable label="Reviewer scores" columns={SCORE_COLUMNS} rows={scores.rows} rowId={(r) => `${r.arm} ${r.model ?? ""}`} wrap />
        <p className="lk-f2 lk-sm">{scores.cases} confirmed {scores.cases === 1 ? "case" : "cases"}, scored on {shortDay(scores.at)}.</p>
      </> : <p className="lk-f2 lk-sm">Not measured yet. In this repository, run loki review eval run, then loki review eval report.</p>}
    </div>
  );
}

function ReviewNoteRow({ n, busy, older = [], onApprove, onDrop, onCase }: { /** the approved notes a yes to this one may replace */ older?: ApprovedNote[]; onCase?: ((id: string, shown: string) => void) | undefined; n: NonNullable<Reviews["review_notes"]>[number]; busy: boolean; onApprove?: ((id: string, shown: string, said: NoteSaid) => void) | undefined; onDrop?: ((id: string, shown: string) => void) | undefined }) {
  const [asked, setAsked] = useState(false), [chosen, setChosen] = useState<string[]>([]), [until, setUntil] = useState("");
  const replaces = chosen.filter((id) => older.some((o) => o.id === id));
  const given = [...(replaces.length ? [`replaces ${replaces.length} older ${replaces.length === 1 ? "note" : "notes"}`] : []), ...(until.trim() ? [`ends: ${until.trim()}`] : [])].join(", ");
  const h = safeHttpsHref(n.pr_url);
  const origin = n.from === "taken_back" ? `From #${n.number}, which was merged and then taken back` : `From the review of #${n.number}${n.from === "closed" ? ", which was closed without merging" : ""}`;
  return (
    <div className="lk-sect lk-each" data-testid="review-note">
      <p>&ldquo;{n.text}&rdquo;</p>
      <p className="lk-f2 lk-sm">{h ? <a className="lk-link lk-tap" href={h} target="_blank" rel="noopener noreferrer">{origin}</a> : origin} · Proposed: no run reads it until a person approves it.</p>
      {n.case?.state === "proposed" ? <>
        <p className="lk-sm">Loki found this change and the lines its revert touched. As a test, it asks: does the reviewer find this bug?</p>
        <p className="lk-f2 lk-sm">{n.case.bug}</p>
        {onCase ? <p className="lk-line"><Button small busy={busy} onClick={() => onCase(n.case!.id, n.case!.shown)}>Use this as a test for the reviewer</Button></p> : null}
      </> : null}
      {n.case?.state === "confirmed" ? <p className="lk-f2 lk-sm">A test for the reviewer{n.case.since ? ` since ${shortDay(n.case.since)}` : ""}.</p> : null}
      {onApprove && n.shown ? <details data-testid="note-said"><summary className="lk-tap">{given ? `With your yes: ${given}` : "It replaces an older note, or has an end"}</summary>
        {older.length ? <p className="lk-f2 lk-sm">Choose what it replaces. An older note is kept, and no run reads it. Take the yes back and it is read again.</p> : <p className="lk-f2 lk-sm">There is no approved note here that it could replace.</p>}
        {older.map((o) => <Checkbox key={o.id} label={brief(o.text)} checked={replaces.includes(o.id)} onChange={(on) => setChosen(on ? [...replaces, o.id] : replaces.filter((x) => x !== o.id))} />)}
        <TextField label="Ends (you can leave this empty)" help="A last day, like 2027-03-31. Or a package and a version, like react@19: it ends when this project is on that version or later." value={until} onChange={(e) => setUntil(e.target.value)} autoComplete="off" />
      </details> : null}
      {(onApprove || onDrop) && n.shown ? <p className="lk-line">
        {onApprove ? <Button small busy={busy} onClick={() => onApprove(n.id, n.shown!, { ...(replaces.length ? { replaces } : {}), ...(until.trim() ? { until: until.trim() } : {}) })}>Yes, later runs may read it</Button> : null}
        {onDrop ? <Button small busy={busy} onClick={() => setAsked(true)}>No, drop it</Button> : null}
      </p> : null}
      {asked && onDrop && n.shown ? <ConfirmDialog title="Drop this note?" say="The note is removed. Runs never read it." verb="No, drop it" busy={busy} onClose={() => setAsked(false)} onConfirm={() => { setAsked(false); onDrop(n.id, n.shown!); }} /> : null}
    </div>
  );
}

/** The three sections, pure in their props. */
export function LearningView({ data, err, busy, said, onRetry, onAct, onApprove, onDrop, onCase, onBringBack, onTakeBackYes, delivery = null }: { data: (Answer & Reviews) | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: (a: LearningAct, id: string) => void; onApprove?: (id: string, shown: string, said: NoteSaid) => void; onDrop?: (id: string, shown: string) => void; onCase?: (id: string, shown: string) => void; onBringBack?: (id: string) => void; onTakeBackYes?: (id: string) => void; /** the way to the Delivery tab */ delivery?: ReactNode }) {
  const wrap = (body: ReactNode): ReactNode => <section className="lk-pad" data-testid="learning">{body}</section>;
  if (err?.status === 403 || err?.status === 404) return wrap(<NotAllowed>You are not allowed to read what Loki learned here. Ask an admin of this Hub.</NotAllowed>);
  if (err && !data) return wrap(<ErrorNote title="What Loki learned could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading what Loki learned here" rows={3} />);
  const readSay = data.read ? <p role="status">{data.read.say}</p> : null;
  const notes = data.review_notes ?? [];
  const reviewRows = notes.map((n) => <ReviewNoteRow key={n.id} n={n} busy={busy} older={(data.approved ?? []).filter((o) => o.read)} onApprove={data.local && data.can_act ? onApprove : undefined} onDrop={data.local && data.can_act ? onDrop : undefined} onCase={data.local && data.can_act ? onCase : undefined} />);
  if (!data.local) return wrap(<>{readSay}<p className="lk-f2">{data.say}</p></>);
  const { loop, alone, people, can_act: act } = data;
  const again = <Button onClick={onRetry}>Read again</Button>;
  const unread = (what: string): ReactNode => <ErrorNote title="This part could not be read" what={what} action={<Button onClick={onRetry}>Try again</Button>} />;
  return wrap(
    <>
      <Said said={said} />
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
      {act ? null : <NotAllowed>You can read this. Only the owner, or a person of this repository's organisation, can try a note or allow a kind.</NotAllowed>}
      <section className="lk-sect" aria-label="What Loki learned here">
        <h2>What Loki learned here</h2>
        {readSay}
        {reviewRows}
        {data.approved?.length ? <details><summary className="lk-tap">Approved ({data.approved.length})</summary>{data.approved.map((n) => (
          <div key={n.id} className="lk-sect lk-each" data-testid="approved-note">
            <p>&ldquo;{n.text}&rdquo;</p>
            <p className="lk-f2 lk-sm">{n.say}</p>
            {act && onTakeBackYes ? <p className="lk-line"><Button small busy={busy} onClick={() => onTakeBackYes(n.id)}>Take back the yes</Button></p> : null}
          </div>
        ))}</details> : null}
        {data.dropped?.length ? <details><summary className="lk-tap">Dropped ({data.dropped.length})</summary>{data.dropped.map((n) => (
          <div key={n.id} className="lk-sect lk-each" data-testid="dropped-note">
            <p>&ldquo;{n.text}&rdquo;</p>
            <p className="lk-f2 lk-sm">Dropped on {day(n.dropped_at)}. Runs never read it.</p>
            {act && onBringBack ? <p className="lk-line"><Button small busy={busy} onClick={() => onBringBack(n.id)}>Bring back</Button></p> : null}
          </div>
        ))}</details> : null}
        <ReviewerScore scores={data.reviewer_scores ?? null} />
        {loop ? <>
          <p>{loop.say}</p>
          {loop.candidates.length ? loop.candidates.map((c) => <NoteRow key={c.id} c={c} act={act} busy={busy} onAct={onAct} />) : notes.length ? null : <Empty small icon="book" title="No note yet" action={again}>{loop.mode_say}</Empty>}
          {loop.note && loop.candidates.length ? <p className="lk-f3 lk-xs">{loop.note}</p> : null}
        </> : unread(data.loop_say ?? "")}
      </section>
      <section className="lk-sect" aria-label="What Loki may do alone here">
        <h2>What Loki may do alone here</h2>
        {alone ? <>
          <p>{alone.say}</p>
          {act && alone.kinds.some((k) => k.can.includes("allow")) ? <Note>{ALLOW_MEANS}</Note> : null}
          {alone.kinds.length ? <>{alone.kinds.filter((k) => !isNew(k, alone.log)).map((k) => <KindRow key={k.category} k={k} log={alone.log.filter((l) => l.category === k.category)} act={act} busy={busy} onAct={onAct} />)}{(() => { const fresh = alone.kinds.filter((k) => isNew(k, alone.log)).map((k) => k.category); return fresh.length ? <p data-testid="alone-new" className="lk-f2">{fresh.length === 1 ? "This kind has no settled change yet and needs a reviewer" : "These kinds have no settled change yet and need a reviewer"}: {fresh.join(", ")}.</p> : null; })()}</> : <Empty small title="No kind of change yet" action={again}>Loki merges nothing by itself here.</Empty>}
        </> : unread(data.alone_say ?? "")}
        {delivery}
      </section>
      <section className="lk-sect" aria-label="What people's own changes show">
        <h2>What people&apos;s own changes show</h2>
        {people ? <p><span className="lk-f3">People, not Loki: </span>{people.say}</p> : data.people_say ? unread(data.people_say) : <Empty small title="No record of people's changes yet" action={again}>Nothing has been read from this repository's history.</Empty>}
      </section>
    </>,
  );
}

export const learningMessage = (result: LearningDone) => ({ t: result.say, warn: result.reach_complete === false });
const CALL: Record<LearningAct, (repo: string, id: string) => Promise<LearningDone>> = { try: tryLesson, accept: acceptLesson, refuse: refuseLesson, take_back: takeBackLesson, allow: allowAlone, take_back_alone: takeBackAlone };

export function Learning({ repo }: { repo: string }) {
  const [data, setData] = useState<(Answer & Reviews) | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    getLearning(repo).then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  // useAct shows the server's sentence, calls pulse() and, on success, reads again
  const { busy, said, act } = useAct(retry);
  return <LearningView delivery={<p className="lk-f2 lk-sm">Loki can request automatic merge. Production still requires approval. <a className="lk-link" href={href.repo(repo, "live")}>Open Live</a></p>} data={data} err={err} busy={busy} said={said} onRetry={retry} onAct={(a, id) => { if (!busy) void act(async () => learningMessage(await CALL[a](repo, id))); }} onApprove={(id, shown, given) => { if (!busy) void act(async () => (await approveReviewNote(repo, id, shown, given)).say); }} onTakeBackYes={(id) => { if (!busy) void act(async () => (await takeBackReviewNote(repo, id)).say); }} onDrop={(id, shown) => { if (!busy) void act(async () => (await dropReviewNote(repo, id, shown)).say); }} onCase={(id, shown) => { if (!busy) void act(async () => (await confirmReviewCase(repo, id, shown)).say); }} onBringBack={(id) => { if (!busy) void act(async () => (await bringBackReviewNote(repo, id)).say); }} />;
}
