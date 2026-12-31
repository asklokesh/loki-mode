// Python subprocess wrapper.
// Loki's memory/, mcp/, and dashboard/ packages stay in Python; the Bun
// runner shells out exactly the way bash does today.
//
// Detection priority:
//   1. /opt/homebrew/bin/python3.12  (macOS, required by chromadb / sentence-transformers)
//   2. python3.12 on PATH
//   3. python3 on PATH (fallback for distros where 3.12 is the system default)
import { commandExists, run } from "./shell.ts";
import type { ShellResult } from "./shell.ts";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { safeGit, tokenFreeEnv } from "./safe_git.ts";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

let _pythonCache: string | null | undefined;

export async function findPython3(): Promise<string | null> {
  if (_pythonCache !== undefined) return _pythonCache;

  const homebrew = "/opt/homebrew/bin/python3.12";
  if (existsSync(homebrew)) {
    _pythonCache = homebrew;
    return homebrew;
  }

  const py312 = await commandExists("python3.12");
  if (py312) {
    _pythonCache = py312;
    return py312;
  }

  const py3 = await commandExists("python3");
  _pythonCache = py3;
  return py3;
}

// Run an inline Python script: equivalent to `python3 -c '<source>'`.
// Use this for the small inline blocks that bash uses today (e.g., budget gauge,
// JSON aggregation in cmd_status_json, cmd_stats, cmd_doctor_json).
export async function runInline(
  source: string,
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<ShellResult> {
  const py = await findPython3();
  if (!py) {
    return {
      stdout: "",
      stderr: "python3 not found",
      exitCode: 127,
    };
  }
  return run([py, "-c", source], opts);
}

// Resolve an interpreter the way the former run.sh _loki_snapshot_py_tool did:
// /usr/bin/python3 and /bin/python3 first, then python3 in each ABSOLUTE PATH
// dir, each probed with `-I -S -c ''`. Callers run it with -I -S so neither
// PYTHON* env, the cwd, nor a user-site .pth can load code. Not cached: the
// answer depends on PATH at call time.
const ISOLATED_FIXED = ["/usr/bin/python3", "/bin/python3"];
let _isolatedFixed: readonly string[] = ISOLATED_FIXED;

export async function findIsolatedPython3(): Promise<string | null> {
  const dirs = (process.env["PATH"] ?? "").split(":").filter((d) => d.startsWith("/"));
  for (const c of [..._isolatedFixed, ...dirs.map((d) => `${d}/python3`)]) {
    try {
      if (!statSync(c).isFile()) continue;
      accessSync(c, constants.X_OK);
      const r = await run([c, "-I", "-S", "-c", ""], { timeoutMs: 10000 });
      if (r.exitCode === 0) return c;
    } catch {
      /* missing, not executable, or unspawnable: try the next one */
    }
  }
  return null;
}

// Signature-only python heads for the Wall manifest (moved from features/wall_manifest.ts to keep features under its D66 cap).
const PY_TIMEOUT_MS = 5000;
const PY_SCRIPT = `
import ast, sys, json, re
def u(n): return ast.unparse(n)
def chain(n):
    if isinstance(n, ast.Name): return n.id
    if isinstance(n, ast.Attribute):
        c = chain(n.value)
        return None if c is None else c + "." + n.attr
    return None
def deco(d):
    if isinstance(d, ast.Call):
        c = chain(d.func)
        return "@" + c + "(...)" if c else "@..."
    c = chain(d)
    return "@" + c if c else "@..."
def lit(n):
    if isinstance(n, ast.Constant): return u(n)
    if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub) and isinstance(n.operand, ast.Constant): return u(n)
    if isinstance(n, ast.Tuple):
        p = [lit(e) for e in n.elts]
        return None if None in p else ", ".join(p)
    return chain(n)
def ann(n):
    if isinstance(n, (ast.Name, ast.Attribute)): return chain(n)
    if isinstance(n, ast.Constant): return u(n) if (n.value is None or n.value is Ellipsis) else None
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr):
        l, r = ann(n.left), ann(n.right)
        return None if l is None or r is None else l + " | " + r
    if isinstance(n, ast.List):
        p = [ann(e) for e in n.elts]
        return None if None in p else "[" + ", ".join(p) + "]"
    if isinstance(n, ast.Tuple):
        p = [ann(e) for e in n.elts]
        return None if None in p else ", ".join(p)
    if isinstance(n, ast.Subscript):
        v = chain(n.value)
        if v is None: return None
        last = v.split(".")[-1]
        if last == "Literal":
            s = lit(n.slice)
            return None if s is None else v + "[" + s + "]"
        if last == "Annotated" and isinstance(n.slice, ast.Tuple) and n.slice.elts:
            first = ann(n.slice.elts[0])
            return None if first is None else v + "[" + first + ", ...]"
        s = ann(n.slice)
        return None if s is None else v + "[" + s + "]"
    return None
def a_or_dots(n):
    r = ann(n)
    return "..." if r is None else r
def clean(n):
    r = ann(n)
    return "..." if r is None else r
def arg(a, has_default):
    t = a.arg
    if a.annotation is not None: t += ": " + a_or_dots(a.annotation)
    if has_default: t += " = ..." if a.annotation is not None else "=..."
    return t
def args(a):
    pos = list(a.posonlyargs) + list(a.args)
    first_default = len(pos) - len(a.defaults)
    out = []
    for i, x in enumerate(pos):
        out.append(arg(x, i >= first_default))
        if a.posonlyargs and i == len(a.posonlyargs) - 1: out.append("/")
    if a.vararg is not None: out.append("*" + arg(a.vararg, False))
    elif a.kwonlyargs: out.append("*")
    for x, d in zip(a.kwonlyargs, a.kw_defaults): out.append(arg(x, d is not None))
    if a.kwarg is not None: out.append("**" + arg(a.kwarg, False))
    return ", ".join(out)
def fn(n, ind):
    r = [ind + deco(d) for d in n.decorator_list]
    h = ind + ("async def " if isinstance(n, ast.AsyncFunctionDef) else "def ") + n.name + "(" + args(n.args) + ")"
    if n.returns is not None: h += " -> " + a_or_dots(n.returns)
    return r + [h + ":"]
def cls(n):
    r = [deco(d) for d in n.decorator_list]
    parts = [clean(b) for b in n.bases] + [(k.arg + "=" + clean(k.value)) if k.arg else "**..." for k in n.keywords]
    return r + ["class " + n.name + ("(" + ", ".join(parts) + ")" if parts else "") + ":"]
tree = ast.parse(sys.stdin.read())
out = []
for n in tree.body:
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and not n.name.startswith("_"):
        out += fn(n, "")
    elif isinstance(n, ast.ClassDef) and not n.name.startswith("_"):
        out += cls(n)
        for m in n.body:
            if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)) and (not m.name.startswith("_") or re.fullmatch(r"__\\w+__", m.name)):
                out += fn(m, "    ")
    else:
        t = n.targets[0] if isinstance(n, ast.Assign) and len(n.targets) == 1 else (n.target if isinstance(n, ast.AnnAssign) else None)
        if isinstance(t, ast.Name) and re.fullmatch(r"[A-Z][A-Z0-9_]*", t.id): out.append(t.id + " = ...")
print(json.dumps(out))
`;

// Python source checks with the stdlib ast, run in an isolated interpreter (-I -S) from a neutral cwd with the
// source on stdin. Any parse error, missing python3, or timeout leaves the check unconfirmed.
// Trusted interpreter boundary: an absolute PATH entry (for example a venv) is trusted; relative entries are not.
function resolvePython3(): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir || !dir.startsWith("/")) continue;
    const cand = `${dir}/python3`;
    try { accessSync(cand, constants.X_OK); if (statSync(cand).isFile()) return cand; } catch { /* next */ }
  }
  return null;
}

