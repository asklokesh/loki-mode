// The Magic Modules tools. list, get, stats and tokens-extract read the project's own files (.loki/magic/registry.json and the project's style and component
// files); generate, update and debate run the `loki magic` command with the flags that command takes. Every tool answers with {ok: true, ...} or
// {ok: false, error, ...} and never throws, so a client always gets a well-formed result.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type ToolDef } from "./contract.ts";
import { runLokiBin, type LokiExit } from "./tools_run.ts";
import { maskForModel } from "../util/redact.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
// A project-relative path of letters, digits and _ . @ / -, at most 255 characters, not starting with - or /, with no .. segment (#747).
const PLACEMENT_RE = /^[A-Za-z0-9_.@][A-Za-z0-9_.@/-]{0,254}$/;
const CLI_TIMEOUT_MS = 600000;
const fail = (message: string, extra: Rec = {}): Rec => ({ ok: false, error: message, ...extra });
const ok = (fields: Rec): Rec => ({ ok: true, ...fields });
const checkName = (name: unknown): string | null => typeof name !== "string" || !name ? "name must be a non-empty string" : NAME_RE.test(name) ? null : "name must match ^[a-zA-Z][a-zA-Z0-9_-]*$ (letters, digits, underscore, hyphen; must start with a letter)";
const checkPlacement = (p: unknown): string | null => {
  if (typeof p !== "string")
    return "placement must be a string";
  if (!p)
    return null;
  return !PLACEMENT_RE.test(p) || p.split("/").includes("..") ? "placement must be a project-relative path of letters, digits and _ . @ / - (at most 255 characters, not starting with - or /, no .. segment)" : null;
};

export type LokiRunner = (args: string[], timeoutMs: number) => LokiExit | Promise<LokiExit>;

let runner: LokiRunner = (args, timeoutMs) => runLokiBin(args, { timeoutMs });

/** A test hands the tools a stand-in for the loki command. */
export const setLokiRunner = (r: LokiRunner): void => { runner = r; };

