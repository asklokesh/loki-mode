// The project-state tools: task queue, run and project state, metrics, checkpoints, quality report, documentation coverage, completion claim, and the
// three resources. Each reads or writes the files under .loki the way the retired Python server did.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, withFileLockSync } from "../util/atomic.ts";
import { repoRuns } from "../util/repo_record.ts";
import { LokiToolError, projectRoot, safePathJoin, validatePath, type ResourceDef, type ToolDef } from "./contract.ts";
import { getStats, memoryRoot, readJson } from "./memory_store.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
const now = (): string => new Date().toISOString();
const pyIso = (): string => now();

/** JSON.parse of a file the tool expects to be JSON; a corrupt file is an error, as it was in the Python server. */
const loadJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const queuePath = (): string => safePathJoin(".loki", "state", "task-queue.json");
const PRIORITIES = ["low", "medium", "high", "critical"];
const PHASES = ["discovery", "architecture", "development", "testing", "deployment"];
const STATUSES = ["pending", "in_progress", "completed", "blocked"];
const oneOf = (name: string, v: string, set: string[]): void => {
  if (!set.includes(v))
    throw new LokiToolError("invalid_argument", `${name} must be one of: ${[...set].sort().join(", ")}`, `Pass one of the listed ${name} values.`);
};

function readQueue(): Rec | null {
  const p = queuePath();
  if (!existsSync(p))
    return null;
  const q = loadJson(p);
  return q && typeof q === "object" ? (q as Rec) : null;
}

// ---- Task queue ----
const taskQueueList: ToolDef = {
  name: "loki_task_queue_list",
  description: "List all tasks in the Loki Mode task queue.\nUse it to see every queued task with its status and priority before adding or updating one. Do not use it to change tasks (use loki_task_queue_add or loki_task_queue_update) or for overall project progress (use loki_project_status).",
  params: [],
  untrusted: ["tasks"],
  run: () => {
    const q = readQueue();
    if (!q || !Object.keys(q).length)
      return { tasks: [], message: "No task queue found" };
    const out: Rec = {};
    for (const [k, v] of Object.entries(q))
      if (k !== "_next_id" && k !== "version")
        out[k] = v;
    return out;
  },
};

const taskQueueAdd: ToolDef = {
  name: "loki_task_queue_add",
  description: "Add a new task to the Loki Mode task queue.\nUse it to queue new work with a title, description, priority and SDLC phase. Do not use it to change an existing task (use loki_task_queue_update) or to see what is already queued (use loki_task_queue_list).",
  params: [
    { name: "title", type: "string", required: true, description: "Brief task title" },
    { name: "description", type: "string", required: true, description: "Detailed task description" },
    { name: "priority", type: "string", default: "medium", description: "Priority level (low, medium, high, critical)" },
    { name: "phase", type: "string", default: "development", description: "SDLC phase (discovery, architecture, development, testing, deployment)" },
  ],
  trusted: true,
  log: ["title", "priority", "phase"],
  run: (a) => {
    oneOf("priority", String(a["priority"]), PRIORITIES);
    oneOf("phase", String(a["phase"]), PHASES);
    const file = queuePath();
    mkdirSync(safePathJoin(".loki", "state"), { recursive: true });
    return withFileLockSync(file, () => {
      const queue: Rec = existsSync(file) ? (loadJson(file) as Rec) : { tasks: [], version: "1.0" };
      let next: number;
      if (!("_next_id" in queue)) {
        const ids: number[] = [];
        for (const t of queue["tasks"] ?? []) {
          const n = Number.parseInt(String(t?.["id"] ?? "").replace("task-", ""), 10);
          if (Number.isFinite(n))
            ids.push(n);
        }
        next = ids.length ? Math.max(...ids) + 1 : 1;
      }
      else
        next = Number(queue["_next_id"]);
      const id = `task-${String(next).padStart(4, "0")}`;
      queue["_next_id"] = next + 1;
      (queue["tasks"] ??= []).push({ id, title: a["title"], description: a["description"], priority: a["priority"], phase: a["phase"], status: "pending", created_at: pyIso() });
      atomicWriteJson(file, queue);
      return { success: true, task_id: id };
    });
  },
};