function pythonAst(src: string, program: string): string[] {
  try {
    const py = resolvePython3();
    if (!py) return [];
    const r = spawnSync(py, ["-I", "-S", "-c", program], {
      input: src.replace(/\r\n?/g, "\n"), cwd: tmpdir(), timeout: PY_TIMEOUT_MS, encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, maxBuffer: 8 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
    });
    if (r.error || r.status !== 0) return [];
    const parsed: unknown = JSON.parse(r.stdout);
    return Array.isArray(parsed) && parsed.every((l) => typeof l === "string") ? (parsed as string[]) : [];
  } catch { return []; }
}

export function pySignatures(src: string): string[] { return pythonAst(src, PY_SCRIPT); }

// For an expected value written first, confirm a plain unittest file on both
// revisions. No custom comparison, runner hook, helper or dynamic fixture.
// The isolated reader parses source only. Unknown syntax gives no credit.
const EQUAL_CALLS = `
import ast, json, sys
src, path, before, after = json.load(sys.stdin)
def body(n):
    return [s for s in n.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str))]
def literal(n):
    return isinstance(n, ast.Constant) or (isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub) and isinstance(n.operand, ast.Constant))
def read():
    items = body(ast.parse(src))
    imports = [n for n in items if isinstance(n, ast.ImportFrom)]
    if len(imports) != 1: return []
    imp = imports[0]
    if imp.level or not imp.module or imp.module.replace(".", "/") + ".py" != path or len(imp.names) != 1 or imp.names[0].asname: return []
    name = imp.names[0].name
    classes = [n for n in items if isinstance(n, ast.ClassDef)]
    if len(items) != len(classes) + 2 or not any(isinstance(n, ast.Import) and ast.unparse(n) == "import unittest" for n in items): return []
    calls = 0
    for cls in classes:
        if cls.decorator_list or cls.keywords or [ast.unparse(b) for b in cls.bases] != ["unittest.TestCase"] or cls.name in (name, "unittest"): return []
        for fn in body(cls):
            if not isinstance(fn, ast.FunctionDef) or fn.decorator_list or not fn.name.startswith("test") or ast.unparse(fn.args) != "self" or fn.returns: return []
            for line in body(fn):
                if not isinstance(line, ast.Expr) or not isinstance(line.value, ast.Call): return []
                eq = line.value
                if ast.unparse(eq.func) != "self.assertEqual" or eq.keywords or len(eq.args) != 2: return []
                x, y = eq.args if literal(eq.args[0]) else reversed(eq.args)
                if not literal(x) or not isinstance(y, ast.Call) or not isinstance(y.func, ast.Name) or y.func.id != name: return []
                if y.keywords or not y.args or not all(map(literal, y.args)): return []
                calls += 1
    def rest(text):
        module = ast.parse(text)
        f, = [n for n in module.body if isinstance(n, ast.FunctionDef) and n.name == name]
        if f.decorator_list: raise ValueError()
        f.body = []
        return ast.dump(module)
    return [name] if calls and rest(before) == rest(after) else []
print(json.dumps(read()))
`;
export const directEqualCalls = (src: string, path: string, before: string, after: string): string[] =>
  pythonAst(JSON.stringify([src, path, before, after]), EQUAL_CALLS);

