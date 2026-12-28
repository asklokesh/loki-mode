// transform/prepare.ts: the commit that comes before a slice's new code. It holds the recorded tests and puts a switch at the old file's
// place: the old code moves beside it as <name>__old, the new code will be <name>__new, and one environment variable picks the side.
// Callers keep the path they use, and going back is a setting, not a revert. Loki writes all of it; no model does.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { CapturedCase, Runtime } from "./capture.ts";
import type { Captured } from "./record.ts";
import { difference, PY_CALLS, replay } from "./replay.ts";
import { newPath, oldPath, programRunner, type Slice, switchVariable } from "./slices.ts";
import { commitPaths, git, withCheckout } from "./tree.ts";
import { escapeRegex } from "../util/regex_escape.ts";

/** What Loki adds to the repository lives here, one folder per slice. */
export const TESTS_DIR = "loki_transform";
export const testsPath = (slice: Pick<Slice, "id">): string => `${TESTS_DIR}/${slice.id}`;

const note = (slice: Pick<Slice, "id">, mark: string): string =>
  `${mark} Written by Loki: runs the new code when ${switchVariable(slice)} is "new", else the old code beside this file.`;

/** The switch for one old file. The old side runs in the same process where the language allows it, so $0, arguments and input stay what they were.
 *  Whether the switch is invisible is never assumed: the recorded tests are run through it before any new code is asked for. */
export function switchText(slice: Pick<Slice, "id" | "kind" | "twin" | "runner">, file: string, old: string): string {
  const v = switchVariable(slice);
  const first = old.split("\n")[0]!;
  const name = basename(file, extname(file));
  const next = basename(newPath(slice, file));
  const ext = extname(file);
  const bang = first.startsWith("#!") ? `${first}\n` : "";
  if (slice.kind === "call") {
    return `${bang}${note(slice, "#")}
import os as _os
_side = "new" if _os.environ.get("${v}") == "new" else "old"
_path = _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "${name}__" + _side + ".py")
with open(_path, "rb") as _file:
    _code = compile(_file.read(), _path, "exec", 0, True)
exec(_code)
`;
  }
  if (slice.runner === "python") {
    return `${bang}${note(slice, "#")}
import os as _os, sys as _sys
_here = _os.path.dirname(_os.path.abspath(__file__))
if _os.environ.get("${v}") == "new":
    _sys.stdout.flush()
    _os.execv(_os.path.join(_here, "${next}"), [_os.path.join(_here, "${next}")] + _sys.argv[1:])
_path = _os.path.join(_here, "${name}__old${ext}")
with open(_path, "rb") as _file:
    _code = compile(_file.read(), _path, "exec", 0, True)
exec(_code)
`;
  }
  if (slice.runner === "perl") {
    return `${bang}${note(slice, "#")}
use File::Basename ();
use File::Spec ();
my $loki_here = File::Spec->rel2abs(File::Basename::dirname(__FILE__)) . "/";
if (($ENV{"${v}"} // "") eq "new") {
    exec { $loki_here . "${next}" } $loki_here . "${next}", @ARGV;
    die "${next}: $!\n";
}
${/\bcaller\b/.test(old) ? `exec $^X, $loki_here . "${name}__old${ext}", @ARGV;` : `do($loki_here . "${name}__old${ext}");\ndie $@ if $@;`}
`;
  }
  if (slice.runner === "ruby") {
    return `${bang}${note(slice, "#")}
loki_here = File.dirname(File.expand_path(__FILE__)) + "/"
exec([loki_here + "${next}", loki_here + "${next}"], *ARGV) if ENV["${v}"] == "new"
${/^__END__$/m.test(old) ? `exec(RbConfig.ruby, loki_here + "${name}__old${ext}", *ARGV)` : `eval(File.read(loki_here + "${name}__old${ext}"), TOPLEVEL_BINDING, $0)`}
`;
  }
  if (slice.runner === "node") {
    return `${bang}${note(slice, "//")}
const lokiHere = __dirname + "/";
const lokiNew = process.env["${v}"] === "new";
const lokiArgs = process.argv.slice(2);
const lokiRun = lokiNew ? [lokiHere + "${next}", lokiArgs] : [process.execPath, [lokiHere + "${name}__old${ext}", ...lokiArgs]];
const lokiEnd = require("node:child_process").spawnSync(lokiRun[0], lokiRun[1], { stdio: "inherit" });
if (lokiEnd.error) throw lokiEnd.error;
process.exit(lokiEnd.status ?? 1);
`;
  }
  return `${bang || "#!/bin/sh\n"}${note(slice, "#")}
loki_here="$(cd "$(dirname "$0")" && pwd)"
if [ "\${${v}:-}" = new ]; then exec "\${loki_here}/${next}" "$@"; fi
. "\${loki_here}/${name}__old${ext}"
`;
}

