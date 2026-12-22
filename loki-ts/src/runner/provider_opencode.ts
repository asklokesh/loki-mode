// opencode provider for the Bun runner and engine10 (mirrors providers/opencode.sh).
//   opencode run --auto [-m provider/model] --format json --print-logs --log-level ERROR [--session id] [LOKI_OPENCODE_FLAGS...] <prompt>
// Verified flags (opencode 1.18.9): `run` takes the prompt positionally,
// --auto auto-approves permissions, -m takes "provider/model", --format json
// prints one event a line with the tokens each step used. Claude stays the
// default provider; this is an additive route. Kill blocking is not enforced
// (the engine10 seal records it as NOT PROVEN).
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { filesAtRef, instructionRef } from "../e10ext/knowledge_facts.ts";
import { maskForModel, redactSecrets, stripInvisible } from "../util/redact.ts";
import { catalogModelIds } from "../util/claude_model.ts";
import { stripJsonc } from "../util/js_resolve.ts";
import { run as shellRun } from "../util/shell.ts";
import { effortArgv } from "../providers/model_routes.ts";
import { GUIDANCE_BASE_NOTE, GUIDANCE_FILE_CAP, GUIDANCE_LEAD, PROVIDER_COMMIT_HYGIENE } from "./providers.ts";
import { createAdapter } from "./agent_adapter.ts";
import { childSessionCap } from "./host_guard.ts";
import { IMAGE_ROOT, LOGIN_OUTSIDE, standInLogin, type ModelAccess } from "./container_network.ts";
import { neutralizeEngineMarkers, usageLimitOf } from "./retry_class.ts";
import type { AdapterEvent, AdapterTurn, AdapterTurnResult, AgentAdapter } from "./types.ts";

/** Pure argv builder so the invocation shape is unit-testable without spawning. */
export function buildOpencodeArgv(prompt: string, env: Record<string, string | undefined> = process.env, resumeId?: string): string[] {
  const cliOverride = env["LOKI_OPENCODE_CLI"];
  const cli = cliOverride && cliOverride.length > 0 ? cliOverride : "opencode";
  const argv: string[] = [cli, "run", "--auto"];
  // Provider-scoped model only: opencode ids are "provider/model"; the global tier vars carry Claude aliases.
  const model = (env["LOKI_OPENCODE_MODEL"] ?? "").trim();
  if (model.length > 0) argv.push("-m", model);
  argv.push(...effortArgv("opencode", model, "development", env)); // LOKI_EFFORT -> --variant (catalog-clamped)
  argv.push("--format", "json", "--print-logs", "--log-level", "ERROR"); // one JSON event a line: text, tool calls, tokens, the session id; its errors on stderr
  if (resumeId) argv.push("--session", resumeId);
  for (const tok of (env["LOKI_OPENCODE_FLAGS"] ?? "").split(/\s+/)) if (tok.length > 0) argv.push(tok);
  argv.push(maskForModel(`${PROVIDER_COMMIT_HYGIENE}\n\n${prompt}`)); // #741
  return argv;
}

/** READ PATH (ADR-0007 section 5): opencode reads AGENTS.md and CLAUDE.md from its working folder itself, which Loki does not control. When the work
 *  branch's copy differs from the default branch's at the run's base (added, changed or removed there), the base copies ride at the front of the prompt
 *  as the authoritative text, with one line saying the work branch's files are unreviewed data. names: the files the agent reads by itself (provider_acp.ts asks for its own agents); always: an agent that reads none by itself gets the base copies every time. "" when they match or outside a repository: no change. */
export function opencodeBaseGuidance(cwd: string, env: NodeJS.ProcessEnv = process.env, names: readonly string[] = ["AGENTS.md", "CLAUDE.md"], always = false): string {
  try {
    const ref = instructionRef(cwd, env); if (!ref) return "";
    const base = new Map(filesAtRef(cwd, ref, names).map((f) => [f.path, f.text]));
    const tree = (n: string): string | undefined => { try { const p = resolve(cwd, n); return lstatSync(p).isFile() ? stripInvisible(readFileSync(p, "utf8")) : undefined; } catch { return undefined; } };
    if (always ? base.size === 0 : names.every((n) => (base.get(n) ?? "").trim() === (tree(n) ?? "").trim())) return "";
    const parts = names.flatMap((n) => { const t = base.get(n); if (t === undefined || !t.trim()) return []; const c = t.slice(0, GUIDANCE_FILE_CAP).replace(/<\/repository-instructions/gi, "</repository-instructions_"); return [`<repository-instructions file="${n}">\n${c}${t.length > GUIDANCE_FILE_CAP ? `\n[cut at ${GUIDANCE_FILE_CAP} characters]` : ""}\n</repository-instructions>`]; });
    return `${GUIDANCE_LEAD}\n${GUIDANCE_BASE_NOTE}${parts.length ? "" : " The default branch has none of these files at the base commit."}\n${parts.join("\n")}\n\n`;
  } catch { return ""; }
}

