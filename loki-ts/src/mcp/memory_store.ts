// The project memory the MCP memory tools read and write, in TypeScript: the same files under .loki/memory that memory/*.py wrote
// (episodic/<date>/task-<id>.json, semantic/patterns.json, skills/*.json, index.json, timeline.json), so a store written by either side is read by the other.
// What it keeps from memory/: the file layout, task-type detection and weights, keyword retrieval with the importance, confidence, outcome and recency
// factors, the lightweight index and timeline updates, capture scrubbing, and consolidation by task type with merge and links. What it does not carry:
// the optional embedding and vector-index retrieval path (the MCP tools never turned it on), per-namespace stores and the cross-project index.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { atomicWriteJson, isRecord, readRecord, readState, withFileLockSync } from "../util/atomic.ts";
import { LokiToolError, safePathJoin, validatePath } from "./contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Rec = Record<string, any>;
let readOnly = false;

/** Read-only mode (loki mcp --read-only): no memory write goes through. */
export const setMemoryReadOnly = (on: boolean): void => { readOnly = on; };
const writable = (): void => { if (readOnly)
  throw new LokiToolError("forbidden", "read-only mode: memory is not writable", "Start the server without --read-only to write memory."); };
/** The store folder: the project's .loki/memory, or the folder LOKI_MEMORY_BASE_PATH names (repositories of one app share it), as memory/storage.py does. */
export const memoryRoot = (): string => process.env["LOKI_MEMORY_BASE_PATH"] || safePathJoin(".loki", "memory");
export const memoryExists = (): boolean => existsSync(memoryRoot());
const nowIso = (): string => new Date().toISOString();
const uid8 = (): string => randomBytes(4).toString("hex");

export const readJson = (file: string): Rec | null => readRecord(file);

/** The record a writer adds to: `fresh` only when there is no file yet. A file that is there and cannot be read is left as it is, never written over. */
function docOr(file: string, fresh: Rec): Rec {
  const r = readState(file, isRecord);
  if (r.why === null) return r.value;
  if (r.why === "missing") return fresh;
  throw new LokiToolError("unreadable", `${file} cannot be read as a memory record, so nothing was written to it. It was left as it is`, "Fix the file or move it aside, then run this again.");
}

/** A path of the store as it may be written: in the project's own store no link inside it leads out of the project. */
const inStore = (path: string): string => (process.env["LOKI_MEMORY_BASE_PATH"] ? path : validatePath(path));

function writeJson(file: string, data: unknown): void {
  writable();
  inStore(file);
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteJson(file, data);
}

const listJson = (dir: string): string[] => { try {
  return readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
}
catch {
  return [];
} };
const listDirs = (dir: string): string[] => { try {
  return readdirSync(dir).filter((n) => { try {
    return statSync(join(dir, n)).isDirectory();
  }
  catch {
    return false;
  } }).sort();
}
catch {
  return [];
} };
const lc = (v: unknown): string => (typeof v === "string" ? v : "").toLowerCase();
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const sanitizeId = (id: unknown): string => String(id).replace(/[^A-Za-z0-9_-]/g, "_");

// ---- Lifecycle: an expired record is never returned ----
function expiresAt(r: Rec): number | null {
  const t = r["expires_at"] ? Date.parse(String(r["expires_at"])) : r["ttl_seconds"] != null && r["created_at"] ? Date.parse(String(r["created_at"])) + Number(r["ttl_seconds"]) * 1000 : NaN;
  return Number.isFinite(t) ? t : null;
}

const isExpired = (r: Rec): boolean => {
  const t = expiresAt(r);
  return t !== null && t <= Date.now();
};

// ---- Initialize the store (the layout engine.initialize made) ----
export function ensureStore(): string {
  writable();
  const base = memoryRoot();
  for (const d of ["episodic", "semantic", "skills", "ledgers", "handoffs", "learnings"])
    mkdirSync(inStore(join(base, d)), { recursive: true });
  const seed = (file: string, data: Rec): void => { if (readState(file).why === "missing") writeJson(file, data); }; // a file that cannot be read is left as it is
  seed(join(base, "index.json"), { version: "1.1.0", last_updated: nowIso(), topics: [], total_memories: 0, total_tokens_available: 0 });
  seed(join(base, "timeline.json"), { version: "1.1.0", last_updated: nowIso(), recent_actions: [], key_decisions: [], active_context: { current_focus: null, blocked_by: [], next_up: [] } });
  seed(join(base, "semantic", "patterns.json"), { patterns: [] });
  seed(join(base, "semantic", "anti-patterns.json"), { anti_patterns: [] });
  return base;
}

// ---- Episodes ----
export function loadEpisode(base: string, id: string): Rec | null {
  const file = `task-${sanitizeId(id)}.json`;
  for (const d of listDirs(join(base, "episodic"))) {
    const p = join(base, "episodic", d, file);
    if (existsSync(p)) {
      const r = readJson(p);
      if (r)
        return r;
    }
  }
  return null;
}

/** Episode ids, newest first; `since` keeps only date folders from that day on. */
export function listEpisodes(base: string, since: Date | null, limit: number): string[] {
  const out: string[] = [];
  const sinceDay = since ? Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()) : null;
  for (const d of listDirs(join(base, "episodic")).reverse()) {
    if (sinceDay !== null) {
      const day = Date.parse(`${d}T00:00:00Z`);
      if (!Number.isFinite(day) || day < sinceDay)
        continue;
    }
    for (const f of listJson(join(base, "episodic", d)).filter((n) => n.startsWith("task-")).reverse()) {
      out.push(f.slice(0, -".json".length).replace(/^task-/, ""));
      if (out.length >= limit)
        return out;
    }
  }
  return out;
}

