// Recurring jobs (lines in the code): work that starts by itself, one file each (loki/jobs/<name>.json in the repository), read from GET /v1/jobs and drawn as the Recurring tab of Work:
// the one table, and a panel for a job that says it in sentences (when, what, where, what it may do, who owns it), how it is doing with the server's reason, its last starts with
// label and cost, and the buttons the server listed. Nothing is counted here: the words, the pace and every cost are the server's, and a cost it could not measure reads "not measured".
import { useCallback, useEffect, useRef, useState } from "react";
import { doAction, getLines, HttpError, type JobOffer, type LineRun, type LinesAnswer, type LineView, type NeedAction } from "../api";
import { whenOf } from "../../../../../loki-ts/src/lines/schedule";
import { ageText, Empty, ErrorNote, exactText, FactList, Loading, Money, Note, NotAllowed, Time, proofWord } from "./Status";
import { LabelWord } from "./LabelWord";
import { Button, Checkbox, ConfirmDialog, CopyButton, Dialog, Fold, Select, SidePanel, Switch, TextArea, TextField, toast } from "./Controls";
import { DataTable, usePhone, type Column } from "./Table";
import { ListRow, ListRows } from "./Table";
import { href, useRoute } from "../lib/router";
import { pulse } from "../lib/pulse";
import { useLive } from "../lib/touch";
import { draftFields, useDraft } from "../lib/started";

export const JOBS_NOT_ALLOWED = "Your sign-in may not read the recurring jobs of this Hub. Ask the person who runs it.";
const CAUSE: Record<LineRun["cause"], string> = { schedule: "on schedule", webhook: "from a signed call", once: "started by hand" };
const EVERY_MS = 60_000;
const said = (e: unknown): string => (e instanceof Error && e.message ? e.message : "It did not work.");

export interface JobsState { a: LinesAnswer | null; error: { status: number; message: string } | null; load: () => void }
/** Loads the jobs, and again after a button, on every beat of the page and once a minute while it is open. */
export function useJobs(refresh?: unknown): JobsState {
  const [a, setA] = useState<LinesAnswer | null>(null), [error, setError] = useState<JobsState["error"]>(null);
  const sequence = useRef(0);
  // rejects on a failed read, so useLive does not count it as the last good one
  const read = useCallback((): Promise<void> => {
    const readId = ++sequence.current;
    return getLines().then((x) => {
      if (readId === sequence.current) { setA(x); setError(null); }
    }, (e: unknown) => {
      if (readId === sequence.current) {
        setA(null);
        setError({ status: e instanceof HttpError ? e.status : 0, message: said(e) });
      }
      throw e;
    });
  }, []);
  const load = useCallback((): void => { void read().catch(() => undefined); }, [read]);
  useLive(read, EVERY_MS);
  useEffect(() => { if (refresh !== undefined) load(); }, [refresh, load]);
  return { a, error, load };
}

/** The last result of a job: the proof of its newest start, or what became of it in words. */
function Last({ l }: { l: LineView }) {
  const r = l.runs[0];
  if (l.waits) return <span className="lk-f2">{l.lamp_word}</span>;
  if (!r) return <span className="lk-f3">{l.lamp === "off" ? "Off" : "Never started"}</span>;
  if (r.state === "refused") return <LabelWord label="Did not start" />;
  if (r.state === "skipped_off") return <span className="lk-f3">Skipped, it was off</span>;
  const p = r.label ? proofWord(r.label) : undefined;
  return p ? <span className="lk-line"><LabelWord label={p} /><span className="lk-f3"><Time at={r.fired_at ?? r.due_at} /></span></span> : <span className="lk-line"><span>Started</span><span className="lk-f3"><Time at={r.fired_at ?? r.due_at} /></span></span>;
}
/** When a job starts next: "in 3h", or "now" once its time has come. */
export const nextText = (due: string): string => (Date.parse(due) <= Date.now() ? "now" : ageText(due));
const nextOf = (l: LineView): string => (l.next_due ? nextText(l.next_due) : l.call ? "On a signed call" : "Not scheduled");
const week = (l: LineView) => (l.pace_usd_week === null ? <span className="lk-f3">Not measured</span> : <span>about <Money usd={l.pace_usd_week} /></span>);
/** A job starts work only when it is not off and no yes is waited for: one that waits reads as off until a person turns it on. */
const isOn = (l: LineView): boolean => !l.off && !l.waits;
const toggle = (l: LineView): NeedAction | undefined => l.actions.find((a) => a.id === (isOn(l) ? "off" : "on"));

