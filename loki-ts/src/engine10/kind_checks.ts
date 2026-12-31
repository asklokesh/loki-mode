// Checks by kind of file, for changed files no test runner covers. runLintChecks (stages/verify.ts) owns Python, shell and TypeScript; this table owns the rest.
// New file: no existing module owns checks for infrastructure, notebook and migration files.
// Nothing here runs init, plan, apply or install, logs in, or is meant to reach a network or a cluster. A static pass is never executed proof (it has no test count).
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { migrationFindings } from "./migration_rules.ts";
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
const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

async function run(e: Env, name: string, cmd: string, args: string[], extra: RunOpts = {}): Promise<void> {
  await runCheck(e.ctx, name, cmd, args, e.signal, e.checks, { ...e.opts, ...extra, kind: "static" });
}
/** NOT-STARTED, plus the one failure that says a download is missing: Loki downloads nothing, so that check did not run. */
function hook(e: Env, tool: string, cwd: string, version: string[], needs?: { re: RegExp; why: string }): RunOpts["notStarted"] {
  const started = notStartedCheck(e.ctx, e.changed, e.signal, e.opts)(tool, tool, [], cwd, version);
  return async (out) => (needs?.re.test(out) ? needs.why : (await started?.(out)) ?? null);
}

const TF = /\.(?:tf|tf\.json|tfvars)$/;
const TF_NEEDS_INIT = /Module not installed|Missing required provider|Module source has changed|(?:terraform|tofu) init\b/;
async function terraform(e: Env, files: string[]): Promise<void> {
  const PATH = e.opts.path ?? process.env["PATH"] ?? "";
  const tool = !Bun.which("terraform", { PATH }) && Bun.which("tofu", { PATH }) ? "tofu" : "terraform";
  // `-help`, not `version`: the version command asks a release server whether a newer one exists.
  const fmt = files.filter((f) => !f.endsWith(".json") && present(e, f));
  if (fmt.length) await run(e, "lint:terraform-fmt", tool, ["fmt", "-check", "-diff", ...fmt.map(arg)], { notStarted: hook(e, tool, e.ctx.repoDir, ["-help"]) });
  const json = files.filter((f) => f.endsWith(".json") && present(e, f));
  if (json.length) e.na.push(`${tool} fmt does not read JSON files: ${json.join(", ")}`);
  for (const dir of [...new Set(files.map((f) => dirname(f)))].sort()) {
    const cwd = join(e.ctx.repoDir, dir);
    if (!existsSync(cwd)) continue;
    if (!existsSync(join(cwd, ".terraform"))) { e.na.push(`terraform validate not run in ${dir}: not initialised, and Loki downloads no providers`); continue; }
    await run(e, `lint:terraform-validate:${dir}`, tool, ["validate", "-no-color"], { cwd, notStarted: hook(e, tool, cwd, ["-help"], { re: TF_NEEDS_INIT, why: `${tool} validate needs init, which Loki does not run` }) });
  }
  e.na.push("no plan was run: the effect on real infrastructure is unknown");
}

