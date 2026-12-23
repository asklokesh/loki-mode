// Needs you, the one page for everything that waits on a person (#needs). What waits is the server's answer (GET /v1/needs): its order, its six groups, its count and its
// buttons. Nothing here is counted, ordered or worded by the browser. One grouped table; a row opens in place in the side panel (the question card with its answers, or the
// result, what to do now, the promises, how closely to read a change, and the buttons the server said exist for this viewer, run through doAction).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { actOnGoal, doAction, sendJson, getMe, getQuestionState, HttpError, markSeen, NEED_GROUPS, GROUP_WORDS, postDecision, undoSeen, type Need, type NeedAction, type NeedGroup, type NeedsAnswer, type QuestionState, type RiskView } from "../api";
import { useAct, useNeeds } from "../lib/data";
import { pulse } from "../lib/pulse";
import { safeHttpsHref, resultSay, sigUnchecked } from "../lib/model";
import { labelText } from "../lib/pages";
import { href, questionOf, setQuery, useRoute, withQuery } from "../lib/router";
import { BulkBar, DataTable, FilterBar, type Column, type Group } from "./Table";
import { Button, Dialog, MenuButton, SidePanel, Tabs, TextArea, TextField, toast, Select, Tip } from "./Controls";
import { useTouch } from "../lib/touch";
import { Icon, type IconId, type Tone } from "./Icon";
import { FactList, Empty, ErrorNote, Note, Person, Proof, RepoName, Tag, Time, proofWord } from "./Status";
import { PromiseList } from "./Run";
import { PausedPlaces } from "./PausedPlaces";
import { firstSentence, QuestionCard } from "./QuestionCard";
import { useFrame } from "./Shell";
import { Proposals } from "./Proposals";

