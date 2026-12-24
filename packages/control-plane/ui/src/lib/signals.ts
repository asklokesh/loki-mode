// The shape and calls of business signals and their proposals (server routes/signals.ts). New file: no lib module read a signal.
import { sendJson, type PartMark } from "../api";
import { hubGet } from "./pages";

export interface Proposal { id: string; title: string; why: string; repo: string | null; signals: number; customers: number; sources: string[]; state: string; /** how the accepted work ended; null while it runs */ end: string | null; work: string | null; work_run?: string | null; at: string }
export interface SignalRow { id: string; source: string; customer: string | null; text: string; at: string; mark: Exclude<PartMark, "not run"> }
export interface ProposalsAnswer { proposals: Proposal[]; repos: string[]; recent: SignalRow[]; address: string; mark: PartMark; say: string; can: { decide: boolean }; /** accept without yes: the text a start hands over, its mark and its expected cost */ brief?: string; seen?: string; expected?: string }

export const getProposals = (): Promise<ProposalsAnswer> => hubGet<ProposalsAnswer>("/v1/proposals");
export const decideProposal = (id: string, body: { act: "accept" | "reject" | "withdraw"; repo?: string; yes?: boolean; seen?: string }): Promise<ProposalsAnswer> =>
  sendJson<ProposalsAnswer>("POST", `/v1/proposals/${encodeURIComponent(id)}/decide`, body);

export interface SignalSourceRow { id: string; kind: string; name: string; address: string; secret_ref: string | null; secret_from: string; repo: string | null; label: string | null; last_test: string | null; mark: string; removed: boolean; check: string }
export interface SourcesAnswer { sources: SignalSourceRow[]; kinds: string[]; say: string; can: { change: boolean; add: boolean } }
export interface SourceBody { kind: string; name: string; secret_ref?: string; secret?: string; repo?: string; label?: string }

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