const taskQueueUpdate: ToolDef = {
  name: "loki_task_queue_update",
  description: "Update a task's status or priority.\nUse it to change the status or priority of a task that is already queued. Do not use it to create tasks (use loki_task_queue_add) or to declare the whole project finished (use loki_complete_task).",
  params: [
    { name: "task_id", type: "string", required: true, description: "ID of the task to update" },
    { name: "status", type: "string", nullable: true, description: "New status (pending, in_progress, completed, blocked)" },
    { name: "priority", type: "string", nullable: true, description: "New priority (low, medium, high, critical)" },
  ],
  untrusted: ["task"],
  log: ["task_id", "status", "priority"],
  run: (a) => {
    if (a["status"] !== null)
      oneOf("status", String(a["status"]), STATUSES);
    if (a["priority"] !== null)
      oneOf("priority", String(a["priority"]), PRIORITIES);
    const file = queuePath();
    const missing = (): never => { throw new LokiToolError("not_found", "Task queue not found", "Add a task with loki_task_queue_add first."); };
    if (!existsSync(file))
      missing();
    return withFileLockSync(file, () => {
      const queue = loadJson(file) as Rec;
      if (!queue || !Object.keys(queue).length)
        missing();
      for (const task of queue["tasks"]) {
        if (task["id"] === a["task_id"]) {
          if (a["status"] !== null)
            task["status"] = a["status"];
          if (a["priority"] !== null)
            task["priority"] = a["priority"];
          task["updated_at"] = pyIso();
          atomicWriteJson(file, queue);
          return { success: true, task };
        }
      }
      throw new LokiToolError("not_found", `Task ${a["task_id"]} not found`, "List ids with loki_task_queue_list.");
    });
  },
};

// ---- State ----
const stateGet: ToolDef = {
  name: "loki_state_get",
  description: "Get the current Loki Mode state: how many runs this repository has, the newest one, and memory presence.\nUse it for a quick read of the newest run (run_id, the stage it reached, its verdict, start and end times), wherever it worked, and memory stats from the .loki directory. Do not use it for task counts and agent activity (use loki_project_status) or for token and cost numbers (use loki_metrics_efficiency).",
  params: [],
  untrusted: ["*"],
  readOnly: true,
  run: () => {
    const lokiDir = safePathJoin(".loki");
    const isLog = (file: string): boolean => existsSync(file) && statSync(file).isFile();
    const runs = repoRuns(projectRoot(), lokiDir).filter((r) => isLog(join(r.dir, "events.jsonl"))); // a run works in a worktree of its own by default
    const state: Rec = { initialized: existsSync(lokiDir), runs: runs.length, latest_run: null, timestamp: now() };
    const newest = runs.at(-1);
    if (newest) {
      const { id, dir } = newest;
      const run: Rec = { run_id: id, stage: null, verdict: null, started_at: null, ended_at: null };
      for (const line of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) {
        let e: Rec;
        try {
          e = JSON.parse(line);
        }
        catch {
          continue;
        }
        if (!e || typeof e !== "object" || Array.isArray(e))
          continue;
        if (typeof e["stage"] === "string" && e["stage"])
          run["stage"] = e["stage"];
        if (e["type"] === "run.started")
          run["started_at"] = e["ts"] ?? null;
        else if (e["type"] === "run.completed") {
          run["ended_at"] = e["ts"] ?? null;
          run["verdict"] = (e["data"] ?? {})["verdict"] ?? null;
        }
      }
      state["latest_run"] = run;
    }
    try {
      state["memory_stats"] = getStats(memoryRoot());
    }
    catch {
      state["memory_stats"] = null;
    }
    return state;
  },
};

// ---- Metrics ----
const MEASURED_FIELDS = ["cost_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"];

