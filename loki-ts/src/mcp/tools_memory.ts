// The memory tools: retrieve, store a pattern, capture a session summary, consolidate, search, timeline, fetch by id, and redact managed memory.
// The store is memory_store.ts (the files under .loki/memory).
import { LokiToolError, type ToolDef } from "./contract.ts";
import * as store from "./memory_store.ts";
import { contextRetrieved } from "./telemetry.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
const clampK = (n: unknown, d: number): number => {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) ? Math.min(1000, Math.max(1, v)) : d;
};

const memoryRetrieve: ToolDef = {
  name: "loki_memory_retrieve",
  description: "Retrieve relevant memories for a task using task-aware retrieval.\nUse it at the start of a task to pull the memories most relevant to what you are about to do, ranked for the task type. Do not use it for exact keyword lookups (use mem_search), for recent history (use mem_timeline) or to fetch known ids (use mem_get).",
  params: [
    { name: "query", type: "string", required: true, description: "Search query describing what you're looking for" },
    { name: "task_type", type: "string", default: "implementation", description: "Type of task (exploration, implementation, debugging, review, refactoring)" },
    { name: "top_k", type: "integer", default: 5, description: "Maximum number of results to return" },
  ],
  untrusted: ["memories"],
  readOnly: true,
  log: ["query", "task_type", "top_k"],
  run: (a) => {
    const base = store.memoryRoot();
    if (!store.memoryExists())
      return { memories: [], message: "Memory system not initialized" };
    const topK = clampK(a["top_k"], 5);
    const results = store.retrieveTaskAware(base, { goal: a["query"], task_type: a["task_type"] }, topK);
    contextRetrieved("loki_memory_retrieve", String(a["query"]), results.map((r) => String(r["id"] ?? "")), { task_type: a["task_type"], top_k: topK });
    return { memories: results, task_type: a["task_type"], count: results.length };
  },
};

const storePattern: ToolDef = {
  name: "loki_memory_store_pattern",
  description: "Store a new semantic pattern learned during this session.\nUse it to save a reusable lesson with its correct and incorrect approach so later sessions can retrieve it. Do not use it to log what happened this session (use loki_memory_capture_session_summary) or to read patterns back (use loki_memory_retrieve).",
  params: [
    { name: "pattern", type: "string", required: true, description: "Brief description of the pattern" },
    { name: "category", type: "string", required: true, description: "Category (api, testing, security, performance, architecture, etc.)" },
    { name: "correct_approach", type: "string", required: true, description: "The correct way to handle this situation" },
    { name: "incorrect_approach", type: "string", default: "", description: "What to avoid (optional)" },
    { name: "confidence", type: "number", default: 0.8, description: "Confidence level 0.0-1.0" },
  ],
  trusted: true,
  log: ["pattern", "category", "confidence"],
  run: (a) => {
    const confidence = Number(a["confidence"]);
    if (!(confidence >= 0 && confidence <= 1))
      throw new LokiToolError("invalid_argument", "confidence must be between 0.0 and 1.0", "Pass a number from 0.0 to 1.0.");
    const base = store.ensureStore();
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const id = store.storePattern(base, {
      id: `pattern-${stamp}-${Math.random().toString(16).slice(2, 10)}`, pattern: a["pattern"], category: a["category"], conditions: [], correct_approach: a["correct_approach"],
      incorrect_approach: a["incorrect_approach"], confidence, source_episodes: [], usage_count: 0, links: [], importance: 0.5, access_count: 0, tenant: "default",
    });
    return { success: true, pattern_id: id };
  },
};