// ---- what a container session needs to reach its model ------------------------------------------------------------------------
/** opencode's own provider ids with the address their calls go to and the variable that holds their key. Any other id needs its address in the person's opencode config. */
const OPENCODE_ENDPOINTS: Readonly<Record<string, { url: string; keys: readonly string[] }>> = {
  openrouter: { url: "https://openrouter.ai/api/v1", keys: ["OPENROUTER_API_KEY"] },
  anthropic: { url: "https://api.anthropic.com/v1", keys: ["ANTHROPIC_API_KEY"] },
  openai: { url: "https://api.openai.com/v1", keys: ["OPENAI_API_KEY"] },
  google: { url: "https://generativelanguage.googleapis.com/v1beta", keys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  deepseek: { url: "https://api.deepseek.com", keys: ["DEEPSEEK_API_KEY"] },
  xai: { url: "https://api.x.ai/v1", keys: ["XAI_API_KEY"] },
  groq: { url: "https://api.groq.com/openai/v1", keys: ["GROQ_API_KEY"] },
  mistral: { url: "https://api.mistral.ai/v1", keys: ["MISTRAL_API_KEY"] },
  opencode: { url: "https://opencode.ai/zen/v1", keys: ["OPENCODE_API_KEY"] },
};
type OpencodeProviderEntry = { options?: { baseURL?: string; apiKey?: string } & Record<string, unknown> } & Record<string, unknown>;
type OpencodeConfig = { model?: string; provider?: Record<string, OpencodeProviderEntry> };
/** The person's own opencode settings, later over earlier: ~/.config/opencode, OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT. Never the repository's opencode.json:
 *  it could point a provider at a host of its own and be sent the person's key and code. */
export function opencodeUserConfig(env: NodeJS.ProcessEnv = process.env): OpencodeConfig {
  const dir = join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config"), "opencode"), out: OpencodeConfig = { provider: {} };
  const texts = [join(dir, "config.json"), join(dir, "opencode.json"), join(dir, "opencode.jsonc"), env["OPENCODE_CONFIG"]?.trim() ?? ""].map((f) => { try { return f ? readFileSync(f, "utf8") : ""; } catch { return ""; } });
  for (const text of [...texts, env["OPENCODE_CONFIG_CONTENT"] ?? ""]) {
    if (text.trim() === "") continue;
    try {
      const j = JSON.parse(stripJsonc(text)) as OpencodeConfig;
      if (typeof j.model === "string") out.model = j.model;
      Object.assign(out.provider!, j.provider ?? {});
    } catch { /* opencode itself reports a config it cannot read */ }
  }
  return out;
}
/** The key `opencode auth login` stored for a provider, or undefined. */
function storedKey(id: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const file = join(env["XDG_DATA_HOME"] || join(env["HOME"] || homedir(), ".local", "share"), "opencode", "auth.json");
    const entry = (JSON.parse(readFileSync(file, "utf8")) as Record<string, { type?: string; key?: string }>)[id];
    return entry?.type === "api" ? entry.key : undefined;
  } catch {
    return undefined;
  }
}
/** A model's address as a container names it (this machine is host.docker.internal there), with its "host:port"; null when it is not a URL. */
export function seenFromContainer(address: string): { url: string; endpoint: string } | null {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return null;
  }
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/.test(u.hostname)) u.hostname = "host.docker.internal";
  return { url: u.toString().replace(/\/$/, ""), endpoint: `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}` };
}
/** What a session on an agent other than Claude Code is given to reach its model: the model's own address and a stand-in for its key, and nothing else of the
 *  person's settings. */