export function loadPatterns(base: string): Rec[] {
  const data = readJson(join(base, "semantic", "patterns.json"));
  return Array.isArray(data?.["patterns"]) ? (data["patterns"] as unknown[]).filter((p): p is Rec => !!p && typeof p === "object") : [];
}

export const loadPattern = (base: string, id: string): Rec | null => loadPatterns(base).find((p) => p["id"] === id) ?? null;

export function loadSkills(base: string): Rec[] {
  return listJson(join(base, "skills")).map((n) => readJson(join(base, "skills", n))).filter((r): r is Rec => r !== null);
}

export const loadSkill = (base: string, id: string): Rec | null => loadSkills(base).find((s) => s["id"] === id) ?? null;

function savePattern(base: string, pattern: Rec): string {
  writable();
  const file = join(base, "semantic", "patterns.json");
  mkdirSync(dirname(file), { recursive: true });
  const id = String(pattern["id"] || `pattern-${nowIso().replace(/\D/g, "").slice(0, 14)}-${uid8()}`);
  const data: Rec = { ...pattern, id, created_at: pattern["created_at"] ?? nowIso(), _namespace: "default", tenant: pattern["tenant"] || "default" };
  withFileLockSync(file, () => {
    const cur = docOr(file, { version: "1.1.0", patterns: [] });
    const list: Rec[] = Array.isArray(cur["patterns"]) ? cur["patterns"] : [];
    const i = list.findIndex((p) => p && p["id"] === id);
    if (i >= 0)
      list[i] = data;
    else
      list.push(data);
    cur["patterns"] = list;
    cur["last_updated"] = nowIso();
    atomicWriteJson(file, cur);
  });
  return id;
}

function updateIndexWithEpisode(base: string, ep: Rec): void {
  const file = join(base, "index.json");
  withFileLockSync(file, () => {
    const index = docOr(file, { version: "1.1.0", topics: [], total_memories: 0 });
    const ctx: Rec = ep["context"] && typeof ep["context"] === "object" ? ep["context"] : {};
    const phase = lc(ctx["phase"] || ep["phase"] || "general") || "general";
    const goal = String(ctx["goal"] || ep["goal"] || "").slice(0, 200);
    const now = nowIso();
    const id: string | undefined = ep["id"];
    const cost = num(ep["cost_usd"], 0);
    const tokens = Math.trunc(num(ep["tokens_used"], 0));
    const files: string[] = Array.isArray(ep["files_modified"]) ? ep["files_modified"] : [];
    const topics: Rec[] = Array.isArray(index["topics"]) ? index["topics"] : (index["topics"] = []);
    const found = topics.find((t) => t["id"] === phase);
    if (!found) {
      topics.push({ id: phase, summary: goal || `Activity in phase ${phase}`, episode_ids: id ? [id] : [], episode_count: 1, total_cost_usd: cost, total_tokens: tokens, files_touched: files.slice(0, 20), first_seen: now, last_accessed: now, relevance_score: 0.5 });
      if (id)
        index["total_memories"] = num(index["total_memories"], 0) + 1;
    }
    else {
      const ids: string[] = Array.isArray(found["episode_ids"]) ? found["episode_ids"] : (found["episode_ids"] = []);
      if (id && !ids.includes(id)) {
        ids.push(id);
        found["episode_count"] = num(found["episode_count"], 0) + 1;
        found["total_cost_usd"] = num(found["total_cost_usd"], 0) + cost;
        found["total_tokens"] = num(found["total_tokens"], 0) + tokens;
        index["total_memories"] = num(index["total_memories"], 0) + 1;
      }
      found["files_touched"] = [...new Set([...(found["files_touched"] ?? []), ...files.slice(0, 20)])].sort().slice(0, 50);
      found["last_accessed"] = now;
    }
    index["last_updated"] = now;
    atomicWriteJson(file, index);
  });
}

function updateIndexWithPattern(base: string, pattern: Rec): void {
  const file = join(base, "index.json");
  withFileLockSync(file, () => {
    const index = docOr(file, { version: "1.0", topics: [], total_memories: 0, total_tokens_available: 0 });
    const category = String(pattern["category"] ?? "general");
    const topics: Rec[] = Array.isArray(index["topics"]) ? index["topics"] : (index["topics"] = []);
    const found = topics.find((t) => t["id"] === category);
    const conf = num(pattern["confidence"], 0.5);
    if (found) {
      found["last_accessed"] = nowIso();
      found["relevance_score"] = Math.max(num(found["relevance_score"], 0.5), conf);
    }
    else {
      topics.push({ id: category, summary: `Patterns for ${category}`, relevance_score: conf, last_accessed: nowIso(), token_count: Math.floor(JSON.stringify(pattern).length / 4) });
      index["total_memories"] = num(index["total_memories"], 0) + 1;
    }
    index["last_updated"] = nowIso();
    atomicWriteJson(file, index);
  });
}

function updateTimeline(base: string, action: Rec): void {
  const file = join(base, "timeline.json");
  withFileLockSync(file, () => {
    const tl = docOr(file, { version: "1.1.0", recent_actions: [], key_decisions: [], active_context: {} });
    const act: Rec = { ...action, timestamp: action["timestamp"] ?? nowIso() };
    tl["recent_actions"] = [act, ...(Array.isArray(tl["recent_actions"]) ? tl["recent_actions"] : [])].slice(0, 100);
    if (act["is_key_decision"])
      tl["key_decisions"] = [act, ...(Array.isArray(tl["key_decisions"]) ? tl["key_decisions"] : [])].slice(0, 50);
    tl["last_updated"] = nowIso();
    atomicWriteJson(file, tl);
  });
}