const BUSY_SAY = "Another run is working in this repository. This one starts when it ends.";
const BUSY_EVERY_S = 20, BUSY_FOR_MS = 30 * 60 * 1000; // the server's retry_after_s (20), for up to 30 minutes
const s = (n: number): string => (n === 1 ? "" : "s");
const bare = (t: string): string => t.toLowerCase().replace(/^(a|the) /, "").replace(/[.\s]+$/, "");
const keyOf = (n: Need): string => `${n.id} ${n.goal?.repo ?? ""}`.trim();
const repoName = (r: string | null): string => (r ?? "").replace(/^github\.com\//, "");
const Said = ({ said }: { said: { t: string; bad: boolean } | null }) => (said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null);

/** Items of a finished run that wait for a yes. The same yes as "approve 1" in chat; a no is given on the work's own page, where the edit can be read. */
function Items({ n, onDone }: { n: Need; onDone: () => void }) {
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const { busy, said: msg, act } = useAct();
  const left = n.items.filter((i) => !given.has(i.id)), touch = useTouch();
  const approve = (i: Need["items"][number]) => (given.has(i.id) ? <span className="lk-f3 lk-sm">Approved</span> : <Button small={!touch} disabled={busy} aria-label={`Approve: ${i.plain}`} onClick={() => yes([i])}>Approve</Button>);
  const yes = (items: Need["items"]): void => void act(async () => {
    for (const i of items) {
      await postDecision(n.run!.source_id, n.run!.run_id, i.id, "fair");
      setGiven((had) => new Set([...had, i.id]));
    }
    return left.length === items.length ? "Recorded. Everything that held it is approved." : "Recorded.";
  }).then((ok) => { if (ok && left.length === items.length) onDone(); });
  return (
    <div className="lk-field" data-testid="items">
      <ul className="lk-left">
        {n.items.map((i) => (
          <li key={i.id}>
            <Icon id={given.has(i.id) ? "check" : "half"} tone={given.has(i.id) ? "ok" : "warn"} />
            <div>{i.plain}{i.file && !i.plain.includes(i.file) ? <span className="lk-f3 lk-sm lk-long"> {i.file}</span> : null}{touch ? <div className="lk-line">{approve(i)}</div> : null}</div>
            {touch ? <span /> : approve(i)}
          </li>
        ))}
      </ul>
      {left.length > 1 ? <div><Button disabled={busy} onClick={() => yes(left)}>Approve all {left.length}</Button></div> : null}
      <Said said={msg} />
    </div>
  );
}

/** A line Loki proposes to leave out of a goal: agreed or kept with the words the goal's record takes from anyone (loki-ts plan/ledger.ts lineChanges). */
function Drop({ n, onDone }: { n: Need; onDone: () => void }) {
  const { busy, said: msg, act } = useAct(onDone);
  const [sent, setSent] = useState(false);
  const goal = n.goal!;
  const tell = (text: string): void => void act(async () => {
    const r = await actOnGoal(goal.program_id, "steer", goal.repo, { text });
    setSent(true);
    return `Sent. ${r.applies ?? ""}`.trim();
  });
  return (
    <div className="lk-field">
      <div className="lk-line">
        <Button disabled={busy || sent} onClick={() => tell(`keep ${goal.lines[0]}`)}>Keep the line</Button>
        <Button disabled={busy || sent} onClick={() => tell(`accept drop ${goal.lines[0]}`)}>Leave it out</Button>
      </div>
      <Said said={msg} />
    </div>
  );
}

/** A button is drawn only for an action the server listed. One that needs words (ask) or a sentence first (confirm) opens its small form; one the viewer cannot do here
 *  shows the server's sentence in place of the button. main: the server's first action is the one filled button of the screen. */
export function ActionButtons({ actions, onDone, main = false }: { actions: readonly NeedAction[]; onDone: () => void; main?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [asked, setAsked] = useState<Record<string, string>>({});
  const { busy, said: msg, act } = useAct(onDone);
  // a yes to merge leaves the panel open: it says the Hub's answer and offers to take it back, so this act does not finish the card
  const merge = useAct();
  const [armed, setArmed] = useState<NeedAction | null>(null);
  // Start it again while another run works in the same repository: the Hub says so with start_busy; the panel tries again by itself while it is on screen
  const [wait, setWait] = useState<{ a: NeedAction; since: number; n: number } | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const merges = (a: NeedAction): boolean => a.id === "merge_one";
  const takeBack = (a: NeedAction): void => void merge.act(() => doAction({ ...a, path: "/v1/ship/delivery/unmerge", body: { repo: a.body?.repo, change: a.body?.change } }, {})).then((ok) => { if (ok) setArmed(null); });
  const go = (a: NeedAction): void => merges(a) ? void merge.act(() => doAction(a, asked)).then((ok) => { if (ok) { setArmed(a); setOpen(null); } }) : void act(async () => {
    try { const r = await doAction(a, asked); setWait(null); return r; } catch (e) {
      if (a.id === "start_again" && e instanceof HttpError && e.code === "start_busy") { setGaveUp(false); setWait((w) => ({ a, since: w?.since ?? Date.now(), n: (w?.n ?? 0) + 1 })); throw new Error(BUSY_SAY); }
      setWait(null);
      throw e;
    }
  }).then((ok) => { if (ok) setOpen(null); });
  useEffect(() => {
    if (!wait) return;
    if (Date.now() - wait.since > BUSY_FOR_MS) { setWait(null); setGaveUp(true); return; }
    const t = setTimeout(() => go(wait.a), BUSY_EVERY_S * 1000);
    return () => clearTimeout(t);
  }, [wait]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = actions.find((a) => a.id === open) ?? null;
  const ready = (a: NeedAction): boolean => a.ask.every((f) => !f.required || (asked[f.name] ?? "").trim() !== "");
  return (
    <div className="lk-field" data-testid="actions">
      <div className="lk-door">
        {actions.map((a, i) => {
          if (a.instead) return actions.findIndex((x) => x.instead === a.instead) === i ? <Note key={a.id} icon="lock">{a.instead}</Note> : null; // said once for all it stands for
          const kind = main && a.primary ? "main" : "quiet";
          if (a.method === "LINK") {
            const ext = /^https?:/i.test(a.path), h = ext ? safeHttpsHref(a.path) : a.path;
            return h ? <Button key={a.id} kind={kind} href={h} {...(ext ? { target: "_blank", rel: "noopener noreferrer" } : {})}>{a.label}</Button> : null;
          }
          const form = a.ask.length > 0 || a.confirm;
          return <Button key={a.id} kind={kind} busy={busy && open !== a.id && !form} disabled={busy || merge.busy || (!!armed && merges(a))} aria-expanded={form ? open === a.id : undefined} onClick={() => (form ? setOpen(open === a.id ? null : a.id) : go(a))}>{a.label}</Button>;
        })}
      </div>
      {cur ? (
        <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (ready(cur)) go(cur); }}>
          {cur.confirm ? <p className="lk-text">{cur.confirm}</p> : null}
          {cur.ask.map((f) => <TextField key={f.name} label={f.label} kind={f.name === "confirm" ? "code" : "text"} value={asked[f.name] ?? ""} required={f.required} onChange={(e) => setAsked({ ...asked, [f.name]: e.target.value })} />)}
          <div className="lk-line"><Button kind="main" type="submit" disabled={busy || merge.busy || !ready(cur)}>{cur.label}</Button><Button kind="plain" onClick={() => setOpen(null)}>Cancel</Button></div>
        </form>
      ) : null}
      <Said said={merge.said} />
      {armed && !actions.some((a) => a.id === "unmerge_one") ? <div className="lk-line"><Button kind="quiet" busy={merge.busy} onClick={() => takeBack(armed)}>Take it back</Button></div> : null}
      {wait ? <Note>{BUSY_SAY}</Note> : gaveUp ? <Note tone="bad">Another run is still working in this repository. Press Start it again to try once more.</Note> : <Said said={msg} />}
    </div>
  );
}

/** Recurring jobs a need is about, each with its own buttons, and the old schedules that became none with why. */
function Jobs({ n, onDone }: { n: Need; onDone: () => void }) {
  const jobs = n.jobs ?? [], left = n.left_out ?? [], own = jobs.some((j) => j.actions.length > 0);
  return (
    <>
      {own ? jobs.map((j) => (
        <section key={j.id} className="lk-field" aria-label={j.name}>
          <p className="lk-text"><b>{j.name}</b>. {j.when[0]!.toUpperCase() + j.when.slice(1)}: {firstSentence(j.what, 200)}{n.repo ? null : <span className="lk-f3"> {repoName(j.repo)}</span>}</p>
          {j.note ? <Note>{j.note}</Note> : null}
          <ActionButtons actions={jobs.length > 1 ? j.actions.map((a) => ({ ...a, primary: false })) : j.actions} onDone={onDone} />
        </section>
      )) : null}
      {left.length > 0 ? <section className="lk-field"><h3 className="lk-label">Left out</h3><ul className="lk-left">{left.map((x, i) => <li key={`${x.repo} ${x.name} ${i}`}><Icon id="dash" tone="f3" /><span><b>{x.name}</b>: {x.why}.</span><span /></li>)}</ul></section> : null}
    </>
  );
}

// ---- How closely to read a finished change: drawn from the server's reading; it never approves or merges, and what a person says about a wrong reading is recorded without changing it. ----
/** The record of a kind of change, in one sentence: how often people said Loki read it wrongly. */
export const recordSay = (r: RiskView["record"]): string => (r.calls === 0 ? "Nobody has said Loki read a change of this kind wrongly." : `People said Loki read ${r.calls} change${s(r.calls)} of this kind wrongly.`);
export const NOTHING_LEFT_OUT = "Nothing was left out.";
const SAID_WORD: Record<NonNullable<RiskView["mine"]>, string> = { too_high: "You said Loki read this too high.", too_low: "You said Loki read this too low." };
const TIER_WORD: Record<RiskView["tier"], string> = { high: "High risk", medium: "Medium risk", low: "Low risk" };

/** Loki read the risk wrong: too high or too low and an optional why, sent to the server's own route. For a viewer who may not, the server's sentence stands in place of the button. */
function WrongCall({ a, mine, onDone }: { a: NeedAction; mine: RiskView["mine"]; onDone: () => void }) {
  const [open, setOpen] = useState(false), [said, setSaid] = useState<"too_high" | "too_low" | "">(""), [note, setNote] = useState("");
  const { busy, said: msg, act } = useAct(onDone);
  if (a.instead) return <Note icon="lock">{a.instead}</Note>;
  return (
    <div className="lk-field">
      {mine ? <p className="lk-f2">{SAID_WORD[mine]}</p> : null}
      <div><Button aria-expanded={open} onClick={() => setOpen(!open)}>{a.label}</Button></div>
      {open ? (
        <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (said) void act(() => doAction(a, { said, ...(note.trim() ? { note: note.trim() } : {}) })).then((ok) => { if (ok) setOpen(false); }); }}>
          <Select label="Too high or too low" value={said || null} placeholder="Choose one" options={[{ value: "too_high", label: "Too high" }, { value: "too_low", label: "Too low" }]} onChange={(v) => setSaid(v as "too_high" | "too_low")} />
          <TextField label="Why (optional)" kind="text" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoComplete="off" />
          <div className="lk-line"><Button kind="main" type="submit" disabled={busy || !said}>Send</Button><Button kind="plain" onClick={() => setOpen(false)}>Cancel</Button></div>
        </form>
      ) : null}
      <Said said={msg} />
      {mine === "too_high" ? <p className="lk-f2">Kept. Loki does not lower a level from a call.</p> : null}
    </div>
  );
}