const captureSummary: ToolDef = {
  name: "loki_memory_capture_session_summary",
  description: "Store an episode for the current agent session.\nCall it once at iteration close to record what happened as an episode in the project memory, so work done in interactive sessions is remembered too. Do not use it to store a reusable lesson (use loki_memory_store_pattern) or to distill many episodes into patterns (use loki_consolidate_memory). Goal and tool summary are scrubbed for secrets and cut to 500 and 1000 characters. It is refused when LOKI_MEMORY_CAPTURE_DISABLED is set or .loki/config.json has memory.disabled.",
  params: [
    { name: "goal", type: "string", required: true, description: "Short description of what the session tried to accomplish" },
    { name: "outcome", type: "string", default: "success", description: "One of success, failure, partial" },
    { name: "files_modified", type: "string[]", nullable: true, description: "File paths that were created or edited" },
    { name: "files_read", type: "string[]", nullable: true, description: "File paths that were read for context" },
    { name: "tool_calls_summary", type: "string", nullable: true, description: "Free-text summary of the major actions taken" },
    { name: "duration_seconds", type: "integer", default: 0, description: "Approximate session duration" },
  ],
  trusted: true,
  run: (a) => {
    const base = store.memoryRoot();
    if (store.captureDisabled())
      throw new LokiToolError("disabled", "memory capture disabled (LOKI_MEMORY_CAPTURE_DISABLED or .loki/config.json memory.disabled)", "Unset LOKI_MEMORY_CAPTURE_DISABLED or clear memory.disabled in .loki/config.json to enable capture.");
    let path: string;
    try {
      path = store.ingestFromSummary(base, { goal: String(a["goal"]), outcome: String(a["outcome"]), filesModified: (a["files_modified"] as string[] | null) ?? [], filesRead: (a["files_read"] as string[] | null) ?? [], toolCallsSummary: (a["tool_calls_summary"] as string | null) ?? null, durationSeconds: Number(a["duration_seconds"]) || 0 });
    }
    catch (e) {
      if (e instanceof LokiToolError)
        throw e;
      throw new LokiToolError("internal_error", `ingest failed: ${(e as Error).message}`, "Inspect .loki/memory, then retry.");
    }
    return { episode_path: path };
  },
};

const consolidate: ToolDef = {
  name: "loki_consolidate_memory",
  description: "Run memory consolidation to extract patterns from recent episodes.\nUse it to turn recent episodes into semantic patterns, typically after several sessions have written episodes. Do not use it to record the current session (use loki_memory_capture_session_summary) or to search what is stored (use mem_search).",
  params: [{ name: "since_hours", type: "integer", default: 24, description: "Process episodes from the last N hours" }],
  trusted: true,
  log: ["since_hours"],
  run: (a) => {
    const base = store.ensureStore();
    return store.consolidate(base, Number(a["since_hours"]));
  },
};

const SOURCE_TYPE: Record<string, string> = { episodic: "episode", semantic: "pattern", skills: "skill", anti_patterns: "pattern" };
const COLLECTION_TYPE: Record<string, string> = { episodes: "episode", patterns: "pattern", skills: "skill" };
const memSearch: ToolDef = {
  name: "mem_search",
  description: "Search memory by keyword.\nUse it for fast keyword lookups across stored memory. Do not use it for task-aware ranking (use loki_memory_retrieve), for recent history (use mem_timeline) or to read full entries (use mem_get). Returns compact entries (id, type, summary, score) so a result costs few tokens.",
  params: [
    { name: "query", type: "string", required: true, description: "Search query (plain text)" },
    { name: "collection", type: "string", default: "all", description: "Which memories to search (episodes, patterns, skills, all)" },
    { name: "limit", type: "integer", default: 10, description: "Maximum results to return" },
  ],
  untrusted: ["results"],
  readOnly: true,
  log: ["query", "collection", "limit"],
  run: (a) => {
    const base = store.memoryRoot();
    if (!store.memoryExists())
      return { results: [], message: "Memory system not initialized" };
    const results = store.retrieveTaskAware(base, { goal: a["query"], task_type: "exploration" }, clampK(a["limit"], 10));
    const want = COLLECTION_TYPE[String(a["collection"])];
    const compact: Rec[] = [];
    for (const r of results) {
      const type = SOURCE_TYPE[String(r["_source"])] ?? r["_type"] ?? r["type"] ?? "unknown";
      if (want && type !== want)
        continue;
      const entry: Rec = { id: r["id"] ?? "", type, summary: String(r["goal"] || r["pattern"] || r["description"] || r["name"] || "").slice(0, 200) };
      if (r["_score"])
        entry["score"] = Math.round(r["_score"] * 1000) / 1000;
      if (r["outcome"])
        entry["outcome"] = r["outcome"];
      if (r["category"])
        entry["category"] = r["category"];
      compact.push(entry);
    }
    return { results: compact, count: compact.length };
  },
};

