// The preview calls and their shape. New file: the calls of routes/preview.ts have no other owner.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface PreviewRow { id: string; address: string; state: string; by: string; at: string }
export interface PointRow { id: string; route: string; element: string; text: string; by: string; state: string; work: string | null; shown: string; expected: Expected | null; at: string }
export interface PreviewAnswer { previews: PreviewRow[]; points: PointRow[]; say: string; can: { decide: boolean } }

const at = (id: string): string => `/v1/preview/points/${encodeURIComponent(id)}/decide`;
const sha = async (s: string): Promise<string> => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, "0")).join("");
export const getPreview = (work: string): Promise<PreviewAnswer> => hubGet<PreviewAnswer>(`/v1/preview?work=${encodeURIComponent(work)}`);
export const makeChange = async (id: string, shown: string): Promise<{ say: string }> => sendJson("POST", at(id), { yes: true, shown: await sha(shown) });
export const dropChange = (id: string): Promise<{ say: string }> => sendJson("POST", at(id), { drop: true });