type TestOutcome = "passed" | "failed" | "error" | "skipped" | "xfailed";
const unesc = (v: string): string => v.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-fA-F]+);/g, (_m, e: string) =>
  e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : e === "amp" ? "&"
    : String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
/** Read runner JUnit in document order. A proof requires a complete document and
 * consistent counters. Other callers only need the case rows, including fragments. */
export function scanJunitCases(xml: string, proof = false): { attrs: Record<string, string>; suite?: Record<string, string>; body: string; outcome: TestOutcome }[] {
  const cases: { attrs: Record<string, string>; suite?: Record<string, string>; body: string; outcome: TestOutcome }[] = [];
  // Take a snapshot at each suite opening. Subtracting it at the close counts nested cases exactly once.
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  const stack: { tag: string; attrs: Record<string, string>; before: typeof totals; start: number }[] = [];
  const suite = (tag?: string) => tag === "testsuite" || tag === "testsuites";
  const invalid = (): never => { throw new Error("Incomplete or inconsistent JUnit report"); };
  let root = false, end = 0, outcome: TestOutcome = "passed";
  // Keep log text out of the tag stream, including literal markup printed by a test.
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/g;
  for (const m of xml.matchAll(tags)) {
    const text = xml.slice(end, m.index);
    if (proof && (text.includes("<") || (!stack.length && text.trim()))) invalid();
    end = m.index + m[0].length;
    const tag = m[2];
    if (!tag) continue;
    if (!m[1]) {
      const parent = stack.at(-1)?.tag;
      if (proof && !parent && (root || !suite(tag))) invalid();
      if (proof && parent && (suite(tag) || tag === "testcase") && !suite(parent)) invalid();
      root = true;
      const attrs: Record<string, string> = Object.create(null);
      for (const [, k, d, s] of m[3]!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        if (proof && k! in attrs) invalid();
        attrs[k!] = unesc(d ?? s ?? "");
      }
      if (tag === "testcase") outcome = "passed";
      if (tag === "failure" || tag === "error" || tag === "skipped") {
        // Several soft assertion failures can belong to one failing testcase.
        const next = tag === "error" ? "error" : tag === "failure" ? "failed" : attrs.type === "pytest.xfail" ? "xfailed" : "skipped";
        if (proof && (parent !== "testcase" || (outcome !== "passed" && outcome !== next))) invalid();
        if (outcome === "passed" || next === "error" || (outcome !== "error" && next === "failed")) outcome = next;
      }
      stack.push({ tag, attrs, before: { ...totals }, start: end });
      if (!m[4]) continue;
    } else if (proof && (m[3] || m[4])) invalid();
    const node = stack.pop();
    if (!node || node.tag !== tag) return invalid();
    if (tag === "testcase") {
      const { attrs } = node;
      if (proof && !attrs.name && outcome === "passed") invalid();
      cases.push({ attrs, suite: stack.at(-1)?.attrs, body: xml.slice(node.start, m.index), outcome });
      totals.tests++;
      if (outcome === "error") totals.errors++;
      else if (outcome === "failed") totals.failures++;
      else if (outcome !== "passed") totals.skipped++;
    } else if (proof && suite(tag)) {
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
        const count = node.attrs[key];
        if (count !== undefined && (!/^\d+$/.test(count) || Number(count) !== totals[key] - node.before[key])) invalid();
      }
    }
  }
  if (proof && (!root || stack.length || xml.slice(end).trim())) invalid();
  return cases;
}

