// What every connector shares: the shape of a reading, the answer "this account may not read it", and the Atlassian site Jira and Confluence live on.
// A connector (connect_github.ts, connect_tracker.ts, connect_documents.ts) reads the items of one place and, with the place's own permission calls, who
// can read them. When a system will not say who else can read something, only the account that just read it can: rights are never widened by a guess.
import type { FetchFn } from "../features/tracker_intake.ts";
import type { ItemIn } from "./store.ts";

export interface Reading {
  readers: string[];
  items: ItemIn[];
  /** The accounts the sign-in that read this proved to be ours. */
  mine: string[];
  commit: string | null;
  /** Only what changed since the last read. */
  partial?: boolean;
  /** What a person should know: a permission call the system refused, for example. */
  note: string | null;
}
/** The place answered that this account cannot read it any more: nobody here may, from now on. */
export class NoAccess extends Error {}

export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
export const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
export const text = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
export const iso = (v: unknown): string => {
  const t = Date.parse(text(v));
  return Number.isNaN(t) ? new Date(0).toISOString() : new Date(t).toISOString();
};

export const PAGE = 100;
export const MAX_PAGES = 500;

export interface Site {
  base: string;
  get: (path: string) => Promise<{ ok: true; body: Obj } | { ok: false; status: number }>;
  need: (path: string, what: string) => Promise<Obj>;
}
/** The Atlassian site of the Jira intake: the same address, account and token. */
export function atlassian(f: FetchFn, env: NodeJS.ProcessEnv): Site {
  const wanted = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"].filter((n) => !env[n]);
  if (wanted.length > 0) throw new Error(`${wanted.join(", ")} ${wanted.length === 1 ? "is" : "are"} not set; the Atlassian sources use the settings of the Jira intake`);
  const base = env["JIRA_BASE_URL"]!.replace(/\/+$/, "");
  const headers = { Authorization: `Basic ${Buffer.from(`${env["JIRA_EMAIL"]}:${env["JIRA_API_TOKEN"]}`).toString("base64")}`, Accept: "application/json" };
  const get: Site["get"] = async (path) => {
    const r = await f(`${base}${path}`, { headers });
    if (!r.ok) return { ok: false, status: r.status };
    const body = (await r.json()) as unknown;
    return { ok: true, body: Array.isArray(body) ? { values: body } : obj(body) };
  };
  return {
    base,
    get,
    need: async (path, what) => {
      const r = await get(path);
      if (r.ok) return r.body;
      if (r.status === 401 || r.status === 403 || r.status === 404) throw new NoAccess(`${what} cannot be read by this account (HTTP ${r.status})`);
      throw new Error(`${what} did not answer (HTTP ${r.status})`);
    },
  };
}
