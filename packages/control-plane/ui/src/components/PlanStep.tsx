// The plan a long goal shows before it builds, on the goal's page: its lines, each one to change or drop, how long Loki waits before it builds by itself, and one Go.
// New file: Goals.tsx owns the goal page and is long already, and no component owns this step (the words go to the goal's record through POST /v1/programs/:id/plan).
// PlanView is pure in its props (tests draw every state from fixed data); PlanStep reads the plan, keeps it fresh while it waits, and sends the words.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { authToken, base, getGoalPlan, HttpError, retainGoalPlan, sendGoalPlan, type GoalOutcomeInput, type GoalOutcomeView, type GoalPlan, type GoalPlanDecisionReadback, type GoalPlanWords, type GoalWorkspaceMember, type GoalWorkspaceOffer, type PlanLine } from "../api";
import { ago } from "../lib/model";
import { useLive } from "../lib/touch";
import { ActionHold, Button, CopyButton, Field, Select, TextField } from "./Controls";
import { GoalReach } from "./GoalReach";
import { Say } from "./Shell";
import { ErrorNote, FactList, LineBar, Loading, Note } from "./Status";
import { usePhone } from "./Table";
import { actionFailure } from "../lib/data";

/** The time left before Loki builds by itself, in words; "now" once it is up. null: no time was set. */
export function leftOf(until: string | null | undefined, now: number): string | null {
  const t = until ? Date.parse(until) : NaN;
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.ceil((t - now) / 1000));
  if (s === 0) return "now";
  return s >= 60 ? `${Math.floor(s / 60)}\u00a0min ${String(s % 60).padStart(2, "0")}\u00a0s` : `${s}\u00a0s`; // no break inside a time
}
const ONE = (t: string): string => t.replace(/\s+/g, " ").trim();
const WHERE = { terminal: "in a terminal", record: "in the goal's record" } as const;

export interface PlanViewProps {
  plan: GoalPlan | null; err: { status: number; message: string } | null; loading: boolean; now: number; busy: boolean;
  /** nothing works on the goal: it was held until somebody says go, and is continued after that */ held?: boolean;
  /** what the last send came to, and the words that were sent and are not read yet */
  said: { t: string; bad: boolean } | null; sent: readonly string[];
  /** the words, as `loki answer` takes them; the view says which line they are about */
  /** true: the Hub took it */ onSend: (words: GoalPlanWords, about: string) => void | Promise<boolean>; onRetry: () => void;
  /** the line being written, held by the caller so a re-read of the plan does not drop it */ draft?: LineDraft; onDraft?: (change: Partial<LineDraft>) => void;
  onRetain?: (decision: GoalPlanDecisionReadback) => void;
  /** who the change reaches, drawn above Go */ reach?: ReactNode;
}
/** Nothing more comes of asking again: a plan that was shown does not wait any more, or this goal cannot be read here. A changed line takes the plan off the page
 *  until Loki has planned again, and then it waits once more. Pure. */
export const planOver = (plan: GoalPlan | null, err: PlanViewProps["err"]): boolean => (plan === null ? err?.status === 403 || err?.status === 404 : !!plan.shown && !plan.waiting && plan.decision_readback?.state !== "pending_retention");
type Edit = { id: string; kind: "change" | "drop" } | "add" | null;
export interface LineDraft { edit: Edit; text: string; /** words typed for an open edge case, by class */ words?: Record<string, string> }
const NO_DRAFT: LineDraft = { edit: null, text: "" };
// The answers the plan's text asks for. The patterns follow the lines alternativesText (loki-ts/src/plan/alternatives.ts) writes under "## Approaches" and
// edgeText (loki-ts/src/plan/edge_rules.ts) writes under "## Edge cases"; a row with a rule or "not applicable" does not end in "): open".
const APPROACH = /^- (A\d+): /;
const OPEN_CASE = /^- ([a-z_]+) \([^)]*\): open$/;
export function planChoices(text: string): { approaches: string[]; open: string[] } {
  const out = { approaches: [] as string[], open: [] as string[] };
  let at = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) { at = line; continue; }
    const m = at === "## Approaches" ? APPROACH.exec(line) : at === "## Edge cases" ? OPEN_CASE.exec(line) : null;
    const list = at === "## Approaches" ? out.approaches : out.open;
    if (m && !list.includes(m[1]!)) list.push(m[1]!);
  }
  return out;
}
/** No hooks: the fixture calls it and presses what it draws. */
export function PlanAnswers({ text, words, onWords, disabled, onSend }: {
  text: string; words: Record<string, string>; onWords: (words: Record<string, string>) => void; disabled: boolean; onSend: PlanViewProps["onSend"];
}) {
  const { approaches, open } = planChoices(text);
  if (!approaches.length && !open.length) return null;
  const answer = (cls: string, verb: "rule" | "not applicable"): void => {
    const said = ONE(words[cls] ?? "");
    if (disabled || !said) return;
    void Promise.resolve(onSend({ change: `${verb} ${cls}: ${said}` }, `${verb} ${cls}`)).then((taken) => { if (taken) onWords({ ...words, [cls]: "" }); });
  };
  return (
    <section className="lk-sect lk-read" aria-label="Approaches and edge cases" data-testid="plan-answers">
      {approaches.length ? <div className="lk-line">{approaches.map((a) => (
        <Button key={a} disabled={disabled} onClick={() => { void onSend({ change: `pick ${a}` }, `pick ${a}`); }}>Choose {a}</Button>
      ))}</div> : null}
      {open.map((cls) => (
        <form key={cls} className="lk-sect" onSubmit={(e) => { e.preventDefault(); answer(cls, "rule"); }}>
          <TextField label={`Edge case ${cls}: what must happen, or why it does not apply`} kind="text" maxLength={400} autoComplete="off"
            value={words[cls] ?? ""} onChange={(e) => onWords({ ...words, [cls]: e.target.value })} />
          <div className="lk-line">
            <Button type="submit" disabled={disabled || !ONE(words[cls] ?? "")}>Set rule</Button>
            <Button kind="plain" disabled={disabled || !ONE(words[cls] ?? "")} onClick={() => answer(cls, "not applicable")}>Not applicable</Button>
          </div>
        </form>
      ))}
    </section>
  );
}

const HASH = /^[a-f0-9]{64}$/;
const OUTCOME_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const opaque = (value: unknown): value is string => typeof value === "string" && OUTCOME_ID.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && HASH.test(value) && !/^0+$/.test(value);
const decisionKey = (v: GoalPlanDecisionReadback) =>
  JSON.stringify([v.item_id,v.operator,v.request_ref,v.assignment_sha256,v.revision,v.outcome_id]);
