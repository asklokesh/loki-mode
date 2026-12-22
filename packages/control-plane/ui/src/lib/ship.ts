// The four calls that decide a deploy and undo a change from the pages (server routes/ship.ts and routes/undo.ts). New file: api.ts holds reads and
// the generic senders; these four are one feature. Each returns the answer or throws HttpError, whose message is the command's own sentence.
import { sendJson } from "../api";

export interface DecideBody { repo: string; target: string; environment: string; reason: string; /** production rollback only: the environment's name, typed */ confirm?: string }
export interface UndoPlanOf { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string }

export const acceptDeploy = (b: DecideBody): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/accept", b);
export const rollBackDeploy = (b: DecideBody): Promise<{ ok: true; say: string }> => sendJson("POST", "/v1/ship/rollback", b);
const runPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/undo`;
export const planUndo = (source: string, run: string): Promise<{ plan: UndoPlanOf }> => sendJson("POST", runPath(source, run), {});
export const applyUndo = (source: string, run: string): Promise<{ ok: true; say: string }> => sendJson("POST", runPath(source, run), { apply: true });
