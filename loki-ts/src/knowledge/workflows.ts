// New file: no module owns what a reusable workflow or a composite action promises its callers, and the dependency index (edges.ts) and the pull request
// check (commands/verify_pr.ts) must both judge it by one rule.
// A caller writes `uses: owner/repo/.github/workflows/x.yml@ref` (a job) or `uses: owner/repo/path@ref` (a step). A `./` call is the same commit as its
// callee and is not read. An action or workflow of a repository nobody connected is not judged.

export interface Promised {
  /** Input or secret name (lower case) to whether a caller must pass it. */
  inputs: Record<string, boolean>;
  secrets: Record<string, boolean>;
  outputs: string[];
  /** A JavaScript or container action may set outputs it never declares. */
  open?: boolean;
}
export interface WorkflowCall {
  /** owner/name, lower case. */
  repo: string;
  /** The workflow file, or the action's folder ("" at the root). */
  target: string;
  ref: string;
  /** The calling file and line. */
  path: string;
  line: number;
  /** True for a job that calls a reusable workflow, false for a step that uses an action. */
  job: boolean;
  with: string[];
  secrets: string[] | "inherit";
  /** Outputs of this call that the calling file reads. */
  reads: string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const keys = (v: unknown): string[] => Object.keys(obj(v)).map((k) => k.toLowerCase());
const parse = (content: string): Obj => {
  try {
    return obj(Bun.YAML.parse(content));
  } catch {
    return {};
  }
};

export const isWorkflowFile = (path: string): boolean => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path);
export const isActionFile = (path: string): boolean => /(^|\/)action\.ya?ml$/i.test(path);
/** How a caller names what this file declares: the workflow file itself, or the action's folder. */
export const targetOf = (path: string): string => (isActionFile(path) ? path.replace(/(^|\/)action\.ya?ml$/i, "") : path);

/** What the file promises its callers; null when nothing can call it, or it cannot be read. */
export function promisedBy(path: string, content: string): Promised | null {
  const doc = parse(content);
  let decl: Obj;
  if (isActionFile(path)) {
    if (!Object.keys(obj(doc.runs)).length) return null;
    decl = doc;
  } else if (isWorkflowFile(path)) {
    const on: unknown = doc.on ?? doc["true"]; // YAML 1.1 reads a bare `on` as true
    const called = typeof on === "string" ? on === "workflow_call" : Array.isArray(on) ? on.includes("workflow_call") : Object.hasOwn(obj(on), "workflow_call");
    if (!called) return null;
    decl = obj(obj(on).workflow_call);
  } else return null;
  const needed = (rows: unknown): Record<string, boolean> =>
    Object.fromEntries(Object.entries(obj(rows)).map(([k, v]) => [k.toLowerCase(), String(obj(v).required) === "true" && obj(v).default === undefined]));
  return { inputs: needed(decl.inputs), secrets: needed(decl.secrets), outputs: keys(decl.outputs), ...(isActionFile(path) && obj(doc.runs).using !== "composite" ? { open: true } : {}) };
}

const USES = /^([\w.-]+\/[\w.-]+)((?:\/[\w.@-]+)*?)@([\w./-]+)$/;

/** The calls a workflow or action file makes into other repositories. */
export function callsIn(path: string, content: string): WorkflowCall[] {
  if ((!isWorkflowFile(path) && !isActionFile(path)) || !content.includes("uses")) return [];
  const doc = parse(content), lines = content.split("\n"), from = new Map<string, number>();
  const lineFor = (uses: string): number => {
    for (let i = from.get(uses) ?? 0; i < lines.length; i++) {
      const m = /^\s*(?:-\s+)?["']?uses["']?\s*:\s*["']?([^"'\s#]+)/.exec(lines[i]!);
      if (m?.[1] === uses) { from.set(uses, i + 1); return i + 1; }
    }
    return 1;
  };
  const out: WorkflowCall[] = [];
  // A step id belongs to its job (or to the composite action), so reads of a step are looked for there only. A job id belongs to the whole file.
  const add = (node: Obj, job: boolean, id: string, scope: string): void => {
    const uses = typeof node.uses === "string" ? node.uses.trim() : "";
    const m = USES.exec(uses);
    if (!m) return; // a local path, a container image, or an expression
    const name = id.replace(/[^\w-]/g, "");
    const at = `(?:\\.${name}|\\[\\s*'{1,2}${name}'{1,2}\\s*\\])`; // .name or ['name'], the quotes doubled inside a single-quoted YAML scalar
    const reads = name ? [...scope.matchAll(new RegExp(`\\b(?:${job ? "needs" : "steps"}${at}|jobs${job ? at : "(?!)"})\\.outputs(?:\\.|\\[\\s*'{1,2})([\\w-]+)`, "g"))].map((r) => r[1]!.toLowerCase()) : []; // outputs.name or outputs['name']
    out.push({ repo: m[1]!.toLowerCase(), target: m[2]!.replace(/^\//, ""), ref: m[3]!, path, line: lineFor(uses), job, with: keys(node.with),
      secrets: node.secrets === "inherit" ? "inherit" : keys(node.secrets), reads: [...new Set(reads)] });
  };
  for (const [id, job] of Object.entries(obj(doc.jobs))) {
    add(obj(job), true, id, content);
    const scope = JSON.stringify(job);
    for (const step of list(obj(job).steps)) add(obj(step), false, String(obj(step).id ?? ""), scope);
  }
  const composite = JSON.stringify([doc.runs ?? null, doc.outputs ?? null]);
  for (const step of list(obj(doc.runs).steps)) add(obj(step), false, String(obj(step).id ?? ""), composite);
  return out;
}

/** A full commit id or an exact version tag stays on what it was written against. A branch or a moving tag such as v3 follows the callee. */
export const fixedRef = (ref: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref) || /^v?\d+\.\d+\.\d+$/.test(ref);

/** Why this call would not work against what the callee promises; [] when it would. `now` null: there is nothing left to call. */
export function breaks(call: WorkflowCall, now: Promised | null): string[] {
  if (!now) return [call.job ? "the workflow is gone or can no longer be called" : "the action is gone"];
  const out: string[] = [];
  // GitHub refuses a job call with a wrong input. A step that uses an action only draws a warning (see warns).
  if (call.job) out.push(...inputFaults(call, now));
  if (call.job && call.secrets !== "inherit") {
    for (const k of call.secrets) if (!Object.hasOwn(now.secrets, k)) out.push(`secret "${k}" is passed and no longer accepted`);
    for (const [k, required] of Object.entries(now.secrets)) if (required && !call.secrets.includes(k)) out.push(`required secret "${k}" is not passed`);
  }
  if (!now.open) for (const k of call.reads) if (!now.outputs.includes(k)) out.push(`output "${k}" is read and no longer given`);
  return out;
}

/** What a step that uses an action gets wrong without failing for it. */
export const warns = (call: WorkflowCall, now: Promised | null): string[] => (now && !call.job ? inputFaults(call, now) : []);

function inputFaults(call: WorkflowCall, now: Promised): string[] {
  const out: string[] = [];
  for (const k of call.with) if (!Object.hasOwn(now.inputs, k)) out.push(`input "${k}" is passed and no longer accepted`);
  for (const [k, required] of Object.entries(now.inputs)) if (required && !call.with.includes(k)) out.push(`required input "${k}" is not passed`);
  return out;
}
