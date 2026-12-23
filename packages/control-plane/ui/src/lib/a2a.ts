// The calls of the A2A door (server routes/a2a.ts). New file: one feature's calls, as lib/ship.ts.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface A2aAnswer { card_address: string; tasks: { id: string; caller: string; text: string; state: string; work: string | null; at: string }[]; say: string; can: { cancel: boolean } }

export const getA2aTasks = (): Promise<A2aAnswer> => hubGet("/v1/a2a/tasks");
export async function cancelA2aTask(id: string): Promise<void> {
  const r = await sendJson<{ error?: { message?: string } }>("POST", "/v1/a2a", { jsonrpc: "2.0", id: 1, method: "CancelTask", params: { id } });
  if (r.error) throw new Error(r.error.message ?? "The task could not be cancelled.");
}
