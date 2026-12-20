// New work: what to build (owner/repo#N, an issue link or one line), the repository, a spend cap and the model for the build, with the provider and
// the other roles' models under More options. "Work on this as a long goal, in parts" starts it as a program (--program) instead. These are exactly the fields POST /v1/start takes (packages/control-plane/src/server/spawn.ts planStart).
// Start now posts to POST /v1/start (the run then appears through the event stream). "Show me the contract first" posts the same input and options
// to POST /v1/contract, which runs `loki start --dry-run --json` and keeps its contract for 24 hours: the acceptance lines, whether the branch merges,
// the estimate and what it cannot do. "Start with this contract" starts exactly that plan (POST /v1/contract/:id/start); "Change something" goes back.
import { useEffect, useRef, useState } from "react";
import { getProviders, getRepos, getWorkCaps, previewContract, startContract, startRun, type ContractView, type ProviderRow, type RoleModels, type StartAck, type WorkCaps } from "../api";
import { canDo, QUEUED_TEXT, startQueueLine } from "../lib/model";
import { useStartWatch } from "../lib/data";
import { choiceFor, startChoices, type RepoChoice } from "../lib/data";
import { href } from "../lib/router";
import { Icon } from "./Icon";

const ISSUE_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\/?$/;
/** A GitHub issue URL becomes the owner/repo#N form the server accepts; anything else is sent as typed. */
export const normalizeTarget = (s: string): string => { const m = ISSUE_URL.exec(s.trim()); return m ? `${m[1]}#${m[2]}` : s.trim(); };

/** The five roles `loki start` takes a model for (--plan-model ... --advisor-model), in the order a run uses them. */
export const ROLES: { key: keyof RoleModels; label: string }[] = [{ key: "plan", label: "Plan" }, { key: "dev", label: "Build" }, { key: "test", label: "Tests" }, { key: "review", label: "Review" }, { key: "advisor", label: "Advisor" }];
const TIERS = ["haiku", "sonnet", "opus"];
/** Only the roles that were set; an empty object is left out of the request so Loki keeps its own choice. */
export const pickRoles = (r: RoleModels): RoleModels => Object.fromEntries(Object.entries(r).filter(([, v]) => typeof v === "string" && v.trim() !== "").map(([k, v]) => [k, (v as string).trim()])) as RoleModels;

/** The repository the dialog opens on: the one asked for when the server accepts it, else the first accepted one. missing names a request it could not honour. */
/** The Details line of a start's answer: the command and pid of a start on this machine, or the queue item a runner will take. */
export const ackLine = (r: StartAck): string => (r.state === "queued" || r.queued === true ? `queued${r.item_id ? ` as ${r.item_id}` : ""}` : `loki ${r.command ?? "start"}${typeof r.pid === "number" ? ` (pid ${r.pid})` : ""}`);

export function initialRepo(choices: readonly RepoChoice[], want: string | null): { value: string; missing: string | null } {
  const hit = choiceFor(choices, want);
  return { value: hit?.value ?? choices[0]?.value ?? "", missing: want && !hit ? want : null };
}

