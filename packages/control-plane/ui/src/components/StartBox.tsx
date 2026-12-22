// The start box: one text box for an idea, an issue, a repository or a goal, with one line under it that says what Loki read, and one main button.
// An issue link or owner/name#N picks its own repository; words with no repository named and none chosen start a new app in a new folder. The second
// button shows what Loki promises and what it should cost before anything is spent. These are the fields POST /v1/start takes (server/spawn.ts planStart),
// plus new_app; POST /v1/contract takes the same input for the preview and POST /v1/repos/add puts a repository on this machine.
import { useEffect, useRef, useState } from "react";
import { getRepos, getWorkCaps, sendJson, startContract, type ContractView, type StartAck, type WorkCaps } from "../api";
import { canDo, startQueueLine } from "../lib/model";
import { choiceFor, readGoals, startChoices, type RepoChoice } from "../lib/data";
import { noteStarted, startedFrom, type Started } from "../lib/started";
import { StartedLine } from "./Started";
import { appNameFrom, dollarText, plainRefusal, readStartText, startLine } from "../lib/issues";
import { createWide } from "../lib/wide";
import { href } from "../lib/router";
import { choiceOptions, ModelField, NO_CHOICE, RunChoices, ROLES, type RunChoice } from "./RunChoices";

/** The Details line of a start's answer: the command and pid of a start on this machine, or the queue item a runner will take. */
export const ackLine = (r: StartAck): string => (r.state === "queued" || r.queued === true ? `queued${r.item_id ? ` as ${r.item_id}` : ""}` : `loki ${r.command ?? "start"}${typeof r.pid === "number" ? ` (pid ${r.pid})` : ""}`);

/** The repository a box opens on: the one asked for when the server accepts it. missing names a request it could not honour. */
export function initialRepo(choices: readonly RepoChoice[], want: string | null): { value: string; missing: string | null } {
  const hit = choiceFor(choices, want);
  return { value: hit?.value ?? choices[0]?.value ?? "", missing: want && !hit ? want : null };
}

const usd2 = (n: number): string => `$${n.toFixed(2)}`;
const MERGE_WORD = { yes: "The branch merges into", no: "The branch does not merge cleanly into", unknown: "Whether the branch merges is not known yet" } as const;

