// Work from an editor: list the Hub's work, open one piece, list what waits on a person, and answer a run's question. Everything goes through the Hub's own
// routes with the token this person is signed in with, so the Hub decides what may be read and answered and no right is added here.
// An answer is sent only after the person confirms the exact words in a form the MCP client shows them (elicitation): no argument of the tool can stand in
// for that. Where the client cannot ask, nothing is sent. An agent's, a run's and a service's credential are refused.
import { AGENT_TOKEN_PREFIX, agentSeated } from "../util/agent_identity.ts";
import { namedHub } from "../util/credential_env.ts";
import { type Args, type ToolDef } from "./contract.ts";
import { CpClient, scrub } from "./tools_cp.ts";

type Rec = Record<string, unknown>;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WHERE = "Answer it on the Needs you page of your Hub, or with `loki answer <run_id>` in the repository on the machine that holds the run.";

/** What the client showed the person and what they did with it. */
export interface Asked { action: string; content?: Record<string, unknown> | undefined }
export type AskPerson = (message: string) => Promise<Asked>;
export interface ToolContext { askPerson?: AskPerson | undefined }

const CONFIRM = { type: "object" as const, properties: { confirm: { type: "boolean" as const, title: "Send this answer as you", default: false } }, required: ["confirm"] };
interface ElicitingServer {
  getClientCapabilities(): { elicitation?: { form?: unknown } | undefined } | undefined;
  elicitInput(params: { mode: "form"; message: string; requestedSchema: typeof CONFIRM }, options: { relatedRequestId: string | number; timeout: number }): Promise<Asked>;
}
/** The way to ask the person behind one tool call, or undefined when this client offers none. */
export function askPersonThrough(server: ElicitingServer, requestId: string | number): AskPerson | undefined {
  if (!server.getClientCapabilities()?.elicitation?.form)
    return undefined;
  return (message) => server.elicitInput({ mode: "form", message, requestedSchema: CONFIRM }, { relatedRequestId: requestId, timeout: 2 ** 31 - 1 }); // a person reads at their own pace: the longest a timer takes
}

export type Post = (path: string, body: Rec) => Promise<{ status: number; text: string }>;
export interface WorkDeps { client?: () => CpClient; post?: Post; env?: NodeJS.ProcessEnv }

function clientFor(d: WorkDeps): CpClient {
  if (d.client)
    return d.client();
  const env = d.env ?? process.env;
  // an agent's session reads with its own credential only; a person also reaches the Hub this computer was connected to
  return env["LOKI_E10_STAGE"] || agentSeated(env)
    ? new CpClient({ env, token: env["LOKI_AGENT_TOKEN"] ?? "" })
    : new CpClient({ env, baseUrl: (namedHub(env) ?? "").replace(/\/+$/, "") });
}

const out = (c: CpClient, v: unknown): Rec => scrub(v, c.baseUrl, c.token) as Rec;
const refuse = (error: string, code: string): Rec => ({ error, code });

const query = (pairs: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(pairs).filter(([, v]) => typeof v === "string" && v !== "").map(([k, v]) => [k, String(v)]));

export async function workList(c: CpClient, a: Args): Promise<Rec> {
  const limit = a["limit"] as number;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    return refuse("limit must be 1..200", "invalid_argument");
  const r = await c.get("/v1/work", query({ bucket: a["bucket"], label: a["label"], repo: a["repo"], q: a["q"], cursor: a["cursor"], limit: String(limit) }));
  if ("error" in r)
    return out(c, r);
  // the page's filter lists and its button rights are for the Hub's own screen
  const { facets: _facets, caps: _caps, ...rest } = r;
  return out(c, rest);
}

export async function workOpen(c: CpClient, id: string): Promise<Rec> {
  if (!id || id.length > 300)
    return refuse("id must be 1 to 300 characters", "invalid_argument");
  return out(c, await c.get(`/v1/work/${encodeURIComponent(id)}`));
}

export async function decisionsList(c: CpClient, a: Args): Promise<Rec> {
  const r = await c.get("/v1/needs", query({ repo: a["repo"], cursor: a["cursor"] }));
  if ("error" in r)
    return out(c, r);
  if (!Array.isArray(r["queue"]))
    return refuse("the Hub did not answer with its list of what waits", "unreadable");
  const can = (r["can"] ?? {}) as Rec;
  const decisions = (r["queue"] as Rec[]).map((n) => ({
    ...Object.fromEntries(["id", "kind", "group", "title", "repo", "why", "at", "link", "run", "question", "items", "pr_url", "goal", "steps"].map((k) => [k, n[k] ?? null])),
    answer_here: n["kind"] === "question" && Boolean(n["run"]),
  }));
  return out(c, {
    decisions, count: r["count"] ?? null, groups: r["groups"] ?? null, next_cursor: r["next_cursor"] ?? null,
    ...(can["answer"] === false ? { not_shown: "This sign-in may not answer, so the Hub lists no item. count is what waits on others, not nothing." } : {}),
  });
}