export function storeEpisode(base: string, ep: Rec): string {
  writable();
  const stamp = String(ep["timestamp"] ?? nowIso());
  const date = /^\d{4}-\d{2}-\d{2}$/.test(stamp.slice(0, 10)) ? stamp.slice(0, 10) : nowIso().slice(0, 10);
  const id = String(ep["id"] || `ep-${date}-${uid8()}`);
  const data: Rec = { ...ep, id, _namespace: "default", tenant: ep["tenant"] || "default" };
  writeJson(join(base, "episodic", date, `task-${sanitizeId(id)}.json`), data);
  const ctx: Rec = data["context"] ?? {};
  updateTimeline(base, { timestamp: data["timestamp"] ?? nowIso(), action: String(ctx["goal"] || "Task completed").slice(0, 100), outcome: data["outcome"] ?? "unknown", topic_id: ctx["phase"] || "general" });
  updateIndexWithEpisode(base, data);
  return id;
}

export function storePattern(base: string, pattern: Rec): string {
  const id = savePattern(base, pattern);
  updateIndexWithPattern(base, pattern);
  return id;
}

/** Rebuild index.json from the episodes and patterns on disk, with the fields the two update functions write. */
export function rebuildIndex(base: string): { total_memories: number } {
  writable();
  const file = join(base, "index.json");
  writeJson(file, { version: "1.1.0", last_updated: nowIso(), topics: [], total_memories: 0, total_tokens_available: 0 });
  for (const id of listEpisodes(base, null, Number.MAX_SAFE_INTEGER)) {
    const ep = loadEpisode(base, id);
    if (ep)
      updateIndexWithEpisode(base, ep);
  }
  for (const p of loadPatterns(base))
    updateIndexWithPattern(base, p);
  return { total_memories: num(readJson(file)?.["total_memories"], 0) };
}

export function getStats(base: string): Rec {
  const index = readJson(join(base, "index.json")) ?? {};
  let episodic = 0;
  for (const d of listDirs(join(base, "episodic")))
    episodic += listJson(join(base, "episodic", d)).filter((n) => n !== "index.json").length;
  const anti = readJson(join(base, "semantic", "anti-patterns.json"));
  const unreadable = ["index.json", "semantic/patterns.json", "semantic/anti-patterns.json"].filter((f) => { const why = readState(join(base, f), isRecord).why; return why === "unreadable" || why === "wrong shape"; });
  return {
    ...(unreadable.length ? { unreadable, note: "these files cannot be read, so their counts are not known" } : {}),
    episodic_count: episodic,
    semantic_pattern_count: unreadable.includes("semantic/patterns.json") ? null : loadPatterns(base).length,
    anti_pattern_count: unreadable.includes("semantic/anti-patterns.json") ? null : Array.isArray(anti?.["anti_patterns"]) ? anti["anti_patterns"].length : 0,
    skill_count: (() => { try {
      return readdirSync(join(base, "skills")).filter((n) => n.endsWith(".md")).length;
    }
    catch {
      return 0;
    } })(),
    total_memories: unreadable.includes("index.json") ? null : index["total_memories"] ?? 0,
    total_tokens: unreadable.includes("index.json") ? null : index["total_tokens_available"] ?? 0,
    last_updated: index["last_updated"] ?? null,
  };
}

export function getTimeline(base: string): Rec {
  return readJson(join(base, "timeline.json")) ?? { version: "1.1.0", last_updated: null, recent_actions: [], key_decisions: [], active_context: {} };
}

// ---- Retrieval ----
const TASK_STRATEGIES: Record<string, Record<string, number>> = {
  exploration: { episodic: 0.6, semantic: 0.3, skills: 0.1, anti_patterns: 0.0 },
  implementation: { episodic: 0.15, semantic: 0.5, skills: 0.35, anti_patterns: 0.0 },
  debugging: { episodic: 0.4, semantic: 0.2, skills: 0.0, anti_patterns: 0.4 },
  review: { episodic: 0.3, semantic: 0.5, skills: 0.0, anti_patterns: 0.2 },
  refactoring: { episodic: 0.25, semantic: 0.45, skills: 0.3, anti_patterns: 0.0 },
};

const TASK_SIGNALS: Record<string, {
  keywords: string[];
  actions: string[];
  phases: string[];
}> = {
  exploration: { keywords: ["explore", "understand", "research", "investigate", "analyze", "discover", "find", "what is", "how does", "architecture", "structure", "overview"], actions: ["read_file", "search", "list_files"], phases: ["planning", "discovery", "research"] },
  implementation: { keywords: ["implement", "create", "build", "add", "write", "develop", "make", "construct", "new feature"], actions: ["write_file", "create_file", "edit_file"], phases: ["development", "implementation", "coding"] },
  debugging: { keywords: ["fix", "debug", "error", "bug", "issue", "broken", "failing", "crash", "exception", "investigate error"], actions: ["run_test", "check_logs", "trace"], phases: ["debugging", "troubleshooting", "fixing"] },
  review: { keywords: ["review", "check", "validate", "verify", "audit", "inspect", "quality", "standards", "lint"], actions: ["diff", "review_pr", "check_style"], phases: ["review", "qa", "validation"] },
  refactoring: { keywords: ["refactor", "restructure", "reorganize", "clean up", "improve structure", "extract", "rename", "move"], actions: ["rename", "move_file", "extract_function"], phases: ["refactoring", "cleanup", "optimization"] },
};