function planDecision(plan: GoalPlan) {
  const d = plan.decision_readback, a = plan.hub_request?.assignment, work = plan.assignment_work;
  if (!d || !a || !work || (d.state !== "retained" && d.state !== "pending_retention") ||
      ![d.assignment_sha256,d.revision,d.outcome_id].every(digest) ||
      d.assignment_sha256 !== a.assignment_sha256 || d.assignment_sha256 !== work.assignment_sha256 ||
      d.outcome_id !== a.expectation_sha256 || d.outcome_id !== plan.outcome?.id || d.operator !== a.owner ||
      d.operator !== work.operator || d.item_id !== work.item_id || d.request_ref !== a.request_ref ||
      d.request_ref !== work.request_ref || (d.state === "pending_retention" && (plan.waiting ||
        ["access_unavailable","paused","failed","cancelled","done"].includes(work.state)))) return null;
  return d;
}
const REQUEST = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function validHubRequest(linked: GoalPlan["hub_request"]): linked is NonNullable<GoalPlan["hub_request"]> {
  if (linked?.owner !== "owner" || typeof linked.request_ref !== "string" || !REQUEST.test(linked.request_ref)) return false;
  const assignment = linked.assignment;
  return assignment === undefined || (!!assignment && opaque(assignment.owner) && opaque(assignment.request_ref) &&
    digest(assignment.expectation_sha256) && digest(assignment.assignment_sha256) &&
    (assignment.receiver_sha256 === undefined || (digest(assignment.receiver_sha256) && assignment.workspace_sha256 === undefined)) &&
    (assignment.workspace_sha256 === undefined || digest(assignment.workspace_sha256)));
}
const requestUnavailable = (plan: GoalPlan): boolean => plan.request_unavailable === true ||
  (plan.hub_request !== undefined && !validHubRequest(plan.hub_request));
const belongsToRequest = (plan: GoalPlan, value: GoalOutcomeInput): boolean => {
  const holder = plan.hub_request?.assignment ?? plan.hub_request;
  return !requestUnavailable(plan) && (!holder || (value.owner === holder.owner && value.request_ref === holder.request_ref));
};
const consentKey = (plan: GoalPlan | null): string => JSON.stringify([plan?.hub_request, plan?.assigned_outcome?.id,
  plan?.request_unavailable, plan?.workspace_approval, plan?.workspace_changed]);
const linkedDeadline = (plan: GoalPlan): boolean => !!plan.hub_request && plan.waiting && !!plan.shown?.until;
const commit = (value: unknown): boolean => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value);
const branchRef = (value: unknown): boolean => typeof value === "string" && /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/.test(value);

function workspaceMembers(members: readonly GoalWorkspaceMember[], home?: string): boolean {
  if (!Array.isArray(members) || members.length < 2) return false;
  const primary = members[0];
  if (primary?.alias !== "." || (home !== undefined && primary.repo !== home)) return false;
  const repos = new Set<string>();
  return members.every((m, i, all) => {
    if (!m || Object.keys(m).length !== 6 || typeof m.alias !== "string" ||
        (i > 0 && (!/^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,199}$/.test(m.alias) || m.alias <= all[i - 1]!.alias)) ||
        typeof m.host !== "string" || m.host !== all[0]!.host || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[1-9]\d{0,4})?$/.test(m.host) ||
        typeof m.repo !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(m.repo) || repos.has(m.repo) ||
        !branchRef(m.base_ref) || !commit(m.base_sha) || m.start_sha !== m.base_sha) return false;
    repos.add(m.repo);
    return true;
  });
}

export function writerWorkspace(workspace: GoalWorkspaceOffer | undefined, home?: string): workspace is GoalWorkspaceOffer {
  return !!workspace && digest(workspace.workspace_sha256) && workspaceMembers(workspace.members, home);
}

export type GoalReceiverOffer = { receiver_sha256: string; members: readonly GoalWorkspaceMember[] };

export function receiverWorkspace(receiver: GoalReceiverOffer | undefined, home?: string): receiver is GoalReceiverOffer {
  return !!receiver && digest(receiver.receiver_sha256) && workspaceMembers(receiver.members, home) && receiver.members.length === 2;
}

export async function matchReceiverWorkspace(receiver: GoalReceiverOffer, home?: string): Promise<void> {
  if (receiverWorkspace(receiver, home)) {
    const peer = receiver.members[1]!;
    const bytes = JSON.stringify(["loki.goal.receiver/1", peer.host, peer.repo, peer.base_ref, peer.start_sha]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bytes));
    if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") === receiver.receiver_sha256) return;
  }
  throw new Error("The read-only peer could not be matched. Refresh and review both repositories again.");
}

export async function matchWriterWorkspace(workspace: GoalWorkspaceOffer, home?: string): Promise<void> {
  if (writerWorkspace(workspace, home)) {
    const bytes = JSON.stringify(["loki.goal.writers/1", workspace.members.map(m =>
      [m.alias, m.host, m.repo, m.base_ref, m.base_sha, m.start_sha])]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bytes));
    if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") === workspace.workspace_sha256) return;
  }
  throw new Error("The workspace references could not be matched. Refresh and review the repositories again.");
}