/** Repo's own interpreter first (E-53): `<root>/.venv/bin/python`, then  `<root>/venv/bin/python`, else bare `python` on PATH. */
export function pytestPython(root: string): string {
  for (const venv of [".venv", "venv"]) {
    const bin = join(root, venv, "bin", "python");
    if (existsSync(bin)) return bin;
  }
  return "python";
}
/** TEN-COST-09: "project" when a repo-local interpreter exists (.venv, venv, or an in-repo VIRTUAL_ENV), else "system". Mirrors verify.ts resolveTool, which marks a system pytest result not_run. */
export function projectInterpreter(root: string): "project" | "system" {
  const ve = process.env["VIRTUAL_ENV"], inRepo = (p: string): boolean => { try { const r = relative(realpathSync(root), realpathSync(p)); return r !== "" && !r.startsWith("..") && !isAbsolute(r); } catch { return false; } };
  return [join(root, ".venv", "bin", "python"), join(root, "venv", "bin", "python"), ...(ve && inRepo(ve) ? [join(ve, "bin", "python")] : [])].some(existsSync) ? "project" : "system";
}
/** The system-interpreter advisory (verify.ts) is a cap only when the repo declares a Python environment the system interpreter may not match.
 *  True when any file in the tree at `ref` is a dependency manifest or lock (requirements*.txt, Pipfile, poetry/uv/pdm lock, conda environment),
 *  a setup.py or setup.cfg with runtime requirements (SETUP-DEPS; knob off: any setup.py, and a setup.cfg with the install_requires key), or a
 *  pyproject.toml declaring dependencies. Fails closed: an unreadable tree is true. */
/** BUILD-REQUIRES: true when a pyproject.toml declares dependencies the code needs to run. `requires` under [build-system] lists what builds a wheel
 *  (setuptools, flit_core), not what the code imports, so it is not counted, and neither is an empty `dependencies = []`. A non-empty [project]
 *  `dependencies` list, any optional-dependencies, and a poetry, pdm, uv or dependency-groups table count. Measured on the V1 calibration seed: all six
 *  Python tasks declare only build-system requires, and the system-interpreter cap held 6 of 8 merged fixes below VERIFIED. */