/** How closely to read one change: why, where to look first, what was not looked at, the record of its kind, and, under Details, the button that says Loki read it wrong. */
function Reading({ r, onDone }: { r: RiskView; onDone: () => void }) {
  return (
    <section className="lk-field" data-testid="reading">
      <h3 className="lk-label">How closely to read it</h3>
      <p>{r.reading === "routine" ? "Loki read this as a routine change." : "Loki thinks this change is worth reading closely."}</p>
      {r.reasons.length > 0 ? <ul className="lk-left">{r.reasons.map((x, i) => <li key={i}><Icon id="dash" tone="f3" /><span>{x}</span><span /></li>)}</ul> : null}
      {r.look.length > 0 ? (
        <>
          <h3 className="lk-label">Look here first</h3>
          <ul className="lk-left">{r.look.slice(0, 3).map((l, i) => { const at = `${l.path}${l.line ? `:${l.line}` : ""}`, h = safeHttpsHref(l.href); return <li key={i}><Icon id="file" tone="f3" /><span>{h ? <a href={h} target="_blank" rel="noopener noreferrer">{at}</a> : at} {l.why}</span><span /></li>; })}</ul>
        </>
      ) : null}
      <h3 className="lk-label">Not looked at</h3>
      {r.not_checked.length > 0 ? <ul className="lk-left">{r.not_checked.map((x, i) => <li key={i}><Icon id="dash" tone="f3" /><span>{x}</span><span /></li>)}</ul> : <p className="lk-f2">{NOTHING_LEFT_OUT}</p>}
      <details><summary>Details</summary><div className="lk-field"><p>{recordSay(r.record)}</p><WrongCall a={r.wrong_call} mine={r.mine} onDone={onDone} />{r.protect ? <p className="lk-text">{r.protect.text}</p> : null}</div></details>
    </section>
  );
}

