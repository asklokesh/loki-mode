// What can this model endpoint do? Asks what it serves, makes one call that offers one tool and reads
// the use numbers. The verdict uses the word "can", never "good". No key appears in any field, and the
// model id comes from the route or the endpoint's own list, never from this file.
import { resolveModelRoute } from "./model_routes.ts";

export interface ModelProbe { endpoint: string; style: "openai" | "anthropic" | null; serves: string[]; model: string | null; tool_call: "made" | "not made" | "not asked"; usage: "reported" | "not reported" | "not asked"; verdict: "can build" | "tests and small edits only" | "cannot call tools, so not for building" | "did not answer"; note: string }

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

export async function probeModel(spec: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ModelProbe> {
  const s = spec.trim();
  let base = "";
  let model: string | null = null;
  let key = (env["LOKI_MODEL_API_KEY"] ?? "").trim();
  const route = resolveModelRoute(s, env);
  if (route) {
    base = route.baseUrl;
    model = route.model;
    const t = route.env["ANTHROPIC_AUTH_TOKEN"] ?? "";
    key = t && t !== "loki-local-route" ? t : "";
  } else if (/^https?:\/\//i.test(s)) base = s;
  else if (/^[\w.-]+:\d+(\/.*)?$/.test(s)) base = `http://${s}`;
  const out = (p: Partial<ModelProbe>): ModelProbe => ({ endpoint: base ? hostOf(base) : "unknown", style: null, serves: [], model, tool_call: "not asked", usage: "not asked", verdict: "did not answer", note: "", ...p });
  if (!base) return out({ note: `${s || "(empty)"} is not a route name such as ollama/<model> or an address such as http://localhost:11434.` });
  base = base.replace(/\/+$/, "").replace(/\/v1$/, "");

  const listed = await call(fetchImpl, `${base}/v1/models`, key);
  const serves = listed && listed.status < 300 ? ids(listed.json) : [];
  if (!model) model = serves[0] ?? null;
  if (!model) return out({ serves, note: listed ? "The endpoint did not say what it serves, and no model was named." : "Nothing answered at this address." });

  const oa = await call(fetchImpl, `${base}/v1/chat/completions`, key, { model, max_tokens: 200, messages: [{ role: "user", content: ASK }], tools: [{ type: "function", function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.schema } }] });
  let style: "openai" | "anthropic" | null = null;
  let seen = { tool: false, usage: false };
  if (oa && oa.status < 300 && arr(oa.json["choices"]).length > 0) { style = "openai"; seen = openaiSeen(oa.json); }
  else {
    const an = await call(fetchImpl, `${base}/v1/messages`, key, { model, max_tokens: 200, messages: [{ role: "user", content: ASK }], tools: [{ name: TOOL.name, description: TOOL.description, input_schema: TOOL.schema }] }, { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) });
    if (an && an.status < 300 && arr(an.json["content"]).length > 0) { style = "anthropic"; seen = anthropicSeen(an.json); }
  }
  if (!style) return out({ serves, model, note: `The endpoint listed ${serves.length} model${serves.length === 1 ? "" : "s"} but did not answer a request.` });
  const tool_call = seen.tool ? "made" : "not made";
  const usage = seen.usage ? "reported" : "not reported";
  if (!seen.tool) return out({ style, serves, model, tool_call, usage, verdict: "cannot call tools, so not for building", note: "It answered but made no tool call." });
  if (!seen.usage) return out({ style, serves, model, tool_call, usage, verdict: "tests and small edits only", note: "It made a tool call but sent no use numbers, so cost and limits cannot be followed." });
  return out({ style, serves, model, tool_call, usage, verdict: "can build", note: "It made a tool call and sent use numbers." });
}