/** What Loki promises, from a dry run: what the run will hold itself to, before anything is spent. Pure in its props. */
export function ContractCard({ c, busy, onStart, onChange, startOff = null, queueLine = null }: { c: ContractView; busy: boolean; onStart: () => void; onChange: () => void; startOff?: string | null; queueLine?: string | null }) {
  const m = c.merges, st = (m?.state ?? "unknown") as keyof typeof MERGE_WORD;
  return (
    <div className="card contract" role="region" aria-label="What Loki promises">
      <h3>What Loki promises</h3>
      <p className="plain">For <b>{c.input}</b> in {c.repo}. Nothing has run and nothing is spent.</p>
      <div className="blk">
        <h4>It will hold itself to <span>{c.acceptance.length} line{c.acceptance.length === 1 ? "" : "s"}</span></h4>
        {c.acceptance.length ? <ul className="checks">{c.acceptance.map((a, i) => <li key={i}><span className="st idle" /><span>{a.line} <span className="dim">from the {a.source}</span></span></li>)}</ul>
          : <p className="plain">No acceptance line yet. Loki writes them from the task when the run starts.</p>}
      </div>
      <div className="grid2">
        <div className="fact"><div className="k">Merge</div><div className="s">{m ? (st === "unknown" ? MERGE_WORD.unknown : `${MERGE_WORD[st]} ${m.target ?? "its target"}`) : MERGE_WORD.unknown}.{m?.line ? ` ${m.line}` : ""}</div></div>
        <div className="fact"><div className="k">Cost</div><div className="s">{c.estimate ? `${usd2(c.estimate.usd_low)} to ${usd2(c.estimate.usd_high)}${c.estimate.size === "large" ? " for a large issue" : ""}${typeof c.estimate.minutes === "number" ? `, about ${Math.max(1, Math.round(c.estimate.minutes))} minute${Math.max(1, Math.round(c.estimate.minutes)) === 1 ? "" : "s"}` : ""}.` : "Not measured: no earlier run to measure from."}</div></div>
      </div>
      {c.cannot.length ? <div className="blk"><h4>What it cannot do</h4><ul className="plainlist">{c.cannot.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
      <div className="btns">
        <button type="button" className="btn pri" disabled={busy || startOff !== null} title={startOff ?? undefined} onClick={onStart}>{busy ? "Starting" : "Start with this"}</button>
        <button type="button" className="btn" disabled={busy} onClick={onChange}>Change something</button>
      </div>
      {startOff ? <p className="msg" role="status">{startOff}</p> : queueLine ? <p className="note">{queueLine}</p> : null}
      <details><summary>Details</summary><pre className="checkout">{`loki ${c.command}\npreview ${c.id}, kept until ${c.expires_at.slice(0, 16).replace("T", " ")} UTC${m?.action ? `\nmerge action: ${m.action}` : ""}${c.estimate?.source ? `\ncost from: ${c.estimate.source}` : ""}`}</pre></details>
    </div>
  );
}

export function StartBox({ defaultRepo, origins, onStarted, autoFocus = false, onMore, onFollow }: { defaultRepo: string | null; origins: string[]; onStarted: () => void; autoFocus?: boolean; onMore?: () => void; /** the person followed the line to the run (a dialog closes) */ onFollow?: () => void }) {
  const [text, setText] = useState("");
  const [choices, setChoices] = useState<RepoChoice[] | null>(null);
  const [pick, setPick] = useState(""); // the repository the person chose (a folder name); "" is none: words then start a new app
  const [app, setApp] = useState(""); // the new folder's name, once the person edited it
  const [choice, setChoice] = useState<RunChoice>(NO_CHOICE);
  const [budget, setBudget] = useState("");
  const [split, setSplit] = useState(false);
  const [goal, setGoal] = useState(false); // --program: a long goal, worked on in parts
  const [sign, setSign] = useState(""); // for a wide change: the text a repository that needs it contains; empty, Loki works it out
  const [exKind, setExKind] = useState<"commit" | "issue" | "file">("commit"), [exRef, setExRef] = useState(""); // an example of the change done by hand (optional)
  const [wide, setWide] = useState(false); // the third choice: one change, in every repository it applies to (POST /v1/wide)
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [contract, setContract] = useState<ContractView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [caps, setCaps] = useState<WorkCaps | null>(null); // start and start_who: an older server sends neither
  const box = useRef<HTMLTextAreaElement>(null);
  const loadChoices = (): Promise<void> => getRepos().then((r) => { const c = startChoices(r, origins); setChoices(c); setPick((p) => p || (choiceFor(c, defaultRepo)?.value ?? "")); })
    .catch((e: unknown) => { setChoices([]); setErr(plainRefusal((e as Error).message)); });
  useEffect(() => { getWorkCaps().then(setCaps).catch(() => setCaps(null)); }, []);
  useEffect(() => { setPick(""); void loadChoices(); }, [defaultRepo, origins.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (autoFocus) box.current?.focus(); }, [autoFocus]);

  const list = choices ?? [];
  const chosen = list.find((c) => c.value === pick) ?? null;
  const read = readStartText(text, list, chosen);
  const asIssue = read.kind === "issue";
  const repoValue = asIssue ? read.choice?.value ?? null : read.kind === "idea" ? chosen?.value ?? null : null;
  const newApp = read.kind === "idea" && !chosen;
  const appName = newApp ? (app.trim() || appNameFrom(text)) : "";
  const goalIssue = (goal || wide) && asIssue; // a long goal, and a change in every repository, are written in words
  const words = read.kind !== "repository" && read.kind !== "pull" && text.trim() !== "";
  const can = canDo("start", caps), queueLine = startQueueLine(caps);
  const needsAdd = (asIssue || read.kind === "repository") && !read.known && !!read.repo && read.repo.includes("/");
  const idle = !busy && !checking && !adding && words && !goalIssue && (!asIssue || read.known) && choices !== null;
  const line = startLine(read, { chosen: chosen?.label ?? null, app: appName });

  const options = () => ({ ...choiceOptions(choice), ...(dollarText(budget) ? { budget: dollarText(budget) } : {}), ...(goal ? { program: true } : split ? { split: true } : {}) });
  const body = () => ({ target: read.target, ...(repoValue ? { repo: repoValue } : {}), ...(newApp ? { new_app: appName } : {}), ...options() });
  const noted = (r: StartAck, kind: Started["kind"]): void => noteStarted(startedFrom(r, { text, kind, where: newApp ? appName : read.choice?.label ?? chosen?.label ?? read.repo }));
  const kindOf = (): Started["kind"] => (goal ? "goal" : asIssue ? "issue" : newApp ? "app" : "idea");
  const fail = (e: unknown): void => setErr(plainRefusal((e as Error).message));

  const submit = async (): Promise<void> => {
    if (!idle || !can.ok || contract) return;
    setBusy(true); setErr(null);
    try {
      if (wide) { // nothing is built here: Loki reads the repositories it knows and the page of the change waits for the person
        const w = await createWide({ text: text.trim(), ...(sign.trim() ? { signs: [{ id: "s1", kind: "text" as const, query: sign.trim(), why: "given by the person who asked" }] } : {}), ...(exRef.trim() ? { example: { kind: exKind, ref: exRef.trim() } } : {}) });
        setText(""); setWide(false); setSign(""); setExRef(""); onStarted(); onFollow?.(); location.hash = href.wide(w.id);
        return;
      }
      const r = await sendJson<StartAck>("POST", "/v1/start", body());
      noted(r, kindOf()); setText(""); setApp(""); setGoal(false); onStarted();
      if (goal) for (const ms of [3000, 8000, 20000]) setTimeout(() => readGoals(true), ms);
      if (newApp) void loadChoices(); // the new folder is a repository from now on
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const showPromise = async (): Promise<void> => {
    setChecking(true); setErr(null); setContract(null);
    try {
      const { target, repo, new_app, ...o } = body() as { target: string; repo?: string; new_app?: string };
      setContract(await sendJson<ContractView>("POST", "/v1/contract", { input: target, ...(repo ? { repo } : {}), ...(new_app ? { new_app } : {}), ...(Object.keys(o).length ? { options: o } : {}) }));
    } catch (e) { fail(e); } finally { setChecking(false); }
  };
  const startFromPromise = async (): Promise<void> => {
    if (!contract) return;
    setBusy(true); setErr(null);
    try {
      const r = await startContract(contract.id) as StartAck;
      noted(r, kindOf()); setContract(null); setText(""); setApp(""); onStarted();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const addIt = async (): Promise<void> => {
    if (!read.repo) return;
    setAdding(true); setErr(null);
    try { await sendJson("POST", "/v1/repos/add", { repo: read.repo }); await loadChoices(); } catch (e) { fail(e); } finally { setAdding(false); }
  };

  if (caps && caps.start === false) return <p className="msg startbox" role="status">{caps.start_who ?? "You cannot start work from this page."}</p>;
  if (contract) return (
    <div className="startbox">
      <ContractCard c={contract} busy={busy} onStart={() => void startFromPromise()} onChange={() => { setContract(null); setErr(null); }} startOff={can.ok ? null : can.why} queueLine={queueLine} />
      {err ? <p className="msg bad" role="alert">{err}</p> : null}
    </div>
  );
  return (
    <form className="startbox" style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div>
        <label className="f" style={{ marginTop: 0 }} htmlFor="sb-text">What should Loki build or fix</label>
        <textarea id="sb-text" ref={box} className="inp" value={text} aria-describedby="sb-line" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }}
          placeholder="Write an idea, paste an issue link, or say owner/name#123" />
      </div>
      {text.trim() && !wide ? (
        <div id="sb-line" role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 10px", minWidth: 0 }}>
          <span className="plain" style={{ margin: 0, overflowWrap: "anywhere" }}>{line}</span>
          {needsAdd ? <button type="button" className="btn" disabled={adding} onClick={() => void addIt()}>{adding ? "Adding" : `Add ${read.repo} to this machine`}</button> : null}
          {asIssue && !read.known && !needsAdd && read.repo ? <span className="note">{read.repo} is not on this machine. Write owner/name#{read.target.split("#")[1]} to add it.</span> : null}
        </div>
      ) : <span id="sb-line" />}
      {newApp && words && !wide ? <label className="f" style={{ marginTop: 0 }}>Folder name<input className="inp" value={app || appNameFrom(text)} onChange={(e) => setApp(e.target.value.toLowerCase())} aria-label="Folder name of the new app" style={{ marginTop: 4 }} /></label> : null}
      <label style={{ display: "grid", gridTemplateColumns: "18px minmax(0,1fr)", gap: "2px 10px", fontSize: 14, cursor: "pointer" }}>
        <input type="checkbox" checked={goal} onChange={(e) => { setGoal(e.target.checked); if (e.target.checked) setWide(false); }} aria-describedby="sb-goal" style={{ width: 16, height: 16, marginTop: 3 }} /> Work on it in parts (a long goal)
        <span id="sb-goal" className="hint" style={{ gridColumn: 2, color: "var(--fg2)" }}>Loki plans parts, shows the plan and waits a while for your changes, then runs each part as its own run and proves the goal line by line. It can take hours.</span>
      </label>
      <label style={{ display: "grid", gridTemplateColumns: "18px minmax(0,1fr)", gap: "2px 10px", fontSize: 14, cursor: "pointer" }}>
        <input type="checkbox" checked={wide} onChange={(e) => { setWide(e.target.checked); if (e.target.checked) setGoal(false); }} aria-describedby="sb-wide" style={{ width: 16, height: 16, marginTop: 3 }} /> In every repository it applies to
        <span id="sb-wide" className="hint" style={{ gridColumn: 2, color: "var(--fg2)" }}>Loki reads the repositories connected to this machine, shows which ones need this change and the lines that say so, and waits for you before anything is built.</span>
      </label>
      {wide ? <label className="f" style={{ marginTop: 0 }}>Text to look for (optional: empty, Loki works it out from what you wrote)<input className="inp" value={sign} onChange={(e) => setSign(e.target.value)} placeholder="For example: oldlog.write(" autoComplete="off" style={{ marginTop: 4 }} /></label> : null}
      {wide ? (
        <div className="fields" style={{ marginTop: 0 }}>
          <label>An example (optional): a commit where it was already done by hand, an issue, or a file
            <select aria-label="What the example is" value={exKind} onChange={(e) => setExKind(e.target.value as "commit" | "issue" | "file")} style={{ marginTop: 4 }}>
              <option value="commit">A commit</option><option value="issue">An issue</option><option value="file">A file</option>
            </select>
          </label>
          <label>{exKind === "commit" ? "Repository and commit" : exKind === "issue" ? "Repository and issue number" : "Repository and file path"}
            <input className="inp" value={exRef} onChange={(e) => setExRef(e.target.value)} placeholder={exKind === "commit" ? "payments@3f2a9c1" : exKind === "issue" ? "payments#42" : "payments:src/log.ts"} autoComplete="off" style={{ marginTop: 4 }} />
          </label>
        </div>
      ) : null}
      {goalIssue ? <p className="msg bad" role="alert" style={{ marginTop: 0 }}>{wide ? "A change in every repository is written in words, not as an issue link. Say above what should change." : "A long goal is written in words, not as an issue link. Say above what should be true when it is done."}</p> : null}
      <details onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) onMore?.(); }}>
        <summary>More options</summary>
        <div className="fields" style={{ marginTop: 12 }}>
          <label>Where
            <select value={pick} disabled={asIssue && read.own} onChange={(e) => setPick(e.target.value)}><option value="">A new app</option>{list.map((c) => <option key={c.value} value={c.value}>{c.label === c.value ? c.label : `${c.label} (${c.value})`}</option>)}</select>
          </label>
          <label>Stop at this cost (USD)<input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No cap" /></label>
          <label>Model for the build<ModelField role="dev" name="Model for the build" value={choice} onChange={setChoice} /></label>
          <RunChoices value={choice} onChange={setChoice} roles={ROLES.filter((r) => r.key !== "dev")} />
          <label><input type="checkbox" checked={split && !goal} disabled={goal} onChange={(e) => setSplit(e.target.checked)} /> Split one run into parallel pieces</label>
        </div>
      </details>
      <div className="btns" style={{ marginTop: 0 }}>
        <button type="submit" className="btn pri" disabled={!idle || !can.ok} title={can.ok ? undefined : can.why ?? undefined}>{busy ? "Starting" : wide ? "Find the repositories" : goal ? "Start the goal" : "Start"}</button>
        {goal || wide ? null : <button type="button" className="btn" disabled={!idle} onClick={() => void showPromise()}>{checking ? "Reading what it promises" : "See what it promises and costs first"}</button>}
      </div>
      {!can.ok ? <p className="msg" role="status">{can.why}</p> : queueLine ? <p className="note">{queueLine}</p> : null}
      {err ? <p className="msg bad" role="alert">{err}</p> : null}
      <StartedLine onFollow={onFollow} />
    </form>
  );
}
