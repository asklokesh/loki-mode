// The shape and calls of business signals and their proposals (server routes/signals.ts). New file: no lib module read a signal.
// A proposal may be an incident: the server sends its story, likely cause and choices, and a press posts the choice's own path and body.
import { sendJson, type PartMark } from "../api";
import { hubGet } from "./pages";

export type SignalKind = "error" | "alert" | "slow" | "complaint";
export interface CauseChange { change: string; title: string; pr_url: string; run_id: string | null; state: string; live_at: string | null; undo_step: number | null }
export interface Cause { build: string | null; live_at: string | null; target: string | null; named_by: "release" | "time" | "deployment" | null; changes: CauseChange[]; evidence: string[]; say: string }
export interface IncidentChoice { id: "take_back" | "repair"; label: string; does: string; path: string; body: Record<string, unknown>; confirm: string | null; instead: string | null }
export interface IncidentStep { id: "reported" | "cause" | "fix" | "case" | "review" | "live" | "recovered"; state: "done" | "waiting" | "failed" | "unknown"; say: string; at: string | null; by: string | null; link: string | null }
export interface Incident { steps?: IncidentStep[]; kind: SignalKind; first_at: string; story: string; cause: Cause; choices: IncidentChoice[]; well: { state: "well" | "not yet" | "not measured"; say: string }; again: boolean }

export interface Feedback {
  incident: string; release: string; team: string; example: string;
  card_sha256: string; decided_at: string | null; can_review: boolean; can_withdraw: boolean;
  first_decision?: { state: string; at: string | null; work: string | null }; last_unstarted?: boolean;
}
export interface Proposal { kind?: "feedback"; feedback?: Feedback | null; work_source?: string | null; incident?: Incident | null; id: string; title: string; why: string; repo: string | null; signals: number; customers: number; sources: string[]; state: string; /** how the accepted work ended; null while it runs */ end: string | null; work: string | null; work_run?: string | null; at: string }
/** The only way an incident press leaves the page: the server's own path and body. */
export const pressChoice = <T,>(c: Pick<IncidentChoice, "path" | "body">, more: Record<string, unknown> = {}): Promise<T> => sendJson<T>("POST", c.path, { ...c.body, ...more });
export interface SignalRow { id: string; source: string; customer: string | null; text: string; at: string; mark: Exclude<PartMark, "not run"> }
export interface ProposalsAnswer { proposals: Proposal[]; repos: string[]; recent: SignalRow[]; /** every signal kept; recent holds the newest of them */ recent_total?: number; address: string; mark: PartMark; say: string; can: { decide: boolean }; /** accept without yes: the text a start hands over, its mark and its expected cost */ brief?: string; seen?: string; expected?: string }

export const getProposals = (): Promise<ProposalsAnswer> => hubGet<ProposalsAnswer>("/v1/proposals", { fresh: true });
export const decideProposal = (id: string, body: { act: "accept" | "reject" | "withdraw"; repo?: string; yes?: boolean; seen?: string; card?: string }): Promise<ProposalsAnswer> =>
  sendJson<ProposalsAnswer>("POST", `/v1/proposals/${encodeURIComponent(id)}/decide`, body);

export interface FeedbackEvidence {
  code: string; customer: "confirmed" | "unconfirmed"; observed_at?: string; expires_at?: string; observation_sha256?: string;
  prior_attachment_at?: string;
  proposal_id: string; work_id: string | null; card_sha256: string;
  origin?: { incident: string; release: string; deployment: string; repo_key: string; environment: string };
  offer?: { binding: string; boundary_sha256: string; deployment: string; environment: "preview" | "staging";
    sender: string; receiver: string; expected_operations_sha256: string; expected_outcomes_sha256: string };
}
export const getFeedbackEvidence = (id: string): Promise<FeedbackEvidence> =>
  hubGet<FeedbackEvidence>(`/v1/proposals?evidence=${encodeURIComponent(id)}`, { fresh: true });
export const pinFeedbackEvidence = (id: string, act: "pin_outcome" | "record_outcome", seen: string, card: string): Promise<FeedbackEvidence> =>
  sendJson<FeedbackEvidence>("POST", `/v1/proposals/${encodeURIComponent(id)}/decide`, { act, seen, card });

export interface SignalSourceRow { id: string; kind: string; name: string; address: string; secret_ref: string | null; secret_from: string; repo: string | null; label: string | null; last_test: string | null; mark: string; removed: boolean; check: string; rule?: string | null; last_at?: string | null }
export interface SourcesAnswer { sources: SignalSourceRow[]; kinds: string[]; say: string; can: { change: boolean; add: boolean } }
export interface SourceBody { kind: string; name: string; secret_ref?: string; secret?: string; repo?: string; label?: string; rule?: string }

export const getSources = (): Promise<SourcesAnswer> => hubGet<SourcesAnswer>("/v1/signals/sources");
export const putSource = (body: SourceBody): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("PUT", "/v1/signals/sources", body);
export const removeSource = (id: string): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("DELETE", `/v1/signals/sources/${encodeURIComponent(id)}`, {});
export const testSource = (id: string): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("POST", `/v1/signals/sources/${encodeURIComponent(id)}/test`, {});
export const forgetSourceSecret = (id: string): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("DELETE", `/v1/signals/sources/${encodeURIComponent(id)}?forget=1`, {});

// A read-only look before a yes (server routes/looks.ts).
export type LookKind = "proposal" | "finding";
export interface Look { id: string; commit: string; state: "running" | "done" | "failed"; answer: string | null; why: string | null; usd: number | null; by: string; at: string }
type Looks = { looks: Record<string, Look> };
const waiting: Partial<Record<LookKind, { ids: Set<string>; answer: Promise<Looks> }>> = {};
/** The newest look of one row. Rows that ask in the same moment share one read. */
export function getLook(kind: LookKind, id: string): Promise<Look | null> {
  let w = waiting[kind];
  if (!w || w.ids.size >= 50) {
    const ids = new Set<string>();
    const answer = Promise.resolve().then(() => {
      if (waiting[kind]?.ids === ids) delete waiting[kind];
      return hubGet<Looks>(`/v1/looks?kind=${kind}${[...ids].map((x) => `&id=${encodeURIComponent(x)}`).join("")}`);
    });
    w = waiting[kind] = { ids, answer };
  }
  w.ids.add(id);
  return w.answer.then((r) => r.looks[id] ?? null);
}
export const startLook = (kind: LookKind, id: string): Promise<{ look: Look }> => sendJson<{ look: Look }>("POST", "/v1/looks", { kind, id });