// ---- The rows ----
const GROUP_MARK: Record<NeedGroup, [IconId, Tone]> = { harm: ["alert", "bad"], questions: ["ask", "warn"], yes: ["clock", "warn"], review: ["pr", "f2"], stopped: ["stop", "f2"], old: ["stop", "f3"] };
/** The group an older server leaves out: what the need is, the way the server's own order reads it. */
const groupOf = (n: Need): NeedGroup => n.group ?? (n.odd ? "harm" : n.kind === "question" ? "questions" : n.kind === "hold" ? "yes" : "review");
const titleOf = (n: Need): string => firstSentence(n.id.startsWith("deploy:") ? `Deploy: ${n.title}` : n.about ?? n.title, 160);
const seenIds = (n: Need): string[] => (n.members && n.members.length > 0 ? n.members.map((m) => m.id) : [n.id]);
const canSee = (n: Need): boolean => (groupOf(n) === "stopped" || groupOf(n) === "old") && !!n.actions?.some((a) => a.id === "seen");
const firstLabel = (n: Need): string => n.actions?.find((a) => !a.instead)?.label ?? (n.kind === "question" ? "Answer" : "Open");

/** The proof mark of a card: the word, the count and the signature note the list of work shows (server proof). A record that was changed reads from the run's own lines. */
function proofMark(n: Need) {
  if (!n.lines) return null;
  const p = n.lines.label === "TAMPERED" ? undefined : n.proof;
  const label = proofWord(p ? p.label : labelText(n.lines.label)), count = p ?? n.promises;
  return label ? <Proof label={label} {...(count?.total ? { n: count.proven, total: count.total } : {})} unchecked={sigUnchecked(p)} /> : null;
}

function Why({ n }: { n: Need }) {
  const mark = proofMark(n);
  if (groupOf(n) === "review" && mark) return <span className="lk-line">{mark}{n.risk?.tier === "high" ? <Tag icon="alert" tone="bad">High risk</Tag> : null}</span>;
  const said = n.short ?? firstSentence(n.why, 90), line = <span className="lk-cut">{said}</span>;
  return !n.short && said !== n.why ? <Tip text={n.why}>{line}</Tip> : line;
}
/** The server's sentence on a card Loki takes itself. */
const selfOf = (n: Need): string | null => (n as Need & { by_itself?: string | null }).by_itself ?? null;
const factsOf = (n: Need): string => [repoName(n.repo), selfOf(n) ?? n.short ?? firstSentence(n.why, 60)].filter(Boolean).join(" \u00b7 ");

