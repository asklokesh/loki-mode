// CPE24-P3: memory, context, focus and tasks, ported from dashboard/server.py (list_tasks, set_focus, list_episodes, list_patterns, list_skills,
// get_token_economics, get_context). Same .loki/ flat-file sources; the legacy SQLite memory backend and the SQL task store have no CP equivalent, so
// those paths are not ported (see docs/v10/CP-ENTERPRISE-UI.md). Unmeasured values are null, never a fabricated zero.
// Every path read is derived from the focused project dir plus a fixed suffix; a request value is only ever compared to an id, never joined into a path.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import type { Context } from "hono";
import { join, sep } from "node:path";
import { isLoopbackHost } from "../auth.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { lokiDirOf, readJson } from "./cost_ledger.ts";
import { registryFile } from "./fleet.ts";

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** The focused project dir (POST /v1/focus); null means the server's own checkout. Process-wide, like the legacy _active_project_dir. */
export const focus: { dir: string | null } = { dir: null };
export const lokiFor = (repoDir: string) => lokiDirOf(focus.dir ?? repoDir);

/** State-changing guard: loopback peer (as the app that answers sees it: never on the one other machines reach) and Host, JSON content type, and a browser Origin (when sent) equal to the Host. */
export function mutationAllowed(ctx: Pick<RouteCtx, "peerIsLoopback">, c: Context): boolean {
  if (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host"))) return false;
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return false;
  const origin = c.req.header("origin");
  if (origin === undefined) return true;
  try { return new URL(origin).host.toLowerCase() === (c.req.header("host") ?? "").toLowerCase(); } catch { return false; }
}

/** Every .json file under dir (sorted), never following symlinks, so nothing resolves outside dir. */
function jsonFiles(dir: string, cap = Infinity): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let ents: Dirent[] = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.length >= cap) return;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile() && e.name.endsWith(".json")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

export function focusInfo(repoDir: string) { return { project_dir: focus.dir, loki_dir: lokiFor(repoDir) }; }

/** A focus target must be this checkout or a project in the machine registry, and hold a .loki dir; `..` and relative paths are refused. */
export function setFocus(repoDir: string, raw: unknown, registry = registryFile()): { ok: true } | { ok: false; error: string } {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return { ok: false, error: "project_dir must not be empty" };
  if (!s.startsWith("/") || s.split(/[\\/]/).includes("..")) return { ok: false, error: "project_dir must be an absolute path without .. segments" };
  let real = "";
  try { real = realpathSync(s); if (!statSync(real).isDirectory()) throw new Error("not a dir"); } catch { return { ok: false, error: `Directory does not exist: ${s}` }; }
  if (!existsSync(join(real, ".loki")) || !statSync(join(real, ".loki")).isDirectory()) return { ok: false, error: `Directory does not contain a .loki/ subdirectory: ${s}` };
  const allowed = new Set<string>();
  try { allowed.add(realpathSync(repoDir)); } catch { /* unreadable */ }
  const reg = readJson(registry);
  if (isObj(reg) && isObj(reg.projects)) for (const p of Object.values(reg.projects)) {
    if (isObj(p) && typeof p.path === "string") { try { allowed.add(realpathSync(p.path)); } catch { /* gone */ } }
  }
  if (!allowed.has(real)) return { ok: false, error: "project_dir is not this checkout or a registered project" };
  focus.dir = real;
  return { ok: true };
}

// ---- tasks: gone. The list read the legacy loop's dashboard-state.json task groups and .loki/queue/*.json, which Loki 10 does not
// write; work waiting for a worker is the Hub queue (GET /v1/queue/items), and a run's progress is GET /v1/runs.
export const TASKS_GONE = { error: "gone", detail: "the task list read the removed legacy loop's state files; queued work is GET /v1/queue/items and runs are GET /v1/runs" };

// ---- memory (.loki/memory JSON store) ----
const memDir = (loki: string, sub: string) => join(loki, "memory", sub);

export function memoryEpisodes(loki: string, limit = 50): Rec[] {
  const eps = jsonFiles(memDir(loki, "episodic")).map(readJson).filter(isObj);
  eps.sort((a, b) => String(b.timestamp ?? "").localeCompare(String(a.timestamp ?? "")));
  return eps.slice(0, limit);
}
export function memoryEpisode(loki: string, id: string): Rec | null {
  for (const f of jsonFiles(memDir(loki, "episodic"))) {
    const d = readJson(f);
    if (isObj(d) && (d.id === id || f.split(sep).pop() === `${id}.json`)) return d;
  }
  return null;
}
export function memoryPatterns(loki: string): Rec[] {
  const d = readJson(join(memDir(loki, "semantic"), "patterns.json"));
  const list = Array.isArray(d) ? d : isObj(d) && Array.isArray(d.patterns) ? d.patterns : [];
  return list.filter(isObj);
}
export const memorySkills = (loki: string): Rec[] => jsonFiles(memDir(loki, "skills")).map(readJson).filter(isObj);

