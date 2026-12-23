// The Hub calls of the product book. New file: no library file owns the book.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface BookAnswer {
  repo: string;
  sections: { id: string; title: string; text: string; sources: { path: string; symbol: string }[]; made_at: string }[];
  edits: { id: string; section: string; text: string; state: string; by: string; at: string; work: string | null }[];
  say: string;
  can: { make: boolean; edit: boolean; start: boolean };
}
export const getBook = (repo: string): Promise<BookAnswer> => hubGet(`/v1/book?repo=${encodeURIComponent(repo)}`);
export const makeBook = (repo: string): Promise<BookAnswer> => sendJson("POST", "/v1/book/make", { repo });
export const editSection = (repo: string, id: string, text: string): Promise<BookAnswer> => sendJson("PUT", `/v1/book/sections/${encodeURIComponent(id)}`, { repo, text });
/** Without yes nothing starts, and a start answers with the brief whose expected cost is shown first. */
export const decideEdit = (id: string, act: "start" | "drop", yes = false): Promise<BookAnswer & { brief?: string }> => sendJson("POST", `/v1/book/edits/${encodeURIComponent(id)}/decide`, { act, ...(yes ? { yes: true } : {}) });