/** True when one efficiency record carries an observed value: all zeros means the run was not measured, which must read as unknown and never as free. */
export function recordIsMeasured(rec: unknown): boolean {
  if (!rec || typeof rec !== "object" || Array.isArray(rec))
    return false;
  return MEASURED_FIELDS.some((k) => {
    const v = (rec as Rec)[k];
    return typeof v === "number" && v !== 0;
  });
}

function honestEfficiencyRecord(rec: unknown): unknown {
  if (!rec || typeof rec !== "object" || Array.isArray(rec) || recordIsMeasured(rec))
    return rec;
  const out: Rec = { ...(rec as Rec) };
  for (const k of MEASURED_FIELDS)
    if (k in out)
      out[k] = null;
  out["measured"] = false;
  return out;
}

const metricsEfficiency: ToolDef = {
  name: "loki_metrics_efficiency",
  description: "Get efficiency metrics for the current session.\nUse it to see token usage, tool calls and efficiency ratios for the current session. Do not use it for per-agent breakdowns (use loki_agent_metrics) or for run state (use loki_state_get). It returns tool_telemetry: tools per turn, tool error rate, MCP tool count and the skill or reference modules read.",
  params: [],
  untrusted: ["tool_breakdown"],
  readOnly: true,
  run: () => {
    const metricsPath = safePathJoin(".loki", "metrics", "tool-usage.jsonl");
    const metricsDir = safePathJoin(".loki", "metrics");
    const tele: Rec = { iterations_measured: 0, tools_per_turn_max: null, tool_results: null, tool_errors: null, tool_error_rate: null, mcp_tool_count: null, skill_modules_read: null };
    if (existsSync(metricsDir) && statSync(metricsDir).isDirectory()) {
      for (const name of readdirSync(metricsDir).sort()) {
        if (!(name.startsWith("result-cost-") && name.endsWith(".json")))
          continue;
        let rec: Rec;
        try {
          rec = JSON.parse(readFileSync(join(metricsDir, name), "utf8"));
        }
        catch {
          continue;
        }
        if (!rec || typeof rec !== "object" || Array.isArray(rec) || (!("tool_calls" in rec) && !("mcp_tool_count" in rec)))
          continue;
        tele["iterations_measured"] += 1;
        if (Number.isInteger(rec["tools_per_turn"]))
          tele["tools_per_turn_max"] = Math.max(tele["tools_per_turn_max"] ?? 0, rec["tools_per_turn"]);
        for (const k of ["tool_results", "tool_errors"])
          if (Number.isInteger(rec[k]))
            tele[k] = (tele[k] ?? 0) + rec[k];
        if (Number.isInteger(rec["mcp_tool_count"]))
          tele["mcp_tool_count"] = Math.max(tele["mcp_tool_count"] ?? 0, rec["mcp_tool_count"]);
        if (Array.isArray(rec["skill_module_read"])) {
          const seen: string[] = tele["skill_modules_read"] ?? [];
          tele["skill_modules_read"] = [...seen, ...rec["skill_module_read"].filter((m: string) => !seen.includes(m))];
        }
      }
      if (tele["tool_results"])
        tele["tool_error_rate"] = tele["tool_errors"] / tele["tool_results"];
    }
    if (!existsSync(metricsPath) && !tele["iterations_measured"])
      return { message: "No metrics collected yet", tool_calls: 0 };
    const counts: Rec = {};
    let total = 0;
    if (existsSync(metricsPath)) {
      for (const line of readFileSync(metricsPath, "utf8").split("\n")) {
        if (!line.trim())
          continue;
        try {
          const e = JSON.parse(line);
          const t = e?.["tool"] ?? "unknown";
          counts[t] = (counts[t] ?? 0) + 1;
          total += 1;
        }
        catch { /* skip a bad line */ }
      }
    }
    return { total_tool_calls: total, tool_breakdown: counts, tool_telemetry: tele, timestamp: now() };
  },
};

