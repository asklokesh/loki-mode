// The shape and calls of business signals and their proposals (server routes/signals.ts). New file: no lib module read a signal.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface Proposal { id: string; title: string; why: string; repo: string | null; signals: number; customers: number; sources: string[]; state: string; work: string | null; at: string }
export interface SignalRow { id: string; source: string; customer: string | null; text: string; at: string; mark: "stand-in" | "real" }
export interface ProposalsAnswer { proposals: Proposal[]; repos: string[]; recent: SignalRow[]; address: string; mark: "stand-in" | "real" | "not run"; say: string; can: { decide: boolean } }

export const getProposals = (): Promise<ProposalsAnswer> => hubGet<ProposalsAnswer>("/v1/proposals");
export const decideProposal = (id: string, body: { act: "accept" | "reject" | "withdraw"; repo?: string; yes?: boolean }): Promise<ProposalsAnswer> =>
  sendJson<ProposalsAnswer>("POST", `/v1/proposals/${encodeURIComponent(id)}/decide`, body);

export interface SignalSourceRow { id: string; kind: string; name: string; address: string; secret_ref: string | null; repo: string | null; label: string | null; last_test: string | null; mark: string; removed: boolean; check: string }
export interface SourcesAnswer { sources: SignalSourceRow[]; kinds: string[]; say: string; can: { change: boolean } }
export interface SourceBody { kind: string; name: string; secret_ref: string; repo?: string; label?: string }

export const getSources = (): Promise<SourcesAnswer> => hubGet<SourcesAnswer>("/v1/signals/sources");
export const putSource = (body: SourceBody): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("PUT", "/v1/signals/sources", body);
export const removeSource = (id: string): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("DELETE", `/v1/signals/sources/${encodeURIComponent(id)}`, {});
export const testSource = (id: string): Promise<SourcesAnswer> => sendJson<SourcesAnswer>("POST", `/v1/signals/sources/${encodeURIComponent(id)}/test`, {});