const memTimeline: ToolDef = {
  name: "mem_timeline",
  description: "Get chronological context from memory timeline.\nUse it to see what happened recently, in time order: recent actions, key decisions and episode traces. Do not use it to find entries by keyword (use mem_search) or to rank memories for a task (use loki_memory_retrieve).",
  params: [
    { name: "around_id", type: "string", default: "", description: "Optional memory ID to center the timeline around" },
    { name: "limit", type: "integer", default: 20, description: "Maximum timeline entries to return" },
    { name: "since_hours", type: "integer", default: 24, description: "Only show entries from the last N hours" },
  ],
  untrusted: ["actions", "episodes", "decisions", "active_context"],
  readOnly: true,
  log: ["around_id", "limit", "since_hours"],
  run: (a) => {
    const base = store.memoryRoot();
    if (!store.memoryExists())
      return { timeline: [], message: "Memory system not initialized" };
    const limit = clampK(a["limit"], 20);
    const cutoff = new Date(Date.now() - Number(a["since_hours"]) * 3600000);
    const tl = store.getTimeline(base);
    const episodes: Rec[] = [];
    for (const id of store.listEpisodes(base, cutoff, limit)) {
      const ep = store.loadEpisode(base, id);
      if (!ep)
        continue;
      const ctx: Rec = ep["context"] && typeof ep["context"] === "object" ? ep["context"] : {};
      episodes.push({ id: ep["id"], timestamp: ep["timestamp"], phase: ep["phase"] ?? ctx["phase"] ?? null, goal: String(ep["goal"] ?? ctx["goal"] ?? "").slice(0, 150), outcome: ep["outcome"], duration_seconds: ep["duration_seconds"], files_modified: (ep["files_modified"] ?? []).slice(0, 5) });
    }
    return { actions: (tl["recent_actions"] ?? []).slice(0, limit), episodes, decisions: (tl["key_decisions"] ?? []).slice(0, 10), active_context: tl["active_context"] ?? {} };
  },
};

const memGet: ToolDef = {
  name: "mem_get",
  description: "Fetch full details for one or more memory entries by ID.\nUse it after mem_search or mem_timeline to read full details for the ids you picked. Do not use it to discover entries, because it needs ids (use mem_search or loki_memory_retrieve first).",
  params: [{ name: "ids", type: "string", required: true, description: "Comma-separated list of memory IDs to fetch (at most 20)" }],
  untrusted: ["entries"],
  readOnly: true,
  log: ["ids"],
  run: (a) => {
    const base = store.memoryRoot();
    if (!store.memoryExists())
      return { entries: {}, message: "Memory system not initialized" };
    const ids = String(a["ids"]).split(",").map((s) => s.trim()).filter(Boolean);
    if (!ids.length)
      throw new LokiToolError("invalid_argument", "No IDs provided", "Pass comma-separated ids from mem_search or mem_timeline.");
    const want = ids.slice(0, 20);
    const entries: Rec = {};
    for (const id of want) {
      const ep = store.loadEpisode(base, id);
      if (ep) {
        entries[id] = { ...ep, _type: "episode" };
        continue;
      }
      const pat = store.loadPattern(base, id);
      if (pat) {
        entries[id] = { ...pat, _type: "pattern" };
        continue;
      }
      const sk = store.loadSkill(base, id);
      entries[id] = sk ? { ...sk, _type: "skill" } : null;
    }
    return { entries, found: Object.values(entries).filter((v) => v !== null).length, total_requested: want.length };
  },
};

// ---- Managed memory redaction ----
const VALID_SCOPES = ["user", "org", "all"];
const BETA = "managed-agents-2026-04-01";
type Redactor = {
  stores: () => AsyncIterable<Rec>;
  versions: (storeId: string) => AsyncIterable<Rec>;
  redact: (storeId: string, versionId: string) => Promise<unknown>;
};