const agentMetrics: ToolDef = {
  name: "loki_agent_metrics",
  description: "Get agent metrics including token usage, task completion rates, and timing.\nUse it to compare agents on token usage, completion rate and timing. Do not use it for session-wide efficiency ratios (use loki_metrics_efficiency) or for task progress (use loki_project_status).",
  params: [],
  untrusted: ["agents", "aggregate", "token_economics"],
  readOnly: true,
  run: () => {
    const metrics: Rec = { agents: [], aggregate: {} };
    const dir = safePathJoin(".loki", "metrics", "efficiency");
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".json"))
          metrics["agents"].push(honestEfficiencyRecord(loadJson(safePathJoin(".loki", "metrics", "efficiency", name))));
      }
    }
    const econ = safePathJoin(".loki", "metrics", "token-economics.json");
    if (existsSync(econ))
      metrics["token_economics"] = loadJson(econ);
    metrics["agent_count"] = metrics["agents"].length;
    return metrics;
  },
};

// ---- Project ----
const completeTask: ToolDef = {
  name: "loki_complete_task",
  description: "Declare that the current PRD / task is complete.\nCall it once, when the PRD or task is fully done and verified, so the orchestrator stops the iteration loop. Do not call it for a single finished subtask (use loki_task_queue_update) or to report progress (use loki_project_status). It records a structured claim in .loki/events.jsonl and writes the signal file .loki/signals/TASK_COMPLETION_CLAIMED.",
  params: [
    { name: "completion_statement", type: "string", required: true, description: "A short statement of what is complete (for example, \"PRD requirements implemented, all tests passing, checklist 100%\")." },
    { name: "evidence", type: "string", required: true, description: "Concrete evidence supporting the claim: tests that passed, checklist items verified, files created or modified, metrics hit." },
    { name: "confidence", type: "string", default: "medium", description: "One of 'high', 'medium', 'low'. 'low' signals the orchestrator should still run the completion council." },
  ],
  trusted: true,
  log: ["confidence"],
  run: (a) => {
    const statement = String(a["completion_statement"] ?? "").trim();
    const evidence = String(a["evidence"] ?? "").trim();
    if (!statement)
      throw new LokiToolError("invalid_argument", "completion_statement is required", "Describe what was completed in completion_statement.");
    if (!evidence)
      throw new LokiToolError("invalid_argument", "evidence is required", "Pass the command output or file path proving completion.");
    const c = String(a["confidence"] ?? "medium").trim().toLowerCase();
    const confidence = ["high", "medium", "low"].includes(c) ? c : "medium";
    const timestamp = now();
    const payload = { type: "task_completion_claim", statement, evidence, confidence, timestamp };
    mkdirSync(safePathJoin(".loki", "signals"), { recursive: true });
    appendFileSync(safePathJoin(".loki", "events.jsonl"), `${JSON.stringify({ timestamp, type: "task_completion_claim", data: payload })}\n`);
    writeFileSync(safePathJoin(".loki", "signals", "TASK_COMPLETION_CLAIMED"), JSON.stringify(payload, null, 2));
    return { recorded: true, path: ".loki/events.jsonl", signal: ".loki/signals/TASK_COMPLETION_CLAIMED", confidence };
  },
};