/** Never show a partial roster as the scope of consent. */
function workspaceHold(plan: GoalPlan): string | null {
  const scope = plan.workspace_approval;
  const pin = plan.hub_request?.assignment?.workspace_sha256;
  const receiver = plan.hub_request?.assignment?.receiver_sha256;
  if (plan.workspace_changed === true)
    return "The workspace changed or its commits could not be verified. Refresh the plan and review the current repositories before approving.";
  if (scope === undefined && plan.workspace_changed === undefined && ((pin === undefined && receiver === undefined) || !plan.waiting)) return null;
  const missing = "The Hub could not confirm every repository and commit in this workspace. Refresh the plan before approving.";
  if (!scope || !validHubRequest(plan.hub_request) ||
      (plan.workspace_changed !== undefined && plan.workspace_changed !== false) ||
      Object.keys(scope).length !== (scope.transitions === undefined ? 2 : 3) ||
      (plan.waiting && !digest(plan.revision)) || !digest(plan.goal_sha256) || !digest(scope.revision) || !Array.isArray(scope.members)) return missing;
  if (plan.hub_request.assignment) return scope.transitions === undefined &&
    (pin ? writerWorkspace({ workspace_sha256: pin, members: scope.members }, plan.assignment_work?.repo) :
      !!receiver && receiverWorkspace({ receiver_sha256: receiver, members: scope.members }, plan.assignment_work?.repo)) ? null : missing;
  const aliases = new Set<string>(), repositories = new Set<string>();
  for (const [i, member] of scope.members.entries()) {
    if (!member || Object.keys(member).length !== 6 || typeof member.host !== "string" || member.host !== scope.members[0]?.host ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[1-9]\d{0,4})?$/.test(member.host) ||
        typeof member.repo !== "string" || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(member.repo) ||
        typeof member.alias !== "string" || (member.alias !== "." && member.alias.toLowerCase() !== member.repo &&
          member.alias.toLowerCase() !== member.repo.split("/")[1]) ||
        (i > 0 && scope.members[i - 1]!.alias >= member.alias) || aliases.has(member.alias.toLowerCase()) || repositories.has(member.repo) ||
        !branchRef(member.base_ref) ||
        !commit(member.base_sha) || !commit(member.start_sha)) return missing;
    aliases.add(member.alias.toLowerCase());
    repositories.add(member.repo);
  }
  if (!aliases.has(".") || (scope.transitions !== undefined && (!Array.isArray(scope.transitions) || !scope.transitions.length))) return missing;
  const predecessors = new Set<string>();
  const transitions = scope.transitions ?? [];
  for (const [i, step] of transitions.entries()) {
    const member = scope.members.find(m => m.alias === step?.member);
    if (!member || Object.keys(step).length !== 5 || predecessors.has(member.alias) || typeof step.alias !== "string" ||
        (i > 0 && transitions[i - 1]!.alias >= step.alias) ||
        /^(.+)~contract$/.exec(step.alias)?.[1] !== (member.alias === "." ? "home" : member.alias) ||
        aliases.has(step.alias.toLowerCase()) || typeof step.base_ref !== "string" ||
        step.base_ref !== "refs/heads/loki/prog-" + plan.goal_sha256.slice(0, 16) ||
        (step.base_sha !== null && step.base_sha !== member.start_sha) ||
        (step.start_sha !== null && (step.base_sha === null || !commit(step.start_sha)))) return missing;
    predecessors.add(member.alias);
    aliases.add(step.alias.toLowerCase());
  }
  return null;
}

export function WriterRepositories({ members }: { members: readonly GoalWorkspaceMember[] }) {
  return <ol className="lk-sect" aria-label="Writable repositories">
    {members.map(m => <li key={m.alias}>
      <h4 className="lk-long">{m.host}/{m.repo}</h4>
      <FactList items={[["Plan name", m.alias === "." ? ". (home)" : m.alias],
        ["Base branch", <code className="lk-long">{m.base_ref}</code>],
        ["Base commit", <code className="lk-long">{m.base_sha}</code>],
        ["Starting commit", <code className="lk-long">{m.start_sha}</code>]]} />
    </li>)}
  </ol>;
}

export function ReceiverRepositories({ members }: { members: readonly GoalWorkspaceMember[] }) {
  return <ol className="lk-sect" aria-label="Writer and read-only peer">
    {members.map((m, i) => <li key={m.alias}>
      <h4 className="lk-long">{m.host}/{m.repo}</h4>
      <FactList items={[["Access", i === 0 ? "Writable" : "Read-only for integration proof"],
        ["Base branch", <code className="lk-long">{m.base_ref}</code>],
        ["Starting commit", <code className="lk-long">{m.start_sha}</code>]]} />
    </li>)}
  </ol>;
}

function WorkspaceReview({ scope, assigned }: { scope: NonNullable<GoalPlan["workspace_approval"]>; assigned: boolean }) {
  return <section className="lk-sect lk-read" aria-label="Workspace approval">
    <h3>Repositories in this plan</h3>
    <p>{assigned ? "Go authorizes this worker to change the listed repositories for this plan." : "Go authorizes local work in the repositories below."} Review each base branch and the commit where work will start.</p>
    <FactList items={[["Workspace revision", <code className="lk-long">{scope.revision}</code>]]} />
    <ol className="lk-sect" aria-label="Workspace repositories">
      {scope.members.map(member => {
        const step = scope.transitions?.find(t => t.member === member.alias);
        return <li key={member.alias}>
        <h4 className="lk-long">{member.host}/{member.repo}</h4>
        <FactList items={[
          ["Plan name", <code className="lk-long">{member.alias === "." ? ". (home)" : member.alias}</code>],
          ["Base branch", <code className="lk-long">{member.base_ref}</code>],
          ["Base commit", <code className="lk-long">{member.base_sha}</code>],
          ["Starting commit", <code className="lk-long">{member.start_sha}</code>],
        ]} />
        {step ? <section aria-label={`Compatibility change for ${member.repo}`}>
          <h5 className="lk-long">Contract step <code>{step.alias}</code></h5>
          <p>Go also authorizes this change on a separate branch after the expansion step in <code className="lk-long">{member.repo}</code>.</p>
          <FactList items={[
            ["Predecessor branch", <code className="lk-long">{step.base_ref}</code>],
            ["Predecessor commit", step.base_sha ? <code className="lk-long">{step.base_sha}</code> :
              "Pending. This branch will start from the reviewed member commit above."],
            ["Contract starting commit", step.start_sha ? <code className="lk-long">{step.start_sha}</code> :
              "Pending. The contract branch will start from the result of the approved expansion."],
          ]} />
        </section> : null}
      </li>;
      })}
    </ol>
  </section>;
}
const validOutcome = (value: GoalOutcomeInput, goal: string): boolean =>
  HASH.test(goal) && value.goal_sha256 === goal &&
  [value.owner, value.request_ref].every(id => typeof id === "string" && OUTCOME_ID.test(id)) && validMetric(value);
const validMetric = (value: Pick<GoalOutcomeInput,"metric"|"direction"|"baseline"|"target"|"window_seconds">): boolean =>
  typeof value.metric === "string" && OUTCOME_ID.test(value.metric) && Number.isFinite(value.baseline) && Number.isFinite(value.target) &&
  Number.isSafeInteger(value.window_seconds) && value.window_seconds >= 1 && value.window_seconds <= 31_536_000 &&
  (value.direction === "increase" ? value.target > value.baseline : value.direction === "decrease" && value.target < value.baseline);

function agreementState(plan: GoalPlan): "absent" | "confirmed" | "invalid" | "unknown" {
  const goal = plan.goal_sha256 ?? "";
  if (!HASH.test(goal)) return "unknown";
  if (plan.outcome_state === "absent") return plan.outcome == null && (!plan.assigned_outcome || plan.hub_request?.assignment) ? "absent" : "invalid";
  if (plan.outcome_state === "confirmed") {
    const a = plan.outcome;
    const assignment = plan.hub_request?.assignment;
    return !plan.assigned_outcome && a && digest(a.id) && (!assignment || a.id === assignment.expectation_sha256) &&
      validOutcome(a, goal) && belongsToRequest(plan, a) ? "confirmed" : "invalid";
  }
  return plan.outcome_state === "invalid" ? "invalid" : "unknown";
}