/** What a need is waiting for, drawn in the side panel: its question, its result and what to do now, its items, its promises, its reading and the buttons the server listed. */
function Panel({ n, finish, again, onClose }: { n: Need; finish: () => void; /** reads the list again: one of several things in the panel was done */ again: () => void; onClose: () => void }) {
  // words from the pull request (routes/needs.ts withWritten): drawn as text only
  const g = groupOf(n), [icon, tone] = GROUP_MARK[g], goal = n.goal, actions = n.actions ?? [], l = n.lines ?? null;
  // a goal's own question goes into the goal's record, as an answer in chat or `loki answer` does; its run is never started again by hand
  const sendTo = goal ? async (answer: string | { decide: true }) => {
    const body = goal.run_id ? { run_id: goal.run_id, ...(typeof answer === "string" ? { text: answer } : answer) } : { text: typeof answer === "string" ? answer : "You decide." };
    const r = await actOnGoal(goal.program_id, goal.run_id ? "answer" : "steer", goal.repo, body);
    return { t: `Answer sent. ${r.applies ?? ""}`.trim(), bad: false };
  } : undefined;
  const asked = n.question && (n.run || goal);
  const result = l ? resultSay(l) : n.why;
  const rec = n.odd?.record ? (n.odd.record === "edited" ? "Edited record" : "Not signed") : null;
  return (
    <SidePanel held title={<span className="lk-mark"><Icon id={icon} tone={tone} /><span>{GROUP_WORDS[g]}</span></span>} full={n.link} onClose={onClose}>
      <div>
        <h3 className="lk-say lk-long">{titleOf(n)}</h3>
        {selfOf(n) ? <p className="lk-sm lk-long">{selfOf(n)}</p> : null}
        <p className="lk-facts">{proofMark(n)}{n.risk ? <Tag icon={n.risk.tier === "high" ? "alert" : undefined} tone={n.risk.tier === "high" ? "bad" : undefined}>{TIER_WORD[n.risk.tier]}</Tag> : null}{rec ? <Tag icon="alert" tone="warn">{rec}</Tag> : null}{n.repo ? <span>{repoName(n.repo)}</span> : null}{n.at ? <Time at={n.at} /> : null}</p>
      </div>
      {asked ? <section className="lk-field"><h3 className="lk-label">The work is paused until you answer</h3><QuestionCard card={n.question!} source={n.run?.source_id ?? ""} run={n.run?.run_id ?? goal?.run_id ?? ""} sendTo={sendTo} onSent={finish} /></section> : (
        <>
          {bare(result ?? "") === bare(titleOf(n)) ? null : <section className="lk-field"><h3 className="lk-label">Result</h3><p>{result}</p></section>}
          {l?.next ? <section className="lk-field"><h3 className="lk-label">What to do now</h3><p>{l.next}</p></section> : null}
        </>
      )}
      {n.jobs ? <Jobs n={n} onDone={again} /> : null}
      {n.items.length > 0 && n.run ? <section className="lk-field"><h3 className="lk-label">Waiting for your yes</h3><Items n={n} onDone={finish} /></section> : null}
      {l && l.left_items.length > 0 ? <section className="lk-field"><h3 className="lk-label">Promises</h3><PromiseList items={l.left_items.map((i) => ({ text: i.what, state: "not" as const }))} /></section> : null}
      {n.risk ? <Reading r={n.risk} onDone={again} /> : null}
      {n.app ? <p><b>{n.app.name}</b> {n.app.folder ? <span className="lk-f3">{n.app.folder}</span> : null}</p> : null}
      {n.odd?.kind === "paused" && n.run ? <PausedPlaces source={n.run.source_id} run={n.run.run_id} places={n.odd.places} /> : null}
      {n.steps && n.steps.length > 0 ? <ol className="lk-left">{n.steps.map((t, i) => <li key={i}><span className="lk-f3">{i + 1}</span><span>{t}</span><span /></li>)}</ol> : null}
      {n.members && n.members.length > 1 ? <section className="lk-field"><h3 className="lk-label">The {n.members.length} that stand here</h3><ul className="lk-left">{n.members.map((m) => <li key={m.id}><Icon id="stop" tone="f3" /><span>{firstSentence(m.title, 120)}</span>{m.at ? <Time at={m.at} /> : <span />}</li>)}</ul></section> : null}
      {goal && goal.lines.length > 0 ? <Drop n={n} onDone={finish} /> : null}
      {n.wrote ? <section className="lk-field"><h3 className="lk-label">{n.wrote.say}</h3><p className="lk-text">{n.wrote.text}</p></section> : null}
      {actions.length > 0 ? <ActionButtons actions={actions} onDone={finish} main /> : null}
      {l?.left_raw ? <details><summary>Details</summary><pre className="lk-code">{l.left_raw}</pre></details> : null}
      <FactList items={[["Repository", repoName(n.repo)], ["Asked by", n.asked_by ? <Person key="p" name={n.asked_by} /> : null], ["Updated", n.at ? <Time key="u" at={n.at} /> : null], ["Changes", n.id.startsWith("delivery:") && n.repo ? <a key="ch" href={n.link}>See which</a> : null], ["Pull request", n.pr_url && safeHttpsHref(n.pr_url) ? <a key="pr" href={safeHttpsHref(n.pr_url)!} target="_blank" rel="noopener noreferrer">Open</a> : null]]} />
    </SidePanel>
  );
}

/** Alike changes that wait for a yes: the server grouped them (routes/needs.ts alike). */
type Alike = Need & { alike?: { key: string; label: string; size: number } };

/** One yes for the whole group, after every title was listed. The titles sent are the ones shown: the server leaves out a change that has another one now. */
function AcceptGroup({ rows, onDone }: { rows: Alike[]; onDone: () => void }) {
  const [list, setList] = useState<Alike[] | null>(null), touch = useTouch();
  const { busy, said: msg, act } = useAct(onDone);
  const yes = (): void => void act(async () => (await sendJson<{ say: string }>("POST", "/v1/needs/accept-group", { ids: list!.map((n) => n.id), shown: list!.map((n) => n.title), yes: true })).say).then((ok) => { if (ok) setList(null); });
  return (
    <>
      <Button small={!touch} onClick={() => setList(rows)}>Accept these {rows.length}</Button>
      {msg && !list ? <span className="lk-f3 lk-sm">{msg.t}</span> : null}
      {list ? (
        <Dialog title={`Accept these ${list.length}`} onClose={() => setList(null)} foot={<><Button onClick={() => setList(null)}>Cancel</Button><Button kind="main" full busy={busy} disabled={busy} onClick={yes}>Accept these {list.length}</Button></>}>
          <ul className="lk-left">
            {list.map((n) => (
              <li key={n.id}>
                <Icon id="half" tone="warn" />
                <div><span className="lk-long">{n.title}</span><div className="lk-f3 lk-sm">{n.items.map((i) => i.plain).join(" ")}</div></div>
                <span />
              </li>
            ))}
          </ul>
          <Said said={msg} />
        </Dialog>
      ) : null}
    </>
  );
}