const OUTCOME_FACTOR: Record<string, number> = { success: 1.2, failure: 0.7 };
const KEYWORD_SCAN_MAX_EPISODES = 2000;

export function detectTaskType(ctx: Rec): string {
  const goal = lc(ctx["goal"]);
  const action = lc(ctx["action_type"]);
  const phase = lc(ctx["phase"]);
  let best = "implementation";
  let bestScore = 0;
  for (const [type, s] of Object.entries(TASK_SIGNALS)) {
    let score = 0;
    for (const k of s.keywords)
      if (goal.includes(k))
        score += 2;
    for (const a of s.actions)
      if (action.includes(a))
        score += 3;
    for (const p of s.phases)
      if (phase.includes(p))
        score += 4;
    if (score > bestScore) {
      best = type;
      bestScore = score;
    }
  }
  return bestScore === 0 ? "implementation" : best;
}

const hits = (kws: string[], text: string, w: number): number => kws.reduce((n, k) => n + (text.includes(k) ? w : 0), 0);

function keywordEpisodic(base: string, kws: string[]): Rec[] {
  const out: Rec[] = [];
  let scanned = 0;
  for (const d of listDirs(join(base, "episodic")).reverse()) {
    if (scanned >= KEYWORD_SCAN_MAX_EPISODES)
      break;
    for (const f of listJson(join(base, "episodic", d))) {
      if (f === "index.json")
        continue;
      if (scanned >= KEYWORD_SCAN_MAX_EPISODES)
        break;
      scanned += 1;
      const data = readJson(join(base, "episodic", d, f));
      if (!data)
        continue;
      const ctx: Rec = data["context"] && typeof data["context"] === "object" ? data["context"] : {};
      const score = hits(kws, lc(ctx["goal"]), 1) + hits(kws, lc(ctx["phase"]), 0.5);
      if (score > 0 && !isExpired(data))
        out.push({ ...data, _score: score, _source: "episodic" });
    }
  }
  return out;
}

function keywordSemantic(base: string, kws: string[]): Rec[] {
  const out: Rec[] = [];
  for (const p of loadPatterns(base)) {
    if (lc(p["category"]) === "anti-pattern")
      continue;
    let score = hits(kws, lc(p["pattern"]), 1) + hits(kws, lc(p["category"]), 0.5) + hits(kws, lc(p["correct_approach"]), 0.3);
    score *= p["confidence"] == null ? 0.5 : num(p["confidence"], 0.5);
    if (score > 0 && !isExpired(p))
      out.push({ ...p, _score: score, _source: "semantic" });
  }
  return out;
}

function keywordSkills(base: string, kws: string[]): Rec[] {
  const out: Rec[] = [];
  for (const d of loadSkills(base)) {
    const steps = (Array.isArray(d["steps"]) ? d["steps"] : []).filter((s: unknown) => typeof s === "string").join(" ").toLowerCase();
    const score = hits(kws, lc(d["name"]), 2) + hits(kws, lc(d["description"]), 1) + hits(kws, steps, 0.5);
    if (score > 0 && !isExpired(d))
      out.push({ ...d, _score: score, _source: "skills" });
  }
  return out;
}

function keywordAnti(base: string, kws: string[]): Rec[] {
  const out: Rec[] = [];
  const legacy = readJson(join(base, "semantic", "anti-patterns.json"));
  const patterns = loadPatterns(base);
  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  const key = (r: Rec): string => [r["what_fails"] ?? r["incorrect_approach"] ?? r["pattern"] ?? "", r["why"] ?? r["description"] ?? "", r["prevention"] ?? r["correct_approach"] ?? ""].map((x) => String(x).trim().toLowerCase()).join("\u0000");
  for (const p of patterns)
    if (p["category"] === "anti-pattern") {
      if (p["id"])
        seenIds.add(String(p["id"]));
      seenContent.add(key(p));
    }
  for (const a of Array.isArray(legacy?.["anti_patterns"]) ? (legacy["anti_patterns"] as unknown[]) : []) {
    if (!a || typeof a !== "object")
      continue;
    const r = a as Rec;
    if ((r["id"] && seenIds.has(String(r["id"]))) || seenContent.has(key(r)))
      continue;
    const score = hits(kws, lc(r["what_fails"]), 2) + hits(kws, lc(r["why"]), 1) + hits(kws, lc(r["prevention"]), 1);
    if (score > 0 && !isExpired(r))
      out.push({ ...r, _score: score, _source: "anti_patterns" });
  }
  for (const p of patterns) {
    if (p["category"] !== "anti-pattern")
      continue;
    const score = hits(kws, lc(p["incorrect_approach"] || p["pattern"]), 2) + hits(kws, lc(p["description"]), 1) + hits(kws, lc(p["correct_approach"]), 1);
    if (score > 0 && !isExpired(p))
      out.push({ ...p, _score: score, _source: "anti_patterns", what_fails: p["incorrect_approach"] || p["pattern"] || "", why: p["description"] ?? "", prevention: p["correct_approach"] ?? "" });
  }
  return out;
}