function assignedOutcome(plan: GoalPlan): GoalOutcomeView | null {
  const assignment = plan.hub_request?.assignment, value = plan.assigned_outcome;
  if (!assignment || !value || !digest(value.id) || value.id !== assignment.expectation_sha256 ||
      !validOutcome(value, plan.goal_sha256 ?? "") || !belongsToRequest(plan, value)) return null;
  return value;
}

export function planApproval(plan: GoalPlan, reviewed?: GoalOutcomeInput): Extract<GoalPlanWords, { go: true }> | null {
  if (!plan.waiting || requestUnavailable(plan) || linkedDeadline(plan) || workspaceHold(plan)) return null;
  const state = agreementState(plan);
  if (state === "confirmed") return { go: true, outcome_id: plan.outcome!.id };
  if (state !== "absent") return null;
  if (plan.hub_request?.assignment) {
    const assigned = assignedOutcome(plan);
    return assigned ? { go: true, outcome_id: assigned.id } : null;
  }
  if (reviewed) return validOutcome(reviewed, plan.goal_sha256!) && belongsToRequest(plan, reviewed) ? { go: true, outcome: reviewed } : null;
  return plan.hub_request ? null : { go: true };
}

function SuccessSummary({ value, bound, assigned = false }: { value: GoalOutcomeInput & Partial<Pick<GoalOutcomeView, "observer">>; bound: boolean; assigned?: boolean }) {
  return <>
    <FactList items={[
      ...(bound ? [] : [["Owner", value.owner], ["Request reference", <code className="lk-long">{value.request_ref}</code>]] as [string, ReactNode][]),
      ["Metric", <code className="lk-long">{value.metric}</code>],
      ["Target", `${value.direction === "increase" ? "Increase" : "Decrease"} from ${value.baseline} to ${value.target}`],
      ["Observation window", `${value.window_seconds.toLocaleString()} seconds`],
      ...(value.observer ? [
        ["Observer", `${value.observer.target} in ${value.observer.environment}`],
        ["Measurement rule", `At least ${value.observer.min_samples} samples, current for ${value.observer.max_age_s} seconds`],
      ] as [string, string][] : []),
    ]} />
    <p className="lk-f2">Observation is pending. {value.observer ? "A signed report for this target must be read before the outcome can be shown."
      : assigned ? "This view does not include an observer summary. Approval records the agreement." : "This agreement defines a target. It does not configure a signed observer."}</p>
  </>;
}

export const blankSuccess = { owner: "", request_ref: "", metric: "", baseline: "", target: "", direction: "", window_seconds: "" };
type SuccessDraft = typeof blankSuccess;
export function GoalMetricFields({draft, put, autoFocus = false}: {
  draft: SuccessDraft; put: (key: keyof SuccessDraft, value: string) => void; autoFocus?: boolean;
}) {
  return <>
    <TextField label="Metric ID" value={draft.metric} onChange={e => put("metric", e.target.value)} maxLength={64} autoComplete="off" autoFocus={autoFocus} required />
    <Field label="Direction">{f => <Select id={f.id} label="Direction" value={draft.direction || null} onChange={v => put("direction", v)}
            options={[{ value: "decrease", label: "Decrease" }, { value: "increase", label: "Increase" }]} />}</Field>
    <TextField label="Baseline" type="number" step="any" value={draft.baseline} onChange={e => put("baseline", e.target.value)} required />
    <TextField label="Target" type="number" step="any" value={draft.target} onChange={e => put("target", e.target.value)} required />
    <TextField label="Observation window (seconds)" type="number" min={1} max={31536000} step={1} value={draft.window_seconds} onChange={e => put("window_seconds", e.target.value)} required />
  </>;
}

export function goalMetric(draft: SuccessDraft) {
  const direction = draft.direction;
  if (direction !== "increase" && direction !== "decrease") return null;
  const metric: Pick<GoalOutcomeInput,"metric"|"direction"|"baseline"|"target"|"window_seconds"> = { metric: draft.metric.trim(), direction,
    baseline: draft.baseline.trim() ? Number(draft.baseline) : NaN, target: draft.target.trim() ? Number(draft.target) : NaN,
    window_seconds: Number(draft.window_seconds) };
  return validMetric(metric) ? metric : null;
}
export function goalAgreement(draft: SuccessDraft, owner: string, request_ref: string, goal_sha256: string) {
  const metric = goalMetric(draft);
  if (!metric) return null;
  const value = { goal_sha256, owner, request_ref, ...metric };
  return validOutcome(value, goal_sha256) ? value : null;
}

/** The success criteria being written, held by the caller so a re-read of the plan does not drop them. */
type Agreement = { current?: { who: string; goal?: string; defining: boolean; draft: SuccessDraft } };
const KeptSuccess = createContext<Agreement>({});
const signedIn = (): string => JSON.stringify([base(), authToken()]);

