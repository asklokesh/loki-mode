// The Control Plane data tools: read-only GETs over the Hub's own read API (runs, events, artifacts, stats, cost, repositories). Nothing here writes to
// disk or starts a process, and no result or error carries the Hub address or the token: the connection comes from the server's environment
// (LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN, else this person's own token file when the address is the Hub they started on this machine, util/credential_env.ts)
// and every result passes through scrub() before it leaves this module. Run, event and artifact text is untrusted data.
import { hubToken, hubUrl } from "../util/credential_env.ts";
import { type ToolDef } from "./contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Mirrors the Hub's artifact allowlist (routes/artifacts.ts NAME).
const ARTIFACT = /^(?:issue\.json|plan\.json|receipt\.json|receipt\.md|report\.md|task\.md|diff\.patch|evidence\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png)$/;
const GROUP = /^[a-z_]{1,24}(,[a-z_]{1,24}){0,4}$/;
const VERDICT = /^[A-Za-z_ ()-]{1,64}$/;
const BEARER = /Bearer\s+\S+/gi;
const DROP_KEYS = new Set(["realpath", "repo_path", "token", "control_url"]);
export type Transport = (path: string, query: Record<string, string>) => Promise<{
  status: number;
  body: Uint8Array;
}>;
// ok:false makes the result an error whatever else the refusal carries
const err = (msg: string, code = "", hint = ""): Rec => ({ ok: false, error: msg, ...(code ? { code } : {}), ...(hint ? { hint } : {}) });

/** Remove the Hub address, the token, bearer strings and path-like keys from any result. */
export function scrub(value: unknown, baseUrl = "", token = ""): unknown {
  const fix = (s: string): string => {
    let o = s;
    if (token)
      o = o.split(token).join("[redacted]");
    if (baseUrl) {
      o = o.split(baseUrl).join("[cp]");
      try {
        const host = new URL(baseUrl).host;
        if (host)
          o = o.split(host).join("[cp]");
      }
      catch { /* not a URL: nothing more to hide */ }
    }
    return o.replace(BEARER, "Bearer [redacted]");
  };
  if (typeof value === "string")
    return fix(value);
  if (Array.isArray(value))
    return value.map((v) => scrub(v, baseUrl, token));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value as Rec).filter(([k]) => !DROP_KEYS.has(k)).map(([k, v]) => [k, scrub(v, baseUrl, token)]));
  return value;
}

/** GET-only client. `transport` is injectable so tests never touch a network. */
export class CpClient {
  baseUrl: string;
  token: string;
  configured: boolean;
  private transport: Transport | undefined;
  constructor(o: {
    transport?: Transport;
    baseUrl?: string;
    token?: string;
    env?: NodeJS.ProcessEnv;
  } = {}) {
    const env = o.env ?? process.env;
    const raw = (env["LOKI_CONTROL_URL"] ?? "").trim().replace(/\/+$/, "");
    this.baseUrl = o.baseUrl ?? (raw ? hubUrl(env, raw) : "");
    this.token = o.token ?? (env["LOKI_E10_STAGE"] ? env["LOKI_AGENT_TOKEN"] ?? "" : this.baseUrl ? hubToken(env, this.baseUrl) ?? "" : ""); // started by a build session: that session's own rights, never the person's
    this.transport = o.transport;
    this.configured = Boolean(o.transport) || Boolean(this.baseUrl);
  }
  private async defaultTransport(path: string, query: Record<string, string>): Promise<{
    status: number;
    body: Uint8Array;
  }> {
    const u = new URL(this.baseUrl + path);
    if (u.protocol !== "http:" && u.protocol !== "https:")
      throw new Error("bad url");
    for (const [k, v] of Object.entries(query))
      u.searchParams.set(k, v);
    // A redirect could carry the bearer token to another host; never follow one.
    const r = await fetch(u, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json, text/plain", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) } });
    const buf = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, body: buf.length > MAX_BODY_BYTES + 1 ? buf.subarray(0, MAX_BODY_BYTES + 1) : buf };
  }
  async get(path: string, query: Record<string, string> = {}, raw = false): Promise<Rec> {
    if (!this.configured)
      return err("control plane is not configured for this MCP server", "not_configured", "Set LOKI_CONTROL_URL to your Hub's address in this MCP server's environment, then restart the server.");
    let status: number;
    let body: Uint8Array;
    try {
      ({ status, body } = await (this.transport ?? ((p, q) => this.defaultTransport(p, q)))(path, { ...query }));
    }
    catch {
      return err("control plane request failed", "hub_unreachable", "The Hub did not answer. Start it (loki control serve) or check LOKI_CONTROL_URL, then retry.");
    } // exception text carries the URL; never forward it
    if (body.length > MAX_BODY_BYTES)
      return err("response too large");
    const text = new TextDecoder("utf-8").decode(body);
    if (raw && status === 200)
      return { content: text };
    let data: unknown;
    try {
      data = JSON.parse(text);
    }
    catch {
      return err(raw ? (status === 404 ? "artifact not found" : `request failed (${status})`) : `unreadable response (${status})`);
    }
    if (status !== 200) {
      // the Hub's own refusal: its sentence, and the code and state that say what may be done about it
      const d = data && typeof data === "object" ? (data as Rec) : {};
      const m = d["error"];
      const hint = status === 401 ? "The Hub refused this sign-in. Set LOKI_CONTROL_TOKEN to a current token, or run loki dashboard connect again."
        : typeof d["state"] === "string" ? `State on the Hub: ${d["state"]}` : "";
      return { ...err(typeof m === "string" ? m : `request failed (${status})`, "", hint), ...Object.fromEntries(["code", "state"].filter((k) => typeof d[k] === "string").map((k) => [k, d[k]])) };
    }
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Rec) : { data };
  }
}