export interface AgentAccess extends ModelAccess { model: string }
/** The model an opencode run uses: LOKI_OPENCODE_MODEL, else the person's opencode default, else the catalog's when its key is here. */
export function opencodeModel(env: NodeJS.ProcessEnv = process.env): string {
  const own = (env["LOKI_OPENCODE_MODEL"] ?? "").trim() || opencodeUserConfig(env).model || "";
  return own || (env["OPENROUTER_API_KEY"] || storedKey("openrouter", env) ? catalogModelIds("opencode")[0] ?? "" : "");
}
/** Where an opencode session's model is and what the session needs to use it, or the reason a container session cannot start. */
export function opencodeAccess(env: NodeJS.ProcessEnv = process.env): AgentAccess | { why: string } {
  const model = opencodeModel(env), id = model.split("/")[0]!;
  if (!model.includes("/")) return { why: "no model is named, and a session may reach only its own model's endpoint; name one with --model provider/model" };
  const known = OPENCODE_ENDPOINTS[id], entry = structuredClone(opencodeUserConfig(env).provider?.[id] ?? {}) as OpencodeProviderEntry;
  const resolved = (v: unknown): unknown => typeof v === "string" ? v.replace(/\{env:([^}]+)\}/g, (_, n: string) => env[n] ?? "").replace(/\{file:([^}]+)\}/g, (_, f: string) => { try { return readFileSync(f.replace(/^~(?=\/)/, env["HOME"] || homedir()), "utf8").trim(); } catch { return ""; } })
    : Array.isArray(v) ? v.map(resolved) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolved(x)])) : v;
  const own = resolved(entry) as OpencodeProviderEntry, options = own.options ?? {}, given: Record<string, string> = {}, address = options.baseURL || known?.url;
  if (!address) return { why: `the address of provider ${id} is not known; set provider.${id}.options.baseURL in ~/.config/opencode/opencode.json` };
  const seen = seenFromContainer(address);
  if (!seen) return { why: `the address of provider ${id} in your opencode config is not a URL` };
  const key = options.apiKey || (known?.keys ?? []).map((k) => env[k]).find(Boolean) || (storedKey(id, env) ?? "");
  if (known && !key) return { why: `no login for ${id} can reach a container; export ${known.keys[0]}, or run opencode auth login and store an API key` };
  // The key, and any header the person's settings add, stay with the proxy: the session's config carries a stand-in for each.
  const held: Record<string, string> = {}, outside = (v: string): string => { const s = standInLogin(Object.keys(held).length); held[s] = v; return s; };
  const headers = options["headers"] && typeof options["headers"] === "object" ? Object.fromEntries(Object.entries(options["headers"]).filter((h): h is [string, string] => typeof h[1] === "string").map(([k, v]) => [k, outside(v)])) : null;
  const keyInside = key ? outside(key) : "";
  if (keyInside && known) given[known.keys[0]!] = keyInside; // opencode offers a provider whose key it finds in the environment
  const inside = { ...options, ...(key ? { apiKey: keyInside } : {}), ...(headers ? { headers } : {}) };
  const plugin = childSessionCap(env) === null ? {} : { plugin: [`file://${IMAGE_ROOT}/autonomy/lib/bounded/opencode-child-cap.js`] };
  const config = (baseURL: string): string => JSON.stringify({ ...plugin, autoupdate: false, share: "disabled", provider: { [id]: { ...own, options: { ...inside, baseURL } } } });
  given["OPENCODE_DISABLE_AUTOUPDATE"] = "1";
  given["OPENCODE_DISABLE_MODELS_FETCH"] = "1";
  given["OPENCODE_DISABLE_LSP_DOWNLOAD"] = "1"; // it comes from a host the session cannot reach
  given["LOKI_OPENCODE_MODEL"] = model;
  return { model, endpoint: seen.endpoint, env: given, gateway: { url: seen.url, held }, addressIn: (url) => ({ OPENCODE_CONFIG_CONTENT: config(url) }), login: LOGIN_OUTSIDE };
}

/** One line of `opencode run --format json` (1.18.9) as contract events, the text it adds to the reply, and the session id it carries. null: not an event
 *  line (an older opencode, or plain output), so the caller keeps the line as text. Shapes measured against a local stand-in model. */
export function opencodeLine(line: string): { events: AdapterEvent[]; text?: string; sessionId?: string; error?: string } | null {
  let j: { type?: unknown; sessionID?: unknown; part?: Record<string, unknown>; error?: { name?: string; data?: { message?: string } } };
  try {
    j = JSON.parse(line) as typeof j;
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || typeof j.type !== "string") return null;
  const id = typeof j.sessionID === "string" ? { sessionId: j.sessionID } : {}, part = j.part ?? {};
  if (j.type === "text" && typeof part["text"] === "string") {
    const text = neutralizeEngineMarkers(part["text"]);
    return { ...id, text, events: text.trim() === "" ? [] : [{ type: "message", text }] };
  }
  if (j.type === "tool_use") {
    const state = (part["state"] ?? {}) as { input?: Record<string, unknown>; title?: string };
    const what = redactSecrets(String(state.input?.["command"] ?? state.input?.["filePath"] ?? state.title ?? "")).slice(0, 200);
    return { ...id, events: [{ type: "tool_call", tool: String(part["tool"] ?? ""), ...(what ? { what } : {}) }] };
  }
  if (j.type === "step_finish") {
    const t = (part["tokens"] ?? {}) as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }, n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const cost = n(part["cost"]);
    return { ...id, events: [{ type: "usage", input_tokens: n(t.input), output_tokens: n(t.output) + n(t.reasoning), cache_read_tokens: n(t.cache?.read), cache_creation_tokens: n(t.cache?.write), ...(cost > 0 ? { usd: cost } : {}) }] };
  }
  if (j.type === "error") return { ...id, events: [], error: redactSecrets(`${j.error?.name ?? "error"}: ${j.error?.data?.message ?? "no message"}`).replace(/\s+/g, " ").slice(0, 500) };
  return { ...id, events: [] };
}