function buildQuery(ctx: Rec): string {
  const parts: string[] = [];
  if (ctx["goal"])
    parts.push(String(ctx["goal"]));
  if (ctx["phase"])
    parts.push(`phase: ${ctx["phase"]}`);
  if (ctx["action_type"])
    parts.push(`action: ${ctx["action_type"]}`);
  if (Array.isArray(ctx["files"])) {
    const f = ctx["files"].slice(0, 3).filter((x: unknown) => typeof x === "string");
    if (f.length)
      parts.push(`files: ${f.join(", ")}`);
  }
  return parts.join(" ");
}

function scoreResult(r: Rec, weights: Record<string, number>): number {
  const source = String(r["_source"] ?? "");
  const weight = weights[source === "procedural" ? "skills" : source] ?? 0;
  const base = r["_score"] == null ? 0.5 : num(r["_score"], 0.5);
  const importance = r["importance"] == null ? 0.5 : num(r["importance"], 0.5);
  const confidence = r["confidence"] == null ? 1.0 : num(r["confidence"], 1.0);
  return base * weight * (0.7 + 0.3 * importance) * confidence * (OUTCOME_FACTOR[String(r["outcome"])] ?? 1.0);
}

function boostOnRetrieval(m: Rec, boost: number): void {
  m["last_accessed"] = nowIso();
  m["access_count"] = num(m["access_count"], 0) + 1;
  const cur = m["importance"] == null ? 0.5 : num(m["importance"], 0.5);
  m["importance"] = Math.round(Math.min(1, cur + boost * (1 - cur)) * 1000) / 1000;
}

/** Task-aware retrieval across episodes, patterns, skills and anti-patterns. The ranking is not persisted: a read never reinforces importance. */
export function retrieveTaskAware(base: string, ctx: Rec, topK: number): Rec[] {
  const type = detectTaskType(ctx);
  const weights = TASK_STRATEGIES[type] ?? TASK_STRATEGIES["implementation"]!;
  const kws = buildQuery(ctx).split(/\s+/).filter(Boolean).map((k) => k.toLowerCase());
  const k2 = Math.max(1, Math.trunc(topK * 2));
  const by: Record<string, Rec[]> = {};
  const byScore = (xs: Rec[]): Rec[] => xs.sort((a, b) => num(b["_score"], 0) - num(a["_score"], 0)).slice(0, k2);
  if ((weights["episodic"] ?? 0) > 0)
    by["episodic"] = byScore(keywordEpisodic(base, kws));
  if ((weights["semantic"] ?? 0) > 0)
    by["semantic"] = byScore(keywordSemantic(base, kws));
  if ((weights["skills"] ?? 0) > 0)
    by["skills"] = byScore(keywordSkills(base, kws));
  if ((weights["anti_patterns"] ?? 0) > 0)
    by["anti_patterns"] = byScore(keywordAnti(base, kws));
  let all: Rec[] = [];
  for (const [coll, items] of Object.entries(by))
    for (const it of items) {
      const c = { ...it };
      c["_source"] ??= coll;
      c["_weighted_score"] = scoreResult(c, weights);
      all.push(c);
    }
  all.sort((a, b) => b["_weighted_score"] - a["_weighted_score"]);
  const seen = new Set<unknown>();
  all = all.filter((it) => {
    if (it["id"] == null)
      return true;
    if (seen.has(it["id"]))
      return false;
    seen.add(it["id"]);
    return true;
  }).slice(0, topK);
  const now = Date.now();
  for (const r of all) {
    const ts = r["timestamp"] || r["last_used"];
    if (!ts)
      continue;
    const t = Date.parse(String(ts));
    if (!Number.isFinite(t))
      continue;
    const age = (now - t) / 86400000;
    if (age >= 0 && age < 30)
      r["_weighted_score"] = (r["_weighted_score"] ?? r["_score"] ?? 0.5) * (1 + 0.1 * (1 - age / 30));
  }
  all.sort((a, b) => num(b["_weighted_score"], 0) - num(a["_weighted_score"], 0));
  for (const r of all.slice(0, topK))
    boostOnRetrieval(r, 0.05);
  return all.slice(0, topK);
}

// ---- Capture (an episode from a summary) ----
const CREDENTIAL_RE = /(api[_-]?key|secret|password|token|private[_-]?key|credential|bearer)/i;
const HIGH_ENTROPY_RE = /sk-[A-Za-z0-9_-]{16,}|pk_[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|ghs_[A-Za-z0-9]{16,}|xox[bpoa]-[A-Za-z0-9-]{16,}|AIza[A-Za-z0-9_-]{32,}|AKIA[A-Z0-9]{12,}/g;

export function scrub(text: string): string {
  if (!text)
    return text;
  return text.split(/\s+/).filter(Boolean).map((tok) => (CREDENTIAL_RE.test(tok) ? "[REDACTED]" : tok.replace(HIGH_ENTROPY_RE, "[REDACTED]"))).join(" ");
}

const SENSITIVE_DIRS = ["/.aws/", "/.ssh/", "/.gnupg/", "/.docker/config", "/credentials", "/.netrc", "/.npmrc", "/.pypirc"];
const SENSITIVE_BASENAMES = [".env", ".env.local", ".env.production", ".env.development", ".env.staging", "credentials", "credentials.json", "secrets.json", "id_rsa", "id_ed25519", "private.key"];

export function scrubPath(path: string): string {
  if (!path)
    return path;
  const norm = path.replace(/\\/g, "/");
  const slash = path.lastIndexOf("/");
  const head = slash >= 0 ? path.slice(0, slash) : "";
  if (SENSITIVE_DIRS.some((s) => norm.toLowerCase().includes(s)))
    return head ? `${head}/[REDACTED:sensitive-dir]` : "[REDACTED:sensitive-dir]";
  const baseName = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
  if (SENSITIVE_BASENAMES.includes(baseName) || baseName.startsWith(".env"))
    return head ? `${head}/[REDACTED:sensitive-file]` : "[REDACTED:sensitive-file]";
  return path;
}

/** True when capture is switched off by LOKI_MEMORY_CAPTURE_DISABLED or the project's .loki/config.json (an unreadable config suppresses capture). */
export function captureDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(true|1|yes)$/i.test(env["LOKI_MEMORY_CAPTURE_DISABLED"] ?? ""))
    return true;
  const cfg = safePathJoin(".loki", "config.json");
  if (existsSync(cfg)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(cfg, "utf8"));
    }
    catch {
      return true;
    }
    const mem = parsed && typeof parsed === "object" ? (parsed as Rec)["memory"] : null;
    if (mem && typeof mem === "object" && (mem as Rec)["disabled"] === true)
      return true;
  }
  return false;
}

