// Shared provider types: the agent contract providers.ts, provider_opencode.ts, provider_acp.ts and agent_loop.ts implement,
// and the provider and tier names start.ts and engine10 read.

// The one provider list (selection order: providers/loader.sh SUPPORTED_PROVIDERS and auto_detect_provider). Dependency-free so any
// caller (loki start, estimate, doctor, failover, the control plane) imports it instead of restating it.
export const PROVIDERS = ["claude", "opencode"] as const;
/** Agents Loki reaches through the Agent Client Protocol (provider_acp.ts). They live in the sandbox image, not on this machine, so they are never picked
 *  by looking at PATH: a run uses one only when it is named. Mirror of PROTOCOL_PROVIDERS in providers/loader.sh. */
export const PROTOCOL_PROVIDERS = ["codex", "gemini"] as const;
export type ProtocolProvider = (typeof PROTOCOL_PROVIDERS)[number];
/** Loki's own loop (agent_loop.ts): any model behind an OpenAI-style or Anthropic-style endpoint, with no agent program. Mirror of LOOP_PROVIDER in providers/loader.sh. */
export const LOOP_PROVIDER = "loki";
/** What a run uses only when it is named, and only from the sandbox image: never looked for on PATH, where `loki` is this command itself. */
export const IMAGE_PROVIDERS = [...PROTOCOL_PROVIDERS, LOOP_PROVIDER] as const;
export type ProviderName = (typeof PROVIDERS)[number] | (typeof IMAGE_PROVIDERS)[number];
export const inSandboxImage = (name: string): boolean => (IMAGE_PROVIDERS as readonly string[]).includes(name);
export const isProtocolProvider = (name: string): name is ProtocolProvider => (PROTOCOL_PROVIDERS as readonly string[]).includes(name);
/** The variables that may hold the person's API key for each of them, best first. The session gets the first name only. A login of the agent's own is never
 *  read: only an API key may be used by another program under the terms Loki read (docs/coding-agents.md). */
export const PROTOCOL_KEYS: Readonly<Record<ProtocolProvider, readonly [string, ...string[]]>> = { codex: ["OPENAI_API_KEY", "CODEX_API_KEY"], gemini: ["GEMINI_API_KEY"] };
/** The variable that holds the key a run on this agent uses; undefined when none is set, and for claude and opencode. */
export function protocolKeyName(provider: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (isProtocolProvider(provider)) return PROTOCOL_KEYS[provider].find((k) => env[k]?.trim());
  if (provider !== LOOP_PROVIDER) return undefined;
  const target = loopTarget((env["LOKI_ACP_MODEL"] ?? "").trim(), env);
  return "why" in target ? undefined : target.keyName;
}
/** Every name --provider and LOKI_PROVIDER take. */
export const VALID_PROVIDERS: ReadonlySet<string> = new Set([...PROVIDERS, ...IMAGE_PROVIDERS]);
/** The variable that carries the model id of a provider that is not Claude Code, passed to its agent as given; null for claude and an unknown name. */
export const agentModelVar = (provider: string): "LOKI_OPENCODE_MODEL" | "LOKI_ACP_MODEL" | null => provider === "opencode" ? "LOKI_OPENCODE_MODEL" : inSandboxImage(provider) ? "LOKI_ACP_MODEL" : null;

/** How Loki's own loop talks to a host: "chat" for the OpenAI-style chat API, "messages" for Anthropic's. */
export type LoopWire = "chat" | "messages";
/** A model host Loki knows by name: a model id that starts with its name goes to url with the key in the first variable of keys that is set. Read by the opencode
 *  adapter and by Loki's own loop. wire: how the loop talks to it; absent when the loop cannot use it. chatUrl: where the chat API is, when that is another path. */