type MergeCard = { key: string; title: string; repo: string; change: string; head: string };
const mergeCards = (rows: readonly Need[]): MergeCard[] => rows.flatMap((n) => {
  const a = n.actions?.find((x) => x.id === "merge_one" && !x.instead);
  if (!a) return [];
  const repo = String(a.body?.["repo"] ?? ""), change = String(a.body?.["change"] ?? ""), head = String(a.body?.["head"] ?? "");
  return [{ key: `${repo} ${change}`, title: titleOf(n), repo, change, head }];
});
type ManyAnswer = { say: string; merged: string[]; left: { change: string; code: string; say: string }[] };

/** One yes for every ready change that was listed, each for its own commit; one call per repository. It stays mounted so the answers outlive the next read of the queue. */
function MergeGroup({ cards, onDone }: { cards: MergeCard[]; onDone: () => void }) {
  const [list, setList] = useState<MergeCard[] | null>(null), [busy, setBusy] = useState(false), touch = useTouch();
  const [said, setSaid] = useState<{ repo: string; t: string; bad: boolean }[]>([]);
  const [left, setLeft] = useState<Record<string, string>>({});
  const open = (): void => { setSaid([]); setLeft({}); setList(cards); };
  const yes = async (): Promise<void> => {
    setBusy(true);
    for (const repo of new Set(list!.map((c) => c.repo))) {
      const items = list!.filter((c) => c.repo === repo).map((c) => ({ change: c.change, head: c.head }));
      try {
        const r = await sendJson<ManyAnswer>("POST", "/v1/ship/delivery/merge-many", { repo, items, yes: true });
        setSaid((had) => [...had, { repo, t: r.say, bad: r.left.length > 0 }]);
        setLeft((had) => ({ ...had, ...Object.fromEntries(r.left.map((x) => [`${repo} ${x.change}`, x.say])) }));
      } catch (e) {
        const none = e instanceof HttpError && Array.isArray(e.body?.["left"]) ? (e.body["left"] as ManyAnswer["left"]) : [];
        setSaid((had) => [...had, { repo, t: (e as Error).message, bad: true }]);
        setLeft((had) => ({ ...had, ...Object.fromEntries(none.map((x) => [`${repo} ${x.change}`, x.say])) }));
      }
    }
    setBusy(false);
    pulse();
    onDone();
  };
  if (!list && cards.length < 2) return null;
  const asked = said.length > 0;
  return (
    <div className="lk-pad">
      {cards.length > 1 ? <Button small={!touch} onClick={open}>Merge these {cards.length} when the rules pass</Button> : null}
      {list ? (
        <Dialog title={`Merge these ${list.length} when the rules pass`} onClose={() => { if (!busy) setList(null); }} foot={asked && !busy ? <Button onClick={() => setList(null)}>Close</Button> : <><Button disabled={busy} onClick={() => setList(null)}>Cancel</Button><Button kind="main" full busy={busy} disabled={busy} onClick={() => void yes()}>Merge these {list.length} when the rules pass</Button></>}>
          <p className="lk-text">The code host merges each of these as soon as the rules of its branch pass. You can take each one back until then.</p>
          <ul className="lk-left">
            {list.map((c) => (
              <li key={c.key}>
                <Icon id={left[c.key] ? "stop" : "pr"} tone={left[c.key] ? "bad" : "f2"} />
                <div><span className="lk-long">{c.title}</span><div className="lk-f3 lk-sm lk-long">{repoName(c.repo)} {c.head.slice(0, 7)}</div>{left[c.key] ? <div className="lk-sm lk-long">{left[c.key]}</div> : null}</div>
                <span />
              </li>
            ))}
          </ul>
          {said.map((x) => <Note key={x.repo} tone={x.bad ? "bad" : "ok"}>{repoName(x.repo)}: {x.t}</Note>)}
        </Dialog>
      ) : null}
    </div>
  );
}

export interface NeedsViewProps { a: NeedsAnswer | null; error: string | null; loading: boolean; onRetry: () => void; onDone: () => void; onMore?: () => void; /** what an old address to a question says now: answered or gone */ told?: QuestionState | null; /** drawn above the page: the line of a start that was just made */ top?: ReactNode; /** the person's own name, for the Mine tab; null: the tab is not drawn */ me?: string | null }