export function pyprojectDeclaresDeps(text: string): boolean {
  if (/^\s*\[(?:tool\.poetry|tool\.pdm|tool\.uv|project\.optional-dependencies|dependency-groups)\b/m.test(text)) return true;
  let table = "";
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.replace(/#.*$/, ""), h = /^\s*\[([^\]]+)\]\s*$/.exec(l);
    if (h) { table = h[1]!.trim(); continue; }
    if (table !== "project") continue;
    if (/^\s*optional-dependencies\s*=/.test(l)) return true;
    const m = /^\s*dependencies\s*=\s*\[(.*)$/.exec(l);
    if (!m) continue;
    let body = m[1]!; for (let j = i + 1; !body.includes("]") && j < lines.length; j++) body += lines[j]!.replace(/#.*$/, "");
    if (/["']/.test(body.slice(0, body.indexOf("]") < 0 ? body.length : body.indexOf("]")))) return true;
  }
  return false;
}
/** SETUP-DEPS (LOKI_E10_SETUP_DEPS, default on; =0/off/false/no opts out). */
export const setupDepsOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SETUP_DEPS"] ?? "").trim());
/** Python source with every comment removed and every string kept: a `#` inside a quoted string (a URL fragment) is not a comment, so it can
 *  never hide an `install_requires` that follows it on the same line. */
function stripPyComments(text: string): string {
  let out = "", q = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === "\\") { out += ch + (text[i + 1] ?? ""); i++; continue; }
      if (text.startsWith(q, i)) { out += q; i += q.length - 1; q = ""; continue; }
      out += ch; continue;
    }
    if (ch === "#") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (ch === "'" || ch === '"') { q = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch; out += q; i += q.length - 1; continue; }
    out += ch;
  }
  return out;
}
/** SETUP-DEPS: true when a setup.py passes runtime requirements. An `install_requires` keyword argument (or a `"install_requires":` dict key) counts
 *  unless its whole value is an empty list or tuple literal (`[]`, `()`, `[ ]`, followed by `,`, `)`, `}` or the end); any other value (a non-empty literal, a name, a call, a comprehension)
 *  counts, because Loki cannot evaluate Python (fail closed). A `**` expansion (`**name`, `**{...}`, `**(...)`) also counts: it can carry install_requires out of sight.
 *  `setup_requires` and `tests_require` never count (build and test tooling, as [build-system] requires in pyprojectDeclaresDeps), and
 *  `extras_require` is not counted, matching setup.cfg. Comments are ignored. Measured on hc2 tenacity: its setup.py is
 *  `setuptools.setup(setup_requires=["setuptools_scm"], use_scm_version=True)`, which declares nothing the code imports. */
