// The start box: one text box for an idea, an issue, a repository or a goal, with one line under it that says what Loki read, and one main button.
// An issue link or owner/name#N picks its own repository; words with no repository named and none chosen start a new app in a new folder. The second
// button shows what Loki promises and what it should cost before anything is spent. These are the fields POST /v1/start takes (server/spawn.ts planStart),
// plus new_app; POST /v1/contract takes the same input for the preview and POST /v1/repos/add puts a repository on this machine.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, Checkbox, Chip, Dialog, Field, Fold, Segmented, Select, TextArea, TextField } from "./Controls";
import { useTalk } from "./Talk";
import { useLive, useTouch } from "../lib/touch";
import { usePhone } from "./Table";
import { Icon } from "./Icon";
import { Empty, Note } from "./Status";
import { authToken, base, get, getRepos, getStartReceipt, HttpError, newRequestId, previewContract, probeWhoami, readStartContract, sendJson, startContract, type DurableStartReceipt, type GoalWorkspaceOffer, type StartAck, type WhoAmI, type WorkCaps } from "../api";
import { amountText, canDo, startQueueLine } from "../lib/model";
import { choiceFor, readGoals, startChoices, useAfterContent, type RepoChoice } from "../lib/data";
import { keepDraft, noteStarted, requestedGoalHref, startedFrom, takeDraft, useDraft, type Started } from "../lib/started";
import { StartedLine } from "./Started";
import { appNameFrom, capOf, dollarText, plainRefusal, readStartText, startLine } from "../lib/issues";
import { createWide } from "../lib/wide";
import { href } from "../lib/router";
import { choiceOptions, ModelField, NO_CHOICE, RunChoices, ROLES, pickRoles, type RunChoice } from "./RunChoices";
import { PriceQuote } from "./RunCost";
import { GoalAgreement } from "./Agreement";
import type { ContractView } from "../lib/contract";
import { agreementOwner, type Agreement } from "../../../../../loki-ts/src/plan/agreement_standing";
import { blankSuccess, goalAgreement, GoalMetricFields, goalMetric, matchReceiverWorkspace, matchWriterWorkspace,
  receiverWorkspace, ReceiverRepositories, writerWorkspace, WriterRepositories, type GoalReceiverOffer } from "./PlanStep";

/** The Details line of a start's answer: the command and pid of a start on this machine, or the queue item a runner will take. */
export const ackLine = (r: StartAck): string => (r.state === "queued" || r.queued === true ? `queued${r.item_id ? ` as ${r.item_id}` : ""}` : `loki ${r.command ?? "start"}${typeof r.pid === "number" ? ` (pid ${r.pid})` : ""}`);

/** The repository a box opens on: the one asked for when the server accepts it. missing names a request it could not honour. */
export function initialRepo(choices: readonly RepoChoice[], want: string | null): { value: string; missing: string | null } {
  const hit = choiceFor(choices, want);
  return { value: hit?.value ?? choices[0]?.value ?? "", missing: want && !hit ? want : null };
}

export { pickRoles, ROLES };
export { normalizeTarget } from "../lib/issues";

/** The terms a person can state in one "Name: value" line of the words, and whether the agreement has each. */
const TERMS: [name: string, given: (a: Agreement) => unknown][] = [["Owner", agreementOwner], ["Deadline", (a) => a.deadline ?? a.deadline_unread], ["Baseline", (a) => a.baseline],
  ["Customers", (a) => a.customers?.length], ["Constraints", (a) => a.constraints?.length], ["Exceptions", (a) => a.exceptions?.length]];

const MERGE_WORD = { yes: "The branch merges into", no: "The branch does not merge cleanly into", unknown: "Whether the branch merges is not known yet" } as const;

/** What Loki promises, from a dry run: what the run will hold itself to, before anything is spent. Pure in its props. */
export function ContractCard({ c, busy, onStart, onChange, onAdd, startOff = null, queueLine = null }: { c: ContractView; busy: boolean; onStart: () => void; onChange: () => void; onAdd?: (term: string) => void; startOff?: string | null; queueLine?: string | null }) {
  const m = c.merges, st = (m?.state ?? "unknown") as keyof typeof MERGE_WORD;
  const [more, setMore] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [c.id]);
  return (
    <div role="region" aria-label="What Loki promises" data-testid="contract">
      <div className="lk-sect">
        <h2 ref={heading} tabIndex={-1}>What Loki promises</h2>
        <p>For <b>{c.input}</b> in {c.repo}. Nothing has run and nothing is spent.</p>
      </div>
      <div className="lk-sect">
        <h2>It will hold itself to {c.acceptance.length} line{c.acceptance.length === 1 ? "" : "s"}</h2>
        {c.acceptance.length ? <ul>{c.acceptance.map((a, i) => <li key={i}>{a.line} <span className="lk-f3">from the {a.source}</span></li>)}</ul>
          : <p>No acceptance line yet. Loki writes them from the task when the run starts.</p>}
      </div>
      {c.agreement ? <>
        <GoalAgreement agreement={c.agreement} status="recorded" preview now={Date.now()} />
        {onAdd && TERMS.some(([, given]) => !given(c.agreement!)) ? <div className="lk-sect"><ul aria-label="Terms not given">
          {TERMS.filter(([, given]) => !given(c.agreement!)).map(([name]) => <li key={name}>{name}: not given <Button small kind="plain" disabled={busy} aria-label={`Add ${name.toLowerCase()}`} onClick={() => onAdd(name)}>Add</Button></li>)}
        </ul></div> : null}
      </> : c.agreement === null && c.agreement_say ? <div className="lk-sect"><h2>Agreement</h2><p>{c.agreement_say}</p></div> : null}
      <div className="lk-sect">
        <h2>Merge and cost</h2>
        <p>{m ? (st === "unknown" ? MERGE_WORD.unknown : `${MERGE_WORD[st]} ${m.target ?? "its target"}`) : MERGE_WORD.unknown}.{m?.line ? ` ${m.line}` : ""}</p>
        <PriceQuote c={c} />
        <p>Cost limit: {c.options?.budget ? `${amountText(Number(c.options.budget))} for this start.` : "none set on this start. A limit in the repository's loki.yaml still applies."}</p>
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

type GoalObserver = { observer_sha256: string; target: string; environment: "preview" | "staging"; max_age_s: number; min_samples: number };
type GoalIntake = GoalWorkspaceOffer & { intake_sha256: string; observer?: GoalObserver };
type ReceiverIntake = GoalReceiverOffer & { intake_sha256: string; observer?: GoalObserver };
type DependencyIntake = { read_only: true; intake_sha256: string };
type GoalOptions = { operator: string; providers: string[];
  destinations: { repo: string; project: string; checkout_ready?: boolean; workspace?: GoalIntake; receiver?: ReceiverIntake;
    observer?: GoalObserver | null; dependency?: DependencyIntake | null }[] };
const goalDigest = (value: unknown): value is string => typeof value === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(value);
function intakeObserver(o: GoalObserver | null | undefined): GoalObserver | null | undefined {
  if (o === undefined) return;
  return o && Object.keys(o).length === 5 && goalDigest(o.observer_sha256) &&
    typeof o.target === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(o.target) &&
    (o.environment === "preview" || o.environment === "staging") &&
    Number.isSafeInteger(o.max_age_s) && o.max_age_s > 0 && o.max_age_s <= 86400 &&
    Number.isSafeInteger(o.min_samples) && o.min_samples > 0 ? o : null;
}
const observerReview = (o: GoalObserver | null | undefined) =>
  o ? JSON.stringify([o.observer_sha256, o.target, o.environment, o.max_age_s, o.min_samples]) : o === null ? "unavailable" : "absent";
function GoalObserverFacts({ observer }: { observer: GoalObserver }) {
  return <>
    <p className="lk-help">The Hub requires signed observations from <strong>{observer.target}</strong> in {observer.environment}.
      {" "}Each measurement needs at least {observer.min_samples.toLocaleString()} sample{observer.min_samples === 1 ? "" : "s"} and stays current for {observer.max_age_s.toLocaleString()} seconds.</p>
    <details><summary className="lk-tap">Observer digest</summary><code className="lk-long">{observer.observer_sha256}</code></details>
  </>;
}
function intakeCurrent(w: GoalIntake | undefined, repo: string): w is GoalIntake {
  return !!w && writerWorkspace(w, repo) && goalDigest(w.intake_sha256) && intakeObserver(w.observer) !== null;
}
function receiverIntake(destination: GoalOptions["destinations"][number] | undefined): ReceiverIntake | undefined {
  if (!destination || destination.checkout_ready === false || destination.dependency !== undefined) return;
  const receiver = destination.receiver;
  return receiver && destination.workspace === undefined && destination.observer === undefined &&
    Object.keys(receiver).length === (receiver.observer === undefined ? 3 : 4) &&
    intakeObserver(receiver.observer) !== null && goalDigest(receiver.intake_sha256) &&
    receiverWorkspace(receiver, destination.repo) ? receiver : undefined;
}
const receiverReview = (r: ReceiverIntake) => JSON.stringify([r.receiver_sha256, r.intake_sha256, observerReview(r.observer),
  r.members.map(m => [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])]);
const destinationKey = (value: GoalOptions["destinations"][number]) => JSON.stringify([value.project,value.repo]);
function dependencyIntake(destination: GoalOptions["destinations"][number] | undefined) {
  const check = destination?.dependency, observer = intakeObserver(destination?.observer);
  if (!check || !observer || Object.keys(check).sort().join() !== "intake_sha256,read_only" || check.read_only !== true ||
      !goalDigest(check.intake_sha256) || destination?.checkout_ready !== true ||
      destination.receiver !== undefined || destination.workspace !== undefined) return;
  return { check, observer, review: JSON.stringify([destinationKey(destination), check.intake_sha256, observerReview(observer)]) };
}
const readStartCaps = async (): Promise<WorkCaps | null> => {
  const { caps } = await get<{ caps?: WorkCaps }>("/v1/work?state=running&limit=1", { fresh: true });
  return caps && typeof caps.act === "boolean" && typeof caps.queue === "boolean" &&
    (caps.start === undefined || typeof caps.start === "boolean") ? caps : null;
};
async function requestDigest(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

type PendingStart = { id: string; kind: "work" | "wide" | "contract" | "assignment"; contract?: string };
/** The preview shown for one draft, kept for this tab so a reload shows it again: its id and a digest of the draft, never the words. */
const PREVIEW_STORAGE = "loki.preview.";
const keptPreview = (key: string): { id: string; hub: string; draft: string } | null => {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) ?? "null") as { id?: unknown; hub?: unknown; draft?: unknown } | null;
    return v && typeof v.id === "string" && typeof v.hub === "string" && typeof v.draft === "string" ? { id: v.id, hub: v.hub, draft: v.draft } : null;
  } catch { return null; }
};
const keepPreview = (key: string, value: { id: string; hub: string; draft: string } | null): void => {
  try { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.setItem(key, "null"); }
  catch { /* storage blocked: the preview stays on screen only */ }
};
const START_STORAGE = "loki.start.v1.";
const START_CHANGED = "loki-start-changed";
const START_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const assignedGoalReceipt = (receipt: DurableStartReceipt | null, item?: string): boolean =>
  receipt?.state === "accepted" && receipt.mode === "queued" && typeof receipt.item_id === "string" &&
  receipt.item_id.startsWith("q-") && START_ID.test(receipt.item_id.slice(2)) &&
  (item === undefined || receipt.item_id === item) && !receipt.run_id && !receipt.wide_id && !receipt.source_id;