const startProject: ToolDef = {
  name: "loki_start_project",
  description: "Start a new Loki Mode project from a PRD.\nUse it to initialize a Loki Mode project from a PRD given inline or by path. Do not use it for a single task or issue reference (use loki_v10_run) or to inspect a running project (use loki_project_status).",
  params: [
    { name: "prd_content", type: "string", default: "", description: "Inline PRD content (takes priority over prd_path)" },
    { name: "prd_path", type: "string", default: "", description: "Path to a PRD file on disk" },
  ],
  trusted: true,
  log: ["prd_path"],
  run: async (a) => {
    let content = String(a["prd_content"] ?? "");
    const prdPath = String(a["prd_path"] ?? "");
    if (!content && prdPath) {
      const resolved = validatePath(prdPath, ["."]);
      if (!existsSync(resolved) || !statSync(resolved).isFile())
        throw new LokiToolError("not_found", `PRD file not found: ${prdPath}`, "Check prd_path or pass prd_content instead.");
      let readFrom = resolved;
      if (/\.(pdf|docx)$/i.test(resolved)) {
        // One extractor: the one `loki start` uses; a binary spec is never read as utf-8.
        const { textSpecPath } = await import("../commands/start.ts");
        const r = textSpecPath(resolved, projectRoot());
        if (r && "error" in r)
          throw new LokiToolError("invalid_argument", r.error.trim().slice(0, 400), "Convert the spec to text or markdown, or pass prd_content.");
        if (r)
          readFrom = r.path;
      }
      content = readFileSync(readFrom, "utf8");
    }
    if (!content)
      throw new LokiToolError("invalid_argument", "No PRD content or path provided", "Pass prd_content or prd_path.");
    mkdirSync(safePathJoin(".loki", "state"), { recursive: true });
    writeFileSync(safePathJoin(".loki", "state", "prd.md"), content);
    const project = { status: "initialized", prd_length: [...content].length, prd_path: prdPath || "inline", created_at: pyIso() };
    atomicWriteJson(safePathJoin(".loki", "state", "project.json"), project);
    return { success: true, ...project };
  },
};

const projectStatus: ToolDef = {
  name: "loki_project_status",
  description: "Get the current project status including RARV cycle state, agent activity, and task progress.\nUse it for the broad picture: RARV cycle state, agent activity and task counts. Do not use it for the raw phase and memory presence (use loki_state_get), quality gates (use loki_quality_report) or token metrics (use loki_agent_metrics).",
  params: [],
  untrusted: ["orchestrator", "project"],
  readOnly: true,
  run: () => {
    const status: Rec = {};
    const orch = safePathJoin(".loki", "state", "orchestrator.json");
    if (existsSync(orch))
      status["orchestrator"] = loadJson(orch);
    const proj = safePathJoin(".loki", "state", "project.json");
    if (existsSync(proj))
      status["project"] = loadJson(proj);
    const qp = queuePath();
    if (existsSync(qp)) {
      const tasks: Rec[] = (loadJson(qp) as Rec)["tasks"] ?? [];
      const n = (s: string): number => tasks.filter((t) => t["status"] === s).length;
      status["tasks"] = { total: tasks.length, pending: n("pending"), in_progress: n("in_progress"), completed: n("completed") };
    }
    return Object.keys(status).length ? status : { status: "no_project", message: "No active project found" };
  },
};

const checkpointRestore: ToolDef = {
  name: "loki_checkpoint_restore",
  description: "List available checkpoints or restore project state from a specific checkpoint.\nCall it with no id to list checkpoints and with an id to restore project state, which changes project state. Do not use it to read current state (use loki_state_get); list first so you restore the right checkpoint.",
  params: [{ name: "checkpoint_id", type: "string", default: "", description: "ID of checkpoint to restore (empty = list all)" }],
  untrusted: ["checkpoints"],
  log: ["checkpoint_id"],
  run: (a) => {
    const dir = safePathJoin(".loki", "state", "checkpoints");
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      return { checkpoints: [], message: "No checkpoints directory" };
    const checkpoints: Rec[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json"))
        continue;
      const cp = loadJson(safePathJoin(".loki", "state", "checkpoints", name)) as Rec;
      cp["id"] = name.replace(".json", "");
      checkpoints.push(cp);
    }
    const id = String(a["checkpoint_id"] ?? "");
    if (!id)
      return { checkpoints, count: checkpoints.length };
    const target = checkpoints.find((c) => c["id"] === id);
    if (!target)
      throw new LokiToolError("not_found", `Checkpoint not found: ${id}`, "Call with no checkpoint_id to list available checkpoints.");
    const restored: Rec = {};
    for (const [k, v] of Object.entries(target))
      if (k !== "id")
        restored[k] = v;
    atomicWriteJson(safePathJoin(".loki", "state", "orchestrator.json"), restored);
    return { restored: true, checkpoint_id: id };
  },
};

