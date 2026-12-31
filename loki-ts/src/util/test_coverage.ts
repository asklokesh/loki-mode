// THE LINES ONE TEST RAN (#873). A test that reaches the changed code only through a route or a command names nothing of it, so its text cannot show that it is
// about the change. This module runs the failing cases of one test file once more on the change and says which changed lines they ran. Only lines inside a
// function count: a file that is only imported runs its top level whatever the test asks. Everything it cannot read counts for nothing. New file: no other
// module measures what a test runs (util/check_result.ts reads what a runner prints).
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { classifyCheck, goRunner } from "./check_result.ts";
import { escapeRegex } from "./regex_escape.ts";

/** Runs one command with the given variables added to a test's own environment. */
export type CoverageRun = (c: Command) => Promise<{ status: number | null; output: string }>;
/** Changed lines by file: the numbers of the lines the change adds or rewrites, on the change. */
export type LineSets = ReadonlyMap<string, ReadonlySet<number>>;
export interface LinesRan { lines: string[]; why: string }
interface Command { cmd: string; args: string[]; cwd: string; env: Record<string, string>; ms: number }

const COMMENT_OR_BLANK = /^\s*(?:$|\/\/|\/?\*|#(?!!))/;
/** The lines a `git diff -U0` adds, by file, without blank and comment lines. */
export function addedLinesOf(diffU0: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file = "";
  let at = 0;
  for (const l of diffU0.split("\n")) {
    if (l.startsWith("+++ ")) file = l.startsWith("+++ b/") ? l.slice(6).replace(/\t$/, "") : ""; // git ends a path holding a space with a TAB
    else if (l.startsWith("@@")) at = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    else if (l.startsWith("+") && file) {
      if (!COMMENT_OR_BLANK.test(l.slice(1))) out.set(file, (out.get(file) ?? new Set()).add(at));
      at++;
    }
  }
  return out;
}
/** Python: a startup module that writes every line of the given files that a function runs, in this process, its threads and the programs it starts. It then
 *  runs the environment's own startup module, which it stands in front of. */
const PY_TRACER = `import importlib.util, os, sys, threading
_here = os.path.dirname(os.path.realpath(__file__))
_out = os.environ.get("LOKI_LINES_OUT", "")
_files = {f: f for f in os.environ.get("LOKI_LINES_FILES", "").split("\\n") if f}
_known = {}
_seen = set()
def _name(path):
    if path not in _known:
        _known[path] = _files.get(os.path.realpath(path))
    return _known[path]
def _line(frame, event, arg):
    if event == "line":
        key = (frame.f_code.co_filename, frame.f_lineno)
        if key not in _seen:
            _seen.add(key)
            fd = os.open(_out, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            os.write(fd, ("%s\\t%d\\n" % (_name(key[0]), key[1])).encode())
            os.close(fd)
    return _line
def _call(frame, event, arg):
    code = frame.f_code
    return _line if code.co_flags & 1 and _name(code.co_filename) else None
if _out:
    sys.settrace(_call)
    threading.settrace(_call)
for _p in sys.path:
    _f = os.path.join(_p, "sitecustomize.py")
    if _p and os.path.realpath(_p) != _here and os.path.isfile(_f):
        _spec = importlib.util.spec_from_file_location("sitecustomize", _f)
        _spec.loader.exec_module(importlib.util.module_from_spec(_spec))
        break
`;
interface Prepared { args: string[]; env: Record<string, string>; read: () => Map<string, Set<number>> }
type Prepare = (o: { args: string[]; cwd: string; repoDir: string; test: string; cases: readonly string[]; files: readonly string[]; dir: string }) => Prepared | null;
const add = (m: Map<string, Set<number>>, f: string, n: number): void => { m.set(f, (m.get(f) ?? new Set<number>()).add(n)); };
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
/** The case's own title in a runner's failure id: "file > suite > title", "Suite › title" or a plain name. */
const titleOf = (id: string, sep: RegExp): string => id.split(sep).map((x) => x.trim()).filter((x) => x !== "" && !/\.[cm]?[jt]sx?$/.test(x)).join(" ");
const anyOf = (names: readonly string[]): string => `(?:${names.map((n) => escapeRegex(n)).join("|")})$`;

/** The function-body lines an Istanbul report (jest, vitest) says ran. */
function istanbulLines(file: string, repoDir: string): Map<string, Set<number>> {
  type Loc = { start: { line: number }; end: { line: number } };
  type FileCov = { statementMap?: Record<string, Loc>; s?: Record<string, number>; fnMap?: Record<string, { loc: Loc }> };
  const out = new Map<string, Set<number>>();
  if (!existsSync(file)) return out;
  const root = real(repoDir);
  for (const [path, c] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, FileCov>)) {
    const bodies = Object.values(c.fnMap ?? {}).map((f) => f.loc);
    for (const [id, at] of Object.entries(c.statementMap ?? {})) {
      if (!(c.s?.[id] ?? 0)) continue;
      if (!bodies.some((b) => b.start.line <= at.start.line && at.end.line <= b.end.line)) continue;
      for (let n = at.start.line; n <= at.end.line; n++) add(out, relative(root, real(path)), n);
    }
  }
  return out;
}
/** The function-body lines V8's own coverage files say ran, and the other lines of a program: a changed file that its process was started with runs them for the test, where an import runs them for every test. A script that was compiled from another text is left out: its offsets are not the source's. */
function v8Lines(dir: string, repoDir: string, files: readonly string[]): Map<string, Set<number>> {
  type Range = { startOffset: number; endOffset: number; count: number };
  type Doc = { result?: { url: string; functions: { ranges: Range[] }[] }[]; "source-map-cache"?: Record<string, unknown> };
  const out = new Map<string, Set<number>>();
  const byUrl = new Map<string, string>(files.map((f) => [`file://${encodeURI(real(join(repoDir, f)))}`, f] as const));
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    let doc: Doc;
    try { doc = JSON.parse(readFileSync(join(dir, n), "utf8")) as Doc; } catch { continue; }
    const started = doc.result?.find((x) => x.url.startsWith("file://"))?.url;
    for (const script of doc.result ?? []) {
      const f = byUrl.get(script.url);
      if (f === undefined || doc["source-map-cache"]?.[script.url] !== undefined) continue;
      const src = readFileSync(join(repoDir, f), "utf8");
      const functions = script.functions.map((x) => x.ranges).filter((r) => r.length > 0 && (script.url === started || !(r[0]!.startOffset === 0 && r[0]!.endOffset >= src.length)));
      let offset = 0;
      for (const [i, line] of src.split("\n").entries()) {
        const at = offset + (line.length - line.trimStart().length);
        offset += line.length + 1;
        const around = functions.flat().filter((r) => r.startOffset <= at && at < r.endOffset).sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset));
        const owner = functions.find((r) => r[0] === around[0] || r.includes(around[0]!));
        if (around.length > 0 && around[0]!.count > 0 && owner && owner[0]!.startOffset < at) add(out, f, i + 1);
      }
    }
  }
  return out;
}
const PREPARE: Readonly<Record<string, Prepare>> = {
  pytest: (o) => {
    const at = o.args.findLastIndex((a) => a === o.test || o.test.endsWith(`/${a}`));
    const ids = o.cases.filter((c) => c.includes("::")).map((c) => `${o.args[at]}::${c.slice(c.indexOf("::") + 2)}`);
    if (at < 0 || ids.length === 0) return null;
    const out = join(o.dir, "lines");
    writeFileSync(join(o.dir, "sitecustomize.py"), PY_TRACER);
    const before = process.env["PYTHONPATH"];
    return {
      args: [...o.args.slice(0, at), ...ids, ...o.args.slice(at + 1)],
      env: { PYTHONPATH: [o.dir, ...(before ? [before] : [])].join(delimiter), LOKI_LINES_OUT: out, LOKI_LINES_FILES: o.files.map((f) => real(join(o.repoDir, f))).join("\n") },
      read: () => {
        const m = new Map<string, Set<number>>();
        const root = real(o.repoDir);
        for (const l of existsSync(out) ? readFileSync(out, "utf8").split("\n") : []) {
          const [f, n] = l.split("\t");
          if (f && n) add(m, relative(root, f), Number(n));
        }
        return m;
      },
    };
  },
  jest: (o) => ({
    args: [...o.args, "-t", anyOf(o.cases.map((c) => titleOf(c, /\s*\u203a\s*/))), "--coverage", "--coverageReporters=json", `--coverageDirectory=${o.dir}`, "--coverageThreshold={}", ...o.files.map((f) => `--collectCoverageFrom=${relative(real(o.cwd), real(join(o.repoDir, f)))}`)],
    env: {},
    read: () => istanbulLines(join(o.dir, "coverage-final.json"), o.repoDir),
  }),
  vitest: (o) => ({
    args: [...o.args, "-t", anyOf(o.cases.map((c) => titleOf(c, /\s+>\s+/))), "--coverage.enabled=true", "--coverage.reporter=json", `--coverage.reportsDirectory=${o.dir}`, ...["lines", "functions", "branches", "statements"].map((k) => `--coverage.thresholds.${k}=0`), ...o.files.map((f) => `--coverage.include=${relative(real(o.cwd), real(join(o.repoDir, f)))}`)],
    env: { CI: "1" },
    read: () => istanbulLines(join(o.dir, "coverage-final.json"), o.repoDir),
  }),
  node: (o) => ({
    args: [...o.args.slice(0, 1), `--test-name-pattern=${anyOf(o.cases.map((c) => titleOf(c, /\s+>\s+/)))}`, ...o.args.slice(1)],
    env: { NODE_V8_COVERAGE: o.dir },
    read: () => v8Lines(o.dir, o.repoDir, o.files),
  }),
  go: (o) => {
    const run = o.args.indexOf("-run");
    const tops = [...new Set(o.cases.map((c) => /(?:^|[:.\s/])((?:Test|Example)\w*)/.exec(c)?.[1]).filter((x): x is string => x !== undefined))];
    if (o.args[0] !== "test" || run < 0 || tops.length === 0) return null;
    const out = join(o.dir, "cover.out");
    const args = [...o.args];
    args[run + 1] = `^(${tops.join("|")})$`;
    return {
      args: ["test", `-coverprofile=${out}`, "-coverpkg=./...", "-count=1", ...args.slice(1)],
      env: {},
      read: () => {
        const m = new Map<string, Set<number>>();
        for (const l of existsSync(out) ? readFileSync(out, "utf8").split("\n") : []) {
          const b = /^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/.exec(l);
          const f = b && b[4] !== "0" ? o.files.find((x) => b[1] === x || b[1]!.endsWith(`/${x}`)) : undefined;
          if (f) for (let n = Number(b![2]); n <= Number(b![3]); n++) add(m, f, n);
        }
        return m;
      },
    };
  },
};
/** The arguments of a test command narrowed to these cases, for the runners that take one by its name; null for the others, and where the ids give no name: then the whole file runs. */
export function onlyCases(runner: string, args: readonly string[], test: string, cases: readonly string[]): string[] | null {
  const named = (sep: RegExp): string | null => { const t = cases.map((c) => titleOf(c, sep)); return t.length > 0 && t.every(Boolean) ? anyOf(t) : null; };
  if (runner === "pytest") { const at = args.findLastIndex((a) => a === test || test.endsWith(`/${a}`)), ids = cases.filter((c) => c.includes("::")); return at < 0 || ids.length < cases.length || ids.length === 0 ? null : [...args.slice(0, at), ...ids.map((c) => `${args[at]}::${c.slice(c.indexOf("::") + 2)}`), ...args.slice(at + 1)]; }
  const by = runner === "node" || runner === "vitest" ? named(/\s+>\s+/) : runner === "jest" ? named(/\s*\u203a\s*/) : runner === "bun" ? named(/::|\s+>\s+/) : null; if (by === null) return null;
  return runner === "node" ? [...args.slice(0, 1), `--test-name-pattern=${by}`, ...args.slice(1)] : [...args, "-t", by];
}
/** Which changed lines the failing cases of one test file run on the change. `cases`: the ids the runner printed for them on the base commit. The run has to pass,
 *  with at least one test in it; an answer with no line says why. */