export function NewWork({ open, onClose, origins, defaultRepo, onStarted }: { open: boolean; onClose: () => void; origins: string[]; defaultRepo: string | null; onStarted: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState("");
  const [repo, setRepo] = useState("");
  const [choices, setChoices] = useState<RepoChoice[] | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [provider, setProvider] = useState("");
  const [roles, setRoles] = useState<RoleModels>({});
  const [checking, setChecking] = useState(false);
  const [contract, setContract] = useState<ContractView | null>(null);
  const [budget, setBudget] = useState("");
  const [split, setSplit] = useState(false); // #815: --split, off by default
  const [goal, setGoal] = useState(false); // --program: a long goal, worked on in parts; the Goals page (#goals) follows it
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<{ command: string; goal?: boolean } | null>(null);
  const [caps, setCaps] = useState<WorkCaps | null>(null); // what this Hub can do (GET /v1/work caps); null from an older server: Start stays on
  const sw = useStartWatch(); // after the click answers: starting, then running, or the CLI's refusal on this screen (never "started" for a refusal)
  useEffect(() => { getProviders().then((p) => setProviders(p.providers.filter((x) => x.installed))).catch(() => setProviders([])); }, []);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setErr(null); setOk(null); setContract(null); setChoices(null); setMissing(null);
      getWorkCaps().then(setCaps).catch(() => setCaps(null));
      getRepos().then((r) => { const c = startChoices(r, origins), i = initialRepo(c, defaultRepo); setChoices(c); setRepo(i.value); setMissing(i.missing); })
        .catch((e: unknown) => { setChoices([]); setRepo(""); setErr((e as Error).message); });
      d.showModal?.();
    }
    if (!open && d.open) d.close();
  }, [open, defaultRepo, origins]);
  const options = () => { const r = pickRoles(roles); return { repo, ...(provider ? { provider } : {}), ...(Object.keys(r).length ? { roles: r } : {}), ...(budget.trim() ? { budget: budget.trim() } : {}), ...(goal ? { program: true } : split ? { split: true } : {}) }; };
  const showContract = async (): Promise<void> => {
    setChecking(true); setErr(null); setOk(null); setContract(null);
    try {
      const { repo: r, ...o } = options();
      setContract(await previewContract(normalizeTarget(target), r || undefined, o));
    } catch (e) { setErr((e as Error).message); } finally { setChecking(false); }
  };
  const startFromContract = async (): Promise<void> => {
    if (!contract) return;
    setBusy(true); setErr(null); setOk(null);
    try {
      const r = await startContract(contract.id);
      setOk({ command: ackLine(r as StartAck) }); setContract(null); setTarget(""); onStarted(); void sw.run(() => Promise.resolve(r as StartAck));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const submit = async (): Promise<void> => {
    setBusy(true); setErr(null); setOk(null); setContract(null);
    try {
      const r = await startRun(normalizeTarget(target), options());
      setOk({ command: ackLine(r), goal }); setTarget(""); setGoal(false); onStarted(); void sw.run(() => Promise.resolve(r));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const asIssue = goal && /^[^\s/]+\/[^\s/]+#\d+$/.test(normalizeTarget(target)); // `--program` takes words, not an issue: said here, before anything is sent
  const opencode = provider === "opencode";
  const model = (k: keyof RoleModels, label: string, cls?: string) => opencode
    ? <input className={cls} aria-label={label} value={roles[k] ?? ""} onChange={(e) => setRoles({ ...roles, [k]: e.target.value })} placeholder="Default" />
    : <select className={cls} aria-label={label} value={roles[k] ?? ""} onChange={(e) => setRoles({ ...roles, [k]: e.target.value })}><option value="">Default</option>{TIERS.map((t) => <option key={t} value={t}>{t}</option>)}</select>;
  const idle = !busy && !checking && !!target.trim() && !!repo && !asIssue;
  const can = canDo("start", caps), queueLine = startQueueLine(caps); // Start is off with the plain reason when this Hub cannot start or queue it
  return (
    <dialog ref={ref} aria-labelledby="dlgT" onClose={onClose} onCancel={onClose}>
      <form className="dlg" method="dialog" onSubmit={(e) => { e.preventDefault(); if (idle && can.ok && !contract) void submit(); }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 id="dlgT">New work</h3>
          <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}><Icon id="x" /></button>
        </div>
        {contract ? <ContractCard c={contract} busy={busy} onStart={() => void startFromContract()} onChange={() => { setContract(null); setErr(null); }} startOff={can.ok ? null : can.why} queueLine={queueLine} /> : <>
        <div>
          <label className="f" style={{ marginTop: 0 }} htmlFor="nw-target">What should be built or fixed</label>
          <textarea id="nw-target" className="inp" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Paste an issue link (owner/repo#123), or write the change in one line" />
        </div>
        <div className="fields">
          <label>Repository
            <select value={repo} onChange={(e) => { setRepo(e.target.value); setMissing(null); }}>{choices === null ? <option value="">Loading</option> : choices.length === 0 ? <option value="">No checkout on this machine</option> : choices.map((c) => <option key={c.value} value={c.value}>{c.label === c.value ? c.label : `${c.label} (${c.value})`}</option>)}</select>
          </label>
          <label>Stop at this cost (USD)<input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No cap" /></label>
          <label>Model for the build{model("dev", "Model for the build")}</label>
        </div>
        <label style={{ display: "grid", gridTemplateColumns: "18px minmax(0,1fr)", gap: "2px 10px", fontSize: 14, cursor: "pointer" }}>
          <input type="checkbox" checked={goal} onChange={(e) => setGoal(e.target.checked)} aria-describedby="nw-goal" style={{ width: 16, height: 16, marginTop: 3 }} /> Work on this as a long goal, in parts
          <span id="nw-goal" className="hint" style={{ gridColumn: 2, color: "var(--fg2)" }}>Loki plans parts, runs each as its own run, and proves the goal line by line. It can take hours.</span>
        </label>
        {asIssue ? <p className="msg bad" role="alert" style={{ marginTop: 0 }}>A long goal is written in words, not as an issue link. Say above what should be true when it is done.</p> : null}
        <details>
          <summary>More options</summary>
          <div className="fields" style={{ marginTop: 12 }}>
            <label>Provider
              <select value={provider} onChange={(e) => setProvider(e.target.value)}><option value="">Default</option>{providers.map((p) => <option key={p.id} value={p.id}>{p.id}</option>)}</select>
            </label>
            {ROLES.filter((r) => r.key !== "dev").map((r) => <label key={r.key}>{r.label} model{model(r.key, `${r.label} model`)}</label>)}
            <label><input type="checkbox" checked={split && !goal} disabled={goal} onChange={(e) => setSplit(e.target.checked)} /> Split: when Loki reads the task as several separate pieces of work, build them as ordered parts</label>
          </div>
        </details>
        <div className="btns" style={{ marginTop: 0 }}>
          {goal ? null : <button type="button" className="btn pri" disabled={!idle} onClick={() => void showContract()}>{checking ? "Reading the contract" : "Show me the contract first"}</button>}
          <button type="submit" className={`btn${goal ? " pri" : ""}`} disabled={!idle || !can.ok} title={can.ok ? undefined : can.why ?? undefined}>{busy ? "Starting" : goal ? "Start the goal" : "Start now"}</button>
        </div>
        {!can.ok ? <p className="msg" role="status">{can.why}</p> : queueLine ? <p className="note">{queueLine}</p> : null}
        </>}
        {missing && !contract ? <p className="msg" role="status">{missing} has no checkout on this machine that Loki knows, so a run cannot start there from here. Pick a repository above, or run loki start in its folder once.</p> : null}
        {err ? <p className="msg bad" role="alert">{err}</p> : null}
        {ok ? (
          <div role="status">
            <p className={`msg${sw.view?.phase === "refused" || sw.view?.phase === "exited" ? " bad" : ""}`}>{ok.goal && sw.view?.phase !== "refused" && sw.view?.phase !== "exited" && sw.view?.phase !== "queued" ? <>Starting. Loki plans the first parts, then works on them. <a href={href.hub("goals")} onClick={onClose} style={{ textDecoration: "underline" }}>Follow it on the Goals page</a>.</> : sw.view?.phase === "running" ? "Running. It shows under Running in a few seconds." : sw.view?.phase === "queued" ? QUEUED_TEXT : sw.view ? sw.view.text : "Starting. It shows under Running in a few seconds."}</p>
            <details><summary>Details</summary><pre className="checkout">{ok.command}</pre></details>
          </div>
        ) : null}
        {contract ? null : goal ? <p className="msg" style={{ marginTop: 0 }}>Loki writes down what the goal promises before it builds, and asks you only when a decision is yours. The Goals page shows both. You can stop it at any time.</p> : <p className="msg" style={{ marginTop: 0 }}>Show me the contract first runs the preflight only: you get the acceptance lines Loki will hold itself to, whether the branch merges, what it should cost and anything it cannot do. No model works on the change and nothing is spent until you start.</p>}
      </form>
    </dialog>
  );
}

const usd2 = (n: number): string => `$${n.toFixed(2)}`;
const MERGE_WORD = { yes: "The branch merges into", no: "The branch does not merge cleanly into", unknown: "Whether the branch merges is not known yet" } as const;

/** The contract a dry run returned, pure in its props: what the run will hold itself to, before anything is spent. */
export function ContractCard({ c, busy, onStart, onChange, startOff = null, queueLine = null }: { c: ContractView; busy: boolean; onStart: () => void; onChange: () => void; startOff?: string | null; queueLine?: string | null }) {
  const m = c.merges, st = (m?.state ?? "unknown") as keyof typeof MERGE_WORD;
  return (
    <div className="card contract" role="region" aria-label="The contract">
      <h3>The contract</h3>
      <p className="plain">For <b>{c.input}</b> in {c.repo}. Nothing has run and nothing is spent.</p>
      <div className="blk">
        <h4>It will hold itself to <span>{c.acceptance.length} line{c.acceptance.length === 1 ? "" : "s"}</span></h4>
        {c.acceptance.length ? <ul className="checks">{c.acceptance.map((a, i) => <li key={i}><span className="st idle" /><span>{a.line} <span className="dim">from the {a.source}</span></span></li>)}</ul>
          : <p className="plain">No acceptance line yet. Loki writes them from the task when the run starts.</p>}
      </div>
      <div className="grid2">
        <div className="fact"><div className="k">Merge</div><div className="s">{m ? (st === "unknown" ? MERGE_WORD.unknown : `${MERGE_WORD[st]} ${m.target ?? "its target"}`) : MERGE_WORD.unknown}.{m?.line ? ` ${m.line}` : ""}</div></div>
        <div className="fact"><div className="k">Estimate</div><div className="s">{c.estimate ? `${usd2(c.estimate.usd_low)} to ${usd2(c.estimate.usd_high)}${c.estimate.size === "large" ? " for a large issue" : ""}${typeof c.estimate.minutes === "number" ? `, about ${Math.max(1, Math.round(c.estimate.minutes))} minute${Math.max(1, Math.round(c.estimate.minutes)) === 1 ? "" : "s"}` : ""}.` : "No estimate: no earlier run to measure from."}</div></div>
      </div>
      {c.cannot.length ? <div className="blk"><h4>What it cannot do</h4><ul className="plainlist">{c.cannot.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
      <div className="btns">
        <button type="button" className="btn pri" disabled={busy || startOff !== null} title={startOff ?? undefined} onClick={onStart}>{busy ? "Starting" : "Start with this contract"}</button>
        <button type="button" className="btn" disabled={busy} onClick={onChange}>Change something</button>
      </div>
      {startOff ? <p className="msg" role="status">{startOff}</p> : queueLine ? <p className="note">{queueLine}</p> : null}
      <details><summary>Details</summary><pre className="checkout">{`loki ${c.command}\ncontract ${c.id}, kept until ${c.expires_at.slice(0, 16).replace("T", " ")} UTC${m?.action ? `\nmerge action: ${m.action}` : ""}${c.estimate?.source ? `\nestimate from: ${c.estimate.source}` : ""}`}</pre></details>
    </div>
  );
}