/** Run `loki <args>`: JSON on stdout is the answer; anything else is returned as text. */
async function runLoki(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<Rec> {
  const cmd = ["loki", ...args];
  const r = await runner(args, timeoutMs);
  if (r.timedOut)
    return fail("loki CLI timed out", { command: cmd, timeout_seconds: timeoutMs / 1000 });
  if (r.error)
    return fail(`failed to invoke loki CLI: ${r.error}`, { command: cmd });
  const stdout = r.stdout.trim();
  const stderr = r.stderr.trim();
  if (r.status !== 0)
    { // an error result carries the message only, so the command's own words go in it, marked untrusted by server.ts
    const said = maskForModel((stderr || stdout).replace(/\u001b\[[0-9;]*m/g, "")).slice(-600);
    return fail(`loki CLI exited with code ${r.status}${said ? `: ${said}` : ""}`, { command: cmd, stdout, stderr, returncode: r.status });
  }
  if (stdout) {
    try {
      const parsed: unknown = JSON.parse(stdout);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ok: true, ...(parsed as Rec) } : ok({ result: parsed });
    }
    catch {
      return ok({ stdout, stderr });
    }
  }
  return ok({ stdout, stderr });
}

// ---- The registry file ----
const registryFile = (): string => join(process.cwd(), ".loki", "magic", "registry.json");

/** Only a missing file is an empty registry; one that cannot be read or parsed is a failure, never "no components". */
function loadRegistry(): { components: Rec[]; updated_at: string } | { error: Rec } {
  try {
    const d = JSON.parse(readFileSync(registryFile(), "utf8")) as Rec | null;
    if (!d || typeof d !== "object" || Array.isArray(d) || !Array.isArray(d["components"] ?? []))
      return { error: fail("registry unreadable: .loki/magic/registry.json is not a registry object") };
    return { components: ((d["components"] ?? []) as Rec[]).filter((c) => c && typeof c === "object"), updated_at: String(d["updated_at"] ?? "") };
  }
  catch (e) {
    if ((e as { code?: string }).code === "ENOENT")
      return { components: [], updated_at: "" };
    return { error: fail(`registry unreadable: ${(e as Error).message}`) };
  }
}

const ENTRY_DEFAULTS: Rec = { version: "1.0.0", spec_path: "", react_path: "", webcomponent_path: "", test_path: "", spec_hash: "", created_at: "", updated_at: "", tags: [], description: "", targets: ["react"], debate_passed: false, debate_result: {}, deprecated: false, replaces: "" };
const entry = (c: Rec): Rec => ({ ...ENTRY_DEFAULTS, ...Object.fromEntries(Object.entries(c).filter(([k]) => k in ENTRY_DEFAULTS || k === "name")) });

// ---- Tools ----
const generate = async (a: Rec): Promise<Rec> => {
  const e = checkName(a["name"]);
  if (e)
    return fail(e, { name: a["name"] });
  if (!["react", "webcomponent", "both"].includes(a["target"]))
    return fail("target must be one of ['both', 'react', 'webcomponent']", { target: a["target"] });
  const pe = checkPlacement(a["placement"]);
  if (pe)
    return fail(pe, { placement: a["placement"] });
  const args = ["magic", "generate", a["name"], "--target", a["target"]];
  if (a["description"])
    args.push("--description", a["description"]);
  if (a["placement"])
    args.push("--placement", a["placement"]);
  if (a["tags"]?.length)
    args.push("--tags", a["tags"].join(","));
  return runLoki(args);
};

const list = (a: Rec): Rec => {
  const q = String(a["query"] ?? "").toLowerCase().trim();
  const tags = new Set<string>(a["tags"] ?? []);
  const reg = loadRegistry();
  if ("error" in reg)
    return reg.error;
  const found = reg.components.filter((c) => {
    if (q && !String(c["name"] ?? "").toLowerCase().includes(q) && !String(c["description"] ?? "").toLowerCase().includes(q))
      return false;
    if (tags.size && ![...tags].every((t) => (c["tags"] ?? []).includes(t)))
      return false;
    if (a["target"] && !(c["targets"] ?? []).includes(a["target"]) && !(c["targets"] ?? []).includes("both"))
      return false;
    return true;
  }).map(entry);
  return ok({ count: found.length, components: found });
};

const get = (a: Rec): Rec => {
  const e = checkName(a["name"]);
  if (e)
    return fail(e, { name: a["name"] });
  const reg = loadRegistry();
  if ("error" in reg)
    return reg.error;
  const c = reg.components.find((x) => x["name"] === a["name"]);
  return c ? ok({ component: entry(c) }) : fail(`component not found: ${a["name"]}`, { name: a["name"] });
};

const update = async (a: Rec): Promise<Rec> => {
  const e = checkName(a["name"]);
  if (e)
    return fail(e, { name: a["name"] });
  // `loki magic update` regenerates from the spec files and has no flag to carry a new spec text: edit the spec, then update.
  if (a["spec_update"])
    return fail("spec_update is not supported: `loki magic update` regenerates from .loki/magic/specs; edit the spec file, then update", { name: a["name"] });
  if (!existsSync(join(process.cwd(), ".loki", "magic", "specs", `${a["name"]}.md`)))
    return fail(`no spec for component: .loki/magic/specs/${a["name"]}.md does not exist`, { name: a["name"] });
  return runLoki(["magic", "update", "--name", a["name"], ...(a["force"] ? ["--force"] : [])]);
};

const debate = async (a: Rec): Promise<Rec> => {
  const e = checkName(a["name"]);
  if (e)
    return fail(e, { name: a["name"] });
  if (!Number.isInteger(a["rounds"]) || a["rounds"] < 1)
    return fail("rounds must be a positive integer", { rounds: a["rounds"] });
  if (a["personas"]?.length)
    return fail("personas is not supported: `loki magic debate` takes --rounds only", { name: a["name"] });
  return runLoki(["magic", "debate", a["name"], "--rounds", String(a["rounds"])]);
};

const stats = (): Rec => {
  const reg = loadRegistry();
  if ("error" in reg)
    return reg.error;
  const comps = reg.components;
  const total = comps.length;
  const deprecated = comps.filter((c) => c["deprecated"]).length;
  const targets: Rec = { react: 0, webcomponent: 0, both: 0 };
  for (const c of comps)
    for (const t of c["targets"] ?? [])
      if (t in targets)
        targets[t] += 1;
  const scores = comps.map((c) => (c["debate_result"] ?? {})["score"]).filter((s): s is number => typeof s === "number");
  const tags: Rec = {};
  for (const c of comps)
    for (const t of c["tags"] ?? [])
      tags[t] = (tags[t] ?? 0) + 1;
  return ok({ total, active: total - deprecated, deprecated, targets, debate_passed: comps.filter((c) => c["debate_passed"]).length, avg_debate_score: scores.length ? scores.reduce((x, y) => x + y, 0) / scores.length : 0, tags, updated_at: reg.updated_at });
};

// ---- Design tokens observed in the project (extract_from_codebase, never saved) ----
const EXCLUDE = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "out", "coverage", ".venv", "venv", "__pycache__", ".cache", ".parcel-cache", ".turbo", ".vercel", ".svelte-kit", "target"]);
const SPACING_BUCKETS: [
  string,
  number
][] = [["xs", 4], ["sm", 8], ["md", 12], ["lg", 16], ["xl", 24], ["2xl", 32], ["3xl", 48]];

