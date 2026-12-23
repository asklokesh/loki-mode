// The shape and calls of business signals and their proposals (server routes/signals.ts). New file: no lib module read a signal.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface Proposal { id: string; title: string; why: string; repo: string | null; signals: number; customers: number; sources: string[]; state: string; work: string | null; work_run?: string | null; at: string }
export interface SignalRow { id: string; source: string; customer: string | null; text: string; at: string; mark: "stand-in" | "real" }
export interface ProposalsAnswer { proposals: Proposal[]; repos: string[]; recent: SignalRow[]; address: string; mark: "stand-in" | "real" | "not run"; say: string; can: { decide: boolean }; /** accept without yes: the text a start hands over, its mark and its expected cost */ brief?: string; seen?: string; expected?: string }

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