export interface SummaryInput {
  goal: string;
  outcome: string;
  filesModified: string[];
  filesRead: string[];
  toolCallsSummary: string | null;
  durationSeconds: number;
}

/** Store an episode built from explicit summary fields; returns the file written. */
export function ingestFromSummary(base: string, s: SummaryInput): string {
  ensureStore();
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const id = `ep-${date}-${uid8()}`;
  const taskId = `mcp-capture-${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const modified = s.filesModified.map((p) => scrubPath(scrub(p)));
  const read = s.filesRead.map((p) => scrubPath(scrub(p)));
  const goal = scrub(s.goal).slice(0, 500);
  const ep: Rec = {
    id, task_id: taskId, timestamp: now.toISOString(), duration_seconds: Math.max(0, Math.trunc(s.durationSeconds)), agent: "claude-code-mcp",
    context: { phase: "INTERACTIVE", goal, files_involved: [...new Set([...read, ...modified])] },
    action_log: s.toolCallsSummary ? [{ t: 0, action: "mcp-summary", target: scrub(s.toolCallsSummary).slice(0, 1000), result: "" }] : [],
    outcome: ["success", "failure", "partial"].includes(s.outcome) ? s.outcome : "success",
    errors_encountered: [], artifacts_produced: [], git_commit: null, tokens_used: 0, files_read: read, files_modified: modified, importance: 0.5, access_count: 0,
  };
  storeEpisode(base, ep);
  return join(base, "episodic", date, `task-${sanitizeId(id)}.json`);
}

// ---- Consolidation: episodes into patterns ----
interface Ep {
  id: string;
  goal: string;
  agent: string;
  phase: string;
  outcome: string;
  actions: string[];
  errors: Rec[];
  files: string[];
}

const toEp = (d: Rec): Ep => {
  const ctx: Rec = d["context"] && typeof d["context"] === "object" ? d["context"] : {};
  return {
    id: String(d["id"] ?? ""), goal: String(ctx["goal"] ?? d["goal"] ?? ""), agent: String(d["agent"] ?? ""), phase: String(ctx["phase"] ?? d["phase"] ?? ""), outcome: String(d["outcome"] ?? "success"),
    actions: (Array.isArray(d["action_log"]) ? d["action_log"] : []).map((a: Rec) => String(a?.["action"] ?? a?.["tool"] ?? "")),
    errors: Array.isArray(d["errors_encountered"]) ? d["errors_encountered"].map((e: Rec) => ({ error_type: String(e?.["type"] ?? e?.["error_type"] ?? ""), resolution: String(e?.["resolution"] ?? "") })) : [],
    files: [...(Array.isArray(d["files_read"]) ? d["files_read"] : []), ...(Array.isArray(d["files_modified"]) ? d["files_modified"] : [])].map(String),
  };
};

function inferTaskType(e: Ep): string {
  const g = e.goal.toLowerCase();
  const has = (...w: string[]): boolean => w.some((x) => g.includes(x));
  if (has("test", "spec", "verify"))
    return "testing";
  if (has("fix", "bug", "error", "debug"))
    return "debugging";
  if (has("implement", "create", "build", "add"))
    return "implementation";
  if (has("refactor", "clean", "improve"))
    return "refactoring";
  if (has("deploy", "release", "publish"))
    return "deployment";
  if (has("document", "readme", "docs"))
    return "documentation";
  if (has("review", "analyze", "check"))
    return "review";
  if (e.agent.toLowerCase().includes("architect") || g.includes("design"))
    return "architecture";
  return "general";
}

const words = (t: string): Set<string> => new Set(t.split(/\s+/).filter((w) => w.length > 2).map((w) => w.toLowerCase()));

function jaccard(a: string, b: string): number {
  if (!a || !b)
    return 0;
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size)
    return 0;
  let inter = 0;
  for (const w of A)
    if (B.has(w))
      inter += 1;
  return inter / (A.size + B.size - inter);
}

const mode = <T>(xs: T[]): T | undefined => {
  const c = new Map<T, number>();
  for (const x of xs)
    c.set(x, (c.get(x) ?? 0) + 1);
  let best: T | undefined;
  let n = 0;
  for (const [k, v] of c)
    if (v > n) {
      best = k;
      n = v;
    }
  return best;
};

const newPattern = (o: Rec): Rec => ({ id: `pattern-${nowIso().replace(/\D/g, "").slice(0, 14)}-${uid8()}`, conditions: [], correct_approach: "", incorrect_approach: "", confidence: 0.8, source_episodes: [], usage_count: 0, links: [], importance: 0.5, access_count: 0, tenant: "default", ...o });

function extractCommonPattern(cluster: Ep[]): Rec | null {
  if (cluster.length < 2)
    return null;
  const counts = new Map<string, number>();
  for (const e of cluster)
    for (const a of e.actions)
      if (a)
        counts.set(a, (counts.get(a) ?? 0) + 1);
  const common = [...counts].filter(([, n]) => n >= cluster.length * 0.5).map(([t]) => t);
  const wc = new Map<string, number>();
  for (const e of cluster)
    for (const w of e.goal.toLowerCase().split(/\s+/))
      if (w.length > 3)
        wc.set(w, (wc.get(w) ?? 0) + 1);
  const cw = [...wc].filter(([, n]) => n >= cluster.length * 0.5).map(([w]) => w);
  const desc = cw.length ? `Pattern for ${cw.slice(0, 5).join(" ")} tasks (${cluster.length} instances)` : `Pattern: ${cluster[0]!.goal.slice(0, 100)} (and ${cluster.length - 1} similar)`;
  const conditions: string[] = [];
  const phases = cluster.map((e) => e.phase).filter(Boolean);
  if (phases.length) {
    const p = mode(phases)!;
    if (phases.filter((x) => x === p).length >= cluster.length * 0.5)
      conditions.push(`During ${p} phase`);
  }
  const exts = cluster.flatMap((e) => e.files).filter((f) => f.includes(".")).map((f) => f.split(".").pop()!);
  if (exts.length) {
    const x = mode(exts)!;
    if (exts.filter((y) => y === x).length >= cluster.length)
      conditions.push(`When working with .${x} files`);
  }
  let correct = "";
  if (common.length) {
    const seqs = new Map<string, number>();
    for (const e of cluster) {
      const k = JSON.stringify(e.actions.slice(0, 5));
      seqs.set(k, (seqs.get(k) ?? 0) + 1);
    }
    const top = [...seqs].sort((a, b) => b[1] - a[1])[0];
    const steps = top ? (JSON.parse(top[0]) as string[]).slice(0, 5).map((t, i) => `${i + 1}. Use ${t}`) : [];
    correct = steps.length ? steps.join("; ") : `Use: ${common.join(", ")}`;
  }
  return newPattern({ pattern: desc, category: inferTaskType(cluster[0]!), conditions: conditions.slice(0, 3), correct_approach: correct, confidence: Math.min(0.5 + cluster.length * 0.1, 0.95), source_episodes: cluster.map((e) => e.id) });
}

function extractAntiPatterns(failed: Ep[]): Rec[] {
  const groups = new Map<string, Ep[]>();
  for (const e of failed)
    for (const err of e.errors) {
      const g = groups.get(err.error_type) ?? [];
      if (!g.includes(e))
        g.push(e);
      groups.set(err.error_type, g);
    }
  const out: Rec[] = [];
  for (const [type, eps] of groups) {
    const pre = eps.flatMap((e) => e.actions.slice(-3).filter(Boolean));
    const resolutions = eps.flatMap((e) => e.errors.filter((x) => x.error_type === type && x.resolution).map((x) => x.resolution));
    const counts = new Map<string, number>();
    for (const a of pre)
      counts.set(a, (counts.get(a) ?? 0) + 1);
    const incorrect = pre.length ? `Common actions before failure: ${[...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a]) => a).join(", ")}` : "";
    out.push(newPattern({ pattern: `Avoid: ${type}`, category: "anti-pattern", conditions: [`When encountering: ${type}`], correct_approach: resolutions.length ? mode(resolutions)! : "", incorrect_approach: incorrect, confidence: Math.min(0.4 + eps.length * 0.1, 0.8), source_episodes: eps.map((e) => e.id) }));
  }
  return out;
}

function similarity(a: Rec, b: Rec): number {
  const desc = jaccard(String(a["pattern"] ?? ""), String(b["pattern"] ?? ""));
  const cat = a["category"] === b["category"] ? 1 : 0;
  let cond = 0;
  if (a["conditions"]?.length && b["conditions"]?.length) {
    const A = new Set<string>(a["conditions"].map((c: string) => c.toLowerCase()));
    const B = new Set<string>(b["conditions"].map((c: string) => c.toLowerCase()));
    const union = new Set([...A, ...B]);
    cond = [...A].filter((x) => B.has(x)).length / union.size;
  }
  return desc * 0.5 + cat * 0.3 + cond * 0.2;
}

function mergeWithExisting(np: Rec, best: Rec): Rec {
  const fresh = (np["source_episodes"] as string[]).filter((e) => !(best["source_episodes"] ?? []).includes(e));
  return {
    ...best,
    conditions: [...new Set<string>([...(best["conditions"] ?? []), ...np["conditions"]])],
    correct_approach: best["correct_approach"] || np["correct_approach"],
    incorrect_approach: best["incorrect_approach"] || np["incorrect_approach"],
    confidence: Math.min(num(best["confidence"], 0.8) + (fresh.length ? 0.05 : 0), 0.99),
    source_episodes: [...new Set<string>([...(best["source_episodes"] ?? []), ...np["source_episodes"]])],
    importance: Math.max(num(best["importance"], 0.5), num(np["importance"], 0.5)),
  };
}

function updatePattern(base: string, id: string, fn: (cur: Rec) => Rec): boolean {
  writable();
  const file = join(base, "semantic", "patterns.json");
  return withFileLockSync(file, () => {
    const cur = docOr(file, {});
    const list: Rec[] = Array.isArray(cur["patterns"]) ? cur["patterns"] : [];
    const i = list.findIndex((p) => p && p["id"] === id);
    if (i < 0)
      return false;
    list[i] = fn(list[i]!);
    cur["last_updated"] = nowIso();
    atomicWriteJson(file, cur);
    return true;
  });
}

function linksFor(p: Rec, all: Rec[]): Rec[] {
  const links: Rec[] = [];
  const have = new Set<string>((p["links"] ?? []).map((l: Rec) => l["to_id"]));
  for (const o of all) {
    if (o["id"] === p["id"] || have.has(o["id"]))
      continue;
    if (o["category"] === p["category"]) {
      const s = similarity(p, o);
      if (s >= 0.3 && s < 0.8)
        links.push({ to_id: o["id"], relation: "related_to", strength: s });
    }
    const shared = (p["source_episodes"] ?? []).filter((e: string) => (o["source_episodes"] ?? []).includes(e));
    if (shared.length)
      links.push({ to_id: o["id"], relation: "derived_from", strength: Math.min(shared.length / Math.max((p["source_episodes"] ?? []).length, (o["source_episodes"] ?? []).length, 1), 1) });
    const contradict = (p["category"] === "anti-pattern" && o["category"] !== "anti-pattern" && jaccard(p["pattern"], o["pattern"]) > 0.4)
      || (p["correct_approach"] && o["incorrect_approach"] && jaccard(p["correct_approach"], o["incorrect_approach"]) > 0.5)
      || (o["correct_approach"] && p["incorrect_approach"] && jaccard(o["correct_approach"], p["incorrect_approach"]) > 0.5);
    if (contradict)
      links.push({ to_id: o["id"], relation: "contradicts", strength: 0.8 });
    if (p["category"] === o["category"] && p["category"] !== "anti-pattern" && p["correct_approach"] && o["correct_approach"] && jaccard(p["correct_approach"], o["correct_approach"]) > 0.5)
      links.push({ to_id: o["id"], relation: "supports", strength: 0.7 });
  }
  const seen = new Set<string>();
  return links.filter((l) => {
    const k = `${l["to_id"]}|${l["relation"]}`;
    if (seen.has(k))
      return false;
    seen.add(k);
    return true;
  }).slice(0, 10);
}

/** Turn the episodes of the last `sinceHours` into patterns: successes cluster by task type (two or more make a pattern), failures with errors make
 *  anti-patterns, a similar existing pattern is merged, and new patterns are linked to related ones. */
export function consolidate(base: string, sinceHours: number): Rec {
  writable();
  const t0 = Date.now();
  const result = { patterns_created: 0, patterns_merged: 0, anti_patterns_created: 0, links_created: 0, episodes_processed: 0, duration_seconds: 0, vector_index_stale: false };
  mkdirSync(base, { recursive: true });
  return withFileLockSync(join(base, ".consolidation"), () => {
    const eps = listEpisodes(base, new Date(Date.now() - sinceHours * 3600000), 1000).map((id) => loadEpisode(base, id)).filter((d): d is Rec => d !== null).map(toEp);
    result.episodes_processed = eps.length;
    if (!eps.length) {
      result.duration_seconds = (Date.now() - t0) / 1000;
      return result;
    }
    const clusters = new Map<string, Ep[]>();
    for (const e of eps.filter((x) => x.outcome === "success")) {
      const k = inferTaskType(e);
      clusters.set(k, [...(clusters.get(k) ?? []), e]);
    }
    const existing = loadPatterns(base);
    const all = [...existing];
    const created: Rec[] = [];
    const savedAnti: Rec[] = [];
    const mergeInto = (np: Rec, threshold: number, onlyWithIncorrect: boolean): boolean => {
      for (let i = 0; i < existing.length; i++) {
        const ex = existing[i]!;
        if (onlyWithIncorrect && !ex["incorrect_approach"])
          continue;
        if (similarity(np, ex) < threshold)
          continue;
        const holder: {
          merged?: Rec;
        } = {};
        if (updatePattern(base, ex["id"], (cur) => (holder.merged = mergeWithExisting(np, cur)))) {
          existing[i] = holder.merged!;
          result.patterns_merged += 1;
          return true;
        }
      }
      return false;
    };
    for (const members of clusters.values()) {
      if (members.length < 2)
        continue;
      const np = extractCommonPattern(members);
      if (!np)
        continue;
      if (mergeInto(np, 0.8, false))
        continue;
      savePattern(base, np);
      created.push(np);
      all.push(np);
      existing.push(np);
      result.patterns_created += 1;
    }
    for (const ap of extractAntiPatterns(eps.filter((x) => x.outcome === "failure"))) {
      if (mergeInto(ap, 0.6, true))
        continue;
      savePattern(base, ap);
      all.push(ap);
      savedAnti.push(ap);
      existing.push(ap);
      result.anti_patterns_created += 1;
    }
    for (const p of [...created, ...savedAnti]) {
      const links = linksFor(p, all);
      if (!links.length)
        continue;
      p["links"] = [...(p["links"] ?? []), ...links];
      if (updatePattern(base, p["id"], (cur) => ({ ...cur, links: p["links"] })))
        result.links_created += links.length;
    }
    if (result.patterns_created || result.patterns_merged || result.anti_patterns_created)
      result.vector_index_stale = true;
    result.duration_seconds = (Date.now() - t0) / 1000;
    return result;
  });
}