/** The test runs in a process of its own: another test of the repository may have loaded the same module on the other side already.
 *  A call slice's test calls its functions. A command slice's test runs its program, always on the new side, and fails when the new program is missing or not executable. */
const testText = (slice: Pick<Slice, "id" | "kind" | "twin" | "runner" | "files">): string => {
  const v = switchVariable(slice);
  const run = slice.kind === "call"
    ? `"--check", os.path.join(HERE, "cases.jsonl")]`
    : `"--check", os.path.join(HERE, "cases.jsonl"), "--program", ${JSON.stringify(slice.files[0])}, "--runner", ${JSON.stringify(slice.runner)}, "--switch", "${v}", "--new", ${JSON.stringify(newPath(slice, slice.files[0]!))}]`;
  const env = slice.kind === "call" ? `env = dict(os.environ, ${v}=os.environ.get("${v}", "new"), PYTHONHASHSEED="0", TZ="UTC")` : `env = dict(os.environ, ${v}="new", PYTHONHASHSEED="0", TZ="UTC")`;
  return `"""What the old ${slice.kind === "call" ? "code" : "program"} of this slice did, recorded by Loki before its new code was written.
${slice.files.join(", ")}
It checks the new code.${slice.kind === "call" ? ` Set ${v}=old to check the old code.` : ""}
"""
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


class Behaviour(unittest.TestCase):
    def test_same_as_the_old_code(self):
        ${env}
        run = [sys.executable, os.path.join(os.path.dirname(HERE), "py_calls.py"), "--root", ROOT, ${run}
        found = subprocess.Popen(run, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        text = found.communicate()[0].decode("utf-8", "replace")
        self.assertEqual(found.returncode, 0, text)
`;
};

/** The recorded test drives a replacement executable through its original switch.
 * Treat the new path as the subject, never as a fixture, only when the complete
 * generated command test, dispatcher and comparison program still match. */
export function recordedProgram(path: string, added: string, read: (path: string) => string | null): boolean {
  const id = /^loki_transform\/([a-z][a-z0-9_]*)\/test_behaviour\.py$/.exec(path)?.[1];
  const relative = (p: string) => p.split("/").every((n) => /^[\w.-]+$/.test(n) && n !== "." && n !== ".." && n !== ".git");
  if (!id || !added.endsWith("__new") || !relative(added)) return false;
  const test = read(path), file = test?.split("\n")[1], runner = /"--runner", "(sh|bash|python|perl|ruby|node)"/.exec(test ?? "")?.[1];
  if (!test || !file || !relative(file) || !runner) return false;
  const expected = programRunner(file, "");
  if (runner !== expected && !(expected === "sh" && runner === "bash")) return false;
  const part = { id, kind: "command" as const, files: [file], runner };
  const slice = newPath(part, file) === added ? part : { ...part, twin: true as const };
  if (newPath(slice, file) !== added || testText(slice) !== test) return false;
  const old = read(oldPath(file)), cases = read(`${testsPath(slice)}/cases.jsonl`);
  if (old === null || programRunner(file, old) !== runner || read(file) !== switchText(slice, file, old) || !cases?.trim()) return false;
  try {
    return read(`${TESTS_DIR}/py_calls.py`) === readFileSync(PY_CALLS, "utf8") &&
      cases.trim().split("\n").every(line => {
        const c = JSON.parse(line);
        return !c.entry && Array.isArray(c.args) && Number.isInteger(c.want?.exit);
      });
  } catch { return false; }
}

/** Whether a slice's recorded test (testText) hands the new code an input that `task` does not write: one value of a recorded call or run (an argument, the standard input, a file)
 *  that stands nowhere in it. The inputs are in the file of cases, not in the test's text, so the readers of a test's text cannot see them. False for any other test. */
export function recordedAsksMore(test: string, cases: string, task: string): boolean {
  if (!test.startsWith('"""What the old ') || !test.includes("recorded by Loki before its new code was written.") || !test.includes('"py_calls.py"') || !test.includes('"--check", os.path.join(HERE, "cases.jsonl")')) return false;
  const values = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(values) : v !== null && typeof v === "object" ? ("t" in v ? (/^byte/.test(String(v.t)) ? [] : values((v as { v?: unknown }).v)) : Object.values(v).flatMap(values)) : typeof v === "string" || typeof v === "number" ? [String(v)] : []);
  return cases.split("\n").some((l) => {
    let c: Partial<CapturedCase>; try { c = JSON.parse(l) as Partial<CapturedCase>; } catch { return false; }
    return !c.entry?.endsWith(":*") && [c.args, c.kwargs, c.stdin, c.files].flatMap(values).some((v) => v.trim() !== "" && !new RegExp(`(?<![\\w.])${escapeRegex(v.trim())}(?![\\w])`).test(task));
  });
}