async function helm(e: Env): Promise<void> {
  const dirs = owners(e, ["Chart.yaml"]);
  const PATH = e.opts.path ?? process.env["PATH"] ?? "";
  for (const dir of dirs) {
    const name = `lint:helm:${dir}`;
    if (!Bun.which("helm", { PATH })) { await run(e, name, "helm", ["lint", arg(dir)]); continue; }
    // A library chart cannot be rendered on its own.
    const library = /^type:\s*["']?library["']?\s*(?:#.*)?$/m.test(read(join(e.ctx.repoDir, dir, "Chart.yaml")));
    await run(e, name, "bash", ["-c", library ? 'helm lint "$1"' : 'helm lint "$1" && helm template "$1" >/dev/null', "bash", arg(dir)],
      { notStarted: hook(e, "helm", e.ctx.repoDir, ["version"], { re: /found in Chart\.yaml, but missing in charts\/ directory/, why: "chart dependencies are not downloaded, and Loki downloads none" }) });
  }
  if (dirs.length) e.na.push("not installed to a cluster");
}

const KUSTOMIZATION = ["kustomization.yaml", "kustomization.yml", "Kustomization"];
const REMOTE = /^[a-z][\w+.-]*:|:\/\/|^[\w.-]+@[\w.-]+:|^[\w-]+(?:\.[\w-]+)+[/:]|\?ref=|\/\//i;
/** True when building `dir` would fetch something: kubectl kustomize downloads a URL or a git repository it is pointed at. Local bases are followed. */
function fetches(dir: string, seen = new Set<string>()): boolean {
  if (seen.has(dir)) return false;
  seen.add(dir);
  const raw = read(KUSTOMIZATION.map((n) => join(dir, n)).find((p) => existsSync(p)) ?? "");
  let doc: Record<string, unknown>;
  try { doc = (Bun.YAML.parse(raw) ?? {}) as Record<string, unknown>; } catch { return /:\/\/|git@|github\.com|\?ref=/.test(raw); }
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
  const field = (v: unknown, k: string): unknown => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined);
  const refs: { ref: unknown; plugin?: boolean }[] = [];
  for (const k of ["resources", "bases", "components", "crds", "configurations", "patchesStrategicMerge"]) refs.push(...list(doc[k]).map((ref) => ({ ref })));
  for (const k of ["generators", "transformers", "validators"]) refs.push(...list(doc[k]).map((ref) => ({ ref, plugin: true })));
  for (const k of ["patches", "patchesJson6902", "replacements", "openapi"]) refs.push(...list(doc[k]).map((v) => ({ ref: field(v, "path") })));
  for (const k of ["configMapGenerator", "secretGenerator"]) for (const g of list(doc[k])) refs.push(...["files", "envs", "env"].flatMap((f) => list(field(g, f))).map((ref) => ({ ref })));
  return refs.some(({ ref, plugin }) => {
    if (typeof ref !== "string") return false;
    if (ref.includes("\n")) return ref.includes("://"); // inline configuration
    const v = ref.replace(/^[\w.-]+=/, ""), local = join(dir, v);
    if (!existsSync(local)) return REMOTE.test(v);
    if (statSync(local).isDirectory()) return fetches(local, seen);
    return plugin === true && read(local).includes("://");
  });
}
async function kustomize(e: Env): Promise<void> {
  for (const dir of owners(e, KUSTOMIZATION)) {
    if (fetches(join(e.ctx.repoDir, dir))) { e.na.push(`kustomize not run in ${dir}: it names a remote resource, and Loki reaches no network`); continue; }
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
/** The language a notebook declares; "" when it declares none or cannot be read (python3 then reports that). */
function language(path: string): string {
  try {
    const m = (JSON.parse(read(path)) as { metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } } }).metadata;
    return String(m?.language_info?.name ?? m?.kernelspec?.language ?? "").toLowerCase();
  } catch { return ""; }
}
/** A readable notebook with no cell NOTEBOOK_PY would compile. False when it cannot be read: python3 then reports that. */
function nothingToCompile(path: string): boolean {
  type Cell = { cell_type?: unknown; source?: unknown; input?: unknown };
  try {
    const nb = JSON.parse(read(path)) as { cells?: Cell[]; worksheets?: { cells: Cell[] }[] };
    return !(nb.cells ?? nb.worksheets!.flatMap((w) => w.cells)).some((c) => {
      const raw = c.source ?? c.input ?? "", src = (Array.isArray(raw) ? raw.join("") : String(raw)).trimStart();
      return c.cell_type === "code" && src !== "" && (!src.startsWith("%%") || /^%%(?:time|timeit|capture|prun)(?:\s|$)/.test(src));
    });
  } catch { return false; }
}
async function notebook(e: Env, files: string[]): Promise<void> {
  const all = files.filter((f) => present(e, f));
  const other = all.filter((f) => !/^(?:|i?python[\d.]*)$/.test(language(join(e.ctx.repoDir, f))));
  if (other.length) e.na.push(`not checked: Loki runs no check for a notebook that is not Python: ${other.join(", ")}`);
  const empty = all.filter((f) => !other.includes(f) && nothingToCompile(join(e.ctx.repoDir, f)));
  if (empty.length) e.na.push(`not checked: no Python code cell to compile in: ${empty.join(", ")}`); // a pass would say something was compiled
  const py = all.filter((f) => !other.includes(f) && !empty.includes(f));
  if (!py.length) return;
  await run(e, "lint:notebook", "python3", ["-I", "-c", NOTEBOOK_PY, ...py.map(arg)], { notStarted: notStartedCheck(e.ctx, e.changed, e.signal, e.opts)("python3", "python3", [], e.ctx.repoDir) });
  e.na.push("cells were not run");
}

