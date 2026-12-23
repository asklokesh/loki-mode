// Imported scanner findings: the shape and calls of routes/holes.ts for FindingsImported. New file: lib/pages.ts carries no holes shapes and belongs to no one feature.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface ImportedRow { key: string; repo: string; tool: string; rule: string; file: string; line: number | null; severity: string; text: string; state: string; first_seen: string; last_seen: string; work: string | null }
export interface ImportedAnswer { rows: ImportedRow[]; counts: Record<string, number>; say: string; can: { fix: boolean; drop: boolean } }

export const getImported = (repo?: string): Promise<ImportedAnswer> => hubGet<ImportedAnswer>(`/v1/holes/imported${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`);
/** The expected cost, from the check every start uses. A check that cannot answer is said, never shown as free. */
export const expectedCost = (repo: string, n: number): Promise<string> =>
  sendJson<{ output?: string }>("POST", "/v1/start/check", { target: `Fix ${n} scanner findings`, repo })
    .then((r) => `${repo}: ${r.output?.trim() || "no expected cost was given."}`)
    .catch((e: unknown) => `${repo}: no expected cost could be shown (${(e as Error).message}).`);
export const fixImported = (keys: string[]): Promise<{ say: string; ok: boolean }> => sendJson("POST", "/v1/holes/imported/fix", { keys, yes: true });
export const setImportedState = (key: string, state: "dropped" | "open"): Promise<{ say: string }> => sendJson("POST", "/v1/holes/imported/state", { key, state });
