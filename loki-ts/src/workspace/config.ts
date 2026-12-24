// loki.yaml for workspaces: where the file is, how it is read, and the validation against schemas/loki-yaml.schema.json (the one key list).
// Ported from the parts of autonomy/lib/loki_yaml.py a workspace run uses. YAML is parsed by Bun's own parser; nothing is evaluated.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { safeGitSpawn } from "../util/safe_git.ts";

export type Json = Record<string, unknown>;
export interface RepoEntry { repo: string; path?: string; after?: string[]; [k: string]: unknown }
export interface Workspace { repos?: RepoEntry[]; integration?: { command?: string; [k: string]: unknown }; [k: string]: unknown }
export type Workspaces = Record<string, Workspace>;

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** The repo-root loki.yaml, else ~/.loki/loki.yaml; null when neither exists. */
export function findConfig(cwd: string = process.cwd(), home: string = homedir()): string | null {
  const top = safeGitSpawn(cwd, ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const root = top.status === 0 ? top.stdout.trim() : "";
  for (const c of [join(root || cwd, "loki.yaml"), join(home, ".loki", "loki.yaml")]) {
    try { if (statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

const typeOk = (v: unknown, t: string): boolean => {
  switch (t) {
    case "object": return isObj(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "boolean": return typeof v === "boolean";
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "number": return typeof v === "number";
    default: return true;
  }
};
const TYPE_WORDS: Record<string, string> = { integer: "an integer", object: "a mapping", array: "a list", string: "a string", number: "a number", boolean: "true or false" };
const pyRepr = (v: unknown): string => (typeof v === "string" ? `'${v}'` : String(v));

/** Validates against the JSON-schema subset loki-yaml.schema.json uses; messages are the ones `loki config validate` prints. */
export function validate(data: unknown, schema: Json, path = "", out: string[] = []): string[] {
  const label = path || "(top level)";
  const t = schema["type"] as string | undefined;
  const secret = schema["x-secret-ref"];
  const shown = secret || !(typeof data === "string" || typeof data === "number") ? "" : ` (got ${pyRepr(data)})`;
  if (t && !typeOk(data, t)) { out.push(`${label}: must be ${TYPE_WORDS[t]}${shown}`); return out; }
  if (isObj(data)) {
    const props = (schema["properties"] ?? {}) as Json;
    for (const [k, v] of Object.entries(data)) {
      const kp = `${path ? `${path}.` : ""}${k}`;
      if (!(k in props)) {
        const extra = schema["additionalProperties"];
        if (extra === false) out.push(`${kp}: unknown key (allowed: ${Object.keys(props).sort().join(", ")})`);
        else if (isObj(extra)) validate(v, extra, kp, out);
      } else validate(v, props[k] as Json, kp, out);
    }
  } else if (Array.isArray(data)) {
    data.forEach((v, i) => validate(v, (schema["items"] ?? {}) as Json, `${path}[${i}]`, out));
  } else if (typeof data === "string") {
    const pat = schema["pattern"] as string | undefined;
    const en = schema["enum"] as string[] | undefined;
    if (secret && !new RegExp(pat ?? "").test(data)) out.push(`${label}: must be the NAME of an environment variable (UPPER_CASE letters, digits, underscore), not the secret itself`);
    else if (pat && !new RegExp(pat).test(data)) out.push(`${label}: does not match ${pat}${shown}`);
    else if (en && !en.includes(data)) out.push(`${label}: must be one of ${en.join(", ")}${shown}`);
    else if (data.length < ((schema["minLength"] as number | undefined) ?? 0)) out.push(`${label}: must not be empty`);
  }
  if (typeof data === "number") {
    const s = schema as { minimum?: number; maximum?: number; exclusiveMinimum?: number };
    if (s.minimum !== undefined && data < s.minimum) out.push(`${label}: must be >= ${s.minimum}${shown}`);
    else if (s.maximum !== undefined && data > s.maximum) out.push(`${label}: must be <= ${s.maximum}${shown}`);
    else if (s.exclusiveMinimum !== undefined && data <= s.exclusiveMinimum) out.push(`${label}: must be > ${s.exclusiveMinimum}${shown}`);
  }
  return out;
}

/** The keys in `data` that are still accepted and do nothing ("deprecated" in the schema), each once; `[]` stands for any item of a list. */
export function unusedKeys(data: unknown, schema: Json, path = ""): string[] {
  if (Array.isArray(data)) return [...new Set(data.flatMap((v) => unusedKeys(v, (schema["items"] ?? {}) as Json, `${path}[]`)))];
  if (!isObj(data)) return [];
  const props = (schema["properties"] ?? {}) as Json, extra = schema["additionalProperties"];
  return Object.keys(data).flatMap((k) => {
    const sub = (k in props ? props[k] : isObj(extra) ? extra : {}) as Json, at = `${path ? `${path}.` : ""}${k}`;
    return sub["deprecated"] === true ? [at] : unusedKeys(data[k], sub, at);
  });
}

export function loadSchema(): Json {
  return JSON.parse(readFileSync(join(REPO_ROOT, "schemas", "loki-yaml.schema.json"), "utf8")) as Json;
}

/** The workspaces block of loki.yaml (or of `cfg` when a caller gives the parsed config) and the validation errors, if any. */
export function loadWorkspaces(cfg?: Json, cwd: string = process.cwd()): { workspaces: Workspaces; errors: string[] } {
  let data = cfg;
  if (data === undefined) {
    const path = findConfig(cwd);
    if (!path || !existsSync(path)) return { workspaces: {}, errors: [] };
    try {
      const parsed = (globalThis as unknown as { Bun: { YAML: { parse(s: string): unknown } } }).Bun.YAML.parse(readFileSync(path, "utf8"));
      data = parsed === null || parsed === undefined ? {} : (parsed as Json);
    } catch (e) { return { workspaces: {}, errors: [`${path}: invalid YAML: ${(e as Error).message.split("\n")[0]}`] }; }
    if (!isObj(data)) return { workspaces: {}, errors: [`${path}: top level must be a mapping`] };
    const errors = validate(data, loadSchema());
    if (errors.length) return { workspaces: {}, errors };
  }
  return { workspaces: ((data["workspaces"] as Workspaces | undefined) ?? {}), errors: [] };
}