/** The files the new code must not touch: the switches, the old code, and the recorded tests of every slice. */
export const guardedPaths = (slices: readonly Slice[]): Set<string> => new Set(slices.flatMap((s) => [...s.switched, ...s.files, ...s.switched.map(oldPath)]));

/** Writes the switch and the visible tests of one slice into the tree and commits them. The held-out tests stay out, named only by their number. */
export function commitPreparation(tree: string, slice: Slice, captured: Captured, tests: readonly CapturedCase[]): string {
  for (const f of slice.switched) {
    const at = join(tree, f);
    const mode = statSync(at).mode & 0o777;
    const old = readFileSync(at, "utf8");
    renameSync(at, join(tree, oldPath(f)));
    writeFileSync(at, switchText(slice, f, old));
    chmodSync(at, mode);
  }
  const dir = join(tree, testsPath(slice));
  mkdirSync(dir, { recursive: true });
  const held = new Set(captured.held_out);
  writeFileSync(join(dir, "cases.jsonl"), tests.filter((c) => !held.has(c.case)).map((c) => `${JSON.stringify(c)}\n`).join(""));
  const added = [testsPath(slice)];
  added.push(`${TESTS_DIR}/py_calls.py`, `${TESTS_DIR}/__init__.py`);
  copyFileSync(PY_CALLS, join(tree, TESTS_DIR, "py_calls.py"));
  for (const d of [join(tree, TESTS_DIR), dir]) writeFileSync(join(d, "__init__.py"), "");
  writeFileSync(join(dir, "test_behaviour.py"), testText(slice));
  return commitPaths(tree, [...slice.switched, ...slice.switched.map(oldPath), ...added], [
    `Record what ${slice.id} does, before its new code`, "",
    `${captured.tests} tests recorded from ${captured.old_commit.slice(0, 12)} with ${captured.runtime}, ${captured.held_out.length} of them kept back.`,
    `sha256 of all tests: ${captured.sha256}`,
  ].join("\n"));
}

/** Runs every recorded test on the old side, through the switch. Returns what differs; empty when the switch changes nothing. The result goes to the log, so a held-out test is only named as one. */
export function oldSideDifferences(repoDir: string, commit: string, slice: Slice, tests: readonly CapturedCase[], runtime: Runtime & Pick<Captured, "held_out">): string[] {
  return withCheckout(repoDir, commit, (dir) => {
    const { results } = replay({ tree: dir, slice, cases: tests, sides: { [slice.id]: "old" }, python: runtime.python });
    return tests.flatMap((c, i) => {
      const why = difference(c.want, results[i]!, runtime.python2);
      return why === null ? [] : [runtime.held_out.includes(c.case) ? "a held-out test differs" : why];
    });
  });
}

/** The recorded test of a slice is a Python file that a runner of the repository picks (unittest, or pytest where the repository has it), so what has to be on the machine is Python 3.
 *  Said before anything is written: a slice whose test no runner can pick would end with no label, and the reason would be lost in a run. */
export function noRunnerFor(slice: Slice, which: (tool: string) => string | null = (t) => Bun.which(t)): string | null {
  return slice.kind === "command" && which("python3") === null ? `${slice.id}: its recorded test (${testsPath(slice)}/test_behaviour.py) is a Python 3 test that python3 -m unittest or pytest runs, and python3 is not on this machine, so no run could show the new program against it` : null;
}

/** Prepares one slice on the branch: the commit above, then the tests run on the old side. On any difference the branch goes back to where it was. */
export function prepareSlice(o: { repoDir: string; tree: string; slice: Slice; captured: Captured; tests: readonly CapturedCase[] }): { commit: string } | { why: string[] } {
  const missing = noRunnerFor(o.slice);
  if (missing) return { why: [missing] };
  const before = git(o.tree, ["rev-parse", "HEAD"]);
  const commit = commitPreparation(o.tree, o.slice, o.captured, o.tests);
  const diffs = oldSideDifferences(o.repoDir, commit, o.slice, o.tests, o.captured);
  if (diffs.length === 0) return { commit };
  git(o.tree, ["reset", "-q", "--hard", before]);
  return { why: [`${diffs.length} of ${o.tests.length} tests fail on the old code once it is behind the switch`, ...diffs.slice(0, 5)] };
}