/** The page, pure in its props. The count is a.count, else a.total: the server's. */
export function NeedsView({ a, error, loading, onRetry, onDone, onMore, told = null, top = null, me = null }: NeedsViewProps) {
  const route = useRoute(), q = route.query ?? {}, openKey = q["open"] ?? null, person = q["person"] ?? null, repo = q["repo"] ?? null, kind = q["kind"] ?? null;
  const [oldOpen, setOldOpen] = useState(false), [find, setFind] = useState(""), [picked, setPicked] = useState<Set<string>>(new Set());
  const rows: Need[] = a ? (a.queue ?? [...a.items, ...(a.changes ?? []).filter((c) => !a.items.some((i) => i.id === c.id)), ...(a.odd ?? []).filter((c) => !a.items.some((i) => i.id === c.id))]) : [];
  const byKey = new Map(rows.map((n) => [keyOf(n), n]));
  const asked = questionOf(route), named = asked ? rows.find((n) => n.run?.source_id === asked.source && n.run?.run_id === asked.run) : undefined;
  const open = byKey.get(openKey ?? "") ?? named ?? null, openId = open ? keyOf(open) : null;
  useFrame({ ownMain: !!open });
  const shut = (): void => setQuery({ open: null });
  const touch = useTouch();
  const look = (n: Need): void => setQuery({ open: keyOf(n) });
  const text = find.trim().toLowerCase();
  const shown = rows.filter((n) => (!kind || groupOf(n) === kind) && (!text || `${titleOf(n)} ${n.repo ?? ""} ${n.why}`.toLowerCase().includes(text)));
  const counts = a?.groups;
  const seen = (ids: string[]): void => {
    if (ids.length === 0) return;
    markSeen(ids).then((r) => {
      const n = r.marked.length;
      toast({ text: n > 0 ? `Marked ${n} as seen.${r.skipped.length ? ` ${r.skipped.length} could not be marked: ${r.skipped[0]!.why}` : ""}` : `Nothing was marked: ${r.skipped[0]?.why ?? "none of them could be"}.`, error: n === 0, ...(n > 0 ? { undo: () => void undoSeen(r.marked.map((m) => m.id)).then(() => { pulse(); onDone(); }, (e: Error) => toast({ text: e.message, error: true })) } : {}) });
      setPicked(new Set()); pulse(); onDone();
    }, (e: Error) => toast({ text: e.message, error: true }));
  };
  // alike changes stand under one head of their own; a row there still opens and is decided alone
  const alike = new Map<string, Alike[]>();
  for (const n of shown as Alike[]) if (n.alike) alike.set(n.alike.key, [...(alike.get(n.alike.key) ?? []), n]);
  for (const [k, v] of alike) if (v.length < 2) alike.delete(k);
  const together = new Set<Need>([...alike.values()].flat());
  const heads: Group<Need>[] = [...alike].map(([k, v]) => ({ id: `alike:${k}`, label: v.length === v[0]!.alike!.size ? v[0]!.alike!.label : `${v.length} of ${v[0]!.alike!.label}`, count: v.length, rows: v, action: <AcceptGroup rows={v} onDone={onDone} /> }));
  const groups: Group<Need>[] = NEED_GROUPS.map((g) => {
    const mine = shown.filter((n) => groupOf(n) === g && !together.has(n)), count = !text && !kind && counts ? counts[g] - [...together].filter((n) => groupOf(n) === g).length : mine.length;
    const clear = mine.filter(canSee);
    return {
      id: g, label: GROUP_WORDS[g], count, rows: g === "old" && !oldOpen ? [] : mine, note: g === "questions" ? "The work is paused until you answer" : undefined,
      ...(g === "old" ? { fold: { open: oldOpen, onToggle: () => setOldOpen(!oldOpen) } } : {}),
      ...(clear.length > 1 && (g === "stopped" || oldOpen) ? { action: <Button small={!touch} kind="plain" onClick={() => seen(clear.flatMap(seenIds))}>Mark all {clear.length} as seen</Button> } : {}),
    };
  }).filter((g) => g.count > 0 || g.rows.length > 0);
  groups.unshift(...heads);
  const columns: Column<Need>[] = [
    { key: "what", label: "What", cell: (n, ctx) => { const [i, t] = GROUP_MARK[groupOf(n)], row = <span className="lk-line">{ctx.slot(<Icon id={i} tone={t} />)}<a className="lk-name lk-cut lk-long" href={n.link}>{titleOf(n)}</a>{n.goal ? <Tag>Long goal</Tag> : null}{n.repeats && n.repeats > 1 ? <Tag>{n.repeats} times</Tag> : null}</span>; return selfOf(n) ? <div>{row}<div className="lk-f3 lk-sm lk-long">{selfOf(n)}</div></div> : row; } },
    { key: "why", label: "Why", w: 264, from: 1280, cell: (n) => <Why n={n} /> },
    { key: "repo", label: "Repository", w: 148, from: 1280, cell: (n) => <RepoName repo={n.repo} /> },
    { key: "by", label: "Asked by", w: 112, from: 1400, cell: (n) => (n.asked_by ? <Person name={n.asked_by} /> : "") },
    { key: "at", label: "Waiting", w: 80, num: true, cell: (n) => <Time at={n.at} ago={false} /> },
    { key: "act", label: "", w: 204, num: true, cell: (n) => <Button small={!touch} onClick={() => look(n)}>{firstLabel(n)}</Button> },
  ];
  const repos = [...new Set(rows.map((n) => repoName(n.repo)).filter(Boolean))].sort();
  const total = a?.count ?? a?.total ?? 0;
  const here = (o: Record<string, string | null>): string => withQuery("#needs", { repo, ...o });
  let body: ReactNode = null;
  if (!a) body = error ? <ErrorNote what="What waits on you could not be read." who="Try again; if it keeps failing, the person who runs this Hub can read the details." details={error} action={<Button kind="quiet" onClick={onRetry}>Try again</Button>} /> : null;
  else if (!a.can.answer) body = <Empty icon="lock" title="Nothing here waits on you" action={<Button href="#work">See the work</Button>}>{`${a.others} thing${s(a.others)} wait${a.others === 1 ? "s" : ""} on other people.`}</Empty>;
  else if (rows.length === 0) body = told && told.state !== "waiting" ? <Empty title={told.say} action={<Button href="#work">See the work</Button>} /> : <Empty title="Nothing waits on you." action={<Button href="#work/running">See running work</Button>}>{a.can.start === false ? "Work that other people started shows on the Work page." : "Start something with the button above, or look at work that is running."}</Empty>;
  const list = a?.can.answer && rows.length > 0;
  return (
    <>
      {top}
      <Tabs label="Whose" current={person ? "mine" : "all"} tabs={[{ id: "all", label: "Everyone", href: here({}), ...(!person && a?.can.answer ? { count: total } : {}) }, ...(me ? [{ id: "mine", label: "Mine", href: here({ person: me }), ...(person && a?.can.answer ? { count: total } : {}) }] : [])]} />
      {a && error ? <Note tone="bad">Could not refresh: {error} <Button small kind="plain" onClick={onRetry}>Try again</Button></Note> : null}
      {told && told.state !== "waiting" && list ? <Note icon="check">{told.say}</Note> : null}
      {list && picked.size > 0 ? <BulkBar count={picked.size} onClear={() => setPicked(new Set())}><Button small onClick={() => seen([...picked].flatMap((k) => (byKey.get(k) ? seenIds(byKey.get(k)!) : [])))}>Mark as seen</Button></BulkBar> : null}
      {list && picked.size === 0 ? <FilterBar compact={!!open}
        filters={[
          { key: "repo", label: "Repository", options: repos.map((r) => ({ value: r, label: r })), value: repo ? [repo] : [], onChange: (v) => setQuery({ repo: v[0] ?? null, open: null }) },
          { key: "kind", label: "Kind", options: NEED_GROUPS.map((g) => ({ value: g, label: GROUP_WORDS[g] })), value: kind ? [kind] : [], onChange: (v) => setQuery({ kind: v[0] ?? null }) },
        ]}
        search={{ value: find, onChange: setFind }} right={<span className="lk-f3 lk-sm">{total} wait{total === 1 ? "s" : ""} on {person ? "you" : "people"}</span>} /> : null}
      <div className="lk-scroll" tabIndex={0} aria-label="What waits">
        <MergeGroup cards={mergeCards(shown)} onDone={onDone} />
        {list || (!a && !error) ? (
          <DataTable label="Needs you" columns={columns} rows={[]} rowId={keyOf} groups={groups} loading={!a && !error} loadingSay="Reading what waits on you" openId={openId} onPeek={look} onOpen={look}
            select={{ ids: picked, onChange: setPicked, canSelect: canSee }}
            empty={shown.length === 0 ? <Empty icon="filter" title="Nothing matches" action={<Button onClick={() => { setFind(""); setQuery({ kind: null, repo: null }); }}>Clear filters</Button>}>No row of what waits on you has these words.</Empty> : undefined}
            summary={(n) => ({ icon: GROUP_MARK[groupOf(n)][0], tone: GROUP_MARK[groupOf(n)][1], title: titleOf(n), facts: `${factsOf(n)}${n.at ? ` \u00b7 ` : ""}`.replace(/ \u00b7 $/, "") }) } />
        ) : body}
        {list && a?.next_cursor && onMore ? <div className="lk-pad"><Button disabled={loading} busy={loading} onClick={onMore}>Show more</Button></div> : null}
        <Proposals />
      </div>
      {open ? <Panel key={keyOf(open)} n={open} finish={() => { onDone(); }} again={onDone} onClose={shut} /> : null}
    </>
  );
}

/** Loads the queue, and again whenever a run changes or a button was pressed anywhere (tick). */
export function NeedsYou({ tick, top = null }: { tick: string; top?: ReactNode }) {
  const route = useRoute(), repo = route.query?.["repo"] ?? null, person = route.query?.["person"] ?? null;
  const { a, error, loading, retry, more } = useNeeds(tick, { repo, person });
  const q = questionOf(route), key = q ? `${q.source}/${q.run}` : "", [told, setTold] = useState<QuestionState | null>(null), [me, setMe] = useState<string | null>(null);
  useEffect(() => { let live = true; getMe().then((v) => { if (live && v.kind !== "service") setMe(v.name); }, () => undefined); return () => { live = false; }; }, []);
  useEffect(() => {
    setTold(null);
    if (!q) return;
    let live = true;
    getQuestionState(q.source, q.run).then((x) => { if (live) setTold(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return <NeedsView a={a} error={error} loading={loading} onRetry={retry} onDone={retry} onMore={more} told={told} top={top} me={me} />;
}
