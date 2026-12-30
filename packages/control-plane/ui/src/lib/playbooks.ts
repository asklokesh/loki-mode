// The playbook calls and their shape. New file: the calls of routes/playbooks.ts have no other owner.
import { sendJson } from "../api";
import { getExpected } from "./expected";
import { hubGet } from "./pages";

export interface PlaybookRow { id: string; name: string; by: string; from_run: string | null; at: string; runs: number; removed: boolean; body: string }
export interface PlaybooksAnswer { playbooks: PlaybookRow[]; say: string; can: { write: boolean; run: boolean }; start_receipts?: boolean }

const at = (id: string): string => `/v1/playbooks/${encodeURIComponent(id)}`;
export const getPlaybooks = (): Promise<PlaybooksAnswer> => hubGet<PlaybooksAnswer>("/v1/playbooks");
export const writePlaybook = (name: string, body: string): Promise<PlaybooksAnswer> => sendJson("PUT", "/v1/playbooks", { name, body });
export const savePlaybook = (name: string, sourceId: string, runId: string): Promise<PlaybooksAnswer> => sendJson("PUT", "/v1/playbooks", { name, from: { source_id: sourceId, run_id: runId } });
export const removePlaybook = (id: string): Promise<PlaybooksAnswer> => sendJson("DELETE", at(id), {});
export const restorePlaybook = (id: string): Promise<PlaybooksAnswer> => sendJson("POST", `${at(id)}/restore`, {});
export const expectedCost = (repo: string, goal: string): Promise<{ output: string }> => getExpected(repo, goal).then((r) => ({ output: r.say }));
export const runPlaybook = (id: string, repo: string, goal: string, requestId?: string): Promise<{ say: string; item_id: string }> =>
  sendJson("POST", `${at(id)}/run`, { repo, goal, yes: true, ...(requestId ? { request_id: requestId } : {}) });