/** Use one inbox per actor and Hub. Storage contains only opaque request references. */
async function startScope(): Promise<string> {
  const token = authToken(), hub = base();
  const { status, body } = await probeWhoami();
  const who = body as Partial<WhoAmI> | null;
  const seat = (status === 404 && !token?.startsWith("lkt_")) || (status === 200 && who?.kind === "owner") ? ["owner"]
    : status === 200 && who?.kind === "user" && who.org && who.user ? [who.org, who.user] : null;
  if (!seat || token !== authToken() || hub !== base()) throw new Error("The Hub could not confirm your sign-in. Check it before starting work.");
  const scope = JSON.stringify([hub, seat]);
  if (!globalThis.crypto?.subtle) throw new Error("Open the Hub in a secure browser context before starting work.");
  const digest = await requestDigest(scope);
  if (token !== authToken() || hub !== base()) throw new Error("Your sign-in changed. Reopen the composer.");
  return START_STORAGE + digest;
}

function pendingStart(scope: string): PendingStart | null {
  try {
    const saved = JSON.parse(localStorage.getItem(scope) ?? "null") as PendingStart | null;
    if (saved && START_ID.test(saved.id) && (saved.kind === "work" || saved.kind === "wide" || saved.kind === "assignment" ||
        (saved.kind === "contract" && /^ctr_[0-9a-f]{24}$/.test(saved.contract ?? ""))))
      return { id: saved.id, kind: saved.kind, ...(saved.kind === "contract" ? { contract: saved.contract } : {}) };
    return null;
  } catch { return null; }
}

function setPendingStart(scope: string, value: PendingStart | null): void {
  if (value) {
    try { localStorage.setItem(scope, JSON.stringify(value)); }
    catch { throw new Error("This browser could not save the request reference. Enable site storage before starting work."); }
    if (pendingStart(scope)?.id !== value.id) throw new Error("This browser could not retain the request reference.");
  } else localStorage.removeItem(scope);
  dispatchEvent(new CustomEvent(START_CHANGED, { detail: scope }));
}

const coordinatedStart = (): boolean => !!globalThis.navigator?.locks;
function startTransaction(scope: string, update: (current: PendingStart | null) => PendingStart | null): Promise<PendingStart | null> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error("Enable durable browser storage before starting work.")); return; }
    const opening = indexedDB.open("loki-start-requests", 1);
    let failed = false;
    const unavailable = () => {
      failed = true;
      reject(new Error("The browser could not retain a start request. Check site storage and try again."));
    };
    opening.onblocked = unavailable;
    opening.onerror = unavailable;
    opening.onupgradeneeded = () => opening.result.createObjectStore("pending");
    opening.onsuccess = () => {
      const db = opening.result;
      if (failed) { db.close(); return; }
      let next: PendingStart | null = null;
      let changed = false;
      try {
        const tx = db.transaction("pending", "readwrite"), table = tx.objectStore("pending"), read = table.get(scope);
        tx.onabort = () => { db.close(); unavailable(); };
        tx.oncomplete = () => {
          db.close();
          if (changed) dispatchEvent(new CustomEvent(START_CHANGED, { detail: scope }));
          resolve(next);
        };
        read.onsuccess = () => {
          const current = read.result === undefined ? pendingStart(scope) : read.result as PendingStart | null;
          next = update(current);
          changed = next !== current;
          // A cleared key is distinct from a key that has not migrated from the older store.
          if (changed || (read.result === undefined && current)) table.put(next, scope);
        };
      } catch { db.close(); unavailable(); }
    };
  });
}

const pendingNow = (scope: string): Promise<PendingStart | null> => coordinatedStart()
  ? Promise.resolve(pendingStart(scope)) : startTransaction(scope, current => current);
const claimStart = async (scope: string, request: PendingStart): Promise<PendingStart | null> => {
  if (coordinatedStart()) {
    const prior = pendingStart(scope);
    if (prior) return prior;
    setPendingStart(scope, request);
    return null;
  }
  const saved = await startTransaction(scope, current => current ?? request);
  return saved?.id === request.id ? null : saved;
};
const clearStart = async (scope: string, id: string): Promise<PendingStart | null> => {
  if (coordinatedStart()) {
    const current = pendingStart(scope);
    if (current?.id !== id) return current;
    setPendingStart(scope, null);
    return null;
  }
  return startTransaction(scope, current => current?.id === id ? null : current);
};

async function lockStart<T>(scope: string, act: () => Promise<T>): Promise<T> {
  if (!globalThis.navigator?.locks) return act();
  return navigator.locks.request(scope, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("A start request from this sign-in is still being checked.");
    return act();
  });
}

export const startConfirmed = (r: StartAck, expected?: string): boolean => {
  if (r?.ok !== true || r.state === "refused") return false;
  // A local click and the Hub's process tracker have separate identities.
  if (r.client_request_id !== undefined) {
    return typeof r.client_request_id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.client_request_id) &&
      (expected === undefined || r.client_request_id === expected.toLowerCase()) &&
      typeof r.request_id === "string" && /^rq-[0-9]{14}-[a-f0-9]{8}$/.test(r.request_id) &&
      r.poll === `/v1/start-requests/${r.request_id}`;
  }
  return typeof r.request_id === "string" ? expected === undefined || r.request_id === expected
    : typeof r.item_id === "string" || typeof r.pid === "number" || r.here === true;
};
export const exactStartConfirmed = (r: StartAck, id: string): boolean =>
  (r.client_request_id === id || r.request_id === id) && startConfirmed(r, id);