/** Runs one button the server listed; a button that carries a question to ask or a sentence to confirm opens the job's panel instead. */
function useJobAct(load: () => void): { go: (a: NeedAction) => void; asking: NeedAction | null; ask: (a: NeedAction | null) => void; busy: string | null } {
  const [busy, setBusy] = useState<string | null>(null), [asking, ask] = useState<NeedAction | null>(null);
  const run = (a: NeedAction): void => {
    setBusy(a.id);
    doAction(a, {}).then((t) => { toast({ text: t || "Done" }); pulse(); load(); }, (e) => toast({ text: said(e), error: true })).finally(() => { setBusy(null); ask(null); });
  };
  return { go: (a) => { if (a.method === "LINK") { location.href = a.path; return; } if (a.confirm || a.ask.length) ask(a); else run(a); }, asking, ask, busy };
}

export function Jobs({ jobs, openId, onOpen, onClose, canAdd, adding, setAdding, me }: {
  jobs: JobsState; openId: string | null; onOpen: (id: string) => void; onClose: () => void; canAdd: boolean; adding: boolean; setAdding: (b: boolean) => void; me?: string | null;
}) {
  const { a, error, load } = jobs, phone = usePhone(), act = useJobAct(load);
  const cur = a?.jobs.find((j) => j.id === openId) ?? null;
  // #work/recurring?new=<offer>&repo=<name> opens the form filled from that offer
  const query = useRoute().query, asked = query?.["new"], ready = !!a && canAdd;
  useEffect(() => { if (asked && ready) setAdding(true); }, [asked, ready, setAdding]);
  const columns: Column<LineView>[] = [
    { key: "name", label: "Name", w: 170, cell: (l) => <button type="button" className="lk-name lk-cut lk-long" onClick={() => onOpen(l.id)}>{l.name}</button> },
    { key: "what", label: "What it does", from: 1400, cell: (l) => <span className="lk-cut">{l.what.split("\n")[0]}</span> },
    { key: "repo", label: "Repository", w: 136, from: 1280, cell: (l) => l.repo.replace(/^github\.com\//, "") },
    { key: "when", label: "Schedule", w: 176, from: 1280, cell: (l) => l.when },
    { key: "last", label: "Last result", w: 200, cell: (l) => <Last l={l} /> },
    { key: "next", label: "Next start", w: 104, from: 1280, cell: (l) => nextOf(l) },
    { key: "cost", label: "Estimated a week", w: 148, num: true, from: 1400, cell: (l) => week(l) },
    { key: "on", label: "On", w: 76, num: true, cell: (l) => { const t = toggle(l); return <Switch label={`${l.name} is on`} checked={isOn(l)} disabled={!t || act.busy !== null} onChange={() => { if (t) act.go(t); }} />; } },
  ];
  let body;
  if (error && (error.status === 403 || error.status === 404)) body = <NotAllowed>{JOBS_NOT_ALLOWED}</NotAllowed>;
  else if (!a && error) body = <ErrorNote what={`The recurring jobs could not be read. ${error.message}`} action={<Button onClick={load}>Try again</Button>} details={error.message} />;
  else body = (
    <DataTable<LineView> label="Recurring jobs" columns={columns} rows={a?.jobs ?? []} rowId={(l) => l.id} openId={openId} panel={!!openId && !phone} onPeek={(l) => onOpen(l.id)} loading={!a}
      summary={(l) => ({ title: l.name, facts: `${isOn(l) ? "" : "Off \u00b7 "}${l.repo.replace(/^github\.com\//, "")} · ${l.when}`, right: undefined })}
      empty={<Empty title="No recurring job yet" action={canAdd ? <Button icon="plus" onClick={() => setAdding(true)}>Add a recurring job</Button> : undefined}>Work that starts by itself, at its time or on a signed web call, shows up here.</Empty>} />
  );
  return (
    <>
      <div className="lk-bar lk-even" data-testid="jobs-bar"><span className="lk-f2 lk-sm">Work that starts by itself</span><span className="lk-grow" />{canAdd && a && a.jobs.length > 0 ? <Button icon="plus" onClick={() => setAdding(true)}>Add a recurring job</Button> : null}</div>
      {a && !a.keeper.alive ? <Note>The Hub has not looked at the recurring jobs for a while, so nothing starts by itself until it does.{a.keeper.last_tick_at ? ` It last looked ${ageText(a.keeper.last_tick_at)}.` : ""}</Note> : null}
      {a?.bad.map((b) => <Note key={`${b.repo} ${b.file}`}>The file {b.file} in {b.repo.replace(/^github\.com\//, "")} could not be read, so it starts nothing: {b.why.replace(/\.$/, "")}.</Note>)}
      <div className="lk-scroll" tabIndex={0} role="group" aria-label="Recurring jobs">{body}{a?.jobs.some((j) => j.pace_usd_week !== null) ? <p className="lk-f2 lk-sm">A week's cost is an estimate from the runs of each job that had a known price, not money already spent.</p> : null}</div>
      {cur ? <JobPanel l={cur} onClose={onClose} act={act} /> : null}
      {adding ? <AddJob me={me} offers={a?.offers ?? []} start={asked ? { key: asked, repo: query?.["repo"] } : null} made={() => { pulse(); load(); }} onClose={() => setAdding(false)} /> : null}
      {act.asking ? <AskDialog a={act.asking} onClose={() => act.ask(null)} then={() => { pulse(); load(); }} /> : null}
    </>
  );
}

function JobPanel({ l, onClose, act }: { l: LineView; onClose: () => void; act: ReturnType<typeof useJobAct> }) {
  const [more, setMore] = useState(false);
  const runs = l.runs.slice(0, 20);
  return (
    <SidePanel held title={<span className="lk-cut">{l.name}</span>} onClose={onClose} label="The open job"
      foot={l.actions.map((a) => <Button key={a.id} kind={a.id === "off" || a.id === "put_back" ? "plain" : "quiet"} busy={act.busy === a.id} onClick={() => act.go(a)}>{a.label}</Button>)}>
      <div><h3 className="lk-say">{l.lamp_why}</h3></div>
      <FactList items={[["When", l.when], ["What", l.what], ["Where", l.where], ["It may", l.leave], ["Owner", l.owner], ["Stand-in", l.stand_in], ["Next", l.next_due ? <span key="n" title={exactText(l.next_due)}>{nextText(l.next_due)}</span> : l.call ? "When a signed web call arrives." : "Nothing is set to start."],
        ["Cost", l.usd_total === null ? "Not measured." : <><Money usd={l.usd_total} /> in all. {l.usd_runs} of {l.runs_total} starts had a known price{l.pace_usd_week === null ? "." : `, ${l.pace_say}.`}</>]]} />
      <section className="lk-field"><h3 className="lk-label">Last starts</h3>
        {runs.length === 0 ? <p className="lk-f2">It has not started anything yet.</p> : (
          <ListRows label="Last starts">{runs.map((r) => (
            <ListRow key={r.firing} href={r.run ? href.run(r.run.source_id, r.run.run_id) : undefined}
              title={`${r.label ? r.label.replace("_", " ").toLowerCase() : r.state === "refused" ? "refused" : r.state === "skipped_off" ? "skipped" : "started"}, ${CAUSE[r.cause]}${r.late ? ", late" : ""}`}
              facts={[ageText(r.fired_at ?? r.due_at), r.by ? `by ${r.by}` : "", r.note ?? ""].filter(Boolean).join(" · ")} right={r.state === "fired" ? <Money usd={r.usd} /> : undefined} />))}</ListRows>)}
      </section>
      <Fold label="Details" open={more} onToggle={() => setMore(!more)} />
      {more ? <FactList items={[["File", l.file], ["Id", l.id], ["Web call", l.call ?? ""], ["Turned on by", l.on_by ?? ""], ["Before", l.moved_from ? `An old schedule, ${l.moved_from.replace(/^schedules\.json:/, "")}` : ""], ["Trace", l.trace_id ?? ""]]} /> : null}
    </SidePanel>
  );
}

/** A button that has a question or a sentence to confirm: the same call, with the answers the server asked for. */
function AskDialog({ a, onClose, then }: { a: NeedAction; onClose: () => void; then: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false);
  const ready = a.ask.every((f) => !f.required || (vals[f.name] ?? "").trim() !== "");
  const go = (): void => { setBusy(true); doAction(a, vals).then((t) => { toast({ text: t || "Done" }); then(); onClose(); }, (e) => { toast({ text: said(e), error: true }); setBusy(false); }); };
  if (a.ask.length === 0) return <ConfirmDialog title={a.label} say={a.confirm ?? ""} verb={a.label} busy={busy} onConfirm={go} onClose={onClose} />;
  return (
    <Dialog title={a.label} slim onClose={onClose} foot={<><Button onClick={onClose}>Cancel</Button><Button kind="main" busy={busy} disabled={!ready} onClick={go}>{a.label}</Button></>}>
      {a.confirm ? <p>{a.confirm}</p> : null}
      {a.ask.map((f) => <TextArea key={f.name} label={f.label} value={vals[f.name] ?? ""} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })} />)}
    </Dialog>
  );
}

const WHEN: [string, string][] = [["", "Read it from the sentence"], ["0 2 * * *", "Every day at 02:00"], ["0 9 * * 1-5", "Every weekday at 09:00"], ["0 9 * * 1", "Every Monday at 09:00"], ["*/30 * * * *", "Every 30 minutes"]];
const slug = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const offerId = (o: JobOffer): string => `${o.key} ${o.repo ?? ""}`;
/** The form for a new job: the Hub writes its file. A person who is not on the Hub's own machine gets the file to add to the repository instead. */
function AddJob({ me, offers, start, made, onClose }: { me?: string | null; offers: JobOffer[]; start: { key: string; repo?: string } | null; made: () => void; onClose: () => void }) {
  const first = start ? offers.find((o) => o.key === start.key && (!o.repo || !start.repo || o.repo === start.repo || o.repo.endsWith(`/${start.repo}`))) : undefined;
  // the fields are one draft, over what the form opens with, so a reload keeps them; closing the dialog drops them
  const [kept, setKept] = useDraft(`job.${JSON.stringify([start?.key ?? null, start?.repo ?? null])}`);
  const typed = draftFields(kept) as Partial<{ from: string; name: string; repo: string; cron: string; what: string; opens: boolean }>;
  const { from = first ? offerId(first) : "", name = first ? slug(first.name) : "", repo = first?.repo ?? start?.repo ?? "",
    cron = first ? "0 9 * * 1" : "", what = first?.what ?? "", opens = false } = typed;
  const put = (more: typeof typed): void => setKept(JSON.stringify({ ...typed, ...more }));
  const close = (): void => { setKept(""); onClose(); };
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<{ name: string; text: string; why: string } | null>(null), [bad, setBad] = useState("");
  const offer = offers.find((o) => offerId(o) === from), read = cron ? null : whenOf(what);
  const pick = (id: string): void => {
    const o = offers.find((x) => offerId(x) === id);
    setBad("");
    put(o ? { from: id, what: o.what, name: slug(o.name), cron: "0 9 * * 1", ...(o.repo ? { repo: o.repo } : {}) } : { from: id });
  };
  const make = (): void => {
    if (!what.trim() || !repo.trim()) { setBad("Say what the job should do and in which repository."); return; }
    if (!cron && !read) { setBad("Say how often, for example every Monday, or choose a schedule."); return; }
    const body = { repo: repo.trim(), what: what.trim(), name: slug(name), open_pull_requests: opens, ...(cron ? { cron, zone: "local" } : {}) };
    setBusy(true);
    doAction({ id: "start_again", label: "Make the job", primary: true, method: "POST", path: "/v1/jobs", body, ask: [], confirm: null, instead: null }, {}).then((t) => { toast({ text: t }); made(); close(); }, (e) => {
      setBusy(false);
      const other = e instanceof HttpError && (e.code === "not_here" || e.code === "scope_missing" /* a person signed in from elsewhere */ || e.code === "repo_not_local" || e.status === 404 || e.status === 405);
      if (!other) { setBad(said(e)); return; }
      const who = me || "owner", does = read?.rest ?? what.trim(), id = slug(name) || slug(does.split(" ").slice(0, 5).join(" "));
      const spec = { version: 1, name: id, when: { kind: "schedule", cron: cron || read!.cron, zone: "local" }, what: does, where: ".", leave: { actions: opens ? ["pr.open"] : [] }, owner: who, stand_in: who };
      setFile({ name: id, text: JSON.stringify(spec, null, 2), why: e.code === "scope_missing" ? "The Hub writes this file only for the person it belongs to, on its own machine." : said(e) });
    });
  };
  if (file) {
    return (
      <Dialog title="Add this file to the repository" onClose={close} foot={<><Button onClick={close}>Done</Button><CopyButton text={file.text} label="Copy the file" /></>}>
        <p>{file.why}</p>
        <p>Save it as <b>loki/jobs/{file.name}.json</b>{repo.trim() ? ` in ${repo.trim()}` : ""} and commit it. The Hub reads it, and the job waits in Needs you for a person to turn it on.</p>
        <pre className="lk-code">{file.text}</pre>
      </Dialog>
    );
  }
  return (
    <Dialog title="Add a recurring job" slim onClose={close} foot={<><Button onClick={close}>Cancel</Button><Button kind="main" busy={busy} onClick={make}>Make the job</Button></>}>
      <TextArea label="What should Loki keep doing?" autoFocus value={what} error={bad || undefined} onChange={(e) => { put({ what: e.target.value }); setBad(""); }} help="Say the goal and how often. For example: delete code that nothing uses, every Monday." />
      {read ? <p className="lk-f2">Read from your sentence: {read.say.replace(/^E/, "e")}.</p> : null}
      {offers.length ? <div className="lk-field"><span className="lk-label">Start from</span><Select label="Start from" value={from} options={[{ value: "", label: "Your own words" }, ...offers.map((o) => ({ value: offerId(o), label: o.repo ? `${o.name} in ${o.repo.replace(/^github\.com\//, "")}` : o.name }))]} onChange={pick} /></div> : null}
      {offer?.tests && offer.repo ? <p className="lk-f2">{offer.tests.length === 1 ? "1 test" : `${offer.tests.length} tests`} of {offer.repo.replace(/^github\.com\//, "")} gave two results on the same commit.</p> : null}
      <TextField label="Repository" kind="code" value={repo} onChange={(e) => { put({ repo: e.target.value }); setBad(""); }} help="For example acme/billing-api." />
      <div className="lk-field"><span className="lk-label">Schedule</span><Select label="Schedule" value={cron} options={WHEN.map(([value, label]) => ({ value, label }))} onChange={(v) => { put({ cron: v }); setBad(""); }} /></div>
      <TextField label="Name" kind="name" value={name} onChange={(e) => put({ name: e.target.value })} help="Used for the file name. Left empty, it comes from the sentence." />
      <Checkbox label="This job may open pull requests" checked={opens} onChange={(v) => put({ opens: v })} />
      <p className="lk-f2 lk-sm">Without it the job opens a draft pull request at most.</p>
    </Dialog>
  );
}

/** The jobs of a Hub that has done no work yet, under the first step: nothing while there is none. */
export function Lines({ quiet = false }: { quiet?: boolean }) {
  const { a, error, load } = useJobs();
  if (!a) return quiet ? null : error ? <p className="lk-line" role="status">{[401, 403].includes(error.status) ? JOBS_NOT_ALLOWED : "Recurring jobs could not be read."}
    <Button small onClick={load}>Read again</Button></p> : <Loading what="Reading recurring jobs" rows={1} />;
  if (a.jobs.length === 0) return quiet ? null : <p className="lk-f2">No recurring job yet.</p>;
  return (
    <ListRows label="Recurring jobs">{a.jobs.map((l) => <ListRow key={l.id} href="#work/recurring" title={l.name} facts={`${isOn(l) ? "" : "Off \u00b7 "}${l.repo.replace(/^github\.com\//, "")} · ${l.when}`} />)}</ListRows>
  );
}