/** Who the token is, by the Hub's own reading. Only a person goes on: the Hub's owner or a signed-in user. */
async function personOf(c: CpClient, env: NodeJS.ProcessEnv): Promise<{ name: string } | Rec> {
  if (agentSeated(env) || env["LOKI_E10_STAGE"] || c.token.startsWith(AGENT_TOKEN_PREFIX) || c.token.startsWith("lkr_"))
    return refuse(`An agent or a run never answers for a person. ${WHERE}`, "person_required");
  const me = await c.get("/v1/me");
  if (typeof me["error"] === "string") // offline or a refused token: the reason, not a claim about who this is
    return { ...me, error: `The Hub did not say who this sign-in is (${me["error"]}), so nothing was sent. ${WHERE}` };
  if (me["kind"] !== "owner" && me["kind"] !== "user")
    return refuse(`This sign-in is not a person's, so nothing was sent. ${WHERE}`, "person_required");
  return { name: typeof me["name"] === "string" && me["name"] ? me["name"] : String(me["kind"]) };
}

// control, direction and zero-width characters: they can make the words on screen differ from the words sent
const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;
const quoted = (s: string, mark: string): string =>
  s.replace(UNSEEN, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).split("\n").map((l) => `${mark}${l}`).join("\n");

const defaultPost = (c: CpClient): Post => async (path, body) => {
  // A redirect could carry the bearer token to another host; never follow one.
  const r = await fetch(new URL(c.baseUrl + path), { method: "POST", redirect: "manual", headers: { "content-type": "application/json", accept: "application/json", ...(c.token ? { authorization: `Bearer ${c.token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
};

/** One question as the Hub holds it now, or the refusal. */
async function openQuestion(c: CpClient, path: string): Promise<{ repo: string; text: string; choices: string[]; decidable: boolean; revision: string | null } | { error: string; code: string }> {
  const d = await c.get(path);
  if (typeof d["error"] === "string")
    return { error: d["error"], code: typeof d["code"] === "string" ? d["code"] : "hub_refused" };
  const q = (d["question"] ?? {}) as Rec;
  const text = typeof q["details"] === "string" && q["details"] ? q["details"] : d["blocked_question"];
  if (!d["blocked_question"] || typeof text !== "string")
    return { error: "This run is not waiting on a question.", code: "not_waiting" };
  return {
    repo: typeof d["origin_repo"] === "string" ? d["origin_repo"] : "unknown", text,
    choices: Array.isArray(q["choices"]) ? q["choices"].map((x) => (typeof x === "string" ? x : JSON.stringify(x))) : [],
    decidable: q["decidable"] !== false, revision: typeof q["revision"] === "string" ? q["revision"] : null,
  };
}

export async function decisionAnswer(c: CpClient, a: Args, ctx: ToolContext | undefined, d: WorkDeps = {}): Promise<Rec> {
  const source = String(a["source_id"]), run = String(a["run_id"]);
  if (![source, run].every((i) => ID.test(i) && !i.includes("..")))
    return refuse("invalid source_id or run_id", "invalid_argument");
  const decide = a["decide"] === true;
  const answer = String(a["answer"] ?? "").replace(/\r\n/g, "\n").trim();
  if (decide === (answer !== ""))
    return refuse("send either answer or decide, one of the two", "invalid_argument");
  if (answer.search(UNSEEN) >= 0)
    return refuse("the answer holds characters that would not show to the person confirming it", "invalid_argument");
  if (!c.configured)
    return refuse("control plane is not configured for this MCP server", "not_configured");
  const who = await personOf(c, d.env ?? process.env);
  if ("error" in who)
    return out(c, who);
  if (!ctx?.askPerson)
    return refuse(`This client cannot ask you to confirm, so nothing was sent. ${WHERE}`, "confirmation_unavailable");
  const path = `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}`;
  const q = await openQuestion(c, path);
  if ("error" in q)
    return out(c, q as unknown as Rec);
  if (decide && !q.decidable)
    return refuse("Loki will not decide this one by itself; please answer it", "not_decidable");
  const message = [
    `Send an answer to a waiting run, under your name (${who.name}).`,
    `Repository: ${q.repo}`, `Run: ${source}/${run}`,
    "The run asks:", quoted(q.text, "  > "),
    ...(q.choices.length ? ["Its choices:", ...q.choices.map((x) => quoted(x, "  - "))] : []),
    decide ? "Your answer will be: let Loki decide." : "Your answer will be exactly:",
    ...(decide ? [] : [quoted(answer, "  | ")]),
  ].join("\n");
  let said: Asked;
  try {
    said = await ctx.askPerson(message);
  }
  catch {
    return refuse(`No confirmation came back, so nothing was sent. ${WHERE}`, "not_confirmed");
  }
  if (said.action !== "accept" || said.content?.["confirm"] !== true)
    return refuse("You did not confirm, so nothing was sent.", "not_confirmed");
  // the Hub checks the revision; where it gives none, the words are read again
  if (q.revision === null) {
    const now = await openQuestion(c, path);
    if ("error" in now || now.text !== q.text)
      return refuse("The question changed. Your answer was not sent.", "question_changed");
  }
  let r: { status: number; text: string };
  try {
    r = await (d.post ?? defaultPost(c))(`${path}/answer`, { ...(decide ? { decide: true } : { answer }), ...(q.revision === null ? {} : { revision: q.revision }) });
  }
  catch {
    return refuse("The request failed and it is not known whether the answer arrived. Open the run on the Hub before answering again.", "outcome_unknown");
  }
  let data: Rec = {};
  try {
    const v: unknown = JSON.parse(r.text);
    if (v && typeof v === "object" && !Array.isArray(v))
      data = v as Rec;
  }
  catch { /* the status says what is known */ }
  if (r.status !== 200)
    return out(c, refuse(typeof data["error"] === "string" ? data["error"] : `the Hub refused the answer (${r.status})`, typeof data["code"] === "string" ? data["code"] : "hub_refused"));
  const { path: _file, ...kept } = data; // a path on the Hub's machine
  return out(c, { ...kept, answered_as: who.name, source_id: source, run_id: run });
}

export function workTools(d: WorkDeps = {}): readonly ToolDef[] {
  const s = (name: string, description: string, params: ToolDef["params"], run: ToolDef["run"]): ToolDef => ({ name, description, params, run, untrusted: ["*"], readOnly: true });
  const answerTool: ToolDef = {
    name: "loki_decision_answer",
    description: "Answer the question a run is stopped on. The person is shown the question and the exact answer and must confirm it; without that nothing is sent, and a client that cannot ask them is refused.\nUse it when the person has said what the answer is. Do not use it to decide for them, and do not use it for approvals or holds (those are done on the Hub).",
    params: [
      { name: "source_id", type: "string", required: true, description: "run.source_id from loki_decisions_list" },
      { name: "run_id", type: "string", required: true, description: "run.run_id from loki_decisions_list" },
      { name: "answer", type: "string", default: "", description: "The person's answer, sent as written. Leave empty when decide is true" },
      { name: "decide", type: "boolean", default: false, description: "The person chose to let Loki decide" },
    ],
    untrusted: ["*"],
    // the second argument is how this client asks the person; a caller that gives none gets no answer sent
    run: (a: Args, ctx?: ToolContext) => decisionAnswer(clientFor(d), a, ctx, d),
  };
  return [
    s("loki_work_list", "List pieces of work on the Hub, as this person may see them (read-only).\nUse it to see what is running, delivered or waiting. Do not use it for single runs across repositories (use cp_runs_search) or for what waits on you (use loki_decisions_list).", [
      { name: "bucket", type: "string", default: "", description: "needs, running, delivered, history or all" },
      { name: "label", type: "string", default: "", description: "Label filter" },
      { name: "repo", type: "string", default: "", description: "Repository name filter" },
      { name: "q", type: "string", default: "", description: "Search words" },
      { name: "limit", type: "integer", default: 50, description: "page size 1..200" },
      { name: "cursor", type: "string", default: "", description: "next_cursor from a previous page" },
    ], (a) => workList(clientFor(d), a)),
    s("loki_work_open", "Open one piece of work with its attempts (read-only).\nUse it with an id from loki_work_list. Do not use it for one run's events or files (use cp_run_events or cp_run_artifact).", [
      { name: "id", type: "string", required: true, description: "Work id from loki_work_list" },
    ], (a) => workOpen(clientFor(d), String(a["id"]))),
    s("loki_decisions_list", "List what waits on this person: questions, approvals and holds (read-only).\nUse it before answering. answer_here is true where loki_decision_answer can be used; everything else is done on the Hub.", [
      { name: "repo", type: "string", default: "", description: "Repository name filter" },
      { name: "cursor", type: "string", default: "", description: "next_cursor from a previous page" },
    ], (a) => decisionsList(clientFor(d), a)),
    answerTool,
  ];
}