function SuccessReview({ plan, disabled, busy, phone, onRetry, onGo }: { plan: GoalPlan; disabled: boolean; busy: boolean; phone: boolean; onRetry: () => void; onGo: (words: GoalPlanWords) => void }) {
  const kept = useContext(KeptSuccess);
  const [start] = useState(() => { const k = kept.current; return k && k.who === signedIn() && k.goal === plan.goal_sha256 ? k : undefined; });
  const [defining, setDefining] = useState(start?.defining ?? false);
  const [draft, setDraft] = useState(start?.draft ?? blankSuccess);
  const [reviewed, setReviewed] = useState<GoalOutcomeInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const state = agreementState(plan);
  const linked = plan.hub_request;
  const assignment = linked?.assignment;
  const assigned = assignment && state === "absent" ? assignedOutcome(plan) : null;
  const approval = planApproval(plan, reviewed ?? undefined);
  const put = (key: keyof typeof blankSuccess, value: string) => {
    const next = { ...draft, [key]: value };
    setDraft(next); setError(null); kept.current = { who: signedIn(), goal: plan.goal_sha256, defining: true, draft: next };
  };
  const cancel = (): void => { heading.current?.focus(); setDefining(false); setReviewed(null); setDraft(blankSuccess); setError(null); kept.current = undefined; };
  const review = (): void => {
    if (disabled || state !== "absent" || assignment) return;
    const value = goalAgreement(draft, linked?.owner ?? draft.owner.trim(), linked?.request_ref ?? draft.request_ref.trim(), plan.goal_sha256!);
    if (!value || !belongsToRequest(plan, value)) {
      setError("Use short IDs, finite baseline and target values that match the direction, and a whole observation window from 1 to 31,536,000 seconds.");
      return;
    }
    heading.current?.focus();
    setReviewed(value);
    setDefining(false);
  };
  const go = (): void => {
    if (!disabled && !defining && approval) onGo(approval);
  };
  return <div className="lk-sect lk-read">
    <h3 ref={heading} tabIndex={-1}>Success agreement</h3>
    {linked ? <FactList items={[
      ["Approval authority", "Machine owner"],
      ["Hub request", <span className="lk-line lk-long"><code>{linked.request_ref}</code><CopyButton small text={linked.request_ref} what="Hub request reference" /></span>],
      ...(assignment ? [
        ["Assigned operator", <code className="lk-long">{assignment.owner}</code>],
        ["Assignment request", <span className="lk-line lk-long"><code>{assignment.request_ref}</code><CopyButton small text={assignment.request_ref} what="assignment request reference" /></span>],
      ] as [string, ReactNode][] : []),
    ]} /> : null}
    {state === "invalid" || state === "unknown" ? <ErrorNote
      what={state === "invalid" ? "The Hub could not confirm this goal’s agreement. Ask the goal owner to inspect the saved agreement before continuing." : "The Hub did not report whether this goal has an agreement. Refresh the plan before continuing."}
      action={<Button onClick={onRetry}>Refresh plan</Button>} />
      : state === "confirmed" ? <><SuccessSummary value={plan.outcome!} bound={!!linked} assigned={!!assignment} />
        {linked ? <p>Go confirms the agreement shown above for this Hub request.</p> : null}</>
      : assignment ? assigned ? <><SuccessSummary value={assigned} bound assigned />
        <p>The assignment supplies this metric. Go confirms it for this plan as the machine owner.</p></>
        : <ErrorNote what="Hub could not read the assigned success agreement. Refresh to confirm the sealed agreement before approving this plan."
          action={<Button onClick={onRetry}>Refresh plan</Button>} />
      : defining ? <form className="lk-blocks" onSubmit={e => { e.preventDefault(); review(); }} onKeyDown={e => {
          if (e.key === "Escape") { e.stopPropagation(); cancel(); }
        }}>
          <p className="lk-f2">{linked ? "Enter the metric the machine owner agrees to review for this request." : "Use short IDs for the owner, request and metric."} To attach an independent observer, use <code>loki answer --outcome FILE.json</code> in the Hub checkout before approving.</p>
          {!linked ? <>
            <TextField label="Outcome owner ID" value={draft.owner} onChange={e => put("owner", e.target.value)} maxLength={64} autoComplete="off" autoFocus required />
            <TextField label="Request reference" value={draft.request_ref} onChange={e => put("request_ref", e.target.value)} maxLength={64} autoComplete="off" required />
          </> : null}
          <GoalMetricFields draft={draft} put={put} autoFocus={!!linked} />
          {error ? <ErrorNote what={error} /> : null}
          <div className="lk-acts"><Button type="submit" disabled={disabled}>Review agreement</Button><Button type="button" kind="plain" onClick={cancel}>Cancel</Button></div>
        </form>
      : reviewed ? <><SuccessSummary value={reviewed} bound={!!linked} /><p>Go records this agreement with the current plan.</p>
        <div className="lk-acts"><Button disabled={disabled} onClick={() => setDefining(true)}>Edit agreement</Button><Button kind="plain" onClick={cancel}>Discard draft</Button></div></>
      : <div><p>{linked ? "Define and review a metric before approving this Hub request." : "No success agreement is attached. You can continue without one."}</p>
        <Button disabled={disabled} onClick={() => setDefining(true)}>Define success</Button></div>}
    <Button kind="main" full={phone} icon="play" busy={busy}
      disabled={disabled || defining || !approval} onClick={go}>{busy ? "Sending" : "Go"}</Button>
  </div>;
}

/** The button that opened a line's form is drawn again when the form closes: the focus goes back to it. */
function focusAfter(from: Element | null | undefined, selector: string): void {
  if (from) requestAnimationFrame(() => from.querySelector<HTMLElement>(selector)?.focus());
}