const PREVIEW_GONE = ["contract_not_found", "contract_expired", "contract_changed"];
const definitiveStartError = (e: unknown): boolean => e instanceof HttpError && e.status >= 400 && e.status < 500 &&
  e.status !== 408 && e.code !== "start_request_reserved" && e.code !== "contract_starting";

export function StartBox({ defaultRepo, origins, onStarted, autoFocus = false, onMore, onFollow, ids = "sb", fill, frame, chips = false, hint, hidden = false, openedFor = null }: { defaultRepo: string | null; origins: string[]; onStarted: () => void; autoFocus?: boolean; onMore?: () => void; /** the person followed the line to the run (a dialog closes) */ onFollow?: () => void; /** starts the ids in the box: the dialog opens over a page that may hold the same box */ ids?: string; /** words handed over from Talk or an example, with the repository they are about ("" is a new app); nothing starts */ fill?: { text: string; repo?: string } | null; /** the dialog around the box; on a phone the start buttons go to its footer */ frame?: (body: ReactNode, foot?: ReactNode) => ReactNode; /** the short box of Home: a row of chips; the other choices stay in New work */ chips?: boolean; hint?: string; /** the dialog is closed: the box stays mounted and keeps its words and choices, and reads nothing */ hidden?: boolean; /** a new object each time the dialog is opened for one repository */ openedFor?: { repo: string } | null }) {
  const touch = useTouch(), phone = usePhone(), inFoot = !!frame && phone;
  const framed = (body: ReactNode) => (frame ? <>{frame(body)}</> : <>{body}</>);
  // the draft is the chosen repository on the first line, then the words, so words that come back keep where they were meant to go
  const [kept, setKept] = useDraft(`start.${ids}`);
  const text = kept.slice(kept.indexOf("\n") + 1), keptPick = kept.slice(0, kept.indexOf("\n"));
  const pickNow = useRef(defaultRepo ?? ""), ours = useRef(false); // ours: the person has typed, so what is shown is not a restored draft
  const setText = (t: string): void => { ours.current = true; setKept(t ? `${pickNow.current}\n${t}` : ""); };
  const words0 = useRef(text); words0.current = text;
  const hiddenNow = useRef(hidden); hiddenNow.current = hidden;
  const [where, setWhere] = useState(false);
  const sending = useRef(false); // two presses in one tick start one run
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [choices, setChoices] = useState<RepoChoice[] | null>(null);
  const [repoRead, setRepoRead] = useState<"loading" | "ready" | "failed">("loading");
  const repoReadTurn = useRef(0);
  const [pick, setPick] = useState(defaultRepo ?? ""); // "" explicitly starts a new app
  pickNow.current = pick;
  const [app, setApp] = useState<string | null>(null); // the new folder's name, once the person edited it; emptied it stays empty while they type another
  const [choice, setChoice] = useState<RunChoice>(NO_CHOICE);
  const [budget, setBudget] = useState("");
  const [split, setSplit] = useState(false);
  const [makeRepo, setMakeRepo] = useState(false); // a new app gets a private repository before it is built
  const [waits, setWaits] = useState<string | null>(null); // the Hub said which runner this start waits for
  const [tries, setTries] = useState("1"); // more than one: the same choice again when the first try does not pass every check, and checks choose
  const [assigned, setAssigned] = useState(false);
  const [goalOptions, setGoalOptions] = useState<GoalOptions | null>(null);
  const [goalFailed, setGoalFailed] = useState(false), [goalRetry, setGoalRetry] = useState(0);
  const [destination, setDestination] = useState(""), [agent, setAgent] = useState("");
  const [workspacePick, setWorkspacePick] = useState<string>();
  const [receiverPick, setReceiverPick] = useState<string>();
  const [dependencyPick, setDependencyPick] = useState<string>();
  const seenDependencies = useRef<{ scope: string; destinations: Set<string> } | undefined>(undefined);
  const [metric, setMetric] = useState(blankSuccess);
  const [goal, setGoal] = useState(false); // --program: a long goal, worked on in parts
  const [onRunners, setOnRunners] = useState(false); // --hub: each part of a long goal runs on a runner
  const [sign, setSign] = useState(""); // for a wide change: the text a repository that needs it contains; empty, Loki works it out
  const [exKind, setExKind] = useState<"commit" | "issue" | "file">("commit"), [exRef, setExRef] = useState(""); // an example of the change done by hand (optional)
  const [wide, setWide] = useState(false); // the third choice: one change, in every repository it applies to (POST /v1/wide)
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [more, setMore] = useState(false);
  const [preview, setPreview] = useState<{ contract: ContractView; token: string | null; hub: string; draft: string } | null>(null);
  const composer = useRef<HTMLFormElement>(null), returnToDraft = useRef<boolean | "end">(false);
  const clearContract = (): void => { keepPreview(PREVIEW_STORAGE + ids, null); setPreview(null); };
  const [err, setErr] = useState<string | null>(null);
  const [scope, setScope] = useState<string | null>(null), [pending, setPending] = useState<PendingStart | null>(null);
  const [recovery, setRecovery] = useState<string | null>(null);
  const [recoveredHref, setRecoveredHref] = useState<string | null>(null);
  const [scopeFailed, setScopeFailed] = useState(false), [readScope, setReadScope] = useState(0);
  const uncertain = pending !== null;
  const [caps, setCaps] = useState<WorkCaps | null>(null); // start and start_who: an older server sends neither
  const [capRead, setCapRead] = useState<"reading" | "ready" | "failed">("reading");
  const capTurn = useRef(0);
  const canAssign = !chips && capRead === "ready" && caps?.assigned_goals === true;
  useEffect(() => {
    setGoalOptions(null); setGoalFailed(false); setDestination(""); setAgent(""); setWorkspacePick(undefined); setReceiverPick(undefined); setDependencyPick(undefined);
    if (!assigned || !canAssign || !scope) return;
    let active = true;
    const token = authToken(), hub = base();
    const current = () => active && token === authToken() && hub === base();
    void get<GoalOptions>("/v1/goal-options", { fresh: true }).then(options => {
      if (!current()) return;
      if (!options?.operator || !Array.isArray(options.destinations) || !Array.isArray(options.providers))
        throw new Error("Incomplete project list");
      const key = JSON.stringify([scope, options.operator]);
      if (seenDependencies.current?.scope !== key) seenDependencies.current = { scope: key, destinations: new Set() };
      for (const entry of options.destinations) if (entry.dependency !== undefined) seenDependencies.current.destinations.add(destinationKey(entry));
      setGoalOptions(options);
      const matching = options.destinations.filter(d => d.repo === defaultRepo);
      const initial = matching.length === 1 ? matching[0] : options.destinations.length === 1 ? options.destinations[0] : null;
      if (initial) setDestination(destinationKey(initial));
    }).catch(() => { if (current()) setGoalFailed(true); });
    return () => { active = false; };
  }, [assigned,canAssign,scope,goalRetry,defaultRepo]);
  const destinations = goalOptions?.destinations.filter(d => destinationKey(d) === destination);
  const selected = destinations?.length === 1 ? destinations[0] : undefined;
  const dependency = dependencyIntake(selected);
  const hadDependency = selected && (selected.dependency !== undefined || (seenDependencies.current?.scope === JSON.stringify([scope, goalOptions?.operator]) &&
    seenDependencies.current.destinations.has(destination)));
  const receiver = !hadDependency ? receiverIntake(selected) : undefined;
  const receiverChoice = receiver && receiverReview(receiver) === receiverPick ? receiver : undefined;
  const dependencyChoice = dependency && dependency.review === dependencyPick ? dependency : undefined;
  const workspace = !hadDependency && selected?.checkout_ready === true && selected.receiver === undefined &&
    intakeCurrent(selected.workspace, selected.repo) ? selected.workspace : undefined;
  const writerChoice = workspacePick && workspace?.intake_sha256 === workspacePick ? workspace : undefined;
  const singleObserver = intakeObserver(selected?.observer);
  const checkoutHeld = selected && (selected.checkout_ready === false ||
    (selected.receiver === undefined && selected.checkout_ready !== true));
  const assignmentDraft = JSON.stringify([assigned, canAssign, scope, goalOptions?.operator, destination, agent, text.trim(), metric,
    selected?.checkout_ready, !!hadDependency, dependency?.review, dependencyChoice?.review, receiverChoice ? receiverReview(receiverChoice) : null,
    writerChoice ? [writerChoice.workspace_sha256, writerChoice.intake_sha256, observerReview(writerChoice.observer)] : observerReview(singleObserver), goalFailed]);
  const latestAssignment = useRef(assignmentDraft);
  useLayoutEffect(() => { latestAssignment.current = assignmentDraft; }, [assignmentDraft]);
  const loadChoices = async (): Promise<void> => {
    const turn = ++repoReadTurn.current;
    setRepoRead("loading");
    try {
      const rows = await getRepos();
      if (repoReadTurn.current !== turn) return;
      setChoices(startChoices(rows, origins));
      setRepoRead("ready");
    } catch {
      if (repoReadTurn.current === turn) setRepoRead("failed");
    }
  };
  useEffect(() => {
    let live = true;
    const token = authToken(), hub = base();
    const current = () => live && token === authToken() && hub === base();
    setScopeFailed(false);
    void startScope().then(async (key) => [key, await pendingNow(key)] as const).then(([key, stored]) => {
      if (current()) { setScope(key); setPending(stored); }
    }, (e: unknown) => { if (current()) { setScope(null); setScopeFailed(true); setErr(e instanceof Error ? e.message : null); } });
    return () => { live = false; };
  }, [readScope]);
  const reread = useRef<() => void>(() => {});
  useEffect(() => {
    if (!scope) return;
    const token = authToken(), hub = base();
    const current = () => token === authToken() && hub === base();
    const reload = (event: StorageEvent): void => {
      if (current() && coordinatedStart() && (event.key === scope || event.key === null)) setPending(pendingStart(scope));
    };
    const inThisTab = (event: Event): void => {
      if (current() && (event as CustomEvent<string>).detail === scope) refresh();
    };
    let live = true;
    const refresh = (): void => { void pendingNow(scope).then(value => { if (live && current()) setPending(value); }, () => {}); };
    reread.current = refresh;
    addEventListener("storage", reload);
    addEventListener(START_CHANGED, inThisTab);
    return () => { live = false; reread.current = () => {}; removeEventListener("storage", reload); removeEventListener(START_CHANGED, inThisTab); };
  }, [scope]);
  useLive(() => reread.current(), 1500, !hidden && !!scope && !coordinatedStart(), scope ?? "");
  const later = useAfterContent(true);
  const refreshCaps = async (quiet = false): Promise<void> => {
    const token = authToken(), hub = base(), turn = ++capTurn.current;
    if (!quiet) setCapRead("reading");
    try {
      const current = await readStartCaps();
      if (turn === capTurn.current && token === authToken() && hub === base()) { setCaps(current); setCapRead("ready"); }
    } catch {
      if (turn === capTurn.current && token === authToken() && hub === base()) { setCaps(null); setCapRead("failed"); }
    }
  };
  useEffect(() => { if (later) void refreshCaps(); return () => { capTurn.current++; }; }, [later]);
  useEffect(() => { setPick(defaultRepo ?? ""); }, [defaultRepo]);
  // "Hand in work" on a repository chooses it again, even when it is the one asked for last time
  useEffect(() => { if (openedFor) setPick(openedFor.repo); }, [openedFor]);
  useEffect(() => {
    if (ours.current || !kept) return;
    ours.current = true;
    if (defaultRepo === null && !openedFor) setPick(keptPick);
  }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (ours.current && text && keptPick !== pick) setText(text); }, [pick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void loadChoices(); return () => { repoReadTurn.current++; }; }, [defaultRepo, origins.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps -- a new repository in the list never undoes the choice a person made
  useEffect(() => {
    if (!fill) return;
    setText(fill.text);
    if (fill.repo === undefined) return;
    setPick(fill.repo);
    setErr(null);
  }, [fill]); // eslint-disable-line react-hooks/exhaustive-deps
  // after the effect that empties the choice, so what was chosen on Home stays chosen here
  useEffect(() => {
    const d = ids === "nw" && !hidden ? takeDraft() : null;
    if (!d) return;
    const have = words0.current.trim();
    if (d.text) setText(!have || d.text.includes(have) ? d.text : `${words0.current}\n\n${d.text}`);
    else if (words0.current) return; // nothing typed on Home: the words kept here and their choice stay
    setPick(d.pick);
  }, [ids, hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  // opened again: the repositories, the rights and the sign-in are read anew; the choices stay
  const wasHidden = useRef(false);
  useEffect(() => {
    if (hidden) { wasHidden.current = true; return; }
    if (!wasHidden.current) return;
    wasHidden.current = false;
    void loadChoices(); void refreshCaps(true); setReadScope((n) => n + 1); reread.current();
  }, [hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = choices ?? [];
  const chosen = choiceFor(list, pick);
  const read = readStartText(text, list, chosen);
  const asIssue = read.kind === "issue";
  const repoValue = asIssue ? read.choice?.value ?? null : read.kind === "idea" ? chosen?.value ?? null : null;
  const missing = !assigned && choices !== null && read.kind === "idea" && !!pick && !chosen;
  const newApp = !assigned && read.kind === "idea" && !pick;
  const appName = newApp ? (app?.trim() || appNameFrom(text)) : "";
  const goalIssue = (goal || wide) && asIssue; // a long goal, and a change in every repository, are written in words
  const localGoal = goal && !onRunners, linkedGoalReady = capRead === "ready" && caps?.local_goal_consent === true;
  const legacyGoal = localGoal && capRead === "ready" && caps?.act === true && caps.local_goal_consent === undefined;
  const mayMakeRepo = !localGoal || legacyGoal;
  const conflict = [
    ...(budget.trim() ? ["the cost limit"] : []),
    ...(Object.keys(choiceOptions(choice)).length ? ["the provider or model overrides"] : []),
    ...(split ? ["parallel pieces"] : []), ...(tries !== "1" ? ["multiple tries"] : []),
    ...(goal || onRunners ? ["the other goal mode"] : []),
    ...(wide ? ["the every-repository choice"] : []),
    ...(newApp && (makeRepo || app?.trim()) ? ["the new-app options"] : []),
  ];
  const assignmentConflict = conflict.length ? `Clear ${conflict.join(", ")} in the current start options before choosing an assigned goal.` : null;
  const requirement = !canAssign ? "Refresh your sign-in and start permissions before assigning this goal."
    : goalFailed ? "Refresh the project list before assigning this goal."
    : !goalOptions ? "Loading your assigned projects."
    : !goalOptions.destinations.length ? "No project in your current scope can receive a goal."
    : !selected ? "Select the project and repository."
    : checkoutHeld ? selected.checkout_ready === false
      ? "This Hub is not serving the matching checkout. Ask the Hub owner to open this repository, then refresh projects."
      : "This Hub did not confirm checkout readiness. Ask the Hub owner to check the checkout and Hub version, then refresh projects."
    : hadDependency && !dependency ? "The Hub could not confirm the independent read-only check. Ask the owner to review it, then refresh projects."
    : dependency && !dependencyChoice ? "Confirm that this request changes only the primary repository and requires the independent read-only check."
    : selected.receiver !== undefined && !receiver ? "The Hub could not confirm the read-only peer. Refresh projects before assigning this goal."
    : receiver && !receiverChoice ? "Review and confirm the writable repository and read-only peer before submitting."
    : workspacePick && !writerChoice ? "The declared workspace changed. Refresh the project list and review it again."
    : !writerChoice && singleObserver === null ? "The observer policy for this repository is unavailable. Review the authorized workspace or ask the Hub owner to check the configuration."
    : !agent || !goalOptions.providers.includes(agent) ? "Select a provider. The worker checks its availability and policy."
    : !text.trim() || text.trim().length > 8000 || text.trim().startsWith("-") || read.kind !== "idea" ? "Describe the outcome in words, up to 8,000 characters."
    : !goalMetric(metric) ? "Enter a metric ID, direction, matching baseline and target, and a whole observation window in seconds."
    : null;
  const goalHold = assigned ? requirement : localGoal && !linkedGoalReady && !legacyGoal
    ? caps?.local_goal_consent === false ? "Open the Hub on its own computer as the machine owner to prepare a local goal."
      : capRead === "reading" ? "Checking whether this Hub can bind a local goal to its owner’s request."
        : "Hub could not read local goal capabilities. Refresh start options before preparing one."
    : null;
  const words = read.kind !== "repository" && read.kind !== "pull" && text.trim() !== "";
  const can = capRead === "ready" && caps ? canDo("start", caps) : { ok: false,
    why: capRead === "reading" ? "Reading current start permissions." : "Refresh start options to confirm what this Hub allows." };
  const queueLine = startQueueLine(caps);
  const needsAdd = (asIssue || read.kind === "repository") && !read.known && !!read.repo && read.repo.includes("/");
  const badBudget = !wide && budget.trim() !== "" && capOf(budget) === null;
  const idle = !!scope && !busy && !checking && !adding && !missing && !uncertain && words && !goalIssue && !goalHold && !badBudget && (!asIssue || read.known) && (assigned || repoRead === "ready" || (repoRead === "failed" && newApp));
  const line = assigned ? "The machine owner will review this request and the proposed plan." : missing ? `Could not find ${pick}. Choose a repository or explicitly select a new app.` : startLine(read, { chosen: chosen?.label ?? null, app: appName });

  const several = !assigned && tries !== "1" && !goal && !split && !wide;
  const triesCost = several ? `Up to ${tries} tries, so up to ${tries} times the cost of one, plus a short review when two tie. ${dollarText(budget) ? "The cost you set holds for all tries together." : "No cost limit is set."}` : null;
  const options = () => ({ ...choiceOptions(choice), ...(dollarText(budget) ? { budget: dollarText(budget) } : {}), ...(goal ? { program: true, ...(onRunners ? { hub: true } : {}) } : split ? { split: true } : {}), ...(several ? { tries: Number(tries) } : {}) });
  const body = () => ({ target: read.target, ...(repoValue ? { repo: repoValue } : {}), ...(newApp ? { new_app: appName, ...(makeRepo && mayMakeRepo ? { make_repo: true } : {}) } : {}), ...options() });
  const canPreview = !assigned && !goal && !wide && !several && !(newApp && makeRepo) && caps?.act === true && can.ok;
  const draft = canPreview ? JSON.stringify(body()) : "";
  const currentDraft = useRef(draft);
  useLayoutEffect(() => { currentDraft.current = draft; }, [draft]);
  const contract = draft !== "" && preview?.draft === draft && preview.token === authToken() && preview.hub === base() ? preview.contract : null;
  useLayoutEffect(() => {
    if (!contract && returnToDraft.current) {
      const box = composer.current?.querySelector("textarea");
      box?.focus();
      if (returnToDraft.current === "end") box?.setSelectionRange(box.value.length, box.value.length); // after the line a term was added on
      returnToDraft.current = false;
    }
  }, [contract]);
  useEffect(() => {
    if (preview && preview.draft !== draft) clearContract(); // an edit drops the preview that rested on the old words or choices
  }, [preview, draft]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const kept = draft && !hidden && !preview ? keptPreview(PREVIEW_STORAGE + ids) : null;
    if (!kept || kept.hub !== base()) return;
    let live = true;
    const token = authToken(), hub = base();
    void requestDigest(draft).then(async (digest) => {
      if (digest !== kept.draft) return;
      const found = await readStartContract(kept.id) as ContractView;
      if (live && found.state === "ready" && currentDraft.current === draft && token === authToken() && hub === base()) setPreview({ contract: found, token, hub, draft });
    }).catch(() => { /* the Hub no longer holds it: the words stay, and nothing is shown */ });
    return () => { live = false; };
  }, [draft, hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  const noted = (r: StartAck, kind: Started["kind"]): void => { setWaits(r.waits ?? r.repo_say ?? null); noteStarted(startedFrom(r, { text, kind, where: newApp ? appName : read.choice?.label ?? chosen?.label ?? read.repo })); };
  const kindOf = (): Started["kind"] => (goal ? "goal" : asIssue ? "issue" : newApp ? "app" : "idea");
  const fail = (e: unknown): void => setErr(plainRefusal((e as Error).message));
  // the dialog stays mounted, so the choices made for one start are put back before the next
  const freshNext = (): void => {
    if (ids !== "nw") return;
    setMakeRepo(false); setTries("1"); setBudget(""); setSplit(false); setChoice(NO_CHOICE); setMore(false); setPick(defaultRepo ?? "");
  };
  const recover = async (): Promise<void> => {
    if (!scope || !pending || sending.current) return;
    const token = authToken(), hub = base();
    const inScope = () => mounted.current && token === authToken() && hub === base();
    sending.current = true;
    setBusy(true);
    setRecovery(null); setRecoveredHref(null);
    try {
      await lockStart(scope, async () => {
        if (await startScope() !== scope || !inScope()) throw new Error("Your sign-in changed. Reopen the composer.");
        const current = await pendingNow(scope);
        if (!inScope()) return;
        if (!current || current.id !== pending.id) { setPending(current); return; }
        const clear = async (): Promise<boolean> => {
          if (!inScope()) return false;
          const left = await clearStart(scope, current.id);
          if (!inScope()) return false;
          setPending(left);
          return true;
        };
        const receipt = await getStartReceipt(current.id).catch(() => null);
        if (!inScope()) return;
        if (receipt?.state === "refused") {
          if (await clear()) setRecovery("The Hub confirmed that the earlier request was refused.");
          return;
        }
        if (receipt?.state === "accepted") {
          if (current.kind === "assignment" && !assignedGoalReceipt(receipt)) {
            setRecovery("The receipt does not identify a queued assignment. Check the original request before resubmitting.");
            return;
          }
          if (!await clear()) return;
          setText(""); clearContract();
          setRecoveredHref(current.kind === "assignment" && receipt.item_id ? requestedGoalHref({ item: receipt.item_id, request: "req-" + current.id }) :
            receipt.wide_id ? href.wide(receipt.wide_id) :
            receipt.source_id && receipt.run_id ? href.run(receipt.source_id, receipt.run_id) : href.view("all"));
          setRecovery(receipt.mode === "queued" && receipt.item_id
            ? `The Hub accepted queue item ${receipt.item_id}. Its execution is separate.`
            : "The Hub confirmed acceptance of the earlier request.");
          onStarted(); return;
        }
        if (receipt?.state === "recorded") {
          setRecovery("The Hub recorded the request, but has not confirmed that execution started.");
          return;
        }
        if (current.kind === "contract" && current.contract) {
          const reply = await readStartContract(current.contract);
          if (!inScope()) return;
          if (reply.state === "started" && reply.start && exactStartConfirmed(reply.start, current.id)) {
            if (!await clear()) return;
            setText(""); clearContract(); setRecoveredHref(href.view("all"));
            setRecovery("The Hub confirmed acceptance of the earlier contract.");
            onStarted(); return;
          }
        }
        setRecovery("The Hub has not confirmed the outcome. Check the original work or ask the Hub owner to reconcile the request.");
      });
    } catch {
      if (inScope()) setRecovery("The Hub could not confirm this request. It may already have started.");
    } finally { sending.current = false; setBusy(false); }
  };
  const uncertainNote = pending ? <div data-start-recovery="">
    <Note tone="bad">A start request is unconfirmed for this sign-in. Check {pending.kind === "wide" ? <a className="lk-link" href={href.wide()}>Wide changes</a> : <a className="lk-link" href={href.view("all")}>Work</a>} before sending anything again.</Note>
    <div className="lk-acts">
      <Button small kind="plain" disabled={busy} onClick={() => void recover()}>Check request status</Button>
      <p className="lk-help">This composer stays held until the Hub confirms the original request.</p>
    </div>
  </div> : null;
  const recoveryNotice = recovery ? <Note>{recovery}{recoveredHref ? <> <a className="lk-link" href={recoveredHref}>Open recorded work</a></> : null}</Note> : null;
  const checkedScope = scopeFailed ? <div data-start-recovery=""><Note tone="bad">The Hub could not confirm your sign-in.</Note><Button small kind="plain" onClick={() => setReadScope((n) => n + 1)}>Check sign-in again</Button></div> : null;
  const repoRecovery = repoRead === "failed" ? <div data-start-recovery="">
    <Note tone="bad">The repositories could not be read. Your draft is still here.</Note>
    <Button small kind="plain" onClick={() => void loadChoices()}>Retry repository list</Button>
  </div> : repoRead === "loading" ? <p className="lk-help" role="status">Reading repositories</p> : null;

  /** Persist before the first write. A lost reply never authorizes a repeat. */
  const sendStart = async (kind: PendingStart["kind"], act: (id: string) => Promise<void>, contractId?: string,
      prepare?: () => Promise<void>, stillReviewed?: () => boolean): Promise<void> => {
    if (!scope || sending.current || uncertain) return;
    const token = authToken(), hub = base();
    const inScope = () => mounted.current && token === authToken() && hub === base();
    sending.current = true;
    setBusy(true); setErr(null); setRecovery(null); setRecoveredHref(null);
    try {
      await lockStart(scope, async () => {
        if (await startScope() !== scope || !inScope()) throw new Error("Your sign-in changed. Reopen the composer.");
        const currentCaps = await readStartCaps();
        if (!currentCaps || !canDo("start", currentCaps).ok || (kind === "assignment" && currentCaps.assigned_goals !== true) ||
            (localGoal && (linkedGoalReady ? currentCaps.local_goal_consent !== true :
              !legacyGoal || currentCaps.local_goal_consent !== undefined || currentCaps.act !== true)))
          throw new Error("Start permissions changed. Refresh start options and review the request again.");
        if (!inScope()) return;
        if (prepare) await prepare();
        if (!inScope()) return;
        const request: PendingStart = { id: newRequestId(), kind, ...(contractId ? { contract: contractId } : {}) };
        const prior = await claimStart(scope, request);
        if (!inScope()) {
          if (!prior) await clearStart(scope, request.id); // this reservation never reached the Hub
          return;
        }
        if (prior) { setPending(prior); return; }
        if (stillReviewed && !stillReviewed()) {
          const left = await clearStart(scope, request.id);
          if (inScope()) setPending(left);
          throw new Error("The reviewed request changed. Review it before sending.");
        }
        setPending(request);
        try {
          await act(request.id);
        } catch (e) {
          if (!inScope()) return;
          if (!definitiveStartError(e)) { setPending(request); return; }
          const left = await clearStart(scope, request.id);
          if (inScope()) { setPending(left); fail(e); }
          return;
        }
        if (!inScope()) return;
        const left = await clearStart(scope, request.id);
        if (inScope()) setPending(left);
      });
    } catch (e) { if (inScope()) fail(e); } finally { sending.current = false; setBusy(false); }
  };
  const submit = async (): Promise<void> => {
    if (!idle || !can.ok || contract || (assigned && assignmentConflict)) return;
    const token = authToken(), hub = base();
    // Hash the same trimmed brief the Hub will retain, before reserving an
    // idempotency key. The request reference holds no prompt text; the unsent words are only the tab's draft (useDraft).
    let hash: string | undefined;
    const had = !!composer.current?.contains(document.activeElement);
    await sendStart(assigned ? "assignment" : wide ? "wide" : "work", async (id) => {
      if (assigned) {
        const agreement = hash && goalOptions && goalAgreement(metric,goalOptions.operator,"req-" + id,hash);
        if (!selected || !agreement || !agent) throw new Error("The assignment changed. Reopen the request.");
        const r = await sendJson<StartAck>("POST", "/v1/start", {
          target: text.trim(), repo: selected.repo, provider: agent, request_id: id, program: true,
          local_goal: { project: selected.project, agreement, ...(receiverChoice ?
            { receiver_sha256: receiverChoice.receiver_sha256, intake_sha256: receiverChoice.intake_sha256 } : writerChoice ?
            { workspace_sha256: writerChoice.workspace_sha256, intake_sha256: writerChoice.intake_sha256 } : dependencyChoice ?
            { dependency_sha256: dependencyChoice.check.intake_sha256, observer_sha256: dependencyChoice.observer.observer_sha256 } :
            singleObserver ? { observer_sha256: singleObserver.observer_sha256 } : {}) },
        }, AbortSignal.timeout(60_000));
        if (!mounted.current || token !== authToken() || hub !== base()) return;
        if (!startConfirmed(r,id) || r.state !== "queued" || !r.item_id || !/^q-[0-9a-f-]{36}$/.test(r.item_id))
          throw new Error("The Hub did not confirm this assignment.");
        const saved = await getStartReceipt(id).catch(() => null);
        if (!mounted.current || token !== authToken() || hub !== base()) return;
        if (!assignedGoalReceipt(saved,r.item_id))
          throw new Error("The queue did not confirm the original request.");
        noteStarted({ ...startedFrom(r, { text, kind: "goal", where: selected.repo }),
          requestedGoal: { item: r.item_id, request: "req-" + id } });
        setWaits("The request is queued. The assigned worker and machine owner must accept it before planning starts.");
        setText(""); setAssigned(false); setMetric(blankSuccess); freshNext(); onStarted(); return;
      }
      if (wide) {
        const w = await createWide({ request_id: id, text: text.trim(), ...(sign.trim() ? { signs: [{ id: "s1", kind: "text" as const, query: sign.trim(), why: "given by the person who asked" }] } : {}), ...(exRef.trim() ? { example: { kind: exKind, ref: exRef.trim() } } : {}) }, AbortSignal.timeout(60_000));
        if (!w || typeof w.id !== "string" || !w.id) throw new Error("The Hub did not confirm this wide request.");
        if (token !== authToken() || hub !== base()) return;
        setText("");
        if (!mounted.current) return;
        setWide(false); setSign(""); setExRef(""); freshNext(); onStarted();
        if (!hiddenNow.current) { onFollow?.(); location.hash = href.wide(w.id); }
        return;
      }
      const r = await sendJson<StartAck>("POST", "/v1/start", { ...body(), request_id: id }, AbortSignal.timeout(60_000));
      if (!startConfirmed(r, id)) throw new Error("The Hub did not confirm this start.");
      if (token !== authToken() || hub !== base()) return;
      setText("");
      if (!mounted.current) return;
      noted(r, kindOf()); setApp(null); setGoal(false); freshNext(); onStarted();
      if (goal) for (const ms of [3000, 8000, 20000]) setTimeout(() => { if (token === authToken() && hub === base()) readGoals(true); }, ms);
      if (newApp) void loadChoices();
    }, undefined, assigned ? async () => {
      try { hash = await requestDigest(text.trim()); }
      catch { throw new Error("The goal could not be linked to this request. Check your browser connection."); }
      const fresh = await get<GoalOptions>("/v1/goal-options", { fresh: true });
      const matches = Array.isArray(fresh?.destinations) ? fresh.destinations.filter(d => selected && destinationKey(d) === destinationKey(selected)) : [];
      const next = matches.length === 1 ? matches[0] : undefined;
      const nextWorkspace = next?.workspace;
      const nextReceiver = receiverIntake(next);
      const nextDependency = dependencyIntake(next);
      if (next?.dependency !== undefined && mounted.current && token === authToken() && hub === base() &&
          seenDependencies.current?.scope === JSON.stringify([scope, fresh.operator]))
        seenDependencies.current.destinations.add(destinationKey(next));
      const unchanged = dependencyChoice ? nextDependency?.review === dependencyChoice.review :
        next?.dependency !== undefined || hadDependency ? false :
        receiverChoice ? !!nextReceiver && receiverReview(nextReceiver) === receiverReview(receiverChoice) :
        next?.receiver !== undefined || next?.checkout_ready !== true ? false : writerChoice ? !!next && intakeCurrent(nextWorkspace, next.repo) &&
        nextWorkspace.workspace_sha256 === writerChoice.workspace_sha256 && nextWorkspace.intake_sha256 === writerChoice.intake_sha256 &&
        observerReview(nextWorkspace.observer) === observerReview(writerChoice.observer) :
        observerReview(intakeObserver(next?.observer)) === observerReview(singleObserver);
      if (!next || fresh?.operator !== goalOptions?.operator || !Array.isArray(fresh?.providers) || !fresh.providers.includes(agent) ||
          !unchanged || latestAssignment.current !== assignmentDraft) {
        if (mounted.current && token === authToken() && hub === base()) setGoalFailed(true);
        throw new Error((dependencyChoice || next?.dependency !== undefined) && !unchanged
          ? "The independent read-only check changed before submission. Refresh projects and review the request again."
          : next?.checkout_ready === false && !receiverChoice
          ? "The Hub checkout changed before submission. Ask the Hub owner to open the matching checkout, then refresh projects."
          : "The operator, project, workspace or observer changed. Refresh projects and review the request again.");
      }
      if (receiverChoice) await matchReceiverWorkspace(receiverChoice, selected?.repo);
      else if (writerChoice) await matchWriterWorkspace(writerChoice, selected?.repo);
    } : undefined, assigned ? () => latestAssignment.current === assignmentDraft : undefined);
    // the pressed button is off while it sends and after the words are cleared, which drops the keyboard: the words get it back
    if (had) requestAnimationFrame(() => {
      const at = document.activeElement as HTMLButtonElement | null;
      if (!at || at === document.body || at.disabled) composer.current?.querySelector("textarea")?.focus();
    });
  };
  const showPromise = async (): Promise<void> => {
    if (!draft || !idle || checking) return;
    const token = authToken(), hub = base();
    const inScope = () => mounted.current && token === authToken() && hub === base();
    setChecking(true); setErr(null); clearContract();
    try {
      const { target, repo, new_app, ...o } = body() as { target: string; repo?: string; new_app?: string };
      const promise = await previewContract(target, repo, o, new_app);
      if (inScope() && currentDraft.current === draft) {
        setPreview({ contract: promise, token, hub, draft });
        void requestDigest(draft).then((digest) => { if (currentDraft.current === draft) keepPreview(PREVIEW_STORAGE + ids, { id: promise.id, hub, draft: digest }); }, () => {});
      } else if (inScope()) setErr("The draft changed while the preview was loading. Preview the current draft again to review it.");
    } catch (e) { if (inScope() && currentDraft.current === draft) fail(e); }
    finally { if (mounted.current) setChecking(false); }
  };
  const startFromPromise = async (): Promise<void> => {
    if (!contract || !can.ok) return;
    const token = authToken(), hub = base();
    await sendStart("contract", async (id) => {
      const r = await startContract(contract.id, AbortSignal.timeout(60_000), id).catch((e: unknown) => {
        // the Hub was restarted, the preview is old or the run it planned changed: this card can start nothing, so the words come back
        if (e instanceof HttpError && PREVIEW_GONE.includes(e.code ?? "") && token === authToken() && hub === base() && mounted.current) {
          returnToDraft.current = true; clearContract();
        }
        throw e;
      }) as StartAck;
      if (!startConfirmed(r, id)) throw new Error("The Hub did not confirm this contract start.");
      if (token !== authToken() || hub !== base()) return;
      setText("");
      if (!mounted.current) return;
      noted(r, kindOf()); clearContract(); setApp(null); freshNext(); onStarted();
    }, contract.id, undefined, () => currentDraft.current === draft);
  };
  const addIt = async (): Promise<void> => {
    if (!read.repo || repoRead !== "ready" || adding || busy || uncertain) return;
    setAdding(true); setErr(null);
    try { await sendJson("POST", "/v1/repos/add", { repo: read.repo }); await loadChoices(); } catch (e) { fail(e); } finally { setAdding(false); }
  };

  const retryCaps = capRead === "failed" || (capRead === "ready" && (!caps || caps.start === false))
    ? <Button small kind="plain" disabled={busy} onClick={() => void refreshCaps()}>Refresh start options</Button> : null;
  if (caps && caps.start === false) return framed(<>
    <Empty title="You cannot start here">{caps.start_who ?? "You cannot start from this page."}</Empty>
    {uncertainNote}{recoveryNotice}{checkedScope}{retryCaps}
  </>);
  if (contract) return framed(
    <div className="lk-startbox" data-testid="startbox">
      <ContractCard c={contract} busy={busy} onStart={() => void startFromPromise()} onChange={() => {
        returnToDraft.current = true; clearContract(); setErr(null);
      }} onAdd={uncertain ? undefined : (term) => {
        if (newApp) setApp(appName); // the new line must not change the folder name read from the words
        const empty = new RegExp(`^[ \\t]*${term.replace(/s$/, "s?")}:[ \\t]*(?:\\r?\\n(?=[ \\t]*(?:owner|baseline|deadline|customers|constraints?|exceptions?|reversal|rollback):)|(?=\\s*(?![\\s\\S])))`, "gim"); // an empty line of this term, not a heading over text of its own
        setText(`${text.replace(empty, "").replace(/\s+$/, "")}\n${term}: `); // one empty line for a term, at the end, where the cursor goes
        returnToDraft.current = "end"; clearContract(); setErr(null);
      }} startOff={uncertain ? "Check Work for the earlier start." : !scope ? "Checking your sign-in." : can.ok ? null : can.why} queueLine={queueLine} />
      {uncertainNote}
      {recoveryNotice}
      {checkedScope}
      {retryCaps}
      {err ? <Note tone="bad">{err}</Note> : null}
    </div>
  );
  const acts = (
        <div className="lk-acts">
          {assigned || goal || wide || several || (newApp && makeRepo) || caps?.act !== true ? null : <Button disabled={!idle || !can.ok} busy={checking} onClick={() => void showPromise()}>{checking ? "Reading what it promises" : "See what it promises and costs first"}</Button>}
          <Button kind="main" type={inFoot ? "button" : "submit"} onClick={inFoot ? () => void submit() : undefined} busy={busy} disabled={!idle || !can.ok} reason={goalHold ?? (can.ok ? undefined : can.why ?? undefined)}>{busy ? "Starting" : assigned ? "Request owner review" : wide ? "Find the repositories" : localGoal && linkedGoalReady ? "Prepare the goal plan" : goal && onRunners ? "Start goal with runners" : goal ? "Start the goal" : "Start"}</Button>
        </div>
  );
  const whereField = <Field label="Where">{(p) => <Select id={p.id} label="Where" value={chosen?.value ?? pick} disabled={busy || uncertain || repoRead !== "ready" || (asIssue && read.own)} onChange={setPick} options={[...(missing ? [{ value: pick, label: `${pick} (unavailable)` }] : []), { value: "", label: "A new app" }, ...list.map((c) => ({ value: c.value, label: c.label === c.value ? c.label : `${c.label} (${c.value})` }))]} />}</Field>;
  const notes = (
    <>
      {uncertainNote}
      {recoveryNotice}
      {checkedScope}
      {assigned ? null : repoRecovery}
      {waits ? <p className="lk-note" role="status">{waits}</p> : null}
      {!can.ok ? <p className="lk-note" role="status">{can.why}</p> : queueLine && !localGoal && !assigned ? <p className="lk-note">{queueLine}</p> : null}
      {retryCaps}
      {err ? <Note tone="bad">{err}</Note> : null}
      <StartedLine onFollow={onFollow} />
    </>
  );
  const form = (
    <form ref={composer} className="lk-startbox" data-testid="startbox" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className={chips ? "lk-askbox" : "lk-startbox"}>
      <TextArea label="What should Loki build or fix" kind="text" enterKeyHint="enter" value={text} autoFocus={autoFocus} readOnly={busy || uncertain} onChange={(e) => { setText(e.target.value); setErr(null); }}
        onKeyDown={(e) => { if (!assigned && e.key === "Enter" && !touch && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }}
        placeholder={hint ?? (chips ? "Write an idea, or paste an issue link" : "Write an idea, paste an issue link, or say owner/name#123")} help={text.trim() ? line : undefined} error={missing && repoRead === "ready" ? "Choose an available repository or explicitly select a new app." : undefined} />
      {text.trim() && !assigned && !wide && (needsAdd || (asIssue && !read.known && read.repo)) ? (
        <div className="lk-sect">
          {needsAdd ? <Button busy={adding} disabled={repoRead !== "ready" || busy || uncertain} onClick={() => void addIt()}>{adding ? "Adding" : `Add ${read.repo} to this machine`}</Button> : <p className="lk-note">{read.repo} is not on this machine. Write owner/name#{read.target.split("#")[1]} to add it.</p>}
        </div>
      ) : null}
      {chips ? (
        <>
          <div className="lk-chips">
            <Chip label={(asIssue && read.own ? read.choice?.label : chosen?.label) ?? (pick || "A new app")} expanded={!!where} onClick={() => setWhere(!where)} />
            {onMore ? <Button kind="plain" disabled={busy || uncertain} onClick={() => { keepDraft({ text, pick }); setText(""); onMore(); }}>More options</Button> : null}
            <Button kind="main" type="submit" busy={busy} disabled={!idle || !can.ok} reason={can.ok ? undefined : can.why ?? undefined}>{busy ? "Starting" : "Start"}</Button>
          </div>
          {where ? whereField : null}
        </>
      ) : null}
      </div>
      {chips ? notes : (
        <>
      {canAssign || assigned ? <div className="lk-sect">
        <Checkbox label="Assign a measurable goal to a local worker" checked={assigned} disabled={busy || uncertain}
          onChange={v => { if (!v || !assignmentConflict) { setAssigned(v); setErr(null); } }} />
        {!assigned && assignmentConflict ? <p className="lk-help" role="status">{assignmentConflict}</p> : null}
        {assigned ? <p className="lk-help">Send a request for the selected repository. The machine owner reviews the plan before the worker starts changing code.</p> : null}
      </div> : null}
      {assigned ? <fieldset className="lk-sect lk-read" disabled={busy || uncertain}>
        <legend>Success agreement</legend>
        {goalOptions && canAssign ? <>
          <Field label="Project and repository">{f => <Select id={f.id} label="Project and repository" value={destination || null}
            onChange={value => { setDestination(value); setWorkspacePick(undefined); setReceiverPick(undefined); setDependencyPick(undefined); }} options={goalOptions.destinations.map(d => ({
              value: destinationKey(d), label: d.project + " / " + d.repo + (d.checkout_ready === false ? " (checkout unavailable)" :
                d.receiver !== undefined || d.checkout_ready === true ? "" : " (checkout unconfirmed)"),
            }))} />}</Field>
          {dependency ? <section className="lk-sect" aria-label="Independent read-only check">
            <h3>Independent read-only check</h3>
            <p>Only the primary repository can change. A separate service supplies its own read-only report. This request does not confirm that report or the overall result.</p>
            <Checkbox label="Confirm primary-only work and the independent read-only check" checked={!!dependencyChoice}
              onChange={value => setDependencyPick(value ? dependency.review : undefined)} />
          </section> : null}
          {dependency && !goalFailed ? <GoalObserverFacts observer={dependency.observer} /> : null}
          {receiver ? <>
            <p className="lk-help">Only the writable repository can change. The peer stays at its reviewed commit. The owner reviews each local rehearsal separately.</p>
            <ReceiverRepositories members={receiver.members} />
            <details className="lk-help">
              <summary>Read-only peer fingerprint</summary>
              <p>Use this value for <code>receiver_sha256</code> when configuring the outcome observer. It changes when the reviewed peer changes.</p>
              <code style={{ overflowWrap: "anywhere" }}>{receiver.receiver_sha256}</code>
            </details>
            {receiver.observer ? <GoalObserverFacts observer={receiver.observer} /> :
              <p className="lk-help">No observer is configured. The business result will remain unmeasured.</p>}
            <Checkbox label="Confirm the writable repository and read-only peer" checked={!!receiverChoice}
              onChange={value => setReceiverPick(value ? receiverReview(receiver) : undefined)} />
          </> : null}
          {workspace ? <div className="lk-sect">
            <Checkbox label="Request changes across the declared workspace" checked={!!writerChoice}
              onChange={value => setWorkspacePick(value ? workspace.intake_sha256 : undefined)} />
            {writerChoice ? <>
              <p className="lk-help">The worker may change these repositories only after the machine owner approves the pinned plan. This request does not merge or deploy changes.</p>
              <WriterRepositories members={writerChoice.members} />
              {writerChoice.observer ? <GoalObserverFacts observer={writerChoice.observer} />
                : <p className="lk-help">No observer is configured. Local delivery can be rehearsed. The business result will remain unmeasured.</p>}
            </> : null}
          </div> : selected?.workspace !== undefined ? <p className="lk-help">The Hub could not confirm the declared workspace.</p> : null}
          {selected && !checkoutHeld && !hadDependency && selected.receiver === undefined && !writerChoice && !workspacePick && !goalFailed ? singleObserver ?
            <GoalObserverFacts observer={singleObserver} /> : singleObserver === undefined ?
              <p className="lk-help">Only local rehearsal is available for this repository. The business outcome will remain unmeasured.</p> : null : null}
          <Field label="Provider" help="The worker checks availability and policy before building.">{f => <Select id={f.id} label="Provider" value={agent || null}
            onChange={setAgent} options={goalOptions.providers.map(p => ({ value: p, label: p }))} />}</Field>
          <p className="lk-help">Requested by {goalOptions.operator}. Use a metric such as refund_errors. The target describes success. Measurement still requires an independent observation.</p>
          <GoalMetricFields draft={metric} put={(key,value) => setMetric(d => ({ ...d,[key]: value }))} />
        </> : null}
        {requirement ? <p role="status" className="lk-note">{requirement}</p> : null}
        {goalFailed || checkoutHeld || (hadDependency && !dependency) || goalOptions?.destinations.length === 0 ||
          (selected && (selected.receiver !== undefined ? !receiver : !writerChoice && singleObserver === null)) ?
          <Button small onClick={() => setGoalRetry(v => v+1)}>Refresh projects</Button> : null}
      </fieldset> : <>
      <div className="lk-sect">
        {wide ? null : whereField}
        {newApp && words && !wide ? <TextField label="Folder name" kind="code" value={app ?? appNameFrom(text)} onChange={(e) => setApp(e.target.value.toLowerCase())} aria-label="Folder name of the new app" /> : null}
        {newApp && words && !wide && mayMakeRepo ? <Checkbox label="Make a private repository for it" checked={makeRepo} onChange={setMakeRepo} /> : null}
        {newApp && words && !wide && mayMakeRepo ? <p className="lk-help">This creates a private repository and pushes the first commit under the code-host sign-in on this computer.</p> : null}
        <Checkbox label="Work on it in parts (a long goal)" checked={goal} disabled={busy || uncertain}
          onChange={(v) => { setGoal(v); setOnRunners(false); if (v) { setWide(false); if (linkedGoalReady) setMakeRepo(false); } }} />
        {goal ? <div className="lk-sect" role="group" aria-label="How the goal runs">
          <Checkbox label="Run the parts on runners" checked={onRunners} disabled={busy || uncertain}
            onChange={(v) => { setOnRunners(v); if (!v) setMakeRepo(false); }} />
          {onRunners ? <p className="lk-help">Goal parts use this Hub’s queue. The plan follows the Hub’s existing timing, and a part waits if no runner holds its repository. Review the plan and any pull request in Goals.</p>
            : linkedGoalReady ? <p className="lk-help">Loki prepares a plan on this computer. Open the goal in Goals, agree to a success metric and press Go as the machine owner. The approval has no timeout. Work stays local and Loki opens no pull request automatically.</p>
              : legacyGoal ? <p className="lk-help" role="status">This Hub does not report linked owner approval. The goal uses its existing plan timing and pull request settings.</p>
                : <div className="lk-help"><p role="status">{goalHold}</p></div>}
        </div> : null}
        <Checkbox label="In every repository it applies to" checked={wide} onChange={(v) => { setWide(v); if (v) { setGoal(false); setOnRunners(false); } }} />
        <p className="lk-help" id={`${ids}-wide`}>Loki reads the repositories connected to this machine, shows which ones need this change and the lines that say so, and waits for you before anything is built.</p>
        {wide && (budget.trim() || split || Object.keys(choiceOptions(choice)).length) ? <p className="lk-note" role="status">The cost limit, model and split choices under More options are not used for this. Plan settings on the Wide page has its own stop amount.</p> : null}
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
            <TextField label="Stop at this cost (USD)" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} error={badBudget ? "Enter a positive USD amount or clear the field for no cap." : undefined} placeholder="No cap" />
            <label>Model for the build<ModelField role="dev" name="Model for the build" value={choice} onChange={setChoice} /></label>
            <RunChoices value={choice} onChange={setChoice} roles={ROLES.filter((r) => r.key !== "dev")} />
            <Checkbox label="Split one run into parallel pieces" checked={split && !goal} disabled={goal} onChange={setSplit} />
            {goal || split || wide ? null : <Field label="Tries" help="More than one: if the first try does not pass every check, Loki makes the others with the same choices and keeps the one the checks favour.">{(p) => <Select id={p.id} label="Tries" value={tries} onChange={setTries} options={["1", "2", "3", "4", "5", "6"].map((n) => ({ value: n, label: n }))} />}</Field>}
          </div>
        ) : null}
      </div>
      </>}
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
  if (!open && fill) setFill(null);
  // closing keeps the box mounted, so the words and choices stay; the repository last asked for stays with them
  const repo = useRef(defaultRepo), asked = useRef<{ repo: string } | null>(null), wasOpen = useRef(false);
  if (open && !wasOpen.current && defaultRepo !== null) asked.current = { repo: defaultRepo };
  wasOpen.current = open;
  if (open && defaultRepo !== null) repo.current = defaultRepo;
  const tabs = <Segmented label="How to ask" value={tab} options={[{ value: "start", label: "Start" }, { value: "talk", label: "Talk" }]} onChange={setTab} />;
  // one dialog for both tabs, so the start box keeps what was typed
  return <StartBox defaultRepo={repo.current} origins={origins} onStarted={onStarted} onFollow={onClose} autoFocus ids="nw" hidden={!open} openedFor={asked.current} fill={fill} frame={(body, foot) => open ? <Dialog title="New work" onClose={onClose} foot={tab === "talk" ? talk.foot : foot}>{tabs}{tab === "talk" ? talk.body : <>{body}</>}</Dialog> : null} />;
}
