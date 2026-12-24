// The session mechanics every agent adapter shares: the event queue, the turn's end, resume, stop, and the file changes read from git.
// New file: providers.ts and provider_opencode.ts each own one vendor's turn, and no existing file owns what is the same for all of them.
import { spawnSync } from "node:child_process";
import type { UsageEvent } from "../providers/provider_cost.ts";
import { usageLimitOf } from "./retry_class.ts";
import { MAX_TURNS_EXIT } from "./worker_proc.ts";
import type { AdapterCapabilities, AdapterEndCause, AdapterEvent, AdapterSandbox, AdapterSession, AdapterTurn, AdapterTurnResult, AgentAdapter, ModelPolicy, ProviderName } from "./types.ts";

/** A final line starting with this asks the person something: the adapter sends it as a "question" event, whatever the agent is. */
export const QUESTION_MARK = "LOKI_QUESTION:";
const QUESTION_LINE = /^\W*LOKI_QUESTION:\s*(\S.*)$/;

export interface AdapterDefinition {
  name: string;
  provider: ProviderName;
  capabilities(): AdapterCapabilities;
  turn(t: AdapterTurn): Promise<AdapterTurnResult>;
}

// ---- file changes, from git ------------------------------------------------------------------------------------------------
type TreeState = { top: string; head: string | null; dirty: Map<string, string | null> };
const MAX_DIRTY = 5000;

function git(cwd: string, args: string[], input?: string): string | null {
  const r = spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, input: input ?? "", stdio: ["pipe", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout : null;
}
const names = (z: string | null): string[] => (z ?? "").split("\0").filter((p) => p !== "" && p !== ".loki" && !p.startsWith(".loki/"));

/** The blob id of each path as it is on disk; null for one that is not there. */
function onDisk(cwd: string, paths: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>(paths.map((p) => [p, null]));
  const kept = names(git(cwd, ["ls-files", "-z", "-c", "-o", "--", ...paths.map((p) => `:(top,literal)${p}`)]));
  const deleted = new Set(names(git(cwd, ["ls-files", "-z", "-d", "--", ...paths.map((p) => `:(top,literal)${p}`)])));
  const here = kept.filter((p) => !deleted.has(p) && !p.includes("\n"));
  if (here.length === 0) return out;
  const ids = (git(cwd, ["hash-object", "--stdin-paths"], `${here.join("\n")}\n`) ?? "").split("\n").filter(Boolean);
  if (ids.length === here.length) here.forEach((p, i) => out.set(p, ids[i]!));
  else for (const p of here) out.set(p, (git(cwd, ["hash-object", "--", p]) ?? "unreadable").trim());
  return out;
}
/** What git says is not committed in the worktree `cwd` is in, each path with its content id; null outside a repository. */
export function treeState(cwd: string): TreeState | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.replace(/\n$/, "");
  if (!top) return null;
  const head = git(top, ["rev-parse", "-q", "--verify", "HEAD"])?.trim() || null;
  const tracked = head ? names(git(top, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "HEAD"])) : names(git(top, ["ls-files", "-z", "-c"]));
  const paths = [...new Set([...tracked, ...names(git(top, ["ls-files", "-z", "-o", "--exclude-standard"]))])].slice(0, MAX_DIRTY);
  return { top, head, dirty: paths.length > 0 ? onDisk(top, paths) : new Map() };
}
/** The files that differ between two states of one worktree: edits, new and removed files, committed or not. .loki/ is Loki's own and left out. */
export function treeChanges(before: TreeState | null, after: TreeState | null): Extract<AdapterEvent, { type: "file_change" }>[] {
  if (!before || !after || before.top !== after.top) return [];
  const cwd = before.top;
  const committed = before.head !== after.head && after.head ? names(git(cwd, before.head ? ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", before.head, after.head] : ["ls-tree", "-r", "-z", "--name-only", after.head])) : [];
  const paths = [...new Set([...before.dirty.keys(), ...after.dirty.keys(), ...committed])].sort();
  const committedIds = (head: string | null, want: string[]): Map<string, string> => {
    if (!head || want.length === 0) return new Map();
    const rows = (git(cwd, ["ls-tree", "-z", head, "--", ...want]) ?? "").split("\0").filter(Boolean);
    return new Map(rows.map((r) => [r.slice(r.indexOf("\t") + 1), r.split(/[ \t]/)[2]!]));
  };
  const was = committedIds(before.head, paths.filter((p) => !before.dirty.has(p)));
  const is = committedIds(after.head, paths.filter((p) => !after.dirty.has(p)));
  const out: Extract<AdapterEvent, { type: "file_change" }>[] = [];
  for (const path of paths) {
    const a = before.dirty.has(path) ? before.dirty.get(path)! : was.get(path) ?? null;
    const b = after.dirty.has(path) ? after.dirty.get(path)! : is.get(path) ?? null;
    if (a === b) continue;
    out.push({ type: "file_change", path, change: a === null ? "added" : b === null ? "deleted" : "modified" });
  }
  return out;
}

// ---- stopping ----------------------------------------------------------------------------------------------------------------
/** Every process below `root`, deepest last: from one process listing, or asked for level by level where ps may not run (some sandboxes refuse it). */
export function processesBelow(root: number): number[] {
  const r = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 8000 });
  const kids = new Map<number, number[]>(), listed = r.status === 0 && (r.stdout ?? "") !== "";
  for (const line of listed ? r.stdout.split("\n") : []) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid !== undefined && pid !== r.pid) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const below = (p: number): number[] => {
    if (listed) return kids.get(p) ?? [];
    const g = spawnSync("pgrep", ["-P", String(p)], { encoding: "utf8", timeout: 8000 });
    return (g.stdout ?? "").split("\n").map(Number).filter((x) => x > 0 && x !== g.pid);
  };
  const out: number[] = [];
  for (let at = [root]; at.length > 0; ) {
    const next = at.flatMap(below).filter((p) => !out.includes(p));
    out.push(...next);
    at = next;
  }
  return out;
}
/** Stops the processes in `pids` that still run: SIGTERM, then SIGKILL after `graceMs`. */
export async function endProcesses(pids: readonly number[], graceMs = 2000): Promise<void> {
  const signal = (sig: NodeJS.Signals | 0): number[] => pids.filter((p) => { try { process.kill(p, sig); return true; } catch { return false; } });
  if (signal("SIGTERM").length === 0) return;
  for (let waited = 0; waited < graceMs; waited += 100) {
    await new Promise((res) => setTimeout(res, 100));
    if (signal(0).length === 0) return;
  }
  signal("SIGKILL");
}

