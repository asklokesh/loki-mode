// transform/record.ts: where one transformation keeps its state, and what its event log says about each slice.
// Under <repo>/.loki/transform/<id>/: inventory.json, plan.json, events.jsonl and tree/ (a git worktree on the branch the work lands on).
// The recorded tests are in ~/.loki/transform/<id>/, outside the folder the new code's author works in: some of them are held out. The log is append-only and is the only state: status is read from it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EventLog, readEvents } from "../engine10/events.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import type { Inventory } from "./inventory.ts";
import type { Slice } from "./slices.ts";

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

const ID_RE = /^mod-\d{8}T\d{6}Z-[0-9a-f]{6}$/;
export const isTransformId = (id: string): boolean => ID_RE.test(id);
export function makeTransformId(now: Date = new Date()): string {
  const utc = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const tail = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  return `mod-${utc}-${tail}`;
}

export const transformsDir = (repoDir: string): string => join(repoDir, ".loki", "transform");
export const transformDir = (repoDir: string, id: string): string => join(transformsDir(repoDir), id);
export const treeDir = (repoDir: string, id: string): string => join(transformDir(repoDir, id), "tree");
/** The name holds the hash: two checkouts that record the same slice under one id (a unit job sent again) never meet in one file. */
export const casesPath = (id: string, slice: string, hash: string): string => join(process.env["LOKI_DATA_DIR"] || join(homedir(), ".loki"), "transform", id, `${slice}-${hash.slice(0, 16)}.jsonl`);
/** Beside the run records of the tree, so `loki verify` finds the receipt a statement names. */
export const statementPath = (repoDir: string, id: string, slice: string): string => join(treeDir(repoDir, id), ".loki", "transform", `${slice}.json`);
export const branchName = (id: string): string => `loki/transform-${id}`;

/** The transformation a command means when no id is given: the newest one that got past planning, else the newest. A dry run made after a real
 *  move never hides it, and the time is the log's own: an id only holds seconds. */
export function newestTransform(repoDir: string): string | null {
  const dir = transformsDir(repoDir);
  if (!existsSync(dir)) return null;
  const all = readdirSync(dir).filter(isTransformId).flatMap((id) => readStatus(repoDir, id) ?? []);
  all.sort((a, b) => a.started_at.localeCompare(b.started_at));
  return (all.findLast((t) => t.slices.some((s) => s.step !== "planned")) ?? all.at(-1))?.id ?? null;
}

export type TransformEvent =
  | "transform.started" | "inventory.recorded" | "slices.planned" | "slice.captured" | "slice.prepared" | "slice.built"
  | "slice.proven" | "slice.held" | "slice.cutover" | "transform.published"
  /** The --budget a person set, and what each model step cost (null: not measured), so a resume keeps both. */
  | "budget.set" | "step.cost";

export class TransformLog {
  private readonly log: EventLog;
  constructor(repoDir: string, id: string) {
    this.log = new EventLog(join(transformDir(repoDir, id), "events.jsonl"), id);
  }
  append(type: TransformEvent, data: Record<string, unknown>): EventEnvelope {
    return this.log.append(type, null, data);
  }
}
export const transformEvents = (repoDir: string, id: string): EventEnvelope[] => readEvents(join(transformDir(repoDir, id), "events.jsonl"));

/** What slice.captured records about the sealed tests; the sha256 is of cases.jsonl byte for byte. */
export interface Captured {
  slice: string;
  tests: number;
  held_out: string[];
  sha256: string;
  at: string;
  /** The commit of the old system the behaviour was recorded from. */
  old_commit: string;
  /** What ran the old code, e.g. "Python 3.12.4". */
  runtime: string;
  /** The Python that ran it, used for the old side from then on, and whether that is Python 2. */
  python: string;
  python2: boolean;
  /** Percent of the old code's branches the tests reach; null when it was not measured. */
  branch_pct: number | null;
  /** Who chose the inputs. The recorded results always come from running the old system. */
  inputs_from: string;
  dropped: number;
  /** Of the tests, how many run the slice's file as a program; null when nothing says it is one. */
  program_runs: number | null;
  /** Public classes of the files. Their names are tested; what their methods do only where a recorded call reaches them. */
  classes: string[];
}
export type Side = "old" | "new";
export interface CutoverState { side: Side; at: string; commit: string; by: string; deploy_record: string | null }
export type SliceStep = "planned" | "captured" | "held" | "proven";
export interface SliceStatus {
  slice: string;
  step: SliceStep;
  captured: Captured | null;
  /** The commit holding this slice's tests and switch, made before its new code. */
  prepared: string | null;
  built: { run_id: string | null; verdict: string | null; commit: string | null } | null;
  proven: { commit: string; compared: number; statement: string } | null;
  held: { at_step: string; reasons: string[] } | null;
  /** Per deploy target: which side it runs now. A target that never had a cut-over is absent: it runs the old side. */
  targets: Record<string, CutoverState>;
}
export interface TransformStatus {
  id: string;
  to: string;
  branch: string;
  old_commit: string;
  started_at: string;
  pr: string | null;
  slices: SliceStatus[];
}