function walk(root: string, accept: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const go = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    }
    catch {
      return;
    }
    for (const n of names) {
      if (EXCLUDE.has(n))
        continue;
      const p = join(dir, n);
      let st;
      try {
        st = statSync(p);
      }
      catch {
        continue;
      }
      if (st.isDirectory())
        go(p);
      else if (st.isFile() && accept(relative(root, p).split(sep).join("/")))
        out.push(p);
    }
  };
  go(root);
  return out.sort();
}

const readText = (p: string): string => { try {
  return readFileSync(p, "utf8");
}
catch {
  return "";
} };
const looksColor = (v: string): boolean => {
  const x = v.trim().toLowerCase();
  return /^#[0-9a-f]{3,8}$/.test(x) || /^(rgb|rgba|hsl|hsla)\(/.test(x);
};

const looksLength = (v: string): boolean => /^[0-9.]+(px|rem|em|%)$/.test(v.trim().toLowerCase());

class Counter {
  private m = new Map<string, number>();
  add(k: string): void { this.m.set(k, (this.m.get(k) ?? 0) + 1); }
  mostCommon(n: number): [
    string,
    number
  ][] { return [...this.m].sort((a, b) => b[1] - a[1]).slice(0, n); }
}

function spacingBucket(value: string): string | null {
  const m = /^([0-9.]+)px/.exec(value);
  if (!m)
    return null;
  const px = Number(m[1]);
  if (!Number.isFinite(px))
    return null;
  let best: string | null = null;
  let bestDiff: number | null = null;
  for (const [label, b] of SPACING_BUCKETS) {
    const d = Math.abs(px - b);
    if (bestDiff === null || d < bestDiff) {
      best = label;
      bestDiff = d;
    }
  }
  return best;
}

function radiusLabel(value: string): string {
  const v = value.trim().toLowerCase();
  if (v === "9999px" || v === "50%")
    return "full";
  const m = /^([0-9.]+)px/.exec(v);
  if (!m)
    return "md";
  const px = Number(m[1]);
  return px <= 4 ? "sm" : px <= 6 ? "md" : px <= 9 ? "lg" : "xl";
}

