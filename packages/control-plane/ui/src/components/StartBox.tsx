// The start box: one text box for an idea, an issue, a repository or a goal, with one line under it that says what Loki read, and one main button.
// An issue link or owner/name#N picks its own repository; words with no repository named and none chosen start a new app in a new folder. The second
// button shows what Loki promises and what it should cost before anything is spent. These are the fields POST /v1/start takes (server/spawn.ts planStart),
// plus new_app; POST /v1/contract takes the same input for the preview and POST /v1/repos/add puts a repository on this machine.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Checkbox, Chip, Dialog, Field, Fold, Segmented, Select, TextArea, TextField } from "./Controls";
import { useTalk } from "./Talk";
import { useTouch } from "../lib/touch";
import { usePhone } from "./Table";
import { Icon } from "./Icon";
import { Empty, Note } from "./Status";
import { getRepos, getWorkCaps, previewContract, sendJson, startContract, type ContractView, type StartAck, type WorkCaps } from "../api";
import { canDo, startQueueLine } from "../lib/model";
import { choiceFor, readGoals, startChoices, useAfterContent, type RepoChoice } from "../lib/data";
import { keepDraft, noteStarted, startedFrom, takeDraft, type Started } from "../lib/started";
import { StartedLine } from "./Started";
import { appNameFrom, dollarText, plainRefusal, readStartText, startLine } from "../lib/issues";
import { createWide } from "../lib/wide";
import { href } from "../lib/router";
import { choiceOptions, ModelField, NO_CHOICE, RunChoices, ROLES, pickRoles, type RunChoice } from "./RunChoices";
import { PriceQuote } from "./RunCost";

/** The Details line of a start's answer: the command and pid of a start on this machine, or the queue item a runner will take. */
export const ackLine = (r: StartAck): string => (r.state === "queued" || r.queued === true ? `queued${r.item_id ? ` as ${r.item_id}` : ""}` : `loki ${r.command ?? "start"}${typeof r.pid === "number" ? ` (pid ${r.pid})` : ""}`);

/** The repository a box opens on: the one asked for when the server accepts it. missing names a request it could not honour. */
export function initialRepo(choices: readonly RepoChoice[], want: string | null): { value: string; missing: string | null } {
  const hit = choiceFor(choices, want);
  return { value: hit?.value ?? choices[0]?.value ?? "", missing: want && !hit ? want : null };
}

export { pickRoles, ROLES };
export { normalizeTarget } from "../lib/issues";

const MERGE_WORD = { yes: "The branch merges into", no: "The branch does not merge cleanly into", unknown: "Whether the branch merges is not known yet" } as const;