export async function changedLinesRan(o: { repoDir: string; runner: string; test: string; cases: readonly string[]; changed: LineSets; command: { cmd: string; args: string[]; cwd: string }; run: CoverageRun; ms: number }): Promise<LinesRan> {
  const none = (why: string): LinesRan => ({ lines: [], why });
  const prepare = PREPARE[o.runner];
  if (!prepare) return none(`what a test runs is not measured for ${o.runner}`);
  if (o.cases.length === 0) return none("the runner did not print which cases failed on the base commit");
  const dir = mkdtempSync(join(tmpdir(), "loki-lines-"));
  try {
    const files = [...o.changed.keys()];
    const p = prepare({ args: o.command.args, cwd: o.command.cwd, repoDir: o.repoDir, test: o.test, cases: o.cases, files, dir });
    if (p === null) return none("the test command could not be narrowed to the cases that failed on the base commit");
    const r = await o.run({ cmd: o.command.cmd, args: p.args, cwd: o.command.cwd, env: p.env, ms: o.ms });
    const read = classifyCheck({ kind: "test", ok: r.status === 0, cut: r.status === null, missing: false, out: r.output, path: o.test, ...goRunner(o.command.cmd, p.args) });
    if (r.status !== 0) return none("the cases that failed on the base commit did not pass on the change while their lines were measured");
    if (read.result === "fail" || (o.runner !== "go" && !(read.n ?? 0))) return none("no test ran while the lines were measured");
    const ran = p.read();
    const lines = files.flatMap((f) => [...o.changed.get(f)!].filter((n) => ran.get(f)?.has(n)).sort((a, b) => a - b).map((n) => `${f}:${n}`));
    return lines.length > 0 ? { lines, why: "" } : none(ran.size > 0 ? "its failing cases run no changed line" : "no line was recorded for the changed files");
  } catch (e) {
    return none(`the lines could not be measured: ${String((e as Error).message ?? e).split("\n")[0]!.slice(0, 160)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
