// Checks by kind of file, for changed files no test runner covers. runLintChecks (stages/verify.ts) owns Python, shell and TypeScript; this table owns the rest.
// New file: no existing module owns checks for infrastructure, notebook and migration files.
// Nothing here runs init, plan, apply or install, logs in, or is meant to reach a network or a cluster. A static pass is never executed proof (it has no test count).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { MIGRATION_FILE } from "../ship/change.ts";
import { migrationFindings, neverJudged } from "./migration_rules.ts";
import { safeGit } from "../util/safe_git.ts";
import { notStartedCheck, runCheck, type RunOpts, type VerifyCheck } from "./stages/verify.ts";
import type { RunContext } from "./types.ts";

type Env = { ctx: RunContext; changed: string[]; all: readonly string[]; signal: AbortSignal; checks: VerifyCheck[]; opts: RunOpts; na: string[] };

/** The nearest directory at or above `file` (repository-relative, "." for the root) that holds one of `markers`. A deleted file still counts for its chart or overlay. */
function owner(repo: string, file: string, markers: readonly string[]): string | null {
  for (let d = dirname(file); ; d = dirname(d)) {
    if (markers.some((m) => existsSync(join(repo, d, m)))) return d;
    if (d === "." || d === dirname(d)) return null;
  }
}
const owners = (e: Env, markers: readonly string[]): string[] => [...new Set(e.changed.map((f) => owner(e.ctx.repoDir, f, markers)).filter((d): d is string => d !== null))].sort();
const present = (e: Env, f: string): boolean => existsSync(join(e.ctx.repoDir, f));
/** A path that can never be read as an option. */
const arg = (p: string): string => (p.startsWith("-") ? `./${p}` : p);
// a regular file only: a device or a pipe never ends
const read = (p: string): string => { try { return statSync(p).isFile() ? readFileSync(p, "utf8") : ""; } catch { return ""; } };
/** The real path of p when it lies inside root, else null: a link or ".." must not lead the reader out of the repository. */
function inside(root: string, p: string): string | null {
  try { const real = realpathSync(p), r = relative(realpathSync(root), real); return r === ".." || r.startsWith(`..${sep}`) ? null : real; } catch { return null; }
}

async function run(e: Env, name: string, cmd: string, args: string[], extra: RunOpts = {}): Promise<void> {
  await runCheck(e.ctx, name, cmd, args, e.signal, e.checks, { ...e.opts, ...extra, kind: "static" });
}
/** NOT-STARTED, plus the one failure that says a download is missing: Loki downloads nothing, so that check did not run. */
function hook(e: Env, tool: string, cwd: string, version: string[], needs?: { re: RegExp; why: string }): RunOpts["notStarted"] {
  const started = notStartedCheck(e.ctx, e.changed, e.signal, e.opts)(tool, tool, [], cwd, version);
  return async (out) => (needs?.re.test(out) ? needs.why : (await started?.(out)) ?? null);
}

/** True when `dir` (repository-relative) lies in a submodule or another checkout. */
function nested(repo: string, dir: string): boolean {
  for (let d = dir; d !== "." && d !== dirname(d); d = dirname(d)) if (existsSync(join(repo, d, ".git"))) return true;
  return false;
}