/** What Loki promises, from a dry run: what the run will hold itself to, before anything is spent. Pure in its props. */
export function ContractCard({ c, busy, onStart, onChange, startOff = null, queueLine = null }: { c: ContractView; busy: boolean; onStart: () => void; onChange: () => void; startOff?: string | null; queueLine?: string | null }) {
  const m = c.merges, st = (m?.state ?? "unknown") as keyof typeof MERGE_WORD;
  const [more, setMore] = useState(false);
  return (
    <div role="region" aria-label="What Loki promises" data-testid="contract">
      <div className="lk-sect">
        <h2>What Loki promises</h2>
        <p>For <b>{c.input}</b> in {c.repo}. Nothing has run and nothing is spent.</p>
      </div>
      <div className="lk-sect">
        <h2>It will hold itself to {c.acceptance.length} line{c.acceptance.length === 1 ? "" : "s"}</h2>
        {c.acceptance.length ? <ul>{c.acceptance.map((a, i) => <li key={i}>{a.line} <span className="lk-f3">from the {a.source}</span></li>)}</ul>
          : <p>No acceptance line yet. Loki writes them from the task when the run starts.</p>}
      </div>
      <div className="lk-sect">
        <h2>Merge and cost</h2>
        <p>{m ? (st === "unknown" ? MERGE_WORD.unknown : `${MERGE_WORD[st]} ${m.target ?? "its target"}`) : MERGE_WORD.unknown}.{m?.line ? ` ${m.line}` : ""}</p>
        <PriceQuote c={c} />
      </div>
      {c.cannot.length ? <div className="lk-sect"><h2>What it cannot do</h2><ul>{c.cannot.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
      <div className="lk-sect">
        <div className="lk-acts">
          <Button onClick={onChange} disabled={busy}>Change something</Button>
          <Button kind="main" busy={busy} disabled={startOff !== null} reason={startOff ?? undefined} onClick={onStart}>{busy ? "Starting" : "Start with this"}</Button>
        </div>
        {startOff ? <p className="lk-note" role="status">{startOff}</p> : queueLine ? <p className="lk-note">{queueLine}</p> : null}
        <Fold label="Details" open={more} onToggle={() => setMore(!more)} />
        {more ? <pre className="lk-code">{`loki ${c.command}\npreview ${c.id}, kept until ${c.expires_at.slice(0, 16).replace("T", " ")} UTC${m?.action ? `\nmerge action: ${m.action}` : ""}${c.estimate?.source ? `\ncost from: ${c.estimate.source}` : ""}`}</pre> : null}
      </div>
    </div>
  );
}

export function StartBox({ defaultRepo, origins, onStarted, autoFocus = false, onMore, onFollow, ids = "sb", fill, frame, chips = false, hint }: { defaultRepo: string | null; origins: string[]; onStarted: () => void; autoFocus?: boolean; onMore?: () => void; /** the person followed the line to the run (a dialog closes) */ onFollow?: () => void; /** starts the ids in the box: the dialog opens over a page that may hold the same box */ ids?: string; /** words handed over from Talk or an example, with the repository they are about ("" is a new app); nothing starts */ fill?: { text: string; repo?: string } | null; /** the dialog around the box; on a phone the start buttons go to its footer */ frame?: (body: ReactNode, foot?: ReactNode) => ReactNode; /** the short box of Home: a row of chips; the other choices stay in New work */ chips?: boolean; hint?: string }) {
  const touch = useTouch(), phone = usePhone(), inFoot = !!frame && phone;
  const framed = (body: ReactNode) => (frame ? <>{frame(body)}</> : <>{body}</>);
  const [text, setText] = useState("");
  const [where, setWhere] = useState(false);
  const sending = useRef(false); // two presses in one tick start one run
  const [choices, setChoices] = useState<RepoChoice[] | null>(null);
  const [pick, setPick] = useState(""); // the repository the person chose (a folder name); "" is none: words then start a new app
  const [app, setApp] = useState<string | null>(null); // the new folder's name, once the person edited it; emptied it stays empty while they type another
  const [choice, setChoice] = useState<RunChoice>(NO_CHOICE);
  const [budget, setBudget] = useState("");
  const [split, setSplit] = useState(false);
  const [makeRepo, setMakeRepo] = useState(false); // a new app gets a private repository before it is built
  const [waits, setWaits] = useState<string | null>(null); // the Hub said which runner this start waits for
  const [tries, setTries] = useState("1"); // more than one: the same choice again when the first try does not pass every check, and checks choose
  const [goal, setGoal] = useState(false); // --program: a long goal, worked on in parts
  const [onRunners, setOnRunners] = useState(false); // --hub: each part of a long goal runs on a runner
  const [sign, setSign] = useState(""); // for a wide change: the text a repository that needs it contains; empty, Loki works it out
  const [exKind, setExKind] = useState<"commit" | "issue" | "file">("commit"), [exRef, setExRef] = useState(""); // an example of the change done by hand (optional)
  const [wide, setWide] = useState(false); // the third choice: one change, in every repository it applies to (POST /v1/wide)
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [more, setMore] = useState(false);
  const [contract, setContract] = useState<ContractView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [caps, setCaps] = useState<WorkCaps | null>(null); // start and start_who: an older server sends neither
  const loadChoices = (): Promise<void> => getRepos().then((r) => { const c = startChoices(r, origins); setChoices(c); setPick((p) => p || (choiceFor(c, defaultRepo)?.value ?? "")); })
    .catch((e: unknown) => { setChoices([]); setErr(plainRefusal((e as Error).message)); });
  const later = useAfterContent(true);
  useEffect(() => { if (later) getWorkCaps().then(setCaps).catch(() => setCaps(null)); }, [later]);
  useEffect(() => { setPick(""); }, [defaultRepo]);
  useEffect(() => { void loadChoices(); }, [defaultRepo, origins.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps -- a new repository in the list never undoes the choice a person made
  useEffect(() => {
    if (!fill) return;
    setText(fill.text);
    // before the list is read the folder name stands in; a name the list does not hold is no choice
    if (fill.repo === undefined) return;
    const at = choices ? choiceFor(choices, fill.repo)?.value ?? "" : fill.repo.split("/").pop()!;
    setPick(at);
    setErr(fill.repo && !at ? `${fill.repo} is not on this machine yet. Choose another place, or these words start a new app.` : null);
  }, [fill]); // eslint-disable-line react-hooks/exhaustive-deps
  // after the effect that empties the choice, so what was chosen on Home stays chosen here
  useEffect(() => {
    const d = ids === "nw" ? takeDraft() : null;
    if (!d) return;
    setText(d.text);
    setPick(d.pick);
  }, [ids]);

  const list = choices ?? [];
  const chosen = list.find((c) => c.value === pick) ?? null;
  const read = readStartText(text, list, chosen);
  const asIssue = read.kind === "issue";
  const repoValue = asIssue ? read.choice?.value ?? null : read.kind === "idea" ? chosen?.value ?? null : null;
  const newApp = read.kind === "idea" && !chosen;
  const appName = newApp ? (app?.trim() || appNameFrom(text)) : "";
  const goalIssue = (goal || wide) && asIssue; // a long goal, and a change in every repository, are written in words
  const words = read.kind !== "repository" && read.kind !== "pull" && text.trim() !== "";
  const can = canDo("start", caps), queueLine = startQueueLine(caps);
  const needsAdd = (asIssue || read.kind === "repository") && !read.known && !!read.repo && read.repo.includes("/");
  const idle = !busy && !checking && !adding && words && !goalIssue && (!asIssue || read.known) && choices !== null;
  const line = startLine(read, { chosen: chosen?.label ?? null, app: appName });

  const several = tries !== "1" && !goal && !split && !wide;
  const triesCost = several ? `Up to ${tries} tries, so up to ${tries} times the cost of one, plus a short review when two tie. ${dollarText(budget) ? "The cost you set holds for all tries together." : "No cost limit is set."}` : null;
  const options = () => ({ ...choiceOptions(choice), ...(dollarText(budget) ? { budget: dollarText(budget) } : {}), ...(goal ? { program: true, ...(onRunners ? { hub: true } : {}) } : split ? { split: true } : {}), ...(several ? { tries: Number(tries) } : {}) });
  const body = () => ({ target: read.target, ...(repoValue ? { repo: repoValue } : {}), ...(newApp ? { new_app: appName, ...(makeRepo ? { make_repo: true } : {}) } : {}), ...options() });
  const noted = (r: StartAck, kind: Started["kind"]): void => { setWaits(r.waits ?? r.repo_say ?? null); noteStarted(startedFrom(r, { text, kind, where: newApp ? appName : read.choice?.label ?? chosen?.label ?? read.repo })); };
  const kindOf = (): Started["kind"] => (goal ? "goal" : asIssue ? "issue" : newApp ? "app" : "idea");
  const fail = (e: unknown): void => setErr(plainRefusal((e as Error).message));

  const submit = async (): Promise<void> => {
    if (sending.current || !idle || !can.ok || contract) return;
    sending.current = true;
    setBusy(true); setErr(null);
    try {
      if (wide) { // nothing is built here: Loki reads the repositories it knows and the page of the change waits for the person
        const w = await createWide({ text: text.trim(), ...(sign.trim() ? { signs: [{ id: "s1", kind: "text" as const, query: sign.trim(), why: "given by the person who asked" }] } : {}), ...(exRef.trim() ? { example: { kind: exKind, ref: exRef.trim() } } : {}) });
        setText(""); setWide(false); setSign(""); setExRef(""); onStarted(); onFollow?.(); location.hash = href.wide(w.id);
        return;
      }
      const r = await sendJson<StartAck>("POST", "/v1/start", body());
      noted(r, kindOf()); setText(""); setApp(null); setGoal(false); onStarted();
      if (goal) for (const ms of [3000, 8000, 20000]) setTimeout(() => readGoals(true), ms);
      if (newApp) void loadChoices(); // the new folder is a repository from now on
    } catch (e) { fail(e); } finally { sending.current = false; setBusy(false); }
  };
  const showPromise = async (): Promise<void> => {
    setChecking(true); setErr(null); setContract(null);
    try {
      const { target, repo, new_app, ...o } = body() as { target: string; repo?: string; new_app?: string };
      setContract(await previewContract(target, repo, o, new_app));
    } catch (e) { fail(e); } finally { setChecking(false); }
  };
  const startFromPromise = async (): Promise<void> => {
    if (sending.current || !contract) return;
    sending.current = true;
    setBusy(true); setErr(null);
    try {
      const r = await startContract(contract.id) as StartAck;
      noted(r, kindOf()); setContract(null); setText(""); setApp(null); onStarted();
    } catch (e) { fail(e); } finally { sending.current = false; setBusy(false); }
  };
  const addIt = async (): Promise<void> => {
    if (!read.repo) return;
    setAdding(true); setErr(null);
    try { await sendJson("POST", "/v1/repos/add", { repo: read.repo }); await loadChoices(); } catch (e) { fail(e); } finally { setAdding(false); }
  };

  if (caps && caps.start === false) return framed(<Empty title="You cannot start here">{caps.start_who ?? "You cannot start from this page."}</Empty>);
  if (contract) return framed(
    <div className="lk-startbox" data-testid="startbox">
      <ContractCard c={contract} busy={busy} onStart={() => void startFromPromise()} onChange={() => { setContract(null); setErr(null); }} startOff={can.ok ? null : can.why} queueLine={queueLine} />
      {err ? <Note tone="bad">{err}</Note> : null}
    </div>
  );
  const acts = (
        <div className="lk-acts">
          {goal || wide || several || (newApp && makeRepo) /* the preview makes no repository */ || caps?.act === false /* the promise is read on the computer of the Hub only */ ? null : <Button disabled={!idle} busy={checking} onClick={() => void showPromise()}>{checking ? "Reading what it promises" : "See what it promises and costs first"}</Button>}
          <Button kind="main" type={inFoot ? "button" : "submit"} onClick={inFoot ? () => void submit() : undefined} busy={busy} disabled={!idle || !can.ok} reason={can.ok ? undefined : can.why ?? undefined}>{busy ? "Starting" : wide ? "Find the repositories" : goal ? "Start the goal" : "Start"}</Button>
        </div>
  );
  const whereField = <Field label="Where">{(p) => <Select id={p.id} label="Where" value={pick} disabled={asIssue && read.own} onChange={setPick} options={[{ value: "", label: "A new app" }, ...list.map((c) => ({ value: c.value, label: c.label === c.value ? c.label : `${c.label} (${c.value})` }))]} />}</Field>;
  const notes = (
    <>
      {waits ? <p className="lk-note" role="status">{waits}</p> : null}
      {!can.ok ? <p className="lk-note" role="status">{can.why}</p> : queueLine ? <p className="lk-note">{queueLine}</p> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
      <StartedLine onFollow={onFollow} />
    </>
  );
  const form = (
    <form className="lk-startbox" data-testid="startbox" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className={chips ? "lk-askbox" : "lk-startbox"}>
      <TextArea label="What should Loki build or fix" kind="text" enterKeyHint="enter" value={text} autoFocus={autoFocus} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !touch && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }}
        placeholder={hint ?? (chips ? "Write an idea, or paste an issue link" : "Write an idea, paste an issue link, or say owner/name#123")} help={text.trim() ? line : undefined} />
      {text.trim() && !wide && (needsAdd || (asIssue && !read.known && read.repo)) ? (
        <div className="lk-sect">
          {needsAdd ? <Button busy={adding} onClick={() => void addIt()}>{adding ? "Adding" : `Add ${read.repo} to this machine`}</Button> : <p className="lk-note">{read.repo} is not on this machine. Write owner/name#{read.target.split("#")[1]} to add it.</p>}
        </div>
      ) : null}
      {chips ? (
        <>
          <div className="lk-chips">
            <Chip label={(asIssue && read.own ? read.choice?.label : chosen?.label) ?? "A new app"} onClick={() => setWhere(!where)} />
            <Button kind="plain" onClick={() => { keepDraft({ text, pick }); setText(""); onMore?.(); }}>More options</Button>
            <Button kind="main" type="submit" busy={busy} disabled={!idle || !can.ok} reason={can.ok ? undefined : can.why ?? undefined}>{busy ? "Starting" : "Start"}</Button>
          </div>
          {where ? whereField : null}
        </>
      ) : null}
      </div>
      {chips ? notes : (
        <>
      <div className="lk-sect">
        {wide ? null : whereField}
        {newApp && words && !wide ? <TextField label="Folder name" kind="code" value={app ?? appNameFrom(text)} onChange={(e) => setApp(e.target.value.toLowerCase())} aria-label="Folder name of the new app" /> : null}
        {newApp && words && !wide ? <Checkbox label="Make a private repository for it" checked={makeRepo} onChange={setMakeRepo} /> : null}
        {newApp && words && !wide ? <p className="lk-help">Loki makes a private repository named {appName} under the login of this computer and pushes the first commit there. The app is built as a pull request you can merge. Without it the app stays in a folder on this computer.</p> : null}
        <Checkbox label="Work on it in parts (a long goal)" checked={goal} onChange={(v) => { setGoal(v); if (v) setWide(false); else setOnRunners(false); }} />
        <p className="lk-help" id={`${ids}-goal`}>Loki plans parts, shows the plan and waits a while for your changes, then runs each part as its own run and checks the goal line by line. It can take hours.</p>
        {goal ? <Checkbox label="Run the parts on runners" checked={onRunners} onChange={setOnRunners} /> : null}
        {goal ? <p className="lk-help">Each part goes to this Hub's queue and runs on a runner that holds its repository. This computer still merges, checks and labels every part. With no runner for a repository, the part waits and the goal's page says so.</p> : null}
        <Checkbox label="In every repository it applies to" checked={wide} onChange={(v) => { setWide(v); if (v) { setGoal(false); setOnRunners(false); } }} />
        <p className="lk-help" id={`${ids}-wide`}>Loki reads the repositories connected to this machine, shows which ones need this change and the lines that say so, and waits for you before anything is built.</p>
        {wide ? <TextField label="Text to look for (optional)" kind="code" help="Empty: Loki works it out from what you wrote." value={sign} onChange={(e) => setSign(e.target.value)} placeholder="For example: oldlog.write(" autoComplete="off" /> : null}
        {wide ? (
          <div className="lk-fields">
            <Field label="An example already done by hand (optional)">{(p) => <Select id={p.id} label="An example already done by hand (optional)" value={exKind} onChange={(v) => setExKind(v as "commit" | "issue" | "file")} options={[{ value: "commit", label: "A commit" }, { value: "issue", label: "An issue" }, { value: "file", label: "A file" }]} />}</Field>
            <TextField label={exKind === "commit" ? "Repository and commit" : exKind === "issue" ? "Repository and issue number" : "Repository and file path"} kind="code" value={exRef} onChange={(e) => setExRef(e.target.value)} placeholder={exKind === "commit" ? "payments@3f2a9c1" : exKind === "issue" ? "payments#42" : "payments:src/log.ts"} autoComplete="off" />
          </div>
        ) : null}
        {goalIssue ? <p className="lk-note lk-bad" role="alert">{wide ? "A change in every repository is written in words, not as an issue link. Say above what should change." : "A long goal is written in words, not as an issue link. Say above what should be true when it is done."}</p> : null}
      </div>
      <div className="lk-sect">
        <button type="button" className="lk-line lk-name lk-tap" aria-expanded={more} onClick={() => { if (!more) onMore?.(); setMore(!more); }} data-testid="fold"><Icon id={more ? "down" : "right"} />More options</button>
        {more ? (
          <div className="lk-fields">
            <TextField label="Stop at this cost (USD)" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No cap" />
            <label>Model for the build<ModelField role="dev" name="Model for the build" value={choice} onChange={setChoice} /></label>
            <RunChoices value={choice} onChange={setChoice} roles={ROLES.filter((r) => r.key !== "dev")} />
            <Checkbox label="Split one run into parallel pieces" checked={split && !goal} disabled={goal} onChange={setSplit} />
            {goal || split || wide ? null : <Field label="Tries" help="More than one: if the first try does not pass every check, Loki makes the others with the same choices and keeps the one the checks favour.">{(p) => <Select id={p.id} label="Tries" value={tries} onChange={setTries} options={["1", "2", "3", "4", "5", "6"].map((n) => ({ value: n, label: n }))} />}</Field>}
          </div>
        ) : null}
      </div>
      <div className="lk-sect">
        {triesCost ? <p className="lk-note" role="status">{triesCost}</p> : null}
        {inFoot ? null : acts}
        {notes}
      </div>
        </>
      )}
    </form>
  );
  return frame ? <>{frame(form, inFoot ? acts : undefined)}</> : form;
}

/** New work: the start box, or a thread with Loki, in one dialog. */
export function NewWork({ open, onClose, origins, defaultRepo, onStarted }: { open: boolean; onClose: () => void; origins: string[]; defaultRepo: string | null; onStarted: () => void }) {
  const [tab, setTab] = useState("start");
  const [fill, setFill] = useState<{ text: string } | null>(null);
  const talk = useTalk(open && tab === "talk", onClose, (text) => { setFill({ text }); setTab("start"); });
  if (!open) { if (fill) setFill(null); return null; }
  const tabs = <Segmented label="How to ask" value={tab} options={[{ value: "start", label: "Start" }, { value: "talk", label: "Talk" }]} onChange={setTab} />;
  // one dialog for both tabs, so the start box keeps what was typed
  return <StartBox defaultRepo={defaultRepo} origins={origins} onStarted={onStarted} onFollow={onClose} autoFocus ids="nw" fill={fill} frame={(body, foot) => <Dialog title="New work" onClose={onClose} foot={tab === "talk" ? talk.foot : foot}>{tabs}{tab === "talk" ? talk.body : <>{body}</>}</Dialog>} />;
}
