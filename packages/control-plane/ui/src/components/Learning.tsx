// New file: no existing part owns a repository's notes and allowances (Knowledge.tsx is the facts read from sources; nothing draws GET /v1/learning).
// Drawn on the Knowledge tab of one repository, and Delivery on its Delivery tab. The sentences, counts and buttons are the server's: a button shows only when `can` offers it and can_act is true.
// Text that came from outside (note words, reasons, names) is drawn as text nodes, a link only when it is https.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { allowAlone, deliveryOff, deliveryOn, setRehearsal, getDelivery, getGoalRehearsal, getLearning, getOfflineLearning, HttpError, startRepair, takeBackAlone, takeBackLesson, tryLesson, acceptLesson, refuseLesson, approveReviewNote, takeBackReviewNote, type NoteSaid, bringBackReviewNote, dropReviewNote, confirmReviewCase, type DeliveryChangeView, type DeliveryOnAsk, type DeliveryView, type AloneKind, type AloneLine, type CandidateView, type Learning as Answer, type LearningDone, type Tally, type GoalRehearsalPlan, type GoalRehearsalStage } from "../api";
import { actOnProductionLearning, getProductionLearning, type LearningExample, type ProductionLearningRead, type ProductionRepair, authToken, base, isGoalItem, retainGoalRegressionExample, type OfflineLearningObservation, type RequestedGoal } from "../api";
import { KEPT_MIN } from "../../../../../loki-ts/src/measures/kept";
import type { CheckValue, ChecksAnswer, ChecksPart } from "../lib/learning";
import { keepChange, replayChange, type CandidateCan } from "../lib/learning";
import { useAct, type Said as SaidLine } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { href, useRoute, withQuery } from "../lib/router";
import { cardRepo, deliveryHold, deliveryLine } from "../lib/ship";
import { shortSha } from "../lib/detail";
import { Button, Checkbox, ConfirmDialog, CopyButton, Switch, TextField } from "./Controls";
import { Icon } from "./Icon";
import { Said } from "./Shell";
import { DataTable, type Column } from "./Table";
import { Empty, ErrorNote, FactList, Loading, Money, NotAllowed, Note, Time } from "./Status";
import { Mark, type MarkState } from "./Mark";
import { matchReceiverWorkspace, ReceiverRepositories, receiverWorkspace } from "./PlanStep";

const learningDigest = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
const learningRecord = (v: unknown): v is string => typeof v === "string" && /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(v);
const evidenceObject = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const evidenceTime = (v: unknown): number => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? Date.parse(v) : NaN;
const serviceName = (v: unknown): v is string => typeof v === "string" && /^[\w.-]+\/[\w.-]+$/.test(v);
const gitObject = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);

export function receiverLearningPin(receiver: GoalRehearsalPlan["receiver"], repo: string) {
  if (!receiverWorkspace(receiver, repo) || !learningDigest(receiver.receiver_sha256)) return;
  return [receiver.receiver_sha256, receiver.members.map(m => [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])];
}

export function protectedLearningPin(plan: GoalRehearsalPlan, repo: string) {
  const members = plan.protected_members, pin = plan.receipt ?? plan.approval ?? plan.review_only, group = pin?.protected_sha256;
  const single = plan.scope_kind === "single_repository" || plan.scope_kind === "paired_receiver", paired = plan.scope_kind === "paired_receiver";
  if (!pin) return;
  const receiver = paired && receiverLearningPin(plan.receiver, repo);
  if (paired ? !receiver || plan.receiver_sha256 !== receiver[0] || pin?.receiver_sha256 !== plan.receiver_sha256 :
      plan.receiver !== undefined || plan.receiver_sha256 !== undefined || pin?.receiver_sha256 !== undefined) return;
  if (single ? !learningDigest(plan.single_sha256) || pin?.scope_kind !== plan.scope_kind ||
    pin.single_sha256 !== plan.single_sha256 || pin.workspace_sha256 !== undefined || pin.heads_sha256 !== undefined :
    plan.scope_kind !== undefined || plan.single_sha256 !== undefined || pin?.scope_kind !== undefined || pin?.single_sha256 !== undefined) return;
  if (!learningDigest(group) || !Array.isArray(members) || !Array.isArray(plan.steps) || (single ? members.length !== 1 : members.length < 2) ||
      members.length !== plan.steps.length || new Set(members.map(m => m?.alias)).size !== members.length ||
      new Set(members.map(m => m?.repo)).size !== members.length ||
      new Set(plan.steps.map(s => s?.service)).size !== plan.steps.length ||
      members.length > 8 || members[0]?.alias !== "." || members[0]?.repo !== repo || members.some((m, i) => !m ||
        (i > 0 && m.alias <= members[i - 1]!.alias) || m.host !== members[0]!.host || m.base_sha !== m.start_sha || m.head === m.base_sha ||
        typeof m.alias !== "string" || !m.alias || typeof m.host !== "string" || !m.host || !serviceName(m.repo) ||
        typeof m.base_ref !== "string" || !m.base_ref.startsWith("refs/heads/") ||
        ![m.base_sha, m.start_sha, m.head, m.tree].every(gitObject) || !learningDigest(m.archive_sha256) ||
        !plan.steps.some(s => s?.service === m.repo && s.commit === m.head))) return;
  if (paired) {
    const primary = plan.receiver?.members[0], protectedPrimary = members[0]!;
    if (!primary || primary.host !== protectedPrimary.host || primary.repo !== protectedPrimary.repo ||
        primary.base_ref !== protectedPrimary.base_ref || primary.base_sha !== protectedPrimary.base_sha ||
        primary.start_sha !== protectedPrimary.start_sha) return;
  }
  if (single) {
    const host = members[0]!.host;
    try {
      if (!/^[a-z0-9][a-z0-9.-]*(?::[1-9][0-9]{0,4})?$/.test(host) || new URL(`https://${host}`).host !== host) return;
    } catch { return; }
  }
  const refs = members.map(m => [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha, m.head, m.tree, m.archive_sha256]);
  return paired ? ["paired_receiver", plan.single_sha256, group, refs, receiver] :
    single ? ["single_repository", plan.single_sha256, group, refs] : [group, refs];
}

