// What can this model endpoint do? Asks what it serves, makes one call that offers one tool and reads
// the use numbers. The verdict uses the word "can", never "good". No key appears in any field, and the
// model id comes from the route or the endpoint's own list, never from this file.
import { MODEL_ROUTES, resolveModelRoute } from "./model_routes.ts";

export interface ModelProbe { endpoint: string; style: "openai" | "anthropic" | null; serves: string[]; model: string | null; tool_call: "made" | "not made" | "not asked"; usage: "reported" | "not reported" | "not asked"; verdict: "can build" | "tests and small edits only" | "cannot call tools, so not for building" | "refused the request" | "did not answer"; note: string }

type J = Record<string, unknown>;
const obj = (x: unknown): J => (x && typeof x === "object" ? (x as J) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

const TOOL = { name: "write_file", description: "Write text to a file", schema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"] } };
const ASK = "Create a file named hello.txt that contains the word hello. Use the tool.";

function hostOf(base: string): string { try { return new URL(base).host; } catch { return "unknown"; } }

async function call(f: typeof fetch, url: string, key: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; json: J } | null> {
  try {
    const headers: Record<string, string> = { "content-type": "application/json", ...extra };
    if (key) { headers["authorization"] = `Bearer ${key}`; }
    const r = await f(url, body === undefined ? { method: "GET", headers } : { method: "POST", headers, body: JSON.stringify(body) });
    let json: J = {};
    try { json = obj(await r.json()); } catch { json = {}; }
    return { status: r.status, json };
  } catch { return null; }
}

const ids = (j: J): string[] => arr(j["data"] ?? j["models"]).map((m) => { const o = obj(m); return String(o["id"] ?? o["name"] ?? ""); }).filter(Boolean);

function openaiSeen(j: J): { tool: boolean; usage: boolean } {
  const msg = obj(obj(arr(j["choices"])[0])["message"]);
  const u = obj(j["usage"]);
  return { tool: arr(msg["tool_calls"]).length > 0, usage: typeof u["prompt_tokens"] === "number" || typeof u["completion_tokens"] === "number" };
}
function anthropicSeen(j: J): { tool: boolean; usage: boolean } {
  const u = obj(j["usage"]);
  return { tool: arr(j["content"]).some((c) => obj(c)["type"] === "tool_use"), usage: typeof u["input_tokens"] === "number" || typeof u["output_tokens"] === "number" };
}

const KEY_NAME = "LOKI_MODEL_API_KEY";
/** Where a name or an address goes, and which key goes with it: said to the person before anything is sent. base is "" when it is neither. */
export function modelTarget(spec: string, env: NodeJS.ProcessEnv = process.env): { base: string; host: string; model: string | null; key: string; keyFrom: string } {
  const s = spec.trim();
  let base = "";
  let model: string | null = null;
  let key = (env[KEY_NAME] ?? "").trim(), keyFrom = KEY_NAME;
  const route = resolveModelRoute(s, env);
  if (route) {
    base = route.baseUrl;
    model = route.model;
    const t = route.env["ANTHROPIC_AUTH_TOKEN"] ?? "";
    key = t && t !== "loki-local-route" ? t : "";
    keyFrom = MODEL_ROUTES[route.kind]?.tokenVar ?? KEY_NAME;
  } else if (/^https?:\/\//i.test(s)) base = s;
  else if (/^[\w.-]+:\d+(\/.*)?$/.test(s)) base = `http://${s}`;
  return { base: base.replace(/\/+$/, "").replace(/\/v1$/, ""), host: base ? hostOf(base) : "unknown", model, key, keyFrom };
}

export async function probeModel(spec: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ModelProbe> {
  const { base, host, key, keyFrom, ...to } = modelTarget(spec, env);
  let model = to.model;
  const out = (p: Partial<ModelProbe>): ModelProbe => ({ endpoint: host, style: null, serves: [], model, tool_call: "not asked", usage: "not asked", verdict: "did not answer", note: "", ...p });
  if (!base) return out({ note: `${spec.trim() || "(empty)"} is not a route name such as ollama/<model> or an address such as http://localhost:11434.` });
  const refused = (r: { status: number } | null): boolean => r !== null && (r.status === 401 || r.status === 403);
  const noKey = (status: number, more: Partial<ModelProbe> = {}): ModelProbe => out({ ...more, verdict: "refused the request", note: key ? `The endpoint did not take the key in ${keyFrom} (it answered ${status}). Set a key it takes, then ask again.` : `The endpoint wants a key (it answered ${status}). Set ${keyFrom} to one it takes, then ask again.` });

  const listed = await call(fetchImpl, `${base}/v1/models`, key);
  const serves = listed && listed.status < 300 ? ids(listed.json) : [];
  if (listed === null) return out({ note: "Nothing answered at this address." });
  if (refused(listed) && !model) return noKey(listed.status);
  if (!model) model = serves[0] ?? null;
  if (!model) return out({ serves, note: "The endpoint did not say what it serves, and no model was named." });

  const oa = await call(fetchImpl, `${base}/v1/chat/completions`, key, { model, max_tokens: 200, messages: [{ role: "user", content: ASK }], tools: [{ type: "function", function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.schema } }] });
  let style: "openai" | "anthropic" | null = null;
  let seen = { tool: false, usage: false };
  let last = oa;
  let reply: J = {};
  if (oa && oa.status < 300 && arr(oa.json["choices"]).length > 0) { style = "openai"; reply = oa.json; seen = openaiSeen(reply); }
  else {
    const an = await call(fetchImpl, `${base}/v1/messages`, key, { model, max_tokens: 200, messages: [{ role: "user", content: ASK }], tools: [{ name: TOOL.name, description: TOOL.description, input_schema: TOOL.schema }] }, { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) });
    if (!refused(oa)) last = an && an.status !== 404 ? an : oa ?? an; // a 404 here only says the address has no such API: keep what the first one answered
    if (an && an.status < 300 && arr(an.json["content"]).length > 0) { style = "anthropic"; reply = an.json; seen = anthropicSeen(reply); }
  }
  if (!style && last && refused(last)) return noKey(last.status, { serves, model });
  if (!style) return out({ serves, model, note: `The endpoint listed ${serves.length} model${serves.length === 1 ? "" : "s"} and gave no answer to a request${last ? ` (it answered ${last.status})` : ""}.` });
  const tool_call = seen.tool ? "made" : "not made";
  const usage = seen.usage ? "reported" : "not reported";
  // A reply cut at this test's own length limit before any tool call says nothing about tools.
  const cut = style === "openai" ? obj(arr(reply["choices"])[0])["finish_reason"] === "length" : reply["stop_reason"] === "max_tokens";
  if (!seen.tool && cut) return out({ style, serves, model, tool_call, usage, note: "It reached this test's length limit before any tool call, so whether it can call tools is not known." });
  if (!seen.tool) return out({ style, serves, model, tool_call, usage, verdict: "cannot call tools, so not for building", note: "It answered but made no tool call." });
  if (!seen.usage) return out({ style, serves, model, tool_call, usage, verdict: "tests and small edits only", note: "It made a tool call but sent no use numbers, so cost and limits cannot be followed." });
  return out({ style, serves, model, tool_call, usage, verdict: "can build", note: "It made a tool call and sent use numbers." });
}