export interface ModelHost { url: string; keys: readonly [string, ...string[]]; wire?: LoopWire; chatUrl?: string }
interface ModelEntry {
  host?: ModelHost;
  /** The address a claude child is pointed at for this name (LOKI_MODEL_ROUTE), and the variable that holds its token. */
  route?: { baseUrl: string; tokenVar?: string };
}
/** The one table of model hosts. Order is the order of the names shown to a person. */
export const MODEL_TABLE: Readonly<Record<string, ModelEntry>> = {
  openrouter: { host: { url: "https://openrouter.ai/api/v1", keys: ["OPENROUTER_API_KEY"], wire: "chat" }, route: { baseUrl: "https://openrouter.ai/api", tokenVar: "OPENROUTER_API_KEY" } },
  anthropic: { host: { url: "https://api.anthropic.com/v1", keys: ["ANTHROPIC_API_KEY"], wire: "messages" } },
  openai: { host: { url: "https://api.openai.com/v1", keys: ["OPENAI_API_KEY"], wire: "chat" } },
  google: { host: { url: "https://generativelanguage.googleapis.com/v1beta", keys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"], wire: "chat", chatUrl: "https://generativelanguage.googleapis.com/v1beta/openai" } },
  deepseek: { host: { url: "https://api.deepseek.com", keys: ["DEEPSEEK_API_KEY"], wire: "chat" } },
  xai: { host: { url: "https://api.x.ai/v1", keys: ["XAI_API_KEY"], wire: "chat" } },
  groq: { host: { url: "https://api.groq.com/openai/v1", keys: ["GROQ_API_KEY"], wire: "chat" } },
  mistral: { host: { url: "https://api.mistral.ai/v1", keys: ["MISTRAL_API_KEY"], wire: "chat" } },
  opencode: { host: { url: "https://opencode.ai/zen/v1", keys: ["OPENCODE_API_KEY"] } },
  ollama: { route: { baseUrl: "http://localhost:11434" } },
  lmstudio: { route: { baseUrl: "http://localhost:1234" } },
  llamacpp: { route: { baseUrl: "http://localhost:8080" } },
  vllm: { route: { baseUrl: "http://localhost:8000" } },
};
/** The host a name stands for, or null. */
export const modelHost = (name: string): ModelHost | null => (Object.hasOwn(MODEL_TABLE, name) ? MODEL_TABLE[name]!.host ?? null : null);
/** Every name that is a model host, in table order. */
export const modelHostNames = (): string[] => Object.keys(MODEL_TABLE).filter((n) => MODEL_TABLE[n]!.host);
/** Where a model's calls go, as the host name a person can say yes to, or null when the id names no host (an id of the agent's own provider). A name the table does
 *  not hold is one the person set up in their agent: it stands for itself, so it needs a yes like any other host. */
export function endpointHostOf(model: string): string | null {
  const slash = model.indexOf("/");
  if (slash <= 0) return null;
  const name = model.slice(0, slash);
  const entry = Object.hasOwn(MODEL_TABLE, name) ? MODEL_TABLE[name]! : null;
  const url = entry?.host?.chatUrl ?? entry?.host?.url ?? entry?.route?.baseUrl;
  if (!url) return name.toLowerCase();
  return new URL(url).host;
}
/** The variables that say where a person's own model server is, and how it talks. An Anthropic-style address is written without its /v1, as Claude Code reads it. */
const OWN_SERVERS = [
  { name: "openai", baseVar: "OPENAI_BASE_URL" },
  { name: "anthropic", baseVar: "ANTHROPIC_BASE_URL" },
] as const;
/** Every variable that can make Loki's own loop ready to run, for a page that says whether it is. */
export const LOOP_READY_VARS: readonly string[] = [...new Set([...modelHostNames().flatMap((n) => { const h = modelHost(n)!; return h.wire ? h.keys : []; }), ...OWN_SERVERS.map((s) => s.baseVar)])];
/** Where Loki's own loop sends a model's calls. */
export interface LoopTarget {
  wire: LoopWire;
  /** The model id as its server knows it. */
  model: string;
  url: string;
  /** Absent: the server is the person's own and no key is set. */
  keyName?: string;
}
/** The endpoint of a model id for Loki's own loop. `openrouter/...` and the other names of the model table go there; any other id goes, whole, to the server that
 *  OPENAI_BASE_URL (or else ANTHROPIC_BASE_URL) names. `openai/<id>` and `anthropic/<id>` go to that server too when its variable is set. */
export function loopTarget(id: string, env: Readonly<Record<string, string | undefined>>): LoopTarget | { why: string } {
  if (id === "") return { why: "no model is named; name one with --model, for example openrouter/deepseek/deepseek-v3.2, or the id your own server gives it with OPENAI_BASE_URL set" };
  const set = (name: string): string => (env[name] ?? "").trim();
  const slash = id.indexOf("/");
  const named = slash > 0 && modelHost(id.slice(0, slash)) !== null ? id.slice(0, slash) : null;
  const own = named === null ? OWN_SERVERS.find((s) => set(s.baseVar) !== "") : OWN_SERVERS.find((s) => s.name === named && set(s.baseVar) !== "");
  const name = named ?? own?.name;
  if (name === undefined) return { why: `the model ${id} names no provider Loki knows (${modelHostNames().filter((h) => modelHost(h)!.wire).join(", ")}), and neither OPENAI_BASE_URL nor ANTHROPIC_BASE_URL says where your own server is` };
  const host = modelHost(name)!;
  if (!host.wire) return { why: `Loki's own loop does not reach ${name}; use --provider opencode for it` };
  const keyName = host.keys.find((k) => set(k) !== "");
  if (!own && !keyName) return { why: `no API key for ${name} is here; export ${host.keys[0]}` };
  const given = own ? set(own.baseVar).replace(/\/+$/, "") : host.chatUrl ?? host.url;
  const url = own && host.wire === "messages" && !given.endsWith("/v1") ? `${given}/v1` : given;
  return { wire: host.wire, model: named === null ? id : id.slice(slash + 1), url, ...(keyName ? { keyName } : {}) };
}

/** Providers that were supported once; each is refused with one migration line. Mirror of REMOVED_PROVIDERS in providers/loader.sh. */
export const REMOVED_PROVIDERS: ReadonlySet<string> = new Set(["cline", "aider"]);
/** Byte-identical to loki_removed_provider_message in providers/loader.sh (tests/min/providers-supported.sh compares them). */
export const removedProviderMessage = (name: string): string =>
  `loki: provider '${name}' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), codex and gemini (in a container, through the Agent Client Protocol), and loki (Loki's own loop, any model behind an API, in a container). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER.\n`;
/** Byte-identical to loki_removed_saved_provider_hint in providers/loader.sh: the second line when the removed name came from .loki/state/provider. */
export const removedSavedProviderHint = (name: string): string =>
  `loki: this project saved provider '${name}' in .loki/state/provider; switch it with: loki provider set claude\n`;
/** The one refusal for a provider name `loki start`/`loki estimate` cannot run: the migration line for a removed one, the supported list otherwise. */
export const unsupportedProviderMessage = (cmd: string, flag: string, name: string): string =>
  REMOVED_PROVIDERS.has(name) ? removedProviderMessage(name) : `${cmd}: unknown ${flag} '${name}' (use one of: ${[...VALID_PROVIDERS].join(", ")})\n`;

export type SessionTier = "planning" | "development" | "fast" | string;

// --- The agent contract -----------------------------------------------------------------------------------------------------
// Every coding agent Loki can run is reached through this one interface. The core (engine10, the checker, the record, deploy) calls nothing else, so a
// new agent is a new adapter and no change anywhere else. Implemented in providers.ts (Claude Code CLI, Claude Agent SDK), provider_opencode.ts,
// provider_acp.ts (every agent that speaks the Agent Client Protocol) and agent_loop.ts (Loki's own loop), over the session mechanics they share (agent_adapter.ts).

/** Where a session runs, as its adapter needs to know it. */
export type AdapterSandbox = "process" | "os-sandbox" | "container";

export interface AdapterCapabilities {
  /** A stopped or finished session can take another message with its context intact. */
  resume: boolean;
  /** "reported": the agent gives token counts, so usage events carry them. "absent": it gives none and no usage event is sent. */
  usage: "reported" | "absent";
  /** What the usage events leave out, in words a person can read; absent when they leave out nothing. */
  usageGap?: string;
  /** The agent itself holds an answer to ModelPolicy.schema. */
  structuredOutput: boolean;
  sandboxModes: readonly AdapterSandbox[];
  mcp: boolean;
  subagents: boolean;
  questionEvents: boolean;
  /** The context window of the model a session would run, or null when the catalog does not say. */
  contextTokens: number | null;
  /** The model ids the catalog lists for this agent; any: true when it also takes ids the catalog does not list. */
  models: { ids: readonly string[]; any: boolean };
}

/** Which model answers and how. The run's own model settings (role pins, tiers, routes) still decide where a field here is absent. */
export interface ModelPolicy {
  tier: SessionTier;
  /** true ONLY for the main session call (the session child sets it). */
  mainLoop?: boolean;
  /** The model gets no tools, cannot edit anything, and no project settings load. */
  textOnly?: boolean;
  /** JSON schema of the answer; only for an adapter whose capabilities say structuredOutput. */
  schema?: Record<string, unknown>;
}

export type AdapterEndCause = "completed" | "failed" | "limit" | "turn_cap" | "stopped";
/** The one stream every adapter gives, whatever its agent prints. */
export type AdapterEvent =
  | { type: "message"; text: string }
  | { type: "tool_call"; tool: string; what?: string }
  /** Read from the worktree's git state before and after the turn (agent_adapter.ts), never from what the agent says it changed. */
  | { type: "file_change"; path: string; change: "added" | "modified" | "deleted" }
  | { type: "usage"; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; model?: string; usd?: number }
  | { type: "question"; text: string }
  | { type: "limit_hit"; text: string; reset_s?: number }
  /** Always the last event of a turn. output: the text the turn captured; stderr: the agent's own error text, when the adapter has it. */
  | { type: "ended"; cause: AdapterEndCause; exitCode: number; output: string; stderr?: string };

export interface AdapterSession {
  readonly provider: ProviderName;
  readonly workdir: string;
  /** The agent's own session id once it has given one; continue() needs it. */
  readonly id: string | null;
}

export interface AgentAdapter {
  /** "claude-cli", "claude-sdk", "opencode", "codex", "gemini", "loki": the name records and result files use. */
  readonly name: string;
  readonly provider: ProviderName;
  capabilities(): AdapterCapabilities;
  /** Starts the first turn. Rejects, with nothing run, when the adapter may not run in this sandbox. */
  start(workdir: string, brief: string, contextFiles: readonly string[], modelPolicy: ModelPolicy, sandbox: AdapterSandbox): Promise<AdapterSession>;
  /** The events of the running (or just finished) turn, up to and including its "ended". */
  events(session: AdapterSession): AsyncIterable<AdapterEvent>;
  /** Another message to the same session. Rejects while a turn is running, or when the adapter cannot resume. */
  continue(session: AdapterSession, message: string): Promise<void>;
  /** Ends the running turn and every process it started. */
  stop(session: AdapterSession): Promise<void>;
}

/** One turn as an adapter's own code gets it from agent_adapter.ts. */
export interface AdapterTurn extends ModelPolicy {
  provider: ProviderName;
  prompt: string;
  cwd: string;
  sandbox: AdapterSandbox;
  /** The agent session to go on with; absent on a first turn. */
  resumeId?: string;
  signal?: AbortSignal;
  emit?: (e: AdapterEvent) => void;
  /** The model calls made so far in this turn, its fix rounds included: one count for a limit a person set (LOKI_E10_MAX_TURNS). */
  asked?: { n: number };
}

export interface AdapterTurnResult {
  exitCode: number;
  /** The text the turn captured (finish line and limit detection read it). */
  output: string;
  /** The agent's own stderr, in memory (never a file the agent can write); only the claude CLI turn sets it (A-113b). */
  stderr?: string;
  sessionId?: string;
  /** Seconds until the limit the agent named clears, when it named one. */
  rateLimitWaitSeconds?: number;
}