export function extractTokens(root: string): Rec {
  const observed: Rec = { colors: {}, spacing: {}, typography: {}, radii: {}, shadows: {} };
  const cssVar = /--([a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g;
  const twSpacing = /\b(?:p|m|gap|px|py|mx|my|pt|pb|pl|pr|mt|mb|ml|mr|space-x|space-y)-(\d+)\b/g;
  const hex = /#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
  const fontFamily = /font-family\s*:\s*([^;]+);/gi;
  const radius = /border-radius\s*:\s*([0-9.]+(?:px|rem|em|%)|9999px);/gi;
  const shadow = /box-shadow\s*:\s*([^;]+);/gi;
  const colors = new Counter();
  const spacing = new Counter();
  const fonts = new Counter();
  const radii = new Counter();
  const shadows = new Counter();
  for (const p of walk(root, (r) => /\.(css|scss)$/.test(r) || r.endsWith("loki-unified-styles.js"))) {
    const text = readText(p);
    if (!text)
      continue;
    for (const [, name, raw] of text.matchAll(cssVar)) {
      const value = raw!.trim();
      const key = name!.toLowerCase();
      if (looksColor(value)) {
        observed["colors"][key] = value;
        colors.add(value);
      }
      else if (looksLength(value)) {
        if (!(key in observed["spacing"]))
          observed["spacing"][key] = value;
      }
      else if (key.includes("font")) {
        if (!(key in observed["typography"]))
          observed["typography"][key] = value;
      }
    }
    for (const [, h] of text.matchAll(hex))
      colors.add(`#${h!.toUpperCase()}`);
    for (const [, f] of text.matchAll(fontFamily))
      fonts.add(f!.trim());
    for (const [, r] of text.matchAll(radius))
      radii.add(r!.trim());
    for (const [, s] of text.matchAll(shadow))
      shadows.add(s!.trim());
  }
  for (const p of walk(root, (r) => /\.(tsx|jsx)$/.test(r))) {
    const text = readText(p);
    if (!text)
      continue;
    for (const [, step] of text.matchAll(twSpacing))
      spacing.add(`${Number(step) * 4}px`);
    for (const [, h] of text.matchAll(hex))
      colors.add(`#${h!.toUpperCase()}`);
  }
  for (const [value] of colors.mostCommon(24)) {
    if (!Object.values(observed["colors"]).includes(value)) {
      const k = `c-${value.trim().replace(/^#/, "").toLowerCase()}`;
      if (!(k in observed["colors"]))
        observed["colors"][k] = value;
    }
  }
  for (const [value] of spacing.mostCommon(12)) {
    const b = spacingBucket(value);
    if (b && !(b in observed["spacing"]))
      observed["spacing"][b] = value;
  }
  for (const [value] of fonts.mostCommon(4)) {
    const k = /sans|inter/i.test(value) ? "font-sans" : /mono/i.test(value) ? "font-mono" : "font-serif";
    if (!(k in observed["typography"]))
      observed["typography"][k] = value;
  }
  for (const [value] of radii.mostCommon(6)) {
    const l = radiusLabel(value);
    if (!(l in observed["radii"]))
      observed["radii"][l] = value;
  }
  for (const [value] of shadows.mostCommon(4))
    for (const slot of ["sm", "md", "lg"])
      if (!(slot in observed["shadows"])) {
        observed["shadows"][slot] = value;
        break;
      }
  return observed;
}

const magicTool = (name: string, description: string, params: ToolDef["params"], run: ToolDef["run"]): ToolDef => ({ name, description, params, run, untrusted: ["*", "error"] }); // names, tags and tokens are words out of the project's files
export const MAGIC_TOOLS: readonly ToolDef[] = [
  magicTool("loki_magic_generate", "Generate a new component from a description.\nUse it to create a Magic Modules component with a name, a description and a target. Returns ok with what `loki magic generate` printed in stdout and stderr (read the registered entry with loki_magic_get); a failure is an error result whose error holds the command's last words, marked untrusted.", [
    { name: "name", type: "string", required: true, description: "Component name (must match ^[a-zA-Z][a-zA-Z0-9_-]*$)" },
    { name: "description", type: "string", default: "", description: "Natural-language description of what the component does" },
    { name: "target", type: "string", default: "react", description: "react, webcomponent or both" },
    { name: "placement", type: "string", default: "", description: "Optional project-relative path where the component goes (letters, digits and _ . @ / -; no .. segment)" },
    { name: "tags", type: "string[]", nullable: true, description: "Tags for registry search" },
  ], (a) => generate(a)),
  magicTool("loki_magic_list", "List or search registered Magic Modules components.\nUse it to see what components exist, filtered by a name or description substring, tags (all must match) or target framework.", [
    { name: "query", type: "string", default: "", description: "Substring match against component names and descriptions" },
    { name: "tags", type: "string[]", nullable: true, description: "Filter by tags (AND logic)" },
    { name: "target", type: "string", nullable: true, description: "Filter by target framework" },
  ], (a) => list(a)),
  magicTool("loki_magic_get", "Fetch details for one registered Magic Modules component.", [
    { name: "name", type: "string", required: true, description: "Component name (must match ^[a-zA-Z][a-zA-Z0-9_-]*$)" },
  ], (a) => get(a)),
  magicTool("loki_magic_update", "Update a Magic Modules component when its spec has changed.\nRuns `loki magic update` for the component: it regenerates only when the spec hash has diverged, or always with force.", [
    { name: "name", type: "string", required: true, description: "Component name" },
    { name: "spec_update", type: "string", default: "", description: "Not supported: edit .loki/magic/specs/<name>.md, then update" },
    { name: "force", type: "boolean", default: false, description: "Regenerate even when the spec has not changed" },
  ], (a) => update(a)),
  magicTool("loki_magic_debate", "Run the multi-persona debate on an existing Magic Modules component.\nRuns `loki magic debate` for the component with the given number of rounds.", [
    { name: "name", type: "string", required: true, description: "Component name" },
    { name: "rounds", type: "integer", default: 3, description: "Number of debate rounds" },
    { name: "personas", type: "string[]", nullable: true, description: "Not supported: the command uses its default personas" },
  ], (a) => debate(a)),
  magicTool("loki_magic_tokens_extract", "Extract design tokens from the current codebase.\nReturns the colors, spacing, typography, radii and shadows observed in the project's style and component files. Observation only: nothing is saved.", [], () => ok(extractTokens(process.cwd()))),
  magicTool("loki_magic_stats", "Magic Modules registry stats: total components, per-target counts, debate pass rate and tag counts.", [], () => stats()),
];
