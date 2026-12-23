// The preview calls and their shape. New file: the calls of routes/preview.ts have no other owner.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface PreviewRow { id: string; address: string; state: string; by: string; at: string }
export interface PointRow { id: string; route: string; element: string; text: string; by: string; state: string; work: string | null; /** where a yes starts the work */ repo?: string; shown: string; /** the mark of the text shown, sent back with the yes */ seen?: string; expected: Expected | null; at: string }
export interface PreviewAnswer { previews: PreviewRow[]; points: PointRow[]; say: string; can: { decide: boolean } }

const at = (id: string): string => `/v1/preview/points/${encodeURIComponent(id)}/decide`;
export const getPreview = (work: string): Promise<PreviewAnswer> => hubGet<PreviewAnswer>(`/v1/preview?work=${encodeURIComponent(work)}`);
export const makeChange = (id: string, seen: string | undefined): Promise<{ say: string }> => sendJson("POST", at(id), { yes: true, shown: seen });
export const dropChange = (id: string): Promise<{ say: string }> => sendJson("POST", at(id), { drop: true });