export function localEvidence(p: GoalRehearsalPlan, repo: string, program: string, target: string, stage: GoalRehearsalStage, now = Date.now()) {
  const r = p?.receipt, o = p?.observation, w = p?.writer_evidence;
  const single = p?.scope_kind === "single_repository" || p?.scope_kind === "paired_receiver", paired = p?.scope_kind === "paired_receiver";
  if (p?.rehearsal !== true || p.ready !== false || p.held !== null || p.approval !== undefined || p.review_only !== undefined ||
      p.program !== program || p.target !== target || p.environment !== stage ||
      w?.repo !== repo || !/^q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(w.item_id) || !learningDigest(w.result_sha256) ||
      r?.rehearsed !== true || r.program !== program || r.target !== target || r.environment !== stage || !learningRecord(r.move_id) ||
      ![r.assignment_sha256, r.composite_sha256, r.review_sha256].every(learningDigest) ||
      w.receiver_sha256 !== p.receiver_sha256 ||
      (single ? w.scope_kind !== p.scope_kind || w.single_sha256 !== p.single_sha256 :
        w.scope_kind !== undefined || w.single_sha256 !== undefined || ![r.workspace_sha256, r.heads_sha256].every(learningDigest)) ||
      !o || o.release_sha256 !== r.protected_sha256 ||
      (o.measurement !== undefined
        ? o.request_history?.state !== "confirmed" || Object.keys(o.request_history).length !== 1
        : o.request_history !== undefined) ||
      ![o.goal_sha256, o.expectation_sha256, o.boundary_sha256, o.observer_sha256, o.release_sha256, o.installation_sha256].every(learningDigest) ||
      o.goal_sha256.slice(0, 16) !== program ||
      !(evidenceTime(o.deployed_at) <= now)) return;
  const protectedPin = protectedLearningPin(p, repo);
  if (!protectedPin) return;
  const m = evidenceObject(o.measurement), incident = evidenceObject(m?.incident);
  const replacement = evidenceObject(o.replacement), previous = evidenceObject(replacement?.source);
  if (replacement && (replacement.scope !== "rehearsal" || replacement.move !== r.move_id ||
      replacement.boundary_sha256 !== o.boundary_sha256 || replacement.expectation_sha256 !== o.expectation_sha256 ||
      replacement.composite_sha256 !== r.composite_sha256 || replacement.installation_sha256 !== o.installation_sha256 ||
      replacement.release_sha256 !== o.release_sha256 || replacement.environment !== stage || replacement.target !== target ||
      !learningRecord(previous?.miss) || !learningDigest(previous?.miss_sha256))) return;
  if (o.observation === "pending" ? o.measurement !== undefined || o.next_generation !== 1 :
    !m || !["met", "missed", "stale"].includes(o.observation) || m.scope !== "rehearsal" || m.move !== r.move_id ||
    m.target !== target || m.environment !== stage || m.goal_sha256 !== o.goal_sha256 || m.expectation_sha256 !== o.expectation_sha256 ||
    m.boundary_sha256 !== o.boundary_sha256 || m.installation_sha256 !== o.installation_sha256 || m.release_sha256 !== o.release_sha256 ||
    m.composite_sha256 !== r.composite_sha256 || !learningDigest(m.sha256) || !learningRecord(m.record) ||
    typeof m.generation !== "number" || !Number.isSafeInteger(m.generation) || m.generation < 1 || m.generation + 1 !== o.next_generation ||
    typeof m.samples !== "number" || !Number.isSafeInteger(m.samples) || m.samples <= 0 ||
    typeof m.value !== "number" || !Number.isFinite(m.value) ||
    !(evidenceTime(o.deployed_at) <= evidenceTime(m.started_at) && evidenceTime(m.started_at) < evidenceTime(m.ended_at) &&
      evidenceTime(m.ended_at) <= evidenceTime(m.observed_at) && evidenceTime(m.observed_at) <= now &&
      evidenceTime(m.expires_at) > evidenceTime(m.ended_at))) return;
  const ownRepair = evidenceObject(incident?.repair), inheritedRepair = evidenceObject(replacement?.repair);
  const repair = incident ? ownRepair : inheritedRepair;
  const restored = evidenceObject(incident?.restored), first = evidenceObject(replacement?.first_window);
  if (incident && (!learningRecord(incident.miss) || !learningDigest(incident.miss_sha256) ||
    !["open", "awaiting_observation", "target_restored"].includes(String(incident.state)))) return;
  for (const note of [ownRepair, inheritedRepair]) if (note && (!learningRecord(note.record) ||
    !(evidenceTime(note.reported_at) <= now) || typeof note.reference !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(note.reference))) return;
  if (restored && (!repair || incident?.restored_by !== restored.record || !learningRecord(restored.record) ||
    !learningDigest(restored.sha256) || !(evidenceTime(restored.started_at) >= evidenceTime(repair.reported_at)) ||
    !(evidenceTime(restored.admitted_at) <= now))) return;
  if (first && (!learningRecord(first.record) || !learningDigest(first.sha256) || !["met", "missed"].includes(String(first.state)))) return;
  const expiry = evidenceTime(m?.expires_at);
  const hold = o.promotion_hold;
  const expired = Number.isFinite(expiry) && expiry <= now;
  if (hold !== undefined && (hold === "missing" ? o.observation !== "pending" :
      hold === "missed" ? o.observation !== "missed" :
      hold === "stale" ? !m || (o.observation !== "stale" && !expired) : true)) return;
  if (incident && ((o.observation === "met" && incident.state !== "target_restored") ||
      (o.observation === "missed" && incident.state === "target_restored"))) return;
  const state = o.observation === "stale" || (expired && o.observation !== "missed") ? "stale" : o.observation;
  const sameMoveRestored = incident?.state === "target_restored" && !!restored;
  const replacedRestored = !incident && replacement?.state === "restored" && !!repair && first?.state === "met" &&
    evidenceTime(first.started_at) >= evidenceTime(repair.reported_at) && evidenceTime(first.admitted_at) <= now;
  const recovered = state === "met" && hold === undefined && (sameMoveRestored || replacedRestored);
  const pin = [paired ? "loki.paired-receiver.learning/1" : single ? "loki.single-repository.learning/1" : "loki.writer.learning/1", repo, w.item_id, w.result_sha256,
    program, target, stage, r.move_id, r.review_sha256, r.assignment_sha256,
    ...(single ? [p.single_sha256] : [r.workspace_sha256, r.heads_sha256]), r.composite_sha256,
    o.goal_sha256, o.expectation_sha256, o.observer_sha256, o.boundary_sha256, o.installation_sha256, o.release_sha256,
    o.next_generation, m?.record, m?.sha256, incident?.miss, incident?.miss_sha256, ownRepair?.record, restored?.record, restored?.sha256,
    previous?.miss, previous?.miss_sha256, inheritedRepair?.record, first?.record, first?.sha256, protectedPin,
    p.steps.map(s => [s.service, s.commit])];
  return { pin, state, hold, expiry, recovered, assignment: r.assignment_sha256, steps: p.steps, repair: typeof repair?.reference === "string" ? repair.reference : undefined,
    miss: typeof incident?.miss === "string" ? incident.miss : typeof previous?.miss === "string" ? previous.miss : undefined };
}

async function learningPin(pin: readonly unknown[]) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(pin)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export function LocalLearningLink({ repo, plan }: { repo: string; plan: GoalRehearsalPlan }) {
  const [link, setLink] = useState<{ repo: string; plan: GoalRehearsalPlan; url: string }>();
  useEffect(() => {
    const input = localEvidence(plan, repo, plan.program, plan.target, plan.environment);
    if (!input) return;
    let live = true;
    void (async () => {
      if (plan.receiver) await matchReceiverWorkspace(plan.receiver, repo);
      return learningPin(input.pin);
    })().then(pin => {
      if (live) setLink({ repo, plan, url: withQuery(href.repo(repo, "knowledge"), {
        "learn-program": plan.program, "learn-target": plan.target, "learn-stage": plan.environment, "learn-pin": pin,
        "learn-assignment": input.assignment,
        scope_kind: plan.scope_kind, single_sha256: plan.single_sha256, receiver_sha256: plan.receiver_sha256,
      }) });
    }, () => undefined);
    return () => { live = false; };
  }, [repo, plan]);
  return link?.repo === repo && link.plan === plan ? <p><a className="lk-link" href={link.url}>Open this evidence in Learning</a></p> : null;
}