function Line({ l, edit, text, busy, setEdit, setText, send }: { l: PlanLine; edit: Edit; text: string; busy: boolean; setEdit: (e: Edit) => void; setText: (t: string) => void; send: () => void }) {
  const dropped = l.state === "dropped", mine = edit !== null && edit !== "add" && edit.id === l.id ? edit : null;
  const close = (from: Element | undefined): void => { focusAfter(from?.closest("li"), `button[aria-label^="${mine?.kind === "drop" ? "Drop" : "Change"} line "]`); setEdit(null); };
  return (
    <li data-testid="plan-line">
      <LineBar state={dropped ? "unchecked" : l.state === "proven" ? "proven" : "not"} />
      <div>
        <span className={dropped ? "lk-f3" : undefined}><b>{l.id}</b> {dropped ? <s>{l.text}</s> : l.text}</span>
        {mine ? (
          <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(e.currentTarget); } }}>
            <TextField label={mine.kind === "change" ? `New words for ${l.id}` : `Why drop ${l.id}`} kind="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
            <div className="lk-line">
              <Button type="submit" kind={mine.kind === "drop" ? "harm" : "quiet"} disabled={busy || !ONE(text)}>{mine.kind === "change" ? "Change the line" : "Drop the line"}</Button>
              <Button kind="plain" onClick={(e) => close(e?.currentTarget)}>Cancel</Button>
            </div>
          </form>
        ) : null}
      </div>
      {dropped ? <span className="lk-sm lk-f3">Dropped</span> : mine ? <span /> : (
        <span className="lk-line">
          <Button kind="plain" small className="lk-tap" disabled={busy} aria-label={`Change line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "change" }); setText(l.text); }}>Change</Button>
          <Button kind="plain" small className="lk-tap" disabled={busy} aria-label={`Drop line ${l.id}: ${l.text}`} onClick={() => { setEdit({ id: l.id, kind: "drop" }); setText(""); }}>Drop</Button>
        </span>
      )}
    </li>
  );
}

/** The step, drawn. Five states: reading, could not read, planning again (what was sent stays on the page), nothing waiting (a plan was shown and the build went on), and the plan itself. A goal with no plan shown draws nothing. */
export function PlanView({ plan, err, loading, now, busy, held, said, sent, onSend, onRetry, onRetain, draft, onDraft, reach }: PlanViewProps) {
  const [own, setOwn] = useState(NO_DRAFT);
  const { edit, text } = draft ?? own;
  const put = onDraft ?? ((change: Partial<LineDraft>): void => setOwn((d) => ({ ...d, ...change })));
  const setEdit = (e: Edit): void => put({ edit: e }), setText = (t: string): void => put({ text: t });
  const phone = usePhone();
  if (err && (err.status === 403 || err.status === 404)) return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="The plan" data-testid="goal-plan">
    <ErrorNote title="Plan unavailable" what="The Hub could not confirm access to this plan. Check your sign-in and reopen the original goal."
      action={<Button onClick={onRetry}>Check plan access again</Button>} />
  </section>;
  if (err) return <section className="lk-sect" aria-label="The plan" data-testid="goal-plan"><ErrorNote title="The plan could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /></section>;
  if (!plan) return loading ? <section className="lk-sect" aria-label="The plan" data-testid="goal-plan"><Loading what="Reading the plan" rows={2} /></section> : null;
  if (requestUnavailable(plan)) return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="The plan" data-testid="goal-plan">
    <ErrorNote what={plan.assignment_work?.state === "access_unavailable"
      ? "The operator’s access to the assigned repository is unavailable. Ask an administrator to review access before approving."
      : plan.assignment_work ? "Hub could not confirm authorization for the original worker assignment. Check Assigned work and refresh before sending a decision."
      : "Hub could not verify the request that owns this plan. Refresh the plan to confirm its request before editing or approving it."}
      action={<Button onClick={onRetry}>Refresh plan</Button>} />
  </section>;
  if (linkedDeadline(plan)) return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="The plan" data-testid="goal-plan">
    <ErrorNote what="This linked plan reports an automatic deadline. Refresh the plan and confirm that it waits for your approval."
      action={<Button onClick={onRetry}>Refresh plan</Button>} />
  </section>;
  const hold = workspaceHold(plan);
  if (hold) return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="The plan" data-testid="goal-plan">
    <ErrorNote title="Workspace approval on hold" what={hold} action={<Button onClick={onRetry}>Refresh plan</Button>} />
  </section>;
  const decision = planDecision(plan);
  if (decision?.state === "pending_retention") return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="Plan approval receipt" data-testid="goal-plan">
    <h2>Confirm the original plan approval</h2>
    <p>The checkout recorded Go. The Hub still needs to record its receipt before the worker can continue.</p>
    <FactList items={[
      ["Assigned operator", decision.operator], ["Queue item", <code className="lk-long">{decision.item_id}</code>],
      ["Approved revision", <code className="lk-long">{decision.revision}</code>],
      ["Outcome agreement", <code className="lk-long">{decision.outcome_id}</code>],
    ]} />
    {onRetain ? <Button kind="main" busy={busy} disabled={loading} onClick={() => onRetain(decision)}>Record approval receipt</Button> : null}
    <Button kind="plain" disabled={busy} onClick={onRetry}>Check original approval</Button>
    {said ? <div role="status"><Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note></div> : null}
  </section>;
  if (!plan.waiting && plan.hub_request?.assignment) return <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-label="The plan" data-testid="goal-plan">
    {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
    {decision?.state === "retained" ? <p role="status">The Hub retained this approval. Check Assigned work for current worker status.</p> : null}
    <p>No plan is waiting for Go. Check Assigned work for current worker status.</p>
  </section>;
  if (!plan.waiting) return plan.shown ? <p id="goal-plan-section" tabIndex={-1} className="lk-f3 lk-sm" data-testid="goal-plan">No plan is waiting for your go. It was shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : said && !said.bad ? <Note tone="ok">{plan.hub_request ? "Loki is planning again with your change. Review and approve the new plan when it appears." : "Loki is planning again with your change. The new plan shows here, and its time starts over."}</Note> : null;
  const delegated = !!plan.hub_request?.assignment;
  const left = leftOf(plan.shown?.until, now), live = plan.lines.filter((l) => l.state !== "dropped").length;
  // a line written for that is no longer in the plan stays readable, and holds nothing up
  const gone = edit && edit !== "add" && !plan.lines.some((l) => l.id === edit.id && l.state !== "dropped") ? edit : null;
  const send = (): void => {
    if (!edit || gone || busy || left === "now") return;
    const t = ONE(text);
    if (!t) return;
    const words = edit === "add" ? `add line: ${t}` : `${edit.kind} ${edit.id}: ${t}`;
    void Promise.resolve(onSend({ change: words }, edit === "add" ? "add a line" : `${edit.kind} ${edit.id}`))
      .then((taken) => { if (taken) put(NO_DRAFT); });
  };
  return (
    <section id="goal-plan-section" tabIndex={-1} className="lk-sect" aria-labelledby="plan-h" data-testid="goal-plan">
      <h2 id="plan-h">The plan, before it builds</h2>
      <p>
        Loki shows its plan first, so you can change a line or drop it. {plan.hub_request ? "This Hub request needs the machine owner’s express approval." : left === null ? (held ? "Press Go, then continue the goal below: it builds after that." : "It builds when you say go.") : left === "now" ? "The time is up, so it starts building about now." : <>It builds by itself in <b role="timer">{left}</b>.</>}{" "}
        {delegated ? "A changed line requires a new plan and approval for this assignment." : held ? "A changed line makes Loki plan again when you continue the goal." : `A changed line makes Loki plan again${left === null || plan.hub_request ? "" : ", and the time starts over"}.`}
      </p>
      {plan.hub_request ? <p>The plan has no approval timeout. {delegated ? "Go records the decision for this plan. The assigned worker must confirm the decision and its authorization before building." : held ? "After Go is recorded, choose Continue local goal below." : "Loki waits for Go before building."}</p> : null}
      {plan.lines.length === 0 ? <p className="lk-f2">The plan has no line to show yet.</p> : <ul className="lk-left" aria-label="The plan, line by line">{plan.lines.map((l) => <Line key={l.id} l={l} edit={edit} text={text} busy={busy || left === "now"} setEdit={setEdit} setText={setText} send={send} />)}</ul>}
      {gone && text ? <div className="lk-sect"><Note>Line {gone.id} is no longer in the plan. You wrote: {text}</Note><Button kind="plain" onClick={() => put(NO_DRAFT)}>Discard</Button></div> : null}
      {edit === "add" ? (
        <form className="lk-sect lk-read" onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); focusAfter(e.currentTarget.closest("section"), "[data-add-line] button"); setEdit(null); } }}>
          <TextField label="The new line, in your words" kind="text" maxLength={400} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
          <div className="lk-line"><Button type="submit" disabled={busy || left === "now" || !ONE(text)}>Add the line</Button><Button kind="plain" onClick={(e) => { focusAfter(e?.currentTarget?.closest("section"), "[data-add-line] button"); setEdit(null); }}>Cancel</Button></div>
        </form>
      ) : null}
      <div className={phone ? "lk-sect" : "lk-line"} data-add-line="">
        {edit === "add" ? null : <Button full={phone} disabled={busy || left === "now"} onClick={() => { setEdit("add"); setText(""); }}>Add a line</Button>}
      </div>
      {plan.workspace_approval && !hold ? plan.hub_request?.assignment?.receiver_sha256 ?
        <section className="lk-sect lk-read" aria-label="Repository approval">
          <h3>One writer and one read-only peer</h3>
          <p>Go authorizes edits to the writable repository. The peer stays at its reviewed commit and is used only for integration proof.</p>
          <ReceiverRepositories members={plan.workspace_approval.members} />
        </section> : <WorkspaceReview scope={plan.workspace_approval} assigned={!!plan.hub_request?.assignment?.workspace_sha256} /> : null}
      {plan.text ? <PlanAnswers text={plan.text} words={(draft ?? own).words ?? {}} onWords={(words) => put({ words })} disabled={busy || left === "now"} onSend={onSend} /> : null}
      {reach}
      <SuccessReview key={JSON.stringify([plan.revision, plan.goal_sha256, plan.outcome_state, plan.outcome?.id, consentKey(plan)])}
        plan={plan} phone={phone} busy={busy} disabled={busy || left === "now" || live === 0 || (edit !== null && !gone)}
        onRetry={onRetry} onGo={words => onSend(words, "go")} />
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {sent.length ? <p className="lk-f3 lk-sm">Sent, not read yet: {sent.join(", ")}.</p> : null}
      {plan.text || (!plan.hub_request && plan.how.length) ? (
        <details><summary className="lk-tap">{plan.hub_request ? "Whole plan" : "The whole plan, and the words Loki reads"}</summary>
          {plan.text ? <pre className="lk-code lk-long">{plan.text}</pre> : null}
          {!plan.hub_request && plan.how.length ? <p className="lk-f2">Or write it yourself in the message box, in these words: {plan.how.map((h, i) => <span key={h}>{i ? ", " : ""}<Say text={`\`${h}\``} /></span>)}.</p> : null}
          {plan.shown ? <p className="lk-f3 lk-sm">Shown {WHERE[plan.shown.on] ?? "to you"} {ago(plan.shown.at)}.</p> : null}
        </details>
      ) : null}
    </section>
  );
}