const TF = /\.(?:tf|tf\.json|tfvars)$/;
const TF_NEEDS_INIT = /Module not installed|Missing required provider|Module source has changed|(?:terraform|tofu) init\b/;
async function terraform(all: Env, files: string[]): Promise<void> {
  const e: Env = { ...all, opts: { ...all.opts, env: { ...all.opts.env, CHECKPOINT_DISABLE: "1" } } }; // terraform and tofu ask no release server anything
  const PATH = e.opts.path ?? process.env["PATH"] ?? "";
  const tool = !Bun.which("terraform", { PATH }) && Bun.which("tofu", { PATH }) ? "tofu" : "terraform";
  const fmt = files.filter((f) => !f.endsWith(".json") && present(e, f));
  if (fmt.length) await run(e, "lint:terraform-fmt", tool, ["fmt", "-check", ...(fmt.some((f) => f.endsWith(".tfvars")) ? [] : ["-diff"]), ...fmt.map(arg)], { notStarted: hook(e, tool, e.ctx.repoDir, ["-help"]) });
  const json = files.filter((f) => f.endsWith(".json") && present(e, f));
  if (json.length) e.na.push(`${tool} fmt does not read JSON files: ${json.join(", ")}`);
  for (const dir of [...new Set(files.map((f) => dirname(f)))].sort()) {
    const cwd = join(e.ctx.repoDir, dir);
    if (!existsSync(cwd)) continue;
    if (!existsSync(join(cwd, ".terraform"))) { e.na.push(`terraform validate not run in ${dir}: not initialised, and Loki downloads no providers`); continue; }
    // validate starts the providers in .terraform: one the repository itself carries is its own program.
    // Asked of the reviewed repository only. A nested checkout keeps its own file list, so its .terraform cannot be vouched for.
    if (nested(e.ctx.repoDir, dir)) { e.na.push(`terraform validate not run in ${dir}: it is inside another repository`); continue; }
    if (safeGit(e.ctx.repoDir, ["ls-files", "--", `:(icase,literal)${dir === "." ? "" : `${dir}/`}.terraform`]).trim() !== "") { e.na.push(`terraform validate not run in ${dir}: its .terraform directory is committed to the repository`); continue; }
    await run(e, `lint:terraform-validate:${dir}`, tool, ["validate", "-no-color"], { cwd, notStarted: hook(e, tool, cwd, ["-help"], { re: TF_NEEDS_INIT, why: `${tool} validate needs init, which Loki does not run` }) });
  }
  e.na.push("no plan was run: the effect on real infrastructure is unknown");
}

const CHART = ["Chart.yaml"];
/** The meta-schemas helm carries with it. */
const DRAFT = /^https?:\/\/json-schema\.org\/(?:draft-0[467]\/schema|draft\/(?:2019-09|2020-12)\/schema)#?$/;
/** True when rendering `dir` could make helm load a schema from somewhere else: a reference in a values.schema.json that does not point inside
 *  that file, or a packaged subchart whose schema cannot be read here. */
