// The footprint call and its shape. New file: the call of routes/footprint.ts has no other owner.
import { hubGet } from "./pages";

export interface WaitingRow { item: string; repo: string; title: string; behind: string | null; shared: string[]; files: string[] }
export interface WaitingAnswer { rows: WaitingRow[]; on: boolean; say: string }

export const getWaiting = (repo?: string): Promise<WaitingAnswer> => hubGet<WaitingAnswer>(`/v1/footprints${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`);
