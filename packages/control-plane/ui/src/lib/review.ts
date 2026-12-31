// The calls of the review road: its own file because api.ts and lib/model.ts belong to others and no lib file holds these calls.
import { get, sendJson } from "../api";

export type FileKind = "not_proven" | "protected" | "code" | "test" | "generated" | "moved";
export interface RoadFile { path: string; from: string | null; added: number; removed: number; kind: FileKind; why: string; promise: string | null; read: "read" | "changed" | "unread"; read_at: string | null }
export interface RoadFold { kind: "generated" | "moved"; files: number; added: number; removed: number; say: string }
export interface Road { work_id: string; here: boolean; base: string | null; head: string | null; files: RoadFile[]; folds: RoadFold[]; added: number | null; removed: number | null; say: string | null; code: string | null; since: { at: string; changed: number; say: string } | null; read: { n: number; of: number }; can_mark: true | string }
export interface RoadPatch { file: string; patch: { added: number; removed: number; lines: string[]; from: number; more: number } | null; since: { lines: string[] } | null; say: string | null; code: string | null }
export interface Remark { id: string; origin: "hub" | "host"; path: string; side: "+" | "-"; line_from: number | null; line_to: number | null; quote: string[]; words: string; by: string; at: string; state: "kept" | "sent" | "answered" | "moved"; run: { source: string; id: string } | null; answer: { say: string; at: string; lines: string[] } | null; replies: { by: string; words: string; at: string; loki: boolean }[]; resolved: boolean | null; url: string | null; /** a remark of the code host that Loki wrote */ loki?: boolean; /** the code host's id of the remark, kept here or not */ host_id?: string | null }
export interface Remarks { rows: Remark[]; kept: number; host: { read: boolean; say: string | null }; can_remark: true | string; can_send: true | string; verdict: { can: true | string; as: string | null; on: string | null; head: string | null; last: { verdict: "approve" | "changes"; at: string; head: string } | null; /** the pull request, for a person who cannot answer from here */ url: string | null } }
export interface DiffLine { n: number | string | null; sign: "+" | "-" | " "; text: string }

/** The unified patch lines of GET /v1/work/:id/diff?file= as numbered lines for the change view; file headers are dropped, a hunk head starts the count. */
export function patchLines(lines: readonly string[]): DiffLine[] {
  const out: DiffLine[] = [];
  let n = 0, hunk = false;
  for (const l of lines) {
    // "\ No newline at end of file" is a note about the line above, not a line of the file
    if (l.startsWith("\\")) continue;
    if (l.startsWith("@@")) { hunk = true; n = Number(/\+(\d+)/.exec(l)?.[1] ?? n); out.push({ n: null, sign: " ", text: l }); continue; }
    if (l.startsWith("diff --git ")) { hunk = false; continue; }
    // inside a hunk "--- x" is a removed line "-- x", not a file header
    if (!hunk && /^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(l)) continue;
    const sign = l.startsWith("+") ? "+" : l.startsWith("-") ? "-" : " ";
    out.push({ n: sign === "-" ? null : n, sign, text: l.slice(sign === " " && !l.startsWith(" ") ? 0 : 1) });
    if (sign !== "-") n++;
  }
  return out;
}

const at = (workId: string): string => `/v1/work/${encodeURIComponent(workId)}`;
export const getRoad = (workId: string): Promise<Road> => get<Road>(`${at(workId)}/diff`);
/** No `lines` parameter: the server picks how long a page is. */
export function getRoadPatch(workId: string, file: string, from?: number, since?: boolean): Promise<RoadPatch> {
  const q = [`file=${encodeURIComponent(file)}`];
  if (from !== undefined) q.push(`from=${encodeURIComponent(from)}`);
  if (since) q.push("since=1");
  return get<RoadPatch>(`${at(workId)}/diff?${q.join("&")}`);
}
export const markRead = (workId: string, body: ({ file: string } | { all: "generated" | "moved" }) & { read: boolean; head: string | null }): Promise<{ files: { path: string; read: "read" | "unread"; read_at: string | null }[] }> => sendJson("PUT", `${at(workId)}/read`, body);
export const getRemarks = (workId: string): Promise<Remarks> => get<Remarks>(`${at(workId)}/remarks`);
export const keepRemark = (workId: string, body: { file: string; side: "+" | "-"; from: number; to: number; words: string; host_id?: string; head?: string | null }): Promise<Remark> => sendJson("POST", `${at(workId)}/remarks`, body);
export const dropRemark = (workId: string, rid: string): Promise<{ ok: true }> => sendJson("DELETE", `${at(workId)}/remarks/${encodeURIComponent(rid)}`, {});
export const sendRemarks = (workId: string): Promise<{ sent: number; phase: string; text: string }> => sendJson("POST", `${at(workId)}/remarks/send`, {});
export const sendVerdict = (workId: string, body: { verdict: "approve" | "changes"; words: string; head: string }): Promise<{ ok: boolean; say: string; url: string | null }> => sendJson("POST", `${at(workId)}/verdict`, body);