// ---- the session -------------------------------------------------------------------------------------------------------------
class Session implements AdapterSession {
  id: string | null = null;
  queue: AdapterEvent[] = [];
  wake: (() => void) | null = null;
  running: Promise<void> | null = null;
  abort: AbortController | null = null;
  /** The processes this one already had when the turn began: stop() leaves them alone. */
  others: ReadonlySet<number> = new Set();
  constructor(readonly provider: ProviderName, readonly workdir: string, readonly policy: ModelPolicy, readonly sandbox: AdapterSandbox) {}
  push(e: AdapterEvent): void {
    this.queue.push(e);
    this.wake?.();
    this.wake = null;
  }
}

function endCause(r: AdapterTurnResult, limited: boolean, stopped: boolean): AdapterEndCause {
  if (stopped) return "stopped";
  if (r.exitCode === MAX_TURNS_EXIT) return "turn_cap";
  if (limited && r.exitCode !== 0) return "limit";
  return r.exitCode === 0 ? "completed" : "failed";
}

/** The question a turn ended on: its last non-empty line, when that line carries QUESTION_MARK. */
export function questionOf(output: string): string | null {
  const last = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  return QUESTION_LINE.exec(last)?.[1]?.trim() ?? null;
}

/** The dollar limit a person set has nothing left for this session (engine10/session.ts childEnv writes what is left). Usage with no known price never counts, as in budget_cap.ts. */
async function limitSpent(provider: ProviderName, used: readonly UsageEvent[]): Promise<boolean> {
  const left = Number(process.env["LOKI_BUDGET_LIMIT"]);
  if (!(left > 0) || used.length === 0) return false;
  const { reportedUsd } = await import("../providers/provider_cost.ts");
  const { resolveModel } = await import("../engine10/session.ts");
  return (reportedUsd(resolveModel(provider), used) ?? 0) >= left;
}

