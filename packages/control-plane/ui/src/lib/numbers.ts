// The shapes and calls of the numbers parts (GET and PUT /v1/numbers, server/routes/numbers.ts). New file: no lib holds a watched number.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface NumbersAnswer {
  sources: { id: string; name: string; address: string; key_ref: string | null; last_test: string | null }[];
  watched: { id: string; repo: string | null; work: string | null; query: string; state: string; before: number | null; after: number | null; line: string; at: string; live: boolean; reads_at: string | null; every_change?: boolean }[];
  on: boolean; say: string; can: { source: boolean; watch: boolean }; mark: "stand-in" | "real" | "not run";
}

export const getNumbers = (repo?: string): Promise<NumbersAnswer> => hubGet(`/v1/numbers${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`);
export const saveNumberSource = (b: { name: string; address: string; key_ref: string | null }): Promise<NumbersAnswer> => sendJson("PUT", "/v1/numbers/sources", b);
export const testNumberSource = (id: string): Promise<NumbersAnswer> => sendJson("POST", `/v1/numbers/sources/${encodeURIComponent(id)}/test`, {});
export const watchNumber = (b: { source: string; repo: string; query: string; window_min: number; live_at?: string; every_change?: boolean }): Promise<NumbersAnswer> => sendJson("PUT", "/v1/numbers", b);
export const readNumber = (id: string, repo?: string, live_at?: string): Promise<NumbersAnswer> => sendJson("POST", `/v1/numbers/${encodeURIComponent(id)}/read${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`, live_at ? { live_at } : {});
export const setEveryChange = (id: string, on: boolean, repo?: string): Promise<NumbersAnswer> => sendJson("POST", `/v1/numbers/${encodeURIComponent(id)}/every${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`, { on });