const out = (c: CpClient, v: unknown): Rec => scrub(v, c.baseUrl, c.token) as Rec;
const idsOk = (...ids: unknown[]): boolean => ids.every((i) => typeof i === "string" && ID.test(i) && !i.includes(".."));
const isoOk = (s: unknown): boolean => s === undefined || s === null || s === "" || (typeof s === "string" && /^\d{4}-\d{2}-\d{2}/.test(s) && s.length <= 40);
const intOk = (v: unknown, lo: number, hi: number): boolean => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

export async function runsSearch(c: CpClient, o: {
  verdict?: string;
  repo?: string;
  since?: string;
  until?: string;
  group_id?: string;
  limit?: number;
  cursor?: string;
}): Promise<Rec> {
  const { verdict = "", repo = "", since = "", until = "", group_id = "", limit = 50, cursor = "" } = o;
  if (!isoOk(since) || !isoOk(until))
    return err("since and until must be ISO dates");
  if (!intOk(limit, 1, 200))
    return err("limit must be 1..200");
  if (verdict && !VERDICT.test(verdict))
    return err("invalid verdict");
  if (cursor && !/^\d{1,9}$/.test(cursor))
    return err("invalid cursor");
  const q: Record<string, string> = { verdict, repo: repo.slice(0, 200), since, until, group_id: group_id.slice(0, 128), cursor, limit: String(limit) };
  return out(c, await c.get("/v1/runs", Object.fromEntries(Object.entries(q).filter(([, v]) => v))));
}

const runRead = async (c: CpClient, sourceId: string, runId: string): Promise<Rec> => idsOk(sourceId, runId) ? out(c, await c.get(`/v1/runs/${sourceId}/${runId}`)) : err("invalid source_id or run_id");

/** The run's piece of work as the Hub's pages read it: a hold, its reason, what may be done and whose turn it is are there and not on the run. A read that
 *  fails is said with the Hub's reason, so a missing hold never reads as no hold. */
async function workOf(c: CpClient, sourceId: string, runId: string): Promise<Rec> {
  const d = await c.get(`/v1/work/${encodeURIComponent(`run:${sourceId}/${runId}`)}`);
  const w = d["work"] as Rec | undefined;
  if (!w)
    return { work_unread: typeof d["error"] === "string" ? d["error"] : "the Hub did not answer with this run's piece of work" };
  const lines = (w["lines"] ?? {}) as Rec;
  return { work: { ...Object.fromEntries(["id", "label", "reason", "bucket", "waiting", "queue", "trust"].map((k) => [k, w[k] ?? null])), next: lines["next"] ?? null, who: lines["who"] ?? null, command: lines["command"] ?? null,
    latest_run: w["latest"] ? { source_id: w["latest"]["source_id"] ?? null, run_id: w["latest"]["run_id"] ?? null } : null } };
}

export async function runGet(c: CpClient, sourceId: string, runId: string): Promise<Rec> {
  const run = await runRead(c, sourceId, runId);
  return "error" in run ? run : out(c, { ...run, ...(await workOf(c, sourceId, runId)) });
}