const qualityReport: ToolDef = {
  name: "loki_quality_report",
  description: "Get quality gate results including blind review scores, council verdicts, and test coverage.\nUse it for gate results, council verdicts and coverage for the project. Do not use it for overall progress (use loki_project_status).",
  params: [],
  untrusted: ["*"],
  readOnly: true,
  run: () => {
    const report: Rec = { gates: [], council: null, coverage: null };
    const gates = safePathJoin(".loki", "state", "quality-gates.json");
    if (existsSync(gates))
      report["gates"] = loadJson(gates);
    const council = safePathJoin(".loki", "state", "council-results.json");
    if (existsSync(council))
      report["council"] = loadJson(council);
    const cov = safePathJoin(".loki", "metrics", "coverage.json");
    if (existsSync(cov))
      report["coverage"] = loadJson(cov);
    return report;
  },
};

const docCoverage: ToolDef = {
  name: "loki_get_doc_coverage",
  description: "Get documentation coverage status for the project.\nUse it to decide where documentation work is needed, based on the docs manifest. Do not use it to search code (use loki_code_search). It reads .loki/docs/docs-manifest.json and reports which files are documented, which have stale documentation and which are missing docs.",
  params: [],
  untrusted: ["stale_docs", "missing_docs"],
  readOnly: true,
  run: () => {
    const file = safePathJoin(".loki", "docs", "docs-manifest.json");
    if (!existsSync(file))
      throw new LokiToolError("not_found", "Documentation manifest not found", "Create .loki/docs/docs-manifest.json with file documentation status");
    const m = loadJson(file) as Rec;
    const total = Number(m["total_files"] ?? 0);
    const documented = Number(m["documented_files"] ?? 0);
    return { coverage_pct: Math.round((total > 0 ? (documented / total) * 100 : 0) * 10) / 10, total_files: total, documented_files: documented, stale_docs: (m["stale_docs"] ?? []).slice(0, 20), missing_docs: (m["missing_docs"] ?? []).slice(0, 20) };
  },
};

export const PROJECT_TOOLS: readonly ToolDef[] = [taskQueueList, taskQueueAdd, taskQueueUpdate, stateGet, metricsEfficiency, completeTask, startProject, projectStatus, agentMetrics, checkpointRestore, qualityReport, docCoverage];

// ---- Resources ----
export const PROJECT_RESOURCES: readonly ResourceDef[] = [
  {
    uri: "loki://state/continuity", name: "get_continuity", description: "Get the current CONTINUITY.md content", untrusted: ["content"],
    read: () => {
      const p = safePathJoin(".loki", "CONTINUITY.md");
      return existsSync(p) ? readFileSync(p, "utf8") : "# CONTINUITY.md not found";
    },
  },
  {
    uri: "loki://memory/index", name: "get_memory_index", description: "Get the memory index (Layer 1)", untrusted: ["*"],
    read: () => {
      const p = safePathJoin(".loki", "memory", "index.json");
      if (!existsSync(p))
        return JSON.stringify({ topics: [], message: "Index not initialized" });
      const raw = readFileSync(p, "utf8");
      try {
        return JSON.stringify(JSON.parse(raw));
      }
      catch (e) {
        throw new LokiToolError("corrupt_state", `corrupt index.json: ${(e as Error).message}`, "Rebuild the memory index with loki_consolidate_memory.");
      }
    },
  },
  {
    uri: "loki://queue/pending", name: "get_pending_tasks", description: "Get all pending tasks from the queue", untrusted: ["pending_tasks"],
    read: () => {
      const q = readQueue();
      const pending = ((q?.["tasks"] ?? []) as Rec[]).filter((t) => t["status"] === "pending");
      return JSON.stringify({ pending_tasks: pending, count: pending.length });
    },
  },
];
// readJson is re-exported so the memory tools and the resources share one tolerant reader.
export { readJson };