export function setupPyDeclaresDeps(text: string): boolean {
  const code = stripPyComments(text);
  if (/\*\*\s*[A-Za-z_({]/.test(code)) return true;
  const re = /(?:\binstall_requires\s*=(?!=)|["']install_requires["']\s*:)\s*/g;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    const v = code.slice(m.index + m[0].length);
    if (!/^(?:\[\s*\]|\(\s*\))\s*(?:[,)}]|$)/.test(v)) return true; // empty only when the literal is the whole value: `[] + reqs` and `[] if x else [...]` count
  }
  return false;
}
/** SETUP-DEPS: true when a setup.cfg's `[options]` section gives `install_requires` a value, read by setupCfgRuntimeRequirements so the two
 *  never disagree: at least one requirement read, or a value Loki cannot read (`file:`, `attr:`, `%(`), which counts (fail closed). A full-line
 *  comment, even at column 0, does not end the key, as configparser reads it. `[options.extras_require]` is not counted. hc2 tenacity's
 *  `install_requires =` followed by `python_requires = >=3.10` is false. */
export function setupCfgDeclaresDeps(text: string): boolean {
  const r = setupCfgRuntimeRequirements(text);
  return r === null || r.length > 0;
}
/** A Python dependency manifest or lock that is not setup.py, setup.cfg or pyproject.toml (those are read for content). One list for declaresPythonEnv
 *  and for declaredRuntimeRequirements (SYSTEM-PROVIDES-DEPS), so a file that marks a repo as declaring an environment always keeps the
 *  system-interpreter hold there too. */
const PY_MANIFEST = /^(?:[\w.-]*requirements[\w.-]*\.(?:txt|in)|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|pdm\.lock|environment\.ya?ml|conda\.ya?ml)$/i;
const PY_REQ_DIR = /(?:^|\/)requirements\/[^/]*\.(?:txt|in)$/i; // requirements/base.txt declares dependencies too
export function declaresPythonEnv(root: string, ref: string): boolean {
  const on = setupDepsOn();
  const MANIFEST = { test: (b: string): boolean => PY_MANIFEST.test(b) || (!on && /^setup\.py$/i.test(b)) }; // knob off: any setup.py, as before SETUP-DEPS
  const DEPS: Record<string, (text: string) => boolean> = on
    ? { "pyproject.toml": pyprojectDeclaresDeps, "setup.py": setupPyDeclaresDeps, "setup.cfg": setupCfgDeclaresDeps }
    : { "pyproject.toml": pyprojectDeclaresDeps, "setup.cfg": (t) => /^\s*install_requires\s*=/m.test(t) };
  try {
    for (const f of safeGit(root, ["ls-tree", "-r", "-z", "--name-only", ref]).split("\0").filter(Boolean)) {
      const b = f.slice(f.lastIndexOf("/") + 1);
      if (MANIFEST.test(b) || PY_REQ_DIR.test(f)) return true;
      if (DEPS[b] && DEPS[b]!(safeGit(root, ["show", `${ref}:${f}`]))) return true;
    }
    return false;
  } catch { return true; }
}
/** SYSTEM-PROVIDES-DEPS (LOKI_E10_SYSTEM_PROVIDES_DEPS; on by default, `0`/off/false/no opts out): see systemProvidesDeclared. */
export const systemProvidesOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SYSTEM_PROVIDES_DEPS"] ?? "").trim());
const DIST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** One poetry constraint as a PEP 440 specifier ("" for any version), or null when Loki cannot translate it (`||`, a pre-release in a caret or
 *  tilde bound, any unknown form). `^1.2.3` is `>=1.2.3,<2.0.0`, `^0.2.3` is `>=0.2.3,<0.3.0`, `^0.0.3` is `>=0.0.3,<0.0.4`, `^0` is `>=0,<1`;
 *  `~1.2.3` is `>=1.2.3,<1.3.0`, `~1` is `>=1,<2`; a bare version is `==`. */
export function poetryConstraintToPep440(c: string): string | null {
  if (c.includes("||") || c.includes("|")) return null;
  const out: string[] = [];
  for (const raw of c.split(",")) {
    const p = raw.trim();
    if (p === "") return null;
    if (p === "*") continue;
    const bound = /^([\^~])\s*(\d+(?:\.\d+){0,2})$/.exec(p);
    if (bound && !p.startsWith("~=")) {
      const v = bound[2]!.split(".").map(Number), up = [...v];
      if (bound[1] === "^") { let i = v.findIndex((x) => x !== 0); if (i < 0) i = v.length - 1; up[i] = up[i]! + 1; for (let j = i + 1; j < up.length; j++) up[j] = 0; }
      else { const i = v.length === 1 ? 0 : 1; up[i] = up[i]! + 1; up.length = i + 1; }
      out.push(`>=${v.join(".")}`, `<${up.join(".")}`);
      continue;
    }
    if (/^(?:~=|==|!=|>=|<=|>|<)\s*\d+(?:\.\d+)*(?:\.\*)?$/.test(p)) { out.push(p.replace(/\s+/g, "")); continue; }
    if (/^\d+(?:\.\d+)*(?:\.\*)?$/.test(p)) { out.push(`==${p}`); continue; }
    return null;
  }
  return out.join(",");
}
/** setup.py runtime requirements: every `install_requires` must be the keyword form with a literal list or tuple of plain string literals.
 *  null (cannot read) for any other use of the word (a name, a call, a comprehension, a dict key, implicit string concatenation, escapes, a literal
 *  followed by more code such as `+ extra` or a conditional),
 *  for any `**` expansion (`**name`, `**{...}`, `**(...)`, the same test as setupPyDeclaresDeps), and for distutils `requires=`. No install_requires at all is []. */
export function setupPyRuntimeRequirements(text: string): string[] | null {
  const t = stripPyComments(text);
  if (/\*\*\s*[A-Za-z_({]/.test(t) || /\brequires\s*=/.test(t.replace(/\b(?:install|setup|tests|python)_requires\b/g, ""))) return null;
  const uses = [...t.matchAll(/\binstall_requires\b/g)].length, out: string[] = [];
  const re = /\binstall_requires\s*=\s*([[(])((?:\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*,)*\s*(?:"[^"\\\n]*"|'[^'\\\n]*')?\s*)([\])])(?=\s*[,)])/g; // the literal must end the argument: `[...] + more` or `[...] if x else [...]` is computed
  let seen = 0;
  for (const m of t.matchAll(re)) {
    if ((m[1] === "[") !== (m[3] === "]")) return null;
    seen++;
    for (const s of m[2]!.matchAll(/"([^"]*)"|'([^']*)'/g)) out.push((s[1] ?? s[2]!).trim());
  }
  return seen === uses ? out : null;
}
/** setup.cfg `[options] install_requires` lines (setupCfgDeclaresDeps is derived from this reader; the key `install_requires` or `install-requires`, any case, as
 *  configparser lowercases it; the key at any indent, same line after `=` or `:`, then every line indented deeper than the key; a `[DEFAULT]` key counts; a section
 *  header may carry trailing text; full-line `#` or `;` comments, at any indent, skipped without ending the key, and inline ` #` comments cut).
 *  `;` stays (it starts a PEP 508 marker). null for a `file:` or `attr:` directive or `%(` interpolation, which Loki does not resolve. */
export function setupCfgRuntimeRequirements(text: string): string[] | null {
  const out: string[] = []; let sec = "", inKey = false, opt = false, level = Infinity;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(line) || line.trim() === "") continue;
    const indent = line.search(/\S/);
    if (opt && indent > level) { if (inKey) { const v = line.replace(/\s#.*$/, "").trim(); if (v) out.push(v); } continue; } // deeper than its key: a continuation line of that key's value
    level = indent;
    const h = /^\s*\[(.+)\]/.exec(line); if (h) { sec = h[1]!.trim(); opt = false; inKey = false; continue; }
    const kv = /^\s*(.*?)\s*(?:[=:]\s*(.*))?$/.exec(line)!; opt = true;
    inKey = (sec === "options" || sec === "DEFAULT") && /^install[_-]requires$/i.test(kv[1]!);
    if (inKey) { const v = (kv[2] ?? "").replace(/\s#.*$/, "").trim(); if (/^(?:file|attr)\s*:/.test(v)) return null; if (v) out.push(v); }
  }
  return out.some((r) => r.includes("%(")) ? null : out; // configparser interpolation: Loki does not expand it
}
/** pyproject.toml runtime requirements: [project] dependencies (PEP 508 strings) and [tool.poetry.dependencies] (`python` skipped; a constraint
 *  string or a table with only `version` and `optional`; `optional = true` is an extra, not read). Optional dependencies, dependency groups and
 *  poetry dev or group tables are tooling and are not read. null when the file does not parse, `dependencies` is listed in [project] dynamic,
 *  a legacy [tool.flit.metadata] requires or [tool.pdm] dependencies list exists, or any entry is not that shape (git, path, url, source,
 *  extras, markers, a list of constraints, an untranslatable constraint). */
export function pyprojectRuntimeRequirements(text: string): string[] | null {
  let doc: Record<string, unknown>;
  try { doc = Bun.TOML.parse(text) as Record<string, unknown>; } catch { return null; }
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const out: string[] = [], project = obj(doc["project"]), tool = obj(doc["tool"]);
  if (doc["project"] !== undefined && !project) return null;
  if (obj(obj(tool?.["flit"])?.["metadata"])?.["requires"] !== undefined || obj(tool?.["pdm"])?.["dependencies"] !== undefined) return null; // legacy flit and pdm runtime lists live outside [project]
  if (project) {
    const dyn = project["dynamic"];
    if (dyn !== undefined && (!Array.isArray(dyn) || dyn.some((d) => d === "dependencies"))) return null;
    const deps = project["dependencies"];
    if (deps !== undefined) { if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string")) return null; out.push(...(deps as string[]).map((d) => d.trim())); }
  }
  const poetry = obj(obj(obj(doc["tool"])?.["poetry"])?.["dependencies"]);
  if (obj(obj(doc["tool"])?.["poetry"])?.["dependencies"] !== undefined && !poetry) return null;
  for (const [name, v] of Object.entries(poetry ?? {})) {
    if (name.toLowerCase() === "python") continue;
    if (!DIST_NAME.test(name)) return null;
    let c: unknown = v;
    const t = obj(v);
    if (t) { if (Object.keys(t).some((k) => k !== "version" && k !== "optional")) return null; if (t["optional"] === true) continue; if (t["optional"] !== undefined && t["optional"] !== false) return null; c = t["version"] ?? "*"; }
    if (typeof c !== "string") return null;
    const spec = poetryConstraintToPep440(c);
    if (spec === null) return null;
    out.push(`${name}${spec}`);
  }
  return out;
}
/** Every runtime requirement the tree at `ref` declares, read from each pyproject.toml, setup.cfg and setup.py; null when any of them
 *  cannot be read or split (see the three readers), or when a manifest Loki cannot split into runtime requirements and tooling (PY_MANIFEST, or any file under a requirements/ directory) exists anywhere in the tree. */
export function declaredRuntimeRequirements(paths: string[], read: (path: string) => string): string[] | null {
  const readers: Record<string, (t: string) => string[] | null> = { "pyproject.toml": pyprojectRuntimeRequirements, "setup.cfg": setupCfgRuntimeRequirements, "setup.py": setupPyRuntimeRequirements };
  const out: string[] = [];
  for (const f of paths) {
    const b = f.slice(f.lastIndexOf("/") + 1);
    if (PY_MANIFEST.test(b) || /(?:^|\/)requirements\//i.test(f)) return null;
    const r = readers[b];
    if (!r) continue;
    let got: string[] | null;
    try { got = r(read(f)); } catch { return null; }
    if (got === null) return null;
    out.push(...got);
  }
  return out;
}
const PY_SATISFIES = `
import json, os, site, sys
try:
    from packaging.requirements import Requirement
except Exception:
    try:
        from pip._vendor.packaging.requirements import Requirement
    except Exception:
        print(json.dumps({"ok": False, "why": "packaging missing"})); sys.exit(3)
import importlib.metadata as md
reqs = json.load(sys.stdin)
if not isinstance(reqs, list) or not reqs:
    print(json.dumps({"ok": False, "why": "no requirements"})); sys.exit(4)
path = [os.getcwd()] + [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p] + ([] if os.environ.get("PYTHONNOUSERSITE") else [site.getusersitepackages()]) + sys.path
root = os.path.realpath(os.getcwd())
outside = [p for p in path if os.path.realpath(p or ".") != root and not os.path.realpath(p or ".").startswith(root + os.sep)]
unmet = []
for s in reqs:
    try:
        r = Requirement(s)
    except Exception:
        print(json.dumps({"ok": False, "why": "unparsed"})); sys.exit(4)
    if r.url or r.extras:
        unmet.append(s); continue
    if r.marker is not None and not r.marker.evaluate({"extra": ""}):
        continue
    try:
        vs = [d.version for d in md.distributions(name=r.name, path=path)]
        found = [d for d in md.distributions(name=r.name, path=outside)]
    except Exception:
        unmet.append(s); continue
    if not found or not all(r.specifier.contains(v) for v in vs):
        unmet.append(s)
print(json.dumps({"ok": not unmet, "n": len(reqs), "unmet": unmet}))
`;
/** True only when `python` (the interpreter that ran the tests), run once with -I, shows every requirement met: a marker false on this
 *  interpreter, or the distribution installed at a version the specifier contains (packaging, else pip's vendored copy, and importlib.metadata;
 *  an installed pre-release counts only when the specifier itself allows one). A bare name is resolved on `env`'s PATH, the PATH the checks ran with.
 *  Any parse error, missing packaging, an extra or URL requirement, a non-zero exit, a timeout (10 s), unreadable output or an unmet entry is
 *  false. An empty list is false: nothing read is not evidence.
 *  The probe runs in `cwd`, the directory the checks ran in (the repo root), so a pyenv, asdf or mise shim that picks an interpreter by
 *  `.python-version` or `.tool-versions` picks the same one; -I keeps that directory off the probe's own import path. Tests run without -I, so
 *  the working directory, PYTHONPATH and the user site come before site-packages: every copy of a distribution on that search path must
 *  satisfy the specifier, and at least one must exist outside the repository root, by real path: a copy in the root or under it may refute and never satisfies,
 *  whether it is reached through the working directory, PYTHONPATH or a .pth line (a vendored copy or a stray dist-info is not an installed distribution). Not covered:
 *  a `.python-version` inside a package directory whose checks run there. */
export function interpreterSatisfies(python: string, reqs: string[], cwd: string, env: NodeJS.ProcessEnv = tokenFreeEnv(process.env)): boolean {
  if (!python || reqs.length === 0) return false;
  const bin = isAbsolute(python) ? python : Bun.which(python, { PATH: env["PATH"] ?? "" });
  if (!bin) return false;
  try {
    const r = spawnSync(bin, ["-I", "-c", PY_SATISFIES], { input: JSON.stringify(reqs), encoding: "utf8", env, cwd, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1 << 20, stdio: ["pipe", "pipe", "ignore"] });
    if (r.status !== 0 || r.error) return false;
    const v = JSON.parse((r.stdout ?? "").trim().split("\n").pop() ?? "") as { ok?: unknown; n?: unknown };
    return v.ok === true && v.n === reqs.length;
  } catch { return false; }
}
/** SYSTEM-PROVIDES-DEPS: the system-interpreter note is informational when the repo declares runtime requirements and the interpreter that ran
 *  its tests meets every one of them. Positive evidence only: true when no unsplittable manifest exists at `ref`, at least one runtime requirement
 *  is read, and interpreterSatisfies holds. Fails closed: an unreadable tree, any unreadable manifest or any failed check is false. */
export function systemProvidesDeclared(root: string, ref: string, python: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    const paths = safeGit(root, ["ls-tree", "-r", "-z", "--name-only", ref]).split("\0").filter(Boolean);
    const reqs = declaredRuntimeRequirements(paths, (f) => safeGit(root, ["show", `${ref}:${f}`]));
    return reqs !== null && interpreterSatisfies(python, reqs, root, env); // the repo root: the cwd verify's checks ran in
  } catch { return false; }
}
