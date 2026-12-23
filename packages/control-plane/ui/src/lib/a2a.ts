// The calls of the A2A door (server routes/a2a.ts). New file: one feature's calls, as lib/ship.ts.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface A2aAnswer { card_address: string; card_mark: string; tasks: { id: string; caller: string; text: string; state: string; work: string | null; at: string }[]; callers: { caller: string; limit_usd: string; spent_usd: string; removed: boolean }[]; say: string; can: { cancel: boolean; change: boolean } }

export const getA2aTasks = (): Promise<A2aAnswer> => hubGet("/v1/a2a/tasks");
export async function cancelA2aTask(id: string): Promise<void> {
  const r = await sendJson<{ error?: { message?: string } }>("POST", "/v1/a2a", { jsonrpc: "2.0", id: 1, method: "CancelTask", params: { id } });
  if (r.error) throw new Error(r.error.message ?? "The task could not be cancelled.");
}
export const putA2aCaller = (caller: string, limit_usd: string): Promise<unknown> => sendJson("PUT", "/v1/a2a/callers", { caller, limit_usd });
export const removeA2aCaller = (caller: string): Promise<unknown> => sendJson("DELETE", `/v1/a2a/callers/${encodeURIComponent(caller)}`, {});