function migrations(e: Env): void {
  const found = migrationFindings(e.ctx.repoDir, e.ctx.baseSha, e.all);
  if (found.files.length) {
    const why = found.problems.join("; ");
    const check: VerifyCheck = { name: "lint:migrations", cmd: "migration rules (static, no database)", duration_s: 0, ...(why ? { result: "fail", reason: why, first_error: found.problems[0]! } : { result: "pass" }) };
    e.checks.push(check);
    e.ctx.emit("test.result", "verify", { ...check });
  }
  e.na.push(...found.notChecked);
}

const DBT = "a dbt SQL model";
function uncheckedKind(e: Env, f: string): string | null {
  const b = basename(f);
  if (/^Dockerfile(?:\..+)?$|\.dockerfile$/i.test(b)) return "a Dockerfile";
  if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)\.circleci\/config\.yml$|(?:^|\/)(?:\.gitlab-ci\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|Jenkinsfile)$/.test(f)) return "a CI workflow file";
  if (f.endsWith(".bicep")) return "a Bicep file";
  if (b === "CMakeLists.txt") return "CMakeLists.txt";
  if (b === "BUILD.bazel") return "BUILD.bazel";
  if (f.endsWith(".pbxproj")) return "an Xcode project file";
  if (f.endsWith(".storyboard")) return "a storyboard";
  if (b === "AndroidManifest.xml") return "AndroidManifest.xml";
  return f.endsWith(".sql") && owner(e.ctx.repoDir, f, ["dbt_project.yml"]) !== null ? DBT : null;
}
function unchecked(e: Env): void {
  const kinds = new Map<string, string[]>();
  for (const f of e.all) { const k = uncheckedKind(e, f); if (k) kinds.set(k, [...(kinds.get(k) ?? []), f]); }
  for (const [kind, files] of kinds) e.na.push(`not checked: Loki runs no check for ${kind}: ${files.join(", ")}`);
}

/** One row per kind of file. */
const KINDS: readonly ((e: Env) => void | Promise<void>)[] = [
  async (e) => { const f = e.changed.filter((p) => TF.test(p)); if (f.length) await terraform(e, f); },
  helm,
  kustomize,
  async (e) => { const f = e.changed.filter((p) => p.endsWith(".ipynb")); if (f.length) await notebook(e, f); },
  migrations,
  unchecked,
];

/** Runs the checks that fit the changed files and returns what was not checked, for not_applicable. Takes runLintChecks' list and options.
 *  `all` is every changed file of the run: a new migration's order and reversal are read across all of them, also on a round that lints only what changed since. */
export async function runKindChecks(
  ctx: RunContext, changed: string[], signal: AbortSignal, checks: VerifyCheck[], opts: RunOpts & { api?: unknown; keep?: unknown; untouched?: unknown; base?: unknown; all?: readonly string[] } = {},
): Promise<{ na: string[] }> {
  const { api: _api, keep: _keep, untouched: _untouched, base: _base, all = changed, ...runOpts } = opts;
  const e: Env = { ctx, changed, all, signal, checks, opts: runOpts, na: [] };
  for (const kind of KINDS) await kind(e);
  return { na: e.na };
}