/** Reads the log into the state of each slice. Null when this id has no started event. */
export function readStatus(repoDir: string, id: string): TransformStatus | null {
  const events = transformEvents(repoDir, id);
  const started = events.find((e) => e.type === "transform.started");
  if (!started) return null;
  const of = new Map<string, SliceStatus>();
  const at = (name: unknown): SliceStatus => {
    const slice = String(name);
    const had = of.get(slice);
    if (had) return had;
    const fresh: SliceStatus = { slice, step: "planned", captured: null, prepared: null, built: null, proven: null, held: null, targets: {} };
    of.set(slice, fresh);
    return fresh;
  };
  let pr: string | null = null;
  for (const e of events) {
    const d = e.data;
    if (e.type === "slices.planned") for (const s of d["slices"] as string[]) at(s);
    if (e.type === "transform.published") pr = String(d["url"]);
    if (!e.type.startsWith("slice.")) continue;
    const s = at(d["slice"]);
    if (e.type === "slice.captured") {
      s.captured ??= { ...(d as unknown as Captured), at: e.ts }; // the first seal counts; a second one can never replace it
      s.step = "captured";
      s.held = null;
    } else if (e.type === "slice.prepared") {
      s.prepared = String(d["commit"]);
    } else if (e.type === "slice.built") {
      s.built = { run_id: (d["run_id"] as string | null) ?? null, verdict: (d["verdict"] as string | null) ?? null, commit: (d["commit"] as string | null) ?? null };
    } else if (e.type === "slice.proven") {
      s.proven = { commit: String(d["commit"]), compared: Number(d["compared"]), statement: String(d["statement"]) };
      s.step = "proven";
      s.held = null;
    } else if (e.type === "slice.held") {
      s.prepared = null; // the branch went back to before this slice
      s.held = { at_step: String(d["at_step"]), reasons: d["reasons"] as string[] };
      s.step = "held";
    } else if (e.type === "slice.cutover" && d["ok"] === true) {
      s.targets[String(d["target"])] = { side: d["side"] as Side, at: e.ts, commit: String(d["commit"]), by: String(d["by"]), deploy_record: (d["deploy_record"] as string | null) ?? null };
    }
  }
  const s0 = started.data;
  return { id, to: String(s0["to"]), branch: String(s0["branch"]), old_commit: String(s0["old_commit"]), started_at: started.ts, pr, slices: [...of.values()] };
}

/** Where Loki left the branch: the last preparation or landed slice, a held slice's preparation taken back. */
export function headCommit(repoDir: string, id: string): string | null {
  let head: string | null = null;
  let open: { slice: unknown; before: string | null } | null = null; // the last prepared slice, while it is neither landed nor held
  for (const e of transformEvents(repoDir, id)) {
    if (e.type === "transform.started") head = String(e.data["old_commit"]);
    if (e.type === "slice.prepared") {
      open = { slice: e.data["slice"], before: head };
      head = String(e.data["commit"]);
    }
    if (e.type === "slice.proven") {
      open = null;
      head = String(e.data["commit"]);
    }
    if (e.type === "slice.held" && open !== null && open.slice === e.data["slice"]) {
      head = open.before;
      open = null;
    }
  }
  return head;
}

/** The newest proven commit of the branch: what a cut-over deploys. A slice that is prepared or being built after it is not part of it, and has no receipt. */
export const provenCommit = (repoDir: string, id: string): string | null => (transformEvents(repoDir, id).findLast((e) => e.type === "slice.proven")?.data["commit"] as string | undefined) ?? null;

/** The commit a target runs: the last one a switch, a rollback or a put-back deployed there. */
export function deployedCommit(repoDir: string, id: string, target: string): string | null {
  const last = transformEvents(repoDir, id).findLast((e) => e.type === "slice.cutover" && e.data["target"] === target && (e.data["ok"] === true || e.data["restored"] === true));
  return last ? String(last.data["commit"]) : null;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
export const readInventory = (repoDir: string, id: string): Inventory => readJson<Inventory>(join(transformDir(repoDir, id), "inventory.json"));

export interface Plan { slices: Slice[]; left: { files: string[]; why: string }[] }
/** The slices as planned. The file's sha256 must still be the one in the log, so an edited plan is never read as the planned one. */
export function readPlan(repoDir: string, id: string): Plan {
  const raw = readFileSync(join(transformDir(repoDir, id), "plan.json"), "utf8");
  const want = transformEvents(repoDir, id).find((e) => e.type === "slices.planned")?.data["sha256"];
  if (sha256(raw) !== want) throw new Error("plan.json is not the plan the log records");
  return JSON.parse(raw) as Plan;
}