/** The managed-memory client: the Anthropic SDK with the managed-agents beta header, 10 second timeout, no retries. */
async function managedRedactor(env: NodeJS.ProcessEnv): Promise<Redactor> {
  const on = (n: string): boolean => (env[n] ?? "").trim().toLowerCase() === "true";
  if (!(on("LOKI_MANAGED_AGENTS") && on("LOKI_MANAGED_MEMORY")))
    throw new LokiToolError("disabled", "loki_memory_redact requires LOKI_MANAGED_AGENTS=true and LOKI_MANAGED_MEMORY=true", "Set both variables to true to use managed memory.");
  const apiKey = (env["ANTHROPIC_API_KEY"] ?? "").trim();
  if (!apiKey)
    throw new LokiToolError("disabled", "ANTHROPIC_API_KEY is not set", "Managed memory needs an API key in the environment of this server.");
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const c = new Anthropic({ apiKey, timeout: 10000, maxRetries: 0, defaultHeaders: { "anthropic-beta": BETA } });
  const ms = c.beta.memoryStores;
  return {
    stores: () => ms.list() as unknown as AsyncIterable<Rec>,
    versions: (id) => ms.memoryVersions.list(id, { view: "full" }) as unknown as AsyncIterable<Rec>,
    redact: (storeId, versionId) => ms.memoryVersions.redact(versionId, { memory_store_id: storeId }),
  };
}

export async function redactMemoryVersions(pattern: string, scope: string, env: NodeJS.ProcessEnv = process.env, redactor?: Redactor): Promise<Rec> {
  const fail = (error: string): Rec => ({ error, redacted_count: 0, errors: [], scanned: 0 });
  if (!VALID_SCOPES.includes(scope))
    return fail(`invalid scope '${scope}'; expected one of ${VALID_SCOPES.join("|")}`);
  if (typeof pattern !== "string" || pattern.length > 512)
    return fail("pattern must be a string of <=512 characters (ReDoS guard)");
  if (/\\[AZ]/.test(pattern))
    return fail("invalid regex: \\A and \\Z are Python syntax and match nothing here; use ^ and $");
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  }
  catch (e) {
    return fail(`invalid regex: ${(e as Error).message}`);
  }
  const client = redactor ?? (await managedRedactor(env));
  const errors: Rec[] = [];
  let redacted = 0;
  let scanned = 0;
  const stores: Rec[] = [];
  try {
    for await (const s of client.stores())
      stores.push(s);
  }
  catch (e) {
    errors.push({ op: "stores_list", error: (e as Error).message });
  }
  for (const s of stores) {
    if (scope !== "all" && String(s["scope"] ?? "").toLowerCase() !== scope)
      continue;
    const sid: string | undefined = s["id"] ?? s["store_id"];
    if (!sid)
      continue;
    const versions: Rec[] = [];
    try {
      for await (const v of client.versions(sid))
        versions.push(v);
    }
    catch (e) {
      errors.push({ op: "versions_list", store_id: sid, error: (e as Error).message });
      continue;
    }
    for (const v of versions) {
      scanned += 1;
      let content = v["content"] ?? v["text"] ?? "";
      if (typeof content !== "string")
        content = JSON.stringify(content);
      if (!re.test(content))
        continue;
      const vid: string | undefined = v["id"] ?? v["memory_version_id"] ?? v["version_id"];
      if (!vid) {
        errors.push({ op: "redact", store_id: sid, error: "no version id" });
        continue;
      }
      try {
        await client.redact(sid, vid);
        redacted += 1;
      }
      catch (e) {
        errors.push({ op: "redact", store_id: sid, memory_version_id: vid, error: (e as Error).message });
      }
    }
  }
  return { redacted_count: redacted, scanned, errors };
}

const memoryRedact: ToolDef = {
  name: "loki_memory_redact",
  description: "Redact memory versions in the managed-agents store whose content matches a regex.\nUse it to redact sensitive content, for example a leaked secret, from managed memory versions that match a regex. Do not use it to read or search memory (use mem_search or loki_memory_retrieve); it needs managed memory enabled (LOKI_MANAGED_AGENTS=true and LOKI_MANAGED_MEMORY=true) and an API key, and is refused otherwise.",
  params: [
    { name: "pattern", type: "string", required: true, description: "Regular expression (JavaScript syntax, at most 512 characters) searched in each version's content" },
    { name: "scope", type: "string", default: "all", description: "One of user, org, or all" },
  ],
  trusted: true,
  run: (a) => redactMemoryVersions(String(a["pattern"]), String(a["scope"])),
};

export const MEMORY_TOOLS: readonly ToolDef[] = [memoryRetrieve, storePattern, captureSummary, consolidate, memSearch, memTimeline, memGet, memoryRedact];