export function createAdapter(def: AdapterDefinition): AgentAdapter {
  const known = (s: AdapterSession): Session => {
    if (!(s instanceof Session) || s.provider !== def.provider) throw new Error(`${def.name}: not a session of this adapter`);
    return s;
  };
  const runTurn = async (s: Session, prompt: string, resumeId: string | undefined, abort: AbortController): Promise<void> => {
    const before = treeState(s.workdir);
    let r: AdapterTurnResult, limitSaid = false;
    const used: UsageEvent[] = [];
    const asked = { n: 0 };
    let did = 0; // what the agent has said, done or used in this turn
    const emit = (e: AdapterEvent): void => {
      if (e.type === "limit_hit") limitSaid = true;
      else did++;
      if (e.type === "usage") used.push(e);
      s.push(e);
    };
    const one = async (text: string, id: string | undefined): Promise<AdapterTurnResult> => {
      try {
        return await def.turn({ ...s.policy, provider: def.provider, prompt: text, cwd: s.workdir, sandbox: s.sandbox, signal: abort.signal, emit, asked, ...(id ? { resumeId: id } : {}) });
      } catch (e) {
        return { exitCode: 1, output: `${def.name} could not run: ${e instanceof Error ? e.message : String(e)}\n` };
      }
    };
    // Checks before done. claude has them as its Stop hook (providers.ts). Loaded lazily: stop_checks.ts pulls the project model and engine10.
    let gate: ((signal?: AbortSignal) => Promise<string | null>) | null = null;
    try {
      if (def.provider !== "claude") gate = (await import("./stop_checks.ts")).stopGate();
    } catch { /* no gate: the turn ends on its first reply */ }
    r = await one(prompt, resumeId);
    let last = r.output;
    while (gate && r.exitCode === 0 && !abort.signal.aborted && def.capabilities().resume && r.sessionId) {
      let reason: string | null = null;
      try {
        reason = (await limitSpent(def.provider, used)) ? null : await gate(abort.signal);
      } catch { /* a gate that cannot run never holds a turn */ }
      if (!reason || abort.signal.aborted) break;
      const didBefore = did;
      const next: AdapterTurnResult = await one(reason, r.sessionId);
      if (next.exitCode !== 0 && did === didBefore && !abort.signal.aborted) break; // the session could not be gone on with: the finished turn stands, and Verify still judges it
      last = next.output;
      r = { ...next, output: `${r.output}\n${next.output}`, sessionId: next.sessionId ?? r.sessionId };
    }
    if (r.sessionId) s.id = r.sessionId;
    const limit = r.exitCode !== 0 ? usageLimitOf({ exit: r.exitCode, stderrTail: `${r.stderr ?? ""}\n${last}` }) : null;
    const waitS = r.rateLimitWaitSeconds;
    if (!limitSaid && (limit || waitS !== undefined)) emit({ type: "limit_hit", text: limit?.line ?? "the provider named a limit", ...(waitS !== undefined ? { reset_s: waitS } : {}) });
    const question = questionOf(r.output);
    if (question) s.push({ type: "question", text: question });
    for (const c of treeChanges(before, treeState(s.workdir))) s.push(c);
    s.push({ type: "ended", cause: endCause(r, limitSaid, abort.signal.aborted), exitCode: r.exitCode, output: r.output, ...(r.stderr ? { stderr: r.stderr } : {}) });
  };
  const begin = (s: Session, prompt: string, resumeId?: string): void => {
    const abort = new AbortController();
    s.abort = abort;
    s.others = new Set(processesBelow(process.pid));
    s.queue = [];
    s.running = runTurn(s, prompt, resumeId, abort).finally(() => { s.running = null; });
  };
  return {
    name: def.name,
    provider: def.provider,
    capabilities: () => def.capabilities(),
    async start(workdir, brief, contextFiles, modelPolicy, sandbox) {
      const caps = def.capabilities();
      if (!caps.sandboxModes.includes(sandbox)) throw new Error(`${def.name} sessions run only in: ${caps.sandboxModes.join(", ")} (asked for ${sandbox}). Nothing was run.`);
      if (modelPolicy.schema && !caps.structuredOutput) throw new Error(`${def.name} cannot hold an answer to a schema. Nothing was run.`);
      const s = new Session(def.provider, workdir, modelPolicy, sandbox);
      const read = contextFiles.length > 0 ? `\n\nRead these files first:\n${contextFiles.map((f) => `- ${f}`).join("\n")}\n` : "";
      begin(s, `${brief}${read}`);
      return s;
    },
    async *events(session) {
      const s = known(session);
      for (;;) {
        const e = s.queue.shift();
        if (e) {
          yield e;
          if (e.type === "ended") return;
        } else if (s.running) await new Promise<void>((res) => { s.wake = res; });
        else return;
      }
    },
    async continue(session, message) {
      const s = known(session);
      if (s.running) throw new Error(`${def.name}: the session's turn is still running`);
      if (!def.capabilities().resume || !s.id) throw new Error(`${def.name}: this session cannot be resumed`);
      begin(s, message, s.id);
    },
    async stop(session) {
      const s = known(session);
      const below = processesBelow(process.pid).filter((p) => !s.others.has(p));
      s.abort?.abort();
      await endProcesses(below); // before the turn is waited for: a command the agent started can hold its output open
      await s.running;
    },
  };
}