export function memoryEconomics(loki: string) {
  const rawV = readJson(join(loki, "memory", "token_economics.json"));
  const raw: Rec = isObj(rawV) ? rawV : {};
  const m = isObj(raw.metrics) ? raw.metrics : {};
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);
  const hits = n(m.cache_hits), misses = n(m.cache_misses), total = hits + misses;
  const recorded = Object.keys(m).length > 0;
  const disc = recorded ? n(m.discovery_tokens) : null, read = recorded ? n(m.read_tokens) : null;
  const cands: Rec[] = [];
  for (const kind of ["episodic", "semantic"]) {
    for (const f of jsonFiles(memDir(loki, kind), 300)) {
      const d = readJson(f);
      if (!isObj(d)) continue;
      const ctx = isObj(d.context) ? d.context : {};
      cands.push({ id: d.id ?? "", kind, access_count: n(d.access_count), importance: Number(d.importance) || 0, summary: String(d.summary || d.pattern || ctx.goal || "").slice(0, 160) });
    }
  }
  cands.sort((a, b) => (b.access_count as number) - (a.access_count as number) || (b.importance as number) - (a.importance as number));
  return {
    session_id: raw.session_id ?? null, discovery_tokens: disc, read_tokens: read, total_tokens: recorded ? (disc as number) + (read as number) : null,
    cache_hits: hits, cache_misses: misses, hit_rate: total > 0 ? Math.round((hits / total) * 1e4) / 1e4 : null, ratio: raw.ratio ?? null,
    savings_percent: raw.savings_percent ?? null, top_patterns: cands.slice(0, 10).filter((p) => (p.access_count as number) > 0),
    discoveryTokens: disc, readTokens: read, savingsPercent: raw.savings_percent ?? null, raw,
  };
}

/** .loki/context/tracking.json; absent means the tracker never ran, so every reading is null. A file that exists but is unreadable is an error, not a zero. */
export function contextTracking(loki: string): { status: 200 | 500; body: unknown } {
  const f = join(loki, "context", "tracking.json");
  if (!existsSync(f)) {
    return { status: 200, body: {
      session_id: null, updated_at: null,
      current: { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_creation_tokens: null, total_tokens: null, context_window_pct: null, estimated_cost_usd: null },
      compactions: [], per_iteration: [],
      totals: { total_input: null, total_output: null, total_cost_usd: null, compaction_count: null, iterations_tracked: null },
    } };
  }
  try { return { status: 200, body: JSON.parse(readFileSync(f, "utf8")) }; } catch { return { status: 500, body: { error: "Failed to read context tracking data" } }; }
}

export function mount(ctx: RouteCtx): void {
  const deny = { error: "loopback only without a token" };
  const read = (path: string, fn: (c: Context, loki: string) => Response) =>
    ctx.app.get(path, (c) => (probeAllowed(ctx, c) ? fn(c, lokiFor(ctx.repoDir)) : c.json(deny, 403)));
  read("/v1/tasks", (c) => c.json(TASKS_GONE, 410));
  read("/v1/memory/episodes", (c, l) => {
    const lim = c.req.query("limit") === undefined ? 50 : Number(c.req.query("limit"));
    return Number.isInteger(lim) && lim >= 1 && lim <= 1000 ? c.json(memoryEpisodes(l, lim)) : c.json({ error: "limit must be 1..1000" }, 422);
  });
  read("/v1/memory/episodes/:id", (c, l) => { const e = memoryEpisode(l, c.req.param("id") ?? ""); return e ? c.json(e) : c.json({ error: "Episode not found" }, 404); });
  read("/v1/memory/patterns", (c, l) => c.json(memoryPatterns(l)));
  read("/v1/memory/patterns/:id", (c, l) => { const p = memoryPatterns(l).find((x) => x.id === c.req.param("id")); return p ? c.json(p) : c.json({ error: "Pattern not found" }, 404); });
  read("/v1/memory/skills", (c, l) => c.json(memorySkills(l)));
  read("/v1/memory/economics", (c, l) => c.json(memoryEconomics(l)));
  read("/v1/context", (c, l) => { const r = contextTracking(l); return c.json(r.body, r.status); });
  read("/v1/focus", (c) => c.json(focusInfo(ctx.repoDir)));
  ctx.act.post("/v1/focus", async (c) => {
    if (!mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const body = await c.req.json().catch(() => null);
    const r = setFocus(ctx.repoDir, isObj(body) ? body.project_dir : undefined);
    return r.ok ? c.json(focusInfo(ctx.repoDir)) : c.json({ error: r.error }, 400);
  });
  ctx.act.delete("/v1/focus", (c) => {
    if (!mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    focus.dir = null;
    return c.json(focusInfo(ctx.repoDir));
  });
}