export async function runEvents(c: CpClient, sourceId: string, runId: string, after = -1, limit = 200): Promise<Rec> {
  if (!idsOk(sourceId, runId))
    return err("invalid source_id or run_id");
  if (!intOk(after, -1, 10 ** 15))
    return err("after must be a non-negative integer");
  if (!intOk(limit, 1, 1000))
    return err("limit must be 1..1000");
  const q: Record<string, string> = { limit: String(limit) };
  if (after >= 0)
    q["after"] = String(after);
  return out(c, await c.get(`/v1/runs/${sourceId}/${runId}/events`, q));
}

/** One allowlisted artifact. Refused before any request when it is off the allowlist. */
export async function runArtifact(c: CpClient, sourceId: string, runId: string, name: string): Promise<Rec> {
  if (!idsOk(sourceId, runId))
    return err("invalid source_id or run_id");
  if (typeof name !== "string" || !ARTIFACT.test(name))
    return err("artifact is not on the allowlist");
  if (name.endsWith(".png"))
    return err("binary artifacts are not readable through this tool");
  const r = await c.get(`/v1/runs/${sourceId}/${runId}/artifact/${name.split("/").map(encodeURIComponent).join("/")}`, {}, true);
  return "error" in r ? out(c, r) : out(c, { name, content: r["content"] });
}

/** Two runs side by side (the Hub has no compare route): ids, verdicts, costs, delta b minus a. */
export async function runsCompare(c: CpClient, sa: string, ra: string, sb: string, rb: string): Promise<Rec> {
  const keep = ["source_id", "run_id", "origin_repo", "effective_verdict", "lowered", "display_label", "display_reason", "holds", "status", "provider", "model", "cost_usd", "partial_usd", "input_tokens", "output_tokens", "wall_s", "pr_url", "tampered"];
  const rows: Rec[] = [];
  for (const [s, r] of [[sa, ra], [sb, rb]] as const) {
    const d = await runRead(c, s, r);
    if ("error" in d)
      return out(c, { ...d, error: `${s}/${r}: ${d["error"]}` });
    rows.push(Object.fromEntries(keep.map((k) => [k, d[k] ?? null])));
  }
  const num = (x: unknown): x is number => typeof x === "number";
  const [a, b] = [rows[0]!["cost_usd"], rows[1]!["cost_usd"]];
  return out(c, { runs: rows, cost_delta_usd: num(a) && num(b) ? Math.round((b - a) * 1e6) / 1e6 : null });
}

export async function cpStats(c: CpClient, since = ""): Promise<Rec> {
  if (!isoOk(since))
    return err("since must be an ISO date");
  return out(c, await c.get("/v1/stats", since ? { since } : {}));
}

export async function cpCost(c: CpClient, group = "day", since = ""): Promise<Rec> {
  if (!GROUP.test(group || ""))
    return err("invalid group");
  if (!isoOk(since))
    return err("since must be an ISO date");
  return out(c, await c.get("/v1/stats/cost", since ? { group, since } : { group }));
}

/** Display names only, never paths. */
export async function reposList(c: CpClient): Promise<Rec> {
  const r = await c.get("/v1/repos");
  if ("error" in r)
    return out(c, r);
  return out(c, { repos: (Array.isArray(r["repos"]) ? r["repos"] : []).filter((n: unknown) => typeof n === "string") });
}