const POLL_MS = 5000;
/** Reads the plan of one goal, again every few seconds until it is over (planOver), and sends the words. stamp changes when the goal's own read changes, which reads the plan once more. */
const requestKey = (request: GoalPlan["hub_request"]) => {
  const a = request?.assignment;
  return JSON.stringify([request?.owner, request?.request_ref, a?.owner, a?.request_ref,
    a?.assignment_sha256, a?.expectation_sha256, a?.receiver_sha256, a?.workspace_sha256]);
};
export function PlanStep(props: Parameters<typeof ScopedPlanStep>[0]) {
  return <ScopedPlanStep key={JSON.stringify([props.id, props.repo, requestKey(props.request)])} {...props} />;
}

function ScopedPlanStep({ id, repo, stamp, request, held, waits, onMoved, onSent }: { id: string; repo: string; stamp: string; request?: GoalPlan["hub_request"]; held?: boolean; /** what the goal's own read says: its plan waits for a go */ waits?: boolean; /** told when the plan says something else than that read, or was made again, so the page reads the goal at once and both say the same */ onMoved?: () => void; /** told when a go or a changed line was sent, so the page drops the plan it had read before */ onSent?: () => void }) {
  const [snapshot, setSnapshot] = useState<{ plan: GoalPlan; stamp: string; current: () => boolean } | null>(null), [err, setErr] = useState<PlanViewProps["err"]>(null), [loading, setLoading] = useState(true);
  const success = useRef<Agreement["current"]>(undefined);
  const [now, setNow] = useState(() => Date.now()), [busy, setBusy] = useState(false), [said, setSaid] = useState<PlanViewProps["said"]>(null), [sent, setSent] = useState<string[]>([]);
  const link = requestKey(request);
  const [line, setLine] = useState(NO_DRAFT);
  // The form stays mounted during a refresh. An action that was awaiting
  // a workspace digest or an approval read cannot cross that refresh.
  const hold = useContext(ActionHold), authority = useRef(0);
  useLayoutEffect(() => { if (hold) authority.current++; }, [hold]);
  const plan = snapshot?.stamp === stamp && snapshot.current() ? snapshot.plan : null;
  const turn = useRef(0), sending = useRef(false), scope = useRef(stamp), alive = useRef(true);
  const decisionFocus = useRef<HTMLDivElement>(null);
  scope.current = stamp;
  useEffect(() => { alive.current = true; return () => { alive.current = false; turn.current++; }; }, []);
  const waiting = plan?.waiting === true, over = planOver(plan, err), shownAt = useRef<string | null>(null);
  const seen = useRef<string | null>(null), told = useRef(onMoved); told.current = onMoved;
  useEffect(() => {
    if (!plan) return;
    const at = plan.shown?.at ?? "", moved = seen.current !== null && seen.current !== at;
    seen.current = at;
    if (moved || plan.waiting !== (waits === true)) told.current?.();
  }, [plan]); // eslint-disable-line react-hooks/exhaustive-deps
  // rejects when the read failed, so useLive does not count it as a read that succeeded
  const read = useCallback((): Promise<void> => {
    if (sending.current) return Promise.resolve();
    const sequence = ++turn.current;
    // Never put a browser credential into a React key, a URL or a status.
    const token = authToken(), hub = base(), from = globalThis.location?.hash;
    const current = () => token === authToken() && hub === base() && from === globalThis.location?.hash;
    return getGoalPlan(id, repo).then((p) => {
      if (sending.current || sequence !== turn.current || stamp !== scope.current) return;
      if (!current() || p.program_id !== id || requestKey(p.hub_request) !== link)
        throw new Error("The plan, request or signed-in account changed. Refresh the original goal.");
      setSnapshot({ plan: p, stamp, current }); setErr(null); setLoading(false);
      if (p.shown?.at !== shownAt.current || !p.waiting) { shownAt.current = p.shown?.at ?? null; setSent([]); }
    }).catch((e: unknown) => {
      if (!sending.current && sequence === turn.current && stamp === scope.current) {
        setSnapshot(null);
        setErr({ status: current() && e instanceof HttpError ? e.status : 0,
          message: current() ? (e as Error).message : "The account or Hub changed. Refresh the original goal." }); setLoading(false);
      }
      throw e;
    });
  }, [id, repo, stamp, link]);
  const again = useCallback((): void => { read().catch(() => undefined); }, [read]);
  useEffect(() => { again(); }, [again, stamp]);
  useLive(read, POLL_MS, !over);
  useEffect(() => { if (!waiting) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [waiting]);
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 300); return () => clearTimeout(t); }, []);
  const onSend = (words: GoalPlanWords, about: string): Promise<boolean> => {
    const no = Promise.resolve(false);
    const revision = plan?.revision;
    if (hold || sending.current || scope.current !== stamp || !snapshot?.current() || !plan?.waiting || !revision || err || requestUnavailable(plan) || linkedDeadline(plan) || workspaceHold(plan) ||
        leftOf(plan.shown?.until, Date.now()) === "now") return no;
    if ("go" in words) {
      const decision = planApproval(plan, words.outcome);
      if (!decision || decision.outcome_id !== words.outcome_id || decision.outcome !== words.outcome) return no;
    }
    sending.current = true;
    const authorizedAt = authority.current, readAt = ++turn.current;
    decisionFocus.current?.focus();
    setSnapshot(null); setLoading(true); setBusy(true); setSaid(null);
    const token = authToken(), hub = base(), from = location.hash;
    const same = (): boolean => alive.current && scope.current === stamp && token === authToken() && hub === base() && from === location.hash;
    const pin = plan.hub_request?.assignment?.workspace_sha256;
    const receiver = plan.hub_request?.assignment?.receiver_sha256;
    const members = plan.workspace_approval?.members;
    const check = receiver && members ? matchReceiverWorkspace({ receiver_sha256: receiver, members }, repo) :
      pin && members ? matchWriterWorkspace({ workspace_sha256: pin, members }, repo) : Promise.resolve();
    let taken = false;
    return check.then(() => {
      if (!same()) return null;
      if (authorizedAt !== authority.current || readAt !== turn.current)
        throw new Error("The goal was refreshed. Review the current plan before sending your decision.");
      return sendGoalPlan(id, repo, revision, words);
    }).then((r) => {
      if (!r) return;
      if ("go" in words) success.current = undefined; // the Hub took it: it must not come back to be sent again
      if (!same()) return;
      if ("go" in words && (words.outcome || words.outcome_id) &&
          (!r.outcome_id || !HASH.test(r.outcome_id) || (words.outcome_id && r.outcome_id !== words.outcome_id)))
        throw new Error("The Hub did not confirm the agreement. Review the current plan before sending again.");
      taken = true;
      setSaid({ t: `Sent. ${r.applies ?? ""}`.trim(), bad: false }); setSent((x) => [...x, about]); onSent?.(); told.current?.();
    }).catch((e: unknown) => { if (same()) setSaid({ t: actionFailure(e), bad: true }); })
      .finally(() => {
        sending.current = false;
        if (alive.current) { setSnapshot(null); setLoading(true); setBusy(false); }
        if (same()) again();
      }).then(() => taken);
  };
  const onRetain = async (decision: GoalPlanDecisionReadback): Promise<void> => {
    if (hold || sending.current || err || scope.current !== stamp || !snapshot?.current() || !plan || !planDecision(plan) || decision.state !== "pending_retention") return;
    const token = authToken(), hub = base(), from = location.hash;
    const same = () => alive.current && scope.current === stamp && token === authToken() && hub === base() && from === location.hash;
    const authorizedAt = authority.current, readAt = ++turn.current;
    const readback = async () => {
      const value = await getGoalPlan(id, repo);
      const current = value.program_id === id && requestKey(value.hub_request) === link ? planDecision(value) : null;
      return same() && current && decisionKey(current) === decisionKey(decision) ? current : null;
    };
    sending.current = true; decisionFocus.current?.focus(); setBusy(true); setSaid(null);
    try {
      const original = await readback();
      if (!original) throw new Error();
      if (original.state === "pending_retention") {
        if (authorizedAt !== authority.current || readAt !== turn.current) throw new Error();
        try { await retainGoalPlan(id, repo, original.revision, original.outcome_id); } catch { /* Bounded readback only. */ }
        if ((await readback())?.state !== "retained") throw new Error();
      }
      if (same()) { setSaid({ t: "The Hub confirmed the original approval receipt.", bad: false }); onSent?.(); }
    } catch {
      if (same()) setSaid({ t: "The original receipt is still unconfirmed. Refresh the plan and check Assigned work before continuing.", bad: true });
    } finally {
      sending.current = false;
      if (alive.current) { setSnapshot(null); setLoading(true); setBusy(false); }
      if (same()) again();
    }
  };
  const body = snapshot?.stamp === stamp && !snapshot.current() ? <section className="lk-sect" aria-label="The plan"><ErrorNote
    what="The Hub, account or open goal changed. Refresh the original goal before reviewing a plan."
    action={<Button onClick={() => { setSnapshot(null); setSaid(null); setSent([]); setLine(NO_DRAFT); told.current?.(); again(); }}>Refresh goal</Button>} /></section>
    : plan?.waiting && !plan.revision && !requestUnavailable(plan) && !workspaceHold(plan) ? <section className="lk-sect" aria-label="The plan"><ErrorNote
      what="The Hub did not provide a plan revision. Refresh before sending a decision." action={<Button onClick={again}>Refresh plan</Button>} /></section>
    : <PlanView key={JSON.stringify([plan?.revision ?? plan?.shown?.at ?? stamp, consentKey(plan)])} plan={plan} err={err}
      draft={line} onDraft={(change) => setLine((d) => ({ ...d, ...change }))}
      reach={plan ? <GoalReach id={id} repo={repo} stamp={`${stamp} ${plan.revision ?? ""}`} /> : undefined}
      loading={(loading || (!plan && !err)) && late} now={now} busy={busy} held={held} said={said} sent={sent} onSend={onSend}
      onRetain={decision => void onRetain(decision)} onRetry={() => {
        decisionFocus.current?.focus(); setSnapshot(null); setLoading(true); setErr(null); again();
      }} />;
  return <div ref={decisionFocus} role="group" aria-label="Plan decision" tabIndex={-1}>
    {busy ? <p role="status">Checking the plan decision.</p> : null}
    <KeptSuccess.Provider value={success}>{body}</KeptSuccess.Provider>
  </div>;
}