/** opencode asks its model again for as long as the provider refuses (2 s, doubling to 30 s, with no end) and says so only in its log. A turn whose model
 *  names a usage limit twice, or fails this many times in a row, is ended with the provider's own words as the cause. */
const MODEL_ERRORS_IN_A_ROW = 10;
/** The provider's words in one line of opencode's error log about the session's own model call; null for any other line. */
export function opencodeModelError(line: string): string | null {
  if (!/ message="stream error" /.test(line) || / small=true /.test(line)) return null;
  const m = / error\.error="((?:[^"\\]|\\.)*)"/.exec(line);
  return m ? redactSecrets(m[1]!.replace(/^[A-Za-z_]+Error: /, "")).slice(0, 500) : null;
}

export async function opencodeTurn(call: AdapterTurn): Promise<AdapterTurnResult> {
  let sessionId: string | undefined, rest = "", errRest = "", output = "", refusedInARow = 0;
  const errors: string[] = [], other: string[] = [], gaveUp = new AbortController();
  const readError = (line: string): void => {
    const why = opencodeModelError(line);
    if (why === null) {
      if (line.trim() !== "" && !line.startsWith("timestamp=")) other.push(neutralizeEngineMarkers(line));
      return;
    }
    refusedInARow++;
    const limited = usageLimitOf({ exit: 1, stderrTail: why }) !== null;
    if (gaveUp.signal.aborted || refusedInARow < (limited ? 2 : MODEL_ERRORS_IN_A_ROW)) return;
    errors.push(`${why} (the model call failed ${refusedInARow} times in a row)`);
    gaveUp.abort();
  };
  const add = (text: string): void => { output += `${output && !output.endsWith("\n") ? "\n" : ""}${text}`; };
  const read = (line: string): void => {
    if (line.trim() === "") return;
    const got = opencodeLine(line);
    if (!got) {
      add(neutralizeEngineMarkers(line));
      return;
    }
    sessionId = got.sessionId ?? sessionId;
    if (got.text !== undefined) add(got.text);
    if (got.error) errors.push(got.error);
    if (got.events.length > 0) refusedInARow = 0;
    for (const e of got.events) call.emit?.(e);
    process.stdout.write("\n"); // the watcher outside reads any byte as a sign of life; opencode itself is silent until it ends
  };
  const prompt = call.resumeId ? call.prompt : opencodeBaseGuidance(call.cwd) + call.prompt;
  const r = await shellRun(buildOpencodeArgv(prompt, process.env, call.resumeId), {
    cwd: call.cwd,
    signal: call.signal ? AbortSignal.any([call.signal, gaveUp.signal]) : gaveUp.signal,
    onStderr: (chunk) => {
      const lines = (errRest + chunk).split("\n");
      errRest = lines.pop() ?? "";
      lines.forEach(readError);
    },
    onStdout: (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(read);
    },
  });
  read(rest);
  readError(errRest);
  const err = [...other, ...errors].join("\n"), failed = gaveUp.signal.aborted || (errors.length > 0 && output.trim() === "");
  return { exitCode: failed ? 1 : r.exitCode, output: err ? `${err}\n${output}` : output, ...(sessionId ? { sessionId } : {}) };
}

/** opencode: any model behind an OpenAI-style or Anthropic-style endpoint. It has no sandbox of its own, so it starts only in a container. */
export function opencodeAdapter(): AgentAdapter {
  return createAdapter({
    name: "opencode",
    provider: "opencode",
    turn: opencodeTurn,
    capabilities: () => ({ resume: true, usage: "reported", structuredOutput: false, sandboxModes: ["container"], mcp: true, subagents: true, questionEvents: true, contextTokens: null, models: { ids: catalogModelIds("opencode"), any: true } }),
  });
}