type LearningPin = { program: string; target: string; stage: GoalRehearsalStage; pin: string; assignment?: string; scope_kind?: string; single_sha256?: string; receiver_sha256?: string };
function LocalLearningRead({ repo, claim }: { repo: string; claim: LearningPin }) {
  const { program, target, stage, pin, assignment, scope_kind, single_sha256, receiver_sha256 } = claim;
  const token = authToken(), hub = base();
  const address = globalThis.location?.hash ?? "";
  type Result = GoalRehearsalPlan | "refresh" | "held" | "denied" | "missing";
  const [read, setRead] = useState<{ token: string | null; hub: string; address: string; turn: number; result: Result }>();
  const [again, setAgain] = useState(0), [now, setNow] = useState(Date.now);
  const title = useRef<HTMLHeadingElement>(null), content = useRef<HTMLDivElement>(null);
  const [captureNotice, setCaptureNotice] = useState("");
  const refresh = () => { setAgain(n => n + 1); };
  useEffect(() => {
    let live = true;
    const scope = { token, hub, address, turn: again };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => live && token === authToken() && hub === base() && address === location.hash;
    const clear = () => {
      live = false;
      if (timer) clearTimeout(timer);
      if (content.current?.contains(document.activeElement)) title.current?.focus();
      setRead({ ...scope, result: "refresh" });
    };
    const visible = () => { if (document.visibilityState === "visible") clear(); };
    window.addEventListener("loki-hub-changed", clear);
    document.addEventListener("visibilitychange", visible);
    void (async () => {
      try {
        const readback = await getGoalRehearsal(program, stage, target, assignment);
        if (readback.receiver) await matchReceiverWorkspace(readback.receiver, repo);
        const view = readback.scope_kind === scope_kind && readback.single_sha256 === single_sha256 &&
          readback.receiver_sha256 === receiver_sha256 ? localEvidence(readback, repo, program, target, stage) : undefined;
        const matched = view && (assignment === undefined || view.assignment === assignment) && await learningPin(view.pin) === pin;
        if (!current()) return;
        setNow(Date.now());
        setRead({ ...scope, result: matched ? readback : "held" });
        if (matched) timer = setTimeout(clear, 30_000);
      } catch (error) {
        if (current()) setRead({ ...scope, result: error instanceof HttpError && [401, 403, 404].includes(error.status)
          ? error.status === 404 ? "missing" : "denied" : "held" });
      }
    })();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener("loki-hub-changed", clear);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [program, target, stage, repo, pin, assignment, scope_kind, single_sha256, receiver_sha256, again, token, hub, address]);
  const status = read?.token === token && read.hub === hub && read.address === address && read.turn === again ? read.result : "loading";
  const evidence = typeof status === "object" ? localEvidence(status, repo, program, target, stage, now) : undefined;
  const expiry = evidence?.expiry;
  useEffect(() => {
    if (expiry === undefined || !Number.isFinite(expiry) || expiry <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2147483647, Math.max(1, expiry - Date.now() + 1)));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  return <section className="lk-sect" aria-label="Local rehearsal evidence">
    <h2 ref={title} tabIndex={-1}>Local rehearsal evidence</h2>
    {status === "loading" ? <p role="status">Reopening the signed evidence…</p> :
      status === "refresh" ? <p role="status">Check evidence again to confirm your current access and the signed result.</p> :
      !evidence ? <Note tone="warn">{status === "denied" ? "Open the original goal on the machine owner's local Hub." :
        "This receipt could not be confirmed. Reopen Learning from the original goal to review current evidence."}</Note> :
      <div ref={content}>
        <LocalLearningSummary evidence={evidence} stage={stage} target={target} />
        {typeof status === "object" && status.receiver ? <ReceiverRepositories members={status.receiver.members} /> : null}
        <details>
          <summary>Reviewed revisions</summary>
          <ol>{evidence.steps.map(step => <li key={step.service} className="lk-long">{step.service} <code>{step.commit}</code></li>)}</ol>
        </details>
        {typeof status === "object" && status.receipt && status.regression_example ?
          <RegressionExampleControl plan={status} evidence={evidence} onCheck={() => {
            title.current?.focus();
            setCaptureNotice("Checking whether the local example was retained.");
            refresh();
          }} /> : null}
      </div>}
    {captureNotice && status !== "refresh" ? <p role="status">{status === "loading" ? captureNotice :
      evidence && typeof status === "object" && status.regression_example?.state === "retained" ?
        "The retained local example is ready to review." : "The Hub could not confirm that the example was retained."}</p> : null}
    <p className="lk-line">
      <a className="lk-link" href={withQuery(href.goal(program), { repo, assignment: assignment ?? evidence?.assignment })}>Open original goal</a>
      <Button small disabled={status === "loading"} onClick={refresh}>Check evidence again</Button>
    </p>
  </section>;
}

function RegressionExampleControl({ plan, evidence, onCheck }: {
  plan: GoalRehearsalPlan; evidence: NonNullable<ReturnType<typeof localEvidence>>; onCheck: () => void;
}) {
  const [asked, setAsked] = useState(false), [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const scope = { token: authToken(), hub: base(), address: location.hash };
  const isCurrent = () => scope.token === authToken() && scope.hub === base() && scope.address === location.hash;
  const example = plan.regression_example, receipt = plan.receipt;
  if (!receipt || example?.scope !== "rehearsal" || !learningDigest(example.evidence_sha256)) return null;
  if (example.state === "retained") {
    if (!learningDigest(example.example_sha256) || !(evidenceTime(example.recorded_at) <= Date.now())) return null;
    return <details><summary>Retained local regression example</summary>
      <p>Captured {new Date(example.recorded_at).toLocaleString()} for later review.</p>
      <p>Copy these references to find the signed rehearsal evidence when designing a regression test.</p>
      <div className="lk-line lk-long"><code>{example.example_sha256}</code><CopyButton small text={example.example_sha256} what="example reference" /></div>
      <div className="lk-line lk-long"><code>{example.evidence_sha256}</code><CopyButton small text={example.evidence_sha256} what="signed example evidence" /></div>
    </details>;
  }
  if (example.state !== "available" || !evidence.recovered || evidence.hold ||
      evidenceObject(plan.observation?.measurement)?.sha256 !== example.evidence_sha256) return null;
  const confirm = async () => {
    if (sending.current || !isCurrent()) return;
    if (!(evidence.expiry > Date.now())) { setAsked(false); onCheck(); return; }
    sending.current = true;
    setBusy(true);
    try {
      await retainGoalRegressionExample(plan.program, { target: receipt.target, environment: receipt.environment,
        assignment_sha256: receipt.assignment_sha256, review_sha256: receipt.review_sha256, evidence_sha256: example.evidence_sha256 });
    } catch { /* A failed reply does not tell us whether the example was retained. */ }
    if (!mounted.current || !isCurrent()) return;
    setAsked(false);
    onCheck();
  };
  return <div><Button small busy={busy} onClick={() => setAsked(true)}>Keep local regression example</Button>
    {asked ? <ConfirmDialog title="Keep this local regression example?"
      say="Save references to this signed miss and restoration for later review. This records your consent on the local Hub. It creates no test, policy change or deployment."
      verb="Keep example" busy={busy} onClose={() => { if (!sending.current) setAsked(false); }} onConfirm={() => void confirm()} /> : null}
  </div>;
}

export function LocalLearningSummary({ evidence, stage, target }: {
  evidence: Pick<NonNullable<ReturnType<typeof localEvidence>>, "state" | "hold" | "recovered" | "repair" | "miss">;
  stage: GoalRehearsalStage; target: string;
}) {
  const { state, hold, recovered, repair, miss } = evidence;
  const result = state === "pending" ? "Waiting for a signed observation." : state === "stale" ? "The signed observation expired." :
    state === "missed" ? "The latest signed window missed the target." : recovered ? "A fresh signed window confirmed local restoration." :
    "The latest signed window met the local target.";
  const next = state === "stale" || state === "pending" ? "Open the goal and ask the observer for a fresh window." :
    recovered ? "Preserve the failing input and expected result as a local regression example." :
    state === "missed" ? repair ? "Inspect the original incident and check whether the reported repair addresses it." :
      "Inspect the original incident on the goal before recording a repair." : "Use the original goal to review the signed window.";
  return <>
    <p>{target} · {stage} · Local rehearsal</p>
    <p role="status"><strong>{result}</strong></p>
    {hold ? <p>The rehearsal promotion check is held for this receipt.</p> : null}
    {miss ? <p>Retained miss <code className="lk-long">{miss}</code>.</p> : null}
    {repair ? <p>Operator-reported repair <code className="lk-long">{repair}</code>.</p> : null}
    <p>{next}</p>
  </>;
}

const LOCAL_LEARNING_FIELDS = ["learn-program", "learn-target", "learn-stage", "learn-pin", "learn-assignment", "scope_kind", "single_sha256", "receiver_sha256"];
const localLearningParams = () => new URLSearchParams((globalThis.location?.hash ?? "").split("?").slice(1).join("?"));
export const hasLocalRehearsalLearning = () => {
  const raw = localLearningParams();
  return LOCAL_LEARNING_FIELDS.some(key => raw.has(key));
};

export function LocalRehearsalLearning({ repo }: { repo: string }) {
  const { query } = useRoute();
  const program = query?.["learn-program"], target = query?.["learn-target"], stage = query?.["learn-stage"], pin = query?.["learn-pin"];
  const scope_kind = query?.["scope_kind"], single_sha256 = query?.["single_sha256"], receiver_sha256 = query?.["receiver_sha256"];
  const assignment = query?.["learn-assignment"];
  const raw = localLearningParams();
  if (!LOCAL_LEARNING_FIELDS.some(key => raw.has(key))) return null;
  if (LOCAL_LEARNING_FIELDS.some(key => raw.has(key) && (raw.getAll(key).length !== 1 || !query?.[key])) ||
      ["item", "request", "requests", "learn-evidence"].some(key => raw.has(key)) ||
      !program || !/^[a-f0-9]{16}$/.test(program) || !target || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(target) ||
      (stage !== "preview" && stage !== "staging") || !learningDigest(pin) || (assignment !== undefined && !learningDigest(assignment)) ||
      (scope_kind === "paired_receiver" ? !learningDigest(single_sha256) || !learningDigest(receiver_sha256) || !learningDigest(assignment) :
        receiver_sha256 !== undefined || (scope_kind === "single_repository" ? !learningDigest(single_sha256) :
          scope_kind !== undefined || single_sha256 !== undefined)))
    return <Note tone="warn">This learning link is incomplete. Open Learning again from the original goal.</Note>;
  return <LocalLearningRead key={JSON.stringify([repo, program, target, stage, pin, assignment, scope_kind, single_sha256, receiver_sha256])}
    repo={repo} claim={{ program, target, stage, pin, assignment, scope_kind, single_sha256, receiver_sha256 }} />;
}

const evidenceDate = (stamp: string) => <time dateTime={stamp}>{new Date(stamp).toLocaleString()}</time>;

export function requestedOutcomeHistory(row: RequestedGoal, now: number): RequestedGoal["outcome_history"] {
  const o = row.outcome_history, a = row.agreement;
  if (!o || (row.phase !== "committed" && row.phase !== "settled") || row.observer_configured !== true ||
      Object.keys(o).length !== 11 || o.scope !== "rehearsal" || !["preview", "staging"].includes(o.environment) ||
      (o.state !== "met" && o.state !== "missed") || !learningDigest(o.evidence_sha256) || !learningDigest(o.agreement_sha256) ||
      o.agreement_sha256 !== row.agreement_sha256 || !Number.isFinite(o.value) ||
      !Number.isSafeInteger(o.generation) || o.generation < 1 || !Number.isSafeInteger(o.samples) || o.samples < 1 ||
      !Number.isSafeInteger(o.prior_misses) || o.prior_misses < 0 || o.prior_misses >= o.generation ||
      !a || ![a.baseline, a.target].every(Number.isFinite) || !Number.isSafeInteger(a.window_seconds) || a.window_seconds < 1 ||
      (a.direction === "increase" ? a.target <= a.baseline : a.direction !== "decrease" || a.target >= a.baseline)) return;
  const observed = evidenceTime(o.observed_at), expiry = evidenceTime(o.expires_at);
  if (!(evidenceTime(row.created_at) <= observed && observed <= now && observed < expiry && expiry - observed <= 86_400_000)) return;
  const met = a.direction === "increase" ? o.value >= a.target : o.value <= a.target;
  return met === (o.state === "met") ? o : undefined;
}

export function requestedRehearsalEvidence(row: RequestedGoal, now: number): RequestedGoal["rehearsal_evidence"] {
  const evidence = row.rehearsal_evidence, history = requestedOutcomeHistory(row, now);
  if (!evidence || !history || Object.keys(evidence).length !== (evidence.incident === undefined ? 5 : 6) ||
      evidence.agreement_sha256 !== history.agreement_sha256 || evidence.evidence_sha256 !== history.evidence_sha256 ||
      ![evidence.installation_sha256, evidence.release_sha256].every(learningDigest)) return;
  const deployed = evidenceTime(evidence.deployed_at), observed = evidenceTime(history.observed_at);
  if (!(evidenceTime(row.created_at) <= deployed && deployed <= observed)) return;
  const incident = evidence.incident;
  if (incident === undefined) return evidence;
  if (!incident || ![incident.miss_sha256, incident.repair_sha256].every(learningDigest) ||
      incident.miss_sha256 === incident.repair_sha256) return;
  const missed = evidenceTime(incident.missed_at), reported = evidenceTime(incident.reported_at);
  if (!(deployed <= missed && missed <= reported && reported <= now)) return;
  if (incident.state === "awaiting_observation" && Object.keys(incident).length === 5 && history.state === "missed" &&
      incident.restored_sha256 === undefined && incident.restored_at === undefined) return evidence;
  const restored = evidenceTime(incident.restored_at);
  if (incident.state === "target_restored" && Object.keys(incident).length === 7 && history.state === "met" &&
      history.prior_misses > 0 && reported <= observed && reported <= restored && restored <= now &&
      learningDigest(incident.restored_sha256) && incident.restored_sha256 !== incident.miss_sha256 &&
      incident.restored_sha256 !== incident.repair_sha256) return evidence;
}

export function RequestOutcome({ row, detail }: { row: RequestedGoal; detail: boolean }) {
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, Date.now()), observation = requestedOutcomeHistory(row, now);
  const expires = observation ? Date.parse(observation.expires_at) : NaN;
  useEffect(() => {
    if (!Number.isFinite(expires) || expires <= clock) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(1, expires - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [expires, clock]);
  if (!observation) return <p>{row.outcome_history !== undefined ?
    "The Hub could not confirm the retained outcome for this agreement. Ask the owner to review the signed evidence." :
    row.observer_configured ? "This agreement has an independent observer. This request has no confirmed signed outcome yet." :
    "This agreement has no confirmed independent observer. Ask the Hub owner about local observation eligibility."}</p>;
  const expired = expires <= now;
  const evidence = detail ? requestedRehearsalEvidence(row, now) : undefined;
  const incident = evidence?.incident;
  const references: [string, string][] = evidence ? [["Local installation", evidence.installation_sha256],
    ["Protected release", evidence.release_sha256]] : [];
  if (incident) references.push(["Signed miss", incident.miss_sha256], ["Owner repair reference", incident.repair_sha256]);
  if (incident?.restored_sha256) references.push(["Signed restoration", incident.restored_sha256]);
  return <section aria-label="Last observed local rehearsal">
    <h3>Last observed local rehearsal</h3>
    <p><strong>{observation.state === "met" ? "Met the agreed target" : "Missed the agreed target"} in {observation.environment}.</strong>{" "}
      Observed {evidenceDate(observation.observed_at)}. Value {observation.value.toLocaleString()} across {observation.samples.toLocaleString()} samples.</p>
    <p>Historical record. {expired ? "Its freshness window elapsed" : "Its freshness window ends"} {evidenceDate(observation.expires_at)}.
      Customer and production outcomes remain unconfirmed here.</p>
    {observation.prior_misses ? <p>Earlier missed windows on this rehearsal: {observation.prior_misses.toLocaleString()}.</p> : null}
    <p>{incident?.state === "awaiting_observation" ? "Ask the Hub owner for a fresh independent signed window after the reported repair." :
      observation.state === "missed" ? "Ask the Hub owner to review the signed miss on the original local rehearsal." :
      "Ask the Hub owner for a current signed observation if you need to rely on this outcome now."}</p>
    {evidence ? <details><summary className="lk-tap">Local rehearsal timeline</summary>
      <ol>
        <li>Local installation recorded {evidenceDate(evidence.deployed_at)}.</li>
        {incident ? <>
          <li>Signed miss recorded {evidenceDate(incident.missed_at)}.</li>
          <li>Hub owner reported a repair {evidenceDate(incident.reported_at)}. This is the owner’s account of the repair.</li>
          {incident.restored_at ? <li>A fresh independent window confirmed the local target was restored {evidenceDate(incident.restored_at)}.</li> :
            <li>Awaiting fresh independent evidence of restoration.</li>}
        </> : null}
      </ol>
      <dl>{references.map(([label, digest]) => <div key={label}><dt>{label}</dt><dd className="lk-line lk-long">
        <code>{digest}</code><CopyButton small text={digest} what={label.toLowerCase() + " digest"} />
      </dd></div>)}</dl>
    </details> : detail && row.rehearsal_evidence !== undefined ? <p>The Hub could not confirm the timeline for this observation.</p> : null}
    <details><summary className="lk-tap">Signed evidence reference</summary><div className="lk-line lk-long">
      <code>{observation.evidence_sha256}</code><CopyButton small text={observation.evidence_sha256} what="signed outcome evidence digest" />
    </div></details>
  </section>;
}

const requestReference = (v: unknown): v is string => typeof v === "string" &&
  /^req-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);

function requestRepository(row: RequestedGoal): string | undefined {
  const key = row.repo_key;
  if (typeof key !== "string" || key.length > 320) return;
  const [host, owner, name, extra] = key.split("/");
  if (extra !== undefined || !host || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(host) || !owner || !name || `${owner}/${name}` !== row.repo ||
      !/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(row.repo)) return;
  try { return new URL(`https://${host}`).host === host ? key : undefined; }
  catch { return undefined; }
}

function requestLearningPin(row: RequestedGoal) {
  const repo = requestRepository(row), now = Date.now();
  const observation = requestedOutcomeHistory(row, now), evidence = requestedRehearsalEvidence(row, now);
  const agreement = row.agreement;
  if (!repo || !observation || !evidence || !agreement || !isGoalItem(row.item_id) || !requestReference(row.request_ref)) return;
  const base = [repo, row.item_id, row.request_ref,
    [agreement.metric, agreement.baseline, agreement.direction, agreement.target, agreement.window_seconds], observation, evidence] as const;
  if (row.receiver === undefined) return ["loki.request.learning/1", ...base] as const;
  const receiver = receiverLearningPin(row.receiver ?? undefined, row.repo), delivery = requestedRehearsalDelivery(row, now);
  const stage = delivery?.stages.find(s => s.environment === observation.environment);
  if (!receiver || !stage || evidenceTime(stage.recorded_at) > evidenceTime(observation.observed_at)) return;
  return ["loki.paired-request.learning/1", ...base, receiver, stage] as const;
}

export function requestedRehearsalDelivery(row: RequestedGoal, now = Date.now()) {
  const delivery = row.rehearsal_delivery;
  if (!delivery || (row.receiver !== undefined && !receiverLearningPin(row.receiver ?? undefined, row.repo)) || (row.phase !== "committed" && row.phase !== "settled") ||
      delivery.scope !== "rehearsal" || delivery.item_id !== row.item_id || delivery.request_ref !== row.request_ref ||
      delivery.agreement_sha256 !== row.agreement_sha256 || !/^(?!0+$)[a-f0-9]{64}$/.test(row.agreement_sha256) ||
      !Array.isArray(delivery.stages) || delivery.stages.length < 1 || delivery.stages.length > 2) return;
  const valid = delivery.stages.every((stage, i) => {
    const at = Date.parse(stage?.recorded_at), previous = delivery.stages[i - 1];
    return !!stage && stage.environment === (i === 0 ? "preview" : "staging") &&
      /^(?!0+$)[a-f0-9]{64}$/.test(stage.receipt_sha256) && Number.isFinite(at) &&
      new Date(at).toISOString() === stage.recorded_at && at <= now &&
      (!previous || (Date.parse(previous.recorded_at) <= at && previous.receipt_sha256 !== stage.receipt_sha256));
  });
  return valid ? delivery : undefined;
}

export function RequestDelivery({ row }: { row: RequestedGoal }) {
  const delivery = requestedRehearsalDelivery(row);
  if (!delivery) return row.rehearsal_delivery === undefined ? null :
    <Note tone="warn">The Hub could not confirm rehearsal delivery for this request. Refresh or give the request reference to the Hub owner.</Note>;
  const observation = requestedOutcomeHistory(row, Date.now());
  return <section aria-label="Local delivery receipts">
    <h3>Local delivery receipts</h3>
    <ol>{delivery.stages.map(stage => <li key={stage.environment}>
      {stage.environment === "preview" ? "Preview" : "Staging"} recorded {evidenceDate(stage.recorded_at)}.
      <details><summary className="lk-tap">Receipt reference for {stage.environment}</summary>
        <div className="lk-line lk-long"><code>{stage.receipt_sha256}</code>
          <CopyButton small text={stage.receipt_sha256} what={stage.environment + " receipt digest"} /></div>
      </details>
    </li>)}</ol>
    <p>These historical receipts confirm local rehearsal records. Current serving state and production delivery are unconfirmed here.</p>
    {!row.observer_configured ? <p>No independent observer was configured for this request.</p> :
      observation ? null : <p>No signed outcome is confirmed for this request yet. Ask the Hub owner to review the original rehearsal and the observer’s report.</p>}
    {delivery.stages.length === 1 ? <p>Staging has no confirmed receipt. The Hub owner can review the preview evidence and any staging hold.</p> : null}
  </section>;
}

export function RequestedLearningLink({ row }: { row: RequestedGoal }) {
  const [read, setRead] = useState<{ row: RequestedGoal; url: string }>();
  useEffect(() => {
    let live = true;
    const proof = requestLearningPin(row);
    if (proof) void learningPin(proof).then(pin => {
      if (live) setRead({ row, url: withQuery(href.view("all"), {
        requests: "1", item: row.item_id, request: row.request_ref, "learn-evidence": pin,
      }) });
    }, () => undefined);
    return () => { live = false; };
  }, [row]);
  return read?.row === row ?
    <p><a className="lk-link" href={read.url}>Open request evidence in Learning</a></p> : null;
}

export function RequestedLearning({ row, evidence }: { row: RequestedGoal; evidence: string }) {
  const [read, setRead] = useState<{ row: RequestedGoal; evidence: string; matched: boolean }>();
  useEffect(() => {
    let active = true;
    const pin = requestLearningPin(row);
    const result = (matched: boolean) => { if (active) setRead({ row, evidence, matched }); };
    if (pin) void learningPin(pin).then(digest => result(digest === evidence), () => result(false));
    else result(false);
    return () => { active = false; };
  }, [row, evidence]);
  const matched = read?.row === row && read.evidence === evidence ? read.matched : undefined;
  return <section className="lk-sect" aria-label="Original request learning">
    <h2>Original request learning</h2>
    {matched === undefined ? <p role="status">Checking the original request evidence.</p> : !matched ?
      <Note tone="warn">This link could not confirm the original request and evidence with your current access. Reopen the request in Work to check for a newer record.</Note> :
      <><p>Use the dated local observation to discuss what to reproduce or measure with the Hub owner. It carries no automatic policy or customer outcome credit.</p>
        {row.receiver ? <ReceiverRepositories members={row.receiver.members} /> : null}
        <RequestOutcome row={row} detail />
      </>}
  </section>;
}

/** What a person allows, said before the Allow button. */
export const ALLOW_MEANS = "If you allow a kind, Loki answers yes on such a change by itself; it merges one only once a GitHub App ID is signed for the kind. The first revert, rollback or incident ends this permission.";

/** The one question asked before a kind is allowed: what it allows and how to take it back. */
export const allowSay = (kind: string): string => `From now on a ${kind} change that is VERIFIED and not held may merge without a reviewer once a GitHub App ID is signed for it (loki merge policy allow ${kind} --by NAME --github-app-id N); until then a person merges. To take this back, press Take back on the ${kind} row here; the first revert, rollback or incident also ends it.`;

export type LearningAct = CandidateCan | "allow" | "take_back_alone";

const link = (url: string | null): ReactNode => { const h = safeHttpsHref(url ?? undefined); return h ? <a href={h} target="_blank" rel="noopener noreferrer">the pull request</a> : null; };
const counts = (label: string, t: Tally): string => `${label}: ${t.n} runs, the mistake came back in ${t.recurred}, ${t.verified} VERIFIED, ${t.settled} settled, ${t.kept} reviewed or checked and stood, ${t.taken_back} taken back.`;

function NoteRow({ c, act, busy, onAct }: { c: CandidateView; act: boolean; busy: boolean; onAct: (a: LearningAct, id: string) => void }) {
  const can: readonly CandidateCan[] = c.can;
  return (
    <div className="lk-sect lk-each" data-testid="learned-note" role="group" aria-label={c.text}>
      <p>&ldquo;{c.text}&rdquo;</p>
      <p className="lk-f2 lk-sm">{c.state_say} · {c.kind_say}</p>
      <p className="lk-f2 lk-sm">{c.evidence}</p>
      {act && c.can.length ? <p className="lk-line">
        {can.includes("replay") ? <Button small busy={busy} onClick={() => onAct("replay", c.id)}>Check past runs</Button> : null}
        {can.includes("keep") ? <Button small busy={busy} onClick={() => onAct("keep", c.id)}>Keep it</Button> : null}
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
    <div className="lk-sect lk-each" data-testid="alone-kind" role="group" aria-label={k.category}>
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
      {!hold && data.batches.map((b) => <Note key={`${b.target} ${b.commit}`}>{b.yes_by ? `Target ${b.target}: ${b.yes_by} said yes; the next delivery pass ${b.rehearsal ? "runs the production rehearsal" : b.changes.length === 1 ? "puts it live" : "puts them live"}.` : b.say}{" "}{b.yes_by ? "" : b.approvers.length ? `The yes to production comes from ${b.approvers.join(" or ")}.` : "Nobody is named to say yes to production yet. Add a person under production.approvers in .loki/policies.json. Where the target lists its own approvers, add one of those names."}{data.can.includes("off") || b.you ? <>{" "}<a className="lk-link" href={`#home?open=${encodeURIComponent(`delivery:${cardRepo(data.repo)}:${b.target}:${b.commit}`)}`}>{b.rehearsal ? "Review this rehearsal" : b.yes_by ? "Open the card" : "Say yes or look first"}</a></> : null}</Note>)}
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
type Reviews = { read?: { say: string }; review_notes?: { id: string; text: string; pr_url: string; number: number; shown?: string; from?: "review" | "taken_back" | "closed"; case?: NoteCase | null }[]; reviewer_scores?: Scores | null; /** notes a person dropped, their words outside text */ dropped?: { id: string; text: string; dropped_at: string }[]; /** notes a person said yes to, and whether a run reads each */ approved?: ApprovedNote[]; /** bug fixes and the change that let each bug in; say when they could not be read */ misses?: { say: string } | { rows: MissRow[]; complete: boolean } };
type MissCheck = { id: string; result: string; entered: "yes" | "no" | "not known"; why: string };
type MissRow = { fix: string; change: string; case_id: string | null; confirmed: boolean; run_id: string | null; pr_url: string | null; verdict: string | null; checks: MissCheck[]; say: string };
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
      </> : <p className="lk-f2 lk-sm">Not measured yet. In this repository, a person allows the cases with loki review eval permit, then run loki review eval run and loki review eval report.</p>}
    </div>
  );
}

const ENTERED: Record<MissCheck["entered"], string> = { yes: "entered the fixed lines", no: "did not enter them", "not known": "not known" };

/** Read only: each bug fix, the change that let the bug in and what its checks did. Counts, never a rate.
 *  A row with no case comes from a later commit that is not known to fix anything, so it is worded and counted apart. */
function Misses({ misses }: { misses: Reviews["misses"] }) {
  if (!misses) return null;
  const rows = "rows" in misses ? misses.rows : [];
  const fixes = rows.filter((r) => r.case_id !== null);
  return (
    <details data-testid="misses">
      <summary className="lk-tap">Fixes, later commits and the changes before them</summary>
      {"say" in misses ? <p className="lk-f2 lk-sm">{misses.say}</p> : <>
        {misses.complete ? null : <p className="lk-sm">This list may be short.</p>}
        {rows.length ? <p className="lk-f2 lk-sm">Bug fixes: {fixes.length}. Later commits not known to be fixes: {rows.length - fixes.length}. Rows with a record: {rows.filter((r) => r.run_id !== null).length}. Unconfirmed bug fixes: {fixes.filter((r) => !r.confirmed).length}.</p>
          : <p className="lk-f2 lk-sm">No row yet. In this repository, loki review eval build makes the cases.</p>}
        {rows.map((r) => {
          const h = safeHttpsHref(r.pr_url);
          return (
            <div key={`${r.fix} ${r.change}`} className="lk-sect lk-each" data-testid="miss">
              {r.confirmed || r.case_id === null ? null : <>
                <p className="lk-sm">Unconfirmed: no person has confirmed that this change let the bug in.</p>
                <p className="lk-line lk-long"><code>loki review eval confirm {r.case_id}</code><CopyButton small text={`loki review eval confirm ${r.case_id}`} what="the confirm command" /></p>
              </>}
              {r.case_id === null ? <>
                <p>A later commit <code>{shortSha(r.fix)}</code> was made on a file where lines of change <code>{shortSha(r.change)}</code> were changed; whether it fixed a bug is not known.</p>
                <p className="lk-f2 lk-sm">There is no case for this pair.</p>
              </> : <p>Fix <code>{shortSha(r.fix)}</code></p>}
              <p className="lk-sm">{r.case_id === null ? "Change" : "Let in by"} <code>{shortSha(r.change)}</code>{h ? <> · <a className="lk-link lk-tap" href={h} target="_blank" rel="noopener noreferrer">Pull request</a></> : " · pull request not known"}</p>
              {r.say && r.case_id !== null ? <p className="lk-f2 lk-sm">{r.say}</p> : null}
              {r.run_id === null ? <p className="lk-f2 lk-sm">The change has no record here.</p> : <>
                <p className="lk-sm">Label: {r.verdict ? r.verdict.replace(/_/g, " ") : "not known"}</p>
                {r.checks.length ? r.checks.map((c, i) => <p key={`${c.id} ${i}`} className="lk-f2 lk-sm">{c.id}: {c.result}{r.case_id === null ? "" : `, ${ENTERED[c.entered] ?? "not known"}. ${c.why}`}</p>)
                  : <p className="lk-f2 lk-sm">No check is listed for this change.</p>}
              </>}
            </div>
          );
        })}
      </>}
    </details>
  );
}

function ReviewNoteRow({ n, busy, older = [], onApprove, onDrop, onCase }: { /** the approved notes a yes to this one may replace */ older?: ApprovedNote[]; onCase?: ((id: string, shown: string) => void) | undefined; n: NonNullable<Reviews["review_notes"]>[number]; busy: boolean; onApprove?: ((id: string, shown: string, said: NoteSaid) => void) | undefined; onDrop?: ((id: string, shown: string) => void) | undefined }) {
  const [asked, setAsked] = useState(false), [chosen, setChosen] = useState<string[]>([]), [until, setUntil] = useState("");
  const replaces = chosen.filter((id) => older.some((o) => o.id === id));
  const given = [...(replaces.length ? [`replaces ${replaces.length} older ${replaces.length === 1 ? "note" : "notes"}`] : []), ...(until.trim() ? [`ends: ${until.trim()}`] : [])].join(", ");
  const h = safeHttpsHref(n.pr_url);
  const origin = n.from === "taken_back" ? `From #${n.number}, which was merged and then taken back` : `From the review of #${n.number}${n.from === "closed" ? ", which was closed without merging" : ""}`;
  return (
    <div className="lk-sect lk-each" data-testid="review-note" role="group" aria-label={brief(n.text)}>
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

/** A name is text from a repository: it is drawn as text and nothing else. The sentence is the server's. */
const checkRow = (c: CheckValue, i: number): ReactNode => (
  <div key={i} className="lk-sect lk-each" data-testid="check-value">
    <p className="lk-long">{c.name}</p>
    <p className="lk-f2 lk-sm lk-long">{c.say}</p>
  </div>
);

/** Only a check a person can act on is drawn open; every other one is behind one line. There is no button. */
function CheckValues({ checks }: { checks: ChecksPart }) {
  const enough = checks.rows.filter((c) => c.changes >= KEPT_MIN);
  const broke = enough.filter((c) => c.taken_back + c.repaired > 0);
  const same = enough.filter((c) => c.failed === 0 && c.told_apart === 0 && !broke.includes(c));
  const open = [...broke, ...same];
  const rest = checks.rows.filter((c) => !open.includes(c));
  // with no check at the minimum, the sentence of the one closest to it speaks for all of them
  const closest = enough.length ? undefined : checks.rows.reduce<CheckValue | undefined>((best, c) => (best && best.changes >= c.changes ? best : c), undefined);
  const unread = checks.receipts_not_read, unseen = checks.outcomes_not_read;
  return <>
    {checks.rows.length ? null : <p className="lk-f2">No check has a record here.</p>}
    {closest ? <p>{closest.say}</p> : null}
    {open.map(checkRow)}
    {rest.length ? <details><summary className="lk-tap">{rest.length} more {rest.length === 1 ? "check" : "checks"}</summary>{rest.map(checkRow)}</details> : null}
    {unread > 0 ? <p className="lk-f2 lk-sm">{unread === 1 ? "1 receipt was not read, so it is not counted." : `${unread} receipts were not read, so they are not counted.`}</p> : null}
    {unseen > 0 ? <p className="lk-f2 lk-sm">{unseen === 1 ? "1 pull request has no outcome read, so what became of it is not counted." : `${unseen} pull requests have no outcome read, so what became of them is not counted.`}</p> : null}
    {checks.complete ? null : <p className="lk-f2 lk-sm">The run record is not complete, so checks may be missing.</p>}
    <p className="lk-f3 lk-xs">Loki retires no check. Removing one is your own change in the repository.</p>
  </>;
}

/** The sections of the tab, pure in their props. */
export function LearningView({ data, err, busy, said, onRetry, onAct, onApprove, onDrop, onCase, onBringBack, onTakeBackYes, delivery = null }: { data: (Answer & Reviews & ChecksAnswer) | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: (a: LearningAct, id: string) => void; onApprove?: (id: string, shown: string, said: NoteSaid) => void; onDrop?: (id: string, shown: string) => void; onCase?: (id: string, shown: string) => void; onBringBack?: (id: string) => void; onTakeBackYes?: (id: string) => void; /** the way to the Delivery tab */ delivery?: ReactNode }) {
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
          <div key={n.id} className="lk-sect lk-each" data-testid="approved-note" role="group" aria-label={brief(n.text)}>
            <p>&ldquo;{n.text}&rdquo;</p>
            <p className="lk-f2 lk-sm">{n.say}</p>
            {act && onTakeBackYes ? <p className="lk-line"><Button small busy={busy} onClick={() => onTakeBackYes(n.id)}>Take back the yes</Button></p> : null}
          </div>
        ))}</details> : null}
        {data.dropped?.length ? <details><summary className="lk-tap">Dropped ({data.dropped.length})</summary>{data.dropped.map((n) => (
          <div key={n.id} className="lk-sect lk-each" data-testid="dropped-note" role="group" aria-label={brief(n.text)}>
            <p>&ldquo;{n.text}&rdquo;</p>
            <p className="lk-f2 lk-sm">Dropped on {day(n.dropped_at)}. Runs never read it.</p>
            {act && onBringBack ? <p className="lk-line"><Button small busy={busy} onClick={() => onBringBack(n.id)}>Bring back</Button></p> : null}
          </div>
        ))}</details> : null}
        <ReviewerScore scores={data.reviewer_scores ?? null} />
        <Misses misses={data.misses} />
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
      {data.checks !== undefined ? <section className="lk-sect" aria-label="Which checks earned their time">
        <h2>Which checks earned their time</h2>
        {data.checks ? <CheckValues checks={data.checks} /> : unread(data.checks_say ?? "")}
      </section> : null}
      <section className="lk-sect" aria-label="What people's own changes show">
        <h2>What people&apos;s own changes show</h2>
        {people ? <p><span className="lk-f3">People, not Loki: </span>{people.say}</p> : data.people_say ? unread(data.people_say) : <Empty small title="No record of people's changes yet" action={again}>Nothing has been read from this repository's history.</Empty>}
      </section>
    </>,
  );
}

export const learningMessage = (result: LearningDone) => ({ t: result.say, warn: result.reach_complete === false });
const CALL: Record<LearningAct, (repo: string, id: string) => Promise<LearningDone>> = { try: tryLesson, accept: acceptLesson, refuse: refuseLesson, replay: replayChange, keep: keepChange, take_back: takeBackLesson, allow: allowAlone, take_back_alone: takeBackAlone };

export function OfflineLearning({ repo }: { repo: string }) {
  const item = useRoute().query?.item;
  const canonicalRepo = repo.toLowerCase().replace(/^github\.com\//, "");
  return <ScopedOfflineLearning key={JSON.stringify([canonicalRepo, item])} repo={canonicalRepo} item={item} />;
}

function recoveryReceipt(row: OfflineLearningObservation, repo: string, item?: string) {
  if (!row || row.scope !== "offline_simulation" || row.repo !== repo || (item !== undefined && row.item_id !== item) ||
      typeof row.item_id !== "string" || !/^q-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.item_id) ||
      typeof row.trace_id !== "string" || !/^(?!0+$)[0-9a-f]{32}$/.test(row.trace_id) ||
      typeof row.invocation_id !== "string" || !/^[a-z0-9_.:-]{1,128}$/i.test(row.invocation_id) ||
      row.metric !== "order_errors" || row.before_errors !== 1 || row.after_errors !== 0 ||
      typeof row.window_seconds !== "number" || !Number.isFinite(row.window_seconds) || row.window_seconds < 1 ||
      row.measurement_sha256 === row.retained_failure_sha256) return false;
  const r = row.recovery;
  if (!r || typeof r.actor !== "string" || !r.actor || typeof r.project !== "string" || !r.project ||
      typeof r.authority_id !== "string" || !/^hub-recovery-[1-9]\d*$/.test(r.authority_id) || !Number.isFinite(evidenceTime(r.authority_at))) return false;
  const records = [r.miss, r.hold, r.repair, r.effect];
  return new Set(records).size === records.length && records.every(learningRecord) &&
    [row.measurement_sha256, row.retained_failure_sha256, row.evidence_sha256, r.release_sha256, r.installation_sha256,
      r.boundary_sha256, r.order_ref, r.evidence_sha256, r.action_sha256].every(learningDigest) &&
    r.move === "offline-order-" + r.order_ref.slice(0, 24);
}

function ScopedOfflineLearning({ repo, item }: { repo: string; item?: string }) {
  const token = authToken(), hub = base();
  type RehearsalReport = Awaited<ReturnType<typeof getOfflineLearning>>;
  const [read, setRead] = useState<{ report: RehearsalReport | null;
    at: number; token: string | null; hub: string }>();
  const [again, setAgain] = useState(0);
  const scoped = read && read.token === token && read.hub === hub ? read : undefined;
  const report = scoped?.report;
  const retry = () => { setRead(undefined); setAgain(n => n + 1); };
  useEffect(() => {
    let live = true;
    const put = (report: RehearsalReport | null) => {
      if (live && token === authToken() && hub === base()) setRead({ report, token, hub, at: Date.now() });
    };
    getOfflineLearning(repo, item).then(
      put,
      (error: unknown) => { if (again > 0 || !(error instanceof HttpError && [401, 403, 404].includes(error.status))) put(null); },
    );
    return () => { live = false; };
  }, [repo, item, again, token, hub]);
  if ((!scoped && again === 0) || report?.state === "unavailable") return null;
  const confirmed = scoped && report?.state === "observed" && Array.isArray(report.observations) && report.observations.length > 0 &&
    report.observations.every(row => recoveryReceipt(row, repo, item)) &&
    new Set(report.observations.map(row => row.item_id)).size === report.observations.length;
  return <section className="lk-sect" aria-label="Offline rehearsal">
    <h2>Offline rehearsal</h2>
    {!scoped ? <p role="status">Checking the retained rehearsal evidence.</p> :
      !report ? <ErrorNote what="The rehearsal could not be read. The linked recovery is unconfirmed." /> :
      report.state === "pending" && Array.isArray(report.observations) && report.observations.length === 0 ?
        <Note>Waiting for a signed observation for this {item === undefined ? "repository" : "item"}. Check again after the observer submits its window.</Note> :
      confirmed ? <p className="lk-f2">Hub checked the retained rehearsal records at <Time at={scoped.at} ago={false} />. They describe a completed local exercise. Current customer recovery is unconfirmed here.</p> :
        <Note tone="bad">Hub could not match the signed windows, repair approval and readback to the same authorised request. Review the receipt for the original queue item.</Note>}
    <p><Button small busy={!scoped} disabled={!scoped} onClick={retry}>Check rehearsal evidence again</Button></p>
    {confirmed ? report.observations.map((row) => (
      <article className="lk-block" key={row.item_id}>
        <h3>Simulated order recovery</h3>
        <ol>
          <li>The observer found {row.before_errors} order error. Promotion was held.</li>
          <li>Hub authenticated <code className="lk-long">{row.recovery.actor}</code> and recorded approval for this repair.</li>
          <li>The local payment adapter applied the repair and read back the corrected amount.</li>
          <li>The independent observer found {row.after_errors} order errors in a fresh {row.window_seconds}-second window.</li>
        </ol>
        <p className="lk-f2">This simulation grants no permission to promote a release.</p>
        {item === undefined ? <p><a className="lk-link" href={withQuery(href.repo(repo, "knowledge"), { item: row.item_id })}>Open this rehearsal item</a></p> :
          <p className="lk-f2">Use these signed records to reproduce the local regression.</p>}
        <details>
          <summary>Recovery records</summary>
          <FactList items={[
            ["Queue item", <code className="lk-long">{row.item_id}</code>],
            ["Invocation", <code className="lk-long">{row.invocation_id}</code>],
            ["Trace", <code className="lk-long">{row.trace_id}</code>],
            ["Project", <code className="lk-long">{row.recovery.project}</code>],
            ["Order", <code className="lk-long">{row.recovery.order_ref}</code>],
            ["Move", <code className="lk-long">{row.recovery.move}</code>],
            ["Release digest", <code className="lk-long">{row.recovery.release_sha256}</code>],
            ["Installation digest", <code className="lk-long">{row.recovery.installation_sha256}</code>],
            ["Observation boundary", <code className="lk-long">{row.recovery.boundary_sha256}</code>],
            ["Missed window", <code className="lk-long">{row.recovery.miss}</code>],
            ["Earlier measurement receipt", <code className="lk-long">{row.retained_failure_sha256}</code>],
            ["Service evidence at failure", <code className="lk-long">{row.recovery.evidence_sha256}</code>],
            ["Promotion hold", <code className="lk-long">{row.recovery.hold}</code>],
            ["Hub approval", <code className="lk-long">{row.recovery.authority_id}</code>],
            ["Approved at", <code className="lk-long">{row.recovery.authority_at}</code>],
            ["Approved action digest", <code className="lk-long">{row.recovery.action_sha256}</code>],
            ["Repair record", <code className="lk-long">{row.recovery.repair}</code>],
            ["Correction readback", <code className="lk-long">{row.recovery.effect}</code>],
            ["Fresh measurement receipt", <code className="lk-long">{row.measurement_sha256}</code>],
            ["Signed evidence", <code className="lk-long">{row.evidence_sha256}</code>],
          ]} />
        </details>
      </article>
    )) : null}
  </section>;
}

export function Learning({ repo }: { repo: string }) {
  const [data, setData] = useState<(Answer & Reviews & ChecksAnswer) | null>(null);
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

/** Saved examples are history, each row says so. onErase only for a production entry the owner may remove. */
export function SavedExamples({ rows, onErase }: { rows: LearningExample[]; onErase?: (e: LearningExample) => void }) {
  return <ul className="lk-left">{rows.map((e) => <li key={e.example_sha256}>
    <div className="lk-long">Historical {e.scope} example{e.metric ? ` for ${e.metric}` : ""}, saved <Time at={e.recorded_at} />. It is not proof about what runs now.{e.review_due ? " Its review is due." : e.review_by ? ` Review by ${day(e.review_by)}.` : ""} Repair allowed by {e.allowed_by ?? "not recorded"}.{e.proposal_id ? <> <a className="lk-link lk-tap" href={withQuery(href.home(), { flow: "needs", proposal: e.proposal_id })}>See the proposed regression check</a></> : null}</div>
    {onErase && e.scope === "production" ? <Button small aria-label={`Erase example ${e.example_sha256.slice(0, 12)}`} onClick={() => onErase(e)}>Erase</Button> : <span />}
  </li>)}</ul>;
}

function RepairFacts({ r }: { r: ProductionRepair }) {
  return <FactList items={[["Service", r.target], ["Deployment", <code key="m" className="lk-long">{r.move}</code>], ["Missed", <Time key="t" at={r.missed_at} />], ["Repair", r.repair.reference], ["Reported", <span key="r">by {r.repair.by} (self-reported), <Time at={r.repair.reported_at} /></span>], ["Repair record", <code key="c" className="lk-long">{r.repair.record}</code>], ["Allowed by", (r as { allowed_by?: string }).allowed_by ?? r.repair.allowed_by ?? "not recorded"]]} />;
}

/** The owner authorizes the exact repair shown, saves what a later signed window confirmed, or erases an entry. */
export function ProductionLearning({ program, repo }: { program: string; repo: string }) {
  const [read, setRead] = useState<ProductionLearningRead | null>(null), [err, setErr] = useState<string | null>(null), [n, setN] = useState(0);
  const [ask, setAsk] = useState<{ authorize: ProductionRepair } | { erase: LearningExample } | null>(null), [review, setReview] = useState(""), [allower, setAllower] = useState("");
  const { busy, said, act } = useAct(() => setN((x) => x + 1));
  useEffect(() => {
    let live = true;
    getProductionLearning(program, repo).then((r) => { if (live) { setRead(r); setErr(null); } }, (e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [program, repo, n]);
  // a refusal or a lost reply closes the question too, and the record is read again before anything else is offered
  const go = (body: Parameters<typeof actOnProductionLearning>[2], say: string): void => void act(async () => { await actOnProductionLearning(program, repo, body); return say; }).then((ok) => { setAsk(null); if (!ok) setN((x) => x + 1); });
  const held = !!err; // figures from an earlier read are shown, never acted on
  return <section className="lk-sect" aria-label="Production learning">
    <h2>Production learning</h2>
    {err ? <ErrorNote title="Production learning could not be read" what={err} action={<Button onClick={() => setN((x) => x + 1)}>Try again</Button>} /> : null}
    {!read ? (err ? null : <Loading what="Reading production learning" rows={2} />) : <>
      {read.held ? <p>{read.held}</p> : null}
      {read.authorize ? <><RepairFacts r={read.authorize} /><p>Only a window that starts after you authorize counts.</p>
        <TextField label="Person who allowed the repair (optional)" help="Letters, numbers, spaces and . _ @ + -, up to 80." value={allower} onChange={(e) => setAllower(e.target.value)} />
        <Button kind="main" disabled={busy || held || !(!allower.trim() || /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,79}$/.test(allower.trim()))} onClick={() => setAsk({ authorize: read.authorize! })}>Authorize this repair</Button></> : null}
      {read.save ? <><RepairFacts r={read.save} />
        <p>A signed window from <Time at={read.save.restored.started_at} /> to <Time at={read.save.restored.ended_at} /> met the target after the repair was authorized.</p>
        <TextField label="Review this example by" type="date" value={review} onChange={(e) => setReview(e.target.value)} />
        <Button kind="main" disabled={busy || held || !(Date.parse(review) > Date.now())} onClick={() => go({ act: "save", evidence_sha256: read.save!.restored.sha256, review_by: new Date(review).toISOString() }, "Saved as a historical example.")}>Save example</Button></> : null}
      {read.saved_examples === null ? <p className="lk-f2">Saved examples could not be read.</p> : <SavedExamples rows={read.saved_examples} onErase={held ? undefined : (e) => setAsk({ erase: e })} />}
    </>}
    {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
    {ask && "authorize" in ask ? <ConfirmDialog title="Authorize this repair?" say={`You allow the repair ${ask.authorize.repair.reference} on ${ask.authorize.target}, record ${ask.authorize.repair.record}. Only a window that starts after this counts.`} verb="Authorize repair" busy={busy} onClose={() => setAsk(null)} onConfirm={() => go({ act: "authorize", miss: ask.authorize.miss, repair: ask.authorize.repair.record, ...(allower.trim() ? { allowed_by: allower.trim() } : {}) }, "Authorized. Observe a new full window.")} /> : null}
    {ask && "erase" in ask ? <ConfirmDialog title="Erase this example?" say="The saved entry is removed. The signed journal keeps the original miss." verb="Erase example" busy={busy} onClose={() => setAsk(null)} onConfirm={() => go({ act: "erase", example_sha256: ask.erase.example_sha256 }, "Erased.")} /> : null}
  </section>;
}
