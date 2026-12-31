// The preview calls, what there is to see of a run, and their shapes. New file: the calls of routes/preview.ts have no other owner.
// Every field a newer Hub adds is optional: an answer without it draws the sentence and the remarks.
import { authToken, base, failIfNotOk, sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface PreviewRow { id: string; address: string; state: string; by: string; at: string }
export interface PointRow { id: string; route: string; element: string; text: string; by: string; state: string; work: string | null; /** where a yes starts the work */ repo?: string; shown: string; /** the mark of the text shown, sent back with the yes */ seen?: string; expected: Expected | null; at: string }
export interface Running { id: string; address: string; by: string; at: string; data?: string | null; commit?: string | null; availability?: "reported" | "unconfirmed" | "superseded" }
export interface PreviewAnswer {
  previews?: PreviewRow[];
  points: PointRow[];
  say: string;
  can: { decide: boolean; open?: boolean; stop?: boolean; remark?: boolean };
  of?: { source: string; run: string; pr?: string | null } | null;
  running?: Running | null;
  starting?: boolean;
  failed?: { why: string } | null;
  ended?: { why: string } | null;
  open_say?: string | null;
  held_say?: string | null;
}
export interface SeenPicture { route: string; before?: string | null; after?: string | null }
export interface Reply { status?: number | null; body?: unknown }
export interface SeenAnswer { request: string; before?: Reply | null; after?: Reply | null; changed?: boolean }
export interface SeenLine { n: number; line: string; state: "shown" | "not_shown" | "not_runnable"; reason?: string | null; steps?: string[]; before?: string | null; after?: string | null; base?: string | null }
export interface Seen { say?: string; pictures?: SeenPicture[]; answers?: SeenAnswer[]; left?: string[]; lines?: SeenLine[]; cost?: string; browser?: string }
export const stateWord = (s: SeenLine["state"]): string => (s === "shown" ? "shown" : s === "not_shown" ? "not shown" : "could not be run");

export const PICTURE_SAY = "A picture shows what a page looked like. It is not what the label was given for.";

/** What the part says and which presses it offers. Pure, so it can be checked from fixed answers. */
export function seeWords(a: PreviewAnswer, seen: Seen | null): { only: string | null; lines: string[]; open: boolean; stop: boolean; note: string | null; starting: string | null } {
  if (a.of === null) return { only: "Nothing to see yet: the work has no finished run.", lines: [], open: false, stop: false, note: null, starting: null };
  const running = a.running ?? null, starting = !running && !!a.starting;
  const open = !running && !starting && !!a.can.open;
  const lines: string[] = [];
  if (starting) lines.push("Starting the change on the Hub's computer.");
  if (!running && !starting && a.failed) lines.push(a.failed.why);
  if (!running && !starting && a.ended) lines.push(a.ended.why);
  if (!running && !starting && !open && a.open_say) lines.push(a.open_say);
  if (a.held_say) lines.push(a.held_say);
  const shown = (seen?.pictures?.length ?? 0) + (seen?.answers?.length ?? 0) > 0 || (seen?.lines ?? []).some((l) => !!l.before || !!l.after);
  return { only: null, lines, open, stop: !!running && !!a.can.stop, note: shown ? PICTURE_SAY : null, starting: starting && a.can.stop ? a.previews?.find((p) => p.state === "starting")?.id ?? null : null };
}

const at = (id: string): string => `/v1/preview/points/${encodeURIComponent(id)}/decide`;
const seenPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/seen`;
export const getPreview = (work: string): Promise<PreviewAnswer> => hubGet<PreviewAnswer>(`/v1/preview?work=${encodeURIComponent(work)}`);
export const getSeen = (source: string, run: string): Promise<Seen> => hubGet<Seen>(seenPath(source, run));
/** A picture's bytes, fetched with the sign-in, as an object address. The caller gives it back with URL.revokeObjectURL. */
export async function pictureOf(source: string, run: string, name: string): Promise<string> {
  const t = authToken();
  const res = await fetch(`${base()}${seenPath(source, run)}/${name.split("/").map(encodeURIComponent).join("/")}`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  await failIfNotOk(res);
  return URL.createObjectURL(await res.blob());
}
export const openRunning = (work: string): Promise<{ say?: string }> => sendJson("PUT", "/v1/preview", { state: "wanted", work });
export const stopRunning = (id: string): Promise<{ say?: string }> => sendJson("PUT", "/v1/preview", { state: "down", id });
export const remark = (work: string, route: string, text: string): Promise<{ say?: string }> => sendJson("PUT", "/v1/preview/points", { work, route, text });
export const makeChange = (id: string, seen: string | undefined): Promise<{ say: string }> => sendJson("POST", at(id), { yes: true, shown: seen });
export const dropChange = (id: string): Promise<{ say: string }> => sendJson("POST", at(id), { drop: true });

/** The check of a run in the running app (routes/proof_page.ts). `say` is the one line to show; `can` empty means no button. */
export interface ProofRunView { can: ("start" | "stop")[]; state: "none" | "waiting" | "running" | "done" | "stopped" | "failed"; where: "here" | "runner" | null; say: string; cost: string | null; by: string | null; asked_at: string | null }
const proofRunPath = (source: string, run: string): string => `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/app-proof/run`;
export const getProofRun = (source: string, run: string): Promise<ProofRunView> => hubGet<ProofRunView>(proofRunPath(source, run));
export const startProofRun = (source: string, run: string): Promise<ProofRunView> => sendJson("POST", proofRunPath(source, run), {});
export const stopProofRun = (source: string, run: string): Promise<ProofRunView> => sendJson("DELETE", proofRunPath(source, run), {});
