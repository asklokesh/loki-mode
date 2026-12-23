// The one UI call for the expected cost and time (routes/expected.ts). New file: no lib owns this route.
import { hubGet } from "./pages";

export interface Expected { usd: [number, number] | null; minutes: [number, number] | null; basis: "runs here" | "runs in the organization" | "size and price table" | "none"; runs: number; assumptions: string[]; rough: boolean; text: string }
export const getExpected = (repo: string, text: string): Promise<{ expected: Expected; say: string }> => hubGet<{ expected: Expected; say: string }>(`/v1/expected?repo=${encodeURIComponent(repo)}&text=${encodeURIComponent(text)}`);