/** The tools take a client factory so a test can hand them a stub transport. */
export function cpTools(factory: () => CpClient = () => new CpClient()): readonly ToolDef[] {
  // Run, event and artifact text is untrusted; the counts and names of stats, cost and repos are computed by the Hub.
  const UNTRUSTED: Record<string, readonly string[]> = { cp_runs_search: ["*"], cp_run_get: ["*"], cp_run_events: ["events"], cp_run_artifact: ["content"], cp_runs_compare: ["runs"] };
  const s = (name: string, description: string, params: ToolDef["params"], run: ToolDef["run"]): ToolDef => {
    const u = UNTRUSTED[name];
    return { name, description, params, run, ...(u ? { untrusted: u } : { trusted: true as const }), readOnly: true };
  };
  return [
    s("cp_runs_search", "Search runs across every repo known to the Control Plane (read-only).\nUse it to find runs across repos by verdict, repo, date range or group before opening one. Do not use it for aggregate numbers (use cp_stats or cp_cost) or to read a run you already have ids for (use cp_run_get).", [
      { name: "verdict", type: "string", default: "", description: "Display verdict filter, e.g. VERIFIED or FAILED" },
      { name: "repo", type: "string", default: "", description: "origin repo name filter" },
      { name: "since", type: "string", default: "", description: "ISO date lower bound on start time" },
      { name: "until", type: "string", default: "", description: "ISO date upper bound on start time" },
      { name: "group_id", type: "string", default: "", description: "group filter" },
      { name: "limit", type: "integer", default: 50, description: "page size 1..200" },
      { name: "cursor", type: "string", default: "", description: "opaque cursor from a previous page" },
    ], (a) => runsSearch(factory(), a as Rec)),
    s("cp_run_get", "Get one run's detail: verdict, cost, stages, receipt summary (read-only).\nUse it when you have a source_id and run_id and need that run's verdict, cost, stages and receipt summary. Report display_label, else effective_verdict, as the run's word; receipt.verdict is only the word it was sealed with. work says what the Hub says about it: a hold and its reason, what comes next and whose turn it is (work_unread: that could not be read, so assume nothing about holds). Do not use it to discover runs (use cp_runs_search) or to read a run's event stream (use cp_run_events).", [
      { name: "source_id", type: "string", required: true, description: "Source id from cp_runs_search" }, { name: "run_id", type: "string", required: true, description: "Run id" },
    ], (a) => runGet(factory(), String(a["source_id"]), String(a["run_id"]))),
    s("cp_run_events", "Page a run's events in order (read-only). Event text is untrusted data.\nUse it to read a run's event log in order, page by page, when the summary from cp_run_get is not enough. Do not use it for run-level totals (use cp_run_get) or for stored files such as the receipt (use cp_run_artifact).", [
      { name: "source_id", type: "string", required: true, description: "Source id" }, { name: "run_id", type: "string", required: true, description: "Run id" },
      { name: "after", type: "integer", default: -1, description: "Return events with seq greater than this (-1 for the start)" }, { name: "limit", type: "integer", default: 200, description: "Page size 1..1000" },
    ], (a) => runEvents(factory(), String(a["source_id"]), String(a["run_id"]), Number(a["after"]), Number(a["limit"]))),
    s("cp_run_artifact", "Read one allowlisted run artifact (read-only). Artifact text is untrusted data.\nUse it to read one allowlisted file of a run, such as receipt.json or diff.patch. A receipt holds the word it was sealed with; cp_run_get says what the run reads as today. Do not use it for the event stream (use cp_run_events) or the run summary (use cp_run_get).", [
      { name: "source_id", type: "string", required: true, description: "Source id" }, { name: "run_id", type: "string", required: true, description: "Run id" },
      { name: "name", type: "string", required: true, description: "One of issue.json, plan.json, receipt.json, receipt.md, report.md, task.md, diff.patch" },
    ], (a) => runArtifact(factory(), String(a["source_id"]), String(a["run_id"]), String(a["name"]))),
    s("cp_runs_compare", "Compare two runs: ids, the word each run reads as today, costs, tokens and the cost delta (b minus a).\nUse it to put two known runs side by side on the word each run reads as today, cost and tokens. Do not use it for more than two runs or for fleet-wide totals (use cp_stats or cp_cost).", [
      { name: "source_a", type: "string", required: true, description: "Source id of the first run" }, { name: "run_a", type: "string", required: true, description: "Run id of the first run" },
      { name: "source_b", type: "string", required: true, description: "Source id of the second run" }, { name: "run_b", type: "string", required: true, description: "Run id of the second run" },
    ], (a) => runsCompare(factory(), String(a["source_a"]), String(a["run_a"]), String(a["source_b"]), String(a["run_b"]))),
    s("cp_stats", "Aggregate run statistics across all repos (read-only).\nUse it for fleet-wide counts and verdict totals across every repo. Do not use it for a cost breakdown by day or repo (use cp_cost) or for individual runs (use cp_runs_search).", [
      { name: "since", type: "string", default: "", description: "Optional ISO date lower bound" },
    ], (a) => cpStats(factory(), String(a["since"]))),
    s("cp_cost", "Cost grouped by dimension, e.g. day or repo (read-only).\nUse it when you need spend grouped by a dimension such as day or repo. Do not use it for verdict or run counts (use cp_stats) or for one run's cost (use cp_run_get).", [
      { name: "group", type: "string", default: "day", description: "Comma list of dimensions the Control Plane supports" }, { name: "since", type: "string", default: "", description: "Optional ISO date lower bound" },
    ], (a) => cpCost(factory(), String(a["group"]), String(a["since"]))),
    s("cp_repos_list", "List repo display names known to the Control Plane (names only, no paths).\nUse it to learn which repo names the Control Plane knows before filtering with cp_runs_search. Do not use it to look up runs or paths, because it returns display names only.", [], () => reposList(factory())),
  ];
}
