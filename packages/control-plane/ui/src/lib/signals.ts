// The shape and calls of business signals and their proposals (server routes/signals.ts). New file: no lib module read a signal.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface Proposal { id: string; title: string; why: string; repo: string | null; signals: number; customers: number; sources: string[]; state: string; work: string | null; at: string }
export interface SignalRow { id: string; source: string; customer: string | null; text: string; at: string; mark: "stand-in" | "real" }
export interface ProposalsAnswer { proposals: Proposal[]; repos: string[]; recent: SignalRow[]; address: string; mark: "stand-in" | "real" | "not run"; say: string; can: { decide: boolean }; /** accept without yes: the text a start hands over, and its mark */ brief?: string; seen?: string }

export const getProposals = (): Promise<ProposalsAnswer> => hubGet<ProposalsAnswer>("/v1/proposals");
export const decideProposal = (id: string, body: { act: "accept" | "reject" | "withdraw"; repo?: string; yes?: boolean; seen?: string }): Promise<ProposalsAnswer> =>
  sendJson<ProposalsAnswer>("POST", `/v1/proposals/${encodeURIComponent(id)}/decide`, body);