function schemaFetches(dir: string, seen = new Set<string>()): boolean {
  const real = ((): string => { try { return realpathSync(dir); } catch { return dir; } })();
  if (seen.has(real)) return false;
  seen.add(real);
  const raw = read(join(dir, "values.schema.json"));
  const outside = (v: unknown): boolean => v !== null && typeof v === "object" && Object.entries(v).some(([k, x]) =>
    (typeof x === "string" && /^\$(?:ref|dynamicRef|recursiveRef)$/.test(k) && !x.startsWith("#")) ||
    (typeof x === "string" && k === "$schema" && !DRAFT.test(x)) || outside(x));
  // helm drops a byte order mark; a schema that still cannot be read here is not handed to it
  if (raw) { try { if (outside(JSON.parse(raw.replace(/^\uFEFF/, "")))) return true; } catch { return true; } }
  const charts = join(dir, "charts");
  let names: string[] = [];
  try { names = readdirSync(charts); } catch { /* no subcharts */ }
  return names.some((n) => n.endsWith(".tgz") || schemaFetches(join(charts, n), seen));
}
async function helm(e: Env): Promise<void> {
  const dirs = owners(e, CHART);
  const PATH = e.opts.path ?? process.env["PATH"] ?? "";
  for (const dir of dirs) {
    const name = `lint:helm:${dir}`;
    if (!Bun.which("helm", { PATH })) { await run(e, name, "helm", ["lint", arg(dir)]); continue; }
    if (schemaFetches(join(e.ctx.repoDir, dir))) { e.na.push(`helm not run in ${dir}: a values schema could be loaded from elsewhere, or a packaged subchart cannot be read, and Loki reaches no network`); continue; }
    // A library chart cannot be rendered on its own.
    const library = /^type:\s*["']?library["']?\s*(?:#.*)?$/m.test(read(join(e.ctx.repoDir, dir, "Chart.yaml")));
    await run(e, name, "bash", ["-c", library ? 'helm lint "$1"' : 'helm lint "$1" && helm template "$1" >/dev/null', "bash", arg(dir)],
      { notStarted: hook(e, "helm", e.ctx.repoDir, ["version"], { re: /found in Chart\.yaml, but missing in charts\/ directory/, why: "chart dependencies are not downloaded, and Loki downloads none" }) });
  }
  if (dirs.length) e.na.push("not installed to a cluster");
}

const KUSTOMIZATION = ["kustomization.yaml", "kustomization.yml", "Kustomization"];
const REMOTE = /^[a-z][\w+.-]*:|:\/\/|^[\w.-]+@[\w.-]+:|^[\w-]+(?:\.[\w-]+)+[/:]|\?ref=|\/\//i;
/** What kustomize reads as an address before it looks on disk. */
const ADDRESS = /^[a-z][\w+.-]*:|:\/\/|^[\w.-]+@[\w.-]+:|^(?:github|gitlab|bitbucket)\.(?:com|org)[/:]|\?ref=/i;
/** True when a configuration names an address, in its text or once its YAML escapes are read. */
function holdsUrl(text: string): boolean {
  if (text.includes("://")) return true;
  const seen = new Set<unknown>(); // an alias is the same value again: each is looked at once
  const has = (v: unknown): boolean => {
    if (typeof v === "string") return v.includes("://");
    if (v === null || typeof v !== "object" || seen.has(v)) return false;
    seen.add(v);
    return Object.entries(v).some(([k, x]) => k.includes("://") || has(x));
  };
  try { return has(Bun.YAML.parse(text)); } catch { return false; }
}
/** True when building `dir` would fetch something or leave the repository: kubectl kustomize downloads a URL or a git repository it is pointed at. Local bases are followed. */
function fetches(dir: string, root: string, seen = new Set<string>(), inPlugin = false): boolean {
  const at = inside(root, dir); // by real path, so links that loop back are read once
  if (at === null) return true;
  const key = `${inPlugin} ${at}`; // a base read as plugin configuration is read again under the stricter rule
  if (seen.has(key)) return false;
  seen.add(key);
  dir = at; // ".." is taken from the folder a link really leads to
  const file = KUSTOMIZATION.map((n) => join(dir, n)).find((p) => existsSync(p));
  if (file !== undefined && inside(root, file) === null) return true;
  const raw = read(file ?? "");
  let doc: Record<string, unknown>;
  try {
    const docs = [Bun.YAML.parse(raw)].flat().filter((d) => d !== null && d !== undefined); // a closing "---" leaves an empty document
    if (docs.length > 1) return true; // more than one document: what a build would fetch cannot be told from here
    doc = (docs[0] ?? {}) as Record<string, unknown>;
  } catch { return /:\/\/|git@|github\.com|\?ref=/.test(raw); }
  if (inPlugin && holdsUrl(raw)) return true; // an inline patch here is part of the configuration too
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
  // kustomize reads its keys without regard to case
  const field = (v: unknown, k: string): unknown[] => (v !== null && typeof v === "object" ? Object.entries(v).filter(([n]) => n.toLowerCase().replace(/\u017f/g, "s") === k.toLowerCase()).flatMap(([, x]) => list(x)) : []);
  const refs: { ref: unknown; plugin?: boolean }[] = [];
  for (const k of ["resources", "bases", "components", "crds", "configurations", "patchesStrategicMerge"]) refs.push(...field(doc, k).map((ref) => ({ ref })));
  for (const k of ["generators", "transformers", "validators"]) refs.push(...field(doc, k).map((ref) => ({ ref, plugin: true })));
  for (const k of ["patches", "patchesJson6902", "replacements", "openapi"]) refs.push(...field(doc, k).flatMap((v) => field(v, "path")).map((ref) => ({ ref })));
  for (const k of ["configMapGenerator", "secretGenerator"]) for (const g of field(doc, k)) refs.push(...["files", "envs", "env"].flatMap((f) => field(g, f)).map((ref) => ({ ref })));
  return refs.some(({ ref, plugin }) => {
    if (typeof ref !== "string") return false;
    if (ref.includes("\n")) return holdsUrl(ref); // inline configuration
    const v = ref.replace(/^[\w.-]+=/, ""), local = join(dir, v);
    if (ADDRESS.test(v)) return true; // fetched as an address, whatever a path of the same spelling holds
    if (!existsSync(local)) return REMOTE.test(v);
    if (inside(root, local) === null) return true;
    if (statSync(local).isDirectory()) return fetches(local, root, seen, inPlugin || plugin === true);
    return (inPlugin || plugin === true) && holdsUrl(read(local));
  });
}
async function kustomize(e: Env): Promise<void> {
  for (const dir of owners(e, KUSTOMIZATION)) {
    if (fetches(join(e.ctx.repoDir, dir), e.ctx.repoDir)) { e.na.push(`kustomize not run in ${dir}: it names a remote resource or one outside the repository, or holds more than one document, and Loki reaches no network`); continue; }
    await run(e, `lint:kustomize:${dir}`, "kubectl", ["kustomize", arg(dir)], { notStarted: hook(e, "kubectl", e.ctx.repoDir, ["version", "--client"]) });
  }
}

// Parses each notebook and compiles each Python code cell. compile() runs nothing. IPython lines are not Python: they are replaced by `pass`, which keeps line numbers and blocks.
const NOTEBOOK_PY = `
import ast, json, re, sys
PY_BODY = ("%%time", "%%timeit", "%%capture", "%%prun")
def build(src, where):
    compile(src, where, "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
def plain(lines):
    out, more = [], False
    for line in lines:
        text = line.lstrip()
        if more or text.startswith(("%", "!")):
            out.append("" if more else line[:len(line) - len(text)] + "pass")
            more = line.rstrip().endswith("\\\\")
        else:
            out.append(re.sub(r"^(\\s*[A-Za-z_][\\w., ]*=\\s*)[%!].*$", r"\\1None", line))
    return "\\n".join(out)
bad = 0
for path in sys.argv[1:]:
    try:
        with open(path, encoding="utf-8") as f:
            nb = json.load(f)
        cells = nb["cells"] if "cells" in nb else [c for w in nb["worksheets"] for c in w["cells"]]
        for number, cell in enumerate(cells, 1):
            if cell.get("cell_type") != "code":
                continue
            src = cell.get("source", cell.get("input", ""))
            src = src if isinstance(src, str) else "".join(src)
            head = src.lstrip()
            if head.startswith("%%") and head.split()[0] not in PY_BODY:
                continue
            where = "%s cell %d" % (path, number)
            try:
                try:
                    build(src, where)
                except SyntaxError:
                    build(plain(src.split("\\n")), where)
            except (SyntaxError, ValueError) as err:
                bad += 1
                print("%s line %s: %s: %s" % (where, getattr(err, "lineno", None) or "?", type(err).__name__, getattr(err, "msg", err)))
    except Exception as err:
        bad += 1
        print("%s: not a readable notebook: %s: %s" % (path, type(err).__name__, err))
sys.exit(1 if bad else 0)
`;
type Cell = { cell_type?: string; source?: string | string[]; input?: string | string[] };
type Notebook = { metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } }; cells?: Cell[]; worksheets?: { cells?: Cell[] }[] };
/** null when it cannot be read here: python3 then reports why. Python writes NaN and Infinity, which JSON.parse refuses. */
function notebookOf(path: string): Notebook | null {
  try { return JSON.parse(read(path).replace(/([:[,]\s*)(?:NaN|-?Infinity)(?=\s*[,\]}])/g, "$1null")) as Notebook; } catch { return null; }
}
const PY_BODY = /^%%(?:time|timeit|capture|prun)\b/;
/** False only when the notebook can be read and holds no line of Python in any code cell: there is then nothing to compile. */
function compiles(nb: Notebook | null): boolean {
  const sheets: unknown = nb?.worksheets; // any JSON can be here; a shape that is not a notebook is python3's to report
  const cells = nb?.cells ?? (Array.isArray(sheets) ? sheets.flatMap((w: { cells?: Cell[] } | null) => w?.cells ?? []) : undefined);
  if (!Array.isArray(cells)) return true;
  return cells.some((c) => {
    if (c?.cell_type !== "code") return false;
    const src = [c.source ?? c.input ?? ""].flat().join(""), head = src.trimStart();
    if (head.startsWith("%%") && !PY_BODY.test(head)) return false;
    return src.split("\n").some((l) => !/^\s*(?:$|[#%!])/.test(l));
  });
}
const language = (nb: Notebook | null): string => String(nb?.metadata?.language_info?.name ?? nb?.metadata?.kernelspec?.language ?? "").toLowerCase();
const isPython = (nb: Notebook | null): boolean => /^(?:|i?python[\d.]*)$/.test(language(nb));
async function notebook(e: Env, files: string[]): Promise<void> {
  const out = files.filter((f) => present(e, f) && inside(e.ctx.repoDir, join(e.ctx.repoDir, f)) === null);
  if (out.length) e.na.push(`not checked: these notebooks link outside the repository: ${out.join(", ")}`);
  const seen = files.filter((f) => present(e, f) && !out.includes(f)).map((f) => ({ f, nb: notebookOf(join(e.ctx.repoDir, f)) }));
  const python = seen.filter((n) => isPython(n.nb));
  const other = seen.filter((n) => !python.includes(n)).map((n) => n.f);
  if (other.length) e.na.push(`not checked: Loki runs no check for a notebook that is not Python: ${other.join(", ")}`);
  const empty = python.filter((n) => !compiles(n.nb)).map((n) => n.f);
  if (empty.length) e.na.push(`not checked: no code cell holds Python to compile: ${empty.join(", ")}`);
  const py = python.map((n) => n.f).filter((f) => !empty.includes(f));
  if (!py.length) return;
  await run(e, "lint:notebook", "python3", ["-I", "-c", NOTEBOOK_PY, ...py.map(arg)], { own: true, notStarted: notStartedCheck(e.ctx, e.changed, e.signal, e.opts)("python3", "python3", [], e.ctx.repoDir) });
  e.na.push("cells were not run");
}

/** The files the migration rules really read as a migration. When that cannot be told from here, the file is not counted. */
function judged(e: Env, found: { files: string[]; notChecked: string[] }): string[] {
  return found.files.filter((f) => {
    const b = basename(f);
    if (!present(e, f) || neverJudged(f)) return false;
    if (found.notChecked.some((l) => l.startsWith(`${f}: `) && l.endsWith("so it was not checked"))) return false;
    return MIGRATION_FILE.test(f) || f.endsWith(".sql") || /^[VvU]?\d+[._-]/.test(b) || /^[VvU]?\d+[._-]/.test(basename(dirname(f)))
      || (f.endsWith(".py") && /^(?:down_revision\b|class Migration\b)/m.test(read(join(e.ctx.repoDir, f))));
  });
}

function migrations(e: Env): void {
  const found = migrationFindings(e.ctx.repoDir, e.ctx.baseSha, e.all);
  const why = found.problems.join("; ");
  if (why || judged(e, found).length) {
    const check: VerifyCheck = { name: "lint:migrations", cmd: "migration rules (static, no database)", duration_s: 0, ...(why ? { result: "fail", reason: why, first_error: found.problems[0]! } : { result: "pass" }) };
    e.checks.push(check);
    e.ctx.emit("test.result", "verify", { ...check });
  } else if (found.files.length) e.na.push(`not checked: the migration rules judged no file: ${found.files.join(", ")}`);
  e.na.push(...found.notChecked);
}

const DBT = "a dbt SQL model", DBT_MARKER = "dbt_project.yml";
function uncheckedKind(f: string, dbt: () => boolean): string | null {
  const b = basename(f);
  if (/^Dockerfile(?:\..+)?$|\.dockerfile$/i.test(b)) return "a Dockerfile";
  if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)\.circleci\/config\.yml$|(?:^|\/)(?:\.gitlab-ci\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|Jenkinsfile)$/.test(f)) return "a CI workflow file";
  if (f.endsWith(".bicep")) return "a Bicep file";
  if (b === "CMakeLists.txt") return "CMakeLists.txt";
  if (b === "BUILD.bazel") return "BUILD.bazel";
  if (f.endsWith(".pbxproj")) return "an Xcode project file";
  if (f.endsWith(".storyboard")) return "a storyboard";
  if (b === "AndroidManifest.xml") return "AndroidManifest.xml";
  return f.endsWith(".sql") && dbt() ? DBT : null;
}
function unchecked(e: Env): void {
  const kinds = new Map<string, string[]>();
  for (const f of e.all) { const k = uncheckedKind(f, () => owner(e.ctx.repoDir, f, [DBT_MARKER]) !== null); if (k) kinds.set(k, [...(kinds.get(k) ?? []), f]); }
  for (const [kind, files] of kinds) e.na.push(`not checked: Loki runs no check for ${kind}: ${files.join(", ")}`);
}

const NOTEBOOK = /\.ipynb$/;
/** One row per kind of file: how a path shows it, the tools one of which runs its check (none: Loki's own rules), and the check.
 *  runs: false when the file's own content shows the check would not run, so nothing is promised for it. */
const KINDS: readonly { kind: string; has: (f: string) => boolean; runs?: (path: string, root: string) => boolean; tools: readonly string[]; run: (e: Env) => void | Promise<void> }[] = [
  { kind: "Terraform", has: (f) => TF.test(f) && !f.endsWith(".json"), tools: ["terraform", "tofu"], run: async (e) => { const f = e.changed.filter((p) => TF.test(p)); if (f.length) await terraform(e, f); } },
  { kind: "Helm charts", has: (f) => CHART.includes(basename(f)), runs: (p) => !schemaFetches(dirname(p)), tools: ["helm"], run: helm },
  { kind: "Kustomize", has: (f) => KUSTOMIZATION.includes(basename(f)), runs: (p, root) => !fetches(dirname(p), root), tools: ["kubectl"], run: kustomize },
  { kind: "notebooks", has: (f) => NOTEBOOK.test(f), runs: (p, root) => { if (inside(root, p) === null) return false; const nb = notebookOf(p); return nb !== null && isPython(nb) && compiles(nb); }, tools: ["python3"], run: async (e) => { const f = e.changed.filter((p) => NOTEBOOK.test(p)); if (f.length) await notebook(e, f); } },
  { kind: "database migrations", has: (f) => MIGRATION_FILE.test(f) && !neverJudged(f), tools: [], run: migrations },
  { kind: "", has: () => false, tools: [], run: unchecked }, // names the kinds with no check
];

/** Which kinds a list of repository files holds: those whose check can run here, those whose tool is not on PATH, and those with no check. Runs no tool. */
export function kindsIn(files: readonly string[], env: NodeJS.ProcessEnv = process.env, root?: string): { checked: string[]; tool_missing: { kind: string; tool: string }[]; no_check: string[] } {
  const PATH = env["PATH"] ?? "", checked: string[] = [], tool_missing: { kind: string; tool: string }[] = [];
  for (const k of KINDS) {
    const runs = (f: string): boolean => { try { return !k.runs || root === undefined || k.runs(join(root, f), root); } catch { return false; } };
    if (!files.some((f) => k.has(f) && runs(f))) continue;
    if (!k.tools.length || k.tools.some((t) => Bun.which(t, { PATH }))) checked.push(k.kind);
    else tool_missing.push({ kind: k.kind, tool: k.tools[0]! });
  }
  const projects = new Set(files.filter((f) => basename(f) === DBT_MARKER).map((f) => dirname(f)));
  const inDbt = (f: string): boolean => { for (let d = dirname(f); ; d = dirname(d)) { if (projects.has(d)) return true; if (d === "." || d === dirname(d)) return false; } };
  const no_check = new Set(files.map((f) => uncheckedKind(f, () => inDbt(f))).filter((k): k is string => k !== null));
  return { checked, tool_missing, no_check: [...no_check] };
}

/** Runs the checks that fit the changed files and returns what was not checked, for not_applicable. Takes runLintChecks' list and options.
 *  `all` is every changed file of the run: a new migration's order and reversal are read across all of them, also on a round that lints only what changed since. */
export async function runKindChecks(
  ctx: RunContext, changed: string[], signal: AbortSignal, checks: VerifyCheck[], opts: RunOpts & { api?: unknown; keep?: unknown; untouched?: unknown; base?: unknown; all?: readonly string[] } = {},
): Promise<{ na: string[] }> {
  const { api: _api, keep: _keep, untouched: _untouched, base: _base, all = changed, ...runOpts } = opts;
  const e: Env = { ctx, changed, all, signal, checks, opts: runOpts, na: [] };
  for (const k of KINDS) await k.run(e);
  return { na: e.na };
}
