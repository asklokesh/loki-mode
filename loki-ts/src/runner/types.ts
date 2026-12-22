// Shared provider types: the agent contract providers.ts, provider_opencode.ts and provider_acp.ts implement,
// and the provider and tier names start.ts and engine10 read.

// The one provider list (selection order: providers/loader.sh SUPPORTED_PROVIDERS and auto_detect_provider). Dependency-free so any
// caller (loki start, estimate, doctor, failover, the control plane) imports it instead of restating it.
export const PROVIDERS = ["claude", "opencode"] as const;
/** Agents Loki reaches through the Agent Client Protocol (provider_acp.ts). They live in the sandbox image, not on this machine, so they are never picked
 *  by looking at PATH: a run uses one only when it is named. Mirror of PROTOCOL_PROVIDERS in providers/loader.sh. */
export const PROTOCOL_PROVIDERS = ["codex", "gemini"] as const;
export type ProtocolProvider = (typeof PROTOCOL_PROVIDERS)[number];
export type ProviderName = (typeof PROVIDERS)[number] | ProtocolProvider;
export const isProtocolProvider = (name: string): name is ProtocolProvider => (PROTOCOL_PROVIDERS as readonly string[]).includes(name);
/** The variables that may hold the person's API key for each of them, best first. The session gets the first name only. A login of the agent's own is never
 *  read: only an API key may be used by another program under the terms Loki read (docs/coding-agents.md). */
export const PROTOCOL_KEYS: Readonly<Record<ProtocolProvider, readonly [string, ...string[]]>> = { codex: ["OPENAI_API_KEY", "CODEX_API_KEY"], gemini: ["GEMINI_API_KEY"] };
/** The variable that holds the key a run on this agent uses; undefined when none is set, and for any other provider. */
export const protocolKeyName = (provider: string, env: Readonly<Record<string, string | undefined>>): string | undefined => isProtocolProvider(provider) ? PROTOCOL_KEYS[provider].find((k) => env[k]?.trim()) : undefined;
/** Every name --provider and LOKI_PROVIDER take. */
export const VALID_PROVIDERS: ReadonlySet<string> = new Set([...PROVIDERS, ...PROTOCOL_PROVIDERS]);
/** The variable that carries the model id of a provider that is not Claude Code, passed to its agent as given; null for claude and an unknown name. */
export const agentModelVar = (provider: string): "LOKI_OPENCODE_MODEL" | "LOKI_ACP_MODEL" | null => provider === "opencode" ? "LOKI_OPENCODE_MODEL" : isProtocolProvider(provider) ? "LOKI_ACP_MODEL" : null;
/** Providers that were supported once; each is refused with one migration line. Mirror of REMOVED_PROVIDERS in providers/loader.sh. */
export const REMOVED_PROVIDERS: ReadonlySet<string> = new Set(["cline", "aider"]);
/** Byte-identical to loki_removed_provider_message in providers/loader.sh (tests/min/providers-supported.sh compares them). */
export const removedProviderMessage = (name: string): string =>
  `loki: provider '${name}' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), and codex and gemini (in a container, through the Agent Client Protocol). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER.\n`;
/** Byte-identical to loki_removed_saved_provider_hint in providers/loader.sh: the second line when the removed name came from .loki/state/provider. */
export const removedSavedProviderHint = (name: string): string =>
  `loki: this project saved provider '${name}' in .loki/state/provider; switch it with: loki provider set claude\n`;
/** The one refusal for a provider name `loki start`/`loki estimate` cannot run: the migration line for a removed one, the supported list otherwise. */
export const unsupportedProviderMessage = (cmd: string, flag: string, name: string): string =>
  REMOVED_PROVIDERS.has(name) ? removedProviderMessage(name) : `${cmd}: unknown ${flag} '${name}' (use one of: ${[...VALID_PROVIDERS].join(", ")})\n`;

export type SessionTier = "planning" | "development" | "fast" | string;

// --- The agent contract -----------------------------------------------------------------------------------------------------
// Every coding agent Loki can run is reached through this one interface. The core (engine10, the checker, the record, deploy) calls nothing else, so a
// new agent is a new adapter and no change anywhere else. Implemented in providers.ts (Claude Code CLI, Claude Agent SDK), provider_opencode.ts and
// provider_acp.ts (every agent that speaks the Agent Client Protocol), over the session mechanics they share (agent_adapter.ts).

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
  /** "claude-cli", "claude-sdk", "opencode", "codex", "gemini": the name records and result files use. */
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
